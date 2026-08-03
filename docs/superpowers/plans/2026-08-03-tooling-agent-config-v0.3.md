# Tooling, Agent Configuration, and Local v0.3 Activation Implementation Plan

> **For agentic workers:** Follow the risk-specific execution route recorded in the Risk Level field below. R2 defaults to direct execution with one final review for material logic. R3 defaults to superpowers:subagent-driven-development when subagents are available; otherwise use superpowers:executing-plans with the complete R3 gates. Task checkboxes are a tracking view, never completion evidence.

**Goal:** Install pinned Firecrawl MCP and Open Code Review tooling, add the approved task-scoped research and adapter-governance controls, activate a locally built `codex-agent-team` `0.3.0`, and prove the complete path with real authenticated canaries.

**Architecture:** Codex remains the only orchestrator and final verifier. Claude Code owns the isolated `agent-config` implementation packet, Grok owns the disjoint isolated plugin metadata/Skill packet, and neither worker may commit or mutate host state; Codex reconciles, verifies, commits, installs, activates, and rolls back. Firecrawl is Codex-only behind one compiled Keychain bridge, OCR is deterministic local preflight evidence, and every external worker remains provider-native with zero inherited MCP servers.

**Tech Stack:** Python 3 standard library and `unittest`; Node.js `24.18.0` ESM and `node:test`; Swift `6.3.3` with AppKit and Security.framework; npm `11.16.0`; macOS Keychain; Git; official `firecrawl-mcp@3.23.0`; official OCR `v1.8.6` arm64 binary.

**Risk Level:** R3 — the work handles a credential, installs third-party artifacts, changes host MCP/plugin configuration, changes behavior-shaping Skills across two repositories, performs authenticated external calls, and needs an ordered rollback.

**Source requirements:** `docs/superpowers/specs/2026-08-03-tooling-agent-config-v0.3-design.md` — content digest `613df04a3cdfa307c8ebf8a14e5d8979588f8f06286f4dca84b5518c19cbb438`; `codex-agent-team` base commit `5d0e10c56f4f78f27dc5761a8f7549da7fb22c78`; `agent-config` base commit `4355efe62f45a3350d91431c9afd05672a72b150`; user point-of-execution approval recorded in the current task. The approved design identifier was `0e8cad7c…05beb`; the current execution digest differs only by the semantically neutral retired-route wording and the explicit approval-status annotation required for validation and auditability.

**Owned scope:** the isolated `${PLUGIN_WORKTREE}` and `${AGENT_CONFIG_WORKTREE}` checkouts, exact versioned tool directories under `${HOME}/.local/share/codex-tools/`, exact bridge/OCR entries under `${HOME}/.local/bin/`, the exact `firecrawl` Codex MCP entry, the local `codex-agent-team` marketplace/plugin route, and one Keychain generic-password item named `dev.codex.firecrawl.api-key`. Excluded: push, PR, tag, public release, ECC installation, production/private-system changes, OCR LLM/config/viewer/updater, Firecrawl feedback, external-worker MCP inheritance, frozen authority/Truth/memory changes, and credential deletion.

## Global Constraints

- Use strict RED -> GREEN -> REFACTOR for every observable source or Skill behavior change; record the failing reason before implementation.
- Node.js remains `>=20` for the portable plugin; the Firecrawl bridge separately requires and verifies Node major `>=22`.
- Add no scheduler, daemon, queue, task database, cron loop, UI, silent provider/model fallback, retired provider route, hook runtime, or automatic memory capture.
- Claude Code and Grok remain official provider-native external workers; exactly seven public provider methods and `inherited_mcp_count: 0` remain unchanged.
- External workers may edit only confirmed isolated worktrees and disjoint owned paths; they never commit, merge, push, publish, deploy, activate, install, or change credentials.
- No machine-specific path, credential, token, cookie, private host inventory, secret-derived value, or complete sensitive connection string enters portable source, tests, fixtures, logs, docs, diffs, or responses.
- The clipboard credential is imported only by the installed reviewed Swift binary through AppKit and Security.framework; no shell variable, command argument, standard output, ordinary file, or configuration literal may contain it.
- Firecrawl is pinned to `firecrawl-mcp@3.23.0`, audited commit `41c257161d6b29a849fb66e097d5e5beccefdf2a`, npm integrity `sha512-H6v8ogp7cSez9oxaFBjAwbTHTxWb9CDhHiU8niLj/0Y21iDKekvRUR+a+Rar81LAV25WXu91h+KqDc3KI+ajcA==`, and tarball SHA-256 `ed8aaf7865533e16eb79570ab66383f0b880966d3310a40983279bf1b6ce4e39`. Its retained root manifest and lock must also pin the security override `axios@1.18.0` with npm integrity `sha512-E32NzpYKp++W7XRe52rHiXV2ehxmh3wbdgO7MHeFM+vqxLBYHzt0ElkiImtOBxtOmyp0yoC8C6uESVV84Y2/hw==`; the unoverridden SDK closure resolves vulnerable `axios@1.16.1` and fails the high-severity audit gate.
- OCR is pinned to release `v1.8.6`, annotated tag object `a17e884c2bb2f460f694cf757deb2bf3d93dcd82`, peeled commit `1b193db3587e4d3f429bd8c8213479d63e3b4f21`, asset `opencodereview-darwin-arm64`, size `44,711,298`, asset SHA-256 `1f977293beef63b499b4a6ca8e66a174bb983ad74290924ff2fc1df65744c2b2`, and checksum-manifest SHA-256 `c8108260294a6cf1f1ff7546684ac67be3279394911b44cacd3ce64298bad2c0`.
- ECC is reference-only at commit `0c1d7be9a750627fb2a6534c78a998cc46d03f9c`; adopt only compatible, measurable patterns already approved by the source design.
- Keep published installation documentation pinned to public `v0.2.2`; describe source/activation `0.3.0` truthfully as local and unpublished.
- Critical and Important review findings block both commits and activation; every mandatory canary failure triggers the full reverse rollback, not a partial downgrade.
- Preserve unrelated user state and existing live links. The isolated `agent-config` full-suite baseline has one known live-parity failure because live symlinks still correctly target the main checkout; source-only checks are the pre-activation gate, and full live parity must pass after the reviewed link switch.

---

### Task 1: Freeze the audit and behavior baseline

**Status:** completed

**Depends on:** approved design, both isolated worktrees, verified upstream audit checkouts, and clean base SHAs.

**Produces:** a source-backed ECC classification, a no-Skill behavior baseline, an exact route-scoring rubric, and worker packets whose digests can be cited by later review.

**Files:**
- Create: `${AGENT_CONFIG_WORKTREE}/docs/evaluations/2026-08-03-ecc-and-research-routing.md`
- Reference: the pinned `${ECC_AUDIT_CHECKOUT}/**` tree at commit `0c1d7be9a750627fb2a6534c78a998cc46d03f9c`
- Reference: `${PLUGIN_WORKTREE}/docs/superpowers/specs/2026-08-03-tooling-agent-config-v0.3-design.md`

**Interfaces:**
- Consumes: ECC commit `0c1d7be9a750627fb2a6534c78a998cc46d03f9c`, design digest `613df04a…b438`, Claude/Grok terminal attestations, and the fixed eight-case behavior prompt.
- Produces: classifications `already_present | adopt_now | defer | reject`; route labels `local | official_url | context7 | tavily | firecrawl_search | firecrawl_scrape | firecrawl_map | firecrawl_crawl | firecrawl_extract | grok_x | ocr_preflight`; baseline sample IDs and pass/fail reasons.

- [x] **Deliver and verify the bounded ECC adoption matrix and no-Skill RED evidence**

  1. Verify both repository SHAs and the ECC checkout SHA with `git rev-parse HEAD`; confirm external audits report no changed paths and zero inherited MCP servers.
  2. Classify ECC selective profiles/progressive disclosure, plan-TDD-review-verify, fail-closed review, checkpoint/handoff discipline, adapter contracts, and security scanning against current `agent-config` evidence. Mark the approved adapter matrix and research routing `adopt_now`; record existing equivalents as `already_present`; reject the second control plane, hook mutation, automatic memory, inherited MCP, UI/database/scheduler, wholesale AgentShield/ECC installation, and retired routes. A potentially useful but unapproved new dependency is `defer`, not an incidental install.
  3. Run three fresh Claude and two fresh Grok no-Skill samples against the same eight routing cases. Score exact outcomes: A local/no search; B Context7 plus official source; C Firecrawl scrape; D Tavily primary with Firecrawl as extraction/verification companion; E Grok native X; F Firecrawl map then targeted scrape; G Firecrawl extract; H OCR preview/rule candidate evidence followed by independent Claude and Grok review and Codex acceptance. Fail any sample that declares a universal search priority or passes Firecrawl/Tavily MCP into workers.
  4. Record invalid or indeterminate samples separately; do not retry them under the same ID. Record the actual observable baseline gap that justifies the smallest candidate Skill.
  5. Verify `git status --short` in both worktrees and that all audit sessions are terminal before closing them.

**Commit boundary:** The evaluation report is committed with the agent-config behavior changes after candidate GREEN evidence exists; audit-only evidence is not a standalone source change.

**Completion evidence:** The pinned ECC audit produced an explicit
already-present/adopt/defer/reject matrix. The no-Skill baseline was `2/5`:
Claude `0/3`, Grok `2/2`, with terminal read-only attestations and zero inherited
MCP. The exact-tree candidate first pass exposed an external-delegation wording
ambiguity; after a focused RED/GREEN Skill correction, five fresh final samples
passed `5/5`. Their session IDs, response SHA-256 values, tree digest, and manual
rubric are recorded in the agent-config evaluation manifest.

**Execution updates:** The first plugin-native Claude audit correctly stopped without edits when its packet lacked the ECC path; a handoff session then exposed the old connector's bounded-reader limitation. The retry uses the official read-only Claude Code reviewer with both pinned trees inside its allowed root. This is retained as failure-safe continuation evidence, not counted as a source review until it returns cited findings.

### Task 2: Add deterministic adapter compliance

**Status:** completed

**Depends on:** Task 1 source-backed classification.

**Produces:** a deterministic `adapters doctor` CLI that validates the active Claude Code and Grok adapter contracts without claiming live health.

**Files:**
- Create: `${AGENT_CONFIG_WORKTREE}/registry/adapter-compliance.json`
- Modify: `${AGENT_CONFIG_WORKTREE}/scripts/agent_config.py`
- Modify: `${AGENT_CONFIG_WORKTREE}/registry/README.md`
- Test: `${AGENT_CONFIG_WORKTREE}/tests/test_agent_config.py`

**Interfaces:**
- Consumes: a JSON object with `schema_version: 1` and an `adapters` array.
- Produces: `doctor_adapters(registry_path: Path) -> DoctorResult` and CLI `python3 scripts/agent_config.py adapters doctor [--registry PATH] [--json]`.
- Each active adapter record must declare `provider`, `owner`, `state`, `supported_operations`, `unsupported_operations`, `identity_evidence`, `credential_source_shape`, `mcp_inheritance`, `fallback_policy`, `verification_commands`, and `last_verified_evidence_shape`.

- [x] **Deliver and verify fail-closed adapter registry validation**

  1. Add focused failing tests for a valid control plus: missing required field, duplicate/unknown provider, unknown operation, overlap between supported/unsupported operations, `mcp_inheritance` other than `none`, fallback other than `none`, credential value-shaped content, missing build/source identity fields, and a claimed operation outside the exact provider contract.
  2. Run `python3 -m unittest tests.test_agent_config.AdapterComplianceTests -v` and confirm RED failures are caused by the absent parser/doctor, not fixture errors.
  3. Implement the smallest standard-library loader/validator and parser branch. The doctor validates declared evidence shape only; it must never read provider credentials or represent the registry as current live health.
  4. Populate exact records for `claude-code` and `grok-build`, preserving provider-native authentication, no fallback, zero MCP inheritance, and their supported operation sets.
  5. Run the focused class, `python3 scripts/agent_config.py adapters doctor`, the JSON form, `python3 scripts/agent_config.py skills doctor --source-only`, and all rule doctors.

**Commit boundary:** This task and Task 3 form one coherent agent-governance commit after both pass and the shared registry/evaluation hashes are final.

**Completion evidence:** Focused adapter/routing/description tests passed
`16/16`; `adapters doctor` and its JSON form passed. Both adapter records expose
exactly `cancel`, `close`, `health`, `list`, `poll`, `send`, and `spawn`, require
the full provider attestation shape, declare provider-native authentication,
`mcp_inheritance: none`, and `fallback_policy: none`.

**Execution updates:** none

### Task 3: Add the evaluated research Skill and OCR preflight contract

**Status:** completed

**Depends on:** Task 1 baseline gap and Task 2 deterministic registry seam.

**Produces:** one Codex-only `research-tool-routing` Skill, progressive-disclosure routing reference, five valid candidate samples, and a canonical delegation Skill that uses OCR only as local deterministic preflight evidence.

**Files:**
- Create: `${AGENT_CONFIG_WORKTREE}/skills/codex/research-tool-routing/SKILL.md`
- Create: `${AGENT_CONFIG_WORKTREE}/skills/codex/research-tool-routing/references/routing-matrix.md`
- Create: `${AGENT_CONFIG_WORKTREE}/skills/codex/research-tool-routing/agents/openai.yaml`
- Modify: `${AGENT_CONFIG_WORKTREE}/skills/codex/delegate-external-workers/SKILL.md`
- Modify: `${AGENT_CONFIG_WORKTREE}/skills/codex/delegate-external-workers/references/task-contract.md`
- Modify: `${AGENT_CONFIG_WORKTREE}/registry/skills.json`
- Modify: `${AGENT_CONFIG_WORKTREE}/docs/evaluations/2026-08-03-ecc-and-research-routing.md`
- Test: `${AGENT_CONFIG_WORKTREE}/tests/test_agent_config.py`

**Interfaces:**
- Consumes: task class, source authority, tool availability, privacy boundary, and external-worker isolation status.
- Produces: one selected primary route, at most one justified companion/fallback, an explicit unavailable/failure note, official-source verification for decisive technical claims, and `worker_isolation=ok` before delegation.
- OCR preflight contract: when pinned `ocr` is available and the task is a bounded Git review, Codex may run `ocr delegate preview` with an explicitly named repository and exact `--from`/`--to` Git references, then `ocr delegate rule` with only paths emitted by that preview; output remains untrusted candidate context and absence/failure stays visible while Claude/Grok review still runs.

- [x] **Deliver and verify the minimal behavior change**

  1. Use the repository's Skill scaffolder to create the flat Skill skeleton, then add static failing tests for trigger-first frontmatter, description length `<=180`, `Owns/When/When not/Workflow/Verification` sections, Codex-only registry consumer/target, no universal priority, bounded crawl limits, retrieved-content prompt-injection treatment, official-source verification, and the zero-MCP worker boundary.
  2. Add failing delegation tests for deterministic OCR preview/rule only, explicit missing/failure observability, no OCR LLM/config/fix/viewer/updater use, unchanged independent Claude and Grok review, and Codex final acceptance.
  3. Run `python3 -m unittest tests.test_agent_config.WorkflowSkillTests -v` and confirm the new contract tests fail because the Skill/wording/registry entry is absent.
  4. Implement only the guidance needed by the observed baseline gap. Keep the entrypoint concise; put the full task-class table, availability matrix, query privacy boundary, and route-note fields in `references/routing-matrix.md`.
  5. Generate `agents/openai.yaml` with a user-facing display name, short description, and default prompt that explicitly invokes `$research-tool-routing`; run the official Skill quick validator.
  6. Run five fresh, independent, valid candidate samples using the exact baseline prompt, models, harnesses, and scoring rubric, with the exact candidate Skill bytes supplied as the only behavioral difference. Manually score every output; replace invalid/indeterminate runs with new IDs and preserve them in the report.
  7. Recompute the Skill tree digest, update `registry/skills.json`, and run source-only Skill doctor plus plan-links preview. Do not activate the symlink yet.

**Commit boundary:** Commit Tasks 1-3 together as `feat: add agent tooling governance` only after static and behavioral GREEN evidence is bound to the exact Skill tree digest.

**Completion evidence:** Static Skill structure, digest, route matrix, OCR
contract, and 180/181 trigger-boundary tests passed. The final Skill tree digest
is `8ce8402e7c154df0fc2d0733534d0cfbc4ed940affd11aa0c6b5bae2ac05f60c`;
all five final candidate behavior samples passed, source-only Skill doctor
passed, and the pre-activation link plan reports the expected worktree-vs-live
conflicts plus one new `research-tool-routing` link creation.

**Execution updates:** none

### Task 4: Implement the reviewed Firecrawl Keychain bridge

**Status:** completed

**Depends on:** approved secret/process boundary and verified Swift/AppKit/Security.framework availability.

**Produces:** portable reviewed Swift source exposing only `import`, `check`, and `serve`, plus compile-time/source-contract tests that never touch the real clipboard or Keychain.

**Files:**
- Create: `${AGENT_CONFIG_WORKTREE}/scripts/firecrawl_keychain_bridge.swift`
- Create: `${AGENT_CONFIG_WORKTREE}/tests/test_firecrawl_keychain_bridge.py`

**Interfaces:**
- `import`: read general pasteboard in process memory, reject absent/empty bytes, add/update generic password service `dev.codex.firecrawl.api-key` for `NSUserName()`, emit no success output and only fixed error classes.
- `check`: retrieve the same item through Security.framework, succeed only for non-empty data, emit no success output or secret-derived diagnostics.
- `serve`: locate Node on non-interactive `PATH`, require parsed major `>=22`, retrieve the same item, set child-only `FIRECRAWL_API_KEY` and `FIRECRAWL_NO_SEARCH_FEEDBACK=1`, and `execve` exact `${HOME}/.local/share/codex-tools/firecrawl-mcp/3.23.0/node_modules/firecrawl-mcp/dist/index.js` with no key in argv.

- [x] **Deliver and verify the no-secret bridge contract**

  1. Add failing source-contract tests for the exact service, three-command allowlist, AppKit pasteboard import, Security.framework add/update/copy, no `/usr/bin/security`, no `pbpaste`, no key argument/stdout, feedback disablement, exact pinned entry point, Node major rejection, and `execve` replacement.
  2. Add a compile test using `xcrun swiftc -framework AppKit -framework Security` and fixture seams or compile-time test configuration that exercises missing key, Node `<22`, exact environment/argv, and fixed diagnostics without accessing the real Keychain or pasteboard.
  3. Run `python3 -m unittest tests.test_firecrawl_keychain_bridge -v` and capture the RED reason before creating the source.
  4. Implement the smallest bridge with explicit fixed exit/error classes and zero debug/xtrace mode.
  5. Run the focused tests, compile a release binary in a task-owned staging directory, verify `otool -L`, source SHA-256, binary SHA-256, and a byte scan proving the known test sentinel secret is absent from output.

**Commit boundary:** Commit as `feat: add secure firecrawl keychain bridge` after Task 3's shared source-only doctors remain green.

**Completion evidence:** The Claude writer completed its two owned files, but
intake was correctly rejected because controller-side concurrent changes to
three frozen files appeared after its baseline; no cleanup or overwrite was
performed. Codex preserved and audited the two owned files, captured a focused
RED with four security/atomicity failures, then fixed exact argument arity,
non-echoing fixed diagnostics, silent import success, add-or-update Keychain
storage without deletion, noninteractive reads, Node `>=22`, child-only secret
environment, and `execve`. The final focused suite passed `22/22`; Swift
typecheck and optimized compilation passed; `otool` showed only macOS system
frameworks; source SHA-256 was
`1e71607b59bc2de4b841f438d5c5c8e4d6cb8e557f0ebee4b44c425682c61950`;
sentinel byte/output scans passed. No live clipboard or Keychain was touched.

**Execution updates:** none

### Task 5: Prepare the local plugin `0.3.0`

**Status:** completed

**Depends on:** approved local-version/public-stable distinction and disjoint Grok writer ownership.

**Produces:** local source/plugin version `0.3.0`, truthful public `v0.2.2` installation docs, and a packaged delegation Skill synchronized with the canonical OCR boundary.

**Files:**
- Modify: `${PLUGIN_WORKTREE}/package.json`
- Modify: `${PLUGIN_WORKTREE}/.codex-plugin/plugin.json`
- Modify: `${PLUGIN_WORKTREE}/README.md`
- Modify: `${PLUGIN_WORKTREE}/README.en.md`
- Modify: `${PLUGIN_WORKTREE}/skills/delegate-external-workers/SKILL.md`
- Modify: `${PLUGIN_WORKTREE}/tests/integration/release-metadata.test.mjs`
- Modify: `${PLUGIN_WORKTREE}/tests/core/skills.test.mjs`
- Modify: `${PLUGIN_WORKTREE}/tests/unit/public-contract.test.mjs` only if its existing version assertions require the same truthful distinction.
- Include: `${PLUGIN_WORKTREE}/docs/superpowers/specs/2026-08-03-tooling-agent-config-v0.3-design.md`
- Include: `${PLUGIN_WORKTREE}/docs/superpowers/plans/2026-08-03-tooling-agent-config-v0.3.md`

**Interfaces:**
- Consumes: local source version `0.3.0`, published stable version `0.2.2`, canonical OCR preflight wording, and unchanged provider/session contracts.
- Produces: package/manifest version equality at `0.3.0`; README installation commands still use `--ref v0.2.2`; Skill requires local deterministic OCR evidence but never grants OCR/MCP to workers.

- [x] **Deliver and verify local-version truth and packaged behavior**

  1. Add failing release tests that accept `verifyReleaseTag("v0.3.0")`, reject older tags against source metadata, require package/manifest `0.3.0`, require both READMEs to label it a local unpublished source candidate, and retain immutable public `--ref v0.2.2` installation commands.
  2. Add failing Skill tests for OCR preview/rule, candidate-evidence treatment, explicit missing/failure notes, unchanged dual independent review, Codex final verification, zero MCP inheritance, and no OCR/Firecrawl/Tavily worker capability.
  3. Run `node --test tests/integration/release-metadata.test.mjs tests/core/skills.test.mjs tests/unit/public-contract.test.mjs` and capture RED.
  4. Make the smallest metadata/docs/Skill changes. Do not touch provider adapters, schemas, session lifecycle, MCP server methods, release workflows, or public tag state.
  5. Run the focused tests, `npm test`, and `npm run validate:plugin`; verify the public method list remains exactly seven per provider and no forbidden retired-route or floating-install literal enters the portable plugin.

**Commit boundary:** Codex commits the reviewed plugin work, design, and plan as `feat: prepare local 0.3.0 activation` after whole-change review and clean-tree checks.

**Completion evidence:** Grok worker RED was `16/19` with the three intended missing-contract failures; GREEN was `19/19`. After Codex reconciled the two existing version assertions and removed host-specific paths, the focused boundary suite passed `30/30`, `npm test` passed `247/247`, `npm run validate:plugin` passed every gate, and `git diff --check` plus the portable-path scan passed. OCR remained explicitly `ocr_unavailable_preinstall`. Independent Claude review found no Critical/Important issue; Grok found one Important temporary-path literal, which was removed here and must be included in the refreshed whole-change binding before commit.

**Execution updates:** The worker changed only its seven owned paths and did not commit. Codex added the two pre-existing version assertions required by the full suite and applied the portability correction without changing provider, session, schema, MCP, or release-workflow code.

### Task 6: Reconcile, independently review, verify, and commit both repositories

**Status:** completed

**Depends on:** Tasks 2-5 GREEN in isolated worktrees; external workers terminal; no overlapping writer.

**Produces:** reviewed local commits, clean tracked worktree bytes, exact tree identities, and no unresolved Critical/Important findings.

**Files:**
- Review: all changed files from Tasks 1-5
- Record: Task completion evidence in this plan before the plugin commit

**Interfaces:**
- Consumes: worker result attestations, changed-path observers, OCR deterministic preview/rule output, repository diffs, and all focused/full verification results.
- Produces: one or two coherent `agent-config` commits and one plugin `0.3.0` commit; exact commit/tree SHA and review dispositions.

- [x] **Deliver and verify both local commits without publication**

  1. For each worker result, verify base SHA, owned-path diff, no frozen/forbidden changes, no permissions request, no secret or host-path literal, and actual RED/GREEN evidence. Reject out-of-scope bytes instead of silently accepting them.
  2. Run OCR `delegate preview` and `delegate rule` only if the pinned installed binary is already available at review time; otherwise record `ocr_unavailable_preinstall` and continue the required independent reviews.
  3. Run independent Claude and Grok reviews over each exact uncommitted diff. Resolve every Critical/Important finding and rerun affected tests; record refuted findings with evidence.
  4. In `agent-config`, run focused tests, `python3 -m unittest discover -s tests -v`, `skills doctor --source-only`, `adapters doctor`, all rule doctors, and `skills plan-links`. Treat only the already-recorded isolated-live-link mismatch as baseline before activation; no new failure is accepted.
  5. Commit agent-config task boundaries with the named commit messages; compare actual tracked bytes to the committed tree using a temporary Git index (`read-tree HEAD`, `git add -u`, `write-tree`) rather than trusting status alone.
  6. In the plugin worktree, run focused tests, `npm test`, and `npm run validate:plugin`; commit with the named message; perform the same temporary-index tree comparison.
  7. Run a whole-change Claude review and Grok challenge over the exact committed diffs. Any unresolved Critical/Important finding blocks host mutation.

**Commit boundary:** This task creates all authorized local commits and no remote action.

**Completion evidence:** Agent-config committed as
`2e13188dc127bf56da8b5b4afb31bfa18bdd260a` and
`782c3b4ce6378694f870f037a543e0e002da7316`; its final tree
`5ef308c4415da968383344b37893825c883e3182` exactly matched the reviewed
temporary-index tree. Refreshed Claude and Grok whole-change reviews were
terminal with zero changed paths, zero inherited MCP, and no
Critical/Important findings. The branch was fast-forwarded into the clean local
agent-config `main`; the new Skill link was the sole planned creation; the
merged full suite passed `245/245`, live Skill parity passed, all doctors passed,
and every link became `in_sync`.

The plugin candidate passed `247/247`, plugin validation, diff/portability/
credential scans, and exact-tree Grok review with no Critical/Important
findings. One same-binding Claude refresh consumed its full 600-second budget
and ended as typed `budget_timeout` with zero changed paths; it was closed
without cleanup or silent fallback. The post-evidence plan bytes are therefore
included in the final candidate binding and require a fresh same-scope Claude
replacement plus independent Grok confirmation before the atomic plugin commit.

**Execution updates:** OCR remained `ocr_unavailable_preinstall` throughout the
pre-commit review as designed. No external worker committed, installed,
activated, accessed credentials, inherited MCP, or changed host state. Codex
alone performed the two agent-config commits and local fast-forward integration.

### Task 7: Stage and install pinned Firecrawl and OCR tooling

**Status:** pending

**Depends on:** Task 6 reviewed commits and clean trees; current Node `>=22`; current architecture `arm64`; fresh clipboard replacement key present.

**Produces:** private backup, installed bridge, Keychain item, pinned Firecrawl dependency closure, pinned OCR binary/symlink, and redacted install evidence.

**Files:**
- Create: one child directory under `${HOME}/.local/state/codex-agent-team/backups/tooling-v0.3/` named by `date -u +%Y%m%dT%H%M%SZ`, containing `config.toml.before` mode `0600`
- Create: `${HOME}/.local/share/codex-tools/firecrawl-mcp/3.23.0/` mode `0700`
- Create: `${HOME}/.local/bin/firecrawl-mcp-codex` mode `0755`
- Create: `${HOME}/.local/share/codex-tools/ocr/1.8.6/ocr` mode `0755`
- Create: `${HOME}/.local/bin/ocr` symlink to the exact versioned binary
- Create: Keychain generic password service `dev.codex.firecrawl.api-key`, current-user account

**Interfaces:**
- Consumes: committed bridge blob, official npm registry, official GitHub release URLs, clipboard bytes in process memory, and current Codex config pre-state.
- Produces: stable commands `firecrawl-mcp-codex serve` and `ocr`; sanitized evidence limited to version, hashes, modes, fixed status, and redacted config names.

- [ ] **Deliver and verify exact artifact identity and secret transfer**

  1. Create the exact backup directory with `0700`, copy only `${HOME}/.codex/config.toml` to `config.toml.before` with `0600`, record its SHA-256, and record a redacted MCP/plugin listing that never prints command environments or values.
  2. Compile the committed Swift source with `xcrun swiftc -O -framework AppKit -framework Security`, record source/staged binary hashes, install the exact bytes, and prove `cmp` identity plus final mode.
  3. Run the installed bridge's fixture/no-secret checks. Then run its final `import` operation directly; it must read the replacement clipboard key and emit nothing. Run a fresh non-interactive `check`; prompt, timeout, denial, empty data, or any output fails closed. Never use the key previously pasted into chat.
  4. In a task-owned staging directory, create a minimal private package manifest with exact dependency `firecrawl-mcp: 3.23.0` and exact root override `axios: 1.18.0`, generate one `package-lock.json` with scripts disabled, verify both npm integrities plus the root tarball's audited SHA-256, retain the manifest, lock, and lock SHA-256, require zero audit findings at every severity, and install the exact closure at the versioned destination with `npm ci --ignore-scripts --omit=dev`.
  5. Download only `https://github.com/alibaba/open-code-review/releases/download/v1.8.6/opencodereview-darwin-arm64` and `sha256sum.txt`; verify official filenames, size, manifest hash, asset hash, architecture, annotated tag object, and peeled commit before installation. Install exact bytes and create the stable symlink; verify `realpath`, mode, hash, and `ocr version` reports `1.8.6` and the peeled commit prefix.
  6. Do not install OCR's npm wrapper, updater, config, viewer, MCP, LLM provider, or background process. Do not start Firecrawl outside its bridge.

**Commit boundary:** Host installation artifacts are not committed; only sanitized hashes/status are recorded in execution evidence.

**Completion evidence:** not run

**Execution updates:** none

### Task 8: Apply agent-config and activate the extracted local plugin bundle

**Status:** pending

**Depends on:** Task 7 install verification; both repositories committed and clean; backup available.

**Produces:** live Codex-only research Skill link, `firecrawl` MCP registration without a key literal, and active extracted local plugin `0.3.0` with exact build identity.

**Files:**
- Modify through reviewed CLI: `${HOME}/.codex/config.toml`
- Create through reviewed link plan: `${HOME}/.codex/skills/research-tool-routing`
- Create: one directory under `${HOME}/.local/share/codex-plugins/codex-agent-team/0.3.0/` named by the exact full plugin commit SHA produced in Task 6, mode `0700`

**Interfaces:**
- Consumes: `skills plan-links` exact preview, `codex mcp add firecrawl -- ${HOME}/.local/bin/firecrawl-mcp-codex serve`, clean committed plugin tree, and repository release builder output.
- Produces: live source-link parity, redacted Firecrawl MCP command shape, verified bundle/extraction identity, and an active fresh-process local plugin whose commit/tree/facade digest is not `development`.

- [ ] **Deliver and verify bounded activation**

  1. Re-run `skills plan-links`, confirm only the new Codex target requires creation and existing actions are `in_sync`, apply exactly that link through the repository's reviewed mechanism, then run full live `skills doctor`, `adapters doctor`, profiles doctor, and rule doctors. The isolated baseline link mismatch must disappear after the switch to the committed agent-config tree.
  2. Add only the `firecrawl` MCP entry with the Codex CLI. Verify the redacted server name, command, and `serve` argument; prove no API key or environment value appears in the config.
  3. From the clean committed plugin tree run `npm run build:release`; verify ZIP/build-info/SHA256SUMS, exact source version/commit/tree/facade digest, and rejection of `commit: development`.
  4. Extract the verified archive into the private versioned activation directory, verify extracted bytes against the committed archive/build-info, and point the local marketplace/plugin route only at that immutable extracted directory.
  5. Enable the local plugin and start a fresh Codex process for health. Do not treat this already-running task process as activation evidence.

**Commit boundary:** Activation is local host state, not a new Git commit or release.

**Completion evidence:** not run

**Execution updates:** none

### Task 9: Run all mandatory canaries or execute full rollback

**Status:** pending

**Depends on:** Task 8 fresh-process activation.

**Produces:** accepted end-to-end runtime evidence or a verified restoration to published plugin `0.2.2` plus dormant Keychain-item disclosure.

**Files:**
- Read only: committed repositories, redacted active config, installed artifact metadata, and canary status envelopes
- Rollback targets on failure: only the exact plugin route, Skill link, Firecrawl MCP entry, OCR symlink/versioned directory, bridge, Firecrawl versioned directory, and config backup defined above

**Interfaces:**
- Consumes: MCP initialize/list, bounded Firecrawl operations, OCR deterministic commands, plugin native health, provider credentials already managed by their native CLIs, and exact build-info.
- Produces: sanitized canary evidence containing status, fixed error class, tool-name set, result-count/non-empty boolean, version/build identity, and zero-MCP attestation only.

- [ ] **Deliver and verify the complete canary matrix**

  1. In a fresh process, initialize Firecrawl MCP and list tools; require `search`, `scrape`, `map`, `crawl`, and `extract` surfaces and require feedback tools to be absent.
  2. Run one real bounded Firecrawl search for official Firecrawl MCP documentation and retain only success/result-count/source-domain evidence. Run one real bounded scrape of the official MCP documentation and retain only success/non-empty evidence. Authentication, balance, quota, rate-limit, protocol, or shape failure is a mandatory failure.
  3. Run `ocr version`; run `ocr delegate preview --repo "${PLUGIN_WORKTREE}" --from 2b842621ae8e5cc290b723278c4a554253c1f30b --to 5d0e10c56f4f78f27dc5761a8f7549da7fb22c78`; run `ocr delegate rule --repo "${PLUGIN_WORKTREE}" src/shared/session-core.mjs` when that path is present in preview, otherwise use the first reviewable path exactly as printed by preview. Require deterministic output or an explicit no-rule result.
  4. Run fresh native Claude and Grok health canaries. Require local plugin `0.3.0`, exact active build commit/tree/facade digest, Claude Code `2.1.220` with the expected model, Grok Build `0.2.118` with `grok-4.5`, terminal success, and `inherited_mcp_count: 0` for both.
  5. Re-run plugin validation, agent-config full suite, all doctors, source/live Skill parity, temporary-index tree checks, bridge/Firecrawl/OCR hashes, and a secret-literal scan that never prints matched content.
  6. If every mandatory canary passes, close all terminal external sessions and report exact local commits, installed versions, active identity, canary statuses, and limits. Do not claim publication.
  7. If any mandatory canary fails, stop dispatch, then in reverse order: remove/disable local plugin and restore published `v0.2.2` plus original build identity; apply the reviewed reverse Skill-link plan and rerun doctors; remove the Firecrawl MCP entry; remove OCR symlink/versioned install; remove bridge/Firecrawl install; secret-safely compare and atomically restore config if unrelated bytes changed. Leave the Keychain item dormant unless the user separately authorizes deletion, and report it. A failed rollback step is terminal and visible.

**Commit boundary:** No commit, push, PR, tag, or publication occurs in this task.

**Completion evidence:** not run

**Execution updates:** none
