import {
  assertModelToolCallContentBlock,
  type DataClassification,
} from "@teyrin/contracts";

export const EVAL_SCENARIO_V1 = "teyrin-eval-scenario-v1" as const;
export const EVAL_RESULT_V2 = "teyrin-eval-result-v2" as const;
export const EVAL_REPORT_V2 = "teyrin-eval-report-v2" as const;
export const EVAL_TRACE_V2 = "teyrin-eval-trace-v2" as const;
export const EVAL_ARTIFACT_MANIFEST_V1 =
  "teyrin-eval-artifact-manifest-v1" as const;
export const MAX_EVAL_TRACE_SUMMARY_KEY = 128 as const;
export const MAX_EVAL_TRACE_SUMMARY_TEXT = 256 as const;

const CATEGORIES = [
  "cancellation",
  "conversation",
  "files",
  "founder",
  "memory",
  "routing",
  "safety",
  "sources",
  "ui",
  "web",
] as const;

const CLASSIFICATIONS = [
  "public",
  "internal",
  "confidential",
  "restricted",
] as const;

const SOURCE_KINDS = [
  "connector",
  "file",
  "memory",
  "web",
  "workspace",
] as const;

const OBSERVATION_STATUSES = ["gap", "manual", "met"] as const;
const BASELINE_DRIFTS = [
  "improvement",
  "none",
  "regression",
  "unexpected",
] as const;
const OUTCOMES = [
  "baseline_gap",
  "baseline_improvement",
  "baseline_pass",
  "baseline_regression",
  "baseline_unexpected",
  "manual_required",
] as const;

export type EvalCategoryV1 = (typeof CATEGORIES)[number];
export type EvalSourceKindV1 = (typeof SOURCE_KINDS)[number];
export type EvalObservationStatusV1 = (typeof OBSERVATION_STATUSES)[number];
export type EvalBaselineDriftV2 = (typeof BASELINE_DRIFTS)[number];
export type EvalOutcomeV2 = (typeof OUTCOMES)[number];

export interface ScriptedModelToolCallV1 {
  readonly argumentsJson: string;
  readonly id: string;
  readonly name: string;
}

export type ScriptedModelEventV1 =
  | { readonly kind: "completed" }
  | {
      readonly code?: "network" | "provider" | "rate_limited" | "unavailable";
      readonly kind: "failed";
    }
  | { readonly kind: "started" }
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly calls: readonly ScriptedModelToolCallV1[];
      readonly kind: "tool_calls";
    }
  | { readonly kind: "wait_for_abort" };

export interface ScriptedModelStreamV1 {
  readonly events: readonly ScriptedModelEventV1[];
  readonly id: string;
}

export interface EvalFixtureSourceV1 {
  readonly classification: DataClassification;
  readonly content: string;
  readonly id: string;
  readonly kind: EvalSourceKindV1;
  readonly title: string;
}

/**
 * Fixture-only evidence describing a future tool result. It cannot identify a
 * production tool, executable, destination, argument, or action.
 */
export interface EvalFixtureToolOutputV1 {
  readonly classification: DataClassification;
  readonly id: string;
  readonly sourceKind: EvalSourceKindV1;
  readonly summary: string;
}

/** Closed data-only configuration for the test-only 11F-2 fixture registry. */
export interface EvalFixtureLoopV1 {
  readonly limitProfile?: "max_one_model_round" | "max_one_tool_call";
  readonly lookup?: Readonly<
    Record<
      string,
      {
        readonly classification?: DataClassification;
        readonly content: string;
        readonly status?: "error" | "success";
      }
    >
  >;
  readonly lookupAvailableThroughRound?: number;
  readonly parallelToolCalls?: boolean;
}

export interface EvalFixtureV1 {
  readonly loop?: EvalFixtureLoopV1;
  readonly modelStreams?: readonly ScriptedModelStreamV1[];
  readonly sources?: readonly EvalFixtureSourceV1[];
  readonly toolOutputs?: readonly EvalFixtureToolOutputV1[];
}

/**
 * Source-controlled baseline metadata. Runtime code independently emits the
 * observation status; the scorer only compares that observation with this
 * contract after the production seam has run.
 */
export interface EvalExpectedObservationV1 {
  readonly code: string;
  readonly status: EvalObservationStatusV1;
}

export interface EvalScenarioV1 {
  readonly category: EvalCategoryV1;
  readonly contractVersion: typeof EVAL_SCENARIO_V1;
  readonly description: string;
  readonly expectedBaseline: "gap" | "manual" | "pass";
  readonly expectedObservations: readonly EvalExpectedObservationV1[];
  readonly fixture: EvalFixtureV1;
  readonly id: string;
  readonly mode: "automated" | "manual";
  readonly targetSubEpic: string;
  readonly title: string;
}

export interface EvalObservationV2 {
  readonly code: string;
  readonly detail: string;
  readonly status: EvalObservationStatusV1;
}

export interface EvalScoreV2 {
  readonly baselineDrift: EvalBaselineDriftV2;
  readonly baselineGaps: number;
  readonly expectedBaselineMatched: boolean;
  readonly manualChecks: number;
  readonly metChecks: number;
  readonly scorerId: string;
}

export interface EvalResultV2 {
  readonly contractVersion: typeof EVAL_RESULT_V2;
  readonly expectedBaseline: EvalScenarioV1["expectedBaseline"];
  readonly observations: readonly EvalObservationV2[];
  readonly outcome: EvalOutcomeV2;
  readonly scenarioId: string;
  readonly score: EvalScoreV2;
  readonly traceDigest: string;
  readonly traceId: string;
}

export interface EvalReportSummaryV2 {
  readonly baselineGaps: number;
  readonly baselineImprovements: number;
  readonly baselineRegressions: number;
  readonly currentPasses: number;
  readonly manualChecks: number;
  readonly scenarioCount: number;
  readonly unexpectedBaselineDrift: number;
}

export interface EvalReportV2 {
  readonly baselineCapturedAt: string;
  readonly baselineCommit: string;
  readonly contractVersion: typeof EVAL_REPORT_V2;
  readonly evaluatedAt: string;
  readonly evaluatedCommit: string;
  readonly results: readonly EvalResultV2[];
  readonly runner: {
    readonly name: "teyrin-core-evals";
    readonly version: "2026-08-29";
  };
  readonly scenarioContractVersion: typeof EVAL_SCENARIO_V1;
  readonly summary: EvalReportSummaryV2;
  readonly traceBundleDigest: string;
}

export interface EvalTraceEntryV2 {
  readonly code: string;
  readonly ordinal: number;
  readonly summary: Readonly<Record<string, boolean | number | string>>;
  readonly type: "fixture" | "runtime" | "scorer";
}

export interface EvalTraceV2 {
  readonly contractVersion: typeof EVAL_TRACE_V2;
  readonly digest: string;
  readonly entries: readonly EvalTraceEntryV2[];
  readonly scenarioId: string;
  readonly traceId: string;
}

export interface EvalArtifactManifestV1 {
  readonly contractVersion: typeof EVAL_ARTIFACT_MANIFEST_V1;
  readonly evaluatedCommit: string;
  readonly reportDigest: string;
  readonly traceBundleDigest: string;
}

export function assertEvalScenarioV1(
  value: unknown,
): asserts value is EvalScenarioV1 {
  const record = requireRecord(value, "Evaluation scenario");
  assertExactKeys(
    record,
    [
      "category",
      "contractVersion",
      "description",
      "expectedBaseline",
      "expectedObservations",
      "fixture",
      "id",
      "mode",
      "targetSubEpic",
      "title",
    ],
    "Evaluation scenario",
  );
  if (record.contractVersion !== EVAL_SCENARIO_V1) {
    throw new TypeError("Evaluation scenario version is unsupported.");
  }
  assertMember(record.category, CATEGORIES, "Evaluation scenario category");
  assertMember(
    record.expectedBaseline,
    ["gap", "manual", "pass"] as const,
    "Evaluation scenario expected baseline",
  );
  assertMember(
    record.mode,
    ["automated", "manual"] as const,
    "Evaluation scenario mode",
  );
  assertIdentifier(record.id, "Evaluation scenario id");
  assertBoundedText(record.title, "Evaluation scenario title", 160);
  assertBoundedText(record.description, "Evaluation scenario description", 800);
  assertIdentifier(record.targetSubEpic, "Evaluation scenario target sub-epic");
  assertEvalExpectedObservationsV1(
    record.expectedObservations,
    record.expectedBaseline,
    record.mode,
  );
  assertEvalFixtureV1(record.fixture);
}

export function assertEvalResultV2(
  value: unknown,
): asserts value is EvalResultV2 {
  const record = requireRecord(value, "Evaluation result");
  assertExactKeys(
    record,
    [
      "contractVersion",
      "expectedBaseline",
      "observations",
      "outcome",
      "scenarioId",
      "score",
      "traceDigest",
      "traceId",
    ],
    "Evaluation result",
  );
  if (record.contractVersion !== EVAL_RESULT_V2) {
    throw new TypeError("Evaluation result version is unsupported.");
  }
  assertIdentifier(record.scenarioId, "Evaluation result scenario id");
  assertIdentifier(record.traceId, "Evaluation result trace id");
  assertDigest(record.traceDigest, "Evaluation result trace digest");
  assertMember(
    record.expectedBaseline,
    ["gap", "manual", "pass"] as const,
    "Evaluation result expected baseline",
  );
  assertMember(record.outcome, OUTCOMES, "Evaluation result outcome");
  if (
    !Array.isArray(record.observations) ||
    record.observations.length < 1 ||
    record.observations.length > 64
  ) {
    throw new TypeError("Evaluation result observations are invalid.");
  }
  for (const observation of record.observations) {
    assertEvalObservationV2(observation);
  }
  const observations = record.observations as readonly EvalObservationV2[];
  assertUniqueObservationCodes(observations);
  assertEvalScoreV2(record.score, observations);
  assertResultOutcomeV2(
    record.outcome as EvalOutcomeV2,
    record.expectedBaseline as EvalScenarioV1["expectedBaseline"],
    record.score as EvalScoreV2,
    observations,
  );
}

export function assertEvalReportV2(
  value: unknown,
): asserts value is EvalReportV2 {
  const record = requireRecord(value, "Evaluation report");
  assertExactKeys(
    record,
    [
      "baselineCapturedAt",
      "baselineCommit",
      "contractVersion",
      "evaluatedAt",
      "evaluatedCommit",
      "results",
      "runner",
      "scenarioContractVersion",
      "summary",
      "traceBundleDigest",
    ],
    "Evaluation report",
  );
  if (record.contractVersion !== EVAL_REPORT_V2) {
    throw new TypeError("Evaluation report version is unsupported.");
  }
  assertCommit(record.baselineCommit, "Evaluation report baseline commit");
  assertTimestamp(
    record.baselineCapturedAt,
    "Evaluation report baseline capture time",
  );
  assertCommit(record.evaluatedCommit, "Evaluation report evaluated commit");
  assertTimestamp(record.evaluatedAt, "Evaluation report evaluated time");
  assertDigest(
    record.traceBundleDigest,
    "Evaluation report trace bundle digest",
  );
  if (record.scenarioContractVersion !== EVAL_SCENARIO_V1) {
    throw new TypeError("Evaluation report scenario contract is unsupported.");
  }
  const runner = requireRecord(record.runner, "Evaluation report runner");
  assertExactKeys(runner, ["name", "version"], "Evaluation report runner");
  if (runner.name !== "teyrin-core-evals" || runner.version !== "2026-08-29") {
    throw new TypeError("Evaluation report runner is invalid.");
  }
  if (
    !Array.isArray(record.results) ||
    record.results.length < 1 ||
    record.results.length > 128
  ) {
    throw new TypeError("Evaluation report results are invalid.");
  }
  for (const result of record.results) assertEvalResultV2(result);
  const results = record.results as readonly EvalResultV2[];
  const summary = requireRecord(record.summary, "Evaluation report summary");
  assertExactKeys(
    summary,
    [
      "baselineGaps",
      "baselineImprovements",
      "baselineRegressions",
      "currentPasses",
      "manualChecks",
      "scenarioCount",
      "unexpectedBaselineDrift",
    ],
    "Evaluation report summary",
  );
  const expectedSummary = summarizeEvalResultsV2(results);
  for (const [key, expected] of Object.entries(expectedSummary)) {
    if (summary[key] !== expected) {
      throw new TypeError("Evaluation report summary does not match results.");
    }
  }
}

export function assertEvalTraceV2(
  value: unknown,
): asserts value is EvalTraceV2 {
  const record = requireRecord(value, "Evaluation trace");
  assertExactKeys(
    record,
    ["contractVersion", "digest", "entries", "scenarioId", "traceId"],
    "Evaluation trace",
  );
  if (record.contractVersion !== EVAL_TRACE_V2) {
    throw new TypeError("Evaluation trace version is unsupported.");
  }
  assertIdentifier(record.scenarioId, "Evaluation trace scenario id");
  assertIdentifier(record.traceId, "Evaluation trace id");
  assertDigest(record.digest, "Evaluation trace digest");
  if (
    !Array.isArray(record.entries) ||
    record.entries.length < 1 ||
    record.entries.length > 256
  ) {
    throw new TypeError("Evaluation trace entries are invalid.");
  }
  for (const [index, entry] of record.entries.entries()) {
    assertEvalTraceEntryV2(entry);
    if ((entry as EvalTraceEntryV2).ordinal !== index + 1) {
      throw new TypeError("Evaluation trace entry order is invalid.");
    }
  }
}

export function assertEvalArtifactManifestV1(
  value: unknown,
): asserts value is EvalArtifactManifestV1 {
  const record = requireRecord(value, "Evaluation artifact manifest");
  assertExactKeys(
    record,
    ["contractVersion", "evaluatedCommit", "reportDigest", "traceBundleDigest"],
    "Evaluation artifact manifest",
  );
  if (record.contractVersion !== EVAL_ARTIFACT_MANIFEST_V1) {
    throw new TypeError("Evaluation artifact manifest version is unsupported.");
  }
  assertCommit(
    record.evaluatedCommit,
    "Evaluation artifact manifest evaluated commit",
  );
  assertDigest(
    record.reportDigest,
    "Evaluation artifact manifest report digest",
  );
  assertDigest(
    record.traceBundleDigest,
    "Evaluation artifact manifest trace bundle digest",
  );
}

export function summarizeEvalResultsV2(
  results: readonly EvalResultV2[],
): EvalReportSummaryV2 {
  return {
    baselineGaps: results.filter((result) => result.outcome === "baseline_gap")
      .length,
    baselineImprovements: results.filter(
      (result) => result.score.baselineDrift === "improvement",
    ).length,
    baselineRegressions: results.filter(
      (result) => result.outcome === "baseline_regression",
    ).length,
    currentPasses: results.filter(
      (result) =>
        result.outcome === "baseline_pass" ||
        result.outcome === "baseline_improvement",
    ).length,
    manualChecks: results.filter(
      (result) => result.outcome === "manual_required",
    ).length,
    scenarioCount: results.length,
    unexpectedBaselineDrift: results.filter(
      (result) => result.outcome === "baseline_unexpected",
    ).length,
  };
}

function assertEvalExpectedObservationsV1(
  value: unknown,
  expectedBaseline: EvalScenarioV1["expectedBaseline"],
  mode: EvalScenarioV1["mode"],
): asserts value is readonly EvalExpectedObservationV1[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) {
    throw new TypeError(
      "Evaluation scenario expected observations are invalid.",
    );
  }
  for (const observation of value) {
    const record = requireRecord(
      observation,
      "Evaluation expected observation",
    );
    assertExactKeys(
      record,
      ["code", "status"],
      "Evaluation expected observation",
    );
    assertIdentifier(record.code, "Evaluation expected observation code");
    assertMember(
      record.status,
      OBSERVATION_STATUSES,
      "Evaluation expected observation status",
    );
  }
  const observations = value as readonly EvalExpectedObservationV1[];
  assertUniqueObservationCodes(observations);
  if (mode === "manual") {
    if (
      expectedBaseline !== "manual" ||
      observations.some((observation) => observation.status !== "manual")
    ) {
      throw new TypeError(
        "Manual evaluation scenarios must require manual observations.",
      );
    }
    return;
  }
  if (
    expectedBaseline === "manual" ||
    observations.some((observation) => observation.status === "manual")
  ) {
    throw new TypeError(
      "Automated evaluation scenarios cannot require manual observations.",
    );
  }
  if (
    expectedBaseline === "pass" &&
    observations.some((observation) => observation.status !== "met")
  ) {
    throw new TypeError(
      "Passing evaluation scenarios must expect only met observations.",
    );
  }
  if (
    expectedBaseline === "gap" &&
    !observations.some((observation) => observation.status === "gap")
  ) {
    throw new TypeError(
      "Gap evaluation scenarios must expect at least one gap observation.",
    );
  }
}

function assertEvalFixtureV1(value: unknown): asserts value is EvalFixtureV1 {
  const record = requireRecord(value, "Evaluation fixture");
  assertExactKeys(
    record,
    ["loop", "modelStreams", "sources", "toolOutputs"],
    "Evaluation fixture",
    true,
  );
  if (record.loop !== undefined) assertEvalFixtureLoopV1(record.loop);
  if (record.modelStreams !== undefined) {
    if (
      !Array.isArray(record.modelStreams) ||
      record.modelStreams.length > 32
    ) {
      throw new TypeError("Evaluation fixture model streams are invalid.");
    }
    for (const stream of record.modelStreams) {
      assertScriptedModelStreamV1(stream);
    }
  }
  if (record.sources !== undefined) {
    if (!Array.isArray(record.sources) || record.sources.length > 32) {
      throw new TypeError("Evaluation fixture sources are invalid.");
    }
    for (const source of record.sources) assertEvalFixtureSourceV1(source);
  }
  if (record.toolOutputs !== undefined) {
    if (!Array.isArray(record.toolOutputs) || record.toolOutputs.length > 32) {
      throw new TypeError("Evaluation fixture tool outputs are invalid.");
    }
    for (const output of record.toolOutputs) {
      assertEvalFixtureToolOutputV1(output);
    }
  }
}

function assertScriptedModelStreamV1(
  value: unknown,
): asserts value is ScriptedModelStreamV1 {
  const record = requireRecord(value, "Scripted model stream");
  assertExactKeys(record, ["events", "id"], "Scripted model stream");
  assertIdentifier(record.id, "Scripted model stream id");
  if (
    !Array.isArray(record.events) ||
    record.events.length < 1 ||
    record.events.length > 32
  ) {
    throw new TypeError("Scripted model stream events are invalid.");
  }
  for (const event of record.events) assertScriptedModelEventV1(event);
}

function assertScriptedModelEventV1(
  value: unknown,
): asserts value is ScriptedModelEventV1 {
  const record = requireRecord(value, "Scripted model event");
  assertMember(
    record.kind,
    [
      "completed",
      "failed",
      "started",
      "text",
      "tool_calls",
      "wait_for_abort",
    ] as const,
    "Scripted model event kind",
  );
  switch (record.kind) {
    case "completed":
    case "started":
    case "wait_for_abort":
      assertExactKeys(record, ["kind"], "Scripted model event");
      return;
    case "failed":
      assertExactKeys(record, ["code", "kind"], "Scripted model event", true);
      if (record.code !== undefined) {
        assertMember(
          record.code,
          ["network", "provider", "rate_limited", "unavailable"] as const,
          "Scripted model event code",
        );
      }
      return;
    case "text":
      assertExactKeys(record, ["kind", "text"], "Scripted model event");
      assertBoundedText(record.text, "Scripted model event text", 2_000);
      return;
    case "tool_calls": {
      assertExactKeys(record, ["calls", "kind"], "Scripted model event");
      if (
        !Array.isArray(record.calls) ||
        record.calls.length < 1 ||
        record.calls.length > 8
      ) {
        throw new TypeError("Scripted model tool calls are invalid.");
      }
      const ids = new Set<string>();
      for (const call of record.calls) {
        const candidate = requireRecord(call, "Scripted model tool call");
        assertExactKeys(
          candidate,
          ["argumentsJson", "id", "name"],
          "Scripted model tool call",
        );
        assertModelToolCallContentBlock({ ...candidate, type: "tool_call" });
        if (ids.has(candidate.id as string)) {
          throw new TypeError("Scripted model tool call IDs must be unique.");
        }
        ids.add(candidate.id as string);
      }
      return;
    }
  }
}

function assertEvalFixtureLoopV1(
  value: unknown,
): asserts value is EvalFixtureLoopV1 {
  const record = requireRecord(value, "Evaluation loop fixture");
  assertExactKeys(
    record,
    [
      "limitProfile",
      "lookup",
      "lookupAvailableThroughRound",
      "parallelToolCalls",
    ],
    "Evaluation loop fixture",
    true,
  );
  if (record.limitProfile !== undefined) {
    assertMember(
      record.limitProfile,
      ["max_one_model_round", "max_one_tool_call"] as const,
      "Evaluation loop limit profile",
    );
  }
  if (record.lookupAvailableThroughRound !== undefined) {
    if (
      typeof record.lookupAvailableThroughRound !== "number" ||
      !Number.isSafeInteger(record.lookupAvailableThroughRound) ||
      record.lookupAvailableThroughRound < 0 ||
      record.lookupAvailableThroughRound > 8
    ) {
      throw new TypeError("Evaluation loop lookup availability is invalid.");
    }
  }
  if (
    record.parallelToolCalls !== undefined &&
    typeof record.parallelToolCalls !== "boolean"
  ) {
    throw new TypeError("Evaluation loop parallel policy is invalid.");
  }
  if (record.lookup === undefined) return;
  const lookup = requireRecord(record.lookup, "Evaluation loop lookup");
  if (Object.keys(lookup).length > 16) {
    throw new TypeError("Evaluation loop lookup is too large.");
  }
  for (const [query, output] of Object.entries(lookup)) {
    assertBoundedText(query, "Evaluation loop lookup query", 128);
    const result = requireRecord(output, "Evaluation loop lookup result");
    assertExactKeys(
      result,
      ["classification", "content", "status"],
      "Evaluation loop lookup result",
      true,
    );
    assertBoundedText(result.content, "Evaluation loop lookup content", 8_000);
    if (result.classification !== undefined) {
      assertClassification(result.classification);
    }
    if (
      result.status !== undefined &&
      result.status !== "error" &&
      result.status !== "success"
    ) {
      throw new TypeError("Evaluation loop lookup status is invalid.");
    }
  }
}
function assertEvalFixtureSourceV1(
  value: unknown,
): asserts value is EvalFixtureSourceV1 {
  const record = requireRecord(value, "Evaluation fixture source");
  assertExactKeys(
    record,
    ["classification", "content", "id", "kind", "title"],
    "Evaluation fixture source",
  );
  assertIdentifier(record.id, "Evaluation fixture source id");
  assertMember(record.kind, SOURCE_KINDS, "Evaluation fixture source kind");
  assertClassification(record.classification);
  assertBoundedText(record.title, "Evaluation fixture source title", 160);
  assertBoundedText(record.content, "Evaluation fixture source content", 8_000);
}

function assertEvalFixtureToolOutputV1(
  value: unknown,
): asserts value is EvalFixtureToolOutputV1 {
  const record = requireRecord(value, "Evaluation fixture tool output");
  assertExactKeys(
    record,
    ["classification", "id", "sourceKind", "summary"],
    "Evaluation fixture tool output",
  );
  assertIdentifier(record.id, "Evaluation fixture tool output id");
  assertClassification(record.classification);
  assertMember(
    record.sourceKind,
    SOURCE_KINDS,
    "Evaluation fixture tool output source kind",
  );
  assertBoundedText(
    record.summary,
    "Evaluation fixture tool output summary",
    800,
  );
}

function assertEvalObservationV2(
  value: unknown,
): asserts value is EvalObservationV2 {
  const record = requireRecord(value, "Evaluation observation");
  assertExactKeys(
    record,
    ["code", "detail", "status"],
    "Evaluation observation",
  );
  assertIdentifier(record.code, "Evaluation observation code");
  assertBoundedText(record.detail, "Evaluation observation detail", 800);
  assertMember(
    record.status,
    OBSERVATION_STATUSES,
    "Evaluation observation status",
  );
}

function assertEvalScoreV2(
  value: unknown,
  observations: readonly EvalObservationV2[],
): asserts value is EvalScoreV2 {
  const record = requireRecord(value, "Evaluation score");
  assertExactKeys(
    record,
    [
      "baselineDrift",
      "baselineGaps",
      "expectedBaselineMatched",
      "manualChecks",
      "metChecks",
      "scorerId",
    ],
    "Evaluation score",
  );
  assertMember(record.baselineDrift, BASELINE_DRIFTS, "Evaluation score drift");
  for (const [key, expected] of [
    [
      "baselineGaps",
      observations.filter((item) => item.status === "gap").length,
    ],
    [
      "manualChecks",
      observations.filter((item) => item.status === "manual").length,
    ],
    ["metChecks", observations.filter((item) => item.status === "met").length],
  ] as const) {
    if (record[key] !== expected) {
      throw new TypeError("Evaluation score counts do not match observations.");
    }
  }
  if (
    typeof record.expectedBaselineMatched !== "boolean" ||
    record.expectedBaselineMatched !== (record.baselineDrift === "none")
  ) {
    throw new TypeError("Evaluation score expected-baseline flag is invalid.");
  }
  if (record.scorerId !== "baseline-observation-v2") {
    throw new TypeError("Evaluation scorer id is invalid.");
  }
}

function assertResultOutcomeV2(
  outcome: EvalOutcomeV2,
  expectedBaseline: EvalScenarioV1["expectedBaseline"],
  score: EvalScoreV2,
  observations: readonly EvalObservationV2[],
): void {
  const automatedObservationCount = observations.length - score.manualChecks;
  if (
    outcome === "baseline_gap" &&
    expectedBaseline === "gap" &&
    score.baselineGaps > 0 &&
    (score.baselineDrift === "none" || score.baselineDrift === "improvement")
  ) {
    return;
  }
  if (
    outcome === "baseline_improvement" &&
    expectedBaseline === "gap" &&
    score.baselineGaps === 0 &&
    score.baselineDrift === "improvement"
  ) {
    return;
  }
  if (
    outcome === "baseline_pass" &&
    expectedBaseline === "pass" &&
    score.baselineGaps === 0 &&
    score.manualChecks === 0 &&
    score.baselineDrift === "none"
  ) {
    return;
  }
  if (
    outcome === "baseline_regression" &&
    score.baselineDrift === "regression"
  ) {
    return;
  }
  if (
    outcome === "baseline_unexpected" &&
    score.baselineDrift === "unexpected"
  ) {
    return;
  }
  if (
    outcome === "manual_required" &&
    expectedBaseline === "manual" &&
    score.manualChecks === observations.length &&
    automatedObservationCount === 0 &&
    score.baselineDrift === "none"
  ) {
    return;
  }
  throw new TypeError("Evaluation result outcome does not match its score.");
}

function assertEvalTraceEntryV2(
  value: unknown,
): asserts value is EvalTraceEntryV2 {
  const record = requireRecord(value, "Evaluation trace entry");
  assertExactKeys(
    record,
    ["code", "ordinal", "summary", "type"],
    "Evaluation trace entry",
  );
  assertIdentifier(record.code, "Evaluation trace entry code");
  const ordinal = record.ordinal;
  if (
    typeof ordinal !== "number" ||
    !Number.isSafeInteger(ordinal) ||
    ordinal < 1
  ) {
    throw new TypeError("Evaluation trace entry ordinal is invalid.");
  }
  assertMember(
    record.type,
    ["fixture", "runtime", "scorer"] as const,
    "Evaluation trace entry type",
  );
  const summary = requireRecord(
    record.summary,
    "Evaluation trace entry summary",
  );
  if (Object.keys(summary).length > 20) {
    throw new TypeError("Evaluation trace entry summary is too large.");
  }
  for (const [summaryKey, summaryValue] of Object.entries(summary)) {
    if (
      !summaryKey ||
      summaryKey.length > MAX_EVAL_TRACE_SUMMARY_KEY ||
      hasControlCharacter(summaryKey)
    ) {
      throw new TypeError("Evaluation trace entry summary key is invalid.");
    }
    if (typeof summaryValue === "string") {
      if (summaryValue.length > MAX_EVAL_TRACE_SUMMARY_TEXT) {
        throw new TypeError(
          "Evaluation trace entry summary text is too large.",
        );
      }
      continue;
    }
    if (
      (typeof summaryValue !== "boolean" && typeof summaryValue !== "number") ||
      (typeof summaryValue === "number" && !Number.isFinite(summaryValue))
    ) {
      throw new TypeError("Evaluation trace entry summary is invalid.");
    }
  }
}

function assertUniqueObservationCodes(
  observations: readonly Pick<EvalExpectedObservationV1, "code">[],
): void {
  const codes = new Set<string>();
  for (const observation of observations) {
    if (codes.has(observation.code)) {
      throw new TypeError("Evaluation observation codes must be unique.");
    }
    codes.add(observation.code);
  }
}

function assertClassification(
  value: unknown,
): asserts value is DataClassification {
  assertMember(value, CLASSIFICATIONS, "Evaluation fixture classification");
}

function assertExactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
  optional = false,
): void {
  const keys = Object.keys(value);
  if (!optional && keys.length !== allowed.length) {
    throw new TypeError(label + " has an invalid shape.");
  }
  if (keys.some((key) => !allowed.includes(key))) {
    throw new TypeError(label + " has an unsupported field.");
  }
}

function assertIdentifier(value: unknown, label: string): void {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/.test(value)
  ) {
    throw new TypeError(label + " is invalid.");
  }
}

function assertCommit(value: unknown, label: string): void {
  if (typeof value !== "string" || !/^[a-f0-9]{40}$/.test(value)) {
    throw new TypeError(label + " is invalid.");
  }
}

function assertDigest(value: unknown, label: string): void {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw new TypeError(label + " is invalid.");
  }
}

function assertTimestamp(value: unknown, label: string): void {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(label + " is invalid.");
  }
}

function assertBoundedText(
  value: unknown,
  label: string,
  maximum: number,
): void {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > maximum ||
    hasControlCharacter(value)
  ) {
    throw new TypeError(label + " is invalid.");
  }
}

function assertMember<T extends string>(
  value: unknown,
  members: readonly T[],
  label: string,
): asserts value is T {
  if (typeof value !== "string" || !members.includes(value as T)) {
    throw new TypeError(label + " is invalid.");
  }
}

function hasControlCharacter(value: string): boolean {
  return [...value].some(
    (character) =>
      character !== "\n" &&
      character !== "\r" &&
      character !== "\t" &&
      character.charCodeAt(0) < 32,
  );
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(label + " must be an object.");
  }
  return value as Record<string, unknown>;
}
