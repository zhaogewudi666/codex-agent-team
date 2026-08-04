#!/usr/bin/env node

import {createInterface} from "node:readline";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";

import {defaultRepoCommandRunner} from "./index.mjs";

const PROTOCOL_VERSION = "2025-03-26";
const inputSchema = (properties = {}) => ({type: "object", additionalProperties: false, properties});
const strings = {type: "array", maxItems: 64, items: {type: "string", maxLength: 512}};

export const BOUND_REPO_TOOL_DEFINITIONS = Object.freeze([
  {name: "search", description: "Search this packet-bound repository with ripgrep.", inputSchema: inputSchema({query: {type: "string", minLength: 1, maxLength: 4096}, globs: {...strings, maxItems: 32}, max_results: {type: "integer", minimum: 1, maximum: 2000}})},
  {name: "test", description: "Run this repository's declared test script.", inputSchema: inputSchema({args: strings})},
  {name: "lint", description: "Run this repository's declared lint script.", inputSchema: inputSchema({args: strings})},
  {name: "build", description: "Run this repository's declared build script.", inputSchema: inputSchema({args: strings})},
  {name: "diff", description: "Read a Git diff from this packet-bound repository.", inputSchema: inputSchema({base_ref: {type: "string", minLength: 1, maxLength: 256}, paths: strings})},
  {name: "typecheck", description: "Run this repository's declared typecheck script.", inputSchema: inputSchema({args: strings})}
]);
const BOUND_REPO_TOOL_NAMES = new Set(BOUND_REPO_TOOL_DEFINITIONS.map(({name}) => name));

const textResult = (value, isError = false) => ({
  content: [{type: "text", text: JSON.stringify(value, null, 2)}],
  ...(isError ? {isError: true} : {})
});

const safeError = (error) => ({
  error: {
    class: String(error?.kind || "configuration").slice(0, 64),
    code: String(error?.code || "repo_tool_failed").slice(0, 64),
    message: String(error?.message || "Repository tool failed.").slice(0, 1000),
    parameter_keys: Array.isArray(error?.parameterKeys) ? error.parameterKeys.map(String).slice(0, 20) : []
  }
});

export function createBoundRepoMcpServer({cwd, allowedTools = [...BOUND_REPO_TOOL_NAMES], runner = defaultRepoCommandRunner}) {
  if (typeof cwd !== "string" || !cwd) throw new Error("A fixed repository cwd is required.");
  if (!Array.isArray(allowedTools) || allowedTools.length === 0 || allowedTools.some((name) => !BOUND_REPO_TOOL_NAMES.has(name))) {
    throw new Error("A non-empty allowlist of known repository tools is required.");
  }
  const allowedNames = new Set(allowedTools);
  const definitions = BOUND_REPO_TOOL_DEFINITIONS.filter(({name}) => allowedNames.has(name));
  return {
    async handle(request) {
      const id = Object.hasOwn(request || {}, "id") ? request.id : null;
      if (request?.method === "initialize") {
        return {jsonrpc: "2.0", id, result: {protocolVersion: PROTOCOL_VERSION, capabilities: {tools: {listChanged: false}}, serverInfo: {name: "codex-agent-team-repo", version: "1"}}};
      }
      if (request?.method === "ping") return {jsonrpc: "2.0", id, result: {}};
      if (request?.method === "tools/list") return {jsonrpc: "2.0", id, result: {tools: definitions}};
      if (request?.method === "tools/call") {
        const name = request.params?.name;
        if (!allowedNames.has(name)) {
          return {jsonrpc: "2.0", id, result: textResult(safeError(Object.assign(new Error(`Unknown repository tool: ${name}`), {code: "tool_unknown"})), true)};
        }
        try {
          const value = await runner.run({operation: `repo.${name}`, cwd, ...(request.params?.arguments || {})});
          return {jsonrpc: "2.0", id, result: textResult(value)};
        } catch (error) {
          return {jsonrpc: "2.0", id, result: textResult(safeError(error), true)};
        }
      }
      return {jsonrpc: "2.0", id, error: {code: -32601, message: "Method not found"}};
    }
  };
}

export function serveBoundRepoStdio({server, input = process.stdin, output = process.stdout}) {
  const lines = createInterface({input});
  const pending = new Set();
  for (const event of ["SIGINT", "SIGTERM"]) process.once(event, () => lines.close());
  lines.on("line", (line) => {
    const task = (async () => {
      let request;
      try {
        request = JSON.parse(line);
      } catch {
        output.write(`${JSON.stringify({jsonrpc: "2.0", id: null, error: {code: -32700, message: "Parse error"}})}\n`);
        return;
      }
      if (!Object.hasOwn(request, "id")) return;
      output.write(`${JSON.stringify(await server.handle(request))}\n`);
    })();
    pending.add(task);
    void task.finally(() => pending.delete(task));
  });
  return new Promise((resolvePromise) => lines.once("close", () => Promise.allSettled([...pending]).then(resolvePromise)));
}

export function scrubRepoMcpEnvironment(environment = process.env) {
  const retained = new Set([
    "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM",
    "TMPDIR", "TMP", "TEMP", "SystemRoot", "SYSTEMROOT", "COMSPEC", "PATHEXT", "USERPROFILE",
    "APPDATA", "LOCALAPPDATA", "ProgramData", "WINDIR", "CI", "NO_COLOR", "FORCE_COLOR",
    "CODEX_AGENT_SECRET_BRIDGE"
  ]);
  for (const name of Object.keys(environment)) {
    if (!retained.has(name)) delete environment[name];
  }
  return environment;
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const index = process.argv.indexOf("--cwd");
  const cwd = index >= 0 ? process.argv[index + 1] : null;
  const toolsIndex = process.argv.indexOf("--tools");
  const allowedTools = toolsIndex >= 0 ? process.argv[toolsIndex + 1]?.split(",") : null;
  if (!cwd || !allowedTools) {
    process.stderr.write("Usage: node mcp-server.mjs --cwd /absolute/repository/root --tools search,diff\n");
    process.exitCode = 2;
  } else {
    scrubRepoMcpEnvironment();
    try {
      await serveBoundRepoStdio({server: createBoundRepoMcpServer({cwd, allowedTools})});
    } catch {
      process.stderr.write("Invalid repository MCP configuration.\n");
      process.exitCode = 2;
    }
  }
}
