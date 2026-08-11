# Workspace and Derived-State Contract

Source isolation and generated artifacts are different resources. This policy
is ecosystem-neutral: the same decisions apply to Rust, Node, and Go without a
mandatory `sccache`, compiler wrapper, or remote cache.

## Source workspaces

- A read-only lane reuses the authorized checkout. It creates no linked
  worktree and no project-local build, generated, or derived-state root.
- A writer receives one linked worktree and one disjoint `owned_paths` set.
  Every turn in that writer session reuses the same exact worktree and ownership
  lease.
- Concurrent writers require separate linked worktrees and disjoint ownership.
  Generated roots never enter `owned_paths`, accepted source contribution, or
  final worktree intake.

One Git-visible baseline is captured before the writer starts and final intake
runs once after the final turn. Read-only work has no source intake.

## Stable derived-state slots

A compatible writer reuses the same stable derived-state slot across every turn
and focused verification command. Slots are keyed by bounded compatibility
evidence, not allocated per command. The repository command gateway executes
typed commands but does not allocate or manage these slots.

Heavy verification defaults to one concurrent slot. A route may raise the cap
to two only with recorded host-headroom and measured-value evidence plus an
independent slot. Waiting consumes the immutable deadline: it cannot extend the
deadline, skip the declared acceptance command, or convert an unrun command into
success.

## Fail-visible budgets

Declared roots and byte budgets are frozen before execution. An undeclared root
produces `workspace_pollution`; exceeding the byte budget produces
`artifact_budget_exceeded`. Both outcomes preserve bounded evidence and perform
no automatic deletion, cleanup, pruning, or eviction. They never silently
accept generated content as source.

The policy does not prescribe ecosystem tooling. A Rust fixture may use Cargo,
a Node fixture may use its manifest scripts, and a Go fixture may use `go test`;
none requires `sccache` or a remote cache. Cold release verification remains a
separately reported proof rather than a reason to create an unbounded new root.
