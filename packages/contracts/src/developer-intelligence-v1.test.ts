import assert from "node:assert/strict";
import test from "node:test";

import {
  DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1,
  DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  assertConnectionCapabilityManifestV1,
  assertConnectionProfileV1,
  assertConnectorPermissionSnapshotV1,
  assertDeveloperConnectorHealthV1,
  assertDeveloperConnectorSyncCursorV1,
  assertResourceGrantAgainstManifestV1,
  assertResourceGrantV1,
  githubConnectionMayAttemptDiscoveryV1,
  githubConnectionMayBeReauthorisedV1,
  githubConnectionMayResolveReadAuthorityV1,
  type ConnectionCapabilityManifestV1,
  type ConnectionProfileV1,
  type ConnectorPermissionSnapshotV1,
  type ResourceGrantV1,
} from "./developer-connection-v1.js";
import {
  DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
  assertEvidenceEnvelopeV1,
  assertEvidenceGraphEdgeV1,
  assertEvidenceGraphNodeV1,
  assertEvidenceRetrievalEligibilityV1,
  assertSnapshotIdentityV1,
  type EvidenceEnvelopeV1,
  type SnapshotIdentityV1,
} from "./developer-evidence-v1.js";
import {
  DEVELOPER_WORKSPACE_V1_CONTRACT_VERSION,
  assertDeveloperWorkspaceViewV1,
} from "./developer-workspace-v1.js";
import {
  REPOSITORY_INDEX_V1_CONTRACT_VERSION,
  REPOSITORY_INDEX_V1_RECIPE,
  assertRepositoryIndexRequestV1,
  assertRepositoryIndexResultV1,
} from "./repository-index-v1.js";

const NOW = "2026-08-14T10:00:00.000Z";
const LATER = "2026-08-14T11:00:00.000Z";
const scope = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
} as const;
const accountScope = {
  ...scope,
  workspaceId: DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1,
} as const;

test("accepts the fixed no-egress repository index contract and rejects authority fields", () => {
  const request = {
    contractVersion: REPOSITORY_INDEX_V1_CONTRACT_VERSION,
    createdAt: NOW,
    egress: "none",
    files: [
      {
        contentBase64: "YQ==",
        evidenceId: "evidence_file_1",
        locatorHash: "1".repeat(64),
        mode: "100644",
        path: "src/index.ts",
        sha256: "2".repeat(64),
        sizeBytes: 1,
        type: "blob",
      },
    ],
    limits: {
      maximumChunkBytes: 1_024,
      maximumChunks: 100,
      maximumFiles: 100,
      maximumInputBytes: 1_000_000,
      maximumSymbols: 100,
      timeoutMs: 5_000,
    },
    recipe: REPOSITORY_INDEX_V1_RECIPE,
    scope,
    snapshotId: "snapshot_index_1",
  } as const;
  assert.doesNotThrow(() => assertRepositoryIndexRequestV1(request));
  assert.throws(
    () =>
      assertRepositoryIndexRequestV1({
        ...request,
        command: "npm test",
      }),
    /must not contain command/,
  );
  assert.throws(
    () => assertRepositoryIndexRequestV1({ ...request, egress: "general" }),
    /egress are fixed/,
  );

  const result = {
    chunks: [],
    contractVersion: REPOSITORY_INDEX_V1_CONTRACT_VERSION,
    createdAt: NOW,
    edges: [],
    files: [
      {
        evidenceId: "evidence_file_1",
        language: "typescript",
        locatorHash: "1".repeat(64),
        metadataOnly: false,
        path: "src/index.ts",
        sha256: "2".repeat(64),
        sizeBytes: 1,
      },
    ],
    inputManifestHash: "3".repeat(64),
    manifestHash: "4".repeat(64),
    nodes: [],
    recipe: REPOSITORY_INDEX_V1_RECIPE,
    scope,
    snapshotId: "snapshot_index_1",
    symbols: [],
    truncated: false,
    warnings: [],
    workerVersion: "1.0.0",
  } as const;
  assert.doesNotThrow(() => assertRepositoryIndexResultV1(result));
});

const manifest: ConnectionCapabilityManifestV1 = {
  allowedMethods: [
    "github.repository.snapshot",
    "github.pull_request.snapshot",
    "github.checks.read",
  ],
  contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  dataClasses: ["repository_content", "verification_metadata"],
  deniedCapabilities: [
    "arbitrary.command",
    "github.branch.write",
    "github.comment.write",
    "github.merge",
    "github.push",
    "github.workflow.dispatch",
    "secret.read",
  ],
  id: "manifest_github_read_v1",
  limits: {
    maxItemsPerRequest: 1_000,
    maxResponseBytes: 8_000_000,
    timeoutMs: 30_000,
  },
  manifestHash: "a".repeat(64),
  provider: "github",
  resourceKinds: ["github_repository"],
  reviewedAt: NOW,
};

const profile: ConnectionProfileV1 = {
  authType: "oauth_device",
  capabilityManifestHash: manifest.manifestHash,
  capabilityManifestId: manifest.id,
  checkedAt: NOW,
  connectedAt: NOW,
  contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  createdAt: NOW,
  displayIdentity: "TheYorkshireCoder",
  id: "conn_github_founder",
  provider: "github",
  scope: accountScope,
  status: "connected",
};

const grant: ResourceGrantV1 = {
  capabilityMethods: manifest.allowedMethods,
  checkedAt: NOW,
  classificationCeiling: "confidential",
  connectionId: profile.id,
  contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  displayName: "TheYorkshireCoder/Teyrin",
  grantedAt: NOW,
  id: "grant_github_teyrin",
  provider: "github",
  providerResourceId: "R_kgDOExample",
  resourceKind: "github_repository",
  scope,
  selectors: [{ kind: "branch", value: "main" }],
  status: "active",
};

const permission: ConnectorPermissionSnapshotV1 = {
  checkedAt: NOW,
  connectionId: profile.id,
  contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  expiresAt: LATER,
  hash: "b".repeat(64),
  providerPermissions: ["contents:read", "pull_requests:read"],
  providerPrincipalId: "user_123",
  resourceGrantId: grant.id,
  status: "active",
};

const snapshot: SnapshotIdentityV1 = {
  components: [
    {
      connectionId: profile.id,
      evidenceGeneration: 1,
      evidenceRootHash: "c".repeat(64),
      provider: "github",
      providerResourceVersion: "2573636af89c35a523c230bb3f4cd451573a63c5",
      resourceGrantId: grant.id,
    },
  ],
  contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
  createdAt: NOW,
  id: "snapshot_teyrin_main",
  manifestHash: "d".repeat(64),
  scope,
  status: "complete",
};

const envelope: EvidenceEnvelopeV1 = {
  classification: "internal",
  connectionId: profile.id,
  contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
  createdAt: NOW,
  freshness: {
    generation: 1,
    observedAt: NOW,
    providerModifiedAt: NOW,
    staleAfter: LATER,
    state: "fresh",
  },
  hash: "e".repeat(64),
  id: "evidence_adr_0032",
  kind: "file",
  locator: {
    contentHash: "e".repeat(64),
    provider: "github",
    providerObjectId:
      "docs/adr/0032-bounded-development-connections-and-evidence.md",
    providerVersion: "blob_sha_1",
    resourceGrantId: grant.id,
    snapshotId: snapshot.id,
  },
  mimeType: "text/markdown",
  payloadRef: "payload_adr_0032",
  permissionSnapshot: permission,
  provider: "github",
  redactions: [],
  resourceGrantId: grant.id,
  scope,
  sizeBytes: 8_192,
  sourceTrust: "external_untrusted",
  truncation: { truncated: false },
};

test("accepts a closed read-only manifest, profile, resource grant and cursor", () => {
  assert.doesNotThrow(() => assertConnectionCapabilityManifestV1(manifest));
  assert.doesNotThrow(() => assertConnectionProfileV1(profile));
  assert.doesNotThrow(() => assertResourceGrantV1(grant));
  assert.doesNotThrow(() => assertConnectorPermissionSnapshotV1(permission));
  assert.doesNotThrow(() =>
    assertResourceGrantAgainstManifestV1(grant, profile, manifest, scope),
  );
  assert.doesNotThrow(() =>
    assertDeveloperConnectorHealthV1({
      checkedAt: NOW,
      connectionId: profile.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      lastSuccessfulSyncAt: NOW,
      status: "connected",
    }),
  );
  assert.doesNotThrow(() =>
    assertDeveloperConnectorSyncCursorV1({
      connectionId: profile.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      cursorRef: "cursor_github_teyrin",
      generation: 1,
      id: "sync_github_teyrin",
      resourceGrantId: grant.id,
      scope,
      snapshotId: snapshot.id,
      updatedAt: NOW,
    }),
  );
});

test("rejects unknown, write-capable and provider-mismatched methods", () => {
  assert.throws(
    () =>
      assertConnectionCapabilityManifestV1({
        ...manifest,
        allowedMethods: [...manifest.allowedMethods, "github.comment.write"],
      }),
    /unsupported/u,
  );
  assert.throws(
    () =>
      assertConnectionCapabilityManifestV1({
        ...manifest,
        allowedMethods: ["supabase.schema.snapshot"],
      }),
    /does not match/u,
  );
  assert.throws(
    () =>
      assertResourceGrantV1({
        ...grant,
        selectors: [{ kind: "path", value: "docs/../secrets" }],
      }),
    /not canonical/u,
  );
  assert.throws(
    () =>
      assertConnectionCapabilityManifestV1({
        ...manifest,
        deniedCapabilities: manifest.deniedCapabilities.filter(
          (capability) => capability !== "github.push",
        ),
      }),
    /explicitly deny github\.push/u,
  );
});

test("GitHub lifecycle policy allows repairable states and hard-denies revoked state", () => {
  for (const status of [
    "connected",
    "degraded",
    "needs_reauthorisation",
    "rate_limited",
  ] as const) {
    assert.equal(githubConnectionMayAttemptDiscoveryV1(status), true);
    assert.equal(githubConnectionMayResolveReadAuthorityV1(status), true);
    assert.equal(githubConnectionMayBeReauthorisedV1(status), true);
  }
  for (const status of ["not_configured", "revoked"] as const) {
    assert.equal(githubConnectionMayAttemptDiscoveryV1(status), false);
    assert.equal(githubConnectionMayResolveReadAuthorityV1(status), false);
    assert.equal(githubConnectionMayBeReauthorisedV1(status), false);
  }
});

test("GitHub provider principal is backward-readable and numeric when present", () => {
  assert.doesNotThrow(() => assertConnectionProfileV1(profile));
  assert.doesNotThrow(() =>
    assertConnectionProfileV1({ ...profile, providerPrincipalId: "44" }),
  );
  assert.throws(
    () =>
      assertConnectionProfileV1({
        ...profile,
        providerPrincipalId: "TheYorkshireCoder",
      }),
    /positive decimal id/u,
  );
});

test("public connection contracts reject credentials and unsafe auth combinations", () => {
  assert.throws(
    () => assertConnectionProfileV1({ ...profile, token: "ghp_secret" }),
    /must not contain token/u,
  );
  assert.throws(
    () => assertConnectionProfileV1({ ...profile, authType: "api_token" }),
    /does not match provider/u,
  );
  assert.throws(
    () =>
      assertConnectionProfileV1({
        ...profile,
        scope: { ...scope, workspaceId: "../workspace" },
      }),
    /safe identifier/u,
  );
});

test("grant lineage cannot exceed the manifest or authenticated workspace", () => {
  assert.throws(
    () =>
      assertResourceGrantAgainstManifestV1(
        grant,
        { ...profile, scope },
        manifest,
        scope,
      ),
    /authenticated account scope/u,
  );
  assert.throws(
    () =>
      assertResourceGrantAgainstManifestV1(
        grant,
        {
          ...profile,
          scope: { ...accountScope, userId: "another_user" },
        },
        manifest,
        scope,
      ),
    /authenticated account scope/u,
  );
  assert.throws(
    () =>
      assertResourceGrantAgainstManifestV1(
        {
          ...grant,
          capabilityMethods: ["github.security.read"],
        },
        profile,
        manifest,
        scope,
      ),
    /exceeds/u,
  );
  assert.throws(
    () =>
      assertResourceGrantAgainstManifestV1(grant, profile, manifest, {
        ...scope,
        workspaceId: "workspace_2",
      }),
    /authenticated scope/u,
  );
  assert.throws(
    () =>
      assertResourceGrantV1({
        ...grant,
        provider: "supabase",
      }),
    /does not match/u,
  );
});

test("accepts immutable evidence, snapshot and typed graph records", () => {
  assert.doesNotThrow(() => assertEvidenceEnvelopeV1(envelope));
  assert.doesNotThrow(() => assertSnapshotIdentityV1(snapshot));
  assert.doesNotThrow(() =>
    assertEvidenceGraphNodeV1({
      anchors: [{ evidenceId: envelope.id, locatorHash: "f".repeat(64) }],
      confidence: 100,
      contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
      createdAt: NOW,
      family: "intent",
      id: "node_adr_0032",
      kind: "requirement",
      label: "ADR-0032",
      scope,
      snapshotId: snapshot.id,
    }),
  );
  assert.doesNotThrow(() =>
    assertEvidenceGraphEdgeV1({
      anchors: [{ evidenceId: envelope.id, locatorHash: "f".repeat(64) }],
      confidence: 95,
      contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
      createdAt: NOW,
      fromNodeId: "node_requirement",
      id: "edge_governed_by",
      scope,
      snapshotId: snapshot.id,
      toNodeId: "node_adr_0032",
      type: "governed_by",
    }),
  );
});

test("evidence lineage, truncation and graph relationships fail closed", () => {
  assert.throws(
    () =>
      assertEvidenceEnvelopeV1({
        ...envelope,
        locator: { ...envelope.locator, contentHash: "0".repeat(64) },
      }),
    /lineage/u,
  );
  assert.throws(
    () =>
      assertEvidenceEnvelopeV1({
        ...envelope,
        truncation: { truncated: true },
      }),
    /requires a reason/u,
  );
  assert.throws(
    () =>
      assertEvidenceGraphEdgeV1({
        anchors: [{ evidenceId: envelope.id, locatorHash: "f".repeat(64) }],
        confidence: 50,
        contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
        createdAt: NOW,
        fromNodeId: "node_same",
        id: "edge_same",
        scope,
        snapshotId: snapshot.id,
        toNodeId: "node_same",
        type: "depends_on",
      }),
    /same node/u,
  );
  assert.throws(
    () =>
      assertEvidenceEnvelopeV1({
        ...envelope,
        sourceTrust: "deterministic_verified",
      }),
    /verification record/u,
  );
});

test("retrieval rechecks current scope, grant, permission, freshness and classification", () => {
  assert.doesNotThrow(() =>
    assertEvidenceRetrievalEligibilityV1(
      envelope,
      profile,
      grant,
      scope,
      new Date("2026-08-14T10:30:00.000Z"),
    ),
  );
  for (const status of [
    "degraded",
    "needs_reauthorisation",
    "rate_limited",
  ] as const) {
    assert.doesNotThrow(() =>
      assertEvidenceRetrievalEligibilityV1(
        envelope,
        { ...profile, status },
        grant,
        scope,
        new Date("2026-08-14T10:30:00.000Z"),
      ),
    );
  }
  assert.throws(
    () =>
      assertEvidenceRetrievalEligibilityV1(
        envelope,
        { ...profile, scope },
        grant,
        scope,
        new Date("2026-08-14T10:30:00.000Z"),
      ),
    /authenticated account scope/u,
  );
  assert.throws(
    () =>
      assertEvidenceRetrievalEligibilityV1(
        envelope,
        profile,
        { ...grant, status: "revoked", revokedAt: NOW },
        scope,
        new Date("2026-08-14T10:30:00.000Z"),
      ),
    /ineligible/u,
  );
  assert.throws(
    () =>
      assertEvidenceRetrievalEligibilityV1(
        envelope,
        profile,
        grant,
        { ...scope, workspaceId: "workspace_2" },
        new Date("2026-08-14T10:30:00.000Z"),
      ),
    /authenticated scope/u,
  );
  assert.throws(
    () =>
      assertEvidenceRetrievalEligibilityV1(
        envelope,
        profile,
        grant,
        scope,
        new Date(LATER),
      ),
    /stale/u,
  );
  assert.throws(
    () =>
      assertEvidenceRetrievalEligibilityV1(
        { ...envelope, classification: "restricted" },
        profile,
        grant,
        scope,
        new Date("2026-08-14T10:30:00.000Z"),
      ),
    /classification ceiling/u,
  );
});

test("snapshot identities reject duplicate resource components and extra authority", () => {
  assert.throws(
    () =>
      assertSnapshotIdentityV1({
        ...snapshot,
        components: [...snapshot.components, snapshot.components[0]],
      }),
    /unique/u,
  );
  assert.throws(
    () => assertEvidenceEnvelopeV1({ ...envelope, providerToken: "secret" }),
    /must not contain providerToken/u,
  );
});

test("runtime text bounds reject whitespace-padded provider metadata", () => {
  assert.throws(
    () =>
      assertConnectionProfileV1({
        ...profile,
        displayIdentity: `${" ".repeat(240)}x`,
      }),
    /bounded limit/u,
  );
  assert.throws(
    () =>
      assertEvidenceGraphNodeV1({
        anchors: [{ evidenceId: envelope.id, locatorHash: "f".repeat(64) }],
        confidence: 50,
        contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
        createdAt: NOW,
        family: "code",
        id: "node_padded_label",
        kind: "repository",
        label: `${" ".repeat(500)}x`,
        scope,
        snapshotId: snapshot.id,
      }),
    /bounded limit/u,
  );
});

test("developer workspace projection rejects nested provider authority drift", () => {
  const view = {
    changeMap: { edges: [], nodes: [], omissions: [] },
    connections: [
      {
        checkedAt: NOW,
        displayIdentity: "TheYorkshireCoder",
        id: "connection_safe_view",
        provider: "github",
        resources: [],
        status: "connected",
      },
    ],
    contractVersion: DEVELOPER_WORKSPACE_V1_CONTRACT_VERSION,
    generatedAt: NOW,
    snapshots: [],
    workspaceId: scope.workspaceId,
  };
  assert.doesNotThrow(() => assertDeveloperWorkspaceViewV1(view));
  assert.throws(
    () =>
      assertDeveloperWorkspaceViewV1({
        ...view,
        connections: [{ ...view.connections[0], provider: "arbitrary" }],
      }),
    /provider is unsupported/u,
  );
  assert.throws(
    () =>
      assertDeveloperWorkspaceViewV1({
        ...view,
        connections: [
          {
            ...view.connections[0],
            resources: [{ providerPayload: "must-never-cross" }],
          },
        ],
      }),
    /Connection resource must not contain providerPayload/u,
  );
});
