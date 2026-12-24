import type {
  AutonomousEvalPolicyV1,
  PersistedOrchestrationRouteChoiceV1,
  PersistedOrchestrationRoutesV1,
} from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};

import { DEFAULT_PAIRED_MIN_MATCHED_CASES } from "./auto-promotion-policy.js";
import { codingCandidateEligible } from "./coding-qualification.js";
import { canonicalModelFamily } from "./founder-runtime-routing-helpers.js";
import { isLocalCliProviderId } from "./local-cli-providers.js";
import {
  DEFAULT_EVIDENCE_EXPIRY_WINDOW_MS,
  type ModelScorecardStoreV1,
  type ModelScorecardV1,
  isScorecardBucketExpired,
  summarizeModelScorecardTaskKinds,
} from "./model-scorecard.js";
import {
  type AvailableModelV1,
  CURRENT_AUTO_EVIDENCE_REGIME,
  type CampaignPinnedRoutesInputV1,
  type RoutingPresetV1,
  type TaskKindV1,
  orderCandidates,
  resolveCampaignPinnedRoute,
} from "./model-routes.js";

const DEFAULT_MAX_CANDIDATES_PER_RUN = 3;
const DEFAULT_FRESH_VERIFIED_SAMPLE_THRESHOLD = 4;
const DEFAULT_FRESH_SCREENING_SAMPLE_THRESHOLD = 4;
const DEFAULT_PRODUCTION_CODING_MIN_VERIFIED_PASSES = 2;
const PROMPT_TOKEN_OVERHEAD_BUFFER = 64;

export interface AutonomousEvalProbeSpecV1 {
  readonly id:
    | "structured-json-v1"
    | "code-bugfix-v1"
    | "reasoning-constraint-v1"
    | "tool-adherence-v1";
  readonly maxCompletionTokens: number;
  readonly system: string;
  readonly taskComplexity: "moderate" | "simple";
  readonly taskKind: TaskKindV1;
  readonly user: string;
  verify(responseText: string): boolean;
}

export const AUTONOMOUS_EVAL_PROBES_V1: readonly AutonomousEvalProbeSpecV1[] = [
  {
    id: "structured-json-v1",
    maxCompletionTokens: 160,
    system: "Return only valid JSON with no prose or markdown fences.",
    taskComplexity: "simple",
    taskKind: "coding",
    user: "Parse this record into JSON with keys 'status' (string) and 'items' (array of integers): Status is ok; the first three positive even integers in ascending order.",
    verify(responseText: string): boolean {
      const cleaned = responseText
        .trim()
        .replace(/^```(?:json)?\s*/iu, "")
        .replace(/\s*```$/u, "");
      try {
        const parsed = JSON.parse(cleaned) as Record<string, unknown>;
        return (
          parsed["status"] === "ok" &&
          Array.isArray(parsed["items"]) &&
          parsed["items"].length === 3 &&
          parsed["items"][0] === 2 &&
          parsed["items"][1] === 4 &&
          parsed["items"][2] === 6
        );
      } catch {
        return false;
      }
    },
  },
  {
    id: "code-bugfix-v1",
    maxCompletionTokens: 220,
    system:
      "Respond concisely with only the corrected TypeScript function body.",
    taskComplexity: "moderate",
    taskKind: "coding",
    user: "A function should return how many integers lie inclusively between start and end (for example, 3..5 has 3 integers). Identify and fix the defect in: function countInclusive(start: number, end: number) { return end - start; }",
    verify(responseText: string): boolean {
      return (
        /end\s*-\s*start\s*\+\s*1/u.test(responseText) &&
        responseText.length <= 800
      );
    },
  },
  {
    id: "reasoning-constraint-v1",
    maxCompletionTokens: 120,
    system: "Follow every constraint strictly and answer concisely.",
    taskComplexity: "moderate",
    taskKind: "reasoning",
    user: "Order steps A, B, and C so B happens after A and C happens before A. Respond with the ordering joined by arrows.",
    verify(responseText: string): boolean {
      const normalised = responseText.toUpperCase().replace(/\s+/gu, "");
      return /C[^A-Z]*A[^A-Z]*B/u.test(normalised);
    },
  },
  {
    id: "tool-adherence-v1",
    maxCompletionTokens: 180,
    system:
      "Output a single JSON object representing one tool invocation with keys 'tool', 'path', 'startLine', and 'endLine'. No prose.",
    taskComplexity: "simple",
    taskKind: "coding",
    user: "Invoke the read_file tool to read lines ten through forty (inclusive) of src/index.ts.",
    verify(responseText: string): boolean {
      const cleaned = responseText
        .trim()
        .replace(/^```(?:json)?\s*/iu, "")
        .replace(/\s*```$/u, "");
      try {
        const parsed = JSON.parse(cleaned) as Record<string, unknown>;
        return (
          parsed["tool"] === "read_file" &&
          parsed["path"] === "src/index.ts" &&
          parsed["startLine"] === 10 &&
          parsed["endLine"] === 40
        );
      } catch {
        return false;
      }
    },
  },
];

export interface AutonomousEvalCandidateEstimateV1 {
  /** Worst-case conservative reservation required for this candidate across probes. */
  readonly estimatedCostUsd: number;
  /** False when pricing is unknown and conservative remaining-budget reservation applies. */
  readonly hasKnownPricing?: boolean;
  readonly model: AvailableModelV1;
  readonly priorityScore: number;
}

export interface SelectAutonomousEvalCandidatesInputV1 {
  readonly allowUnknownPricedModels?: boolean;
  readonly allowUnknownPricedProviders?: readonly string[];
  /** When set, only providers in this allowlist (or local models) are eligible. */
  readonly allowedProviders?: ReadonlySet<string>;
  readonly allowWhenDisabled?: boolean;
  readonly excludedModelsByProvider?: Readonly<
    Record<string, readonly string[]>
  >;
  readonly excludedProviders?: ReadonlySet<string>;
  readonly includeSubscriptionClis?: boolean;
  readonly localOnly?: boolean;
  readonly maxCandidatesPerRun?: number;
  readonly models: readonly AvailableModelV1[];
  readonly nowMs?: number;
  readonly policy: AutonomousEvalPolicyV1;
  readonly preset?: RoutingPresetV1;
  readonly scorecard: ModelScorecardV1;
  readonly weeklySpentUsd?: number;
}

export type AutonomousEvalProbeOutcomeV1 =
  | "passed"
  | "provider_error"
  | "quota_failure"
  | "truncated_thinking"
  | "wrong_answer";

export function resolveProbeMaxCompletionTokens(
  model: AvailableModelV1,
  probe: AutonomousEvalProbeSpecV1,
): number {
  if (model.supportsThinking === true) {
    return Math.min(1_024, Math.max(probe.maxCompletionTokens, 768));
  }
  return probe.maxCompletionTokens;
}

export function estimateProbeWorstCaseCostUsd(
  model: AvailableModelV1,
  probe: AutonomousEvalProbeSpecV1,
): number | undefined {
  if (model.isLocal) return 0;
  if (model.isSubscription) return 0;
  const promptRate = model.promptPerMillionTokens;
  const completionRate = model.completionPerMillionTokens;
  if (
    promptRate === undefined ||
    completionRate === undefined ||
    !Number.isFinite(promptRate) ||
    !Number.isFinite(completionRate) ||
    promptRate < 0 ||
    completionRate < 0
  ) {
    return undefined;
  }
  const estimatedPromptTokens =
    Math.ceil((probe.system.length + probe.user.length) / 4) +
    PROMPT_TOKEN_OVERHEAD_BUFFER;
  const maxCompletionTokens = resolveProbeMaxCompletionTokens(model, probe);
  return Number(
    (
      (promptRate * estimatedPromptTokens +
        completionRate * maxCompletionTokens) /
      1_000_000
    ).toFixed(8),
  );
}

function estimateCandidateWorstCaseCostUsd(
  model: AvailableModelV1,
): number | undefined {
  if (model.isLocal || model.isSubscription) return 0;
  let total = 0;
  for (const probe of AUTONOMOUS_EVAL_PROBES_V1) {
    const probeCost = estimateProbeWorstCaseCostUsd(model, probe);
    if (probeCost === undefined) return undefined;
    total += probeCost;
  }
  return Number(total.toFixed(8));
}

function hasFreshEvidenceOrScreening(
  scorecard: ModelScorecardV1,
  providerId: string,
  modelId: string,
  nowMs: number,
): boolean {
  let verifiedTotal = 0;
  let screeningTotal = 0;
  for (const bucket of scorecard.buckets) {
    if (bucket.providerId !== providerId || bucket.modelId !== modelId)
      continue;
    if (
      isScorecardBucketExpired(bucket, nowMs, DEFAULT_EVIDENCE_EXPIRY_WINDOW_MS)
    ) {
      continue;
    }
    verifiedTotal += bucket.verifiedPasses + bucket.verifiedFailures;
    screeningTotal +=
      (bucket.screeningPasses ?? 0) + (bucket.screeningFailures ?? 0);
  }
  return (
    verifiedTotal >= DEFAULT_FRESH_VERIFIED_SAMPLE_THRESHOLD ||
    screeningTotal >= DEFAULT_FRESH_SCREENING_SAMPLE_THRESHOLD
  );
}

/**
 * Selects newly discovered / unscreened eligible models to screen within
 * the owner's configured cycle and weekly evaluation budgets, respecting
 * provider permissions, exclusions, subscription quota boundaries, and
 * conservative unknown-pricing rules.
 */
export function selectAutonomousEvalCandidates(
  input: SelectAutonomousEvalCandidatesInputV1,
): readonly AutonomousEvalCandidateEstimateV1[] {
  if (!input.policy.enabled && input.allowWhenDisabled !== true) {
    return [];
  }
  const restrictLocal =
    input.preset === "local_only" || input.localOnly === true;
  const nowMs = input.nowMs ?? Date.now();
  const maxCandidates = Math.max(
    1,
    Math.min(8, input.maxCandidatesPerRun ?? DEFAULT_MAX_CANDIDATES_PER_RUN),
  );
  const unknownAllowedProviders = new Set(
    input.allowUnknownPricedProviders ?? [],
  );
  const weeklyRemaining = Math.max(
    0,
    input.policy.maxWeeklyBudgetUsd - Math.max(0, input.weeklySpentUsd ?? 0),
  );
  const cycleCeiling = Math.min(
    input.policy.maxCycleBudgetUsd,
    weeklyRemaining,
  );
  if (cycleCeiling <= 0) return [];

  const ranked: AutonomousEvalCandidateEstimateV1[] = [];
  for (const model of input.models) {
    if (restrictLocal && model.isLocal !== true) continue;
    if (input.excludedProviders?.has(model.providerId)) continue;
    if (
      input.allowedProviders &&
      !model.isLocal &&
      !input.allowedProviders.has(model.providerId)
    ) {
      continue;
    }
    const providerExclusions =
      input.excludedModelsByProvider?.[model.providerId];
    if (providerExclusions?.includes(model.model)) continue;
    if (model.model.endsWith("-cli-default")) continue;

    // Protect scarce subscription quotas & external harnesses: never run
    // autonomous screening against CLI providers unless explicitly authorised
    // (and never against external unknown-metered harnesses like opencode-cli).
    if (isLocalCliProviderId(model.providerId) || model.isSubscription) {
      if (
        !input.includeSubscriptionClis ||
        !model.isSubscription ||
        model.providerId === "opencode-cli"
      ) {
        continue;
      }
    }

    if (
      hasFreshEvidenceOrScreening(
        input.scorecard,
        model.providerId,
        model.model,
        nowMs,
      )
    ) {
      continue;
    }

    const worstCase = estimateCandidateWorstCaseCostUsd(model);
    let hasKnownPricing = true;
    let reservationCostUsd: number;
    if (worstCase === undefined) {
      const unknownPermitted =
        input.allowUnknownPricedModels === true ||
        unknownAllowedProviders.has(model.providerId);
      if (!unknownPermitted) continue;
      hasKnownPricing = false;
      // Conservative unknown-price reservation: reserve the full remaining cycle
      // ceiling rather than assuming a small fabricated cost like $0.01.
      reservationCostUsd = cycleCeiling;
    } else {
      reservationCostUsd = worstCase;
    }
    if (reservationCostUsd > cycleCeiling + 1e-9) continue;

    // Prefer fast/strong economical known-priced models discovered on catalogue refresh.
    const tierBonus =
      model.tier === "strong" ? 18 : model.tier === "fast" ? 14 : 10;
    const contextBonus =
      (model.contextTokens ?? 0) >= 128_000
        ? 10
        : (model.contextTokens ?? 0) >= 32_000
          ? 5
          : 0;
    const costScore = !hasKnownPricing
      ? -15
      : model.isSubscription
        ? 0
        : reservationCostUsd <= 0
          ? 25
          : Math.max(-20, Math.min(25, 25 - reservationCostUsd * 400));
    ranked.push({
      estimatedCostUsd: reservationCostUsd,
      hasKnownPricing,
      model,
      priorityScore: tierBonus + contextBonus + costScore,
    });
  }

  ranked.sort(
    (left, right) =>
      right.priorityScore - left.priorityScore ||
      left.estimatedCostUsd - right.estimatedCostUsd ||
      left.model.providerId.localeCompare(right.model.providerId) ||
      left.model.model.localeCompare(right.model.model),
  );

  const selected: AutonomousEvalCandidateEstimateV1[] = [];
  let projectedCycleCost = 0;
  let subscriptionCliCount = 0;
  for (const entry of ranked) {
    if (selected.length >= maxCandidates) break;
    if (entry.model.isSubscription) {
      if (subscriptionCliCount >= 1) continue;
      subscriptionCliCount += 1;
    }
    if (projectedCycleCost + entry.estimatedCostUsd > cycleCeiling + 1e-9) {
      continue;
    }
    selected.push(entry);
    projectedCycleCost += entry.estimatedCostUsd;
  }
  return selected;
}

export interface BoundedEvalProbeExecutionResultV1 {
  readonly actualModel?: string;
  readonly completionTokens?: number;
  /** Omitted when provider cost is unknown (never coerced to $0 or an estimate). */
  readonly costUsd?: number;
  readonly finishReason?: string;
  readonly latencyMs: number;
  readonly modelRevision?: string;
  readonly promptTokens?: number;
  readonly providerFailure?: {
    readonly kind: "provider_error" | "quota_or_rate_limit";
    readonly message: string;
    readonly retryable?: boolean;
  };
  readonly spendProvenance?:
    "provider_reported" | "token_estimated" | "unknown_reserved";
  readonly text: string;
  readonly thinkingChars?: number;
  readonly toolCalls?: number;
  readonly toolFailures?: number;
}

export interface AutonomousEvalCandidateSummaryV1 {
  readonly actualModelId?: string;
  readonly evaluatedProbes: number;
  readonly model: string;
  readonly modelRevision?: string;
  readonly passedProbes: number;
  readonly probeOutcomes?: Readonly<
    Record<AutonomousEvalProbeOutcomeV1, number>
  >;
  readonly providerId: string;
  readonly reservedUsd: number;
  /** Known measured spend only; unknown-cost probes are counted in unknownCostProbes & reservedUsd. */
  readonly spentUsd: number;
  readonly stoppedByBudget: boolean;
  readonly stoppedByQuota?: boolean;
  readonly structuredOutputPassed?: boolean;
  readonly toolAdherencePassed?: boolean;
  readonly unknownCostProbes: number;
}

export interface AutonomousEvalRunResultV1 {
  readonly candidatesEvaluated: readonly AutonomousEvalCandidateSummaryV1[];
  readonly reservedUsd?: number;
  readonly skippedReason?:
    | "budget_exhausted"
    | "concurrent_cycle_active"
    | "disabled_by_policy"
    | "no_unverified_candidates";
  readonly spentUsd: number;
  readonly unknownCostProbes?: number;
}

export type AutonomousEvalProbeExecutor = (
  model: AvailableModelV1,
  probe: AutonomousEvalProbeSpecV1,
  options?: {
    readonly maxCompletionTokens?: number;
    readonly maxExposureUsd: number;
  },
) => Promise<BoundedEvalProbeExecutionResultV1>;

export interface AutonomousEvalBudgetLedgerHooksV1 {
  reserve(
    amountUsd: number,
    metadata: { readonly model: string; readonly providerId: string },
  ): {
    readonly ok: boolean;
    readonly reservationId?: string;
  };
  settle(
    reservationId: string,
    outcome: {
      readonly actualCostUsd?: number;
      readonly reservedUsd: number;
      readonly unknownCost: boolean;
    },
  ): void;
}

/**
 * Executes the bounded 4-probe initial screening micro-suite against selected
 * unscreened candidates, reserving conservative expenditure before every probe,
 * preserving unknown-cost provenance, and recording results strictly as
 * `autonomous_screening` (never promoting models into production coding worker
 * champions on screening probes alone).
 */
export async function runBoundedModelEvaluation(input: {
  readonly budgetLedger?: AutonomousEvalBudgetLedgerHooksV1;
  readonly candidates: readonly AutonomousEvalCandidateEstimateV1[];
  readonly executeProbe: AutonomousEvalProbeExecutor;
  readonly now?: () => Date;
  readonly policy: AutonomousEvalPolicyV1;
  readonly scorecardStore: ModelScorecardStoreV1;
  readonly triggeredBy: "automatic" | "owner";
  readonly weeklySpentUsd?: number;
}): Promise<AutonomousEvalRunResultV1> {
  if (input.triggeredBy === "automatic" && !input.policy.enabled) {
    return {
      candidatesEvaluated: [],
      reservedUsd: 0,
      skippedReason: "disabled_by_policy",
      spentUsd: 0,
      unknownCostProbes: 0,
    };
  }
  const weeklyBudgetRemaining = Math.max(
    0,
    input.policy.maxWeeklyBudgetUsd - Math.max(0, input.weeklySpentUsd ?? 0),
  );
  const hardBudget = Math.min(
    input.policy.maxCycleBudgetUsd,
    weeklyBudgetRemaining,
  );
  if (hardBudget <= 0) {
    return {
      candidatesEvaluated: [],
      reservedUsd: 0,
      skippedReason: "budget_exhausted",
      spentUsd: 0,
      unknownCostProbes: 0,
    };
  }
  if (input.candidates.length === 0) {
    return {
      candidatesEvaluated: [],
      reservedUsd: 0,
      skippedReason: "no_unverified_candidates",
      spentUsd: 0,
      unknownCostProbes: 0,
    };
  }

  let totalKnownSpentUsd = 0;
  let totalCommittedBudgetUsd = 0;
  let totalUnknownCostProbes = 0;
  const results: AutonomousEvalCandidateSummaryV1[] = [];

  for (const candidate of input.candidates) {
    const candidateKnownPrice =
      candidate.hasKnownPricing !== undefined
        ? candidate.hasKnownPricing
        : estimateCandidateWorstCaseCostUsd(candidate.model) !== undefined;
    const perProbeFallback =
      candidate.estimatedCostUsd / AUTONOMOUS_EVAL_PROBES_V1.length;
    let candidateKnownSpentUsd = 0;
    let candidateCommittedUsd = 0;
    let candidateUnknownProbes = 0;
    let evaluatedProbes = 0;
    let passedProbes = 0;
    let stoppedByBudget = false;
    let stoppedByQuota = false;
    let structuredOutputPassed = false;
    let toolAdherencePassed = false;
    const probeOutcomes: Record<AutonomousEvalProbeOutcomeV1, number> = {
      passed: 0,
      provider_error: 0,
      quota_failure: 0,
      truncated_thinking: 0,
      wrong_answer: 0,
    };
    let observedActualModelId: string | undefined;
    let observedModelRevision: string | undefined;

    for (const probe of AUTONOMOUS_EVAL_PROBES_V1) {
      const remainingBudget = Math.max(0, hardBudget - totalCommittedBudgetUsd);
      const probeMaxCompletionTokens = resolveProbeMaxCompletionTokens(
        candidate.model,
        probe,
      );
      const exactProbeWorstCase = candidateKnownPrice
        ? (estimateProbeWorstCaseCostUsd(candidate.model, probe) ??
          perProbeFallback)
        : undefined;
      const probeReservationUsd =
        exactProbeWorstCase !== undefined
          ? Math.max(exactProbeWorstCase, perProbeFallback)
          : remainingBudget;

      if (
        (exactProbeWorstCase === undefined && remainingBudget <= 1e-9) ||
        totalCommittedBudgetUsd + probeReservationUsd > hardBudget + 1e-9
      ) {
        stoppedByBudget = true;
        break;
      }

      const ledgerRes = input.budgetLedger?.reserve(probeReservationUsd, {
        model: candidate.model.model,
        providerId: candidate.model.providerId,
      });
      if (ledgerRes && !ledgerRes.ok) {
        stoppedByBudget = true;
        break;
      }

      let probeResult: BoundedEvalProbeExecutionResultV1;
      try {
        probeResult = await input.executeProbe(candidate.model, probe, {
          maxCompletionTokens: probeMaxCompletionTokens,
          maxExposureUsd: Math.max(0, hardBudget - totalCommittedBudgetUsd),
        });
      } catch {
        // Conservative settlement: an interrupted or failed probe may still
        // have incurred provider cost, so hold the reservation and isolate
        // this probe failure instead of aborting the entire eval cycle.
        totalCommittedBudgetUsd += probeReservationUsd;
        candidateCommittedUsd += probeReservationUsd;
        candidateUnknownProbes += 1;
        totalUnknownCostProbes += 1;
        evaluatedProbes += 1;
        probeOutcomes.provider_error += 1;
        if (ledgerRes?.reservationId) {
          input.budgetLedger?.settle(ledgerRes.reservationId, {
            reservedUsd: probeReservationUsd,
            unknownCost: true,
          });
        }
        input.scorecardStore.recordScreeningOutcome({
          ...(input.now ? { at: input.now().toISOString() } : {}),
          engineId: "native",
          latencyMs: 1,
          modelId: candidate.model.model,
          ...(candidate.model.label
            ? { modelLabel: candidate.model.label }
            : {}),
          passed: false,
          providerId: candidate.model.providerId,
          taskComplexity: probe.taskComplexity,
          taskKind: probe.taskKind,
        });
        continue;
      }

      let outcome: AutonomousEvalProbeOutcomeV1;
      if (probeResult.providerFailure?.kind === "quota_or_rate_limit") {
        outcome = "quota_failure";
      } else if (probeResult.providerFailure) {
        outcome = "provider_error";
      } else if (probe.verify(probeResult.text)) {
        outcome = "passed";
      } else if (
        (probeResult.thinkingChars ?? 0) > 0 &&
        probeResult.text.trim().length === 0 &&
        (probeResult.finishReason === "length" ||
          probeResult.finishReason === "max_tokens" ||
          (probeResult.completionTokens !== undefined &&
            probeResult.completionTokens >= probeMaxCompletionTokens - 4))
      ) {
        outcome = "truncated_thinking";
      } else {
        outcome = "wrong_answer";
      }
      const passed = outcome === "passed";
      probeOutcomes[outcome] += 1;
      if (probe.id === "structured-json-v1" && passed) {
        structuredOutputPassed = true;
      }
      if (probe.id === "tool-adherence-v1" && passed) {
        toolAdherencePassed = true;
      }
      const hasKnownActualCost =
        probeResult.costUsd !== undefined &&
        Number.isFinite(probeResult.costUsd) &&
        probeResult.costUsd >= 0;

      if (hasKnownActualCost) {
        const knownCost = probeResult.costUsd!;
        totalKnownSpentUsd += knownCost;
        candidateKnownSpentUsd += knownCost;
        totalCommittedBudgetUsd += knownCost;
        candidateCommittedUsd += knownCost;
      } else {
        // Preserve unknown-cost provenance: never coerce unknown cost to $0
        // or a fabricated estimate in the scorecard, while holding the full
        // conservative reservation against the evaluation budget.
        totalCommittedBudgetUsd += probeReservationUsd;
        candidateCommittedUsd += probeReservationUsd;
        candidateUnknownProbes += 1;
        totalUnknownCostProbes += 1;
      }

      if (ledgerRes?.reservationId) {
        input.budgetLedger?.settle(ledgerRes.reservationId, {
          ...(hasKnownActualCost
            ? { actualCostUsd: probeResult.costUsd! }
            : {}),
          reservedUsd: probeReservationUsd,
          unknownCost: !hasKnownActualCost,
        });
      }

      if (probeResult.actualModel) {
        observedActualModelId = probeResult.actualModel;
      }
      if (probeResult.modelRevision) {
        observedModelRevision = probeResult.modelRevision;
      }

      evaluatedProbes += 1;
      if (passed) passedProbes += 1;

      input.scorecardStore.recordScreeningOutcome({
        ...(probeResult.actualModel
          ? { actualModelId: probeResult.actualModel }
          : {}),
        ...(input.now ? { at: input.now().toISOString() } : {}),
        ...(probeResult.completionTokens !== undefined
          ? { completionTokens: probeResult.completionTokens }
          : {}),
        ...(hasKnownActualCost ? { costUsd: probeResult.costUsd! } : {}),
        engineId: "native",
        latencyMs: Math.max(1, probeResult.latencyMs),
        modelId: candidate.model.model,
        ...(candidate.model.label ? { modelLabel: candidate.model.label } : {}),
        ...(probeResult.modelRevision
          ? { modelRevision: probeResult.modelRevision }
          : {}),
        passed,
        ...(probeResult.promptTokens !== undefined
          ? { promptTokens: probeResult.promptTokens }
          : {}),
        providerId: candidate.model.providerId,
        taskComplexity: probe.taskComplexity,
        taskKind: probe.taskKind,
        ...(probeResult.toolCalls !== undefined
          ? { toolCalls: probeResult.toolCalls }
          : {}),
        ...(probeResult.toolFailures !== undefined
          ? { toolFailures: probeResult.toolFailures }
          : {}),
      });
      if (outcome === "quota_failure") {
        stoppedByQuota = true;
        break;
      }
    }

    results.push({
      ...(observedActualModelId
        ? { actualModelId: observedActualModelId }
        : {}),
      evaluatedProbes,
      model: candidate.model.model,
      ...(observedModelRevision
        ? { modelRevision: observedModelRevision }
        : {}),
      passedProbes,
      probeOutcomes,
      providerId: candidate.model.providerId,
      reservedUsd: Number(candidateCommittedUsd.toFixed(6)),
      spentUsd: Number(candidateKnownSpentUsd.toFixed(6)),
      stoppedByBudget,
      ...(stoppedByQuota ? { stoppedByQuota: true } : {}),
      structuredOutputPassed,
      toolAdherencePassed,
      unknownCostProbes: candidateUnknownProbes,
    });
    if (stoppedByBudget) break;
  }

  return {
    candidatesEvaluated: results,
    reservedUsd: Number(totalCommittedBudgetUsd.toFixed(6)),
    spentUsd: Number(totalKnownSpentUsd.toFixed(6)),
    unknownCostProbes: totalUnknownCostProbes,
  };
}

export type OrchestrationRoleKeyV1 = keyof PersistedOrchestrationRoutesV1;

const PRODUCTION_CODING_ROLES = new Set<OrchestrationRoleKeyV1>([
  "architect",
  "localWorker",
  "repair",
  "reviewer",
]);

const ROLE_OPTIMISATION_SPEC: readonly {
  readonly role: OrchestrationRoleKeyV1;
  readonly taskKind: TaskKindV1;
}[] = [
  { role: "architect", taskKind: "reasoning" },
  { role: "localWorker", taskKind: "coding" },
  { role: "repair", taskKind: "coding" },
  { role: "reviewer", taskKind: "coding" },
  { role: "research", taskKind: "general" },
  { role: "background", taskKind: "quick" },
  { role: "specialist", taskKind: "reasoning" },
  { role: "cloudEscalation", taskKind: "reasoning" },
];

export interface OptimizeOrchestrationRolesResultV1 {
  readonly routes: PersistedOrchestrationRoutesV1;
  readonly skippedLockedRoles: readonly OrchestrationRoleKeyV1[];
  readonly skippedPinnedRoles: readonly OrchestrationRoleKeyV1[];
  readonly updatedRoles: readonly OrchestrationRoleKeyV1[];
}

function routeEquals(
  left: PersistedOrchestrationRouteChoiceV1 | undefined,
  right: PersistedOrchestrationRouteChoiceV1 | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.providerId === right.providerId &&
    left.model === right.model &&
    (left.engineId ?? "native") === (right.engineId ?? "native") &&
    (left.locked === true) === (right.locked === true)
  );
}

function hasRealVerifiedDevelopmentEvidence(
  scorecard: ModelScorecardV1,
  providerId: string,
  modelId: string,
  engineId: string,
  nowMs: number,
  minVerifiedPasses = DEFAULT_PRODUCTION_CODING_MIN_VERIFIED_PASSES,
): boolean {
  let passes = 0;
  for (const bucket of scorecard.buckets) {
    if (
      bucket.providerId !== providerId ||
      bucket.modelId !== modelId ||
      (bucket.engineId ?? "native") !== engineId
    ) {
      continue;
    }
    if (
      isScorecardBucketExpired(bucket, nowMs, DEFAULT_EVIDENCE_EXPIRY_WINDOW_MS)
    ) {
      continue;
    }
    passes += bucket.verifiedPasses;
  }
  return passes >= minVerifiedPasses;
}

function conflictsWithRoleFamily(
  candidate: AvailableModelV1,
  route: PersistedOrchestrationRouteChoiceV1 | undefined,
): boolean {
  if (!route) return false;
  if (
    candidate.providerId === route.providerId &&
    candidate.model === route.model
  ) {
    return true;
  }
  return (
    canonicalModelFamily(candidate.model) === canonicalModelFamily(route.model)
  );
}

/**
 * Optimises all 8 orchestration roles using verified task-specific performance
 * and `autonomous_value` ordering from the shared scorecard & champion store,
 * while strictly respecting:
 * - owner locks (`locked: true`),
 * - active campaigns & campaign pins,
 * - confidential-cloud provider eligibility for coding roles,
 * - real verified development outcomes before promoting production coding roles
 *   (screening-only results alone cannot promote models as preferred coding workers),
 * - reviewer independence from both architect and implementation worker by
 *   canonical model family.
 */
export function optimizeAllOrchestrationRoles(input: {
  readonly activeCampaignIds?: readonly string[];
  readonly availableModels: readonly AvailableModelV1[];
  readonly campaignId?: string;
  readonly campaignPinnedRoutes?: CampaignPinnedRoutesInputV1;
  readonly confidentialEligibleProviders?: ReadonlySet<string>;
  readonly currentRoutes: PersistedOrchestrationRoutesV1;
  readonly excludedProviders?: ReadonlySet<string>;
  readonly localOnly?: boolean;
  readonly now?: Date;
  readonly requireVerifiedForProductionCoding?: boolean;
  readonly scorecard: ModelScorecardV1;
  readonly scorecardStore?: ModelScorecardStoreV1;
}): OptimizeOrchestrationRolesResultV1 {
  const nowDate = input.now ?? new Date();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();
  const hasRunningCampaign = (input.activeCampaignIds?.length ?? 0) > 0;
  let activeScorecard = input.scorecard;

  if (
    !hasRunningCampaign &&
    input.scorecardStore &&
    activeScorecard.pairedTrials &&
    activeScorecard.pairedTrials.length > 0
  ) {
    for (const trial of activeScorecard.pairedTrials) {
      const matchingSpecs = ROLE_OPTIMISATION_SPEC.filter(
        (spec) =>
          spec.taskKind === trial.taskKind &&
          (input.currentRoutes[spec.role]?.engineId ?? "native") ===
            trial.engineId,
      );
      if (matchingSpecs.length === 0) continue;
      const allBlocked = matchingSpecs.every((spec) => {
        const currentRole = input.currentRoutes[spec.role];
        if (currentRole?.locked === true) return true;
        return Boolean(
          resolveCampaignPinnedRoute(
            input.campaignPinnedRoutes,
            input.campaignId,
            {
              engineId: trial.engineId,
              taskKind: matchingSpecs[0]!.taskKind,
            },
          ),
        );
      });
      if (allBlocked) continue;

      const challengerModel = input.availableModels.find(
        (entry) =>
          entry.providerId === trial.challengerProviderId &&
          entry.model === trial.challengerModelId,
      );
      const isCodingSlot =
        trial.taskKind === "coding" ||
        matchingSpecs.some((spec) => PRODUCTION_CODING_ROLES.has(spec.role));
      const excludedByProvider =
        input.excludedProviders?.has(trial.challengerProviderId) === true;
      const permitsDataClass =
        !isCodingSlot ||
        !input.confidentialEligibleProviders ||
        challengerModel?.isLocal === true ||
        input.confidentialEligibleProviders.has(trial.challengerProviderId);
      const pricingKnown =
        challengerModel?.isLocal === true ||
        challengerModel?.isSubscription === true ||
        (typeof challengerModel?.promptPerMillionTokens === "number" &&
          Number.isFinite(challengerModel.promptPerMillionTokens) &&
          typeof challengerModel?.completionPerMillionTokens === "number" &&
          Number.isFinite(challengerModel.completionPerMillionTokens));
      input.scorecardStore.evaluatePairedPromotionForSlot({
        at: nowIso,
        challengerModelId: trial.challengerModelId,
        ...(trial.challengerModelRevision
          ? { challengerModelRevision: trial.challengerModelRevision }
          : {}),
        challengerProviderId: trial.challengerProviderId,
        engineId: trial.engineId,
        incumbentModelId: trial.incumbentModelId,
        ...(trial.incumbentModelRevision
          ? { incumbentModelRevision: trial.incumbentModelRevision }
          : {}),
        incumbentProviderId: trial.incumbentProviderId,
        qualification: {
          available: challengerModel !== undefined && !excludedByProvider,
          contextWindowTokens: challengerModel?.contextTokens ?? 0,
          dataClass: isCodingSlot ? "confidential" : "internal",
          isLocal: challengerModel?.isLocal === true,
          localOnly: input.localOnly === true,
          modelId: trial.challengerModelId,
          permitsDataClass,
          policyAllowed: !excludedByProvider,
          pricingKnown,
          providerId: trial.challengerProviderId,
          quotaAvailable: true,
          supportsImages: challengerModel?.supportsImageInput === true,
          supportsTools:
            challengerModel !== undefined &&
            challengerModel.supportsTools !== false,
        },
        taskKind: trial.taskKind,
      });
    }
    activeScorecard = input.scorecardStore.load();
  }

  const scorecardRows = summarizeModelScorecardTaskKinds(activeScorecard, {
    ...(input.now ? { now: input.now } : {}),
  });
  const champions = input.scorecardStore
    ? input.scorecardStore.getChampions()
    : Object.values(activeScorecard.champions ?? {});
  const requireVerifiedForCoding =
    input.requireVerifiedForProductionCoding !== false;

  const next: Partial<
    Record<OrchestrationRoleKeyV1, PersistedOrchestrationRouteChoiceV1>
  > = {};
  const skippedLockedRoles: OrchestrationRoleKeyV1[] = [];
  const skippedPinnedRoles: OrchestrationRoleKeyV1[] = [];
  const updatedRoles: OrchestrationRoleKeyV1[] = [];

  for (const { role, taskKind } of ROLE_OPTIMISATION_SPEC) {
    const existing = input.currentRoutes[role];
    if (existing?.locked === true) {
      next[role] = existing;
      skippedLockedRoles.push(role);
      continue;
    }

    const activeCampaignPin = resolveCampaignPinnedRoute(
      input.campaignPinnedRoutes,
      input.campaignId,
      { engineId: existing?.engineId ?? "native", taskKind },
    );
    if (hasRunningCampaign || activeCampaignPin) {
      if (existing) next[role] = existing;
      skippedPinnedRoles.push(role);
      continue;
    }

    const isCodingRole = PRODUCTION_CODING_ROLES.has(role);
    const engineId = existing?.engineId ?? "native";
    const poolBase =
      input.localOnly === true
        ? input.availableModels.filter((entry) => entry.isLocal === true)
        : input.availableModels;
    const pool =
      isCodingRole && input.confidentialEligibleProviders
        ? poolBase.filter(
            (entry) =>
              entry.isLocal === true ||
              input.confidentialEligibleProviders!.has(entry.providerId),
          )
        : poolBase;

    const candidates = orderCandidates(taskKind, pool, {}, [], {
      champions,
      engineId,
      ...(input.excludedProviders
        ? { excludedProviderIds: input.excludedProviders }
        : {}),
      ...(input.localOnly !== undefined ? { localOnly: input.localOnly } : {}),
      preset: "autonomous_value",
      scorecard: scorecardRows,
    });

    const verifiedOnlyPool =
      isCodingRole && requireVerifiedForCoding
        ? candidates.filter((entry) =>
            hasRealVerifiedDevelopmentEvidence(
              activeScorecard,
              entry.providerId,
              entry.model,
              engineId,
              nowMs,
            ),
          )
        : candidates;

    // Never allow screening-only models (zero real verified development outcomes)
    // to promote into or displace production coding worker roles.
    if (
      isCodingRole &&
      requireVerifiedForCoding &&
      verifiedOnlyPool.length === 0
    ) {
      if (existing) next[role] = existing;
      continue;
    }

    const rolePool =
      isCodingRole && requireVerifiedForCoding ? verifiedOnlyPool : candidates;

    const eligible =
      role === "localWorker"
        ? rolePool.filter((entry) => entry.isLocal === true).length > 0
          ? rolePool.filter((entry) => entry.isLocal === true)
          : rolePool
        : rolePool;

    let chosen: AvailableModelV1 | undefined = eligible[0];
    if (role === "reviewer" && chosen) {
      const conflicts = (entry: AvailableModelV1): boolean =>
        conflictsWithRoleFamily(entry, next.architect) ||
        conflictsWithRoleFamily(entry, next.localWorker) ||
        conflictsWithRoleFamily(entry, next.repair);
      if (conflicts(chosen)) {
        const independent = eligible.find((entry) => !conflicts(entry));
        if (independent) {
          chosen = independent;
        } else {
          // If no verified independent candidate exists outside architect/worker,
          // check the confidential-safe broader pool for an independent family
          // only when it is not displacing an already-independent existing reviewer.
          const existingIndependent =
            existing &&
            !conflictsWithRoleFamily(
              {
                label: existing.model,
                model: existing.model,
                providerId: existing.providerId,
                tier: "strong",
              },
              next.architect,
            ) &&
            !conflictsWithRoleFamily(
              {
                label: existing.model,
                model: existing.model,
                providerId: existing.providerId,
                tier: "strong",
              },
              next.localWorker,
            );
          if (existingIndependent) {
            chosen = undefined;
          } else {
            const fallbackIndependent = candidates.find(
              (entry) =>
                !conflicts(entry) &&
                (!requireVerifiedForCoding ||
                  hasRealVerifiedDevelopmentEvidence(
                    activeScorecard,
                    entry.providerId,
                    entry.model,
                    engineId,
                    nowMs,
                  )),
            );
            if (fallbackIndependent) chosen = fallbackIndependent;
          }
        }
      }
    }

    if (!chosen) {
      if (existing) next[role] = existing;
      continue;
    }

    const nextChoice: PersistedOrchestrationRouteChoiceV1 = {
      ...(existing?.engineId ? { engineId: existing.engineId } : {}),
      model: chosen.model,
      providerId: chosen.providerId,
      ...(existing?.reasoningEffort
        ? { reasoningEffort: existing.reasoningEffort }
        : {}),
    };
    next[role] = nextChoice;
    if (!routeEquals(existing, nextChoice)) {
      updatedRoles.push(role);
      const isPromotedChamp = champions.some(
        (champ) =>
          champ.taskKind === taskKind &&
          champ.engineId === engineId &&
          champ.providerId === chosen.providerId &&
          champ.modelId === chosen.model,
      );
      input.scorecardStore?.recordRoutingDecision({
        at: nowIso,
        decision: "routed",
        engineId,
        modelId: chosen.model,
        providerId: chosen.providerId,
        reason: isPromotedChamp
          ? `Routed ${role} (${taskKind}) to promoted champion ${chosen.providerId}/${chosen.model}.`
          : `Routed ${role} (${taskKind}) to highest verified autonomous-value candidate ${chosen.providerId}/${chosen.model}.`,
        role,
        taskKind,
      });
    }
  }

  return {
    routes: next,
    skippedLockedRoles,
    skippedPinnedRoles,
    updatedRoles,
  };
}

/** Run the paired gate on eligible Auto candidates before ranking. No model calls. */
export function applyReadyCodingTrials(
  store: ModelScorecardStoreV1,
  candidates: readonly AvailableModelV1[],
  now: Date,
): void {
  const state = store.load();
  const champion = Object.values(state.champions ?? {}).find(
    (c) =>
      c.taskKind === "coding" &&
      c.engineId === "native" &&
      c.evidenceRegime === CURRENT_AUTO_EVIDENCE_REGIME,
  );
  if (!champion) return;
  for (const trial of state.pairedTrials ?? []) {
    if (
      trial.taskKind !== "coding" ||
      trial.engineId !== "native" ||
      trial.evidenceRegime !== CURRENT_AUTO_EVIDENCE_REGIME ||
      trial.lastDecision ||
      trial.cases.length < DEFAULT_PAIRED_MIN_MATCHED_CASES ||
      trial.incumbentProviderId !== champion.providerId ||
      trial.incumbentModelId !== champion.modelId
    )
      continue;
    const model = candidates.find(
      (m) =>
        m.model === trial.challengerModelId &&
        m.providerId === trial.challengerProviderId,
    );
    if (!model || !codingCandidateEligible(model)) continue;
    const result = store.evaluatePairedPromotionForSlot({
      at: now.toISOString(),
      taskKind: "coding",
      engineId: "native",
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      incumbentModelId: champion.modelId,
      incumbentProviderId: champion.providerId,
      challengerModelId: model.model,
      challengerProviderId: model.providerId,
      qualification: {
        available: true,
        contextWindowTokens: model.contextTokens ?? 0,
        dataClass: "internal",
        isLocal: model.isLocal === true,
        localOnly: false,
        modelId: model.model,
        providerId: model.providerId,
        policyAllowed: true,
        permitsDataClass: model.permitsDataClass === true,
        pricingKnown: true,
        quotaAvailable: true,
        supportsImages: model.supportsImageInput === true,
        supportsTools: model.supportsTools === true,
        requiredTools: true,
      },
    });
    if (result.evaluation?.decision === "promote") break;
  }
}
