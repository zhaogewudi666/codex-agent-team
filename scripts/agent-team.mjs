#!/usr/bin/env node

import {dirname} from "node:path";
import process from "node:process";
import {fileURLToPath, pathToFileURL} from "node:url";
import {loadBuildInfo} from "../src/shared/build-info.mjs";
import {
  createProductionUpdateComposition,
  createProductionUpdatesRuntime
} from "../src/updates/cli-runtime.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function printHelp(stdout) {
  stdout.write(`Codex Agent Team

Usage:
  agent-team doctor [--native] [--json]
  agent-team validate-plugin [--json]
  agent-team updates status [--json]
  agent-team updates check [--json]
  agent-team updates plan [--json]

Commands:
  doctor           Verify build identity, provider health, zero host-MCP inheritance, and the injected repo MCP.
  validate-plugin  Verify the plugin package and portable configuration.
  updates status   Read the last sanitized provider update status without probing.
  updates check    Run the explicitly configured check-only provider probes.
  updates plan     Derive an activation-disabled plan from stored status.
`);
}

async function doctor(args, stdout) {
  const [{createDoctor}, {createClaudeProvider}, {createGrokProvider}] = await Promise.all([
    import("../src/doctor/index.mjs"),
    import("../src/providers/claude/index.mjs"),
    import("../src/providers/grok/index.mjs")
  ]);
  const expectedBuild = await loadBuildInfo(new URL("../src/mcp/server.mjs", import.meta.url));
  const providerUpdates = createProductionUpdateComposition();
  const rawClaude = createClaudeProvider({
    buildInfo: expectedBuild,
    cliPath: providerUpdates.executablePath("claude-code") ?? undefined
  });
  const rawGrok = createGrokProvider({
    buildInfo: expectedBuild,
    binary: providerUpdates.executablePath("grok-build") ?? process.env.CODEX_AGENT_TEAM_GROK_BIN ?? undefined
  });
  const providers = {
    claude: providerUpdates.wrapProvider("claude-code", rawClaude),
    grok: providerUpdates.wrapProvider("grok-build", rawGrok)
  };
  const instance = createDoctor({
    root,
    expectedBuild,
    providers,
    updates: providerUpdates.updates,
    updateProviders: providerUpdates.configuredProviders
  });
  const report = await instance.run({native: args.includes("--native")});
  if (args.includes("--json")) stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const item of report.checks) stdout.write(`${item.ok ? "PASS" : "FAIL"} ${item.id}: ${item.detail}\n`);
  }
  for (const provider of Object.values(providers)) await provider.close?.();
  return report.healthy ? 0 : 1;
}

async function validate(args, stdout) {
  const {validatePlugin} = await import("./validate-plugin.mjs");
  const report = await validatePlugin(root);
  if (args.includes("--json")) stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const item of report.checks) stdout.write(`${item.ok ? "PASS" : "FAIL"} ${item.id}: ${item.detail}\n`);
  }
  return report.valid ? 0 : 1;
}

function validFlags(args) {
  return args.every((arg) => arg === "--json");
}

function writeUpdateText(stdout, subcommand, report) {
  if (subcommand === "plan") {
    stdout.write(`activation: ${report.activation}\n`);
    for (const [provider, item] of Object.entries(report.providers)) {
      stdout.write(`${provider}: ${item.action} (${item.reason ?? "unknown"})\n`);
    }
    return;
  }
  for (const [provider, state] of Object.entries(report)) {
    stdout.write(`${provider}: ${state?.status ?? "unconfigured"}`);
    if (state?.failure_class) stdout.write(` (${state.failure_class})`);
    stdout.write("\n");
  }
}

async function updates(args, {stdout, stderr, updatesRuntimeFactory}) {
  const [subcommand, ...flags] = args;
  if (!new Set(["status", "check", "plan"]).has(subcommand) || !validFlags(flags)) {
    stderr.write("Usage: agent-team updates status|check|plan [--json]\n");
    return 2;
  }
  const runtime = await updatesRuntimeFactory();
  if (!runtime || typeof runtime[subcommand] !== "function") {
    stderr.write("The check-only provider update runtime is unavailable.\n");
    return 1;
  }
  const report = await runtime[subcommand]();
  if (flags.includes("--json")) {
    const body = subcommand === "plan"
      ? {command: `updates ${subcommand}`, ...report}
      : {command: `updates ${subcommand}`, providers: report};
    stdout.write(`${JSON.stringify(body, null, 2)}\n`);
  } else {
    writeUpdateText(stdout, subcommand, report);
  }
  if (subcommand !== "check") return 0;
  return Object.values(report).some((state) =>
    state?.status === "check_failed" || state?.status === "adapter_update_required") ? 1 : 0;
}

export async function runAgentTeamCli({
  argv = process.argv.slice(2),
  stdout = process.stdout,
  stderr = process.stderr,
  updatesRuntimeFactory = createProductionUpdatesRuntime
} = {}) {
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "-h") {
    printHelp(stdout);
    return 0;
  }
  if (command === "doctor") return doctor(args, stdout);
  if (command === "validate-plugin") return validate(args, stdout);
  if (command === "updates") return updates(args, {stdout, stderr, updatesRuntimeFactory});
  stderr.write(`Unknown command: ${command}\n`);
  printHelp(stdout);
  return 2;
}

if (typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runAgentTeamCli();
}
