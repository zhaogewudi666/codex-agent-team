import {createHash} from "node:crypto";

import {truncateUtf8} from "./result.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const digestArray = (values) => sha256(Buffer.from((values ?? []).map(String).sort().join("\0")));

export function createHandoff({packetDigest, snapshot}) {
  if (!/^[0-9a-f]{64}$/.test(packetDigest || "")) throw Object.assign(new Error("packet digest is required"), {code: "digest_malformed"});
  const response = String(snapshot?.response ?? "");
  const fullResponseDigest = /^[0-9a-f]{64}$/.test(snapshot?.response_summary?.sha256 || "")
    ? snapshot.response_summary.sha256
    : sha256(Buffer.from(response));
  const excerpt = truncateUtf8(response, 8 * 1024).text;
  const paths = Array.isArray(snapshot?.changed_paths) ? snapshot.changed_paths.map(String).sort() : [];
  const attestation = snapshot?.attestation ?? {};
  return {
    prior_session_id: String(snapshot?.session_id ?? ""),
    prior_packet_digest: packetDigest,
    provider: attestation.provider ?? null,
    model: attestation.model ?? null,
    operation: attestation.operation ?? null,
    cwd: attestation.cwd ?? null,
    worktree: attestation.worktree ?? null,
    provider_status: snapshot?.provider_status ?? snapshot?.status ?? null,
    intake_status: snapshot?.intake_status ?? "not_applicable",
    worktree_state: structuredClone(snapshot?.worktree_state ?? null),
    failure_reason: snapshot?.error?.failure_reason ?? null,
    retryability: snapshot?.error?.retryability ?? null,
    final_digest: snapshot?.worktree_state?.final_digest ?? null,
    response_digest: fullResponseDigest,
    response_excerpt: excerpt,
    changed_paths_digest: digestArray(paths),
    changed_paths_sample: paths.slice(0, 64),
    evidence_summary: (snapshot?.verification_evidence ?? []).slice(0, 16).map((item) => {
      const bytes = Buffer.from(JSON.stringify(item));
      return {kind: item?.kind ?? "evidence", sha256: sha256(bytes), total_bytes: bytes.length};
    }),
    remaining_risks: (snapshot?.remaining_risks ?? []).slice(0, 32).map(String),
    timings: structuredClone(snapshot?.timings ?? {}),
    overhead: structuredClone(snapshot?.overhead ?? {})
  };
}

export function validateHandoff(handoff, expected) {
  const mismatches = [];
  const checks = {
    prior_packet_digest: expected?.packet_digest,
    provider: expected?.provider,
    model: expected?.model,
    operation: expected?.operation,
    cwd: expected?.cwd,
    worktree: expected?.worktree ?? null
  };
  for (const [key, value] of Object.entries(checks)) {
    if (handoff?.[key] !== value) mismatches.push(key);
  }
  if (mismatches.length > 0) {
    throw Object.assign(new Error(`handoff identity mismatch: ${mismatches.join(", ")}`), {
      name: "ContractError",
      kind: "configuration",
      code: "handoff_mismatch",
      details: {fields: mismatches}
    });
  }
  return handoff;
}
