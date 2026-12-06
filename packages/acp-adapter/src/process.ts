import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { type ClientApp, type ClientConnection, ndJsonStream } from "@agentclientprotocol/sdk";
import { resolveAcpCommand } from "./command.ts";
import { resolveAcpEnvironment } from "./environment.ts";

export interface SpawnAcpConnectionOptions {
	command: string;
	args: string[];
	cwd: string;
	env?: Record<string, string>;
	onStderr?: (chunk: string) => void;
}

function killProcessTree(child: ChildProcess, force: boolean): void {
	if (process.platform === "win32" && child.pid !== undefined) {
		const result = spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", ...(force ? ["/F"] : [])], {
			windowsHide: true,
			stdio: "ignore",
		});
		if (!result.error) return;
	}
	child.kill(force ? "SIGKILL" : "SIGTERM");
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolve) => {
		let settled = false;
		const finish = (): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			child.off("close", finish);
			resolve();
		};
		const timer = setTimeout(() => {
			killProcessTree(child, true);
			finish();
		}, timeoutMs);
		timer.unref();
		child.once("close", finish);
	});
}

/** Spawn an ACP agent and adapt its stdio streams to the official SDK transport. */
export function spawnAcpConnection(app: ClientApp, options: SpawnAcpConnectionOptions): ClientConnection {
	const env = resolveAcpEnvironment(process.env, options.env);
	const resolved = resolveAcpCommand({
		command: options.command,
		args: options.args,
		cwd: options.cwd,
		env,
	});
	const child = spawn(resolved.command, resolved.args, {
		cwd: options.cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
		windowsVerbatimArguments: resolved.windowsVerbatimArguments,
	});
	if (!child.stdin || !child.stdout || !child.stderr) {
		child.kill("SIGKILL");
		throw new Error("ACP agent process did not expose stdin/stdout/stderr");
	}

	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => options.onStderr?.(chunk));
	child.stdin.on("error", () => {
		// The protocol connection owns the user-visible failure; EPIPE during teardown is expected.
	});

	const input = Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>;
	const output = Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>;
	const connection = app.connect(ndJsonStream(output, input));
	const rawClosed = connection.closed;
	let resolveClosed!: () => void;
	const closed = new Promise<void>((resolve) => {
		resolveClosed = resolve;
	});
	Object.defineProperty(connection, "closed", { configurable: true, value: closed });
	let cleanedUp = false;
	const cleanup = async (): Promise<void> => {
		if (cleanedUp) return;
		cleanedUp = true;
		if (child.exitCode === null && child.signalCode === null) {
			killProcessTree(child, process.platform === "win32");
		}
		await waitForChildExit(child, 2_000);
	};
	void rawClosed.then(cleanup, cleanup).then(resolveClosed, resolveClosed);

	child.once("error", (error) => connection.close(error));
	child.once("exit", (code, signal) => {
		if (child.exitCode !== null || child.signalCode !== null) {
			if (code !== 0 || signal !== null) {
				connection.close(new Error(`ACP agent exited (${signal ?? `code ${code}`})`));
			} else {
				connection.close();
			}
		}
	});
	return connection;
}
