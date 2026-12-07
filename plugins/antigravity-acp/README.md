# Antigravity ACP

Registers Google Antigravity as a StepCode external ACP agent.

## Requirements

- Antigravity CLI `>= 1.5.14` is installed and `agy` is available on `PATH`.
- The user has completed authentication with an interactive `agy` session or `agy acp --login`.

## Usage

```bash
step acp --list-agents
step acp --agent antigravity-acp:antigravity "Reply with exactly: ACP_OK"
```

The plugin contributes an ACP process declaration and a StepCode skill. StepCode owns the ACP client, workspace boundary, permission policy, output rendering, cancellation, and process teardown.

## Bundled skill

`acp-plugin-troubleshooting` provides generalized ACP plugin guidance for any task and any external Agent: permission denial from any tool, authentication, process cancellation, output capture, protocol errors, and log inspection. StepCode loads this skill into its own skill registry; it is not injected into Antigravity.

## Security boundary

This is protocol-level hosting, not an OS-level sandbox. StepCode constrains ACP file and terminal callbacks to the workspace, but the `agy` child process still runs with the user's OS permissions and its own permission settings apply. This plugin does not enable Antigravity's `--sandbox` flag.

StepCode resolves the bare `agy` command from absolute `PATH` entries only; it does not search the current workspace. The child receives a minimal environment allowlist plus values explicitly declared in the plugin manifest. Host API keys and tokens are not inherited automatically. Prefer Antigravity's cached login and do not place secrets in `step.plugin.json`.
