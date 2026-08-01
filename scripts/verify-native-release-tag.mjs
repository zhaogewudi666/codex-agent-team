#!/usr/bin/env node

import {spawnSync} from "node:child_process";
import process from "node:process";
import {pathToFileURL} from "node:url";

const FIELD_PREFIX = "Native-Canary-";
const REQUIRED_FIELDS = [
  "Schema",
  "Commit",
  "Run-UTC",
  "Claude",
  "Claude-Version",
  "Claude-Model",
  "Grok",
  "Grok-Version",
  "Grok-Model",
  "Inherited-MCP"
];

function fail(message) {
  throw new Error(`Invalid native canary attestation: ${message}`);
}

export function parseNativeCanaryAttestation(message, {expectedCommit} = {}) {
  const fields = new Map();
  for (const line of String(message || "").split("\n")) {
    const match = /^Native-Canary-([A-Za-z0-9-]+):\s*(\S(?:.*\S)?)\s*$/.exec(line);
    if (!match) continue;
    if (fields.has(match[1])) fail(`duplicate ${FIELD_PREFIX}${match[1]} field`);
    fields.set(match[1], match[2]);
  }
  for (const field of REQUIRED_FIELDS) {
    if (!fields.has(field)) fail(`missing ${FIELD_PREFIX}${field}`);
  }
  if (fields.get("Schema") !== "1") fail("unsupported schema");
  const commit = fields.get("Commit");
  if (!/^[a-f0-9]{40,64}$/.test(commit)) fail("Commit must be a full Git object ID");
  if (expectedCommit && commit !== expectedCommit) fail("Commit does not match the tagged release commit");
  const runUtc = fields.get("Run-UTC");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(runUtc) || !Number.isFinite(Date.parse(runUtc))) {
    fail("Run-UTC must be an ISO-8601 UTC timestamp");
  }
  if (fields.get("Claude") !== "PASS" || fields.get("Grok") !== "PASS") fail("both providers must be PASS");
  if (fields.get("Inherited-MCP") !== "0") fail("Inherited-MCP must be 0");
  for (const field of ["Claude-Version", "Claude-Model", "Grok-Version", "Grok-Model"]) {
    if (fields.get(field).length < 2) fail(`${field} must bind an exact observed value`);
  }
  return Object.freeze(Object.fromEntries([...fields].map(([key, value]) => [key.replaceAll("-", "_").toLowerCase(), value])));
}

function git(args) {
  const completed = spawnSync("git", args, {encoding: "utf8", timeout: 10_000});
  if (completed.status !== 0) throw new Error((completed.stderr || completed.stdout || "Git tag query failed.").trim());
  return completed.stdout.trim();
}

export function verifyNativeReleaseTag(tag) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag || "")) throw new Error("Expected a vMAJOR.MINOR.PATCH tag.");
  const reference = `refs/tags/${tag}`;
  if (git(["cat-file", "-t", reference]) !== "tag") {
    throw new Error(`${tag} must be an annotated tag containing native canary evidence.`);
  }
  const commit = git(["rev-parse", `${reference}^{commit}`]);
  const head = git(["rev-parse", "HEAD"]);
  if (commit !== head) throw new Error(`${tag} does not resolve to the checked-out release commit.`);
  const message = git(["for-each-ref", "--format=%(contents)", reference]);
  return {tag, commit, attestation: parseNativeCanaryAttestation(message, {expectedCommit: commit})};
}

async function main() {
  const report = verifyNativeReleaseTag(process.argv[2]);
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
