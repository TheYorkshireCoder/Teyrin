import assert from "node:assert/strict";
import test from "node:test";

import {
  AUTONOMOUS_EVAL_PROBES_V1,
  optimizeAllOrchestrationRoles,
  runBoundedModelEvaluation,
  selectAutonomousEvalCandidates,
} from "../src/main/autonomous-model-eval.js";
import type { AvailableModelV1 } from "../src/main/model-routes.js";
import { pinCampaignRoute } from "../src/main/model-routes.js";
import {
  ModelScorecardStoreV1,
  createEmptyModelScorecard,
} from "../src/main/model-scorecard.js";

function createMemoryScorecardStore(initial = createEmptyModelScorecard()) {
  let current: Record<string, unknown> = initial as unknown as Record<
    string,
    unknown
  >;
  return new ModelScorecardStoreV1(
    {
      load: () => current,
      save: (next) => {
        current = next;
      },
    },
    () => new Date("2026-12-06T12:00:00.000Z"),
  );
}

const SAMPLE_MODELS: readonly AvailableModelV1[] = [
  {
    completionPerMillionTokens: 0.8,
    contextTokens: 128_000,
    model: "deepseek/deepseek-v5-fast",
    label: "DeepSeek V5 Fast",
    promptPerMillionTokens: 0.2,
    providerId: "openrouter",
    tier: "fast",
  },
  {
    completionPerMillionTokens: 15,
    contextTokens: 200_000,
    model: "claude-opus-4-6",
    label: "Claude Opus 4.6",
    promptPerMillionTokens: 5,
    providerId: "anthropic",
    tier: "flagship",
  },
  {
    completionPerMillionTokens: 6,
    contextTokens: 256_000,
    model: "gpt-5.2",
    label: "GPT-5.2",
    promptPerMillionTokens: 1.5,
    providerId: "openai",
    tier: "strong",
  },
  {
    // Unknown pricing must stay excluded from autonomous eval unless approved.
    contextTokens: 64_000,
    model: "unpriced/mystery-1",
    label: "Mystery Unpriced",
    providerId: "openrouter",
    tier: "fast",
  },
];

test("selectAutonomousEvalCandidates filters unpriced/excluded models and enforces cycle & weekly budgets", () => {
  const scorecard = createEmptyModelScorecard();
  const candidates = selectAutonomousEvalCandidates({
    excludedModelsByProvider: {
      openai: ["gpt-5.2"],
    },
    models: SAMPLE_MODELS,
    nowMs: Date.parse("2026-12-06T12:00:00.000Z"),
    policy: {
      enabled: true,
      maxCycleBudgetUsd: 0.05,
      maxWeeklyBudgetUsd: 0.5,
    },
    scorecard,
  });

  const ids = candidates.map(
    (entry) => `${entry.model.providerId}:${entry.model.model}`,
  );
  assert.equal(ids.includes("openrouter:unpriced/mystery-1"), false);
  assert.equal(ids.includes("openai:gpt-5.2"), false);
  assert.equal(ids.includes("openrouter:deepseek/deepseek-v5-fast"), true);

  // Weekly budget nearly exhausted stops selection cleanly.
  const blocked = selectAutonomousEvalCandidates({
    models: SAMPLE_MODELS,
    policy: {
      enabled: true,
      maxCycleBudgetUsd: 0.25,
      maxWeeklyBudgetUsd: 0.5,
    },
    scorecard,
    weeklySpentUsd: 0.5,
  });
  assert.equal(blocked.length, 0);
});

test("runBoundedModelEvaluation screens models without promoting to coding champion, preserves unknown-cost provenance, records actual model revision, and enforces pre-dispatch budget", async () => {
  const store = createMemoryScorecardStore();
  const disabledResult = await runBoundedModelEvaluation({
    candidates: selectAutonomousEvalCandidates({
      models: SAMPLE_MODELS,
      policy: {
        enabled: false,
        maxCycleBudgetUsd: 0.25,
        maxWeeklyBudgetUsd: 1,
      },
      scorecard: store.load(),
    }),
    executeProbe: async () => ({ latencyMs: 120, text: "" }),
    policy: { enabled: false, maxCycleBudgetUsd: 0.25, maxWeeklyBudgetUsd: 1 },
    scorecardStore: store,
    triggeredBy: "automatic",
  });
  assert.equal(disabledResult.skippedReason, "disabled_by_policy");

  const runProbeResponse = (probeId: string): string => {
    switch (probeId) {
      case "structured-json-v1":
        return '{"status":"ok","items":[2,4,6]}';
      case "code-bugfix-v1":
        return "function rangeCount(start: number, end: number) { return end - start + 1; }";
      case "reasoning-constraint-v1":
        return "C->A->B";
      case "tool-adherence-v1":
        return '{"tool":"read_file","path":"src/index.ts","startLine":10,"endLine":40}';
      default:
        return "";
    }
  };

  // Running the 4-probe screening suite repeatedly must NEVER promote a model
  // into a production coding champion or increment verifiedPasses.
  for (let round = 0; round < 2; round += 1) {
    const res = await runBoundedModelEvaluation({
      candidates: [
        {
          estimatedCostUsd: 0.002,
          hasKnownPricing: true,
          model: SAMPLE_MODELS[0]!,
          priorityScore: 50,
        },
      ],
      executeProbe: async (_model, probe) => ({
        actualModel: "deepseek/deepseek-v5-fast-20261115",
        completionTokens: 40,
        costUsd: 0.0005,
        latencyMs: 180,
        modelRevision: "20261115",
        promptTokens: 120,
        text: runProbeResponse(probe.id),
      }),
      policy: {
        enabled: true,
        maxCycleBudgetUsd: 0.25,
        maxWeeklyBudgetUsd: 1,
      },
      scorecardStore: store,
      triggeredBy: "automatic",
    });
    assert.equal(
      res.candidatesEvaluated[0]?.passedProbes,
      AUTONOMOUS_EVAL_PROBES_V1.length,
    );
    assert.equal(
      res.candidatesEvaluated[0]?.actualModelId,
      "deepseek/deepseek-v5-fast-20261115",
    );
    assert.equal(res.candidatesEvaluated[0]?.modelRevision, "20261115");
  }

  // Screening alone must NOT create a coding champion or verifiedPasses.
  assert.equal(store.getChampion("coding", "native"), undefined);
  const codingBucket = store
    .load()
    .buckets.find(
      (b) =>
        b.modelId === "deepseek/deepseek-v5-fast" && b.taskKind === "coding",
    );
  assert.equal(codingBucket?.verifiedPasses, 0);
  assert.equal(codingBucket?.screeningPasses, 6);
  assert.equal(
    codingBucket?.actualModelId,
    "deepseek/deepseek-v5-fast-20261115",
  );
  assert.equal(codingBucket?.modelRevision, "20261115");

  // Unknown-priced candidate preserves unknown-cost provenance (costUsd omitted,
  // unpricedRequests incremented, conservative budget held — never fabricated $0.0025).
  const unpricedStore = createMemoryScorecardStore();
  const unpricedRes = await runBoundedModelEvaluation({
    candidates: selectAutonomousEvalCandidates({
      allowUnknownPricedModels: true,
      models: [SAMPLE_MODELS[3]!],
      policy: {
        enabled: true,
        maxCycleBudgetUsd: 0.1,
        maxWeeklyBudgetUsd: 0.5,
      },
      scorecard: unpricedStore.load(),
    }),
    executeProbe: async (_model, probe) => ({
      completionTokens: 30,
      latencyMs: 90,
      promptTokens: 100,
      text: runProbeResponse(probe.id),
    }),
    policy: { enabled: true, maxCycleBudgetUsd: 0.1, maxWeeklyBudgetUsd: 0.5 },
    scorecardStore: unpricedStore,
    triggeredBy: "owner",
  });
  assert.equal(unpricedRes.spentUsd, 0);
  assert.equal(unpricedRes.reservedUsd, 0.1);
  assert.equal(unpricedRes.unknownCostProbes, 1);
  const unpricedBucket = unpricedStore
    .load()
    .buckets.find((b) => b.modelId === "unpriced/mystery-1");
  assert.equal(unpricedBucket?.totalCostUsd, 0);
  assert.equal(unpricedBucket?.unpricedRequests, 1);
  assert.equal(unpricedBucket?.pricedRequests, undefined);

  // Hard budget cap halts mid-run before overspending.
  let invokedProbes = 0;
  const capped = await runBoundedModelEvaluation({
    candidates: [
      {
        estimatedCostUsd: 0.04, // 0.01 per probe
        hasKnownPricing: true,
        model: SAMPLE_MODELS[1]!,
        priorityScore: 40,
      },
    ],
    executeProbe: async (_model, probe) => {
      invokedProbes += 1;
      return {
        costUsd: 0.01,
        latencyMs: 100,
        text: runProbeResponse(probe.id),
      };
    },
    policy: {
      enabled: true,
      maxCycleBudgetUsd: 0.025,
      maxWeeklyBudgetUsd: 1,
    },
    scorecardStore: store,
    triggeredBy: "owner",
  });
  assert.equal(invokedProbes, 2);
  assert.equal(capped.candidatesEvaluated[0]?.stoppedByBudget, true);
  assert.ok(capped.spentUsd <= 0.025);
});

test("optimizeAllOrchestrationRoles updates all 8 roles while preserving owner locks, active campaign pins, and reviewer independence", () => {
  const store = createMemoryScorecardStore();
  // Seed strong verified record for deepseek/deepseek-v5-fast on coding & reasoning.
  for (let i = 0; i < 6; i += 1) {
    store.recordVerifiedTaskOutcome({
      costUsd: 0.001,
      engineId: "native",
      latencyMs: 150,
      modelId: "deepseek/deepseek-v5-fast",
      passed: true,
      providerId: "openrouter",
      taskKind: "coding",
      verificationSource: "orchestrator",
    });
    store.recordVerifiedTaskOutcome({
      costUsd: 0.004,
      engineId: "native",
      latencyMs: 250,
      modelId: "gpt-5.2",
      passed: true,
      providerId: "openai",
      taskKind: "reasoning",
      verificationSource: "orchestrator",
    });
  }

  const pinned = pinCampaignRoute(
    {},
    "camp-1",
    { model: "claude-opus-4-6", providerId: "anthropic" },
    {
      engineId: "native",
      pinnedAt: "2026-12-06T11:55:00.000Z",
      taskKind: "quick",
    },
  );
  const result = optimizeAllOrchestrationRoles({
    availableModels: SAMPLE_MODELS.filter(
      (m) => m.model !== "unpriced/mystery-1",
    ),
    campaignId: "camp-1",
    campaignPinnedRoutes: pinned,
    currentRoutes: {
      architect: {
        locked: true,
        model: "claude-opus-4-6",
        providerId: "anthropic",
      },
      background: {
        model: "claude-opus-4-6",
        providerId: "anthropic",
      },
    },
    scorecard: store.load(),
    scorecardStore: store,
  });

  // Owner-locked architect stayed untouched; campaign-pinned quick/background stayed untouched.
  assert.equal(result.skippedLockedRoles.includes("architect"), true);
  assert.equal(result.routes.architect?.model, "claude-opus-4-6");
  assert.equal(result.routes.architect?.locked, true);
  assert.equal(result.skippedPinnedRoles.includes("background"), true);
  assert.equal(result.routes.background?.model, "claude-opus-4-6");

  // All 8 roles are populated, and reviewer never reuses the locked architect OR localWorker model.
  assert.ok(result.routes.localWorker);
  assert.ok(result.routes.reviewer);
  assert.ok(result.routes.repair);
  assert.ok(result.routes.research);
  assert.ok(result.routes.specialist);
  assert.ok(result.routes.cloudEscalation);
  assert.notEqual(
    `${result.routes.reviewer?.providerId}:${result.routes.reviewer?.model}`,
    `${result.routes.architect?.providerId}:${result.routes.architect?.model}`,
  );
  assert.notEqual(
    `${result.routes.reviewer?.providerId}:${result.routes.reviewer?.model}`,
    `${result.routes.localWorker?.providerId}:${result.routes.localWorker?.model}`,
  );

  // Active campaign prevents modifying routes while campaign is running.
  const frozen = optimizeAllOrchestrationRoles({
    activeCampaignIds: ["goal_live_1"],
    availableModels: SAMPLE_MODELS.filter(
      (m) => m.model !== "unpriced/mystery-1",
    ),
    currentRoutes: {
      localWorker: { model: "gpt-5.2", providerId: "openai" },
    },
    scorecard: store.load(),
    scorecardStore: store,
  });
  assert.equal(frozen.updatedRoles.length, 0);
  assert.equal(frozen.routes.localWorker?.model, "gpt-5.2");
  assert.equal(frozen.skippedPinnedRoles.includes("localWorker"), true);

  // Screening-only evidence must NEVER promote a model into production coding worker.
  const screeningOnlyStore = createMemoryScorecardStore();
  for (let i = 0; i < 6; i += 1) {
    screeningOnlyStore.recordScreeningOutcome({
      costUsd: 0.0002,
      engineId: "native",
      latencyMs: 80,
      modelId: "deepseek/deepseek-v5-fast",
      passed: true,
      providerId: "openrouter",
      taskKind: "coding",
    });
  }
  const screeningOnlyResult = optimizeAllOrchestrationRoles({
    availableModels: SAMPLE_MODELS.filter(
      (m) => m.model !== "unpriced/mystery-1",
    ),
    currentRoutes: {
      localWorker: { model: "claude-opus-4-6", providerId: "anthropic" },
    },
    scorecard: screeningOnlyStore.load(),
    scorecardStore: screeningOnlyStore,
  });
  assert.equal(
    screeningOnlyResult.routes.localWorker?.model,
    "claude-opus-4-6",
  );
});

test("selectAutonomousEvalCandidates runs zero background probes when disabled or in local_only mode", () => {
  const scorecard = createEmptyModelScorecard();
  const withLocalPool: readonly AvailableModelV1[] = [
    ...SAMPLE_MODELS,
    {
      completionPerMillionTokens: 0,
      contextTokens: 32_000,
      label: "Qwen 3 8B",
      model: "qwen3:8b",
      promptPerMillionTokens: 0,
      providerId: "ollama",
      tier: "fast",
    },
  ];

  // Policy disabled blocks background candidate selection unless explicitly owner-triggered
  const disabledResult = selectAutonomousEvalCandidates({
    models: withLocalPool,
    policy: {
      enabled: false,
      maxCycleBudgetUsd: 0.25,
      maxWeeklyBudgetUsd: 2.0,
    },
    scorecard,
  });
  assert.deepEqual(disabledResult, []);

  // local_only preset excludes all paid cloud models even if policy is enabled
  const localOnlyResult = selectAutonomousEvalCandidates({
    models: withLocalPool,
    policy: {
      enabled: true,
      maxCycleBudgetUsd: 0.25,
      maxWeeklyBudgetUsd: 2.0,
    },
    preset: "local_only",
    scorecard,
  });
  assert.equal(
    localOnlyResult.every((entry) => entry.model.providerId === "ollama"),
    true,
  );
});

test("IR-414-14: optimizeAllOrchestrationRoles evaluates pending paired trials and records plain-English decision logs while respecting locks and pins", () => {
  const store = createMemoryScorecardStore();
  // Seed real verified development evidence for incumbent and unseen challenger
  for (let i = 0; i < 6; i += 1) {
    store.recordVerifiedTaskOutcome({
      costUsd: 0.08,
      latencyMs: 5_000,
      modelId: "deepseek/deepseek-v5-fast",
      passed: i < 4,
      providerId: "openrouter",
      taskKind: "coding",
    });
    store.recordVerifiedTaskOutcome({
      costUsd: 0.02,
      latencyMs: 2_500,
      modelId: "acme/nova-worker-v2",
      passed: true,
      providerId: "acme",
      taskKind: "coding",
    });
  }
  for (let i = 0; i < 20; i += 1) {
    store.recordPairedTrialOutcome({
      caseOutcome: {
        batchId: i < 10 ? "batch-1" : "batch-2",
        caseId: `orch-case-${i + 1}`,
        challengerDurationMs: 2_200,
        challengerModelRevision: "2026-12-v2",
        challengerPassed: true,
        challengerSpendUsd: 0.02,
        incumbentDurationMs: 5_000,
        incumbentModelRevision: "2026-12-v1",
        incumbentPassed: i < 12,
        incumbentSpendUsd: 0.08,
      },
      challengerModelId: "acme/nova-worker-v2",
      challengerModelRevision: "2026-12-v2",
      challengerProviderId: "acme",
      incumbentModelId: "deepseek/deepseek-v5-fast",
      incumbentModelRevision: "2026-12-v1",
      incumbentProviderId: "openrouter",
      taskKind: "coding",
    });
  }

  const pool: readonly AvailableModelV1[] = [
    ...SAMPLE_MODELS,
    {
      completionPerMillionTokens: 0.5,
      contextTokens: 128_000,
      label: "Acme Nova Worker V2",
      model: "acme/nova-worker-v2",
      promptPerMillionTokens: 0.15,
      providerId: "acme",
      tier: "strong",
    },
  ];

  const optimized = optimizeAllOrchestrationRoles({
    availableModels: pool,
    currentRoutes: {
      architect: {
        locked: true,
        model: "claude-opus-4-6",
        providerId: "anthropic",
      },
      localWorker: {
        model: "deepseek/deepseek-v5-fast",
        providerId: "openrouter",
      },
    },
    scorecard: store.load(),
    scorecardStore: store,
  });

  assert.equal(optimized.routes.architect?.model, "claude-opus-4-6");
  assert.ok(optimized.skippedLockedRoles.includes("architect"));
  assert.equal(store.getChampion("coding")?.modelId, "acme/nova-worker-v2");
  assert.equal(optimized.routes.localWorker?.model, "acme/nova-worker-v2");

  const log = store.getDecisionLog();
  assert.ok(log.some((entry) => entry.decision === "promoted"));
  assert.ok(
    log.some(
      (entry) =>
        entry.decision === "routed" &&
        entry.role === "localWorker" &&
        entry.modelId === "acme/nova-worker-v2",
    ),
  );
});
