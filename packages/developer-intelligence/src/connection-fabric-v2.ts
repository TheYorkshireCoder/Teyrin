import { createHash } from "node:crypto";

import {
  CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
  assertAccountConnectionV2,
  assertConnectorManifestV2,
  assertEvidenceGenerationV2,
  assertOpenSourceResultV2,
  assertResourceGrantV2,
  type AccountConnectionV2,
  type ConnectionCapabilityManifestV1,
  type ConnectionProfileV1,
  type ConnectorAuthModeV2,
  type ConnectorDataClassV2,
  type ConnectorErrorV2,
  type ConnectorHealthV2,
  type ConnectorManifestV2,
  type ConnectorProviderV2,
  type ConnectorTransportKindV2,
  type DeveloperConnectorHealthV1,
  type DeveloperDataClassV1,
  type DeveloperResourceKindV1,
  type EvidenceEnvelopeV1,
  type EvidenceGenerationV2,
  type OpenSourceResultV2,
  type ResourceGrantV1,
  type ResourceGrantV2,
  type SnapshotIdentityV1,
} from "@teyrin/contracts";
import {
  connectorErrorV2,
  deriveConnectorLifecycleV2,
} from "@teyrin/connector-fabric";
import { stableJson } from "@teyrin/local-state";

import type { DeveloperEvidenceReadV1 } from "./index.js";

const RESOURCE_KIND_V2: Record<DeveloperResourceKindV1, string> = {
  cloudflare_account: "cloudflare.account",
  cloudflare_pages_project: "cloudflare.pages_project",
  cloudflare_worker: "cloudflare.worker",
  cloudflare_zone: "cloudflare.zone",
  github_repository: "github.repository",
  microsoft_drive: "microsoft.drive",
  microsoft_mail_folder: "microsoft.mail_folder",
  notion_page_root: "notion.page_root",
  sentry_project: "sentry.project",
  supabase_project: "supabase.project",
};

export interface DeveloperConnectorManifestProjectionOptionsV2 {
  readonly authModes: readonly ConnectorAuthModeV2[];
  readonly maxAttempts?: number;
  readonly normalizerVersion: string;
  readonly reviewedAt: string;
  readonly transport: ConnectorTransportKindV2;
}

export interface DeveloperProjectionRepositoryV2 {
  health(connectionId: string): DeveloperConnectorHealthV1 | undefined;
  listConnections(): readonly ConnectionProfileV1[];
  listEvidence(): readonly EvidenceEnvelopeV1[];
  listGrants(): readonly ResourceGrantV1[];
  listSnapshots(): readonly SnapshotIdentityV1[];
  readEvidence(evidenceId: string, now?: Date): DeveloperEvidenceReadV1;
  resolveReadAuthority(
    input: {
      readonly connectionId: string;
      readonly grantId: string;
      readonly method: unknown;
    },
    now: Date,
  ): unknown;
}

export interface DeveloperConnectorStateV2 {
  readonly accounts: readonly AccountConnectionV2[];
  readonly generations: readonly EvidenceGenerationV2[];
  readonly grants: readonly ResourceGrantV2[];
  readonly health: readonly ConnectorHealthV2[];
  readonly manifests: readonly ConnectorManifestV2[];
}

export function createDeveloperConnectorManifestV2(
  manifestV1: ConnectionCapabilityManifestV1,
  options: DeveloperConnectorManifestProjectionOptionsV2,
): ConnectorManifestV2 {
  const provider = manifestV1.provider as ConnectorProviderV2;
  const maxAttempts = options.maxAttempts ?? 3;
  const unsigned = {
    authModes: [...options.authModes],
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    dataClasses: manifestV1.dataClasses.map(projectDataClass),
    deniedCapabilities: [...manifestV1.deniedCapabilities],
    id: `${manifestV1.id}_projection_v2`,
    limits: {
      maxAttempts,
      maxItemsPerRequest: manifestV1.limits.maxItemsPerRequest,
      maxResponseBytes: manifestV1.limits.maxResponseBytes,
      timeoutMs: manifestV1.limits.timeoutMs,
    },
    normalizerVersion: options.normalizerVersion,
    provider,
    readMethods: [...manifestV1.allowedMethods],
    resourceKinds: manifestV1.resourceKinds.map(
      (kind) => RESOURCE_KIND_V2[kind],
    ),
    retryPolicy: {
      baseDelayMs: 1_000,
      maxAttempts,
      retryableErrors: ["rate_limited", "unavailable"],
    },
    reviewedAt: options.reviewedAt,
    transport: options.transport,
  } as const;
  const manifest: ConnectorManifestV2 = {
    ...unsigned,
    manifestHash: createHash("sha256")
      .update(stableJson(unsigned))
      .digest("hex"),
  };
  assertConnectorManifestV2(manifest);
  return manifest;
}

export function projectDeveloperAccountV2(
  connection: ConnectionProfileV1,
  manifest: ConnectorManifestV2,
): AccountConnectionV2 {
  if (
    connection.provider !== manifest.provider ||
    connection.capabilityManifestHash.length !== 64
  ) {
    throw new TypeError("Developer connection does not match V2 provider.");
  }
  const result: AccountConnectionV2 = {
    authMode: connection.authType,
    checkedAt: connection.checkedAt,
    ...(connection.connectedAt ? { connectedAt: connection.connectedAt } : {}),
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    createdAt: connection.createdAt,
    displayIdentity: connection.displayIdentity,
    id: connection.id,
    manifestHash: manifest.manifestHash,
    manifestId: manifest.id,
    principal: {
      tenantId: connection.scope.tenantId,
      userId: connection.scope.userId,
    },
    provider: manifest.provider,
    status: projectConnectionStatus(connection.status),
  };
  assertAccountConnectionV2(result);
  return result;
}

export function projectDeveloperGrantV2(
  grant: ResourceGrantV1,
): ResourceGrantV2 {
  const result: ResourceGrantV2 = {
    capabilityMethods: [...grant.capabilityMethods],
    checkedAt: grant.checkedAt,
    classificationCeiling: grant.classificationCeiling,
    connectionId: grant.connectionId,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    displayName: grant.displayName,
    grantedAt: grant.grantedAt,
    id: grant.id,
    provider: grant.provider,
    providerResourceId: grant.providerResourceId,
    resourceKind: RESOURCE_KIND_V2[grant.resourceKind],
    ...(grant.revokedAt ? { revokedAt: grant.revokedAt } : {}),
    scope: { ...grant.scope },
    status: grant.status,
  };
  assertResourceGrantV2(result);
  return result;
}

export function projectDeveloperGenerationV2(input: {
  readonly evidence: readonly EvidenceEnvelopeV1[];
  readonly grant: ResourceGrantV1;
  readonly snapshot: SnapshotIdentityV1;
}): EvidenceGenerationV2 | undefined {
  if (input.snapshot.status !== "complete") {
    throw new TypeError("Only complete V1 snapshots can project to V2.");
  }
  const component = input.snapshot.components.find(
    (candidate) =>
      candidate.connectionId === input.grant.connectionId &&
      candidate.resourceGrantId === input.grant.id &&
      candidate.provider === input.grant.provider,
  );
  if (!component) {
    throw new TypeError("Snapshot does not contain the requested grant.");
  }
  const componentIds = input.evidence
    .filter(
      (entry) =>
        entry.connectionId === input.grant.connectionId &&
        entry.resourceGrantId === input.grant.id &&
        entry.locator.snapshotId === input.snapshot.id,
    )
    .map((entry) => entry.id)
    .sort(compareCodePoints);
  if (componentIds.length === 0 || componentIds.length > 512) {
    // A legacy cache can retain a formerly-complete snapshot after its
    // corresponding evidence has been discarded or made unavailable. It is
    // never safe to invent a V2 generation from that partial state. Treat it
    // as an unprojectable cache entry instead: the normal connector sync will
    // replace it once the canonical authority is readable again.
    return undefined;
  }
  const result: EvidenceGenerationV2 = {
    completedAt: input.snapshot.createdAt,
    componentIds,
    connectionId: input.grant.connectionId,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    generation: component.evidenceGeneration,
    grantId: input.grant.id,
    id: boundedIdentifier(
      `generation_${input.grant.provider}`,
      `${input.snapshot.id}:${input.grant.id}`,
    ),
    omissions: [],
    scope: { ...input.grant.scope },
    snapshotId: input.snapshot.id,
    startedAt: input.snapshot.createdAt,
    status: "complete",
  };
  assertEvidenceGenerationV2(result);
  return result;
}

export function projectDeveloperConnectorStateV2(input: {
  readonly manifests: readonly ConnectorManifestV2[];
  readonly now: Date;
  readonly repository: DeveloperProjectionRepositoryV2;
}): DeveloperConnectorStateV2 {
  const manifests = new Map(
    input.manifests.map((manifest) => {
      assertConnectorManifestV2(manifest);
      return [manifest.provider, manifest] as const;
    }),
  );
  if (manifests.size !== input.manifests.length) {
    throw new TypeError("V2 provider manifests must be unique.");
  }
  const connections = input.repository.listConnections();
  const v1Grants = input.repository.listGrants();
  const evidence = input.repository.listEvidence();
  const snapshots = input.repository.listSnapshots();
  const accounts = connections.map((connection) =>
    projectDeveloperAccountV2(
      connection,
      requireManifest(manifests, connection.provider),
    ),
  );
  const grants = v1Grants.map(projectDeveloperGrantV2);
  const eligibleGrantIds = new Set<string>();
  for (const grant of v1Grants) {
    const manifest = requireManifest(manifests, grant.provider);
    const primaryReadMethod = manifest.readMethods[0];
    if (grant.status !== "active" || primaryReadMethod === undefined) {
      continue;
    }
    try {
      input.repository.resolveReadAuthority(
        {
          connectionId: grant.connectionId,
          grantId: grant.id,
          method: primaryReadMethod,
        },
        input.now,
      );
      eligibleGrantIds.add(grant.id);
    } catch {
      // The V2 view never widens the canonical V1 authority decision.
    }
  }
  const generations: EvidenceGenerationV2[] = [];
  for (const snapshot of snapshots) {
    if (snapshot.status !== "complete") continue;
    for (const component of snapshot.components) {
      const grant = v1Grants.find(
        (candidate) =>
          candidate.id === component.resourceGrantId &&
          candidate.connectionId === component.connectionId,
      );
      if (!grant) throw new TypeError("Snapshot references an unknown grant.");
      if (!eligibleGrantIds.has(grant.id)) continue;
      const generation = projectDeveloperGenerationV2({
        evidence,
        grant,
        snapshot,
      });
      if (generation) generations.push(generation);
    }
  }
  const health = connections.map((connection) =>
    projectHealth(
      connection,
      requireManifest(manifests, connection.provider),
      input.repository.health(connection.id),
      v1Grants,
      evidence,
      snapshots,
      eligibleGrantIds,
      input.now,
    ),
  );
  return {
    accounts,
    generations,
    grants,
    health,
    manifests: [...input.manifests],
  };
}

export function openDeveloperSourceV2(
  repository: DeveloperProjectionRepositoryV2,
  locatorId: string,
  now = new Date(),
): OpenSourceResultV2 {
  const read = repository.readEvidence(locatorId, now);
  const result: OpenSourceResultV2 = {
    classification: read.envelope.classification,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    displayTitle: read.envelope.locator.providerObjectId.slice(0, 240),
    excerpt: evidenceExcerpt(read),
    locatorId: read.envelope.id,
  };
  assertOpenSourceResultV2(result);
  return result;
}

function projectHealth(
  connection: ConnectionProfileV1,
  manifest: ConnectorManifestV2,
  v1Health: DeveloperConnectorHealthV1 | undefined,
  grants: readonly ResourceGrantV1[],
  evidence: readonly EvidenceEnvelopeV1[],
  snapshots: readonly SnapshotIdentityV1[],
  eligibleGrantIds: ReadonlySet<string>,
  now: Date,
): ConnectorHealthV2 {
  const activeGrants = grants.filter(
    (grant) =>
      grant.connectionId === connection.id &&
      grant.status === "active" &&
      (connection.provider !== "notion" || eligibleGrantIds.has(grant.id)),
  );
  const eligibleSnapshotIds = new Set(
    snapshots
      .filter(
        (snapshot) =>
          snapshot.status === "complete" &&
          snapshot.components.some(
            (component) =>
              component.connectionId === connection.id &&
              eligibleGrantIds.has(component.resourceGrantId),
          ),
      )
      .map((snapshot) => snapshot.id),
  );
  const eligibleEvidence = evidence.filter(
    (entry) =>
      entry.connectionId === connection.id &&
      eligibleGrantIds.has(entry.resourceGrantId) &&
      eligibleSnapshotIds.has(entry.locator.snapshotId),
  );
  const freshness =
    eligibleEvidence.length === 0
      ? "unknown"
      : eligibleEvidence.some(
            (entry) =>
              entry.freshness.state !== "fresh" ||
              Date.parse(entry.freshness.staleAfter) <= now.getTime(),
          )
        ? "stale"
        : "current";
  return {
    checkedAt: v1Health?.checkedAt ?? connection.checkedAt,
    connectionId: connection.id,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    ...(v1Health?.errorCode ? { error: projectHealthError(v1Health) } : {}),
    ...(v1Health?.lastSuccessfulSyncAt
      ? { lastSuccessfulSyncAt: v1Health.lastSuccessfulSyncAt }
      : {}),
    lifecycle: deriveConnectorLifecycleV2({
      activeGrantCount: activeGrants.length,
      authInProgress: false,
      available: true,
      connectionStatus: projectConnectionStatus(
        v1Health?.status ?? connection.status,
      ),
      eligibleCompleteGenerationCount: eligibleSnapshotIds.size,
      freshness,
      selectingResources:
        connection.provider === "notion" && activeGrants.length === 0,
      syncInProgress: false,
    }),
    provider: manifest.provider,
    resourceCount: activeGrants.length,
  };
}

function projectConnectionStatus(
  status: ConnectionProfileV1["status"],
): AccountConnectionV2["status"] {
  switch (status) {
    case "connected":
      return "connected";
    case "degraded":
    case "rate_limited":
      return "degraded";
    case "needs_reauthorisation":
    case "not_configured":
      return "reconnect_required";
    case "revoked":
      return "revoked";
  }
}

function projectHealthError(
  health: DeveloperConnectorHealthV1,
): ConnectorErrorV2 {
  switch (health.errorCode) {
    case "access_denied":
      return connectorErrorV2({ code: "permission_denied" });
    case "configuration":
      return connectorErrorV2({ code: "configuration" });
    case "consent_required":
      return connectorErrorV2({ code: "action_required" });
    case "invalid_provider_response":
      return connectorErrorV2({ code: "invalid_response" });
    case "provider_unavailable":
      return connectorErrorV2({ code: "unavailable" });
    case "rate_limited":
      return connectorErrorV2({
        code: "rate_limited",
        ...(health.retryAt ? { retryAt: health.retryAt } : {}),
      });
    case "token_expired":
      return connectorErrorV2({ code: "revoked" });
    case undefined:
      throw new TypeError("Connector health has no error to project.");
  }
}

function evidenceExcerpt(read: DeveloperEvidenceReadV1): string {
  const decoded = Buffer.from(read.payload.bytesBase64, "base64");
  if (decoded.byteLength !== read.payload.sizeBytes) {
    throw new TypeError("Developer evidence payload length does not match.");
  }
  if (!/^text\/|application\/(?:json|xml)/u.test(read.payload.mimeType)) {
    return `[${read.payload.mimeType}; ${read.payload.sizeBytes} bytes]`;
  }
  const text = decoded.toString("utf8").slice(0, 64_000);
  return text.length > 0 ? text : "[Empty text source]";
}

function projectDataClass(value: DeveloperDataClassV1): ConnectorDataClassV2 {
  return value === "source_content" ? "file_content" : value;
}

function requireManifest(
  manifests: ReadonlyMap<ConnectorProviderV2, ConnectorManifestV2>,
  provider: ConnectorProviderV2,
): ConnectorManifestV2 {
  const manifest = manifests.get(provider);
  if (!manifest) throw new TypeError(`Missing V2 manifest for ${provider}.`);
  return manifest;
}

function boundedIdentifier(prefix: string, source: string): string {
  return `${prefix}_${createHash("sha256").update(source).digest("hex").slice(0, 32)}`;
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
