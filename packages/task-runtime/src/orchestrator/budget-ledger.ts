import {
  assertNonEmptyString,
  assertNonNegativeFiniteNumber,
} from "./boundary.js";
import { fromMicroUsd, toMicroUsd } from "./spend-guard.js";
import type {
  BudgetLedgerSnapshotV1,
  BudgetReleaseResultV1,
  BudgetReservationResultV1,
  BudgetSettlementResultV1,
} from "./types.js";

export class BudgetReservationLedgerV1 {
  readonly #maxSpendMicro: number;
  readonly #maxInFlightMicro: number | undefined;
  readonly #unbounded: boolean;
  #spentMicro: number;
  #reservedMicro = 0;
  readonly #reservationsMicro = new Map<string, number>();

  public constructor(options: {
    readonly maxSpendUsd: number;
    readonly initialSpentUsd?: number;
    readonly maxInFlightReservationUsd?: number;
    readonly unbounded?: boolean;
  }) {
    assertNonNegativeFiniteNumber(options.maxSpendUsd, "maxSpendUsd");
    const initialSpentUsd = options.initialSpentUsd ?? 0;
    assertNonNegativeFiniteNumber(initialSpentUsd, "initialSpentUsd");
    if (options.maxInFlightReservationUsd !== undefined) {
      assertNonNegativeFiniteNumber(
        options.maxInFlightReservationUsd,
        "maxInFlightReservationUsd",
      );
    }
    this.#unbounded = options.unbounded === true;
    this.#maxSpendMicro = toMicroUsd(options.maxSpendUsd);
    this.#spentMicro = toMicroUsd(initialSpentUsd);
    this.#maxInFlightMicro =
      options.maxInFlightReservationUsd !== undefined
        ? toMicroUsd(options.maxInFlightReservationUsd)
        : undefined;
  }

  public get unbounded(): boolean {
    return this.#unbounded;
  }

  public get maxSpendUsd(): number {
    return fromMicroUsd(this.#maxSpendMicro);
  }

  public get maxInFlightReservationUsd(): number | undefined {
    return this.#maxInFlightMicro !== undefined
      ? fromMicroUsd(this.#maxInFlightMicro)
      : undefined;
  }

  public get spentUsd(): number {
    return fromMicroUsd(this.#spentMicro);
  }

  public get reservedSpendUsd(): number {
    return fromMicroUsd(this.#reservedMicro);
  }

  public get remainingSpendUsd(): number {
    if (this.#unbounded) return Number.POSITIVE_INFINITY;
    return fromMicroUsd(
      Math.max(0, this.#maxSpendMicro - this.#spentMicro - this.#reservedMicro),
    );
  }

  public get reservations(): ReadonlyMap<string, number> {
    const view = new Map<string, number>();
    for (const [intentId, micro] of this.#reservationsMicro.entries()) {
      view.set(intentId, fromMicroUsd(micro));
    }
    return view;
  }

  public getSnapshot(): BudgetLedgerSnapshotV1 {
    const activeReservations: Record<string, number> = {};
    for (const [intentId, micro] of this.#reservationsMicro.entries()) {
      activeReservations[intentId] = fromMicroUsd(micro);
    }
    return {
      maxSpendUsd: this.maxSpendUsd,
      ...(this.#maxInFlightMicro !== undefined
        ? { maxInFlightReservationUsd: this.maxInFlightReservationUsd }
        : {}),
      spentUsd: this.spentUsd,
      reservedSpendUsd: this.reservedSpendUsd,
      remainingSpendUsd: this.remainingSpendUsd,
      activeReservations,
    };
  }

  public reserve(
    intentId: string,
    estimatedSpendUsd: number,
  ): BudgetReservationResultV1 {
    assertNonEmptyString(intentId, "intentId");
    assertNonNegativeFiniteNumber(estimatedSpendUsd, "estimatedSpendUsd");
    const requestedMicro = toMicroUsd(estimatedSpendUsd);

    if (this.#reservationsMicro.has(intentId)) {
      return {
        ok: false,
        reason: `Intent "${intentId}" already holds an active spend reservation.`,
        intentId,
        requestedUsd: fromMicroUsd(requestedMicro),
        maxSpendUsd: this.maxSpendUsd,
        spentUsd: this.spentUsd,
        reservedSpendUsd: this.reservedSpendUsd,
        remainingSpendUsd: this.remainingSpendUsd,
      };
    }

    if (
      !this.#unbounded &&
      this.#spentMicro + this.#reservedMicro + requestedMicro >
        this.#maxSpendMicro
    ) {
      return {
        ok: false,
        reason: `Spend reservation of $${fromMicroUsd(requestedMicro).toFixed(4)} would exceed maxSpendUsd ($${this.maxSpendUsd.toFixed(4)}; spent=$${this.spentUsd.toFixed(4)}, reserved=$${this.reservedSpendUsd.toFixed(4)}).`,
        intentId,
        requestedUsd: fromMicroUsd(requestedMicro),
        maxSpendUsd: this.maxSpendUsd,
        spentUsd: this.spentUsd,
        reservedSpendUsd: this.reservedSpendUsd,
        remainingSpendUsd: this.remainingSpendUsd,
      };
    }

    if (
      this.#maxInFlightMicro !== undefined &&
      this.#reservedMicro + requestedMicro > this.#maxInFlightMicro
    ) {
      return {
        ok: false,
        reason: `Concurrent in-flight reservation of $${fromMicroUsd(requestedMicro).toFixed(4)} would exceed maxInFlightReservationUsd ($${fromMicroUsd(this.#maxInFlightMicro).toFixed(4)}; currently reserved=$${this.reservedSpendUsd.toFixed(4)}).`,
        intentId,
        requestedUsd: fromMicroUsd(requestedMicro),
        maxSpendUsd: this.maxSpendUsd,
        spentUsd: this.spentUsd,
        reservedSpendUsd: this.reservedSpendUsd,
        remainingSpendUsd: this.remainingSpendUsd,
      };
    }

    this.#reservationsMicro.set(intentId, requestedMicro);
    this.#reservedMicro += requestedMicro;

    return {
      ok: true,
      intentId,
      reservedUsd: fromMicroUsd(requestedMicro),
      maxSpendUsd: this.maxSpendUsd,
      spentUsd: this.spentUsd,
      reservedSpendUsd: this.reservedSpendUsd,
      remainingSpendUsd: this.remainingSpendUsd,
    };
  }

  public expandReservation(intentId: string, additionalUsd: number): boolean {
    assertNonEmptyString(intentId, "intentId");
    assertNonNegativeFiniteNumber(additionalUsd, "additionalUsd");
    const addMicro = toMicroUsd(additionalUsd);
    if (addMicro === 0) return this.#reservationsMicro.has(intentId);
    const existingMicro = this.#reservationsMicro.get(intentId);
    if (existingMicro === undefined) return false;
    if (
      !this.#unbounded &&
      this.#spentMicro + this.#reservedMicro + addMicro > this.#maxSpendMicro
    ) {
      return false;
    }
    if (
      this.#maxInFlightMicro !== undefined &&
      this.#reservedMicro + addMicro > this.#maxInFlightMicro
    ) {
      return false;
    }
    this.#reservationsMicro.set(intentId, existingMicro + addMicro);
    this.#reservedMicro += addMicro;
    return true;
  }

  public settle(
    intentId: string,
    actualSpendUsd: number,
  ): BudgetSettlementResultV1 {
    assertNonEmptyString(intentId, "intentId");
    assertNonNegativeFiniteNumber(actualSpendUsd, "actualSpendUsd");
    const reservedMicro = this.#reservationsMicro.get(intentId);
    if (reservedMicro === undefined) {
      throw new Error(
        `Cannot settle spend for intent "${intentId}": no active reservation exists.`,
      );
    }
    const actualMicro = toMicroUsd(actualSpendUsd);
    this.#reservationsMicro.delete(intentId);
    this.#reservedMicro -= reservedMicro;
    this.#spentMicro += actualMicro;
    const refundedMicro = Math.max(0, reservedMicro - actualMicro);
    return {
      intentId,
      reservedUsd: fromMicroUsd(reservedMicro),
      actualSpendUsd: fromMicroUsd(actualMicro),
      refundedUsd: fromMicroUsd(refundedMicro),
      maxSpendUsd: this.maxSpendUsd,
      spentUsd: this.spentUsd,
      reservedSpendUsd: this.reservedSpendUsd,
      remainingSpendUsd: this.remainingSpendUsd,
    };
  }

  public release(intentId: string): BudgetReleaseResultV1 {
    assertNonEmptyString(intentId, "intentId");
    const reservedMicro = this.#reservationsMicro.get(intentId);
    if (reservedMicro === undefined) {
      return {
        released: false,
        intentId,
        releasedUsd: 0,
        maxSpendUsd: this.maxSpendUsd,
        spentUsd: this.spentUsd,
        reservedSpendUsd: this.reservedSpendUsd,
        remainingSpendUsd: this.remainingSpendUsd,
      };
    }
    this.#reservationsMicro.delete(intentId);
    this.#reservedMicro -= reservedMicro;
    return {
      released: true,
      intentId,
      releasedUsd: fromMicroUsd(reservedMicro),
      maxSpendUsd: this.maxSpendUsd,
      spentUsd: this.spentUsd,
      reservedSpendUsd: this.reservedSpendUsd,
      remainingSpendUsd: this.remainingSpendUsd,
    };
  }
}
