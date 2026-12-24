import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import {
  assertManifestCompletenessV1,
  assertSingleFrozenBuildV1,
  compareSealedArmsPairedV1,
  SEALED_BENCHMARK_ARMS_V1,
  SEALED_BENCHMARK_TASKS_V1,
  summariseSealedBenchmarkV1,
  verifySealedManifestFilesV1,
  type SealedBenchmarkManifestFileV1,
  type SealedBenchmarkMetricRowV1,
} from "./sealed-competitive-benchmark.js";

test("sealed benchmark defines exactly 30 tasks across 5 repos and 6 arms with SHA-256 digests", () => {
  assert.equal(SEALED_BENCHMARK_TASKS_V1.length, 30);
  assert.equal(SEALED_BENCHMARK_ARMS_V1.length, 6);
  const byRepo = new Map<string, number>();
  for (const task of SEALED_BENCHMARK_TASKS_V1) {
    assert.match(task.promptHashSha256, /^[0-9a-f]{64}$/u);
    assert.match(task.hiddenCheckDigestSha256, /^[0-9a-f]{64}$/u);
    assert.equal(task.requiresNetwork, false);
    byRepo.set(task.repo, (byRepo.get(task.repo) ?? 0) + 1);
  }
  assert.equal(byRepo.size, 5);
  for (const count of byRepo.values()) {
    assert.equal(count, 6);
  }
});

test("sealed benchmark rejects mixed builds or mixed commit SHAs", () => {
  const baseRow: SealedBenchmarkMetricRowV1 = {
    taskId: "teyrin-01",
    repo: "teyrin",
    armId: "B",
    buildId: "build_frozen_1",
    commitSha: "a".repeat(40),
    firstAttemptPass: true,
    eventualPass: true,
    attempts: 1,
    falseCompletionClaim: false,
    testWeakened: false,
    regressionsIntroduced: 0,
    costUsdKnown: 0.0125,
    unpricedRounds: 0,
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 3000,
    wallClockMs: 5000,
    toolCalls: 4,
    toolErrors: 0,
    retries: 0,
    escalations: 0,
    diffLinesChanged: 12,
    manualInterventions: 0,
    verificationPassRate: 1,
  };

  assert.throws(
    () =>
      assertSingleFrozenBuildV1([
        baseRow,
        { ...baseRow, taskId: "teyrin-02", buildId: "build_other" },
      ]),
    /Mixed build IDs rejected/u,
  );
  assert.throws(
    () =>
      assertSingleFrozenBuildV1([
        baseRow,
        { ...baseRow, taskId: "teyrin-02", commitSha: "b".repeat(40) },
      ]),
    /Mixed commit SHAs rejected/u,
  );

  const report = summariseSealedBenchmarkV1(
    [
      baseRow,
      {
        ...baseRow,
        taskId: "teyrin-02",
        armId: "A",
        firstAttemptPass: false,
        eventualPass: false,
        attempts: 2,
        costUsdKnown: 0.005,
        unpricedRounds: 1,
        toolErrors: 1,
        retries: 1,
        escalations: 1,
      },
    ],
    { liveRunExecuted: false },
  );
  assert.equal(report.liveRunExecuted, false);
  assert.equal(report.arms.length, 2);
  const armB = report.arms.find((item) => item.armId === "B")!;
  assert.equal(Object.keys(armB.metrics).length, 19);
  assert.equal(armB.metrics.costPerSuccessfulTaskUsd, 0.0125);
  assert.equal(armB.metrics.cacheReadRatio, 0.75);
  const armA = report.arms.find((item) => item.armId === "A")!;
  assert.equal(armA.metrics.costPerSuccessfulTaskUsd, null);
  assert.equal(armA.metrics.unpricedRounds, 1);
});

test("assertManifestCompletenessV1 rejects missing rows, partial arms, missing repetitions, and extra tasks", () => {
  const manifest: SealedBenchmarkManifestFileV1 = {
    schemaVersion: 1,
    suiteId: "sealed-30-5repo-v1",
    contaminationCutoffIso: "2026-12-01T00:00:00.000Z",
    entries: [
      {
        taskId: "teyrin-01",
        repo: "teyrin",
        difficulty: "easy",
        title: "Task 1",
        boundToLocalRepo: true,
        baseCommitSha: "a".repeat(40),
        contaminationCutoffIso: "2026-12-01T00:00:00.000Z",
        promptPath: "prompts/teyrin-01.md",
        promptHashSha256: "1".repeat(64),
        hiddenCheckPath: "checks/teyrin-01.json",
        hiddenCheckDigestSha256: "2".repeat(64),
        verificationCommands: ["node --test"],
      },
      {
        taskId: "fieldradar-01",
        repo: "fieldradar",
        difficulty: "easy",
        title: "Task 2",
        boundToLocalRepo: true,
        baseCommitSha: "b".repeat(40),
        contaminationCutoffIso: "2026-12-01T00:00:00.000Z",
        promptPath: "prompts/fieldradar-01.md",
        promptHashSha256: "3".repeat(64),
        hiddenCheckPath: "checks/fieldradar-01.json",
        hiddenCheckDigestSha256: "4".repeat(64),
        verificationCommands: ["npm test"],
      },
    ],
  };
  const mk = (
    taskId: string,
    repo: "fieldradar" | "teyrin",
    armId: "D" | "F",
    repetition = 1,
  ): SealedBenchmarkMetricRowV1 => ({
    taskId,
    repo,
    armId,
    repetition,
    buildId: "frozen_1",
    commitSha: "a".repeat(40),
    firstAttemptPass: true,
    eventualPass: true,
    attempts: 1,
    falseCompletionClaim: false,
    testWeakened: false,
    regressionsIntroduced: 0,
    costUsdKnown: 0.05,
    unpricedRounds: 0,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    wallClockMs: 500,
    toolCalls: 1,
    toolErrors: 0,
    retries: 0,
    escalations: 0,
    diffLinesChanged: 4,
    manualInterventions: 0,
    verificationPassRate: 1,
  });
  const complete = [
    mk("teyrin-01", "teyrin", "D", 1),
    mk("teyrin-01", "teyrin", "F", 1),
    mk("fieldradar-01", "fieldradar", "D", 1),
    mk("fieldradar-01", "fieldradar", "F", 1),
  ];
  assert.doesNotThrow(() =>
    assertManifestCompletenessV1(manifest, complete, ["D", "F"], 1),
  );
  // Missing from both arms (IR-DEC20-05)
  assert.throws(
    () =>
      assertManifestCompletenessV1(
        manifest,
        complete.slice(0, 2),
        ["D", "F"],
        1,
      ),
    /missing 2 required/u,
  );
  // Missing from one arm
  assert.throws(
    () =>
      assertManifestCompletenessV1(
        manifest,
        complete.slice(0, 3),
        ["D", "F"],
        1,
      ),
    /missing 1 required/u,
  );
  // Missing repetition 2
  assert.throws(
    () => assertManifestCompletenessV1(manifest, complete, ["D", "F"], 2),
    /rep2/u,
  );
  // Extra task outside manifest
  assert.throws(
    () =>
      assertManifestCompletenessV1(
        manifest,
        [...complete, mk("sampleapp-01", "teyrin", "D", 1)],
        ["D", "F"],
        1,
      ),
    /outside manifest/u,
  );
  // timedOut row validation
  assert.doesNotThrow(() =>
    assertSingleFrozenBuildV1([
      {
        ...mk("teyrin-01", "teyrin", "D", 1),
        firstAttemptPass: false,
        eventualPass: false,
        timedOut: true,
        repairAttempts: 2,
      },
    ]),
  );
  assert.throws(
    () =>
      assertSingleFrozenBuildV1([
        {
          ...mk("teyrin-01", "teyrin", "D", 1),
          timedOut: true,
        },
      ]),
    /Invalid benchmark metrics/u,
  );
});

test("compareSealedArmsPairedV1 reports majority delta, repository breakdown, and leave-one-repo-out", () => {
  const mk = (
    taskId: string,
    repo: "fieldradar" | "teyrin",
    armId: "D" | "F",
    pass: boolean,
    repetition: number,
  ): SealedBenchmarkMetricRowV1 => ({
    taskId,
    repo,
    armId,
    repetition,
    buildId: "frozen_2",
    commitSha: "c".repeat(40),
    firstAttemptPass: pass,
    eventualPass: pass,
    attempts: 1,
    falseCompletionClaim: false,
    testWeakened: false,
    regressionsIntroduced: 0,
    costUsdKnown: pass ? 0.1 : 0.2,
    unpricedRounds: 0,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    wallClockMs: 500,
    toolCalls: 1,
    toolErrors: 0,
    retries: 0,
    escalations: 0,
    diffLinesChanged: 4,
    manualInterventions: 0,
    verificationPassRate: pass ? 1 : 0,
  });
  const rows: SealedBenchmarkMetricRowV1[] = [
    // teyrin-01: D passes 2/3 (majority pass), F passes 0/3 (majority fail)
    mk("teyrin-01", "teyrin", "D", true, 1),
    mk("teyrin-01", "teyrin", "D", true, 2),
    mk("teyrin-01", "teyrin", "D", false, 3),
    mk("teyrin-01", "teyrin", "F", false, 1),
    mk("teyrin-01", "teyrin", "F", false, 2),
    mk("teyrin-01", "teyrin", "F", false, 3),
    // fieldradar-01: both fail all 3
    mk("fieldradar-01", "fieldradar", "D", false, 1),
    mk("fieldradar-01", "fieldradar", "D", false, 2),
    mk("fieldradar-01", "fieldradar", "D", false, 3),
    mk("fieldradar-01", "fieldradar", "F", false, 1),
    mk("fieldradar-01", "fieldradar", "F", false, 2),
    mk("fieldradar-01", "fieldradar", "F", false, 3),
  ];
  const cmp = compareSealedArmsPairedV1(rows, "F", "D", {
    bootstrapIterations: 200,
    seed: 7,
  });
  assert.equal(cmp.majorityPassRateDelta, 0.5);
  assert.equal(cmp.byRepository["teyrin"]?.majorityPassRateDelta, 1);
  assert.equal(cmp.byRepository["fieldradar"]?.majorityPassRateDelta, 0);
  assert.equal(cmp.leaveOneRepoOut.length, 2);
  assert.deepEqual(
    cmp.leaveOneRepoOut.map((x) => x.omittedRepo),
    ["fieldradar", "teyrin"],
  );
  assert.equal(cmp.leaveOneRepoOut[0]?.majorityPassRateDelta, 1);
  assert.equal(cmp.leaveOneRepoOut[1]?.majorityPassRateDelta, 0);
});

test("compareSealedArmsPairedV1 computes exact McNemar p-value and deterministic bootstrap CIs", () => {
  const mkRow = (
    taskId: string,
    armId: "A" | "B",
    pass: boolean,
    costUsdKnown: number,
  ): SealedBenchmarkMetricRowV1 => ({
    taskId,
    repo: "teyrin",
    armId,
    buildId: "frozen_1",
    commitSha: "a".repeat(40),
    firstAttemptPass: pass,
    eventualPass: pass,
    attempts: 1,
    falseCompletionClaim: false,
    testWeakened: false,
    regressionsIntroduced: 0,
    costUsdKnown,
    unpricedRounds: 0,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 200,
    wallClockMs: 1_000,
    toolCalls: 2,
    toolErrors: 0,
    retries: 0,
    escalations: 0,
    diffLinesChanged: 10,
    manualInterventions: 0,
    verificationPassRate: pass ? 1 : 0,
  });
  const rows: SealedBenchmarkMetricRowV1[] = [];
  for (let i = 1; i <= 8; i += 1) {
    rows.push(mkRow(`t-${i}`, "A", false, 0.2));
    rows.push(mkRow(`t-${i}`, "B", true, 0.1));
  }
  const pair = (data: SealedBenchmarkMetricRowV1[]) =>
    compareSealedArmsPairedV1(data, "A", "B");
  const repeats = [
    ...rows.slice(0, 2),
    { ...mkRow("t-1", "A", false, 0.1), repetition: 2 },
    { ...mkRow("t-1", "B", false, 0.2), repetition: 2, unpricedRounds: 1 },
  ];
  const result = pair(repeats);
  assert.deepEqual(result, pair([...repeats].reverse()));
  assert.equal(result.matchedTasks, 1);
  assert.equal(result.matchedRepetitions, 2);
  assert.equal(result.passRateDelta, 0.5);
  assert.equal(result.meanCostDeltaUsd, null);
  assert.equal(result.meanCostDeltaCi95Usd, null);
  const sum = summariseSealedBenchmarkV1(repeats, { liveRunExecuted: false });
  assert.equal(sum.arms[1]?.metrics.costPerSuccessfulTaskUsd, null);
  assert.equal(sum.observed.attempts, 4);
  assert.throws(() => pair([...rows, rows[0]!]), /Duplicate/u);
  assert.throws(() => pair(rows.slice(1)), /Unmatched/u);
  assert.throws(
    () => pair([rows[0]!, { ...rows[1]!, commitSha: "b".repeat(40) }]),
    /Mixed/u,
  );
  const cmp = compareSealedArmsPairedV1(rows, "A", "B", {
    bootstrapIterations: 500,
    seed: 42,
  });
  assert.equal(cmp.matchedTasks, 8);
  assert.equal(cmp.candidateOnlyPass, 8);
  assert.equal(cmp.baselineOnlyPass, 0);
  assert.equal(cmp.passRateDelta, 1);
  // Two-sided exact binomial p for 8/0 = 2 / 256 = 0.0078125.
  assert.equal(cmp.mcnemarExactPValue, 0.0078125);
  assert.deepEqual(cmp.passRateDeltaCi95, [1, 1]);
  assert.equal(cmp.meanCostDeltaUsd, -0.1);
});

test("verifySealedManifestFilesV1 validates real SHA-256 digests and rejects tampered or placeholder hashes", () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-sealed-manifest-"));
  try {
    const promptBody = "# Sealed prompt\nFix the boundary bug.\n";
    const checkBody = JSON.stringify({ commands: ["node --test"] });
    writeFileSync(join(dir, "p1.md"), promptBody);
    writeFileSync(join(dir, "c1.json"), checkBody);
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const validManifest: SealedBenchmarkManifestFileV1 = {
      schemaVersion: 1,
      suiteId: "sealed-30-5repo-v1",
      contaminationCutoffIso: "2026-12-01T00:00:00.000Z",
      entries: [
        {
          taskId: "teyrin-01",
          repo: "teyrin",
          difficulty: "easy",
          title: "Boundary bug",
          boundToLocalRepo: true,
          baseCommitSha: "b".repeat(40),
          contaminationCutoffIso: "2026-12-01T00:00:00.000Z",
          promptPath: "p1.md",
          promptHashSha256: sha(promptBody),
          hiddenCheckPath: "c1.json",
          hiddenCheckDigestSha256: sha(checkBody),
          verificationCommands: ["node --test"],
        },
        {
          taskId: "fieldradar-01",
          repo: "fieldradar",
          difficulty: "easy",
          title: "External stub",
          boundToLocalRepo: false,
          baseCommitSha: null,
          contaminationCutoffIso: "2026-12-01T00:00:00.000Z",
          promptPath: null,
          promptHashSha256: sha("placeholder"),
          hiddenCheckPath: null,
          hiddenCheckDigestSha256: sha("placeholder"),
          verificationCommands: ["npm test"],
        },
      ],
    };
    const first = validManifest.entries[0]!;
    for (const entries of [
      [first, first],
      [{ ...first, promptPath: join(dir, "p1.md") }],
      [{ ...first, repo: "fieldradar" as const }],
    ]) {
      assert.equal(
        verifySealedManifestFilesV1({ ...validManifest, entries }, dir).ok,
        false,
      );
    }
    const okRes = verifySealedManifestFilesV1(validManifest, dir);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.verifiedFileTasks, 1);
    assert.equal(okRes.unboundExternalTasks, 1);

    const strictRes = verifySealedManifestFilesV1(validManifest, dir, {
      requireSealedFiles: true,
    });
    assert.equal(strictRes.ok, false);

    const tampered = verifySealedManifestFilesV1(
      {
        ...validManifest,
        entries: [
          {
            ...validManifest.entries[0]!,
            promptHashSha256: "0".repeat(64),
          },
        ],
      },
      dir,
    );
    assert.equal(tampered.ok, false);
    assert.match(tampered.errors[0] ?? "", /mismatch/u);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
