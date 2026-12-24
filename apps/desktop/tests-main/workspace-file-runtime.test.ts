import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AuthenticatedControlPlaneSessionV2 } from "@teyrin/contracts";
import { WORKSPACE_FILE_V1_CONTRACT_VERSION } from "@teyrin/contracts";
import { pdfWithPages, xlsxWith } from "@teyrin/file-extraction/fixtures";
import { LocalStateStore } from "@teyrin/local-state";
import {
  WorkspaceFileRepository,
  workspaceFileContent,
} from "@teyrin/workspace-files";

import { fileTools } from "../src/main/chat-tools.js";
import { extractPdfOffMainThread } from "../src/main/pdf-extract-worker.js";
import {
  capUnits,
  DesktopWorkspaceFileRuntime,
  isActiveProjectFile,
  isConversationFile,
  MAX_VISION_IMAGE_BYTES,
  MAX_VISION_IMAGES_PER_REQUEST,
  ocrScannedPdfPage,
  renderScannedPdfPages,
  resizeVisionImageWithNativeImage,
  type LocalEmbeddingModelV1,
  type NativeImageFactoryV1,
  type ScannedPdfCommandRunnerV1,
  type ScanReaderV1,
  type VisionImageResizerV1,
} from "../src/main/workspace-file-runtime.js";

const scope = {
  tenantId: "tenant_test",
  userId: "user_test",
  workspaceId: "workspace_test",
} as const;
const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-08-23T00:00:00.000Z",
  capabilities: ["workspace.configure", "workspace.read"],
  contractVersion: "2026-08-13.1",
  deviceId: "device_test",
  expiresAt: "2099-08-23T00:00:00.000Z",
  processInstanceId: "process_test",
  scope,
  sessionId: "session_test",
  transport: "electron-ipc",
};

async function withRuntime(
  run: (context: {
    readonly directory: string;
    readonly runtime: DesktopWorkspaceFileRuntime;
    readonly store: LocalStateStore;
  }) => Promise<void>,
  embeddingModel?: () => Promise<LocalEmbeddingModelV1 | undefined>,
  imageResizer?: VisionImageResizerV1,
  scanReader?: ScanReaderV1,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-files-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: new Uint8Array(32).fill(7),
        keyId: "key_test",
      }),
    },
    profileId: "files_test",
  });
  try {
    const runtime = await DesktopWorkspaceFileRuntime.create(
      store,
      session,
      undefined,
      embeddingModel,
      imageResizer,
      undefined,
      scanReader,
    );
    await run({ directory, runtime, store });
  } finally {
    store.close();
    await rm(directory, { force: true, recursive: true });
  }
}

/** The files tools exactly as a chat run in this conversation gets them. */
function toolsFor(
  runtime: DesktopWorkspaceFileRuntime,
  conversationId: string,
) {
  const [list, search, read] = fileTools(
    {
      list: () => runtime.manifest(conversationId),
      read: (fileId, fromPart) =>
        runtime.read(conversationId, fileId, fromPart),
      search: (query, options) =>
        runtime.search(conversationId, query, options),
    },
    24_000,
  );
  return { list: list!, read: read!, search: search! };
}

test("project file filtering only narrows the active workspace view", () => {
  assert.equal(isActiveProjectFile({}, undefined), true);
  assert.equal(
    isActiveProjectFile({ projectId: "project_a" }, "project_a"),
    true,
  );
  assert.equal(
    isActiveProjectFile({ projectId: "project_a" }, "project_b"),
    false,
  );
  assert.equal(isActiveProjectFile({}, "project_a"), false);
});

test("a chat attachment belongs to its own conversation; knowledge to all", () => {
  assert.equal(
    isConversationFile({ destination: "workspace_knowledge" }, "c1"),
    true,
  );
  assert.equal(
    isConversationFile(
      { conversationId: "c1", destination: "chat_only" },
      "c1",
    ),
    true,
  );
  assert.equal(
    isConversationFile(
      { conversationId: "c1", destination: "chat_only" },
      "c2",
    ),
    false,
  );
});

test("units are kept whole, in order, up to the stored text limit", () => {
  const units = [1, 2, 3].map((index) => ({
    index,
    kind: "page" as const,
    label: `Page ${index}`,
    text: "x".repeat(40),
  }));
  assert.deepEqual(
    capUnits(units, 100).map((unit) => unit.index),
    [1, 2],
  );
  assert.equal(capUnits([units[0]!], 20)[0]!.text.length, 12);
});

test("a question about a 100-page PDF is answered from the right page, with its citation", async () => {
  await withRuntime(async ({ directory, runtime }) => {
    const pages = Array.from({ length: 100 }, (_, index) =>
      index === 56
        ? "The retaining wall drainage specification requires 150mm perforated pipe at 1 in 100 fall."
        : `Page ${index + 1} records routine site diary entries for plant, labour and deliveries on the day.`,
    );
    const path = join(directory, "site-manual.pdf");
    await writeFile(path, pdfWithPages(pages));
    const imported = await runtime.importSelectedFile(path, {
      conversationId: "conversation_a",
      destination: "chat_only",
    });
    assert.equal(imported.extractionStatus, "extracted");
    assert.equal(imported.extractionSummary, "100 pages");

    const manifest = await runtime.manifest("conversation_a");
    assert.equal(manifest.length, 1);
    assert.equal(manifest[0]!.parts.length, 100);
    assert.equal(
      manifest[0]!.inlineText,
      undefined,
      "a long file is listed, not pasted into the request",
    );

    const tools = toolsFor(runtime, "conversation_a");
    const listed = await tools.list.execute({}, undefined);
    assert.match(listed.content, /site-manual\.pdf \(100 pages\)/);
    assert.match(listed.content, /100 parts, Page 1 to Page 100/);

    const found = await tools.search.execute(
      { query: "What pipe does the retaining wall drainage need?" },
      undefined,
    );
    assert.equal(found.status, "success");
    assert.equal(found.classification, "confidential");
    const top = found.citations?.[0];
    assert.equal(top?.locator, `workspace-file://${imported.fileId}#page=57`);
    assert.equal(top?.title, "site-manual.pdf, page 57");
    assert.match(
      found.content,
      new RegExp(
        `^\\[source:${imported.fileId}\\.page57\\] .*\\n.*150mm perforated pipe`,
      ),
    );

    const read = await tools.read.execute(
      { fileId: imported.fileId, fromPart: 57 },
      undefined,
    );
    assert.match(read.content, /^\[source:\S+\.page57\] Page 57\n.*150mm/);
    assert.equal(read.citations?.[0]?.sourceId, `${imported.fileId}.page57`);

    // The citation the answer carries is checked against the stored file.
    assert.deepEqual(
      runtime.resolveCitation("conversation_a", {
        checksum: top!.checksum,
        displayLocator: top!.locator,
        sourceId: top!.sourceId,
        versionId: top!.versionId,
      }),
      top,
    );
    assert.equal(
      runtime.resolveCitation("conversation_b", {
        checksum: top!.checksum,
        displayLocator: top!.locator,
        sourceId: top!.sourceId,
        versionId: top!.versionId,
      }),
      undefined,
      "another conversation cannot cite this chat's attachment",
    );
    assert.equal(
      (
        await toolsFor(runtime, "conversation_b").read.execute(
          { fileId: imported.fileId },
          undefined,
        )
      ).status,
      "error",
    );
  });
});

test("a spreadsheet's cell values and formulas come back exactly", async () => {
  await withRuntime(async ({ directory, runtime }) => {
    const path = join(directory, "budget.xlsx");
    await writeFile(
      path,
      xlsxWith([
        {
          cells: [
            ["A1", "Line"],
            ["B1", "Cost"],
            ["A2", "Groundworks"],
            ["B2", 48_250],
            ["A3", "Scaffolding"],
            ["B3", 12_400.75],
            ["A4", "Total"],
            ["B4", 60_650.75, "SUM(B2:B3)"],
          ],
          name: "Costs",
        },
      ]),
    );
    const imported = await runtime.importSelectedFile(path, {
      destination: "workspace_knowledge",
    });
    assert.equal(imported.extractionSummary, "1 sheet");
    const tools = toolsFor(runtime, "any_conversation");
    const found = await tools.search.execute(
      { query: "scaffolding cost" },
      undefined,
    );
    assert.match(found.content, /B3 = 12400\.75/);
    assert.equal(found.citations?.[0]?.title, "budget.xlsx, sheet Costs");
    const manifest = await runtime.manifest("any_conversation");
    assert.match(
      manifest[0]!.inlineText ?? "",
      /B4 = 60650\.75 \(formula =SUM\(B2:B3\)\)/,
      "a short file is included whole",
    );
    assert.equal(
      manifest[0]!.unitCitations[0]!.sourceId,
      `${imported.fileId}.sheet1`,
    );
  });
});

test("images are kept for vision models in their own conversation only", async () => {
  await withRuntime(async ({ directory, runtime }) => {
    const path = join(directory, "photo.png");
    await writeFile(
      path,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]),
    );
    const imported = await runtime.importSelectedFile(path, {
      conversationId: "conversation_a",
      destination: "chat_only",
    });
    assert.equal(imported.extractionStatus, "not_requested");
    assert.match(imported.extractionSummary ?? "", /Image/);
    const [image] = runtime.images("conversation_a");
    assert.equal(image?.mediaType, "image/png");
    assert.match(image?.dataUrl ?? "", /^data:image\/png;base64,/);
    assert.deepEqual(runtime.images("conversation_b"), []);
    assert.deepEqual(await runtime.manifest("conversation_a"), []);
  });
});

test("a file whose bytes contradict its name is refused", async () => {
  await withRuntime(async ({ directory, runtime }) => {
    const path = join(directory, "report.pdf");
    await writeFile(path, "not a pdf");
    await assert.rejects(
      runtime.importSelectedFile(path, { destination: "workspace_knowledge" }),
      /does not look like a \.pdf file/,
    );
    assert.deepEqual(runtime.listFiles(), []);
  });
});

test("a local embedding model finds passages that share no words with the question", async () => {
  const calls: string[][] = [];
  const embedder: LocalEmbeddingModelV1 = {
    embed: async (texts) => {
      calls.push([...texts]);
      return texts.map((text) =>
        /automobile|vehicle/iu.test(text)
          ? Float32Array.from([1, 0])
          : Float32Array.from([0, 1]),
      );
    },
    model: "nomic-embed-text:latest",
  };
  await withRuntime(
    async ({ directory, runtime, store }) => {
      const path = join(directory, "fleet.pdf");
      await writeFile(
        path,
        pdfWithPages([
          "Concrete pours are booked through the site office.",
          "Every vehicle must be parked in the compound overnight.",
        ]),
      );
      const imported = await runtime.importSelectedFile(path, {
        destination: "workspace_knowledge",
      });
      await runtime.embeddingsSettled();
      const stored = new WorkspaceFileRepository(store).loadEmbeddings(
        scope,
        imported.fileId,
        1,
        embedder.model,
      );
      assert.equal(stored?.dimensions, 2);
      assert.equal(stored?.chunkIds.length, 2);
      const [hit] = await runtime.search("conversation_a", "automobile");
      assert.equal(hit?.citation.title, "fleet.pdf, page 2");
      assert.equal(
        calls.length,
        2,
        "chunks are embedded once and the query once",
      );
    },
    async () => embedder,
  );
});

test("files stored before extraction existed are read on first use", async () => {
  await withRuntime(async ({ runtime, store }) => {
    const bytes = pdfWithPages(["Alpha", "Beta", "Gamma"]);
    const content = workspaceFileContent(bytes, "application/pdf");
    const now = new Date().toISOString();
    new WorkspaceFileRepository(store).importFile(
      {
        content,
        file: {
          classification: "confidential",
          contractVersion: WORKSPACE_FILE_V1_CONTRACT_VERSION,
          createdAt: now,
          destination: "workspace_knowledge",
          displayName: "old.pdf",
          extractionStatus: "unsupported",
          fileId: "file_0b5e1c9e-3f7a-4b8e-9a51-2a8c3d1e0f42",
          mediaType: "application/pdf",
          revision: 1,
          scope,
          sha256: content.sha256,
          sizeBytes: content.sizeBytes,
          status: "ready",
          updatedAt: now,
        },
      },
      "file_import_legacy",
    );
    assert.equal(runtime.listFiles()[0]!.extractionStatus, "unsupported");
    const manifest = await runtime.manifest("conversation_a");
    assert.equal(manifest[0]!.summary, "3 pages");
    assert.equal(runtime.listFiles()[0]!.extractionStatus, "extracted");
    assert.equal(runtime.listFiles()[0]!.extractionSummary, "3 pages");
  });
});

function fakePng(sizeBytes: number): Buffer {
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const payload = Buffer.alloc(Math.max(header.length, sizeBytes), 0x42);
  header.copy(payload, 0);
  return payload;
}

test("workspace-knowledge images and images up to 2 MB are surfaced for vision routes", async () => {
  await withRuntime(async ({ directory, runtime }) => {
    const knowledgePath = join(directory, "diagram.png");
    const chatPath = join(directory, "screenshot-1mb.png");
    await writeFile(knowledgePath, fakePng(64_000));
    await writeFile(chatPath, fakePng(1_200_000));

    await runtime.importSelectedFile(knowledgePath, {
      destination: "workspace_knowledge",
    });
    await runtime.importSelectedFile(chatPath, {
      conversationId: "conversation_a",
      destination: "chat_only",
    });

    // Conversation A sees its 1.2 MB chat attachment FIRST, then workspace knowledge.
    const imagesA = runtime.images("conversation_a");
    assert.deepEqual(
      imagesA.map((image) => image.displayName),
      ["screenshot-1mb.png", "diagram.png"],
    );
    assert.equal(imagesA[0]?.mediaType, "image/png");

    // Conversation B still sees workspace-knowledge images, but never A's chat_only image.
    const imagesB = runtime.images("conversation_b");
    assert.deepEqual(
      imagesB.map((image) => image.displayName),
      ["diagram.png"],
    );
  });
});

test("oversized images (> 2 MB) are resized instead of silently dropped, and request limits are enforced", async () => {
  const resizeCalls: {
    byteLength: number;
    maxBytes: number;
    mediaType: string;
  }[] = [];
  const fakeResizer: VisionImageResizerV1 = (bytes, mediaType, maxBytes) => {
    resizeCalls.push({ byteLength: bytes.byteLength, maxBytes, mediaType });
    // Simulate JPEG recompression down to 250 KB.
    return {
      bytes: new Uint8Array(250_000).fill(0xff),
      mediaType: "image/jpeg",
    };
  };

  await withRuntime(
    async ({ directory, runtime }) => {
      const oversizedPath = join(directory, "huge-photo.png");
      await writeFile(oversizedPath, fakePng(MAX_VISION_IMAGE_BYTES + 400_000));
      await runtime.importSelectedFile(oversizedPath, {
        conversationId: "conversation_a",
        destination: "chat_only",
      });

      const [resized] = runtime.images("conversation_a");
      assert.ok(resized, "oversized photo should be resized and kept");
      assert.equal(resized.displayName, "huge-photo.png");
      assert.equal(resized.mediaType, "image/jpeg");
      assert.match(resized.dataUrl, /^data:image\/jpeg;base64,/u);
      assert.equal(resizeCalls.length, 1);
      assert.equal(
        resizeCalls[0]?.byteLength,
        MAX_VISION_IMAGE_BYTES + 400_000,
      );
      assert.equal(resizeCalls[0]?.maxBytes, MAX_VISION_IMAGE_BYTES);

      // Verify per-request count cap (MAX_VISION_IMAGES_PER_REQUEST).
      for (let i = 0; i < MAX_VISION_IMAGES_PER_REQUEST + 2; i++) {
        const extra = join(directory, `extra-${i}.png`);
        await writeFile(extra, fakePng(1_024));
        await runtime.importSelectedFile(extra, {
          destination: "workspace_knowledge",
        });
      }
      const capped = runtime.images("conversation_a");
      assert.equal(capped.length, MAX_VISION_IMAGES_PER_REQUEST);
      assert.equal(
        capped[0]?.displayName,
        "huge-photo.png",
        "chat_only attachment stays prioritized ahead of workspace knowledge",
      );
    },
    undefined,
    fakeResizer,
  );
});

test("resizeVisionImageWithNativeImage downscales dimensions and JPEG quality until within budget", () => {
  const attempts: { quality: number; width: number }[] = [];
  const makeImage = (width: number, height: number) => ({
    getSize: () => ({ height, width }),
    isEmpty: () => false,
    resize: (options: {
      readonly height?: number;
      readonly width?: number;
    }) => {
      const nextWidth =
        options.width ??
        Math.round((width * (options.height ?? height)) / height);
      const nextHeight =
        options.height ?? Math.round((height * nextWidth) / width);
      return makeImage(nextWidth, nextHeight);
    },
    toJPEG: (quality: number) => {
      attempts.push({ quality, width });
      // Produce a deterministic size proportional to width * quality so we test stepping down.
      const simulatedBytes = Math.round(width * quality * 15);
      return Buffer.alloc(simulatedBytes, 0xaa);
    },
  });
  const factory: NativeImageFactoryV1 = {
    createFromBuffer: () => makeImage(4000, 3000),
  };

  const oversized = new Uint8Array(3_000_000);
  const result = resizeVisionImageWithNativeImage(
    factory,
    oversized,
    "image/png",
    2_000_000,
  );
  assert.ok(result);
  assert.equal(result.mediaType, "image/jpeg");
  assert.ok(result.bytes.byteLength <= 2_000_000);
  assert.equal(attempts[0]?.width, 2048);
  assert.equal(attempts[0]?.quality, 85);
  // At 2048 * 85 * 15 = 2,611,200 (> 2 MB), then 2048 * 75 * 15 = 2,304,000 (> 2 MB),
  // then 2048 * 65 * 15 = 1,996,800 (<= 2 MB) -> fits on 3rd attempt!
  assert.equal(attempts.length, 3);
  assert.equal(attempts[2]?.quality, 65);

  // Empty image returns undefined cleanly.
  const emptyFactory: NativeImageFactoryV1 = {
    createFromBuffer: () => ({
      getSize: () => ({ height: 0, width: 0 }),
      isEmpty: () => true,
      resize: () => {
        throw new Error("should not resize empty image");
      },
      toJPEG: () => Buffer.alloc(0),
    }),
  };
  assert.equal(
    resizeVisionImageWithNativeImage(
      emptyFactory,
      oversized,
      "image/png",
      2_000_000,
    ),
    undefined,
  );
});

test("extractPdfOffMainThread runs in worker_threads and falls back safely when worker script is absent", async () => {
  const bytes = pdfWithPages([
    "Off-main-thread page one has plenty of readable narrative text.",
    "Off-main-thread page two also has plenty of readable narrative text.",
  ]);
  const workerRes = await extractPdfOffMainThread(bytes);
  assert.equal(workerRes.pageCount, 2);
  assert.equal(workerRes.isLikelyScanned, false);
  assert.deepEqual(workerRes.scannedPages, []);
  assert.match(workerRes.units[0]!.text, /Off-main-thread page one/u);
  assert.ok(bytes.byteLength > 0, "caller bytes stay intact after transfer");

  const fallbackRes = await extractPdfOffMainThread(bytes, {
    workerScriptPath: join(tmpdir(), "definitely-missing-pdf-worker.js"),
  });
  assert.equal(fallbackRes.pageCount, 2);
  assert.match(fallbackRes.units[1]!.text, /Off-main-thread page two/u);
});

test("the words on scanned pages are read when a file is attached, then found by search", async () => {
  await withRuntime(
    async ({ directory, runtime }) => {
      const path = join(directory, "letter-scan.pdf");
      await writeFile(path, pdfWithPages(["", "", ""]));
      const file = await runtime.importSelectedFile(path, {
        conversationId: "conversation_scan_read",
        destination: "chat_only",
      });
      assert.equal(file.extractionStatus, "extracted");
      const [listed] = await runtime.manifest("conversation_scan_read");
      assert.deepEqual(listed!.scannedPages, [3], "one page stays unread");
      const [hit] = await runtime.search(
        "conversation_scan_read",
        "boiler warranty",
        { limit: 3 },
      );
      assert.match(hit!.chunk.text, /boiler warranty ends in March/u);
    },
    undefined,
    undefined,
    async (_pdf, pages) => {
      assert.deepEqual(pages, [1, 2, 3]);
      return new Map([
        [1, "Dear customer"],
        [2, "Your boiler warranty ends in March 2027."],
      ]);
    },
  );
});

test("scanned PDF pages are clearly annotated in summary, manifest metadata, and unit text", async () => {
  await withRuntime(async ({ directory, runtime }) => {
    const mixedPath = join(directory, "mixed-scan.pdf");
    await writeFile(
      mixedPath,
      pdfWithPages([
        "Page one contains complete typed engineering specification text.",
        "Page two contains complete typed schedule and budget figures.",
        "",
      ]),
    );
    const mixed = await runtime.importSelectedFile(mixedPath, {
      conversationId: "conversation_scan",
      destination: "chat_only",
    });
    assert.equal(mixed.extractionStatus, "extracted");
    assert.match(mixed.extractionSummary ?? "", /Page 3 appears scanned/u);

    const manifest = await runtime.manifest("conversation_scan");
    assert.equal(manifest.length, 1);
    assert.deepEqual(manifest[0]!.scannedPages, [3]);
    assert.equal(manifest[0]!.isLikelyScanned, false);

    const page3 = await runtime.read("conversation_scan", mixed.fileId, 3);
    assert.ok(page3);
    assert.match(
      page3.content,
      /Page 3 appears to be a scanned image with little or no selectable text\./u,
    );

    const fullyScannedPath = join(directory, "all-scanned.pdf");
    await writeFile(fullyScannedPath, pdfWithPages(["", "", ""]));
    const fullyScanned = await runtime.importSelectedFile(fullyScannedPath, {
      conversationId: "conversation_scan",
      destination: "chat_only",
    });
    assert.equal(fullyScanned.extractionStatus, "unsupported");
    assert.match(fullyScanned.extractionSummary ?? "", /scanned/u);
  });
});

test("renderScannedPdfPages and ocrScannedPdfPage return structured guidance when tools are unavailable and OCR text when available", async () => {
  const samplePdf = pdfWithPages(["", ""]);

  // Case 1: pdftoppm / WSL missing -> graceful guidance, never throws.
  const unavailableRunner: ScannedPdfCommandRunnerV1 = {
    run: async () => ({
      exitCode: 127,
      stderr: "pdftoppm: command not found",
      stdout: "",
    }),
  };
  const noRender = await renderScannedPdfPages(samplePdf, [1, 2], {
    platform: "win32",
    runner: unavailableRunner,
  });
  assert.equal(noRender.available, false);
  assert.deepEqual(noRender.pages, []);
  assert.match(noRender.guidance ?? "", /pdftoppm/u);

  const noOcr = await ocrScannedPdfPage(samplePdf, 2, {
    platform: "win32",
    runner: unavailableRunner,
  });
  assert.equal(noOcr.available, false);
  assert.equal(noOcr.page, 2);
  assert.match(noOcr.guidance ?? "", /pdftoppm/u);

  // Cases 2 and 3 map real temp files into WSL (/mnt/c/...), which needs a
  // Windows temp folder; on macOS and Linux they cannot run.
  if (process.platform !== "win32") return;

  // Case 2: pdftoppm succeeds, tesseract missing -> returns rendered PNG + guidance.
  const seenCommands: { args: readonly string[]; command: string }[] = [];
  const fakePngBytes = fakePng(128);
  const wslPathToHost = (wslPath: string): string => {
    const match = /^\/mnt\/([a-z])\/(.*)$/u.exec(wslPath);
    return match
      ? `${match[1]!.toUpperCase()}:\\${match[2]!.replace(/\//gu, "\\")}`
      : wslPath;
  };
  const renderOnlyRunner: ScannedPdfCommandRunnerV1 = {
    run: async (command, args) => {
      seenCommands.push({ args, command });
      if (args.includes("pdftoppm")) {
        const prefix = args.at(-1)!;
        await writeFile(`${wslPathToHost(prefix)}.png`, fakePngBytes);
        return { exitCode: 0, stderr: "", stdout: "" };
      }
      return { exitCode: 127, stderr: "tesseract: not found", stdout: "" };
    },
  };
  const renderOnlyOcr = await ocrScannedPdfPage(samplePdf, 1, {
    platform: "win32",
    runner: renderOnlyRunner,
  });
  assert.equal(renderOnlyOcr.available, false);
  assert.ok(renderOnlyOcr.renderedImage);
  assert.match(
    renderOnlyOcr.renderedImage.dataUrl,
    /^data:image\/png;base64,/u,
  );
  assert.match(renderOnlyOcr.guidance ?? "", /tesseract/u);
  assert.equal(seenCommands[0]?.command, "wsl.exe");
  assert.equal(seenCommands[0]?.args[1], "pdftoppm");

  // Case 3: Both pdftoppm and tesseract succeed via runtime helper.
  const fullOcrRunner: ScannedPdfCommandRunnerV1 = {
    run: async (_command, args) => {
      if (args.includes("pdftoppm")) {
        const prefix = args.at(-1)!;
        await writeFile(`${wslPathToHost(prefix)}.png`, fakePngBytes);
        return { exitCode: 0, stderr: "", stdout: "" };
      }
      return {
        exitCode: 0,
        stderr: "",
        stdout: "Scanned invoice total: GBP 450.00\n",
      };
    },
  };
  await withRuntime(async ({ directory, runtime }) => {
    const scannedPath = join(directory, "invoice-scan.pdf");
    await writeFile(scannedPath, samplePdf);
    const imported = await runtime.importSelectedFile(scannedPath, {
      conversationId: "conversation_ocr",
      destination: "chat_only",
    });
    const ocrResult = await runtime.ocrScannedPdfPage(
      "conversation_ocr",
      imported.fileId,
      2,
      { platform: "win32", runner: fullOcrRunner },
    );
    assert.ok(ocrResult);
    assert.equal(ocrResult.available, true);
    assert.equal(ocrResult.page, 2);
    assert.equal(ocrResult.text, "Scanned invoice total: GBP 450.00");
    assert.equal(ocrResult.toolUsed, "wsl-tesseract");
    assert.ok(ocrResult.renderedImage);

    // Another conversation cannot OCR a chat_only attachment.
    const denied = await runtime.ocrScannedPdfPage(
      "other_conversation",
      imported.fileId,
      2,
      { platform: "win32", runner: fullOcrRunner },
    );
    assert.equal(denied, undefined);
  });
});
