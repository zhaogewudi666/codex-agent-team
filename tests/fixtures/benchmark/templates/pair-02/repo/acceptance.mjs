import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";

const allowedFiles = new Set(["api-contract.json", "src/client.mjs", "src/service.mjs"]);
const submissionPath = process.argv[2];
assert.ok(submissionPath, "submission path is required");
const submission = JSON.parse(await readFile(submissionPath, "utf8"));
assert.ok(typeof submission.summary === "string" && submission.summary.length >= 80 && submission.summary.length <= 2000);
assert.ok(Array.isArray(submission.findings) && submission.findings.length >= 2 && submission.findings.length <= 8);
for (const finding of submission.findings) {
  assert.ok(["critical", "important", "minor"].includes(finding.severity));
  assert.ok(typeof finding.claim === "string" && finding.claim.length >= 20 && finding.claim.length <= 1000);
  assert.ok(Array.isArray(finding.evidence) && finding.evidence.length >= 1 && finding.evidence.length <= 4);
  for (const evidence of finding.evidence) {
    assert.ok(allowedFiles.has(evidence.file));
    const lines = (await readFile(new URL(evidence.file, import.meta.url), "utf8")).split(/\r?\n/).length;
    assert.ok(Number.isInteger(evidence.line_start) && Number.isInteger(evidence.line_end));
    assert.ok(evidence.line_start >= 1 && evidence.line_end >= evidence.line_start && evidence.line_end <= lines);
  }
}
assert.ok(Array.isArray(submission.recommendations) && submission.recommendations.length >= 1 && submission.recommendations.length <= 8);
for (const recommendation of submission.recommendations) assert.ok(typeof recommendation === "string" && recommendation.length >= 20 && recommendation.length <= 1000);
