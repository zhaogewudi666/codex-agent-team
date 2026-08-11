import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDoctor } from "../../src/doctor/index.mjs";

test("fast doctor rejects stale activation and machine-specific runtime paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-team-doctor-"));
  await mkdir(join(root, ".codex-plugin"), {recursive: true});
  await writeFile(join(root, ".codex-plugin", "plugin.json"), JSON.stringify({name: "codex-agent-team", version: "0.1.0"}));
  await writeFile(join(root, ".mcp.json"), JSON.stringify({mcpServers: {team: {command: "/Users/example/node"}}}));
  const doctor = createDoctor({
    root,
    expectedBuild: {version: "0.1.0", commit: "expected", digest: "a".repeat(64)},
    activeBuild: async () => ({version: "0.1.0", commit: "old", digest: "b".repeat(64)}),
    runCommand: async () => ({exitCode: 0, stdout: "ok", stderr: ""})
  });
  const report = await doctor.run({native: false});
  assert.equal(report.healthy, false);
  assert.ok(report.checks.some((check) => check.id === "portable-paths" && !check.ok));
  assert.ok(report.checks.some((check) => check.id === "active-build" && !check.ok));
});

test("doctor requires exact provider health and no inherited MCP", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-team-doctor-"));
  await mkdir(join(root, ".codex-plugin"), {recursive: true});
  await writeFile(join(root, ".codex-plugin", "plugin.json"), JSON.stringify({name: "codex-agent-team", version: "0.1.0"}));
  await writeFile(join(root, ".mcp.json"), JSON.stringify({mcpServers: {team: {command: "node", args: ["./src/mcp/server.mjs"], cwd: "."}}}));
  const build = {version: "0.1.0", commit: "same", digest: "a".repeat(64)};
  const doctor = createDoctor({
    root,
    expectedBuild: build,
    activeBuild: async () => build,
    runCommand: async (command) => ({exitCode: 0, stdout: `${command} 1.0.0`, stderr: ""}),
    providers: {
      claude: {health: async () => ({healthy: true, inherited_mcp_count: 0})},
      grok: {health: async () => ({healthy: true, inherited_mcp_count: 0})}
    },
    updates: {
      status: async () => ({"claude-code": null, "grok-build": null}),
      check: async () => assert.fail("doctor must not run update checks")
    }
  });
  const report = await doctor.run({native: false});
  assert.equal(report.healthy, true);
  assert.ok(report.checks.every((check) => check.ok));
  assert.equal(report.updates.mode, "check_only");
  assert.equal(report.updates.activation, "disabled");
});

test("standalone doctor reports source identity without fabricating active-process proof", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-team-doctor-"));
  await mkdir(join(root, ".codex-plugin"), {recursive: true});
  await writeFile(join(root, ".codex-plugin", "plugin.json"), JSON.stringify({name: "codex-agent-team", version: "0.1.0"}));
  await writeFile(join(root, ".mcp.json"), JSON.stringify({mcpServers: {team: {command: "node", args: ["./src/mcp/server.mjs"]}}}));
  const build = {version: "0.1.0", commit: "source", digest: "a".repeat(64)};
  const doctor = createDoctor({
    root,
    expectedBuild: build,
    runCommand: async () => ({exitCode: 0, stdout: "ok", stderr: ""})
  });
  const report = await doctor.run();
  assert.equal(report.activation_verified, false);
  assert.ok(report.checks.some((check) => check.id === "source-build" && check.ok));
  assert.ok(!report.checks.some((check) => check.id === "active-build"));
});

test("native doctor requires two-turn proof, dynamic send, and zero inherited MCP independently", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-team-doctor-"));
  await mkdir(join(root, ".codex-plugin"), {recursive: true});
  await writeFile(join(root, ".codex-plugin", "plugin.json"), JSON.stringify({name: "codex-agent-team", version: "0.5.0"}));
  await writeFile(join(root, ".mcp.json"), JSON.stringify({mcpServers: {team: {command: "node", args: ["./src/mcp/server.mjs"]}}}));
  const build = {version: "0.5.0", commit: "same", digest: "a".repeat(64)};
  const proven = {
    healthy: true,
    inherited_mcp_count: 0,
    capabilities: {continuations: ["poll", "restart-with-handoff", "send"]},
    health_evidence: {native_canary: "passed", continuation_canary: "passed"}
  };
  const oneShotOnly = {
    healthy: true,
    inherited_mcp_count: 0,
    capabilities: {continuations: ["poll", "restart-with-handoff"]},
    health_evidence: {native_canary: "passed", continuation_canary: "failed"}
  };
  const doctor = createDoctor({
    root,
    expectedBuild: build,
    activeBuild: async () => build,
    runCommand: async () => ({exitCode: 0, stdout: "ok", stderr: ""}),
    providers: {
      claude: {health: async () => proven},
      grok: {health: async () => oneShotOnly}
    }
  });

  const report = await doctor.run({native: true});
  assert.equal(report.healthy, false);
  assert.equal(report.checks.find((check) => check.id === "claude-provider").ok, true);
  assert.equal(report.checks.find((check) => check.id === "grok-provider").ok, false);
});

test("doctor does not block on retained update state for an unconfigured provider", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-team-doctor-"));
  await mkdir(join(root, ".codex-plugin"), {recursive: true});
  await writeFile(join(root, ".codex-plugin", "plugin.json"), JSON.stringify({name: "codex-agent-team", version: "0.5.0"}));
  await writeFile(join(root, ".mcp.json"), JSON.stringify({mcpServers: {team: {command: "node"}}}));
  const build = {version: "0.5.0", commit: "same", digest: "a".repeat(64)};
  const doctor = createDoctor({
    root,
    expectedBuild: build,
    activeBuild: async () => build,
    runCommand: async () => ({exitCode: 0, stdout: "ok", stderr: ""}),
    providers: {},
    updates: {status: async () => ({
      "claude-code": {provider: "claude-code", status: "adapter_update_required"},
      "grok-build": null
    })},
    updateProviders: []
  });

  const report = await doctor.run();
  assert.equal(report.healthy, true);
  assert.equal(report.checks.find((check) => check.id === "provider-update-status").ok, true);
});
