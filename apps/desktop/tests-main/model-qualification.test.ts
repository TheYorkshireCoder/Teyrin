import assert from "node:assert/strict";
import test from "node:test";

import {
  AUTONOMOUS_EVAL_PROBES_V1,
  runBoundedModelEvaluation,
} from "../src/main/autonomous-model-eval.js";
import {
  createDiscoveredModelRecordV1,
  isProductionQualifiedV1,
  rollbackQualificationV1,
  transitionQualificationStageV1,
} from "../src/main/model-qualification.js";
import { ModelScorecardStoreV1 } from "../src/main/model-scorecard.js";

test("enforces full qualification lifecycle guards and immediate rollback", () => {
  let rec = createDiscoveredModelRecordV1({
    modelId: "model-x",
    providerId: "prov-a",
  });
  // Skipping stages directly to production MUST fail.
  const illegal = transitionQualificationStageV1(rec, {
    reason: "Skip ahead",
    to: "production",
  });
  assert.equal(illegal.ok, false);

  rec = transitionQualificationStageV1(rec, {
    capabilities: {
      contextWindowTokens: 128_000,
      permitsDataClassification: true,
      probeTimestamp: "2026-12-19T00:00:00.000Z",
      supportsStructuredOutput: true,
      supportsTools: true,
      supportsVision: false,
    },
    reason: "Probed",
    to: "capability_checked",
  }).record;
  rec = transitionQualificationStageV1(rec, {
    reason: "Eligible",
    to: "eligible",
  }).record;
  rec = transitionQualificationStageV1(rec, {
    reason: "Experiment",
    to: "experimental",
  }).record;
  rec = transitionQualificationStageV1(rec, {
    reason: "Benchmarked",
    to: "benchmarked",
  }).record;

  // Scope violation blocks qualification.
  const badEvidence = transitionQualificationStageV1(rec, {
    evidence: {
      comparablePairedCases: 12,
      evidenceRegime: "native-384k-cache-v1",
      independentlyVerified: true,
      reliabilityPct: 95,
      scopeViolations: 1,
    },
    reason: "Try with violation",
    to: "qualified",
  });
  assert.equal(badEvidence.ok, false);

  rec = transitionQualificationStageV1(rec, {
    evidence: {
      comparablePairedCases: 12,
      costPerVerifiedCompletionUsd: 0.12,
      evidenceRegime: "native-384k-cache-v1",
      independentlyVerified: true,
      reliabilityPct: 92,
      scopeViolations: 0,
    },
    priorProduction: { modelId: "old-model", providerId: "prov-a" },
    reason: "Verified",
    to: "qualified",
  }).record;
  rec = transitionQualificationStageV1(rec, {
    reason: "Promoted",
    to: "production",
  }).record;
  assert.equal(isProductionQualifiedV1(rec, "native-384k-cache-v1"), true);

  const rolled = rollbackQualificationV1(rec, {
    reason: "Post-promotion regression",
  });
  assert.equal(rolled.record.stage, "qualified");
  assert.equal(rolled.restoredTarget?.modelId, "old-model");
  assert.equal(
    isProductionQualifiedV1(rolled.record, "native-384k-cache-v1"),
    false,
  );
});

test("eval probes do not leak verbatim target JSON and single probe throws are isolated", async () => {
  const jsonProbe = AUTONOMOUS_EVAL_PROBES_V1.find(
    (p) => p.id === "structured-json-v1",
  )!;
  const toolProbe = AUTONOMOUS_EVAL_PROBES_V1.find(
    (p) => p.id === "tool-adherence-v1",
  )!;
  assert.equal(jsonProbe.user.includes('{"status":"ok"'), false);
  assert.equal(toolProbe.user.includes('{"tool":"read_file"'), false);

  let saved: Record<string, unknown> | undefined;
  const store = new ModelScorecardStoreV1({
    load: () => saved,
    save: (v) => {
      saved = v;
    },
  });
  let callIndex = 0;
  const run = await runBoundedModelEvaluation({
    candidates: [
      {
        estimatedCostUsd: 0.01,
        hasKnownPricing: true,
        model: {
          completionPerMillionTokens: 0.5,
          contextTokens: 128_000,
          isLocal: false,
          isSubscription: false,
          model: "model-eval-test",
          promptPerMillionTokens: 0.2,
          providerId: "prov-a",
        },
        priorityScore: 1,
      },
    ],
    executeProbe: async (_model, probe) => {
      callIndex += 1;
      if (callIndex === 1) {
        throw new Error("Transient probe error");
      }
      return {
        costUsd: 0.001,
        latencyMs: 250,
        text:
          probe.id === "code-bugfix-v1"
            ? "function countInclusive(start: number, end: number) { return end - start + 1; }"
            : probe.id === "reasoning-constraint-v1"
              ? "C->A->B"
              : '{"tool":"read_file","path":"src/index.ts","startLine":10,"endLine":40}',
      };
    },
    policy: {
      enabled: true,
      maxCycleBudgetUsd: 1,
      maxWeeklyBudgetUsd: 5,
    },
    scorecardStore: store,
    triggeredBy: "owner",
  });
  assert.equal(run.candidatesEvaluated.length, 1);
  assert.equal(run.candidatesEvaluated[0]?.evaluatedProbes, 4);
  assert.equal(run.candidatesEvaluated[0]?.passedProbes, 3);
  assert.equal(run.unknownCostProbes, 1);
});
