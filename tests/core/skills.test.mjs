import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("workflow skills keep Codex in control and prohibit a second scheduler", async () => {
  for (const path of [
    "../../skills/orchestrating-multi-agent-development/SKILL.md",
    "../../skills/delegate-external-workers/SKILL.md",
    "../../skills/grok-consult/SKILL.md"
  ]) {
    const body = await readFile(new URL(path, import.meta.url), "utf8");
    assert.match(body, /Codex.*orchestrator/i);
    assert.match(body, /no second scheduler|do not create a second scheduler/i);
  }
});

test("workflow skills route by measurable profiles and restart handoffs", async () => {
  const orchestration = await readFile(new URL("../../skills/orchestrating-multi-agent-development/SKILL.md", import.meta.url), "utf8");
  const delegation = await readFile(new URL("../../skills/delegate-external-workers/SKILL.md", import.meta.url), "utf8");

  for (const profile of ["Fast", "Standard", "Rigorous"]) assert.match(orchestration, new RegExp(profile));
  assert.match(orchestration, /TTVR/);
  assert.match(orchestration, /revision/i);
  assert.match(delegation, /restart-with-handoff/);
  assert.match(delegation, /send.*always.*reject|always.*reject.*send/is);
  assert.match(delegation, /agent_team_validate_packet/);
});
