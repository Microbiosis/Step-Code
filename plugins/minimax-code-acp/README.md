# MiniMax Code ACP

Registers MiniMax Code as a StepCode external ACP agent.

## Requirements

- `mcode` is installed and available on `PATH`.
- The user has completed `mcode login`.

## Usage

```bash
step acp --list-agents
step acp --agent minimax-code-acp:minimax-code "Reply with exactly: ACP_OK"
```

The plugin contributes a process declaration only. StepCode owns the ACP client, workspace boundary, permission policy, output rendering, cancellation, and process teardown.
