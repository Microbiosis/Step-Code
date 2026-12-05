import type { AcpSession, ConnectAcpSessionOptions } from "@step-harness/acp-adapter";
import { describe, expect, it, vi } from "vitest";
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
});

describe("step acp output", () => {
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
		const io = memoryIO({ loadExternalAgents: vi.fn(async () => agents) });
		await expect(runAcpMode(parseAcpArgs(["--list-agents"]), io)).resolves.toBe(0);
		expect(io.writeOut).toHaveBeenCalledWith(expect.stringContaining("fixture-acp:fixture"));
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
		const io = memoryIO({ loadExternalAgents: vi.fn(async () => agents) });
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
});
