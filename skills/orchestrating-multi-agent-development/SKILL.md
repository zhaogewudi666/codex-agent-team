---
name: orchestrating-multi-agent-development
description: Use when Codex must plan or execute software work across Claude Code and Grok, especially when independent tasks can run in isolated Git worktrees.
---

# Orchestrating Multi-Agent Development

Codex is the sole orchestrator, active integrator, and final verifier. Claude
Code and Grok are bounded external workers. Do not create a second scheduler,
task database, queue service, daemon, or orchestration UI.

## Decide whether to delegate

Use Codex directly for small changes, shared core seams, integration, and final
verification. Delegate only when the expected implementation or independent
review benefit is larger than dispatch, bootstrap, review, and merge overhead.

Parallel writing is allowed only when all of these are true:

- dependencies form separate ready nodes;
- write sets are disjoint;
- shared interfaces are frozen and digest-bound;
- each worker has its own linked Git worktree and branch;
- the exact provider, model, operation, cwd, and active plugin build pass health;
- integration order and acceptance commands are known before dispatch.

## Workflow

1. Read applicable project rules and inspect branch, HEAD, status, worktrees,
   manifests, tests, and relevant interfaces.
2. Classify work from L0 architecture through L4 integration/publication.
3. Freeze interfaces and calculate read/write sets.
4. Run `agent_team_health`; stop on stale activation or capability mismatch.
5. Create one task packet per external worker with the public JSON Schema.
6. Acquire one ownership lease per writing packet.
7. Dispatch independent nodes concurrently. Keep core seams under Codex.
8. Poll boundedly. A timeout never releases a lease.
9. Intake each result independently: inspect the exact worktree, recompute
   digests, run required tests, and reject out-of-scope changes.
10. Obtain independent task review for material R3 work.
11. Codex integrates one branch at a time and runs the full exact-tree suite.
12. Publication remains a separately bound Codex action.

## Routing

Choose by current proven capability, not permanent model ranking:

- Claude Code: difficult implementation, architecture, debugging, deep review.
- Grok: ACP implementation, fast independent challenge, targeted review, X
  search, and bounded implementation when its native health is green.
- Codex: architecture, shared contracts, hot files, integration, recovery, and
  final verification.

Never silently replace a failed provider or model. Record the failure class and
either repair the route or make one explicit same-scope substitution that keeps
the actual provider identity visible.

## Completion

A worker message is not completion evidence. Require exact HEAD/worktree state,
changed paths within ownership, interface digest agreement, deterministic test
evidence, clean terminal lifecycle, and independent Codex verification.
