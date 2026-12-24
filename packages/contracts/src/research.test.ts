import assert from "node:assert/strict";
import test from "node:test";

import {
  RESEARCH_CONTRACT_VERSION,
  assertResearchLimits,
  assertResearchRequest,
} from "./research.js";
import {
  EVIDENCE_PLAN_V1_CONTRACT_VERSION,
  WEB_RESEARCH_CONSENT_POLICY_VERSION,
  assertEvidencePlanDecisionV1,
  assertResearchEndpointProfileV1,
} from "./evidence-plan.js";

test("research requests reject renderer attempts to add scope or credentials", () => {
  assert.throws(
    () =>
      assertResearchRequest({
        contractVersion: RESEARCH_CONTRACT_VERSION,
        id: "research_1",
        mode: "search",
        providerId: "tavily",
        query: "trusted construction research",
        taskId: "task_1",
        tenantId: "tenant_spoofed",
      }),
    /must not contain tenantId/,
  );
});

test("research request and limits enforce founder-alpha bounds", () => {
  assertResearchRequest({
    contractVersion: RESEARCH_CONTRACT_VERSION,
    id: "research_1",
    mode: "grounded",
    providerId: "perplexity",
    query: "What are the current UK building regulations?",
    taskId: "task_1",
  });
  assert.throws(
    () =>
      assertResearchLimits({
        maxBytes: 8_000_001,
        maxResults: 1,
        timeoutMs: 1,
      }),
    /safety ceilings/,
  );
  assert.throws(
    () => assertResearchLimits({ maxBytes: 1, maxResults: 21, timeoutMs: 1 }),
    /safety ceilings/,
  );
});

test("evidence plans require a main-owned bounded iterative research phase", () => {
  const decision = {
    consentPolicyVersion: WEB_RESEARCH_CONSENT_POLICY_VERSION,
    contractVersion: EVIDENCE_PLAN_V1_CONTRACT_VERSION,
    freshnessHorizonSeconds: 3600,
    limits: {
      maxBytes: 500_000,
      maxCostMilliUsd: 25,
      maxRequests: 4,
      maxResults: 5,
      timeoutMs: 20_000,
    },
    publicWeb: "search",
    queryClassification: "internal",
    argumentsHash: "a".repeat(64),
    reasonCode: "automatic_web_available",
    researchProfileId: "tavily",
    workspace: "none",
  } as const;
  assert.doesNotThrow(() => assertEvidencePlanDecisionV1(decision));
  assert.throws(
    () =>
      assertEvidencePlanDecisionV1({
        ...decision,
        limits: { ...decision.limits, maxRequests: 5 },
      }),
    /approved ceilings/,
  );
  assert.throws(
    () =>
      assertEvidencePlanDecisionV1({
        ...decision,
        argumentsHash: undefined,
      }),
    /requires an arguments hash/,
  );
});

test("research endpoint profiles fix origins, paths and accepted query classifications", () => {
  assert.doesNotThrow(() =>
    assertResearchEndpointProfileV1({
      acceptedQueryClassifications: ["public", "internal"],
      allowedPaths: ["/search"],
      contractVersion: EVIDENCE_PLAN_V1_CONTRACT_VERSION,
      id: "tavily",
      limits: {
        maxBytes: 500_000,
        maxCostMilliUsd: 25,
        maxRequests: 1,
        maxResults: 5,
        timeoutMs: 20_000,
      },
      origin: "https://api.tavily.com/",
      residency: "global",
      zeroRetention: false,
    }),
  );
  assert.throws(() =>
    assertResearchEndpointProfileV1({
      acceptedQueryClassifications: ["confidential"],
      allowedPaths: ["/../admin"],
      contractVersion: EVIDENCE_PLAN_V1_CONTRACT_VERSION,
      id: "unsafe",
      limits: {
        maxBytes: 500_000,
        maxCostMilliUsd: 25,
        maxRequests: 1,
        maxResults: 5,
        timeoutMs: 20_000,
      },
      origin: "http://127.0.0.1:3000/",
      residency: "unknown",
      zeroRetention: false,
    }),
  );
});
