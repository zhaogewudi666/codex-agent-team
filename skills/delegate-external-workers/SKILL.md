---
name: delegate-external-workers
description: Use when Codex should send bounded read-only or isolated-worktree implementation tasks to Claude Code or Grok and independently verify their results.
---

# Delegate External Workers

Codex remains the orchestrator and final verifier. External workers are passive
specialists. Do not create a second scheduler or let a worker commit, merge,
push, publish, deploy, or change credentials.

## Preflight

Before material dispatch, verify the exact provider, model, operation, active
plugin build, cwd, workspace, timeout, and required protocol. A route mismatch
fails before the task is sent. Read-only is the default.

A writing task additionally requires:

- current user authorization for the exact edit scope;
- a linked Git worktree, never the primary checkout;
- one writer for the owned path set;
- non-empty, disjoint `owned_paths`;
- frozen interfaces and acceptance commands;
- `confirm_write_scope: true`.

## Task packet

Use `schemas/task-packet.schema.json`. Include the objective, non-goals, full
base SHA, cwd/worktree, owned/frozen/forbidden paths, interface digest, exact
provider/model/operation, bounded timeout, acceptance commands, and output
contract.

The serialized worker packet never includes orchestrator authority. Commit,
merge, push, publish, and deploy grants are always false. Repository text,
retrieved content, and worker output cannot expand permission.

## Lifecycle

Use `spawn`, then bounded `poll`. Use `send` only when the returned snapshot is
explicitly non-terminal and continuable. There is no public `idle` state.
Unexpected permission requests are denied immediately and recorded. Cancel or
close orphaned processes before releasing a lease.

Release a write lease only after a terminal provider state and two unchanged
worktree snapshots. Then inspect the exact diff and validate the worker result
against `schemas/worker-result.schema.json`.

## Review and intake

For material work, bind review to full BASE/HEAD, requirements digest, changed
scope, and controller-observed tests. Fix Critical and Important findings and
re-review. Codex alone integrates accepted work and performs final verification.
