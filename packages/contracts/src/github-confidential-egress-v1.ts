import { assertCanonicalScopeV2, type CanonicalScopeV2 } from "./v2.js";

export const GITHUB_CONFIDENTIAL_EGRESS_CONSENT_V1_CONTRACT_VERSION =
  "2026-08-22.1" as const;

export const GITHUB_CONFIDENTIAL_EGRESS_POLICY_VERSION_V1 =
  "github-private-review-confidential-egress/2026-08-22" as const;

export const GITHUB_REPOSITORY_GRANT_HEALTH_V1_CONTRACT_VERSION =
  "2026-08-22.1" as const;

export const GITHUB_CONNECTION_RECONCILIATION_V1_CONTRACT_VERSION =
  "2026-08-22.1" as const;

export const GITHUB_CONNECTION_RECONCILIATION_PHASES_V1 = [
  "planned",
  "credential_ready",
  "authority_committed",
  "projection_repaired",
  "evidence_replaced",
  "cleanup_pending",
  "complete",
] as const;

export type GitHubConnectionReconciliationPhaseV1 =
  (typeof GITHUB_CONNECTION_RECONCILIATION_PHASES_V1)[number];

export interface ConfidentialRepositoryEgressConsentV1 {
  readonly classification: "confidential";
  readonly contractVersion: typeof GITHUB_CONFIDENTIAL_EGRESS_CONSENT_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly destinationModel: string;
  readonly destinationProfileDigest: string;
  readonly destinationProfileId: string;
  readonly destinationProviderId: string;
  readonly id: string;
  readonly policyVersion: typeof GITHUB_CONFIDENTIAL_EGRESS_POLICY_VERSION_V1;
  readonly purpose: "github_repository_review";
  readonly resourceGrantId: string;
  readonly revokedAt?: string;
  readonly scope: CanonicalScopeV2;
  readonly sourceConnectionId: string;
  readonly sourceProvider: "github";
  readonly sourceProviderPrincipalId: string;
  readonly status: "active" | "revoked";
}

export type GitHubRepositoryGrantHealthErrorCodeV1 =
  | "access_denied"
  | "permission_expired"
  | "projection_missing"
  | "provider_unavailable"
  | "rate_limited"
  | "snapshot_incomplete"
  | "sync_failed";

export interface GitHubRepositoryGrantHealthV1 {
  readonly checkedAt: string;
  readonly connectionId: string;
  readonly contractVersion: typeof GITHUB_REPOSITORY_GRANT_HEALTH_V1_CONTRACT_VERSION;
  readonly errorCode?: GitHubRepositoryGrantHealthErrorCodeV1;
  readonly lastSuccessfulSyncAt?: string;
  readonly resourceGrantId: string;
  readonly retryAt?: string;
  readonly status: "ready" | "degraded" | "revoked";
}

export interface GitHubConnectionReconciliationJournalEntryV1 {
  readonly canonicalConnectionId: string;
  readonly connectionIds: readonly string[];
  readonly contractVersion: typeof GITHUB_CONNECTION_RECONCILIATION_V1_CONTRACT_VERSION;
  readonly entryHash: string;
  readonly journalId: string;
  readonly occurredAt: string;
  readonly phase: GitHubConnectionReconciliationPhaseV1;
  readonly previousEntryHash?: string;
  readonly provider: "github";
  readonly providerPrincipalId: string;
  readonly scope: CanonicalScopeV2;
}

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const MODEL_SLUG_PATTERN =
  /^(?:[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}|~[A-Za-z0-9][A-Za-z0-9._:/-]{0,158})$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const GITHUB_PRINCIPAL_PATTERN = /^[1-9][0-9]{0,19}$/u;

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function assertKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new TypeError(`${label} contains unknown key ${key}.`);
    }
  }
  for (const key of required) {
    if (!(key in value)) {
      throw new TypeError(`${label}.${key} is required.`);
    }
  }
}

function assertIdentifier(
  value: unknown,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !IDENTIFIER_PATTERN.test(value)) {
    throw new TypeError(`${label} must be a canonical identifier.`);
  }
}

function assertModelSlug(
  value: unknown,
  label: string,
): asserts value is string {
  if (
    typeof value !== "string" ||
    !MODEL_SLUG_PATTERN.test(value) ||
    value.includes("..") ||
    value.includes("//")
  ) {
    throw new TypeError(`${label} must be a safe model slug.`);
  }
}

function assertTimestamp(
  value: unknown,
  label: string,
): asserts value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value) ||
    Number.isNaN(Date.parse(value))
  ) {
    throw new TypeError(`${label} must be an ISO-8601 UTC timestamp.`);
  }
}

function assertSha256(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    throw new TypeError(`${label} must be a lowercase SHA-256 digest.`);
  }
}

function assertGitHubPrincipal(
  value: unknown,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !GITHUB_PRINCIPAL_PATTERN.test(value)) {
    throw new TypeError(
      `${label} must be a stable numeric GitHub principal ID.`,
    );
  }
}

export function assertConfidentialRepositoryEgressConsentV1(
  value: unknown,
): asserts value is ConfidentialRepositoryEgressConsentV1 {
  const record = requireRecord(value, "ConfidentialRepositoryEgressConsentV1");
  assertKeys(
    record,
    [
      "classification",
      "contractVersion",
      "createdAt",
      "destinationModel",
      "destinationProfileDigest",
      "destinationProfileId",
      "destinationProviderId",
      "id",
      "policyVersion",
      "purpose",
      "resourceGrantId",
      "scope",
      "sourceConnectionId",
      "sourceProvider",
      "sourceProviderPrincipalId",
      "status",
    ],
    ["revokedAt"],
    "ConfidentialRepositoryEgressConsentV1",
  );
  if (
    record.contractVersion !==
    GITHUB_CONFIDENTIAL_EGRESS_CONSENT_V1_CONTRACT_VERSION
  ) {
    throw new TypeError(
      "Unsupported confidential repository egress consent contract version.",
    );
  }
  if (record.policyVersion !== GITHUB_CONFIDENTIAL_EGRESS_POLICY_VERSION_V1) {
    throw new TypeError(
      "Unsupported confidential repository egress policy version.",
    );
  }
  if (record.sourceProvider !== "github") {
    throw new TypeError(
      "Confidential repository egress sourceProvider must be github.",
    );
  }
  if (record.classification !== "confidential") {
    throw new TypeError(
      "Confidential repository egress classification must be confidential.",
    );
  }
  if (record.purpose !== "github_repository_review") {
    throw new TypeError("Unsupported confidential repository egress purpose.");
  }
  if (record.status !== "active" && record.status !== "revoked") {
    throw new TypeError("Confidential repository egress status is invalid.");
  }
  assertIdentifier(record.id, "ConfidentialRepositoryEgressConsentV1.id");
  assertIdentifier(
    record.sourceConnectionId,
    "ConfidentialRepositoryEgressConsentV1.sourceConnectionId",
  );
  assertIdentifier(
    record.resourceGrantId,
    "ConfidentialRepositoryEgressConsentV1.resourceGrantId",
  );
  assertIdentifier(
    record.destinationProviderId,
    "ConfidentialRepositoryEgressConsentV1.destinationProviderId",
  );
  assertIdentifier(
    record.destinationProfileId,
    "ConfidentialRepositoryEgressConsentV1.destinationProfileId",
  );
  assertModelSlug(
    record.destinationModel,
    "ConfidentialRepositoryEgressConsentV1.destinationModel",
  );
  assertGitHubPrincipal(
    record.sourceProviderPrincipalId,
    "ConfidentialRepositoryEgressConsentV1.sourceProviderPrincipalId",
  );
  assertSha256(
    record.destinationProfileDigest,
    "ConfidentialRepositoryEgressConsentV1.destinationProfileDigest",
  );
  assertTimestamp(
    record.createdAt,
    "ConfidentialRepositoryEgressConsentV1.createdAt",
  );
  assertCanonicalScopeV2(record.scope);
  if (record.status === "revoked") {
    assertTimestamp(
      record.revokedAt,
      "ConfidentialRepositoryEgressConsentV1.revokedAt",
    );
  } else if (record.revokedAt !== undefined) {
    throw new TypeError(
      "Active confidential repository egress consent cannot have revokedAt.",
    );
  }
}

export function assertGitHubRepositoryGrantHealthV1(
  value: unknown,
): asserts value is GitHubRepositoryGrantHealthV1 {
  const record = requireRecord(value, "GitHubRepositoryGrantHealthV1");
  assertKeys(
    record,
    [
      "checkedAt",
      "connectionId",
      "contractVersion",
      "resourceGrantId",
      "status",
    ],
    ["errorCode", "lastSuccessfulSyncAt", "retryAt"],
    "GitHubRepositoryGrantHealthV1",
  );
  if (
    record.contractVersion !==
    GITHUB_REPOSITORY_GRANT_HEALTH_V1_CONTRACT_VERSION
  ) {
    throw new TypeError(
      "Unsupported GitHub repository grant health contract version.",
    );
  }
  if (
    record.status !== "ready" &&
    record.status !== "degraded" &&
    record.status !== "revoked"
  ) {
    throw new TypeError("GitHub repository grant health status is invalid.");
  }
  const errorCodes: readonly unknown[] = [
    "access_denied",
    "permission_expired",
    "projection_missing",
    "provider_unavailable",
    "rate_limited",
    "snapshot_incomplete",
    "sync_failed",
  ];
  if (
    record.errorCode !== undefined &&
    !errorCodes.includes(record.errorCode)
  ) {
    throw new TypeError("GitHub repository grant health errorCode is invalid.");
  }
  assertIdentifier(
    record.connectionId,
    "GitHubRepositoryGrantHealthV1.connectionId",
  );
  assertIdentifier(
    record.resourceGrantId,
    "GitHubRepositoryGrantHealthV1.resourceGrantId",
  );
  assertTimestamp(record.checkedAt, "GitHubRepositoryGrantHealthV1.checkedAt");
  if (record.lastSuccessfulSyncAt !== undefined) {
    assertTimestamp(
      record.lastSuccessfulSyncAt,
      "GitHubRepositoryGrantHealthV1.lastSuccessfulSyncAt",
    );
  }
  if (record.retryAt !== undefined) {
    assertTimestamp(record.retryAt, "GitHubRepositoryGrantHealthV1.retryAt");
  }
}

export function assertGitHubConnectionReconciliationJournalEntryV1(
  value: unknown,
): asserts value is GitHubConnectionReconciliationJournalEntryV1 {
  const record = requireRecord(
    value,
    "GitHubConnectionReconciliationJournalEntryV1",
  );
  assertKeys(
    record,
    [
      "canonicalConnectionId",
      "connectionIds",
      "contractVersion",
      "entryHash",
      "journalId",
      "occurredAt",
      "phase",
      "provider",
      "providerPrincipalId",
      "scope",
    ],
    ["previousEntryHash"],
    "GitHubConnectionReconciliationJournalEntryV1",
  );
  if (
    record.contractVersion !==
    GITHUB_CONNECTION_RECONCILIATION_V1_CONTRACT_VERSION
  ) {
    throw new TypeError(
      "Unsupported GitHub connection reconciliation contract version.",
    );
  }
  if (record.provider !== "github") {
    throw new TypeError(
      "GitHub connection reconciliation provider must be github.",
    );
  }
  if (
    !(
      GITHUB_CONNECTION_RECONCILIATION_PHASES_V1 as readonly unknown[]
    ).includes(record.phase)
  ) {
    throw new TypeError("GitHub connection reconciliation phase is invalid.");
  }
  assertIdentifier(
    record.journalId,
    "GitHubConnectionReconciliationJournalEntryV1.journalId",
  );
  assertIdentifier(
    record.canonicalConnectionId,
    "GitHubConnectionReconciliationJournalEntryV1.canonicalConnectionId",
  );
  assertGitHubPrincipal(
    record.providerPrincipalId,
    "GitHubConnectionReconciliationJournalEntryV1.providerPrincipalId",
  );
  if (
    !Array.isArray(record.connectionIds) ||
    record.connectionIds.length === 0 ||
    record.connectionIds.length > 64
  ) {
    throw new TypeError(
      "GitHub connection reconciliation connectionIds must contain 1 to 64 IDs.",
    );
  }
  const connectionIds = record.connectionIds as unknown[];
  for (const connectionId of connectionIds) {
    assertIdentifier(
      connectionId,
      "GitHubConnectionReconciliationJournalEntryV1.connectionIds[]",
    );
  }
  if (new Set(connectionIds).size !== connectionIds.length) {
    throw new TypeError(
      "GitHub connection reconciliation connectionIds must be unique.",
    );
  }
  if (
    connectionIds.some(
      (connectionId, index) =>
        index > 0 && String(connectionIds[index - 1]) >= String(connectionId),
    )
  ) {
    throw new TypeError(
      "GitHub connection reconciliation connectionIds must be canonically sorted.",
    );
  }
  if (!connectionIds.includes(record.canonicalConnectionId)) {
    throw new TypeError(
      "GitHub connection reconciliation canonicalConnectionId must be listed.",
    );
  }
  assertTimestamp(
    record.occurredAt,
    "GitHubConnectionReconciliationJournalEntryV1.occurredAt",
  );
  assertSha256(
    record.entryHash,
    "GitHubConnectionReconciliationJournalEntryV1.entryHash",
  );
  if (record.previousEntryHash !== undefined) {
    assertSha256(
      record.previousEntryHash,
      "GitHubConnectionReconciliationJournalEntryV1.previousEntryHash",
    );
  }
  if (record.phase === "planned" && record.previousEntryHash !== undefined) {
    throw new TypeError(
      "The planned reconciliation phase cannot have a previous entry hash.",
    );
  }
  if (record.phase !== "planned" && record.previousEntryHash === undefined) {
    throw new TypeError(
      "Every reconciliation phase after planned requires a previous entry hash.",
    );
  }
  assertCanonicalScopeV2(record.scope);
}
