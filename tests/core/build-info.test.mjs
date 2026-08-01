import assert from "node:assert/strict";
import test from "node:test";
import {fileURLToPath} from "node:url";

import {createBuildInfo, loadBuildInfo} from "../../src/shared/build-info.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("release build info binds version, commit, tree, and facade bytes", async () => {
  const info = await createBuildInfo(root, {generatedAt: "2026-08-01T00:00:00.000Z"});
  assert.equal(info.schema_version, 1);
  assert.equal(info.version, "0.1.0");
  assert.match(info.source_commit, /^[0-9a-f]{40,64}$/);
  assert.match(info.source_tree, /^[0-9a-f]{40,64}$/);
  assert.match(info.facade_digest, /^[0-9a-f]{64}$/);
  assert.equal(info.inherited_mcp_count, 0);
  assert.equal(info.generated_at, "2026-08-01T00:00:00.000Z");
});

test("development build identity uses the same facade digest shape", async () => {
  const identity = await loadBuildInfo(new URL("../../src/mcp/server.mjs", import.meta.url));
  assert.equal(identity.version, "0.1.0");
  assert.match(identity.digest, /^[0-9a-f]{64}$/);
  assert.ok(identity.commit);
});
