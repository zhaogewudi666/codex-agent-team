import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

test("plugin manifest exposes the portable MCP and skill package", async () => {
  const manifest = await readJson(new URL("../../.codex-plugin/plugin.json", import.meta.url));
  assert.equal(manifest.name, "codex-agent-team");
  assert.equal(manifest.version, "0.4.0");
  assert.equal(manifest.author.name, "zhaogewudi666");
  assert.equal(manifest.repository, "https://github.com/zhaogewudi666/codex-agent-team");
  assert.equal(manifest.license, "MIT");
  assert.equal(manifest.mcpServers, "./.mcp.json");
  assert.ok(Array.isArray(manifest.interface.defaultPrompt));
  assert.ok(manifest.interface.defaultPrompt.length <= 3);
  const prompt = manifest.interface.defaultPrompt.join("\n");
  assert.match(prompt, /Team mode/i);
  assert.match(prompt, /dynamic route/i);
  assert.match(prompt, /check-only/i);
  assert.match(prompt, /Codex.{0,80}final verifier/is);
});

test("MCP registration uses only relative plugin-owned source", async () => {
  const config = await readJson(new URL("../../.mcp.json", import.meta.url));
  const server = config.mcpServers["codex-agent-team"];
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["./src/mcp/server.mjs"]);
  assert.equal(server.cwd, ".");
  assert.doesNotMatch(JSON.stringify(config), /\/Users\/|[A-Za-z]:\\\\Users\\\\/);
  await access(new URL("../../src/mcp/server.mjs", import.meta.url));
});

test("package scripts resolve to portable repository-owned entry points", async () => {
  const packageJson = await readJson(new URL("../../package.json", import.meta.url));
  assert.equal(packageJson.scripts.doctor, "node scripts/agent-team.mjs doctor");
  assert.equal(packageJson.scripts["validate:plugin"], "node scripts/validate-plugin.mjs");
  await access(new URL("../../scripts/agent-team.mjs", import.meta.url));
  await access(new URL("../../scripts/validate-plugin.mjs", import.meta.url));
});

test("repository is directly installable as a Git marketplace", async () => {
  const marketplace = await readJson(new URL("../../.agents/plugins/marketplace.json", import.meta.url));
  assert.equal(marketplace.name, "codex-agent-team");
  assert.deepEqual(marketplace.plugins, [{
    name: "codex-agent-team",
    source: {source: "local", path: "./"},
    policy: {installation: "AVAILABLE", authentication: "ON_USE"},
    category: "Developer Tools"
  }]);
});
