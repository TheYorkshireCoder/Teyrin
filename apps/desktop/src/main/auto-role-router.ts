/**
 * Deterministic role-based Auto router (Phases 1.2–1.5).
 *
 * Implements:
 * - 3 model-selection approaches: `auto`, `manual`, `custom`
 * - 3 Auto presets: `economy`, `balanced` (recommended default), `maximum`
 * - 12 configurable roles mapped cleanly onto task categories
 *
 * Neutrality & Determinism:
 * - Zero hardcoded model-name, brand, family, endpoint, or subscription bonuses
 *   in default routing.
 * - Qualified `production` candidates are ranked by a single deterministic
 *   whole-set rule (never a non-transitive pairwise comparator):
 *     filter once -> find best eligible reliability once -> keep candidates
 *     within 2 percentage points -> lowest verified cost per accepted task ->
 *     fastest -> stable opaque route ID tie-break.
 * - Every call emits a structured `RouteDecisionRecordV1` listing eligible
 *   candidates, exclusions with exact reason, chosen route, fallback reason,
 *   and outcome fields.
 */
import { createHash } from "node:crypto";
import type { AvailableModelV1, RoutingPresetV1 } from "./model-routes.js";
import type { ModelQualificationRecordV1 } from "./model-qualification.js";
import {
  type AutoRoleIdV1,
  type TaskClassificationResultV1,
} from "./task-classifier.js";

export type ModelSelectionApproachV1 = "auto" | "custom" | "manual";

export type AutoPresetTierV1 = "balanced" | "economy" | "maximum";

export interface RoleRouteRefV1 {
  readonly model: string;
  readonly providerId: string;
}

export type CustomRoleAssignmentsV1 = Partial<
  Record<AutoRoleIdV1, RoleRouteRefV1>
>;

export interface RoleProfileRuleV1 {
  readonly preferredFamilies: readonly string[];
  readonly preferredMaxPromptUsdPerM?: number;
  readonly preferLocal?: boolean;
  readonly preferSpeed?: boolean;
  readonly preferSubscription?: boolean;
  readonly requireStrongCoding?: boolean;
}

export type RoleRoutingProfileConfigV1 = Readonly<
  Record<AutoPresetTierV1, Readonly<Record<AutoRoleIdV1, RoleProfileRuleV1>>>
>;

export const AUTO_ROLE_IDS_V1: readonly AutoRoleIdV1[] = [
  "task_classifier",
  "general_assistant",
  "fast_assistant",
  "researcher",
  "document_specialist",
  "routine_coding_worker",
  "complex_coding_worker",
  "architect",
  "independent_reviewer",
  "verification_specialist",
  "recovery_specialist",
  "local_offline_assistant",
] as const;

export const AUTO_ROLE_LABELS_V1: Readonly<Record<AutoRoleIdV1, string>> = {
  architect: "Architect & planner",
  complex_coding_worker: "Complex coding worker",
  document_specialist: "Document specialist",
  fast_assistant: "Fast assistant",
  general_assistant: "General assistant",
  independent_reviewer: "Independent reviewer",
  local_offline_assistant: "Local/offline assistant",
  recovery_specialist: "Recovery specialist",
  researcher: "Researcher",
  routine_coding_worker: "Routine coding worker",
  task_classifier: "Task classifier",
  verification_specialist: "Verification specialist",
};

/**
 * Default neutral role profile table.
 *
 * Contains zero vendor, brand, model-name, family, or endpoint preferences.
 * Eligibility and ranking depend strictly on task requirements, capabilities,
 * policy, cost discipline, and qualified production evidence.
 */
export const DEFAULT_ROLE_ROUTING_CONFIG_V1: RoleRoutingProfileConfigV1 = {
  balanced: {
    architect: {
      preferredFamilies: [],
      requireStrongCoding: true,
    },
    complex_coding_worker: {
      preferredFamilies: [],
      requireStrongCoding: true,
    },
    document_specialist: {
      preferredFamilies: [],
    },
    fast_assistant: {
      preferSpeed: true,
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 1.0,
    },
    general_assistant: {
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 5.0,
    },
    independent_reviewer: {
      preferredFamilies: [],
      requireStrongCoding: true,
    },
    local_offline_assistant: {
      preferLocal: true,
      preferredFamilies: [],
    },
    recovery_specialist: {
      preferredFamilies: [],
      requireStrongCoding: true,
    },
    researcher: {
      preferredFamilies: [],
    },
    routine_coding_worker: {
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 2.0,
      requireStrongCoding: true,
    },
    task_classifier: {
      preferSpeed: true,
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 1.0,
    },
    verification_specialist: {
      preferredFamilies: [],
      requireStrongCoding: true,
    },
  },
  economy: {
    architect: {
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 1.5,
      requireStrongCoding: true,
    },
    complex_coding_worker: {
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 1.0,
      requireStrongCoding: true,
    },
    document_specialist: {
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 1.0,
    },
    fast_assistant: {
      preferLocal: false,
      preferSpeed: true,
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 0.5,
    },
    general_assistant: {
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 0.6,
    },
    independent_reviewer: {
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 1.5,
    },
    local_offline_assistant: {
      preferLocal: true,
      preferredFamilies: [],
    },
    recovery_specialist: {
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 1.5,
    },
    researcher: {
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 1.0,
    },
    routine_coding_worker: {
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 0.5,
      requireStrongCoding: true,
    },
    task_classifier: {
      preferSpeed: true,
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 0.3,
    },
    verification_specialist: {
      preferredFamilies: [],
      preferredMaxPromptUsdPerM: 0.8,
    },
  },
  maximum: {
    architect: {
      preferredFamilies: [],
      requireStrongCoding: true,
    },
    complex_coding_worker: {
      preferredFamilies: [],
      requireStrongCoding: true,
    },
    document_specialist: {
      preferredFamilies: [],
    },
    fast_assistant: {
      preferSpeed: true,
      preferredFamilies: [],
    },
    general_assistant: {
      preferredFamilies: [],
    },
    independent_reviewer: {
      preferredFamilies: [],
      requireStrongCoding: true,
    },
    local_offline_assistant: {
      preferLocal: true,
      preferredFamilies: [],
    },
    recovery_specialist: {
      preferredFamilies: [],
      requireStrongCoding: true,
    },
    researcher: {
      preferredFamilies: [],
    },
    routine_coding_worker: {
      preferredFamilies: [],
      requireStrongCoding: true,
    },
    task_classifier: {
      preferSpeed: true,
      preferredFamilies: [],
    },
    verification_specialist: {
      preferredFamilies: [],
      requireStrongCoding: true,
    },
  },
};

export function autoPresetTierFromRoutingPreset(
  preset: RoutingPresetV1,
): AutoPresetTierV1 {
  if (preset === "maximum_quality") return "maximum";
  if (preset === "cheapest_verified" || preset === "autonomous_value") {
    return "economy";
  }
  return "balanced";
}

export function routingPresetFromAutoTier(
  tier: AutoPresetTierV1,
): RoutingPresetV1 {
  if (tier === "economy") return "cheapest_verified";
  if (tier === "maximum") return "maximum_quality";
  return "balanced";
}

export const BALANCED_RELIABILITY_BAND_PCT = 2 as const;
const RELIABILITY_EPSILON = 1e-9;

export type RouteCandidateExclusionReasonV1 =
  | "cooldown"
  | "deprecated_or_retired"
  | "insufficient_context"
  | "local_only"
  | "manual_lock_excluded"
  | "missing_structured_output"
  | "missing_tools"
  | "missing_vision"
  | "policy_disallowed"
  | "spend_limit_exceeded"
  | "unhealthy_provider";

export interface RouteDecisionCandidateV1 {
  readonly avgLatencyMs?: number;
  readonly evidenceTier: 0 | 1 | 2;
  readonly model: string;
  readonly providerId: string;
  readonly reliabilityPct?: number;
  readonly routeId: string;
  readonly verifiedCostUsd?: number;
}

export interface RouteDecisionExclusionV1 {
  readonly detail: string;
  readonly model: string;
  readonly providerId: string;
  readonly reason: RouteCandidateExclusionReasonV1;
  readonly routeId: string;
}

export interface RouteDecisionOutcomeV1 {
  readonly acceptedTask?: boolean;
  readonly actualCostUsd?: number;
  readonly latencyMs?: number;
  readonly notes?: string;
  readonly status: "accepted" | "failed" | "pending" | "rejected";
}

export const ROUTE_DECISION_V1_VERSION = "route-decision-v1" as const;

export interface RouteDecisionRecordV1 {
  readonly approach: ModelSelectionApproachV1;
  readonly balancedBandFloorPct?: number;
  readonly bestEligibleReliabilityPct?: number;
  readonly chosenRoute?: RouteDecisionCandidateV1;
  readonly eligibleCandidates: readonly RouteDecisionCandidateV1[];
  readonly exclusions: readonly RouteDecisionExclusionV1[];
  readonly fallbackReason?: string;
  readonly outcome: RouteDecisionOutcomeV1;
  readonly preset: AutoPresetTierV1;
  readonly role: AutoRoleIdV1;
  readonly usedFallback: boolean;
  readonly version: typeof ROUTE_DECISION_V1_VERSION;
}

export interface WholeSetRankCandidateV1 {
  readonly avgLatencyMs?: number;
  readonly model: string;
  readonly providerId: string;
  readonly reliabilityPct?: number;
  readonly verifiedCostUsd?: number;
}

/**
 * Deterministic, opaque, permutation-invariant route ID with zero
 * alphabetical vendor bias.
 */
export function opaqueRouteId(candidate: {
  readonly model: string;
  readonly providerId: string;
}): string {
  return createHash("sha256")
    .update(`${candidate.providerId}\u0000${candidate.model}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

function safeAscDiff(
  left: number | undefined,
  right: number | undefined,
): number {
  const lValid = typeof left === "number" && Number.isFinite(left);
  const rValid = typeof right === "number" && Number.isFinite(right);
  if (!lValid && !rValid) return 0;
  if (!lValid) return 1;
  if (!rValid) return -1;
  return left! === right! ? 0 : left! - right!;
}

function safeDescDiff(
  left: number | undefined,
  right: number | undefined,
): number {
  return safeAscDiff(right, left);
}

function safeLatencyDiff(
  left: number | undefined,
  right: number | undefined,
): number {
  const lValid = typeof left === "number" && Number.isFinite(left) && left >= 0;
  const rValid =
    typeof right === "number" && Number.isFinite(right) && right >= 0;
  if (!lValid && !rValid) return 0;
  if (!lValid) return 1;
  if (!rValid) return -1;
  return left! === right! ? 0 : left! - right!;
}

function compareOpaqueRouteId(
  left: { readonly model: string; readonly providerId: string },
  right: { readonly model: string; readonly providerId: string },
): number {
  const leftId = opaqueRouteId(left);
  const rightId = opaqueRouteId(right);
  if (leftId < rightId) return -1;
  if (leftId > rightId) return 1;
  return 0;
}

function compareCostLatencyId(
  left: WholeSetRankCandidateV1,
  right: WholeSetRankCandidateV1,
): number {
  const costDiff = safeAscDiff(left.verifiedCostUsd, right.verifiedCostUsd);
  if (costDiff !== 0) return costDiff;

  const latDiff = safeLatencyDiff(left.avgLatencyMs, right.avgLatencyMs);
  if (latDiff !== 0) return latDiff;

  return compareOpaqueRouteId(left, right);
}

/**
 * Deterministic whole-set ranking rule (strictly transitive and
 * permutation-invariant):
 *
 * - `balanced`: Find the best eligible reliability ONCE across the remaining
 *   set, keep all candidates within 2 percentage points of it, pick lowest
 *   verified cost per accepted task -> fastest -> stable opaque route ID.
 *   Peels iteratively so the entire fallback order is permutation-invariant.
 * - `economy`: Lowest verified cost per accepted task -> highest reliability ->
 *   fastest -> stable opaque route ID.
 * - `maximum`: Highest reliability -> lowest verified cost per accepted task ->
 *   fastest -> stable opaque route ID.
 */
export function rankWholeSetCandidatesV1<T extends WholeSetRankCandidateV1>(
  candidates: readonly T[],
  preset: AutoPresetTierV1,
  bandPct: number = BALANCED_RELIABILITY_BAND_PCT,
): {
  readonly balancedBandFloorPct?: number;
  readonly bestEligibleReliabilityPct?: number;
  readonly ordered: readonly T[];
} {
  if (candidates.length === 0) {
    return { ordered: [] };
  }

  let bestEligibleReliabilityPct: number | undefined;
  for (const candidate of candidates) {
    if (
      typeof candidate.reliabilityPct === "number" &&
      Number.isFinite(candidate.reliabilityPct)
    ) {
      if (
        bestEligibleReliabilityPct === undefined ||
        candidate.reliabilityPct > bestEligibleReliabilityPct
      ) {
        bestEligibleReliabilityPct = candidate.reliabilityPct;
      }
    }
  }

  if (preset === "economy") {
    const isUnreliable = (candidate: WholeSetRankCandidateV1): boolean =>
      typeof candidate.reliabilityPct === "number" &&
      Number.isFinite(candidate.reliabilityPct) &&
      candidate.reliabilityPct < 75;
    const ordered = [...candidates].sort((left, right) => {
      // Reliability floor: an inferior (<75%) cheap model must never displace
      // a reliable or unmeasured candidate purely on lower cost.
      const relFloorDiff =
        (isUnreliable(left) ? 1 : 0) - (isUnreliable(right) ? 1 : 0);
      if (relFloorDiff !== 0) return relFloorDiff;
      const costDiff = safeAscDiff(left.verifiedCostUsd, right.verifiedCostUsd);
      if (costDiff !== 0) return costDiff;
      const relDiff = safeDescDiff(left.reliabilityPct, right.reliabilityPct);
      if (relDiff !== 0) return relDiff;
      const latDiff = safeLatencyDiff(left.avgLatencyMs, right.avgLatencyMs);
      if (latDiff !== 0) return latDiff;
      return compareOpaqueRouteId(left, right);
    });
    return {
      ...(bestEligibleReliabilityPct !== undefined
        ? { bestEligibleReliabilityPct }
        : {}),
      ordered,
    };
  }

  if (preset === "maximum") {
    const ordered = [...candidates].sort((left, right) => {
      const relDiff = safeDescDiff(left.reliabilityPct, right.reliabilityPct);
      if (relDiff !== 0) return relDiff;
      return compareCostLatencyId(left, right);
    });
    return {
      ...(bestEligibleReliabilityPct !== undefined
        ? { bestEligibleReliabilityPct }
        : {}),
      ordered,
    };
  }

  // Balanced: whole-set peeling so winner AND full fallback order are
  // strictly transitive and independent of input order.
  const balancedBandFloorPct =
    bestEligibleReliabilityPct !== undefined
      ? bestEligibleReliabilityPct - bandPct
      : undefined;

  const remaining = [...candidates];
  const ordered: T[] = [];
  while (remaining.length > 0) {
    let roundBest: number | undefined;
    for (const candidate of remaining) {
      if (
        typeof candidate.reliabilityPct === "number" &&
        Number.isFinite(candidate.reliabilityPct)
      ) {
        if (roundBest === undefined || candidate.reliabilityPct > roundBest) {
          roundBest = candidate.reliabilityPct;
        }
      }
    }

    const floor = roundBest !== undefined ? roundBest - bandPct : undefined;
    const inBand: T[] = [];
    const outOfBand: T[] = [];
    for (const candidate of remaining) {
      const rel = candidate.reliabilityPct;
      if (
        floor === undefined ||
        (typeof rel === "number" &&
          Number.isFinite(rel) &&
          rel >= floor - RELIABILITY_EPSILON)
      ) {
        inBand.push(candidate);
      } else {
        outOfBand.push(candidate);
      }
    }

    inBand.sort(compareCostLatencyId);
    ordered.push(...inBand);
    remaining.length = 0;
    remaining.push(...outOfBand);
  }

  return {
    ...(balancedBandFloorPct !== undefined ? { balancedBandFloorPct } : {}),
    ...(bestEligibleReliabilityPct !== undefined
      ? { bestEligibleReliabilityPct }
      : {}),
    ordered,
  };
}

export interface DeterministicRouteInputV1 {
  readonly activeEvidenceRegime?: string;
  readonly approach: ModelSelectionApproachV1;
  readonly availableModels: readonly AvailableModelV1[];
  readonly classification: TaskClassificationResultV1;
  readonly cooldownKeys?: ReadonlySet<string>;
  readonly customFallbacks?: readonly RoleRouteRefV1[];
  readonly customRoles?: CustomRoleAssignmentsV1;
  readonly excludedByPolicy?: ReadonlySet<string>;
  readonly localOnly?: boolean;
  readonly manualFallbackAllowed?: boolean;
  readonly manualSelection?: RoleRouteRefV1;
  readonly permittedRouteKeys?: ReadonlySet<string>;
  readonly preset: AutoPresetTierV1;
  readonly qualificationRecords?: readonly ModelQualificationRecordV1[];
  readonly roleConfig?: RoleRoutingProfileConfigV1;
  readonly requiredContextTokens?: number;
  readonly routeLatencyMs?:
    ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  readonly spendLimitUsd?: number;
  readonly supportsStructuredOutput?: (model: AvailableModelV1) => boolean;
  readonly supportsTools?: (model: AvailableModelV1) => boolean;
  readonly unhealthyProviders?: ReadonlySet<string>;
}

export interface DeterministicRouteDecisionV1 {
  readonly approach: ModelSelectionApproachV1;
  readonly candidateOrder: readonly AvailableModelV1[];
  readonly fallbackAllowed: boolean;
  readonly locked: boolean;
  readonly preset: AutoPresetTierV1;
  readonly reason: string;
  readonly role: AutoRoleIdV1;
  readonly routeDecision: RouteDecisionRecordV1;
  readonly selected: AvailableModelV1 | undefined;
  readonly usedFallback: boolean;
}

function routeKey(model: {
  readonly model: string;
  readonly providerId: string;
}): string {
  return `${model.providerId}::${model.model}`;
}

function lookupLatencyMs(
  model: AvailableModelV1,
  input: DeterministicRouteInputV1,
): number | undefined {
  const qualEv = findQualificationRecord(model, input.qualificationRecords)
    ?.evidence as { readonly avgLatencyMs?: number } | undefined;
  if (
    typeof qualEv?.avgLatencyMs === "number" &&
    Number.isFinite(qualEv.avgLatencyMs) &&
    qualEv.avgLatencyMs >= 0
  ) {
    return qualEv.avgLatencyMs;
  }
  const map = input.routeLatencyMs;
  if (!map) return undefined;
  const key = routeKey(model);
  const raw =
    map instanceof Map
      ? (map.get(key) ?? map.get(model.model))
      : ((map as Readonly<Record<string, number>>)[key] ??
        (map as Readonly<Record<string, number>>)[model.model]);
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
    ? raw
    : undefined;
}

function findQualificationRecord(
  model: AvailableModelV1,
  records: readonly ModelQualificationRecordV1[] | undefined,
): ModelQualificationRecordV1 | undefined {
  if (!records || records.length === 0) return undefined;
  return records.find(
    (entry) =>
      entry.providerId === model.providerId && entry.modelId === model.model,
  );
}

function evidenceTier(
  model: AvailableModelV1,
  records: readonly ModelQualificationRecordV1[] | undefined,
  activeEvidenceRegime?: string,
): 0 | 1 | 2 {
  const match = findQualificationRecord(model, records);
  if (!match) return 1;
  if (match.stage === "deprecated" || match.stage === "retired") return 0;
  if (
    match.stage === "production" &&
    (!activeEvidenceRegime ||
      match.evidence?.evidenceRegime === activeEvidenceRegime)
  ) {
    return 2;
  }
  return 1;
}

function candidateCostProxy(model: AvailableModelV1): number {
  if (model.isLocal) return 0;
  const prompt = model.promptPerMillionTokens;
  const completion = model.completionPerMillionTokens;
  if (
    prompt !== undefined &&
    Number.isFinite(prompt) &&
    completion !== undefined &&
    Number.isFinite(completion)
  ) {
    return prompt * 0.7 + completion * 0.3;
  }
  return Number.POSITIVE_INFINITY;
}

function evaluateCandidateExclusion(
  model: AvailableModelV1,
  input: DeterministicRouteInputV1,
):
  | {
      readonly detail: string;
      readonly reason: RouteCandidateExclusionReasonV1;
    }
  | undefined {
  const key = routeKey(model);
  const qualMatch = findQualificationRecord(model, input.qualificationRecords);
  if (qualMatch?.stage === "deprecated" || qualMatch?.stage === "retired") {
    return {
      detail: "Qualification stage is deprecated or retired.",
      reason: "deprecated_or_retired",
    };
  }
  if (model.permitsDataClass === false) {
    return {
      detail: "Data classification policy prohibits this route.",
      reason: "policy_disallowed",
    };
  }
  if (
    input.excludedByPolicy?.has(model.providerId) ||
    input.excludedByPolicy?.has(key)
  ) {
    return {
      detail: "Explicit routing policy excludes this route.",
      reason: "policy_disallowed",
    };
  }
  if (
    input.permittedRouteKeys &&
    !input.permittedRouteKeys.has(model.providerId) &&
    !input.permittedRouteKeys.has(key)
  ) {
    return {
      detail: "Route is not included in the permitted allowlist.",
      reason: "policy_disallowed",
    };
  }
  if (input.localOnly && model.isLocal !== true) {
    return {
      detail: "Local-only scope forbids non-local routes.",
      reason: "local_only",
    };
  }
  if (
    input.classification.requiresVision &&
    model.supportsImageInput !== true
  ) {
    return {
      detail: "Task requires image input capability.",
      reason: "missing_vision",
    };
  }
  if (
    input.classification.requiresTools &&
    input.supportsTools &&
    !input.supportsTools(model)
  ) {
    return {
      detail: "Task requires tool-calling capability.",
      reason: "missing_tools",
    };
  }
  if (
    input.classification.requiresStructuredOutput &&
    input.supportsStructuredOutput &&
    !input.supportsStructuredOutput(model)
  ) {
    return {
      detail: "Task requires structured output capability.",
      reason: "missing_structured_output",
    };
  }
  if (
    input.requiredContextTokens !== undefined &&
    input.requiredContextTokens > 0 &&
    model.contextTokens !== undefined &&
    model.contextTokens > 0 &&
    model.contextTokens < input.requiredContextTokens
  ) {
    return {
      detail: `Context window ${model.contextTokens} is below required ${input.requiredContextTokens} tokens.`,
      reason: "insufficient_context",
    };
  }
  if (
    input.spendLimitUsd !== undefined &&
    Number.isFinite(input.spendLimitUsd)
  ) {
    const qualEv = findQualificationRecord(
      model,
      input.qualificationRecords,
    )?.evidence;
    const verifiedCost = qualEv?.costPerVerifiedCompletionUsd;
    if (
      verifiedCost !== undefined &&
      Number.isFinite(verifiedCost) &&
      verifiedCost > input.spendLimitUsd
    ) {
      return {
        detail: `Verified cost $${verifiedCost.toFixed(4)} exceeds spend limit $${input.spendLimitUsd.toFixed(4)}.`,
        reason: "spend_limit_exceeded",
      };
    }
  }
  if (input.unhealthyProviders?.has(model.providerId)) {
    return {
      detail: `Provider ${model.providerId} is marked unhealthy.`,
      reason: "unhealthy_provider",
    };
  }
  if (
    input.cooldownKeys?.has(model.providerId) ||
    input.cooldownKeys?.has(key)
  ) {
    return {
      detail: "Route is currently in failure cooldown.",
      reason: "cooldown",
    };
  }
  return undefined;
}

function toDecisionCandidate(
  model: AvailableModelV1,
  input: DeterministicRouteInputV1,
): RouteDecisionCandidateV1 {
  const qualEv = findQualificationRecord(
    model,
    input.qualificationRecords,
  )?.evidence;
  const tier = evidenceTier(
    model,
    input.qualificationRecords,
    input.activeEvidenceRegime,
  );
  const avgLatencyMs = lookupLatencyMs(model, input);
  const reliabilityPct =
    typeof qualEv?.reliabilityPct === "number" &&
    Number.isFinite(qualEv.reliabilityPct)
      ? qualEv.reliabilityPct
      : undefined;
  const verifiedCostUsd =
    typeof qualEv?.costPerVerifiedCompletionUsd === "number" &&
    Number.isFinite(qualEv.costPerVerifiedCompletionUsd)
      ? qualEv.costPerVerifiedCompletionUsd
      : undefined;
  return {
    ...(avgLatencyMs !== undefined ? { avgLatencyMs } : {}),
    evidenceTier: tier,
    model: model.model,
    providerId: model.providerId,
    ...(reliabilityPct !== undefined ? { reliabilityPct } : {}),
    routeId: opaqueRouteId(model),
    ...(verifiedCostUsd !== undefined ? { verifiedCostUsd } : {}),
  };
}

function tierRank(model: AvailableModelV1): number {
  if (model.tier === "flagship") return 2;
  if (model.tier === "strong") return 1;
  return 0;
}

/**
 * Neutral cold-start scoring using only capability, role requirements, cost
 * discipline, and health. Zero model-name, brand, family, provider, or
 * hardcoded subscription bonuses.
 */
function scoreColdStartCandidate(
  model: AvailableModelV1,
  rule: RoleProfileRuleV1,
  input: DeterministicRouteInputV1,
): number {
  let score = 0;

  const match = findQualificationRecord(model, input.qualificationRecords);
  if (match?.stage === "retired") {
    score -= 50;
  }

  // Local preference for offline/local roles vs avoiding undersized local models on strong coding roles.
  if (rule.preferLocal) {
    score += model.isLocal ? 120 : -80;
  } else if (model.isLocal && rule.requireStrongCoding) {
    score -= model.tier === "fast" ? 200 : 60;
  }

  // Cost discipline for preset tier (unknown pricing receives no free credit).
  const cost = candidateCostProxy(model);
  if (input.preset === "economy") {
    if (Number.isFinite(cost)) {
      score += Math.max(-40, 30 - cost * 12);
    } else {
      score -= 25;
    }
  } else if (input.preset === "balanced") {
    if (
      rule.preferredMaxPromptUsdPerM !== undefined &&
      model.promptPerMillionTokens !== undefined
    ) {
      if (model.promptPerMillionTokens <= rule.preferredMaxPromptUsdPerM) {
        score += 12;
      } else {
        score -= 18;
      }
    }
    if (!Number.isFinite(cost) && !model.isLocal) {
      score -= 20;
    }
  } else if (input.preset === "maximum") {
    if (model.tier === "flagship") score += 120;
    else if (model.tier === "strong") score += 10;
  }

  if (rule.preferSpeed && model.tier === "fast") score += 14;

  return score;
}

function rankColdStartTier(
  models: readonly AvailableModelV1[],
  rule: RoleProfileRuleV1,
  input: DeterministicRouteInputV1,
): readonly AvailableModelV1[] {
  return [...models].sort((left, right) => {
    if (rule.preferLocal) {
      const localDiff = (left.isLocal ? 0 : 1) - (right.isLocal ? 0 : 1);
      if (localDiff !== 0) return localDiff;
    }

    const scoreDiff =
      scoreColdStartCandidate(right, rule, input) -
      scoreColdStartCandidate(left, rule, input);
    if (scoreDiff !== 0) return scoreDiff;

    if (input.preset === "maximum") {
      const tDiff = tierRank(right) - tierRank(left);
      if (tDiff !== 0) return tDiff;
    }

    const costDiff = safeAscDiff(
      candidateCostProxy(left),
      candidateCostProxy(right),
    );
    if (costDiff !== 0) return costDiff;

    const latDiff = safeLatencyDiff(
      lookupLatencyMs(left, input),
      lookupLatencyMs(right, input),
    );
    if (latDiff !== 0) return latDiff;

    return compareOpaqueRouteId(left, right);
  });
}

/**
 * Resolves a deterministic, explainable, vendor-neutral route for a classified
 * task and emits a structured `RouteDecisionRecordV1`.
 */
export function selectDeterministicRoleRouteV1(
  input: DeterministicRouteInputV1,
): DeterministicRouteDecisionV1 {
  const role: AutoRoleIdV1 = input.localOnly
    ? "local_offline_assistant"
    : input.classification.recommendedRole;
  const roleLabel = AUTO_ROLE_LABELS_V1[role];
  const config = input.roleConfig ?? DEFAULT_ROLE_ROUTING_CONFIG_V1;
  const rule = config[input.preset][role];

  // Single filter pass: policy, local scope, permissions, capabilities, spend, health.
  const eligibleModels: AvailableModelV1[] = [];
  const exclusions: RouteDecisionExclusionV1[] = [];
  for (const candidate of input.availableModels) {
    const excluded = evaluateCandidateExclusion(candidate, input);
    if (excluded) {
      exclusions.push({
        detail: excluded.detail,
        model: candidate.model,
        providerId: candidate.providerId,
        reason: excluded.reason,
        routeId: opaqueRouteId(candidate),
      });
    } else {
      eligibleModels.push(candidate);
    }
  }

  // MANUAL APPROACH: strictly locked unless the user explicitly opted into fallback.
  if (input.approach === "manual" && input.manualSelection) {
    const manualFallbackAllowed = input.manualFallbackAllowed === true;
    const pinned = eligibleModels.find(
      (candidate) =>
        candidate.providerId === input.manualSelection!.providerId &&
        candidate.model === input.manualSelection!.model,
    );

    if (pinned) {
      const rest = manualFallbackAllowed
        ? eligibleModels.filter((entry) => entry !== pinned)
        : [];
      const manualExclusions: RouteDecisionExclusionV1[] = manualFallbackAllowed
        ? exclusions
        : [
            ...exclusions,
            ...eligibleModels
              .filter((entry) => entry !== pinned)
              .map((entry) => ({
                detail: `Excluded because manual lock pins ${pinned.providerId}/${pinned.model}.`,
                model: entry.model,
                providerId: entry.providerId,
                reason: "manual_lock_excluded" as const,
                routeId: opaqueRouteId(entry),
              })),
          ];
      const eligibleRecords = (
        manualFallbackAllowed ? [pinned, ...rest] : [pinned]
      ).map((m) => toDecisionCandidate(m, input));
      const chosenRecord = eligibleRecords[0];
      return {
        approach: "manual",
        candidateOrder: manualFallbackAllowed ? [pinned, ...rest] : [pinned],
        fallbackAllowed: manualFallbackAllowed,
        locked: !manualFallbackAllowed,
        preset: input.preset,
        reason: manualFallbackAllowed
          ? `Manual selection ${pinned.label ?? pinned.model} (fallback explicitly enabled).`
          : `Manual selection locked to ${pinned.label ?? pinned.model}.`,
        role,
        routeDecision: {
          approach: "manual",
          ...(chosenRecord ? { chosenRoute: chosenRecord } : {}),
          eligibleCandidates: eligibleRecords,
          exclusions: manualExclusions,
          outcome: { status: "pending" },
          preset: input.preset,
          role,
          usedFallback: false,
          version: ROUTE_DECISION_V1_VERSION,
        },
        selected: pinned,
        usedFallback: false,
      };
    }

    if (!manualFallbackAllowed) {
      const manualExclusions: RouteDecisionExclusionV1[] = [
        ...exclusions,
        ...eligibleModels.map((entry) => ({
          detail: `Excluded because manual lock pins unavailable model ${input.manualSelection!.providerId}/${input.manualSelection!.model}.`,
          model: entry.model,
          providerId: entry.providerId,
          reason: "manual_lock_excluded" as const,
          routeId: opaqueRouteId(entry),
        })),
      ];
      return {
        approach: "manual",
        candidateOrder: [],
        fallbackAllowed: false,
        locked: true,
        preset: input.preset,
        reason: `Manual model ${input.manualSelection.providerId}/${input.manualSelection.model} is locked and unavailable; fallback is disabled.`,
        role,
        routeDecision: {
          approach: "manual",
          eligibleCandidates: [],
          exclusions: manualExclusions,
          fallbackReason: `Manual model ${input.manualSelection.providerId}/${input.manualSelection.model} is locked and unavailable; fallback is disabled.`,
          outcome: { status: "pending" },
          preset: input.preset,
          role,
          usedFallback: false,
          version: ROUTE_DECISION_V1_VERSION,
        },
        selected: undefined,
        usedFallback: false,
      };
    }
  }

  // Partition active eligible candidates into governed evidence tiers:
  // production (2) > cold-start/unpromoted (1). Retired/deprecated routes
  // were already excluded above before building any callable or fallback list.
  const productionModels: AvailableModelV1[] = [];
  const coldStartModels: AvailableModelV1[] = [];
  for (const candidate of eligibleModels) {
    const tier = evidenceTier(
      candidate,
      input.qualificationRecords,
      input.activeEvidenceRegime,
    );
    if (tier === 2) productionModels.push(candidate);
    else coldStartModels.push(candidate);
  }

  // Local-first roles keep local models ahead of non-local models across tiers.
  const productionLocal = rule.preferLocal
    ? productionModels.filter((m) => m.isLocal === true)
    : [];
  const productionNonLocal = rule.preferLocal
    ? productionModels.filter((m) => m.isLocal !== true)
    : productionModels;

  const rankedProductionLocal = rankWholeSetCandidatesV1(
    productionLocal.map((model) => {
      const qualEv = findQualificationRecord(
        model,
        input.qualificationRecords,
      )?.evidence;
      return {
        avgLatencyMs: lookupLatencyMs(model, input),
        model: model.model,
        providerId: model.providerId,
        raw: model,
        reliabilityPct: qualEv?.reliabilityPct,
        verifiedCostUsd:
          qualEv?.costPerVerifiedCompletionUsd ?? candidateCostProxy(model),
      };
    }),
    input.preset,
  );
  const rankedProductionNonLocal = rankWholeSetCandidatesV1(
    productionNonLocal.map((model) => {
      const qualEv = findQualificationRecord(
        model,
        input.qualificationRecords,
      )?.evidence;
      return {
        avgLatencyMs: lookupLatencyMs(model, input),
        model: model.model,
        providerId: model.providerId,
        raw: model,
        reliabilityPct: qualEv?.reliabilityPct,
        verifiedCostUsd:
          qualEv?.costPerVerifiedCompletionUsd ?? candidateCostProxy(model),
      };
    }),
    input.preset,
  );

  const primaryBandStats =
    rankedProductionLocal.ordered.length > 0
      ? rankedProductionLocal
      : rankedProductionNonLocal;

  const scored: AvailableModelV1[] = [
    ...rankedProductionLocal.ordered.map((entry) => entry.raw),
    ...rankedProductionNonLocal.ordered.map((entry) => entry.raw),
    ...rankColdStartTier(coldStartModels, rule, input),
  ];

  const finalExclusions = exclusions;
  const eligibleForRecord = scored.map((m) => toDecisionCandidate(m, input));

  // CUSTOM APPROACH: honour the user's configured role team first, then custom fallbacks.
  if (input.approach === "custom" && input.customRoles) {
    const assigned = input.customRoles[role];
    const assignedCandidate = assigned
      ? eligibleModels.find(
          (candidate) =>
            candidate.providerId === assigned.providerId &&
            candidate.model === assigned.model,
        )
      : undefined;
    if (assignedCandidate) {
      const rest = scored.filter((entry) => entry !== assignedCandidate);
      const chosenRecord = toDecisionCandidate(assignedCandidate, input);
      return {
        approach: "custom",
        candidateOrder: [assignedCandidate, ...rest],
        fallbackAllowed: true,
        locked: false,
        preset: input.preset,
        reason: `Custom team assigned ${assignedCandidate.label ?? assignedCandidate.model} to ${roleLabel}.`,
        role,
        routeDecision: {
          approach: "custom",
          ...(primaryBandStats.balancedBandFloorPct !== undefined
            ? { balancedBandFloorPct: primaryBandStats.balancedBandFloorPct }
            : {}),
          ...(primaryBandStats.bestEligibleReliabilityPct !== undefined
            ? {
                bestEligibleReliabilityPct:
                  primaryBandStats.bestEligibleReliabilityPct,
              }
            : {}),
          chosenRoute: chosenRecord,
          eligibleCandidates: eligibleForRecord,
          exclusions: finalExclusions,
          outcome: { status: "pending" },
          preset: input.preset,
          role,
          usedFallback: false,
          version: ROUTE_DECISION_V1_VERSION,
        },
        selected: assignedCandidate,
        usedFallback: false,
      };
    }
    if (input.customFallbacks && input.customFallbacks.length > 0) {
      for (const fallbackRef of input.customFallbacks) {
        const fb = eligibleModels.find(
          (candidate) =>
            candidate.providerId === fallbackRef.providerId &&
            candidate.model === fallbackRef.model,
        );
        if (fb) {
          const fallbackReason = `Custom team primary for ${roleLabel} was unavailable; used custom fallback ${fb.providerId}/${fb.model}.`;
          const chosenRecord = toDecisionCandidate(fb, input);
          return {
            approach: "custom",
            candidateOrder: [fb, ...scored.filter((entry) => entry !== fb)],
            fallbackAllowed: true,
            locked: false,
            preset: input.preset,
            reason: `Custom fallback ${fb.label ?? fb.model} used for ${roleLabel}.`,
            role,
            routeDecision: {
              approach: "custom",
              ...(primaryBandStats.balancedBandFloorPct !== undefined
                ? {
                    balancedBandFloorPct: primaryBandStats.balancedBandFloorPct,
                  }
                : {}),
              ...(primaryBandStats.bestEligibleReliabilityPct !== undefined
                ? {
                    bestEligibleReliabilityPct:
                      primaryBandStats.bestEligibleReliabilityPct,
                  }
                : {}),
              chosenRoute: chosenRecord,
              eligibleCandidates: eligibleForRecord,
              exclusions: finalExclusions,
              fallbackReason,
              outcome: { status: "pending" },
              preset: input.preset,
              role,
              usedFallback: true,
              version: ROUTE_DECISION_V1_VERSION,
            },
            selected: fb,
            usedFallback: true,
          };
        }
      }
    }
  }

  const chosen = scored[0];
  const usedFallback =
    input.approach === "manual" &&
    input.manualFallbackAllowed === true &&
    chosen !== undefined;
  const fallbackReason = usedFallback
    ? `Locked manual model ${input.manualSelection?.providerId}/${input.manualSelection?.model} was unavailable; used explicitly permitted fallback ${chosen.providerId}/${chosen.model}.`
    : undefined;
  const chosenRecord = chosen ? toDecisionCandidate(chosen, input) : undefined;

  return {
    approach: input.approach,
    candidateOrder: scored,
    fallbackAllowed: true,
    locked: false,
    preset: input.preset,
    reason: chosen
      ? usedFallback
        ? `Locked manual model unavailable; used explicitly permitted fallback ${chosen.label ?? chosen.model} for ${roleLabel}.`
        : `Auto (${input.preset}) selected ${chosen.label ?? chosen.model} for ${roleLabel}.`
      : `No eligible healthy model is available for ${roleLabel}.`,
    role,
    routeDecision: {
      approach: input.approach,
      ...(primaryBandStats.balancedBandFloorPct !== undefined
        ? { balancedBandFloorPct: primaryBandStats.balancedBandFloorPct }
        : {}),
      ...(primaryBandStats.bestEligibleReliabilityPct !== undefined
        ? {
            bestEligibleReliabilityPct:
              primaryBandStats.bestEligibleReliabilityPct,
          }
        : {}),
      ...(chosenRecord ? { chosenRoute: chosenRecord } : {}),
      eligibleCandidates: eligibleForRecord,
      exclusions: finalExclusions,
      ...(fallbackReason ? { fallbackReason } : {}),
      outcome: { status: "pending" },
      preset: input.preset,
      role,
      usedFallback,
      version: ROUTE_DECISION_V1_VERSION,
    },
    selected: chosen,
    usedFallback,
  };
}
