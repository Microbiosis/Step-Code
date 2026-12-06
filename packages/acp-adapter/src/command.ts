import { statSync } from "node:fs";
import path from "node:path";

export interface ResolveAcpCommandInput {
	command: string;
	args: string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
}

export interface ResolvedAcpCommand {
	command: string;
	args: string[];
	windowsVerbatimArguments?: boolean;
}

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const direct = env[name];
	if (direct !== undefined || process.platform !== "win32") return direct;
	const match = Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase());
	return match ? env[match] : undefined;
}

function isFile(candidate: string): boolean {
	try {
		return statSync(candidate).isFile();
	} catch {
		return false;
	}
}

function pathDirectories(env: NodeJS.ProcessEnv): string[] {
	const value = readEnv(env, "PATH");
	if (!value) return [];
	return value
		.split(path.delimiter)
		.map((entry) => entry.trim().replace(/^"(.*)"$/u, "$1"))
		.filter((entry) => entry.length > 0 && path.isAbsolute(entry));
}

function windowsExtensions(env: NodeJS.ProcessEnv): string[] {
	const value = readEnv(env, "PATHEXT");
	const extensions = value ? value.split(";").filter(Boolean) : [".COM", ".EXE", ".BAT", ".CMD"];
	return extensions.map((extension) => (extension.startsWith(".") ? extension : `.${extension}`));
}

function findWindowsExecutable(command: string, env: NodeJS.ProcessEnv): string | undefined {
	const extensions = path.extname(command) ? [""] : windowsExtensions(env);
	for (const directory of pathDirectories(env)) {
		for (const extension of extensions) {
			const candidate = path.join(directory, `${command}${extension}`);
			if (isFile(candidate)) return candidate;
		}
	}
	return undefined;
}

function findPosixExecutable(command: string, env: NodeJS.ProcessEnv): string | undefined {
	for (const directory of pathDirectories(env)) {
		const candidate = path.join(directory, command);
		if (isFile(candidate)) return candidate;
	}
	return undefined;
}

function quoteWindowsArg(value: string): string {
	if (value.length === 0) return '""';
	if (!/[\s"]/u.test(value)) return value;
	const escaped = value.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, "$1$1");
	return `"${escaped}"`;
}

/** Resolve bare commands from absolute PATH entries only, never from the workspace. */
export function resolveAcpCommand(input: ResolveAcpCommandInput): ResolvedAcpCommand {
	const env = input.env ?? process.env;
	let executable = input.command;
	if (!path.isAbsolute(executable)) {
		if (/[\\/]/u.test(executable)) executable = path.resolve(input.cwd, executable);
		else {
			const found =
				process.platform === "win32"
					? findWindowsExecutable(executable, env)
					: findPosixExecutable(executable, env);
			if (!found) throw new Error(`Executable '${input.command}' was not found in PATH`);
			executable = found;
		}
	}
	if (process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(executable)) {
		const commandLine = [executable, ...input.args].map(quoteWindowsArg).join(" ");
		return {
			command: readEnv(env, "COMSPEC") || process.env.ComSpec || "cmd.exe",
			args: ["/d", "/s", "/c", `"${commandLine}"`],
			windowsVerbatimArguments: true,
		};
	}
	return { command: executable, args: input.args };
}
