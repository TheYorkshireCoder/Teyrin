import assert from "node:assert/strict";
import test from "node:test";

import {
  MEMORY_CONTRACT_VERSION,
  assertMemoryQuery,
  assertMemoryWriteRequest,
} from "./memory.js";
import {
  MEMORY_DURABLE_V2_CONTRACT_VERSION,
  assertMemoryDurableSnapshotV2,
} from "./memory-v2.js";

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

test("supports source conversation metadata, cross-project project fact flag, and memory.restored durable events", () => {
  assert.doesNotThrow(() =>
    assertMemoryWriteRequest({
      ...validWrite,
      candidate: {
        ...validWrite.candidate,
        sourceConversationId: "conv_123",
        sourceConversationTitle: "Kitchen planning",
        provenance: [
          {
            ...validWrite.candidate.provenance[0]!,
            sourceConversationId: "conv_123",
            sourceConversationTitle: "Kitchen planning",
          },
        ],
      },
    }),
  );
  assert.throws(
    () =>
      assertMemoryWriteRequest({
        ...validWrite,
        candidate: {
          ...validWrite.candidate,
          sourceConversationId: "../bad",
        },
      }),
    /sourceConversationId/,
  );
  assert.doesNotThrow(() =>
    assertMemoryQuery({
      access,
      allowCrossProjectProjectFacts: true,
      asOf: "2026-08-11T12:00:00.000Z",
      contractVersion: MEMORY_CONTRACT_VERSION,
      limit: 10,
      maxSensitivity: "internal",
      purpose: "assistant_context",
      query: "kitchen",
    }),
  );
  assert.throws(
    () =>
      assertMemoryQuery({
        access,
        allowCrossProjectProjectFacts: "yes",
        asOf: "2026-08-11T12:00:00.000Z",
        contractVersion: MEMORY_CONTRACT_VERSION,
        limit: 10,
        maxSensitivity: "internal",
        purpose: "assistant_context",
        query: "kitchen",
      }),
    /allowCrossProjectProjectFacts/,
  );
  const digest = "a".repeat(64);
  assert.doesNotThrow(() =>
    assertMemoryDurableSnapshotV2({
      contractVersion: MEMORY_DURABLE_V2_CONTRACT_VERSION,
      exportedAt: "2026-08-11T12:00:00.000Z",
      scope: {
        tenantId: "tenant_1",
        userId: "user_1",
        workspaceId: "workspace_1",
      },
      records: [],
      events: [
        {
          contentHash: digest,
          contractVersion: MEMORY_DURABLE_V2_CONTRACT_VERSION,
          eventHash: digest,
          id: "mev_1",
          occurredAt: "2026-08-11T12:00:00.000Z",
          recordId: "mem_1",
          scope: {
            tenantId: "tenant_1",
            userId: "user_1",
            workspaceId: "workspace_1",
          },
          sequence: 1,
          type: "memory.restored",
        },
      ],
    }),
  );
});
