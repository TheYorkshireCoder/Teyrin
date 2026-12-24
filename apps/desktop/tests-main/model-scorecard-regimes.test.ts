import assert from "node:assert/strict";
import test from "node:test";

import {
  CURRENT_AUTO_EVIDENCE_REGIME,
  orderCandidates,
} from "../src/main/model-routes.js";
import {
  DEFAULT_PAIRED_MIN_MATCHED_CASES,
  ModelScorecardStoreV1,
  bucketKey,
  evaluateChampionChallenger,
  evaluatePairedPromotionForSlot,
  evaluatePostPromotionForSlot,
  parseModelScorecard,
  pruneExpiredScorecardBuckets,
  recordPairedTrialOutcome,
  recordScorecardEvent,
  summarizeModelScorecardTaskKinds,
  createEmptyModelScorecard,
} from "../src/main/model-scorecard.js";

function memoryPersistence(initial?: Record<string, unknown>) {
  let stored = initial ? structuredClone(initial) : undefined;
  return {
    load: () => (stored ? structuredClone(stored) : undefined),
    save: (value: Record<string, unknown>) => {
      stored = structuredClone(value);
    },
    snapshot: () => stored,
  };
}

function buildPairedCases(count: number, startDate = "2026-12-01") {
  const base = Date.parse(`${startDate}T00:00:00.000Z`);
  return Array.from({ length: count }, (_, idx) => {
    const day = new Date(base + (idx % 3) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    return {
      batchId: day,
      caseId: `case-${idx + 1}`,
      challengerDurationMs: 4_000,
      challengerPassed: true,
      challengerSpendUsd: 0.08,
      incumbentDurationMs: 8_000,
      incumbentPassed: idx % 5 !== 0,
      incumbentSpendUsd: 0.25,
    };
  });
}

test("1. entirely fresh current-regime evidence receives full weight and promotes cleanly", () => {
  let state = createEmptyModelScorecard();
  for (let i = 0; i < 10; i += 1) {
    state = recordScorecardEvent(state, {
      at: `2026-12-18T10:${String(i).padStart(2, "0")}:00.000Z`,
      costUsd: 0.1,
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      latencyMs: 5_000,
      modelId: "deepseek-flash",
      outcome: "success",
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "coding_verifier",
      verifiedOutcome: "passed",
    });
  }
  const rows = summarizeModelScorecardTaskKinds(state, {
    activeEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    now: "2026-12-19T00:00:00.000Z",
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.evidenceRegime, CURRENT_AUTO_EVIDENCE_REGIME);
  assert.equal(rows[0]!.isOutdatedRegime, undefined);
  assert.equal(rows[0]!.verifiedPasses, 10);

  const evaluated = evaluateChampionChallenger(state, {
    activeEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    minVerifiedSamples: 5,
    now: "2026-12-19T00:00:00.000Z",
  });
  const champ = evaluated.champions?.["coding\u0000native"];
  assert.ok(champ);
  assert.equal(champ.evidenceRegime, CURRENT_AUTO_EVIDENCE_REGIME);
  assert.equal(champ.modelId, "deepseek-flash");
});

test("2. one legacy unstamped event followed by 20 fresh current-regime events stay isolated", () => {
  const legacyAt = "2026-12-01T08:00:00.000Z";
  let state = recordScorecardEvent(createEmptyModelScorecard(), {
    at: legacyAt,
    costUsd: 1.5,
    latencyMs: 25_000,
    modelId: "deepseek-chat",
    outcome: "failure",
    providerId: "deepseek",
    taskKind: "coding",
    verificationSource: "coding_verifier",
    verifiedOutcome: "failed",
  });
  for (let i = 0; i < 20; i += 1) {
    state = recordScorecardEvent(state, {
      at: `2026-12-18T12:${String(i).padStart(2, "0")}:00.000Z`,
      costUsd: 0.14,
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      latencyMs: 4_000,
      modelId: "deepseek-chat",
      outcome: "success",
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "coding_verifier",
      verifiedOutcome: "passed",
    });
  }
  assert.equal(state.buckets.length, 2);
  const legacyBucket = state.buckets.find(
    (b) => b.evidenceRegime === undefined,
  );
  const freshBucket = state.buckets.find(
    (b) => b.evidenceRegime === CURRENT_AUTO_EVIDENCE_REGIME,
  );
  assert.ok(legacyBucket);
  assert.ok(freshBucket);
  // Legacy bucket timestamp MUST NOT be refreshed by current-regime writes.
  assert.equal(legacyBucket.lastUsedAt, legacyAt);
  assert.equal(legacyBucket.verifiedFailures, 1);
  assert.equal(legacyBucket.verifiedPasses, 0);
  // Current-regime bucket has all 20 fresh passes with intact regime tag.
  assert.equal(freshBucket.verifiedPasses, 20);
  assert.equal(freshBucket.verifiedFailures, 0);
  assert.equal(freshBucket.evidenceRegime, CURRENT_AUTO_EVIDENCE_REGIME);

  const activeRows = summarizeModelScorecardTaskKinds(state, {
    activeEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    now: "2026-12-19T00:00:00.000Z",
  });
  assert.equal(activeRows.length, 1);
  assert.equal(activeRows[0]!.evidenceRegime, CURRENT_AUTO_EVIDENCE_REGIME);
  assert.equal(activeRows[0]!.verifiedPasses, 20);
  assert.equal(activeRows[0]!.verifiedFailures, 0);

  const evaluated = evaluateChampionChallenger(state, {
    activeEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    minVerifiedSamples: 5,
    now: "2026-12-19T00:00:00.000Z",
  });
  const champ = evaluated.champions?.["coding\u0000native"];
  assert.ok(champ);
  assert.equal(champ.evidenceRegime, CURRENT_AUTO_EVIDENCE_REGIME);
  assert.equal(champ.baselineVerifiedPasses, 20);
});

test("3. multiple regime changes remain independently separated", () => {
  let state = createEmptyModelScorecard();
  for (const [regime, day, passed] of [
    ["regime-v1", "2026-12-02", false],
    ["regime-v2", "2026-12-10", true],
    ["regime-v3", "2026-12-18", true],
  ] as const) {
    state = recordScorecardEvent(state, {
      at: `${day}T09:00:00.000Z`,
      costUsd: 0.1,
      evidenceRegime: regime,
      latencyMs: 3_000,
      modelId: "model-a",
      outcome: passed ? "success" : "failure",
      providerId: "prov",
      taskKind: "coding",
      verificationSource: "coding_verifier",
      verifiedOutcome: passed ? "passed" : "failed",
    });
  }
  assert.equal(state.buckets.length, 3);
  const v3Only = summarizeModelScorecardTaskKinds(state, {
    activeEvidenceRegime: "regime-v3",
    includeLegacyRegimes: false,
    now: "2026-12-19T00:00:00.000Z",
  });
  assert.equal(v3Only.length, 1);
  assert.equal(v3Only[0]!.evidenceRegime, "regime-v3");
});

test("4. persistence round-trip preserves regime-separated buckets intact", () => {
  const persistence = memoryPersistence();
  const store1 = new ModelScorecardStoreV1(
    persistence,
    () => new Date("2026-12-19T00:00:00.000Z"),
  );
  store1.record({
    at: "2026-12-05T00:00:00.000Z",
    modelId: "deepseek-flash",
    outcome: "failure",
    providerId: "deepseek",
    taskKind: "coding",
    verificationSource: "coding_verifier",
    verifiedOutcome: "failed",
  });
  store1.record({
    at: "2026-12-18T00:00:00.000Z",
    evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    modelId: "deepseek-flash",
    outcome: "success",
    providerId: "deepseek",
    taskKind: "coding",
    verificationSource: "coding_verifier",
    verifiedOutcome: "passed",
  });

  const store2 = new ModelScorecardStoreV1(
    persistence,
    () => new Date("2026-12-19T00:00:00.000Z"),
  );
  const loaded = store2.load();
  assert.equal(loaded.buckets.length, 2);
  assert.notEqual(
    bucketKey("deepseek", "deepseek-flash", "coding", "native", undefined),
    bucketKey(
      "deepseek",
      "deepseek-flash",
      "coding",
      "native",
      CURRENT_AUTO_EVIDENCE_REGIME,
    ),
  );
});

test("5. expired legacy evidence ages out while current-regime evidence stays active", () => {
  let state = recordScorecardEvent(createEmptyModelScorecard(), {
    at: "2026-09-01T00:00:00.000Z",
    modelId: "deepseek-chat",
    outcome: "success",
    providerId: "deepseek",
    taskKind: "coding",
    verificationSource: "coding_verifier",
    verifiedOutcome: "passed",
  });
  state = recordScorecardEvent(state, {
    at: "2026-12-18T00:00:00.000Z",
    evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    modelId: "deepseek-chat",
    outcome: "success",
    providerId: "deepseek",
    taskKind: "coding",
    verificationSource: "coding_verifier",
    verifiedOutcome: "passed",
  });
  const pruned = pruneExpiredScorecardBuckets(state, {
    evidenceExpiryWindowMs: 30 * 86_400_000,
    now: "2026-12-19T00:00:00.000Z",
  });
  assert.equal(pruned.buckets.length, 1);
  assert.equal(pruned.buckets[0]!.evidenceRegime, CURRENT_AUTO_EVIDENCE_REGIME);
});

test("6. mixed model revisions keep distinct buckets", () => {
  let state = recordScorecardEvent(createEmptyModelScorecard(), {
    at: "2026-12-15T00:00:00.000Z",
    evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    modelId: "claude-sonnet",
    modelRevision: "2026-10-01",
    outcome: "failure",
    providerId: "anthropic",
    taskKind: "coding",
    verificationSource: "coding_verifier",
    verifiedOutcome: "failed",
  });
  state = recordScorecardEvent(state, {
    at: "2026-12-18T00:00:00.000Z",
    evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    modelId: "claude-sonnet",
    modelRevision: "2026-12-01",
    outcome: "success",
    providerId: "anthropic",
    taskKind: "coding",
    verificationSource: "coding_verifier",
    verifiedOutcome: "passed",
  });
  assert.equal(state.buckets.length, 2);
});

test("7. legacy champions receive zero routing bonus in current regime", () => {
  const ordered = orderCandidates(
    "coding",
    [
      {
        completionPerMillionTokens: 1.1,
        isLocal: false,
        isSubscription: false,
        model: "deepseek-chat",
        promptPerMillionTokens: 0.27,
        providerId: "deepseek",
      },
      {
        completionPerMillionTokens: 0.5,
        isLocal: false,
        isSubscription: false,
        model: "deepseek-flash",
        promptPerMillionTokens: 0.14,
        providerId: "deepseek",
      },
    ],
    {},
    [],
    {
      champions: [
        {
          engineId: "native",
          modelId: "deepseek-chat",
          providerId: "deepseek",
          taskKind: "coding",
          // intentionally unstamped legacy champion
        },
      ],
      currentEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      mode: "balanced",
      nowMs: Date.parse("2026-12-19T00:00:00.000Z"),
      preset: "balanced",
    },
  );
  assert.equal(ordered[0]?.model, "deepseek-flash");
});

test("8 & 9. paired challenger promotion stamps evidenceRegime and rollback restores priorChampion regime", () => {
  let state = createEmptyModelScorecard();
  for (let i = 0; i < 6; i += 1) {
    state = recordScorecardEvent(state, {
      at: `2026-12-10T10:0${i}:00.000Z`,
      costUsd: 0.25,
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      latencyMs: 8_000,
      modelId: "incumbent-model",
      outcome: "success",
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "coding_verifier",
      verifiedOutcome: "passed",
    });
    state = recordScorecardEvent(state, {
      at: `2026-12-11T10:0${i}:00.000Z`,
      costUsd: 0.08,
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      latencyMs: 4_000,
      modelId: "challenger-model",
      outcome: "success",
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "coding_verifier",
      verifiedOutcome: "passed",
    });
  }
  state = {
    ...state,
    champions: {
      "coding\u0000native": {
        baselineCostPerVerifiedCompletionUsd: 0.25,
        baselineReliabilityPct: 90,
        baselineScopeViolations: 0,
        baselineTotalCostUsd: 1.5,
        baselineVerifiedFailures: 0,
        baselineVerifiedPasses: 6,
        engineId: "native",
        evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
        modelId: "incumbent-model",
        promotedAt: "2026-12-10T12:00:00.000Z",
        providerId: "deepseek",
        taskKind: "coding",
      },
    },
  };

  for (const c of buildPairedCases(DEFAULT_PAIRED_MIN_MATCHED_CASES)) {
    state = recordPairedTrialOutcome(state, {
      at: "2026-12-12T12:00:00.000Z",
      caseOutcome: c,
      challengerModelId: "challenger-model",
      challengerProviderId: "deepseek",
      engineId: "native",
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      incumbentModelId: "incumbent-model",
      incumbentProviderId: "deepseek",
      taskKind: "coding",
    });
  }
  const promoted = evaluatePairedPromotionForSlot(state, {
    at: "2026-12-13T12:00:00.000Z",
    challengerModelId: "challenger-model",
    challengerProviderId: "deepseek",
    engineId: "native",
    evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    incumbentModelId: "incumbent-model",
    incumbentProviderId: "deepseek",
    taskKind: "coding",
  });
  const champAfterPromote = promoted.state.champions?.["coding\u0000native"];
  assert.equal(promoted.evaluation?.decision, "promote");
  assert.equal(champAfterPromote?.modelId, "challenger-model");
  assert.equal(champAfterPromote?.evidenceRegime, CURRENT_AUTO_EVIDENCE_REGIME);
  assert.equal(
    champAfterPromote?.priorChampion?.evidenceRegime,
    CURRENT_AUTO_EVIDENCE_REGIME,
  );

  const rolledBack = evaluatePostPromotionForSlot(promoted.state, {
    at: "2026-12-14T12:00:00.000Z",
    engineId: "native",
    monitorInput: {
      baselineReliabilityPct: 95,
      baselineSpendPerSuccessUsd: 0.08,
      postRuns: Array.from({ length: 12 }, () => ({
        durationMs: 12_000,
        scopeViolation: false,
        totalSpendUsd: 0.4,
        verifiedPassed: false,
      })),
    },
    taskKind: "coding",
  });
  assert.equal(rolledBack.decision.action, "revert");
  const restored = rolledBack.state.champions?.["coding\u0000native"];
  assert.equal(restored?.modelId, "incumbent-model");
  assert.equal(restored?.evidenceRegime, CURRENT_AUTO_EVIDENCE_REGIME);
});

test("10. backwards-compatible migration loads existing unstamped user scorecard JSON cleanly", () => {
  const legacyRaw = {
    version: 1,
    updatedAt: "2026-12-15T12:00:00.000Z",
    buckets: [
      {
        providerId: "deepseek",
        modelId: "deepseek-chat",
        taskKind: "coding",
        requests: 65,
        successes: 55,
        failures: 10,
        retries: 0,
        regenerations: 0,
        undos: 0,
        unverifiedCompletions: 0,
        verifiedPasses: 55,
        verifiedFailures: 10,
        totalLatencyMs: 650_000,
        latencySamples: 65,
        totalCostUsd: 97.5,
        totalTokens: 1_000_000,
        cacheReadTokens: 500_000,
        lastUsedAt: "2026-12-15T12:00:00.000Z",
      },
    ],
    champions: {
      "coding\u0000native": {
        providerId: "deepseek",
        modelId: "deepseek-chat",
        taskKind: "coding",
        engineId: "native",
        promotedAt: "2026-12-15T12:00:00.000Z",
        baselineReliabilityPct: 84,
        baselineScopeViolations: 0,
        baselineTotalCostUsd: 97.5,
        baselineVerifiedFailures: 10,
        baselineVerifiedPasses: 55,
      },
    },
  };

  const parsed = parseModelScorecard(legacyRaw);
  assert.equal(parsed.buckets.length, 1);
  assert.equal(parsed.buckets[0]!.evidenceRegime, undefined);
  assert.equal(parsed.buckets[0]!.verifiedPasses, 55);

  const afterFresh = recordScorecardEvent(parsed, {
    at: "2026-12-19T00:00:00.000Z",
    costUsd: 0.14,
    evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    latencyMs: 3_000,
    modelId: "deepseek-chat",
    outcome: "success",
    providerId: "deepseek",
    taskKind: "coding",
    verificationSource: "coding_verifier",
    verifiedOutcome: "passed",
  });
  assert.equal(afterFresh.buckets.length, 2);
  const rows = summarizeModelScorecardTaskKinds(afterFresh, {
    activeEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    now: "2026-12-19T01:00:00.000Z",
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.evidenceRegime, CURRENT_AUTO_EVIDENCE_REGIME);
  assert.equal(rows[0]!.verifiedPasses, 1);
});
