import assert from "node:assert/strict";
import test from "node:test";

import {
  WORKSPACE_FILE_V1_CONTRACT_VERSION,
  assertWorkspaceFileImportRequestV1,
  assertWorkspaceFileSummaryV1,
  assertWorkspaceFileV1,
  workspaceFileSummaryV1,
  type WorkspaceFileV1,
} from "./workspace-file-v1.js";

const file: WorkspaceFileV1 = {
  classification: "confidential",
  contractVersion: WORKSPACE_FILE_V1_CONTRACT_VERSION,
  conversationId: "conversation_1",
  createdAt: "2026-08-14T06:00:00.000Z",
  destination: "chat_only",
  displayName: "evidence.docx",
  extractionStatus: "unsupported",
  fileId: "file_1",
  mediaType:
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  revision: 1,
  scope: { tenantId: "tenant_1", userId: "user_1", workspaceId: "workspace_1" },
  sha256: "a".repeat(64),
  sizeBytes: 512,
  status: "ready",
  updatedAt: "2026-08-14T06:00:00.000Z",
};

test("validates canonical workspace files and safe projections", () => {
  assert.doesNotThrow(() => assertWorkspaceFileV1(file));
  const summary = workspaceFileSummaryV1(file);
  assert.doesNotThrow(() => assertWorkspaceFileSummaryV1(summary));
  assert.equal("scope" in summary, false);
  assert.equal("classification" in summary, false);
  assert.equal(JSON.stringify(summary).includes("tenant_1"), false);
});

test("rejects renderer scope, bytes, paths and invalid destination bindings", () => {
  for (const request of [
    { destination: "chat_only", scope: file.scope },
    {
      bytesBase64: "c2VjcmV0",
      conversationId: "conversation_1",
      destination: "chat_only",
    },
    { conversationId: "conversation_1", destination: "workspace_knowledge" },
  ])
    assert.throws(() => assertWorkspaceFileImportRequestV1(request));

  assert.doesNotThrow(() =>
    assertWorkspaceFileImportRequestV1({ destination: "chat_only" }),
  );

  assert.throws(() =>
    assertWorkspaceFileV1({
      ...file,
      displayName: "C:\\private\\evidence.docx",
    }),
  );
});

test("rejects cross-contract fields and unsupported media", () => {
  assert.throws(() => assertWorkspaceFileV1({ ...file, tenantId: "forged" }));
  assert.throws(() =>
    assertWorkspaceFileV1({ ...file, mediaType: "text/html" }),
  );
  assert.throws(() =>
    assertWorkspaceFileV1({ ...file, sizeBytes: 40_000_000 }),
  );
});
