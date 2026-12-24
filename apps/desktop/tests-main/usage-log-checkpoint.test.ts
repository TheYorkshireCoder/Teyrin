import assert from "node:assert/strict";
import test from "node:test";

import { UsageLog, type UsageLogStateV1 } from "../src/main/usage-log.js";

function memoryStore() {
  let state: UsageLogStateV1 | undefined;
  return {
    get: () => state,
    load: () => state,
    save: (next: UsageLogStateV1) => {
      state = next;
    },
  };
}

test("UsageLog.record checkpoints same runId idempotently without double-counting requests or spend", () => {
  const store = memoryStore();
  let current = new Date("2026-12-19T10:00:00.000Z");
  const log = new UsageLog(store, () => current);

  // Round 1 checkpoint.
  log.record({
    cacheReadTokens: 8_000,
    completionTokens: 500,
    costUsd: 0.05,
    model: "deepseek-flash",
    promptTokens: 10_000,
    provider: "DeepSeek",
    runId: "run-timeout-1",
    spendProvenance: "provider_reported",
  });

  // Round 2 checkpoint (same runId, cumulative totals).
  current = new Date("2026-12-19T10:05:00.000Z");
  log.record({
    cacheReadTokens: 22_000,
    completionTokens: 1_200,
    costUsd: 0.12,
    model: "deepseek-flash",
    promptTokens: 25_000,
    provider: "DeepSeek",
    runId: "run-timeout-1",
    spendProvenance: "provider_reported",
  });

  const summary = log.summary();
  assert.equal(summary.today.requests, 1);
  assert.equal(summary.today.unpricedRequests, 0);
  assert.ok(Math.abs(summary.today.costUsd - 0.12) < 1e-9);
  const run = log.forRun("run-timeout-1");
  assert.equal(run?.promptTokens, 25_000);
  assert.equal(run?.cacheReadTokens, 22_000);
  assert.equal(run?.completionTokens, 1_200);
  assert.equal(run?.costUsd, 0.12);
});

test("UsageLog.record preserves unknown cost as undefined and unpricedRequests count across updates", () => {
  const store = memoryStore();
  const log = new UsageLog(store, () => new Date("2026-12-19T10:00:00.000Z"));

  log.record({
    completionTokens: 300,
    costUsd: 0.04,
    model: "custom-model",
    promptTokens: 2_000,
    provider: "Custom",
    runId: "run-unpriced-1",
    spendProvenance: "token_estimated",
  });

  // Subsequent round had unknown price: preserve known $0.04 floor while
  // marking the run partial/unknown_reserved — NEVER wipe known spend to $0.
  log.record({
    completionTokens: 900,
    model: "custom-model",
    promptTokens: 7_000,
    provider: "Custom",
    runId: "run-unpriced-1",
    spendProvenance: "unknown_reserved",
  });

  const summary = log.summary();
  assert.equal(summary.today.requests, 1);
  assert.equal(summary.today.unpricedRequests, 1);
  assert.ok(Math.abs(summary.today.costUsd - 0.04) < 1e-9);
  const run = log.forRun("run-unpriced-1");
  assert.ok(run?.costUsd !== undefined && Math.abs(run.costUsd - 0.04) < 1e-9);
  assert.equal(run?.costCompleteness, "partial");
  assert.equal(run?.hasUnpricedUsage, true);
  assert.equal(run?.spendProvenance, "unknown_reserved");
  assert.equal(run?.promptTokens, 7_000);
});
