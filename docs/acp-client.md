# ACP external agent client

StepCode can host an external [Agent Client Protocol](https://agentclientprotocol.com/protocol/v1/overview) agent through the `step acp` command. ACP is an editor-to-agent protocol, not a model API: the external agent owns its model loop and tools, while StepCode owns the process, workspace boundary, permission interaction, and output channel.

The integration therefore does **not** register a fake model provider. It adds an isolated adapter package and a CLI mode.

## Architecture

```text
apps/cli/src/modes/acp.ts
  └─ packages/acp-adapter
       ├─ spawns the configured agent process
       ├─ speaks stable ACP v1 over NDJSON stdin/stdout
       ├─ negotiates capabilities and creates a session
       ├─ streams session/update notifications
       └─ delegates permission, file, terminal, and elicitation requests
```

The adapter depends only on the official ACP SDK and Node.js. It does not import the Agent Loop, coding tools, product permissions, or UI. The CLI supplies concrete policy and terminal implementations.

## Command surface

```bash
step acp [options] [prompt...]
```

Options:

- `--command <path>`: agent executable. Required unless `--agent` selects an installed plugin contribution.
- `--arg <value>`: agent argument, repeatable. With no `--arg`, StepCode uses `acp`.
- `--cwd <path>`: workspace root. Default: current directory.
- `--workspace <path>`: additional allowed workspace root, repeatable.
- `--mode <text|json>`: output channel. Default: `text`.
- `--approval <confirm|allow|deny>`: permission policy. Default: `confirm`; non-interactive runs fail closed to `deny`.
- `--help`: print usage.

A prompt is the positional arguments joined with spaces. If no prompt is supplied and stdin is piped, StepCode reads the prompt from stdin. Agent diagnostics are written to stderr. In JSON mode, stdout contains only JSONL events.

## Security and lifecycle

- File callbacks are restricted to the workspace roots. Paths are resolved and checked with real-path-aware containment before reading or writing.
- Terminal callbacks inherit the same workspace restriction and environment policy. The host can deny unsupported operations.
- Permission requests select only options offered by the agent. `allow` prefers `allow_once`; `deny` prefers `reject_once`; `confirm` asks the user and defaults to rejection.
- Aborting a prompt sends `session/cancel`, rejects pending protocol work, and terminates the child process if it does not exit within the teardown budget.
- Closing is idempotent. Late process events cannot publish into a replacement session.

## External-agent plugins

Plugins can declare executable ACP agents without shipping code:

```json
{
  "id": "my-acp-plugin",
  "name": "My ACP Plugin",
  "version": "0.1.0",
  "externalAgents": [
    {
      "id": "my-agent",
      "name": "My Agent",
      "command": "my-agent",
      "args": ["acp"]
    }
  ]
}
```

List and launch installed contributions:

```bash
step acp --list-agents
step acp --agent my-acp-plugin:my-agent "Your task"
```

User plugins are always available. Project plugin agents are loaded only for trusted projects. Direct `--command` / `--arg` usage remains available for agents that are not installed through a plugin.

## Representative smoke test

Input:

```bash
step acp --command your-acp-agent --mode json "Reply with exactly: ACP_OK"
```

Expected result: a JSONL `session_update` stream containing the agent's text followed by a `stop` event with `stopReason: "end_turn"`. No diagnostic log appears on stdout.
