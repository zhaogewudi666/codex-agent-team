# Dynamic Capability Routing v0.2.1 Implementation Plan

> **For agentic workers:** Follow the risk-specific execution route recorded in the Risk Level field below. R2 defaults to direct execution with one final review for material logic. R3 defaults to superpowers:subagent-driven-development when subagents are available; otherwise use superpowers:executing-plans with the complete R3 gates. Task checkboxes are a tracking view, never completion evidence.

**Goal:** Deliver capability-driven route evidence, explicit profile limits, bounded Grok output events, accurate poll telemetry, and evidence-based orchestration guidance without adding an automatic scheduler.

**Architecture:** Codex continues to choose routes in the orchestration Skill. The runtime exposes objective provider capabilities and health evidence, validates profile limits, and executes only explicit provider-prefixed packets. Grok batches ACP output before the unchanged session event ring; both providers report data-bearing poll bytes.

**Tech Stack:** Node.js 20+ ESM, Node standard library, MCP JSON-RPC, Claude Code stream-json, Grok ACP stdio, Node test runner.

**Risk Level:** R3 — changes affect concurrency/profile contracts, provider streaming lifecycle, polling semantics, installed-plugin behavior, and behavior-shaping Skills.

**Source requirements:** `docs/superpowers/specs/2026-08-03-dynamic-capability-routing-v0.2.1-design.md` — content digest `1213abcbbd9efff40642a44dfb9f8410d80fcb3b164aa9f3261862fbb38eabd2`; base commit `b68048700dd050486d2df38f84ed22a379c2ac4f`.

**Owned scope:** `src/contract/**`, provider health/poll/session adapters under `src/providers/**`, `src/mcp/server.mjs`, public schemas only if required for additive health input, `skills/orchestrating-multi-agent-development/SKILL.md`, the provider contract/design/plan documents, version metadata, and directly covering tests. Excludes automatic provider selection, persistent state, packet provider-enum expansion, scheduler/daemon/database/UI, publication, push, merge, and live-plugin activation.

## Global Constraints

- Codex remains the sole orchestrator, integrator, and final verifier.
- Roles are chosen per task node from current capability, health, evidence, TTVR, and ownership; no permanent provider/model ranking.
- The plugin never automatically selects or silently substitutes a provider/model.
- Codex-native subagents remain policy-level candidates and never masquerade as external providers.
- Task packet v1/v2 and worker result v2 stay backward compatible; external provider enums remain `claude-code` and `grok-build`.
- No scheduler, daemon, queue, task database, persistent model ranking, UI, new dependency, secret, or machine-specific path.
- Grok output batches flush at 4 KiB or 25 ms and before every terminal/release boundary.
- Normal cursor polls omit accumulated response; reset/cursor-less snapshots preserve bounded response and digest behavior.
- Fast/Standard/Rigorous caps are respectively lanes `1/1/2`, replacements `0/1/2`, worker allowed `false/true/true`.
- Strict RED-GREEN-REFACTOR for observable behavior and full exact-tree verification before handoff.

---

### Task 1: Route Evidence and Profile Contract

**Status:** verified

**Depends on:** v0.2 baseline `npm test` 170/170 and plugin validation passing at base commit.

**Produces:** additive routing policy metadata, provider capability/health evidence, explicit native health opt-in, enforced plan lane caps, and backward-compatible external packet identity.

**Files:**
- Modify: `src/contract/constants.mjs`
- Modify: `src/contract/index.mjs`
- Modify: `src/providers/claude/index.mjs`
- Modify: `src/providers/grok/index.mjs`
- Modify: `src/mcp/server.mjs`
- Modify: `docs/contracts/provider-adapter.md`
- Test: `tests/core/contract-v2.test.mjs`
- Test: `tests/core/mcp-server.test.mjs`
- Test: `tests/claude/health.test.mjs`
- Test: `tests/grok/provider.test.mjs`
- Test: `tests/unit/public-contract.test.mjs`

**Interfaces:**
- Consumes: existing `DISPATCH_PROFILES`, `CONTRACT_CAPABILITIES`, provider `health(options)`, `inspectPlan(packets)`, and MCP `agent_team_health`.
- Produces: profile fields `max_external_lanes` and `max_replacements`; `CONTRACT_CAPABILITIES.routing`; provider health fields `candidate_kind`, `capabilities`, and `health_evidence`; MCP health input `{native?: boolean}`.

- [x] **Deliver and verify route evidence and hard profile caps**

  1. Add failing tests proving exact profile caps, plan rejection above the effective lane cap, unchanged provider enums/v1-v2 validity, provider operation declarations, cheap default health, and exact `native:true` forwarding.
  2. Run `node --test tests/core/contract-v2.test.mjs tests/core/mcp-server.test.mjs tests/claude/health.test.mjs tests/grok/provider.test.mjs tests/unit/public-contract.test.mjs` and confirm failures are caused by missing fields/forwarding/cap enforcement.
  3. Implement only the additive evidence/caps. Do not add a selector, fallback provider, new packet version, or `codex-native` external provider.
  4. Run the same focused command and confirm it passes, then run `node --test tests/core/contract.test.mjs tests/claude/factory-contract.test.mjs` for compatibility.

**Commit boundary:** Commit the coherent contract change as `feat: expose dynamic route evidence` after focused verification.

**Completion evidence:** commit `60f287be9a189799e607f27b67d7091f57e5a0f7`; controller-observed focused tests 62/62 and compatibility tests 13/13; `git diff --check` passed; independent review approved with no Critical, Important, or Minor findings. Brief/report/review digests: `16ebd1c843c7b23b8d6cab210c09a804361ecfaac22e4836d90c0ae086ffd62e`, `74d05e94eb75ebe577868855eef30bfcba3eec97dec99dcf2ae8ac008d4ef5a6`, `31cbce02e27aaccf68b3e7be625a4debea314a7f0539c4cbf718a9e04c98509c`.

**Execution updates:** none

### Task 2: Bounded Output Events and Poll Telemetry

**Status:** verified

**Depends on:** Task 1 verified; session ring semantics frozen.

**Produces:** Grok ACP output batches with byte ranges and text, terminal-safe flush behavior, genuinely incremental cursor polls, and accurate Claude/Grok poll byte accounting.

**Files:**
- Modify: `src/providers/grok/index.mjs`
- Modify: `src/providers/claude/session.mjs`
- Modify only if a generic helper is justified by both providers: `src/shared/session-core.mjs`
- Test: `tests/grok/provider.test.mjs`
- Test: `tests/claude/runtime-v2.test.mjs`
- Test: `tests/core/session-core.test.mjs`

**Interfaces:**
- Consumes: `createSessionCore.bump/eventsSince/waitForChange/recordPollResult`, provider snapshot bounding, Grok `agent_message_chunk` updates.
- Produces: Grok `output` event payload `{from_byte, to_byte, text}`; cursor-poll response inclusion rules; cumulative `overhead.bytes_returned` using response/event payload bytes.

- [x] **Deliver and verify output coalescing and telemetry**

  1. Add failing tests that stream 17,970 bytes through thousands of tiny Grok chunks and assert fewer than 256 continuous output events, no false reset, no accumulated response on a normal cursor poll, terminal flush, preserved full/reset summary, and non-zero stable byte telemetry for both providers.
  2. Run `node --test tests/grok/provider.test.mjs tests/claude/runtime-v2.test.mjs tests/core/session-core.test.mjs` and confirm the expected event-count/response/telemetry failures.
  3. Implement a provider-local Grok batch: 4 KiB threshold, 25 ms timer, sanitized text, byte offsets, synchronous terminal/cancel/close flush, timer cleanup. Keep the core ring algorithm unchanged.
  4. Add shared provider poll-byte measurement only where both providers need identical semantics; do not count not-modified twice or make JSON size self-referential.
  5. Run the focused command and confirm it passes. Re-run provider lifecycle and MCP result-bounding tests.

**Commit boundary:** Commit the coherent streaming/telemetry change as `fix: coalesce provider output events` after focused verification.

**Completion evidence:** Commits `919ae6af65a5e0a8964d1806cbc13e3e1f295de0` through `5488e5aa787526d789ec17ea471aa3c1e38ee4ed` implement batching, incremental polling, byte telemetry, terminal/release guards, streaming redaction, bounded carry, deadline flush, and safe ordinary-tail recovery. Controller and independent-review reruns passed the final Task 2 focused matrix 54/54 and the complete Grok suite 40/40. Independent review closed every Critical/Important finding and reported no remaining issue in the bound Task 2 paths. Final report SHA-256: `ff0f0bc52615cd525c0571599875d0894d688b32b1b3122ceea8890f81003beb`.

**Execution updates:** Independent review expanded the original tests with cross-chunk and cross-flush redaction, late terminal/release updates, bounded ambiguous carry, 25 ms carry deadlines, and alphanumeric safe-tail recovery. Each demonstrated failure was fixed at the adapter boundary without changing the shared event-ring algorithm.

### Task 3: Dynamic Routing Skill, Release Identity, and Integration

**Status:** verified

**Depends on:** Tasks 1 and 2 verified and independently reviewed.

**Produces:** evidence-based per-node routing behavior, visible same-scope substitution/cooldown policy, v0.2.1 metadata, updated public contract documentation, and an exact verified branch.

**Files:**
- Modify: `skills/orchestrating-multi-agent-development/SKILL.md`
- Modify: `tests/core/skills.test.mjs`
- Modify: `scripts/validate-plugin.mjs`
- Test: `tests/core/cli.test.mjs`
- Modify: `docs/contracts/provider-adapter.md`
- Modify: `package.json`
- Modify: `.codex-plugin/plugin.json`
- Modify: version-bound integration/unit tests when they assert the release version
- Update: this plan's completion evidence

**Interfaces:**
- Consumes: provider `capabilities`/`health_evidence`, profile lane/replacement caps, route decision record defined by the approved design, current Codex-native agent availability.
- Produces: Skill workflow that builds candidates, applies hard gates, records a route decision, uses session-local class-specific cooldown, performs visible same-scope replacement, and keeps final acceptance in Codex.

- [x] **Deliver and verify dynamic routing behavior and exact release identity**

  1. Preserve the current Skill baseline controls: small tasks stay direct; overlapping writers never run concurrently; no second scheduler; no silent fallback.
  2. Add failing static/behavior checks for capability/health/evidence gates, policy-only native candidates, route decision records, lease disposition, Fast/Standard/Rigorous lane/replacement caps, class-local cooldown, and visible same-scope replacement.
  3. Run current and candidate behavior scenarios with at least five fresh valid samples plus controls; record the exact current/candidate Skill digests and results in the SDD report.
  4. Make the smallest Skill rewrite that removes fixed provider-role wording while preserving control behavior and useful autonomy.
  5. Add a failing publishable-scan regression showing ignored `.superpowers` recovery state is excluded while the same machine path in package content is still rejected; then minimally exclude `.superpowers` from the publishable walk.
  6. Bump package/plugin metadata to `0.2.1` and update version-bound tests. Do not install, publish, push, merge, or activate the branch.
  7. Run `npm test`, `npm run test:unit`, `npm run test:integration`, `npm run validate:plugin`, `git diff --check`, exact-tree identity checks, and an independent whole-change review. Resolve all Critical/Important findings and rerun affected/full verification.

**Commit boundary:** Commit the integrated verified change as `feat: add dynamic capability routing` only after the whole-change review is clean.

**Completion evidence:** Worker-observed RED was 21/29 passing with eight expected failures across routing policy, ignored-local-state ownership, and `0.2.1` release identity. Focused GREEN was 29/29, and seven fresh behavior samples (five evidence-routing cases plus two controls) all preserved the required direct/overlap controls and selected or vetoed routes from current evidence. Current Skill SHA-256 is `9ee5830625e4b1f50e33c30a7a7ee999634690f0fadbaa3aacbeabbc3c196aa0`. Independent whole-change review found four Important issues: tracked `.superpowers` scan bypass, ambiguous-output deadline starvation, deadline tail over-redaction, and unreachable declared Claude operations. Commits through `c24f6050a22a57fcf1582fe3105f75c507272e27` closed all four with RED/GREEN regressions. The controller exact-tree matrix then passed `npm test` (190/190), `npm run test:unit` (3/3), `npm run test:integration` (12/12), `npm run validate:plugin` (all nine checks), and `git diff --check`; independent review reported no remaining Critical or Important issue. No authenticated native canary, installation, activation, merge, push, publication, or tag was performed.

**Execution updates:** Added `scripts/validate-plugin.mjs` and `tests/core/cli.test.mjs` after the required SDD ledger reproduced a publishable-scan false positive. The final boundary skips only specific `.superpowers` files that Git confirms are ignored in the exact worktree root; tracked, force-added, non-Git, and nested archive content remains scanned. Replaced fixed provider-role guidance with the approved per-node decision order, audit record, exact profile caps, class-local cooldown, and visible same-scope replacement controls. Exposed Claude `ask`, `review`, and `challenge` tools so every declared health capability has a provider-prefixed MCP materialization path. Bound package and plugin metadata plus release assertions to `0.2.1`; unrelated fixture versions remain unchanged.
