import { createHash, timingSafeEqual } from "node:crypto";

import {
  DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  GITHUB_CONFIDENTIAL_EGRESS_POLICY_VERSION_V1,
  GITHUB_CONNECTION_RECONCILIATION_PHASES_V1,
  DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1,
  DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
  assertSnapshotEvidenceMembershipV1,
  assertSnapshotEvidenceSummaryV2,
  assertDeveloperEvidenceWorkingSetReconciliationV1,
  DEVELOPER_EVIDENCE_MEMBERSHIP_V1_CONTRACT_VERSION,
  DEVELOPER_EVIDENCE_SUMMARY_V2_CONTRACT_VERSION,
  DEVELOPER_EVIDENCE_WORKING_SET_RECONCILIATION_V1_CONTRACT_VERSION,
  assertDeveloperGitHubDiscoveryCacheV1,
  DEVELOPER_WORKSPACE_V1_CONTRACT_VERSION,
  assertCanonicalScopeV2,
  assertConfidentialRepositoryEgressConsentV1,
  assertGitHubConnectionReconciliationJournalEntryV1,
  assertGitHubRepositoryGrantHealthV1,
  assertConnectionCapabilityManifestV1,
  assertConnectionProfileV1,
  assertConnectorPermissionSnapshotV1,
  assertDeveloperConnectorHealthV1,
  assertDeveloperConnectorSyncCursorV1,
  assertDeveloperWorkspaceViewV1,
  githubConnectionMayBeReauthorisedV1,
  githubConnectionMayResolveReadAuthorityV1,
  assertEvidenceEnvelopeV1,
  assertEvidenceGraphEdgeV1,
  assertEvidenceGraphNodeV1,
  assertEvidenceRetrievalEligibilityV1,
  assertRepositoryIndexResultV1,
  assertResourceGrantAgainstManifestV1,
  assertResourceGrantV1,
  assertSnapshotIdentityV1,
  type CanonicalScopeV2,
  type ConnectionCapabilityManifestV1,
  type ConnectionProfileV1,
  type ConfidentialRepositoryEgressConsentV1,
  type ConnectorConnection,
  type ConnectorPermissionSnapshotV1,
  type DeveloperConnectorHealthV1,
  type DeveloperConnectorSyncCursorV1,
  type DeveloperReadMethodV1,
  type DeveloperWorkspaceViewV1,
  type GitHubConnectionReconciliationJournalEntryV1,
  type GitHubRepositoryGrantHealthV1,
  type EvidenceEnvelopeV1,
  type EvidenceGraphAnchorV1,
  type JsonValue,
  type MicrosoftSourceRecord,
  type ResourceGrantV1,
  type RepositoryIndexResultV1,
  type SnapshotIdentityV1,
  type SnapshotEvidenceMembershipV1,
  type SnapshotEvidenceSummaryV2,
  type SnapshotComponentV1,
  type DeveloperEvidenceWorkingSetReconciliationV1,
  type DeveloperGitHubDiscoveryCacheV1,
  type EvidenceFamilyV1,
  type SnapshotEvidenceFamilySummaryV2,
  type SnapshotEvidenceGrantSummaryV2,
} from "@teyrin/contracts";
import {
  resolveLocalStatePolicy,
  stableJson,
  type LocalStateFreelistStats,
  type LocalStateStore,
  type LocalStateVacuumIfBloatedOptions,
  type LocalStateVacuumIfBloatedReport,
} from "@teyrin/local-state";
import {
  MICROSOFT_EVIDENCE_STATE_VERSION,
  validateEvidenceState,
  type MicrosoftEvidenceState,
  type MicrosoftEvidenceRootState,
} from "@teyrin/microsoft-evidence";
import { githubConnectionReconciliationEntryHashV1 } from "./github-connection-reconciliation-v1.js";

export {
  githubConnectionReconciliationEntryHashV1,
  type UnsignedGitHubConnectionReconciliationJournalEntryV1,
} from "./github-connection-reconciliation-v1.js";
export {
  providerDestinationDigestV1,
  type ProviderDestinationBindingV1,
} from "./provider-destination-digest-v1.js";

export {
  createDeveloperConnectorManifestV2,
  openDeveloperSourceV2,
  projectDeveloperAccountV2,
  projectDeveloperConnectorStateV2,
  projectDeveloperGenerationV2,
  projectDeveloperGrantV2,
  type DeveloperConnectorManifestProjectionOptionsV2,
  type DeveloperConnectorStateV2,
  type DeveloperProjectionRepositoryV2,
} from "./connection-fabric-v2.js";
export {
  DEVELOPER_INTELLIGENCE_MAX_INDEXED_FILES,
  DEVELOPER_INTELLIGENCE_MAX_INDEXED_FILE_BYTES,
  filterIndexableRepositoryFilesV1,
  shouldSkipIndexedFilePathV1,
  type IndexedFileFilterOptionsV1,
  type IndexedFileSkipReasonV1,
} from "./storage-hygiene.js";

/**
 * Tables that belong to the account rather than to one workspace.
 *
 * A connection is something a person made with a provider; a grant is what one
 * workspace may read through it. Scoping the connection to a workspace meant
 * every workspace needed its own sign-in and accumulated its own credentials,
 * which is not what "connect once, grant per workspace" says.
 */
/**
 * The workspace identifier connection rows are written under.
 *
 * A real identifier rather than an empty one, because the scope contract
 * requires a workspace; it is fixed so that every workspace resolves the same
 * connections.
 */
/**
 * Returns the one canonical scope used by account-owned connection records.
 *
 * Callers may supply an active workspace scope only as authenticated principal
 * evidence. The originating workspace is deliberately discarded so it cannot
 * become a durable authority label on an account connection.
 */
export function canonicalAccountConnectionScope(
  scope: CanonicalScopeV2,
): CanonicalScopeV2 {
  assertCanonicalScopeV2(scope, "Account connection scope");
  return deepFreeze({
    tenantId: scope.tenantId,
    userId: scope.userId,
    workspaceId: DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1,
  });
}

const ACCOUNT_SCOPED_TABLES: ReadonlySet<string> = new Set([
  "developer_connection_profiles_v1",
  "developer_connection_profile_index_v1",
  "developer_connector_health_v1",
  "developer_account_connection_migrations_v1",
  "developer_github_discovery_cache_v1",
]);

const PROFILE_TABLE = "developer_connection_profiles_v1";
const PROFILE_INDEX_TABLE = "developer_connection_profile_index_v1";
const PROFILE_INDEX_RESOURCE = "connection_profiles";
const GRANT_TABLE = "developer_resource_grants_v1";
const GRANT_INDEX_TABLE = "developer_resource_grant_index_v1";
const GRANT_INDEX_RESOURCE = "resource_grants";
const PERMISSION_TABLE = "developer_permission_snapshots_v1";
const HEALTH_TABLE = "developer_connector_health_v1";
const GITHUB_DISCOVERY_CACHE_TABLE = "developer_github_discovery_cache_v1";
const GRANT_HEALTH_TABLE = "developer_repository_grant_health_v1";
const CONFIDENTIAL_EGRESS_CONSENT_TABLE =
  "developer_confidential_repository_egress_consents_v1";
const CONFIDENTIAL_EGRESS_CONSENT_INDEX_TABLE =
  "developer_confidential_repository_egress_consent_index_v1";
const CONFIDENTIAL_EGRESS_CONSENT_INDEX_RESOURCE =
  "confidential_repository_egress_consents";
const GITHUB_RECONCILIATION_JOURNAL_TABLE =
  "developer_github_connection_reconciliation_journal_v1";
const GITHUB_RECONCILIATION_JOURNAL_INDEX_TABLE =
  "developer_github_connection_reconciliation_journal_index_v1";
const GITHUB_RECONCILIATION_JOURNAL_INDEX_RESOURCE =
  "github_connection_reconciliation_journals";
const ACCOUNT_CONNECTION_MIGRATION_TABLE =
  "developer_account_connection_migrations_v1";
const ACCOUNT_CONNECTION_MIGRATION_VERSION = "2026-08-21" as const;
const CURSOR_TABLE = "developer_connector_cursors_v1";
const PAYLOAD_TABLE = "developer_evidence_payloads_v1";
const ENVELOPE_TABLE = "developer_evidence_envelopes_v1";
const EVIDENCE_STATE_TABLE = "developer_evidence_state_v1";
const EVIDENCE_INDEX_TABLE = "developer_evidence_index_v1";
const EVIDENCE_INDEX_RESOURCE = "evidence_envelopes";
/**
 * Which evidence belongs to which snapshot.
 *
 * Without this every read of one snapshot had to load and decrypt the whole
 * store and then filter in memory, because membership was only recorded
 * inside the envelopes themselves. A review reads one snapshot; it should
 * pay for one snapshot.
 */
const EVIDENCE_BY_SNAPSHOT_TABLE = "developer_evidence_by_snapshot_v1";
/**
 * What a snapshot contains, counted once when it is captured.
 *
 * The change map wants per-family counts and a freshness rollup, and was
 * reading every record to produce a handful of numbers. Evidence freshness is
 * written at capture and never mutated afterwards, so counting once is exactly
 * as correct as counting every time, and does not grow with the store.
 */
const EVIDENCE_SUMMARY_TABLE = "developer_evidence_summary_v1";
const SNAPSHOT_TABLE = "developer_evidence_snapshots_v1";
const SNAPSHOT_STATE_TABLE = "developer_evidence_snapshot_state_v1";
const SNAPSHOT_INDEX_TABLE = "developer_evidence_snapshot_index_v1";
const SNAPSHOT_INDEX_RESOURCE = "evidence_snapshots";
const EVIDENCE_WORKING_SET_RECONCILIATION_TABLE =
  "developer_evidence_working_set_reconciliation_v1";
const EVIDENCE_WORKING_SET_RECONCILIATION_RESOURCE =
  "evidence_working_set_reconciliation";
const GENERATION_TABLE = "developer_evidence_generations_v1";
const MICROSOFT_BRIDGE_TABLE = "developer_microsoft_bridge_v1";
const MICROSOFT_BRIDGE_RESOURCE = "microsoft_bridge";
const REPOSITORY_INDEX_TABLE = "developer_repository_indexes_v1";
const REPOSITORY_INDEX_COMMIT_TABLE = "developer_repository_index_commits_v1";
const MAX_CONNECTIONS = 64;
const MAX_GRANTS = 512;
const MAX_CONFIDENTIAL_EGRESS_CONSENTS = 1_024;
const MAX_GITHUB_RECONCILIATION_JOURNALS = 128;
/**
 * One GitHub snapshot alone can contribute `MAX_TREE_ENTRIES` (10 000) file
 * records plus repository, commit, pull-request and check records, so the
 * workspace-wide evidence index must sit well above a single snapshot.
 */
const MAX_EVIDENCE = 50_000;
const MAX_SNAPSHOTS = 1_000;
/**
 * How many snapshots per grant stay in the working index.
 *
 * The store is append-only and keeps every generation for audit. The index is
 * the working set, and it is what every read walks - so superseded snapshots
 * are retired from it rather than left to accumulate until the index hits its
 * bound and indexing stops working altogether.
 */
const RETAINED_SNAPSHOTS_PER_GRANT = 3;
const MAX_PAYLOAD_BYTES = 64_000_000;
const MICROSOFT_STALE_AFTER_MS = 24 * 60 * 60 * 1_000;
/**
 * Avoid rewriting thousands of identical `developer_evidence_state_v1` rows on
 * frequent background syncs when the stored freshness window is still fresh and
 * has moved by less than this threshold.
 */
const FRESHNESS_REFRESH_MIN_DELTA_MS = 6 * 60 * 60 * 1_000;
/** Cap per-snapshot generation idempotency receipts so re-syncs stay bounded. */
const MAX_GENERATION_RECEIPTS_PER_SNAPSHOT = 4;

type LocalStateTransaction = Parameters<
  Parameters<LocalStateStore["transaction"]>[0]
>[0];

interface StoredMutation<T> {
  readonly requestHash: string;
  readonly value: T;
}

interface IdentifierIndexV1 {
  readonly ids: readonly string[];
}

interface SnapshotMembershipReadV1 {
  readonly evidenceIds: readonly string[];
  readonly present: boolean;
}

interface SnapshotRetentionPlanV1 {
  readonly canPhysicallyPurge: boolean;
  readonly evidenceIds: readonly string[];
  readonly removableEvidenceIds: readonly string[];
  readonly retiredSnapshotIds: readonly string[];
  readonly snapshotIds: readonly string[];
}

export interface DeveloperStorageCompactionReportV1 {
  readonly backupRemoved: boolean;
  readonly bytesAfter: number;
  readonly bytesBefore: number;
  readonly prunedEvidenceRows: number;
  readonly prunedPayloadRows: number;
  readonly prunedSnapshotRows: number;
  readonly prunedSupersededRows: number;
  readonly quickCheck: string;
  readonly vacuumed: boolean;
  readonly walBytesAfter: number;
}
export interface DeveloperAccountConnectionMigrationV1 {
  readonly appliedAt: string;
  readonly contractVersion: typeof ACCOUNT_CONNECTION_MIGRATION_VERSION;
  readonly legacyWorkspaceIds: readonly string[];
  readonly legacyRowsRetainedForRollback: true;
  readonly migratedProfileIds: readonly string[];
  readonly profileIds: readonly string[];
  readonly restorations: readonly DeveloperAccountConnectionRestorationV1[];
  readonly rollbackHash?: string;
  readonly rolledBackAt?: string;
  readonly sourceHash: string;
  readonly status: "applied" | "not_required" | "rolled_back";
  readonly targetHash: string;
}

export interface DeveloperAccountConnectionRestorationV1 {
  readonly canonicalProfileHash: string;
  readonly legacyProfile: ConnectionProfileV1;
  readonly legacyProfileHash: string;
  readonly profileId: string;
}

interface EvidenceGenerationRecordV1 {
  readonly commitHash: string;
  readonly cursorIds: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly snapshotId: string;
}

/**
 * Evidence identity is content-addressed, but freshness and the bound
 * permission snapshot are current-state facts that a later re-observation of
 * the same content must be able to refresh. They are therefore stored beside
 * the immutable envelope rather than inside it, and overlaid on read.
 */
interface EvidenceStateV1 {
  readonly freshness: EvidenceEnvelopeV1["freshness"];
  readonly permissionSnapshot: ConnectorPermissionSnapshotV1;
}

/** Completeness can change when the same snapshot identity is re-observed. */
interface SnapshotStateV1 {
  readonly status: SnapshotIdentityV1["status"];
}

export interface DeveloperEvidencePayloadV1 {
  readonly bytesBase64: string;
  readonly mimeType: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface DeveloperEvidenceEntryV1 {
  readonly envelope: EvidenceEnvelopeV1;
  readonly payload: DeveloperEvidencePayloadV1;
}

export interface DeveloperEvidenceGenerationV1 {
  readonly cursors: readonly DeveloperConnectorSyncCursorV1[];
  readonly entries: readonly DeveloperEvidenceEntryV1[];
  readonly snapshot: SnapshotIdentityV1;
}

export interface DeveloperEvidenceReadV1 {
  readonly envelope: EvidenceEnvelopeV1;
  readonly payload: DeveloperEvidencePayloadV1;
}

export interface DeveloperSnapshotEvidenceV1 {
  readonly entries: readonly DeveloperEvidenceReadV1[];
  readonly snapshot: SnapshotIdentityV1;
}

export interface DeveloperReadAuthorityV1 {
  readonly connection: ConnectionProfileV1;
  readonly grant: ResourceGrantV1;
  readonly manifest: ConnectionCapabilityManifestV1;
  readonly permission: ConnectorPermissionSnapshotV1;
}

/**
 * Read-only migration proof derived from current canonical repository authority.
 * It intentionally contains no credential, scope, grant locator, or content.
 */
export interface LegacyGitHubPrincipalProofV1 {
  readonly checkedAt: string;
  readonly providerPrincipalId: string;
}

export interface ResolveConfidentialRepositoryEgressConsentV1 {
  readonly consentId: string;
  readonly destinationModel: string;
  readonly destinationProfileDigest: string;
  readonly destinationProfileId: string;
  readonly destinationProviderId: string;
  readonly policyVersion: typeof GITHUB_CONFIDENTIAL_EGRESS_POLICY_VERSION_V1;
}

export interface MicrosoftBridgeMarkerV1 {
  readonly active: boolean;
  readonly appliedAt: string;
  readonly connectionCount: number;
  readonly evidenceCount: number;
  readonly grantCount: number;
  readonly manifestHash: string;
  readonly reason?: "integrity_failure" | "operator_disabled" | "rollback";
  readonly snapshotId?: string;
  readonly sourceHash: string;
  readonly sourceVersion: typeof MICROSOFT_EVIDENCE_STATE_VERSION;
}

export interface MicrosoftDeveloperProjectionV1 {
  readonly entries: readonly DeveloperEvidenceEntryV1[];
  readonly grants: readonly ResourceGrantV1[];
  readonly marker: MicrosoftBridgeMarkerV1;
  readonly permissions: readonly ConnectorPermissionSnapshotV1[];
  readonly profiles: readonly ConnectionProfileV1[];
  readonly snapshot?: SnapshotIdentityV1;
}

function assertRepositorySignal(
  signal: AbortSignal | undefined,
  stage: string,
): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : new DOMException(
        "The evidence operation was cancelled while " + stage + ".",
        "AbortError",
      );
}

export class DeveloperIntelligenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeveloperIntelligenceError";
  }
}

/** @deprecated use the strict per-grant V2 projection. */
export type SnapshotEvidenceSummaryV1 = SnapshotEvidenceSummaryV2;

const CHANGE_MAP_FAMILIES = [
  "intent",
  "code",
  "verification",
  "data",
  "deployment",
  "runtime",
] as const;

/**
 * Produces the bounded renderer-safe Development workspace projection. It
 * exposes no payload, provider locator, credential, principal or raw scope.
 */
export function buildDeveloperWorkspaceViewV1(
  repository: DeveloperIntelligenceRepository,
  workspaceId: string,
  now = new Date(),
): DeveloperWorkspaceViewV1 {
  assertIdentifier(workspaceId, "Development workspace id");
  const snapshots = repository
    .listSnapshots()
    .slice()
    .sort((left, right) => {
      const created = compareCodePoints(right.createdAt, left.createdAt);
      return created !== 0 ? created : compareCodePoints(right.id, left.id);
    });
  const grants = repository.listGrants();
  const latestByGrant = new Map<
    string,
    { readonly createdAt: string; readonly id: string }
  >();
  for (const snapshot of snapshots) {
    for (const component of snapshot.components) {
      if (!latestByGrant.has(component.resourceGrantId)) {
        latestByGrant.set(component.resourceGrantId, {
          createdAt: snapshot.createdAt,
          id: snapshot.id,
        });
      }
    }
  }
  // The change map describes what is in scope now, so it covers the current
  // snapshot of each grant rather than every snapshot ever captured. Counting
  // superseded copies inflated the totals it displayed.
  //
  // Counts come from the summary written when a snapshot was captured, so
  // rendering a handful of numbers no longer means loading and decrypting
  // every record behind them. Snapshots older than summaries have none, and
  // those alone are still counted the slow way until they are superseded.
  // Only grants that are still readable. A revoked grant's evidence is not in
  // scope, and its last snapshot is never re-indexed, so including it meant a
  // permanently un-summarised snapshot that had to be counted the slow way on
  // every single read - which is how this view stayed slow after the counts
  // were supposed to make it fast.
  const readableGrantIds = new Set(
    grants
      .filter((grant) => grant.status === "active")
      .map((grant) => grant.id),
  );
  const currentSnapshotIds = [
    ...new Set(
      [...latestByGrant.entries()]
        .filter(([grantId]) => readableGrantIds.has(grantId))
        .map(([, entry]) => entry.id),
    ),
  ];
  // A snapshot with no summary predates them. It is reported as uncounted
  // rather than read: loading every record to produce a number froze the app
  // for minutes, and one index replaces the estimate with a real count.
  let uncountedSnapshots = 0;
  const summaries: SnapshotEvidenceSummaryV1[] = [];
  const familyTotals = new Map<string, number>();
  const familyFreshness = new Map<string, "fresh" | "stale" | "revoked">();
  const notFresh = new Map<string, number>();
  const truncated = new Map<string, number>();
  const activeGrantIds = new Set(readableGrantIds);
  for (const snapshotId of currentSnapshotIds) {
    const summary = repository.summariseSnapshot(snapshotId);
    const snapshot = snapshots.find((candidate) => candidate.id === snapshotId);
    if (!summary || !snapshot) {
      uncountedSnapshots += 1;
      continue;
    }
    let countedGrant = false;
    for (const component of snapshot.components) {
      if (!activeGrantIds.has(component.resourceGrantId)) continue;
      if (latestByGrant.get(component.resourceGrantId)?.id !== snapshot.id)
        continue;
      const grantSummary = summary.byGrant[component.resourceGrantId];
      if (!grantSummary) continue;
      countedGrant = true;
      if (!summaries.includes(summary)) summaries.push(summary);
      for (const [family, familySummary] of Object.entries(
        grantSummary.byFamily,
      )) {
        familyTotals.set(
          family,
          (familyTotals.get(family) ?? 0) + familySummary.total,
        );
        const stale =
          familySummary.earliestStaleAfter !== undefined &&
          Date.parse(familySummary.earliestStaleAfter) <= now.getTime();
        const next = familySummary.revoked
          ? "revoked"
          : stale
            ? "stale"
            : "fresh";
        const previous = familyFreshness.get(family);
        familyFreshness.set(
          family,
          previous === "revoked" || next === "revoked"
            ? "revoked"
            : previous === "stale" || next === "stale"
              ? "stale"
              : "fresh",
        );
      }
      for (const [provider, count] of Object.entries(
        grantSummary.notFreshByProvider,
      )) {
        notFresh.set(provider, (notFresh.get(provider) ?? 0) + count);
      }
      for (const [provider, count] of Object.entries(
        grantSummary.truncatedByProvider,
      )) {
        truncated.set(provider, (truncated.get(provider) ?? 0) + count);
      }
    }
    if (!countedGrant) uncountedSnapshots += 1;
  }
  const connections = repository
    .listConnections()
    .slice()
    .sort((left, right) => compareCodePoints(left.provider, right.provider))
    .map((connection) => {
      const health = repository.health(connection.id);
      return {
        checkedAt: connection.checkedAt,
        displayIdentity: connection.displayIdentity,
        ...(health
          ? {
              health: {
                checkedAt: health.checkedAt,
                ...(health.errorCode ? { errorCode: health.errorCode } : {}),
                ...(health.lastSuccessfulSyncAt
                  ? { lastSuccessfulSyncAt: health.lastSuccessfulSyncAt }
                  : {}),
                ...(health.retryAt ? { retryAt: health.retryAt } : {}),
                status: health.status,
              },
            }
          : {}),
        id: connection.id,
        provider: connection.provider,
        resources: grants
          .filter((grant) => grant.connectionId === connection.id)
          .map((grant) => {
            const latest = latestByGrant.get(grant.id);
            return {
              checkedAt: grant.checkedAt,
              classificationCeiling: grant.classificationCeiling,
              displayName: grant.displayName,
              id: grant.id,
              ...(latest
                ? {
                    latestSnapshotAt: latest.createdAt,
                    latestSnapshotId: latest.id,
                  }
                : {}),
              providerResourceId: grant.providerResourceId,
              resourceKind: grant.resourceKind,
              status: grant.status,
            };
          })
          .sort((left, right) =>
            compareCodePoints(left.displayName, right.displayName),
          ),
        status: connection.status,
      };
    });
  const nodes = CHANGE_MAP_FAMILIES.map((family) => {
    const count = familyTotals.get(family) ?? 0;
    const freshness = familyFreshness.get(family) ?? "unavailable";
    return {
      evidenceCount: count,
      family,
      freshness,
      id: `change_${family}`,
      label: changeMapLabel(family),
      reason: count
        ? `${count} immutable evidence record${count === 1 ? "" : "s"} included.`
        : "No eligible evidence is present in the current workspace snapshots.",
    } as const;
  });
  const activeNodes = nodes.filter((node) => node.evidenceCount > 0);
  const edges = activeNodes.slice(1).map((node, index) => ({
    fromNodeId: activeNodes[index]!.id,
    id: `change_edge_${activeNodes[index]!.family}_${node.family}`,
    label: "supported by current snapshot",
    toNodeId: node.id,
  }));
  const omissions: Array<
    DeveloperWorkspaceViewV1["changeMap"]["omissions"][number]
  > = [];
  for (const provider of ["github", "supabase", "cloudflare"] as const) {
    if (!connections.some((connection) => connection.provider === provider)) {
      omissions.push({
        code: "not_connected",
        message: `${providerLabel(provider)} is not connected to this workspace.`,
        provider,
      });
    }
  }
  // Counted per provider rather than listed per record. Naming every record
  // produced a list as long as the evidence itself, which nobody could read
  // and which meant loading all of it to write.
  for (const [provider, count] of notFresh) {
    omissions.push({
      code: "stale",
      message: `${providerLabel(provider as ConnectionProfileV1["provider"])} has ${count} evidence record${count === 1 ? "" : "s"} that is no longer eligible as fresh evidence.`,
      provider: provider as ConnectionProfileV1["provider"],
    });
  }
  if (uncountedSnapshots > 0) {
    omissions.push({
      code: "stale",
      message: `${uncountedSnapshots} snapshot${uncountedSnapshots === 1 ? "" : "s"} predate${uncountedSnapshots === 1 ? "s" : ""} evidence counting and are not included. Indexing again counts them.`,
      provider: "github",
    });
  }
  for (const [provider, count] of truncated) {
    omissions.push({
      code: "truncated",
      message: `${providerLabel(provider as ConnectionProfileV1["provider"])} has ${count} evidence record${count === 1 ? "" : "s"} explicitly truncated by its bounded connector.`,
      provider: provider as ConnectionProfileV1["provider"],
    });
  }
  const result: DeveloperWorkspaceViewV1 = {
    changeMap: { edges, nodes, omissions: omissions.slice(0, 64) },
    connections,
    contractVersion: DEVELOPER_WORKSPACE_V1_CONTRACT_VERSION,
    generatedAt: now.toISOString(),
    snapshots: snapshots.map((snapshot) => ({
      componentCount: snapshot.components.length,
      createdAt: snapshot.createdAt,
      id: snapshot.id,
      manifestHash: snapshot.manifestHash,
      providers: [...new Set(snapshot.components.map((item) => item.provider))],
      status: snapshot.status,
    })),
    workspaceId,
  };
  assertDeveloperWorkspaceViewV1(result);
  return deepFreeze(result);
}

function evidenceFamily(
  kind: EvidenceEnvelopeV1["kind"],
): (typeof CHANGE_MAP_FAMILIES)[number] | "review" {
  if (["issue", "requirement"].includes(kind)) return "intent";
  if (
    ["check", "test", "verification", "workflow", "security_alert"].includes(
      kind,
    )
  )
    return "verification";
  if (["migration", "rls_policy", "schema", "table", "view"].includes(kind))
    return "data";
  if (
    ["binding", "deployment", "release", "route", "worker_function"].includes(
      kind,
    )
  )
    return "deployment";
  if (
    [
      "runtime_event",
      "runtime_issue",
      "runtime_log_cluster",
      "runtime_trace",
    ].includes(kind)
  )
    return "runtime";
  if (
    [
      "file",
      "commit",
      "dependency",
      "pull_request",
      "repository",
      "symbol",
    ].includes(kind)
  )
    return "code";
  return "review";
}

function buildSnapshotEvidenceSummaryV2(
  snapshotId: string,
  capturedAt: string,
  components: readonly SnapshotComponentV1[],
  envelopes: readonly EvidenceEnvelopeV1[],
): SnapshotEvidenceSummaryV2 {
  const byGrant: Record<string, SnapshotEvidenceGrantSummaryV2> = {};
  for (const component of components) {
    byGrant[component.resourceGrantId] = {
      byFamily: {},
      notFreshByProvider: {},
      revokedAtCapture: false,
      total: 0,
      truncatedByProvider: {},
    };
  }
  for (const envelope of envelopes) {
    const existing = byGrant[envelope.resourceGrantId];
    if (!existing) {
      throw new DeveloperIntelligenceError(
        "Evidence generation contains an unrepresented resource grant.",
      );
    }
    const byFamily = existing.byFamily;
    const family = evidenceFamily(envelope.kind) as EvidenceFamilyV1;
    const currentFamily = byFamily[family];
    const staleAfter = envelope.freshness.staleAfter;
    const familySummary: SnapshotEvidenceFamilySummaryV2 = {
      ...(currentFamily?.earliestStaleAfter === undefined ||
      staleAfter < currentFamily.earliestStaleAfter
        ? { earliestStaleAfter: staleAfter }
        : { earliestStaleAfter: currentFamily.earliestStaleAfter }),
      revoked:
        (currentFamily?.revoked ?? false) ||
        envelope.freshness.state === "revoked",
      total: (currentFamily?.total ?? 0) + 1,
      truncated:
        (currentFamily?.truncated ?? 0) +
        (envelope.truncation.truncated ? 1 : 0),
    };
    const notFreshByProvider = { ...(existing?.notFreshByProvider ?? {}) };
    const truncatedByProvider = { ...(existing?.truncatedByProvider ?? {}) };
    if (envelope.freshness.state !== "fresh") {
      notFreshByProvider[envelope.provider] =
        (notFreshByProvider[envelope.provider] ?? 0) + 1;
    }
    if (envelope.truncation.truncated) {
      truncatedByProvider[envelope.provider] =
        (truncatedByProvider[envelope.provider] ?? 0) + 1;
    }
    byGrant[envelope.resourceGrantId] = {
      byFamily: { ...byFamily, [family]: familySummary },
      notFreshByProvider,
      revokedAtCapture:
        (existing?.revokedAtCapture ?? false) ||
        envelope.permissionSnapshot.status !== "active" ||
        envelope.freshness.state === "revoked",
      total: (existing?.total ?? 0) + 1,
      truncatedByProvider,
    };
  }
  return {
    byGrant,
    capturedAt,
    contractVersion: DEVELOPER_EVIDENCE_SUMMARY_V2_CONTRACT_VERSION,
    snapshotId,
    total: envelopes.length,
  };
}
function changeMapLabel(family: (typeof CHANGE_MAP_FAMILIES)[number]): string {
  const labels = {
    code: "Code change",
    data: "Data policy",
    deployment: "Deployment",
    intent: "Intent",
    runtime: "Runtime evidence",
    verification: "Verification",
  } as const;
  return labels[family];
}

/**
 * Keyed rather than chained so a provider added to the contract fails the build
 * here until it is named, instead of being labelled as whichever provider
 * happened to be the final branch.
 */
const PROVIDER_LABELS: Readonly<
  Record<ConnectionProfileV1["provider"], string>
> = {
  cloudflare: "Cloudflare",
  github: "GitHub",
  microsoft: "Microsoft",
  notion: "Notion",
  sentry: "Sentry",
  supabase: "Supabase",
};

function providerLabel(provider: ConnectionProfileV1["provider"]): string {
  return PROVIDER_LABELS[provider];
}

export function developerCapabilityManifestHashV1(
  manifest: Omit<ConnectionCapabilityManifestV1, "manifestHash">,
): string {
  return sha256(stableJson(manifest));
}

export function developerPermissionSnapshotHashV1(
  permission: Omit<ConnectorPermissionSnapshotV1, "hash">,
): string {
  return sha256(stableJson(permission));
}

const microsoftManifestSeed = {
  allowedMethods: [
    "microsoft.files.read",
    "microsoft.identity.read",
    "microsoft.mail.read",
    "microsoft.sites.read",
  ],
  contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  dataClasses: ["source_content"],
  deniedCapabilities: [
    "arbitrary.command",
    "microsoft.files.write",
    "microsoft.mail.send",
    "microsoft.sites.write",
    "secret.read",
  ],
  id: "manifest_microsoft_read_v1",
  limits: {
    maxItemsPerRequest: 100,
    maxResponseBytes: 8_388_608,
    timeoutMs: 30_000,
  },
  provider: "microsoft",
  resourceKinds: ["microsoft_drive", "microsoft_mail_folder"],
  reviewedAt: "2026-08-14T00:00:00.000Z",
} as const;

export const MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1: ConnectionCapabilityManifestV1 =
  deepFreeze({
    ...microsoftManifestSeed,
    manifestHash: developerCapabilityManifestHashV1(microsoftManifestSeed),
  });

assertConnectionCapabilityManifestV1(
  MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1,
);

/**
 * Encrypted canonical repository for the closed read-only connection fabric.
 * The scope is constructor-owned and no method accepts a replacement label.
 */
export class DeveloperIntelligenceRepository {
  readonly #manifests: ReadonlyMap<string, ConnectionCapabilityManifestV1>;
  readonly #scope: CanonicalScopeV2;
  #legacyMembershipCache?: ReadonlyMap<string, readonly string[]>;
  /** The same account, with a fixed workspace so every workspace sees it. */
  readonly #accountScope: CanonicalScopeV2;
  readonly #store: LocalStateStore;

  constructor(options: {
    readonly manifests: readonly ConnectionCapabilityManifestV1[];
    readonly scope: CanonicalScopeV2;
    readonly store: LocalStateStore;
  }) {
    assertCanonicalScopeV2(options.scope, "Developer intelligence scope");
    if (options.manifests.length < 1 || options.manifests.length > 32) {
      throw new DeveloperIntelligenceError(
        "Developer intelligence requires bounded compiled manifests.",
      );
    }
    const manifests = new Map<string, ConnectionCapabilityManifestV1>();
    for (const supplied of options.manifests) {
      assertConnectionCapabilityManifestV1(supplied);
      const manifest = jsonClone(supplied);
      const { manifestHash, ...unsigned } = manifest;
      if (manifestHash !== developerCapabilityManifestHashV1(unsigned)) {
        throw new DeveloperIntelligenceError(
          "Developer capability manifest hash does not match its content.",
        );
      }
      if (manifests.has(manifest.id)) {
        throw new DeveloperIntelligenceError(
          "Developer capability manifest identifiers must be unique.",
        );
      }
      manifests.set(manifest.id, deepFreeze(manifest));
    }
    this.#manifests = manifests;
    this.#scope = { ...options.scope };
    this.#accountScope = canonicalAccountConnectionScope(options.scope);
    this.#store = options.store;
    this.migrateLegacyConnectionProfiles();
  }

  upsertConnection(
    profile: ConnectionProfileV1,
    idempotencyKey: string,
  ): ConnectionProfileV1 {
    assertConnectionProfileV1(profile);
    this.#assertConnectionScope(profile);
    const canonicalProfile = this.#canonicalConnectionProfile(profile);
    const manifest = this.#manifestForProfile(canonicalProfile);
    return this.#store.transaction((transaction) => {
      const current = this.#currentProfile(canonicalProfile.id, transaction);
      if (current) {
        if (
          current.provider !== canonicalProfile.provider ||
          current.authType !== canonicalProfile.authType ||
          current.capabilityManifestId !==
            canonicalProfile.capabilityManifestId ||
          current.capabilityManifestHash !==
            canonicalProfile.capabilityManifestHash
        ) {
          throw new DeveloperIntelligenceError(
            "Connection authority fields are immutable.",
          );
        }
        if (
          current.status === "revoked" &&
          canonicalProfile.status !== "revoked"
        ) {
          throw new DeveloperIntelligenceError(
            "A revoked connection cannot be reactivated in place.",
          );
        }
      }
      if (manifest.provider !== canonicalProfile.provider) {
        throw new DeveloperIntelligenceError(
          "Connection manifest provider does not match.",
        );
      }
      const stored = this.#appendMutation(
        transaction,
        PROFILE_TABLE,
        canonicalProfile.id,
        canonicalProfile,
        idempotencyKey,
      );
      this.#addIndexId(
        transaction,
        PROFILE_INDEX_TABLE,
        PROFILE_INDEX_RESOURCE,
        canonicalProfile.id,
        MAX_CONNECTIONS,
      );
      return stored;
    });
  }

  /**
   * Adds the stable numeric GitHub principal to one legacy profile after the
   * connector has verified it. This is the only permitted in-place authority
   * binding for a profile that predates providerPrincipalId.
   */
  bindLegacyGitHubProviderPrincipal(
    connectionId: string,
    providerPrincipalId: string,
    displayIdentity: string,
    checkedAt: string,
    idempotencyKey: string,
  ): ConnectionProfileV1 {
    assertIdentifier(connectionId, "Connection id");
    assertTimestamp(checkedAt, "Connection checkedAt");
    if (!/^[1-9][0-9]{0,19}$/u.test(providerPrincipalId)) {
      throw new DeveloperIntelligenceError(
        "GitHub provider principal must be a stable positive decimal id.",
      );
    }
    return this.#store.transaction((transaction) => {
      const current = this.#requireProfile(connectionId, transaction);
      if (current.provider !== "github" || current.status === "revoked") {
        throw new DeveloperIntelligenceError(
          "Only a non-revoked GitHub connection can bind a legacy principal.",
        );
      }
      const bound: ConnectionProfileV1 = this.#canonicalConnectionProfile({
        ...current,
        checkedAt,
        displayIdentity,
        providerPrincipalId,
      });
      assertConnectionProfileV1(bound);
      if (current.providerPrincipalId !== undefined) {
        if (stableJson(current) === stableJson(bound)) return current;
        throw new DeveloperIntelligenceError(
          "GitHub provider principal is already bound and immutable.",
        );
      }
      return this.#appendMutation(
        transaction,
        PROFILE_TABLE,
        current.id,
        bound,
        idempotencyKey,
      );
    });
  }

  /**
   * Commits only a verified GitHub device-flow repair. Generic upsert remains
   * immutable and revoked or principal-changing repairs always fail closed.
   */
  reauthoriseGitHubConnection(
    profile: ConnectionProfileV1,
    idempotencyKey: string,
  ): ConnectionProfileV1 {
    assertConnectionProfileV1(profile);
    this.#assertConnectionScope(profile);
    const replacement = this.#canonicalConnectionProfile(profile);
    if (replacement.provider !== "github") {
      throw new DeveloperIntelligenceError(
        "GitHub reauthorisation requires a GitHub connection profile.",
      );
    }
    return this.#store.transaction((transaction) => {
      const current = this.#requireProfile(replacement.id, transaction);
      if (
        current.provider !== "github" ||
        !githubConnectionMayBeReauthorisedV1(current.status)
      ) {
        throw new DeveloperIntelligenceError(
          "GitHub connection status does not permit reauthorisation.",
        );
      }
      if (
        current.providerPrincipalId === undefined ||
        replacement.providerPrincipalId === undefined ||
        current.providerPrincipalId !== replacement.providerPrincipalId
      ) {
        throw new DeveloperIntelligenceError(
          "GitHub reauthorisation changed or could not prove the stable provider principal.",
        );
      }
      if (
        replacement.authType !== "oauth_device" ||
        (current.authType !== "personal_token" &&
          current.authType !== "oauth_device")
      ) {
        throw new DeveloperIntelligenceError(
          "GitHub reauthorisation only permits personal-token migration or device-token rotation.",
        );
      }
      if (
        replacement.status !== "connected" &&
        replacement.status !== "degraded"
      ) {
        throw new DeveloperIntelligenceError(
          "A reauthorised GitHub connection must commit a usable status.",
        );
      }
      if (
        current.createdAt !== replacement.createdAt ||
        current.capabilityManifestId !== replacement.capabilityManifestId ||
        current.capabilityManifestHash !== replacement.capabilityManifestHash
      ) {
        throw new DeveloperIntelligenceError(
          "GitHub reauthorisation changed immutable connection authority.",
        );
      }
      this.#manifestForProfile(replacement);
      return this.#appendMutation(
        transaction,
        PROFILE_TABLE,
        replacement.id,
        replacement,
        idempotencyKey,
      );
    });
  }

  upsertGrant(grant: ResourceGrantV1, idempotencyKey: string): ResourceGrantV1 {
    assertResourceGrantV1(grant);
    this.#assertScope(grant.scope, "Resource grant");
    return this.#store.transaction((transaction) => {
      const profile = this.#requireProfile(grant.connectionId, transaction);
      const manifest = this.#manifestForProfile(profile);
      assertResourceGrantAgainstManifestV1(
        grant,
        profile,
        manifest,
        this.#scope,
      );
      const current = this.#currentGrant(grant.id, transaction);
      if (current) {
        if (
          current.connectionId !== grant.connectionId ||
          current.provider !== grant.provider ||
          current.providerResourceId !== grant.providerResourceId ||
          current.resourceKind !== grant.resourceKind ||
          stableJson(current.selectors) !== stableJson(grant.selectors)
        ) {
          throw new DeveloperIntelligenceError(
            "Resource grant authority fields are immutable.",
          );
        }
        if (current.status === "revoked" && grant.status !== "revoked") {
          throw new DeveloperIntelligenceError(
            "A revoked resource grant cannot be reactivated in place.",
          );
        }
      }
      const stored = this.#appendMutation(
        transaction,
        GRANT_TABLE,
        grant.id,
        grant,
        idempotencyKey,
      );
      this.#addIndexId(
        transaction,
        GRANT_INDEX_TABLE,
        GRANT_INDEX_RESOURCE,
        grant.id,
        MAX_GRANTS,
      );
      return stored;
    });
  }

  recordPermission(
    permission: ConnectorPermissionSnapshotV1,
    idempotencyKey: string,
  ): ConnectorPermissionSnapshotV1 {
    assertConnectorPermissionSnapshotV1(permission);
    assertPermissionHash(permission);
    return this.#store.transaction((transaction) => {
      const grant = this.#requireGrant(permission.resourceGrantId, transaction);
      if (grant.connectionId !== permission.connectionId) {
        throw new DeveloperIntelligenceError(
          "Permission snapshot escaped its resource grant.",
        );
      }
      this.#requireProfile(permission.connectionId, transaction);
      return this.#appendMutation(
        transaction,
        PERMISSION_TABLE,
        permission.resourceGrantId,
        permission,
        idempotencyKey,
      );
    });
  }

  /** @deprecated Use recordAccountHealth for connection-level health. */
  recordHealth(
    health: DeveloperConnectorHealthV1,
    idempotencyKey: string,
  ): DeveloperConnectorHealthV1 {
    return this.recordAccountHealth(health, idempotencyKey);
  }

  recordAccountHealth(
    health: DeveloperConnectorHealthV1,
    idempotencyKey: string,
  ): DeveloperConnectorHealthV1 {
    assertDeveloperConnectorHealthV1(health);
    return this.#store.transaction((transaction) => {
      this.#requireProfile(health.connectionId, transaction);
      return this.#appendMutation(
        transaction,
        HEALTH_TABLE,
        health.connectionId,
        health,
        idempotencyKey,
      );
    });
  }

  recordGrantHealth(
    health: GitHubRepositoryGrantHealthV1,
    idempotencyKey: string,
  ): GitHubRepositoryGrantHealthV1 {
    assertGitHubRepositoryGrantHealthV1(health);
    return this.#store.transaction((transaction) => {
      const grant = this.#requireGrant(health.resourceGrantId, transaction);
      const connection = this.#requireProfile(health.connectionId, transaction);
      if (
        connection.provider !== "github" ||
        grant.provider !== "github" ||
        grant.connectionId !== connection.id
      ) {
        throw new DeveloperIntelligenceError(
          "Repository grant health does not match its GitHub authority.",
        );
      }
      return this.#appendMutation(
        transaction,
        GRANT_HEALTH_TABLE,
        health.resourceGrantId,
        health,
        idempotencyKey,
      );
    });
  }

  revokeGrant(
    grantId: string,
    revokedAt: string,
    idempotencyKey: string,
  ): ResourceGrantV1 {
    assertIdentifier(grantId, "Resource grant id");
    assertTimestamp(revokedAt, "Resource grant revokedAt");
    return this.#store.transaction((transaction) => {
      const current = this.#requireGrant(grantId, transaction);
      if (current.status === "revoked") return current;
      const revoked: ResourceGrantV1 = {
        ...current,
        checkedAt: revokedAt,
        revokedAt,
        status: "revoked",
      };
      assertResourceGrantV1(revoked);
      return this.#appendMutation(
        transaction,
        GRANT_TABLE,
        grantId,
        revoked,
        idempotencyKey,
      );
    });
  }

  /**
   * Revokes a connection and every grant beneath it in one local transaction.
   * This is the canonical read-authority cut-off; credential deletion happens
   * afterwards and can be retried without reviving access.
   */
  revokeConnection(
    connectionId: string,
    revokedAt: string,
    idempotencyKey: string,
  ): ConnectionProfileV1 {
    assertIdentifier(connectionId, "Connection id");
    assertTimestamp(revokedAt, "Connection revokedAt");
    return this.#store.transaction((transaction) => {
      const current = this.#requireProfile(connectionId, transaction);
      if (current.status === "revoked") return current;
      for (const grantId of this.#indexIds(
        GRANT_INDEX_TABLE,
        GRANT_INDEX_RESOURCE,
        transaction,
      )) {
        const grant = this.#requireGrant(grantId, transaction);
        if (grant.connectionId !== connectionId || grant.status === "revoked") {
          continue;
        }
        this.#appendMutation(
          transaction,
          GRANT_TABLE,
          grant.id,
          {
            ...grant,
            checkedAt: revokedAt,
            revokedAt,
            status: "revoked",
          },
          `${idempotencyKey}_grant_${grant.id}`,
        );
      }
      const profile: ConnectionProfileV1 = {
        ...current,
        checkedAt: revokedAt,
        status: "revoked",
      };
      this.#appendMutation(
        transaction,
        PROFILE_TABLE,
        profile.id,
        profile,
        `${idempotencyKey}_profile`,
      );
      this.#appendMutation(
        transaction,
        HEALTH_TABLE,
        profile.id,
        {
          checkedAt: revokedAt,
          connectionId: profile.id,
          contractVersion: profile.contractVersion,
          status: "revoked",
        },
        `${idempotencyKey}_health`,
      );
      return profile;
    });
  }

  listConnections(): readonly ConnectionProfileV1[] {
    return this.#indexIds(PROFILE_INDEX_TABLE, PROFILE_INDEX_RESOURCE).map(
      (id) => this.#requireProfile(id),
    );
  }

  /**
   * Canonicalises GitHub rows that pre-date account-owned connection scope.
   *
   * The legacy payload already lives under the canonical account storage key;
   * only its embedded scope still names the workspace that signed in. A new
   * canonical mutation and encrypted audit marker commit in one transaction.
   * Older mutations remain append-only rollback evidence, and workspace grants
   * and evidence are neither read nor moved.
   */
  migrateLegacyConnectionProfiles(
    now = new Date(),
  ): DeveloperAccountConnectionMigrationV1 {
    if (!Number.isFinite(now.getTime())) {
      throw new DeveloperIntelligenceError(
        "Account connection migration time is invalid.",
      );
    }
    return this.#store.transaction((transaction) =>
      this.#migrateLegacyConnectionProfiles(transaction, now),
    );
  }

  /**
   * Restores every GitHub profile changed by the account-scope migration.
   *
   * Rollback is an append-only, transactional state transition. It restores
   * only the exact profile payloads committed in the migration marker and
   * refuses to overwrite a profile that has changed since migration. Grants,
   * permissions, evidence, health and credentials are outside this operation.
   */
  rollbackLegacyConnectionProfiles(
    now = new Date(),
  ): DeveloperAccountConnectionMigrationV1 {
    if (!Number.isFinite(now.getTime())) {
      throw new DeveloperIntelligenceError(
        "Account connection rollback time is invalid.",
      );
    }
    return this.#store.transaction((transaction) =>
      this.#rollbackLegacyConnectionProfiles(transaction, now),
    );
  }

  accountConnectionMigrationStatus():
    DeveloperAccountConnectionMigrationV1 | undefined {
    const marker = this.#latestMutation<DeveloperAccountConnectionMigrationV1>(
      ACCOUNT_CONNECTION_MIGRATION_TABLE,
      this.#accountConnectionMigrationResourceId(),
    );
    if (!marker) return undefined;
    this.#assertAccountConnectionMigration(marker);
    return deepFreeze(jsonClone(marker));
  }

  listGrants(): readonly ResourceGrantV1[] {
    return this.#indexIds(GRANT_INDEX_TABLE, GRANT_INDEX_RESOURCE).map((id) =>
      this.#requireGrant(id),
    );
  }

  /** @deprecated Use accountHealth for connection-level health. */
  health(connectionId: string): DeveloperConnectorHealthV1 | undefined {
    return this.accountHealth(connectionId);
  }

  accountHealth(connectionId: string): DeveloperConnectorHealthV1 | undefined {
    assertIdentifier(connectionId, "Connection id");
    return this.#latestMutation<DeveloperConnectorHealthV1>(
      HEALTH_TABLE,
      connectionId,
    );
  }

  /** Returns the encrypted account-scoped last-known-good GitHub discovery cache. */
  getGitHubDiscoveryCache(
    connectionId: string,
  ): DeveloperGitHubDiscoveryCacheV1 | undefined {
    assertIdentifier(connectionId, "GitHub discovery cache connectionId");
    const cache = this.#latestMutation<DeveloperGitHubDiscoveryCacheV1>(
      GITHUB_DISCOVERY_CACHE_TABLE,
      connectionId,
    );
    if (!cache) return undefined;
    assertDeveloperGitHubDiscoveryCacheV1(cache);
    return deepFreeze(jsonClone(cache));
  }

  /** Persists repository metadata only; this row never grants read authority. */
  saveGitHubDiscoveryCache(
    cache: DeveloperGitHubDiscoveryCacheV1,
    idempotencyKey: string,
  ): DeveloperGitHubDiscoveryCacheV1 {
    assertDeveloperGitHubDiscoveryCacheV1(cache);
    assertIdentifier(idempotencyKey, "GitHub discovery cache idempotencyKey");
    return this.#store.transaction((transaction) => {
      const profile = this.#requireProfile(cache.connectionId, transaction);
      if (profile.provider !== "github") {
        throw new DeveloperIntelligenceError(
          "GitHub discovery cache must belong to a GitHub connection.",
        );
      }
      return this.#appendMutation(
        transaction,
        GITHUB_DISCOVERY_CACHE_TABLE,
        cache.connectionId,
        cache,
        idempotencyKey,
      );
    });
  }

  /** Marks a cache stale without deleting its last-known-good display data. */
  invalidateGitHubDiscoveryCache(
    connectionId: string,
    staleAt: string,
    idempotencyKey: string,
  ): DeveloperGitHubDiscoveryCacheV1 | undefined {
    assertIdentifier(connectionId, "GitHub discovery cache connectionId");
    assertTimestamp(staleAt, "GitHub discovery cache staleAt");
    assertIdentifier(idempotencyKey, "GitHub discovery cache idempotencyKey");
    return this.#store.transaction((transaction) => {
      const current = this.#latestMutation<DeveloperGitHubDiscoveryCacheV1>(
        GITHUB_DISCOVERY_CACHE_TABLE,
        connectionId,
        transaction,
      );
      if (!current) return undefined;
      assertDeveloperGitHubDiscoveryCacheV1(current);
      const next = { ...current, staleAt };
      assertDeveloperGitHubDiscoveryCacheV1(next);
      return this.#appendMutation(
        transaction,
        GITHUB_DISCOVERY_CACHE_TABLE,
        connectionId,
        next,
        idempotencyKey,
      );
    });
  }

  grantHealth(
    resourceGrantId: string,
  ): GitHubRepositoryGrantHealthV1 | undefined {
    assertIdentifier(resourceGrantId, "Resource grant id");
    const health = this.#latestMutation<GitHubRepositoryGrantHealthV1>(
      GRANT_HEALTH_TABLE,
      resourceGrantId,
    );
    if (health) assertGitHubRepositoryGrantHealthV1(health);
    return health;
  }

  /**
   * Recovers GitHub's stable numeric principal from a legacy grant whose
   * permission was observed while the profile still lacked that binding.
   * This relaxes only the profile-principal equality check: every other live
   * scope, lifecycle, grant, permission, hash and expiry boundary still holds.
   */
  legacyGitHubPrincipalProof(
    connectionId: string,
    grantId: string,
    now = new Date(),
  ): LegacyGitHubPrincipalProofV1 {
    assertIdentifier(connectionId, "Connection id");
    assertIdentifier(grantId, "Resource grant id");
    if (!Number.isFinite(now.getTime())) {
      throw new DeveloperIntelligenceError(
        "Legacy GitHub principal proof time is invalid.",
      );
    }
    const connection = this.#requireProfile(connectionId);
    const grant = this.#requireGrant(grantId);
    const permission = this.#requirePermission(grant.id);
    if (
      connection.provider !== "github" ||
      connection.providerPrincipalId !== undefined ||
      !githubConnectionMayResolveReadAuthorityV1(connection.status) ||
      grant.provider !== "github" ||
      grant.resourceKind !== "github_repository" ||
      grant.connectionId !== connection.id ||
      grant.status !== "active" ||
      !grant.capabilityMethods.includes("github.repository.snapshot") ||
      permission.connectionId !== connection.id ||
      permission.resourceGrantId !== grant.id ||
      permission.status !== "active" ||
      (permission.expiresAt !== undefined &&
        Date.parse(permission.expiresAt) <= now.getTime()) ||
      !/^[1-9][0-9]{0,19}$/u.test(permission.providerPrincipalId)
    ) {
      throw new DeveloperIntelligenceError(
        "Legacy GitHub principal proof does not match current repository authority.",
      );
    }
    return deepFreeze({
      checkedAt: permission.checkedAt,
      providerPrincipalId: permission.providerPrincipalId,
    });
  }

  resolveReadAuthority(
    input: {
      readonly connectionId: string;
      readonly grantId: string;
      readonly method: unknown;
    },
    now: Date,
  ): DeveloperReadAuthorityV1 {
    return this.#resolveReadAuthority(input, now);
  }

  recordConfidentialRepositoryEgressConsent(
    consent: ConfidentialRepositoryEgressConsentV1,
    idempotencyKey: string,
    now = new Date(),
  ): ConfidentialRepositoryEgressConsentV1 {
    assertConfidentialRepositoryEgressConsentV1(consent);
    this.#assertScope(consent.scope, "Confidential repository egress consent");
    if (consent.status !== "active") {
      throw new DeveloperIntelligenceError(
        "New confidential repository egress consent must be active.",
      );
    }
    if (
      !Number.isFinite(now.getTime()) ||
      Date.parse(consent.createdAt) > now.getTime()
    ) {
      throw new DeveloperIntelligenceError(
        "Confidential repository egress consent time is invalid.",
      );
    }
    return this.#store.transaction((transaction) => {
      const current = this.#currentConfidentialEgressConsent(
        consent.id,
        transaction,
      );
      if (current?.status === "revoked") {
        throw new DeveloperIntelligenceError(
          "Confidential repository egress consent identity is immutable.",
        );
      }
      this.#assertConfidentialEgressAuthority(consent, now, transaction);
      const replay = transaction.byIdempotency<
        StoredMutation<ConfidentialRepositoryEgressConsentV1>
      >(
        CONFIDENTIAL_EGRESS_CONSENT_TABLE,
        this.#scope,
        consent.id,
        idempotencyKey,
      )?.payload;
      if (replay) {
        if (replay.requestHash !== sha256(stableJson(consent))) {
          throw new DeveloperIntelligenceError(
            "Idempotency key was reused with a changed payload.",
          );
        }
        return replay.value;
      }
      if (
        current &&
        stableJson(this.#confidentialEgressConsentIdentity(current)) !==
          stableJson(this.#confidentialEgressConsentIdentity(consent))
      ) {
        throw new DeveloperIntelligenceError(
          "Confidential repository egress consent identity is immutable.",
        );
      }
      const stored = this.#appendMutation(
        transaction,
        CONFIDENTIAL_EGRESS_CONSENT_TABLE,
        consent.id,
        consent,
        idempotencyKey,
      );
      this.#addIndexId(
        transaction,
        CONFIDENTIAL_EGRESS_CONSENT_INDEX_TABLE,
        CONFIDENTIAL_EGRESS_CONSENT_INDEX_RESOURCE,
        consent.id,
        MAX_CONFIDENTIAL_EGRESS_CONSENTS,
      );
      return stored;
    });
  }

  revokeConfidentialRepositoryEgressConsent(
    consentId: string,
    revokedAt: string,
    idempotencyKey: string,
  ): ConfidentialRepositoryEgressConsentV1 {
    assertIdentifier(consentId, "Confidential repository egress consent id");
    assertTimestamp(
      revokedAt,
      "Confidential repository egress consent revokedAt",
    );
    return this.#store.transaction((transaction) => {
      const current = this.#requireConfidentialEgressConsent(
        consentId,
        transaction,
      );
      if (current.status === "revoked") {
        if (current.revokedAt === revokedAt) return current;
        throw new DeveloperIntelligenceError(
          "Confidential repository egress consent revocation is immutable.",
        );
      }
      const revoked: ConfidentialRepositoryEgressConsentV1 = {
        ...current,
        revokedAt,
        status: "revoked",
      };
      assertConfidentialRepositoryEgressConsentV1(revoked);
      return this.#appendMutation(
        transaction,
        CONFIDENTIAL_EGRESS_CONSENT_TABLE,
        consentId,
        revoked,
        idempotencyKey,
      );
    });
  }

  resolveConfidentialRepositoryEgressConsent(
    input: ResolveConfidentialRepositoryEgressConsentV1,
    now: Date,
  ): ConfidentialRepositoryEgressConsentV1 {
    assertIdentifier(
      input.consentId,
      "Confidential repository egress consent id",
    );
    assertIdentifier(input.destinationProviderId, "Destination provider id");
    assertIdentifier(input.destinationProfileId, "Destination profile id");
    if (
      !/^(?:[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}|~[A-Za-z0-9][A-Za-z0-9._:/-]{0,158})$/u.test(
        input.destinationModel,
      ) ||
      input.destinationModel.includes("..") ||
      input.destinationModel.includes("//")
    ) {
      throw new DeveloperIntelligenceError(
        "Destination model must be a safe model slug.",
      );
    }
    if (!/^[a-f0-9]{64}$/u.test(input.destinationProfileDigest)) {
      throw new DeveloperIntelligenceError(
        "Destination profile digest must be a lowercase SHA-256 digest.",
      );
    }
    if (input.policyVersion !== GITHUB_CONFIDENTIAL_EGRESS_POLICY_VERSION_V1) {
      throw new DeveloperIntelligenceError(
        "Confidential repository egress policy version is unsupported.",
      );
    }
    if (!Number.isFinite(now.getTime())) {
      throw new DeveloperIntelligenceError(
        "Consent resolution time is invalid.",
      );
    }
    const consent = this.#requireConfidentialEgressConsent(input.consentId);
    if (
      consent.status !== "active" ||
      consent.destinationProviderId !== input.destinationProviderId ||
      consent.destinationProfileId !== input.destinationProfileId ||
      consent.destinationProfileDigest !== input.destinationProfileDigest ||
      consent.destinationModel !== input.destinationModel ||
      consent.policyVersion !== input.policyVersion
    ) {
      throw new DeveloperIntelligenceError(
        "No active confidential repository egress consent matches the exact destination.",
      );
    }
    this.#assertConfidentialEgressAuthority(consent, now);
    return deepFreeze(jsonClone(consent));
  }

  listConfidentialRepositoryEgressConsents(): readonly ConfidentialRepositoryEgressConsentV1[] {
    return this.#indexIds(
      CONFIDENTIAL_EGRESS_CONSENT_INDEX_TABLE,
      CONFIDENTIAL_EGRESS_CONSENT_INDEX_RESOURCE,
    ).map((id) => this.#requireConfidentialEgressConsent(id));
  }

  appendGitHubConnectionReconciliationEntry(
    entry: GitHubConnectionReconciliationJournalEntryV1,
    idempotencyKey: string,
  ): GitHubConnectionReconciliationJournalEntryV1 {
    assertGitHubConnectionReconciliationJournalEntryV1(entry);
    this.#assertScope(entry.scope, "GitHub connection reconciliation journal");
    if (
      githubConnectionReconciliationEntryHashV1({
        canonicalConnectionId: entry.canonicalConnectionId,
        connectionIds: entry.connectionIds,
        contractVersion: entry.contractVersion,
        journalId: entry.journalId,
        occurredAt: entry.occurredAt,
        phase: entry.phase,
        ...(entry.previousEntryHash === undefined
          ? {}
          : { previousEntryHash: entry.previousEntryHash }),
        provider: entry.provider,
        providerPrincipalId: entry.providerPrincipalId,
        scope: entry.scope,
      }) !== entry.entryHash
    ) {
      throw new DeveloperIntelligenceError(
        "GitHub connection reconciliation entry hash is invalid.",
      );
    }
    return this.#store.transaction((transaction) => {
      const replay = transaction.byIdempotency<
        StoredMutation<GitHubConnectionReconciliationJournalEntryV1>
      >(
        GITHUB_RECONCILIATION_JOURNAL_TABLE,
        this.#scope,
        entry.journalId,
        idempotencyKey,
      )?.payload;
      if (replay) {
        if (replay.requestHash !== sha256(stableJson(entry))) {
          throw new DeveloperIntelligenceError(
            "Idempotency key was reused with a changed payload.",
          );
        }
        return replay.value;
      }
      const existing = this.#githubConnectionReconciliationEntries(
        entry.journalId,
        transaction,
      );
      const previous = existing.at(-1);
      const expectedPhase =
        GITHUB_CONNECTION_RECONCILIATION_PHASES_V1[existing.length];
      if (expectedPhase === undefined || entry.phase !== expectedPhase) {
        throw new DeveloperIntelligenceError(
          "GitHub connection reconciliation phase is non-monotonic.",
        );
      }
      if (previous) {
        if (
          previous.entryHash !== entry.previousEntryHash ||
          previous.providerPrincipalId !== entry.providerPrincipalId ||
          previous.canonicalConnectionId !== entry.canonicalConnectionId ||
          stableJson(previous.connectionIds) !==
            stableJson(entry.connectionIds) ||
          Date.parse(entry.occurredAt) < Date.parse(previous.occurredAt)
        ) {
          throw new DeveloperIntelligenceError(
            "GitHub connection reconciliation chain identity is invalid.",
          );
        }
      }
      const stored = this.#appendMutation(
        transaction,
        GITHUB_RECONCILIATION_JOURNAL_TABLE,
        entry.journalId,
        entry,
        idempotencyKey,
      );
      this.#addIndexId(
        transaction,
        GITHUB_RECONCILIATION_JOURNAL_INDEX_TABLE,
        GITHUB_RECONCILIATION_JOURNAL_INDEX_RESOURCE,
        entry.journalId,
        MAX_GITHUB_RECONCILIATION_JOURNALS,
      );
      return stored;
    });
  }

  githubConnectionReconciliationStatus(
    journalId: string,
  ): GitHubConnectionReconciliationJournalEntryV1 | undefined {
    return this.#githubConnectionReconciliationEntries(journalId).at(-1);
  }

  listGitHubConnectionReconciliationEntries(
    journalId: string,
  ): readonly GitHubConnectionReconciliationJournalEntryV1[] {
    return this.#githubConnectionReconciliationEntries(journalId);
  }

  listGitHubConnectionReconciliationStatuses(): readonly GitHubConnectionReconciliationJournalEntryV1[] {
    return this.#indexIds(
      GITHUB_RECONCILIATION_JOURNAL_INDEX_TABLE,
      GITHUB_RECONCILIATION_JOURNAL_INDEX_RESOURCE,
    )
      .map((journalId) => this.githubConnectionReconciliationStatus(journalId))
      .filter(
        (entry): entry is GitHubConnectionReconciliationJournalEntryV1 =>
          entry !== undefined,
      );
  }

  commitEvidenceGeneration(
    generation: DeveloperEvidenceGenerationV1,
    idempotencyKey: string,
    now = new Date(),
  ): SnapshotIdentityV1 {
    this.#validateGenerationShape(generation);
    let purgedRows = 0;
    const snapshot = this.#store.transaction((transaction) => {
      const committed = this.#commitEvidence(
        transaction,
        generation,
        idempotencyKey,
        now,
      );
      purgedRows = committed.purgedRows;
      return committed.snapshot;
    });
    if (purgedRows > 0) {
      this.#store.checkpointWal("TRUNCATE");
    }
    return snapshot;
  }

  /**
   * Prunes retired snapshots (including snapshots owned solely by revoked
   * grants or exceeding the per-grant retention window), removes unreferenced
   * evidence envelopes, state rows, and payloads, prunes superseded rows of
   * replaceable index tables, and checkpoints/compacts SQLite storage.
   */
  pruneAndCheckpoint(
    options: { readonly vacuum?: boolean } = {},
  ): DeveloperStorageCompactionReportV1 {
    let prunedSnapshotRows = 0;
    let prunedEvidenceRows = 0;
    let prunedPayloadRows = 0;
    let prunedSupersededRows = 0;

    this.#store.transaction((transaction) => {
      const activeGrantIds = new Set(
        this.#indexIds(GRANT_INDEX_TABLE, GRANT_INDEX_RESOURCE, transaction)
          .map((id) => this.#currentGrant(id, transaction))
          .filter(
            (grant): grant is ResourceGrantV1 =>
              grant !== undefined && grant.status === "active",
          )
          .map((grant) => grant.id),
      );
      const existingSnapshotIds = [
        ...this.#indexIds(
          SNAPSHOT_INDEX_TABLE,
          SNAPSHOT_INDEX_RESOURCE,
          transaction,
        ),
      ];
      const existingSnapshots: SnapshotIdentityV1[] = [];
      for (const id of existingSnapshotIds) {
        const snapshot = this.#readSnapshot(id);
        if (snapshot) existingSnapshots.push(snapshot);
      }

      const snapshotsByGrant = new Map<string, SnapshotIdentityV1[]>();
      for (const snapshot of existingSnapshots) {
        for (const component of snapshot.components) {
          if (!activeGrantIds.has(component.resourceGrantId)) continue;
          const candidates =
            snapshotsByGrant.get(component.resourceGrantId) ?? [];
          if (!candidates.some((candidate) => candidate.id === snapshot.id)) {
            candidates.push(snapshot);
            snapshotsByGrant.set(component.resourceGrantId, candidates);
          }
        }
      }

      const newestFirst = (
        left: SnapshotIdentityV1,
        right: SnapshotIdentityV1,
      ) =>
        compareCodePoints(right.createdAt, left.createdAt) ||
        compareCodePoints(right.id, left.id);

      const retained = new Set<string>();
      for (const candidates of snapshotsByGrant.values()) {
        candidates.sort(newestFirst);
        for (const snapshot of candidates.slice(
          0,
          RETAINED_SNAPSHOTS_PER_GRANT,
        )) {
          retained.add(snapshot.id);
        }
      }

      const memberships = new Map<string, SnapshotMembershipReadV1>();
      const membershipFor = (snapshotId: string): SnapshotMembershipReadV1 => {
        const existing = memberships.get(snapshotId);
        if (existing) return existing;
        const value = this.#snapshotMembership(snapshotId, transaction);
        memberships.set(snapshotId, value);
        return value;
      };

      // Legacy snapshots without a membership record follow the same
      // newest-N-per-grant rule as every other snapshot. Retaining all of
      // them forever kept `unknownRetainedMembership` true, so no evidence
      // was ever removed and the database only grew. Evidence is still never
      // removed while a *retained* snapshot has unknown membership (below).

      const retainedSnapshotIds = existingSnapshots
        .filter((snapshot) => retained.has(snapshot.id))
        .map((snapshot) => snapshot.id)
        .sort(compareCodePoints);
      const retiredSnapshotIds = existingSnapshots
        .filter((snapshot) => !retained.has(snapshot.id))
        .map((snapshot) => snapshot.id)
        .sort(compareCodePoints);

      const protectedEvidence = new Set<string>();
      let unknownRetainedMembership = false;
      for (const snapshotId of retainedSnapshotIds) {
        const membership = membershipFor(snapshotId);
        if (!membership.present) {
          unknownRetainedMembership = true;
        } else {
          for (const id of membership.evidenceIds) protectedEvidence.add(id);
        }
      }

      const retiredEvidence = new Set<string>();
      for (const snapshotId of retiredSnapshotIds) {
        for (const id of membershipFor(snapshotId).evidenceIds) {
          retiredEvidence.add(id);
        }
      }

      const removableEvidenceIds = unknownRetainedMembership
        ? []
        : [...retiredEvidence]
            .filter((id) => !protectedEvidence.has(id))
            .sort(compareCodePoints);

      if (retiredSnapshotIds.length > 0) {
        const currentEvidenceIds = this.#indexIds(
          EVIDENCE_INDEX_TABLE,
          EVIDENCE_INDEX_RESOURCE,
          transaction,
        );
        const removableSet = new Set(removableEvidenceIds);
        const finalEvidenceIds = currentEvidenceIds
          .filter((id) => !removableSet.has(id))
          .sort(compareCodePoints);

        this.#replaceIndexIds(
          transaction,
          SNAPSHOT_INDEX_TABLE,
          SNAPSHOT_INDEX_RESOURCE,
          retainedSnapshotIds,
        );
        this.#replaceIndexIds(
          transaction,
          EVIDENCE_INDEX_TABLE,
          EVIDENCE_INDEX_RESOURCE,
          finalEvidenceIds,
        );

        if (!unknownRetainedMembership) {
          const purged = this.#purgeRetiredEvidenceAndSnapshots(
            transaction,
            retiredSnapshotIds,
            removableEvidenceIds,
            finalEvidenceIds,
          );
          prunedSnapshotRows += purged.snapshotRows;
          prunedEvidenceRows += purged.evidenceRows;
          prunedPayloadRows += purged.payloadRows;
        }
      }

      // Cap per-snapshot generation receipts for retained snapshots.
      for (const snapshotId of retainedSnapshotIds) {
        prunedSnapshotRows += transaction.pruneRetireableHistory(
          GENERATION_TABLE,
          this.#scope,
          snapshotId,
          MAX_GENERATION_RECEIPTS_PER_SNAPSHOT,
        );
      }

      // Prune any historical superseded rows in replaceable working indexes
      // and current metadata tables.
      const replaceableTargets: Array<
        readonly [string, CanonicalScopeV2, string]
      > = [
        [EVIDENCE_INDEX_TABLE, this.#scope, EVIDENCE_INDEX_RESOURCE],
        [SNAPSHOT_INDEX_TABLE, this.#scope, SNAPSHOT_INDEX_RESOURCE],
        [PROFILE_INDEX_TABLE, this.#accountScope, PROFILE_INDEX_RESOURCE],
        [GRANT_INDEX_TABLE, this.#scope, GRANT_INDEX_RESOURCE],
        [
          CONFIDENTIAL_EGRESS_CONSENT_INDEX_TABLE,
          this.#scope,
          CONFIDENTIAL_EGRESS_CONSENT_INDEX_RESOURCE,
        ],
        [
          GITHUB_RECONCILIATION_JOURNAL_INDEX_TABLE,
          this.#scope,
          GITHUB_RECONCILIATION_JOURNAL_INDEX_RESOURCE,
        ],
        [
          EVIDENCE_WORKING_SET_RECONCILIATION_TABLE,
          this.#scope,
          EVIDENCE_WORKING_SET_RECONCILIATION_RESOURCE,
        ],
        [MICROSOFT_BRIDGE_TABLE, this.#scope, MICROSOFT_BRIDGE_RESOURCE],
      ];
      for (const [table, scope, resourceId] of replaceableTargets) {
        prunedSupersededRows += transaction.pruneSuperseded(
          table,
          scope,
          resourceId,
        );
      }
      for (const profileId of this.#indexIds(
        PROFILE_INDEX_TABLE,
        PROFILE_INDEX_RESOURCE,
        transaction,
      )) {
        prunedSupersededRows += transaction.pruneSuperseded(
          PROFILE_TABLE,
          this.#accountScope,
          profileId,
        );
        prunedSupersededRows += transaction.pruneSuperseded(
          HEALTH_TABLE,
          this.#accountScope,
          profileId,
        );
        prunedSupersededRows += transaction.pruneSuperseded(
          GITHUB_DISCOVERY_CACHE_TABLE,
          this.#accountScope,
          profileId,
        );
      }
      for (const grantId of this.#indexIds(
        GRANT_INDEX_TABLE,
        GRANT_INDEX_RESOURCE,
        transaction,
      )) {
        prunedSupersededRows += transaction.pruneSuperseded(
          GRANT_TABLE,
          this.#scope,
          grantId,
        );
        prunedSupersededRows += transaction.pruneSuperseded(
          PERMISSION_TABLE,
          this.#scope,
          grantId,
        );
        prunedSupersededRows += transaction.pruneSuperseded(
          GRANT_HEALTH_TABLE,
          this.#scope,
          grantId,
        );
      }
    });

    const compact = this.#store.compactStorage(options);
    return {
      ...compact,
      prunedEvidenceRows,
      prunedPayloadRows,
      prunedSnapshotRows,
      prunedSupersededRows,
    };
  }

  /** Alias for `pruneAndCheckpoint` matching the runtime compaction surface. */
  compactStorage(
    options: { readonly vacuum?: boolean } = {},
  ): DeveloperStorageCompactionReportV1 {
    return this.pruneAndCheckpoint(options);
  }

  /** Returns SQLite freelist and file-size metrics for `developer-intelligence.sqlite`. */
  getFreelistStats(): LocalStateFreelistStats {
    return this.#store.getFreelistStats();
  }

  /**
   * Checkpoints the WAL and runs `VACUUM` + `PRAGMA quick_check(1)` when
   * `developer-intelligence.sqlite` exceeds the reclaimable-page bloat threshold.
   */
  vacuumIfBloated(
    options?: LocalStateVacuumIfBloatedOptions,
  ): LocalStateVacuumIfBloatedReport {
    return this.#store.vacuumIfBloated(options);
  }

  getEvidenceWorkingSetReconciliationV1():
    DeveloperEvidenceWorkingSetReconciliationV1 | undefined {
    const value = this.#latestRow<DeveloperEvidenceWorkingSetReconciliationV1>(
      EVIDENCE_WORKING_SET_RECONCILIATION_TABLE,
      EVIDENCE_WORKING_SET_RECONCILIATION_RESOURCE,
    );
    if (value === undefined) return undefined;
    try {
      assertDeveloperEvidenceWorkingSetReconciliationV1(value);
    } catch {
      throw new DeveloperIntelligenceError(
        "Evidence working-set reconciliation marker is invalid.",
      );
    }
    return deepFreeze(jsonClone(value));
  }

  /**
   * Reconciles the broad evidence working index against the retained snapshot
   * index exactly once. Immutable evidence, payload, snapshot, and membership
   * rows are never deleted; only the bounded working index is replaced.
   */
  reconcileEvidenceWorkingSetV1(
    input: {
      readonly signal?: AbortSignal;
      readonly now?: Date;
    } = {},
  ): DeveloperEvidenceWorkingSetReconciliationV1 {
    assertRepositorySignal(input.signal, "starting working-set reconciliation");
    const now = input.now ?? new Date();
    if (!(now instanceof Date) || Number.isNaN(now.getTime()))
      throw new DeveloperIntelligenceError(
        "Working-set reconciliation time is invalid.",
      );
    const existing = this.getEvidenceWorkingSetReconciliationV1();
    if (existing?.status === "completed") return existing;

    const previousEvidenceIds = [
      ...this.#indexIds(EVIDENCE_INDEX_TABLE, EVIDENCE_INDEX_RESOURCE),
    ];
    const workingSnapshotIds = [
      ...this.#indexIds(SNAPSHOT_INDEX_TABLE, SNAPSHOT_INDEX_RESOURCE),
    ];
    const sourceDigest = sha256(
      stableJson({
        evidenceIds: previousEvidenceIds,
        snapshotIds: workingSnapshotIds,
      }),
    );
    const planned: DeveloperEvidenceWorkingSetReconciliationV1 = {
      contractVersion:
        DEVELOPER_EVIDENCE_WORKING_SET_RECONCILIATION_V1_CONTRACT_VERSION,
      status: "planned",
      planned: true,
      reconciled: false,
      completed: false,
      startedAt:
        existing?.status === "planned" ? existing.startedAt : now.toISOString(),
      previousEvidenceCount: previousEvidenceIds.length,
      workingSnapshotCount: workingSnapshotIds.length,
      sourceDigest,
    };
    assertDeveloperEvidenceWorkingSetReconciliationV1(planned);
    if (
      !existing ||
      existing.status !== "planned" ||
      existing.sourceDigest !== sourceDigest ||
      existing.previousEvidenceCount !== previousEvidenceIds.length ||
      existing.workingSnapshotCount !== workingSnapshotIds.length
    ) {
      this.#store.transaction((transaction) => {
        this.#appendRow(
          transaction,
          EVIDENCE_WORKING_SET_RECONCILIATION_TABLE,
          EVIDENCE_WORKING_SET_RECONCILIATION_RESOURCE,
          planned,
        );
      });
    }

    const envelopes = new Map<string, EvidenceEnvelopeV1>();
    const snapshots = new Map<string, SnapshotIdentityV1>();
    const grouped = new Map<string, string[]>();
    for (const evidenceId of previousEvidenceIds) {
      assertRepositorySignal(input.signal, "reading working evidence");
      const envelope = this.#readEnvelope(evidenceId);
      if (!envelope)
        throw new DeveloperIntelligenceError(
          "Evidence working index is incomplete; reconciliation stopped.",
        );
      this.#assertScope(envelope.scope, "Evidence envelope");
      envelopes.set(evidenceId, envelope);
      const snapshotId = envelope.locator.snapshotId;
      if (!snapshots.has(snapshotId)) {
        const snapshot = this.#readSnapshot(snapshotId);
        if (!snapshot)
          throw new DeveloperIntelligenceError(
            "Evidence references a missing immutable snapshot; reconciliation stopped.",
          );
        this.#assertScope(snapshot.scope, "Evidence snapshot");
        snapshots.set(snapshotId, snapshot);
      }
      const ids = grouped.get(snapshotId);
      if (ids) ids.push(evidenceId);
      else grouped.set(snapshotId, [evidenceId]);
    }

    const backfills = new Map<string, readonly string[]>();
    const finalEvidence = new Set<string>();
    const validateEnvelope = (
      snapshot: SnapshotIdentityV1,
      envelope: EvidenceEnvelopeV1,
    ): void => {
      if (envelope.locator.snapshotId !== snapshot.id)
        throw new DeveloperIntelligenceError(
          "Evidence membership points at the wrong snapshot.",
        );
      const component = snapshot.components.find(
        (candidate) =>
          candidate.connectionId === envelope.connectionId &&
          candidate.resourceGrantId === envelope.resourceGrantId &&
          candidate.provider === envelope.provider,
      );
      if (
        !component ||
        component.evidenceGeneration !== envelope.freshness.generation
      )
        throw new DeveloperIntelligenceError(
          "Evidence is not represented by its immutable snapshot.",
        );
    };

    for (const snapshotId of workingSnapshotIds) {
      assertRepositorySignal(input.signal, "checking retained snapshots");
      let snapshot = snapshots.get(snapshotId);
      if (!snapshot) {
        snapshot = this.#readSnapshot(snapshotId);
        if (!snapshot)
          throw new DeveloperIntelligenceError(
            "Snapshot working index is incomplete; reconciliation stopped.",
          );
        this.#assertScope(snapshot.scope, "Evidence snapshot");
        snapshots.set(snapshotId, snapshot);
      }
      const groupedIds = (grouped.get(snapshotId) ?? [])
        .slice()
        .sort(compareCodePoints);
      const membership = this.#snapshotMembership(snapshotId);
      if (membership.present) {
        const membershipIds = [...membership.evidenceIds].sort(
          compareCodePoints,
        );
        for (const evidenceId of membershipIds) {
          assertRepositorySignal(input.signal, "checking snapshot membership");
          let envelope = envelopes.get(evidenceId);
          if (!envelope) {
            envelope = this.#readEnvelope(evidenceId);
            if (!envelope)
              throw new DeveloperIntelligenceError(
                "Snapshot membership references missing evidence; reconciliation stopped.",
              );
            this.#assertScope(envelope.scope, "Evidence envelope");
            envelopes.set(evidenceId, envelope);
            if (!snapshots.has(envelope.locator.snapshotId)) {
              const referenced = this.#readSnapshot(
                envelope.locator.snapshotId,
              );
              if (!referenced)
                throw new DeveloperIntelligenceError(
                  "Evidence references a missing immutable snapshot; reconciliation stopped.",
                );
              this.#assertScope(referenced.scope, "Evidence snapshot");
              snapshots.set(envelope.locator.snapshotId, referenced);
            }
          }
          validateEnvelope(snapshot, envelope);
          finalEvidence.add(evidenceId);
        }
        for (const evidenceId of groupedIds) {
          if (!membership.evidenceIds.includes(evidenceId))
            throw new DeveloperIntelligenceError(
              "Snapshot membership does not cover the working evidence index.",
            );
        }
      } else {
        for (const evidenceId of groupedIds) {
          const envelope = envelopes.get(evidenceId);
          if (!envelope)
            throw new DeveloperIntelligenceError(
              "Evidence grouping is incomplete; reconciliation stopped.",
            );
          validateEnvelope(snapshot, envelope);
          finalEvidence.add(evidenceId);
        }
        backfills.set(snapshotId, groupedIds);
      }
    }

    // An orphaned working evidence id is intentionally absent from the final
    // set because its immutable snapshot is no longer in the working index.
    if (finalEvidence.size > MAX_EVIDENCE)
      throw new DeveloperIntelligenceError(
        "Evidence working index exceeds its bounded limit after reconciliation.",
      );
    const finalEvidenceIds = [...finalEvidence].sort(compareCodePoints);
    assertRepositorySignal(
      input.signal,
      "committing working-set reconciliation",
    );
    const resultDigest = sha256(stableJson(finalEvidenceIds));
    const completed: DeveloperEvidenceWorkingSetReconciliationV1 = {
      contractVersion:
        DEVELOPER_EVIDENCE_WORKING_SET_RECONCILIATION_V1_CONTRACT_VERSION,
      status: "completed",
      planned: true,
      reconciled: true,
      completed: true,
      startedAt: planned.startedAt,
      completedAt: now.toISOString(),
      previousEvidenceCount: previousEvidenceIds.length,
      finalEvidenceCount: finalEvidenceIds.length,
      workingSnapshotCount: workingSnapshotIds.length,
      sourceDigest,
      resultDigest,
    };
    assertDeveloperEvidenceWorkingSetReconciliationV1(completed);
    this.#store.transaction((transaction) => {
      for (const [snapshotId, evidenceIds] of backfills) {
        this.#writeSnapshotMembership(transaction, snapshotId, evidenceIds);
      }
      this.#replaceIndexIds(
        transaction,
        EVIDENCE_INDEX_TABLE,
        EVIDENCE_INDEX_RESOURCE,
        finalEvidenceIds,
      );
      this.#appendRow(
        transaction,
        EVIDENCE_WORKING_SET_RECONCILIATION_TABLE,
        EVIDENCE_WORKING_SET_RECONCILIATION_RESOURCE,
        completed,
      );
    });
    this.#legacyMembershipCache = undefined;
    return deepFreeze(jsonClone(completed));
  }

  reconcileEvidenceWorkingIndexV1(
    input: { readonly signal?: AbortSignal; readonly now?: Date } = {},
  ): DeveloperEvidenceWorkingSetReconciliationV1 {
    return this.reconcileEvidenceWorkingSetV1(input);
  }

  readEvidence(evidenceId: string, now = new Date()): DeveloperEvidenceReadV1 {
    assertIdentifier(evidenceId, "Evidence id");
    const envelope = this.#readEnvelope(evidenceId);
    if (!envelope) {
      throw new DeveloperIntelligenceError(
        "Evidence is unavailable in this workspace.",
      );
    }
    const profile = this.#requireProfile(envelope.connectionId);
    const grant = this.#requireGrant(envelope.resourceGrantId);
    assertCanonicalProviderGrantAuthority(profile, grant);
    const currentPermission = this.#requirePermission(grant.id);
    if (
      currentPermission.hash !== envelope.permissionSnapshot.hash ||
      currentPermission.status !== envelope.permissionSnapshot.status
    ) {
      throw new DeveloperIntelligenceError(
        "Evidence permission snapshot is no longer current.",
      );
    }
    assertEvidenceRetrievalEligibilityV1(
      envelope,
      profile,
      grant,
      this.#scope,
      now,
    );
    const snapshot = this.#readSnapshot(envelope.locator.snapshotId);
    if (!snapshot || snapshot.status !== "complete") {
      throw new DeveloperIntelligenceError(
        "Evidence snapshot is incomplete or unavailable.",
      );
    }
    const component = snapshot.components.find(
      (candidate) =>
        candidate.connectionId === envelope.connectionId &&
        candidate.resourceGrantId === envelope.resourceGrantId,
    );
    if (
      !component ||
      component.evidenceGeneration !== envelope.freshness.generation
    ) {
      throw new DeveloperIntelligenceError(
        "Evidence is not represented by its immutable snapshot.",
      );
    }
    if (envelope.provider === "microsoft") {
      const marker = this.microsoftBridgeStatus();
      if (marker && !marker.active) {
        throw new DeveloperIntelligenceError(
          "Microsoft generic evidence projection is disabled.",
        );
      }
    }
    const payload = this.#store.read<DeveloperEvidencePayloadV1>(
      PAYLOAD_TABLE,
      this.#scope,
      envelope.payloadRef,
      1,
    )?.payload;
    if (!payload) {
      throw new DeveloperIntelligenceError("Evidence payload is incomplete.");
    }
    assertPayload(payload, envelope);
    return { envelope, payload };
  }

  /** Counts a snapshot as it is captured, so the change map need not read it. */
  #writeSnapshotSummary(
    transaction: LocalStateTransaction,
    generation: DeveloperEvidenceGenerationV1,
    evidenceStateChanged: boolean,
  ): void {
    const existing = this.#latestRow<unknown>(
      EVIDENCE_SUMMARY_TABLE,
      generation.snapshot.id,
      transaction,
    );
    if (
      !evidenceStateChanged &&
      existing !== undefined &&
      typeof existing === "object" &&
      existing !== null &&
      "contractVersion" in existing &&
      (existing as { contractVersion?: unknown }).contractVersion ===
        DEVELOPER_EVIDENCE_SUMMARY_V2_CONTRACT_VERSION &&
      (existing as { snapshotId?: unknown }).snapshotId ===
        generation.snapshot.id &&
      (existing as { total?: unknown }).total === generation.entries.length
    ) {
      return;
    }
    const summary = buildSnapshotEvidenceSummaryV2(
      generation.snapshot.id,
      generation.snapshot.createdAt,
      generation.snapshot.components,
      generation.entries.map((entry) => entry.envelope),
    );
    assertSnapshotEvidenceSummaryV2(summary);
    if (
      existing !== undefined &&
      stableJson(existing) === stableJson(summary)
    ) {
      return;
    }
    this.#appendRow(
      transaction,
      EVIDENCE_SUMMARY_TABLE,
      generation.snapshot.id,
      summary,
    );
    transaction.pruneRetireableHistory(
      EVIDENCE_SUMMARY_TABLE,
      this.#scope,
      generation.snapshot.id,
      1,
    );
  }

  /**
   * What a snapshot holds, without reading it.
   *
   * Provisional summaries written by the previous release are migrated only
   * when explicit snapshot membership is available.  A missing or malformed
   * projection is unknown, never a reason to scan the whole encrypted store.
   */
  summariseSnapshot(snapshotId: string): SnapshotEvidenceSummaryV1 | undefined {
    assertIdentifier(snapshotId, "Evidence snapshot id");
    const latest = this.#latestRow<unknown>(EVIDENCE_SUMMARY_TABLE, snapshotId);
    if (latest === undefined)
      return this.#migrateProvisionalSummary(snapshotId);
    if (
      typeof latest === "object" &&
      latest !== null &&
      "contractVersion" in latest &&
      (latest as { contractVersion?: unknown }).contractVersion ===
        DEVELOPER_EVIDENCE_SUMMARY_V2_CONTRACT_VERSION
    ) {
      try {
        assertSnapshotEvidenceSummaryV2(latest);
        if (latest.snapshotId !== snapshotId) return undefined;
        return latest;
      } catch {
        return undefined;
      }
    }
    return this.#migrateProvisionalSummary(snapshotId);
  }

  #migrateProvisionalSummary(
    snapshotId: string,
  ): SnapshotEvidenceSummaryV1 | undefined {
    const membership = this.#snapshotMembership(snapshotId);
    if (!membership.present) return undefined;
    const envelopes: EvidenceEnvelopeV1[] = [];
    for (const evidenceId of membership.evidenceIds) {
      const envelope = this.#readEnvelope(evidenceId);
      if (!envelope || envelope.locator.snapshotId !== snapshotId)
        return undefined;
      envelopes.push(envelope);
    }
    const snapshot = this.#readSnapshot(snapshotId);
    if (!snapshot) return undefined;
    const summary = buildSnapshotEvidenceSummaryV2(
      snapshotId,
      snapshot.createdAt,
      snapshot.components,
      envelopes,
    );
    try {
      assertSnapshotEvidenceSummaryV2(summary);
    } catch {
      return undefined;
    }
    this.#store.transaction((transaction) => {
      const current = this.#latestRow<unknown>(
        EVIDENCE_SUMMARY_TABLE,
        snapshotId,
        transaction,
      );
      if (
        current &&
        typeof current === "object" &&
        "contractVersion" in current &&
        (current as { contractVersion?: unknown }).contractVersion ===
          DEVELOPER_EVIDENCE_SUMMARY_V2_CONTRACT_VERSION
      ) {
        return;
      }
      this.#appendRow(transaction, EVIDENCE_SUMMARY_TABLE, snapshotId, summary);
    });
    return summary;
  }
  /**
   * Snapshot membership for generations written before it was recorded.
   *
   * Built from one walk of the store and then reused. It is a cache of
   * immutable facts - which snapshot an evidence record was captured under
   * never changes - so it does not need invalidating; anything written after
   * this point has a real index row and never reaches here.
   */
  #legacyMembership(): ReadonlyMap<string, readonly string[]> {
    if (this.#legacyMembershipCache) return this.#legacyMembershipCache;
    const membership = new Map<string, string[]>();
    for (const envelope of this.listEvidence()) {
      const snapshotId = envelope.locator.snapshotId;
      if (!snapshotId) continue;
      const ids = membership.get(snapshotId);
      if (ids) ids.push(envelope.id);
      else membership.set(snapshotId, [envelope.id]);
    }
    this.#legacyMembershipCache = membership;
    return membership;
  }

  #snapshotMembership(
    snapshotId: string,
    transaction?: LocalStateTransaction,
  ): SnapshotMembershipReadV1 {
    assertIdentifier(snapshotId, "Evidence snapshot id");
    const payload = this.#latestRow<unknown>(
      EVIDENCE_BY_SNAPSHOT_TABLE,
      snapshotId,
      transaction,
    );
    if (payload === undefined) return { evidenceIds: [], present: false };
    if (
      typeof payload === "object" &&
      payload !== null &&
      "contractVersion" in payload &&
      (payload as { contractVersion?: unknown }).contractVersion ===
        DEVELOPER_EVIDENCE_MEMBERSHIP_V1_CONTRACT_VERSION
    ) {
      try {
        assertSnapshotEvidenceMembershipV1(payload);
      } catch {
        throw new DeveloperIntelligenceError("Snapshot membership is invalid.");
      }
      if (payload.snapshotId !== snapshotId) {
        throw new DeveloperIntelligenceError(
          "Snapshot membership escaped its snapshot.",
        );
      }
      return { evidenceIds: payload.evidenceIds, present: true };
    }
    if (
      typeof payload !== "object" ||
      payload === null ||
      Object.getPrototypeOf(payload) !== Object.prototype ||
      Object.keys(payload).length !== 1 ||
      !("ids" in payload) ||
      !Array.isArray((payload as { ids?: unknown }).ids)
    ) {
      throw new DeveloperIntelligenceError("Snapshot membership is invalid.");
    }
    const evidenceIds = (payload as { ids: readonly string[] }).ids;
    if (evidenceIds.length > MAX_EVIDENCE) {
      throw new DeveloperIntelligenceError(
        "Snapshot membership exceeds its bounded limit.",
      );
    }
    let previous: string | undefined;
    for (const id of evidenceIds) {
      if (!validIdentifier(id) || (previous !== undefined && id <= previous)) {
        throw new DeveloperIntelligenceError(
          "Snapshot membership identifiers are invalid.",
        );
      }
      previous = id;
    }
    return { evidenceIds, present: true };
  }

  #writeSnapshotMembership(
    transaction: LocalStateTransaction,
    snapshotId: string,
    evidenceIds: readonly string[],
  ): void {
    assertIdentifier(snapshotId, "Evidence snapshot id");
    const sortedIds = [...new Set(evidenceIds)].sort(compareCodePoints);
    const existing = this.#snapshotMembership(snapshotId, transaction);
    if (
      existing.present &&
      stableJson(existing.evidenceIds) === stableJson(sortedIds)
    ) {
      return;
    }
    const membership: SnapshotEvidenceMembershipV1 = {
      contractVersion: DEVELOPER_EVIDENCE_MEMBERSHIP_V1_CONTRACT_VERSION,
      evidenceIds: sortedIds,
      snapshotId,
    };
    assertSnapshotEvidenceMembershipV1(membership);
    this.#appendRow(
      transaction,
      EVIDENCE_BY_SNAPSHOT_TABLE,
      snapshotId,
      membership,
    );
    transaction.pruneRetireableHistory(
      EVIDENCE_BY_SNAPSHOT_TABLE,
      this.#scope,
      snapshotId,
      1,
    );
  }

  listEvidence(): readonly EvidenceEnvelopeV1[] {
    return this.#indexIds(EVIDENCE_INDEX_TABLE, EVIDENCE_INDEX_RESOURCE).map(
      (id) => {
        const envelope = this.#readEnvelope(id);
        if (!envelope)
          throw new DeveloperIntelligenceError("Evidence index is incomplete.");
        return envelope;
      },
    );
  }

  /**
   * The evidence of one snapshot, without reading any other snapshot.
   *
   * Snapshots captured before membership was recorded carry no index row, so
   * those fall back to the whole-store walk this exists to avoid. That is the
   * one-off cost of old data, not the normal path.
   */
  listEvidenceForSnapshot(snapshotId: string): readonly EvidenceEnvelopeV1[] {
    assertIdentifier(snapshotId, "Evidence snapshot id");
    const membership = this.#snapshotMembership(snapshotId);
    const indexed = membership.present
      ? membership.evidenceIds
      : (this.#legacyMembership().get(snapshotId) ?? []);
    if (indexed.length === 0) return [];
    const envelopes: EvidenceEnvelopeV1[] = [];
    for (const id of indexed) {
      const envelope = this.#readEnvelope(id);
      // Membership is an index, not an authority: the envelope still has to
      // agree that it belongs here.
      if (envelope && envelope.locator.snapshotId === snapshotId) {
        envelopes.push(envelope);
      }
    }
    return envelopes;
  }

  listSnapshots(): readonly SnapshotIdentityV1[] {
    return this.#indexIds(SNAPSHOT_INDEX_TABLE, SNAPSHOT_INDEX_RESOURCE).map(
      (id) => {
        const snapshot = this.#readSnapshot(id);
        if (!snapshot)
          throw new DeveloperIntelligenceError("Snapshot index is incomplete.");
        return snapshot;
      },
    );
  }

  readSnapshotEvidence(
    snapshotId: string,
    now = new Date(),
  ): DeveloperSnapshotEvidenceV1 {
    assertIdentifier(snapshotId, "Evidence snapshot id");
    const snapshot = this.#readSnapshot(snapshotId);
    if (!snapshot || snapshot.status !== "complete") {
      throw new DeveloperIntelligenceError(
        "Repository indexing requires a complete immutable snapshot.",
      );
    }
    const entries = [...this.listEvidenceForSnapshot(snapshotId)]
      .sort((left, right) => compareCodePoints(left.id, right.id))
      .map((envelope) => this.readEvidence(envelope.id, now));
    if (entries.length === 0) {
      throw new DeveloperIntelligenceError(
        "Evidence snapshot has no eligible payloads.",
      );
    }
    return { entries, snapshot };
  }

  commitRepositoryIndex(
    result: RepositoryIndexResultV1,
    idempotencyKey: string,
    now = new Date(),
  ): RepositoryIndexResultV1 {
    assertRepositoryIndexResultV1(result);
    this.#assertScope(result.scope, "Repository index");
    this.#validateRepositoryIndex(result, now);
    return this.#store.transaction((transaction) => {
      const committed = this.#appendMutation(
        transaction,
        REPOSITORY_INDEX_COMMIT_TABLE,
        result.snapshotId,
        result,
        idempotencyKey,
      );
      this.#putImmutable(
        transaction,
        REPOSITORY_INDEX_TABLE,
        result.snapshotId,
        committed,
      );
      return committed;
    });
  }

  readRepositoryIndex(
    snapshotId: string,
    now = new Date(),
  ): RepositoryIndexResultV1 {
    assertIdentifier(snapshotId, "Repository index snapshot id");
    const result = this.#store.read<RepositoryIndexResultV1>(
      REPOSITORY_INDEX_TABLE,
      this.#scope,
      snapshotId,
      1,
    )?.payload;
    if (!result) {
      throw new DeveloperIntelligenceError(
        "Repository index is unavailable for this snapshot.",
      );
    }
    assertRepositoryIndexResultV1(result);
    this.#validateRepositoryIndex(result, now);
    return result;
  }

  importMicrosoftProjection(
    input: {
      readonly connections: readonly ConnectorConnection[];
      readonly evidence: MicrosoftEvidenceState;
    },
    idempotencyKey: string,
    now = new Date(),
  ): MicrosoftBridgeMarkerV1 {
    if (!this.#manifests.has(MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1.id)) {
      throw new DeveloperIntelligenceError(
        "The compiled Microsoft bridge manifest is unavailable.",
      );
    }
    const projection = buildMicrosoftDeveloperProjection({
      ...input,
      now,
      scope: this.#scope,
    });
    const requestHash = sha256(stableJson(projection.marker));
    return this.#store.transaction((transaction) => {
      const replay = transaction.byIdempotency<
        StoredMutation<MicrosoftBridgeMarkerV1>
      >(
        MICROSOFT_BRIDGE_TABLE,
        this.#scope,
        MICROSOFT_BRIDGE_RESOURCE,
        idempotencyKey,
      )?.payload;
      if (replay) {
        if (replay.requestHash !== requestHash) {
          throw new DeveloperIntelligenceError(
            "Microsoft bridge idempotency key was reused with changed state.",
          );
        }
        return replay.value;
      }
      projection.profiles.forEach((profile, index) => {
        const canonicalProfile = this.#canonicalConnectionProfile(profile);
        const current = this.#currentProfile(canonicalProfile.id, transaction);
        if (
          current &&
          (current.provider !== canonicalProfile.provider ||
            current.authType !== canonicalProfile.authType ||
            current.capabilityManifestId !==
              canonicalProfile.capabilityManifestId ||
            current.capabilityManifestHash !==
              canonicalProfile.capabilityManifestHash)
        ) {
          throw new DeveloperIntelligenceError(
            "Microsoft projection conflicts with an existing connection identity.",
          );
        }
        this.#appendMutation(
          transaction,
          PROFILE_TABLE,
          canonicalProfile.id,
          canonicalProfile,
          `ms_profile_${index}_${projection.marker.sourceHash.slice(0, 24)}`,
        );
        this.#addIndexId(
          transaction,
          PROFILE_INDEX_TABLE,
          PROFILE_INDEX_RESOURCE,
          canonicalProfile.id,
          MAX_CONNECTIONS,
        );
      });
      projection.grants.forEach((grant, index) => {
        const current = this.#currentGrant(grant.id, transaction);
        if (
          current &&
          (current.connectionId !== grant.connectionId ||
            current.provider !== grant.provider ||
            current.providerResourceId !== grant.providerResourceId ||
            current.resourceKind !== grant.resourceKind ||
            stableJson(current.selectors) !== stableJson(grant.selectors))
        ) {
          throw new DeveloperIntelligenceError(
            "Microsoft projection conflicts with an existing resource identity.",
          );
        }
        this.#appendMutation(
          transaction,
          GRANT_TABLE,
          grant.id,
          grant,
          `ms_grant_${index}_${projection.marker.sourceHash.slice(0, 24)}`,
        );
        this.#addIndexId(
          transaction,
          GRANT_INDEX_TABLE,
          GRANT_INDEX_RESOURCE,
          grant.id,
          MAX_GRANTS,
        );
      });
      projection.permissions.forEach((permission, index) => {
        this.#appendMutation(
          transaction,
          PERMISSION_TABLE,
          permission.resourceGrantId,
          permission,
          `ms_permission_${index}_${projection.marker.sourceHash.slice(0, 20)}`,
        );
      });
      if (projection.snapshot) {
        this.#commitEvidence(
          transaction,
          {
            cursors: [],
            entries: projection.entries,
            snapshot: projection.snapshot,
          },
          `ms_evidence_${projection.marker.sourceHash.slice(0, 32)}`,
          now,
        );
      }
      this.#appendRow(
        transaction,
        MICROSOFT_BRIDGE_TABLE,
        MICROSOFT_BRIDGE_RESOURCE,
        { requestHash, value: projection.marker },
        { idempotencyKey, scope: this.#scope },
      );
      return projection.marker;
    });
  }

  disableMicrosoftBridge(
    reason: "integrity_failure" | "operator_disabled" | "rollback",
    idempotencyKey: string,
    now = new Date(),
  ): MicrosoftBridgeMarkerV1 {
    const current = this.microsoftBridgeStatus();
    if (!current) {
      throw new DeveloperIntelligenceError(
        "Microsoft bridge has not been projected.",
      );
    }
    const disabled: MicrosoftBridgeMarkerV1 = {
      ...current,
      active: false,
      appliedAt: now.toISOString(),
      reason,
    };
    return this.#store.transaction((transaction) =>
      this.#appendMutation(
        transaction,
        MICROSOFT_BRIDGE_TABLE,
        MICROSOFT_BRIDGE_RESOURCE,
        disabled,
        idempotencyKey,
      ),
    );
  }

  microsoftBridgeStatus(): MicrosoftBridgeMarkerV1 | undefined {
    return this.#latestMutation<MicrosoftBridgeMarkerV1>(
      MICROSOFT_BRIDGE_TABLE,
      MICROSOFT_BRIDGE_RESOURCE,
    );
  }

  #commitEvidence(
    transaction: LocalStateTransaction,
    generation: DeveloperEvidenceGenerationV1,
    idempotencyKey: string,
    now: Date,
  ): { readonly purgedRows: number; readonly snapshot: SnapshotIdentityV1 } {
    this.#validateGenerationShape(generation);
    const requestHash = sha256(stableJson(generation));
    const replay = transaction.byIdempotency<
      StoredMutation<EvidenceGenerationRecordV1>
    >(
      GENERATION_TABLE,
      this.#scope,
      generation.snapshot.id,
      idempotencyKey,
    )?.payload;
    if (replay) {
      if (replay.requestHash !== requestHash) {
        throw new DeveloperIntelligenceError(
          "Evidence idempotency key was reused with a changed generation.",
        );
      }
      return { purgedRows: 0, snapshot: generation.snapshot };
    }
    this.#assertScope(generation.snapshot.scope, "Evidence snapshot");
    const entriesByGrant = new Map<string, DeveloperEvidenceEntryV1[]>();
    for (const entry of generation.entries) {
      const currentGrant = this.#requireGrant(
        entry.envelope.resourceGrantId,
        transaction,
      );
      const currentProfile = this.#requireProfile(
        entry.envelope.connectionId,
        transaction,
      );
      assertCanonicalProviderGrantAuthority(currentProfile, currentGrant);
      const permission = this.#requirePermission(currentGrant.id, transaction);
      if (
        permission.hash !== entry.envelope.permissionSnapshot.hash ||
        permission.status !== entry.envelope.permissionSnapshot.status
      ) {
        throw new DeveloperIntelligenceError(
          "Evidence does not carry the current permission snapshot.",
        );
      }
      assertEvidenceRetrievalEligibilityV1(
        entry.envelope,
        currentProfile,
        currentGrant,
        this.#scope,
        now,
      );
      if (entry.envelope.locator.snapshotId !== generation.snapshot.id) {
        throw new DeveloperIntelligenceError(
          "Evidence locator escaped its snapshot.",
        );
      }
      assertPayload(entry.payload, entry.envelope);
      const group = entriesByGrant.get(currentGrant.id) ?? [];
      group.push(entry);
      entriesByGrant.set(currentGrant.id, group);
    }
    for (const component of generation.snapshot.components) {
      const grant = this.#requireGrant(component.resourceGrantId, transaction);
      const profile = this.#requireProfile(component.connectionId, transaction);
      assertCanonicalProviderGrantAuthority(profile, grant);
      const permission = this.#requirePermission(grant.id, transaction);
      if (
        grant.connectionId !== component.connectionId ||
        grant.provider !== component.provider ||
        !["connected", "degraded"].includes(profile.status) ||
        grant.status !== "active" ||
        permission.status !== "active" ||
        (permission.expiresAt !== undefined &&
          Date.parse(permission.expiresAt) <= now.getTime())
      ) {
        throw new DeveloperIntelligenceError(
          "Snapshot component escaped its resource grant.",
        );
      }
      const entries = entriesByGrant.get(grant.id) ?? [];
      if (
        entries.some(
          (entry) =>
            entry.envelope.freshness.generation !==
            component.evidenceGeneration,
        ) ||
        component.evidenceRootHash !== evidenceRootHash(entries)
      ) {
        throw new DeveloperIntelligenceError(
          "Snapshot component does not match its evidence generation.",
        );
      }
    }
    const representedGrants = new Set(
      generation.snapshot.components.map(
        (component) => component.resourceGrantId,
      ),
    );
    if (
      [...entriesByGrant.keys()].some(
        (grantId) => !representedGrants.has(grantId),
      )
    ) {
      throw new DeveloperIntelligenceError(
        "Evidence generation contains an unrepresented resource grant.",
      );
    }
    const manifestHash = sha256(stableJson(generation.snapshot.components));
    if (generation.snapshot.manifestHash !== manifestHash) {
      throw new DeveloperIntelligenceError(
        "Snapshot manifest hash does not match its components.",
      );
    }
    for (const cursor of generation.cursors) {
      const component = generation.snapshot.components.find(
        (candidate) =>
          candidate.connectionId === cursor.connectionId &&
          candidate.resourceGrantId === cursor.resourceGrantId,
      );
      if (!component || component.evidenceGeneration !== cursor.generation) {
        throw new DeveloperIntelligenceError(
          "Connector cursor is not atomic with its evidence generation.",
        );
      }
    }
    const incomingPayloadRefs = new Map<string, string>();
    let wroteAnyEvidenceState = false;
    for (const entry of generation.entries) {
      incomingPayloadRefs.set(entry.envelope.id, entry.envelope.payloadRef);
      this.#putImmutable(
        transaction,
        PAYLOAD_TABLE,
        entry.envelope.payloadRef,
        entry.payload,
      );
      this.#putImmutable(
        transaction,
        ENVELOPE_TABLE,
        entry.envelope.id,
        entry.envelope,
        evidenceEnvelopeIdentity,
      );
      const nextState: EvidenceStateV1 = {
        freshness: entry.envelope.freshness,
        permissionSnapshot: entry.envelope.permissionSnapshot,
      };
      const existingState = this.#latestMutation<EvidenceStateV1>(
        EVIDENCE_STATE_TABLE,
        entry.envelope.id,
        transaction,
      );
      if (
        !existingState ||
        !this.#evidenceStateRefreshIsRedundant(existingState, nextState, now)
      ) {
        wroteAnyEvidenceState = true;
        this.#appendMutation<EvidenceStateV1>(
          transaction,
          EVIDENCE_STATE_TABLE,
          entry.envelope.id,
          nextState,
          `state_${entry.envelope.id}_${requestHash.slice(0, 24)}`,
        );
      }
    }
    const generationIds = generation.entries.map((entry) => entry.envelope.id);
    const retention = this.#planSnapshotRetention(
      transaction,
      generation.snapshot,
      generationIds,
    );
    this.#replaceIndexIds(
      transaction,
      EVIDENCE_INDEX_TABLE,
      EVIDENCE_INDEX_RESOURCE,
      retention.evidenceIds,
    );
    // Membership is versioned and explicit, including an empty generation, so
    // historical reads never have to infer ownership from the whole store.
    this.#writeSnapshotMembership(
      transaction,
      generation.snapshot.id,
      generationIds,
    );
    this.#writeSnapshotSummary(transaction, generation, wroteAnyEvidenceState);
    this.#putImmutable(
      transaction,
      SNAPSHOT_TABLE,
      generation.snapshot.id,
      generation.snapshot,
      snapshotIdentity,
    );
    this.#appendMutation<SnapshotStateV1>(
      transaction,
      SNAPSHOT_STATE_TABLE,
      generation.snapshot.id,
      { status: generation.snapshot.status },
      `state_${generation.snapshot.id}_${requestHash.slice(0, 24)}`,
    );
    this.#replaceIndexIds(
      transaction,
      SNAPSHOT_INDEX_TABLE,
      SNAPSHOT_INDEX_RESOURCE,
      retention.snapshotIds,
    );
    generation.cursors.forEach((cursor, index) => {
      this.#appendMutation(
        transaction,
        CURSOR_TABLE,
        cursor.id,
        cursor,
        `cursor_${index}_${requestHash.slice(0, 32)}`,
      );
    });
    const record: EvidenceGenerationRecordV1 = {
      commitHash: requestHash,
      cursorIds: generation.cursors.map((cursor) => cursor.id),
      evidenceIds: generation.entries.map((entry) => entry.envelope.id),
      snapshotId: generation.snapshot.id,
    };
    this.#appendRow(
      transaction,
      GENERATION_TABLE,
      generation.snapshot.id,
      { requestHash, value: record },
      { idempotencyKey, scope: this.#scope },
    );
    let purgedRows = transaction.pruneRetireableHistory(
      GENERATION_TABLE,
      this.#scope,
      generation.snapshot.id,
      MAX_GENERATION_RECEIPTS_PER_SNAPSHOT,
    );
    if (
      retention.canPhysicallyPurge &&
      (retention.retiredSnapshotIds.length > 0 ||
        retention.removableEvidenceIds.length > 0)
    ) {
      const purged = this.#purgeRetiredEvidenceAndSnapshots(
        transaction,
        retention.retiredSnapshotIds,
        retention.removableEvidenceIds,
        retention.evidenceIds,
        incomingPayloadRefs,
      );
      purgedRows +=
        purged.snapshotRows + purged.evidenceRows + purged.payloadRows;
    }
    const stored = this.#latestRow<SnapshotIdentityV1>(
      SNAPSHOT_TABLE,
      generation.snapshot.id,
      transaction,
      this.#scope,
    );
    return {
      purgedRows,
      snapshot: stored
        ? { ...stored, status: generation.snapshot.status }
        : generation.snapshot,
    };
  }

  #evidenceStateRefreshIsRedundant(
    existing: EvidenceStateV1,
    incoming: EvidenceStateV1,
    now: Date,
  ): boolean {
    if (
      existing.permissionSnapshot.hash !== incoming.permissionSnapshot.hash ||
      existing.permissionSnapshot.status !==
        incoming.permissionSnapshot.status ||
      existing.freshness.state !== "fresh" ||
      incoming.freshness.state !== "fresh" ||
      existing.freshness.generation !== incoming.freshness.generation ||
      existing.freshness.providerModifiedAt !==
        incoming.freshness.providerModifiedAt
    ) {
      return false;
    }
    const existingStaleMs = Date.parse(existing.freshness.staleAfter);
    const incomingStaleMs = Date.parse(incoming.freshness.staleAfter);
    if (
      !Number.isFinite(existingStaleMs) ||
      !Number.isFinite(incomingStaleMs)
    ) {
      return false;
    }
    if (existingStaleMs <= now.getTime()) return false;
    const incomingObservedMs = Date.parse(incoming.freshness.observedAt);
    const leaseMs =
      Number.isFinite(incomingObservedMs) &&
      incomingStaleMs > incomingObservedMs
        ? incomingStaleMs - incomingObservedMs
        : undefined;
    const minDeltaMs =
      leaseMs !== undefined
        ? Math.min(FRESHNESS_REFRESH_MIN_DELTA_MS, Math.floor(leaseMs * 0.25))
        : FRESHNESS_REFRESH_MIN_DELTA_MS;
    return incomingStaleMs - existingStaleMs < minDeltaMs;
  }

  /**
   * Physically purges rows belonging exclusively to snapshots retired beyond
   * the per-grant retention window. Content-addressed payloads are deleted only
   * after proving no retained evidence envelope still references them.
   */
  #purgeRetiredEvidenceAndSnapshots(
    transaction: LocalStateTransaction,
    retiredSnapshotIds: readonly string[],
    removableEvidenceIds: readonly string[],
    retainedEvidenceIds: readonly string[],
    knownRetainedPayloadRefs?: ReadonlyMap<string, string>,
  ): {
    readonly evidenceRows: number;
    readonly payloadRows: number;
    readonly snapshotRows: number;
  } {
    let snapshotRows = 0;
    let evidenceRows = 0;
    let payloadRows = 0;

    const candidatePayloadRefs = new Set<string>();
    for (const evidenceId of removableEvidenceIds) {
      const envelope = transaction.read<EvidenceEnvelopeV1>(
        ENVELOPE_TABLE,
        this.#scope,
        evidenceId,
        1,
      )?.payload;
      if (envelope?.payloadRef) {
        candidatePayloadRefs.add(envelope.payloadRef);
      }
      evidenceRows += transaction.deleteRetiredResource(
        ENVELOPE_TABLE,
        this.#scope,
        evidenceId,
      );
      evidenceRows += transaction.deleteRetiredResource(
        EVIDENCE_STATE_TABLE,
        this.#scope,
        evidenceId,
      );
    }

    const snapshotTables = [
      SNAPSHOT_TABLE,
      SNAPSHOT_STATE_TABLE,
      EVIDENCE_BY_SNAPSHOT_TABLE,
      EVIDENCE_SUMMARY_TABLE,
      GENERATION_TABLE,
      REPOSITORY_INDEX_TABLE,
      REPOSITORY_INDEX_COMMIT_TABLE,
    ] as const;
    for (const snapshotId of retiredSnapshotIds) {
      for (const table of snapshotTables) {
        snapshotRows += transaction.deleteRetiredResource(
          table,
          this.#scope,
          snapshotId,
        );
      }
    }

    if (candidatePayloadRefs.size > 0) {
      const retainedPayloadRefs = new Set<string>();
      for (const evidenceId of retainedEvidenceIds) {
        const known = knownRetainedPayloadRefs?.get(evidenceId);
        if (known !== undefined) {
          retainedPayloadRefs.add(known);
        } else {
          const envelope = transaction.read<EvidenceEnvelopeV1>(
            ENVELOPE_TABLE,
            this.#scope,
            evidenceId,
            1,
          )?.payload;
          if (envelope?.payloadRef) {
            retainedPayloadRefs.add(envelope.payloadRef);
          }
        }
        if (
          retainedPayloadRefs.size >= candidatePayloadRefs.size &&
          [...candidatePayloadRefs].every((ref) => retainedPayloadRefs.has(ref))
        ) {
          break;
        }
      }
      for (const payloadRef of candidatePayloadRefs) {
        if (!retainedPayloadRefs.has(payloadRef)) {
          payloadRows += transaction.deleteRetiredResource(
            PAYLOAD_TABLE,
            this.#scope,
            payloadRef,
          );
        }
      }
    }

    return { evidenceRows, payloadRows, snapshotRows };
  }

  #validateRepositoryIndex(result: RepositoryIndexResultV1, now: Date): void {
    const snapshot = this.#readSnapshot(result.snapshotId);
    if (!snapshot || snapshot.status !== "complete") {
      throw new DeveloperIntelligenceError(
        "Repository index escaped its complete immutable snapshot.",
      );
    }
    if (result.createdAt !== snapshot.createdAt) {
      throw new DeveloperIntelligenceError(
        "Repository index timestamp does not match its snapshot.",
      );
    }
    const { manifestHash, ...unsigned } = result;
    if (manifestHash !== sha256(stableJson(unsigned))) {
      throw new DeveloperIntelligenceError(
        "Repository index manifest hash does not match its content.",
      );
    }
    const evidence = new Map<string, EvidenceEnvelopeV1>();
    const verifyAnchor = (anchor: EvidenceGraphAnchorV1): void => {
      let envelope = evidence.get(anchor.evidenceId);
      if (!envelope) {
        envelope = this.readEvidence(anchor.evidenceId, now).envelope;
        evidence.set(anchor.evidenceId, envelope);
      }
      if (
        envelope.locator.snapshotId !== result.snapshotId ||
        sha256(stableJson(envelope.locator)) !== anchor.locatorHash
      ) {
        throw new DeveloperIntelligenceError(
          "Repository index graph anchor escaped its evidence locator.",
        );
      }
    };
    const fileEvidenceIds = new Set<string>();
    for (const file of result.files) {
      const envelope = this.readEvidence(file.evidenceId, now).envelope;
      if (
        envelope.kind !== "file" ||
        envelope.locator.snapshotId !== result.snapshotId ||
        sha256(stableJson(envelope.locator)) !== file.locatorHash
      ) {
        throw new DeveloperIntelligenceError(
          "Repository index file escaped its evidence locator.",
        );
      }
      evidence.set(envelope.id, envelope);
      fileEvidenceIds.add(envelope.id);
    }
    for (const item of [...result.symbols, ...result.chunks]) {
      if (!fileEvidenceIds.has(item.evidenceId)) {
        throw new DeveloperIntelligenceError(
          "Repository index item escaped its indexed file.",
        );
      }
    }
    const nodeIds = new Set<string>();
    for (const node of result.nodes) {
      assertEvidenceGraphNodeV1(node);
      this.#assertScope(node.scope, "Evidence graph node");
      if (node.snapshotId !== result.snapshotId || nodeIds.has(node.id)) {
        throw new DeveloperIntelligenceError(
          "Repository index graph node identity is invalid.",
        );
      }
      nodeIds.add(node.id);
      node.anchors.forEach(verifyAnchor);
    }
    const edgeIds = new Set<string>();
    for (const edge of result.edges) {
      assertEvidenceGraphEdgeV1(edge);
      this.#assertScope(edge.scope, "Evidence graph edge");
      if (
        edge.snapshotId !== result.snapshotId ||
        edgeIds.has(edge.id) ||
        !nodeIds.has(edge.fromNodeId) ||
        !nodeIds.has(edge.toNodeId)
      ) {
        throw new DeveloperIntelligenceError(
          "Repository index graph edge identity is invalid.",
        );
      }
      edgeIds.add(edge.id);
      edge.anchors.forEach(verifyAnchor);
    }
  }

  #validateGenerationShape(generation: DeveloperEvidenceGenerationV1): void {
    assertSnapshotIdentityV1(generation.snapshot);
    if (
      !Array.isArray(generation.entries) ||
      generation.entries.length > MAX_EVIDENCE ||
      !Array.isArray(generation.cursors) ||
      generation.cursors.length > MAX_GRANTS
    ) {
      throw new DeveloperIntelligenceError(
        "Evidence generation exceeds its bounded limits.",
      );
    }
    generation.entries.forEach((entry) => {
      assertEvidenceEnvelopeV1(entry.envelope);
      this.#assertScope(entry.envelope.scope, "Evidence envelope");
      assertPayload(entry.payload, entry.envelope);
    });
    generation.cursors.forEach((cursor) => {
      assertDeveloperConnectorSyncCursorV1(cursor);
      this.#assertScope(cursor.scope, "Connector cursor");
      if (cursor.snapshotId !== generation.snapshot.id) {
        throw new DeveloperIntelligenceError(
          "Connector cursor escaped its snapshot.",
        );
      }
    });
  }

  #migrateLegacyConnectionProfiles(
    transaction: LocalStateTransaction,
    now: Date,
  ): DeveloperAccountConnectionMigrationV1 {
    const profileIds = [
      ...this.#indexIds(
        PROFILE_INDEX_TABLE,
        PROFILE_INDEX_RESOURCE,
        transaction,
      ),
    ].sort(compareCodePoints);
    if (
      profileIds.length > MAX_CONNECTIONS ||
      new Set(profileIds).size !== profileIds.length
    ) {
      throw new DeveloperIntelligenceError(
        "Account connection profile index exceeds its bounded identity set.",
      );
    }
    const storedProfiles = profileIds.map((id) => {
      const profile = this.#currentProfile(id, transaction);
      if (!profile) {
        throw new DeveloperIntelligenceError(
          "Account connection profile index is incomplete.",
        );
      }
      assertConnectionProfileV1(profile);
      if (profile.id !== id) {
        throw new DeveloperIntelligenceError(
          "Account connection profile escaped its indexed identity.",
        );
      }
      this.#assertConnectionScope(profile);
      this.#manifestForProfile(profile);
      return profile;
    });
    const canonicalProfiles = storedProfiles.map((profile) =>
      this.#canonicalConnectionProfile(profile),
    );
    const profilesNeedingMigration = storedProfiles.filter(
      (profile) =>
        profile.provider === "github" &&
        !sameScope(profile.scope, this.#accountScope),
    );
    const newlyMigratedProfileIds = profilesNeedingMigration
      .map((profile) => profile.id)
      .sort(compareCodePoints);
    const sourceHash = sha256(stableJson(storedProfiles));
    const targetHash = sha256(stableJson(canonicalProfiles));
    const currentMarker =
      this.#latestMutation<DeveloperAccountConnectionMigrationV1>(
        ACCOUNT_CONNECTION_MIGRATION_TABLE,
        this.#accountConnectionMigrationResourceId(),
        transaction,
      );
    if (currentMarker) {
      this.#assertAccountConnectionMigration(currentMarker);
      if (
        currentMarker.status === "rolled_back" ||
        newlyMigratedProfileIds.length === 0
      ) {
        return currentMarker;
      }
    }

    const restorationById = new Map(
      (currentMarker?.restorations ?? []).map((restoration) => [
        restoration.profileId,
        restoration,
      ]),
    );
    for (const profile of profilesNeedingMigration) {
      const canonicalProfile = this.#canonicalConnectionProfile(profile);
      const restoration: DeveloperAccountConnectionRestorationV1 = {
        canonicalProfileHash: sha256(stableJson(canonicalProfile)),
        legacyProfile: jsonClone(profile),
        legacyProfileHash: sha256(stableJson(profile)),
        profileId: profile.id,
      };
      const existing = restorationById.get(profile.id);
      if (existing && stableJson(existing) !== stableJson(restoration)) {
        throw new DeveloperIntelligenceError(
          "Account connection migration restoration identity changed.",
        );
      }
      restorationById.set(profile.id, restoration);
    }
    const restorations = [...restorationById.values()].sort((left, right) =>
      compareCodePoints(left.profileId, right.profileId),
    );
    const migratedProfileIds = restorations.map(
      (restoration) => restoration.profileId,
    );
    const legacyWorkspaceIds = [
      ...new Set(
        restorations.map(
          (restoration) => restoration.legacyProfile.scope.workspaceId,
        ),
      ),
    ].sort(compareCodePoints);

    for (const profile of canonicalProfiles) {
      if (!newlyMigratedProfileIds.includes(profile.id)) continue;
      const nextSequence = this.#nextSequence(
        transaction,
        PROFILE_TABLE,
        profile.id,
        this.#accountScope,
      );
      this.#appendMutation(
        transaction,
        PROFILE_TABLE,
        profile.id,
        profile,
        `account_scope_${sha256(
          `${sourceHash}:${profile.id}:${nextSequence}`,
        ).slice(0, 40)}`,
      );
    }

    const marker: DeveloperAccountConnectionMigrationV1 = {
      appliedAt: now.toISOString(),
      contractVersion: ACCOUNT_CONNECTION_MIGRATION_VERSION,
      legacyRowsRetainedForRollback: true,
      legacyWorkspaceIds,
      migratedProfileIds,
      profileIds,
      restorations,
      sourceHash,
      status: restorations.length > 0 ? "applied" : "not_required",
      targetHash,
    };
    this.#assertAccountConnectionMigration(marker);
    const nextMarkerSequence = this.#nextSequence(
      transaction,
      ACCOUNT_CONNECTION_MIGRATION_TABLE,
      this.#accountConnectionMigrationResourceId(),
      this.#accountScope,
    );
    return this.#appendMutation(
      transaction,
      ACCOUNT_CONNECTION_MIGRATION_TABLE,
      this.#accountConnectionMigrationResourceId(),
      marker,
      `account_scope_migration_${sha256(
        `${sourceHash}:${nextMarkerSequence}`,
      ).slice(0, 40)}`,
    );
  }

  #rollbackLegacyConnectionProfiles(
    transaction: LocalStateTransaction,
    now: Date,
  ): DeveloperAccountConnectionMigrationV1 {
    const marker = this.#latestMutation<DeveloperAccountConnectionMigrationV1>(
      ACCOUNT_CONNECTION_MIGRATION_TABLE,
      this.#accountConnectionMigrationResourceId(),
      transaction,
    );
    if (!marker) {
      throw new DeveloperIntelligenceError(
        "Account connection migration has not been recorded.",
      );
    }
    this.#assertAccountConnectionMigration(marker);
    if (marker.status === "not_required") return marker;

    const profileIds = new Set(
      this.#indexIds(PROFILE_INDEX_TABLE, PROFILE_INDEX_RESOURCE, transaction),
    );
    for (const restoration of marker.restorations) {
      if (!profileIds.has(restoration.profileId)) {
        throw new DeveloperIntelligenceError(
          "Account connection rollback profile index is incomplete.",
        );
      }
      const current = this.#currentProfile(restoration.profileId, transaction);
      if (!current) {
        throw new DeveloperIntelligenceError(
          "Account connection rollback profile is unavailable.",
        );
      }
      assertConnectionProfileV1(current);
      this.#assertConnectionScope(current);
      this.#manifestForProfile(current);
      const expectedHash =
        marker.status === "rolled_back"
          ? restoration.legacyProfileHash
          : restoration.canonicalProfileHash;
      if (!sameHash(sha256(stableJson(current)), expectedHash)) {
        throw new DeveloperIntelligenceError(
          "Account connection rollback refused a profile changed after migration.",
        );
      }
    }
    if (marker.status === "rolled_back") return marker;

    for (const restoration of marker.restorations) {
      const nextSequence = this.#nextSequence(
        transaction,
        PROFILE_TABLE,
        restoration.profileId,
        this.#accountScope,
      );
      this.#appendMutation(
        transaction,
        PROFILE_TABLE,
        restoration.profileId,
        jsonClone(restoration.legacyProfile),
        `account_scope_rollback_${sha256(
          `${marker.targetHash}:${restoration.profileId}:${nextSequence}`,
        ).slice(0, 40)}`,
      );
    }

    const rolledBackProfiles = marker.restorations.map(
      (restoration) => restoration.legacyProfile,
    );
    const rolledBack: DeveloperAccountConnectionMigrationV1 = {
      ...jsonClone(marker),
      rollbackHash: sha256(stableJson(rolledBackProfiles)),
      rolledBackAt: now.toISOString(),
      status: "rolled_back",
    };
    this.#assertAccountConnectionMigration(rolledBack);
    const nextMarkerSequence = this.#nextSequence(
      transaction,
      ACCOUNT_CONNECTION_MIGRATION_TABLE,
      this.#accountConnectionMigrationResourceId(),
      this.#accountScope,
    );
    return this.#appendMutation(
      transaction,
      ACCOUNT_CONNECTION_MIGRATION_TABLE,
      this.#accountConnectionMigrationResourceId(),
      rolledBack,
      `account_scope_rollback_marker_${sha256(
        `${marker.targetHash}:${rolledBack.rollbackHash}:${nextMarkerSequence}`,
      ).slice(0, 40)}`,
    );
  }

  #canonicalConnectionProfile(
    profile: ConnectionProfileV1,
  ): ConnectionProfileV1 {
    assertConnectionProfileV1(profile);
    this.#assertConnectionScope(profile);
    if (profile.provider !== "github") return jsonClone(profile);
    const canonical: ConnectionProfileV1 = {
      ...jsonClone(profile),
      scope: { ...this.#accountScope },
    };
    assertConnectionProfileV1(canonical);
    return canonical;
  }

  #accountConnectionMigrationResourceId(): string {
    return "account_connection_scope_v1";
  }

  #assertAccountConnectionMigration(
    marker: DeveloperAccountConnectionMigrationV1,
  ): void {
    const statuses = ["applied", "not_required", "rolled_back"];
    if (
      marker.contractVersion !== ACCOUNT_CONNECTION_MIGRATION_VERSION ||
      marker.legacyRowsRetainedForRollback !== true ||
      !statuses.includes(marker.status) ||
      !Array.isArray(marker.profileIds) ||
      !Array.isArray(marker.migratedProfileIds) ||
      !Array.isArray(marker.legacyWorkspaceIds) ||
      !Array.isArray(marker.restorations) ||
      marker.profileIds.length > MAX_CONNECTIONS ||
      marker.migratedProfileIds.length > MAX_CONNECTIONS ||
      marker.legacyWorkspaceIds.length > MAX_CONNECTIONS ||
      marker.restorations.length > MAX_CONNECTIONS ||
      !marker.profileIds.every(validIdentifier) ||
      !marker.migratedProfileIds.every(validIdentifier) ||
      !marker.legacyWorkspaceIds.every(validIdentifier) ||
      new Set(marker.profileIds).size !== marker.profileIds.length ||
      new Set(marker.migratedProfileIds).size !==
        marker.migratedProfileIds.length ||
      new Set(marker.legacyWorkspaceIds).size !==
        marker.legacyWorkspaceIds.length ||
      marker.migratedProfileIds.some((id) => !marker.profileIds.includes(id)) ||
      stableJson([...marker.profileIds].sort(compareCodePoints)) !==
        stableJson(marker.profileIds) ||
      stableJson([...marker.migratedProfileIds].sort(compareCodePoints)) !==
        stableJson(marker.migratedProfileIds) ||
      stableJson([...marker.legacyWorkspaceIds].sort(compareCodePoints)) !==
        stableJson(marker.legacyWorkspaceIds) ||
      (marker.status === "not_required") !==
        (marker.restorations.length === 0) ||
      (marker.status === "rolled_back") !==
        (typeof marker.rolledBackAt === "string") ||
      (marker.status === "rolled_back") !==
        (typeof marker.rollbackHash === "string") ||
      !/^[a-f0-9]{64}$/.test(marker.sourceHash) ||
      !/^[a-f0-9]{64}$/.test(marker.targetHash) ||
      (marker.rollbackHash !== undefined &&
        !/^[a-f0-9]{64}$/.test(marker.rollbackHash))
    ) {
      throw new DeveloperIntelligenceError(
        "Account connection migration marker is invalid.",
      );
    }
    assertTimestamp(marker.appliedAt, "Account connection migration appliedAt");
    if (marker.rolledBackAt) {
      assertTimestamp(
        marker.rolledBackAt,
        "Account connection migration rolledBackAt",
      );
    }

    const restorationIds = new Set<string>();
    for (const restoration of marker.restorations) {
      if (
        !restoration ||
        typeof restoration !== "object" ||
        stableJson(Object.keys(restoration).sort(compareCodePoints)) !==
          stableJson(
            [
              "canonicalProfileHash",
              "legacyProfile",
              "legacyProfileHash",
              "profileId",
            ].sort(compareCodePoints),
          ) ||
        !validIdentifier(restoration.profileId) ||
        restorationIds.has(restoration.profileId) ||
        !/^[a-f0-9]{64}$/.test(restoration.legacyProfileHash) ||
        !/^[a-f0-9]{64}$/.test(restoration.canonicalProfileHash)
      ) {
        throw new DeveloperIntelligenceError(
          "Account connection migration restoration is invalid.",
        );
      }
      restorationIds.add(restoration.profileId);
      try {
        assertConnectionProfileV1(restoration.legacyProfile);
        this.#assertConnectionScope(restoration.legacyProfile);
        this.#manifestForProfile(restoration.legacyProfile);
      } catch {
        throw new DeveloperIntelligenceError(
          "Account connection migration restoration profile is invalid.",
        );
      }
      const canonicalProfile = this.#canonicalConnectionProfile(
        restoration.legacyProfile,
      );
      if (
        restoration.legacyProfile.provider !== "github" ||
        restoration.legacyProfile.id !== restoration.profileId ||
        sameScope(restoration.legacyProfile.scope, this.#accountScope) ||
        !sameHash(
          restoration.legacyProfileHash,
          sha256(stableJson(restoration.legacyProfile)),
        ) ||
        !sameHash(
          restoration.canonicalProfileHash,
          sha256(stableJson(canonicalProfile)),
        )
      ) {
        throw new DeveloperIntelligenceError(
          "Account connection migration restoration binding is invalid.",
        );
      }
    }
    const restorationProfileIds = marker.restorations.map(
      (restoration) => restoration.profileId,
    );
    const restorationWorkspaceIds = [
      ...new Set(
        marker.restorations.map(
          (restoration) => restoration.legacyProfile.scope.workspaceId,
        ),
      ),
    ].sort(compareCodePoints);
    if (
      stableJson(restorationProfileIds) !==
        stableJson(marker.migratedProfileIds) ||
      stableJson(restorationWorkspaceIds) !==
        stableJson(marker.legacyWorkspaceIds) ||
      (marker.status === "not_required" &&
        marker.sourceHash !== marker.targetHash) ||
      (marker.status === "rolled_back" &&
        marker.rollbackHash !==
          sha256(
            stableJson(
              marker.restorations.map(
                (restoration) => restoration.legacyProfile,
              ),
            ),
          ))
    ) {
      throw new DeveloperIntelligenceError(
        "Account connection migration restoration map is invalid.",
      );
    }
  }

  #resolveReadAuthority(
    input: {
      readonly connectionId: string;
      readonly grantId: string;
      readonly method: unknown;
    },
    now: Date,
    transaction?: LocalStateTransaction,
  ): DeveloperReadAuthorityV1 {
    if (!Number.isFinite(now.getTime())) {
      throw new DeveloperIntelligenceError(
        "Authority resolution time is invalid.",
      );
    }
    const connection = this.#requireProfile(input.connectionId, transaction);
    const grant = this.#requireGrant(input.grantId, transaction);
    const manifest = this.#manifestForProfile(connection);
    const permission = this.#requirePermission(grant.id, transaction);
    if (
      grant.connectionId !== connection.id ||
      typeof input.method !== "string" ||
      !manifest.allowedMethods.includes(
        input.method as DeveloperReadMethodV1,
      ) ||
      !grant.capabilityMethods.includes(input.method as DeveloperReadMethodV1)
    ) {
      throw new DeveloperIntelligenceError(
        "Requested connector method is not granted.",
      );
    }
    const connectionActive =
      connection.provider === "github"
        ? githubConnectionMayResolveReadAuthorityV1(connection.status)
        : ["connected", "degraded"].includes(connection.status);
    if (
      !connectionActive ||
      grant.status !== "active" ||
      permission.status !== "active" ||
      (permission.expiresAt !== undefined &&
        Date.parse(permission.expiresAt) <= now.getTime())
    ) {
      throw new DeveloperIntelligenceError(
        "Connector authority is inactive or expired.",
      );
    }
    if (
      connection.provider === "github" &&
      (connection.providerPrincipalId === undefined ||
        connection.providerPrincipalId !== permission.providerPrincipalId)
    ) {
      throw new DeveloperIntelligenceError(
        "GitHub permission principal does not match the canonical connection principal.",
      );
    }
    if (connection.provider === "microsoft") {
      const marker = this.microsoftBridgeStatus();
      if (marker && !marker.active) {
        throw new DeveloperIntelligenceError(
          "Microsoft generic connection projection is disabled.",
        );
      }
    }
    assertCanonicalProviderGrantAuthority(connection, grant);
    return { connection, grant, manifest, permission };
  }

  #confidentialEgressConsentIdentity(
    consent: ConfidentialRepositoryEgressConsentV1,
  ): unknown {
    const { revokedAt: _revokedAt, status: _status, ...identity } = consent;
    void _revokedAt;
    void _status;
    return identity;
  }

  #currentConfidentialEgressConsent(
    id: string,
    transaction?: LocalStateTransaction,
  ): ConfidentialRepositoryEgressConsentV1 | undefined {
    const consent = this.#latestMutation<ConfidentialRepositoryEgressConsentV1>(
      CONFIDENTIAL_EGRESS_CONSENT_TABLE,
      id,
      transaction,
    );
    if (consent) {
      assertConfidentialRepositoryEgressConsentV1(consent);
      this.#assertScope(
        consent.scope,
        "Confidential repository egress consent",
      );
    }
    return consent;
  }

  #requireConfidentialEgressConsent(
    id: string,
    transaction?: LocalStateTransaction,
  ): ConfidentialRepositoryEgressConsentV1 {
    assertIdentifier(id, "Confidential repository egress consent id");
    const consent = this.#currentConfidentialEgressConsent(id, transaction);
    if (!consent) {
      throw new DeveloperIntelligenceError(
        "Confidential repository egress consent is unavailable.",
      );
    }
    return consent;
  }

  #assertConfidentialEgressAuthority(
    consent: ConfidentialRepositoryEgressConsentV1,
    now: Date,
    transaction?: LocalStateTransaction,
  ): void {
    const authority = this.#resolveReadAuthority(
      {
        connectionId: consent.sourceConnectionId,
        grantId: consent.resourceGrantId,
        method: "github.repository.snapshot",
      },
      now,
      transaction,
    );
    if (
      authority.connection.provider !== "github" ||
      authority.grant.provider !== "github" ||
      authority.grant.resourceKind !== "github_repository" ||
      authority.connection.providerPrincipalId !==
        consent.sourceProviderPrincipalId ||
      authority.permission.providerPrincipalId !==
        consent.sourceProviderPrincipalId ||
      !["confidential", "restricted"].includes(
        authority.grant.classificationCeiling,
      )
    ) {
      throw new DeveloperIntelligenceError(
        "Confidential repository egress consent does not match live GitHub read authority.",
      );
    }
  }

  #githubConnectionReconciliationEntries(
    journalId: string,
    transaction?: LocalStateTransaction,
  ): readonly GitHubConnectionReconciliationJournalEntryV1[] {
    assertIdentifier(journalId, "GitHub connection reconciliation journal id");
    const rows = transaction
      ? transaction.list<
          StoredMutation<GitHubConnectionReconciliationJournalEntryV1>
        >(GITHUB_RECONCILIATION_JOURNAL_TABLE, this.#scope, journalId)
      : this.#store.list<
          StoredMutation<GitHubConnectionReconciliationJournalEntryV1>
        >(GITHUB_RECONCILIATION_JOURNAL_TABLE, this.#scope, journalId);
    const entries = rows.map((row) => {
      if (row.payload.requestHash !== sha256(stableJson(row.payload.value))) {
        throw new DeveloperIntelligenceError(
          "GitHub connection reconciliation mutation hash is invalid.",
        );
      }
      const entry = row.payload.value;
      assertGitHubConnectionReconciliationJournalEntryV1(entry);
      this.#assertScope(
        entry.scope,
        "GitHub connection reconciliation journal",
      );
      const { entryHash: _entryHash, ...unsigned } = entry;
      void _entryHash;
      if (
        githubConnectionReconciliationEntryHashV1(unsigned) !== entry.entryHash
      ) {
        throw new DeveloperIntelligenceError(
          "GitHub connection reconciliation entry hash is invalid.",
        );
      }
      return entry;
    });
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      const previous = entries[index - 1];
      if (
        entry.phase !== GITHUB_CONNECTION_RECONCILIATION_PHASES_V1[index] ||
        (previous === undefined
          ? entry.previousEntryHash !== undefined
          : entry.previousEntryHash !== previous.entryHash ||
            entry.providerPrincipalId !== previous.providerPrincipalId ||
            entry.canonicalConnectionId !== previous.canonicalConnectionId ||
            stableJson(entry.connectionIds) !==
              stableJson(previous.connectionIds) ||
            Date.parse(entry.occurredAt) < Date.parse(previous.occurredAt))
      ) {
        throw new DeveloperIntelligenceError(
          "GitHub connection reconciliation journal chain is invalid.",
        );
      }
    }
    return entries.map((entry) => deepFreeze(jsonClone(entry)));
  }

  #manifestForProfile(
    profile: ConnectionProfileV1,
  ): ConnectionCapabilityManifestV1 {
    const manifest = this.#manifests.get(profile.capabilityManifestId);
    if (
      !manifest ||
      manifest.manifestHash !== profile.capabilityManifestHash ||
      manifest.provider !== profile.provider
    ) {
      throw new DeveloperIntelligenceError(
        "Connection references an unavailable compiled manifest.",
      );
    }
    return manifest;
  }

  /**
   * Reads an immutable envelope and overlays the freshness and permission
   * snapshot recorded by the most recent observation of the same content.
   */
  #readEnvelope(evidenceId: string): EvidenceEnvelopeV1 | undefined {
    const stored = this.#store.read<EvidenceEnvelopeV1>(
      ENVELOPE_TABLE,
      this.#scope,
      evidenceId,
      1,
    )?.payload;
    if (!stored) return undefined;
    const state = this.#latestMutation<EvidenceStateV1>(
      EVIDENCE_STATE_TABLE,
      evidenceId,
    );
    const envelope = state ? { ...stored, ...state } : stored;
    assertEvidenceEnvelopeV1(envelope);
    return envelope;
  }

  /** Reads an immutable snapshot with its most recent completeness state. */
  #readSnapshot(snapshotId: string): SnapshotIdentityV1 | undefined {
    const stored = this.#store.read<SnapshotIdentityV1>(
      SNAPSHOT_TABLE,
      this.#scope,
      snapshotId,
      1,
    )?.payload;
    if (!stored) return undefined;
    const state = this.#latestMutation<SnapshotStateV1>(
      SNAPSHOT_STATE_TABLE,
      snapshotId,
    );
    const snapshot = state ? { ...stored, ...state } : stored;
    assertSnapshotIdentityV1(snapshot);
    return snapshot;
  }

  #currentProfile(
    id: string,
    transaction?: LocalStateTransaction,
  ): ConnectionProfileV1 | undefined {
    return this.#latestMutation<ConnectionProfileV1>(
      PROFILE_TABLE,
      id,
      transaction,
    );
  }

  #requireProfile(
    id: string,
    transaction?: LocalStateTransaction,
  ): ConnectionProfileV1 {
    assertIdentifier(id, "Connection id");
    const profile = this.#currentProfile(id, transaction);
    if (!profile)
      throw new DeveloperIntelligenceError(
        "Connection is unavailable in this workspace.",
      );
    assertConnectionProfileV1(profile);
    this.#assertConnectionScope(profile);
    this.#manifestForProfile(profile);
    return profile;
  }

  #currentGrant(
    id: string,
    transaction?: LocalStateTransaction,
  ): ResourceGrantV1 | undefined {
    return this.#latestMutation<ResourceGrantV1>(GRANT_TABLE, id, transaction);
  }

  #requireGrant(
    id: string,
    transaction?: LocalStateTransaction,
  ): ResourceGrantV1 {
    assertIdentifier(id, "Resource grant id");
    const grant = this.#currentGrant(id, transaction);
    if (!grant)
      throw new DeveloperIntelligenceError(
        "Resource grant is unavailable in this workspace.",
      );
    assertResourceGrantV1(grant);
    this.#assertScope(grant.scope, "Resource grant");
    return grant;
  }

  #requirePermission(
    grantId: string,
    transaction?: LocalStateTransaction,
  ): ConnectorPermissionSnapshotV1 {
    const permission = this.#latestMutation<ConnectorPermissionSnapshotV1>(
      PERMISSION_TABLE,
      grantId,
      transaction,
    );
    if (!permission)
      throw new DeveloperIntelligenceError(
        "Current connector permission is unavailable.",
      );
    assertConnectorPermissionSnapshotV1(permission);
    assertPermissionHash(permission);
    return permission;
  }

  #appendMutation<T>(
    transaction: LocalStateTransaction,
    table: string,
    resourceId: string,
    value: T,
    idempotencyKey: string,
  ): T {
    const requestHash = sha256(stableJson(value));
    const replay = transaction.byIdempotency<StoredMutation<T>>(
      table,
      this.#scopeFor(table),
      resourceId,
      idempotencyKey,
    )?.payload;
    if (replay) {
      if (replay.requestHash !== requestHash) {
        throw new DeveloperIntelligenceError(
          "Idempotency key was reused with a changed payload.",
        );
      }
      return replay.value;
    }
    // Re-observing an unchanged value (health, permission, cursor) writes
    // nothing: those repeats were most of a large profile's rows.
    const latest = this.#latestRow<StoredMutation<T>>(
      table,
      resourceId,
      transaction,
    );
    if (latest?.requestHash === requestHash) return latest.value;
    this.#appendRow(
      transaction,
      table,
      resourceId,
      { requestHash, value },
      { idempotencyKey },
    );
    return value;
  }

  #latestMutation<T>(
    table: string,
    resourceId: string,
    transaction?: LocalStateTransaction,
  ): T | undefined {
    const latest = this.#latestRow<StoredMutation<T>>(
      table,
      resourceId,
      transaction,
    );
    if (!latest) return undefined;
    if (latest.requestHash !== sha256(stableJson(latest.value))) {
      throw new DeveloperIntelligenceError(
        "Developer intelligence mutation hash is invalid.",
      );
    }
    return latest.value;
  }

  /**
   * Writes a content-addressed row exactly once. `identity` projects away the
   * fields that legitimately differ between two observations of the same
   * content (observation time, freshness, permission recheck); everything it
   * retains must be identical or the identity is considered forged.
   */
  #putImmutable<T>(
    transaction: LocalStateTransaction,
    table: string,
    resourceId: string,
    value: T,
    identity: (candidate: T) => unknown = (candidate) => candidate,
  ): void {
    const rows = transaction.list<T>(table, this.#scope, resourceId);
    if (rows.length > 0) {
      if (
        rows.length !== 1 ||
        stableJson(identity(rows[0]!.payload)) !== stableJson(identity(value))
      ) {
        // Names the row. A refusal that says only that "an identity" clashed
        // gives no way to tell an evidence envelope from a snapshot from a
        // repository index, and those are repaired differently. Identifiers
        // only - never the stored content.
        throw new DeveloperIntelligenceError(
          `Immutable developer evidence identity already exists with different content (${table} ${resourceId}).`,
        );
      }
      return;
    }
    transaction.write({
      payload: value,
      resourceId,
      scope: this.#scope,
      sequence: 1,
      table,
    });
  }

  #addIndexId(
    transaction: LocalStateTransaction,
    table: string,
    resourceId: string,
    id: string,
    maximum: number,
  ): void {
    const current =
      this.#latestRow<IdentifierIndexV1>(table, resourceId, transaction)?.ids ??
      [];
    if (current.includes(id)) return;
    if (current.length >= maximum) {
      throw new DeveloperIntelligenceError(
        "Developer intelligence index exceeds its bounded limit.",
      );
    }
    this.#appendRow(transaction, table, resourceId, {
      ids: [...current, id].sort(),
    });
  }

  /**
   * Adds a batch of identifiers as one appended row.
   *
   * The index has to be a single enumerable array because the store hashes
   * resource keys and cannot list them back. Appending once per identifier
   * therefore rewrites the whole array per identifier, so a ten-thousand-file
   * snapshot would append ten thousand rows of ever-growing arrays that every
   * later read has to decrypt. Batching keeps that to one row per commit.
   */
  /**
   * Plans the next bounded working set before any immutable rows are written.
   * Every grant represented by every prospective snapshot gets the same
   * retention window; a new generation cannot evict another grant's history.
   * Missing legacy membership is treated conservatively and keeps that
   * snapshot (and all evidence) addressable rather than guessing ownership.
   */
  #planSnapshotRetention(
    transaction: LocalStateTransaction,
    incoming: SnapshotIdentityV1,
    incomingEvidenceIds: readonly string[],
  ): SnapshotRetentionPlanV1 {
    const existingSnapshotIds = [
      ...this.#indexIds(
        SNAPSHOT_INDEX_TABLE,
        SNAPSHOT_INDEX_RESOURCE,
        transaction,
      ),
    ];
    const existingSnapshots = existingSnapshotIds.map((id) => {
      const snapshot = this.#readSnapshot(id);
      if (!snapshot) {
        throw new DeveloperIntelligenceError(
          "Snapshot index is incomplete; retention cannot proceed.",
        );
      }
      return snapshot;
    });
    const prospective = [
      ...existingSnapshots.filter((snapshot) => snapshot.id !== incoming.id),
      incoming,
    ];
    const snapshotsByGrant = new Map<string, SnapshotIdentityV1[]>();
    for (const snapshot of prospective) {
      for (const component of snapshot.components) {
        const candidates =
          snapshotsByGrant.get(component.resourceGrantId) ?? [];
        if (!candidates.some((candidate) => candidate.id === snapshot.id)) {
          candidates.push(snapshot);
          snapshotsByGrant.set(component.resourceGrantId, candidates);
        }
      }
    }
    const newestFirst = (left: SnapshotIdentityV1, right: SnapshotIdentityV1) =>
      compareCodePoints(right.createdAt, left.createdAt) ||
      compareCodePoints(right.id, left.id);
    const selected = new Set<string>();
    for (const candidates of snapshotsByGrant.values()) {
      candidates.sort(newestFirst);
      for (const snapshot of candidates.slice(
        0,
        RETAINED_SNAPSHOTS_PER_GRANT,
      )) {
        selected.add(snapshot.id);
      }
    }
    // Every selected snapshot is current for at least one grant component.
    // Never trim this set arbitrarily: doing so would evict a snapshot that
    // is still inside another grant's retention window. If the per-grant
    // windows genuinely cannot fit the hard cap, refuse the transaction.
    if (selected.size > MAX_SNAPSHOTS) {
      throw new DeveloperIntelligenceError(
        "Snapshot index exceeds its bounded limit after per-grant retention.",
      );
    }
    const retained = new Set(selected);
    retained.add(incoming.id);
    if (retained.size > MAX_SNAPSHOTS) {
      throw new DeveloperIntelligenceError(
        "Snapshot index cannot reserve capacity for the incoming generation.",
      );
    }
    const memberships = new Map<string, SnapshotMembershipReadV1>();
    const membershipFor = (snapshotId: string): SnapshotMembershipReadV1 => {
      const existing = memberships.get(snapshotId);
      if (existing) return existing;
      const value =
        snapshotId === incoming.id
          ? {
              evidenceIds: [...new Set(incomingEvidenceIds)].sort(
                compareCodePoints,
              ),
              present: true,
            }
          : this.#snapshotMembership(snapshotId, transaction);
      memberships.set(snapshotId, value);
      return value;
    };
    // Legacy snapshots without a membership record follow the same
    // newest-N-per-grant rule (see pruneAndCheckpoint). Evidence is still
    // never removed while a retained snapshot has unknown membership.
    const retainedSnapshotIds = prospective
      .filter((snapshot) => retained.has(snapshot.id))
      .map((snapshot) => snapshot.id)
      .sort(compareCodePoints);
    const protectedEvidence = new Set<string>();
    let unknownRetainedMembership = false;
    for (const snapshotId of retainedSnapshotIds) {
      const membership = membershipFor(snapshotId);
      if (!membership.present) {
        unknownRetainedMembership = true;
      } else {
        for (const id of membership.evidenceIds) protectedEvidence.add(id);
      }
    }
    const retiredEvidence = new Set<string>();
    for (const snapshot of prospective) {
      if (retained.has(snapshot.id)) continue;
      for (const id of membershipFor(snapshot.id).evidenceIds) {
        retiredEvidence.add(id);
      }
    }
    const currentEvidenceIds = this.#indexIds(
      EVIDENCE_INDEX_TABLE,
      EVIDENCE_INDEX_RESOURCE,
      transaction,
    );
    const removableEvidence = unknownRetainedMembership
      ? new Set<string>()
      : new Set(
          [...retiredEvidence].filter((id) => !protectedEvidence.has(id)),
        );
    const finalEvidenceIds = [
      ...new Set([...currentEvidenceIds, ...incomingEvidenceIds]),
    ]
      .filter((id) => !removableEvidence.has(id))
      .sort(compareCodePoints);
    if (finalEvidenceIds.length > MAX_EVIDENCE) {
      throw new DeveloperIntelligenceError(
        "Evidence index exceeds its bounded limit after safe retention.",
      );
    }
    const retiredSnapshotIds = prospective
      .filter((snapshot) => !retained.has(snapshot.id))
      .map((snapshot) => snapshot.id)
      .sort(compareCodePoints);
    return {
      canPhysicallyPurge: !unknownRetainedMembership,
      evidenceIds: finalEvidenceIds,
      removableEvidenceIds: [...removableEvidence].sort(compareCodePoints),
      retiredSnapshotIds,
      snapshotIds: retainedSnapshotIds,
    };
  }

  /** Rewrites an index to exactly these ids. */
  #replaceIndexIds(
    transaction: LocalStateTransaction,
    table: string,
    resourceId: string,
    ids: readonly string[],
  ): void {
    const nextIds = [...new Set(ids)].sort(compareCodePoints);
    const currentIds =
      this.#latestRow<IdentifierIndexV1>(table, resourceId, transaction)?.ids ??
      [];
    if (stableJson(currentIds) === stableJson(nextIds)) return;
    this.#appendRow(transaction, table, resourceId, { ids: nextIds });
  }

  /** The account for connection tables, this workspace for everything else. */
  #scopeFor(table: string): CanonicalScopeV2 {
    return ACCOUNT_SCOPED_TABLES.has(table) ? this.#accountScope : this.#scope;
  }

  /** The latest row of one resource: one indexed seek and one decrypt. */
  #latestRow<T>(
    table: string,
    resourceId: string,
    transaction?: LocalStateTransaction,
    scope: CanonicalScopeV2 = this.#scopeFor(table),
  ): T | undefined {
    return (
      transaction
        ? transaction.latestHistory<T>(table, scope, resourceId)
        : this.#store.latestHistory<T>(table, scope, resourceId)
    )?.payload;
  }

  /** The sequence the next appended row of one resource will take. */
  #nextSequence(
    transaction: LocalStateTransaction,
    table: string,
    resourceId: string,
    scope: CanonicalScopeV2 = this.#scopeFor(table),
  ): number {
    return (
      (transaction.latestHistory<unknown>(table, scope, resourceId)?.sequence ??
        0) + 1
    );
  }

  /**
   * Appends the next row of one resource. In a replaceable table the rows it
   * supersedes are removed in the same transaction, so only the current value
   * is stored and reads never depend on how often it changed.
   */
  #appendRow<T>(
    transaction: LocalStateTransaction,
    table: string,
    resourceId: string,
    payload: T,
    options: {
      readonly idempotencyKey?: string;
      readonly scope?: CanonicalScopeV2;
    } = {},
  ): void {
    const scope = options.scope ?? this.#scopeFor(table);
    transaction.appendHistory({
      ...(options.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: options.idempotencyKey }),
      payload,
      resourceId,
      scope,
      table,
    });
    if (
      resolveLocalStatePolicy(table, resourceId)?.policy ===
      "replaceable_current"
    ) {
      transaction.pruneSuperseded(table, scope, resourceId);
    }
  }

  #indexIds(
    table: string,
    resourceId: string,
    transaction?: LocalStateTransaction,
  ): readonly string[] {
    const ids = this.#latestRow<IdentifierIndexV1>(
      table,
      resourceId,
      transaction,
    )?.ids;
    if (!ids) return [];
    if (!Array.isArray(ids) || !ids.every((id) => validIdentifier(id))) {
      throw new DeveloperIntelligenceError(
        "Developer intelligence index is invalid.",
      );
    }
    return ids;
  }

  #assertScope(scope: CanonicalScopeV2, label: string): void {
    assertCanonicalScopeV2(scope, label);
    if (!sameScope(scope, this.#scope)) {
      throw new DeveloperIntelligenceError(
        `${label} does not match repository scope.`,
      );
    }
  }

  /**
   * Checks a connection belongs to this account, whichever workspace made it.
   *
   * Connections are account-level: the same sign-in serves every workspace,
   * and each workspace still has to grant the resources it may read through
   * it. Tenant and user are therefore what must match; the workspace that
   * happened to perform the sign-in is not an authority boundary.
   */
  #assertAccountScope(scope: CanonicalScopeV2, label: string): void {
    assertCanonicalScopeV2(scope, label);
    if (
      scope.tenantId !== this.#scope.tenantId ||
      scope.userId !== this.#scope.userId
    ) {
      throw new DeveloperIntelligenceError(
        `${label} does not match repository scope.`,
      );
    }
  }

  #assertConnectionScope(profile: ConnectionProfileV1): void {
    this.#assertAccountScope(profile.scope, "Connection profile");
  }
}

export function buildMicrosoftDeveloperProjection(input: {
  readonly connections: readonly ConnectorConnection[];
  readonly evidence: MicrosoftEvidenceState;
  readonly now: Date;
  readonly scope: CanonicalScopeV2;
}): MicrosoftDeveloperProjectionV1 {
  assertCanonicalScopeV2(input.scope, "Microsoft bridge scope");
  if (!Number.isFinite(input.now.getTime())) {
    throw new DeveloperIntelligenceError("Microsoft bridge time is invalid.");
  }
  const evidence = validateEvidenceState(input.evidence, input.scope);
  if (evidence.version !== MICROSOFT_EVIDENCE_STATE_VERSION) {
    throw new DeveloperIntelligenceError(
      "Microsoft bridge source version is unsupported.",
    );
  }
  const now = input.now.toISOString();
  const connections = input.connections.map((connection) => {
    if (
      connection.provider !== "microsoft" ||
      !sameScope(connection.scope, input.scope)
    ) {
      throw new DeveloperIntelligenceError(
        "Microsoft bridge connection escaped authenticated scope.",
      );
    }
    return connection;
  });
  const byConnection = new Map(
    connections.map((connection) => [connection.id, connection]),
  );
  const profiles = connections.map((connection): ConnectionProfileV1 => {
    const profile: ConnectionProfileV1 = {
      authType: "delegated_pkce",
      capabilityManifestHash:
        MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash,
      capabilityManifestId: MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1.id,
      checkedAt: now,
      connectedAt: connection.connectedAt,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      createdAt: connection.connectedAt,
      displayIdentity:
        connection.userPrincipalName || connection.displayName || "Microsoft",
      id: connection.id,
      provider: "microsoft",
      scope: input.scope,
      status:
        connection.status === "needs_reauthorisation"
          ? "needs_reauthorisation"
          : connection.status,
    };
    assertConnectionProfileV1(profile);
    return profile;
  });
  const selectedRoots = evidence.roots.filter((root) => root.selected);
  const grants = selectedRoots.map((root): ResourceGrantV1 => {
    const connection = byConnection.get(root.descriptor.connectionId);
    if (!connection || !sameScope(root.descriptor.scope, input.scope)) {
      throw new DeveloperIntelligenceError(
        "Microsoft evidence root escaped its connection scope.",
      );
    }
    const grant: ResourceGrantV1 = {
      capabilityMethods: microsoftMethods(root),
      checkedAt: root.lastSyncedAt ?? now,
      classificationCeiling: "confidential",
      connectionId: connection.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      displayName: root.descriptor.name,
      grantedAt: connection.connectedAt,
      id: microsoftGrantId(root),
      provider: "microsoft",
      ...(root.descriptor.providerParentObjectId
        ? {
            providerParentResourceId: root.descriptor.providerParentObjectId,
          }
        : {}),
      providerResourceId: root.descriptor.providerObjectId,
      resourceKind:
        root.descriptor.kind === "microsoft_outlook"
          ? "microsoft_mail_folder"
          : "microsoft_drive",
      ...(connection.status === "revoked" ? { revokedAt: now } : {}),
      scope: input.scope,
      selectors: [],
      status: connection.status === "revoked" ? "revoked" : "active",
    };
    assertResourceGrantV1(grant);
    assertResourceGrantAgainstManifestV1(
      grant,
      profiles.find((profile) => profile.id === connection.id)!,
      MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1,
      input.scope,
    );
    return grant;
  });
  const permissionByGrant = new Map<string, ConnectorPermissionSnapshotV1>();
  for (const grant of grants) {
    const connection = byConnection.get(grant.connectionId)!;
    const permissionSeed = {
      checkedAt: grant.checkedAt,
      connectionId: connection.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      providerPermissions: [...connection.grantedScopes].sort(),
      providerPrincipalId: connection.externalUserId,
      resourceGrantId: grant.id,
      status:
        connection.status === "connected"
          ? ("active" as const)
          : connection.status === "revoked"
            ? ("revoked" as const)
            : ("expired" as const),
    };
    const permission: ConnectorPermissionSnapshotV1 = {
      ...permissionSeed,
      hash: developerPermissionSnapshotHashV1(permissionSeed),
    };
    assertConnectorPermissionSnapshotV1(permission);
    permissionByGrant.set(grant.id, permission);
  }
  const rootDrafts = selectedRoots.map((root) => {
    const grant = grants.find(
      (candidate) => candidate.id === microsoftGrantId(root),
    )!;
    const records = evidence.records
      .filter(
        (record) =>
          record.connectionId === root.descriptor.connectionId &&
          record.rootProviderObjectId === root.descriptor.providerObjectId,
      )
      .sort((left, right) =>
        compareCodePoints(left.providerObjectId, right.providerObjectId),
      );
    const payloads = records.map((record) => microsoftPayload(record, grant));
    return { grant, payloads, records, root };
  });
  const components = rootDrafts.map(({ grant, payloads, root }) => ({
    connectionId: grant.connectionId,
    evidenceGeneration: 1,
    evidenceRootHash: sha256(
      stableJson(payloads.map((payload) => payload.sha256).sort()),
    ),
    provider: "microsoft" as const,
    providerResourceVersion: root.cursor?.updatedAt ?? root.lastSyncedAt ?? now,
    resourceGrantId: grant.id,
  }));
  const manifestHash = sha256(stableJson(components));
  const snapshot =
    components.length > 0
      ? ({
          components,
          contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
          createdAt: now,
          id: `snapshot_ms_${manifestHash.slice(0, 32)}`,
          manifestHash,
          scope: input.scope,
          status: selectedRoots.every((root) =>
            evidence.baselines.some(
              (baseline) =>
                baseline.rootKey ===
                `${root.descriptor.connectionId}:${root.descriptor.providerObjectId}`,
            ),
          )
            ? ("complete" as const)
            : ("incomplete" as const),
        } satisfies SnapshotIdentityV1)
      : undefined;
  if (snapshot) assertSnapshotIdentityV1(snapshot);
  const entries: DeveloperEvidenceEntryV1[] = [];
  if (snapshot) {
    for (const { grant, payloads, records, root } of rootDrafts) {
      const permission = permissionByGrant.get(grant.id)!;
      records.forEach((record, index) => {
        const payload = payloads[index]!;
        const envelope: EvidenceEnvelopeV1 = {
          classification: record.classification,
          connectionId: grant.connectionId,
          contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
          createdAt: now,
          freshness: {
            generation: 1,
            observedAt: root.lastSyncedAt ?? now,
            ...(record.modifiedAt
              ? { providerModifiedAt: record.modifiedAt }
              : {}),
            staleAfter: new Date(
              Date.parse(root.lastSyncedAt ?? now) + MICROSOFT_STALE_AFTER_MS,
            ).toISOString(),
            state: "fresh",
          },
          hash: payload.sha256,
          id: microsoftEvidenceId(grant, record, payload.sha256),
          kind:
            record.sourceType === "email"
              ? "microsoft_email"
              : record.sourceType === "attachment"
                ? "microsoft_attachment"
                : "microsoft_file",
          locator: {
            contentHash: payload.sha256,
            provider: "microsoft",
            providerObjectId: record.providerObjectId,
            providerVersion: record.version,
            resourceGrantId: grant.id,
            snapshotId: snapshot.id,
          },
          mimeType: record.mimeType,
          payloadRef: microsoftPayloadRef(grant, payload.sha256),
          permissionSnapshot: permission,
          provider: "microsoft",
          redactions: [],
          resourceGrantId: grant.id,
          scope: input.scope,
          sizeBytes: payload.sizeBytes,
          sourceTrust: "external_untrusted",
          truncation: { truncated: false },
        };
        assertEvidenceEnvelopeV1(envelope);
        entries.push({ envelope, payload });
      });
    }
  }
  const sourceHash = sha256(
    stableJson(
      jsonClone({ connections: input.connections, evidence: input.evidence }),
    ),
  );
  const marker: MicrosoftBridgeMarkerV1 = {
    active: true,
    appliedAt: now,
    connectionCount: profiles.length,
    evidenceCount: entries.length,
    grantCount: grants.length,
    manifestHash: MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash,
    ...(snapshot ? { snapshotId: snapshot.id } : {}),
    sourceHash,
    sourceVersion: MICROSOFT_EVIDENCE_STATE_VERSION,
  };
  return {
    entries,
    grants,
    marker,
    permissions: [...permissionByGrant.values()],
    profiles,
    ...(snapshot ? { snapshot } : {}),
  };
}

function microsoftMethods(
  root: MicrosoftEvidenceRootState,
): readonly DeveloperReadMethodV1[] {
  if (root.descriptor.kind === "microsoft_outlook") {
    return ["microsoft.mail.read"];
  }
  if (root.descriptor.kind === "microsoft_sharepoint") {
    return ["microsoft.files.read", "microsoft.sites.read"];
  }
  return ["microsoft.files.read"];
}

function microsoftGrantId(root: MicrosoftEvidenceRootState): string {
  return `grant_ms_${sha256(
    `${root.descriptor.connectionId}:${root.descriptor.kind}:${root.descriptor.providerObjectId}`,
  ).slice(0, 32)}`;
}

function microsoftPayload(
  record: MicrosoftSourceRecord,
  grant: ResourceGrantV1,
): DeveloperEvidencePayloadV1 {
  const value = {
    content: record.content,
    ...(record.deepLink ? { deepLink: record.deepLink } : {}),
    providerChecksum: record.checksum,
    providerObjectId: record.providerObjectId,
    providerVersion: record.version,
    resourceGrantId: grant.id,
    ...(record.structuredContent !== undefined
      ? { structuredContent: record.structuredContent as JsonValue }
      : {}),
    title: record.title,
  };
  const bytes = Buffer.from(stableJson(value), "utf8");
  if (bytes.byteLength > MAX_PAYLOAD_BYTES) {
    throw new DeveloperIntelligenceError(
      "Microsoft evidence payload exceeds the generic store limit.",
    );
  }
  return {
    bytesBase64: bytes.toString("base64"),
    mimeType: record.mimeType,
    sha256: sha256Bytes(bytes),
    sizeBytes: bytes.byteLength,
  };
}

function microsoftPayloadRef(grant: ResourceGrantV1, hash: string): string {
  return `payload_ms_${sha256(`${grant.id}:${hash}`).slice(0, 32)}`;
}

function microsoftEvidenceId(
  grant: ResourceGrantV1,
  record: MicrosoftSourceRecord,
  hash: string,
): string {
  return `evidence_ms_${sha256(
    `${grant.id}:${record.providerObjectId}:${record.version}:${hash}`,
  ).slice(0, 32)}`;
}

function evidenceRootHash(
  entries: readonly DeveloperEvidenceEntryV1[],
): string {
  return sha256(stableJson(entries.map((entry) => entry.envelope.hash).sort()));
}

/**
 * Everything about an evidence envelope that a second observation of the same
 * provider content must reproduce exactly. `createdAt` records when the
 * identity was first stored, while freshness and the permission snapshot are
 * refreshed by re-observation, so all three are projected away here.
 */
function evidenceEnvelopeIdentity(
  envelope: EvidenceEnvelopeV1,
): Record<string, unknown> {
  const { createdAt, freshness, permissionSnapshot, ...identity } = envelope;
  void createdAt;
  void freshness;
  void permissionSnapshot;
  return identity;
}

function snapshotIdentity(
  snapshot: SnapshotIdentityV1,
): Record<string, unknown> {
  const { createdAt, status, ...identity } = snapshot;
  void createdAt;
  void status;
  return identity;
}

function assertPayload(
  payload: DeveloperEvidencePayloadV1,
  envelope: EvidenceEnvelopeV1,
): void {
  if (
    typeof payload.bytesBase64 !== "string" ||
    payload.bytesBase64.length > Math.ceil(MAX_PAYLOAD_BYTES / 3) * 4 + 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      payload.bytesBase64,
    ) ||
    typeof payload.mimeType !== "string" ||
    payload.mimeType !== envelope.mimeType ||
    typeof payload.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(payload.sha256) ||
    payload.sha256 !== envelope.hash ||
    !Number.isSafeInteger(payload.sizeBytes) ||
    payload.sizeBytes < 0 ||
    payload.sizeBytes > MAX_PAYLOAD_BYTES ||
    payload.sizeBytes !== envelope.sizeBytes
  ) {
    throw new DeveloperIntelligenceError(
      "Developer evidence payload binding is invalid.",
    );
  }
  const bytes = Buffer.from(payload.bytesBase64, "base64");
  if (
    bytes.byteLength !== payload.sizeBytes ||
    bytes.toString("base64") !== payload.bytesBase64 ||
    !sameHash(sha256Bytes(bytes), payload.sha256)
  ) {
    throw new DeveloperIntelligenceError(
      "Developer evidence payload hash is invalid.",
    );
  }
}

function assertPermissionHash(permission: ConnectorPermissionSnapshotV1): void {
  const { hash, ...unsigned } = permission;
  if (!sameHash(hash, developerPermissionSnapshotHashV1(unsigned))) {
    throw new DeveloperIntelligenceError(
      "Connector permission hash does not match its canonical content.",
    );
  }
}

function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value as Record<string, unknown>).forEach((item) =>
      deepFreeze(item),
    );
    Object.freeze(value);
  }
  return value;
}

function sameScope(left: CanonicalScopeV2, right: CanonicalScopeV2): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.userId === right.userId &&
    left.workspaceId === right.workspaceId
  );
}

function validIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  );
}

function assertIdentifier(
  value: unknown,
  label: string,
): asserts value is string {
  if (!validIdentifier(value)) {
    throw new TypeError(`${label} must be a safe identifier.`);
  }
}

function hasCanonicalNotionPageRootAuthority(grant: ResourceGrantV1): boolean {
  const providerResourceId = grant.providerResourceId
    .replaceAll("-", "")
    .toLowerCase();
  return (
    grant.provider === "notion" &&
    grant.resourceKind === "notion_page_root" &&
    /^[0-9a-f]{32}$/.test(providerResourceId) &&
    grant.capabilityMethods.length === 1 &&
    grant.capabilityMethods[0] === "notion.page.fetch" &&
    grant.selectors.length === 1 &&
    grant.selectors[0]?.kind === "path" &&
    grant.selectors[0].value === `notion-page-root-v1:${providerResourceId}`
  );
}

function assertCanonicalProviderGrantAuthority(
  connection: ConnectionProfileV1,
  grant: ResourceGrantV1,
): void {
  if (
    connection.provider === "notion" &&
    !hasCanonicalNotionPageRootAuthority(grant)
  ) {
    throw new DeveloperIntelligenceError(
      "Notion page-root authority requires an explicit canonical resource selection.",
    );
  }
}

function assertTimestamp(value: string, label: string): void {
  if (typeof value !== "string" || !value || Number.isNaN(Date.parse(value))) {
    throw new TypeError(`${label} must be an ISO timestamp.`);
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function sameHash(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "hex");
  const rightBytes = Buffer.from(right, "hex");
  return (
    leftBytes.byteLength === 32 &&
    rightBytes.byteLength === 32 &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}

/**
 * Ordering that does not depend on the machine's locale.
 *
 * localeCompare orders differently under different locales and ICU builds. Two
 * of these sorts feed indexing input and snapshot components, so the same
 * evidence could produce a different manifest hash on another machine; the
 * rest are display order, kept consistent for the same reason.
 */
function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
