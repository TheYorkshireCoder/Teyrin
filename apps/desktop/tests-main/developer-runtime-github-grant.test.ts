import assert from "node:assert/strict";
import test from "node:test";

import { DeveloperDesktopRuntime } from "../src/main/developer-runtime.js";

const connectionId = "conn_gh_atomicity";
const providerRepositoryId = "repo_101";

interface GrantState {
  readonly connectionId: string;
  readonly id: string;
  status: "active" | "revoked";
}

function runtimeFixture(input?: {
  readonly activeGrants?: readonly GrantState[];
  readonly failGrant?: boolean;
  readonly failProjectionAfterWrite?: boolean;
  readonly failSync?: boolean;
  readonly revokeAttemptedGrantOnSyncFailure?: boolean;
  readonly workspaceProjection?: boolean;
}) {
  const events: string[] = [];
  const grants = (input?.activeGrants ?? []).map((grant) => ({ ...grant }));
  const health: unknown[] = [];
  let workspaceProjection = input?.workspaceProjection ?? false;
  let attemptedGrant: GrantState | undefined;
  const repository = {
    listConnections: () => [
      {
        contractVersion: "developer_connection_v1",
        id: connectionId,
      },
    ],
    listGrants: () => grants,
    recordHealth: (value: unknown) => {
      events.push("health:degraded");
      health.push(value);
      return value;
    },
    revokeGrant: (grantId: string) => {
      events.push("grant:revoke");
      const grant = grants.find((candidate) => candidate.id === grantId);
      if (grant) grant.status = "revoked";
      return grant;
    },
  };
  const githubRuntime = {
    grantRepository: async () => {
      events.push("grant:record");
      if (input?.failGrant) throw new TypeError("canonical grant failed");
      attemptedGrant = {
        connectionId,
        id: "grant_repo_101",
        status: "active",
      };
      grants.push(attemptedGrant);
      return attemptedGrant;
    },
    syncRepository: async () => {
      events.push("sync:start");
      if (!input?.failSync) return { id: "snapshot_1" };
      if (input.revokeAttemptedGrantOnSyncFailure && attemptedGrant) {
        attemptedGrant.status = "revoked";
      }
      throw new TypeError("sync failed");
    },
  };
  const githubCustody = {
    hasWorkspaceProjection: async () => {
      events.push("projection:check");
      return workspaceProjection;
    },
    projectToWorkspace: async () => {
      events.push("projection:create");
      workspaceProjection = true;
      if (input?.failProjectionAfterWrite) {
        throw new TypeError("projection interrupted");
      }
    },
    withdrawFromWorkspace: async () => {
      events.push("projection:withdraw");
      workspaceProjection = false;
    },
  };
  const RuntimeConstructor = DeveloperDesktopRuntime as unknown as new (
    dependencies: unknown,
  ) => DeveloperDesktopRuntime;
  const runtime = new RuntimeConstructor({
    buildView: () => {
      throw new TypeError("view is outside this focused test");
    },
    cloudflareConnector: {},
    cloudflareRuntime: {},
    connectorManifests: [],
    custody: {
      cloudflare: {},
      github: githubCustody,
      notion: {},
      sentry: {},
      supabase: {},
    },
    githubConnector: {},
    githubRuntime,
    notionConnector: {},
    notionRuntime: {},
    projectConnectorState: () => {
      throw new TypeError("projection is outside this focused test");
    },
    repository,
    scope: {
      tenantId: "tenant",
      userId: "user",
      workspaceId: "workspace_a",
    },
    sentryConnector: {},
    sentryRuntime: {},
    store: {},
    supabaseConnector: {},
    supabaseRuntime: {},
  });
  return {
    events,
    grants,
    health,
    runtime,
    workspaceProjection: () => workspaceProjection,
  };
}

const grantInput = {
  connectionId,
  providerRepositoryId,
};

test("a failed first canonical grant never creates workspace credential proof", async () => {
  const fixture = runtimeFixture({ failGrant: true });

  await assert.rejects(
    fixture.runtime.grantGitHubRepository(grantInput),
    /canonical grant failed/u,
  );

  assert.deepEqual(fixture.events, ["grant:record"]);
  assert.equal(fixture.workspaceProjection(), false);
  assert.deepEqual(fixture.grants, []);
});

test("a failed additional canonical grant preserves the existing workspace proof", async () => {
  const existingGrant: GrantState = {
    connectionId,
    id: "grant_repo_existing",
    status: "active",
  };
  const fixture = runtimeFixture({
    activeGrants: [existingGrant],
    failGrant: true,
    workspaceProjection: true,
  });

  await assert.rejects(
    fixture.runtime.grantGitHubRepository(grantInput),
    /canonical grant failed/u,
  );

  assert.deepEqual(fixture.events, ["grant:record"]);
  assert.equal(fixture.workspaceProjection(), true);
  assert.equal(fixture.grants[0]?.status, "active");
});

test("an interrupted first projection rolls back partial proof and the new grant", async () => {
  const fixture = runtimeFixture({ failProjectionAfterWrite: true });

  await assert.rejects(
    fixture.runtime.grantGitHubRepository(grantInput),
    /projection interrupted/u,
  );

  assert.deepEqual(fixture.events, [
    "grant:record",
    "projection:check",
    "projection:create",
    "projection:withdraw",
    "grant:revoke",
    "health:degraded",
  ]);
  assert.equal(fixture.workspaceProjection(), false);
  assert.equal(fixture.grants[0]?.status, "revoked");
  assert.deepEqual(fixture.health, [
    {
      checkedAt: fixture.health.length
        ? (fixture.health[0] as { checkedAt: string }).checkedAt
        : "",
      connectionId,
      contractVersion: "developer_connection_v1",
      errorCode: "configuration",
      status: "degraded",
    },
  ]);
});

test("a revoked additional grant cannot withdraw proof for an existing active grant", async () => {
  const fixture = runtimeFixture({
    activeGrants: [
      {
        connectionId,
        id: "grant_repo_existing",
        status: "active",
      },
    ],
    failSync: true,
    revokeAttemptedGrantOnSyncFailure: true,
    workspaceProjection: true,
  });

  await assert.rejects(
    fixture.runtime.grantGitHubRepository(grantInput),
    /sync failed/u,
  );

  assert.deepEqual(fixture.events, [
    "grant:record",
    "projection:check",
    "sync:start",
    "health:degraded",
  ]);
  assert.equal(fixture.workspaceProjection(), true);
  assert.equal(fixture.grants[0]?.status, "active");
  assert.equal(fixture.grants[1]?.status, "revoked");
});

test("compactStorage and pruneAndCheckpoint delegate to repository and fail closed once closed", () => {
  const report = {
    backupRemoved: false,
    bytesAfter: 4096,
    bytesBefore: 16384,
    prunedEvidenceRows: 2,
    prunedPayloadRows: 1,
    prunedSnapshotRows: 3,
    prunedSupersededRows: 4,
    quickCheck: "ok",
    vacuumed: true,
    walBytesAfter: 0,
  };
  let closed = false;
  let receivedVacuum: boolean | undefined;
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
      github: {},
      notion: {},
      sentry: {},
      supabase: {},
    },
    githubConnector: {},
    githubRuntime: {},
    notionConnector: {},
    notionRuntime: {},
    projectConnectorState: () => ({}),
    repository: {
      pruneAndCheckpoint: (options?: { readonly vacuum?: boolean }) => {
        receivedVacuum = options?.vacuum;
        return report;
      },
    },
    scope: {
      tenantId: "tenant",
      userId: "user",
      workspaceId: "workspace_a",
    },
    sentryConnector: {},
    sentryRuntime: {},
    store: {
      close: () => {
        closed = true;
      },
    },
    supabaseConnector: {},
    supabaseRuntime: {},
  });

  assert.deepEqual(runtime.compactStorage({ vacuum: true }), report);
  assert.equal(receivedVacuum, true);
  assert.deepEqual(runtime.pruneAndCheckpoint(), report);
  assert.equal(receivedVacuum, undefined);

  runtime.close();
  assert.equal(closed, true);
  assert.throws(
    () => runtime.compactStorage(),
    /Development runtime is closed/u,
  );
});

test("disconnect revokes GitHub connection authority, grants, and credentials so it can be reconnected cleanly", async () => {
  const events: string[] = [];
  const connections = [
    {
      authType: "oauth_device",
      contractVersion: "developer_connection_v1",
      displayIdentity: "@example-user",
      id: "conn_gh_disconnect",
      provider: "github",
      status: "degraded",
    },
  ];
  const grants = [
    {
      connectionId: "conn_gh_disconnect",
      id: "grant_1",
      providerRepositoryId: "repo_1",
      status: "active",
    },
  ];
  const RuntimeConstructor = DeveloperDesktopRuntime as unknown as new (
    dependencies: unknown,
  ) => DeveloperDesktopRuntime;
  const runtime = new RuntimeConstructor({
    buildView: () => {
      throw new TypeError("view is outside this focused test");
    },
    cloudflareConnector: {},
    cloudflareRuntime: {},
    connectorManifests: [],
    custody: {
      cloudflare: {},
      github: {
        withdrawFromWorkspace: async () => {
          events.push("withdraw");
        },
      },
      notion: {},
      sentry: {},
      supabase: {},
    },
    githubConnector: {
      revoke: async () => {
        events.push("remove_credential");
      },
    },
    githubRuntime: {},
    notionConnector: {},
    notionRuntime: {},
    projectConnectorState: () => ({}),
    repository: {
      listConnections: () => connections,
      listGrants: () => grants,
      revokeConnection: (id: string) => {
        events.push(`revoke_connection:${id}`);
        const conn = connections.find((c) => c.id === id);
        if (conn) conn.status = "revoked";
        return conn;
      },
      revokeGrant: (id: string) => {
        events.push(`revoke_grant:${id}`);
        const grant = grants.find((g) => g.id === id);
        if (grant) grant.status = "revoked";
        return grant;
      },
    },
    scope: {
      tenantId: "tenant",
      userId: "user",
      workspaceId: "workspace_a",
    },
    sentryConnector: {},
    sentryRuntime: {},
    store: {},
    supabaseConnector: {},
    supabaseRuntime: {},
  });

  // Override getState dependencies indirectly via spy on disconnect return path
  (runtime as unknown as { getState: () => Promise<unknown> }).getState =
    async () => ({
      accountRevoked: connections[0]!.status === "revoked",
    });

  await runtime.disconnect({ connectionId: "conn_gh_disconnect" });
  assert.equal(connections[0]!.status, "revoked");
  assert.equal(grants[0]!.status, "revoked");
  assert.deepEqual(events, [
    "revoke_grant:grant_1",
    "revoke_connection:conn_gh_disconnect",
    "withdraw",
    "remove_credential",
  ]);
});
