// Official Claude Code CLI invocation.
//
// The adapter always launches the official binary directly (never through a
// shell and never through an alternative runner), always pins stream-json in
// both directions, always pins an explicit model, and always pins an empty,
// strict MCP configuration.

import {
  DISALLOWED_TOOLS,
  EMPTY_MCP_CONFIG,
  ENVIRONMENT_ALLOWLIST,
  isWriteOperation,
  READ_TOOLS,
  WRITE_TOOLS
} from "./constants.mjs";

/**
 * Explicit tool allowlist for an operation.
 *
 * Read-only operations never receive a write tool, even when the task packet
 * grants file edits. Worker write tools are scoped to the declared owned paths.
 */
export function buildAllowedTools({ operation, ownedPaths }) {
  const allowed = [...READ_TOOLS];
  if (!isWriteOperation(operation)) {
    return allowed;
  }
  for (const tool of WRITE_TOOLS) {
    for (const ownedPath of ownedPaths) {
      allowed.push(ownedPath.length === 0 ? `${tool}(**)` : `${tool}(${ownedPath}/**)`);
    }
  }
  return allowed;
}

/** Derives the child environment from an allowlist so nothing ambient leaks in. */
export function buildChildEnvironment(baseEnvironment) {
  const source = baseEnvironment && typeof baseEnvironment === "object" ? baseEnvironment : {};
  const childEnvironment = Object.create(null);
  for (const key of ENVIRONMENT_ALLOWLIST) {
    const value = source[key];
    if (typeof value === "string") {
      childEnvironment[key] = value;
    }
  }
  return { ...childEnvironment };
}

/**
 * Argument vector for the official Claude Code CLI.
 *
 * The order is significant only for readability; every flag is passed with an
 * explicit value so nothing is inferred. `--safe-mode` must be verified
 * against the installed CLI version by the native authenticated canary before
 * release: an unknown flag would make the official binary fail immediately
 * rather than degrade silently, which is the intended failure mode.
 */
export function buildCliArguments({ model, allowedTools }) {
  return [
    "--print",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--model",
    model,
    "--permission-mode",
    "default",
    "--safe-mode",
    "--strict-mcp-config",
    "--mcp-config",
    EMPTY_MCP_CONFIG,
    "--allowedTools",
    allowedTools.join(","),
    "--disallowedTools",
    DISALLOWED_TOOLS.join(",")
  ];
}

const bulletList = (label, values) => {
  const entries = (Array.isArray(values) ? values : []).filter((value) => typeof value === "string" && value.length > 0);
  if (entries.length === 0) {
    return [];
  }
  return [`${label}:`, ...entries.map((entry) => `- ${entry}`), ""];
};

/**
 * Renders the bounded task briefing delivered over stream-json stdin.
 * Only task packet material is used; no environment value is ever included.
 */
export function buildTaskBriefing(packet, { operation, ownedPaths, worktree }) {
  const lines = [];
  lines.push(`Task ID: ${String(packet.task_id ?? "unknown")}`);
  lines.push(`Task level: ${String(packet.task_level ?? "unknown")}`);
  lines.push(`Mode: ${String(packet.mode ?? "unknown")}`);
  lines.push(`Operation: ${operation}`);
  lines.push(worktree === null ? "Write scope: none (read-only session)" : `Write scope: ${worktree}`);
  lines.push("");
  lines.push("Objective:");
  lines.push(String(packet.objective ?? ""));
  lines.push("");
  lines.push(...bulletList("Non-goals", packet.non_goals));
  lines.push(...bulletList("Owned paths (the only paths you may modify)", ownedPaths));
  lines.push(...bulletList("Frozen paths (read-only)", packet.ownership?.frozen_paths));
  lines.push(...bulletList("Forbidden paths", packet.ownership?.forbidden_paths));
  lines.push(...bulletList("Forbidden actions", packet.forbidden_actions));
  lines.push(...bulletList("Acceptance commands", packet.acceptance?.commands));
  lines.push(...bulletList("Expected behavior", packet.acceptance?.expected_behavior));
  lines.push(...bulletList("Diff constraints", packet.acceptance?.diff_constraints));
  if (typeof packet.interfaces?.summary === "string" && packet.interfaces.summary.length > 0) {
    lines.push("Interface summary:");
    lines.push(packet.interfaces.summary);
    lines.push("");
  }
  lines.push("You must not commit, merge, push, publish, deploy, or change credentials.");
  return lines.join("\n").trimEnd();
}

/** Official Claude Code stream-json user message. */
export const buildUserMessage = (text) => ({
  type: "user",
  message: { role: "user", content: [{ type: "text", text }] }
});
