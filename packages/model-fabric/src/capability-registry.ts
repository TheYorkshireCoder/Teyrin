import {
  DATA_CLASSIFICATION_RANK,
  type DataClassification,
  type ModelRequest,
  type ModelRole,
  type ProviderPromptCacheCapability,
} from "@teyrin/contracts";

export interface ModelPricing {
  readonly cacheCreationPerMillionTokens?: number;
  readonly cacheReadPerMillionTokens?: number;
  readonly completionPerMillionTokens: number;
  /**
   * The currency these rates are quoted in. Providers quote in their own
   * currency and Teyrin invents no exchange rate, so the currency has to travel
   * with the number rather than being assumed by a field name.
   */
  readonly currency: "GBP" | "USD";
  readonly promptPerMillionTokens: number;
}

/**
 * Where a capability fact came from. Live provider metadata may describe
 * availability and narrow supported parameters; it never widens Teyrin
 * authority, so a claim sourced from `provider_metadata` can only ever remove
 * a route from consideration, not add a competence to it.
 */
export type CapabilityProvenanceSource =
  | "manual_override"
  | "provider_metadata"
  | "reviewed_catalogue"
  | "teyrin_evaluation";

export interface CapabilityProvenance {
  readonly confidence: number;
  readonly effectiveFrom: string;
  readonly expiresAt?: string;
  readonly source: CapabilityProvenanceSource;
}

export interface ModelDataPolicy {
  /** Highest classification this route may carry. Unknown means public only. */
  readonly maximumClassification?: DataClassification;
  /** Runs entirely on the user's machine. */
  readonly local?: boolean;
  /** Declared residencies. Unknown means a residency requirement fails closed. */
  readonly residencies?: readonly string[];
  /** Evidenced zero data retention. */
  readonly zeroRetention?: boolean;
}

/**
 * A third-party benchmark result.
 *
 * Kept separate from Teyrin's own evaluations on purpose. A published index is
 * useful for ranking models Teyrin has not yet measured, but it is not evidence
 * that a model does Teyrin's work well, and the build pack is explicit that
 * Teyrin's own results decide eligibility. It is therefore discounted when
 * used for routing and never treated as a golden-set score.
 */
export interface ExternalBenchmarkV1 {
  readonly observedAt: string;
  /** Normalised to [0, 1] from whatever scale the index publishes. */
  readonly score: number;
  readonly source: string;
}

export interface ModelPerformanceEvidence {
  /** Published third-party result, used only where Teyrin has measured none. */
  readonly externalBenchmark?: ExternalBenchmarkV1;
  /** Teyrin golden-set score in [0, 1] by task family. */
  readonly goldenSetScores?: Readonly<Partial<Record<ModelRole, number>>>;
  readonly observedLatencyMs?: number;
}

export type ModelAvailability = "available" | "deprecated" | "unavailable";

export interface ModelCapability {
  readonly availability?: ModelAvailability;
  readonly contextTokens?: number;
  /**
   * Routes sharing a correlation group are the same underlying model reached a
   * different way. Independent review counts them once.
   */
  readonly correlationGroup?: string;
  readonly dataPolicy?: ModelDataPolicy;
  readonly displayName?: string;
  readonly effectiveFrom: string;
  readonly model: string;
  readonly performance?: ModelPerformanceEvidence;
  /**
   * Omitted when the price is unknown. Unknown is never treated as free; it
   * ranks below every known price and cannot satisfy a price ceiling.
   */
  readonly pricing?: ModelPricing;
  readonly promptCaching?: ProviderPromptCacheCapability;
  readonly provenance?: CapabilityProvenance;
  readonly provider: string;
  readonly roles: readonly ModelRole[];
  readonly supportsJsonSchema: boolean;
  readonly supportsReasoning?: boolean;
  readonly supportsToolCalling: boolean;
  readonly supportsVision: boolean;
  readonly underlyingModelFamily?: string;
}

/** Why a route was excluded, in a form that can be shown to the user. */
export interface RouteExclusion {
  readonly model: string;
  readonly provider: string;
  readonly reason: string;
}

export interface RouteDecision {
  readonly considered: number;
  readonly excluded: readonly RouteExclusion[];
  readonly fallback?: ModelCapability;
  readonly reason: string;
  readonly selected?: ModelCapability;
}

/**
 * Provenance-aware model eligibility. Hard policy is applied before any
 * quality or cost preference, so a cheaper or better-scoring route can never
 * be chosen out of a classification, residency or retention ceiling.
 */
export class CapabilityRegistry {
  private readonly capabilities = new Map<string, ModelCapability>();

  public register(capability: ModelCapability): void {
    if (Number.isNaN(Date.parse(capability.effectiveFrom))) {
      throw new TypeError("Capability effectiveFrom must be an ISO date.");
    }
    if (capability.provenance) {
      const { confidence, effectiveFrom, expiresAt } = capability.provenance;
      if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
        throw new TypeError("Capability confidence must be within [0, 1].");
      }
      if (Number.isNaN(Date.parse(effectiveFrom))) {
        throw new TypeError("Capability provenance requires an ISO date.");
      }
      if (expiresAt !== undefined && Number.isNaN(Date.parse(expiresAt))) {
        throw new TypeError("Capability expiry must be an ISO date.");
      }
    }
    if (
      capability.contextTokens !== undefined &&
      (!Number.isSafeInteger(capability.contextTokens) ||
        capability.contextTokens <= 0)
    ) {
      throw new TypeError(
        "Capability context window must be a positive count.",
      );
    }
    this.capabilities.set(
      `${capability.provider}:${capability.model}`,
      capability,
    );
  }

  public get(provider: string, model: string): ModelCapability | undefined {
    return this.capabilities.get(`${provider}:${model}`);
  }

  public all(): readonly ModelCapability[] {
    return [...this.capabilities.values()];
  }

  /** Hard eligibility only. Unknown safety-critical facts fail closed. */
  public eligible(
    request: ModelRequest,
    now = new Date(),
  ): readonly ModelCapability[] {
    return this.evaluate(request, now)
      .eligible.slice()
      .sort((left, right) => compareRouteKey(left, right));
  }

  /**
   * The deterministic Automatic pipeline: hard eligibility, then Teyrin
   * golden-set quality for the task family, then cost, then a stable route key
   * so the same registry and request always resolve to the same route.
   */
  public selectRoute(request: ModelRequest, now = new Date()): RouteDecision {
    const { eligible, excluded } = this.evaluate(request, now);
    const ranked = eligible.slice().sort((left, right) => {
      const quality =
        goldenScore(right, request.role) - goldenScore(left, request.role);
      if (quality !== 0) return quality;
      const cost = estimatedCost(left) - estimatedCost(right);
      if (cost !== 0) return cost;
      return compareRouteKey(left, right);
    });
    const selected = ranked[0];
    if (!selected) {
      return {
        considered: this.capabilities.size,
        excluded,
        reason:
          "No connected model satisfies this request's data policy and capability requirements.",
      };
    }
    // A fallback must independently satisfy the same policy, so it is drawn
    // from the same eligible set rather than relaxed.
    const fallback = ranked.find(
      (candidate) => correlationKey(candidate) !== correlationKey(selected),
    );
    return {
      considered: this.capabilities.size,
      excluded,
      ...(fallback ? { fallback } : {}),
      reason: routeReason(selected, request.role),
      selected,
    };
  }

  /**
   * Distinct underlying families for independent review, best-scoring route per
   * family. Endpoint count is not independence.
   */
  public independentRoutes(
    request: ModelRequest,
    count: number,
    now = new Date(),
  ): readonly ModelCapability[] {
    const byFamily = new Map<string, ModelCapability>();
    for (const candidate of this.eligible(request, now)
      .slice()
      .sort(
        (left, right) =>
          goldenScore(right, request.role) - goldenScore(left, request.role) ||
          compareRouteKey(left, right),
      )) {
      const key = correlationKey(candidate);
      if (!byFamily.has(key)) byFamily.set(key, candidate);
    }
    return [...byFamily.values()].slice(0, Math.max(0, count));
  }

  private evaluate(
    request: ModelRequest,
    now: Date,
  ): {
    readonly eligible: readonly ModelCapability[];
    readonly excluded: readonly RouteExclusion[];
  } {
    const eligible: ModelCapability[] = [];
    const excluded: RouteExclusion[] = [];
    for (const capability of this.capabilities.values()) {
      const reason = ineligibleReason(capability, request, now);
      if (reason) {
        excluded.push({
          model: capability.model,
          provider: capability.provider,
          reason,
        });
        continue;
      }
      eligible.push(capability);
    }
    excluded.sort((left, right) => compareRouteKey(left, right));
    return { eligible, excluded };
  }
}

function ineligibleReason(
  capability: ModelCapability,
  request: ModelRequest,
  now: Date,
): string | undefined {
  if (capability.availability && capability.availability !== "available") {
    return `The model is ${capability.availability}.`;
  }
  if (
    capability.provenance?.expiresAt !== undefined &&
    Date.parse(capability.provenance.expiresAt) <= now.getTime()
  ) {
    return "The recorded capability metadata has expired.";
  }
  if (!capability.roles.includes(request.role)) {
    return `The model is not reviewed for the ${request.role} role.`;
  }

  const requirements = request.requirements;
  const policy = capability.dataPolicy;
  const toolCalling =
    requirements.toolCalling === true || (request.tools?.length ?? 0) > 0;
  if (toolCalling && !capability.supportsToolCalling) {
    return "The model does not support tool calling.";
  }
  if (requirements.vision && !capability.supportsVision) {
    return "The model does not accept image input.";
  }
  if (requirements.jsonSchema && !capability.supportsJsonSchema) {
    return "The model does not support structured output.";
  }
  if (
    requirements.minContextTokens !== undefined &&
    (capability.contextTokens === undefined ||
      capability.contextTokens < requirements.minContextTokens)
  ) {
    // Unknown context is treated as insufficient rather than assumed large.
    return "The model's context window is unknown or too small.";
  }

  if (requirements.zeroRetention === true && policy?.zeroRetention !== true) {
    return "The route has no evidenced zero retention.";
  }
  if (requirements.localOnly && policy?.local !== true) {
    return "The request is local-only and this route is not local.";
  }
  const ceiling = policy?.maximumClassification ?? "public";
  if (
    DATA_CLASSIFICATION_RANK[requirements.effectiveDataClassification] >
    DATA_CLASSIFICATION_RANK[ceiling]
  ) {
    return `The request is ${requirements.effectiveDataClassification} and this route is cleared only to ${ceiling}.`;
  }
  if (requirements.dataResidency && requirements.dataResidency.length > 0) {
    const declared = policy?.residencies;
    if (
      !declared ||
      !requirements.dataResidency.some((region) => declared.includes(region))
    ) {
      return "The route has no evidenced residency for this request.";
    }
  }
  if (
    requirements.maxLatencyMs !== undefined &&
    capability.performance?.observedLatencyMs !== undefined &&
    capability.performance.observedLatencyMs > requirements.maxLatencyMs
  ) {
    return "Observed latency exceeds the request budget.";
  }
  // `maxCostGbp` is an absolute per-request budget while pricing is per million
  // tokens, so it cannot be enforced here without a token estimate. Budget
  // enforcement stays with the usage ledger at dispatch, where the real token
  // counts exist; pricing is used only to rank routes that already passed
  // every policy gate.
  return undefined;
}

function goldenScore(capability: ModelCapability, role: ModelRole): number {
  return capability.performance?.goldenSetScores?.[role] ?? 0;
}

/**
 * Indicative per-million-token cost used only after policy gates pass.
 * Unknown pricing sorts last rather than appearing free.
 */
function estimatedCost(capability: ModelCapability): number {
  if (!capability.pricing) return Number.POSITIVE_INFINITY;
  return (
    capability.pricing.promptPerMillionTokens +
    capability.pricing.completionPerMillionTokens
  );
}

function correlationKey(capability: ModelCapability): string {
  return (
    capability.correlationGroup ??
    capability.underlyingModelFamily ??
    `${capability.provider}:${capability.model}`
  );
}

function compareRouteKey(
  left: { readonly model: string; readonly provider: string },
  right: { readonly model: string; readonly provider: string },
): number {
  const key = `${left.provider}:${left.model}`;
  const other = `${right.provider}:${right.model}`;
  return key < other ? -1 : key > other ? 1 : 0;
}

function routeReason(capability: ModelCapability, role: ModelRole): string {
  const name = capability.displayName ?? capability.model;
  const score = goldenScore(capability, role);
  return score > 0
    ? `${name} has the highest Teyrin ${role} score (${score.toFixed(2)}) among eligible routes.`
    : `${name} is the cheapest eligible route for the ${role} role.`;
}
