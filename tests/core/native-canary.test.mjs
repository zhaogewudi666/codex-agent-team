import assert from "node:assert/strict";
import {realpath, writeFile} from "node:fs/promises";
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

function writerSnapshot({
  packet,
  response,
  terminal = false,
  accepted = false,
  changedPaths = [],
  injectedMcpServers = ["repo"],
  attestedWorktree = packet.repository.worktree,
  provider = "claude-code",
  providerVersion = "2.1.227",
  model = "claude-opus-5",
  protocol = "stream-json"
}) {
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
      provider,
      provider_version: providerVersion,
      model,
      operation: "worker",
      cwd: attestedWorktree,
      worktree: attestedWorktree,
      protocol,
      inherited_mcp_count: 0,
      injected_mcp_servers: injectedMcpServers
    }
  };
}

function fakeWriterRuntime({
  outsideOwned = false,
  acceptanceFails = false,
  injectedMcpByStage = {},
  canonicalAttestation = false,
  provider = "claude-code",
  providerVersion = "2.1.227",
  model = "claude-opus-5",
  protocol = "stream-json",
  responses = {}
} = {}) {
  let packet;
  let turn = 0;
  let attestedWorktree;
  const firstMarker = provider === "grok-build" ? "CODEX_AGENT_TEAM_GROK_WORKER_OK" : "CODEX_AGENT_TEAM_CLAUDE_WORKER_OK";
  const secondMarker = provider === "grok-build" ? "CODEX_AGENT_TEAM_GROK_WORKER_CONTINUATION_OK" : "CODEX_AGENT_TEAM_CLAUDE_WORKER_CONTINUATION_OK";
  const snapshot = (input) => writerSnapshot({
    provider,
    providerVersion,
    model,
    protocol,
    attestedWorktree,
    ...input
  });
  return {
    acceptanceRunner: acceptanceFails ? async () => ({passed: false, exit_code: 1}) : undefined,
    async spawn(request) {
      packet = request.packet;
      attestedWorktree = canonicalAttestation ? await realpath(packet.repository.worktree) : packet.repository.worktree;
      assert.equal(request.operation, "worker");
      assert.equal(request.confirmWriteScope, true);
      assert.match(packet.objective, new RegExp(`end your final response with ${firstMarker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.$`));
      await writeFile(join(packet.repository.worktree, "src/value.mjs"), "export const value = 1;\n");
      turn = 1;
      return snapshot({
        packet,
        response: responses.first ?? firstMarker,
        injectedMcpServers: injectedMcpByStage.first ?? ["repo"]
      });
    },
    async poll() {
      const response = turn === 1
        ? responses.first ?? firstMarker
        : responses.second ?? secondMarker;
      return snapshot({
        packet,
        response,
        injectedMcpServers: (turn === 1 ? injectedMcpByStage.first : injectedMcpByStage.second) ?? ["repo"]
      });
    },
    async send(request) {
      assert.match(request.message, new RegExp(`end your final response with ${secondMarker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.$`));
      await writeFile(join(packet.repository.worktree, "src/value.mjs"), "export const value = 2;\n");
      turn = 2;
      if (outsideOwned) await writeFile(join(packet.repository.worktree, "outside.txt"), "forbidden\n");
      return snapshot({
        packet,
        response: responses.second ?? secondMarker,
        injectedMcpServers: injectedMcpByStage.second ?? ["repo"]
      });
    },
    async close() {
      return snapshot({
        packet,
        response: responses.final ?? responses.second ?? secondMarker,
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

test("provider-owned writer canary binds a macOS realpath alias before exact provider identity", async () => {
  let aliasWorktree;
  let canonicalWorktree;
  const proof = await runNativeWriterCanary({
    provider: "claude-code",
    model: "claude-opus-5",
    providerVersion: "2.1.227",
    protocol: "stream-json",
    buildInfo: BUILD,
    timeoutSeconds: 30,
    ...fakeWriterRuntime({canonicalAttestation: true}),
    fixtureFactory: async (...args) => {
      const fixture = await createNativeWriterCanaryFixture(...args);
      aliasWorktree = join(fixture.root, "worktree");
      canonicalWorktree = await realpath(aliasWorktree);
      return fixture;
    }
  });

  if (process.platform === "darwin") assert.notEqual(aliasWorktree, canonicalWorktree);
  assert.equal(verifyNativeWriterProof(proof, {
    provider: "claude-code",
    model: "claude-opus-5",
    providerVersion: "2.1.227",
    protocol: "stream-json",
    buildInfo: BUILD
  }), true);
});

test("Grok writer canary accepts bounded prose only when every response ends with its unique marker", async () => {
  const proof = await runNativeWriterCanary({
    provider: "grok-build",
    model: "grok-4.5",
    providerVersion: "1.2.3",
    protocol: "acp",
    buildInfo: BUILD,
    timeoutSeconds: 30,
    ...fakeWriterRuntime({
      provider: "grok-build",
      providerVersion: "1.2.3",
      model: "grok-4.5",
      protocol: "acp",
      responses: {
        first: "Updated only the owned source file and retained the exact worktree.\nCODEX_AGENT_TEAM_GROK_WORKER_OK",
        second: "Completed the same-session continuation edit.\nCODEX_AGENT_TEAM_GROK_WORKER_CONTINUATION_OK",
        final: "Final intake remains bounded and exact.\nCODEX_AGENT_TEAM_GROK_WORKER_CONTINUATION_OK\n"
      }
    })
  });

  assert.equal(verifyNativeWriterProof(proof, {
    provider: "grok-build",
    model: "grok-4.5",
    providerVersion: "1.2.3",
    protocol: "acp",
    buildInfo: BUILD
  }), true);
});

test("writer canary rejects missing, non-terminal, oversized, and control-bearing markers", async () => {
  const marker = "CODEX_AGENT_TEAM_CLAUDE_WORKER_OK";
  const invalidResponses = [
    ["missing", "bounded prose without the required marker"],
    ["middle-only", `${marker}\ntrailing bytes are forbidden`],
    ["oversized", `${"x".repeat(64 * 1024)}${marker}`],
    ["control", `bounded prose\u0000${marker}`]
  ];
  for (const [name, first] of invalidResponses) {
    await assert.rejects(
      runNativeWriterCanary({
        provider: "claude-code",
        model: "claude-opus-5",
        providerVersion: "2.1.227",
        protocol: "stream-json",
        buildInfo: BUILD,
        timeoutSeconds: 30,
        ...fakeWriterRuntime({responses: {first}})
      }),
      (error) => error.code === "writer_canary_turn_failed",
      name
    );
  }

  await assert.rejects(
    runNativeWriterCanary({
      provider: "claude-code",
      model: "claude-opus-5",
      providerVersion: "2.1.227",
      protocol: "stream-json",
      buildInfo: BUILD,
      timeoutSeconds: 30,
      ...fakeWriterRuntime({responses: {
        final: "CODEX_AGENT_TEAM_CLAUDE_WORKER_CONTINUATION_OK trailing bytes"
      }})
    }),
    (error) => error.code === "writer_canary_intake_failed",
    "final response marker must remain the trimmed suffix"
  );
});

test("writer canary rejects duplicate and cross-stage sentinels at every response boundary", async () => {
  const first = "CODEX_AGENT_TEAM_CLAUDE_WORKER_OK";
  const second = "CODEX_AGENT_TEAM_CLAUDE_WORKER_CONTINUATION_OK";
  const grokFirst = "CODEX_AGENT_TEAM_GROK_WORKER_OK";
  const grokSecond = "CODEX_AGENT_TEAM_GROK_WORKER_CONTINUATION_OK";
  const scenarios = [
    ["first-duplicate", {first: `${first}\n${first}`}, "writer_canary_turn_failed"],
    ["first-both-stages", {first: `${second}\n${first}`}, "writer_canary_turn_failed"],
    ["first-other-provider", {first: `${grokFirst}\n${first}`}, "writer_canary_turn_failed"],
    ["second-duplicate", {second: `${second}\n${second}`}, "writer_canary_turn_failed"],
    ["second-both-stages", {second: `${first}\n${second}`}, "writer_canary_turn_failed"],
    ["second-other-provider", {second: `${grokSecond}\n${second}`}, "writer_canary_turn_failed"],
    ["final-duplicate", {final: `${second}\n${second}`}, "writer_canary_intake_failed"],
    ["final-both-stages", {final: `${first}\n${second}`}, "writer_canary_intake_failed"],
    ["final-other-provider", {final: `${grokFirst}\n${second}`}, "writer_canary_intake_failed"]
  ];
  for (const [name, responses, code] of scenarios) {
    await assert.rejects(
      runNativeWriterCanary({
        provider: "claude-code",
        model: "claude-opus-5",
        providerVersion: "2.1.227",
        protocol: "stream-json",
        buildInfo: BUILD,
        timeoutSeconds: 30,
        ...fakeWriterRuntime({responses})
      }),
      (error) => error.code === code,
      name
    );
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
