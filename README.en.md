# Codex Agent Team

[简体中文](./README.md) · [Security](./SECURITY.md) · [Third-party notices](./THIRD_PARTY_NOTICES.md)

An open-source Codex plugin for coordinating Claude Code and Grok Build under one control plane. It turns task boundaries, write ownership, provider identity, lifecycle state, and acceptance evidence into testable contracts without adding another scheduler, database, queue, or UI.

## Principles

- **Codex remains the orchestrator, integrator, and final verifier.** External workers cannot widen their authority.
- **Parallel writes are isolated.** Each writer uses a separate linked Git worktree with a disjoint owned path set.
- **Official providers only.** Claude Code uses its official CLI and Grok uses official ACP stdio. There is no OpenCode, OpenCodex, loopback model proxy, or model fallback.
- **Identity mismatches fail closed.** Provider, model, mode, cwd, worktree, and build identity are attested.
- **No inherited host MCP pollution.** Both provider routes reject ambient MCP and inject only one credential-free, packet-bound `repo` MCP. Read-only tasks get search/diff; isolated writers additionally get test, lint, build, and typecheck.
- **Provider versions are detected, not hard-pinned.** New official CLI releases go through update detection, flag-diff review, and authenticated canaries before newly supported features are enabled.

## Capabilities

- Freeze interfaces, ownership, and acceptance commands for complex development work.
- Delegate read-only analysis or isolated implementation to Claude Code and Grok.
- Poll structured lifecycle state, cancel work, inspect changed paths, and retain verification evidence.
- Use Grok for read-only consultation, review, challenge, and optional X search.
- Block stale builds, unhealthy providers, unexpected MCP sets, and missing CLIs with `doctor`.
- Use six typed `repo.*` operations to avoid guessed cwd, shell quoting, separators, and script names.

The plugin never commits, merges, pushes, publishes, deploys, or changes your Codex configuration by itself.

## Requirements

- Codex desktop or another Codex environment with plugin support
- Node.js 20+
- Git
- Authenticated official Claude Code CLI
- Authenticated official Grok Build CLI

Credentials stay with the official provider CLIs. Never place tokens, cookies, private keys, or full environment dumps in the repository, command arguments, or issues.

## Version

The current version is **0.4.0** (`package.json` / `.codex-plugin/plugin.json`). Installation is pinned to immutable tag `v0.4.0`; the active process still requires the separate build-identity check below.

## Install

Install the public Git marketplace at an immutable published tag that already exists:

```bash
codex plugin marketplace add zhaogewudi666/codex-agent-team --ref v0.4.0
codex plugin add codex-agent-team@codex-agent-team
```

Then start a new Codex task so its Skills and MCP process load from the installed release. These commands register only this marketplace and plugin; they do not disable or replace existing Agent plugins.

For source development or review:

```bash
git clone https://github.com/zhaogewudi666/codex-agent-team.git
cd codex-agent-team
npm test
node scripts/validate-plugin.mjs .
node scripts/agent-team.mjs doctor --json
```

The final command verifies the source copy, provider CLI availability, and controlled-MCP boundary. It does not claim that an installed process is active. After installation, call `agent_team_health` in a fresh task. Activation is proven only when its `version`, `commit`, and `digest` exactly match the release `build-info.json`.

Run authenticated local read-only canaries before release:

```bash
CODEX_AGENT_TEAM_CLAUDE_MODEL='<exact-claude-model>' npm run doctor -- --native --json
```

PowerShell:

```powershell
$env:CODEX_AGENT_TEAM_CLAUDE_MODEL = '<exact-claude-model>'
npm run doctor -- --native --json
Remove-Item Env:CODEX_AGENT_TEAM_CLAUDE_MODEL
```

The canaries reuse existing official CLI authentication and run in temporary read-only fixtures. They do not store credentials in the repository or modify active Codex configuration.

## Usage

Example requests after installation:

- “Freeze the interfaces, delegate disjoint work to Claude and Grok, then verify everything in Codex.”
- “Ask Claude to review Grok's implementation and Grok to challenge Claude's boundary handling.”
- “Call the active MCP's `agent_team_health` and compare its build identity with the release `build-info.json`.”

The public MCP surface is intentionally small:

- Claude: `claude_spawn_readonly`, `claude_spawn_worker`, `claude_ask`, `claude_review`, `claude_challenge`, `claude_poll`, `claude_send`, `claude_cancel`, `claude_close`
- Grok: `grok_spawn_readonly`, `grok_spawn_worker`, `grok_ask`, `grok_review`, `grok_challenge`, `grok_search_x`, `grok_poll`, `grok_send`, `grok_cancel`, `grok_close`
- Runtime: `agent_team_health`, `agent_team_validate_packet`
- Repository: `repo.search`, `repo.test`, `repo.lint`, `repo.build`, `repo.diff`, `repo.typecheck`

Codex direct execution is the default. Claude/Grok starts only when the user
explicitly requests multi-agent work in the current task or a project/release
contract explicitly requires independent external review. Packet v3 may carry
a digest-bound `context_capsule` without forwarding raw sessions or full memory.

The initial release separates `terminal` from `continuable`. A completed session is never advertised as continuable and then rejected later.

## Workflow

```mermaid
flowchart LR
    U[User goal and authority] --> C[Codex lead]
    C --> P[Plan and task contract]
    P --> L[Path lease and linked worktree]
    L --> A[Claude Code]
    L --> G[Grok Build ACP]
    A --> I[Independent Codex verification]
    G --> I
    I --> R[Integration and publication]
```

Parallel work is appropriate only when interfaces are frozen, write sets do not overlap, acceptance commands are explicit, and one failure cannot block unrelated work. Codex should otherwise execute sequentially.

## Development

```bash
npm test
npm run validate:plugin
npm run doctor -- --json
```

The runtime uses only the Node.js standard library. CI executes provider-independent unit and integration tests on Linux, macOS, and Windows. Authenticated provider canaries remain local-only. GitHub Release packaging runs in a least-privilege Ubuntu build job, so users do not need to produce release ZIPs locally.

## Release and migration boundary

Publishing this repository does not replace active local plugins. Before changing active Codex configuration, bind a backup and digest, run read-only canaries for both providers in a fresh Codex process, and obtain separate approval to disable legacy registrations. Every release also requires an annotated tag that records the target commit, canary time, PASS state for both providers, exact versions and models, and `Inherited-MCP: 0`; the release workflow rejects missing or mismatched evidence. See [SECURITY.md](./SECURITY.md).

## License

[MIT](./LICENSE). Attribution and local changes are recorded in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
