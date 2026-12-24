import assert from "node:assert/strict";
import test from "node:test";

import {
  UsageLog,
  localDay,
  type RollingSpendCapsSnapshotV1,
  type UsageLogStateV1,
} from "../src/main/usage-log.js";

function memoryStore(initial?: UsageLogStateV1) {
  let state = initial ? structuredClone(initial) : undefined;
  return {
    get: () => state,
    load: () => (state ? structuredClone(state) : undefined),
    save: (next: UsageLogStateV1) => {
      state = structuredClone(next);
    },
  };
}

const ONE_DOLLAR_CAPS: RollingSpendCapsSnapshotV1 = {
  dailyUsdCents: 100,
  monthlyUsdCents: 100,
  weeklyUsdCents: 100,
};

test("1. concurrent workers on a shared cap cannot over-commit headroom", () => {
  const store = memoryStore();
  const log = new UsageLog(store, () => new Date("2026-12-20T10:00:00.000Z"));

  const w1 = log.tryReserveRollingSpend({
    caps: ONE_DOLLAR_CAPS,
    estimatedSpendUsd: 0.45,
    reservationId: "worker-1",
  });
  const w2 = log.tryReserveRollingSpend({
    caps: ONE_DOLLAR_CAPS,
    estimatedSpendUsd: 0.45,
    reservationId: "worker-2",
  });
  const w3 = log.tryReserveRollingSpend({
    caps: ONE_DOLLAR_CAPS,
    estimatedSpendUsd: 0.2,
    reservationId: "worker-3",
  });

  assert.equal(w1.ok, true);
  assert.equal(w2.ok, true);
  assert.equal(w3.ok, false);
  assert.equal(log.remainingRollingHeadroomUsd(ONE_DOLLAR_CAPS), 0.1);

  if (w1.ok) w1.release();
  assert.equal(log.remainingRollingHeadroomUsd(ONE_DOLLAR_CAPS), 0.55);
  const w3Retry = log.tryReserveRollingSpend({
    caps: ONE_DOLLAR_CAPS,
    estimatedSpendUsd: 0.2,
    reservationId: "worker-3",
  });
  assert.equal(w3Retry.ok, true);
});

test("2. lost response persists pending settlement across restart, fails closed, and restores headroom on reconcile", () => {
  const store = memoryStore();
  const firstClock = () => new Date("2026-12-20T11:00:00.000Z");
  const log1 = new UsageLog(store, firstClock);

  const res = log1.tryReserveRollingSpend({
    caps: ONE_DOLLAR_CAPS,
    estimatedSpendUsd: 0.7,
    reservationId: "res-lost-1",
  });
  assert.equal(res.ok, true);

  // Simulate lost HTTP response after dispatch: move reservation into durable pending store.
  const pending = log1.markSettlementPending({
    model: "test-model",
    provider: "TestProvider",
    reservationId: "res-lost-1",
    reservedUsd: 0.7,
    roundId: "r1",
    runId: "run-lost-1",
  });
  assert.equal(pending.status, "pending");
  assert.equal(log1.inFlightReservedUsd(), 0);
  assert.equal(log1.pendingReservedUsd(), 0.7);
  assert.equal(log1.hasUncertainPendingBalance(), true);

  // Calling markSettlementPending again is idempotent.
  const pendingAgain = log1.markSettlementPending({
    model: "test-model",
    provider: "TestProvider",
    reservationId: "res-lost-1",
    reservedUsd: 0.99,
    roundId: "r1",
    runId: "run-lost-1",
  });
  assert.equal(pendingAgain.reservedUsd, 0.7);

  // Restart into a brand-new UsageLog instance sharing persisted store.
  const log2 = new UsageLog(store, () => new Date("2026-12-20T11:05:00.000Z"));
  assert.equal(log2.hasUncertainPendingBalance(), true);
  assert.equal(log2.pendingReservedUsd(), 0.7);
  assert.equal(log2.remainingRollingHeadroomUsd(ONE_DOLLAR_CAPS), 0.3);

  const blocked = log2.tryReserveRollingSpend({
    caps: ONE_DOLLAR_CAPS,
    estimatedSpendUsd: 0.5,
    reservationId: "res-next",
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.match(blocked.reason, /pending/iu);
    assert.equal(blocked.inFlightReservedUsd, 0.7);
  }

  // Reconcile with actual lower billed cost restores exact headroom.
  const rec = log2.reconcilePendingSettlement({
    outcome: "reconciled",
    reservationId: "res-lost-1",
    round: {
      attemptStatus: "completed",
      costClass: "provider_reported",
      inputTokens: 1_000,
      knownCostUsd: 0.25,
      outputTokens: 200,
    },
  });
  assert.equal(rec.reconciled, true);
  assert.equal(rec.alreadySettled, false);
  assert.equal(log2.hasUncertainPendingBalance(), false);
  assert.equal(log2.pendingReservedUsd(), 0);
  assert.equal(log2.remainingRollingHeadroomUsd(ONE_DOLLAR_CAPS), 0.75);
  assert.equal(log2.forRun("run-lost-1")?.knownCostUsd, 0.25);

  // Subsequent record() and markTaskOutcome() preserve settled history cleanly.
  log2.markTaskOutcome("run-lost-1", "succeeded");
  assert.equal(log2.pendingSettlements().length, 1);
  assert.equal(log2.pendingSettlements()[0]?.status, "reconciled");
});

test("3. late duplicate (runId, roundId) and duplicate reconcile are idempotent", () => {
  const store = memoryStore();
  const log = new UsageLog(store, () => new Date("2026-12-20T12:00:00.000Z"));

  log.markSettlementPending({
    model: "test-model",
    provider: "TestProvider",
    reservationId: "res-dup-1",
    reservedUsd: 0.5,
    roundId: "r1",
    runId: "run-dup-1",
  });
  const first = log.reconcilePendingSettlement({
    outcome: "reconciled",
    reservationId: "res-dup-1",
    round: {
      attemptStatus: "completed",
      costClass: "provider_reported",
      inputTokens: 2_000,
      knownCostUsd: 0.18,
      outputTokens: 400,
    },
  });
  assert.equal(first.reconciled, true);

  const second = log.reconcilePendingSettlement({
    outcome: "reconciled",
    reservationId: "res-dup-1",
    round: {
      attemptStatus: "completed",
      costClass: "provider_reported",
      inputTokens: 2_000,
      knownCostUsd: 0.18,
      outputTokens: 400,
    },
  });
  assert.equal(second.reconciled, false);
  assert.equal(second.alreadySettled, true);

  // Late duplicate recordRound with same (runId, roundId) must not double count.
  log.recordRound({
    attemptStatus: "completed",
    costClass: "provider_reported",
    inputTokens: 2_000,
    knownCostUsd: 0.18,
    model: "test-model",
    outputTokens: 400,
    provider: "TestProvider",
    roundId: "r1",
    runId: "run-dup-1",
  });
  assert.equal(log.summary().today.costUsd, 0.18);
  assert.equal(log.roundsForRun("run-dup-1").length, 1);
});

test("4. midnight rollover keeps reconciled pending spend pinned to original localDay", () => {
  const store = memoryStore();
  let now = new Date("2026-12-20T23:55:00");
  const dayOne = localDay(now);
  const log = new UsageLog(store, () => now);

  log.markSettlementPending({
    model: "test-model",
    provider: "TestProvider",
    reservationId: "res-midnight-1",
    reservedUsd: 0.4,
    roundId: "r1",
    runId: "run-midnight-1",
  });

  // Advance past local midnight before reconciling.
  now = new Date("2026-12-21T00:10:00");
  const dayTwo = localDay(now);
  assert.notEqual(dayOne, dayTwo);

  // Pending still blocks across rolling window until reconciled.
  assert.equal(log.remainingRollingHeadroomUsd(ONE_DOLLAR_CAPS), 0.6);

  log.reconcilePendingSettlement({
    outcome: "reconciled",
    reservationId: "res-midnight-1",
    round: {
      attemptStatus: "completed",
      costClass: "provider_reported",
      inputTokens: 1_500,
      knownCostUsd: 0.3,
      occurredAt: now.toISOString(),
      outputTokens: 300,
    },
  });

  const saved = store.get()!;
  assert.equal(saved.days[dayOne]?.costUsd, 0.3);
  assert.equal(saved.days[dayTwo]?.costUsd ?? 0, 0);
  assert.equal(log.roundsForRun("run-midnight-1")[0]?.localDay, dayOne);
});

test("5. provider-reported cost replaces earlier token_estimated cost without double counting", () => {
  const store = memoryStore();
  const log = new UsageLog(store, () => new Date("2026-12-20T14:00:00.000Z"));

  log.recordRound({
    attemptStatus: "completed",
    costClass: "token_estimated",
    estimatedCostUsd: 0.22,
    inputTokens: 4_000,
    model: "test-model",
    outputTokens: 800,
    provider: "TestProvider",
    roundId: "r1",
    runId: "run-rate-change",
  });
  assert.equal(log.summary().today.costUsd, 0.22);
  assert.equal(log.summary().today.estimatedCostUsd, 0.22);
  assert.equal(log.summary().today.knownCostUsd, 0);

  // Authoritative provider invoice arrives at a different rate.
  log.recordRound({
    attemptStatus: "completed",
    costClass: "provider_reported",
    inputTokens: 4_000,
    knownCostUsd: 0.19,
    model: "test-model",
    outputTokens: 800,
    provider: "TestProvider",
    roundId: "r1",
    runId: "run-rate-change",
  });
  assert.equal(log.summary().today.costUsd, 0.19);
  assert.equal(log.summary().today.estimatedCostUsd, 0);
  assert.equal(log.summary().today.knownCostUsd, 0.19);
  assert.equal(log.forRun("run-rate-change")?.totalKnownCostUsd, 0.19);
});

test("6. fallback to a second model preserves round-1 partial cost cleanly", () => {
  const store = memoryStore();
  const log = new UsageLog(store, () => new Date("2026-12-20T15:00:00.000Z"));

  log.recordRound({
    attemptStatus: "failed",
    costClass: "provider_reported",
    inputTokens: 3_000,
    knownCostUsd: 0.09,
    model: "primary-model",
    outputTokens: 150,
    provider: "ProviderA",
    roundId: "r1",
    runId: "run-fallback",
  });
  log.recordRound({
    attemptStatus: "completed",
    costClass: "token_estimated",
    estimatedCostUsd: 0.14,
    inputTokens: 3_200,
    isRetry: true,
    model: "fallback-model",
    outputTokens: 400,
    provider: "ProviderB",
    roundId: "r2",
    runId: "run-fallback",
  });

  const run = log.forRun("run-fallback")!;
  assert.equal(run.totalKnownCostUsd, 0.23);
  assert.equal(run.failedAttemptCostUsd, 0.09);
  assert.equal(run.retryCostUsd, 0.14);
  assert.equal(run.byModel?.length, 2);
});

test("7. hard billing error releasing unused reservation preserves prior settled spend", () => {
  const store = memoryStore();
  const log = new UsageLog(store, () => new Date("2026-12-20T16:00:00.000Z"));

  log.recordRound({
    attemptStatus: "completed",
    costClass: "provider_reported",
    inputTokens: 1_000,
    knownCostUsd: 0.35,
    model: "test-model",
    outputTokens: 200,
    provider: "TestProvider",
    roundId: "r1",
    runId: "run-prior",
  });
  log.markSettlementPending({
    model: "test-model",
    provider: "TestProvider",
    reservationId: "res-hard-err",
    reservedUsd: 0.5,
    roundId: "r2",
    runId: "run-hard-err",
  });

  const released = log.reconcilePendingSettlement({
    outcome: "released",
    reservationId: "res-hard-err",
  });
  assert.equal(released.reconciled, true);
  assert.equal(released.settlement?.settledCostUsd, 0);
  assert.equal(log.hasUncertainPendingBalance(), false);
  assert.equal(log.summary().today.costUsd, 0.35);
  assert.equal(log.remainingRollingHeadroomUsd(ONE_DOLLAR_CAPS), 0.65);

  // Confirm record() preserves pending settlements array.
  log.record({
    completionTokens: 10,
    costUsd: 0.05,
    model: "test-model",
    promptTokens: 50,
    provider: "TestProvider",
    runId: "run-legacy",
    spendProvenance: "token_estimated",
  });
  assert.equal(log.pendingSettlements().length, 1);
  assert.equal(log.pendingSettlements()[0]?.status, "released");
});
