// Provider-local session state machine over the official stream-json protocol.
//
// A provider result completes a turn, not necessarily the session. When the
// frozen packet requests same-session send, the first result becomes a turn
// boundary: the child, its stdin, and the immutable spawn-time deadline all
// survive it, and the session only terminalizes on close, cancel, failure,
// deadline expiry, adapter shutdown, or turn exhaustion. Terminal state and
// continuation capability can never contradict each other.
//
// Asynchronous failures never reject after spawn has resolved. They are
// recorded on the session and surface in the next snapshot as a terminal
// failed status carrying the same sanitized payload.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";

import { baseToolName, STATUS, SUBAGENT_TOOL_ALIASES } from "./constants.mjs";
import { buildErrorPayload, looksLikeAuthenticationFailure, redact, REMEDIATION, safeToken } from "./errors.mjs";
import { buildUserMessage } from "./invocation.mjs";
import {boundWorkerResult} from "../../contract/result.mjs";
import {createHandoff} from "../../contract/handoff.mjs";
import {createSessionCore, pollPayloadBytes} from "../../shared/session-core.mjs";
import {resolveTerminalIntake} from "../../contract/index.mjs";
import {FOLLOWUP_MESSAGE_BYTES_MAX} from "../../contract/constants.mjs";

const ONE_SHOT_TURN_POLICY = Object.freeze({
  continuation: "poll",
  allow_same_session_send: false,
  turns_max: 1,
  claude_subagent_max_turns: 8,
  followup_message_bytes_max: FOLLOWUP_MESSAGE_BYTES_MAX
});

const digestOf = (text) => createHash("sha256").update(Buffer.from(String(text ?? ""), "utf8")).digest("hex");

const MAX_LINE_LENGTH = 1_048_576;
const MAX_DIAGNOSTIC_LENGTH = 16_384;
const WRITE_PATH_KEYS = Object.freeze({
  Write: ["file_path"],
  Edit: ["file_path"],
  NotebookEdit: ["notebook_path"]
});
const READ_PATH_KEYS = Object.freeze({
  Read: ["file_path"],
  Glob: ["path"],
  Grep: ["path"]
});
const NATIVE_SUBAGENT_CAPABILITY = "native-subagent";
const identityToolName = (tool) => {
  const name = baseToolName(tool);
  return SUBAGENT_TOOL_ALIASES.includes(name) ? NATIVE_SUBAGENT_CAPABILITY : name;
};

function canonicalizePathSync(path) {
  const tail = [];
  let cursor = resolve(path);
  while (true) {
    try {
      return resolve(realpathSync(cursor), ...tail.reverse());
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const parent = dirname(cursor);
      if (parent === cursor) return resolve(path);
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
}

function pathIsWithin(root, candidate) {
  const boundary = relative(root, candidate);
  return boundary === "" || (!boundary.startsWith("..") && !isAbsolute(boundary));
}

export class ClaudeSession {
  #child;
  #stdoutBuffer = "";
  #diagnostics = "";
  #stdinClosed = false;
  #exitHandled = false;
  #timer = null;
  #killTimer = null;
  #terminationStarted = false;
  #allowedTools;
  #ownedRoots;
  #readRoot;
  #requiredAgentName;
  #requiredMcpServerNames;
  #observer;
  #observationPromise = null;
  #exitWaiters = new Set();
  #core;
  #packetDigest;
  #continuation;
  #responseLimitBytes;
  #handoff = null;
  #turnPolicy;
  #sendMode;
  #turnIndex = 0;
  #turnState = "open";
  #turnRequestDigest = null;
  #turnResponseDigest = null;
  #turnStopReason = null;
  #deadlineAt = Infinity;
  #terminalizationOwner = null;
  #concluding = false;
  #nativeSessionId = null;
  #identityAttested = false;
  #terminalWaiters = new Set();
  #clock;
  #released = false;

  constructor({ id, operation, attestation, allowedTools, child, timeoutSeconds, worktree, ownedPaths, requiredAgentName, requiredMcpServerNames = [], killGraceMs, observer = null, packetDigest = null, continuation = "poll", maxWaitSeconds = 30, responseLimitBytes = 64 * 1024, turnPolicy = null, clock }) {
    this.id = id;
    this.operation = operation;
    this.attestation = Object.freeze({ ...attestation });
    this.status = STATUS.STARTING;
    this.providerStatus = STATUS.STARTING;
    this.terminal = false;
    this.response = null;
    this.error = null;
    this.intakeStatus = operation === "worker" ? "pending" : "not_applicable";
    this.accepted = false;
    this.violations = [];
    this.changedPaths = [];
    this.verificationEvidence = [];
    this.remainingRisks = [];
    this.worktreeState = operation === "worker" ? {
      observation: "pending",
      disposition: "not_applicable",
      quarantined: false,
      recovery_required: false,
      baseline_digest: null,
      final_digest: null
    } : {
      observation: "not_applicable",
      disposition: "not_applicable",
      quarantined: false,
      recovery_required: false,
      baseline_digest: null,
      final_digest: null
    };

    this.#child = child;
    this.#allowedTools = new Set(allowedTools.map(baseToolName).filter((name) => name.length > 0));
    this.#ownedRoots = worktree
      ? ownedPaths.map((ownedPath) => canonicalizePathSync(resolve(worktree, ownedPath)))
      : [];
    this.#readRoot = canonicalizePathSync(attestation.cwd);
    this.#requiredAgentName = requiredAgentName;
    this.#requiredMcpServerNames = new Set(requiredMcpServerNames);
    this.#observer = observer;
    this.#clock = clock;
    this.#core = createSessionCore({
      id,
      budgetMs: Math.max(0, Number(timeoutSeconds) || 0) * 1000,
      maxWaitMs: Math.max(0, Number(maxWaitSeconds) || 0) * 1000,
      clock
    });
    this.#packetDigest = packetDigest;
    this.#continuation = continuation;
    this.#responseLimitBytes = Math.max(0, Number(responseLimitBytes) || 0);
    this.#turnPolicy = Object.freeze({...ONE_SHOT_TURN_POLICY, ...(turnPolicy ?? {})});
    this.#sendMode = this.#turnPolicy.allow_same_session_send === true;
    this.killGraceMs = killGraceMs;
    this.#attach();
    this.#armBudget(timeoutSeconds);
  }

  /** The frozen packet-derived turn policy; it never changes between turns. */
  get turnPolicy() {
    return this.#turnPolicy;
  }

  /** "open" while a turn is in flight, "awaiting_input" at a boundary. */
  get turnState() {
    return this.#turnState;
  }

  /**
   * A turn boundary only accepts another turn while the exact native identity
   * is attested and the same child still owns an open stdin.
   */
  get nativeContinuationProven() {
    return this.#identityAttested && !this.#exitHandled && this.#stdinReady();
  }

  /**
   * Session and provider status, turn state, static send eligibility, native
   * proof, remaining turns, and remaining deadline must all hold at once.
   */
  get continuable() {
    return !this.terminal
      && this.#sendMode
      && this.status === STATUS.RUNNING
      && this.providerStatus === STATUS.RUNNING
      && this.#turnState === "awaiting_input"
      && this.nativeContinuationProven
      && this.#turnsRemaining() >= 1
      && this.#deadlineRemainingMs() > 0;
  }

  /** Immutable snapshot validating against schemas/worker-result.schema.json. */
  snapshot({compact = false, pollOutcome = null, events = null, resetRequired = false, includeHandoff = true} = {}) {
    const snapshot = {
      session_id: this.id,
      status: this.status,
      revision: this.#core.revision,
      provider_status: this.providerStatus,
      intake_status: this.intakeStatus,
      accepted: this.accepted,
      violations: structuredClone(this.violations),
      terminal: this.terminal,
      continuable: this.continuable,
      attestation: { ...this.attestation },
      changed_paths: compact ? [] : [...this.changedPaths],
      worktree_state: structuredClone(this.worktreeState),
      verification_evidence: compact ? [] : structuredClone(this.verificationEvidence),
      remaining_risks: compact ? [] : [...this.remainingRisks],
      timings: this.#core.timings,
      overhead: this.#core.overhead,
      error: this.error ?? null
    };
    if (this.#sendMode && this.#turnIndex >= 1) {
      snapshot.turn = this.#turnSnapshot();
    }
    if (!compact && typeof this.response === "string") {
      snapshot.response = this.response;
    }
    if (pollOutcome !== null) {
      snapshot.poll_outcome = pollOutcome;
      snapshot.events = structuredClone(events ?? []);
      snapshot.reset_required = resetRequired;
    }
    if (includeHandoff && this.#handoff !== null) snapshot.handoff = structuredClone(this.#handoff);
    return boundWorkerResult(snapshot, {responseLimitBytes: this.#responseLimitBytes});
  }

  async poll({afterRevision = null, waitMs = 0} = {}) {
    this.enforceDeadline();
    if (afterRevision === null || afterRevision === undefined) {
      await this.#settleObservation();
      return this.#pollSnapshot();
    }
    const waited = await this.#core.waitForChange(afterRevision, waitMs);
    this.enforceDeadline();
    await this.#settleObservation();
    const incremental = this.#core.eventsSince(afterRevision);
    return this.#pollSnapshot({
      compact: !incremental.reset_required,
      pollOutcome: waited.outcome,
      events: incremental.events,
      resetRequired: incremental.reset_required
    });
  }

  #pollSnapshot(options = {}) {
    const snapshot = this.snapshot(options);
    this.#core.recordPollResult({bytesReturned: pollPayloadBytes(snapshot)});
    return this.snapshot(options);
  }

  /**
   * Opens the next turn and delivers exactly one stream-json user message.
   *
   * Turn bookkeeping runs to completion before the write, so two concurrent
   * callers can never both observe an idle boundary and both write.
   */
  beginTurn(text) {
    if (!this.#stdinReady()) {
      this.#failStdinTransport("stdin_unavailable");
      return false;
    }
    const message = String(text ?? "");
    this.#turnIndex += 1;
    this.#turnState = "open";
    this.#turnRequestDigest = digestOf(message);
    this.#turnResponseDigest = null;
    this.#turnStopReason = null;
    if (this.#sendMode) {
      this.#core.bump("turn_started", {
        index: this.#turnIndex,
        request_sha256: this.#turnRequestDigest,
        turns_remaining: this.#turnsRemaining()
      });
    }
    return this.#writeStdin(buildUserMessage(message));
  }

  /**
   * Terminalizes as budget_timeout when the immutable spawn-time deadline has
   * passed. Awaiting input consumes the same deadline as active work.
   *
   * @returns {boolean} true when this call is the one that terminalized.
   */
  enforceDeadline() {
    if (this.terminal || this.#concluding) return false;
    if (this.#clock.now() < this.#deadlineAt) return false;
    return this.#failBudgetTimeout();
  }

  /**
   * Concludes a session from an idle turn boundary: no further turn is
   * accepted, the native transport is ended, bounded quiescence is awaited,
   * and finalization runs exactly once.
   */
  async closeGracefully() {
    if (this.terminal || this.enforceDeadline() || !this.#claimTerminalization("close")) {
      await this.#waitForTerminalization();
      await this.#settleObservation();
      return false;
    }
    this.#concluding = true;
    this.#core.bump("session_concluding", {index: this.#turnIndex});
    this.#clearBudgetTimer();
    this.#endStdin();
    let quiescent = await this.#waitForChildExit();
    if (!quiescent) {
      this.#stop({ kill: true });
      quiescent = await this.#waitForChildExit();
    }
    this.#turnState = "final";
    this.#setProviderStatus(STATUS.COMPLETED);
    this.#stop({ kill: false });
    this.#beginFinalObservation();
    await this.#settleObservation();
    return true;
  }

  /** Idempotent terminal cancellation. */
  async cancel({owner = "cancel"} = {}) {
    if (this.terminal) {
      await this.#settleObservation();
      return false;
    }
    if (!this.#claimTerminalization(owner)) {
      await this.#waitForTerminalization();
      await this.#settleObservation();
      return false;
    }
    this.accepted = false;
    this.#turnState = "final";
    this.#setProviderStatus(STATUS.CANCELLED);
    this.#stop({ kill: true });
    this.#beginFinalObservation();
    await this.#settleObservation();
    return true;
  }

  /** Adapter shutdown is cancellation with a distinct atomic owner. */
  async shutdown() {
    return this.cancel({owner: "shutdown"});
  }

  /**
   * Marks retained state as released. Only valid once the session is terminal.
   * A child that has not yet reported its exit is signalled so releasing state
   * can never orphan a provider process.
   */
  release() {
    if (this.#released) return;
    this.#stop({ kill: true });
    this.#released = true;
    this.#core.release();
  }

  // -- wiring ------------------------------------------------------------

  #attach() {
    const child = this.#child;

    child.stdout?.on?.("data", (chunk) => this.#onStdout(chunk));
    child.stdout?.on?.("error", () => {});
    child.stderr?.on?.("data", (chunk) => this.#onDiagnostics(chunk));
    child.stderr?.on?.("error", () => {});
    child.stdin?.on?.("error", (error) => this.#failStdinTransport("stdin_transport_error", error));

    child.on?.("error", (error) => this.#onLaunchError(error));
    child.on?.("exit", (code, signal) => this.#onExit(code, signal));
    child.on?.("close", (code, signal) => this.#onExit(code, signal));
  }

  /**
   * The deadline is frozen at spawn. No turn, activity, permission, or
   * boundary ever extends it, so it is stored on the injected monotonic clock
   * and the timer is only its wake-up.
   */
  #armBudget(timeoutSeconds) {
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      return;
    }
    this.#deadlineAt = this.#clock.now() + timeoutSeconds * 1000;
    this.#timer = this.#clock.setTimeout(() => this.enforceDeadline(), timeoutSeconds * 1000);
    this.#timer.unref?.();
  }

  #deadlineRemainingMs() {
    return this.#deadlineAt === Infinity ? Infinity : this.#deadlineAt - this.#clock.now();
  }

  #clearBudgetTimer() {
    if (this.#timer !== null) {
      this.#clock.clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  /**
   * Every terminal cause shares one gate, so close, deadline, result, cancel,
   * shutdown, and failure can never overwrite the winner or rerun finalization.
   */
  #claimTerminalization(owner) {
    if (this.#terminalizationOwner !== null) return false;
    this.#terminalizationOwner = owner;
    return true;
  }

  async #waitForTerminalization() {
    if (this.terminal) return;
    await new Promise((resolveWaiter) => {
      this.#terminalWaiters.add(resolveWaiter);
      if (this.terminal) {
        this.#terminalWaiters.delete(resolveWaiter);
        resolveWaiter();
      }
    });
  }

  #failBudgetTimeout() {
    return this.#fail({
      terminalOwner: "deadline",
      errorClass: "timeout",
      providerErrorCode: "budget_timeout",
      safeParameterKeys: ["packet.budget.timeout_seconds"],
      remediation: REMEDIATION.timeout,
      message: "The provider run exceeded the declared time budget."
    });
  }

  #turnsRemaining() {
    if (this.terminal || this.#turnState === "final") return 0;
    return Math.max(0, this.#turnPolicy.turns_max - this.#turnIndex);
  }

  #turnSnapshot() {
    return {
      index: this.#turnIndex,
      state: this.#turnState,
      request_sha256: this.#turnRequestDigest,
      response_sha256: this.#turnState === "open" ? null : this.#turnResponseDigest,
      stop_reason: this.#turnStopReason,
      turns_remaining: this.#turnsRemaining()
    };
  }

  #stdinReady() {
    const stdin = this.#child.stdin;
    return !this.#stdinClosed
      && stdin !== null
      && typeof stdin === "object"
      && stdin.destroyed !== true
      && stdin.writableEnded !== true
      && stdin.writableFinished !== true
      && stdin.writable !== false;
  }

  #writeStdin(payload) {
    if (!this.#stdinReady()) {
      this.#failStdinTransport("stdin_unavailable");
      return false;
    }
    const stdin = this.#child.stdin;
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
    } catch (error) {
      this.#failStdinTransport("stdin_transport_error", error);
      return false;
    }
    if (!this.#stdinReady()) {
      this.#failStdinTransport("stdin_unavailable_after_write");
      return false;
    }
    return true;
  }

  #failStdinTransport(providerErrorCode, error = null) {
    this.#fail({
      terminalOwner: "failure",
      errorClass: "protocol",
      providerErrorCode,
      diagnosticText: safeToken(error?.code),
      safeParameterKeys: ["packet.environment.provider"],
      remediation: REMEDIATION.malformed_stream,
      message: "The Claude Code stdin transport could not accept the active stream-json turn."
    });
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
      this.#clock.clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#endStdin();
    if (kill && !this.#exitHandled && !this.#terminationStarted) {
      this.#terminationStarted = true;
      try {
        this.#child.kill?.("SIGTERM");
      } catch {
        // The child is already gone.
      }
      if (this.#killTimer === null) {
        this.#killTimer = this.#clock.setTimeout(() => {
          if (this.#exitHandled) return;
          try {
            this.#child.kill?.("SIGKILL");
          } catch {
            // The child exited during escalation.
          }
        }, this.killGraceMs);
        this.#killTimer.unref?.();
      }
    }
  }

  // -- state transitions -------------------------------------------------

  #running() {
    if (this.terminal) {
      return false;
    }
    const resumed = this.providerStatus === STATUS.WAITING_PERMISSION;
    const changed = this.providerStatus !== STATUS.RUNNING;
    this.#setProviderStatus(STATUS.RUNNING);
    if (resumed && this.#sendMode) {
      this.#core.bump("turn_resumed", {index: this.#turnIndex});
    }
    return changed;
  }

  #fail({terminalOwner = "failure", ...options}) {
    if (this.terminal || !this.#claimTerminalization(terminalOwner)) return false;
    this.error = buildErrorPayload({ operation: this.operation, method: "spawn", ...options });
    this.#turnState = "final";
    this.#setProviderStatus(STATUS.FAILED);
    this.#stop({ kill: true });
    this.#beginFinalObservation();
    return true;
  }

  /**
   * Completes the current turn. Only the final turn of a session also
   * terminalizes it; every earlier turn stops at an idle boundary that keeps
   * the child, stdin, and pending worker intake alive.
   */
  #completeTurn(text, stopReason) {
    if (this.terminal || this.#concluding) {
      return;
    }
    const remaining = this.#sendMode ? Math.max(0, this.#turnPolicy.turns_max - this.#turnIndex) : 0;
    if (remaining === 0 && !this.#claimTerminalization("result")) return;
    this.response = redact(typeof text === "string" ? text : "");
    this.error = null;
    this.verificationEvidence.push({kind: "provider_result", method: "stream-json/result"});
    this.#turnResponseDigest = digestOf(this.response);
    this.#turnStopReason = stopReason;
    this.#core.bump("response", {available: true});

    if (this.#sendMode) {
      this.#turnState = remaining > 0 ? "awaiting_input" : "final";
      this.#core.bump("turn_completed", {
        index: this.#turnIndex,
        response_sha256: this.#turnResponseDigest,
        stop_reason: stopReason,
        turns_remaining: remaining
      });
    }
    if (remaining > 0) {
      this.#running();
      return;
    }
    this.#turnState = "final";
    this.#setProviderStatus(STATUS.COMPLETED);
    this.#stop({ kill: true });
    this.#beginFinalObservation();
  }

  #setProviderStatus(status) {
    if (this.providerStatus === status) return;
    this.providerStatus = status;
    if (this.intakeStatus !== "rejected") this.status = status;
    this.terminal = [STATUS.COMPLETED, STATUS.FAILED, STATUS.CANCELLED, STATUS.CLOSED].includes(status);
    if (this.terminal) this.#turnState = "final";
    this.#core.bump("status", {status});
    if (this.terminal) {
      for (const resolveWaiter of [...this.#terminalWaiters]) resolveWaiter();
      this.#terminalWaiters.clear();
    }
    if (this.operation !== "worker" && status === STATUS.COMPLETED) {
      this.accepted = true;
    }
  }

  async #waitForChildExit() {
    if (this.#exitHandled) return true;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (quiescent) => {
        if (settled) return;
        settled = true;
        this.#clock.clearTimeout(timer);
        this.#exitWaiters.delete(onExit);
        resolve(quiescent);
      };
      const onExit = () => finish(true);
      const timer = this.#clock.setTimeout(() => finish(false), Math.min(60_000, Math.max(2, this.killGraceMs * 2)));
      this.#exitWaiters.add(onExit);
      // JavaScript run-to-completion prevents an exit callback from
      // interleaving above, but keep the proof robust if registration later
      // gains an asynchronous seam.
      if (this.#exitHandled) onExit();
    });
  }

  #beginFinalObservation() {
    if (this.#observationPromise !== null) return;
    if (this.operation === "worker" && !this.#observer) {
      this.#observationPromise = Promise.resolve().then(() => this.#rejectObservation(
        "observation_unavailable",
        "Worktree observation is unavailable for this worker."
      ));
      return;
    }
    this.#observationPromise = this.#waitForChildExit()
      .then((quiescent) => {
        if (!quiescent) {
          if (this.operation === "worker") {
            return {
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
            };
          }
          if (this.providerStatus === STATUS.COMPLETED) {
            this.status = STATUS.FAILED;
            this.accepted = false;
            this.error = buildErrorPayload({
              errorClass: "provider",
              operation: this.operation,
              method: "result/finalize",
              providerErrorCode: "quiescence_unproved",
              safeParameterKeys: ["operation"],
              remediation: "Start a fresh bounded session after confirming the provider process has stopped.",
              message: "Provider process quiescence could not be proved."
            });
          }
          return null;
        }
        return this.operation === "worker" ? this.#observer.captureStableFinal() : null;
      })
      .then((observation) => observation === null ? undefined : this.#applyStableObservation(observation))
      .catch((error) => this.#rejectObservation(
        error?.code || "observation_failed",
        "Worktree observation failed; the worker result cannot be accepted."
      ));
  }

  #applyStableObservation(observation) {
    this.remainingRisks = Array.isArray(observation?.remaining_risks) ? observation.remaining_risks.map(String) : [];
    const stats = observation?.stats || {};
    this.#core.recordPollResult({
      observationMs: stats.observation_ms,
      hashedFiles: stats.hashed_files,
      hashedBytes: stats.hashed_bytes
    });
    this.verificationEvidence.push({
      method: "worktree-observer",
      observed_paths: observation?.changed_paths?.length ?? 0,
      hashed_files: Math.max(0, Number(stats.hashed_files) || 0),
      hashed_bytes: Math.max(0, Number(stats.hashed_bytes) || 0),
      observation: observation?.observation,
      snapshot_count: observation?.snapshot_count
    });

    const resolved = resolveTerminalIntake({
      operation: this.operation,
      providerStatus: this.providerStatus,
      observation
    });

    this.status = resolved.status;
    this.intakeStatus = resolved.intake_status;
    this.accepted = resolved.accepted;
    this.changedPaths = resolved.changed_paths;
    this.violations = resolved.violations;
    this.worktreeState = resolved.worktree_state;
    if (resolved.status === STATUS.FAILED && this.providerStatus === STATUS.COMPLETED && this.error === null) {
      this.error = buildErrorPayload({
        errorClass: "provider",
        operation: this.operation,
        method: "result/intake",
        providerErrorCode: safeToken(observation?.observation_error_code) ?? "observation_failed",
        safeParameterKeys: ["packet.ownership.owned_paths"],
        remediation: "Restore stable worktree observation before accepting provider output.",
        message: "Final worktree evidence could not be accepted safely."
      });
    }
    this.#core.bump("intake", {status: this.intakeStatus, accepted: this.accepted});
  }

  #rejectObservation(code, message) {
    const resolved = resolveTerminalIntake({
      operation: this.operation,
      providerStatus: this.providerStatus,
      observation: {
        observation: "failed",
        baseline_digest: null,
        final_digest: null,
        observation_error_code: safeToken(code)
      }
    });
    this.intakeStatus = resolved.intake_status;
    this.accepted = resolved.accepted;
    this.status = resolved.status;
    this.changedPaths = resolved.changed_paths;
    this.violations = [{code: String(code), message}, ...resolved.violations];
    this.worktreeState = resolved.worktree_state;
    this.verificationEvidence.push({
      method: "worktree-observer",
      observation: "failed",
      code: safeToken(code) ?? "observation_failed",
      snapshot_count: 0
    });
    this.error = buildErrorPayload({
      errorClass: "provider",
      operation: this.operation,
      method: "result/intake",
      providerErrorCode: safeToken(code),
      safeParameterKeys: ["packet.ownership.owned_paths"],
      remediation: "Restore worktree observation and start a new packet-bound worker.",
      message
    });
    this.#core.bump("intake", {status: "rejected", accepted: false});
  }

  async #settleObservation() {
    if (this.terminal) this.#beginFinalObservation();
    await this.#observationPromise;
    this.#ensureHandoff();
  }

  #ensureHandoff() {
    if (!this.terminal || this.#continuation !== "restart-with-handoff" || this.#handoff !== null) return;
    if (!/^[0-9a-f]{64}$/.test(this.#packetDigest || "")) return;
    this.#handoff = createHandoff({
      packetDigest: this.#packetDigest,
      snapshot: this.snapshot({includeHandoff: false})
    });
    this.#core.bump("handoff_ready", {available: true});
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
    if (this.#sendMode && this.#turnState !== "open") {
      this.#failProtocol(
        "event_outside_active_turn",
        "The Claude Code CLI emitted control or output outside an active turn."
      );
      return;
    }

    switch (event.type) {
      case "system":
        this.#onSystem(event);
        return;
      case "assistant":
      case "user":
      case "stream_event":
        this.#core.touchActivity({revisionAlreadyAdvanced: this.#running()});
        return;
      case "control_request":
        this.#onControlRequest(event);
        return;
      case "result":
        this.#onResult(event);
        return;
      default:
        this.#core.touchActivity({revisionAlreadyAdvanced: this.#running()});
    }
  }

  #onSystem(event) {
    if (event.subtype !== "init") {
      return;
    }

    const reportedModel = typeof event.model === "string" && event.model.length > 0 ? event.model : null;
    if (reportedModel !== this.attestation.model) {
      this.#fail({
        errorClass: "protocol",
        providerErrorCode: "model_identity_mismatch",
        safeParameterKeys: ["packet.environment.model"],
        remediation: REMEDIATION.identity_mismatch,
        message: "The CLI session reports a different model than the requested identity."
      });
      return;
    }

    const reportedServers = Array.isArray(event.mcp_servers) ? event.mcp_servers : null;
    const reportedServerNames = reportedServers === null ? [] : reportedServers
      .map((server) => typeof server === "string" ? server : server?.name)
      .filter((name) => typeof name === "string" && name.length > 0);
    const unexpectedServers = reportedServerNames.filter((name) => !this.#requiredMcpServerNames.has(name));
    const missingServers = [...this.#requiredMcpServerNames].filter((name) => !reportedServerNames.includes(name));
    if (
      reportedServers === null
      || reportedServerNames.length !== this.#requiredMcpServerNames.size
      || unexpectedServers.length > 0
      || missingServers.length > 0
    ) {
      this.#fail({
        errorClass: "protocol",
        providerErrorCode: unexpectedServers.length > 0 ? "inherited_mcp_servers" : "injected_mcp_server_missing",
        safeParameterKeys: ["packet.environment.provider"],
        remediation: REMEDIATION.inherited_mcp,
        message: "The CLI session MCP set does not exactly match the plugin-owned packet-bound server set."
      });
      return;
    }

    const reportedAgents = Array.isArray(event.agents)
      ? event.agents.map((agent) => typeof agent === "string" ? agent : agent?.name).filter(Boolean)
      : [];
    if (!reportedAgents.includes(this.#requiredAgentName)) {
      this.#fail({
        errorClass: "protocol",
        providerErrorCode: "scoped_agent_missing",
        safeParameterKeys: ["packet.environment.operation"],
        remediation: "Use a Claude Code invocation that preserves the explicit packet-bound --agents definition.",
        message: "The CLI session did not register the required packet-bound native subagent."
      });
      return;
    }

    const reportedCwd = typeof event.cwd === "string" && event.cwd.length > 0 ? event.cwd : null;
    if (reportedCwd === null || resolve(reportedCwd) !== resolve(this.attestation.cwd)) {
      this.#fail({
        errorClass: "protocol",
        providerErrorCode: "cwd_identity_mismatch",
        safeParameterKeys: ["packet.repository.cwd"],
        remediation: REMEDIATION.identity_mismatch,
        message: "The CLI session reports a different working directory than the requested identity."
      });
      return;
    }

    // Every repeated init is re-attested against the first native identity, so
    // a later turn can never be served by a silently rebound native session.
    const reportedSessionId = typeof event.session_id === "string" ? event.session_id : null;
    if (reportedSessionId === null || reportedSessionId.trim().length === 0) {
      this.#fail({
        errorClass: "protocol",
        providerErrorCode: "session_identity_missing",
        safeParameterKeys: ["packet.environment.provider"],
        remediation: REMEDIATION.identity_mismatch,
        message: "The CLI init event did not report a non-empty native session identity."
      });
      return;
    }
    if (this.#nativeSessionId === null) {
      this.#nativeSessionId = reportedSessionId;
    } else if (reportedSessionId !== null && reportedSessionId !== this.#nativeSessionId) {
      this.#fail({
        errorClass: "protocol",
        providerErrorCode: "session_identity_mismatch",
        safeParameterKeys: ["packet.environment.provider"],
        remediation: REMEDIATION.identity_mismatch,
        message: "The CLI reported a different native session identity after the session was established."
      });
      return;
    }

    const reportedTools = Array.isArray(event.tools)
      ? event.tools.map((tool) => typeof tool === "string" ? baseToolName(tool) : "")
      : [];
    const expectedTools = new Set([...this.#allowedTools].map(identityToolName));
    const toolSet = new Set(reportedTools.map(identityToolName));
    const reportedAliases = reportedTools.filter((tool) => SUBAGENT_TOOL_ALIASES.includes(tool));
    const expectedAliases = new Set([...this.#allowedTools].filter((tool) => SUBAGENT_TOOL_ALIASES.includes(tool)));
    const reportedOrdinaryTools = reportedTools.filter((tool) => !SUBAGENT_TOOL_ALIASES.includes(tool));
    const toolsMatch = Array.isArray(event.tools)
      && reportedTools.every((tool) => tool.length > 0)
      && reportedOrdinaryTools.length === new Set(reportedOrdinaryTools).size
      && reportedAliases.length === new Set(reportedAliases).size
      && (expectedAliases.size === 0
        ? reportedAliases.length === 0
        : reportedAliases.length > 0
          && reportedAliases.length <= expectedAliases.size
          && reportedAliases.every((tool) => expectedAliases.has(tool)))
      && toolSet.size === expectedTools.size
      && [...expectedTools].every((tool) => toolSet.has(tool));
    if (!toolsMatch) {
      this.#fail({
        errorClass: "protocol",
        providerErrorCode: "allowed_tools_identity_mismatch",
        safeParameterKeys: ["packet.environment.operation"],
        remediation: REMEDIATION.identity_mismatch,
        message: "The CLI init event did not report the exact packet-bound allowed tool set."
      });
      return;
    }

    this.#identityAttested = true;
    this.#core.touchActivity({revisionAlreadyAdvanced: this.#running()});
  }

  #onControlRequest(event) {
    const request = event.request;
    if (typeof request !== "object" || request === null || request.subtype !== "can_use_tool") {
      return;
    }

    const revisionBefore = this.#core.revision;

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
      this.#core.touchActivity({revisionAlreadyAdvanced: this.#core.revision > revisionBefore});
      return;
    }

    const requestedSubagent = typeof request.input === "object" && request.input !== null
      ? request.input.subagent_type
      : null;
    if (SUBAGENT_TOOL_ALIASES.includes(toolName) && requestedSubagent !== this.#requiredAgentName) {
      this.#respondToPermission(requestId, {
        behavior: "deny",
        message: "This subagent is outside the packet-bound agent identity."
      });
      this.#fail({
        errorClass: "permission",
        providerErrorCode: "unexpected_subagent_identity",
        safeParameterKeys: ["packet.environment.operation"],
        remediation: REMEDIATION.permission,
        message: "The CLI requested a subagent outside the packet-bound agent identity."
      });
      this.#core.touchActivity({revisionAlreadyAdvanced: this.#core.revision > revisionBefore});
      return;
    }

    if (!this.#writeRequestStaysOwned(toolName, request.input)) {
      this.#respondToPermission(requestId, {
        behavior: "deny",
        message: "This write request is outside the frozen owned paths."
      });
      this.#fail({
        errorClass: "path_boundary",
        providerErrorCode: "tool_input_escapes_owned_paths",
        safeParameterKeys: ["packet.ownership.owned_paths"],
        remediation: REMEDIATION.path_escape,
        message: "The CLI requested a write outside the frozen owned paths."
      });
      this.#core.touchActivity({revisionAlreadyAdvanced: this.#core.revision > revisionBefore});
      return;
    }

    if (!this.#readRequestStaysInCwd(toolName, request.input)) {
      this.#respondToPermission(requestId, {
        behavior: "deny",
        message: "This read request is outside the frozen repository cwd."
      });
      this.#fail({
        errorClass: "path_boundary",
        providerErrorCode: "tool_input_escapes_cwd",
        safeParameterKeys: ["packet.repository.cwd"],
        remediation: REMEDIATION.path_escape,
        message: "The CLI requested a file read outside the frozen repository cwd."
      });
      this.#core.touchActivity({revisionAlreadyAdvanced: this.#core.revision > revisionBefore});
      return;
    }

    this.#respondToPermission(requestId, {
      behavior: "allow",
      updatedInput: typeof request.input === "object" && request.input !== null ? request.input : {}
    });
    if (!this.terminal) {
      this.#setProviderStatus(STATUS.WAITING_PERMISSION);
      if (this.#sendMode) this.#core.bump("turn_waiting_permission", {index: this.#turnIndex});
    }
    this.#core.touchActivity({revisionAlreadyAdvanced: this.#core.revision > revisionBefore});
  }

  #writeRequestStaysOwned(toolName, input) {
    const pathKeys = WRITE_PATH_KEYS[toolName];
    if (!pathKeys) return true;
    if (!input || typeof input !== "object") return false;
    const candidates = pathKeys.map((key) => input[key]).filter((value) => typeof value === "string" && value.length > 0);
    if (candidates.length === 0 || this.#ownedRoots.length === 0) return false;
    return candidates.every((candidate) => {
      const absolute = isAbsolute(candidate) ? candidate : resolve(this.attestation.cwd, candidate);
      const canonical = canonicalizePathSync(absolute);
      return this.#ownedRoots.some((root) => pathIsWithin(root, canonical));
    });
  }

  #readRequestStaysInCwd(toolName, input) {
    const pathKeys = READ_PATH_KEYS[toolName];
    if (!pathKeys) return true;
    if (!input || typeof input !== "object") return toolName !== "Read";
    const candidates = pathKeys.map((key) => input[key]).filter((value) => typeof value === "string" && value.length > 0);
    if (candidates.length === 0) return toolName !== "Read";
    return candidates.every((candidate) => {
      const absolute = isAbsolute(candidate) ? candidate : resolve(this.attestation.cwd, candidate);
      return pathIsWithin(this.#readRoot, canonicalizePathSync(absolute));
    });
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

    const revisionBefore = this.#core.revision;

    if (!isError) {
      this.#completeTurn(typeof event.result === "string" ? event.result : "", subtype);
      this.#core.touchActivity({revisionAlreadyAdvanced: this.#core.revision > revisionBefore});
      return;
    }

    const authenticationFailure = looksLikeAuthenticationFailure(
      `${typeof event.result === "string" ? event.result : ""}\n${this.#diagnostics}`
    );

    this.#fail({
      errorClass: authenticationFailure ? "authentication" : "provider",
      providerErrorCode: subtype ?? "error",
      diagnosticText: `${typeof event.result === "string" ? event.result : ""}\n${this.#diagnostics}`,
      safeParameterKeys: ["operation"],
      remediation: authenticationFailure ? REMEDIATION.authentication : REMEDIATION.provider_failure,
      message: authenticationFailure
        ? "The Claude Code CLI reported an authentication failure."
        : "The Claude Code CLI reported a failed run."
    });
    this.#core.touchActivity({revisionAlreadyAdvanced: this.#core.revision > revisionBefore});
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
    for (const waiter of [...this.#exitWaiters]) waiter();

    if (this.#killTimer !== null) {
      this.#clock.clearTimeout(this.#killTimer);
      this.#killTimer = null;
    }

    this.#drain();
    this.#clearBudgetTimer();

    if (this.#released) return;
    this.#core.touchActivity({revisionAlreadyAdvanced: false});

    // A conclusion in progress owns the terminal outcome; the expected exit it
    // requested must not be reported as an independent failure.
    if (this.terminal || this.#concluding) {
      return;
    }

    // An idle boundary exit was never requested, so a zero exit code is still
    // a broken continuation rather than a completed session.
    if (this.#sendMode && this.#turnState === "awaiting_input") {
      this.#failProtocol(
        "unexpected_idle_exit",
        "The Claude Code CLI exited while the session was idle at a turn boundary."
      );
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
      diagnosticText: this.#diagnostics,
      safeParameterKeys: ["operation"],
      remediation: authenticationFailure ? REMEDIATION.authentication : REMEDIATION.provider_failure,
      message: authenticationFailure
        ? "The Claude Code CLI reported an authentication failure."
        : "The Claude Code CLI exited with a non-zero status."
    });
  }
}
