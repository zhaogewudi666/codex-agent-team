import {spawn, spawnSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {stat, realpath} from "node:fs/promises";
import {isAbsolute, relative, resolve} from "node:path";
import {createInterface} from "node:readline";

const PROVIDER = "grok-build";
const PROTOCOL = "acp";
const READONLY_OPERATIONS = new Set(["readonly", "ask", "review", "challenge", "x-search"]);
const SECRET_PATTERN = /(authorization|api[-_ ]?key|client[-_ ]?secret|access[-_ ]?token|refresh[-_ ]?token|password|cookie|token)(\s*["']?\s*[:=]\s*["']?)[^\s,"';}]+/gi;
const PUBLIC_STATUSES = new Set(["starting", "running", "waiting_permission", "completed", "failed", "cancelled", "closed"]);

const clean = (value, limit = 8000) => String(value ?? "").replace(SECRET_PATTERN, "$1$2[REDACTED]").slice(0, limit);

export class GrokProviderError extends Error {
  constructor(message, {kind = "provider", code = null, method = null, parameterKeys = [], remediation = null} = {}) {
    super(clean(message));
    this.name = "GrokProviderError";
    this.kind = kind;
    this.code = Number.isInteger(code) ? code : null;
    this.method = method ? clean(method, 200) : null;
    this.parameterKeys = parameterKeys.map((key) => clean(key, 100)).slice(0, 40);
    this.remediation = remediation ? clean(remediation) : null;
  }
}

function typedError(error, defaults = {}) {
  if (error instanceof GrokProviderError) return error;
  const message = clean(error?.message || error || "Unknown Grok failure");
  return new GrokProviderError(message, {
    kind: error?.kind || defaults.kind || "provider",
    code: Number.isInteger(error?.code) ? error.code : defaults.code,
    method: error?.method || defaults.method,
    parameterKeys: error?.parameterKeys || defaults.parameterKeys || [],
    remediation: error?.remediation || defaults.remediation || "Verify the official Grok CLI, authentication, ACP protocol, and exact model."
  });
}

function assertText(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new GrokProviderError(`${name} is required.`, {kind: "configuration", parameterKeys: [name]});
  }
  return value.trim();
}

async function absoluteDirectory(path, name) {
  assertText(path, name);
  if (!isAbsolute(path)) {
    throw new GrokProviderError(`${name} must be absolute.`, {kind: "path_boundary", parameterKeys: [name]});
  }
  let metadata;
  try {
    metadata = await stat(path);
  } catch {
    throw new GrokProviderError(`${name} does not exist.`, {kind: "path_boundary", parameterKeys: [name]});
  }
  if (!metadata.isDirectory()) {
    throw new GrokProviderError(`${name} must be a directory.`, {kind: "path_boundary", parameterKeys: [name]});
  }
  return realpath(path);
}

function assertOwnedPaths(worktree, ownedPaths) {
  if (!Array.isArray(ownedPaths) || ownedPaths.length === 0) {
    throw new GrokProviderError("owned_paths must contain at least one path.", {kind: "path_boundary", parameterKeys: ["owned_paths"]});
  }
  for (const ownedPath of ownedPaths) {
    assertText(ownedPath, "owned_paths");
    const candidate = resolve(worktree, ownedPath);
    const boundary = relative(worktree, candidate);
    if (boundary.startsWith("..") || isAbsolute(boundary)) {
      throw new GrokProviderError("owned_paths must stay inside the linked worktree.", {kind: "path_boundary", parameterKeys: ["owned_paths"]});
    }
  }
}

async function defaultVerifyLinkedWorktree(path) {
  const completed = spawnSync("git", ["-C", path, "rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], {
    encoding: "utf8",
    timeout: 10_000
  });
  if (completed.status !== 0) return false;
  const [topLevel, gitDir, commonDir] = completed.stdout.trim().split("\n");
  return resolve(topLevel) === resolve(path) && resolve(gitDir) !== resolve(commonDir);
}

async function defaultCollectChangedPaths(worktree) {
  if (!worktree) return [];
  const completed = spawnSync("git", ["-C", worktree, "status", "--porcelain=v1", "--untracked-files=all"], {
    encoding: "utf8",
    timeout: 10_000
  });
  if (completed.status !== 0) return [];
  return completed.stdout.split("\n").filter(Boolean).map((line) => line.slice(3)).slice(0, 1000);
}

async function defaultProbeBinary(binary) {
  const completed = spawnSync(binary, ["--version"], {encoding: "utf8", timeout: 10_000});
  if (completed.status !== 0) {
    throw new GrokProviderError(completed.stderr || `Could not execute ${binary}.`, {
      kind: "configuration",
      remediation: "Install and authenticate the official Grok CLI."
    });
  }
  return {version: clean((completed.stdout || completed.stderr).trim(), 500)};
}

class AcpTransport {
  constructor() {
    this.pending = new Map();
    this.requestId = 0;
    this.updateHandler = () => {};
    this.closed = false;
  }

  async start({binary, args, cwd}) {
    this.child = spawn(binary, args, {cwd, stdio: ["pipe", "pipe", "pipe"]});
    this.stderr = "";
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => { this.stderr = clean(`${this.stderr}${chunk}`, 8000); });
    this.child.on("error", (error) => this.#failAll(error));
    this.child.on("exit", (code, signal) => {
      if (!this.closed) this.#failAll(new Error(`Grok process exited (${signal || code}).`));
    });
    const lines = createInterface({input: this.child.stdout});
    lines.on("line", (line) => this.#consumeLine(line));
  }

  onUpdate(handler) {
    this.updateHandler = typeof handler === "function" ? handler : () => {};
  }

  request(method, params, timeoutMs = 60_000) {
    if (this.closed || !this.child?.stdin?.writable) {
      return Promise.reject(new GrokProviderError("Grok ACP transport is unavailable.", {kind: "protocol", method}));
    }
    const id = ++this.requestId;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new GrokProviderError(`${method} timed out.`, {kind: "timeout", method}));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {resolve: resolvePromise, reject: rejectPromise, timer, method});
      this.#write({jsonrpc: "2.0", id, method, params});
    });
  }

  notify(method, params) {
    if (!this.closed && this.child?.stdin?.writable) this.#write({jsonrpc: "2.0", method, params});
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new GrokProviderError("Grok ACP transport closed.", {kind: "cancelled", method: pending.method}));
    }
    this.pending.clear();
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGTERM");
  }

  #write(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #consumeLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (Object.hasOwn(message, "id") && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(new GrokProviderError(message.error.message || "ACP request failed.", {
          kind: "protocol",
          code: message.error.code,
          method: pending.method,
          parameterKeys: Object.keys(message.error.data?.params || {})
        }));
      } else pending.resolve(message.result ?? {});
      return;
    }
    if (message.method === "session/update" || message.method === "x.ai/session/update") {
      this.updateHandler(message.params?.update || message.params || {});
      return;
    }
    if (Object.hasOwn(message, "id") && message.method) {
      const options = message.params?.options || [];
      const allowed = options.find((option) => ["allow_once", "allow", "approved"].includes(option.kind));
      if (message.method.includes("permission") && allowed) {
        this.updateHandler({sessionUpdate: "waiting_permission"});
        this.#write({jsonrpc: "2.0", id: message.id, result: {outcome: {outcome: "selected", optionId: allowed.optionId}}});
      } else {
        this.#write({jsonrpc: "2.0", id: message.id, error: {code: -32601, message: "Unsupported client method"}});
      }
    }
  }

  #failAll(error) {
    const enriched = typedError(error, {kind: "protocol"});
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(enriched);
    }
    this.pending.clear();
  }
}

function terminalStatus(status) {
  return ["completed", "failed", "cancelled", "closed"].includes(status);
}

function createSnapshot(session) {
  if (!PUBLIC_STATUSES.has(session.status)) throw new Error(`Invalid internal status: ${session.status}`);
  return {
    session_id: session.id,
    status: session.status,
    terminal: terminalStatus(session.status),
    continuable: false,
    attestation: {
      plugin_version: session.buildInfo.version,
      build_commit: session.buildInfo.commit,
      facade_digest: session.buildInfo.digest,
      provider: PROVIDER,
      provider_version: session.providerVersion,
      model: session.model,
      operation: session.operation,
      cwd: session.cwd,
      worktree: session.worktree,
      protocol: PROTOCOL,
      inherited_mcp_count: 0
    },
    response: session.response,
    changed_paths: [...session.changedPaths],
    verification_evidence: [...session.verificationEvidence],
    remaining_risks: [...session.remainingRisks],
    error: session.error
  };
}

export function createGrokProvider(options = {}) {
  const binary = options.binary || process.env.GROK_BINARY || "grok";
  const configuredModel = options.model || process.env.GROK_MODEL || "grok-4.5";
  const buildInfo = options.buildInfo || {version: "0.0.0", commit: "development", digest: "0".repeat(64)};
  const createTransport = options.createTransport || (() => new AcpTransport());
  const probeBinary = options.probeBinary || defaultProbeBinary;
  const verifyLinkedWorktree = options.verifyLinkedWorktree || defaultVerifyLinkedWorktree;
  const collectChangedPaths = options.collectChangedPaths || defaultCollectChangedPaths;
  const randomId = options.randomId || randomUUID;
  const sessions = new Map();
  let providerVersion = options.providerVersion || "unknown";

  function getSession(request) {
    const id = assertText(request?.session_id, "session_id");
    const session = sessions.get(id);
    if (!session) throw new GrokProviderError(`Unknown Grok session: ${id}`, {kind: "configuration", parameterKeys: ["session_id"]});
    return session;
  }

  async function validateSpawn(request) {
    const operation = assertText(request?.operation, "operation");
    if (operation !== "worker" && !READONLY_OPERATIONS.has(operation)) {
      throw new GrokProviderError(`Unsupported Grok operation: ${operation}`, {kind: "capability", parameterKeys: ["operation"]});
    }
    const requestedProvider = request.provider || request.environment?.provider;
    if (requestedProvider && requestedProvider !== PROVIDER) {
      throw new GrokProviderError("Provider identity does not match Grok.", {kind: "configuration", parameterKeys: ["provider"]});
    }
    const requestedModel = request.model || request.environment?.model || configuredModel;
    if (requestedModel !== configuredModel) {
      throw new GrokProviderError("Requested model does not match the configured Grok model; fallback is disabled.", {
        kind: "configuration",
        parameterKeys: ["model"],
        remediation: `Request the exact configured model ${configuredModel}.`
      });
    }
    const task = assertText(request.task || request.objective, "task");
    const requestedCwd = await absoluteDirectory(request.cwd || request.repository?.cwd, "cwd");
    let processCwd = requestedCwd;
    let worktree = null;
    if (operation === "worker") {
      if (request.confirm_write_scope !== true && request.confirmWriteScope !== true) {
        throw new GrokProviderError("confirm_write_scope must be true after explicit user authorization.", {
          kind: "permission",
          parameterKeys: ["confirm_write_scope"]
        });
      }
      worktree = await absoluteDirectory(request.worktree || request.repository?.worktree, "worktree");
      const linked = await verifyLinkedWorktree(worktree);
      if (!linked) throw new GrokProviderError("worktree must be a linked Git worktree, not the primary checkout.", {kind: "path_boundary", parameterKeys: ["worktree"]});
      const ownedPaths = request.owned_paths || request.ownership?.owned_paths;
      assertOwnedPaths(worktree, ownedPaths);
      processCwd = worktree;
    }
    return {operation, model: requestedModel, task, cwd: requestedCwd, processCwd, worktree};
  }

  const provider = {
    async health() {
      try {
        const observed = await probeBinary(binary);
        providerVersion = clean(observed?.version || providerVersion, 500);
        return {healthy: true, provider: PROVIDER, provider_version: providerVersion, model: configuredModel, protocol: PROTOCOL, inherited_mcp_count: 0};
      } catch (error) {
        return {
          healthy: false,
          provider: PROVIDER,
          provider_version: providerVersion,
          model: configuredModel,
          protocol: PROTOCOL,
          inherited_mcp_count: 0,
          error: typedError(error, {kind: "configuration"}).message
        };
      }
    },

    async spawn(request) {
      const validated = await validateSpawn(request || {});
      try {
        const observed = await probeBinary(binary);
        providerVersion = clean(observed?.version || providerVersion, 500);
      } catch (error) {
        throw typedError(error, {kind: "configuration", remediation: "Install and authenticate the exact official Grok CLI build."});
      }
      const id = randomId();
      const transport = createTransport();
      const session = {
        id,
        ...validated,
        buildInfo,
        providerVersion,
        transport,
        nativeSessionId: null,
        status: "starting",
        response: "",
        changedPaths: [],
        verificationEvidence: [],
        remainingRisks: [],
        error: null
      };
      sessions.set(id, session);
      transport.onUpdate((update) => {
        if (update?.sessionUpdate === "agent_message_chunk") session.response = clean(`${session.response}${update.content?.text || ""}`, 200_000);
        if (update?.sessionUpdate === "waiting_permission" && !terminalStatus(session.status)) session.status = "waiting_permission";
      });
      try {
        const sandbox = validated.operation === "worker" ? "workspace" : "read-only";
        await transport.start({
          binary,
          args: ["--no-auto-update", "--sandbox", sandbox, "agent", "--model", validated.model, "--always-approve", "--no-leader", "stdio"],
          cwd: validated.processCwd
        });
        const initialized = await transport.request("initialize", {protocolVersion: 1, clientCapabilities: {}} , 30_000);
        const cachedToken = initialized?.authMethods?.find((method) => method.id === "cached_token");
        if (cachedToken) await transport.request("authenticate", {methodId: "cached_token"}, 30_000);
        const nativeSession = await transport.request("session/new", {
          cwd: validated.processCwd,
          mcpServers: [],
          _meta: {rules: validated.operation === "worker"
            ? "Work only in the confirmed linked worktree and owned paths. Do not commit, merge, push, publish, deploy, or spawn another agent."
            : "Read only. Do not modify files, publish, deploy, or spawn another agent."}
        }, 30_000);
        if (!nativeSession?.sessionId) throw new GrokProviderError("Grok ACP did not return a sessionId.", {kind: "protocol", method: "session/new"});
        session.nativeSessionId = nativeSession.sessionId;
        session.providerVersion = transport.providerVersion || providerVersion;
        session.status = "running";
        const timeoutMs = Math.min(Math.max(Number(request.timeout_seconds || 600), 30), 1800) * 1000;
        const turn = transport.request("session/prompt", {
          sessionId: session.nativeSessionId,
          prompt: [{type: "text", text: validated.task}]
        }, timeoutMs);
        session.turn = turn.then(async (result) => {
          if (terminalStatus(session.status)) return;
          session.status = "completed";
          session.changedPaths = await collectChangedPaths(session.worktree);
          session.verificationEvidence.push({method: "session/prompt", stop_reason: clean(result?.stopReason || "completed", 200)});
        }).catch(async (error) => {
          if (session.status === "cancelled" || session.status === "closed") return;
          session.status = "failed";
          session.error = typedError(error, {kind: "protocol", method: error?.method || "session/prompt"});
          session.changedPaths = await collectChangedPaths(session.worktree);
        });
        session.turn.catch(() => {});
        return createSnapshot(session);
      } catch (error) {
        sessions.delete(id);
        await transport.close().catch(() => {});
        throw typedError(error, {kind: "protocol", method: error?.method || "initialize"});
      }
    },

    async poll(request) {
      return createSnapshot(getSession(request));
    },

    async send(request) {
      const session = getSession(request);
      if (!session.continuable) {
        throw new GrokProviderError("This initial-release session is not continuable.", {kind: "capability", parameterKeys: ["session_id"]});
      }
      return createSnapshot(session);
    },

    async cancel(request) {
      const session = getSession(request);
      if (terminalStatus(session.status)) return createSnapshot(session);
      if (session.nativeSessionId) transportNotification(session.transport, "session/cancel", {sessionId: session.nativeSessionId});
      session.status = "cancelled";
      session.error = null;
      return createSnapshot(session);
    },

    async close(request = null) {
      if (!request) {
        for (const session of sessions.values()) {
          if (!terminalStatus(session.status)) {
            transportNotification(session.transport, "session/cancel", {sessionId: session.nativeSessionId});
            session.status = "cancelled";
          }
          await session.transport.close();
        }
        sessions.clear();
        return {closed: true};
      }
      const session = getSession(request);
      if (!terminalStatus(session.status)) {
        throw new GrokProviderError("Only terminal sessions can be closed.", {kind: "capability", parameterKeys: ["session_id"]});
      }
      await session.transport.close();
      session.status = "closed";
      const snapshot = createSnapshot(session);
      sessions.delete(session.id);
      return snapshot;
    },

    async list() {
      return {sessions: [...sessions.values()].map(createSnapshot)};
    }
  };

  return provider;
}

function transportNotification(transport, method, params) {
  try {
    transport.notify(method, params);
  } catch {
    // Cancellation is idempotent; polling exposes the terminal state.
  }
}
