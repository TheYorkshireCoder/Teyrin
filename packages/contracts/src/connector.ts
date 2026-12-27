import type { DataClassification } from "./memory.js";
import type { JsonValue } from "./model.js";
import type { PermissionSnapshot, WorkspaceScope } from "./workspace.js";

export const CONNECTOR_CONTRACT_VERSION = "2026-08-11.1" as const;

export type MicrosoftReadCapability = "identity" | "mail" | "files" | "sites";

export interface MicrosoftAuthorisationRequest {
  readonly capabilities: readonly MicrosoftReadCapability[];
  readonly clientId: string;
  readonly contractVersion: typeof CONNECTOR_CONTRACT_VERSION;
  readonly redirectUri: string;
  readonly scope: WorkspaceScope;
  readonly tenantId: string;
}

export interface MicrosoftCapabilityUpgradeRequest extends MicrosoftAuthorisationRequest {
  readonly connectionId: string;
}

export interface MicrosoftAuthorisationFlow {
  readonly authorisationUrl: string;
  readonly expiresAt: string;
  readonly flowId: string;
  readonly requestedScopes: readonly string[];
}

export interface MicrosoftAuthorisationCallback {
  readonly code: string;
  readonly contractVersion: typeof CONNECTOR_CONTRACT_VERSION;
  readonly flowId: string;
  readonly state: string;
}

export interface ConnectorConnection {
  readonly capabilities: readonly MicrosoftReadCapability[];
  readonly connectedAt: string;
  readonly displayName: string;
  readonly externalTenantId: string;
  readonly externalUserId: string;
  readonly grantedScopes: readonly string[];
  readonly id: string;
  readonly provider: "microsoft";
  readonly scope: WorkspaceScope;
  readonly status: "connected" | "needs_reauthorisation" | "revoked";
  readonly userPrincipalName: string;
}

export interface ConnectorHealth {
  readonly checkedAt: string;
  readonly connectionId: string;
  readonly errorCode?:
    | "access_denied"
    | "configuration"
    | "consent_required"
    | "provider_error"
    | "rate_limited"
    | "token_revoked";
  readonly lastSuccessfulSyncAt?: string;
  readonly providerRequestId?: string;
  readonly retryAt?: string;
  readonly status:
    | "connected"
    | "degraded"
    | "needs_reauthorisation"
    | "not_configured"
    | "rate_limited"
    | "revoked";
}

export interface MicrosoftRootDescriptor {
  readonly connectionId: string;
  readonly deepLink?: string;
  readonly kind:
    "microsoft_onedrive" | "microsoft_outlook" | "microsoft_sharepoint";
  readonly name: string;
  readonly providerObjectId: string;
  readonly providerParentObjectId?: string;
  readonly scope: WorkspaceScope;
}

export interface MicrosoftSharePointSiteDescriptor {
  readonly connectionId: string;
  readonly deepLink?: string;
  readonly name: string;
  readonly providerObjectId: string;
  readonly scope: WorkspaceScope;
}

export interface MicrosoftSourceRecord {
  readonly checksum: string;
  readonly classification: DataClassification;
  readonly connectionId: string;
  readonly content: string;
  readonly createdAt?: string;
  readonly deepLink?: string;
  readonly deletedAt?: string;
  readonly etag?: string;
  readonly mimeType: string;
  readonly modifiedAt?: string;
  readonly permissionSnapshot: PermissionSnapshot;
  readonly providerObjectId: string;
  readonly providerParentId?: string;
  readonly receivedAt?: string;
  readonly relativePath: string;
  readonly rootProviderObjectId: string;
  readonly sourceType: "attachment" | "email" | "file";
  readonly structuredContent?: JsonValue;
  readonly title: string;
  readonly version: string;
}

export interface ConnectorSyncCursor {
  readonly connectionId: string;
  readonly cursor: string;
  readonly rootProviderObjectId: string;
  readonly scope: WorkspaceScope;
  readonly updatedAt: string;
}

export interface ConnectorSyncPage {
  readonly changes: readonly MicrosoftSourceRecord[];
  readonly cursor: ConnectorSyncCursor;
  readonly deletedProviderObjectIds: readonly string[];
  readonly hasMore: boolean;
}

export function assertMicrosoftAuthorisationRequest(
  value: unknown,
): asserts value is MicrosoftAuthorisationRequest {
  if (
    !isRecord(value) ||
    value.contractVersion !== CONNECTOR_CONTRACT_VERSION
  ) {
    throw new TypeError("Unsupported Microsoft authorisation contract.");
  }
  assertScope(value.scope);
  if (
    !uuid(value.clientId) ||
    (!uuid(value.tenantId) &&
      value.tenantId !== "organizations" &&
      value.tenantId !== "common" &&
      value.tenantId !== "consumers")
  ) {
    throw new TypeError(
      "Microsoft requires a client UUID and a tenant UUID or supported account type.",
    );
  }
  if (!validLoopbackRedirect(value.redirectUri)) {
    throw new TypeError(
      "Microsoft redirect must be an exact localhost HTTP URL.",
    );
  }
  if (
    !Array.isArray(value.capabilities) ||
    value.capabilities.length === 0 ||
    !value.capabilities.every((entry) =>
      ["identity", "mail", "files", "sites"].includes(String(entry)),
    )
  ) {
    throw new TypeError("Microsoft read capabilities are required.");
  }
}

export function assertMicrosoftCapabilityUpgradeRequest(
  value: unknown,
): asserts value is MicrosoftCapabilityUpgradeRequest {
  assertMicrosoftAuthorisationRequest(value);
  if (
    !isRecord(value) ||
    typeof value.connectionId !== "string" ||
    !/^conn_ms_[A-Za-z0-9_-]{1,128}$/.test(value.connectionId)
  ) {
    throw new TypeError("Microsoft connection identifier is invalid.");
  }
}

function validLoopbackRedirect(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
      Boolean(url.port) &&
      url.username === "" &&
      url.password === "" &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

function assertScope(value: unknown): asserts value is WorkspaceScope {
  if (!isRecord(value)) throw new TypeError("Connector scope is required.");
  for (const key of ["tenantId", "userId", "workspaceId"] as const) {
    if (
      typeof value[key] !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value[key])
    ) {
      throw new TypeError(`Connector scope ${key} is invalid.`);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function uuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    )
  );
}
