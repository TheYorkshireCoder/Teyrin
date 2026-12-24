import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  PUBLIC_EVIDENCE_RECEIPT_V1_CONTRACT_VERSION,
  assertPublicEvidenceReceiptEventV1,
  assertPublicEvidenceReceiptSourceV1,
} from "./public-evidence-receipt-v1.js";

const scope = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
};
const locator = {
  checksum: "a".repeat(64),
  displayLocator: "https://example.com/report",
  kind: "public_web" as const,
  sourceId: "web_source_1",
  versionId: "web_version_1",
};
const source = {
  citationClass: "search" as const,
  locator,
  permissionStatus: "active" as const,
  title: "Example report",
};

test("accepts a bounded active search receipt event", () => {
  assertPublicEvidenceReceiptSourceV1(source);
  assertPublicEvidenceReceiptEventV1({
    contractVersion: PUBLIC_EVIDENCE_RECEIPT_V1_CONTRACT_VERSION,
    conversationId: "conversation_1",
    eventHash: "b".repeat(64),
    id: "public_evidence_event_1",
    occurredAt: "2026-09-13T10:00:00.000Z",
    parentChatAttemptId: "attempt_1",
    parentChatRunId: "run_1",
    payload: {
      evidenceManifestHash: "c".repeat(64),
      kind: "evidence.recorded",
      resultClassification: "public",
      sources: [source],
    },
    previousHash: "d".repeat(64),
    receiptRunId: "public_evidence_receipt_1",
    scope,
    sequence: 2,
    state: "evidence_recorded",
    taskId: "task_1",
    type: "evidence.recorded",
  });
});

test("rejects inactive, private and non-public-HTTPS receipt sources", () => {
  assert.throws(
    () =>
      assertPublicEvidenceReceiptSourceV1({
        ...source,
        permissionStatus: "revoked",
      }),
    /must be active/,
  );
  assert.throws(
    () =>
      assertPublicEvidenceReceiptSourceV1({
        ...source,
        citationClass: "private",
      }),
    /citation class/,
  );
  assert.throws(
    () =>
      assertPublicEvidenceReceiptSourceV1({
        ...source,
        locator: {
          ...locator,
          displayLocator: "https://127.0.0.1/report",
        },
      }),
    /not public HTTPS/,
  );
  for (const displayLocator of [
    "https://[::ffff:127.0.0.1]/admin",
    "https://[::ffff:10.0.0.1]/admin",
    "https://[ff02::1]/admin",
    "https://[2001:db8::1]/admin",
    "https://[64:ff9b::7f00:1]/admin",
    "https://100.64.0.1/admin",
    "https://224.0.0.1/admin",
    "https://localhost./admin",
    "https://source.local./admin",
  ]) {
    assert.throws(
      () =>
        assertPublicEvidenceReceiptSourceV1({
          ...source,
          locator: { ...locator, displayLocator },
        }),
      /not public HTTPS/,
    );
  }
  assert.doesNotThrow(() =>
    assertPublicEvidenceReceiptSourceV1({
      ...source,
      locator: { ...locator, displayLocator: "https://fcc.gov/report" },
    }),
  );
});

test("publishes the separate rollback-safe receipt schema", () => {
  const schema = JSON.parse(
    readFileSync(
      new URL(
        "../schemas/public-evidence-receipt-v1.schema.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as { $id?: string; properties?: { contractVersion?: { const?: string } } };
  assert.equal(
    schema.$id,
    "https://teyrin.local/contracts/public-evidence-receipt/2026-09-13",
  );
  assert.equal(schema.properties?.contractVersion?.const, "2026-09-13");
});
