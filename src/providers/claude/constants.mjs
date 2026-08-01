// Frozen constants for the Claude Code provider adapter.
//
// Nothing in this module is negotiable at runtime: the provider name, the wire
// protocol, the operation set, the tool allowlists, and the environment
// allowlist are all part of the frozen provider adapter contract.

export const PROVIDER_NAME = "claude-code";

export const PROTOCOL = "stream-json";

/** The official Claude Code binary. No alternative runner may be substituted. */
export const DEFAULT_CLI_PATH = "claude";

/** Serialized empty MCP configuration pinned onto every invocation. */
export const EMPTY_MCP_CONFIG = JSON.stringify({ mcpServers: {} });

export const READ_ONLY_OPERATIONS = Object.freeze(["readonly", "ask", "review", "challenge"]);

export const WRITE_OPERATIONS = Object.freeze(["worker"]);

export const SUPPORTED_OPERATIONS = Object.freeze([...READ_ONLY_OPERATIONS, ...WRITE_OPERATIONS]);

/** Tools every operation may use. Deliberately excludes Bash. */
export const READ_TOOLS = Object.freeze(["Read", "Glob", "Grep"]);

/** Tools only a confirmed worker operation may use, always scoped to owned paths. */
export const WRITE_TOOLS = Object.freeze(["Write", "Edit", "NotebookEdit"]);

/** Claude Code 2.1.x may expose the native subagent tool as Task or Agent. */
export const SUBAGENT_TOOL_ALIASES = Object.freeze(["Agent", "Task"]);

/**
 * Tools that are hard-denied for every operation. Unscoped Bash would permit
 * commit, merge, push, publish, and deploy actions that external workers must
 * never perform.
 */
export const DISALLOWED_TOOLS = Object.freeze(["Bash", "WebFetch", "WebSearch", "Skill", "AskUserQuestion"]);

/**
 * The only environment variables forwarded to the provider child. An allowlist
 * is used instead of a denylist so ambient MCP configuration, permission
 * bypass switches, and model overrides can never be inherited.
 */
export const ENVIRONMENT_ALLOWLIST = Object.freeze([
  "PATH",
  "HOME",
  "SHELL",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SystemRoot",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "WINDIR",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy"
]);

export const STATUS = Object.freeze({
  STARTING: "starting",
  RUNNING: "running",
  WAITING_PERMISSION: "waiting_permission",
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELLED: "cancelled",
  CLOSED: "closed"
});

export const DEFAULT_IDENTITY = Object.freeze({
  plugin_version: "0.0.0",
  build_commit: "unknown",
  facade_digest: "0".repeat(64)
});

export const UNKNOWN_PROVIDER_VERSION = "unknown";

export const FACADE_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export const isReadOnlyOperation = (operation) => READ_ONLY_OPERATIONS.includes(operation);

export const isWriteOperation = (operation) => WRITE_OPERATIONS.includes(operation);

export const isSupportedOperation = (operation) => SUPPORTED_OPERATIONS.includes(operation);

/** `Write(tests/claude/**)` -> `Write` */
export const baseToolName = (tool) => String(tool ?? "").replace(/\(.*$/s, "").trim();
