import assert from "node:assert/strict";
import test from "node:test";
import {
  CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
  type AccountConnectionV2,
  type ConnectorManifestV2,
  type ResourceGrantV2,
} from "@teyrin/contracts";
import {
  assertConnectionMatchesManifestV2,
  assertGenerationMatchesGrantV2,
  connectorErrorV2,
  deriveConnectorLifecycleV2,
} from "./index.js";

const NOW = "2026-08-20T12:00:00.000Z";
const HASH = "a".repeat(64);

const manifest: ConnectorManifestV2 = {
  authModes: ["oauth_device"],
  contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
  dataClasses: ["repository_content"],
  deniedCapabilities: [
    "arbitrary.command",
    "secret.read",
    "github.branch.write",
    "github.comment.write",
    "github.merge",
    "github.push",
    "github.workflow.dispatch",
  ],
  id: "manifest_github_v2",
  limits: {
    maxAttempts: 2,
    maxItemsPerRequest: 1_000,
    maxResponseBytes: 8_000_000,
    timeoutMs: 30_000,
  },
  manifestHash: HASH,
  normalizerVersion: "github_normalizer_v2",
  provider: "github",
  readMethods: ["github.repository.snapshot"],
  resourceKinds: ["github.repository"],
  retryPolicy: {
    baseDelayMs: 500,
    maxAttempts: 2,
    retryableErrors: ["unavailable", "rate_limited"],
  },
  reviewedAt: NOW,
  transport: "official_sdk",
};

const connection: AccountConnectionV2 = {
  authMode: "oauth_device",
  checkedAt: NOW,
  connectedAt: NOW,
  contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
  createdAt: NOW,
  displayIdentity: "TheYorkshireCoder",
  id: "conn_github",
  manifestHash: HASH,
  manifestId: manifest.id,
  principal: { tenantId: "tenant_local", userId: "user_local" },
  provider: "github",
  status: "connected",
};

test("lifecycle never calls authentication alone ready", () => {
  const base = {
    activeGrantCount: 0,
    authInProgress: false,
    available: true,
    connectionStatus: "connected" as const,
    eligibleCompleteGenerationCount: 0,
    freshness: "unknown" as const,
    selectingResources: false,
    syncInProgress: false,
  };
  assert.equal(deriveConnectorLifecycleV2(base), "connected_no_resources");
  assert.equal(
    deriveConnectorLifecycleV2({ ...base, selectingResources: true }),
    "selecting_resources",
  );
  assert.equal(
    deriveConnectorLifecycleV2({
      ...base,
      activeGrantCount: 1,
      syncInProgress: true,
    }),
    "syncing",
  );
  assert.equal(
    deriveConnectorLifecycleV2({
      ...base,
      activeGrantCount: 1,
      eligibleCompleteGenerationCount: 1,
      freshness: "current",
    }),
    "ready",
  );
  assert.equal(
    deriveConnectorLifecycleV2({
      ...base,
      activeGrantCount: 1,
      eligibleCompleteGenerationCount: 1,
      freshness: "stale",
    }),
    "stale",
  );
});

test("safe error projection never accepts or copies a raw provider message", () => {
  const projected = connectorErrorV2({
    code: "permission_denied",
    correlationId: "provider_request_1",
  });
  assert.equal(projected.recoveryAction, "contact_admin");
  assert.equal(
    projected.safeMessage,
    "The provider denied access to this resource.",
  );
  assert.equal(JSON.stringify(projected).includes("token"), false);
});

test("connection and manifest lineage is exact", () => {
  assert.doesNotThrow(() =>
    assertConnectionMatchesManifestV2(connection, manifest),
  );
  assert.throws(
    () =>
      assertConnectionMatchesManifestV2(
        { ...connection, manifestHash: "b".repeat(64) },
        manifest,
      ),
    /does not match/,
  );
});

test("generation lineage cannot cross a workspace grant", () => {
  const grant: ResourceGrantV2 = {
    capabilityMethods: ["github.repository.snapshot"],
    checkedAt: NOW,
    classificationCeiling: "confidential",
    connectionId: connection.id,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    displayName: "Teyrin",
    grantedAt: NOW,
    id: "grant_repo_1",
    provider: "github",
    providerResourceId: "987654",
    resourceKind: "github.repository",
    scope: {
      tenantId: "tenant_local",
      userId: "user_local",
      workspaceId: "workspace_a",
    },
    status: "active",
  };
  const generation = {
    completedAt: NOW,
    componentIds: ["component_source"],
    connectionId: connection.id,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    generation: 1,
    grantId: grant.id,
    id: "generation_1",
    omissions: [],
    scope: { ...grant.scope, workspaceId: "workspace_b" },
    snapshotId: "snapshot_1",
    startedAt: NOW,
    status: "complete" as const,
  };
  assert.throws(
    () => assertGenerationMatchesGrantV2(generation, grant),
    /lineage does not match/,
  );
});
