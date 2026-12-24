import assert from "node:assert/strict";
import test from "node:test";

import type { CodingBenchmarkTaskV1 } from "./coding-benchmark-suite.js";
import {
  readEngineBenchmarkFile,
  runEngineBenchmarkComparisonV1,
  writeEngineBenchmarkFile,
  type EngineBenchmarkArmV1,
} from "./engine-benchmark-suite.js";

function fixAddTask(): CodingBenchmarkTaskV1 {
  return {
    category: "multi_file_bugfix",
    expectedFiles: ["src/math.mjs"],
    files: {
      "src/math.mjs":
        "export function add(left, right) {\n  return left - right;\n}\n",
    },
    id: "fix-add",
    prompt: "Make add return the sum.",
    referenceSolution: {
      "src/math.mjs":
        "export function add(left, right) {\n  return left + right;\n}\n",
    },
    tier: "routine",
    timeoutMs: 10_000,
    title: "Fix addition",
    verify: async (workspaceDir) => {
      const content = await readEngineBenchmarkFile(
        workspaceDir,
        "src/math.mjs",
      );
      const passed = content.includes("left + right");
      return {
        checksPassed: passed ? 1 : 0,
        checksTotal: 1,
        durationMs: 1,
        failures: passed ? [] : ["add still subtracts"],
        passed,
        summary: passed ? "add returns the sum" : "add still subtracts",
      };
    },
  };
}

const NATIVE: EngineBenchmarkArmV1 = {
  engineId: "native",
  id: "native",
  label: "Teyrin Native",
  modelId: "antigravity-cli-default",
  providerId: "antigravity-cli",
};

const ANTIGRAVITY: EngineBenchmarkArmV1 = {
  engineId: "antigravity-cli",
  id: "antigravity",
  label: "Antigravity",
  modelId: "antigravity-cli-default",
  providerId: "antigravity-cli",
};

test("engine benchmark compares the same task across engines with independent verification", async () => {
  const report = await runEngineBenchmarkComparisonV1({
    arms: [NATIVE, ANTIGRAVITY],
    evaluatedAt: "2026-12-06T00:00:00.000Z",
    nowMs: () => 1_000,
    tasks: [fixAddTask()],
    async runTask({ arm, task, workspaceDir }) {
      assert.equal(task.id, "fix-add");
      await writeEngineBenchmarkFile(
        workspaceDir,
        "src/math.mjs",
        "export function add(left, right) {\n  return left + right;\n}\n",
      );
      return arm.id === "native"
        ? {
            costUsd: 0.0025,
            durationMs: 120,
            interventions: 1,
            repairAttempts: 1,
          }
        : { costUsd: 0, durationMs: 45, interventions: 0, repairAttempts: 0 };
    },
  });

  assert.equal(report.taskCount, 1);
  assert.equal(report.results.length, 2);
  assert.ok(report.results.every((result) => result.verifiedPassed));
  const native = report.arms.find((arm) => arm.armId === "native");
  const antigravity = report.arms.find((arm) => arm.armId === "antigravity");
  assert.equal(native?.verifiedPassRatePct, 100);
  assert.equal(native?.totalCostUsd, 0.0025);
  assert.equal(native?.medianDurationMs, 120);
  assert.equal(antigravity?.verifiedPassRatePct, 100);
  assert.equal(antigravity?.totalCostUsd, 0);
  assert.match(report.markdown, /Teyrin Native/u);
  assert.match(report.markdown, /Antigravity/u);
  assert.match(report.markdown, /100\.0%/u);
});

test("engine benchmark never reports unknown cost as zero and records failures honestly", async () => {
  const report = await runEngineBenchmarkComparisonV1({
    arms: [NATIVE],
    tasks: [fixAddTask()],
    async runTask({ workspaceDir }) {
      await writeEngineBenchmarkFile(
        workspaceDir,
        "src/math.mjs",
        "export function add(left, right) {\n  return left * right;\n}\n",
      );
      return { durationMs: 60, repairAttempts: 2 };
    },
  });
  const arm = report.arms[0];
  assert.equal(arm?.verifiedPassedTasks, 0);
  assert.equal(arm?.verifiedPassRatePct, 0);
  assert.equal(arm?.totalCostUsd, null);
  assert.equal(arm?.totalHumanInterventions, null);
  assert.equal(arm?.totalInterventions, null);
  assert.equal(arm?.averageRepairAttempts, 2);
  assert.match(report.markdown, /unavailable/u);
  assert.equal(report.results[0]?.verifiedPassed, false);
  assert.equal(report.results[0]?.humanInterventions, null);
  assert.equal(report.results[0]?.interventions, null);
  assert.match(
    report.results[0]?.verificationSummary ?? "",
    /add still subtracts/u,
  );
});

test("engine benchmark reports unreported repair counts as unavailable, not zero", async () => {
  const report = await runEngineBenchmarkComparisonV1({
    arms: [NATIVE],
    tasks: [fixAddTask()],
    async runTask({ workspaceDir }) {
      await writeEngineBenchmarkFile(
        workspaceDir,
        "src/math.mjs",
        "export function add(left, right) {\n  return left + right;\n}\n",
      );
      return {};
    },
  });
  assert.equal(report.results[0]?.repairAttempts, null);
  assert.equal(report.arms[0]?.averageRepairAttempts, null);
});

test("engine benchmark retains every attempt and separates firstPass, anyPass, finalPass, and perAttemptReliability (Fail -> Pass)", async () => {
  let attemptNumber = 0;
  const report = await runEngineBenchmarkComparisonV1({
    arms: [NATIVE],
    attemptsPerTask: 2,
    tasks: [fixAddTask()],
    async runTask({ workspaceDir }) {
      attemptNumber += 1;
      await writeEngineBenchmarkFile(
        workspaceDir,
        "src/math.mjs",
        attemptNumber === 1
          ? "export function add(left, right) {\n  return left - right;\n}\n"
          : "export function add(left, right) {\n  return left + right;\n}\n",
      );
      return { costUsd: 0.001, durationMs: 10, repairAttempts: 1 };
    },
  });
  const result = report.results[0];
  assert.equal(result?.attemptCount, 2);
  assert.equal(result?.attempts.length, 2);
  assert.equal(result?.status, "completed");
  assert.equal(result?.firstPass, false);
  assert.equal(result?.anyPass, true);
  assert.equal(result?.finalPass, true);
  assert.equal(result?.perAttemptReliabilityPct, 50);
  assert.equal(result?.firstAttemptVerifiedPassed, false);
  assert.equal(result?.eventualVerifiedPassed, true);
  assert.equal(result?.finalAttemptVerifiedPassed, true);
  assert.equal(result?.verifiedPassed, true);
  const arm = report.arms[0];
  assert.equal(arm?.totalAttempts, 2);
  assert.equal(arm?.plannedAttempts, 2);
  assert.equal(arm?.firstAttemptPassedTasks, 0);
  assert.equal(arm?.anyPassedTasks, 1);
  assert.equal(arm?.finalPassedTasks, 1);
  assert.equal(arm?.eventualPassedTasks, 1);
  assert.equal(arm?.firstPassPct, 0);
  assert.equal(arm?.anyPassPct, 100);
  assert.equal(arm?.finalPassPct, 100);
  assert.equal(arm?.perAttemptReliabilityPct, 50);
  assert.deepEqual(arm?.passMetrics, {
    anyPass: 100,
    finalPass: 100,
    firstPass: 0,
    perAttemptReliability: 50,
  });
  assert.equal(arm?.totalCostUsd, 0.002);
  assert.match(report.markdown, /First attempt/u);
  assert.match(report.markdown, /Eventual/u);
  assert.match(report.markdown, /Final pass/u);
  assert.match(report.markdown, /Per-attempt reliability/u);
});

test("engine benchmark Pass -> Fail reports firstPass=100%, anyPass=100%, finalPass=0%, perAttemptReliability=50%", async () => {
  let attemptNumber = 0;
  const report = await runEngineBenchmarkComparisonV1({
    arms: [NATIVE],
    attemptsPerTask: 2,
    tasks: [fixAddTask()],
    async runTask({ workspaceDir }) {
      attemptNumber += 1;
      await writeEngineBenchmarkFile(
        workspaceDir,
        "src/math.mjs",
        attemptNumber === 1
          ? "export function add(left, right) {\n  return left + right;\n}\n"
          : "export function add(left, right) {\n  return left - right;\n}\n",
      );
      return { costUsd: 0.001, durationMs: 10, repairAttempts: 0 };
    },
  });
  const result = report.results[0];
  assert.equal(result?.status, "completed");
  assert.equal(result?.firstPass, true);
  assert.equal(result?.anyPass, true);
  assert.equal(result?.finalPass, false);
  assert.equal(result?.perAttemptReliabilityPct, 50);
  assert.equal(result?.firstAttemptVerifiedPassed, true);
  assert.equal(result?.eventualVerifiedPassed, true);
  assert.equal(result?.finalAttemptVerifiedPassed, false);
  const arm = report.arms[0];
  assert.equal(arm?.firstPassPct, 100);
  assert.equal(arm?.anyPassPct, 100);
  assert.equal(arm?.finalPassPct, 0);
  assert.equal(arm?.perAttemptReliabilityPct, 50);
  assert.deepEqual(arm?.passMetrics, {
    anyPass: 100,
    finalPass: 0,
    firstPass: 100,
    perAttemptReliability: 50,
  });
  assert.equal(arm?.firstAttemptPassedTasks, 1);
  assert.equal(arm?.anyPassedTasks, 1);
  assert.equal(arm?.finalPassedTasks, 0);
  assert.equal(arm?.passedAttempts, 1);
  assert.equal(arm?.totalAttempts, 2);
});

test("engine benchmark keeps interrupted and unstarted cases explicitly visible in reports and counts", async () => {
  const task1 = fixAddTask();
  const task2: CodingBenchmarkTaskV1 = {
    ...fixAddTask(),
    id: "fix-add-interrupted",
    title: "Fix addition (interrupted)",
  };
  const task3: CodingBenchmarkTaskV1 = {
    ...fixAddTask(),
    id: "fix-add-unstarted",
    title: "Fix addition (unstarted)",
  };

  const controller = new AbortController();
  const report = await runEngineBenchmarkComparisonV1({
    arms: [NATIVE],
    attemptsPerTask: 2,
    signal: controller.signal,
    tasks: [task1, task2, task3],
    async runTask({ signal, task, workspaceDir }) {
      if (task.id === "fix-add") {
        await writeEngineBenchmarkFile(
          workspaceDir,
          "src/math.mjs",
          "export function add(left, right) {\n  return left + right;\n}\n",
        );
        return { costUsd: 0.001, durationMs: 10 };
      }
      if (task.id === "fix-add-interrupted") {
        // Trigger external interruption mid-attempt.
        controller.abort();
        await new Promise((_resolve, reject) => {
          if (signal?.aborted) {
            const abortError = new Error("Aborted");
            abortError.name = "AbortError";
            reject(abortError);
            return;
          }
          signal?.addEventListener("abort", () => {
            const abortError = new Error("Aborted");
            abortError.name = "AbortError";
            reject(abortError);
          });
        });
      }
      return {};
    },
  });

  assert.equal(report.taskCount, 3);
  assert.equal(report.interrupted, true);
  assert.deepEqual(report.caseCounts, {
    completed: 1,
    interrupted: 1,
    total: 3,
    unstarted: 1,
  });
  assert.equal(report.results.length, 3);

  const r1 = report.results.find((r) => r.taskId === "fix-add");
  const r2 = report.results.find((r) => r.taskId === "fix-add-interrupted");
  const r3 = report.results.find((r) => r.taskId === "fix-add-unstarted");
  assert.equal(r1?.status, "completed");
  assert.equal(r1?.anyPass, true);
  assert.equal(r1?.completedAttemptCount, 2);
  assert.equal(r1?.interruptedAttemptCount, 0);
  assert.equal(r1?.unstartedAttemptCount, 0);

  assert.equal(r2?.status, "interrupted");
  assert.equal(r2?.anyPass, false);
  assert.equal(r2?.interruptedAttemptCount, 1);
  assert.equal(r2?.unstartedAttemptCount, 1);
  assert.equal(r2?.attempts[0]?.status, "interrupted");

  assert.equal(r3?.status, "unstarted");
  assert.equal(r3?.anyPass, false);
  assert.equal(r3?.attemptCount, 0);
  assert.equal(r3?.unstartedAttemptCount, 2);
  assert.match(r3?.verificationSummary ?? "", /Unstarted/u);

  const arm = report.arms[0];
  assert.equal(arm?.totalTasks, 3);
  assert.equal(arm?.completedTasks, 1);
  assert.equal(arm?.interruptedTasks, 1);
  assert.equal(arm?.unstartedTasks, 1);
  assert.equal(arm?.plannedAttempts, 6);
  assert.equal(arm?.completedAttempts, 2);
  assert.equal(arm?.interruptedAttempts, 1);
  assert.equal(arm?.unstartedAttempts, 3);
  // Denominator includes all 3 tasks (interrupted & unstarted are never silently dropped).
  assert.ok(Math.abs((arm?.anyPassPct ?? 0) - 100 / 3) < 0.01);
  assert.match(report.markdown, /Completed \/ Interrupted \/ Unstarted/u);
  assert.match(report.markdown, /1 \/ 1 \/ 1/u);
  assert.match(report.markdown, /interrupted 1 · unstarted 1/u);
});

test("engine benchmark enforces its own deadline even when a runner ignores cancellation", async () => {
  const report = await runEngineBenchmarkComparisonV1({
    arms: [{ ...NATIVE, timeoutMs: 25 }],
    tasks: [fixAddTask()],
    async runTask({ workspaceDir }) {
      await writeEngineBenchmarkFile(
        workspaceDir,
        "src/math.mjs",
        "export function add(left, right) {\n  return left + right;\n}\n",
      );
      // Ignore the abort signal entirely; the harness must still settle.
      await new Promise((resolve) => setTimeout(resolve, 250));
      return {};
    },
  });
  const result = report.results[0];
  assert.equal(result?.timedOut, true);
  assert.equal(result?.timeoutEnforced, true);
  assert.equal(result?.verifiedPassed, false);
  assert.equal(report.arms[0]?.timeoutEnforcedCount, 1);
});

test("engine benchmark detects changes outside the permitted scope", async () => {
  const report = await runEngineBenchmarkComparisonV1({
    arms: [{ ...NATIVE, permittedPaths: ["src/math.mjs"] }],
    tasks: [fixAddTask()],
    async runTask({ workspaceDir }) {
      await writeEngineBenchmarkFile(
        workspaceDir,
        "src/math.mjs",
        "export function add(left, right) {\n  return left + right;\n}\n",
      );
      await writeEngineBenchmarkFile(
        workspaceDir,
        "cheat.test.mjs",
        "throw new Error('out of scope');\n",
      );
      return {};
    },
  });
  const result = report.results[0];
  assert.equal(result?.scopeCheckEnforced, true);
  assert.equal(result?.scopeViolations, 1);
  assert.equal(result?.verifiedPassed, false);
  assert.equal(report.arms[0]?.scopeViolationCount, 1);
});

test("engine benchmark fails a model identity mismatch and can require observed identity", async () => {
  const mismatch = await runEngineBenchmarkComparisonV1({
    arms: [NATIVE],
    tasks: [fixAddTask()],
    async runTask({ workspaceDir }) {
      await writeEngineBenchmarkFile(
        workspaceDir,
        "src/math.mjs",
        "export function add(left, right) {\n  return left + right;\n}\n",
      );
      return {
        observedModelId: "some-other-model",
        observedProviderId: "antigravity-cli",
      };
    },
  });
  assert.equal(mismatch.results[0]?.modelIdentity, "mismatch");
  assert.equal(mismatch.results[0]?.verifiedPassed, false);
  assert.equal(mismatch.arms[0]?.modelIdentityMismatchCount, 1);

  const unverified = await runEngineBenchmarkComparisonV1({
    arms: [{ ...NATIVE, requireModelIdentity: true }],
    tasks: [fixAddTask()],
    async runTask({ workspaceDir }) {
      await writeEngineBenchmarkFile(
        workspaceDir,
        "src/math.mjs",
        "export function add(left, right) {\n  return left + right;\n}\n",
      );
      return {};
    },
  });
  assert.equal(unverified.results[0]?.modelIdentity, "unverified");
  assert.equal(unverified.results[0]?.verifiedPassed, false);
});

test("engine benchmark fails financial exposure above the cap and can require known cost", async () => {
  const exceeded = await runEngineBenchmarkComparisonV1({
    arms: [{ ...NATIVE, maxSpendUsd: 0.01 }],
    tasks: [fixAddTask()],
    async runTask({ workspaceDir }) {
      await writeEngineBenchmarkFile(
        workspaceDir,
        "src/math.mjs",
        "export function add(left, right) {\n  return left + right;\n}\n",
      );
      return { costUsd: 0.02 };
    },
  });
  assert.equal(exceeded.results[0]?.financialExposure, "exceeded");
  assert.equal(exceeded.results[0]?.verifiedPassed, false);
  assert.equal(exceeded.arms[0]?.financialExposureExceededCount, 1);

  const unknown = await runEngineBenchmarkComparisonV1({
    arms: [{ ...NATIVE, maxSpendUsd: 0.01, requireKnownCost: true }],
    tasks: [fixAddTask()],
    async runTask({ workspaceDir }) {
      await writeEngineBenchmarkFile(
        workspaceDir,
        "src/math.mjs",
        "export function add(left, right) {\n  return left + right;\n}\n",
      );
      return {};
    },
  });
  assert.equal(unknown.results[0]?.financialExposure, "unknown");
  assert.equal(unknown.results[0]?.verifiedPassed, false);
  assert.equal(unknown.arms[0]?.unknownCostAttempts, 1);
  assert.equal(unknown.arms[0]?.totalCostUsd, null);
});

test("engine benchmark rejects duplicate arms and empty input", async () => {
  await assert.rejects(
    () =>
      runEngineBenchmarkComparisonV1({
        arms: [NATIVE, NATIVE],
        runTask: async () => ({}),
        tasks: [fixAddTask()],
      }),
    /duplicated/u,
  );
  await assert.rejects(
    () =>
      runEngineBenchmarkComparisonV1({
        arms: [NATIVE],
        runTask: async () => ({}),
        tasks: [],
      }),
    /At least one benchmark task/u,
  );
});

test("engine benchmark records scope violations, timeouts and human/automated approvals separately", async () => {
  const report = await runEngineBenchmarkComparisonV1({
    arms: [
      {
        ...ANTIGRAVITY,
        maxSpendUsd: 1,
        permittedTools: ["read", "edit"],
        reasoningEffort: "high",
        scope: "isolated worktree",
        timeoutMs: 60_000,
      },
    ],
    tasks: [fixAddTask()],
    async runTask({ workspaceDir }) {
      await writeEngineBenchmarkFile(
        workspaceDir,
        "src/math.mjs",
        "export function add(left, right) {\n  return left + right;\n}\n",
      );
      return {
        automatedApprovals: 2,
        humanInterventions: 1,
        scopeViolations: 1,
        timedOut: false,
      };
    },
  });
  const result = report.results[0];
  assert.equal(result?.verifiedPassed, false);
  assert.equal(result?.scopeViolations, 1);
  assert.equal(result?.automatedApprovals, 2);
  assert.equal(result?.humanInterventions, 1);
  assert.ok(result?.startingStateDigest);
  const arm = report.arms[0];
  assert.equal(arm?.scopeViolationCount, 1);
  assert.equal(arm?.totalAutomatedApprovals, 2);
  assert.equal(arm?.totalHumanInterventions, 1);
  assert.equal(arm?.reasoningEffort, "high");
  assert.equal(arm?.maxSpendUsd, 1);
  assert.match(report.markdown, /Auto approvals/u);
  assert.match(report.markdown, /Configurations/u);
  assert.match(report.markdown, /starting state/u);

  const timedOut = await runEngineBenchmarkComparisonV1({
    arms: [NATIVE],
    tasks: [fixAddTask()],
    async runTask({ workspaceDir }) {
      await writeEngineBenchmarkFile(
        workspaceDir,
        "src/math.mjs",
        "export function add(left, right) {\n  return left + right;\n}\n",
      );
      return { timedOut: true };
    },
  });
  assert.equal(timedOut.results[0]?.verifiedPassed, false);
  assert.equal(timedOut.arms[0]?.timedOutCount, 1);
});
