# Provider Adapter Contract

Provider modules are passive translation layers. They never choose a provider,
model, operation, fallback, or integration action.

## Exports

- Claude module: `createClaudeProvider(options = {})`
- Grok module: `createGrokProvider(options = {})`

Each factory returns an object with exactly these asynchronous methods:

- `health()`
- `spawn(request)`
- `poll(request)`
- `send(request)`
- `cancel(request)`
- `close(request)`
- `list()`

## Request contract

`spawn(request)` receives a validated task packet plus an explicit operation.
Read-only operations require an absolute existing `cwd`. A worker operation
also requires an absolute linked Git worktree, non-empty owned paths, and
`confirmWriteScope: true`.

`poll(request)` and `send(request)` use a provider-local opaque session ID.
`send(request)` must reject terminal or non-continuable sessions. `cancel` is
idempotent. `close` removes retained session state only after the provider child
has reached a terminal state.

## Lifecycle contract

Valid public statuses are `starting`, `running`, `waiting_permission`,
`completed`, `failed`, `cancelled`, and `closed`. There is no ambiguous `idle`
status. Every snapshot includes separate `terminal` and `continuable` booleans:

- `starting`, `running`, `waiting_permission`: terminal false.
- `completed`: terminal true and continuable false for the initial release.
- `failed`, `cancelled`, `closed`: terminal true and continuable false.

An adapter must not offer or advertise `send` when `continuable` is false.

## Attestation contract

Every snapshot contains the exact fields in `worker-result.schema.json` and
reports zero inherited MCP servers. A provider/model/mode/cwd/worktree mismatch
is a typed hard failure. No provider or model fallback is allowed.

## Error contract

Errors use one of these public classes: `configuration`, `capability`,
`authentication`, `protocol`, `permission`, `path_boundary`,
`stale_activation`, `timeout`, `cancelled`, or `provider`.

The sanitized error payload contains provider, operation, failed protocol
method, provider error code when present, safe parameter keys, and remediation.
It never contains credentials, complete environment variables, cookies,
authorization headers, raw settings, or private key material.
