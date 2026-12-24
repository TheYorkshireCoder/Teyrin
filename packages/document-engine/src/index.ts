import { createHash, timingSafeEqual } from "node:crypto";

import {
  assertArtifactRecordV1,
  assertArtifactSourceManifestV1,
  assertArtifactVerificationReportV1,
  assertArtifactVersionV1,
  assertDocumentJobRequestV1,
  assertDocumentJobResultV1,
  assertTemplateDefinitionV1,
  assertGeneratedArtifactBundleV2,
  assertGeneratedDocumentJobRequestV2,
  assertGeneratedDocumentJobResultV2,
  assertOfficeRenderJobRequestV3,
  assertOfficeRenderJobResultV3,
  type ArtifactRecordV1,
  type ArtifactSourceManifestV1,
  type ArtifactVerificationReportV1,
  type ArtifactVersionV1,
  type CanonicalScopeV2,
  type DocumentJobOutputV1,
  type DocumentJobRequestV1,
  type DocumentJobResultV1,
  type TemplateDefinitionV1,
  type GeneratedArtifactBundleV2,
  type GeneratedArtifactFormatV2,
  type GeneratedDocumentJobOutputV2,
  type GeneratedDocumentJobRequestV2,
  type GeneratedDocumentJobResultV2,
  type OfficeRenderJobRequestV3,
  type OfficeRenderJobResultV3,
} from "@teyrin/contracts";
import { stableJson, type LocalStateStore } from "@teyrin/local-state";

export {
  DEFAULT_DOCUMENT_JOB_MAX_CONCURRENCY,
  DEFAULT_DOCUMENT_JOB_MAX_QUEUED,
  DocumentJobQueue,
  DocumentJobQueueError,
  type DocumentJobQueueErrorCode,
  type DocumentJobQueueOptionsV1,
  type DocumentJobQueueStatsV1,
} from "./job-queue.js";

const ARTIFACT_INDEX_TABLE = "artifact_index_v1";
const ARTIFACT_RECORD_TABLE = "artifact_record_v1";
const ARTIFACT_VERSION_TABLE = "artifact_version_v1";
const ARTIFACT_BYTES_TABLE = "artifact_bytes_v1";
const ARTIFACT_MANIFEST_TABLE = "artifact_manifest_v1";
const ARTIFACT_VERIFICATION_TABLE = "artifact_verification_v1";
const TEMPLATE_DEFINITION_TABLE = "template_definition_v1";
const TEMPLATE_BYTES_TABLE = "template_bytes_v1";
const ARTIFACT_INDEX_RESOURCE = "artifacts";
const MAX_TEMPLATE_BYTES = 8_388_608;
const MAX_ARTIFACT_BYTES = 33_554_432;
const GENERATED_ARTIFACT_BUNDLE_TABLE = "generated_artifact_bundle_v2";
const GENERATED_ARTIFACT_INDEX_TABLE = "generated_artifact_index_v2";
const GENERATED_ARTIFACT_INDEX_RESOURCE = "generated_artifacts";

export interface EncryptedBinaryPayloadV1 {
  readonly bytesBase64: string;
  readonly mediaType: DocumentJobOutputV1["mediaType"];
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface ArtifactBundleV1 {
  readonly artifact: ArtifactRecordV1;
  readonly bytes: EncryptedBinaryPayloadV1;
  readonly manifest: ArtifactSourceManifestV1;
  readonly previews: readonly EncryptedBinaryPayloadV1[];
  readonly verification: ArtifactVerificationReportV1;
  readonly version: ArtifactVersionV1;
}

export interface ApprovedTemplateBundleV1 {
  readonly bytes: EncryptedBinaryPayloadV1;
  readonly definition: TemplateDefinitionV1;
}

interface ArtifactIndexEntryV1 {
  readonly artifactId: string;
  readonly status: ArtifactRecordV1["status"];
  readonly title: string;
  readonly updatedAt: string;
}

interface ArtifactIndexSnapshotV1 {
  readonly entries: readonly ArtifactIndexEntryV1[];
}

type LocalStateTransaction = Parameters<
  LocalStateStore["transaction"]
>[0] extends (transaction: infer T) => unknown
  ? T
  : never;

export class DocumentEngineIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentEngineIntegrityError";
  }
}

/**
 * Canonical founder-alpha document repository. Artifact bytes remain encrypted
 * under LocalStateStore's existing profile key and exact canonical scope AAD.
 */
export class DocumentEngineRepository {
  constructor(private readonly localState: LocalStateStore) {}

  approveTemplate(
    bundle: ApprovedTemplateBundleV1,
    idempotencyKey: string,
  ): ApprovedTemplateBundleV1 {
    assertTemplateDefinitionV1(bundle.definition);
    assertBinaryPayload(bundle.bytes, MAX_TEMPLATE_BYTES);
    if (!sameHash(bundle.definition.sourceSha256, bundle.bytes.sha256)) {
      throw new DocumentEngineIntegrityError(
        "Template definition does not match its bytes.",
      );
    }
    return this.localState.transaction((transaction) => {
      const existing = transaction.byIdempotency<TemplateDefinitionV1>(
        TEMPLATE_DEFINITION_TABLE,
        bundle.definition.scope,
        bundle.definition.templateId,
        idempotencyKey,
      );
      if (existing) {
        if (stableJson(existing.payload) !== stableJson(bundle.definition))
          throw new DocumentEngineIntegrityError(
            "Template idempotency key cannot be reused with modified input.",
          );
        return this.loadTemplateWithTransaction(
          transaction,
          bundle.definition.scope,
          bundle.definition.templateId,
        );
      }
      transaction.write({
        idempotencyKey,
        payload: bundle.definition,
        resourceId: bundle.definition.templateId,
        scope: bundle.definition.scope,
        sequence: 1,
        table: TEMPLATE_DEFINITION_TABLE,
      });
      transaction.write({
        idempotencyKey,
        payload: bundle.bytes,
        resourceId: bundle.definition.templateId,
        scope: bundle.definition.scope,
        sequence: 1,
        table: TEMPLATE_BYTES_TABLE,
      });
      return bundle;
    });
  }

  loadTemplate(
    scope: CanonicalScopeV2,
    templateId: string,
  ): ApprovedTemplateBundleV1 | undefined {
    const definitions = this.localState.list<TemplateDefinitionV1>(
      TEMPLATE_DEFINITION_TABLE,
      scope,
      templateId,
    );
    if (definitions.length === 0) return undefined;
    const bytes = this.localState.read<EncryptedBinaryPayloadV1>(
      TEMPLATE_BYTES_TABLE,
      scope,
      templateId,
      1,
    );
    if (!bytes)
      throw new DocumentEngineIntegrityError(
        "Approved template bytes are missing.",
      );
    return validateTemplateBundle({
      bytes: bytes.payload,
      definition: definitions.at(-1)!.payload,
    });
  }

  createPendingArtifact(
    artifact: ArtifactRecordV1,
    idempotencyKey: string,
  ): ArtifactRecordV1 {
    assertArtifactRecordV1(artifact);
    if (
      artifact.status !== "pending" ||
      artifact.currentVersionId !== undefined
    )
      throw new DocumentEngineIntegrityError(
        "A new artifact must start pending without a current version.",
      );
    return this.localState.transaction((transaction) => {
      const replay = transaction.byIdempotency<ArtifactRecordV1>(
        ARTIFACT_RECORD_TABLE,
        artifact.scope,
        artifact.artifactId,
        idempotencyKey,
      );
      if (replay) {
        if (stableJson(replay.payload) !== stableJson(artifact))
          throw new DocumentEngineIntegrityError(
            "Artifact idempotency key cannot be reused with modified input.",
          );
        return replay.payload;
      }
      transaction.write({
        idempotencyKey,
        payload: artifact,
        resourceId: artifact.artifactId,
        scope: artifact.scope,
        sequence: 1,
        table: ARTIFACT_RECORD_TABLE,
      });
      this.writeArtifactIndex(transaction, artifact.scope, {
        artifactId: artifact.artifactId,
        status: artifact.status,
        title: artifact.title,
        updatedAt: artifact.createdAt,
      });
      return artifact;
    });
  }

  completeArtifact(
    bundle: ArtifactBundleV1,
    idempotencyKey: string,
  ): ArtifactBundleV1 {
    validateArtifactBundle(bundle);
    return this.localState.transaction((transaction) =>
      this.completeArtifactWithTransaction(transaction, bundle, idempotencyKey),
    );
  }

  /** Creates all outputs for one canonical task atomically. */
  completeArtifactBatch(
    bundles: readonly ArtifactBundleV1[],
    idempotencyKey: string,
  ): readonly ArtifactBundleV1[] {
    if (bundles.length < 1 || bundles.length > 8)
      throw new DocumentEngineIntegrityError(
        "Artifact batch must contain between one and eight outputs.",
      );
    for (const bundle of bundles) validateArtifactBundle(bundle);
    const first = bundles[0]!;
    if (
      bundles.some(
        (bundle) =>
          stableJson(bundle.artifact.scope) !==
            stableJson(first.artifact.scope) ||
          bundle.artifact.taskId !== first.artifact.taskId,
      )
    )
      throw new DocumentEngineIntegrityError(
        "Artifact batch must have one canonical scope and task.",
      );
    if (
      new Set(bundles.map((bundle) => bundle.artifact.artifactId)).size !==
        bundles.length ||
      new Set(bundles.map((bundle) => bundle.version.versionId)).size !==
        bundles.length
    )
      throw new DocumentEngineIntegrityError(
        "Artifact batch identifiers must be unique.",
      );
    return this.localState.transaction((transaction) => {
      const states = bundles.map((bundle) =>
        lastPayload(
          transaction.list<ArtifactRecordV1>(
            ARTIFACT_RECORD_TABLE,
            bundle.artifact.scope,
            bundle.artifact.artifactId,
          ),
        ),
      );
      if (states.every((state) => state?.status === "ready")) {
        return bundles.map((bundle, index) =>
          this.completeArtifactWithTransaction(
            transaction,
            bundle,
            `${idempotencyKey}.complete.${index + 1}`,
          ),
        );
      }
      if (states.some((state) => state !== undefined))
        throw new DocumentEngineIntegrityError(
          "Artifact batch cannot partially replace existing state.",
        );
      for (const [index, bundle] of bundles.entries()) {
        const pending: ArtifactRecordV1 = {
          artifactId: bundle.artifact.artifactId,
          contractVersion: bundle.artifact.contractVersion,
          createdAt: bundle.artifact.createdAt,
          scope: bundle.artifact.scope,
          status: "pending",
          taskId: bundle.artifact.taskId,
          title: bundle.artifact.title,
        };
        transaction.write({
          idempotencyKey: `${idempotencyKey}.pending.${index + 1}`,
          payload: pending,
          resourceId: pending.artifactId,
          scope: pending.scope,
          sequence: 1,
          table: ARTIFACT_RECORD_TABLE,
        });
        this.writeArtifactIndex(transaction, pending.scope, {
          artifactId: pending.artifactId,
          status: pending.status,
          title: pending.title,
          updatedAt: pending.createdAt,
        });
      }
      return bundles.map((bundle, index) =>
        this.completeArtifactWithTransaction(
          transaction,
          bundle,
          `${idempotencyKey}.complete.${index + 1}`,
        ),
      );
    });
  }

  private completeArtifactWithTransaction(
    transaction: LocalStateTransaction,
    bundle: ArtifactBundleV1,
    idempotencyKey: string,
  ): ArtifactBundleV1 {
    const current = lastPayload(
      transaction.list<ArtifactRecordV1>(
        ARTIFACT_RECORD_TABLE,
        bundle.artifact.scope,
        bundle.artifact.artifactId,
      ),
    );
    if (!current)
      throw new DocumentEngineIntegrityError(
        "Pending artifact does not exist.",
      );
    if (current.status === "ready") {
      const replay = transaction.byIdempotency<ArtifactVersionV1>(
        ARTIFACT_VERSION_TABLE,
        bundle.version.scope,
        bundle.version.versionId,
        idempotencyKey,
      );
      if (!replay || stableJson(replay.payload) !== stableJson(bundle.version))
        throw new DocumentEngineIntegrityError(
          "Ready artifact cannot be replaced or replayed with modified content.",
        );
      const restored = this.loadArtifactWithTransaction(
        transaction,
        bundle.artifact.scope,
        bundle.artifact.artifactId,
      );
      if (stableJson(restored) !== stableJson(bundle))
        throw new DocumentEngineIntegrityError(
          "Ready artifact cannot be replaced or replayed with modified content.",
        );
      return restored;
    }
    if (
      current.status !== "pending" ||
      current.taskId !== bundle.artifact.taskId
    )
      throw new DocumentEngineIntegrityError(
        "Artifact lifecycle or task binding is invalid.",
      );
    const recordSequence =
      (transaction.latestHistory<ArtifactRecordV1>(
        ARTIFACT_RECORD_TABLE,
        bundle.artifact.scope,
        bundle.artifact.artifactId,
      )?.sequence ?? 0) + 1;
    transaction.write({
      idempotencyKey,
      payload: bundle.version,
      resourceId: bundle.version.versionId,
      scope: bundle.version.scope,
      sequence: 1,
      table: ARTIFACT_VERSION_TABLE,
    });
    transaction.write({
      idempotencyKey,
      payload: bundle.bytes,
      resourceId: bundle.version.versionId,
      scope: bundle.version.scope,
      sequence: 1,
      table: ARTIFACT_BYTES_TABLE,
    });
    transaction.write({
      idempotencyKey,
      payload: bundle.manifest,
      resourceId: bundle.manifest.manifestId,
      scope: bundle.manifest.scope,
      sequence: 1,
      table: ARTIFACT_MANIFEST_TABLE,
    });
    transaction.write({
      idempotencyKey,
      payload: bundle.verification,
      resourceId: bundle.verification.reportId,
      scope: bundle.verification.scope,
      sequence: 1,
      table: ARTIFACT_VERIFICATION_TABLE,
    });
    for (const [index, preview] of bundle.previews.entries())
      transaction.write({
        idempotencyKey: `${idempotencyKey}.preview.${index + 1}`,
        payload: preview,
        resourceId: `${bundle.version.versionId}.preview`,
        scope: bundle.version.scope,
        sequence: index + 1,
        table: ARTIFACT_BYTES_TABLE,
      });
    transaction.write({
      idempotencyKey,
      payload: bundle.artifact,
      resourceId: bundle.artifact.artifactId,
      scope: bundle.artifact.scope,
      sequence: recordSequence,
      table: ARTIFACT_RECORD_TABLE,
    });
    this.writeArtifactIndex(transaction, bundle.artifact.scope, {
      artifactId: bundle.artifact.artifactId,
      status: bundle.artifact.status,
      title: bundle.artifact.title,
      updatedAt: bundle.version.createdAt,
    });
    return bundle;
  }

  loadArtifact(
    scope: CanonicalScopeV2,
    artifactId: string,
  ): ArtifactBundleV1 | undefined {
    const current = this.localState.latestHistory<ArtifactRecordV1>(
      ARTIFACT_RECORD_TABLE,
      scope,
      artifactId,
    )?.payload;
    if (current === undefined) return undefined;
    if (current.status !== "ready") return undefined;
    return this.localState.transaction((transaction) =>
      this.loadArtifactWithTransaction(transaction, scope, artifactId),
    );
  }

  listArtifacts(scope: CanonicalScopeV2): readonly ArtifactIndexEntryV1[] {
    const snapshots = this.localState.latestHistory<ArtifactIndexSnapshotV1>(
      ARTIFACT_INDEX_TABLE,
      scope,
      ARTIFACT_INDEX_RESOURCE,
    );
    return snapshots?.payload.entries ?? [];
  }

  private loadTemplateWithTransaction(
    transaction: LocalStateTransaction,
    scope: CanonicalScopeV2,
    templateId: string,
  ): ApprovedTemplateBundleV1 {
    const definition = lastPayload(
      transaction.list<TemplateDefinitionV1>(
        TEMPLATE_DEFINITION_TABLE,
        scope,
        templateId,
      ),
    );
    const bytes = transaction.read<EncryptedBinaryPayloadV1>(
      TEMPLATE_BYTES_TABLE,
      scope,
      templateId,
      1,
    )?.payload;
    if (!definition || !bytes)
      throw new DocumentEngineIntegrityError(
        "Approved template is incomplete.",
      );
    return validateTemplateBundle({ bytes, definition });
  }

  private loadArtifactWithTransaction(
    transaction: LocalStateTransaction,
    scope: CanonicalScopeV2,
    artifactId: string,
  ): ArtifactBundleV1 {
    const artifact = lastPayload(
      transaction.list<ArtifactRecordV1>(
        ARTIFACT_RECORD_TABLE,
        scope,
        artifactId,
      ),
    );
    if (!artifact?.currentVersionId)
      throw new DocumentEngineIntegrityError(
        "Ready artifact record is incomplete.",
      );
    const version = transaction.read<ArtifactVersionV1>(
      ARTIFACT_VERSION_TABLE,
      scope,
      artifact.currentVersionId,
      1,
    )?.payload;
    if (!version?.verificationReportId)
      throw new DocumentEngineIntegrityError(
        "Ready artifact version is incomplete.",
      );
    const bytes = transaction.read<EncryptedBinaryPayloadV1>(
      ARTIFACT_BYTES_TABLE,
      scope,
      version.versionId,
      1,
    )?.payload;
    const manifest = transaction.read<ArtifactSourceManifestV1>(
      ARTIFACT_MANIFEST_TABLE,
      scope,
      version.sourceManifestId,
      1,
    )?.payload;
    const verification = transaction.read<ArtifactVerificationReportV1>(
      ARTIFACT_VERIFICATION_TABLE,
      scope,
      version.verificationReportId,
      1,
    )?.payload;
    const previews = transaction
      .list<EncryptedBinaryPayloadV1>(
        ARTIFACT_BYTES_TABLE,
        scope,
        `${version.versionId}.preview`,
      )
      .map((entry) => entry.payload);
    if (!bytes || !manifest || !verification)
      throw new DocumentEngineIntegrityError(
        "Ready artifact bundle is incomplete.",
      );
    return validateArtifactBundle({
      artifact,
      bytes,
      manifest,
      previews,
      verification,
      version,
    });
  }

  private writeArtifactIndex(
    transaction: LocalStateTransaction,
    scope: CanonicalScopeV2,
    entry: ArtifactIndexEntryV1,
  ): void {
    const latestSnapshot = transaction.latestHistory<ArtifactIndexSnapshotV1>(
      ARTIFACT_INDEX_TABLE,
      scope,
      ARTIFACT_INDEX_RESOURCE,
    );
    const entries = [...(latestSnapshot?.payload.entries ?? [])].filter(
      (candidate) => candidate.artifactId !== entry.artifactId,
    );
    entries.unshift(entry);
    transaction.write({
      payload: { entries: entries.slice(0, 500) },
      resourceId: ARTIFACT_INDEX_RESOURCE,
      scope,
      sequence: (latestSnapshot?.sequence ?? 0) + 1,
      table: ARTIFACT_INDEX_TABLE,
    });
  }
}

export interface GeneratedArtifactIndexEntryV2 {
  readonly artifactId: string;
  readonly createdAt: string;
  readonly format: GeneratedArtifactFormatV2;
  readonly sizeBytes: number;
  readonly title: string;
  readonly versionId: string;
}

interface GeneratedArtifactIndexSnapshotV2 {
  readonly entries: readonly GeneratedArtifactIndexEntryV2[];
}

/** Encrypted canonical store for structurally and visually verified XLSX/PPTX outputs. */
export class GeneratedArtifactRepositoryV2 {
  constructor(private readonly localState: LocalStateStore) {}

  completeArtifact(
    bundle: GeneratedArtifactBundleV2,
    idempotencyKey: string,
  ): GeneratedArtifactBundleV2 {
    validateGeneratedBundle(bundle);
    return this.localState.transaction((transaction) => {
      const replay = transaction.byIdempotency<GeneratedArtifactBundleV2>(
        GENERATED_ARTIFACT_BUNDLE_TABLE,
        bundle.artifact.scope,
        bundle.artifact.artifactId,
        idempotencyKey,
      );
      if (replay) {
        if (stableJson(replay.payload) !== stableJson(bundle))
          throw new DocumentEngineIntegrityError(
            "Generated artifact idempotency key was reused with modified content.",
          );
        return replay.payload;
      }
      if (
        transaction.list<GeneratedArtifactBundleV2>(
          GENERATED_ARTIFACT_BUNDLE_TABLE,
          bundle.artifact.scope,
          bundle.artifact.artifactId,
        ).length > 0
      )
        throw new DocumentEngineIntegrityError(
          "Generated artifact identifier already exists.",
        );
      transaction.write({
        idempotencyKey,
        payload: bundle,
        resourceId: bundle.artifact.artifactId,
        scope: bundle.artifact.scope,
        sequence: 1,
        table: GENERATED_ARTIFACT_BUNDLE_TABLE,
      });
      const snapshots =
        transaction.latestHistory<GeneratedArtifactIndexSnapshotV2>(
          GENERATED_ARTIFACT_INDEX_TABLE,
          bundle.artifact.scope,
          GENERATED_ARTIFACT_INDEX_RESOURCE,
        );
      const entries = (snapshots?.payload.entries ?? []).filter(
        (entry) => entry.artifactId !== bundle.artifact.artifactId,
      );
      entries.unshift(generatedIndexEntry(bundle));
      transaction.write({
        payload: { entries: entries.slice(0, 500) },
        resourceId: GENERATED_ARTIFACT_INDEX_RESOURCE,
        scope: bundle.artifact.scope,
        sequence: (snapshots?.sequence ?? 0) + 1,
        table: GENERATED_ARTIFACT_INDEX_TABLE,
      });
      return bundle;
    });
  }

  loadArtifact(
    scope: CanonicalScopeV2,
    artifactId: string,
  ): GeneratedArtifactBundleV2 | undefined {
    const bundle = this.localState.latestHistory<GeneratedArtifactBundleV2>(
      GENERATED_ARTIFACT_BUNDLE_TABLE,
      scope,
      artifactId,
    )?.payload;
    return bundle ? validateGeneratedBundle(bundle) : undefined;
  }

  listArtifacts(
    scope: CanonicalScopeV2,
  ): readonly GeneratedArtifactIndexEntryV2[] {
    return (
      this.localState.latestHistory<GeneratedArtifactIndexSnapshotV2>(
        GENERATED_ARTIFACT_INDEX_TABLE,
        scope,
        GENERATED_ARTIFACT_INDEX_RESOURCE,
      )?.payload.entries ?? []
    );
  }
}

export function verifyGeneratedDocumentJobResultV2(
  request: GeneratedDocumentJobRequestV2,
  result: GeneratedDocumentJobResultV2,
): GeneratedDocumentJobResultV2 {
  assertGeneratedDocumentJobRequestV2(request);
  assertGeneratedDocumentJobResultV2(result);
  if (
    request.artifactId !== result.artifactId ||
    request.versionId !== result.versionId ||
    request.recipe !== result.recipe
  )
    throw new DocumentEngineIntegrityError(
      "Generated document result binding is invalid.",
    );
  let totalBytes = 0;
  for (const output of result.outputs) {
    verifyGeneratedOutputBytes(output);
    totalBytes += output.sizeBytes;
  }
  if (totalBytes > request.limits.maximumOutputBytes)
    throw new DocumentEngineIntegrityError(
      "Generated document outputs exceed policy.",
    );
  if (
    result.outputs.filter((output) => output.role === "preview").length >
    request.limits.maximumPages
  )
    throw new DocumentEngineIntegrityError(
      "Generated document returned too many previews.",
    );
  const document = result.outputs.find((output) => output.role === "document")!;
  const expectedMedia =
    request.recipe === "xlsx.create-render-v2"
      ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      : "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  if (document.mediaType !== expectedMedia)
    throw new DocumentEngineIntegrityError(
      "Generated document media type does not match its recipe.",
    );
  return result;
}

/** Checks a render of bytes main supplied: bound to them, hashes recomputed. */
export function verifyOfficeRenderJobResultV3(
  request: OfficeRenderJobRequestV3,
  result: OfficeRenderJobResultV3,
): OfficeRenderJobResultV3 {
  assertOfficeRenderJobRequestV3(request);
  assertOfficeRenderJobResultV3(result);
  const input = Buffer.from(request.inputBytesBase64, "base64");
  if (
    request.artifactId !== result.artifactId ||
    request.versionId !== result.versionId ||
    !sameHash(
      createHash("sha256").update(input).digest("hex"),
      result.inputSha256,
    )
  )
    throw new DocumentEngineIntegrityError(
      "Office render result is not bound to the file that was sent.",
    );
  let totalBytes = 0;
  for (const output of result.outputs) {
    verifyGeneratedOutputBytes(output);
    totalBytes += output.sizeBytes;
  }
  if (totalBytes > request.limits.maximumOutputBytes)
    throw new DocumentEngineIntegrityError(
      "Office render outputs exceed policy.",
    );
  if (
    result.outputs.filter((output) => output.role === "preview").length >
    request.limits.maximumPages
  )
    throw new DocumentEngineIntegrityError(
      "Office render returned too many previews.",
    );
  return result;
}

function validateGeneratedBundle(
  bundle: GeneratedArtifactBundleV2,
): GeneratedArtifactBundleV2 {
  assertGeneratedArtifactBundleV2(bundle);
  verifyGeneratedOutputBytes(bundle.bytes);
  for (const preview of bundle.previews) verifyGeneratedOutputBytes(preview);
  const expected =
    bundle.format === "xlsx"
      ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      : bundle.format === "docx"
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  if (bundle.bytes.mediaType !== expected)
    throw new DocumentEngineIntegrityError(
      "Generated artifact format and media type do not match.",
    );
  return bundle;
}

function verifyGeneratedOutputBytes(
  output: GeneratedDocumentJobOutputV2,
): void {
  const bytes = Buffer.from(output.bytesBase64, "base64");
  if (
    bytes.byteLength !== output.sizeBytes ||
    bytes.byteLength < 1 ||
    bytes.byteLength > MAX_ARTIFACT_BYTES ||
    !sameHash(createHash("sha256").update(bytes).digest("hex"), output.sha256)
  )
    throw new DocumentEngineIntegrityError(
      "Generated artifact output bytes failed verification.",
    );
}

function generatedIndexEntry(
  bundle: GeneratedArtifactBundleV2,
): GeneratedArtifactIndexEntryV2 {
  return {
    artifactId: bundle.artifact.artifactId,
    createdAt: bundle.artifact.createdAt,
    format: bundle.format,
    sizeBytes: bundle.bytes.sizeBytes,
    title: bundle.artifact.title,
    versionId: bundle.versionId,
  };
}

/** Strictly validates untrusted worker output before any canonical write. */
export function verifyDocumentJobResult(
  request: DocumentJobRequestV1,
  result: DocumentJobResultV1,
): DocumentJobResultV1 {
  assertDocumentJobRequestV1(request);
  assertDocumentJobResultV1(result);
  if (
    request.artifactId !== result.artifactId ||
    request.versionId !== result.versionId ||
    request.recipe !== result.recipe
  )
    throw new DocumentEngineIntegrityError(
      "Document worker result binding is invalid.",
    );
  let outputBytes = 0;
  for (const output of result.outputs) {
    verifyOutputBytes(output);
    outputBytes += output.sizeBytes;
  }
  if (outputBytes > request.limits.maximumOutputBytes)
    throw new DocumentEngineIntegrityError(
      "Document worker outputs exceed the request limit.",
    );
  const previewCount = result.outputs.filter(
    (output) => output.role === "preview",
  ).length;
  if (previewCount > request.limits.maximumPages)
    throw new DocumentEngineIntegrityError(
      "Document worker returned too many preview pages.",
    );
  if (request.recipe === "docx.map-render-v1") {
    requireOutputRole(result.outputs, "document");
    requireOutputRole(result.outputs, "pdf");
    requireOutputRole(result.outputs, "preview");
  } else if (request.recipe === "pdf.extract-v1")
    requireOutputRole(result.outputs, "extracted-text");
  return result;
}

export function binaryPayload(
  bytes: Uint8Array,
  mediaType: DocumentJobOutputV1["mediaType"],
): EncryptedBinaryPayloadV1 {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_ARTIFACT_BYTES)
    throw new DocumentEngineIntegrityError("Binary artifact size is invalid.");
  return {
    bytesBase64: Buffer.from(bytes).toString("base64"),
    mediaType,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.byteLength,
  };
}

function validateTemplateBundle(
  bundle: ApprovedTemplateBundleV1,
): ApprovedTemplateBundleV1 {
  assertTemplateDefinitionV1(bundle.definition);
  assertBinaryPayload(bundle.bytes, MAX_TEMPLATE_BYTES);
  if (!sameHash(bundle.definition.sourceSha256, bundle.bytes.sha256))
    throw new DocumentEngineIntegrityError(
      "Template bytes do not match the approved definition.",
    );
  return bundle;
}

function validateArtifactBundle(bundle: ArtifactBundleV1): ArtifactBundleV1 {
  assertArtifactRecordV1(bundle.artifact);
  assertArtifactVersionV1(bundle.version);
  assertArtifactSourceManifestV1(bundle.manifest);
  assertArtifactVerificationReportV1(bundle.verification);
  assertBinaryPayload(bundle.bytes, MAX_ARTIFACT_BYTES);
  for (const preview of bundle.previews)
    assertBinaryPayload(preview, 4_194_304);
  const ids = [
    bundle.version.artifactId,
    bundle.manifest.artifactId,
    bundle.verification.artifactId,
  ];
  if (
    ids.some((id) => id !== bundle.artifact.artifactId) ||
    bundle.artifact.currentVersionId !== bundle.version.versionId ||
    bundle.version.sourceManifestId !== bundle.manifest.manifestId ||
    bundle.version.verificationReportId !== bundle.verification.reportId ||
    bundle.manifest.versionId !== bundle.version.versionId ||
    bundle.verification.versionId !== bundle.version.versionId ||
    bundle.artifact.taskId !== bundle.version.taskId ||
    bundle.artifact.taskId !== bundle.manifest.taskId
  )
    throw new DocumentEngineIntegrityError(
      "Artifact bundle identifiers are inconsistent.",
    );
  for (const scoped of [
    bundle.version.scope,
    bundle.manifest.scope,
    bundle.verification.scope,
  ])
    if (!sameScope(bundle.artifact.scope, scoped))
      throw new DocumentEngineIntegrityError(
        "Artifact bundle scope is inconsistent.",
      );
  if (
    bundle.artifact.status !== "ready" ||
    bundle.version.status !== "ready" ||
    bundle.verification.status !== "passed"
  )
    throw new DocumentEngineIntegrityError(
      "Only a passed ready artifact bundle can complete.",
    );
  if (
    !sameHash(bundle.bytes.sha256, bundle.version.sha256) ||
    bundle.bytes.sizeBytes !== bundle.version.sizeBytes ||
    bundle.bytes.mediaType !== bundle.version.mediaType
  )
    throw new DocumentEngineIntegrityError(
      "Artifact bytes do not match the canonical version.",
    );
  if (bundle.previews.length !== bundle.verification.pageRenders.length)
    throw new DocumentEngineIntegrityError(
      "Artifact preview count does not match verification.",
    );
  bundle.previews.forEach((preview, index) => {
    const page = bundle.verification.pageRenders[index];
    if (
      !page ||
      !sameHash(preview.sha256, page.sha256) ||
      preview.sizeBytes !== page.sizeBytes ||
      preview.mediaType !== "image/png"
    )
      throw new DocumentEngineIntegrityError(
        "Artifact preview does not match verification.",
      );
  });
  return bundle;
}

function assertBinaryPayload(
  payload: EncryptedBinaryPayloadV1,
  maximumBytes: number,
): void {
  if (
    !payload ||
    typeof payload.bytesBase64 !== "string" ||
    typeof payload.mediaType !== "string" ||
    !Number.isSafeInteger(payload.sizeBytes) ||
    payload.sizeBytes < 1 ||
    payload.sizeBytes > maximumBytes ||
    !/^[a-f0-9]{64}$/.test(payload.sha256)
  )
    throw new DocumentEngineIntegrityError(
      "Encrypted binary payload is invalid.",
    );
  verifyOutputBytes(payload);
}

function verifyOutputBytes(
  output: Pick<DocumentJobOutputV1, "bytesBase64" | "sha256" | "sizeBytes">,
): void {
  const bytes = Buffer.from(output.bytesBase64, "base64");
  if (bytes.byteLength !== output.sizeBytes)
    throw new DocumentEngineIntegrityError(
      "Document output byte count is invalid.",
    );
  const actual = createHash("sha256").update(bytes).digest();
  const expected = Buffer.from(output.sha256, "hex");
  if (
    expected.byteLength !== actual.byteLength ||
    !timingSafeEqual(expected, actual)
  )
    throw new DocumentEngineIntegrityError("Document output hash is invalid.");
}

function requireOutputRole(
  outputs: readonly DocumentJobOutputV1[],
  role: DocumentJobOutputV1["role"],
): void {
  if (!outputs.some((output) => output.role === role))
    throw new DocumentEngineIntegrityError(
      `Document worker result is missing ${role}.`,
    );
}

function lastPayload<T>(
  values: readonly { readonly payload: T }[],
): T | undefined {
  return values.at(-1)?.payload;
}

function sameScope(left: CanonicalScopeV2, right: CanonicalScopeV2): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.userId === right.userId &&
    left.workspaceId === right.workspaceId
  );
}

function sameHash(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "hex");
  const rightBytes = Buffer.from(right, "hex");
  return (
    leftBytes.byteLength === rightBytes.byteLength &&
    leftBytes.byteLength === 32 &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}
