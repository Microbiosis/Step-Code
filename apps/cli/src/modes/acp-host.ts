import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
	type AcpClientHandlers,
	type CreateTerminalRequest,
	type CreateTerminalResponse,
	type KillTerminalRequest,
	type PermissionOption,
	type ReadTextFileRequest,
	type ReleaseTerminalRequest,
	type RequestPermissionRequest,
	resolveAcpEnvironment,
	type SessionNotification,
	type TerminalOutputRequest,
	type TerminalOutputResponse,
	type WaitForTerminalExitRequest,
	type WaitForTerminalExitResponse,
	type WriteTextFileRequest,
} from "@step-harness/acp-adapter";

export type AcpApprovalPolicy = "confirm" | "allow" | "deny";

export interface AcpHostIO {
	env: NodeJS.ProcessEnv;
	isInteractive: boolean;
	confirm(message: string, options: Array<{ id: string; label: string }>): Promise<string | undefined>;
}

function isInside(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function realpathWithMissing(path: string): string {
	const suffix: string[] = [];
	let current = path;
	for (;;) {
		try {
			return resolve(realpathSync(current), ...suffix.reverse());
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const parent = dirname(current);
			if (parent === current) throw error;
			suffix.push(basename(current));
			current = parent;
		}
	}
}

/** Real-path-aware workspace boundary for ACP file and terminal callbacks. */
export class WorkspacePolicy {
	readonly roots: readonly string[];

	constructor(roots: string[]) {
		if (roots.length === 0) throw new Error("At least one workspace root is required");
		this.roots = roots.map((root) => {
			const absolute = resolve(root);
			if (!statSync(absolute).isDirectory()) throw new Error(`Workspace root is not a directory: ${absolute}`);
			return realpathSync(absolute);
		});
	}

	assertInside(path: string): string {
		if (!isAbsolute(path)) throw new Error(`ACP paths must be absolute: ${path}`);
		const candidate = realpathWithMissing(resolve(path));
		if (!this.roots.some((root) => isInside(root, candidate))) {
			throw new Error(`Path is outside the ACP workspace: ${path}`);
		}
		return candidate;
	}
}

function abortError(signal: AbortSignal): Error {
	const reason = signal.reason;
	return reason instanceof Error ? reason : new Error("Operation aborted");
}

function throwIfAborted(signal: AbortSignal): void {
	if (signal.aborted) throw abortError(signal);
}

function truncateUtf8(value: string, limit: number): { value: string; truncated: boolean } {
	const bytes = Buffer.from(value, "utf8");
	if (bytes.length <= limit) return { value, truncated: false };
	let slice = bytes.subarray(Math.max(0, bytes.length - limit));
	while (slice.length > 0 && (slice[0]! & 0xc0) === 0x80) slice = slice.subarray(1);
	return { value: slice.toString("utf8"), truncated: true };
}

async function settleTerminal(entry: TerminalEntry, timeoutMs: number): Promise<void> {
	if (entry.exitCode !== null || entry.signal !== null) return;
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<void>((resolve) => {
		timer = setTimeout(() => {
			entry.child.kill("SIGKILL");
			resolve();
		}, timeoutMs);
		timer.unref();
	});
	try {
		await Promise.race([entry.done, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

interface TerminalEntry {
	child: ChildProcess;
	output: string;
	truncated: boolean;
	limit: number;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	done: Promise<void>;
	released: boolean;
}

/** Workspace-scoped terminal backend for ACP terminal methods. */
export class WorkspaceTerminalManager {
	private readonly entries = new Map<string, TerminalEntry>();
	private readonly workspace: WorkspacePolicy;
	private readonly env: NodeJS.ProcessEnv;

	constructor(workspace: WorkspacePolicy, env: NodeJS.ProcessEnv) {
		this.workspace = workspace;
		this.env = env;
	}

	create(request: CreateTerminalRequest, signal: AbortSignal): CreateTerminalResponse {
		throwIfAborted(signal);
		const cwd = request.cwd ? this.workspace.assertInside(request.cwd) : this.workspace.roots[0]!;
		const requestEnv = Object.fromEntries((request.env ?? []).map(({ name, value }) => [name, value]));
		const child = spawn(request.command, request.args ?? [], {
			cwd,
			env: resolveAcpEnvironment(this.env, requestEnv),
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		const terminalId = randomUUID();
		const limit = Math.max(0, request.outputByteLimit ?? 1024 * 1024);
		let resolveDone!: () => void;
		const done = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		const entry: TerminalEntry = {
			child,
			output: "",
			truncated: false,
			limit,
			exitCode: null,
			signal: null,
			done,
			released: false,
		};
		this.entries.set(terminalId, entry);
		const append = (chunk: Buffer): void => {
			const next = truncateUtf8(entry.output + chunk.toString("utf8"), entry.limit);
			entry.output = next.value;
			entry.truncated ||= next.truncated;
		};
		child.stdout?.on("data", append);
		child.stderr?.on("data", append);
		child.once("exit", (code, exitSignal) => {
			entry.exitCode = code;
			entry.signal = exitSignal;
		});
		child.once("close", () => resolveDone());
		child.once("error", () => resolveDone());
		return { terminalId };
	}

	private require(terminalId: string): TerminalEntry {
		const entry = this.entries.get(terminalId);
		if (!entry || entry.released) throw new Error(`Unknown ACP terminal: ${terminalId}`);
		return entry;
	}

	output(request: TerminalOutputRequest): TerminalOutputResponse {
		const entry = this.require(request.terminalId);
		return {
			output: entry.output,
			truncated: entry.truncated,
			...(entry.exitCode !== null || entry.signal !== null
				? { exitStatus: { exitCode: entry.exitCode, signal: entry.signal } }
				: {}),
		};
	}

	async waitForExit(request: WaitForTerminalExitRequest, signal: AbortSignal): Promise<WaitForTerminalExitResponse> {
		const entry = this.require(request.terminalId);
		throwIfAborted(signal);
		let onAbort: (() => void) | undefined;
		const aborted = new Promise<never>((_resolve, reject) => {
			onAbort = () => reject(abortError(signal));
			signal.addEventListener("abort", onAbort, { once: true });
		});
		try {
			await Promise.race([entry.done, aborted]);
		} finally {
			if (onAbort) signal.removeEventListener("abort", onAbort);
		}
		return { exitCode: entry.exitCode, signal: entry.signal };
	}

	kill(request: KillTerminalRequest): void {
		const entry = this.require(request.terminalId);
		if (entry.exitCode === null && entry.signal === null) entry.child.kill("SIGTERM");
	}

	release(request: ReleaseTerminalRequest): void {
		const entry = this.require(request.terminalId);
		entry.released = true;
		if (entry.exitCode === null && entry.signal === null) entry.child.kill("SIGTERM");
		void entry.done.then(() => this.entries.delete(request.terminalId));
	}

	async dispose(): Promise<void> {
		const entries = [...this.entries.values()];
		for (const entry of entries) {
			entry.released = true;
			if (entry.exitCode === null && entry.signal === null) entry.child.kill("SIGTERM");
		}
		await Promise.all(entries.map((entry) => settleTerminal(entry, 2_000)));
		this.entries.clear();
	}
}

function formatPermissionRequest(request: RequestPermissionRequest): string {
	const tool = request.toolCall;
	const label = tool.title || tool.name || tool.toolCallId;
	const kind = tool.kind ? ` (${tool.kind})` : "";
	const status = tool.status ? ` — ${tool.status}` : "";
	return `ACP permission requested: ${label}${kind}${status}`;
}

function choosePermissionOption(options: PermissionOption[], policy: AcpApprovalPolicy): PermissionOption | undefined {
	if (policy === "allow") {
		return (
			options.find((option) => option.kind === "allow_once") ??
			options.find((option) => option.kind === "allow_always")
		);
	}
	return (
		options.find((option) => option.kind === "reject_once") ??
		options.find((option) => option.kind === "reject_always")
	);
}

async function authorize(
	io: AcpHostIO,
	policy: AcpApprovalPolicy,
	message: string,
	signal: AbortSignal,
): Promise<boolean> {
	throwIfAborted(signal);
	if (policy === "allow") return true;
	if (policy === "deny" || !io.isInteractive) return false;
	const selected = await io.confirm(message, [
		{ id: "allow-once", label: "Allow once" },
		{ id: "reject-once", label: "Deny" },
	]);
	throwIfAborted(signal);
	return selected === "allow-once";
}

export interface CreateAcpHandlersOptions {
	workspace: WorkspacePolicy;
	terminals: WorkspaceTerminalManager;
	policy: AcpApprovalPolicy;
	io: AcpHostIO;
	onUpdate(notification: SessionNotification): Promise<void> | void;
}

/** Build the host callbacks advertised to the ACP agent. */
export function createAcpHandlers(options: CreateAcpHandlersOptions): AcpClientHandlers {
	const { workspace, terminals, policy, io, onUpdate } = options;
	return {
		onUpdate,
		onPermission: async (request, signal) => {
			throwIfAborted(signal);
			if (policy === "confirm" && io.isInteractive) {
				const selected = await io.confirm(
					formatPermissionRequest(request),
					request.options.map((option) => ({ id: option.optionId, label: option.name })),
				);
				throwIfAborted(signal);
				return selected
					? { outcome: { outcome: "selected", optionId: selected } }
					: { outcome: { outcome: "cancelled" } };
			}
			const selected = choosePermissionOption(request.options, policy === "confirm" ? "deny" : policy);
			return selected
				? { outcome: { outcome: "selected", optionId: selected.optionId } }
				: { outcome: { outcome: "cancelled" } };
		},
		onReadTextFile: async (request: ReadTextFileRequest) => {
			const path = workspace.assertInside(request.path);
			const content = readFileSync(path, "utf8");
			if (request.line == null && request.limit == null) return { content };
			const lines = content.split(/\r?\n/u);
			const start = Math.max(0, (request.line ?? 1) - 1);
			const end = request.limit == null ? undefined : start + Math.max(0, request.limit);
			return { content: lines.slice(start, end).join("\n") };
		},
		onWriteTextFile: async (request: WriteTextFileRequest, signal) => {
			const path = workspace.assertInside(request.path);
			if (!(await authorize(io, policy, `ACP write requested: ${request.path}`, signal))) {
				throw new Error("User denied ACP file write");
			}
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, request.content, "utf8");
		},
		onCreateTerminal: async (request, signal) => {
			if (!(await authorize(io, policy, `ACP terminal requested: ${request.command}`, signal))) {
				throw new Error("User denied ACP terminal");
			}
			return terminals.create(request, signal);
		},
		onTerminalOutput: async (request) => terminals.output(request),
		onReleaseTerminal: async (request) => terminals.release(request),
		onWaitForTerminalExit: async (request, signal) => terminals.waitForExit(request, signal),
		onKillTerminal: async (request) => terminals.kill(request),
	};
}
