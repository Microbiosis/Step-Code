import { readdir } from "node:fs/promises";
import { defaultStepPluginsDir, type InstalledStepExternalAgent, listInstalledExternalAgents } from "./plugins.ts";

export interface ListStepAcpAgentsInput {
	cwd: string;
	env: NodeJS.ProcessEnv;
	projectTrusted: boolean;
}

function isMissing(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Probe a plugin root and describe the failure.
 *
 * A missing directory means "no plugins installed here" and stays silent; any
 * other failure must surface, otherwise an unreadable root silently degrades
 * into a false "nothing installed" result.
 */
async function readPluginRootWarning(dir: string): Promise<string | undefined> {
	try {
		await readdir(dir);
		return undefined;
	} catch (error) {
		if (isMissing(error)) return undefined;
		return `Could not read ACP plugin directory ${dir}: ${describeError(error)}`;
	}
}

/** Discover installed ACP external agents, keeping partial results when a plugin root is unreadable. */
export async function listStepAcpAgents(
	input: ListStepAcpAgentsInput,
): Promise<{ agents: InstalledStepExternalAgent[]; warnings: string[] }> {
	const userDir = defaultStepPluginsDir(input.env);
	const projectDir = defaultStepPluginsDir(input.env, { cwd: input.cwd, project: true });
	const projectTrusted = input.projectTrusted === true;
	const warnings: string[] = [];
	const userWarning = await readPluginRootWarning(userDir);
	if (userWarning) warnings.push(userWarning);
	if (projectTrusted) {
		const projectWarning = await readPluginRootWarning(projectDir);
		if (projectWarning) warnings.push(projectWarning);
	}
	const result = await listInstalledExternalAgents({ userDir, projectDir, projectTrusted });
	return { agents: result.agents, warnings: [...warnings, ...result.warnings] };
}

/** Format installed ACP external agents and discovery warnings for display. */
export function formatStepAcpAgents(
	agents: readonly InstalledStepExternalAgent[],
	warnings: readonly string[] = [],
): string {
	const lines = ["ACP Agents"];
	if (agents.length === 0) {
		if (warnings.length === 0) lines.push("No ACP external agents installed.");
	} else {
		for (const agent of [...agents].sort((left, right) => left.qualifiedId.localeCompare(right.qualifiedId))) {
			lines.push(`• ${agent.qualifiedId} — ${agent.name} (${agent.pluginName}, ${agent.source})`);
		}
	}
	for (const warning of warnings) lines.push(`Warning: ${warning}`);
	return lines.join("\n");
}
