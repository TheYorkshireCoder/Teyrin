import type { DataClassification } from "./memory.js";
import {
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertNonEmptyString,
  assertPositiveInteger,
  assertSha256,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

export const DEVELOPER_CONNECTION_V1_CONTRACT_VERSION = "2026-08-14.1" as const;
export const DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1 =
  "workspace_account" as const;

export const DEVELOPER_CONNECTION_PROVIDERS_V1 = [
  "cloudflare",
  "github",
  "microsoft",
  "notion",
  "sentry",
  "supabase",
] as const;
const PROVIDERS = DEVELOPER_CONNECTION_PROVIDERS_V1;
const AUTH_TYPES = [
  "api_token",
  "delegated_pkce",
  "oauth_browser",
  "oauth_device",
  "personal_token",
] as const;
const CONNECTION_STATUSES = [
  "connected",
  "degraded",
  "needs_reauthorisation",
  "not_configured",
  "rate_limited",
  "revoked",
] as const;
const GRANT_STATUSES = ["active", "revoked"] as const;
const PERMISSION_STATUSES = ["active", "expired", "revoked"] as const;
export const DEVELOPER_CONNECTION_RESOURCE_KINDS_V1 = [
  "cloudflare_account",
  "cloudflare_pages_project",
  "cloudflare_worker",
  "cloudflare_zone",
  "github_repository",
  "microsoft_drive",
  "microsoft_mail_folder",
  "notion_page_root",
  "sentry_project",
  "supabase_project",
] as const;
const RESOURCE_KINDS = DEVELOPER_CONNECTION_RESOURCE_KINDS_V1;
const RESOURCE_SELECTOR_KINDS = [
  "branch",
  "environment",
  "path",
  "ref",
] as const;
const DATA_CLASSES = [
  "configuration_metadata",
  "deployment_metadata",
  "issue_metadata",
  "repository_content",
  "runtime_summary",
  "schema_metadata",
  "source_content",
  "verification_metadata",
] as const;
const READ_METHODS = [
  "cloudflare.logs.summary",
  "cloudflare.pages.snapshot",
  "cloudflare.resources.read",
  "cloudflare.source_maps.read",
  "cloudflare.workers.snapshot",
  "github.checks.read",
  "github.issue.read",
  "github.pull_request.snapshot",
  "github.release.read",
  "github.repository.snapshot",
  "github.security.read",
  "microsoft.files.read",
  "microsoft.identity.read",
  "microsoft.mail.read",
  "microsoft.sites.read",
  "notion.page.fetch",
  "notion.search",
  "sentry.events.sample",
  "sentry.issues.read",
  "sentry.logs.summary",
  "sentry.profiles.summary",
  "sentry.releases.read",
  "sentry.traces.summary",
  "supabase.functions.snapshot",
  "supabase.logs.summary",
  "supabase.migrations.snapshot",
  "supabase.rls.snapshot",
  "supabase.schema.snapshot",
  "supabase.views.snapshot",
] as const;
const DENIED_CAPABILITIES = [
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
  "microsoft.files.write",
  "microsoft.mail.send",
  "microsoft.sites.write",
  "secret.read",
  "notion.comment.write",
  "notion.database.mutate",
  "notion.page.write",
  "sentry.autofix",
  "sentry.issue.mutate",
  "sentry.pull_request.create",
  "supabase.function.invoke",
  "supabase.migration.apply",
  "supabase.policy.write",
  "supabase.rows.read",
  "supabase.sql.execute",
] as const;

const REQUIRED_DENIES: Record<
  DeveloperConnectionProviderV1,
  readonly DeniedDeveloperCapabilityV1[]
> = {
  cloudflare: [
    "arbitrary.command",
    "cloudflare.deploy",
    "cloudflare.dns.write",
    "cloudflare.secret.read",
    "cloudflare.storage.write",
    "secret.read",
  ],
  github: [
    "arbitrary.command",
    "github.branch.write",
    "github.comment.write",
    "github.merge",
    "github.push",
    "github.workflow.dispatch",
    "secret.read",
  ],
  microsoft: [
    "arbitrary.command",
    "microsoft.files.write",
    "microsoft.mail.send",
    "microsoft.sites.write",
    "secret.read",
  ],
  notion: [
    "arbitrary.command",
    "notion.comment.write",
    "notion.database.mutate",
    "notion.page.write",
    "secret.read",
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

export type DeveloperConnectionProviderV1 = (typeof PROVIDERS)[number];
export type DeveloperConnectionAuthTypeV1 = (typeof AUTH_TYPES)[number];
export type DeveloperConnectionStatusV1 = (typeof CONNECTION_STATUSES)[number];
export type DeveloperResourceKindV1 = (typeof RESOURCE_KINDS)[number];
export type DeveloperResourceSelectorKindV1 =
  (typeof RESOURCE_SELECTOR_KINDS)[number];
export type DeveloperDataClassV1 = (typeof DATA_CLASSES)[number];
export type DeveloperReadMethodV1 = (typeof READ_METHODS)[number];
export type DeniedDeveloperCapabilityV1 = (typeof DENIED_CAPABILITIES)[number];

export interface GitHubConnectionLifecyclePolicyV1 {
  readonly mayAttemptDiscovery: boolean;
  readonly mayBeReauthorised: boolean;
  readonly mayResolveReadAuthority: boolean;
}

/**
 * Canonical GitHub lifecycle policy. Repairable health labels describe the
 * last observed provider condition; they are not revocation decisions.
 * Revocation is the persistent hard deny.
 */
export const GITHUB_CONNECTION_LIFECYCLE_POLICY_V1 = {
  connected: {
    mayAttemptDiscovery: true,
    mayBeReauthorised: true,
    mayResolveReadAuthority: true,
  },
  degraded: {
    mayAttemptDiscovery: true,
    mayBeReauthorised: true,
    mayResolveReadAuthority: true,
  },
  needs_reauthorisation: {
    mayAttemptDiscovery: true,
    mayBeReauthorised: true,
    mayResolveReadAuthority: true,
  },
  not_configured: {
    mayAttemptDiscovery: false,
    mayBeReauthorised: false,
    mayResolveReadAuthority: false,
  },
  rate_limited: {
    mayAttemptDiscovery: true,
    mayBeReauthorised: true,
    mayResolveReadAuthority: true,
  },
  revoked: {
    mayAttemptDiscovery: false,
    mayBeReauthorised: false,
    mayResolveReadAuthority: false,
  },
} as const satisfies Readonly<
  Record<DeveloperConnectionStatusV1, GitHubConnectionLifecyclePolicyV1>
>;

export function githubConnectionMayAttemptDiscoveryV1(
  status: DeveloperConnectionStatusV1,
): boolean {
  return GITHUB_CONNECTION_LIFECYCLE_POLICY_V1[status].mayAttemptDiscovery;
}

export function githubConnectionMayResolveReadAuthorityV1(
  status: DeveloperConnectionStatusV1,
): boolean {
  return GITHUB_CONNECTION_LIFECYCLE_POLICY_V1[status].mayResolveReadAuthority;
}

export function githubConnectionMayBeReauthorisedV1(
  status: DeveloperConnectionStatusV1,
): boolean {
  return GITHUB_CONNECTION_LIFECYCLE_POLICY_V1[status].mayBeReauthorised;
}

export interface ConnectionCapabilityLimitsV1 {
  readonly maxItemsPerRequest: number;
  readonly maxResponseBytes: number;
  readonly timeoutMs: number;
}

export interface ConnectionCapabilityManifestV1 {
  readonly allowedMethods: readonly DeveloperReadMethodV1[];
  readonly contractVersion: typeof DEVELOPER_CONNECTION_V1_CONTRACT_VERSION;
  readonly dataClasses: readonly DeveloperDataClassV1[];
  readonly deniedCapabilities: readonly DeniedDeveloperCapabilityV1[];
  readonly id: string;
  readonly limits: ConnectionCapabilityLimitsV1;
  readonly manifestHash: string;
  readonly provider: DeveloperConnectionProviderV1;
  readonly resourceKinds: readonly DeveloperResourceKindV1[];
  readonly reviewedAt: string;
}

export interface ConnectionProfileV1 {
  readonly authType: DeveloperConnectionAuthTypeV1;
  readonly capabilityManifestHash: string;
  readonly capabilityManifestId: string;
  readonly checkedAt: string;
  readonly connectedAt?: string;
  readonly contractVersion: typeof DEVELOPER_CONNECTION_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly displayIdentity: string;
  readonly id: string;
  readonly provider: DeveloperConnectionProviderV1;
  /** Stable provider-owned account id. Optional only for legacy stored rows. */
  readonly providerPrincipalId?: string;
  readonly scope: CanonicalScopeV2;
  readonly status: DeveloperConnectionStatusV1;
}

export interface DeveloperResourceSelectorV1 {
  readonly kind: DeveloperResourceSelectorKindV1;
  readonly value: string;
}

export interface ResourceGrantV1 {
  readonly capabilityMethods: readonly DeveloperReadMethodV1[];
  readonly checkedAt: string;
  readonly classificationCeiling: DataClassification;
  readonly connectionId: string;
  readonly contractVersion: typeof DEVELOPER_CONNECTION_V1_CONTRACT_VERSION;
  readonly displayName: string;
  readonly grantedAt: string;
  readonly id: string;
  readonly provider: DeveloperConnectionProviderV1;
  readonly providerParentResourceId?: string;
  readonly providerResourceId: string;
  readonly resourceKind: DeveloperResourceKindV1;
  readonly revokedAt?: string;
  readonly scope: CanonicalScopeV2;
  readonly selectors: readonly DeveloperResourceSelectorV1[];
  readonly status: (typeof GRANT_STATUSES)[number];
}

export interface ConnectorPermissionSnapshotV1 {
  readonly checkedAt: string;
  readonly connectionId: string;
  readonly contractVersion: typeof DEVELOPER_CONNECTION_V1_CONTRACT_VERSION;
  readonly expiresAt?: string;
  readonly hash: string;
  readonly providerPermissions: readonly string[];
  readonly providerPrincipalId: string;
  readonly resourceGrantId: string;
  readonly status: (typeof PERMISSION_STATUSES)[number];
}

export interface DeveloperConnectorHealthV1 {
  readonly checkedAt: string;
  readonly connectionId: string;
  readonly contractVersion: typeof DEVELOPER_CONNECTION_V1_CONTRACT_VERSION;
  readonly errorCode?:
    | "access_denied"
    | "configuration"
    | "consent_required"
    | "invalid_provider_response"
    | "provider_unavailable"
    | "rate_limited"
    | "token_expired";
  readonly lastSuccessfulSyncAt?: string;
  readonly retryAt?: string;
  readonly status: DeveloperConnectionStatusV1;
}

export interface DeveloperConnectorSyncCursorV1 {
  readonly connectionId: string;
  readonly contractVersion: typeof DEVELOPER_CONNECTION_V1_CONTRACT_VERSION;
  readonly cursorRef: string;
  readonly generation: number;
  readonly id: string;
  readonly resourceGrantId: string;
  readonly scope: CanonicalScopeV2;
  readonly snapshotId?: string;
  readonly updatedAt: string;
}

export function assertConnectionCapabilityManifestV1(
  value: unknown,
): asserts value is ConnectionCapabilityManifestV1 {
  if (!isRecord(value)) throw new TypeError("Capability manifest is required.");
  assertExactKeys(
    value,
    [
      "allowedMethods",
      "contractVersion",
      "dataClasses",
      "deniedCapabilities",
      "id",
      "limits",
      "manifestHash",
      "provider",
      "resourceKinds",
      "reviewedAt",
    ],
    "Capability manifest",
  );
  assertContractVersion(value.contractVersion, "Capability manifest");
  assertIdentifier(value.id, "Capability manifest id");
  assertProvider(value.provider);
  assertSha256(value.manifestHash, "Capability manifest hash");
  assertTimestamp(value.reviewedAt, "Capability manifest reviewedAt");
  assertEnumArray(
    value.allowedMethods,
    READ_METHODS,
    "Capability manifest allowedMethods",
    1,
  );
  assertEnumArray(
    value.dataClasses,
    DATA_CLASSES,
    "Capability manifest dataClasses",
    1,
  );
  assertEnumArray(
    value.deniedCapabilities,
    DENIED_CAPABILITIES,
    "Capability manifest deniedCapabilities",
    1,
  );
  assertEnumArray(
    value.resourceKinds,
    RESOURCE_KINDS,
    "Capability manifest resourceKinds",
    1,
  );
  assertCapabilityLimits(value.limits);
  const provider = value.provider as DeveloperConnectionProviderV1;
  for (const method of value.allowedMethods as readonly string[]) {
    if (!method.startsWith(`${provider}.`)) {
      throw new TypeError("Capability method does not match its provider.");
    }
  }
  const denied = new Set(value.deniedCapabilities as readonly string[]);
  for (const required of REQUIRED_DENIES[provider]) {
    if (!denied.has(required)) {
      throw new TypeError(
        `Capability manifest must explicitly deny ${required}.`,
      );
    }
  }
}

export function assertConnectionProfileV1(
  value: unknown,
): asserts value is ConnectionProfileV1 {
  if (!isRecord(value)) throw new TypeError("Connection profile is required.");
  assertExactKeys(
    value,
    [
      "authType",
      "capabilityManifestHash",
      "capabilityManifestId",
      "checkedAt",
      "connectedAt",
      "contractVersion",
      "createdAt",
      "displayIdentity",
      "id",
      "provider",
      "providerPrincipalId",
      "scope",
      "status",
    ],
    "Connection profile",
  );
  assertContractVersion(value.contractVersion, "Connection profile");
  assertIdentifier(value.id, "Connection profile id");
  assertIdentifier(value.capabilityManifestId, "Connection manifest id");
  assertSha256(value.capabilityManifestHash, "Connection manifest hash");
  assertProvider(value.provider);
  if (value.providerPrincipalId !== undefined) {
    assertOpaqueProviderId(
      value.providerPrincipalId,
      "Connection provider principal id",
    );
    if (
      value.provider === "github" &&
      !/^[1-9][0-9]{0,19}$/u.test(value.providerPrincipalId as string)
    ) {
      throw new TypeError(
        "GitHub connection provider principal id must be a positive decimal id.",
      );
    }
  }
  assertEnum(value.authType, AUTH_TYPES, "Connection authType");
  assertEnum(value.status, CONNECTION_STATUSES, "Connection status");
  assertCanonicalScopeV2(value.scope, "Connection scope");
  assertTimestamp(value.createdAt, "Connection createdAt");
  assertTimestamp(value.checkedAt, "Connection checkedAt");
  if (value.connectedAt !== undefined) {
    assertTimestamp(value.connectedAt, "Connection connectedAt");
  }
  assertBoundedText(value.displayIdentity, "Connection display identity", 240);
  assertAuthAllowedForProvider(
    value.provider as DeveloperConnectionProviderV1,
    value.authType as DeveloperConnectionAuthTypeV1,
  );
}

export function assertResourceGrantV1(
  value: unknown,
): asserts value is ResourceGrantV1 {
  if (!isRecord(value)) throw new TypeError("Resource grant is required.");
  assertExactKeys(
    value,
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
      "providerParentResourceId",
      "providerResourceId",
      "resourceKind",
      "revokedAt",
      "scope",
      "selectors",
      "status",
    ],
    "Resource grant",
  );
  assertContractVersion(value.contractVersion, "Resource grant");
  for (const key of ["connectionId", "id"] as const) {
    assertIdentifier(value[key], `Resource grant ${key}`);
  }
  assertProvider(value.provider);
  assertEnum(value.resourceKind, RESOURCE_KINDS, "Resource grant kind");
  assertEnum(value.status, GRANT_STATUSES, "Resource grant status");
  assertClassification(value.classificationCeiling);
  assertCanonicalScopeV2(value.scope, "Resource grant scope");
  assertTimestamp(value.grantedAt, "Resource grant grantedAt");
  assertTimestamp(value.checkedAt, "Resource grant checkedAt");
  if (value.revokedAt !== undefined) {
    assertTimestamp(value.revokedAt, "Resource grant revokedAt");
  }
  if (value.status === "revoked" && value.revokedAt === undefined) {
    throw new TypeError("Revoked resource grant requires revokedAt.");
  }
  if (value.status === "active" && value.revokedAt !== undefined) {
    throw new TypeError("Active resource grant cannot have revokedAt.");
  }
  assertBoundedText(value.displayName, "Resource grant displayName", 240);
  assertOpaqueProviderId(value.providerResourceId, "Provider resource id");
  if (value.providerParentResourceId !== undefined) {
    assertOpaqueProviderId(
      value.providerParentResourceId,
      "Provider parent resource id",
    );
  }
  assertEnumArray(
    value.capabilityMethods,
    READ_METHODS,
    "Resource grant capabilityMethods",
    1,
  );
  if (!Array.isArray(value.selectors) || value.selectors.length > 64) {
    throw new TypeError("Resource grant selectors are invalid.");
  }
  for (const selector of value.selectors) assertResourceSelector(selector);
  const provider = value.provider as DeveloperConnectionProviderV1;
  for (const method of value.capabilityMethods as readonly string[]) {
    if (!method.startsWith(`${provider}.`)) {
      throw new TypeError("Resource grant method does not match its provider.");
    }
  }
  if (!String(value.resourceKind).startsWith(`${provider}_`)) {
    throw new TypeError("Resource grant kind does not match its provider.");
  }
}

export function assertConnectorPermissionSnapshotV1(
  value: unknown,
): asserts value is ConnectorPermissionSnapshotV1 {
  if (!isRecord(value)) throw new TypeError("Permission snapshot is required.");
  assertExactKeys(
    value,
    [
      "checkedAt",
      "connectionId",
      "contractVersion",
      "expiresAt",
      "hash",
      "providerPermissions",
      "providerPrincipalId",
      "resourceGrantId",
      "status",
    ],
    "Permission snapshot",
  );
  assertContractVersion(value.contractVersion, "Permission snapshot");
  for (const key of ["connectionId", "resourceGrantId"] as const) {
    assertIdentifier(value[key], `Permission snapshot ${key}`);
  }
  assertOpaqueProviderId(
    value.providerPrincipalId,
    "Permission provider principal id",
  );
  assertSha256(value.hash, "Permission snapshot hash");
  assertTimestamp(value.checkedAt, "Permission snapshot checkedAt");
  if (value.expiresAt !== undefined) {
    assertTimestamp(value.expiresAt, "Permission snapshot expiresAt");
  }
  assertEnum(value.status, PERMISSION_STATUSES, "Permission snapshot status");
  assertBoundedStringArray(
    value.providerPermissions,
    "Permission snapshot permissions",
    128,
    128,
  );
}

export function assertDeveloperConnectorHealthV1(
  value: unknown,
): asserts value is DeveloperConnectorHealthV1 {
  if (!isRecord(value)) throw new TypeError("Connector health is required.");
  assertExactKeys(
    value,
    [
      "checkedAt",
      "connectionId",
      "contractVersion",
      "errorCode",
      "lastSuccessfulSyncAt",
      "retryAt",
      "status",
    ],
    "Connector health",
  );
  assertContractVersion(value.contractVersion, "Connector health");
  assertIdentifier(value.connectionId, "Connector health connectionId");
  assertTimestamp(value.checkedAt, "Connector health checkedAt");
  if (value.lastSuccessfulSyncAt !== undefined) {
    assertTimestamp(value.lastSuccessfulSyncAt, "Connector last sync");
  }
  if (value.retryAt !== undefined) {
    assertTimestamp(value.retryAt, "Connector retryAt");
  }
  assertEnum(value.status, CONNECTION_STATUSES, "Connector health status");
  if (
    value.errorCode !== undefined &&
    ![
      "access_denied",
      "configuration",
      "consent_required",
      "invalid_provider_response",
      "provider_unavailable",
      "rate_limited",
      "token_expired",
    ].includes(String(value.errorCode))
  ) {
    throw new TypeError("Connector health error code is unsupported.");
  }
}

export function assertDeveloperConnectorSyncCursorV1(
  value: unknown,
): asserts value is DeveloperConnectorSyncCursorV1 {
  if (!isRecord(value)) throw new TypeError("Connector cursor is required.");
  assertExactKeys(
    value,
    [
      "connectionId",
      "contractVersion",
      "cursorRef",
      "generation",
      "id",
      "resourceGrantId",
      "scope",
      "snapshotId",
      "updatedAt",
    ],
    "Connector cursor",
  );
  assertContractVersion(value.contractVersion, "Connector cursor");
  for (const key of [
    "connectionId",
    "cursorRef",
    "id",
    "resourceGrantId",
  ] as const) {
    assertIdentifier(value[key], `Connector cursor ${key}`);
  }
  if (value.snapshotId !== undefined) {
    assertIdentifier(value.snapshotId, "Connector cursor snapshotId");
  }
  assertPositiveInteger(value.generation, "Connector cursor generation");
  assertTimestamp(value.updatedAt, "Connector cursor updatedAt");
  assertCanonicalScopeV2(value.scope, "Connector cursor scope");
}

export function assertResourceGrantAgainstManifestV1(
  grant: ResourceGrantV1,
  profile: ConnectionProfileV1,
  manifest: ConnectionCapabilityManifestV1,
  expectedScope: CanonicalScopeV2,
): void {
  assertConnectionProfileV1(profile);
  assertConnectionCapabilityManifestV1(manifest);
  assertResourceGrantV1(grant);
  assertConnectionAuthorityScope(profile, expectedScope);
  assertSameScope(grant.scope, expectedScope, "Resource grant");
  if (
    grant.connectionId !== profile.id ||
    grant.provider !== profile.provider ||
    manifest.id !== profile.capabilityManifestId ||
    manifest.manifestHash !== profile.capabilityManifestHash ||
    manifest.provider !== profile.provider
  ) {
    throw new TypeError("Connection, manifest and grant lineage do not match.");
  }
  const allowedMethods = new Set(manifest.allowedMethods);
  for (const method of grant.capabilityMethods) {
    if (!allowedMethods.has(method)) {
      throw new TypeError("Resource grant exceeds the capability manifest.");
    }
  }
  if (!manifest.resourceKinds.includes(grant.resourceKind)) {
    throw new TypeError("Resource grant kind exceeds the capability manifest.");
  }
}

function assertCapabilityLimits(value: unknown): void {
  if (!isRecord(value)) throw new TypeError("Capability limits are required.");
  assertExactKeys(
    value,
    ["maxItemsPerRequest", "maxResponseBytes", "timeoutMs"],
    "Capability limits",
  );
  assertRange(value.maxItemsPerRequest, "Capability max items", 1, 10_000);
  assertRange(value.maxResponseBytes, "Capability max bytes", 1, 64_000_000);
  assertRange(value.timeoutMs, "Capability timeout", 1, 120_000);
}

function assertResourceSelector(value: unknown): void {
  if (!isRecord(value)) throw new TypeError("Resource selector is required.");
  assertExactKeys(value, ["kind", "value"], "Resource selector");
  assertEnum(value.kind, RESOURCE_SELECTOR_KINDS, "Resource selector kind");
  assertBoundedText(value.value, "Resource selector value", 1_024);
  if (/\p{C}/u.test(value.value as string)) {
    throw new TypeError("Resource selector contains control characters.");
  }
  if (value.kind === "path") {
    const path = value.value as string;
    const segments = path.split("/");
    if (
      path.startsWith("/") ||
      path.includes("\\") ||
      /%2f|%5c/iu.test(path) ||
      segments.some(
        (segment) => !segment || segment === "." || segment === "..",
      )
    ) {
      throw new TypeError("Resource path selector is not canonical.");
    }
  }
}

function assertProvider(
  value: unknown,
): asserts value is DeveloperConnectionProviderV1 {
  assertEnum(value, PROVIDERS, "Connection provider");
}

function assertAuthAllowedForProvider(
  provider: DeveloperConnectionProviderV1,
  authType: DeveloperConnectionAuthTypeV1,
): void {
  const allowed: Record<
    DeveloperConnectionProviderV1,
    readonly DeveloperConnectionAuthTypeV1[]
  > = {
    cloudflare: ["api_token"],
    github: ["oauth_device", "personal_token"],
    microsoft: ["delegated_pkce"],
    notion: ["delegated_pkce"],
    sentry: ["personal_token"],
    supabase: ["oauth_browser", "personal_token"],
  };
  if (!allowed[provider].includes(authType)) {
    throw new TypeError("Connection authentication does not match provider.");
  }
}

function assertContractVersion(value: unknown, label: string): void {
  if (value !== DEVELOPER_CONNECTION_V1_CONTRACT_VERSION) {
    throw new TypeError(`Unsupported ${label} contract.`);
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
  minimum: number,
): asserts value is readonly T[] {
  if (
    !Array.isArray(value) ||
    value.length < minimum ||
    value.length > 128 ||
    new Set(value).size !== value.length
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  for (const entry of value) assertEnum(entry, allowed, label);
}

function assertBoundedStringArray(
  value: unknown,
  label: string,
  maximumItems: number,
  maximumLength: number,
): asserts value is readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length > maximumItems ||
    new Set(value).size !== value.length
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  for (const entry of value) assertBoundedText(entry, label, maximumLength);
}

function assertOpaqueProviderId(value: unknown, label: string): void {
  assertBoundedText(value, label, 2_048);
  if (/\p{C}/u.test(value as string)) {
    throw new TypeError(`${label} contains control characters.`);
  }
}

function assertBoundedText(
  value: unknown,
  label: string,
  maximumLength: number,
): void {
  assertNonEmptyString(value, label);
  if ((value as string).length > maximumLength) {
    throw new TypeError(`${label} exceeds its bounded limit.`);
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
    throw new TypeError(`${label} is outside the approved range.`);
  }
}

function assertSameScope(
  actual: CanonicalScopeV2,
  expected: CanonicalScopeV2,
  label: string,
): void {
  for (const key of ["tenantId", "userId", "workspaceId"] as const) {
    if (actual[key] !== expected[key]) {
      throw new TypeError(`${label} does not match authenticated scope.`);
    }
  }
}

function assertConnectionAuthorityScope(
  profile: ConnectionProfileV1,
  expectedWorkspaceScope: CanonicalScopeV2,
): void {
  if (profile.provider !== "github") {
    assertSameScope(
      profile.scope,
      expectedWorkspaceScope,
      "Connection profile",
    );
    return;
  }
  if (
    profile.scope.tenantId !== expectedWorkspaceScope.tenantId ||
    profile.scope.userId !== expectedWorkspaceScope.userId ||
    profile.scope.workspaceId !== DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1
  ) {
    throw new TypeError(
      "Connection profile does not match authenticated account scope.",
    );
  }
}
