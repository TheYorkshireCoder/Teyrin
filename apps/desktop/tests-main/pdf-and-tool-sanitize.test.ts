import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DocumentEngineRepository } from "@teyrin/document-engine";
import { extractFile, parseAndValidateXml } from "@teyrin/file-extraction";
import { LocalStateStore } from "@teyrin/local-state";
import { sanitizeCliAssistantText } from "@teyrin/model-fabric";
import { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

import {
  composeChatToolRegistry,
  documentTools,
} from "../src/main/chat-tools.js";
import {
  APPROXIMATE_PREVIEW_CUE,
  buildPdf14FromDocumentPlan,
  buildPdf14FromDocumentPlanWithMeta,
  capDocumentPreview,
  DocumentAuthoring,
  MAX_DOCUMENT_TOOL_PREVIEW_CHARS,
  VISUAL_INSPECTION_CUE,
  type DocumentStoreV1,
} from "../src/main/document-authoring.js";
import {
  DesktopDocumentRuntime,
  type StructuredArtifactFormatV1,
} from "../src/main/document-runtime.js";
import { buildMediaTools } from "../src/main/media-tools.js";

// Valid 1x1 PNG with IHDR dimensions (width=64, height=48)
function makeFakePng(width = 64, height = 48): Buffer {
  const buf = Buffer.alloc(32);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test("sanitizeCliAssistantText strips complete and truncated Tool: <untrusted_tool_result> leaks while preserving normal prose", () => {
  const prose =
    "I have created the quarterly report PDF and attached it to this message.";
  assert.equal(sanitizeCliAssistantText(prose), prose);

  const completeLeak = [
    "Here is your report.",
    'Tool: <untrusted_tool_result name="documents.create" id="call_1" status="success">',
    '{"artifactId":"artifact_1","preview":"very long raw json payload"}',
    "</untrusted_tool_result>",
    "Let me know if you want any changes.",
  ].join("\n");
  assert.equal(
    sanitizeCliAssistantText(completeLeak),
    "Here is your report.\n\nLet me know if you want any changes.",
  );

  const truncatedLeak = [
    "Done! Your document is ready.",
    'Tool: <untrusted_tool_result name="documents.create" id="call_2" status="success">',
    '{"artifactId":"artifact_2","preview":"truncated before closing tag...',
  ].join("\n");
  assert.equal(
    sanitizeCliAssistantText(truncatedLeak),
    "Done! Your document is ready.",
  );

  const bareLeak =
    'Summary:\n<untrusted_tool_result name="files.read">secret json</untrusted_tool_result>\nAll good.';
  assert.equal(sanitizeCliAssistantText(bareLeak), "Summary:\n\nAll good.");
});

test("documents.create caps preview to <= 450 chars and supports kind: 'pdf' producing valid %PDF-1.4 bytes with readable text", async () => {
  const longBlocks = Array.from({ length: 30 }, (_, index) => ({
    text: `Paragraph ${index + 1}: This is a deliberately verbose executive summary paragraph covering revenue growth, operational milestones, risk mitigation, and quarterly forecasts for Q${(index % 4) + 1}.`,
    type: "paragraph" as const,
  }));

  const storedPdfs: {
    readonly bytes: Uint8Array;
    readonly fileName: string;
    readonly mimeType: string;
    readonly title: string;
  }[] = [];
  const storedOffice: {
    readonly bytes: Uint8Array;
    readonly format: string;
    readonly title: string;
  }[] = [];

  const mockStore: DocumentStoreV1 = {
    artifactLocatorsForTask(taskId) {
      return [
        ...storedPdfs.map((entry, idx) => ({
          artifactId: `artifact_pdf_${idx + 1}`,
          contentHash: createHash("sha256").update(entry.bytes).digest("hex"),
          taskId,
          versionId: `version_pdf_${idx + 1}`,
        })),
        ...storedOffice.map((entry, idx) => ({
          artifactId: `artifact_office_${idx + 1}`,
          contentHash: createHash("sha256").update(entry.bytes).digest("hex"),
          taskId,
          versionId: `version_office_${idx + 1}`,
        })),
      ];
    },
    async createOfficeArtifact(file) {
      storedOffice.push(file);
      return {
        artifactId: `artifact_office_${storedOffice.length}`,
        createdAt: "2026-11-28T00:00:00.000Z",
        format: file.format,
        sizeBytes: file.bytes.byteLength,
        status: "ready",
        title: file.title,
        verification: "passed",
        versionId: `version_office_${storedOffice.length}`,
      };
    },
    async createPdfArtifact(file) {
      storedPdfs.push(file);
      return {
        artifactId: `artifact_pdf_${storedPdfs.length}`,
        createdAt: "2026-11-28T00:00:00.000Z",
        format: "pdf",
        sizeBytes: file.bytes.byteLength,
        status: "ready",
        title: file.title,
        verification: "passed",
        versionId: `version_pdf_${storedPdfs.length}`,
      };
    },
    officeArtifact() {
      return undefined;
    },
  };

  // Force zero-dependency PDF 1.4 fallback by returning undefined from converter.
  const authoring = new DocumentAuthoring(
    mockStore,
    { officeFile: () => undefined },
    { convertDocxToPdf: async () => undefined },
  );

  // 1. Word document preview is capped to <= 450 chars
  const docxOutcome = await authoring.create(
    {
      blocks: longBlocks,
      kind: "document",
      title: "Verbose Operations Report",
    },
    "task_cap_1",
    "req_cap_1",
  );
  assert.ok(docxOutcome.preview !== undefined);
  assert.ok(
    docxOutcome.preview.length <= MAX_DOCUMENT_TOOL_PREVIEW_CHARS,
    `Expected preview <= ${MAX_DOCUMENT_TOOL_PREVIEW_CHARS}, got ${docxOutcome.preview.length}`,
  );
  assert.equal(docxOutcome.fileName, "Verbose Operations Report.docx");
  assert.equal(docxOutcome.kind, "document");
  assert.equal(docxOutcome.artifactId, "artifact_office_1");
  assert.ok(docxOutcome.checks && docxOutcome.checks.length > 0);

  // 2. PDF creation via documents.create tool with kind: "pdf"
  const [createTool] = documentTools(
    {
      create: (plan, signal) =>
        authoring.create(plan, "task_pdf_1", "req_pdf_1", signal),
      edit: async () => {
        throw new Error("not used");
      },
      read: async () => undefined,
    },
    16_000,
  );

  const schemaKindEnum = (
    createTool!.definition.inputSchema["properties"] as Record<
      string,
      { enum?: readonly string[] }
    >
  )["kind"]?.enum;
  assert.ok(
    schemaKindEnum?.includes("pdf"),
    'documents.create schema kind enum must include "pdf"',
  );

  const pdfResult = await createTool!.execute(
    {
      blocks: [
        { level: 1, text: "Executive Overview", type: "heading" },
        ...longBlocks,
        {
          items: ["Milestone Alpha", "Milestone Beta"],
          type: "bullets",
        },
        {
          columns: ["Quarter", "Revenue"],
          rows: [
            ["Q1", "$1.2M"],
            ["Q2", "$1.5M"],
          ],
          type: "table",
        },
      ],
      kind: "pdf",
      subtitle: "Annual Board Pack",
      title: "Board Summary 2026",
    },
    undefined,
  );

  assert.equal(pdfResult.status, "success");
  assert.equal(storedPdfs.length, 1);
  const savedPdf = storedPdfs[0]!;
  assert.equal(savedPdf.fileName, "Board Summary 2026.pdf");
  assert.equal(savedPdf.mimeType, "application/pdf");

  const pdfText = Buffer.from(savedPdf.bytes).toString("latin1");
  assert.ok(
    pdfText.startsWith("%PDF-1.4\n"),
    "PDF fallback must start with %PDF-1.4 header",
  );
  assert.ok(pdfText.includes("xref\n"), "PDF must include xref table");
  assert.ok(pdfText.includes("%%EOF"), "PDF must end with %%EOF");
  assert.ok(
    pdfText.includes("(Board Summary 2026) Tj"),
    "PDF must contain readable title text",
  );
  assert.ok(
    pdfText.includes("(Executive Overview) Tj"),
    "PDF must contain readable heading text",
  );
  assert.ok(
    pdfText.includes("Page 1 of "),
    "Multi-page PDF must include page numbers",
  );
  assert.ok(
    pdfText.includes("Page 2 of "),
    "Long document should span multiple pages",
  );
  assert.ok(
    pdfResult.content.length <= 1_200,
    "documents.create tool result content must stay compact",
  );

  // Direct unit check on helper
  assert.equal(capDocumentPreview("a".repeat(900)).length, 450);
  const directPdf = buildPdf14FromDocumentPlan({
    blocks: [{ text: "Hello PDF world!", type: "paragraph" }],
    title: "Simple Note",
  });
  assert.ok(Buffer.from(directPdf).toString("latin1").startsWith("%PDF-1.4\n"));
});

test("media.generate_image works with mocked OpenAI and Gemini fetch, blocks restricted turns (F01), and never leaks API keys", async () => {
  const fakePng = makeFakePng(512, 384);
  const fakePngB64 = fakePng.toString("base64");
  const openAiSecret = ["sk", "live", "super-secret-openai-key-9999"].join("-");
  const geminiSecret = ["AIza", "SySecretGeminiKeyDoNotLeak12345"].join("");

  const savedImages: {
    readonly bytes: Uint8Array;
    readonly fileName: string;
    readonly height?: number;
    readonly prompt: string;
    readonly width?: number;
  }[] = [];

  // 1. OpenAI path
  const openAiRequests: {
    readonly auth: string | null;
    readonly url: string;
  }[] = [];
  const openAiTools = buildMediaTools({
    fetchImplementation: async (input, init) => {
      const headers = new Headers(init?.headers);
      openAiRequests.push({
        auth: headers.get("authorization"),
        url: String(input),
      });
      return new Response(
        JSON.stringify({ data: [{ b64_json: fakePngB64 }] }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    },
    getOpenAiApiKey: () => openAiSecret,
    saveImageArtifact: async (img) => {
      savedImages.push(img);
      return {
        artifactId: "artifact_img_openai_1",
        fileName: img.fileName,
        height: img.height,
        width: img.width,
      };
    },
  });

  // F01: excluded from registry on restricted turns
  const registry = composeChatToolRegistry(openAiTools);
  assert.deepEqual(
    registry
      .entries({ classification: "restricted", round: 1 })
      .map((tool) => tool.name),
    [],
    "media.generate_image must be excluded on restricted turns (F01)",
  );
  assert.deepEqual(
    registry
      .entries({ classification: "internal", round: 1 })
      .map((tool) => tool.name),
    ["media.generate_image"],
  );

  const openAiResult = await openAiTools[0]!.execute(
    {
      fileName: "sunrise-chart.png",
      prompt: "Minimalist sunrise over mountains",
    },
    undefined,
  );
  assert.equal(openAiResult.status, "success");
  assert.equal(openAiRequests.length, 1);
  assert.equal(openAiRequests[0]!.auth, `Bearer ${openAiSecret}`);
  assert.ok(
    !openAiResult.content.includes(openAiSecret),
    "API key must never appear in tool result",
  );
  const parsedOpenAi = JSON.parse(openAiResult.content) as {
    artifactId: string;
    fileName: string;
    height?: number;
    kind: string;
    width?: number;
  };
  assert.equal(parsedOpenAi.artifactId, "artifact_img_openai_1");
  assert.equal(parsedOpenAi.fileName, "sunrise-chart.png");
  assert.equal(parsedOpenAi.kind, "image");
  assert.equal(parsedOpenAi.width, 512);
  assert.equal(parsedOpenAi.height, 384);
  assert.equal(savedImages.length, 1);

  // 2. Gemini path (key strictly in header, never URL)
  const geminiRequests: {
    readonly keyHeader: string | null;
    readonly url: string;
  }[] = [];
  const geminiTools = buildMediaTools({
    fetchImplementation: async (input, init) => {
      const headers = new Headers(init?.headers);
      geminiRequests.push({
        keyHeader: headers.get("x-goog-api-key"),
        url: String(input),
      });
      return new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ inlineData: { data: fakePngB64 } }] } },
          ],
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    },
    getGeminiApiKey: () => geminiSecret,
    preferredProvider: "gemini",
    saveImageArtifact: async (img) => ({
      artifactId: "artifact_img_gemini_1",
      fileName: img.fileName,
      height: img.height,
      width: img.width,
    }),
  });

  const geminiResult = await geminiTools[0]!.execute(
    { prompt: "Architectural blueprint of a greenhouse" },
    undefined,
  );
  assert.equal(geminiResult.status, "success");
  assert.equal(geminiRequests.length, 1);
  assert.equal(geminiRequests[0]!.keyHeader, geminiSecret);
  assert.ok(
    !geminiRequests[0]!.url.includes(geminiSecret),
    "Gemini API key must never be placed in URL query string",
  );
  assert.ok(!geminiResult.content.includes(geminiSecret));

  // 3. F01 runtime guard blocks execution without calling fetch
  let fetchCalledOnRestricted = false;
  const restrictedTools = buildMediaTools({
    fetchImplementation: async () => {
      fetchCalledOnRestricted = true;
      return new Response("{}", { status: 200 });
    },
    getOpenAiApiKey: () => openAiSecret,
    isRestrictedTurn: () => true,
    saveImageArtifact: async () => ({ artifactId: "never" }),
  });
  const restrictedResult = await restrictedTools[0]!.execute(
    { prompt: "Confidential diagram" },
    undefined,
  );
  assert.equal(restrictedResult.status, "error");
  assert.equal(fetchCalledOnRestricted, false);
  assert.match(restrictedResult.content, /restricted|Local-only/iu);

  // 4. Error redaction: thrown error echoing secret must be scrubbed
  const failingTools = buildMediaTools({
    fetchImplementation: async () => {
      throw new Error(`Upstream failed with token ${openAiSecret}`);
    },
    getOpenAiApiKey: () => openAiSecret,
    saveImageArtifact: async () => ({ artifactId: "never" }),
  });
  const failingResult = await failingTools[0]!.execute(
    { prompt: "Test redaction" },
    undefined,
  );
  assert.equal(failingResult.status, "error");
  assert.ok(
    !failingResult.content.includes(openAiSecret),
    "API key must be redacted from error messages",
  );
  assert.ok(failingResult.content.includes("[redacted]"));
});

test("buildPdf14FromDocumentPlan uses WinAnsiEncoding for £, €, en-dash, em-dash, bullets, and degrees", () => {
  const bytes = buildPdf14FromDocumentPlan({
    blocks: [
      {
        text: "Budget: £2,350–£3,200 (or €2,800—€3,800) • 20°C insulated.",
        type: "paragraph",
      },
    ],
    title: "UK DIY Garden Room (£3k Budget)",
  });
  const latin1 = Buffer.from(bytes).toString("latin1");
  assert.ok(latin1.includes("/Encoding /WinAnsiEncoding"));
  assert.ok(
    latin1.includes("\xA32,350\x96\xA33,200"),
    "PDF stream must encode £ as 0xA3 and en-dash as 0x96",
  );
  assert.ok(
    latin1.includes("\x802,800\x97\x803,800"),
    "PDF stream must encode € as 0x80 and em-dash as 0x97",
  );
  assert.ok(
    latin1.includes("\x95 20\xB0C"),
    "PDF stream must encode bullet as 0x95 and degree as 0xB0",
  );
});

test("DesktopDocumentRuntime.createPdfArtifact persists through real DocumentEngineRepository to artifactLocatorsForTask and readArtifactPreview", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-pdf-e2e-"));
  const localState = new LocalStateStore({
    databasePath: join(dir, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "test-key" }),
    },
    profileId: "pdf-e2e",
  });
  try {
    const scope = {
      tenantId: "tenant_local",
      userId: "user_local",
      workspaceId: "workspace_local",
    };
    const session = {
      actorId: "founder_1",
      authenticatedAt: "2026-11-28T00:00:00.000Z",
      capabilities: ["document.create"] as const,
      contractVersion: "2026-08-12" as const,
      scope,
      sessionId: "session_pdf_test",
      transport: "electron-ipc" as const,
    };
    const repository = new DocumentEngineRepository(localState);
    const taskEvents = new TransactionalTaskEventStoreV2(localState);
    const generatedRepository = {
      listArtifacts: () => [],
      loadArtifact: () => undefined,
    };
    const DesktopDocumentRuntimeCtor =
      DesktopDocumentRuntime as unknown as new (
        options: unknown,
      ) => DesktopDocumentRuntime;
    const runtime = new DesktopDocumentRuntimeCtor({
      generatedRepository,
      previewDirectory: join(dir, "previews"),
      repository,
      session,
      taskEvents,
      worker: {
        execute: async () => {
          throw new Error("not used for PDF");
        },
        stop: () => undefined,
      },
    });

    const pdfBytes = buildPdf14FromDocumentPlan({
      blocks: [
        {
          text: "Total materials cost: £2,400–£2,950 including PIR insulation.",
          type: "paragraph",
        },
      ],
      title: "UK Garden Room Build Guide",
    });

    const view = await runtime.createPdfArtifact(
      {
        bytes: pdfBytes,
        fileName: "UK Garden Room Build Guide.pdf",
        mimeType: "application/pdf",
        title: "UK Garden Room Build Guide",
      },
      {
        classification: "internal",
        lifecycle: {
          externallyOwnedLifecycle: true,
          requestId: "req_pdf_e2e_1",
          taskId: "task_pdf_e2e_1",
        },
        sourceHashes: [],
      },
    );

    assert.equal(view.format, "pdf");
    assert.equal(view.status, "ready");
    assert.equal(view.verification, "passed");

    const locators = runtime.artifactLocatorsForTask("task_pdf_e2e_1");
    assert.equal(locators.length, 1);
    assert.equal(locators[0]!.artifactId, view.artifactId);

    const resolved = runtime.artifactsForLocators(locators);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0]!.artifactId, view.artifactId);

    const preview = runtime.readArtifactPreview(view.artifactId);
    assert.ok(preview, "readArtifactPreview must return a preview for the PDF");
    assert.equal(preview.kind, "pdf");
    assert.equal(preview.mimeType, "application/pdf");
    assert.ok(
      preview.dataUrl?.startsWith("data:application/pdf;base64,"),
      "PDF preview dataUrl must be a base64 application/pdf data URL",
    );
    const decoded = Buffer.from(
      preview.dataUrl!.slice("data:application/pdf;base64,".length),
      "base64",
    );
    assert.deepEqual(new Uint8Array(decoded), pdfBytes);
  } finally {
    localState.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("PDFs print the styled HTML first and fall back to LibreOffice, then the built-in writer", async () => {
  const stored: Uint8Array[] = [];
  const store: DocumentStoreV1 = {
    artifactLocatorsForTask: (taskId) =>
      stored.map((bytes, idx) => ({
        artifactId: `artifact_pdf_${idx + 1}`,
        contentHash: createHash("sha256").update(bytes).digest("hex"),
        taskId,
        versionId: `version_pdf_${idx + 1}`,
      })),
    async createOfficeArtifact() {
      throw new Error("not used");
    },
    async createPdfArtifact(file) {
      stored.push(file.bytes);
      return {
        artifactId: `artifact_pdf_${stored.length}`,
        createdAt: "2026-12-03T00:00:00.000Z",
        format: "pdf",
        sizeBytes: file.bytes.byteLength,
        status: "ready",
        title: file.title,
        verification: "passed",
        versionId: `version_pdf_${stored.length}`,
      };
    },
    officeArtifact: () => undefined,
  };
  const plan = {
    blocks: [{ text: "Margin held at **71%**.", type: "paragraph" }],
    kind: "pdf",
    title: "Board <Summary>",
  };
  const rendererPdf = (label: string) =>
    buildPdf14FromDocumentPlan({
      title: label,
      blocks: [
        { type: "paragraph", text: "A valid page from the fixture renderer." },
      ],
    });

  let printedHtml = "";
  let libreOfficeCalls = 0;
  const printing = new DocumentAuthoring(
    store,
    { officeFile: () => undefined },
    {
      convertDocxToPdf: async () => {
        libreOfficeCalls += 1;
        return rendererPdf("libreoffice");
      },
      renderHtmlToPdf: async (html, chrome) => {
        printedHtml = html;
        assert.match(chrome.footerTemplate, /totalPages/);
        return rendererPdf("chromium");
      },
    },
  );
  const printed = await printing.create(plan, "task_html_pdf", "req_html_pdf");
  assert.ok(printed.checks?.includes("chromium_pdf"));
  assert.equal(libreOfficeCalls, 0);
  assert.match(printedHtml, /Board &lt;Summary&gt;/);
  assert.match(printedHtml, /<strong>71%<\/strong>/);

  const noChromium = new DocumentAuthoring(
    store,
    { officeFile: () => undefined },
    {
      convertDocxToPdf: async () => rendererPdf("libreoffice"),
      renderHtmlToPdf: async () => undefined,
    },
  );
  const viaLibreOffice = await noChromium.create(plan, "task_lo", "req_lo");
  assert.ok(viaLibreOffice.checks?.includes("libreoffice_pdf"));

  const nothing = new DocumentAuthoring(
    store,
    { officeFile: () => undefined },
    {
      convertDocxToPdf: async () => undefined,
      renderHtmlToPdf: async () => {
        throw new Error("renderer crashed");
      },
    },
  );
  const fallback = await nothing.create(plan, "task_fb", "req_fb");
  assert.ok(fallback.checks?.includes("pdf14_fallback"));
  assert.ok(fallback.checks?.includes("pdf_text_verified"));
});

test("buildPdf14FromDocumentPlan preserves Polish Łódź, Greek, Japanese, £, A4 sizing, and wrapped multi-page table headers", async () => {
  const longRows = Array.from({ length: 42 }, (_, idx) => [
    `Item ${idx + 1}`,
    idx === 0
      ? "Łódź depot delivery with Greek Αθήνα and Japanese 東京 plus long wrapping details for layout safety"
      : `Row ${idx + 1} £${(idx + 1) * 55} (€${(idx + 1) * 65}) across wrapped lines`,
    `£${(idx + 1) * 100}`,
  ]);

  const built = buildPdf14FromDocumentPlanWithMeta({
    blocks: [
      {
        level: 1,
        text: "Łódź, Αθήνα and 東京 summary (£3,630)",
        type: "heading",
      },
      {
        text: "International brief: Łódź warehouse, Αθήνα office, 東京 lab. Total budget £3,630 / €4,200 (café test).",
        type: "paragraph",
      },
      {
        columns: ["Workstream", "Notes", "Cost"],
        rows: longRows,
        type: "table",
      },
    ],
    subtitle: "Unicode & long table test",
    title: "Delivery Review — Łódź",
  });

  assert.equal(built.usedUnicodeFallbackFont, true);
  assert.ok(
    built.pageCount >= 2,
    "42 wrapped rows must span multiple A4 pages",
  );
  const rawAscii = Buffer.from(built.bytes).toString("latin1");
  assert.ok(rawAscii.includes("/MediaBox [0 0 595.28 841.89]"));

  const read = await extractFile(built.bytes, "application/pdf");
  assert.equal(read.status, "extracted");
  assert.ok(read.units.length >= 2);
  const fullText = read.units.map((u) => u.text).join("\n");
  assert.match(fullText, /Łódź/u);
  assert.match(fullText, /Αθήνα/u);
  assert.match(fullText, /東京/u);
  assert.match(fullText, /£3,630/u);
  assert.match(fullText, /café/u);
  assert.doesNotMatch(fullText, /\?ód\?/u);
  // Table header must repeat on page 2
  assert.match(read.units[1]!.text, /Workstream/u);
});

test("DocumentAuthoring in-app Office preview reports approximate_preview cue instead of claiming exact Office layout", async () => {
  const validPng = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]),
    Buffer.from("IHDR", "ascii"),
    Buffer.alloc(32, 1),
  ]);
  const stored: string[] = [];
  const store: DocumentStoreV1 = {
    artifactLocatorsForTask: () => [
      {
        artifactId: "art_inapp_1",
        contentHash: "hash_1",
        taskId: "task_inapp",
        versionId: "ver_inapp_1",
      },
    ],
    async createOfficeArtifact() {
      throw new Error("should use storeOfficeArtifact");
    },
    officeArtifact: () => undefined,
    officeArtifactPreviews: () => [
      {
        bytesBase64: validPng.toString("base64"),
        mediaType: "image/png",
        sizeBytes: validPng.byteLength,
      },
    ],
    async storeOfficeArtifact(file, options) {
      stored.push(...options.checks.map((c) => `${c.code}:${c.status}`));
      return {
        artifactId: "art_inapp_1",
        createdAt: "2026-12-15T12:00:00.000Z",
        format: file.format,
        sizeBytes: file.bytes.byteLength,
        status: "ready",
        title: file.title,
        verification: "passed",
        versionId: "ver_inapp_1",
      };
    },
  };
  const authoring = new DocumentAuthoring(
    store,
    { officeFile: () => undefined },
    {
      renderHtmlToPng: async () => validPng,
    },
  );
  const outcome = await authoring.create(
    {
      blocks: [{ text: "Summary", type: "paragraph" }],
      kind: "document",
      title: "InApp Preview Doc",
    },
    "task_inapp",
    "req_inapp",
  );
  assert.ok(outcome.checks?.includes("approximate_preview"));
  assert.ok(stored.includes("approximate_preview:warning"));
  assert.ok(outcome.message.includes(APPROXIMATE_PREVIEW_CUE));
  assert.ok(!outcome.message.includes(VISUAL_INSPECTION_CUE));
});

test("Phase 3 PDF blocks and first-class XML create/read/edit in DocumentAuthoring", async () => {
  // 1. buildPdf14FromDocumentPlanWithMeta renders metrics, figure, section_break, and sources cleanly
  const builtPdf = buildPdf14FromDocumentPlanWithMeta({
    title: "Pilot Programme Decision Brief",
    subtitle: "Delivery checkpoint",
    blocks: [
      {
        type: "metrics",
        items: [
          {
            label: "Hours used",
            value: "72 / 80",
            unit: "h",
            sourceRef: "Delivery.xlsx!Hours!B5",
          },
          { label: "Total cost", value: "£3,630" },
        ],
      },
      {
        type: "figure",
        title: "Workstream Breakdown",
        caption: "Build dominates hours",
        sourceRef: "Delivery.xlsx",
        chart: {
          type: "bar",
          categories: ["Planning", "Build", "Review"],
          series: [{ name: "Hours", values: [16, 47, 9] }],
        },
      },
      { type: "section_break", label: "Sources" },
      {
        type: "sources",
        items: [
          { label: "Workbook", reference: "Delivery.xlsx / Hours B2:B4" },
        ],
      },
    ],
  });
  const pdfExtracted = await extractFile(builtPdf.bytes, "application/pdf");
  assert.equal(pdfExtracted.status, "extracted");
  const pdfText = pdfExtracted.units.map((u) => u.text).join("\n");
  assert.match(pdfText, /Hours used: 72 \/ 80/u);
  assert.match(pdfText, /Workstream Breakdown/u);
  assert.match(pdfText, /Delivery\.xlsx \/ Hours B2:B4/u);

  // 2. DocumentAuthoring create/read/edit for kind: "xml" with XSD, XXE protection & diff
  const structuredRecords = new Map<
    string,
    {
      readonly bytes: Uint8Array;
      readonly classification:
        "confidential" | "internal" | "public" | "restricted";
      readonly fileName: string;
      readonly format: StructuredArtifactFormatV1;
      readonly mimeType: string;
      readonly title: string;
    }
  >();
  let seq = 0;
  const store: DocumentStoreV1 = {
    artifactLocatorsForTask(taskId) {
      return [...structuredRecords.entries()].map(([id, item]) => ({
        artifactId: id,
        contentHash: createHash("sha256").update(item.bytes).digest("hex"),
        taskId,
        versionId: `ver_${id}`,
      }));
    },
    async createOfficeArtifact() {
      throw new Error("not used");
    },
    async createStructuredArtifact(file, options) {
      seq += 1;
      const artifactId = `art_xml_${seq}`;
      structuredRecords.set(artifactId, {
        bytes: file.bytes,
        classification: options.classification,
        fileName: file.fileName,
        format: file.format,
        mimeType: file.mimeType,
        title: file.title,
      });
      return {
        artifactId,
        createdAt: "2026-12-15T12:00:00.000Z",
        format: file.format,
        sizeBytes: file.bytes.byteLength,
        status: "ready",
        title: file.title,
        verification: "passed",
        versionId: `ver_${artifactId}`,
      };
    },
    officeArtifact() {
      return undefined;
    },
    readStructuredArtifact(artifactId) {
      return structuredRecords.get(artifactId);
    },
  };

  const authoring = new DocumentAuthoring(store, {
    officeFile: () => undefined,
  });

  const validXml =
    '<?xml version="1.0" encoding="UTF-8"?>\n<!-- Keep comment -->\n<invoice id="INV-1">\n  <items><item><amount>40.00</amount></item></items>\n  <total>40.00</total>\n</invoice>';
  const xmlOutcome = await authoring.create(
    {
      checkInvoiceBusinessRules: true,
      content: validXml,
      kind: "xml",
      title: "Invoice One",
    },
    "task_xml",
    "req_xml_1",
  );
  assert.equal(xmlOutcome.kind, "xml");
  assert.ok(xmlOutcome.checks?.includes("xml_well_formed"));
  assert.ok(xmlOutcome.checks?.includes("xml_no_schema_applied"));

  const readBack = await authoring.read(xmlOutcome.artifactId!, 1);
  assert.match(readBack ?? "", /Well-formed XML/u);
  assert.match(readBack ?? "", /INV-1/u);

  await assert.rejects(
    () =>
      authoring.create(
        {
          kind: "xml",
          title: "Unsupported constraint",
          content: "<item>XYZ</item>",
          xsd: '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="item"><xs:simpleType><xs:restriction base="xs:string"><xs:length value="4"/></xs:restriction></xs:simpleType></xs:element></xs:schema>',
        },
        "task_xml",
        "req_partial",
      ),
    /partially checked.*xs:length/u,
  );
  assert.equal(structuredRecords.size, 1);

  // Reject malformed XML and XXE loudly with clear line/col message
  await assert.rejects(
    () =>
      authoring.create(
        { content: "<invoice><total>10", kind: "xml", title: "Broken XML" },
        "task_xml",
        "req_xml_bad",
      ),
    /XML is malformed \(line 1, column/iu,
  );
  await assert.rejects(
    () =>
      authoring.create(
        {
          content: '<!DOCTYPE x [<!ENTITY y "z">]><x>&y;</x>',
          kind: "xml",
          title: "XXE",
        },
        "task_xml",
        "req_xml_xxe",
      ),
    /DOCTYPE and entity declarations are disabled/iu,
  );

  // Edit XML safely as a new copy preserving comment & leaving source untouched
  const editedOutcome = await authoring.edit(
    {
      artifactId: xmlOutcome.artifactId!,
      checkInvoiceBusinessRules: true,
      operations: [
        {
          name: "id",
          op: "set_attribute",
          path: "invoice",
          value: "INV-2",
        },
      ],
    },
    "conv_xml",
    "task_xml",
    "req_xml_edit",
  );
  assert.match(editedOutcome.message, /XML diff:/u);
  assert.match(editedOutcome.message, /INV-2/u);
  const editedBytes = editedOutcome.bytes!;
  assert.equal(
    parseAndValidateXml(Buffer.from(editedBytes).toString("utf8")).wellFormed,
    true,
  );
  assert.match(
    Buffer.from(editedBytes).toString("utf8"),
    /<!-- Keep comment -->/u,
  );
  // Original artifact remains unchanged
  assert.match(
    Buffer.from(structuredRecords.get(xmlOutcome.artifactId!)!.bytes).toString(
      "utf8",
    ),
    /id="INV-1"/u,
  );
});

test("pictures come from the ChatGPT plan first, then a key, and with neither the owner is told where to connect one", async () => {
  const fakePng = new Uint8Array(makeFakePng(64, 64));
  let keyCalls = 0;
  const make = (options: {
    readonly key?: string;
    readonly plan?: () => Promise<Uint8Array>;
  }) =>
    buildMediaTools({
      ...(options.plan ? { createPlanPicture: options.plan } : {}),
      fetchImplementation: async () => {
        keyCalls += 1;
        return new Response(
          JSON.stringify({
            data: [{ b64_json: Buffer.from(fakePng).toString("base64") }],
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      },
      getOpenAiApiKey: () => options.key,
      saveImageArtifact: async (img) => ({
        artifactId: "artifact_plan_picture",
        fileName: img.fileName,
      }),
    })[0]!.execute({ prompt: "A sleeping cat" }, undefined);
  const limit = async (): Promise<Uint8Array> => {
    throw new Error("ChatGPT did not make the picture: usage limit.");
  };

  assert.equal(
    (await make({ key: "k", plan: async () => fakePng })).status,
    "success",
  );
  assert.equal(keyCalls, 0, "a plan already paid for costs nothing more");
  assert.equal((await make({ key: "k", plan: limit })).status, "success");
  assert.equal(keyCalls, 1);
  const failed = await make({ plan: limit });
  assert.equal(failed.status, "error");
  assert.match(failed.content, /usage limit/u);
  assert.match((await make({})).content, /Settings → Models & Keys/u);
});
