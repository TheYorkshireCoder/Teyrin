import type { DataClassification } from "./memory.js";
import {
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertPositiveInteger,
  assertSha256,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

export const DOCUMENT_ENGINE_V1_CONTRACT_VERSION = "2026-08-13" as const;

export type ArtifactFormatV1 = "docx" | "pdf";
export type ArtifactStatusV1 = "failed" | "pending" | "ready";
export type TemplateFieldKindV1 = "list" | "multiline" | "table" | "text";
export type DocumentWorkerRecipeV1 =
  "docx.import-template-v1" | "docx.map-render-v1" | "pdf.extract-v1";

export interface TemplateFieldDefinitionV1 {
  readonly fieldId: string;
  readonly kind: TemplateFieldKindV1;
  readonly label: string;
  readonly maximumCharacters: number;
  readonly required: boolean;
}

export interface TemplateProtectedPartV1 {
  readonly partName: string;
  readonly sha256: string;
}

export interface TemplateDefinitionV1 {
  readonly approvedAt: string;
  readonly contractVersion: typeof DOCUMENT_ENGINE_V1_CONTRACT_VERSION;
  readonly fields: readonly TemplateFieldDefinitionV1[];
  readonly name: string;
  readonly protectedParts: readonly TemplateProtectedPartV1[];
  readonly scope: CanonicalScopeV2;
  readonly sourceSha256: string;
  readonly status: "approved";
  readonly templateId: string;
}

export interface ArtifactSourceReferenceV1 {
  readonly citationId?: string;
  readonly classification: DataClassification;
  readonly sha256: string;
  readonly sourceId: string;
  readonly versionId: string;
}

export interface ArtifactSourceManifestV1 {
  readonly artifactId: string;
  readonly contractVersion: typeof DOCUMENT_ENGINE_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly manifestId: string;
  readonly scope: CanonicalScopeV2;
  readonly sources: readonly ArtifactSourceReferenceV1[];
  readonly taskId: string;
  readonly versionId: string;
}

export interface ArtifactVerificationCheckV1 {
  readonly code: string;
  readonly detail?: string;
  readonly status: "failed" | "passed" | "warning";
}

export interface ArtifactRenderedPageV1 {
  readonly heightPixels: number;
  readonly pageNumber: number;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly widthPixels: number;
}

export interface ArtifactVerificationReportV1 {
  readonly artifactId: string;
  readonly checks: readonly ArtifactVerificationCheckV1[];
  readonly contractVersion: typeof DOCUMENT_ENGINE_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly pageRenders: readonly ArtifactRenderedPageV1[];
  readonly reportId: string;
  readonly scope: CanonicalScopeV2;
  readonly status: "failed" | "passed";
  readonly toolVersions: readonly DocumentToolVersionV1[];
  readonly versionId: string;
}

export interface ArtifactVersionV1 {
  readonly artifactId: string;
  readonly classification: DataClassification;
  readonly contractVersion: typeof DOCUMENT_ENGINE_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly format: ArtifactFormatV1;
  readonly mediaType:
    | "application/pdf"
    | "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  readonly scope: CanonicalScopeV2;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly sourceManifestId: string;
  readonly status: ArtifactStatusV1;
  readonly taskId: string;
  readonly templateId?: string;
  readonly verificationReportId?: string;
  readonly versionId: string;
}

export interface ArtifactRecordV1 {
  readonly artifactId: string;
  readonly contractVersion: typeof DOCUMENT_ENGINE_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly currentVersionId?: string;
  readonly scope: CanonicalScopeV2;
  readonly status: ArtifactStatusV1;
  readonly taskId: string;
  readonly title: string;
}

export interface DocumentJobLimitsV1 {
  readonly maximumExpandedBytes: number;
  readonly maximumInputBytes: number;
  readonly maximumOutputBytes: number;
  readonly maximumPages: number;
  readonly timeoutMs: number;
}

export interface DocumentFieldValueV1 {
  readonly fieldId: string;
  readonly value: string | readonly string[] | readonly (readonly string[])[];
}

export interface DocumentToolVersionV1 {
  readonly tool: string;
  readonly version: string;
}

export interface DocumentJobRequestV1 {
  readonly artifactId: string;
  readonly contractVersion: typeof DOCUMENT_ENGINE_V1_CONTRACT_VERSION;
  readonly fieldValues?: readonly DocumentFieldValueV1[];
  readonly idempotencyKey: string;
  readonly inputBytesBase64: string;
  readonly limits: DocumentJobLimitsV1;
  readonly recipe: DocumentWorkerRecipeV1;
  readonly scope: CanonicalScopeV2;
  readonly taskId: string;
  readonly templateDefinition?: TemplateDefinitionV1;
  readonly templateId?: string;
  readonly versionId: string;
}

export interface DocumentJobOutputV1 {
  readonly bytesBase64: string;
  readonly logicalName: string;
  readonly mediaType:
    | "application/pdf"
    | "image/png"
    | "text/plain"
    | "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  readonly role: "document" | "extracted-text" | "pdf" | "preview";
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface DocumentJobResultV1 {
  readonly artifactId: string;
  readonly contractVersion: typeof DOCUMENT_ENGINE_V1_CONTRACT_VERSION;
  readonly outputs: readonly DocumentJobOutputV1[];
  readonly recipe: DocumentWorkerRecipeV1;
  readonly status: "completed";
  readonly toolVersions: readonly DocumentToolVersionV1[];
  readonly versionId: string;
}

export function assertTemplateDefinitionV1(
  value: unknown,
): asserts value is TemplateDefinitionV1 {
  const record = requireContractRecord(value, "Template definition");
  assertExactKeys(
    record,
    [
      "approvedAt",
      "contractVersion",
      "fields",
      "name",
      "protectedParts",
      "scope",
      "sourceSha256",
      "status",
      "templateId",
    ],
    "Template definition",
  );
  assertTimestamp(record.approvedAt, "Template approvedAt");
  assertBoundedText(record.name, "Template name", 160);
  assertIdentifier(record.templateId, "Template id");
  assertCanonicalScopeV2(record.scope, "Template scope");
  assertSha256(record.sourceSha256, "Template source hash");
  if (record.status !== "approved")
    throw new TypeError("Template status must be approved.");
  assertBoundedArray(
    record.fields,
    "Template fields",
    1,
    128,
    assertTemplateField,
  );
  assertBoundedArray(
    record.protectedParts,
    "Template protected parts",
    1,
    512,
    assertProtectedPart,
  );
  assertUnique(
    record.fields.map((field) => field.fieldId),
    "Template field ids",
  );
  assertUnique(
    record.protectedParts.map((part) => part.partName),
    "Template protected parts",
  );
}

export function assertArtifactSourceManifestV1(
  value: unknown,
): asserts value is ArtifactSourceManifestV1 {
  const record = requireContractRecord(value, "Artifact source manifest");
  assertExactKeys(
    record,
    [
      "artifactId",
      "contractVersion",
      "createdAt",
      "manifestId",
      "scope",
      "sources",
      "taskId",
      "versionId",
    ],
    "Artifact source manifest",
  );
  for (const key of [
    "artifactId",
    "manifestId",
    "taskId",
    "versionId",
  ] as const)
    assertIdentifier(record[key], `Artifact source manifest ${key}`);
  assertTimestamp(record.createdAt, "Artifact source manifest createdAt");
  assertCanonicalScopeV2(record.scope, "Artifact source manifest scope");
  assertBoundedArray(
    record.sources,
    "Artifact source manifest sources",
    0,
    256,
    assertSourceReference,
  );
}

export function assertArtifactVerificationReportV1(
  value: unknown,
): asserts value is ArtifactVerificationReportV1 {
  const record = requireContractRecord(value, "Artifact verification report");
  assertExactKeys(
    record,
    [
      "artifactId",
      "checks",
      "contractVersion",
      "createdAt",
      "pageRenders",
      "reportId",
      "scope",
      "status",
      "toolVersions",
      "versionId",
    ],
    "Artifact verification report",
  );
  for (const key of ["artifactId", "reportId", "versionId"] as const)
    assertIdentifier(record[key], `Artifact verification ${key}`);
  assertTimestamp(record.createdAt, "Artifact verification createdAt");
  assertCanonicalScopeV2(record.scope, "Artifact verification scope");
  if (record.status !== "failed" && record.status !== "passed")
    throw new TypeError("Artifact verification status is invalid.");
  assertBoundedArray(
    record.checks,
    "Artifact verification checks",
    1,
    256,
    assertVerificationCheck,
  );
  assertBoundedArray(
    record.pageRenders,
    "Artifact rendered pages",
    1,
    100,
    assertRenderedPage,
  );
  assertBoundedArray(
    record.toolVersions,
    "Artifact tool versions",
    1,
    16,
    assertToolVersion,
  );
  if (
    record.status === "passed" &&
    record.checks.some((check) => check.status === "failed")
  )
    throw new TypeError("A passed report cannot contain a failed check.");
}

export function assertArtifactRecordV1(
  value: unknown,
): asserts value is ArtifactRecordV1 {
  const record = requireContractRecord(value, "Artifact record");
  assertExactKeys(
    record,
    [
      "artifactId",
      "contractVersion",
      "createdAt",
      "currentVersionId",
      "scope",
      "status",
      "taskId",
      "title",
    ],
    "Artifact record",
  );
  assertIdentifier(record.artifactId, "Artifact id");
  assertIdentifier(record.taskId, "Artifact task id");
  if (record.currentVersionId !== undefined)
    assertIdentifier(record.currentVersionId, "Artifact current version id");
  assertTimestamp(record.createdAt, "Artifact createdAt");
  assertCanonicalScopeV2(record.scope, "Artifact scope");
  assertArtifactStatus(record.status);
  assertBoundedText(record.title, "Artifact title", 240);
  if (record.status === "ready" && record.currentVersionId === undefined)
    throw new TypeError("A ready artifact requires a current version.");
}

export function assertArtifactVersionV1(
  value: unknown,
): asserts value is ArtifactVersionV1 {
  const record = requireContractRecord(value, "Artifact version");
  assertExactKeys(
    record,
    [
      "artifactId",
      "classification",
      "contractVersion",
      "createdAt",
      "format",
      "mediaType",
      "scope",
      "sha256",
      "sizeBytes",
      "sourceManifestId",
      "status",
      "taskId",
      "templateId",
      "verificationReportId",
      "versionId",
    ],
    "Artifact version",
  );
  for (const key of [
    "artifactId",
    "sourceManifestId",
    "taskId",
    "versionId",
  ] as const)
    assertIdentifier(record[key], `Artifact version ${key}`);
  if (record.templateId !== undefined)
    assertIdentifier(record.templateId, "Artifact version templateId");
  if (record.verificationReportId !== undefined)
    assertIdentifier(
      record.verificationReportId,
      "Artifact version verificationReportId",
    );
  assertTimestamp(record.createdAt, "Artifact version createdAt");
  assertCanonicalScopeV2(record.scope, "Artifact version scope");
  assertClassification(record.classification);
  assertArtifactStatus(record.status);
  assertPositiveInteger(record.sizeBytes, "Artifact version sizeBytes");
  if (record.sizeBytes > 33_554_432)
    throw new TypeError("Artifact version exceeds the byte limit.");
  assertSha256(record.sha256, "Artifact version hash");
  if (record.format === "docx") {
    if (
      record.mediaType !==
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    )
      throw new TypeError("DOCX media type is invalid.");
  } else if (record.format === "pdf") {
    if (record.mediaType !== "application/pdf")
      throw new TypeError("PDF media type is invalid.");
  } else throw new TypeError("Artifact format is invalid.");
  if (record.status === "ready" && record.verificationReportId === undefined)
    throw new TypeError("A ready artifact version requires verification.");
}

export function assertDocumentJobRequestV1(
  value: unknown,
): asserts value is DocumentJobRequestV1 {
  const record = requireContractRecord(value, "Document job request");
  assertExactKeys(
    record,
    [
      "artifactId",
      "contractVersion",
      "fieldValues",
      "idempotencyKey",
      "inputBytesBase64",
      "limits",
      "recipe",
      "scope",
      "taskId",
      "templateDefinition",
      "templateId",
      "versionId",
    ],
    "Document job request",
  );
  for (const key of [
    "artifactId",
    "idempotencyKey",
    "taskId",
    "versionId",
  ] as const)
    assertIdentifier(record[key], `Document job ${key}`);
  if (record.templateId !== undefined)
    assertIdentifier(record.templateId, "Document job template id");
  if (record.templateDefinition !== undefined)
    assertTemplateDefinitionV1(record.templateDefinition);
  assertCanonicalScopeV2(record.scope, "Document job scope");
  assertRecipe(record.recipe);
  assertBase64(record.inputBytesBase64, "Document job input", 11_184_812);
  assertJobLimits(record.limits);
  if (record.fieldValues !== undefined)
    assertBoundedArray(
      record.fieldValues,
      "Document field values",
      1,
      128,
      assertFieldValue,
    );
  if (
    record.recipe === "docx.map-render-v1" &&
    (record.templateId === undefined ||
      record.templateDefinition === undefined ||
      record.fieldValues === undefined)
  )
    throw new TypeError(
      "DOCX mapping requires a template definition and field values.",
    );
  if (
    record.recipe !== "docx.map-render-v1" &&
    (record.fieldValues !== undefined ||
      record.templateDefinition !== undefined)
  )
    throw new TypeError("Only DOCX mapping accepts template mapping data.");
  if (record.recipe === "docx.map-render-v1") {
    const template = record.templateDefinition as TemplateDefinitionV1;
    if (
      template.templateId !== record.templateId ||
      stableScopeKey(template.scope) !== stableScopeKey(record.scope)
    )
      throw new TypeError("Document job template binding is invalid.");
    assertMappedFieldValues(
      record.fieldValues as readonly DocumentFieldValueV1[],
      template.fields,
    );
  }
}

export function assertDocumentJobResultV1(
  value: unknown,
): asserts value is DocumentJobResultV1 {
  const record = requireContractRecord(value, "Document job result");
  assertExactKeys(
    record,
    [
      "artifactId",
      "contractVersion",
      "outputs",
      "recipe",
      "status",
      "toolVersions",
      "versionId",
    ],
    "Document job result",
  );
  assertIdentifier(record.artifactId, "Document result artifact id");
  assertIdentifier(record.versionId, "Document result version id");
  assertRecipe(record.recipe);
  if (record.status !== "completed")
    throw new TypeError("Document result status is invalid.");
  assertBoundedArray(
    record.outputs,
    "Document outputs",
    1,
    102,
    assertJobOutput,
  );
  assertBoundedArray(
    record.toolVersions,
    "Document result tool versions",
    1,
    16,
    assertToolVersion,
  );
  assertUnique(
    record.outputs.map((output) => output.logicalName),
    "Document output names",
  );
}

function requireContractRecord(
  value: unknown,
  label: string,
): Record<string, unknown> & {
  contractVersion: typeof DOCUMENT_ENGINE_V1_CONTRACT_VERSION;
} {
  if (!isRecord(value)) throw new TypeError(`${label} is required.`);
  if (value.contractVersion !== DOCUMENT_ENGINE_V1_CONTRACT_VERSION)
    throw new TypeError(`Unsupported ${label.toLowerCase()} contract.`);
  return value as Record<string, unknown> & {
    contractVersion: typeof DOCUMENT_ENGINE_V1_CONTRACT_VERSION;
  };
}

function assertTemplateField(
  value: unknown,
): asserts value is TemplateFieldDefinitionV1 {
  if (!isRecord(value)) throw new TypeError("Template field is required.");
  assertExactKeys(
    value,
    ["fieldId", "kind", "label", "maximumCharacters", "required"],
    "Template field",
  );
  assertIdentifier(value.fieldId, "Template field id");
  assertBoundedText(value.label, "Template field label", 160);
  if (!["list", "multiline", "table", "text"].includes(String(value.kind)))
    throw new TypeError("Template field kind is invalid.");
  assertPositiveInteger(
    value.maximumCharacters,
    "Template field maximumCharacters",
  );
  if (value.maximumCharacters > 100_000 || typeof value.required !== "boolean")
    throw new TypeError("Template field limits are invalid.");
}

function assertProtectedPart(
  value: unknown,
): asserts value is TemplateProtectedPartV1 {
  if (!isRecord(value))
    throw new TypeError("Protected template part is required.");
  assertExactKeys(value, ["partName", "sha256"], "Protected template part");
  assertPartName(value.partName);
  assertSha256(value.sha256, "Protected template part hash");
}

function assertSourceReference(
  value: unknown,
): asserts value is ArtifactSourceReferenceV1 {
  if (!isRecord(value))
    throw new TypeError("Artifact source reference is required.");
  assertExactKeys(
    value,
    ["citationId", "classification", "sha256", "sourceId", "versionId"],
    "Artifact source reference",
  );
  for (const key of ["sourceId", "versionId"] as const)
    assertIdentifier(value[key], `Artifact source ${key}`);
  if (value.citationId !== undefined)
    assertIdentifier(value.citationId, "Artifact source citationId");
  assertClassification(value.classification);
  assertSha256(value.sha256, "Artifact source hash");
}

function assertVerificationCheck(
  value: unknown,
): asserts value is ArtifactVerificationCheckV1 {
  if (!isRecord(value))
    throw new TypeError("Artifact verification check is required.");
  assertExactKeys(
    value,
    ["code", "detail", "status"],
    "Artifact verification check",
  );
  assertIdentifier(value.code, "Artifact verification code");
  if (value.detail !== undefined)
    assertBoundedText(value.detail, "Artifact verification detail", 2_048);
  if (!["failed", "passed", "warning"].includes(String(value.status)))
    throw new TypeError("Artifact verification check status is invalid.");
}

function assertRenderedPage(
  value: unknown,
): asserts value is ArtifactRenderedPageV1 {
  if (!isRecord(value))
    throw new TypeError("Artifact rendered page is required.");
  assertExactKeys(
    value,
    ["heightPixels", "pageNumber", "sha256", "sizeBytes", "widthPixels"],
    "Artifact rendered page",
  );
  for (const key of [
    "heightPixels",
    "pageNumber",
    "sizeBytes",
    "widthPixels",
  ] as const)
    assertPositiveInteger(value[key], `Rendered page ${key}`);
  const pageNumber = value.pageNumber as number;
  const sizeBytes = value.sizeBytes as number;
  const widthPixels = value.widthPixels as number;
  const heightPixels = value.heightPixels as number;
  if (
    pageNumber > 100 ||
    sizeBytes > 4_194_304 ||
    widthPixels > 10_000 ||
    heightPixels > 10_000
  )
    throw new TypeError("Rendered page limits are invalid.");
  assertSha256(value.sha256, "Rendered page hash");
}

function assertToolVersion(
  value: unknown,
): asserts value is DocumentToolVersionV1 {
  if (!isRecord(value))
    throw new TypeError("Document tool version is required.");
  assertExactKeys(value, ["tool", "version"], "Document tool version");
  assertIdentifier(value.tool, "Document tool");
  assertBoundedText(value.version, "Document tool version", 120);
}

function assertJobLimits(value: unknown): asserts value is DocumentJobLimitsV1 {
  if (!isRecord(value))
    throw new TypeError("Document job limits are required.");
  assertExactKeys(
    value,
    [
      "maximumExpandedBytes",
      "maximumInputBytes",
      "maximumOutputBytes",
      "maximumPages",
      "timeoutMs",
    ],
    "Document job limits",
  );
  for (const key of [
    "maximumExpandedBytes",
    "maximumInputBytes",
    "maximumOutputBytes",
    "maximumPages",
    "timeoutMs",
  ] as const)
    assertPositiveInteger(value[key], `Document job ${key}`);
  const maximumInputBytes = value.maximumInputBytes as number;
  const maximumExpandedBytes = value.maximumExpandedBytes as number;
  const maximumOutputBytes = value.maximumOutputBytes as number;
  const maximumPages = value.maximumPages as number;
  const timeoutMs = value.timeoutMs as number;
  if (
    maximumInputBytes > 8_388_608 ||
    maximumExpandedBytes > 67_108_864 ||
    maximumOutputBytes > 33_554_432 ||
    maximumPages > 100 ||
    timeoutMs > 120_000
  )
    throw new TypeError("Document job limits exceed policy.");
}

function assertFieldValue(
  value: unknown,
): asserts value is DocumentFieldValueV1 {
  if (!isRecord(value))
    throw new TypeError("Document field value is required.");
  assertExactKeys(value, ["fieldId", "value"], "Document field value");
  assertIdentifier(value.fieldId, "Document field id");
  const fieldValue = value.value;
  if (typeof fieldValue === "string")
    return assertBoundedText(fieldValue, "Document field text", 100_000, true);
  if (!Array.isArray(fieldValue) || fieldValue.length > 1_000)
    throw new TypeError("Document field value is invalid.");
  if (fieldValue.every((item) => typeof item === "string")) {
    for (const item of fieldValue)
      assertBoundedText(item, "Document list item", 10_000, true);
    return;
  }
  if (
    fieldValue.every(
      (row) =>
        Array.isArray(row) &&
        row.length <= 64 &&
        row.every((cell) => typeof cell === "string"),
    )
  ) {
    for (const row of fieldValue)
      for (const cell of row)
        assertBoundedText(cell, "Document table cell", 10_000, true);
    return;
  }
  throw new TypeError("Document field value is invalid.");
}

function assertMappedFieldValues(
  values: readonly DocumentFieldValueV1[],
  definitions: readonly TemplateFieldDefinitionV1[],
): void {
  assertUnique(
    values.map((value) => value.fieldId),
    "Document field value ids",
  );
  const byId = new Map(values.map((value) => [value.fieldId, value]));
  for (const definition of definitions) {
    const mapped = byId.get(definition.fieldId);
    if (!mapped) {
      if (definition.required)
        throw new TypeError(
          `Required document field is missing: ${definition.fieldId}.`,
        );
      continue;
    }
    if (!fieldValueMatchesKind(mapped.value, definition.kind))
      throw new TypeError(
        `Document field kind is invalid: ${definition.fieldId}.`,
      );
    const characters = flattenFieldValue(mapped.value).length;
    if (characters > definition.maximumCharacters)
      throw new TypeError(
        `Document field exceeds its limit: ${definition.fieldId}.`,
      );
  }
  for (const value of values) {
    if (!definitions.some((definition) => definition.fieldId === value.fieldId))
      throw new TypeError(`Document field is not declared: ${value.fieldId}.`);
  }
}

function fieldValueMatchesKind(
  value: DocumentFieldValueV1["value"],
  kind: TemplateFieldKindV1,
): boolean {
  if (kind === "text" || kind === "multiline") return typeof value === "string";
  if (kind === "list")
    return (
      Array.isArray(value) && value.every((entry) => typeof entry === "string")
    );
  return (
    Array.isArray(value) &&
    value.every(
      (row) =>
        Array.isArray(row) && row.every((cell) => typeof cell === "string"),
    )
  );
}

function flattenFieldValue(value: DocumentFieldValueV1["value"]): string {
  if (typeof value === "string") return value;
  return value
    .map((entry) => (Array.isArray(entry) ? entry.join("\t") : entry))
    .join("\n");
}

function stableScopeKey(scope: CanonicalScopeV2): string {
  return `${scope.tenantId}\u0000${scope.userId}\u0000${scope.workspaceId}`;
}

function assertJobOutput(value: unknown): asserts value is DocumentJobOutputV1 {
  if (!isRecord(value)) throw new TypeError("Document output is required.");
  assertExactKeys(
    value,
    ["bytesBase64", "logicalName", "mediaType", "role", "sha256", "sizeBytes"],
    "Document output",
  );
  assertIdentifier(value.logicalName, "Document output logical name");
  if (
    !["document", "extracted-text", "pdf", "preview"].includes(
      String(value.role),
    )
  )
    throw new TypeError("Document output role is invalid.");
  if (
    ![
      "application/pdf",
      "image/png",
      "text/plain",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ].includes(String(value.mediaType))
  )
    throw new TypeError("Document output media type is invalid.");
  assertPositiveInteger(value.sizeBytes, "Document output sizeBytes");
  if (value.sizeBytes > 33_554_432)
    throw new TypeError("Document output exceeds the byte limit.");
  assertBase64(value.bytesBase64, "Document output bytes", 44_739_244);
  assertSha256(value.sha256, "Document output hash");
}

function assertRecipe(value: unknown): asserts value is DocumentWorkerRecipeV1 {
  if (
    ![
      "docx.import-template-v1",
      "docx.map-render-v1",
      "pdf.extract-v1",
    ].includes(String(value))
  )
    throw new TypeError("Document worker recipe is invalid.");
}

function assertArtifactStatus(
  value: unknown,
): asserts value is ArtifactStatusV1 {
  if (!["failed", "pending", "ready"].includes(String(value)))
    throw new TypeError("Artifact status is invalid.");
}

function assertClassification(
  value: unknown,
): asserts value is DataClassification {
  if (
    !["public", "internal", "confidential", "restricted"].includes(
      String(value),
    )
  )
    throw new TypeError("Artifact classification is invalid.");
}

function assertPartName(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length > 240 ||
    !/^(?:word|docProps)\/[A-Za-z0-9_./-]+$/.test(value) ||
    value.includes("..")
  )
    throw new TypeError("Protected part name is invalid.");
}

function assertBase64(
  value: unknown,
  label: string,
  maximumLength: number,
): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximumLength ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  )
    throw new TypeError(`${label} must be bounded base64.`);
}

function assertBoundedText(
  value: unknown,
  label: string,
  maximum: number,
  allowEmpty = false,
): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length > maximum ||
    (!allowEmpty && value.trim().length === 0) ||
    [...value].some((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return (
        codePoint <= 8 ||
        codePoint === 11 ||
        codePoint === 12 ||
        (codePoint >= 14 && codePoint <= 31)
      );
    })
  )
    throw new TypeError(`${label} must be bounded safe text.`);
}

function assertBoundedArray<T>(
  value: unknown,
  label: string,
  minimum: number,
  maximum: number,
  validator: (item: unknown) => asserts item is T,
): asserts value is T[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum)
    throw new TypeError(`${label} has an invalid length.`);
  for (const item of value) validator(item);
}

function assertUnique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length)
    throw new TypeError(`${label} must be unique.`);
}
