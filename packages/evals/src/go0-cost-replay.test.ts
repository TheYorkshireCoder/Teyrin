import assert from "node:assert/strict";
import test from "node:test";

import {
  GO0_COST_REPLAY_SCHEMA_VERSION,
  buildGo0CoreFixtureManifestV1,
  buildGo0ThirtyJobMixManifestV1,
  computeGo0UnitEconomicsV1,
  replayGo0CostLedgerV1,
  type Go0AttemptRecordV1,
  type Go0PriceTableV1,
} from "./go0-cost-replay.js";

const FIXTURE_PRICES: Go0PriceTableV1 = {
  priceVersion: "fixture-2026-12-20",
  routes: {
    "route-std": {
      cacheWritePer1MUsd: 0.5,
      cachedInputPer1MUsd: 0.1,
      discountedMultiplier: 0.5,
      inputPer1MUsd: 1.0,
      model: "model-standard",
      modelRevision: "2026-12",
      outputPer1MUsd: 4.0,
      pricingStatus: "known",
      provider: "FixtureProvider",
    },
    "route-unknown": {
      cachedInputPer1MUsd: 0,
      inputPer1MUsd: 0,
      model: "model-unpriced",
      modelRevision: "unknown",
      outputPer1MUsd: 0,
      pricingStatus: "unknown",
      provider: "UnpricedProvider",
    },
  },
  usdToGbpRate: 0.8,
};

test("GO-0 manifests define core workbook/code fixtures and full 30-job mix (6 per category)", () => {
  const core = buildGo0CoreFixtureManifestV1();
  assert.equal(core.schemaVersion, GO0_COST_REPLAY_SCHEMA_VERSION);
  assert.equal(core.tasks.length, 2);
  assert.ok(core.tasks.some((t) => t.category === "document"));
  assert.ok(core.tasks.some((t) => t.category === "coding"));

  const thirty = buildGo0ThirtyJobMixManifestV1();
  assert.equal(thirty.tasks.length, 30);
  const counts = new Map<string, number>();
  for (const task of thirty.tasks) {
    counts.set(task.category, (counts.get(task.category) ?? 0) + 1);
  }
  for (const cat of ["chat", "research", "coding", "document", "agent"]) {
    assert.equal(counts.get(cat), 6, `expected 6 tasks in ${cat}`);
  }
});

test("GO-0 replay separates direct vs managed, avoids cached double-billing, and respects discount/cache-loss flags", () => {
  const report = replayGo0CostLedgerV1({
    attempts: [
      {
        attemptId: "a-direct-normal",
        cachedInputTokens: 800_000,
        category: "document",
        channel: "direct",
        elapsedMs: 12_000,
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        routeId: "route-std",
        status: "verified_pass",
        taskId: "go0-core-workbook-edit",
        toolCalls: 3,
      },
      {
        applyDiscount: true,
        attemptId: "a-managed-discounted",
        cachedInputTokens: 800_000,
        category: "coding",
        channel: "managed",
        elapsedMs: 18_000,
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        routeId: "route-std",
        status: "verified_pass",
        taskId: "go0-core-code-multifile",
        toolCalls: 5,
      },
      {
        attemptId: "a-managed-cache-lost",
        cacheLost: true,
        cachedInputTokens: 800_000,
        category: "coding",
        channel: "managed",
        elapsedMs: 21_000,
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        routeId: "route-std",
        status: "verified_pass",
        taskId: "go0-core-code-multifile",
        toolCalls: 5,
      },
    ],
    manifest: buildGo0CoreFixtureManifestV1(),
    priceTable: FIXTURE_PRICES,
  });

  // Uncached: 200k * $1/M = $0.20; Cached: 800k * $0.10/M = $0.08; Output: 100k * $4/M = $0.40 => $0.68
  assert.equal(report.direct.knownSpendUsd, 0.68);
  assert.equal(report.direct.knownSpendGbp, 0.544);
  assert.equal(report.entries[0]?.uncachedInputTokens, 200_000);
  assert.equal(report.entries[0]?.cachedInputTokens, 800_000);

  // Discounted managed: $0.68 * 0.5 = $0.34; Cache-lost managed: 1M * $1 + 100k * $4 = $1.40 => $1.74 total
  assert.equal(report.managed.knownSpendUsd, 1.74);
  assert.equal(report.managed.knownSpendGbp, 1.392);
  assert.equal(report.entries[2]?.cachedInputTokens, 0);
  assert.equal(report.entries[2]?.uncachedInputTokens, 1_000_000);
  assert.equal(report.costPerVerifiedStatus, "ok");
  assert.equal(report.verifiedPassCount, 3);
});

test("GO-0 replay counts parallel workers once each, deduplicates repeated attemptIds, and includes failed spend", () => {
  const parallelAttempt: Go0AttemptRecordV1 = {
    attemptId: "par-1",
    cachedInputTokens: 0,
    category: "agent",
    channel: "managed",
    elapsedMs: 5_000,
    inputTokens: 100_000,
    isParallelSubtask: true,
    outputTokens: 50_000,
    parallelWorkerId: "w1",
    routeId: "route-std",
    status: "verified_pass",
    taskId: "go0-agent-parallel-api-ui",
    toolCalls: 2,
  };
  const report = replayGo0CostLedgerV1({
    attempts: [
      parallelAttempt,
      parallelAttempt, // exact duplicate must be ignored
      {
        ...parallelAttempt,
        attemptId: "par-2",
        isRetry: true,
        parallelWorkerId: "w2",
        status: "failed",
      },
    ],
    priceTable: FIXTURE_PRICES,
  });

  assert.equal(report.duplicateAttemptIds.length, 1);
  assert.equal(report.parallelAttemptCount, 2);
  assert.equal(report.managed.attemptCount, 2);
  assert.equal(report.managed.failedAttemptCount, 1);
  // Each attempt = 0.10 + 0.20 = $0.30; total = $0.60 over 1 verified pass => $0.60/pass
  assert.equal(report.totalKnownSpendUsd, 0.6);
  assert.equal(report.costPerVerifiedSuccessUsd, 0.6);
});

test("GO-0 replay reports unavailable when zero successes or when any price is unknown (never free)", () => {
  const noSuccess = replayGo0CostLedgerV1({
    attempts: [
      {
        attemptId: "fail-only",
        cachedInputTokens: 0,
        category: "coding",
        channel: "direct",
        elapsedMs: 1_000,
        inputTokens: 100_000,
        outputTokens: 25_000,
        routeId: "route-std",
        status: "false_completion",
        taskId: "go0-core-code-multifile",
        toolCalls: 1,
      },
    ],
    priceTable: FIXTURE_PRICES,
  });
  assert.equal(noSuccess.costPerVerifiedStatus, "unavailable_no_success");
  assert.equal(noSuccess.costPerVerifiedSuccessUsd, undefined);
  assert.equal(noSuccess.direct.falseCompletionCount, 1);

  const unknown = replayGo0CostLedgerV1({
    attempts: [
      {
        attemptId: "unk-1",
        cachedInputTokens: 0,
        category: "chat",
        channel: "managed",
        elapsedMs: 1_000,
        inputTokens: 10_000,
        outputTokens: 2_000,
        routeId: "route-unknown",
        status: "verified_pass",
        taskId: "go0-chat-short-summary",
        toolCalls: 0,
      },
    ],
    priceTable: FIXTURE_PRICES,
  });
  assert.equal(unknown.hasUnknownCosts, true);
  assert.deepEqual(unknown.unknownCostAttemptIds, ["unk-1"]);
  assert.equal(unknown.costPerVerifiedStatus, "unavailable_unknown_cost");
  assert.equal(unknown.costPerVerifiedSuccessGbp, undefined);
  assert.equal(unknown.entries[0]?.costUsd, undefined);
});

test("GO-0 replay enforces £6.00 ceiling on managed dispatch and matches £9.99 sensitivity economics", () => {
  // Each attempt: 1M input ($1) + 500k output ($2) = $3.00 * 0.8 = £2.40
  const mk = (id: string): Go0AttemptRecordV1 => ({
    attemptId: id,
    cachedInputTokens: 0,
    category: "agent",
    channel: "managed",
    elapsedMs: 4_000,
    inputTokens: 1_000_000,
    outputTokens: 500_000,
    routeId: "route-std",
    status: "verified_pass",
    taskId: "go0-agent-long-horizon-plan",
    toolCalls: 2,
  });
  const report = replayGo0CostLedgerV1({
    attempts: [mk("c1"), mk("c2"), mk("c3"), mk("c4")],
    ceilingGbp: 6.0,
    priceTable: FIXTURE_PRICES,
  });

  // £2.40 + £2.40 = £4.80 allowed; 3rd (£7.20 > £6.00) halts further managed dispatch.
  assert.equal(report.stoppedByCeiling, true);
  assert.deepEqual(report.blockedAttemptIds, ["c3", "c4"]);
  assert.equal(report.managed.knownSpendGbp, 4.8);

  const e3 = computeGo0UnitEconomicsV1({ supplierSpendGbp: 3 });
  const e407 = computeGo0UnitEconomicsV1({ supplierSpendGbp: 4.07 });
  const e5 = computeGo0UnitEconomicsV1({ supplierSpendGbp: 5 });
  const e8 = computeGo0UnitEconomicsV1({ supplierSpendGbp: 8 });
  assert.equal(e3.contributionGbp, 4.41);
  assert.equal(e3.exceedsEarlyWarning407, false);
  assert.equal(e407.exceedsEarlyWarning407, false);
  assert.equal(e5.contributionGbp, 2.41);
  assert.equal(e5.exceedsEarlyWarning407, true);
  assert.equal(e8.contributionGbp, -0.59);
});
