# Repository Command Gateway

The plugin exposes six typed operations: `repo.search`, `repo.test`,
`repo.lint`, `repo.build`, `repo.diff`, and `repo.typecheck`.

Every request is bound to a canonical Git repository root. Commands use an
argument vector with `shell: false`, a bounded environment allowlist, executable
version probes, output limits and digests, and typed failures. Script operations
may invoke only matching scripts declared in `package.json`. Diff requests
resolve their requested base ref to an exact commit before execution and reject
an unresolved ref without starting `git diff`.

Host MCP servers remain untrusted ambient state and are never inherited by an
external worker. The provider adapter injects exactly one credential-free,
packet-bound repo MCP. Read-only sessions receive search and diff; authorized
isolated writers also receive test, lint, build, and typecheck. This keeps
`inherited_mcp_count: 0` truthful while making the deliberate injected surface
visible as `injected_mcp_servers: ["repo"]`.
