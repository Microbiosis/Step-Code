import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AcpSession, ConnectAcpSessionOptions } from "@step-harness/acp-adapter";
import * as codingAgent from "@step-harness/coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	parseAcpArgs,
	runAcpMode,
	type AcpExternalAgent,
	type AcpModeIO,
} from "../src/modes/acp.ts";

function memoryIO(overrides: Partial<AcpModeIO> = {}): AcpModeIO {
	return {
		writeOut: vi.fn(),
		writeErr: vi.fn(),
		readStdin: vi.fn(async () => ""),
		isInteractive: false,
		confirm: vi.fn(async () => undefined),
		env: {},
		...overrides,
	};
}

const tempRoots: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createExternalAgentFixture(): Promise<{ projectDir: string; agentDir: string }> {
	const root = await mkdtemp(join(tmpdir(), "step-acp-trust-"));
	tempRoots.push(root);
	const projectDir = join(root, "project");
	const agentDir = join(root, "agent");
	const storageRoot = join(root, "storage");
	await mkdir(join(projectDir, ".stepcode", "plugins", "project-acp"), { recursive: true });
	await mkdir(join(storageRoot, "plugins", "user-acp"), { recursive: true });
	await mkdir(agentDir, { recursive: true });
	await writeFile(
		join(projectDir, ".stepcode", "plugins", "project-acp", "step.plugin.json"),
		JSON.stringify({
			id: "project-acp",
			externalAgents: [{ id: "project-agent", name: "Project Agent", command: "project-agent", args: ["acp"] }],
		}),
	);
	await writeFile(
		join(storageRoot, "plugins", "user-acp", "step.plugin.json"),
		JSON.stringify({
			id: "user-acp",
			externalAgents: [{ id: "user-agent", name: "User Agent", command: "user-agent", args: ["acp"] }],
		}),
	);
	vi.stubEnv("STEPCODE_CONFIG_DIR", ".stepcode");
	vi.stubEnv("STEP_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("STEPCODE_STORAGE_ROOT_DIR", storageRoot);
	return { projectDir, agentDir };
}

async function listDefaultExternalAgents(projectDir: string): Promise<string[]> {
	const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	await runAcpMode(parseAcpArgs(["--list-agents", "--cwd", projectDir, "--mode", "json"]));
	const output = write.mock.calls.map(([chunk]) => String(chunk)).join("");
	write.mockRestore();
	return JSON.parse(output).agents.map((agent: { qualifiedId: string }) => agent.qualifiedId).sort();
}

function fakeConnect(output: string, calls: ConnectAcpSessionOptions[] = []): typeof import("@step-harness/acp-adapter").connectAcpSession {
	return async (options) => {
		calls.push(options);
		const session: AcpSession = {
			sessionId: "session-1",
			initializeResponse: { protocolVersion: 1 },
			prompt: async () => {
				await options.handlers.onUpdate({
					sessionId: "session-1",
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: output },
					},
				});
				return { stopReason: "end_turn" };
			},
			cancel: async () => {},
			close: async () => {},
		};
		return session;
	};
}

describe("step acp argument parsing", () => {
	it("requires an explicit command and joins positional prompt words", () => {
		expect(parseAcpArgs(["--command", "custom-agent", "Reply", "with", "ACP_OK"])).toMatchObject({
			command: "custom-agent",
			args: ["acp"],
			cwd: process.cwd(),
			workspaces: [],
			mode: "text",
			approval: "confirm",
			prompt: "Reply with ACP_OK",
		});
	});

	it("parses custom agent, workspace, output, and approval options", () => {
		expect(
			parseAcpArgs([
				"--command",
				"custom-agent",
				"--arg",
				"serve",
				"--arg",
				"--stdio",
				"--cwd",
				"C:\\work\\repo",
				"--workspace",
				"C:\\work\\shared",
				"--mode",
				"json",
				"--approval",
				"deny",
				"hello",
			]),
		).toMatchObject({
			command: "custom-agent",
			args: ["serve", "--stdio"],
			cwd: "C:\\work\\repo",
			workspaces: ["C:\\work\\shared"],
			mode: "json",
			approval: "deny",
			prompt: "hello",
		});
	});

	it("parses plugin agent selection and listing options", () => {
		expect(parseAcpArgs(["--agent", "acp-plugin:custom", "hello"])).toMatchObject({
			agentId: "acp-plugin:custom",
			listAgents: false,
			prompt: "hello",
		});
		expect(parseAcpArgs(["--list-agents"])).toMatchObject({ listAgents: true });
		expect(() => parseAcpArgs(["--agent", "one", "--command", "two"])).toThrow(/cannot be combined/i);
	});

	it("rejects unknown options and missing values", () => {
		expect(() => parseAcpArgs(["--unknown"])).toThrow(/unknown option/i);
		expect(() => parseAcpArgs(["--command"])).toThrow(/requires a value/i);
		expect(() => parseAcpArgs(["--mode", "yaml"])).toThrow(/invalid value/i);
		expect(() => parseAcpArgs(["hello"])).toThrow(/--command is required/i);
	});

	it("parses delegated approval and permission answering commands", () => {
		expect(
			parseAcpArgs([
				"--agent",
				"p:a",
				"--approval",
				"delegate",
				"--permission-dir",
				"perm",
				"--permission-timeout",
				"30",
				"hello",
			]),
		).toMatchObject({ approval: "delegate", permissionDir: "perm", permissionTimeoutSeconds: 30, prompt: "hello" });
		expect(parseAcpArgs(["--agent", "p:a", "hello"])).toMatchObject({ permissionTimeoutSeconds: 600 });
		expect(parseAcpArgs(["--permission-dir", "perm", "--list-permissions"])).toMatchObject({ listPermissions: true });
		expect(parseAcpArgs(["--permission-dir", "perm", "--decide", "abc", "allow"])).toMatchObject({
			decide: { requestId: "abc", decision: "allow" },
		});
		expect(() => parseAcpArgs(["--agent", "p:a", "--approval", "delegate", "hi"])).toThrow(/--permission-dir/);
		expect(() => parseAcpArgs(["--list-permissions"])).toThrow(/--permission-dir/);
		expect(() => parseAcpArgs(["--permission-dir", "perm", "--decide", "abc"])).toThrow(/--decide requires/);
		expect(() => parseAcpArgs(["--agent", "p:a", "--permission-timeout", "0", "hi"])).toThrow(/invalid value/i);
	});
});

describe("step acp output", () => {
	it("delegates agent permission requests to the launching process in JSON mode", async () => {
		const permissionDir = await mkdtemp(join(tmpdir(), "step-acp-delegate-mode-"));
		tempRoots.push(permissionDir);
		const out: string[] = [];
		const io = memoryIO({ writeOut: vi.fn((text: string) => out.push(text)) });
		const connect: typeof import("@step-harness/acp-adapter").connectAcpSession = async (options) => ({
			sessionId: "session-1",
			initializeResponse: { protocolVersion: 1 },
			prompt: async () => {
				const response = await options.handlers.onPermission(
					{
						sessionId: "session-1",
						toolCall: { toolCallId: "t1", kind: "execute", title: "echo PERM_OK", status: "pending" },
						options: [
							{ optionId: "allow", name: "Allow", kind: "allow_once" },
							{ optionId: "deny", name: "Deny", kind: "reject_once" },
						],
					},
					new AbortController().signal,
				);
				const text = response.outcome.outcome === "selected" ? response.outcome.optionId : "cancelled";
				await options.handlers.onUpdate({
					sessionId: "session-1",
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
				});
				return { stopReason: "end_turn" };
			},
			cancel: async () => {},
			close: async () => {},
		});
		const run = runAcpMode(
			parseAcpArgs([
				"--command",
				"fake-agent",
				"--mode",
				"json",
				"--approval",
				"delegate",
				"--permission-dir",
				permissionDir,
				"hello",
			]),
			io,
			connect,
		);
		let requestId: string | undefined;
		for (let attempt = 0; attempt < 400 && !requestId; attempt += 1) {
			const listed: string[] = [];
			await runAcpMode(
				parseAcpArgs(["--permission-dir", permissionDir, "--list-permissions"]),
				memoryIO({ writeOut: (text: string) => listed.push(text) }),
			);
			requestId = JSON.parse(listed.join(""))[0]?.requestId;
			if (!requestId) await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(requestId).toBeDefined();
		await runAcpMode(parseAcpArgs(["--permission-dir", permissionDir, "--decide", requestId!, "allow"]), memoryIO());
		await expect(run).resolves.toBe(0);
		const events = out.join("").trim().split("\n").map((line) => JSON.parse(line));
		expect(events.map((event) => event.type)).toEqual([
			"permission_request",
			"permission_decided",
			"session_update",
			"stop",
		]);
		expect(events[0].request).toMatchObject({ requestId, type: "permission" });
		expect(events[2].notification.update.content.text).toBe("allow");
	});
	it("streams agent text to stdout and keeps diagnostics on stderr", async () => {
		const io = memoryIO();
		const calls: ConnectAcpSessionOptions[] = [];
		const exitCode = await runAcpMode(parseAcpArgs(["--command", "fake-agent", "hello"]), io, fakeConnect("ACP_OK", calls));
		expect(exitCode).toBe(0);
		expect(io.writeOut).toHaveBeenCalledWith("ACP_OK");
		expect(io.writeErr).not.toHaveBeenCalledWith(expect.stringContaining("ACP_OK"));
		expect(calls[0]?.handlers.onPermission).toBeTypeOf("function");
	});

	it("emits only JSONL session and stop events on stdout in JSON mode", async () => {
		const io = memoryIO();
		const exitCode = await runAcpMode(
			parseAcpArgs(["--command", "fake-agent", "--mode", "json", "hello"]),
			io,
			fakeConnect("ACP_OK"),
		);
		expect(exitCode).toBe(0);
		const lines = vi.mocked(io.writeOut).mock.calls.map(([line]) => String(line).trim()).filter(Boolean);
		expect(lines).toHaveLength(2);
		expect(JSON.parse(lines[0]!)).toMatchObject({
			type: "session_update",
			notification: {
				sessionId: "session-1",
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP_OK" } },
			},
		});
		expect(JSON.parse(lines[1]!)).toEqual({ type: "stop", stopReason: "end_turn" });
	});

	it("reads a prompt from piped stdin when no positional prompt is supplied", async () => {
		const io = memoryIO({ readStdin: vi.fn(async () => "from stdin") });
		const calls: ConnectAcpSessionOptions[] = [];
		await runAcpMode(parseAcpArgs(["--command", "fake-agent"]), io, fakeConnect("ok", calls));
		expect(io.readStdin).toHaveBeenCalledOnce();
		expect(calls).toHaveLength(1);
	});

	it("lists plugin-contributed external agents without starting a process", async () => {
		const agents: AcpExternalAgent[] = [
			{
				id: "fixture",
				qualifiedId: "fixture-acp:fixture",
				pluginId: "fixture-acp",
				pluginName: "Fixture ACP",
				name: "Fixture Agent",
				command: "fixture-agent",
				args: ["acp"],
				source: "user",
			},
		];
		const io = memoryIO({ loadExternalAgents: vi.fn(async () => ({ agents, warnings: [] })) });
		await expect(runAcpMode(parseAcpArgs(["--list-agents"]), io)).resolves.toBe(0);
		expect(io.writeOut).toHaveBeenCalledWith(expect.stringContaining("fixture-acp:fixture"));
	});

	it("reports no installed plugins only when discovery completed without warnings", async () => {
		const io = memoryIO({ loadExternalAgents: vi.fn(async () => ({ agents: [], warnings: [] })) });
		await expect(runAcpMode(parseAcpArgs(["--list-agents"]), io)).resolves.toBe(0);
		expect(io.writeOut).toHaveBeenCalledWith("No external agent plugins installed.\n");
		expect(io.writeErr).not.toHaveBeenCalled();
	});

	it("does not claim that no plugins are installed when discovery reports warnings", async () => {
		const io = memoryIO({
			loadExternalAgents: vi.fn(async () => ({
				agents: [],
				warnings: ["Could not read ACP plugin directory C:\\plugins: EACCES"],
			})),
		});
		await expect(runAcpMode(parseAcpArgs(["--list-agents"]), io)).resolves.toBe(0);
		expect(io.writeOut).not.toHaveBeenCalledWith(expect.stringContaining("No external agent plugins installed."));
		expect(io.writeErr).toHaveBeenCalledWith(
			expect.stringContaining("Could not read ACP plugin directory C:\\plugins: EACCES"),
		);
	});

	it("loads project external agents only after the project is trusted", async () => {
		const { projectDir, agentDir } = await createExternalAgentFixture();
		await expect(listDefaultExternalAgents(projectDir)).resolves.toEqual(["user-acp:user-agent"]);

		await writeFile(join(agentDir, "trust.json"), JSON.stringify({ [resolve(projectDir)]: true }));
		await expect(listDefaultExternalAgents(projectDir)).resolves.toEqual([
			"project-acp:project-agent",
			"user-acp:user-agent",
		]);
	});

	it("honors default project trust while letting an explicit denial win", async () => {
		const { projectDir, agentDir } = await createExternalAgentFixture();
		await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
		await expect(listDefaultExternalAgents(projectDir)).resolves.toEqual([
			"project-acp:project-agent",
			"user-acp:user-agent",
		]);

		await writeFile(join(agentDir, "trust.json"), JSON.stringify({ [resolve(projectDir)]: false }));
		await expect(listDefaultExternalAgents(projectDir)).resolves.toEqual(["user-acp:user-agent"]);
	});

	it("uses the shared ACP discovery module for default listing", async () => {
		const { projectDir } = await createExternalAgentFixture();
		const discover = vi.spyOn(codingAgent, "listStepAcpAgents").mockResolvedValueOnce({ agents: [], warnings: [] });
		const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		try {
			await runAcpMode(parseAcpArgs(["--list-agents", "--cwd", projectDir, "--mode", "json"]));
			expect(discover).toHaveBeenCalledWith({
				cwd: resolve(projectDir),
				env: process.env,
				projectTrusted: false,
			});
		} finally {
			write.mockRestore();
			discover.mockRestore();
		}
	});

	it("launches the selected plugin agent with its declared command and args", async () => {
		const agents: AcpExternalAgent[] = [
			{
				id: "custom",
				qualifiedId: "acp-plugin:custom",
				pluginId: "acp-plugin",
				pluginName: "ACP Plugin",
				name: "Custom Agent",
				command: "custom-agent",
				args: ["acp", "--stdio"],
				env: { FIXTURE: "yes" },
				source: "user",
			},
		];
		const io = memoryIO({ loadExternalAgents: vi.fn(async () => ({ agents, warnings: [] })) });
		const calls: ConnectAcpSessionOptions[] = [];
		await expect(
			runAcpMode(parseAcpArgs(["--agent", "acp-plugin:custom", "hello"]), io, fakeConnect("ok", calls)),
		).resolves.toBe(0);
		expect(calls[0]).toMatchObject({
			command: "custom-agent",
			args: ["acp", "--stdio"],
			env: expect.objectContaining({ FIXTURE: "yes" }),
		});
	});

	it("passes a minimal environment with explicit plugin values to the adapter", async () => {
		const agents: AcpExternalAgent[] = [
			{
				id: "custom",
				qualifiedId: "acp-plugin:custom",
				pluginId: "acp-plugin",
				pluginName: "ACP Plugin",
				name: "Custom Agent",
				command: "custom-agent",
				args: ["acp"],
				env: { GEMINI_API_KEY: "declared-key", CUSTOM_AGENT_VALUE: "yes" },
				source: "user",
			},
		];
		const io = memoryIO({
			env: { PATH: "/trusted/bin", HOME: "/home/tester", STEP_ACP_HOST_SECRET: "host-secret" },
			loadExternalAgents: vi.fn(async () => ({ agents, warnings: [] })),
		});
		const calls: ConnectAcpSessionOptions[] = [];
		await expect(
			runAcpMode(parseAcpArgs(["--agent", "acp-plugin:custom", "hello"]), io, fakeConnect("ok", calls)),
		).resolves.toBe(0);
		expect(calls[0]?.env).toEqual({
			PATH: "/trusted/bin",
			HOME: "/home/tester",
			GEMINI_API_KEY: "declared-key",
			CUSTOM_AGENT_VALUE: "yes",
		});
	});

	it("reports discovery warnings while selecting an agent", async () => {
		const agents: AcpExternalAgent[] = [
			{
				id: "custom",
				qualifiedId: "acp-plugin:custom",
				pluginId: "acp-plugin",
				pluginName: "ACP Plugin",
				name: "Custom Agent",
				command: "custom-agent",
				args: ["acp", "--stdio"],
				source: "user",
			},
		];
		const io = memoryIO({
			loadExternalAgents: vi.fn(async () => ({
				agents,
				warnings: ["Could not read ACP plugin directory C:\\plugins: EACCES"],
			})),
		});
		const calls: ConnectAcpSessionOptions[] = [];
		await expect(
			runAcpMode(parseAcpArgs(["--agent", "acp-plugin:custom", "hello"]), io, fakeConnect("ok", calls)),
		).resolves.toBe(0);
		expect(io.writeErr).toHaveBeenCalledWith(
			expect.stringContaining("Could not read ACP plugin directory C:\\plugins: EACCES"),
		);
		expect(calls[0]).toMatchObject({ command: "custom-agent" });
	});
});
