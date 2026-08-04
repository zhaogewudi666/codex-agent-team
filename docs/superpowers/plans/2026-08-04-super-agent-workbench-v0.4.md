# Super Agent Workbench v0.4 Implementation Plan

> **For agentic workers:** Follow the risk-specific execution route recorded in the Risk Level field below. R2 defaults to direct execution with one final review for material logic. R3 defaults to superpowers:subagent-driven-development when subagents are available; otherwise use superpowers:executing-plans with the complete R3 gates. Task checkboxes are a tracking view, never completion evidence.

**Goal:** Ship and activate a Codex-led v0.4 plugin that gives bounded Claude Code and Grok workers digest-bound project context and high-capability typed repository commands while preserving exact provider identity, zero ambient MCP inheritance, and Codex-only integration.

**Architecture:** Extend packet and result contracts with a bounded evidence capsule, and add a portable command facade shared by MCP and provider adapters. Claude Code and Grok receive only declared local-development capabilities; arbitrary shell, ambient MCP, credentials, publication, deployment, and integration remain outside worker grants.

**Tech Stack:** Node.js 20+, Node ESM, standard library, JSON Schema, MCP stdio, Claude stream-json, Grok ACP.

**Risk Level:** R3 — the work changes a public plugin contract, external worker execution capabilities, installed runtime state, Git publication, and branch/worktree state.

**Source requirements:** inline user objective `super-agent-workbench-v0.4` — content digest `35417ae6b84cc18ea4828f82e7cae5a746e14af751a4d1ccb66306bd40560497`; base commit `508027951c886e66d159277178661ff4f69332a6`.

**Owned scope:** `src/`, `schemas/`, `scripts/`, `tests/`, plugin Skills, bilingual documentation, package/release metadata; excludes credentials, provider authentication stores, production/private systems, and unrelated repositories.

## Global Constraints

- Codex remains the sole orchestrator, integrator, publisher, and final verifier.
- External workers inherit zero ambient MCP servers and never commit, merge, push, publish, deploy, or change credentials.
- Local reversible development commands may run only through the typed facade in a confirmed repository/worktree and use `execFile`-style argv execution without shell interpolation.
- The facade exposes `repo.search`, `repo.test`, `repo.lint`, `repo.build`, `repo.diff`, and `repo.typecheck`; command specs bind cwd, executable/version evidence, argv, allowed environment names, output bounds, and normalized failures.
- OpenViking context is candidate context: only bounded resource/experience excerpts with source URI and SHA-256 enter a packet capsule; raw peer/session history and authorization are excluded.
- Claude Code 2.1.221 support must preserve OAuth, exact model routing, stream-json, packet-bound native agents, and explicit lifecycle control; `--bare`, background sessions, automatic PR behavior, and provider-native `ultrareview` remain outside the adapter.
- Observable behavior changes follow strict RED-GREEN-REFACTOR and all Critical/Important review findings block integration.

---

### Task 1: Evidence capsule contract

**Status:** pending

**Depends on:** validated v2 packet/result contract at the recorded base.

**Produces:** packet v3 accepts an optional bounded digest-verified context capsule and renders it identically for Claude and Grok.

**Files:**
- Modify: `schemas/task-packet.schema.json`
- Modify: `src/contract/constants.mjs`
- Modify: `src/contract/index.mjs`
- Modify: `src/providers/claude/invocation.mjs`
- Modify: `src/providers/grok/index.mjs`
- Test: `tests/core/contract-v2.test.mjs`
- Test: `tests/claude/spawn-invocation.test.mjs`
- Test: `tests/grok/provider.test.mjs`

**Interfaces:**
- Consumes: `context_capsule.version`, `project`, `generated_at`, `items[]` with `source_uri`, `authority`, `content`, `sha256`.
- Produces: canonical capsule digest, bounded briefing section, and validation diagnostics for malformed, oversized, raw-session, or digest-mismatched context.

- [ ] **Deliver and verify digest-bound project context**

  1. Add failing contract and provider-briefing tests for accepted context, tampered content, session URIs, and size limits.
  2. Run `node --test tests/core/contract-v2.test.mjs tests/claude/spawn-invocation.test.mjs tests/grok/provider.test.mjs` and confirm failures name the missing packet-v3 behavior.
  3. Implement canonical validation and provider-neutral rendering.
  4. Run the focused tests and confirm all cases pass.

**Commit boundary:** Context capsule contract and provider rendering.

**Completion evidence:** not run

**Execution updates:** none

### Task 2: Typed repository command facade

**Status:** pending

**Depends on:** existing MCP error sanitization and provider permission boundaries.

**Produces:** six structured repository operations available through MCP and an exact CLI bridge usable by bounded workers.

**Files:**
- Create: `src/repo-commands/index.mjs`
- Create: `src/repo-commands/catalog.mjs`
- Create: `schemas/repo-command-manifest.schema.json`
- Create: `tests/core/repo-commands.test.mjs`
- Modify: `src/mcp/server.mjs`
- Modify: `scripts/agent-team.mjs`
- Modify: `src/providers/claude/constants.mjs`
- Modify: `src/providers/claude/invocation.mjs`
- Modify: `src/providers/grok/index.mjs`
- Modify: `tests/core/mcp-server.test.mjs`
- Modify: `tests/claude/spawn-invocation.test.mjs`
- Modify: `tests/grok/provider.test.mjs`

**Interfaces:**
- Consumes: an absolute repository cwd, one fixed operation, typed operation arguments, optional repository manifest, and a filtered host environment.
- Produces: `{operation,status,cwd,executable,version,args,env_names,exit_code,stdout,stderr,failure}` with bounded strings and no secret values.

- [ ] **Deliver and verify portable local-development commands**

  1. Add failing tests for argv-only execution, cwd binding, manifest validation, environment filtering, version preflight, missing scripts, output bounds, and high-risk command rejection.
  2. Run `node --test tests/core/repo-commands.test.mjs tests/core/mcp-server.test.mjs tests/claude/spawn-invocation.test.mjs tests/grok/provider.test.mjs` and confirm expected RED failures.
  3. Implement the standard-library command core, MCP tools, CLI entrypoint, and provider grants limited to the exact facade.
  4. Run focused tests, then exercise search/diff/test against a disposable fixture repository.

**Commit boundary:** Portable typed repository command capability.

**Completion evidence:** not run

**Execution updates:** none

### Task 3: Claude Code 2.1.221 capability and provider update policy

**Status:** pending

**Depends on:** Task 2 command boundary and live `2.1.221` canary evidence.

**Produces:** explicit adapter compatibility evidence, safe use of relevant 2.1.221 flags, and discoverable provider-version policy without blind auto-upgrade.

**Files:**
- Modify: `src/providers/claude/invocation.mjs`
- Modify: `src/providers/claude/index.mjs`
- Modify: `src/doctor/index.mjs`
- Modify: `src/contract/constants.mjs`
- Modify: `tests/claude/health.test.mjs`
- Modify: `tests/claude/spawn-invocation.test.mjs`
- Modify: `tests/core/doctor.test.mjs`

**Interfaces:**
- Consumes: observed CLI version and `--help` capability evidence.
- Produces: compatibility status, observed capabilities, last-canary identity, and explicit unsupported/new capability notes.

- [ ] **Deliver and verify 2.1.221 adaptation**

  1. Add failing tests for capability discovery, compatible/unknown versions, prompt-suggestion suppression, auto-compaction policy, and nested-subagent stream forwarding.
  2. Run the focused Claude/Doctor tests and confirm the new policy is absent.
  3. Implement only flags compatible with the current OAuth one-shot adapter; explicitly reject `--bare`, `--bg`, and native publication/review ownership.
  4. Run focused tests and a fresh authenticated native canary on the exact built tree.

**Commit boundary:** Claude Code 2.1.221 compatibility and provider update evidence.

**Completion evidence:** not run

**Execution updates:** none

### Task 4: Workflow Skills and release contract

**Status:** pending

**Depends on:** Tasks 1–3 APIs.

**Produces:** plugin Skills describe evidence capsules, explicit user-triggered multi-agent scaling, independent Review routing, and typed command use; release metadata becomes 0.4.0.

**Files:**
- Modify: `skills/delegate-external-workers/SKILL.md`
- Modify: `skills/orchestrating-multi-agent-development/SKILL.md`
- Modify: `docs/contracts/provider-adapter.md`
- Modify: `README.md`
- Modify: `README.en.md`
- Modify: `tests/core/skills.test.mjs`
- Modify: release/package metadata files

**Interfaces:**
- Consumes: packet v3, repository command facade, and provider capability evidence.
- Produces: user-visible operating contract and verified release identity.

- [ ] **Deliver and verify workflow behavior and 0.4.0 metadata**

  1. Add failing Skill/static contract tests for context capsule use, review separation, explicit multi-agent trigger, and command facade routing.
  2. Update Skills and documentation with the smallest wording that satisfies the observed failures.
  3. Run focused tests, five fresh behavior samples when the behavior-shaping Skill changes, full `npm test`, and `npm run validate:plugin`.
  4. Build and verify release assets against the exact tree.

**Commit boundary:** Workbench workflow and release metadata.

**Completion evidence:** not run

**Execution updates:** none

### Task 5: Independent review, activation, integration, publication, and cleanup

**Status:** pending

**Depends on:** all earlier tasks verified and agent-config companion plan verified.

**Produces:** active local plugin passes full/native acceptance; canonical `main` is pushed and verified; obsolete worktrees and local/remote feature branches are removed only after publication proof.

**Files:**
- Inspect: complete `BASE..HEAD` diff and release artifacts
- Change externally: local Codex plugin activation and exact Git refs

**Interfaces:**
- Consumes: clean reviewed commit, release asset checksums, and active-process health.
- Produces: installed build attestation, remote `refs/heads/main` equality, one local/remote branch, and one registered worktree.

- [ ] **Deliver and verify canonical published state**

  1. Run OCR deterministic preflight, blind Claude/Grok semantic reviews, and independently reproduce every blocking finding.
  2. Run full tests, plugin validation, release verification, Linux/macOS/Windows CI, and fresh Claude/Grok native canaries.
  3. Fast-forward local `main`, verify the merged exact tree, activate the packaged plugin, and confirm active build/provider health.
  4. Non-force push `main`, read back the exact remote SHA, publish the release/tag, then remove only inspected obsolete feature refs/worktrees and verify `main` is the sole branch.

**Commit boundary:** Final reviewed release and canonical-main publication.

**Completion evidence:** not run

**Execution updates:** none
