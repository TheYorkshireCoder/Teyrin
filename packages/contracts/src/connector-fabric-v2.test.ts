import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
  assertAccountConnectionV2,
  assertConnectRequestV2,
  assertConnectorErrorV2,
  assertConnectorHealthV2,
  assertConnectorManifestV2,
  assertEvidenceGenerationV2,
  assertGrantResourceRequestV2,
  assertOpenSourceResultV2,
  assertResourceGrantV2,
  assertResourceOptionV2,
  assertRevokeRequestV2,
  assertSyncResourceRequestV2,
  type ConnectorManifestV2,
} from "./connector-fabric-v2.js";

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

test("Connector Fabric v2 validates strict source-controlled manifests", () => {
  assert.doesNotThrow(() => assertConnectorManifestV2(manifest));
  assert.throws(
    () =>
      assertConnectorManifestV2({
        ...manifest,
        providerUrl: "https://evil.invalid",
      }),
    /must not contain providerUrl/,
  );
  assert.throws(
    () =>
      assertConnectorManifestV2({
        ...manifest,
        readMethods: ["microsoft.files.read"],
      }),
    /provider namespace/,
  );
  assert.throws(
    () =>
      assertConnectorManifestV2({
        ...manifest,
        deniedCapabilities: ["arbitrary.command", "secret.read"],
      }),
    /must deny github.branch.write/,
  );
});

test("scope, credentials, URLs and raw methods cannot enter adapter requests", () => {
  const connect = {
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    idempotencyKey: "idem_connect",
    requestId: "request_connect",
  };
  assert.doesNotThrow(() => assertConnectRequestV2(connect));
  for (const forbidden of [
    { scope: { tenantId: "t", userId: "u", workspaceId: "w" } },
    { credential: "secret" },
    { providerUrl: "https://evil.invalid" },
    { method: "github.push" },
    { toolName: "arbitrary_tool" },
  ]) {
    assert.throws(
      () => assertConnectRequestV2({ ...connect, ...forbidden }),
      /must not contain/,
    );
  }

  assert.doesNotThrow(() =>
    assertGrantResourceRequestV2({
      classificationCeiling: "confidential",
      connectionId: "conn_github",
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      idempotencyKey: "idem_grant",
      requestId: "request_grant",
      resourceOptionId: "option_repo_1",
    }),
  );
  assert.doesNotThrow(() =>
    assertSyncResourceRequestV2({
      connectionId: "conn_github",
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      grantId: "grant_repo_1",
      idempotencyKey: "idem_sync",
      requestId: "request_sync",
    }),
  );
});

test("account, options and grants keep principal/workspace authority distinct", () => {
  assert.doesNotThrow(() =>
    assertAccountConnectionV2({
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
    }),
  );
  assert.doesNotThrow(() =>
    assertResourceOptionV2({
      connectionId: "conn_github",
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      displayName: "Teyrin",
      id: "option_repo_1",
      provider: "github",
      resourceKind: "github.repository",
      selectable: true,
    }),
  );
  assert.doesNotThrow(() =>
    assertResourceGrantV2({
      capabilityMethods: ["github.repository.snapshot"],
      checkedAt: NOW,
      classificationCeiling: "confidential",
      connectionId: "conn_github",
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
        workspaceId: "workspace_personal",
      },
      status: "active",
    }),
  );
});

test("evidence generations tell the truth about bounded omissions", () => {
  const generation = {
    completedAt: NOW,
    componentIds: ["component_source"],
    connectionId: "conn_github",
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    generation: 1,
    grantId: "grant_repo_1",
    id: "generation_1",
    omissions: [],
    scope: {
      tenantId: "tenant_local",
      userId: "user_local",
      workspaceId: "workspace_personal",
    },
    snapshotId: "snapshot_1",
    startedAt: NOW,
    status: "complete",
  } as const;
  assert.doesNotThrow(() => assertEvidenceGenerationV2(generation));
  assert.throws(
    () =>
      assertEvidenceGenerationV2({
        ...generation,
        omissions: [
          {
            code: "provider_unavailable",
            component: "checks",
            safeMessage: "Checks were unavailable.",
          },
        ],
      }),
    /cannot contain omissions/,
  );
  assert.doesNotThrow(() =>
    assertEvidenceGenerationV2({
      ...generation,
      omissions: [
        {
          code: "provider_unavailable",
          component: "checks",
          safeMessage: "Checks were unavailable.",
        },
      ],
      status: "complete_with_omissions",
    }),
  );
});

test("health and errors are strict safe projections", () => {
  const error = {
    code: "rate_limited",
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    correlationId: "github_request_1",
    recoveryAction: "wait",
    retryAt: "2026-08-20T12:05:00.000Z",
    safeMessage: "GitHub asked Teyrin to wait before retrying.",
  } as const;
  assert.doesNotThrow(() => assertConnectorErrorV2(error));
  assert.throws(
    () => assertConnectorErrorV2({ ...error, rawCause: "token ghp_secret" }),
    /must not contain rawCause/,
  );
  assert.throws(
    () =>
      assertConnectorHealthV2({
        checkedAt: NOW,
        connectionId: "conn_github",
        contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
        lifecycle: "ready",
        provider: "github",
        resourceCount: 0,
      }),
    /requires an active resource/,
  );
});

test("source opening accepts only bounded excerpts or safe HTTPS links", () => {
  assert.doesNotThrow(() =>
    assertOpenSourceResultV2({
      classification: "confidential",
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      displayTitle: "src/index.ts",
      excerpt: "export const safe = true;",
      lineEnd: 1,
      lineStart: 1,
      locatorId: "locator_1",
    }),
  );
  assert.throws(
    () =>
      assertOpenSourceResultV2({
        classification: "internal",
        contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
        displayTitle: "Unsafe",
        locatorId: "locator_2",
        safeUrl: "http://localhost:3000/secret",
      }),
    /safe HTTPS/,
  );
});

test("revocation distinguishes account disconnect from one workspace grant", () => {
  const base = {
    connectionId: "conn_github",
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    requestId: "request_revoke",
  } as const;
  assert.doesNotThrow(() =>
    assertRevokeRequestV2({
      ...base,
      grantId: "grant_repo_1",
      target: "grant",
    }),
  );
  assert.doesNotThrow(() =>
    assertRevokeRequestV2({ ...base, target: "account" }),
  );
  assert.throws(
    () => assertRevokeRequestV2({ ...base, target: "grant" }),
    /requires grantId/,
  );
  assert.throws(
    () =>
      assertRevokeRequestV2({
        ...base,
        grantId: "grant_repo_1",
        target: "account",
      }),
    /cannot contain grantId/,
  );
});

test("published Connector Fabric schema keeps every record strict", () => {
  const schema = JSON.parse(
    readFileSync(
      new URL("../schemas/connector-fabric-v2.schema.json", import.meta.url),
      "utf8",
    ),
  ) as {
    readonly $defs: Readonly<
      Record<
        string,
        { readonly type?: string; readonly additionalProperties?: boolean }
      >
    >;
  };
  for (const [name, definition] of Object.entries(schema.$defs)) {
    if (definition.type === "object") {
      assert.equal(
        definition.additionalProperties,
        false,
        `${name} must reject additional properties`,
      );
    }
  }
});
