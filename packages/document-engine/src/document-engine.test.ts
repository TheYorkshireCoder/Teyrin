import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
  DOCUMENT_ENGINE_V2_CONTRACT_VERSION,
  type GeneratedArtifactBundleV2,
  type GeneratedDocumentJobRequestV2,
  type ArtifactVerificationReportV1,
  type ArtifactVersionV1,
  type TemplateDefinitionV1,
} from "@teyrin/contracts";
import { LocalStateStore } from "@teyrin/local-state";

import {
  DocumentEngineIntegrityError,
  DocumentEngineRepository,
  DocumentJobQueue,
  DocumentJobQueueError,
  GeneratedArtifactRepositoryV2,
  type ArtifactBundleV1,
  binaryPayload,
  verifyDocumentJobResult,
  verifyGeneratedDocumentJobResultV2,
} from "./index.js";

const scopeA = {
  tenantId: "tenant_a",
  userId: "user_a",
  workspaceId: "workspace_a",
};
const scopeB = {
  tenantId: "tenant_a",
  userId: "user_a",
  workspaceId: "workspace_b",
};
const now = "2026-08-13T21:00:00.000Z";
const keyProvider = {
  getProfileKey: () => ({ key: new Uint8Array(32).fill(7), keyId: "key_a" }),
};
const sha256 = (value: Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");

const artifactBundle = (
  artifactId: string,
  versionId: string,
  taskId = "task_batch",
): ArtifactBundleV1 => {
  const bytes = binaryPayload(
    Buffer.from(`${artifactId} bytes`),
    "application/pdf",
  );
  const preview = binaryPayload(
    Buffer.from(`${artifactId} preview`),
    "image/png",
  );
  const manifestId = `${artifactId}_manifest`;
  const reportId = `${artifactId}_report`;
  return {
    artifact: {
      artifactId,
      contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
      createdAt: now,
      currentVersionId: versionId,
      scope: scopeA,
      status: "ready",
      taskId,
      title: artifactId,
    },
    bytes,
    manifest: {
      artifactId,
      contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
      createdAt: now,
      manifestId,
      scope: scopeA,
      sources: [],
      taskId,
      versionId,
    },
    previews: [preview],
    verification: {
      artifactId,
      checks: [{ code: "structure", status: "passed" }],
      contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
      createdAt: now,
      pageRenders: [
        {
          heightPixels: 1200,
          pageNumber: 1,
          sha256: preview.sha256,
          sizeBytes: preview.sizeBytes,
          widthPixels: 900,
        },
      ],
      reportId,
      scope: scopeA,
      status: "passed",
      toolVersions: [{ tool: "worker", version: "1" }],
      versionId,
    },
    version: {
      artifactId,
      classification: "internal",
      contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
      createdAt: now,
      format: "pdf",
      mediaType: "application/pdf",
      scope: scopeA,
      sha256: bytes.sha256,
      sizeBytes: bytes.sizeBytes,
      sourceManifestId: manifestId,
      status: "ready",
      taskId,
      verificationReportId: reportId,
      versionId,
    },
  };
};

test("persists encrypted templates and keeps them in exact workspace scope", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-document-engine-"));
  const databasePath = join(root, "state.sqlite");
  const store = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "profile_a",
  });
  const repository = new DocumentEngineRepository(store);
  const bytes = binaryPayload(
    Buffer.from("macro-free template"),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  const definition: TemplateDefinitionV1 = {
    approvedAt: now,
    contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
    fields: [
      {
        fieldId: "title",
        kind: "text",
        label: "Title",
        maximumCharacters: 200,
        required: true,
      },
    ],
    name: "Brief",
    protectedParts: [{ partName: "word/styles.xml", sha256: bytes.sha256 }],
    scope: scopeA,
    sourceSha256: bytes.sha256,
    status: "approved",
    templateId: "template_a",
  };
  repository.approveTemplate({ bytes, definition }, "approve_a");
  assert.deepEqual(repository.loadTemplate(scopeA, "template_a"), {
    bytes,
    definition,
  });
  assert.equal(repository.loadTemplate(scopeB, "template_a"), undefined);
  store.close();
  const raw = await readFile(databasePath);
  assert.equal(raw.includes(Buffer.from("macro-free template")), false);
});

test("atomically completes and restores a verified artifact bundle", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-artifact-bundle-"));
  const databasePath = join(root, "state.sqlite");
  const store = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "profile_a",
  });
  const repository = new DocumentEngineRepository(store);
  const pending = {
    artifactId: "artifact_a",
    contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
    createdAt: now,
    scope: scopeA,
    status: "pending" as const,
    taskId: "task_a",
    title: "Project brief",
  };
  repository.createPendingArtifact(pending, "create_a");
  const bytes = binaryPayload(
    Buffer.from("docx bytes"),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  const preview = binaryPayload(Buffer.from("png bytes"), "image/png");
  const version: ArtifactVersionV1 = {
    artifactId: "artifact_a",
    classification: "confidential",
    contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
    createdAt: now,
    format: "docx",
    mediaType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    scope: scopeA,
    sha256: bytes.sha256,
    sizeBytes: bytes.sizeBytes,
    sourceManifestId: "manifest_a",
    status: "ready",
    taskId: "task_a",
    verificationReportId: "report_a",
    versionId: "version_a",
  };
  const verification: ArtifactVerificationReportV1 = {
    artifactId: "artifact_a",
    checks: [
      { code: "structure", status: "passed" },
      { code: "placeholders", status: "passed" },
    ],
    contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
    createdAt: now,
    pageRenders: [
      {
        heightPixels: 1400,
        pageNumber: 1,
        sha256: preview.sha256,
        sizeBytes: preview.sizeBytes,
        widthPixels: 1000,
      },
    ],
    reportId: "report_a",
    scope: scopeA,
    status: "passed",
    toolVersions: [{ tool: "worker", version: "1" }],
    versionId: "version_a",
  };
  const ready = {
    ...pending,
    currentVersionId: "version_a",
    status: "ready" as const,
  };
  const manifest = {
    artifactId: "artifact_a",
    contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
    createdAt: now,
    manifestId: "manifest_a",
    scope: scopeA,
    sources: [],
    taskId: "task_a",
    versionId: "version_a",
  };
  repository.completeArtifact(
    {
      artifact: ready,
      bytes,
      manifest,
      previews: [preview],
      verification,
      version,
    },
    "complete_a",
  );
  assert.equal(
    repository.loadArtifact(scopeA, "artifact_a")?.bytes.sha256,
    bytes.sha256,
  );
  assert.equal(repository.loadArtifact(scopeB, "artifact_a"), undefined);
  assert.deepEqual(
    repository.listArtifacts(scopeA).map((entry) => entry.artifactId),
    ["artifact_a"],
  );
  store.close();
  const restoredStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "profile_a",
  });
  assert.equal(
    new DocumentEngineRepository(restoredStore).loadArtifact(
      scopeA,
      "artifact_a",
    )?.verification.status,
    "passed",
  );
  restoredStore.close();
});

test("rejects mismatched bundles, changed idempotency and forged worker output", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-document-denial-"));
  const store = new LocalStateStore({
    databasePath: join(root, "state.sqlite"),
    keyProvider,
    profileId: "profile_a",
  });
  const repository = new DocumentEngineRepository(store);
  const pending = {
    artifactId: "artifact_a",
    contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
    createdAt: now,
    scope: scopeA,
    status: "pending" as const,
    taskId: "task_a",
    title: "One",
  };
  repository.createPendingArtifact(pending, "create_a");
  assert.throws(
    () =>
      repository.createPendingArtifact(
        { ...pending, title: "Changed" },
        "create_a",
      ),
    /modified input/,
  );
  const request = {
    artifactId: "artifact_a",
    contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
    fieldValues: [{ fieldId: "title", value: "One" }],
    idempotencyKey: "job_a",
    inputBytesBase64: Buffer.from("template").toString("base64"),
    limits: {
      maximumExpandedBytes: 1024,
      maximumInputBytes: 1024,
      maximumOutputBytes: 1024,
      maximumPages: 2,
      timeoutMs: 1000,
    },
    recipe: "docx.map-render-v1" as const,
    scope: scopeA,
    taskId: "task_a",
    templateDefinition: {
      approvedAt: now,
      contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
      fields: [
        {
          fieldId: "title",
          kind: "text" as const,
          label: "Title",
          maximumCharacters: 200,
          required: true,
        },
      ],
      name: "Brief",
      protectedParts: [
        { partName: "word/styles.xml", sha256: sha256(Buffer.from("styles")) },
      ],
      scope: scopeA,
      sourceSha256: sha256(Buffer.from("template")),
      status: "approved" as const,
      templateId: "template_a",
    },
    templateId: "template_a",
    versionId: "version_a",
  };
  const output = binaryPayload(
    Buffer.from("docx"),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  assert.throws(
    () =>
      verifyDocumentJobResult(request, {
        artifactId: "artifact_a",
        contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
        outputs: [
          { ...output, logicalName: "document.docx", role: "document" },
          {
            ...output,
            logicalName: "document.pdf",
            mediaType: "application/pdf",
            role: "pdf",
          },
          {
            ...output,
            logicalName: "page-1.png",
            mediaType: "image/png",
            role: "preview",
            sha256: "0".repeat(64),
          },
        ],
        recipe: "docx.map-render-v1",
        status: "completed",
        toolVersions: [{ tool: "worker", version: "1" }],
        versionId: "version_a",
      }),
    DocumentEngineIntegrityError,
  );
  store.close();
});

test("atomically completes a multi-format artifact batch and binds replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-artifact-batch-"));
  const store = new LocalStateStore({
    databasePath: join(root, "state.sqlite"),
    keyProvider,
    profileId: "profile_a",
  });
  const repository = new DocumentEngineRepository(store);
  const bundles = [
    artifactBundle("artifact_docx", "version_docx"),
    artifactBundle("artifact_pdf", "version_pdf"),
  ] as const;

  assert.equal(repository.completeArtifactBatch(bundles, "batch_a").length, 2);
  assert.deepEqual(
    repository
      .listArtifacts(scopeA)
      .map((entry) => entry.artifactId)
      .sort(),
    ["artifact_docx", "artifact_pdf"],
  );
  assert.equal(repository.completeArtifactBatch(bundles, "batch_a").length, 2);
  assert.throws(
    () =>
      repository.completeArtifactBatch(
        [
          bundles[0],
          {
            ...bundles[1],
            artifact: { ...bundles[1].artifact, title: "Changed title" },
          },
        ],
        "batch_a",
      ),
    /modified content/,
  );
  assert.equal(repository.listArtifacts(scopeA).length, 2);
  store.close();
});

test("rejects invalid artifact batches without leaving partial state", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-artifact-batch-denial-"));
  const store = new LocalStateStore({
    databasePath: join(root, "state.sqlite"),
    keyProvider,
    profileId: "profile_a",
  });
  const repository = new DocumentEngineRepository(store);
  const first = artifactBundle("artifact_a", "version_a");
  const foreign = artifactBundle("artifact_b", "version_b");
  const crossScope = {
    ...foreign,
    artifact: { ...foreign.artifact, scope: scopeB },
    bytes: foreign.bytes,
    manifest: { ...foreign.manifest, scope: scopeB },
    verification: { ...foreign.verification, scope: scopeB },
    version: { ...foreign.version, scope: scopeB },
  };

  assert.throws(
    () => repository.completeArtifactBatch([first, crossScope], "batch_cross"),
    /one canonical scope and task/,
  );
  assert.deepEqual(repository.listArtifacts(scopeA), []);
  assert.deepEqual(repository.listArtifacts(scopeB), []);
  store.close();
});

test("persists generated Office artifacts with exact scope and bound replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-generated-artifact-"));
  const store = new LocalStateStore({
    databasePath: join(root, "state.sqlite"),
    keyProvider,
    profileId: "profile_a",
  });
  const repository = new GeneratedArtifactRepositoryV2(store);
  const workbook = Buffer.from("verified-xlsx-fixture");
  const preview = Buffer.from("verified-png-fixture");
  const output = {
    bytesBase64: workbook.toString("base64"),
    logicalName: "plan.xlsx",
    mediaType:
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" as const,
    role: "document" as const,
    sha256: sha256(workbook),
    sizeBytes: workbook.byteLength,
  };
  const previewOutput = {
    bytesBase64: preview.toString("base64"),
    logicalName: "page-1.png",
    mediaType: "image/png" as const,
    role: "preview" as const,
    sha256: sha256(preview),
    sizeBytes: preview.byteLength,
  };
  const bundle: GeneratedArtifactBundleV2 = {
    artifact: {
      artifactId: "generated_a",
      contractVersion: DOCUMENT_ENGINE_V2_CONTRACT_VERSION,
      createdAt: now,
      scope: scopeA,
      status: "ready",
      taskId: "task_generated",
      title: "Cost plan",
    },
    bytes: output,
    classification: "internal",
    contractVersion: DOCUMENT_ENGINE_V2_CONTRACT_VERSION,
    format: "xlsx",
    previews: [previewOutput],
    sourceHashes: [sha256(Buffer.from("source"))],
    verification: {
      checks: [{ code: "structure_valid", status: "passed" }],
      createdAt: now,
      status: "passed",
      toolVersions: [{ tool: "libreoffice", version: "24" }],
    },
    versionId: "generated_version_a",
  };
  repository.completeArtifact(bundle, "generated_idempotency_a");
  assert.deepEqual(repository.loadArtifact(scopeA, "generated_a"), bundle);
  assert.equal(repository.loadArtifact(scopeB, "generated_a"), undefined);
  assert.equal(repository.listArtifacts(scopeA)[0]?.format, "xlsx");
  repository.completeArtifact(bundle, "generated_idempotency_a");
  assert.throws(
    () =>
      repository.completeArtifact(
        {
          ...bundle,
          artifact: { ...bundle.artifact, title: "Changed" },
        },
        "generated_idempotency_a",
      ),
    /modified content/,
  );
  store.close();
});

test("verifies generated Office worker binding, bytes and recipe media", () => {
  const bytes = Buffer.from("verified-pptx");
  const pdf = Buffer.from("verified-pdf");
  const preview = Buffer.from("verified-preview");
  const request: GeneratedDocumentJobRequestV2 = {
    artifactId: "generated_presentation",
    content: {
      kind: "presentation",
      slides: [{ bullets: ["One"], title: "Overview" }],
      title: "Board update",
    },
    contractVersion: DOCUMENT_ENGINE_V2_CONTRACT_VERSION,
    idempotencyKey: "generated_job_a",
    limits: {
      maximumExpandedBytes: 1_024,
      maximumInputBytes: 1_024,
      maximumOutputBytes: 1_024,
      maximumPages: 2,
      timeoutMs: 5_000,
    },
    recipe: "pptx.create-render-v2",
    scope: scopeA,
    taskId: "task_generated",
    versionId: "generated_version",
  };
  const result = {
    artifactId: request.artifactId,
    contractVersion: DOCUMENT_ENGINE_V2_CONTRACT_VERSION,
    outputs: [
      {
        bytesBase64: bytes.toString("base64"),
        logicalName: "presentation.pptx",
        mediaType:
          "application/vnd.openxmlformats-officedocument.presentationml.presentation" as const,
        role: "document" as const,
        sha256: sha256(bytes),
        sizeBytes: bytes.byteLength,
      },
      {
        bytesBase64: pdf.toString("base64"),
        logicalName: "presentation.pdf",
        mediaType: "application/pdf" as const,
        role: "pdf" as const,
        sha256: sha256(pdf),
        sizeBytes: pdf.byteLength,
      },
      {
        bytesBase64: preview.toString("base64"),
        logicalName: "page-1.png",
        mediaType: "image/png" as const,
        role: "preview" as const,
        sha256: sha256(preview),
        sizeBytes: preview.byteLength,
      },
    ],
    recipe: request.recipe,
    status: "completed" as const,
    toolVersions: [{ tool: "document-worker", version: "1.1.0" }],
    versionId: request.versionId,
  };
  assert.equal(verifyGeneratedDocumentJobResultV2(request, result), result);
  assert.throws(
    () =>
      verifyGeneratedDocumentJobResultV2(request, {
        ...result,
        outputs: [
          { ...result.outputs[0], sha256: "0".repeat(64) },
          ...result.outputs.slice(1),
        ],
      }),
    DocumentEngineIntegrityError,
  );
});

test("DocumentJobQueue runs up to 2 jobs concurrently, queues FIFO up to 10, and dequeues aborted waiting jobs", async () => {
  const queue = new DocumentJobQueue({ maxConcurrency: 2, maxQueued: 10 });
  const deferred = () => {
    let resolve!: (value: string) => void;
    const promise = new Promise<string>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  const started: string[] = [];
  const slotsSeen: number[] = [];
  const gates = Array.from({ length: 5 }, () => deferred());

  const runJob = (id: string, gateIndex: number, signal?: AbortSignal) =>
    queue.enqueue(
      async (slot) => {
        started.push(id);
        slotsSeen.push(slot);
        return await gates[gateIndex]!.promise;
      },
      { ...(signal ? { signal } : {}) },
    );

  // Start 2 concurrent jobs (occupy both slots)
  const j1 = runJob("j1", 0);
  const j2 = runJob("j2", 1);
  assert.deepEqual(started, ["j1", "j2"]);
  assert.deepEqual(slotsSeen.sort(), [0, 1]);
  assert.deepEqual(queue.stats, {
    active: 2,
    maxConcurrency: 2,
    maxQueued: 10,
    queued: 0,
  });

  // Queue j3, j4 (will be aborted), and j5
  const abort4 = new AbortController();
  const j3 = runJob("j3", 2);
  const j4 = runJob("j4", 3, abort4.signal);
  const j5 = runJob("j5", 4);
  assert.equal(queue.stats.queued, 3);
  assert.deepEqual(started, ["j1", "j2"]);

  // Abort j4 while it is waiting in the FIFO queue
  abort4.abort();
  await assert.rejects(
    j4,
    (error: unknown) =>
      error instanceof DocumentJobQueueError && error.code === "aborted",
  );
  assert.equal(queue.stats.queued, 2);

  // Finish j1 -> j3 should start immediately (FIFO, skipping aborted j4)
  gates[0]!.resolve("r1");
  assert.equal(await j1, "r1");
  assert.deepEqual(started, ["j1", "j2", "j3"]);

  // Finish j2 -> j5 should start immediately
  gates[1]!.resolve("r2");
  assert.equal(await j2, "r2");
  assert.deepEqual(started, ["j1", "j2", "j3", "j5"]);

  gates[2]!.resolve("r3");
  gates[4]!.resolve("r5");
  assert.equal(await j3, "r3");
  assert.equal(await j5, "r5");
  assert.deepEqual(queue.stats, {
    active: 0,
    maxConcurrency: 2,
    maxQueued: 10,
    queued: 0,
  });

  // Verify bounded queue capacity: 2 active + 10 queued accepted, 13th rejected
  const block = deferred();
  const pending: Promise<string>[] = [];
  for (let i = 0; i < 12; i++) {
    pending.push(queue.enqueue(() => block.promise));
  }
  assert.equal(queue.stats.active, 2);
  assert.equal(queue.stats.queued, 10);
  await assert.rejects(
    queue.enqueue(() => block.promise),
    (error: unknown) =>
      error instanceof DocumentJobQueueError && error.code === "queue_full",
  );
  block.resolve("done");
  await Promise.all(pending);

  // Pre-aborted signal rejects immediately
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    queue.enqueue(async () => "never", { signal: preAborted.signal }),
    (error: unknown) =>
      error instanceof DocumentJobQueueError && error.code === "aborted",
  );

  queue.close();
  await assert.rejects(
    queue.enqueue(async () => "never"),
    (error: unknown) =>
      error instanceof DocumentJobQueueError && error.code === "closed",
  );
});
