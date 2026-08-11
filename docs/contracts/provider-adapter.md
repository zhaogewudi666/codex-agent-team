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
the CLI probe, native canary, continuation canary, and proven operations.
Claude operations are `readonly`, `worker`, `ask`, `review`, and `challenge`;
Grok additionally declares `x-search`. A successful one-turn canary proves only
`readonly`. `send` is advertised only after a two-turn canary produces dynamic
native continuation proof for the exact provider version, model, and protocol.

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
response bounds; dispatch profile limits apply to version 2 and packet v3.
Packet v3 may add a bounded, digest-bound candidate `context_capsule`; adapters
render it separately from task authority and grants.
Dispatch profiles freeze their `max_external_lanes`, `max_replacements`, turn,
and response limits:

| Profile | Max lanes | Max replacements | Max turns | Response limit |
| --- | ---: | ---: | ---: | ---: |
| Fast | 1 | 0 | 1 | 16 KiB |
| Standard | 1 | 1 | 1 | 64 KiB |
| Rigorous | 2 | 2 | 1 | 64 KiB |
| Collaborative | 2 | 2 | 12 | 64 KiB |

Plan inspection rejects a packet count above the highest selected profile lane
cap.

Same-session continuation is available only for packet v3 with the
`collaborative` profile, `budget.continuation: send`, and a provider-private
dynamic native proof. `send(request)` succeeds only when all truth-table gates
hold: the session and provider are `running`; the prior turn is
`awaiting_input`; time and turn budget remain; same-session send is allowed;
the exact provider, provider version, model, protocol, and native session still
match the proof; and the transport is live. Any false gate rejects before a
turn is opened. Grok `x-search` remains one-shot and never accepts `send`.

A follow-up is non-empty UTF-8, at most 16 KiB (16384 bytes), contains no
forbidden control code, and only one in-flight turn may exist. The immutable
session deadline covers every turn and is never reset. A successful `send`
acknowledges a new open turn; a turn result is not session acceptance and does
not run worker intake. `restart-with-handoff` remains the visible fresh-session
path when same-session proof is absent or the turn budget is exhausted.

`cancel` is idempotent and requests terminal cancellation. Session-scoped
`close` gracefully settles or releases only the named session and preserves its
last terminal evidence; it does not prevent another session from starting.
The no-argument `close()` path is adapter-wide shutdown behavior: it latches
before waiting, rejects every new `spawn` and `send`, settles all retained
sessions, and proves transport/process release. This is not an eighth public
method. Neither session close nor shutdown may overwrite an earlier terminal
provider or intake outcome.

## Lifecycle contract

Valid public statuses are `starting`, `running`, `waiting_permission`,
`completed`, `failed`, `cancelled`, and `closed`. There is no ambiguous `idle`
status. Every snapshot includes separate `terminal` and `continuable` booleans:

- `starting`, `running`, `waiting_permission`: terminal false. A collaborative
  `running` session is continuable only at `awaiting_input` when every send gate
  above is true.
- `completed`: terminal true and continuable false after the final turn.
- `failed`, `cancelled`, `closed`: terminal true and continuable false.

An adapter must not offer or advertise `send` when `continuable` is false.

Every externally visible state change increments `revision`. Events are kept in
a bounded ring; a cursor older than the ring receives `reset_required` and a
same-response bounded snapshot rather than silent data loss.

Every meaningful provider event also updates bounded activity telemetry:
`timings.last_activity_ms`, `timings.silence_ms`,
`timings.deadline_remaining_ms`, `overhead.activity_event_count`, and
`overhead.activity_wake_count`. Activity means only that the adapter observed a
valid event; it is never evidence of hidden model reasoning. An event that did
not otherwise advance revision may publish at most one `activity` wake per ten
seconds. Existing output and status events do not publish a duplicate wake.

`not_modified`, silence, and process liveness never cancel a session. The
packet's immutable `budget.timeout_seconds` is the only execution deadline, and
activity never resets or extends it.

All terminal paths enter one idempotent finalization barrier: stop accepting
updates, request provider cancellation or termination at most once, await
bounded transport/process quiescence, capture stable evidence when applicable,
resolve intake, then return the terminal snapshot. Stable worktree observation
takes at most three snapshots 25 ms apart and requires two consecutive equal
digests. If quiescence or stability cannot be proved, the result fails closed.

## Worker intake contract

A worker captures its Git-visible worktree baseline once before the provider
starts. Collaborative follow-ups reuse that baseline and never perform per-turn
intake.
The terminal `changed_paths` set is relative to that baseline. Owned file
content is fingerprinted; outside-owned paths use bounded status/stat identity.
Observation limits fail closed.

Final intake runs once, after provider and transport quiescence at the final
turn. Snapshots keep `provider_status` and `intake_status` separate. Provider success
with owned-only changes yields `intake_status: accepted`. Provider success with
outside-owned changes preserves `provider_status: completed`, but the public
status is `failed`, `intake_status` is `rejected`, and `accepted` is false.

Every snapshot includes a bounded `worktree_state` with observation,
disposition, quarantine/recovery flags, and baseline/final digests. A terminal
worker never remains `pending`. Failed or cancelled workers with no changes are
rejected without quarantine; any changed, outside-owned, unstable, failed, or
unknown worktree is rejected and quarantined for explicit recovery. Quarantine
is evidence only: adapters never create markers or automatically reset,
checkout, clean, stash, delete, or release an overlapping write lease.

## Attestation contract

Every snapshot contains the exact fields in `worker-result.schema.json` and
reports zero inherited MCP servers. Adapters deliberately inject exactly one
credential-free packet-bound `repo` MCP and attest it separately in
`injected_mcp_servers`. A provider/model/mode/cwd/worktree or MCP-set mismatch
is a typed hard failure. No provider or model fallback is allowed.

Provider responses, changed-path samples, evidence, event rings, and MCP text
are bounded and carry digest/count/truncation metadata. Timing and overhead
counters are evidence; unmeasured percentage claims are not part of the
contract. The profile table above is the response limit contract.

## Error contract

Errors use one of these public classes: `configuration`, `capability`,
`authentication`, `protocol`, `permission`, `path_boundary`,
`stale_activation`, `timeout`, `cancelled`, or `provider`.

The sanitized error payload contains provider, operation, failed protocol
method, provider error code when present, safe parameter keys, and remediation.
It never contains credentials, complete environment variables, cookies,
authorization headers, raw settings, or private key material.

Both providers also expose the same normalized `failure_reason` and
`retryability` fields. Reasons are `authentication`, `balance_exhausted`,
`quota_exhausted`, `rate_limited`, `budget_timeout`, `transport`, `protocol`,
`permission`, or `provider_unknown`; retryability is
`after_external_resolution`, `backoff`, `fresh_session`, `not_retryable`, or
`unknown`. Classification uses exact provider codes first and conservative
in-memory diagnostic patterns second. Balance/quota failures require external
account resolution, rate limits permit bounded backoff, and none causes an
automatic provider replacement or scope expansion.
