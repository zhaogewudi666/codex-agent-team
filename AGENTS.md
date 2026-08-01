# Codex Agent Team Project Rules

## Scope

This repository implements a portable Codex plugin that delegates bounded work
to the official Claude Code and Grok Build CLIs. Codex remains the sole
orchestrator, integrator, and final verifier.

## Invariants

- Do not add a scheduler daemon, task database, queue service, cron loop, or UI.
- Do not route through OpenCode, OpenCodex, or a silent provider/model fallback.
- Provider processes are read-only by default.
- Writing requires an explicitly confirmed linked Git worktree and disjoint
  owned paths.
- External workers never commit, merge, push, publish, deploy, or change
  credentials.
- No machine-specific absolute path, credential, token, cookie, or private host
  inventory may enter source, tests, fixtures, logs, or documentation.
- Every provider result must attest plugin version, build identity, provider,
  provider version, model, operation, cwd, worktree, protocol, and inherited MCP
  count.
- Unexpected permission requests fail immediately and remain observable.
- Terminal state and continuation capability must never contradict each other.

## Development

- Use Node.js 20 or newer and Node ESM.
- Prefer Node standard-library implementations. Add a dependency only when its
  benefit and license are documented and it materially reduces risk.
- Use English for identifiers, code comments, test names, and commit messages.
- Follow strict red-green-refactor for observable behavior.
- Keep provider-specific changes inside `src/providers/<provider>/` and
  `tests/<provider>/` unless the integration owner explicitly changes the
  frozen contract first.
- Preserve exact error classes and sanitized evidence; do not replace protocol
  failures with generic errors.

## Verification

- Run focused tests during each red-green cycle.
- Run `npm test` and plugin validation before integration.
- Native authenticated canaries are required before release but never run in
  public CI.
- Critical and Important review findings block integration and publication.
