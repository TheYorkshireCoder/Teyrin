import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DocumentEngineRepository } from "@teyrin/document-engine";
import { LocalStateStore } from "@teyrin/local-state";

import { documentTools } from "../src/main/chat-tools.js";
import {
  buildPreviewImageBlocks,
  DocumentAuthoring,
  VISUAL_INSPECTION_CUE,
} from "../src/main/document-authoring.js";
import {
  DesktopDocumentRuntime,
  assertProjectBriefInput,
  createBundle,
} from "../src/main/document-runtime.js";
import {
  projectBriefTemplateBytes,
  projectBriefTemplateDefinition,
} from "../src/main/document-template.js";

const scope = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
};

test("document intent accepts typed content only and rejects renderer authority", () => {
  assert.doesNotThrow(() =>
    assertProjectBriefInput({
      nextSteps: "Confirm the delivery date.",
      overview: "A concise verified project brief.",
      priorities: ["Safety", "Programme"],
      title: "Project North",
    }),
  );
  assert.throws(
    () =>
      assertProjectBriefInput({
        nextSteps: "Confirm",
        outputPath: "C:\\forged.docx",
        overview: "Brief",
        priorities: ["Safety"],
        title: "Project North",
      }),
    /unsupported fields/,
  );
  assert.throws(
    () =>
      assertProjectBriefInput({
        nextSteps: "Confirm",
        overview: "Brief",
        priorities: ["Safety"],
        scope,
        title: "Project North",
      }),
    /unsupported fields/,
  );
});

test("embedded project brief template remains approved and hash-bound", () => {
  const bytes = projectBriefTemplateBytes();
  const definition = projectBriefTemplateDefinition(scope);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    definition.sourceSha256,
  );
  assert.deepEqual(
    definition.fields.map((field) => field.fieldId),
    ["project_name", "overview", "priorities", "next_steps"],
  );
  assert.equal(definition.protectedParts.length, 3);
});

test("verified output becomes a scoped artifact bundle with page dimensions", () => {
  const documentBytes = Buffer.from("verified-docx-fixture", "utf8");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=",
    "base64",
  );
  const bundle = createBundle({
    artifactId: "artifact_1",
    classification: "internal",
    createdAt: "2026-08-13T20:00:00.000Z",
    format: "docx",
    mediaType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    output: {
      bytesBase64: documentBytes.toString("base64"),
      logicalName: "project-brief.docx",
      mediaType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      role: "document",
      sha256: createHash("sha256").update(documentBytes).digest("hex"),
      sizeBytes: documentBytes.byteLength,
    },
    previews: [
      {
        bytesBase64: png.toString("base64"),
        logicalName: "page-1.png",
        mediaType: "image/png",
        role: "preview",
        sha256: createHash("sha256").update(png).digest("hex"),
        sizeBytes: png.byteLength,
      },
    ],
    scope,
    sources: [],
    taskId: "task_1",
    templateId: "teyrin_project_brief_v1",
    title: "Project North",
    toolVersions: [{ tool: "libreoffice-writer", version: "24.2.7" }],
    versionId: "version_1",
  });
  assert.equal(bundle.artifact.scope.workspaceId, "workspace_1");
  assert.equal(bundle.verification.status, "passed");
  assert.deepEqual(bundle.verification.pageRenders[0], {
    heightPixels: 1,
    pageNumber: 1,
    sha256: createHash("sha256").update(png).digest("hex"),
    sizeBytes: png.byteLength,
    widthPixels: 1,
  });
});

test("restores and acts on only the exact verified artifact version and task", async () => {
  const documentBytes = Buffer.from("verified-docx-fixture", "utf8");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=",
    "base64",
  );
  const bundle = createBundle({
    artifactId: "artifact_exact",
    classification: "internal",
    createdAt: "2026-09-12T12:00:00.000Z",
    format: "docx",
    mediaType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    output: {
      bytesBase64: documentBytes.toString("base64"),
      logicalName: "exact.docx",
      mediaType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      role: "document",
      sha256: createHash("sha256").update(documentBytes).digest("hex"),
      sizeBytes: documentBytes.byteLength,
    },
    previews: [
      {
        bytesBase64: png.toString("base64"),
        logicalName: "page-1.png",
        mediaType: "image/png",
        role: "preview",
        sha256: createHash("sha256").update(png).digest("hex"),
        sizeBytes: png.byteLength,
      },
    ],
    scope,
    sources: [],
    taskId: "task_exact",
    title: "Exact artifact",
    toolVersions: [{ tool: "libreoffice-writer", version: "24.2.7" }],
    versionId: "version_exact",
  });
  const Runtime = DesktopDocumentRuntime as unknown as new (
    options: unknown,
  ) => DesktopDocumentRuntime;
  const runtime = new Runtime({
    generatedRepository: {
      listArtifacts: () => [],
      loadArtifact: () => undefined,
    },
    previewDirectory: "unused",
    repository: {
      approveTemplate: () => undefined,
      listArtifacts: () => [bundle.artifact],
      loadArtifact: (_scope: unknown, artifactId: string) =>
        artifactId === bundle.artifact.artifactId ? bundle : undefined,
    },
    session: {
      authenticatedAt: "2026-09-12T12:00:00.000Z",
      capabilities: ["artifact.create", "artifact.read"],
      contractVersion: "2026-08-13",
      deviceId: "device_1",
      expiresAt: "2099-09-12T12:00:00.000Z",
      processInstanceId: "process_1",
      sessionId: "session_1",
      scope,
      transport: "electron-ipc",
    },
    taskEvents: { append: async () => undefined },
    worker: { execute: async () => ({ outputs: [] }), stop: () => undefined },
  });
  const locator = {
    artifactId: "artifact_exact",
    contentHash: bundle.version.sha256,
    taskId: "task_exact",
    versionId: "version_exact",
  };
  assert.equal(runtime.artifactsForLocators([locator]).length, 1);
  assert.equal(
    runtime.artifactsForLocators([{ ...locator, contentHash: "f".repeat(64) }])
      .length,
    0,
  );
  assert.equal(
    runtime.artifactsForLocators([{ ...locator, taskId: "task_other" }]).length,
    0,
  );
  assert.equal(
    runtime.artifactsForLocators([{ ...locator, versionId: "version_other" }])
      .length,
    0,
  );
  await assert.rejects(
    runtime.openArtifact({
      artifactId: "artifact_exact",
      versionId: "version_other",
    }),
    /unavailable/,
  );
  await assert.rejects(
    runtime.openArtifact({
      artifactId: "artifact_exact",
      forged: true,
      versionId: "version_exact",
    }),
    /identity is invalid/,
  );
});

test("worker failure records a terminal tool failure before the task fails", async () => {
  const events: Array<{
    readonly payload: { readonly kind: string };
    readonly type: string;
  }> = [];
  const Runtime = DesktopDocumentRuntime as unknown as new (
    options: unknown,
  ) => DesktopDocumentRuntime;
  const runtime = new Runtime({
    previewDirectory: "unused",
    repository: { approveTemplate: () => undefined },
    session: {
      authenticatedAt: "2026-08-13T20:00:00.000Z",
      capabilities: ["artifact.create", "artifact.read"],
      contractVersion: "2026-08-13",
      deviceId: "device_1",
      expiresAt: "2099-08-13T20:00:00.000Z",
      processInstanceId: "process_1",
      sessionId: "session_1",
      scope,
      transport: "electron-ipc",
    },
    taskEvents: {
      append: async (_session: unknown, input: (typeof events)[number]) => {
        events.push(input);
      },
    },
    worker: {
      execute: async () => {
        throw new Error("synthetic worker denial");
      },
      stop: () => undefined,
    },
  });

  await assert.rejects(
    runtime.createProjectBrief({
      nextSteps: "Confirm the approved issue plan.",
      overview: "Verify the failure lifecycle.",
      priorities: ["Auditability"],
      title: "Failure fixture",
    }),
    /synthetic worker denial/,
  );
  assert.deepEqual(
    events.map((event) => [event.type, event.payload.kind]),
    [
      ["task.created", "task.created"],
      ["tool.started", "tool.started"],
      ["tool.failed", "tool.failed"],
      ["task.failed", "task.failed"],
    ],
  );
});

const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=",
  "base64",
);

test("DesktopDocumentRuntime queues concurrent office renders across 2 worker slots and dequeues aborted waiters", async () => {
  const saved = new Map<string, unknown>();
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const gates = [deferred(), deferred(), deferred()];
  const startedOrder: string[] = [];
  let inFlight = 0;
  let peakInFlight = 0;

  const makeWorker = (slotName: string) => ({
    execute: async (job: {
      readonly artifactId: string;
      readonly inputBytesBase64: string;
      readonly versionId: string;
    }) => {
      const idx = startedOrder.length;
      startedOrder.push(`${slotName}:${idx}`);
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        await gates[idx]?.promise;
      } finally {
        inFlight -= 1;
      }
      const input = Buffer.from(job.inputBytesBase64, "base64");
      return {
        artifactId: job.artifactId,
        contractVersion: "2026-10-22",
        inputSha256: createHash("sha256").update(input).digest("hex"),
        outputs: [
          {
            bytesBase64: VALID_PNG.toString("base64"),
            logicalName: "preview-001.png",
            mediaType: "image/png",
            role: "preview",
            sha256: createHash("sha256").update(VALID_PNG).digest("hex"),
            sizeBytes: VALID_PNG.byteLength,
          },
        ],
        recipe: "office.render-v3",
        status: "completed",
        toolVersions: [{ tool: "libreoffice", version: "24.2" }],
        versionId: job.versionId,
      };
    },
    stop: () => undefined,
  });

  const Runtime = DesktopDocumentRuntime as unknown as new (
    options: unknown,
  ) => DesktopDocumentRuntime;
  const runtime = new Runtime({
    generatedRepository: {
      completeArtifact: (bundle: {
        readonly artifact: { readonly artifactId: string };
      }) => {
        saved.set(bundle.artifact.artifactId, bundle);
        return bundle;
      },
      listArtifacts: () => [],
      loadArtifact: (_scope: unknown, id: string) => saved.get(id),
    },
    previewDirectory: "unused",
    repository: { listArtifacts: () => [], loadArtifact: () => undefined },
    session: {
      authenticatedAt: "2026-10-22T12:00:00.000Z",
      capabilities: ["artifact.create", "artifact.read"],
      contractVersion: "2026-08-13",
      deviceId: "device_1",
      expiresAt: "2099-10-22T12:00:00.000Z",
      processInstanceId: "process_1",
      scope,
      sessionId: "session_1",
      transport: "electron-ipc",
    },
    taskEvents: { append: async () => undefined },
    workers: [makeWorker("w0"), makeWorker("w1")],
  });

  const submit = (title: string, signal?: AbortSignal) =>
    runtime.createOfficeArtifact(
      { bytes: Buffer.from(`doc-${title}`), format: "docx", title },
      {
        classification: "confidential",
        lifecycle: {
          externallyOwnedLifecycle: true,
          requestId: `req_${title}`,
          taskId: "task_queue",
        },
        ...(signal ? { signal } : {}),
        sourceHashes: [],
      },
    );

  const p1 = submit("one");
  const p2 = submit("two");
  const abortedController = new AbortController();
  const pAborted = submit("cancelled", abortedController.signal);
  const p3 = submit("three");

  // Allow microtasks for tool.started event append before worker execution starts
  await new Promise((r) => setImmediate(r));
  assert.equal(peakInFlight, 2);
  assert.equal(runtime.jobQueueStats().active, 2);
  assert.equal(runtime.jobQueueStats().queued, 2);

  // Abort waiting job cleanly
  abortedController.abort();
  await assert.rejects(pAborted, /cancelled/u);
  assert.equal(runtime.jobQueueStats().queued, 1);

  // Release slots -> third job completes smoothly
  gates[0]!.resolve();
  gates[1]!.resolve();
  gates[2]!.resolve();
  const [v1, v2, v3] = await Promise.all([p1, p2, p3]);
  assert.equal(v1.title, "one");
  assert.equal(v2.title, "two");
  assert.equal(v3.title, "three");
  assert.equal(startedOrder.length, 3);
  assert.equal(runtime.officeArtifactPreviews(v1.artifactId).length, 1);
  runtime.close();
});

test("visual-loop preview attachment bounds up to 4 valid PNGs and degrades gracefully without previews", async () => {
  // Unit-check buildPreviewImageBlocks bounds (max 4, <= 450 KB each, <= 1.5 MB total)
  const validPreview = {
    bytesBase64: VALID_PNG.toString("base64"),
    mediaType: "image/png",
    sizeBytes: VALID_PNG.byteLength,
  };
  const oversizedBytes = Buffer.alloc(460 * 1024, 0);
  VALID_PNG.subarray(0, 8).copy(oversizedBytes);
  const oversizedPreview = {
    bytesBase64: oversizedBytes.toString("base64"),
    mediaType: "image/png",
    sizeBytes: oversizedBytes.byteLength,
  };
  const invalidPreview = {
    bytesBase64: Buffer.from("not-a-png").toString("base64"),
    mediaType: "image/png",
    sizeBytes: 9,
  };

  const bounded = buildPreviewImageBlocks([
    invalidPreview,
    oversizedPreview,
    validPreview,
    validPreview,
    validPreview,
    validPreview,
    validPreview,
  ]);
  assert.equal(bounded.length, 4);
  assert.equal(bounded[0]!.type, "image");
  assert.equal(bounded[0]!.mediaType, "image/png");
  assert.ok(bounded[0]!.url.startsWith("data:image/png;base64,"));

  // End-to-end through DocumentAuthoring + documentTools (create & edit)
  const storedBytes = new Map<
    string,
    {
      readonly bytes: Uint8Array;
      readonly format: "docx" | "pptx" | "xlsx";
      readonly title: string;
    }
  >();
  let nextPreviews = [
    validPreview,
    validPreview,
    validPreview,
    validPreview,
    validPreview,
  ];
  let seq = 0;
  const authoring = new DocumentAuthoring(
    {
      artifactLocatorsForTask: (taskId) =>
        Array.from(storedBytes.keys()).map((artifactId) => ({
          artifactId,
          contentHash: "a".repeat(64),
          taskId,
          versionId: `ver_${artifactId}`,
        })),
      createOfficeArtifact: async (file) => {
        seq += 1;
        const artifactId = `art_${seq}`;
        storedBytes.set(artifactId, file);
        return {
          artifactId,
          createdAt: "2026-10-22T12:00:00.000Z",
          format: file.format,
          sizeBytes: file.bytes.byteLength,
          status: "ready",
          title: file.title,
          verification: "passed",
          versionId: `ver_${artifactId}`,
        };
      },
      officeArtifact: (id) => storedBytes.get(id),
      officeArtifactPreviews: () => nextPreviews,
    },
    { officeFile: () => undefined },
  );

  const [createTool, , editTool] = documentTools(
    {
      create: (plan, signal) =>
        authoring.create(plan, "task_v", "req_v", signal),
      edit: (req, signal) =>
        authoring.edit(req, "conv_v", "task_v", "req_v", signal),
      read: (id, fromPart) => authoring.read(id, fromPart),
    },
    24_000,
  );

  // 1. documents.create with 5 PNG previews -> caps at 4 attached images + cue
  const created = await createTool!.execute(
    {
      kind: "presentation",
      slides: [{ bullets: ["Point A"], title: "Slide 1" }],
      theme: "forest",
      title: "Visual Deck",
    },
    undefined,
  );
  assert.equal(created.status, "success");
  assert.equal(created.images?.length, 4);
  assert.ok(created.content.includes(VISUAL_INSPECTION_CUE));

  // 2. documents.edit also attaches valid preview PNGs + cue
  const edited = await editTool!.execute(
    {
      artifactId: "art_1",
      operations: [{ find: "Point A", op: "replace_text", replace: "Point B" }],
      title: "Visual Deck v2",
    },
    undefined,
  );
  assert.equal(edited.status, "success");
  assert.equal(edited.images?.length, 4);
  assert.ok(edited.content.includes(VISUAL_INSPECTION_CUE));

  // 3. No previews (e.g. non-LibreOffice environment) -> degrades cleanly
  nextPreviews = [];
  const noPreview = await createTool!.execute(
    {
      blocks: [{ text: "Hello", type: "paragraph" }],
      kind: "document",
      title: "Plain Doc",
    },
    undefined,
  );
  assert.equal(noPreview.status, "success");
  assert.equal(noPreview.images, undefined);
  assert.ok(!noPreview.content.includes(VISUAL_INSPECTION_CUE));
});

test("unavailable PDF preview sentinel stays integrity-bound in DocumentEngineRepository without claiming page_rendered or leaking blank previews", () => {
  const pdfBytes = Buffer.from("%PDF-1.4\n%%EOF\n", "latin1");
  const placeholderHash = createHash("sha256").update(VALID_PNG).digest("hex");
  const bundle = createBundle({
    artifactId: "artifact_pdf_unavailable",
    classification: "internal",
    createdAt: "2026-12-06T07:00:00.000Z",
    format: "pdf",
    mediaType: "application/pdf",
    output: {
      bytesBase64: pdfBytes.toString("base64"),
      logicalName: "brief.pdf",
      mediaType: "application/pdf",
      role: "pdf",
      sha256: createHash("sha256").update(pdfBytes).digest("hex"),
      sizeBytes: pdfBytes.byteLength,
    },
    previews: [
      {
        bytesBase64: VALID_PNG.toString("base64"),
        logicalName: "preview-unavailable.png",
        mediaType: "image/png",
        role: "preview",
        sha256: placeholderHash,
        sizeBytes: VALID_PNG.byteLength,
      },
    ],
    scope,
    sources: [],
    taskId: "task_pdf_unavailable",
    title: "Brief without renderer",
    toolVersions: [{ tool: "teyrin-pdf-writer", version: "1.0.0" }],
    versionId: "version_pdf_unavailable",
  });

  assert.equal(bundle.previews.length, 1);
  assert.equal(bundle.verification.pageRenders.length, 1);
  assert.deepEqual(bundle.verification.pageRenders[0], {
    heightPixels: 1,
    pageNumber: 1,
    sha256: placeholderHash,
    sizeBytes: VALID_PNG.byteLength,
    widthPixels: 1,
  });
  assert.ok(
    !bundle.verification.checks.some((check) => check.code === "page_rendered"),
    "must not claim page_rendered when preview is unavailable",
  );
  assert.ok(
    bundle.verification.checks.some(
      (check) =>
        check.code === "page_preview_unavailable" && check.status === "warning",
    ),
    "must record page_preview_unavailable warning when preview is unavailable",
  );

  const dir = mkdtempSync(join(tmpdir(), "teyrin-pdf-sentinel-"));
  const localState = new LocalStateStore({
    databasePath: join(dir, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "sentinel-key" }),
    },
    profileId: "pdf-sentinel",
  });
  try {
    const repository = new DocumentEngineRepository(localState);
    repository.completeArtifactBatch([bundle], "pdf_sentinel_batch");
    const Runtime = DesktopDocumentRuntime as unknown as new (
      options: unknown,
    ) => DesktopDocumentRuntime;
    const runtime = new Runtime({
      generatedRepository: {
        listArtifacts: () => [],
        loadArtifact: () => undefined,
      },
      previewDirectory: join(dir, "previews"),
      repository,
      session: {
        authenticatedAt: "2026-12-06T07:00:00.000Z",
        capabilities: ["artifact.create", "artifact.read"],
        contractVersion: "2026-08-13",
        deviceId: "device_1",
        expiresAt: "2099-12-06T07:00:00.000Z",
        processInstanceId: "process_1",
        scope,
        sessionId: "session_sentinel",
        transport: "electron-ipc",
      },
      taskEvents: { append: async () => undefined },
      worker: { execute: async () => ({ outputs: [] }), stop: () => undefined },
    });

    const locators = runtime.artifactLocatorsForTask("task_pdf_unavailable");
    assert.equal(locators.length, 1);
    const views = runtime.artifactsForLocators(locators);
    assert.equal(views.length, 1);
    assert.equal(views[0]!.previewDataUrl, undefined);
    assert.deepEqual(
      runtime.officeArtifactPreviews("artifact_pdf_unavailable"),
      [],
    );
    const preview = runtime.readArtifactPreview("artifact_pdf_unavailable");
    assert.equal(preview?.kind, "pdf");
    assert.equal(preview?.mimeType, "application/pdf");
    assert.equal(
      preview?.dataUrl,
      `data:application/pdf;base64,${pdfBytes.toString("base64")}`,
    );
  } finally {
    localState.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
