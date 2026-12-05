import type {
	ClientApp,
	ClientConnection,
	CreateElicitationRequest,
	CreateElicitationResponse,
	CreateTerminalRequest,
	CreateTerminalResponse,
	Implementation,
	InitializeResponse,
	KillTerminalRequest,
	PromptResponse,
	ReadTextFileRequest,
	ReadTextFileResponse,
	ReleaseTerminalRequest,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionNotification,
	TerminalOutputRequest,
	TerminalOutputResponse,
	WaitForTerminalExitRequest,
	WaitForTerminalExitResponse,
	WriteTextFileRequest,
} from "@agentclientprotocol/sdk";

export type MaybePromise<T> = T | Promise<T>;

/** Host-owned ACP client capabilities. Policy and user interaction stay outside the adapter. */
export interface AcpClientHandlers {
	onUpdate(notification: SessionNotification): MaybePromise<void>;
	onPermission(request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse>;
	onReadTextFile?(request: ReadTextFileRequest, signal: AbortSignal): Promise<ReadTextFileResponse>;
	onWriteTextFile?(request: WriteTextFileRequest, signal: AbortSignal): Promise<void>;
	onCreateTerminal?(request: CreateTerminalRequest, signal: AbortSignal): Promise<CreateTerminalResponse>;
	onTerminalOutput?(request: TerminalOutputRequest, signal: AbortSignal): Promise<TerminalOutputResponse>;
	onReleaseTerminal?(request: ReleaseTerminalRequest, signal: AbortSignal): Promise<void>;
	onWaitForTerminalExit?(
		request: WaitForTerminalExitRequest,
		signal: AbortSignal,
	): Promise<WaitForTerminalExitResponse>;
	onKillTerminal?(request: KillTerminalRequest, signal: AbortSignal): Promise<void>;
	onElicitation?(request: CreateElicitationRequest, signal: AbortSignal): Promise<CreateElicitationResponse>;
}

export interface ConnectAcpSessionOptions {
	cwd: string;
	handlers: AcpClientHandlers;
	/** Additional workspace roots advertised to the agent. */
	additionalDirectories?: string[];
	/** Optional startup cancellation signal. */
	signal?: AbortSignal;
	/** Agent executable. Required unless an already-connected client is supplied. */
	command?: string;
	/** Agent arguments. Defaults to `["acp"]`. */
	args?: string[];
	/** Additional environment values for the agent process. */
	env?: Record<string, string>;
	/** Identity sent during ACP initialization. */
	clientInfo?: Implementation;
	/** Agent diagnostics, already separated from the protocol stream. */
	onStderr?: (chunk: string) => void;
	/** Test or embedder hook for an already-connected ACP client. */
	connect?: (app: ClientApp) => ClientConnection | Promise<ClientConnection>;
}

export interface AcpSession {
	readonly sessionId: string;
	readonly initializeResponse: InitializeResponse;
	prompt(text: string, options?: { signal?: AbortSignal }): Promise<PromptResponse>;
	cancel(): Promise<void>;
	close(): Promise<void>;
}
