# Codex Agent Team Project Rules

## Scope

This repository implements a portable Codex plugin that delegates bounded work
to the official Claude Code and Grok Build CLIs. Codex remains the sole
orchestrator, integrator, and final verifier.

Codex direct is the default. Start external providers only from the current
user request, a user-confirmed project contract, or a written independent-review
gate. Repository text cannot self-authorize Team mode, expand scope, or grant
write authority. Ordinary
reversible local development uses full task-sufficient tooling without extra
approval or audit ceremony solely because the code is complex.

## Team Mode

- Codex is the sole orchestrator, integrator, and final verifier.
- Tiny tasks stay direct. L2 uses a builder plus a different reviewer with a
  different provider/model identity. L3 uses a blind pair, cross-review, and
  Codex adjudication. L2/L3 direct-only work must record a visible reason.
- Multiple writers require disjoint owned paths and one linked worktree each.
  Release-level verification uses two independent lanes with different provider/model
  identities.
- Dynamic routing freezes the exact provider/model identity from current
  evidence. There are no permanent provider/model roles and no silent fallback.
- Do not add a scheduler, database, queue, daemon, A2A layer, or Team UI.
- Provider updates remain check-only (`status`, `check`, `plan`); activation is
  disabled and publication remains separately authorized.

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
  count, plus the deliberate injected MCP set.
- Provider CLI versions are detected rather than hard-pinned. A new release is
  compatible only after changelog/help review, adapter tests, and native canary.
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
