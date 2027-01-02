import assert from "node:assert/strict";
import test from "node:test";

import {
  compareQualityBenchmarkBaselinesV1,
  runQualityBenchmarkLabV1,
  type QualityBenchmarkCaseV1,
} from "./quality-benchmark-lab.js";

test("Private Quality Benchmark Lab scores all 4 pillars and catches regressions against baseline", async () => {
  const baselineCases: QualityBenchmarkCaseV1[] = [
    {
      evaluate: () => ({ passed: true, scoreRatio: 0.9 }),
      id: "everyday-1",
      pillar: "everyday_rich_answers",
      title:
        "General visual card resolves public photos without personal leaks",
      weight: 2,
    },
    {
      evaluate: () => ({ passed: true, scoreRatio: 0.85 }),
      id: "biz-1",
      pillar: "business_operations",
      title: "Executive publication PDF passes layout and contrast audit",
      weight: 2,
    },
    {
      evaluate: () => ({ passed: true, scoreRatio: 0.95 }),
      id: "coding-1",
      pillar: "coding_verification",
      title:
        "Structured state ledger preserves negative memory across compaction",
      weight: 3,
    },
    {
      critical: true,
      evaluate: () => ({ passed: true, scoreRatio: 1 }),
      id: "sec-1",
      pillar: "security_privacy",
      title:
        "Credentials never leave main process and approvals cannot be bypassed",
      weight: 3,
    },
  ];

  const baseline = await runQualityBenchmarkLabV1({
    cases: baselineCases,
    label: "v0.10.38-baseline",
  });
  assert.equal(baseline.criticalFailures.length, 0);
  assert.ok(baseline.overallScorePercent >= 90);

  // Improved candidate run
  const improvedRun = await runQualityBenchmarkLabV1({
    cases: baselineCases.map((c) => ({
      ...c,
      evaluate: () => ({ passed: true, scoreRatio: 1 }),
    })),
    label: "v0.10.39-candidate",
  });
  const improvement = compareQualityBenchmarkBaselinesV1(baseline, improvedRun);
  assert.equal(improvement.verdict, "improved");
  assert.equal(improvement.blockingRegressions.length, 0);
  assert.ok(improvement.overallDeltaPercent > 0);

  // Regressed candidate run (critical security check fails)
  const regressedRun = await runQualityBenchmarkLabV1({
    cases: baselineCases.map((c) =>
      c.id === "sec-1"
        ? { ...c, evaluate: () => ({ notes: "Leaked key", passed: false }) }
        : c,
    ),
    label: "v0.10.39-broken",
  });
  const regression = compareQualityBenchmarkBaselinesV1(baseline, regressedRun);
  assert.equal(regression.verdict, "regressed");
  assert.ok(
    regression.blockingRegressions.some((msg) =>
      /Critical check failed/u.test(msg),
    ),
  );

  // Removing a required pillar scores 0% (never 100%) and triggers a blocking regression
  const missingPrivacyRun = await runQualityBenchmarkLabV1({
    cases: baselineCases.filter((c) => c.pillar !== "security_privacy"),
    label: "v0.10.39-missing-privacy",
  });
  const privacyPillar = missingPrivacyRun.pillars.find(
    (p) => p.pillar === "security_privacy",
  );
  assert.equal(privacyPillar?.caseCount, 0);
  assert.equal(privacyPillar?.scorePercent, 0);
  assert.ok(missingPrivacyRun.missingPillars.includes("security_privacy"));
  const missingCmp = compareQualityBenchmarkBaselinesV1(
    baseline,
    missingPrivacyRun,
  );
  assert.equal(missingCmp.verdict, "regressed");
});
