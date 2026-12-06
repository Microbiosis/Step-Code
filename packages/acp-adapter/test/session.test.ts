import { agent, methods, type SessionNotification } from "@agentclientprotocol/sdk";
import { describe, expect, it, vi } from "vitest";
import { type AcpClientHandlers, connectAcpSession } from "../src/index.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function textUpdate(sessionId: string, text: string): SessionNotification {
	return {
		sessionId,
		update: {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text },
		},
	};
}

describe("ACP session client", () => {
	it("initializes, creates a session, and delivers live updates before the prompt settles", async () => {
		const updateSeen = deferred();
		const releasePrompt = deferred();
		const updates: SessionNotification[] = [];
		const fake = agent({ name: "fake-agent" });
		fake.onRequest(methods.agent.initialize, async () => ({ protocolVersion: 1, agentCapabilities: {} }));
		fake.onRequest(methods.agent.session.new, async () => ({ sessionId: "session-1" }));
		fake.onRequest(methods.agent.session.prompt, async (ctx) => {
			await ctx.client.notify(methods.client.session.update, textUpdate("session-1", "hello"));
			await releasePrompt.promise;
			return { stopReason: "end_turn" };
		});

		const handlers: AcpClientHandlers = {
			onUpdate: async (notification) => {
				updates.push(notification);
				updateSeen.resolve();
			},
			onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
		};
		const session = await connectAcpSession({
			cwd: process.cwd(),
			handlers,
			connect: (app) => app.connect(fake),
		});
		let settled = false;
		const pending = session.prompt("hi").then((response) => {
			settled = true;
			return response;
		});

		await updateSeen.promise;
		expect(settled).toBe(false);
		expect(updates).toEqual([textUpdate("session-1", "hello")]);
		releasePrompt.resolve();
		await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
		await session.close();
	});

	it("advertises implemented client capabilities and delegates permission decisions", async () => {
		let initializeParams: unknown;
		const fake = agent({ name: "fake-agent" });
		fake.onRequest(methods.agent.initialize, async (ctx) => {
			initializeParams = ctx.params;
			return { protocolVersion: 1, agentCapabilities: {} };
		});
		fake.onRequest(methods.agent.session.new, async () => ({ sessionId: "session-1" }));
		fake.onRequest(methods.agent.session.prompt, async (ctx) => {
			const response = await ctx.client.request(methods.client.session.requestPermission, {
				sessionId: "session-1",
				toolCall: { toolCallId: "tool-1", kind: "execute", title: "Run command", status: "pending" },
				options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
			});
			expect(response.outcome).toEqual({ outcome: "selected", optionId: "allow-once" });
			return { stopReason: "end_turn" };
		});

		const onPermission = vi.fn<AcpClientHandlers["onPermission"]>(async () => ({
			outcome: { outcome: "selected", optionId: "allow-once" },
		}));
		const session = await connectAcpSession({
			cwd: process.cwd(),
			handlers: {
				onUpdate: async () => {},
				onPermission,
				onReadTextFile: async () => ({ content: "fixture" }),
				onWriteTextFile: async () => {},
				onCreateTerminal: async () => ({ terminalId: "terminal-1" }),
				onTerminalOutput: async () => ({ output: "", truncated: false }),
				onReleaseTerminal: async () => {},
				onWaitForTerminalExit: async () => ({ exitCode: 0 }),
				onKillTerminal: async () => {},
			},
			connect: (app) => app.connect(fake),
		});

		expect(initializeParams).toMatchObject({
			protocolVersion: 1,
			clientCapabilities: {
				fs: { readTextFile: true, writeTextFile: true },
				terminal: true,
				plan: {},
			},
		});
		await session.prompt("run");
		expect(onPermission.mock.calls[0]?.[0]).toMatchObject({
			sessionId: "session-1",
			toolCall: { toolCallId: "tool-1" },
		});
		await session.close();
	});

	it("rejects an agent that negotiates an unsupported protocol version", async () => {
		const fake = agent({ name: "future-agent" });
		fake.onRequest(methods.agent.initialize, async () => ({ protocolVersion: 99, agentCapabilities: {} }));
		const close = vi.fn();
		await expect(
			connectAcpSession({
				cwd: process.cwd(),
				handlers: {
					onUpdate: async () => {},
					onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
				},
				connect: (app) => {
					const connection = app.connect(fake);
					connection.close = close;
					return connection;
				},
			}),
		).rejects.toThrow("unsupported ACP protocol version 99");
		expect(close).toHaveBeenCalledOnce();
	});

	it("sends session/cancel when the prompt signal aborts", async () => {
		const updateSeen = deferred();
		const cancelled = deferred();
		let cancelCount = 0;
		const fake = agent({ name: "fake-agent" });
		fake.onRequest(methods.agent.initialize, async () => ({ protocolVersion: 1, agentCapabilities: {} }));
		fake.onRequest(methods.agent.session.new, async () => ({ sessionId: "session-1" }));
		fake.onNotification(methods.agent.session.cancel, async () => {
			cancelCount += 1;
			cancelled.resolve();
		});
		fake.onRequest(methods.agent.session.prompt, async (ctx) => {
			await ctx.client.notify(methods.client.session.update, textUpdate("session-1", "working"));
			await cancelled.promise;
			return { stopReason: "cancelled" };
		});

		const session = await connectAcpSession({
			cwd: process.cwd(),
			handlers: {
				onUpdate: async () => updateSeen.resolve(),
				onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			},
			connect: (app) => app.connect(fake),
		});
		const controller = new AbortController();
		const pending = session.prompt("wait", { signal: controller.signal });
		await updateSeen.promise;
		controller.abort();
		await expect(pending).resolves.toEqual({ stopReason: "cancelled" });
		expect(cancelCount).toBe(1);
		await session.close();
	});
});
