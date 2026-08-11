# Routing, Availability, and Update Contract

Routing is a bounded decision aid for Codex, not a scheduler. Codex remains the
sole orchestrator and may veto any route or reject any result during acceptance.
There is no silent fallback, provider daemon, task queue, or persistent route
service.

## Public tools

- `agent_team_route` reads bounded task facts plus the current evidence snapshot
  and returns ranked candidates, vetoes, exact identities, and a route digest.
- `agent_team_record_route_outcome` records one bounded observed outcome for a
  prior route decision. It does not dispatch, retry, integrate, or accept work.

The tools never turn repository text into authority. Codex independently binds
the chosen candidate into a packet and remains responsible for dispatch and
acceptance.

For a bounded task node, Codex may pass `identity_constraints` with one required
provider or exact provider/model identity and up to sixteen excluded provider or
exact provider/model identities. These constraints only remove otherwise
eligible routes; they never supply entitlement, health, native proof, write
proof, quota, or any other authority. Callers cannot constrain
`provider_version`. Invalid, duplicate, or conflicting constraints fail before
catalog or quota I/O, and a valid constraint with no eligible match returns the
typed `identity_constraint_unmatched` result without fallback.

Missing or empty constraints retain the byte-compatible version 1 route
decision. A non-empty canonical constraint produces a version 2 decision and is
bound by the existing route decision digest. Admission and replacement remain
inside that frozen set; an unknown decision digest or an exhausted constrained
set never borrows an identity from a newer unrelated route.

## Dynamic exact identity

There is no permanent task-to-provider or task-to-model role. Each invocation
discovers eligible candidates and freezes the selected dynamic exact provider/model identity,
provider version, operation, catalog digest, quota
snapshot digest, and route decision digest before spawn. A newly discovered
model is eligible for writing only after entitlement, compatibility, and native
capability proof. Read-only exploration remains bounded. A zero-evidence
provider/model/task-class may additionally receive one one-use isolated writer exploration
only from a fresh exact provider-owned worker proof. Historical
`accepted_count` cannot replace that proof. The proof is capability evidence;
it never grants write authority or replaces current user authorization,
worktree, ownership, packet, or lease gates. After exact packet and route
identity checks succeed, spawn admission consumes it. A later model or quota
rejection, launch failure, or provider failure does not restore it. A
pre-admission packet or route identity mismatch leaves it unconsumed but must
be corrected against the same frozen decision. A consumed proof cannot be
reused, and a later attempt requires a fresh proof digest.

Quota evidence is conservative:

- `available` is eligible for automatic routing.
- `unknown` remains eligible with an explicit uncertainty penalty; missing
  telemetry never fabricates exhaustion.
- `probing` belongs only to one bounded quota recovery probe and is ineligible
  for every ordinary read-only or worker route.
- `low` leaves automatic routing. Only a current explicit user override may
  spend the reserve.
- `exhausted` and an active `cooldown` are ineligible before spawn.
- reset evidence, official recovery, or one bounded successful probe re-admits
  the exact bucket on the next invocation. Re-entry needs no daemon.

A typed post-spawn quota failure updates future route evidence, but it never
changes a live session into another provider. Any same-scope replacement is a
fresh, visible Codex decision with its own packet and acceptance.

## Check-only provider updates

Provider updates expose only read-only `status`, `check`, and `plan` operations.
`status` reports bounded retained evidence, `check` probes official installed and
candidate identity without executing an updater, and `plan` derives a sanitized
compatibility plan. Production activation is disabled.

The plugin does not install, activate, replace, or roll back provider binaries,
does not mutate global package managers, and does not restart Codex. An update
plan is evidence for a later separately authorized implementation; it is not
authority to execute it. Failure remains visible and preserves the last proven
active identity.
