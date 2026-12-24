import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  WORKSPACE_FILE_V1_CONTRACT_VERSION,
  type CanonicalScopeV2,
  type WorkspaceFileV1,
} from "@teyrin/contracts";
import { LocalStateStore } from "@teyrin/local-state";

import { WorkspaceFileRepository, workspaceFileContent } from "./index.js";

const scopeA: CanonicalScopeV2 = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_a",
};
const scopeB: CanonicalScopeV2 = { ...scopeA, workspaceId: "workspace_b" };

async function repository(): Promise<{
  close(): void;
  repository: WorkspaceFileRepository;
}> {
  const root = await mkdtemp(join(tmpdir(), "teyrin-workspace-files-"));
  const store = new LocalStateStore({
    databasePath: join(root, "state.db"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "key_1" }),
    },
    profileId: "profile_1",
  });
  return {
    close: () => store.close(),
    repository: new WorkspaceFileRepository(store),
  };
}

function record(scope: CanonicalScopeV2): WorkspaceFileV1 {
  const content = workspaceFileContent(
    Buffer.from("verified file"),
    "text/plain",
    "verified file",
  );
  return {
    classification: "confidential",
    contractVersion: WORKSPACE_FILE_V1_CONTRACT_VERSION,
    conversationId: "conversation_1",
    createdAt: "2026-08-14T06:00:00.000Z",
    destination: "chat_only",
    displayName: "notes.txt",
    extractionStatus: "extracted",
    fileId: "file_1",
    mediaType: "text/plain",
    revision: 1,
    scope,
    sha256: content.sha256,
    sizeBytes: content.sizeBytes,
    status: "ready",
    updatedAt: "2026-08-14T06:00:00.000Z",
  };
}

test("persists encrypted workspace files and lists only safe summaries", async () => {
  const fixture = await repository();
  try {
    const file = record(scopeA);
    const content = workspaceFileContent(
      Buffer.from("verified file"),
      "text/plain",
      "verified file",
    );
    fixture.repository.importFile({ content, file }, "import_1");

    assert.deepEqual(fixture.repository.loadFile(scopeA, file.fileId), {
      content,
      file,
    });
    const summary = fixture.repository.listFiles(scopeA)[0]!;
    assert.equal(summary.displayName, "notes.txt");
    assert.equal("scope" in summary, false);
    assert.equal("classification" in summary, false);
  } finally {
    fixture.close();
  }
});

test("partitions file bytes by exact workspace and tombstones deletion", async () => {
  const fixture = await repository();
  try {
    const file = record(scopeA);
    const content = workspaceFileContent(
      Buffer.from("verified file"),
      "text/plain",
      "verified file",
    );
    fixture.repository.importFile({ content, file }, "import_1");

    assert.equal(fixture.repository.loadFile(scopeB, file.fileId), undefined);
    assert.deepEqual(fixture.repository.listFiles(scopeB), []);
    const tombstone = fixture.repository.deleteFile(scopeA, file.fileId);
    assert.equal(tombstone.status, "deleted");
    assert.equal(fixture.repository.loadFile(scopeA, file.fileId), undefined);
    assert.deepEqual(fixture.repository.listFiles(scopeA), []);
  } finally {
    fixture.close();
  }
});

test("rejects content hash and extraction mismatches", async () => {
  const fixture = await repository();
  try {
    const file = record(scopeA);
    const content = workspaceFileContent(
      Buffer.from("different"),
      "text/plain",
      "different",
    );
    assert.throws(
      () => fixture.repository.importFile({ content, file }, "import_1"),
      /binding/i,
    );
  } finally {
    fixture.close();
  }
});

test("keeps a file's structure and its embeddings per revision and model", async () => {
  const fixture = await repository();
  try {
    const units = [
      { index: 1, kind: "page" as const, label: "Page 1", text: "Opening." },
      { index: 2, kind: "page" as const, label: "Page 2", text: "Revenue." },
    ];
    const content = workspaceFileContent(
      Buffer.from("%PDF-1.4 fixture"),
      "application/pdf",
      units.map((unit) => unit.text).join("\n\n"),
      units,
    );
    const file: WorkspaceFileV1 = {
      ...record(scopeA),
      displayName: "report.pdf",
      extractionSummary: "2 pages",
      mediaType: "application/pdf",
      sha256: content.sha256,
      sizeBytes: content.sizeBytes,
    };
    fixture.repository.importFile({ content, file }, "import_units");
    assert.deepEqual(
      fixture.repository.loadFile(scopeA, file.fileId)?.content.units,
      units,
    );
    assert.equal(
      fixture.repository.listFiles(scopeA)[0]?.extractionSummary,
      "2 pages",
    );

    const vectors = new Float32Array([0.1, 0.2, 0.3, 0.4]);
    const embeddings = {
      chunkIds: ["file_1:page1:0", "file_1:page2:0"],
      dimensions: 2,
      model: "nomic-embed-text:latest",
      vectorsBase64: Buffer.from(vectors.buffer).toString("base64"),
    };
    fixture.repository.saveEmbeddings(scopeA, file.fileId, 1, embeddings);
    // Saving again is a no-op rather than a second copy.
    fixture.repository.saveEmbeddings(scopeA, file.fileId, 1, embeddings);
    assert.deepEqual(
      fixture.repository.loadEmbeddings(
        scopeA,
        file.fileId,
        1,
        "nomic-embed-text:latest",
      ),
      embeddings,
    );
    assert.equal(
      fixture.repository.loadEmbeddings(scopeA, file.fileId, 1, "other-model"),
      undefined,
    );
    assert.throws(
      () =>
        fixture.repository.saveEmbeddings(scopeA, file.fileId, 2, {
          ...embeddings,
          dimensions: 3,
        }),
      /malformed/,
    );
  } finally {
    fixture.close();
  }
});
