import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  codingCandidateEligible,
  recordScreeningResults,
  reconcileCodingQualifications,
} from "../src/main/coding-qualification.js";
import { rollbackQualificationV1 } from "../src/main/model-qualification.js";
import { selectDeterministicRoleRouteV1 } from "../src/main/auto-role-router.js";
import { classifyNaturalLanguageTaskV1 } from "../src/main/task-classifier.js";
import {
  AUTONOMOUS_EVAL_PROBES_V1,
  applyReadyCodingTrials,
  estimateProbeWorstCaseCostUsd,
  resolveProbeMaxCompletionTokens,
  runBoundedModelEvaluation,
} from "../src/main/autonomous-model-eval.js";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";

import {
  DEFAULT_EVIDENCE_EXPIRY_WINDOW_MS,
  MAX_MODEL_SCORECARD_BUCKETS,
  MODEL_SCORECARD_VERSION,
  ModelScorecardStoreV1,
  createEmptyModelScorecard,
  evaluateChampionChallenger,
  parseModelScorecard,
  pruneExpiredScorecardBuckets,
  recordScorecardEvent,
  summarizeLearningStatus,
  summarizeModelScorecard,
  summarizeModelScorecardTaskKinds,
} from "../src/main/model-scorecard.js";
import {
  type AvailableModelV1,
  CURRENT_AUTO_EVIDENCE_REGIME,
  orderCandidates,
} from "../src/main/model-routes.js";

test("records and aggregates scorecard events per (providerId, modelId) across task kinds", () => {
  let state = createEmptyModelScorecard();
  state = recordScorecardEvent(state, {
    at: "2026-11-27T10:00:00.000Z",
    cacheReadTokens: 1_500,
    completionTokens: 500,
    costUsd: 0.004,
    latencyMs: 1_200,
    modelId: "claude-sonnet-4-5",
    modelLabel: "Claude Sonnet 4.5",
    outcome: "success",
    promptTokens: 2_500,
    providerId: "anthropic",
    taskKind: "coding",
  });
  state = recordScorecardEvent(state, {
    at: "2026-11-27T10:05:00.000Z",
    cacheReadTokens: 2_000,
    completionTokens: 500,
    costUsd: 0.006,
    latencyMs: 1_800,
    modelId: "claude-sonnet-4-5",
    modelLabel: "Claude Sonnet 4.5",
    outcome: "success",
    promptTokens: 3_500,
    providerId: "anthropic",
    taskKind: "coding",
  });
  state = recordScorecardEvent(state, {
    at: "2026-11-27T10:10:00.000Z",
    completionTokens: 200,
    costUsd: 0.002,
    latencyMs: 900,
    modelId: "claude-sonnet-4-5",
    outcome: "success",
    promptTokens: 800,
    providerId: "anthropic",
    taskKind: "quick",
  });
  state = recordScorecardEvent(state, {
    at: "2026-11-27T10:12:00.000Z",
    modelId: "claude-sonnet-4-5",
    outcome: "undo",
    providerId: "anthropic",
    taskKind: "coding",
  });

  assert.equal(state.buckets.length, 2);
  const summary = summarizeModelScorecard(state);
  assert.equal(summary.length, 1);

  const row = summary[0]!;
  assert.equal(row.providerId, "anthropic");
  assert.equal(row.modelId, "claude-sonnet-4-5");
  assert.equal(row.modelLabel, "Claude Sonnet 4.5");
  assert.equal(row.requests, 3);
  assert.equal(row.retries, 0);
  assert.equal(row.regenerations, 0);
  assert.equal(row.undos, 1);
  // 3 successes / (3 successes + 1 undo) = 75%
  assert.equal(row.reliabilityPct, 75);
  // (1200 + 1800 + 900) / 3 = 1300
  assert.equal(row.avgLatencyMs, 1_300);
  assert.equal(row.totalCostUsd, 0.012);
  assert.equal(row.avgCostUsd, 0.004);
  // cacheReadTokens = 3500, totalTokens = (2500+500)+(3500+500)+(800+200) = 8000 => 0.4375
  assert.equal(row.cacheSavingsRatio, 0.4375);
  assert.deepEqual(row.topTaskKinds, ["coding", "quick"]);
  assert.equal(row.rating, "Mixed");
  assert.equal(row.lastUsedAt, "2026-11-27T10:12:00.000Z");
});

test("enforces the 120-bucket LRU cap by evicting the oldest lastUsedAt buckets", () => {
  let state = createEmptyModelScorecard();
  const baseMs = Date.parse("2026-11-01T00:00:00.000Z");

  for (let index = 0; index < MAX_MODEL_SCORECARD_BUCKETS + 15; index += 1) {
    state = recordScorecardEvent(state, {
      at: new Date(baseMs + index * 60_000).toISOString(),
      costUsd: 0.001,
      latencyMs: 500,
      modelId: `model-${index}`,
      outcome: "success",
      providerId: "openrouter",
      taskKind: "quick",
    });
  }

  assert.equal(state.buckets.length, MAX_MODEL_SCORECARD_BUCKETS);
  const keptModels = new Set(state.buckets.map((bucket) => bucket.modelId));
  // Oldest 15 (model-0 .. model-14) should be evicted.
  for (let index = 0; index < 15; index += 1) {
    assert.equal(keptModels.has(`model-${index}`), false);
  }
  // Newest 120 (model-15 .. model-134) should remain.
  for (let index = 15; index < MAX_MODEL_SCORECARD_BUCKETS + 15; index += 1) {
    assert.equal(keptModels.has(`model-${index}`), true);
  }

  // Refreshing an older retained bucket promotes its lastUsedAt so it survives another eviction.
  state = recordScorecardEvent(state, {
    at: new Date(baseMs + 500 * 60_000).toISOString(),
    modelId: "model-15",
    outcome: "success",
    providerId: "openrouter",
    taskKind: "quick",
  });
  state = recordScorecardEvent(state, {
    at: new Date(baseMs + 501 * 60_000).toISOString(),
    modelId: "model-brand-new",
    outcome: "success",
    providerId: "openrouter",
    taskKind: "quick",
  });
  assert.equal(state.buckets.length, MAX_MODEL_SCORECARD_BUCKETS);
  const afterRefresh = new Set(state.buckets.map((bucket) => bucket.modelId));
  assert.equal(afterRefresh.has("model-15"), true);
  assert.equal(afterRefresh.has("model-16"), false);
  assert.equal(afterRefresh.has("model-brand-new"), true);
});

test("assigns all five value/reliability ratings accurately", () => {
  let state = createEmptyModelScorecard();

  // 1. Great value: high reliability (>=90%), low avg cost (<= $0.01), good latency
  for (let i = 0; i < 10; i += 1) {
    state = recordScorecardEvent(state, {
      at: "2026-11-27T11:00:00.000Z",
      costUsd: 0.0015,
      latencyMs: 1_400,
      modelId: "gemini-3-flash",
      modelLabel: "Gemini 3 Flash",
      outcome: "success",
      providerId: "google",
      taskKind: "quick",
    });
  }

  // 2. Fast: high reliability, fast latency (<= 2000ms), higher cost (> $0.01)
  for (let i = 0; i < 10; i += 1) {
    state = recordScorecardEvent(state, {
      at: "2026-11-27T11:01:00.000Z",
      costUsd: 0.035,
      latencyMs: 950,
      modelId: "gpt-fast-premium",
      modelLabel: "GPT Fast Premium",
      outcome: "success",
      providerId: "openai",
      taskKind: "general",
    });
  }

  // 3. Reliable: high reliability, slower/expensive flagship reasoning model
  for (let i = 0; i < 10; i += 1) {
    state = recordScorecardEvent(state, {
      at: "2026-11-27T11:02:00.000Z",
      costUsd: 0.09,
      latencyMs: 5_200,
      modelId: "claude-opus-4",
      modelLabel: "Claude Opus 4",
      outcome: "success",
      providerId: "anthropic",
      taskKind: "reasoning",
    });
  }

  // 4. Mixed: reliability between 70% and 87% (8 successes, 1 retry, 1 regeneration => 80%)
  for (let i = 0; i < 8; i += 1) {
    state = recordScorecardEvent(state, {
      at: "2026-11-27T11:03:00.000Z",
      costUsd: 0.005,
      latencyMs: 2_100,
      modelId: "mixed-model",
      outcome: "success",
      providerId: "openrouter",
      taskKind: "coding",
    });
  }
  state = recordScorecardEvent(state, {
    at: "2026-11-27T11:03:30.000Z",
    modelId: "mixed-model",
    outcome: "retry",
    providerId: "openrouter",
    taskKind: "coding",
  });
  state = recordScorecardEvent(state, {
    at: "2026-11-27T11:03:45.000Z",
    modelId: "mixed-model",
    outcome: "regeneration",
    providerId: "openrouter",
    taskKind: "coding",
  });

  // 5. Needs attention: reliability < 70% (2 successes, 3 failures => 40%)
  for (let i = 0; i < 2; i += 1) {
    state = recordScorecardEvent(state, {
      at: "2026-11-27T11:04:00.000Z",
      costUsd: 0.01,
      latencyMs: 3_000,
      modelId: "flaky-model",
      outcome: "success",
      providerId: "generic",
      taskKind: "coding",
    });
  }
  for (let i = 0; i < 3; i += 1) {
    state = recordScorecardEvent(state, {
      at: "2026-11-27T11:04:30.000Z",
      modelId: "flaky-model",
      outcome: "failure",
      providerId: "generic",
      taskKind: "coding",
    });
  }

  const byModel = new Map(
    summarizeModelScorecard(state).map((row) => [row.modelId, row]),
  );
  assert.equal(byModel.get("gemini-3-flash")?.rating, "Great value");
  assert.equal(byModel.get("gpt-fast-premium")?.rating, "Fast");
  assert.equal(byModel.get("claude-opus-4")?.rating, "Reliable");
  assert.equal(byModel.get("mixed-model")?.rating, "Mixed");
  assert.equal(byModel.get("flaky-model")?.rating, "Needs attention");
});

test("parseModelScorecard defensively handles corrupted payloads, duplicates, and caps buckets", () => {
  assert.deepEqual(parseModelScorecard(null), createEmptyModelScorecard());
  assert.deepEqual(parseModelScorecard("bad"), createEmptyModelScorecard());
  assert.deepEqual(
    parseModelScorecard({ buckets: [], version: 99 }),
    createEmptyModelScorecard(),
  );

  const parsed = parseModelScorecard({
    buckets: [
      null,
      { modelId: "missing-provider", taskKind: "quick" },
      {
        cacheReadTokens: -50,
        failures: 1,
        lastUsedAt: "2026-11-27T08:00:00.000Z",
        latencySamples: 1,
        modelId: "deepseek-chat",
        modelLabel: "DeepSeek\u0007Chat",
        providerId: "deepseek",
        regenerations: Number.NaN,
        requests: 3,
        retries: -2,
        successes: 2,
        taskKind: "coding",
        totalCostUsd: -10,
        totalLatencyMs: 1_500,
        totalTokens: 2_000,
        undos: 0,
      },
      // Duplicate bucket for same (providerId, modelId, taskKind) should merge
      {
        cacheReadTokens: 400,
        failures: 0,
        lastUsedAt: "2026-11-27T09:00:00.000Z",
        latencySamples: 1,
        modelId: "deepseek-chat",
        modelLabel: "DeepSeek Chat",
        providerId: "deepseek",
        regenerations: 1,
        requests: 1,
        retries: 0,
        successes: 1,
        taskKind: "coding",
        totalCostUsd: 0.002,
        totalLatencyMs: 500,
        totalTokens: 1_000,
        undos: 0,
      },
      {
        lastUsedAt: "not-a-date",
        modelId: "bad-date",
        providerId: "openai",
        taskKind: "quick",
      },
    ],
    updatedAt: "2026-11-27T09:00:00.000Z",
    version: MODEL_SCORECARD_VERSION,
  });

  assert.equal(parsed.buckets.length, 1);
  assert.deepEqual(parsed.buckets[0], {
    cacheReadTokens: 400,
    failures: 1,
    lastUsedAt: "2026-11-27T09:00:00.000Z",
    latencySamples: 2,
    modelId: "deepseek-chat",
    modelLabel: "DeepSeek Chat",
    providerId: "deepseek",
    regenerations: 1,
    requests: 4,
    retries: 0,
    successes: 3,
    taskKind: "coding",
    totalCostUsd: 0.002,
    totalLatencyMs: 2_000,
    totalTokens: 3_000,
    undos: 0,
    unverifiedCompletions: 0,
    verifiedFailures: 0,
    verifiedPasses: 0,
  });
});

test("ModelScorecardStoreV1 persists cleanly through FounderStateRepository (founder.settings_v1)", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-scorecard-store-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const scope = {
    tenantId: "tenant_1",
    userId: "user_1",
    workspaceId: "workspace_1",
  };

  try {
    const firstDb = new LocalStateStore({
      databasePath,
      keyProvider,
      profileId: "founder-alpha",
    });
    const firstRepo = new FounderStateRepository(firstDb, scope);
    const firstStore = new ModelScorecardStoreV1(
      firstRepo,
      () => new Date("2026-11-27T12:00:00.000Z"),
    );

    assert.deepEqual(firstStore.summarize(), []);
    firstStore.record({
      cacheReadTokens: 500,
      completionTokens: 300,
      costUsd: 0.003,
      latencyMs: 1_100,
      modelId: "claude-sonnet-4-5",
      modelLabel: "Claude Sonnet 4.5",
      outcome: "success",
      promptTokens: 1_700,
      providerId: "anthropic",
      taskKind: "coding",
    });
    firstDb.close();

    // Reload from SQLite after restart
    const secondDb = new LocalStateStore({
      databasePath,
      keyProvider,
      profileId: "founder-alpha",
    });
    const secondRepo = new FounderStateRepository(secondDb, scope);
    const secondStore = new ModelScorecardStoreV1(
      secondRepo,
      () => new Date("2026-11-27T12:05:00.000Z"),
    );

    const summary = secondStore.summarize();
    assert.equal(summary.length, 1);
    assert.equal(summary[0]?.modelId, "claude-sonnet-4-5");
    assert.equal(summary[0]?.reliabilityPct, 100);
    assert.equal(summary[0]?.rating, "Great value");

    secondStore.reset();
    assert.deepEqual(secondStore.summarize(), []);
    secondDb.close();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("raw HTTP 200 transport_only / unverified completions never inflate verifiedReliabilityPct or override verified failures", () => {
  let state = createEmptyModelScorecard();

  // Record 10 raw HTTP 200 transport-only completions on a broken local coding worker.
  for (let index = 0; index < 10; index += 1) {
    state = recordScorecardEvent(state, {
      at: `2026-12-01T10:0${index}:00.000Z`,
      completionTokens: 250,
      costUsd: 0.0005,
      latencyMs: 900,
      modelId: "broken-local-coder",
      modelLabel: "Broken Local Coder",
      outcome: "success",
      promptTokens: 750,
      providerId: "ollama",
      taskKind: index % 2 === 0 ? "local_worker" : "coding",
      verificationSource: "transport_only",
    });
  }

  // Also attempt an explicitly unverified completion and a contradictory transport_only + passed event.
  state = recordScorecardEvent(state, {
    at: "2026-12-01T10:15:00.000Z",
    completionTokens: 100,
    costUsd: 0.0005,
    latencyMs: 900,
    modelId: "broken-local-coder",
    outcome: "success",
    promptTokens: 400,
    providerId: "ollama",
    taskKind: "orchestrate",
    verifiedOutcome: "unverified",
  });
  state = recordScorecardEvent(state, {
    at: "2026-12-01T10:16:00.000Z",
    completionTokens: 100,
    costUsd: 0.0005,
    latencyMs: 900,
    modelId: "broken-local-coder",
    outcome: "success",
    promptTokens: 400,
    providerId: "ollama",
    taskKind: "local_repair",
    verificationSource: "transport_only",
    verifiedOutcome: "passed",
  });

  // Latency/cost/tokens are captured, unverifiedCompletions increments, verifiedPasses stays 0,
  // and score is NOT inflated to 100%.
  const totalUnverified = state.buckets.reduce(
    (sum, bucket) => sum + bucket.unverifiedCompletions,
    0,
  );
  assert.equal(totalUnverified, 12);

  const beforeVerified = summarizeModelScorecard(state)[0]!;
  assert.equal(beforeVerified.requests, 12);
  assert.equal(beforeVerified.avgLatencyMs, 900);
  assert.equal(beforeVerified.totalCostUsd, 0.006);
  assert.equal(beforeVerified.verifiedPasses, 0);
  assert.equal(beforeVerified.verifiedFailures, 0);
  assert.equal(beforeVerified.verifiedReliabilityPct, undefined);
  assert.equal(beforeVerified.reliabilityPct, 0);
  assert.equal(beforeVerified.rating, "Needs attention");

  // Now record 1 verified pass and 3 verified failures from the orchestrator/verifier.
  state = recordScorecardEvent(state, {
    at: "2026-12-01T10:20:00.000Z",
    costUsd: 0.001,
    latencyMs: 1_500,
    modelId: "broken-local-coder",
    outcome: "success",
    providerId: "ollama",
    taskKind: "local_worker",
    verificationSource: "orchestrator",
    verifiedOutcome: "passed",
  });
  for (let index = 0; index < 3; index += 1) {
    state = recordScorecardEvent(state, {
      at: `2026-12-01T10:2${index + 1}:00.000Z`,
      costUsd: 0.001,
      latencyMs: 1_500,
      modelId: "broken-local-coder",
      outcome: "failure",
      providerId: "ollama",
      taskKind: "local_worker",
      verificationSource: "coding_verifier",
      verifiedOutcome: "failed",
    });
  }

  // Verified ratio is 1 / (1 + 3) = 25%; the 12 unverified HTTP 200 completions cannot override it.
  const afterVerified = summarizeModelScorecard(state)[0]!;
  assert.equal(afterVerified.requests, 16);
  assert.equal(afterVerified.verifiedPasses, 1);
  assert.equal(afterVerified.verifiedFailures, 3);
  assert.equal(afterVerified.verifiedReliabilityPct, 25);
  assert.equal(afterVerified.reliabilityPct, 25);
  assert.equal(afterVerified.rating, "Needs attention");

  // Flooding 20 more raw HTTP 200 completions still keeps verifiedReliabilityPct and reliabilityPct at 25%.
  for (let index = 0; index < 20; index += 1) {
    state = recordScorecardEvent(state, {
      at: "2026-12-01T10:30:00.000Z",
      latencyMs: 800,
      modelId: "broken-local-coder",
      outcome: "success",
      providerId: "ollama",
      taskKind: "cloud_escalation",
      verificationSource: "transport_only",
    });
  }

  const afterFlood = summarizeModelScorecard(state)[0]!;
  assert.equal(afterFlood.requests, 36);
  assert.equal(afterFlood.verifiedPasses, 1);
  assert.equal(afterFlood.verifiedFailures, 3);
  assert.equal(afterFlood.verifiedReliabilityPct, 25);
  assert.equal(afterFlood.reliabilityPct, 25);
  assert.equal(afterFlood.rating, "Needs attention");
});

test("ModelScorecardStoreV1.recordVerifiedTaskOutcome persists and reloads cleanly across store restarts", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-scorecard-verified-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const scope = {
    tenantId: "tenant_1",
    userId: "user_1",
    workspaceId: "workspace_1",
  };

  try {
    const firstDb = new LocalStateStore({
      databasePath,
      keyProvider,
      profileId: "founder-verified",
    });
    const firstRepo = new FounderStateRepository(firstDb, scope);
    const firstStore = new ModelScorecardStoreV1(
      firstRepo,
      () => new Date("2026-12-01T12:00:00.000Z"),
    );

    firstStore.recordVerifiedTaskOutcome({
      cacheReadTokens: 1_000,
      completionTokens: 400,
      costUsd: 0.004,
      latencyMs: 1_800,
      modelId: "qwen2.5-coder:14b",
      modelLabel: "Qwen 2.5 Coder 14B",
      passed: true,
      promptTokens: 2_600,
      providerId: "ollama",
      taskKind: "local_worker",
      verificationSource: "orchestrator",
    });
    firstStore.recordVerifiedTaskOutcome({
      completionTokens: 300,
      costUsd: 0.004,
      latencyMs: 2_200,
      modelId: "qwen2.5-coder:14b",
      modelLabel: "Qwen 2.5 Coder 14B",
      passed: true,
      promptTokens: 1_700,
      providerId: "ollama",
      taskKind: "local_repair",
      verificationSource: "coding_verifier",
    });
    firstStore.recordVerifiedTaskOutcome({
      completionTokens: 200,
      costUsd: 0.004,
      latencyMs: 2_000,
      modelId: "qwen2.5-coder:14b",
      modelLabel: "Qwen 2.5 Coder 14B",
      passed: false,
      promptTokens: 1_500,
      providerId: "ollama",
      taskKind: "local_worker",
      verificationSource: "orchestrator",
    });

    // Transport-only source must be rejected by recordVerifiedTaskOutcome at runtime too.
    assert.throws(() => {
      firstStore.recordVerifiedTaskOutcome({
        modelId: "qwen2.5-coder:14b",
        passed: true,
        providerId: "ollama",
        taskKind: "local_worker",
        verificationSource: "transport_only" as unknown as "orchestrator",
      });
    }, TypeError);

    firstDb.close();

    // Reopen from encrypted SQLite store and verify all counters survived restart.
    const secondDb = new LocalStateStore({
      databasePath,
      keyProvider,
      profileId: "founder-verified",
    });
    const secondRepo = new FounderStateRepository(secondDb, scope);
    // The same day: scores are dropped after 30, whenever this test is run.
    const secondStore = new ModelScorecardStoreV1(
      secondRepo,
      () => new Date("2026-12-01T12:00:00.000Z"),
    );

    const loaded = secondStore.load();
    assert.equal(loaded.buckets.length, 2);
    const workerBucket = loaded.buckets.find(
      (bucket) => bucket.taskKind === "local_worker",
    );
    const repairBucket = loaded.buckets.find(
      (bucket) => bucket.taskKind === "local_repair",
    );
    assert.equal(workerBucket?.verifiedPasses, 1);
    assert.equal(workerBucket?.verifiedFailures, 1);
    assert.equal(workerBucket?.unverifiedCompletions, 0);
    assert.equal(repairBucket?.verifiedPasses, 1);
    assert.equal(repairBucket?.verifiedFailures, 0);

    const summary = secondStore.summarize();
    assert.equal(summary.length, 1);
    const row = summary[0]!;
    assert.equal(row.requests, 3);
    assert.equal(row.verifiedPasses, 2);
    assert.equal(row.verifiedFailures, 1);
    // 2 / 3 = 67% -> Needs attention (< 70%)
    assert.equal(row.verifiedReliabilityPct, 67);
    assert.equal(row.reliabilityPct, 67);
    assert.equal(row.rating, "Needs attention");

    secondDb.close();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("legacy persisted v1 scorecard JSON without verified counters loads cleanly and preserves general chat summaries", () => {
  const legacyPayload = {
    buckets: [
      {
        cacheReadTokens: 600,
        failures: 0,
        lastUsedAt: "2026-11-20T09:00:00.000Z",
        latencySamples: 2,
        modelId: "gpt-5-mini",
        modelLabel: "GPT-5 Mini",
        providerId: "openai",
        regenerations: 0,
        requests: 2,
        retries: 0,
        successes: 2,
        taskKind: "quick",
        totalCostUsd: 0.004,
        totalLatencyMs: 1_800,
        totalTokens: 2_000,
        undos: 0,
      },
    ],
    updatedAt: "2026-11-20T09:00:00.000Z",
    version: 1,
  };

  const parsed = parseModelScorecard(legacyPayload);
  assert.equal(parsed.buckets.length, 1);
  assert.equal(parsed.buckets[0]?.verifiedPasses, 0);
  assert.equal(parsed.buckets[0]?.verifiedFailures, 0);
  assert.equal(parsed.buckets[0]?.unverifiedCompletions, 0);

  const summary = summarizeModelScorecard(parsed);
  assert.equal(summary.length, 1);
  const row = summary[0]!;
  assert.equal(row.verifiedPasses, 0);
  assert.equal(row.verifiedFailures, 0);
  assert.equal(row.verifiedReliabilityPct, undefined);
  assert.equal(row.reliabilityPct, 100);
  assert.equal(row.rating, "Great value");
});

test("rate-limit and transient failures decay after 48h so healthy routes recover cleanly from Needs attention", () => {
  let state = createEmptyModelScorecard();
  // Day 1: 4 rate-limit failures + 1 success (20% -> Needs attention immediately)
  for (let i = 0; i < 4; i += 1) {
    state = recordScorecardEvent(state, {
      at: `2026-11-20T10:0${i}:00.000Z`,
      failureKind: "rate_limit",
      modelId: "claude-sonnet-4-5",
      modelLabel: "Claude Sonnet 4.5",
      outcome: "failure",
      providerId: "anthropic",
      taskKind: "general",
    });
  }
  state = recordScorecardEvent(state, {
    at: "2026-11-20T10:10:00.000Z",
    costUsd: 0.005,
    latencyMs: 1_500,
    modelId: "claude-sonnet-4-5",
    modelLabel: "Claude Sonnet 4.5",
    outcome: "success",
    providerId: "anthropic",
    taskKind: "general",
  });

  const immediate = summarizeModelScorecard(state, {
    now: "2026-11-20T12:00:00.000Z",
  })[0]!;
  assert.equal(immediate.reliabilityPct, 20);
  assert.equal(immediate.rating, "Needs attention");

  // Day 4 (>48h later): route is healthy again with clean successes; old rate-limit failures decayed to 0
  state = recordScorecardEvent(state, {
    at: "2026-11-23T12:00:00.000Z",
    costUsd: 0.005,
    latencyMs: 1_400,
    modelId: "claude-sonnet-4-5",
    modelLabel: "Claude Sonnet 4.5",
    outcome: "success",
    providerId: "anthropic",
    taskKind: "general",
  });

  const recovered = summarizeModelScorecard(state, {
    now: "2026-11-23T12:05:00.000Z",
  })[0]!;
  assert.equal(recovered.reliabilityPct, 100);
  assert.equal(recovered.rating, "Great value");

  // Stale uncategorized historical failures also recover after 72h when followed by clean successes.
  let legacyState = createEmptyModelScorecard();
  for (let i = 0; i < 3; i += 1) {
    legacyState = recordScorecardEvent(legacyState, {
      at: `2026-11-15T09:0${i}:00.000Z`,
      modelId: "gpt-5-mini",
      outcome: "failure",
      providerId: "openai",
      taskKind: "quick",
    });
  }
  legacyState = recordScorecardEvent(legacyState, {
    at: "2026-11-20T09:00:00.000Z",
    costUsd: 0.001,
    latencyMs: 900,
    modelId: "gpt-5-mini",
    outcome: "success",
    providerId: "openai",
    taskKind: "quick",
  });
  const legacyRecovered = summarizeModelScorecard(legacyState, {
    now: "2026-11-20T09:05:00.000Z",
  })[0]!;
  assert.equal(legacyRecovered.reliabilityPct, 100);
  assert.equal(legacyRecovered.rating, "Great value");
});

test("task-kind evidence stays separate and small samples are confidence-adjusted", () => {
  let state = createEmptyModelScorecard();
  const record = (
    providerId: string,
    modelId: string,
    taskKind: string,
    outcome: "failure" | "success",
  ) => {
    state = recordScorecardEvent(state, {
      at: "2026-12-05T09:00:00.000Z",
      modelId,
      outcome,
      providerId,
      taskKind,
      verificationSource: "coding_verifier",
      verifiedOutcome: outcome === "success" ? "passed" : "failed",
    });
  };

  // Model A is perfect at coding across a large sample; model B is perfect at
  // quick lookups across only two observations.
  for (let i = 0; i < 20; i += 1) {
    record("anthropic", "claude-opus-5", "coding", "success");
  }
  record("deepseek", "deepseek-v4-flash", "quick", "success");
  record("deepseek", "deepseek-v4-flash", "quick", "success");

  const rows = summarizeModelScorecardTaskKinds(state);
  const coding = rows.find((row) => row.taskKind === "coding")!;
  const quick = rows.find((row) => row.taskKind === "quick")!;
  assert.equal(coding.modelId, "claude-opus-5");
  assert.equal(quick.modelId, "deepseek-v4-flash");
  assert.equal(coding.sampleCount, 20);
  assert.equal(quick.sampleCount, 2);
  assert.equal(coding.reliabilityPct, 100);
  assert.equal(quick.reliabilityPct, 100);
  // Prior of 70% over 4 pseudo-observations pulls two lucky successes down.
  assert.ok(quick.confidence < coding.confidence);
  assert.equal(quick.confidence, 0.333);
  assert.equal(quick.confidenceAdjustedReliabilityPct, 80);
  assert.equal(coding.confidenceAdjustedReliabilityPct, 95);
});

test("tracks the same model separately by execution engine and persists richer verified metrics", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-scorecard-engine-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const scope = {
    tenantId: "tenant_1",
    userId: "user_1",
    workspaceId: "workspace_1",
  };

  try {
    const firstDb = new LocalStateStore({
      databasePath,
      keyProvider,
      profileId: "founder-engine",
    });
    const firstRepo = new FounderStateRepository(firstDb, scope);
    const firstStore = new ModelScorecardStoreV1(
      firstRepo,
      () => new Date("2026-12-06T09:00:00.000Z"),
    );

    // Same model (`qwen3:8b` on `ollama`) performs well on `opencode`
    for (let i = 0; i < 4; i += 1) {
      firstStore.recordVerifiedTaskOutcome({
        contextTokensUsed: 6_000,
        costUsd: 0,
        engineId: "opencode",
        latencyMs: 2_100,
        modelId: "qwen3:8b",
        modelLabel: "Qwen 3 8B",
        modelLoadLatencyMs: 1_500,
        passed: true,
        providerId: "ollama",
        recoveries: i === 0 ? 1 : 0,
        repairAttempts: 0,
        taskComplexity: "moderate",
        taskKind: "coding",
        toolCalls: 10,
        toolFailures: 0,
        verificationSource: "orchestrator",
      });
    }

    // Same model struggles on `native` engine with repairs, tool failures, and a scope violation
    for (let i = 0; i < 4; i += 1) {
      firstStore.recordVerifiedTaskOutcome({
        cancellations: i === 3 ? 1 : 0,
        contextTokensUsed: 9_000,
        costUsd: 0,
        engineId: "native",
        humanInterventions: i === 2 ? 1 : 0,
        latencyMs: 3_500,
        modelId: "qwen3:8b",
        modelLabel: "Qwen 3 8B",
        modelLoadLatencyMs: 9_500,
        passed: i < 2,
        providerId: "ollama",
        repairAttempts: 2,
        scopeViolations: i === 3 ? 1 : 0,
        taskComplexity: "complex",
        taskKind: "coding",
        toolCalls: 10,
        toolFailures: 4,
        verificationSource: "coding_verifier",
      });
    }

    assert.throws(() => {
      firstStore.record({
        modelId: "qwen3:8b",
        outcome: "success",
        providerId: "ollama",
        taskComplexity: "extreme" as "complex",
        taskKind: "coding",
      });
    }, TypeError);

    firstDb.close();

    // Reload after restart and verify engine separation and all richer metrics
    const secondDb = new LocalStateStore({
      databasePath,
      keyProvider,
      profileId: "founder-engine",
    });
    const secondRepo = new FounderStateRepository(secondDb, scope);
    const secondStore = new ModelScorecardStoreV1(
      secondRepo,
      () => new Date("2026-12-06T09:05:00.000Z"),
    );

    const summary = secondStore.summarize();
    assert.equal(summary.length, 2);
    const opencodeRow = summary.find((row) => row.engineId === "opencode")!;
    const nativeRow = summary.find((row) => row.engineId === "native")!;

    assert.equal(opencodeRow.verifiedPasses, 4);
    assert.equal(opencodeRow.verifiedReliabilityPct, 100);
    assert.equal(opencodeRow.avgModelLoadLatencyMs, 1_500);
    assert.equal(opencodeRow.contextTokensUsed, 24_000);
    assert.equal(opencodeRow.contextSamples, 4);
    assert.equal(opencodeRow.toolCalls, 40);
    assert.equal(opencodeRow.toolFailures, 0);
    assert.equal(opencodeRow.toolReliabilityPct, 100);
    assert.equal(opencodeRow.recoveries, 1);
    assert.equal(opencodeRow.scopeViolations, 0);
    assert.equal(opencodeRow.taskComplexity, "moderate");
    assert.equal(opencodeRow.rating, "Great value");

    assert.equal(nativeRow.verifiedPasses, 2);
    assert.equal(nativeRow.verifiedFailures, 2);
    assert.equal(nativeRow.verifiedReliabilityPct, 50);
    assert.equal(nativeRow.avgModelLoadLatencyMs, 9_500);
    assert.equal(nativeRow.repairAttempts, 8);
    assert.equal(nativeRow.toolCalls, 40);
    assert.equal(nativeRow.toolFailures, 16);
    assert.equal(nativeRow.toolReliabilityPct, 60);
    assert.equal(nativeRow.humanInterventions, 1);
    assert.equal(nativeRow.scopeViolations, 1);
    assert.equal(nativeRow.cancellations, 1);
    assert.equal(nativeRow.taskComplexity, "complex");
    assert.equal(nativeRow.rating, "Needs attention");

    const taskRows = secondStore.summarizeTaskKinds();
    assert.equal(taskRows.length, 2);
    assert.equal(
      taskRows.find((row) => row.engineId === "opencode")?.toolReliabilityPct,
      100,
    );
    assert.equal(
      taskRows.find((row) => row.engineId === "native")?.scopeViolations,
      1,
    );

    secondDb.close();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("A1-04: unknown-cost runs track unpricedRequests, never award Great value, and omit costPerVerifiedCompletionUsd", () => {
  let state = createEmptyModelScorecard();

  // 4 verified passes with unknown cost (costUsd: undefined)
  for (let i = 0; i < 4; i += 1) {
    state = recordScorecardEvent(state, {
      at: `2026-12-06T10:0${i}:00.000Z`,
      completionTokens: 200,
      latencyMs: 1_200,
      modelId: "unpriced-model",
      outcome: "success",
      promptTokens: 800,
      providerId: "opencode-cli",
      taskKind: "coding",
      verificationSource: "orchestrator",
      verifiedOutcome: "passed",
    });
  }

  const unpricedSummary = summarizeModelScorecard(state)[0]!;
  assert.equal(unpricedSummary.totalCostUsd, 0);
  assert.equal(unpricedSummary.avgCostUsd, 0);
  assert.equal(unpricedSummary.unpricedRequests, 4);
  assert.notEqual(unpricedSummary.rating, "Great value");
  assert.equal(unpricedSummary.rating, "Fast");

  const unpricedTask = summarizeModelScorecardTaskKinds(state)[0]!;
  assert.equal(unpricedTask.unpricedRequests, 4);
  assert.equal(unpricedTask.unpricedVerifiedPasses, 4);
  assert.equal(unpricedTask.costPerVerifiedCompletionUsd, undefined);

  // Mixed bucket: 3 priced passes + 1 unpriced pass must still omit costPerVerifiedCompletionUsd and avoid Great value
  let mixed = createEmptyModelScorecard();
  for (let i = 0; i < 3; i += 1) {
    mixed = recordScorecardEvent(mixed, {
      at: `2026-12-06T11:0${i}:00.000Z`,
      costUsd: 0.004,
      latencyMs: 3_000,
      modelId: "mixed-cost-model",
      outcome: "success",
      providerId: "openrouter",
      taskKind: "coding",
      verificationSource: "coding_verifier",
      verifiedOutcome: "passed",
    });
  }
  mixed = recordScorecardEvent(mixed, {
    at: "2026-12-06T11:05:00.000Z",
    latencyMs: 3_000,
    modelId: "mixed-cost-model",
    outcome: "success",
    providerId: "openrouter",
    taskKind: "coding",
    verificationSource: "coding_verifier",
    verifiedOutcome: "passed",
  });

  const mixedSummary = summarizeModelScorecard(mixed)[0]!;
  assert.equal(mixedSummary.totalCostUsd, 0.012);
  assert.equal(mixedSummary.avgCostUsd, 0.004);
  assert.equal(mixedSummary.unpricedRequests, 1);
  assert.equal(mixedSummary.rating, "Reliable");

  const mixedTask = summarizeModelScorecardTaskKinds(mixed)[0]!;
  assert.equal(mixedTask.unpricedRequests, 1);
  assert.equal(mixedTask.unpricedVerifiedPasses, 1);
  assert.equal(mixedTask.costPerVerifiedCompletionUsd, undefined);

  // Explicit $0 free local model still qualifies for Great value
  let freeLocal = createEmptyModelScorecard();
  for (let i = 0; i < 4; i += 1) {
    freeLocal = recordScorecardEvent(freeLocal, {
      at: `2026-12-06T12:0${i}:00.000Z`,
      costUsd: 0,
      latencyMs: 1_500,
      modelId: "qwen3:8b",
      outcome: "success",
      providerId: "ollama",
      taskKind: "coding",
      verificationSource: "orchestrator",
      verifiedOutcome: "passed",
    });
  }
  const freeSummary = summarizeModelScorecard(freeLocal)[0]!;
  assert.equal(freeSummary.unpricedRequests, undefined);
  assert.equal(freeSummary.rating, "Great value");
});

test("A9: scorecard evidence expires after configurable freshness window and clears stale champions", () => {
  let currentNow = Date.parse("2026-10-01T10:00:00.000Z");
  let persisted: Record<string, unknown> | undefined;
  const store = new ModelScorecardStoreV1(
    {
      load: () => persisted,
      save: (next) => {
        persisted = next;
      },
    },
    () => new Date(currentNow),
  );

  // Build up an old champion on Oct 1 (8 verified passes).
  for (let i = 0; i < 8; i += 1) {
    store.recordVerifiedTaskOutcome({
      costUsd: 0.02,
      latencyMs: 1_500,
      modelId: "old-champion",
      passed: true,
      providerId: "openai",
      taskKind: "coding",
      verificationSource: "coding_verifier",
    });
  }
  assert.equal(store.getChampion("coding")?.modelId, "old-champion");
  assert.equal(store.summarize().length, 1);

  // Advance 31 days (> DEFAULT_EVIDENCE_EXPIRY_WINDOW_MS = 30d): old evidence expires cleanly.
  currentNow += DEFAULT_EVIDENCE_EXPIRY_WINDOW_MS + 24 * 60 * 60 * 1_000;
  assert.equal(store.summarize().length, 0);
  assert.equal(store.summarizeTaskKinds().length, 0);

  // Custom wider window (45 days) retains the historical evidence when explicitly requested.
  assert.equal(
    store.summarize({ evidenceExpiryWindowMs: 45 * 24 * 60 * 60 * 1_000 })
      .length,
    1,
  );

  // Evaluating/pruning at 31 days drops the expired champion so a fresh model can become champion.
  const pruned = pruneExpiredScorecardBuckets(store.load(), {
    now: new Date(currentNow),
  });
  assert.equal(pruned.buckets.length, 0);
  assert.equal(pruned.champions, undefined);

  for (let i = 0; i < 6; i += 1) {
    store.recordVerifiedTaskOutcome({
      costUsd: 0.01,
      latencyMs: 1_200,
      modelId: "fresh-model",
      passed: true,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "coding_verifier",
    });
  }
  assert.equal(store.getChampion("coding")?.modelId, "fresh-model");
});

test("A9: champion/challenger promotion requires sufficient verified samples and hysteresis margin, and blocks scope violations", () => {
  let state = createEmptyModelScorecard();
  const baseTime = "2026-12-01T10:00:00.000Z";

  // Incumbent: 8/10 verified passes (raw 80%, conf-adjusted (8 + 2.8)/(10 + 4) = 77%) at $0.05 each.
  for (let i = 0; i < 8; i += 1) {
    state = recordScorecardEvent(state, {
      at: baseTime,
      costUsd: 0.05,
      modelId: "incumbent-model",
      outcome: "success",
      providerId: "openai",
      taskKind: "coding",
      verificationSource: "coding_verifier",
      verifiedOutcome: "passed",
    });
  }
  for (let i = 0; i < 2; i += 1) {
    state = recordScorecardEvent(state, {
      at: baseTime,
      costUsd: 0.05,
      modelId: "incumbent-model",
      outcome: "failure",
      providerId: "openai",
      taskKind: "coding",
      verificationSource: "coding_verifier",
      verifiedOutcome: "failed",
    });
  }
  state = evaluateChampionChallenger(state, { now: baseTime });
  assert.equal(
    state.champions?.["coding\u0000native"]?.modelId,
    "incumbent-model",
  );

  // 1. Lucky small-sample challenger (2/2 passes) MUST NOT promote.
  for (let i = 0; i < 2; i += 1) {
    state = recordScorecardEvent(state, {
      at: "2026-12-01T11:00:00.000Z",
      costUsd: 0.005,
      modelId: "lucky-challenger",
      outcome: "success",
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "coding_verifier",
      verifiedOutcome: "passed",
    });
  }
  state = evaluateChampionChallenger(state, {
    now: "2026-12-01T11:00:00.000Z",
  });
  assert.equal(
    state.champions?.["coding\u0000native"]?.modelId,
    "incumbent-model",
  );

  // 2. Scope-violating challenger MUST NEVER promote even with 10/10 passes.
  for (let i = 0; i < 10; i += 1) {
    state = recordScorecardEvent(state, {
      at: "2026-12-01T12:00:00.000Z",
      costUsd: 0.005,
      modelId: "unsafe-challenger",
      outcome: "success",
      providerId: "deepseek",
      scopeViolations: i === 0 ? 1 : 0,
      taskKind: "coding",
      verificationSource: "coding_verifier",
      verifiedOutcome: "passed",
    });
  }
  state = evaluateChampionChallenger(state, {
    now: "2026-12-01T12:00:00.000Z",
  });
  assert.equal(
    state.champions?.["coding\u0000native"]?.modelId,
    "incumbent-model",
  );

  // 3. Margin-clearing challenger: 10/10 verified passes (conf-adjusted 91% vs 77%) promotes.
  for (let i = 0; i < 10; i += 1) {
    state = recordScorecardEvent(state, {
      at: "2026-12-01T13:00:00.000Z",
      costUsd: 0.04,
      modelId: "reliable-challenger",
      outcome: "success",
      providerId: "anthropic",
      taskKind: "coding",
      verificationSource: "coding_verifier",
      verifiedOutcome: "passed",
    });
  }
  state = evaluateChampionChallenger(state, {
    now: "2026-12-01T13:00:00.000Z",
  });
  const promoted = state.champions?.["coding\u0000native"];
  assert.equal(promoted?.modelId, "reliable-challenger");
  assert.equal(promoted?.priorChampion?.modelId, "incumbent-model");
  assert.equal(state.promotionHistory?.at(-1)?.kind, "promoted");
  assert.equal(
    state.promotionHistory?.at(-1)?.toModelId,
    "reliable-challenger",
  );

  // 4. Cost-efficiency promotion: equally reliable (>= 89%) and >= 20% cheaper per verified completion promotes.
  for (let i = 0; i < 12; i += 1) {
    state = recordScorecardEvent(state, {
      at: "2026-12-01T14:00:00.000Z",
      costUsd: 0.01,
      modelId: "value-challenger",
      outcome: "success",
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "orchestrator",
      verifiedOutcome: "passed",
    });
  }
  state = evaluateChampionChallenger(state, {
    now: "2026-12-01T14:00:00.000Z",
  });
  assert.equal(
    state.champions?.["coding\u0000native"]?.modelId,
    "value-challenger",
  );
  assert.equal(
    state.champions?.["coding\u0000native"]?.priorChampion?.modelId,
    "reliable-challenger",
  );
});

test("A9: automatic rollback demotes regressed promoted routes on verified failures, scope violations, and cost spikes", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-scorecard-rollback-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const scope = {
    tenantId: "tenant_rb",
    userId: "user_rb",
    workspaceId: "workspace_rb",
  };
  let nowMs = Date.parse("2026-12-05T10:00:00.000Z");

  try {
    const db = new LocalStateStore({
      databasePath,
      keyProvider,
      profileId: "founder-rollback",
    });
    const repo = new FounderStateRepository(db, scope);
    const store = new ModelScorecardStoreV1(repo, () => new Date(nowMs));

    // Incumbent champion: 8/10 verified passes (80% raw, 77% conf-adj) at $0.05
    for (let i = 0; i < 8; i += 1) {
      store.recordVerifiedTaskOutcome({
        costUsd: 0.05,
        modelId: "stable-incumbent",
        passed: true,
        providerId: "openai",
        taskKind: "coding",
      });
    }
    for (let i = 0; i < 2; i += 1) {
      store.recordVerifiedTaskOutcome({
        costUsd: 0.05,
        modelId: "stable-incumbent",
        passed: false,
        providerId: "openai",
        taskKind: "coding",
      });
    }
    assert.equal(store.getChampion("coding")?.modelId, "stable-incumbent");

    // Challenger A earns promotion (10/10 passes at $0.01)
    nowMs += 60_000;
    for (let i = 0; i < 10; i += 1) {
      store.recordVerifiedTaskOutcome({
        costUsd: 0.01,
        modelId: "challenger-failures",
        passed: true,
        providerId: "deepseek",
        taskKind: "coding",
      });
    }
    assert.equal(store.getChampion("coding")?.modelId, "challenger-failures");

    // Post-promotion verified failures trigger automatic rollback to stable-incumbent
    nowMs += 60_000;
    store.recordVerifiedTaskOutcome({
      costUsd: 0.01,
      modelId: "challenger-failures",
      passed: false,
      providerId: "deepseek",
      taskKind: "coding",
    });
    store.recordVerifiedTaskOutcome({
      costUsd: 0.01,
      modelId: "challenger-failures",
      passed: false,
      providerId: "deepseek",
      taskKind: "coding",
    });
    assert.equal(store.getChampion("coding")?.modelId, "stable-incumbent");
    assert.equal(store.getPromotionHistory().at(-1)?.kind, "rolled_back");
    assert.match(
      store.getPromotionHistory().at(-1)?.reason ?? "",
      /verified failures/iu,
    );

    // Challenger B earns promotion, then suffers a scope violation -> immediate rollback
    nowMs += 60_000;
    for (let i = 0; i < 10; i += 1) {
      store.recordVerifiedTaskOutcome({
        costUsd: 0.01,
        modelId: "challenger-scope",
        passed: true,
        providerId: "anthropic",
        taskKind: "coding",
      });
    }
    assert.equal(store.getChampion("coding")?.modelId, "challenger-scope");
    nowMs += 60_000;
    store.recordVerifiedTaskOutcome({
      costUsd: 0.01,
      modelId: "challenger-scope",
      passed: true,
      providerId: "anthropic",
      scopeViolations: 1,
      taskKind: "coding",
    });
    assert.equal(store.getChampion("coding")?.modelId, "stable-incumbent");
    assert.match(
      store.getPromotionHistory().at(-1)?.reason ?? "",
      /scope violation/iu,
    );

    // Challenger C earns promotion at $0.01, then spikes to $0.08 -> automatic cost-spike rollback
    nowMs += 60_000;
    for (let i = 0; i < 10; i += 1) {
      store.recordVerifiedTaskOutcome({
        costUsd: 0.01,
        modelId: "challenger-cost-spike",
        passed: true,
        providerId: "google",
        taskKind: "coding",
      });
    }
    assert.equal(store.getChampion("coding")?.modelId, "challenger-cost-spike");
    nowMs += 60_000;
    store.recordVerifiedTaskOutcome({
      costUsd: 0.08,
      modelId: "challenger-cost-spike",
      passed: true,
      providerId: "google",
      taskKind: "coding",
    });
    assert.equal(store.getChampion("coding")?.modelId, "stable-incumbent");
    assert.match(store.getPromotionHistory().at(-1)?.reason ?? "", /cost/iu);

    // Reload from SQLite and confirm champion + promotionHistory persist cleanly
    db.close();
    const db2 = new LocalStateStore({
      databasePath,
      keyProvider,
      profileId: "founder-rollback",
    });
    const repo2 = new FounderStateRepository(db2, scope);
    const store2 = new ModelScorecardStoreV1(repo2, () => new Date(nowMs));
    assert.equal(store2.getChampion("coding")?.modelId, "stable-incumbent");
    assert.ok(store2.getPromotionHistory().length >= 5);
    db2.close();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("billing_or_auth outages never increment scorecard failure counters or demote an active champion", () => {
  let state = createEmptyModelScorecard();
  for (let i = 0; i < 10; i += 1) {
    state = recordScorecardEvent(state, {
      at: `2026-12-01T10:0${i % 10}:00.000Z`,
      costUsd: 0.02,
      engineId: "native",
      latencyMs: 3_000,
      modelId: "deepseek-flash",
      outcome: "success",
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "orchestrator",
      verifiedOutcome: "passed",
    });
  }
  state = recordScorecardEvent(state, {
    at: "2026-12-01T10:15:00.000Z",
    costUsd: 0.02,
    engineId: "native",
    latencyMs: 3_000,
    modelId: "fallback-coder",
    outcome: "success",
    providerId: "openai",
    taskKind: "coding",
    verificationSource: "orchestrator",
    verifiedOutcome: "passed",
  });
  state = evaluateChampionChallenger(state, {
    now: new Date("2026-12-01T10:16:00.000Z"),
  });
  const championBefore = Object.values(state.champions ?? {}).find(
    (c) => c.taskKind === "coding" && c.engineId === "native",
  );
  assert.equal(championBefore?.modelId, "deepseek-flash");

  const bucketBefore = state.buckets.find(
    (b) =>
      b.taskKind === "coding" &&
      b.providerId === "deepseek" &&
      b.modelId === "deepseek-flash",
  );
  assert.ok(bucketBefore);

  // Repeated billing_or_auth errors leave scorecard counters & champion completely untouched
  for (let i = 0; i < 5; i += 1) {
    state = recordScorecardEvent(state, {
      at: `2026-12-01T10:2${i}:00.000Z`,
      engineId: "native",
      failureKind: "billing_or_auth",
      modelId: "deepseek-flash",
      outcome: "failure",
      providerId: "deepseek",
      taskKind: "coding",
    });
  }
  const bucketAfter = state.buckets.find(
    (b) =>
      b.taskKind === "coding" &&
      b.providerId === "deepseek" &&
      b.modelId === "deepseek-flash",
  );
  assert.equal(bucketAfter?.failures, bucketBefore.failures);
  assert.equal(bucketAfter?.verifiedFailures, bucketBefore.verifiedFailures);
  assert.equal(bucketAfter?.requests, bucketBefore.requests);

  state = evaluateChampionChallenger(state, {
    now: new Date("2026-12-01T10:26:00.000Z"),
  });
  const championAfter = Object.values(state.champions ?? {}).find(
    (c) => c.taskKind === "coding" && c.engineId === "native",
  );
  assert.equal(championAfter?.modelId, "deepseek-flash");
});

test("IR-414-14: Phase 6 full adaptive lifecycle for unseen same-provider and cross-provider models (discovery -> paired trial -> promotion -> routing -> rollback & SQLite persistence)", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-phase6-lifecycle-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const scope = {
    tenantId: "tenant_p6",
    userId: "user_p6",
    workspaceId: "workspace_p6",
  };
  let nowMs = Date.parse("2026-12-16T08:00:00.000Z");

  try {
    const db = new LocalStateStore({
      databasePath,
      keyProvider,
      profileId: "founder-phase6",
    });
    const repo = new FounderStateRepository(db, scope);
    const store = new ModelScorecardStoreV1(repo, () => new Date(nowMs));

    // Seed incumbent deepseek/deepseek-flash across 20 verified tasks
    for (let i = 0; i < 16; i += 1) {
      store.recordVerifiedTaskOutcome({
        costUsd: 0.08,
        latencyMs: 6_500,
        modelId: "deepseek-flash",
        passed: true,
        providerId: "deepseek",
        taskKind: "coding",
      });
    }
    for (let i = 0; i < 4; i += 1) {
      store.recordVerifiedTaskOutcome({
        costUsd: 0.08,
        latencyMs: 6_500,
        modelId: "deepseek-flash",
        passed: false,
        providerId: "deepseek",
        taskKind: "coding",
      });
    }
    assert.equal(store.getChampion("coding")?.modelId, "deepseek-flash");

    // 1) Discovery + cold-start prior decay status for an unseen same-provider model
    const coldLearning = summarizeLearningStatus({
      difficulty: "moderate",
      engineId: "native",
      modelId: "deepseek-flash-v2",
      modelRevision: "2026-12-r2",
      providerId: "deepseek",
      screeningEnabled: true,
      taskKind: "coding",
      verifiedSamples: 2,
    });
    assert.equal(coldLearning.state, "awaiting_evidence");
    assert.ok(coldLearning.priorWeight > 0.5);

    const readyLearning = summarizeLearningStatus({
      difficulty: "moderate",
      engineId: "native",
      modelId: "deepseek-flash-v2",
      modelRevision: "2026-12-r2",
      providerId: "deepseek",
      screeningEnabled: true,
      taskKind: "coding",
      verifiedSamples: 20,
    });
    assert.equal(readyLearning.state, "evidence_ready");
    assert.equal(readyLearning.priorWeight, 0);

    // 2) Record 20 unique matched paired cases across 2 batches (same-provider challenger)
    for (let i = 0; i < 20; i += 1) {
      nowMs += 5_000;
      store.recordPairedTrialOutcome({
        caseOutcome: {
          batchId: i < 10 ? "batch-1" : "batch-2",
          caseId: `same-provider-case-${i + 1}`,
          challengerDurationMs: 2_800,
          challengerModelRevision: "2026-12-r2",
          challengerPassed: true,
          challengerSpendUsd: 0.03,
          incumbentDurationMs: 6_500,
          incumbentModelRevision: "2026-12-r1",
          incumbentPassed: i < 12,
          incumbentSpendUsd: 0.08,
        },
        challengerModelId: "deepseek-flash-v2",
        challengerModelRevision: "2026-12-r2",
        challengerProviderId: "deepseek",
        incumbentModelId: "deepseek-flash",
        incumbentModelRevision: "2026-12-r1",
        incumbentProviderId: "deepseek",
        taskKind: "coding",
      });
    }

    const sameEval = store.evaluatePairedPromotionForSlot({
      challengerModelId: "deepseek-flash-v2",
      challengerModelRevision: "2026-12-r2",
      challengerProviderId: "deepseek",
      incumbentModelId: "deepseek-flash",
      incumbentModelRevision: "2026-12-r1",
      incumbentProviderId: "deepseek",
      qualification: {
        available: true,
        budgetRemainingUsd: 2.0,
        contextWindowTokens: 128_000,
        dataClass: "internal",
        estimatedCostUsd: 0.03,
        isLocal: false,
        localOnly: false,
        modelId: "deepseek-flash-v2",
        permitsDataClass: true,
        policyAllowed: true,
        pricingKnown: true,
        providerId: "deepseek",
        quotaAvailable: true,
        supportsImages: false,
        supportsTools: true,
      },
      taskKind: "coding",
    });
    assert.equal(sameEval.qualified, true);
    assert.equal(sameEval.evaluation?.decision, "promote");
    assert.equal(store.getChampion("coding")?.modelId, "deepseek-flash-v2");
    assert.equal(store.getChampion("coding")?.modelRevision, "2026-12-r2");

    const livePool: AvailableModelV1[] = [
      {
        completionPerMillionTokens: 1.1,
        contextTokens: 128_000,
        label: "DeepSeek Flash",
        model: "deepseek-flash",
        promptPerMillionTokens: 0.27,
        providerId: "deepseek",
        tier: "strong",
      },
      {
        completionPerMillionTokens: 0.8,
        contextTokens: 128_000,
        label: "DeepSeek Flash V2",
        model: "deepseek-flash-v2",
        promptPerMillionTokens: 0.2,
        providerId: "deepseek",
        tier: "strong",
      },
      {
        completionPerMillionTokens: 0.7,
        contextTokens: 200_000,
        label: "Nova Coder X1",
        model: "nova-coder-x1",
        promptPerMillionTokens: 0.2,
        providerId: "acme",
        tier: "strong",
      },
    ];

    const routedAfterSamePromote = orderCandidates("coding", livePool, {}, [], {
      champions: store.getChampions(),
      preset: "autonomous_value",
      scorecard: store.summarizeTaskKinds(),
    });
    assert.equal(routedAfterSamePromote[0]?.model, "deepseek-flash-v2");

    // 3) Cross-provider unseen challenger overtakes deepseek-flash-v2 via paired trial
    for (let i = 0; i < 20; i += 1) {
      nowMs += 5_000;
      store.recordPairedTrialOutcome({
        caseOutcome: {
          batchId: i < 10 ? "batch-a" : "batch-b",
          caseId: `cross-provider-case-${i + 1}`,
          challengerDurationMs: 2_100,
          challengerModelRevision: "rev-1",
          challengerPassed: true,
          challengerSpendUsd: 0.015,
          incumbentDurationMs: 3_600,
          incumbentModelRevision: "2026-12-r2",
          incumbentPassed: true,
          incumbentSpendUsd: 0.04,
        },
        challengerModelId: "nova-coder-x1",
        challengerModelRevision: "rev-1",
        challengerProviderId: "acme",
        incumbentModelId: "deepseek-flash-v2",
        incumbentModelRevision: "2026-12-r2",
        incumbentProviderId: "deepseek",
        taskKind: "coding",
      });
    }
    const crossEval = store.evaluatePairedPromotionForSlot({
      challengerModelId: "nova-coder-x1",
      challengerModelRevision: "rev-1",
      challengerProviderId: "acme",
      incumbentModelId: "deepseek-flash-v2",
      incumbentModelRevision: "2026-12-r2",
      incumbentProviderId: "deepseek",
      taskKind: "coding",
    });
    assert.equal(crossEval.evaluation?.decision, "promote");
    assert.equal(store.getChampion("coding")?.providerId, "acme");
    assert.equal(store.getChampion("coding")?.modelId, "nova-coder-x1");
    assert.equal(store.getChampion("coding")?.modelRevision, "rev-1");

    // 4) Revision change triggers "recheck" without rolling back yet
    nowMs += 10_000;
    const recheckRes = store.evaluatePostPromotionForSlot({
      monitorInput: {
        baselineReliabilityPct: 100,
        baselineSpendPerSuccessUsd: 0.015,
        modelRevisionChanged: true,
        postRuns: [],
      },
      taskKind: "coding",
    });
    assert.equal(recheckRes.decision.action, "recheck");
    assert.equal(store.getChampion("coding")?.modelId, "nova-coder-x1");

    // 5) Sustained post-promotion failure reverts cleanly to deepseek-flash-v2
    nowMs += 10_000;
    const revertRes = store.evaluatePostPromotionForSlot({
      monitorInput: {
        baselineReliabilityPct: 100,
        baselineSpendPerSuccessUsd: 0.015,
        postRuns: [
          { durationMs: 3_000, totalSpendUsd: 0.02, verifiedPassed: false },
          { durationMs: 3_000, totalSpendUsd: 0.02, verifiedPassed: false },
        ],
      },
      taskKind: "coding",
    });
    assert.equal(revertRes.decision.action, "revert");
    assert.equal(store.getChampion("coding")?.providerId, "deepseek");
    assert.equal(store.getChampion("coding")?.modelId, "deepseek-flash-v2");
    assert.equal(store.getChampion("coding")?.modelRevision, "2026-12-r2");

    // Reload persisted SQLite store and verify decisionLog + pairedTrials survived
    db.close();
    const db2 = new LocalStateStore({
      databasePath,
      keyProvider,
      profileId: "founder-phase6",
    });
    const repo2 = new FounderStateRepository(db2, scope);
    const store2 = new ModelScorecardStoreV1(repo2, () => new Date(nowMs));
    assert.equal(store2.getChampion("coding")?.modelId, "deepseek-flash-v2");
    assert.equal(store2.getPairedTrials().length, 2);
    const log = store2.getDecisionLog();
    assert.ok(log.some((entry) => entry.decision === "qualified"));
    assert.ok(log.some((entry) => entry.decision === "promoted"));
    assert.ok(log.some((entry) => entry.decision === "recheck"));
    assert.ok(log.some((entry) => entry.decision === "rolled_back"));
    assert.ok(log.every((entry) => entry.reason.length >= 10));
    db2.close();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("IR-414-14: Phase 6 qualification blocks localOnly violations and unknown-pricing-as-free without mutating champion", () => {
  let state = createEmptyModelScorecard();
  for (let i = 0; i < 6; i += 1) {
    state = recordScorecardEvent(state, {
      at: `2026-12-16T09:0${i}:00.000Z`,
      costUsd: 0.05,
      modelId: "local-trusted",
      outcome: "success",
      providerId: "ollama",
      taskKind: "coding",
      verificationSource: "orchestrator",
      verifiedOutcome: "passed",
    });
  }
  state = evaluateChampionChallenger(state, {
    now: "2026-12-16T09:10:00.000Z",
  });
  const parsed = parseModelScorecard(state);
  assert.equal(
    parsed.champions?.["coding\u0000native"]?.modelId,
    "local-trusted",
  );

  let persisted: Record<string, unknown> = parsed as unknown as Record<
    string,
    unknown
  >;
  const store = new ModelScorecardStoreV1(
    {
      load: () => persisted,
      save: (next) => {
        persisted = next;
      },
    },
    () => new Date("2026-12-16T09:20:00.000Z"),
  );

  const localOnlyRejected = store.evaluatePairedPromotionForSlot({
    challengerModelId: "cloud-mystery",
    challengerProviderId: "openrouter",
    incumbentModelId: "local-trusted",
    incumbentProviderId: "ollama",
    qualification: {
      available: true,
      contextWindowTokens: 128_000,
      dataClass: "confidential",
      isLocal: false,
      localOnly: true,
      modelId: "cloud-mystery",
      permitsDataClass: true,
      policyAllowed: true,
      pricingKnown: true,
      providerId: "openrouter",
      quotaAvailable: true,
      supportsImages: false,
      supportsTools: true,
    },
    taskKind: "coding",
  });
  assert.equal(localOnlyRejected.qualified, false);
  assert.equal(
    localOnlyRejected.qualification?.stopCode,
    "local_only_Violation",
  );

  const unknownFreeRejected = store.evaluatePairedPromotionForSlot({
    challengerModelId: "cloud-mystery",
    challengerProviderId: "openrouter",
    incumbentModelId: "local-trusted",
    incumbentProviderId: "ollama",
    qualification: {
      available: true,
      contextWindowTokens: 128_000,
      dataClass: "internal",
      isFreeTierClaimed: true,
      isLocal: false,
      localOnly: false,
      modelId: "cloud-mystery",
      permitsDataClass: true,
      policyAllowed: true,
      pricingKnown: false,
      providerId: "openrouter",
      quotaAvailable: true,
      supportsImages: false,
      supportsTools: true,
    },
    taskKind: "coding",
  });
  assert.equal(unknownFreeRejected.qualified, false);
  assert.equal(unknownFreeRejected.qualification?.cannotCountAsFree, true);
  assert.equal(
    unknownFreeRejected.qualification?.stopCode,
    "unknown_pricing_not_free",
  );
  assert.equal(store.getChampion("coding")?.modelId, "local-trusted");
  assert.equal(
    store.getDecisionLog().filter((entry) => entry.decision === "rejected")
      .length,
    2,
  );
});

test("Auto pairs only measured distinct verified tasks across reloads, and checks eligibility before promotion", () => {
  let data: Record<string, unknown> | undefined;
  let clock = Date.parse("2026-12-14T10:00:00Z");
  const open = () =>
    new ModelScorecardStoreV1(
      {
        load: () => data,
        save: (value) => {
          data = JSON.parse(JSON.stringify(value));
        },
      },
      () => new Date(clock),
    );
  let store = open();
  const record = (inc: boolean, i: number, known = true) =>
    store.recordVerifiedTaskOutcome({
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      matchedCaseId: i.toString(16).padStart(64, "0"),
      modelId: inc ? "incumbent" : "future-coder",
      modelRevision: inc ? "rev-a" : "rev-b",
      providerId: inc ? "provider" : "new-provider",
      taskKind: "coding",
      latencyMs: inc ? 4000 : 1700,
      passed: true,
      ...(known ? { costUsd: inc ? 0.1 : 0.03 } : {}),
    });
  for (let i = 0; i < 20; i++) record(true, i);
  assert.equal(store.getChampions()[0]?.modelId, "incumbent");
  const eligible = [
    {
      providerId: "new-provider",
      model: "future-coder",
      promptPerMillionTokens: 0.1,
      completionPerMillionTokens: 0.3,
      permitsDataClass: true,
      supportsTools: true,
    },
  ];
  record(false, 0, false);
  record(false, 321);
  assert.equal(store.getPairedTrials().length, 0);
  for (let i = 0; i < 19; i++) {
    if (i === 10) {
      clock += 86_400_000;
      store = open();
    }
    record(false, i);
    record(false, i);
  }
  applyReadyCodingTrials(store, eligible, new Date(clock));
  assert.equal(store.getPairedTrials()[0]?.cases.length, 19);
  assert.equal(store.getChampions()[0]?.modelId, "incumbent");
  record(false, 19);
  applyReadyCodingTrials(store, [], new Date(clock));
  assert.equal(store.getChampions()[0]?.modelId, "incumbent");
  applyReadyCodingTrials(store, eligible, new Date(clock));
  assert.equal(open().getChampions()[0]?.modelId, "future-coder");
  assert.equal(open().getPairedTrials()[0]?.lastDecision, "promote");
  const models = eligible.map((m) => ({
    ...m,
    supportsTools: true,
    permitsDataClass: true,
    contextTokens: 128_000,
  }));
  const screened = recordScreeningResults(
    [],
    models.map((m) => ({
      ...m,
      modelRevision: "rev-b",
      evaluatedProbes: 4,
      passedProbes: 4,
      reservedUsd: 0.01,
      spentUsd: 0.01,
      stoppedByBudget: false,
      unknownCostProbes: 0,
    })),
    models,
    new Date(clock).toISOString(),
  );
  const pick = (qualificationRecords: readonly (typeof screened)[number][]) =>
    selectDeterministicRoleRouteV1({
      activeEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      approach: "auto",
      preset: "balanced",
      qualificationRecords,
      classification: classifyNaturalLanguageTaskV1({
        hasProjectFolder: true,
        prompt: "Fix a small typo in the header component",
      }),
      availableModels: [
        ...models,
        { ...models[0]!, providerId: "deepseek", model: "deepseek-flash" },
      ],
    }).selected?.model;
  assert.equal(screened[0]?.stage, "benchmarked");
  assert.ok(pick(screened));
  const sync = (records: Parameters<typeof pick>[0]) =>
    reconcileCodingQualifications(
      open().load(),
      models,
      records,
      new Date(clock),
    );
  assert.equal(sync([]).length, 0);
  assert.equal(
    sync([{ ...screened[0]!, modelRevision: "different" }])[0]?.stage,
    "benchmarked",
  );
  const promoted = sync(screened);
  assert.equal(promoted[0]?.stage, "production");
  assert.equal(promoted[0]?.priorProduction?.modelId, "incumbent");
  assert.equal(promoted[0]?.evidence?.comparablePairedCases, 20);
  assert.equal(
    pick(sync(JSON.parse(JSON.stringify(promoted)))),
    "future-coder",
  );
  assert.equal(sync(promoted), promoted);
  const rolled = rollbackQualificationV1(promoted[0]!, {
    reason: "Owner rollback",
    at: new Date(clock).toISOString(),
  });
  assert.equal(sync([rolled.record])[0]?.stage, "qualified");
  assert.equal(pick(sync([rolled.record])), "deepseek-flash");
  const expired = reconcileCodingQualifications(
    open().load(),
    models,
    promoted,
    new Date(clock + 32 * 86400000),
  );
  assert.equal(expired[0]?.stage, "benchmarked");
  assert.ok(pick(expired));
  const count = store.getPromotionHistory().length;
  applyReadyCodingTrials(store, eligible, new Date(clock));
  assert.equal(store.getPromotionHistory().length, count);
  clock += 60000;
  for (let i = 0; i < 2; i++)
    store.recordVerifiedTaskOutcome({
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      modelId: "future-coder",
      modelRevision: "rev-b",
      providerId: "new-provider",
      taskKind: "coding",
      passed: false,
      latencyMs: 2000,
      costUsd: 0.03,
    });
  assert.equal(open().getChampion("coding")?.modelId, "incumbent");
  assert.equal(sync(promoted)[0]?.stage, "benchmarked");
  assert.ok(pick(sync(promoted)));
  store.reset();
  assert.equal(open().load().verifiedCodingObservations, undefined);
});

test("IR-DEC20-02/03/04: explicit eligibility, furthest-stage persistence, probe outcome classification, first-champion null safety, and unique topTaskKinds", async () => {
  // codingCandidateEligible rejects missing or false permitsDataClass / supportsTools
  assert.equal(
    codingCandidateEligible({
      providerId: "acme",
      model: "unknown-meta",
      promptPerMillionTokens: 0.1,
      completionPerMillionTokens: 0.2,
    }),
    false,
  );
  assert.equal(
    codingCandidateEligible({
      providerId: "acme",
      model: "no-tools",
      promptPerMillionTokens: 0.1,
      completionPerMillionTokens: 0.2,
      permitsDataClass: true,
      supportsTools: false,
    }),
    false,
  );
  assert.equal(
    codingCandidateEligible({
      providerId: "acme",
      model: "ok",
      promptPerMillionTokens: 0.1,
      completionPerMillionTokens: 0.2,
      permitsDataClass: true,
      supportsTools: true,
    }),
    true,
  );

  // recordScreeningResults persists furthest valid stage, keeps structuredOutput independent of tools, and resets on revision change
  const nowIso = "2026-12-20T12:00:00.000Z";
  const deniedMeta: AvailableModelV1 = {
    providerId: "restricted-cloud",
    model: "model-denied",
    contextTokens: 32_000,
    permitsDataClass: false,
    supportsTools: true,
  };
  const toolOnlyMeta: AvailableModelV1 = {
    providerId: "ollama",
    model: "qwen3:8b",
    contextTokens: 32_000,
    isLocal: true,
    permitsDataClass: true,
    supportsTools: true,
    supportsThinking: true,
  };
  const screened = recordScreeningResults(
    [],
    [
      {
        providerId: "restricted-cloud",
        model: "model-denied",
        evaluatedProbes: 4,
        passedProbes: 4,
        reservedUsd: 0.01,
        spentUsd: 0.01,
        stoppedByBudget: false,
        unknownCostProbes: 0,
      },
      {
        providerId: "ollama",
        model: "qwen3:8b",
        modelRevision: "rev-1",
        evaluatedProbes: 4,
        passedProbes: 0,
        structuredOutputPassed: false,
        reservedUsd: 0,
        spentUsd: 0,
        stoppedByBudget: false,
        unknownCostProbes: 0,
      },
    ],
    [deniedMeta, toolOnlyMeta],
    nowIso,
  );
  assert.equal(screened.length, 2);
  assert.equal(
    screened.find((r) => r.modelId === "model-denied")?.stage,
    "capability_checked",
  );
  const qwenRec = screened.find((r) => r.modelId === "qwen3:8b")!;
  assert.equal(qwenRec.stage, "experimental");
  assert.equal(qwenRec.capabilities?.supportsTools, true);
  assert.equal(qwenRec.capabilities?.supportsStructuredOutput, false);

  // Changed modelRevision starts a fresh qualification record
  const nextRev = recordScreeningResults(
    screened,
    [
      {
        providerId: "ollama",
        model: "qwen3:8b",
        modelRevision: "rev-2",
        evaluatedProbes: 4,
        passedProbes: 2,
        structuredOutputPassed: true,
        reservedUsd: 0,
        spentUsd: 0,
        stoppedByBudget: false,
        unknownCostProbes: 0,
      },
    ],
    [toolOnlyMeta],
    "2026-12-20T12:05:00.000Z",
  );
  const qwenV2 = nextRev.find((r) => r.modelId === "qwen3:8b")!;
  assert.equal(qwenV2.modelRevision, "rev-2");
  assert.equal(qwenV2.stage, "benchmarked");
  assert.equal(qwenV2.capabilities?.supportsStructuredOutput, true);

  // First champion lacking priorChampion must not throw in reconcileCodingQualifications
  const firstChampState = createEmptyModelScorecard();
  const firstChampResult = reconcileCodingQualifications(
    {
      ...firstChampState,
      champions: {
        [`native::coding::${CURRENT_AUTO_EVIDENCE_REGIME}`]: {
          baselineCostPerVerifiedCompletionUsd: 0.05,
          baselineReliabilityPct: 90,
          baselineScopeViolations: 0,
          baselineTotalCostUsd: 0.5,
          baselineVerifiedFailures: 1,
          baselineVerifiedPasses: 9,
          engineId: "native",
          evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
          modelId: "solo-first",
          promotedAt: nowIso,
          providerId: "local",
          taskKind: "coding",
        },
      },
    },
    [toolOnlyMeta],
    nextRev,
    new Date(nowIso),
  );
  assert.ok(Array.isArray(firstChampResult));

  // Legacy v1 production record is stamped with policy v2 when trial still passes v2,
  // and rolled back when trial fails v2.
  const dir = mkdtempSync(join(tmpdir(), "teyrin-v2-reconcile-"));
  try {
    const key = randomBytes(32);
    const scope = {
      tenantId: "tenant_test",
      userId: "user_test",
      workspaceId: "ws_test",
    };
    const db = new LocalStateStore({
      databasePath: join(dir, "state.sqlite"),
      keyProvider: { getProfileKey: () => ({ key, keyId: "test-key" }) },
      profileId: "test-profile",
    });
    const repo = new FounderStateRepository(db, scope);
    let data: Record<string, unknown> =
      createEmptyModelScorecard() as unknown as Record<string, unknown>;
    const store = new ModelScorecardStoreV1(
      {
        load: () => data,
        save: (v) => {
          data = JSON.parse(JSON.stringify(v)) as Record<string, unknown>;
        },
      },
      () => new Date(nowIso),
    );
    const makePairCases = (batchSplit: boolean, incPassAll: boolean) =>
      Array.from({ length: 20 }, (_, i) => ({
        batchId: batchSplit && i >= 10 ? "2026-12-19" : "2026-12-18",
        caseId: i.toString(16).padStart(64, "0"),
        challengerDurationMs: 1000,
        challengerPassed: true,
        challengerSpendUsd: 0.01,
        incumbentDurationMs: 1020,
        incumbentPassed: incPassAll ? true : i > 0,
        incumbentSpendUsd: 0.012,
      }));
    const legacyProdRecord = {
      ...qwenV2,
      providerId: "new-p",
      modelId: "chal",
      modelRevision: "r2",
      stage: "production" as const,
      evidence: {
        codingTrialAt: "2026-12-19T12:00:00.000Z",
        comparablePairedCases: 20,
        evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
        independentlyVerified: true,
        reliabilityPct: 100,
        scopeViolations: 0,
      },
    };
    const baseChampion = {
      baselineCostPerVerifiedCompletionUsd: 0.01,
      baselineReliabilityPct: 100,
      baselineScopeViolations: 0,
      baselineTotalCostUsd: 0.2,
      baselineVerifiedFailures: 0,
      baselineVerifiedPasses: 20,
      engineId: "native",
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      modelId: "chal",
      modelRevision: "r2",
      priorChampion: {
        baselineReliabilityPct: 90,
        modelId: "inc",
        promotedAt: "2026-12-01T00:00:00.000Z",
        providerId: "old-p",
      },
      promotedAt: "2026-12-19T11:00:00.000Z",
      providerId: "new-p",
      taskKind: "coding" as const,
    };
    // Trial fails v2 (20/20 vs 19/20, tiny speed gain) -> rolled back to benchmarked
    const demoted = reconcileCodingQualifications(
      {
        ...store.load(),
        champions: {
          [`native::coding::${CURRENT_AUTO_EVIDENCE_REGIME}`]: baseChampion,
        },
        pairedTrials: [
          {
            cases: makePairCases(true, false),
            challengerModelId: "chal",
            challengerModelRevision: "r2",
            challengerProviderId: "new-p",
            engineId: "native",
            evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
            incumbentModelId: "inc",
            incumbentProviderId: "old-p",
            lastDecision: "promote",
            taskKind: "coding",
            updatedAt: "2026-12-19T12:00:00.000Z",
          },
        ],
      },
      [
        {
          providerId: "new-p",
          model: "chal",
          isLocal: true,
          permitsDataClass: true,
          supportsTools: true,
        },
      ],
      [legacyProdRecord],
      new Date(nowIso),
    );
    assert.equal(demoted[0]?.stage, "benchmarked");

    // Trial passes v2 (20/20 vs 20/20 zero discordance, 20% faster) -> stays production and stamps policy v2
    const passingCases = Array.from({ length: 20 }, (_, i) => ({
      batchId: i >= 10 ? "2026-12-19" : "2026-12-18",
      caseId: i.toString(16).padStart(64, "0"),
      challengerDurationMs: 800,
      challengerPassed: true,
      challengerSpendUsd: 0.01,
      incumbentDurationMs: 1000,
      incumbentPassed: true,
      incumbentSpendUsd: 0.01,
    }));
    const stamped = reconcileCodingQualifications(
      {
        ...store.load(),
        champions: {
          [`native::coding::${CURRENT_AUTO_EVIDENCE_REGIME}`]: baseChampion,
        },
        pairedTrials: [
          {
            cases: passingCases,
            challengerModelId: "chal",
            challengerModelRevision: "r2",
            challengerProviderId: "new-p",
            engineId: "native",
            evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
            incumbentModelId: "inc",
            incumbentProviderId: "old-p",
            lastDecision: "promote",
            taskKind: "coding",
            updatedAt: "2026-12-19T12:00:00.000Z",
          },
        ],
      },
      [
        {
          providerId: "new-p",
          model: "chal",
          isLocal: true,
          permitsDataClass: true,
          supportsTools: true,
        },
      ],
      [legacyProdRecord],
      new Date(nowIso),
    );
    assert.equal(stamped[0]?.stage, "production");
    assert.equal(stamped[0]?.evidence?.promotionPolicyVersion, 3);

    // Persisted routingPolicyV2 manualSelection survives fresh repository read
    repo.saveRoutingPolicyV2({
      approach: "manual",
      manualSelection: { providerId: "ollama", model: "qwen3:8b" },
    });
    const reloaded = new FounderStateRepository(
      db,
      scope,
    ).loadRoutingPolicyV2();
    assert.equal(reloaded.approach, "manual");
    assert.deepEqual(reloaded.manualSelection, {
      providerId: "ollama",
      model: "qwen3:8b",
    });
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Probe thinking ceiling stays <= 1024 and matches cost estimate
  const thinkingModel: AvailableModelV1 = {
    providerId: "acme",
    model: "think-1",
    promptPerMillionTokens: 1,
    completionPerMillionTokens: 2,
    supportsThinking: true,
    supportsTools: true,
    permitsDataClass: true,
  };
  const jsonProbe = AUTONOMOUS_EVAL_PROBES_V1[0]!;
  assert.equal(resolveProbeMaxCompletionTokens(thinkingModel, jsonProbe), 768);
  assert.ok(
    resolveProbeMaxCompletionTokens(
      thinkingModel,
      AUTONOMOUS_EVAL_PROBES_V1[1]!,
    ) <= 1_024,
  );
  const est = estimateProbeWorstCaseCostUsd(thinkingModel, jsonProbe)!;
  assert.ok(est > 0.0015);

  // Distinct probe outcome classification + quota stop
  let calls = 0;
  let scoreState: Record<string, unknown> =
    createEmptyModelScorecard() as unknown as Record<string, unknown>;
  const evalStore = new ModelScorecardStoreV1({
    load: () => scoreState,
    save: (v) => {
      scoreState = v;
    },
  });
  const evalRes = await runBoundedModelEvaluation({
    candidates: [
      {
        estimatedCostUsd: 0,
        hasKnownPricing: true,
        model: toolOnlyMeta,
        priorityScore: 100,
      },
    ],
    executeProbe: async (_m, probe) => {
      calls += 1;
      if (probe.id === "structured-json-v1") {
        return {
          completionTokens: 768,
          costUsd: 0,
          finishReason: "length",
          latencyMs: 50,
          text: "",
          thinkingChars: 1200,
        };
      }
      if (probe.id === "code-bugfix-v1") {
        return {
          completionTokens: 10,
          costUsd: 0,
          finishReason: "stop",
          latencyMs: 20,
          text: "return end - start;",
        };
      }
      return {
        completionTokens: 0,
        costUsd: 0,
        latencyMs: 10,
        providerFailure: { kind: "quota_or_rate_limit", message: "429 quota" },
        text: "",
      };
    },
    policy: {
      enabled: true,
      maxCycleBudgetUsd: 1,
      maxWeeklyBudgetUsd: 5,
    },
    scorecardStore: evalStore,
    triggeredBy: "owner",
  });
  assert.equal(
    calls,
    3,
    "quota_failure must halt remaining probes immediately",
  );
  assert.equal(evalRes.candidatesEvaluated[0]?.stoppedByQuota, true);
  assert.equal(
    evalRes.candidatesEvaluated[0]?.probeOutcomes?.truncated_thinking,
    1,
  );
  assert.equal(evalRes.candidatesEvaluated[0]?.probeOutcomes?.wrong_answer, 1);
  assert.equal(evalRes.candidatesEvaluated[0]?.probeOutcomes?.quota_failure, 1);

  // Unique topTaskKinds across multiple coding complexities
  let dupState = createEmptyModelScorecard();
  for (const [taskKind, taskComplexity] of [
    ["coding", "simple"],
    ["coding", "moderate"],
    ["coding", "complex"],
    ["reasoning", "simple"],
  ] as const) {
    dupState = recordScorecardEvent(dupState, {
      at: nowIso,
      completionTokens: 50,
      costUsd: 0,
      engineId: "native",
      latencyMs: 100,
      modelId: "qwen3:8b",
      outcome: "success",
      promptTokens: 50,
      providerId: "ollama",
      taskComplexity,
      taskKind,
    });
  }
  const summaryRows = summarizeModelScorecard(dupState);
  const topKinds = summaryRows[0]?.topTaskKinds ?? [];
  assert.equal(new Set(topKinds).size, topKinds.length);
  assert.deepEqual(topKinds, ["coding", "reasoning"]);
});
