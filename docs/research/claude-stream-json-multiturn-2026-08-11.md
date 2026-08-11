# Claude Code stream-json multi-turn native spike — 2026-08-11

## Binding

- Repository base: `0ab54a996a39a172650be0f57587e7d96e4de9e1`
- Claude Code: `2.1.227`
- Exact model: `claude-opus-5`
- Protocol: `stream-json` input and output
- Sandbox: packet-bound read-only repository MCP, zero inherited MCP
- Argument-vector SHA-256: `0baf043c50ce6a8f1545379ab123585a836e216ebc1377e2f902a62c90beb5f4`
- Sanitized event transcript SHA-256: `d1445c345d48349c15dde7f00ca8f2f328b9704d048df693df9612994b9ec291`

No raw prompt, credential, environment, or provider transcript is retained here.

## Procedure

One official Claude Code child was launched with the adapter's current argument shape, strict MCP configuration, exact model, disabled session persistence, and a packet-bound `bounded-reader` native agent. Its scoped-agent `maxTurns` was set to 24 for this spike.

Turn 1 supplied a random nonce and required an exact bounded response. After the first `result`, stdin remained open and the same child received turn 2. Turn 2 was required to recover the nonce from native session context. Stdin was then ended and the child exited cleanly.

## Observed evidence

- One operating-system child PID served both turns.
- Both turns returned their exact expected nonce-bound response.
- The child remained alive after the first `result`.
- The CLI accepted the scoped-agent `maxTurns:24` definition.
- Model, cwd, `repo` MCP, and `bounded-reader` identity remained equal across turns.
- The process exited with code 0 after stdin conclusion.
- No stderr diagnostic was emitted.
- Claude Code emitted one matching `system/init` per turn, two total. Therefore a single-init-count assertion is not compatible with the installed native protocol. Every init event must instead be re-attested against the frozen identity.

## Decision

**GO.** The installed Claude Code stream-json transport supports real ordered same-process continuation with native context continuity. Implementation must retain stdin and the child at a turn boundary and must accept repeated init events only when all frozen identity fields still match.
