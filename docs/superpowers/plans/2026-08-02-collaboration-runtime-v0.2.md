# Collaboration Runtime v0.2 Implementation Plan

> **For agentic workers:** Follow the risk-specific execution route recorded in the Risk Level field below. R2 defaults to direct execution with one final review for material logic. R3 defaults to superpowers:subagent-driven-development when subagents are available; otherwise use superpowers:executing-plans with the complete R3 gates. Task checkboxes are a tracking view, never completion evidence.

**Goal:** Deliver an efficiency-first three-Agent runtime with prevalidated packets, adaptive dispatch profiles, revisioned incremental polling, precise worktree attribution, bounded results, explicit intake state, handoff, and measurable orchestration overhead.

**Architecture:** Codex owns all shared contracts, session primitives, integration seams, and final verification. Claude Code owns only the Claude adapter lane; Grok owns the observer and Grok adapter lanes in separate linked worktrees. Provider factories keep the existing seven-method surface and remain passive workers rather than a scheduler.

**Tech Stack:** Node.js 20+ ESM, Node standard library, JSON Schema, `node:test`, Git linked worktrees.

**Risk Level:** R3 — changes concurrent session state, external-worker write attribution, public MCP contracts, and multi-provider integration behavior.

**Source requirements:** `docs/superpowers/specs/2026-08-02-collaboration-runtime-v0.2-design.md` — content digest `34ac11ddb820b6f10d7f9f090b286281342d0f39b5f454f104075de491a01da7`; base commit `0874195c8fc4b07e497371ff4d59296c7e15242a`.

**Owned scope:** `src/contract/**`, `src/shared/session-core.mjs`, `src/shared/worktree-observer.mjs`, `src/providers/claude/**`, `src/providers/grok/**`, `src/mcp/**`, `src/doctor/**`, `schemas/**`, matching tests, the three shipped Skills, contract documentation, and this plan/spec. Excludes release publication, plugin installation/migration, dependencies, Eternal, old provider worktrees, credentials, daemon/queue/database/UI work, and unrelated repository files.

## Global Constraints

- Codex remains the sole orchestrator, shared-interface writer, integrator, and final verifier.
- External writers use separate linked worktrees and disjoint owned paths; they do not commit, merge, push, publish, deploy, or change credentials.
- Provider factories keep exactly `health/spawn/poll/send/cancel/close/list`.
- `continuable` remains false and `send` remains an explicit capability failure.
- New behavior follows strict RED-GREEN-REFACTOR and Node standard-library-only implementation.
- Existing `main`, active plugin, and old Claude/Core/Grok worktrees remain unchanged.

---

### Task 1: Freeze v2 Contract, Session Core, and Shared Interfaces

**Status:** in progress

**Depends on:** clean isolated integration worktree at the frozen base and the approved design digest.

**Produces:** task packet v1/v2 validation, aggregate diagnostics, dispatch profiles, packet/plan digest support, expanded worker-result Schema, bounded result/handoff helpers, revision event core, and frozen observer interface.

**Files:**
- Create: `src/contract/constants.mjs`
- Create: `src/contract/result.mjs`
- Create: `src/contract/handoff.mjs`
- Create: `src/shared/session-core.mjs`
- Modify: `src/contract/index.mjs`
- Modify: `schemas/task-packet.schema.json`
- Modify: `schemas/worker-result.schema.json`
- Test: `tests/core/contract-v2.test.mjs`
- Test: `tests/core/session-core.test.mjs`
- Test: `tests/unit/public-contract.test.mjs`

**Interfaces:**
- Consumes: the existing v1 packet, provider adapter seven-method contract, and `ContractError` class.
- Produces: `REQUIRED_FORBIDDEN_ACTIONS`, `DISPATCH_PROFILES`, `inspectTaskPacket`, `inspectPlan`, `validateTaskPacket`, `computePacketDigest`, `boundWorkerResult`, `createHandoff`, `validateHandoff`, and `createSessionCore`.

- [ ] **Deliver and verify the shared contract before provider work begins**

  1. Add failing tests for aggregate JSON Pointer diagnostics, v1 compatibility, v2 profile/continuation rules, schema/runtime forbidden-action parity, bounded result summaries, handoff identity, revision changes, incremental events, reset-required overflow, timeout, terminal wakeup, and release cleanup.
  2. Run `node --test tests/core/contract-v2.test.mjs tests/core/session-core.test.mjs tests/unit/public-contract.test.mjs` and confirm failures are caused by the missing v2 exports and fields.
  3. Implement the minimal shared modules and schema changes without modifying provider implementation paths.
  4. Run the same command and `npm run test:unit`; confirm zero failures.

**Commit boundary:** Logical core-contract boundary only. Do not commit under the current authorization; preserve the verified diff for integration.

**Completion evidence:** not run

**Execution updates:** none

### Task 2: Implement Worktree Baseline Delta Observer

**Status:** pending

**Depends on:** Task 1 frozen observer interface and digest/result contracts.

**Produces:** fast two-level Git-visible baseline/final comparison with owned-path content hashing and outside-owned stat attribution.

**Files:**
- Create: `src/shared/worktree-observer.mjs`
- Create: `tests/shared/worktree-observer.test.mjs`

**Interfaces:**
- Consumes: `createWorktreeObserver({worktree, ownedPaths, exec, limits})` signature frozen by Task 1.
- Produces: `captureBaseline()` and `captureFinal(baseline)` records with changed path dispositions and observation metrics.

- [ ] **Deliver and verify precise worktree attribution**

  1. Add failing tests for unchanged pre-dirty paths, same-size/same-mtime owned edits, outside-owned edits, add/delete/rename/symlink behavior, status limits, and Git failures.
  2. Run `node --test tests/shared/worktree-observer.test.mjs` and confirm expected missing-module failure.
  3. Implement the observer using `git status --porcelain=v1 -z -uall`, `lstat`, and owned-path SHA-256 only.
  4. Run the focused test and observer conformance checks from Task 1.

**Commit boundary:** Grok A1 worktree diff only; no worker commit.

**Completion evidence:** not run

**Execution updates:** none

### Task 3: Integrate Claude Adapter with v2 Runtime

**Status:** pending

**Depends on:** Task 1 frozen Schema, session core, result, handoff, and observer interfaces. Task 2 implementation may proceed concurrently because tests use an injected observer seam.

**Produces:** Claude packet prevalidation, revisioned incremental polling, bounded response events, explicit provider/intake state, observer-backed worker results, evidence, timing, and handoff.

**Files:**
- Modify: `src/providers/claude/index.mjs`
- Modify: `src/providers/claude/session.mjs`
- Modify only as required: other `src/providers/claude/**`
- Modify/Test: `tests/claude/**`

**Interfaces:**
- Consumes: Task 1 shared exports and injected observer factory.
- Produces: unchanged seven-method Claude provider surface with v2 snapshot and poll behavior.

- [ ] **Deliver and verify Claude lifecycle behavior**

  1. Add failing tests showing invalid packets launch no process; response/state changes increment revision; incremental wait returns changed/not-modified/reset; worker results contain provider/worktree evidence; intake rejection preserves provider completion; close has no waiter leak.
  2. Run `node --test tests/claude` and confirm the new assertions fail for the expected missing behavior.
  3. Implement the minimal adapter integration while preserving existing invocation, permission, authentication, and send-failure contracts.
  4. Run `node --test tests/claude` and confirm zero failures.

**Commit boundary:** Claude provider lane diff only; no worker commit.

**Completion evidence:** not run

**Execution updates:** none

### Task 4: Integrate Grok Adapter with v2 Runtime

**Status:** pending

**Depends on:** Task 1 and the verified Task 2 observer implementation.

**Produces:** Grok packet prevalidation, revisioned incremental polling, precise baseline delta, explicit intake state, bounded evidence/result, timing, handoff, and cancel-path observation.

**Files:**
- Modify: `src/providers/grok/index.mjs`
- Modify/Test: `tests/grok/**`

**Interfaces:**
- Consumes: Task 1 shared exports and Task 2 `createWorktreeObserver`.
- Produces: unchanged seven-method Grok provider surface with v2 snapshot and poll behavior.

- [ ] **Deliver and verify Grok lifecycle behavior**

  1. Add failing tests equivalent to the Claude v2 contract plus pre-dirty attribution, outside-owned rejection, ACP permission events, and cancel observation.
  2. Run `node --test tests/grok` and confirm expected behavioral failures.
  3. Replace full-status attribution with observer delta and integrate session/result primitives.
  4. Run `node --test tests/grok` and confirm zero failures.

**Commit boundary:** Grok provider lane diff only; no worker commit.

**Completion evidence:** not run

**Execution updates:** none

### Task 5: Expose v2 MCP Contract and Efficiency Workflow

**Status:** pending

**Depends on:** Tasks 1–4 integrated into the collaboration-runtime worktree.

**Produces:** packet/plan validation tool, real packet input Schema, health contract capabilities, bounded MCP JSON, poll argument forwarding, unified list shape, and updated Fast/Standard/Rigorous Skills/docs.

**Files:**
- Modify: `src/mcp/server.mjs`
- Modify only if needed: `src/doctor/index.mjs`
- Modify: `tests/core/mcp-server.test.mjs`
- Modify: `tests/core/doctor.test.mjs`
- Modify: `tests/core/skills.test.mjs`
- Modify: `skills/orchestrating-multi-agent-development/SKILL.md`
- Modify: `skills/delegate-external-workers/SKILL.md`
- Modify if needed: `skills/grok-consult/SKILL.md`
- Modify: `docs/contracts/provider-adapter.md`

**Interfaces:**
- Consumes: Task 1 public contract and both provider v2 implementations.
- Produces: `agent_team_validate_packet`, expanded `agent_team_health.contract`, bounded MCP result serialization, and updated orchestration guidance.

- [ ] **Deliver and verify the public plugin surface**

  1. Add failing MCP tests for single/batch validation without provider launch, schema embedding, capability health, poll forwarding, and valid bounded JSON.
  2. Run `node --test tests/core/mcp-server.test.mjs tests/core/doctor.test.mjs tests/core/skills.test.mjs` and confirm expected failures.
  3. Implement the MCP/core documentation changes without adding dispatch state or background services.
  4. Run the focused tests and `npm run test:integration`.

**Commit boundary:** Integrated public-surface boundary only; do not commit or publish.

**Completion evidence:** not run

**Execution updates:** none

### Task 6: Cross-Review, Full Verification, and Handoff

**Status:** pending

**Depends on:** Tasks 1–5 green in the integrated tree.

**Produces:** independently reviewed provider/shared boundaries, resolved Critical/Important findings, full local verification, and a branch/worktree handoff bound to the exact tree.

**Files:**
- Modify only files with evidence-backed defects found during review.
- Update: this plan's status and completion evidence.

**Interfaces:**
- Consumes: exact integrated diff, design digest, focused test evidence, and worker results.
- Produces: verified v0.2 source tree and remaining-limit report.

- [ ] **Review and verify the exact integrated tree**

  1. Give Grok a bounded read-only challenge of session-core/Claude/MCP event and result behavior.
  2. Give Claude Code a bounded read-only review of observer/Grok attribution, rename, symlink, and limit behavior.
  3. Reproduce every Critical/Important finding against source or tests; add a failing regression before fixing observable behavior.
  4. Run `npm test`, `npm run test:unit`, `npm run test:integration`, `npm run validate:plugin`, and `npm run doctor -- --json`.
  5. Run real read-only Claude/Grok revision-wait canaries and a temporary linked-worktree three-state observer exercise; record exact results without installing or activating the changed plugin.

**Commit boundary:** Final verified local branch boundary. Commit/push/release/install remain separately unperformed.

**Completion evidence:** not run

**Execution updates:** none
