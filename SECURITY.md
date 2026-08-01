# Security Policy

## Supported versions

Only the latest GitHub release is supported. Development branches and untagged archives are not activation evidence.

## Trust boundary

Codex is the sole orchestrator, integrator, and final verifier. Claude Code and Grok output is untrusted candidate work until Codex independently inspects the exact worktree, verifies the attestation, and runs acceptance checks.

External workers never receive authority to commit, merge, push, publish, deploy, change credentials, or modify active Codex configuration. Writing sessions require a confirmed linked Git worktree and a non-empty owned path set. Provider, model, mode, cwd, worktree, build, or inherited-MCP mismatches fail closed.

Release tags must be annotated and bind the exact release commit to local authenticated read-only canary evidence for both providers. The public workflow validates the recorded provider versions, exact models, PASS states, run timestamp, and zero inherited MCP servers without placing provider credentials in public CI.

## Credentials and privacy

This project does not store provider credentials. Authentication is handled by the official Claude Code and Grok CLIs. Do not include secrets, cookies, authorization headers, private keys, or complete environment dumps in task prompts, issues, logs, screenshots, or repositories.

Errors are sanitized before crossing the MCP boundary. Please redact sensitive paths and data from security reports.

## Reporting a vulnerability

Open a private GitHub security advisory at:

https://github.com/zhaogewudi666/codex-agent-team/security/advisories/new

Include the affected version, operating system, reproduction steps, expected behavior, observed behavior, and a minimal sanitized trace. Do not file public issues for credential exposure or sandbox escapes.

## Host migration

Installing a release and changing active host configuration are separate actions. A migration should:

1. bind a backup of the exact current configuration and its digest;
2. install the new release without disabling existing registrations;
3. start a fresh Codex process;
4. pass fast Doctor plus authenticated read-only canaries for both providers;
5. separately approve removal or disablement of old registrations;
6. retain a tested rollback until one real project run is accepted.

This repository does not perform those host changes automatically.
