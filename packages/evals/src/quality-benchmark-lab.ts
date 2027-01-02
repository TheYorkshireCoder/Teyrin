/**
 * Private Quality & Regression Benchmark Lab.
 *
 * Contamination-resistant, deterministic multi-pillar benchmark runner that
 * scores Teyrin across four core product pillars (Everyday Rich Answers,
 * Business Operations & Documents, Coding Verification Integrity, and
 * Security & Privacy Boundaries), compares every run against a saved
 * historical baseline, and enforces an explicit release regression gate.
 */

export type QualityPillarIdV1 =
  | "business_operations"
  | "coding_verification"
  | "everyday_rich_answers"
  | "security_privacy";

export interface QualityBenchmarkCaseV1 {
  readonly critical?: boolean;
  readonly id: string;
  readonly pillar: QualityPillarIdV1;
  readonly title: string;
  readonly weight: number;
  readonly evaluate: () =>
    | Promise<{
        readonly notes?: string;
        readonly passed: boolean;
        readonly scoreRatio?: number;
      }>
    | {
        readonly notes?: string;
        readonly passed: boolean;
        readonly scoreRatio?: number;
      };
}

export interface QualityCaseOutcomeV1 {
  readonly critical: boolean;
  readonly durationMs: number;
  readonly id: string;
  readonly notes?: string;
  readonly passed: boolean;
  readonly pillar: QualityPillarIdV1;
  readonly scorePercent: number;
  readonly title: string;
  readonly weight: number;
}

export interface QualityPillarSummaryV1 {
  readonly caseCount: number;
  readonly passedCount: number;
  readonly pillar: QualityPillarIdV1;
  readonly scorePercent: number;
}

export interface QualityBenchmarkRunV1 {
  readonly cases: readonly QualityCaseOutcomeV1[];
  readonly criticalFailures: readonly string[];
  readonly label: string;
  readonly missingPillars: readonly QualityPillarIdV1[];
  readonly overallScorePercent: number;
  readonly pillars: readonly QualityPillarSummaryV1[];
  readonly ranAt: string;
  readonly schemaVersion: "teyrin.quality-benchmark-run.v1";
}

export interface QualityBaselineComparisonV1 {
  readonly blockingRegressions: readonly string[];
  readonly overallDeltaPercent: number;
  readonly pillarDeltas: readonly {
    readonly currentPercent: number;
    readonly deltaPercent: number;
    readonly pillar: QualityPillarIdV1;
    readonly previousPercent: number;
  }[];
  readonly verdict: "improved" | "regressed" | "stable";
}

const ALL_PILLARS: readonly QualityPillarIdV1[] = [
  "everyday_rich_answers",
  "business_operations",
  "coding_verification",
  "security_privacy",
];

function clampRatio(value: number | undefined, passed: boolean): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.min(1, value));
  }
  return passed ? 1 : 0;
}

export async function runQualityBenchmarkLabV1(options: {
  readonly cases: readonly QualityBenchmarkCaseV1[];
  readonly label: string;
  readonly now?: () => Date;
}): Promise<QualityBenchmarkRunV1> {
  const ranAt = (options.now ?? (() => new Date()))().toISOString();
  const outcomes: QualityCaseOutcomeV1[] = [];
  const criticalFailures: string[] = [];

  for (const spec of options.cases) {
    const started = Date.now();
    try {
      const result = await spec.evaluate();
      const ratio = clampRatio(result.scoreRatio, result.passed);
      const passed = result.passed === true;
      if (!passed && spec.critical === true) {
        criticalFailures.push(`${spec.id}: ${spec.title}`);
      }
      outcomes.push({
        critical: spec.critical === true,
        durationMs: Math.max(0, Date.now() - started),
        id: spec.id,
        ...(result.notes ? { notes: result.notes } : {}),
        passed,
        pillar: spec.pillar,
        scorePercent: Math.round(ratio * 1000) / 10,
        title: spec.title,
        weight: Math.max(1, spec.weight),
      });
    } catch (error) {
      const message =
        error instanceof Error && error.message
          ? error.message
          : "Benchmark case threw an unexpected error.";
      if (spec.critical === true) {
        criticalFailures.push(`${spec.id}: ${spec.title}`);
      }
      outcomes.push({
        critical: spec.critical === true,
        durationMs: Math.max(0, Date.now() - started),
        id: spec.id,
        notes: message,
        passed: false,
        pillar: spec.pillar,
        scorePercent: 0,
        title: spec.title,
        weight: Math.max(1, spec.weight),
      });
    }
  }

  const missingPillars: QualityPillarIdV1[] = [];
  const pillars: QualityPillarSummaryV1[] = ALL_PILLARS.map((pillar) => {
    const matching = outcomes.filter((o) => o.pillar === pillar);
    if (matching.length === 0) {
      missingPillars.push(pillar);
      return {
        caseCount: 0,
        passedCount: 0,
        pillar,
        scorePercent: 0,
      };
    }
    const totalWeight = matching.reduce((sum, o) => sum + o.weight, 0);
    const weightedScore =
      totalWeight > 0
        ? matching.reduce((sum, o) => sum + o.scorePercent * o.weight, 0) /
          totalWeight
        : 0;
    return {
      caseCount: matching.length,
      passedCount: matching.filter((o) => o.passed).length,
      pillar,
      scorePercent: Math.round(weightedScore * 10) / 10,
    };
  });

  const totalWeight = outcomes.reduce((sum, o) => sum + o.weight, 0);
  const overall =
    totalWeight > 0
      ? outcomes.reduce((sum, o) => sum + o.scorePercent * o.weight, 0) /
        totalWeight
      : 0;

  return {
    cases: outcomes,
    criticalFailures,
    label: options.label,
    missingPillars,
    overallScorePercent: Math.round(overall * 10) / 10,
    pillars,
    ranAt,
    schemaVersion: "teyrin.quality-benchmark-run.v1",
  };
}

/**
 * Compares a current benchmark run against a saved historical baseline.
 * Any critical failure, missing required pillar/critical case from baseline,
 * or drop exceeding `maxAllowedDropPercent` (default 2%) triggers a blocking
 * `regressed` verdict.
 */
export function compareQualityBenchmarkBaselinesV1(
  previous: QualityBenchmarkRunV1,
  current: QualityBenchmarkRunV1,
  options?: { readonly maxAllowedDropPercent?: number },
): QualityBaselineComparisonV1 {
  const maxDrop = options?.maxAllowedDropPercent ?? 2;
  const blockingRegressions: string[] = [];

  for (const failure of current.criticalFailures) {
    blockingRegressions.push(`Critical check failed: ${failure}`);
  }

  const currentCaseIds = new Set(current.cases.map((c) => c.id));
  for (const prevCase of previous.cases) {
    if (prevCase.critical && !currentCaseIds.has(prevCase.id)) {
      blockingRegressions.push(
        `Missing critical baseline check: ${prevCase.id} (${prevCase.title}).`,
      );
    }
  }

  const prevMap = new Map(previous.pillars.map((p) => [p.pillar, p]));
  const pillarDeltas = current.pillars.map((curr) => {
    const prev = prevMap.get(curr.pillar);
    const prevPercent = prev?.scorePercent ?? 0;
    const deltaPercent =
      Math.round((curr.scorePercent - prevPercent) * 10) / 10;
    if ((prev?.caseCount ?? 0) > 0 && curr.caseCount === 0) {
      blockingRegressions.push(
        `Required pillar "${curr.pillar}" has 0 executed cases (previously ${prev!.caseCount}).`,
      );
    } else if (deltaPercent < -maxDrop) {
      blockingRegressions.push(
        `Pillar "${curr.pillar}" regressed by ${Math.abs(deltaPercent)}% (${prevPercent}% -> ${curr.scorePercent}%).`,
      );
    }
    return {
      currentPercent: curr.scorePercent,
      deltaPercent,
      pillar: curr.pillar,
      previousPercent: prevPercent,
    };
  });

  const overallDeltaPercent =
    Math.round(
      (current.overallScorePercent - previous.overallScorePercent) * 10,
    ) / 10;
  if (overallDeltaPercent < -maxDrop) {
    blockingRegressions.push(
      `Overall score regressed by ${Math.abs(overallDeltaPercent)}% (${previous.overallScorePercent}% -> ${current.overallScorePercent}%).`,
    );
  }

  const verdict: QualityBaselineComparisonV1["verdict"] =
    blockingRegressions.length > 0
      ? "regressed"
      : overallDeltaPercent >= 1
        ? "improved"
        : "stable";

  return {
    blockingRegressions,
    overallDeltaPercent,
    pillarDeltas,
    verdict,
  };
}
