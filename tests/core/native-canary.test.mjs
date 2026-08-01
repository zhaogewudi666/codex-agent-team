import assert from "node:assert/strict";
import {writeFile} from "node:fs/promises";
import {join} from "node:path";
import test from "node:test";

import {createNativeCanaryFixture} from "../../src/shared/native-canary.mjs";

test("native canary fixtures detect any filesystem mutation", async (t) => {
  const fixture = await createNativeCanaryFixture();
  t.after(() => fixture.cleanup());
  assert.equal(await fixture.verifyUnchanged(), true);
  await writeFile(join(fixture.cwd, "unexpected.txt"), "mutation");
  assert.equal(await fixture.verifyUnchanged(), false);
});
