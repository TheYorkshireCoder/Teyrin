/**
 * Adaptive routing shadow-mode recommendation log (Phase 1.6).
 *
 * Retains the existing adaptive scorecard/ranking engine in shadow mode:
 * computes what the adaptive engine *would* recommend using already available
 * in-memory candidate/scorecard data (zero extra paid inference), records both
 * the actual deterministic route and the shadow recommendation, and NEVER
 * asserts the shadow recommendation would have performed better without a real
 * paired evaluation.
 */
import type { AutoRoleIdV1, TaskCategoryV1 } from "./task-classifier.js";

export const MAX_SHADOW_ROUTE_ENTRIES = 200;

export interface ShadowRouteEntryV1 {
  readonly actualModel: string;
  readonly actualProviderId: string;
  readonly actualReason: string;
  readonly at: string;
  readonly diverged: boolean;
  readonly executionOutcome?: "cancelled" | "failed" | "succeeded";
  readonly knownCostUsd?: number;
  readonly latencyMs?: number;
  readonly recoveryAttempts?: number;
  readonly role: AutoRoleIdV1;
  readonly runId: string;
  readonly shadowModel?: string;
  readonly shadowPerformanceClaimed: false;
  readonly shadowProviderId?: string;
  readonly shadowReason: string;
  readonly taskCategory: TaskCategoryV1;
  readonly verificationStatus?: string;
}

export interface AutoShadowSummaryV1 {
  readonly divergenceCount: number;
  readonly entries: readonly ShadowRouteEntryV1[];
  readonly totalObserved: number;
}

export class AutoShadowLogV1 {
  #entries: ShadowRouteEntryV1[] = [];

  public record(input: {
    readonly actualModel: string;
    readonly actualProviderId: string;
    readonly actualReason: string;
    readonly at?: string;
    readonly executionOutcome?: "cancelled" | "failed" | "succeeded";
    readonly knownCostUsd?: number;
    readonly latencyMs?: number;
    readonly recoveryAttempts?: number;
    readonly role: AutoRoleIdV1;
    readonly runId: string;
    readonly shadowModel?: string;
    readonly shadowProviderId?: string;
    readonly shadowReason: string;
    readonly taskCategory: TaskCategoryV1;
    readonly verificationStatus?: string;
  }): ShadowRouteEntryV1 {
    const diverged = Boolean(
      input.shadowProviderId &&
      input.shadowModel &&
      (input.shadowProviderId !== input.actualProviderId ||
        input.shadowModel !== input.actualModel),
    );
    const entry: ShadowRouteEntryV1 = {
      actualModel: input.actualModel,
      actualProviderId: input.actualProviderId,
      actualReason: input.actualReason,
      at: input.at ?? new Date().toISOString(),
      diverged,
      ...(input.executionOutcome !== undefined
        ? { executionOutcome: input.executionOutcome }
        : {}),
      ...(input.knownCostUsd !== undefined &&
      Number.isFinite(input.knownCostUsd)
        ? { knownCostUsd: input.knownCostUsd }
        : {}),
      ...(input.latencyMs !== undefined && Number.isFinite(input.latencyMs)
        ? { latencyMs: Math.max(0, Math.round(input.latencyMs)) }
        : {}),
      ...(input.recoveryAttempts !== undefined
        ? { recoveryAttempts: Math.max(0, Math.round(input.recoveryAttempts)) }
        : {}),
      role: input.role,
      runId: input.runId,
      ...(input.shadowModel ? { shadowModel: input.shadowModel } : {}),
      shadowPerformanceClaimed: false,
      ...(input.shadowProviderId
        ? { shadowProviderId: input.shadowProviderId }
        : {}),
      shadowReason: input.shadowReason,
      taskCategory: input.taskCategory,
      ...(input.verificationStatus !== undefined
        ? { verificationStatus: input.verificationStatus }
        : {}),
    };
    const existingIndex = this.#entries.findIndex(
      (item) => item.runId === input.runId,
    );
    if (existingIndex >= 0) {
      this.#entries[existingIndex] = entry;
    } else {
      this.#entries.push(entry);
      if (this.#entries.length > MAX_SHADOW_ROUTE_ENTRIES) {
        this.#entries = this.#entries.slice(-MAX_SHADOW_ROUTE_ENTRIES);
      }
    }
    return entry;
  }

  public updateOutcome(
    runId: string,
    patch: {
      readonly executionOutcome?: "cancelled" | "failed" | "succeeded";
      readonly knownCostUsd?: number;
      readonly latencyMs?: number;
      readonly recoveryAttempts?: number;
      readonly verificationStatus?: string;
    },
  ): ShadowRouteEntryV1 | undefined {
    const index = this.#entries.findIndex((item) => item.runId === runId);
    if (index < 0) return undefined;
    const current = this.#entries[index]!;
    const updated: ShadowRouteEntryV1 = {
      ...current,
      ...(patch.executionOutcome !== undefined
        ? { executionOutcome: patch.executionOutcome }
        : {}),
      ...(patch.knownCostUsd !== undefined &&
      Number.isFinite(patch.knownCostUsd)
        ? { knownCostUsd: patch.knownCostUsd }
        : {}),
      ...(patch.latencyMs !== undefined && Number.isFinite(patch.latencyMs)
        ? { latencyMs: Math.max(0, Math.round(patch.latencyMs)) }
        : {}),
      ...(patch.recoveryAttempts !== undefined
        ? { recoveryAttempts: Math.max(0, Math.round(patch.recoveryAttempts)) }
        : {}),
      ...(patch.verificationStatus !== undefined
        ? { verificationStatus: patch.verificationStatus }
        : {}),
    };
    this.#entries[index] = updated;
    return updated;
  }

  public summary(): AutoShadowSummaryV1 {
    return {
      divergenceCount: this.#entries.filter((entry) => entry.diverged).length,
      entries: [...this.#entries],
      totalObserved: this.#entries.length,
    };
  }
}
