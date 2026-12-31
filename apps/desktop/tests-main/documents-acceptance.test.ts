import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ChatLoopRunStoreV1, DesktopChatRuntime } from "@teyrin/chat-runtime";
import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelEvent,
  type ModelRequest,
  type OfficeRenderJobRequestV3,
} from "@teyrin/contracts";
import {
  DocumentEngineRepository,
  GeneratedArtifactRepositoryV2,
} from "@teyrin/document-engine";
import {
  IsolatedDocumentWorker,
  WslDocumentWorkerGuestRunner,
} from "@teyrin/document-worker";
import { extractFile } from "@teyrin/file-extraction";
import { pdfWithPages } from "@teyrin/file-extraction/fixtures";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";
import { strToU8, zipSync } from "fflate";

import {
  composeChatToolRegistry,
  documentTools,
  fileTools,
} from "../src/main/chat-tools.js";
import { DocumentAuthoring } from "../src/main/document-authoring.js";
import { DesktopDocumentRuntime } from "../src/main/document-runtime.js";
import { DesktopWorkspaceFileRuntime } from "../src/main/workspace-file-runtime.js";

/*
 * M6 acceptance: "make a 10-slide deck from this PDF" and "add a column to
 * this spreadsheet and total it" run through the real loop, the real files
 * and documents tools, office-writer and, when the Teyrin WSL sandbox is
 * installed, the real isolated renderer.
 */

const NOW = "2026-10-22T12:00:00.000Z";
const scope = {
  tenantId: "tenant_m6",
  userId: "user_m6",
  workspaceId: "workspace_m6",
};
const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: NOW,
  capabilities: ["chat.stream", "artifact.create", "artifact.read"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_m6",
  expiresAt: "2099-10-22T12:00:00.000Z",
  processInstanceId: "process_m6",
  scope,
  sessionId: "session_m6",
  transport: "electron-ipc",
};

/** Whether the installed sandbox worker knows the render recipe. */
function sandboxRenderer(): boolean {
  if (process.platform !== "win32") return false;
  const probe = spawnSync(
    "wsl.exe",
    [
      "-d",
      "Ubuntu-24.04",
      "-u",
      "root",
      "--",
      "grep",
      "-q",
      "office.render-v3",
      "/opt/teyrin/bin/document-worker",
    ],
    { timeout: 30_000, windowsHide: true },
  );
  return probe.status === 0;
}

/** A stand-in renderer for machines without the sandbox: bound to the input. */
const standInGuest = {
  async execute(request: OfficeRenderJobRequestV3) {
    const input = Buffer.from(request.inputBytesBase64, "base64");
    const output = (
      role: "pdf" | "preview",
      bytes: Buffer,
      mediaType: string,
      logicalName: string,
    ) => ({
      bytesBase64: bytes.toString("base64"),
      logicalName,
      mediaType,
      role,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.byteLength,
    });
    return {
      artifactId: request.artifactId,
      contractVersion: request.contractVersion,
      inputSha256: createHash("sha256").update(input).digest("hex"),
      outputs: [
        output(
          "pdf",
          Buffer.from("%PDF-1.7 stand-in"),
          "application/pdf",
          "document.pdf",
        ),
        output("preview", Buffer.from("png"), "image/png", "preview-001.png"),
      ],
      recipe: request.recipe,
      status: "completed",
      toolVersions: [{ tool: "stand-in", version: "1" }],
      versionId: request.versionId,
    };
  },
};

function completed(
  request: ModelRequest,
  content: unknown[],
  finish: string,
): ModelEvent[] {
  return [
    {
      model: request.model,
      occurredAt: NOW,
      provider: "stub",
      requestId: request.id,
      type: "response.started",
    },
    ...(finish === "stop"
      ? [
          {
            delta: content[0] as { text: string; type: "text" },
            index: 0,
            requestId: request.id,
            type: "response.delta" as const,
          },
        ]
      : []),
    {
      content,
      finishReason: finish,
      model: request.model,
      occurredAt: NOW,
      provider: "stub",
      requestId: request.id,
      type: "response.completed",
      usage: { completionTokens: 10, promptTokens: 50, totalTokens: 60 },
    } as ModelEvent,
  ];
}

/** An Excel-style workbook: shared strings and a calculation chain. */
function costWorkbook(): Uint8Array {
  const ns =
    'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const rel = (id: string, type: string, target: string) =>
    `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
  return zipSync({
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>',
    ),
    "_rels/.rels": strToU8(
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel("rId1", "officeDocument", "xl/workbook.xml")}</Relationships>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel("rId1", "worksheet", "worksheets/sheet1.xml")}${rel("rId2", "sharedStrings", "sharedStrings.xml")}</Relationships>`,
    ),
    "xl/sharedStrings.xml": strToU8(
      '<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Month</t></si><si><t>Materials</t></si><si><t>Labour</t></si><si><t>January</t></si><si><t>February</t></si><si><t>March</t></si></sst>',
    ),
    "xl/workbook.xml": strToU8(
      `<?xml version="1.0"?><workbook ${ns}><sheets><sheet name="Costs" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ),
    "xl/worksheets/sheet1.xml": strToU8(
      `<?xml version="1.0"?><worksheet ${ns}><dimension ref="A1:C4"/><sheetData>` +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2"><v>1200</v></c><c r="C2"><v>800</v></c></row>' +
        '<row r="3"><c r="A3" t="s"><v>4</v></c><c r="B3"><v>1350.5</v></c><c r="C3"><v>900</v></c></row>' +
        '<row r="4"><c r="A4" t="s"><v>5</v></c><c r="B4"><v>990</v></c><c r="C4"><v>760</v></c></row>' +
        "</sheetData></worksheet>",
    ),
  });
}

test("a 10-slide deck from a PDF and a totalled spreadsheet column, validated and rendered", async (context) => {
  const real = sandboxRenderer();
  context.diagnostic(
    real
      ? "rendering in the Teyrin WSL sandbox"
      : "sandbox not installed; using a stand-in renderer",
  );
  const directory = mkdtempSync(join(tmpdir(), "teyrin-m6-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "m6-key" }),
    },
    profileId: "founder-alpha",
  });
  const worker = new IsolatedDocumentWorker({
    guest: real ? new WslDocumentWorkerGuestRunner() : (standInGuest as never),
  });
  try {
    const taskEvents = new TransactionalTaskEventStoreV2(store);
    const generated = new GeneratedArtifactRepositoryV2(store);
    const Documents = DesktopDocumentRuntime as unknown as new (
      options: unknown,
    ) => DesktopDocumentRuntime;
    const documents = new Documents({
      generatedRepository: generated,
      previewDirectory: join(directory, "previews"),
      repository: new DocumentEngineRepository(store),
      session,
      taskEvents,
      worker,
    });
    const files = await DesktopWorkspaceFileRuntime.create(store, session);
    const pages = Array.from(
      { length: 10 },
      (_, index) =>
        `Section ${index + 1}: the site review finding number ${index + 1} is that drainage zone ${String.fromCharCode(65 + index)} needs inspection.`,
    );
    writeFileSync(join(directory, "site-review.pdf"), pdfWithPages(pages));
    writeFileSync(join(directory, "costs.xlsx"), costWorkbook());
    const pdf = await files.importSelectedFile(
      join(directory, "site-review.pdf"),
      {
        conversationId: "conversation_m6",
        destination: "chat_only",
      },
    );
    const workbook = await files.importSelectedFile(
      join(directory, "costs.xlsx"),
      {
        conversationId: "conversation_m6",
        destination: "chat_only",
      },
    );
    const workbookBefore = files.officeFile(
      "conversation_m6",
      workbook.fileId,
    )!.bytes;
    const authoring = new DocumentAuthoring(documents, files);

    const ask = async (
      prompt: string,
      rounds: (request: ModelRequest) => unknown[] | string,
    ) => {
      const runStore = new ChatLoopRunStoreV1(store);
      let taskId = "";
      const tools = (task: () => string) => [
        ...fileTools(
          {
            list: () => files.manifest("conversation_m6"),
            read: (fileId, fromPart) =>
              files.read("conversation_m6", fileId, fromPart),
            search: (query, options) =>
              files.search("conversation_m6", query, options),
          },
          24_000,
        ),
        ...documentTools(
          {
            create: (plan) => authoring.create(plan, task(), "request_m6"),
            read: (artifactId, fromPart) =>
              authoring.read(artifactId, fromPart),
            edit: (request) =>
              authoring.edit(request, "conversation_m6", task(), "request_m6"),
          },
          24_000,
        ),
      ];
      const requests: ModelRequest[] = [];
      const runtime = new DesktopChatRuntime({
        chatLoopPolicy: {
          configuration: { parallelToolCalls: false },
          enabled: true,
          limits: runStore.limits,
          monotonicNowMs: () => Date.now(),
          registry: composeChatToolRegistry(tools(() => taskId)),
          runStore,
        },
        founderState: new FounderStateRepository(store, scope),
        now: () => new Date(NOW),
        providerFabric: {
          async *stream(request) {
            requests.push(request);
            const next = rounds(request);
            yield* typeof next === "string"
              ? completed(request, [{ text: next, type: "text" }], "stop")
              : completed(request, next, "tool_call");
          },
        },
        resolveModelRoute: () => ({
          identityDigest: "e".repeat(64),
          model: "stub-model",
          profileId: "stub-profile",
          provider: "stub",
          reason: "Stub route.",
        }),
        taskEvents,
      });
      taskId = `task_${createHash("sha256").update(prompt).digest("hex").slice(0, 12)}`;
      for await (const event of runtime.stream({
        idempotencyKey: taskId,
        inputClassification: "internal",
        request: {
          contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
          conversationId: "conversation_m6",
          modelRoute: "stub-model",
          prompt,
        },
        session,
        taskId,
      }))
        void event;
      return { requests, taskId };
    };

    // 1. Make a 10-slide deck from this PDF.
    let round = 0;
    const deckRun = await ask(
      "Make a 10-slide deck from this PDF",
      (request) => {
        round += 1;
        if (round === 1)
          return [
            {
              argumentsJson: JSON.stringify({ fileId: pdf.fileId }),
              id: "call_read_pdf",
              name: "files.read",
              type: "tool_call",
            },
          ];
        if (round === 2) {
          const read = JSON.stringify(request.messages);
          const slides = pages.map((_, index) => {
            assert.match(
              read,
              new RegExp(`finding number ${index + 1} is`, "u"),
              "the model saw every page",
            );
            return {
              bullets: [
                `Finding ${index + 1}: drainage zone ${String.fromCharCode(65 + index)} needs inspection.`,
              ],
              notes: `From page ${index + 1} of the site review.`,
              title: `Finding ${index + 1}`,
            };
          });
          return [
            {
              argumentsJson: JSON.stringify({
                kind: "presentation",
                slides,
                subtitle: "From the site review PDF",
                title: "Site review findings",
              }),
              id: "call_create_deck",
              name: "documents.create",
              type: "tool_call",
            },
          ];
        }
        return "Here is the 10-slide deck.";
      },
    );
    const deckResult = JSON.stringify(deckRun.requests.at(-1)?.messages);
    assert.match(
      deckResult,
      /Created \\"Site review findings\\" \(PPTX, 10 slides\)/u,
    );
    assert.match(deckResult, /structure_valid/u);

    // 2. Add a column to this spreadsheet and total it.
    round = 0;
    const sheetRun = await ask(
      "Add a column to this spreadsheet and total it",
      (request) => {
        round += 1;
        if (round === 1)
          return [
            {
              argumentsJson: JSON.stringify({ fileId: workbook.fileId }),
              id: "call_read_sheet",
              name: "files.read",
              type: "tool_call",
            },
          ];
        if (round === 2) {
          assert.match(
            JSON.stringify(request.messages),
            /B4 = 990/u,
            "the model read the cells",
          );
          const cells = [
            { ref: "D1", value: "Total" },
            { ref: "D2", value: "=B2+C2" },
            { ref: "D3", value: "=B3+C3" },
            { ref: "D4", value: "=B4+C4" },
            { ref: "A5", value: "Total" },
            { ref: "B5", value: "=SUM(B2:B4)" },
            { ref: "C5", value: "=SUM(C2:C4)" },
            { ref: "D5", value: "=SUM(D2:D4)" },
          ];
          return [
            {
              argumentsJson: JSON.stringify({
                fileId: workbook.fileId,
                operations: [{ cells, op: "set_cells", sheet: "Costs" }],
              }),
              id: "call_edit_sheet",
              name: "documents.edit",
              type: "tool_call",
            },
          ];
        }
        return "Added a Total column and a totals row.";
      },
    );
    assert.match(
      JSON.stringify(sheetRun.requests.at(-1)?.messages),
      /Saved an edited copy as \\"costs \(edited\)\\" \(XLSX, 1 sheet\)/u,
    );

    const artifacts = generated
      .listArtifacts(scope)
      .map((entry) => generated.loadArtifact(scope, entry.artifactId)!);
    const deck = artifacts.find((artifact) => artifact.format === "pptx")!;
    const sheet = artifacts.find((artifact) => artifact.format === "xlsx")!;
    for (const artifact of [deck, sheet]) {
      assert.equal(artifact.verification.status, "passed");
      assert.ok(
        artifact.previews.length >= 1,
        "the artifact bundle contains its preview payload",
      );
      assert.equal(artifact.classification, "confidential");
    }
    assert.equal(deck.artifact.taskId, deckRun.taskId);
    assert.equal(
      documents.officeArtifactPreviews(deck.artifact.artifactId).length,
      0,
    );

    const deckText = await extractFile(
      Buffer.from(deck.bytes.bytesBase64, "base64"),
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    assert.equal(deckText.units.length, 10);
    assert.match(
      deckText.units[9]!.text,
      /Finding 10: drainage zone J needs inspection\./u,
    );
    const sheetText = await extractFile(
      Buffer.from(sheet.bytes.bytesBase64, "base64"),
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    assert.match(sheetText.units[0]!.text, /D3 = 2250\.5 \(formula =B3\+C3\)/u);
    assert.match(
      sheetText.units[0]!.text,
      /D5 = 6000\.5 \(formula =SUM\(D2:D4\)\)/u,
    );
    assert.deepEqual(
      files.officeFile("conversation_m6", workbook.fileId)!.bytes,
      workbookBefore,
      "the attached original is unchanged",
    );

    // 3. "Revise this" on the deck: read it, then edit it into a new version.
    round = 0;
    await ask(
      `Revise "Site review findings" (${deck.artifact.artifactId}): call zone J the north car park`,
      (request) => {
        round += 1;
        if (round === 1)
          return [
            {
              argumentsJson: JSON.stringify({
                artifactId: deck.artifact.artifactId,
                fromPart: 10,
              }),
              id: "call_read_deck",
              name: "documents.read",
              type: "tool_call",
            },
          ];
        if (round === 2) {
          assert.match(
            JSON.stringify(request.messages),
            /Slide 10\\n.*drainage zone J/u,
          );
          return [
            {
              argumentsJson: JSON.stringify({
                artifactId: deck.artifact.artifactId,
                operations: [
                  {
                    find: "drainage zone J",
                    op: "replace_text",
                    replace: "the north car park",
                  },
                ],
                title: "Site review findings v2",
              }),
              id: "call_revise_deck",
              name: "documents.edit",
              type: "tool_call",
            },
          ];
        }
        return "Revised.";
      },
    );
    const revised = generated
      .listArtifacts(scope)
      .map((entry) => generated.loadArtifact(scope, entry.artifactId)!)
      .find(
        (artifact) => artifact.artifact.title === "Site review findings v2",
      )!;
    const revisedText = await extractFile(
      Buffer.from(revised.bytes.bytesBase64, "base64"),
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    assert.match(
      revisedText.units[9]!.text,
      /Finding 10: the north car park needs inspection\./u,
    );
    assert.equal(
      generated.loadArtifact(scope, deck.artifact.artifactId)!.bytes.sha256,
      deck.bytes.sha256,
      "the first version is kept as it was",
    );
  } finally {
    worker.stop();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("Word, Excel and PowerPoint files are made in-app when the sandbox is not set up", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-inapp-docs-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "inapp-key" }),
    },
    profileId: "founder-alpha",
  });
  let guestCalls = 0;
  const worker = new IsolatedDocumentWorker({
    guest: {
      async execute() {
        guestCalls += 1;
        throw new Error("Teyrin's document sandbox is not set up.");
      },
    } as never,
  });
  // A real 1x1 PNG, as Electron's renderer would return.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=",
    "base64",
  );
  const drawn: string[] = [];
  let sheetId = "";
  try {
    const Documents = DesktopDocumentRuntime as unknown as new (
      options: unknown,
    ) => DesktopDocumentRuntime;
    const documents = new Documents({
      generatedRepository: new GeneratedArtifactRepositoryV2(store),
      previewDirectory: join(directory, "previews"),
      repository: new DocumentEngineRepository(store),
      session,
      taskEvents: { append: async () => undefined },
      worker,
    });
    const files = await DesktopWorkspaceFileRuntime.create(store, session);
    const authoring = new DocumentAuthoring(documents, files, {
      renderHtmlToPng: async (html, size) => {
        drawn.push(
          `${size.width}x${size.height}${size.scale ? `@${size.scale}` : ""}`,
        );
        assert.doesNotMatch(html, /<script/iu);
        return new Uint8Array(png);
      },
    });
    const plans = [
      {
        blocks: [
          { level: 1, text: "Plan", type: "heading" },
          {
            text: "Ship <b>documents</b> without a sandbox.",
            type: "paragraph",
          },
        ],
        kind: "document",
        title: "Plan",
      },
      {
        kind: "spreadsheet",
        sheets: [
          {
            columns: ["Item", "Cost"],
            name: "Costs",
            rows: [
              ["VM", 0],
              ["App", 1],
            ],
          },
        ],
        title: "Costs",
      },
      {
        kind: "presentation",
        slides: [{ bullets: ["Nothing to install"], title: "Documents" }],
        title: "Deck",
      },
    ];
    for (const plan of plans) {
      const outcome = await authoring.create(
        plan as never,
        "task_inapp",
        "request_inapp",
        undefined,
        "internal",
      );
      assert.ok(outcome.artifactId, outcome.message);
      if (plan.kind === "spreadsheet") sheetId = outcome.artifactId;
      assert.ok(outcome.checks?.includes("structure_valid"));
      assert.ok(outcome.checks?.includes("active_content_absent"));
      assert.ok(!outcome.checks?.includes("page_rendered"));
      assert.match(outcome.message, /drew the preview images/u);
      assert.ok(
        (documents.officeArtifactPreviews?.(outcome.artifactId) ?? []).length >=
          1,
      );
      // Stored as a verified artifact, so it can be read and edited later.
      assert.ok(documents.officeArtifact(outcome.artifactId));
      assert.ok((outcome.images ?? []).length >= 1);
    }
    let triedOfficeConversion = false;
    const pdfAuthoring = new DocumentAuthoring(documents, files, {
      renderHtmlToPdf: async () =>
        Buffer.from(
          "%PDF-1.4\nAn interrupted renderer wrote only a header and stopped.",
        ),
      convertDocxToPdf: async () => {
        triedOfficeConversion = true;
        return undefined;
      },
    });
    const pdf = await pdfAuthoring.create(
      {
        kind: "pdf",
        title: "Quarterly operations review",
        blocks: Array.from({ length: 55 }, (_, index) => ({
          type: "paragraph",
          text: `Finding ${index + 1}: All sources were checked against the quarterly operating plan.`,
        })),
      },
      "task_pdf_fallback",
      "request_pdf_fallback",
      undefined,
      "internal",
    );
    assert.equal(triedOfficeConversion, true);
    // The finished PDF can be read back, page by page, to check it.
    const readBack = await pdfAuthoring.read(pdf.artifactId!, 1);
    assert.match(readBack ?? "", /^Quarterly operations review \(PDF, /u);
    assert.match(readBack ?? "", /Finding 1:/u);
    const later = await pdfAuthoring.read(pdf.artifactId!, 2);
    assert.match(later ?? "", /Finding 55/u);
    assert.doesNotMatch(later ?? "", /Finding 1:/u);
    assert.equal(await pdfAuthoring.read("artifact_missing", 1), undefined);
    assert.ok(pdf.checks?.includes("pdf_cross_reference_valid"));
    assert.ok(pdf.checks?.includes("pdf14_fallback"));
    assert.ok(!pdf.checks?.includes("chromium_pdf"));
    const extractedPdf = await extractFile(pdf.bytes!, "application/pdf");
    assert.ok(extractedPdf.units.length > 1);
    assert.match(extractedPdf.units[0]!.text, /Quarterly operations review/u);
    assert.match(extractedPdf.units.at(-1)!.text, /Finding 55/u);
    assert.equal(
      Boolean(pdf.images?.length),
      Boolean(pdf.checks?.includes("page_rendered")),
    );
    const failedPreview = new DocumentAuthoring(documents, files, {
      renderHtmlToPng: async () => {
        throw new Error("Offscreen Chromium stopped painting.");
      },
    });
    for (const plan of plans) {
      const outcome = await failedPreview.create(
        plan as never,
        "task_no_preview",
        "request_no_preview",
        undefined,
        "internal",
      );
      assert.ok(outcome.artifactId, outcome.message);
      assert.match(outcome.message, /Image previews are unavailable/u);
      assert.match(outcome.message, /Preview:\n/u);
      assert.equal(outcome.images, undefined);
      assert.equal(
        documents.officeArtifactPreviews(outcome.artifactId).length,
        0,
      );
      assert.ok(documents.officeArtifact(outcome.artifactId));
    }
    assert.equal(guestCalls, 0, "the sandbox worker must not be needed");
    assert.ok(drawn.includes("794x1123@2"), drawn.join(" "));
    // Sharp pictures: the page is drawn at twice its size.
    assert.ok(drawn.includes("1280x720@2"), drawn.join(" "));
    assert.equal(drawn.filter((size) => size.endsWith("@2")).length, 3);
    // The live sheet behind the spreadsheet, for the viewer.
    const costs = await documents.readArtifactWorkbook(sheetId);
    assert.equal(costs?.sheets[0]?.name, "Costs");
    assert.equal(await documents.readArtifactWorkbook("missing"), undefined);
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("Wave 4: DocumentAuthoring repairs low-contrast brand and missing chart altText while preserving numbers", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-layout-repair-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "repair-key" }),
    },
    profileId: "founder-alpha",
  });
  const worker = new IsolatedDocumentWorker({
    guest: {
      async execute() {
        throw new Error("Teyrin's document sandbox is not set up.");
      },
    } as never,
  });
  try {
    const Documents = DesktopDocumentRuntime as unknown as new (
      options: unknown,
    ) => DesktopDocumentRuntime;
    const documents = new Documents({
      generatedRepository: new GeneratedArtifactRepositoryV2(store),
      previewDirectory: join(directory, "previews"),
      repository: new DocumentEngineRepository(store),
      session,
      taskEvents: { append: async () => undefined },
      worker,
    });
    const files = await DesktopWorkspaceFileRuntime.create(store, session);
    const authoring = new DocumentAuthoring(documents, files);
    const outcome = await authoring.create(
      {
        blocks: [
          {
            items: [{ label: "Total cost", value: "£4,070" }],
            type: "metrics",
          },
          {
            caption: "Quarterly spend...",
            chart: {
              categories: ["Q1", "Q2"],
              currency: "£",
              series: [{ name: "Spend", values: [1200, 4070] }],
              title: "Quarterly Spend",
              type: "bar",
            },
            title: "Quarterly Spend",
            type: "figure",
          },
        ],
        brandProfile: {
          accentColor: "CCCCCC",
          primaryColor: "DDDDDD",
        },
        kind: "document",
        title: "Layout Repair Integration",
      } as never,
      "task_layout_repair",
      "request_layout_repair",
      undefined,
      "internal",
    );
    assert.ok(outcome.artifactId, outcome.message);
    assert.ok(outcome.checks?.includes("layout_repaired"));
    assert.ok(outcome.checks?.includes("layout_structural_checked"));
    assert.ok(outcome.checks?.includes("layout_actual_render_not_run"));
    assert.equal(outcome.checks?.includes("layout_verified"), false);
    const extracted = await extractFile(
      outcome.bytes!,
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    const text = extracted.units.map((u) => u.text).join(" ");
    assert.match(text, /£4,070/u);
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("DocumentAuthoring exposes decision_brief, client_deck, and analytical_workbook templates end-to-end", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-doc-templates-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "templates-key" }),
    },
    profileId: "founder-alpha",
  });
  const worker = new IsolatedDocumentWorker({
    guest: {
      async execute() {
        throw new Error("Teyrin's document sandbox is not set up.");
      },
    } as never,
  });
  try {
    const Documents = DesktopDocumentRuntime as unknown as new (
      options: unknown,
    ) => DesktopDocumentRuntime;
    const documents = new Documents({
      generatedRepository: new GeneratedArtifactRepositoryV2(store),
      previewDirectory: join(directory, "previews"),
      repository: new DocumentEngineRepository(store),
      session,
      taskEvents: { append: async () => undefined },
      worker,
    });
    const files = await DesktopWorkspaceFileRuntime.create(store, session);
    const authoring = new DocumentAuthoring(documents, files);
    const brief = await authoring.create(
      {
        evidenceSummary: "Readiness gates passed across core checks.",
        nextActions: [
          {
            action: "Publish rollout checklist",
            owner: "Release lead",
            targetDate: "2027-01-10",
          },
        ],
        recommendation: "Proceed with phased rollout in January.",
        risks: ["Delayed vendor sign-off"],
        template: "decision_brief",
        title: "Rollout Decision Brief",
      } as never,
      "task_tpl_brief",
      "req_tpl_brief",
      undefined,
      "internal",
    );
    assert.ok(brief.artifactId, brief.message);

    const deck = await authoring.create(
      {
        decisionSlide: {
          bullets: ["Zero P0 incidents", "Unit cost down 12%"],
          takeaway: "Approve phase 2 expansion",
        },
        evidenceSlides: [{ takeaway: "Key metric improved." }],
        headlineTakeaway: "Q4 throughput improved by 18%.",
        template: "client_deck",
        title: "Client Review Deck",
      } as never,
      "task_tpl_deck",
      "req_tpl_deck",
      undefined,
      "internal",
    );
    assert.ok(deck.artifactId, deck.message);

    const wb = await authoring.create(
      {
        assumptions: [{ key: "Rate", unit: "GBP", value: 55 }],
        items: [{ hours: 80, name: "Build" }],
        rateAssumptionKey: "Rate",
        template: "analytical_workbook",
        title: "Project Budget Workbook",
      } as never,
      "task_tpl_wb",
      "req_tpl_wb",
      undefined,
      "internal",
    );
    assert.ok(wb.artifactId, wb.message);
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});
