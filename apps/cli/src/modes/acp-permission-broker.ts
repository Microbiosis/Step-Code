import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Kind of host decision being delegated. */
export type DelegatedPermissionType = "permission" | "write" | "terminal";

export interface DelegatedPermissionOption {
	optionId: string;
	name: string;
	kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface DelegatedPermissionRequest {
	requestId: string;
	type: DelegatedPermissionType;
	summary: string;
	options: DelegatedPermissionOption[];
	details?: unknown;
	createdAt: string;
	expiresAt: string;
}

/** Shorthand decisions accepted in addition to an exact optionId. */
export const DELEGATED_DECISIONS = ["allow", "allow_always", "reject", "reject_always", "cancel"] as const;

export type DelegatedPermissionEvent =
	| { type: "permission_request"; request: DelegatedPermissionRequest }
	| { type: "permission_decided"; requestId: string; decision: string; optionId?: string; timedOut: boolean };

/** Result of a delegated decision. `undefined` optionId means the request was cancelled or rejected without a match. */
export interface DelegatedPermissionResult {
	optionId?: string;
	cancelled: boolean;
}

export interface PermissionBroker {
	request(
		input: {
			type: DelegatedPermissionType;
			summary: string;
			options: DelegatedPermissionOption[];
			details?: unknown;
		},
		signal: AbortSignal,
	): Promise<DelegatedPermissionResult>;
}

const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/u;

function pendingDir(root: string): string {
	return join(root, "pending");
}

function decisionDir(root: string): string {
	return join(root, "decisions");
}

function writeJsonAtomic(path: string, value: unknown): void {
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
	renameSync(temporary, path);
}

function assertRequestId(requestId: string): void {
	if (!REQUEST_ID.test(requestId)) throw new Error(`Invalid permission request id: ${requestId}`);
}

const KIND_PREFERENCE: Record<string, DelegatedPermissionOption["kind"][]> = {
	allow: ["allow_once", "allow_always"],
	allow_always: ["allow_always", "allow_once"],
	reject: ["reject_once", "reject_always"],
	reject_always: ["reject_always", "reject_once"],
};

/** Map a decision (shorthand or exact optionId) onto an option offered by the agent. */
export function resolveDelegatedDecision(
	options: readonly DelegatedPermissionOption[],
	decision: string,
): DelegatedPermissionResult {
	if (decision === "cancel") return { cancelled: true };
	const exact = options.find((option) => option.optionId === decision);
	if (exact) return { optionId: exact.optionId, cancelled: false };
	for (const kind of KIND_PREFERENCE[decision] ?? []) {
		const match = options.find((option) => option.kind === kind);
		if (match) return { optionId: match.optionId, cancelled: false };
	}
	return { cancelled: true };
}

function rejectDecision(options: readonly DelegatedPermissionOption[]): DelegatedPermissionResult {
	return resolveDelegatedDecision(options, "reject");
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolvePromise, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolvePromise();
		}, ms);
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(signal.reason instanceof Error ? signal.reason : new Error("Operation aborted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

export interface FilePermissionBrokerOptions {
	/** Directory shared with the deciding process. */
	dir: string;
	/** Undecided requests are rejected after this many milliseconds. */
	timeoutMs: number;
	pollMs?: number;
	emit(event: DelegatedPermissionEvent): void;
	now?: () => number;
}

/**
 * Delegates ACP permission decisions to another process through a directory:
 * each request is written to `pending/<id>.json`, and the caller answers with
 * `decisions/<id>.json`. Undecided requests fail closed after the timeout.
 */
export class FilePermissionBroker implements PermissionBroker {
	private readonly dir: string;
	private readonly timeoutMs: number;
	private readonly pollMs: number;
	private readonly emit: (event: DelegatedPermissionEvent) => void;
	private readonly now: () => number;

	constructor(options: FilePermissionBrokerOptions) {
		this.dir = resolve(options.dir);
		this.timeoutMs = options.timeoutMs;
		this.pollMs = options.pollMs ?? 250;
		this.emit = options.emit;
		this.now = options.now ?? Date.now;
		mkdirSync(pendingDir(this.dir), { recursive: true });
		mkdirSync(decisionDir(this.dir), { recursive: true });
	}

	async request(
		input: {
			type: DelegatedPermissionType;
			summary: string;
			options: DelegatedPermissionOption[];
			details?: unknown;
		},
		signal: AbortSignal,
	): Promise<DelegatedPermissionResult> {
		const requestId = randomUUID().replaceAll("-", "").slice(0, 12);
		const created = this.now();
		const request: DelegatedPermissionRequest = {
			requestId,
			type: input.type,
			summary: input.summary,
			options: input.options,
			...(input.details === undefined ? {} : { details: input.details }),
			createdAt: new Date(created).toISOString(),
			expiresAt: new Date(created + this.timeoutMs).toISOString(),
		};
		const pendingPath = join(pendingDir(this.dir), `${requestId}.json`);
		const decisionPath = join(decisionDir(this.dir), `${requestId}.json`);
		writeJsonAtomic(pendingPath, request);
		this.emit({ type: "permission_request", request });
		try {
			while (this.now() - created < this.timeoutMs) {
				if (existsSync(decisionPath)) {
					const decision = readDecision(decisionPath);
					const result = resolveDelegatedDecision(input.options, decision);
					this.emit({
						type: "permission_decided",
						requestId,
						decision,
						...(result.optionId ? { optionId: result.optionId } : {}),
						timedOut: false,
					});
					return result;
				}
				await sleep(this.pollMs, signal);
			}
			const result = rejectDecision(input.options);
			this.emit({
				type: "permission_decided",
				requestId,
				decision: "reject",
				...(result.optionId ? { optionId: result.optionId } : {}),
				timedOut: true,
			});
			return result;
		} finally {
			rmSync(pendingPath, { force: true });
			rmSync(decisionPath, { force: true });
		}
	}
}

function readDecision(path: string): string {
	const parsed = JSON.parse(readFileSync(path, "utf8")) as { decision?: unknown };
	if (typeof parsed.decision !== "string" || parsed.decision.length === 0) {
		throw new Error(`Malformed permission decision: ${path}`);
	}
	return parsed.decision;
}

/** List undecided requests in a delegation directory. */
export function listDelegatedPermissions(dir: string): DelegatedPermissionRequest[] {
	const root = pendingDir(resolve(dir));
	if (!existsSync(root)) return [];
	return readdirSync(root)
		.filter((name) => name.endsWith(".json"))
		.flatMap((name) => {
			try {
				return [JSON.parse(readFileSync(join(root, name), "utf8")) as DelegatedPermissionRequest];
			} catch {
				return [];
			}
		})
		.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

/** Answer a pending request. The decision is a shorthand from DELEGATED_DECISIONS or an exact optionId. */
export function writeDelegatedDecision(dir: string, requestId: string, decision: string): DelegatedPermissionRequest {
	assertRequestId(requestId);
	const root = resolve(dir);
	const pendingPath = join(pendingDir(root), `${requestId}.json`);
	if (!existsSync(pendingPath)) throw new Error(`No pending permission request: ${requestId}`);
	const request = JSON.parse(readFileSync(pendingPath, "utf8")) as DelegatedPermissionRequest;
	const known =
		(DELEGATED_DECISIONS as readonly string[]).includes(decision) ||
		request.options.some((option) => option.optionId === decision);
	if (!known) {
		throw new Error(
			`Unknown decision '${decision}'; use ${DELEGATED_DECISIONS.join(", ")} or one of: ${request.options
				.map((option) => option.optionId)
				.join(", ")}`,
		);
	}
	mkdirSync(decisionDir(root), { recursive: true });
	writeJsonAtomic(join(decisionDir(root), `${requestId}.json`), { decision });
	return request;
}
