import type {
  EvalBaselineDriftV2,
  EvalObservationV2,
  EvalOutcomeV2,
  EvalReportV2,
  EvalResultV2,
  EvalScenarioV1,
  EvalScoreV2,
} from "./schema.js";

export interface EvalScorer {
  readonly id: string;
  score(input: {
    readonly observations: readonly EvalObservationV2[];
    readonly scenario: EvalScenarioV1;
  }): EvalScoreV2;
}

export interface EvalRegressionGateV1 {
  readonly diagnostics: readonly string[];
  readonly exitCode: 0 | 1;
  readonly failureCount: number;
}

export const BASELINE_SCORER: EvalScorer = {
  id: "baseline-observation-v2",
  score({ observations, scenario }) {
    const baselineGaps = observations.filter(
      (observation) => observation.status === "gap",
    ).length;
    const manualChecks = observations.filter(
      (observation) => observation.status === "manual",
    ).length;
    const metChecks = observations.filter(
      (observation) => observation.status === "met",
    ).length;
    const baselineDrift = determineBaselineDrift(scenario, observations);
    return {
      baselineDrift,
      baselineGaps,
      expectedBaselineMatched: baselineDrift === "none",
      manualChecks,
      metChecks,
      scorerId: "baseline-observation-v2",
    };
  },
};

export function outcomeFor(
  scenario: EvalScenarioV1,
  score: EvalScoreV2,
): EvalOutcomeV2 {
  if (score.baselineDrift === "unexpected") return "baseline_unexpected";
  if (score.baselineDrift === "regression") return "baseline_regression";
  if (scenario.mode === "manual") return "manual_required";
  if (score.baselineGaps > 0) return "baseline_gap";
  if (score.baselineDrift === "improvement") return "baseline_improvement";
  return "baseline_pass";
}

/**
 * The command deliberately accepts known product gaps, but treats loss of a
 * known-good observation and malformed/unexpected baseline drift as a release
 * blocker. Reports are written before this result controls the process exit.
 */
export function evaluateRegressionGate(
  report: EvalReportV2,
): EvalRegressionGateV1 {
  const failures = report.results.filter(
    (result) =>
      result.outcome === "baseline_regression" ||
      result.outcome === "baseline_unexpected",
  );
  return {
    diagnostics: failures.slice(0, 16).map(formatGateDiagnostic),
    exitCode: failures.length > 0 ? 1 : 0,
    failureCount: failures.length,
  };
}

function determineBaselineDrift(
  scenario: EvalScenarioV1,
  observations: readonly EvalObservationV2[],
): EvalBaselineDriftV2 {
  const actualByCode = new Map<string, EvalObservationV2>();
  for (const observation of observations) {
    if (actualByCode.has(observation.code)) return "unexpected";
    actualByCode.set(observation.code, observation);
  }
  if (actualByCode.size !== scenario.expectedObservations.length) {
    return "unexpected";
  }

  let improved = false;
  let regressed = false;
  for (const expected of scenario.expectedObservations) {
    const actual = actualByCode.get(expected.code);
    if (!actual) return "unexpected";
    if (actual.status === expected.status) continue;
    if (expected.status === "gap" && actual.status === "met") {
      improved = true;
      continue;
    }
    if (expected.status === "met" && actual.status === "gap") {
      regressed = true;
      continue;
    }
    return "unexpected";
  }
  if (regressed) return "regression";
  if (improved) return "improvement";
  return "none";
}

function formatGateDiagnostic(result: EvalResultV2): string {
  return (
    result.outcome +
    ": " +
    result.scenarioId +
    " (expected " +
    result.expectedBaseline +
    ", observed " +
    result.score.baselineDrift +
    ")"
  );
}
