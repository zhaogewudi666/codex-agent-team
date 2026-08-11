import assert from "node:assert/strict";
import {parseRetryAfter} from "./src/retry-after.mjs";

const nowMs = Date.parse("2026-08-12T00:00:00.000Z");
assert.equal(parseRetryAfter("5", {nowMs}), 5000);
assert.equal(parseRetryAfter(" 15 ", {nowMs}), 15000);
assert.equal(parseRetryAfter("Wed, 12 Aug 2026 00:00:30 GMT", {nowMs}), 30000);
assert.equal(parseRetryAfter("600", {nowMs, maxDelayMs: 60000}), 60000);
for (const value of ["", "5seconds", "-1", "Wed, 11 Aug 2026 23:59:59 GMT", null]) {
  assert.equal(parseRetryAfter(value, {nowMs}), null);
}
