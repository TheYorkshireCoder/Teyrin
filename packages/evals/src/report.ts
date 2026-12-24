import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  EVAL_ARTIFACT_MANIFEST_V1,
  EVAL_REPORT_V2,
  assertEvalArtifactManifestV1,
  assertEvalReportV2,
  assertEvalTraceV2,
  summarizeEvalResultsV2,
  type EvalArtifactManifestV1,
  type EvalReportV2,
  type EvalResultV2,
  type EvalTraceV2,
} from "./schema.js";
import { assertNoSecretText, assertNoSecrets } from "./redaction.js";
import { stableJson } from "./stable-json.js";
import {
  canonicalizeEvalTraces,
  digestEvalTraceBundle,
  digestStableValue,
} from "./trace.js";

export const CORE_EVAL_BASELINE_COMMIT =
  "2b1986fbf99b59e30532d6c553537ca7e4fd697c" as const;
export const CORE_EVAL_BASELINE_CAPTURED_AT =
  "2026-08-29T00:00:00.000Z" as const;

export interface CreateCoreReportInput {
  readonly provenance: {
    readonly evaluatedAt: string;
    readonly evaluatedCommit: string;
  };
  readonly results: readonly EvalResultV2[];
  readonly traces: readonly EvalTraceV2[];
}

export function createCoreReport(input: CreateCoreReportInput): EvalReportV2 {
  assertNoSecrets(input.results);
  input.traces.forEach((trace) => assertNoSecrets(trace));
  const report: EvalReportV2 = {
    baselineCapturedAt: CORE_EVAL_BASELINE_CAPTURED_AT,
    baselineCommit: CORE_EVAL_BASELINE_COMMIT,
    contractVersion: EVAL_REPORT_V2,
    evaluatedAt: input.provenance.evaluatedAt,
    evaluatedCommit: input.provenance.evaluatedCommit,
    results: input.results,
    runner: {
      name: "teyrin-core-evals",
      version: "2026-08-29",
    },
    scenarioContractVersion: "teyrin-eval-scenario-v1",
    summary: summarizeEvalResultsV2(input.results),
    traceBundleDigest: digestEvalTraceBundle(input.traces),
  };
  assertEvalArtifactBundleV1(report, input.traces);
  assertNoSecrets(report);
  return report;
}

export function renderCoreReportMarkdown(report: EvalReportV2): string {
  assertEvalReportV2(report);
  assertNoSecrets(report);
  const lines = [
    "# Teyrin core evaluation baseline",
    "",
    "- Frozen production baseline: " + report.baselineCommit,
    "- Baseline captured at: " + report.baselineCapturedAt,
    "- Evaluated production revision: " + report.evaluatedCommit,
    "- Evaluated at: " + report.evaluatedAt,
    "- Scenario contract: " + report.scenarioContractVersion,
    "- Trace-bundle SHA-256: " + report.traceBundleDigest,
    "",
    "## Summary",
    "",
    "- Scenarios: " + report.summary.scenarioCount,
    "- Known current gaps: " + report.summary.baselineGaps,
    "- Current/increased capabilities: " + report.summary.currentPasses,
    "- Improvements observed: " + report.summary.baselineImprovements,
    "- Baseline regressions: " + report.summary.baselineRegressions,
    "- Unexpected baseline drift: " + report.summary.unexpectedBaselineDrift,
    "- Manual founder checks: " + report.summary.manualChecks,
    "",
    "Known gaps remain visible and do not fail the harness. A known-good observation regressing, or an unexpected/malformed baseline observation, is release-blocking.",
    "",
    "## Results",
    "",
    "| Scenario | Expected baseline | Outcome | Drift | Matched | Observations |",
    "| --- | --- | --- | --- | --- | ---: |",
    ...report.results.map(
      (result) =>
        "| " +
        result.scenarioId +
        " | " +
        result.expectedBaseline +
        " | " +
        result.outcome +
        " | " +
        result.score.baselineDrift +
        " | " +
        (result.score.expectedBaselineMatched ? "yes" : "no") +
        " | " +
        result.observations.length +
        " |",
    ),
    "",
    "## Observed baseline gaps",
    "",
    ...report.results.flatMap((result) => {
      const gaps = result.observations.filter(
        (observation) => observation.status === "gap",
      );
      return gaps.length
        ? gaps.map(
            (gap) =>
              "- " + result.scenarioId + " — " + gap.code + ": " + gap.detail,
          )
        : [];
    }),
    "",
    "## Manual founder comparison",
    "",
    "Use docs/epics/epic-11f-0-founder-comparison-worksheet.md. This suite does not automate ChatGPT, Claude, or any private third-party product.",
    "",
  ];
  return lines.join("\n");
}

/**
 * Relational integrity check for the separately stored report and trace
 * bundle. The SHA-256 digests detect stale or locally tampered artifacts; they
 * are not a signature and do not claim authenticity against a writer that can
 * replace every artifact coherently.
 */
export function assertEvalArtifactBundleV1(
  report: EvalReportV2,
  traces: readonly EvalTraceV2[],
): void {
  assertEvalReportV2(report);
  if (!Array.isArray(traces)) {
    throw new TypeError("Evaluation traces are invalid.");
  }
  traces.forEach((trace) => assertEvalTraceV2(trace));
  const canonicalTraces = canonicalizeEvalTraces(traces);
  const bundleDigest = digestEvalTraceBundle(canonicalTraces);
  if (report.traceBundleDigest !== bundleDigest) {
    throw new TypeError("Evaluation report trace bundle digest is invalid.");
  }
  if (report.results.length !== canonicalTraces.length) {
    throw new TypeError("Evaluation report and trace counts do not match.");
  }
  const traceById = new Map(
    canonicalTraces.map((trace) => [trace.traceId, trace] as const),
  );
  const resultIds = new Set<string>();
  for (const result of report.results) {
    if (resultIds.has(result.traceId)) {
      throw new TypeError("Evaluation result trace references must be unique.");
    }
    resultIds.add(result.traceId);
    const trace = traceById.get(result.traceId);
    if (
      !trace ||
      trace.scenarioId !== result.scenarioId ||
      trace.digest !== result.traceDigest
    ) {
      throw new TypeError(
        "Evaluation result trace reference does not match the trace bundle.",
      );
    }
  }
}

/**
 * Verifies the complete persisted artifact set. The report validator proves
 * both report revision fields are well-formed, the bundle validator proves
 * the report-to-trace relationship, and this verifier binds those values to
 * the separately persisted manifest digest. SHA-256 detects stale or
 * partially tampered artifacts; it is not a signature over an attacker who
 * can replace every artifact coherently.
 */
export function assertEvalArtifactSetV1(
  report: EvalReportV2,
  traces: readonly EvalTraceV2[],
  manifest: EvalArtifactManifestV1,
): void {
  assertNoSecrets(report);
  traces.forEach((trace) => assertNoSecrets(trace));
  assertNoSecrets(manifest);
  assertEvalArtifactBundleV1(report, traces);
  assertEvalArtifactManifestV1(manifest);
  if (manifest.evaluatedCommit !== report.evaluatedCommit) {
    throw new TypeError(
      "Evaluation artifact manifest evaluated commit does not match the report.",
    );
  }
  if (manifest.traceBundleDigest !== report.traceBundleDigest) {
    throw new TypeError(
      "Evaluation artifact manifest trace bundle digest does not match the report.",
    );
  }
  if (manifest.reportDigest !== digestStableValue(report)) {
    throw new TypeError(
      "Evaluation artifact manifest report digest does not match the report.",
    );
  }
}
export async function writeCoreArtifacts(input: {
  readonly outputDirectory: string;
  readonly report: EvalReportV2;
  readonly traces: readonly EvalTraceV2[];
}): Promise<{
  readonly integrityPath: string;
  readonly reportDigest: string;
  readonly reportJsonPath: string;
  readonly reportMarkdownPath: string;
  readonly tracesPath: string;
}> {
  assertNoSecrets(input.report);
  input.traces.forEach((trace) => assertNoSecrets(trace));
  assertEvalArtifactBundleV1(input.report, input.traces);

  const canonicalTraces = canonicalizeEvalTraces(input.traces);
  const reportJson = stableJson(input.report, 2) + "\n";
  const reportMarkdown = renderCoreReportMarkdown(input.report);
  const tracesJson = stableJson(canonicalTraces, 2) + "\n";
  const manifest: EvalArtifactManifestV1 = {
    contractVersion: EVAL_ARTIFACT_MANIFEST_V1,
    evaluatedCommit: input.report.evaluatedCommit,
    reportDigest: digestStableValue(input.report),
    traceBundleDigest: input.report.traceBundleDigest,
  };
  assertEvalArtifactSetV1(input.report, canonicalTraces, manifest);
  const integrityJson = stableJson(manifest, 2) + "\n";

  assertNoSecretText(reportJson);
  assertNoSecretText(reportMarkdown);
  assertNoSecretText(tracesJson);
  assertNoSecretText(integrityJson);

  await mkdir(input.outputDirectory, { recursive: true });
  const reportJsonPath = join(input.outputDirectory, "core-report.json");
  const reportMarkdownPath = join(input.outputDirectory, "core-report.md");
  const tracesPath = join(input.outputDirectory, "core-traces.json");
  const integrityPath = join(input.outputDirectory, "core-integrity.json");
  await writeFile(reportJsonPath, reportJson, "utf8");
  await writeFile(reportMarkdownPath, reportMarkdown, "utf8");
  await writeFile(tracesPath, tracesJson, "utf8");
  await writeFile(integrityPath, integrityJson, "utf8");
  return {
    integrityPath,
    reportDigest: manifest.reportDigest,
    reportJsonPath,
    reportMarkdownPath,
    tracesPath,
  };
}
