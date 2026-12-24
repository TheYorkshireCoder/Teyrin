import { createHash, timingSafeEqual } from "node:crypto";

import {
  WORKSPACE_FILE_V1_CONTRACT_VERSION,
  assertCanonicalScopeV2,
  assertWorkspaceFileV1,
  workspaceFileSummaryV1,
  type CanonicalScopeV2,
  type WorkspaceFileMediaTypeV1,
  type WorkspaceFileSummaryV1,
  type WorkspaceFileV1,
} from "@teyrin/contracts";
import type { LocalStateStore } from "@teyrin/local-state";

const FILE_RECORD_TABLE = "workspace_file_records_v1";
const FILE_CONTENT_TABLE = "workspace_file_content_v1";
const FILE_INDEX_TABLE = "workspace_file_index_v1";
const FILE_INDEX_RESOURCE = "workspace_files";
const FILE_EMBEDDINGS_TABLE = "workspace_file_embeddings_v1";
const MAX_UNITS = 5_000;
const MAX_UNIT_LABEL = 200;
const MAX_FILE_BYTES = 33_554_432;
const MAX_DERIVED_TEXT_CHARACTERS = 1_000_000;

/** One structural part of a file: a page, slide, sheet or section. */
export interface WorkspaceFileUnitV1 {
  readonly index: number;
  readonly kind: "page" | "section" | "sheet" | "slide" | "text";
  readonly label: string;
  readonly text: string;
}

/** Chunk vectors from one embedding model for one file revision. */
export interface WorkspaceFileEmbeddingsV1 {
  readonly chunkIds: readonly string[];
  readonly dimensions: number;
  readonly model: string;
  /** Float32 vectors, concatenated in chunk order, base64-encoded. */
  readonly vectorsBase64: string;
}

export interface WorkspaceFileContentV1 {
  readonly bytesBase64: string;
  readonly derivedText?: string;
  /** The structure the derived text came from, when the file has one. */
  readonly units?: readonly WorkspaceFileUnitV1[];
  readonly mediaType: WorkspaceFileMediaTypeV1;
  readonly sha256: string;
  readonly sizeBytes: number;
}

interface WorkspaceFileIndexSnapshotV1 {
  readonly entries: readonly WorkspaceFileSummaryV1[];
}

export interface WorkspaceFileBundleV1 {
  readonly content: WorkspaceFileContentV1;
  readonly file: WorkspaceFileV1;
}

export class WorkspaceFileIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceFileIntegrityError";
  }
}

/** Encrypted, scope-bound canonical repository for imported file bytes and metadata. */
export class WorkspaceFileRepository {
  constructor(private readonly localState: LocalStateStore) {}

  importFile(
    bundle: WorkspaceFileBundleV1,
    idempotencyKey: string,
  ): WorkspaceFileBundleV1 {
    validateBundle(bundle);
    if (bundle.file.revision !== 1 || bundle.file.status !== "ready")
      throw new WorkspaceFileIntegrityError(
        "A new workspace file must begin ready at revision one.",
      );
    return this.localState.transaction((transaction) => {
      if (
        transaction.list<WorkspaceFileV1>(
          FILE_RECORD_TABLE,
          bundle.file.scope,
          bundle.file.fileId,
        ).length > 0
      )
        throw new WorkspaceFileIntegrityError(
          "Workspace file identifier already exists.",
        );
      transaction.write({
        idempotencyKey,
        payload: bundle.content,
        resourceId: bundle.file.fileId,
        scope: bundle.file.scope,
        sequence: 1,
        table: FILE_CONTENT_TABLE,
      });
      transaction.write({
        idempotencyKey,
        payload: bundle.file,
        resourceId: bundle.file.fileId,
        scope: bundle.file.scope,
        sequence: 1,
        table: FILE_RECORD_TABLE,
      });
      this.writeIndex(
        transaction,
        bundle.file.scope,
        workspaceFileSummaryV1(bundle.file),
      );
      return bundle;
    });
  }

  loadFile(
    scope: CanonicalScopeV2,
    fileId: string,
  ): WorkspaceFileBundleV1 | undefined {
    assertCanonicalScopeV2(scope, "Workspace file load scope");
    return this.localState.transaction((transaction) => {
      const file = transaction.latestHistory<WorkspaceFileV1>(
        FILE_RECORD_TABLE,
        scope,
        fileId,
      )?.payload;
      if (!file || file.status !== "ready") return undefined;
      const content = transaction.read<WorkspaceFileContentV1>(
        FILE_CONTENT_TABLE,
        scope,
        fileId,
        1,
      )?.payload;
      if (!content)
        throw new WorkspaceFileIntegrityError(
          "Workspace file content is incomplete.",
        );
      return validateBundle({ content, file });
    });
  }

  listFiles(scope: CanonicalScopeV2): readonly WorkspaceFileSummaryV1[] {
    assertCanonicalScopeV2(scope, "Workspace file list scope");
    const snapshot =
      this.localState.latestHistory<WorkspaceFileIndexSnapshotV1>(
        FILE_INDEX_TABLE,
        scope,
        FILE_INDEX_RESOURCE,
      )?.payload;
    const entries = snapshot?.entries ?? [];
    for (const entry of entries) {
      if (entry.status !== "ready")
        throw new WorkspaceFileIntegrityError(
          "Workspace file index contains an inactive file.",
        );
    }
    return entries;
  }

  deleteFile(scope: CanonicalScopeV2, fileId: string): WorkspaceFileSummaryV1 {
    assertCanonicalScopeV2(scope, "Workspace file delete scope");
    return this.localState.transaction((transaction) => {
      const latest = transaction.latestHistory<WorkspaceFileV1>(
        FILE_RECORD_TABLE,
        scope,
        fileId,
      );
      const current = latest?.payload;
      if (!current || current.status !== "ready")
        throw new WorkspaceFileIntegrityError(
          "Workspace file is not available.",
        );
      assertWorkspaceFileV1(current);
      const tombstone: WorkspaceFileV1 = {
        ...current,
        revision: current.revision + 1,
        status: "deleted",
        updatedAt: new Date().toISOString(),
      };
      assertWorkspaceFileV1(tombstone);
      transaction.write({
        payload: tombstone,
        resourceId: fileId,
        scope,
        sequence: (latest?.sequence ?? 0) + 1,
        table: FILE_RECORD_TABLE,
      });
      this.writeIndex(transaction, scope, undefined, fileId);
      return workspaceFileSummaryV1(tombstone);
    });
  }

  /** Stores chunk vectors once per file revision and model. */
  saveEmbeddings(
    scope: CanonicalScopeV2,
    fileId: string,
    revision: number,
    embeddings: WorkspaceFileEmbeddingsV1,
  ): void {
    assertCanonicalScopeV2(scope, "Workspace file embeddings scope");
    const bytes = Buffer.from(embeddings.vectorsBase64, "base64");
    if (
      embeddings.dimensions < 1 ||
      embeddings.chunkIds.length < 1 ||
      bytes.byteLength !==
        embeddings.chunkIds.length * embeddings.dimensions * 4 ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(embeddings.model)
    )
      throw new WorkspaceFileIntegrityError(
        "Workspace file embeddings are malformed.",
      );
    const resourceId = embeddingResource(fileId, revision, embeddings.model);
    this.localState.transaction((transaction) => {
      if (transaction.latestHistory(FILE_EMBEDDINGS_TABLE, scope, resourceId))
        return;
      transaction.write({
        payload: embeddings,
        resourceId,
        scope,
        sequence: 1,
        table: FILE_EMBEDDINGS_TABLE,
      });
    });
  }

  loadEmbeddings(
    scope: CanonicalScopeV2,
    fileId: string,
    revision: number,
    model: string,
  ): WorkspaceFileEmbeddingsV1 | undefined {
    assertCanonicalScopeV2(scope, "Workspace file embeddings scope");
    return this.localState.latestHistory<WorkspaceFileEmbeddingsV1>(
      FILE_EMBEDDINGS_TABLE,
      scope,
      embeddingResource(fileId, revision, model),
    )?.payload;
  }

  private writeIndex(
    transaction: Parameters<Parameters<LocalStateStore["transaction"]>[0]>[0],
    scope: CanonicalScopeV2,
    entry?: WorkspaceFileSummaryV1,
    removeFileId?: string,
  ): void {
    const snapshots = transaction.latestHistory<WorkspaceFileIndexSnapshotV1>(
      FILE_INDEX_TABLE,
      scope,
      FILE_INDEX_RESOURCE,
    );
    const excluded = entry?.fileId ?? removeFileId;
    const entries = [...(snapshots?.payload.entries ?? [])].filter(
      (candidate) => candidate.fileId !== excluded,
    );
    if (entry) entries.unshift(entry);
    transaction.write({
      payload: { entries: entries.slice(0, 500) },
      resourceId: FILE_INDEX_RESOURCE,
      scope,
      sequence: (snapshots?.sequence ?? 0) + 1,
      table: FILE_INDEX_TABLE,
    });
  }
}

export function workspaceFileContent(
  bytes: Uint8Array,
  mediaType: WorkspaceFileMediaTypeV1,
  derivedText?: string,
  units?: readonly WorkspaceFileUnitV1[],
): WorkspaceFileContentV1 {
  if (units !== undefined) assertUnits(units);
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_FILE_BYTES)
    throw new WorkspaceFileIntegrityError(
      "Workspace file byte size is invalid.",
    );
  if (
    derivedText !== undefined &&
    derivedText.length > MAX_DERIVED_TEXT_CHARACTERS
  )
    throw new WorkspaceFileIntegrityError(
      "Workspace file derived text exceeds the limit.",
    );
  return {
    bytesBase64: Buffer.from(bytes).toString("base64"),
    ...(derivedText === undefined ? {} : { derivedText }),
    mediaType,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.byteLength,
    ...(units === undefined ? {} : { units }),
  };
}

function assertUnits(units: readonly WorkspaceFileUnitV1[]): void {
  let characters = 0;
  if (units.length > MAX_UNITS)
    throw new WorkspaceFileIntegrityError("Workspace file has too many parts.");
  for (const unit of units) {
    if (
      !["page", "section", "sheet", "slide", "text"].includes(unit.kind) ||
      !Number.isSafeInteger(unit.index) ||
      unit.index < 1 ||
      typeof unit.label !== "string" ||
      unit.label.length < 1 ||
      unit.label.length > MAX_UNIT_LABEL ||
      typeof unit.text !== "string"
    )
      throw new WorkspaceFileIntegrityError(
        "Workspace file part is malformed.",
      );
    characters += unit.text.length;
  }
  if (characters > MAX_DERIVED_TEXT_CHARACTERS)
    throw new WorkspaceFileIntegrityError(
      "Workspace file derived text exceeds the limit.",
    );
}

function embeddingResource(
  fileId: string,
  revision: number,
  model: string,
): string {
  return `${fileId}.r${revision}.${createHash("sha256")
    .update(model, "utf8")
    .digest("hex")
    .slice(0, 16)}`;
}

function validateBundle(bundle: WorkspaceFileBundleV1): WorkspaceFileBundleV1 {
  assertWorkspaceFileV1(bundle.file);
  const bytes = Buffer.from(bundle.content.bytesBase64, "base64");
  if (
    bytes.byteLength !== bundle.content.sizeBytes ||
    bytes.byteLength < 1 ||
    bytes.byteLength > MAX_FILE_BYTES ||
    bundle.content.mediaType !== bundle.file.mediaType ||
    bundle.content.sizeBytes !== bundle.file.sizeBytes ||
    !sameHash(bundle.content.sha256, bundle.file.sha256)
  )
    throw new WorkspaceFileIntegrityError(
      "Workspace file content binding is invalid.",
    );
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (!sameHash(actual, bundle.content.sha256))
    throw new WorkspaceFileIntegrityError(
      "Workspace file content hash is invalid.",
    );
  if (
    bundle.content.derivedText !== undefined &&
    bundle.content.derivedText.length > MAX_DERIVED_TEXT_CHARACTERS
  )
    throw new WorkspaceFileIntegrityError(
      "Workspace file derived text exceeds the limit.",
    );
  if (bundle.content.units !== undefined) assertUnits(bundle.content.units);
  if (
    bundle.file.extractionStatus === "extracted" &&
    bundle.content.derivedText === undefined
  )
    throw new WorkspaceFileIntegrityError(
      "Extracted workspace files require derived text.",
    );
  if (
    bundle.file.extractionStatus !== "extracted" &&
    bundle.content.derivedText !== undefined
  )
    throw new WorkspaceFileIntegrityError(
      "Unextracted workspace files cannot contain derived text.",
    );
  return bundle;
}

function sameHash(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "hex");
  const rightBytes = Buffer.from(right, "hex");
  return (
    leftBytes.byteLength === 32 &&
    rightBytes.byteLength === 32 &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}

export { WORKSPACE_FILE_V1_CONTRACT_VERSION };
