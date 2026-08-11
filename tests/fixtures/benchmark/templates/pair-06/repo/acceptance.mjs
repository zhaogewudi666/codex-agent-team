import assert from "node:assert/strict";
import {aggregateUsage} from "./src/usage.mjs";

const input = [
  {bucket: "review", requests: 2, bytes: 10},
  {bucket: "build", requests: 1, bytes: 5},
  {bucket: "review", requests: 3, bytes: 7}
];
const snapshot = structuredClone(input);
assert.deepEqual(aggregateUsage(input), [
  {bucket: "build", requests: 1, bytes: 5},
  {bucket: "review", requests: 5, bytes: 17}
]);
assert.deepEqual(input, snapshot);
assert.deepEqual(aggregateUsage([]), []);
for (const entry of [
  {bucket: "bad", requests: -1, bytes: 0},
  {bucket: "bad", requests: 1.5, bytes: 0},
  {bucket: "bad", requests: 1, bytes: -1},
  {bucket: "bad", requests: 1, bytes: 0.5}
]) {
  assert.throws(() => aggregateUsage([entry]), /non-negative integer/i);
}
