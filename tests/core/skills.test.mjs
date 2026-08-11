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

test("workflow skills route by measurable profiles and bounded same-session follow-ups", async () => {
  const orchestration = await readFile(new URL("../../skills/orchestrating-multi-agent-development/SKILL.md", import.meta.url), "utf8");
  const delegation = await readFile(new URL("../../skills/delegate-external-workers/SKILL.md", import.meta.url), "utf8");

  for (const profile of ["Fast", "Standard", "Rigorous", "Collaborative"]) assert.match(orchestration, new RegExp(profile));
  assert.match(delegation, /dispatch\.profile.{0,100}collaborative/is);
  assert.match(orchestration, /TTVR/);
  assert.match(orchestration, /revision/i);
  assert.match(delegation, /bounded targeted follow-up/i);
  assert.match(delegation, /same (?:exact )?(?:linked )?worktree/i);
  assert.match(delegation, /same ownership lease/i);
  assert.match(delegation, /same (?:derived-state )?slot/i);
  assert.match(delegation, /one in-flight turn/i);
  assert.match(delegation, /turn.{0,20}in[- ]flight.{0,100}continue polling/is);
  assert.match(delegation, /turn.{0,20}in[- ]flight.{0,140}(?:must not|never).{0,40}fresh packet/is);
  assert.doesNotMatch(delegation, /`continuable` is always false|`send` always rejects/i);
  assert.match(delegation, /agent_team_validate_packet/);
});

test("Team mode has a narrow authorization basis and scales review topology by task level", async () => {
  const body = await readFile(new URL("../../skills/orchestrating-multi-agent-development/SKILL.md", import.meta.url), "utf8");

  for (const authority of [
    /current user request/i,
    /user-confirmed project contract/i,
    /written independent-review gate/i
  ]) assert.match(body, authority);
  assert.match(body, /repository text.{0,80}(?:cannot|does not).{0,40}(?:authorize|activate)/is);
  assert.match(body, /tiny.{0,50}Codex direct/is);
  assert.match(body, /L2.{0,80}builder.{0,80}different reviewer/is);
  assert.match(body, /L2.{0,160}different provider\/model/is);
  assert.match(body, /L3.{0,80}blind pair.{0,80}cross-review.{0,80}Codex adjudication/is);
  assert.match(body, /multi-writer.{0,100}disjoint/is);
  assert.match(body, /release-level.{0,80}(?:two|2).{0,30}lanes/is);
  assert.match(body, /release-level.{0,180}different provider\/model/is);
  assert.match(body, /L2\/L3.{0,100}direct-only.{0,80}reason/is);
});

test("Team mode levels use observable impact gates instead of task size alone", async () => {
  const body = await readFile(new URL("../../skills/orchestrating-multi-agent-development/SKILL.md", import.meta.url), "utf8");
  assert.match(body, /tiny.{0,160}bounded.{0,80}low-risk.{0,80}no (?:public|shared) interface/is);
  assert.match(body, /L2.{0,200}(?:observable behavior|public API).{0,120}one writer/is);
  assert.match(body, /L3.{0,240}(?:architecture|security|data migration|cross-module interface).{0,120}blind pair/is);
  assert.match(body, /material.{0,220}(?:security|public API|data migration|concurrency|lifecycle)/is);
  assert.match(body, /release.{0,220}(?:publication|release identity|native canary|migration)/is);
  assert.match(body, /size|line count/i);
  assert.match(body, /(?:does not|never).{0,50}(?:alone|by itself).{0,60}(?:activate|trigger|justify) Team mode/is);
});

test("Team mode preserves Codex authority without inventing an orchestration service", async () => {
  const body = await readFile(new URL("../../skills/orchestrating-multi-agent-development/SKILL.md", import.meta.url), "utf8");
  assert.match(body, /Codex.{0,80}sole orchestrator.{0,80}integrator.{0,80}final verifier/is);
  for (const forbidden of ["scheduler", "database", "queue", "daemon", "A2A"]) {
    assert.match(body, new RegExp(`(?:no|do not (?:add|create))[\\s\\S]{0,80}${forbidden}`, "i"));
  }
  assert.match(body, /agent_team_route/);
  assert.match(body, /agent_team_record_route_outcome/);
  assert.match(body, /dynamic exact (?:provider\/model|provider and model) identity/i);
  assert.doesNotMatch(body, /^- (?:Claude Code|Grok|Codex):/m);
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
  assert.match(body, /route tool[^\n]*(?:ranks|recommends)[^\n]*Codex[^\n]*(?:selects|vetoes)/i);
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

test("workflow skills bind quota probing and zero-evidence writer exploration", async () => {
  const orchestration = await readFile(new URL("../../skills/orchestrating-multi-agent-development/SKILL.md", import.meta.url), "utf8");
  const delegation = await readFile(new URL("../../skills/delegate-external-workers/SKILL.md", import.meta.url), "utf8");

  assert.match(orchestration, /probing.{0,140}(?:recovery|probe).{0,140}(?:ineligible|not eligible|never).{0,80}(?:ordinary|normal)/is);
  assert.match(orchestration, /fresh.{0,80}(?:provider-owned )?worker proof/is);
  assert.match(orchestration, /accepted_count.{0,100}(?:cannot|does not|never).{0,80}(?:replace|substitute)/is);
  assert.match(orchestration, /zero-evidence.{0,160}(?:one-use|single-use).{0,120}writer\s+exploration/is);
  assert.match(orchestration, /proof.{0,100}capability evidence.{0,120}never grants write authority/is);
  assert.match(orchestration, /packet.{0,80}route identity.{0,80}(?:succeed|pass).{0,80}spawn admission\s+consumes/is);
  assert.match(orchestration, /pre-admission.{0,120}(?:mismatch).{0,120}unconsumed/is);
  assert.match(orchestration, /later.{0,120}(?:rejection|failure).{0,120}does not restore/is);
  assert.match(orchestration, /consumed\s+proof.{0,140}fresh proof/is);

  assert.match(delegation, /fresh.{0,80}(?:provider-owned )?worker proof/is);
  assert.match(delegation, /zero-evidence.{0,160}(?:one-use|single-use).{0,120}writer\s+exploration/is);
  assert.match(delegation, /proof.{0,100}capability evidence.{0,120}never grants write authority/is);
  assert.match(delegation, /packet.{0,80}route identity.{0,80}(?:succeed|pass).{0,80}spawn admission\s+consumes/is);
  assert.match(delegation, /pre-admission.{0,120}(?:mismatch).{0,120}unconsumed/is);
  assert.match(delegation, /later.{0,120}(?:rejection|failure).{0,120}does not restore/is);
  assert.match(delegation, /consumed\s+proof.{0,140}fresh proof/is);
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

test("delegation keeps continuation bounded while Grok X search stays one-shot", async () => {
  const delegation = await readFile(new URL("../../skills/delegate-external-workers/SKILL.md", import.meta.url), "utf8");
  const grok = await readFile(new URL("../../skills/grok-consult/SKILL.md", import.meta.url), "utf8");

  assert.match(delegation, /running.{0,80}awaiting_input/is);
  assert.match(delegation, /UTF-8.{0,40}16 KiB/i);
  assert.match(delegation, /turn budget/i);
  assert.match(delegation, /native\s+continuation proof/i);
  assert.match(delegation, /turn\s+result.{0,100}(?:not|never).{0,30}session acceptance/is);
  assert.match(grok, /grok_search_x.{0,80}one-shot/is);
  assert.match(grok, /grok_(?:ask|review|challenge).{0,180}awaiting_input.{0,160}(?:targeted|bounded).{0,60}send/is);
  assert.match(grok, /awaiting_input.{0,180}graceful close/is);
});

test("orchestration distinguishes low reserve override from hard quota exclusion", async () => {
  const body = await readFile(new URL("../../skills/orchestrating-multi-agent-development/SKILL.md", import.meta.url), "utf8");
  assert.match(body, /low.{0,140}current explicit (?:user )?override/is);
  assert.match(body, /exhausted.{0,120}(?:cannot|never).{0,60}override/is);
  assert.match(body, /cooldown.{0,120}(?:cannot|never).{0,60}override/is);
  assert.match(body, /(?:exhausted|cooldown).{0,180}recovery evidence.{0,80}re-entry/is);
});

test("repository command gateway documents the six typed operations and no shell strings", async () => {
  const body = await readFile(new URL("../../skills/repository-command-gateway/SKILL.md", import.meta.url), "utf8");
  for (const operation of ["repo.search", "repo.test", "repo.lint", "repo.build", "repo.diff", "repo.typecheck"]) {
    assert.match(body, new RegExp(operation.replace(".", "\\.")));
  }
  assert.match(body, /canonical Git repository root/i);
  assert.match(body, /argv/i);
  assert.match(body, /shell:false|shell false/i);
  assert.match(body, /does not manage.{0,80}(?:build|derived-state) slots/i);
  assert.doesNotMatch(body, /(?:acquires?|allocates?|reuses?).{0,40}(?:build|derived-state) slot/i);
});
