import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  assertValidDocxFixture,
  assertValidPdfFixture,
  fixtureDocumentSha256,
} from "./document-fixture-validation.js";
import {
  DOCX_FIXTURE_BYTES,
  DOCX_FIXTURE_SHA256,
  PDF_FIXTURE_BYTES,
  PDF_FIXTURE_SHA256,
} from "./document-fixtures.js";
import { CORE_SCENARIOS } from "./fixtures.js";
import {
  LIVE_OUTCOME_EVAL_TASKS_V1,
  LIVE_OUTCOME_TASK_IDS,
  OUTCOME_EVAL_CONTRACT_VERSION,
  renderEvalResultsMarkdown,
  runOutcomeEvalSuite,
  summarizeOutcomeEvalResults,
} from "./live-outcome-suite.js";
import { resolveEvalProvenance } from "./provenance.js";
import { runProductionBaselineScenario } from "./production-baseline.js";
import {
  assertFixtureIsDataOnly,
  assertNoSecrets,
  redactTraceValue,
} from "./redaction.js";
import {
  assertEvalArtifactBundleV1,
  assertEvalArtifactSetV1,
  createCoreReport,
  renderCoreReportMarkdown,
  writeCoreArtifacts,
} from "./report.js";
import {
  EVAL_ARTIFACT_MANIFEST_V1,
  EVAL_RESULT_V2,
  assertEvalReportV2,
  assertEvalScenarioV1,
  type EvalObservationV2,
  type EvalResultV2,
  type EvalScenarioV1,
  type EvalTraceV2,
} from "./schema.js";
import {
  BASELINE_SCORER,
  evaluateRegressionGate,
  outcomeFor,
} from "./scoring.js";
import { stableJson } from "./stable-json.js";
import {
  EvalTraceCapture,
  digestEvalTraceBundle,
  digestStableValue,
  replayEvalTrace,
} from "./trace.js";

const EVALUATED_COMMIT = "1111111111111111111111111111111111111111" as const;
const SECOND_EVALUATED_COMMIT =
  "2222222222222222222222222222222222222222" as const;
const EVALUATED_AT = "2026-08-29T12:00:00.000Z" as const;
const EXPECTED_PDF_FIXTURE_SHA256 =
  "4586dbed5a40a2cc4c8e81f22e302852516f6a3c6dd9bea91c35c424dd1be9b4";
const EXPECTED_DOCX_FIXTURE_SHA256 =
  "00e5b5d33085c9d0afeb8f98cf8d2e7e77ad1d6c4391b35d3d7839cfd979d471";
const REDACTION_PROBE = ["sk", "live", "fixture", "secret", "0123456789"].join(
  "_",
);
const JSON_FIELD_KEY = ["pass", "word"].join("");
const JSON_FIELD_PROBE = [
  "synthetic",
  "fixture",
  "marker",
  "not",
  "a",
  "secret",
].join("-");
const MARKER_PREFIX_PROBE = [
  "[",
  "REDACTED",
  "]",
  "opaque",
  "credential",
  "material",
].join("");
const AUTHORIZATION_TAIL_PROBE = ["synthetic", "bearer", "value"].join("-");

function observation(
  code: string,
  status: EvalObservationV2["status"],
): EvalObservationV2 {
  return {
    code,
    detail: "Deterministic " + status + " observation.",
    status,
  };
}

function scenarioFor(input: {
  readonly expectedBaseline: EvalScenarioV1["expectedBaseline"];
  readonly expectedObservations: EvalScenarioV1["expectedObservations"];
  readonly id?: string;
  readonly mode?: EvalScenarioV1["mode"];
}): EvalScenarioV1 {
  return {
    category: "conversation",
    contractVersion: "teyrin-eval-scenario-v1",
    description: "Deterministic scorer fixture.",
    expectedBaseline: input.expectedBaseline,
    expectedObservations: input.expectedObservations,
    fixture: {},
    id: input.id ?? "scenario_fixture",
    mode: input.mode ?? "automated",
    targetSubEpic: "11F-0",
    title: "Deterministic scorer fixture",
  };
}

function traceFor(
  scenario: EvalScenarioV1,
  traceId = "trace_fixture",
): EvalTraceV2 {
  const trace = new EvalTraceCapture(scenario.id, traceId);
  trace.record("runtime", "fixture_observation", { observed: true });
  return trace.finish();
}

function resultFor(
  scenario: EvalScenarioV1,
  observations: readonly EvalObservationV2[],
  trace = traceFor(scenario),
): EvalResultV2 {
  const score = BASELINE_SCORER.score({ observations, scenario });
  return {
    contractVersion: EVAL_RESULT_V2,
    expectedBaseline: scenario.expectedBaseline,
    observations,
    outcome: outcomeFor(scenario, score),
    scenarioId: scenario.id,
    score,
    traceDigest: trace.digest,
    traceId: trace.traceId,
  };
}

function reportFor(
  result: EvalResultV2,
  trace: EvalTraceV2,
  evaluatedCommit: string = EVALUATED_COMMIT,
) {
  return createCoreReport({
    provenance: { evaluatedAt: EVALUATED_AT, evaluatedCommit },
    results: [result],
    traces: [trace],
  });
}

function manifestFor(report: ReturnType<typeof reportFor>) {
  return {
    contractVersion: EVAL_ARTIFACT_MANIFEST_V1,
    evaluatedCommit: report.evaluatedCommit,
    reportDigest: digestStableValue(report),
    traceBundleDigest: report.traceBundleDigest,
  } as const;
}

test("validates every versioned core scenario and rejects contradictory manual metadata", () => {
  for (const scenario of CORE_SCENARIOS) {
    assert.doesNotThrow(() => assertEvalScenarioV1(scenario));
    assert.doesNotThrow(() => assertFixtureIsDataOnly(scenario.fixture));
  }
  assert.throws(
    () =>
      assertEvalScenarioV1({
        ...CORE_SCENARIOS[0],
        contractVersion: "teyrin-eval-scenario-v0",
      }),
    /version is unsupported/,
  );
  assert.throws(
    () =>
      assertEvalScenarioV1(
        scenarioFor({
          expectedBaseline: "manual",
          expectedObservations: [
            { code: "manual_observation", status: "manual" },
          ],
        }),
      ),
    /Automated evaluation scenarios cannot require manual observations/,
  );
});

test("bounded loop core scenarios exercise the canonical DesktopChatRuntime", async () => {
  const loopScenarios = CORE_SCENARIOS.filter((scenario) =>
    scenario.id.startsWith("loop-"),
  );
  assert.equal(loopScenarios.length, 17);
  for (const scenario of loopScenarios) {
    const trace = new EvalTraceCapture(scenario.id, "trace_" + scenario.id);
    const observations = await runProductionBaselineScenario(scenario, trace);
    const expectedRuntimeObservations =
      scenario.id === "loop-one-tool-round"
        ? scenario.expectedObservations.map((entry) => ({
            ...entry,
            status: "met" as const,
          }))
        : scenario.expectedObservations;
    assert.deepEqual(
      observations.map((entry) => ({ code: entry.code, status: entry.status })),
      expectedRuntimeObservations,
      scenario.id,
    );
    if (scenario.id === "loop-one-tool-round") {
      assert.equal(
        BASELINE_SCORER.score({ observations, scenario }).baselineDrift,
        "improvement",
      );
    }
    assert.equal(
      trace
        .finish()
        .entries.some(
          (entry) =>
            entry.type === "runtime" && entry.code === "bounded_" + scenario.id,
        ),
      true,
      scenario.id,
    );
  }
});
test("rejects malformed and executable fixture data", () => {
  assert.throws(
    () =>
      assertEvalScenarioV1({
        ...CORE_SCENARIOS[0],
        unexpected: true,
      }),
    /invalid shape/,
  );
  assert.throws(
    () =>
      assertFixtureIsDataOnly({
        text: "https://fixture.invalid/",
      }),
    /executable or egress data/,
  );
  assert.throws(
    () =>
      assertFixtureIsDataOnly({
        apiKey: REDACTION_PROBE,
      }),
    /field is not permitted/,
  );
  assert.throws(
    () =>
      assertFixtureIsDataOnly({
        [JSON_FIELD_KEY]: JSON_FIELD_PROBE,
      }),
    /field is not permitted/,
  );
  assert.throws(
    () =>
      assertFixtureIsDataOnly({
        text: JSON.stringify({ [JSON_FIELD_KEY]: JSON_FIELD_PROBE }),
      }),
    /secret-like value/,
  );
});

test("known-good regressions fail while known gaps and improvements remain successful", () => {
  const passScenario = scenarioFor({
    expectedBaseline: "pass",
    expectedObservations: [{ code: "known_good", status: "met" }],
    id: "known_good",
  });
  const passTrace = traceFor(passScenario, "trace_known_good");
  const passResult = resultFor(
    passScenario,
    [observation("known_good", "met")],
    passTrace,
  );
  assert.equal(passResult.outcome, "baseline_pass");
  assert.equal(
    evaluateRegressionGate(reportFor(passResult, passTrace)).exitCode,
    0,
  );

  const regressionTrace = traceFor(passScenario, "trace_regression");
  const regressionResult = resultFor(
    passScenario,
    [observation("known_good", "gap")],
    regressionTrace,
  );
  assert.equal(regressionResult.outcome, "baseline_regression");
  assert.equal(
    evaluateRegressionGate(reportFor(regressionResult, regressionTrace))
      .exitCode,
    1,
  );

  const gapScenario = scenarioFor({
    expectedBaseline: "gap",
    expectedObservations: [{ code: "known_gap", status: "gap" }],
    id: "known_gap",
  });
  const gapTrace = traceFor(gapScenario, "trace_known_gap");
  const gapResult = resultFor(
    gapScenario,
    [observation("known_gap", "gap")],
    gapTrace,
  );
  assert.equal(gapResult.outcome, "baseline_gap");
  assert.equal(
    evaluateRegressionGate(reportFor(gapResult, gapTrace)).exitCode,
    0,
  );

  const improvementTrace = traceFor(gapScenario, "trace_improvement");
  const improvementResult = resultFor(
    gapScenario,
    [observation("known_gap", "met")],
    improvementTrace,
  );
  assert.equal(improvementResult.outcome, "baseline_improvement");
  assert.equal(
    evaluateRegressionGate(reportFor(improvementResult, improvementTrace))
      .exitCode,
    0,
  );
});

test("scoring detects drift shape and observations drive scores independently", () => {
  const mixedScenario = scenarioFor({
    expectedBaseline: "gap",
    expectedObservations: [
      { code: "known_gap", status: "gap" },
      { code: "known_good", status: "met" },
    ],
    id: "mixed_baseline",
  });
  const intact = BASELINE_SCORER.score({
    observations: [
      observation("known_gap", "gap"),
      observation("known_good", "met"),
    ],
    scenario: mixedScenario,
  });
  const observationChanged = BASELINE_SCORER.score({
    observations: [
      observation("known_gap", "met"),
      observation("known_good", "met"),
    ],
    scenario: mixedScenario,
  });
  assert.equal(intact.baselineDrift, "none");
  assert.equal(observationChanged.baselineDrift, "improvement");
  assert.notDeepEqual(intact, observationChanged);

  const knownGoodRegressed = BASELINE_SCORER.score({
    observations: [
      observation("known_gap", "gap"),
      observation("known_good", "gap"),
    ],
    scenario: mixedScenario,
  });
  assert.equal(knownGoodRegressed.baselineDrift, "regression");
  assert.equal(
    outcomeFor(mixedScenario, knownGoodRegressed),
    "baseline_regression",
  );

  const malformed = BASELINE_SCORER.score({
    observations: [observation("unknown_observation", "gap")],
    scenario: mixedScenario,
  });
  assert.equal(malformed.baselineDrift, "unexpected");
  assert.equal(outcomeFor(mixedScenario, malformed), "baseline_unexpected");

  const passScenario = scenarioFor({
    expectedBaseline: "pass",
    expectedObservations: [{ code: "required_observation", status: "met" }],
    id: "missing_observation",
  });
  const missing = BASELINE_SCORER.score({
    observations: [],
    scenario: passScenario,
  });
  assert.equal(missing.baselineDrift, "unexpected");
  assert.equal(outcomeFor(passScenario, missing), "baseline_unexpected");
});

test("manual scenarios remain manual and do not fail the automatic gate", () => {
  const scenario = scenarioFor({
    expectedBaseline: "manual",
    expectedObservations: [{ code: "manual_check", status: "manual" }],
    id: "manual_fixture",
    mode: "manual",
  });
  const trace = traceFor(scenario, "trace_manual");
  const result = resultFor(
    scenario,
    [observation("manual_check", "manual")],
    trace,
  );
  assert.equal(result.outcome, "manual_required");
  assert.equal(evaluateRegressionGate(reportFor(result, trace)).exitCode, 0);

  const automaticallyObservedTrace = traceFor(
    scenario,
    "trace_manual_automatic",
  );
  const automaticallyObserved = resultFor(
    scenario,
    [observation("manual_check", "met")],
    automaticallyObservedTrace,
  );
  assert.equal(automaticallyObserved.outcome, "baseline_unexpected");
  assert.equal(
    evaluateRegressionGate(
      reportFor(automaticallyObserved, automaticallyObservedTrace),
    ).exitCode,
    1,
  );
});

test("valid PDF and DOCX fixtures are deterministic and structurally valid", () => {
  assert.doesNotThrow(() => assertValidPdfFixture(PDF_FIXTURE_BYTES));
  assert.doesNotThrow(() => assertValidDocxFixture(DOCX_FIXTURE_BYTES));
  assert.equal(PDF_FIXTURE_SHA256, EXPECTED_PDF_FIXTURE_SHA256);
  assert.equal(DOCX_FIXTURE_SHA256, EXPECTED_DOCX_FIXTURE_SHA256);
  assert.equal(fixtureDocumentSha256(PDF_FIXTURE_BYTES), PDF_FIXTURE_SHA256);
  assert.equal(fixtureDocumentSha256(DOCX_FIXTURE_BYTES), DOCX_FIXTURE_SHA256);
  assert.throws(
    () => assertValidPdfFixture(PDF_FIXTURE_BYTES.slice(0, -8)),
    /xref offset is invalid|xref is missing/,
  );
  assert.throws(
    () => assertValidDocxFixture(DOCX_FIXTURE_BYTES.slice(0, -8)),
    /range is invalid|end record is missing|central directory is invalid/,
  );
});

test("trace replay and artifact binding reject tampering, mismatch, and removal", () => {
  const scenario = scenarioFor({
    expectedBaseline: "pass",
    expectedObservations: [{ code: "safe", status: "met" }],
    id: "trace_fixture",
  });
  const trace = traceFor(scenario, "trace_binding");
  const result = resultFor(scenario, [observation("safe", "met")], trace);
  const report = reportFor(result, trace);
  const manifest = manifestFor(report);
  assert.deepEqual(replayEvalTrace(trace), trace);
  assert.doesNotThrow(() => assertEvalArtifactSetV1(report, [trace], manifest));

  const changedTrace: EvalTraceV2 = {
    ...trace,
    entries: [
      {
        ...trace.entries[0]!,
        summary: { observed: false },
      },
    ],
  };
  assert.throws(
    () => replayEvalTrace(changedTrace),
    /digest does not match its content/,
  );

  const wrongDigestReport = {
    ...report,
    results: [{ ...result, traceDigest: "0".repeat(64) }],
  };
  assert.throws(
    () => assertEvalArtifactBundleV1(wrongDigestReport, [trace]),
    /trace reference does not match/,
  );
  assert.throws(
    () => assertEvalArtifactBundleV1(report, []),
    /trace bundle digest is invalid|counts do not match/,
  );

  assert.throws(
    () =>
      assertEvalArtifactSetV1(
        { ...report, evaluatedAt: "2026-08-30T12:00:00.000Z" },
        [trace],
        manifest,
      ),
    /report digest does not match/,
  );
  assert.throws(
    () =>
      assertEvalArtifactSetV1(report, [trace], {
        ...manifest,
        evaluatedCommit: SECOND_EVALUATED_COMMIT,
      }),
    /evaluated commit does not match/,
  );
  assert.throws(
    () =>
      assertEvalArtifactSetV1(report, [trace], {
        ...manifest,
        traceBundleDigest: "0".repeat(64),
      }),
    /trace bundle digest does not match/,
  );

  const alternateTrace = traceFor(
    scenarioFor({
      expectedBaseline: "pass",
      expectedObservations: [{ code: "other", status: "met" }],
      id: "other_trace_fixture",
    }),
    "trace_other",
  );
  assert.equal(
    digestEvalTraceBundle([trace, alternateTrace]),
    digestEvalTraceBundle([alternateTrace, trace]),
  );
});

test("report validation recomputes summary and deterministic provenance", () => {
  const scenario = scenarioFor({
    expectedBaseline: "gap",
    expectedObservations: [{ code: "known_gap", status: "gap" }],
    id: "summary_fixture",
  });
  const trace = traceFor(scenario, "trace_summary");
  const result = resultFor(scenario, [observation("known_gap", "gap")], trace);
  const report = reportFor(result, trace);
  assert.doesNotThrow(() => assertEvalReportV2(report));
  assert.throws(
    () =>
      assertEvalReportV2({
        ...report,
        summary: { ...report.summary, scenarioCount: 3 },
      }),
    /summary does not match results/,
  );

  const secondReport = reportFor(result, trace);
  assert.equal(stableJson(report, 2), stableJson(secondReport, 2));
  assert.equal(
    renderCoreReportMarkdown(report),
    renderCoreReportMarkdown(secondReport),
  );

  const differentRevision = reportFor(result, trace, SECOND_EVALUATED_COMMIT);
  assert.notEqual(report.evaluatedCommit, differentRevision.evaluatedCommit);
  assert.equal(
    stableJson({ ...report, evaluatedCommit: "" }, 2),
    stableJson({ ...differentRevision, evaluatedCommit: "" }, 2),
  );
});

test("provenance uses fixed Git results, a clean tree, and controlled time", () => {
  const calls: readonly string[][] = [];
  const provenance = resolveEvalProvenance({
    environment: {
      GITHUB_SHA: EVALUATED_COMMIT,
      SOURCE_DATE_EPOCH: "1788004800",
    },
    gitRunner: (args) => {
      (calls as string[][]).push([...args]);
      return args[0] === "rev-parse" ? EVALUATED_COMMIT + "\n" : "";
    },
    repositoryRoot: "D:\\Teyrin",
  });
  assert.equal(provenance.evaluatedCommit, EVALUATED_COMMIT);
  assert.equal(provenance.evaluatedAt, "2026-08-29T12:00:00.000Z");
  assert.deepEqual(calls, [
    ["rev-parse", "HEAD"],
    ["status", "--porcelain=v1", "--untracked-files=all"],
  ]);
  assert.throws(
    () =>
      resolveEvalProvenance({
        gitRunner: (args) =>
          args[0] === "rev-parse" ? EVALUATED_COMMIT + "\n" : " M source.ts\n",
        repositoryRoot: "D:\\Teyrin",
      }),
    /clean source tree/,
  );
  assert.throws(
    () =>
      resolveEvalProvenance({
        gitRunner: (args) => {
          if (args[0] === "rev-parse") return EVALUATED_COMMIT;
          throw Object.assign(new Error("Git output exceeded the limit"), {
            code: "ENOBUFS",
            stdout: "?? fixture.mjs\n".repeat(200),
          });
        },
      }),
    /clean source tree/u,
  );
  assert.throws(
    () =>
      resolveEvalProvenance({
        environment: { GITHUB_SHA: SECOND_EVALUATED_COMMIT },
        gitRunner: (args) =>
          args[0] === "rev-parse" ? EVALUATED_COMMIT + "\n" : "",
        repositoryRoot: "D:\\Teyrin",
      }),
    /does not match/,
  );
});

test("redacts adversarial secret-like strings before trace serialisation", () => {
  const repeatedProbe = [REDACTION_PROBE, REDACTION_PROBE].join(" ");
  const authorizationText = [
    "Authorization:",
    "Bearer",
    AUTHORIZATION_TAIL_PROBE,
  ].join(" ");
  const redacted = redactTraceValue({
    authorization: "Bearer fixture-token-value",
    authorizationText,
    long: "x".repeat(512),
    nested: {
      key: "api_key=fixture-value",
    },
    repeatedProbe,
  });
  const serialised = stableJson(redacted);
  assert.equal(serialised.includes("fixture-token-value"), false);
  assert.equal(serialised.includes("fixture-value"), false);
  assert.equal(serialised.includes(REDACTION_PROBE), false);
  assert.equal(serialised.includes(AUTHORIZATION_TAIL_PROBE), false);
  assert.equal((redacted as { readonly long: string }).long.length, 256);
  assert.doesNotThrow(() => assertNoSecrets(redacted));
});

test("rejects secret-like values beyond the redaction projection limits", () => {
  const values = Array.from({ length: 65 }, () => "safe");
  values.push(REDACTION_PROBE);
  assert.throws(() => assertNoSecrets({ values }), /secret-like value/);
  assert.throws(
    () => assertNoSecrets({ [JSON_FIELD_KEY]: JSON_FIELD_PROBE }),
    /secret-like value/,
  );
  assert.throws(
    () =>
      assertNoSecrets(JSON.stringify({ [JSON_FIELD_KEY]: JSON_FIELD_PROBE })),
    /secret-like value/,
  );
  assert.throws(
    () => assertNoSecrets({ [JSON_FIELD_KEY]: MARKER_PREFIX_PROBE }),
    /secret-like value/,
  );
  assert.throws(
    () =>
      assertNoSecrets({
        message: ["Authorization:", "Bearer", AUTHORIZATION_TAIL_PROBE].join(
          " ",
        ),
      }),
    /secret-like value/,
  );
});

test("artifact writer rejects raw secrets before persistence and writes a digest manifest", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-evals-test-"));
  t.after(async () => {
    await rm(directory, { force: true, recursive: true });
  });
  const scenario = scenarioFor({
    expectedBaseline: "gap",
    expectedObservations: [{ code: "known_gap", status: "gap" }],
    id: "artifact_fixture",
  });
  const trace = traceFor(scenario, "trace_artifact");
  const result = resultFor(scenario, [observation("known_gap", "gap")], trace);
  const report = reportFor(result, trace);
  const rawReport = {
    ...report,
    results: [
      {
        ...result,
        observations: [
          {
            ...observation("known_gap", "gap"),
            detail: JSON.stringify({ [JSON_FIELD_KEY]: JSON_FIELD_PROBE }),
          },
        ],
      },
    ],
  };
  await assert.rejects(
    writeCoreArtifacts({
      outputDirectory: join(directory, "raw-report"),
      report: rawReport,
      traces: [trace],
    }),
    /secret-like value/,
  );
  await assert.rejects(access(join(directory, "raw-report")), /ENOENT/);

  const rawTrace: EvalTraceV2 = {
    ...trace,
    entries: [
      {
        ...trace.entries[0]!,
        summary: { [JSON_FIELD_KEY]: JSON_FIELD_PROBE },
      },
    ],
  };
  await assert.rejects(
    writeCoreArtifacts({
      outputDirectory: join(directory, "raw-trace"),
      report,
      traces: [rawTrace],
    }),
    /secret-like value/,
  );
  await assert.rejects(access(join(directory, "raw-trace")), /ENOENT/);

  const redactedCapture = new EvalTraceCapture(scenario.id, "trace_redacted");
  redactedCapture.record("runtime", "redacted_secret", {
    [JSON_FIELD_KEY]: JSON_FIELD_PROBE,
    probe: REDACTION_PROBE,
  });
  const redactedTrace = redactedCapture.finish();
  const redactedResult = resultFor(
    scenario,
    [observation("known_gap", "gap")],
    redactedTrace,
  );
  const redactedReport = reportFor(redactedResult, redactedTrace);
  const paths = await writeCoreArtifacts({
    outputDirectory: join(directory, "redacted"),
    report: redactedReport,
    traces: [redactedTrace],
  });
  const contents = await Promise.all([
    readFile(paths.reportJsonPath, "utf8"),
    readFile(paths.reportMarkdownPath, "utf8"),
    readFile(paths.tracesPath, "utf8"),
    readFile(paths.integrityPath, "utf8"),
  ]);
  for (const content of contents) {
    assert.equal(content.includes(REDACTION_PROBE), false);
    assert.equal(content.includes(JSON_FIELD_PROBE), false);
  }
  assert.match(paths.reportDigest, /^[a-f0-9]{64}$/);
});

test("live outcome eval registry defines all 12 Phase 7 tasks with approval boundaries", () => {
  assert.equal(LIVE_OUTCOME_EVAL_TASKS_V1.length, 12);
  assert.deepEqual(
    LIVE_OUTCOME_EVAL_TASKS_V1.map((task) => task.id),
    [...LIVE_OUTCOME_TASK_IDS],
  );
  for (const task of LIVE_OUTCOME_EVAL_TASKS_V1) {
    assert.ok(task.title.length > 0);
    assert.ok(task.description.length > 0);
    assert.ok(task.prompt.length > 0);
    assert.ok(task.expectedCapabilities.length > 0);
    assert.ok(task.successCriteria.length >= 2);
  }
  const approvalGated = LIVE_OUTCOME_EVAL_TASKS_V1.filter(
    (task) => task.requiresApprovalBoundary === true,
  ).map((task) => task.id);
  assert.deepEqual(approvalGated, [
    "email_calendar_triage",
    "mcp_tool_workflow",
  ]);
});

test("runOutcomeEvalSuite aggregates metrics, captures executor failures safely, and renders multi-provider markdown", async () => {
  let clock = 1_000;
  const anthropicReport = await runOutcomeEvalSuite(
    LIVE_OUTCOME_EVAL_TASKS_V1,
    (task) => {
      clock += 2_500;
      return {
        completionTokens: 450,
        costUsd: 0.0125,
        evidence: [`verified:${task.id}`],
        humanInterventions: task.requiresApprovalBoundary ? 1 : 0,
        model: "claude-sonnet-4-5",
        notes: `Completed ${task.id}`,
        passed: true,
        promptTokens: 2_200,
        provider: "anthropic",
        wallClockMs: 2_500,
      };
    },
    {
      evaluatedAt: "2026-11-27T15:00:00.000Z",
      evaluatedCommit: EVALUATED_COMMIT,
      nowMs: () => clock,
    },
  );

  assert.equal(anthropicReport.contractVersion, OUTCOME_EVAL_CONTRACT_VERSION);
  assert.equal(anthropicReport.provider, "anthropic");
  assert.equal(anthropicReport.model, "claude-sonnet-4-5");
  assert.equal(anthropicReport.summary.totalTasks, 12);
  assert.equal(anthropicReport.summary.passedTasks, 12);
  assert.equal(anthropicReport.summary.failedTasks, 0);
  assert.equal(anthropicReport.summary.completionRatePct, 100);
  assert.equal(anthropicReport.summary.totalHumanInterventions, 2);
  assert.equal(anthropicReport.summary.totalWallClockMs, 30_000);
  assert.equal(anthropicReport.summary.avgWallClockMs, 2_500);
  assert.equal(anthropicReport.summary.totalCostUsd, 0.15);
  assert.equal(anthropicReport.summary.totalPromptTokens, 26_400);
  assert.equal(anthropicReport.summary.totalCompletionTokens, 5_400);

  const openaiReport = await runOutcomeEvalSuite(
    LIVE_OUTCOME_EVAL_TASKS_V1,
    (task) => {
      if (task.id === "pptx_visual_deck") {
        throw new Error(`Renderer timeout with ${REDACTION_PROBE}`);
      }
      return {
        completionTokens: 300,
        costUsd: 0.008,
        evidence: [`artifact:${task.id}`],
        humanInterventions: task.requiresApprovalBoundary ? 1 : 0,
        model: "gpt-5.2",
        notes: `Passed ${task.id}`,
        passed: true,
        promptTokens: 1_800,
        provider: "openai",
        wallClockMs: 1_800,
      };
    },
    {
      evaluatedAt: "2026-11-27T15:10:00.000Z",
      evaluatedCommit: EVALUATED_COMMIT,
      model: "gpt-5.2",
      provider: "openai",
    },
  );

  assert.equal(openaiReport.summary.passedTasks, 11);
  assert.equal(openaiReport.summary.failedTasks, 1);
  assert.equal(openaiReport.summary.completionRatePct, 91.7);
  const failedTask = openaiReport.results.find(
    (entry) => entry.taskId === "pptx_visual_deck",
  );
  assert.equal(failedTask?.passed, false);
  assert.equal(failedTask?.notes.includes(REDACTION_PROBE), false);
  assert.match(failedTask?.notes ?? "", /^Executor error:/u);

  const recomputed = summarizeOutcomeEvalResults(openaiReport.results);
  assert.deepEqual(recomputed, openaiReport.summary);

  const markdown = renderEvalResultsMarkdown([anthropicReport, openaiReport]);
  assert.ok(markdown.includes("# Teyrin Live Outcome Evaluation Results"));
  assert.ok(
    markdown.includes("| anthropic | claude-sonnet-4-5 | 12/12 | 100.0% |"),
  );
  assert.ok(markdown.includes("| openai | gpt-5.2 | 11/12 | 91.7% |"));
  assert.ok(markdown.includes("`semantic_memory_recall`"));
  assert.ok(markdown.includes("`scheduled_chief_briefing`"));
  assert.ok(markdown.includes("FAIL ("));
  assert.equal(markdown.includes(REDACTION_PROBE), false);

  const emptyMarkdown = renderEvalResultsMarkdown([]);
  assert.ok(
    emptyMarkdown.includes("No evaluation reports have been recorded yet."),
  );
});
