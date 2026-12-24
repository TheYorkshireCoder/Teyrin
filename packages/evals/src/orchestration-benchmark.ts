/**
 * Four-arm multi-agent orchestration benchmark harness (Phase 5 — REM-18).
 *
 * Compares:
 *   A: single_model
 *   B: architect_plus_2_workers
 *   C: architect_plus_4_workers_review
 *   D: premium_single_model
 *
 * Tracks all 9 required metrics honestly with strict `liveRunExecuted: false`
 * on offline fixture replays so no synthetic output is ever confused with live
 * API results.
 */

export type OrchestrationArmIdV1 =
  | "A_single_model"
  | "B_architect_2_workers"
  | "C_architect_4_workers_review"
  | "D_premium_single_model";

export interface OrchestrationArmRunV1 {
  readonly arm: OrchestrationArmIdV1;
  readonly completedCleanly: boolean;
  readonly costUsd: number | null;
  readonly elapsedSeconds: number;
  readonly hiddenChecksPassed: number;
  readonly hiddenChecksTotal: number;
  readonly humanInterventions: number;
  readonly mergeConflicts: number;
  readonly qualityScore: number; // 0..100
  readonly retries: number;
  readonly taskId: string;
  readonly verificationPassed: boolean;
}

export interface OrchestrationArmSummaryV1 {
  readonly acceptanceRatePct: number;
  readonly arm: OrchestrationArmIdV1;
  readonly avgCostUsd: number | null;
  readonly avgElapsedSeconds: number;
  readonly avgQualityScore: number;
  readonly knownCostRuns: number;
  readonly medianElapsedSeconds: number;
  readonly totalHumanInterventions: number;
  readonly totalMergeConflicts: number;
  readonly totalRetries: number;
  readonly totalRuns: number;
  readonly unknownCostRuns: number;
}

export interface OrchestrationBenchmarkReportV1 {
  readonly arms: readonly OrchestrationArmSummaryV1[];
  readonly generatedAtIso: string;
  readonly liveRunExecuted: boolean;
  readonly recommendedDefaultArm:
    OrchestrationArmIdV1 | "insufficient_live_evidence";
  readonly schemaVersion: 1;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function summariseOrchestrationBenchmarkV1(
  runs: readonly OrchestrationArmRunV1[],
  options: {
    readonly liveRunExecuted: boolean;
    readonly generatedAtIso?: string;
  },
): OrchestrationBenchmarkReportV1 {
  const armsOrder: readonly OrchestrationArmIdV1[] = [
    "A_single_model",
    "B_architect_2_workers",
    "C_architect_4_workers_review",
    "D_premium_single_model",
  ];
  const arms: OrchestrationArmSummaryV1[] = [];

  for (const arm of armsOrder) {
    const bucket = runs.filter((run) => run.arm === arm);
    if (bucket.length === 0) continue;
    const accepted = bucket.filter(
      (run) =>
        run.completedCleanly &&
        run.verificationPassed &&
        run.hiddenChecksTotal > 0 &&
        run.hiddenChecksPassed === run.hiddenChecksTotal,
    ).length;
    const knownCosts = bucket
      .map((run) => run.costUsd)
      .filter((c): c is number => c !== null && Number.isFinite(c));
    const durations = bucket.map((run) => run.elapsedSeconds);
    arms.push({
      acceptanceRatePct: Math.round((accepted / bucket.length) * 1000) / 10,
      arm,
      avgCostUsd:
        knownCosts.length > 0
          ? Math.round(
              (knownCosts.reduce((a, b) => a + b, 0) / knownCosts.length) *
                100_000,
            ) / 100_000
          : null,
      avgElapsedSeconds:
        Math.round(
          (durations.reduce((a, b) => a + b, 0) / durations.length) * 10,
        ) / 10,
      avgQualityScore:
        Math.round(
          (bucket.reduce((a, b) => a + b.qualityScore, 0) / bucket.length) * 10,
        ) / 10,
      knownCostRuns: knownCosts.length,
      medianElapsedSeconds: Math.round(median(durations) * 10) / 10,
      totalHumanInterventions: bucket.reduce(
        (sum, r) => sum + r.humanInterventions,
        0,
      ),
      totalMergeConflicts: bucket.reduce((sum, r) => sum + r.mergeConflicts, 0),
      totalRetries: bucket.reduce((sum, r) => sum + r.retries, 0),
      totalRuns: bucket.length,
      unknownCostRuns: bucket.length - knownCosts.length,
    });
  }

  return {
    arms,
    generatedAtIso: options.generatedAtIso ?? new Date().toISOString(),
    liveRunExecuted: options.liveRunExecuted,
    recommendedDefaultArm: options.liveRunExecuted
      ? ([...arms].sort(
          (left, right) =>
            right.acceptanceRatePct - left.acceptanceRatePct ||
            right.avgQualityScore - left.avgQualityScore ||
            (left.avgCostUsd ?? Number.POSITIVE_INFINITY) -
              (right.avgCostUsd ?? Number.POSITIVE_INFINITY),
        )[0]?.arm ?? "insufficient_live_evidence")
      : "insufficient_live_evidence",
    schemaVersion: 1,
  };
}
