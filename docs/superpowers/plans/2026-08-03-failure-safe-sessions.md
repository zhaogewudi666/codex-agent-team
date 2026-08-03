# Failure-Safe External Sessions Implementation Plan

> **For agentic workers:** Follow the risk-specific execution route recorded below. Codex owns shared contracts and integration. Claude Code and Grok may each hold one sequential, path-scoped write lease in this linked worktree; they never commit, merge, push, publish, deploy, or change credentials.

**Goal:** Make long-running Claude Code and Grok sessions observable without treating silence as failure, and preserve partial worker changes safely when a provider terminates because of timeout, balance, quota, rate limit, transport, or protocol failure.

**Architecture:** Extend the provider-neutral session core with coalesced activity telemetry while retaining one immutable packet deadline. Route every terminal provider path through a quiescence barrier, then take a bounded stable worktree observation and resolve intake. Add additive worktree/failure evidence, pure quarantined-lease transitions, and matching provider-local classification without adding a scheduler, fallback, provider method, dependency, filesystem marker, or destructive cleanup.

**Tech Stack:** Node.js 20+, Node ESM, Node standard library, Node test runner, JSON Schema.

**Risk Level:** R3 — provider lifecycle, public result contract, and concurrent write recovery semantics change.

**Source requirements:** approved design `docs/superpowers/specs/2026-08-03-failure-safe-sessions-design.md`; approved content digest `a995a2636e7d04dc08b6d4f7bac8cbe542260a1dfcdcfb16bd7ad81a3befad5a`; base commit `2b842621ae8e5cc290b723278c4a554253c1f30b`.

**Approval record:** the user approved the design before implementation. Its bytes remain immutable at the approved digest above, so the historical pre-approval status line inside that file is intentionally unchanged.

**Isolation record:** existing linked worktree on branch `codex/failure-safe-sessions`; base `2b842621ae8e5cc290b723278c4a554253c1f30b`; the host-specific path is retained only in the task context, not publishable source; initial dirty scope contains only the approved design; cleanup owner is Codex and cleanup is not authorized by this plan.

**Owned scope:** `src/shared/session-core.mjs`, `src/shared/worktree-observer.mjs`, `src/contract/`, `schemas/worker-result.schema.json`, provider-local Claude/Grok source, matching tests, `docs/contracts/provider-adapter.md`, the three shipped Skills, this plan, and the immutable approved design. Excludes dependencies, provider factory methods, scheduler/queue/database/daemon/UI, credentials/configuration, provider fallback, worktree cleanup, commit/merge/tag/push/publication/release, installation, and active-plugin migration.

## Global Constraints

- `budget.timeout_seconds` is the only execution deadline; activity never resets or extends it.
- `not_modified`, silence, and process liveness never cause cancellation by themselves.
- Activity means only a valid observable provider event. It is not evidence of hidden reasoning.
- Activity telemetry updates on every meaningful touch, but an otherwise revision-neutral touch emits at most one public `activity` event per 10 seconds.
- Terminal publication follows: stop updates, terminate/cancel once, await quiescence with bounded escalation, obtain stable worktree evidence, resolve intake, then publish terminal state.
- Stable observation uses at most three snapshots 25 ms apart and requires two consecutive identical bounded digests.
- A terminal worker never retains `intake_status: pending`; accepted results require provider completion plus stable owned-only evidence.
- Failed/cancelled/timeout changed, outside-owned, unstable, failed, or unknown worktrees remain preserved and quarantined in result evidence. No marker, reset, checkout, clean, stash, deletion, or automatic lease release is allowed.
- Preserve the existing public error-class sets. Add only normalized `failure_reason` and `retryability`; never serialize raw diagnostics, credentials, prompts, or absolute paths.
- Preserve exactly seven provider methods and prohibit silent provider/model fallback.
- Use strict RED/GREEN for every observable behavior. A passing test written after production code is not accepted as TDD evidence.
- Claude Code and Grok writer tasks run sequentially in the existing linked worktree with disjoint owned paths. Codex performs no writes while either external writer is active and independently verifies their changes.

---

### Task 1: Shared Activity Telemetry and Stable Observation

**Status:** completed

**Owner:** Codex.

**Files:**
- Modify: `src/shared/session-core.mjs`
- Modify: `src/shared/worktree-observer.mjs`
- Test: `tests/core/session-core.test.mjs`
- Test: `tests/shared/worktree-observer.test.mjs`

**Produces:** provider-neutral `touchActivity` semantics, deadline telemetry, and stable-final observation with explicit stability state/digests.

- [x] Add failing session-core tests proving every touch updates counters/timestamps, a revision-neutral touch wakes at most once per 10 seconds, existing output/status events do not produce duplicate wakeups, repeated `not_modified` waits do not mutate or cancel, and last-moment activity does not extend the absolute deadline.
- [x] Run `node --test tests/core/session-core.test.mjs` and record RED caused by missing activity behavior.
- [x] Implement the minimal clock-driven activity primitive and snapshot telemetry while preserving the 256-event bound and current poll contract.
- [x] Add failing observer tests for two equal snapshots, one late write followed by a stable snapshot, three disagreeing snapshots, and snapshot failure; use injectable capture/wait boundaries rather than real sleeps.
- [x] Run `node --test tests/shared/worktree-observer.test.mjs` and record RED caused by missing stable observation.
- [x] Implement at most three captures separated by the configured 25 ms and return bounded `stable|unstable|failed` evidence without modifying the worktree.
- [x] Run both focused suites GREEN and mentally mutation-check coalescing, deadline, equality, and failure branches.

**Commit boundary:** shared telemetry and stable observer; commit remains separately authorized.

**Completion evidence:** focused shared suites were observed RED before production fixes and GREEN afterward; the exact implementation tree later passed the full 246/246 test suite and both independent final reviews.

---

### Task 2: Result, Handoff, and Quarantined Lease Contract

**Status:** completed

**Owner:** Codex.

**Depends on:** Task 1 stable observation shape.

**Files:**
- Modify: `src/contract/index.mjs`
- Modify: `src/contract/result.mjs`
- Modify: `src/contract/handoff.mjs`
- Modify: `src/contract/constants.mjs` only if bounded-field limits require it
- Modify: `schemas/worker-result.schema.json`
- Test: `tests/core/contract-v2.test.mjs`
- Test: `tests/core/contract.test.mjs` only for an existing v1 compatibility boundary

**Produces:** bounded `worktree_state`, normalized failure fields, terminal intake invariants, `quarantineLease`, and atomic exact-scope `transferLease`.

- [x] Add failing tests for the complete terminal result matrix: completed stable owned-only accepted; failed/cancelled/timeout unchanged rejected without quarantine; changed failure quarantined; outside-owned/unstable/failed/unknown rejected and quarantined; terminal pending and quarantined accepted results rejected by validation.
- [x] Add failing lease tests proving normal release refuses quarantined leases, quarantine requires the matching active session/task and terminal evidence, overlapping acquisition stays blocked, and transfer requires a fresh identity, exact canonical worktree/owned paths, and two identical stable digests.
- [x] Add failing handoff/schema/bounding tests proving the new evidence survives serialization without raw diagnostics, absolute paths, or unbounded payloads.
- [x] Run `node --test tests/core/contract-v2.test.mjs tests/core/contract.test.mjs` and record RED for missing contract behavior.
- [x] Implement the minimal additive contract and pure lease transitions; keep existing error classes and v1 compatibility.
- [x] Run focused contract tests GREEN and mutation-check each acceptance/quarantine/transfer branch.

**Commit boundary:** failure-safe result and lease contract; commit remains separately authorized.

**Completion evidence:** focused contract tests were observed RED for missing contract behavior and GREEN after the minimal contract/lease implementation; terminal provider failures were also validated through `validateWorkerResult`; the exact tree later passed 246/246 tests.

---

### Task 3: Claude Code Finalization and Failure Classification

**Status:** completed

**Owner:** Claude Code external worker with a single sequential write lease.

**Depends on:** Tasks 1 and 2 interfaces frozen in the current linked worktree.

**Owned paths:** `src/providers/claude/`, `tests/claude/`.

**Files:**
- Modify: `src/providers/claude/session.mjs`
- Modify: `src/providers/claude/errors.mjs`
- Modify: `src/providers/claude/index.mjs` only if finalization wiring requires it
- Test: `tests/claude/runtime-v2.test.mjs`
- Test: `tests/claude/lifecycle.test.mjs`
- Test: `tests/claude/errors.test.mjs`

**Produces:** Claude stream-json activity touches, one internal finalization barrier that awaits child exit before final observation, resolved terminal intake, and sanitized classification for auth/balance/quota/rate/timeout/unknown.

- [x] Add focused failing tests before production edits. Required breaks: protocol activity without telemetry; child writes after SIGTERM racing observation; error/timeout finalization that does not wait for exit; terminal failed worker left pending; repeated cancellation; diagnostic classification/secret leakage.
- [x] Run the focused Claude tests and retain RED command/output/reason in the worker report.
- [x] Implement minimal provider-local wiring. All terminal entry points join one idempotent promise; updates are ignored after the barrier starts; termination escalation remains bounded; observation starts only after quiescence.
- [x] Run focused Claude tests GREEN and report files changed, exact commands/results, RED reason, and concerns. Do not commit.
- [x] Codex inspects the exact diff, verifies ownership, and independently reruns the focused Claude tests before accepting the task.

**Commit boundary:** Claude failure-safe lifecycle; commit remains separately authorized.

**Completion evidence:** Claude Code wrote only its isolated owned paths after focused RED, Codex corrected and independently reran the focused suite GREEN, and the whole-tree plus observer-evidence delta reviews reported no Critical or Important findings.

---

### Task 4: Grok Finalization and Failure Classification

**Status:** completed

**Owner:** Grok external worker with a single sequential write lease after Task 3 closes.

**Depends on:** Tasks 1 and 2 interfaces frozen and Claude write lease closed.

**Owned paths:** `src/providers/grok/`, `tests/grok/`.

**Files:**
- Modify: `src/providers/grok/index.mjs`
- Test: `tests/grok/provider.test.mjs`

**Produces:** Grok ACP activity touches without duplicate output wakeups, one cancellation/settlement barrier before observation, resolved terminal intake, and the same normalized failure fields as Claude.

- [x] Add focused failing tests before production edits. Required breaks: ACP output/update without common telemetry; prompt failure that skips `session/cancel`; repeated cancellation; late transport output racing observation; terminal failed worker left pending; auth/balance/quota/rate/timeout/unknown classification and secret leakage.
- [x] Run `node --test tests/grok/provider.test.mjs` and retain RED command/output/reason in the worker report.
- [x] Implement minimal provider-local wiring. A live failed/timed-out prompt sends `session/cancel` exactly once, settles/closes transport/process, then observes; terminal publication awaits the same idempotent barrier.
- [x] Run the focused Grok suite GREEN and report files changed, exact commands/results, RED reason, and concerns. Do not commit.
- [x] Codex inspects the exact diff, verifies ownership, and independently reruns the focused Grok suite before accepting the task.

**Commit boundary:** Grok failure-safe lifecycle; commit remains separately authorized.

**Completion evidence:** Grok wrote only its isolated owned paths after focused RED, Codex corrected and independently reran the focused suite GREEN, and the whole-tree plus observer-evidence delta reviews reported no Critical or Important findings.

---

### Task 5: Orchestration Guidance and Integrated Verification

**Status:** completed

**Owner:** Codex; Claude Code and Grok provide independent read-only review on bound diffs.

**Depends on:** Tasks 1–4 GREEN.

**Files:**
- Modify: `docs/contracts/provider-adapter.md`
- Modify: `skills/delegate-external-workers/SKILL.md`
- Modify: `skills/orchestrating-multi-agent-development/SKILL.md`
- Modify: `skills/grok-consult/SKILL.md` only where generic long-poll/failure handling applies
- Test: existing behavior tests and plugin validation; add only executable contract coverage, never prose-grep tests

**Produces:** operator guidance that waits through `not_modified`, distinguishes observed activity from hidden thinking, does not release quarantined leases, and replaces a failed route only through a visible fresh packet.

- [x] Update contract and shipped Skills without claiming thought detection or recommending destructive recovery.
- [x] Run focused shared/contract/Claude/Grok suites, then `npm test`, `npm run validate:plugin`, `npm run doctor -- --json`, and `git diff --check` on the exact dirty tree.
- [x] Inspect `git status --short`, `git diff --stat`, and the complete scoped diff. Confirm no dependency, method-count, scheduler, fallback, credential, absolute-path, generated marker, or unrelated change entered the tree.
- [x] Dispatch independent Claude Code and Grok read-only reviews bound to the implementation diff and approved design. Critical, Important, and required spec-compliance findings block completion and receive focused fixes plus re-review.
- [x] Record remaining limits: native authenticated canaries are a later release gate; commit, publication, installation, activation, and cleanup remain separately authorized.

**Commit boundary:** verified unpublished implementation candidate; all Git integration/publication actions remain separately authorized.

**Completion evidence:** `npm test` passed 246/246, `npm run validate:plugin` passed, `npm run doctor -- --json` reported `healthy: true` with `native: false` and `activation_verified: false`, and `git diff --check` passed. Claude Code and Grok independently reviewed the bound whole tree and final four-file delta with no Critical or Important findings. Native authenticated canaries, commit, publication, installation, activation, and cleanup were not run or authorized.
