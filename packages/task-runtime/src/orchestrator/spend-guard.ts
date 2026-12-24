import {
  assertNonEmptyString,
  assertNonNegativeFiniteNumber,
} from "./boundary.js";
import {
  USD_SCALE,
  type ModelRequestSpendGuardV1,
  type ModelRequestSpendReservationV1,
  type OrchestratorRouteRefV1,
} from "./types.js";

export function toMicroUsd(value: number): number {
  return Math.round(value * USD_SCALE);
}

export function fromMicroUsd(micro: number): number {
  return Math.round(micro) / USD_SCALE;
}

export function roundUsd(value: number): number {
  return fromMicroUsd(toMicroUsd(value));
}

const LOCAL_ORCHESTRATOR_PROVIDER_IDS = new Set([
  "ollama",
  "mlx",
  "lmstudio",
  "llama.cpp",
  "local",
]);

/**
 * Returns `true` when an orchestrator route targets a local model runtime
 * (such as Ollama or MLX) that benefits from a longer default wall-clock budget.
 */
export function isLocalOrchestratorRoute(
  route?: OrchestratorRouteRefV1,
): boolean {
  if (!route) return false;
  const providerId = route.providerId.trim().toLowerCase();
  if (LOCAL_ORCHESTRATOR_PROVIDER_IDS.has(providerId)) {
    return true;
  }
  const label = route.label?.trim().toLowerCase() ?? "";
  return /\b(?:ollama|mlx)\b/u.test(label);
}

/** A metered route has no usable price and the owner has not authorised it. */
export class UnknownModelPricingError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "UnknownModelPricingError";
  }
}

/**
 * Returns true only when unknown-price spending is authorised either globally
 * (`allowAll === true`) or specifically for `providerId` via `allowedProviders`.
 * Fails closed when `providerId` is absent or unlisted unless `allowAll === true`.
 */
export function isUnknownPricedRouteAllowed(
  providerId: string | undefined,
  allowAll?: boolean,
  allowedProviders?: readonly string[],
): boolean {
  if (allowAll === true) return true;
  if (!providerId || !allowedProviders || allowedProviders.length === 0) {
    return false;
  }
  const normalized = providerId.trim().toLowerCase();
  if (!normalized) return false;
  return allowedProviders.some(
    (entry) =>
      typeof entry === "string" && entry.trim().toLowerCase() === normalized,
  );
}

/** One model request would exceed the reserved budget for its stage. */
export class ModelRequestBudgetExceededError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ModelRequestBudgetExceededError";
  }
}

class ModelRequestSpendGuard implements ModelRequestSpendGuardV1 {
  #limitMicro: number;
  readonly #unbounded: boolean;
  readonly #maxInFlightMicro: number | undefined;
  readonly #allowUnknownPricing: boolean;
  readonly #allowUnknownPricedProviders: readonly string[] | undefined;
  readonly #defaultProviderId: string | undefined;
  readonly #onExpandBudget:
    ((neededAdditionalUsd: number) => number) | undefined;
  readonly #reservations = new Map<string, number>();
  #spentMicro = 0;
  #reservedMicro = 0;
  #sequence = 0;
  #requestCount = 0;

  public constructor(input: {
    readonly stageLimitUsd: number;
    readonly unbounded?: boolean;
    readonly maxInFlightReservationUsd?: number;
    readonly allowUnknownPricing: boolean;
    readonly allowUnknownPricedProviders?: readonly string[];
    readonly defaultProviderId?: string;
    readonly onExpandBudget?: (neededAdditionalUsd: number) => number;
  }) {
    assertNonNegativeFiniteNumber(input.stageLimitUsd, "stageLimitUsd");
    if (input.maxInFlightReservationUsd !== undefined) {
      assertNonNegativeFiniteNumber(
        input.maxInFlightReservationUsd,
        "maxInFlightReservationUsd",
      );
    }
    this.#unbounded = input.unbounded === true;
    this.#limitMicro = toMicroUsd(input.stageLimitUsd);
    this.#maxInFlightMicro =
      input.maxInFlightReservationUsd !== undefined
        ? toMicroUsd(input.maxInFlightReservationUsd)
        : undefined;
    this.#allowUnknownPricing = input.allowUnknownPricing;
    this.#allowUnknownPricedProviders = input.allowUnknownPricedProviders
      ? [...input.allowUnknownPricedProviders]
      : undefined;
    this.#defaultProviderId = input.defaultProviderId;
    this.#onExpandBudget = input.onExpandBudget;
  }

  public tryExpandStageBudget(additionalUsd: number): number {
    assertNonNegativeFiniteNumber(additionalUsd, "additionalUsd");
    if (this.#unbounded) return additionalUsd;
    if (!this.#onExpandBudget || additionalUsd <= 0) return 0;
    const grantedUsd = this.#onExpandBudget(additionalUsd);
    if (!Number.isFinite(grantedUsd) || grantedUsd <= 0) return 0;
    this.#limitMicro += toMicroUsd(grantedUsd);
    return grantedUsd;
  }

  public get stageLimitUsd(): number {
    return fromMicroUsd(this.#limitMicro);
  }

  public get maxInFlightReservationUsd(): number | undefined {
    return this.#maxInFlightMicro !== undefined
      ? fromMicroUsd(this.#maxInFlightMicro)
      : undefined;
  }

  public get spentUsd(): number {
    return fromMicroUsd(this.#spentMicro);
  }

  public get reservedUsd(): number {
    return fromMicroUsd(this.#reservedMicro);
  }

  public get remainingSpendUsd(): number {
    if (this.#unbounded) return Number.POSITIVE_INFINITY;
    return fromMicroUsd(
      Math.max(0, this.#limitMicro - this.#spentMicro - this.#reservedMicro),
    );
  }

  public get requestCount(): number {
    return this.#requestCount;
  }

  public reserve(input: {
    readonly label: string;
    readonly providerId?: string;
    readonly estimatedSpendUsd?: number | null;
    readonly knownFree?: boolean;
  }): ModelRequestSpendReservationV1 {
    assertNonEmptyString(input.label, "label");
    let reservedMicro: number;
    if (input.knownFree === true || input.estimatedSpendUsd === null) {
      reservedMicro = 0;
    } else {
      const estimate = input.estimatedSpendUsd;
      if (estimate !== undefined) {
        assertNonNegativeFiniteNumber(estimate, "estimatedSpendUsd");
      }
      if (estimate !== undefined && estimate > 0) {
        reservedMicro = toMicroUsd(estimate);
      } else if (
        !isUnknownPricedRouteAllowed(
          input.providerId ?? this.#defaultProviderId,
          this.#allowUnknownPricing,
          this.#allowUnknownPricedProviders,
        )
      ) {
        throw new UnknownModelPricingError(
          `Cannot dispatch ${input.label}: this model has no known price. Choose a model with known pricing or explicitly allow unknown-price spending.`,
        );
      } else if (this.#unbounded) {
        reservedMicro = 0;
      } else {
        reservedMicro = Math.max(
          0,
          this.#limitMicro - this.#spentMicro - this.#reservedMicro,
        );
        if (reservedMicro <= 0) {
          throw new ModelRequestBudgetExceededError(
            `Cannot dispatch ${input.label}: the stage has no unreserved budget left for an unknown-price request.`,
          );
        }
      }
    }
    if (
      !this.#unbounded &&
      reservedMicro > 0 &&
      this.#spentMicro + this.#reservedMicro + reservedMicro > this.#limitMicro
    ) {
      const deficitUsd = fromMicroUsd(
        this.#spentMicro +
          this.#reservedMicro +
          reservedMicro -
          this.#limitMicro,
      );
      this.tryExpandStageBudget(deficitUsd);
    }
    if (
      !this.#unbounded &&
      reservedMicro > 0 &&
      this.#spentMicro + this.#reservedMicro + reservedMicro > this.#limitMicro
    ) {
      throw new ModelRequestBudgetExceededError(
        `Cannot dispatch ${input.label}: reserving $${fromMicroUsd(reservedMicro).toFixed(4)} would exceed the stage budget ($${this.stageLimitUsd.toFixed(4)}; spent=$${this.spentUsd.toFixed(4)}, reserved=$${this.reservedUsd.toFixed(4)}).`,
      );
    }
    if (
      reservedMicro > 0 &&
      this.#maxInFlightMicro !== undefined &&
      this.#reservedMicro + reservedMicro > this.#maxInFlightMicro
    ) {
      throw new ModelRequestBudgetExceededError(
        `Cannot dispatch ${input.label}: concurrent in-flight reservation of $${fromMicroUsd(reservedMicro).toFixed(4)} would exceed maxInFlightReservationUsd ($${fromMicroUsd(this.#maxInFlightMicro).toFixed(4)}; currently reserved=$${this.reservedUsd.toFixed(4)}).`,
      );
    }
    this.#sequence += 1;
    this.#requestCount += 1;
    const intentId = `model-request-${this.#sequence}`;
    this.#reservations.set(intentId, reservedMicro);
    this.#reservedMicro += reservedMicro;
    return { intentId, reservedUsd: fromMicroUsd(reservedMicro) };
  }

  public settle(intentId: string, actualSpendUsd?: number): void {
    const reservedMicro = this.#reservations.get(intentId);
    if (reservedMicro === undefined) {
      throw new Error(
        `Cannot settle model request "${intentId}": no active reservation exists.`,
      );
    }
    const actualMicro =
      actualSpendUsd === undefined ? reservedMicro : toMicroUsd(actualSpendUsd);
    assertNonNegativeFiniteNumber(actualMicro / USD_SCALE, "actualSpendUsd");
    this.#reservations.delete(intentId);
    this.#reservedMicro -= reservedMicro;
    this.#spentMicro += actualMicro;
  }

  public release(intentId: string): void {
    const reservedMicro = this.#reservations.get(intentId);
    if (reservedMicro === undefined) return;
    this.#reservations.delete(intentId);
    this.#reservedMicro -= reservedMicro;
  }
}

export function createModelRequestSpendGuard(input: {
  readonly stageLimitUsd: number;
  readonly unbounded?: boolean;
  readonly maxInFlightReservationUsd?: number;
  readonly allowUnknownPricing: boolean;
  readonly allowUnknownPricedProviders?: readonly string[];
  readonly defaultProviderId?: string;
  readonly onExpandBudget?: (neededAdditionalUsd: number) => number;
}): ModelRequestSpendGuardV1 {
  return new ModelRequestSpendGuard(input);
}

/**
 * Resolves the pre-dispatch reservation for one orchestration stage.
 *
 * - `null` from an estimator means the route is known free (local model or a
 *   subscription-backed CLI that Teyrin cannot meter per token): reserve 0.
 * - A positive estimate reserves that amount.
 * - `0` is only trusted for a known local route; on any other route it is an
 *   unknown price, not a free one.
 * - An unknown price is never represented as a small fixed charge. It fails
 *   closed unless the run explicitly authorises unknown-price spending, in
 *   which case the whole remaining budget is reserved.
 */
export function resolvePreDispatchReservationUsd(input: {
  readonly explicitEstimate: number | null | undefined;
  readonly dependencyEstimate: number | null | undefined;
  readonly route: OrchestratorRouteRefV1 | undefined;
  readonly field: string;
  readonly allowUnknownPricedRoutes?: boolean;
  readonly allowUnknownPricedProviders?: readonly string[];
  readonly remainingSpendUsd?: number;
  readonly unbounded?: boolean;
  /**
   * `runLocalWorker`/`runLocalRepair` run on the local runner when no worker
   * route is configured. Set this for those stages so an absent route is
   * treated as a known local execution rather than an unknown paid model.
   */
  readonly missingRouteIsFree?: boolean;
}): number {
  const routeKnownFree =
    isLocalOrchestratorRoute(input.route) ||
    (input.route === undefined && input.missingRouteIsFree === true);
  const candidate =
    input.explicitEstimate !== undefined
      ? input.explicitEstimate
      : input.dependencyEstimate;

  if (candidate === null) return 0;
  if (candidate !== undefined) {
    if (!Number.isFinite(candidate) || candidate < 0) {
      throw new TypeError(
        `${input.field} must be a non-negative finite number or null.`,
      );
    }
    if (candidate > 0) return roundUsd(candidate);
    if (routeKnownFree) return 0;
  }
  if (routeKnownFree) return 0;
  if (
    !isUnknownPricedRouteAllowed(
      input.route?.providerId,
      input.allowUnknownPricedRoutes,
      input.allowUnknownPricedProviders,
    )
  ) {
    throw new UnknownModelPricingError(
      `Cannot dispatch ${input.field}: the selected model has no known price. Choose a model with known pricing or explicitly allow unknown-price spending.`,
    );
  }
  if (
    input.unbounded === true ||
    input.remainingSpendUsd === Number.POSITIVE_INFINITY
  ) {
    return 0;
  }
  const remaining = Math.max(0, input.remainingSpendUsd ?? 0);
  if (remaining <= 0) {
    throw new ModelRequestBudgetExceededError(
      `Cannot dispatch ${input.field}: no budget remains for an unknown-price request.`,
    );
  }
  return roundUsd(remaining);
}
