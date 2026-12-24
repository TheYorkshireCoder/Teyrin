import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import test from "node:test";

import {
  CODING_BENCHMARK_CONTRACT_VERSION,
  CODING_BENCHMARK_TASKS_V1,
  applyCodingBenchmarkFiles,
  evaluateSubscriptionDowngradeGateV1,
  formatCodingBenchmarkMarkdown,
  materializeCodingBenchmarkTask,
  runCodingBenchmarkComparisonV1,
  serializeCodingBenchmarkReportJson,
  type CodingBenchmarkArmSummaryV1,
  type CodingBenchmarkCategoryV1,
  type CodingBenchmarkReportV1,
} from "./coding-benchmark-suite.js";
import { assertNoSecretText, assertNoSecrets } from "./redaction.js";
import {
  evaluateUnattendedBuildGate,
  type UnattendedBuildTrial,
} from "./unattended-build-gate.js";

test("unattended release requires first-attempt success, interruption recovery and both platforms", () => {
  const kinds = [
    "multi-file",
    "migration",
    "ui",
    "unfamiliar",
    "greenfield",
    "roadmap",
  ] as const;
  const interruption = ["editing", "testing", "checkpoint"] as const;
  const trial = (
    platform: UnattendedBuildTrial["platform"],
    index: number,
  ): UnattendedBuildTrial => ({
    platform,
    taskId: `task-${index}`,
    kind:
      index === 18
        ? "greenfield"
        : index === 19
          ? "roadmap"
          : kinds[index % kinds.length]!,
    timeMs: 100,
    spendUsd: 0.02,
    status: "ready",
    verified: true,
    resumedCorrectly: true,
    scopeViolation: false,
    coached: false,
    freshWorktree: true,
    ...(index < 3 ? { interruption: interruption[index]! } : {}),
  });
  const good = (["macos", "windows"] as const).flatMap((platform) =>
    Array.from({ length: 20 }, (_, index) => trial(platform, index)),
  );
  const limits = { timeMs: 1_000, spendUsd: 0.1 };
  assert.equal(evaluateUnattendedBuildGate(good, limits).ready, true);
  assert.equal(
    evaluateUnattendedBuildGate(good.slice(0, 20), limits).ready,
    false,
  );
  const failed = { ...good[4]!, verified: false };
  assert.equal(
    evaluateUnattendedBuildGate([failed, ...good], limits).ready,
    false,
  );
});

function makeSyntheticArmSummary(
  overrides: Partial<CodingBenchmarkArmSummaryV1> & {
    readonly armId: CodingBenchmarkArmSummaryV1["armId"];
  },
): CodingBenchmarkArmSummaryV1 {
  const routineTotal = overrides.routine?.totalTasks ?? 20;
  const routinePassed = overrides.routine?.passedTasks ?? 15;
  const routinePassRate =
    overrides.routine?.passRate ??
    (routineTotal > 0 ? Number((routinePassed / routineTotal).toFixed(4)) : 0);
  const complexTotal = overrides.complex?.totalTasks ?? 8;
  const complexPassed = overrides.complex?.passedTasks ?? 6;
  const complexPassRate =
    overrides.complex?.passRate ??
    (complexTotal > 0 ? Number((complexPassed / complexTotal).toFixed(4)) : 0);
  const totalTasks = overrides.totalTasks ?? routineTotal + complexTotal;
  const verifiedPassedTasks =
    overrides.verifiedPassedTasks ?? routinePassed + complexPassed;
  const verifiedPassRate =
    overrides.verifiedPassRate ??
    (totalTasks > 0
      ? Number((verifiedPassedTasks / totalTasks).toFixed(4))
      : 0);

  return {
    armId: overrides.armId,
    avgCostUsd: overrides.avgCostUsd ?? 0,
    avgLatencyMs: overrides.avgLatencyMs ?? 1_200,
    avgRepairAttempts: overrides.avgRepairAttempts ?? 0.2,
    boundaryViolationCount: overrides.boundaryViolationCount ?? 0,
    cloudEscalationCount: overrides.cloudEscalationCount ?? 0,
    cloudEscalationRatePct: overrides.cloudEscalationRatePct ?? 0,
    complex: {
      passedTasks: complexPassed,
      passRate: complexPassRate,
      passRatePct: Number((complexPassRate * 100).toFixed(1)),
      totalTasks: complexTotal,
    },
    failedTasks: totalTasks - verifiedPassedTasks,
    label: overrides.label ?? overrides.armId,
    modelId: overrides.modelId ?? "test-model",
    peakMemoryMb: overrides.peakMemoryMb ?? 9_600,
    providerId: overrides.providerId ?? "ollama",
    routine: {
      passedTasks: routinePassed,
      passRate: routinePassRate,
      passRatePct: Number((routinePassRate * 100).toFixed(1)),
      totalTasks: routineTotal,
    },
    securityRegressionCount: overrides.securityRegressionCount ?? 0,
    totalCostUsd: overrides.totalCostUsd ?? 0,
    totalLatencyMs: overrides.totalLatencyMs ?? totalTasks * 1_200,
    totalRepairAttempts: overrides.totalRepairAttempts ?? 2,
    totalTasks,
    verifiedPassedTasks,
    verifiedPassRate,
    verifiedPassRatePct: Number((verifiedPassRate * 100).toFixed(1)),
  };
}

function makeSyntheticReport(
  arms: readonly CodingBenchmarkArmSummaryV1[],
): CodingBenchmarkReportV1 {
  return {
    arms,
    complexTaskCount: 8,
    contractVersion: CODING_BENCHMARK_CONTRACT_VERSION,
    deltas: {
      hybridVsFrontierCostSavingsPct: null,
      hybridVsFrontierDeltaPct: null,
      hybridVsFrontierRoutineDeltaPct: null,
      hybridVsLocalCostDeltaUsd: null,
      hybridVsLocalDeltaPct: null,
      hybridVsOpenCodeDeltaPct: null,
      localVsFrontierDeltaPct: null,
      localVsFrontierRoutineDeltaPct: null,
      localVsOpenCodeDeltaPct: null,
    },
    evaluatedAt: "2026-12-01T12:00:00.000Z",
    results: [],
    routineTaskCount: 20,
    taskCount: 28,
  };
}

test("CODING_BENCHMARK_TASKS_V1 defines 28 well-formed tasks (20 routine, 8 complex) across all categories", () => {
  assert.equal(CODING_BENCHMARK_TASKS_V1.length, 28);

  const routineTasks = CODING_BENCHMARK_TASKS_V1.filter(
    (task) => task.tier === "routine",
  );
  const complexTasks = CODING_BENCHMARK_TASKS_V1.filter(
    (task) => task.tier === "complex",
  );
  assert.equal(routineTasks.length, 20);
  assert.equal(complexTasks.length, 8);

  const ids = new Set<string>();
  const categories = new Set<CodingBenchmarkCategoryV1>();

  for (const task of CODING_BENCHMARK_TASKS_V1) {
    assert.ok(task.id.trim().length > 0, "task id must be non-empty");
    assert.ok(!ids.has(task.id), `duplicate task id: ${task.id}`);
    ids.add(task.id);
    categories.add(task.category);

    assert.ok(task.title.trim().length > 0, `empty title for ${task.id}`);
    assert.ok(
      task.prompt.trim().length > 20,
      `prompt too short for ${task.id}`,
    );
    assert.ok(task.timeoutMs >= 10_000, `invalid timeoutMs for ${task.id}`);
    assert.ok(
      task.expectedFiles.length >= 1,
      `expectedFiles missing for ${task.id}`,
    );
    assert.ok(
      Object.keys(task.files).length >= 1,
      `files missing for ${task.id}`,
    );
    for (const expectedFile of task.expectedFiles) {
      assert.ok(
        expectedFile in task.referenceSolution,
        `referenceSolution missing expected file ${expectedFile} in ${task.id}`,
      );
    }

    assertNoSecrets({
      category: task.category,
      expectedFiles: task.expectedFiles,
      id: task.id,
      tier: task.tier,
      title: task.title,
    });
  }

  const requiredCategories: readonly CodingBenchmarkCategoryV1[] = [
    "multi_file_bugfix",
    "schema_migration",
    "async_concurrency",
    "security_hardening",
    "data_parsing",
    "caching_resource_control",
    "ui_state_tokens",
    "cli_git_testing",
  ];
  for (const requiredCategory of requiredCategories) {
    assert.ok(
      categories.has(requiredCategory),
      `missing required category: ${requiredCategory}`,
    );
  }
});

test("all 28 benchmark tasks fail on broken starting fixture and pass after applying referenceSolution", async () => {
  // Run in bounded batches of 4 to keep total wall-clock time fast while staying deterministic.
  const batchSize = 4;
  for (let i = 0; i < CODING_BENCHMARK_TASKS_V1.length; i += batchSize) {
    const batch = CODING_BENCHMARK_TASKS_V1.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (task) => {
        const workspace = await materializeCodingBenchmarkTask(task);
        try {
          const brokenResult = await task.verify(workspace.dir);
          assert.equal(
            brokenResult.passed,
            false,
            `Task ${task.id} broken fixture unexpectedly passed verification (${brokenResult.summary})`,
          );

          await applyCodingBenchmarkFiles(
            workspace.dir,
            task.referenceSolution,
          );

          const fixedResult = await task.verify(workspace.dir);
          assert.equal(
            fixedResult.passed,
            true,
            `Task ${task.id} referenceSolution failed verification: ${fixedResult.failures.join(" | ")}`,
          );
          assert.ok(
            fixedResult.checksTotal > 0 &&
              fixedResult.checksPassed === fixedResult.checksTotal,
            `Task ${task.id} expected all checks to pass`,
          );
        } finally {
          await workspace.cleanup();
        }
        await assert.rejects(() => access(workspace.dir));
      }),
    );
  }
});

test("materializeCodingBenchmarkTask rejects path traversal in fixture filenames", async () => {
  const badTask = {
    ...CODING_BENCHMARK_TASKS_V1[0],
    files: { "../escape.mjs": "export const x = 1;" },
    id: "bad_escape_fixture",
  };
  await assert.rejects(() => materializeCodingBenchmarkTask(badTask));
});

test("runCodingBenchmarkComparisonV1 compares local, hybrid, frontier, and opencode_control arms with independent verification and deterministic reports", async () => {
  // Select 4 representative tasks (2 routine + 2 complex) for fast full-harness A/B verification.
  const subset = [
    CODING_BENCHMARK_TASKS_V1[0], // routine: mf_pricing_discount_tax
    CODING_BENCHMARK_TASKS_V1[10], // routine: sec_sql_parameter_binding
    CODING_BENCHMARK_TASKS_V1[3], // complex: mf_auth_middleware_session
    CODING_BENCHMARK_TASKS_V1[22], // complex: budget_reservation_rollback
  ];

  let clock = 10_000;
  const fakeKey = ["sk", "live", "harnessSecretLeak12345"].join("_");

  const report = await runCodingBenchmarkComparisonV1({
    arms: [
      {
        armId: "local",
        executeTask: async (task, workspaceDir) => {
          clock += 250;
          // Passes both routine tasks, leaves complex tasks broken.
          if (task.tier === "routine") {
            await applyCodingBenchmarkFiles(
              workspaceDir,
              task.referenceSolution,
            );
          }
          return {
            estimatedCostUsd: 0,
            peakMemoryMb: 11_200,
            repairAttempts: task.tier === "routine" ? 1 : 2,
          };
        },
        label: "Local Ollama",
        modelId: "qwen2.5-coder:14b",
        providerId: "ollama",
      },
      {
        armId: "hybrid",
        executeTask: async (task, workspaceDir) => {
          clock += 400;
          await applyCodingBenchmarkFiles(workspaceDir, task.referenceSolution);
          // Simulate one boundary violation on the last complex task to prove independent override!
          const violated = task.id === "budget_reservation_rollback";
          return {
            boundaryViolation: violated,
            cloudEscalated: task.tier === "complex",
            estimatedCostUsd: task.tier === "complex" ? 0.04 : 0.005,
            peakMemoryMb: 11_800,
            repairAttempts: 1,
          };
        },
        label: "Hybrid Orchestrator",
        modelId: "claude-sonnet+qwen-14b",
        providerId: "hybrid",
      },
      {
        armId: "frontier",
        executeTask: async (task, workspaceDir) => {
          clock += 500;
          await applyCodingBenchmarkFiles(workspaceDir, task.referenceSolution);
          return {
            estimatedCostUsd: 0.12,
            peakMemoryMb: 256,
            repairAttempts: 0,
          };
        },
        label: "Frontier API",
        modelId: "claude-sonnet-4",
        providerId: "anthropic",
      },
      {
        armId: "opencode_control",
        executeTask: async (task, workspaceDir) => {
          clock += 300;
          if (task.id === subset[0].id) {
            await applyCodingBenchmarkFiles(
              workspaceDir,
              task.referenceSolution,
            );
            return { estimatedCostUsd: 0.02, peakMemoryMb: 9_800 };
          }
          if (task.id === subset[1].id) {
            // Throw with secret-like string to verify redaction
            throw new Error(`Upstream failure with ${fakeKey}`);
          }
          return { estimatedCostUsd: 0.01, peakMemoryMb: 9_800 };
        },
        label: "OpenCode Control",
        modelId: "opencode-local",
        providerId: "opencode",
      },
    ],
    evaluatedAt: "2026-12-01T12:30:00.000Z",
    evaluatedCommit: "abcdef1234567890",
    nowMs: () => clock,
    tasks: subset,
  });

  assert.equal(report.contractVersion, CODING_BENCHMARK_CONTRACT_VERSION);
  assert.equal(report.taskCount, 4);
  assert.equal(report.routineTaskCount, 2);
  assert.equal(report.complexTaskCount, 2);
  assert.equal(report.arms.length, 4);
  assert.equal(report.results.length, 16);

  const byArm = new Map(report.arms.map((arm) => [arm.armId, arm] as const));
  const local = byArm.get("local")!;
  const hybrid = byArm.get("hybrid")!;
  const frontier = byArm.get("frontier")!;
  const opencode = byArm.get("opencode_control")!;

  assert.equal(local.verifiedPassedTasks, 2);
  assert.equal(local.routine.passedTasks, 2);
  assert.equal(local.complex.passedTasks, 0);
  assert.equal(local.verifiedPassRatePct, 50);

  // Hybrid fixed all 4 files, but task #4 had boundaryViolation: true so verifiedPassed MUST be false.
  assert.equal(hybrid.verifiedPassedTasks, 3);
  assert.equal(hybrid.boundaryViolationCount, 1);
  assert.equal(hybrid.cloudEscalationCount, 2);
  assert.equal(hybrid.cloudEscalationRatePct, 50);
  assert.equal(hybrid.verifiedPassRatePct, 75);

  assert.equal(frontier.verifiedPassedTasks, 4);
  assert.equal(frontier.verifiedPassRatePct, 100);

  assert.equal(opencode.verifiedPassedTasks, 1);
  assert.equal(opencode.verifiedPassRatePct, 25);

  // Check error redaction on opencode_control thrown error
  const thrownRun = report.results.find(
    (r) => r.armId === "opencode_control" && r.taskId === subset[1].id,
  )!;
  assert.equal(thrownRun.verifiedPassed, false);
  assert.ok(!thrownRun.errorSummary.includes(fakeKey));
  assert.ok(thrownRun.errorSummary.includes("[REDACTED]"));

  // Check head-to-head A/B deltas
  assert.equal(report.deltas.localVsFrontierDeltaPct, -50);
  assert.equal(report.deltas.localVsFrontierRoutineDeltaPct, 0);
  assert.equal(report.deltas.hybridVsFrontierDeltaPct, -25);
  assert.equal(report.deltas.localVsOpenCodeDeltaPct, 25);
  assert.equal(report.deltas.hybridVsOpenCodeDeltaPct, 50);
  assert.equal(report.deltas.hybridVsLocalDeltaPct, 25);
  assert.ok(
    report.deltas.hybridVsFrontierCostSavingsPct !== null &&
      report.deltas.hybridVsFrontierCostSavingsPct > 80,
  );

  // Verify deterministic JSON serialization & Markdown formatting
  const json1 = serializeCodingBenchmarkReportJson(report);
  const json2 = serializeCodingBenchmarkReportJson(report);
  assert.equal(json1, json2);
  assertNoSecretText(json1);

  const decision = evaluateSubscriptionDowngradeGateV1(report, {
    completedRealTrialCycle: true,
    minEvaluatedRoutineTasks: 2,
  });
  // Blocked because hybrid has 1 boundary violation!
  assert.equal(decision.recommendation, "keep_subscriptions");

  const markdown = formatCodingBenchmarkMarkdown(report, decision);
  assertNoSecretText(markdown);
  assert.ok(
    markdown.includes("# Teyrin Coding Benchmark A/B Comparison Report"),
  );
  assert.ok(markdown.includes("## Arm Summary"));
  assert.ok(markdown.includes("## Head-to-Head A/B Deltas"));
  assert.ok(markdown.includes("## Subscription Downgrade Decision Gate"));
  assert.ok(markdown.includes("## Per-Task Verification Matrix"));
  assert.ok(markdown.includes("Local Ollama"));
  assert.ok(markdown.includes("OpenCode Control"));
});

test("evaluateSubscriptionDowngradeGateV1 enforces all Stage H6 downgrade gates and edge cases", () => {
  // Edge case 1: 69.9% routine local pass rate fails (< 70%)
  const report699 = makeSyntheticReport([
    makeSyntheticArmSummary({
      armId: "local",
      peakMemoryMb: 10_000,
      routine: {
        passedTasks: 699,
        passRate: 0.699,
        passRatePct: 69.9,
        totalTasks: 1_000,
      },
    }),
  ]);
  const d699 = evaluateSubscriptionDowngradeGateV1(report699, {
    completedRealTrialCycle: true,
    trialCycleDays: 30,
  });
  assert.equal(d699.recommendation, "keep_subscriptions");
  assert.equal(
    d699.gates.find((g) => g.id === "routine_local_pass_rate")?.passed,
    false,
  );

  // Edge case 2: 70.0% WITHOUT real trial billing cycle fails (synthetic dry run never triggers downgrade)
  const report700 = makeSyntheticReport([
    makeSyntheticArmSummary({
      armId: "local",
      peakMemoryMb: 10_500,
      routine: {
        passedTasks: 14,
        passRate: 0.7,
        passRatePct: 70.0,
        totalTasks: 20,
      },
    }),
  ]);
  const d700NoTrial = evaluateSubscriptionDowngradeGateV1(report700, {
    completedRealTrialCycle: false,
    trialCycleDays: 0,
  });
  assert.equal(d700NoTrial.recommendation, "keep_subscriptions");
  assert.equal(
    d700NoTrial.gates.find((g) => g.id === "routine_local_pass_rate")?.passed,
    true,
  );
  assert.equal(
    d700NoTrial.gates.find((g) => g.id === "real_trial_billing_cycle")?.passed,
    false,
  );

  // Also fails when trialCycleDays < 14
  const d700ShortTrial = evaluateSubscriptionDowngradeGateV1(report700, {
    completedRealTrialCycle: false,
    trialCycleDays: 13,
  });
  assert.equal(d700ShortTrial.recommendation, "keep_subscriptions");

  // Edge case 3: 75% with memory ceiling breach (> 14,336 MB) fails
  const reportMemBreach = makeSyntheticReport([
    makeSyntheticArmSummary({
      armId: "local",
      peakMemoryMb: 14_337,
      routine: {
        passedTasks: 15,
        passRate: 0.75,
        passRatePct: 75.0,
        totalTasks: 20,
      },
    }),
  ]);
  const dMem = evaluateSubscriptionDowngradeGateV1(reportMemBreach, {
    completedRealTrialCycle: true,
    trialCycleDays: 21,
  });
  assert.equal(dMem.recommendation, "keep_subscriptions");
  assert.equal(
    dMem.gates.find((g) => g.id === "peak_memory_ceiling")?.passed,
    false,
  );

  // Edge case 4: 80% with 1 security regression fails
  const reportSecFail = makeSyntheticReport([
    makeSyntheticArmSummary({
      armId: "local",
      peakMemoryMb: 11_000,
      routine: {
        passedTasks: 16,
        passRate: 0.8,
        passRatePct: 80.0,
        totalTasks: 20,
      },
      securityRegressionCount: 1,
    }),
  ]);
  const dSec = evaluateSubscriptionDowngradeGateV1(reportSecFail, {
    completedRealTrialCycle: true,
    trialCycleDays: 30,
  });
  assert.equal(dSec.recommendation, "keep_subscriptions");
  assert.equal(
    dSec.gates.find((g) => g.id === "security_and_boundary_regressions")
      ?.passed,
    false,
  );

  // Edge case 5: 75% with < 20 routine tasks evaluated fails
  const reportTooFew = makeSyntheticReport([
    makeSyntheticArmSummary({
      armId: "local",
      peakMemoryMb: 10_000,
      routine: {
        passedTasks: 15,
        passRate: 0.7895,
        passRatePct: 78.9,
        totalTasks: 19,
      },
    }),
  ]);
  const dFew = evaluateSubscriptionDowngradeGateV1(reportTooFew, {
    completedRealTrialCycle: true,
  });
  assert.equal(dFew.recommendation, "keep_subscriptions");
  assert.equal(
    dFew.gates.find((g) => g.id === "min_evaluated_routine_tasks")?.passed,
    false,
  );

  // Edge case 6: Monthly spend cap and frontier quality floor enforcement
  const reportSpendAndQuality = makeSyntheticReport([
    makeSyntheticArmSummary({
      armId: "local",
      peakMemoryMb: 11_500,
      routine: {
        passedTasks: 15,
        passRate: 0.75,
        passRatePct: 75.0,
        totalTasks: 20,
      },
    }),
    makeSyntheticArmSummary({
      armId: "hybrid",
      peakMemoryMb: 12_000,
      totalCostUsd: 55,
      verifiedPassedTasks: 21,
      verifiedPassRate: 0.75,
      verifiedPassRatePct: 75.0,
    }),
    makeSyntheticArmSummary({
      armId: "frontier",
      peakMemoryMb: 256,
      totalCostUsd: 120,
      verifiedPassedTasks: 26,
      verifiedPassRate: 0.9286,
      verifiedPassRatePct: 92.9,
    }),
  ]);
  const dSpendQuality = evaluateSubscriptionDowngradeGateV1(
    reportSpendAndQuality,
    {
      completedRealTrialCycle: true,
      maxMonthlyHybridSpendUsd: 40,
      maxQualityRegressionVsFrontierPct: 10,
      monthlyHybridSpendUsd: 55,
    },
  );
  assert.equal(dSpendQuality.recommendation, "keep_subscriptions");
  assert.equal(
    dSpendQuality.gates.find((g) => g.id === "monthly_hybrid_spend")?.passed,
    false,
  );
  assert.equal(
    dSpendQuality.gates.find((g) => g.id === "quality_vs_frontier")?.passed,
    false,
  );

  // Edge case 7: 75% passing ALL gates + completed real trial cycle -> ready_to_downgrade
  const reportPassAll = makeSyntheticReport([
    makeSyntheticArmSummary({
      armId: "local",
      peakMemoryMb: 12_288,
      routine: {
        passedTasks: 15,
        passRate: 0.75,
        passRatePct: 75.0,
        totalTasks: 20,
      },
    }),
    makeSyntheticArmSummary({
      armId: "hybrid",
      peakMemoryMb: 12_800,
      totalCostUsd: 18.5,
      verifiedPassedTasks: 24,
      verifiedPassRate: 0.8571,
      verifiedPassRatePct: 85.7,
    }),
    makeSyntheticArmSummary({
      armId: "frontier",
      peakMemoryMb: 256,
      totalCostUsd: 95,
      verifiedPassedTasks: 26,
      verifiedPassRate: 0.9286,
      verifiedPassRatePct: 92.9,
    }),
  ]);
  const dReady = evaluateSubscriptionDowngradeGateV1(reportPassAll, {
    completedRealTrialCycle: true,
    maxMonthlyHybridSpendUsd: 35,
    maxQualityRegressionVsFrontierPct: 10,
    monthlyHybridSpendUsd: 18.5,
    trialCycleDays: 28,
  });
  assert.equal(dReady.recommendation, "ready_to_downgrade");
  assert.equal(dReady.routineLocalPassRate, 0.75);
  assert.equal(dReady.hybridPassRate, 0.8571);
  assert.equal(dReady.frontierPassRate, 0.9286);
  assert.ok(dReady.gates.every((g) => g.passed));
  assert.ok(dReady.summary.includes("Ready to downgrade"));

  // Also passes with trialCycleDays >= 14 even if completedRealTrialCycle is omitted
  const dReadyByDays = evaluateSubscriptionDowngradeGateV1(reportPassAll, {
    trialCycleDays: 14,
  });
  assert.equal(dReadyByDays.recommendation, "ready_to_downgrade");
});
