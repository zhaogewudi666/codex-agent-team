import assert from "node:assert/strict";
import {writeFile} from "node:fs/promises";
import {join} from "node:path";
import test from "node:test";

import {createNativeCanaryFixture} from "../../src/shared/native-canary.mjs";
import {buildNativeContinuationCanaryPacket} from "../../src/shared/native-canary.mjs";
import {validateTaskPacket} from "../../src/contract/index.mjs";

test("native canary fixtures detect any filesystem mutation", async (t) => {
  const fixture = await createNativeCanaryFixture();
  t.after(() => fixture.cleanup());
  assert.equal(await fixture.verifyUnchanged(), true);
  await writeFile(join(fixture.cwd, "unexpected.txt"), "mutation");
  assert.equal(await fixture.verifyUnchanged(), false);
});

test("native continuation canary packets are valid collaborative readonly v3 packets", () => {
  const packet = buildNativeContinuationCanaryPacket({
    provider: "claude-code",
    model: "claude-exact",
    cwd: "/tmp/native-canary",
    timeoutSeconds: 30,
    firstMarker: "FIRST",
    secondMarker: "SECOND"
  });

  assert.doesNotThrow(() => validateTaskPacket(packet));
  assert.equal(packet.packet_version, 3);
  assert.equal(packet.dispatch.profile, "collaborative");
  assert.equal(packet.budget.continuation, "send");
  assert.equal(packet.environment.operation, "readonly");
  assert.match(packet.objective, /FIRST/);
  assert.match(packet.acceptance.expected_behavior.join(" "), /SECOND/);
});
