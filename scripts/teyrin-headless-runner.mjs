#!/usr/bin/env node
/**
 * Teyrin Always-On Headless Background Runner CLI.
 *
 * Designed for unattended operation on a home Mac mini, always-on office PC,
 * or private server so scheduled checks, standing rules, and follow-ups stay
 * active even when your primary laptop is asleep.
 *
 * Usage:
 *   node scripts/teyrin-headless-runner.mjs [--once] [--data-dir <path>]
 *     [--interval-minutes <n>] [--max-daily-spend-cents <n>]
 *     [--quiet-start HH:MM] [--quiet-end HH:MM]
 */
import { homedir } from "node:os";
import { join } from "node:path";

import { HeadlessRunnerService } from "../apps/desktop/dist/main/headless-runner.js";

function readArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return fallback;
  return process.argv[idx + 1];
}

const runOnce = process.argv.includes("--once");
const dataDirectory = readArg(
  "--data-dir",
  join(homedir(), ".teyrin", "headless-runner"),
);
const intervalMinutes = Number(readArg("--interval-minutes", "15")) || 15;
const maxDailySpendUsdCents =
  Number(readArg("--max-daily-spend-cents", "500")) || 500;
const quietHoursStart = readArg("--quiet-start", "22:00");
const quietHoursEnd = readArg("--quiet-end", "08:00");

const runner = new HeadlessRunnerService({
  config: {
    dataDirectory,
    intervalMinutes,
    keepAlive: !runOnce,
    maxConsecutiveErrors: 5,
    maxDailySpendUsdCents,
    quietHoursEnabled: true,
    quietHoursEnd,
    quietHoursStart,
  },
  onTick: async () => ({
    notConfigured: true,
    note: "No live background connectors attached to standalone CLI yet; no actions executed.",
    spendUsdCents: 0,
    stagedApprovals: 0,
    surfacedItems: 0,
  }),
});

if (runOnce) {
  const cycle = await runner.tickNow();
  console.log(
    JSON.stringify(
      {
        cycle,
        status: runner.getStatus(),
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

runner.start();
await runner.tickNow();
console.log(
  `Teyrin headless background runner active (interval=${intervalMinutes}m, dataDir=${dataDirectory}).`,
);

function shutdown() {
  runner.stop();
  console.log("Teyrin headless background runner stopped cleanly.");
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
