import { describe, expect, it } from "vitest";
import { resolveAcpEnvironment } from "../src/environment.ts";

describe("ACP agent environment", () => {
	it("inherits only allowlisted host variables and merges explicit agent values", () => {
		const resolved = resolveAcpEnvironment(
			{
				PATH: "/trusted/bin",
				HOME: "/home/tester",
				MINIMAX_DATA_DIR: "/home/tester/.minimax-code",
				STEP_ACP_HOST_SECRET: "host-secret",
				GEMINI_API_KEY: "host-key",
			},
			{ GEMINI_API_KEY: "declared-key", CUSTOM_AGENT_VALUE: "yes" },
		);

		expect(resolved).toEqual({
			PATH: "/trusted/bin",
			HOME: "/home/tester",
			MINIMAX_DATA_DIR: "/home/tester/.minimax-code",
			GEMINI_API_KEY: "declared-key",
			CUSTOM_AGENT_VALUE: "yes",
		});
		expect(resolved).not.toHaveProperty("STEP_ACP_HOST_SECRET");
	});

	it("never forwards the Electron Node-mode selector, inherited or declared", () => {
		const resolved = resolveAcpEnvironment(
			{ PATH: "/trusted/bin", ELECTRON_RUN_AS_NODE: "1" },
			{ ELECTRON_RUN_AS_NODE: "1", CUSTOM_AGENT_VALUE: "yes" },
		);
		expect(resolved).toEqual({ PATH: "/trusted/bin", CUSTOM_AGENT_VALUE: "yes" });
	});

	it.runIf(process.platform === "win32")("matches the selector case-insensitively on Windows", () => {
		expect(resolveAcpEnvironment({}, { electron_run_as_node: "1", Path: "C:\\bin" })).toEqual({ Path: "C:\\bin" });
	});
});
