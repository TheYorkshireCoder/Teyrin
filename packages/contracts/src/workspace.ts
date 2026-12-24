import type { JsonValue } from "./model.js";
import type { DataClassification } from "./memory.js";

export const WORKSPACE_CONTRACT_VERSION = "2026-08-11" as const;

export interface WorkspaceScope {
  readonly tenantId: string;
  readonly userId: string;
  readonly workspaceId: string;
}

export interface Workspace {
  readonly createdAt: string;
  readonly id: string;
  readonly name: string;
  readonly scope: WorkspaceScope;
  readonly updatedAt: string;
}

export interface PermissionSnapshot {
  readonly allowedUserIds: readonly string[];
  readonly capturedAt: string;
  readonly connectionId?: string;
  readonly externalTenantId?: string;
  readonly lineage?: readonly string[];
  readonly status: "active" | "revoked";
}

export interface SourceRoot {
  readonly connectionId?: string;
  readonly deepLink?: string;
  readonly id: string;
  readonly kind:
    | "local"
    | "microsoft_outlook"
    | "microsoft_onedrive"
    | "microsoft_sharepoint";
  readonly name: string;
  readonly providerObjectId?: string;
  readonly scope: WorkspaceScope;
}

export interface SourceVersion {
  readonly checksum: string;
  readonly etag?: string;
  readonly extractedAt: string;
  readonly id: string;
  readonly modifiedAt?: string;
  readonly providerVersion?: string;
  readonly sourceId: string;
}

export interface SourceObject {
  readonly classification: DataClassification;
  readonly checksum: string;
  readonly connectionId?: string;
  readonly createdAt?: string;
  readonly deepLink?: string;
  readonly deletedAt?: string;
  readonly etag?: string;
  readonly extractionStatus: "extracted" | "failed" | "pending";
  readonly id: string;
  readonly mimeType: string;
  readonly modifiedAt?: string;
  readonly permissionSnapshot: PermissionSnapshot;
  readonly provider?: "local" | "microsoft";
  readonly providerObjectId?: string;
  readonly providerParentId?: string;
  readonly receivedAt?: string;
  readonly relativePath: string;
  readonly rootId: string;
  readonly scope: WorkspaceScope;
  readonly sourceType: "attachment" | "email" | "file" | "local_file";
  readonly structuredContent?: JsonValue;
  readonly title: string;
  readonly versionId: string;
}

export interface SourceChunk {
  readonly classification: DataClassification;
  readonly content: string;
  readonly endOffset: number;
  readonly id: string;
  readonly sourceId: string;
  readonly startOffset: number;
  readonly versionId: string;
}

export interface SourceCitation {
  /** Trusted origin within the evidence pipeline. Missing means private/local. */
  readonly citationClass?: "private" | "search" | "fetch";
  readonly classification: DataClassification;
  readonly checksum: string;
  readonly deepLink?: string;
  readonly locator: string;
  readonly permissionCapturedAt?: string;
  readonly permissionLineage?: readonly string[];
  readonly permissionStatus: PermissionSnapshot["status"];
  readonly sourceId: string;
  readonly title: string;
  readonly versionId: string;
}

export interface RetrievalResult {
  readonly classification: DataClassification;
  readonly chunk: SourceChunk;
  readonly citation: SourceCitation;
  readonly lexicalScore: number;
  readonly score: number;
  readonly vectorScore: number;
}

export interface LocalSourceImport {
  readonly contractVersion: typeof WORKSPACE_CONTRACT_VERSION;
  readonly relativePath: string;
  readonly rootId: string;
  readonly scope: WorkspaceScope;
}

export interface SourceQuery {
  readonly contractVersion: typeof WORKSPACE_CONTRACT_VERSION;
  readonly limit: number;
  readonly query: string;
  readonly scope: WorkspaceScope;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertSourceQuery(
  value: unknown,
): asserts value is SourceQuery {
  if (
    !isRecord(value) ||
    value.contractVersion !== WORKSPACE_CONTRACT_VERSION
  ) {
    throw new TypeError("Unsupported source-query contract.");
  }
  if (typeof value.query !== "string" || value.query.trim().length === 0) {
    throw new TypeError("Source query must be non-empty.");
  }
  if (
    typeof value.limit !== "number" ||
    !Number.isInteger(value.limit) ||
    value.limit < 1 ||
    value.limit > 50
  ) {
    throw new TypeError("Source query limit must be between 1 and 50.");
  }
  assertScope(value.scope);
}

export function assertLocalSourceImport(
  value: unknown,
): asserts value is LocalSourceImport {
  if (
    !isRecord(value) ||
    value.contractVersion !== WORKSPACE_CONTRACT_VERSION
  ) {
    throw new TypeError("Unsupported local-source contract.");
  }
  if (
    typeof value.rootId !== "string" ||
    typeof value.relativePath !== "string"
  ) {
    throw new TypeError("Local source root and path are required.");
  }
  assertScope(value.scope);
}

function assertScope(value: unknown): asserts value is WorkspaceScope {
  if (!isRecord(value)) throw new TypeError("Workspace scope is required.");
  for (const key of ["tenantId", "userId", "workspaceId"] as const) {
    if (typeof value[key] !== "string" || value[key].length === 0) {
      throw new TypeError(`Workspace scope ${key} is required.`);
    }
  }
}

export type SourceStructuredContent = JsonValue;
