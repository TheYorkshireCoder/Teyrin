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

export const DOCUMENT_ENGINE_V2_CONTRACT_VERSION = "2026-08-14" as const;

export type GeneratedArtifactFormatV2 = "docx" | "pptx" | "xlsx";
export type GeneratedArtifactMediaTypeV2 =
  | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  | "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export const OFFICE_RENDER_V3_CONTRACT_VERSION = "2026-10-22" as const;

/**
 * Renders an Office file main built or edited: the worker checks it, turns
 * it into a PDF and page previews, and returns the hash of what it read.
 */
export interface OfficeRenderJobRequestV3 {
  readonly artifactId: string;
  readonly contractVersion: typeof OFFICE_RENDER_V3_CONTRACT_VERSION;
  readonly format: GeneratedArtifactFormatV2;
  readonly idempotencyKey: string;
  readonly inputBytesBase64: string;
  readonly limits: GeneratedDocumentJobRequestV2["limits"];
  readonly recipe: "office.render-v3";
  readonly scope: CanonicalScopeV2;
  readonly taskId: string;
  readonly versionId: string;
}

export interface OfficeRenderJobResultV3 {
  readonly artifactId: string;
  readonly contractVersion: typeof OFFICE_RENDER_V3_CONTRACT_VERSION;
  readonly inputSha256: string;
  readonly outputs: readonly GeneratedDocumentJobOutputV2[];
  readonly recipe: "office.render-v3";
  readonly status: "completed";
  readonly toolVersions: readonly {
    readonly tool: string;
    readonly version: string;
  }[];
  readonly versionId: string;
}

export function assertOfficeRenderJobRequestV3(
  value: unknown,
): asserts value is OfficeRenderJobRequestV3 {
  if (
    !isRecord(value) ||
    value.contractVersion !== OFFICE_RENDER_V3_CONTRACT_VERSION
  )
    throw new TypeError("Office render request contract is unsupported.");
  assertExactKeys(
    value,
    [
      "artifactId",
      "contractVersion",
      "format",
      "idempotencyKey",
      "inputBytesBase64",
      "limits",
      "recipe",
      "scope",
      "taskId",
      "versionId",
    ],
    "Office render request",
  );
  for (const key of [
    "artifactId",
    "idempotencyKey",
    "taskId",
    "versionId",
  ] as const)
    assertIdentifier(value[key], `Office render ${key}`);
  assertCanonicalScopeV2(value.scope, "Office render scope");
  assertLimits(value.limits);
  if (value.recipe !== "office.render-v3")
    throw new TypeError("Office render recipe is unsupported.");
  if (
    value.format !== "docx" &&
    value.format !== "pptx" &&
    value.format !== "xlsx"
  )
    throw new TypeError("Office render format is unsupported.");
  if (
    typeof value.inputBytesBase64 !== "string" ||
    value.inputBytesBase64.length < 4
  )
    throw new TypeError("Office render input is required.");
}

export function assertOfficeRenderJobResultV3(
  value: unknown,
): asserts value is OfficeRenderJobResultV3 {
  if (
    !isRecord(value) ||
    value.contractVersion !== OFFICE_RENDER_V3_CONTRACT_VERSION
  )
    throw new TypeError("Office render result contract is unsupported.");
  assertExactKeys(
    value,
    [
      "artifactId",
      "contractVersion",
      "inputSha256",
      "outputs",
      "recipe",
      "status",
      "toolVersions",
      "versionId",
    ],
    "Office render result",
  );
  for (const key of ["artifactId", "versionId"] as const)
    assertIdentifier(value[key], `Office render result ${key}`);
  assertSha256(value.inputSha256, "Office render input hash");
  if (value.status !== "completed" || value.recipe !== "office.render-v3")
    throw new TypeError("Office render result is incomplete.");
  if (
    !Array.isArray(value.outputs) ||
    value.outputs.length < 2 ||
    value.outputs.length > 101
  )
    throw new TypeError("Office render outputs are invalid.");
  for (const output of value.outputs) assertGeneratedOutputV2(output);
  if (value.outputs.filter((output) => output.role === "pdf").length !== 1)
    throw new TypeError("Office render requires one verified PDF.");
  if (!value.outputs.some((output) => output.role === "preview"))
    throw new TypeError("Office render requires a rendered preview.");
  if (value.outputs.some((output) => output.role === "document"))
    throw new TypeError("Office render must not return a document.");
  if (!Array.isArray(value.toolVersions) || value.toolVersions.length < 1)
    throw new TypeError("Office render tool versions are required.");
}
export type GeneratedDocumentRecipeV2 =
  "pptx.create-render-v2" | "xlsx.create-render-v2";

export interface SpreadsheetContentV2 {
  readonly columns: readonly string[];
  readonly kind: "spreadsheet";
  readonly rows: readonly (readonly string[])[];
  readonly sheetName: string;
  readonly title: string;
}

export interface PresentationSlideV2 {
  readonly bullets: readonly string[];
  readonly title: string;
}

export interface PresentationContentV2 {
  readonly kind: "presentation";
  readonly slides: readonly PresentationSlideV2[];
  readonly subtitle?: string;
  readonly title: string;
}

export type GeneratedArtifactContentV2 =
  PresentationContentV2 | SpreadsheetContentV2;

export interface GeneratedDocumentJobRequestV2 {
  readonly artifactId: string;
  readonly content: GeneratedArtifactContentV2;
  readonly contractVersion: typeof DOCUMENT_ENGINE_V2_CONTRACT_VERSION;
  readonly idempotencyKey: string;
  readonly limits: {
    readonly maximumExpandedBytes: number;
    readonly maximumInputBytes: number;
    readonly maximumOutputBytes: number;
    readonly maximumPages: number;
    readonly timeoutMs: number;
  };
  readonly recipe: GeneratedDocumentRecipeV2;
  readonly scope: CanonicalScopeV2;
  readonly taskId: string;
  readonly versionId: string;
}

export interface GeneratedDocumentJobOutputV2 {
  readonly bytesBase64: string;
  readonly logicalName: string;
  readonly mediaType:
    GeneratedArtifactMediaTypeV2 | "application/pdf" | "image/png";
  readonly role: "document" | "pdf" | "preview";
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface GeneratedDocumentJobResultV2 {
  readonly artifactId: string;
  readonly contractVersion: typeof DOCUMENT_ENGINE_V2_CONTRACT_VERSION;
  readonly outputs: readonly GeneratedDocumentJobOutputV2[];
  readonly recipe: GeneratedDocumentRecipeV2;
  readonly status: "completed";
  readonly toolVersions: readonly {
    readonly tool: string;
    readonly version: string;
  }[];
  readonly versionId: string;
}

export interface GeneratedArtifactBundleV2 {
  readonly artifact: {
    readonly artifactId: string;
    readonly contractVersion: typeof DOCUMENT_ENGINE_V2_CONTRACT_VERSION;
    readonly createdAt: string;
    readonly scope: CanonicalScopeV2;
    readonly status: "ready";
    readonly taskId: string;
    readonly title: string;
  };
  readonly bytes: GeneratedDocumentJobOutputV2;
  readonly classification: DataClassification;
  readonly contractVersion: typeof DOCUMENT_ENGINE_V2_CONTRACT_VERSION;
  readonly format: GeneratedArtifactFormatV2;
  readonly previews: readonly GeneratedDocumentJobOutputV2[];
  readonly sourceHashes: readonly string[];
  readonly verification: {
    readonly checks: readonly {
      readonly code: string;
      readonly status: "passed" | "warning";
    }[];
    readonly createdAt: string;
    readonly status: "passed";
    readonly toolVersions: readonly {
      readonly tool: string;
      readonly version: string;
    }[];
  };
  readonly versionId: string;
}

export function assertGeneratedDocumentJobRequestV2(
  value: unknown,
): asserts value is GeneratedDocumentJobRequestV2 {
  const record = requireRecord(value, "Generated document request");
  assertExactKeys(
    record,
    [
      "artifactId",
      "content",
      "contractVersion",
      "idempotencyKey",
      "limits",
      "recipe",
      "scope",
      "taskId",
      "versionId",
    ],
    "Generated document request",
  );
  for (const key of [
    "artifactId",
    "idempotencyKey",
    "taskId",
    "versionId",
  ] as const)
    assertIdentifier(record[key], `Generated document ${key}`);
  assertCanonicalScopeV2(record.scope, "Generated document scope");
  assertLimits(record.limits);
  if (
    record.recipe !== "pptx.create-render-v2" &&
    record.recipe !== "xlsx.create-render-v2"
  )
    throw new TypeError("Generated document recipe is unsupported.");
  assertGeneratedContentV2(record.content);
  if (
    (record.recipe === "pptx.create-render-v2" &&
      record.content.kind !== "presentation") ||
    (record.recipe === "xlsx.create-render-v2" &&
      record.content.kind !== "spreadsheet")
  )
    throw new TypeError(
      "Generated document content does not match its recipe.",
    );
}

export function assertGeneratedDocumentJobResultV2(
  value: unknown,
): asserts value is GeneratedDocumentJobResultV2 {
  const record = requireRecord(value, "Generated document result");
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
    "Generated document result",
  );
  for (const key of ["artifactId", "versionId"] as const)
    assertIdentifier(record[key], `Generated result ${key}`);
  if (record.status !== "completed")
    throw new TypeError("Generated result is incomplete.");
  if (
    record.recipe !== "pptx.create-render-v2" &&
    record.recipe !== "xlsx.create-render-v2"
  )
    throw new TypeError("Generated result recipe is unsupported.");
  if (
    !Array.isArray(record.outputs) ||
    record.outputs.length < 3 ||
    record.outputs.length > 102
  )
    throw new TypeError("Generated result outputs are invalid.");
  for (const output of record.outputs) assertGeneratedOutputV2(output);
  if (
    record.outputs.filter((output) => output.role === "document").length !== 1
  )
    throw new TypeError("Generated result requires one document.");
  if (record.outputs.filter((output) => output.role === "pdf").length !== 1)
    throw new TypeError("Generated result requires one verified PDF.");
  if (!record.outputs.some((output) => output.role === "preview"))
    throw new TypeError("Generated result requires a rendered preview.");
  if (!Array.isArray(record.toolVersions) || record.toolVersions.length < 1)
    throw new TypeError("Generated result tool versions are required.");
}

export function assertGeneratedArtifactBundleV2(
  value: unknown,
): asserts value is GeneratedArtifactBundleV2 {
  const record = requireRecord(value, "Generated artifact bundle");
  assertExactKeys(
    record,
    [
      "artifact",
      "bytes",
      "classification",
      "contractVersion",
      "format",
      "previews",
      "sourceHashes",
      "verification",
      "versionId",
    ],
    "Generated artifact bundle",
  );
  const artifact = requireRecord(record.artifact, "Generated artifact");
  assertExactKeys(
    artifact,
    [
      "artifactId",
      "contractVersion",
      "createdAt",
      "scope",
      "status",
      "taskId",
      "title",
    ],
    "Generated artifact",
  );
  for (const key of ["artifactId", "taskId"] as const)
    assertIdentifier(artifact[key], `Generated artifact ${key}`);
  assertIdentifier(record.versionId, "Generated artifact versionId");
  assertTimestamp(artifact.createdAt, "Generated artifact createdAt");
  assertCanonicalScopeV2(artifact.scope, "Generated artifact scope");
  boundedText(artifact.title, "Generated artifact title", 240);
  if (artifact.status !== "ready")
    throw new TypeError("Generated artifact is not ready.");
  if (
    record.format !== "docx" &&
    record.format !== "pptx" &&
    record.format !== "xlsx"
  )
    throw new TypeError("Generated artifact format is unsupported.");
  assertGeneratedOutputV2(record.bytes);
  if (record.bytes.role !== "document")
    throw new TypeError("Generated artifact bytes are invalid.");
  if (!Array.isArray(record.previews) || record.previews.length < 1)
    throw new TypeError("Generated artifact previews are required.");
  for (const preview of record.previews) {
    assertGeneratedOutputV2(preview);
    if (preview.role !== "preview")
      throw new TypeError("Generated preview role is invalid.");
  }
  if (!Array.isArray(record.sourceHashes))
    throw new TypeError("Generated artifact sources are invalid.");
  for (const hash of record.sourceHashes)
    assertSha256(hash, "Generated source hash");
  if (!isRecord(record.verification) || record.verification.status !== "passed")
    throw new TypeError("Generated artifact verification is invalid.");
  assertTimestamp(
    record.verification.createdAt,
    "Generated verification createdAt",
  );
}

export function assertGeneratedContentV2(
  value: unknown,
): asserts value is GeneratedArtifactContentV2 {
  const record = requireRecord(value, "Generated document content", false);
  if (record.kind === "spreadsheet") {
    assertExactKeys(
      record,
      ["columns", "kind", "rows", "sheetName", "title"],
      "Spreadsheet content",
    );
    boundedText(record.title, "Spreadsheet title", 160);
    boundedText(record.sheetName, "Spreadsheet sheet name", 31);
    if (
      !Array.isArray(record.columns) ||
      record.columns.length < 1 ||
      record.columns.length > 24
    )
      throw new TypeError("Spreadsheet columns are invalid.");
    for (const column of record.columns)
      boundedText(column, "Spreadsheet column", 120);
    if (!Array.isArray(record.rows) || record.rows.length > 500)
      throw new TypeError("Spreadsheet rows are invalid.");
    for (const row of record.rows) {
      if (!Array.isArray(row) || row.length !== record.columns.length)
        throw new TypeError("Spreadsheet row width is invalid.");
      for (const cell of row)
        boundedText(cell, "Spreadsheet cell", 1_000, true);
    }
    return;
  }
  if (record.kind === "presentation") {
    assertExactKeys(
      record,
      ["kind", "slides", "subtitle", "title"],
      "Presentation content",
    );
    boundedText(record.title, "Presentation title", 160);
    if (record.subtitle !== undefined)
      boundedText(record.subtitle, "Presentation subtitle", 240, true);
    if (
      !Array.isArray(record.slides) ||
      record.slides.length < 1 ||
      record.slides.length > 30
    )
      throw new TypeError("Presentation slides are invalid.");
    for (const slide of record.slides) {
      if (!isRecord(slide))
        throw new TypeError("Presentation slide is invalid.");
      assertExactKeys(slide, ["bullets", "title"], "Presentation slide");
      boundedText(slide.title, "Slide title", 160);
      if (!Array.isArray(slide.bullets) || slide.bullets.length > 12)
        throw new TypeError("Presentation bullets are invalid.");
      for (const bullet of slide.bullets)
        boundedText(bullet, "Presentation bullet", 500);
    }
    return;
  }
  throw new TypeError("Generated document content kind is unsupported.");
}

function assertGeneratedOutputV2(
  value: unknown,
): asserts value is GeneratedDocumentJobOutputV2 {
  if (!isRecord(value)) throw new TypeError("Generated output is invalid.");
  assertExactKeys(
    value,
    ["bytesBase64", "logicalName", "mediaType", "role", "sha256", "sizeBytes"],
    "Generated output",
  );
  boundedText(value.logicalName, "Generated output name", 240);
  if (typeof value.bytesBase64 !== "string" || value.bytesBase64.length < 1)
    throw new TypeError("Generated output bytes are invalid.");
  assertSha256(value.sha256, "Generated output hash");
  assertPositiveInteger(value.sizeBytes, "Generated output size");
  if (!["document", "pdf", "preview"].includes(String(value.role)))
    throw new TypeError("Generated output role is invalid.");
  if (
    ![
      "application/pdf",
      "image/png",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ].includes(String(value.mediaType))
  )
    throw new TypeError("Generated output media type is invalid.");
}

function assertLimits(value: unknown): void {
  if (!isRecord(value))
    throw new TypeError("Generated document limits are required.");
  assertExactKeys(
    value,
    [
      "maximumExpandedBytes",
      "maximumInputBytes",
      "maximumOutputBytes",
      "maximumPages",
      "timeoutMs",
    ],
    "Generated document limits",
  );
  for (const key of [
    "maximumExpandedBytes",
    "maximumInputBytes",
    "maximumOutputBytes",
    "maximumPages",
    "timeoutMs",
  ] as const)
    assertPositiveInteger(value[key], `Generated document ${key}`);
  if (Number(value.maximumPages) > 100 || Number(value.timeoutMs) > 120_000)
    throw new TypeError("Generated document limits exceed policy.");
}

function requireRecord(
  value: unknown,
  label: string,
  versioned = true,
): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${label} is required.`);
  if (
    versioned &&
    value.contractVersion !== DOCUMENT_ENGINE_V2_CONTRACT_VERSION
  )
    throw new TypeError(`Unsupported ${label.toLowerCase()} contract.`);
  return value;
}

function boundedText(
  value: unknown,
  label: string,
  maximum: number,
  allowEmpty = false,
): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length > maximum ||
    [...value].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return (
        (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127
      );
    }) ||
    (!allowEmpty && !value.trim())
  )
    throw new TypeError(`${label} is invalid.`);
}
