// Provider-local session state machine over the official stream-json protocol.
//
// Terminal state and continuation capability can never contradict each other:
// a terminal snapshot is always non-continuable, and this release never
// advertises continuation at all.
//
// Asynchronous failures never reject after spawn has resolved. They are
// recorded on the session and surface in the next snapshot as a terminal
// failed status carrying the same sanitized payload.

import { resolve } from "node:path";

import { baseToolName, STATUS } from "./constants.mjs";
import { buildErrorPayload, looksLikeAuthenticationFailure, redact, REMEDIATION, safeToken } from "./errors.mjs";
import { buildUserMessage } from "./invocation.mjs";

const MAX_LINE_LENGTH = 1_048_576;
const MAX_DIAGNOSTIC_LENGTH = 16_384;

export class ClaudeSession {
  #child;
  #stdoutBuffer = "";
  #diagnostics = "";
  #stdinClosed = false;
  #exitHandled = false;
  #timer = null;
  #allowedTools;

  constructor({ id, operation, attestation, allowedTools, child, timeoutSeconds }) {
    this.id = id;
    this.operation = operation;
    this.attestation = Object.freeze({ ...attestation });
    this.status = STATUS.STARTING;
    this.terminal = false;
    this.continuable = false;
    this.response = null;
    this.error = null;

    this.#child = child;
    this.#allowedTools = new Set(allowedTools.map(baseToolName).filter((name) => name.length > 0));
    this.#attach();
    this.#armBudget(timeoutSeconds);
  }

  /** Immutable snapshot validating against schemas/worker-result.schema.json. */
  snapshot() {
    const snapshot = {
      session_id: this.id,
      status: this.status,
      terminal: this.terminal,
      continuable: this.continuable,
      attestation: { ...this.attestation },
      changed_paths: [],
      verification_evidence: [],
      remaining_risks: [],
      error: this.error ?? null
    };
    if (typeof this.response === "string") {
      snapshot.response = this.response;
    }
    return snapshot;
  }

  /** Delivers a stream-json user turn to the provider child. */
  sendUserMessage(text) {
    this.#writeStdin(buildUserMessage(text));
  }

  /** Idempotent terminal cancellation. */
  cancel() {
    if (this.terminal) {
      return;
    }
    this.status = STATUS.CANCELLED;
    this.terminal = true;
    this.continuable = false;
    this.#stop({ kill: true });
  }

  /**
   * Marks retained state as released. Only valid once the session is terminal.
   * A child that has not yet reported its exit is signalled so releasing state
   * can never orphan a provider process.
   */
  release() {
    this.status = STATUS.CLOSED;
    this.terminal = true;
    this.continuable = false;
    this.#stop({ kill: true });
  }

  // -- wiring ------------------------------------------------------------

  #attach() {
    const child = this.#child;

    child.stdout?.on?.("data", (chunk) => this.#onStdout(chunk));
    child.stdout?.on?.("error", () => {});
    child.stderr?.on?.("data", (chunk) => this.#onDiagnostics(chunk));
    child.stderr?.on?.("error", () => {});
    child.stdin?.on?.("error", () => {});

    child.on?.("error", (error) => this.#onLaunchError(error));
    child.on?.("exit", (code, signal) => this.#onExit(code, signal));
    child.on?.("close", (code, signal) => this.#onExit(code, signal));
  }

  #armBudget(timeoutSeconds) {
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#fail({
        errorClass: "timeout",
        providerErrorCode: "budget_timeout",
        safeParameterKeys: ["packet.budget.timeout_seconds"],
        remediation: REMEDIATION.timeout,
        message: "The provider run exceeded the declared time budget."
      });
    }, timeoutSeconds * 1000);
    this.#timer.unref?.();
  }

  #writeStdin(payload) {
    if (this.#stdinClosed) {
      return;
    }
    const stdin = this.#child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      return;
    }
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // A closed pipe is reported through the exit path instead.
    }
  }

  #endStdin() {
    if (this.#stdinClosed) {
      return;
    }
    this.#stdinClosed = true;
    const stdin = this.#child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      return;
    }
    try {
      stdin.end();
    } catch {
      // Already closed.
    }
  }

  #stop({ kill }) {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#endStdin();
    if (kill && !this.#exitHandled) {
      try {
        this.#child.kill?.("SIGTERM");
      } catch {
        // The child is already gone.
      }
    }
  }

  // -- state transitions -------------------------------------------------

  #running() {
    if (this.terminal) {
      return;
    }
    this.status = STATUS.RUNNING;
  }

  #fail(options) {
    if (this.terminal) {
      return;
    }
    this.error = buildErrorPayload({ operation: this.operation, method: "spawn", ...options });
    this.status = STATUS.FAILED;
    this.terminal = true;
    this.continuable = false;
    this.#stop({ kill: true });
  }

  #complete(text) {
    if (this.terminal) {
      return;
    }
    this.response = redact(typeof text === "string" ? text : "");
    this.error = null;
    this.status = STATUS.COMPLETED;
    this.terminal = true;
    this.continuable = false;
    this.#stop({ kill: false });
  }

  // -- stream handling ---------------------------------------------------

  #onDiagnostics(chunk) {
    const text = typeof chunk === "string" ? chunk : String(chunk);
    this.#diagnostics = `${this.#diagnostics}${text}`.slice(-MAX_DIAGNOSTIC_LENGTH);
  }

  #onStdout(chunk) {
    if (this.terminal) {
      return;
    }
    this.#stdoutBuffer += typeof chunk === "string" ? chunk : String(chunk);

    let newlineIndex = this.#stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.#stdoutBuffer.slice(0, newlineIndex).trim();
      this.#stdoutBuffer = this.#stdoutBuffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        this.#onLine(line);
        if (this.terminal) {
          this.#stdoutBuffer = "";
          return;
        }
      }
      newlineIndex = this.#stdoutBuffer.indexOf("\n");
    }

    if (this.#stdoutBuffer.length > MAX_LINE_LENGTH) {
      this.#stdoutBuffer = "";
      this.#failProtocol("oversized_stream_json_line");
    }
  }

  #drain() {
    const remainder = this.#stdoutBuffer.trim();
    this.#stdoutBuffer = "";
    if (remainder.length > 0 && !this.terminal) {
      this.#onLine(remainder);
    }
  }

  #failProtocol(providerErrorCode, message = "The Claude Code CLI emitted output that is not valid stream-json.") {
    this.#fail({
      errorClass: "protocol",
      providerErrorCode,
      safeParameterKeys: ["packet.environment.provider"],
      remediation: REMEDIATION.malformed_stream,
      message
    });
  }

  #onLine(line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      this.#failProtocol("malformed_stream_json");
      return;
    }
    if (typeof event !== "object" || event === null || Array.isArray(event)) {
      this.#failProtocol("malformed_stream_json");
      return;
    }

    switch (event.type) {
      case "system":
        this.#onSystem(event);
        return;
      case "assistant":
      case "user":
      case "stream_event":
        this.#running();
        return;
      case "control_request":
        this.#onControlRequest(event);
        return;
      case "result":
        this.#onResult(event);
        return;
      default:
        this.#running();
    }
  }

  #onSystem(event) {
    if (event.subtype !== "init") {
      return;
    }

    const reportedModel = typeof event.model === "string" ? event.model : null;
    if (reportedModel !== null && reportedModel !== this.attestation.model) {
      this.#fail({
        errorClass: "protocol",
        providerErrorCode: "model_identity_mismatch",
        safeParameterKeys: ["packet.environment.model"],
        remediation: REMEDIATION.identity_mismatch,
        message: "The CLI session reports a different model than the requested identity."
      });
      return;
    }

    const reportedServers = Array.isArray(event.mcp_servers) ? event.mcp_servers : [];
    if (reportedServers.length > 0) {
      this.#fail({
        errorClass: "configuration",
        providerErrorCode: "inherited_mcp_servers",
        safeParameterKeys: ["packet.environment.provider"],
        remediation: REMEDIATION.inherited_mcp,
        message: "The CLI session reports inherited MCP servers; zero inherited servers are required."
      });
      return;
    }

    const reportedCwd = typeof event.cwd === "string" ? event.cwd : null;
    if (reportedCwd !== null && resolve(reportedCwd) !== resolve(this.attestation.cwd)) {
      this.#fail({
        errorClass: "protocol",
        providerErrorCode: "cwd_identity_mismatch",
        safeParameterKeys: ["packet.repository.cwd"],
        remediation: REMEDIATION.identity_mismatch,
        message: "The CLI session reports a different working directory than the requested identity."
      });
      return;
    }

    this.#running();
  }

  #onControlRequest(event) {
    const request = event.request;
    if (typeof request !== "object" || request === null || request.subtype !== "can_use_tool") {
      return;
    }

    const requestId = event.request_id;
    const toolName = baseToolName(request.tool_name);

    if (toolName.length === 0 || !this.#allowedTools.has(toolName)) {
      this.#respondToPermission(requestId, {
        behavior: "deny",
        message: "This tool is outside the explicit allowlist for this operation."
      });
      const named = safeToken(toolName);
      this.#fail({
        errorClass: "permission",
        providerErrorCode: "unexpected_permission_request",
        safeParameterKeys: ["operation", "packet.ownership.owned_paths"],
        remediation: REMEDIATION.permission,
        message: named === null
          ? "The CLI requested a tool outside the explicit allowlist."
          : `The CLI requested the tool ${named} outside the explicit allowlist.`
      });
      return;
    }

    this.#respondToPermission(requestId, {
      behavior: "allow",
      updatedInput: typeof request.input === "object" && request.input !== null ? request.input : {}
    });
    if (!this.terminal) {
      this.status = STATUS.WAITING_PERMISSION;
    }
  }

  #respondToPermission(requestId, response) {
    if (typeof requestId !== "string" || requestId.length === 0) {
      return;
    }
    this.#writeStdin({
      type: "control_response",
      response: { subtype: "success", request_id: requestId, response }
    });
  }

  #onResult(event) {
    const subtype = safeToken(event.subtype);
    const isError = event.is_error === true || (typeof event.subtype === "string" && event.subtype !== "success");

    if (!isError) {
      this.#complete(typeof event.result === "string" ? event.result : "");
      return;
    }

    const authenticationFailure = looksLikeAuthenticationFailure(
      `${typeof event.result === "string" ? event.result : ""}\n${this.#diagnostics}`
    );

    this.#fail({
      errorClass: authenticationFailure ? "authentication" : "provider",
      providerErrorCode: subtype ?? "error",
      safeParameterKeys: ["operation"],
      remediation: authenticationFailure ? REMEDIATION.authentication : REMEDIATION.provider_failure,
      message: authenticationFailure
        ? "The Claude Code CLI reported an authentication failure."
        : "The Claude Code CLI reported a failed run."
    });
  }

  #onLaunchError(error) {
    if (this.terminal) {
      return;
    }
    this.#fail({
      errorClass: "configuration",
      providerErrorCode: safeToken(error?.code),
      safeParameterKeys: ["cliPath"],
      remediation: REMEDIATION.cli_launch,
      message: "The official Claude Code CLI could not be launched."
    });
  }

  #onExit(code, signal) {
    if (this.#exitHandled) {
      return;
    }
    this.#exitHandled = true;

    this.#drain();

    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }

    if (this.terminal) {
      return;
    }

    if (code === 0) {
      this.#failProtocol(
        "missing_result_event",
        "The Claude Code CLI exited without emitting a stream-json result event."
      );
      return;
    }

    const authenticationFailure = looksLikeAuthenticationFailure(this.#diagnostics);
    const providerErrorCode =
      typeof code === "number" ? `exit_${code}` : safeToken(signal) === null ? "exit_unknown" : `signal_${signal}`;

    this.#fail({
      errorClass: authenticationFailure ? "authentication" : "provider",
      providerErrorCode,
      safeParameterKeys: ["operation"],
      remediation: authenticationFailure ? REMEDIATION.authentication : REMEDIATION.provider_failure,
      message: authenticationFailure
        ? "The Claude Code CLI reported an authentication failure."
        : "The Claude Code CLI exited with a non-zero status."
    });
  }
}
