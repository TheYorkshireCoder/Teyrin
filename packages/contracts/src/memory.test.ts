import assert from "node:assert/strict";
import test from "node:test";

import {
  MEMORY_CONTRACT_VERSION,
  assertMemoryQuery,
  assertMemoryWriteRequest,
} from "./memory.js";

const access = {
  teamIds: [],
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
};

const validWrite = {
  access,
  candidate: {
    category: "preference",
    confidence: 1,
    createdBy: "user",
    naturalLanguage: "Use metric units",
    object: { units: "metric" },
    observedAt: "2026-08-11T12:00:00.000Z",
    predicate: "user.units",
    provenance: [
      {
        evidenceId: "message_1",
        observedAt: "2026-08-11T12:00:00.000Z",
        sourceType: "user_statement",
        trust: "explicit_user",
      },
    ],
    scope: {
      ownerUserId: "user_1",
      scopeId: "user_1",
      type: "user_private",
    },
    sensitivity: "internal",
  },
  contractVersion: MEMORY_CONTRACT_VERSION,
  mode: "explicit_remember",
};

test("accepts a complete versioned memory write and query", () => {
  assert.doesNotThrow(() => assertMemoryWriteRequest(validWrite));
  assert.doesNotThrow(() =>
    assertMemoryQuery({
      access,
      asOf: "2026-08-11T12:00:00.000Z",
      contractVersion: MEMORY_CONTRACT_VERSION,
      limit: 10,
      maxSensitivity: "internal",
      purpose: "assistant_context",
      query: "units",
    }),
  );
});

test("rejects malformed scope, provenance, classification, and JSON", () => {
  assert.throws(
    () =>
      assertMemoryWriteRequest({
        ...validWrite,
        candidate: { ...validWrite.candidate, sensitivity: "secret" },
      }),
    /sensitivity/,
  );
  assert.throws(
    () =>
      assertMemoryWriteRequest({
        ...validWrite,
        candidate: {
          ...validWrite.candidate,
          scope: { scopeId: "user_1", type: "user_private" },
        },
      }),
    /Private memory scopes/,
  );
  assert.throws(
    () =>
      assertMemoryWriteRequest({
        ...validWrite,
        candidate: { ...validWrite.candidate, provenance: [] },
      }),
    /provenance/,
  );
  assert.throws(
    () =>
      assertMemoryWriteRequest({
        ...validWrite,
        candidate: { ...validWrite.candidate, object: undefined },
      }),
    /JSON/,
  );
});
