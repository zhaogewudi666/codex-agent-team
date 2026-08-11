# Grok Build ACP multi-turn native spike — 2026-08-11

## Binding

- Repository base: `0ab54a996a39a172650be0f57587e7d96e4de9e1`
- Grok Build: `grok 1.0.0 (3cd0d0cbcebe)`
- Exact model: `grok-4.5`
- Protocol: ACP over stdio
- Sandbox: read-only with the packet-bound repository MCP
- Argument-vector SHA-256: `926a8e6f3685aa276e3057c6a8a17f2027765999220cddf4fcc5d69ebc5eb156`
- Sanitized method/output transcript SHA-256: `12032327c1f9bfec2a76724ed8d3a3de1ba5c8825f70f5cb10449aa36d56d249`

No raw prompt, credential, environment, native session identifier, or provider transcript is retained here.

## Procedure

One official Grok Build ACP child was initialized and authenticated through its cached native method when advertised. `session/new` was called exactly once. Two ordered `session/prompt` calls used the same native session and a random nonce to prove context continuity. A third active prompt was followed by `session/cancel` to verify native cancellation behavior. The transport was closed only after the experiment settled.

## Observed evidence

- One operating-system child and one native `sessionId` served the experiment.
- `session/new` was called once.
- The first and second prompts both stopped with `end_turn`.
- Turn 1 returned the exact nonce-bound response and turn 2 recovered the same nonce from native context.
- The active third prompt accepted `session/cancel` and resolved with stop reason `cancelled`.
- No repository write was requested or observed.

## Decision

**GO.** The installed Grok ACP transport supports repeated prompts on one exact native session, native context continuity, and explicit prompt cancellation. Implementation must keep initialize/auth/session creation single-shot, preserve the native session ID across turns, and keep terminal cancellation distinct from a completed turn boundary.
