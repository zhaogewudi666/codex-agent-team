import {createHash} from "node:crypto";

import {RESULT_LIMITS} from "./constants.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function truncateUtf8(value, limit) {
  const text = String(value ?? "");
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return {text, totalBytes: bytes.length, truncated: false};
  const marker = Buffer.from("\n...[truncated]...\n");
  if (limit <= marker.length) {
    return {text: marker.subarray(0, Math.max(0, limit)).toString("utf8"), totalBytes: bytes.length, truncated: true};
  }
  const available = Math.max(0, limit - marker.length);
  const headLength = Math.ceil(available / 2);
  const tailLength = Math.floor(available / 2);
  let headEnd = Math.min(headLength, bytes.length);
  while (headEnd > 0 && headEnd < bytes.length && (bytes[headEnd] & 0xc0) === 0x80) headEnd -= 1;
  let tailStart = Math.max(0, bytes.length - tailLength);
  while (tailStart < bytes.length && (bytes[tailStart] & 0xc0) === 0x80) tailStart += 1;
  const bounded = Buffer.concat([bytes.subarray(0, headEnd), marker, bytes.subarray(tailStart)]);
  return {text: bounded.toString("utf8"), totalBytes: bytes.length, truncated: true};
}

function summary(totalBytes, returnedBytes, truncated, digest) {
  return {total_bytes: totalBytes, returned_bytes: returnedBytes, truncated, sha256: digest};
}

function boundEvidenceItem(item, limit) {
  const serialized = Buffer.from(JSON.stringify(item));
  if (serialized.length <= limit) return structuredClone(item);
  return {
    kind: "truncated_evidence",
    total_bytes: serialized.length,
    sha256: sha256(serialized)
  };
}

export function boundWorkerResult(input, options = {}) {
  const result = structuredClone(input ?? {});
  const responseLimitBytes = options.responseLimitBytes ?? RESULT_LIMITS.response_bytes;
  const changedPathLimit = options.changedPathLimit ?? RESULT_LIMITS.changed_paths;
  const evidenceLimit = options.evidenceLimit ?? RESULT_LIMITS.evidence_items;
  const evidenceItemLimitBytes = options.evidenceItemLimitBytes ?? RESULT_LIMITS.evidence_item_bytes;

  if (Object.hasOwn(result, "response")) {
    const originalResponse = String(result.response ?? "");
    const responseBytes = Buffer.from(originalResponse);
    const boundedResponse = truncateUtf8(originalResponse, responseLimitBytes);
    result.response = boundedResponse.text;
    result.response_summary = summary(
      responseBytes.length,
      Buffer.byteLength(result.response),
      boundedResponse.truncated,
      sha256(responseBytes)
    );
  }

  const originalPaths = Array.isArray(result.changed_paths) ? [...new Set(result.changed_paths.map(String))].sort() : [];
  const pathBytes = Buffer.from(originalPaths.join("\0"));
  result.changed_paths = originalPaths.slice(0, changedPathLimit);
  result.changed_paths_summary = {
    observed_count: originalPaths.length,
    returned_count: result.changed_paths.length,
    truncated: originalPaths.length > result.changed_paths.length,
    sha256: sha256(pathBytes)
  };

  const evidence = Array.isArray(result.verification_evidence) ? result.verification_evidence : [];
  result.verification_evidence = evidence
    .slice(0, evidenceLimit)
    .map((item) => boundEvidenceItem(item, evidenceItemLimitBytes));
  result.remaining_risks = Array.isArray(result.remaining_risks) ? result.remaining_risks.map(String) : [];
  return result;
}

export function summarizeMcpValue(value, limit = RESULT_LIMITS.mcp_text_bytes) {
  const serialized = Buffer.from(JSON.stringify(value, null, 2));
  if (serialized.length <= limit) return value;

  // A reset-required collaborative poll may legitimately contain both the
  // maximum 64 KiB retained response and a nearly full 64 KiB incremental
  // event ring. Preserve the authoritative session snapshot and shed only the
  // replayable event payload before considering an opaque truncation stub.
  if (value && typeof value === "object" && !Array.isArray(value) && Array.isArray(value.events) && value.events.length > 0) {
    const reduced = structuredClone(value);
    const eventBytes = Buffer.from(JSON.stringify(reduced.events));
    reduced.events = [];
    reduced.events_summary = {
      observed_count: value.events.length,
      returned_count: 0,
      total_bytes: eventBytes.length,
      truncated: true,
      sha256: sha256(eventBytes)
    };
    reduced.mcp_wrapper_summary = {
      total_bytes: serialized.length,
      sha256: sha256(serialized),
      shed_fields: ["events"]
    };
    const reducedBytes = Buffer.from(JSON.stringify(reduced, null, 2));
    if (reducedBytes.length <= limit) return reduced;
  }
  return {
    truncated: true,
    total_bytes: serialized.length,
    returned_bytes: 0,
    sha256: sha256(serialized),
    summary: "MCP result exceeded the public text limit. Poll with a later revision or inspect the bounded result fields."
  };
}

export {truncateUtf8};
