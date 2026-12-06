import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectAcpSession } from "../src/index.ts";

const fixture = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("ACP process transport", () => {
	it("keeps stdout protocol-clean while forwarding agent diagnostics", async () => {
		const updates: string[] = [];
		const diagnostics: string[] = [];
		const session = await connectAcpSession({
			cwd: process.cwd(),
			command: process.execPath,
			args: [fixture],
			onStderr: (chunk) => diagnostics.push(chunk),
			handlers: {
				onUpdate: async (notification) => {
					if (
						notification.update.sessionUpdate === "agent_message_chunk" &&
						notification.update.content.type === "text"
					) {
						updates.push(notification.update.content.text);
					}
				},
				onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			},
		});
		try {
			await expect(session.prompt("hello")).resolves.toEqual({ stopReason: "end_turn" });
			expect(updates).toEqual(["echo:hello"]);
			expect(diagnostics.join("")).toContain("fixture diagnostic");
		} finally {
			await session.close();
		}
	}, 15_000);

	it("does not expose host secrets to the agent process", async () => {
		const directory = mkdtempSync(join(tmpdir(), "step-acp-environment-"));
		const envFile = join(directory, "agent-env.json");
		vi.stubEnv("STEP_ACP_HOST_SECRET", "host-secret");
		let session: Awaited<ReturnType<typeof connectAcpSession>> | undefined;
		try {
			session = await connectAcpSession({
				cwd: process.cwd(),
				command: process.execPath,
				args: [fixture],
				env: { ACP_FIXTURE_ENV_FILE: envFile },
				handlers: {
					onUpdate: async () => {},
					onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
				},
			});
			await session.prompt("environment");
			const agentEnv = JSON.parse(readFileSync(envFile, "utf8")) as Record<string, string>;
			expect(agentEnv.PATH).toBeTypeOf("string");
			expect(agentEnv.ACP_FIXTURE_ENV_FILE).toBe(envFile);
			expect(agentEnv).not.toHaveProperty("STEP_ACP_HOST_SECRET");
		} finally {
			await session?.close();
			rmSync(directory, { recursive: true, force: true });
		}
	}, 15_000);

	it("reports a missing agent executable as a connection failure", async () => {
		await expect(
			connectAcpSession({
				cwd: process.cwd(),
				command: "step-acp-missing-executable",
				args: [],
				handlers: {
					onUpdate: async () => {},
					onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
				},
			}),
		).rejects.toThrow();
	}, 15_000);

	it.skipIf(process.platform !== "win32")(
		"terminates the Windows agent process tree on close",
		async () => {
			const directory = mkdtempSync(join(tmpdir(), "step-acp-process-tree-"));
			const wrapper = join(directory, "agent.cmd");
			const pidFile = join(directory, "agent.pid");
			const windowsFixture = fixture.replaceAll("/", "\\");
			writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${windowsFixture}"\r\n`);
			let session: Awaited<ReturnType<typeof connectAcpSession>> | undefined;
			try {
				session = await connectAcpSession({
					cwd: process.cwd(),
					command: wrapper,
					args: [],
					env: { ACP_FIXTURE_PID_FILE: pidFile },
					handlers: {
						onUpdate: async () => {},
						onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
					},
				});
				await session.prompt("tree");
				await session.close();
				session = undefined;
				const pid = Number(readFileSync(pidFile, "utf8"));
				expect(Number.isInteger(pid)).toBe(true);
				await vi.waitFor(
					() => {
						const result = spawnSync("tasklist.exe", ["/FI", `PID eq ${pid}`, "/NH"], { encoding: "utf8" });
						expect(result.stdout).not.toContain(String(pid));
					},
					{ timeout: 5_000, interval: 100 },
				);
			} finally {
				await session?.close();
				rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
			}
		},
		20_000,
	);
});
