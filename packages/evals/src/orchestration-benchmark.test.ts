import assert from "node:assert/strict";
import test from "node:test";

import { summariseOrchestrationBenchmarkV1 } from "./orchestration-benchmark.js";

test("summariseOrchestrationBenchmarkV1 preserves unknown cost, tracks all 9 metrics, and refuses to crown a live default from offline data", () => {
  const report = summariseOrchestrationBenchmarkV1(
    [
      {
        arm: "A_single_model",
        completedCleanly: true,
        costUsd: 0.14,
        elapsedSeconds: 420,
        hiddenChecksPassed: 5,
        hiddenChecksTotal: 5,
        humanInterventions: 0,
        mergeConflicts: 0,
        qualityScore: 86,
        retries: 1,
        taskId: "t1",
        verificationPassed: true,
      },
      {
        arm: "B_architect_2_workers",
        completedCleanly: true,
        costUsd: null,
        elapsedSeconds: 310,
        hiddenChecksPassed: 5,
        hiddenChecksTotal: 5,
        humanInterventions: 0,
        mergeConflicts: 1,
        qualityScore: 90,
        retries: 0,
        taskId: "t1",
        verificationPassed: true,
      },
    ],
    { liveRunExecuted: false },
  );

  assert.equal(report.liveRunExecuted, false);
  assert.equal(report.recommendedDefaultArm, "insufficient_live_evidence");
  const armB = report.arms.find((a) => a.arm === "B_architect_2_workers")!;
  assert.equal(armB.avgCostUsd, null);
  assert.equal(armB.unknownCostRuns, 1);
  assert.equal(armB.totalMergeConflicts, 1);
  assert.equal(armB.acceptanceRatePct, 100);
});
