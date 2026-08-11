---
name: grok-consult
description: Use when Codex needs an independent Grok answer, challenge, review, or public X search without changing the controlling model.
---

# Grok Consult

Codex remains the orchestrator and controlling model. Do not create a second scheduler.
All operations use the official Grok Build CLI through ACP. Host MCP servers
are never inherited; the plugin injects only its credential-free,
packet-bound `repo` MCP. Never use a loopback model proxy or silently
substitute another provider or model.

## Choose the operation

- `grok_ask`: independent answer or second opinion.
- `grok_review`: bounded review of a plan, diff, or artifact.
- `grok_challenge`: strongest counterarguments and hidden assumptions.
- `grok_search_x`: one-shot native public X search plus deterministic status-ID
  timestamp validation; it never uses continuation or `send`.

Send only the minimum relevant context. Do not include credentials, unrelated
history, private host inventory, or complete environment/configuration data.

Consultation is read-only. Require a healthy official Grok CLI, exact model,
ACP handshake, `session/new` with exactly the plugin-owned repo stdio server,
read-only sandbox, and zero inherited MCP servers. A missing or unexpected MCP,
capability, or authentication failure is a typed hard failure.

Poll with the latest revision until a terminal result. `not_modified` and long
silence do not justify cancellation; activity reports only observed ACP events,
not hidden thinking, and never extends the packet's absolute timeout. On a
typed balance/quota failure wait for external account resolution, and on a
rate limit use only bounded backoff. Any replacement is a visible fresh packet,
never a silent provider fallback.

For `grok_ask`, `grok_review`, and `grok_challenge`, an `awaiting_input`
boundary requires an explicit choice: use one bounded targeted `send` for a
specific unresolved point when continuation proof and budget remain, or request
a graceful close and proceed to Codex evaluation. While a turn is in flight,
continue polling. `grok_search_x` remains one-shot and never enters this choice.

For X search, treat model-returned URLs, authors, timestamps, engagement, and
quotations as candidates until they are present in actual native tool evidence.
Decode the timestamp from each public status ID and exclude results outside the
requested window. Never invent placeholder posts.

Codex evaluates the answer and remains responsible for the final conclusion.
