import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAcpCommand } from "../src/command.ts";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "win32")("Windows ACP command resolution", () => {
	it("does not resolve a bare command from the workspace directory", () => {
		const root = mkdtempSync(join(tmpdir(), "step-acp-command-"));
		roots.push(root);
		const workspace = join(root, "workspace");
		const trustedBin = join(root, "trusted-bin");
		mkdirSync(workspace);
		mkdirSync(trustedBin);
		const workspaceCommand = join(workspace, "agy.cmd");
		const trustedCommand = join(trustedBin, "agy.cmd");
		writeFileSync(workspaceCommand, "@echo off\r\nexit /b 1\r\n");
		writeFileSync(trustedCommand, "@echo off\r\nexit /b 0\r\n");

		const resolved = resolveAcpCommand({
			command: "agy",
			args: ["acp"],
			cwd: workspace,
			env: { PATH: trustedBin, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
		});

		const commandLine = resolved.args.join(" ").toLowerCase();
		expect(resolved.command).toBe(process.env.ComSpec || "cmd.exe");
		expect(commandLine).toContain(trustedCommand.toLowerCase());
		expect(commandLine).not.toContain(workspaceCommand.toLowerCase());
		expect(resolved.windowsVerbatimArguments).toBe(true);
	});

	it("fails instead of falling back to the workspace when PATH has no match", () => {
		const root = mkdtempSync(join(tmpdir(), "step-acp-command-"));
		roots.push(root);
		const workspace = join(root, "workspace");
		mkdirSync(workspace);
		writeFileSync(join(workspace, "agy.cmd"), "@echo off\r\nexit /b 0\r\n");

		expect(() =>
			resolveAcpCommand({ command: "agy", args: ["acp"], cwd: workspace, env: { PATH: "", PATHEXT: ".CMD" } }),
		).toThrow(/not found in PATH/i);
	});
});
