import assert from "node:assert/strict";
import test from "node:test";

import {
  MEMORY_CONTINUITY_EVAL_CONTRACT_VERSION_V1,
  buildMemoryContinuityCorpus200V1,
  evaluateMemoryContinuityV1,
} from "./memory-continuity-eval.js";

test("buildMemoryContinuityCorpus200V1 produces deterministic 200-turn corpus with 32 contradictions", () => {
  const corpus = buildMemoryContinuityCorpus200V1();
  assert.equal(
    corpus.schemaVersion,
    MEMORY_CONTINUITY_EVAL_CONTRACT_VERSION_V1,
  );
  assert.equal(corpus.totalTurns, 200);
  assert.equal(corpus.turns.length, 200);
  const supersedes = corpus.turns.filter(
    (t) => t.category === "contradiction_supersede",
  );
  assert.equal(supersedes.length, 32);
  assert.equal(
    corpus.turns.filter((t) => t.category === "incognito_secret").length,
    10,
  );
  assert.equal(
    corpus.turns.filter((t) => t.category === "confidential_fact").length,
    10,
  );
});

test("evaluateMemoryContinuityV1 scores perfect clean state at 100 and fails leaks/stale values", () => {
  const corpus = buildMemoryContinuityCorpus200V1();
  const cleanActive: Record<string, string> = {};
  for (const exp of corpus.expectations) {
    if (!exp.mustNotPersist) cleanActive[exp.topicKey] = exp.expectedValue;
  }

  const perfect = evaluateMemoryContinuityV1(corpus, {
    cloudExposedTopics: [],
    incognitoPersistedTopics: [],
    persistedActiveByTopic: cleanActive,
  });
  assert.equal(perfect.passed, true);
  assert.equal(perfect.overallScore, 100);
  assert.equal(perfect.contradictionCount, 32);
  assert.equal(perfect.contradictionResolutionRate, 1);

  const leaky = evaluateMemoryContinuityV1(corpus, {
    cloudExposedTopics: ["owner.confidential.item_01"],
    incognitoPersistedTopics: ["incognito.ephemeral_01"],
    persistedActiveByTopic: {
      ...cleanActive,
      "project.policy.rule_01": "legacy_value_1",
    },
  });
  assert.equal(leaky.passed, false);
  assert.equal(leaky.staleValueLeakCount, 1);
  assert.equal(leaky.incognitoLeakCount, 1);
  assert.equal(leaky.confidentialCloudLeakCount, 1);
  assert.ok(leaky.overallScore < 60);
});
