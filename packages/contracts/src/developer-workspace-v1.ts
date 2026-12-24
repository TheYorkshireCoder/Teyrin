import {
  assertExactKeys,
  assertIdentifier,
  assertNonEmptyString,
  assertSha256,
  assertTimestamp,
  isRecord,
} from "./v2.js";
import type {
  DeveloperConnectionProviderV1,
  DeveloperConnectionStatusV1,
  DeveloperResourceKindV1,
} from "./developer-connection-v1.js";
import type {
  EvidenceFreshnessStateV1,
  EvidenceGraphNodeFamilyV1,
  SnapshotStatusV1,
} from "./developer-evidence-v1.js";
import type { DataClassification } from "./memory.js";

export const DEVELOPER_WORKSPACE_V1_CONTRACT_VERSION = "2026-08-14.1" as const;

// Kept in step with the connection contract. A provider that can be connected
// but not represented in a workspace view makes the whole view unreadable, so
// one connection of that kind hides every other connection as well.
export const DEVELOPER_WORKSPACE_PROVIDERS_V1 = [
  "cloudflare",
  "github",
  "microsoft",
  "notion",
  "sentry",
  "supabase",
] as const;
const PROVIDERS = DEVELOPER_WORKSPACE_PROVIDERS_V1;
const CONNECTION_STATUSES = [
  "connected",
  "degraded",
  "needs_reauthorisation",
  "not_configured",
  "rate_limited",
  "revoked",
] as const;
export const DEVELOPER_WORKSPACE_RESOURCE_KINDS_V1 = [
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
const RESOURCE_KINDS = DEVELOPER_WORKSPACE_RESOURCE_KINDS_V1;
const CLASSIFICATIONS = [
  "public",
  "internal",
  "confidential",
  "restricted",
] as const;
const SNAPSHOT_STATUSES = ["complete", "incomplete", "revoked"] as const;
const GRAPH_FAMILIES = [
  "code",
  "data",
  "deployment",
  "intent",
  "review",
  "runtime",
  "verification",
] as const;
const FRESHNESS_STATES = ["fresh", "revoked", "stale", "unavailable"] as const;
const OMISSION_CODES = [
  "budget_limited",
  "no_evidence",
  "not_connected",
  "permission_limited",
  "revoked",
  "stale",
  "truncated",
] as const;
const HEALTH_ERROR_CODES = [
  "access_denied",
  "configuration",
  "consent_required",
  "invalid_provider_response",
  "provider_unavailable",
  "rate_limited",
  "token_expired",
] as const;

export interface DeveloperWorkspaceHealthSummaryV1 {
  readonly checkedAt: string;
  readonly errorCode?: string;
  readonly lastSuccessfulSyncAt?: string;
  readonly retryAt?: string;
  readonly status: DeveloperConnectionStatusV1;
}

export interface DeveloperWorkspaceResourceSummaryV1 {
  readonly checkedAt: string;
  readonly classificationCeiling: DataClassification;
  readonly displayName: string;
  readonly id: string;
  readonly latestSnapshotAt?: string;
  readonly latestSnapshotId?: string;
  readonly providerResourceId: string;
  readonly resourceKind: DeveloperResourceKindV1;
  readonly status: "active" | "revoked";
}

export interface DeveloperWorkspaceConnectionSummaryV1 {
  readonly checkedAt: string;
  readonly displayIdentity: string;
  readonly health?: DeveloperWorkspaceHealthSummaryV1;
  readonly id: string;
  readonly provider: DeveloperConnectionProviderV1;
  readonly resources: readonly DeveloperWorkspaceResourceSummaryV1[];
  readonly status: DeveloperConnectionStatusV1;
}

export interface DeveloperWorkspaceSnapshotSummaryV1 {
  readonly componentCount: number;
  readonly createdAt: string;
  readonly id: string;
  readonly manifestHash: string;
  readonly providers: readonly DeveloperConnectionProviderV1[];
  readonly status: SnapshotStatusV1;
}

export interface DeveloperChangeMapNodeV1 {
  readonly evidenceCount: number;
  readonly family: EvidenceGraphNodeFamilyV1;
  readonly freshness: EvidenceFreshnessStateV1 | "unavailable";
  readonly id: string;
  readonly label: string;
  readonly reason: string;
}

export interface DeveloperChangeMapEdgeV1 {
  readonly fromNodeId: string;
  readonly id: string;
  readonly label: string;
  readonly toNodeId: string;
}

export interface DeveloperChangeMapOmissionV1 {
  readonly code:
    | "budget_limited"
    | "no_evidence"
    | "not_connected"
    | "permission_limited"
    | "revoked"
    | "stale"
    | "truncated";
  readonly message: string;
  readonly provider?: DeveloperConnectionProviderV1;
}

export interface DeveloperWorkspaceViewV1 {
  readonly changeMap: {
    readonly edges: readonly DeveloperChangeMapEdgeV1[];
    readonly nodes: readonly DeveloperChangeMapNodeV1[];
    readonly omissions: readonly DeveloperChangeMapOmissionV1[];
  };
  readonly connections: readonly DeveloperWorkspaceConnectionSummaryV1[];
  readonly contractVersion: typeof DEVELOPER_WORKSPACE_V1_CONTRACT_VERSION;
  readonly generatedAt: string;
  readonly snapshots: readonly DeveloperWorkspaceSnapshotSummaryV1[];
  readonly workspaceId: string;
}

export function assertDeveloperWorkspaceViewV1(
  value: unknown,
): asserts value is DeveloperWorkspaceViewV1 {
  if (!isRecord(value)) throw new TypeError("Developer workspace is required.");
  assertExactKeys(
    value,
    [
      "changeMap",
      "connections",
      "contractVersion",
      "generatedAt",
      "snapshots",
      "workspaceId",
    ],
    "Developer workspace",
  );
  if (value.contractVersion !== DEVELOPER_WORKSPACE_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported developer workspace contract.");
  }
  assertIdentifier(value.workspaceId, "Developer workspace id");
  assertTimestamp(value.generatedAt, "Developer workspace generatedAt");
  assertBoundedArray(value.connections, 64, "Developer workspace connections");
  assertBoundedArray(value.snapshots, 1_000, "Developer workspace snapshots");
  if (!isRecord(value.changeMap)) {
    throw new TypeError("Developer change map is required.");
  }
  assertExactKeys(
    value.changeMap,
    ["edges", "nodes", "omissions"],
    "Developer change map",
  );
  assertBoundedArray(value.changeMap.nodes, 16, "Developer change map nodes");
  assertBoundedArray(value.changeMap.edges, 32, "Developer change map edges");
  assertBoundedArray(
    value.changeMap.omissions,
    64,
    "Developer change map omissions",
  );
  for (const connection of value.connections) assertConnection(connection);
  for (const snapshot of value.snapshots) assertSnapshot(snapshot);
  for (const node of value.changeMap.nodes) assertNode(node);
  for (const edge of value.changeMap.edges) assertEdge(edge);
  for (const omission of value.changeMap.omissions) assertOmission(omission);
}

function assertConnection(value: unknown): void {
  if (!isRecord(value)) throw new TypeError("Connection summary is invalid.");
  assertExactKeys(
    value,
    [
      "checkedAt",
      "displayIdentity",
      "health",
      "id",
      "provider",
      "resources",
      "status",
    ],
    "Connection summary",
  );
  assertIdentifier(value.id, "Connection summary id");
  assertTimestamp(value.checkedAt, "Connection summary checkedAt");
  assertBoundedText(value.displayIdentity, 500, "Connection display identity");
  assertEnumValue(value.provider, PROVIDERS, "Connection provider");
  assertEnumValue(value.status, CONNECTION_STATUSES, "Connection status");
  assertBoundedArray(value.resources, 512, "Connection resources");
  for (const resource of value.resources) assertResource(resource);
  if (value.health !== undefined) assertHealth(value.health);
}

function assertHealth(value: unknown): void {
  if (!isRecord(value)) throw new TypeError("Connection health is invalid.");
  assertExactKeys(
    value,
    ["checkedAt", "errorCode", "lastSuccessfulSyncAt", "retryAt", "status"],
    "Connection health",
  );
  assertTimestamp(value.checkedAt, "Connection health checkedAt");
  if (value.lastSuccessfulSyncAt !== undefined) {
    assertTimestamp(value.lastSuccessfulSyncAt, "Connection health last sync");
  }
  if (value.retryAt !== undefined) {
    assertTimestamp(value.retryAt, "Connection health retryAt");
  }
  assertEnumValue(
    value.status,
    CONNECTION_STATUSES,
    "Connection health status",
  );
  if (value.errorCode !== undefined) {
    assertEnumValue(
      value.errorCode,
      HEALTH_ERROR_CODES,
      "Connection health error code",
    );
  }
}

function assertResource(value: unknown): void {
  if (!isRecord(value)) throw new TypeError("Connection resource is invalid.");
  assertExactKeys(
    value,
    [
      "checkedAt",
      "classificationCeiling",
      "displayName",
      "id",
      "latestSnapshotAt",
      "latestSnapshotId",
      "providerResourceId",
      "resourceKind",
      "status",
    ],
    "Connection resource",
  );
  assertIdentifier(value.id, "Connection resource id");
  assertTimestamp(value.checkedAt, "Connection resource checkedAt");
  assertBoundedText(value.displayName, 500, "Connection resource display name");
  assertBoundedText(
    value.providerResourceId,
    500,
    "Connection provider resource id",
  );
  assertEnumValue(
    value.resourceKind,
    RESOURCE_KINDS,
    "Connection resource kind",
  );
  assertEnumValue(
    value.classificationCeiling,
    CLASSIFICATIONS,
    "Connection classification",
  );
  assertEnumValue(
    value.status,
    ["active", "revoked"] as const,
    "Connection resource status",
  );
  if (value.latestSnapshotAt !== undefined) {
    assertTimestamp(
      value.latestSnapshotAt,
      "Connection resource latest snapshot",
    );
  }
  if (value.latestSnapshotId !== undefined) {
    assertIdentifier(value.latestSnapshotId, "Connection latest snapshot id");
  }
}

function assertSnapshot(value: unknown): void {
  if (!isRecord(value)) throw new TypeError("Snapshot summary is invalid.");
  assertExactKeys(
    value,
    [
      "componentCount",
      "createdAt",
      "id",
      "manifestHash",
      "providers",
      "status",
    ],
    "Snapshot summary",
  );
  assertIdentifier(value.id, "Snapshot summary id");
  assertTimestamp(value.createdAt, "Snapshot summary createdAt");
  assertSha256(value.manifestHash, "Snapshot summary manifestHash");
  if (
    typeof value.componentCount !== "number" ||
    !Number.isSafeInteger(value.componentCount) ||
    value.componentCount < 1
  ) {
    throw new TypeError("Snapshot component count is invalid.");
  }
  assertBoundedArray(value.providers, 32, "Snapshot providers");
  for (const provider of value.providers) {
    assertEnumValue(provider, PROVIDERS, "Snapshot provider");
  }
  assertEnumValue(value.status, SNAPSHOT_STATUSES, "Snapshot status");
}

function assertNode(value: unknown): void {
  if (!isRecord(value)) throw new TypeError("Change map node is invalid.");
  assertExactKeys(
    value,
    ["evidenceCount", "family", "freshness", "id", "label", "reason"],
    "Change map node",
  );
  assertIdentifier(value.id, "Change map node id");
  assertNonEmptyString(value.label, "Change map node label");
  assertNonEmptyString(value.reason, "Change map node reason");
  assertEnumValue(value.family, GRAPH_FAMILIES, "Change map node family");
  assertEnumValue(
    value.freshness,
    FRESHNESS_STATES,
    "Change map node freshness",
  );
  if (
    typeof value.evidenceCount !== "number" ||
    !Number.isSafeInteger(value.evidenceCount) ||
    value.evidenceCount < 0
  ) {
    throw new TypeError("Change map evidence count is invalid.");
  }
}

function assertEdge(value: unknown): void {
  if (!isRecord(value)) throw new TypeError("Change map edge is invalid.");
  assertExactKeys(
    value,
    ["fromNodeId", "id", "label", "toNodeId"],
    "Change map edge",
  );
  assertIdentifier(value.id, "Change map edge id");
  assertIdentifier(value.fromNodeId, "Change map edge source");
  assertIdentifier(value.toNodeId, "Change map edge target");
  assertNonEmptyString(value.label, "Change map edge label");
}

function assertOmission(value: unknown): void {
  if (!isRecord(value)) throw new TypeError("Change map omission is invalid.");
  assertExactKeys(
    value,
    ["code", "message", "provider"],
    "Change map omission",
  );
  assertEnumValue(value.code, OMISSION_CODES, "Change map omission code");
  assertBoundedText(value.message, 1_000, "Change map omission message");
  if (value.provider !== undefined) {
    assertEnumValue(value.provider, PROVIDERS, "Change map omission provider");
  }
}

function assertBoundedText(
  value: unknown,
  maximum: number,
  label: string,
): void {
  assertNonEmptyString(value, label);
  if (value.length > maximum || value !== value.trim()) {
    throw new TypeError(`${label} exceeds its bounded limit.`);
  }
}

function assertEnumValue<T extends string>(
  value: unknown,
  values: readonly T[],
  label: string,
): asserts value is T {
  if (typeof value !== "string" || !values.includes(value as T)) {
    throw new TypeError(`${label} is unsupported.`);
  }
}

function assertBoundedArray(
  value: unknown,
  maximum: number,
  label: string,
): asserts value is readonly unknown[] {
  if (!Array.isArray(value) || value.length > maximum) {
    throw new TypeError(`${label} are invalid.`);
  }
}
