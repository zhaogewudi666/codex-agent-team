// Task packet fixtures that stay valid against schemas/task-packet.schema.json.

import {createHash} from "node:crypto";

export const CLAUDE_MODEL = "claude-sonnet-4-5-20250929";
export const OTHER_MODEL = "claude-opus-4-1-20250805";
export const OBJECTIVE = "Describe the frozen provider adapter contract.";

const HEX_40 = "0123456789abcdef0123456789abcdef01234567";
const HEX_64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const WRITE_OPERATIONS = new Set(["worker"]);

export function buildTaskPacket({
  cwd,
  worktree = null,
  operation = "readonly",
  model = CLAUDE_MODEL,
  provider = "claude-code",
  ownedPaths,
  objective = OBJECTIVE,
  taskId = "task-claude-0001",
  packetVersion = 1,
  profile = "fast",
  maxWaitSeconds = 30,
  mode,
  timeoutSeconds = 120,
  continuation = "poll",
  allowFileEdits,
  networkRequired = false,
  bootstrapCommands = [],
  contextCapsule = null
} = {}) {
  const isWrite = WRITE_OPERATIONS.has(operation);
  return {
    packet_version: packetVersion,
    task_id: taskId,
    task_level: "L2",
    mode: mode ?? (isWrite ? "EXECUTE" : "SOLVE"),
    objective,
    non_goals: ["Do not touch production files outside the owned paths."],
    repository: {
      cwd,
      worktree,
      base_ref: "refs/heads/main",
      base_sha: HEX_40
    },
    ownership: {
      owned_paths: ownedPaths ?? (isWrite ? ["tests/claude"] : []),
      frozen_paths: ["docs/contracts", "schemas"],
      forbidden_paths: [".git", "node_modules"],
      core_seams: ["src/providers/claude"]
    },
    interfaces: {
      summary: "createClaudeProvider(options = {}) provider adapter facade.",
      digest: HEX_64
    },
    worker_grants: {
      allow_read: true,
      allow_file_edits: allowFileEdits ?? isWrite,
      allow_local_commit: false,
      allow_merge: false,
      allow_push: false,
      allow_publish: false,
      allow_deploy: false
    },
    environment: {
      provider,
      model,
      operation,
      bootstrap_commands: bootstrapCommands,
      network_required: networkRequired
    },
    budget: {
      timeout_seconds: timeoutSeconds,
      continuation
    },
    ...(packetVersion >= 2 ? {
      dispatch: {profile, max_wait_seconds: maxWaitSeconds, review_of: null}
    } : {}),
    ...(contextCapsule === null ? {} : {context_capsule: contextCapsule}),
    acceptance: {
      commands: ["node --test tests/claude"],
      expected_behavior: ["The provider adapter honours the frozen contract."],
      diff_constraints: ["Only owned paths change."]
    },
    forbidden_actions: ["commit", "merge", "push", "publish", "deploy", "credential changes"],
    output: {
      required_statuses: ["DONE", "NEEDS_CONTEXT", "REJECTED", "ABORTED"],
      require_verification_evidence: true
    }
  };
}

export function buildContextCapsule({content = "Prefer repository evidence over recalled conclusions."} = {}) {
  const item = {
    source_uri: "viking://resources/projects/codex-agent-team/overview.md",
    authority: "candidate",
    content,
    sha256: createHash("sha256").update(content).digest("hex")
  };
  const body = {
    capsule_version: 1,
    project: "codex-agent-team",
    generated_at: "2026-08-04T00:00:00.000Z",
    items: [item]
  };
  const canonicalJson = (value) => {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (value && typeof value === "object") {
      return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
    }
    return JSON.stringify(value);
  };
  return {
    ...body,
    digest: createHash("sha256")
      .update("codex-agent-team/context-capsule/v1\0")
      .update(canonicalJson(body))
      .digest("hex")
  };
}
