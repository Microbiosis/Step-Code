# @step-harness/acp-adapter

Abortable stable ACP v1 client boundary for external coding agents. The adapter spawns an agent process, speaks newline-delimited JSON-RPC over stdin/stdout, negotiates capabilities, creates a workspace session, and streams prompt updates.

ACP is an editor-to-agent protocol, not a model API. This package therefore does not register a model provider and does not import the Agent Loop, coding tools, product permissions, or UI.

## Public API

```typescript
import { connectAcpSession } from "@step-harness/acp-adapter";

const session = await connectAcpSession({
	cwd: process.cwd(),
	command: "your-acp-agent",
	args: ["acp"],
	handlers: {
		onUpdate: async (notification) => {
			// Render agent_message_chunk, agent_thought_chunk, tool_call, plan, etc.
		},
		onPermission: async (request) => ({
			outcome: { outcome: "cancelled" },
		}),
	},
});

try {
	const response = await session.prompt("Reply with exactly: ACP_OK");
	console.log(response.stopReason);
} finally {
	await session.close();
}
```

`AcpClientHandlers` optionally supports file read/write, terminal create/output/release/wait/kill, and elicitation callbacks. The host owns policy and user interaction. Capabilities are advertised only when the corresponding handlers are present; terminal support requires the complete terminal method set.

## Process security

- Bare executable names are resolved only from absolute `PATH` entries. Empty and relative `PATH` entries are ignored, and the workspace directory is never searched as a fallback.
- Windows `.cmd` and `.bat` agents are launched through `cmd.exe`; process-tree cleanup remains platform-aware.
- Agent processes receive a minimal environment allowlist plus values explicitly passed through `ConnectAcpSessionOptions.env`. Host API keys and tokens are not inherited automatically.
- These protections harden the process boundary; they do not sandbox the agent's filesystem or network access.

## Lifecycle

- `prompt()` streams `session/update` notifications live and resolves with the final `PromptResponse`.
- Aborting the prompt signal sends `session/cancel` and stops waiting for the pending request.
- `close()` is idempotent, disposes update routing, closes the protocol connection, and terminates the child process if needed.
- Agent stderr is forwarded through `onStderr`; stdout remains protocol-only.

## Validation

```bash
pnpm exec vitest --run
pnpm --filter @step-harness/acp-adapter build
```

Tests use in-process fake ACP agents and a child-process fixture. They do not contact real agents or consume model requests.
