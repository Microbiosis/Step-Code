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
});
