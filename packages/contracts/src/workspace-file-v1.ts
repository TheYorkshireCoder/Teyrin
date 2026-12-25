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

export const WORKSPACE_FILE_V1_CONTRACT_VERSION = "2026-08-14" as const;

export type WorkspaceFileDestinationV1 = "chat_only" | "workspace_knowledge";
export type WorkspaceFileExtractionStatusV1 =
  "extracted" | "failed" | "not_requested" | "unsupported";
export type WorkspaceFileStatusV1 = "deleted" | "ready";
export type WorkspaceFileMediaTypeV1 =
  | "application/dxf"
  | "application/epub+zip"
  | "application/pdf"
  | "application/rtf"
  | "application/vnd.oasis.opendocument.presentation"
  | "application/vnd.oasis.opendocument.spreadsheet"
  | "application/vnd.oasis.opendocument.text"
  | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  | "application/x-xer"
  | "application/xml"
  | "image/gif"
  | "image/jpeg"
  | "image/png"
  | "image/webp"
  | "message/rfc822"
  | "text/calendar"
  | "text/csv"
  | "text/plain"
  | "text/vcard";

/** Canonical encrypted metadata. Scope and classification never originate in the renderer. */
export interface WorkspaceFileV1 {
  readonly classification: DataClassification;
  readonly contractVersion: typeof WORKSPACE_FILE_V1_CONTRACT_VERSION;
  readonly conversationId?: string;
  readonly createdAt: string;
  readonly destination: WorkspaceFileDestinationV1;
  readonly displayName: string;
  readonly extractionStatus: WorkspaceFileExtractionStatusV1;
  /** What was read, in plain words ("100 pages", "Image for vision models"). */
  readonly extractionSummary?: string;
  readonly fileId: string;
  readonly mediaType: WorkspaceFileMediaTypeV1;
  readonly projectId?: string;
  readonly revision: number;
  readonly scope: CanonicalScopeV2;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly status: WorkspaceFileStatusV1;
  readonly updatedAt: string;
}

/** Safe renderer projection. It deliberately omits scope, classification and host paths. */
export interface WorkspaceFileSummaryV1 {
  readonly conversationId?: string;
  readonly createdAt: string;
  readonly destination: WorkspaceFileDestinationV1;
  readonly displayName: string;
  readonly extractionStatus: WorkspaceFileExtractionStatusV1;
  /** What was read, in plain words ("100 pages", "Image for vision models"). */
  readonly extractionSummary?: string;
  readonly fileId: string;
  readonly mediaType: WorkspaceFileMediaTypeV1;
  readonly projectId?: string;
  readonly sizeBytes: number;
  readonly status: WorkspaceFileStatusV1;
  readonly updatedAt: string;
}

/** Scope-free request used only to guide the main-owned native picker. */
export interface WorkspaceFileImportRequestV1 {
  readonly conversationId?: string;
  readonly destination: WorkspaceFileDestinationV1;
}

export interface WorkspaceFileMutationRequestV1 {
  readonly fileId: string;
}

export function assertWorkspaceFileV1(
  value: unknown,
): asserts value is WorkspaceFileV1 {
  const record = requireVersionedRecord(value, "Workspace file");
  assertExactKeys(
    record,
    [
      "classification",
      "contractVersion",
      "conversationId",
      "createdAt",
      "destination",
      "displayName",
      "extractionStatus",
      "extractionSummary",
      "fileId",
      "mediaType",
      "projectId",
      "revision",
      "scope",
      "sha256",
      "sizeBytes",
      "status",
      "updatedAt",
    ],
    "Workspace file",
  );
  assertIdentifier(record.fileId, "Workspace file id");
  if (record.conversationId !== undefined)
    assertIdentifier(record.conversationId, "Workspace file conversation id");
  if (record.projectId !== undefined)
    assertIdentifier(record.projectId, "Workspace file project id");
  assertCanonicalScopeV2(record.scope, "Workspace file scope");
  assertTimestamp(record.createdAt, "Workspace file createdAt");
  assertTimestamp(record.updatedAt, "Workspace file updatedAt");
  assertPositiveInteger(record.revision, "Workspace file revision");
  assertPositiveInteger(record.sizeBytes, "Workspace file sizeBytes");
  if (record.sizeBytes > 33_554_432)
    throw new TypeError("Workspace file exceeds the approved byte limit.");
  assertSha256(record.sha256, "Workspace file hash");
  assertDisplayName(record.displayName);
  assertDestination(record.destination);
  assertMediaType(record.mediaType);
  assertExtractionStatus(record.extractionStatus);
  assertExtractionSummary(record.extractionSummary);
  assertStatus(record.status);
  assertClassification(record.classification);
  assertConversationBinding(record.destination, record.conversationId);
}

export function assertWorkspaceFileSummaryV1(
  value: unknown,
): asserts value is WorkspaceFileSummaryV1 {
  if (!isRecord(value))
    throw new TypeError("Workspace file summary is required.");
  assertExactKeys(
    value,
    [
      "conversationId",
      "createdAt",
      "destination",
      "displayName",
      "extractionStatus",
      "extractionSummary",
      "fileId",
      "mediaType",
      "projectId",
      "sizeBytes",
      "status",
      "updatedAt",
    ],
    "Workspace file summary",
  );
  assertIdentifier(value.fileId, "Workspace file summary id");
  if (value.conversationId !== undefined)
    assertIdentifier(
      value.conversationId,
      "Workspace file summary conversation id",
    );
  if (value.projectId !== undefined)
    assertIdentifier(value.projectId, "Workspace file summary project id");
  assertTimestamp(value.createdAt, "Workspace file summary createdAt");
  assertTimestamp(value.updatedAt, "Workspace file summary updatedAt");
  assertPositiveInteger(value.sizeBytes, "Workspace file summary sizeBytes");
  if (value.sizeBytes > 33_554_432)
    throw new TypeError(
      "Workspace file summary exceeds the approved byte limit.",
    );
  assertDisplayName(value.displayName);
  assertDestination(value.destination);
  assertMediaType(value.mediaType);
  assertExtractionStatus(value.extractionStatus);
  assertExtractionSummary(value.extractionSummary);
  assertStatus(value.status);
  assertConversationBinding(value.destination, value.conversationId);
}

function assertExtractionSummary(value: unknown): void {
  if (
    value !== undefined &&
    (typeof value !== "string" || value.length < 1 || value.length > 200)
  )
    throw new TypeError("Workspace file extraction summary is invalid.");
}

export function assertWorkspaceFileImportRequestV1(
  value: unknown,
): asserts value is WorkspaceFileImportRequestV1 {
  if (!isRecord(value))
    throw new TypeError("Workspace file import is required.");
  assertExactKeys(
    value,
    ["conversationId", "destination"],
    "Workspace file import",
  );
  assertDestination(value.destination);
  if (value.conversationId !== undefined)
    assertIdentifier(
      value.conversationId,
      "Workspace file import conversation id",
    );
  if (
    value.destination === "workspace_knowledge" &&
    value.conversationId !== undefined
  )
    throw new TypeError(
      "Workspace knowledge imports must not include a chat binding.",
    );
}

export function assertWorkspaceFileMutationRequestV1(
  value: unknown,
): asserts value is WorkspaceFileMutationRequestV1 {
  if (!isRecord(value))
    throw new TypeError("Workspace file mutation is required.");
  assertExactKeys(value, ["fileId"], "Workspace file mutation");
  assertIdentifier(value.fileId, "Workspace file mutation id");
}

export function workspaceFileSummaryV1(
  file: WorkspaceFileV1,
): WorkspaceFileSummaryV1 {
  assertWorkspaceFileV1(file);
  return {
    ...(file.conversationId === undefined
      ? {}
      : { conversationId: file.conversationId }),
    createdAt: file.createdAt,
    destination: file.destination,
    displayName: file.displayName,
    extractionStatus: file.extractionStatus,
    ...(file.extractionSummary === undefined
      ? {}
      : { extractionSummary: file.extractionSummary }),
    fileId: file.fileId,
    mediaType: file.mediaType,
    ...(file.projectId === undefined ? {} : { projectId: file.projectId }),
    sizeBytes: file.sizeBytes,
    status: file.status,
    updatedAt: file.updatedAt,
  };
}

function requireVersionedRecord(
  value: unknown,
  label: string,
): Record<string, unknown> & {
  contractVersion: typeof WORKSPACE_FILE_V1_CONTRACT_VERSION;
} {
  if (!isRecord(value)) throw new TypeError(`${label} is required.`);
  if (value.contractVersion !== WORKSPACE_FILE_V1_CONTRACT_VERSION)
    throw new TypeError(`Unsupported ${label.toLowerCase()} contract.`);
  return value as Record<string, unknown> & {
    contractVersion: typeof WORKSPACE_FILE_V1_CONTRACT_VERSION;
  };
}

function assertConversationBinding(
  destination: unknown,
  conversationId: unknown,
): void {
  if (destination === "chat_only" && conversationId === undefined)
    throw new TypeError("A chat-only file requires a conversation binding.");
  if (destination === "workspace_knowledge" && conversationId !== undefined)
    throw new TypeError("Workspace knowledge must not retain a chat binding.");
}

function assertDisplayName(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    value.trim().length < 1 ||
    value.length > 240 ||
    [...value].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 32 || code === 127;
    }) ||
    value.includes("/") ||
    value.includes("\\")
  )
    throw new TypeError("Workspace file display name is invalid.");
}

function assertDestination(
  value: unknown,
): asserts value is WorkspaceFileDestinationV1 {
  if (value !== "chat_only" && value !== "workspace_knowledge")
    throw new TypeError("Workspace file destination is invalid.");
}

function assertExtractionStatus(
  value: unknown,
): asserts value is WorkspaceFileExtractionStatusV1 {
  if (
    !["extracted", "failed", "not_requested", "unsupported"].includes(
      String(value),
    )
  )
    throw new TypeError("Workspace file extraction status is invalid.");
}

function assertMediaType(
  value: unknown,
): asserts value is WorkspaceFileMediaTypeV1 {
  if (
    ![
      "application/dxf",
      "application/epub+zip",
      "application/pdf",
      "application/rtf",
      "application/vnd.oasis.opendocument.presentation",
      "application/vnd.oasis.opendocument.spreadsheet",
      "application/vnd.oasis.opendocument.text",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/x-xer",
      "application/xml",
      "image/gif",
      "image/jpeg",
      "image/png",
      "image/webp",
      "message/rfc822",
      "text/calendar",
      "text/csv",
      "text/plain",
      "text/vcard",
    ].includes(String(value))
  )
    throw new TypeError("Workspace file media type is invalid.");
}

function assertStatus(value: unknown): asserts value is WorkspaceFileStatusV1 {
  if (value !== "deleted" && value !== "ready")
    throw new TypeError("Workspace file status is invalid.");
}

function assertClassification(
  value: unknown,
): asserts value is DataClassification {
  if (
    !["public", "internal", "confidential", "restricted"].includes(
      String(value),
    )
  )
    throw new TypeError("Workspace file classification is invalid.");
}
