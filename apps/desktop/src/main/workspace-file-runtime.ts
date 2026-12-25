import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import type * as ContextEngineModule from "@teyrin/context-engine" with {
  "resolution-mode": "import",
};
import type {
  AuthenticatedControlPlaneSessionV2,
  DataClassification,
  SourceCitation,
  WorkspaceFileExtractionStatusV1,
  WorkspaceFileImportRequestV1,
  WorkspaceFileSummaryV1,
  WorkspaceFileV1,
} from "@teyrin/contracts" with { "resolution-mode": "import" };
import type * as ContractsModule from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type * as FileExtractionModule from "@teyrin/file-extraction" with {
  "resolution-mode": "import",
};
import type {
  ExtractedChunk,
  ExtractedUnit,
  PdfExtractionResult,
} from "@teyrin/file-extraction" with { "resolution-mode": "import" };
import type * as FilesystemGrantsModule from "@teyrin/filesystem-grants" with {
  "resolution-mode": "import",
};
import type { LocalStateStore } from "@teyrin/local-state" with {
  "resolution-mode": "import",
};
import type * as WorkspaceFilesModule from "@teyrin/workspace-files" with {
  "resolution-mode": "import",
};

import {
  type FileSearchHitV1,
  type IndexedFileV1,
  parseUnitLocator,
  unitCitation,
  WorkspaceFileSearch,
} from "./file-search.js";
import {
  buildSafeLimaHostEnv,
  DEFAULT_LIMA_INSTANCE_NAME,
  LIMA_SANDBOX_USER,
  resolveLimactlPath,
} from "./lima-vm.js";
import { drawPagesOnMac, readPagesOnMac } from "./mac-page-reader.js";
import type { PictureV1 } from "./picture-sources.js";
import { uprightPhoto } from "./upright-photo.js";
import { resolveMacOsBinary } from "./macos-path.js";
import { extractPdfOffMainThread } from "./pdf-extract-worker.js";

const MAX_IMPORT_BYTES = 33_554_432;
export const MAX_PASTED_IMAGE_BYTES = 10 * 1024 * 1024;
export const ALLOWED_PASTED_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
export type PastedImageMimeTypeV1 =
  (typeof ALLOWED_PASTED_IMAGE_MIME_TYPES)[number];
const PASTED_IMAGE_EXTENSION: Readonly<Record<PastedImageMimeTypeV1, string>> =
  {
    "image/gif": ".gif",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
  };
/** Derived text the store accepts per file. */
const MAX_DERIVED_CHARACTERS = 1_000_000;
/** A file this short is put in the request whole; longer ones are listed. */
const INLINE_TEXT_CHARACTERS = 8_000;
/** How much one files.read call returns. */
const READ_CHARACTERS = 12_000;
/** The largest picture a Word file or slide accepts. */
const MAX_REUSED_PICTURE_BYTES = 5 * 1024 * 1024;
/** Maximum raw bytes per image sent to a vision route (resized automatically if larger). */
export const MAX_VISION_IMAGE_BYTES = 2_000_000;
/** Maximum images surfaced in a single vision request. */
export const MAX_VISION_IMAGES_PER_REQUEST = 8;
/** Maximum combined raw image bytes surfaced in a single vision request. */
export const MAX_VISION_TOTAL_BYTES = 8_000_000;
const VISION_RESIZE_MAX_DIMENSIONS = [
  2048, 1600, 1280, 1024, 768, 512,
] as const;
const VISION_JPEG_QUALITIES = [85, 75, 65, 50] as const;
const EMBEDDING_BATCH = 32;
const OFFICE_FORMATS: Partial<
  Record<WorkspaceFileSummaryV1["mediaType"], "docx" | "pptx" | "xlsx">
> = {
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    "pptx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "docx",
};
const QUERY_EMBEDDING_TIMEOUT_MS = 3_000;

/** A local embedding model, reached only on loopback. */
export interface LocalEmbeddingModelV1 {
  readonly embed: (
    texts: readonly string[],
    signal?: AbortSignal,
  ) => Promise<readonly Float32Array[]>;
  readonly model: string;
}

/** What a conversation is told about one of its files. */
export interface WorkspaceFileManifestEntryV1 {
  readonly classification: DataClassification;
  readonly displayName: string;
  readonly fileId: string;
  /** The whole text, when it is short enough to include. */
  readonly inlineText?: string;
  readonly isLikelyScanned?: boolean;
  readonly mediaType: WorkspaceFileSummaryV1["mediaType"];
  readonly parts: readonly { readonly index: number; readonly label: string }[];
  readonly scannedPages?: readonly number[];
  readonly summary: string;
  readonly unitCitations: readonly SourceCitation[];
  readonly warnings?: readonly string[];
}

export interface ScannedPdfCommandResultV1 {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
}

/** The words on the given scanned pages, for those that could be read. */
export type ScanReaderV1 = (
  pdf: Uint8Array,
  pages: readonly number[],
) => Promise<ReadonlyMap<number, string>>;

const defaultScanReader: ScanReaderV1 = async (pdf, pages) => {
  if (process.platform === "darwin") return readPagesOnMac(pdf, pages);
  const words = new Map<number, string>();
  if (process.platform !== "linux") return words;
  // The package brings poppler and tesseract; without them this stops at once.
  for (const page of pages) {
    const read = await ocrScannedPdfPage(pdf, page);
    if (!read.available) break;
    if (read.text?.trim()) words.set(page, read.text);
  }
  return words;
};

export interface ScannedPdfCommandRunnerV1 {
  readonly run: (
    command: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<ScannedPdfCommandResultV1>;
}

export interface RenderedScannedPdfPageV1 {
  readonly bytes: Uint8Array;
  readonly dataUrl: string;
  readonly mediaType: "image/png";
  readonly page: number;
}

export interface RenderScannedPdfPagesOptionsV1 {
  /** DPI for `pdftoppm` rendering (72..300). Defaults to 150. */
  readonly dpi?: number;
  /** Maximum pages to render in a single call. Defaults to 8. */
  readonly maxPages?: number;
  /** Platform override for testing (`"win32"` uses `wsl.exe`). */
  readonly platform?: NodeJS.Platform;
  /** Custom command runner for testing. */
  readonly runner?: ScannedPdfCommandRunnerV1;
  /** Per-page command timeout in milliseconds. Defaults to 15,000. */
  readonly timeoutMs?: number;
}

export interface RenderScannedPdfPagesResultV1 {
  readonly available: boolean;
  readonly guidance?: string;
  readonly pages: readonly RenderedScannedPdfPageV1[];
  readonly toolUsed?:
    "lima-pdftoppm" | "macos-pdfkit" | "pdftoppm" | "wsl-pdftoppm";
}

export interface OcrScannedPdfPageOptionsV1 extends RenderScannedPdfPagesOptionsV1 {
  /** Tesseract language code (alphanumeric / `+` / `_`). Defaults to `"eng"`. */
  readonly language?: string;
}

export interface OcrScannedPdfPageResultV1 {
  readonly available: boolean;
  readonly guidance?: string;
  readonly page: number;
  readonly renderedImage?: RenderedScannedPdfPageV1;
  readonly text?: string;
  readonly toolUsed?: "tesseract" | "wsl-tesseract" | "lima-tesseract";
}

export type PdfOffMainThreadExtractorV1 = (
  bytes: Uint8Array,
) => Promise<PdfExtractionResult>;

export interface WorkspaceFileReadV1 {
  readonly citations: readonly SourceCitation[];
  readonly classification: DataClassification;
  readonly content: string;
}

export type VisionImageMediaType = "image/jpeg" | "image/png" | "image/webp";

export interface ResizedVisionImageV1 {
  readonly bytes: Uint8Array;
  readonly mediaType: VisionImageMediaType;
}

export type VisionImageResizerV1 = (
  bytes: Uint8Array,
  mediaType: VisionImageMediaType,
  maxBytes: number,
) => ResizedVisionImageV1 | undefined;

/** Minimal Electron nativeImage surface used for automatic vision image downscaling. */
export interface NativeImageLikeV1 {
  getSize(): { readonly height: number; readonly width: number };
  isEmpty(): boolean;
  resize(options: {
    readonly height?: number;
    readonly quality?: "best" | "better" | "good";
    readonly width?: number;
  }): NativeImageLikeV1;
  toBitmap?(): Buffer;
  toJPEG(quality: number): Buffer;
}

export interface NativeImageFactoryV1 {
  createFromBitmap?(
    buffer: Buffer,
    options: { readonly height: number; readonly width: number },
  ): NativeImageLikeV1;
  createFromBuffer(buffer: Buffer): NativeImageLikeV1;
}

export interface WorkspaceImageAttachmentV1 {
  readonly classification: DataClassification;
  readonly dataUrl: string;
  readonly displayName: string;
  readonly fileId: string;
  readonly mediaType: VisionImageMediaType;
}

interface ReadableFile {
  readonly file: IndexedFileV1;
  readonly isLikelyScanned?: boolean;
  readonly mediaType: WorkspaceFileSummaryV1["mediaType"];
  readonly scannedPages?: readonly number[];
  readonly summary: string;
  readonly units: readonly ExtractedUnit[];
  readonly warnings?: readonly string[];
}

export class DesktopWorkspaceFileRuntime {
  readonly #FilesystemGrant: typeof FilesystemGrantsModule.FilesystemGrant;
  readonly #assertWorkspaceFileImportRequestV1: typeof ContractsModule.assertWorkspaceFileImportRequestV1;
  readonly #contractVersion: typeof ContractsModule.WORKSPACE_FILE_V1_CONTRACT_VERSION;
  readonly #extraction: typeof FileExtractionModule;
  readonly #imageResizer: VisionImageResizerV1;
  readonly #pdfExtractor: PdfOffMainThreadExtractorV1;
  readonly #scanReader: ScanReaderV1;
  readonly #repository: WorkspaceFilesModule.WorkspaceFileRepository;
  readonly #workspaceFileContent: typeof WorkspaceFilesModule.workspaceFileContent;
  readonly #dependencies: {
    readonly FilesystemGrant: typeof FilesystemGrantsModule.FilesystemGrant;
    readonly WorkspaceFileRepository: typeof WorkspaceFilesModule.WorkspaceFileRepository;
    readonly assertWorkspaceFileImportRequestV1: typeof ContractsModule.assertWorkspaceFileImportRequestV1;
    readonly contextEngine: typeof ContextEngineModule;
    readonly contractVersion: typeof ContractsModule.WORKSPACE_FILE_V1_CONTRACT_VERSION;
    readonly extraction: typeof FileExtractionModule;
    readonly imageResizer: VisionImageResizerV1;
    readonly pdfExtractor: PdfOffMainThreadExtractorV1;
    readonly scanReader: ScanReaderV1;
    readonly workspaceFileContent: typeof WorkspaceFilesModule.workspaceFileContent;
  };
  readonly #localState: LocalStateStore;
  readonly #projectRuntimes: Map<string, DesktopWorkspaceFileRuntime>;
  readonly #search: WorkspaceFileSearch;
  /** Units read from files, keyed by file id, for this process's lifetime. */
  readonly #readable = new Map<string, ReadableFile>();
  /** Pages drawn from CAD files, kept while they are being looked at. */
  readonly #cadPages = new Map<string, Uint8Array>();
  /** Older files already tried and found to have no readable text. */
  readonly #unreadable = new Set<string>();
  #embeddings: Promise<void> = Promise.resolve();

  private constructor(
    localState: LocalStateStore,
    private readonly session: AuthenticatedControlPlaneSessionV2,
    private readonly projectId: string | undefined,
    private readonly embeddingModel: () => Promise<
      LocalEmbeddingModelV1 | undefined
    >,
    dependencies: {
      readonly FilesystemGrant: typeof FilesystemGrantsModule.FilesystemGrant;
      readonly WorkspaceFileRepository: typeof WorkspaceFilesModule.WorkspaceFileRepository;
      readonly assertWorkspaceFileImportRequestV1: typeof ContractsModule.assertWorkspaceFileImportRequestV1;
      readonly contextEngine: typeof ContextEngineModule;
      readonly contractVersion: typeof ContractsModule.WORKSPACE_FILE_V1_CONTRACT_VERSION;
      readonly extraction: typeof FileExtractionModule;
      readonly imageResizer: VisionImageResizerV1;
      readonly pdfExtractor: PdfOffMainThreadExtractorV1;
      readonly scanReader: ScanReaderV1;
      readonly workspaceFileContent: typeof WorkspaceFilesModule.workspaceFileContent;
    },
    projectRuntimes?: Map<string, DesktopWorkspaceFileRuntime>,
  ) {
    this.#FilesystemGrant = dependencies.FilesystemGrant;
    this.#assertWorkspaceFileImportRequestV1 =
      dependencies.assertWorkspaceFileImportRequestV1;
    this.#contractVersion = dependencies.contractVersion;
    this.#dependencies = dependencies;
    this.#extraction = dependencies.extraction;
    this.#imageResizer = dependencies.imageResizer;
    this.#localState = localState;
    this.#pdfExtractor = dependencies.pdfExtractor;
    this.#scanReader = dependencies.scanReader;
    this.#projectRuntimes =
      projectRuntimes ?? new Map<string, DesktopWorkspaceFileRuntime>();
    this.#repository = new dependencies.WorkspaceFileRepository(localState);
    this.#workspaceFileContent = dependencies.workspaceFileContent;
    this.#search = new WorkspaceFileSearch(dependencies.contextEngine);
    this.#projectRuntimes.set(
      projectId === undefined ? "root:" : `proj:${projectId}`,
      this,
    );
  }

  /** Returns a project-scoped file runtime sharing storage without mutating this instance. */
  public forProject(
    projectId: string | undefined,
  ): DesktopWorkspaceFileRuntime {
    if (projectId === this.projectId) {
      return this;
    }
    const key = projectId === undefined ? "root:" : `proj:${projectId}`;
    const existing = this.#projectRuntimes.get(key);
    if (existing) {
      return existing;
    }
    const scoped = new DesktopWorkspaceFileRuntime(
      this.#localState,
      this.session,
      projectId,
      this.embeddingModel,
      this.#dependencies,
      this.#projectRuntimes,
    );
    this.#projectRuntimes.set(key, scoped);
    return scoped;
  }

  static async create(
    localState: LocalStateStore,
    session: AuthenticatedControlPlaneSessionV2,
    projectId?: string,
    embeddingModel: () => Promise<
      LocalEmbeddingModelV1 | undefined
    > = async () => undefined,
    imageResizer?: VisionImageResizerV1,
    pdfExtractor: PdfOffMainThreadExtractorV1 = extractPdfOffMainThread,
    scanReader: ScanReaderV1 = defaultScanReader,
  ): Promise<DesktopWorkspaceFileRuntime> {
    const [
      contextEngine,
      contracts,
      extraction,
      filesystem,
      workspaceFiles,
      resolvedResizer,
    ] = await Promise.all([
      import("@teyrin/context-engine"),
      import("@teyrin/contracts"),
      import("@teyrin/file-extraction"),
      import("@teyrin/filesystem-grants"),
      import("@teyrin/workspace-files"),
      imageResizer
        ? Promise.resolve(imageResizer)
        : loadDefaultVisionImageResizer(),
    ]);
    return new DesktopWorkspaceFileRuntime(
      localState,
      session,
      projectId,
      embeddingModel,
      {
        FilesystemGrant: filesystem.FilesystemGrant,
        WorkspaceFileRepository: workspaceFiles.WorkspaceFileRepository,
        assertWorkspaceFileImportRequestV1:
          contracts.assertWorkspaceFileImportRequestV1,
        contextEngine,
        contractVersion: contracts.WORKSPACE_FILE_V1_CONTRACT_VERSION,
        extraction,
        imageResizer: resolvedResizer,
        pdfExtractor,
        scanReader,
        workspaceFileContent: workspaceFiles.workspaceFileContent,
      },
    );
  }

  importSelectedFile(
    selectedPath: string,
    request: WorkspaceFileImportRequestV1,
  ): Promise<WorkspaceFileSummaryV1> {
    this.#assertWorkspaceFileImportRequestV1(request);
    return this.#importSelectedFile(selectedPath, request);
  }

  /**
   * Imports a clipboard-pasted image from a validated base64 data URL or raw
   * base64 payload, strictly enforcing MIME allowlist, magic bytes, and 10 MB cap.
   */
  async importPastedImage(input: {
    readonly bytes: Uint8Array;
    readonly displayName: string;
    readonly mimeType: PastedImageMimeTypeV1;
    readonly request: WorkspaceFileImportRequestV1;
  }): Promise<WorkspaceFileSummaryV1> {
    this.#assertWorkspaceFileImportRequestV1(input.request);
    if (!ALLOWED_PASTED_IMAGE_MIME_TYPES.includes(input.mimeType)) {
      throw new TypeError("Unsupported pasted image MIME type.");
    }
    if (
      !(input.bytes instanceof Uint8Array) ||
      input.bytes.byteLength === 0 ||
      input.bytes.byteLength > MAX_PASTED_IMAGE_BYTES
    ) {
      throw new TypeError(
        `Pasted image must be between 1 byte and ${MAX_PASTED_IMAGE_BYTES} bytes.`,
      );
    }
    const safeName = normalisePastedImageName(
      input.displayName,
      input.mimeType,
    );
    const detected = this.#extraction.detectMediaType(safeName, input.bytes);
    if (detected !== input.mimeType) {
      throw new TypeError(
        "Pasted image bytes do not match the declared MIME type.",
      );
    }
    return this.#persistImportedBytes(
      input.bytes,
      safeName,
      detected,
      input.request,
    );
  }

  async importBytes(input: {
    readonly bytes: Uint8Array;
    readonly displayName: string;
    readonly request: WorkspaceFileImportRequestV1;
  }): Promise<WorkspaceFileSummaryV1> {
    this.#assertWorkspaceFileImportRequestV1(input.request);
    if (
      !(input.bytes instanceof Uint8Array) ||
      input.bytes.byteLength === 0 ||
      input.bytes.byteLength > MAX_IMPORT_BYTES
    ) {
      throw new TypeError(
        `Uploaded file must be between 1 byte and ${MAX_IMPORT_BYTES} bytes.`,
      );
    }
    const cleanName = basename(input.displayName.trim() || "attachment.bin");
    const mediaType = this.#extraction.detectMediaType(cleanName, input.bytes);
    return this.#persistImportedBytes(
      input.bytes,
      cleanName,
      mediaType,
      input.request,
    );
  }

  listFiles(): readonly WorkspaceFileSummaryV1[] {
    return this.#repository
      .listFiles(this.session.scope)
      .filter((file) => isActiveProjectFile(file, this.projectId))
      .map((file) => {
        // Files stored before text extraction existed are read on first use;
        // once read, the listing says what was found.
        const readable = this.#readable.get(file.fileId);
        return readable && file.extractionStatus !== "extracted"
          ? {
              ...file,
              extractionStatus: "extracted" as const,
              extractionSummary: readable.summary,
            }
          : file;
      });
  }

  deleteFile(fileId: string): WorkspaceFileSummaryV1 {
    if (!this.listFiles().some((file) => file.fileId === fileId))
      throw new TypeError(
        "Workspace file does not belong to the active project.",
      );
    this.#search.remove(fileId);
    this.#readable.delete(fileId);
    this.#cadPages.delete(fileId);
    return this.#repository.deleteFile(this.session.scope, fileId);
  }

  /** Resolves once background embedding work queued so far has finished. */
  embeddingsSettled(): Promise<void> {
    return this.#embeddings;
  }

  /** Files this conversation may read: project knowledge and its own attachments. */
  accessibleFiles(conversationId: string): readonly WorkspaceFileSummaryV1[] {
    return this.listFiles().filter((file) =>
      isConversationFile(file, conversationId),
    );
  }

  hasConversationContext(conversationId: string): boolean {
    return this.accessibleFiles(conversationId).length > 0;
  }

  /**
   * One entry per readable file: name, what was read, its parts, and the
   * whole text when it is short. Longer files are read through the tools.
   */
  async manifest(
    conversationId: string,
  ): Promise<readonly WorkspaceFileManifestEntryV1[]> {
    const entries: WorkspaceFileManifestEntryV1[] = [];
    for (const summary of this.accessibleFiles(conversationId)) {
      const readable = await this.#ensureReadable(summary);
      if (!readable || readable.units.length === 0) continue;
      const characters = readable.units.reduce(
        (total, unit) => total + unit.text.length,
        0,
      );
      entries.push({
        classification: readable.file.classification,
        displayName: readable.file.displayName,
        fileId: readable.file.fileId,
        ...(characters <= INLINE_TEXT_CHARACTERS
          ? { inlineText: renderUnits(readable) }
          : {}),
        ...(readable.isLikelyScanned !== undefined
          ? { isLikelyScanned: readable.isLikelyScanned }
          : {}),
        mediaType: readable.mediaType,
        parts: readable.units.map((unit) => ({
          index: unit.index,
          label: unit.label,
        })),
        ...(readable.scannedPages && readable.scannedPages.length > 0
          ? { scannedPages: readable.scannedPages }
          : {}),
        summary: readable.summary,
        unitCitations:
          characters <= INLINE_TEXT_CHARACTERS
            ? readable.units.map((unit) => citationFor(readable, unit))
            : [],
        ...(readable.warnings && readable.warnings.length > 0
          ? { warnings: readable.warnings }
          : {}),
      });
    }
    return entries;
  }

  /** Ranked passages from this conversation's files. */
  async search(
    conversationId: string,
    query: string,
    options: {
      readonly fileId?: string;
      readonly limit?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<readonly FileSearchHitV1[]> {
    const fileIds = new Set<string>();
    for (const summary of this.accessibleFiles(conversationId)) {
      if (options.fileId && summary.fileId !== options.fileId) continue;
      if (await this.#ensureReadable(summary)) fileIds.add(summary.fileId);
    }
    if (fileIds.size === 0) return [];
    const queryVector = await this.#queryVector(query, options.signal);
    return this.#search.search(query, {
      fileIds,
      limit: options.limit ?? 6,
      ...(queryVector ? { queryVector } : {}),
    });
  }

  /**
   * Text of one file, from a given part (page, slide, sheet or section)
   * onward, up to a fixed size. Each part is labelled with its source id.
   */
  async read(
    conversationId: string,
    fileId: string,
    fromPart = 1,
  ): Promise<WorkspaceFileReadV1 | undefined> {
    const summary = this.accessibleFiles(conversationId).find(
      (file) => file.fileId === fileId,
    );
    const readable = summary ? await this.#ensureReadable(summary) : undefined;
    if (!readable || readable.units.length === 0) return undefined;
    const start = readable.units.findIndex((unit) => unit.index >= fromPart);
    if (start < 0) {
      return {
        citations: [],
        classification: readable.file.classification,
        content: `${readable.file.displayName} has ${readable.units.length} parts; there is nothing at or after part ${fromPart}.`,
      };
    }
    const blocks: string[] = [];
    const citations: SourceCitation[] = [];
    let used = 0;
    let next: ExtractedUnit | undefined;
    for (const unit of readable.units.slice(start)) {
      const remaining = READ_CHARACTERS - used;
      if (blocks.length > 0 && unit.text.length > remaining) {
        next = unit;
        break;
      }
      const citation = citationFor(readable, unit);
      const text =
        unit.text.length > remaining
          ? `${unit.text.slice(0, remaining)}\n[the rest of this part was cut]`
          : unit.text;
      blocks.push(`[source:${citation.sourceId}] ${unit.label}\n${text}`);
      citations.push(citation);
      used += text.length;
    }
    if (next) {
      blocks.push(
        `[more: call files.read with fileId ${fileId} and fromPart ${next.index} to continue]`,
      );
    }
    return {
      citations,
      classification: readable.file.classification,
      content: blocks.join("\n\n"),
    };
  }

  /** An attached Word, PowerPoint or Excel file, for editing into a new file. */
  officeFile(
    conversationId: string,
    fileId: string,
  ):
    | {
        readonly bytes: Uint8Array;
        readonly classification: DataClassification;
        readonly displayName: string;
        readonly format: "docx" | "pptx" | "xlsx";
        readonly sha256: string;
      }
    | undefined {
    const summary = this.accessibleFiles(conversationId).find(
      (file) => file.fileId === fileId,
    );
    const format = summary ? OFFICE_FORMATS[summary.mediaType] : undefined;
    if (!summary || !format) return undefined;
    const bundle = this.#repository.loadFile(this.session.scope, fileId);
    if (!bundle) return undefined;
    return {
      bytes: new Uint8Array(Buffer.from(bundle.content.bytesBase64, "base64")),
      classification: bundle.file.classification,
      displayName: bundle.file.displayName,
      format,
      sha256: bundle.file.sha256,
    };
  }

  /** An attached picture, the right way up and small enough to reuse. */
  picture(conversationId: string, fileId: string): PictureV1 | undefined {
    const summary = this.accessibleFiles(conversationId).find(
      (file) => file.fileId === fileId,
    );
    if (!summary || !isImageMediaType(summary.mediaType)) return undefined;
    const bundle = this.#repository.loadFile(this.session.scope, fileId);
    if (!bundle) return undefined;
    const bytes = new Uint8Array(
      Buffer.from(bundle.content.bytesBase64, "base64"),
    );
    const prepared =
      this.#imageResizer(bytes, summary.mediaType, MAX_REUSED_PICTURE_BYTES) ??
      (bytes.byteLength <= MAX_REUSED_PICTURE_BYTES
        ? { bytes, mediaType: summary.mediaType }
        : undefined);
    return prepared
      ? {
          ...prepared,
          classification: bundle.file.classification,
          name: bundle.file.displayName,
        }
      : undefined;
  }

  /** A PDF or picture, for the model to look at. */
  viewableFile(
    conversationId: string,
    fileId: string,
  ):
    | {
        readonly bytes: Uint8Array;
        readonly classification: DataClassification;
        readonly displayName: string;
        readonly mediaType:
          "application/pdf" | "image/jpeg" | "image/png" | "image/webp";
      }
    | undefined {
    const summary = this.accessibleFiles(conversationId).find(
      (file) => file.fileId === fileId,
    );
    if (!summary) return undefined;
    const { mediaType } = summary;
    const isCad = mediaType === "application/dxf";
    if (
      !isCad &&
      mediaType !== "application/pdf" &&
      !isImageMediaType(mediaType)
    )
      return undefined;
    const bundle = this.#repository.loadFile(this.session.scope, fileId);
    if (!bundle) return undefined;
    if (isCad) {
      // A CAD drawing is looked at and measured as a page at a true scale.
      let page = this.#cadPages.get(fileId);
      if (!page) {
        page = this.#extraction.dxfToPdf(
          new Uint8Array(Buffer.from(bundle.content.bytesBase64, "base64")),
        );
        if (!page) return undefined;
        if (this.#cadPages.size >= 4)
          this.#cadPages.delete([...this.#cadPages.keys()][0]!);
        this.#cadPages.set(fileId, page);
      }
      return {
        // The viewer may take the bytes with it.
        bytes: page.slice(),
        classification: bundle.file.classification,
        displayName: bundle.file.displayName,
        mediaType: "application/pdf",
      };
    }
    return {
      bytes: new Uint8Array(Buffer.from(bundle.content.bytesBase64, "base64")),
      classification: bundle.file.classification,
      displayName: bundle.file.displayName,
      mediaType,
    };
  }

  /** An attached XML or structured text file, for validated editing into a new artifact. */
  structuredFile(
    conversationId: string,
    fileId: string,
  ):
    | {
        readonly bytes: Uint8Array;
        readonly classification: DataClassification;
        readonly displayName: string;
        readonly format: "xer" | "xml";
        readonly mediaType: WorkspaceFileSummaryV1["mediaType"];
        readonly sha256: string;
      }
    | undefined {
    const summary = this.accessibleFiles(conversationId).find(
      (file) => file.fileId === fileId,
    );
    if (!summary) return undefined;
    const isXml =
      summary.mediaType === "application/xml" ||
      summary.displayName.toLowerCase().endsWith(".xml");
    const isXer = summary.mediaType === "application/x-xer";
    if (!isXml && !isXer) return undefined;
    const bundle = this.#repository.loadFile(this.session.scope, fileId);
    if (!bundle) return undefined;
    return {
      bytes: new Uint8Array(Buffer.from(bundle.content.bytesBase64, "base64")),
      classification: bundle.file.classification,
      displayName: bundle.file.displayName,
      format: isXer ? "xer" : "xml",
      mediaType: summary.mediaType,
      sha256: bundle.file.sha256,
    };
  }

  /** Reads raw bytes of any file belonging to the active project. */
  readProjectFileBytes(fileId: string):
    | {
        readonly bytes: Uint8Array;
        readonly classification: DataClassification;
        readonly displayName: string;
        readonly fileId: string;
        readonly mediaType: WorkspaceFileSummaryV1["mediaType"];
        readonly sha256: string;
      }
    | undefined {
    if (!this.listFiles().some((file) => file.fileId === fileId)) {
      return undefined;
    }
    const bundle = this.#repository.loadFile(this.session.scope, fileId);
    if (!bundle) return undefined;
    return {
      bytes: new Uint8Array(Buffer.from(bundle.content.bytesBase64, "base64")),
      classification: bundle.file.classification,
      displayName: bundle.file.displayName,
      fileId: bundle.file.fileId,
      mediaType: bundle.file.mediaType,
      sha256: bundle.file.sha256,
    };
  }

  /**
   * Images visible to this conversation (both chat attachments and active-project
   * workspace-knowledge images), automatically downscaled/recompressed when oversized
   * and bounded by per-request count and byte caps.
   */
  images(conversationId: string): readonly WorkspaceImageAttachmentV1[] {
    const candidates = this.accessibleFiles(conversationId).filter((summary) =>
      isImageMediaType(summary.mediaType),
    );
    // Prioritize images directly attached to this conversation before project knowledge.
    const ordered = [
      ...candidates.filter((summary) => summary.destination === "chat_only"),
      ...candidates.filter(
        (summary) => summary.destination === "workspace_knowledge",
      ),
    ];
    const attachments: WorkspaceImageAttachmentV1[] = [];
    let remainingBudget = MAX_VISION_TOTAL_BYTES;
    for (const summary of ordered) {
      if (
        attachments.length >= MAX_VISION_IMAGES_PER_REQUEST ||
        remainingBudget <= 0
      ) {
        break;
      }
      if (!isImageMediaType(summary.mediaType)) continue;
      const bundle = this.#repository.loadFile(
        this.session.scope,
        summary.fileId,
      );
      if (!bundle) continue;
      const effectiveMaxBytes = Math.min(
        MAX_VISION_IMAGE_BYTES,
        remainingBudget,
      );
      const rawBytes = Buffer.from(bundle.content.bytesBase64, "base64");
      let mediaType: VisionImageMediaType = summary.mediaType;
      let encodedBase64 = bundle.content.bytesBase64;
      let finalByteLength = rawBytes.byteLength;

      if (finalByteLength > effectiveMaxBytes) {
        let resized: ResizedVisionImageV1 | undefined;
        try {
          resized = this.#imageResizer(rawBytes, mediaType, effectiveMaxBytes);
        } catch {
          resized = undefined;
        }
        if (
          !resized ||
          resized.bytes.byteLength === 0 ||
          resized.bytes.byteLength > effectiveMaxBytes
        ) {
          continue;
        }
        mediaType = resized.mediaType;
        encodedBase64 = Buffer.from(resized.bytes).toString("base64");
        finalByteLength = resized.bytes.byteLength;
      }

      remainingBudget -= finalByteLength;
      attachments.push({
        classification: bundle.file.classification,
        dataUrl: `data:${mediaType};base64,${encodedBase64}`,
        displayName: summary.displayName,
        fileId: summary.fileId,
        mediaType,
      });
    }
    return attachments;
  }

  /** Best-effort rendering of scanned PDF pages to PNG images for vision models. */
  async renderScannedPdfPages(
    conversationId: string,
    fileId: string,
    pages: readonly number[],
    options?: RenderScannedPdfPagesOptionsV1,
  ): Promise<RenderScannedPdfPagesResultV1 | undefined> {
    const summary = this.accessibleFiles(conversationId).find(
      (file) => file.fileId === fileId,
    );
    if (!summary || summary.mediaType !== "application/pdf") return undefined;
    const bundle = this.#repository.loadFile(this.session.scope, fileId);
    if (!bundle) return undefined;
    const bytes = new Uint8Array(
      Buffer.from(bundle.content.bytesBase64, "base64"),
    );
    return renderScannedPdfPages(bytes, pages, options);
  }

  /** Best-effort local OCR for a single scanned PDF page using WSL/local poppler + tesseract. */
  async ocrScannedPdfPage(
    conversationId: string,
    fileId: string,
    page: number,
    options?: OcrScannedPdfPageOptionsV1,
  ): Promise<OcrScannedPdfPageResultV1 | undefined> {
    const summary = this.accessibleFiles(conversationId).find(
      (file) => file.fileId === fileId,
    );
    if (!summary || summary.mediaType !== "application/pdf") return undefined;
    const bundle = this.#repository.loadFile(this.session.scope, fileId);
    if (!bundle) return undefined;
    const bytes = new Uint8Array(
      Buffer.from(bundle.content.bytesBase64, "base64"),
    );
    return ocrScannedPdfPage(bytes, page, options);
  }

  /** Checks a cited file location against the file as stored now. */
  resolveCitation(
    conversationId: string,
    locator: {
      readonly checksum: string;
      readonly displayLocator: string;
      readonly sourceId: string;
      readonly versionId: string;
    },
  ): SourceCitation | undefined {
    const unit = parseUnitLocator(locator.displayLocator);
    const legacy =
      /^workspace-file:\/\/(file_[A-Za-z0-9-]{1,80})#[0-9]+-[0-9]+$/u.exec(
        locator.displayLocator,
      );
    const fileId = unit?.fileId ?? legacy?.[1];
    if (!fileId) return undefined;
    const summary = this.accessibleFiles(conversationId).find(
      (file) => file.fileId === fileId,
    );
    const bundle = summary
      ? this.#repository.loadFile(this.session.scope, fileId)
      : undefined;
    if (
      !bundle ||
      locator.checksum !== bundle.file.sha256 ||
      locator.versionId !== `${fileId}.r${bundle.file.revision}`
    )
      return undefined;
    const file = indexedFile(bundle.file);
    if (legacy) {
      // Citations written before files were read by page.
      return locator.sourceId === fileId
        ? {
            checksum: file.checksum,
            classification: file.classification,
            locator: locator.displayLocator,
            permissionStatus: "active",
            sourceId: fileId,
            title: file.displayName,
            versionId: locator.versionId,
          }
        : undefined;
    }
    const known = this.#readable
      .get(fileId)
      ?.units.find(
        (entry) => entry.kind === unit!.kind && entry.index === unit!.index,
      );
    const citation = unitCitation(
      file,
      unit!.kind,
      unit!.index,
      known?.label ?? `${capitalise(unit!.kind)} ${unit!.index}`,
    );
    return citation.sourceId === locator.sourceId ? citation : undefined;
  }

  async #importSelectedFile(
    selectedPath: string,
    request: WorkspaceFileImportRequestV1,
  ): Promise<WorkspaceFileSummaryV1> {
    const grant = await this.#FilesystemGrant.create(dirname(selectedPath));
    const displayName = basename(selectedPath);
    const bytes = await grant.readBytes(displayName, MAX_IMPORT_BYTES);
    const mediaType = this.#extraction.detectMediaType(displayName, bytes);
    return this.#persistImportedBytes(bytes, displayName, mediaType, request);
  }

  async #persistImportedBytes(
    bytes: Uint8Array,
    displayName: string,
    mediaType: FileExtractionModule.ExtractableMediaType,
    request: WorkspaceFileImportRequestV1,
  ): Promise<WorkspaceFileSummaryV1> {
    const read = await this.#extract(bytes, mediaType);
    const content = this.#workspaceFileContent(
      bytes,
      mediaType,
      read.status === "extracted" ? derivedText(read.units) : undefined,
      read.status === "extracted" ? read.units : undefined,
    );
    const now = new Date().toISOString();
    const file: WorkspaceFileV1 = {
      classification: "confidential",
      contractVersion: this.#contractVersion,
      ...(request.conversationId === undefined
        ? {}
        : { conversationId: request.conversationId }),
      createdAt: now,
      destination: request.destination,
      displayName,
      extractionStatus: read.status,
      extractionSummary: read.summary,
      fileId: `file_${randomUUID()}`,
      mediaType,
      ...(this.projectId ? { projectId: this.projectId } : {}),
      revision: 1,
      scope: this.session.scope,
      sha256: content.sha256,
      sizeBytes: content.sizeBytes,
      status: "ready",
      updatedAt: now,
    };
    this.#repository.importFile(
      { content, file },
      `file_import_${randomUUID()}`,
    );
    if (read.status === "extracted") {
      this.#remember({
        file: indexedFile(file),
        ...(read.isLikelyScanned !== undefined
          ? { isLikelyScanned: read.isLikelyScanned }
          : {}),
        mediaType,
        ...(read.scannedPages && read.scannedPages.length > 0
          ? { scannedPages: read.scannedPages }
          : {}),
        summary: read.summary,
        units: read.units,
        ...(read.warnings && read.warnings.length > 0
          ? { warnings: read.warnings }
          : {}),
      });
    }
    return this.listFiles().find((entry) => entry.fileId === file.fileId)!;
  }

  /** Fills in the words of scanned pages, where this computer can read them. */
  async #readScans(
    bytes: Uint8Array,
    pdf: FileExtractionModule.PdfExtractionResult,
  ): Promise<FileExtractionModule.PdfExtractionResult> {
    if (pdf.scannedPages.length === 0) return pdf;
    const words = await this.#scanReader(bytes, pdf.scannedPages).catch(
      () => new Map<number, string>(),
    );
    const better = (unit: ExtractedUnit): string | undefined => {
      const text = unit.kind === "page" ? words.get(unit.index) : undefined;
      return text && text.length > unit.text.trim().length ? text : undefined;
    };
    const read = new Set(
      pdf.units.filter((unit) => better(unit)).map((unit) => unit.index),
    );
    if (read.size === 0) return pdf;
    const unread = pdf.scannedPages.filter((page) => !read.has(page));
    return {
      ...pdf,
      isLikelyScanned: pdf.isLikelyScanned && unread.length > 0,
      scannedPages: unread,
      units: pdf.units.map((unit) => ({
        ...unit,
        text: better(unit) ?? unit.text,
      })),
    };
  }

  /** Reads a file's text, capped to what the store accepts. */
  async #extract(
    bytes: Uint8Array,
    mediaType: FileExtractionModule.ExtractableMediaType,
  ): Promise<{
    readonly isLikelyScanned?: boolean;
    readonly scannedPages?: readonly number[];
    readonly status: WorkspaceFileExtractionStatusV1;
    readonly summary: string;
    readonly units: readonly ExtractedUnit[];
    readonly warnings?: readonly string[];
  }> {
    let result: FileExtractionModule.ExtractionResult;
    let rawPdfUnits: readonly ExtractedUnit[] | undefined;
    try {
      if (mediaType === "application/pdf") {
        const pdf = await this.#readScans(
          bytes,
          await this.#pdfExtractor(bytes),
        );
        rawPdfUnits = pdf.units;
        result = this.#extraction.finalizePdfExtraction(pdf);
      } else {
        result = await this.#extraction.extractFile(bytes, mediaType);
      }
    } catch (error) {
      if (mediaType.startsWith("text/")) throw error;
      return {
        status: "failed",
        summary: "Stored, but its text could not be read",
        units: [],
      };
    }
    if (result.status === "image") {
      return { status: "not_requested", summary: result.summary, units: [] };
    }
    if (result.status === "unsupported") {
      const scannedSuffix =
        result.scannedPages && result.scannedPages.length > 0
          ? `; ${formatScannedPageList(result.scannedPages)} appear${result.scannedPages.length === 1 ? "s" : ""} to be scanned images`
          : "";
      const summary = `${result.summary}${scannedSuffix}`.slice(0, 200);
      return {
        ...(result.isLikelyScanned !== undefined
          ? { isLikelyScanned: result.isLikelyScanned }
          : {}),
        ...(result.scannedPages && result.scannedPages.length > 0
          ? { scannedPages: result.scannedPages }
          : {}),
        status: "unsupported",
        summary,
        units: [],
        ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
      };
    }
    const annotated = annotateScannedPdfUnits(
      rawPdfUnits ?? result.units,
      result.scannedPages,
    );
    const units = capUnits(annotated.units);
    let summary = result.summary;
    if (annotated.emptyScannedPages.length > 0) {
      summary = `${summary} (${formatScannedPageList(annotated.emptyScannedPages)} appear${annotated.emptyScannedPages.length === 1 ? "s" : ""} scanned)`;
    }
    if (units.length < annotated.units.length) {
      summary = `${summary}; the first ${units.length} parts were read`;
    }
    return {
      ...(result.isLikelyScanned !== undefined
        ? { isLikelyScanned: result.isLikelyScanned }
        : {}),
      ...(result.scannedPages && result.scannedPages.length > 0
        ? { scannedPages: result.scannedPages }
        : {}),
      status: "extracted",
      summary: summary.slice(0, 200),
      units,
      ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
    };
  }

  /** Loads (or, for older files, reads) a file's units and indexes them once. */
  async #ensureReadable(
    summary: WorkspaceFileSummaryV1,
  ): Promise<ReadableFile | undefined> {
    const cached = this.#readable.get(summary.fileId);
    if (cached) return cached;
    if (
      isImageMediaType(summary.mediaType) ||
      this.#unreadable.has(summary.fileId)
    )
      return undefined;
    const bundle = this.#repository.loadFile(
      this.session.scope,
      summary.fileId,
    );
    if (!bundle) return undefined;
    let units = bundle.content.units as readonly ExtractedUnit[] | undefined;
    let fileSummary = bundle.file.extractionSummary;
    let isLikelyScanned: boolean | undefined;
    let scannedPages: readonly number[] | undefined;
    let warnings: readonly string[] | undefined;
    if (!units && bundle.content.derivedText) {
      units = [
        {
          index: 1,
          kind: "text",
          label: "Text",
          text: bundle.content.derivedText,
        },
      ];
    }
    // Only files stored before extraction existed (no summary) are re-read.
    if (
      !units &&
      bundle.file.extractionStatus !== "extracted" &&
      bundle.file.extractionSummary === undefined
    ) {
      const read = await this.#extract(
        Buffer.from(bundle.content.bytesBase64, "base64"),
        bundle.file.mediaType,
      ).catch(() => undefined);
      if (read?.status !== "extracted") {
        this.#unreadable.add(summary.fileId);
        return undefined;
      }
      units = read.units;
      fileSummary = read.summary;
      isLikelyScanned = read.isLikelyScanned;
      scannedPages = read.scannedPages;
      warnings = read.warnings;
    }
    if (!units || units.length === 0) return undefined;
    const readable: ReadableFile = {
      file: indexedFile(bundle.file),
      ...(isLikelyScanned !== undefined ? { isLikelyScanned } : {}),
      mediaType: bundle.file.mediaType,
      ...(scannedPages && scannedPages.length > 0 ? { scannedPages } : {}),
      summary:
        fileSummary ?? `${units.length} part${units.length === 1 ? "" : "s"}`,
      units,
      ...(warnings && warnings.length > 0 ? { warnings } : {}),
    };
    this.#remember(readable);
    return readable;
  }

  #remember(readable: ReadableFile): void {
    this.#readable.set(readable.file.fileId, readable);
    const chunks = this.#extraction.chunkUnits(
      readable.file.fileId,
      readable.units,
    );
    this.#search.index(readable.file, chunks);
    this.#embedLater(readable.file, chunks);
  }

  /**
   * Adds vectors in the background when a local embedding model is
   * installed. Search works without them; they only improve ranking.
   */
  #embedLater(file: IndexedFileV1, chunks: readonly ExtractedChunk[]): void {
    if (chunks.length === 0) return;
    this.#embeddings = this.#embeddings
      .then(async () => {
        const embedder = await this.embeddingModel();
        if (!embedder || !this.#search.has(file.fileId, file.revision)) return;
        const chunkIds = chunks.map((chunk) => chunk.id);
        const stored = this.#repository.loadEmbeddings(
          this.session.scope,
          file.fileId,
          file.revision,
          embedder.model,
        );
        if (stored && sameIds(stored.chunkIds, chunkIds)) {
          this.#search.setVectors(
            embedder.model,
            chunkIds,
            decodeVectors(stored.vectorsBase64, stored.dimensions),
          );
          return;
        }
        const vectors: Float32Array[] = [];
        for (let start = 0; start < chunks.length; start += EMBEDDING_BATCH) {
          vectors.push(
            ...(await embedder.embed(
              chunks
                .slice(start, start + EMBEDDING_BATCH)
                .map((chunk) => `${chunk.unitLabel}\n${chunk.text}`),
            )),
          );
        }
        const dimensions = vectors[0]?.length ?? 0;
        if (
          dimensions === 0 ||
          vectors.length !== chunkIds.length ||
          vectors.some((vector) => vector.length !== dimensions)
        )
          return;
        this.#repository.saveEmbeddings(
          this.session.scope,
          file.fileId,
          file.revision,
          {
            chunkIds,
            dimensions,
            model: embedder.model,
            vectorsBase64: encodeVectors(vectors),
          },
        );
        this.#search.setVectors(embedder.model, chunkIds, vectors);
      })
      .catch(() => {
        // Without vectors search falls back to keyword ranking.
      });
  }

  async #queryVector(
    query: string,
    signal: AbortSignal | undefined,
  ): Promise<{ model: string; vector: Float32Array } | undefined> {
    try {
      const embedder = await this.embeddingModel();
      if (!embedder) return undefined;
      const timeout = AbortSignal.timeout(QUERY_EMBEDDING_TIMEOUT_MS);
      const [vector] = await embedder.embed(
        [query],
        signal ? AbortSignal.any([signal, timeout]) : timeout,
      );
      return vector ? { model: embedder.model, vector } : undefined;
    } catch {
      return undefined;
    }
  }
}

export function isActiveProjectFile(
  file: Pick<WorkspaceFileSummaryV1, "projectId">,
  projectId: string | undefined,
): boolean {
  return file.projectId === projectId;
}

/** Project knowledge is open to every conversation; a chat attachment only to its own. */
export function isConversationFile(
  file: Pick<WorkspaceFileSummaryV1, "conversationId" | "destination">,
  conversationId: string,
): boolean {
  return (
    file.destination === "workspace_knowledge" ||
    file.conversationId === conversationId
  );
}

/** Keeps whole units, in order, until the store's text limit. */
export function capUnits(
  units: readonly ExtractedUnit[],
  maximum = MAX_DERIVED_CHARACTERS,
): readonly ExtractedUnit[] {
  const kept: ExtractedUnit[] = [];
  let total = 0;
  for (const unit of units) {
    const size = unit.label.length + unit.text.length + 2;
    if (total + size > maximum) {
      if (kept.length === 0) {
        kept.push({
          ...unit,
          text: unit.text.slice(0, maximum - unit.label.length - 2),
        });
      }
      break;
    }
    kept.push(unit);
    total += size;
  }
  return kept;
}

function derivedText(units: readonly ExtractedUnit[]): string {
  return units.map((unit) => `${unit.label}\n${unit.text}`).join("\n\n");
}

function renderUnits(readable: ReadableFile): string {
  return readable.units
    .map(
      (unit) =>
        `[source:${citationFor(readable, unit).sourceId}] ${unit.label}\n${unit.text}`,
    )
    .join("\n\n");
}

function citationFor(
  readable: ReadableFile,
  unit: ExtractedUnit,
): SourceCitation {
  return unitCitation(readable.file, unit.kind, unit.index, unit.label);
}

function indexedFile(file: WorkspaceFileV1): IndexedFileV1 {
  return {
    checksum: file.sha256,
    classification: file.classification,
    displayName: file.displayName,
    fileId: file.fileId,
    revision: file.revision,
  };
}

/**
 * Downscales and JPEG-recompresses an oversized image using Electron's
 * `nativeImage` API until it fits within `maxBytes`.
 */
export function resizeVisionImageWithNativeImage(
  nativeImage: NativeImageFactoryV1,
  bytes: Uint8Array,
  mediaType: VisionImageMediaType,
  maxBytes: number,
): ResizedVisionImageV1 | undefined {
  if (maxBytes <= 0 || bytes.byteLength === 0) return undefined;
  // Shrinking drops the note that says which way up a phone photo goes.
  bytes = uprightPhoto(nativeImage, bytes) ?? bytes;
  if (bytes.byteLength <= maxBytes) return { bytes, mediaType };
  const source = nativeImage.createFromBuffer(Buffer.from(bytes));
  if (source.isEmpty()) return undefined;
  const { height, width } = source.getSize();
  if (width <= 0 || height <= 0) return undefined;

  const longest = Math.max(width, height);
  const targets: number[] = [];
  if (longest <= VISION_RESIZE_MAX_DIMENSIONS[0]) {
    targets.push(longest);
  }
  for (const dimension of VISION_RESIZE_MAX_DIMENSIONS) {
    if (dimension < longest || targets.length === 0) {
      if (!targets.includes(dimension)) targets.push(dimension);
    }
  }

  for (const maxDimension of targets) {
    const candidate =
      longest > maxDimension
        ? width >= height
          ? source.resize({ quality: "good", width: maxDimension })
          : source.resize({ height: maxDimension, quality: "good" })
        : source;
    for (const quality of VISION_JPEG_QUALITIES) {
      const encoded = candidate.toJPEG(quality);
      if (encoded.byteLength > 0 && encoded.byteLength <= maxBytes) {
        return {
          bytes: new Uint8Array(encoded),
          mediaType: "image/jpeg",
        };
      }
    }
  }
  return undefined;
}

async function loadDefaultVisionImageResizer(): Promise<VisionImageResizerV1> {
  if (!process.versions.electron) {
    return () => undefined;
  }
  try {
    const electron = await import("electron");
    const api = electron.nativeImage as NativeImageFactoryV1 | undefined;
    if (api && typeof api.createFromBuffer === "function") {
      return (bytes, mediaType, maxBytes) =>
        resizeVisionImageWithNativeImage(api, bytes, mediaType, maxBytes);
    }
  } catch {
    // Running outside Electron (e.g. Node unit tests): fall back cleanly.
  }
  return () => undefined;
}

function normalisePastedImageName(
  rawName: string,
  mimeType: PastedImageMimeTypeV1,
): string {
  const ext = PASTED_IMAGE_EXTENSION[mimeType];
  const cleaned = rawName
    .replace(/[/\\:*?"<>|\p{Cc}]/gu, "_")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 120);
  const base = cleaned.replace(/\.(?:png|jpe?g|webp|gif)$/iu, "").trim();
  return `${base || "pasted-image"}${ext}`;
}

function isImageMediaType(
  mediaType: WorkspaceFileSummaryV1["mediaType"],
): mediaType is VisionImageMediaType {
  return (
    mediaType === "image/jpeg" ||
    mediaType === "image/png" ||
    mediaType === "image/webp"
  );
}

function capitalise(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function encodeVectors(vectors: readonly Float32Array[]): string {
  const dimensions = vectors[0]?.length ?? 0;
  const packed = new Float32Array(vectors.length * dimensions);
  vectors.forEach((vector, index) => packed.set(vector, index * dimensions));
  return Buffer.from(packed.buffer).toString("base64");
}

function decodeVectors(base64: string, dimensions: number): Float32Array[] {
  const bytes = Buffer.from(base64, "base64");
  const packed = new Float32Array(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  );
  const vectors: Float32Array[] = [];
  for (let start = 0; start < packed.length; start += dimensions) {
    vectors.push(packed.slice(start, start + dimensions));
  }
  return vectors;
}

// ---------------------------------------------------------------------------
// Scanned PDF annotation & best-effort local vision/OCR helpers

const DEFAULT_OCR_TIMEOUT_MS = 15_000;
const DEFAULT_RENDER_DPI = 150;
const DEFAULT_MAX_RENDER_PAGES = 8;

function scannedPageNotice(page: number): string {
  return `Page ${page} appears to be a scanned image with little or no selectable text.`;
}

function formatScannedPageList(pages: readonly number[]): string {
  if (pages.length === 0) return "";
  if (pages.length === 1) return `Page ${pages[0]}`;
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0]!;
  let end = start;
  for (let i = 1; i < sorted.length; i++) {
    const current = sorted[i]!;
    if (current === end + 1) {
      end = current;
    } else {
      ranges.push(start === end ? `${start}` : `${start}-${end}`);
      start = current;
      end = current;
    }
  }
  ranges.push(start === end ? `${start}` : `${start}-${end}`);
  const preview = ranges.slice(0, 4).join(", ");
  const more = ranges.length > 4 ? ", …" : "";
  return `Pages ${preview}${more}`;
}

function annotateScannedPdfUnits(
  units: readonly ExtractedUnit[],
  scannedPages: readonly number[] | undefined,
): {
  readonly emptyScannedPages: readonly number[];
  readonly units: readonly ExtractedUnit[];
} {
  if (!scannedPages || scannedPages.length === 0) {
    return { emptyScannedPages: [], units };
  }
  const scannedSet = new Set(scannedPages);
  const emptyScannedPages: number[] = [];
  const annotated: ExtractedUnit[] = [];
  for (const unit of units) {
    if (unit.kind === "page" && scannedSet.has(unit.index)) {
      const notice = scannedPageNotice(unit.index);
      if (unit.text.trim().length === 0) {
        emptyScannedPages.push(unit.index);
        annotated.push({ ...unit, text: notice });
      } else {
        annotated.push({ ...unit, text: `${unit.text}\n\n[${notice}]` });
      }
    } else {
      annotated.push(unit);
    }
  }
  return { emptyScannedPages, units: annotated };
}

function toWslPath(windowsPath: string): string | undefined {
  const match = /^([A-Za-z]):[\\/](.*)$/u.exec(windowsPath);
  if (!match) return undefined;
  const drive = match[1]!.toLowerCase();
  const rest = match[2]!.replace(/\\/gu, "/");
  return `/mnt/${drive}/${rest}`;
}

const defaultScannedPdfCommandRunner: ScannedPdfCommandRunnerV1 = {
  run: (command, args, timeoutMs) =>
    new Promise<ScannedPdfCommandResultV1>((resolve) => {
      execFile(
        command,
        [...args],
        {
          encoding: "utf8",
          killSignal: "SIGKILL",
          maxBuffer: 4 * 1024 * 1024,
          timeout: timeoutMs,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({
              exitCode: 0,
              stderr: stderr ?? "",
              stdout: stdout ?? "",
            });
            return;
          }
          const code =
            typeof (error as { code?: unknown }).code === "number"
              ? ((error as { code: number }).code ?? 1)
              : 1;
          resolve({
            exitCode: code,
            stderr: stderr || error.message || "Command failed.",
            stdout: stdout ?? "",
          });
        },
      );
    }),
};

function runLimaStdinBinary(
  script: string,
  inputBytes: Uint8Array,
  timeoutMs: number,
  maxBytes: number,
): Promise<{ readonly exitCode: number; readonly stdout: Buffer }> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (exitCode: number, stdout: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout });
    };
    const child = execFile(
      resolveLimactlPath(),
      [
        "shell",
        "--workdir",
        "/",
        DEFAULT_LIMA_INSTANCE_NAME,
        "--",
        "sudo",
        "-n",
        "-u",
        LIMA_SANDBOX_USER,
        "/usr/bin/unshare",
        "--net",
        "--",
        "/bin/bash",
        "--noprofile",
        "--norc",
        "-c",
        script,
      ],
      {
        encoding: "buffer",
        env: buildSafeLimaHostEnv(),
        killSignal: "SIGKILL",
        maxBuffer: maxBytes,
        timeout: timeoutMs,
      },
      (error, stdout) => {
        if (!error) {
          done(0, Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""));
          return;
        }
        const code =
          typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code ?? 1)
            : 1;
        done(code, Buffer.alloc(0));
      },
    );
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      done(1, Buffer.alloc(0));
    }, timeoutMs + 1_000);
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(Buffer.from(inputBytes));
  });
}

async function renderViaLimaPdftoppm(
  pdfBytes: Uint8Array,
  pages: readonly number[],
  dpi: number,
  timeoutMs: number,
): Promise<readonly RenderedScannedPdfPageV1[] | undefined> {
  const rendered: RenderedScannedPdfPageV1[] = [];
  for (const page of pages) {
    const script = [
      "set -eu",
      "tmp=$(mktemp -d)",
      "trap 'rm -rf \"$tmp\"' EXIT",
      'cat > "$tmp/input.pdf"',
      `pdftoppm -png -singlefile -r ${dpi} -f ${page} -l ${page} "$tmp/input.pdf" "$tmp/page"`,
      'cat "$tmp/page.png"',
    ].join("\n");
    const res = await runLimaStdinBinary(
      script,
      pdfBytes,
      timeoutMs,
      8 * 1024 * 1024,
    );
    if (res.exitCode !== 0 || res.stdout.byteLength === 0) {
      if (rendered.length === 0) return undefined;
      break;
    }
    rendered.push({
      bytes: new Uint8Array(res.stdout),
      dataUrl: `data:image/png;base64,${res.stdout.toString("base64")}`,
      mediaType: "image/png",
      page,
    });
  }
  return rendered.length > 0 ? rendered : undefined;
}

async function ocrViaLimaTesseract(
  pngBytes: Uint8Array,
  language: string,
  timeoutMs: number,
): Promise<string | undefined> {
  const script = [
    "set -eu",
    "tmp=$(mktemp -d)",
    "trap 'rm -rf \"$tmp\"' EXIT",
    'cat > "$tmp/page.png"',
    `tesseract "$tmp/page.png" stdout -l ${language} --psm 6`,
  ].join("\n");
  const res = await runLimaStdinBinary(
    script,
    pngBytes,
    timeoutMs,
    2 * 1024 * 1024,
  );
  if (res.exitCode !== 0) return undefined;
  return res.stdout.toString("utf8").trim();
}

/**
 * Best-effort rendering of specific scanned PDF pages to PNG images using
 * local WSL `pdftoppm` (on Windows) or `pdftoppm` (on macOS/Linux, with
 * Homebrew PATH lookup and Lima VM fallback on macOS). Never throws or
 * hangs when unavailable; returns clear structured guidance.
 */
export async function renderScannedPdfPages(
  pdfBytes: Uint8Array,
  pages: readonly number[],
  options: RenderScannedPdfPagesOptionsV1 = {},
): Promise<RenderScannedPdfPagesResultV1> {
  const maxPages = Math.max(
    1,
    Math.min(options.maxPages ?? DEFAULT_MAX_RENDER_PAGES, 16),
  );
  const dpi = Math.max(72, Math.min(options.dpi ?? DEFAULT_RENDER_DPI, 300));
  const timeoutMs = Math.max(
    500,
    Math.min(options.timeoutMs ?? DEFAULT_OCR_TIMEOUT_MS, 60_000),
  );
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? defaultScannedPdfCommandRunner;
  const usingCustomRunner = options.runner !== undefined;

  const uniquePages = [
    ...new Set(pages.filter((page) => Number.isSafeInteger(page) && page >= 1)),
  ]
    .sort((a, b) => a - b)
    .slice(0, maxPages);

  if (uniquePages.length === 0) {
    return { available: true, pages: [] };
  }

  if (
    platform === "darwin" &&
    process.platform === "darwin" &&
    !usingCustomRunner
  ) {
    const drawn = await drawPagesOnMac(pdfBytes, uniquePages, dpi, timeoutMs);
    if (drawn.length > 0) {
      return {
        available: true,
        pages: drawn.map(({ bytes, page }) => ({
          bytes: new Uint8Array(bytes),
          dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
          mediaType: "image/png" as const,
          page,
        })),
        toolUsed: "macos-pdfkit",
      };
    }
  }

  const useWsl = platform === "win32";
  const command = useWsl
    ? "wsl.exe"
    : platform === "darwin" && !usingCustomRunner
      ? (resolveMacOsBinary("pdftoppm", { platform: "darwin" }) ?? "pdftoppm")
      : "pdftoppm";
  const toolUsed = useWsl ? "wsl-pdftoppm" : "pdftoppm";
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-pdf-render-"));

  try {
    const hostPdfPath = join(tempDir, "input.pdf");
    await writeFile(hostPdfPath, pdfBytes);

    const toolPdfPath = useWsl ? toWslPath(hostPdfPath) : hostPdfPath;
    if (!toolPdfPath) {
      return {
        available: false,
        guidance:
          "Could not map the temporary PDF path into WSL for pdftoppm rendering. Attach screenshots of the scanned pages for vision analysis.",
        pages: [],
      };
    }

    const rendered: RenderedScannedPdfPageV1[] = [];
    for (const page of uniquePages) {
      const hostPrefix = join(tempDir, `page-${page}`);
      const toolPrefix = useWsl ? toWslPath(hostPrefix) : hostPrefix;
      if (!toolPrefix) continue;

      const pdftoppmArgs = [
        "-png",
        "-singlefile",
        "-r",
        String(dpi),
        "-f",
        String(page),
        "-l",
        String(page),
        toolPdfPath,
        toolPrefix,
      ];
      const args = useWsl ? ["--", "pdftoppm", ...pdftoppmArgs] : pdftoppmArgs;
      const result = await runner.run(command, args, timeoutMs);
      if (result.exitCode !== 0) {
        if (rendered.length === 0) {
          if (platform === "darwin" && !usingCustomRunner) {
            const limaPages = await renderViaLimaPdftoppm(
              pdfBytes,
              uniquePages,
              dpi,
              timeoutMs,
            );
            if (limaPages && limaPages.length > 0) {
              return {
                available: true,
                pages: limaPages,
                toolUsed: "lima-pdftoppm",
              };
            }
          }
          return {
            available: false,
            guidance:
              platform === "darwin"
                ? "Scanned PDF pages could not be rendered locally because pdftoppm (poppler) is not installed on macOS or inside Lima. Install poppler (`brew install poppler`) or attach screenshots of the scanned pages for vision analysis."
                : `Scanned PDF pages could not be rendered locally because pdftoppm (poppler-utils) is not available ${platform === "linux" ? "on this computer" : "in WSL or on PATH"}. Install poppler-utils${platform === "linux" ? "" : " in WSL"} (sudo apt install poppler-utils) or attach screenshots of the scanned pages for vision analysis.`,
            pages: [],
          };
        }
        break;
      }

      let pngPath = `${hostPrefix}.png`;
      let pngBytes: Buffer | undefined;
      try {
        pngBytes = await readFile(pngPath);
      } catch {
        // Older poppler builds may append a zero-padded page number even with -singlefile.
        const files = await readdir(tempDir);
        const match = files.find(
          (name) => name.startsWith(`page-${page}`) && name.endsWith(".png"),
        );
        if (match) {
          pngPath = join(tempDir, match);
          pngBytes = await readFile(pngPath).catch(() => undefined);
        }
      }
      if (!pngBytes || pngBytes.byteLength === 0) continue;
      const bytes = new Uint8Array(pngBytes);
      rendered.push({
        bytes,
        dataUrl: `data:image/png;base64,${pngBytes.toString("base64")}`,
        mediaType: "image/png",
        page,
      });
    }

    if (rendered.length === 0) {
      return {
        available: false,
        guidance:
          "pdftoppm ran but produced no PNG output for the requested pages. Check that the page numbers are valid or attach screenshots of the scanned pages.",
        pages: [],
      };
    }

    return { available: true, pages: rendered, toolUsed };
  } catch {
    return {
      available: false,
      guidance:
        platform === "darwin"
          ? "Scanned PDF page rendering failed unexpectedly. Install poppler (`brew install poppler`) or attach screenshots of the scanned pages for vision analysis."
          : `Scanned PDF page rendering failed unexpectedly. Install poppler-utils${platform === "linux" ? "" : " in WSL"} or attach screenshots of the scanned pages for vision analysis.`,
      pages: [],
    };
  } finally {
    await rm(tempDir, { force: true, recursive: true }).catch(() => undefined);
  }
}

/**
 * Best-effort local OCR of a single scanned PDF page: renders the page via
 * `pdftoppm` and runs `tesseract` (in WSL on Windows or via Homebrew/Lima on
 * macOS). Never throws or hangs if either binary is missing; returns structured
 * guidance (and the rendered PNG if `pdftoppm` succeeded for vision fallback).
 */
export async function ocrScannedPdfPage(
  pdfBytes: Uint8Array,
  page: number,
  options: OcrScannedPdfPageOptionsV1 = {},
): Promise<OcrScannedPdfPageResultV1> {
  if (!Number.isSafeInteger(page) || page < 1) {
    return {
      available: false,
      guidance: "Specify a valid 1-based page number to OCR.",
      page,
    };
  }

  const rendered = await renderScannedPdfPages(pdfBytes, [page], options);
  const renderedImage = rendered.pages[0];
  if (!rendered.available || !renderedImage) {
    return {
      available: false,
      guidance:
        rendered.guidance ??
        (options.platform === "darwin" ||
        (!options.platform && process.platform === "darwin")
          ? `Page ${page} could not be rendered for OCR. Install poppler and tesseract (\`brew install poppler tesseract\`), or attach an image of page ${page}.`
          : `Page ${page} could not be rendered for OCR. Install poppler-utils and tesseract-ocr${(options.platform ?? process.platform) === "linux" ? "" : " in WSL"}, or attach an image of page ${page}.`),
      page,
    };
  }

  const timeoutMs = Math.max(
    500,
    Math.min(options.timeoutMs ?? DEFAULT_OCR_TIMEOUT_MS, 60_000),
  );
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? defaultScannedPdfCommandRunner;
  const usingCustomRunner = options.runner !== undefined;
  const language =
    options.language && /^[A-Za-z0-9_+]{1,24}$/u.test(options.language)
      ? options.language
      : "eng";
  const useWsl = platform === "win32";
  const command = useWsl
    ? "wsl.exe"
    : platform === "darwin" && !usingCustomRunner
      ? (resolveMacOsBinary("tesseract", { platform: "darwin" }) ?? "tesseract")
      : "tesseract";
  const toolUsed = useWsl ? "wsl-tesseract" : "tesseract";
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-pdf-ocr-"));

  try {
    const hostPngPath = join(tempDir, `page-${page}.png`);
    await writeFile(hostPngPath, renderedImage.bytes);
    const toolPngPath = useWsl ? toWslPath(hostPngPath) : hostPngPath;
    if (!toolPngPath) {
      return {
        available: false,
        guidance: `Page ${page} was rendered as an image for vision analysis, but its temporary path could not be mapped into WSL for tesseract OCR.`,
        page,
        renderedImage,
      };
    }

    const tesseractArgs = [toolPngPath, "stdout", "-l", language, "--psm", "6"];
    const args = useWsl ? ["--", "tesseract", ...tesseractArgs] : tesseractArgs;
    const result = await runner.run(command, args, timeoutMs);
    if (result.exitCode !== 0) {
      if (platform === "darwin" && !usingCustomRunner) {
        const limaText = await ocrViaLimaTesseract(
          renderedImage.bytes,
          language,
          timeoutMs,
        );
        if (limaText !== undefined) {
          return {
            available: true,
            page,
            renderedImage,
            text: limaText,
            toolUsed: "lima-tesseract",
          };
        }
      }
      return {
        available: false,
        guidance:
          platform === "darwin"
            ? `Page ${page} was rendered as an image for vision analysis, but local OCR (tesseract) is not available. Install tesseract (\`brew install tesseract\`) or inspect the rendered page image with a vision model.`
            : `Page ${page} was rendered as an image for vision analysis, but local OCR (tesseract) is not available. Install tesseract-ocr${platform === "linux" ? "" : " in WSL"} (sudo apt install tesseract-ocr) or inspect the rendered page image with a vision model.`,
        page,
        renderedImage,
      };
    }

    return {
      available: true,
      page,
      renderedImage,
      text: result.stdout.trim(),
      toolUsed,
    };
  } catch {
    return {
      available: false,
      guidance: `Page ${page} was rendered as an image for vision analysis, but local OCR failed unexpectedly.`,
      page,
      renderedImage,
    };
  } finally {
    await rm(tempDir, { force: true, recursive: true }).catch(() => undefined);
  }
}
