const ACP_INHERITED_ENV_VARS = [
	"HOME",
	"PATH",
	"SHELL",
	"TMPDIR",
	"TMP",
	"TEMP",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	"TERM",
	"COLORTERM",
	"NO_COLOR",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"MINIMAX_DATA_DIR",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"APPDATA",
	"LOCALAPPDATA",
	"PROGRAMDATA",
	"PROGRAMFILES",
	"PROGRAMFILES(X86)",
	"SYSTEMDRIVE",
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"PROCESSOR_ARCHITECTURE",
	"USERNAME",
] as const;

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const direct = env[name];
	if (direct !== undefined || process.platform !== "win32") return direct;
	const match = Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase());
	return match ? env[match] : undefined;
}

/** Build the minimal environment exposed to an external ACP agent. */
export function resolveAcpEnvironment(
	inherited: NodeJS.ProcessEnv = process.env,
	declared: Record<string, string> = {},
): Record<string, string> {
	const resolved: Record<string, string> = {};
	for (const name of ACP_INHERITED_ENV_VARS) {
		const value = readEnv(inherited, name);
		if (typeof value === "string") resolved[name] = value;
	}
	Object.assign(resolved, declared);
	return resolved;
}
