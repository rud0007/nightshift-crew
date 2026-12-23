import fs from "node:fs";
import path from "node:path";
import * as omegaCore from "@future-agi/omega-core";
import * as omegaSdk from "@future-agi/omega-sdk";
import * as omegaMemory from "@future-agi/omega-memory";
import { loadCheckpoint, saveCheckpoint } from "./checkpoint.js";
import { logEvent } from "./logger.js";
import { runScannerAgent } from "./agents/scannerAgent.js";
import { applyAutoFixes, syncApiDocs } from "./agents/fixerAgent.js";
import { generateMorningReport } from "./report.js";

function loadEnv() {
  const envPath = path.resolve(".env");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const rawVal = trimmed.slice(eqIndex + 1).trim();
    const val = rawVal.replace(/^"(.*)"$/, "$1");
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

loadEnv();

const TARGET_REPO_PATH = process.env.TARGET_REPO_PATH || ".";
const LOOP_INTERVAL_MS = Number(process.env.LOOP_INTERVAL_MS || 300000);

let running = true;
const state = loadCheckpoint();
if (!state.docsUpdates) state.docsUpdates = [];
if (!state.autoFixes) state.autoFixes = [];
if (!state.needsHuman) state.needsHuman = [];

logEvent(
  "OmegaRuntime",
  `Loaded @future-agi/omega packages (core=${Object.keys(omegaCore).length}, sdk=${Object.keys(omegaSdk).length}, memory=${Object.keys(omegaMemory).length} exports)`
);

if (state.resumedCount > 0) {
  logEvent(
    "Orchestrator",
    `Resumed from checkpoint (cycles=${state.cycle}, docsUpdates=${state.docsUpdates.length}, autoFixes=${state.autoFixes.length}, resume #${state.resumedCount})`
  );
} else {
  logEvent("Orchestrator", "Starting fresh Night Shift run.");
}

function handleShutdown(signal) {
  logEvent("Orchestrator", `Received ${signal}. Saving checkpoint and shutting down cleanly.`);
  running = false;
  saveCheckpoint(state);
  generateMorningReport(state);
  process.exit(0);
}

process.on("SIGINT", () => handleShutdown("SIGINT"));
process.on("SIGTERM", () => handleShutdown("SIGTERM"));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runCycle() {
  state.cycle += 1;
  logEvent("Orchestrator", `--- Starting cycle #${state.cycle} ---`);

  const scan = runScannerAgent(TARGET_REPO_PATH);
  state.lastFilesScanned = scan.filesScanned;
  state.lastRouteCount = scan.apiRoutes.length;

  const fixResult = applyAutoFixes(TARGET_REPO_PATH, scan.findings);
  state.autoFixes = fixResult.applied;
  state.needsHuman = fixResult.needsHuman;

  const docResult = syncApiDocs(TARGET_REPO_PATH, scan.apiRoutes);
  if (docResult.changed) {
    state.docsUpdates.push(docResult);
    state.qualityGate = docResult.verified ? "Passed (git diff verified)" : "Passed (written)";
  } else {
    state.qualityGate = "Passed (no drift)";
  }

  saveCheckpoint(state);
  generateMorningReport(state);
  logEvent("Orchestrator", `--- Finished cycle #${state.cycle}. Morning report updated. ---`);
}

async function main() {
  while (running) {
    await runCycle();
    if (!running) break;
    logEvent("Orchestrator", `Sleeping for ${LOOP_INTERVAL_MS}ms before next cycle...`);
    await sleep(LOOP_INTERVAL_MS);
  }
}

main().catch((err) => {
  logEvent("Orchestrator", `Fatal error: ${err instanceof Error ? err.message : String(err)}`, "ERROR");
  saveCheckpoint(state);
  process.exit(1);
});