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

test("orchestration routes every material node through the required evidence decision order", async () => {
  const body = await readFile(new URL("../../skills/orchestrating-multi-agent-development/SKILL.md", import.meta.url), "utf8");
  const orderedSteps = [
    /classify[^\n]*capability[^\n]*risk[^\n]*write set[^\n]*expected TTVR/i,
    /build[^\n]*candidates/i,
    /apply hard gates/i,
    /select[^\n]*eligible candidates/i,
    /record[^\n]*route decision/i,
    /visible same-scope replacement/i,
    /independently verifies?[^\n]*accepts?/i
  ];
  let previous = -1;
  for (const pattern of orderedSteps) {
    const match = pattern.exec(body);
    assert.ok(match, `missing decision step ${pattern}`);
    assert.ok(match.index > previous, `decision step is out of order: ${pattern}`);
    previous = match.index;
  }

  assert.match(body, /Codex direct/i);
  assert.match(body, /Codex-native[^\n]*policy-only candidate/i);
  assert.match(body, /explicit external (?:provider )?candidates?/i);
  assert.match(body, /plugin never selects[^\n]*provider/i);
  assert.match(body, /Codex-direct and Codex-native routes do not construct external packets/i);
  assert.doesNotMatch(body, /^- (?:Claude Code|Grok|Codex):/m);
});

test("orchestration hard-gates candidates and records an auditable route decision", async () => {
  const body = await readFile(new URL("../../skills/orchestrating-multi-agent-development/SKILL.md", import.meta.url), "utf8");

  for (const gate of [
    /health/i,
    /supported operation/i,
    /exact identity/i,
    /write isolation/i,
    /overlap/i,
    /cooldown/i,
    /profile[^\n]*(?:lane|replacement) cap/i,
    /remaining budget/i
  ]) assert.match(body, gate);

  for (const factor of [
    /current task fit/i,
    /accepted same-class evidence/i,
    /startup[^\n]*TTVR/i,
    /coordination cost/i,
    /independent value/i,
    /reputation[^\n]*weak prior/i
  ]) assert.match(body, factor);

  for (const field of [
    "node_id", "task_class", "profile", "candidates", "chosen", "health", "capability",
    "vetoes", "reason", "replacement_of", "failure", "lease disposition", "cooldown hits", "decision time"
  ]) assert.match(body, new RegExp(field.replace(" ", "[ _]"), "i"));
});

test("orchestration enforces exact profile caps and visible class-local replacement", async () => {
  const body = await readFile(new URL("../../skills/orchestrating-multi-agent-development/SKILL.md", import.meta.url), "utf8");

  assert.match(body, /Fast[^\n]*1[^\n]*0[^\n]*(?:no|false)/i);
  assert.match(body, /Standard[^\n]*1[^\n]*1[^\n]*(?:yes|true)/i);
  assert.match(body, /Rigorous[^\n]*2[^\n]*2[^\n]*(?:yes|true)/i);
  assert.match(body, /session-local[^\n]*task class[^\n]*provider[^\n]*model[^\n]*failure class/i);
  assert.match(body, /fresh packet[^\n]*(?:and|\/)[^\n]*session/i);
  assert.match(body, /resolve[^\n]*lease[^\n]*before reuse/i);
  assert.match(body, /preserv[^\n]*objective[^\n]*grants[^\n]*owned paths[^\n]*forbidden actions[^\n]*interfaces/i);
  assert.match(body, /small tasks?[^\n]*Codex direct/i);
  assert.match(body, /overlapping writers?[^\n]*(?:forbidden|never)/i);
  assert.match(body, /no silent fallback|never silently/i);
});

test("review routing owns deterministic OCR as candidate preflight evidence", async () => {
  const body = await readFile(new URL("../../skills/review-routing/SKILL.md", import.meta.url), "utf8");

  assert.match(body, /ocr delegate preview/i);
  assert.match(body, /ocr delegate rule/i);
  assert.match(body, /paths\s+emitted by that preview/i);
  assert.match(body, /--repo/);
  assert.match(body, /--from/);
  assert.match(body, /--to/);
  assert.match(body, /deterministic/i);
  assert.match(body, /candidate (?:evidence|context)/i);
  assert.match(body, /(?:absence|missing|unavailable|failure).{0,80}(?:visible|explicit|record)/is);
  assert.match(body, /Claude/i);
  assert.match(body, /Grok/i);
  assert.match(body, /independent/i);
  assert.match(body, /both independent Claude and Grok/i);
  assert.match(body, /Codex.*(?:final|independently).*(?:accept|verif)/is);
  assert.match(body, /inherited_mcp_count:\s*0|zero inherited MCP|no inherited MCP|never inherits MCP/i);
  assert.match(body, /(?:do not|never|forbidden).{0,40}OCR.{0,40}(?:LLM|config|viewer|updater)/is);
  assert.match(body, /never asks Claude or Grok to run OCR|never grants OCR as a\s+worker capability/i);
  assert.match(body, /never inherit or grant\s+OCR, Firecrawl, Tavily, Context7/i);
  assert.doesNotMatch(body, /(?:Firecrawl|Tavily)\s+MCP\s+into\s+workers/i);
  assert.doesNotMatch(body, /worker packet inherits (?:OCR|Firecrawl|Tavily|Context7|MCP)/i);
});

test("delegation defaults to direct Codex and uses packet v3 candidate context plus one injected repo MCP", async () => {
  const body = await readFile(new URL("../../skills/delegate-external-workers/SKILL.md", import.meta.url), "utf8");
  assert.match(body, /default.{0,40}Codex direct/is);
  assert.match(body, /explicit(?:ly)?.{0,50}(?:multi-agent|Claude|Grok)/is);
  assert.match(body, /packet v3/i);
  assert.match(body, /context_capsule/);
  assert.match(body, /candidate context/i);
  assert.match(body, /inherited_mcp_count:\s*0/);
  assert.match(body, /injected.{0,30}repo MCP/is);
  assert.doesNotMatch(body, /ocr delegate preview/i);
});

test("repository command gateway documents the six typed operations and no shell strings", async () => {
  const body = await readFile(new URL("../../skills/repository-command-gateway/SKILL.md", import.meta.url), "utf8");
  for (const operation of ["repo.search", "repo.test", "repo.lint", "repo.build", "repo.diff", "repo.typecheck"]) {
    assert.match(body, new RegExp(operation.replace(".", "\\.")));
  }
  assert.match(body, /canonical Git repository root/i);
  assert.match(body, /argv/i);
  assert.match(body, /shell:false|shell false/i);
});
