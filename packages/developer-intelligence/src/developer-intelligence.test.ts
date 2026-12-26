import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
  DEVELOPER_EVIDENCE_MEMBERSHIP_V1_CONTRACT_VERSION,
  DEVELOPER_EVIDENCE_SUMMARY_V2_CONTRACT_VERSION,
  DEVELOPER_GITHUB_DISCOVERY_CACHE_V1_CONTRACT_VERSION,
  GITHUB_CONFIDENTIAL_EGRESS_CONSENT_V1_CONTRACT_VERSION,
  GITHUB_CONFIDENTIAL_EGRESS_POLICY_VERSION_V1,
  GITHUB_CONNECTION_RECONCILIATION_V1_CONTRACT_VERSION,
  type CanonicalScopeV2,
  type ConnectionProfileV1,
  type ConfidentialRepositoryEgressConsentV1,
  type ConnectorConnection,
  type ConnectorPermissionSnapshotV1,
  type DeveloperConnectorHealthV1,
  type DeveloperGitHubDiscoveryCacheV1,
  type EvidenceEnvelopeV1,
  type GitHubConnectionReconciliationPhaseV1,
  type GitHubRepositoryGrantHealthV1,
  type MicrosoftRootDescriptor,
  type MicrosoftSourceRecord,
  type ResourceGrantV1,
  type RepositoryIndexResultV1,
  type SnapshotIdentityV1,
} from "@teyrin/contracts";
import { LocalStateStore, stableJson } from "@teyrin/local-state";
import {
  MICROSOFT_EVIDENCE_STATE_VERSION,
  type MicrosoftEvidenceState,
} from "@teyrin/microsoft-evidence";

import {
  DEVELOPER_INTELLIGENCE_MAX_INDEXED_FILE_BYTES,
  DeveloperIntelligenceRepository,
  MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1,
  buildDeveloperWorkspaceViewV1,
  buildMicrosoftDeveloperProjection,
  canonicalAccountConnectionScope,
  developerCapabilityManifestHashV1,
  developerPermissionSnapshotHashV1,
  filterIndexableRepositoryFilesV1,
  githubConnectionReconciliationEntryHashV1,
  shouldSkipIndexedFilePathV1,
  type UnsignedGitHubConnectionReconciliationJournalEntryV1,
  type DeveloperEvidenceGenerationV1,
  type DeveloperEvidencePayloadV1,
} from "./index.js";

const NOW = new Date("2030-01-10T12:00:00.000Z");
const scope: CanonicalScopeV2 = {
  tenantId: "local_tenant",
  userId: "founder",
  workspaceId: "personal_workspace",
};
const otherScope: CanonicalScopeV2 = {
  ...scope,
  workspaceId: "other_workspace",
};

test("projects a safe, truthful Development workspace and Change Map", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    fixture.repository.commitEvidenceGeneration(
      evidenceGeneration(),
      "project_development_workspace",
      NOW,
    );
    const view = buildDeveloperWorkspaceViewV1(
      fixture.repository,
      scope.workspaceId,
      NOW,
    );
    assert.equal(view.workspaceId, scope.workspaceId);
    assert.equal(view.connections.length, 1);
    assert.equal(view.connections[0]?.resources.length, 1);
    assert.equal(view.snapshots.length, 1);
    assert.equal(
      view.changeMap.nodes.find((node) => node.family === "code")
        ?.evidenceCount,
      0,
    );
    assert.equal(
      view.changeMap.omissions.some(
        (omission) =>
          omission.code === "not_connected" && omission.provider === "github",
      ),
      true,
    );
    assert.equal(JSON.stringify(view).includes("bounded evidence"), false);
    assert.equal(JSON.stringify(view).includes(scope.tenantId), false);
    assert.equal(JSON.stringify(view).includes('"userId"'), false);
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("persists exact-scope read authority and evidence across restart", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    const generation = evidenceGeneration();
    fixture.repository.commitEvidenceGeneration(
      generation,
      "commit_generation_one",
      NOW,
    );
    assert.equal(
      fixture.repository.resolveReadAuthority(
        {
          connectionId: connection().id,
          grantId: grant().id,
          method: "microsoft.files.read",
        },
        NOW,
      ).grant.id,
      grant().id,
    );
    assert.throws(
      () =>
        fixture.repository.resolveReadAuthority(
          {
            connectionId: connection().id,
            grantId: grant().id,
            method: "microsoft.files.write",
          },
          NOW,
        ),
      /not granted/,
    );
    assert.equal(
      decodePayload(
        fixture.repository.readEvidence(generation.entries[0]!.envelope.id, NOW)
          .payload,
      ),
      "bounded evidence",
    );

    fixture.store.close();
    const restartedStore = localState(fixture.directory);
    const restarted = new DeveloperIntelligenceRepository({
      manifests: [MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1],
      scope,
      store: restartedStore,
    });
    try {
      assert.equal(restarted.listConnections().length, 1);
      assert.equal(restarted.listGrants().length, 1);
      assert.equal(restarted.listSnapshots()[0]?.id, generation.snapshot.id);
      assert.equal(
        decodePayload(
          restarted.readEvidence(generation.entries[0]!.envelope.id, NOW)
            .payload,
        ),
        "bounded evidence",
      );
    } finally {
      restartedStore.close();
    }
  } finally {
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("Notion authority requires an explicitly attested canonical page root", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-notion-authority-"));
  const store = localState(directory);
  const manifest = notionManifest();
  const repository = new DeveloperIntelligenceRepository({
    manifests: [manifest],
    scope,
    store,
  });
  const connection: ConnectionProfileV1 = {
    authType: "delegated_pkce",
    capabilityManifestHash: manifest.manifestHash,
    capabilityManifestId: manifest.id,
    checkedAt: NOW.toISOString(),
    connectedAt: NOW.toISOString(),
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    createdAt: NOW.toISOString(),
    displayIdentity: "Notion workspace",
    id: "connection_notion_authority",
    provider: "notion",
    scope,
    status: "connected",
  };
  const rootId = "11111111111111111111111111111111";
  const legacyGrant: ResourceGrantV1 = {
    capabilityMethods: ["notion.page.fetch"],
    checkedAt: NOW.toISOString(),
    classificationCeiling: "internal",
    connectionId: connection.id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    displayName: "Legacy workspace identity",
    grantedAt: NOW.toISOString(),
    id: "grant_notion_legacy",
    provider: "notion",
    providerResourceId: rootId,
    resourceKind: "notion_page_root",
    scope,
    selectors: [],
    status: "active",
  };
  const currentGrant: ResourceGrantV1 = {
    ...legacyGrant,
    displayName: "Selected page",
    id: "grant_notion_current",
    selectors: [{ kind: "path", value: `notion-page-root-v1:${rootId}` }],
  };
  const legacyPermission = notionPermission(connection, legacyGrant, rootId);
  const currentPermission = notionPermission(connection, currentGrant, rootId);
  try {
    repository.upsertConnection(connection, "notion_connection");
    for (const [grant, permission] of [
      [legacyGrant, legacyPermission],
      [currentGrant, currentPermission],
    ] as const) {
      repository.upsertGrant(grant, `${grant.id}_write`);
      repository.recordPermission(permission, `${grant.id}_permission`);
    }

    assert.throws(
      () =>
        repository.resolveReadAuthority(
          {
            connectionId: connection.id,
            grantId: legacyGrant.id,
            method: "notion.page.fetch",
          },
          NOW,
        ),
      /explicit canonical resource selection/,
    );
    const currentAuthority = repository.resolveReadAuthority(
      {
        connectionId: connection.id,
        grantId: currentGrant.id,
        method: "notion.page.fetch",
      },
      NOW,
    );
    assert.equal(currentAuthority.grant.id, currentGrant.id);
    assert.throws(
      () =>
        repository.commitEvidenceGeneration(
          notionEvidenceGeneration(
            connection,
            legacyGrant,
            legacyPermission,
            "legacy",
          ),
          "notion_legacy_commit",
          NOW,
        ),
      /explicit canonical resource selection/,
    );

    const generation = notionEvidenceGeneration(
      connection,
      currentGrant,
      currentAuthority.permission,
      "current",
    );
    repository.commitEvidenceGeneration(
      generation,
      "notion_current_commit",
      NOW,
    );
    assert.equal(
      repository.readEvidence(generation.entries[0]!.envelope.id, NOW).envelope
        .resourceGrantId,
      currentGrant.id,
    );

    const widenedGrant = {
      ...currentGrant,
      capabilityMethods: [
        "notion.page.fetch",
        "notion.search",
      ] as ResourceGrantV1["capabilityMethods"],
    };
    store.transaction((transaction) => {
      transaction.write({
        payload: storedMutation(widenedGrant),
        resourceId: widenedGrant.id,
        scope,
        sequence: 2,
        table: "developer_resource_grants_v1",
      });
    });
    assert.throws(
      () => repository.readEvidence(generation.entries[0]!.envelope.id, NOW),
      /explicit canonical resource selection/,
    );
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("migrates an active-workspace legacy profile without moving grants or evidence", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-account-migration-"));
  const store = localState(directory);
  const accountScope = canonicalAccountConnectionScope(scope);
  try {
    seedLegacyAccountState(store);
    const grantRowsBefore = store.list(
      "developer_resource_grants_v1",
      scope,
      githubGrant().id,
    );
    const evidenceRowsBefore = store.list(
      "developer_evidence_envelopes_v1",
      scope,
      githubEvidenceGeneration().entries[0]!.envelope.id,
    );

    const repository = new DeveloperIntelligenceRepository({
      manifests: [githubManifest()],
      scope,
      store,
    });
    const migrated = repository.listConnections()[0]!;
    assert.equal(migrated.id, githubConnection().id);
    assert.deepEqual(migrated.scope, accountScope);
    assert.equal(
      repository.resolveReadAuthority(
        {
          connectionId: githubConnection().id,
          grantId: githubGrant().id,
          method: "github.repository.snapshot",
        },
        NOW,
      ).grant.id,
      githubGrant().id,
    );
    assert.equal(
      repository.readEvidence(
        githubEvidenceGeneration().entries[0]!.envelope.id,
        NOW,
      ).envelope.id,
      githubEvidenceGeneration().entries[0]!.envelope.id,
    );
    assert.equal(repository.health(githubConnection().id)?.status, "degraded");
    assert.deepEqual(
      store.list("developer_resource_grants_v1", scope, githubGrant().id),
      grantRowsBefore,
    );
    assert.deepEqual(
      store.list(
        "developer_evidence_envelopes_v1",
        scope,
        githubEvidenceGeneration().entries[0]!.envelope.id,
      ),
      evidenceRowsBefore,
    );
    // Only the migrated profile remains; the version it superseded is pruned.
    assert.equal(
      store.list(
        "developer_connection_profiles_v1",
        accountScope,
        githubConnection().id,
      ).length,
      1,
    );
    const marker = repository.accountConnectionMigrationStatus();
    assert.equal(marker?.status, "applied");
    assert.deepEqual(marker?.migratedProfileIds, [githubConnection().id]);
    assert.deepEqual(marker?.legacyWorkspaceIds, [scope.workspaceId]);

    store.close();
    const restartedStore = localState(directory);
    try {
      const restarted = new DeveloperIntelligenceRepository({
        manifests: [githubManifest()],
        scope,
        store: restartedStore,
      });
      assert.deepEqual(restarted.listConnections()[0]?.scope, accountScope);
      assert.deepEqual(restarted.accountConnectionMigrationStatus(), marker);
      assert.equal(
        restartedStore.list(
          "developer_connection_profiles_v1",
          accountScope,
          githubConnection().id,
        ).length,
        1,
      );
      assert.equal(
        restartedStore.list(
          "developer_account_connection_migrations_v1",
          accountScope,
          "account_connection_scope_v1",
        ).length,
        1,
      );
      assert.equal(
        restarted.readEvidence(
          githubEvidenceGeneration().entries[0]!.envelope.id,
          NOW,
        ).envelope.id,
        githubEvidenceGeneration().entries[0]!.envelope.id,
      );
    } finally {
      restartedStore.close();
    }
  } finally {
    try {
      store.close();
    } catch {
      // The restart assertion intentionally closes the first handle early.
    }
    rmSync(directory, { force: true, recursive: true });
  }
});

test("rolls back exact migrated profiles transactionally and remains rolled back after restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-account-restore-"));
  const store = localState(directory);
  const accountScope = canonicalAccountConnectionScope(scope);
  const legacyGitHub = githubConnection();
  const canonicalGitHub: ConnectionProfileV1 = {
    ...githubConnection(),
    id: "conn_gh_already_canonical",
    scope: accountScope,
  };
  const legacyMicrosoft = connection();
  const protectedRows = () => ({
    envelope: store.list(
      "developer_evidence_envelopes_v1",
      scope,
      githubEvidenceGeneration().entries[0]!.envelope.id,
    ),
    evidenceIndex: store.list(
      "developer_evidence_index_v1",
      scope,
      "evidence_envelopes",
    ),
    evidenceState: store.list(
      "developer_evidence_state_v1",
      scope,
      githubEvidenceGeneration().entries[0]!.envelope.id,
    ),
    grant: store.list("developer_resource_grants_v1", scope, githubGrant().id),
    grantIndex: store.list(
      "developer_resource_grant_index_v1",
      scope,
      "resource_grants",
    ),
    payload: store.list(
      "developer_evidence_payloads_v1",
      scope,
      githubEvidenceGeneration().entries[0]!.envelope.payloadRef,
    ),
    permission: store.list(
      "developer_permission_snapshots_v1",
      scope,
      githubGrant().id,
    ),
    snapshot: store.list(
      "developer_evidence_snapshots_v1",
      scope,
      githubEvidenceGeneration().snapshot.id,
    ),
    snapshotIndex: store.list(
      "developer_evidence_snapshot_index_v1",
      scope,
      "evidence_snapshots",
    ),
    snapshotState: store.list(
      "developer_evidence_snapshot_state_v1",
      scope,
      githubEvidenceGeneration().snapshot.id,
    ),
  });
  try {
    seedLegacyAccountState(store);
    seedLegacyProfile(store, canonicalGitHub, 2, [
      legacyGitHub.id,
      canonicalGitHub.id,
    ]);
    seedLegacyProfile(store, legacyMicrosoft, 3, [
      legacyGitHub.id,
      canonicalGitHub.id,
      legacyMicrosoft.id,
    ]);
    const protectedRowsBefore = protectedRows();

    const repository = new DeveloperIntelligenceRepository({
      manifests: [githubManifest(), MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1],
      scope,
      store,
    });
    assert.deepEqual(
      repository.listConnections().find((item) => item.id === legacyGitHub.id)
        ?.scope,
      accountScope,
    );
    assert.deepEqual(
      repository
        .listConnections()
        .find((item) => item.id === canonicalGitHub.id),
      canonicalGitHub,
    );
    assert.deepEqual(
      repository
        .listConnections()
        .find((item) => item.id === legacyMicrosoft.id),
      legacyMicrosoft,
    );
    const applied = repository.accountConnectionMigrationStatus();
    assert.equal(applied?.status, "applied");
    assert.deepEqual(applied?.migratedProfileIds, [legacyGitHub.id]);
    assert.deepEqual(applied?.restorations[0]?.legacyProfile, legacyGitHub);

    const rolledBack = repository.rollbackLegacyConnectionProfiles(
      new Date("2030-01-10T13:00:00.000Z"),
    );
    assert.equal(rolledBack.status, "rolled_back");
    assert.equal(rolledBack.rolledBackAt, "2030-01-10T13:00:00.000Z");
    assert.deepEqual(
      repository.listConnections().find((item) => item.id === legacyGitHub.id),
      legacyGitHub,
    );
    assert.deepEqual(
      repository
        .listConnections()
        .find((item) => item.id === canonicalGitHub.id),
      canonicalGitHub,
    );
    assert.deepEqual(
      repository
        .listConnections()
        .find((item) => item.id === legacyMicrosoft.id),
      legacyMicrosoft,
    );
    assert.deepEqual(protectedRows(), protectedRowsBefore);
    // Connection profiles are replaceable current state: only the restored
    // profile remains, not the versions it superseded.
    assert.equal(
      store.list(
        "developer_connection_profiles_v1",
        accountScope,
        legacyGitHub.id,
      ).length,
      1,
    );
    assert.equal(
      store.list(
        "developer_connection_profiles_v1",
        accountScope,
        canonicalGitHub.id,
      ).length,
      1,
    );
    assert.equal(
      store.list(
        "developer_connection_profiles_v1",
        accountScope,
        legacyMicrosoft.id,
      ).length,
      1,
    );
    const rowsAfterRollback = {
      marker: store.list(
        "developer_account_connection_migrations_v1",
        accountScope,
        "account_connection_scope_v1",
      ).length,
      profile: store.list(
        "developer_connection_profiles_v1",
        accountScope,
        legacyGitHub.id,
      ).length,
    };

    store.close();
    const restartedStore = localState(directory);
    try {
      const restarted = new DeveloperIntelligenceRepository({
        manifests: [
          githubManifest(),
          MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1,
        ],
        scope,
        store: restartedStore,
      });
      assert.deepEqual(
        restarted.listConnections().find((item) => item.id === legacyGitHub.id),
        legacyGitHub,
      );
      assert.equal(
        restarted.accountConnectionMigrationStatus()?.status,
        "rolled_back",
      );
      assert.deepEqual(
        restarted.rollbackLegacyConnectionProfiles(
          new Date("2030-01-10T14:00:00.000Z"),
        ),
        rolledBack,
      );
      assert.deepEqual(
        {
          marker: restartedStore.list(
            "developer_account_connection_migrations_v1",
            accountScope,
            "account_connection_scope_v1",
          ).length,
          profile: restartedStore.list(
            "developer_connection_profiles_v1",
            accountScope,
            legacyGitHub.id,
          ).length,
        },
        rowsAfterRollback,
      );
    } finally {
      restartedStore.close();
    }
  } finally {
    try {
      store.close();
    } catch {
      // The restart assertion intentionally closes the first handle early.
    }
    rmSync(directory, { force: true, recursive: true });
  }
});

test("rolls back account profile migration when an indexed profile crosses principal", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-account-rollback-"));
  const store = localState(directory);
  const accountScope = canonicalAccountConnectionScope(scope);
  try {
    seedLegacyAccountState(store);
    const forged: ConnectionProfileV1 = {
      ...githubConnection(),
      id: "conn_gh_cross_principal",
      scope: { ...scope, userId: "other_user" },
    };
    seedLegacyProfile(store, forged, 2, [githubConnection().id, forged.id]);

    assert.throws(
      () =>
        new DeveloperIntelligenceRepository({
          manifests: [githubManifest()],
          scope,
          store,
        }),
      /does not match repository scope/,
    );
    assert.equal(
      store.list(
        "developer_connection_profiles_v1",
        accountScope,
        githubConnection().id,
      ).length,
      1,
    );
    assert.equal(
      store.list(
        "developer_account_connection_migrations_v1",
        accountScope,
        "account_connection_scope_v1",
      ).length,
      0,
    );
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("canonicalises a newly stored GitHub profile to the authenticated account", () => {
  const fixture = githubRepositoryFixture(scope);
  try {
    const stored = fixture.repository.upsertConnection(
      githubConnection(),
      "canonical_github_connection",
    );
    assert.deepEqual(stored.scope, canonicalAccountConnectionScope(scope));
    assert.deepEqual(
      fixture.repository.listConnections()[0]?.scope,
      canonicalAccountConnectionScope(otherScope),
    );
    assert.deepEqual(githubConnection().scope, scope);
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("rejects idempotency reuse with changed connection state", () => {
  const fixture = repositoryFixture(scope);
  try {
    fixture.repository.upsertConnection(connection(), "same_request");
    assert.throws(
      () =>
        fixture.repository.upsertConnection(
          { ...connection(), displayIdentity: "forged@example.com" },
          "same_request",
        ),
      /Idempotency key was reused/,
    );
    assert.equal(
      fixture.repository.listConnections()[0]?.displayIdentity,
      connection().displayIdentity,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("binds permission hashes to canonical content before evidence eligibility", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    const generation = evidenceGeneration();
    fixture.repository.commitEvidenceGeneration(
      generation,
      "commit_before_permission_change",
      NOW,
    );
    assert.throws(
      () =>
        fixture.repository.recordPermission(
          {
            ...permission(),
            providerPermissions: ["Files.Read.All"],
          },
          "forged_permission_hash",
        ),
      /hash does not match/,
    );
    const current = permission();
    const unsigned = {
      checkedAt: current.checkedAt,
      connectionId: current.connectionId,
      contractVersion: current.contractVersion,
      expiresAt: current.expiresAt,
      providerPermissions: ["Files.Read.All"],
      providerPrincipalId: current.providerPrincipalId,
      resourceGrantId: current.resourceGrantId,
      status: current.status,
    };
    fixture.repository.recordPermission(
      {
        ...unsigned,
        hash: developerPermissionSnapshotHashV1(unsigned),
      },
      "changed_permission",
    );
    assert.throws(
      () =>
        fixture.repository.readEvidence(
          generation.entries[0]!.envelope.id,
          NOW,
        ),
      /permission snapshot is no longer current/,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("another workspace of the same account shares GitHub connections, not evidence", () => {
  const fixture = githubRepositoryFixture(scope);
  try {
    seedGitHubAuthority(fixture.repository);
    const generation = githubEvidenceGeneration();
    fixture.repository.commitEvidenceGeneration(
      generation,
      "commit_scope",
      NOW,
    );

    const sibling = new DeveloperIntelligenceRepository({
      manifests: [githubManifest()],
      scope: otherScope,
      store: fixture.store,
    });

    // A connection is something the person made with a provider, so every
    // workspace sees it. Requiring a fresh sign-in per workspace left each one
    // holding its own credentials for the same account.
    assert.equal(sibling.listConnections().length, 1);

    // What that workspace may read through it is still its own decision, so
    // no evidence or grant crosses over.
    assert.deepEqual(sibling.listEvidence(), []);
    assert.deepEqual(sibling.listGrants(), []);
    assert.throws(
      () => sibling.readEvidence(generation.entries[0]!.envelope.id, NOW),
      /unavailable in this workspace/,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("another account sees nothing and cannot write into this one", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    for (const isolatedScope of [
      { ...scope, userId: "other_user" },
      { ...scope, tenantId: "other_tenant" },
    ]) {
      const other = new DeveloperIntelligenceRepository({
        manifests: [MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1],
        scope: isolatedScope,
        store: fixture.store,
      });
      // Tenant and user remain the authority boundary; only the workspace
      // stopped being one.
      assert.deepEqual(other.listConnections(), []);
      assert.deepEqual(other.listEvidence(), []);
      assert.throws(
        () =>
          other.upsertConnection(
            { ...connection(), scope },
            "forged_scope_request",
          ),
        /does not match repository scope/,
      );
    }
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("rejects a compiled manifest whose content no longer matches its hash", () => {
  const fixture = repositoryFixture(scope);
  try {
    assert.throws(
      () =>
        new DeveloperIntelligenceRepository({
          manifests: [
            {
              ...MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1,
              dataClasses: ["source_content", "configuration_metadata"],
            },
          ],
          scope,
          store: fixture.store,
        }),
      /manifest hash does not match/,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("persists incomplete snapshots for recovery but never returns their payload", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    const complete = evidenceGeneration();
    const incomplete: DeveloperEvidenceGenerationV1 = {
      ...complete,
      snapshot: { ...complete.snapshot, status: "incomplete" },
    };
    fixture.repository.commitEvidenceGeneration(
      incomplete,
      "incomplete_generation",
      NOW,
    );
    assert.equal(fixture.repository.listSnapshots()[0]?.status, "incomplete");
    assert.throws(
      () =>
        fixture.repository.readEvidence(
          incomplete.entries[0]!.envelope.id,
          NOW,
        ),
      /snapshot is incomplete/,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("revocation immediately blocks cached evidence retrieval", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    const generation = evidenceGeneration();
    fixture.repository.commitEvidenceGeneration(
      generation,
      "commit_before_revoke",
      NOW,
    );
    fixture.repository.revokeGrant(
      grant().id,
      "2030-01-10T12:01:00.000Z",
      "revoke_grant",
    );
    assert.throws(
      () =>
        fixture.repository.readEvidence(
          generation.entries[0]!.envelope.id,
          NOW,
        ),
      /grant, permission or freshness is ineligible/,
    );
    assert.equal(fixture.repository.listEvidence().length, 1);
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("connection revocation atomically cuts off every grant before credential cleanup", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    const generation = evidenceGeneration();
    fixture.repository.commitEvidenceGeneration(
      generation,
      "connection_revoke_generation",
      NOW,
    );
    fixture.repository.revokeConnection(
      connection().id,
      "2030-01-10T12:01:00.000Z",
      "connection_revoke",
    );
    assert.equal(fixture.repository.listConnections()[0]?.status, "revoked");
    assert.equal(fixture.repository.listGrants()[0]?.status, "revoked");
    assert.equal(fixture.repository.health(connection().id)?.status, "revoked");
    assert.throws(
      () =>
        fixture.repository.readEvidence(
          generation.entries[0]!.envelope.id,
          NOW,
        ),
      /(connection is not eligible|grant, permission or freshness is ineligible)/,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("persists a snapshot-bound repository index across restart and rechecks revocation", () => {
  const fixture = githubRepositoryFixture(scope);
  try {
    seedGitHubAuthority(fixture.repository);
    const generation = githubEvidenceGeneration();
    fixture.repository.commitEvidenceGeneration(
      generation,
      "github_generation",
      NOW,
    );
    const index = repositoryIndex(generation);
    fixture.repository.commitRepositoryIndex(index, "repository_index", NOW);
    assert.deepEqual(
      fixture.repository.readRepositoryIndex(generation.snapshot.id, NOW),
      index,
    );

    fixture.store.close();
    const restartedStore = localState(fixture.directory);
    const restarted = new DeveloperIntelligenceRepository({
      manifests: [githubManifest()],
      scope,
      store: restartedStore,
    });
    try {
      assert.equal(
        restarted.readRepositoryIndex(generation.snapshot.id, NOW).manifestHash,
        index.manifestHash,
      );
      restarted.revokeGrant(
        githubGrant().id,
        "2030-01-10T12:01:00.000Z",
        "revoke_index_grant",
      );
      assert.throws(
        () => restarted.readRepositoryIndex(generation.snapshot.id, NOW),
        /grant, permission or freshness is ineligible/,
      );
    } finally {
      restartedStore.close();
    }
  } finally {
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("rejects repository index anchor, scope and idempotency tampering", () => {
  const fixture = githubRepositoryFixture(scope);
  try {
    seedGitHubAuthority(fixture.repository);
    const generation = githubEvidenceGeneration();
    fixture.repository.commitEvidenceGeneration(
      generation,
      "github_generation_tamper",
      NOW,
    );
    const valid = repositoryIndex(generation);
    fixture.repository.commitRepositoryIndex(
      valid,
      "repository_index_same",
      NOW,
    );
    const relabelled = rehashRepositoryIndex({
      ...valid,
      scope: otherScope,
    });
    assert.throws(
      () =>
        fixture.repository.commitRepositoryIndex(
          relabelled,
          "other_scope",
          NOW,
        ),
      /does not match repository scope/,
    );
    const forgedAnchor = rehashRepositoryIndex({
      ...valid,
      files: valid.files.map((file) => ({
        ...file,
        locatorHash: "f".repeat(64),
      })),
      nodes: valid.nodes.map((node) => ({
        ...node,
        anchors: node.anchors.map((anchor) => ({
          ...anchor,
          locatorHash: "f".repeat(64),
        })),
      })),
    });
    assert.throws(
      () =>
        fixture.repository.commitRepositoryIndex(
          forgedAnchor,
          "forged_anchor",
          NOW,
        ),
      /escaped its evidence locator/,
    );
    const changed = rehashRepositoryIndex({
      ...valid,
      warnings: [{ code: "metadata_only", count: 1 }],
    });
    assert.throws(
      () =>
        fixture.repository.commitRepositoryIndex(
          changed,
          "repository_index_same",
          NOW,
        ),
      /Idempotency key was reused/,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("rolls back an evidence generation when its root hash is invalid", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    const generation = evidenceGeneration();
    const invalid: DeveloperEvidenceGenerationV1 = {
      ...generation,
      snapshot: {
        ...generation.snapshot,
        components: generation.snapshot.components.map((component) => ({
          ...component,
          evidenceRootHash: "b".repeat(64),
        })),
      },
    };
    assert.throws(
      () =>
        fixture.repository.commitEvidenceGeneration(
          invalid,
          "invalid_generation",
          NOW,
        ),
      /does not match its evidence generation/,
    );
    assert.deepEqual(fixture.repository.listEvidence(), []);
    assert.deepEqual(fixture.repository.listSnapshots(), []);
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("projects Microsoft state atomically without mutating the source store", () => {
  const fixture = repositoryFixture(scope);
  const source = microsoftSource();
  const before = structuredClone(source);
  try {
    const marker = fixture.repository.importMicrosoftProjection(
      source,
      "microsoft_projection_one",
      NOW,
    );
    assert.equal(marker.active, true);
    assert.equal(marker.connectionCount, 1);
    assert.equal(marker.grantCount, 1);
    assert.equal(marker.evidenceCount, 1);
    assert.deepEqual(source, before);
    assert.equal(fixture.repository.listConnections().length, 1);
    assert.equal(fixture.repository.listGrants().length, 1);
    assert.equal(fixture.repository.listEvidence().length, 1);
    const evidenceId = fixture.repository.listEvidence()[0]!.id;
    assert.match(
      Buffer.from(
        fixture.repository.readEvidence(evidenceId, NOW).payload.bytesBase64,
        "base64",
      ).toString("utf8"),
      /Project decision/,
    );
    assert.deepEqual(
      fixture.repository.importMicrosoftProjection(
        source,
        "microsoft_projection_one",
        NOW,
      ),
      marker,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("bridge rollback preserves encrypted rows but denies their egress", () => {
  const fixture = repositoryFixture(scope);
  try {
    fixture.repository.importMicrosoftProjection(
      microsoftSource(),
      "projection_before_rollback",
      NOW,
    );
    const evidenceId = fixture.repository.listEvidence()[0]!.id;
    const disabled = fixture.repository.disableMicrosoftBridge(
      "rollback",
      "disable_bridge",
      NOW,
    );
    assert.equal(disabled.active, false);
    assert.equal(fixture.repository.listEvidence().length, 1);
    assert.throws(
      () => fixture.repository.readEvidence(evidenceId, NOW),
      /projection is disabled/,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("rejects Microsoft projection outside the authenticated workspace", () => {
  const source = microsoftSource();
  assert.throws(
    () =>
      buildMicrosoftDeveloperProjection({
        ...source,
        connections: source.connections.map((candidate) => ({
          ...candidate,
          scope: otherScope,
        })),
        now: NOW,
        scope,
      }),
    /escaped authenticated scope/,
  );
});

test("the evidence index appends one row per commit and none for a repeat", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    fixture.repository.commitEvidenceGeneration(
      evidenceGeneration(),
      "index_growth_first",
      NOW,
    );
    const indexRows = (): number =>
      fixture.store.list(
        "developer_evidence_index_v1",
        scope,
        "evidence_envelopes",
      ).length;
    assert.equal(indexRows(), 1);

    // The index must stay one enumerable array, so every appended row is
    // decrypted by every later read. Re-observing unchanged content adds no
    // identifiers and must therefore add no row.
    fixture.repository.commitEvidenceGeneration(
      evidenceGeneration(),
      "index_growth_repeat",
      NOW,
    );
    assert.equal(indexRows(), 1);
    assert.equal(fixture.repository.listEvidence().length, 1);
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("re-observed evidence keeps one current state row instead of one per sync", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    const generation = evidenceGeneration();
    const evidenceId = generation.entries[0]!.envelope.id;
    for (const key of ["state_first", "state_second", "state_third"]) {
      fixture.repository.commitEvidenceGeneration(generation, key, NOW);
    }
    // A large profile reached 1.16M of these rows for 24k evidence records.
    assert.equal(
      fixture.store.list("developer_evidence_state_v1", scope, evidenceId)
        .length,
      1,
    );
    assert.equal(
      fixture.store.list(
        "developer_permission_snapshots_v1",
        scope,
        generation.entries[0]!.envelope.resourceGrantId,
      ).length,
      1,
    );
    assert.equal(
      fixture.repository.readEvidence(evidenceId, NOW).envelope.id,
      evidenceId,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("reconciles orphaned working evidence without deleting immutable history", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    const generation = evidenceGeneration();
    fixture.repository.commitEvidenceGeneration(
      generation,
      "reconcile_generation",
      NOW,
    );
    const evidenceId = generation.entries[0]!.envelope.id;
    const snapshotId = generation.snapshot.id;
    const envelopeRowsBefore = fixture.store.list(
      "developer_evidence_envelopes_v1",
      scope,
      evidenceId,
    ).length;
    fixture.store.transaction((transaction) => {
      transaction.write({
        payload: { ids: [] },
        resourceId: "evidence_snapshots",
        scope,
        sequence: 2,
        table: "developer_evidence_snapshot_index_v1",
      });
    });
    const result = fixture.repository.reconcileEvidenceWorkingSetV1({
      now: NOW,
    });
    assert.equal(result.status, "completed");
    assert.equal(result.previousEvidenceCount, 1);
    assert.equal(result.finalEvidenceCount, 0);
    assert.deepEqual(fixture.repository.listEvidence(), []);
    assert.equal(
      fixture.repository.readEvidence(evidenceId, NOW).envelope.locator
        .snapshotId,
      snapshotId,
    );
    assert.equal(
      fixture.store.list("developer_evidence_envelopes_v1", scope, evidenceId)
        .length,
      envelopeRowsBefore,
    );
    assert.deepEqual(
      fixture.repository.reconcileEvidenceWorkingIndexV1({ now: NOW }),
      result,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("cancellation leaves the evidence working index unchanged", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    fixture.repository.commitEvidenceGeneration(
      evidenceGeneration(),
      "reconcile_cancel_generation",
      NOW,
    );
    const before = fixture.repository.listEvidence().map((entry) => entry.id);
    const controller = new AbortController();
    controller.abort();
    assert.throws(
      () =>
        fixture.repository.reconcileEvidenceWorkingSetV1({
          now: NOW,
          signal: controller.signal,
        }),
      /cancelled|aborted/i,
    );
    assert.deepEqual(
      fixture.repository.listEvidence().map((entry) => entry.id),
      before,
    );
    assert.equal(
      fixture.repository.getEvidenceWorkingSetReconciliationV1(),
      undefined,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("persists and invalidates an account-scoped GitHub discovery cache without changing authority", () => {
  const fixture = githubRepositoryFixture(scope);
  try {
    seedGitHubAuthority(fixture.repository);
    const value: DeveloperGitHubDiscoveryCacheV1 = {
      checkedAt: NOW.toISOString(),
      connectionId: githubConnection().id,
      contractVersion: DEVELOPER_GITHUB_DISCOVERY_CACHE_V1_CONTRACT_VERSION,
      installationCount: 1,
      providerPrincipalFingerprint: "a".repeat(24),
      repositories: [
        {
          defaultBranch: "main",
          fullName: "TheYorkshireCoder/FieldRadar",
          private: true,
          providerRepositoryId: "repo_1",
        },
      ],
      repositoriesPerInstallation: [
        {
          installationFingerprint: "b".repeat(24),
          repositoryCount: 1,
        },
      ],
      repositorySetDigest: "c".repeat(64),
      staleAt: "2030-01-10T17:00:00.000Z",
    };
    const saved = fixture.repository.saveGitHubDiscoveryCache(
      value,
      "save_github_discovery_cache",
    );
    assert.deepEqual(saved, value);
    assert.deepEqual(
      fixture.repository.getGitHubDiscoveryCache(githubConnection().id),
      value,
    );

    const staleAt = "2030-01-10T18:00:00.000Z";
    const invalidated = fixture.repository.invalidateGitHubDiscoveryCache(
      githubConnection().id,
      staleAt,
      "invalidate_github_discovery_cache",
    );
    assert.equal(invalidated?.staleAt, staleAt);
    assert.deepEqual(invalidated?.repositories, value.repositories);
    assert.equal(fixture.repository.listGrants()[0]?.status, "active");
    assert.equal(
      fixture.repository.resolveReadAuthority(
        {
          connectionId: githubConnection().id,
          grantId: githubGrant().id,
          method: "github.repository.snapshot",
        },
        NOW,
      ).grant.id,
      githubGrant().id,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});
function repositoryFixture(repositoryScope: CanonicalScopeV2): {
  readonly directory: string;
  readonly repository: DeveloperIntelligenceRepository;
  readonly store: LocalStateStore;
} {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-developer-"));
  const store = localState(directory);
  return {
    directory,
    repository: new DeveloperIntelligenceRepository({
      manifests: [MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1],
      scope: repositoryScope,
      store,
    }),
    store,
  };
}

function githubRepositoryFixture(repositoryScope: CanonicalScopeV2): {
  readonly directory: string;
  readonly repository: DeveloperIntelligenceRepository;
  readonly store: LocalStateStore;
} {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-github-index-"));
  const store = localState(directory);
  return {
    directory,
    repository: new DeveloperIntelligenceRepository({
      manifests: [githubManifest()],
      scope: repositoryScope,
      store,
    }),
    store,
  };
}

function localState(directory: string): LocalStateStore {
  return new LocalStateStore({
    databasePath: join(directory, "developer-intelligence.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: new Uint8Array(32).fill(11),
        keyId: "developer-test-key",
      }),
    },
    profileId: "developer-test-profile",
  });
}

function seedLegacyAccountState(store: LocalStateStore): void {
  const profile = githubConnection();
  const resourceGrant = githubGrant();
  const permissionSnapshot = githubPermission();
  const generation = githubEvidenceGeneration();
  const entry = generation.entries[0]!;
  const health: DeveloperConnectorHealthV1 = {
    checkedAt: NOW.toISOString(),
    connectionId: profile.id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    errorCode: "provider_unavailable",
    status: "degraded",
  };
  seedLegacyProfile(store, profile, 1, [profile.id]);
  store.transaction((transaction) => {
    transaction.write({
      payload: storedMutation(resourceGrant),
      resourceId: resourceGrant.id,
      scope,
      sequence: 1,
      table: "developer_resource_grants_v1",
    });
    transaction.write({
      payload: { ids: [resourceGrant.id] },
      resourceId: "resource_grants",
      scope,
      sequence: 1,
      table: "developer_resource_grant_index_v1",
    });
    transaction.write({
      payload: storedMutation(permissionSnapshot),
      resourceId: resourceGrant.id,
      scope,
      sequence: 1,
      table: "developer_permission_snapshots_v1",
    });
    transaction.write({
      payload: storedMutation(health),
      resourceId: profile.id,
      scope: canonicalAccountConnectionScope(scope),
      sequence: 1,
      table: "developer_connector_health_v1",
    });
    transaction.write({
      payload: entry.payload,
      resourceId: entry.envelope.payloadRef,
      scope,
      sequence: 1,
      table: "developer_evidence_payloads_v1",
    });
    transaction.write({
      payload: entry.envelope,
      resourceId: entry.envelope.id,
      scope,
      sequence: 1,
      table: "developer_evidence_envelopes_v1",
    });
    transaction.write({
      payload: storedMutation({
        freshness: entry.envelope.freshness,
        permissionSnapshot: entry.envelope.permissionSnapshot,
      }),
      resourceId: entry.envelope.id,
      scope,
      sequence: 1,
      table: "developer_evidence_state_v1",
    });
    transaction.write({
      payload: { ids: [entry.envelope.id] },
      resourceId: "evidence_envelopes",
      scope,
      sequence: 1,
      table: "developer_evidence_index_v1",
    });
    transaction.write({
      payload: generation.snapshot,
      resourceId: generation.snapshot.id,
      scope,
      sequence: 1,
      table: "developer_evidence_snapshots_v1",
    });
    transaction.write({
      payload: storedMutation({ status: generation.snapshot.status }),
      resourceId: generation.snapshot.id,
      scope,
      sequence: 1,
      table: "developer_evidence_snapshot_state_v1",
    });
    transaction.write({
      payload: { ids: [generation.snapshot.id] },
      resourceId: "evidence_snapshots",
      scope,
      sequence: 1,
      table: "developer_evidence_snapshot_index_v1",
    });
  });
}

function seedLegacyProfile(
  store: LocalStateStore,
  profile: ConnectionProfileV1,
  indexSequence: number,
  profileIds: readonly string[],
): void {
  const accountScope = canonicalAccountConnectionScope(scope);
  store.transaction((transaction) => {
    transaction.write({
      payload: storedMutation(profile),
      resourceId: profile.id,
      scope: accountScope,
      sequence: 1,
      table: "developer_connection_profiles_v1",
    });
    transaction.write({
      payload: { ids: [...profileIds] },
      resourceId: "connection_profiles",
      scope: accountScope,
      sequence: indexSequence,
      table: "developer_connection_profile_index_v1",
    });
  });
}

function storedMutation<T>(value: T): {
  readonly requestHash: string;
  readonly value: T;
} {
  return { requestHash: sha256(stableJson(value)), value };
}

function seedAuthority(repository: DeveloperIntelligenceRepository): void {
  repository.upsertConnection(connection(), "create_connection");
  repository.upsertGrant(grant(), "create_grant");
  repository.recordPermission(permission(), "record_permission");
}

function githubManifest() {
  const unsigned = {
    allowedMethods: ["github.repository.snapshot"] as const,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    dataClasses: ["source_content"] as const,
    deniedCapabilities: [
      "arbitrary.command",
      "github.branch.write",
      "github.comment.write",
      "github.merge",
      "github.push",
      "github.workflow.dispatch",
      "secret.read",
    ] as const,
    id: "manifest_github_index_test",
    limits: {
      maxItemsPerRequest: 10_000,
      maxResponseBytes: 64_000_000,
      timeoutMs: 60_000,
    },
    provider: "github" as const,
    resourceKinds: ["github_repository"] as const,
    reviewedAt: NOW.toISOString(),
  };
  return {
    ...unsigned,
    manifestHash: developerCapabilityManifestHashV1(unsigned),
  };
}

function notionManifest() {
  const unsigned = {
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
    id: "manifest_notion_authority_test",
    limits: {
      maxItemsPerRequest: 50,
      maxResponseBytes: 4 * 1024 * 1024,
      timeoutMs: 30_000,
    },
    provider: "notion" as const,
    resourceKinds: ["notion_page_root"] as const,
    reviewedAt: "2026-08-15T00:00:00.000Z",
  };
  return {
    ...unsigned,
    manifestHash: developerCapabilityManifestHashV1(unsigned),
  };
}

function notionPermission(
  connection: ConnectionProfileV1,
  grant: ResourceGrantV1,
  rootId: string,
): ConnectorPermissionSnapshotV1 {
  const seed = {
    checkedAt: NOW.toISOString(),
    connectionId: connection.id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    providerPermissions: ["notion:read"],
    providerPrincipalId: `notion_root_${rootId}`,
    resourceGrantId: grant.id,
    status: "active" as const,
  };
  return { ...seed, hash: developerPermissionSnapshotHashV1(seed) };
}

function notionEvidenceGeneration(
  connection: ConnectionProfileV1,
  grant: ResourceGrantV1,
  permissionSnapshot: ConnectorPermissionSnapshotV1,
  suffix: string,
): DeveloperEvidenceGenerationV1 {
  const bytes = Buffer.from('{"text":"bounded Notion evidence"}', "utf8");
  const contentHash = sha256Bytes(bytes);
  const payload: DeveloperEvidencePayloadV1 = {
    bytesBase64: bytes.toString("base64"),
    mimeType: "application/json",
    sha256: contentHash,
    sizeBytes: bytes.byteLength,
  };
  const component = {
    connectionId: connection.id,
    evidenceGeneration: 1,
    evidenceRootHash: sha256(stableJson([contentHash])),
    provider: "notion" as const,
    providerResourceVersion: contentHash.slice(0, 32),
    resourceGrantId: grant.id,
  };
  const snapshot: SnapshotIdentityV1 = {
    components: [component],
    contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
    createdAt: NOW.toISOString(),
    id: `snapshot_notion_${suffix}`,
    manifestHash: sha256(stableJson([component])),
    scope,
    status: "complete",
  };
  const envelope: EvidenceEnvelopeV1 = {
    classification: "internal",
    connectionId: connection.id,
    contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
    createdAt: NOW.toISOString(),
    freshness: {
      generation: 1,
      observedAt: NOW.toISOString(),
      staleAfter: "2030-02-01T00:00:00.000Z",
      state: "fresh",
    },
    hash: contentHash,
    id: `evidence_notion_${suffix}`,
    kind: "requirement",
    locator: {
      contentHash,
      provider: "notion",
      providerObjectId: "page:11111111111111111111111111111111",
      providerVersion: contentHash.slice(0, 32),
      resourceGrantId: grant.id,
      snapshotId: snapshot.id,
    },
    mimeType: payload.mimeType,
    payloadRef: `payload_notion_${suffix}`,
    permissionSnapshot,
    provider: "notion",
    redactions: [],
    resourceGrantId: grant.id,
    scope,
    sizeBytes: payload.sizeBytes,
    sourceTrust: "external_untrusted",
    truncation: { truncated: false },
  };
  return { cursors: [], entries: [{ envelope, payload }], snapshot };
}

function githubConnection(): ConnectionProfileV1 {
  const manifest = githubManifest();
  return {
    authType: "personal_token",
    capabilityManifestHash: manifest.manifestHash,
    capabilityManifestId: manifest.id,
    checkedAt: NOW.toISOString(),
    connectedAt: NOW.toISOString(),
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    createdAt: NOW.toISOString(),
    displayIdentity: "octocat",
    id: "conn_gh_index",
    provider: "github",
    providerPrincipalId: "1234567",
    scope,
    status: "connected",
  };
}

function githubGrant(): ResourceGrantV1 {
  return {
    capabilityMethods: ["github.repository.snapshot"],
    checkedAt: NOW.toISOString(),
    classificationCeiling: "confidential",
    connectionId: githubConnection().id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    displayName: "Teyrin",
    grantedAt: NOW.toISOString(),
    id: "grant_gh_index",
    provider: "github",
    providerResourceId: "123456",
    resourceKind: "github_repository",
    scope,
    selectors: [],
    status: "active",
  };
}

function githubPermission(
  providerPrincipalId = "1234567",
): ConnectorPermissionSnapshotV1 {
  const unsigned = {
    checkedAt: NOW.toISOString(),
    connectionId: githubConnection().id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    expiresAt: "2030-02-01T00:00:00.000Z",
    providerPermissions: ["contents:read"],
    providerPrincipalId,
    resourceGrantId: githubGrant().id,
    status: "active" as const,
  };
  return { ...unsigned, hash: developerPermissionSnapshotHashV1(unsigned) };
}

function seedGitHubAuthority(
  repository: DeveloperIntelligenceRepository,
): void {
  repository.upsertConnection(githubConnection(), "create_github_connection");
  repository.upsertGrant(githubGrant(), "create_github_grant");
  repository.recordPermission(githubPermission(), "record_github_permission");
}

function githubEvidenceGeneration(): DeveloperEvidenceGenerationV1 {
  const fileRecord = {
    content: "export function answer() { return 42; }\n",
    mode: "100644",
    path: "src/index.ts",
    sha: "a".repeat(40),
    size: 41,
    type: "blob",
  };
  const bytes = Buffer.from(stableJson(fileRecord), "utf8");
  const contentHash = sha256Bytes(bytes);
  const payload: DeveloperEvidencePayloadV1 = {
    bytesBase64: bytes.toString("base64"),
    mimeType: "application/json",
    sha256: contentHash,
    sizeBytes: bytes.byteLength,
  };
  const component = {
    connectionId: githubConnection().id,
    evidenceGeneration: 1,
    evidenceRootHash: sha256(stableJson([contentHash])),
    provider: "github" as const,
    providerResourceVersion: "b".repeat(40),
    resourceGrantId: githubGrant().id,
  };
  const snapshot: SnapshotIdentityV1 = {
    components: [component],
    contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
    createdAt: NOW.toISOString(),
    id: "snapshot_gh_index",
    manifestHash: sha256(stableJson([component])),
    scope,
    status: "complete",
  };
  const envelope: EvidenceEnvelopeV1 = {
    classification: "internal",
    connectionId: githubConnection().id,
    contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
    createdAt: NOW.toISOString(),
    freshness: {
      generation: 1,
      observedAt: NOW.toISOString(),
      staleAfter: "2030-02-01T00:00:00.000Z",
      state: "fresh",
    },
    hash: contentHash,
    id: "evidence_gh_file_index",
    kind: "file",
    locator: {
      contentHash,
      provider: "github",
      providerObjectId: "file:src/index.ts",
      providerVersion: "a".repeat(40),
      resourceGrantId: githubGrant().id,
      snapshotId: snapshot.id,
    },
    mimeType: "application/json",
    payloadRef: "payload_gh_file_index",
    permissionSnapshot: githubPermission(),
    provider: "github",
    redactions: [],
    resourceGrantId: githubGrant().id,
    scope,
    sizeBytes: payload.sizeBytes,
    sourceTrust: "external_untrusted",
    truncation: { truncated: false },
  };
  return { cursors: [], entries: [{ envelope, payload }], snapshot };
}

function repositoryIndex(
  generation: DeveloperEvidenceGenerationV1,
): RepositoryIndexResultV1 {
  const envelope = generation.entries[0]!.envelope;
  const locatorHash = sha256(stableJson(envelope.locator));
  const node = {
    anchors: [{ evidenceId: envelope.id, locatorHash }],
    confidence: 100,
    contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
    createdAt: generation.snapshot.createdAt,
    family: "code" as const,
    id: "node_gh_file_index",
    kind: "file" as const,
    label: "src/index.ts",
    scope,
    snapshotId: generation.snapshot.id,
  };
  return rehashRepositoryIndex({
    chunks: [],
    contractVersion: "2026-08-14",
    createdAt: generation.snapshot.createdAt,
    edges: [],
    files: [
      {
        evidenceId: envelope.id,
        language: "typescript",
        locatorHash,
        metadataOnly: false,
        path: "src/index.ts",
        sha256: sha256("export function answer() { return 42; }\n"),
        sizeBytes: 41,
      },
    ],
    inputManifestHash: "c".repeat(64),
    nodes: [node],
    recipe: "repository.index-v1",
    scope,
    snapshotId: generation.snapshot.id,
    symbols: [],
    truncated: false,
    warnings: [],
    workerVersion: "1.0.0",
  });
}

function rehashRepositoryIndex(
  value:
    Omit<RepositoryIndexResultV1, "manifestHash"> | RepositoryIndexResultV1,
): RepositoryIndexResultV1 {
  const { manifestHash: _ignored, ...unsigned } =
    value as RepositoryIndexResultV1;
  void _ignored;
  return { ...unsigned, manifestHash: sha256(stableJson(unsigned)) };
}

function connection(): ConnectionProfileV1 {
  return {
    authType: "delegated_pkce",
    capabilityManifestHash:
      MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash,
    capabilityManifestId: MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1.id,
    checkedAt: "2030-01-10T12:00:00.000Z",
    connectedAt: "2030-01-01T00:00:00.000Z",
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    createdAt: "2030-01-01T00:00:00.000Z",
    displayIdentity: "founder@example.com",
    id: "conn_ms_test",
    provider: "microsoft",
    scope,
    status: "connected",
  };
}

function grant(): ResourceGrantV1 {
  return {
    capabilityMethods: ["microsoft.files.read"],
    checkedAt: "2030-01-10T12:00:00.000Z",
    classificationCeiling: "confidential",
    connectionId: connection().id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    displayName: "Project drive",
    grantedAt: "2030-01-01T00:00:00.000Z",
    id: "grant_ms_test",
    provider: "microsoft",
    providerResourceId: "drive_test",
    resourceKind: "microsoft_drive",
    scope,
    selectors: [],
    status: "active",
  };
}

function permission(): ConnectorPermissionSnapshotV1 {
  const unsigned = {
    checkedAt: "2030-01-10T12:00:00.000Z",
    connectionId: connection().id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    expiresAt: "2030-02-01T00:00:00.000Z",
    providerPermissions: ["Files.Read"],
    providerPrincipalId: "external_user",
    resourceGrantId: grant().id,
    status: "active" as const,
  };
  return {
    ...unsigned,
    hash: developerPermissionSnapshotHashV1(unsigned),
  };
}

function evidenceGeneration(): DeveloperEvidenceGenerationV1 {
  const bytes = Buffer.from("bounded evidence", "utf8");
  const hash = sha256Bytes(bytes);
  const payload: DeveloperEvidencePayloadV1 = {
    bytesBase64: bytes.toString("base64"),
    mimeType: "text/plain",
    sha256: hash,
    sizeBytes: bytes.byteLength,
  };
  const component = {
    connectionId: connection().id,
    evidenceGeneration: 1,
    evidenceRootHash: sha256(stableJson([hash])),
    provider: "microsoft" as const,
    providerResourceVersion: "version-1",
    resourceGrantId: grant().id,
  };
  const snapshot: SnapshotIdentityV1 = {
    components: [component],
    contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
    createdAt: "2030-01-10T12:00:00.000Z",
    id: "snapshot_test",
    manifestHash: sha256(stableJson([component])),
    scope,
    status: "complete",
  };
  const envelope: EvidenceEnvelopeV1 = {
    classification: "confidential",
    connectionId: connection().id,
    contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
    createdAt: "2030-01-10T12:00:00.000Z",
    freshness: {
      generation: 1,
      observedAt: "2030-01-10T12:00:00.000Z",
      staleAfter: "2030-02-01T00:00:00.000Z",
      state: "fresh",
    },
    hash,
    id: "evidence_test",
    kind: "microsoft_file",
    locator: {
      contentHash: hash,
      provider: "microsoft",
      providerObjectId: "file_test",
      providerVersion: "version-1",
      resourceGrantId: grant().id,
      snapshotId: snapshot.id,
    },
    mimeType: payload.mimeType,
    payloadRef: "payload_test",
    permissionSnapshot: permission(),
    provider: "microsoft",
    redactions: [],
    resourceGrantId: grant().id,
    scope,
    sizeBytes: payload.sizeBytes,
    sourceTrust: "external_untrusted",
    truncation: { truncated: false },
  };
  return { cursors: [], entries: [{ envelope, payload }], snapshot };
}

function microsoftSource(): {
  readonly connections: readonly ConnectorConnection[];
  readonly evidence: MicrosoftEvidenceState;
} {
  const connection: ConnectorConnection = {
    capabilities: ["identity", "mail"],
    connectedAt: NOW.toISOString(),
    displayName: "Founder",
    externalTenantId: "external_tenant",
    externalUserId: "external_user",
    grantedScopes: ["Mail.Read", "User.Read"],
    id: "conn_ms_bridge",
    provider: "microsoft",
    scope,
    status: "connected",
    userPrincipalName: "founder@example.com",
  };
  const descriptor: MicrosoftRootDescriptor = {
    connectionId: connection.id,
    kind: "microsoft_outlook",
    name: "Inbox",
    providerObjectId: "inbox_bridge",
    scope,
  };
  const record: MicrosoftSourceRecord = {
    checksum: "provider-checksum",
    classification: "confidential",
    connectionId: connection.id,
    content: "Project decision with authoritative evidence",
    deepLink: "https://outlook.office.com/mail/message_bridge",
    mimeType: "message/rfc822",
    permissionSnapshot: {
      allowedUserIds: [scope.userId],
      capturedAt: NOW.toISOString(),
      connectionId: connection.id,
      externalTenantId: connection.externalTenantId,
      lineage: [`delegated-user:${connection.externalUserId}`],
      status: "active",
    },
    providerObjectId: "message_bridge",
    relativePath: "messages/message_bridge",
    rootProviderObjectId: descriptor.providerObjectId,
    sourceType: "email",
    title: "Project decision",
    version: "1",
  };
  const evidence: MicrosoftEvidenceState = {
    baselines: [
      {
        recordCount: 1,
        recordsHash: sha256(stableJson([record])),
        rootKey: `${connection.id}:${descriptor.providerObjectId}`,
        syncedAt: NOW.toISOString(),
      },
    ],
    records: [record],
    roots: [
      {
        descriptor,
        lastSyncedAt: NOW.toISOString(),
        selected: true,
      },
    ],
    tombstones: [],
    version: MICROSOFT_EVIDENCE_STATE_VERSION,
  };
  return { connections: [connection], evidence };
}

function decodePayload(payload: DeveloperEvidencePayloadV1): string {
  return Buffer.from(payload.bytesBase64, "base64").toString("utf8");
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

test("derives a bounded numeric principal proof from one valid degraded legacy grant", () => {
  const fixture = githubRepositoryFixture(scope);
  try {
    const { providerPrincipalId: _providerPrincipalId, ...legacyConnection } =
      githubConnection();
    void _providerPrincipalId;
    const degradedLegacyConnection: ConnectionProfileV1 = {
      ...legacyConnection,
      status: "degraded",
    };
    fixture.repository.upsertConnection(
      degradedLegacyConnection,
      "proof_valid_connection",
    );
    fixture.repository.upsertGrant(githubGrant(), "proof_valid_grant");
    fixture.repository.recordPermission(
      githubPermission(),
      "proof_valid_permission",
    );

    assert.throws(
      () =>
        fixture.repository.resolveReadAuthority(
          {
            connectionId: degradedLegacyConnection.id,
            grantId: githubGrant().id,
            method: "github.repository.snapshot",
          },
          NOW,
        ),
      /canonical connection principal/u,
    );
    const proof = fixture.repository.legacyGitHubPrincipalProof(
      degradedLegacyConnection.id,
      githubGrant().id,
      NOW,
    );
    assert.deepEqual(proof, {
      checkedAt: NOW.toISOString(),
      providerPrincipalId: "1234567",
    });
    assert.deepEqual(Object.keys(proof).sort(), [
      "checkedAt",
      "providerPrincipalId",
    ]);

    const otherWorkspace = new DeveloperIntelligenceRepository({
      manifests: [githubManifest()],
      scope: otherScope,
      store: fixture.store,
    });
    assert.throws(
      () =>
        otherWorkspace.legacyGitHubPrincipalProof(
          degradedLegacyConnection.id,
          githubGrant().id,
          NOW,
        ),
      /unavailable/u,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("legacy GitHub principal proof denies missing, nonnumeric, mismatched, revoked and expired authority", () => {
  const fixture = githubRepositoryFixture(scope);
  try {
    const { providerPrincipalId: _providerPrincipalId, ...legacyConnection } =
      githubConnection();
    void _providerPrincipalId;
    const degradedLegacyConnection: ConnectionProfileV1 = {
      ...legacyConnection,
      status: "degraded",
    };
    const otherLegacyConnection: ConnectionProfileV1 = {
      ...degradedLegacyConnection,
      id: "conn_gh_other_legacy",
    };
    fixture.repository.upsertConnection(
      degradedLegacyConnection,
      "proof_denial_connection",
    );
    fixture.repository.upsertConnection(
      otherLegacyConnection,
      "proof_denial_other_connection",
    );

    const createGrant = (id: string): ResourceGrantV1 => ({
      ...githubGrant(),
      id,
    });
    const recordPermission = (
      grantId: string,
      providerPrincipalId: string,
      expiresAt = "2030-02-01T00:00:00.000Z",
    ): void => {
      const unsigned = {
        checkedAt: NOW.toISOString(),
        connectionId: degradedLegacyConnection.id,
        contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
        expiresAt,
        providerPermissions: ["contents:read"],
        providerPrincipalId,
        resourceGrantId: grantId,
        status: "active" as const,
      };
      fixture.repository.recordPermission(
        {
          ...unsigned,
          hash: developerPermissionSnapshotHashV1(unsigned),
        },
        `proof_permission_${grantId}`,
      );
    };

    const missingPermissionGrant = createGrant("grant_gh_proof_missing");
    fixture.repository.upsertGrant(
      missingPermissionGrant,
      "proof_missing_permission_grant",
    );
    assert.throws(
      () =>
        fixture.repository.legacyGitHubPrincipalProof(
          degradedLegacyConnection.id,
          missingPermissionGrant.id,
          NOW,
        ),
      /permission is unavailable/u,
    );

    const nonnumericGrant = createGrant("grant_gh_proof_nonnumeric");
    fixture.repository.upsertGrant(nonnumericGrant, "proof_nonnumeric_grant");
    recordPermission(nonnumericGrant.id, "octocat");
    assert.throws(
      () =>
        fixture.repository.legacyGitHubPrincipalProof(
          degradedLegacyConnection.id,
          nonnumericGrant.id,
          NOW,
        ),
      /does not match current repository authority/u,
    );

    const bindingGrant = createGrant("grant_gh_proof_binding");
    fixture.repository.upsertGrant(bindingGrant, "proof_binding_grant");
    recordPermission(bindingGrant.id, "1234567");
    assert.throws(
      () =>
        fixture.repository.legacyGitHubPrincipalProof(
          otherLegacyConnection.id,
          bindingGrant.id,
          NOW,
        ),
      /does not match current repository authority/u,
    );

    const revokedGrant = createGrant("grant_gh_proof_revoked");
    fixture.repository.upsertGrant(revokedGrant, "proof_revoked_grant");
    recordPermission(revokedGrant.id, "1234567");
    fixture.repository.revokeGrant(
      revokedGrant.id,
      NOW.toISOString(),
      "proof_revoke_grant",
    );
    assert.throws(
      () =>
        fixture.repository.legacyGitHubPrincipalProof(
          degradedLegacyConnection.id,
          revokedGrant.id,
          NOW,
        ),
      /does not match current repository authority/u,
    );

    const expiredGrant = createGrant("grant_gh_proof_expired");
    fixture.repository.upsertGrant(expiredGrant, "proof_expired_grant");
    recordPermission(expiredGrant.id, "1234567", "2030-01-10T11:59:59.000Z");
    assert.throws(
      () =>
        fixture.repository.legacyGitHubPrincipalProof(
          degradedLegacyConnection.id,
          expiredGrant.id,
          NOW,
        ),
      /does not match current repository authority/u,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("binds one verified legacy GitHub principal and narrowly migrates PAT authority", () => {
  const fixture = githubRepositoryFixture(scope);
  try {
    const { providerPrincipalId: _providerPrincipalId, ...legacy } =
      githubConnection();
    void _providerPrincipalId;
    fixture.repository.upsertConnection(legacy, "legacy_profile");
    const bound = fixture.repository.bindLegacyGitHubProviderPrincipal(
      legacy.id,
      "1234567",
      "octocat",
      "2030-01-10T12:01:00.000Z",
      "bind_legacy_principal",
    );
    assert.equal(bound.providerPrincipalId, "1234567");
    assert.deepEqual(
      fixture.repository.bindLegacyGitHubProviderPrincipal(
        legacy.id,
        "1234567",
        "octocat",
        "2030-01-10T12:01:00.000Z",
        "bind_legacy_principal",
      ),
      bound,
    );
    assert.throws(
      () =>
        fixture.repository.bindLegacyGitHubProviderPrincipal(
          legacy.id,
          "7654321",
          "octocat",
          "2030-01-10T12:02:00.000Z",
          "change_bound_principal",
        ),
      /immutable/u,
    );

    const migrated = fixture.repository.reauthoriseGitHubConnection(
      {
        ...bound,
        authType: "oauth_device",
        checkedAt: "2030-01-10T12:03:00.000Z",
        connectedAt: "2030-01-10T12:03:00.000Z",
        status: "connected",
      },
      "migrate_pat_to_device",
    );
    assert.equal(migrated.authType, "oauth_device");
    assert.equal(migrated.providerPrincipalId, "1234567");
    assert.throws(
      () =>
        fixture.repository.upsertConnection(
          { ...migrated, authType: "personal_token" },
          "generic_upsert_cannot_rotate",
        ),
      /immutable/u,
    );
    assert.throws(
      () =>
        fixture.repository.reauthoriseGitHubConnection(
          {
            ...migrated,
            checkedAt: "2030-01-10T12:04:00.000Z",
            providerPrincipalId: "7654321",
          },
          "reject_changed_principal",
        ),
      /stable provider principal/u,
    );
    fixture.repository.revokeConnection(
      migrated.id,
      "2030-01-10T12:05:00.000Z",
      "revoke_github",
    );
    assert.throws(
      () =>
        fixture.repository.reauthoriseGitHubConnection(
          {
            ...migrated,
            checkedAt: "2030-01-10T12:06:00.000Z",
          },
          "reject_revoked_reauth",
        ),
      /does not permit/u,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("stores account health separately from exact repository grant health", () => {
  const fixture = githubRepositoryFixture(scope);
  try {
    seedGitHubAuthority(fixture.repository);
    const accountHealth: DeveloperConnectorHealthV1 = {
      checkedAt: NOW.toISOString(),
      connectionId: githubConnection().id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      status: "connected",
    };
    const grantHealth: GitHubRepositoryGrantHealthV1 = {
      checkedAt: NOW.toISOString(),
      connectionId: githubConnection().id,
      contractVersion: "2026-08-22.1",
      resourceGrantId: githubGrant().id,
      status: "degraded",
      errorCode: "projection_missing",
    };
    fixture.repository.recordAccountHealth(accountHealth, "account_health");
    fixture.repository.recordGrantHealth(grantHealth, "grant_health");
    assert.deepEqual(
      fixture.repository.accountHealth(accountHealth.connectionId),
      accountHealth,
    );
    assert.deepEqual(
      fixture.repository.grantHealth(grantHealth.resourceGrantId),
      grantHealth,
    );
    assert.equal(
      fixture.repository.health(accountHealth.connectionId)?.status,
      "connected",
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("persists exact confidential egress consent and fails closed after revocation", () => {
  const fixture = githubRepositoryFixture(scope);
  let restartedStore: LocalStateStore | undefined;
  try {
    seedGitHubAuthority(fixture.repository);
    const consent = githubConfidentialEgressConsent();
    assert.deepEqual(
      fixture.repository.recordConfidentialRepositoryEgressConsent(
        consent,
        "consent_create",
        NOW,
      ),
      consent,
    );
    assert.deepEqual(
      fixture.repository.recordConfidentialRepositoryEgressConsent(
        consent,
        "consent_create",
        NOW,
      ),
      consent,
    );
    assert.throws(
      () =>
        fixture.repository.recordConfidentialRepositoryEgressConsent(
          { ...consent, destinationModel: "different-model" },
          "consent_create",
          NOW,
        ),
      /Idempotency key/u,
    );
    assert.equal(
      fixture.repository.resolveConfidentialRepositoryEgressConsent(
        confidentialConsentResolution(consent),
        NOW,
      ).id,
      consent.id,
    );
    const otherWorkspace = new DeveloperIntelligenceRepository({
      manifests: [githubManifest()],
      scope: otherScope,
      store: fixture.store,
    });
    assert.equal(
      otherWorkspace.listConfidentialRepositoryEgressConsents().length,
      0,
    );
    assert.throws(
      () =>
        otherWorkspace.resolveConfidentialRepositoryEgressConsent(
          confidentialConsentResolution(consent),
          NOW,
        ),
      /unavailable/u,
    );
    assert.throws(
      () =>
        fixture.repository.resolveConfidentialRepositoryEgressConsent(
          {
            ...confidentialConsentResolution(consent),
            destinationProfileDigest: "b".repeat(64),
          },
          NOW,
        ),
      /exact destination/u,
    );

    fixture.store.close();
    restartedStore = localState(fixture.directory);
    const restarted = new DeveloperIntelligenceRepository({
      manifests: [githubManifest()],
      scope,
      store: restartedStore,
    });
    assert.equal(
      restarted.resolveConfidentialRepositoryEgressConsent(
        confidentialConsentResolution(consent),
        NOW,
      ).id,
      consent.id,
    );
    restarted.revokeConfidentialRepositoryEgressConsent(
      consent.id,
      "2030-01-10T12:10:00.000Z",
      "consent_revoke",
    );
    assert.throws(
      () =>
        restarted.resolveConfidentialRepositoryEgressConsent(
          confidentialConsentResolution(consent),
          NOW,
        ),
      /No active/u,
    );
    assert.equal(
      restarted.listConfidentialRepositoryEgressConsents()[0]?.status,
      "revoked",
    );
  } finally {
    restartedStore?.close();
    rmSync(fixture.directory, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("rechecks live GitHub grant and principal authority for every confidential egress", () => {
  const fixture = githubRepositoryFixture(scope);
  try {
    seedGitHubAuthority(fixture.repository);
    const consent = githubConfidentialEgressConsent();
    fixture.repository.recordConfidentialRepositoryEgressConsent(
      consent,
      "consent_live_authority",
      NOW,
    );
    fixture.repository.recordPermission(
      githubPermission("7654321"),
      "permission_principal_changed",
    );
    assert.throws(
      () =>
        fixture.repository.resolveConfidentialRepositoryEgressConsent(
          confidentialConsentResolution(consent),
          NOW,
        ),
      /principal/u,
    );
    fixture.repository.recordPermission(
      githubPermission(),
      "permission_principal_restored",
    );
    fixture.repository.revokeGrant(
      githubGrant().id,
      "2030-01-10T12:11:00.000Z",
      "revoke_consent_grant",
    );
    assert.throws(
      () =>
        fixture.repository.resolveConfidentialRepositoryEgressConsent(
          confidentialConsentResolution(consent),
          NOW,
        ),
      /inactive/u,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("resumes the hash-chained GitHub reconciliation journal monotonically", () => {
  const fixture = githubRepositoryFixture(scope);
  let restartedStore: LocalStateStore | undefined;
  try {
    const planned = githubReconciliationEntry(
      "planned",
      undefined,
      "2030-01-10T12:00:00.000Z",
    );
    fixture.repository.appendGitHubConnectionReconciliationEntry(
      planned,
      "journal_planned",
    );
    const changedReplay = githubReconciliationEntry(
      "planned",
      undefined,
      "2030-01-10T12:00:01.000Z",
    );
    assert.throws(
      () =>
        fixture.repository.appendGitHubConnectionReconciliationEntry(
          changedReplay,
          "journal_planned",
        ),
      /Idempotency key/u,
    );
    assert.throws(
      () =>
        fixture.repository.appendGitHubConnectionReconciliationEntry(
          githubReconciliationEntry(
            "authority_committed",
            planned.entryHash,
            "2030-01-10T12:01:00.000Z",
          ),
          "journal_skip_phase",
        ),
      /non-monotonic/u,
    );
    const credentialReady = githubReconciliationEntry(
      "credential_ready",
      planned.entryHash,
      "2030-01-10T12:01:00.000Z",
    );
    fixture.repository.appendGitHubConnectionReconciliationEntry(
      credentialReady,
      "journal_credential_ready",
    );

    fixture.store.close();
    restartedStore = localState(fixture.directory);
    const restarted = new DeveloperIntelligenceRepository({
      manifests: [githubManifest()],
      scope,
      store: restartedStore,
    });
    assert.equal(
      restarted.githubConnectionReconciliationStatus("github_reconcile_1")
        ?.phase,
      "credential_ready",
    );
    assert.equal(
      restarted.listGitHubConnectionReconciliationStatuses()[0]?.journalId,
      "github_reconcile_1",
    );
    let previous = credentialReady;
    const remaining: readonly GitHubConnectionReconciliationPhaseV1[] = [
      "authority_committed",
      "projection_repaired",
      "evidence_replaced",
      "cleanup_pending",
      "complete",
    ];
    remaining.forEach((phase, index) => {
      const entry = githubReconciliationEntry(
        phase,
        previous.entryHash,
        new Date(NOW.getTime() + (index + 2) * 60_000).toISOString(),
      );
      restarted.appendGitHubConnectionReconciliationEntry(
        entry,
        `journal_${phase}`,
      );
      previous = entry;
    });
    assert.equal(
      restarted.listGitHubConnectionReconciliationEntries("github_reconcile_1")
        .length,
      7,
    );
    assert.equal(
      restarted.githubConnectionReconciliationStatus("github_reconcile_1")
        ?.phase,
      "complete",
    );
  } finally {
    restartedStore?.close();
    rmSync(fixture.directory, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

function githubConfidentialEgressConsent(): ConfidentialRepositoryEgressConsentV1 {
  return {
    classification: "confidential",
    contractVersion: GITHUB_CONFIDENTIAL_EGRESS_CONSENT_V1_CONTRACT_VERSION,
    createdAt: NOW.toISOString(),
    destinationModel: "deepseek/deepseek-v4-flash",
    destinationProfileDigest: "a".repeat(64),
    destinationProfileId: "openrouter_approved",
    destinationProviderId: "openrouter",
    id: "github_confidential_consent_1",
    policyVersion: GITHUB_CONFIDENTIAL_EGRESS_POLICY_VERSION_V1,
    purpose: "github_repository_review",
    resourceGrantId: githubGrant().id,
    scope,
    sourceConnectionId: githubConnection().id,
    sourceProvider: "github",
    sourceProviderPrincipalId: "1234567",
    status: "active",
  };
}

function confidentialConsentResolution(
  consent: ConfidentialRepositoryEgressConsentV1,
) {
  return {
    consentId: consent.id,
    destinationModel: consent.destinationModel,
    destinationProfileDigest: consent.destinationProfileDigest,
    destinationProfileId: consent.destinationProfileId,
    destinationProviderId: consent.destinationProviderId,
    policyVersion: consent.policyVersion,
  };
}

function githubReconciliationEntry(
  phase: GitHubConnectionReconciliationPhaseV1,
  previousEntryHash: string | undefined,
  occurredAt: string,
) {
  const unsigned: UnsignedGitHubConnectionReconciliationJournalEntryV1 = {
    canonicalConnectionId: githubConnection().id,
    connectionIds: [githubConnection().id, "conn_gh_superseded"],
    contractVersion: GITHUB_CONNECTION_RECONCILIATION_V1_CONTRACT_VERSION,
    journalId: "github_reconcile_1",
    occurredAt,
    phase,
    ...(previousEntryHash === undefined ? {} : { previousEntryHash }),
    provider: "github",
    providerPrincipalId: "1234567",
    scope,
  };
  return {
    ...unsigned,
    entryHash: githubConnectionReconciliationEntryHashV1(unsigned),
  };
}

/** One generation per index, so several can be committed for the same grant. */
function numberedGeneration(index: number): DeveloperEvidenceGenerationV1 {
  const base = evidenceGeneration();
  const snapshotId = `snapshot_retention_${index}`;
  const createdAt = `2030-01-${String(10 + index).padStart(2, "0")}T12:00:00.000Z`;
  // Only identity and time vary: the component still has to agree with the
  // entry's generation, which is what makes a snapshot internally consistent.
  const component = base.snapshot.components[0]!;
  const entry = base.entries[0]!;
  return {
    cursors: [],
    entries: [
      {
        envelope: {
          ...entry.envelope,
          createdAt,
          id: `evidence_retention_${index}`,
          locator: { ...entry.envelope.locator, snapshotId },
          payloadRef: `payload_retention_${index}`,
        },
        payload: entry.payload,
      },
    ],
    snapshot: {
      ...base.snapshot,
      components: [component],
      createdAt,
      id: snapshotId,
      manifestHash: sha256(stableJson([component])),
    },
  };
}

function secondGrant(): ResourceGrantV1 {
  return {
    ...grant(),
    displayName: "Second project drive",
    id: "grant_ms_second",
    providerResourceId: "drive_second",
  };
}

function secondPermission(): ConnectorPermissionSnapshotV1 {
  const { hash: _ignored, ...unsigned } = permission();
  void _ignored;
  const value = { ...unsigned, resourceGrantId: secondGrant().id };
  return { ...value, hash: developerPermissionSnapshotHashV1(value) };
}

function secondGrantGeneration(index: number): DeveloperEvidenceGenerationV1 {
  const base = numberedGeneration(index);
  const entry = base.entries[0]!;
  const snapshotId = `snapshot_retention_b_${index}`;
  const envelope = {
    ...entry.envelope,
    id: `evidence_retention_b_${index}`,
    locator: {
      ...entry.envelope.locator,
      providerObjectId: `file_b_${index}`,
      resourceGrantId: secondGrant().id,
      snapshotId,
    },
    payloadRef: `payload_retention_b_${index}`,
    permissionSnapshot: secondPermission(),
    resourceGrantId: secondGrant().id,
  };
  const component = {
    ...base.snapshot.components[0]!,
    evidenceRootHash: sha256(stableJson([envelope.hash])),
    providerResourceVersion: `version-b-${index}`,
    resourceGrantId: secondGrant().id,
  };
  const snapshot = {
    ...base.snapshot,
    components: [component],
    id: snapshotId,
    manifestHash: sha256(stableJson([component])),
  };
  return {
    cursors: [],
    entries: [{ envelope, payload: entry.payload }],
    snapshot,
  };
}

function sharedGrantGeneration(index: number): DeveloperEvidenceGenerationV1 {
  const base = numberedGeneration(index);
  const entry = base.entries[0]!;
  const snapshotId = `snapshot_retention_shared_${index}`;
  const firstEnvelope = {
    ...entry.envelope,
    locator: { ...entry.envelope.locator, snapshotId },
  };
  const secondEnvelope = {
    ...entry.envelope,
    id: `evidence_retention_shared_b_${index}`,
    locator: {
      ...entry.envelope.locator,
      providerObjectId: `file_shared_b_${index}`,
      resourceGrantId: secondGrant().id,
      snapshotId,
    },
    payloadRef: `payload_retention_shared_b_${index}`,
    permissionSnapshot: secondPermission(),
    resourceGrantId: secondGrant().id,
  };
  const firstComponent = {
    ...base.snapshot.components[0]!,
    evidenceRootHash: sha256(stableJson([firstEnvelope.hash])),
    resourceGrantId: grant().id,
  };
  const secondComponent = {
    ...base.snapshot.components[0]!,
    evidenceRootHash: sha256(stableJson([secondEnvelope.hash])),
    providerResourceVersion: `version-shared-b-${index}`,
    resourceGrantId: secondGrant().id,
  };
  const snapshot = {
    ...base.snapshot,
    components: [firstComponent, secondComponent],
    id: snapshotId,
    manifestHash: sha256(stableJson([firstComponent, secondComponent])),
  };
  return {
    cursors: [],
    entries: [
      { envelope: firstEnvelope, payload: entry.payload },
      { envelope: secondEnvelope, payload: entry.payload },
    ],
    snapshot,
  };
}

test("one snapshot's evidence is readable without reading any other snapshot", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    for (const index of [1, 2]) {
      fixture.repository.commitEvidenceGeneration(
        numberedGeneration(index),
        `retention_${index}`,
        NOW,
      );
    }

    const first = fixture.repository.listEvidenceForSnapshot(
      "snapshot_retention_1",
    );
    assert.deepEqual(
      first.map((envelope) => envelope.id),
      ["evidence_retention_1"],
      "a snapshot must return its own evidence and nothing else",
    );
    assert.deepEqual(
      fixture.repository
        .listEvidenceForSnapshot("snapshot_retention_2")
        .map((envelope) => envelope.id),
      ["evidence_retention_2"],
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("superseded snapshots leave the working index instead of filling it", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    // One more than the retention, so exactly the oldest should be retired.
    for (const index of [1, 2, 3, 4]) {
      fixture.repository.commitEvidenceGeneration(
        numberedGeneration(index),
        `retention_${index}`,
        NOW,
      );
    }

    const snapshots = fixture.repository
      .listSnapshots()
      .map((snapshot) => snapshot.id)
      .sort();
    assert.deepEqual(
      snapshots,
      ["snapshot_retention_2", "snapshot_retention_3", "snapshot_retention_4"],
      "the oldest snapshot must be retired once three newer ones exist",
    );

    // The point of retiring: the whole-store walk stops paying for it.
    assert.deepEqual(
      fixture.repository
        .listEvidence()
        .map((envelope) => envelope.id)
        .sort(),
      ["evidence_retention_2", "evidence_retention_3", "evidence_retention_4"],
    );

    // Retained snapshots are untouched.
    assert.deepEqual(
      fixture.repository
        .listEvidenceForSnapshot("snapshot_retention_4")
        .map((envelope) => envelope.id),
      ["evidence_retention_4"],
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("legacy snapshots without membership no longer block evidence pruning", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    for (const index of [1, 2]) {
      fixture.repository.commitEvidenceGeneration(
        numberedGeneration(index),
        `legacy_${index}`,
        NOW,
      );
    }
    // Simulate snapshots written before membership records existed.
    const raw = new DatabaseSync(
      join(fixture.directory, "developer-intelligence.sqlite"),
    );
    try {
      raw
        .prepare(
          "DELETE FROM local_state_rows WHERE table_name = 'developer_evidence_by_snapshot_v1'",
        )
        .run();
    } finally {
      raw.close();
    }
    for (const index of [3, 4, 5, 6]) {
      fixture.repository.commitEvidenceGeneration(
        numberedGeneration(index),
        `legacy_${index}`,
        NOW,
      );
    }

    fixture.repository.pruneAndCheckpoint({ vacuum: false });

    assert.deepEqual(
      fixture.repository
        .listSnapshots()
        .map((snapshot) => snapshot.id)
        .sort(),
      ["snapshot_retention_4", "snapshot_retention_5", "snapshot_retention_6"],
    );
    const evidenceIds = fixture.repository
      .listEvidence()
      .map((envelope) => envelope.id);
    assert.equal(
      evidenceIds.includes("evidence_retention_3"),
      false,
      "evidence of a retired snapshot with known membership must be pruned",
    );
    for (const index of [4, 5, 6]) {
      assert.ok(evidenceIds.includes(`evidence_retention_${index}`));
    }
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("shared snapshots remain addressable while current for another grant", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    fixture.repository.upsertGrant(secondGrant(), "create_second_grant");
    fixture.repository.recordPermission(
      secondPermission(),
      "record_second_permission",
    );
    const shared = sharedGrantGeneration(1);
    fixture.repository.commitEvidenceGeneration(
      shared,
      "retention_shared",
      NOW,
    );
    for (const index of [2, 3, 4]) {
      fixture.repository.commitEvidenceGeneration(
        numberedGeneration(index),
        `retention_a_${index}`,
        NOW,
      );
    }
    for (const index of [5, 6]) {
      fixture.repository.commitEvidenceGeneration(
        secondGrantGeneration(index),
        `retention_b_${index}`,
        NOW,
      );
    }

    assert.ok(
      fixture.repository
        .listSnapshots()
        .some((snapshot) => snapshot.id === shared.snapshot.id),
      "a shared snapshot must remain while it is in grant B's retained window",
    );
    assert.deepEqual(
      fixture.repository
        .listEvidenceForSnapshot(shared.snapshot.id)
        .map((envelope) => envelope.resourceGrantId)
        .sort(),
      [secondGrant().id, grant().id],
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});
test("explicit empty membership never falls back to unrelated evidence", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    const first = numberedGeneration(1);
    fixture.repository.commitEvidenceGeneration(
      first,
      "membership_source",
      NOW,
    );
    const component = first.snapshot.components[0]!;
    const emptySnapshot: SnapshotIdentityV1 = {
      ...first.snapshot,
      components: [
        {
          ...component,
          evidenceGeneration: component.evidenceGeneration + 1,
          evidenceRootHash: sha256(stableJson([])),
        },
      ],
      createdAt: "2030-01-20T12:00:00.000Z",
      id: "snapshot_retention_empty",
      manifestHash: sha256(
        stableJson([
          {
            ...component,
            evidenceGeneration: component.evidenceGeneration + 1,
            evidenceRootHash: sha256(stableJson([])),
          },
        ]),
      ),
    };
    fixture.repository.commitEvidenceGeneration(
      { cursors: [], entries: [], snapshot: emptySnapshot },
      "membership_empty",
      NOW,
    );
    assert.deepEqual(
      fixture.repository.listEvidenceForSnapshot(emptySnapshot.id),
      [],
    );
    assert.deepEqual(
      fixture.repository
        .listEvidenceForSnapshot(first.snapshot.id)
        .map((entry) => entry.id),
      ["evidence_retention_1"],
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("malformed snapshot membership fails closed instead of scanning the store", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    const generation = numberedGeneration(1);
    fixture.repository.commitEvidenceGeneration(
      generation,
      "membership_invalid",
      NOW,
    );
    fixture.store.transaction((transaction) => {
      transaction.write({
        payload: {
          contractVersion: DEVELOPER_EVIDENCE_MEMBERSHIP_V1_CONTRACT_VERSION,
          evidenceIds: ["evidence_retention_1", "evidence_retention_1"],
          snapshotId: generation.snapshot.id,
        },
        resourceId: generation.snapshot.id,
        scope,
        sequence: 2,
        table: "developer_evidence_by_snapshot_v1",
      });
    });
    assert.throws(
      () => fixture.repository.listEvidenceForSnapshot(generation.snapshot.id),
      /membership is invalid/u,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("corrupt Summary V2 is unknown rather than a false zero", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    const generation = numberedGeneration(1);
    fixture.repository.commitEvidenceGeneration(
      generation,
      "summary_corrupt",
      NOW,
    );
    fixture.store.transaction((transaction) => {
      transaction.write({
        payload: {
          byGrant: {
            [grant().id]: {
              byFamily: {},
              notFreshByProvider: {},
              revokedAtCapture: false,
              total: 1,
              truncatedByProvider: {},
            },
          },
          capturedAt: generation.snapshot.createdAt,
          contractVersion: DEVELOPER_EVIDENCE_SUMMARY_V2_CONTRACT_VERSION,
          snapshotId: generation.snapshot.id,
          total: 0,
        },
        resourceId: generation.snapshot.id,
        scope,
        sequence: 2,
        table: "developer_evidence_summary_v1",
      });
    });
    assert.equal(
      fixture.repository.summariseSnapshot(generation.snapshot.id),
      undefined,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("the workspace view counts a summarised snapshot without reading it", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    fixture.repository.commitEvidenceGeneration(
      numberedGeneration(1),
      "summary_1",
      NOW,
    );

    // The guarantee that matters is not a timing: it is that rendering a
    // handful of numbers never loads the records behind them. A store large
    // enough to be slow is too large to build in a test, so the read itself
    // is what is asserted.
    let evidenceReads = 0;
    const watched = new Proxy(fixture.repository, {
      get(target, property, receiver) {
        if (
          property === "listEvidence" ||
          property === "listEvidenceForSnapshot"
        ) {
          return (...args: unknown[]) => {
            evidenceReads += 1;
            return (
              Reflect.get(target, property, receiver) as (
                ...inner: unknown[]
              ) => unknown
            ).apply(target, args);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const view = buildDeveloperWorkspaceViewV1(
      watched as typeof fixture.repository,
      scope.workspaceId,
      NOW,
    );

    assert.equal(
      evidenceReads,
      0,
      "a summarised snapshot must not be read to be counted",
    );
    assert.ok(view.changeMap, "the change map must still be produced");
    // The summary is where the count now comes from, so that is what has to
    // be right; which family it lands in is the change map's own mapping.
    assert.equal(
      fixture.repository.summariseSnapshot("snapshot_retention_1")?.total,
      1,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("repeated snapshot commits cap SQLite row growth, purge retired payloads, and truncate WAL", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    // Commit 8 distinct snapshots for the same grant (retention cap is 3 per grant).
    for (let index = 1; index <= 8; index++) {
      fixture.repository.commitEvidenceGeneration(
        numberedGeneration(index),
        `cap_growth_${index}`,
        NOW,
      );
    }

    assert.deepEqual(
      fixture.repository
        .listSnapshots()
        .map((snapshot) => snapshot.id)
        .sort(),
      ["snapshot_retention_6", "snapshot_retention_7", "snapshot_retention_8"],
    );

    // Retired snapshots (1..5) and their unreferenced envelopes/payloads must
    // be physically purged from SQLite rather than accumulating forever.
    for (const retired of [1, 2, 3, 4, 5]) {
      assert.equal(
        fixture.store.list(
          "developer_evidence_snapshots_v1",
          scope,
          `snapshot_retention_${retired}`,
        ).length,
        0,
      );
      assert.equal(
        fixture.store.list(
          "developer_evidence_envelopes_v1",
          scope,
          `evidence_retention_${retired}`,
        ).length,
        0,
      );
      assert.equal(
        fixture.store.list(
          "developer_evidence_payloads_v1",
          scope,
          `payload_retention_${retired}`,
        ).length,
        0,
      );
    }

    // Working evidence index keeps only 1 row (policy-matrix match for "evidence_envelopes").
    assert.equal(
      fixture.store.list(
        "developer_evidence_index_v1",
        scope,
        "evidence_envelopes",
      ).length,
      1,
    );

    // Retained snapshots (6..8) remain fully readable.
    for (const kept of [6, 7, 8]) {
      assert.equal(
        fixture.repository.readEvidence(`evidence_retention_${kept}`, NOW)
          .envelope.id,
        `evidence_retention_${kept}`,
      );
    }

    // WAL is truncated cleanly after bulk retirement.
    const walPath = join(
      fixture.directory,
      "developer-intelligence.sqlite-wal",
    );
    const walBytes = existsSync(walPath) ? statSync(walPath).size : 0;
    assert.equal(walBytes, 0);
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("frequent re-observations of an already-fresh snapshot do not bloat state, summary, membership, or generation rows", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    const base = evidenceGeneration();
    const baseEntry = base.entries[0]!;
    const baseStaleMs = Date.parse(baseEntry.envelope.freshness.staleAfter);

    // Simulate 10 background syncs spaced 15 minutes apart on an unchanged snapshot.
    for (let tick = 0; tick < 10; tick++) {
      const observedAt = new Date(
        NOW.getTime() + tick * 15 * 60 * 1_000,
      ).toISOString();
      const staleAfter = new Date(
        baseStaleMs + tick * 15 * 60 * 1_000,
      ).toISOString();
      const generation: DeveloperEvidenceGenerationV1 = {
        ...base,
        entries: [
          {
            ...baseEntry,
            envelope: {
              ...baseEntry.envelope,
              freshness: {
                ...baseEntry.envelope.freshness,
                observedAt,
                staleAfter,
              },
            },
          },
        ],
      };
      fixture.repository.commitEvidenceGeneration(
        generation,
        `bg_tick_${tick}`,
        new Date(NOW.getTime() + tick * 15 * 60 * 1_000),
      );
    }

    const evidenceId = baseEntry.envelope.id;
    const snapshotId = base.snapshot.id;
    assert.equal(
      fixture.store.list("developer_evidence_state_v1", scope, evidenceId)
        .length,
      1,
    );
    // Sequence stays at 1 because redundant 15-min freshness ticks are skipped.
    assert.equal(
      fixture.store.latestHistory(
        "developer_evidence_state_v1",
        scope,
        evidenceId,
      )?.sequence,
      1,
    );
    assert.equal(
      fixture.store.list("developer_evidence_by_snapshot_v1", scope, snapshotId)
        .length,
      1,
    );
    assert.equal(
      fixture.store.list("developer_evidence_summary_v1", scope, snapshotId)
        .length,
      1,
    );
    assert.ok(
      fixture.store.list("developer_evidence_generations_v1", scope, snapshotId)
        .length <= 4,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("pruneAndCheckpoint purges snapshots of revoked grants, compacts storage, and truncates WAL", () => {
  const fixture = repositoryFixture(scope);
  try {
    seedAuthority(fixture.repository);
    fixture.repository.commitEvidenceGeneration(
      numberedGeneration(1),
      "revoke_prune_1",
      NOW,
    );
    fixture.repository.revokeGrant(
      grant().id,
      NOW.toISOString(),
      "revoke_grant_for_prune",
    );

    const report = fixture.repository.pruneAndCheckpoint({ vacuum: true });
    assert.equal(report.quickCheck, "ok");
    assert.equal(report.vacuumed, true);
    assert.equal(report.walBytesAfter, 0);
    assert.ok(report.prunedSnapshotRows > 0);
    assert.ok(report.prunedEvidenceRows > 0);
    assert.ok(report.prunedPayloadRows > 0);
    assert.deepEqual(fixture.repository.listSnapshots(), []);
    assert.deepEqual(fixture.repository.listEvidence(), []);
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, { force: true, recursive: true });
  }
});

test("storage hygiene filters out .git, node_modules, build artifacts, binaries, and oversized files", () => {
  assert.deepEqual(shouldSkipIndexedFilePathV1(".git/HEAD"), {
    reason: "vcs_dir",
    skip: true,
  });
  assert.deepEqual(shouldSkipIndexedFilePathV1("node_modules/pkg/index.js"), {
    reason: "dependency_dir",
    skip: true,
  });
  assert.deepEqual(shouldSkipIndexedFilePathV1("apps/desktop/dist/main.js"), {
    reason: "build_artifact",
    skip: true,
  });
  assert.deepEqual(shouldSkipIndexedFilePathV1("assets/logo.png"), {
    reason: "binary_file",
    skip: true,
  });
  assert.deepEqual(
    shouldSkipIndexedFilePathV1("src/huge.json", {
      sizeBytes: DEVELOPER_INTELLIGENCE_MAX_INDEXED_FILE_BYTES + 1,
    }),
    {
      reason: "oversized_file",
      skip: true,
    },
  );
  assert.deepEqual(
    shouldSkipIndexedFilePathV1("src/app.ts", { sizeBytes: 2048 }),
    { skip: false },
  );

  const filtered = filterIndexableRepositoryFilesV1(
    [
      { path: "src/a.ts", sizeBytes: 100 },
      { path: "node_modules/x/y.js", sizeBytes: 100 },
      { path: ".git/config", sizeBytes: 50 },
      { path: "dist/bundle.js", sizeBytes: 200 },
      { path: "src/b.ts", sizeBytes: 100 },
      { path: "src/c.ts", sizeBytes: 100 },
    ],
    { maxFiles: 2 },
  );
  assert.deepEqual(
    filtered.kept.map((item) => item.path),
    ["src/a.ts", "src/b.ts"],
  );
  assert.deepEqual(filtered.skipped, [
    { path: "node_modules/x/y.js", reason: "dependency_dir" },
    { path: ".git/config", reason: "vcs_dir" },
    { path: "dist/bundle.js", reason: "build_artifact" },
    { path: "src/c.ts", reason: "file_count_cap" },
  ]);
});

test("pruning large developer-intelligence payloads + vacuumIfBloated measurably shrinks developer-intelligence.sqlite on disk", () => {
  const fixture = repositoryFixture(scope);
  const dbPath = join(fixture.directory, "developer-intelligence.sqlite");
  try {
    seedAuthority(fixture.repository);
    const largeChunk = "code-line-".repeat(8_000); // ~80 KiB per generation
    for (let index = 1; index <= 14; index += 1) {
      const base = numberedGeneration(index);
      const bytes = Buffer.from(`${largeChunk}#${index}`, "utf8");
      const hash = sha256Bytes(bytes);
      const largePayload: DeveloperEvidencePayloadV1 = {
        bytesBase64: bytes.toString("base64"),
        mimeType: "text/plain",
        sha256: hash,
        sizeBytes: bytes.byteLength,
      };
      const entry = base.entries[0]!;
      const component = {
        ...base.snapshot.components[0]!,
        evidenceRootHash: sha256(stableJson([hash])),
      };
      fixture.repository.commitEvidenceGeneration(
        {
          cursors: [],
          entries: [
            {
              envelope: {
                ...entry.envelope,
                hash,
                locator: {
                  ...entry.envelope.locator,
                  contentHash: hash,
                },
                sizeBytes: largePayload.sizeBytes,
              },
              payload: largePayload,
            },
          ],
          snapshot: {
            ...base.snapshot,
            components: [component],
            manifestHash: sha256(stableJson([component])),
          },
        },
        `large_gen_${index}`,
        new Date(NOW.getTime() + index * 60_000),
      );
    }

    // Revoke the grant so pruning retires all remaining large snapshots and payloads.
    fixture.repository.revokeGrant(
      grant().id,
      new Date(NOW.getTime() + 20 * 60_000).toISOString(),
      "revoke_for_vacuum_shrink_test",
    );
    fixture.store.checkpointWal("TRUNCATE");

    // Step 1: Prune without VACUUM — rows are removed, leaving free pages inside the SQLite file.
    const pruneReport = fixture.repository.pruneAndCheckpoint({
      vacuum: false,
    });
    assert.equal(pruneReport.vacuumed, false);
    assert.ok(pruneReport.prunedPayloadRows > 0);

    const freelistBefore = fixture.repository.getFreelistStats();
    const fileSizeBeforeVacuum = statSync(dbPath).size;
    assert.equal(freelistBefore.fileBytes, fileSizeBeforeVacuum);
    assert.ok(
      freelistBefore.freelistCount > 0,
      "Pruning large payloads without VACUUM must leave reclaimable free pages",
    );
    assert.ok(
      freelistBefore.reclaimableBytes > 100_000,
      `Expected >100 KiB reclaimable pages, got ${freelistBefore.reclaimableBytes}`,
    );

    // Step 2: vacuumIfBloated compacts the file on disk and passes quick_check.
    const vacuumReport = fixture.repository.vacuumIfBloated({
      minFileBytes: 128 * 1024,
      minReclaimableBytes: 64 * 1024,
      minReclaimableRatio: 0.25,
    });
    assert.equal(vacuumReport.vacuumed, true);
    assert.equal(vacuumReport.reason, "vacuumed");
    assert.equal(vacuumReport.quickCheck, "ok");
    assert.equal(vacuumReport.walBytesAfter, 0);
    assert.equal(vacuumReport.freelistAfter.freelistCount, 0);

    const fileSizeAfterVacuum = statSync(dbPath).size;
    assert.ok(
      fileSizeAfterVacuum < Math.floor(fileSizeBeforeVacuum * 0.5),
      `Expected developer-intelligence.sqlite to shrink on disk (${fileSizeBeforeVacuum} -> ${fileSizeAfterVacuum})`,
    );
    assert.ok(vacuumReport.reclaimedBytes > 100_000);
  } finally {
    fixture.store.close();
    rmSync(fixture.directory, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});
