/*
 * Lightweight Personal Model Scorecard (Phase 7.3).
 *
 * Passively aggregates per-(providerId, modelId, taskKind) reliability,
 * latency, cost, cache efficiency, and user-friction signals (retries,
 * regenerations, undos) into a bounded store (max 120 buckets, LRU eviction)
 * persisted in encrypted local state under `founder.settings_v1` /
 * `"model-scorecard"`. Never stores prompts, completions, or credentials.
 */

import {
  DEFAULT_PAIRED_MIN_RELIABILITY_PCT,
  evaluatePairedAutoPromotionV1,
  evaluatePostPromotionMonitorV1,
  qualifyAutoPromotionCandidate,
  type AutoPromotionQualificationInputV1,
  type AutoPromotionQualificationResultV1,
  type PairedAutoPromotionEvaluationV1,
  type PairedBenchmarkCaseV1,
  type PairedPromotionOptionsV1,
  type PostPromotionMonitorDecisionV1,
  type PostPromotionMonitorInputV1,
  type RouteAttemptOutcomeV1,
} from "./auto-promotion-policy.js";

export const MODEL_SCORECARD_VERSION = 1 as const;
export const MAX_MODEL_SCORECARD_BUCKETS = 120 as const;
export const MAX_PAIRED_TRIAL_SLOTS = 40 as const;
export const MAX_PAIRED_TRIAL_CASES_PER_SLOT = 80 as const;
export const MAX_ROUTING_DECISION_LOG_ENTRIES = 200 as const;
export const DEFAULT_SCORECARD_ENGINE_ID = "native" as const;
/** Rate-limit & transient failures decay to 0 weight after 48 hours so healthy routes recover. */
export const DEFAULT_RATE_LIMIT_DECAY_WINDOW_MS = 48 * 60 * 60 * 1_000;
/** Stale historical failures with newer clean successes decay after 72 hours. */
export const DEFAULT_STALE_FAILURE_DECAY_WINDOW_MS = 72 * 60 * 60 * 1_000;
/** Scorecard evidence expires after 30 days so stale runs never lock routing permanently. */
export const DEFAULT_EVIDENCE_EXPIRY_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;
export const MAX_PROMOTION_HISTORY_EVENTS = 50 as const;
export const DEFAULT_CHAMPION_MIN_VERIFIED_SAMPLES = 6 as const;
export const DEFAULT_CHAMPION_MIN_RELIABILITY_PCT = 75 as const;
export const DEFAULT_PROMOTION_RELIABILITY_HYSTERESIS_PCT = 5 as const;
export const DEFAULT_PROMOTION_COST_HYSTERESIS_RATIO = 0.2 as const;
export const DEFAULT_PROMOTION_MAX_RELIABILITY_DROP_FOR_COST_PCT = 2 as const;
export const DEFAULT_ROLLBACK_MIN_VERIFIED_RELIABILITY_PCT = 70 as const;
export const DEFAULT_ROLLBACK_RELIABILITY_DROP_PCT = 15 as const;
export const DEFAULT_ROLLBACK_COST_SPIKE_FACTOR = 2 as const;
export const DEFAULT_ROLLBACK_MIN_POST_SAMPLES = 2 as const;
/**
 * Pseudo-observations pulled towards `SCORECARD_PRIOR_RELIABILITY_PCT` before
 * a model's task-specific success rate is trusted for routing. Two lucky
 * successes must never make a model look universally superior.
 */
export const SCORECARD_CONFIDENCE_PRIOR_SAMPLES = 4 as const;
export const SCORECARD_PRIOR_RELIABILITY_PCT = 70 as const;

export type ModelScorecardOutcomeV1 =
  "failure" | "regeneration" | "retry" | "success" | "undo";

export type ModelScorecardFailureKindV1 =
  "billing_or_auth" | "hard" | "provider_outage" | "rate_limit" | "transient";

export type ModelScorecardVerifiedOutcomeV1 =
  "failed" | "passed" | "unverified";

export type ModelScorecardVerificationSourceV1 =
  | "autonomous_screening"
  | "coding_verifier"
  | "orchestrator"
  | "transport_only"
  | "user_signal";

export type ModelScorecardVerifiedTaskSourceV1 =
  "coding_verifier" | "orchestrator";

export type ModelScorecardRatingV1 =
  "Fast" | "Great value" | "Mixed" | "Needs attention" | "Reliable";

export type ModelScorecardTaskComplexityV1 = "complex" | "moderate" | "simple";

export interface ModelScorecardEventInputV1 {
  readonly actualModelId?: string;
  readonly at?: string;
  readonly cacheReadTokens?: number;
  readonly cancellations?: number;
  readonly completionTokens?: number;
  readonly contextTokensUsed?: number;
  readonly costUsd?: number;
  readonly engineId?: string;
  readonly evidenceRegime?: string;
  readonly failureKind?: ModelScorecardFailureKindV1;
  readonly humanInterventions?: number;
  readonly latencyMs?: number;
  readonly modelId: string;
  readonly modelLabel?: string;
  readonly modelLoadLatencyMs?: number;
  readonly modelRevision?: string;
  readonly outcome: ModelScorecardOutcomeV1;
  readonly promptTokens?: number;
  readonly providerId: string;
  readonly recoveries?: number;
  readonly repairAttempts?: number;
  readonly scopeViolations?: number;
  readonly taskComplexity?: ModelScorecardTaskComplexityV1;
  readonly taskKind: string;
  readonly toolCalls?: number;
  readonly toolFailures?: number;
  readonly verificationSource?: ModelScorecardVerificationSourceV1;
  readonly verifiedOutcome?: ModelScorecardVerifiedOutcomeV1;
}

export interface ModelScorecardCodingVerificationEvidenceV1 {
  readonly ambiguousChecksAtCurrentRevision?: readonly unknown[];
  readonly hasPostEditVerification: boolean;
  readonly hasSuccessfulEdit: boolean;
  readonly hasUnresolvedFailure: boolean;
  readonly missingRequiredChecks: readonly string[];
}

export interface ModelScorecardVerifiedTaskOutcomeInputV1 {
  /** Main-process digest only. Never supply a prompt, path or execution ID. */
  readonly matchedCaseId?: string;
  readonly at?: string;
  readonly cacheReadTokens?: number;
  readonly cancellations?: number;
  readonly completionTokens?: number;
  readonly contextTokensUsed?: number;
  readonly costUsd?: number;
  readonly engineId?: string;
  readonly evidenceRegime?: string;
  readonly humanInterventions?: number;
  readonly latencyMs?: number;
  readonly modelId: string;
  readonly modelRevision?: string;
  readonly modelLabel?: string;
  readonly modelLoadLatencyMs?: number;
  readonly passed: boolean;
  readonly promptTokens?: number;
  readonly providerId: string;
  readonly recoveries?: number;
  readonly repairAttempts?: number;
  readonly scopeViolations?: number;
  readonly taskComplexity?: ModelScorecardTaskComplexityV1;
  readonly taskKind: string;
  readonly toolCalls?: number;
  readonly toolFailures?: number;
  readonly verificationEvaluation?: ModelScorecardCodingVerificationEvidenceV1;
  readonly verificationSource?: ModelScorecardVerifiedTaskSourceV1;
  readonly verificationStatus?: string;
}

export interface ModelScorecardCodingVerificationOutcomeInputV1 {
  readonly at?: string;
  readonly cacheReadTokens?: number;
  readonly cancellations?: number;
  readonly completionTokens?: number;
  readonly contextTokensUsed?: number;
  readonly costUsd?: number;
  readonly engineId?: string;
  readonly humanInterventions?: number;
  readonly latencyMs?: number;
  readonly modelId: string;
  readonly modelLabel?: string;
  readonly modelLoadLatencyMs?: number;
  readonly promptTokens?: number;
  readonly providerId: string;
  readonly recoveries?: number;
  readonly repairAttempts?: number;
  readonly scopeViolations?: number;
  readonly taskComplexity?: ModelScorecardTaskComplexityV1;
  readonly taskKind: string;
  readonly toolCalls?: number;
  readonly toolFailures?: number;
  readonly verificationEvaluation?: ModelScorecardCodingVerificationEvidenceV1;
  readonly verificationStatus?: string;
}

export interface ModelScorecardScreeningOutcomeInputV1 {
  readonly actualModelId?: string;
  readonly at?: string;
  readonly completionTokens?: number;
  readonly costUsd?: number;
  readonly engineId?: string;
  readonly latencyMs?: number;
  readonly modelId: string;
  readonly modelLabel?: string;
  readonly modelRevision?: string;
  readonly passed: boolean;
  readonly promptTokens?: number;
  readonly providerId: string;
  readonly taskComplexity?: ModelScorecardTaskComplexityV1;
  readonly taskKind: string;
  readonly toolCalls?: number;
  readonly toolFailures?: number;
}

export interface ModelScorecardBucketV1 {
  readonly actualModelId?: string;
  readonly cacheReadTokens: number;
  readonly cancellations?: number;
  readonly contextSamples?: number;
  readonly contextTokensUsed?: number;
  readonly engineId?: string;
  readonly evidenceRegime?: string;
  readonly failures: number;
  readonly humanInterventions?: number;
  readonly lastFailureAt?: string;
  readonly lastRateLimitFailureAt?: string;
  readonly lastScreenedAt?: string;
  readonly lastSuccessAt?: string;
  readonly lastUsedAt: string;
  readonly latencySamples: number;
  readonly modelId: string;
  readonly modelLabel?: string;
  readonly modelLoadSamples?: number;
  readonly modelRevision?: string;
  readonly pricedRequests?: number;
  readonly providerId: string;
  readonly rateLimitFailures?: number;
  readonly recoveries?: number;
  readonly regenerations: number;
  readonly repairAttempts?: number;
  readonly requests: number;
  readonly retries: number;
  readonly scopeViolations?: number;
  readonly screeningFailures?: number;
  readonly screeningPasses?: number;
  readonly successes: number;
  readonly taskComplexity?: ModelScorecardTaskComplexityV1;
  readonly taskKind: string;
  readonly toolCalls?: number;
  readonly toolFailures?: number;
  readonly totalCostUsd: number;
  readonly totalLatencyMs: number;
  readonly totalModelLoadLatencyMs?: number;
  readonly totalTokens: number;
  readonly transientFailureTimestamps?: readonly string[];
  readonly undos: number;
  readonly unpricedRequests?: number;
  readonly unpricedVerifiedPasses?: number;
  readonly unverifiedCompletions: number;
  readonly verifiedFailures: number;
  readonly verifiedPasses: number;
}

export interface SummarizeModelScorecardOptionsV1 {
  readonly activeEvidenceRegime?: string;
  readonly evidenceExpiryWindowMs?: number;
  readonly includeLegacyRegimes?: boolean;
  readonly now?: Date | string;
  readonly rateLimitDecayWindowMs?: number;
  readonly staleFailureDecayWindowMs?: number;
}

export interface ScorecardChampionPriorV1 {
  readonly baselineCostPerVerifiedCompletionUsd?: number;
  readonly baselineReliabilityPct: number;
  readonly evidenceRegime?: string;
  readonly modelId: string;
  readonly modelRevision?: string;
  readonly promotedAt: string;
  readonly providerId: string;
}

export interface ScorecardChampionRollbackInfoV1 {
  readonly at: string;
  readonly modelId: string;
  readonly providerId: string;
  readonly reason: string;
}

export interface ScorecardChampionRecordV1 {
  readonly baselineCostPerVerifiedCompletionUsd?: number;
  readonly baselineReliabilityPct: number;
  readonly baselineScopeViolations: number;
  readonly baselineTotalCostUsd: number;
  readonly baselineVerifiedFailures: number;
  readonly baselineVerifiedPasses: number;
  readonly engineId: string;
  readonly evidenceRegime?: string;
  readonly modelId: string;
  readonly modelRevision?: string;
  readonly priorChampion?: ScorecardChampionPriorV1;
  readonly promotedAt: string;
  readonly providerId: string;
  readonly rolledBackFrom?: ScorecardChampionRollbackInfoV1;
  readonly taskKind: string;
}

export interface ScorecardPromotionEventV1 {
  readonly at: string;
  readonly engineId: string;
  readonly fromModelId?: string;
  readonly fromProviderId?: string;
  readonly kind: "initial_champion" | "promoted" | "rolled_back";
  readonly reason: string;
  readonly taskKind: string;
  readonly toModelId: string;
  readonly toProviderId: string;
}

export interface EvaluateChampionChallengerOptionsV1 {
  readonly activeEvidenceRegime?: string;
  readonly costHysteresisRatio?: number;
  readonly evidenceExpiryWindowMs?: number;
  readonly maxReliabilityDropForCostPct?: number;
  readonly minChampionReliabilityPct?: number;
  readonly minVerifiedSamples?: number;
  readonly now?: Date | string;
  readonly reliabilityHysteresisMarginPct?: number;
  readonly rollbackCostSpikeFactor?: number;
  readonly rollbackMinPostSamples?: number;
  readonly rollbackMinVerifiedReliabilityPct?: number;
  readonly rollbackReliabilityDropPct?: number;
}

export interface ScorecardPairedTrialBucketV1 {
  readonly cases: readonly PairedBenchmarkCaseV1[];
  readonly challengerModelId: string;
  readonly challengerModelRevision?: string;
  readonly challengerProviderId: string;
  readonly engineId: string;
  readonly evidenceRegime?: string;
  readonly incumbentModelId: string;
  readonly incumbentModelRevision?: string;
  readonly incumbentProviderId: string;
  readonly lastDecision?: "extend_trial" | "keep_incumbent" | "promote";
  readonly lastReason?: string;
  readonly taskKind: string;
  readonly updatedAt: string;
}

export type AutoRoutingDecisionKindV1 =
  | "extend_trial"
  | "keep_champion"
  | "keep_incumbent"
  | "promoted"
  | "qualified"
  | "recheck"
  | "rejected"
  | "rolled_back"
  | "routed";

export interface AutoRoutingDecisionLogEntryV1 {
  readonly at: string;
  readonly decision: AutoRoutingDecisionKindV1;
  readonly engineId: string;
  readonly evidenceRegime?: string;
  readonly modelId: string;
  readonly modelRevision?: string;
  readonly providerId: string;
  readonly reason: string;
  readonly role?: string;
  readonly taskKind: string;
}

interface VerifiedCodingObservationV1 {
  readonly modelRevision?: string;
  readonly at: string;
  readonly caseId: string;
  readonly evidenceRegime?: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly passed: boolean;
  readonly latencyMs: number;
  readonly costUsd: number;
}

function parseVerifiedObservations(
  value: unknown,
): VerifiedCodingObservationV1[] {
  if (!Array.isArray(value)) return [];
  return value.slice(-240).flatMap((row: unknown) => {
    if (!row || typeof row !== "object") return [];
    const r = row as Record<string, unknown>;
    const at = parseIsoTimestamp(r["at"]);
    const providerId = sanitiseOptionalText(
      r["providerId"],
      MAX_PROVIDER_ID_LEN,
    );
    const modelId = sanitiseOptionalText(r["modelId"], MAX_MODEL_ID_LEN);
    const evidenceRegime = sanitiseOptionalText(r["evidenceRegime"], 128);
    const modelRevision = sanitiseOptionalText(r["modelRevision"], 128);
    const { caseId, passed, latencyMs, costUsd } = r;
    if (
      !at ||
      !providerId ||
      !modelId ||
      typeof caseId !== "string" ||
      !/^[0-9a-f]{64}$/u.test(caseId) ||
      typeof passed !== "boolean" ||
      typeof latencyMs !== "number" ||
      !Number.isFinite(latencyMs) ||
      latencyMs <= 0 ||
      typeof costUsd !== "number" ||
      !Number.isFinite(costUsd) ||
      costUsd < 0
    )
      return [];
    return [
      {
        at,
        providerId,
        modelId,
        ...(modelRevision ? { modelRevision } : {}),
        caseId,
        ...(evidenceRegime !== undefined ? { evidenceRegime } : {}),
        passed,
        latencyMs,
        costUsd,
      },
    ];
  });
}

export interface ModelScorecardV1 {
  readonly verifiedCodingObservations?: readonly VerifiedCodingObservationV1[];
  readonly buckets: readonly ModelScorecardBucketV1[];
  readonly champions?: Readonly<Record<string, ScorecardChampionRecordV1>>;
  readonly decisionLog?: readonly AutoRoutingDecisionLogEntryV1[];
  readonly pairedTrials?: readonly ScorecardPairedTrialBucketV1[];
  readonly promotionHistory?: readonly ScorecardPromotionEventV1[];
  readonly updatedAt?: string;
  readonly version: typeof MODEL_SCORECARD_VERSION;
}

export interface ModelScorecardSummaryRowV1 {
  readonly avgCostUsd: number;
  readonly avgLatencyMs: number;
  readonly avgModelLoadLatencyMs: number;
  readonly cacheSavingsRatio: number;
  readonly cancellations: number;
  readonly contextSamples: number;
  readonly contextTokensUsed: number;
  readonly engineId: string;
  readonly humanInterventions: number;
  readonly lastUsedAt: string;
  readonly modelId: string;
  readonly modelLabel: string;
  readonly modelLoadSamples: number;
  readonly providerId: string;
  readonly rating: ModelScorecardRatingV1;
  readonly recoveries: number;
  readonly regenerations: number;
  readonly reliabilityPct: number;
  readonly repairAttempts: number;
  readonly requests: number;
  readonly retries: number;
  readonly scopeViolations: number;
  readonly taskComplexity?: ModelScorecardTaskComplexityV1;
  readonly toolCalls: number;
  readonly toolFailures: number;
  readonly toolReliabilityPct?: number;
  readonly topTaskKinds: readonly string[];
  readonly totalCostUsd: number;
  readonly totalModelLoadLatencyMs: number;
  readonly undos: number;
  readonly unpricedRequests?: number;
  readonly unverifiedCompletions: number;
  readonly verifiedFailures: number;
  readonly verifiedPasses: number;
  readonly verifiedReliabilityPct?: number;
}

/**
 * Per-(provider, model, engine, task kind) evidence used by Auto routing. Unlike
 * `ModelScorecardSummaryRowV1` this never blends task kinds or execution engines,
 * so a model that is excellent at coding on one engine is ranked accordingly.
 */
export interface ModelScorecardTaskKindSummaryRowV1 {
  readonly avgCostUsd: number;
  readonly avgLatencyMs: number;
  readonly avgModelLoadLatencyMs: number;
  readonly cancellations: number;
  /** 0..1 — how much the observation count supports the reliability figure. */
  readonly confidence: number;
  /** Reliability smoothed towards the neutral prior by confidence. */
  readonly confidenceAdjustedReliabilityPct: number;
  readonly contextSamples: number;
  readonly contextTokensUsed: number;
  readonly costPerVerifiedCompletionUsd?: number;
  readonly engineId: string;
  readonly evidenceRegime?: string;
  readonly humanInterventions: number;
  readonly isOutdatedRegime?: boolean;
  readonly lastUsedAt: string;
  readonly modelId: string;
  readonly modelLabel: string;
  readonly modelLoadSamples: number;
  readonly modelRevision?: string;
  readonly providerId: string;
  readonly recoveries: number;
  /** Observed success rate for this task kind, before confidence smoothing. */
  readonly reliabilityPct: number;
  readonly repairAttempts: number;
  readonly sampleCount: number;
  readonly scopeViolations: number;
  readonly taskComplexity?: ModelScorecardTaskComplexityV1;
  readonly taskKind: string;
  readonly toolCalls: number;
  readonly toolFailures: number;
  readonly toolReliabilityPct?: number;
  readonly totalModelLoadLatencyMs: number;
  readonly unpricedRequests?: number;
  readonly unpricedVerifiedPasses?: number;
  readonly verifiedFailures: number;
  readonly verifiedPasses: number;
}

export interface ModelScorecardPersistenceV1 {
  load(): Record<string, unknown> | undefined;
  save(value: Record<string, unknown>): void;
}

export interface ModelScorecardFounderStateLikeV1 {
  loadModelScorecard(): Record<string, unknown> | undefined;
  saveModelScorecard(value: Record<string, unknown>): void;
}

const VALID_OUTCOMES = new Set<string>([
  "failure",
  "regeneration",
  "retry",
  "success",
  "undo",
]);

const VALID_VERIFIED_OUTCOMES = new Set<string>([
  "failed",
  "passed",
  "unverified",
]);

const VALID_VERIFICATION_SOURCES = new Set<string>([
  "autonomous_screening",
  "coding_verifier",
  "orchestrator",
  "transport_only",
  "user_signal",
]);

const VERIFIED_TASK_KINDS = new Set<string>([
  "cloud_escalation",
  "code",
  "coding",
  "local_repair",
  "local_worker",
  "orchestrate",
  "orchestrator",
  "verifier",
]);

export function isVerifiedScorecardTaskKind(taskKind: string): boolean {
  const normalized = taskKind.trim().toLowerCase();
  return (
    VERIFIED_TASK_KINDS.has(normalized) ||
    normalized.startsWith("coding") ||
    normalized.startsWith("orchestrat")
  );
}

const MAX_PROVIDER_ID_LEN = 64;
const MAX_MODEL_ID_LEN = 200;
const MAX_MODEL_LABEL_LEN = 160;
const MAX_TASK_KIND_LEN = 64;
const MAX_ENGINE_ID_LEN = 64;
const MAX_TOP_TASK_KINDS = 3;
const MAX_TRANSIENT_FAILURE_TIMESTAMPS = 32;

const VALID_FAILURE_KINDS = new Set<string>([
  "billing_or_auth",
  "hard",
  "provider_outage",
  "rate_limit",
  "transient",
]);

const VALID_TASK_COMPLEXITIES = new Set<string>([
  "complex",
  "moderate",
  "simple",
]);

export function normalizeScorecardEngineId(value: unknown): string {
  const cleaned = sanitiseOptionalText(value, MAX_ENGINE_ID_LEN);
  if (!cleaned) return DEFAULT_SCORECARD_ENGINE_ID;
  const lowered = cleaned.toLowerCase();
  return /^[a-z0-9][a-z0-9._:-]{0,63}$/u.test(lowered)
    ? lowered
    : DEFAULT_SCORECARD_ENGINE_ID;
}

function parseTaskComplexity(
  value: unknown,
): ModelScorecardTaskComplexityV1 | undefined {
  if (typeof value !== "string") return undefined;
  const lowered = value.trim().toLowerCase();
  return VALID_TASK_COMPLEXITIES.has(lowered)
    ? (lowered as ModelScorecardTaskComplexityV1)
    : undefined;
}

export function createEmptyModelScorecard(): ModelScorecardV1 {
  return {
    buckets: [],
    version: MODEL_SCORECARD_VERSION,
  };
}

/**
 * Defensively parses a persisted `model-scorecard` payload, dropping malformed
 * buckets, clamping invalid counters, deduplicating keys, and enforcing the
 * 120-bucket LRU cap.
 */
export function parseModelScorecard(value: unknown): ModelScorecardV1 {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return createEmptyModelScorecard();
  }
  const record = value as Record<string, unknown>;
  if (
    record["version"] !== undefined &&
    record["version"] !== MODEL_SCORECARD_VERSION
  ) {
    return createEmptyModelScorecard();
  }
  const rawBuckets = Array.isArray(record["buckets"]) ? record["buckets"] : [];
  const merged = new Map<string, ModelScorecardBucketV1>();
  for (const candidate of rawBuckets) {
    const parsed = parseBucket(candidate);
    if (!parsed) continue;
    const key = bucketKey(
      parsed.providerId,
      parsed.modelId,
      parsed.taskKind,
      parsed.engineId,
      parsed.evidenceRegime,
      parsed.modelRevision,
    );
    const existing = merged.get(key);
    merged.set(key, existing ? mergeBuckets(existing, parsed) : parsed);
  }
  const buckets = capBuckets([...merged.values()]);
  const updatedAt = parseIsoTimestamp(record["updatedAt"]);
  const champions = parseChampionsMap(record["champions"]);
  const promotionHistory = parsePromotionHistory(record["promotionHistory"]);
  const pairedTrials = parsePairedTrials(record["pairedTrials"]);
  const observations = parseVerifiedObservations(
    record["verifiedCodingObservations"],
  );
  const decisionLog = parseDecisionLog(record["decisionLog"]);
  return {
    buckets,
    ...(champions ? { champions } : {}),
    ...(decisionLog ? { decisionLog } : {}),
    ...(pairedTrials ? { pairedTrials } : {}),
    ...(observations.length
      ? { verifiedCodingObservations: observations }
      : {}),
    ...(promotionHistory ? { promotionHistory } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    version: MODEL_SCORECARD_VERSION,
  };
}

/**
 * Purely records one model outcome signal into a scorecard state, enforcing
 * the 120-bucket LRU cap by evicting the oldest `lastUsedAt` buckets first.
 */
export function recordScorecardEvent(
  state: ModelScorecardV1,
  input: ModelScorecardEventInputV1,
): ModelScorecardV1 {
  const providerId = normaliseRequiredText(
    input.providerId,
    "providerId",
    MAX_PROVIDER_ID_LEN,
  );
  const modelId = normaliseRequiredText(
    input.modelId,
    "modelId",
    MAX_MODEL_ID_LEN,
  );
  const taskKind = normaliseRequiredText(
    input.taskKind,
    "taskKind",
    MAX_TASK_KIND_LEN,
  );
  if (!VALID_OUTCOMES.has(input.outcome)) {
    throw new TypeError("Model scorecard outcome is invalid.");
  }
  if (
    input.verifiedOutcome !== undefined &&
    !VALID_VERIFIED_OUTCOMES.has(input.verifiedOutcome)
  ) {
    throw new TypeError("Model scorecard verifiedOutcome is invalid.");
  }
  if (
    input.verificationSource !== undefined &&
    !VALID_VERIFICATION_SOURCES.has(input.verificationSource)
  ) {
    throw new TypeError("Model scorecard verificationSource is invalid.");
  }
  if (
    input.failureKind !== undefined &&
    !VALID_FAILURE_KINDS.has(input.failureKind)
  ) {
    throw new TypeError("Model scorecard failureKind is invalid.");
  }
  if (
    input.taskComplexity !== undefined &&
    !VALID_TASK_COMPLEXITIES.has(input.taskComplexity)
  ) {
    throw new TypeError("Model scorecard taskComplexity is invalid.");
  }
  const engineId = normalizeScorecardEngineId(input.engineId);
  const modelLabel = normaliseOptionalLabel(input.modelLabel);
  const actualModelId = sanitiseOptionalText(
    input.actualModelId,
    MAX_MODEL_ID_LEN,
  );
  const evidenceRegime = sanitiseOptionalText(input.evidenceRegime, 128);
  const modelRevision = sanitiseOptionalText(input.modelRevision, 128);
  const at = resolveEventTimestamp(input.at);

  // External billing/credit exhaustion or auth outages (401/402/403) must
  // never penalise a model's reliability score or trigger champion rollback.
  if (input.outcome === "failure" && input.failureKind === "billing_or_auth") {
    return {
      buckets: state.buckets,
      ...(state.champions ? { champions: state.champions } : {}),
      ...(state.decisionLog ? { decisionLog: state.decisionLog } : {}),
      ...(state.pairedTrials ? { pairedTrials: state.pairedTrials } : {}),
      ...(state.verifiedCodingObservations
        ? { verifiedCodingObservations: state.verifiedCodingObservations }
        : {}),
      ...(state.promotionHistory
        ? { promotionHistory: state.promotionHistory }
        : {}),
      updatedAt: newerTimestamp(state.updatedAt, at),
      version: MODEL_SCORECARD_VERSION,
    };
  }

  const latencyMs = normaliseOptionalNonNegative(input.latencyMs);
  const modelLoadLatencyMs = normaliseOptionalNonNegative(
    input.modelLoadLatencyMs,
  );
  const costUsd = normaliseOptionalNonNegative(input.costUsd);
  const promptTokens = normaliseNonNegativeInt(input.promptTokens);
  const completionTokens = normaliseNonNegativeInt(input.completionTokens);
  const cacheReadTokens = normaliseNonNegativeInt(input.cacheReadTokens);
  const addedTokens = promptTokens + completionTokens;
  const contextTokensUsed = normaliseOptionalNonNegative(
    input.contextTokensUsed,
  );
  const addedRepairAttempts = normaliseNonNegativeInt(input.repairAttempts);
  const addedToolCalls = normaliseNonNegativeInt(input.toolCalls);
  const addedToolFailures = normaliseNonNegativeInt(input.toolFailures);
  const addedHumanInterventions = normaliseNonNegativeInt(
    input.humanInterventions,
  );
  const addedScopeViolations = normaliseNonNegativeInt(input.scopeViolations);
  const addedCancellations = normaliseNonNegativeInt(input.cancellations);
  const addedRecoveries = normaliseNonNegativeInt(input.recoveries);

  const key = bucketKey(
    providerId,
    modelId,
    taskKind,
    engineId,
    evidenceRegime,
    modelRevision,
  );
  const existing = state.buckets.find(
    (bucket) =>
      bucketKey(
        bucket.providerId,
        bucket.modelId,
        bucket.taskKind,
        bucket.engineId,
        bucket.evidenceRegime,
        bucket.modelRevision,
      ) === key,
  );

  const isSuccess = input.outcome === "success";
  const isFailure = input.outcome === "failure";
  const isTransientOrRateLimitFailure =
    isFailure &&
    (input.failureKind === "rate_limit" ||
      input.failureKind === "transient" ||
      input.failureKind === "provider_outage");
  const isRetry = input.outcome === "retry";
  const isRegeneration = input.outcome === "regeneration";
  const isUndo = input.outcome === "undo";
  const verificationDeltas = resolveVerificationDeltas(
    input.outcome,
    input.verifiedOutcome,
    input.verificationSource,
  );

  const nextLastFailureAt = isFailure
    ? newerTimestamp(existing?.lastFailureAt, at)
    : existing?.lastFailureAt;
  const nextLastSuccessAt = isSuccess
    ? newerTimestamp(existing?.lastSuccessAt, at)
    : existing?.lastSuccessAt;
  const nextRateLimitFailures =
    (existing?.rateLimitFailures ?? 0) +
    (isTransientOrRateLimitFailure ? 1 : 0);
  const nextLastRateLimitFailureAt = isTransientOrRateLimitFailure
    ? newerTimestamp(existing?.lastRateLimitFailureAt, at)
    : existing?.lastRateLimitFailureAt;
  const nextTransientFailureTimestamps = isTransientOrRateLimitFailure
    ? capTimestamps([at, ...(existing?.transientFailureTimestamps ?? [])])
    : existing?.transientFailureTimestamps;

  const nextTotalModelLoadLatencyMs =
    (existing?.totalModelLoadLatencyMs ?? 0) +
    (modelLoadLatencyMs !== undefined ? modelLoadLatencyMs : 0);
  const nextModelLoadSamples =
    (existing?.modelLoadSamples ?? 0) +
    (modelLoadLatencyMs !== undefined ? 1 : 0);
  const nextContextTokensUsed =
    (existing?.contextTokensUsed ?? 0) +
    (contextTokensUsed !== undefined ? Math.floor(contextTokensUsed) : 0);
  const nextContextSamples =
    (existing?.contextSamples ?? 0) + (contextTokensUsed !== undefined ? 1 : 0);
  const nextRepairAttempts =
    (existing?.repairAttempts ?? 0) + addedRepairAttempts;
  const nextToolCalls = (existing?.toolCalls ?? 0) + addedToolCalls;
  const nextToolFailures = (existing?.toolFailures ?? 0) + addedToolFailures;
  const nextHumanInterventions =
    (existing?.humanInterventions ?? 0) + addedHumanInterventions;
  const nextScopeViolations =
    (existing?.scopeViolations ?? 0) + addedScopeViolations;
  const nextCancellations = (existing?.cancellations ?? 0) + addedCancellations;
  const nextRecoveries = (existing?.recoveries ?? 0) + addedRecoveries;
  const nextTaskComplexity = input.taskComplexity ?? existing?.taskComplexity;

  const isScreening = input.verificationSource === "autonomous_screening";
  const nextScreeningPasses =
    (existing?.screeningPasses ?? 0) + (isScreening && isSuccess ? 1 : 0);
  const nextScreeningFailures =
    (existing?.screeningFailures ?? 0) + (isScreening && isFailure ? 1 : 0);
  const nextLastScreenedAt = isScreening
    ? newerTimestamp(existing?.lastScreenedAt, at)
    : existing?.lastScreenedAt;
  const nextActualModelId = actualModelId ?? existing?.actualModelId;
  // Buckets are keyed strictly by `(providerId, modelId, taskKind, engineId,
  // evidenceRegime, modelRevision)`, so legacy and prior-regime evidence remain
  // isolated with their original `lastUsedAt` timestamps and never contaminate
  // newer regimes.
  const nextEvidenceRegime = evidenceRegime;
  const nextModelRevision = modelRevision;

  const isRequest = (isSuccess || isFailure) && !isScreening;
  const isUnpricedRequest =
    (isRequest || isScreening) &&
    costUsd === undefined &&
    (isSuccess || addedTokens > 0 || cacheReadTokens > 0);
  const nextPricedRequests =
    (existing?.pricedRequests ?? 0) +
    (isRequest && costUsd !== undefined ? 1 : 0);
  const nextUnpricedRequests =
    (existing?.unpricedRequests ?? 0) + (isUnpricedRequest ? 1 : 0);
  const nextUnpricedVerifiedPasses =
    (existing?.unpricedVerifiedPasses ?? 0) +
    (verificationDeltas.verifiedPasses > 0 && costUsd === undefined
      ? verificationDeltas.verifiedPasses
      : 0);

  const nextBucket: ModelScorecardBucketV1 = {
    ...(nextActualModelId !== undefined
      ? { actualModelId: nextActualModelId }
      : {}),
    cacheReadTokens: (existing?.cacheReadTokens ?? 0) + cacheReadTokens,
    ...(nextCancellations > 0 ? { cancellations: nextCancellations } : {}),
    ...(nextContextSamples > 0 ? { contextSamples: nextContextSamples } : {}),
    ...(nextContextTokensUsed > 0
      ? { contextTokensUsed: nextContextTokensUsed }
      : {}),
    ...(engineId !== DEFAULT_SCORECARD_ENGINE_ID ? { engineId } : {}),
    ...(nextEvidenceRegime !== undefined
      ? { evidenceRegime: nextEvidenceRegime }
      : {}),
    failures: (existing?.failures ?? 0) + (!isScreening && isFailure ? 1 : 0),
    ...(nextHumanInterventions > 0
      ? { humanInterventions: nextHumanInterventions }
      : {}),
    ...(nextLastFailureAt !== undefined
      ? { lastFailureAt: nextLastFailureAt }
      : {}),
    ...(nextLastRateLimitFailureAt !== undefined
      ? { lastRateLimitFailureAt: nextLastRateLimitFailureAt }
      : {}),
    ...(nextLastScreenedAt !== undefined
      ? { lastScreenedAt: nextLastScreenedAt }
      : {}),
    ...(nextLastSuccessAt !== undefined
      ? { lastSuccessAt: nextLastSuccessAt }
      : {}),
    lastUsedAt: newerTimestamp(existing?.lastUsedAt, at),
    latencySamples:
      (existing?.latencySamples ?? 0) + (latencyMs !== undefined ? 1 : 0),
    modelId,
    ...(modelLabel !== undefined
      ? { modelLabel }
      : existing?.modelLabel !== undefined
        ? { modelLabel: existing.modelLabel }
        : {}),
    ...(nextModelLoadSamples > 0
      ? { modelLoadSamples: nextModelLoadSamples }
      : {}),
    ...(nextModelRevision !== undefined
      ? { modelRevision: nextModelRevision }
      : {}),
    ...(nextPricedRequests > 0 ? { pricedRequests: nextPricedRequests } : {}),
    providerId,
    ...(nextRateLimitFailures > 0
      ? { rateLimitFailures: nextRateLimitFailures }
      : {}),
    ...(nextRecoveries > 0 ? { recoveries: nextRecoveries } : {}),
    regenerations: (existing?.regenerations ?? 0) + (isRegeneration ? 1 : 0),
    ...(nextRepairAttempts > 0 ? { repairAttempts: nextRepairAttempts } : {}),
    requests: (existing?.requests ?? 0) + (isRequest ? 1 : 0),
    retries: (existing?.retries ?? 0) + (isRetry ? 1 : 0),
    ...(nextScopeViolations > 0
      ? { scopeViolations: nextScopeViolations }
      : {}),
    ...(nextScreeningFailures > 0
      ? { screeningFailures: nextScreeningFailures }
      : {}),
    ...(nextScreeningPasses > 0
      ? { screeningPasses: nextScreeningPasses }
      : {}),
    successes: (existing?.successes ?? 0) + (!isScreening && isSuccess ? 1 : 0),
    ...(nextTaskComplexity !== undefined
      ? { taskComplexity: nextTaskComplexity }
      : {}),
    taskKind,
    ...(nextToolCalls > 0 ? { toolCalls: nextToolCalls } : {}),
    ...(nextToolFailures > 0 ? { toolFailures: nextToolFailures } : {}),
    totalCostUsd:
      costUsd !== undefined
        ? roundUsd((existing?.totalCostUsd ?? 0) + costUsd)
        : (existing?.totalCostUsd ?? 0),
    totalLatencyMs:
      (existing?.totalLatencyMs ?? 0) +
      (latencyMs !== undefined ? latencyMs : 0),
    ...(nextTotalModelLoadLatencyMs > 0
      ? { totalModelLoadLatencyMs: nextTotalModelLoadLatencyMs }
      : {}),
    totalTokens: (existing?.totalTokens ?? 0) + addedTokens,
    ...(nextTransientFailureTimestamps &&
    nextTransientFailureTimestamps.length > 0
      ? { transientFailureTimestamps: nextTransientFailureTimestamps }
      : {}),
    undos: (existing?.undos ?? 0) + (isUndo ? 1 : 0),
    ...(nextUnpricedRequests > 0
      ? { unpricedRequests: nextUnpricedRequests }
      : {}),
    ...(nextUnpricedVerifiedPasses > 0
      ? { unpricedVerifiedPasses: nextUnpricedVerifiedPasses }
      : {}),
    unverifiedCompletions:
      (existing?.unverifiedCompletions ?? 0) +
      verificationDeltas.unverifiedCompletions,
    verifiedFailures:
      (existing?.verifiedFailures ?? 0) + verificationDeltas.verifiedFailures,
    verifiedPasses:
      (existing?.verifiedPasses ?? 0) + verificationDeltas.verifiedPasses,
  };

  const others = state.buckets.filter(
    (bucket) =>
      bucketKey(
        bucket.providerId,
        bucket.modelId,
        bucket.taskKind,
        bucket.engineId,
        bucket.evidenceRegime,
        bucket.modelRevision,
      ) !== key,
  );

  return {
    buckets: capBuckets([...others, nextBucket]),
    ...(state.champions ? { champions: state.champions } : {}),
    ...(state.decisionLog ? { decisionLog: state.decisionLog } : {}),
    ...(state.pairedTrials ? { pairedTrials: state.pairedTrials } : {}),
    ...(state.verifiedCodingObservations
      ? { verifiedCodingObservations: state.verifiedCodingObservations }
      : {}),
    ...(state.promotionHistory
      ? { promotionHistory: state.promotionHistory }
      : {}),
    updatedAt: newerTimestamp(state.updatedAt, at),
    version: MODEL_SCORECARD_VERSION,
  };
}

/**
 * Purely records a coding turn outcome from the shared verification reducer
 * evaluation + Stop hook status, guaranteeing unverified or false-green coding
 * completions can never increment `verifiedPasses`.
 */
export function recordCodingVerificationScorecardOutcome(
  state: ModelScorecardV1,
  input: ModelScorecardCodingVerificationOutcomeInputV1,
): ModelScorecardV1 {
  const { verificationEvaluation, verificationStatus, ...rest } = input;
  if (
    verificationStatus !== undefined ||
    verificationEvaluation?.hasUnresolvedFailure === true
  ) {
    return recordScorecardEvent(state, {
      ...rest,
      outcome: "failure",
      verificationSource: "coding_verifier",
      verifiedOutcome: "failed",
    });
  }
  if (
    verificationEvaluation?.hasSuccessfulEdit === true &&
    verificationEvaluation.hasPostEditVerification === true &&
    verificationEvaluation.hasUnresolvedFailure === false &&
    verificationEvaluation.missingRequiredChecks.length === 0 &&
    (verificationEvaluation.ambiguousChecksAtCurrentRevision?.length ?? 0) === 0
  ) {
    return recordScorecardEvent(state, {
      ...rest,
      outcome: "success",
      verificationSource: "coding_verifier",
      verifiedOutcome: "passed",
    });
  }
  return recordScorecardEvent(state, {
    ...rest,
    outcome: "success",
    verificationSource: "transport_only",
    verifiedOutcome: "unverified",
  });
}

/**
 * Aggregates bucket counters into per-(providerId, modelId) summary rows for
 * Settings -> Models & Keys.
 */
export function summarizeModelScorecard(
  state: ModelScorecardV1,
  options?: SummarizeModelScorecardOptionsV1,
): readonly ModelScorecardSummaryRowV1[] {
  const rateLimitDecayWindowMs =
    options?.rateLimitDecayWindowMs !== undefined &&
    Number.isFinite(options.rateLimitDecayWindowMs) &&
    options.rateLimitDecayWindowMs > 0
      ? options.rateLimitDecayWindowMs
      : DEFAULT_RATE_LIMIT_DECAY_WINDOW_MS;
  const staleFailureDecayWindowMs =
    options?.staleFailureDecayWindowMs !== undefined &&
    Number.isFinite(options.staleFailureDecayWindowMs) &&
    options.staleFailureDecayWindowMs > 0
      ? options.staleFailureDecayWindowMs
      : DEFAULT_STALE_FAILURE_DECAY_WINDOW_MS;
  const evidenceExpiryWindowMs = resolveEvidenceExpiryWindowMs(
    options?.evidenceExpiryWindowMs,
  );
  const referenceNowMs = resolveSummaryReferenceMs(state, options?.now);

  const groups = new Map<string, ModelScorecardBucketV1[]>();
  for (const bucket of state.buckets) {
    if (
      isScorecardBucketExpired(bucket, referenceNowMs, evidenceExpiryWindowMs)
    ) {
      continue;
    }
    const engineId = normalizeScorecardEngineId(bucket.engineId);
    const key = `${bucket.providerId}\u0000${bucket.modelId}\u0000${engineId}`;
    const list = groups.get(key);
    if (list) list.push(bucket);
    else groups.set(key, [bucket]);
  }

  const rows: ModelScorecardSummaryRowV1[] = [];
  for (const buckets of groups.values()) {
    const first = buckets[0]!;
    const engineId = normalizeScorecardEngineId(first.engineId);
    let requests = 0;
    let successes = 0;
    let effectiveSuccesses = 0;
    let effectiveFailures = 0;
    let retries = 0;
    let regenerations = 0;
    let undos = 0;
    let unverifiedCompletions = 0;
    let verifiedPasses = 0;
    let verifiedFailures = 0;
    let totalLatencyMs = 0;
    let latencySamples = 0;
    let totalModelLoadLatencyMs = 0;
    let modelLoadSamples = 0;
    let repairAttempts = 0;
    let contextTokensUsed = 0;
    let contextSamples = 0;
    let toolCalls = 0;
    let toolFailures = 0;
    let humanInterventions = 0;
    let scopeViolations = 0;
    let cancellations = 0;
    let recoveries = 0;
    let totalCostUsd = 0;
    let pricedRequests = 0;
    let unpricedRequests = 0;
    let totalTokens = 0;
    let cacheReadTokens = 0;
    let lastUsedAt = first.lastUsedAt;
    let bestLabel: string | undefined;
    let bestLabelAt = "";
    let taskComplexity: ModelScorecardTaskComplexityV1 | undefined;
    let complexityAt = "";

    for (const bucket of buckets) {
      requests += bucket.requests;
      successes += bucket.successes;
      const unverifiedPenalty = isVerifiedScorecardTaskKind(bucket.taskKind)
        ? Math.min(bucket.successes, bucket.unverifiedCompletions)
        : 0;
      effectiveSuccesses += bucket.successes - unverifiedPenalty;
      effectiveFailures += computeDecayedBucketFailures(
        bucket,
        referenceNowMs,
        rateLimitDecayWindowMs,
        staleFailureDecayWindowMs,
      );
      retries += bucket.retries;
      regenerations += bucket.regenerations;
      undos += bucket.undos;
      unverifiedCompletions += bucket.unverifiedCompletions;
      verifiedPasses += bucket.verifiedPasses;
      verifiedFailures += bucket.verifiedFailures;
      totalLatencyMs += bucket.totalLatencyMs;
      latencySamples += bucket.latencySamples;
      totalModelLoadLatencyMs += bucket.totalModelLoadLatencyMs ?? 0;
      modelLoadSamples += bucket.modelLoadSamples ?? 0;
      repairAttempts += bucket.repairAttempts ?? 0;
      contextTokensUsed += bucket.contextTokensUsed ?? 0;
      contextSamples += bucket.contextSamples ?? 0;
      toolCalls += bucket.toolCalls ?? 0;
      toolFailures += bucket.toolFailures ?? 0;
      humanInterventions += bucket.humanInterventions ?? 0;
      scopeViolations += bucket.scopeViolations ?? 0;
      cancellations += bucket.cancellations ?? 0;
      recoveries += bucket.recoveries ?? 0;
      totalCostUsd += bucket.totalCostUsd;
      if (
        bucket.pricedRequests === undefined &&
        bucket.unpricedRequests === undefined
      ) {
        if (bucket.totalCostUsd > 0) {
          pricedRequests += bucket.requests;
        }
      } else {
        pricedRequests += bucket.pricedRequests ?? 0;
        unpricedRequests += bucket.unpricedRequests ?? 0;
      }
      totalTokens += bucket.totalTokens;
      cacheReadTokens += bucket.cacheReadTokens;
      if (compareTimestamps(bucket.lastUsedAt, lastUsedAt) > 0) {
        lastUsedAt = bucket.lastUsedAt;
      }
      if (
        bucket.modelLabel &&
        (!bestLabel || compareTimestamps(bucket.lastUsedAt, bestLabelAt) >= 0)
      ) {
        bestLabel = bucket.modelLabel;
        bestLabelAt = bucket.lastUsedAt;
      }
      if (
        bucket.taskComplexity &&
        (!taskComplexity ||
          compareTimestamps(bucket.lastUsedAt, complexityAt) >= 0)
      ) {
        taskComplexity = bucket.taskComplexity;
        complexityAt = bucket.lastUsedAt;
      }
    }

    const verifiedTotal = verifiedPasses + verifiedFailures;
    const verifiedReliabilityPct =
      verifiedTotal > 0
        ? Math.min(
            100,
            Math.max(0, Math.round((verifiedPasses / verifiedTotal) * 100)),
          )
        : undefined;

    const totalSignals =
      successes + effectiveFailures + retries + regenerations + undos;
    const unverifiedSignalsReliabilityPct =
      totalSignals > 0
        ? Math.min(
            100,
            Math.max(0, Math.round((effectiveSuccesses / totalSignals) * 100)),
          )
        : 0;
    const reliabilityPct =
      verifiedReliabilityPct !== undefined
        ? verifiedReliabilityPct
        : unverifiedSignalsReliabilityPct;
    const avgLatencyMs =
      latencySamples > 0 ? Math.round(totalLatencyMs / latencySamples) : 0;
    const avgModelLoadLatencyMs =
      modelLoadSamples > 0
        ? Math.round(totalModelLoadLatencyMs / modelLoadSamples)
        : 0;
    const toolReliabilityPct =
      toolCalls > 0
        ? clampPct(
            ((toolCalls - Math.min(toolCalls, toolFailures)) / toolCalls) * 100,
          )
        : undefined;
    const roundedTotalCostUsd = roundUsd(totalCostUsd);
    const avgCostUsd =
      pricedRequests > 0 ? roundUsd(roundedTotalCostUsd / pricedRequests) : 0;
    const costKnown = unpricedRequests === 0 && pricedRequests > 0;
    const cacheDenominator = Math.max(totalTokens, cacheReadTokens);
    const cacheSavingsRatio =
      cacheDenominator > 0
        ? Math.min(
            1,
            Math.max(
              0,
              Number((cacheReadTokens / cacheDenominator).toFixed(4)),
            ),
          )
        : 0;

    const kindTotals = new Map<
      string,
      { lastUsedAt: string; weight: number }
    >();
    for (const bucket of buckets) {
      const weight =
        bucket.requests + bucket.retries + bucket.regenerations + bucket.undos;
      const existing = kindTotals.get(bucket.taskKind);
      if (existing) {
        existing.weight += weight;
        if (compareTimestamps(bucket.lastUsedAt, existing.lastUsedAt) > 0) {
          existing.lastUsedAt = bucket.lastUsedAt;
        }
      } else {
        kindTotals.set(bucket.taskKind, {
          lastUsedAt: bucket.lastUsedAt,
          weight,
        });
      }
    }
    const topTaskKinds = [...kindTotals.entries()]
      .sort(
        ([leftKind, left], [rightKind, right]) =>
          right.weight - left.weight ||
          compareTimestamps(right.lastUsedAt, left.lastUsedAt) ||
          leftKind.localeCompare(rightKind),
      )
      .slice(0, MAX_TOP_TASK_KINDS)
      .map(([taskKind]) => taskKind);

    const rating = computeModelRating({
      avgCostUsd,
      avgLatencyMs,
      cacheSavingsRatio,
      costKnown,
      reliabilityPct,
      scopeViolations,
    });

    rows.push({
      avgCostUsd,
      avgLatencyMs,
      avgModelLoadLatencyMs,
      cacheSavingsRatio,
      cancellations,
      contextSamples,
      contextTokensUsed,
      engineId,
      humanInterventions,
      lastUsedAt,
      modelId: first.modelId,
      modelLabel: bestLabel ?? first.modelId,
      modelLoadSamples,
      providerId: first.providerId,
      rating,
      recoveries,
      regenerations,
      reliabilityPct,
      repairAttempts,
      requests,
      retries,
      scopeViolations,
      ...(taskComplexity !== undefined ? { taskComplexity } : {}),
      toolCalls,
      toolFailures,
      ...(toolReliabilityPct !== undefined ? { toolReliabilityPct } : {}),
      topTaskKinds,
      totalCostUsd: roundedTotalCostUsd,
      totalModelLoadLatencyMs,
      undos,
      ...(unpricedRequests > 0 ? { unpricedRequests } : {}),
      unverifiedCompletions,
      verifiedFailures,
      verifiedPasses,
      ...(verifiedReliabilityPct !== undefined
        ? { verifiedReliabilityPct }
        : {}),
    });
  }

  return rows.sort((left, right) => {
    const leftActivity =
      left.requests + left.retries + left.regenerations + left.undos;
    const rightActivity =
      right.requests + right.retries + right.regenerations + right.undos;
    return (
      right.requests - left.requests ||
      rightActivity - leftActivity ||
      compareTimestamps(right.lastUsedAt, left.lastUsedAt) ||
      left.providerId.localeCompare(right.providerId) ||
      left.modelId.localeCompare(right.modelId) ||
      left.engineId.localeCompare(right.engineId)
    );
  });
}

/**
 * Task-specific, confidence-adjusted evidence for Auto routing.
 *
 * Verified outcomes win when a bucket has any; otherwise transport successes
 * minus unverified completions and decayed failures are used. Reliability is
 * pulled towards `SCORECARD_PRIOR_RELIABILITY_PCT` with
 * `SCORECARD_CONFIDENCE_PRIOR_SAMPLES` pseudo-observations so small samples
 * cannot dominate a routing decision.
 */
export function summarizeModelScorecardTaskKinds(
  state: ModelScorecardV1,
  options?: SummarizeModelScorecardOptionsV1,
): readonly ModelScorecardTaskKindSummaryRowV1[] {
  const rateLimitDecayWindowMs =
    options?.rateLimitDecayWindowMs !== undefined &&
    Number.isFinite(options.rateLimitDecayWindowMs) &&
    options.rateLimitDecayWindowMs > 0
      ? options.rateLimitDecayWindowMs
      : DEFAULT_RATE_LIMIT_DECAY_WINDOW_MS;
  const staleFailureDecayWindowMs =
    options?.staleFailureDecayWindowMs !== undefined &&
    Number.isFinite(options.staleFailureDecayWindowMs) &&
    options.staleFailureDecayWindowMs > 0
      ? options.staleFailureDecayWindowMs
      : DEFAULT_STALE_FAILURE_DECAY_WINDOW_MS;
  const evidenceExpiryWindowMs = resolveEvidenceExpiryWindowMs(
    options?.evidenceExpiryWindowMs,
  );
  const referenceNowMs = resolveSummaryReferenceMs(state, options?.now);
  const activeEvidenceRegime = sanitiseOptionalText(
    options?.activeEvidenceRegime,
    128,
  );
  const includeLegacyRegimes = options?.includeLegacyRegimes !== false;

  const rawRows: ModelScorecardTaskKindSummaryRowV1[] = [];
  for (const bucket of state.buckets) {
    if (
      isScorecardBucketExpired(bucket, referenceNowMs, evidenceExpiryWindowMs)
    ) {
      continue;
    }
    const isOutdatedRegime = Boolean(
      activeEvidenceRegime && bucket.evidenceRegime !== activeEvidenceRegime,
    );
    if (isOutdatedRegime && !includeLegacyRegimes) {
      continue;
    }
    const verifiedTotal = bucket.verifiedPasses + bucket.verifiedFailures;
    const unverifiedPenalty = isVerifiedScorecardTaskKind(bucket.taskKind)
      ? Math.min(bucket.successes, bucket.unverifiedCompletions)
      : 0;
    const successes =
      verifiedTotal > 0
        ? bucket.verifiedPasses
        : Math.max(0, bucket.successes - unverifiedPenalty);
    const failures =
      verifiedTotal > 0
        ? bucket.verifiedFailures
        : computeDecayedBucketFailures(
            bucket,
            referenceNowMs,
            rateLimitDecayWindowMs,
            staleFailureDecayWindowMs,
          );
    const sampleCount = successes + failures;
    if (sampleCount <= 0) continue;

    const reliabilityPct = clampPct((successes / sampleCount) * 100);
    const confidence = Math.min(
      1,
      sampleCount / (sampleCount + SCORECARD_CONFIDENCE_PRIOR_SAMPLES),
    );
    const confidenceAdjustedReliabilityPct = clampPct(
      ((successes +
        SCORECARD_CONFIDENCE_PRIOR_SAMPLES *
          (SCORECARD_PRIOR_RELIABILITY_PCT / 100)) /
        (sampleCount + SCORECARD_CONFIDENCE_PRIOR_SAMPLES)) *
        100,
    );
    const avgLatencyMs =
      bucket.latencySamples > 0
        ? Math.round(bucket.totalLatencyMs / bucket.latencySamples)
        : 0;
    const modelLoadSamples = bucket.modelLoadSamples ?? 0;
    const totalModelLoadLatencyMs = bucket.totalModelLoadLatencyMs ?? 0;
    const avgModelLoadLatencyMs =
      modelLoadSamples > 0
        ? Math.round(totalModelLoadLatencyMs / modelLoadSamples)
        : 0;
    const toolCalls = bucket.toolCalls ?? 0;
    const toolFailures = bucket.toolFailures ?? 0;
    const toolReliabilityPct =
      toolCalls > 0
        ? clampPct(
            ((toolCalls - Math.min(toolCalls, toolFailures)) / toolCalls) * 100,
          )
        : undefined;
    const engineId = normalizeScorecardEngineId(bucket.engineId);
    const unpricedRequests = bucket.unpricedRequests ?? 0;
    const unpricedVerifiedPasses = bucket.unpricedVerifiedPasses ?? 0;
    const pricedRequests =
      bucket.pricedRequests ??
      (unpricedRequests === 0 && bucket.totalCostUsd > 0 ? bucket.requests : 0);
    rawRows.push({
      avgCostUsd:
        pricedRequests > 0 ? roundUsd(bucket.totalCostUsd / pricedRequests) : 0,
      avgLatencyMs,
      avgModelLoadLatencyMs,
      cancellations: bucket.cancellations ?? 0,
      confidence: Number(confidence.toFixed(3)),
      confidenceAdjustedReliabilityPct,
      contextSamples: bucket.contextSamples ?? 0,
      contextTokensUsed: bucket.contextTokensUsed ?? 0,
      ...(verifiedTotal >= SCORECARD_CONFIDENCE_PRIOR_SAMPLES &&
      bucket.verifiedPasses > 0 &&
      unpricedVerifiedPasses === 0 &&
      unpricedRequests === 0 &&
      bucket.totalCostUsd > 0
        ? {
            costPerVerifiedCompletionUsd: roundUsd(
              bucket.totalCostUsd / bucket.verifiedPasses,
            ),
          }
        : {}),
      engineId,
      ...(bucket.evidenceRegime !== undefined
        ? { evidenceRegime: bucket.evidenceRegime }
        : {}),
      humanInterventions: bucket.humanInterventions ?? 0,
      ...(isOutdatedRegime ? { isOutdatedRegime: true } : {}),
      lastUsedAt: bucket.lastUsedAt,
      modelId: bucket.modelId,
      modelLabel: bucket.modelLabel ?? bucket.modelId,
      modelLoadSamples,
      ...(bucket.modelRevision !== undefined
        ? { modelRevision: bucket.modelRevision }
        : {}),
      providerId: bucket.providerId,
      recoveries: bucket.recoveries ?? 0,
      reliabilityPct,
      repairAttempts: bucket.repairAttempts ?? 0,
      sampleCount: Math.round(sampleCount),
      scopeViolations: bucket.scopeViolations ?? 0,
      ...(bucket.taskComplexity !== undefined
        ? { taskComplexity: bucket.taskComplexity }
        : {}),
      taskKind: bucket.taskKind,
      toolCalls,
      toolFailures,
      ...(toolReliabilityPct !== undefined ? { toolReliabilityPct } : {}),
      totalModelLoadLatencyMs,
      ...(unpricedRequests > 0 ? { unpricedRequests } : {}),
      ...(unpricedVerifiedPasses > 0 ? { unpricedVerifiedPasses } : {}),
      verifiedFailures: bucket.verifiedFailures,
      verifiedPasses: bucket.verifiedPasses,
    });
  }

  // When an active regime is supplied, prefer active-regime rows over legacy
  // rows for the same `(providerId, modelId, taskKind, engineId)` slot so
  // historical evidence never shadows or blends into fresh current evidence.
  let rows: ModelScorecardTaskKindSummaryRowV1[] = rawRows;
  if (activeEvidenceRegime) {
    const activeSlots = new Set(
      rawRows
        .filter((row) => row.evidenceRegime === activeEvidenceRegime)
        .map(
          (row) =>
            `${row.providerId}\u0000${row.modelId}\u0000${row.taskKind}\u0000${row.engineId}`,
        ),
    );
    rows = rawRows.filter((row) => {
      if (row.evidenceRegime === activeEvidenceRegime) return true;
      const slot = `${row.providerId}\u0000${row.modelId}\u0000${row.taskKind}\u0000${row.engineId}`;
      return !activeSlots.has(slot);
    });
  }

  return rows.sort(
    (left, right) =>
      left.taskKind.localeCompare(right.taskKind) ||
      Number(left.isOutdatedRegime === true) -
        Number(right.isOutdatedRegime === true) ||
      compareTimestamps(right.lastUsedAt, left.lastUsedAt) ||
      left.providerId.localeCompare(right.providerId) ||
      left.modelId.localeCompare(right.modelId) ||
      left.engineId.localeCompare(right.engineId) ||
      (left.evidenceRegime ?? "").localeCompare(right.evidenceRegime ?? "") ||
      (left.modelRevision ?? "").localeCompare(right.modelRevision ?? ""),
  );
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * Persistence wrapper over `founder.settings_v1` (`"model-scorecard"`).
 * Accepts either a `FounderStateRepository`-compatible object
 * (`loadModelScorecard` / `saveModelScorecard`) or a plain `{ load, save }`
 * persistence adapter.
 */
export class ModelScorecardStoreV1 {
  private readonly defaultEvidenceExpiryWindowMs: number | undefined;
  private readonly persistence: ModelScorecardPersistenceV1;

  public constructor(
    persistence: ModelScorecardPersistenceV1 | ModelScorecardFounderStateLikeV1,
    private readonly now: () => Date = () => new Date(),
    options?: { readonly evidenceExpiryWindowMs?: number },
  ) {
    this.defaultEvidenceExpiryWindowMs = options?.evidenceExpiryWindowMs;
    this.persistence =
      "loadModelScorecard" in persistence
        ? {
            load: () => persistence.loadModelScorecard(),
            save: (value) => persistence.saveModelScorecard(value),
          }
        : persistence;
  }

  public load(): ModelScorecardV1 {
    return parseModelScorecard(this.persistence.load());
  }

  public record(input: ModelScorecardEventInputV1): ModelScorecardV1 {
    const current = this.load();
    const next = recordScorecardEvent(current, {
      ...input,
      at: input.at ?? this.now().toISOString(),
    });
    this.persistence.save(next as unknown as Record<string, unknown>);
    return next;
  }

  public recordVerifiedTaskOutcome(
    input: ModelScorecardVerifiedTaskOutcomeInputV1,
    options?: EvaluateChampionChallengerOptionsV1,
  ): ModelScorecardV1 {
    const verificationSource = input.verificationSource ?? "coding_verifier";
    if (
      verificationSource !== "coding_verifier" &&
      verificationSource !== "orchestrator"
    ) {
      throw new TypeError(
        "Model scorecard verified task outcomes require verificationSource 'coding_verifier' or 'orchestrator'.",
      );
    }
    const { passed, verificationEvaluation, verificationStatus, ...rest } =
      input;
    const at = input.at ?? this.now().toISOString();
    // Never allow unverified or false-green coding verification evidence to
    // record a verified pass.
    if (
      passed &&
      (verificationStatus !== undefined ||
        (verificationEvaluation !== undefined &&
          (!verificationEvaluation.hasSuccessfulEdit ||
            !verificationEvaluation.hasPostEditVerification ||
            verificationEvaluation.hasUnresolvedFailure ||
            verificationEvaluation.missingRequiredChecks.length > 0 ||
            (verificationEvaluation.ambiguousChecksAtCurrentRevision?.length ??
              0) > 0)))
    ) {
      const hasFailure =
        verificationStatus !== undefined ||
        verificationEvaluation?.hasUnresolvedFailure === true;
      const recorded = recordScorecardEvent(
        this.load(),
        hasFailure
          ? {
              ...rest,
              at,
              outcome: "failure",
              verificationSource,
              verifiedOutcome: "failed",
            }
          : {
              ...rest,
              at,
              outcome: "success",
              verificationSource: "transport_only",
              verifiedOutcome: "unverified",
            },
      );
      const evaluated = hasFailure
        ? evaluateChampionChallenger(recorded, {
            ...(input.evidenceRegime !== undefined
              ? { activeEvidenceRegime: input.evidenceRegime }
              : {}),
            ...(this.defaultEvidenceExpiryWindowMs !== undefined
              ? { evidenceExpiryWindowMs: this.defaultEvidenceExpiryWindowMs }
              : {}),
            now: at,
            ...options,
          })
        : recorded;
      this.persistence.save(evaluated as unknown as Record<string, unknown>);
      return evaluated;
    }
    const recorded = recordScorecardEvent(this.load(), {
      ...rest,
      at,
      outcome: passed ? "success" : "failure",
      verificationSource,
      verifiedOutcome: passed ? "passed" : "failed",
    });
    const paired =
      verificationSource === "coding_verifier" &&
      input.matchedCaseId &&
      input.taskKind === "coding" &&
      normalizeScorecardEngineId(input.engineId) === "native"
        ? collectVerifiedCodingPair(recorded, input, at)
        : recorded;
    const evaluated = evaluateChampionChallenger(paired, {
      ...(input.evidenceRegime !== undefined
        ? { activeEvidenceRegime: input.evidenceRegime }
        : {}),
      ...(this.defaultEvidenceExpiryWindowMs !== undefined
        ? { evidenceExpiryWindowMs: this.defaultEvidenceExpiryWindowMs }
        : {}),
      now: at,
      ...options,
    });
    this.persistence.save(evaluated as unknown as Record<string, unknown>);
    return evaluated;
  }

  /**
   * Records a coding turn outcome directly from the shared verification reducer
   * evaluation + Stop hook status, ensuring unverified or false-green coding
   * turns are never recorded as verified passes.
   */
  public recordCodingVerificationOutcome(
    input: ModelScorecardCodingVerificationOutcomeInputV1,
    options?: EvaluateChampionChallengerOptionsV1,
  ): ModelScorecardV1 {
    const { verificationEvaluation, verificationStatus, ...rest } = input;
    const at = input.at ?? this.now().toISOString();
    if (
      verificationStatus !== undefined ||
      verificationEvaluation?.hasUnresolvedFailure === true
    ) {
      return this.recordVerifiedTaskOutcome(
        {
          ...rest,
          at,
          passed: false,
          verificationSource: "coding_verifier",
        },
        options,
      );
    }
    if (
      verificationEvaluation?.hasSuccessfulEdit === true &&
      verificationEvaluation.hasPostEditVerification === true &&
      verificationEvaluation.hasUnresolvedFailure === false &&
      verificationEvaluation.missingRequiredChecks.length === 0 &&
      (verificationEvaluation.ambiguousChecksAtCurrentRevision?.length ?? 0) ===
        0
    ) {
      return this.recordVerifiedTaskOutcome(
        {
          ...rest,
          at,
          passed: true,
          verificationEvaluation,
          verificationSource: "coding_verifier",
        },
        options,
      );
    }
    return this.record({
      ...rest,
      at,
      outcome: "success",
      verificationSource: "transport_only",
      verifiedOutcome: "unverified",
    });
  }

  /**
   * Records a bounded autonomous screening probe outcome without counting it as
   * a verified production coding/orchestration task and without triggering
   * champion/challenger promotion or demotion.
   */
  public recordScreeningOutcome(
    input: ModelScorecardScreeningOutcomeInputV1,
  ): ModelScorecardV1 {
    const { passed, ...rest } = input;
    const at = input.at ?? this.now().toISOString();
    const recorded = recordScorecardEvent(this.load(), {
      ...rest,
      at,
      outcome: passed ? "success" : "failure",
      verificationSource: "autonomous_screening",
      verifiedOutcome: "unverified",
    });
    this.persistence.save(recorded as unknown as Record<string, unknown>);
    return recorded;
  }

  public evaluateChampions(
    options?: EvaluateChampionChallengerOptionsV1,
  ): ModelScorecardV1 {
    const current = this.load();
    const evaluated = evaluateChampionChallenger(current, {
      ...(this.defaultEvidenceExpiryWindowMs !== undefined
        ? { evidenceExpiryWindowMs: this.defaultEvidenceExpiryWindowMs }
        : {}),
      now: this.now(),
      ...options,
    });
    this.persistence.save(evaluated as unknown as Record<string, unknown>);
    return evaluated;
  }

  public getChampion(
    taskKind: string,
    engineId?: string,
  ): ScorecardChampionRecordV1 | undefined {
    const state = this.load();
    const slot = championSlotKey(taskKind, engineId);
    return state.champions?.[slot];
  }

  public getChampions(): readonly ScorecardChampionRecordV1[] {
    const state = this.load();
    return Object.values(state.champions ?? {});
  }

  public getPromotionHistory(): readonly ScorecardPromotionEventV1[] {
    return this.load().promotionHistory ?? [];
  }

  public getDecisionLog(): readonly AutoRoutingDecisionLogEntryV1[] {
    return this.load().decisionLog ?? [];
  }

  public getPairedTrials(): readonly ScorecardPairedTrialBucketV1[] {
    return this.load().pairedTrials ?? [];
  }

  public recordRoutingDecision(
    input: Omit<AutoRoutingDecisionLogEntryV1, "at" | "engineId"> & {
      readonly at?: string;
      readonly engineId?: string;
    },
  ): AutoRoutingDecisionLogEntryV1 {
    const at = input.at ?? this.now().toISOString();
    const { state, entry } = recordRoutingDecision(this.load(), {
      ...input,
      at,
    });
    this.persistence.save(state as unknown as Record<string, unknown>);
    return entry;
  }

  public recordPairedTrialOutcome(
    input: RecordPairedTrialOutcomeInputV1,
  ): ModelScorecardV1 {
    const at = input.at ?? this.now().toISOString();
    const next = recordPairedTrialOutcome(this.load(), { ...input, at });
    this.persistence.save(next as unknown as Record<string, unknown>);
    return next;
  }

  public evaluatePairedPromotionForSlot(
    input: EvaluatePairedPromotionSlotInputV1,
  ): Omit<EvaluatePairedPromotionSlotResultV1, "state"> {
    const at = input.at ?? this.now().toISOString();
    const result = evaluatePairedPromotionForSlot(this.load(), {
      ...input,
      at,
    });
    this.persistence.save(result.state as unknown as Record<string, unknown>);
    return {
      ...(result.evaluation ? { evaluation: result.evaluation } : {}),
      ...(result.qualification ? { qualification: result.qualification } : {}),
      qualified: result.qualified,
    };
  }

  public evaluatePostPromotionForSlot(
    input: EvaluatePostPromotionSlotInputV1,
  ): {
    readonly decision: PostPromotionMonitorDecisionV1;
  } {
    const at = input.at ?? this.now().toISOString();
    const result = evaluatePostPromotionForSlot(this.load(), { ...input, at });
    this.persistence.save(result.state as unknown as Record<string, unknown>);
    return { decision: result.decision };
  }

  public pruneExpired(options?: {
    readonly evidenceExpiryWindowMs?: number;
    readonly now?: Date | string;
  }): ModelScorecardV1 {
    const pruned = pruneExpiredScorecardBuckets(this.load(), {
      ...(this.defaultEvidenceExpiryWindowMs !== undefined
        ? { evidenceExpiryWindowMs: this.defaultEvidenceExpiryWindowMs }
        : {}),
      now: this.now(),
      ...options,
    });
    this.persistence.save(pruned as unknown as Record<string, unknown>);
    return pruned;
  }

  public summarize(
    options?: SummarizeModelScorecardOptionsV1,
  ): readonly ModelScorecardSummaryRowV1[] {
    return summarizeModelScorecard(this.load(), {
      ...(this.defaultEvidenceExpiryWindowMs !== undefined
        ? { evidenceExpiryWindowMs: this.defaultEvidenceExpiryWindowMs }
        : {}),
      now: this.now(),
      ...options,
    });
  }

  /** Task-specific, confidence-adjusted evidence for Auto routing. */
  public summarizeTaskKinds(
    options?: SummarizeModelScorecardOptionsV1,
  ): readonly ModelScorecardTaskKindSummaryRowV1[] {
    return summarizeModelScorecardTaskKinds(this.load(), {
      ...(this.defaultEvidenceExpiryWindowMs !== undefined
        ? { evidenceExpiryWindowMs: this.defaultEvidenceExpiryWindowMs }
        : {}),
      now: this.now(),
      ...options,
    });
  }

  public reset(): ModelScorecardV1 {
    const empty = createEmptyModelScorecard();
    this.persistence.save(empty as unknown as Record<string, unknown>);
    return empty;
  }
}

function computeModelRating(metrics: {
  readonly avgCostUsd: number;
  readonly avgLatencyMs: number;
  readonly cacheSavingsRatio: number;
  readonly costKnown: boolean;
  readonly reliabilityPct: number;
  readonly scopeViolations?: number;
}): ModelScorecardRatingV1 {
  if ((metrics.scopeViolations ?? 0) > 0 || metrics.reliabilityPct < 70) {
    return "Needs attention";
  }
  if (metrics.reliabilityPct < 88) {
    return "Mixed";
  }
  if (
    metrics.costKnown &&
    metrics.reliabilityPct >= 90 &&
    ((metrics.avgCostUsd <= 0.01 &&
      (metrics.avgLatencyMs === 0 || metrics.avgLatencyMs <= 6_000)) ||
      (metrics.cacheSavingsRatio >= 0.35 && metrics.avgCostUsd <= 0.025))
  ) {
    return "Great value";
  }
  if (metrics.avgLatencyMs > 0 && metrics.avgLatencyMs <= 2_000) {
    return "Fast";
  }
  return "Reliable";
}

export function bucketKey(
  providerId: string,
  modelId: string,
  taskKind: string,
  engineId?: string,
  evidenceRegime?: string,
  modelRevision?: string,
): string {
  const normalizedEngine = normalizeScorecardEngineId(engineId);
  const normalizedRegime = sanitiseOptionalText(evidenceRegime, 128) ?? "";
  const normalizedRevision = sanitiseOptionalText(modelRevision, 128) ?? "";
  return `${providerId}\u0000${modelId}\u0000${taskKind}\u0000${normalizedEngine}\u0000${normalizedRegime}\u0000${normalizedRevision}`;
}

function capBuckets(
  buckets: readonly ModelScorecardBucketV1[],
): readonly ModelScorecardBucketV1[] {
  return [...buckets]
    .sort(
      (left, right) =>
        compareTimestamps(right.lastUsedAt, left.lastUsedAt) ||
        left.providerId.localeCompare(right.providerId) ||
        left.modelId.localeCompare(right.modelId) ||
        left.taskKind.localeCompare(right.taskKind) ||
        normalizeScorecardEngineId(left.engineId).localeCompare(
          normalizeScorecardEngineId(right.engineId),
        ) ||
        (left.evidenceRegime ?? "").localeCompare(right.evidenceRegime ?? "") ||
        (left.modelRevision ?? "").localeCompare(right.modelRevision ?? ""),
    )
    .slice(0, MAX_MODEL_SCORECARD_BUCKETS);
}

function resolveVerificationDeltas(
  outcome: ModelScorecardOutcomeV1,
  verifiedOutcome: ModelScorecardVerifiedOutcomeV1 | undefined,
  verificationSource: ModelScorecardVerificationSourceV1 | undefined,
): {
  readonly unverifiedCompletions: number;
  readonly verifiedFailures: number;
  readonly verifiedPasses: number;
} {
  if (verificationSource === "autonomous_screening") {
    return {
      unverifiedCompletions: 0,
      verifiedFailures: 0,
      verifiedPasses: 0,
    };
  }

  if (
    verificationSource === "transport_only" ||
    verifiedOutcome === "unverified"
  ) {
    return {
      unverifiedCompletions: outcome === "success" ? 1 : 0,
      verifiedFailures: 0,
      verifiedPasses: 0,
    };
  }

  if (verifiedOutcome === "passed") {
    return {
      unverifiedCompletions: 0,
      verifiedFailures: 0,
      verifiedPasses: outcome === "success" ? 1 : 0,
    };
  }

  if (verifiedOutcome === "failed") {
    return {
      unverifiedCompletions: 0,
      verifiedFailures: 1,
      verifiedPasses: 0,
    };
  }

  if (
    verificationSource === "coding_verifier" ||
    verificationSource === "orchestrator"
  ) {
    return {
      unverifiedCompletions: 0,
      verifiedFailures: outcome === "failure" ? 1 : 0,
      verifiedPasses: outcome === "success" ? 1 : 0,
    };
  }

  return {
    unverifiedCompletions: 0,
    verifiedFailures: 0,
    verifiedPasses: 0,
  };
}

function resolveSummaryReferenceMs(
  state: ModelScorecardV1,
  explicitNow: Date | string | undefined,
): number {
  if (explicitNow instanceof Date) {
    const ms = explicitNow.getTime();
    if (Number.isFinite(ms)) return ms;
  } else if (typeof explicitNow === "string") {
    const ms = Date.parse(explicitNow);
    if (Number.isFinite(ms)) return ms;
  }
  let latestMs = state.updatedAt ? Date.parse(state.updatedAt) : Number.NaN;
  for (const bucket of state.buckets) {
    const bucketMs = Date.parse(bucket.lastUsedAt);
    if (
      Number.isFinite(bucketMs) &&
      (!Number.isFinite(latestMs) || bucketMs > latestMs)
    ) {
      latestMs = bucketMs;
    }
  }
  return Number.isFinite(latestMs) ? latestMs : Date.now();
}

function decayWeightForAge(ageMs: number, windowMs: number): number {
  if (!Number.isFinite(ageMs) || ageMs <= 0) return 1;
  if (ageMs >= windowMs) return 0;
  const halfWindow = windowMs / 2;
  if (ageMs <= halfWindow) return 1;
  return Math.max(0, 1 - (ageMs - halfWindow) / halfWindow);
}

function computeDecayedBucketFailures(
  bucket: ModelScorecardBucketV1,
  referenceNowMs: number,
  rateLimitDecayWindowMs: number,
  staleFailureDecayWindowMs: number,
): number {
  if (bucket.failures <= 0) return 0;

  const rateLimitCount = Math.min(
    bucket.failures,
    bucket.rateLimitFailures ?? 0,
  );
  const hardCount = Math.max(0, bucket.failures - rateLimitCount);

  let effectiveRateLimitFailures = 0;
  if (rateLimitCount > 0) {
    const timestamps = bucket.transientFailureTimestamps ?? [];
    const trackedCount = Math.min(rateLimitCount, timestamps.length);
    for (let i = 0; i < trackedCount; i += 1) {
      const tsMs = Date.parse(timestamps[i]!);
      const ageMs = Number.isFinite(tsMs) ? referenceNowMs - tsMs : 0;
      effectiveRateLimitFailures += decayWeightForAge(
        ageMs,
        rateLimitDecayWindowMs,
      );
    }
    const untrackedCount = rateLimitCount - trackedCount;
    if (untrackedCount > 0) {
      const fallbackMs = bucket.lastRateLimitFailureAt
        ? Date.parse(bucket.lastRateLimitFailureAt)
        : Number.NaN;
      const ageMs = Number.isFinite(fallbackMs)
        ? referenceNowMs - fallbackMs
        : 0;
      effectiveRateLimitFailures +=
        untrackedCount * decayWeightForAge(ageMs, rateLimitDecayWindowMs);
    }
  }

  let effectiveHardFailures = hardCount;
  if (
    hardCount > 0 &&
    bucket.successes > 0 &&
    bucket.lastFailureAt !== undefined &&
    bucket.lastSuccessAt !== undefined &&
    compareTimestamps(bucket.lastSuccessAt, bucket.lastFailureAt) > 0
  ) {
    const lastFailureMs = Date.parse(bucket.lastFailureAt);
    if (Number.isFinite(lastFailureMs)) {
      const ageMs = referenceNowMs - lastFailureMs;
      if (ageMs >= staleFailureDecayWindowMs) {
        effectiveHardFailures = 0;
      }
    }
  }

  return effectiveRateLimitFailures + effectiveHardFailures;
}

function capTimestamps(timestamps: readonly string[]): readonly string[] {
  return [...timestamps]
    .sort((left, right) => compareTimestamps(right, left))
    .slice(0, MAX_TRANSIENT_FAILURE_TIMESTAMPS);
}

function optionalNewerTimestamp(
  left: string | undefined,
  right: string | undefined,
): string | undefined {
  if (!left) return right;
  if (!right) return left;
  return newerTimestamp(left, right);
}

function mergeBuckets(
  left: ModelScorecardBucketV1,
  right: ModelScorecardBucketV1,
): ModelScorecardBucketV1 {
  const rightIsNewer =
    compareTimestamps(right.lastUsedAt, left.lastUsedAt) >= 0;
  const modelLabel = rightIsNewer
    ? (right.modelLabel ?? left.modelLabel)
    : (left.modelLabel ?? right.modelLabel);
  const lastFailureAt = optionalNewerTimestamp(
    left.lastFailureAt,
    right.lastFailureAt,
  );
  const lastRateLimitFailureAt = optionalNewerTimestamp(
    left.lastRateLimitFailureAt,
    right.lastRateLimitFailureAt,
  );
  const lastSuccessAt = optionalNewerTimestamp(
    left.lastSuccessAt,
    right.lastSuccessAt,
  );
  const rateLimitFailures =
    (left.rateLimitFailures ?? 0) + (right.rateLimitFailures ?? 0);
  const transientFailureTimestamps = capTimestamps([
    ...(left.transientFailureTimestamps ?? []),
    ...(right.transientFailureTimestamps ?? []),
  ]);
  const engineId = normalizeScorecardEngineId(left.engineId ?? right.engineId);
  const taskComplexity = rightIsNewer
    ? (right.taskComplexity ?? left.taskComplexity)
    : (left.taskComplexity ?? right.taskComplexity);
  const totalModelLoadLatencyMs =
    (left.totalModelLoadLatencyMs ?? 0) + (right.totalModelLoadLatencyMs ?? 0);
  const modelLoadSamples =
    (left.modelLoadSamples ?? 0) + (right.modelLoadSamples ?? 0);
  const repairAttempts =
    (left.repairAttempts ?? 0) + (right.repairAttempts ?? 0);
  const contextTokensUsed =
    (left.contextTokensUsed ?? 0) + (right.contextTokensUsed ?? 0);
  const contextSamples =
    (left.contextSamples ?? 0) + (right.contextSamples ?? 0);
  const toolCalls = (left.toolCalls ?? 0) + (right.toolCalls ?? 0);
  const toolFailures = (left.toolFailures ?? 0) + (right.toolFailures ?? 0);
  const humanInterventions =
    (left.humanInterventions ?? 0) + (right.humanInterventions ?? 0);
  const scopeViolations =
    (left.scopeViolations ?? 0) + (right.scopeViolations ?? 0);
  const cancellations = (left.cancellations ?? 0) + (right.cancellations ?? 0);
  const recoveries = (left.recoveries ?? 0) + (right.recoveries ?? 0);
  const pricedRequests =
    (left.pricedRequests ?? 0) + (right.pricedRequests ?? 0);
  const unpricedRequests =
    (left.unpricedRequests ?? 0) + (right.unpricedRequests ?? 0);
  const actualModelId = rightIsNewer
    ? (right.actualModelId ?? left.actualModelId)
    : (left.actualModelId ?? right.actualModelId);
  const modelRevision = rightIsNewer
    ? (right.modelRevision ?? left.modelRevision)
    : (left.modelRevision ?? right.modelRevision);
  const evidenceRegime =
    left.evidenceRegime !== undefined &&
    left.evidenceRegime === right.evidenceRegime
      ? left.evidenceRegime
      : undefined;
  const lastScreenedAt = optionalNewerTimestamp(
    left.lastScreenedAt,
    right.lastScreenedAt,
  );
  const screeningPasses =
    (left.screeningPasses ?? 0) + (right.screeningPasses ?? 0);
  const screeningFailures =
    (left.screeningFailures ?? 0) + (right.screeningFailures ?? 0);
  const unpricedVerifiedPasses =
    (left.unpricedVerifiedPasses ?? 0) + (right.unpricedVerifiedPasses ?? 0);
  return {
    ...(actualModelId !== undefined ? { actualModelId } : {}),
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    ...(cancellations > 0 ? { cancellations } : {}),
    ...(contextSamples > 0 ? { contextSamples } : {}),
    ...(contextTokensUsed > 0 ? { contextTokensUsed } : {}),
    ...(engineId !== DEFAULT_SCORECARD_ENGINE_ID ? { engineId } : {}),
    ...(evidenceRegime !== undefined ? { evidenceRegime } : {}),
    failures: left.failures + right.failures,
    ...(humanInterventions > 0 ? { humanInterventions } : {}),
    ...(lastFailureAt !== undefined ? { lastFailureAt } : {}),
    ...(lastRateLimitFailureAt !== undefined ? { lastRateLimitFailureAt } : {}),
    ...(lastScreenedAt !== undefined ? { lastScreenedAt } : {}),
    ...(lastSuccessAt !== undefined ? { lastSuccessAt } : {}),
    lastUsedAt: newerTimestamp(left.lastUsedAt, right.lastUsedAt),
    latencySamples: left.latencySamples + right.latencySamples,
    modelId: left.modelId,
    ...(modelLabel !== undefined ? { modelLabel } : {}),
    ...(modelLoadSamples > 0 ? { modelLoadSamples } : {}),
    ...(modelRevision !== undefined ? { modelRevision } : {}),
    ...(pricedRequests > 0 ? { pricedRequests } : {}),
    providerId: left.providerId,
    ...(rateLimitFailures > 0 ? { rateLimitFailures } : {}),
    ...(recoveries > 0 ? { recoveries } : {}),
    regenerations: left.regenerations + right.regenerations,
    ...(repairAttempts > 0 ? { repairAttempts } : {}),
    requests: left.requests + right.requests,
    retries: left.retries + right.retries,
    ...(scopeViolations > 0 ? { scopeViolations } : {}),
    ...(screeningFailures > 0 ? { screeningFailures } : {}),
    ...(screeningPasses > 0 ? { screeningPasses } : {}),
    successes: left.successes + right.successes,
    ...(taskComplexity !== undefined ? { taskComplexity } : {}),
    taskKind: left.taskKind,
    ...(toolCalls > 0 ? { toolCalls } : {}),
    ...(toolFailures > 0 ? { toolFailures } : {}),
    totalCostUsd: roundUsd(left.totalCostUsd + right.totalCostUsd),
    totalLatencyMs: left.totalLatencyMs + right.totalLatencyMs,
    ...(totalModelLoadLatencyMs > 0 ? { totalModelLoadLatencyMs } : {}),
    totalTokens: left.totalTokens + right.totalTokens,
    ...(transientFailureTimestamps.length > 0
      ? { transientFailureTimestamps }
      : {}),
    undos: left.undos + right.undos,
    ...(unpricedRequests > 0 ? { unpricedRequests } : {}),
    ...(unpricedVerifiedPasses > 0 ? { unpricedVerifiedPasses } : {}),
    unverifiedCompletions:
      left.unverifiedCompletions + right.unverifiedCompletions,
    verifiedFailures: left.verifiedFailures + right.verifiedFailures,
    verifiedPasses: left.verifiedPasses + right.verifiedPasses,
  };
}

function parseBucket(value: unknown): ModelScorecardBucketV1 | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const providerId = sanitiseOptionalText(
    record["providerId"],
    MAX_PROVIDER_ID_LEN,
  );
  const modelId = sanitiseOptionalText(record["modelId"], MAX_MODEL_ID_LEN);
  const taskKind = sanitiseOptionalText(record["taskKind"], MAX_TASK_KIND_LEN);
  const lastUsedAt = parseIsoTimestamp(record["lastUsedAt"]);
  if (!providerId || !modelId || !taskKind || !lastUsedAt) {
    return undefined;
  }
  const engineId = normalizeScorecardEngineId(record["engineId"]);
  const modelLabel = normaliseOptionalLabel(record["modelLabel"]);
  const taskComplexity = parseTaskComplexity(record["taskComplexity"]);
  const lastFailureAt = parseIsoTimestamp(record["lastFailureAt"]);
  const lastRateLimitFailureAt = parseIsoTimestamp(
    record["lastRateLimitFailureAt"],
  );
  const lastSuccessAt = parseIsoTimestamp(record["lastSuccessAt"]);
  const rateLimitFailures = normaliseNonNegativeInt(
    record["rateLimitFailures"],
  );
  const totalModelLoadLatencyMs =
    normaliseOptionalNonNegative(record["totalModelLoadLatencyMs"]) ?? 0;
  const modelLoadSamples = normaliseNonNegativeInt(record["modelLoadSamples"]);
  const repairAttempts = normaliseNonNegativeInt(record["repairAttempts"]);
  const contextTokensUsed = normaliseNonNegativeInt(
    record["contextTokensUsed"],
  );
  const contextSamples = normaliseNonNegativeInt(record["contextSamples"]);
  const toolCalls = normaliseNonNegativeInt(record["toolCalls"]);
  const toolFailures = normaliseNonNegativeInt(record["toolFailures"]);
  const humanInterventions = normaliseNonNegativeInt(
    record["humanInterventions"],
  );
  const scopeViolations = normaliseNonNegativeInt(record["scopeViolations"]);
  const cancellations = normaliseNonNegativeInt(record["cancellations"]);
  const recoveries = normaliseNonNegativeInt(record["recoveries"]);
  const pricedRequests = normaliseNonNegativeInt(record["pricedRequests"]);
  const unpricedRequests = normaliseNonNegativeInt(record["unpricedRequests"]);
  const actualModelId = sanitiseOptionalText(
    record["actualModelId"],
    MAX_MODEL_ID_LEN,
  );
  const evidenceRegime = sanitiseOptionalText(record["evidenceRegime"], 128);
  const modelRevision = sanitiseOptionalText(record["modelRevision"], 128);
  const lastScreenedAt = parseIsoTimestamp(record["lastScreenedAt"]);
  const screeningPasses = normaliseNonNegativeInt(record["screeningPasses"]);
  const screeningFailures = normaliseNonNegativeInt(
    record["screeningFailures"],
  );
  const unpricedVerifiedPasses = normaliseNonNegativeInt(
    record["unpricedVerifiedPasses"],
  );
  const rawTimestamps = Array.isArray(record["transientFailureTimestamps"])
    ? record["transientFailureTimestamps"]
        .map((entry) => parseIsoTimestamp(entry))
        .filter((entry): entry is string => entry !== undefined)
    : [];
  const transientFailureTimestamps =
    rawTimestamps.length > 0 ? capTimestamps(rawTimestamps) : undefined;
  return {
    ...(actualModelId !== undefined ? { actualModelId } : {}),
    cacheReadTokens: normaliseNonNegativeInt(record["cacheReadTokens"]),
    ...(cancellations > 0 ? { cancellations } : {}),
    ...(contextSamples > 0 ? { contextSamples } : {}),
    ...(contextTokensUsed > 0 ? { contextTokensUsed } : {}),
    ...(engineId !== DEFAULT_SCORECARD_ENGINE_ID ? { engineId } : {}),
    ...(evidenceRegime !== undefined ? { evidenceRegime } : {}),
    failures: normaliseNonNegativeInt(record["failures"]),
    ...(humanInterventions > 0 ? { humanInterventions } : {}),
    ...(lastFailureAt !== undefined ? { lastFailureAt } : {}),
    ...(lastRateLimitFailureAt !== undefined ? { lastRateLimitFailureAt } : {}),
    ...(lastScreenedAt !== undefined ? { lastScreenedAt } : {}),
    ...(lastSuccessAt !== undefined ? { lastSuccessAt } : {}),
    lastUsedAt,
    latencySamples: normaliseNonNegativeInt(record["latencySamples"]),
    modelId,
    ...(modelLabel !== undefined ? { modelLabel } : {}),
    ...(modelLoadSamples > 0 ? { modelLoadSamples } : {}),
    ...(modelRevision !== undefined ? { modelRevision } : {}),
    ...(pricedRequests > 0 ? { pricedRequests } : {}),
    providerId,
    ...(rateLimitFailures > 0 ? { rateLimitFailures } : {}),
    ...(recoveries > 0 ? { recoveries } : {}),
    regenerations: normaliseNonNegativeInt(record["regenerations"]),
    ...(repairAttempts > 0 ? { repairAttempts } : {}),
    requests: normaliseNonNegativeInt(record["requests"]),
    retries: normaliseNonNegativeInt(record["retries"]),
    ...(scopeViolations > 0 ? { scopeViolations } : {}),
    ...(screeningFailures > 0 ? { screeningFailures } : {}),
    ...(screeningPasses > 0 ? { screeningPasses } : {}),
    successes: normaliseNonNegativeInt(record["successes"]),
    ...(taskComplexity !== undefined ? { taskComplexity } : {}),
    taskKind,
    ...(toolCalls > 0 ? { toolCalls } : {}),
    ...(toolFailures > 0 ? { toolFailures } : {}),
    totalCostUsd: roundUsd(
      normaliseOptionalNonNegative(record["totalCostUsd"]) ?? 0,
    ),
    totalLatencyMs: normaliseOptionalNonNegative(record["totalLatencyMs"]) ?? 0,
    ...(totalModelLoadLatencyMs > 0 ? { totalModelLoadLatencyMs } : {}),
    totalTokens: normaliseNonNegativeInt(record["totalTokens"]),
    ...(transientFailureTimestamps !== undefined
      ? { transientFailureTimestamps }
      : {}),
    undos: normaliseNonNegativeInt(record["undos"]),
    ...(unpricedRequests > 0 ? { unpricedRequests } : {}),
    ...(unpricedVerifiedPasses > 0 ? { unpricedVerifiedPasses } : {}),
    unverifiedCompletions: normaliseNonNegativeInt(
      record["unverifiedCompletions"],
    ),
    verifiedFailures: normaliseNonNegativeInt(record["verifiedFailures"]),
    verifiedPasses: normaliseNonNegativeInt(record["verifiedPasses"]),
  };
}

function normaliseRequiredText(
  value: unknown,
  label: string,
  maxLength: number,
): string {
  const cleaned = sanitiseOptionalText(value, maxLength);
  if (!cleaned) {
    throw new TypeError(`Model scorecard ${label} must be non-empty text.`);
  }
  return cleaned;
}

function sanitiseOptionalText(
  value: unknown,
  maxLength: number,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = stripControlChars(value).trim().slice(0, maxLength);
  return cleaned.length > 0 ? cleaned : undefined;
}

function normaliseOptionalLabel(value: unknown): string | undefined {
  return sanitiseOptionalText(value, MAX_MODEL_LABEL_LEN);
}

function stripControlChars(value: string): string {
  return Array.from(value, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code <= 31 || code === 127 ? " " : char;
  }).join("");
}

function parseIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return new Date(parsed).toISOString();
}

function resolveEventTimestamp(value: string | undefined): string {
  if (value === undefined) return new Date().toISOString();
  const parsed = parseIsoTimestamp(value);
  if (!parsed) {
    throw new TypeError("Model scorecard timestamp is invalid.");
  }
  return parsed;
}

function compareTimestamps(left: string, right: string): number {
  const diff = Date.parse(left) - Date.parse(right);
  return diff !== 0 ? diff : left.localeCompare(right);
}

function newerTimestamp(left: string | undefined, right: string): string {
  if (!left) return right;
  return compareTimestamps(right, left) >= 0 ? right : left;
}

function normaliseOptionalNonNegative(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

function normaliseNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Number(value.toFixed(6));
}

export function championSlotKey(taskKind: string, engineId?: string): string {
  return `${taskKind}\u0000${normalizeScorecardEngineId(engineId)}`;
}

export function resolveEvidenceExpiryWindowMs(value?: number): number {
  if (value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (value !== undefined && Number.isFinite(value) && value > 0) {
    return value;
  }
  return DEFAULT_EVIDENCE_EXPIRY_WINDOW_MS;
}

export function isScorecardBucketExpired(
  bucket: Pick<ModelScorecardBucketV1, "lastUsedAt">,
  referenceNowMs: number,
  evidenceExpiryWindowMs = DEFAULT_EVIDENCE_EXPIRY_WINDOW_MS,
): boolean {
  const lastUsedMs = Date.parse(bucket.lastUsedAt);
  if (!Number.isFinite(lastUsedMs)) return true;
  if (!Number.isFinite(evidenceExpiryWindowMs)) return false;
  return referenceNowMs - lastUsedMs >= evidenceExpiryWindowMs;
}

/**
 * Drops expired buckets (and any champion slots whose underlying evidence has
 * expired) so stale historical runs never permanently lock routing.
 */
export function pruneExpiredScorecardBuckets(
  state: ModelScorecardV1,
  options?: {
    readonly evidenceExpiryWindowMs?: number;
    readonly now?: Date | string;
  },
): ModelScorecardV1 {
  const referenceNowMs = resolveSummaryReferenceMs(state, options?.now);
  const expiryMs = resolveEvidenceExpiryWindowMs(
    options?.evidenceExpiryWindowMs,
  );
  const freshBuckets = state.buckets.filter(
    (bucket) => !isScorecardBucketExpired(bucket, referenceNowMs, expiryMs),
  );
  const activeSlots = new Set(
    freshBuckets.map((bucket) =>
      bucketKey(
        bucket.providerId,
        bucket.modelId,
        bucket.taskKind,
        bucket.engineId,
        bucket.evidenceRegime,
      ),
    ),
  );
  let nextChampions: Record<string, ScorecardChampionRecordV1> | undefined;
  if (state.champions) {
    const kept: Record<string, ScorecardChampionRecordV1> = {};
    for (const [slot, champ] of Object.entries(state.champions)) {
      const bKey = bucketKey(
        champ.providerId,
        champ.modelId,
        champ.taskKind,
        champ.engineId,
        champ.evidenceRegime,
      );
      if (
        activeSlots.has(bKey) ||
        freshBuckets.some(
          (bucket) =>
            bucket.providerId === champ.providerId &&
            bucket.modelId === champ.modelId &&
            bucket.taskKind === champ.taskKind &&
            normalizeScorecardEngineId(bucket.engineId) ===
              normalizeScorecardEngineId(champ.engineId) &&
            (champ.evidenceRegime === undefined ||
              bucket.evidenceRegime === champ.evidenceRegime),
        )
      ) {
        kept[slot] = champ;
      }
    }
    if (Object.keys(kept).length > 0) {
      nextChampions = kept;
    }
  }
  return {
    buckets: freshBuckets,
    ...(nextChampions ? { champions: nextChampions } : {}),
    ...(state.decisionLog ? { decisionLog: state.decisionLog } : {}),
    ...(state.pairedTrials ? { pairedTrials: state.pairedTrials } : {}),
    ...(state.verifiedCodingObservations
      ? { verifiedCodingObservations: state.verifiedCodingObservations }
      : {}),
    ...(state.promotionHistory
      ? { promotionHistory: state.promotionHistory }
      : {}),
    ...(state.updatedAt !== undefined ? { updatedAt: state.updatedAt } : {}),
    version: MODEL_SCORECARD_VERSION,
  };
}

function effectiveVerifiedCostUsd(
  row: ModelScorecardTaskKindSummaryRowV1,
  bucket: ModelScorecardBucketV1 | undefined,
): number | undefined {
  if (row.costPerVerifiedCompletionUsd !== undefined) {
    return row.costPerVerifiedCompletionUsd;
  }
  if (
    bucket &&
    bucket.totalCostUsd === 0 &&
    (bucket.unpricedRequests ?? 0) === 0 &&
    (bucket.unpricedVerifiedPasses ?? 0) === 0 &&
    row.verifiedPasses > 0
  ) {
    return 0;
  }
  return undefined;
}

function compareChampionCandidates(
  left: {
    readonly costUsd?: number;
    readonly row: ModelScorecardTaskKindSummaryRowV1;
  },
  right: {
    readonly costUsd?: number;
    readonly row: ModelScorecardTaskKindSummaryRowV1;
  },
): number {
  const relDiff =
    right.row.confidenceAdjustedReliabilityPct -
    left.row.confidenceAdjustedReliabilityPct;
  if (relDiff !== 0) return relDiff;
  const leftCost = left.costUsd ?? Number.POSITIVE_INFINITY;
  const rightCost = right.costUsd ?? Number.POSITIVE_INFINITY;
  if (leftCost !== rightCost) return leftCost - rightCost;
  if (right.row.verifiedPasses !== left.row.verifiedPasses) {
    return right.row.verifiedPasses - left.row.verifiedPasses;
  }
  return (
    left.row.providerId.localeCompare(right.row.providerId) ||
    left.row.modelId.localeCompare(right.row.modelId)
  );
}

/**
 * Evaluates champion/challenger promotion and automatic rollback across all
 * `(taskKind, engineId)` slots using fresh, confidence-adjusted verified
 * scorecard evidence.
 */
export function evaluateChampionChallenger(
  state: ModelScorecardV1,
  options?: EvaluateChampionChallengerOptionsV1,
): ModelScorecardV1 {
  const referenceNowMs = resolveSummaryReferenceMs(state, options?.now);
  const nowIso = new Date(referenceNowMs).toISOString();
  const expiryMs = resolveEvidenceExpiryWindowMs(
    options?.evidenceExpiryWindowMs,
  );
  const minVerifiedSamples = Math.max(
    1,
    Math.floor(
      options?.minVerifiedSamples ?? DEFAULT_CHAMPION_MIN_VERIFIED_SAMPLES,
    ),
  );
  const minChampionReliabilityPct =
    options?.minChampionReliabilityPct ?? DEFAULT_CHAMPION_MIN_RELIABILITY_PCT;
  const reliabilityHysteresisMarginPct =
    options?.reliabilityHysteresisMarginPct ??
    DEFAULT_PROMOTION_RELIABILITY_HYSTERESIS_PCT;
  const costHysteresisRatio =
    options?.costHysteresisRatio ?? DEFAULT_PROMOTION_COST_HYSTERESIS_RATIO;
  const maxReliabilityDropForCostPct =
    options?.maxReliabilityDropForCostPct ??
    DEFAULT_PROMOTION_MAX_RELIABILITY_DROP_FOR_COST_PCT;
  const rollbackMinVerifiedReliabilityPct =
    options?.rollbackMinVerifiedReliabilityPct ??
    DEFAULT_ROLLBACK_MIN_VERIFIED_RELIABILITY_PCT;
  const rollbackReliabilityDropPct =
    options?.rollbackReliabilityDropPct ??
    DEFAULT_ROLLBACK_RELIABILITY_DROP_PCT;
  const rollbackCostSpikeFactor =
    options?.rollbackCostSpikeFactor ?? DEFAULT_ROLLBACK_COST_SPIKE_FACTOR;
  const rollbackMinPostSamples = Math.max(
    1,
    Math.floor(
      options?.rollbackMinPostSamples ?? DEFAULT_ROLLBACK_MIN_POST_SAMPLES,
    ),
  );

  const activeEvidenceRegime = sanitiseOptionalText(
    options?.activeEvidenceRegime,
    128,
  );
  const taskRows = summarizeModelScorecardTaskKinds(state, {
    ...(activeEvidenceRegime !== undefined ? { activeEvidenceRegime } : {}),
    evidenceExpiryWindowMs: expiryMs,
    now: nowIso,
  });

  const bucketByKey = new Map<string, ModelScorecardBucketV1>();
  for (const bucket of state.buckets) {
    if (isScorecardBucketExpired(bucket, referenceNowMs, expiryMs)) continue;
    bucketByKey.set(
      bucketKey(
        bucket.providerId,
        bucket.modelId,
        bucket.taskKind,
        bucket.engineId,
        bucket.evidenceRegime,
        bucket.modelRevision,
      ),
      bucket,
    );
  }
  const bucketForRow = (
    row: ModelScorecardTaskKindSummaryRowV1,
  ): ModelScorecardBucketV1 | undefined =>
    bucketByKey.get(
      bucketKey(
        row.providerId,
        row.modelId,
        row.taskKind,
        row.engineId,
        row.evidenceRegime,
        row.modelRevision,
      ),
    );

  const rowsBySlot = new Map<string, ModelScorecardTaskKindSummaryRowV1[]>();
  for (const row of taskRows) {
    const slot = championSlotKey(row.taskKind, row.engineId);
    const list = rowsBySlot.get(slot);
    if (list) list.push(row);
    else rowsBySlot.set(slot, [row]);
  }

  const nextChampions: Record<string, ScorecardChampionRecordV1> = {
    ...state.champions,
  };
  const appendedEvents: ScorecardPromotionEventV1[] = [];
  const appendedDecisions: AutoRoutingDecisionLogEntryV1[] = [];

  const lastRolledBackAtByRoute = new Map<string, string>();
  for (const event of state.promotionHistory ?? []) {
    if (
      event.kind === "rolled_back" &&
      event.fromProviderId &&
      event.fromModelId
    ) {
      const routeKey = `${championSlotKey(event.taskKind, event.engineId)}\u0000${event.fromProviderId}\u0000${event.fromModelId}`;
      lastRolledBackAtByRoute.set(
        routeKey,
        newerTimestamp(lastRolledBackAtByRoute.get(routeKey), event.at),
      );
    }
  }
  for (const [slotKey, champ] of Object.entries(nextChampions)) {
    if (champ.rolledBackFrom) {
      const routeKey = `${slotKey}\u0000${champ.rolledBackFrom.providerId}\u0000${champ.rolledBackFrom.modelId}`;
      lastRolledBackAtByRoute.set(
        routeKey,
        newerTimestamp(
          lastRolledBackAtByRoute.get(routeKey),
          champ.rolledBackFrom.at,
        ),
      );
    }
  }

  const allSlots = new Set<string>([
    ...rowsBySlot.keys(),
    ...Object.keys(nextChampions),
  ]);

  for (const slot of [...allSlots].sort()) {
    const slotRows = rowsBySlot.get(slot) ?? [];
    let current: ScorecardChampionRecordV1 | undefined = nextChampions[slot];

    // Expire champion if all its evidence has aged out of the freshness window.
    const matchesChampionRow = (
      row: ModelScorecardTaskKindSummaryRowV1,
      champion: ScorecardChampionRecordV1,
    ): boolean =>
      row.providerId === champion.providerId &&
      row.modelId === champion.modelId &&
      (champion.evidenceRegime !== undefined ||
      activeEvidenceRegime !== undefined
        ? row.evidenceRegime === champion.evidenceRegime
        : true);
    if (current) {
      const champRow = slotRows.find((row) =>
        matchesChampionRow(row, current!),
      );
      if (!champRow) {
        delete nextChampions[slot];
        current = undefined;
      }
    }

    // Check automatic rollback on the active champion.
    let rolledBackThisPass = false;
    if (current) {
      const champRow = slotRows.find((row) =>
        matchesChampionRow(row, current!),
      );
      const champBucket = champRow ? bucketForRow(champRow) : undefined;

      if (champRow) {
        const postPasses = Math.max(
          0,
          champRow.verifiedPasses - current.baselineVerifiedPasses,
        );
        const postFailures = Math.max(
          0,
          champRow.verifiedFailures - current.baselineVerifiedFailures,
        );
        const postTotal = postPasses + postFailures;
        const postScopeViolations = Math.max(
          0,
          champRow.scopeViolations - current.baselineScopeViolations,
        );
        const totalVerified =
          champRow.verifiedPasses + champRow.verifiedFailures;
        const overallVerifiedPct =
          totalVerified > 0
            ? (champRow.verifiedPasses / totalVerified) * 100
            : 100;
        const postVerifiedPct =
          postTotal > 0 ? (postPasses / postTotal) * 100 : 100;
        const postCostUsd = champBucket
          ? Math.max(
              0,
              roundUsd(champBucket.totalCostUsd - current.baselineTotalCostUsd),
            )
          : 0;
        const baselineCost = current.baselineCostPerVerifiedCompletionUsd;
        const overallCost = effectiveVerifiedCostUsd(champRow, champBucket);
        const postCostPerVerified =
          postPasses > 0
            ? postCostUsd / postPasses
            : postFailures >= rollbackMinPostSamples && postCostUsd > 0
              ? postCostUsd
              : undefined;

        const postRuns: (RouteAttemptOutcomeV1 & {
          readonly scopeViolation?: boolean;
        })[] = [];
        for (let i = 0; i < postPasses; i += 1) {
          postRuns.push({
            durationMs: champRow.avgLatencyMs || 1_000,
            totalSpendUsd: postPasses > 0 ? postCostUsd / postPasses : 0,
            verifiedPassed: true,
            ...(i === 0 && postScopeViolations > 0
              ? { scopeViolation: true }
              : {}),
          });
        }
        for (let i = 0; i < postFailures; i += 1) {
          postRuns.push({
            durationMs: champRow.avgLatencyMs || 1_000,
            failedSpendUsd:
              postPasses === 0 && postFailures > 0
                ? postCostUsd / postFailures
                : 0,
            totalSpendUsd:
              postPasses === 0 && postFailures > 0
                ? postCostUsd / postFailures
                : 0,
            verifiedPassed: false,
            ...(postPasses === 0 && i === 0 && postScopeViolations > 0
              ? { scopeViolation: true }
              : {}),
          });
        }
        if (postPasses === 0 && postFailures === 0 && postScopeViolations > 0) {
          postRuns.push({
            durationMs: champRow.avgLatencyMs || 1_000,
            scopeViolation: true,
            totalSpendUsd: 0,
            verifiedPassed: true,
          });
        }
        const monitorDecision = evaluatePostPromotionMonitorV1({
          baselineReliabilityPct: current.baselineReliabilityPct,
          baselineSpendPerSuccessUsd: baselineCost ?? 0,
          maxCostSpikeFactor: rollbackCostSpikeFactor,
          minPostSamples: rollbackMinPostSamples,
          modelRevisionChanged: Boolean(
            champBucket?.modelRevision &&
            current.modelRevision &&
            champBucket.modelRevision !== current.modelRevision,
          ),
          postRuns,
          rollbackReliabilityDropPct,
        });

        let rollbackReason: string | undefined;
        if (postScopeViolations > 0 || champRow.scopeViolations > 0) {
          rollbackReason = "Promoted route recorded a scope violation.";
        } else if (monitorDecision.action === "revert") {
          const firstCode = monitorDecision.reasonHistory[0]?.code;
          if (firstCode === "cost_spike") {
            rollbackReason =
              "Promoted route exceeded its baseline cost per verified completion.";
          } else if (firstCode === "scope_violation") {
            rollbackReason = "Promoted route recorded a scope violation.";
          } else {
            rollbackReason =
              "Promoted route regressed below threshold on verified failures.";
          }
        } else if (
          (postTotal >= rollbackMinPostSamples &&
            postVerifiedPct < rollbackMinVerifiedReliabilityPct) ||
          (totalVerified >= rollbackMinPostSamples &&
            (overallVerifiedPct < rollbackMinVerifiedReliabilityPct ||
              champRow.confidenceAdjustedReliabilityPct <
                current.baselineReliabilityPct - rollbackReliabilityDropPct))
        ) {
          rollbackReason =
            "Promoted route regressed below threshold on verified failures.";
        } else if (
          baselineCost !== undefined &&
          baselineCost > 0 &&
          ((postCostPerVerified !== undefined &&
            postCostPerVerified > baselineCost * rollbackCostSpikeFactor) ||
            (overallCost !== undefined &&
              overallCost > baselineCost * rollbackCostSpikeFactor))
        ) {
          rollbackReason =
            "Promoted route exceeded its baseline cost per verified completion.";
        } else if (monitorDecision.action === "recheck") {
          appendedDecisions.push({
            at: nowIso,
            decision: "recheck",
            engineId: current.engineId,
            modelId: current.modelId,
            ...(champBucket?.modelRevision
              ? { modelRevision: champBucket.modelRevision }
              : current.modelRevision
                ? { modelRevision: current.modelRevision }
                : {}),
            providerId: current.providerId,
            reason: monitorDecision.reasonHistory
              .map((entry) => entry.message)
              .join(" "),
            taskKind: current.taskKind,
          });
        }

        if (rollbackReason) {
          if (current.priorChampion) {
            const prior = current.priorChampion;
            const priorRow = slotRows.find(
              (row) =>
                row.providerId === prior.providerId &&
                row.modelId === prior.modelId,
            );
            const priorBucket = priorRow ? bucketForRow(priorRow) : undefined;
            const priorCost = priorRow
              ? effectiveVerifiedCostUsd(priorRow, priorBucket)
              : prior.baselineCostPerVerifiedCompletionUsd;
            nextChampions[slot] = {
              ...(priorCost !== undefined
                ? { baselineCostPerVerifiedCompletionUsd: priorCost }
                : {}),
              baselineReliabilityPct:
                priorRow?.confidenceAdjustedReliabilityPct ??
                prior.baselineReliabilityPct,
              baselineScopeViolations: priorRow?.scopeViolations ?? 0,
              baselineTotalCostUsd: priorBucket?.totalCostUsd ?? 0,
              baselineVerifiedFailures: priorRow?.verifiedFailures ?? 0,
              baselineVerifiedPasses: priorRow?.verifiedPasses ?? 0,
              engineId: current.engineId,
              ...(prior.evidenceRegime !== undefined
                ? { evidenceRegime: prior.evidenceRegime }
                : priorBucket?.evidenceRegime !== undefined
                  ? { evidenceRegime: priorBucket.evidenceRegime }
                  : {}),
              modelId: prior.modelId,
              ...(prior.modelRevision
                ? { modelRevision: prior.modelRevision }
                : {}),
              promotedAt: nowIso,
              providerId: prior.providerId,
              rolledBackFrom: {
                at: nowIso,
                modelId: current.modelId,
                providerId: current.providerId,
                reason: rollbackReason,
              },
              taskKind: current.taskKind,
            };
            appendedEvents.push({
              at: nowIso,
              engineId: current.engineId,
              fromModelId: current.modelId,
              fromProviderId: current.providerId,
              kind: "rolled_back",
              reason: rollbackReason,
              taskKind: current.taskKind,
              toModelId: prior.modelId,
              toProviderId: prior.providerId,
            });
            appendedDecisions.push({
              at: nowIso,
              decision: "rolled_back",
              engineId: current.engineId,
              modelId: current.modelId,
              ...(current.modelRevision
                ? { modelRevision: current.modelRevision }
                : {}),
              providerId: current.providerId,
              reason: rollbackReason,
              taskKind: current.taskKind,
            });
            rolledBackThisPass = true;
          } else {
            delete nextChampions[slot];
            current = undefined;
          }
        }
      }
    }

    if (rolledBackThisPass) continue;

    // Qualifying candidates must have enough verified samples, zero scope
    // violations, and meet the minimum confidence-adjusted reliability floor.
    const qualifying = slotRows
      .filter((row) => {
        const verifiedTotal = row.verifiedPasses + row.verifiedFailures;
        return (
          verifiedTotal >= minVerifiedSamples &&
          row.verifiedPasses > 0 &&
          row.scopeViolations === 0 &&
          row.confidenceAdjustedReliabilityPct >= minChampionReliabilityPct
        );
      })
      .map((row) => {
        const bucket = bucketForRow(row);
        return {
          bucket,
          costUsd: effectiveVerifiedCostUsd(row, bucket),
          row,
        };
      });

    if (qualifying.length === 0) continue;

    if (!current) {
      const best = [...qualifying].sort(compareChampionCandidates)[0]!;
      nextChampions[slot] = {
        ...(best.costUsd !== undefined
          ? { baselineCostPerVerifiedCompletionUsd: best.costUsd }
          : {}),
        baselineReliabilityPct: best.row.confidenceAdjustedReliabilityPct,
        baselineScopeViolations: best.row.scopeViolations,
        baselineTotalCostUsd: best.bucket?.totalCostUsd ?? 0,
        baselineVerifiedFailures: best.row.verifiedFailures,
        baselineVerifiedPasses: best.row.verifiedPasses,
        engineId: best.row.engineId,
        ...(best.bucket?.evidenceRegime !== undefined
          ? { evidenceRegime: best.bucket.evidenceRegime }
          : {}),
        modelId: best.row.modelId,
        ...(best.bucket?.modelRevision
          ? { modelRevision: best.bucket.modelRevision }
          : {}),
        promotedAt: nowIso,
        providerId: best.row.providerId,
        taskKind: best.row.taskKind,
      };
      appendedEvents.push({
        at: nowIso,
        engineId: best.row.engineId,
        kind: "initial_champion",
        reason: `Established initial champion with ${best.row.verifiedPasses} verified passes (${best.row.confidenceAdjustedReliabilityPct}% confidence-adjusted reliability).`,
        taskKind: best.row.taskKind,
        toModelId: best.row.modelId,
        toProviderId: best.row.providerId,
      });
      continue;
    }

    const champRow = slotRows.find((row) => matchesChampionRow(row, current!));
    if (!champRow) continue;
    const champBucket = bucketForRow(champRow);
    const champCost = effectiveVerifiedCostUsd(champRow, champBucket);

    const challengers = qualifying
      .filter((entry) => {
        if (
          entry.row.providerId === current!.providerId &&
          entry.row.modelId === current!.modelId
        ) {
          return false;
        }
        // Matched candidates must clear the paired policy. A cheap run on a
        // different workload must not pre-empt a trial that is still learning.
        if (
          state.pairedTrials?.some(
            (t) =>
              t.engineId === entry.row.engineId &&
              t.taskKind === entry.row.taskKind &&
              t.incumbentModelId === current!.modelId &&
              t.incumbentProviderId === current!.providerId &&
              t.challengerModelId === entry.row.modelId &&
              t.challengerProviderId === entry.row.providerId,
          )
        )
          return false;
        // Do not re-promote a previously rolled-back route unless it recorded
        // new verified successes strictly after the rollback timestamp.
        const routeKey = `${slot}\u0000${entry.row.providerId}\u0000${entry.row.modelId}`;
        const rolledBackAt = lastRolledBackAtByRoute.get(routeKey);
        if (rolledBackAt !== undefined) {
          const lastSuccessAt = entry.bucket?.lastSuccessAt;
          if (
            !lastSuccessAt ||
            compareTimestamps(lastSuccessAt, rolledBackAt) <= 0
          ) {
            return false;
          }
        }
        const reliabilityDelta =
          entry.row.confidenceAdjustedReliabilityPct -
          champRow.confidenceAdjustedReliabilityPct;
        const clearsReliabilityMargin =
          reliabilityDelta >= reliabilityHysteresisMarginPct;
        const clearsCostMargin =
          entry.costUsd !== undefined &&
          champCost !== undefined &&
          champCost > 0 &&
          reliabilityDelta >= -maxReliabilityDropForCostPct &&
          entry.costUsd <= champCost * (1 - costHysteresisRatio);
        return clearsReliabilityMargin || clearsCostMargin;
      })
      .sort(compareChampionCandidates);

    const winner = challengers[0];
    if (!winner) continue;

    const reliabilityDelta =
      winner.row.confidenceAdjustedReliabilityPct -
      champRow.confidenceAdjustedReliabilityPct;
    const reason =
      reliabilityDelta >= reliabilityHysteresisMarginPct
        ? `Promoted challenger with higher confidence-adjusted reliability (${winner.row.confidenceAdjustedReliabilityPct}% vs ${champRow.confidenceAdjustedReliabilityPct}%).`
        : `Promoted challenger with lower cost per verified completion ($${winner.costUsd?.toFixed(4)} vs $${champCost?.toFixed(4)}) at comparable reliability (${winner.row.confidenceAdjustedReliabilityPct}%).`;

    nextChampions[slot] = {
      ...(winner.costUsd !== undefined
        ? { baselineCostPerVerifiedCompletionUsd: winner.costUsd }
        : {}),
      baselineReliabilityPct: winner.row.confidenceAdjustedReliabilityPct,
      baselineScopeViolations: winner.row.scopeViolations,
      baselineTotalCostUsd: winner.bucket?.totalCostUsd ?? 0,
      baselineVerifiedFailures: winner.row.verifiedFailures,
      baselineVerifiedPasses: winner.row.verifiedPasses,
      engineId: winner.row.engineId,
      ...(winner.bucket?.evidenceRegime !== undefined
        ? { evidenceRegime: winner.bucket.evidenceRegime }
        : {}),
      modelId: winner.row.modelId,
      ...(winner.bucket?.modelRevision
        ? { modelRevision: winner.bucket.modelRevision }
        : {}),
      priorChampion: {
        ...(champCost !== undefined
          ? { baselineCostPerVerifiedCompletionUsd: champCost }
          : {}),
        baselineReliabilityPct: champRow.confidenceAdjustedReliabilityPct,
        ...(current.evidenceRegime !== undefined
          ? { evidenceRegime: current.evidenceRegime }
          : {}),
        modelId: current.modelId,
        ...(current.modelRevision
          ? { modelRevision: current.modelRevision }
          : {}),
        promotedAt: current.promotedAt,
        providerId: current.providerId,
      },
      promotedAt: nowIso,
      providerId: winner.row.providerId,
      taskKind: winner.row.taskKind,
    };
    appendedEvents.push({
      at: nowIso,
      engineId: winner.row.engineId,
      fromModelId: current.modelId,
      fromProviderId: current.providerId,
      kind: "promoted",
      reason,
      taskKind: winner.row.taskKind,
      toModelId: winner.row.modelId,
      toProviderId: winner.row.providerId,
    });
    appendedDecisions.push({
      at: nowIso,
      decision: "promoted",
      engineId: winner.row.engineId,
      ...(winner.bucket?.evidenceRegime !== undefined
        ? { evidenceRegime: winner.bucket.evidenceRegime }
        : {}),
      modelId: winner.row.modelId,
      ...(winner.bucket?.modelRevision
        ? { modelRevision: winner.bucket.modelRevision }
        : {}),
      providerId: winner.row.providerId,
      reason,
      taskKind: winner.row.taskKind,
    });
  }

  const nextHistory = [
    ...(state.promotionHistory ?? []),
    ...appendedEvents,
  ].slice(-MAX_PROMOTION_HISTORY_EVENTS);
  const nextDecisionLog = [
    ...(state.decisionLog ?? []),
    ...appendedDecisions,
  ].slice(-MAX_ROUTING_DECISION_LOG_ENTRIES);

  return {
    buckets: state.buckets,
    ...(Object.keys(nextChampions).length > 0
      ? { champions: nextChampions }
      : {}),
    ...(nextDecisionLog.length > 0 ? { decisionLog: nextDecisionLog } : {}),
    ...(state.pairedTrials ? { pairedTrials: state.pairedTrials } : {}),
    ...(state.verifiedCodingObservations
      ? { verifiedCodingObservations: state.verifiedCodingObservations }
      : {}),
    ...(nextHistory.length > 0 ? { promotionHistory: nextHistory } : {}),
    ...(state.updatedAt !== undefined ? { updatedAt: state.updatedAt } : {}),
    version: MODEL_SCORECARD_VERSION,
  };
}

function parseChampionsMap(
  value: unknown,
): Readonly<Record<string, ScorecardChampionRecordV1>> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const result: Record<string, ScorecardChampionRecordV1> = {};
  for (const [, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const providerId = sanitiseOptionalText(
      rec["providerId"],
      MAX_PROVIDER_ID_LEN,
    );
    const modelId = sanitiseOptionalText(rec["modelId"], MAX_MODEL_ID_LEN);
    const taskKind = sanitiseOptionalText(rec["taskKind"], MAX_TASK_KIND_LEN);
    const promotedAt = parseIsoTimestamp(rec["promotedAt"]);
    const engineId = normalizeScorecardEngineId(rec["engineId"]);
    const baselineReliabilityPct = normaliseOptionalNonNegative(
      rec["baselineReliabilityPct"],
    );
    if (
      !providerId ||
      !modelId ||
      !taskKind ||
      !promotedAt ||
      baselineReliabilityPct === undefined
    ) {
      continue;
    }
    const baselineCost = normaliseOptionalNonNegative(
      rec["baselineCostPerVerifiedCompletionUsd"],
    );
    const rawPrior = rec["priorChampion"];
    let priorChampion: ScorecardChampionPriorV1 | undefined;
    if (
      typeof rawPrior === "object" &&
      rawPrior !== null &&
      !Array.isArray(rawPrior)
    ) {
      const p = rawPrior as Record<string, unknown>;
      const pProvider = sanitiseOptionalText(
        p["providerId"],
        MAX_PROVIDER_ID_LEN,
      );
      const pModel = sanitiseOptionalText(p["modelId"], MAX_MODEL_ID_LEN);
      const pModelRevision = sanitiseOptionalText(p["modelRevision"], 128);
      const pPromotedAt = parseIsoTimestamp(p["promotedAt"]);
      const pRel = normaliseOptionalNonNegative(p["baselineReliabilityPct"]);
      if (pProvider && pModel && pPromotedAt && pRel !== undefined) {
        const pCost = normaliseOptionalNonNegative(
          p["baselineCostPerVerifiedCompletionUsd"],
        );
        const pEvidenceRegime = sanitiseOptionalText(p["evidenceRegime"], 128);
        priorChampion = {
          ...(pCost !== undefined
            ? { baselineCostPerVerifiedCompletionUsd: pCost }
            : {}),
          baselineReliabilityPct: pRel,
          ...(pEvidenceRegime !== undefined
            ? { evidenceRegime: pEvidenceRegime }
            : {}),
          modelId: pModel,
          ...(pModelRevision !== undefined
            ? { modelRevision: pModelRevision }
            : {}),
          promotedAt: pPromotedAt,
          providerId: pProvider,
        };
      }
    }
    const evidenceRegime = sanitiseOptionalText(rec["evidenceRegime"], 128);
    const modelRevision = sanitiseOptionalText(rec["modelRevision"], 128);
    const rawRollback = rec["rolledBackFrom"];
    let rolledBackFrom: ScorecardChampionRollbackInfoV1 | undefined;
    if (
      typeof rawRollback === "object" &&
      rawRollback !== null &&
      !Array.isArray(rawRollback)
    ) {
      const r = rawRollback as Record<string, unknown>;
      const rProvider = sanitiseOptionalText(
        r["providerId"],
        MAX_PROVIDER_ID_LEN,
      );
      const rModel = sanitiseOptionalText(r["modelId"], MAX_MODEL_ID_LEN);
      const rAt = parseIsoTimestamp(r["at"]);
      const rReason = sanitiseOptionalText(r["reason"], 240);
      if (rProvider && rModel && rAt && rReason) {
        rolledBackFrom = {
          at: rAt,
          modelId: rModel,
          providerId: rProvider,
          reason: rReason,
        };
      }
    }
    const slot = championSlotKey(taskKind, engineId);
    result[slot] = {
      ...(baselineCost !== undefined
        ? { baselineCostPerVerifiedCompletionUsd: baselineCost }
        : {}),
      baselineReliabilityPct,
      baselineScopeViolations: normaliseNonNegativeInt(
        rec["baselineScopeViolations"],
      ),
      baselineTotalCostUsd: roundUsd(
        normaliseOptionalNonNegative(rec["baselineTotalCostUsd"]) ?? 0,
      ),
      baselineVerifiedFailures: normaliseNonNegativeInt(
        rec["baselineVerifiedFailures"],
      ),
      baselineVerifiedPasses: normaliseNonNegativeInt(
        rec["baselineVerifiedPasses"],
      ),
      engineId,
      ...(evidenceRegime !== undefined ? { evidenceRegime } : {}),
      modelId,
      ...(modelRevision !== undefined ? { modelRevision } : {}),
      ...(priorChampion ? { priorChampion } : {}),
      promotedAt,
      providerId,
      ...(rolledBackFrom ? { rolledBackFrom } : {}),
      taskKind,
    };
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function parsePromotionHistory(
  value: unknown,
): readonly ScorecardPromotionEventV1[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const events: ScorecardPromotionEventV1[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const kind = rec["kind"];
    if (
      kind !== "initial_champion" &&
      kind !== "promoted" &&
      kind !== "rolled_back"
    ) {
      continue;
    }
    const at = parseIsoTimestamp(rec["at"]);
    const taskKind = sanitiseOptionalText(rec["taskKind"], MAX_TASK_KIND_LEN);
    const toProviderId = sanitiseOptionalText(
      rec["toProviderId"],
      MAX_PROVIDER_ID_LEN,
    );
    const toModelId = sanitiseOptionalText(rec["toModelId"], MAX_MODEL_ID_LEN);
    const reason = sanitiseOptionalText(rec["reason"], 300);
    if (!at || !taskKind || !toProviderId || !toModelId || !reason) continue;
    const fromProviderId = sanitiseOptionalText(
      rec["fromProviderId"],
      MAX_PROVIDER_ID_LEN,
    );
    const fromModelId = sanitiseOptionalText(
      rec["fromModelId"],
      MAX_MODEL_ID_LEN,
    );
    events.push({
      at,
      engineId: normalizeScorecardEngineId(rec["engineId"]),
      ...(fromModelId ? { fromModelId } : {}),
      ...(fromProviderId ? { fromProviderId } : {}),
      kind,
      reason,
      taskKind,
      toModelId,
      toProviderId,
    });
  }
  return events.length > 0
    ? events.slice(-MAX_PROMOTION_HISTORY_EVENTS)
    : undefined;
}

export interface RecordPairedTrialOutcomeInputV1 {
  readonly at?: string;
  readonly caseOutcome: PairedBenchmarkCaseV1;
  readonly challengerModelId: string;
  readonly challengerModelRevision?: string;
  readonly challengerProviderId: string;
  readonly engineId?: string;
  readonly evidenceRegime?: string;
  readonly incumbentModelId: string;
  readonly incumbentModelRevision?: string;
  readonly incumbentProviderId: string;
  readonly taskKind: string;
}

export interface EvaluatePairedPromotionSlotInputV1 {
  readonly at?: string;
  readonly challengerModelId: string;
  readonly challengerModelRevision?: string;
  readonly challengerProviderId: string;
  readonly engineId?: string;
  readonly evidenceRegime?: string;
  readonly incumbentModelId: string;
  readonly incumbentModelRevision?: string;
  readonly incumbentProviderId: string;
  readonly options?: PairedPromotionOptionsV1;
  readonly qualification?: AutoPromotionQualificationInputV1;
  readonly taskKind: string;
}

export interface EvaluatePairedPromotionSlotResultV1 {
  readonly evaluation?: PairedAutoPromotionEvaluationV1;
  readonly qualification?: AutoPromotionQualificationResultV1;
  readonly qualified: boolean;
  readonly state: ModelScorecardV1;
}

export interface EvaluatePostPromotionSlotInputV1 {
  readonly at?: string;
  readonly engineId?: string;
  readonly monitorInput: PostPromotionMonitorInputV1;
  readonly taskKind: string;
}

const VALID_DECISION_KINDS = new Set<string>([
  "extend_trial",
  "keep_champion",
  "keep_incumbent",
  "promoted",
  "qualified",
  "recheck",
  "rejected",
  "rolled_back",
  "routed",
]);

function appendDecisionLog(
  existing: readonly AutoRoutingDecisionLogEntryV1[] | undefined,
  entry: AutoRoutingDecisionLogEntryV1,
): readonly AutoRoutingDecisionLogEntryV1[] {
  return [...(existing ?? []), entry].slice(-MAX_ROUTING_DECISION_LOG_ENTRIES);
}

function pairedTrialSlotKey(input: {
  readonly challengerModelId: string;
  readonly challengerProviderId: string;
  readonly engineId: string;
  readonly evidenceRegime?: string;
  readonly incumbentModelId: string;
  readonly incumbentProviderId: string;
  readonly taskKind: string;
}): string {
  return [
    input.taskKind,
    input.engineId,
    input.incumbentProviderId,
    input.incumbentModelId,
    input.challengerProviderId,
    input.challengerModelId,
    sanitiseOptionalText(input.evidenceRegime, 128) ?? "",
  ].join("\u0000");
}

export function recordRoutingDecision(
  state: ModelScorecardV1,
  input: Omit<AutoRoutingDecisionLogEntryV1, "at" | "engineId"> & {
    readonly at?: string;
    readonly engineId?: string;
  },
): {
  readonly entry: AutoRoutingDecisionLogEntryV1;
  readonly state: ModelScorecardV1;
} {
  const at = resolveEventTimestamp(input.at);
  const engineId = normalizeScorecardEngineId(input.engineId);
  const modelRevision = sanitiseOptionalText(input.modelRevision, 128);
  const role = sanitiseOptionalText(input.role, 64);
  const entry: AutoRoutingDecisionLogEntryV1 = {
    at,
    decision: VALID_DECISION_KINDS.has(input.decision)
      ? input.decision
      : "routed",
    engineId,
    modelId: normaliseRequiredText(input.modelId, "modelId", MAX_MODEL_ID_LEN),
    ...(modelRevision !== undefined ? { modelRevision } : {}),
    providerId: normaliseRequiredText(
      input.providerId,
      "providerId",
      MAX_PROVIDER_ID_LEN,
    ),
    reason:
      sanitiseOptionalText(input.reason, 400) ??
      "Updated Auto routing selection.",
    ...(role !== undefined ? { role } : {}),
    taskKind: normaliseRequiredText(
      input.taskKind,
      "taskKind",
      MAX_TASK_KIND_LEN,
    ),
  };
  return {
    entry,
    state: {
      buckets: state.buckets,
      ...(state.champions ? { champions: state.champions } : {}),
      decisionLog: appendDecisionLog(state.decisionLog, entry),
      ...(state.pairedTrials ? { pairedTrials: state.pairedTrials } : {}),
      ...(state.verifiedCodingObservations
        ? { verifiedCodingObservations: state.verifiedCodingObservations }
        : {}),
      ...(state.promotionHistory
        ? { promotionHistory: state.promotionHistory }
        : {}),
      updatedAt: newerTimestamp(state.updatedAt, at),
      version: MODEL_SCORECARD_VERSION,
    },
  };
}

// Keep the first independent outcome per route and task. A repeated retry
// cannot replace an earlier failure, inflate N or manufacture another batch.
function collectVerifiedCodingPair(
  state: ModelScorecardV1,
  input: ModelScorecardVerifiedTaskOutcomeInputV1,
  at: string,
): ModelScorecardV1 {
  const entry = parseVerifiedObservations([
    { ...input, at, caseId: input.matchedCaseId },
  ])[0];
  if (!entry) return state;
  const observations = (state.verifiedCodingObservations ?? []).filter((o) => {
    const age = Date.parse(at) - Date.parse(o.at);
    return age >= 0 && age <= DEFAULT_EVIDENCE_EXPIRY_WINDOW_MS;
  });
  const same = (
    a: { modelId: string; providerId: string; modelRevision?: string },
    b: { modelId: string; providerId: string; modelRevision?: string },
  ) =>
    a.modelId === b.modelId &&
    a.providerId === b.providerId &&
    a.modelRevision === b.modelRevision;
  if (
    observations.some(
      (o) =>
        o.caseId === entry.caseId &&
        o.evidenceRegime === entry.evidenceRegime &&
        same(o, entry),
    )
  )
    return state;
  const champion = state.champions?.[championSlotKey("coding", "native")];
  const next = {
    ...state,
    verifiedCodingObservations: [...observations, entry].slice(-240),
  };
  if (!champion) return next;
  let result: ModelScorecardV1 = next;
  for (const other of observations) {
    if (
      other.caseId !== entry.caseId ||
      (entry.providerId === other.providerId &&
        entry.modelId === other.modelId) ||
      other.evidenceRegime !== entry.evidenceRegime ||
      (!same(entry, champion) && !same(other, champion))
    )
      continue;
    if (
      champion.evidenceRegime !== undefined &&
      entry.evidenceRegime !== champion.evidenceRegime
    ) {
      continue;
    }
    const [inc, chal] = same(entry, champion) ? [entry, other] : [other, entry];
    result = recordPairedTrialOutcome(result, {
      at,
      taskKind: "coding",
      engineId: "native",
      ...(entry.evidenceRegime !== undefined
        ? { evidenceRegime: entry.evidenceRegime }
        : {}),
      ...(inc.modelRevision
        ? { incumbentModelRevision: inc.modelRevision }
        : {}),
      ...(chal.modelRevision
        ? { challengerModelRevision: chal.modelRevision }
        : {}),
      incumbentProviderId: inc.providerId,
      incumbentModelId: inc.modelId,
      challengerProviderId: chal.providerId,
      challengerModelId: chal.modelId,
      caseOutcome: {
        caseId: entry.caseId,
        batchId: at.slice(0, 10),
        incumbentPassed: inc.passed,
        incumbentSpendUsd: inc.costUsd,
        incumbentDurationMs: inc.latencyMs,
        challengerPassed: chal.passed,
        challengerSpendUsd: chal.costUsd,
        challengerDurationMs: chal.latencyMs,
      },
    });
  }
  return result;
}

export function recordPairedTrialOutcome(
  state: ModelScorecardV1,
  input: RecordPairedTrialOutcomeInputV1,
): ModelScorecardV1 {
  const at = resolveEventTimestamp(input.at);
  const taskKind = normaliseRequiredText(
    input.taskKind,
    "taskKind",
    MAX_TASK_KIND_LEN,
  );
  const engineId = normalizeScorecardEngineId(input.engineId);
  const incumbentProviderId = normaliseRequiredText(
    input.incumbentProviderId,
    "incumbentProviderId",
    MAX_PROVIDER_ID_LEN,
  );
  const incumbentModelId = normaliseRequiredText(
    input.incumbentModelId,
    "incumbentModelId",
    MAX_MODEL_ID_LEN,
  );
  const challengerProviderId = normaliseRequiredText(
    input.challengerProviderId,
    "challengerProviderId",
    MAX_PROVIDER_ID_LEN,
  );
  const challengerModelId = normaliseRequiredText(
    input.challengerModelId,
    "challengerModelId",
    MAX_MODEL_ID_LEN,
  );
  const incumbentModelRevision = sanitiseOptionalText(
    input.incumbentModelRevision ?? input.caseOutcome.incumbentModelRevision,
    128,
  );
  const challengerModelRevision = sanitiseOptionalText(
    input.challengerModelRevision ?? input.caseOutcome.challengerModelRevision,
    128,
  );
  const evidenceRegime = sanitiseOptionalText(input.evidenceRegime, 128);
  const key = pairedTrialSlotKey({
    challengerModelId,
    challengerProviderId,
    engineId,
    ...(evidenceRegime !== undefined ? { evidenceRegime } : {}),
    incumbentModelId,
    incumbentProviderId,
    taskKind,
  });

  const existingTrials = state.pairedTrials ?? [];
  const existingSlot = existingTrials.find(
    (entry) => pairedTrialSlotKey(entry) === key,
  );
  const changedRevision =
    (incumbentModelRevision &&
      incumbentModelRevision !== existingSlot?.incumbentModelRevision) ||
    (challengerModelRevision &&
      challengerModelRevision !== existingSlot?.challengerModelRevision);
  const previousCases = changedRevision ? [] : (existingSlot?.cases ?? []);
  const nextCases = [...previousCases, input.caseOutcome].slice(
    -MAX_PAIRED_TRIAL_CASES_PER_SLOT,
  );
  const updatedBucket: ScorecardPairedTrialBucketV1 = {
    cases: nextCases,
    challengerModelId,
    ...(challengerModelRevision !== undefined
      ? { challengerModelRevision }
      : existingSlot?.challengerModelRevision !== undefined
        ? { challengerModelRevision: existingSlot.challengerModelRevision }
        : {}),
    challengerProviderId,
    engineId,
    ...(evidenceRegime !== undefined ? { evidenceRegime } : {}),
    incumbentModelId,
    ...(incumbentModelRevision !== undefined
      ? { incumbentModelRevision }
      : existingSlot?.incumbentModelRevision !== undefined
        ? { incumbentModelRevision: existingSlot.incumbentModelRevision }
        : {}),
    incumbentProviderId,
    taskKind,
    updatedAt: newerTimestamp(existingSlot?.updatedAt, at),
  };
  const nextTrials = [
    ...existingTrials.filter((entry) => pairedTrialSlotKey(entry) !== key),
    updatedBucket,
  ]
    .sort((left, right) => compareTimestamps(right.updatedAt, left.updatedAt))
    .slice(0, MAX_PAIRED_TRIAL_SLOTS);

  return {
    buckets: state.buckets,
    ...(state.champions ? { champions: state.champions } : {}),
    ...(state.decisionLog ? { decisionLog: state.decisionLog } : {}),
    pairedTrials: nextTrials,
    ...(state.verifiedCodingObservations
      ? { verifiedCodingObservations: state.verifiedCodingObservations }
      : {}),
    ...(state.promotionHistory
      ? { promotionHistory: state.promotionHistory }
      : {}),
    updatedAt: newerTimestamp(state.updatedAt, at),
    version: MODEL_SCORECARD_VERSION,
  };
}

export function evaluatePairedPromotionForSlot(
  state: ModelScorecardV1,
  input: EvaluatePairedPromotionSlotInputV1,
): EvaluatePairedPromotionSlotResultV1 {
  const at = resolveEventTimestamp(input.at);
  const taskKind = normaliseRequiredText(
    input.taskKind,
    "taskKind",
    MAX_TASK_KIND_LEN,
  );
  const engineId = normalizeScorecardEngineId(input.engineId);
  const incumbentProviderId = normaliseRequiredText(
    input.incumbentProviderId,
    "incumbentProviderId",
    MAX_PROVIDER_ID_LEN,
  );
  const incumbentModelId = normaliseRequiredText(
    input.incumbentModelId,
    "incumbentModelId",
    MAX_MODEL_ID_LEN,
  );
  const challengerProviderId = normaliseRequiredText(
    input.challengerProviderId,
    "challengerProviderId",
    MAX_PROVIDER_ID_LEN,
  );
  const challengerModelId = normaliseRequiredText(
    input.challengerModelId,
    "challengerModelId",
    MAX_MODEL_ID_LEN,
  );
  const evidenceRegime = sanitiseOptionalText(input.evidenceRegime, 128);
  const key = pairedTrialSlotKey({
    challengerModelId,
    challengerProviderId,
    engineId,
    ...(evidenceRegime !== undefined ? { evidenceRegime } : {}),
    incumbentModelId,
    incumbentProviderId,
    taskKind,
  });
  const trials = state.pairedTrials ?? [];
  const trial = trials.find((entry) => pairedTrialSlotKey(entry) === key);
  const challengerRevision = sanitiseOptionalText(
    input.challengerModelRevision ?? trial?.challengerModelRevision,
    128,
  );
  const incumbentRevision = sanitiseOptionalText(
    input.incumbentModelRevision ?? trial?.incumbentModelRevision,
    128,
  );

  let nextDecisionLog = state.decisionLog;
  let qualification: AutoPromotionQualificationResultV1 | undefined;
  if (input.qualification) {
    qualification = qualifyAutoPromotionCandidate(input.qualification);
    nextDecisionLog = appendDecisionLog(nextDecisionLog, {
      at,
      decision: qualification.qualified ? "qualified" : "rejected",
      engineId,
      modelId: challengerModelId,
      ...(challengerRevision !== undefined
        ? { modelRevision: challengerRevision }
        : {}),
      providerId: challengerProviderId,
      reason: qualification.reason,
      taskKind,
    });
    if (!qualification.qualified) {
      return {
        qualification,
        qualified: false,
        state: {
          buckets: state.buckets,
          ...(state.champions ? { champions: state.champions } : {}),
          ...(nextDecisionLog ? { decisionLog: nextDecisionLog } : {}),
          ...(state.pairedTrials ? { pairedTrials: state.pairedTrials } : {}),
          ...(state.verifiedCodingObservations
            ? { verifiedCodingObservations: state.verifiedCodingObservations }
            : {}),
          ...(state.promotionHistory
            ? { promotionHistory: state.promotionHistory }
            : {}),
          updatedAt: newerTimestamp(state.updatedAt, at),
          version: MODEL_SCORECARD_VERSION,
        },
      };
    }
  }

  const current = state.champions?.[championSlotKey(taskKind, engineId)];
  const alreadyChampion =
    current?.modelId === challengerModelId &&
    current.providerId === challengerProviderId;
  if (
    trial?.lastDecision === "promote" ||
    (current &&
      !alreadyChampion &&
      (current.modelId !== incumbentModelId ||
        current.providerId !== incumbentProviderId)) ||
    (trial &&
      (trial.challengerModelRevision !== challengerRevision ||
        trial.incumbentModelRevision !== incumbentRevision))
  ) {
    return { qualified: false, state };
  }
  const freshCases =
    trial?.cases.filter((c) => {
      if (!/^\d{4}-\d{2}-\d{2}$/u.test(c.batchId)) return true;
      const age = Date.parse(at) - Date.parse(c.batchId);
      return age >= 0 && age < DEFAULT_EVIDENCE_EXPIRY_WINDOW_MS;
    }) ?? [];
  const evaluation = evaluatePairedAutoPromotionV1(freshCases, {
    taskLabel: taskKind,
    ...input.options,
  });
  const nextTrials = trial
    ? trials.map((entry) =>
        pairedTrialSlotKey(entry) === key
          ? {
              ...entry,
              lastDecision: evaluation.decision,
              lastReason: evaluation.reason,
              updatedAt: at,
            }
          : entry,
      )
    : trials;

  const logDecisionKind: AutoRoutingDecisionKindV1 =
    evaluation.decision === "promote"
      ? "promoted"
      : evaluation.decision === "extend_trial"
        ? "extend_trial"
        : "keep_incumbent";
  nextDecisionLog = appendDecisionLog(nextDecisionLog, {
    at,
    decision: logDecisionKind,
    engineId,
    modelId:
      evaluation.decision === "promote" ? challengerModelId : incumbentModelId,
    ...(evaluation.decision === "promote" && challengerRevision
      ? { modelRevision: challengerRevision }
      : evaluation.decision !== "promote" && incumbentRevision
        ? { modelRevision: incumbentRevision }
        : {}),
    providerId:
      evaluation.decision === "promote"
        ? challengerProviderId
        : incumbentProviderId,
    reason: evaluation.reason,
    taskKind,
  });

  const nextChampions: Record<string, ScorecardChampionRecordV1> = {
    ...state.champions,
  };
  let nextHistory = state.promotionHistory ?? [];

  // A paired confirmation can corroborate an already selected route. Do
  // not reset its rollback history or turn it into its own prior champion.
  const canRecordChampion =
    evaluation.decision === "promote" &&
    !alreadyChampion &&
    evaluation.challengerMetrics.verifiedPasses > 0 &&
    evaluation.challengerMetrics.verifiedPassRatePct >=
      (input.options?.minReliabilityPct ??
        DEFAULT_PAIRED_MIN_RELIABILITY_PCT) &&
    evaluation.challengerMetrics.spendPerVerifiedSuccessUsd !== null;
  if (canRecordChampion) {
    const slot = championSlotKey(taskKind, engineId);
    const currentChamp = nextChampions[slot];
    const observed = state.buckets.find(
      (b) =>
        b.providerId === challengerProviderId &&
        b.modelId === challengerModelId &&
        b.taskKind === taskKind &&
        normalizeScorecardEngineId(b.engineId) === engineId &&
        (evidenceRegime === undefined || b.evidenceRegime === evidenceRegime) &&
        (challengerRevision === undefined ||
          b.modelRevision === challengerRevision),
    );
    const promotedEvidenceRegime = evidenceRegime ?? observed?.evidenceRegime;
    nextChampions[slot] = {
      ...(evaluation.challengerMetrics.spendPerVerifiedSuccessUsd !== null
        ? {
            baselineCostPerVerifiedCompletionUsd:
              evaluation.challengerMetrics.spendPerVerifiedSuccessUsd,
          }
        : {}),
      baselineReliabilityPct: evaluation.challengerMetrics.verifiedPassRatePct,
      baselineScopeViolations: observed?.scopeViolations ?? 0,
      baselineTotalCostUsd:
        observed?.totalCostUsd ?? evaluation.challengerMetrics.totalSpendUsd,
      baselineVerifiedFailures:
        observed?.verifiedFailures ?? evaluation.challengerMetrics.failedCount,
      baselineVerifiedPasses:
        observed?.verifiedPasses ?? evaluation.challengerMetrics.verifiedPasses,
      engineId,
      ...(promotedEvidenceRegime !== undefined
        ? { evidenceRegime: promotedEvidenceRegime }
        : {}),
      modelId: challengerModelId,
      ...(challengerRevision !== undefined
        ? { modelRevision: challengerRevision }
        : {}),
      priorChampion: {
        ...(evaluation.incumbentMetrics.spendPerVerifiedSuccessUsd !== null
          ? {
              baselineCostPerVerifiedCompletionUsd:
                evaluation.incumbentMetrics.spendPerVerifiedSuccessUsd,
            }
          : currentChamp?.baselineCostPerVerifiedCompletionUsd !== undefined
            ? {
                baselineCostPerVerifiedCompletionUsd:
                  currentChamp.baselineCostPerVerifiedCompletionUsd,
              }
            : {}),
        baselineReliabilityPct:
          currentChamp?.baselineReliabilityPct ??
          evaluation.incumbentMetrics.verifiedPassRatePct,
        ...(currentChamp?.evidenceRegime !== undefined
          ? { evidenceRegime: currentChamp.evidenceRegime }
          : {}),
        modelId: incumbentModelId,
        ...(incumbentRevision !== undefined
          ? { modelRevision: incumbentRevision }
          : currentChamp?.modelRevision !== undefined
            ? { modelRevision: currentChamp.modelRevision }
            : {}),
        promotedAt: currentChamp?.promotedAt ?? at,
        providerId: incumbentProviderId,
      },
      promotedAt: at,
      providerId: challengerProviderId,
      taskKind,
    };
    nextHistory = [
      ...nextHistory,
      {
        at,
        engineId,
        fromModelId: incumbentModelId,
        fromProviderId: incumbentProviderId,
        kind: "promoted" as const,
        reason: evaluation.reason,
        taskKind,
        toModelId: challengerModelId,
        toProviderId: challengerProviderId,
      },
    ].slice(-MAX_PROMOTION_HISTORY_EVENTS);
  }

  return {
    evaluation,
    ...(qualification ? { qualification } : {}),
    qualified: true,
    state: {
      buckets: state.buckets,
      ...(Object.keys(nextChampions).length > 0
        ? { champions: nextChampions }
        : {}),
      ...(nextDecisionLog ? { decisionLog: nextDecisionLog } : {}),
      ...(nextTrials.length > 0 ? { pairedTrials: nextTrials } : {}),
      ...(state.verifiedCodingObservations
        ? { verifiedCodingObservations: state.verifiedCodingObservations }
        : {}),
      ...(nextHistory.length > 0 ? { promotionHistory: nextHistory } : {}),
      updatedAt: newerTimestamp(state.updatedAt, at),
      version: MODEL_SCORECARD_VERSION,
    },
  };
}

export function evaluatePostPromotionForSlot(
  state: ModelScorecardV1,
  input: EvaluatePostPromotionSlotInputV1,
): {
  readonly decision: PostPromotionMonitorDecisionV1;
  readonly state: ModelScorecardV1;
} {
  const at = resolveEventTimestamp(input.at);
  const taskKind = normaliseRequiredText(
    input.taskKind,
    "taskKind",
    MAX_TASK_KIND_LEN,
  );
  const engineId = normalizeScorecardEngineId(input.engineId);
  const slot = championSlotKey(taskKind, engineId);
  const decision = evaluatePostPromotionMonitorV1(input.monitorInput);
  const reasonText = decision.reasonHistory
    .map((item) => item.message)
    .join(" ");

  const nextChampions: Record<string, ScorecardChampionRecordV1> = {
    ...state.champions,
  };
  const current = nextChampions[slot];
  let nextHistory = state.promotionHistory ?? [];
  let nextDecisionLog = state.decisionLog;

  if (current) {
    if (decision.action === "revert") {
      if (current.priorChampion) {
        const prior = current.priorChampion;
        nextChampions[slot] = {
          ...(prior.baselineCostPerVerifiedCompletionUsd !== undefined
            ? {
                baselineCostPerVerifiedCompletionUsd:
                  prior.baselineCostPerVerifiedCompletionUsd,
              }
            : {}),
          baselineReliabilityPct: prior.baselineReliabilityPct,
          baselineScopeViolations: 0,
          baselineTotalCostUsd: 0,
          baselineVerifiedFailures: 0,
          baselineVerifiedPasses: 0,
          engineId,
          ...(prior.evidenceRegime !== undefined
            ? { evidenceRegime: prior.evidenceRegime }
            : {}),
          modelId: prior.modelId,
          ...(prior.modelRevision !== undefined
            ? { modelRevision: prior.modelRevision }
            : {}),
          promotedAt: at,
          providerId: prior.providerId,
          rolledBackFrom: {
            at,
            modelId: current.modelId,
            providerId: current.providerId,
            reason: reasonText,
          },
          taskKind,
        };
        nextHistory = [
          ...nextHistory,
          {
            at,
            engineId,
            fromModelId: current.modelId,
            fromProviderId: current.providerId,
            kind: "rolled_back" as const,
            reason: reasonText,
            taskKind,
            toModelId: prior.modelId,
            toProviderId: prior.providerId,
          },
        ].slice(-MAX_PROMOTION_HISTORY_EVENTS);
      } else {
        delete nextChampions[slot];
      }
      nextDecisionLog = appendDecisionLog(nextDecisionLog, {
        at,
        decision: "rolled_back",
        engineId,
        modelId: current.modelId,
        ...(current.modelRevision !== undefined
          ? { modelRevision: current.modelRevision }
          : {}),
        providerId: current.providerId,
        reason: reasonText,
        taskKind,
      });
    } else {
      nextDecisionLog = appendDecisionLog(nextDecisionLog, {
        at,
        decision: decision.action === "recheck" ? "recheck" : "keep_champion",
        engineId,
        modelId: current.modelId,
        ...(current.modelRevision !== undefined
          ? { modelRevision: current.modelRevision }
          : {}),
        providerId: current.providerId,
        reason: reasonText,
        taskKind,
      });
    }
  }

  return {
    decision,
    state: {
      buckets: state.buckets,
      ...(Object.keys(nextChampions).length > 0
        ? { champions: nextChampions }
        : {}),
      ...(nextDecisionLog ? { decisionLog: nextDecisionLog } : {}),
      ...(state.pairedTrials ? { pairedTrials: state.pairedTrials } : {}),
      ...(state.verifiedCodingObservations
        ? { verifiedCodingObservations: state.verifiedCodingObservations }
        : {}),
      ...(nextHistory.length > 0 ? { promotionHistory: nextHistory } : {}),
      updatedAt: newerTimestamp(state.updatedAt, at),
      version: MODEL_SCORECARD_VERSION,
    },
  };
}

function parsePairedTrials(
  value: unknown,
): readonly ScorecardPairedTrialBucketV1[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const trials: ScorecardPairedTrialBucketV1[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const taskKind = sanitiseOptionalText(rec["taskKind"], MAX_TASK_KIND_LEN);
    const engineId = normalizeScorecardEngineId(rec["engineId"]);
    const incumbentProviderId = sanitiseOptionalText(
      rec["incumbentProviderId"],
      MAX_PROVIDER_ID_LEN,
    );
    const incumbentModelId = sanitiseOptionalText(
      rec["incumbentModelId"],
      MAX_MODEL_ID_LEN,
    );
    const challengerProviderId = sanitiseOptionalText(
      rec["challengerProviderId"],
      MAX_PROVIDER_ID_LEN,
    );
    const challengerModelId = sanitiseOptionalText(
      rec["challengerModelId"],
      MAX_MODEL_ID_LEN,
    );
    const updatedAt = parseIsoTimestamp(rec["updatedAt"]);
    if (
      !taskKind ||
      !incumbentProviderId ||
      !incumbentModelId ||
      !challengerProviderId ||
      !challengerModelId ||
      !updatedAt
    ) {
      continue;
    }
    const rawCases = Array.isArray(rec["cases"]) ? rec["cases"] : [];
    const cases: PairedBenchmarkCaseV1[] = [];
    for (const rawCase of rawCases) {
      if (
        typeof rawCase !== "object" ||
        rawCase === null ||
        Array.isArray(rawCase)
      ) {
        continue;
      }
      const c = rawCase as Record<string, unknown>;
      const batchId = sanitiseOptionalText(c["batchId"], 128);
      const caseId = sanitiseOptionalText(c["caseId"], 160);
      const incDur = normaliseOptionalNonNegative(c["incumbentDurationMs"]);
      const chalDur = normaliseOptionalNonNegative(c["challengerDurationMs"]);
      const incSpend = normaliseOptionalNonNegative(c["incumbentSpendUsd"]);
      const chalSpend = normaliseOptionalNonNegative(c["challengerSpendUsd"]);
      if (
        !batchId ||
        !caseId ||
        incDur === undefined ||
        chalDur === undefined ||
        incSpend === undefined ||
        chalSpend === undefined ||
        typeof c["incumbentPassed"] !== "boolean" ||
        typeof c["challengerPassed"] !== "boolean"
      ) {
        continue;
      }
      const cIncRev = sanitiseOptionalText(c["incumbentModelRevision"], 128);
      const cChalRev = sanitiseOptionalText(c["challengerModelRevision"], 128);
      cases.push({
        batchId,
        caseId,
        challengerDurationMs: chalDur,
        ...(cChalRev ? { challengerModelRevision: cChalRev } : {}),
        challengerPassed: c["challengerPassed"],
        challengerSpendUsd: chalSpend,
        incumbentDurationMs: incDur,
        ...(cIncRev ? { incumbentModelRevision: cIncRev } : {}),
        incumbentPassed: c["incumbentPassed"],
        incumbentSpendUsd: incSpend,
      });
    }
    const incumbentModelRevision = sanitiseOptionalText(
      rec["incumbentModelRevision"],
      128,
    );
    const challengerModelRevision = sanitiseOptionalText(
      rec["challengerModelRevision"],
      128,
    );
    const lastDecision = rec["lastDecision"];
    const validDecision =
      lastDecision === "extend_trial" ||
      lastDecision === "keep_incumbent" ||
      lastDecision === "promote"
        ? lastDecision
        : undefined;
    const lastReason = sanitiseOptionalText(rec["lastReason"], 400);
    const evidenceRegime = sanitiseOptionalText(rec["evidenceRegime"], 128);
    trials.push({
      cases: cases.slice(-MAX_PAIRED_TRIAL_CASES_PER_SLOT),
      challengerModelId,
      ...(challengerModelRevision ? { challengerModelRevision } : {}),
      challengerProviderId,
      engineId,
      ...(evidenceRegime ? { evidenceRegime } : {}),
      incumbentModelId,
      ...(incumbentModelRevision ? { incumbentModelRevision } : {}),
      incumbentProviderId,
      ...(validDecision ? { lastDecision: validDecision } : {}),
      ...(lastReason ? { lastReason } : {}),
      taskKind,
      updatedAt,
    });
  }
  return trials.length > 0
    ? trials
        .sort((left, right) =>
          compareTimestamps(right.updatedAt, left.updatedAt),
        )
        .slice(0, MAX_PAIRED_TRIAL_SLOTS)
    : undefined;
}

function parseDecisionLog(
  value: unknown,
): readonly AutoRoutingDecisionLogEntryV1[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: AutoRoutingDecisionLogEntryV1[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const decision = rec["decision"];
    const at = parseIsoTimestamp(rec["at"]);
    const taskKind = sanitiseOptionalText(rec["taskKind"], MAX_TASK_KIND_LEN);
    const providerId = sanitiseOptionalText(
      rec["providerId"],
      MAX_PROVIDER_ID_LEN,
    );
    const modelId = sanitiseOptionalText(rec["modelId"], MAX_MODEL_ID_LEN);
    const reason = sanitiseOptionalText(rec["reason"], 400);
    if (
      typeof decision !== "string" ||
      !VALID_DECISION_KINDS.has(decision) ||
      !at ||
      !taskKind ||
      !providerId ||
      !modelId ||
      !reason
    ) {
      continue;
    }
    const evidenceRegime = sanitiseOptionalText(rec["evidenceRegime"], 128);
    const modelRevision = sanitiseOptionalText(rec["modelRevision"], 128);
    const role = sanitiseOptionalText(rec["role"], 64);
    entries.push({
      at,
      decision: decision as AutoRoutingDecisionKindV1,
      engineId: normalizeScorecardEngineId(rec["engineId"]),
      ...(evidenceRegime ? { evidenceRegime } : {}),
      modelId,
      ...(modelRevision ? { modelRevision } : {}),
      providerId,
      reason,
      ...(role ? { role } : {}),
      taskKind,
    });
  }
  return entries.length > 0
    ? entries.slice(-MAX_ROUTING_DECISION_LOG_ENTRIES)
    : undefined;
}

export * from "./auto-promotion-policy.js";
