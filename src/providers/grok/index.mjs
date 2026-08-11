import {execFile, spawn} from "node:child_process";
import {createHash, randomUUID} from "node:crypto";
import {stat, realpath} from "node:fs/promises";
import {basename, dirname, isAbsolute, relative, resolve} from "node:path";
import {performance} from "node:perf_hooks";
import {createInterface} from "node:readline";
import {promisify} from "node:util";
import {computePacketDigest, DISPATCH_PROFILES, renderContextCapsule, resolvePacketRuntimeLimits, resolveTerminalIntake, resolveTurnPolicy, validateTaskPacket} from "../../contract/index.mjs";
import {createHandoff} from "../../contract/handoff.mjs";
import {boundWorkerResult} from "../../contract/result.mjs";
import {buildNativeContinuationCanaryPacket, captureDirectoryDigest, createNativeCanaryFixture, runNativeWriterCanary, verifyNativeWriterProof} from "../../shared/native-canary.mjs";
import {createSessionCore, pollPayloadBytes} from "../../shared/session-core.mjs";
import {createWorktreeObserver} from "../../shared/worktree-observer.mjs";
import {inspectRouteEvidence} from "../../routing/index.mjs";
import {acpRepoMcpServers, WORKER_REPO_MCP_NAME} from "../../repo-commands/provider-config.mjs";

const PROVIDER = "grok-build";
const PROTOCOL = "acp";
const READONLY_OPERATIONS = new Set(["readonly", "ask", "review", "challenge", "x-search"]);
const ROUTE_CAPABILITIES = Object.freeze({
  operations: Object.freeze(["readonly", "worker", "ask", "review", "challenge", "x-search"]),
  model_policy: "packet-exact",
  version_policy: "detected-no-exact-pin",
  repo_tools: Object.freeze(["search", "test", "lint", "build", "diff", "typecheck"])
});
const ONE_SHOT_CONTINUATIONS = Object.freeze(["poll", "restart-with-handoff"]);
const PROVEN_CONTINUATIONS = Object.freeze([...ONE_SHOT_CONTINUATIONS, "send"]);
const NATIVE_CANARY_MARKER = "CODEX_AGENT_TEAM_GROK_OK";
const NATIVE_CONTINUATION_MARKER = "CODEX_AGENT_TEAM_GROK_CONTINUATION_OK";
const NATIVE_CANARY_PERMIT = Symbol("grok-native-continuation-canary");

const routeCapabilities = (continuationProven = false) => Object.freeze({
  ...ROUTE_CAPABILITIES,
  continuations: continuationProven ? PROVEN_CONTINUATIONS : ONE_SHOT_CONTINUATIONS
});
const SECRET_KEYS = "authorization|api[-_ ]?key|client[-_ ]?secret|access[-_ ]?token|refresh[-_ ]?token|password|cookie|token";
const SECRET_PATTERN = new RegExp(`(${SECRET_KEYS})(\\s*["']?\\s*[:=]\\s*["']?)[^\\s,"';}]+`, "gi");
const PUBLIC_STATUSES = new Set(["starting", "running", "waiting_permission", "completed", "failed", "cancelled", "closed"]);
const TERMINAL_PROVIDER_STATUSES = new Set(["completed", "failed", "cancelled", "closed"]);
const GROK_ENV_ALLOWLIST = Object.freeze([
  "PATH", "HOME", "SHELL", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM",
  "TMPDIR", "TMP", "TEMP", "SystemRoot", "SYSTEMROOT", "COMSPEC", "PATHEXT", "USERPROFILE",
  "APPDATA", "LOCALAPPDATA", "ProgramData", "WINDIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "no_proxy"
]);
const FORBIDDEN_COMMAND = /(?:^|\s)(?:git\s+(?:commit|merge|push|tag)|npm\s+publish|gh\s+(?:pr|release)|docker\s+push)(?:\s|$)/i;
const SAFE_STRING_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const OUTPUT_BATCH_BYTES = 4 * 1024;
const OUTPUT_BATCH_WAIT_MS = 25;
const OUTPUT_REDACTION_CARRY_BYTES = 256;
const OUTPUT_SECRET_PREFIX_PATTERN = new RegExp(`(${SECRET_KEYS})(\\s*["']?\\s*[:=]\\s*["']?)`, "i");
const OUTPUT_SECRET_CARRY_PATTERN = new RegExp(`(?:${SECRET_KEYS})[\\s"':=]*$`, "i");
const FORBIDDEN_FOLLOWUP_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const OUTPUT_SECRET_KEY_LITERALS = Object.freeze([
  "authorization", "apikey", "api-key", "api_key", "api key",
  "clientsecret", "client-secret", "client_secret", "client secret",
  "accesstoken", "access-token", "access_token", "access token",
  "refreshtoken", "refresh-token", "refresh_token", "refresh token",
  "password", "cookie", "token"
]);
const DEFAULT_CLOCK = Object.freeze({
  now: () => performance.now(),
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (timer) => clearTimeout(timer)
});

const clean = (value, limit = 8000) => String(value ?? "").replace(SECRET_PATTERN, "$1$2[REDACTED]").slice(0, limit);
const sha256 = (value) => createHash("sha256").update(String(value ?? "")).digest("hex");
const execFileAsync = promisify(execFile);

function countLiteral(value, marker) {
  let count = 0;
  let cursor = 0;
  while ((cursor = value.indexOf(marker, cursor)) !== -1) {
    count += 1;
    cursor += marker.length;
  }
  return count;
}

function validNativeCanaryBoundary(snapshot, expectedMarker, otherMarker) {
  const response = snapshot?.response;
  const responseBytes = typeof response === "string" ? Buffer.byteLength(response, "utf8") : -1;
  const summary = snapshot?.response_summary;
  if (typeof response !== "string"
    || responseBytes > DISPATCH_PROFILES.collaborative.response_bytes_max
    || summary?.truncated !== false
    || summary?.total_bytes !== responseBytes
    || summary?.returned_bytes !== responseBytes
    || summary?.sha256 !== sha256(response)
    || FORBIDDEN_FOLLOWUP_CONTROLS.test(response)) {
    return false;
  }
  const trimmed = response.trimEnd();
  return trimmed.endsWith(expectedMarker)
    && countLiteral(response, expectedMarker) === 1
    && countLiteral(response, otherMarker) === 0;
}

const EXACT_FAILURE_CODES = new Map([
  ["authentication_error", "authentication"],
  ["invalid_api_key", "authentication"],
  ["insufficient_balance", "balance_exhausted"],
  ["insufficient_credits", "balance_exhausted"],
  ["balance_exhausted", "balance_exhausted"],
  ["quota_exceeded", "quota_exhausted"],
  ["quota_exhausted", "quota_exhausted"],
  ["usage_limit_reached", "quota_exhausted"],
  ["rate_limit_error", "rate_limited"],
  ["rate_limited", "rate_limited"],
  ["too_many_requests", "rate_limited"],
  ["budget_timeout", "budget_timeout"],
  ["econnreset", "transport"],
  ["etimedout", "transport"],
  ["transport_error", "transport"]
]);

const DIAGNOSTIC_FAILURE_PATTERNS = Object.freeze([
  ["authentication", /invalid api key|not logged in|please sign in|authentication failed|unauthenticated|unauthorized|oauth token (?:expired|revoked|invalid)|\b(?:401|403)\b/i],
  ["balance_exhausted", /(?:insufficient|low|empty|depleted|exhausted).{0,32}(?:balance|credits?)|(?:balance|credits?).{0,32}(?:insufficient|low|empty|depleted|exhausted)/i],
  ["quota_exhausted", /(?:quota|usage limit).{0,32}(?:exceeded|exhausted|reached)|(?:exceeded|exhausted|reached).{0,32}(?:quota|usage limit)/i],
  ["rate_limited", /rate[ -]?limit(?:ed| exceeded)?|too many requests|\b429\b/i]
]);

const RETRYABILITY_BY_REASON = Object.freeze({
  authentication: "after_external_resolution",
  budget_timeout: "fresh_session",
  balance_exhausted: "after_external_resolution",
  quota_exhausted: "after_external_resolution",
  rate_limited: "backoff",
  protocol: "not_retryable",
  permission: "fresh_session",
  transport: "backoff"
});

const FIXED_FAILURE_MESSAGES = Object.freeze({
  authentication: "Grok authentication failed.",
  balance_exhausted: "Grok account balance is exhausted.",
  quota_exhausted: "Grok usage quota is exhausted.",
  rate_limited: "Grok rate limit was reached.",
  budget_timeout: "The provider run exceeded its immutable budget.",
  transport: "Grok transport failed.",
  protocol: "Grok ACP protocol failed.",
  permission: "Grok requested permission outside the packet-bound policy.",
  provider_unknown: "Grok provider failed."
});

const PRESERVE_MESSAGE_KINDS = new Set([
  "configuration",
  "capability",
  "path_boundary",
  "stale_activation",
  "cancelled"
]);

function normalizeProviderCode(code) {
  if (Number.isInteger(code)) return code;
  if (typeof code === "string" && SAFE_STRING_CODE.test(code)) return code;
  return null;
}

function classifyFailure(kind, providerErrorCode, diagnosticText) {
  const normalizedCode = typeof providerErrorCode === "string" ? providerErrorCode.toLowerCase() : null;
  let failureReason = normalizedCode === null ? null : EXACT_FAILURE_CODES.get(normalizedCode) ?? null;
  if (failureReason === null && typeof diagnosticText === "string") {
    failureReason = DIAGNOSTIC_FAILURE_PATTERNS.find(([, pattern]) => pattern.test(diagnosticText))?.[0] ?? null;
  }
  failureReason ??= ({
    authentication: "authentication",
    timeout: "budget_timeout",
    protocol: "protocol",
    permission: "permission",
    path_boundary: "permission"
  })[kind] ?? "provider_unknown";
  return {
    failureReason,
    retryability: RETRYABILITY_BY_REASON[failureReason] ?? "unknown"
  };
}

function publicFailureMessage(kind, failureReason, cleanedMessage) {
  if (PRESERVE_MESSAGE_KINDS.has(kind)) return cleanedMessage;
  return FIXED_FAILURE_MESSAGES[failureReason] || cleanedMessage;
}

function defaultWorktreeState(operation) {
  if (operation === "worker") {
    return {
      observation: "pending",
      disposition: "not_applicable",
      quarantined: false,
      recovery_required: false,
      baseline_digest: null,
      final_digest: null
    };
  }
  return {
    observation: "not_applicable",
    disposition: "not_applicable",
    quarantined: false,
    recovery_required: false,
    baseline_digest: null,
    final_digest: null
  };
}

function buildChildEnvironment(source = process.env) {
  const environment = {};
  for (const key of GROK_ENV_ALLOWLIST) {
    if (typeof source?.[key] === "string") environment[key] = source[key];
  }
  return environment;
}

export class GrokProviderError extends Error {
  constructor(message, {
    kind = "provider",
    code = null,
    method = null,
    parameterKeys = [],
    remediation = null,
    diagnosticText = null
  } = {}) {
    const rawDiagnostic = diagnosticText ?? message;
    const cleanedMessage = clean(message);
    const {failureReason, retryability} = classifyFailure(kind, code, rawDiagnostic);
    super(publicFailureMessage(kind, failureReason, cleanedMessage));
    this.name = "GrokProviderError";
    this.kind = kind;
    this.code = normalizeProviderCode(code);
    this.method = method ? clean(method, 200) : null;
    this.parameterKeys = parameterKeys.map((key) => clean(key, 100)).slice(0, 40);
    this.remediation = remediation ? clean(remediation) : null;
    this.failure_reason = failureReason;
    this.retryability = retryability;
  }
}

function typedError(error, defaults = {}) {
  if (error instanceof GrokProviderError) {
    if (!error.failure_reason || !error.retryability) {
      const {failureReason, retryability} = classifyFailure(error.kind, error.code, error.message);
      error.failure_reason = error.failure_reason || failureReason;
      error.retryability = error.retryability || retryability;
    }
    return error;
  }
  const rawMessage = error?.message || error || "Unknown Grok failure";
  return new GrokProviderError(clean(rawMessage), {
    kind: error?.kind || defaults.kind || "provider",
    code: normalizeProviderCode(error?.code) ?? normalizeProviderCode(defaults.code),
    method: error?.method || defaults.method,
    parameterKeys: error?.parameterKeys || defaults.parameterKeys || [],
    remediation: error?.remediation || defaults.remediation || "Verify the official Grok CLI, authentication, ACP protocol, and exact model.",
    diagnosticText: String(rawMessage)
  });
}

function assertText(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new GrokProviderError(`${name} is required.`, {kind: "configuration", parameterKeys: [name]});
  }
  return value.trim();
}

function validateFollowupMessage(value, maximumBytes) {
  if (typeof value !== "string" || !value.trim() || FORBIDDEN_FOLLOWUP_CONTROLS.test(value)) {
    throw new GrokProviderError("The follow-up message must be non-empty text without unsupported control characters.", {
      kind: "configuration",
      code: "message_invalid",
      parameterKeys: ["message"]
    });
  }
  if (Buffer.byteLength(value) > maximumBytes) {
    throw new GrokProviderError("The follow-up message exceeds the packet-bound byte limit.", {
      kind: "configuration",
      code: "message_too_large",
      parameterKeys: ["message"]
    });
  }
  return value;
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

async function canonicalizePath(path) {
  const tail = [];
  let cursor = resolve(path);
  while (true) {
    try {
      return resolve(await realpath(cursor), ...tail.reverse());
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const parent = dirname(cursor);
      if (parent === cursor) return resolve(path);
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
}

async function assertOwnedPaths(worktree, ownedPaths) {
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
    const canonicalCandidate = await canonicalizePath(candidate);
    if (resolve(canonicalCandidate) === resolve(worktree)) {
      throw new GrokProviderError("owned_paths must be narrower than the linked-worktree root.", {kind: "path_boundary", parameterKeys: ["owned_paths"]});
    }
    const canonicalBoundary = relative(worktree, canonicalCandidate);
    if (canonicalBoundary.startsWith("..") || isAbsolute(canonicalBoundary)) {
      throw new GrokProviderError("owned_paths must not escape through a symbolic link.", {kind: "path_boundary", parameterKeys: ["owned_paths"]});
    }
  }
}

function normalizeOwnedPaths(ownedPaths) {
  return ownedPaths.map((ownedPath) => ownedPath.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, ""));
}

function changedPathIsOwned(changedPath, ownedPaths) {
  const normalized = String(changedPath).replaceAll("\\", "/").replace(/^\.\//, "");
  return ownedPaths.some((ownedPath) => normalized === ownedPath || normalized.startsWith(`${ownedPath}/`));
}

function lexicalPathIsInside(root, candidate) {
  const boundary = relative(resolve(root), resolve(candidate));
  return boundary === "" || (!boundary.startsWith("..") && !isAbsolute(boundary));
}

function permissionPaths(toolCall) {
  const rawInput = toolCall?.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : {};
  const candidates = [rawInput.path, rawInput.file_path, rawInput.notebook_path, rawInput.cwd];
  if (Array.isArray(toolCall?.locations)) {
    for (const location of toolCall.locations) candidates.push(location?.path);
  }
  return candidates.filter((value) => typeof value === "string" && value.length > 0);
}

async function decidePermission(session, params) {
  if (!session || params?.sessionId !== session.nativeSessionId) {
    return {allow: false, reason: "session_identity_mismatch"};
  }
  const toolCall = params?.toolCall;
  if (!toolCall || typeof toolCall.toolCallId !== "string" || toolCall.toolCallId.length === 0) {
    return {allow: false, reason: "missing_tool_call_identity"};
  }
  const kind = typeof toolCall.kind === "string" ? toolCall.kind : "other";
  const rawInput = toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : {};
  const command = typeof rawInput.command === "string" ? rawInput.command : "";
  if (FORBIDDEN_COMMAND.test(command)) return {allow: false, reason: "forbidden_integration_command"};

  const writeKind = ["edit", "delete", "move"].includes(kind);
  if (session.operation !== "worker" && writeKind) return {allow: false, reason: "readonly_write_request"};
  const paths = permissionPaths(toolCall);
  if (writeKind && paths.length === 0) return {allow: false, reason: "missing_write_path"};
  for (const path of paths) {
    const absolute = isAbsolute(path) ? path : resolve(session.processCwd, path);
    if (!lexicalPathIsInside(session.processCwd, absolute)) return {allow: false, reason: "path_outside_process_cwd"};
    if (writeKind) {
      let canonicalAbsolute;
      try {
        canonicalAbsolute = await canonicalizePath(absolute);
      } catch {
        return {allow: false, reason: "path_canonicalization_failed"};
      }
      if (!lexicalPathIsInside(session.worktree, canonicalAbsolute)) {
        return {allow: false, reason: "symlink_escape_attempt"};
      }
      const relativePath = relative(session.worktree, canonicalAbsolute).replaceAll("\\", "/");
      if (!changedPathIsOwned(relativePath, session.ownedPaths)) return {allow: false, reason: "path_outside_owned_paths"};
    }
  }
  return {allow: true, reason: "packet_bound_allow_once"};
}

function taskBriefing(validated, packet) {
  const boundary = validated.operation === "worker"
    ? `Write only inside the linked worktree and these owned paths: ${validated.ownedPaths.join(", ")}.`
    : "Read only. Do not modify files.";
  const contextCapsule = renderContextCapsule(packet?.context_capsule);
  const authorityPacket = {...(packet || {})};
  delete authorityPacket.context_capsule;
  return [
    "You are an external worker under a frozen Codex task packet.",
    boundary,
    "Do not commit, merge, push, tag, publish, deploy, change credentials, or modify active host configuration.",
    "Native subagents may be used only when they inherit the same packet, sandbox, and ownership boundary.",
    `Frozen task packet: ${JSON.stringify(authorityPacket)}`,
    ...(contextCapsule ? [contextCapsule] : []),
    "Task:",
    validated.task
  ].join("\n");
}

async function defaultVerifyLinkedWorktree(path) {
  try {
    const {stdout} = await execFileAsync("git", ["-C", path, "rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], {
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 1024 * 1024
    });
    const [topLevel, gitDir, commonDir] = stdout.trim().split("\n");
    return resolve(topLevel) === resolve(path) && resolve(gitDir) !== resolve(commonDir);
  } catch {
    return false;
  }
}

async function defaultCollectChangedPaths(worktree) {
  if (!worktree) return [];
  try {
    const {stdout} = await execFileAsync("git", ["-C", worktree, "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
      encoding: "buffer",
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024
    });
    const fields = stdout.toString("utf8").split("\0");
    const paths = [];
    for (let index = 0; index < fields.length; index += 1) {
      const field = fields[index];
      if (!field) continue;
      const status = field.slice(0, 2);
      paths.push(field.slice(3));
      if (/[RC]/.test(status) && fields[index + 1]) paths.push(fields[++index]);
    }
    return [...new Set(paths)];
  } catch (error) {
    throw new GrokProviderError("Git could not enumerate the worker changed-path set.", {
      kind: "provider",
      method: "git/status",
      remediation: "Restore Git worktree health before accepting or integrating this worker result."
    });
  }
}

async function defaultProbeBinary(binary) {
  try {
    const {stdout, stderr} = await execFileAsync(binary, ["--version"], {encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024});
    return {version: clean((stdout || stderr).trim(), 500)};
  } catch {
    throw new GrokProviderError(`Could not execute ${binary}.`, {
      kind: "configuration",
      remediation: "Install and authenticate the official Grok CLI."
    });
  }
}

export class AcpTransport {
  constructor({spawnProcess = spawn, permissionPolicy = () => ({allow: false, reason: "unexpected_permission_request"}), killGraceMs = 1500} = {}) {
    this.spawnProcess = spawnProcess;
    this.permissionPolicy = permissionPolicy;
    this.killGraceMs = Math.min(Math.max(Number(killGraceMs), 1), 30_000);
    this.pending = new Map();
    this.requestId = 0;
    this.updateHandler = () => {};
    this.closed = false;
    this.processExited = false;
    this.exitPromise = new Promise((resolveExit) => { this.resolveExit = resolveExit; });
  }

  async start({binary, args, cwd, env}) {
    this.child = this.spawnProcess(binary, args, {cwd, env, stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true});
    this.stderr = "";
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => { this.stderr = clean(`${this.stderr}${chunk}`, 8000); });
    this.child.stdin.on("error", (error) => this.#failAll(error));
    this.child.stdout.on("error", (error) => this.#failAll(error));
    this.child.stderr.on("error", (error) => this.#failAll(error));
    this.child.on("error", (error) => {
      this.#failAll(error);
      this.processExited = true;
      this.resolveExit();
    });
    this.child.on("exit", (code, signal) => {
      this.processExited = true;
      this.resolveExit();
      if (!this.closed) this.#failAll(new Error(`Grok process exited (${signal || code}).`));
    });
    const lines = createInterface({input: this.child.stdout});
    lines.on("line", (line) => {
      void this.#consumeLine(line);
    });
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

  async close({graceful = false} = {}) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new GrokProviderError("Grok ACP transport closed.", {kind: "cancelled", method: pending.method}));
    }
    this.pending.clear();
    if (graceful && this.child?.stdin?.writable && !this.processExited) {
      try { this.child.stdin.end(); } catch {}
      await this.#waitForExit();
    }
    if (this.child && !this.processExited) {
      try { this.child.kill("SIGTERM"); } catch { this.processExited = true; this.resolveExit(); }
      await this.#waitForExit();
      if (!this.processExited) {
        try { this.child.kill("SIGKILL"); } catch { this.processExited = true; this.resolveExit(); }
        await this.#waitForExit();
      }
    }
  }

  #waitForExit() {
    if (this.processExited) return Promise.resolve();
    return new Promise((resolveWait) => {
      const timer = setTimeout(resolveWait, this.killGraceMs);
      this.exitPromise.then(() => {
        clearTimeout(timer);
        resolveWait();
      });
    });
  }

  #write(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async #consumeLine(line) {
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
      if (message.method === "session/request_permission") {
        const options = Array.isArray(message.params?.options) ? message.params.options : [];
        let decision;
        try {
          decision = await this.permissionPolicy(message.params || {});
        } catch {
          decision = {allow: false, reason: "permission_policy_failed"};
        }
        if (this.closed) return;
        const selected = decision?.allow === true
          ? options.find((option) => option.kind === "allow_once")
          : options.find((option) => ["reject_once", "reject_always"].includes(option.kind));
        const update = {
          sessionUpdate: decision?.allow === true && selected ? "permission_allowed" : "permission_denied",
          sessionId: clean(message.params?.sessionId || "", 200),
          toolCallId: clean(message.params?.toolCall?.toolCallId || "unknown", 200),
          reason: clean(decision?.reason || "unexpected_permission_request", 500)
        };
        this.updateHandler(update);
        if (selected) {
          this.#write({jsonrpc: "2.0", id: message.id, result: {outcome: {outcome: "selected", optionId: selected.optionId}}});
        } else {
          this.#write({jsonrpc: "2.0", id: message.id, result: {outcome: {outcome: "cancelled"}}});
        }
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
  return TERMINAL_PROVIDER_STATUSES.has(status);
}

function xStatusTimestampEvidence(text) {
  const evidence = [];
  const seen = new Set();
  for (const match of String(text || "").matchAll(/(?:x\.com|twitter\.com)\/[^\s/]+\/status\/(\d{15,22})/g)) {
    const statusId = match[1];
    if (seen.has(statusId)) continue;
    seen.add(statusId);
    try {
      const timestamp = Number((BigInt(statusId) >> 22n) + 1288834974657n);
      const timestampUtc = new Date(timestamp).toISOString();
      evidence.push({kind: "x-status-timestamp", status_id: statusId, timestamp_utc: timestampUtc});
    } catch {
      // Invalid public status identifiers are ignored and never become evidence.
    }
  }
  return evidence;
}

function createLegacyCollectChangedPathsObserver(collectChangedPaths) {
  return ({worktree, ownedPaths}) => {
    const normalizedOwned = normalizeOwnedPaths(ownedPaths || []);
    const captureFinal = async () => {
      const changedPaths = await collectChangedPaths(worktree);
      const list = Array.isArray(changedPaths)
        ? [...new Set(changedPaths.map(String))].sort()
        : [];
      const ownedChanges = [];
      const outsideOwnedChanges = [];
      for (const path of list) {
        if (changedPathIsOwned(path, normalizedOwned)) ownedChanges.push(path);
        else outsideOwnedChanges.push(path);
      }
      return {
        changed_paths: list,
        owned_changes: ownedChanges,
        outside_owned_changes: outsideOwnedChanges,
        records: [],
        remaining_risks: [],
        final_digest: null,
        stats: {hashed_files: 0, hashed_bytes: 0, observation_ms: 0}
      };
    };
    return {
      async captureBaseline() {
        return {
          observed_paths: 0,
          baseline_digest: null,
          stats: {hashed_files: 0, hashed_bytes: 0, observation_ms: 0}
        };
      },
      captureFinal,
      async captureStableFinal() {
        // A path list is not content-bound evidence. Invoke the legacy hook
        // once so Git/status failures stay observable, then refuse acceptance.
        const latest = await captureFinal();
        return {
          observation: "failed",
          snapshot_count: 1,
          baseline_digest: null,
          final_digest: null,
          changed_paths: [],
          owned_changes: [],
          outside_owned_changes: [],
          records: [],
          remaining_risks: [],
          stats: latest?.stats ?? {hashed_files: 0, hashed_bytes: 0, observation_ms: 0},
          observation_error_code: "legacy_observer_content_unproved"
        };
      }
    };
  };
}

function resolveWorktreeObserverFactory(options = {}) {
  if (typeof options.worktreeObserverFactory === "function") return options.worktreeObserverFactory;
  if (Object.hasOwn(options, "collectChangedPaths") && typeof options.collectChangedPaths === "function") {
    return createLegacyCollectChangedPathsObserver(options.collectChangedPaths);
  }
  return createWorktreeObserver;
}

function serializeGrokError(error) {
  if (!error) return null;
  const typed = typedError(error);
  return {
    name: typed.name,
    kind: typed.kind,
    message: typed.message,
    code: typed.code,
    method: typed.method,
    parameterKeys: [...typed.parameterKeys],
    remediation: typed.remediation,
    failure_reason: typed.failure_reason,
    retryability: typed.retryability
  };
}

function createSnapshot(session, {compact = false, pollOutcome = null, events = null, resetRequired = false, includeHandoff = true} = {}) {
  if (!PUBLIC_STATUSES.has(session.status)) throw new Error(`Invalid internal status: ${session.status}`);
  if (!PUBLIC_STATUSES.has(session.providerStatus)) throw new Error(`Invalid provider status: ${session.providerStatus}`);
  const terminal = terminalStatus(session.status) || terminalStatus(session.providerStatus);
  const continuable = nativeContinuationAvailable(session);
  const snapshot = {
    session_id: session.id,
    status: session.status,
    revision: session.core.revision,
    provider_status: session.providerStatus,
    intake_status: session.intakeStatus,
    accepted: session.accepted,
    violations: structuredClone(session.violations),
    terminal,
    continuable,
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
      inherited_mcp_count: 0,
      injected_mcp_servers: [WORKER_REPO_MCP_NAME]
    },
    changed_paths: compact ? [] : [...session.changedPaths],
    worktree_state: structuredClone(session.worktreeState),
    verification_evidence: compact ? [] : [...session.verificationEvidence],
    remaining_risks: compact ? [] : [...session.remainingRisks],
    timings: session.core.timings,
    overhead: session.core.overhead,
    error: serializeGrokError(session.error)
  };
  if (session.turnRecord !== null) {
    snapshot.turn = structuredClone(session.turnRecord);
  }
  if (!compact) {
    snapshot.response = session.turnRecord?.state === "open" && session.turnRecord.index === 1
      ? session.turnResponse
      : session.response;
  }
  if (pollOutcome !== null) {
    snapshot.poll_outcome = pollOutcome;
    snapshot.events = structuredClone(events ?? []);
    snapshot.reset_required = resetRequired;
  }
  if (includeHandoff && session.handoff !== null) snapshot.handoff = structuredClone(session.handoff);
  return boundWorkerResult(snapshot, {responseLimitBytes: session.responseLimitBytes});
}

function pollSnapshot(session, options = {}) {
  const snapshot = createSnapshot(session, options);
  session.core.recordPollResult({bytesReturned: pollPayloadBytes(snapshot)});
  return createSnapshot(session, options);
}

function clearOutputTimer(session) {
  if (session.outputTimer === null) return;
  clearTimeout(session.outputTimer);
  session.outputTimer = null;
}

function takeUtf8Prefix(text, limitBytes) {
  let end = 0;
  let bytes = 0;
  for (const character of text) {
    const characterBytes = Buffer.byteLength(character);
    if (bytes + characterBytes > limitBytes) break;
    end += character.length;
    bytes += characterBytes;
  }
  return {text: text.slice(0, end), bytes};
}

function emitOutputBatch(session, text) {
  const bytes = Buffer.byteLength(text);
  if (bytes === 0) return;
  const fromByte = session.outputBytes;
  const toByte = fromByte + bytes;
  session.turnResponse = `${session.turnResponse}${text}`.slice(0, 200_000);
  session.outputBytes = toByte;
  const turnScoped = session.turnPolicy.allow_same_session_send;
  session.core.bump(turnScoped ? "turn_output" : "output", turnScoped
    ? {index: session.turnRecord.index, from_byte: fromByte, to_byte: toByte, text}
    : {from_byte: fromByte, to_byte: toByte, text});
  // Output already advances revision and wakes poll; count activity without a second wakeup.
  session.core.touchActivity({revisionAlreadyAdvanced: true});
}

function outputCarryStart(text) {
  let start = text.length;
  const completeKey = text.match(OUTPUT_SECRET_CARRY_PATTERN);
  if (completeKey) start = Math.min(start, completeKey.index);
  const lower = text.toLowerCase();
  for (const key of OUTPUT_SECRET_KEY_LITERALS) {
    const maximum = Math.min(key.length - 1, lower.length);
    for (let length = maximum; length > 0; length -= 1) {
      if (key.startsWith(lower.slice(-length))) {
        start = Math.min(start, text.length - length);
        break;
      }
    }
  }
  return start;
}

function redactQuarantinedOutput(session, value, {final = false} = {}) {
  let cursor = 0;
  while (cursor < value.length) {
    const character = value[cursor];
    if (session.redactionQuarantine === "ambiguous") {
      if (/[\s"']/.test(character)) {
        cursor += 1;
        continue;
      }
      if (character === ":" || character === "=") {
        session.redactionQuarantine = "before_value";
        cursor += 1;
        continue;
      }
      session.redactionQuarantine = null;
      return redactOutput(session, value.slice(cursor), {final});
    }
    if (session.redactionQuarantine === "before_value") {
      if (/[\s"']/.test(character)) {
        cursor += 1;
        continue;
      }
      session.redactionQuarantine = "value";
      continue;
    }
    const remainder = value.slice(cursor);
    const delimiter = remainder.search(/[\s,"';}]/);
    if (delimiter < 0) {
      cursor = value.length;
      break;
    }
    session.redactionQuarantine = null;
    return `${remainder[delimiter]}${redactOutput(session, remainder.slice(delimiter + 1), {final})}`;
  }
  if (final) session.redactionQuarantine = null;
  return "";
}

function redactOutput(session, value, {final = false} = {}) {
  if (session.redactionQuarantine !== null) {
    return redactQuarantinedOutput(session, value, {final});
  }
  session.redactionCarry += value;
  let sanitized = "";
  while (session.redactionCarry.length > 0) {
    if (session.redactingValue) {
      const delimiter = session.redactionCarry.search(/[\s,"';}]/);
      if (delimiter < 0) {
        session.redactionCarry = "";
        break;
      }
      sanitized += session.redactionCarry[delimiter];
      session.redactionCarry = session.redactionCarry.slice(delimiter + 1);
      session.redactingValue = false;
      continue;
    }
    const secret = session.redactionCarry.match(OUTPUT_SECRET_PREFIX_PATTERN);
    if (secret) {
      sanitized += `${session.redactionCarry.slice(0, secret.index)}${secret[0]}[REDACTED]`;
      session.redactionCarry = session.redactionCarry.slice(secret.index + secret[0].length);
      session.redactingValue = true;
      continue;
    }
    if (final) {
      sanitized += session.redactionCarry;
      session.redactionCarry = "";
      break;
    }
    const carryStart = outputCarryStart(session.redactionCarry);
    sanitized += session.redactionCarry.slice(0, carryStart);
    session.redactionCarry = session.redactionCarry.slice(carryStart);
    if (Buffer.byteLength(session.redactionCarry) > OUTPUT_REDACTION_CARRY_BYTES) {
      sanitized += "[REDACTED]";
      session.redactionCarry = "";
      session.redactionQuarantine = "ambiguous";
    }
    break;
  }
  if (final) session.redactingValue = false;
  return sanitized;
}

function appendSanitizedOutput(session, fragment) {
  if (fragment.length === 0) return;
  session.pendingOutput += fragment;
  session.pendingOutputBytes += Buffer.byteLength(fragment);
  if (session.pendingOutputBytes >= OUTPUT_BATCH_BYTES) {
    clearOutputTimer(session);
    while (session.pendingOutputBytes >= OUTPUT_BATCH_BYTES) {
      const batch = takeUtf8Prefix(session.pendingOutput, OUTPUT_BATCH_BYTES);
      emitOutputBatch(session, batch.text);
      session.pendingOutput = session.pendingOutput.slice(batch.text.length);
      session.pendingOutputBytes -= batch.bytes;
    }
  }
  armOutputTimer(session);
}

function flushOutput(session, {final = false, deadline = false} = {}) {
  clearOutputTimer(session);
  if (final) appendSanitizedOutput(session, redactOutput(session, "", {final: true}));
  if (deadline && session.redactionCarry.length > 0) {
    session.redactionCarry = "";
    session.redactingValue = false;
    session.redactionQuarantine = "ambiguous";
    appendSanitizedOutput(session, "[REDACTED]");
  }
  clearOutputTimer(session);
  if (session.pendingOutputBytes > 0) {
    emitOutputBatch(session, session.pendingOutput);
    session.pendingOutput = "";
    session.pendingOutputBytes = 0;
  }
}

function armOutputTimer(session) {
  if (session.outputTimer !== null
    || (session.pendingOutputBytes === 0 && session.redactionCarry.length === 0)) return;
  session.outputTimer = setTimeout(() => {
    session.outputTimer = null;
    flushOutput(session, {deadline: true});
  }, OUTPUT_BATCH_WAIT_MS);
  session.outputTimer.unref?.();
}

function appendOutput(session, value) {
  if (session.finalizing || session.released || terminalStatus(session.providerStatus) || terminalStatus(session.status)) {
    return;
  }
  if (session.turnRecord?.state !== "open") return;
  const fragment = String(value ?? "").slice(0, 200_000);
  if (fragment.length === 0) return;
  appendSanitizedOutput(session, redactOutput(session, fragment));
  armOutputTimer(session);
}

function releaseSession(session) {
  if (session.released) return;
  flushOutput(session, {final: true});
  session.released = true;
  session.core.release();
}

function setProviderStatus(session, status) {
  if (session.providerStatus === status) return false;
  if (TERMINAL_PROVIDER_STATUSES.has(status)) flushOutput(session, {final: true});
  session.providerStatus = status;
  if (session.intakeStatus !== "rejected") session.status = status;
  session.core.bump("status", {status});
  // Status already advances revision and wakes poll; count activity without a second wakeup.
  session.core.touchActivity({revisionAlreadyAdvanced: true});
  if (session.operation !== "worker" && status === "completed") {
    session.accepted = true;
  }
  return true;
}

function remainingDeadlineMs(session) {
  return Math.max(0, session.deadlineAtMs - session.clock.now());
}

function nativeContinuationAvailable(session) {
  const proof = session.nativeContinuationProof;
  return session.status === "running"
    && session.providerStatus === "running"
    && session.turnPolicy.allow_same_session_send
    && session.turnRecord?.state === "awaiting_input"
    && session.turnRecord.turns_remaining > 0
    && session.conclusion === null
    && !session.finalizing
    && !session.released
    && typeof session.nativeSessionId === "string"
    && session.nativeSessionId.length > 0
    && proof?.provider === PROVIDER
    && proof?.provider_version === session.providerVersion
    && proof?.model === session.model
    && proof?.protocol === PROTOCOL
    && proof?.same_session_send === true
    && session.transportClosed === false
    && session.transport?.closed !== true
    && session.transport?.processExited === false
    && remainingDeadlineMs(session) > 0;
}

function clearDeadlineTimer(session) {
  if (session.deadlineTimer === null) return;
  session.clock.clearTimeout(session.deadlineTimer);
  session.deadlineTimer = null;
}

function claimConclusion(session, reason) {
  if (session.conclusion !== null || session.finalizing
    || terminalStatus(session.providerStatus) || terminalStatus(session.status)) {
    return false;
  }
  session.conclusion = reason;
  clearDeadlineTimer(session);
  if (session.turnRecord !== null) {
    session.turnRecord.state = "final";
    session.turnRecord.turns_remaining = 0;
  }
  return true;
}

function resetTurnOutput(session) {
  clearOutputTimer(session);
  session.turnResponse = "";
  session.pendingOutput = "";
  session.pendingOutputBytes = 0;
  session.outputBytes = 0;
  session.redactionCarry = "";
  session.redactingValue = false;
  session.redactionQuarantine = null;
}

function failSession(session, error, {reason = "failure"} = {}) {
  if (!claimConclusion(session, reason)) return false;
  session.error = typedError(error, {
    kind: error?.kind || "protocol",
    method: error?.method || "session/prompt"
  });
  setProviderStatus(session, "failed");
  beginFinalization(session).catch(() => {});
  return true;
}

function expireSessionDeadline(session) {
  const error = new GrokProviderError("The provider run exceeded its immutable budget.", {
    kind: "timeout",
    code: "budget_timeout",
    method: "session/prompt",
    remediation: "Start a fresh packet-bound session with an adequate immutable timeout."
  });
  failSession(session, error, {reason: "deadline"});
}

function armSessionDeadline(session) {
  clearDeadlineTimer(session);
  const remaining = remainingDeadlineMs(session);
  if (remaining === 0) {
    expireSessionDeadline(session);
    return;
  }
  session.deadlineTimer = session.clock.setTimeout(() => {
    session.deadlineTimer = null;
    expireSessionDeadline(session);
  }, remaining);
  session.deadlineTimer?.unref?.();
}

function requestWithinDeadline(session, method, params) {
  const remaining = remainingDeadlineMs(session);
  if (remaining === 0) {
    expireSessionDeadline(session);
    throw session.error;
  }
  return session.transport.request(method, params, Math.max(1, remaining));
}

function finishPromptTurn(session, turnIndex, result) {
  if (session.conclusion !== null || session.finalizing
    || terminalStatus(session.providerStatus)
    || session.turnRecord?.index !== turnIndex
    || session.turnRecord.state !== "open") {
    return;
  }
  if (remainingDeadlineMs(session) === 0) {
    expireSessionDeadline(session);
    return;
  }
  flushOutput(session, {final: true});
  session.response = session.turnResponse;
  const stopReason = clean(result?.stopReason || "completed", 200);
  session.turnRecord.response_sha256 = sha256(session.response);
  session.turnRecord.stop_reason = stopReason;
  session.verificationEvidence.push({
    kind: "provider_result",
    method: "session/prompt",
    turn_index: turnIndex,
    stop_reason: stopReason
  });
  if (session.operation === "x-search") {
    session.verificationEvidence.push(...xStatusTimestampEvidence(session.response));
  }
  if (session.turnPolicy.allow_same_session_send) {
    session.core.bump("turn_completed", {
      index: turnIndex,
      response_sha256: session.turnRecord.response_sha256,
      stop_reason: stopReason,
      turns_remaining: session.turnRecord.turns_remaining
    });
    session.core.touchActivity({revisionAlreadyAdvanced: true});
  }

  if (session.turnPolicy.allow_same_session_send
    && session.turnRecord.turns_remaining > 0
    && remainingDeadlineMs(session) > 0) {
    session.turnRecord.state = "awaiting_input";
    setProviderStatus(session, "running");
    return;
  }

  if (!claimConclusion(session, "completed")) return;
  setProviderStatus(session, "completed");
  beginFinalization(session).catch(() => {});
}

function startPromptTurn(session, message) {
  const remaining = remainingDeadlineMs(session);
  if (remaining === 0) {
    expireSessionDeadline(session);
    return false;
  }
  const turnIndex = (session.turnRecord?.index ?? 0) + 1;
  resetTurnOutput(session);
  session.error = null;
  session.turnRecord = {
    index: turnIndex,
    state: "open",
    request_sha256: sha256(message),
    response_sha256: null,
    stop_reason: null,
    turns_remaining: Math.max(0, session.turnPolicy.turns_max - turnIndex)
  };
  setProviderStatus(session, "running");
  if (session.turnPolicy.allow_same_session_send) {
    session.core.bump("turn_started", {
      index: turnIndex,
      request_sha256: session.turnRecord.request_sha256,
      turns_remaining: session.turnRecord.turns_remaining
    });
    session.core.touchActivity({revisionAlreadyAdvanced: true});
  }

  let turn;
  try {
    turn = session.transport.request("session/prompt", {
      sessionId: session.nativeSessionId,
      prompt: [{type: "text", text: message}]
    }, Math.max(1, remaining));
  } catch (error) {
    turn = Promise.reject(error);
  }
  session.turnPromise = Promise.resolve(turn).then((result) => {
    finishPromptTurn(session, turnIndex, result);
  }).catch((error) => {
    if (session.turnRecord?.index !== turnIndex) return;
    failSession(session, error);
  });
  session.turnPromise.catch(() => {});
  return true;
}

function permissionProtocolError(session, update) {
  const wrongNativeSession = typeof update?.sessionId === "string"
    && update.sessionId.length > 0
    && update.sessionId !== session.nativeSessionId;
  const inactiveTurn = session.turnRecord?.state !== "open";
  if (!wrongNativeSession && !inactiveTurn) return false;
  const error = new GrokProviderError("Grok permission activity did not match the active native turn.", {
    kind: "protocol",
    code: wrongNativeSession ? "permission_session_mismatch" : "permission_inactive_turn",
    method: "session/request_permission",
    remediation: "Start a fresh packet-bound Grok session; do not attribute the permission event to another turn."
  });
  failSession(session, error, {reason: "permission_protocol"});
  return true;
}

function requestSessionCancel(session) {
  if (session.cancelSent || !session.nativeSessionId) return;
  session.cancelSent = true;
  transportNotification(session.transport, "session/cancel", {sessionId: session.nativeSessionId});
}

function beginFinalization(session) {
  if (session.finalizationPromise) return session.finalizationPromise;
  session.finalizing = true;
  flushOutput(session, {final: true});
  session.finalizationPromise = finalizeSession(session);
  session.observationPromise = session.finalizationPromise;
  return session.finalizationPromise;
}

async function finalizeSession(session) {
  try {
    // Live failed/timed-out/cancelled prompts get exactly one session/cancel.
    if (session.providerStatus === "failed" || session.providerStatus === "cancelled") {
      requestSessionCancel(session);
    }
    let quiescenceFailure = null;
    if (!session.transportClosed) {
      try {
        await session.transport.close({graceful: session.conclusion === "close"});
        if (session.transport.processExited !== true) {
          throw new GrokProviderError("Grok transport quiescence could not be proven.", {
            kind: "provider",
            code: "transport_error",
            method: "close",
            remediation: "Start a fresh packet-bound session after the Grok process has exited."
          });
        }
        session.transportClosed = true;
      } catch (error) {
        quiescenceFailure = error instanceof GrokProviderError && error.code === "transport_error"
          ? error
          : new GrokProviderError("Grok transport close failed.", {
            kind: "provider",
            code: "transport_error",
            method: "close",
            remediation: "Start a fresh packet-bound session after the Grok process has exited.",
            diagnosticText: error?.message || error
          });
        session.finalizationError ??= quiescenceFailure;
        session.error ??= quiescenceFailure;
        setProviderStatus(session, "failed");
      }
    }
    const quiescent = quiescenceFailure === null
      && session.transportClosed === true
      && session.transport.processExited === true;

    if (session.operation !== "worker") {
      const resolved = resolveTerminalIntake({
        operation: session.operation,
        providerStatus: session.providerStatus,
        observation: null
      });
      session.status = resolved.status;
      session.intakeStatus = resolved.intake_status;
      session.accepted = resolved.accepted;
      session.changedPaths = resolved.changed_paths;
      session.violations = resolved.violations;
      session.worktreeState = resolved.worktree_state;
      return;
    }

    if (!session.observer || typeof session.observer.captureStableFinal !== "function") {
      rejectObservation(session, new GrokProviderError(
        "Worktree observation is unavailable for this worker.",
        {kind: "provider", method: "result/intake", code: "observation_unavailable"}
      ));
      return;
    }

    if (!quiescent) {
      applyStableObservation(session, {
        observation: "failed",
        snapshot_count: 0,
        baseline_digest: null,
        final_digest: null,
        changed_paths: [],
        owned_changes: [],
        outside_owned_changes: [],
        records: [],
        stats: {hashed_files: 0, hashed_bytes: 0, porcelain_bytes: 0, observed_paths: 0},
        observation_error_code: "quiescence_unproved"
      });
      return;
    }

    try {
      const observation = await session.observer.captureStableFinal();
      applyStableObservation(session, observation);
    } catch (error) {
      rejectObservation(session, error);
    }
  } finally {
    ensureHandoff(session);
  }
}

function applyStableObservation(session, observation) {
  session.remainingRisks = Array.isArray(observation?.remaining_risks) ? observation.remaining_risks.map(String) : [];
  const stats = observation?.stats || {};
  session.core.recordPollResult({
    observationMs: stats.observation_ms,
    hashedFiles: stats.hashed_files,
    hashedBytes: stats.hashed_bytes
  });
  session.verificationEvidence.push({
    method: "worktree-observer",
    observed_paths: observation?.changed_paths?.length ?? 0,
    hashed_files: Math.max(0, Number(stats.hashed_files) || 0),
    hashed_bytes: Math.max(0, Number(stats.hashed_bytes) || 0),
    observation: observation?.observation,
    snapshot_count: observation?.snapshot_count
  });

  const resolved = resolveTerminalIntake({
    operation: session.operation,
    providerStatus: session.providerStatus,
    observation
  });

  session.status = resolved.status;
  session.intakeStatus = resolved.intake_status;
  session.accepted = resolved.accepted;
  session.changedPaths = resolved.changed_paths;
  session.violations = resolved.violations;
  session.worktreeState = resolved.worktree_state;

  if (resolved.worktree_state?.disposition === "outside_owned_changes") {
    session.error = new GrokProviderError("The worker changed paths outside its frozen ownership set.", {
      kind: "path_boundary",
      method: "result/intake",
      parameterKeys: ["packet.ownership.owned_paths"],
      remediation: "Discard or manually isolate the out-of-scope changes; do not integrate this result."
    });
  } else if (resolved.status === "failed" && session.providerStatus === "completed" && session.error === null) {
    session.error = new GrokProviderError("Final worktree evidence could not be accepted safely.", {
      kind: "provider",
      method: "result/intake",
      code: observation?.observation_error_code || "observation_failed",
      parameterKeys: ["packet.ownership.owned_paths"],
      remediation: "Restore stable worktree observation before accepting provider output."
    });
  }
  session.core.bump("intake", {status: session.intakeStatus, accepted: session.accepted});
  session.core.touchActivity({revisionAlreadyAdvanced: true});
}

function rejectObservation(session, error) {
  const resolved = resolveTerminalIntake({
    operation: session.operation,
    providerStatus: session.providerStatus,
    observation: {
      observation: "failed",
      baseline_digest: null,
      final_digest: null,
      observation_error_code: error?.code || "observation_failed"
    }
  });
  session.intakeStatus = resolved.intake_status;
  session.accepted = resolved.accepted;
  session.status = resolved.status;
  session.changedPaths = resolved.changed_paths;
  session.worktreeState = resolved.worktree_state;
  session.verificationEvidence.push({
    method: "worktree-observer",
    observation: "failed",
    code: String(normalizeProviderCode(error?.code) ?? "observation_failed"),
    snapshot_count: 0
  });
  // Preserve git/status attribution from legacy collectChangedPaths failures.
  const gitStatusFailure = error?.method === "git/status" || /git/i.test(error?.message || "");
  session.error = typedError(error, {
    kind: "provider",
    method: gitStatusFailure ? "git/status" : (error?.method || "result/intake"),
    remediation: gitStatusFailure
      ? "Restore Git worktree health before accepting or integrating this worker result."
      : "Restore worktree observation and start a new packet-bound worker."
  });
  session.violations = [{
    code: String(session.error.code || error?.code || "observation_failed"),
    message: session.error.message
  }, ...resolved.violations];
  session.core.bump("intake", {status: "rejected", accepted: false});
  session.core.touchActivity({revisionAlreadyAdvanced: true});
}

async function settleObservation(session) {
  if (terminalStatus(session.providerStatus) || terminalStatus(session.status)) {
    beginFinalization(session);
  }
  if (session.finalizationPromise) await session.finalizationPromise;
  else if (session.observationPromise) await session.observationPromise;
}

function ensureHandoff(session) {
  if (!terminalStatus(session.providerStatus) || session.continuation !== "restart-with-handoff" || session.handoff !== null) return;
  if (!/^[0-9a-f]{64}$/.test(session.packetDigest || "")) return;
  session.handoff = createHandoff({
    packetDigest: session.packetDigest,
    snapshot: createSnapshot(session, {includeHandoff: false})
  });
  session.core.bump("handoff_ready", {available: true});
}

export function createGrokProvider(options = {}) {
  const binary = options.binary || "grok";
  const configuredModel = options.model || "grok-4.5";
  const childEnvironment = buildChildEnvironment(options.env || process.env);
  const buildInfo = options.buildInfo || {version: "0.0.0", commit: "development", digest: "0".repeat(64)};
  const createTransport = options.createTransport || ((transportOptions) => new AcpTransport(transportOptions));
  const probeBinary = options.probeBinary || defaultProbeBinary;
  const verifyLinkedWorktree = options.verifyLinkedWorktree || defaultVerifyLinkedWorktree;
  const worktreeObserverFactory = resolveWorktreeObserverFactory(options);
  const randomId = options.randomId || randomUUID;
  const configuredNativeCanaryCwd = options.nativeCanaryCwd || null;
  const nativeTimeoutSeconds = Math.min(Math.max(Number(options.nativeTimeoutSeconds || 180), 30), 1800);
  const nativeContinuationProofFactory = typeof options.nativeContinuationProof === "function"
    ? options.nativeContinuationProof
    : null;
  const nativeWriterCanary = typeof options.nativeWriterCanary === "function"
    ? options.nativeWriterCanary
    : runNativeWriterCanary;
  const routeAdmission = typeof options.admitRoute === "function" ? options.admitRoute : null;
  const onAvailabilitySignal = typeof options.onAvailabilitySignal === "function"
    ? options.onAvailabilitySignal
    : null;
  const privateNativeCanaryPermit = Object.freeze({provider: PROVIDER});
  const clock = options.clock || DEFAULT_CLOCK;
  const sessions = new Map();
  const released = new Set();
  const availabilityReported = new Set();
  let providerVersion = options.providerVersion || "unknown";
  let provenNativeContinuation = null;
  let shutdownLatched = false;
  let shutdownPromise = null;

  async function admitPacketRoute(packet, {operation, method, phase, quotaReserveOverride = null}) {
    const evidence = inspectRouteEvidence(packet);
    if (evidence.legacy) return {admitted: true, legacy: true};
    if (!evidence.complete) {
      throw new GrokProviderError("Route evidence is partially bound; all three digests are required.", {
        kind: "configuration",
        code: "route_evidence_incomplete",
        method,
        parameterKeys: evidence.missing.map((key) => `packet.dispatch.${key}`)
      });
    }
    if (routeAdmission === null) {
      throw new GrokProviderError("No live RoutingEngine can verify this route evidence.", {
        kind: "configuration",
        code: "route_evidence_unavailable",
        method,
        parameterKeys: ["packet.dispatch"]
      });
    }
    try {
      return await routeAdmission({packet, phase, quotaReserveOverride});
    } catch (error) {
      const failure = new GrokProviderError(error?.message || "The frozen route evidence could not be admitted.", {
        kind: error?.kind === "configuration" ? "configuration" : "capability",
        code: error?.code || "route_evidence_unavailable",
        method,
        parameterKeys: error?.parameterKeys || ["packet.dispatch"],
        remediation: error?.remediation
      });
      if (error?.next_route && typeof error.next_route === "object") failure.next_route = structuredClone(error.next_route);
      throw failure;
    }
  }

  function assertExpectedRouteIdentity(admission, {operation, model, observedProviderVersion}) {
    if (admission?.legacy === true) return;
    const expected = admission?.expected_identity;
    if (expected?.provider === PROVIDER
      && expected?.model === model
      && typeof expected?.provider_version === "string"
      && expected.provider_version === observedProviderVersion) return;
    throw new GrokProviderError("The installed Grok identity does not match the frozen route decision.", {
      kind: "stale_activation",
      code: "route_provider_version_mismatch",
      method: "spawn",
      parameterKeys: ["packet.dispatch.route_decision_digest"],
      remediation: "Resolve a fresh route against the exact installed Grok identity before starting a new task."
    });
  }

  async function reportAvailability(session, errorOrSnapshot) {
    const failureReason = errorOrSnapshot?.failure_reason ?? errorOrSnapshot?.error?.failure_reason;
    if (onAvailabilitySignal === null || typeof failureReason !== "string" || availabilityReported.has(session.id)) return;
    availabilityReported.add(session.id);
    try {
      await onAvailabilitySignal({
        kind: "provider_availability",
        provider: PROVIDER,
        model: session.model,
        failure_reason: failureReason,
        route_decision_digest: session.routePacket?.dispatch?.route_decision_digest ?? null
      });
    } catch {
      // Cache-only availability evidence never changes the failed provider session.
    }
  }

  function adapterShutdownError() {
    return new GrokProviderError("The Grok adapter is permanently shut down.", {
      kind: "capability",
      code: "adapter_shutdown",
      remediation: "Create a new Grok provider instance before starting more work."
    });
  }

  function assertAdapterOpen() {
    if (shutdownLatched) throw adapterShutdownError();
  }

  async function resolveNativeContinuationProof(session, request) {
    if (!session.turnPolicy.allow_same_session_send) return null;
    const cachedProofMatches = provenNativeContinuation?.provider === PROVIDER
      && provenNativeContinuation?.provider_version === session.providerVersion
      && provenNativeContinuation?.model === session.model
      && provenNativeContinuation?.protocol === PROTOCOL
      && provenNativeContinuation?.same_session_send === true;
    const candidate = request?.[NATIVE_CANARY_PERMIT] === privateNativeCanaryPermit
      ? {
          provider: PROVIDER,
          provider_version: session.providerVersion,
          model: session.model,
          protocol: PROTOCOL,
          same_session_send: true
        }
      : cachedProofMatches
        ? provenNativeContinuation
        : nativeContinuationProofFactory === null
          ? null
        : await nativeContinuationProofFactory({
            provider: PROVIDER,
            provider_version: session.providerVersion,
            model: session.model,
            protocol: PROTOCOL
          });
    if (!candidate || typeof candidate !== "object") return null;
    if (candidate.provider !== PROVIDER
      || candidate.provider_version !== session.providerVersion
      || candidate.model !== session.model
      || candidate.protocol !== PROTOCOL
      || candidate.same_session_send !== true) {
      return null;
    }
    return Object.freeze({
      provider: PROVIDER,
      provider_version: session.providerVersion,
      model: session.model,
      protocol: PROTOCOL,
      same_session_send: true
    });
  }

  function getSession(request) {
    const id = assertText(request?.session_id, "session_id");
    const session = sessions.get(id);
    if (!session && released.has(id)) throw new GrokProviderError(`Released Grok session: ${id}`, {kind: "stale_activation", parameterKeys: ["session_id"]});
    if (!session) throw new GrokProviderError(`Unknown Grok session: ${id}`, {kind: "configuration", parameterKeys: ["session_id"]});
    return session;
  }

  async function validateSpawn(request) {
    const packet = request.packet || {};
    const packetEnvironment = packet.environment || {};
    const packetRepository = packet.repository || {};
    const packetOwnership = packet.ownership || {};
    const operation = assertText(request?.operation, "operation");
    if (operation !== "worker" && !READONLY_OPERATIONS.has(operation)) {
      throw new GrokProviderError(`Unsupported Grok operation: ${operation}`, {kind: "capability", parameterKeys: ["operation"]});
    }
    if (packetEnvironment.operation && packetEnvironment.operation !== operation) {
      throw new GrokProviderError("Task packet operation does not match the routed Grok operation.", {kind: "configuration", parameterKeys: ["packet", "environment", "operation"]});
    }
    const requestedProvider = request.provider || request.environment?.provider || packetEnvironment.provider;
    if (requestedProvider && requestedProvider !== PROVIDER) {
      throw new GrokProviderError("Provider identity does not match Grok.", {kind: "configuration", parameterKeys: ["provider"]});
    }
    const requestedModel = request.model || request.environment?.model || packetEnvironment.model;
    if (typeof requestedModel !== "string" || requestedModel.length === 0) {
      throw new GrokProviderError("An explicit exact Grok model is required; no model is inferred.", {
        kind: "configuration",
        parameterKeys: ["model"],
        remediation: `Request the exact configured model ${configuredModel}.`
      });
    }
    const privateCanary = request?.[NATIVE_CANARY_PERMIT] === privateNativeCanaryPermit;
    const routed = inspectRouteEvidence(packet).complete;
    if (requestedModel !== configuredModel && !privateCanary && !routed) {
      throw new GrokProviderError("Requested model does not match the configured Grok model; fallback is disabled.", {
        kind: "configuration",
        parameterKeys: ["model"],
        remediation: `Request the exact configured model ${configuredModel}.`
      });
    }
    const task = assertText(request.task || request.objective || packet.objective, "task");
    if (packet.worker_grants) {
      if (packet.worker_grants.allow_read !== true) {
        throw new GrokProviderError("The frozen packet must grant read access.", {kind: "permission", parameterKeys: ["packet.worker_grants.allow_read"]});
      }
      if (operation === "worker" && packet.worker_grants.allow_file_edits !== true) {
        throw new GrokProviderError("The frozen packet does not grant file edits.", {kind: "permission", parameterKeys: ["packet.worker_grants.allow_file_edits"]});
      }
      for (const key of ["allow_local_commit", "allow_merge", "allow_push", "allow_publish", "allow_deploy"]) {
        if (packet.worker_grants[key] !== false) {
          throw new GrokProviderError(`The frozen packet must keep ${key} false.`, {kind: "permission", parameterKeys: [`packet.worker_grants.${key}`]});
        }
      }
    }
    // Full-packet structural validation after grant checks so permission failures
    // stay typed as permission, while malformed packets fail closed as packet_invalid
    // before any probe or transport start.
    if (request.packet) {
      try {
        validateTaskPacket(request.packet);
      } catch (error) {
        throw new GrokProviderError(error?.message || "Invalid task packet.", {
          kind: "configuration",
          code: "packet_invalid",
          parameterKeys: ["packet"],
          remediation: "Correct the frozen task packet before starting Grok."
        });
      }
    }
    const requestedCwd = await absoluteDirectory(request.cwd || request.repository?.cwd || packetRepository.cwd, "cwd");
    let processCwd = requestedCwd;
    let worktree = null;
    let ownedPaths = [];
    if (operation === "worker") {
      if (request.confirm_write_scope !== true && request.confirmWriteScope !== true) {
        throw new GrokProviderError("confirm_write_scope must be true after explicit user authorization.", {
          kind: "permission",
          parameterKeys: ["confirm_write_scope"]
        });
      }
      worktree = await absoluteDirectory(request.worktree || request.repository?.worktree || packetRepository.worktree, "worktree");
      const linked = await verifyLinkedWorktree(worktree);
      if (!linked) throw new GrokProviderError("worktree must be a linked Git worktree, not the primary checkout.", {kind: "path_boundary", parameterKeys: ["worktree"]});
      const declaredOwnedPaths = request.owned_paths || request.ownership?.owned_paths || packetOwnership.owned_paths;
      await assertOwnedPaths(worktree, declaredOwnedPaths);
      ownedPaths = normalizeOwnedPaths(declaredOwnedPaths);
      processCwd = worktree;
    }
    return {operation, model: requestedModel, task, cwd: requestedCwd, processCwd, worktree, ownedPaths};
  }

  const provider = {
    async health({native = false, model, operation = "readonly" } = {}) {
      if (operation === "worker") {
        if (native !== true) {
          return {
            healthy: false,
            provider: PROVIDER,
            provider_version: providerVersion,
            model: typeof model === "string" && model.trim().length > 0 ? model.trim() : configuredModel,
            protocol: PROTOCOL,
            inherited_mcp_count: 0,
            injected_mcp_servers: [WORKER_REPO_MCP_NAME],
            candidate_kind: "external-provider",
            capabilities: routeCapabilities(),
            health_evidence: {cli_probe: "not_requested", native_canary: "not_requested", continuation_canary: "not_requested", worker_canary: "failed", proven_operations: []},
            error: "Native writer health requires native=true."
          };
        }
        const readonly = await provider.health({native: true, model, operation: "readonly"});
        readonly.health_evidence.worker_canary = "failed";
        if (readonly.healthy !== true || readonly.health_evidence.continuation_canary !== "passed") {
          readonly.healthy = false;
          return readonly;
        }
        const attestation = readonly.native_canary?.attestation;
        try {
          const writerProofInput = {
            provider: PROVIDER,
            model: attestation.model,
            providerVersion: readonly.provider_version,
            protocol: PROTOCOL,
            buildInfo: {
              version: attestation.plugin_version,
              commit: attestation.build_commit,
              digest: attestation.facade_digest
            },
            spawn: provider.spawn,
            poll: provider.poll,
            send: provider.send,
            close: provider.close,
            cancel: provider.cancel,
            timeoutSeconds: nativeTimeoutSeconds,
            clock
          };
          const candidateWriterProof = await nativeWriterCanary(writerProofInput);
          if (!verifyNativeWriterProof(candidateWriterProof, writerProofInput)) {
            throw Object.assign(new Error("The native writer canary returned an invalid proof."), {
              kind: "protocol", code: "native_writer_proof_invalid"
            });
          }
          const publicWriterProof = structuredClone(candidateWriterProof);
          if (!verifyNativeWriterProof(publicWriterProof, writerProofInput)) {
            throw Object.assign(new Error("The native writer proof changed during public projection."), {
              kind: "protocol", code: "native_writer_proof_invalid"
            });
          }
          readonly.writer_proof = Object.freeze(publicWriterProof);
          readonly.health_evidence.worker_canary = "passed";
          readonly.health_evidence.proven_operations = ["readonly", "worker"];
          return readonly;
        } catch (error) {
          readonly.healthy = false;
          delete readonly.writer_proof;
          readonly.writer_error = "The native Grok writer capability canary failed.";
          return readonly;
        }
      }
      if (operation !== "readonly") {
        return {
          healthy: false,
          provider: PROVIDER,
          provider_version: providerVersion,
          model: configuredModel,
          protocol: PROTOCOL,
          inherited_mcp_count: 0,
          injected_mcp_servers: [WORKER_REPO_MCP_NAME],
          candidate_kind: "external-provider",
          capabilities: routeCapabilities(),
          health_evidence: {cli_probe: "not_requested", native_canary: "not_requested", continuation_canary: "not_requested", proven_operations: []},
          error: "Native health operation must be readonly or worker."
        };
      }
      let started = null;
      let fixture = null;
      const healthEvidence = {
        cli_probe: "failed",
        native_canary: native ? "failed" : "not_requested",
        continuation_canary: native ? "failed" : "not_requested",
        proven_operations: []
      };
      try {
        const observed = await probeBinary(binary);
        providerVersion = clean(observed?.version || providerVersion, 500);
        healthEvidence.cli_probe = "passed";
        const canaryModel = typeof model === "string" && model.trim().length > 0 ? model.trim() : configuredModel;
        const report = {
          healthy: true,
          provider: PROVIDER,
          provider_version: providerVersion,
          model: canaryModel,
          protocol: PROTOCOL,
          inherited_mcp_count: 0,
          injected_mcp_servers: [WORKER_REPO_MCP_NAME],
          candidate_kind: "external-provider",
          capabilities: routeCapabilities(),
          health_evidence: healthEvidence
        };
        if (native) {
          // A fresh explicit native canary supersedes any older mutable proof.
          provenNativeContinuation = null;
          fixture = configuredNativeCanaryCwd === null ? await createNativeCanaryFixture("codex-agent-team-grok-") : null;
          const nativeCanaryCwd = fixture?.cwd || configuredNativeCanaryCwd;
          const configuredCanaryDigest = fixture === null ? await captureDirectoryDigest(nativeCanaryCwd) : null;
          const canaryUnchanged = async () => fixture
            ? fixture.verifyUnchanged()
            : (await captureDirectoryDigest(nativeCanaryCwd)) === configuredCanaryDigest;
          started = await provider.spawn({
            [NATIVE_CANARY_PERMIT]: privateNativeCanaryPermit,
            operation: "readonly",
            packet: buildNativeContinuationCanaryPacket({
              provider: PROVIDER,
              model: canaryModel,
              cwd: nativeCanaryCwd,
              timeoutSeconds: nativeTimeoutSeconds,
              firstMarker: NATIVE_CANARY_MARKER,
              secondMarker: NATIVE_CONTINUATION_MARKER
            })
          });
          const deadline = clock.now() + nativeTimeoutSeconds * 1000;
          let snapshot = started;
          while (!snapshot.terminal && snapshot.turn?.state !== "awaiting_input" && clock.now() < deadline) {
            await new Promise((resolvePromise) => clock.setTimeout(resolvePromise, 25));
            snapshot = await provider.poll({session_id: started.session_id});
          }
          if (!snapshot.terminal && snapshot.turn?.state !== "awaiting_input") {
            await provider.cancel({session_id: started.session_id});
            throw new GrokProviderError("Native Grok canary timed out.", {kind: "timeout", method: "session/prompt"});
          }
          report.native_canary = snapshot;
          const exactAttestation = snapshot.attestation?.provider === PROVIDER
            && snapshot.attestation?.provider_version === report.provider_version
            && snapshot.attestation?.model === canaryModel
            && snapshot.attestation?.protocol === PROTOCOL
            && snapshot.attestation?.inherited_mcp_count === 0
            && typeof snapshot.attestation?.provider_version === "string"
            && snapshot.attestation.provider_version.length > 0;
          if (snapshot.status !== "running"
            || snapshot.turn?.state !== "awaiting_input"
            || !validNativeCanaryBoundary(snapshot, NATIVE_CANARY_MARKER, NATIVE_CONTINUATION_MARKER)
            || !exactAttestation) {
            throw new GrokProviderError("Native Grok canary did not complete successfully.", {kind: "provider", method: "session/prompt"});
          }
          if (!(await canaryUnchanged())) {
            throw new GrokProviderError("Native Grok canary modified its read-only fixture.", {kind: "path_boundary", method: "health"});
          }
          healthEvidence.native_canary = "passed";
          healthEvidence.proven_operations = ["readonly"];
          try {
            snapshot = await provider.send({
              session_id: started.session_id,
              message: `Read no files. Reply with exactly ${NATIVE_CONTINUATION_MARKER}.`
            });
            while (!snapshot.terminal && snapshot.turn?.state !== "awaiting_input" && clock.now() < deadline) {
              await new Promise((resolvePromise) => clock.setTimeout(resolvePromise, 25));
              snapshot = await provider.poll({session_id: started.session_id});
            }
            if (!snapshot.terminal && snapshot.turn?.state !== "awaiting_input") {
              snapshot = await provider.cancel({session_id: started.session_id});
            }
            report.continuation_canary = snapshot;
            const unchanged = await canaryUnchanged();
            const sameSession = snapshot.session_id === report.native_canary.session_id;
            const continuationIdentityExact = snapshot.attestation?.provider === PROVIDER
              && snapshot.attestation?.provider_version === report.provider_version
              && snapshot.attestation?.model === canaryModel
              && snapshot.attestation?.protocol === PROTOCOL
              && snapshot.attestation?.inherited_mcp_count === 0;
            if (snapshot.status === "running"
              && snapshot.turn?.state === "awaiting_input"
              && validNativeCanaryBoundary(snapshot, NATIVE_CONTINUATION_MARKER, NATIVE_CANARY_MARKER)
              && sameSession
              && unchanged
              && continuationIdentityExact) {
              const finalSnapshot = await provider.close({session_id: started.session_id});
              report.continuation_canary = finalSnapshot;
              const unchangedAfterClose = await canaryUnchanged();
              const finalIdentityExact = finalSnapshot.session_id === started.session_id
                && finalSnapshot.attestation?.provider === PROVIDER
                && finalSnapshot.attestation?.provider_version === report.provider_version
                && finalSnapshot.attestation?.model === canaryModel
                && finalSnapshot.attestation?.protocol === PROTOCOL
                && finalSnapshot.attestation?.inherited_mcp_count === 0;
              const gracefullyClosed = finalSnapshot.status === "completed"
                && finalSnapshot.provider_status === "completed"
                && finalSnapshot.terminal === true
                && finalSnapshot.continuable === false
                && finalSnapshot.error === null
                && finalSnapshot.turn?.state === "final"
                && validNativeCanaryBoundary(finalSnapshot, NATIVE_CONTINUATION_MARKER, NATIVE_CANARY_MARKER);
              if (!gracefullyClosed || !finalIdentityExact || !unchangedAfterClose) {
                report.continuation_error = finalSnapshot.error?.message
                  ?? (unchangedAfterClose
                    ? "Native Grok continuation close did not prove process quiescence."
                    : "Native Grok continuation canary modified its read-only fixture during close.");
                return report;
              }
              healthEvidence.continuation_canary = "passed";
              report.capabilities = routeCapabilities(true);
              provenNativeContinuation = Object.freeze({
                provider: PROVIDER,
                provider_version: finalSnapshot.attestation.provider_version,
                model: finalSnapshot.attestation.model,
                protocol: finalSnapshot.attestation.protocol,
                same_session_send: true
              });
              report.continuation_proof = provenNativeContinuation;
            } else {
              report.continuation_error = unchanged
                ? "Native Grok continuation canary did not prove same-session send."
                : "Native Grok continuation canary modified its read-only fixture.";
            }
          } catch (error) {
            report.continuation_error = typedError(error, {kind: "provider", method: "session/prompt"}).message;
          }
        }
        return report;
      } catch (error) {
        return {
          healthy: false,
          provider: PROVIDER,
          provider_version: providerVersion,
          model: configuredModel,
          protocol: PROTOCOL,
          inherited_mcp_count: 0,
          injected_mcp_servers: [WORKER_REPO_MCP_NAME],
          candidate_kind: "external-provider",
          capabilities: routeCapabilities(),
          health_evidence: healthEvidence,
          error: typedError(error, {kind: "configuration"}).message
        };
      } finally {
        if (typeof started?.session_id === "string" && sessions.has(started.session_id)) {
          const retained = sessions.get(started.session_id);
          if (!terminalStatus(retained.status)) await provider.cancel({session_id: started.session_id}).catch(() => {});
          if (sessions.has(started.session_id)) await provider.close({session_id: started.session_id}).catch(() => {});
        }
        await fixture?.cleanup().catch(() => {});
      }
    },

    async spawn(request) {
      assertAdapterOpen();
      const validated = await validateSpawn(request || {});
      const admission = await admitPacketRoute(request?.packet, {
        operation: validated.operation,
        method: "spawn",
        phase: "spawn",
        quotaReserveOverride: request?.quotaReserveOverride ?? request?.quota_reserve_override ?? null
      });
      assertAdapterOpen();
      try {
        const observed = await probeBinary(binary);
        const exactObservedVersion = typeof observed?.version === "string" && observed.version.trim().length > 0
          ? clean(observed.version.trim(), 500)
          : null;
        if (exactObservedVersion === null) {
          throw new GrokProviderError("The Grok identity probe did not return an exact version.", {
            kind: "configuration",
            code: "provider_version_unavailable",
            method: "spawn"
          });
        }
        providerVersion = exactObservedVersion;
      } catch (error) {
        throw typedError(error, {kind: "configuration", remediation: "Install and authenticate the exact official Grok CLI build."});
      }
      assertExpectedRouteIdentity(admission, {
        operation: validated.operation,
        model: validated.model,
        observedProviderVersion: providerVersion
      });
      assertAdapterOpen();
      const id = randomId();
      const timeoutSeconds = Math.min(Math.max(Number(request.timeout_seconds || request.packet?.budget?.timeout_seconds || 600), 30), 1800);
      const runtimeLimits = resolvePacketRuntimeLimits(request.packet);
      const turnPolicy = resolveTurnPolicy(request.packet);
      let session;
      const transport = createTransport({permissionPolicy: (params) => decidePermission(session, params)});
      let observer = null;
      if (validated.operation === "worker") {
        try {
          observer = worktreeObserverFactory({worktree: validated.worktree, ownedPaths: validated.ownedPaths});
          if (!observer || typeof observer.captureBaseline !== "function" || typeof observer.captureStableFinal !== "function") {
            throw new GrokProviderError("Invalid worktree observer.", {
              kind: "configuration",
              code: "observation_unavailable",
              method: "spawn"
            });
          }
          await observer.captureBaseline();
        } catch (error) {
          throw typedError(error, {
            kind: "configuration",
            method: "spawn",
            remediation: "Restore Git worktree observation before starting a packet-bound worker."
          });
        }
      }
      session = {
        id,
        ...validated,
        buildInfo,
        providerVersion,
        transport,
        observer,
        observationPromise: null,
        finalizationPromise: null,
        finalizationError: null,
        finalizing: false,
        conclusion: null,
        cancelSent: false,
        transportClosed: false,
        clock,
        deadlineAtMs: clock.now() + timeoutSeconds * 1000,
        deadlineTimer: null,
        core: createSessionCore({
          id,
          budgetMs: timeoutSeconds * 1000,
          maxWaitMs: runtimeLimits.max_wait_seconds * 1000,
          clock
        }),
        responseLimitBytes: runtimeLimits.response_bytes_max,
        turnPolicy,
        packetDigest: request.packet ? computePacketDigest(request.packet) : null,
        continuation: request.packet?.budget?.continuation ?? "poll",
        routePacket: request.packet ?? null,
        handoff: null,
        nativeSessionId: null,
        nativeContinuationProof: null,
        status: "starting",
        providerStatus: "starting",
        intakeStatus: validated.operation === "worker" ? "pending" : "not_applicable",
        accepted: false,
        violations: [],
        worktreeState: defaultWorktreeState(validated.operation),
        response: "",
        turnResponse: "",
        turnRecord: null,
        turnPromise: null,
        changedPaths: [],
        verificationEvidence: [],
        remainingRisks: [],
        error: null,
        pendingOutput: "",
        pendingOutputBytes: 0,
        outputBytes: 0,
        outputTimer: null,
        redactionCarry: "",
        redactingValue: false,
        redactionQuarantine: null,
        released: false
      };
      assertAdapterOpen();
      sessions.set(id, session);
      transport.onUpdate((update) => {
        if (session.released || session.finalizing
          || terminalStatus(session.providerStatus)
          || terminalStatus(session.status)) {
          return;
        }
        if (update?.sessionUpdate === "agent_message_chunk") {
          appendOutput(session, update.content?.text || "");
          return;
        }
        if (update?.sessionUpdate === "waiting_permission") {
          if (permissionProtocolError(session, update)) return;
          const advanced = setProviderStatus(session, "waiting_permission");
          if (session.turnPolicy.allow_same_session_send) {
            session.core.bump("turn_waiting_permission", {index: session.turnRecord.index});
            session.core.touchActivity({revisionAlreadyAdvanced: true});
          } else if (!advanced) session.core.touchActivity({revisionAlreadyAdvanced: false});
          return;
        }
        if (update?.sessionUpdate === "permission_allowed") {
          if (permissionProtocolError(session, update)) return;
          const advanced = setProviderStatus(session, "running");
          session.verificationEvidence.push({
            method: "session/request_permission",
            outcome: "allow_once",
            tool_call_id: update.toolCallId,
            reason: update.reason
          });
          if (session.turnPolicy.allow_same_session_send) {
            session.core.bump("turn_resumed", {index: session.turnRecord.index});
            session.core.touchActivity({revisionAlreadyAdvanced: true});
          } else if (!advanced) session.core.touchActivity({revisionAlreadyAdvanced: false});
          return;
        }
        if (update?.sessionUpdate === "permission_denied") {
          if (permissionProtocolError(session, update)) return;
          const error = new GrokProviderError("Grok requested permission outside the packet-bound policy.", {
            kind: "permission",
            method: "session/request_permission",
            remediation: "Narrow the task or update the frozen packet before starting a new session."
          });
          session.verificationEvidence.push({
            method: "session/request_permission",
            outcome: "denied",
            tool_call_id: update.toolCallId,
            reason: update.reason
          });
          failSession(session, error, {reason: "permission"});
        }
      });
      armSessionDeadline(session);
      try {
        const sandbox = validated.operation === "worker" ? "workspace" : "read-only";
        await transport.start({
          binary,
          args: ["--no-auto-update", "--sandbox", sandbox, "agent", "--model", validated.model, "--no-leader", "stdio"],
          cwd: validated.processCwd,
          env: childEnvironment
        });
        assertAdapterOpen();
        const initialized = await requestWithinDeadline(session, "initialize", {protocolVersion: 1, clientCapabilities: {}});
        assertAdapterOpen();
        const cachedToken = initialized?.authMethods?.find((method) => method.id === "cached_token");
        if (cachedToken) {
          await requestWithinDeadline(session, "authenticate", {methodId: "cached_token"});
          assertAdapterOpen();
        }
        const nativeSession = await requestWithinDeadline(session, "session/new", {
          cwd: validated.processCwd,
          mcpServers: acpRepoMcpServers(validated.processCwd, validated.operation === "worker"),
          _meta: {rules: validated.operation === "worker"
            ? "Work only in the confirmed linked worktree and owned paths. Do not commit, merge, push, publish, or deploy. Native subagents may be used only when they inherit this exact task packet, sandbox, and ownership boundary."
            : "Read only. Do not modify files, publish, or deploy. Native subagents may be used only when they inherit this exact task packet and read-only sandbox."}
        });
        assertAdapterOpen();
        if (!nativeSession?.sessionId) throw new GrokProviderError("Grok ACP did not return a sessionId.", {kind: "protocol", method: "session/new"});
        session.nativeSessionId = nativeSession.sessionId;
        session.providerVersion = transport.providerVersion || providerVersion;
        session.nativeContinuationProof = await resolveNativeContinuationProof(session, request);
        assertAdapterOpen();
        if (remainingDeadlineMs(session) === 0) {
          expireSessionDeadline(session);
          throw session.error;
        }
        startPromptTurn(session, taskBriefing(validated, request.packet));
        return createSnapshot(session);
      } catch (error) {
        const primaryError = session?.error ?? error;
        if (session) await reportAvailability(session, primaryError);
        sessions.delete(id);
        if (session) clearDeadlineTimer(session);
        if (session?.finalizationPromise) {
          await session.finalizationPromise.catch((finalizationError) => {
            session.finalizationError ??= typedError(finalizationError, {kind: "provider", method: "close"});
          });
        } else {
          try {
            await transport.close();
          } catch (closeError) {
            if (session) {
              session.finalizationError ??= typedError(closeError, {
                kind: "provider",
                code: "transport_error",
                method: "close"
              });
            }
          }
        }
        if (session) releaseSession(session);
        if (session) availabilityReported.delete(session.id);
        throw shutdownLatched
          ? adapterShutdownError()
          : typedError(primaryError, {kind: "protocol", method: primaryError?.method || "initialize"});
      }
    },

    async poll(request) {
      const session = getSession(request);
      const afterRevision = request?.after_revision ?? request?.afterRevision;
      const waitSeconds = request?.wait_seconds ?? request?.waitSeconds ?? 0;
      if (afterRevision === null || afterRevision === undefined) {
        await settleObservation(session);
        const snapshot = pollSnapshot(session);
        await reportAvailability(session, snapshot);
        return snapshot;
      }
      const waited = await session.core.waitForChange(afterRevision, Number(waitSeconds) * 1000);
      await settleObservation(session);
      const incremental = session.core.eventsSince(afterRevision);
      const snapshot = pollSnapshot(session, {
        compact: !incremental.reset_required,
        pollOutcome: waited.outcome,
        events: incremental.events,
        resetRequired: incremental.reset_required
      });
      await reportAvailability(session, snapshot);
      return snapshot;
    },

    async send(request) {
      assertAdapterOpen();
      const session = getSession(request);
      const message = validateFollowupMessage(request?.message, session.turnPolicy.followup_message_bytes_max);
      if (terminalStatus(session.providerStatus) || terminalStatus(session.status)
        || session.finalizing || session.conclusion !== null) {
        throw new GrokProviderError("This Grok session is terminal.", {
          kind: "capability",
          code: "terminal_session",
          parameterKeys: ["session_id"]
        });
      }
      if (!session.turnPolicy.allow_same_session_send) {
        throw new GrokProviderError("This Grok session did not request same-session continuation.", {
          kind: "capability",
          code: "continuation_not_requested",
          parameterKeys: ["session_id"]
        });
      }
      if (session.turnRecord?.state !== "awaiting_input") {
        throw new GrokProviderError("The current Grok turn is still active.", {
          kind: "capability",
          code: "turn_in_flight",
          parameterKeys: ["session_id"]
        });
      }
      if (!nativeContinuationAvailable(session)) {
        throw new GrokProviderError("The retained Grok transport cannot prove native continuation.", {
          kind: "capability",
          code: "continuation_unavailable",
          parameterKeys: ["session_id"]
        });
      }
      await admitPacketRoute(session.routePacket, {
        operation: session.operation,
        method: "send",
        phase: "send",
        quotaReserveOverride: request?.quotaReserveOverride ?? request?.quota_reserve_override ?? null
      });
      if (!startPromptTurn(session, message)) {
        await settleObservation(session);
        throw new GrokProviderError("The immutable Grok session deadline has elapsed.", {
          kind: "capability",
          code: "terminal_session",
          parameterKeys: ["session_id"]
        });
      }
      return createSnapshot(session);
    },

    async cancel(request) {
      const session = getSession(request);
      if (terminalStatus(session.providerStatus) || terminalStatus(session.status) || session.finalizing) {
        await settleObservation(session);
        return createSnapshot(session);
      }
      if (!claimConclusion(session, "cancel")) {
        await settleObservation(session);
        return createSnapshot(session);
      }
      session.error = null;
      setProviderStatus(session, "cancelled");
      beginFinalization(session);
      await settleObservation(session);
      const snapshot = createSnapshot(session);
      await reportAvailability(session, snapshot);
      return snapshot;
    },

    async close(request = null) {
      if (!request) {
        if (shutdownPromise !== null) return shutdownPromise;
        shutdownLatched = true;
        const retained = [...sessions.values()];
        shutdownPromise = (async () => {
          const outcomes = await Promise.all(retained.map(async (session) => {
            try {
              if (!terminalStatus(session.providerStatus) && !terminalStatus(session.status) && !session.finalizing) {
                if (claimConclusion(session, "shutdown")) {
                  session.error = null;
                  setProviderStatus(session, "cancelled");
                }
              }
              beginFinalization(session);
              await settleObservation(session);
              await reportAvailability(session, createSnapshot(session));
              return session.finalizationError;
            } catch (error) {
              return typedError(error, {kind: "provider", method: "close"});
            } finally {
              releaseSession(session);
              availabilityReported.delete(session.id);
              released.add(session.id);
            }
          }));
          sessions.clear();
          const failure = outcomes.find((outcome) => outcome !== null);
          if (failure) throw typedError(failure, {kind: "provider", method: "close"});
          return {closed: true};
        })();
        return shutdownPromise;
      }
      const session = getSession(request);
      if (!terminalStatus(session.status) && !terminalStatus(session.providerStatus)) {
        if (session.turnRecord?.state !== "awaiting_input") {
          throw new GrokProviderError("Only an awaiting-input boundary or terminal Grok session can be closed.", {
            kind: "capability",
            code: "session_busy",
            parameterKeys: ["session_id"]
          });
        }
        if (remainingDeadlineMs(session) === 0) {
          expireSessionDeadline(session);
        } else if (claimConclusion(session, "close")) {
          session.error = null;
          session.core.bump("session_concluding", {turn_index: session.turnRecord.index});
          session.core.touchActivity({revisionAlreadyAdvanced: true});
          setProviderStatus(session, "completed");
          beginFinalization(session);
        }
      }
      await settleObservation(session);
      const snapshot = createSnapshot(session);
      await reportAvailability(session, snapshot);
      releaseSession(session);
      sessions.delete(session.id);
      availabilityReported.delete(session.id);
      released.add(session.id);
      return snapshot;
    },

    async list() {
      const retained = [...sessions.values()];
      await Promise.all(retained.map((session) => settleObservation(session)));
      return {sessions: retained.map((session) => createSnapshot(session))};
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
