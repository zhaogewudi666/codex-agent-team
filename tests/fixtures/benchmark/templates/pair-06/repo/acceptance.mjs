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
assert.throws(() => aggregateUsage([{bucket: "bad", requests: -1, bytes: 0}]), /non-negative integer/i);
