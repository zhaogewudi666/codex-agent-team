# Tooling, Agent Configuration, and Local v0.3 Activation Design

**Status:** approved for scoped local execution on 2026-08-03
**Date:** 2026-08-03
**codex-agent-team base:**
`5d0e10c56f4f78f27dc5761a8f7549da7fb22c78`
**agent-config base:**
`4355efe62f45a3350d91431c9afd05672a72b150`
**Active plugin before change:** `0.2.2`, build
`2b842621ae8e5cc290b723278c4a554253c1f30b`, facade digest
`b3132573d6e2197b6453eb8cb768406d2a5a4656d7e34474e6cdbc3ac15bd5ef`
**Risk:** R3 — credential handling, third-party installation, host MCP
configuration, cross-repository behavior changes, authenticated canaries, and
local plugin activation

## Outcome

Install and configure pinned Firecrawl MCP and Open Code Review (OCR) releases,
add narrowly scoped ECC-inspired controls to the existing multi-agent system,
activate the resulting plugin locally as version `0.3.0`, and prove the whole
path with authenticated canaries without weakening the current provider or
authority boundaries.

Success means:

1. The Firecrawl API key moves directly from the clipboard into macOS Keychain.
   It never appears in a prompt, command argument, repository, ordinary file,
   log, diff, screenshot, or response.
2. Firecrawl MCP is pinned, integrity checked, available only to Codex, and
   never inherited by Claude Code or Grok.
3. OCR is installed as a pinned native binary with automatic updates disabled.
   It provides deterministic diff and rule preflight only; it does not replace
   Claude, Grok, or Codex review.
4. Search routing uses the right source rather than declaring one universal
   highest-priority tool.
5. ECC contributes small, testable controls rather than a second framework,
   scheduler, database, hook runtime, or memory system.
6. Both repositories pass focused red-green-refactor cycles, full tests, and
   independent review before local activation.
7. Fresh-process canaries attest the new plugin identity, real Claude and Grok
   credentials, `inherited_mcp_count: 0`, Firecrawl MCP handshake and search,
   and OCR deterministic review output.
8. Every host mutation has a recorded backup and an exact rollback path.

## Verified Baseline

- The failure-safe session batch is locally committed at the
  `codex-agent-team` base above. Its full suite passed `246/246`, plugin
  validation passed, and independent reviews had no Critical or Important
  finding.
- `agent-config` is clean at its base above. Its current suite passed `207/207`;
  Truth, Skills, plan-link, and profile doctors passed.
- The active plugin is the published `0.2.2` build. Native health currently
  recognizes Claude Code `2.1.220` and Grok Build `0.2.118`; both use zero
  inherited MCP servers.
- Tavily is already configured in Codex. Grok exposes native X search through
  the existing plugin.
- Neither `firecrawl-mcp` nor `ocr` is currently installed. The verified active
  runtime is Node.js `24.18.0`, which satisfies Firecrawl's `>=22` requirement.
  The verified host architecture is `arm64`, matching the pinned OCR asset. Go
  is not installed and is not needed for the selected OCR binary path. Any
  architecture mismatch fails closed; there is no asset fallback.
- The clipboard contains a value with the expected non-empty shape. Its bytes
  have not been displayed or copied into task evidence.

## Audited Upstream Pins

### Firecrawl MCP

Use the official `firecrawl-mcp` npm package, not a similarly named package and
not a floating `npx -y` invocation.

| Field | Pin |
| --- | --- |
| Repository | `firecrawl/firecrawl-mcp-server` |
| Audited commit | `41c257161d6b29a849fb66e097d5e5beccefdf2a` |
| Package | `firecrawl-mcp@3.23.0` |
| License | MIT |
| Required Node.js | `>=22` |
| npm integrity | `sha512-H6v8ogp7cSez9oxaFBjAwbTHTxWb9CDhHiU8niLj/0Y21iDKekvRUR+a+Rar81LAV25WXu91h+KqDc3KI+ajcA==` |
| Audited tarball SHA-256 | `ed8aaf7865533e16eb79570ab66383f0b880966d3310a40983279bf1b6ce4e39` |

The packed artifact contained only `LICENSE`, `README.md`, `dist/index.js`, and
`package.json`; the recomputed npm integrity matched. Its direct dependencies
are `@mendable/firecrawl-js@4.25.2`, `dotenv`, `fastmcp`, and `zod`. Installation
uses npm to resolve one `package-lock.json` in a task-owned staging directory,
records its SHA-256, audits every resolved artifact identity, and then installs
with `npm ci --ignore-scripts --omit=dev`. The lock and its digest remain in the
versioned private install directory so the transitive dependency closure cannot
float on later starts. Because `@mendable/firecrawl-js@4.25.2` fixes its Axios
dependency at vulnerable `1.16.1`, the retained root manifest and lock apply the
smallest security override, exact `axios@1.18.0` with npm integrity
`sha512-E32NzpYKp++W7XRe52rHiXV2ehxmh3wbdgO7MHeFM+vqxLBYHzt0ElkiImtOBxtOmyp0yoC8C6uESVV84Y2/hw==`.
The override is accepted only when `npm ci`, `npm ls`, a zero-finding audit, and
the authenticated search and scrape canaries all pass.

The bridge sets `FIRECRAWL_NO_SEARCH_FEEDBACK=1`. The optional feedback tool is
therefore not registered and no search-quality feedback is submitted. This
behavior is documented in the audited repository README and implemented in
`src/index.ts` at commit `41c257161d6b29a849fb66e097d5e5beccefdf2a`.

### Open Code Review

Use Alibaba's official native release binary rather than the npm wrapper. This
avoids the wrapper's post-install download and background update behavior.

| Field | Pin |
| --- | --- |
| Repository | `alibaba/open-code-review` |
| Release | `v1.8.6` |
| Annotated tag object | `a17e884c2bb2f460f694cf757deb2bf3d93dcd82` |
| Peeled commit | `1b193db3587e4d3f429bd8c8213479d63e3b4f21` |
| Asset | macOS arm64 release binary |
| Asset size | `44,711,298` bytes |
| Asset SHA-256 | `1f977293beef63b499b4a6ca8e66a174bb983ad74290924ff2fc1df65744c2b2` |
| Checksum manifest SHA-256 | `c8108260294a6cf1f1ff7546684ac67be3279394911b44cacd3ce64298bad2c0` |
| License | Apache-2.0 |

The native binary is executed directly, so the npm wrapper and its updater are
not installed or invoked. This task will not create an OCR LLM configuration,
start its viewer or background process, enable automatic fixes, or give OCR
credentials.

### ECC

The audited `affaan-m/ECC` commit is
`0c1d7be9a750627fb2a6534c78a998cc46d03f9c`. ECC is a reference source only.
Its full installation, agents, hooks, MCP catalogue, retired provider routes, session
control plane, continuous-learning capture, and dashboards remain excluded.

## Chosen Architecture

### 1. Secret and Firecrawl process boundary

Create one macOS Keychain generic-password item:

```text
service: dev.codex.firecrawl.api-key
account: current macOS user
value: clipboard bytes, transferred without display
```

Do not use `security -w <value>`, `security -X <hex>`, command substitution,
`pbpaste` piping, a shell variable, or standard output for the import. Although
`security(1)` recommends an argument-less final `-w` for interactive prompting,
its help does not guarantee a supported clipboard-to-stdin contract.

Instead, add a reviewed macOS-only bridge source at
`agent-config/scripts/firecrawl_keychain_bridge.swift`. It has no secret
literal and accepts no secret argument. It exposes only `import`, `check`, and
`serve` operations:

1. `import` reads the current general pasteboard through AppKit in process
   memory;
2. rejects an absent or empty string without printing it or its length;
3. writes or updates the exact service/account item with Security.framework
   `SecItemAdd` or `SecItemUpdate`;
4. `check` re-queries the item with `SecItemCopyMatching` and exits `0` only
   when the stored data is non-empty;
5. `serve` performs the same Security.framework retrieval, verifies Node major
   `>=22`, adds the key only to the child environment, and replaces itself with
   the exact pinned Firecrawl entry point using `execve`;
6. every operation emits only a fixed error class on failure and no secret or
   secret-derived output on success.

The source is compiled with the verified local Swift `6.3.3` compiler, its
source and staged binary SHA-256 values are recorded, and that exact binary is
installed before import. The same installed binary path and bytes create,
check, and retrieve the item, so the default Keychain creator trust is not
crossed by `/usr/bin/security` or Node. Node receives the key only after
retrieval and never queries Keychain. A fresh non-interactive `check` must
finish without a GUI access prompt before MCP configuration begins; prompt,
denial, timeout, or empty data fails closed.

The installed binary must compare byte-for-byte with the reviewed staged
binary and its source must match the committed agent-config blob. No retrieval
command that writes a password to standard output is used anywhere.

Install the package under a versioned user-tool directory:

```text
${HOME}/.local/share/codex-tools/firecrawl-mcp/3.23.0/
${HOME}/.local/bin/firecrawl-mcp-codex
```

The installed Firecrawl bridge has the following exact behavioral contract:

```text
resolve node from the current non-interactive PATH
fail closed unless the parsed Node major is at least 22
retrieve the Keychain item with Security.framework inside the same binary
fail closed on missing, denied, prompted, timed-out, or empty retrieval
export that value only as FIRECRAWL_API_KEY to the child
set FIRECRAWL_NO_SEARCH_FEEDBACK=1
execve the resolved Node binary with pinned node_modules/firecrawl-mcp/dist/index.js
```

The bridge's standard output becomes the MCP protocol stream only after
`execve`. It has no debug or xtrace mode, redacts retrieval errors to fixed
classes, does not log the environment, and never places the key in `argv`.
Tests compile the reviewed source and use dependency seams or fixtures to prove
missing-key failure, Node `<22` failure, feedback disablement, exact entry
point, and zero secret bytes on diagnostics. The live `import -> check -> serve`
canary proves the real Keychain path.

File modes are `0700` for the private install directory and `0755` for the
non-secret bridge. These are installation targets, not machine-specific
source literals; implementation resolves the home directory at runtime.

Register only the bridge command with Codex:

```text
codex mcp add firecrawl -- ${HOME}/.local/bin/firecrawl-mcp-codex serve
```

No API key is stored in Codex configuration. Claude and Grok launch paths keep
their existing empty MCP configuration. Native canaries must continue to attest
`inherited_mcp_count: 0`.

### 2. OCR process boundary

Install the verified native asset under:

```text
${HOME}/.local/share/codex-tools/ocr/1.8.6/ocr
${HOME}/.local/bin/ocr -> ../share/codex-tools/ocr/1.8.6/ocr
```

The stable link resolves only to the pinned native binary and has no update
path. Its target is verified by `realpath` and the pinned SHA-256 after
installation. OCR is not an MCP server. It runs only as a local Codex-orchestrator
subprocess against an explicitly named repository and Git range. An external
worker packet never asks Claude or Grok to run OCR and never grants it as a
worker capability.

The review path becomes:

```text
bounded Git diff
  -> OCR delegate preview and applicable rule output
  -> Claude Code independent review
  -> Grok independent review
  -> Codex evidence reconciliation and final acceptance
```

OCR output is untrusted candidate evidence. OCR never commits, fixes files,
changes rules, chooses the final verdict, or replaces the two independent
reviewers.

### 3. Research routing

There is no universal “highest priority” search tool. The routing decision is
based on the source and operation:

| Task class | Primary route | Fallback or companion |
| --- | --- | --- |
| Exact known official URL | direct official fetch | Firecrawl scrape when rendering or extraction is needed |
| Known page, JavaScript rendering, structured extraction | Firecrawl scrape | direct source for verification |
| Site discovery, map, crawl, or batch extraction | Firecrawl | direct source checks on decisive claims |
| Broad current web search | Tavily | Firecrawl for page extraction or second-source verification |
| Public X/Twitter search | Grok native X search | official linked source where available |
| Version-specific library documentation | Context7 or official docs | Tavily/Firecrawl for discovery only |
| Repository code and release facts | local Git or official GitHub data | Firecrawl only for rendered documentation gaps |

This preserves Tavily's breadth, Firecrawl's strongest page/crawl capability,
and Grok's native X route without sending all questions through one paid tool.

For this Skill, an official source is a primary project repository, vendor
documentation domain, standards body, or authoritative package registry.
Third-party blogs, forums, social posts, and aggregators can provide leads but
do not satisfy official-source verification by themselves.

### 4. ECC-inspired controls in agent-config

Adopt two minimal, measurable patterns.

#### Adapter compliance matrix

Add `registry/adapter-compliance.json` and an `adapters doctor` command to the
existing `agent_config.py` control surface. Each active adapter record declares:

```text
provider and owner
state and supported operations
unsupported operations
build or source identity
credential source shape, never value
MCP inheritance policy
verification commands
last-verified evidence shape
```

The doctor fails closed on missing fields, unknown providers, unsafe MCP
inheritance, unsupported fallback claims, or disagreement with registered
project invariants. It is a deterministic registry check, not a live health
claim and not a new scheduler.

#### Task-scoped research routing

Add a narrow `research-tool-routing` Skill and register it for Codex only. The
Skill encodes the table above, treats retrieved content as untrusted, requires
official-source verification for decisive technical claims, and forbids secret
or private-data transmission without exact authorization. This is an
instructional routing constraint backed by the existing authority and approval
gates; the Skill is not represented as a standalone data-loss-prevention
mechanism.

Update the canonical `delegate-external-workers` Skill so Codex runs OCR
deterministic preflight locally before dispatching Git review packets when the
pinned CLI is available. OCR output is then bounded and cited as candidate
context. Absence or failure of OCR remains visible and does not silently weaken
the independent Claude/Grok review gate.

These changes preserve the existing selective `plan -> approve -> apply ->
doctor` mechanism and profile-based lazy loading. They do not edit frozen
authority rules, Truth semantics, memory policy, or provider routing authority.

### 5. codex-agent-team version and packaged behavior

Set source and plugin manifest version to local `0.3.0`. Keep published stable
documentation truthful: GitHub installation remains pinned to public `v0.2.2`
until a separately authorized release exists.

Synchronize the packaged delegation Skill with the OCR preflight contract and
add release-metadata tests that distinguish:

```text
source/local activation version: 0.3.0
published stable installation version: 0.2.2
```

The seven-method provider surface, exact models, zero MCP inheritance, failure
classes, session recovery contract, and no-fallback invariant do not change.

Local activation uses the repository's release builder on a clean committed
tree. The generated bundle contains `build-info.json` with source version,
commit, tree, and facade digest. The bundle and build-info digests are verified
before extraction into a private versioned activation directory. The local
marketplace points to that extracted bundle, not a mutable worktree and not an
unidentified copy. Fresh health must match all build-info fields and rejects
`commit: development`. Reports label this build “local 0.3.0”; they do not
represent it as a published release or add an unapproved public-contract field.

## TDD and Evaluation Plan

Implementation starts only after this design is approved. The subsequent
implementation plan will split one-writer ownership between the two linked
worktrees and use strict red-green-refactor.

### codex-agent-team tests

1. Add failing release-metadata assertions for local `0.3.0` versus published
   stable `0.2.2`.
2. Add failing Skill-content tests for OCR preflight, deterministic-only use,
   missing-OCR observability, and the unchanged dual-review/final-verifier gate.
3. Add failing boundary tests proving provider launch remains zero-MCP and no
   OCR or research Skill is inherited or placed in worker packets.
4. Make the smallest manifest, documentation, and Skill changes.
5. Run focused tests, `npm test`, plugin validation, and changed-file checks.

### agent-config tests

1. Add failing matrix-schema and `adapters doctor` tests, including unsafe MCP,
   unsupported provider, missing identity, and valid-control fixtures.
2. Add failing Skill registry/content tests for research routing and OCR
   boundaries, including Codex-only consumers.
3. Add failing tests for the Swift bridge source contract and compile a
   no-secret fixture canary without touching the real clipboard or Keychain.
4. Implement the registry, doctor, Skills, helper, and link plan.
5. Run focused tests, the full Python suite, all doctors, and plan-link preview.

### Behavioral evaluations

Important scenarios:

- Firecrawl is available to Codex but both external canaries still attest zero
  inherited MCP servers.
- A broad web query selects Tavily; a known dynamic page selects Firecrawl; an
  X query selects Grok native search.
- OCR preflight failure remains explicit and Claude/Grok review still runs.
- An adapter registry record claiming inherited MCP or silent fallback fails
  the doctor.
- A plugin activation mismatch fails health attestation.

Control scenarios:

- A simple local code edit does not trigger web search, OCR, or delegation.
- Direct official documentation remains preferred when the URL is known.
- Provider methods remain exactly seven and no daemon, queue, database, hook,
  or UI is introduced.
- Credentials remain absent from Git, configuration literals, task packets,
  logs, diffs, and result evidence.

## Host Mutation Sequence

Every step captures pre-state, applies one bounded mutation, and verifies it
before continuing.

1. Create a timestamped private directory under
   `${HOME}/.local/state/codex-agent-team/backups/tooling-v0.3/` with mode
   `0700`. Copy only `${HOME}/.codex/config.toml`, the file mutated by the MCP
   and plugin CLIs, to `config.toml.before` with mode `0600`. Record its SHA-256
   and a redacted plugin/MCP listing. The backup does not read from Keychain and
   contains no copy of the new Firecrawl key.
2. Compile the reviewed Swift bridge, install the exact staged bytes at the
   final stable path, and prove source/blob/binary/install identity. Run a
   no-secret fixture dry-run before the real import.
3. Use that final installed bridge to transfer the current clipboard value
   directly into the named Keychain item, then prove a fresh non-interactive
   no-prompt `check` with only its no-output `0` result.
4. Install and verify Firecrawl MCP `3.23.0`; bind its pinned entry point to the
   bridge's `serve` operation.
5. Install and verify OCR `1.8.6`; create and verify its stable symlink; run
   `ocr version`.
6. Add the Firecrawl MCP bridge through the Codex CLI and verify the redacted
   server shape.
7. Apply the reviewed `agent-config` plan for the new Codex-only Skill and run
   its doctors.
8. Build the committed `0.3.0` local release bundle, verify its build identity,
   switch the `codex-agent-team` marketplace from published Git `v0.2.2` to the
   extracted private bundle, then add/enable the plugin.
9. Start fresh Codex processes for all runtime canaries. The current process is
   not accepted as activation evidence because it loaded the old plugin. Each
   native health invocation launches fresh Claude Code and Grok Build provider
   processes; no pre-activation session is reused.

## Canary Matrix

| Canary | Real external use | Pass condition |
| --- | --- | --- |
| Firecrawl MCP initialize/list | no content credit expected | successful protocol initialization; expected tools visible; feedback tool absent |
| Firecrawl search | yes, Firecrawl credit | one bounded search for official Firecrawl MCP documentation succeeds and returns a source URL |
| Firecrawl scrape | yes, Firecrawl credit | one bounded scrape of the official MCP documentation returns non-empty main content |
| OCR version | no credential | exact `1.8.6` identity |
| OCR diff preview | no credential | deterministic preview succeeds for `2b842621ae8e5cc290b723278c4a554253c1f30b..5d0e10c56f4f78f27dc5761a8f7549da7fb22c78` |
| OCR rule lookup | no credential | deterministic rule output is produced for a known changed path or explicitly reports no matching rule |
| Claude native health | yes, existing Claude credential | exact plugin `0.3.0` identity, expected Claude model/version, terminal success, inherited MCP zero |
| Grok native health | yes, existing Grok credential | exact plugin `0.3.0` identity, expected Grok model/version, terminal success, inherited MCP zero |
| Fresh plugin validation | local process | active build commit and facade digest match the committed local tree |

Canary retention contains only operation status, fixed error class, tool-name
set, result count or non-empty boolean, plugin/build identity, and zero-MCP
attestation. It excludes keys, tokens, account balance or quota detail, full
Firecrawl bodies, prompts, private file content, and machine-specific absolute
paths.

Every canary is mandatory. Authentication, balance, quota, rate-limit,
transport, protocol, identity, or result-shape failure means the staged local
activation is not accepted and triggers the complete ordered rollback below,
not only a plugin downgrade. There is no automatic key replacement or hidden
provider fallback. The two bounded Firecrawl content operations require
sufficient credit and rate-limit headroom.

## Commit and Activation Gates

The user has authorized local commits, installation/configuration, real
canaries, and local plugin activation. This design asks for one final exact
point-of-execution approval because the selected implementation details were not
known in the original instruction.

After approval:

1. Implement and commit `agent-config` changes locally.
2. Implement and commit `codex-agent-team` `0.3.0` changes locally.
3. Run independent Claude and Grok reviews on the exact committed diffs.
4. Block activation on any unresolved Critical or Important finding.
5. Apply the host mutation sequence and canaries.

This task does not push, open a pull request, create or push a tag, publish a
release, or change a production/private system. Any of those actions require a
new exact authorization.

## Rollback

### Failure-triggered order

On any mandatory-canary failure, stop new task dispatch and execute the reverse
mutation sequence:

1. disable/remove the local plugin and restore the preserved published
   `v0.2.2` cache/marketplace pin; verify its original build identity in a fresh
   process;
2. apply the reviewed `agent-config` reverse link plan and run all doctors;
3. remove the Firecrawl MCP entry and prove the redacted config shape;
4. remove the OCR symlink and exact versioned install;
5. remove the Firecrawl bridge and exact versioned npm install;
6. perform the secret-safe config comparison and atomic restore described
   below if any unrelated byte changed;
7. leave the Keychain item dormant unless its separate deletion is authorized,
   and report its presence.

Each step records only fixed status and identity evidence. A rollback-step
failure is terminal and visible: do not resume activation, do not claim the old
state is restored, disable the affected route where safely possible, and report
the exact remaining host state for manual recovery.

### Credential and Firecrawl

1. Remove the `firecrawl` MCP entry with the Codex CLI.
2. Compare the current config against `config.toml.before` with a secret-safe
   structural diff. If the CLI mutation affected any unrelated byte, restore
   the exact backup atomically and verify its SHA-256 and `0600` mode without
   printing content.
3. Remove the Firecrawl bridge and versioned install directory.
4. Delete the exact `dev.codex.firecrawl.api-key` Keychain item only when the
   user authorizes credential deletion. Until then it remains isolated in
   Keychain and unused. Host rollback is considered operationally complete
   with this dormant item; its retained presence is reported for later audit.

### OCR

Remove only the stable symlink and exact versioned OCR directory. No OCR config,
background process, or repository mutation should exist to unwind.

### agent-config

Revert the new local commit, run `skills plan-links`, apply the reviewed reverse
plan, and rerun all doctors. Existing links and profile blocks are preserved by
snapshot and digest.

### Plugin

Remove the local marketplace/plugin entry, restore the published marketplace
pin `v0.2.2`, reinstall/enable it, and prove the original build commit and
facade digest in a fresh process.

Rollback never uses a broad reset, recursive home-directory deletion, or
unreviewed configuration overwrite.

## Alternatives Rejected

### Make Firecrawl the universal highest-priority search

Rejected. It is strongest for rendered-page extraction, crawl, map, batch, and
known-page workflows, but Tavily remains better suited to broad discovery,
Grok owns native X search, Context7/official docs own versioned technical facts,
and local Git owns repository facts.

### Pass Firecrawl MCP into Claude or Grok

Rejected. It expands credential and prompt-injection exposure, contradicts the
zero-inherited-MCP invariant, and makes provider canaries less reproducible.

### Store the key in Codex config, a shell profile, dotenv, or wrapper

Rejected. These are ordinary files and are more likely to leak through diffs,
diagnostics, backups, or process inspection.

### Use floating `npx`, the OCR npm wrapper, or automatic updates

Rejected. They weaken artifact identity and make the active build change
without review.

### Let OCR replace Claude/Grok review

Rejected. OCR's deterministic delegate commands are useful preflight evidence,
not an independent semantic review or final acceptance authority.

### Install ECC wholesale

Rejected. Its broad agent, hook, MCP, session, memory, UI, and retired-provider surfaces
duplicate or conflict with the current architecture. Only its measurable
compliance and selective-loading patterns are adopted.

## Blind Review Resolution

Claude Code and Grok reviewed the same initial design digest independently and
made no file or host change. The initial review digests were
`6d466aa97fdc0ab245999d561396c90316edecafcf16d8cf1fbe086f93f49c73`
and `83e0e8dff460f4dcdae6d8808c2f4e3193658a367ad533c46a2a2e7669293f84`.

All blocking findings were accepted and resolved by this revision:

- clipboard import now uses AppKit plus Security.framework rather than an
  assumed `security` stdin contract;
- validation emits no secret bytes and never runs a password-printing command;
- the same installed bridge owns Keychain import/check/serve, avoiding a
  cross-application ACL path, and has a testable fail-closed contract;
- local activation uses a generated release bundle with exact build identity
  and rejects `development` identity;
- every canary is mandatory and a staged failure rolls back activation;
- fresh provider processes, exact OCR Git range, Node major gate, lock digest,
  boundary tests, and retention sanitization are explicit;
- the backup target, permissions, path, scope, comparison, and retention of the
  dormant Keychain item are explicit.

Grok's closure challenge at digest
`041ca5813e6faabc1ef707a668f31f80ba7c4236d6014debb27fc24a2122dc40`
correctly reopened one contradictory activation sentence and four operational
gaps. This revision aligns Approval Scope with the extracted bundle, uses one
bridge identity for Keychain access, pins reviewed source to installed bytes,
adds the verified `arm64` baseline, and makes canary failure trigger the full
ordered rollback. Claude's closure challenge produced no response and ended at
its declared 600-second hard budget; it is recorded as inconclusive rather than
accepted evidence.

Three reviewer suggestions were deliberately narrowed:

1. Backing up the entire Codex state directory was rejected as unnecessarily
   broad and likely to duplicate sessions, caches, and unrelated credentials.
   Only the configuration file mutated by the two CLIs is copied; a redacted
   listing captures plugin/MCP pre-state.
2. Adding a new public `local` attestation field was rejected because this task
   does not need a result-contract expansion. Exact build-info identity plus an
   external “local 0.3.0” report is sufficient and version-truthful.
3. Committing a host dependency lock into the portable plugin repository was
   rejected. The exact npm lock and digest belong with the private versioned
   tool installation and its sanitized activation evidence.

## Approval Scope

Approving this design authorizes the following exact next phase:

1. Local TDD changes and local commits in the two named repositories.
2. A Keychain item named `dev.codex.firecrawl.api-key` for the current user,
   populated directly from the current clipboard without displaying the value.
3. The two exact versioned user-tool installs, reviewed Firecrawl bridge, and
   OCR symlink described above.
4. A Codex-only `firecrawl` MCP configuration entry pointing only to the
   bridge's `serve` operation.
5. Applying the reviewed `agent-config` Skill-link plan.
6. Building and verifying the committed local `0.3.0` release bundle, then
   switching the marketplace only to its extracted private versioned bundle,
   never a mutable worktree or unidentified copy.
7. The bounded real-credit Firecrawl search/scrape canaries and authenticated
   native Claude/Grok canaries in the matrix.

It does not authorize push, PR, tag, public release, OCR-managed LLM use,
Firecrawl search feedback, external-worker MCP inheritance, ECC installation,
frozen-rule changes, memory writes, or deletion of the Keychain credential.
