import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { dialog, shell } from "electron";
import type {
  ArtifactBundleV1,
  DocumentEngineRepository,
  DocumentJobQueue,
  DocumentJobQueueStatsV1,
  GeneratedArtifactRepositoryV2,
} from "@teyrin/document-engine" with { "resolution-mode": "import" };
import type { WorkbookViewV1 } from "@teyrin/office-writer" with {
  "resolution-mode": "import",
};
import type { LocalStateStore } from "@teyrin/local-state" with {
  "resolution-mode": "import",
};
import type { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};
import type {
  AuthenticatedControlPlaneSessionV2,
  ArtifactRecordV1,
  ArtifactSourceManifestV1,
  ArtifactVerificationReportV1,
  ArtifactVersionV1,
  ChatRunArtifactLocatorV1,
  DocumentJobOutputV1,
  DataClassification,
  GeneratedArtifactBundleV2,
  OfficeRenderJobRequestV3,
  TaskEventAppendInputV2,
} from "@teyrin/contracts" with { "resolution-mode": "import" };
import type {
  DocumentWorkerGuestRunner,
  IsolatedDocumentWorker,
} from "@teyrin/document-worker" with {
  "resolution-mode": "import",
};

import {
  projectBriefTemplateBytes,
  projectBriefTemplateDefinition,
} from "./document-template.js";
import type { PictureV1 } from "./picture-sources.js";
import { renderScannedPdfPages } from "./workspace-file-runtime.js";

export interface ProjectBriefInputV1 {
  readonly nextSteps: string;
  readonly overview: string;
  readonly priorities: readonly string[];
  readonly title: string;
}

export type StructuredArtifactFormatV1 =
  | "csv"
  | "html"
  | "json"
  | "jsonl"
  | "md"
  | "mmd"
  | "svg"
  | "toml"
  | "tsv"
  | "txt"
  | "xer"
  | "xml"
  | "xsd"
  | "yaml";

export interface DesktopArtifactViewV1 {
  readonly artifactId: string;
  readonly createdAt: string;
  readonly format:
    "docx" | "pdf" | "png" | "pptx" | "xlsx" | StructuredArtifactFormatV1;
  readonly previewDataUrl?: string;
  readonly sizeBytes: number;
  readonly status: "ready";
  readonly title: string;
  readonly verification: "passed";
  readonly versionId: string;
}

export interface DesktopArtifactPreviewV1 {
  readonly artifactId: string;
  readonly dataUrl?: string;
  readonly fileName: string;
  readonly kind:
    | "document"
    | "image"
    | "pdf"
    | "presentation"
    | "spreadsheet"
    | "structured"
    | "xml";
  readonly mimeType: string;
  readonly previewText?: string;
}

interface StoredImageArtifactV1 {
  readonly artifactId: string;
  readonly bytesBase64: string;
  readonly classification?: DataClassification;
  readonly createdAt: string;
  readonly fileName: string;
  readonly mediaType: "image/png";
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly taskId: string;
  readonly title: string;
  readonly versionId: string;
}

const MAX_EPHEMERAL_ARTIFACTS = 64;

function setBoundedEphemeral<T>(
  map: Map<string, T>,
  key: string,
  value: T,
): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_EPHEMERAL_ARTIFACTS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

interface StoredStructuredArtifactV1 {
  readonly artifactId: string;
  readonly bytesBase64: string;
  readonly classification: DataClassification;
  readonly createdAt: string;
  readonly fileName: string;
  readonly format: StructuredArtifactFormatV1;
  readonly mimeType: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly taskId: string;
  readonly title: string;
  readonly versionId: string;
}

export interface ExternalDocumentLifecycleV1 {
  readonly externallyOwnedLifecycle: true;
  readonly requestId: string;
  readonly taskId: string;
}

export interface StoredArtifactPreviewV1 {
  readonly bytesBase64: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
}

const DEFAULT_JOB_MAX_CONCURRENCY = 2;
const DEFAULT_JOB_MAX_QUEUED = 10;

interface JobQueueLike {
  readonly stats: DocumentJobQueueStatsV1;
  close(): void;
  enqueue<T>(
    run: (slot: number, signal?: AbortSignal) => Promise<T>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<T>;
}

/**
 * Local synchronous FIFO queue used only when DesktopDocumentRuntime is
 * constructed synchronously without DesktopDocumentRuntime.create(). Mirrors
 * @teyrin/document-engine's DocumentJobQueue (which create() injects).
 */
interface InlineQueuedJob {
  readonly cleanupAbort: () => void;
  readonly reject: (error: unknown) => void;
  readonly resolve: (value: unknown) => void;
  readonly run: (slot: number, signal?: AbortSignal) => Promise<unknown>;
  readonly signal: AbortSignal | undefined;
}

class InlineDocumentJobQueue implements JobQueueLike {
  readonly #maxConcurrency: number;
  readonly #maxQueued: number;
  readonly #freeSlots: number[] = [];
  readonly #queue: InlineQueuedJob[] = [];
  #active = 0;
  #closed = false;

  constructor(maxConcurrency: number, maxQueued: number) {
    this.#maxConcurrency = maxConcurrency;
    this.#maxQueued = maxQueued;
    for (let slot = 0; slot < maxConcurrency; slot++)
      this.#freeSlots.push(slot);
  }

  get stats(): DocumentJobQueueStatsV1 {
    return {
      active: this.#active,
      maxConcurrency: this.#maxConcurrency,
      maxQueued: this.#maxQueued,
      queued: this.#queue.length,
    };
  }

  enqueue<T>(
    run: (slot: number, signal?: AbortSignal) => Promise<T>,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<T> {
    if (this.#closed)
      return Promise.reject(new Error("Document job queue is closed."));
    const { signal } = options;
    if (signal?.aborted)
      return Promise.reject(new Error("Document job was cancelled."));
    if (this.#freeSlots.length > 0) {
      return this.#start(this.#freeSlots.shift()!, run, signal);
    }
    if (this.#queue.length >= this.#maxQueued) {
      return Promise.reject(
        new Error(
          "Too many document jobs are queued. Wait for one to finish and try again.",
        ),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const cleanupAbort = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };
      const entry: InlineQueuedJob = {
        cleanupAbort,
        reject,
        resolve: resolve as (value: unknown) => void,
        run: run as (slot: number, signal?: AbortSignal) => Promise<unknown>,
        signal,
      };
      const onAbort = (): void => {
        const index = this.#queue.indexOf(entry);
        if (index !== -1) {
          this.#queue.splice(index, 1);
          entry.cleanupAbort();
          reject(new Error("Document job was cancelled."));
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#queue.push(entry);
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    while (this.#queue.length > 0) {
      const entry = this.#queue.shift()!;
      entry.cleanupAbort();
      entry.reject(new Error("Document job queue is closed."));
    }
  }

  #start<T>(
    slot: number,
    run: (slot: number, signal?: AbortSignal) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    this.#active += 1;
    let settled: Promise<T>;
    try {
      settled = Promise.resolve(run(slot, signal));
    } catch (error) {
      settled = Promise.reject(error);
    }
    return settled.finally(() => {
      this.#active -= 1;
      this.#freeSlots.push(slot);
      this.#drain();
    });
  }

  #drain(): void {
    if (this.#closed) return;
    while (this.#freeSlots.length > 0 && this.#queue.length > 0) {
      const next = this.#queue.shift()!;
      next.cleanupAbort();
      if (next.signal?.aborted) {
        next.reject(new Error("Document job was cancelled."));
        continue;
      }
      const slot = this.#freeSlots.shift()!;
      void this.#start(slot, next.run, next.signal).then(
        next.resolve,
        next.reject,
      );
    }
  }
}

export class DesktopDocumentRuntime {
  readonly #repository: DocumentEngineRepository;
  readonly #generatedRepository: GeneratedArtifactRepositoryV2;
  readonly #session: AuthenticatedControlPlaneSessionV2;
  readonly #taskEvents: TransactionalTaskEventStoreV2;
  readonly #workers: readonly IsolatedDocumentWorker[];
  readonly #jobQueue: JobQueueLike;
  readonly #previewDirectory: string;
  readonly #ephemeralImageArtifacts = new Map<string, StoredImageArtifactV1>();
  readonly #ephemeralStructuredArtifacts = new Map<
    string,
    StoredStructuredArtifactV1
  >();

  private constructor(options: {
    readonly jobQueue?: DocumentJobQueue;
    readonly maxConcurrency?: number;
    readonly maxQueued?: number;
    readonly previewDirectory: string;
    readonly repository: DocumentEngineRepository;
    readonly generatedRepository: GeneratedArtifactRepositoryV2;
    readonly session: AuthenticatedControlPlaneSessionV2;
    readonly taskEvents: TransactionalTaskEventStoreV2;
    readonly worker?: IsolatedDocumentWorker;
    readonly workers?: readonly IsolatedDocumentWorker[];
  }) {
    this.#previewDirectory = options.previewDirectory;
    this.#repository = options.repository;
    this.#generatedRepository = options.generatedRepository;
    this.#session = options.session;
    this.#taskEvents = options.taskEvents;
    const workers =
      options.workers && options.workers.length > 0
        ? [...options.workers]
        : options.worker
          ? [options.worker]
          : [];
    if (workers.length === 0) {
      throw new TypeError(
        "DesktopDocumentRuntime requires at least one worker.",
      );
    }
    this.#workers = workers;
    this.#jobQueue =
      options.jobQueue ??
      new InlineDocumentJobQueue(
        options.maxConcurrency ?? DEFAULT_JOB_MAX_CONCURRENCY,
        options.maxQueued ?? DEFAULT_JOB_MAX_QUEUED,
      );
  }

  static async create(
    localState: LocalStateStore,
    session: AuthenticatedControlPlaneSessionV2,
    userDataDirectory: string,
    options?: {
      readonly guest?: DocumentWorkerGuestRunner;
    },
  ): Promise<DesktopDocumentRuntime> {
    const [documentEngine, taskRuntime, documentWorker] = await Promise.all([
      import("@teyrin/document-engine"),
      import("@teyrin/task-runtime"),
      import("@teyrin/document-worker"),
    ]);
    // Dedicated worker slots let up to 2 guest render jobs run concurrently
    // without colliding on a single guest runner's per-instance lock.
    const workers = Array.from(
      { length: documentEngine.DEFAULT_DOCUMENT_JOB_MAX_CONCURRENCY },
      () =>
        new documentWorker.IsolatedDocumentWorker({
          guest:
            options?.guest ?? documentWorker.createDocumentWorkerGuestRunner(),
        }),
    );
    return new DesktopDocumentRuntime({
      jobQueue: new documentEngine.DocumentJobQueue(),
      previewDirectory: join(userDataDirectory, "artifact-previews"),
      repository: new documentEngine.DocumentEngineRepository(localState),
      generatedRepository: new documentEngine.GeneratedArtifactRepositoryV2(
        localState,
      ),
      session,
      taskEvents: new taskRuntime.TransactionalTaskEventStoreV2(localState),
      workers,
    });
  }

  jobQueueStats(): DocumentJobQueueStatsV1 {
    return this.#jobQueue.stats;
  }

  listArtifacts(): readonly DesktopArtifactViewV1[] {
    const mapped = this.#repository
      .listArtifacts(this.#session.scope)
      .filter((entry) => entry.status === "ready")
      .flatMap((entry) => {
        const bundle = this.#repository.loadArtifact(
          this.#session.scope,
          entry.artifactId,
        );
        return bundle ? [artifactView(bundle)] : [];
      });
    const generated = this.#generatedRepository
      .listArtifacts(this.#session.scope)
      .flatMap((entry) => {
        const bundle = this.#generatedRepository.loadArtifact(
          this.#session.scope,
          entry.artifactId,
        );
        return bundle ? [generatedArtifactView(bundle)] : [];
      });
    const images = this.#listStoredImageArtifacts().map(imageArtifactView);
    const structured = this.#listStoredStructuredArtifacts().map(
      structuredArtifactView,
    );
    return [...mapped, ...generated, ...images, ...structured].sort(
      (left, right) => right.createdAt.localeCompare(left.createdAt),
    );
  }

  artifactLocatorsForTask(taskId: string): readonly ChatRunArtifactLocatorV1[] {
    const mapped = this.#repository
      .listArtifacts(this.#session.scope)
      .flatMap((entry) => {
        const bundle = this.#repository.loadArtifact(
          this.#session.scope,
          entry.artifactId,
        );
        return bundle &&
          bundle.artifact.status === "ready" &&
          bundle.artifact.taskId === taskId &&
          bundle.version.taskId === taskId &&
          bundle.version.status === "ready"
          ? [
              {
                artifactId: bundle.artifact.artifactId,
                contentHash: bundle.version.sha256,
                taskId,
                versionId: bundle.version.versionId,
              },
            ]
          : [];
      });
    const generated = this.#generatedRepository
      .listArtifacts(this.#session.scope)
      .flatMap((entry) => {
        const bundle = this.#generatedRepository.loadArtifact(
          this.#session.scope,
          entry.artifactId,
        );
        return bundle &&
          bundle.artifact.status === "ready" &&
          bundle.artifact.taskId === taskId
          ? [
              {
                artifactId: bundle.artifact.artifactId,
                contentHash: bundle.bytes.sha256,
                taskId,
                versionId: bundle.versionId,
              },
            ]
          : [];
      });
    const images = this.#listStoredImageArtifacts()
      .filter((entry) => entry.taskId === taskId)
      .map((entry) => ({
        artifactId: entry.artifactId,
        contentHash: entry.sha256,
        taskId,
        versionId: entry.versionId,
      }));
    const structured = this.#listStoredStructuredArtifacts()
      .filter((entry) => entry.taskId === taskId)
      .map((entry) => ({
        artifactId: entry.artifactId,
        contentHash: entry.sha256,
        taskId,
        versionId: entry.versionId,
      }));
    return [...mapped, ...generated, ...images, ...structured];
  }

  artifactsForLocators(
    locators: readonly ChatRunArtifactLocatorV1[],
  ): readonly DesktopArtifactViewV1[] {
    return locators.flatMap((locator) => {
      const mapped = this.#repository.loadArtifact(
        this.#session.scope,
        locator.artifactId,
      );
      if (
        mapped &&
        mapped.artifact.status === "ready" &&
        mapped.artifact.taskId === locator.taskId &&
        mapped.version.taskId === locator.taskId &&
        mapped.version.status === "ready" &&
        mapped.version.versionId === locator.versionId &&
        mapped.version.sha256 === locator.contentHash
      ) {
        return [artifactView(mapped)];
      }
      const generated = this.#generatedRepository.loadArtifact(
        this.#session.scope,
        locator.artifactId,
      );
      if (
        generated &&
        generated.artifact.status === "ready" &&
        generated.artifact.taskId === locator.taskId &&
        generated.versionId === locator.versionId &&
        generated.bytes.sha256 === locator.contentHash
      ) {
        return [generatedArtifactView(generated)];
      }
      const image = this.#loadStoredImageArtifact(locator.artifactId);
      if (
        image &&
        image.taskId === locator.taskId &&
        image.versionId === locator.versionId &&
        image.sha256 === locator.contentHash
      ) {
        return [imageArtifactView(image)];
      }
      const structured = this.#loadStoredStructuredArtifact(locator.artifactId);
      return structured &&
        structured.taskId === locator.taskId &&
        structured.versionId === locator.versionId &&
        structured.sha256 === locator.contentHash
        ? [structuredArtifactView(structured)]
        : [];
    });
  }

  async createPdfArtifact(
    file: {
      readonly bytes: Uint8Array;
      readonly fileName: string;
      readonly mimeType: "application/pdf";
      readonly title: string;
    },
    options: {
      readonly classification: DataClassification;
      readonly lifecycle: ExternalDocumentLifecycleV1;
      readonly signal?: AbortSignal;
      readonly sourceHashes: readonly string[];
    },
  ): Promise<DesktopArtifactViewV1> {
    if (options.signal?.aborted) {
      throw new Error("PDF creation was cancelled.");
    }
    const rendered = await renderScannedPdfPages(
      file.bytes,
      Array.from({ length: MAX_PDF_PREVIEW_PAGES }, (_, index) => index + 1),
      { dpi: 150, maxPages: MAX_PDF_PREVIEW_PAGES, timeoutMs: 15_000 },
    );
    if (options.signal?.aborted) throw new Error("PDF creation was cancelled.");
    const artifactId = `artifact_${randomUUID()}`;
    const versionId = `version_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const bytesBase64 = Buffer.from(file.bytes).toString("base64");
    const hash = createHash("sha256").update(file.bytes).digest("hex");
    const output: DocumentJobOutputV1 = {
      bytesBase64,
      logicalName: file.fileName || `${safeFileName(file.title)}.pdf`,
      mediaType: "application/pdf",
      role: "pdf",
      sha256: hash,
      sizeBytes: file.bytes.byteLength,
    };
    const pageFiles =
      rendered.pages.length > 0
        ? rendered.pages.map((page) => ({
            bytes: page.bytes,
            name: `page-${page.page}.png`,
          }))
        : [
            {
              bytes: Buffer.from(ARTIFACT_PLACEHOLDER_PNG_BASE64, "base64"),
              name: OFFICE_PREVIEW_UNAVAILABLE,
            },
          ];
    const previews = pageFiles.map(({ bytes, name }): DocumentJobOutputV1 => ({
      bytesBase64: Buffer.from(bytes).toString("base64"),
      logicalName: name,
      mediaType: "image/png",
      role: "preview",
      sha256: sha256(bytes),
      sizeBytes: bytes.byteLength,
    }));
    const bundle = createBundle({
      artifactId,
      classification: options.classification,
      createdAt,
      format: "pdf",
      mediaType: "application/pdf",
      output,
      previews,
      scope: this.#session.scope,
      sources: [],
      taskId: options.lifecycle.taskId,
      title: file.title.slice(0, 240),
      toolVersions: [{ tool: "teyrin-pdf-writer", version: "1.0.0" }],
      versionId,
    });
    this.#repository.completeArtifactBatch(
      [bundle],
      `pdf_artifact_${randomUUID()}`,
    );
    return artifactView(bundle);
  }

  async createImageArtifact(
    file: {
      readonly bytes: Uint8Array;
      readonly fileName: string;
      readonly mimeType: "image/png";
      readonly title: string;
    },
    options: {
      readonly classification?: DataClassification;
      readonly lifecycle: ExternalDocumentLifecycleV1;
    },
  ): Promise<DesktopArtifactViewV1> {
    const artifactId = `artifact_${randomUUID()}`;
    const versionId = `version_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const bytesBase64 = Buffer.from(file.bytes).toString("base64");
    const hash = createHash("sha256").update(file.bytes).digest("hex");
    const classification = options.classification ?? "internal";
    const record: StoredImageArtifactV1 = {
      artifactId,
      bytesBase64,
      classification,
      createdAt,
      fileName: file.fileName || `${safeFileName(file.title)}.png`,
      mediaType: "image/png",
      sha256: hash,
      sizeBytes: file.bytes.byteLength,
      taskId: options.lifecycle.taskId,
      title: file.title.slice(0, 240),
      versionId,
    };
    if (classification === "confidential" || classification === "restricted") {
      // Keep sensitive generated images and screenshots strictly in bounded
      // memory rather than writing plaintext JSON under `artifact-previews/`.
      setBoundedEphemeral(this.#ephemeralImageArtifacts, artifactId, record);
      return imageArtifactView(record);
    }
    const dir = this.#imageArtifactDirectory();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${artifactId}.json`), JSON.stringify(record), {
      encoding: "utf8",
      mode: 0o600,
    });
    return imageArtifactView(record);
  }

  /** A picture made earlier, for reuse in a document or another picture. */
  picture(artifactId: string): PictureV1 | undefined {
    const stored = this.#loadStoredImageArtifact(artifactId);
    return stored
      ? {
          bytes: new Uint8Array(Buffer.from(stored.bytesBase64, "base64")),
          classification: stored.classification ?? "confidential",
          mediaType: "image/png",
          name: stored.title,
        }
      : undefined;
  }

  async createStructuredArtifact(
    file: {
      readonly bytes: Uint8Array;
      readonly fileName: string;
      readonly format: StructuredArtifactFormatV1;
      readonly mimeType: string;
      readonly title: string;
    },
    options: {
      readonly classification: DataClassification;
      readonly lifecycle: ExternalDocumentLifecycleV1;
      readonly sourceHashes?: readonly string[];
    },
  ): Promise<DesktopArtifactViewV1> {
    const artifactId = `artifact_${randomUUID()}`;
    const versionId = `version_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const bytesBase64 = Buffer.from(file.bytes).toString("base64");
    const hash = createHash("sha256").update(file.bytes).digest("hex");
    const record: StoredStructuredArtifactV1 = {
      artifactId,
      bytesBase64,
      classification: options.classification,
      createdAt,
      fileName: file.fileName || `${safeFileName(file.title)}.${file.format}`,
      format: file.format,
      mimeType: file.mimeType,
      sha256: hash,
      sizeBytes: file.bytes.byteLength,
      taskId: options.lifecycle.taskId,
      title: file.title.slice(0, 240),
      versionId,
    };
    if (
      options.classification === "confidential" ||
      options.classification === "restricted"
    ) {
      // Keep sensitive structured deliverables strictly in bounded memory rather
      // than writing plaintext JSON under `artifact-previews/`.
      setBoundedEphemeral(
        this.#ephemeralStructuredArtifacts,
        artifactId,
        record,
      );
      return structuredArtifactView(record);
    }
    const dir = this.#structuredArtifactDirectory();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${artifactId}.json`), JSON.stringify(record), {
      encoding: "utf8",
      mode: 0o600,
    });
    return structuredArtifactView(record);
  }

  readStructuredArtifact(artifactId: string):
    | {
        readonly bytes: Uint8Array;
        readonly classification: DataClassification;
        readonly fileName: string;
        readonly format: StructuredArtifactFormatV1;
        readonly mimeType: string;
        readonly title: string;
      }
    | undefined {
    const record = this.#loadStoredStructuredArtifact(artifactId);
    if (!record) return undefined;
    return {
      bytes: new Uint8Array(Buffer.from(record.bytesBase64, "base64")),
      classification: record.classification,
      fileName: record.fileName,
      format: record.format,
      mimeType: record.mimeType,
      title: record.title,
    };
  }

  /** The cells, looks and formulas of a stored spreadsheet or table. */
  async readArtifactWorkbook(
    artifactId: string,
  ): Promise<WorkbookViewV1 | undefined> {
    const office = this.officeArtifact(artifactId);
    const table = office ? undefined : this.readStructuredArtifact(artifactId);
    try {
      const writer = await import("@teyrin/office-writer");
      if (office?.format === "xlsx")
        return writer.readWorkbookView(office.bytes);
      if (table?.format === "csv" || table?.format === "tsv")
        return writer.readDelimitedView(
          Buffer.from(table.bytes)
            .toString("utf8")
            .replace(/^\uFEFF/u, ""),
          table.format === "csv" ? "," : "\t",
          table.title,
        );
    } catch {
      // The pictures and Open button still work without the live sheet.
    }
    return undefined;
  }

  readArtifactPreview(
    artifactId: string,
  ): DesktopArtifactPreviewV1 | undefined {
    if (
      typeof artifactId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(artifactId)
    ) {
      return undefined;
    }
    const mapped = this.#repository.loadArtifact(
      this.#session.scope,
      artifactId,
    );
    if (
      mapped?.artifact.status === "ready" &&
      mapped.version.status === "ready" &&
      mapped.verification.status === "passed"
    ) {
      const format = mapped.version.format;
      const mimeType =
        format === "pdf" ? "application/pdf" : OFFICE_MEDIA_TYPES.docx;
      const preview = mapped.previews[0];
      return {
        artifactId: mapped.artifact.artifactId,
        ...(format === "pdf"
          ? {
              dataUrl: `data:application/pdf;base64,${mapped.bytes.bytesBase64}`,
            }
          : preview && preview.bytesBase64 !== ARTIFACT_PLACEHOLDER_PNG_BASE64
            ? {
                dataUrl: `data:${preview.mediaType};base64,${preview.bytesBase64}`,
              }
            : {}),
        fileName: `${safeFileName(mapped.artifact.title)}.${format}`,
        kind: format === "pdf" ? "pdf" : "document",
        mimeType,
      };
    }
    const generated = this.#generatedRepository.loadArtifact(
      this.#session.scope,
      artifactId,
    );
    if (
      generated?.artifact.status === "ready" &&
      generated.verification.status === "passed"
    ) {
      const preview = generated.previews[0];
      const kind =
        generated.format === "xlsx"
          ? "spreadsheet"
          : generated.format === "pptx"
            ? "presentation"
            : "document";
      return {
        artifactId: generated.artifact.artifactId,
        ...(preview && preview.logicalName !== OFFICE_PREVIEW_UNAVAILABLE
          ? {
              dataUrl: `data:${preview.mediaType};base64,${preview.bytesBase64}`,
            }
          : {}),
        fileName: `${safeFileName(generated.artifact.title)}.${generated.format}`,
        kind,
        mimeType: OFFICE_MEDIA_TYPES[generated.format],
      };
    }
    const image = this.#loadStoredImageArtifact(artifactId);
    if (image) {
      return {
        artifactId: image.artifactId,
        dataUrl: `data:image/png;base64,${image.bytesBase64}`,
        fileName: image.fileName,
        kind: "image",
        mimeType: "image/png",
      };
    }
    const structured = this.#loadStoredStructuredArtifact(artifactId);
    if (structured) {
      return {
        artifactId: structured.artifactId,
        fileName: structured.fileName,
        kind:
          structured.format === "xml" || structured.format === "xsd"
            ? "xml"
            : "structured",
        mimeType: structured.mimeType,
        // P6 reads and writes Windows text.
        previewText: Buffer.from(structured.bytesBase64, "base64").toString(
          structured.format === "xer" ? "latin1" : "utf8",
        ),
      };
    }
    return undefined;
  }

  #imageArtifactDirectory(): string {
    return join(this.#previewDirectory, "generated-images");
  }

  #loadStoredImageArtifact(
    artifactId: string,
  ): StoredImageArtifactV1 | undefined {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(artifactId)) {
      return undefined;
    }
    const ephemeral = this.#ephemeralImageArtifacts.get(artifactId);
    if (ephemeral) return ephemeral;
    const filePath = join(this.#imageArtifactDirectory(), `${artifactId}.json`);
    if (!existsSync(filePath)) return undefined;
    try {
      const parsed = JSON.parse(
        readFileSync(filePath, "utf8"),
      ) as Partial<StoredImageArtifactV1>;
      if (
        typeof parsed.artifactId === "string" &&
        typeof parsed.bytesBase64 === "string" &&
        typeof parsed.createdAt === "string" &&
        typeof parsed.fileName === "string" &&
        parsed.mediaType === "image/png" &&
        typeof parsed.sha256 === "string" &&
        typeof parsed.sizeBytes === "number" &&
        typeof parsed.taskId === "string" &&
        typeof parsed.title === "string" &&
        typeof parsed.versionId === "string"
      ) {
        return parsed as StoredImageArtifactV1;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  #listStoredImageArtifacts(): readonly StoredImageArtifactV1[] {
    const results: StoredImageArtifactV1[] = [
      ...this.#ephemeralImageArtifacts.values(),
    ];
    const seen = new Set(results.map((item) => item.artifactId));
    const dir = this.#imageArtifactDirectory();
    if (!existsSync(dir)) return results;
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".json")) continue;
        const id = name.slice(0, -".json".length);
        if (seen.has(id)) continue;
        const item = this.#loadStoredImageArtifact(id);
        if (item) results.push(item);
      }
    } catch {
      return results;
    }
    return results;
  }

  #structuredArtifactDirectory(): string {
    return join(this.#previewDirectory, "generated-structured");
  }

  #loadStoredStructuredArtifact(
    artifactId: string,
  ): StoredStructuredArtifactV1 | undefined {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(artifactId)) {
      return undefined;
    }
    const ephemeral = this.#ephemeralStructuredArtifacts.get(artifactId);
    if (ephemeral) return ephemeral;
    const filePath = join(
      this.#structuredArtifactDirectory(),
      `${artifactId}.json`,
    );
    if (!existsSync(filePath)) return undefined;
    try {
      const parsed = JSON.parse(
        readFileSync(filePath, "utf8"),
      ) as Partial<StoredStructuredArtifactV1>;
      if (
        typeof parsed.artifactId === "string" &&
        typeof parsed.bytesBase64 === "string" &&
        typeof parsed.createdAt === "string" &&
        typeof parsed.fileName === "string" &&
        typeof parsed.format === "string" &&
        typeof parsed.mimeType === "string" &&
        typeof parsed.sha256 === "string" &&
        typeof parsed.sizeBytes === "number" &&
        typeof parsed.taskId === "string" &&
        typeof parsed.title === "string" &&
        typeof parsed.versionId === "string"
      ) {
        return {
          ...parsed,
          classification: parsed.classification ?? "internal",
        } as StoredStructuredArtifactV1;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  #listStoredStructuredArtifacts(): readonly StoredStructuredArtifactV1[] {
    const results: StoredStructuredArtifactV1[] = [
      ...this.#ephemeralStructuredArtifacts.values(),
    ];
    const dir = this.#structuredArtifactDirectory();
    if (!existsSync(dir)) return results;
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".json")) continue;
        const id = name.slice(0, -".json".length);
        const item = this.#loadStoredStructuredArtifact(id);
        if (item) results.push(item);
      }
    } catch {
      return [];
    }
    return results;
  }

  /**
   * Stores an Office file main built or edited, once the isolated worker has
   * checked it and rendered it to PDF and page previews. Nothing reaches the
   * artifact store unrendered.
   */
  async createOfficeArtifact(
    file: {
      readonly bytes: Uint8Array;
      readonly format: "docx" | "pptx" | "xlsx";
      readonly title: string;
    },
    options: {
      readonly classification: DataClassification;
      readonly lifecycle: ExternalDocumentLifecycleV1;
      readonly signal?: AbortSignal;
      readonly sourceHashes: readonly string[];
    },
  ): Promise<DesktopArtifactViewV1> {
    const { lifecycle, signal } = options;
    const renderId = randomUUID();
    const toolCallId = `office_render_${renderId}`;
    const artifactId = `artifact_${randomUUID()}`;
    const versionId = `version_${randomUUID()}`;
    const inputBytesBase64 = Buffer.from(file.bytes).toString("base64");
    const job: OfficeRenderJobRequestV3 = {
      artifactId,
      contractVersion: "2026-10-22",
      format: file.format,
      idempotencyKey: `office_render_${renderId}`,
      inputBytesBase64,
      limits: {
        maximumExpandedBytes: 67_108_864,
        maximumInputBytes: 8_388_608,
        maximumOutputBytes: 33_554_432,
        maximumPages: 100,
        timeoutMs: 120_000,
      },
      recipe: "office.render-v3",
      scope: this.#session.scope,
      taskId: lifecycle.taskId,
      versionId,
    };
    await this.#append({
      idempotencyKey: `${toolCallId}_started`,
      occurredAt: new Date().toISOString(),
      payload: {
        kind: "tool.started",
        requestHash: sha256(inputBytesBase64),
        toolCallId,
        toolName: job.recipe,
      },
      taskId: lifecycle.taskId,
      type: "tool.started",
    });
    let result;
    try {
      result = await this.#executeQueued(
        (worker, jobSignal) => worker.execute(job, jobSignal),
        signal,
      );
    } catch (error) {
      await this.#append({
        idempotencyKey: `${toolCallId}_failed`,
        occurredAt: new Date().toISOString(),
        payload: {
          errorCode: "document_worker_failed",
          kind: "tool.failed",
          toolCallId,
        },
        taskId: lifecycle.taskId,
        type: "tool.failed",
      }).catch(() => undefined);
      throw error;
    }
    const previews = result.outputs.filter(
      (output) => output.role === "preview",
    );
    const resultHash = sha256(
      result.outputs.map((output) => output.sha256).join(""),
    );
    await this.#append({
      idempotencyKey: `${toolCallId}_completed`,
      occurredAt: new Date().toISOString(),
      payload: { kind: "tool.completed", resultHash, toolCallId },
      taskId: lifecycle.taskId,
      type: "tool.completed",
    });
    const createdAt = new Date().toISOString();
    const extension = file.format;
    const bundle: GeneratedArtifactBundleV2 = {
      artifact: {
        artifactId,
        contractVersion: "2026-08-14",
        createdAt,
        scope: this.#session.scope,
        status: "ready",
        taskId: lifecycle.taskId,
        title: file.title.slice(0, 240),
      },
      bytes: {
        bytesBase64: inputBytesBase64,
        logicalName: `${safeFileName(file.title)}.${extension}`,
        mediaType: OFFICE_MEDIA_TYPES[file.format],
        role: "document",
        sha256: result.inputSha256,
        sizeBytes: file.bytes.byteLength,
      },
      classification: options.classification,
      contractVersion: "2026-08-14",
      format: file.format,
      previews,
      sourceHashes: [...options.sourceHashes],
      verification: {
        checks: [
          { code: "structure_valid", status: "passed" },
          { code: "active_content_absent", status: "passed" },
          { code: "external_relationships_absent", status: "passed" },
          { code: "page_rendered", status: "passed" },
        ],
        createdAt,
        status: "passed",
        toolVersions: result.toolVersions,
      },
      versionId,
    };
    this.#generatedRepository.completeArtifact(
      bundle,
      `office_artifact_${renderId}`,
    );
    return generatedArtifactView(bundle);
  }

  /**
   * Stores an Office file main built and checked in-app (M10), with preview
   * pages Electron drew. Used on every install, so documents need neither
   * the sandbox nor LibreOffice. A check that could only be approximated
   * in-app is recorded as a warning, never as passed.
   */
  async storeOfficeArtifact(
    file: {
      readonly bytes: Uint8Array;
      readonly format: "docx" | "pptx" | "xlsx";
      readonly title: string;
    },
    options: {
      readonly checks: readonly {
        readonly code: string;
        readonly status: "passed" | "warning";
      }[];
      readonly classification: DataClassification;
      readonly lifecycle: ExternalDocumentLifecycleV1;
      readonly previews: readonly Uint8Array[];
      readonly sourceHashes: readonly string[];
    },
  ): Promise<DesktopArtifactViewV1> {
    const renderId = randomUUID();
    const toolCallId = `office_render_${renderId}`;
    const artifactId = `artifact_${randomUUID()}`;
    const versionId = `version_${randomUUID()}`;
    const inputBytesBase64 = Buffer.from(file.bytes).toString("base64");
    const { lifecycle } = options;
    await this.#append({
      idempotencyKey: `${toolCallId}_started`,
      occurredAt: new Date().toISOString(),
      payload: {
        kind: "tool.started",
        requestHash: sha256(inputBytesBase64),
        toolCallId,
        toolName: "office.render-inapp",
      },
      taskId: lifecycle.taskId,
      type: "tool.started",
    });
    const baseName = safeFileName(file.title);
    // The bundle contract requires a preview payload. The renderer and tool
    // omit this sentinel so a successful export never presents a blank page.
    const previewFiles =
      options.previews.length > 0
        ? options.previews
        : [Buffer.from(ARTIFACT_PLACEHOLDER_PNG_BASE64, "base64")];
    const previews = previewFiles.map((png, index) => ({
      bytesBase64: Buffer.from(png).toString("base64"),
      logicalName:
        options.previews.length > 0
          ? `${baseName}-preview-${index + 1}.png`
          : OFFICE_PREVIEW_UNAVAILABLE,
      mediaType: "image/png" as const,
      role: "preview" as const,
      sha256: sha256(png),
      sizeBytes: png.byteLength,
    }));
    await this.#append({
      idempotencyKey: `${toolCallId}_completed`,
      occurredAt: new Date().toISOString(),
      payload: {
        kind: "tool.completed",
        resultHash: sha256(previews.map((preview) => preview.sha256).join("")),
        toolCallId,
      },
      taskId: lifecycle.taskId,
      type: "tool.completed",
    });
    const createdAt = new Date().toISOString();
    const bundle: GeneratedArtifactBundleV2 = {
      artifact: {
        artifactId,
        contractVersion: "2026-08-14",
        createdAt,
        scope: this.#session.scope,
        status: "ready",
        taskId: lifecycle.taskId,
        title: file.title.slice(0, 240),
      },
      bytes: {
        bytesBase64: inputBytesBase64,
        logicalName: `${baseName}.${file.format}`,
        mediaType: OFFICE_MEDIA_TYPES[file.format],
        role: "document",
        sha256: sha256(file.bytes),
        sizeBytes: file.bytes.byteLength,
      },
      classification: options.classification,
      contractVersion: "2026-08-14",
      format: file.format,
      previews,
      sourceHashes: [...options.sourceHashes],
      verification: {
        checks: options.checks.map((check) => ({ ...check })),
        createdAt,
        status: "passed",
        toolVersions: [{ tool: "teyrin-inapp-office", version: "1" }],
      },
      versionId,
    };
    this.#generatedRepository.completeArtifact(
      bundle,
      `office_artifact_${renderId}`,
    );
    return generatedArtifactView(bundle);
  }

  /** A stored PDF's bytes, for filling in as a form. */
  pdfArtifact(artifactId: string):
    | {
        readonly bytes: Uint8Array;
        readonly classification: DataClassification;
        readonly title: string;
      }
    | undefined {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(artifactId))
      return undefined;
    const mapped = this.#repository.loadArtifact(
      this.#session.scope,
      artifactId,
    );
    return mapped?.artifact.status === "ready" &&
      mapped.version.status === "ready" &&
      mapped.verification.status === "passed" &&
      mapped.version.format === "pdf"
      ? {
          bytes: new Uint8Array(
            Buffer.from(mapped.bytes.bytesBase64, "base64"),
          ),
          classification: mapped.version.classification,
          title: mapped.artifact.title,
        }
      : undefined;
  }

  /** A stored Office artifact's bytes, for editing into a new version. */
  officeArtifact(artifactId: string):
    | {
        readonly bytes: Uint8Array;
        readonly classification: DataClassification;
        readonly format: "docx" | "pptx" | "xlsx";
        readonly title: string;
      }
    | undefined {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(artifactId))
      return undefined;
    const generated = this.#generatedRepository.loadArtifact(
      this.#session.scope,
      artifactId,
    );
    if (
      generated?.artifact.status === "ready" &&
      generated.verification.status === "passed"
    )
      return {
        bytes: new Uint8Array(
          Buffer.from(generated.bytes.bytesBase64, "base64"),
        ),
        classification: generated.classification,
        format: generated.format,
        title: generated.artifact.title,
      };
    const mapped = this.#repository.loadArtifact(
      this.#session.scope,
      artifactId,
    );
    if (
      mapped?.artifact.status === "ready" &&
      mapped.version.status === "ready" &&
      mapped.verification.status === "passed" &&
      mapped.version.format === "docx"
    )
      return {
        bytes: new Uint8Array(Buffer.from(mapped.bytes.bytesBase64, "base64")),
        classification: mapped.version.classification,
        format: "docx",
        title: mapped.artifact.title,
      };
    return undefined;
  }

  /** Stored preview images for a verified artifact (for visual-loop checks). */
  officeArtifactPreviews(
    artifactId: string,
  ): readonly StoredArtifactPreviewV1[] {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(artifactId)) return [];
    const generated = this.#generatedRepository.loadArtifact(
      this.#session.scope,
      artifactId,
    );
    if (
      generated?.artifact.status === "ready" &&
      generated.verification.status === "passed"
    ) {
      return generated.previews
        .filter((preview) => preview.logicalName !== OFFICE_PREVIEW_UNAVAILABLE)
        .map((preview) => ({
          bytesBase64: preview.bytesBase64,
          mediaType: preview.mediaType,
          sizeBytes: preview.sizeBytes,
        }));
    }
    const mapped = this.#repository.loadArtifact(
      this.#session.scope,
      artifactId,
    );
    if (
      mapped?.artifact.status === "ready" &&
      mapped.version.status === "ready" &&
      mapped.verification.status === "passed"
    ) {
      return mapped.previews
        .filter(
          (preview) => preview.bytesBase64 !== ARTIFACT_PLACEHOLDER_PNG_BASE64,
        )
        .map((preview) => ({
          bytesBase64: preview.bytesBase64,
          mediaType: preview.mediaType,
          sizeBytes: preview.sizeBytes,
        }));
    }
    return [];
  }

  async createProjectBrief(
    input: unknown,
    lifecycle?: ExternalDocumentLifecycleV1,
    signal?: AbortSignal,
    options?: { readonly classification?: DataClassification },
  ): Promise<readonly DesktopArtifactViewV1[]> {
    const effectiveClassification: DataClassification =
      options?.classification ?? "internal";
    const brief = assertProjectBriefInput(input);
    const requestId = lifecycle?.requestId ?? randomUUID();
    const taskId = lifecycle?.taskId ?? `document_${requestId}`;
    const toolCallId = `document_worker_${requestId}`;
    const occurredAt = new Date().toISOString();
    const fingerprint = sha256(JSON.stringify(brief));
    if (!lifecycle) {
      await this.#append({
        idempotencyKey: `document_created_${requestId}`,
        occurredAt,
        payload: { kind: "task.created", requestFingerprint: fingerprint },
        taskId,
        type: "task.created",
      });
    }
    let toolStarted = false;
    let toolCompleted = false;
    try {
      const templateBytes = projectBriefTemplateBytes();
      const templateDefinition = projectBriefTemplateDefinition(
        this.#session.scope,
      );
      this.#repository.approveTemplate(
        {
          bytes: binaryPayload(templateBytes, docxMediaType),
          definition: templateDefinition,
        },
        "approve_teyrin_project_brief_v1",
      );
      const docxArtifactId = `artifact_${randomUUID()}`;
      const docxVersionId = `version_${randomUUID()}`;
      const pdfArtifactId = `artifact_${randomUUID()}`;
      const pdfVersionId = `version_${randomUUID()}`;
      const job = {
        artifactId: docxArtifactId,
        contractVersion: "2026-08-13" as const,
        fieldValues: [
          { fieldId: "project_name", value: brief.title },
          { fieldId: "overview", value: brief.overview },
          { fieldId: "priorities", value: brief.priorities },
          { fieldId: "next_steps", value: brief.nextSteps },
        ],
        idempotencyKey: `document_job_${requestId}`,
        inputBytesBase64: Buffer.from(templateBytes).toString("base64"),
        limits: {
          maximumExpandedBytes: 67_108_864,
          maximumInputBytes: 8_388_608,
          maximumOutputBytes: 33_554_432,
          maximumPages: 100,
          timeoutMs: 120_000,
        },
        recipe: "docx.map-render-v1" as const,
        scope: this.#session.scope,
        taskId,
        templateDefinition,
        templateId: templateDefinition.templateId,
        versionId: docxVersionId,
      };
      await this.#append({
        idempotencyKey: `document_tool_started_${requestId}`,
        occurredAt: new Date().toISOString(),
        payload: {
          kind: "tool.started",
          requestHash: sha256(JSON.stringify(job)),
          toolCallId,
          toolName: "document.map-render-v1",
        },
        taskId,
        type: "tool.started",
      });
      toolStarted = true;
      const result = await this.#executeQueued(
        (worker, jobSignal) => worker.execute(job, jobSignal),
        signal,
      );
      const documentOutput = requireOutput(result.outputs, "document");
      const pdfOutput = requireOutput(result.outputs, "pdf");
      const previewOutputs = result.outputs.filter(
        (output) => output.role === "preview",
      );
      const resultHash = sha256(
        result.outputs.map((output) => output.sha256).join(""),
      );
      await this.#append({
        idempotencyKey: `document_tool_completed_${requestId}`,
        occurredAt: new Date().toISOString(),
        payload: { kind: "tool.completed", resultHash, toolCallId },
        taskId,
        type: "tool.completed",
      });
      toolCompleted = true;
      const createdAt = new Date().toISOString();
      const docxBundle = createBundle({
        artifactId: docxArtifactId,
        classification: effectiveClassification,
        createdAt,
        format: "docx",
        mediaType: docxMediaType,
        output: documentOutput,
        previews: previewOutputs,
        scope: this.#session.scope,
        sources: [],
        taskId,
        templateId: templateDefinition.templateId,
        title: brief.title,
        toolVersions: result.toolVersions,
        versionId: docxVersionId,
      });
      const pdfBundle = createBundle({
        artifactId: pdfArtifactId,
        classification: effectiveClassification,
        createdAt,
        format: "pdf",
        mediaType: "application/pdf",
        output: pdfOutput,
        previews: previewOutputs,
        scope: this.#session.scope,
        sources: [
          {
            classification: effectiveClassification,
            sha256: documentOutput.sha256,
            sourceId: docxArtifactId,
            versionId: docxVersionId,
          },
        ],
        taskId,
        title: `${brief.title} (PDF)`,
        toolVersions: result.toolVersions,
        versionId: pdfVersionId,
      });
      this.#repository.completeArtifactBatch(
        [docxBundle, pdfBundle],
        `document_batch_${requestId}`,
      );
      if (!lifecycle) {
        await this.#append({
          idempotencyKey: `document_completed_${requestId}`,
          occurredAt: new Date().toISOString(),
          payload: { kind: "task.completed", resultHash },
          taskId,
          type: "task.completed",
        });
      }
      return [artifactView(docxBundle), artifactView(pdfBundle)];
    } catch (error) {
      if (toolStarted && !toolCompleted) {
        await this.#append({
          idempotencyKey: `document_tool_failed_${requestId}`,
          occurredAt: new Date().toISOString(),
          payload: {
            errorCode: "document_worker_failed",
            kind: "tool.failed",
            toolCallId,
          },
          taskId,
          type: "tool.failed",
        }).catch(() => undefined);
      }
      if (!lifecycle) {
        await this.#append({
          idempotencyKey: `document_failed_${requestId}`,
          occurredAt: new Date().toISOString(),
          payload: {
            errorCode: "document_creation_failed",
            kind: "task.failed",
          },
          taskId,
          type: "task.failed",
        }).catch(() => undefined);
      }
      throw error;
    }
  }

  async openArtifact(
    input: unknown,
  ): Promise<{ readonly status: "cancelled" | "opened" }> {
    const bundle = this.#requireAnyArtifact(input);
    const destination = await this.#chooseExportPath(bundle);
    if (!destination) return { status: "cancelled" };
    await writeFile(destination, Buffer.from(bundle.bytesBase64, "base64"));
    const failure = await shell.openPath(destination);
    if (failure) throw new Error("The verified artifact could not be opened.");
    return { status: "opened" };
  }

  async saveArtifact(
    input: unknown,
    initialFolder?: string,
  ): Promise<{ readonly status: "cancelled" | "saved" }> {
    const bundle = this.#requireAnyArtifact(input);
    const destination = await this.#chooseExportPath(bundle, initialFolder);
    if (!destination) return { status: "cancelled" };
    await writeFile(destination, Buffer.from(bundle.bytesBase64, "base64"));
    return { status: "saved" };
  }

  getArtifactDownload(input: {
    readonly artifactId: string;
    readonly versionId: string;
  }): {
    readonly bytes: Buffer;
    readonly fileName: string;
    readonly mimeType: string;
  } {
    const bundle = this.#requireAnyArtifact(input);
    const mimeMap: Record<DesktopArtifactViewV1["format"], string> = {
      csv: "text/csv",
      docx: OFFICE_MEDIA_TYPES.docx,
      html: "text/html",
      json: "application/json",
      jsonl: "application/x-ndjson",
      md: "text/markdown",
      mmd: "text/x-mermaid",
      pdf: "application/pdf",
      png: "image/png",
      pptx: OFFICE_MEDIA_TYPES.pptx,
      svg: "image/svg+xml",
      toml: "application/toml",
      tsv: "text/tab-separated-values",
      txt: "text/plain",
      xer: "application/octet-stream",
      xlsx: OFFICE_MEDIA_TYPES.xlsx,
      xml: "application/xml",
      xsd: "application/xsd+xml",
      yaml: "application/yaml",
    };
    return {
      bytes: Buffer.from(bundle.bytesBase64, "base64"),
      fileName: `${safeFileName(bundle.title)}.${bundle.format}`,
      mimeType: mimeMap[bundle.format],
    };
  }

  async #chooseExportPath(
    bundle: {
      readonly format: DesktopArtifactViewV1["format"];
      readonly title: string;
    },
    initialFolder?: string,
  ): Promise<string | null> {
    const extension = bundle.format;
    const fileName = `${safeFileName(bundle.title)}.${extension}`;
    const response = await dialog.showSaveDialog({
      defaultPath: initialFolder ? join(initialFolder, fileName) : fileName,
      filters: [
        {
          extensions: [extension],
          name: artifactFormatLabel(extension),
        },
      ],
      message:
        "Save verified Teyrin artifact. The saved file is a user-managed export outside Teyrin retention.",
      properties: ["createDirectory", "showOverwriteConfirmation"],
      title: "Save verified Teyrin artifact",
    });
    if (response.canceled || !response.filePath) return null;
    const resolvedTarget = resolve(response.filePath);
    const resolvedReservedRoot = resolve(this.#previewDirectory);
    if (
      resolvedTarget === resolvedReservedRoot ||
      resolvedTarget.startsWith(resolvedReservedRoot + sep)
    ) {
      throw new Error(
        "Artifact exports cannot be saved inside the reserved artifact preview directory.",
      );
    }
    return resolvedTarget;
  }

  close(): void {
    this.#jobQueue.close();
    for (const worker of this.#workers) worker.stop();
  }

  #executeQueued<T>(
    run: (
      worker: IsolatedDocumentWorker,
      signal: AbortSignal | undefined,
    ) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    return this.#jobQueue.enqueue(
      (slot, jobSignal) => {
        const worker = this.#workers[slot % this.#workers.length]!;
        return run(worker, jobSignal);
      },
      { ...(signal ? { signal } : {}) },
    );
  }

  #requireAnyArtifact(input: unknown): {
    readonly artifactId: string;
    readonly bytesBase64: string;
    readonly format: DesktopArtifactViewV1["format"];
    readonly title: string;
    readonly versionId: string;
  } {
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).sort().join("|") !== "artifactId|versionId"
    )
      throw new TypeError("Artifact action identity is invalid.");
    const { artifactId, versionId } = input as Record<string, unknown>;
    if (
      typeof artifactId !== "string" ||
      typeof versionId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(artifactId) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(versionId)
    )
      throw new TypeError("Artifact action identity is invalid.");
    const mapped = this.#repository.loadArtifact(
      this.#session.scope,
      artifactId,
    );
    if (
      mapped?.artifact.status === "ready" &&
      mapped.version.status === "ready" &&
      mapped.verification.status === "passed" &&
      mapped.version.versionId === versionId
    )
      return {
        artifactId: mapped.artifact.artifactId,
        bytesBase64: mapped.bytes.bytesBase64,
        format: mapped.version.format,
        title: mapped.artifact.title,
        versionId: mapped.version.versionId,
      };
    const generated = this.#generatedRepository.loadArtifact(
      this.#session.scope,
      artifactId,
    );
    if (
      generated?.artifact.status === "ready" &&
      generated.verification.status === "passed" &&
      generated.versionId === versionId
    )
      return {
        artifactId: generated.artifact.artifactId,
        bytesBase64: generated.bytes.bytesBase64,
        format: generated.format,
        title: generated.artifact.title,
        versionId: generated.versionId,
      };
    const image = this.#loadStoredImageArtifact(artifactId);
    if (image && image.versionId === versionId)
      return {
        artifactId: image.artifactId,
        bytesBase64: image.bytesBase64,
        format: "png",
        title: image.title,
        versionId: image.versionId,
      };
    const structured = this.#loadStoredStructuredArtifact(artifactId);
    if (structured && structured.versionId === versionId)
      return {
        artifactId: structured.artifactId,
        bytesBase64: structured.bytesBase64,
        format: structured.format,
        title: structured.title,
        versionId: structured.versionId,
      };
    throw new Error("Verified artifact is unavailable.");
  }

  async #append(
    input: Omit<TaskEventAppendInputV2, "contractVersion">,
  ): Promise<void> {
    await this.#taskEvents.append(this.#session, {
      ...input,
      contractVersion: "2026-08-12",
    });
  }
}

const OFFICE_MEDIA_TYPES = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
} as const;

const docxMediaType =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document" as const;

export function assertProjectBriefInput(value: unknown): ProjectBriefInputV1 {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("Project brief input is required.");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join("|") !== "nextSteps|overview|priorities|title")
    throw new TypeError("Project brief input contains unsupported fields.");
  const title = boundedText(record.title, "Project title", 200);
  const overview = boundedText(record.overview, "Project overview", 2_000);
  const nextSteps = boundedText(record.nextSteps, "Project next steps", 2_000);
  if (
    !Array.isArray(record.priorities) ||
    record.priorities.length < 1 ||
    record.priorities.length > 12
  )
    throw new TypeError("Project priorities are invalid.");
  const priorities = record.priorities.map((entry) =>
    boundedText(entry, "Project priority", 300),
  );
  return { nextSteps, overview, priorities, title };
}

function boundedText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string") throw new TypeError(`${label} is required.`);
  const text = value.trim();
  if (!text || text.length > maximum || containsDisallowedControl(text))
    throw new TypeError(`${label} is invalid.`);
  return text;
}

function requireOutput(
  outputs: readonly DocumentJobOutputV1[],
  role: DocumentJobOutputV1["role"],
): DocumentJobOutputV1 {
  const matches = outputs.filter((output) => output.role === role);
  if (matches.length !== 1)
    throw new Error(`Document worker must return exactly one ${role} output.`);
  return matches[0]!;
}

export function createBundle(options: {
  readonly artifactId: string;
  readonly classification: DataClassification;
  readonly createdAt: string;
  readonly format: "docx" | "pdf";
  readonly mediaType: ArtifactVersionV1["mediaType"];
  readonly output: DocumentJobOutputV1;
  readonly previews: readonly DocumentJobOutputV1[];
  readonly scope: AuthenticatedControlPlaneSessionV2["scope"];
  readonly sources: ArtifactSourceManifestV1["sources"];
  readonly taskId: string;
  readonly templateId?: string;
  readonly title: string;
  readonly toolVersions: ArtifactVerificationReportV1["toolVersions"];
  readonly versionId: string;
}): ArtifactBundleV1 {
  const manifestId = `manifest_${randomUUID()}`;
  const reportId = `report_${randomUUID()}`;
  const artifact: ArtifactRecordV1 = {
    artifactId: options.artifactId,
    contractVersion: "2026-08-13",
    createdAt: options.createdAt,
    currentVersionId: options.versionId,
    scope: options.scope,
    status: "ready",
    taskId: options.taskId,
    title: options.title,
  };
  const version: ArtifactVersionV1 = {
    artifactId: options.artifactId,
    classification: options.classification,
    contractVersion: "2026-08-13",
    createdAt: options.createdAt,
    format: options.format,
    mediaType: options.mediaType,
    scope: options.scope,
    sha256: options.output.sha256,
    sizeBytes: options.output.sizeBytes,
    sourceManifestId: manifestId,
    status: "ready",
    taskId: options.taskId,
    ...(options.templateId ? { templateId: options.templateId } : {}),
    verificationReportId: reportId,
    versionId: options.versionId,
  };
  const renderedPreviews = options.previews.filter(
    (preview) => preview.logicalName !== OFFICE_PREVIEW_UNAVAILABLE,
  );
  return {
    artifact,
    bytes: outputPayload(options.output),
    manifest: {
      artifactId: options.artifactId,
      contractVersion: "2026-08-13",
      createdAt: options.createdAt,
      manifestId,
      scope: options.scope,
      sources: options.sources,
      taskId: options.taskId,
      versionId: options.versionId,
    },
    previews: options.previews.map(outputPayload),
    verification: {
      artifactId: options.artifactId,
      checks: [
        { code: "structure_valid", status: "passed" },
        { code: "active_content_absent", status: "passed" },
        { code: "placeholders_resolved", status: "passed" },
        { code: "branding_preserved", status: "passed" },
        ...(renderedPreviews.length > 0
          ? [{ code: "page_rendered", status: "passed" } as const]
          : [{ code: "page_preview_unavailable", status: "warning" } as const]),
      ],
      contractVersion: "2026-08-13",
      createdAt: options.createdAt,
      // ArtifactBundleV1 and DocumentEngineRepository require every stored
      // preview payload to have a matching hash-bound pageRenders entry
      // (length >= 1). When page rendering is unavailable, options.previews
      // holds the 1x1 sentinel PNG so persistence remains integrity-checked,
      // while verification checks record page_preview_unavailable and viewers
      // and tools omit the sentinel.
      pageRenders: options.previews.map((preview, index) => {
        const bytes = Buffer.from(preview.bytesBase64, "base64");
        const dimensions = pngDimensions(bytes);
        return {
          heightPixels: dimensions.height,
          pageNumber: index + 1,
          sha256: preview.sha256,
          sizeBytes: preview.sizeBytes,
          widthPixels: dimensions.width,
        };
      }),
      reportId,
      scope: options.scope,
      status: "passed",
      toolVersions: options.toolVersions,
      versionId: options.versionId,
    },
    version,
  };
}

const ARTIFACT_PLACEHOLDER_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=";
const OFFICE_PREVIEW_UNAVAILABLE = "preview-unavailable.png";
const MAX_PDF_PREVIEW_PAGES = 16;

function artifactView(bundle: ArtifactBundleV1): DesktopArtifactViewV1 {
  const preview = bundle.previews[0];
  const hasRealPreview =
    preview !== undefined &&
    preview.bytesBase64 !== ARTIFACT_PLACEHOLDER_PNG_BASE64;
  return {
    artifactId: bundle.artifact.artifactId,
    createdAt: bundle.artifact.createdAt,
    format: bundle.version.format,
    ...(hasRealPreview
      ? {
          previewDataUrl: `data:${preview.mediaType};base64,${preview.bytesBase64}`,
        }
      : {}),
    sizeBytes: bundle.version.sizeBytes,
    status: "ready",
    title: bundle.artifact.title,
    verification: "passed",
    versionId: bundle.version.versionId,
  };
}

function generatedArtifactView(
  bundle: GeneratedArtifactBundleV2,
): DesktopArtifactViewV1 {
  const preview = bundle.previews[0];
  return {
    artifactId: bundle.artifact.artifactId,
    createdAt: bundle.artifact.createdAt,
    format: bundle.format,
    ...(preview && preview.logicalName !== OFFICE_PREVIEW_UNAVAILABLE
      ? {
          previewDataUrl: `data:${preview.mediaType};base64,${preview.bytesBase64}`,
        }
      : {}),
    sizeBytes: bundle.bytes.sizeBytes,
    status: "ready",
    title: bundle.artifact.title,
    verification: "passed",
    versionId: bundle.versionId,
  };
}

function imageArtifactView(
  image: StoredImageArtifactV1,
): DesktopArtifactViewV1 {
  return {
    artifactId: image.artifactId,
    createdAt: image.createdAt,
    format: "png",
    previewDataUrl: `data:image/png;base64,${image.bytesBase64}`,
    sizeBytes: image.sizeBytes,
    status: "ready",
    title: image.title,
    verification: "passed",
    versionId: image.versionId,
  };
}

function structuredArtifactView(
  record: StoredStructuredArtifactV1,
): DesktopArtifactViewV1 {
  return {
    artifactId: record.artifactId,
    createdAt: record.createdAt,
    format: record.format,
    sizeBytes: record.sizeBytes,
    status: "ready",
    title: record.title,
    verification: "passed",
    versionId: record.versionId,
  };
}

function artifactFormatLabel(format: DesktopArtifactViewV1["format"]): string {
  if (format === "pdf") return "PDF document";
  if (format === "png") return "PNG image";
  if (format === "docx") return "Word document";
  if (format === "xlsx") return "Excel workbook";
  if (format === "pptx") return "PowerPoint presentation";
  if (format === "xml") return "XML file";
  if (format === "csv") return "CSV table";
  if (format === "tsv") return "TSV table";
  if (format === "json") return "JSON data";
  if (format === "jsonl") return "JSON Lines data";
  if (format === "md") return "Markdown document";
  if (format === "mmd") return "Mermaid diagram";
  if (format === "html") return "HTML document";
  if (format === "yaml") return "YAML configuration";
  if (format === "toml") return "TOML configuration";
  if (format === "xsd") return "XML Schema (XSD)";
  if (format === "xer") return "Primavera P6 programme";
  if (format === "txt") return "Plain text document";
  return "SVG graphic";
}

function outputPayload(output: DocumentJobOutputV1) {
  return {
    bytesBase64: output.bytesBase64,
    mediaType: output.mediaType,
    sha256: output.sha256,
    sizeBytes: output.sizeBytes,
  };
}

function binaryPayload(bytes: Uint8Array, mediaType: typeof docxMediaType) {
  return {
    bytesBase64: Buffer.from(bytes).toString("base64"),
    mediaType,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.byteLength,
  };
}

function pngDimensions(bytes: Buffer): {
  readonly height: number;
  readonly width: number;
} {
  if (
    bytes.length < 24 ||
    !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    throw new Error("Document preview is not a valid PNG.");
  return { height: bytes.readUInt32BE(20), width: bytes.readUInt32BE(16) };
}

function sha256(value: string | Uint8Array): string {
  const hash = createHash("sha256");
  if (typeof value === "string") hash.update(value, "utf8");
  else hash.update(value);
  return hash.digest("hex");
}

function safeFileName(value: string): string {
  const cleaned = [...value]
    .map((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || '<>:"/\\|?*'.includes(character) ? "-" : character;
    })
    .join("")
    .trim();
  return (cleaned || "Teyrin artifact").slice(0, 120);
}

function containsDisallowedControl(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return (
      code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31)
    );
  });
}
