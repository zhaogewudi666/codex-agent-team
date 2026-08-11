#!/usr/bin/env node

import {pathToFileURL} from "node:url";

export const TEST_SIMULATION_PERMIT = Symbol("agent-team-test-update-simulation");

export async function runBootstrap({
  mode = "production",
  permit = null,
  providers = [],
  coordinator = null,
  launch = null
} = {}) {
  if (mode === "desktop") {
    return Object.freeze({status: "host_restart_required", launched: false, updates: []});
  }
  if (mode !== "test-simulation") {
    return Object.freeze({status: "activation_disabled", launched: false, updates: []});
  }
  if (permit !== TEST_SIMULATION_PERMIT || typeof coordinator?.simulateUpdate !== "function" || typeof launch !== "function") {
    return Object.freeze({status: "activation_disabled", launched: false, updates: []});
  }
  const updates = [];
  for (const provider of providers) {
    updates.push(await coordinator.simulateUpdate({provider}));
  }
  const launchResult = await launch();
  return Object.freeze({status: "launched", launched: true, updates, launch: launchResult});
}

if (typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv.includes("--desktop") ? "desktop" : "production";
  process.stdout.write(`${JSON.stringify(await runBootstrap({mode}))}\n`);
}
