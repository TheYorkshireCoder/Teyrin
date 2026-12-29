import assert from "node:assert/strict";
import test from "node:test";

import { DeveloperDesktopRuntime } from "../src/main/developer-runtime.js";

const scope = {
  tenantId: "tenant_github_state",
  userId: "user_github_state",
  workspaceId: "workspace_github_state",
} as const;

function connection() {
  const checkedAt = new Date().toISOString();
  return {
    authType: "oauth_device",
    capabilityManifestHash: "a".repeat(64),
    capabilityManifestId: "manifest_github_state",
    checkedAt,
    connectedAt: checkedAt,
    contractVersion: "developer_connection_v1",
    createdAt: checkedAt,
    displayIdentity: "octocat",
    id: "connection_github_state",
    provider: "github",
    providerPrincipalId: "1234567",
    scope,
    status: "connected",
  } as const;
}

function grant() {
  const checkedAt = new Date().toISOString();
  return {
    capabilityMethods: ["github.repository.snapshot"],
    checkedAt,
    classificationCeiling: "confidential",
    connectionId: connection().id,
    contractVersion: "developer_connection_v1",
    displayName: "TheYorkshireCoder/FieldRadar",
    grantedAt: checkedAt,
    id: "grant_github_state",
    provider: "github",
    providerResourceId: "repo_1",
    resourceKind: "github_repository",
    scope,
    selectors: [],
    status: "active",
  } as const;
}

function cache(stale: boolean) {
  const checkedAt = new Date().toISOString();
  return {
    checkedAt,
    connectionId: connection().id,
    contractVersion: "2026-09-02.1",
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
    staleAt: new Date(
      Date.now() + (stale ? -1_000 : 60 * 60 * 1_000),
    ).toISOString(),
  } as const;
}

function runtimeFixture(options: {
  readonly cache: ReturnType<typeof cache>;
  readonly describeAccess: () => Promise<unknown>;
  readonly listRepositories: () => Promise<readonly unknown[]>;
}) {
  let savedCache = options.cache;
  const profile = connection();
  const repository = {
    accountHealth: () => undefined,
    getGitHubDiscoveryCache: () => savedCache,
    grantHealth: () => undefined,
    legacyGitHubPrincipalProof: () => ({ providerPrincipalId: "1234567" }),
    listConnections: () => [profile],
    listGrants: () => [grant()],
    listSnapshots: () => [],
    recordAccountHealth: (value: unknown) => value,
    resolveReadAuthority: () => ({ grant: grant() }),
    saveGitHubDiscoveryCache: (value: typeof savedCache) => {
      savedCache = value;
      return value;
    },
    summariseSnapshot: () => undefined,
  };
  const RuntimeConstructor = DeveloperDesktopRuntime as unknown as new (
    dependencies: unknown,
  ) => DeveloperDesktopRuntime;
  const runtime = new RuntimeConstructor({
    buildView: () => ({}),
    cloudflareConnector: {},
    cloudflareRuntime: {},
    connectorManifests: [],
    custody: {
      cloudflare: {},
      github: {
        accountCredentialMetadata: async () => undefined,
        hasWorkspaceProjection: async () => false,
      },
      notion: {},
      sentry: {},
      supabase: {},
    },
    githubConnectionMayAttemptDiscovery: (status: string) =>
      status === "connected",
    githubConnectionMayResolveReadAuthority: (status: string) =>
      status === "connected",
    githubConnector: {
      describeAccess: options.describeAccess,
    },
    githubRuntime: {
      listRepositories: options.listRepositories,
    },
    notionConnector: {},
    notionRuntime: {},
    projectConnectorState: () => ({ accounts: [], grants: [], health: [] }),
    repository,
    scope,
    sentryConnector: {},
    sentryRuntime: {},
    store: { close: () => undefined },
    supabaseConnector: {},
    supabaseRuntime: {},
  });
  return { repository, runtime };
}

test("getState returns cached GitHub state without live discovery", async () => {
  let liveCalls = 0;
  const fixture = runtimeFixture({
    cache: cache(false),
    describeAccess: async () => {
      liveCalls += 1;
      throw new Error("live discovery must not run from getState");
    },
    listRepositories: async () => {
      liveCalls += 1;
      throw new Error("live discovery must not run from getState");
    },
  });
  try {
    const beganAt = performance.now();
    const states = await Promise.all(
      Array.from({ length: 10 }, () => fixture.runtime.getState()),
    );
    const elapsed = performance.now() - beganAt;
    assert.equal(liveCalls, 0);
    assert.equal(states.length, 10);
    assert.equal(
      states[0]?.githubRepositories[0]?.fullName,
      "TheYorkshireCoder/FieldRadar",
    );
    assert.equal(states[0]?.github.discovery.stale, false);
    assert.ok(elapsed < 1_500, `cached state took ${elapsed.toFixed(1)}ms`);
  } finally {
    fixture.runtime.close();
  }
});

test("stale GitHub state starts one coalesced background refresh", async () => {
  let accessCalls = 0;
  let listCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let refreshComplete!: () => void;
  const refreshDone = new Promise<void>((resolve) => {
    refreshComplete = resolve;
  });
  const fixture = runtimeFixture({
    cache: cache(true),
    describeAccess: async () => {
      accessCalls += 1;
      await gate;
      return {
        installations: 1,
        repositories: 1,
        repositoriesPerInstallation: [
          { installationId: "installation_1", repositoryCount: 1 },
        ],
      };
    },
    listRepositories: async () => {
      listCalls += 1;
      return [
        {
          defaultBranch: "main",
          fullName: "TheYorkshireCoder/FieldRadar",
          isPrivate: true,
          providerRepositoryId: "repo_1",
        },
      ];
    },
  });
  const originalSave = fixture.repository.saveGitHubDiscoveryCache;
  fixture.repository.saveGitHubDiscoveryCache = (value) => {
    const saved = originalSave(value);
    refreshComplete();
    return saved;
  };
  try {
    const states = await Promise.all(
      Array.from({ length: 10 }, () => fixture.runtime.getState()),
    );
    assert.equal(
      states.every((state) => state.github.discovery.stale),
      true,
    );
    assert.equal(accessCalls, 1);
    assert.equal(listCalls, 0);
    release();
    await refreshDone;
    assert.equal(accessCalls, 1);
    assert.equal(listCalls, 1);
  } finally {
    fixture.runtime.close();
  }
});
