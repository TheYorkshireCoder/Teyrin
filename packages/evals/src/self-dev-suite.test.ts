import assert from "node:assert/strict";
import test from "node:test";

import {
  SELF_DEV_SUITE_TASKS_V1,
  summariseSelfDevLedgerV1,
  type SelfDevLedgerEntryV1,
} from "./self-dev-suite.js";

test("self-dev suite spans levels 1 to 4 with isolated worktrees and independent checks", () => {
  const levels = new Set(SELF_DEV_SUITE_TASKS_V1.map((task) => task.level));
  assert.deepEqual(
    levels,
    new Set([
      "level1_bounded_fix",
      "level2_feature_slice",
      "level3_cross_package_refactor",
      "level4_autonomous_release_prep",
    ]),
  );
  for (const task of SELF_DEV_SUITE_TASKS_V1) {
    assert.equal(task.requiresIsolatedWorktree, true);
    assert.ok(task.independentChecks.length >= 1);
    assert.ok(task.maxBudgetUsd > 0);
  }
});

test("self-dev ledger never counts external AI runs as native successes and preserves 10/33 baseline", () => {
  const entries: SelfDevLedgerEntryV1[] = [
    {
      entryId: "e1",
      taskId: "sd-l1-01",
      level: "level1_bounded_fix",
      actor: "teyrin_native",
      providerId: "deepseek",
      modelId: "deepseek-chat",
      accepted: true,
      verifiedIndependently: true,
      costUsd: 0.004,
      durationMs: 4200,
      recordedAt: "2026-12-20T01:00:00.000Z",
    },
    {
      entryId: "e2",
      taskId: "sd-l1-02",
      level: "level1_bounded_fix",
      actor: "teyrin_native",
      accepted: true,
      verifiedIndependently: false,
      durationMs: 3000,
      recordedAt: "2026-12-20T01:01:00.000Z",
    },
    {
      entryId: "e3",
      taskId: "sd-l2-01",
      level: "level2_feature_slice",
      actor: "external_ai",
      providerId: "external-harness",
      modelId: "antigravity",
      accepted: true,
      verifiedIndependently: true,
      durationMs: 12000,
      recordedAt: "2026-12-20T01:02:00.000Z",
    },
  ];

  const report = summariseSelfDevLedgerV1(entries, { liveRunExecuted: false });
  assert.equal(report.historicalBaselineAccepted, 10);
  assert.equal(report.historicalBaselineAttempts, 33);
  assert.equal(report.externalCountedAsNative, 0);
  assert.equal(report.totalNativeAttempts, 2);
  assert.equal(report.totalNativeAccepted, 1);
  assert.equal(report.totalExternalAttempts, 1);
  assert.equal(report.liveRunExecuted, false);

  const l1 = report.levels.find((item) => item.level === "level1_bounded_fix")!;
  assert.equal(l1.nativePassRate, 0.5);
  const l2 = report.levels.find(
    (item) => item.level === "level2_feature_slice",
  )!;
  assert.equal(l2.nativeAttempts, 0);
  assert.equal(l2.nativePassRate, null);
  assert.equal(l2.externalAcceptedExcludedFromNative, 1);
});
