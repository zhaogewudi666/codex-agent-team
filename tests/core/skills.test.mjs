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
