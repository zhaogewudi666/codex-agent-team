# Failure-Safe External Sessions Design

**Status:** awaiting user approval  
**Date:** 2026-08-03  
**Base commit:** `2b842621ae8e5cc290b723278c4a554253c1f30b` (`v0.2.2`)  
**Risk:** R3 — provider lifecycle, concurrent write attribution, public result
contract, and failure recovery behavior

## Outcome

Make long-running Claude Code and Grok sessions observable without pretending
that silent model thinking can be detected, and make every mid-write provider
failure fail closed without losing or accidentally accepting partial files.

Success means:

1. A `not_modified` poll or long silence never causes cancellation by itself.
2. Observable provider activity is reported as bounded telemetry and can wake a
   long poll without creating an unbounded event stream.
3. The packet's existing `budget.timeout_seconds` remains the immutable absolute
   safety ceiling; activity cannot keep a runaway session alive indefinitely.
4. A provider is quiescent before final worktree observation is accepted as
   stable.
5. Every terminal worker result leaves `intake_status` resolved rather than
   `pending`, and explicitly reports whether the isolated worktree is clean,
   changed, outside scope, unstable, or unknown.
6. Balance, quota, and rate-limit failures are normalized without exposing raw
   diagnostics, credentials, or provider settings.
7. Partial work is preserved in the linked worktree, never merged or rolled
   back automatically, and its write lease remains unavailable to overlapping
   work until Codex records a safe disposition.

## Verified Current State

The active plugin is `0.2.2` at the base commit above. Claude Code uses
stream-json and Grok uses ACP. Both providers expose the seven-method adapter
surface `health/spawn/poll/send/cancel/close/list`.

Current behavior already has important safeguards:

- poll waits are bounded by 30 seconds, the packet wait limit, and remaining
  absolute budget;
- there is no public `idle` state;
- worker writes require a linked worktree and owned paths;
- a terminal path captures a final worktree observation;
- accepted provider output and accepted worktree intake remain separate;
- timeout does not automatically release a write lease;
- there is no provider fallback and no automatic destructive rollback.

Four gaps remain:

1. Claude reaches `running` on stream-json activity, but later protocol activity
   does not advance revision or expose a last-activity timestamp. Grok exposes
   output activity, but neither provider can prove silent internal thinking.
2. Claude starts final observation immediately after signalling its child to
   stop, and Grok's prompt failure path can begin final observation without
   first cancelling and quiescing the ACP process. Final observation can race a
   last write.
3. When a worker fails or is cancelled after changing only owned files, final
   `changed_paths` are recorded but `intake_status` can remain `pending`.
4. Provider diagnostics recognize authentication but do not normalize balance,
   quota, or rate-limit exhaustion into stable, actionable evidence.

The blind design comparison used the exact active build and the release-canary
models. Grok completed in 163,396 ms with incremental output; Claude completed
in 265,455 ms after three normal `not_modified` waits. Both independently found
the terminal-`pending` intake gap and recommended explicit partial-work
quarantine. Their deadline proposals differed: Claude proposed an inactivity
lease, while Grok retained one absolute deadline. This design rejects the
inactivity lease because it cannot distinguish silent thinking from a hang.

## Chosen Design

### 1. Observable activity, not inferred thinking

Add provider-neutral session-core activity accounting:

```text
timings.last_activity_ms       elapsed milliseconds at last observable event
timings.silence_ms             snapshot time minus last_activity_ms
overhead.activity_event_count  total observable activity touches
overhead.activity_wake_count   coalesced activity events exposed to poll
timings.deadline_remaining_ms  remaining absolute packet budget
```

`last_activity_ms` means only “the adapter observed a valid protocol event.” It
must never be described as proof that a model is thinking. `silence_ms` means
only “no observable provider event arrived during this interval.”

The shared core gains an activity-touch primitive. Provider adapters call it
for meaningful events:

- Claude: valid `assistant`, `user`, `stream_event`, control, result, and
  terminal protocol events;
- Grok: sanitized output batches, meaningful session updates, permission
  activity, result, and terminal events.

Activity updates telemetry on every touch. If the event would not otherwise
advance revision, the core emits at most one public `activity` event per ten
seconds. Existing output/status events already wake poll and do not need a
second activity event. This keeps a 30-minute silent-output session below the
256-event ring limit while letting Codex distinguish observed activity from a
truly unchanged poll.

No inactivity timeout is added. `not_modified`, high `silence_ms`, or process
liveness alone never triggers cancellation. The orchestration Skills must keep
polling every non-terminal session and may cancel only for an explicit user or
route decision, or when the immutable absolute packet budget expires.

### 2. One immutable hard deadline

`budget.timeout_seconds` remains the only execution deadline and continues to
be profile-bounded. Activity never resets or extends it.

This is deliberate: observable output can be generated by a runaway loop, and
silent thinking is not observable. An activity-reset timeout would therefore
both keep some runaway jobs alive and kill some legitimate silent jobs.

At the hard deadline the adapter begins bounded termination and reports
`timeout/budget_timeout`. Long work must receive a sufficient budget before
dispatch or be split into smaller packet-bound tasks. No provider, Skill, or
poll call may silently extend the frozen budget.

### 3. Quiescence before final observation

All terminal paths use an internal finalization barrier:

```text
provider result/error/cancel/timeout
  -> stop accepting provider updates
  -> request graceful provider cancellation/termination exactly once
  -> await child/turn quiescence with existing bounded kill escalation
  -> capture stable final worktree evidence
  -> resolve intake
  -> publish terminal status and wake poll waiters
```

No new public provider method or scheduler is introduced. Finalization is an
internal promise awaited by `poll`, `list`, `cancel`, and `close`.

Claude must await child exit after `SIGTERM`/bounded `SIGKILL` escalation before
accepting a final observation. Grok must issue `session/cancel` when a live
prompt fails or times out, close/settle the transport, and await quiescence
before observation.

After quiescence, the observer captures up to three snapshots, separated by 25
ms, and requires two consecutive identical bounded digests. Persistent
disagreement is reported as unstable. Provider stop uses the existing 1,500 ms
default graceful interval and bounded kill escalation; configured grace remains
capped at 30 seconds. If exit or snapshot stability cannot be proved, the
result fails closed: intake is rejected, the worktree is quarantined in the
result contract, and the write lease remains held. The adapter does not create
marker files and does not modify the worktree during finalization.

### 4. Explicit worktree state and resolved terminal intake

Add a bounded `worktree_state` object to every result:

```json
{
  "observation": "not_applicable|pending|stable|unstable|failed",
  "disposition": "not_applicable|unchanged|owned_changes|outside_owned_changes|unknown",
  "quarantined": false,
  "recovery_required": false,
  "baseline_digest": null,
  "final_digest": null
}
```

Digests bind bounded observer records; paths continue to use the existing
`changed_paths` plus summary/digest limits. No absolute path, prompt, response,
credential, or raw environment is added.

Terminal worker rules are:

| Provider outcome | Stable observation | Intake | Worktree state |
| --- | --- | --- | --- |
| completed | unchanged or owned changes only | `accepted`, `accepted:true` | stable, not quarantined |
| completed | outside-owned changes | `rejected`, `accepted:false`, top-level failed | outside changes, quarantined |
| failed/cancelled/timeout | unchanged | `rejected`, `accepted:false` | unchanged, not quarantined |
| failed/cancelled/timeout | any changed path | `rejected`, `accepted:false` | changed, quarantined, recovery required |
| any | quiescence unproved or observation unstable/failed | `rejected`, `accepted:false` | unknown, quarantined, recovery required |

Thus `pending` is valid only while the provider or finalization barrier is
non-terminal. `validateWorkerResult` rejects a terminal worker with pending
intake, any quarantined accepted result, or any accepted result whose provider
did not complete with stable owned-only evidence.

Quarantine is evidence, not a filesystem mutation. Partial files remain in the
linked worktree for Codex inspection. The adapter never runs or recommends
automatic `reset`, `checkout`, `clean`, stash, deletion, or marker removal.

### 5. Resource-exhaustion classification

Keep the existing public error-class set. Add the same normalized fields to
both providers' serialized error payloads:

```text
failure_reason:
  authentication | balance_exhausted | quota_exhausted | rate_limited |
  budget_timeout | transport | protocol | permission | provider_unknown
retryability:
  after_external_resolution | backoff | fresh_session | not_retryable | unknown
```

Classification uses exact upstream codes first and conservative provider-local
patterns second. Raw diagnostics are inspected only in memory, redacted before
any serialization, and never placed in evidence. Unknown wording remains
`provider/provider_unknown`; it is not guessed into a more specific class.

Balance or quota exhaustion is non-retryable on the same route until external
account state changes. Rate limiting permits a bounded backoff decision.
Neither case triggers automatic provider replacement. A different provider may
be selected only through a visible fresh packet with the same objective,
grants, owned paths, interfaces, and worktree recovery boundary.

### 6. Lease and recovery handling

Extend the in-memory lease contract with a quarantined disposition while
retaining the existing “terminal plus two identical snapshots” stability gate.

The shared contract adds two pure state-transition helpers without changing the
provider factory:

```text
quarantineLease(leases, {taskId, sessionId, worktreeState})
transferLease(leases, {
  taskId, replacementTaskId, replacementSessionId,
  worktree, ownedPaths, stableSnapshots
})
```

`quarantineLease` requires a matching active lease and a terminal result whose
`worktree_state.quarantined` is true. `transferLease` requires two identical
stable final digests, the exact same canonical worktree and owned paths, and a
fresh task/session identity; it atomically supersedes the old holder without a
release/reacquire window. Existing `releaseLease` refuses quarantined state.

- A dirty, outside-scope, unstable, or unknown failed worktree keeps its owned
  paths unavailable to overlapping writers.
- Terminal status alone never releases a quarantined lease.
- Codex first inspects the exact full diff and stable digest.
- Continuing partial work uses a new visible packet/session. Lease ownership is
  transferred only after the old process is quiescent and the replacement
  keeps the exact worktree and owned paths.
- Switching provider is a visible route replacement, never fallback; it does
  not inherit credentials, permissions, or hidden reasoning.
- Discarding or cleaning partial work remains a separately authorized
  destructive action. This design performs neither.

The terminal handoff includes the bounded `worktree_state`, normalized failure
reason, final digest, and existing changed-path digest/sample. A handoff never
grants permission and never proves the partial code is correct.

## Alternatives Rejected

### Inactivity timeout with activity renewal

Rejected. It would misclassify unobservable model thinking as a hang, while a
runaway process could keep itself alive by emitting output.

### Automatic budget extension on output

Rejected. It changes a frozen safety boundary after dispatch and permits
unbounded execution. Long work instead receives a larger approved budget or a
new task packet.

### Quarantine marker files and generated recovery commands

Rejected. An adapter-created marker is another write outside the provider's
owned output, can pollute source status, and can race observation. Generated
`reset --hard`, `clean`, stash, or deletion commands also invite destructive
handling of user-owned partial work.

### Filesystem transaction or automatic rollback

Rejected. Multi-file provider edits are not transactionally atomic. The linked
worktree is the isolation boundary; Codex decides whether to salvage or discard
after inspecting evidence.

## Scope

Implementation may change only:

- `src/shared/session-core.mjs` and `src/shared/worktree-observer.mjs`;
- the shared contract and handoff modules under `src/contract/`;
- provider-local lifecycle/error code under `src/providers/claude/` and
  `src/providers/grok/`;
- `schemas/worker-result.schema.json` and only necessary additive packet schema
  fields if tests prove them required;
- matching tests, `docs/contracts/provider-adapter.md`, and the three shipped
  Skills.

Out of scope: new provider methods, scheduler, queue, daemon, database,
persistent lease service, UI, dependency, credential/config change, automatic
fallback, worktree cleanup, commit, merge, tag, push, publication, release,
installation, and active-plugin migration.

## Validation Strategy

Implementation follows strict RED/GREEN and must cover:

1. repeated Claude stream-json activity advances telemetry and coalesced
   activity wakeups without event-ring overflow;
2. Grok output remains batched and updates the same activity semantics without
   duplicate wakeups;
3. repeated `not_modified` polls never cancel or change terminal state;
4. activity at the last moment does not extend the absolute deadline;
5. Claude timeout/error waits for child quiescence before final observation;
6. Grok timeout/error sends one cancellation and waits for transport/process
   quiescence before final observation;
7. a fake provider that writes after termination is signalled is either fully
   captured after quiescence or produces unstable/unknown quarantine evidence;
8. failed/cancelled clean workers end rejected and non-quarantined;
9. failed/cancelled workers with owned, outside-owned, or unobservable changes
   end rejected, never pending, with correct quarantine/recovery fields;
10. accepted results require provider completion plus stable owned-only
    observation;
11. balance/quota/rate-limit/auth/timeout/unknown fixtures normalize correctly
    without serializing secrets or raw diagnostics;
12. quarantined leases reject overlapping writers and cannot release from a
    terminal flag alone;
13. handoff carries bounded failure/worktree evidence without expanding grants;
14. the provider factory still exposes exactly seven methods and no fallback;
15. focused suites, `npm test`, `npm run validate:plugin`, `npm run doctor --
    --json`, and `git diff --check` pass on the exact implementation tree.

Native authenticated canaries are a later release gate, not part of the local
implementation proof. Commit, publication, installation, and activation remain
separately authorized actions.

## Approval Gate

Implementation must not begin until the user explicitly approves this exact
design bound to its content digest and the base commit above. Any material
change to lifecycle semantics, public fields, quarantine rules, deadline
behavior, recovery authority, or scope requires re-approval.
