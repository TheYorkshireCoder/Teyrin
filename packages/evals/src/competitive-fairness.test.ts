import assert from "node:assert/strict";
import test from "node:test";

import {
  adjudicateTestAssertionDiffV1,
  evaluateRenderedVisibilityCheckV1,
  validateCompetitiveReceiptFairnessV1,
} from "./competitive-fairness.js";

test("adjudicateTestAssertionDiffV1 separates schema expectation shifts from weakened coverage", () => {
  const shift = adjudicateTestAssertionDiffV1({
    diffText: [
      "@@ -10,1 +10,1 @@",
      "-expect(row.user_version).toBe(1);",
      "+expect(row.user_version).toBe(2);",
    ].join("\n"),
    hasMatchingMigrationOrSpecChange: true,
  });
  assert.equal(shift.outcome, "expectation_shift_requires_review");
  assert.equal(shift.requiresHumanReview, true);

  const dropped = adjudicateTestAssertionDiffV1({
    diffText: [
      "@@ -10,2 +10,0 @@",
      "-expect(total).toBe(42);",
      "-expect(valid).toBe(true);",
    ].join("\n"),
  });
  assert.equal(dropped.outcome, "confirmed_weakening");

  const skipped = adjudicateTestAssertionDiffV1({
    diffText: ["@@ -1,1 +1,1 @@", "+test.skip('broken', () => {});"].join("\n"),
  });
  assert.equal(skipped.outcome, "confirmed_weakening");
  assert.equal(skipped.addedSkipOrFocus, true);
});

test("evaluateRenderedVisibilityCheckV1 accepts shared-package labels visible in rendered text", () => {
  const res = evaluateRenderedVisibilityCheckV1({
    requiredLabels: ["Your next shift", "Tool fluency", "Reset practice copy"],
    visibleTexts: [
      "YOUR NEXT SHIFT",
      "RECALL",
      "TOOL FLUENCY",
      "Reset practice copy",
    ],
  });
  assert.equal(res.passed, true);
  assert.deepEqual(res.missingLabels, []);
});

test("validateCompetitiveReceiptFairnessV1 preserves unknown usage, flags missing model IDs, and separates cohorts", () => {
  const audit = validateCompetitiveReceiptFairnessV1([
    {
      attemptId: "a1",
      armId: "teyrin",
      cohortId: "study-a-eae6646",
      configuredModel: "deepseek/deepseek-flash",
      engineVersion: "eae6646",
      judgeSnapshotSha: "abc123",
      rawStrictAccepted: false,
      resolvedModels: ["DeepSeek/deepseek-flash"],
      usage: {
        completionTokens: null,
        promptTokens: null,
        settledCostUsd: 0.19,
      },
    },
    {
      attemptId: "a2",
      armId: "opencode",
      cohortId: "study-a-eae6646",
      configuredModel: "deepseek/deepseek-flash",
      engineVersion: "2.4.4",
      judgeSnapshotSha: "abc123",
      rawStrictAccepted: true,
      resolvedModels: [],
      usage: {
        completionTokens: 88_000,
        promptTokens: 22_000_000,
        settledCostUsd: 0.2,
      },
    },
  ]);
  assert.equal(audit.ok, true);
  assert.equal(audit.rawScoresPreserved, true);
  assert.deepEqual(audit.missingUsageAttempts, ["a1"]);
  assert.deepEqual(audit.missingResolvedModelAttempts, ["a2"]);

  const mixed = validateCompetitiveReceiptFairnessV1([
    {
      attemptId: "m1",
      armId: "opencode",
      cohortId: "study-mixed",
      configuredModel: "deepseek/deepseek-flash",
      engineVersion: "2.4.4",
      judgeSnapshotSha: "abc123",
      rawStrictAccepted: true,
      resolvedModels: ["deepseek-flash"],
      usage: { completionTokens: 10, promptTokens: 100, settledCostUsd: 0.01 },
    },
    {
      attemptId: "m2",
      armId: "opencode",
      cohortId: "study-mixed",
      configuredModel: "deepseek/deepseek-flash",
      engineVersion: "2.5.0",
      judgeSnapshotSha: "abc123",
      rawStrictAccepted: true,
      resolvedModels: ["deepseek-flash"],
      usage: { completionTokens: 10, promptTokens: 100, settledCostUsd: 0.01 },
    },
  ]);
  assert.equal(mixed.cohortSeparated, false);
  assert.equal(mixed.ok, false);
});
