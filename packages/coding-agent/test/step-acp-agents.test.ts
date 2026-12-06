import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { formatStepAcpAgents, listStepAcpAgents } from "../src/step/acp-agents.ts";
import type { InstalledStepExternalAgent } from "../src/step/plugins.ts";

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "step-acp-agents-"));
	roots.push(root);
	const cwd = join(root, "project");
	const storageRoot = join(root, "storage");
	const env = {
		STEPCODE_CONFIG_DIR: ".stepcode",
		STEPCODE_STORAGE_ROOT_DIR: storageRoot,
	};
	await mkdir(join(storageRoot, "plugins", "user-acp"), { recursive: true });
	await mkdir(join(cwd, ".stepcode", "plugins", "project-acp"), { recursive: true });
	await writeFile(
		join(storageRoot, "plugins", "user-acp", "step.plugin.json"),
		JSON.stringify({
			id: "user-acp",
			name: "User ACP",
			externalAgents: [{ id: "user-agent", name: "User Agent", command: "user-agent", args: ["acp"] }],
		}),
	);
	await writeFile(
		join(cwd, ".stepcode", "plugins", "project-acp", "step.plugin.json"),
		JSON.stringify({
			id: "project-acp",
			name: "Project ACP",
			externalAgents: [{ id: "project-agent", name: "Project Agent", command: "project-agent", args: ["acp"] }],
		}),
	);
	return { root, cwd, storageRoot, env };
}

describe("ACP agent discovery", () => {
	test("includes project agents only when trusted", async () => {
		const { cwd, env } = await fixture();
		const untrusted = await listStepAcpAgents({ cwd, env, projectTrusted: false });
		expect(untrusted.agents.map((agent) => agent.qualifiedId)).toEqual(["user-acp:user-agent"]);

		const trusted = await listStepAcpAgents({ cwd, env, projectTrusted: true });
		expect(trusted.agents.map((agent) => agent.qualifiedId)).toEqual([
			"project-acp:project-agent",
			"user-acp:user-agent",
		]);
		expect(trusted.warnings).toEqual([]);
	});

	test("keeps partial results and warns when the user root cannot be read", async () => {
		const { cwd, storageRoot, env } = await fixture();
		await rm(join(storageRoot, "plugins"), { recursive: true, force: true });
		await writeFile(join(storageRoot, "plugins"), "not a directory");

		const result = await listStepAcpAgents({ cwd, env, projectTrusted: true });
		expect(result.agents.map((agent) => agent.qualifiedId)).toEqual(["project-acp:project-agent"]);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toContain("Could not read ACP plugin directory");
		expect(formatStepAcpAgents(result.agents, result.warnings)).not.toContain("No ACP external agents installed.");
	});

	test("keeps partial results and warns when the project root cannot be read", async () => {
		const { cwd, env } = await fixture();
		await rm(join(cwd, ".stepcode", "plugins"), { recursive: true, force: true });
		await writeFile(join(cwd, ".stepcode", "plugins"), "not a directory");

		const result = await listStepAcpAgents({ cwd, env, projectTrusted: true });
		expect(result.agents.map((agent) => agent.qualifiedId)).toEqual(["user-acp:user-agent"]);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toContain("Could not read ACP plugin directory");
		expect(formatStepAcpAgents(result.agents, result.warnings)).not.toContain("No ACP external agents installed.");
	});

	test("requires an explicit true trust decision before reading project agents", async () => {
		const { cwd, env } = await fixture();
		const coerced = await listStepAcpAgents({
			cwd,
			env,
			projectTrusted: "yes" as unknown as boolean,
		});
		expect(coerced.agents.map((agent) => agent.qualifiedId)).toEqual(["user-acp:user-agent"]);
		expect(coerced.warnings).toEqual([]);
	});
});

describe("ACP agent formatting", () => {
	const agent = {
		qualifiedId: "plugin:agent",
		pluginId: "plugin",
		pluginName: "Plugin",
		id: "agent",
		name: "Agent",
		command: "agent",
		rootPath: "/plugin",
		source: "user",
	} satisfies InstalledStepExternalAgent;

	test("formats empty and populated results deterministically", () => {
		expect(formatStepAcpAgents([])).toBe("ACP Agents\nNo ACP external agents installed.");
		expect(formatStepAcpAgents([agent])).toBe("ACP Agents\n• plugin:agent — Agent (Plugin, user)");
	});

	test("appends warnings without hiding agents", () => {
		expect(formatStepAcpAgents([agent], ["broken manifest"])).toContain("• plugin:agent");
		expect(formatStepAcpAgents([agent], ["broken manifest"])).toContain("Warning: broken manifest");
	});

	test("does not report an empty installation when only warnings remain", () => {
		expect(formatStepAcpAgents([], ["boom"])).not.toContain("No ACP external agents installed.");
		expect(formatStepAcpAgents([], ["boom"])).toContain("Warning: boom");
	});
});
