---
name: repository-command-gateway
description: Use before recurring repository search, test, lint, build, diff, or typecheck commands when cwd, flags, environment, or shell quoting could be guessed incorrectly.
---

# Repository Command Gateway

Use the plugin's typed repository tools instead of reconstructing routine shell
commands. They require the canonical Git repository root, use an argv vector
with `shell:false`, probe executable versions, allowlist the environment, and
return bounded structured evidence.

## Operations

- `repo.search`
- `repo.test`
- `repo.lint`
- `repo.build`
- `repo.diff`
- `repo.typecheck`

Test, lint, build, and typecheck select only scripts declared by the repository
manifest. Search terminates options before the query; diff rejects option and
path injection and resolves its base ref to an exact commit before execution. A
missing capability or unresolved ref returns a typed result instead of guessing
another command.

This gateway does not manage build or derived-state slots. It executes the
selected typed command in the supplied canonical repository root; workspace and
slot allocation belong to the caller's separately evidenced policy.

Always pass the exact canonical Git repository root. Inspect the returned cwd,
executable/version, argv, environment names, exit code, duration, bounded
stdout/stderr, digest, truncation, and failure class. A command that needs a
credential must use a separately configured secret bridge; ordinary host
secrets are not inherited.
