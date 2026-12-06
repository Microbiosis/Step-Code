import { join, resolve } from "node:path";
import { setKeybindings } from "@step-harness/pi-tui";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../../packages/coding-agent/src/core/keybindings.ts";
import { TrustSelectorComponent } from "../src/ui/view/dialogs/trust-selector.ts";
import { initTheme } from "../../../packages/coding-agent/src/theme/theme.ts";
import { stripAnsi } from "../../../packages/coding-agent/src/utils/ansi.ts";

describe("TrustSelectorComponent", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	it("marks the saved trusted decision", () => {
		const project = resolve("/project");
		const selector = new TrustSelectorComponent({
			cwd: project,
			savedDecision: { path: project, decision: true },
			projectTrusted: true,
			onSelect: () => {},
			onCancel: () => {},
		});

		const output = stripAnsi(selector.render(120).join("\n"));

		expect(output).toContain(`Saved decision: trusted (${project})`);
		expect(output).toContain("Current session: trusted");
		expect(output).toContain("Trust ✓");
		expect(output).not.toContain("Do not trust ✓");
	});

	it("selects a trust decision", () => {
		const onSelect = vi.fn();
		const project = resolve("/project");
		const selector = new TrustSelectorComponent({
			cwd: project,
			savedDecision: null,
			projectTrusted: false,
			onSelect,
			onCancel: () => {},
		});

		selector.handleInput("\n");

		expect(onSelect).toHaveBeenCalledWith({ trusted: true, updates: [{ path: project, decision: true }] });
	});

	it("labels saved ancestor decisions as inherited", () => {
		const parent = resolve("/parent");
		const selector = new TrustSelectorComponent({
			cwd: join(parent, "project", "nested"),
			savedDecision: { path: parent, decision: true },
			projectTrusted: true,
			onSelect: () => {},
			onCancel: () => {},
		});

		const output = stripAnsi(selector.render(120).join("\n"));

		expect(output).toContain(`Saved decision: trusted (inherited from ${parent})`);
	});

	it("adds a trust parent option", () => {
		const onSelect = vi.fn();
		const parent = resolve("/parent");
		const project = join(parent, "project");
		const selector = new TrustSelectorComponent({
			cwd: project,
			savedDecision: { path: parent, decision: true },
			projectTrusted: true,
			onSelect,
			onCancel: () => {},
		});

		const output = stripAnsi(selector.render(120).join("\n"));
		expect(output).toContain(`Saved decision: trusted (inherited from ${parent})`);
		expect(output).toContain(`Trust parent folder (${parent}) ✓`);

		selector.handleInput("\n");

		expect(onSelect).toHaveBeenCalledWith({
			trusted: true,
			updates: [
				{ path: parent, decision: true },
				{ path: project, decision: null },
			],
		});
	});
});
