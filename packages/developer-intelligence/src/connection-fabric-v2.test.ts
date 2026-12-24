import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
  type CanonicalScopeV2,
  type ConnectionProfileV1,
  type ConnectorPermissionSnapshotV1,
  type DeveloperConnectorHealthV1,
  type EvidenceEnvelopeV1,
  type ResourceGrantV1,
  type SnapshotIdentityV1,
} from "@teyrin/contracts";
import { stableJson } from "@teyrin/local-state";

import {
  MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1,
  developerCapabilityManifestHashV1,
  type DeveloperEvidenceReadV1,
} from "./index.js";
import {
  createDeveloperConnectorManifestV2,
  openDeveloperSourceV2,
  projectDeveloperGenerationV2,
  projectDeveloperConnectorStateV2,
  type DeveloperProjectionRepositoryV2,
} from "./connection-fabric-v2.js";

const NOW = new Date("2030-01-10T12:00:00.000Z");
const scope: CanonicalScopeV2 = {
  tenantId: "tenant_test",
  userId: "user_test",
  workspaceId: "workspace_test",
};
const manifest = createDeveloperConnectorManifestV2(
  MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1,
  {
    authModes: ["delegated_pkce"],
    normalizerVersion: "microsoft_projection_v2",
    reviewedAt: "2026-08-20T00:00:00.000Z",
    transport: "fixed_https",
  },
);

test("projects a strict, stable V2 manifest from the reviewed V1 boundary", () => {
  const repeated = createDeveloperConnectorManifestV2(
    MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1,
    {
      authModes: ["delegated_pkce"],
      normalizerVersion: "microsoft_projection_v2",
      reviewedAt: "2026-08-20T00:00:00.000Z",
      transport: "fixed_https",
    },
  );

  assert.deepEqual(repeated, manifest);
  assert.equal(manifest.provider, "microsoft");
  assert.deepEqual(manifest.resourceKinds, [
    "microsoft.drive",
    "microsoft.mail_folder",
  ]);
  assert.deepEqual(manifest.dataClasses, ["file_content"]);
  assert.equal(manifest.manifestHash, sha256(stableJson(unsigned(manifest))));
});

test("projects principal accounts and exact-workspace grants without provider fetch", () => {
  const repository = repositoryFixture();
  const state = projectDeveloperConnectorStateV2({
    manifests: [manifest],
    now: NOW,
    repository,
  });

  assert.deepEqual(state.accounts[0]?.principal, {
    tenantId: scope.tenantId,
    userId: scope.userId,
  });
  assert.deepEqual(state.grants[0]?.scope, scope);
  assert.equal(state.generations.length, 1);
  assert.equal(state.health[0]?.lifecycle, "ready");
  assert.equal(repository.authorityChecks, 1);
  assert.equal(repository.providerFetches, 0);
});

test("does not project revoked grant evidence from a mixed snapshot", () => {
  const repository = repositoryFixture({ mixedRevokedGrant: true });
  const state = projectDeveloperConnectorStateV2({
    manifests: [manifest],
    now: NOW,
    repository,
  });

  assert.equal(state.grants.length, 2);
  assert.equal(state.generations.length, 1);
  assert.equal(state.generations[0]?.grantId, activeGrant().id);
  assert.deepEqual(state.generations[0]?.componentIds, [activeEvidence().id]);
  assert.equal(state.health[0]?.lifecycle, "ready");
});

test("fails closed when canonical permission checks deny all resources", () => {
  const repository = repositoryFixture({ denyAuthority: true });
  const state = projectDeveloperConnectorStateV2({
    manifests: [manifest],
    now: NOW,
    repository,
  });

  assert.equal(state.generations.length, 0);
  assert.equal(state.health[0]?.lifecycle, "degraded");
  assert.equal(repository.providerFetches, 0);
});

test("quarantines a complete legacy snapshot without eligible evidence", () => {
  const repository = repositoryFixture({ missingEvidence: true });
  const state = projectDeveloperConnectorStateV2({
    manifests: [manifest],
    now: NOW,
    repository,
  });

  assert.equal(state.accounts[0]?.status, "connected");
  assert.equal(state.grants[0]?.status, "active");
  assert.deepEqual(state.generations, []);
  assert.equal(state.health[0]?.lifecycle, "degraded");
  assert.equal(repository.providerFetches, 0);
});

test("quarantines an oversized legacy evidence cache", () => {
  const grant = activeGrant();
  const legacyEntries = Array.from({ length: 513 }, (_, index) =>
    evidence(grant, `evidence_microsoft_legacy_${index}`),
  );

  assert.equal(
    projectDeveloperGenerationV2({
      evidence: legacyEntries,
      grant,
      snapshot: snapshot(false),
    }),
    undefined,
  );
});

test("canonical health can require reconnection even when the profile lags", () => {
  const state = projectDeveloperConnectorStateV2({
    manifests: [manifest],
    now: NOW,
    repository: repositoryFixture({ healthStatus: "needs_reauthorisation" }),
  });

  assert.equal(state.accounts[0]?.status, "connected");
  assert.equal(state.health[0]?.lifecycle, "reconnect_required");
});

test("opens only canonical evidence and preserves its classification", () => {
  const repository = repositoryFixture();
  const opened = openDeveloperSourceV2(repository, activeEvidence().id, NOW);

  assert.equal(opened.classification, "confidential");
  assert.equal(opened.excerpt, "bounded evidence");
  assert.equal(opened.locatorId, activeEvidence().id);
  assert.throws(
    () => openDeveloperSourceV2(repository, "evidence_unknown", NOW),
    /unavailable/,
  );
});

test("rejects a provider state without its compiled V2 manifest", () => {
  assert.throws(
    () =>
      projectDeveloperConnectorStateV2({
        manifests: [],
        now: NOW,
        repository: repositoryFixture(),
      }),
    /Missing V2 manifest/,
  );
});

test("a connected Notion account with no selected page awaits resources", () => {
  const notionV1Seed = {
    allowedMethods: ["notion.page.fetch", "notion.search"] as const,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    dataClasses: ["source_content"] as const,
    deniedCapabilities: [
      "arbitrary.command",
      "notion.comment.write",
      "notion.database.mutate",
      "notion.page.write",
      "secret.read",
    ] as const,
    id: "manifest_notion_projection_test",
    limits: {
      maxItemsPerRequest: 50,
      maxResponseBytes: 4 * 1024 * 1024,
      timeoutMs: 30_000,
    },
    provider: "notion" as const,
    resourceKinds: ["notion_page_root"] as const,
    reviewedAt: "2026-08-20T00:00:00.000Z",
  };
  const notionV1 = {
    ...notionV1Seed,
    manifestHash: developerCapabilityManifestHashV1(notionV1Seed),
  };
  const notionV2 = createDeveloperConnectorManifestV2(notionV1, {
    authModes: ["delegated_pkce"],
    normalizerVersion: "notion_projection_test",
    reviewedAt: "2026-08-20T00:00:00.000Z",
    transport: "hosted_mcp_https",
  });
  const notionConnection: ConnectionProfileV1 = {
    authType: "delegated_pkce",
    capabilityManifestHash: notionV1.manifestHash,
    capabilityManifestId: notionV1.id,
    checkedAt: NOW.toISOString(),
    connectedAt: NOW.toISOString(),
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    createdAt: NOW.toISOString(),
    displayIdentity: "Notion workspace",
    id: "connection_notion_projection",
    provider: "notion",
    scope,
    status: "connected",
  };
  const repository: DeveloperProjectionRepositoryV2 = {
    health: () => ({
      checkedAt: NOW.toISOString(),
      connectionId: notionConnection.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      status: "connected",
    }),
    listConnections: () => [notionConnection],
    listEvidence: () => [],
    listGrants: () => [],
    listSnapshots: () => [],
    readEvidence: () => {
      throw new TypeError("No evidence selected.");
    },
    resolveReadAuthority: () => {
      throw new TypeError("No resource selected.");
    },
  };

  const state = projectDeveloperConnectorStateV2({
    manifests: [notionV2],
    now: NOW,
    repository,
  });

  assert.equal(state.accounts[0]?.status, "connected");
  assert.equal(state.grants.length, 0);
  assert.equal(state.health[0]?.lifecycle, "selecting_resources");
  assert.equal(state.health[0]?.resourceCount, 0);
});

class FixtureRepository implements DeveloperProjectionRepositoryV2 {
  authorityChecks = 0;
  providerFetches = 0;
  readonly #denyAuthority: boolean;
  readonly #healthStatus: DeveloperConnectorHealthV1["status"];
  readonly #missingEvidence: boolean;
  readonly #mixedRevokedGrant: boolean;

  constructor(options: {
    readonly denyAuthority: boolean;
    readonly healthStatus: DeveloperConnectorHealthV1["status"];
    readonly missingEvidence: boolean;
    readonly mixedRevokedGrant: boolean;
  }) {
    this.#denyAuthority = options.denyAuthority;
    this.#healthStatus = options.healthStatus;
    this.#missingEvidence = options.missingEvidence;
    this.#mixedRevokedGrant = options.mixedRevokedGrant;
  }

  health(): DeveloperConnectorHealthV1 {
    return {
      checkedAt: NOW.toISOString(),
      connectionId: connection().id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      lastSuccessfulSyncAt: NOW.toISOString(),
      ...(this.#healthStatus === "needs_reauthorisation"
        ? { errorCode: "token_expired" as const }
        : {}),
      status: this.#healthStatus,
    };
  }

  listConnections(): readonly ConnectionProfileV1[] {
    return [connection()];
  }

  listEvidence(): readonly EvidenceEnvelopeV1[] {
    if (this.#missingEvidence) return [];
    return this.#mixedRevokedGrant
      ? [activeEvidence(), revokedEvidence()]
      : [activeEvidence()];
  }

  listGrants(): readonly ResourceGrantV1[] {
    return this.#mixedRevokedGrant
      ? [activeGrant(), revokedGrant()]
      : [activeGrant()];
  }

  listSnapshots(): readonly SnapshotIdentityV1[] {
    return [snapshot(this.#mixedRevokedGrant)];
  }

  readEvidence(evidenceId: string): DeveloperEvidenceReadV1 {
    if (evidenceId !== activeEvidence().id) {
      throw new TypeError("Evidence is unavailable in this workspace.");
    }
    const bytes = Buffer.from("bounded evidence", "utf8");
    return {
      envelope: activeEvidence(),
      payload: {
        bytesBase64: bytes.toString("base64"),
        mimeType: "text/plain",
        sha256: sha256Bytes(bytes),
        sizeBytes: bytes.byteLength,
      },
    };
  }

  resolveReadAuthority(): unknown {
    this.authorityChecks += 1;
    if (this.#denyAuthority) throw new TypeError("Permission denied.");
    return { allowed: true };
  }
}

function repositoryFixture(
  options: {
    readonly denyAuthority?: boolean;
    readonly healthStatus?: DeveloperConnectorHealthV1["status"];
    readonly missingEvidence?: boolean;
    readonly mixedRevokedGrant?: boolean;
  } = {},
): FixtureRepository {
  return new FixtureRepository({
    denyAuthority: options.denyAuthority ?? false,
    healthStatus: options.healthStatus ?? "connected",
    missingEvidence: options.missingEvidence ?? false,
    mixedRevokedGrant: options.mixedRevokedGrant ?? false,
  });
}

function connection(): ConnectionProfileV1 {
  return {
    authType: "delegated_pkce",
    capabilityManifestHash:
      MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash,
    capabilityManifestId: MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1.id,
    checkedAt: NOW.toISOString(),
    connectedAt: NOW.toISOString(),
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    createdAt: NOW.toISOString(),
    displayIdentity: "user@example.com",
    id: "connection_microsoft_test",
    provider: "microsoft",
    scope,
    status: "connected",
  };
}

function activeGrant(): ResourceGrantV1 {
  return {
    capabilityMethods: ["microsoft.files.read"],
    checkedAt: NOW.toISOString(),
    classificationCeiling: "confidential",
    connectionId: connection().id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    displayName: "Project drive",
    grantedAt: NOW.toISOString(),
    id: "grant_microsoft_active",
    provider: "microsoft",
    providerResourceId: "drive_active",
    resourceKind: "microsoft_drive",
    scope,
    selectors: [],
    status: "active",
  };
}

function revokedGrant(): ResourceGrantV1 {
  return {
    ...activeGrant(),
    checkedAt: "2030-01-09T00:00:00.000Z",
    displayName: "Revoked drive",
    id: "grant_microsoft_revoked",
    providerResourceId: "drive_revoked",
    revokedAt: "2030-01-09T00:00:00.000Z",
    status: "revoked",
  };
}

function permission(grant: ResourceGrantV1): ConnectorPermissionSnapshotV1 {
  return {
    checkedAt: NOW.toISOString(),
    connectionId: connection().id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    expiresAt: "2030-02-01T00:00:00.000Z",
    hash: sha256(grant.id),
    providerPermissions: ["Files.Read"],
    providerPrincipalId: "external_user",
    resourceGrantId: grant.id,
    status: grant.status === "active" ? "active" : "revoked",
  };
}

function activeEvidence(): EvidenceEnvelopeV1 {
  return evidence(activeGrant(), "evidence_microsoft_active");
}

function revokedEvidence(): EvidenceEnvelopeV1 {
  return evidence(revokedGrant(), "evidence_microsoft_revoked");
}

function evidence(grant: ResourceGrantV1, id: string): EvidenceEnvelopeV1 {
  const bytes = Buffer.from("bounded evidence", "utf8");
  const hash = sha256Bytes(bytes);
  return {
    classification: "confidential",
    connectionId: connection().id,
    contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
    createdAt: NOW.toISOString(),
    freshness: {
      generation: 1,
      observedAt: NOW.toISOString(),
      staleAfter: "2030-02-01T00:00:00.000Z",
      state: "fresh",
    },
    hash,
    id,
    kind: "microsoft_file",
    locator: {
      contentHash: hash,
      provider: "microsoft",
      providerObjectId: id,
      providerVersion: "version_1",
      resourceGrantId: grant.id,
      snapshotId: "snapshot_microsoft_mixed",
    },
    mimeType: "text/plain",
    payloadRef: `payload_${id}`,
    permissionSnapshot: permission(grant),
    provider: "microsoft",
    redactions: [],
    resourceGrantId: grant.id,
    scope,
    sizeBytes: bytes.byteLength,
    sourceTrust: "external_untrusted",
    truncation: { truncated: false },
  };
}

function snapshot(includeRevoked: boolean): SnapshotIdentityV1 {
  const active = activeGrant();
  const revoked = revokedGrant();
  return {
    components: [
      {
        connectionId: connection().id,
        evidenceGeneration: 1,
        evidenceRootHash: sha256(active.id),
        provider: "microsoft",
        providerResourceVersion: "version_1",
        resourceGrantId: active.id,
      },
      ...(includeRevoked
        ? [
            {
              connectionId: connection().id,
              evidenceGeneration: 1,
              evidenceRootHash: sha256(revoked.id),
              provider: "microsoft" as const,
              providerResourceVersion: "version_1",
              resourceGrantId: revoked.id,
            },
          ]
        : []),
    ],
    contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
    createdAt: NOW.toISOString(),
    id: "snapshot_microsoft_mixed",
    manifestHash: sha256("snapshot_microsoft_mixed"),
    scope,
    status: "complete",
  };
}

function unsigned(
  value: typeof manifest,
): Omit<typeof manifest, "manifestHash"> {
  const { manifestHash: _manifestHash, ...result } = value;
  void _manifestHash;
  return result;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
