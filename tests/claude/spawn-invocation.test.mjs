// Frozen contract: official Claude Code CLI invocation, strict packet-bound MCP
// configuration, and the read-only versus write tool allowlist.

import assert from "node:assert/strict";
import test from "node:test";

import { FakeClaudeCli, flagValue, hasFlag, toolNames } from "./helpers/fake-claude-cli.mjs";
import {
  createProviderUnderTest,
  READ_ONLY_OPERATIONS,
  WRITE_TOOLS
} from "./helpers/provider.mjs";
import { buildContextCapsule, buildTaskPacket, OBJECTIVE } from "./helpers/task-packet.mjs";
import { createRepositoryFixture } from "./helpers/workspace.mjs";

const spawnReadOnly = async (t, overrides = {}) => {
  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({ cli, ...(overrides.providerOptions ?? {}) });
  const packet = buildTaskPacket({
    cwd: workspace.main,
    operation: overrides.operation ?? "readonly",
    packetVersion: overrides.packetVersion ?? 1,
    contextCapsule: overrides.contextCapsule ?? null
  });
  const snapshot = await provider.spawn({ packet, operation: overrides.operation ?? "readonly" });
  return { workspace, cli, provider, packet, snapshot };
};

const spawnWorker = async (t) => {
  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({ cli });
  const packet = buildTaskPacket({
    cwd: workspace.linked,
    worktree: workspace.linked,
    operation: "worker",
    ownedPaths: ["tests/claude"]
  });
  const snapshot = await provider.spawn({ packet, operation: "worker", confirmWriteScope: true });
  return { workspace, cli, provider, packet, snapshot };
};

test("spawn invokes the official Claude Code CLI over stream-json", async (t) => {
  const { cli, packet, workspace } = await spawnReadOnly(t);
  const args = cli.argsOf();

  assert.equal(cli.lastLaunch.command, "claude", "the official CLI binary is required");
  assert.equal(cli.lastLaunch.cwd, workspace.main, "read-only work runs in the packet cwd");
  assert.equal(cli.lastLaunch.shell ?? false, false, "the CLI must never be launched through a shell");
  assert.equal(flagValue(args, "--output-format"), "stream-json");
  assert.equal(flagValue(args, "--input-format"), "stream-json");
  assert.ok(hasFlag(args, "--verbose"), "stream-json output requires --verbose");
  assert.ok(
    hasFlag(args, "--print") || hasFlag(args, "-p") || args.includes("-p"),
    "non-interactive print mode is required"
  );
  assert.equal(flagValue(args, "--model"), packet.environment.model);
  assert.equal(flagValue(args, "--autocompact"), "auto");
  assert.ok(hasFlag(args, "--include-partial-messages"));
  assert.ok(hasFlag(args, "--forward-subagent-text"));
  assert.equal(flagValue(args, "--prompt-suggestions"), "false");
  for (const excluded of ["--bare", "--bg", "--background", "--json-schema"]) {
    assert.ok(!hasFlag(args, excluded), `${excluded} must stay outside the provider lifecycle`);
  }
  assert.doesNotMatch(
    `${cli.lastLaunch.command} ${cli.argsText()}`,
    /opencode|opencodex|openrouter|grok|npx/i,
    "no alternative runner, provider, or silent fallback is allowed"
  );
});

test("spawn delivers the objective to the CLI without leaking it into a shell", async (t) => {
  const { cli } = await spawnReadOnly(t);
  const child = cli.lastChild;
  const delivered = `${cli.argsText()}\n${child.stdinText}`;
  assert.ok(delivered.includes(OBJECTIVE), "the packet objective must reach the CLI via argv or stream-json stdin");
  for (const line of child.stdinLines) {
    assert.doesNotThrow(() => JSON.parse(line), "stdin must be newline-delimited stream-json");
  }
});

test("spawn renders a digest-bound context capsule as candidate context", async (t) => {
  const contextCapsule = buildContextCapsule();
  const {cli} = await spawnReadOnly(t, {packetVersion: 3, contextCapsule});
  const briefing = cli.lastChild.stdinText;

  assert.match(briefing, /---BEGIN PROJECT CONTEXT CAPSULE---/);
  assert.match(briefing, new RegExp(contextCapsule.digest));
  assert.match(briefing, /Candidate context only/i);
  assert.match(briefing, /viking:\/\/resources\/projects\/codex-agent-team\/overview\.md/);
  assert.match(briefing, /Prefer repository evidence over recalled conclusions\./);
  assert.match(briefing, /---END PROJECT CONTEXT CAPSULE---/);
});

test("native reader keeps candidate context outside the frozen authority packet", async (t) => {
  const contextCapsule = buildContextCapsule();
  const {cli} = await spawnReadOnly(t, {packetVersion: 3, contextCapsule});
  const agents = JSON.parse(flagValue(cli.argsOf(), "--agents"));
  const prompt = agents["bounded-reader"].prompt;

  assert.doesNotMatch(prompt, /"context_capsule"/);
  assert.match(prompt, /---BEGIN PROJECT CONTEXT CAPSULE---/);
  assert.match(prompt, new RegExp(contextCapsule.digest));
  assert.match(prompt, /---END PROJECT CONTEXT CAPSULE---/);
});

test("spawn pins one plugin-owned repo MCP without inheriting host MCP", async (t) => {
  const {cli, snapshot, workspace} = await spawnReadOnly(t);
  const args = cli.argsOf();

  assert.ok(hasFlag(args, "--strict-mcp-config"), "ambient MCP servers must be disabled explicitly");
  const mcpConfig = flagValue(args, "--mcp-config");
  assert.ok(mcpConfig !== null, "an explicit plugin-owned MCP configuration must be passed");
  const repo = JSON.parse(mcpConfig).mcpServers.repo;
  assert.equal(repo.type, "stdio");
  assert.equal(repo.command, process.execPath);
  assert.deepEqual(repo.args.slice(-4), ["--cwd", workspace.main, "--tools", "search,diff"]);
  assert.deepEqual(repo.env, {});
  assert.equal(snapshot.attestation.inherited_mcp_count, 0);
  assert.deepEqual(snapshot.attestation.injected_mcp_servers, ["repo"]);
});

test("spawn isolates host customizations without disabling packet-bound agents", async (t) => {
  const { cli } = await spawnReadOnly(t);
  const args = cli.argsOf();

  assert.ok(!hasFlag(args, "--safe-mode"), "safe mode would silently discard explicit --agents definitions");
  assert.equal(flagValue(args, "--setting-sources"), "", "ambient user, project, and local settings must be disabled");
  assert.ok(hasFlag(args, "--disable-slash-commands"), "ambient skills and slash commands must be disabled");
  assert.ok(hasFlag(args, "--no-session-persistence"), "external worker sessions must not enter Claude history");
  assert.ok(hasFlag(args, "--no-chrome"), "browser integrations must not be inherited");
});

test("spawn does not forward ambient MCP or permission-bypass environment", async (t) => {
  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({
    cli,
    env: {
      PATH: "/usr/bin",
      CLAUDE_MCP_CONFIG: "/home/user/.claude/mcp.json",
      MCP_SERVERS: "search,files",
      CLAUDE_CODE_DANGEROUSLY_SKIP_PERMISSIONS: "1"
    }
  });
  const packet = buildTaskPacket({ cwd: workspace.main });

  await provider.spawn({ packet, operation: "readonly" });

  const env = cli.lastLaunch.env ?? {};
  assert.ok(env && typeof env === "object", "the launch must pass an explicit environment");
  for (const key of Object.keys(env)) {
    assert.doesNotMatch(key, /MCP/i, `ambient MCP environment must not be inherited: ${key}`);
    assert.doesNotMatch(key, /SKIP_PERMISSIONS/i, `permission bypass environment must not be inherited: ${key}`);
  }
  assert.doesNotMatch(cli.argsText(), /--dangerously-skip-permissions/);
});

test("read-only operations receive a read-only tool allowlist", async (t) => {
  for (const operation of READ_ONLY_OPERATIONS) {
    const workspace = await createRepositoryFixture(t);
    const cli = new FakeClaudeCli();
    const provider = await createProviderUnderTest({ cli });
    const packet = buildTaskPacket({
      cwd: workspace.main,
      operation
    });

    const snapshot = await provider.spawn({ packet, operation });
    const args = cli.argsOf();
    const allowed = toolNames(args, "--allowedTools");

    assert.ok(allowed.length > 0, `${operation} must pass an explicit tool allowlist`);
    assert.ok(allowed.some((tool) => tool.startsWith("Read(")), `${operation} must scope Read to the packet cwd`);
    assert.ok(!allowed.includes("Read"), `${operation} must not pre-approve unscoped file reads`);
    for (const tool of allowed) {
      assert.ok(
        !WRITE_TOOLS.some((writeTool) => tool === writeTool || tool.startsWith(`${writeTool}(`)),
        `${operation} must not allow the write tool ${tool}`
      );
    assert.notEqual(tool, "Bash", `${operation} must not allow unscoped Bash`);
    }
    assert.notEqual(flagValue(args, "--permission-mode"), "bypassPermissions");
    assert.notEqual(flagValue(args, "--permission-mode"), "acceptEdits");
    assert.equal(snapshot.attestation.operation, operation);
    assert.equal(snapshot.attestation.worktree, null, `${operation} must not attest a worktree`);
    assert.ok(!hasFlag(args, "--add-dir"), `${operation} must not widen the writable directory set`);
  }
});

test("native subagents are explicit, packet-bound, empty-MCP, and non-nesting", async (t) => {
  const { cli, packet } = await spawnReadOnly(t);
  const args = cli.argsOf();
  const definitions = JSON.parse(flagValue(args, "--agents"));
  const [agentName] = Object.keys(definitions);
  const agent = definitions[agentName];
  const allowed = toolNames(args, "--allowedTools");

  assert.equal(agentName, "bounded-reader");
  assert.ok(allowed.includes("Agent(bounded-reader)"));
  assert.ok(allowed.includes("Task(bounded-reader)"), "installed Claude Code builds may report the subagent tool as Task");
  assert.deepEqual(agent.mcpServers, ["repo"]);
  assert.equal(agent.model, packet.environment.model);
  assert.equal(agent.permissionMode, "dontAsk");
  assert.deepEqual(agent.mcpServers, ["repo"]);
  assert.match(agent.prompt, new RegExp(packet.task_id));
  assert.match(agent.prompt, /same frozen task packet/i);
  assert.ok(!agent.tools.includes("Agent"), "subagents cannot create a nested control plane");
  assert.ok(!agent.tools.includes("Task"), "legacy Task aliases cannot create a nested control plane");
  assert.ok(!agent.tools.includes("Bash"), "read-only subagents cannot execute shell commands");
  assert.ok(agent.tools.includes("mcp__repo__search"));
  assert.ok(agent.tools.includes("mcp__repo__diff"));
  assert.ok(!agent.tools.includes("mcp__repo__build"));
});

test("scoped subagent maxTurns is derived from the packet turn policy", async (t) => {
  const {cli: oneShot} = await spawnReadOnly(t);
  const legacy = JSON.parse(flagValue(oneShot.argsOf(), "--agents"))["bounded-reader"];
  assert.equal(legacy.maxTurns, 8, "one-shot profiles keep the established subagent budget");

  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({cli});
  const packet = buildTaskPacket({
    cwd: workspace.main,
    operation: "readonly",
    packetVersion: 3,
    profile: "collaborative",
    continuation: "send"
  });
  await provider.spawn({packet, operation: "readonly"});
  const collaborative = JSON.parse(flagValue(cli.argsOf(), "--agents"))["bounded-reader"];

  assert.equal(collaborative.maxTurns, 24, "collaborative resolves the profile subagent budget");
  assert.deepEqual(collaborative.tools, legacy.tools, "a larger turn budget never widens the tool set");
  assert.deepEqual(collaborative.disallowedTools, legacy.disallowedTools);
  assert.equal(collaborative.permissionMode, "dontAsk");
});

test("worker operations receive write tools scoped to the linked worktree", async (t) => {
  const { cli, workspace, snapshot } = await spawnWorker(t);
  const args = cli.argsOf();
  const allowed = toolNames(args, "--allowedTools");
  const repo = JSON.parse(flagValue(args, "--mcp-config")).mcpServers.repo;

  assert.equal(cli.lastLaunch.cwd, workspace.linked, "write work must run inside the linked worktree");
  assert.ok(
    allowed.some((tool) => tool === "Write" || tool.startsWith("Write(")),
    "a worker operation needs the Write tool"
  );
  assert.ok(
    allowed.some((tool) => tool === "Edit" || tool.startsWith("Edit(")),
    "a worker operation needs the Edit tool"
  );
  for (const directory of collectFlagDirs(args)) {
    assert.ok(directory.startsWith(workspace.linked), `--add-dir must stay inside the worktree: ${directory}`);
  }
  assert.equal(snapshot.attestation.worktree, workspace.linked);
  assert.equal(snapshot.attestation.cwd, workspace.linked);
  assert.deepEqual(repo.args.slice(-4), [
    "--cwd", workspace.linked, "--tools", "search,test,lint,build,diff,typecheck"
  ]);
  for (const name of ["search", "test", "lint", "build", "diff", "typecheck"]) {
    assert.ok(allowed.includes(`mcp__repo__${name}`), `worker must receive typed repo.${name}`);
  }
});

test("no operation may be granted commit, merge, push, publish, or deploy tooling", async (t) => {
  const { cli } = await spawnWorker(t);
  const args = cli.argsOf();
  const allowed = toolNames(args, "--allowedTools");

  for (const tool of allowed) {
    assert.notEqual(tool, "Bash", "unscoped Bash would permit commits and pushes");
    assert.doesNotMatch(tool, /git\s+(commit|merge|push|tag)/i, `forbidden git grant: ${tool}`);
    assert.doesNotMatch(tool, /npm\s+publish|gh\s+pr|docker\s+push/i, `forbidden publication grant: ${tool}`);
  }
  assert.doesNotMatch(cli.argsText(), /--dangerously-skip-permissions/);
});

function collectFlagDirs(args) {
  const directories = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--add-dir") {
      for (let next = index + 1; next < args.length && !String(args[next]).startsWith("--"); next += 1) {
        directories.push(String(args[next]));
      }
    } else if (String(args[index]).startsWith("--add-dir=")) {
      directories.push(String(args[index]).slice("--add-dir=".length));
    }
  }
  return directories;
}
