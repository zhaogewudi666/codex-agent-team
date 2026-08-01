#!/usr/bin/env node

import {readFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {dirname, join} from "node:path";
import process from "node:process";
import {fileURLToPath} from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function printHelp() {
  process.stdout.write(`Codex Agent Team\n\nUsage:\n  agent-team doctor [--native] [--json]\n  agent-team validate-plugin [--json]\n\nCommands:\n  doctor           Verify build identity, provider health, and empty MCP inheritance.\n  validate-plugin  Verify the plugin package and portable configuration.\n`);
}

async function buildIdentity() {
  const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const source = await readFile(join(root, "src", "mcp", "server.mjs"));
  return {
    version: packageJson.version,
    commit: process.env.CODEX_AGENT_TEAM_COMMIT || "source",
    digest: createHash("sha256").update(source).digest("hex")
  };
}

async function doctor(args) {
  const [{createDoctor}, {createClaudeProvider}, {createGrokProvider}] = await Promise.all([
    import("../src/doctor/index.mjs"),
    import("../src/providers/claude/index.mjs"),
    import("../src/providers/grok/index.mjs")
  ]);
  const expectedBuild = await buildIdentity();
  const providers = {
    claude: createClaudeProvider(),
    grok: createGrokProvider()
  };
  const instance = createDoctor({
    root,
    expectedBuild,
    activeBuild: async () => expectedBuild,
    providers
  });
  const report = await instance.run({native: args.includes("--native")});
  if (args.includes("--json")) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const item of report.checks) process.stdout.write(`${item.ok ? "PASS" : "FAIL"} ${item.id}: ${item.detail}\n`);
  }
  for (const provider of Object.values(providers)) await provider.close?.();
  if (!report.healthy) process.exitCode = 1;
}

async function validate(args) {
  const {validatePlugin} = await import("./validate-plugin.mjs");
  const report = await validatePlugin(root);
  if (args.includes("--json")) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const item of report.checks) process.stdout.write(`${item.ok ? "PASS" : "FAIL"} ${item.id}: ${item.detail}\n`);
  }
  if (!report.valid) process.exitCode = 1;
}

const [command, ...args] = process.argv.slice(2);
if (!command || command === "--help" || command === "-h") printHelp();
else if (command === "doctor") await doctor(args);
else if (command === "validate-plugin") await validate(args);
else {
  process.stderr.write(`Unknown command: ${command}\n`);
  printHelp();
  process.exitCode = 2;
}
