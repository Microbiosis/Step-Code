# packages/acp-adapter

Inherits the [root rules](../../AGENTS.md). This package is `@step-harness/acp-adapter`; it owns the external Agent Client Protocol process boundary and stable ACP v1 client types.

## Responsibilities and boundaries

- Spawn and supervise an ACP agent process over newline-delimited JSON-RPC on stdin/stdout.
- Negotiate protocol capabilities, create sessions, stream prompt updates, and propagate cancellation and teardown.
- Expose client callbacks for permission, file system, terminal, and elicitation requests. The application host owns the policy and user interaction behind those callbacks.
- Do not depend on Agent Loop, coding tools, product permissions, MCP, or CLI. ACP is an external agent protocol, not a model provider.
- Keep stdout protocol-clean. Agent diagnostics belong on stderr and must never be echoed into the protocol stream.

## Validation

- Run `pnpm exec vitest --run` here with fake in-process ACP agents and temporary child-process fixtures.
- Cover initialization, live update ordering, permission callbacks, capability advertisement, cancellation, process exit, and idempotent close.
- Update the [package overview](README.md) and the repository ACP client documentation when behavior changes.
