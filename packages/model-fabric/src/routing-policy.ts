import type { ModelRequest, ModelRole } from "@teyrin/contracts";

import type {
  CapabilityRegistry,
  ModelCapability,
  RouteDecision,
} from "./capability-registry.js";
import { usageCostUsd } from "./usage-ledger.js";

/**
 * How hard Teyrin should try, and therefore how much it should spend.
 *
 * The point of Automatic is to buy the cheapest intelligence that will actually
 * do the job, rather than routing everything through one expensive model or one
 * cheap one. Mode sets the trade-off; it never relaxes a policy gate, so a
 * cheaper route is still refused if it breaches classification, residency or
 * capability requirements.
 */
export type RoutingModeV1 = "balanced" | "best" | "cheapest" | "manual";

/**
 * What the work demands, derived from the request rather than guessed from the
 * prose. Prose-sniffing would let a prompt talk Teyrin into a more expensive
 * model, which is both a cost and an injection concern.
 */
export type TaskDifficultyV1 = "hard" | "routine" | "simple";

export interface ScorecardRoutingHintV1 {
  readonly avgCostPerVerifiedPassUsd?: number;
  readonly avgRepairRounds: number;
  readonly sampleCount: number;
  readonly verifiedPassRate: number;
}

export type WalletRoutingHintV1 = "api" | "local" | "subscription";

export interface RoutingPolicyV1 {
  /** Model families to avoid when selecting an independent route. */
  readonly avoidModelFamilies?: readonly string[];
  /** Models the user has excluded, by `provider:model`. */
  readonly excluded?: readonly string[];
  readonly mode: RoutingModeV1;
  /** Required when the mode is manual. */
  readonly explicitModel?: {
    readonly model: string;
    readonly provider: string;
  };
  /** Observed scorecard reliability hints, keyed by `provider:model`. */
  readonly scorecardHints?: ReadonlyMap<string, ScorecardRoutingHintV1>;
  /** Marginal-cost classification hints, keyed by `provider:model` or `provider`. */
  readonly walletHints?: ReadonlyMap<string, WalletRoutingHintV1>;
}

export interface RoutedChoiceV1 {
  readonly capability: ModelCapability;
  readonly difficulty: TaskDifficultyV1;
  /** Plain-English justification, safe to show under a response. */
  readonly reason: string;
}

export interface RoutingOutcomeV1 {
  readonly choice?: RoutedChoiceV1;
  readonly decision: RouteDecision;
  /** Set when no eligible route satisfies the policy. */
  readonly refusal?: string;
}

/**
 * Minimum golden-set score Teyrin will accept per difficulty. Cheapest mode
 * still has a floor: buying a model that cannot do the job is not a saving.
 */
const QUALITY_FLOOR: Readonly<Record<TaskDifficultyV1, number>> = {
  hard: 0.75,
  routine: 0.5,
  simple: 0.25,
};

/** Roles whose work is inherently demanding regardless of the request. */
const DEMANDING_ROLES: readonly ModelRole[] = ["planner", "reasoner"];

export function classifyTaskDifficulty(
  request: ModelRequest,
): TaskDifficultyV1 {
  const requirements = request.requirements;
  // Structured output, tools and vision all mean multi-step work where a weak
  // model fails expensively rather than cheaply.
  if (
    requirements.toolCalling === true ||
    requirements.jsonSchema === true ||
    (requirements.minContextTokens ?? 0) > 200_000
  ) {
    return "hard";
  }
  if (requirements.vision === true || DEMANDING_ROLES.includes(request.role)) {
    return "routine";
  }
  return "simple";
}

/**
 * Chooses a route for a request under a policy.
 *
 * Eligibility is always resolved by the registry first, so every mode picks
 * from the same policy-safe set. Mode only decides which of those to prefer.
 */
export function routeRequest(
  registry: CapabilityRegistry,
  request: ModelRequest,
  policy: RoutingPolicyV1,
  now = new Date(),
): RoutingOutcomeV1 {
  const decision = registry.selectRoute(request, now);
  const difficulty = classifyTaskDifficulty(request);
  const excluded = new Set(policy.excluded ?? []);
  const eligible = registry
    .eligible(request, now)
    .filter((item) => !excluded.has(`${item.provider}:${item.model}`));

  if (policy.mode === "manual") {
    const wanted = policy.explicitModel;
    if (!wanted) {
      return { decision, refusal: "No model was chosen for manual routing." };
    }
    const match = eligible.find(
      (item) =>
        item.provider === wanted.provider && item.model === wanted.model,
    );
    if (!match) {
      // Being told exactly why a chosen model cannot run beats silently
      // rerouting to one the user did not pick.
      const known = decision.excluded.find(
        (item) =>
          item.provider === wanted.provider && item.model === wanted.model,
      );
      return {
        decision,
        refusal:
          known?.reason ??
          `${wanted.provider} ${wanted.model} is not available for this request.`,
      };
    }
    return {
      choice: {
        capability: match,
        difficulty,
        reason: `${displayName(match)} was chosen explicitly.`,
      },
      decision,
    };
  }

  const floor = QUALITY_FLOOR[difficulty];
  const capable = eligible.filter((item) => score(item, request.role) >= floor);
  const basePool = capable.length > 0 ? capable : eligible;
  if (basePool.length === 0) {
    return {
      decision,
      refusal:
        "No connected model satisfies this request's data policy and capability requirements.",
    };
  }

  const avoidFamilies = new Set(policy.avoidModelFamilies ?? []);
  const diversePool =
    avoidFamilies.size > 0
      ? basePool.filter((item) => !avoidFamilies.has(familyOf(item)))
      : basePool;
  const pool = diversePool.length > 0 ? diversePool : basePool;

  const ranked = [...pool].sort((left, right) => {
    if (policy.mode === "best") {
      const quality = compareDesc(
        effectiveQuality(left, request.role, policy),
        effectiveQuality(right, request.role, policy),
      );
      if (quality !== 0) return quality;
      return compareAsc(
        effectiveCost(left, request.role, floor, policy),
        effectiveCost(right, request.role, floor, policy),
      );
    }
    if (policy.mode === "cheapest") {
      const price = compareAsc(
        effectiveCost(left, request.role, floor, policy),
        effectiveCost(right, request.role, floor, policy),
      );
      if (price !== 0) return price;
      return compareDesc(
        effectiveQuality(left, request.role, policy),
        effectiveQuality(right, request.role, policy),
      );
    }
    // Balanced: most verified capability per unit of marginal cost, while
    // keeping quality-first tie-breaking among zero-marginal-cost routes.
    const leftCost = effectiveCost(left, request.role, floor, policy);
    const rightCost = effectiveCost(right, request.role, floor, policy);
    if (leftCost <= 0 && rightCost <= 0) {
      const quality = compareDesc(
        effectiveQuality(left, request.role, policy),
        effectiveQuality(right, request.role, policy),
      );
      if (quality !== 0) return quality;
      return compareAsc(cost(left), cost(right));
    }
    if (leftCost <= 0) return -1;
    if (rightCost <= 0) return 1;
    const value = compareDesc(
      effectiveValue(left, request.role, floor, policy),
      effectiveValue(right, request.role, floor, policy),
    );
    if (value !== 0) return value;
    const price = compareAsc(leftCost, rightCost);
    if (price !== 0) return price;
    return compareDesc(
      effectiveQuality(left, request.role, policy),
      effectiveQuality(right, request.role, policy),
    );
  });

  const capability = ranked[0]!;
  return {
    choice: {
      capability,
      difficulty,
      reason: reasonFor(policy.mode, capability, request.role, difficulty),
    },
    decision,
  };
}

/**
 * Selects an independent reviewer route that avoids the model families already
 * used by the architect or worker routes whenever another eligible family meets
 * the request's policy and quality floor.
 */
export function selectDiverseReviewerRoute(
  registry: CapabilityRegistry,
  request: ModelRequest,
  policy: RoutingPolicyV1,
  architectOrWorkerCapabilities: readonly ModelCapability[] | ModelCapability,
  now = new Date(),
): RoutingOutcomeV1 {
  const capabilities = Array.isArray(architectOrWorkerCapabilities)
    ? architectOrWorkerCapabilities
    : [architectOrWorkerCapabilities];
  const derivedAvoidFamilies = capabilities.map((capability) =>
    familyOf(capability),
  );
  const avoidModelFamilies = [
    ...new Set([...(policy.avoidModelFamilies ?? []), ...derivedAvoidFamilies]),
  ];
  const outcome = routeRequest(
    registry,
    request,
    { ...policy, avoidModelFamilies },
    now,
  );
  if (!outcome.choice) {
    return outcome;
  }
  const chosenFamily = familyOf(outcome.choice.capability);
  const diversityNote =
    avoidModelFamilies.length === 0
      ? `Selected as an independent reviewer from model family "${chosenFamily}".`
      : !avoidModelFamilies.includes(chosenFamily)
        ? `Selected independently from model family "${chosenFamily}" to avoid shared architect/worker blind spots.`
        : `No eligible route outside the avoided model families met the policy floor, so "${chosenFamily}" was retained.`;
  return {
    ...outcome,
    choice: {
      ...outcome.choice,
      reason: `${outcome.choice.reason} ${diversityNote}`,
    },
  };
}

/**
 * The next route worth trying after an unsatisfactory answer.
 *
 * Escalation is explicit rather than inferred. A model's own confidence is not
 * a reliable signal, so Teyrin escalates when a verifier fails or a person asks
 * rather than guessing from the wording of a reply.
 */
export function escalateFrom(
  registry: CapabilityRegistry,
  request: ModelRequest,
  current: ModelCapability,
  now = new Date(),
): ModelCapability | undefined {
  return registry
    .eligible(request, now)
    .filter(
      (item) =>
        score(item, request.role) > score(current, request.role) &&
        familyOf(item) !== familyOf(current),
    )
    .sort(
      (left, right) => score(right, request.role) - score(left, request.role),
    )[0];
}

export interface RunCostV1 {
  /** Omitted when the route has no verified price. */
  readonly amount?: number;
  readonly currency?: string;
  /** Rendered for display beneath a response, e.g. "$0.004". */
  readonly display: string;
}

/**
 * What a completed run cost, for the line shown under a response.
 *
 * Pricing is per million tokens in the capability's own currency, so no
 * conversion is invented here; the currency travels with the number.
 */
export function estimateRunCost(
  capability: ModelCapability,
  usage: {
    readonly cacheCreationTokens?: number;
    readonly cacheReadTokens?: number;
    readonly completionTokens: number;
    readonly promptTokens: number;
  },
): RunCostV1 {
  if (!capability.pricing) {
    return { display: "Cost unavailable" };
  }
  const amount = usageCostUsd(usage, capability.pricing);
  const currency = capability.pricing.currency;
  const symbol = currency === "USD" ? "$" : currency === "GBP" ? "£" : "";
  const rounded = amount < 0.01 ? amount.toPrecision(2) : amount.toFixed(2);
  return {
    amount,
    currency,
    display: symbol ? `${symbol}${rounded}` : `${rounded} ${currency}`,
  };
}

/**
 * How well this route is expected to do this role's work.
 *
 * Teyrin's own golden-set result wins whenever it exists. A published
 * third-party score is used only in its absence, and is discounted, so a model
 * Teyrin has actually measured is preferred over one that merely benchmarks
 * well elsewhere.
 */
const BORROWED_EVIDENCE_DISCOUNT = 0.8;
const SCORECARD_HINT_MIN_SAMPLES = 4;

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function compareAsc(left: number, right: number): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareDesc(left: number, right: number): number {
  if (left === right) return 0;
  return left > right ? -1 : 1;
}

function scorecardHintFor(
  capability: ModelCapability,
  policy: RoutingPolicyV1,
): ScorecardRoutingHintV1 | undefined {
  const hint = policy.scorecardHints?.get(
    `${capability.provider}:${capability.model}`,
  );
  if (
    !hint ||
    !Number.isFinite(hint.sampleCount) ||
    hint.sampleCount < SCORECARD_HINT_MIN_SAMPLES
  ) {
    return undefined;
  }
  return hint;
}

function walletHintFor(
  capability: ModelCapability,
  policy: RoutingPolicyV1,
): WalletRoutingHintV1 | undefined {
  return (
    policy.walletHints?.get(`${capability.provider}:${capability.model}`) ??
    policy.walletHints?.get(capability.provider)
  );
}

function score(capability: ModelCapability, role: ModelRole): number {
  const measured = capability.performance?.goldenSetScores?.[role];
  if (measured !== undefined) return measured;
  const borrowed = capability.performance?.externalBenchmark?.score;
  return borrowed === undefined ? 0 : borrowed * BORROWED_EVIDENCE_DISCOUNT;
}

function effectiveQuality(
  capability: ModelCapability,
  role: ModelRole,
  policy: RoutingPolicyV1,
): number {
  const baseScore = score(capability, role);
  const hint = scorecardHintFor(capability, policy);
  if (!hint) return baseScore;
  const passRate = clampUnit(hint.verifiedPassRate);
  const repairRounds = Math.max(
    0,
    Number.isFinite(hint.avgRepairRounds) ? hint.avgRepairRounds : 0,
  );
  if (baseScore <= 0) {
    return (passRate * 0.1) / (1 + repairRounds * 0.1);
  }
  return (baseScore * (0.4 + 0.6 * passRate)) / (1 + repairRounds * 0.1);
}

function cost(capability: ModelCapability): number {
  if (!capability.pricing) return Number.POSITIVE_INFINITY;
  // Output tokens dominate real spend, so they are weighted accordingly rather
  // than summing the two rates as if they were equally used.
  return (
    capability.pricing.promptPerMillionTokens +
    capability.pricing.completionPerMillionTokens * 3
  );
}

function effectiveCost(
  capability: ModelCapability,
  role: ModelRole,
  floor: number,
  policy: RoutingPolicyV1,
): number {
  const wallet = walletHintFor(capability, policy);
  const baseScore = score(capability, role);
  const baseCost =
    (wallet === "local" || wallet === "subscription") && baseScore >= floor
      ? 0
      : cost(capability);
  if (baseCost <= 0) return 0;
  if (!Number.isFinite(baseCost)) return Number.POSITIVE_INFINITY;
  const hint = scorecardHintFor(capability, policy);
  if (!hint) return baseCost;
  const repairRounds = Math.max(
    0,
    Number.isFinite(hint.avgRepairRounds) ? hint.avgRepairRounds : 0,
  );
  const repairPenalty = 1 + repairRounds * 0.35;
  const reliability = Math.max(0.05, clampUnit(hint.verifiedPassRate));
  return baseCost * (repairPenalty / reliability);
}

function effectiveValue(
  capability: ModelCapability,
  role: ModelRole,
  floor: number,
  policy: RoutingPolicyV1,
): number {
  const price = effectiveCost(capability, role, floor, policy);
  if (price <= 0) return Number.POSITIVE_INFINITY;
  if (!Number.isFinite(price)) return 0;
  return effectiveQuality(capability, role, policy) / price;
}

function familyOf(capability: ModelCapability): string {
  return (
    capability.correlationGroup ??
    capability.underlyingModelFamily ??
    `${capability.provider}:${capability.model}`
  );
}

function displayName(capability: ModelCapability): string {
  return capability.displayName ?? capability.model;
}

function reasonFor(
  mode: RoutingModeV1,
  capability: ModelCapability,
  role: ModelRole,
  difficulty: TaskDifficultyV1,
): string {
  const name = displayName(capability);
  if (mode === "best") {
    return `${name} scores highest for ${role} work among eligible routes.`;
  }
  if (mode === "cheapest") {
    return `${name} is the cheapest eligible route that still meets the ${difficulty} quality floor.`;
  }
  return `${name} gives the most capability per unit of cost for this ${difficulty} task.`;
}
