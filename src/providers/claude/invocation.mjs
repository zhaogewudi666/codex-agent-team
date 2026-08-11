// Official Claude Code CLI invocation.
//
// The adapter always launches the official binary directly (never through a
// shell and never through an alternative runner), always pins stream-json in
// both directions, always pins an explicit model, and always pins an empty,
// strict MCP configuration.

import {
  baseToolName,
  DISALLOWED_TOOLS,
  ENVIRONMENT_ALLOWLIST,
  isWriteOperation,
  READ_TOOLS,
  SUBAGENT_TOOL_ALIASES,
  WRITE_TOOLS
} from "./constants.mjs";
import {renderContextCapsule} from "../../contract/index.mjs";
import {workerRepoToolNames, WORKER_REPO_MCP_NAME} from "../../repo-commands/provider-config.mjs";

/**
 * Explicit tool allowlist for an operation.
 *
 * Read-only operations never receive a write tool, even when the task packet
 * grants file edits. Worker write tools are scoped to the declared owned paths.
 */
export function buildAllowedTools({ operation, ownedPaths, cwd }) {
  const agentName = isWriteOperation(operation) ? "bounded-worker" : "bounded-reader";
  const allowed = [
    ...READ_TOOLS.map((tool) => `${tool}(${cwd}/**)`),
    ...SUBAGENT_TOOL_ALIASES.map((tool) => `${tool}(${agentName})`),
    ...workerRepoToolNames(isWriteOperation(operation))
  ];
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
 * explicit value so nothing is inferred. Host setting sources, slash commands,
 * persistence, browser integration, and
 * MCP inheritance are disabled explicitly. `--safe-mode` is deliberately not
 * used because current Claude Code releases also disable the packet-bound
 * custom agents supplied through `--agents`.
 */
export function buildCliArguments({ model, allowedTools, agents, mcpConfig }) {
  const availableTools = [...new Set(allowedTools.map(baseToolName))];
  return [
    "--print",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--autocompact",
    "auto",
    "--include-partial-messages",
    "--forward-subagent-text",
    "--prompt-suggestions",
    "false",
    "--model",
    model,
    "--permission-mode",
    "dontAsk",
    "--setting-sources",
    "",
    "--settings",
    "{}",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--no-chrome",
    "--strict-mcp-config",
    "--mcp-config",
    JSON.stringify(mcpConfig),
    "--tools",
    availableTools.join(","),
    "--agents",
    JSON.stringify(agents),
    "--allowedTools",
    allowedTools.join(","),
    "--disallowedTools",
    DISALLOWED_TOOLS.join(",")
  ];
}

/**
 * The scoped subagent turn budget is packet-derived, never hard-coded: the
 * one-shot profiles keep 8 and collaborative resolves 24. A larger budget
 * never widens the tool set.
 */
export function buildScopedAgents({ operation, model, allowedTools, packet, ownedPaths, maxTurns = 8 }) {
  const isWrite = isWriteOperation(operation);
  const agentName = isWrite ? "bounded-worker" : "bounded-reader";
  const tools = [...new Set(allowedTools.map(baseToolName).filter((tool) => !SUBAGENT_TOOL_ALIASES.includes(tool)))];
  const {context_capsule: contextCapsule, ...authorityPacket} = packet;
  const renderedCapsule = renderContextCapsule(contextCapsule);
  const boundary = isWrite
    ? `Write only within these task-packet owned paths: ${ownedPaths.join(", ")}.`
    : "Read only. Do not modify any file.";
  return {
    [agentName]: {
      description: isWrite
        ? "A packet-bound implementation specialist operating inside the parent's linked worktree boundary."
        : "A packet-bound read-only specialist for bounded code analysis and review.",
      prompt: [
        "You are a native subagent operating under the same frozen task packet as the parent session.",
        boundary,
        "Do not commit, merge, push, publish, deploy, change credentials, or invoke another agent.",
        `Frozen task packet: ${JSON.stringify(authorityPacket)}`,
        ...(renderedCapsule ? [renderedCapsule] : [])
      ].join("\n"),
      tools,
      disallowedTools: [...DISALLOWED_TOOLS, ...SUBAGENT_TOOL_ALIASES],
      model,
      permissionMode: "dontAsk",
      mcpServers: [WORKER_REPO_MCP_NAME],
      maxTurns
    }
  };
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
  const contextCapsule = renderContextCapsule(packet.context_capsule);
  if (contextCapsule) {
    lines.push(contextCapsule);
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
