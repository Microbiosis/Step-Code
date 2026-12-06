import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createAcpHandlers,
	WorkspacePolicy,
	WorkspaceTerminalManager,
	type AcpHostIO,
} from "../src/modes/acp-host.ts";

function memoryIO(overrides: Partial<AcpHostIO> = {}): AcpHostIO {
	return {
		env: process.env,
		isInteractive: false,
		confirm: vi.fn(async () => undefined),
		...overrides,
	};
}

describe("ACP workspace policy", () => {
	let root: string;
	let outside: string;
	let workspace: WorkspacePolicy;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "step-acp-workspace-"));
		outside = mkdtempSync(join(tmpdir(), "step-acp-outside-"));
		workspace = new WorkspacePolicy([root]);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	});

	it("allows workspace files and rejects relative or outside paths", () => {
		expect(workspace.assertInside(join(root, "nested", "file.txt"))).toBe(join(root, "nested", "file.txt"));
		expect(() => workspace.assertInside("relative.txt")).toThrow(/absolute/i);
		expect(() => workspace.assertInside(join(outside, "file.txt"))).toThrow(/outside/i);
	});

	it("serves reads and writes only inside the workspace", async () => {
		writeFileSync(join(root, "inside.txt"), "hello\nworld\n");
		writeFileSync(join(outside, "secret.txt"), "secret");
		const handlers = createAcpHandlers({
			workspace,
			terminals: new WorkspaceTerminalManager(workspace, process.env),
			policy: "allow",
			io: memoryIO(),
			onUpdate: () => {},
		});
		const signal = new AbortController().signal;
		await expect(
			handlers.onReadTextFile!({ sessionId: "s1", path: join(root, "inside.txt"), line: 2, limit: 1 }, signal),
		).resolves.toEqual({ content: "world" });
		await expect(
			handlers.onReadTextFile!({ sessionId: "s1", path: join(outside, "secret.txt") }, signal),
		).rejects.toThrow(/outside/i);
		await handlers.onWriteTextFile!(
			{ sessionId: "s1", path: join(root, "nested", "written.txt"), content: "written" },
			signal,
		);
		expect(readFileSync(join(root, "nested", "written.txt"), "utf8")).toBe("written");
		await expect(
			handlers.onWriteTextFile!(
				{ sessionId: "s1", path: join(outside, "written.txt"), content: "blocked" },
				signal,
			),
		).rejects.toThrow(/outside/i);
	});
});

describe("ACP permission policy", () => {
	const request = {
		sessionId: "s1",
		toolCall: { toolCallId: "tool-1", kind: "execute" as const, title: "Run", status: "pending" as const },
		options: [
			{ optionId: "allow-once", name: "Allow once", kind: "allow_once" as const },
			{ optionId: "reject-once", name: "Deny", kind: "reject_once" as const },
		],
	};

	it("fails closed without an interactive confirmation surface", async () => {
		const handlers = createAcpHandlers({
			workspace: new WorkspacePolicy([process.cwd()]),
			terminals: new WorkspaceTerminalManager(new WorkspacePolicy([process.cwd()]), process.env),
			policy: "confirm",
			io: memoryIO({ isInteractive: false }),
			onUpdate: () => {},
		});
		await expect(handlers.onPermission(request, new AbortController().signal)).resolves.toEqual({
			outcome: { outcome: "selected", optionId: "reject-once" },
		});
	});

	it("uses explicit allow and deny policies without prompting", async () => {
		const make = (policy: "allow" | "deny") =>
			createAcpHandlers({
				workspace: new WorkspacePolicy([process.cwd()]),
				terminals: new WorkspaceTerminalManager(new WorkspacePolicy([process.cwd()]), process.env),
				policy,
				io: memoryIO({ isInteractive: true, confirm: vi.fn(async () => "reject-once") }),
				onUpdate: () => {},
			});
		await expect(make("allow").onPermission(request, new AbortController().signal)).resolves.toEqual({
			outcome: { outcome: "selected", optionId: "allow-once" },
		});
		await expect(make("deny").onPermission(request, new AbortController().signal)).resolves.toEqual({
			outcome: { outcome: "selected", optionId: "reject-once" },
		});
	});

	it("does not pass host secrets to ACP terminal processes", async () => {
		const root = mkdtempSync(join(tmpdir(), "step-acp-terminal-env-"));
		const envFile = join(root, "terminal-env.json");
		const workspace = new WorkspacePolicy([root]);
		const terminals = new WorkspaceTerminalManager(workspace, {
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			STEP_ACP_HOST_SECRET: "host-secret",
		});
		const signal = new AbortController().signal;
		try {
			const { terminalId } = terminals.create(
				{
					sessionId: "s1",
					command: process.execPath,
					args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env))`],
					env: [{ name: "TERMINAL_DECLARED_VALUE", value: "yes" }],
				},
				signal,
			);
			await terminals.waitForExit({ sessionId: "s1", terminalId }, signal);
			const terminalEnv = JSON.parse(readFileSync(envFile, "utf8")) as Record<string, string>;
			expect(terminalEnv.PATH).toBe(process.env.PATH);
			expect(terminalEnv.TERMINAL_DECLARED_VALUE).toBe("yes");
			expect(terminalEnv).not.toHaveProperty("STEP_ACP_HOST_SECRET");
		} finally {
			await terminals.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns the user-selected option in interactive confirm mode", async () => {
		const confirm = vi.fn(async () => "allow-once");
		const handlers = createAcpHandlers({
			workspace: new WorkspacePolicy([process.cwd()]),
			terminals: new WorkspaceTerminalManager(new WorkspacePolicy([process.cwd()]), process.env),
			policy: "confirm",
			io: memoryIO({ isInteractive: true, confirm }),
			onUpdate: () => {},
		});
		await expect(handlers.onPermission(request, new AbortController().signal)).resolves.toEqual({
			outcome: { outcome: "selected", optionId: "allow-once" },
		});
		expect(confirm).toHaveBeenCalledOnce();
	});
});
