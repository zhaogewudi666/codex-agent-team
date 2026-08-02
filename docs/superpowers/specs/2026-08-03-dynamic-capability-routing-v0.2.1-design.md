# Dynamic Capability Routing v0.2.1 Design

**Status:** approved by the user's 2026-08-03 instruction to implement the
previously proposed v0.2.1 improvements.

## Goal

Make route selection capability-driven and auditable without adding a second
scheduler, while reducing the measured Grok ACP event and polling overhead.

## Invariants

- Codex remains the sole orchestrator, integrator, and final verifier.
- Provider/model roles are selected per task node from current evidence; no
  provider or model owns a permanent cognitive role.
- The plugin never selects an external provider or silently falls back.
- Provider-prefixed MCP tools and packet `environment` keep the selected
  external provider, model, operation, cwd, and worktree exact.
- Codex-native subagents are policy-level candidates. They are never encoded as
  Claude Code or Grok and are not added to the external provider enum.
- No scheduler, daemon, task database, queue, persistent model ranking, or UI is
  added.
- Existing packet v1/v2, result v2, handoff, lease, observer, and terminal-state
  contracts remain backward compatible.

## 1. Route evidence and profile caps

`CONTRACT_CAPABILITIES.routing` exposes the immutable selection boundary:

```json
{
  "decision_owner": "codex",
  "external_provider_selection": "explicit",
  "fallback": "forbidden",
  "native_codex_candidates": "policy-only"
}
```

Each provider health result adds objective route evidence:

```json
{
  "candidate_kind": "external-provider",
  "capabilities": {
    "operations": ["readonly", "worker"],
    "model_policy": "packet-exact"
  },
  "health_evidence": {
    "cli_probe": "passed",
    "native_canary": "not_requested",
    "proven_operations": []
  }
}
```

Claude declares `readonly`, `worker`, `ask`, `review`, and `challenge`. Grok
also declares `x-search`. A successful explicit native canary proves only the
bounded `readonly` operation. A CLI probe proves availability, not task quality.

`agent_team_health` accepts optional `native: true` and forwards it to both
providers. The default remains a cheap non-authenticated probe.

Dispatch profiles add machine-readable limits:

| Profile | Max external lanes | Max replacements | Worker allowed |
| --- | ---: | ---: | --- |
| Fast | 1 | 0 | no |
| Standard | 1 | 1 | yes |
| Rigorous | 2 | 2 | yes |

`inspectPlan` rejects a plan whose packet count exceeds the highest selected
profile lane cap. Existing write-overlap rejection remains a separate hard gate.

## 2. Auditable route decisions

Route selection remains in the orchestration Skill. For every material task
node it records a compact route decision in the current task context:

```text
node_id, task_class, profile,
candidates, chosen lane/provider/model/operation,
health and capability evidence,
vetoes, selection reason,
replacement_of and failure class when applicable,
lease disposition, cooldown hits, decision time
```

The record is not a database and is not an input to an automatic selector.
External selection is then materialized in the existing exact task packet.
Codex-direct and Codex-native routes do not construct an external packet.

A replacement must be visible, same-scope, and use a fresh packet/session. It
preserves objective, grants, owned paths, forbidden actions, and interfaces;
records the failed identity and failure class; resolves any writer lease before
reuse; and stays within the profile replacement cap. No failure expands scope.

Cooldown is session-local policy evidence, keyed by task class plus the actual
provider/model/failure class. One task failure does not globally demote a route.
Repeated same-class failures temporarily veto that route for the current task or
plan; a successful explicit probe or accepted task restores eligibility.

## 3. Grok ACP output coalescing

### Root cause

Grok currently calls `session.core.bump("output")` once per ACP
`agent_message_chunk`. The upstream can split an 18 KiB response into thousands
of 1-6 byte chunks, so the 256-event ring overflows even though the response is
small. This produces thousands of revisions and `reset_required: true`.

### Adapter boundary

Coalescing occurs between Grok ACP chunks and `session-core`:

- Append each sanitized chunk to a pending output batch.
- Track UTF-8 `from_byte` and `to_byte` offsets over the complete response.
- Flush once the batch reaches 4 KiB or the oldest fragment waits 25 ms.
- A flush appends the batch to the accumulated response and emits one bounded
  `output` event containing `{from_byte, to_byte, text}`.
- Flush synchronously before terminal status, cancellation, close, failure, and
  observation settlement; clear the timer on release.
- Keep each event far below the ring byte cap. Do not change the revision/ring
  overflow algorithm.

A normal cursor poll returns incremental events and omits the accumulated
`response`. A reset-required poll returns the bounded response in the same
snapshot so the caller can rebase. Cursor-less snapshots remain compatible.

## 4. Poll byte telemetry

`overhead.bytes_returned` measures data-bearing UTF-8 bytes returned by provider
polls, avoiding self-referential JSON sizing:

- full/reset snapshot: returned bounded `response` bytes;
- incremental snapshot: serialized `events` bytes;
- when both exist, count both;
- not-modified polls add zero.

Each provider records these bytes, then regenerates the snapshot so the current
poll reports the updated cumulative total. Do not double-count
`poll_not_modified_count`.

## 5. Skill behavior

The orchestration Skill replaces provider-role bullets with this decision order:

1. Classify task capability, risk, write set, and expected TTVR.
2. Build current candidates: Codex direct, available Codex-native agents, and
   explicit external providers.
3. Apply hard gates: health, supported operation, identity, write isolation,
   overlap, cooldown, profile lane/replacement cap, and remaining budget.
4. Select from eligible candidates using current task fit, recent same-class
   Codex acceptance evidence, startup/TTVR, coordination cost, and independent
   value. Provider reputation is only a weak prior.
5. Record the route decision before dispatch.
6. On failure, repair the route or make a visible same-scope replacement.
7. Codex independently verifies every result.

Fast controls remain lightweight: direct Codex is preferred when delegation
overhead exceeds the expected benefit.

## 6. Acceptance

- Existing 170-test v0.2 baseline remains green.
- Provider health exposes capabilities and evidence; native canary is explicit.
- Old v1/v2 task packets remain valid and provider enums remain unchanged.
- Profile lane caps reject an excessive plan before dispatch.
- A 17,970-byte response split into thousands of ACP chunks produces bounded,
  continuous output events without ring overflow under the configured batch.
- Normal cursor polls do not repeat the accumulated response.
- Full/reset snapshots preserve response truncation and SHA-256 summaries.
- Poll byte telemetry is non-zero for data-bearing polls and stable for
  not-modified polls.
- Skill behavior samples choose by evidence, keep small tasks direct, reject
  overlapping writers, and make replacements visible.
- `npm test`, `npm run validate:plugin`, build, exact diff inspection, and an
  independent whole-change review pass before handoff.

## 7. Local SDD artifact exclusion

The required `.superpowers/sdd/` recovery workspace is ignored local process
state and contains an absolute plan path by contract. The publishable-content
validator currently walks ignored local files and therefore misclassifies that
recovery ledger as package content. Add `.superpowers` to the validator's
excluded publishable directories and cover the behavior with a fixture that
places a machine path under `.superpowers` while still rejecting the same path
from an actual publishable file. This changes only scan ownership; it does not
permit machine paths in tracked source, tests, fixtures, logs, or documentation.
