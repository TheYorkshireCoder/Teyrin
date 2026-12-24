import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
  DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1,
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
import { runConnectorConformanceV2 } from "@teyrin/connector-fabric";
import {
  developerPermissionSnapshotHashV1,
  type DeveloperEvidenceReadV1,
} from "@teyrin/developer-intelligence";

import {
  GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1,
  GitHubConnectorAdapterV2,
  createGitHubConnectorManifestV2,
  type GitHubConnectionResultV1,
  type GitHubRepositoryDescriptorV1,
} from "./index.js";

const NOW = new Date("2030-03-01T12:00:00.000Z");
const scope: CanonicalScopeV2 = {
  tenantId: "local_tenant",
  userId: "founder",
  workspaceId: "workspace_alpha",
};

test("GitHub manifest is a strict hash-bound V2 projection", () => {
  const manifest = createGitHubConnectorManifestV2(
    GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1,
  );
  assert.equal(manifest.provider, "github");
  assert.equal(manifest.transport, "official_sdk");
  assert.deepEqual(manifest.resourceKinds, ["github.repository"]);
  assert.ok(manifest.deniedCapabilities.includes("github.push"));
  assert.ok(manifest.deniedCapabilities.includes("secret.read"));
  assert.match(manifest.manifestHash, /^[a-f0-9]{64}$/u);
});

test("GitHub V1 authority passes the shared V2 conformance path without duplicate state", async () => {
  const fixture = adapterFixture(scope);
  const result = await runConnectorConformanceV2({
    adapter: fixture.adapter,
    classificationCeiling: "confidential",
    connectRequest: {
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      idempotencyKey: "connect_github",
      requestId: "request_connect_github",
    },
    grantRequestId: "request_grant_repository",
    syncRequestId: "request_sync_repository",
  });
  assert.equal(result.options[0]?.displayName, "Teyrin/example");
  assert.equal(result.grant.providerResourceId, "123");
  assert.equal(result.generation.snapshotId, "snapshot_github_fixture");
  assert.equal(result.health.lifecycle, "ready");
  assert.equal(fixture.repository.connections.length, 1);
  assert.equal(fixture.repository.grants.length, 1);
  assert.equal(fixture.repository.snapshots.length, 1);
  assert.equal(fixture.repository.evidence.length, 1);

  const opened = await fixture.adapter.openSource({
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    locatorId: "evidence_github_readme",
    requestId: "request_open_readme",
  });
  assert.equal(opened.excerpt, "# Example\n");
  assert.equal(opened.classification, "confidential");
});

test("unknown connection and revoked grant are rejected before provider fetch", async () => {
  const fixture = adapterFixture(scope);
  await assert.rejects(
    fixture.adapter.discoverResources({
      connectionId: "conn_foreign",
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      requestId: "request_foreign_connection",
    }),
    /unavailable/u,
  );
  assert.equal(fixture.runtime.listCalls, 0);

  await fixture.adapter.connect({
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    idempotencyKey: "connect_for_revoke",
    requestId: "request_connect_for_revoke",
  });
  const option = (
    await fixture.adapter.discoverResources({
      connectionId: "conn_github_fixture",
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      requestId: "request_resources_for_revoke",
    })
  )[0]!;
  const grant = await fixture.adapter.grantResource({
    classificationCeiling: "confidential",
    connectionId: "conn_github_fixture",
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    idempotencyKey: "grant_for_revoke",
    requestId: "request_grant_for_revoke",
    resourceOptionId: option.id,
  });
  await fixture.adapter.revoke({
    connectionId: grant.connectionId,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    grantId: grant.id,
    requestId: "request_revoke_grant",
    target: "grant",
  });
  const syncCalls = fixture.runtime.syncCalls;
  await assert.rejects(
    fixture.adapter.sync({
      connectionId: grant.connectionId,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      grantId: grant.id,
      idempotencyKey: "sync_revoked",
      requestId: "request_sync_revoked",
    }),
    /unavailable/u,
  );
  assert.equal(fixture.runtime.syncCalls, syncCalls);
});

test("account revocation cuts canonical authority off before credential deletion", async () => {
  const fixture = adapterFixture(scope);
  await fixture.adapter.connect({
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    idempotencyKey: "connect_for_account_revoke",
    requestId: "request_connect_for_account_revoke",
  });
  await fixture.adapter.revoke({
    connectionId: "conn_github_fixture",
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    requestId: "request_revoke_account",
    target: "account",
  });
  assert.equal(fixture.credentialRevokedAfterAuthority, true);
  assert.equal(fixture.repository.connections[0]?.status, "revoked");
});

test("grant credential cleanup remains retryable after canonical revocation", async () => {
  const repository = new FixtureRepository(scope);
  const runtime = new FixtureRuntime(repository, scope);
  let attempts = 0;
  const adapter = new GitHubConnectorAdapterV2({
    connectAccount: async () => ({
      profile: connectionFixture(scope),
      providerPermissions: ["contents:read"],
    }),
    manifestV1: GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1,
    now: () => NOW,
    repository,
    revokeAccountCredential: async () => undefined,
    revokeWorkspaceCredential: async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("fixture cleanup interruption");
    },
    runtime,
  });
  await adapter.connect({
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    idempotencyKey: "connect_cleanup_retry",
    requestId: "request_connect_cleanup_retry",
  });
  const option = (
    await adapter.discoverResources({
      connectionId: "conn_github_fixture",
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      requestId: "request_resources_cleanup_retry",
    })
  )[0]!;
  const grant = await adapter.grantResource({
    classificationCeiling: "confidential",
    connectionId: "conn_github_fixture",
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    idempotencyKey: "grant_cleanup_retry",
    requestId: "request_grant_cleanup_retry",
    resourceOptionId: option.id,
  });
  const request = {
    connectionId: grant.connectionId,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    grantId: grant.id,
    requestId: "request_revoke_cleanup_retry",
    target: "grant" as const,
  };
  await assert.rejects(adapter.revoke(request), /interruption/u);
  assert.equal(repository.grants[0]?.status, "revoked");
  await adapter.revoke(request);
  assert.equal(attempts, 2);
});

test("one workspace cannot continue another workspace grant", async () => {
  const alpha = adapterFixture(scope);
  await alpha.adapter.connect({
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    idempotencyKey: "connect_alpha",
    requestId: "request_connect_alpha",
  });
  const option = (
    await alpha.adapter.discoverResources({
      connectionId: "conn_github_fixture",
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      requestId: "request_resources_alpha",
    })
  )[0]!;
  const grant = await alpha.adapter.grantResource({
    classificationCeiling: "confidential",
    connectionId: "conn_github_fixture",
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    idempotencyKey: "grant_alpha",
    requestId: "request_grant_alpha",
    resourceOptionId: option.id,
  });

  const beta = adapterFixture({ ...scope, workspaceId: "workspace_beta" });
  beta.repository.connections.push(alpha.repository.connections[0]!);
  beta.repository.grants.push(grantToV1(grant));
  await assert.rejects(
    beta.adapter.sync({
      connectionId: grant.connectionId,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      grantId: grant.id,
      idempotencyKey: "sync_foreign_workspace",
      requestId: "request_sync_foreign_workspace",
    }),
    /authority|unavailable/u,
  );
  assert.equal(beta.runtime.syncCalls, 0);
});

function adapterFixture(fixtureScope: CanonicalScopeV2) {
  const repository = new FixtureRepository(fixtureScope);
  const runtime = new FixtureRuntime(repository, fixtureScope);
  let credentialRevokedAfterAuthority = false;
  const connection = connectionFixture(fixtureScope);
  const adapter = new GitHubConnectorAdapterV2({
    connectAccount: async () => ({
      profile: connection,
      providerPermissions: ["contents:read"],
    }),
    manifestV1: GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1,
    now: () => NOW,
    repository,
    revokeAccountCredential: async (profile) => {
      credentialRevokedAfterAuthority =
        repository.connections.find((item) => item.id === profile.id)
          ?.status === "revoked";
    },
    runtime,
  });
  return {
    adapter,
    get credentialRevokedAfterAuthority() {
      return credentialRevokedAfterAuthority;
    },
    repository,
    runtime,
  };
}

class FixtureRuntime {
  listCalls = 0;
  syncCalls = 0;
  readonly #repository: FixtureRepository;
  readonly #scope: CanonicalScopeV2;

  constructor(repository: FixtureRepository, fixtureScope: CanonicalScopeV2) {
    this.#repository = repository;
    this.#scope = fixtureScope;
  }

  registerConnection(connected: GitHubConnectionResultV1): ConnectionProfileV1 {
    return this.#repository.upsertConnection(connected.profile);
  }

  async listRepositories(): Promise<readonly GitHubRepositoryDescriptorV1[]> {
    this.listCalls += 1;
    return [
      {
        defaultBranch: "main",
        fullName: "Teyrin/example",
        isPrivate: true,
        name: "example",
        ownerLogin: "Teyrin",
        providerRepositoryId: "123",
        webUrl: "https://github.com/Teyrin/example",
      },
    ];
  }

  async grantRepository(input: {
    readonly classificationCeiling: ResourceGrantV1["classificationCeiling"];
    readonly connectionId: string;
    readonly idempotencyKey: string;
    readonly providerRepositoryId: string;
  }): Promise<ResourceGrantV1> {
    const grant: ResourceGrantV1 = {
      capabilityMethods: ["github.repository.snapshot"],
      checkedAt: NOW.toISOString(),
      classificationCeiling: input.classificationCeiling,
      connectionId: input.connectionId,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      displayName: "Teyrin/example",
      grantedAt: NOW.toISOString(),
      id: "grant_github_fixture",
      provider: "github",
      providerParentResourceId: "Teyrin",
      providerResourceId: input.providerRepositoryId,
      resourceKind: "github_repository",
      scope: this.#scope,
      selectors: [],
      status: "active",
    };
    this.#repository.grants.push(grant);
    this.#repository.permissions.set(grant.id, permissionFixture(grant));
    return grant;
  }

  async syncRepository(input: {
    readonly connectionId: string;
    readonly grantId: string;
  }): Promise<SnapshotIdentityV1> {
    this.syncCalls += 1;
    const snapshot: SnapshotIdentityV1 = {
      components: [
        {
          connectionId: input.connectionId,
          evidenceGeneration: 1,
          evidenceRootHash: "a".repeat(64),
          provider: "github",
          providerResourceVersion: "commit_fixture",
          resourceGrantId: input.grantId,
        },
      ],
      contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
      createdAt: NOW.toISOString(),
      id: "snapshot_github_fixture",
      manifestHash: "b".repeat(64),
      scope: this.#scope,
      status: "complete",
    };
    this.#repository.snapshots.push(snapshot);
    this.#repository.evidence.push(
      evidenceFixture(input.connectionId, input.grantId, this.#scope),
    );
    this.#repository.healthValue = {
      checkedAt: NOW.toISOString(),
      connectionId: input.connectionId,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      lastSuccessfulSyncAt: NOW.toISOString(),
      status: "connected",
    };
    return snapshot;
  }
}

class FixtureRepository {
  readonly connections: ConnectionProfileV1[] = [];
  readonly evidence: EvidenceEnvelopeV1[] = [];
  readonly grants: ResourceGrantV1[] = [];
  readonly permissions = new Map<string, ConnectorPermissionSnapshotV1>();
  readonly snapshots: SnapshotIdentityV1[] = [];
  healthValue?: DeveloperConnectorHealthV1;
  readonly #scope: CanonicalScopeV2;

  constructor(fixtureScope: CanonicalScopeV2) {
    this.#scope = fixtureScope;
  }

  listConnections() {
    return this.connections;
  }
  listEvidence() {
    return this.evidence;
  }
  listGrants() {
    return this.grants;
  }
  listSnapshots() {
    return this.snapshots;
  }
  health() {
    return this.healthValue;
  }
  upsertConnection(connection: ConnectionProfileV1) {
    const index = this.connections.findIndex(
      (item) => item.id === connection.id,
    );
    if (index >= 0) this.connections[index] = connection;
    else this.connections.push(connection);
    return connection;
  }
  revokeConnection(connectionId: string, revokedAt: string) {
    const connection = this.requireConnection(connectionId);
    const revoked = {
      ...connection,
      checkedAt: revokedAt,
      status: "revoked" as const,
    };
    this.upsertConnection(revoked);
    for (const grant of this.grants.filter(
      (item) => item.connectionId === connectionId && item.status === "active",
    )) {
      this.revokeGrant(grant.id, revokedAt);
    }
    return revoked;
  }
  revokeGrant(grantId: string, revokedAt: string) {
    const index = this.grants.findIndex((item) => item.id === grantId);
    if (index < 0) throw new TypeError("Grant is unavailable.");
    const revoked = {
      ...this.grants[index]!,
      checkedAt: revokedAt,
      revokedAt,
      status: "revoked" as const,
    };
    this.grants[index] = revoked;
    return revoked;
  }
  resolveReadAuthority(input: {
    readonly connectionId: string;
    readonly grantId: string;
    readonly method: unknown;
  }) {
    const connection = this.requireConnection(input.connectionId);
    const grant = this.grants.find((item) => item.id === input.grantId);
    const permission = this.permissions.get(input.grantId);
    if (
      !grant ||
      !permission ||
      connection.status === "revoked" ||
      grant.status !== "active" ||
      permission.status !== "active" ||
      grant.scope.workspaceId !== this.#scope.workspaceId ||
      input.method !== "github.repository.snapshot"
    ) {
      throw new TypeError("GitHub read authority is unavailable.");
    }
    return {
      connection,
      grant,
      manifest: GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1,
      permission,
    };
  }
  readEvidence(evidenceId: string): DeveloperEvidenceReadV1 {
    const envelope = this.evidence.find((item) => item.id === evidenceId);
    if (!envelope || envelope.scope.workspaceId !== this.#scope.workspaceId) {
      throw new TypeError("Evidence is unavailable.");
    }
    const content = Buffer.from("# Example\n", "utf8");
    return {
      envelope,
      payload: {
        bytesBase64: content.toString("base64"),
        mimeType: "text/markdown",
        sha256: createHash("sha256").update(content).digest("hex"),
        sizeBytes: content.byteLength,
      },
    };
  }
  requireConnection(connectionId: string) {
    const connection = this.connections.find(
      (item) => item.id === connectionId,
    );
    if (!connection) throw new TypeError("Connection is unavailable.");
    return connection;
  }
}

function connectionFixture(
  fixtureScope: CanonicalScopeV2,
): ConnectionProfileV1 {
  return {
    authType: "personal_token",
    capabilityManifestHash:
      GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash,
    capabilityManifestId: GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.id,
    checkedAt: NOW.toISOString(),
    connectedAt: NOW.toISOString(),
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    createdAt: NOW.toISOString(),
    displayIdentity: "founder",
    id: "conn_github_fixture",
    provider: "github",
    scope: {
      ...fixtureScope,
      workspaceId: DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1,
    },
    status: "connected",
  };
}

function permissionFixture(
  grant: ResourceGrantV1,
): ConnectorPermissionSnapshotV1 {
  const unsigned = {
    checkedAt: NOW.toISOString(),
    connectionId: grant.connectionId,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    providerPermissions: ["contents:read"],
    providerPrincipalId: "founder",
    resourceGrantId: grant.id,
    status: "active" as const,
  };
  return { ...unsigned, hash: developerPermissionSnapshotHashV1(unsigned) };
}

function evidenceFixture(
  connectionId: string,
  grantId: string,
  fixtureScope: CanonicalScopeV2,
): EvidenceEnvelopeV1 {
  return {
    classification: "confidential",
    connectionId,
    contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
    createdAt: NOW.toISOString(),
    freshness: {
      generation: 1,
      observedAt: NOW.toISOString(),
      staleAfter: new Date(NOW.getTime() + 60 * 60 * 1_000).toISOString(),
      state: "fresh",
    },
    hash: "c".repeat(64),
    id: "evidence_github_readme",
    kind: "file",
    locator: {
      contentHash: "d".repeat(64),
      provider: "github",
      providerObjectId: "file:README.md",
      providerVersion: "commit_fixture",
      resourceGrantId: grantId,
      snapshotId: "snapshot_github_fixture",
    },
    mimeType: "text/markdown",
    payloadRef: "payload_github_readme",
    permissionSnapshot: permissionFixture({
      ...grantToV1({
        capabilityMethods: ["github.repository.snapshot"],
        checkedAt: NOW.toISOString(),
        classificationCeiling: "confidential",
        connectionId,
        displayName: "Teyrin/example",
        grantedAt: NOW.toISOString(),
        id: grantId,
        providerResourceId: "123",
        scope: fixtureScope,
        status: "active",
      }),
    }),
    provider: "github",
    redactions: [],
    resourceGrantId: grantId,
    scope: fixtureScope,
    sizeBytes: 10,
    sourceTrust: "external_untrusted",
    truncation: { truncated: false },
  };
}

function grantToV1(grant: {
  readonly capabilityMethods: readonly string[];
  readonly checkedAt: string;
  readonly classificationCeiling: ResourceGrantV1["classificationCeiling"];
  readonly connectionId: string;
  readonly displayName: string;
  readonly grantedAt: string;
  readonly id: string;
  readonly providerResourceId: string;
  readonly scope: CanonicalScopeV2;
  readonly status: "active" | "revoked";
}): ResourceGrantV1 {
  return {
    capabilityMethods: ["github.repository.snapshot"],
    checkedAt: grant.checkedAt,
    classificationCeiling: grant.classificationCeiling,
    connectionId: grant.connectionId,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    displayName: grant.displayName,
    grantedAt: grant.grantedAt,
    id: grant.id,
    provider: "github",
    providerResourceId: grant.providerResourceId,
    resourceKind: "github_repository",
    scope: grant.scope,
    selectors: [],
    status: grant.status,
  };
}
