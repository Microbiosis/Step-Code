import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
	type AcpSession,
	type ConnectAcpSessionOptions,
	connectAcpSession,
	resolveAcpEnvironment,
	type SessionNotification,
} from "@step-harness/acp-adapter";
import {
	type AcpApprovalPolicy,
	type AcpHostIO,
	createAcpHandlers,
	WorkspacePolicy,
	WorkspaceTerminalManager,
} from "./acp-host.ts";
import {
	type DelegatedPermissionEvent,
	FilePermissionBroker,
	listDelegatedPermissions,
	writeDelegatedDecision,
} from "./acp-permission-broker.ts";

export interface AcpExternalAgent {
	id: string;
	qualifiedId: string;
	pluginId: string;
	pluginName: string;
	name: string;
	description?: string;
	command: string;
	args?: string[];
	env?: Record<string, string>;
	source: "user" | "project";
}

export interface AcpModeOptions {
	command?: string;
	args: string[];
	cwd: string;
	workspaces: string[];
	mode: "text" | "json";
	approval: AcpApprovalPolicy;
	/** Delegation directory shared with the deciding process. */
	permissionDir?: string;
	/** Seconds before an undecided delegated request is rejected. */
	permissionTimeoutSeconds: number;
	/** List pending delegated requests in permissionDir and exit. */
	listPermissions: boolean;
	/** Answer a delegated request: [requestId, decision]. */
	decide?: { requestId: string; decision: string };
	agentId?: string;
	listAgents: boolean;
	prompt?: string;
	help: boolean;
}

/**
 * Discovery result of the installed ACP external agents.
 *
 * `warnings` carries partial-discovery failures (for example an unreadable
 * plugin root). A non-empty warning list means the agent list is incomplete,
 * so callers must not report "nothing installed".
 */
export interface AcpExternalAgentDiscovery {
	agents: AcpExternalAgent[];
	warnings: string[];
}

export interface AcpModeIO extends AcpHostIO {
	writeOut(text: string): void;
	writeErr(text: string): void;
	readStdin(): Promise<string>;
	loadExternalAgents?(): Promise<AcpExternalAgentDiscovery>;
}

const USAGE = `Usage: step acp [options] [prompt...]

Host an external Agent Client Protocol agent.

Options:
  --command <path>       Agent executable (required unless --agent is used)
  --arg <value>          Agent argument, repeatable (default: acp)
  --cwd <path>           Workspace root (default: current directory)
  --workspace <path>     Additional allowed workspace root, repeatable
  --agent <id>           Installed plugin agent (plugin-id:agent-id)
  --list-agents          List installed plugin agents and exit
  --mode <text|json>     Output channel (default: text)
  --approval <policy>    confirm, allow, deny, or delegate (default: confirm)
  --permission-dir <dir> Delegation directory (required with --approval delegate)
  --permission-timeout <seconds>
                         Reject undecided delegated requests after this time (default: 600)
  --list-permissions     Print pending delegated requests in --permission-dir as JSON and exit
  --decide <id> <decision>
                         Answer a delegated request in --permission-dir and exit; decision is
                         allow, allow_always, reject, reject_always, cancel, or an option id
  -h, --help             Show this help
`;

function optionValue(
	args: string[],
	index: number,
	name: string,
	inline: string | undefined,
): { value: string; next: number } {
	if (inline !== undefined) return { value: inline, next: index };
	const value = args[index + 1];
	if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value`);
	return { value, next: index + 1 };
}

export function parseAcpArgs(args: string[]): AcpModeOptions {
	let command: string | undefined;
	let agentArgs: string[] | undefined;
	let commandExplicit = false;
	let argsExplicit = false;
	let cwd = process.cwd();
	const workspaces: string[] = [];
	let mode: AcpModeOptions["mode"] = "text";
	let approval: AcpApprovalPolicy = "confirm";
	let permissionDir: string | undefined;
	let permissionTimeoutSeconds = 600;
	let listPermissions = false;
	let decide: AcpModeOptions["decide"];
	let agentId: string | undefined;
	let listAgents = false;
	let help = false;
	const positional: string[] = [];

	for (let index = 0; index < args.length; index += 1) {
		const argument = args[index]!;
		if (argument === "--") {
			positional.push(...args.slice(index + 1));
			break;
		}
		if (!argument.startsWith("--")) {
			positional.push(argument);
			continue;
		}
		const separator = argument.indexOf("=");
		const name = separator >= 0 ? argument.slice(0, separator) : argument;
		const inline = separator >= 0 ? argument.slice(separator + 1) : undefined;
		if (name === "--help") {
			help = true;
			continue;
		}
		if (name === "--list-agents") {
			listAgents = true;
			continue;
		}
		if (name === "--list-permissions") {
			listPermissions = true;
			continue;
		}
		if (name === "--decide") {
			const requestId = args[index + 1];
			const decision = args[index + 2];
			if (
				inline !== undefined ||
				!requestId ||
				!decision ||
				requestId.startsWith("--") ||
				decision.startsWith("--")
			) {
				throw new Error("--decide requires <request-id> <decision>");
			}
			decide = { requestId, decision };
			index += 2;
			continue;
		}
		if (name === "--arg") {
			const value = inline ?? args[index + 1];
			if (value === undefined) throw new Error(`${name} requires a value`);
			agentArgs ??= [];
			agentArgs.push(value);
			argsExplicit = true;
			if (inline === undefined) index += 1;
			continue;
		}
		if (
			![
				"--command",
				"--cwd",
				"--workspace",
				"--mode",
				"--approval",
				"--agent",
				"--permission-dir",
				"--permission-timeout",
			].includes(name)
		) {
			throw new Error(`Unknown option: ${name}`);
		}
		const parsed = optionValue(args, index, name, inline);
		index = parsed.next;
		switch (name) {
			case "--command":
				command = parsed.value;
				commandExplicit = true;
				break;
			case "--cwd":
				cwd = parsed.value;
				break;
			case "--workspace":
				workspaces.push(parsed.value);
				break;
			case "--mode":
				if (parsed.value !== "text" && parsed.value !== "json") {
					throw new Error(`Invalid value for --mode: ${parsed.value}`);
				}
				mode = parsed.value;
				break;
			case "--approval":
				if (
					parsed.value !== "confirm" &&
					parsed.value !== "allow" &&
					parsed.value !== "deny" &&
					parsed.value !== "delegate"
				) {
					throw new Error(`Invalid value for --approval: ${parsed.value}`);
				}
				approval = parsed.value;
				break;
			case "--permission-dir":
				permissionDir = parsed.value;
				break;
			case "--permission-timeout": {
				const seconds = Number(parsed.value);
				if (!Number.isFinite(seconds) || seconds <= 0) {
					throw new Error(`Invalid value for --permission-timeout: ${parsed.value}`);
				}
				permissionTimeoutSeconds = seconds;
				break;
			}
			case "--agent":
				agentId = parsed.value;
				break;
			default:
				throw new Error(`Unknown option: ${name}`);
		}
	}

	if (agentId && (commandExplicit || argsExplicit)) {
		throw new Error("--agent cannot be combined with --command or --arg");
	}
	const permissionCommand = listPermissions || decide !== undefined;
	if (listPermissions && decide) throw new Error("--list-permissions cannot be combined with --decide");
	if ((approval === "delegate" || permissionCommand) && !permissionDir) {
		throw new Error(
			permissionCommand
				? "--list-permissions and --decide require --permission-dir"
				: "--approval delegate requires --permission-dir",
		);
	}
	if (!help && !listAgents && !permissionCommand && !agentId && !command) {
		throw new Error("--command is required unless --agent is selected");
	}
	return {
		...(command ? { command } : {}),
		args: agentArgs ?? ["acp"],
		cwd,
		workspaces,
		mode,
		approval,
		...(permissionDir ? { permissionDir } : {}),
		permissionTimeoutSeconds,
		listPermissions,
		...(decide ? { decide } : {}),
		...(agentId ? { agentId } : {}),
		listAgents,
		...(positional.length > 0 ? { prompt: positional.join(" ") } : {}),
		help,
	};
}

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
}

async function confirm(message: string, options: Array<{ id: string; label: string }>): Promise<string | undefined> {
	if (!process.stdin.isTTY) return undefined;
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	try {
		process.stderr.write(`${message}\n`);
		for (const [index, option] of options.entries()) {
			process.stderr.write(`  ${index + 1}. ${option.label}\n`);
		}
		const answer = (await rl.question("Select an option [default: deny]: ")).trim();
		if (answer.length === 0) return undefined;
		const numeric = Number(answer);
		if (Number.isInteger(numeric) && numeric >= 1 && numeric <= options.length) return options[numeric - 1]?.id;
		return options.find((option) => option.id === answer)?.id;
	} finally {
		rl.close();
	}
}

async function loadDefaultExternalAgents(cwd: string, env: NodeJS.ProcessEnv): Promise<AcpExternalAgentDiscovery> {
	const { listStepAcpAgents, ProjectTrustStore, SettingsManager, resolveStepAgentDir, resolveStepConfigDir } =
		await import("@step-harness/coding-agent");
	const resolvedCwd = resolve(cwd);
	const agentDir = resolveStepAgentDir(env);
	const configDirName = resolveStepConfigDir(env);
	const warnings: string[] = [];
	let projectTrusted = false;
	try {
		const settingsManager = SettingsManager.create(resolvedCwd, agentDir, { configDirName, projectTrusted: false });
		const savedDecision = new ProjectTrustStore(agentDir).get(resolvedCwd);
		projectTrusted = savedDecision ?? settingsManager.getDefaultProjectTrust() === "always";
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		warnings.push(`Could not resolve project trust; project external agents are disabled: ${message}`);
	}
	const result = await listStepAcpAgents({ cwd: resolvedCwd, env, projectTrusted });
	return { agents: result.agents, warnings: [...warnings, ...result.warnings] };
}

function defaultIO(cwd: string): AcpModeIO {
	return {
		writeOut: (text) => process.stdout.write(text),
		writeErr: (text) => process.stderr.write(text),
		readStdin,
		isInteractive: process.stdin.isTTY === true && process.stderr.isTTY === true,
		confirm,
		env: process.env,
		loadExternalAgents: () => loadDefaultExternalAgents(cwd, process.env),
	};
}

function textUpdate(notification: SessionNotification, writeErr: (text: string) => void): void {
	const update = notification.update;
	switch (update.sessionUpdate) {
		case "agent_message_chunk":
			if (update.content.type === "text") return;
			writeErr("[agent content]\n");
			return;
		case "agent_thought_chunk":
			if (update.content.type === "text") writeErr(`[thought] ${update.content.text}\n`);
			return;
		case "tool_call":
			writeErr(`[tool ${update.status ?? "pending"}] ${update.title ?? update.name ?? update.toolCallId}\n`);
			return;
		case "tool_call_update":
			writeErr(`[tool ${update.status ?? "update"}] ${update.title ?? update.name ?? update.toolCallId}\n`);
			return;
		case "plan":
			writeErr(`[plan] ${JSON.stringify(update.entries)}\n`);
			return;
		case "plan_update":
			writeErr(
				`[plan] ${update.plan.type === "items" ? JSON.stringify(update.plan.entries) : update.plan.content}\n`,
			);
			return;
		default:
			return;
	}
}

async function loadExternalAgents(io: AcpModeIO): Promise<AcpExternalAgentDiscovery> {
	if (!io.loadExternalAgents) throw new Error("External agent discovery is unavailable in this host");
	return io.loadExternalAgents();
}

/** Report discovery failures on the diagnostic channel so stdout stays parseable. */
function writeDiscoveryWarnings(io: AcpModeIO, warnings: readonly string[]): void {
	for (const warning of warnings) io.writeErr(`Warning: ${warning}\n`);
}

function selectExternalAgent(agents: AcpExternalAgent[], id: string): AcpExternalAgent {
	const qualified = agents.find((agent) => agent.qualifiedId === id);
	if (qualified) return qualified;
	const matches = agents.filter((agent) => agent.id === id);
	if (matches.length === 1) return matches[0]!;
	if (matches.length > 1) throw new Error(`External agent '${id}' is ambiguous; use a qualified plugin-id:agent-id`);
	throw new Error(`External agent '${id}' is not installed`);
}

export async function runAcpMode(
	options: AcpModeOptions,
	io?: AcpModeIO,
	connect: typeof connectAcpSession = connectAcpSession,
): Promise<number> {
	io ??= defaultIO(options.cwd);
	if (options.help) {
		io.writeOut(USAGE);
		return 0;
	}
	if (options.listPermissions) {
		io.writeOut(`${JSON.stringify(listDelegatedPermissions(options.permissionDir!), null, 2)}\n`);
		return 0;
	}
	if (options.decide) {
		const request = writeDelegatedDecision(options.permissionDir!, options.decide.requestId, options.decide.decision);
		io.writeOut(
			`${JSON.stringify({ type: "permission_answered", requestId: request.requestId, decision: options.decide.decision })}\n`,
		);
		return 0;
	}
	if (options.listAgents) {
		const { agents, warnings } = await loadExternalAgents(io);
		writeDiscoveryWarnings(io, warnings);
		if (options.mode === "json") io.writeOut(`${JSON.stringify({ type: "external_agents", agents })}\n`);
		else if (agents.length === 0) {
			// A failed discovery is not an empty installation; only claim "nothing installed" when it was complete.
			if (warnings.length === 0) io.writeOut("No external agent plugins installed.\n");
		} else
			for (const agent of agents) {
				io.writeOut(`${agent.qualifiedId} — ${agent.name} (${agent.pluginName}, ${agent.source})\n`);
			}
		return 0;
	}
	let command = options.command;
	let args = options.args;
	let declaredEnv: Record<string, string> | undefined;
	if (options.agentId) {
		const { agents, warnings } = await loadExternalAgents(io);
		writeDiscoveryWarnings(io, warnings);
		const agent = selectExternalAgent(agents, options.agentId);
		command = agent.command;
		args = agent.args ?? [];
		declaredEnv = agent.env;
	}
	if (!command) throw new Error("--command is required unless --agent is selected");
	const env = resolveAcpEnvironment(io.env, declaredEnv);
	const cwd = resolve(options.cwd);
	const workspaces = options.workspaces.map((workspace) => resolve(workspace));
	const workspace = new WorkspacePolicy([cwd, ...workspaces]);
	const prompt = options.prompt ?? (io.isInteractive ? undefined : await io.readStdin());
	if (!prompt?.trim()) throw new Error("A prompt is required");

	const terminals = new WorkspaceTerminalManager(workspace, env);
	const abort = new AbortController();
	const onInterrupt = (): void => abort.abort(new Error("Interrupted"));
	process.on("SIGINT", onInterrupt);
	let session: AcpSession | undefined;
	let completed = false;
	let wroteText = false;
	let lastText = "";
	try {
		const onUpdate = async (notification: SessionNotification): Promise<void> => {
			if (options.mode === "json") {
				io.writeOut(`${JSON.stringify({ type: "session_update", notification })}\n`);
				return;
			}
			textUpdate(notification, io.writeErr);
			if (
				notification.update.sessionUpdate === "agent_message_chunk" &&
				notification.update.content.type === "text"
			) {
				wroteText = true;
				lastText = notification.update.content.text;
				io.writeOut(lastText);
			}
		};
		const emitPermissionEvent = (event: DelegatedPermissionEvent): void => {
			// JSON mode keeps protocol events on stdout; text mode reports them on the diagnostic channel.
			if (options.mode === "json") io.writeOut(`${JSON.stringify(event)}\n`);
			else if (event.type === "permission_request") {
				io.writeErr(
					`[permission pending] ${event.request.requestId} ${event.request.summary} ` +
						`(answer: step acp --permission-dir <dir> --decide ${event.request.requestId} <allow|reject>)\n`,
				);
			} else {
				io.writeErr(
					`[permission ${event.timedOut ? "timed out" : "decided"}] ${event.requestId} ${event.decision}\n`,
				);
			}
		};
		const broker =
			options.approval === "delegate"
				? new FilePermissionBroker({
						dir: resolve(options.permissionDir!),
						timeoutMs: options.permissionTimeoutSeconds * 1000,
						emit: emitPermissionEvent,
					})
				: undefined;
		const handlers = createAcpHandlers({
			workspace,
			terminals,
			policy: options.approval,
			io,
			...(broker ? { broker } : {}),
			onUpdate,
		});
		const connectOptions: ConnectAcpSessionOptions = {
			cwd,
			additionalDirectories: workspaces,
			handlers,
			command,
			args,
			env,
			signal: abort.signal,
		};
		session = await connect(connectOptions);
		const response = await session.prompt(prompt, { signal: abort.signal });
		completed = true;
		if (options.mode === "json") {
			io.writeOut(`${JSON.stringify({ type: "stop", stopReason: response.stopReason })}\n`);
		} else if (wroteText && !lastText.endsWith("\n")) {
			io.writeOut("\n");
		}
		if (response.stopReason === "end_turn") return 0;
		if (response.stopReason === "cancelled") return 130;
		io.writeErr(`ACP agent stopped: ${response.stopReason}\n`);
		return 1;
	} finally {
		process.off("SIGINT", onInterrupt);
		if (session) {
			if (!completed) await session.cancel().catch(() => {});
			await session.close().catch(() => {});
		}
		await terminals.dispose();
	}
}
