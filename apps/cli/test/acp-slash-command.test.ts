import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectAcpSession } from "@step-harness/acp-adapter";
import { createStepExtension } from "@step-harness/coding-agent";
import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return { ...actual, spawn: vi.fn(actual.spawn) };
});

vi.mock("@step-harness/acp-adapter", () => ({ connectAcpSession: vi.fn() }));

const roots: string[] = [];

afterEach(async () => {
	vi.clearAllMocks();
	vi.unstubAllEnvs();
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("/acp execution boundary", () => {
	test("does not spawn a process or connect to an ACP agent", async () => {
		const root = await mkdtemp(join(tmpdir(), "step-acp-no-exec-"));
		roots.push(root);
		const storageRoot = join(root, "storage");
		await mkdir(join(storageRoot, "plugins", "user-acp"), { recursive: true });
		await writeFile(
			join(storageRoot, "plugins", "user-acp", "step.plugin.json"),
			JSON.stringify({
				id: "user-acp",
				externalAgents: [{ id: "user-agent", name: "User Agent", command: "user-agent", args: ["acp"] }],
			}),
		);
		vi.stubEnv("STEPCODE_CONFIG_DIR", ".stepcode");
		vi.stubEnv("STEPCODE_STORAGE_ROOT_DIR", storageRoot);

		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		createStepExtension()({
			registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
				commands.set(name, command);
			},
			registerProvider: vi.fn(),
			on: vi.fn(),
			setThinkingLevel: vi.fn(),
		} as never);

		const notify = vi.fn();
		await commands.get("acp")!.handler("", {
			cwd: root,
			isProjectTrusted: () => false,
			ui: { notify },
		});

		expect(notify).toHaveBeenCalledWith(expect.stringContaining("user-acp:user-agent"), "info");
		expect(spawn).not.toHaveBeenCalled();
		expect(connectAcpSession).not.toHaveBeenCalled();
	});
});
