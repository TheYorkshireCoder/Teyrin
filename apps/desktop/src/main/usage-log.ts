/*
 * What each round and answer cost and which model ran it, kept for the person
 * to see under the answer and as a running total per day. Prices come from the
 * model catalogue (US dollars); a round with no known price is counted as
 * unpriced usage while ALWAYS preserving known expenditure from priced rounds.
 *
 * Schema v2 tracks individual rounds keyed idempotently by `(runId, roundId)`
 * with an immutable `localDay`, per-model breakdown, separate provider-reported
 * vs catalogue-estimated spend, retry/failed/abandoned tracking, subscription
 * and local-free separation, and accurate cost-per-successful-task metrics.
 */

const MAX_RUNS = 1_000;
const MAX_DAYS = 400;
const MAX_ROUNDS = 4_000;
const MAX_SETTLED_PENDING = 500;
const USD_SCALE = 100_000_000;
export const USAGE_LOG_SCHEMA_VERSION = 2 as const;

export type SpendProvenanceV1 =
  "provider_reported" | "token_estimated" | "unknown_reserved";

export type RoundCostClassV1 =
  | "local_free"
  | "provider_reported"
  | "subscription"
  | "token_estimated"
  | "unpriced";

export type RoundAttemptStatusV1 =
  "abandoned" | "completed" | "failed" | "interrupted";

export type RunCostCompletenessV1 = "complete" | "free" | "partial" | "unknown";

export type RunTaskOutcomeV1 =
  "cancelled" | "failed" | "in_progress" | "succeeded";

export interface RollingSpendCapsSnapshotV1 {
  readonly dailyUsdCents: number | null;
  readonly weeklyUsdCents: number | null;
  readonly monthlyUsdCents: number | null;
}

export type RollingSpendPeriodV1 = "daily" | "weekly" | "monthly";

export interface RollingSpendRejectionV1 {
  readonly ok: false;
  readonly period: RollingSpendPeriodV1;
  readonly capUsd: number;
  readonly spentUsd: number;
  readonly inFlightReservedUsd: number;
  readonly requestedUsd: number;
  readonly reason: string;
}

export type RollingSpendReservationResultV1 =
  | {
      readonly ok: true;
      readonly reservedUsd: number;
      readonly release: () => void;
    }
  | RollingSpendRejectionV1;

export class RollingSpendCapExceededError extends Error {
  public readonly period: RollingSpendPeriodV1;
  public readonly capUsd: number;
  public readonly spentUsd: number;
  public readonly inFlightReservedUsd: number;
  public readonly requestedUsd: number;

  public constructor(rejection: RollingSpendRejectionV1) {
    super(rejection.reason);
    this.name = "RollingSpendCapExceededError";
    this.period = rejection.period;
    this.capUsd = rejection.capUsd;
    this.spentUsd = rejection.spentUsd;
    this.inFlightReservedUsd = rejection.inFlightReservedUsd;
    this.requestedUsd = rejection.requestedUsd;
  }
}

function toMicroUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * USD_SCALE);
}

function fromMicroUsd(micro: number): number {
  return Math.round(micro) / USD_SCALE;
}

function centsToMicroUsd(cents: number): number {
  return Math.max(0, Math.round(cents * 1_000_000));
}

function validNonNegativeUsd(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

export interface RoundUsageInputV1 {
  readonly agentId?: string;
  readonly apiRequests?: number;
  readonly attemptStatus: RoundAttemptStatusV1;
  readonly cacheCreationTokens?: number;
  readonly cachedTokens?: number;
  readonly costClass: RoundCostClassV1;
  readonly estimatedCostUsd?: number;
  readonly inputTokens: number;
  readonly isRetry?: boolean;
  readonly knownCostUsd?: number;
  readonly model: string;
  readonly occurredAt?: string;
  readonly outputTokens: number;
  readonly provider: string;
  readonly roundId: string;
  readonly runId: string;
}

export interface RoundUsageV1 {
  readonly agentId?: string;
  readonly apiRequests: number;
  readonly attemptStatus: RoundAttemptStatusV1;
  readonly cacheCreationTokens: number;
  readonly cachedTokens: number;
  readonly costClass: RoundCostClassV1;
  readonly estimatedCostUsd: number;
  readonly inputTokens: number;
  readonly isRetry: boolean;
  readonly knownCostUsd: number;
  readonly localDay: string;
  readonly model: string;
  readonly occurredAt: string;
  readonly outputTokens: number;
  readonly provider: string;
  readonly roundId: string;
  readonly runId: string;
}

export interface RunModelUsageBreakdownV1 {
  readonly cacheCreationTokens: number;
  readonly cachedTokens: number;
  readonly estimatedCostUsd: number;
  readonly inputTokens: number;
  readonly knownCostUsd: number;
  readonly localRounds: number;
  readonly model: string;
  readonly outputTokens: number;
  readonly provider: string;
  readonly rounds: number;
  readonly subscriptionRounds: number;
  readonly unpricedRounds: number;
}

export interface RunUsageV1 {
  readonly agentId?: string;
  readonly apiRequests?: number;
  readonly at: string;
  readonly byModel?: readonly RunModelUsageBreakdownV1[];
  readonly cacheCreationTokens?: number;
  readonly cacheReadTokens?: number;
  readonly completionTokens: number;
  readonly costCompleteness?: RunCostCompletenessV1;
  /**
   * Floor of all known expenditure (provider-reported + catalogue-estimated).
   * Undefined ONLY when every round in this run is unpriced.
   */
  readonly costUsd?: number;
  readonly estimatedCostUsd?: number;
  readonly executionRounds?: number;
  readonly failedAttemptCostUsd?: number;
  readonly hasUnpricedUsage?: boolean;
  readonly knownCostUsd?: number;
  readonly localRounds?: number;
  readonly model: string;
  readonly promptTokens: number;
  readonly provider: string;
  readonly retryCostUsd?: number;
  readonly runId: string;
  readonly spendProvenance?: SpendProvenanceV1;
  readonly subscriptionRounds?: number;
  readonly taskOutcome?: RunTaskOutcomeV1;
  readonly totalKnownCostUsd?: number;
  readonly unpricedRounds?: number;
}

export interface DayUsageV1 {
  readonly apiRequests?: number;
  /** Known floor spend (provider-reported + catalogue-estimated). */
  readonly costUsd: number;
  readonly estimatedCostUsd?: number;
  readonly executionRounds?: number;
  readonly failedAttemptCostUsd?: number;
  readonly knownCostUsd?: number;
  readonly localRounds?: number;
  readonly requests: number;
  readonly retryCostUsd?: number;
  readonly subscriptionRounds?: number;
  readonly successfulTasks?: number;
  readonly successfulTasksKnownCostUsd?: number;
  readonly successfulTasksPartialSpend?: number;
  /** Runs whose model had at least one unpriced round, so the total is a floor. */
  readonly unpricedRequests: number;
  readonly unpricedRounds?: number;
  readonly userTasks?: number;
}

export interface PendingSpendSettlementV1 {
  readonly createdAt: string;
  readonly localDay: string;
  readonly model: string;
  readonly provider: string;
  readonly reconciledAt?: string;
  readonly reservationId: string;
  readonly reservedUsd: number;
  readonly roundId: string;
  readonly runId: string;
  readonly settledCostUsd?: number;
  readonly status: "pending" | "reconciled" | "released";
}

export interface UsageLogStateV1 {
  readonly days: Readonly<Record<string, DayUsageV1>>;
  readonly pendingSettlements?: readonly PendingSpendSettlementV1[];
  readonly rounds?: readonly RoundUsageV1[];
  readonly runs: readonly RunUsageV1[];
  readonly schemaVersion?: number;
}

export interface UsageLogStoreV1 {
  load(): UsageLogStateV1 | undefined;
  save(state: UsageLogStateV1): void;
}

function emptyDay(): Required<DayUsageV1> {
  return {
    apiRequests: 0,
    costUsd: 0,
    estimatedCostUsd: 0,
    executionRounds: 0,
    failedAttemptCostUsd: 0,
    knownCostUsd: 0,
    localRounds: 0,
    requests: 0,
    retryCostUsd: 0,
    subscriptionRounds: 0,
    successfulTasks: 0,
    successfulTasksKnownCostUsd: 0,
    successfulTasksPartialSpend: 0,
    unpricedRequests: 0,
    unpricedRounds: 0,
    userTasks: 0,
  };
}

function normalizeDay(day: DayUsageV1 | undefined): Required<DayUsageV1> {
  if (!day) return emptyDay();
  return {
    apiRequests: day.apiRequests ?? day.requests,
    costUsd: fromMicroUsd(toMicroUsd(day.costUsd)),
    estimatedCostUsd: fromMicroUsd(toMicroUsd(day.estimatedCostUsd ?? 0)),
    executionRounds: day.executionRounds ?? day.requests,
    failedAttemptCostUsd: fromMicroUsd(
      toMicroUsd(day.failedAttemptCostUsd ?? 0),
    ),
    knownCostUsd: fromMicroUsd(toMicroUsd(day.knownCostUsd ?? day.costUsd)),
    localRounds: day.localRounds ?? 0,
    requests: day.requests,
    retryCostUsd: fromMicroUsd(toMicroUsd(day.retryCostUsd ?? 0)),
    subscriptionRounds: day.subscriptionRounds ?? 0,
    successfulTasks: day.successfulTasks ?? 0,
    successfulTasksKnownCostUsd: fromMicroUsd(
      toMicroUsd(day.successfulTasksKnownCostUsd ?? 0),
    ),
    successfulTasksPartialSpend: day.successfulTasksPartialSpend ?? 0,
    unpricedRequests: day.unpricedRequests,
    unpricedRounds: day.unpricedRounds ?? day.unpricedRequests,
    userTasks: day.userTasks ?? day.requests,
  };
}

function roundKey(runId: string, roundId: string): string {
  return `${runId}\u0000${roundId}`;
}

function roundTotalMicro(round: RoundUsageV1): number {
  return toMicroUsd(round.knownCostUsd) + toMicroUsd(round.estimatedCostUsd);
}

function addRoundToDay(
  days: Record<string, DayUsageV1>,
  round: RoundUsageV1,
  sign: 1 | -1,
): void {
  const prev = normalizeDay(days[round.localDay]);
  const totalMicro = roundTotalMicro(round);
  const isFailedAttempt =
    round.attemptStatus === "failed" ||
    round.attemptStatus === "abandoned" ||
    round.attemptStatus === "interrupted";
  days[round.localDay] = {
    ...prev,
    apiRequests: Math.max(0, prev.apiRequests + sign * round.apiRequests),
    costUsd: fromMicroUsd(
      Math.max(0, toMicroUsd(prev.costUsd) + sign * totalMicro),
    ),
    estimatedCostUsd: fromMicroUsd(
      Math.max(
        0,
        toMicroUsd(prev.estimatedCostUsd) +
          sign * toMicroUsd(round.estimatedCostUsd),
      ),
    ),
    executionRounds: Math.max(0, prev.executionRounds + sign),
    failedAttemptCostUsd: fromMicroUsd(
      Math.max(
        0,
        toMicroUsd(prev.failedAttemptCostUsd) +
          (isFailedAttempt ? sign * totalMicro : 0),
      ),
    ),
    knownCostUsd: fromMicroUsd(
      Math.max(
        0,
        toMicroUsd(prev.knownCostUsd) + sign * toMicroUsd(round.knownCostUsd),
      ),
    ),
    localRounds: Math.max(
      0,
      prev.localRounds + (round.costClass === "local_free" ? sign : 0),
    ),
    retryCostUsd: fromMicroUsd(
      Math.max(
        0,
        toMicroUsd(prev.retryCostUsd) + (round.isRetry ? sign * totalMicro : 0),
      ),
    ),
    subscriptionRounds: Math.max(
      0,
      prev.subscriptionRounds + (round.costClass === "subscription" ? sign : 0),
    ),
    unpricedRounds: Math.max(
      0,
      prev.unpricedRounds + (round.costClass === "unpriced" ? sign : 0),
    ),
  };
}

function summarizeRunFromRounds(
  runId: string,
  rounds: readonly RoundUsageV1[],
  existing?: RunUsageV1,
): RunUsageV1 {
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let cacheCreationTokens = 0;
  let knownMicro = 0;
  let estimatedMicro = 0;
  let retryMicro = 0;
  let failedMicro = 0;
  let unpricedRounds = 0;
  let subscriptionRounds = 0;
  let localRounds = 0;
  let providerReportedRounds = 0;
  let tokenEstimatedRounds = 0;
  let apiRequests = 0;

  const modelMap = new Map<
    string,
    {
      cacheCreationTokens: number;
      cachedTokens: number;
      estimatedMicro: number;
      inputTokens: number;
      knownMicro: number;
      localRounds: number;
      model: string;
      outputTokens: number;
      provider: string;
      rounds: number;
      subscriptionRounds: number;
      unpricedRounds: number;
    }
  >();

  for (const r of rounds) {
    promptTokens += r.inputTokens;
    completionTokens += r.outputTokens;
    cachedTokens += r.cachedTokens;
    cacheCreationTokens += r.cacheCreationTokens;
    const rKnown = toMicroUsd(r.knownCostUsd);
    const rEst = toMicroUsd(r.estimatedCostUsd);
    knownMicro += rKnown;
    estimatedMicro += rEst;
    apiRequests += r.apiRequests;
    if (r.isRetry) retryMicro += rKnown + rEst;
    if (
      r.attemptStatus === "failed" ||
      r.attemptStatus === "abandoned" ||
      r.attemptStatus === "interrupted"
    ) {
      failedMicro += rKnown + rEst;
    }
    if (r.costClass === "unpriced") unpricedRounds += 1;
    else if (r.costClass === "subscription") subscriptionRounds += 1;
    else if (r.costClass === "local_free") localRounds += 1;
    else if (r.costClass === "provider_reported") providerReportedRounds += 1;
    else if (r.costClass === "token_estimated") tokenEstimatedRounds += 1;

    const mKey = `${r.provider}\u0000${r.model}`;
    const existingModel = modelMap.get(mKey);
    if (existingModel) {
      existingModel.inputTokens += r.inputTokens;
      existingModel.outputTokens += r.outputTokens;
      existingModel.cachedTokens += r.cachedTokens;
      existingModel.cacheCreationTokens += r.cacheCreationTokens;
      existingModel.knownMicro += rKnown;
      existingModel.estimatedMicro += rEst;
      existingModel.rounds += 1;
      if (r.costClass === "unpriced") existingModel.unpricedRounds += 1;
      if (r.costClass === "subscription") existingModel.subscriptionRounds += 1;
      if (r.costClass === "local_free") existingModel.localRounds += 1;
    } else {
      modelMap.set(mKey, {
        cacheCreationTokens: r.cacheCreationTokens,
        cachedTokens: r.cachedTokens,
        estimatedMicro: rEst,
        inputTokens: r.inputTokens,
        knownMicro: rKnown,
        localRounds: r.costClass === "local_free" ? 1 : 0,
        model: r.model,
        outputTokens: r.outputTokens,
        provider: r.provider,
        rounds: 1,
        subscriptionRounds: r.costClass === "subscription" ? 1 : 0,
        unpricedRounds: r.costClass === "unpriced" ? 1 : 0,
      });
    }
  }

  const totalKnownMicro = knownMicro + estimatedMicro;
  const pricedRounds = providerReportedRounds + tokenEstimatedRounds;
  const freeRounds = subscriptionRounds + localRounds;
  const hasUnpricedUsage = unpricedRounds > 0;
  const costCompleteness: RunCostCompletenessV1 =
    hasUnpricedUsage && (pricedRounds > 0 || freeRounds > 0)
      ? "partial"
      : hasUnpricedUsage
        ? "unknown"
        : pricedRounds === 0 && freeRounds > 0
          ? "free"
          : "complete";

  const spendProvenance: SpendProvenanceV1 = hasUnpricedUsage
    ? "unknown_reserved"
    : providerReportedRounds > 0 && tokenEstimatedRounds === 0
      ? "provider_reported"
      : "token_estimated";

  const lastRound = rounds[rounds.length - 1]!;
  const costUsd =
    costCompleteness === "unknown" ? undefined : fromMicroUsd(totalKnownMicro);
  const byModel: RunModelUsageBreakdownV1[] = [...modelMap.values()].map(
    (item) => ({
      cacheCreationTokens: item.cacheCreationTokens,
      cachedTokens: item.cachedTokens,
      estimatedCostUsd: fromMicroUsd(item.estimatedMicro),
      inputTokens: item.inputTokens,
      knownCostUsd: fromMicroUsd(item.knownMicro),
      localRounds: item.localRounds,
      model: item.model,
      outputTokens: item.outputTokens,
      provider: item.provider,
      rounds: item.rounds,
      subscriptionRounds: item.subscriptionRounds,
      unpricedRounds: item.unpricedRounds,
    }),
  );

  return {
    ...(lastRound.agentId ? { agentId: lastRound.agentId } : {}),
    apiRequests,
    at: lastRound.occurredAt,
    byModel,
    ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
    ...(cachedTokens > 0 ? { cacheReadTokens: cachedTokens } : {}),
    completionTokens,
    costCompleteness,
    ...(costUsd !== undefined ? { costUsd } : {}),
    estimatedCostUsd: fromMicroUsd(estimatedMicro),
    executionRounds: rounds.length,
    failedAttemptCostUsd: fromMicroUsd(failedMicro),
    hasUnpricedUsage,
    knownCostUsd: fromMicroUsd(knownMicro),
    localRounds,
    model: lastRound.model,
    promptTokens,
    provider: lastRound.provider,
    retryCostUsd: fromMicroUsd(retryMicro),
    runId,
    spendProvenance,
    subscriptionRounds,
    taskOutcome: existing?.taskOutcome ?? "in_progress",
    totalKnownCostUsd: fromMicroUsd(totalKnownMicro),
    unpricedRounds,
  };
}

export class UsageLog {
  private readonly inFlightMicro = new Map<string, number>();

  public constructor(
    private readonly store: UsageLogStoreV1,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Total USD currently reserved by active in-flight model dispatches. */
  inFlightReservedUsd(excludeReservationId?: string): number {
    return fromMicroUsd(this.#totalInFlightMicro(excludeReservationId));
  }

  /** Releases an active in-flight reservation by id if still held. */
  releaseInFlight(reservationId: string): void {
    this.inFlightMicro.delete(reservationId);
  }

  /** True when one or more lost/interrupted paid calls still await reconciliation. */
  hasUncertainPendingBalance(): boolean {
    return (this.#state().pendingSettlements ?? []).some(
      (entry) => entry.status === "pending",
    );
  }

  /** Total USD currently reserved by persisted pending settlements awaiting reconciliation. */
  pendingReservedUsd(excludeReservationId?: string): number {
    return fromMicroUsd(this.#totalPendingMicro(excludeReservationId));
  }

  /** Snapshot of persisted pending and recently reconciled settlements. */
  pendingSettlements(): readonly PendingSpendSettlementV1[] {
    return [...(this.#state().pendingSettlements ?? [])];
  }

  /**
   * Moves an uncertain/lost-response reservation from volatile in-memory state
   * into durable storage so spend caps remain fail-closed across restarts until
   * reconciled or explicitly released. Idempotent by `reservationId`.
   */
  markSettlementPending(input: {
    readonly createdAt?: string;
    readonly localDay?: string;
    readonly model: string;
    readonly provider: string;
    readonly reservationId: string;
    readonly reservedUsd: number;
    readonly roundId: string;
    readonly runId: string;
  }): PendingSpendSettlementV1 {
    this.inFlightMicro.delete(input.reservationId);
    const state = this.#state();
    const list = [...(state.pendingSettlements ?? [])];
    const existing = list.find(
      (entry) => entry.reservationId === input.reservationId,
    );
    if (existing) {
      return existing;
    }
    const createdDate = input.createdAt
      ? new Date(input.createdAt)
      : this.now();
    const createdAt = Number.isNaN(createdDate.getTime())
      ? this.now().toISOString()
      : createdDate.toISOString();
    const settlement: PendingSpendSettlementV1 = {
      createdAt,
      localDay: input.localDay ?? localDay(createdDate),
      model: input.model,
      provider: input.provider,
      reservationId: input.reservationId,
      reservedUsd: fromMicroUsd(toMicroUsd(input.reservedUsd)),
      roundId: input.roundId,
      runId: input.runId,
      status: "pending",
    };
    const nextPending = boundPendingSettlements([...list, settlement]);
    this.store.save({
      days: state.days,
      pendingSettlements: nextPending,
      ...(state.rounds ? { rounds: state.rounds } : {}),
      runs: state.runs,
      schemaVersion: USAGE_LOG_SCHEMA_VERSION,
    });
    return settlement;
  }

  /**
   * Reconciles or releases a persisted pending settlement idempotently.
   * When reconciling a billed round, pins the original `localDay` from the
   * pending record and commits round usage + settlement status atomically.
   */
  reconcilePendingSettlement(input: {
    readonly outcome: "reconciled" | "released";
    readonly reservationId: string;
    readonly round?: Omit<
      RoundUsageInputV1,
      "model" | "occurredAt" | "provider" | "roundId" | "runId"
    > & {
      readonly model?: string;
      readonly occurredAt?: string;
      readonly provider?: string;
    };
  }): {
    readonly alreadySettled: boolean;
    readonly reconciled: boolean;
    readonly run?: RunUsageV1;
    readonly settlement?: PendingSpendSettlementV1;
  } {
    this.inFlightMicro.delete(input.reservationId);
    const state = this.#state();
    const list = [...(state.pendingSettlements ?? [])];
    const idx = list.findIndex(
      (entry) => entry.reservationId === input.reservationId,
    );
    if (idx < 0) {
      return { alreadySettled: false, reconciled: false };
    }
    const existing = list[idx]!;
    if (existing.status !== "pending") {
      return { alreadySettled: true, reconciled: false, settlement: existing };
    }
    const reconciledAt = this.now().toISOString();
    const settledCostUsd =
      input.outcome === "released"
        ? 0
        : input.round
          ? input.round.costClass === "provider_reported"
            ? fromMicroUsd(
                toMicroUsd(validNonNegativeUsd(input.round.knownCostUsd) ?? 0),
              )
            : input.round.costClass === "token_estimated"
              ? fromMicroUsd(
                  toMicroUsd(
                    validNonNegativeUsd(input.round.estimatedCostUsd) ?? 0,
                  ),
                )
              : 0
          : undefined;
    const updated: PendingSpendSettlementV1 = {
      ...existing,
      reconciledAt,
      ...(settledCostUsd !== undefined ? { settledCostUsd } : {}),
      status: input.outcome,
    };
    list[idx] = updated;
    const nextPending = boundPendingSettlements(list);
    if (input.outcome === "reconciled" && input.round) {
      const run = this.#recordRoundInternal(
        {
          ...input.round,
          model: input.round.model ?? existing.model,
          occurredAt: input.round.occurredAt ?? existing.createdAt,
          provider: input.round.provider ?? existing.provider,
          roundId: existing.roundId,
          runId: existing.runId,
        },
        existing.localDay,
        nextPending,
      );
      return {
        alreadySettled: false,
        reconciled: true,
        run,
        settlement: updated,
      };
    }
    this.store.save({
      days: state.days,
      pendingSettlements: nextPending,
      ...(state.rounds ? { rounds: state.rounds } : {}),
      runs: state.runs,
      schemaVersion: USAGE_LOG_SCHEMA_VERSION,
    });
    return { alreadySettled: false, reconciled: true, settlement: updated };
  }

  /**
   * Returns the tightest remaining USD headroom across configured rolling
   * caps (`daily`, `weekly`, `monthly`), or `undefined` when all caps are null.
   */
  remainingRollingHeadroomUsd(
    caps: RollingSpendCapsSnapshotV1,
    excludeReservationId?: string,
  ): number | undefined {
    const periods = this.#activePeriods(caps);
    if (periods.length === 0) return undefined;
    const otherHeldMicro =
      this.#totalInFlightMicro(excludeReservationId) +
      this.#totalPendingMicro(excludeReservationId);
    let minHeadroomMicro = Number.POSITIVE_INFINITY;
    for (const period of periods) {
      const headroom = Math.max(
        0,
        period.capMicro - period.spentMicro - otherHeldMicro,
      );
      if (headroom < minHeadroomMicro) {
        minHeadroomMicro = headroom;
      }
    }
    return fromMicroUsd(minHeadroomMicro);
  }

  tryReserveRollingSpend(input: {
    readonly reservationId: string;
    readonly caps: RollingSpendCapsSnapshotV1;
    readonly estimatedSpendUsd?: number;
    readonly isKnownFree?: boolean;
    readonly maxExposureUsd?: number;
  }): RollingSpendReservationResultV1 {
    if (input.isKnownFree === true) {
      this.inFlightMicro.delete(input.reservationId);
      return {
        ok: true,
        reservedUsd: 0,
        release: () => undefined,
      };
    }

    const otherInFlightMicro = this.#totalInFlightMicro(input.reservationId);
    const otherPendingMicro = this.#totalPendingMicro(input.reservationId);
    const otherHeldMicro = otherInFlightMicro + otherPendingMicro;
    const periods = this.#activePeriods(capsOrDefault(input.caps));
    const hasExplicitEstimate = input.estimatedSpendUsd !== undefined;
    const explicitMicro = hasExplicitEstimate
      ? toMicroUsd(input.estimatedSpendUsd!)
      : undefined;

    if (periods.length === 0) {
      const reservedMicro = explicitMicro ?? 0;
      if (reservedMicro > 0) {
        this.inFlightMicro.set(input.reservationId, reservedMicro);
      } else {
        this.inFlightMicro.delete(input.reservationId);
      }
      return {
        ok: true,
        reservedUsd: fromMicroUsd(reservedMicro),
        release: () => {
          this.inFlightMicro.delete(input.reservationId);
        },
      };
    }

    let minHeadroomMicro = Number.POSITIVE_INFINITY;
    for (const entry of periods) {
      const headroom = Math.max(
        0,
        entry.capMicro - entry.spentMicro - otherHeldMicro,
      );
      if (headroom < minHeadroomMicro) {
        minHeadroomMicro = headroom;
      }
    }

    const requestedMicro =
      explicitMicro !== undefined
        ? explicitMicro
        : input.maxExposureUsd !== undefined
          ? Math.min(minHeadroomMicro, toMicroUsd(input.maxExposureUsd))
          : minHeadroomMicro;

    for (const entry of periods) {
      const capUsd = fromMicroUsd(entry.capMicro);
      const spentUsd = fromMicroUsd(entry.spentMicro);
      const heldUsd = fromMicroUsd(otherHeldMicro);
      const requestedUsd = fromMicroUsd(requestedMicro);
      const alreadyAtCap =
        !hasExplicitEstimate &&
        entry.spentMicro + otherHeldMicro >= entry.capMicro;
      const wouldExceed =
        requestedMicro > 0 &&
        entry.spentMicro + otherHeldMicro + requestedMicro > entry.capMicro;
      if (alreadyAtCap || wouldExceed) {
        const label =
          entry.period === "daily"
            ? "Daily"
            : entry.period === "weekly"
              ? "Weekly (7-day)"
              : "Monthly (30-day)";
        const heldLabel =
          otherPendingMicro > 0 ? "in-flight/pending" : "in-flight";
        return {
          ok: false,
          period: entry.period,
          capUsd,
          spentUsd,
          inFlightReservedUsd: heldUsd,
          requestedUsd,
          reason: `${label} enforced Teyrin spend limit of $${capUsd.toFixed(2)} reached ($${spentUsd.toFixed(4)} estimated spent, $${heldUsd.toFixed(4)} ${heldLabel}). Local free models and unmetered subscription CLIs remain available, or raise the limit in Settings → Safety & Spending.`,
        };
      }
    }

    if (requestedMicro > 0) {
      this.inFlightMicro.set(input.reservationId, requestedMicro);
    } else {
      this.inFlightMicro.delete(input.reservationId);
    }
    return {
      ok: true,
      reservedUsd: fromMicroUsd(requestedMicro),
      release: () => {
        this.inFlightMicro.delete(input.reservationId);
      },
    };
  }

  /**
   * Records or updates one execution round idempotently by `(runId, roundId)`.
   * Pins `localDay` on first write so midnight crossings never rewrite Day 1.
   * Reconciling an estimated round with provider-reported cost replaces the
   * delta cleanly without double counting.
   */
  recordRound(input: RoundUsageInputV1): RunUsageV1 {
    return this.#recordRoundInternal(input);
  }

  #recordRoundInternal(
    input: RoundUsageInputV1,
    pinnedDayOverride?: string,
    pendingSettlementsOverride?: readonly PendingSpendSettlementV1[],
  ): RunUsageV1 {
    const state = this.#state();
    const rounds = [...(state.rounds ?? [])];
    const days: Record<string, DayUsageV1> = { ...state.days };
    const existingIdx = rounds.findIndex(
      (r) =>
        roundKey(r.runId, r.roundId) === roundKey(input.runId, input.roundId),
    );
    const existingRound = existingIdx >= 0 ? rounds[existingIdx] : undefined;
    const occurredDate = input.occurredAt
      ? new Date(input.occurredAt)
      : this.now();
    const occurredAt = Number.isNaN(occurredDate.getTime())
      ? this.now().toISOString()
      : occurredDate.toISOString();
    const pinnedDay =
      existingRound?.localDay ?? pinnedDayOverride ?? localDay(occurredDate);

    const knownCostUsd =
      input.costClass === "provider_reported"
        ? (validNonNegativeUsd(input.knownCostUsd) ?? 0)
        : 0;
    const estimatedCostUsd =
      input.costClass === "token_estimated"
        ? (validNonNegativeUsd(input.estimatedCostUsd) ?? 0)
        : 0;

    const normalizedRound: RoundUsageV1 = {
      ...(input.agentId ? { agentId: input.agentId } : {}),
      apiRequests: Math.max(0, Math.round(input.apiRequests ?? 1)),
      attemptStatus: input.attemptStatus,
      cacheCreationTokens: Math.max(
        0,
        Math.round(input.cacheCreationTokens ?? 0),
      ),
      cachedTokens: Math.max(0, Math.round(input.cachedTokens ?? 0)),
      costClass: input.costClass,
      estimatedCostUsd: fromMicroUsd(toMicroUsd(estimatedCostUsd)),
      inputTokens: Math.max(0, Math.round(input.inputTokens)),
      isRetry: input.isRetry === true,
      knownCostUsd: fromMicroUsd(toMicroUsd(knownCostUsd)),
      localDay: pinnedDay,
      model: input.model,
      occurredAt,
      outputTokens: Math.max(0, Math.round(input.outputTokens)),
      provider: input.provider,
      roundId: input.roundId,
      runId: input.runId,
    };

    const existingRun = state.runs.find((r) => r.runId === input.runId);
    const hadPriorRounds = rounds.some((r) => r.runId === input.runId);
    if (existingRun && !hadPriorRounds) {
      // If a legacy `record()` wrote this run before any per-round record existed,
      // subtract that run-level snapshot before adding the authoritative round so
      // `record()` followed by `recordRound()` never double-counts spend.
      const priorDayKey = localDay(new Date(existingRun.at));
      const priorDay = normalizeDay(days[priorDayKey]);
      const priorCostMicro = toMicroUsd(
        existingRun.totalKnownCostUsd ?? existingRun.costUsd ?? 0,
      );
      const priorHadUnpriced = existingRun.hasUnpricedUsage === true;
      days[priorDayKey] = {
        ...priorDay,
        costUsd: fromMicroUsd(
          Math.max(0, toMicroUsd(priorDay.costUsd) - priorCostMicro),
        ),
        knownCostUsd: fromMicroUsd(
          Math.max(0, toMicroUsd(priorDay.knownCostUsd) - priorCostMicro),
        ),
        unpricedRounds: Math.max(
          0,
          priorDay.unpricedRounds - (priorHadUnpriced ? 1 : 0),
        ),
      };
    }
    if (existingRound) {
      addRoundToDay(days, existingRound, -1);
      rounds[existingIdx] = normalizedRound;
    } else {
      rounds.push(normalizedRound);
    }
    addRoundToDay(days, normalizedRound, 1);

    const runRounds = rounds.filter((r) => r.runId === input.runId);
    const updatedRun = summarizeRunFromRounds(
      input.runId,
      runRounds,
      existingRun,
    );

    // Update run-level counters on the run's first localDay cleanly.
    const runFirstDay = runRounds[0]!.localDay;
    const dayEntry = normalizeDay(days[runFirstDay]);
    const prevHadUnpriced = existingRun?.hasUnpricedUsage === true;
    const nextHasUnpriced = updatedRun.hasUnpricedUsage === true;
    days[runFirstDay] = {
      ...dayEntry,
      requests: existingRun ? dayEntry.requests : dayEntry.requests + 1,
      unpricedRequests: Math.max(
        0,
        dayEntry.unpricedRequests +
          (nextHasUnpriced ? 1 : 0) -
          (prevHadUnpriced ? 1 : 0),
      ),
      userTasks: existingRun ? dayEntry.userTasks : dayEntry.userTasks + 1,
    };

    // If this run was already marked succeeded, keep successfulTasksKnownCostUsd accurate.
    if (existingRun?.taskOutcome === "succeeded") {
      const prevSuccessCost = toMicroUsd(
        existingRun.totalKnownCostUsd ?? existingRun.costUsd ?? 0,
      );
      const nextSuccessCost = toMicroUsd(
        updatedRun.totalKnownCostUsd ?? updatedRun.costUsd ?? 0,
      );
      const curDay = normalizeDay(days[runFirstDay]);
      days[runFirstDay] = {
        ...curDay,
        successfulTasksKnownCostUsd: fromMicroUsd(
          Math.max(
            0,
            toMicroUsd(curDay.successfulTasksKnownCostUsd) -
              (prevHadUnpriced ? 0 : prevSuccessCost) +
              (nextHasUnpriced ? 0 : nextSuccessCost),
          ),
        ),
        successfulTasksPartialSpend: Math.max(
          0,
          curDay.successfulTasksPartialSpend +
            (nextHasUnpriced ? 1 : 0) -
            (prevHadUnpriced ? 1 : 0),
        ),
      };
    }

    const keptDays = Object.keys(days).sort().slice(-MAX_DAYS);
    const keptRuns = [
      ...state.runs.filter((run) => run.runId !== input.runId),
      updatedRun,
    ].slice(-MAX_RUNS);
    const keptRunIds = new Set(keptRuns.map((run) => run.runId));
    const prunedRounds =
      rounds.length > MAX_ROUNDS
        ? rounds.filter((round) => keptRunIds.has(round.runId))
        : rounds;
    const activeRunRounds = prunedRounds
      .filter((round) => round.runId === input.runId)
      .slice(-MAX_ROUNDS);
    const remainingOtherBudget = Math.max(
      0,
      MAX_ROUNDS - activeRunRounds.length,
    );
    const boundedRounds =
      prunedRounds.length > MAX_ROUNDS
        ? [
            ...(remainingOtherBudget > 0
              ? prunedRounds
                  .filter((round) => round.runId !== input.runId)
                  .slice(-remainingOtherBudget)
              : []),
            ...activeRunRounds,
          ]
        : prunedRounds;
    const pendingSettlements =
      pendingSettlementsOverride ?? state.pendingSettlements;
    this.store.save({
      days: Object.fromEntries(keptDays.map((key) => [key, days[key]!])),
      ...(pendingSettlements ? { pendingSettlements } : {}),
      rounds: boundedRounds,
      runs: keptRuns,
      schemaVersion: USAGE_LOG_SCHEMA_VERSION,
    });
    return updatedRun;
  }

  /**
   * Marks the outcome of a user task/run idempotently so cost-per-successful-task
   * metrics stay exact without double counting.
   */
  markTaskOutcome(
    runId: string,
    outcome: RunTaskOutcomeV1,
  ): RunUsageV1 | undefined {
    const state = this.#state();
    const existing = state.runs.find((r) => r.runId === runId);
    if (!existing || existing.taskOutcome === outcome) return existing;
    const rounds = state.rounds ?? [];
    const runRounds = rounds.filter((r) => r.runId === runId);
    const dayKey = runRounds[0]?.localDay ?? localDay(new Date(existing.at));
    const days: Record<string, DayUsageV1> = { ...state.days };
    const day = normalizeDay(days[dayKey]);

    const prevSucceeded = existing.taskOutcome === "succeeded";
    const nextSucceeded = outcome === "succeeded";
    const isPartialOrUnknown =
      existing.hasUnpricedUsage === true ||
      existing.costCompleteness === "partial" ||
      existing.costCompleteness === "unknown" ||
      existing.costUsd === undefined;
    const runKnownMicro = toMicroUsd(
      existing.totalKnownCostUsd ?? existing.costUsd ?? 0,
    );

    if (prevSucceeded && !nextSucceeded) {
      days[dayKey] = {
        ...day,
        successfulTasks: Math.max(0, day.successfulTasks - 1),
        successfulTasksKnownCostUsd: isPartialOrUnknown
          ? day.successfulTasksKnownCostUsd
          : fromMicroUsd(
              Math.max(
                0,
                toMicroUsd(day.successfulTasksKnownCostUsd) - runKnownMicro,
              ),
            ),
        successfulTasksPartialSpend: isPartialOrUnknown
          ? Math.max(0, day.successfulTasksPartialSpend - 1)
          : day.successfulTasksPartialSpend,
      };
    } else if (!prevSucceeded && nextSucceeded) {
      days[dayKey] = {
        ...day,
        successfulTasks: day.successfulTasks + 1,
        successfulTasksKnownCostUsd: isPartialOrUnknown
          ? day.successfulTasksKnownCostUsd
          : fromMicroUsd(
              toMicroUsd(day.successfulTasksKnownCostUsd) + runKnownMicro,
            ),
        successfulTasksPartialSpend: isPartialOrUnknown
          ? day.successfulTasksPartialSpend + 1
          : day.successfulTasksPartialSpend,
      };
    }

    const updated: RunUsageV1 = { ...existing, taskOutcome: outcome };
    const keptDays = Object.keys(days).sort().slice(-MAX_DAYS);
    this.store.save({
      days: Object.fromEntries(keptDays.map((key) => [key, days[key]!])),
      ...(state.pendingSettlements
        ? { pendingSettlements: state.pendingSettlements }
        : {}),
      ...(state.rounds ? { rounds: state.rounds } : {}),
      runs: [...state.runs.filter((run) => run.runId !== runId), updated].slice(
        -MAX_RUNS,
      ),
      schemaVersion: USAGE_LOG_SCHEMA_VERSION,
    });
    return updated;
  }

  /**
   * Backwards-compatible idempotent run checkpoint API.
   *
   * INVARIANT: known expenditure from an earlier checkpoint for the same `runId`
   * is NEVER erased to `$0.00` when a subsequent checkpoint reports an unpriced
   * round (`costUsd: undefined`).
   */
  record(entry: Omit<RunUsageV1, "at">): void {
    const state = this.#state();
    const nowDate = this.now();
    const at = nowDate.toISOString();
    const existing = state.runs.find((run) => run.runId === entry.runId);
    const day = existing ? localDay(new Date(existing.at)) : localDay(nowDate);
    const incomingValidCost = validNonNegativeUsd(entry.costUsd);
    const existingValidCost = validNonNegativeUsd(
      existing?.totalKnownCostUsd ?? existing?.costUsd,
    );
    const isIncomingUnknown =
      incomingValidCost === undefined ||
      entry.spendProvenance === "unknown_reserved";

    // Preserve prior known floor if the incoming update omits costUsd.
    const preservedCost =
      incomingValidCost !== undefined ? incomingValidCost : existingValidCost;
    const hasUnpriced =
      isIncomingUnknown ||
      existing?.hasUnpricedUsage === true ||
      entry.hasUnpricedUsage === true;

    const costCompleteness: RunCostCompletenessV1 = hasUnpriced
      ? preservedCost !== undefined
        ? "partial"
        : "unknown"
      : "complete";

    const spendProvenance: SpendProvenanceV1 = hasUnpriced
      ? "unknown_reserved"
      : (entry.spendProvenance ??
        existing?.spendProvenance ??
        "token_estimated");

    const normalizedEntry: RunUsageV1 = {
      ...entry,
      at: existing?.at ?? at,
      costCompleteness,
      ...(preservedCost !== undefined
        ? { costUsd: fromMicroUsd(toMicroUsd(preservedCost)) }
        : {}),
      hasUnpricedUsage: hasUnpriced,
      spendProvenance,
      ...(preservedCost !== undefined
        ? { totalKnownCostUsd: fromMicroUsd(toMicroUsd(preservedCost)) }
        : {}),
      ...(hasUnpriced
        ? { unpricedRounds: Math.max(1, existing?.unpricedRounds ?? 1) }
        : {}),
    };
    if (preservedCost === undefined && "costUsd" in normalizedEntry) {
      delete (normalizedEntry as { costUsd?: number }).costUsd;
    }

    const days: Record<string, DayUsageV1> = { ...state.days };
    const prevBucket = normalizeDay(days[day]);
    const prevCostMicro =
      existingValidCost !== undefined ? toMicroUsd(existingValidCost) : 0;
    const nextCostMicro =
      preservedCost !== undefined ? toMicroUsd(preservedCost) : 0;
    const prevUnpriced =
      existing?.hasUnpricedUsage === true ||
      (existing !== undefined && existingValidCost === undefined);
    days[day] = {
      ...prevBucket,
      costUsd: fromMicroUsd(
        Math.max(
          0,
          toMicroUsd(prevBucket.costUsd) - prevCostMicro + nextCostMicro,
        ),
      ),
      knownCostUsd: fromMicroUsd(
        Math.max(
          0,
          toMicroUsd(prevBucket.knownCostUsd) - prevCostMicro + nextCostMicro,
        ),
      ),
      requests: existing ? prevBucket.requests : prevBucket.requests + 1,
      unpricedRequests: Math.max(
        0,
        prevBucket.unpricedRequests +
          (hasUnpriced ? 1 : 0) -
          (prevUnpriced ? 1 : 0),
      ),
      unpricedRounds: Math.max(
        0,
        prevBucket.unpricedRounds + (hasUnpriced && !prevUnpriced ? 1 : 0),
      ),
      userTasks: existing ? prevBucket.userTasks : prevBucket.userTasks + 1,
    };
    const kept = Object.keys(days).sort().slice(-MAX_DAYS);
    this.store.save({
      days: Object.fromEntries(kept.map((key) => [key, days[key]!])),
      ...(state.pendingSettlements
        ? { pendingSettlements: state.pendingSettlements }
        : {}),
      ...(state.rounds ? { rounds: state.rounds } : {}),
      runs: [
        ...state.runs.filter((run) => run.runId !== entry.runId),
        normalizedEntry,
      ].slice(-MAX_RUNS),
      schemaVersion: USAGE_LOG_SCHEMA_VERSION,
    });
  }

  forRun(runId: string): RunUsageV1 | undefined {
    return this.#state().runs.find((run) => run.runId === runId);
  }

  roundsForRun(runId: string): readonly RoundUsageV1[] {
    return (this.#state().rounds ?? []).filter((r) => r.runId === runId);
  }

  /** Today's total, the last seven days, the rolling 30-day monthly spend, and cost-per-successful-task. */
  summary(): {
    readonly costPerSuccessfulTaskUsd: number | undefined;
    readonly directCostPerSuccessfulTaskUsd?: number | undefined;
    readonly month: DayUsageV1;
    readonly partialSpendSuccessfulTasks: number;
    readonly thirtyDays: readonly (DayUsageV1 & { readonly day: string })[];
    readonly today: DayUsageV1;
    readonly week: readonly (DayUsageV1 & { readonly day: string })[];
  } {
    const state = this.#state();
    const todayKey = localDay(this.now());
    const thirtyDays = Array.from({ length: 30 }, (_, offset) => {
      const date = new Date(this.now());
      date.setDate(date.getDate() - offset);
      const day = localDay(date);
      return { day, ...normalizeDay(state.days[day]) };
    });
    const week = thirtyDays.slice(0, 7);
    const month = thirtyDays.reduce<Required<DayUsageV1>>(
      (totals, entry) => ({
        apiRequests: totals.apiRequests + entry.apiRequests,
        costUsd: fromMicroUsd(
          toMicroUsd(totals.costUsd) + toMicroUsd(entry.costUsd),
        ),
        estimatedCostUsd: fromMicroUsd(
          toMicroUsd(totals.estimatedCostUsd) +
            toMicroUsd(entry.estimatedCostUsd),
        ),
        executionRounds: totals.executionRounds + entry.executionRounds,
        failedAttemptCostUsd: fromMicroUsd(
          toMicroUsd(totals.failedAttemptCostUsd) +
            toMicroUsd(entry.failedAttemptCostUsd),
        ),
        knownCostUsd: fromMicroUsd(
          toMicroUsd(totals.knownCostUsd) + toMicroUsd(entry.knownCostUsd),
        ),
        localRounds: totals.localRounds + entry.localRounds,
        requests: totals.requests + entry.requests,
        retryCostUsd: fromMicroUsd(
          toMicroUsd(totals.retryCostUsd) + toMicroUsd(entry.retryCostUsd),
        ),
        subscriptionRounds:
          totals.subscriptionRounds + entry.subscriptionRounds,
        successfulTasks: totals.successfulTasks + entry.successfulTasks,
        successfulTasksKnownCostUsd: fromMicroUsd(
          toMicroUsd(totals.successfulTasksKnownCostUsd) +
            toMicroUsd(entry.successfulTasksKnownCostUsd),
        ),
        successfulTasksPartialSpend:
          totals.successfulTasksPartialSpend +
          entry.successfulTasksPartialSpend,
        unpricedRequests: totals.unpricedRequests + entry.unpricedRequests,
        unpricedRounds: totals.unpricedRounds + entry.unpricedRounds,
        userTasks: totals.userTasks + entry.userTasks,
      }),
      emptyDay(),
    );
    const completeSuccessfulTasks =
      month.successfulTasks - month.successfulTasksPartialSpend;
    const costPerSuccessfulTaskUsd =
      completeSuccessfulTasks > 0
        ? fromMicroUsd(toMicroUsd(month.costUsd) / completeSuccessfulTasks)
        : undefined;
    const directCostPerSuccessfulTaskUsd =
      completeSuccessfulTasks > 0
        ? fromMicroUsd(
            toMicroUsd(month.successfulTasksKnownCostUsd) /
              completeSuccessfulTasks,
          )
        : undefined;
    return {
      costPerSuccessfulTaskUsd,
      directCostPerSuccessfulTaskUsd,
      month,
      partialSpendSuccessfulTasks: month.successfulTasksPartialSpend,
      thirtyDays,
      today: normalizeDay(state.days[todayKey]),
      week,
    };
  }

  #activePeriods(caps: RollingSpendCapsSnapshotV1): readonly {
    readonly period: RollingSpendPeriodV1;
    readonly capMicro: number;
    readonly spentMicro: number;
  }[] {
    const summary = this.summary();
    const periods: {
      readonly period: RollingSpendPeriodV1;
      readonly capMicro: number;
      readonly spentMicro: number;
    }[] = [];
    if (caps.dailyUsdCents !== null) {
      periods.push({
        period: "daily",
        capMicro: centsToMicroUsd(caps.dailyUsdCents),
        spentMicro: toMicroUsd(summary.today.costUsd),
      });
    }
    if (caps.weeklyUsdCents !== null) {
      const weeklyCost = summary.week.reduce(
        (sum, day) => sum + toMicroUsd(day.costUsd),
        0,
      );
      periods.push({
        period: "weekly",
        capMicro: centsToMicroUsd(caps.weeklyUsdCents),
        spentMicro: weeklyCost,
      });
    }
    if (caps.monthlyUsdCents !== null) {
      periods.push({
        period: "monthly",
        capMicro: centsToMicroUsd(caps.monthlyUsdCents),
        spentMicro: toMicroUsd(summary.month.costUsd),
      });
    }
    return periods;
  }

  #totalInFlightMicro(excludeReservationId?: string): number {
    let total = 0;
    for (const [id, micro] of this.inFlightMicro.entries()) {
      if (excludeReservationId !== undefined && id === excludeReservationId) {
        continue;
      }
      total += micro;
    }
    return total;
  }

  #totalPendingMicro(excludeReservationId?: string): number {
    let total = 0;
    for (const entry of this.#state().pendingSettlements ?? []) {
      if (entry.status !== "pending") continue;
      if (
        excludeReservationId !== undefined &&
        entry.reservationId === excludeReservationId
      ) {
        continue;
      }
      total += toMicroUsd(entry.reservedUsd);
    }
    return total;
  }

  #state(): UsageLogStateV1 {
    const stored = this.store.load();
    return stored &&
      typeof stored === "object" &&
      Array.isArray(stored.runs) &&
      stored.days
      ? stored
      : {
          days: {},
          pendingSettlements: [],
          rounds: [],
          runs: [],
          schemaVersion: USAGE_LOG_SCHEMA_VERSION,
        };
  }
}

function boundPendingSettlements(
  entries: readonly PendingSpendSettlementV1[],
): readonly PendingSpendSettlementV1[] {
  const active = entries.filter((entry) => entry.status === "pending");
  const settled = entries
    .filter((entry) => entry.status !== "pending")
    .slice(-MAX_SETTLED_PENDING);
  return [...settled, ...active];
}

function capsOrDefault(
  caps: RollingSpendCapsSnapshotV1,
): RollingSpendCapsSnapshotV1 {
  return caps;
}

/** The person's calendar day, as YYYY-MM-DD in local time. */
export function localDay(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
