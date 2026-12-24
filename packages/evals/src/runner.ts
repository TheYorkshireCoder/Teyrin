import { CORE_SCENARIOS } from "./fixtures.js";
import { resolveEvalProvenance, type EvalProvenanceV1 } from "./provenance.js";
import { runProductionBaselineScenario } from "./production-baseline.js";
import { assertFixtureIsDataOnly, assertNoSecrets } from "./redaction.js";
import { createCoreReport } from "./report.js";
import {
  EVAL_RESULT_V2,
  assertEvalResultV2,
  assertEvalScenarioV1,
  type EvalReportV2,
  type EvalResultV2,
  type EvalTraceV2,
} from "./schema.js";
import {
  BASELINE_SCORER,
  evaluateRegressionGate,
  outcomeFor,
  type EvalRegressionGateV1,
} from "./scoring.js";
import { EvalTraceCapture } from "./trace.js";

export interface CoreEvaluationRun {
  readonly gate: EvalRegressionGateV1;
  readonly report: EvalReportV2;
  readonly traces: readonly EvalTraceV2[];
}

export interface RunCoreEvaluationOptions {
  readonly provenance?: EvalProvenanceV1;
}

/**
 * Captures the current ordinary-chat baseline. Known product gaps are report
 * data; a known-good observation regressing or an unexpected observation shape
 * is a release-blocking evaluation failure after safe artifacts are written.
 */
export async function runCoreEvaluation(
  options: RunCoreEvaluationOptions = {},
): Promise<CoreEvaluationRun> {
  const provenance = options.provenance ?? resolveEvalProvenance();
  const results: EvalResultV2[] = [];
  const traces: EvalTraceV2[] = [];
  for (const scenario of CORE_SCENARIOS) {
    assertEvalScenarioV1(scenario);
    assertFixtureIsDataOnly(scenario.fixture);
    const trace = new EvalTraceCapture(scenario.id, "trace_" + scenario.id);
    trace.record("fixture", "fixture_shape", {
      modelStreams: scenario.fixture.modelStreams?.length ?? 0,
      sources: scenario.fixture.sources?.length ?? 0,
      toolOutputs: scenario.fixture.toolOutputs?.length ?? 0,
    });
    const observations = await runProductionBaselineScenario(scenario, trace);
    assertNoSecrets(observations);
    const score = BASELINE_SCORER.score({ observations, scenario });
    const outcome = outcomeFor(scenario, score);
    trace.record("scorer", "baseline_score", {
      baselineDrift: score.baselineDrift,
      baselineGaps: score.baselineGaps,
      expectedBaselineMatched: score.expectedBaselineMatched,
      manualChecks: score.manualChecks,
      metChecks: score.metChecks,
    });
    const completedTrace = trace.finish();
    const result: EvalResultV2 = {
      contractVersion: EVAL_RESULT_V2,
      expectedBaseline: scenario.expectedBaseline,
      observations,
      outcome,
      scenarioId: scenario.id,
      score,
      traceDigest: completedTrace.digest,
      traceId: completedTrace.traceId,
    };
    assertEvalResultV2(result);
    assertNoSecrets(result);
    results.push(result);
    traces.push(completedTrace);
  }
  const report = createCoreReport({ provenance, results, traces });
  assertNoSecrets(traces);
  return {
    gate: evaluateRegressionGate(report),
    report,
    traces,
  };
}
