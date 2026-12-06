import {
	type ActiveSession,
	type ClientApp,
	type ClientCapabilities,
	type ClientConnection,
	client,
	type InitializeResponse,
	methods,
	PROTOCOL_VERSION,
	type PromptResponse,
} from "@agentclientprotocol/sdk";
import { spawnAcpConnection } from "./process.ts";
import type { AcpClientHandlers, AcpSession, ConnectAcpSessionOptions } from "./types.ts";

export type {
	CreateElicitationRequest,
	CreateElicitationResponse,
	CreateTerminalRequest,
	CreateTerminalResponse,
	KillTerminalRequest,
	PermissionOption,
	PromptResponse,
	ReadTextFileRequest,
	ReadTextFileResponse,
	ReleaseTerminalRequest,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionNotification,
	SessionUpdate,
	TerminalOutputRequest,
	TerminalOutputResponse,
	WaitForTerminalExitRequest,
	WaitForTerminalExitResponse,
	WriteTextFileRequest,
} from "@agentclientprotocol/sdk";
export { resolveAcpEnvironment } from "./environment.ts";
export type {
	AcpClientHandlers,
	AcpSession,
	ConnectAcpSessionOptions,
	MaybePromise,
} from "./types.ts";

function hasTerminalSupport(handlers: AcpClientHandlers): boolean {
	return Boolean(
		handlers.onCreateTerminal &&
			handlers.onTerminalOutput &&
			handlers.onReleaseTerminal &&
			handlers.onWaitForTerminalExit &&
			handlers.onKillTerminal,
	);
}

function clientCapabilities(handlers: AcpClientHandlers): ClientCapabilities {
	const fs =
		handlers.onReadTextFile || handlers.onWriteTextFile
			? {
					readTextFile: Boolean(handlers.onReadTextFile),
					writeTextFile: Boolean(handlers.onWriteTextFile),
				}
			: undefined;
	return {
		...(fs ? { fs } : {}),
		...(hasTerminalSupport(handlers) ? { terminal: true } : {}),
		plan: {},
	};
}

function createClientApp(handlers: AcpClientHandlers): ClientApp {
	const app = client({ name: "stepcode-acp" });
	app.onRequest(methods.client.session.requestPermission, ({ params, signal }) =>
		handlers.onPermission(params, signal),
	);
	if (handlers.onReadTextFile) {
		app.onRequest(methods.client.fs.readTextFile, ({ params, signal }) => handlers.onReadTextFile!(params, signal));
	}
	if (handlers.onWriteTextFile) {
		app.onRequest(methods.client.fs.writeTextFile, ({ params, signal }) => handlers.onWriteTextFile!(params, signal));
	}
	if (handlers.onCreateTerminal) {
		app.onRequest(methods.client.terminal.create, ({ params, signal }) => handlers.onCreateTerminal!(params, signal));
	}
	if (handlers.onTerminalOutput) {
		app.onRequest(methods.client.terminal.output, ({ params, signal }) => handlers.onTerminalOutput!(params, signal));
	}
	if (handlers.onReleaseTerminal) {
		app.onRequest(methods.client.terminal.release, ({ params, signal }) =>
			handlers.onReleaseTerminal!(params, signal),
		);
	}
	if (handlers.onWaitForTerminalExit) {
		app.onRequest(methods.client.terminal.waitForExit, ({ params, signal }) =>
			handlers.onWaitForTerminalExit!(params, signal),
		);
	}
	if (handlers.onKillTerminal) {
		app.onRequest(methods.client.terminal.kill, ({ params, signal }) => handlers.onKillTerminal!(params, signal));
	}
	if (handlers.onElicitation) {
		app.onRequest(methods.client.elicitation.create, ({ params, signal }) => handlers.onElicitation!(params, signal));
	}
	return app;
}

class AcpSessionImpl implements AcpSession {
	readonly sessionId: string;
	readonly initializeResponse: InitializeResponse;
	private readonly active: ActiveSession;
	private readonly connection: ClientConnection;
	private readonly handlers: AcpClientHandlers;
	private closed = false;
	private cancelPromise: Promise<void> | undefined;

	constructor(
		connection: ClientConnection,
		active: ActiveSession,
		initializeResponse: InitializeResponse,
		handlers: AcpClientHandlers,
	) {
		this.connection = connection;
		this.active = active;
		this.initializeResponse = initializeResponse;
		this.handlers = handlers;
		this.sessionId = active.sessionId;
	}

	async prompt(text: string, options?: { signal?: AbortSignal }): Promise<PromptResponse> {
		if (this.closed) throw new Error("ACP session is closed");
		const signal = options?.signal;
		if (signal?.aborted) {
			await this.cancel();
			return { stopReason: "cancelled" };
		}

		const requestAbort = new AbortController();
		const onAbort = (): void => {
			this.cancelPromise = this.connection.agent
				.notify(methods.agent.session.cancel, { sessionId: this.sessionId })
				.catch(() => {});
			requestAbort.abort(signal?.reason);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		const pending = this.active.prompt(text, {
			cancellationSignal: requestAbort.signal,
			stopWaitingOnCancel: true,
		});
		void pending.catch(() => {});

		try {
			for (;;) {
				const message = await this.active.nextUpdate();
				if (message.kind === "stop") {
					await pending;
					return message.response;
				}
				await this.handlers.onUpdate(message.notification);
			}
		} catch (error) {
			if (signal?.aborted) {
				await this.cancelPromise;
				return { stopReason: "cancelled" };
			}
			await this.cancel().catch(() => {});
			throw error;
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
	}

	async cancel(): Promise<void> {
		if (this.closed) return;
		this.cancelPromise ??= this.connection.agent.notify(methods.agent.session.cancel, {
			sessionId: this.sessionId,
		});
		await this.cancelPromise;
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.active.dispose();
		this.connection.close();
		await this.connection.closed;
	}
}

/** Connect to an ACP agent, negotiate stable v1, and create a workspace session. */
export async function connectAcpSession(options: ConnectAcpSessionOptions): Promise<AcpSession> {
	if (!options.connect && !options.command) throw new Error("An ACP agent command is required");
	const app = createClientApp(options.handlers);
	const connection = options.connect
		? await options.connect(app)
		: spawnAcpConnection(app, {
				command: options.command!,
				args: options.args ?? ["acp"],
				cwd: options.cwd,
				...(options.env ? { env: options.env } : {}),
				...(options.onStderr ? { onStderr: options.onStderr } : {}),
			});
	let active: ActiveSession | undefined;
	try {
		if (options.signal?.aborted) throw options.signal.reason ?? new Error("ACP connection aborted");
		const initializeResponse = await connection.agent.request(
			methods.agent.initialize,
			{
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: clientCapabilities(options.handlers),
				clientInfo: options.clientInfo ?? { name: "stepcode", version: "0.84.4" },
			},
			options.signal ? { cancellationSignal: options.signal } : undefined,
		);
		if (initializeResponse.protocolVersion > PROTOCOL_VERSION) {
			throw new Error(`Agent negotiated unsupported ACP protocol version ${initializeResponse.protocolVersion}`);
		}
		active = await connection.agent
			.buildSession({
				cwd: options.cwd,
				mcpServers: [],
				...(options.additionalDirectories?.length ? { additionalDirectories: options.additionalDirectories } : {}),
			})
			.start(options.signal ? { cancellationSignal: options.signal } : undefined);
		return new AcpSessionImpl(connection, active, initializeResponse, options.handlers);
	} catch (error) {
		active?.dispose();
		connection.close(error);
		throw error;
	}
}
