/*
 * Five-Stage Paired Auto Promotion Policy (Phase 5 / Design Review Page 4):
 *
 *   1. Qualify   — policy, data class, capability, budget/quota, lock & pricing checks
 *   2. Learn     — (provider, model, revision, engine, task, difficulty), screening-off status
 *   3. Compare   — verified task success, p90 latency, spend per verified success
 *   4. Promote   — 20+ matched cases across >= 2 batches with paired 95% CI
 *   5. Monitor   — recheck stale prices/revisions, revert on scope/failure/cost spikes
 */

export const AUTO_PROMOTION_POLICY_VERSION = 3 as const;
export const DEFAULT_PAIRED_MIN_MATCHED_CASES = 20 as const;
export const DEFAULT_PAIRED_MIN_BATCHES = 2 as const;
export const DEFAULT_PAIRED_MIN_RELIABILITY_PCT = 80 as const;
export const DEFAULT_PAIRED_MAX_CREDIBLE_QUALITY_LOSS_PCT = 2 as const;
export const DEFAULT_PAIRED_MIN_SPEED_OR_COST_GAIN_PCT = 15 as const;
export const DEFAULT_PAIRED_MAX_THIRD_METRIC_LOSS_PCT = 5 as const;

export type AutoQualificationDataClassV1 =
  "confidential" | "internal" | "public" | "restricted";

export interface AutoPromotionQualificationInputV1 {
  readonly available: boolean;
  readonly budgetRemainingUsd?: number;
  readonly contextWindowTokens: number;
  readonly dataClass: AutoQualificationDataClassV1;
  readonly estimatedCostUsd?: number;
  readonly isFreeTierClaimed?: boolean;
  readonly isLocal: boolean;
  readonly localOnly: boolean;
  readonly lockedRouteId?: string;
  readonly modelId: string;
  readonly permitsDataClass?: boolean;
  readonly policyAllowed: boolean;
  readonly pricingKnown: boolean;
  readonly providerId: string;
  readonly quotaAvailable: boolean;
  readonly requiredContextTokens?: number;
  readonly requiredImages?: boolean;
  readonly requiredTools?: boolean;
  readonly supportsImages: boolean;
  readonly supportsTools: boolean;
}

export interface AutoPromotionQualificationResultV1 {
  readonly cannotCountAsFree: boolean;
  readonly qualified: boolean;
  readonly reason: string;
  readonly stopCode?:
    | "budget_exceeded"
    | "capability_mismatch"
    | "local_only_Violation"
    | "locked_route_unavailable"
    | "policy_denied"
    | "quota_exhausted"
    | "route_unavailable"
    | "unknown_pricing_not_free";
}

export function qualifyAutoPromotionCandidate(
  input: AutoPromotionQualificationInputV1,
): AutoPromotionQualificationResultV1 {
  const routeKey = `${input.providerId}/${input.modelId}`;
  const isLockedTarget =
    Boolean(input.lockedRouteId) && input.lockedRouteId === routeKey;
  const cannotCountAsFree = !input.pricingKnown;

  if (!input.policyAllowed || input.permitsDataClass === false) {
    return {
      cannotCountAsFree,
      qualified: false,
      reason: isLockedTarget
        ? `Locked model ${routeKey} is blocked by policy or ${input.dataClass} data classification.`
        : `Route ${routeKey} is blocked by policy or ${input.dataClass} data classification.`,
      stopCode: isLockedTarget ? "locked_route_unavailable" : "policy_denied",
    };
  }
  if (input.localOnly && !input.isLocal) {
    return {
      cannotCountAsFree,
      qualified: false,
      reason: isLockedTarget
        ? `Locked model ${routeKey} is unavailable while local-only mode is enabled.`
        : `Route ${routeKey} is excluded while local-only mode is enabled.`,
      stopCode: isLockedTarget
        ? "locked_route_unavailable"
        : "local_only_Violation",
    };
  }
  if (!input.available) {
    return {
      cannotCountAsFree,
      qualified: false,
      reason: isLockedTarget
        ? `Locked model ${routeKey} is unavailable.`
        : `Route ${routeKey} is unavailable.`,
      stopCode: isLockedTarget
        ? "locked_route_unavailable"
        : "route_unavailable",
    };
  }
  if (!input.quotaAvailable) {
    return {
      cannotCountAsFree,
      qualified: false,
      reason: isLockedTarget
        ? `Locked model ${routeKey} has exhausted its available quota.`
        : `Route ${routeKey} has exhausted its available quota.`,
      stopCode: isLockedTarget ? "locked_route_unavailable" : "quota_exhausted",
    };
  }
  if (
    (input.requiredTools && !input.supportsTools) ||
    (input.requiredImages && !input.supportsImages) ||
    (input.requiredContextTokens !== undefined &&
      input.contextWindowTokens < input.requiredContextTokens)
  ) {
    return {
      cannotCountAsFree,
      qualified: false,
      reason: `Route ${routeKey} does not meet tool, image, or context requirements.`,
      stopCode: "capability_mismatch",
    };
  }
  if (input.isFreeTierClaimed && !input.pricingKnown) {
    return {
      cannotCountAsFree: true,
      qualified: false,
      reason: "Unknown charges never count as free.",
      stopCode: "unknown_pricing_not_free",
    };
  }
  if (
    input.budgetRemainingUsd !== undefined &&
    input.estimatedCostUsd !== undefined &&
    input.estimatedCostUsd > input.budgetRemainingUsd
  ) {
    return {
      cannotCountAsFree,
      qualified: false,
      reason: `Estimated cost exceeds remaining budget for ${routeKey}.`,
      stopCode: "budget_exceeded",
    };
  }

  return {
    cannotCountAsFree,
    qualified: true,
    reason: isLockedTarget
      ? `Honouring locked model ${routeKey}.`
      : `Qualified ${routeKey} for ${input.dataClass} work.`,
  };
}

export interface AutoLearningStatusInputV1 {
  readonly difficulty: "complex" | "moderate" | "simple";
  readonly engineId: string;
  readonly minEvidenceSamples?: number;
  readonly modelId: string;
  readonly modelRevision?: string;
  readonly providerId: string;
  readonly screeningEnabled: boolean;
  readonly taskKind: string;
  readonly verifiedSamples: number;
}

export interface AutoLearningStatusV1 {
  readonly difficulty: "complex" | "moderate" | "simple";
  readonly engineId: string;
  readonly modelId: string;
  readonly modelRevision?: string;
  readonly neverDuplicatePrivatePrompts: true;
  readonly ownerLabel: string;
  readonly priorWeight: number;
  readonly providerId: string;
  readonly state: "awaiting_evidence" | "evidence_ready";
  readonly taskKind: string;
  readonly verifiedSamples: number;
}

export function summarizeLearningStatus(
  input: AutoLearningStatusInputV1,
): AutoLearningStatusV1 {
  const required = Math.max(1, input.minEvidenceSamples ?? 16);
  const priorWeight =
    input.verifiedSamples >= required
      ? 0
      : Math.max(0, 1 - input.verifiedSamples / required);
  const ready = input.verifiedSamples >= required;
  return {
    difficulty: input.difficulty,
    engineId: input.engineId,
    modelId: input.modelId,
    ...(input.modelRevision ? { modelRevision: input.modelRevision } : {}),
    neverDuplicatePrivatePrompts: true,
    ownerLabel: ready
      ? `Evidence ready (${input.verifiedSamples} verified samples)`
      : input.screeningEnabled
        ? `Learning (${input.verifiedSamples}/${required} verified samples)`
        : "Awaiting evidence (screening off)",
    priorWeight: Number(priorWeight.toFixed(4)),
    providerId: input.providerId,
    state: ready ? "evidence_ready" : "awaiting_evidence",
    taskKind: input.taskKind,
    verifiedSamples: input.verifiedSamples,
  };
}

export interface RouteAttemptOutcomeV1 {
  readonly cacheCostUsd?: number;
  readonly durationMs: number;
  readonly failedSpendUsd?: number;
  readonly retries?: number;
  readonly totalSpendUsd: number;
  readonly verifiedPassed: boolean;
}

export interface VerifiedRouteMetricsV1 {
  readonly failedCount: number;
  readonly p90LatencyMs: number;
  readonly spendPerVerifiedSuccessUsd: number | null;
  readonly totalAttempts: number;
  readonly totalCases: number;
  readonly totalSpendUsd: number;
  readonly verifiedPasses: number;
  readonly verifiedPassRatePct: number;
}

function percentile90(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * 0.9) - 1),
  );
  return sorted[idx]!;
}

export function computeVerifiedRouteMetrics(
  attempts: readonly RouteAttemptOutcomeV1[],
): VerifiedRouteMetricsV1 {
  if (attempts.length === 0) {
    return {
      failedCount: 0,
      p90LatencyMs: 0,
      spendPerVerifiedSuccessUsd: null,
      totalAttempts: 0,
      totalCases: 0,
      totalSpendUsd: 0,
      verifiedPasses: 0,
      verifiedPassRatePct: 0,
    };
  }
  const passed = attempts.filter((a) => a.verifiedPassed);
  const totalSpendUsd = attempts.reduce(
    (sum, a) =>
      sum + a.totalSpendUsd + (a.cacheCostUsd ?? 0) + (a.failedSpendUsd ?? 0),
    0,
  );
  const totalAttempts = attempts.reduce(
    (sum, a) => sum + 1 + (a.retries ?? 0),
    0,
  );
  const latencySample =
    passed.length > 0
      ? passed.map((a) => a.durationMs)
      : attempts.map((a) => a.durationMs);

  return {
    failedCount: attempts.length - passed.length,
    p90LatencyMs: Math.round(percentile90(latencySample)),
    spendPerVerifiedSuccessUsd:
      passed.length > 0 ? totalSpendUsd / passed.length : null,
    totalAttempts,
    totalCases: attempts.length,
    totalSpendUsd: Number(totalSpendUsd.toFixed(6)),
    verifiedPasses: passed.length,
    verifiedPassRatePct: Number(
      ((passed.length / attempts.length) * 100).toFixed(2),
    ),
  };
}

export interface PairedBenchmarkCaseV1 {
  readonly batchId: string;
  readonly caseId: string;
  readonly challengerDurationMs: number;
  readonly challengerModelRevision?: string;
  readonly challengerPassed: boolean;
  readonly challengerSpendUsd: number;
  readonly incumbentDurationMs: number;
  readonly incumbentModelRevision?: string;
  readonly incumbentPassed: boolean;
  readonly incumbentSpendUsd: number;
}

export interface PairedPromotionOptionsV1 {
  readonly maxCredibleQualityLossPct?: number;
  readonly maxThirdMetricLossPct?: number;
  readonly minBatches?: number;
  readonly minMatchedCases?: number;
  readonly minReliabilityPct?: number;
  readonly minSpeedOrCostGainPct?: number;
  readonly taskLabel?: string;
}

export type PairedPromotionGateV1 =
  | "below_min_reliability"
  | "below_threshold"
  | "credible_quality_loss"
  | "insufficient_sample"
  | "invalid_metrics"
  | "missing_cost_evidence"
  | "quality_win"
  | "speed_or_cost_win"
  | "uncertain_quality";

export interface PairedAutoPromotionEvaluationV1 {
  readonly appliedGate: PairedPromotionGateV1;
  readonly batchCount: number;
  readonly challengerMetrics: VerifiedRouteMetricsV1;
  readonly costGainPct: number | null;
  readonly decision: "extend_trial" | "keep_incumbent" | "promote";
  readonly duplicateCaseCount: number;
  readonly incumbentMetrics: VerifiedRouteMetricsV1;
  readonly matchedCaseCount: number;
  readonly policyVersion: typeof AUTO_PROMOTION_POLICY_VERSION;
  readonly qualityCi95HighPct: number;
  readonly qualityCi95LowPct: number;
  readonly qualityDeltaPct: number;
  readonly rawObservationCount: number;
  readonly reason: string;
  readonly speedGainPct: number | null;
  readonly zeroDiscordance: boolean;
}

export function evaluatePairedAutoPromotionV1(
  cases: readonly PairedBenchmarkCaseV1[],
  options?: PairedPromotionOptionsV1,
): PairedAutoPromotionEvaluationV1 {
  const minMatchedCases =
    options?.minMatchedCases ?? DEFAULT_PAIRED_MIN_MATCHED_CASES;
  const minBatches = options?.minBatches ?? DEFAULT_PAIRED_MIN_BATCHES;
  const minReliabilityPct =
    options?.minReliabilityPct ?? DEFAULT_PAIRED_MIN_RELIABILITY_PCT;
  const maxCredibleLossPct =
    options?.maxCredibleQualityLossPct ??
    DEFAULT_PAIRED_MAX_CREDIBLE_QUALITY_LOSS_PCT;
  const minGainPct =
    options?.minSpeedOrCostGainPct ?? DEFAULT_PAIRED_MIN_SPEED_OR_COST_GAIN_PCT;
  const maxThirdLossPct =
    options?.maxThirdMetricLossPct ?? DEFAULT_PAIRED_MAX_THIRD_METRIC_LOSS_PCT;
  const taskLabel = options?.taskLabel ?? "coding";

  // Validate numeric metrics strictly before aggregating or dividing.
  const isValidMetric = (value: number): boolean =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;
  const hasInvalidMetric = cases.some(
    (entry) =>
      !isValidMetric(entry.incumbentDurationMs) ||
      !isValidMetric(entry.challengerDurationMs) ||
      !isValidMetric(entry.incumbentSpendUsd) ||
      !isValidMetric(entry.challengerSpendUsd),
  );
  if (hasInvalidMetric) {
    const emptyMetrics = computeVerifiedRouteMetrics([]);
    return {
      appliedGate: "invalid_metrics",
      batchCount: 0,
      challengerMetrics: emptyMetrics,
      costGainPct: null,
      decision: "extend_trial",
      duplicateCaseCount: 0,
      incumbentMetrics: emptyMetrics,
      matchedCaseCount: 0,
      policyVersion: AUTO_PROMOTION_POLICY_VERSION,
      qualityCi95HighPct: 0,
      qualityCi95LowPct: 0,
      qualityDeltaPct: 0,
      rawObservationCount: cases.length,
      reason: `Cannot evaluate promotion for ${taskLabel}: one or more duration or spend metrics are missing, negative, or non-finite.`,
      speedGainPct: null,
      zeroDiscordance: false,
    };
  }

  // Nest/collapse repeated observations of the same caseId into one
  // independent paired case so repeating 1 case 20x cannot inflate N to 20,
  // and only count the first valid batchId observed for each unique caseId.
  const groupedByCase = new Map<string, PairedBenchmarkCaseV1[]>();
  for (const entry of cases) {
    const cleanId = entry.caseId.trim();
    if (!cleanId) continue;
    const list = groupedByCase.get(cleanId);
    if (list) list.push(entry);
    else groupedByCase.set(cleanId, [entry]);
  }
  const uniqueCases = [...groupedByCase.values()].map((replicates) => {
    const count = replicates.length;
    const primaryBatchId =
      replicates.map((r) => r.batchId.trim()).find(Boolean) ?? "";
    const avgIncPass =
      replicates.filter((r) => r.incumbentPassed).length / count >= 0.5;
    const avgChalPass =
      replicates.filter((r) => r.challengerPassed).length / count >= 0.5;
    const incDiff =
      replicates.reduce(
        (sum, r) =>
          sum + (r.challengerPassed ? 100 : 0) - (r.incumbentPassed ? 100 : 0),
        0,
      ) / count;
    return {
      avgDiffPct: incDiff,
      challengerDurationMs:
        replicates.reduce((s, r) => s + r.challengerDurationMs, 0) / count,
      challengerPassed: avgChalPass,
      challengerSpendUsd:
        replicates.reduce((s, r) => s + r.challengerSpendUsd, 0) / count,
      incumbentDurationMs:
        replicates.reduce((s, r) => s + r.incumbentDurationMs, 0) / count,
      incumbentPassed: avgIncPass,
      incumbentSpendUsd:
        replicates.reduce((s, r) => s + r.incumbentSpendUsd, 0) / count,
      primaryBatchId,
    };
  });
  const duplicateCaseCount = Math.max(0, cases.length - uniqueCases.length);
  const rawObservationCount = cases.length;

  const incMetrics = computeVerifiedRouteMetrics(
    uniqueCases.map((c) => ({
      durationMs: c.incumbentDurationMs,
      totalSpendUsd: c.incumbentSpendUsd,
      verifiedPassed: c.incumbentPassed,
    })),
  );
  const chalMetrics = computeVerifiedRouteMetrics(
    uniqueCases.map((c) => ({
      durationMs: c.challengerDurationMs,
      totalSpendUsd: c.challengerSpendUsd,
      verifiedPassed: c.challengerPassed,
    })),
  );

  // Require distinct primary batches (one per unique caseId, never extra dates
  // injected by repeating an already-seen caseId).
  const batches = new Set(
    uniqueCases.map((c) => c.primaryBatchId).filter(Boolean),
  );
  const diffs = uniqueCases.map((c) => c.avgDiffPct);
  const zeroDiscordance = diffs.length > 0 && diffs.every((d) => d === 0);
  const n = diffs.length;
  const meanDiff = n > 0 ? diffs.reduce((sum, v) => sum + v, 0) / n : 0;
  let se = 0;
  if (n > 1) {
    const variance =
      diffs.reduce((sum, v) => sum + (v - meanDiff) ** 2, 0) / (n - 1);
    se = Math.sqrt(variance / n);
  }
  const margin = 1.96 * se;
  const ciLow = Number((meanDiff - margin).toFixed(2));
  const ciHigh = Number((meanDiff + margin).toFixed(2));
  const qualityDeltaPct = Number(meanDiff.toFixed(2));

  const speedGainPct =
    incMetrics.p90LatencyMs > 0
      ? Number(
          (
            ((incMetrics.p90LatencyMs - chalMetrics.p90LatencyMs) /
              incMetrics.p90LatencyMs) *
            100
          ).toFixed(1),
        )
      : null;

  const incSpend = incMetrics.spendPerVerifiedSuccessUsd;
  const chalSpend = chalMetrics.spendPerVerifiedSuccessUsd;
  const costGainPct =
    incSpend !== null && chalSpend !== null && incSpend > 0
      ? Number((((incSpend - chalSpend) / incSpend) * 100).toFixed(1))
      : incSpend === 0 && chalSpend === 0
        ? 0
        : null;

  if (n < minMatchedCases || batches.size < minBatches) {
    return {
      appliedGate: "insufficient_sample",
      batchCount: batches.size,
      challengerMetrics: chalMetrics,
      costGainPct,
      decision: "extend_trial",
      duplicateCaseCount,
      incumbentMetrics: incMetrics,
      matchedCaseCount: n,
      policyVersion: AUTO_PROMOTION_POLICY_VERSION,
      qualityCi95HighPct: ciHigh,
      qualityCi95LowPct: ciLow,
      qualityDeltaPct,
      rawObservationCount,
      reason: `Need at least ${minMatchedCases} unique matched cases across ${minBatches} batches (have ${n} unique across ${batches.size}${duplicateCaseCount > 0 ? `; ${duplicateCaseCount} duplicate case observations collapsed` : ""}).`,
      speedGainPct,
      zeroDiscordance,
    };
  }

  const speedLossPct =
    speedGainPct !== null && speedGainPct < 0 ? -speedGainPct : 0;
  const costLossPct =
    costGainPct !== null && costGainPct < 0 ? -costGainPct : 0;
  const meetsReliabilityFloor =
    chalMetrics.verifiedPasses > 0 &&
    chalMetrics.verifiedPassRatePct >= minReliabilityPct;
  const hasComparableCostEvidence =
    incSpend !== null &&
    chalSpend !== null &&
    (costGainPct !== null || (incSpend === 0 && chalSpend > 0));

  if (
    ciLow > 0 &&
    speedLossPct <= maxThirdLossPct &&
    costLossPct <= maxThirdLossPct
  ) {
    if (!meetsReliabilityFloor) {
      return {
        appliedGate: "below_min_reliability",
        batchCount: batches.size,
        challengerMetrics: chalMetrics,
        costGainPct,
        decision: "keep_incumbent",
        duplicateCaseCount,
        incumbentMetrics: incMetrics,
        matchedCaseCount: n,
        policyVersion: AUTO_PROMOTION_POLICY_VERSION,
        qualityCi95HighPct: ciHigh,
        qualityCi95LowPct: ciLow,
        qualityDeltaPct,
        rawObservationCount,
        reason: `Kept incumbent for ${taskLabel}: challenger reliability (${chalMetrics.verifiedPassRatePct}%, ${chalMetrics.verifiedPasses}/${chalMetrics.totalCases}) is below the ${minReliabilityPct}% minimum required for promotion.`,
        speedGainPct,
        zeroDiscordance,
      };
    }
    if (chalSpend === null) {
      return {
        appliedGate: "missing_cost_evidence",
        batchCount: batches.size,
        challengerMetrics: chalMetrics,
        costGainPct,
        decision: "extend_trial",
        duplicateCaseCount,
        incumbentMetrics: incMetrics,
        matchedCaseCount: n,
        policyVersion: AUTO_PROMOTION_POLICY_VERSION,
        qualityCi95HighPct: ciHigh,
        qualityCi95LowPct: ciLow,
        qualityDeltaPct,
        rawObservationCount,
        reason: `Extending trial for ${taskLabel}: challenger cost per verified success is unavailable.`,
        speedGainPct,
        zeroDiscordance,
      };
    }
    return {
      appliedGate: "quality_win",
      batchCount: batches.size,
      challengerMetrics: chalMetrics,
      costGainPct,
      decision: "promote",
      duplicateCaseCount,
      incumbentMetrics: incMetrics,
      matchedCaseCount: n,
      policyVersion: AUTO_PROMOTION_POLICY_VERSION,
      qualityCi95HighPct: ciHigh,
      qualityCi95LowPct: ciLow,
      qualityDeltaPct,
      rawObservationCount,
      reason: `Selected for ${taskLabel}. Clearly higher verified quality (+${qualityDeltaPct}%, 95% CI [+${ciLow}%, +${ciHigh}%]) without material time or cost loss.`,
      speedGainPct,
      zeroDiscordance,
    };
  }

  if (ciLow >= -maxCredibleLossPct) {
    if (!meetsReliabilityFloor) {
      return {
        appliedGate: "below_min_reliability",
        batchCount: batches.size,
        challengerMetrics: chalMetrics,
        costGainPct,
        decision: "keep_incumbent",
        duplicateCaseCount,
        incumbentMetrics: incMetrics,
        matchedCaseCount: n,
        policyVersion: AUTO_PROMOTION_POLICY_VERSION,
        qualityCi95HighPct: ciHigh,
        qualityCi95LowPct: ciLow,
        qualityDeltaPct,
        rawObservationCount,
        reason: `Kept incumbent for ${taskLabel}: challenger reliability (${chalMetrics.verifiedPassRatePct}%, ${chalMetrics.verifiedPasses}/${chalMetrics.totalCases}) is below the ${minReliabilityPct}% minimum required for promotion.`,
        speedGainPct,
        zeroDiscordance,
      };
    }
    if (!hasComparableCostEvidence || speedGainPct === null) {
      return {
        appliedGate: "missing_cost_evidence",
        batchCount: batches.size,
        challengerMetrics: chalMetrics,
        costGainPct,
        decision: "extend_trial",
        duplicateCaseCount,
        incumbentMetrics: incMetrics,
        matchedCaseCount: n,
        policyVersion: AUTO_PROMOTION_POLICY_VERSION,
        qualityCi95HighPct: ciHigh,
        qualityCi95LowPct: ciLow,
        qualityDeltaPct,
        rawObservationCount,
        reason: `Extending trial for ${taskLabel}: comparable per-success cost and latency evidence is required for efficiency promotion.`,
        speedGainPct,
        zeroDiscordance,
      };
    }
    const challengerAddedCostFromZero = incSpend === 0 && chalSpend > 0;
    const qualifiesBySpeed =
      !challengerAddedCostFromZero &&
      speedGainPct >= minGainPct &&
      costLossPct <= maxThirdLossPct;
    const qualifiesByCost =
      !challengerAddedCostFromZero &&
      (costGainPct ?? 0) >= minGainPct &&
      speedLossPct <= maxThirdLossPct;

    if (qualifiesBySpeed || qualifiesByCost) {
      const speedText =
        speedGainPct !== null && speedGainPct > 0
          ? `${Math.round(speedGainPct)}% faster`
          : `${Math.round(speedLossPct)}% slower`;
      const costText =
        costGainPct !== null && costGainPct > 0
          ? `${Math.round(costGainPct)}% cheaper`
          : `${Math.round(costLossPct)}% costlier`;
      return {
        appliedGate: "speed_or_cost_win",
        batchCount: batches.size,
        challengerMetrics: chalMetrics,
        costGainPct,
        decision: "promote",
        duplicateCaseCount,
        incumbentMetrics: incMetrics,
        matchedCaseCount: n,
        policyVersion: AUTO_PROMOTION_POLICY_VERSION,
        qualityCi95HighPct: ciHigh,
        qualityCi95LowPct: ciLow,
        qualityDeltaPct,
        rawObservationCount,
        reason: `Selected for ${taskLabel}. Same quality threshold, ${speedText} and ${costText}.`,
        speedGainPct,
        zeroDiscordance,
      };
    }
    return {
      appliedGate: "below_threshold",
      batchCount: batches.size,
      challengerMetrics: chalMetrics,
      costGainPct,
      decision: "keep_incumbent",
      duplicateCaseCount,
      incumbentMetrics: incMetrics,
      matchedCaseCount: n,
      policyVersion: AUTO_PROMOTION_POLICY_VERSION,
      qualityCi95HighPct: ciHigh,
      qualityCi95LowPct: ciLow,
      qualityDeltaPct,
      rawObservationCount,
      reason: `Kept incumbent for ${taskLabel}: challenger did not reach the ${minGainPct}% speed or cost improvement threshold.`,
      speedGainPct,
      zeroDiscordance,
    };
  }

  if (ciHigh >= -maxCredibleLossPct) {
    return {
      appliedGate: "uncertain_quality",
      batchCount: batches.size,
      challengerMetrics: chalMetrics,
      costGainPct,
      decision: "extend_trial",
      duplicateCaseCount,
      incumbentMetrics: incMetrics,
      matchedCaseCount: n,
      policyVersion: AUTO_PROMOTION_POLICY_VERSION,
      qualityCi95HighPct: ciHigh,
      qualityCi95LowPct: ciLow,
      qualityDeltaPct,
      rawObservationCount,
      reason: `Extending trial for ${taskLabel}: quality CI [${ciLow}%, ${ciHigh}%] remains uncertain around -${maxCredibleLossPct}%.`,
      speedGainPct,
      zeroDiscordance,
    };
  }

  return {
    appliedGate: "credible_quality_loss",
    batchCount: batches.size,
    challengerMetrics: chalMetrics,
    costGainPct,
    decision: "keep_incumbent",
    duplicateCaseCount,
    incumbentMetrics: incMetrics,
    matchedCaseCount: n,
    policyVersion: AUTO_PROMOTION_POLICY_VERSION,
    qualityCi95HighPct: ciHigh,
    qualityCi95LowPct: ciLow,
    qualityDeltaPct,
    rawObservationCount,
    reason: `Kept incumbent for ${taskLabel}: challenger showed a credible quality loss (${qualityDeltaPct}%).`,
    speedGainPct,
    zeroDiscordance,
  };
}

export interface PostPromotionMonitorInputV1 {
  readonly baselineReliabilityPct: number;
  readonly baselineSpendPerSuccessUsd: number;
  readonly maxCostSpikeFactor?: number;
  readonly minPostSamples?: number;
  readonly modelRevisionChanged?: boolean;
  readonly postRuns: readonly (RouteAttemptOutcomeV1 & {
    readonly scopeViolation?: boolean;
  })[];
  readonly pricingStale?: boolean;
  readonly rollbackReliabilityDropPct?: number;
}

export interface PostPromotionMonitorDecisionV1 {
  readonly action: "keep" | "recheck" | "revert";
  readonly reasonHistory: readonly {
    readonly code: string;
    readonly message: string;
  }[];
}

export function evaluatePostPromotionMonitorV1(
  input: PostPromotionMonitorInputV1,
): PostPromotionMonitorDecisionV1 {
  const minSamples = input.minPostSamples ?? 2;
  const maxDropPct = input.rollbackReliabilityDropPct ?? 15;
  const maxCostSpike = input.maxCostSpikeFactor ?? 2;
  const reasons: { readonly code: string; readonly message: string }[] = [];

  if (input.postRuns.some((run) => run.scopeViolation)) {
    reasons.push({
      code: "scope_violation",
      message: "Reverted promoted route after an out-of-scope modification.",
    });
  }

  if (input.postRuns.length >= minSamples) {
    const metrics = computeVerifiedRouteMetrics(input.postRuns);
    if (
      metrics.verifiedPassRatePct <
      input.baselineReliabilityPct - maxDropPct
    ) {
      reasons.push({
        code: "sustained_failure",
        message: `Reverted promoted route: verified pass rate fell to ${metrics.verifiedPassRatePct}% (baseline ${input.baselineReliabilityPct}%).`,
      });
    }
    if (
      metrics.spendPerVerifiedSuccessUsd !== null &&
      input.baselineSpendPerSuccessUsd > 0 &&
      metrics.spendPerVerifiedSuccessUsd >=
        input.baselineSpendPerSuccessUsd * maxCostSpike
    ) {
      reasons.push({
        code: "cost_spike",
        message: `Reverted promoted route: spend per success spiked to $${metrics.spendPerVerifiedSuccessUsd.toFixed(4)} (>= ${maxCostSpike}x baseline).`,
      });
    }
  }

  if (reasons.length > 0) {
    return { action: "revert", reasonHistory: reasons };
  }

  const recheckReasons: { readonly code: string; readonly message: string }[] =
    [];
  if (input.pricingStale) {
    recheckReasons.push({
      code: "stale_price",
      message: "Pricing metadata is stale; refresh catalogue rates.",
    });
  }
  if (input.modelRevisionChanged) {
    recheckReasons.push({
      code: "model_revision_changed",
      message: "Provider reported a new model revision; schedule verification.",
    });
  }
  if (recheckReasons.length > 0) {
    return { action: "recheck", reasonHistory: recheckReasons };
  }

  return {
    action: "keep",
    reasonHistory: [
      {
        code: "healthy",
        message:
          "Promoted route remains within quality, scope, and cost bounds.",
      },
    ],
  };
}
