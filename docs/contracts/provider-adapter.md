# Provider Adapter Contract

Provider modules are passive translation layers. They never choose a provider,
model, operation, fallback, or integration action.

## Exports

- Claude module: `createClaudeProvider(options = {})`
- Grok module: `createGrokProvider(options = {})`

Each factory returns an object with exactly these asynchronous methods:

- `health(options = {})`
- `spawn(request)`
- `poll(request)`
- `send(request)`
- `cancel(request)`
- `close(request)`
- `list()`

`list()` returns the same shape for both providers: `{sessions: [...]}`.

`health(options = {})` performs a cheap CLI version probe by default. Only the
explicit `{native: true}` option may run an authenticated native canary. Every
health result declares `candidate_kind: external-provider`, a `capabilities`
object with `model_policy: packet-exact`, and `health_evidence` that separates
the CLI probe, native canary, and proven operations. Claude operations are
`readonly`, `worker`, `ask`, `review`, and `challenge`; Grok additionally
declares `x-search`. A successful native canary proves only `readonly`.

## Request contract

`spawn(request)` receives a validated task packet plus an explicit operation.
Read-only operations require an absolute existing `cwd`. A worker operation
also requires an absolute linked Git worktree, non-empty owned paths, and
`confirmWriteScope: true`.

`poll(request)` and `send(request)` use a provider-local opaque session ID.
`poll` accepts optional `after_revision` and `wait_seconds` fields. Without a
cursor it returns the full bounded snapshot. With a cursor it waits at most the
minimum of 30 seconds, the packet's `dispatch.max_wait_seconds`, and the
remaining packet budget, then returns bounded incremental events with `changed`
or `not_modified`. Version 1 packets retain the legacy 30-second wait and 64 KiB
response bounds; dispatch profile limits apply only to version 2 packets.
Dispatch profiles also expose hard `max_external_lanes` and `max_replacements`
limits: Fast is 1/0, Standard is 1/1, and Rigorous is 2/2. Plan inspection
rejects a packet count above the highest selected profile lane cap.

This runtime keeps `continuable` false for every session. `send(request)` always
rejects with a capability error. Continuation uses `restart-with-handoff`: a
bounded, digest-bound handoff is placed in a new task packet and starts a new
visible session. `cancel` is idempotent. `close` removes retained session state
only after the provider child has reached a terminal state.

## Lifecycle contract

Valid public statuses are `starting`, `running`, `waiting_permission`,
`completed`, `failed`, `cancelled`, and `closed`. There is no ambiguous `idle`
status. Every snapshot includes separate `terminal` and `continuable` booleans:

- `starting`, `running`, `waiting_permission`: terminal false.
- `completed`: terminal true and continuable false for the initial release.
- `failed`, `cancelled`, `closed`: terminal true and continuable false.

An adapter must not offer or advertise `send` when `continuable` is false.

Every externally visible state change increments `revision`. Events are kept in
a bounded ring; a cursor older than the ring receives `reset_required` and a
same-response bounded snapshot rather than silent data loss.

## Worker intake contract

A worker captures its Git-visible worktree baseline before the provider starts.
The terminal `changed_paths` set is relative to that baseline. Owned file
content is fingerprinted; outside-owned paths use bounded status/stat identity.
Observation limits fail closed.

Snapshots keep `provider_status` and `intake_status` separate. Provider success
with owned-only changes yields `intake_status: accepted`. Provider success with
outside-owned changes preserves `provider_status: completed`, but the public
status is `failed`, `intake_status` is `rejected`, and `accepted` is false.

## Attestation contract

Every snapshot contains the exact fields in `worker-result.schema.json` and
reports zero inherited MCP servers. A provider/model/mode/cwd/worktree mismatch
is a typed hard failure. No provider or model fallback is allowed.

Provider responses, changed-path samples, evidence, event rings, and MCP text
are bounded and carry digest/count/truncation metadata. Timing and overhead
counters are evidence; unmeasured percentage claims are not part of the
contract. Fast profile responses are limited to 16 KiB; Standard and Rigorous
responses are limited to 64 KiB.

## Error contract

Errors use one of these public classes: `configuration`, `capability`,
`authentication`, `protocol`, `permission`, `path_boundary`,
`stale_activation`, `timeout`, `cancelled`, or `provider`.

The sanitized error payload contains provider, operation, failed protocol
method, provider error code when present, safe parameter keys, and remediation.
It never contains credentials, complete environment variables, cookies,
authorization headers, raw settings, or private key material.
