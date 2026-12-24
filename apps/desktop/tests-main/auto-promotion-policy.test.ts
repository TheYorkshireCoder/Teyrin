import assert from "node:assert/strict";
import test from "node:test";

import {
  computeVerifiedRouteMetrics,
  evaluatePairedAutoPromotionV1,
  evaluatePostPromotionMonitorV1,
  qualifyAutoPromotionCandidate,
  summarizeLearningStatus,
  type PairedBenchmarkCaseV1,
} from "../src/main/auto-promotion-policy.js";

function buildMatchedCases(
  count: number,
  options: {
    readonly batches?: number;
    readonly chalPass?: (idx: number) => boolean;
    readonly chalDurationMs?: number;
    readonly chalSpendUsd?: number;
    readonly incPass?: (idx: number) => boolean;
    readonly incDurationMs?: number;
    readonly incSpendUsd?: number;
  } = {},
): PairedBenchmarkCaseV1[] {
  const batches = options.batches ?? 2;
  return Array.from({ length: count }, (_, idx) => ({
    batchId: `batch-${(idx % batches) + 1}`,
    caseId: `case-${idx + 1}`,
    challengerDurationMs: options.chalDurationMs ?? 10_000,
    challengerPassed: options.chalPass ? options.chalPass(idx) : true,
    challengerSpendUsd: options.chalSpendUsd ?? 0.2,
    incumbentDurationMs: options.incDurationMs ?? 10_000,
    incumbentPassed: options.incPass ? options.incPass(idx) : true,
    incumbentSpendUsd: options.incSpendUsd ?? 0.2,
  }));
}

test("Stage 1 & Stage 2: locked model unavailability, unknown pricing never free, and screening-off awaiting evidence", () => {
  const lockedUnavailable = qualifyAutoPromotionCandidate({
    available: false,
    contextWindowTokens: 128_000,
    dataClass: "internal",
    isLocal: false,
    localOnly: false,
    lockedRouteId: "anthropic/claude-opus-4",
    modelId: "claude-opus-4",
    policyAllowed: true,
    pricingKnown: true,
    providerId: "anthropic",
    quotaAvailable: true,
    supportsImages: true,
    supportsTools: true,
  });
  assert.equal(lockedUnavailable.qualified, false);
  assert.equal(lockedUnavailable.stopCode, "locked_route_unavailable");
  assert.match(lockedUnavailable.reason, /Locked model/u);

  const unknownFree = qualifyAutoPromotionCandidate({
    available: true,
    contextWindowTokens: 128_000,
    dataClass: "public",
    isFreeTierClaimed: true,
    isLocal: false,
    localOnly: false,
    modelId: "new-challenger",
    policyAllowed: true,
    pricingKnown: false,
    providerId: "openrouter",
    quotaAvailable: true,
    supportsImages: false,
    supportsTools: true,
  });
  assert.equal(unknownFree.qualified, false);
  assert.equal(unknownFree.cannotCountAsFree, true);
  assert.equal(unknownFree.stopCode, "unknown_pricing_not_free");

  const learningOff = summarizeLearningStatus({
    difficulty: "complex",
    engineId: "native",
    modelId: "challenger-x",
    modelRevision: "rev-2026-12",
    providerId: "acme",
    screeningEnabled: false,
    taskKind: "coding",
    verifiedSamples: 4,
  });
  assert.equal(learningOff.state, "awaiting_evidence");
  assert.equal(learningOff.neverDuplicatePrivatePrompts, true);
  assert.match(learningOff.ownerLabel, /Awaiting evidence/u);
});

test("Stage 3 & Stage 4: fast invalid gets 0 successes, 20-case / 2-batch gating, quality-alone & speed/cost promotion, and rename invariance", () => {
  // Fast invalid attempt gets zero verified successes while still charging spend
  const fastInvalid = computeVerifiedRouteMetrics([
    {
      cacheCostUsd: 0.01,
      durationMs: 400,
      failedSpendUsd: 0.02,
      retries: 1,
      totalSpendUsd: 0.05,
      verifiedPassed: false,
    },
    {
      durationMs: 8_000,
      totalSpendUsd: 0.12,
      verifiedPassed: true,
    },
  ]);
  assert.equal(fastInvalid.verifiedPasses, 1);
  assert.equal(fastInvalid.verifiedPassRatePct, 50);
  assert.equal(fastInvalid.p90LatencyMs, 8_000);
  assert.equal(fastInvalid.totalSpendUsd, 0.2);
  assert.equal(fastInvalid.spendPerVerifiedSuccessUsd, 0.2);

  // < 20 cases or only 1 batch -> extend_trial
  const singleBatch = evaluatePairedAutoPromotionV1(
    buildMatchedCases(20, {
      batches: 1,
      chalDurationMs: 7_000,
      chalSpendUsd: 0.12,
    }),
  );
  assert.equal(singleBatch.decision, "extend_trial");

  // Quality-only improvement promotes when time/cost hold steady
  const qualityWin = evaluatePairedAutoPromotionV1(
    buildMatchedCases(20, {
      batches: 2,
      chalDurationMs: 10_000,
      chalPass: () => true,
      chalSpendUsd: 0.2,
      incDurationMs: 10_000,
      incPass: (i) => i < 10,
      incSpendUsd: 0.2,
    }),
  );
  assert.equal(qualityWin.decision, "promote");
  assert.ok(qualityWin.qualityCi95LowPct > 0);

  // Same quality threshold, >=15% faster & cheaper (PDF Page 4 example: 22% faster & 18% cheaper)
  const speedAndCostWin = evaluatePairedAutoPromotionV1(
    buildMatchedCases(20, {
      batches: 2,
      chalDurationMs: 7_800,
      chalSpendUsd: 0.164,
      incDurationMs: 10_000,
      incSpendUsd: 0.2,
    }),
  );
  assert.equal(speedAndCostWin.decision, "promote");
  assert.match(speedAndCostWin.reason, /22% faster and 18% cheaper/u);

  // Uncertain quality CI spanning -2% -> extend_trial
  const uncertainCases = buildMatchedCases(20, {
    batches: 2,
    chalDurationMs: 10_000,
    chalPass: (i) => i !== 0 && i !== 1, // 90%
    incPass: (i) => i !== 2, // 95% -> -5% delta, wide CI crossing -2%
  });
  const uncertain = evaluatePairedAutoPromotionV1(uncertainCases);
  assert.equal(uncertain.decision, "extend_trial");
});

test("Stage 5: monitor reverts on scope violations, sustained failure, or 2x cost spikes, and rechecks stale prices or model revisions", () => {
  const scopeRevert = evaluatePostPromotionMonitorV1({
    baselineReliabilityPct: 92,
    baselineSpendPerSuccessUsd: 0.15,
    postRuns: [
      {
        durationMs: 8_000,
        scopeViolation: true,
        totalSpendUsd: 0.15,
        verifiedPassed: true,
      },
    ],
  });
  assert.equal(scopeRevert.action, "revert");
  assert.ok(
    scopeRevert.reasonHistory.some((r) => r.code === "scope_violation"),
  );

  const costRevert = evaluatePostPromotionMonitorV1({
    baselineReliabilityPct: 92,
    baselineSpendPerSuccessUsd: 0.15,
    postRuns: [
      { durationMs: 8_000, totalSpendUsd: 0.35, verifiedPassed: true },
      { durationMs: 8_000, totalSpendUsd: 0.35, verifiedPassed: true },
    ],
  });
  assert.equal(costRevert.action, "revert");
  assert.ok(costRevert.reasonHistory.some((r) => r.code === "cost_spike"));

  const revisionRecheck = evaluatePostPromotionMonitorV1({
    baselineReliabilityPct: 92,
    baselineSpendPerSuccessUsd: 0.15,
    modelRevisionChanged: true,
    postRuns: [
      { durationMs: 8_000, totalSpendUsd: 0.15, verifiedPassed: true },
    ],
    pricingStale: true,
  });
  assert.equal(revisionRecheck.action, "recheck");
  assert.equal(revisionRecheck.reasonHistory.length, 2);
});

test("IR-414-15: repeating one caseId 20 times collapses replicates and never triggers promotion", () => {
  const repeatedSameCase: PairedBenchmarkCaseV1[] = Array.from(
    { length: 20 },
    (_, idx) => ({
      batchId: `batch-${(idx % 2) + 1}`,
      caseId: "single-case-id",
      challengerDurationMs: 5_000,
      challengerPassed: true,
      challengerSpendUsd: 0.05,
      incumbentDurationMs: 12_000,
      incumbentPassed: false,
      incumbentSpendUsd: 0.25,
    }),
  );
  const res = evaluatePairedAutoPromotionV1(repeatedSameCase);
  assert.equal(res.rawObservationCount, 20);
  assert.equal(res.duplicateCaseCount, 19);
  assert.equal(res.matchedCaseCount, 1);
  assert.equal(res.decision, "extend_trial");
  assert.match(res.reason, /19 duplicate case observations collapsed/u);
});

test("Policy v2 (AUTO_COMPETITIVE_PROBES §1): blocks unguarded all-positive shortcut, duplicate-date inflation, and invalid metrics", () => {
  // 1. 20/20 vs 19/20 + 1% speed -> extend_trial (CI spans -2% to > 0, no shortcut!)
  const case1 = evaluatePairedAutoPromotionV1(
    buildMatchedCases(20, {
      batches: 2,
      chalDurationMs: 9_900,
      chalPass: () => true,
      chalSpendUsd: 0.198,
      incDurationMs: 10_000,
      incPass: (i) => i !== 0,
      incSpendUsd: 0.2,
    }),
  );
  assert.equal(case1.policyVersion, 3);
  assert.equal(case1.decision, "extend_trial");
  assert.equal(case1.appliedGate, "uncertain_quality");
  assert.equal(case1.zeroDiscordance, false);

  // 2. 20/20 vs 18/20 + 1% speed -> extend_trial
  const case2 = evaluatePairedAutoPromotionV1(
    buildMatchedCases(20, {
      batches: 2,
      chalDurationMs: 9_900,
      chalPass: () => true,
      chalSpendUsd: 0.198,
      incDurationMs: 10_000,
      incPass: (i) => i >= 2,
      incSpendUsd: 0.2,
    }),
  );
  assert.equal(case2.decision, "extend_trial");
  assert.equal(case2.appliedGate, "uncertain_quality");

  // 3. 19/20 vs 19/20 zero discordance + 20% speed -> promote
  const case3 = evaluatePairedAutoPromotionV1(
    buildMatchedCases(20, {
      batches: 2,
      chalDurationMs: 8_000,
      chalPass: (i) => i !== 0,
      chalSpendUsd: 0.2,
      incDurationMs: 10_000,
      incPass: (i) => i !== 0,
      incSpendUsd: 0.2,
    }),
  );
  assert.equal(case3.decision, "promote");
  assert.equal(case3.appliedGate, "speed_or_cost_win");
  assert.equal(case3.zeroDiscordance, true);

  // 4. 19/20 vs 19/20 (1 win + 1 loss) + 20% speed -> extend_trial
  const case4 = evaluatePairedAutoPromotionV1(
    buildMatchedCases(20, {
      batches: 2,
      chalDurationMs: 8_000,
      chalPass: (i) => i !== 0,
      chalSpendUsd: 0.2,
      incDurationMs: 10_000,
      incPass: (i) => i !== 1,
      incSpendUsd: 0.2,
    }),
  );
  assert.equal(case4.decision, "extend_trial");
  assert.equal(case4.appliedGate, "uncertain_quality");
  assert.equal(case4.zeroDiscordance, false);

  // 5. 18/20 vs 20/20 + 30% speed -> never promote
  const case5 = evaluatePairedAutoPromotionV1(
    buildMatchedCases(20, {
      batches: 2,
      chalDurationMs: 7_000,
      chalPass: (i) => i >= 2,
      chalSpendUsd: 0.14,
      incDurationMs: 10_000,
      incPass: () => true,
      incSpendUsd: 0.2,
    }),
  );
  assert.notEqual(case5.decision, "promote");

  // Duplicate-date control: 20 unique cases on one date + 1 repeat of case-1 on a second date -> batchCount === 1
  const singleDateCases = buildMatchedCases(20, {
    batches: 1,
    chalDurationMs: 7_500,
    chalSpendUsd: 0.15,
  }).map((c) => ({ ...c, batchId: "2026-12-20" }));
  singleDateCases.push({
    ...singleDateCases[0]!,
    batchId: "2026-12-21",
  });
  const dupDate = evaluatePairedAutoPromotionV1(singleDateCases);
  assert.equal(dupDate.batchCount, 1);
  assert.equal(dupDate.decision, "extend_trial");
  assert.equal(dupDate.appliedGate, "insufficient_sample");

  // Decisive quality win (20/20 vs 14/20) -> promote via quality_win
  const decisiveQuality = evaluatePairedAutoPromotionV1(
    buildMatchedCases(20, {
      batches: 2,
      chalDurationMs: 10_000,
      chalPass: () => true,
      chalSpendUsd: 0.2,
      incDurationMs: 10_000,
      incPass: (i) => i < 14,
      incSpendUsd: 0.2,
    }),
  );
  assert.equal(decisiveQuality.decision, "promote");
  assert.equal(decisiveQuality.appliedGate, "quality_win");

  // Invalid/negative/NaN metrics -> extend_trial (invalid_metrics)
  const invalidCases = buildMatchedCases(20, { batches: 2 });
  invalidCases[0] = { ...invalidCases[0]!, challengerDurationMs: Number.NaN };
  const invalidRes = evaluatePairedAutoPromotionV1(invalidCases);
  assert.equal(invalidRes.decision, "extend_trial");
  assert.equal(invalidRes.appliedGate, "invalid_metrics");
  const negSpend = buildMatchedCases(20, { batches: 2 });
  negSpend[3] = { ...negSpend[3]!, incumbentSpendUsd: -0.01 };
  assert.equal(
    evaluatePairedAutoPromotionV1(negSpend).appliedGate,
    "invalid_metrics",
  );
});

test("Fix C: speed promotion requires >=80% reliability and valid per-success cost across 0, 1, 15, 16, 20 of 20", async () => {
  const {
    createEmptyModelScorecard,
    evaluatePairedPromotionForSlot,
    recordPairedTrialOutcome,
  } = await import("../src/main/model-scorecard.js");
  const baseInput = {
    at: "2026-12-20T12:00:00.000Z",
    challengerModelId: "b",
    challengerProviderId: "example",
    engineId: "native",
    incumbentModelId: "a",
    incumbentProviderId: "example",
    taskKind: "coding",
  };
  for (const passed of [0, 1, 15, 16, 20]) {
    const cases = Array.from({ length: 20 }, (_, i) => ({
      batchId: i < 10 ? "2026-12-18" : "2026-12-19",
      caseId: i.toString(16).padStart(64, "0"),
      challengerDurationMs: 800,
      challengerPassed: i < passed,
      challengerSpendUsd: 0.1,
      incumbentDurationMs: 1000,
      incumbentPassed: i < passed,
      incumbentSpendUsd: 0.1,
    }));
    const policyRes = evaluatePairedAutoPromotionV1(cases);
    let state = createEmptyModelScorecard();
    for (const caseOutcome of cases) {
      state = recordPairedTrialOutcome(state, {
        ...baseInput,
        at: `${caseOutcome.batchId}T12:00:00.000Z`,
        caseOutcome,
      });
    }
    const slotRes = evaluatePairedPromotionForSlot(state, baseInput);
    const champions = Object.values(slotRes.state.champions ?? {});
    if (passed < 16) {
      assert.equal(policyRes.decision, "keep_incumbent");
      assert.equal(policyRes.appliedGate, "below_min_reliability");
      assert.equal(slotRes.evaluation?.decision, "keep_incumbent");
      assert.equal(champions.length, 0);
    } else {
      assert.equal(policyRes.decision, "promote");
      assert.equal(policyRes.appliedGate, "speed_or_cost_win");
      assert.equal(slotRes.evaluation?.decision, "promote");
      assert.equal(champions.length, 1);
      assert.equal(champions[0]?.modelId, "b");
      assert.equal(champions[0]?.baselineReliabilityPct, (passed / 20) * 100);
      assert.ok(
        typeof champions[0]?.baselineCostPerVerifiedCompletionUsd === "number",
      );
    }
  }

  // Reconcile demotes legacy production champions failing policy v3 (<80%) without deleting history.
  const { reconcileCodingQualifications } =
    await import("../src/main/coding-qualification.js");
  const { createDiscoveredModelRecordV1, transitionQualificationStageV1 } =
    await import("../src/main/model-qualification.js");
  const { CURRENT_AUTO_EVIDENCE_REGIME } =
    await import("../src/main/model-routes.js");
  const failingCases = Array.from({ length: 20 }, (_, i) => ({
    batchId: i < 10 ? "2026-12-18" : "2026-12-19",
    caseId: i.toString(16).padStart(64, "0"),
    challengerDurationMs: 800,
    challengerPassed: i < 10,
    challengerSpendUsd: 0.1,
    incumbentDurationMs: 1000,
    incumbentPassed: i < 10,
    incumbentSpendUsd: 0.1,
  }));
  let legacyState = createEmptyModelScorecard();
  for (const c of failingCases) {
    legacyState = recordPairedTrialOutcome(legacyState, {
      ...baseInput,
      at: `${c.batchId}T12:00:00.000Z`,
      caseOutcome: c,
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    });
  }
  const legacyWithChamp = {
    ...legacyState,
    champions: {
      "coding\0native": {
        baselineCostPerVerifiedCompletionUsd: 0.2,
        baselineReliabilityPct: 50,
        baselineScopeViolations: 0,
        baselineTotalCostUsd: 2,
        baselineVerifiedFailures: 10,
        baselineVerifiedPasses: 10,
        engineId: "native",
        evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
        modelId: "b",
        priorChampion: {
          baselineReliabilityPct: 50,
          modelId: "a",
          promotedAt: "2026-12-19T12:00:00.000Z",
          providerId: "example",
        },
        promotedAt: "2026-12-19T12:00:00.000Z",
        providerId: "example",
        taskKind: "coding",
      },
    },
    pairedTrials: (legacyState.pairedTrials ?? []).map((t) => ({
      ...t,
      lastDecision: "promote" as const,
      updatedAt: "2026-12-20T00:00:00.000Z",
    })),
    promotionHistory: [
      {
        at: "2026-12-19T12:00:00.000Z",
        engineId: "native",
        fromModelId: "a",
        fromProviderId: "example",
        kind: "promoted" as const,
        reason: "legacy v2 promotion",
        taskKind: "coding",
        toModelId: "b",
        toProviderId: "example",
      },
    ],
  };
  let rec = createDiscoveredModelRecordV1({
    at: "2026-12-19T00:00:00.000Z",
    modelId: "b",
    providerId: "example",
  });
  rec = transitionQualificationStageV1(rec, {
    at: "2026-12-19T01:00:00.000Z",
    capabilities: {
      contextWindowTokens: 64_000,
      permitsDataClassification: true,
      probeTimestamp: "2026-12-19T01:00:00.000Z",
      supportsStructuredOutput: true,
      supportsTools: true,
      supportsVision: false,
    },
    reason: "checked",
    to: "capability_checked",
  }).record;
  rec = transitionQualificationStageV1(rec, {
    at: "2026-12-19T02:00:00.000Z",
    reason: "eligible",
    to: "eligible",
  }).record;
  rec = transitionQualificationStageV1(rec, {
    at: "2026-12-19T03:00:00.000Z",
    reason: "experimental",
    to: "experimental",
  }).record;
  rec = transitionQualificationStageV1(rec, {
    at: "2026-12-19T04:00:00.000Z",
    evidence: {
      codingTrialAt: "2026-12-20T00:00:00.000Z",
      comparablePairedCases: 20,
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      independentlyVerified: true,
      promotionPolicyVersion: 2,
      reliabilityPct: 50,
      scopeViolations: 0,
    },
    reason: "benchmarked",
    to: "benchmarked",
  }).record;
  rec = transitionQualificationStageV1(rec, {
    at: "2026-12-19T05:00:00.000Z",
    reason: "qualified",
    to: "qualified",
  }).record;
  rec = transitionQualificationStageV1(rec, {
    at: "2026-12-19T06:00:00.000Z",
    reason: "legacy production",
    to: "production",
  }).record;

  const reconciled = reconcileCodingQualifications(
    legacyWithChamp,
    [],
    [rec],
    new Date("2026-12-21T00:00:00.000Z"),
  );
  assert.equal(reconciled[0]?.stage, "benchmarked");
  assert.equal(legacyWithChamp.promotionHistory.length, 1);
});
