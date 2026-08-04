// Deterministic in-process double for the official Claude Code CLI.
//
// The Claude provider adapter must accept an injected process launcher so that
// contract tests never touch a real binary, network, or credential:
//
//   createClaudeProvider({ launchProcess })
//   launchProcess({ command, args, cwd, env, stdio }) -> child-process-like object
//
// The returned child mimics the shape of node:child_process ChildProcess:
// stdout / stderr readable streams, a writable stdin, kill(signal), and
// "exit" / "close" / "error" events.

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

export const flush = async (ticks = 4) => {
  for (let index = 0; index < ticks; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

export class FakeChildProcess extends EventEmitter {
  constructor(launch, pid) {
    super();
    this.launch = launch;
    this.pid = pid;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdin = new PassThrough();
    this.stdinChunks = [];
    this.stdin.on("data", (chunk) => {
      this.stdinChunks.push(chunk.toString("utf8"));
    });
    this.killed = false;
    this.signals = [];
    this.exitCode = null;
    this.exited = false;
  }

  get stdinText() {
    return this.stdinChunks.join("");
  }

  get stdinLines() {
    return this.stdinText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  }

  async emitEvent(event) {
    this.stdout.write(`${JSON.stringify(event)}\n`);
    await flush();
    return this;
  }

  async emitRawLine(line) {
    this.stdout.write(`${line}\n`);
    await flush();
    return this;
  }

  async emitStderr(text) {
    this.stderr.write(text);
    await flush();
    return this;
  }

  async emitError(error) {
    this.emit("error", error);
    await flush();
    return this;
  }

  async exit(code = 0, signal = null) {
    if (this.exited) {
      await flush();
      return this;
    }
    this.exited = true;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    await flush(1);
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
    await flush();
    return this;
  }

  kill(signal = "SIGTERM") {
    this.killed = true;
    this.signals.push(signal);
    setImmediate(() => {
      void this.exit(null, signal);
    });
    return true;
  }
}

export class FakeClaudeCli {
  constructor() {
    this.launches = [];
    this.children = [];
    this.handlers = [];
    this.nextPid = 4200;
    this.defaultVersion = "1.2.3";
  }

  /** Queue a scripted behaviour applied to the next launched child. */
  onLaunch(handler) {
    this.handlers.push(handler);
    return this;
  }

  /** Script a `claude --version` style probe. */
  scriptVersion(version = "1.2.3") {
    return this.onLaunch(async (child) => {
      child.stdout.write(`${version} (Claude Code)\n`);
      await child.exit(0);
    });
  }

  /** Script a missing binary (ENOENT) launch failure. */
  scriptMissingBinary() {
    return this.onLaunch(async (child) => {
      const error = new Error("spawn claude ENOENT");
      error.code = "ENOENT";
      error.syscall = "spawn claude";
      await child.emitError(error);
    });
  }

  get launchProcess() {
    return async (launch) => {
      this.launches.push(launch);
      this.nextPid += 1;
      const child = new FakeChildProcess(launch, this.nextPid);
      this.children.push(child);
      const handler = this.handlers.shift();
      const selectedHandler = handler || (
        launch.args.some((arg) => String(arg) === "--version")
          ? async (versionChild) => {
              versionChild.stdout.write(`${this.defaultVersion} (Claude Code)\n`);
              await versionChild.exit(0);
            }
          : null
      );
      if (selectedHandler) {
        setImmediate(() => {
          Promise.resolve(selectedHandler(child, launch)).catch((error) => {
            child.emit("error", error);
          });
        });
      }
      return child;
    };
  }

  get lastLaunch() {
    return this.launches.at(-1);
  }

  get lastChild() {
    return this.children.at(-1);
  }

  argsOf(index = -1) {
    const launch = this.launches.at(index);
    return launch ? launch.args.map((value) => String(value)) : [];
  }

  argsText(index = -1) {
    return this.argsOf(index).join(" ");
  }
}

export function collectFlagValues(args, flag) {
  const values = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (arg === flag) {
      for (let next = index + 1; next < args.length; next += 1) {
        const candidate = String(args[next]);
        if (candidate.startsWith("--")) {
          break;
        }
        values.push(candidate);
      }
    } else if (arg.startsWith(`${flag}=`)) {
      values.push(arg.slice(flag.length + 1));
    }
  }
  return values;
}

export const flagValue = (args, flag) => collectFlagValues(args, flag)[0] ?? null;

export const hasFlag = (args, flag) =>
  args.some((arg) => String(arg) === flag || String(arg).startsWith(`${flag}=`));

export const toolNames = (args, flag) =>
  collectFlagValues(args, flag)
    .flatMap((value) => String(value).split(","))
    .map((value) => value.trim())
    .filter(Boolean);

/** Official Claude Code stream-json events used by the lifecycle tests. */
export const streamEvents = {
  init: ({ sessionId = "claude-session-1", model, cwd, permissionMode = "plan", tools = [], mcpServers = [{name: "repo", status: "connected"}], agents = ["bounded-reader"] }) => ({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    cwd,
    model,
    permissionMode,
    tools,
    mcp_servers: mcpServers,
    agents
  }),
  assistant: ({ sessionId = "claude-session-1", text = "working" } = {}) => ({
    type: "assistant",
    session_id: sessionId,
    message: { role: "assistant", content: [{ type: "text", text }] }
  }),
  permissionRequest: ({ requestId = "req-1", toolName = "Read", input = {} } = {}) => ({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "can_use_tool", tool_name: toolName, input }
  }),
  resultSuccess: ({ sessionId = "claude-session-1", result = "done" } = {}) => ({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    result
  }),
  resultError: ({ sessionId = "claude-session-1", subtype = "error_during_execution", message = "cli failure" } = {}) => ({
    type: "result",
    subtype,
    is_error: true,
    session_id: sessionId,
    result: message
  })
};
