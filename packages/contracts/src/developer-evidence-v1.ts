import type { DataClassification } from "./memory.js";
import {
  DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1,
  DEVELOPER_CONNECTION_PROVIDERS_V1,
  assertConnectionProfileV1,
  assertConnectorPermissionSnapshotV1,
  assertResourceGrantV1,
  githubConnectionMayResolveReadAuthorityV1,
  type ConnectionProfileV1,
  type ConnectorPermissionSnapshotV1,
  type DeveloperConnectionProviderV1,
  type ResourceGrantV1,
} from "./developer-connection-v1.js";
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

export const DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION = "2026-08-14.1" as const;

const EVIDENCE_KINDS = [
  "binding",
  "check",
  "commit",
  "dependency",
  "deployment",
  "file",
  "issue",
  "microsoft_attachment",
  "microsoft_email",
  "microsoft_file",
  "migration",
  "pull_request",
  "release",
  "repository",
  "requirement",
  "rls_policy",
  "route",
  "runtime_event",
  "runtime_issue",
  "runtime_log_cluster",
  "runtime_trace",
  "schema",
  "security_alert",
  "symbol",
  "table",
  "test",
  "verification",
  "view",
  "workflow",
  "worker_function",
] as const;
const FRESHNESS_STATES = ["fresh", "revoked", "stale"] as const;
const SNAPSHOT_STATUSES = ["complete", "incomplete", "revoked"] as const;
const SOURCE_TRUST = ["deterministic_verified", "external_untrusted"] as const;
const REDACTION_KINDS = [
  "credential",
  "oversize",
  "personal_data",
  "secret_like",
  "unsupported_content",
] as const;
const TRUNCATION_REASONS = [
  "binary_metadata_only",
  "budget",
  "generated_metadata_only",
  "item_limit",
  "provider_limit",
  "size_limit",
  "vendored_metadata_only",
] as const;
const GRAPH_NODE_FAMILIES = [
  "code",
  "data",
  "deployment",
  "intent",
  "review",
  "runtime",
  "verification",
] as const;
const GRAPH_EDGE_TYPES = [
  "affects",
  "calls",
  "caused_by",
  "configured_by",
  "contested_by",
  "contradicts",
  "covers",
  "depends_on",
  "deploys",
  "failed_by",
  "generated_by",
  "governed_by",
  "implements",
  "imports",
  "migrated_by",
  "observed_in",
  "protects",
  "queries",
  "resolves",
  "serves",
  "supported_by",
] as const;

export type DeveloperEvidenceKindV1 = (typeof EVIDENCE_KINDS)[number];
export type EvidenceFreshnessStateV1 = (typeof FRESHNESS_STATES)[number];
export type SnapshotStatusV1 = (typeof SNAPSHOT_STATUSES)[number];
export type EvidenceSourceTrustV1 = (typeof SOURCE_TRUST)[number];
export type EvidenceGraphNodeFamilyV1 = (typeof GRAPH_NODE_FAMILIES)[number];
export type EvidenceGraphEdgeTypeV1 = (typeof GRAPH_EDGE_TYPES)[number];

export interface EvidenceLocatorV1 {
  readonly contentHash: string;
  readonly provider: DeveloperConnectionProviderV1;
  readonly providerObjectId: string;
  readonly providerVersion: string;
  readonly resourceGrantId: string;
  readonly snapshotId: string;
}

export interface EvidenceFreshnessV1 {
  readonly generation: number;
  readonly observedAt: string;
  readonly providerModifiedAt?: string;
  readonly staleAfter: string;
  readonly state: EvidenceFreshnessStateV1;
}

export interface EvidenceRedactionV1 {
  readonly count: number;
  readonly kind: (typeof REDACTION_KINDS)[number];
}

export interface EvidenceTruncationV1 {
  readonly originalBytes?: number;
  readonly reason?: (typeof TRUNCATION_REASONS)[number];
  readonly truncated: boolean;
}

export interface EvidenceEnvelopeV1 {
  readonly classification: DataClassification;
  readonly connectionId: string;
  readonly contractVersion: typeof DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly freshness: EvidenceFreshnessV1;
  readonly hash: string;
  readonly id: string;
  readonly kind: DeveloperEvidenceKindV1;
  readonly locator: EvidenceLocatorV1;
  readonly mimeType: string;
  readonly payloadRef: string;
  readonly permissionSnapshot: ConnectorPermissionSnapshotV1;
  readonly provider: DeveloperConnectionProviderV1;
  readonly redactions: readonly EvidenceRedactionV1[];
  readonly resourceGrantId: string;
  readonly scope: CanonicalScopeV2;
  readonly sizeBytes: number;
  readonly sourceTrust: EvidenceSourceTrustV1;
  readonly truncation: EvidenceTruncationV1;
}

export interface SnapshotComponentV1 {
  readonly connectionId: string;
  readonly evidenceGeneration: number;
  readonly evidenceRootHash: string;
  readonly provider: DeveloperConnectionProviderV1;
  readonly providerResourceVersion: string;
  readonly resourceGrantId: string;
}

export interface SnapshotIdentityV1 {
  readonly components: readonly SnapshotComponentV1[];
  readonly contractVersion: typeof DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly id: string;
  readonly manifestHash: string;
  readonly scope: CanonicalScopeV2;
  readonly status: SnapshotStatusV1;
}

export const DEVELOPER_EVIDENCE_MEMBERSHIP_V1_CONTRACT_VERSION =
  "2026-09-01.1" as const;
export const DEVELOPER_EVIDENCE_SUMMARY_V2_CONTRACT_VERSION =
  "2026-09-01.2" as const;
export const DEVELOPER_EVIDENCE_WORKING_SET_RECONCILIATION_V1_CONTRACT_VERSION =
  "2026-09-02.1" as const;

export interface DeveloperEvidenceWorkingSetReconciliationV1 {
  readonly contractVersion: typeof DEVELOPER_EVIDENCE_WORKING_SET_RECONCILIATION_V1_CONTRACT_VERSION;
  readonly status: "planned" | "completed";
  readonly planned: boolean;
  readonly reconciled: boolean;
  readonly completed: boolean;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly previousEvidenceCount: number;
  readonly finalEvidenceCount?: number;
  readonly workingSnapshotCount: number;
  readonly sourceDigest: string;
  readonly resultDigest?: string;
}

export const DEVELOPER_EVIDENCE_FAMILIES_V1 = [
  "code",
  "data",
  "deployment",
  "intent",
  "review",
  "runtime",
  "verification",
] as const;
export type EvidenceFamilyV1 = (typeof DEVELOPER_EVIDENCE_FAMILIES_V1)[number];

export interface SnapshotEvidenceMembershipV1 {
  readonly contractVersion: typeof DEVELOPER_EVIDENCE_MEMBERSHIP_V1_CONTRACT_VERSION;
  readonly snapshotId: string;
  readonly evidenceIds: readonly string[];
}

export interface SnapshotEvidenceFamilySummaryV2 {
  readonly total: number;
  readonly earliestStaleAfter?: string;
  readonly revoked: boolean;
  readonly truncated: number;
}

export interface SnapshotEvidenceGrantSummaryV2 {
  readonly total: number;
  readonly revokedAtCapture: boolean;
  readonly byFamily: Readonly<
    Partial<Record<EvidenceFamilyV1, SnapshotEvidenceFamilySummaryV2>>
  >;
  readonly notFreshByProvider: Readonly<Record<string, number>>;
  readonly truncatedByProvider: Readonly<Record<string, number>>;
}

export interface SnapshotEvidenceSummaryV2 {
  readonly contractVersion: typeof DEVELOPER_EVIDENCE_SUMMARY_V2_CONTRACT_VERSION;
  readonly snapshotId: string;
  readonly capturedAt: string;
  readonly total: number;
  readonly byGrant: Readonly<Record<string, SnapshotEvidenceGrantSummaryV2>>;
}

export interface EvidenceGraphAnchorV1 {
  readonly evidenceId: string;
  readonly locatorHash: string;
}

export interface EvidenceGraphNodeV1 {
  readonly anchors: readonly EvidenceGraphAnchorV1[];
  readonly confidence: number;
  readonly contractVersion: typeof DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly family: EvidenceGraphNodeFamilyV1;
  readonly id: string;
  readonly kind: DeveloperEvidenceKindV1;
  readonly label: string;
  readonly scope: CanonicalScopeV2;
  readonly snapshotId: string;
}

export interface EvidenceGraphEdgeV1 {
  readonly anchors: readonly EvidenceGraphAnchorV1[];
  readonly confidence: number;
  readonly contractVersion: typeof DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly fromNodeId: string;
  readonly id: string;
  readonly scope: CanonicalScopeV2;
  readonly snapshotId: string;
  readonly toNodeId: string;
  readonly type: EvidenceGraphEdgeTypeV1;
}

export function assertEvidenceEnvelopeV1(
  value: unknown,
): asserts value is EvidenceEnvelopeV1 {
  if (!isRecord(value)) throw new TypeError("Evidence envelope is required.");
  assertExactKeys(
    value,
    [
      "classification",
      "connectionId",
      "contractVersion",
      "createdAt",
      "freshness",
      "hash",
      "id",
      "kind",
      "locator",
      "mimeType",
      "payloadRef",
      "permissionSnapshot",
      "provider",
      "redactions",
      "resourceGrantId",
      "scope",
      "sizeBytes",
      "sourceTrust",
      "truncation",
    ],
    "Evidence envelope",
  );
  assertEvidenceContract(value.contractVersion, "Evidence envelope");
  for (const key of [
    "connectionId",
    "id",
    "payloadRef",
    "resourceGrantId",
  ] as const) {
    assertIdentifier(value[key], `Evidence envelope ${key}`);
  }
  assertCanonicalScopeV2(value.scope, "Evidence envelope scope");
  assertProvider(value.provider);
  assertEnum(value.kind, EVIDENCE_KINDS, "Evidence kind");
  assertClassification(value.classification);
  assertEnum(value.sourceTrust, SOURCE_TRUST, "Evidence source trust");
  assertTimestamp(value.createdAt, "Evidence envelope createdAt");
  assertSha256(value.hash, "Evidence envelope hash");
  assertRange(value.sizeBytes, "Evidence size", 0, 64_000_000);
  assertMimeType(value.mimeType);
  assertEvidenceLocator(value.locator);
  assertEvidenceFreshness(value.freshness);
  assertConnectorPermissionSnapshotV1(value.permissionSnapshot);
  assertEvidenceRedactions(value.redactions);
  assertEvidenceTruncation(value.truncation);
  const permission = value.permissionSnapshot;
  const locator = value.locator;
  if (
    value.connectionId !== permission.connectionId ||
    value.resourceGrantId !== permission.resourceGrantId ||
    value.resourceGrantId !== locator.resourceGrantId ||
    value.provider !== locator.provider ||
    value.hash !== locator.contentHash
  ) {
    throw new TypeError("Evidence envelope lineage does not match.");
  }
  if (
    value.sourceTrust === "deterministic_verified" &&
    value.kind !== "verification"
  ) {
    throw new TypeError(
      "Only a deterministic verification record may claim verified trust.",
    );
  }
}

export function assertSnapshotIdentityV1(
  value: unknown,
): asserts value is SnapshotIdentityV1 {
  if (!isRecord(value)) throw new TypeError("Snapshot identity is required.");
  assertExactKeys(
    value,
    [
      "components",
      "contractVersion",
      "createdAt",
      "id",
      "manifestHash",
      "scope",
      "status",
    ],
    "Snapshot identity",
  );
  assertEvidenceContract(value.contractVersion, "Snapshot identity");
  assertIdentifier(value.id, "Snapshot identity id");
  assertCanonicalScopeV2(value.scope, "Snapshot identity scope");
  assertTimestamp(value.createdAt, "Snapshot identity createdAt");
  assertSha256(value.manifestHash, "Snapshot identity manifest hash");
  assertEnum(value.status, SNAPSHOT_STATUSES, "Snapshot identity status");
  if (
    !Array.isArray(value.components) ||
    value.components.length === 0 ||
    value.components.length > 256
  ) {
    throw new TypeError("Snapshot components are invalid.");
  }
  const componentIds = new Set<string>();
  for (const component of value.components) {
    assertSnapshotComponent(component);
    const key = `${component.connectionId}:${component.resourceGrantId}`;
    if (componentIds.has(key)) {
      throw new TypeError("Snapshot components must be unique by resource.");
    }
    componentIds.add(key);
  }
}

export function assertDeveloperEvidenceWorkingSetReconciliationV1(
  value: unknown,
): asserts value is DeveloperEvidenceWorkingSetReconciliationV1 {
  if (!isRecord(value))
    throw new TypeError("Evidence working-set reconciliation is required.");
  assertExactKeys(
    value,
    [
      "contractVersion",
      "status",
      "planned",
      "reconciled",
      "completed",
      "startedAt",
      "completedAt",
      "previousEvidenceCount",
      "finalEvidenceCount",
      "workingSnapshotCount",
      "sourceDigest",
      "resultDigest",
    ],
    "Evidence working-set reconciliation",
  );
  if (
    value.contractVersion !==
    DEVELOPER_EVIDENCE_WORKING_SET_RECONCILIATION_V1_CONTRACT_VERSION
  )
    throw new TypeError(
      "Evidence working-set reconciliation contract version is unsupported.",
    );
  assertEnum(
    value.status,
    ["planned", "completed"],
    "Evidence reconciliation status",
  );
  for (const key of ["planned", "reconciled", "completed"] as const) {
    if (typeof value[key] !== "boolean")
      throw new TypeError("Evidence reconciliation " + key + " is invalid.");
  }
  assertTimestamp(value.startedAt, "Evidence reconciliation startedAt");
  assertCount(
    value.previousEvidenceCount,
    "Evidence reconciliation previousEvidenceCount",
    50_000,
  );
  assertCount(
    value.workingSnapshotCount,
    "Evidence reconciliation workingSnapshotCount",
    1_000,
  );
  assertSha256(value.sourceDigest, "Evidence reconciliation sourceDigest");
  if (value.completedAt !== undefined)
    assertTimestamp(value.completedAt, "Evidence reconciliation completedAt");
  if (value.finalEvidenceCount !== undefined)
    assertCount(
      value.finalEvidenceCount,
      "Evidence reconciliation finalEvidenceCount",
      50_000,
    );
  if (value.resultDigest !== undefined)
    assertSha256(value.resultDigest, "Evidence reconciliation resultDigest");
  if (!value.planned)
    throw new TypeError(
      "Evidence reconciliation must carry its planned marker.",
    );
  if (value.status === "planned") {
    if (value.reconciled || value.completed || value.completedAt !== undefined)
      throw new TypeError(
        "Planned evidence reconciliation has completed state.",
      );
    if (
      value.finalEvidenceCount !== undefined ||
      value.resultDigest !== undefined
    )
      throw new TypeError(
        "Planned evidence reconciliation has a final result.",
      );
  } else {
    if (!value.reconciled || !value.completed)
      throw new TypeError(
        "Completed evidence reconciliation is not reconciled.",
      );
    if (
      value.completedAt === undefined ||
      value.finalEvidenceCount === undefined ||
      value.resultDigest === undefined
    )
      throw new TypeError(
        "Completed evidence reconciliation lacks its result.",
      );
  }
}

export function assertSnapshotEvidenceMembershipV1(
  value: unknown,
): asserts value is SnapshotEvidenceMembershipV1 {
  if (!isRecord(value)) throw new TypeError("Snapshot membership is required.");
  assertExactKeys(
    value,
    ["contractVersion", "snapshotId", "evidenceIds"],
    "Snapshot membership",
  );
  if (
    value.contractVersion !== DEVELOPER_EVIDENCE_MEMBERSHIP_V1_CONTRACT_VERSION
  ) {
    throw new TypeError("Snapshot membership contract version is unsupported.");
  }
  assertIdentifier(value.snapshotId, "Snapshot membership snapshotId");
  if (!Array.isArray(value.evidenceIds) || value.evidenceIds.length > 50_000) {
    throw new TypeError(
      "Snapshot membership evidenceIds are outside the bounded limit.",
    );
  }
  let previous: string | undefined;
  for (const id of value.evidenceIds) {
    assertIdentifier(id, "Snapshot membership evidenceId");
    if (previous !== undefined && id <= previous) {
      throw new TypeError(
        "Snapshot membership evidenceIds must be sorted and unique.",
      );
    }
    previous = id;
  }
}

export function assertSnapshotEvidenceSummaryV2(
  value: unknown,
): asserts value is SnapshotEvidenceSummaryV2 {
  if (!isRecord(value))
    throw new TypeError("Snapshot evidence summary is required.");
  assertExactKeys(
    value,
    ["contractVersion", "snapshotId", "capturedAt", "total", "byGrant"],
    "Snapshot evidence summary",
  );
  if (
    value.contractVersion !== DEVELOPER_EVIDENCE_SUMMARY_V2_CONTRACT_VERSION
  ) {
    throw new TypeError(
      "Snapshot evidence summary contract version is unsupported.",
    );
  }
  assertIdentifier(value.snapshotId, "Snapshot evidence summary snapshotId");
  assertTimestamp(value.capturedAt, "Snapshot evidence summary capturedAt");
  assertCount(value.total, "Snapshot evidence summary total", 50_000);
  assertRecordPrototype(value.byGrant, "Snapshot evidence summary byGrant");
  const grantEntries = Object.entries(value.byGrant);
  if (grantEntries.length > 256) {
    throw new TypeError("Snapshot evidence summary has too many grants.");
  }
  let grantTotal = 0;
  for (const [grantId, grant] of grantEntries) {
    assertIdentifier(grantId, "Snapshot evidence summary grantId");
    assertSnapshotEvidenceGrantSummaryV2(grant);
    grantTotal += grant.total;
    if (grantTotal > value.total) {
      throw new TypeError(
        "Snapshot evidence summary grant totals exceed total.",
      );
    }
  }
  if (grantTotal !== value.total) {
    throw new TypeError(
      "Snapshot evidence summary grant totals do not match total.",
    );
  }
}

function assertSnapshotEvidenceGrantSummaryV2(
  value: unknown,
): asserts value is SnapshotEvidenceGrantSummaryV2 {
  if (!isRecord(value))
    throw new TypeError("Snapshot grant summary is required.");
  assertExactKeys(
    value,
    [
      "total",
      "revokedAtCapture",
      "byFamily",
      "notFreshByProvider",
      "truncatedByProvider",
    ],
    "Snapshot grant summary",
  );
  assertCount(value.total, "Snapshot grant summary total", 50_000);
  if (typeof value.revokedAtCapture !== "boolean") {
    throw new TypeError("Snapshot grant summary revokedAtCapture is invalid.");
  }
  assertRecordPrototype(value.byFamily, "Snapshot grant summary byFamily");
  const families = Object.entries(value.byFamily);
  if (families.length > DEVELOPER_EVIDENCE_FAMILIES_V1.length) {
    throw new TypeError("Snapshot grant summary has too many families.");
  }
  let familyTotal = 0;
  for (const [family, summary] of families) {
    if (!DEVELOPER_EVIDENCE_FAMILIES_V1.includes(family as EvidenceFamilyV1)) {
      throw new TypeError("Snapshot grant summary contains an unknown family.");
    }
    assertSnapshotEvidenceFamilySummaryV2(summary);
    familyTotal += summary.total;
    if (familyTotal > value.total) {
      throw new TypeError("Snapshot grant family totals exceed total.");
    }
  }
  if (familyTotal !== value.total) {
    throw new TypeError("Snapshot grant family totals do not match total.");
  }
  assertProviderCountRecord(
    value.notFreshByProvider,
    "Snapshot grant notFreshByProvider",
    value.total,
  );
  assertProviderCountRecord(
    value.truncatedByProvider,
    "Snapshot grant truncatedByProvider",
    value.total,
  );
}

function assertSnapshotEvidenceFamilySummaryV2(
  value: unknown,
): asserts value is SnapshotEvidenceFamilySummaryV2 {
  if (!isRecord(value))
    throw new TypeError("Snapshot family summary is required.");
  assertExactKeys(
    value,
    ["total", "earliestStaleAfter", "revoked", "truncated"],
    "Snapshot family summary",
  );
  assertCount(value.total, "Snapshot family summary total", 50_000);
  if (value.earliestStaleAfter !== undefined) {
    assertTimestamp(
      value.earliestStaleAfter,
      "Snapshot family summary earliestStaleAfter",
    );
  }
  if (typeof value.revoked !== "boolean")
    throw new TypeError("Snapshot family summary revoked is invalid.");
  assertCount(
    value.truncated,
    "Snapshot family summary truncated",
    value.total,
  );
}

function assertProviderCountRecord(
  value: unknown,
  label: string,
  total: number,
): void {
  assertRecordPrototype(value, label);
  const entries = Object.entries(value);
  if (entries.length > DEVELOPER_CONNECTION_PROVIDERS_V1.length) {
    throw new TypeError(`${label} has too many providers.`);
  }
  let sum = 0;
  for (const [provider, count] of entries) {
    if (
      !DEVELOPER_CONNECTION_PROVIDERS_V1.includes(
        provider as (typeof DEVELOPER_CONNECTION_PROVIDERS_V1)[number],
      )
    ) {
      throw new TypeError(`${label} contains an unknown provider.`);
    }
    assertCount(count, `${label} ${provider}`, total);
    sum += count;
  }
  if (sum > total) throw new TypeError(`${label} exceeds its grant total.`);
}

function assertRecordPrototype(
  value: unknown,
  label: string,
): asserts value is Record<string, unknown> {
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError(`${label} must be a plain bounded object.`);
  }
  if (
    Object.keys(value).some(
      (key) =>
        key === "__proto__" || key === "constructor" || key === "prototype",
    )
  ) {
    throw new TypeError(`${label} contains a forbidden key.`);
  }
}

function assertCount(
  value: unknown,
  label: string,
  maximum: number,
): asserts value is number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > maximum
  ) {
    throw new TypeError(`${label} is outside the approved range.`);
  }
}

export function assertEvidenceGraphNodeV1(
  value: unknown,
): asserts value is EvidenceGraphNodeV1 {
  if (!isRecord(value)) throw new TypeError("Evidence graph node is required.");
  assertExactKeys(
    value,
    [
      "anchors",
      "confidence",
      "contractVersion",
      "createdAt",
      "family",
      "id",
      "kind",
      "label",
      "scope",
      "snapshotId",
    ],
    "Evidence graph node",
  );
  assertGraphRecord(value, "Evidence graph node");
  assertEnum(value.family, GRAPH_NODE_FAMILIES, "Evidence graph family");
  assertEnum(value.kind, EVIDENCE_KINDS, "Evidence graph kind");
  assertBoundedText(value.label, "Evidence graph label", 500);
}

export function assertEvidenceGraphEdgeV1(
  value: unknown,
): asserts value is EvidenceGraphEdgeV1 {
  if (!isRecord(value)) throw new TypeError("Evidence graph edge is required.");
  assertExactKeys(
    value,
    [
      "anchors",
      "confidence",
      "contractVersion",
      "createdAt",
      "fromNodeId",
      "id",
      "scope",
      "snapshotId",
      "toNodeId",
      "type",
    ],
    "Evidence graph edge",
  );
  assertGraphRecord(value, "Evidence graph edge");
  assertIdentifier(value.fromNodeId, "Evidence graph fromNodeId");
  assertIdentifier(value.toNodeId, "Evidence graph toNodeId");
  if (value.fromNodeId === value.toNodeId) {
    throw new TypeError("Evidence graph edge cannot reference the same node.");
  }
  assertEnum(value.type, GRAPH_EDGE_TYPES, "Evidence graph edge type");
}

export function assertEvidenceRetrievalEligibilityV1(
  envelope: EvidenceEnvelopeV1,
  profile: ConnectionProfileV1,
  grant: ResourceGrantV1,
  expectedScope: CanonicalScopeV2,
  now: Date,
): void {
  assertEvidenceEnvelopeV1(envelope);
  assertConnectionProfileV1(profile);
  assertResourceGrantV1(grant);
  assertSameScope(envelope.scope, expectedScope, "Evidence envelope");
  assertConnectionAuthorityScope(profile, expectedScope);
  assertSameScope(grant.scope, expectedScope, "Resource grant");
  if (
    envelope.connectionId !== profile.id ||
    envelope.connectionId !== grant.connectionId ||
    envelope.resourceGrantId !== grant.id ||
    envelope.provider !== profile.provider ||
    envelope.provider !== grant.provider
  ) {
    throw new TypeError("Evidence retrieval lineage does not match.");
  }
  if (
    profile.provider === "github"
      ? !githubConnectionMayResolveReadAuthorityV1(profile.status)
      : profile.status !== "connected" && profile.status !== "degraded"
  ) {
    throw new TypeError("Evidence connection is not eligible.");
  }
  if (
    grant.status !== "active" ||
    envelope.permissionSnapshot.status !== "active" ||
    envelope.freshness.state !== "fresh"
  ) {
    throw new TypeError(
      "Evidence grant, permission or freshness is ineligible.",
    );
  }
  const timestamp = now.getTime();
  if (
    !Number.isFinite(timestamp) ||
    timestamp >= Date.parse(envelope.freshness.staleAfter) ||
    (envelope.permissionSnapshot.expiresAt !== undefined &&
      timestamp >= Date.parse(envelope.permissionSnapshot.expiresAt))
  ) {
    throw new TypeError("Evidence is stale or its permission expired.");
  }
  if (
    classificationRank(envelope.classification) >
    classificationRank(grant.classificationCeiling)
  ) {
    throw new TypeError(
      "Evidence exceeds the resource classification ceiling.",
    );
  }
}

function assertEvidenceLocator(
  value: unknown,
): asserts value is EvidenceLocatorV1 {
  if (!isRecord(value)) throw new TypeError("Evidence locator is required.");
  assertExactKeys(
    value,
    [
      "contentHash",
      "provider",
      "providerObjectId",
      "providerVersion",
      "resourceGrantId",
      "snapshotId",
    ],
    "Evidence locator",
  );
  assertProvider(value.provider);
  assertIdentifier(value.resourceGrantId, "Evidence locator resourceGrantId");
  assertIdentifier(value.snapshotId, "Evidence locator snapshotId");
  assertSha256(value.contentHash, "Evidence locator content hash");
  assertOpaqueProviderText(value.providerObjectId, "Provider object id", 2_048);
  assertOpaqueProviderText(value.providerVersion, "Provider version", 1_024);
}

function assertEvidenceFreshness(
  value: unknown,
): asserts value is EvidenceFreshnessV1 {
  if (!isRecord(value)) throw new TypeError("Evidence freshness is required.");
  assertExactKeys(
    value,
    ["generation", "observedAt", "providerModifiedAt", "staleAfter", "state"],
    "Evidence freshness",
  );
  assertPositiveInteger(value.generation, "Evidence freshness generation");
  assertTimestamp(value.observedAt, "Evidence observedAt");
  assertTimestamp(value.staleAfter, "Evidence staleAfter");
  if (value.providerModifiedAt !== undefined) {
    assertTimestamp(value.providerModifiedAt, "Evidence providerModifiedAt");
  }
  assertEnum(value.state, FRESHNESS_STATES, "Evidence freshness state");
}

function assertEvidenceRedactions(value: unknown): void {
  if (!Array.isArray(value) || value.length > 128) {
    throw new TypeError("Evidence redactions are invalid.");
  }
  for (const redaction of value) {
    if (!isRecord(redaction))
      throw new TypeError("Evidence redaction is invalid.");
    assertExactKeys(redaction, ["count", "kind"], "Evidence redaction");
    assertRange(redaction.count, "Evidence redaction count", 1, 1_000_000);
    assertEnum(redaction.kind, REDACTION_KINDS, "Evidence redaction kind");
  }
}

function assertEvidenceTruncation(value: unknown): void {
  if (!isRecord(value)) throw new TypeError("Evidence truncation is required.");
  assertExactKeys(
    value,
    ["originalBytes", "reason", "truncated"],
    "Evidence truncation",
  );
  if (typeof value.truncated !== "boolean") {
    throw new TypeError("Evidence truncation flag is invalid.");
  }
  if (value.originalBytes !== undefined) {
    assertRange(
      value.originalBytes,
      "Evidence original bytes",
      0,
      2_000_000_000,
    );
  }
  if (value.reason !== undefined) {
    assertEnum(value.reason, TRUNCATION_REASONS, "Evidence truncation reason");
  }
  if (value.truncated && value.reason === undefined) {
    throw new TypeError("Truncated evidence requires a reason.");
  }
  if (!value.truncated && value.reason !== undefined) {
    throw new TypeError("Complete evidence cannot have a truncation reason.");
  }
}

function assertSnapshotComponent(
  value: unknown,
): asserts value is SnapshotComponentV1 {
  if (!isRecord(value)) throw new TypeError("Snapshot component is required.");
  assertExactKeys(
    value,
    [
      "connectionId",
      "evidenceGeneration",
      "evidenceRootHash",
      "provider",
      "providerResourceVersion",
      "resourceGrantId",
    ],
    "Snapshot component",
  );
  assertIdentifier(value.connectionId, "Snapshot component connectionId");
  assertIdentifier(value.resourceGrantId, "Snapshot component resourceGrantId");
  assertProvider(value.provider);
  assertPositiveInteger(
    value.evidenceGeneration,
    "Snapshot component evidence generation",
  );
  assertSha256(value.evidenceRootHash, "Snapshot component root hash");
  assertOpaqueProviderText(
    value.providerResourceVersion,
    "Snapshot provider resource version",
    1_024,
  );
}

function assertGraphRecord(
  value: Record<string, unknown>,
  label: string,
): void {
  assertEvidenceContract(value.contractVersion, label);
  assertIdentifier(value.id, `${label} id`);
  assertIdentifier(value.snapshotId, `${label} snapshotId`);
  assertCanonicalScopeV2(value.scope, `${label} scope`);
  assertTimestamp(value.createdAt, `${label} createdAt`);
  assertRange(value.confidence, `${label} confidence`, 0, 100);
  if (
    !Array.isArray(value.anchors) ||
    value.anchors.length === 0 ||
    value.anchors.length > 128
  ) {
    throw new TypeError(`${label} anchors are invalid.`);
  }
  for (const anchor of value.anchors) assertGraphAnchor(anchor);
}

function assertGraphAnchor(
  value: unknown,
): asserts value is EvidenceGraphAnchorV1 {
  if (!isRecord(value))
    throw new TypeError("Evidence graph anchor is required.");
  assertExactKeys(
    value,
    ["evidenceId", "locatorHash"],
    "Evidence graph anchor",
  );
  assertIdentifier(value.evidenceId, "Evidence graph anchor evidenceId");
  assertSha256(value.locatorHash, "Evidence graph anchor locatorHash");
}

function assertEvidenceContract(value: unknown, label: string): void {
  if (value !== DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION) {
    throw new TypeError(`Unsupported ${label} contract.`);
  }
}

function assertProvider(
  value: unknown,
): asserts value is DeveloperConnectionProviderV1 {
  assertEnum(value, DEVELOPER_CONNECTION_PROVIDERS_V1, "Evidence provider");
}

function assertClassification(
  value: unknown,
): asserts value is DataClassification {
  assertEnum(
    value,
    ["public", "internal", "confidential", "restricted"] as const,
    "Evidence classification",
  );
}

function assertMimeType(value: unknown): void {
  assertNonEmptyString(value, "Evidence mimeType");
  if (
    typeof value !== "string" ||
    value.length > 128 ||
    !/^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/u.test(value)
  ) {
    throw new TypeError("Evidence mimeType is invalid.");
  }
}

function assertOpaqueProviderText(
  value: unknown,
  label: string,
  maximum: number,
): void {
  assertBoundedText(value, label, maximum);
  if (/\p{C}/u.test(value as string)) {
    throw new TypeError(`${label} contains control characters.`);
  }
}

function assertBoundedText(
  value: unknown,
  label: string,
  maximum: number,
): void {
  assertNonEmptyString(value, label);
  if ((value as string).length > maximum) {
    throw new TypeError(`${label} exceeds its bounded limit.`);
  }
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

function classificationRank(value: DataClassification): number {
  return {
    public: 0,
    internal: 1,
    confidential: 2,
    restricted: 3,
  }[value];
}
