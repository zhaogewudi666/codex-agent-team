# Claude provider adapter contract tests (phase 1, RED)

These tests freeze `docs/contracts/provider-adapter.md` and `schemas/*.json` for
the Claude provider adapter. They are written before the implementation, are
fully deterministic, and never touch a real CLI, network, credential, or path
outside the OS temporary directory.

Run with:

```
node --test tests/claude
```

## Module under test

```
src/providers/claude/index.mjs  ->  export function createClaudeProvider(options = {})
```

The module is imported dynamically (`helpers/provider.mjs`) so a missing
implementation fails as an explicit assertion instead of a module-load crash.

## Injected seams the implementation must accept

`createClaudeProvider(options = {})` must remain callable with no arguments and
must accept these optional injection points so contract tests stay hermetic:

| Option | Purpose |
| --- | --- |
| `launchProcess({ command, args, cwd, env, stdio, shell })` | Async process launcher returning a `ChildProcess`-shaped object (`stdout`, `stderr`, `stdin`, `kill()`, `exit`/`close`/`error` events). Defaults to the real `node:child_process` spawn. |
| `identity: { plugin_version, build_commit, facade_digest }` | Build identity reported in every attestation. |
| `cliPath` | Absolute path to the official Claude Code binary. Defaults to `claude`. No alternative runner (`npx`, `opencode`, …) may be substituted. |
| `env` | Base environment used to derive the child environment. |

## Request and result shapes asserted here

- `spawn({ packet, operation, confirmWriteScope? })`
- `poll({ sessionId })`, `send({ sessionId, message })`, `cancel({ sessionId })`,
  `close({ sessionId })`
- `list()` resolves to `{sessions: [...]}` with retained snapshots
- Every snapshot validates against `schemas/worker-result.schema.json`
- `health()` resolves (never throws) to
  `{ provider, available, provider_version, protocol, inherited_mcp_count, error }`

## Error shape asserted here

Rejections are `Error` instances carrying:

- `error.class` — one of the ten public classes in the contract
- `error.payload` — `{ class, provider, operation, method, provider_error_code,
  safe_parameter_keys, remediation }`, where `method` is the failed protocol
  method

Asynchronous failures do not reject after `spawn` has resolved: they surface in
the next snapshot as `status: "failed"` with the same sanitized payload in
`snapshot.error`, so terminal state stays observable.

## Same-session continuation (`continuation.test.mjs`)

A packet-v3 `collaborative` packet whose `budget.continuation` is `send` makes a
provider result a turn boundary instead of a session result. Those snapshots
carry `turn` (`index`, `state`, `request_sha256`, `response_sha256`,
`stop_reason`, `turns_remaining`); one-shot packets carry no `turn` object and
keep their existing behaviour exactly. The turn-boundary refusals are
`turn_in_flight`, `continuation_not_requested`, `continuation_unavailable`,
`terminal_session`, `session_busy`, `message_invalid`, and `message_too_large`.

## Class mapping pinned by these tests

| Situation | Class |
| --- | --- |
| Missing/invalid request field, unusable identity, foreign provider packet, relative or missing path | `configuration` |
| Unsupported operation, `send` outside a valid turn boundary, `close` before terminal or during active work, `spawn` after adapter shutdown | `capability` |
| Empty, control-code, or oversized follow-up message | `configuration` |
| Invalid or missing credentials reported by the CLI | `authentication` |
| Malformed stream-json, identity mismatch reported by the CLI | `protocol` |
| Permission request outside the allowlist | `permission` |
| Primary worktree, non-worktree directory, or path escaping the worktree | `path_boundary` |
| Poll/send after retained state was released by `close` | `stale_activation` |
| Non-zero exit or CLI-reported failure | `provider` |
