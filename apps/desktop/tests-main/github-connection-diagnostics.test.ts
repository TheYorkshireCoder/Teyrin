import assert from "node:assert/strict";
import test from "node:test";

import {
  safeGitHubConnectionDiagnosis,
  safeGitHubIdentifierFingerprint,
  serialiseSafeGitHubConnectionDiagnosis,
  type DeveloperGitHubStateV1,
} from "../src/main/github-connection-diagnostics.js";

const state: DeveloperGitHubStateV1 = {
  account: {
    authType: "oauth_device",
    connectionId: "github_connection_123",
    connectionStatus: "connected",
    credentialExpiresAt: "2026-08-23T12:00:00.000Z",
    credentialKind: "device_access_token",
    displayIdentity: "TheYorkshireCoder",
    providerPrincipalFingerprint: "principal_fingerprint_123",
    state: "signed_in",
  },
  discovery: {
    approvedRepositoryCount: 2,
    checkedAt: "2026-08-22T12:00:00.000Z",
    exposedRepositoryCount: 7,
    installationCount: 1,
    repositoriesPerInstallation: [
      {
        installationFingerprint: "installation_fingerprint_123",
        repositoryCount: 7,
      },
    ],
    readableRepositoryCount: 1,
    state: "ready",
    resetAvailable: false,
  },
  repositories: [
    {
      approved: true,
      available: true,
      connectionId: "github_connection_123",
      defaultBranch: "main",
      displayName: "TheYorkshireCoder/Teyrin",
      evidence: "complete",
      grantId: "grant_teyrin_123",
      lastSuccessfulSyncAt: "2026-08-22T11:55:00.000Z",
      permission: "active",
      private: true,
      projection: "present",
      providerRepositoryId: "987654321",
      readable: true,
      recovery: "none",
    },
  ],
};

test("GitHub diagnosis exposes only stable fingerprints and truthful health facts", () => {
  const diagnosis = safeGitHubConnectionDiagnosis(
    state,
    new Date("2026-08-22T12:05:00.000Z"),
  );

  assert.deepEqual(diagnosis.discovery, state.discovery);
  assert.deepEqual(diagnosis.discovery.repositoriesPerInstallation, [
    {
      installationFingerprint: "installation_fingerprint_123",
      repositoryCount: 7,
    },
  ]);
  assert.equal(diagnosis.discovery.resetAvailable, false);

  assert.equal(diagnosis.account?.authType, "oauth_device");
  assert.equal(diagnosis.account?.credentialKind, "device_access_token");
  assert.equal(
    diagnosis.account?.credentialExpiresAt,
    "2026-08-23T12:00:00.000Z",
  );
  assert.equal(
    diagnosis.account?.connectionFingerprint,
    safeGitHubIdentifierFingerprint("github_connection_123"),
  );
  assert.equal(
    diagnosis.repositories[0]?.grantFingerprint,
    safeGitHubIdentifierFingerprint("grant_teyrin_123"),
  );
  assert.equal(
    diagnosis.repositories[0]?.repositoryFingerprint,
    safeGitHubIdentifierFingerprint("987654321"),
  );
  assert.equal(diagnosis.repositories[0]?.readable, true);
});

test("copied GitHub diagnosis rejects credentials, raw identity, paths, source and provider errors", () => {
  const dummyAccessToken = "gho_" + "super_secret_token";
  const dummyNestedAccessToken = "gho_" + "nested_super_secret_token";
  const dummyRefreshToken = "github_" + "refresh_secret";
  const unsafeState = {
    ...state,
    accessToken: dummyAccessToken,
    localPath: "D:\\private\\Teyrin",
    rawProviderError: "Provider said alex@example.com cannot read source",
    refreshToken: dummyRefreshToken,
    scope: {
      tenantId: "tenant_secret",
      userId: "user_secret",
      workspaceId: "workspace_secret",
    },
    source: "private repository source text",
    account: {
      ...state.account,
      accessToken: dummyNestedAccessToken,
      displayIdentity: "alex@example.com",
      rawLogin: "alex@example.com",
    },
  } as DeveloperGitHubStateV1;

  const serialised = serialiseSafeGitHubConnectionDiagnosis(
    unsafeState,
    new Date("2026-08-22T12:05:00.000Z"),
  );

  for (const forbidden of [
    dummyAccessToken,
    dummyNestedAccessToken,
    dummyRefreshToken,
    "alex@example.com",
    "D:\\private\\Teyrin",
    "private repository source text",
    "tenant_secret",
    "user_secret",
    "workspace_secret",
    "rawProviderError",
    "rawLogin",
    "accessToken",
    "refreshToken",
  ]) {
    assert.equal(serialised.includes(forbidden), false, forbidden);
  }
  assert.equal(serialised.includes("github_connection_123"), false);
  assert.equal(serialised.includes("grant_teyrin_123"), false);
  assert.equal(serialised.includes("987654321"), false);
});

test("GitHub diagnosis fingerprints are deterministic and domain-neutral", () => {
  assert.equal(
    safeGitHubIdentifierFingerprint("same-id"),
    safeGitHubIdentifierFingerprint("same-id"),
  );
  assert.notEqual(
    safeGitHubIdentifierFingerprint("same-id"),
    safeGitHubIdentifierFingerprint("different-id"),
  );
  assert.match(safeGitHubIdentifierFingerprint("same-id"), /^[a-f0-9]{24}$/u);
});
