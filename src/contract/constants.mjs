export const REQUIRED_FORBIDDEN_ACTIONS = Object.freeze([
  "commit",
  "merge",
  "push",
  "publish",
  "deploy",
  "credential changes"
]);

const ONE_SHOT_TURN_DEFAULTS = Object.freeze({
  turns_max: 1,
  claude_subagent_max_turns: 8,
  allow_same_session_send: false
});

export const DISPATCH_PROFILES = Object.freeze({
  fast: Object.freeze({
    timeout_seconds_max: 300,
    max_wait_seconds: 30,
    response_bytes_max: 16 * 1024,
    allow_worker: false,
    max_external_lanes: 1,
    max_replacements: 0,
    ...ONE_SHOT_TURN_DEFAULTS
  }),
  standard: Object.freeze({
    timeout_seconds_max: 900,
    max_wait_seconds: 30,
    response_bytes_max: 64 * 1024,
    allow_worker: true,
    max_external_lanes: 1,
    max_replacements: 1,
    ...ONE_SHOT_TURN_DEFAULTS
  }),
  rigorous: Object.freeze({
    timeout_seconds_max: 1800,
    max_wait_seconds: 30,
    response_bytes_max: 64 * 1024,
    allow_worker: true,
    max_external_lanes: 2,
    max_replacements: 2,
    ...ONE_SHOT_TURN_DEFAULTS
  }),
  collaborative: Object.freeze({
    timeout_seconds_max: 1800,
    max_wait_seconds: 30,
    response_bytes_max: 64 * 1024,
    allow_worker: true,
    max_external_lanes: 2,
    max_replacements: 2,
    turns_max: 12,
    claude_subagent_max_turns: 24,
    allow_same_session_send: true
  })
});

const ROUTING_CAPABILITIES = Object.freeze({
  decision_owner: "codex",
  external_provider_selection: "explicit",
  fallback: "forbidden",
  native_codex_candidates: "policy-only"
});

export const RESULT_LIMITS = Object.freeze({
  response_bytes: 64 * 1024,
  fast_response_bytes: 16 * 1024,
  changed_paths: 256,
  evidence_items: 128,
  evidence_item_bytes: 2 * 1024,
  mcp_text_bytes: 128 * 1024,
  event_items: 256,
  event_bytes: 64 * 1024,
  observed_paths: 10_000,
  porcelain_bytes: 8 * 1024 * 1024
});

export const FOLLOWUP_MESSAGE_BYTES_MAX = 16 * 1024;

export const CONTEXT_CAPSULE_LIMITS = Object.freeze({
  total_bytes: 64 * 1024,
  items: 32,
  item_content_bytes: 16 * 1024
});

export const SUPPORTED_CONTINUATIONS = Object.freeze(["poll", "restart-with-handoff", "send"]);

export const CONTRACT_CAPABILITIES = Object.freeze({
  packet_versions: Object.freeze([1, 2, 3]),
  result_version: 3,
  required_forbidden_actions: REQUIRED_FORBIDDEN_ACTIONS,
  dispatch_profiles: DISPATCH_PROFILES,
  routing: ROUTING_CAPABILITIES,
  continuations: SUPPORTED_CONTINUATIONS,
  continuation_semantics: "profile-gated-turn-boundary-send",
  model_routing: "live-catalog-exact-freeze",
  quota_routing: "dynamic-availability-remove-and-readmit",
  provider_updates: "check-only-status-check-plan-activation-disabled",
  session_continuable: "conditional-collaborative-native-proof",
  limits: RESULT_LIMITS,
  context_capsule: Object.freeze({version: 1, limits: CONTEXT_CAPSULE_LIMITS})
});
