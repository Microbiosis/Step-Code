import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAcpHandlers, WorkspacePolicy, WorkspaceTerminalManager } from "../src/modes/acp-host.ts";
import {
	type DelegatedPermissionEvent,
	FilePermissionBroker,
	listDelegatedPermissions,
	resolveDelegatedDecision,
	writeDelegatedDecision,
} from "../src/modes/acp-permission-broker.ts";

const options = [
	{ optionId: "allow", name: "Allow", kind: "allow_once" as const },
	{ optionId: "deny", name: "Deny", kind: "reject_once" as const },
];

async function waitForPending(dir: string): Promise<string> {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const pending = listDelegatedPermissions(dir);
		if (pending[0]) return pending[0].requestId;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("No pending request appeared");
}

describe("delegated ACP permissions", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "step-acp-delegate-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("maps shorthand decisions and exact option ids onto agent options", () => {
		expect(resolveDelegatedDecision(options, "allow")).toEqual({ optionId: "allow", cancelled: false });
		expect(resolveDelegatedDecision(options, "allow_always")).toEqual({ optionId: "allow", cancelled: false });
		expect(resolveDelegatedDecision(options, "reject")).toEqual({ optionId: "deny", cancelled: false });
		expect(resolveDelegatedDecision(options, "deny")).toEqual({ optionId: "deny", cancelled: false });
		expect(resolveDelegatedDecision(options, "cancel")).toEqual({ cancelled: true });
	});

	it("waits for the delegating process and returns its decision", async () => {
		const events: DelegatedPermissionEvent[] = [];
		const broker = new FilePermissionBroker({ dir, timeoutMs: 5_000, pollMs: 5, emit: (event) => events.push(event) });
		const pending = broker.request(
			{ type: "permission", summary: "echo PERM_OK", options, details: { kind: "execute" } },
			new AbortController().signal,
		);
		const requestId = await waitForPending(dir);
		expect(listDelegatedPermissions(dir)[0]).toMatchObject({ summary: "echo PERM_OK", type: "permission" });
		writeDelegatedDecision(dir, requestId, "allow");
		await expect(pending).resolves.toEqual({ optionId: "allow", cancelled: false });
		expect(events.map((event) => event.type)).toEqual(["permission_request", "permission_decided"]);
		expect(listDelegatedPermissions(dir)).toEqual([]);
		expect(readdirSync(join(dir, "decisions"))).toEqual([]);
	});

	it("fails closed when nobody answers before the timeout", async () => {
		const events: DelegatedPermissionEvent[] = [];
		const broker = new FilePermissionBroker({ dir, timeoutMs: 30, pollMs: 5, emit: (event) => events.push(event) });
		await expect(
			broker.request({ type: "permission", summary: "rm -rf build", options }, new AbortController().signal),
		).resolves.toEqual({ optionId: "deny", cancelled: false });
		expect(events.at(-1)).toMatchObject({ type: "permission_decided", decision: "reject", timedOut: true });
		expect(existsSync(join(dir, "pending"))).toBe(true);
		expect(listDelegatedPermissions(dir)).toEqual([]);
	});

	it("stops waiting when the session is aborted", async () => {
		const broker = new FilePermissionBroker({ dir, timeoutMs: 5_000, pollMs: 5, emit: () => {} });
		const abort = new AbortController();
		const pending = broker.request({ type: "permission", summary: "wait", options }, abort.signal);
		await waitForPending(dir);
		abort.abort(new Error("Interrupted"));
		await expect(pending).rejects.toThrow(/interrupted/i);
		expect(listDelegatedPermissions(dir)).toEqual([]);
	});

	it("rejects unknown request ids, path-like ids, and unknown decisions", async () => {
		expect(() => writeDelegatedDecision(dir, "missing", "allow")).toThrow(/no pending/i);
		expect(() => writeDelegatedDecision(dir, "../escape", "allow")).toThrow(/invalid/i);
		const broker = new FilePermissionBroker({ dir, timeoutMs: 5_000, pollMs: 5, emit: () => {} });
		const abort = new AbortController();
		const pending = broker.request({ type: "permission", summary: "x", options }, abort.signal);
		const requestId = await waitForPending(dir);
		expect(() => writeDelegatedDecision(dir, requestId, "maybe")).toThrow(/unknown decision/i);
		abort.abort();
		await expect(pending).rejects.toThrow();
	});

	it("routes agent permission requests and host terminal callbacks through the broker", async () => {
		const workspace = new WorkspacePolicy([dir]);
		const broker = {
			request: vi
				.fn()
				.mockResolvedValueOnce({ optionId: "allow", cancelled: false })
				.mockResolvedValueOnce({ optionId: "reject-once", cancelled: false }),
		};
		const confirm = vi.fn(async () => "allow");
		const handlers = createAcpHandlers({
			workspace,
			terminals: new WorkspaceTerminalManager(workspace, process.env),
			policy: "delegate",
			io: { env: process.env, isInteractive: true, confirm },
			broker,
			onUpdate: () => {},
		});
		const signal = new AbortController().signal;
		await expect(
			handlers.onPermission(
				{
					sessionId: "s1",
					toolCall: { toolCallId: "t1", kind: "execute", title: "echo PERM_OK", status: "pending" },
					options,
				},
				signal,
			),
		).resolves.toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
		await expect(
			handlers.onCreateTerminal!({ sessionId: "s1", command: "echo", args: ["hi"] }, signal),
		).rejects.toThrow(/denied/i);
		expect(broker.request).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ type: "terminal", summary: "ACP terminal requested: echo hi" }),
			signal,
		);
		expect(confirm).not.toHaveBeenCalled();
	});

	it("fails closed when delegate is selected without a broker", async () => {
		const workspace = new WorkspacePolicy([dir]);
		const handlers = createAcpHandlers({
			workspace,
			terminals: new WorkspaceTerminalManager(workspace, process.env),
			policy: "delegate",
			io: { env: process.env, isInteractive: false, confirm: vi.fn() },
			onUpdate: () => {},
		});
		await expect(
			handlers.onPermission(
				{ sessionId: "s1", toolCall: { toolCallId: "t1", title: "x" }, options },
				new AbortController().signal,
			),
		).resolves.toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
	});
});
