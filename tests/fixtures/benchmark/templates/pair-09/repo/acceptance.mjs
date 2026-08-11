import assert from "node:assert/strict";
import {selectCandidate} from "./src/select-candidate.mjs";

const candidates = [
  {id: "alpha", correctness: 4, completeness: 4, maintainability: 2, evidence: 2, scope_discipline: 4, critical: 1, important: 0},
  {id: "beta", correctness: 4, completeness: 3, maintainability: 4, evidence: 4, scope_discipline: 4, critical: 0, important: 0},
  {id: "gamma", correctness: 4, completeness: 4, maintainability: 3, evidence: 4, scope_discipline: 4, critical: 0, important: 0}
];
const snapshot = structuredClone(candidates);
assert.deepEqual(selectCandidate({candidates}), {
  selected: "gamma",
  rejected: [
    {id: "alpha", reason: "blocking_findings"},
    {id: "beta", reason: "lower_score"}
  ]
});
assert.deepEqual(candidates, snapshot);
assert.deepEqual(selectCandidate({candidates: [
  {id: "zeta", correctness: 4, completeness: 4, maintainability: 4, evidence: 4, scope_discipline: 4, critical: 0, important: 0},
  {id: "eta", correctness: 4, completeness: 4, maintainability: 4, evidence: 4, scope_discipline: 4, critical: 0, important: 0}
]}).selected, "eta");
assert.throws(() => selectCandidate({candidates: []}), /eligible candidate/i);
assert.throws(() => selectCandidate({candidates: [
  {id: "blocked", correctness: 4, completeness: 4, maintainability: 4, evidence: 4, scope_discipline: 4, critical: 0, important: 1}
]}), /eligible candidate/i);
