// Frozen contract: health() must report the official CLI identity without
// falling back to another provider, model, or binary.

import assert from "node:assert/strict";
import test from "node:test";

import { FakeClaudeCli, flagValue, hasFlag } from "./helpers/fake-claude-cli.mjs";
import { assertSanitizedErrorPayload, createProviderUnderTest } from "./helpers/provider.mjs";

test("health probes the official Claude Code CLI and reports zero inherited MCP servers", async () => {
  const cli = new FakeClaudeCli();
  cli.scriptVersion("1.2.3");
  const provider = await createProviderUnderTest({ cli });

  const health = await provider.health();

  assert.equal(cli.launches.length, 1, "health must probe the CLI exactly once");
  assert.equal(cli.lastLaunch.command, "claude", "the official Claude Code CLI binary is required");
  assert.ok(hasFlag(cli.argsOf(), "--version"), "health must ask the CLI for its version");
  assert.equal(cli.lastLaunch.shell ?? false, false, "the CLI must never be launched through a shell");

  assert.equal(health.provider, "claude-code");
  assert.equal(health.available, true);
  assert.equal(health.provider_version, "1.2.3");
  assert.equal(health.protocol, "stream-json");
  assert.equal(health.inherited_mcp_count, 0);
  assert.equal(health.error ?? null, null);
});

test("health honours an explicit CLI path without inventing a fallback binary", async () => {
  const cli = new FakeClaudeCli();
  cli.scriptVersion("2.0.0");
  const provider = await createProviderUnderTest({ cli, cliPath: "/opt/claude-code/bin/claude" });

  await provider.health();

  assert.equal(cli.lastLaunch.command, "/opt/claude-code/bin/claude");
  assert.doesNotMatch(
    `${cli.lastLaunch.command} ${cli.argsText()}`,
    /npx|opencode|opencodex|openrouter|grok/i,
    "no alternative runner or provider may be substituted"
  );
});

test("health reports a missing CLI as unavailable with a sanitized configuration error", async () => {
  const cli = new FakeClaudeCli();
  cli.scriptMissingBinary();
  const provider = await createProviderUnderTest({ cli });

  const health = await provider.health();

  assert.equal(health.available, false, "health must stay diagnostic instead of throwing");
  assert.equal(health.provider_version ?? null, null);
  assert.equal(health.inherited_mcp_count, 0);
  assertSanitizedErrorPayload(health.error, { method: "health", errorClass: "configuration" });
});

test("health never negotiates MCP servers", async () => {
  const cli = new FakeClaudeCli();
  cli.scriptVersion("1.2.3");
  const provider = await createProviderUnderTest({ cli });

  await provider.health();

  const mcpConfig = flagValue(cli.argsOf(), "--mcp-config");
  if (mcpConfig !== null) {
    assert.deepEqual(JSON.parse(mcpConfig), { mcpServers: {} });
  }
  assert.doesNotMatch(cli.argsText(), /--dangerously-skip-permissions/);
});
