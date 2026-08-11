# Agent Team v0.5 Native Collaboration Runtime Implementation Plan

> **For agentic workers:** Follow the risk-specific execution route recorded below. This is an R3 contract, lifecycle, routing, and updater change. Execute it task by task with strict red-green-refactor, isolated writers for provider-specific work, explicit integration checkpoints, and independent review before the provider-neutral collaboration benchmark. Task checkboxes are tracking aids, never completion evidence.

**Goal:** Turn Codex Agent Team from a collection of safe one-shot external calls into a Codex-led, genuinely collaborative development team. One user task should cause Codex to classify and decompose the work, select the newest currently verified task-suitable model for every quota-eligible selectable Codex/Claude/Grok worker lane, assign independent full-capability lanes, run same-session follow-up and cross-review, integrate accepted work, dynamically remove low/exhausted providers and re-admit them after recovery, and keep provider runtimes/model catalogs current without hard-coded permanent roles. The already-running root Codex model remains host-owned.

**Architecture:** Keep Codex as the only orchestrator, integrator, and final verifier. Keep the existing seven-method provider adapter and provider-prefixed MCP surface. Complete the deliberately unfinished continuation seam by separating turn completion from session completion, adding a shared packet-derived turn policy, implementing real same-session `send` for Claude stream-json and Grok ACP, and introducing a bounded `collaborative` profile. Add two internal deep modules: `RoutingEngine`, which hides live model discovery, quota availability, evidence, and ranking behind one route-resolution interface, and `UpdateCoordinator`, which detects provider releases, updates only between sessions, validates compatibility, atomically activates compatible versions, and automatically rolls back failures. Add a workflow-level workspace/derived-state policy: linked worktrees isolate concurrent source writers, while compatible build caches and a bounded number of stable verification slots are reused instead of creating a cold build directory per Agent, turn, or command. This policy lives in the orchestrating Skills, route record, repository-command behavior, and benchmark evidence; it does not add another runtime module. Do not add TeamRun, AgentRuntime, a scheduler, a task graph, a task database, a queue, a build-cache daemon, or a UI in v0.5.

**Tech Stack:** Node.js 20+, Node ESM, Node standard library, JSON Schema, MCP stdio, Claude Code stream-json, Grok Build ACP, Codex host capability metadata, provider-native usage/reset signals, official CLI update channels, native CLI/model canaries, Git worktrees, Node test runner.

**Risk Level:** R3 — this work changes public packet/result semantics, provider process lifecycles, concurrency, writer-lease duration, dynamic model/quota selection, provider executable activation/rollback, Skills that affect routing behavior, and native release canaries.

**Source requirements:** corrected user decisions in this thread: no named application-project dependency, no permanently pinned routing model, newest task-suitable verified model selected at dispatch, automatic compatible CLI updates, and dynamic quota removal/re-entry; base commit `0ab54a996a39a172650be0f57587e7d96e4de9e1`; package version `0.4.0`; current local evidence after the explicitly authorized manual update on 2026-08-11: Codex CLI `0.147.0`, Claude Code `2.1.227`, and Grok Build `1.0.0`, with authenticated Claude/Grok read-only canaries passed; official provider update/model/quota references in `3.5`–`3.7`.

**Owned scope:** `src/`, `schemas/`, `scripts/`, `tests/`, plugin Skills, bilingual documentation, model/update registries, doctor/native-canary behavior, and later release metadata. No application repository is a prerequisite or named product dependency; benchmark repositories are disposable fixtures or separately authorized real projects.

## 1. Decision summary

### 1.1 What v0.5 will build

v0.5 delivers nine concrete capabilities:

1. A project can be put into a standing Team development mode, so Codex does not require the user to repeat “use multiple agents” for every ordinary local-development node.
2. Claude Code and Grok can receive multiple ordered turns in the same provider session through the already-public `send(request)` method.
3. A new `collaborative` profile gives real discussions enough turn and subagent budget while retaining an immutable session deadline.
4. Model routing is live and task-value-aware: no Claude, Grok, or Codex model is a permanent role/default in plugin policy. Each node resolves from the current entitled, compatible, verified catalog and freezes the selected exact identity only for that session.
5. Material tasks get an explicit collaboration topology by default: independent design/review lanes, bounded implementation ownership, cross-review, and Codex integration. Tiny tasks may stay direct.
6. Quota routing is dynamic: provider-native evidence moves a provider between `available`, `low`, `exhausted`, `cooldown`, and `probing`; low/exhausted providers leave automatic routing, while reset/recovery evidence automatically re-admits them when sufficient headroom returns.
7. Provider runtime updates are checked on invocation through a bounded cache. Compatible Claude Code and Grok Build releases update automatically between sessions, pass adapter/native gates, activate atomically, and roll back automatically on failure.
8. A provider-neutral 9–12 matched-pair benchmark plus separately authorized real-project dogfooding decides whether the change improves accepted output, TTVR, rework, and subscription utilization enough to release.
9. Source isolation and derived build state are planned separately: read-only lanes do not receive duplicate worktrees, concurrent writers use only the minimum linked worktrees needed for disjoint ownership, heavy verification is bounded, compatible caches are reused, and benchmark/release evidence records disk amplification and cold-build count.

### 1.2 What v0.5 will not build

The following are explicitly excluded from v0.5:

- Herdr, Orca, or any other terminal workbench dependency.
- Hermes A2A integration before the provider-neutral collaboration benchmark passes.
- A TeamRun facade, unified AgentRuntime facade, scheduler, DAG engine, queue, database, daemon, cron loop, or new UI.
- A build graph, artifact database, background cache collector, mandatory `sccache`/remote-cache dependency, or automatic destructive cleanup.
- Hidden agent-to-agent channels. Codex selects which bounded result revision is sent to another agent.
- Automatic provider or model fallback.
- Automatic retry or automatic replacement.
- Mid-session provider, model, operation, repository, worktree, ownership, grant, MCP, or deadline changes.
- More than one active turn in a provider session.
- Per-turn worktree acceptance or integration.
- Persistent live-session recovery across an MCP process restart.
- Continuation for `x-search`.
- Publication, push, deployment, credential changes, or production operations.

“No automatic fallback” means no invisible substitution inside a frozen
session. Before session creation, Codex may visibly select the next eligible
verified candidate and record the rejected candidate/reason. After spawn, the
exact provider/model binding never changes.

### 1.3 Why this is the selected architecture

The repository already has the difficult structural prerequisites:

- Claude has an open stream-json stdin and a real `sendUserMessage(text)` method.
- Grok retains a native ACP `sessionId` and a persistent JSON-RPC transport.
- Both adapters already expose `send(request)` in the frozen seven-method interface.
- `createSessionCore` already supplies monotonic revisions, bounded events, cursor reset, and long-polling.
- The packet validator has a dedicated `continuation_send_unsupported` seam.
- The final observation/intake barrier is already idempotent and provider-specific.

The current failure is therefore lifecycle semantics, not absence of a workbench. v0.4 treats the first provider turn result as the end of the entire session, then kills or closes the native transport. v0.5 makes a turn result a turn boundary and delays session finalization until explicit close, cancel, failure, timeout, or turn exhaustion.

### 1.4 Rejected interface alternatives

#### Alternative A: `AgentSessionRuntime.open/act`

This two-entry-point design is deep and internally coherent, but it would replace a public adapter that already contains the required `send` seam. Its handle registry, command union, compatibility facade, and adapter migration would expand the change from “complete continuation” into “replace the runtime”.

**Decision:** Do not implement in v0.5. Reconsider only if provider-neutral benchmark evidence shows provider lifecycle behavior cannot remain consistent behind the existing seven methods.

#### Alternative B: six-tool `TeamRun`

The proposed `agent_team_project/start/send/watch/result/stop` surface would reduce packet boilerplate and aggregate cursors. It would also introduce project authorization persistence, run/lane state, batch send, result fan-in, and a second orchestration abstraction before the core provider sessions can actually continue.

**Decision:** Do not implement in v0.5. Reconsider only if benchmark evidence shows coordination overhead exceeds 30% of end-to-end TTVR or packet/cursor mistakes cause at least three accepted-task failures.

#### Alternative C: provider-neutral eight-method AgentRuntime

The maximum-flexibility design would normalize health, validation, start, send, observe, result, cancel, and close for present and future providers. It would produce the largest contract and migration surface and is not necessary to prove the product hypothesis.

**Decision:** Reject for v0.5. Future Hermes work must first adapt to the proven provider contract instead of forcing a speculative abstraction into Claude and Grok now.

### 1.5 Product hypothesis

The plugin is successful only if it increases accepted useful work, not raw calls or raw token consumption.

The v0.5 hypothesis is:

> Project-level Team mode, live task/model routing, real same-session turns, and compatible automatic updates will reduce repeated context rebuilding and manual re-prompting, let Claude and Grok contribute materially instead of remaining mostly idle subscriptions, and improve median time-to-verified-result without increasing accepted-task token cost by more than 15%.

Raw provider invocation share is a diagnostic metric, not a goal by itself. A 50/25/25 quota split is not required. The desired state is that external providers receive tasks when their expected accepted-value exceeds coordination cost, and their accepted contribution is visible in the final artifact.

The token-cost clause is verified only with official measured usage. Byte-based
proxies can reject an obviously inefficient treatment and support a provisional
decision, but they cannot prove actual token efficiency.

### 1.6 User-visible success contract

The completed v0.5 interaction is one user request, not a sequence of manual
provider instructions:

1. the user gives Codex one development objective;
2. Codex classifies and decomposes it into bounded nodes;
3. model discovery, quota refresh, and compatible update checks run in parallel with planning;
4. the router selects the newest verified task-suitable quota-eligible candidate for every
   selectable worker lane and records the exact provider/model identity;
5. Codex launches the required independent design, implementation, challenge,
   and review lanes without asking the user to address each provider manually;
6. Claude, Grok, and selectable native Codex workers receive complete scoped
   tasks, use their native capabilities, and continue in the same session when
   discussion or correction is useful;
7. Codex mediates cross-review, rejects weak or conflicting output, integrates
   only accepted contributions, reruns verification, and returns one result.

For an L2/L3 material task, any workflow that still requires the user to copy a
plan into Claude Code, tell Grok to review it, or manually decide the next
provider does not satisfy this contract. Raw multi-agent activity also does not
satisfy it: the treatment must pass the accepted-output, TTVR, cost, and defect
gates in section 10.

This contract does not promise that every task will use every subscription or
that multiple agents always beat direct Codex. Tiny tasks stay direct when
coordination costs more than the work. Material tasks use independent external
contribution by default, and direct-only execution is an evidenced exception.
The target is higher accepted value and better utilization, not equal quota
consumption.

Runtime update transparency has one explicit boundary. Claude Code and Grok
Build may update automatically between sessions. A Codex CLI launched through
the Team bootstrap may update before launch. A running Codex Desktop process
cannot replace itself through its MCP plugin, so v0.5 detects that case and
reports `host_restart_required`; the Desktop app updater/restart completes the
activation.

---

## 2. Verified v0.4 baseline

### 2.1 Repository state

| Item | Verified value |
|---|---|
| Repository | current canonical `codex-agent-team` repository root |
| Base commit | `0ab54a996a39a172650be0f57587e7d96e4de9e1` |
| Package version | `0.4.0` |
| Node policy | Node.js 20+, ESM |
| Current untracked scope | `docs/research/` plus this implementation-plan file |
| Current full test baseline | 269 tests: 268 pass, 1 fail |
| Current failure | `tests/core/cli.test.mjs`, plugin validator `retired-routes` |
| Failure trigger | `docs/research/herdr-first-party-research-2026-08-10.md` |
| Source-code failure count | 0 observed in the baseline run |

The validator failure is a pre-existing workspace condition. It must be resolved as a separate explicit baseline task without deleting research evidence or weakening the validator broadly.

### 2.2 Exact continuation blockers

| Layer | Current behavior | Required v0.5 behavior |
|---|---|---|
| Packet contract | `send` rejected unconditionally | profile-gated `send` accepted |
| Health contract | shared `session_continuable:false` | static contract enum plus dynamic per-provider proof; per-session truth remains authoritative |
| Claude | first `result` completes session and kills child | first `result` produces a turn boundary and retains child |
| Grok | first `session/prompt` completes session and closes transport | prompt result produces a turn boundary and retains native session |
| Provider `send` | always throws capability error | accepts exactly at a valid turn boundary |
| Profile | max timeout 1800 s, no turn budget | collaborative turn/subagent budget |
| Claude subagents | `maxTurns:8` hard-coded | profile-derived, collaborative default 24 |
| Skills | say send always rejects | describe conditional same-session continuation |

### 2.3 Exact source seams

- `src/contract/constants.mjs`
  - `DISPATCH_PROFILES` has `fast`, `standard`, and `rigorous`.
  - `SUPPORTED_CONTINUATIONS` has `poll` and `restart-with-handoff`.
  - `CONTRACT_CAPABILITIES.session_continuable` is false.
- `src/contract/index.mjs`
  - `inspectTaskPacket` has the dedicated `continuation_send_unsupported` diagnostic.
  - `resolvePacketRuntimeLimits` already centralizes profile-derived wait and response limits.
  - `effectivePlanLaneCap` currently filters only `packet_version === 2`, so packet v3 can escape the intended plan cap.
- `src/shared/session-core.mjs`
  - owns revision, event ring, long-poll, budget activity, and reset semantics.
  - must not become a second public state machine.
- `src/providers/claude/session.mjs`
  - `sendUserMessage` writes a user stream-json message.
  - a successful result calls the session-completion path and stops the child.
  - status updates currently force `continuable=false`.
- `src/providers/claude/index.mjs`
  - `send` always rejects.
  - `close` only accepts terminal sessions.
- `src/providers/claude/invocation.mjs`
  - `buildScopedAgents` hard-codes `maxTurns:8`.
- `src/providers/grok/index.mjs`
  - retains `nativeSessionId` after `session/new`.
  - first `session/prompt` resolution sets completed and begins finalization.
  - `send` always rejects.
  - permission-allowed handling can leave public status at `waiting_permission` until terminal.
- `src/mcp/server.mjs`
  - provider-prefixed send tools already exist but describe capability failure.
- `schemas/task-packet.schema.json`
  - supports packet versions 1–3.
  - continuation enum excludes `send`.
- `schemas/worker-result.schema.json`
  - has `additionalProperties:false`.
  - has no turn object.
- `docs/contracts/provider-adapter.md` and plugin Skills
  - explicitly pin all sessions as non-continuable.

### 2.4 Existing invariants preserved

- Exact provider, model, operation, cwd, worktree, protocol, plugin build, and MCP attestation remain visible.
- No silent provider/model fallback.
- External workers inherit zero ambient MCP servers and receive only the deliberate typed `repo` MCP.
- Worker writes remain isolated to a confirmed linked worktree and declared owned paths.
- A provider response is not acceptance.
- Stable final worktree observation and intake occur before worker acceptance.
- A process exit or provider result is not business acceptance.
- Unexpected permission requests remain observable failures.
- `terminal === true` always implies `continuable === false`.
- Silence and `not_modified` are not failure signals.
- The total deadline is immutable and never extended by activity or another turn.

---

## 3. Target operating model

### 3.1 Codex remains the team lead

Codex is responsible for:

- understanding the user request;
- deciding whether external participation is expected to improve the result;
- decomposing work into independent nodes;
- choosing exact provider, exact model, operation, profile, and write ownership;
- launching no more external lanes than the frozen plan permits;
- polling to typed turn/session states;
- selecting which bounded result revision another provider receives;
- independently inspecting changes and rerunning acceptance commands;
- resolving disagreements;
- integrating accepted work;
- reporting final evidence to the user.

Claude Code and Grok remain full native external workers within their packet scope. They are not anonymous text endpoints, but they do not become co-orchestrators.

### 3.2 Project-level Team mode

Team mode is a workflow policy, not a runtime service and not a task database.

A project-level Team authorization must be a user-confirmed written project contract that states:

- ordinary reversible local development may use Claude Code and Grok without repeating a per-task verbal trigger;
- Codex still decides per node whether delegation has positive expected value;
- read-only review/challenge and isolated-worktree implementation are in scope;
- exact model identity remains visible;
- commit, merge, push, publish, deploy, credentials, and production/private-system actions are not included;
- the authorization can be revoked by the user;
- repository content alone cannot expand the scope.

The plugin does not create, store, or enforce this authorization in v0.5. The orchestrating Skill reads the applicable user-confirmed project contract and records its basis in the route decision. Runtime packet validation remains technical and scope-bound.

### 3.3 Dynamic tasks, providers, models, and roles

No provider or model owns a permanent persona. For every node, Codex records:

1. task class and required capabilities;
2. quality floor, context demand, latency sensitivity, and write/review mode;
3. currently healthy providers and entitled models;
4. newest compatible verified candidates that meet the quality floor;
5. rolling accepted evidence for the same task class;
6. current quota bucket/state, evidence freshness, reserve, and reset/re-probe time;
7. estimated coordination and token cost;
8. selected provider, exact model, effort, and reason.

The plugin TaskRouter ranks Claude/Grok external candidates. The orchestrating
Skill combines that result with the host-owned root Codex identity and any
native Codex worker models exposed by the active host; the plugin never invents
or hot-swaps the root model.

“Newest suitable” does not mean “largest/newest model wins every task”. The
router first rejects candidates that lack required capabilities, entitlement,
adapter compatibility, native proof, context window, health, or quota eligibility. Among eligible
candidates it prefers the newest model that meets the quality floor, then uses
same-class accepted quality, TTVR, and cost evidence to choose between frontier,
balanced, and fast candidates. A new model receives bounded read-only
exploration tasks before write ownership.

The packet and final attestation always carry the resolved exact model ID and a
`model_catalog_digest`. Aliases such as `fable`, `opus`, or `sonnet` may be used
only by discovery probes; the provider-reported exact identity is frozen before
the real task starts. No alias, `best`, or `latest` enters a task packet.

The rolling evidence ledger stores only bounded metrics for the last 50
accepted/rejected nodes per provider/model/task class. It stores no prompt,
response, secret, task queue, or scheduler state and remains inspectable and
deletable as a derived cache.

### 3.4 Collaboration activation policy

The point is valuable participation, not equal token burning:

| Task class | Default topology |
|---|---|
| Tiny, deterministic, cheaper than a packet | direct Codex; record why Team mode was not activated |
| Material bounded task | one primary solution/implementation lane plus one independent different-provider/model review lane |
| Ambiguous architecture or root cause | two blind design/diagnosis lanes, cross-review in their native sessions, Codex adjudication |
| Multi-seam implementation | parallel disjoint writers where ownership is provable, then a different-provider review |
| Release-level or high-consequence local logic | at least two independent providers/models plus Codex final verification |

For every L2/L3 material task, direct-only execution is an exception requiring
a visible reason such as provider health, quota, lack of isolation, or packet
cost exceeding task value. When Claude and Grok are both healthy and eligible,
an L3 task uses both at least once. To prevent starvation without sacrificing
quality, a healthy eligible provider/model not selected for ten consecutive
material tasks receives the next suitable bounded read-only exploration lane;
it does not automatically receive write ownership. `low`, `exhausted`, and
`cooldown` remove that provider from the automatic eligible count until
recovery succeeds; `low` retains only the explicit-override path.

### 3.5 Live model discovery and exact freeze

`ModelCatalog.refresh()` runs once for every top-level Team invocation, in
parallel with task classification/decomposition. Nodes inside that task reuse
the bound catalog instead of repeating network discovery. Every provider spawn
still checks local CLI identity and the bound verified catalog digest cheaply.

- The root Codex model is selected/owned by the active Codex host and cannot be
  hot-swapped by an MCP plugin. The Skill records the exact host model and, when
  the native collaboration API exposes selectable models, may dynamically pick
  models for Codex worker/subagent lanes. It must not hard-code a Codex model or
  infer the running root identity from a separate `codex` binary.
- Claude discovery uses current Claude Code-supported family aliases only as
  probes, records the exact model returned by native initialization, and may
  enrich capability metadata from Anthropic's official Models API/docs without
  reading or copying Claude Code credentials.
- Grok discovery uses the current `grok models` surface and ACP/native
  attestation. The current machine exposes only `grok-4.5`, but that fact is
  evidence, not a permanent rule.
- Every new candidate must pass a read-only identity/capability canary on the
  exact installed provider version before becoming `verified`.
- Catalog entries are `candidate`, `verified`, `degraded`, `deprecated`, or
  `unavailable`; only `verified` entries may own normal task lanes.

Official evidence: Anthropic documents that Claude Code accepts latest-family
aliases while provider-reported exact IDs remain versioned, and exposes a
Models API; Grok Build exposes `grok models` plus `--model`; Codex exposes host
model selection and `--model`. See:

- `https://docs.anthropic.com/en/docs/claude-code/cli-usage`
- `https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions`
- `https://platform.claude.com/docs/en/api/typescript/models`
- `https://docs.x.ai/build/cli/reference`
- `https://help.openai.com/en/articles/11096431`

### 3.6 Compatible automatic runtime updates

On every top-level Team invocation, `UpdateCoordinator.check()` compares each
installed executable identity with the provider's official stable channel in
parallel with planning. Checks are deduplicated within that task and have a
bounded timeout; a check failure is visible and uses only the last proven
active identity. It never updates while a provider session exists.

For Claude Code and Grok Build, an available stable release executes this
automatic transaction:

1. capture installed version, resolved executable path/hash, install method,
   help/capability digest, model-catalog digest, and exact rollback argv;
2. acquire a provider update lease and prove zero active sessions;
3. install the exact discovered stable version using the provider-supported
   updater (`claude update`/exact install or `grok update --version <V>`);
4. re-probe executable path/version/help and reject path-shadowing;
5. run focused adapter/contract tests and provider-native readonly two-turn
   canaries for the models that may be routed;
6. refresh the live model catalog;
7. atomically mark the new executable identity active in a user cache;
8. on any failure, reinstall the exact previous version, rerun rollback health,
   mark the candidate `adapter_update_required`, and continue only with the
   proven previous version.

This is automatic compatibility validation, not blind floating update. A
breaking release cannot silently self-modify the installed plugin. After
rollback, Codex may create an isolated adapter-repair development task, but its
source change still follows normal tests/review/release.

Within Agent Team, `UpdateCoordinator` is the only update activator and every
plugin-owned provider/quota probe shares its process lease. A one-time,
separately authorized host migration must disable provider-native/background
auto-activation for the shared Claude/Grok executable before full automatic
activation is enabled; existing global/provider-update checkers then remain
read-only status callers. Until that migration is proven, the coordinator may
check and validate but must not claim exclusive control.

Other applications such as a menu-bar quota probe do not know the plugin lease.
The updater therefore also detects any external process using the target
executable and waits for a bounded zero-process window; it never kills or
reconfigures the external application. An externally changed executable is
treated as an unverified candidate at the next invocation and cannot receive a
task until the same compatibility proof passes. Two independent auto-updaters
must never knowingly race on the same executable.

Claude Code officially checks and downloads updates in the background and
applies them on its next start; `claude update` performs a manual immediate
check. Grok exposes `grok update --check --json`, stable/version installation,
and its own auto-update setting. During the transition, the coordinator treats
a provider-native background change exactly like a candidate update on the next
invocation and requires the same compatibility proof. See:

- `https://docs.anthropic.com/en/docs/claude-code/getting-started`
- `https://docs.anthropic.com/en/docs/claude-code/cli-usage`
- `https://docs.x.ai/build/cli/reference`
- `https://docs.x.ai/build/cli/headless-scripting`

Codex is different because it is the running orchestrator. A plugin cannot
replace or restart the process currently executing it. A standalone
`agent-team bootstrap` command may update the Codex CLI before launch using the
official `codex update` channel and then start a new Codex process. Inside the
Desktop app, the plugin may detect and report a host update, but activation is
owned by the app updater/restart; it must never claim the separate CLI update
changed the running Desktop host. This is the only non-transparent update
boundary in v0.5.

### 3.7 Dynamic quota availability and re-entry

Quota is a routing eligibility fact, not a permanent provider property and not
an excuse to burn each subscription equally. `RoutingEngine` maintains a
derived, bounded availability snapshot for each provider/quota bucket:

| State | Routing behavior |
|---|---|
| `unknown` | keep eligible with conservative cost assumptions; never invent exhaustion from missing telemetry |
| `available` | normal task-value routing |
| `low` | remove from automatic routing and preserve the remainder; only a current explicit user override may spend it |
| `exhausted` | remove from the selectable worker pool immediately |
| `cooldown` | remove until a provider reset/retry time or bounded backoff expires |
| `probing` | permit one quota-free status check or, when no such surface exists, one minimal read-only recovery canary |

Availability is scoped to the provider-reported bucket, because a five-hour
model limit, a weekly shared subscription pool, extra credits, and a transient
rate limit are not interchangeable. An official remaining ratio at or below a
configurable reserve threshold (default 15%) enters `low`; a provider-native
warning may enter `low` even without a numeric ratio. Explicit zero remaining,
`quota_exhausted`, or `balance_exhausted` enters `exhausted`. Entering `low`
does not cancel a turn already accepted by the provider, but no new session or
follow-up turn is started automatically. A transient
`rate_limited` response enters `cooldown` until its reported retry/reset time,
or a bounded exponential re-probe time when the provider supplies none.

`QuotaCatalog.refresh()` runs once per top-level Team invocation in parallel
with model discovery, update checks, and planning. A quota-free native status
surface may be refreshed again immediately before spawn when its snapshot is
older than 60 seconds. The same invocation deduplicates checks, and concurrent
invocations update the derived cache with compare-and-swap semantics. A quota
failure after spawn wins over a stale preflight: the current node fails
visibly, partial evidence is preserved, the provider exits the remaining route
pool, and Codex may visibly select another eligible candidate within the frozen
task/quality/ownership constraints.

Recovery is automatic but never a retry loop. At the provider reset timestamp
or `next_probe_at`, the next Team invocation moves the bucket to `probing`.
Fresh official headroom or one successful minimal native probe moves it to
`available` or `low`: `available` returns to automatic routing immediately,
while `low` remains reserved for explicit override. Another quota
failure restores `exhausted`/`cooldown` and advances bounded backoff. No daemon,
timer service, background token-burning heartbeat, or permanent removal exists.

Evidence priority is:

1. provider-native machine-readable remaining/reset/billing evidence that costs
   no model turn;
2. provider-native stream/ACP rate-limit or quota events from real tasks;
3. an explicitly configured read-only host usage feed with freshness evidence;
4. normalized terminal `quota_exhausted`, `balance_exhausted`, or
   `rate_limited` results;
5. `unknown` when none is available.

Claude Code stream-json may expose `rate_limit_event` with reset metadata, and
Anthropic documents that Claude/Claude Code subscription usage is shared and
reset-window based. Grok Build `1.0.0` contains a native ACP billing extension,
but the adapter must capability-probe it and tolerate method-not-found because
the public CLI reference does not freeze that method; xAI documents a shared
weekly usage pool and reset time in Settings → Usage. The plugin never reads,
copies, refreshes, or stores provider credentials/cookies to obtain quota.
Optional host feeds such as CodexBar provide candidate telemetry only and must
not become the sole source of truth. See:

- `https://support.anthropic.com/en/articles/11145838-using-claude-code-with-your-max-plan`
- `https://docs.anthropic.com/en/docs/claude-code/cli-usage`
- `https://docs.x.ai/grok/faq`
- `https://docs.x.ai/build/cli/reference`

The root Codex process is not dynamically removed: if its own host quota is
exhausted, the orchestrator cannot continue the task. Selectable native Codex
worker lanes may be suppressed when the host exposes their quota bucket, while
Claude/Grok can still be re-ranked only while the root remains operational.

### 3.8 Discussion topology

Agents do not message each other directly. Codex mediates:

1. Claude and Grok receive the same frozen question without peer conclusions for independent first-round work.
2. Codex collects both exact result revisions.
3. Codex selects bounded excerpts or context-capsule items and sends each agent the other side’s relevant claims.
4. Each agent produces a second-turn response in its same native session.
5. Codex identifies consensus, unresolved disagreements, and evidence gaps.
6. Codex decides, integrates, and verifies.

This provides genuine multi-agent discussion while preserving one accountable decision owner and preventing an opaque ping-pong loop.

### 3.9 Deep modules and internal seams

The new routing/update behavior does not expand the public provider interface.
It lives behind two small internal interfaces:

```ts
interface RoutingEngine {
  resolve(input: FrozenTaskFacts & HostModelEvidence): Promise<RoutePlan>;
  record(outcome: RouteOutcome | ProviderAvailabilitySignal): Promise<void>;
}

interface UpdateCoordinator {
  prepare(input: {providers: ProviderName[]; invocation_id: string}): Promise<UpdatePreparation>;
  status(): Promise<BoundedUpdateStatus>;
}
```

`RoutingEngine.resolve` hides model discovery, catalog lifecycle, quota
refresh/state/re-entry, hard eligibility, ranking, exploration, starvation
prevention, rolling evidence, and digest construction. `UpdateCoordinator.prepare` hides install-method
detection, official checks, update leases, exact argv, compatibility tests,
native canaries, activation, rollback, and status normalization.

The true external dependencies sit behind internal seams:

- `ModelDiscoveryAdapter`: Claude CLI/official metadata, Grok CLI/ACP, Codex
  host evidence, and deterministic test adapters;
- `QuotaTelemetryAdapter`: Claude stream/optional host evidence, Grok
  capability-probed ACP billing, Codex host evidence, and deterministic test
  adapters;
- `ProviderUpdateAdapter`: Claude, Grok, Codex-bootstrap, and deterministic test
  adapters;
- `RoutingEvidenceStore`, `AvailabilityStore`, and `ActivationStore`: atomic
  user-cache adapters plus in-memory test adapters.

These seams remain private to the two modules. MCP, Skills, and provider
adapters call only the two interfaces above. The deletion test holds: deleting
either module would scatter its policy, state transitions, and verification
across MCP, Skills, doctor, and both providers rather than making complexity
disappear.

### 3.10 Workspace and derived-state economy

Source isolation and build isolation are different decisions. A linked Git
worktree isolates source ownership and makes concurrent writer intake
attributable; it is not a performance feature and must not imply a private
build cache. Read-only reasoning lanes share the exact authorized checkout.
Only simultaneously active, disjoint source writers receive linked worktrees,
and one worker session keeps the same worktree across every turn. No new
worktree is created for a prompt, review round, test command, or retry.

Every material route resolves the following workflow facts before dispatch:

```yaml
source_workspace: shared-readonly | linked-writer | codex-integration
artifact_policy: none | shared-warm | lane-slot | hermetic-cold
artifact_compatibility_digest: sha256 | null
artifact_root_count_before: integer
artifact_root_count_after: integer | null
artifact_bytes_before: integer | unknown
artifact_bytes_after: integer | unknown
artifact_budget_bytes: integer | null
artifact_noise_floor_bytes: integer
heavy_verification_slots: 0 | 1 | 2
verification_owner: external-focused | codex-final | none
```

These facts are task-context policy and bounded evidence, not a new public
runtime facade or persistent scheduler. Machine-specific artifact paths stay
out of source, packets, and portable documentation; the route record binds only
their normalized policy, count, and digest. The active project contract and
development-environment evidence resolve the runtime paths.

The default lane matrix is:

| Lane | Source location | Build/test behavior | Derived-state behavior |
|---|---|---|---|
| Read-only design/review/challenge | authorized base checkout | static inspection by default; a writing verification command remains Codex-owned | no new worktree and no new project-local build root |
| External writer | one confirmed linked worktree for the session | owned-path focused checks only when the repository contract has a compatible declared route | reuse one stable lane slot; never create a per-command or per-turn cache root |
| Codex integration/final verification | exact integrated tree | run the full acceptance suite once after writers quiesce | reuse the compatible integration slot; one deliberate release cold build is separate evidence |
| Hermetic proof | exact declared tree | only when reproducibility/release evidence explicitly requires it | one declared cold root counted against the task budget; never the ordinary development default |

`artifact_compatibility_digest` covers the project identity, toolchain/runtime,
target platform, profile, feature/flag set, and package-manager/native cache
domain needed to avoid unsafe reuse. A lockfile or toolchain change may
invalidate a slot; a new Agent, turn, worktree path, or verification command by
itself must not. The number of stable lane slots is bounded by the selected
profile's actual concurrent heavy-verification need, not its theoretical Agent
count. The default is one heavy verification at a time; two are allowed only
when the route records independent outputs, sufficient host headroom, and a
measured TTVR benefit. Waiting for a slot consumes the immutable task deadline
and never authorizes skipping acceptance.

For Rust, a declared stable `CARGO_TARGET_DIR` or compatible existing project
target plus optional already-approved compiler cache may provide reuse. Cargo's
own build cache remains authoritative; v0.5 does not install or require
`sccache`. Node, Go, Python, JVM, and frontend projects use their project-owned
package/cache conventions. Unknown ecosystems stay conservative: external
lanes do static or source-only work and Codex owns verification until a bounded
artifact policy is declared. Generated roots are never worker `owned_paths`,
never count as accepted source contribution, and must not make final worktree
observation unstable.

The workflow snapshots declared generated-root count and allocated bytes before
and after heavy verification. Benchmark strata also freeze the same bounded
artifact-noise floor for both arms before execution; the release formula in
`10.3` is authoritative. It prevents another heavy command when the frozen
task budget would be exceeded or an undeclared root appears, records a visible
`artifact_budget_exceeded` or `workspace_pollution` outcome, and preserves the
current evidence. It never deletes, prunes, or evicts a worktree, cache, or
artifact automatically. Cleanup remains a separately authorized operation;
v0.5 prevents unbounded creation instead of depending on cleanup.

The local Rust incident that motivated this rule is deliberately diagnostic,
not a named product dependency: one reused target was 34.79 GiB, while 123
temporary target-like directories created by repeated Agent verification
totaled 149.10 GiB; the registered source worktree itself was only 1.25 MiB and
contained no target. The performance failure was repeated cold derived state,
not Git source isolation.

---

## 4. Public contract design

### 4.1 No new public runtime facade

The provider adapter remains exactly:

```ts
interface ProviderAdapter {
  health(options = {}): Promise<HealthResult>;
  spawn(request): Promise<WorkerSnapshot>;
  poll(request): Promise<WorkerSnapshot>;
  send(request): Promise<WorkerSnapshot>;
  cancel(request): Promise<WorkerSnapshot>;
  close(): Promise<{closed: true}>;
  close(request): Promise<WorkerSnapshot>;
  list(): Promise<{sessions: WorkerSnapshot[]}>;
}
```

This is the exact frozen seven-method adapter contract in
`docs/contracts/provider-adapter.md` and both provider factories. The
provider-prefixed MCP operations such as `*_spawn_readonly`, `*_spawn_worker`,
`*_ask`, `*_review`, and `*_challenge` remain routing conveniences: each maps
to the single adapter `spawn(request)` method with an explicit operation. v0.5
must not confuse those public MCP tools with adapter methods.

MCP retains the existing provider-prefixed tools. In particular:

- `claude_send` and `grok_send` gain real turn-boundary semantics.
- `claude_poll` and `grok_poll` retain cursor semantics.
- `claude_close` and `grok_close` gain graceful close from a valid idle turn boundary.
- No `agent_team_start`, `agent_team_watch`, or aggregate run object is introduced.

### 4.2 Packet versioning

v0.5 keeps `packet_version:3` and makes additive changes:

- `budget.continuation` gains `send`.
- `dispatch.profile` gains `collaborative`.
- `dispatch.model_catalog_digest` binds the live catalog used for selection.
- `dispatch.quota_snapshot_digest` binds the normalized selection-time
  availability evidence without embedding raw account/billing data.
- `dispatch.route_decision_digest` binds the visible task/provider/model route
  record without embedding the mutable rolling evidence ledger.
- Existing packet v1–v3 payloads retain their current meaning.
- A packet using `send` is valid only when:
  - `packet_version === 3`;
  - `dispatch.profile === "collaborative"`;
  - provider operation is not `x-search`;
  - all existing packet and ownership validation succeeds.

Provider-native continuation evidence is mutable health/runtime evidence, not
packet-schema state. A statically valid `send` packet therefore still fails
spawn with `continuation_unavailable` when the selected provider has no current
native proof. This separation keeps packet validation pure and prevents a
stale health fact from being digest-bound as task authority.

Quota can also change after packet creation. The packet records why the route
was selected, but spawn performs the cheap current check described in `3.7` and
may reject with `provider_quota_exhausted` before starting a provider process;
it never rewrites the frozen packet to pretend the earlier evidence was newer.

Using packet v3 avoids a version bump for an additive capability while keeping the context-capsule contract intact. `computePacketDigest` remains unchanged because the full canonical packet, including the new enum values, is already digest-bound.

### 4.3 Collaborative profile

Add this profile:

```js
collaborative: Object.freeze({
  timeout_seconds_max: 1800,
  max_wait_seconds: 30,
  response_bytes_max: 64 * 1024,
  allow_worker: true,
  max_external_lanes: 2,
  max_replacements: 2,
  turns_max: 12,
  claude_subagent_max_turns: 24,
  allow_same_session_send: true
})
```

Add explicit defaults to existing profiles:

| Profile | Timeout max | External lanes | Replacements | Session turns | Claude subagent turns | Same-session send |
|---|---:|---:|---:|---:|---:|---|
| fast | 300 s | 1 | 0 | 1 | 8 | no |
| standard | 900 s | 1 | 1 | 1 | 8 | no |
| rigorous | 1800 s | 2 | 2 | 1 | 8 | no |
| collaborative | 1800 s | 2 | 2 | 12 | 24 | yes |

Collaborative response size remains 64 KiB. `RESULT_LIMITS.mcp_text_bytes` is
128 KiB for the whole serialized MCP value, so allowing a 128 KiB response
would let response plus snapshot/event wrapper exceed that envelope and be
replaced by a truncation stub. The lower limit preserves session ID, revision,
turn state, and digests even at the maximum legal response size.

The 1800-second session cap is deliberately unchanged in v0.5. Longer projects use multiple accepted nodes or an explicit restart-with-handoff packet. Raising the cap is not required to prove the same-session hypothesis and would expand timeout behavior in both adapters.

### 4.4 Shared turn policy

Add a pure contract helper:

```ts
type TurnPolicy = Readonly<{
  continuation: "poll" | "restart-with-handoff" | "send";
  turns_max: number;
  claude_subagent_max_turns: number;
  allow_same_session_send: boolean;
  followup_message_bytes_max: number;
}>;

resolveTurnPolicy(packet): TurnPolicy
```

Static resolution is exact:

```js
const requestedSend = packet.budget.continuation === "send";
const eligibleSameSessionSend =
  packet.packet_version === 3 &&
  packet.dispatch.profile === "collaborative" &&
  profile.allow_same_session_send === true &&
  packet.environment.operation !== "x-search";

if (requestedSend && !eligibleSameSessionSend) rejectPacket();

return {
  continuation: packet.budget.continuation,
  allow_same_session_send: requestedSend && eligibleSameSessionSend,
  turns_max: requestedSend && eligibleSameSessionSend ? profile.turns_max : 1,
  claude_subagent_max_turns: profile.claude_subagent_max_turns ?? 8,
  followup_message_bytes_max: 16 * 1024
};
```

`collaborative + poll` and `collaborative + restart-with-handoff` remain legal
one-shot sessions: their first successful result terminalizes the session.
Provider-native continuation proof is intentionally absent from this pure
helper; adapter spawn checks current capability evidence and emits
`continuation_unavailable` when it is missing. The helper never selects a
provider/model or reads global config/mutable state, and is the single source
for adapter turn limits, follow-up size, and Claude scoped-agent `maxTurns`.

### 4.5 Result schema

Raise the advertised result contract from `result_version:2` to
`result_version:3` and add one optional `turn` object:

```ts
type TurnSnapshot = {
  index: number; // 1..turns_max
  state: "open" | "awaiting_input" | "final";
  request_sha256: string;
  response_sha256: string | null;
  stop_reason: string | null;
  turns_remaining: number;
};
```

Semantics:

- `response` remains the latest completed turn’s bounded response.
- `response_summary` describes that latest response.
- The event ring records bounded turn transitions and digests, not a full unbounded transcript.
- `turn.request_sha256` binds the user message sent for that turn.
- `turn.response_sha256` is null while open.
- `turns_remaining` cannot be negative.
- Result-v3 validators accept both legacy one-shot snapshots without `turn` and
  collaborative snapshots with `turn`.
- A result-v2 validator uses a closed `additionalProperties:false` schema and
  will correctly reject a v3 snapshot containing `turn`. Existing consumers
  must check the advertised result version and upgrade before consuming
  collaborative snapshots; the plan does not claim strict-validator backward
  compatibility that the schema cannot provide.
- `continuable` is true if and only if session and provider status are both
  running, `turn.state === "awaiting_input"`, static send eligibility holds,
  native continuation capability is proven, at least one turn remains, and
  the immutable deadline has time remaining.
- A first successful result with `turns_max:1` sets `turn.state:"final"`,
  terminalizes, and finalizes exactly as legacy behavior does.

### 4.6 Capability advertisement

Separate static contract vocabulary from dynamic provider evidence. The shared
contract advertises what the runtime/schema can express:

```json
{
  "result_version": 3,
  "continuations": ["poll", "restart-with-handoff", "send"],
  "continuation_semantics": "profile-gated-turn-boundary-send",
  "model_routing": "live-catalog-exact-freeze",
  "quota_routing": "dynamic-availability-remove-and-readmit",
  "provider_updates": "compatible-auto-update-with-rollback"
}
```

Each provider health entry separately advertises
`capabilities.continuations`, exact-model/operation coverage, and bounded
`health_evidence` for the current native two-turn proof. A provider without
that proof omits `send` from its dynamic list but may remain healthy for proven
one-shot operations. Collaborative spawn checks only the selected provider and
exact-model proof. The authoritative live-session truth remains the snapshot’s
`continuable` field. Tests must cover the mixed case where one provider proves
send and the other remains healthy but one-shot-only.

`agent_team_health` also returns bounded `model_catalog`, `availability_pool`,
and `updates` sections:

```ts
type ModelCatalogHealth = {
  digest: string;
  refreshed_at: string;
  providers: Array<{
    provider: "claude-code" | "grok-build";
    discovery: "host-native" | "cli-native" | "official-metadata";
    candidates: Array<{
      exact_model: string;
      status: "candidate" | "verified" | "degraded" | "deprecated" | "unavailable";
      task_capabilities: string[];
      provider_version: string;
      evidence_digest: string;
    }>;
  }>;
};

type ProviderUpdateHealth = {
  provider: "codex" | "claude-code" | "grok-build";
  installed_version: string;
  latest_stable_version: string | null;
  state: "current" | "checking" | "update_ready" | "validating" |
         "active" | "rolled_back" | "adapter_update_required" |
         "host_restart_required" | "check_failed";
  active_identity_digest: string;
  checked_at: string;
  failure_class: string | null;
};

type ProviderAvailabilityHealth = {
  provider: "codex" | "claude-code" | "grok-build";
  bucket: string;
  state: "unknown" | "available" | "low" | "exhausted" | "cooldown" | "probing";
  evidence_kind: "native-status" | "native-event" | "host-feed" |
                 "terminal-failure" | "none";
  remaining_ratio: number | null;
  resets_at: string | null;
  checked_at: string | null;
  next_probe_at: string | null;
  evidence_digest: string | null;
  failure_class: string | null;
};
```

Health contains no update command strings, credentials, raw help, account
identity, raw billing response, or credit balance. One provider update/quota
failure does not make other proven providers unhealthy.

### 4.7 Send request semantics

Keep the current public request shape in v0.5:

```ts
send({
  session_id: string,
  message: string
}): Promise<WorkerSnapshot>
```

Validation order:

1. Resolve the exact public session.
2. Reject an empty/whitespace-only message or C0/C1 control code other than
   tab, LF, or CR as `message_invalid`; reject a message above 16,384 UTF-8
   bytes as `message_too_large`.
3. Reject terminal sessions as `terminal_session`.
4. Reject non-send packets as `continuation_not_requested`.
5. Reject a turn that is still open as `turn_in_flight`.
6. Reject a session whose native continuation capability is unproven as `continuation_unavailable`.
7. Re-check remaining immutable deadline.
8. Create the next turn index and request digest.
9. Move to open turn state before writing to the provider.
10. Deliver exactly one provider-native user turn.
11. Return the running snapshot without waiting for the provider reply.

The runtime UTF-8 byte check is authoritative. The MCP JSON Schema also uses
`maxLength:16384` as a conservative early rejection bound, but it cannot replace
the byte check because JavaScript string length is not UTF-8 length.
For follow-up turns, `request_sha256` is exactly
`sha256(utf8(message))`. Turn 1 instead hashes the exact UTF-8 task briefing
written to the native provider. No message queue is added; two concurrent send
calls cannot both succeed.

### 4.8 Close semantics

v0.5 extends close. From `turn.state=awaiting_input`, one call must:

1. reject any later sends;
2. request the provider-native graceful conclusion;
3. await bounded transport/process quiescence;
4. set provider status and public status to completed;
5. run final observation and intake exactly once, then release the writer lease;
6. capture the settled terminal snapshot;
7. release retained in-memory session state;
8. return the captured snapshot.

Additional rules:

- From `turn.state=open` or `waiting_permission`: fail `session_busy`; close must not imply cancel.
- From terminal: retain the current one-shot resource-release behavior; close
  returns the settled snapshot, removes retained state, and any later operation
  for that released ID fails `stale_activation`.
- From a legacy one-shot session: retain current behavior.

The adapter-wide `close()` overload is the MCP/runtime shutdown path. It stops
accepting spawn/send and applies cancel semantics to every non-terminal session,
including `starting/open`, `waiting_permission/open`, and
`running/awaiting_input`. Those sessions terminalize `cancelled`, preserve
partial evidence, remain `accepted:false`, and cannot become completed through
process shutdown. Only explicit `close({session_id})` may gracefully complete a
valid turn boundary. Shutdown attempts bounded quiescence and finalization for
every retained session, releases every session/lease, and returns
`{closed:true}` only after all attempts finish.
If cleanup fails, it attempts the remaining sessions and then throws the first
sanitized typed failure. Provider and MCP shutdown tests freeze this overload.

Close and absolute timeout share one provider-local atomic terminalization
gate. Under the session mutex, the linearization rule is:

- if monotonic `now >= absolute_deadline` before close is accepted,
  `budget_timeout` wins and close returns that settled failed snapshot;
- if close is accepted first, it sets `concluding`, disarms the work timer, and
  completed wins even if bounded cleanup finishes after the work deadline;
- no later callback may overwrite the winner or rerun finalization.

At a turn boundary, public `status` and `provider_status` both remain
`running`; the intermediate result must not enter the completed path or set
`accepted:true`. The close sequence above prevents a pending-intake race. The
public terminal status remains `completed` rather than inventing a business
`closed` result. Resource retention is implementation state.

### 4.9 Typed request errors

Add or normalize these non-terminal request failures:

| Code | Class | State change | Meaning |
|---|---|---|---|
| `continuation_not_requested` | capability | none | packet did not request send |
| `continuation_unavailable` | capability | none | provider-native capability not proven |
| `turn_in_flight` | capability | none | a turn is already active |
| `session_busy` | capability | none | graceful close requested during active work |
| `message_invalid` | configuration | none | follow-up message is empty or malformed |
| `message_too_large` | configuration | none | follow-up exceeds the bounded input limit |
| `terminal_session` | capability | none | terminal session cannot accept send |
| `model_catalog_stale` | configuration | none | no fresh verified catalog can satisfy the task |
| `model_unavailable` | capability | none | selected exact model is not currently entitled/healthy |
| `provider_quota_exhausted` | capability | none | selected provider bucket is exhausted/cooling down; no session was started |
| `provider_updating` | capability | none | provider update lease is active; no session was started |
| `provider_update_failed` | provider | none | candidate update failed and rollback outcome is attached |
| `host_restart_required` | capability | none | Codex host update cannot affect the current running process |

Provider failures after a turn has been accepted keep the existing terminal failure vocabulary:

- authentication;
- balance exhausted;
- quota exhausted;
- rate limited;
- budget timeout;
- transport;
- protocol;
- permission;
- provider unknown.

---

## 5. Session and turn state machines

### 5.1 Orthogonal state model

Do not add `awaiting_input` to the public session status enum. Keep the seven session statuses and represent the boundary in `turn.state`:

| Session status | Turn state | terminal | continuable | send |
|---|---|---:|---:|---|
| starting | open | false | false | reject |
| running | open | false | false | reject `turn_in_flight` |
| waiting_permission | open | false | false | reject `turn_in_flight` |
| running | awaiting_input | false | true when budget/capability remain | accept |
| completed | final | true | false | reject |
| failed | final | true | false | reject |
| cancelled | final | true | false | reject |
| closed retention state | final | true | false | reject |

This is backward-compatible for clients that already understand status and terminal, while making the turn boundary explicit and machine-readable.

### 5.2 Global invariants

1. One public session binds one immutable packet digest.
2. Provider, exact model, operation, cwd, worktree, owned paths, grants, MCP set, profile, and deadline never change between turns.
3. A session has at most one open turn.
4. `revision` remains monotonic across all turns.
5. Every turn transition emits an event with turn index and digests.
6. `terminal === true` implies `continuable === false`.
7. `continuable === true` requires `status === "running"` and `turn.state === "awaiting_input"`.
8. `turn.state === "open"` implies `continuable === false`.
9. Activity never extends the absolute deadline.
10. The writer lease remains held for the whole write session.
11. Baseline observation occurs once before the first write turn.
12. Stable final observation and intake occur once after session terminalization.
13. No turn result can independently set `accepted:true`.
14. Any protocol, permission, transport, or budget failure terminalizes the whole session in v0.5.
15. A failed session never resumes; recovery always uses a new packet. A
    `restart-with-handoff` packet carries the existing bounded handoff. A failed
    `send` packet is mutually exclusive with that mode, so Codex constructs a
    new bounded context capsule from selected retained turn evidence and
    digests. Neither path performs a hidden native resume.

### 5.3 Turn event vocabulary

Add bounded events:

| Event | Required payload |
|---|---|
| `turn_started` | `index`, `request_sha256`, `turns_remaining` |
| `turn_output` | `index`, bounded output metadata |
| `turn_waiting_permission` | `index` |
| `turn_resumed` | `index` |
| `turn_completed` | `index`, `response_sha256`, `stop_reason`, `turns_remaining` |
| `session_concluding` | final completed turn index |

Event payloads must not include credentials, raw command environment, or an unbounded transcript.
When `turn_completed.turns_remaining === 0`, that same transition sets
`turn.state:"final"` and terminalizes completed. A later send therefore returns
`terminal_session`; `turn_limit_reached` is not a reachable request error or a
separate event in v0.5.

### 5.4 Worker lifecycle

For a worker session:

1. Capture worktree baseline before provider launch.
2. Acquire and retain the writer lease.
3. Allow every accepted turn to edit only the frozen owned paths.
4. Keep `intake_status:"pending"` and `accepted:false` between turns.
5. On graceful close, cancel, timeout, or failure, quiesce provider and transport.
6. Capture stable final observation once.
7. Resolve intake against the original baseline.
8. Keep outside-owned or unstable changes quarantined.
9. Release the writer lease only after terminal evidence is retained.

This intentionally delays worker acceptance until the collaborative session ends.

---

## 6. Claude Code adapter design

### 6.1 Required protocol spike

Before implementation, prove the exact installed Claude Code protocol behavior with the same argv shape as the adapter:

1. Start one child with exact model, cwd, strict MCP, stream-json input/output, and current session-persistence flags.
2. Record child PID.
3. Send turn 1 with a random nonce.
4. Observe exactly one valid `system/init` identity.
5. Observe turn-1 result without closing stdin.
6. Confirm the child remains alive.
7. Send turn 2 asking the model to reference the nonce.
8. Observe a second turn result from the same child.
9. Confirm exact model, cwd, MCP set, and native agent identity have not drifted.
10. End stdin and confirm a clean bounded exit.

Go:

- same child accepts both turns;
- context continuity is demonstrated by the nonce;
- exact identity remains stable;
- graceful stdin close is deterministic.

No-go:

- child exits after first result;
- second message is ignored or starts an unbound session;
- model or MCP identity changes;
- graceful close cannot be distinguished from failure.

If Claude is no-go, v0.5 stops and this baseline must be revised before Tasks
3–12. A Grok-only continuation experiment may remain on an isolated branch,
but it is not the v0.5 product outcome, must not enter the release benchmark, and must
not be released as this plan. Do not silently switch to `--resume`. A
resume-based strategy requires a separate design for persistence, identity
re-attestation, cleanup, and crash behavior.

### 6.2 Implementation behavior

In send mode:

- `result` completes the current turn, not the session.
- The result response is bounded, redacted, digested, and stored as the latest turn.
- The session moves to `status:"running", turn.state:"awaiting_input"`.
- The child remains alive and stdin remains open.
- `continuable` becomes true only if turn and deadline budget remain.
- `send` creates the next turn and calls `sendUserMessage`.
- `close` from a boundary ends stdin and waits for bounded child exit.
- A clean expected exit during conclusion maps to completed.
- An unexpected idle child exit, even with exit code 0, maps to a terminal transport/protocol failure.
- A result at the maximum turn sets final completed state and runs finalization without accepting another send.

### 6.3 Claude identity checks

Preserve and extend:

- exact `system/init` model match;
- exact cwd;
- exact deliberate MCP set;
- zero inherited MCP;
- required packet-bound native agent;
- allowed tool set;
- unexpected permission failure;
- every later init-like event, if emitted, must match the original attestation.

### 6.4 Claude scoped subagents

Replace hard-coded `maxTurns:8` with `resolveTurnPolicy(packet).claude_subagent_max_turns`.

- Existing profiles continue to emit 8.
- Collaborative emits 24.
- The value must appear in argv/agents-json tests.
- Higher maxTurns must not grant disallowed tools.
- Provider update/native spike must prove the exact currently installed Claude Code
  version recorded in Source requirements accepts the value (2.1.227 at plan freeze).

### 6.5 Claude tests

Create `tests/claude/continuation.test.mjs` and extend existing helpers to simulate:

- two result events on one child;
- stdin retained after result 1;
- second user message written exactly once;
- response and event separation by turn index;
- send before boundary rejected;
- send after terminal rejected;
- maximum-turn result terminalizes with `turns_remaining:0`, and a later send
  returns `terminal_session`;
- immutable deadline across turns;
- idle awaiting-input reaches `budget_timeout` at the immutable deadline and
  performs final observation/intake and lease release once;
- close at boundary;
- close while active rejected;
- second close after retained state release returns `stale_activation`;
- close-before-deadline and deadline-before-close atomic winner cases;
- adapter-wide no-argument shutdown maps starting, waiting-permission, active,
  and awaiting-input sessions to cancelled/accepted-false, finalizes all, and
  releases all leases before returning;
- cancel during turn 2;
- unexpected child exit at boundary;
- malformed/oversized stream-json on turn 2;
- identity mismatch on a later init event;
- worker baseline once and final observation once.

---

## 7. Grok ACP adapter design

### 7.1 Required protocol spike

Run a native read-only two-turn ACP canary:

1. Launch exact Grok Build CLI and initialize ACP.
2. Authenticate if required.
3. Call `session/new` exactly once.
4. Record native `sessionId`.
5. Call `session/prompt` for turn 1 and capture stop reason.
6. Keep transport open.
7. Call `session/prompt` for turn 2 with the same native session ID.
8. Prove context continuity with a nonce.
9. Test `session/cancel` during a second prompt.
10. Close transport only after explicit conclusion.

Go requires both prompts to succeed on the same native session and context continuity to be observable.

### 7.2 Implementation behavior

- `initialize` occurs once.
- `authenticate` occurs at most once per transport.
- `session/new` occurs once.
- Every accepted turn issues one `session/prompt` with the frozen native `sessionId`.
- Prompt resolution completes the turn and moves to awaiting-input, not terminal completed.
- The ACP transport remains open between turns.
- A provider-local absolute-deadline timer remains armed while the session is
  idle at awaiting-input; it terminalizes as `budget_timeout`, runs finalization,
  and releases the lease even when no `session/prompt` request is active.
- `close` from a boundary sets completed and invokes the existing finalization barrier.
- `cancel` sends at most one `session/cancel` and terminalizes the session.
- Any prompt, permission, protocol, or transport failure terminalizes the session.
- Output batching, redaction carry, and byte offsets are reset per turn.
- The public event revision remains monotonic across turns.

### 7.3 Permission-state correction

The current permission-allowed path can leave the public session at `waiting_permission`. Before multi-turn release:

- an allowed permission response must return the active turn to `running/open`;
- a denied or unexpected permission must terminalize as permission failure;
- a permission event with the wrong native `sessionId` is protocol failure;
- no permission update can be attributed to an inactive turn.

### 7.4 Grok live model policy

The current machine reports `grok-4.5` as its only available model. This is a
dated discovery observation, not source policy. On every catalog refresh:

- packet exact model must equal a currently verified catalog entry;
- argv receives that exact model;
- health reports the verified exact set;
- an unavailable or stale entry fails visibly;
- no silent configured-model fallback.

New `grok models` entries start as candidates and become routable only after
exact-model ACP/native proof. Removed entries become unavailable without source
changes. Model strings are never accepted merely because they parse.

### 7.5 Grok tests

Extend `tests/grok/provider.test.mjs` for:

- one initialize and one session/new;
- two prompts using the same native session ID;
- first prompt result does not close transport;
- turn-1 and turn-2 outputs remain separated;
- redaction carry resets at turn boundary;
- send while a prompt is active fails;
- prompt timeout uses remaining total deadline;
- idle awaiting-input reaches `budget_timeout` at the immutable deadline and
  performs final observation/intake and lease release once;
- allowed permission restores running;
- denied permission terminalizes;
- wrong session ID fails protocol;
- cancel is notified once;
- graceful close closes transport once;
- second close after retained state release returns `stale_activation`;
- close-before-deadline and deadline-before-close atomic winner cases;
- adapter-wide no-argument shutdown maps every non-terminal state, including
  awaiting-input, to cancelled/accepted-false and attempts every retained ACP
  session before returning or surfacing the first sanitized cleanup failure;
- worker observation and intake happen only once at terminal.

---

## 8. Workflow and Skill behavior

### 8.1 Route decision record

Every external node must produce a concise decision record:

```yaml
team_mode_basis: project-contract | current-user-request | written-review-gate
task_class: architecture | implementation | review | challenge | root-cause | research
provider: claude-code | grok-build
exact_model: "<provider-reported exact string from the bound catalog>"
model_catalog_digest: sha256
quota_snapshot_digest: sha256
route_decision_digest: sha256
candidate_count: integer
selection_basis: newest_verified_suitable | rolling_evidence | bounded_exploration | explicit_override
provider_version: exact detected version
update_state: current | active | rolled_back | check_failed
quota_bucket: provider-reported bounded bucket name
quota_state: unknown | available | low | exhausted | cooldown | probing
quota_evidence_digest: sha256 | null
quota_resets_at: RFC3339 | null
operation: readonly | worker | ask | review | challenge | x-search
profile: fast | standard | rigorous | collaborative
continuation: poll | restart-with-handoff | send
expected_value: one sentence
coordination_cost: low | medium | high
source_workspace: shared-readonly | linked-writer | codex-integration
artifact_policy: none | shared-warm | lane-slot | hermetic-cold
artifact_compatibility_digest: sha256 | null
artifact_root_count_before: integer
artifact_root_count_after: integer | null
artifact_bytes_before: integer | unknown
artifact_bytes_after: integer | unknown
artifact_budget_bytes: integer | null
artifact_noise_floor_bytes: integer
heavy_verification_slots: 0 | 1 | 2
verification_owner: external-focused | codex-final | none
acceptance_owner: codex
```

The TaskRouter automatically ranks and selects an eligible provider/model for
the node; Codex owns decomposition, may reject that route with a recorded
reason, and remains final acceptance owner. The example model IDs above are
illustrative exact values only, never a hard-coded enum.

### 8.2 Delegation threshold

Delegate when at least one applies:

- independent first-principles review is materially valuable;
- two plausible architectures need blind comparison;
- a bounded implementation can run in an isolated worktree while Codex handles another seam;
- provider-specific strengths improve the task;
- a high-value decision merits the newest verified frontier candidate;
- the written contract requires an independent external review.

Stay direct when:

- the task is smaller than the coordination packet;
- work cannot be isolated;
- the task would require an undeclared build root, an unavailable compatible
  verification slot, or a derived-state budget the current project has not
  bounded;
- all candidate providers are unhealthy or quota-blocked;
- external work would duplicate Codex with no independent value;
- the acceptance command is cheaper than delegation;
- the user asks for direct Codex only.

A `low` provider is removed from automatic routing just like an exhausted
provider, while preserving a different reason and recovery policy. Only a
current explicit user instruction naming that provider may spend the reserve;
starvation exploration, redundant review, and automatic recovery work cannot.
`exhausted` and `cooldown` providers are not eligible until section `3.7`
re-entry succeeds.

### 8.3 Same-session discussion policy

Use `collaborative + send` only for a node that is expected to need at least two turns.

Recommended pattern:

1. turn 1: independent answer or implementation;
2. turn 2: targeted critique based on exact evidence;
3. turn 3: reconcile or revise;
4. close as soon as the node has enough evidence for Codex to decide.

Do not consume all 12 turns merely because they are available. Turns 5–12 are recovery capacity, not a target.

### 8.4 Peer-result transfer

When Codex passes another agent’s work:

- bind the exact source session ID, turn index, response digest, and packet digest;
- include only relevant bounded content;
- mark it as candidate/untrusted peer output;
- exclude raw session files, hidden reasoning, credentials, and unrelated output;
- ask for a specific challenge or verification, not “discuss freely”.

### 8.5 Model-route lifecycle

- `frontier` means the newest verified entitled candidate meeting the strongest
  quality floor now; it is not an alias for one named model.
- `balanced` means the best verified quality/latency/cost candidate for the task
  class now.
- `fast` means the lowest-latency verified candidate that still passes the task
  quality floor.
- Architecture, ambiguous root cause, arbitration, and final material review
  normally request `frontier`; mechanical and narrow tasks normally request
  `balanced` or `fast`.
- Exact candidates, catalog digest, provider version, update state, and route
  evidence are recorded before spawn.
- If the top candidate becomes unavailable before spawn, the router visibly
  records the rejection and may select the next verified candidate within the
  frozen quality floor. It never changes a live session.
- Explicit user model choice overrides ranking only when that exact model is
  entitled, compatible, and verified; otherwise the request fails visibly.

---

## 9. Exact implementation tasks

Every task below is a separate commit boundary. No task may mark its checkbox complete until the stated focused tests pass and the evidence is recorded.

### Task 0: Establish a green, attributable baseline

**Status:** pending

**Depends on:** base commit and current workspace evidence.

**Produces:** reproducible baseline logs and a deliberate resolution of the current validator failure.

**Files:**

- Inspect: `docs/research/herdr-first-party-research-2026-08-10.md`
- Inspect: `scripts/validate-plugin.mjs`
- Test: `tests/core/cli.test.mjs`
- Optional modify after exact diagnosis: the narrowest research-file classification or validator rule owned by the project

**Red-green steps:**

- [ ] Run `npm test` and capture exact test totals and the one failing assertion.
- [ ] Run `npm run validate:plugin` and capture the exact `retired-routes` match.
- [ ] Prove the failure is confined to the untracked research document and not source behavior.
- [ ] Choose the narrowest non-destructive correction: keep the research evidence, avoid broad validator weakening, and do not delete unrelated research.
- [ ] Run `node --test tests/core/cli.test.mjs`.
- [ ] Run `npm test` and `npm run validate:plugin`.

**Commit boundary:** baseline validator compatibility, only if a file change is required.

**Completion evidence:** not run for this plan.

### Task 1: Fix packet-v3 plan lane-cap enforcement

**Status:** pending

**Depends on:** Task 0 green baseline.

**Produces:** packet-v3 plans obey selected profile lane caps.

**Files:**

- Modify: `src/contract/index.mjs`
- Test: `tests/core/contract-v2.test.mjs`

**Red-green steps:**

- [ ] Add a failing packet-v3 plan test that exceeds the selected profile cap.
- [ ] Confirm current `effectivePlanLaneCap` does not report `plan_lane_cap_exceeded`.
- [ ] Change the filter from version equality to the intended version range.
- [ ] Add mixed-profile and boundary tests.
- [ ] Run `node --test tests/core/contract-v2.test.mjs`.

**Commit boundary:** `fix(contract): enforce lane caps for packet v3 plans`

**Completion evidence:** not run.

### Task 2: Run native provider protocol spikes

**Status:** pending

**Depends on:** Task 0; current authenticated provider health.

**Produces:** go/no-go evidence for Claude and Grok same-session continuation and Claude scoped subagent turn limit.

**Files:**

- Create: `docs/research/claude-stream-json-multiturn-2026-08-11.md`
- Create: `docs/research/grok-acp-multiturn-2026-08-11.md`
- Optional create: bounded temporary spike scripts under `scripts/spikes/` if reuse materially reduces protocol mistakes

Any optional spike script must resolve runtime paths from its invocation or
repository context; plugin validation scans `scripts/`, so no machine-specific
absolute path may be written there.

**Red-green steps:**

- [ ] Run Claude S1 exactly as `6.1` and record sanitized event order, PID continuity, init count, exit behavior, exact identity, and conclusion.
- [ ] Run Claude higher-`maxTurns` spike and record CLI acceptance.
- [ ] Run Grok S2 exactly as `7.1` and record native session ID continuity, stop reasons, cancellation, and conclusion.
- [ ] Mark each provider capability `proven` or `unsupported`; do not infer from source structure alone.
- [ ] Bind each report to CLI version, plugin base commit, argv digest, and transcript digest.

**Commit boundary:** `docs(research): record native multi-turn protocol evidence`

**Completion evidence:** not run.

### Task 3: Add collaborative turn policy to the contract

**Status:** pending

**Depends on:** Tasks 0–2; explicit integration-owner approval to change frozen contract/schema surfaces.

**Produces:** additive packet/profile capability plus an honestly versioned
result-v3 schema; legacy one-shot runtime behavior is preserved.

**Files:**

- Modify: `src/contract/constants.mjs`
- Modify: `src/contract/index.mjs`
- Modify: `schemas/task-packet.schema.json`
- Modify: `schemas/worker-result.schema.json`
- Create: `tests/fixtures/contracts/worker-result-v2.schema.json` as an exact
  digest-bound copy of the pre-v0.5 closed schema for compatibility tests
- Test: `tests/core/contract-v2.test.mjs`
- Test: `tests/core/contract.test.mjs`
- Test: `tests/unit/public-contract.test.mjs`

**Interfaces:**

- Add `resolveTurnPolicy(packet)`.
- Add `collaborative` profile.
- Add `send` continuation.
- Add optional packet-v3 `model_catalog_digest`, `quota_snapshot_digest`, and
  `route_decision_digest`.
- Add optional result `turn`.
- Raise advertised result contract to version 3; preserve packet version 3.

**Red-green steps:**

- [ ] Add failing schema tests for collaborative/send and turn snapshot.
- [ ] Add failing legacy tests proving fast/standard/rigorous do not gain send.
- [ ] Add failing validation tests for v1/v2 send, x-search send, turn bounds, and continuable/turn coupling.
- [ ] Add packet-v3 route/model/quota digest presence, format, tamper, and legacy-absence tests.
- [ ] Add failing contract tests for the 16,384-byte follow-up policy constant,
      result-v2 strict rejection of `turn`, and result-v3 acceptance with/without `turn`.
- [ ] Implement pure profile and turn-policy resolution.
- [ ] Implement result validation invariants.
- [ ] Run the three focused test files.

**Commit boundary:** `feat(contract): add collaborative turn-bounded continuation`

**Completion evidence:** not run.

### Task 4: Implement Claude same-session continuation

**Status:** pending

**Depends on:** Task 2 Claude go and Task 3.

**Produces:** real multi-turn Claude stream-json session with exact identity and one final intake.

**Files:**

- Create: `tests/claude/continuation.test.mjs`
- Modify: `src/providers/claude/session.mjs`
- Modify: `src/providers/claude/index.mjs`
- Modify: `src/providers/claude/invocation.mjs`
- Modify: `src/providers/claude/errors.mjs`
- Modify: `tests/claude/helpers/fake-claude-cli.mjs`
- Modify: `tests/claude/lifecycle.test.mjs`
- Modify: `tests/claude/runtime-v2.test.mjs`
- Modify: `tests/claude/spawn-invocation.test.mjs`

**Red-green steps:**

- [ ] Add a fake child that emits two result events without exiting.
- [ ] Assert first result becomes awaiting-input and does not kill the child.
- [ ] Assert `send` writes exactly one second user message.
- [ ] Assert response/events are bound to the correct turn.
- [ ] Assert busy, limit, terminal, and non-requested send errors.
- [ ] Assert graceful close and active-turn close behavior.
- [ ] Assert both close/deadline linearization orders and single finalization.
- [ ] Assert no-argument shutdown from open, waiting-permission, and
      awaiting-input produces cancelled/accepted-false and releases every session.
- [ ] Assert immutable timeout, cancel, malformed events, later identity mismatch, and unexpected idle exit.
- [ ] Assert idle awaiting-input reaches the absolute deadline and finalizes/releases once.
- [ ] Assert worker baseline/final observation counts.
- [ ] Implement the smallest state-machine changes.
- [ ] Run all Claude focused tests.

**Commit boundary:** `feat(claude): support turn-bounded stream-json continuation`

**Completion evidence:** not run.

### Task 5: Implement Grok same-session continuation

**Status:** pending

**Depends on:** Task 2 Grok go and Task 3.

**Produces:** repeated ACP prompts on one exact native session with one final intake.

**Files:**

- Modify: `src/providers/grok/index.mjs`
- Modify: `tests/grok/provider.test.mjs`

**Red-green steps:**

- [ ] Add fake transport tests for two prompts on one session ID.
- [ ] Assert prompt 1 does not begin finalization.
- [ ] Assert `send` issues prompt 2 only at a boundary.
- [ ] Assert per-turn output/redaction separation.
- [ ] Assert allowed permission restores running and wrong-session permission fails.
- [ ] Assert cancel and close are each sent/closed once.
- [ ] Assert both close/deadline linearization orders and no-argument shutdown
      from open, waiting-permission, and awaiting-input as cancelled/accepted-false.
- [ ] Assert timeout is based on remaining total deadline.
- [ ] Assert idle awaiting-input reaches the absolute deadline and finalizes/releases once.
- [ ] Assert worker observation and intake happen once.
- [ ] Implement the smallest provider-local lifecycle changes.
- [ ] Run `node --test tests/grok/provider.test.mjs`.

**Commit boundary:** `feat(grok): support turn-bounded ACP continuation`

**Completion evidence:** not run.

### Task 6: Update MCP, health, and doctor capability evidence

**Status:** pending

**Depends on:** Tasks 3–5.

**Produces:** honest public capability discovery and native two-turn proof.

**Files:**

- Modify: `src/mcp/server.mjs`
- Modify: `src/doctor/index.mjs`
- Modify: `src/shared/native-canary.mjs` if required by the existing canary architecture
- Modify: `src/providers/claude/index.mjs`
- Modify: `src/providers/grok/index.mjs`
- Modify: `tests/core/mcp-server.test.mjs`
- Modify: `tests/core/doctor.test.mjs`
- Modify: `tests/core/native-canary.test.mjs`
- Modify: `tests/claude/health.test.mjs`
- Modify: `tests/grok/provider.test.mjs`

**Red-green steps:**

- [ ] Update send tool descriptions and route tests.
- [ ] Add MCP process-shutdown tests for both no-argument provider close
      overloads, including awaiting-input never becoming completed/accepted.
- [ ] Add MCP schema `maxLength:16384` early rejection and provider-runtime
      tests for empty/control input, byte boundary, multibyte UTF-8 overflow,
      and exact request digest.
- [ ] Add health tests for conditional continuation semantics.
- [ ] Add a two-turn readonly canary mode for each proven provider.
- [ ] Assert exact model, same native session, zero inherited MCP, and no file changes.
- [ ] Assert a one-turn-only provider remains healthy for proven operations but
      reports `send` unsupported in its dynamic capabilities.
- [ ] Assert mixed Claude/Grok continuation proof is represented independently.
- [ ] Assert a maximum-size legal collaborative snapshot, including its wrapper,
      round-trips through MCP text summarization without becoming a truncation stub.
- [ ] Run focused MCP, doctor, health, and canary tests.

**Commit boundary:** `feat(health): attest native continuation capability`

**Completion evidence:** not run.

### Task 7: Implement the live RoutingEngine

**Status:** pending

**Depends on:** Tasks 0–6.

**Produces:** one deep route-resolution module for provider/model/role/quota
selection from current capability evidence, with exact identity frozen only
after selection and recovered quota buckets re-admitted automatically.

**Files:**

- Create: `src/routing/index.mjs`
- Create: `src/routing/model-catalog.mjs`
- Create: `src/routing/quota-catalog.mjs`
- Create: `src/routing/quota-adapters.mjs`
- Create: `src/routing/task-router.mjs`
- Create: `src/routing/evidence-ledger.mjs`
- Create: `src/routing/availability-store.mjs`
- Create: `schemas/model-catalog.schema.json`
- Create: `schemas/provider-availability.schema.json`
- Create: `schemas/route-decision.schema.json`
- Create: `tests/core/model-catalog.test.mjs`
- Create: `tests/core/quota-catalog.test.mjs`
- Create: `tests/core/quota-reentry.test.mjs`
- Create: `tests/core/task-router.test.mjs`
- Create: `tests/core/routing-evidence.test.mjs`
- Modify: `src/providers/claude/index.mjs`
- Modify: `src/providers/grok/index.mjs`
- Modify: `src/mcp/server.mjs`
- Modify: `src/doctor/index.mjs`

**Red-green steps:**

- [ ] Prove the source contains no permanent task-to-provider/model binding.
- [ ] Add Claude alias-probe fixtures that resolve and attest exact identities.
- [ ] Add Grok `models` discovery fixtures for additions/removals and malformed output.
- [ ] Add Skill/router fixtures where Codex host or native-worker model evidence
      is supplied by the host capability; absent evidence remains `unknown` and
      is never inferred from the separate CLI binary.
- [ ] Test candidate lifecycle: candidate, verified, degraded, deprecated, unavailable.
- [ ] Test hard capability/entitlement/health/context eligibility before ranking.
- [ ] Test quota states `unknown`, `available`, `low`, `exhausted`, `cooldown`,
      and `probing`, including bucket/reset identity and bounded evidence.
- [ ] Test Claude stream-json reset metadata, Grok capability-probed ACP billing,
      host-feed freshness, method-not-found, malformed evidence, and no credential access.
- [ ] Test `low` suppresses every automatic new session/turn and only a current
      explicit user override may spend its reserve; `exhausted`/`cooldown`
      remove the provider before spawn.
- [ ] Test reset-time and successful-probe re-entry, failed-probe backoff, one
      probe per invocation, compare-and-swap cache updates, and no daemon/timer.
- [ ] Test a quota failure after stale preflight updates the remaining route pool
      immediately without rewriting the already-failed session identity.
- [ ] Test newest-suitable selection for frontier, balanced, and fast quality floors.
- [ ] Test bounded exploration and the ten-task eligible-provider starvation rule.
- [ ] Test exact `model_catalog_digest`, `quota_snapshot_digest`, and
      `route_decision_digest` packet binding.
- [ ] Test the rolling ledger contains only bounded metrics for at most 50 nodes and no prompts/responses.
- [ ] Test a pre-spawn rejected candidate produces a visible next route while a live session never changes identity.
- [ ] Run all new routing tests plus provider health tests.

**Commit boundary:** `feat(routing): select live quota-eligible agent models`

**Completion evidence:** not run.

### Task 8: Implement compatible automatic provider updates

**Status:** pending

**Depends on:** Task 7 and explicit approval of executable update behavior.

**Produces:** automatic stable-channel Claude/Grok updates with compatibility
gates/rollback, plus an honest pre-launch Codex CLI bootstrap boundary.

**Files:**

- Create: `src/updates/index.mjs`
- Create: `src/updates/coordinator.mjs`
- Create: `src/updates/provider-registry.mjs`
- Create: `src/updates/activation-store.mjs`
- Create: `schemas/provider-update-state.schema.json`
- Create: `scripts/agent-team-bootstrap.mjs`
- Create: `tests/core/provider-updates.test.mjs`
- Create: `tests/core/provider-update-rollback.test.mjs`
- Create: `tests/core/agent-team-bootstrap.test.mjs`
- Modify: `scripts/agent-team.mjs`
- Modify: `src/mcp/server.mjs`
- Modify: `src/doctor/index.mjs`
- Modify: provider health/native-canary tests

**Red-green steps:**

- [ ] Detect install method, exact executable path/hash, installed/latest stable versions, and path shadowing without installing.
- [ ] Run one bounded remote check per top-level Team invocation, deduplicate it
      across that task, and recheck local executable identity on every provider spawn.
- [ ] Prove an update cannot start with any provider session retained or an update lease already held.
- [ ] Prove the plugin is the sole activator and a legacy/global checker cannot race an installation.
- [ ] Prove plugin-owned quota probes share the provider process lease; an
      external CodexBar-style process is detected and waited out without kill,
      reconfiguration, or a false exclusivity claim.
- [ ] Prove full automatic activation stays disabled until the separately
      authorized native/global auto-updater migration is verified.
- [ ] Use argv arrays only; never a shell string, curl pipe, floating worker updater, or credential-bearing command.
- [ ] Simulate exact Claude and Grok successful update transactions through compatibility tests and native canaries.
- [ ] Simulate install failure, help/protocol drift, model disappearance, canary failure, and activation-store failure.
- [ ] In every failure, reinstall the exact prior version, verify rollback health, and preserve a sanitized `adapter_update_required` record.
- [ ] Detect a provider-native background update on the next invocation and gate it before task spawn.
- [ ] Prove provider A can continue on its verified version while provider B update fails.
- [ ] Test `agent-team bootstrap` updates Codex CLI before launch and never claims to update/restart the active Desktop process.
- [ ] Run routing, updater, full plugin, validation, and dual native canary suites.

**Commit boundary:** `feat(updates): auto-activate compatible provider releases`

**Completion evidence:** not run.

### Task 9: Update provider contract, Skills, and project Team policy

**Status:** pending

**Depends on:** Tasks 3–8 and explicit approval of behavior-shaping text changes.

**Produces:** one-task-in, team-plan-out behavior using project Team mode, real
send, live model/quota routing, compatible automatic updates, bounded
workspace/derived-state usage, and Codex acceptance.

**Files:**

- Modify: `docs/contracts/provider-adapter.md`
- Create: `docs/contracts/routing-availability-and-updates.md`
- Create: `docs/contracts/workspace-and-derived-state.md`
- Modify: `skills/delegate-external-workers/SKILL.md`
- Modify: `skills/orchestrating-multi-agent-development/SKILL.md`
- Modify: `skills/repository-command-gateway/SKILL.md`
- Modify: `skills/grok-consult/SKILL.md` if continuation applies to its operation
- Modify: `AGENTS.md` only for the approved project Team contract wording
- Modify: `README.md`
- Modify: `README.en.md`
- Modify: `tests/core/skills.test.mjs`
- Modify: `tests/unit/public-contract.test.mjs`
- Modify: relevant plugin-manifest behavior tests

**Red-green steps:**

- [ ] Replace tests that accidentally pin “continuable false” with explicit truth-table assertions.
- [ ] Replace “send always rejects” Skill pins with turn-boundary rules.
- [ ] Add behavior tests for tiny direct, L2 builder+reviewer, L3 blind design+cross-review, multi-writer ownership, and release-level review topology.
- [ ] Assert read-only lanes reuse the authorized checkout and do not create a
      worktree or project-local build root.
- [ ] Assert one writer session reuses one linked worktree and one stable
      derived-state slot across every turn and focused verification command.
- [ ] Assert the default heavy-verification concurrency is one, an explicitly
      justified route can raise it to two, and slot waiting never skips the
      immutable acceptance command or extends the deadline.
- [ ] Assert generated roots never enter `owned_paths`, accepted source
      contribution, or final worktree intake.
- [ ] Assert undeclared roots and frozen budget overflow produce visible
      `workspace_pollution`/`artifact_budget_exceeded` outcomes without
      automatic deletion, pruning, eviction, or hidden acceptance.
- [ ] Add Rust, Node, and one non-Rust/non-Node fixture proving the policy is
      ecosystem-neutral and does not require `sccache` or remote caching.
- [ ] Require a visible reason when an L2/L3 task stays direct-only.
- [ ] Add static tests for Team mode, no permanent provider/model roles,
      dynamic exact identity, quota removal/re-entry, update status, and Codex
      acceptance ownership.
- [ ] Update text with no hidden runtime or persistent scheduler claim.
- [ ] Run fresh samples for low quota, exhaustion, reset/re-entry, model
      retirement, compatible update, rollback, provider starvation exploration,
      and Codex host restart-required.

**Commit boundary:** `docs(workflow): enable adaptive native agent teams`

**Completion evidence:** not run.

### Task 10: Run full automated and native verification

**Status:** pending

**Depends on:** Tasks 0–9.

**Produces:** release-candidate evidence before the provider-neutral benchmark.

**Verification:**

- [ ] `npm test`
- [ ] `npm run validate:plugin`
- [ ] focused contract/provider/routing/updater tests repeated from a clean process
- [ ] every currently routable Claude quality tier resolves to an exact identity and passes the required native canary
- [ ] every currently routable Grok quality tier resolves to an exact identity and passes the required native canary
- [ ] Codex root/native-worker model evidence comes from the active host
      capability when exposed, not a hard-coded or unrelated CLI model
- [ ] deterministic quota fixtures prove low-reserve routing, exhausted removal,
      reset re-entry, stale-preflight failure handling, and unknown-not-exhausted;
      live canaries must not deliberately drain a subscription
- [ ] compatible update activates; incompatible update rolls back; both leave no active sessions or leases
- [ ] read-only canaries prove zero file changes
- [ ] worker fixture canaries prove owned-only changes and one final intake
- [ ] read-only canaries prove zero new worktrees and zero undeclared
      project-local generated roots
- [ ] writer fixture canaries prove repeated turns/focused checks reuse one
      linked worktree and a bounded stable artifact slot
- [ ] two requested heavy checks never exceed the recorded slot limit, and the
      final full suite runs once on the exact integrated tree using the declared
      cache policy
- [ ] one deliberate cold release verification passes independently of warm
      development caches and its bytes/time are reported separately
- [ ] independent review finds zero Critical or Important issues

**Commit boundary:** no new behavior; fixes require returning to the owning task.

**Completion evidence:** not run.

### Task 11: Execute the provider-neutral 9–12 matched-pair benchmark

**Status:** pending

**Depends on:** Task 10. Disposable fixtures require no application product.
Any real repository used for dogfooding requires its own current Team contract;
it is optional and never a release dependency by name.

**Produces:** product evidence for go, revise, or rollback.

**Files:**

- Create: `docs/benchmarks/2026-08-v0.5-collaboration-protocol.md`
- Create: `docs/benchmarks/2026-08-v0.5-collaboration-results.md`
- Optional create: `scripts/benchmark-metrics-from-results.mjs` that reads bounded result JSON and writes no database

**Red-green steps:**

- [ ] Generate reproducible fixture repositories/tasks for the sample in `10.1`.
- [ ] Freeze identical acceptance commands, ownership, base facts, provider entitlement snapshot, and quality floors for each pair.
- [ ] Freeze the same artifact policy/cache-temperature stratum, artifact byte
      budget, artifact-noise floor, and heavy-verification slot count for both
      arms of every pair; clean source state never implies an unrecorded cold
      cache.
- [ ] Store every route decision, model/quota catalog digest, provider version,
      update state, task/result artifact, cold-build count, generated-root
      count/bytes, and cost evidence beside the pair.
- [ ] Run the v0.4 control workflow and the v0.5 adaptive Team workflow in clean isolated states.
- [ ] Include at least one compatible-update pair, one forced rollback pair, one
      newly discovered model exploration pair, and deterministic
      low→exhausted→reset/re-entry availability evidence without deliberately
      draining a real subscription.
- [ ] Codex independently verifies both arms.
- [ ] Compute the exact metrics and stop/go gates in `10`.
- [ ] Keep both arms’ retained evidence observable for seven calendar days after the last pair terminalizes.
- [ ] Obtain independent final review from two currently verified frontier-capable candidates on different providers; do not name them in advance.

**Commit boundary:** `docs(benchmark): record v0.5 collaboration results`

**Completion evidence:** not run.

### Task 12: Release v0.5 only after benchmark go

**Status:** pending

**Depends on:** all Task 11 full go gates and separately authorized publication.
`proxy_only` or `unavailable` blocks Task 12 and means v0.5 is not complete
under this baseline.

**Produces:** reviewed local package and, only with point-of-execution user authorization, published v0.5.

**Files:**

- Modify: package/release metadata
- Modify: release verification fixtures
- Inspect: exact `BASE..HEAD` diff and built artifact identity

**Verification:**

- [ ] version metadata changed only after benchmark go;
- [ ] full tests and plugin validation pass on exact release tree;
- [ ] live model catalog and provider versions are re-discovered rather than copied from the plan;
- [ ] update activation/rollback and dynamic native canaries re-run;
- [ ] Critical/Important reviews cleared;
- [ ] release asset checksums verified;
- [ ] active fresh MCP process attests the exact installed build;
- [ ] publication/push performed only under separate exact authorization.

**Commit boundary:** `release: codex-agent-team v0.5.0`

**Completion evidence:** not run.

---

## 10. Provider-neutral collaboration benchmark protocol

### 10.1 Sample

Use 9–12 real, acceptance-testable **matched pairs**. Each pair means one
control arm and one treatment arm, so the benchmark contains 18–24 arm runs. A pair
counts toward the sample only after both arms reach a recorded terminal state
or the frozen per-task deadline is recorded as a timeout.

| Count | Task class | Required evidence |
|---:|---|---|
| 2–3 | read-only architecture/interface review | frozen decision, evidence map, Codex acceptance |
| 2–3 | isolated backend implementation | owned paths, focused tests, diff review |
| 2–3 | isolated frontend/UI implementation or review | screenshots/tests where applicable, diff review |
| 2 | ambiguous multi-turn root-cause or specification refinement | at least two real follow-up turns |
| 1 | Claude/Grok blind disagreement and adjudication | independent round, cross-review round, Codex decision |

At least four pairs must use isolated worktree writers, at least four must be
read-only, and at least two must be L3/material tasks.

### 10.2 A/B arms

| Arm | Configuration |
|---|---|
| A: control | v0.4 behavior, one-shot `poll` or `restart-with-handoff`, per-task external trigger |
| B: treatment | project Team mode, `collaborative` profile where multi-turn is expected, same-session `send`, evidence-routed exact models |

Each matched pair uses:

- the same repository base SHA;
- the same objective;
- the same owned/frozen/forbidden paths;
- the same acceptance commands;
- the same Codex verifier;
- the same provider-entitlement/quota snapshot, task class, and quality floor;
- clean independent source worktrees/base state, the same predeclared artifact
  policy/cache-temperature stratum, byte budget, and artifact-noise floor in
  both arms, and a
  predeclared counterbalanced arm order across the sample;
- no reuse of the other arm’s answer.

The sample has two predeclared strata:

- at least four **continuation-isolation pairs** freeze the same provider and
  exact model in both arms, isolating same-session collaboration behavior;
- at least four **end-to-end adaptive pairs** let each arm apply its own routing
  policy from the same entitlement/health/quota snapshot, measuring the total
  effect of decomposition, dynamic model choice, quota eligibility,
  exploration, and multi-turn review.

Never average these strata into a claim that hides opposite outcomes; report
each stratum and the complete sample.

### 10.3 Metrics

| Metric | Definition | Source |
|---|---|---|
| Capped TTVR | accepted duration, or frozen task timeout for an unaccepted/failed/cancelled/timed-out arm | monotonic orchestrator timestamps and packet deadline |
| Accepted output rate | Codex-accepted nodes / all dispatched nodes that reached terminal, including failed, cancelled, protocol-failed, and timed-out nodes | route/result/intake |
| Accepted contribution share | accepted changed lines or accepted decision nodes attributable to each provider | diff and route record |
| Rework rate | nodes requiring a fresh replacement/restart after provider completion | route/session records |
| Turn efficiency | accepted nodes / provider turns | turn snapshots |
| Restart reduction | control fresh sessions vs treatment same-session turns | session IDs and turn index |
| Human re-prompts | user corrections needed after initial request | user interaction count |
| Poll overhead | polls, not-modified polls, bytes returned | `overhead` |
| Token/usage | official provider usage when available; otherwise mark unknown | account/provider evidence |
| Token proxy | response bytes plus bounded context bytes, clearly labeled proxy | packet/result summaries |
| Cost evidence class | `measured`, `proxy_only`, or `unavailable` for every matched pair and aggregate | usage/proxy evidence manifest |
| Model fidelity | exact packet model equals attested model | attestation |
| Routing freshness | selected catalog age, candidate count, newest-suitable decision, starvation/exploration events | route decision and catalog digest |
| Quota routing effectiveness | low/exhausted exclusions, avoided doomed dispatches, explicit reserve overrides, reset/re-entry latency, false exclusions, and quota probes that consumed a model turn | availability snapshot and route/result evidence |
| Update effectiveness | checks, updates found, compatible activations, rollbacks, added TTVR, and restart-required outcomes | update state/evidence digest |
| Outside-owned rate | outside-owned dispositions / worker nodes | worktree state |
| Source-workspace overhead | linked worktree count and allocated source bytes, excluding declared derived roots | Git worktree evidence and bounded filesystem measurement |
| Cold-build count | heavy verification commands that begin without a compatible warm slot | route/verification record |
| Artifact-root count | declared and undeclared generated roots created by each arm | before/after bounded root inventory |
| Artifact byte growth | allocated generated bytes after minus before for each arm | bounded declared-root measurement |
| Artifact amplification | treatment effective artifact growth / control effective artifact growth within the same cache-temperature stratum; both-zero is `1`, control-zero/treatment-positive is `+infinity`, and unknown/unattributable is `unavailable` | matched-pair artifact manifest |
| Defect-escape rate | independently accepted arm artifacts with at least one attributable defect within 7 days / all independently accepted arm artifacts | retained fixture/real-project issue and test evidence |

For pair `i` and arm `X`, define:

```text
T_iX = max(1 ms, accepted_at - dispatch_ready_at)  when independently accepted
T_iX = frozen_task_timeout                         otherwise
I_i  = 1 - (T_iB / T_iA)
```

The TTVR statistic is `median(I_i)` across every counted matched pair, not a
ratio of separate medians. The sensitivity calculation removes each pair once
in turn and recomputes the median; there is no subjective “extreme pair”
selection. Full go requires the complete-sample median to be at least `0.20`
and every leave-one-pair-out median to remain strictly above `0`.

Human re-prompts are user corrections after the frozen initial request and
before that arm’s acceptance/terminal deadline. They are reported per arm and
in aggregate, but are diagnostic in this 9–12-pair benchmark and cannot substitute
for the hard capped-TTVR gate.

Only matched pairs with the same predeclared artifact policy and cache-
temperature stratum contribute to the capped-TTVR claim. A clean source
worktree does not imply a cold cache. Every arm records its compatible slot
identity digest, cold-build count, generated-root count, allocated-byte delta,
and `artifact_noise_floor_bytes`. An undeclared generated root fails that arm.
The floor is frozen per cache-temperature stratum before either arm runs, is
identical for both arms, defaults to exactly `1,048,576` bytes, and may only be
predeclared lower; it cannot be raised after observing either arm. For pair `i`,
let `D_iX = max(0, after_bytes - before_bytes)` and effective growth
`E_iX = max(0, D_iX - artifact_noise_floor_bytes)`. Artifact amplification is
reported only when both raw byte deltas are attributable. Define
`artifact_amplification_i = 1` when both effective deltas are zero,
`+infinity` when effective control growth is zero and effective treatment
growth is positive, and `E_iB / E_iA` otherwise. An unknown/unattributable raw
delta remains `unavailable` and cannot be used as evidence of efficiency or
satisfy the build-capable go gate. These per-pair rules are the sole release
and stop-gate aggregation unit; a stratum sum, mean, or median must not replace
them.

For defect escape, multiple defects in one accepted arm count once in the rate,
while their individual severities remain recorded. Compute control and
treatment separately. A zero independently accepted-arm denominator fails the
full gate rather than producing a zero rate. Critical or Important treatment
defects remain zero-tolerance regardless of the rate comparison.

### 10.4 Provider utilization interpretation

The benchmark reports:

- number of nodes offered to each provider;
- number accepted;
- number rejected or replaced;
- turn count;
- time and nodes spent in each quota state, exhausted dispatches avoided, and
  recovered providers automatically re-admitted;
- usage percentage delta when official subscription surfaces expose it;
- accepted-value per usage unit where usage data exists.

The goal is not equal quota burn. The goal is to eliminate the current pattern where external subscriptions receive almost no valuable work while Codex carries all implementation and review.
Account percentage deltas are utilization diagnostics only. They never count
as measured token/cost evidence because background subscription usage and the
provider’s percentage denominator may be unknown.

### 10.5 Cost evidence classes

Every arm has a usage-evidence manifest containing provider, exact model,
official metric name, unit, session/task identity when exposed, before/after
counter or provider-reported value, timestamps, exclusive measurement window,
concurrent-use statement, value, and evidence digest. It never contains account
credentials. A before/after account counter is attributable only when the
window is exclusive and no concurrent usage occurred; native per-session usage
does not require an exclusive account window.

Every benchmark result then declares exactly one class:

- `measured`: both arms of every included pair have attributable official usage
  in a genuinely comparable unit. Raw token counts are comparable only for the
  same provider/exact-model pair; adaptive pairs with different models/providers
  require an official monetary, credit, or provider-normalized usage unit.
  Compute within each comparison-unit and benchmark stratum:

  ```text
  cost_per_accepted_X = sum(usage of every dispatched arm X) /
                        count(independently accepted arm X)
  cost_ratio = cost_per_accepted_B / cost_per_accepted_A
  ```

  Do not average pair ratios. A zero accepted-node denominator is infinity and
  fails the gate. Incompatible units are never summed; every stratum must
  independently be at most `1.15`. The aggregate class is `measured` only when
  every required stratum meets these attribution rules.
- `proxy_only`: official usage is unavailable, but the predeclared response
  bytes plus bounded context-bytes proxy exists for every arm. Apply the same
  sum-then-divide, zero-denominator, and per-stratum `1.15` rules to the proxy,
  but the actual token hypothesis remains unverified.
- `unavailable`: neither comparable official usage nor a valid paired proxy is
  available. The cost hypothesis is inconclusive.

Only `measured` can satisfy the full release gate. `proxy_only` or `unavailable`
can produce at most a provisional go: code may be retained, but collaborative
mode must not become the default, Task 12 remains blocked, and v0.5 cannot be
declared complete under this baseline.

### 10.6 Go gates

All must pass:

1. `npm test` and plugin validation are green.
2. Both routed providers pass native two-turn canaries for every model tier the
   benchmark actually routes; packet exact identity equals provider attestation.
3. At least 9 provider-neutral matched pairs have both arms recorded terminal or timed out.
4. Complete-sample median capped-TTVR improvement is at least 20%, and every
   leave-one-pair-out median remains strictly positive.
5. Treatment accepted-output rate is at least 75%, is not worse than control,
   and includes at least two independently accepted Claude contributions and
   two independently accepted Grok contributions.
6. Aggregate cost evidence is `measured`, every comparison-unit/benchmark stratum has
   nonzero accepted denominators, and each treatment/control cost ratio is at
   most 1.15.
7. No outside-owned escape, credential exposure, hidden fallback, or terminal/continuable contradiction occurs.
8. Critical and Important review findings are zero.
9. The seven-day observation window after the final matched pair is complete;
    treatment defect-escape rate is no worse than control, with no unresolved
    Critical or Important defect attributable to an accepted treatment output.
10. Static tests find no permanent task-to-provider/model map; at least one
    catalog refresh and one bounded underused-provider/model exploration route
    are evidenced.
11. Deterministic evidence proves `low` automatic exclusion/explicit reserve
    override behavior, exhausted-provider
    removal, reset/recovery re-entry, stale-preflight correction, and
    `unknown` never being fabricated as exhausted; quota checks consume zero
    model turns when the provider exposes a status surface.
12. A compatible provider update activates automatically and an incompatible
    candidate rolls back to an independently healthy exact prior identity; no
    update occurs with an active session.
13. Codex CLI/Desktop host identity and restart-required behavior are reported
    without claiming an in-process host replacement.
14. Every build-capable pair has matched cache-temperature evidence, creates no
    undeclared generated root, never creates a per-turn/per-command cold root,
    respects its frozen artifact byte budget, and shows no treatment artifact
    amplification above 2.0. The complete sample reports both source-worktree
    overhead and derived-state growth separately. `+infinity` is above 2.0;
    `unavailable` cannot satisfy this gate.

### 10.7 Stop gates

Stop the benchmark immediately if:

- intake accepts an outside-owned change;
- two sessions exhibit terminal/continuable contradiction;
- three same-class protocol failures occur on one provider;
- exact model attestation drifts;
- same-session continuation loses or cross-contaminates turn context;
- after at least three completed matched pairs in one comparable-unit/benchmark
  stratum, its comparable measured or proxy treatment cost-per-accepted-node
  exceeds 2× control; there is no TTVR or quality exception to this stop;
- provider quota/auth failure is reported as success;
- an exhausted/cooldown provider receives a new normal task, a missing/stale
  telemetry source is fabricated as exhaustion, or reset evidence fails to
  re-admit an otherwise healthy provider;
- an update changes an executable while a session is active, lacks exact
  rollback, or leaves neither candidate nor prior provider identity healthy;
- a newly discovered/unverified model receives write ownership;
- the worktree cannot be stably observed after terminalization.
- a read-only lane creates an undeclared project-local build root, any lane
  creates a new cold root per turn/command, or generated state enters worker
  `owned_paths`/accepted source contribution;
- a frozen artifact budget is exceeded; or, after at least three build-capable
  pairs have completed in one matched cache-temperature stratum, any completed
  pair in that stratum has `artifact_amplification_i > 2.0` or `+infinity`.
  This stop uses the same per-pair formula and frozen noise floor as go gate 14;
  it never substitutes a stratum sum, mean, or median. `unavailable` blocks
  final go but is not by itself an immediate stop;
- heavy verification exceeds its recorded slot limit, or a final result is
  accepted after verification was skipped while waiting for a slot.

### 10.8 Rollback

The primary rollback is behavioral:

1. stop issuing `continuation:"send"`;
2. stop selecting `collaborative`;
3. retain legacy packets and one-shot adapters;
4. disable automatic activation while retaining read-only update discovery;
5. disable proactive quota exclusion while retaining typed terminal quota
   failures and read-only availability evidence;
6. freeze routing to the last verified model catalog without hard-coding it in source;
7. return Team mode Skills to direct Codex plus explicit one-shot review;
8. preserve benchmark/update/quota evidence and failed worktrees;
9. do not delete or hide failure data.

Because the capability is packet-opt-in, legacy v0.4-shaped tasks remain usable even if provider continuation is disabled.

---

## 11. Review and verification matrix

### 11.1 Contract compatibility

- packet v1 unchanged;
- packet v2 unchanged;
- packet v3 without collaborative/send unchanged;
- packet v3 collaborative/send schema-valid;
- legacy continuation diagnostic remains exact where applicable;
- result-v3 without turn remains valid for one-shot sessions;
- result-v3 with turn validates;
- legacy result-v2 strict validation rejects a snapshot containing turn;
- terminal/continuable/turn truth table exhaustively tested;
- packet digest changes when profile, continuation, or turn-related packet content changes.

### 11.2 Concurrency

- one active turn per session;
- two concurrent sends: at most one provider write;
- send/cancel race has deterministic accepted order;
- close/send race cannot silently discard an accepted turn;
- close/timeout race follows the monotonic atomic terminalization rule in both orders;
- revision monotonic across turns;
- long-poll waiter wakes on turn boundary;
- cursor overrun returns reset-required and recoverable latest snapshot;
- timeout cannot be reset by send or activity.
- both providers enforce the absolute deadline while idle at awaiting-input;
- boundary close returns only a settled terminal snapshot after one finalization.

### 11.3 Provider identity

- exact model passed to native CLI;
- exact model attested;
- model mismatch fails;
- cwd/worktree stable across turns;
- MCP set stable across turns;
- inherited MCP count remains zero;
- native session identity stable;
- no provider/model fallback.

### 11.4 Worker acceptance

- baseline once;
- writer lease retained across turns;
- intake pending between turns;
- final observation once;
- owned-only changes accepted;
- outside-owned changes rejected/quarantined;
- unstable observation rejected/quarantined;
- cancel/timeout partial work preserved with evidence;
- provider response alone never sets accepted.

### 11.5 Failure handling

- authentication;
- balance exhausted;
- quota exhausted;
- rate limited;
- budget timeout;
- transport;
- protocol;
- permission;
- unexpected clean exit;
- malformed output;
- oversized output;
- empty/control and oversized follow-up input, including multibyte UTF-8 cases;
- active-turn close;
- maximum-turn terminalization and later `terminal_session`;
- terminal send;
- no-continuation packet send.

### 11.6 Dynamic routing, quota, and update lifecycle

- top-level invocation performs one bounded current-version/model/quota refresh;
- concurrent nodes share one model/quota catalog and update result;
- local executable identity is rechecked before every spawn;
- newest unsuitable or unverified model is rejected before ranking;
- newest verified suitable model is selected without a source-code model map;
- exact catalog/route digests bind the packet and result evidence;
- provider/model starvation triggers read-only exploration, never automatic write ownership;
- low quota exits automatic routing and only a current explicit override may spend the reserve;
- exhausted/cooldown quota removes a provider before spawn;
- reset/official recovery evidence re-admits it on the next invocation;
- unknown/stale evidence never fabricates exhaustion, and a post-spawn quota
  failure immediately updates the remaining route pool;
- quota probes and provider updates share one process lease and cannot race;
- update waits for zero sessions and one exclusive update lease;
- compatible update passes tests/canaries and activates once;
- incompatible update rolls back the exact prior executable and health;
- provider-native background update is re-gated on next invocation;
- update check failure keeps only the last proven active identity and stays visible;
- Codex bootstrap updates only before launch; Desktop host reports restart-required.

### 11.7 Behavior-shaping samples

Run six fresh-process samples:

1. tiny task stays direct Codex;
2. architecture task routes the current newest verified frontier candidate and
   freezes its provider-reported exact identity;
3. blind Claude/Grok review receives no peer first-round conclusion;
4. bounded worker plus independent reviewer use disjoint ownership;
5. a low→exhausted→reset/re-entry fixture removes and automatically restores a
   provider without a daemon or credential access;
6. post-spawn quota failure, model retirement, and provider update rollback each
   produce a visible new route decision and no live-session fallback.

### 11.8 Workspace and derived-state economy

- read-only reasoning reuses the authorized checkout and creates neither a
  linked worktree nor an undeclared project-local generated root;
- concurrent disjoint writers receive distinct linked worktrees, while every
  turn in one session keeps the same exact worktree;
- repeated focused verification with the same compatibility digest reuses a
  bounded stable slot instead of creating a per-command root;
- default heavy-verification concurrency never exceeds one, and an explicitly
  justified two-slot fixture never exceeds two;
- waiting for a heavy slot consumes the existing deadline and cannot turn a
  skipped acceptance command into success;
- generated roots remain outside owned source paths and acceptance/intake
  attribution; a deliberate generated file in an owned path is rejected;
- undeclared root creation yields `workspace_pollution`, and frozen byte-budget
  overflow yields `artifact_budget_exceeded`; both preserve evidence and
  perform no automatic cleanup;
- Rust, Node, and one additional ecosystem fixture resolve through the same
  policy without a mandatory compiler-cache or remote-cache dependency;
- final verification runs once on the exact integrated tree using the declared
  compatible slot, followed by one separately reported deliberate cold release
  proof;
- a benchmark pair missing matched cache-temperature/root/byte/noise-floor evidence cannot
  enter the TTVR or artifact-efficiency go claims.

---

## 12. Known ambiguities resolved by this document

| Issue | Decision |
|---|---|
| New workbench required? | No. Codex plus the plugin is the workbench. |
| TeamRun required in v0.5? | No; benchmark evidence may justify it later. |
| New public runtime facade? | No; keep seven provider methods. |
| Packet version 4? | No; additive packet-v3 change. |
| Result version 3? | Yes; the closed v2 schema cannot compatibly accept `turn`. |
| New `awaiting_input` session status? | No; use orthogonal `turn.state`. |
| Session timeout above 1800 s? | No for v0.5. |
| Concurrent turns per session? | No. |
| Message queue? | No. |
| Automatic retry/fallback? | No hidden live-session fallback; visible bounded pre-spawn rerouting is allowed. |
| Project authorization runtime store? | No. Workflow policy only. |
| Fixed task-to-model map? | No. Resolve the newest verified suitable candidate at dispatch. |
| Exact model identity? | Yes, but only after live discovery; freeze it for that session. |
| New model automatically routable? | Only after entitlement, compatibility, and native capability proof. |
| Near-empty provider quota? | Mark `low` and remove it from automatic routing; only a current explicit user override may spend the reserve. |
| Exhausted provider quota? | Remove its quota bucket from the candidate pool before spawn. |
| Quota later recovers? | At reset/next-probe time, automatically re-admit it after native status or one minimal successful probe. |
| Missing quota telemetry? | Keep state `unknown`; never pretend it is exhausted or scrape credentials/cookies. |
| Quota monitor daemon? | No. Refresh at invocation/spawn boundaries and learn from typed provider events/results. |
| Claude/Grok runtime auto-update? | Yes between sessions, with tests, canaries, atomic activation, and exact rollback. |
| Running Codex Desktop self-update? | No plugin can replace its host; the app updater/restart owns activation. |
| Per-turn worktree intake? | No; final only. |
| Same directory for every Agent? | Read-only lanes share the authorized checkout; only simultaneous disjoint writers receive linked worktrees. |
| Per-worktree/private build directory? | No as a default. Source isolation and derived-state isolation are separate; compatible stable artifact slots are reused. |
| New worktree/cache per turn or test? | No. One writer session keeps one worktree, and ordinary verification reuses a bounded slot. |
| Automatic cache/worktree cleanup? | No. v0.5 prevents unbounded creation and reports exact evidence; deletion remains separately authorized. |
| Heavy build concurrency? | One by default; at most two only with an explicit route record, independent slots, host headroom, and measured value. |
| Hermes A2A in v0.5? | No; gated after benchmark go. |
| Herdr/Orca dependency? | No. |

---

## 13. Future Hermes A2A gate

Hermes is reconsidered only when all conditions hold:

1. v0.5 provider-neutral collaboration benchmark reaches go.
2. Claude and Grok turn-bounded continuation remains stable for one release cycle.
3. Hermes is treated as another provider transport, not an orchestrator replacement.
4. Provider enum, attestation, health, native canary, packet identity, handoff, and cancel semantics have a reviewed additive design.
5. Hermes’s remote cancel limitations are represented honestly; cancel requested is not claimed as remote termination.
6. The A2A adapter satisfies the same seven-method provider contract or proves with implementation evidence why the contract must change.

The first Hermes scope may include outbound task/send/poll/result mapping. It does not include exposing Claude/Grok as inbound A2A servers, automatic fan-out, a daemon, or a second scheduler.

---

## 14. Design and review record

The decision was produced through deliberately different design passes:

- a minimal-session interface proposed replacing the public lifecycle with two
  entry points;
- a maximum-flexibility pass proposed a provider-neutral runtime facade;
- a Codex-common-path pass proposed a six-tool TeamRun module;
- direct source inspection showed that the frozen seven-method adapter already
  contains the required `send` seam, so all three new facades were rejected for
  v0.5 as unnecessary migration and orchestration surface.

The initial plan candidate with SHA-256
`c0fb1c61fdb5dcec1d34636ce23cb98f14f96362f7bd493986eb1a76405ef3b4`
received independent exact-model reviews from Claude Fable 5 and Grok 4.5.
They reported zero Critical findings and nine Important findings in total. The
revisions fixed the exact adapter interface, static/runtime continuation truth,
Claude no-go gate, input/output bounds, idle deadline, close/finalization,
failure recovery, benchmark-cost evidence, and TTVR sensitivity.

Three independent local closure audits then checked the final contract,
provider lifecycle, common-path task ordering, and benchmark math. The reviewed
candidate SHA-256
`df61c9e9a831358ad5a19679c2d99dcd71a80dd6a937e334f4cd8c2dd7b92405`
closed at zero Critical and zero Important findings. The delivery response must
record the post-documentation SHA-256 so implementation can bind the exact
approved artifact rather than either earlier candidate.

Those reviews prove the continuation/session core only. The later user-directed
removal of a named application benchmark and addition of live model routing,
dynamic quota removal/re-entry, and compatible automatic updates supersede the
old route/benchmark portions. Task 10 therefore requires fresh independent review of the final routing/updater
implementation and benchmark protocol; the historical zero-finding result must
not be misrepresented as review of code that did not yet exist.

---

## 15. Completion definition

v0.5 is complete only when:

- every Task 0–10 test and native canary passes;
- the provider-neutral benchmark completes at least 9 matched pairs with both arms terminal or
  recorded at the frozen timeout;
- every go gate passes and no stop gate occurred;
- every routed model comes from a fresh bound catalog and its exact identity is attested;
- exhausted/cooldown/low providers leave the automatic candidate pool, low
  providers preserve their configured reserve for explicit override, recovered providers re-enter automatically, and
  unknown telemetry never becomes fabricated exhaustion;
- compatible Claude/Grok updates activate automatically, incompatible updates
  roll back automatically, and the Codex host boundary is reported honestly;
- read-only lanes create no duplicate source checkout or undeclared generated
  root; writer sessions reuse one exact worktree and bounded stable artifact
  slots; heavy verification respects its recorded limit; the benchmark reports
  matched cache temperature, cold-build count, source-worktree overhead,
  generated-root count, and artifact-byte growth without per-turn cold roots;
- treatment accepted-output rate is at least 75%, and Claude and Grok each have
  at least two independently accepted contributions;
- the seven-day defect-escape observation gate is complete;
- no Critical or Important review finding remains;
- the final document/result records real measured limitations;
- release metadata is changed only after the benchmark decision;
- publication, if desired, is separately authorized and verified.

Approval of this document authorizes it as the implementation baseline. It does not itself authorize implementation, modification of an unrelated application repository, global configuration changes, publication, deployment, or destructive cleanup.
