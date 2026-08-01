#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROTOCOL_VERSION = "2025-03-26";
const SERVER_NAME = "codex-agent-team";

const inputSchema = (properties, required = []) => ({
  type: "object",
  additionalProperties: false,
  properties,
  required
});
const taskProperties = {
  task: {type: "string", minLength: 1, maxLength: 20000},
  cwd: {type: "string", minLength: 1},
  model: {type: "string"},
  effort: {type: "string"},
  timeout_seconds: {type: "integer", minimum: 30, maximum: 1800}
};
const workerProperties = {
  ...taskProperties,
  worktree: {type: "string", minLength: 1},
  owned_paths: {type: "array", items: {type: "string"}, minItems: 1},
  acceptance_commands: {type: "array", items: {type: "string"}},
  confirm_write_scope: {const: true}
};
const sessionProperties = {session_id: {type: "string", minLength: 1}};

export const TOOL_DEFINITIONS = [
  {name: "agent_team_health", description: "Report the exact active build and provider health.", inputSchema: inputSchema({})},
  {name: "claude_spawn_readonly", description: "Start an isolated read-only Claude Code task.", inputSchema: inputSchema(taskProperties, ["task", "cwd"])},
  {name: "claude_spawn_worker", description: "Start Claude Code inside an explicitly confirmed linked worktree.", inputSchema: inputSchema(workerProperties, ["task", "cwd", "worktree", "owned_paths", "confirm_write_scope"])},
  {name: "claude_poll", description: "Poll a Claude Code session.", inputSchema: inputSchema({...sessionProperties, after_revision: {type: "integer"}, wait_seconds: {type: "number"}}, ["session_id"])},
  {name: "claude_send", description: "Continue a continuable Claude Code session.", inputSchema: inputSchema({...sessionProperties, message: {type: "string"}}, ["session_id", "message"])},
  {name: "claude_cancel", description: "Cancel a Claude Code session.", inputSchema: inputSchema(sessionProperties, ["session_id"])},
  {name: "claude_close", description: "Close a terminal Claude Code session.", inputSchema: inputSchema(sessionProperties, ["session_id"])},
  {name: "grok_spawn_readonly", description: "Start an isolated read-only Grok Build ACP task.", inputSchema: inputSchema(taskProperties, ["task", "cwd"])},
  {name: "grok_spawn_worker", description: "Start Grok Build ACP inside an explicitly confirmed linked worktree.", inputSchema: inputSchema(workerProperties, ["task", "cwd", "worktree", "owned_paths", "confirm_write_scope"])},
  {name: "grok_ask", description: "Ask Grok for an independent read-only answer.", inputSchema: inputSchema(taskProperties, ["task", "cwd"])},
  {name: "grok_review", description: "Ask Grok to review a bounded artifact or plan.", inputSchema: inputSchema(taskProperties, ["task", "cwd"])},
  {name: "grok_challenge", description: "Ask Grok to challenge a bounded claim.", inputSchema: inputSchema(taskProperties, ["task", "cwd"])},
  {name: "grok_search_x", description: "Use Grok native X search and verify public status timestamps.", inputSchema: inputSchema({...taskProperties, timezone: {type: "string"}, max_results: {type: "integer"}}, ["task", "cwd"])},
  {name: "grok_poll", description: "Poll a Grok Build ACP session.", inputSchema: inputSchema({...sessionProperties, after_revision: {type: "integer"}, wait_seconds: {type: "number"}}, ["session_id"])},
  {name: "grok_send", description: "Continue a continuable Grok Build ACP session.", inputSchema: inputSchema({...sessionProperties, message: {type: "string"}}, ["session_id", "message"])},
  {name: "grok_cancel", description: "Cancel a Grok Build ACP session.", inputSchema: inputSchema(sessionProperties, ["session_id"])},
  {name: "grok_close", description: "Close a terminal Grok Build ACP session.", inputSchema: inputSchema(sessionProperties, ["session_id"])}
];

const secretPattern = /(authorization|api[-_ ]?key|client[-_ ]?secret|access[-_ ]?token|refresh[-_ ]?token|password|cookie|token)(\s*["']?\s*[:=]\s*["']?)[^\s,"';}]+/gi;
const sanitizeText = (value) => String(value ?? "").replace(secretPattern, "$1$2[REDACTED]").slice(0, 8000);

function sanitizeError(error) {
  return {
    kind: sanitizeText(error?.kind || "provider"),
    message: sanitizeText(error?.message || error || "Unknown provider failure"),
    code: Number.isInteger(error?.code) ? error.code : null,
    method: error?.method ? sanitizeText(error.method) : null,
    parameter_keys: Array.isArray(error?.parameterKeys)
      ? error.parameterKeys.map(sanitizeText).slice(0, 40)
      : [],
    remediation: error?.remediation ? sanitizeText(error.remediation) : null
  };
}

const textResult = (value, isError = false) => ({
  content: [{type: "text", text: JSON.stringify(value, null, 2)}],
  ...(isError ? {isError: true} : {})
});

const route = (name) => {
  if (name === "agent_team_health") return {provider: null, method: "health", operation: "health"};
  const provider = name.startsWith("claude_") ? "claude" : name.startsWith("grok_") ? "grok" : null;
  if (!provider) return null;
  const suffix = name.slice(provider.length + 1);
  const routes = {
    spawn_readonly: ["spawn", "readonly"],
    spawn_worker: ["spawn", "worker"],
    ask: ["spawn", "ask"],
    review: ["spawn", "review"],
    challenge: ["spawn", "challenge"],
    search_x: ["spawn", "x-search"],
    poll: ["poll", null],
    send: ["send", null],
    cancel: ["cancel", null],
    close: ["close", null]
  };
  const entry = routes[suffix];
  return entry ? {provider, method: entry[0], operation: entry[1]} : null;
};

export function createMcpServer({claude, grok, buildInfo}) {
  if (!claude || !grok || !buildInfo) throw new Error("claude, grok, and buildInfo are required");
  const providers = {claude, grok};
  const handleTool = async (name, args = {}) => {
    const target = route(name);
    if (!target) throw Object.assign(new Error(`Unknown tool: ${name}`), {kind: "configuration"});
    if (target.method === "health") {
      const [claudeHealth, grokHealth] = await Promise.all([claude.health(), grok.health()]);
      return {build: buildInfo, providers: {claude: claudeHealth, grok: grokHealth}};
    }
    const provider = providers[target.provider];
    const request = target.operation ? {...args, operation: target.operation} : args;
    return provider[target.method](request);
  };

  return {
    async handle(request) {
      const id = Object.hasOwn(request || {}, "id") ? request.id : null;
      try {
        if (request?.method === "initialize") {
          return {jsonrpc: "2.0", id, result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {tools: {listChanged: false}},
            serverInfo: {name: SERVER_NAME, version: buildInfo.version, build: buildInfo}
          }};
        }
        if (request?.method === "ping") return {jsonrpc: "2.0", id, result: {}};
        if (request?.method === "tools/list") {
          return {jsonrpc: "2.0", id, result: {tools: TOOL_DEFINITIONS}};
        }
        if (request?.method === "tools/call") {
          try {
            const value = await handleTool(request.params?.name, request.params?.arguments || {});
            return {jsonrpc: "2.0", id, result: textResult(value)};
          } catch (error) {
            return {jsonrpc: "2.0", id, result: textResult({error: sanitizeError(error)}, true)};
          }
        }
        return {jsonrpc: "2.0", id, error: {code: -32601, message: "Method not found"}};
      } catch (error) {
        return {jsonrpc: "2.0", id, error: {code: -32603, message: sanitizeText(error?.message || error)}};
      }
    }
  };
}

async function loadBuildInfo(rootUrl) {
  const packageJson = JSON.parse(await readFile(new URL("../../package.json", rootUrl), "utf8"));
  const source = await readFile(new URL("./server.mjs", rootUrl));
  return {
    version: packageJson.version,
    commit: process.env.AGENT_TEAM_BUILD_COMMIT || "development",
    digest: createHash("sha256").update(source).digest("hex")
  };
}

export async function startDefaultServer() {
  const [{createClaudeProvider}, {createGrokProvider}] = await Promise.all([
    import("../providers/claude/index.mjs"),
    import("../providers/grok/index.mjs")
  ]);
  const buildInfo = await loadBuildInfo(import.meta.url);
  const server = createMcpServer({
    claude: createClaudeProvider({buildInfo}),
    grok: createGrokProvider({buildInfo}),
    buildInfo
  });
  const lines = createInterface({input: process.stdin});
  lines.on("line", async (line) => {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({jsonrpc: "2.0", id: null, error: {code: -32700, message: "Parse error"}})}\n`);
      return;
    }
    if (!Object.hasOwn(request, "id")) return;
    const response = await server.handle(request);
    process.stdout.write(`${JSON.stringify(response)}\n`);
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startDefaultServer().catch((error) => {
    process.stderr.write(`${sanitizeText(error?.message || error)}\n`);
    process.exitCode = 1;
  });
}
