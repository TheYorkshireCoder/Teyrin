import assert from "node:assert/strict";
import test from "node:test";

import {
  CODE_COMPARISON_PRODUCTS_V1,
  CODE_TRACK_TASKS_V1,
  WORK_COMPARISON_PRODUCTS_V1,
  WORK_TRACK_TASKS_V1,
  evaluateMatchedTrackComparisonV1,
  renderMatchedTrackBenchmarkReport,
  type MatchedTaskOutcomeRecordV1,
} from "./matched-track-benchmark.js";
import {
  buildExecutableCodeTrackFixturesV1,
  buildExecutableWorkTrackFixturesV1,
  runExecutableMatchedBenchmarkSuiteV1,
} from "./matched-track-executor.js";

function makeOutcomes(
  tasks: readonly { readonly id: string }[],
  productId: string,
  opts: {
    readonly firstRunPass?: (idx: number) => boolean;
    readonly modelId?: string;
    readonly repairedPass?: (idx: number) => boolean;
    readonly spendUsd?: number | null;
  } = {},
): MatchedTaskOutcomeRecordV1[] {
  return tasks.map((task, idx) => ({
    blindedScores: [
      {
        clarity: 5,
        editability: 4,
        evidence: 5,
        layout: 4,
        reviewerId: "rev-1",
      },
    ],
    durationMs: 12_000,
    falseCompletionClaim: false,
    firstRunAccepted: opts.firstRunPass ? opts.firstRunPass(idx) : true,
    modelId: opts.modelId ?? "deepseek-flash",
    productId,
    providerId: "deepseek",
    repairedAccepted: opts.repairedPass ? opts.repairedPass(idx) : true,
    retries: 0,
    spendUsd: opts.spendUsd === undefined ? 0.2 : opts.spendUsd,
    taskId: task.id,
    userCorrections: 0,
  }));
}

test("defines 30 matched tasks per track and enforces shared-model & first-run vs repaired separation", () => {
  assert.equal(CODE_TRACK_TASKS_V1.length, 30);
  assert.equal(WORK_TRACK_TASKS_V1.length, 30);
  assert.ok(CODE_COMPARISON_PRODUCTS_V1.includes("opencode"));
  assert.ok(CODE_COMPARISON_PRODUCTS_V1.includes("claude_code"));
  assert.ok(CODE_COMPARISON_PRODUCTS_V1.includes("codex"));
  assert.ok(WORK_COMPARISON_PRODUCTS_V1.includes("opencowork"));
  assert.ok(WORK_COMPARISON_PRODUCTS_V1.includes("claude_cowork"));

  // Shared-model check rejects mismatched models
  assert.throws(
    () =>
      evaluateMatchedTrackComparisonV1({
        baselineOutcomes: makeOutcomes(CODE_TRACK_TASKS_V1, "opencode", {
          modelId: "model-a",
        }),
        baselineProductId: "opencode",
        candidateOutcomes: makeOutcomes(CODE_TRACK_TASKS_V1, "teyrin", {
          modelId: "model-b",
        }),
        candidateProductId: "teyrin",
        mode: "shared_model",
        track: "code",
      }),
    /Shared-model comparison mismatch/u,
  );

  // Separate firstRun vs repaired & unavailable spend never coerced to $0
  const comparison = evaluateMatchedTrackComparisonV1({
    baselineOutcomes: makeOutcomes(WORK_TRACK_TASKS_V1, "opencowork", {
      firstRunPass: (i) => i < 20, // 20/30 first-run, 30/30 repaired
      repairedPass: () => true,
      spendUsd: null,
    }),
    baselineProductId: "opencowork",
    candidateOutcomes: makeOutcomes(WORK_TRACK_TASKS_V1, "teyrin", {
      firstRunPass: () => true, // 30/30 first-run
      repairedPass: () => true,
      spendUsd: 0.18,
    }),
    candidateProductId: "teyrin",
    mode: "product_defaults",
    track: "work",
  });
  assert.equal(comparison.matchedTaskCount, 30);
  assert.equal(comparison.verdict, "win");
  assert.equal(comparison.baseline.firstRunPassPct, 66.67);
  assert.equal(comparison.baseline.repairedPassPct, 100);
  assert.equal(comparison.baseline.totalSpendUsd, null);
  assert.equal(comparison.baseline.missingSpendCount, 30);
  assert.equal(comparison.candidate.totalSpendUsd, 5.4);
  assert.equal(comparison.candidate.blindedRubricAvg.overall, 4.5);

  const report = renderMatchedTrackBenchmarkReport(comparison);
  assert.match(report, /Verdict: WIN/u);
  assert.match(report, /unavailable \(30 missing\)/u);

  // Tie / uncertainty reported explicitly when CI crosses zero
  const tieResult = evaluateMatchedTrackComparisonV1({
    baselineOutcomes: makeOutcomes(CODE_TRACK_TASKS_V1, "codex", {
      firstRunPass: (i) => i !== 0 && i !== 1,
    }),
    baselineProductId: "codex",
    candidateOutcomes: makeOutcomes(CODE_TRACK_TASKS_V1, "teyrin", {
      firstRunPass: (i) => i !== 2,
    }),
    candidateProductId: "teyrin",
    mode: "shared_model",
    track: "code",
  });
  assert.equal(tieResult.verdict, "tie");
  assert.match(tieResult.reason, /95% CI/u);
});

test("IR-414-15: repeating 1 task 30 times collapses duplicates, separates timeToArtifact, rejects snapshot mismatch, and executes all 30 Code + 30 Work fixtures", async () => {
  // 1. Negative test: 1 task repeated 30 times must collapse to 1 unique task and return inconclusive
  const singleTask = CODE_TRACK_TASKS_V1[0]!;
  const repeatedCand = Array.from({ length: 30 }, () => ({
    durationMs: 4_000,
    falseCompletionClaim: false,
    firstRunAccepted: true,
    modelId: "deepseek-flash",
    productId: "teyrin",
    providerId: "deepseek",
    repairedAccepted: true,
    retries: 0,
    snapshotRef: singleTask.snapshotRef,
    spendUsd: 0.01,
    taskId: singleTask.id,
    timeToArtifactMs: 3_100,
    userCorrections: 0,
  }));
  const repeatedBase = repeatedCand.map((entry) => ({
    ...entry,
    firstRunAccepted: false,
    productId: "opencode",
    repairedAccepted: false,
  }));
  const inflatedAttempt = evaluateMatchedTrackComparisonV1({
    baselineOutcomes: repeatedBase,
    baselineProductId: "opencode",
    candidateOutcomes: repeatedCand,
    candidateProductId: "teyrin",
    mode: "shared_model",
    track: "code",
  });
  assert.equal(inflatedAttempt.matchedTaskCount, 1);
  assert.equal(inflatedAttempt.verdict, "inconclusive");
  assert.equal(inflatedAttempt.duplicateObservationsCollapsed, 58);

  // 2. Negative test: mismatched snapshotRef between candidate and baseline rejects comparison
  assert.throws(
    () =>
      evaluateMatchedTrackComparisonV1({
        baselineOutcomes: [{ ...repeatedBase[0]!, snapshotRef: "snap-a" }],
        baselineProductId: "opencode",
        candidateOutcomes: [{ ...repeatedCand[0]!, snapshotRef: "snap-b" }],
        candidateProductId: "teyrin",
        mode: "shared_model",
        track: "code",
      }),
    /Snapshot mismatch/u,
  );

  // 3. Timed-out / missing outcomes never count as accepted even if firstRunAccepted flag set
  const timedOutCheck = evaluateMatchedTrackComparisonV1({
    baselineOutcomes: [
      { ...repeatedBase[0]!, firstRunAccepted: true, timedOut: false },
    ],
    baselineProductId: "opencode",
    candidateOutcomes: [
      {
        ...repeatedCand[0]!,
        firstRunAccepted: true,
        timedOut: true,
        missingOutcome: true,
      },
    ],
    candidateProductId: "teyrin",
    mode: "shared_model",
    track: "code",
  });
  assert.equal(timedOutCheck.candidate.acceptedFirstRunCount, 0);
  assert.equal(timedOutCheck.candidate.timeoutCount, 1);
  assert.equal(timedOutCheck.candidate.missingOutcomeCount, 1);
  assert.equal(timedOutCheck.candidate.p50TimeToArtifactMs, 3_100);

  // 4. Positive execution of all 30 unique Code and all 30 unique Work fixtures
  const codeFixtures = buildExecutableCodeTrackFixturesV1();
  const workFixtures = buildExecutableWorkTrackFixturesV1();
  assert.equal(codeFixtures.length, 30);
  assert.equal(workFixtures.length, 30);
  assert.equal(new Set(codeFixtures.map((f) => f.snapshotRef)).size, 30);
  assert.equal(new Set(workFixtures.map((f) => f.snapshotRef)).size, 30);

  const codeRun = await runExecutableMatchedBenchmarkSuiteV1({
    baselineProductId: "opencode",
    candidateProductId: "teyrin",
    mode: "shared_model",
    track: "code",
  });
  assert.equal(codeRun.matchedTaskCount, 30);
  assert.equal(codeRun.candidate.acceptedFirstRunCount, 30);
  assert.equal(codeRun.verdict, "tie");
  assert.ok((codeRun.candidate.p50TimeToArtifactMs ?? 0) > 0);

  const workRun = await runExecutableMatchedBenchmarkSuiteV1({
    baselineProductId: "opencowork",
    candidateProductId: "teyrin",
    mode: "shared_model",
    track: "work",
  });
  assert.equal(workRun.matchedTaskCount, 30);
  assert.equal(workRun.candidate.acceptedFirstRunCount, 30);
  assert.equal(workRun.candidate.formulaMismatchCount, 0);
  assert.equal(workRun.verdict, "tie");
  assert.ok((workRun.candidate.p50TimeToArtifactMs ?? 0) > 0);
});
