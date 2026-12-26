import assert from "node:assert/strict";
import test from "node:test";

import {
  UsageLog,
  localDay,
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

test("known $0.12 spend followed by an unpriced round stays $0.12 and marks run partial", () => {
  const store = memoryStore();
  const log = new UsageLog(store, () => new Date("2026-12-19T10:00:00.000Z"));

  log.recordRound({
    attemptStatus: "completed",
    cachedTokens: 8_000,
    costClass: "provider_reported",
    inputTokens: 10_000,
    knownCostUsd: 0.12,
    model: "deepseek-flash",
    outputTokens: 600,
    provider: "DeepSeek",
    roundId: "r1",
    runId: "run-partial-1",
  });
  log.recordRound({
    attemptStatus: "completed",
    costClass: "unpriced",
    inputTokens: 4_000,
    model: "mystery-model",
    outputTokens: 300,
    provider: "Custom",
    roundId: "r2",
    runId: "run-partial-1",
  });

  const run = log.forRun("run-partial-1");
  assert.ok(run);
  assert.equal(run.costUsd, 0.12);
  assert.equal(run.knownCostUsd, 0.12);
  assert.equal(run.totalKnownCostUsd, 0.12);
  assert.equal(run.costCompleteness, "partial");
  assert.equal(run.hasUnpricedUsage, true);
  assert.equal(run.unpricedRounds, 1);
  assert.equal(run.executionRounds, 2);
  assert.equal(run.apiRequests, 2);

  const summary = log.summary();
  assert.equal(summary.today.costUsd, 0.12);
  assert.equal(summary.today.knownCostUsd, 0.12);
  assert.equal(summary.today.unpricedRounds, 1);
  assert.equal(summary.today.unpricedRequests, 1);
  assert.equal(summary.today.userTasks, 1);
  assert.equal(summary.today.executionRounds, 2);
});

test("switching models mid-run attributes tokens and spend per model accurately", () => {
  const store = memoryStore();
  const log = new UsageLog(store, () => new Date("2026-12-19T12:00:00.000Z"));

  log.recordRound({
    agentId: "worker",
    attemptStatus: "completed",
    costClass: "provider_reported",
    inputTokens: 5_000,
    knownCostUsd: 0.03,
    model: "deepseek-flash",
    outputTokens: 400,
    provider: "DeepSeek",
    roundId: "r1",
    runId: "run-multi-model",
  });
  log.recordRound({
    agentId: "reviewer",
    attemptStatus: "completed",
    costClass: "token_estimated",
    estimatedCostUsd: 0.15,
    inputTokens: 6_000,
    model: "claude-sonnet-4",
    outputTokens: 800,
    provider: "Anthropic",
    roundId: "r2",
    runId: "run-multi-model",
  });

  const run = log.forRun("run-multi-model");
  assert.ok(run?.byModel);
  assert.equal(run.byModel.length, 2);
  const ds = run.byModel.find((m) => m.model === "deepseek-flash");
  const cl = run.byModel.find((m) => m.model === "claude-sonnet-4");
  assert.equal(ds?.knownCostUsd, 0.03);
  assert.equal(ds?.inputTokens, 5_000);
  assert.equal(cl?.estimatedCostUsd, 0.15);
  assert.equal(cl?.inputTokens, 6_000);
  assert.equal(run.costUsd, 0.18);
});

test("idempotent round checkpoints and estimated->reported reconciliation avoid double counting", () => {
  const store = memoryStore();
  const log = new UsageLog(store, () => new Date("2026-12-19T14:00:00.000Z"));

  log.recordRound({
    attemptStatus: "completed",
    costClass: "token_estimated",
    estimatedCostUsd: 0.1,
    inputTokens: 5_000,
    model: "deepseek-flash",
    outputTokens: 500,
    provider: "DeepSeek",
    roundId: "r1",
    runId: "run-reconcile",
  });
  // Reconcile same round with exact provider-reported total $0.08.
  log.recordRound({
    attemptStatus: "completed",
    costClass: "provider_reported",
    inputTokens: 5_000,
    knownCostUsd: 0.08,
    model: "deepseek-flash",
    outputTokens: 500,
    provider: "DeepSeek",
    roundId: "r1",
    runId: "run-reconcile",
  });

  const summary = log.summary();
  assert.equal(summary.today.costUsd, 0.08);
  assert.equal(summary.today.knownCostUsd, 0.08);
  assert.equal(summary.today.estimatedCostUsd, 0);
  assert.equal(summary.today.executionRounds, 1);
  assert.equal(summary.today.userTasks, 1);
});

test("midnight local date boundary pins Round 1 to Day 1 and Round 2 to Day 2", () => {
  const store = memoryStore();
  const day1 = new Date(2026, 11, 19, 23, 58, 0);
  const day2 = new Date(2026, 11, 20, 0, 2, 0);
  let now = day1;
  const log = new UsageLog(store, () => now);

  log.recordRound({
    attemptStatus: "completed",
    costClass: "provider_reported",
    inputTokens: 1_000,
    knownCostUsd: 0.05,
    model: "deepseek-flash",
    occurredAt: day1.toISOString(),
    outputTokens: 200,
    provider: "DeepSeek",
    roundId: "r1",
    runId: "run-midnight",
  });
  now = day2;
  log.recordRound({
    attemptStatus: "completed",
    costClass: "provider_reported",
    inputTokens: 2_000,
    knownCostUsd: 0.07,
    model: "deepseek-flash",
    occurredAt: day2.toISOString(),
    outputTokens: 300,
    provider: "DeepSeek",
    roundId: "r2",
    runId: "run-midnight",
  });

  const raw = store.get()!;
  assert.equal(raw.days[localDay(day1)]?.costUsd, 0.05);
  assert.equal(raw.days[localDay(day2)]?.costUsd, 0.07);
  assert.equal(log.forRun("run-midnight")?.costUsd, 0.12);
});

test("tracks subscription, local_free, retries, failed attempts, reload recovery, and cost-per-successful-task", () => {
  const store = memoryStore();
  const now = new Date("2026-12-20T09:00:00.000Z");
  let log = new UsageLog(store, () => now);

  log.recordRound({
    attemptStatus: "failed",
    costClass: "provider_reported",
    inputTokens: 1_000,
    isRetry: true,
    knownCostUsd: 0.02,
    model: "deepseek-flash",
    outputTokens: 100,
    provider: "DeepSeek",
    roundId: "r1",
    runId: "task-ok",
  });
  log.recordRound({
    attemptStatus: "completed",
    costClass: "provider_reported",
    inputTokens: 2_000,
    knownCostUsd: 0.08,
    model: "deepseek-flash",
    outputTokens: 300,
    provider: "DeepSeek",
    roundId: "r2",
    runId: "task-ok",
  });
  log.recordRound({
    attemptStatus: "completed",
    costClass: "subscription",
    inputTokens: 500,
    model: "claude-sonnet",
    outputTokens: 100,
    provider: "Claude CLI",
    roundId: "r1",
    runId: "task-sub",
  });
  log.recordRound({
    attemptStatus: "completed",
    costClass: "local_free",
    inputTokens: 500,
    model: "qwen3:8b",
    outputTokens: 100,
    provider: "Ollama",
    roundId: "r1",
    runId: "task-local",
  });
  log.markTaskOutcome("task-ok", "succeeded");
  log.markTaskOutcome("task-sub", "succeeded");
  log.markTaskOutcome("task-local", "succeeded");

  // Simulate process restart and reload.
  log = new UsageLog(store, () => now);
  const summary = log.summary();
  assert.equal(summary.today.costUsd, 0.1);
  assert.equal(summary.today.retryCostUsd, 0.02);
  assert.equal(summary.today.failedAttemptCostUsd, 0.02);
  assert.equal(summary.today.subscriptionRounds, 1);
  assert.equal(summary.today.localRounds, 1);
  assert.equal(summary.today.successfulTasks, 3);
  assert.ok(
    summary.costPerSuccessfulTaskUsd !== undefined &&
      Math.abs(summary.costPerSuccessfulTaskUsd - 0.1 / 3) < 1e-5,
  );
});

test("backwards-compatibly loads v1 usage log data without schema breakage", () => {
  const v1Store = memoryStore({
    days: {
      "2026-12-20": { costUsd: 0.25, requests: 2, unpricedRequests: 0 },
    },
    runs: [
      {
        at: "2026-12-20T08:00:00.000Z",
        completionTokens: 400,
        costUsd: 0.25,
        model: "deepseek-flash",
        promptTokens: 2_000,
        provider: "DeepSeek",
        runId: "legacy-run",
      },
    ],
  });
  const log = new UsageLog(v1Store, () => new Date("2026-12-20T10:00:00.000Z"));
  const summary = log.summary();
  assert.equal(summary.today.costUsd, 0.25);
  assert.equal(summary.today.requests, 2);
});

test("record() followed by recordRound() does not double-count spend", () => {
  const store = memoryStore();
  const log = new UsageLog(store, () => new Date("2026-12-20T10:00:00.000Z"));
  log.record({
    completionTokens: 100,
    costUsd: 0.1,
    model: "deepseek-chat",
    promptTokens: 500,
    provider: "DeepSeek",
    runId: "ordered-run",
  });
  log.recordRound({
    attemptStatus: "completed",
    costClass: "provider_reported",
    inputTokens: 500,
    isRetry: false,
    knownCostUsd: 0.1,
    model: "deepseek-chat",
    outputTokens: 100,
    provider: "DeepSeek",
    roundId: "r1",
    runId: "ordered-run",
  });
  const summary = log.summary();
  assert.equal(summary.today.costUsd, 0.1);
  assert.equal(summary.today.knownCostUsd, 0.1);
});

test("recordRound enforces MAX_ROUNDS ceiling even when a single run reaches 4000+ rounds (no slice(-0) leak)", () => {
  let persisted: { rounds?: readonly unknown[] } | undefined;
  const store = {
    load: () => persisted as never,
    save: (next: unknown) => {
      persisted = next as { rounds?: readonly unknown[] };
    },
  };
  const log = new UsageLog(
    store as never,
    () => new Date("2026-12-20T10:00:00.000Z"),
  );
  // Seed another run first.
  for (let i = 0; i < 5; i += 1) {
    log.recordRound({
      attemptStatus: "completed",
      costClass: "local_free",
      inputTokens: 10,
      model: "qwen3:8b",
      outputTokens: 5,
      provider: "Ollama",
      roundId: `other-${i}`,
      runId: "run-other",
    });
  }
  // Push 4,002 rounds into a single active run; total rounds must remain capped at 4,000.
  for (let i = 0; i < 4_002; i += 1) {
    log.recordRound({
      attemptStatus: "completed",
      costClass: "local_free",
      inputTokens: 10,
      model: "qwen3:8b",
      outputTokens: 5,
      provider: "Ollama",
      roundId: `big-${i}`,
      runId: "run-big",
    });
  }
  assert.equal(persisted?.rounds?.length, 4_000);
  const leakedOther = (
    persisted?.rounds as readonly { readonly runId: string }[]
  ).filter((r) => r.runId === "run-other").length;
  assert.equal(leakedOther, 0);
});

test("costPerSuccessfulTaskUsd amortises failed-task spend while directCostPerSuccessfulTaskUsd tracks winners only", () => {
  const store = memoryStore();
  const log = new UsageLog(store, () => new Date("2026-12-26T12:00:00.000Z"));
  log.recordRound({
    attemptStatus: "completed",
    costClass: "provider_reported",
    inputTokens: 1_000,
    knownCostUsd: 0.1,
    model: "m1",
    outputTokens: 200,
    provider: "DeepInfra",
    roundId: "ok-r1",
    runId: "run-ok",
  });
  log.markTaskOutcome("run-ok", "succeeded");

  log.recordRound({
    attemptStatus: "failed",
    costClass: "provider_reported",
    inputTokens: 500,
    knownCostUsd: 0.05,
    model: "m1",
    outputTokens: 100,
    provider: "DeepInfra",
    roundId: "fail-r1",
    runId: "run-fail",
  });
  log.markTaskOutcome("run-fail", "failed");

  const summary = log.summary();
  assert.ok(
    summary.costPerSuccessfulTaskUsd !== undefined &&
      Math.abs(summary.costPerSuccessfulTaskUsd - 0.15) < 1e-6,
    `Expected all-in 0.15, got ${summary.costPerSuccessfulTaskUsd}`,
  );
  assert.ok(
    summary.directCostPerSuccessfulTaskUsd !== undefined &&
      Math.abs(summary.directCostPerSuccessfulTaskUsd - 0.1) < 1e-6,
    `Expected direct 0.10, got ${summary.directCostPerSuccessfulTaskUsd}`,
  );
});
