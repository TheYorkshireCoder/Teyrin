import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTEXT_CONTRACT_VERSION,
  assertContextCompileRequest,
  type ContextCompileRequest,
} from "./context.js";

const request: ContextCompileRequest = {
  asOf: "2026-08-11T12:00:00.000Z",
  budgetTokens: 1_000,
  contractVersion: CONTEXT_CONTRACT_VERSION,
  items: [
    {
      content: "Follow the approved task and permission policy.",
      id: "policy_1",
      layer: "system_policy",
      occurredAt: "2026-08-11T11:00:00.000Z",
      provenanceScore: 1,
      relevance: 1,
      required: true,
      scope: {
        tenantId: "tenant_1",
        userId: "user_1",
        workspaceId: "workspace_1",
      },
      sensitivity: "internal",
      sourcePointers: [],
    },
  ],
  rawCandidateTokens: 1_200,
  scope: {
    tenantId: "tenant_1",
    userId: "user_1",
    workspaceId: "workspace_1",
  },
  taskId: "task_1",
};

test("accepts a complete versioned context compile request", () => {
  assert.doesNotThrow(() => assertContextCompileRequest(request));
});

test("rejects unsafe scope, invalid layers, permissions, and scores", () => {
  assert.throws(
    () => assertContextCompileRequest({ ...request, budgetTokens: 10 }),
    /token budget/,
  );
  assert.throws(
    () =>
      assertContextCompileRequest({
        ...request,
        scope: { ...request.scope, tenantId: "../tenant" },
      }),
    /tenantId/,
  );
  assert.throws(
    () =>
      assertContextCompileRequest({
        ...request,
        items: [{ ...request.items[0], layer: "provider_prompt" }],
      }),
    /layer/,
  );
  assert.throws(
    () =>
      assertContextCompileRequest({
        ...request,
        items: [{ ...request.items[0], permissionStatus: "unknown" }],
      }),
    /permission/,
  );
});
