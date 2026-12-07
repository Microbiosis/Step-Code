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
- `--cwd <path>`: workspace root and project-plugin discovery root. Default: current directory.
- `--workspace <path>`: additional allowed workspace root, repeatable.
- `--agent <id>`: installed plugin agent in `plugin-id:agent-id` form.
- `--list-agents`: list discovered plugin agents without starting a process.
- `--mode <text|json>`: output channel. Default: `text`.
- `--approval <confirm|allow|deny|delegate>`: permission policy. Default: `confirm`; non-interactive runs fail closed to `deny`. `delegate` hands each decision to the launching process (see below).
- `--permission-dir <dir>`: delegation directory. Required with `--approval delegate`, `--list-permissions`, and `--decide`.
- `--permission-timeout <seconds>`: reject undecided delegated requests after this time. Default: `600`.
- `--list-permissions`: print pending delegated requests in `--permission-dir` as a JSON array and exit.
- `--decide <request-id> <decision>`: answer a delegated request and exit. `decision` is `allow`, `allow_always`, `reject`, `reject_always`, `cancel`, or an exact `optionId` offered by the agent.
- `--help`: print usage.

A prompt is the positional arguments joined with spaces. If no prompt is supplied and stdin is piped, StepCode reads the prompt from stdin. Agent diagnostics are written to stderr. In JSON mode, stdout contains only JSONL events.

When plugin discovery is incomplete, text mode writes warnings to stderr and does not print `No external agent plugins installed.` JSON mode keeps stdout as JSONL and includes each agent's declared `env` and `rootPath`; unlike `/acp`, it is not a redacted status view.

## Security and lifecycle

- Bare agent commands are resolved only from absolute `PATH` entries. Empty and relative `PATH` entries are ignored, and the current workspace is never searched as a fallback.
- Agent processes and terminal callbacks receive a minimal environment allowlist plus explicitly declared values. Host API keys and tokens are not inherited automatically.
- File callbacks are restricted to the workspace roots. Paths are resolved and checked with real-path-aware containment before reading or writing.
- Terminal callbacks inherit the same workspace restriction and environment policy. The host can deny unsupported operations.
- Permission requests select only options offered by the agent. `allow` prefers `allow_once`; `deny` prefers `reject_once`; `confirm` asks the user and defaults to rejection; `delegate` waits for the launching process and rejects on timeout.
- Aborting a prompt sends `session/cancel`, rejects pending protocol work, and terminates the child process if it does not exit within the teardown budget.
- Closing is idempotent. Late process events cannot publish into a replacement session.

## Delegated approval

`confirm` needs a TTY, so an automated caller — typically a parent coding agent that runs `step acp` as a subprocess — cannot answer it, and the external agent's work is denied. `--approval delegate` keeps StepCode as the permission authority but lets the caller make each decision:

```bash
# 1. Start the session (in the background from the caller's point of view).
step acp --agent antigravity-acp:antigravity --mode json \
  --approval delegate --permission-dir .acp-perm --permission-timeout 600 "Run the focused tests"

# 2. Inspect pending requests.
step acp --permission-dir .acp-perm --list-permissions

# 3. Answer one.
step acp --permission-dir .acp-perm --decide <request-id> allow
```

Every agent `session/request_permission` call and every host file-write or terminal callback becomes a pending request `{ requestId, type, summary, options, details, createdAt, expiresAt }` in `<dir>/pending/`. In JSON mode stdout also carries `permission_request` and `permission_decided` events in the same JSONL stream as `session_update`; in text mode they are reported on stderr. Decisions are written to `<dir>/decisions/` and both files are removed once applied.

Requests that are not answered within `--permission-timeout` are rejected, and aborting the session stops the wait, so a delegated session never hangs indefinitely. The caller is responsible for its decisions: delegation is not a sandbox, and approved commands run with the user's OS permissions.

## External-agent plugins

`externalAgents` is a StepCode-specific extension to `step.plugin.json`; it is not part of the ACP protocol or the base plugin manifest fields documented at [Plugins and packages](https://platform.stepfun.ai/docs/en/step-code/customization/plugins). It declares an executable process that speaks ACP. The plugin's ordinary `agents` field remains unrelated: it describes coding-agent subagents, not external ACP processes.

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

The built-in marketplace includes `minimax-code-acp` and `antigravity-acp`. Install either through the normal plugin UI or `/plugin install`. Installation only copies and registers the declaration; it does not start the ACP process. After installation, list and launch contributions explicitly:

```bash
step acp --list-agents
step acp --agent my-acp-plugin:my-agent "Your task"
```

`--cwd` selects both the workspace boundary and the project-plugin root. User plugins are discovered under the configured storage root's `plugins/` directory. Project plugins are discovered under `<cwd>/.stepcode/plugins/` (or the configured project config directory) and are loaded only when the project is trusted:

- The nearest saved trust decision for the project or one of its parents takes precedence.
- Otherwise, global `defaultProjectTrust: "always"` enables project contributions.
- `ask`, `never`, a saved denial, or a trust-store read failure leaves project contributions disabled. `step acp` does not open an interactive trust prompt.

Direct `--command` / `--arg` usage remains available for agents that are not installed through a plugin and does not depend on plugin discovery.

### Security boundary

Installing a plugin or trusting a project authorizes execution of the declared command with the user's OS permissions. The ACP workspace policy constrains file and terminal callbacks requested by the agent; it is not an OS-level sandbox for the child process. Install only plugins you trust, keep credentials out of manifests, and use non-secret environment values only.

### TUI status command

Inside the CLI TUI, `/acp` lists the ACP external agents available to the current session. It mirrors `/mcp`: the command reads plugin declarations and reports results, but does not start an agent.

```text
/acp
ACP Agents
• my-plugin:my-agent — My Agent (My Plugin, user)
```

Project agents appear only when the active session trusts the project. `step acp --list-agents` is the non-interactive equivalent, and `step acp --agent ...` remains the execution entry point.

When a plugin directory cannot be read, the command reports the partial results together with a warning instead of presenting the failed read as "no agents installed".

## Representative smoke test

Input:

```bash
step acp --command your-acp-agent --mode json "Reply with exactly: ACP_OK"
```

Expected result: a JSONL `session_update` stream containing the agent's text followed by a `stop` event with `stopReason: "end_turn"`. No diagnostic log appears on stdout.
