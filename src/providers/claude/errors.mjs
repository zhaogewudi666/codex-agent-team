// Public error classes and sanitized error payloads.
//
// A sanitized payload names the failed protocol method and the offending
// parameter keys. It never carries credentials, complete environment
// variables, cookies, request headers, raw settings, private key material, or
// raw provider output.

import { PROVIDER_NAME } from "./constants.mjs";

export const ERROR_CLASSES = Object.freeze([
  "configuration",
  "capability",
  "authentication",
  "protocol",
  "permission",
  "path_boundary",
  "stale_activation",
  "timeout",
  "cancelled",
  "provider"
]);

const REDACTED = "[redacted]";

const REDACTION_PATTERNS = Object.freeze([
  /-----BEGIN[\s\S]*?-----/g,
  /\bBearer\s+[^\s"']+/gi,
  /\bsk-[A-Za-z0-9._-]{8,}/g,
  /\b[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|COOKIE|CREDENTIAL)[A-Za-z0-9_]*\s*[:=]\s*[^\s,;"']+/gi,
  /\b(?:authorization|set-cookie|cookie)\s*:\s*[^\r\n]*/gi
]);

/** Removes credential-shaped material from any string that may reach a caller. */
export function redact(value) {
  if (typeof value !== "string") {
    return value;
  }
  let sanitized = value;
  for (const pattern of REDACTION_PATTERNS) {
    sanitized = sanitized.replace(pattern, REDACTED);
  }
  return sanitized;
}

/** Only well-formed identifier-like tokens may be echoed back to a caller. */
const SAFE_TOKEN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

export const safeToken = (value) => (typeof value === "string" && SAFE_TOKEN.test(value) ? value : null);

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

function classifyFailure(errorClass, providerErrorCode, diagnosticText) {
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
  })[errorClass] ?? "provider_unknown";
  return {
    failureReason,
    retryability: RETRYABILITY_BY_REASON[failureReason] ?? "unknown"
  };
}

export function buildErrorPayload({
  errorClass,
  operation = null,
  method,
  providerErrorCode = null,
  diagnosticText = null,
  safeParameterKeys = [],
  remediation,
  message
}) {
  if (!ERROR_CLASSES.includes(errorClass)) {
    throw new Error(`unknown provider error class: ${String(errorClass)}`);
  }

  const {failureReason, retryability} = classifyFailure(errorClass, providerErrorCode, diagnosticText);

  return Object.freeze({
    class: errorClass,
    provider: PROVIDER_NAME,
    operation: typeof operation === "string" && operation.length > 0 ? operation : null,
    method: String(method),
    provider_error_code: typeof providerErrorCode === "string" && providerErrorCode.length > 0 ? providerErrorCode : null,
    safe_parameter_keys: Object.freeze(
      (Array.isArray(safeParameterKeys) ? safeParameterKeys : []).filter((key) => typeof key === "string")
    ),
    remediation: redact(String(remediation)),
    message: redact(String(message)),
    failure_reason: failureReason,
    retryability: retryability
  });
}

/** Builds an Error carrying the public class plus the sanitized payload. */
export function providerError(options) {
  const payload = buildErrorPayload(options);
  const error = new Error(payload.message);
  error.name = "ClaudeProviderError";
  error.class = payload.class;
  error.payload = payload;
  return error;
}

const AUTHENTICATION_PATTERNS = Object.freeze([
  /invalid api key/i,
  /\/login\b/,
  /not logged in/i,
  /please sign in/i,
  /authentication failed/i,
  /unauthenticated/i,
  /unauthorized/i,
  /\b401\b/,
  /\b403\b/,
  /oauth token (?:expired|revoked|invalid)/i
]);

/**
 * Classifies provider diagnostics without ever retaining or exposing them.
 * The text is inspected in memory only and is never copied into a payload.
 */
export const looksLikeAuthenticationFailure = (text) =>
  typeof text === "string" && AUTHENTICATION_PATTERNS.some((pattern) => pattern.test(text));

export const REMEDIATION = Object.freeze({
  request: "Correct the named request parameters against the provider adapter contract and retry.",
  packet: "Provide a task packet that validates against schemas/task-packet.schema.json.",
  operation: "Pass an explicit operation that matches the task packet environment operation.",
  capability: "Route this operation to a provider that declares support for it; no fallback is performed.",
  provider_mismatch: "Route this task packet to the provider named in its environment block.",
  model: "Set an explicit non-empty model in the task packet environment; no default model is substituted.",
  identity: "Supply a complete build identity with a 64 character lowercase hexadecimal facade digest.",
  cwd: "Set repository.cwd to an absolute path to an existing directory.",
  worktree: "Set repository.worktree to an absolute path to an existing linked Git worktree.",
  confirm_write_scope: "Pass confirmWriteScope: true only after the linked worktree and owned paths are confirmed.",
  owned_paths: "Declare at least one owned path, expressed relative to the linked worktree.",
  linked_worktree: "Point the write scope at a linked Git worktree instead of the primary worktree or a plain directory.",
  path_escape: "Keep the working directory and every owned path inside the confirmed linked worktree.",
  unknown_session: "Use a session identifier returned by spawn and still reported by list.",
  stale_session: "Retained state for this session was released by close; start a new session with spawn.",
  not_continuable: "This session is terminal or does not advertise continuation; start a new session with spawn.",
  continuation_not_requested: "Start the session from a packet_version 3 collaborative packet whose budget.continuation is send.",
  continuation_unavailable: "Use a session whose exact native identity is attested and whose stream-json transport is still open.",
  turn_in_flight: "Poll until the session reports an idle turn boundary before sending the next turn.",
  followup_message: "Send a non-empty follow-up without C0/C1 control codes other than tab, carriage return, or line feed.",
  followup_too_large: "Split the follow-up into bounded turns that stay within the declared in-session message byte limit.",
  session_busy: "Close only from an idle turn boundary; cancel the session instead when active work must be stopped.",
  adapter_shutdown: "Create a new provider adapter; a shut-down adapter never starts another provider session.",
  close_not_terminal: "Wait for a terminal snapshot, or call cancel first, before releasing retained state.",
  cli_missing: "Install the official Claude Code CLI and pass an absolute cliPath to the adapter.",
  cli_launch: "Verify the official Claude Code CLI is executable in the resolved working directory.",
  malformed_stream: "Verify the installed Claude Code CLI version emits the expected stream-json protocol.",
  identity_mismatch: "Reconcile the CLI session identity with the requested identity; no fallback is performed.",
  inherited_mcp: "Launch the CLI with --strict-mcp-config and exactly the plugin-owned repo MCP so no host server is inherited.",
  permission: "Narrow the task so it only needs the explicitly allowlisted tools, or widen the declared owned paths.",
  authentication: "Sign the official Claude Code CLI in interactively, then retry the request.",
  provider_failure: "Inspect the provider run in an interactive session and retry once the underlying failure is resolved.",
  timeout: "Raise budget.timeout_seconds or split the task into smaller bounded units.",
  version_probe: "Verify the installed Claude Code CLI reports a parsable version string."
});
