import type { DataClassification } from "./memory.js";
import {
  assertPrincipalScopeV1,
  type PrincipalScopeV1,
} from "./workspace-catalogue-v1.js";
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

export const CONNECTOR_FABRIC_V2_CONTRACT_VERSION = "2026-08-20.1" as const;

export const CONNECTOR_PROVIDERS_V2 = [
  "cloudflare",
  "github",
  "google",
  "microsoft",
  "notion",
  "sentry",
  "supabase",
] as const;

export const CONNECTOR_LIFECYCLE_STATES_V2 = [
  "unavailable",
  "connectable",
  "authenticating",
  "connected_no_resources",
  "selecting_resources",
  "syncing",
  "ready",
  "stale",
  "degraded",
  "reconnect_required",
  "revoked",
] as const;

export const CONNECTOR_ERROR_CODES_V2 = [
  "action_required",
  "permission_denied",
  "unavailable",
  "rate_limited",
  "invalid_response",
  "stale",
  "revoked",
  "configuration",
] as const;

export const CONNECTOR_RECOVERY_ACTIONS_V2 = [
  "connect",
  "reconnect",
  "select_resources",
  "retry",
  "wait",
  "contact_admin",
  "open_settings",
  "none",
] as const;

export const CONNECTOR_TRANSPORT_KINDS_V2 = [
  "fixed_https",
  "official_sdk",
  "hosted_mcp_https",
] as const;

export const CONNECTOR_AUTH_MODES_V2 = [
  "api_token",
  "delegated_pkce",
  "oauth_browser",
  "oauth_device",
  "personal_token",
] as const;

export const CONNECTOR_DATA_CLASSES_V2 = [
  "calendar_content",
  "configuration_metadata",
  "contact_content",
  "deployment_metadata",
  "file_content",
  "identity_metadata",
  "incident_metadata",
  "issue_metadata",
  "mail_content",
  "repository_content",
  "runtime_summary",
  "schema_metadata",
  "verification_metadata",
] as const;

export const CONNECTOR_DENIED_CAPABILITIES_V2 = [
  "arbitrary.command",
  "cloudflare.deploy",
  "cloudflare.dns.write",
  "cloudflare.secret.read",
  "cloudflare.storage.write",
  "github.branch.write",
  "github.comment.write",
  "github.merge",
  "github.push",
  "github.workflow.dispatch",
  "google.calendar.write",
  "google.contacts.write",
  "google.files.write",
  "google.mail.send",
  "microsoft.files.write",
  "microsoft.mail.send",
  "microsoft.sites.write",
  "notion.comment.write",
  "notion.database.mutate",
  "notion.page.write",
  "secret.read",
  "sentry.autofix",
  "sentry.issue.mutate",
  "sentry.pull_request.create",
  "supabase.function.invoke",
  "supabase.migration.apply",
  "supabase.policy.write",
  "supabase.rows.read",
  "supabase.sql.execute",
] as const;

const REQUIRED_PROVIDER_DENIES: Record<
  ConnectorProviderV2,
  readonly ConnectorDeniedCapabilityV2[]
> = {
  cloudflare: [
    "arbitrary.command",
    "secret.read",
    "cloudflare.deploy",
    "cloudflare.dns.write",
    "cloudflare.secret.read",
    "cloudflare.storage.write",
  ],
  github: [
    "arbitrary.command",
    "secret.read",
    "github.branch.write",
    "github.comment.write",
    "github.merge",
    "github.push",
    "github.workflow.dispatch",
  ],
  google: [
    "arbitrary.command",
    "secret.read",
    "google.calendar.write",
    "google.contacts.write",
    "google.files.write",
    "google.mail.send",
  ],
  microsoft: [
    "arbitrary.command",
    "secret.read",
    "microsoft.files.write",
    "microsoft.mail.send",
    "microsoft.sites.write",
  ],
  notion: [
    "arbitrary.command",
    "secret.read",
    "notion.comment.write",
    "notion.database.mutate",
    "notion.page.write",
  ],
  sentry: [
    "arbitrary.command",
    "secret.read",
    "sentry.autofix",
    "sentry.issue.mutate",
    "sentry.pull_request.create",
  ],
  supabase: [
    "arbitrary.command",
    "secret.read",
    "supabase.function.invoke",
    "supabase.migration.apply",
    "supabase.policy.write",
    "supabase.rows.read",
    "supabase.sql.execute",
  ],
};

export type ConnectorProviderV2 = (typeof CONNECTOR_PROVIDERS_V2)[number];
export type ConnectorLifecycleStateV2 =
  (typeof CONNECTOR_LIFECYCLE_STATES_V2)[number];
export type ConnectorErrorCodeV2 = (typeof CONNECTOR_ERROR_CODES_V2)[number];
export type ConnectorRecoveryActionV2 =
  (typeof CONNECTOR_RECOVERY_ACTIONS_V2)[number];
export type ConnectorTransportKindV2 =
  (typeof CONNECTOR_TRANSPORT_KINDS_V2)[number];
export type ConnectorAuthModeV2 = (typeof CONNECTOR_AUTH_MODES_V2)[number];
export type ConnectorDataClassV2 = (typeof CONNECTOR_DATA_CLASSES_V2)[number];
export type ConnectorDeniedCapabilityV2 =
  (typeof CONNECTOR_DENIED_CAPABILITIES_V2)[number];

export interface ConnectorLimitsV2 {
  readonly maxAttempts: number;
  readonly maxItemsPerRequest: number;
  readonly maxResponseBytes: number;
  readonly timeoutMs: number;
}

export interface ConnectorRetryPolicyV2 {
  readonly baseDelayMs: number;
  readonly maxAttempts: number;
  readonly retryableErrors: readonly ConnectorErrorCodeV2[];
}

export interface ConnectorManifestV2 {
  readonly authModes: readonly ConnectorAuthModeV2[];
  readonly contractVersion: typeof CONNECTOR_FABRIC_V2_CONTRACT_VERSION;
  readonly dataClasses: readonly ConnectorDataClassV2[];
  readonly deniedCapabilities: readonly ConnectorDeniedCapabilityV2[];
  readonly id: string;
  readonly limits: ConnectorLimitsV2;
  readonly manifestHash: string;
  readonly normalizerVersion: string;
  readonly provider: ConnectorProviderV2;
  readonly readMethods: readonly string[];
  readonly resourceKinds: readonly string[];
  readonly retryPolicy: ConnectorRetryPolicyV2;
  readonly reviewedAt: string;
  readonly transport: ConnectorTransportKindV2;
}

export interface AccountConnectionV2 {
  readonly authMode: ConnectorAuthModeV2;
  readonly checkedAt: string;
  readonly connectedAt?: string;
  readonly contractVersion: typeof CONNECTOR_FABRIC_V2_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly displayIdentity: string;
  readonly id: string;
  readonly manifestHash: string;
  readonly manifestId: string;
  readonly principal: PrincipalScopeV1;
  readonly provider: ConnectorProviderV2;
  readonly status: "connected" | "degraded" | "reconnect_required" | "revoked";
}

export interface ResourceOptionV2 {
  readonly connectionId: string;
  readonly contractVersion: typeof CONNECTOR_FABRIC_V2_CONTRACT_VERSION;
  readonly displayName: string;
  readonly id: string;
  readonly parentId?: string;
  readonly provider: ConnectorProviderV2;
  readonly resourceKind: string;
  readonly selectable: boolean;
  readonly unavailableReason?: string;
}

export interface ResourceGrantV2 {
  readonly capabilityMethods: readonly string[];
  readonly checkedAt: string;
  readonly classificationCeiling: DataClassification;
  readonly connectionId: string;
  readonly contractVersion: typeof CONNECTOR_FABRIC_V2_CONTRACT_VERSION;
  readonly displayName: string;
  readonly grantedAt: string;
  readonly id: string;
  readonly provider: ConnectorProviderV2;
  readonly providerResourceId: string;
  readonly resourceKind: string;
  readonly revokedAt?: string;
  readonly scope: CanonicalScopeV2;
  readonly status: "active" | "revoked";
}

export interface EvidenceGenerationOmissionV2 {
  readonly code:
    | "budget"
    | "binary"
    | "generated"
    | "permission"
    | "provider_unavailable"
    | "rate_limited"
    | "unsupported"
    | "vendor";
  readonly component: string;
  readonly safeMessage: string;
}

export interface EvidenceGenerationV2 {
  readonly completedAt: string;
  readonly componentIds: readonly string[];
  readonly connectionId: string;
  readonly contractVersion: typeof CONNECTOR_FABRIC_V2_CONTRACT_VERSION;
  readonly generation: number;
  readonly grantId: string;
  readonly id: string;
  readonly omissions: readonly EvidenceGenerationOmissionV2[];
  readonly scope: CanonicalScopeV2;
  readonly snapshotId: string;
  readonly startedAt: string;
  readonly status: "complete" | "complete_with_omissions";
}

export interface ConnectorErrorV2 {
  readonly code: ConnectorErrorCodeV2;
  readonly contractVersion: typeof CONNECTOR_FABRIC_V2_CONTRACT_VERSION;
  readonly correlationId?: string;
  readonly recoveryAction: ConnectorRecoveryActionV2;
  readonly retryAt?: string;
  readonly safeMessage: string;
}

export interface ConnectorHealthV2 {
  readonly checkedAt: string;
  readonly connectionId: string;
  readonly contractVersion: typeof CONNECTOR_FABRIC_V2_CONTRACT_VERSION;
  readonly error?: ConnectorErrorV2;
  readonly lastSuccessfulSyncAt?: string;
  readonly lifecycle: ConnectorLifecycleStateV2;
  readonly provider: ConnectorProviderV2;
  readonly resourceCount: number;
}

export interface OpenSourceResultV2 {
  readonly classification: DataClassification;
  readonly contractVersion: typeof CONNECTOR_FABRIC_V2_CONTRACT_VERSION;
  readonly displayTitle: string;
  readonly excerpt?: string;
  readonly lineEnd?: number;
  readonly lineStart?: number;
  readonly locatorId: string;
  readonly safeUrl?: string;
}

interface BaseConnectorRequestV2 {
  readonly contractVersion: typeof CONNECTOR_FABRIC_V2_CONTRACT_VERSION;
  readonly requestId: string;
}

export interface ConnectRequestV2 extends BaseConnectorRequestV2 {
  readonly idempotencyKey: string;
}

export interface ConnectionRequestV2 extends BaseConnectorRequestV2 {
  readonly connectionId: string;
}

export interface GrantResourceRequestV2 extends ConnectionRequestV2 {
  readonly classificationCeiling: DataClassification;
  readonly idempotencyKey: string;
  readonly resourceOptionId: string;
}

export interface SyncResourceRequestV2 extends ConnectionRequestV2 {
  readonly grantId: string;
  readonly idempotencyKey: string;
}

export interface RevokeRequestV2 extends ConnectionRequestV2 {
  readonly grantId?: string;
  readonly target: "account" | "grant";
}

export interface OpenSourceRequestV2 extends BaseConnectorRequestV2 {
  readonly locatorId: string;
}

export function assertConnectorManifestV2(
  value: unknown,
): asserts value is ConnectorManifestV2 {
  const record = requireRecord(value, "Connector manifest");
  assertExactKeys(
    record,
    [
      "authModes",
      "contractVersion",
      "dataClasses",
      "deniedCapabilities",
      "id",
      "limits",
      "manifestHash",
      "normalizerVersion",
      "provider",
      "readMethods",
      "resourceKinds",
      "retryPolicy",
      "reviewedAt",
      "transport",
    ],
    "Connector manifest",
  );
  assertVersion(record.contractVersion);
  assertIdentifier(record.id, "Connector manifest id");
  assertIdentifier(record.normalizerVersion, "Connector normalizer version");
  assertSha256(record.manifestHash, "Connector manifest hash");
  assertTimestamp(record.reviewedAt, "Connector manifest reviewedAt");
  assertEnum(record.provider, CONNECTOR_PROVIDERS_V2, "Connector provider");
  assertEnum(
    record.transport,
    CONNECTOR_TRANSPORT_KINDS_V2,
    "Connector transport",
  );
  assertEnumArray(
    record.authModes,
    CONNECTOR_AUTH_MODES_V2,
    "Connector auth modes",
  );
  assertEnumArray(
    record.dataClasses,
    CONNECTOR_DATA_CLASSES_V2,
    "Connector data classes",
  );
  assertEnumArray(
    record.deniedCapabilities,
    CONNECTOR_DENIED_CAPABILITIES_V2,
    "Connector denied capabilities",
  );
  assertPrefixedStringArray(
    record.readMethods,
    `${String(record.provider)}.`,
    "Connector read methods",
  );
  assertPrefixedStringArray(
    record.resourceKinds,
    `${String(record.provider)}.`,
    "Connector resource kinds",
  );
  assertConnectorLimits(record.limits);
  assertConnectorRetryPolicy(record.retryPolicy);
  const denied = new Set(record.deniedCapabilities as readonly string[]);
  for (const required of REQUIRED_PROVIDER_DENIES[
    record.provider as ConnectorProviderV2
  ]) {
    if (!denied.has(required)) {
      throw new TypeError(`Connector manifest must deny ${required}.`);
    }
  }
}

export function assertAccountConnectionV2(
  value: unknown,
): asserts value is AccountConnectionV2 {
  const record = requireRecord(value, "Account connection");
  assertExactKeys(
    record,
    [
      "authMode",
      "checkedAt",
      "connectedAt",
      "contractVersion",
      "createdAt",
      "displayIdentity",
      "id",
      "manifestHash",
      "manifestId",
      "principal",
      "provider",
      "status",
    ],
    "Account connection",
  );
  assertVersion(record.contractVersion);
  assertIdentifier(record.id, "Account connection id");
  assertIdentifier(record.manifestId, "Account connection manifest id");
  assertSha256(record.manifestHash, "Account connection manifest hash");
  assertPrincipalScopeV1(record.principal);
  assertEnum(record.provider, CONNECTOR_PROVIDERS_V2, "Account provider");
  assertEnum(record.authMode, CONNECTOR_AUTH_MODES_V2, "Account auth mode");
  assertEnum(
    record.status,
    ["connected", "degraded", "reconnect_required", "revoked"] as const,
    "Account connection status",
  );
  assertTimestamp(record.createdAt, "Account connection createdAt");
  assertTimestamp(record.checkedAt, "Account connection checkedAt");
  if (record.connectedAt !== undefined) {
    assertTimestamp(record.connectedAt, "Account connection connectedAt");
  }
  assertBoundedText(record.displayIdentity, "Account display identity", 240);
}

export function assertResourceOptionV2(
  value: unknown,
): asserts value is ResourceOptionV2 {
  const record = requireRecord(value, "Resource option");
  assertExactKeys(
    record,
    [
      "connectionId",
      "contractVersion",
      "displayName",
      "id",
      "parentId",
      "provider",
      "resourceKind",
      "selectable",
      "unavailableReason",
    ],
    "Resource option",
  );
  assertVersion(record.contractVersion);
  assertIdentifier(record.connectionId, "Resource option connection id");
  assertIdentifier(record.id, "Resource option id");
  if (record.parentId !== undefined) {
    assertIdentifier(record.parentId, "Resource option parent id");
  }
  assertEnum(
    record.provider,
    CONNECTOR_PROVIDERS_V2,
    "Resource option provider",
  );
  assertPrefixedValue(
    record.resourceKind,
    `${String(record.provider)}.`,
    "Resource option kind",
  );
  assertBoundedText(record.displayName, "Resource option display name", 240);
  if (typeof record.selectable !== "boolean") {
    throw new TypeError("Resource option selectable must be boolean.");
  }
  if (record.unavailableReason !== undefined) {
    assertBoundedText(
      record.unavailableReason,
      "Resource option unavailable reason",
      240,
    );
  }
  if (!record.selectable && record.unavailableReason === undefined) {
    throw new TypeError("Unavailable resource option requires a safe reason.");
  }
}

export function assertResourceGrantV2(
  value: unknown,
): asserts value is ResourceGrantV2 {
  const record = requireRecord(value, "Resource grant");
  assertExactKeys(
    record,
    [
      "capabilityMethods",
      "checkedAt",
      "classificationCeiling",
      "connectionId",
      "contractVersion",
      "displayName",
      "grantedAt",
      "id",
      "provider",
      "providerResourceId",
      "resourceKind",
      "revokedAt",
      "scope",
      "status",
    ],
    "Resource grant",
  );
  assertVersion(record.contractVersion);
  assertIdentifier(record.connectionId, "Resource grant connection id");
  assertIdentifier(record.id, "Resource grant id");
  assertEnum(
    record.provider,
    CONNECTOR_PROVIDERS_V2,
    "Resource grant provider",
  );
  assertCanonicalScopeV2(record.scope, "Resource grant scope");
  assertClassification(record.classificationCeiling);
  assertPrefixedValue(
    record.resourceKind,
    `${String(record.provider)}.`,
    "Resource grant kind",
  );
  assertPrefixedStringArray(
    record.capabilityMethods,
    `${String(record.provider)}.`,
    "Resource grant methods",
  );
  assertBoundedText(record.providerResourceId, "Provider resource id", 512);
  assertBoundedText(record.displayName, "Resource grant display name", 240);
  assertTimestamp(record.checkedAt, "Resource grant checkedAt");
  assertTimestamp(record.grantedAt, "Resource grant grantedAt");
  assertEnum(
    record.status,
    ["active", "revoked"] as const,
    "Resource grant status",
  );
  if (record.revokedAt !== undefined) {
    assertTimestamp(record.revokedAt, "Resource grant revokedAt");
  }
  if (record.status === "revoked" && record.revokedAt === undefined) {
    throw new TypeError("Revoked resource grant requires revokedAt.");
  }
  if (record.status === "active" && record.revokedAt !== undefined) {
    throw new TypeError("Active resource grant cannot contain revokedAt.");
  }
}

export function assertEvidenceGenerationV2(
  value: unknown,
): asserts value is EvidenceGenerationV2 {
  const record = requireRecord(value, "Evidence generation");
  assertExactKeys(
    record,
    [
      "completedAt",
      "componentIds",
      "connectionId",
      "contractVersion",
      "generation",
      "grantId",
      "id",
      "omissions",
      "scope",
      "snapshotId",
      "startedAt",
      "status",
    ],
    "Evidence generation",
  );
  assertVersion(record.contractVersion);
  for (const key of ["connectionId", "grantId", "id", "snapshotId"] as const) {
    assertIdentifier(record[key], `Evidence generation ${key}`);
  }
  assertCanonicalScopeV2(record.scope, "Evidence generation scope");
  assertPositiveInteger(record.generation, "Evidence generation number");
  assertTimestamp(record.startedAt, "Evidence generation startedAt");
  assertTimestamp(record.completedAt, "Evidence generation completedAt");
  assertEnum(
    record.status,
    ["complete", "complete_with_omissions"] as const,
    "Evidence generation status",
  );
  assertIdentifierArray(
    record.componentIds,
    "Evidence generation components",
    512,
  );
  if (!Array.isArray(record.omissions) || record.omissions.length > 512) {
    throw new TypeError("Evidence generation omissions are invalid.");
  }
  for (const omission of record.omissions) assertGenerationOmission(omission);
  if (record.status === "complete" && record.omissions.length > 0) {
    throw new TypeError(
      "Complete evidence generation cannot contain omissions.",
    );
  }
  if (
    record.status === "complete_with_omissions" &&
    record.omissions.length === 0
  ) {
    throw new TypeError("Omitted evidence generation requires an omission.");
  }
}

export function assertConnectorErrorV2(
  value: unknown,
): asserts value is ConnectorErrorV2 {
  const record = requireRecord(value, "Connector error");
  assertExactKeys(
    record,
    [
      "code",
      "contractVersion",
      "correlationId",
      "recoveryAction",
      "retryAt",
      "safeMessage",
    ],
    "Connector error",
  );
  assertVersion(record.contractVersion);
  assertEnum(record.code, CONNECTOR_ERROR_CODES_V2, "Connector error code");
  assertEnum(
    record.recoveryAction,
    CONNECTOR_RECOVERY_ACTIONS_V2,
    "Connector recovery action",
  );
  assertBoundedText(record.safeMessage, "Connector safe message", 240);
  if (record.correlationId !== undefined) {
    assertIdentifier(record.correlationId, "Connector error correlation id");
  }
  if (record.retryAt !== undefined) {
    assertTimestamp(record.retryAt, "Connector error retryAt");
  }
}

export function assertConnectorHealthV2(
  value: unknown,
): asserts value is ConnectorHealthV2 {
  const record = requireRecord(value, "Connector health");
  assertExactKeys(
    record,
    [
      "checkedAt",
      "connectionId",
      "contractVersion",
      "error",
      "lastSuccessfulSyncAt",
      "lifecycle",
      "provider",
      "resourceCount",
    ],
    "Connector health",
  );
  assertVersion(record.contractVersion);
  assertIdentifier(record.connectionId, "Connector health connection id");
  assertTimestamp(record.checkedAt, "Connector health checkedAt");
  assertEnum(
    record.provider,
    CONNECTOR_PROVIDERS_V2,
    "Connector health provider",
  );
  assertEnum(
    record.lifecycle,
    CONNECTOR_LIFECYCLE_STATES_V2,
    "Connector lifecycle",
  );
  if (
    typeof record.resourceCount !== "number" ||
    !Number.isSafeInteger(record.resourceCount) ||
    record.resourceCount < 0 ||
    record.resourceCount > 100_000
  ) {
    throw new TypeError("Connector health resource count is invalid.");
  }
  if (record.error !== undefined) assertConnectorErrorV2(record.error);
  if (record.lastSuccessfulSyncAt !== undefined) {
    assertTimestamp(record.lastSuccessfulSyncAt, "Connector health last sync");
  }
  if (record.lifecycle === "ready" && record.resourceCount === 0) {
    throw new TypeError("Ready connector requires an active resource.");
  }
}

export function assertOpenSourceResultV2(
  value: unknown,
): asserts value is OpenSourceResultV2 {
  const record = requireRecord(value, "Open source result");
  assertExactKeys(
    record,
    [
      "classification",
      "contractVersion",
      "displayTitle",
      "excerpt",
      "lineEnd",
      "lineStart",
      "locatorId",
      "safeUrl",
    ],
    "Open source result",
  );
  assertVersion(record.contractVersion);
  assertIdentifier(record.locatorId, "Open source locator id");
  assertClassification(record.classification);
  assertBoundedText(record.displayTitle, "Open source title", 240);
  if (record.excerpt !== undefined) {
    assertBoundedText(record.excerpt, "Open source excerpt", 64_000);
  }
  if (record.safeUrl !== undefined) assertSafeHttpsUrl(record.safeUrl);
  if (record.lineStart !== undefined) {
    assertPositiveInteger(record.lineStart, "Open source lineStart");
  }
  if (record.lineEnd !== undefined) {
    assertPositiveInteger(record.lineEnd, "Open source lineEnd");
  }
  if (
    typeof record.lineStart === "number" &&
    typeof record.lineEnd === "number" &&
    record.lineEnd < record.lineStart
  ) {
    throw new TypeError("Open source line range is invalid.");
  }
  if (record.excerpt === undefined && record.safeUrl === undefined) {
    throw new TypeError("Open source result requires an excerpt or safe URL.");
  }
}

export function assertConnectRequestV2(
  value: unknown,
): asserts value is ConnectRequestV2 {
  const record = requireRecord(value, "Connect request");
  assertExactKeys(
    record,
    ["contractVersion", "idempotencyKey", "requestId"],
    "Connect request",
  );
  assertBaseRequest(record);
  assertIdentifier(record.idempotencyKey, "Connect idempotency key");
}

export function assertConnectionRequestV2(
  value: unknown,
): asserts value is ConnectionRequestV2 {
  const record = requireRecord(value, "Connection request");
  assertExactKeys(
    record,
    ["connectionId", "contractVersion", "requestId"],
    "Connection request",
  );
  assertBaseRequest(record);
  assertIdentifier(record.connectionId, "Connection request connection id");
}

export function assertGrantResourceRequestV2(
  value: unknown,
): asserts value is GrantResourceRequestV2 {
  const record = requireRecord(value, "Grant resource request");
  assertExactKeys(
    record,
    [
      "classificationCeiling",
      "connectionId",
      "contractVersion",
      "idempotencyKey",
      "requestId",
      "resourceOptionId",
    ],
    "Grant resource request",
  );
  assertBaseRequest(record);
  assertIdentifier(record.connectionId, "Grant connection id");
  assertIdentifier(record.resourceOptionId, "Grant resource option id");
  assertIdentifier(record.idempotencyKey, "Grant idempotency key");
  assertClassification(record.classificationCeiling);
}

export function assertSyncResourceRequestV2(
  value: unknown,
): asserts value is SyncResourceRequestV2 {
  const record = requireRecord(value, "Sync resource request");
  assertExactKeys(
    record,
    [
      "connectionId",
      "contractVersion",
      "grantId",
      "idempotencyKey",
      "requestId",
    ],
    "Sync resource request",
  );
  assertBaseRequest(record);
  assertIdentifier(record.connectionId, "Sync connection id");
  assertIdentifier(record.grantId, "Sync grant id");
  assertIdentifier(record.idempotencyKey, "Sync idempotency key");
}

export function assertRevokeRequestV2(
  value: unknown,
): asserts value is RevokeRequestV2 {
  const record = requireRecord(value, "Revoke request");
  assertExactKeys(
    record,
    ["connectionId", "contractVersion", "grantId", "requestId", "target"],
    "Revoke request",
  );
  assertBaseRequest(record);
  assertIdentifier(record.connectionId, "Revoke connection id");
  assertEnum(record.target, ["account", "grant"] as const, "Revoke target");
  if (record.grantId !== undefined) {
    assertIdentifier(record.grantId, "Revoke grant id");
  }
  if (record.target === "grant" && record.grantId === undefined) {
    throw new TypeError("Grant revocation requires grantId.");
  }
  if (record.target === "account" && record.grantId !== undefined) {
    throw new TypeError("Account revocation cannot contain grantId.");
  }
}

export function assertOpenSourceRequestV2(
  value: unknown,
): asserts value is OpenSourceRequestV2 {
  const record = requireRecord(value, "Open source request");
  assertExactKeys(
    record,
    ["contractVersion", "locatorId", "requestId"],
    "Open source request",
  );
  assertBaseRequest(record);
  assertIdentifier(record.locatorId, "Open source locator id");
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${label} is required.`);
  return value;
}

function assertVersion(value: unknown): void {
  if (value !== CONNECTOR_FABRIC_V2_CONTRACT_VERSION) {
    throw new TypeError("Unsupported Connector Fabric contract.");
  }
}

function assertBaseRequest(record: Record<string, unknown>): void {
  assertVersion(record.contractVersion);
  assertIdentifier(record.requestId, "Connector request id");
}

function assertEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): asserts value is T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new TypeError(`${label} is unsupported.`);
  }
}

function assertEnumArray<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): asserts value is readonly T[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > 128 ||
    new Set(value).size !== value.length
  ) {
    throw new TypeError(`${label} are invalid.`);
  }
  for (const item of value) assertEnum(item, allowed, label);
}

function assertPrefixedStringArray(
  value: unknown,
  prefix: string,
  label: string,
): asserts value is readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > 128 ||
    new Set(value).size !== value.length
  ) {
    throw new TypeError(`${label} are invalid.`);
  }
  for (const item of value) assertPrefixedValue(item, prefix, label);
}

function assertPrefixedValue(
  value: unknown,
  prefix: string,
  label: string,
): void {
  if (
    typeof value !== "string" ||
    value.length > 128 ||
    !value.startsWith(prefix) ||
    !/^[a-z][a-z0-9_.-]+$/.test(value)
  ) {
    throw new TypeError(`${label} must use the provider namespace.`);
  }
}

function assertConnectorLimits(value: unknown): void {
  const record = requireRecord(value, "Connector limits");
  assertExactKeys(
    record,
    ["maxAttempts", "maxItemsPerRequest", "maxResponseBytes", "timeoutMs"],
    "Connector limits",
  );
  assertRange(record.maxAttempts, "Connector max attempts", 1, 4);
  assertRange(record.maxItemsPerRequest, "Connector max items", 1, 10_000);
  assertRange(
    record.maxResponseBytes,
    "Connector max response bytes",
    1,
    64_000_000,
  );
  assertRange(record.timeoutMs, "Connector timeout", 100, 120_000);
}

function assertConnectorRetryPolicy(value: unknown): void {
  const record = requireRecord(value, "Connector retry policy");
  assertExactKeys(
    record,
    ["baseDelayMs", "maxAttempts", "retryableErrors"],
    "Connector retry policy",
  );
  assertRange(record.baseDelayMs, "Connector retry base delay", 0, 60_000);
  assertRange(record.maxAttempts, "Connector retry attempts", 1, 4);
  assertEnumArray(
    record.retryableErrors,
    CONNECTOR_ERROR_CODES_V2,
    "Connector retry errors",
  );
  for (const code of record.retryableErrors as readonly ConnectorErrorCodeV2[]) {
    if (
      !(["unavailable", "rate_limited"] as const).includes(
        code as "unavailable" | "rate_limited",
      )
    ) {
      throw new TypeError(
        "Connector retry policy contains a non-retryable error.",
      );
    }
  }
}

function assertGenerationOmission(value: unknown): void {
  const record = requireRecord(value, "Evidence omission");
  assertExactKeys(
    record,
    ["code", "component", "safeMessage"],
    "Evidence omission",
  );
  assertEnum(
    record.code,
    [
      "budget",
      "binary",
      "generated",
      "permission",
      "provider_unavailable",
      "rate_limited",
      "unsupported",
      "vendor",
    ] as const,
    "Evidence omission code",
  );
  assertIdentifier(record.component, "Evidence omission component");
  assertBoundedText(record.safeMessage, "Evidence omission message", 240);
}

function assertIdentifierArray(
  value: unknown,
  label: string,
  maximum: number,
): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > maximum) {
    throw new TypeError(`${label} are invalid.`);
  }
  for (const item of value) assertIdentifier(item, label);
  if (new Set(value).size !== value.length) {
    throw new TypeError(`${label} must be unique.`);
  }
}

function assertClassification(
  value: unknown,
): asserts value is DataClassification {
  assertEnum(
    value,
    ["public", "internal", "confidential", "restricted"] as const,
    "Data classification",
  );
}

function assertBoundedText(
  value: unknown,
  label: string,
  maximum: number,
): void {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > maximum ||
    /\p{C}/u.test(value)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
}

function assertRange(
  value: unknown,
  label: string,
  minimum: number,
  maximum: number,
): void {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new TypeError(`${label} is out of range.`);
  }
}

function assertSafeHttpsUrl(value: unknown): void {
  if (typeof value !== "string" || value.length > 2_048) {
    throw new TypeError("Open source URL is invalid.");
  }
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    !url.hostname ||
    url.hostname === "localhost" ||
    url.hostname.endsWith(".localhost")
  ) {
    throw new TypeError("Open source URL must be safe HTTPS.");
  }
}
