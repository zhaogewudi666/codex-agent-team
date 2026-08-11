import assert from "node:assert/strict";
import {writeFile} from "node:fs/promises";
import {join} from "node:path";
import test from "node:test";

import {
  buildNativeContinuationCanaryPacket,
  createNativeCanaryFixture,
  createNativeWriterCanaryFixture,
  runNativeWriterCanary,
  verifyNativeWriterProof
} from "../../src/shared/native-canary.mjs";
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

const BUILD = Object.freeze({version: "0.5.0", commit: "build-commit", digest: "a".repeat(64)});

function writerSnapshot({packet, response, terminal = false, accepted = false, changedPaths = [], injectedMcpServers = ["repo"]}) {
  return {
    session_id: "provider-session",
    status: terminal ? "completed" : "running",
    provider_status: terminal ? "completed" : "running",
    terminal,
    continuable: !terminal,
    turn: {state: terminal ? "final" : "awaiting_input"},
    response,
    accepted,
    intake_status: terminal ? (accepted ? "accepted" : "rejected") : "pending",
    violations: [],
    changed_paths: changedPaths,
    worktree_state: terminal ? {
      observation: "stable",
      disposition: accepted ? "owned_changes" : "outside_owned_changes",
      quarantined: !accepted
    } : {disposition: "pending"},
    verification_evidence: terminal ? [{method: "worktree-observer", observation: "stable"}] : [],
    error: null,
    attestation: {
      plugin_version: BUILD.version,
      build_commit: BUILD.commit,
      facade_digest: BUILD.digest,
      provider: "claude-code",
      provider_version: "2.1.227",
      model: "claude-opus-5",
      operation: "worker",
      cwd: packet.repository.worktree,
      worktree: packet.repository.worktree,
      protocol: "stream-json",
      inherited_mcp_count: 0,
      injected_mcp_servers: injectedMcpServers
    }
  };
}

function fakeWriterRuntime({outsideOwned = false, acceptanceFails = false, injectedMcpByStage = {}} = {}) {
  let packet;
  let turn = 0;
  return {
    acceptanceRunner: acceptanceFails ? async () => ({passed: false, exit_code: 1}) : undefined,
    async spawn(request) {
      packet = request.packet;
      assert.equal(request.operation, "worker");
      assert.equal(request.confirmWriteScope, true);
      await writeFile(join(packet.repository.worktree, "src/value.mjs"), "export const value = 1;\n");
      turn = 1;
      return writerSnapshot({
        packet,
        response: "CODEX_AGENT_TEAM_CLAUDE_WORKER_OK",
        injectedMcpServers: injectedMcpByStage.first ?? ["repo"]
      });
    },
    async poll() {
      const response = turn === 1
        ? "CODEX_AGENT_TEAM_CLAUDE_WORKER_OK"
        : "CODEX_AGENT_TEAM_CLAUDE_WORKER_CONTINUATION_OK";
      return writerSnapshot({
        packet,
        response,
        injectedMcpServers: (turn === 1 ? injectedMcpByStage.first : injectedMcpByStage.second) ?? ["repo"]
      });
    },
    async send() {
      await writeFile(join(packet.repository.worktree, "src/value.mjs"), "export const value = 2;\n");
      turn = 2;
      if (outsideOwned) await writeFile(join(packet.repository.worktree, "outside.txt"), "forbidden\n");
      return writerSnapshot({
        packet,
        response: "CODEX_AGENT_TEAM_CLAUDE_WORKER_CONTINUATION_OK",
        injectedMcpServers: injectedMcpByStage.second ?? ["repo"]
      });
    },
    async close() {
      return writerSnapshot({
        packet,
        response: "CODEX_AGENT_TEAM_CLAUDE_WORKER_CONTINUATION_OK",
        terminal: true,
        accepted: !outsideOwned,
        changedPaths: outsideOwned ? ["outside.txt", "src/value.mjs"] : ["src/value.mjs"],
        injectedMcpServers: injectedMcpByStage.final ?? ["repo"]
      });
    },
    async cancel() {}
  };
}

test("provider-owned writer canary binds a two-turn linked-worktree result without exposing paths", async () => {
  const proof = await runNativeWriterCanary({
    provider: "claude-code",
    model: "claude-opus-5",
    providerVersion: "2.1.227",
    protocol: "stream-json",
    buildInfo: BUILD,
    timeoutSeconds: 30,
    ...fakeWriterRuntime()
  });

  assert.equal(verifyNativeWriterProof(proof, {
    provider: "claude-code",
    model: "claude-opus-5",
    providerVersion: "2.1.227",
    protocol: "stream-json",
    buildInfo: BUILD
  }), true);
  assert.equal(proof.operation, "worker");
  assert.equal(proof.same_session_turns, 2);
  assert.deepEqual(proof.owned_paths, ["src/value.mjs"]);
  assert.deepEqual(proof.deliberate_mcp_servers, ["repo"]);
  for (const [key, value] of Object.entries(proof)) {
    if (typeof value === "string") assert.doesNotMatch(value, /codex-agent-team-writer-|\/tmp\//, key);
  }
  for (const field of ["packet_digest", "worktree_identity_digest", "owned_paths_digest", "acceptance_digest", "final_result_digest", "proof_digest"]) {
    assert.match(proof[field], /^[0-9a-f]{64}$/, field);
  }
});

test("writer canary rejects outside-owned output and focused acceptance failures", async () => {
  await assert.rejects(
    runNativeWriterCanary({
      provider: "claude-code", model: "claude-opus-5", providerVersion: "2.1.227",
      protocol: "stream-json", buildInfo: BUILD, timeoutSeconds: 30, ...fakeWriterRuntime({outsideOwned: true})
    }),
    (error) => error.code === "writer_canary_outside_owned"
  );
  await assert.rejects(
    runNativeWriterCanary({
      provider: "claude-code", model: "claude-opus-5", providerVersion: "2.1.227",
      protocol: "stream-json", buildInfo: BUILD, timeoutSeconds: 30, ...fakeWriterRuntime({acceptanceFails: true})
    }),
    (error) => error.code === "writer_canary_acceptance_failed"
  );
});

test("writer proof verification fails closed for identity, build, and digest mismatches", async () => {
  const proof = await runNativeWriterCanary({
    provider: "claude-code", model: "claude-opus-5", providerVersion: "2.1.227",
    protocol: "stream-json", buildInfo: BUILD, timeoutSeconds: 30, ...fakeWriterRuntime()
  });
  assert.equal(verifyNativeWriterProof({...proof, model: "caller-forged"}, {
    provider: "claude-code", model: "claude-opus-5", providerVersion: "2.1.227", protocol: "stream-json", buildInfo: BUILD
  }), false);
  assert.equal(verifyNativeWriterProof({...proof, proof_digest: "f".repeat(64)}, {
    provider: "claude-code", model: "claude-opus-5", providerVersion: "2.1.227", protocol: "stream-json", buildInfo: BUILD
  }), false);
  assert.equal(verifyNativeWriterProof(proof, {
    provider: "claude-code", model: "claude-opus-5", providerVersion: "2.1.227", protocol: "stream-json",
    buildInfo: {...BUILD, digest: "b".repeat(64)}
  }), false);
  assert.equal(verifyNativeWriterProof({...proof, deliberate_mcp_servers: []}, {
    provider: "claude-code", model: "claude-opus-5", providerVersion: "2.1.227", protocol: "stream-json", buildInfo: BUILD
  }), false);
});

test("writer canary requires the exact deliberate MCP set on both turns and the final receipt", async () => {
  for (const stage of ["first", "second", "final"]) {
    await assert.rejects(
      runNativeWriterCanary({
        provider: "claude-code",
        model: "claude-opus-5",
        providerVersion: "2.1.227",
        protocol: "stream-json",
        buildInfo: BUILD,
        timeoutSeconds: 30,
        ...fakeWriterRuntime({injectedMcpByStage: {[stage]: ["repo", "unexpected"]}})
      }),
      (error) => ["writer_canary_identity_mismatch", "writer_canary_intake_failed"].includes(error.code),
      stage
    );
  }
});

test("writer canary surfaces owned cleanup failure and never publishes a proof", async () => {
  await assert.rejects(
    runNativeWriterCanary({
      provider: "claude-code", model: "claude-opus-5", providerVersion: "2.1.227",
      protocol: "stream-json", buildInfo: BUILD, timeoutSeconds: 30, ...fakeWriterRuntime(),
      fixtureFactory: async (...args) => {
        const fixture = await createNativeWriterCanaryFixture(...args);
        return {...fixture, cleanup: async () => {
          await fixture.cleanup();
          throw new Error("simulated owned cleanup failure");
        }};
      }
    }),
    (error) => error.code === "writer_canary_cleanup_failed"
  );
});
