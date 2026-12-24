import { createHash } from "node:crypto";

import {
  CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
  assertAccountConnectionV2,
  assertConnectRequestV2,
  assertConnectionRequestV2,
  assertGrantResourceRequestV2,
  assertOpenSourceRequestV2,
  assertResourceGrantV2,
  assertRevokeRequestV2,
  assertSyncResourceRequestV2,
  githubConnectionMayAttemptDiscoveryV1,
  type AccountConnectionV2,
  type ConnectionCapabilityManifestV1,
  type ConnectionProfileV1,
  type ConnectorErrorV2,
  type ConnectorHealthV2,
  type ConnectorManifestV2,
  type DeveloperConnectorHealthV1,
  type EvidenceGenerationV2,
  type OpenSourceResultV2,
  type ResourceGrantV1,
  type ResourceGrantV2,
  type ResourceOptionV2,
  type SnapshotIdentityV1,
} from "@teyrin/contracts";
import {
  connectorErrorV2,
  deriveConnectorLifecycleV2,
  type ConnectorAdapterV2,
} from "@teyrin/connector-fabric";
import type {
  DeveloperEvidenceReadV1,
  DeveloperIntelligenceRepository,
} from "@teyrin/developer-intelligence";
import { stableJson } from "@teyrin/local-state";

import type {
  GitHubConnectionResultV1,
  GitHubDevelopmentRuntime,
  GitHubRepositoryDescriptorV1,
} from "./index.js";

const GITHUB_RESOURCE_KIND_V2 = "github.repository";
const GITHUB_MANIFEST_ID_V2 = "manifest_github_read_v2";
const GITHUB_NORMALIZER_VERSION_V2 = "github_normalizer_v2";

type GitHubRuntimeProjection = Pick<
  GitHubDevelopmentRuntime,
  | "grantRepository"
  | "listRepositories"
  | "registerConnection"
  | "syncRepository"
>;

type GitHubRepositoryProjection = Pick<
  DeveloperIntelligenceRepository,
  | "health"
  | "listConnections"
  | "listEvidence"
  | "listGrants"
  | "listSnapshots"
  | "readEvidence"
  | "resolveReadAuthority"
  | "revokeConnection"
  | "revokeGrant"
  | "upsertConnection"
>;

export interface GitHubConnectorAdapterV2Options {
  readonly connectAccount: () => Promise<GitHubConnectionResultV1>;
  readonly manifestV1: ConnectionCapabilityManifestV1;
  readonly now?: () => Date;
  readonly repository: GitHubRepositoryProjection;
  readonly revokeAccountCredential: (
    connection: ConnectionProfileV1,
  ) => Promise<void>;
  readonly revokeWorkspaceCredential?: (input: {
    readonly connectionId: string;
    readonly grantId: string;
  }) => Promise<void>;
  readonly runtime: GitHubRuntimeProjection;
}

/**
 * Strict V2 projection over the accepted GitHub V1 authority and transport.
 *
 * The adapter owns no credential or evidence state. Every read is resolved
 * through the existing encrypted repository and bounded GitHub runtime. This
 * makes disabling the adapter a complete rollback.
 */
export class GitHubConnectorAdapterV2 implements ConnectorAdapterV2 {
  readonly manifest: ConnectorManifestV2;
  readonly #connectAccount: () => Promise<GitHubConnectionResultV1>;
  readonly #now: () => Date;
  readonly #repository: GitHubRepositoryProjection;
  readonly #revokeAccountCredential: (
    connection: ConnectionProfileV1,
  ) => Promise<void>;
  readonly #revokeWorkspaceCredential?: (input: {
    readonly connectionId: string;
    readonly grantId: string;
  }) => Promise<void>;
  readonly #runtime: GitHubRuntimeProjection;

  constructor(options: GitHubConnectorAdapterV2Options) {
    if (options.manifestV1.provider !== "github") {
      throw new TypeError("GitHub V2 adapter requires the GitHub V1 manifest.");
    }
    this.manifest = createGitHubConnectorManifestV2(options.manifestV1);
    this.#connectAccount = options.connectAccount;
    this.#now = options.now ?? (() => new Date());
    this.#repository = options.repository;
    this.#revokeAccountCredential = options.revokeAccountCredential;
    this.#revokeWorkspaceCredential = options.revokeWorkspaceCredential;
    this.#runtime = options.runtime;
  }

  async connect(
    request: Parameters<ConnectorAdapterV2["connect"]>[0],
  ): Promise<AccountConnectionV2> {
    assertConnectRequestV2(request);
    const connected = await this.#connectAccount();
    const stored = this.#runtime.registerConnection(
      connected,
      request.idempotencyKey,
    );
    return projectAccountConnection(stored, this.manifest);
  }

  async refresh(
    request: Parameters<ConnectorAdapterV2["refresh"]>[0],
  ): Promise<AccountConnectionV2> {
    assertConnectionRequestV2(request);
    const connection = this.#connection(request.connectionId);
    await this.#runtime.listRepositories(connection.id);
    const refreshed = this.#repository.upsertConnection(
      {
        ...connection,
        checkedAt: this.#now().toISOString(),
        status: "connected",
      },
      `${request.requestId}_refresh`,
    );
    return projectAccountConnection(refreshed, this.manifest);
  }

  async discoverResources(
    request: Parameters<ConnectorAdapterV2["discoverResources"]>[0],
  ): Promise<readonly ResourceOptionV2[]> {
    assertConnectionRequestV2(request);
    this.#connection(request.connectionId);
    const repositories = await this.#runtime.listRepositories(
      request.connectionId,
    );
    if (repositories.length > this.manifest.limits.maxItemsPerRequest) {
      throw new TypeError("GitHub resource discovery exceeded its manifest.");
    }
    return repositories.map((repository) =>
      projectRepositoryOption(request.connectionId, repository),
    );
  }

  async grantResource(
    request: Parameters<ConnectorAdapterV2["grantResource"]>[0],
  ): Promise<ResourceGrantV2> {
    assertGrantResourceRequestV2(request);
    this.#connection(request.connectionId);
    const resources = await this.#runtime.listRepositories(
      request.connectionId,
    );
    const selected = resources.find(
      (resource) =>
        resourceOptionId(
          request.connectionId,
          resource.providerRepositoryId,
        ) === request.resourceOptionId,
    );
    if (!selected) {
      throw new TypeError("GitHub resource option is unavailable.");
    }
    const grant = await this.#runtime.grantRepository({
      classificationCeiling: request.classificationCeiling,
      connectionId: request.connectionId,
      idempotencyKey: request.idempotencyKey,
      providerRepositoryId: selected.providerRepositoryId,
    });
    return projectGrant(grant);
  }

  async sync(
    request: Parameters<ConnectorAdapterV2["sync"]>[0],
  ): Promise<EvidenceGenerationV2> {
    assertSyncResourceRequestV2(request);
    const grant = this.#activeGrant(request.connectionId, request.grantId);
    this.#repository.resolveReadAuthority(
      {
        connectionId: request.connectionId,
        grantId: request.grantId,
        method: "github.repository.snapshot",
      },
      this.#now(),
    );
    const snapshot = await this.#runtime.syncRepository({
      connectionId: request.connectionId,
      grantId: request.grantId,
      idempotencyKey: request.idempotencyKey,
    });
    return this.#projectGeneration(snapshot, grant);
  }

  async health(
    request: Parameters<ConnectorAdapterV2["health"]>[0],
  ): Promise<ConnectorHealthV2> {
    assertConnectionRequestV2(request);
    const connection = this.#connection(request.connectionId, true);
    const grants = this.#repository
      .listGrants()
      .filter(
        (grant) =>
          grant.connectionId === connection.id && grant.status === "active",
      );
    const eligibleGrantIds = new Set<string>();
    for (const grant of grants) {
      try {
        this.#repository.resolveReadAuthority(
          {
            connectionId: connection.id,
            grantId: grant.id,
            method: "github.repository.snapshot",
          },
          this.#now(),
        );
        eligibleGrantIds.add(grant.id);
      } catch {
        // Eligibility is reflected as degraded; health performs no provider I/O.
      }
    }
    const snapshots = this.#repository.listSnapshots();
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
    const evidence = this.#repository
      .listEvidence()
      .filter(
        (entry) =>
          entry.connectionId === connection.id &&
          eligibleSnapshotIds.has(entry.locator.snapshotId),
      );
    const freshness =
      evidence.length === 0
        ? "unknown"
        : evidence.some(
              (entry) =>
                entry.freshness.state === "stale" ||
                Date.parse(entry.freshness.staleAfter) <= this.#now().getTime(),
            )
          ? "stale"
          : "current";
    const v1Health = this.#repository.health(connection.id);
    return {
      checkedAt: v1Health?.checkedAt ?? connection.checkedAt,
      connectionId: connection.id,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      ...(v1Health?.errorCode ? { error: projectHealthError(v1Health) } : {}),
      ...(v1Health?.lastSuccessfulSyncAt
        ? { lastSuccessfulSyncAt: v1Health.lastSuccessfulSyncAt }
        : {}),
      lifecycle: deriveConnectorLifecycleV2({
        activeGrantCount: grants.length,
        authInProgress: false,
        available: true,
        connectionStatus: projectConnectionStatus(connection.status),
        eligibleCompleteGenerationCount: eligibleSnapshotIds.size,
        freshness,
        selectingResources: false,
        syncInProgress: false,
      }),
      provider: "github",
      resourceCount: grants.length,
    };
  }

  async revoke(
    request: Parameters<ConnectorAdapterV2["revoke"]>[0],
  ): Promise<void> {
    assertRevokeRequestV2(request);
    const connection = this.#connection(request.connectionId, true);
    const revokedAt = this.#now().toISOString();
    if (request.target === "account") {
      this.#repository.revokeConnection(
        connection.id,
        revokedAt,
        `${request.requestId}_account`,
      );
      await this.#revokeAccountCredential(connection);
      return;
    }
    const grant = this.#grant(connection.id, request.grantId!, true);
    if (grant.status !== "revoked") {
      this.#repository.revokeGrant(
        grant.id,
        revokedAt,
        `${request.requestId}_grant`,
      );
    }
    await this.#revokeWorkspaceCredential?.({
      connectionId: connection.id,
      grantId: grant.id,
    });
  }

  async openSource(
    request: Parameters<ConnectorAdapterV2["openSource"]>[0],
  ): Promise<OpenSourceResultV2> {
    assertOpenSourceRequestV2(request);
    const read = this.#repository.readEvidence(request.locatorId, this.#now());
    if (read.envelope.provider !== "github") {
      throw new TypeError("Source locator is not GitHub evidence.");
    }
    return {
      classification: read.envelope.classification,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      displayTitle: read.envelope.locator.providerObjectId.slice(0, 240),
      excerpt: evidenceExcerpt(read),
      locatorId: read.envelope.id,
    };
  }

  #connection(
    connectionId: string,
    includeRevoked = false,
  ): ConnectionProfileV1 {
    const connection = this.#repository
      .listConnections()
      .find(
        (candidate) =>
          candidate.id === connectionId && candidate.provider === "github",
      );
    if (
      !connection ||
      (!includeRevoked &&
        !githubConnectionMayAttemptDiscoveryV1(connection.status))
    ) {
      throw new TypeError("GitHub connection is unavailable.");
    }
    return connection;
  }

  #activeGrant(connectionId: string, grantId: string): ResourceGrantV1 {
    return this.#grant(connectionId, grantId, false);
  }

  #grant(
    connectionId: string,
    grantId: string,
    includeRevoked: boolean,
  ): ResourceGrantV1 {
    const grant = this.#repository
      .listGrants()
      .find(
        (candidate) =>
          candidate.id === grantId &&
          candidate.connectionId === connectionId &&
          candidate.provider === "github" &&
          (includeRevoked || candidate.status === "active"),
      );
    if (!grant) throw new TypeError("GitHub resource grant is unavailable.");
    return grant;
  }

  #projectGeneration(
    snapshot: SnapshotIdentityV1,
    grant: ResourceGrantV1,
  ): EvidenceGenerationV2 {
    if (snapshot.status !== "complete") {
      throw new TypeError("GitHub V2 requires a complete V1 snapshot.");
    }
    const component = snapshot.components.find(
      (candidate) =>
        candidate.connectionId === grant.connectionId &&
        candidate.resourceGrantId === grant.id &&
        candidate.provider === "github",
    );
    if (!component) {
      throw new TypeError(
        "GitHub snapshot does not contain the requested grant.",
      );
    }
    const componentIds = this.#repository
      .listEvidence()
      .filter(
        (entry) =>
          entry.connectionId === grant.connectionId &&
          entry.resourceGrantId === grant.id &&
          entry.locator.snapshotId === snapshot.id,
      )
      .map((entry) => entry.id)
      .sort(compareCodePoints);
    if (componentIds.length === 0) {
      throw new TypeError(
        "GitHub snapshot has no eligible evidence components.",
      );
    }
    return {
      completedAt: snapshot.createdAt,
      componentIds,
      connectionId: grant.connectionId,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      generation: component.evidenceGeneration,
      grantId: grant.id,
      id: boundedIdentifier("generation_github", `${snapshot.id}:${grant.id}`),
      omissions: [],
      scope: { ...grant.scope },
      snapshotId: snapshot.id,
      startedAt: snapshot.createdAt,
      status: "complete",
    };
  }
}

export function createGitHubConnectorManifestV2(
  manifestV1: ConnectionCapabilityManifestV1,
): ConnectorManifestV2 {
  if (manifestV1.provider !== "github") {
    throw new TypeError("GitHub manifest projection requires provider github.");
  }
  const unsigned = {
    authModes: ["oauth_device", "personal_token"],
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    dataClasses: manifestV1.dataClasses.map(mapGitHubDataClass),
    deniedCapabilities: manifestV1.deniedCapabilities,
    id: GITHUB_MANIFEST_ID_V2,
    limits: {
      maxAttempts: 4,
      maxItemsPerRequest: manifestV1.limits.maxItemsPerRequest,
      maxResponseBytes: manifestV1.limits.maxResponseBytes,
      timeoutMs: manifestV1.limits.timeoutMs,
    },
    normalizerVersion: GITHUB_NORMALIZER_VERSION_V2,
    provider: "github",
    readMethods: manifestV1.allowedMethods,
    resourceKinds: [GITHUB_RESOURCE_KIND_V2],
    retryPolicy: {
      baseDelayMs: 5_000,
      maxAttempts: 4,
      retryableErrors: ["rate_limited", "unavailable"],
    },
    reviewedAt: "2026-08-20T00:00:00.000Z",
    transport: "official_sdk",
  } as const;
  return {
    ...unsigned,
    manifestHash: createHash("sha256")
      .update(stableJson(unsigned))
      .digest("hex"),
  };
}

function projectAccountConnection(
  connection: ConnectionProfileV1,
  manifest: ConnectorManifestV2,
): AccountConnectionV2 {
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
    provider: "github",
    status: projectConnectionStatus(connection.status),
  };
  assertAccountConnectionV2(result);
  return result;
}

function projectRepositoryOption(
  connectionId: string,
  repository: GitHubRepositoryDescriptorV1,
): ResourceOptionV2 {
  return {
    connectionId,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    displayName: repository.fullName.slice(0, 240),
    id: resourceOptionId(connectionId, repository.providerRepositoryId),
    parentId: boundedIdentifier("github_owner", repository.ownerLogin),
    provider: "github",
    resourceKind: GITHUB_RESOURCE_KIND_V2,
    selectable: true,
  };
}

function projectGrant(grant: ResourceGrantV1): ResourceGrantV2 {
  if (
    grant.provider !== "github" ||
    grant.resourceKind !== "github_repository"
  ) {
    throw new TypeError("GitHub grant projection received another provider.");
  }
  const result: ResourceGrantV2 = {
    capabilityMethods: grant.capabilityMethods,
    checkedAt: grant.checkedAt,
    classificationCeiling: grant.classificationCeiling,
    connectionId: grant.connectionId,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    displayName: grant.displayName,
    grantedAt: grant.grantedAt,
    id: grant.id,
    provider: "github",
    providerResourceId: grant.providerResourceId,
    resourceKind: GITHUB_RESOURCE_KIND_V2,
    ...(grant.revokedAt ? { revokedAt: grant.revokedAt } : {}),
    scope: { ...grant.scope },
    status: grant.status,
  };
  assertResourceGrantV2(result);
  return result;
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
    throw new TypeError("GitHub evidence payload length does not match.");
  }
  if (!/^text\/|application\/(?:json|xml)/u.test(read.payload.mimeType)) {
    return `[${read.payload.mimeType}; ${read.payload.sizeBytes} bytes]`;
  }
  const text = decoded.toString("utf8").slice(0, 64_000);
  return text.length > 0 ? text : "[Empty text source]";
}

function mapGitHubDataClass(
  dataClass: ConnectionCapabilityManifestV1["dataClasses"][number],
) {
  if (dataClass === "source_content") return "file_content" as const;
  return dataClass;
}

function resourceOptionId(
  connectionId: string,
  providerRepositoryId: string,
): string {
  return boundedIdentifier(
    "option_github",
    `${connectionId}:${providerRepositoryId}`,
  );
}

function boundedIdentifier(prefix: string, source: string): string {
  return `${prefix}_${createHash("sha256").update(source).digest("hex").slice(0, 32)}`;
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
