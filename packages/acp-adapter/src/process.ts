import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { extname, isAbsolute } from "node:path";
import { Readable, Writable } from "node:stream";
import { type ClientApp, type ClientConnection, ndJsonStream } from "@agentclientprotocol/sdk";

export interface SpawnAcpConnectionOptions {
	command: string;
	args: string[];
	cwd: string;
	env?: Record<string, string>;
	onStderr?: (chunk: string) => void;
}

interface ResolvedCommand {
	command: string;
	args: string[];
	windowsVerbatimArguments?: boolean;
}

function quoteWindowsArg(value: string): string {
	if (value.length === 0) return '""';
	if (!/[\s"]/u.test(value)) return value;
	const escaped = value.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, "$1$1");
	return `"${escaped}"`;
}

function resolveWindowsCommand(command: string, args: string[]): ResolvedCommand {
	let executable = command;
	if (!isAbsolute(command) && extname(command) === "") {
		const lookup = spawnSync("where.exe", [command], {
			encoding: "utf8",
			windowsHide: true,
		});
		const resolved = lookup.stdout
			?.split(/\r?\n/u)
			.map((line) => line.trim())
			.find((line) => line.length > 0);
		if (resolved) executable = resolved;
	}
	if (/\.(?:cmd|bat)$/iu.test(executable)) {
		const commandLine = [executable, ...args].map(quoteWindowsArg).join(" ");
		return {
			command: process.env.ComSpec || "cmd.exe",
			args: ["/d", "/s", "/c", `"${commandLine}"`],
			windowsVerbatimArguments: true,
		};
	}
	return { command: executable, args };
}

function resolveCommand(command: string, args: string[]): ResolvedCommand {
	return process.platform === "win32" ? resolveWindowsCommand(command, args) : { command, args };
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
	const resolved = resolveCommand(options.command, options.args);
	const child = spawn(resolved.command, resolved.args, {
		cwd: options.cwd,
		env: { ...process.env, ...options.env },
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
