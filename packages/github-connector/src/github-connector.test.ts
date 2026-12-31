import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import {
  DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1,
  DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  GITHUB_REPOSITORY_GRANT_HEALTH_V1_CONTRACT_VERSION,
  type CanonicalScopeV2,
  type ConnectionProfileV1,
} from "@teyrin/contracts";
import {
  DeveloperIntelligenceRepository,
  developerPermissionSnapshotHashV1,
} from "@teyrin/developer-intelligence";
import { LocalStateStore } from "@teyrin/local-state";

import {
  GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1,
  GitHubConnector,
  GitHubConnectorError,
  GitHubDevelopmentRuntime,
  type GitHubFetchImplementation,
  type GitHubSecretBroker,
} from "./index.js";

const NOW = new Date("2030-02-01T12:00:00.000Z");
const scope: CanonicalScopeV2 = {
  tenantId: "local_tenant",
  userId: "founder",
  workspaceId: "work_workspace",
};
const accountScope: CanonicalScopeV2 = {
  ...scope,
  workspaceId: DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1,
};
const token = ["github", "fixture", "credential"].join("_");
const commitSha = "1".repeat(40);
const treeSha = "2".repeat(40);

test("uses public device flow without a client secret and stores the token only in the broker", async () => {
  const broker = new FixtureSecretBroker();
  const requests: { body: string; url: string }[] = [];
  const fetchImplementation = queuedFetch(
    [
      jsonResponse({
        device_code: "device-code",
        expires_in: 900,
        interval: 5,
        user_code: "ABCD-EFGH",
        verification_uri: "https://github.com/login/device",
      }),
      jsonResponse({
        access_token: token,
        scope: "repo:status",
        token_type: "bearer",
      }),
      jsonResponse(userResponse()),
    ],
    requests,
  );
  const connector = githubConnector(broker, fetchImplementation);
  const flow = await connector.beginDeviceFlow("Iv1.publicclient");
  assert.equal(flow.verificationUri, "https://github.com/login/device");
  const result = await connector.pollDeviceFlow(flow.flowId);
  assert.equal(result.status, "connected");
  if (result.status !== "connected") return;
  assert.equal(result.connection.profile.displayIdentity, "founder");
  assert.equal(result.connection.profile.providerPrincipalId, "44");
  assert.deepEqual(result.connection.profile.scope, accountScope);
  assert.equal(broker.stored.get(result.connection.profile.id), token);
  assert.equal(JSON.stringify(result).includes(token), false);
  assert.equal(
    requests.some((request) => request.body.includes("client_secret")),
    false,
  );
  assert.equal(requests[1]?.body.includes("device_code=device-code"), true);
});

test("a sign-in from another computer is used without anything that could renew it", async () => {
  const broker = new FixtureSecretBroker();
  const connector = githubConnector(
    broker,
    queuedFetch([jsonResponse(userResponse())]),
  );
  const { profile } = await connector.connectIssuedSession(token);
  assert.equal(profile.authType, "oauth_device");
  assert.equal(profile.displayIdentity, "founder");
  assert.equal(profile.status, "connected");
  assert.equal(broker.stored.get(profile.id), token);
});

test("reauthorisation rotates a device credential without changing the granted connection id", async () => {
  const broker = new FixtureSecretBroker();
  const connector = githubConnector(
    broker,
    queuedFetch([
      jsonResponse(userResponse()),
      jsonResponse({
        device_code: "replacement-device-code",
        expires_in: 900,
        interval: 5,
        user_code: "WXYZ-1234",
        verification_uri: "https://github.com/login/device",
      }),
      jsonResponse({
        access_token: "fixture-access",
        expires_in: 28_800,
        refresh_token: "fixture-refresh",
        scope: "repo:status",
        token_type: "bearer",
      }),
      jsonResponse({ id: 44, login: "renamed-founder" }),
    ]),
  );
  const existing = await connector.connectPersonalToken("old-access-token");
  const flow = await connector.beginDeviceFlow("Iv1.publicclient");
  const replacement = await connector.pollDeviceFlow(flow.flowId);
  assert.equal(replacement.status, "connected");
  if (replacement.status !== "connected") return;

  const adopted = await connector.adoptReauthorisedDeviceConnection(
    existing.profile,
    replacement.connection,
  );

  assert.equal(adopted.profile.id, existing.profile.id);
  assert.equal(adopted.profile.authType, "oauth_device");
  assert.equal(adopted.profile.displayIdentity, "renamed-founder");
  assert.equal(adopted.profile.providerPrincipalId, "44");
  assert.deepEqual(adopted.profile.scope, accountScope);
  assert.equal(broker.stored.get(existing.profile.id), "fixture-access");
  assert.equal(broker.stored.has(replacement.connection.profile.id), false);
  assert.deepEqual(
    broker.discoveryIssues.map((request) => request.connectionId),
    [replacement.connection.profile.id],
  );
  assert.equal(broker.contentIssues.length, 0);
});

for (const repairableStatus of [
  "degraded",
  "needs_reauthorisation",
  "rate_limited",
] as const) {
  test(`reauthorisation accepts a ${repairableStatus} connection`, async () => {
    const broker = new FixtureSecretBroker();
    const connector = githubConnector(
      broker,
      queuedFetch([
        jsonResponse(userResponse()),
        jsonResponse({
          device_code: "replacement-device-code",
          expires_in: 900,
          interval: 5,
          user_code: "WXYZ-1234",
          verification_uri: "https://github.com/login/device",
        }),
        jsonResponse({
          access_token: "fixture-access",
          scope: "repo:status",
          token_type: "bearer",
        }),
        jsonResponse(userResponse()),
      ]),
    );
    const existing = await connector.connectPersonalToken("old-access-token");
    const flow = await connector.beginDeviceFlow("Iv1.publicclient");
    const replacement = await connector.pollDeviceFlow(flow.flowId);
    assert.equal(replacement.status, "connected");
    if (replacement.status !== "connected") return;

    const adopted = await connector.adoptReauthorisedDeviceConnection(
      { ...existing.profile, status: repairableStatus },
      replacement.connection,
    );

    assert.equal(adopted.profile.id, existing.profile.id);
    assert.equal(adopted.profile.providerPrincipalId, "44");
    assert.equal(adopted.profile.status, "connected");
  });
}

test("reauthorisation refuses a credential for a different GitHub account", async () => {
  const broker = new FixtureSecretBroker();
  const connector = githubConnector(
    broker,
    queuedFetch([
      jsonResponse(userResponse()),
      jsonResponse({
        device_code: "replacement-device-code",
        expires_in: 900,
        interval: 5,
        user_code: "WXYZ-1234",
        verification_uri: "https://github.com/login/device",
      }),
      jsonResponse({
        access_token: "fixture-access",
        scope: "repo:status",
        token_type: "bearer",
      }),
      jsonResponse({ id: 45, login: "founder" }),
    ]),
  );
  const existing = await connector.connectPersonalToken("old-access-token");
  const flow = await connector.beginDeviceFlow("Iv1.publicclient");
  const replacement = await connector.pollDeviceFlow(flow.flowId);
  assert.equal(replacement.status, "connected");
  if (replacement.status !== "connected") return;

  await assert.rejects(
    () =>
      connector.adoptReauthorisedDeviceConnection(
        existing.profile,
        replacement.connection,
      ),
    (error: unknown) =>
      error instanceof GitHubConnectorError && error.code === "access_denied",
  );
  assert.equal(broker.stored.get(existing.profile.id), "old-access-token");
  assert.equal(
    broker.stored.has(replacement.connection.profile.id),
    false,
    "the rejected temporary credential must be removed",
  );
  assert.equal(
    broker.credentials.has(replacement.connection.profile.id),
    false,
  );
});

test("reauthorisation remains fail closed when rejected credential cleanup fails", async () => {
  const broker = new FixtureSecretBroker({ failRevocation: true });
  const connector = githubConnector(
    broker,
    queuedFetch([
      jsonResponse(userResponse()),
      jsonResponse({
        device_code: "replacement-device-code",
        expires_in: 900,
        interval: 5,
        user_code: "WXYZ-1234",
        verification_uri: "https://github.com/login/device",
      }),
      jsonResponse({
        access_token: "fixture-access",
        refresh_token: "fixture-refresh",
        scope: "repo:status",
        token_type: "bearer",
      }),
      jsonResponse({ id: 45, login: "someone-else" }),
    ]),
  );
  const existing = await connector.connectPersonalToken("old-access-token");
  const flow = await connector.beginDeviceFlow("Iv1.publicclient");
  const replacement = await connector.pollDeviceFlow(flow.flowId);
  assert.equal(replacement.status, "connected");
  if (replacement.status !== "connected") return;

  await assert.rejects(
    () =>
      connector.adoptReauthorisedDeviceConnection(
        existing.profile,
        replacement.connection,
      ),
    (error: unknown) =>
      error instanceof GitHubConnectorError &&
      error.code === "access_denied" &&
      error.message === "GitHub reauthorisation returned a different account.",
  );
  assert.equal(broker.stored.get(existing.profile.id), "old-access-token");

  // Even though the encrypted deletion failed, this connector instance must
  // not issue or use the rejected temporary credential, and the cleanup error
  // must not replace the stable public denial above.
  await assert.rejects(
    () => connector.listRepositories(replacement.connection.profile),
    (error: unknown) =>
      error instanceof GitHubConnectorError && error.code === "token_expired",
  );
  assert.equal(broker.discoveryIssues.length, 0);
});

test("legacy principal reconciliation backfills immutable id before discovery", async () => {
  const broker = new FixtureSecretBroker();
  const creator = githubConnector(
    broker,
    queuedFetch([jsonResponse(userResponse())]),
  );
  const created = await creator.connectPersonalToken(token);
  const { providerPrincipalId: _legacyPrincipal, ...legacyProfile } =
    created.profile;
  void _legacyPrincipal;
  const verifier = githubConnector(
    broker,
    queuedFetch([
      jsonResponse({ id: 44, login: "renamed-founder" }),
      jsonResponse({ installations: [], total_count: 0 }),
    ]),
  );

  await assert.rejects(
    () => verifier.listRepositories(legacyProfile),
    (error: unknown) =>
      error instanceof GitHubConnectorError && error.code === "configuration",
  );
  const identity = await verifier.verifyConnectionPrincipal(legacyProfile);
  assert.deepEqual(identity, {
    displayIdentity: "renamed-founder",
    providerPrincipalId: "44",
  });
  const reconciled = { ...legacyProfile, ...identity };
  assert.deepEqual(await verifier.listRepositories(reconciled), []);
});

test("discovery rejects a same-login credential owned by a different principal", async () => {
  const broker = new FixtureSecretBroker();
  const creator = githubConnector(
    broker,
    queuedFetch([jsonResponse(userResponse())]),
  );
  const created = await creator.connectPersonalToken(token);
  const verifier = githubConnector(
    broker,
    queuedFetch([jsonResponse({ id: 45, login: "founder" })]),
  );

  await assert.rejects(
    () => verifier.listRepositories(created.profile),
    (error: unknown) =>
      error instanceof GitHubConnectorError &&
      error.code === "access_denied" &&
      error.message === "GitHub credential returned a different account.",
  );
});

for (const repairableStatus of [
  "degraded",
  "needs_reauthorisation",
  "rate_limited",
] as const) {
  test(`discovery attempts a ${repairableStatus} connection`, async () => {
    const broker = new FixtureSecretBroker();
    const connector = githubConnector(
      broker,
      queuedFetch([
        jsonResponse(userResponse()),
        jsonResponse({ installations: [], total_count: 0 }),
      ]),
    );
    const connection = await connector.connectPersonalToken(token);

    assert.deepEqual(
      await connector.listRepositories({
        ...connection.profile,
        status: repairableStatus,
      }),
      [],
    );
  });
}

test("a foreign principal is rejected before credential issuance or provider access", async () => {
  const broker = new FixtureSecretBroker();
  let providerCalls = 0;
  const connector = githubConnector(broker, async () => {
    providerCalls += 1;
    return jsonResponse({ installations: [], total_count: 0 });
  });
  const foreign: ConnectionProfileV1 = {
    ...githubProfile(),
    scope: { ...accountScope, userId: "other_user" },
  };
  broker.credentials.set(foreign.id, {
    accessToken: token,
    credentialKind: "fine_grained_pat",
  });

  await assert.rejects(
    connector.listRepositories(foreign),
    (error: unknown) =>
      error instanceof GitHubConnectorError && error.code === "scope_mismatch",
  );
  assert.equal(broker.discoveryIssues.length, 0);
  assert.equal(broker.contentIssues.length, 0);
  assert.equal(providerCalls, 0);
});

test("account discovery works without a grant while repository content requires workspace issuance", async () => {
  const broker = new FixtureSecretBroker({ denyContent: true });
  const providerRequests: { body: string; url: string }[] = [];
  const connector = githubConnector(
    broker,
    queuedFetch(
      [
        jsonResponse(userResponse()),
        jsonResponse({ installations: [{ id: 154151828 }], total_count: 1 }),
        jsonResponse({ repositories: [repositoryResponse()], total_count: 1 }),
      ],
      providerRequests,
    ),
  );
  const connection = await connector.connectPersonalToken(token);

  const repositories = await connector.listRepositories(connection.profile);
  assert.deepEqual(
    repositories.map((repository) => repository.fullName),
    ["TheYorkshireCoder/Teyrin"],
  );
  assert.deepEqual(broker.discoveryIssues, [
    { connectionId: connection.profile.id, scope: accountScope },
  ]);
  assert.equal(broker.contentIssues.length, 0);

  const grant = githubGrant(connection.profile);
  const providerCallsBeforeContent = providerRequests.length;
  await assert.rejects(
    connector.freeze({
      connection: connection.profile,
      grant,
      manifest: GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1,
      permission: permission(connection.profile, grant.id),
    }),
    (error: unknown) =>
      error instanceof GitHubConnectorError && error.code === "token_expired",
  );
  assert.deepEqual(broker.contentIssues, [
    { connectionId: connection.profile.id, scope },
  ]);
  assert.equal(
    providerRequests.length,
    providerCallsBeforeContent,
    "content denial must happen before a provider request",
  );
});

test("polling honours pending and slow-down responses", async () => {
  let current = NOW.getTime();
  const broker = new FixtureSecretBroker();
  const connector = new GitHubConnector({
    fetchImplementation: queuedFetch([
      jsonResponse({
        device_code: "device-code",
        expires_in: 900,
        interval: 1,
        user_code: "ABCD",
        verification_uri: "https://github.com/login/device",
      }),
      jsonResponse({ error: "authorization_pending" }),
      jsonResponse({ error: "slow_down" }),
    ]),
    now: () => new Date(current),
    scope,
    secretBroker: broker,
  });
  const flow = await connector.beginDeviceFlow("Iv1.publicclient");
  assert.equal((await connector.pollDeviceFlow(flow.flowId)).status, "pending");
  current += 1_000;
  const slowed = await connector.pollDeviceFlow(flow.flowId);
  assert.deepEqual(slowed, { retryAfterSeconds: 6, status: "pending" });
});

test("grants an exact repository and commits immutable content with conditional ETags", async () => {
  const fixture = runtimeFixture();
  const calls: { body: string; headers: Headers; url: string }[] = [];
  const leaked = `github_pat_${"A".repeat(32)}`;
  const file = Buffer.from(
    `export const answer = 42;\nexport const api_key = "${leaked}";\n`,
    "utf8",
  );
  const fileSha = gitBlobSha(file);
  const responses = [
    jsonResponse(userResponse()),
    ...installationLookup(),
    jsonResponse(repositoryResponse(), { "x-ratelimit-resource": "core" }),
    jsonResponse(userResponse()),
    jsonResponse(repositoryResponse(), {
      etag: '"repo-etag"',
      "x-github-request-id": "request-one",
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "4999",
      "x-ratelimit-reset": "1896177600",
    }),
    jsonResponse(commitResponse()),
    jsonResponse({
      sha: treeSha,
      tree: [
        {
          mode: "100644",
          path: "src/index.ts",
          sha: fileSha,
          size: file.length,
          type: "blob",
        },
        {
          mode: "120000",
          path: "linked.ts",
          sha: "3".repeat(40),
          size: 12,
          type: "blob",
        },
        {
          mode: "160000",
          path: "vendor/submodule",
          sha: "4".repeat(40),
          type: "commit",
        },
      ],
      truncated: false,
    }),
    archiveResponse({ "src/index.ts": file }),
    new Response(null, { headers: { etag: '"repo-etag"' }, status: 304 }),
    jsonResponse(commitResponse()),
    jsonResponse({
      sha: treeSha,
      tree: [
        {
          mode: "100644",
          path: "src/index.ts",
          sha: fileSha,
          size: file.length,
          type: "blob",
        },
        {
          mode: "120000",
          path: "linked.ts",
          sha: "3".repeat(40),
          size: 12,
          type: "blob",
        },
        {
          mode: "160000",
          path: "vendor/submodule",
          sha: "4".repeat(40),
          type: "commit",
        },
      ],
      truncated: false,
    }),
    archiveResponse({ "src/index.ts": file }),
  ];
  const connector = githubConnector(
    fixture.broker,
    queuedFetch(responses, undefined, calls),
  );
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => NOW,
    repository: fixture.repository,
  });
  try {
    const connection = await connector.connectPersonalToken(token);
    runtime.registerConnection(connection, "register_connection");
    const grant = await runtime.grantRepository({
      classificationCeiling: "confidential",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_repository",
      providerRepositoryId: "123",
    });
    const first = await runtime.syncRepository({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "sync_repository_one",
    });
    assert.equal(first.status, "complete");
    assert.equal(first.components[0]?.providerResourceVersion, commitSha);
    assert.equal(fixture.repository.listEvidence().length, 5);
    const fileEnvelope = fixture.repository
      .listEvidence()
      .find(
        (candidate) =>
          candidate.locator.providerObjectId === "file:src/index.ts",
      );
    assert.ok(fileEnvelope);
    const decoded = JSON.parse(
      Buffer.from(
        fixture.repository.readEvidence(fileEnvelope.id, NOW).payload
          .bytesBase64,
        "base64",
      ).toString("utf8"),
    ) as { content: string };
    assert.equal(decoded.content.includes(leaked), false);
    assert.equal(decoded.content.includes("[REDACTED]"), true);
    assert.equal(fileEnvelope.redactions[0]?.kind, "secret_like");
    await runtime.syncRepository({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "sync_repository_two",
    });
    const conditional = calls.find((call) => call.headers.get("if-none-match"));
    assert.equal(conditional?.headers.get("if-none-match"), '"repo-etag"');
    // Content now comes from one archive download per sync, not one request
    // per file, so there is no per-blob endpoint left to call at all - which
    // is what actually keeps symlinks and submodules from ever being followed.
    const blobCalls = calls.filter((call) => call.url.includes("/git/blobs/"));
    assert.equal(blobCalls.length, 0);
    const archiveCalls = calls.filter((call) => call.url.includes("/tarball/"));
    assert.equal(archiveCalls.length, 2);
  } finally {
    fixture.close();
  }
});

test("recovers a truncated recursive tree through bounded non-recursive walking", async () => {
  const fixture = runtimeFixture();
  const file = Buffer.from("# governed\n", "utf8");
  const fileSha = gitBlobSha(file);
  const connector = githubConnector(
    fixture.broker,
    queuedFetch([
      jsonResponse(userResponse()),
      ...installationLookup(),
      jsonResponse(repositoryResponse()),
      jsonResponse(userResponse()),
      jsonResponse(repositoryResponse()),
      jsonResponse(commitResponse()),
      jsonResponse({ sha: treeSha, tree: [], truncated: true }),
      jsonResponse({
        sha: treeSha,
        tree: [
          { mode: "040000", path: "docs", sha: "5".repeat(40), type: "tree" },
        ],
        truncated: false,
      }),
      jsonResponse({
        sha: "5".repeat(40),
        tree: [
          {
            mode: "100644",
            path: "ADR.md",
            sha: fileSha,
            size: file.length,
            type: "blob",
          },
        ],
        truncated: false,
      }),
      archiveResponse({ "docs/ADR.md": file }),
    ]),
  );
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => NOW,
    repository: fixture.repository,
  });
  try {
    const connection = await connector.connectPersonalToken(token);
    runtime.registerConnection(connection, "register_truncated");
    const grant = await runtime.grantRepository({
      classificationCeiling: "internal",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_truncated",
      providerRepositoryId: "123",
    });
    const snapshot = await runtime.syncRepository({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "sync_truncated",
    });
    assert.equal(snapshot.status, "complete");
    assert.ok(
      fixture.repository
        .listEvidence()
        .some((entry) => entry.locator.providerObjectId === "file:docs/ADR.md"),
    );
  } finally {
    fixture.close();
  }
});

test("rejects traversal and provider identity changes before evidence commit", async () => {
  const fixture = runtimeFixture();
  const connector = githubConnector(
    fixture.broker,
    queuedFetch([
      jsonResponse(userResponse()),
      ...installationLookup(),
      jsonResponse(repositoryResponse()),
      jsonResponse(userResponse()),
      jsonResponse(repositoryResponse()),
      jsonResponse(commitResponse()),
      jsonResponse({
        sha: treeSha,
        tree: [
          {
            mode: "100644",
            path: "../escape.ts",
            sha: "3".repeat(40),
            size: 1,
            type: "blob",
          },
        ],
        truncated: false,
      }),
    ]),
  );
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => NOW,
    repository: fixture.repository,
  });
  try {
    const connection = await connector.connectPersonalToken(token);
    runtime.registerConnection(connection, "register_escape");
    const grant = await runtime.grantRepository({
      classificationCeiling: "internal",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_escape",
      providerRepositoryId: "123",
    });
    await assert.rejects(
      runtime.syncRepository({
        connectionId: connection.profile.id,
        grantId: grant.id,
        idempotencyKey: "sync_escape",
      }),
      /path is non-canonical/,
    );
    assert.equal(fixture.repository.listSnapshots().length, 0);
    assert.equal(fixture.repository.listEvidence().length, 0);
  } finally {
    fixture.close();
  }
});

test("normalises PR and check evidence without retaining raw provider fields", async () => {
  const fixture = runtimeFixture();
  const leaked = `ghp_${"B".repeat(32)}`;
  const connector = githubConnector(
    fixture.broker,
    queuedFetch([
      jsonResponse(userResponse()),
      ...installationLookup(),
      jsonResponse(repositoryResponse()),
      jsonResponse(userResponse()),
      jsonResponse(repositoryResponse()),
      jsonResponse(commitResponse()),
      jsonResponse({ sha: treeSha, tree: [], truncated: false }),
      archiveResponse({}),
      jsonResponse({
        base: { sha: "6".repeat(40) },
        body: `Review ${leaked}`,
        head: { sha: commitSha },
        html_url: "https://github.com/TheYorkshireCoder/Teyrin/pull/46",
        state: "open",
        title: "Bounded GitHub evidence",
      }),
      jsonResponse([
        {
          additions: 2,
          changes: 2,
          deletions: 0,
          filename: "src/index.ts",
          patch: `+const access_token=${leaked}`,
          sha: "7".repeat(40),
          status: "modified",
        },
      ]),
      jsonResponse([
        {
          body: "Looks safe",
          id: 10,
          state: "APPROVED",
          submitted_at: "2030-02-01T11:00:00.000Z",
          user: { login: "reviewer" },
        },
      ]),
      jsonResponse([
        {
          body: `Do not leak ${leaked}`,
          created_at: "2030-02-01T11:00:00.000Z",
          id: 11,
          user: { login: "reviewer" },
        },
      ]),
      jsonResponse([]),
      jsonResponse({
        check_runs: [
          {
            completed_at: "2030-02-01T11:30:00.000Z",
            conclusion: "success",
            id: 20,
            name: "quality",
            output: { text: leaked },
            started_at: "2030-02-01T11:20:00.000Z",
            status: "completed",
          },
        ],
        total_count: 1,
      }),
      jsonResponse({
        total_count: 1,
        workflow_runs: [
          {
            conclusion: "success",
            created_at: "2030-02-01T11:20:00.000Z",
            event: "pull_request",
            head_sha: commitSha,
            id: 21,
            name: "CI",
            run_number: 108,
            status: "completed",
            updated_at: "2030-02-01T11:30:00.000Z",
          },
        ],
      }),
    ]),
  );
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => NOW,
    repository: fixture.repository,
  });
  try {
    const connection = await connector.connectPersonalToken(token);
    runtime.registerConnection(connection, "register_pr");
    const grant = await runtime.grantRepository({
      classificationCeiling: "confidential",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_pr",
      providerRepositoryId: "123",
    });
    await runtime.syncRepository({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "sync_pr",
      includeChecks: true,
      pullRequestNumber: 46,
    });
    const envelopes = fixture.repository.listEvidence();
    assert.equal(
      envelopes.some((entry) => entry.kind === "pull_request"),
      true,
    );
    assert.equal(
      envelopes.some((entry) => entry.kind === "check"),
      true,
    );
    const pull = envelopes.find((entry) => entry.kind === "pull_request")!;
    const payload = Buffer.from(
      fixture.repository.readEvidence(pull.id, NOW).payload.bytesBase64,
      "base64",
    ).toString("utf8");
    assert.equal(payload.includes(leaked), false);
    assert.equal(payload.includes("[REDACTED]"), true);
    assert.equal(payload.includes("avatar_url"), false);
    assert.equal(pull.redactions[0]?.kind, "secret_like");
  } finally {
    fixture.close();
  }
});

test("revocation and cross-workspace attempts fail before the provider call", async () => {
  const fixture = runtimeFixture();
  let fetchCount = 0;
  const connector = githubConnector(fixture.broker, async () => {
    fetchCount += 1;
    return jsonResponse(userResponse());
  });
  const profile = githubProfile();
  fixture.broker.stored.set(profile.id, token);
  fixture.repository.upsertConnection(profile, "seed_connection");
  const grant = githubGrant(profile);
  fixture.repository.upsertGrant(grant, "seed_grant");
  fixture.repository.recordPermission(
    permission(profile, grant.id),
    "seed_permission",
  );
  fixture.repository.revokeGrant(grant.id, NOW.toISOString(), "revoke_grant");
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => NOW,
    repository: fixture.repository,
  });
  try {
    await assert.rejects(
      runtime.syncRepository({
        connectionId: profile.id,
        grantId: grant.id,
        idempotencyKey: "revoked_sync",
      }),
      /inactive or expired/,
    );
    assert.equal(fetchCount, 0);

    // Another workspace of the same account shares connections by design, so
    // the boundary that must still hold is another user.
    const otherStore = new DeveloperIntelligenceRepository({
      manifests: [GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1],
      scope: { ...scope, userId: "other_user" },
      store: fixture.store,
    });
    assert.throws(
      () =>
        otherStore.upsertConnection(
          { ...profile, scope },
          "forged_workspace_connection",
        ),
      /does not match repository scope/,
    );
  } finally {
    fixture.close();
  }
});

test("provider permission loss durably revokes the grant and invalidates cached evidence", async () => {
  const fixture = runtimeFixture();
  const source = Buffer.from("export const stable = true;\n", "utf8");
  const sourceSha = gitBlobSha(source);
  const connector = githubConnector(
    fixture.broker,
    queuedFetch([
      jsonResponse(userResponse()),
      ...installationLookup(),
      jsonResponse(repositoryResponse()),
      jsonResponse(userResponse()),
      jsonResponse(repositoryResponse()),
      jsonResponse(commitResponse()),
      jsonResponse({
        sha: treeSha,
        tree: [
          {
            mode: "100644",
            path: "src/stable.ts",
            sha: sourceSha,
            size: source.length,
            type: "blob",
          },
        ],
        truncated: false,
      }),
      archiveResponse({ "src/stable.ts": source }),
      new Response(JSON.stringify({ message: "private provider detail" }), {
        headers: { "content-type": "application/json" },
        status: 403,
      }),
    ]),
  );
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => NOW,
    repository: fixture.repository,
  });
  try {
    const connection = await connector.connectPersonalToken(token);
    runtime.registerConnection(connection, "register_permission_loss");
    const grant = await runtime.grantRepository({
      classificationCeiling: "confidential",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_permission_loss",
      providerRepositoryId: "123",
    });
    await runtime.syncRepository({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "sync_before_permission_loss",
    });
    const evidenceId = fixture.repository.listEvidence()[0]?.id;
    assert.ok(evidenceId);
    assert.doesNotThrow(() => fixture.repository.readEvidence(evidenceId, NOW));

    await assert.rejects(
      runtime.syncRepository({
        connectionId: connection.profile.id,
        grantId: grant.id,
        idempotencyKey: "sync_after_permission_loss",
      }),
      (error: unknown) =>
        error instanceof GitHubConnectorError &&
        error.code === "access_denied" &&
        !error.message.includes("private provider detail"),
    );
    assert.equal(
      fixture.repository
        .listGrants()
        .find((candidate) => candidate.id === grant.id)?.status,
      "revoked",
    );
    assert.throws(
      () => fixture.repository.readEvidence(evidenceId, NOW),
      /no longer current|inactive or expired/,
    );

    const restarted = new DeveloperIntelligenceRepository({
      manifests: [GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1],
      scope,
      store: fixture.store,
    });
    assert.throws(
      () => restarted.readEvidence(evidenceId, NOW),
      /no longer current|inactive or expired/,
    );
  } finally {
    fixture.close();
  }
});

test("repository permission loss revokes only that grant and preserves sibling and account health", async () => {
  const fixture = runtimeFixture();
  const profile = githubProfile();
  const healthyGrant = githubGrant(profile);
  const deniedGrant = {
    ...healthyGrant,
    displayName: "TheYorkshireCoder/FieldRadar",
    id: "grant_gh_denied",
    providerResourceId: "456",
  };
  const previousCheckedAt = "2030-02-01T11:00:00.000Z";
  const accountHealth = {
    checkedAt: previousCheckedAt,
    connectionId: profile.id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    lastSuccessfulSyncAt: previousCheckedAt,
    status: "connected" as const,
  };
  const siblingHealth = {
    checkedAt: previousCheckedAt,
    connectionId: profile.id,
    contractVersion: GITHUB_REPOSITORY_GRANT_HEALTH_V1_CONTRACT_VERSION,
    lastSuccessfulSyncAt: previousCheckedAt,
    resourceGrantId: healthyGrant.id,
    status: "ready" as const,
  };
  fixture.repository.upsertConnection(profile, "partial_seed_connection");
  fixture.repository.upsertGrant(healthyGrant, "partial_seed_healthy_grant");
  fixture.repository.recordPermission(
    permission(profile, healthyGrant.id),
    "partial_seed_healthy_permission",
  );
  fixture.repository.upsertGrant(deniedGrant, "partial_seed_denied_grant");
  fixture.repository.recordPermission(
    permission(profile, deniedGrant.id),
    "partial_seed_denied_permission",
  );
  fixture.repository.recordAccountHealth(
    accountHealth,
    "partial_account_health",
  );
  fixture.repository.recordGrantHealth(siblingHealth, "partial_sibling_health");

  const connector = {
    freeze: async () => {
      throw new GitHubConnectorError(
        "GitHub denied access to this repository.",
        "access_denied",
      );
    },
  } as unknown as GitHubConnector;
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => NOW,
    repository: fixture.repository,
  });

  try {
    await assert.rejects(
      runtime.syncRepository({
        connectionId: profile.id,
        grantId: deniedGrant.id,
        idempotencyKey: "partial_denied_sync",
      }),
      (error: unknown) =>
        error instanceof GitHubConnectorError && error.code === "access_denied",
    );

    assert.equal(
      fixture.repository.accountHealth(profile.id)?.status,
      "connected",
    );
    assert.equal(
      fixture.repository.accountHealth(profile.id)?.checkedAt,
      previousCheckedAt,
    );
    assert.deepEqual(
      fixture.repository.grantHealth(healthyGrant.id),
      siblingHealth,
    );
    assert.equal(
      fixture.repository
        .listGrants()
        .find((candidate) => candidate.id === healthyGrant.id)?.status,
      "active",
    );
    assert.equal(
      fixture.repository
        .listGrants()
        .find((candidate) => candidate.id === deniedGrant.id)?.status,
      "revoked",
    );
    assert.deepEqual(fixture.repository.grantHealth(deniedGrant.id), {
      checkedAt: NOW.toISOString(),
      connectionId: profile.id,
      contractVersion: GITHUB_REPOSITORY_GRANT_HEALTH_V1_CONTRACT_VERSION,
      errorCode: "access_denied",
      resourceGrantId: deniedGrant.id,
      status: "revoked",
    });
  } finally {
    fixture.close();
  }
});

test("a rate-limited repository grant recovers without rewriting account health", async () => {
  const fixture = runtimeFixture();
  const file = Buffer.from("export const recovered = true;\n", "utf8");
  const fileSha = gitBlobSha(file);
  const connector = githubConnector(
    fixture.broker,
    queuedFetch([
      jsonResponse(userResponse()),
      ...installationLookup(),
      jsonResponse(repositoryResponse()),
      jsonResponse(userResponse()),
      jsonResponse(repositoryResponse()),
      jsonResponse(commitResponse()),
      jsonResponse({
        sha: treeSha,
        tree: [
          {
            mode: "100644",
            path: "src/recovered.ts",
            sha: fileSha,
            size: file.length,
            type: "blob",
          },
        ],
        truncated: false,
      }),
      archiveResponse({ "src/recovered.ts": file }),
    ]),
  );
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => NOW,
    repository: fixture.repository,
  });

  try {
    const connection = await connector.connectPersonalToken(token);
    runtime.registerConnection(connection, "recovery_register_connection");
    const grant = await runtime.grantRepository({
      classificationCeiling: "internal",
      connectionId: connection.profile.id,
      idempotencyKey: "recovery_grant_repository",
      providerRepositoryId: "123",
    });
    fixture.repository.recordAccountHealth(
      {
        checkedAt: "2030-02-01T11:00:00.000Z",
        connectionId: connection.profile.id,
        contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
        lastSuccessfulSyncAt: "2030-02-01T11:00:00.000Z",
        status: "connected",
      },
      "recovery_seed_account_health",
    );
    const retryAt = "2030-02-01T12:05:00.000Z";
    const rateLimitedRuntime = new GitHubDevelopmentRuntime({
      connector: {
        freeze: async () => {
          throw new GitHubConnectorError(
            "GitHub rate limit reached.",
            "rate_limited",
            retryAt,
          );
        },
      } as unknown as GitHubConnector,
      now: () => NOW,
      repository: fixture.repository,
    });

    await assert.rejects(
      rateLimitedRuntime.syncRepository({
        connectionId: connection.profile.id,
        grantId: grant.id,
        idempotencyKey: "recovery_rate_limited_sync",
      }),
      (error: unknown) =>
        error instanceof GitHubConnectorError && error.code === "rate_limited",
    );
    assert.deepEqual(fixture.repository.grantHealth(grant.id), {
      checkedAt: NOW.toISOString(),
      connectionId: connection.profile.id,
      contractVersion: GITHUB_REPOSITORY_GRANT_HEALTH_V1_CONTRACT_VERSION,
      errorCode: "rate_limited",
      resourceGrantId: grant.id,
      retryAt,
      status: "degraded",
    });
    assert.equal(
      fixture.repository.accountHealth(connection.profile.id)?.status,
      "rate_limited",
    );

    const snapshot = await runtime.syncRepository({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "recovery_successful_sync",
    });
    assert.equal(snapshot.status, "complete");
    assert.deepEqual(fixture.repository.grantHealth(grant.id), {
      checkedAt: NOW.toISOString(),
      connectionId: connection.profile.id,
      contractVersion: GITHUB_REPOSITORY_GRANT_HEALTH_V1_CONTRACT_VERSION,
      lastSuccessfulSyncAt: NOW.toISOString(),
      resourceGrantId: grant.id,
      status: "ready",
    });
    assert.equal(
      fixture.repository.accountHealth(connection.profile.id)?.status,
      "rate_limited",
      "repository success must not overwrite discovery-owned account health",
    );
  } finally {
    fixture.close();
  }
});

test("rate limiting is bounded and exposes only a safe retry timestamp", async () => {
  // Persistently rate limited: the request is retried up to the bound and
  // then the caller learns, rather than being retried forever in silence.
  const rateLimited = () =>
    new Response(JSON.stringify({ message: "secret provider detail" }), {
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "1896177600",
      },
      status: 403,
    });
  const connector = githubConnector(
    new FixtureSecretBroker(),
    queuedFetch(Array.from({ length: 4 }, rateLimited)),
  );
  await assert.rejects(
    connector.connectPersonalToken(token),
    (error: unknown) =>
      error instanceof GitHubConnectorError &&
      error.code === "rate_limited" &&
      error.retryAt === "2030-02-01T12:00:00.000Z" &&
      !error.message.includes("secret provider detail"),
  );
});

test("a transient secondary rate limit is retried rather than failing the review", async () => {
  const calls: { body: string; url: string }[] = [];
  const connector = githubConnector(
    new FixtureSecretBroker(),
    queuedFetch(
      [
        new Response(
          JSON.stringify({
            message:
              "You have exceeded a secondary rate limit. Please wait and try again.",
          }),
          {
            headers: {
              "content-type": "application/json",
              "retry-after": "1",
            },
            status: 403,
          },
        ),
        jsonResponse(userResponse()),
      ],
      calls,
    ),
  );
  const result = await connector.connectPersonalToken(token);
  assert.equal(result.profile.provider, "github");
  assert.equal(calls.length, 2, "the second attempt must reach the provider");
});

test("compiled manifest exposes no write method", () => {
  assert.deepEqual(GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.allowedMethods, [
    "github.checks.read",
    "github.pull_request.snapshot",
    "github.repository.snapshot",
  ]);
  assert.equal(
    GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.allowedMethods.some((method) =>
      /write|push|merge|dispatch|comment/u.test(method),
    ),
    false,
  );
});

/** Keeps the whole credential, so renewal can be exercised the way it runs. */
class FixtureSecretBroker implements GitHubSecretBroker {
  readonly #denyContent: boolean;
  readonly #failRevocation: boolean;
  readonly contentIssues: {
    readonly connectionId: string;
    readonly scope: CanonicalScopeV2;
  }[] = [];
  readonly discoveryIssues: {
    readonly connectionId: string;
    readonly scope: CanonicalScopeV2;
  }[] = [];
  readonly stored = new Map<string, string>();
  readonly credentials = new Map<
    string,
    {
      readonly accessToken: string;
      readonly clientId?: string;
      readonly credentialKind?: "device_access_token" | "fine_grained_pat";
      readonly expiresAt?: string;
      readonly refreshToken?: string;
    }
  >();

  constructor(
    options: {
      readonly denyContent?: boolean;
      readonly failRevocation?: boolean;
    } = {},
  ) {
    this.#denyContent = options.denyContent ?? false;
    this.#failRevocation = options.failRevocation ?? false;
  }

  async issueGitHubDiscoveryAccessToken(input: {
    readonly connectionId: string;
    readonly scope: CanonicalScopeV2;
  }): Promise<{
    readonly accessToken: string;
    readonly clientId?: string;
    readonly credentialKind?: "device_access_token" | "fine_grained_pat";
    readonly expiresAt?: string;
    readonly refreshToken?: string;
  }> {
    this.discoveryIssues.push({ ...input, scope: { ...input.scope } });
    return this.#credential(input.connectionId);
  }

  async issueGitHubAccessToken(input: {
    readonly connectionId: string;
    readonly scope: CanonicalScopeV2;
  }): Promise<{
    readonly accessToken: string;
    readonly clientId?: string;
    readonly credentialKind?: "device_access_token" | "fine_grained_pat";
    readonly expiresAt?: string;
    readonly refreshToken?: string;
  }> {
    this.contentIssues.push({ ...input, scope: { ...input.scope } });
    if (this.#denyContent) throw new Error("workspace credential missing");
    return this.#credential(input.connectionId);
  }

  #credential(connectionId: string): {
    readonly accessToken: string;
    readonly clientId?: string;
    readonly credentialKind?: "device_access_token" | "fine_grained_pat";
    readonly expiresAt?: string;
    readonly refreshToken?: string;
  } {
    const credential = this.credentials.get(connectionId);
    if (!credential) throw new Error("missing credential");
    return credential;
  }

  async revokeGitHubCredential(connectionId: string): Promise<void> {
    if (this.#failRevocation) {
      throw new Error("sensitive encrypted credential cleanup failure");
    }
    this.stored.delete(connectionId);
    this.credentials.delete(connectionId);
  }

  async storeGitHubCredential(input: {
    readonly accessToken: string;
    readonly clientId?: string;
    readonly connectionId: string;
    readonly credentialKind: "device_access_token" | "fine_grained_pat";
    readonly expiresAt?: string;
    readonly refreshToken?: string;
  }): Promise<void> {
    assert.ok(input.credentialKind);
    this.stored.set(input.connectionId, input.accessToken);
    this.credentials.set(input.connectionId, {
      accessToken: input.accessToken,
      ...(input.clientId ? { clientId: input.clientId } : {}),
      credentialKind: input.credentialKind,
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      ...(input.refreshToken ? { refreshToken: input.refreshToken } : {}),
    });
  }
}

function runtimeFixture(): {
  readonly broker: FixtureSecretBroker;
  readonly close: () => void;
  readonly repository: DeveloperIntelligenceRepository;
  readonly store: LocalStateStore;
} {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-github-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "github.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: new Uint8Array(32).fill(17),
        keyId: "github-test-key",
      }),
    },
    profileId: "github-test-profile",
  });
  return {
    broker: new FixtureSecretBroker(),
    close: () => {
      store.close();
      rmSync(directory, { force: true, recursive: true });
    },
    repository: new DeveloperIntelligenceRepository({
      manifests: [GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1],
      scope,
      store,
    }),
    store,
  };
}

/**
 * Evidence identity is content-addressed, so a later re-observation of an
 * unchanged repository must refresh freshness rather than collide with the
 * stored envelope. Every clock in this test advances, which is the only thing
 * that separates a real background sync from a pinned-clock fixture.
 */
test("re-observing unchanged content under a moving clock refreshes freshness", async () => {
  const fixture = runtimeFixture();
  const file = Buffer.from("export const value = 1;\n", "utf8");
  const fileSha = gitBlobSha(file);
  // A Response body can only be consumed once, so every sync needs its own.
  const freezeResponses = (): readonly Response[] => [
    jsonResponse(repositoryResponse()),
    jsonResponse(commitResponse()),
    jsonResponse({
      sha: treeSha,
      tree: [
        {
          mode: "100644",
          path: "src/value.ts",
          sha: fileSha,
          size: file.length,
          type: "blob",
        },
      ],
      truncated: false,
    }),
    archiveResponse({ "src/value.ts": file }),
  ];
  let current = NOW.getTime();
  const connector = new GitHubConnector({
    fetchImplementation: queuedFetch([
      jsonResponse(userResponse()),
      ...installationLookup(),
      jsonResponse(repositoryResponse()),
      jsonResponse(userResponse()),
      ...freezeResponses(),
      ...freezeResponses(),
    ]),
    now: () => new Date(current),
    scope,
    secretBroker: fixture.broker,
  });
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => new Date(current),
    repository: fixture.repository,
  });
  try {
    const connection = await connector.connectPersonalToken(token);
    runtime.registerConnection(connection, "register_moving_clock");
    const grant = await runtime.grantRepository({
      classificationCeiling: "internal",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_moving_clock",
      providerRepositoryId: "123",
    });
    const first = await runtime.syncRepository({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "sync_moving_clock_one",
    });
    const evidenceId = fixture.repository
      .listEvidence()
      .find((candidate) => candidate.kind === "file")?.id;
    assert.ok(evidenceId);
    const firstStaleAfter = fixture.repository
      .listEvidence()
      .find((candidate) => candidate.id === evidenceId)?.freshness.staleAfter;

    current += 30 * 60 * 1_000;
    const second = await runtime.syncRepository({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "sync_moving_clock_two",
    });

    assert.equal(second.id, first.id, "unchanged content keeps one identity");
    assert.equal(
      second.createdAt,
      first.createdAt,
      "the immutable snapshot keeps its original creation time",
    );
    const refreshed = fixture.repository
      .listEvidence()
      .find((candidate) => candidate.id === evidenceId);
    assert.ok(refreshed);
    assert.equal(
      Date.parse(refreshed.freshness.staleAfter) >
        Date.parse(firstStaleAfter ?? ""),
      true,
      "re-observation must extend freshness",
    );
    assert.doesNotThrow(() =>
      fixture.repository.readEvidence(evidenceId, new Date(current)),
    );
    const health = fixture.repository.grantHealth(grant.id);
    assert.equal(health?.lastSuccessfulSyncAt, new Date(current).toISOString());
    assert.equal(health?.status, "ready");
    assert.equal(
      fixture.repository.accountHealth(connection.profile.id),
      undefined,
    );
  } finally {
    fixture.close();
  }
});

test("a revoked connection denies reads but stays revocable", async () => {
  const fixture = runtimeFixture();
  const connector = githubConnector(
    fixture.broker,
    queuedFetch([jsonResponse(userResponse())]),
  );
  try {
    const connection = await connector.connectPersonalToken(token);
    assert.equal(fixture.broker.stored.has(connection.profile.id), true);
    const revoked: ConnectionProfileV1 = {
      ...connection.profile,
      status: "revoked",
    };
    await assert.rejects(
      () => connector.listRepositories(revoked),
      /outside the authenticated connector scope/,
    );
    // Credential deletion must remain possible so an interrupted disconnect
    // can be retried instead of stranding the token on disk forever.
    await connector.revoke(revoked);
    assert.equal(fixture.broker.stored.has(connection.profile.id), false);
    await assert.doesNotReject(() => connector.revoke(revoked));
  } finally {
    fixture.close();
  }
});

/**
 * Regression test for a real production bug: with no injected fetch
 * implementation (the actual desktop app's own configuration), the raw JSON
 * path forces `redirect: "manual"` deliberately, so a compromised or
 * malicious redirect can never silently carry this connector's bearer token
 * to another host. Octokit's own calls were, until fixed, routed through that
 * same manual-mode fetch - which is exactly wrong for the one Octokit
 * endpoint that legitimately redirects (the archive download, to
 * codeload.github.com): manual mode turned that redirect into a "successful"
 * response with an empty body instead of the tarball, which then failed to
 * decompress with an error that gave no hint the download was ever empty.
 * Every other test in this file injects its own fetch, which never exercises
 * this distinction at all - this is the one test that does not.
 */
test("Octokit's own calls are not forced into manual redirect mode, unlike the raw JSON path", async () => {
  const fixture = runtimeFixture();
  const redirectModes: (string | undefined)[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    redirectModes.push(init?.redirect);
    if (url.endsWith("/user")) return jsonResponse(userResponse());
    if (url.includes("/user/installations")) {
      return withUrl(jsonResponse({ installations: [], total_count: 0 }), url);
    }
    throw new Error(`Unexpected fetch ${url}`);
  }) as typeof fetch;
  try {
    const connector = new GitHubConnector({
      now: () => NOW,
      scope,
      secretBroker: fixture.broker,
    });
    const connection = await connector.connectPersonalToken(token);
    assert.equal(redirectModes[0], "manual", "the raw /user call");
    await connector.listRepositories(connection.profile);
    assert.ok(
      redirectModes.slice(1).every((mode) => mode !== "manual"),
      `Octokit's own calls must not be forced into manual redirect mode, got: ${redirectModes.join(", ")}`,
    );
  } finally {
    globalThis.fetch = realFetch;
    fixture.close();
  }
});

function githubConnector(
  broker: GitHubSecretBroker,
  fetchImplementation: GitHubFetchImplementation,
): GitHubConnector {
  return new GitHubConnector({
    fetchImplementation,
    now: () => NOW,
    scope,
    secretBroker: broker,
  });
}

function queuedFetch(
  responses: readonly Response[],
  simpleRequests?: { body: string; url: string }[],
  requests?: { body: string; headers: Headers; url: string }[],
): GitHubFetchImplementation {
  let index = 0;
  return async (input, init) => {
    simpleRequests?.push({ body: String(init.body ?? ""), url: input });
    requests?.push({
      body: String(init.body ?? ""),
      headers: new Headers(init.headers),
      url: input,
    });
    const response = responses[index++];
    if (!response) throw new Error(`Unexpected fetch ${input}`);
    return withUrl(response, input);
  };
}

/**
 * A bare `new Response(...)` always has `url: ""` - only a real fetch
 * implementation populates it from the request. Octokit's pagination plugin
 * resolves the next-page Link header against `response.url`, so a fixture
 * response routed through Octokit without this fails inside Octokit's own
 * internals rather than at the assertion that was meant to exercise it.
 */
function withUrl(response: Response, url: string): Response {
  Object.defineProperty(response, "url", { value: url });
  return response;
}

function jsonResponse(
  value: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json", ...headers },
    status: 200,
  });
}

/**
 * The tarball GitHub's archive endpoint would return for one commit, built by
 * hand rather than with a library so a test corpus matches exactly what
 * `extractTarGz` is contracted to read: an ustar entry per file, wrapped in
 * one "{owner}-{repo}-{sha}/" root directory that the connector strips.
 */
function archiveResponse(files: Record<string, Buffer>): Response {
  const BLOCK = 512;
  const entries = Object.entries(files).map(([path, content]) => {
    const header = Buffer.alloc(BLOCK);
    header.write(`archive/${path}`.slice(0, 100), 0, "utf8");
    header.write(
      content.byteLength.toString(8).padStart(11, "0"),
      124,
      "ascii",
    );
    header.write("0", 156, "ascii");
    header.write("ustar", 257, "ascii");
    const padded = Buffer.alloc(Math.ceil(content.byteLength / BLOCK) * BLOCK);
    content.copy(padded);
    return Buffer.concat([header, padded]);
  });
  const tar = Buffer.concat([...entries, Buffer.alloc(BLOCK * 2)]);
  return new Response(gzipSync(tar), {
    headers: { "content-type": "application/x-gzip" },
    status: 200,
  });
}

function userResponse(): Record<string, unknown> {
  return { id: 44, login: "founder" };
}

function repositoryResponse(isPrivate = false): Record<string, unknown> {
  return {
    default_branch: "main",
    full_name: "TheYorkshireCoder/Teyrin",
    html_url: "https://github.com/TheYorkshireCoder/Teyrin",
    id: 123,
    name: "Teyrin",
    owner: { login: "TheYorkshireCoder" },
    permissions: { admin: false, pull: true, push: false },
    private: isPrivate,
  };
}

/**
 * The installation lookup that now precedes any repository call.
 *
 * GitHub Apps cannot use /repositories/{id}, so the connector resolves
 * owner/name from the installation listing first. Cached per repository id,
 * so one pair covers a whole test.
 */
function installationLookup(): readonly Response[] {
  return [
    jsonResponse({
      installations: [{ id: 154151828 }],
      total_count: 1,
    }),
    jsonResponse({
      repositories: [repositoryResponse()],
      total_count: 1,
    }),
  ];
}

function commitResponse(): Record<string, unknown> {
  return {
    commit: {
      author: { date: "2030-02-01T10:00:00.000Z" },
      committer: { date: "2030-02-01T10:00:00.000Z" },
      message: "Implement bounded evidence",
      tree: { sha: treeSha },
    },
    parents: [],
    sha: commitSha,
  };
}

function githubProfile(): ConnectionProfileV1 {
  return {
    authType: "personal_token",
    capabilityManifestHash:
      GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash,
    capabilityManifestId: GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.id,
    checkedAt: NOW.toISOString(),
    connectedAt: NOW.toISOString(),
    contractVersion: "2026-08-14.1",
    createdAt: NOW.toISOString(),
    displayIdentity: "founder",
    id: "conn_gh_test",
    provider: "github",
    providerPrincipalId: "44",
    scope: accountScope,
    status: "connected",
  };
}

function githubGrant(profile: ConnectionProfileV1) {
  return {
    capabilityMethods: [
      "github.checks.read",
      "github.pull_request.snapshot",
      "github.repository.snapshot",
    ] as const,
    checkedAt: NOW.toISOString(),
    classificationCeiling: "confidential" as const,
    connectionId: profile.id,
    contractVersion: "2026-08-14.1" as const,
    displayName: "TheYorkshireCoder/Teyrin",
    grantedAt: NOW.toISOString(),
    id: "grant_gh_test",
    provider: "github" as const,
    providerParentResourceId: "TheYorkshireCoder",
    providerResourceId: "123",
    resourceKind: "github_repository" as const,
    scope,
    selectors: [],
    status: "active" as const,
  };
}

function permission(profile: ConnectionProfileV1, grantId: string) {
  const unsigned = {
    checkedAt: NOW.toISOString(),
    connectionId: profile.id,
    contractVersion: "2026-08-14.1" as const,
    providerPermissions: ["repository:pull"],
    providerPrincipalId: profile.providerPrincipalId ?? profile.displayIdentity,
    resourceGrantId: grantId,
    status: "active" as const,
  };
  return { ...unsigned, hash: developerPermissionSnapshotHashV1(unsigned) };
}

function gitBlobSha(bytes: Uint8Array): string {
  return createHash("sha1")
    .update(Buffer.from(`blob ${bytes.byteLength}\0`, "utf8"))
    .update(bytes)
    .digest("hex");
}

test("repositories come from the installation, not from what the user can see", async () => {
  const broker = new FixtureSecretBroker();
  const urls: { body: string; url: string }[] = [];
  const connector = new GitHubConnector({
    fetchImplementation: queuedFetch(
      [
        jsonResponse(userResponse()),
        jsonResponse({
          installations: [{ id: 154151828 }],
          total_count: 1,
        }),
        jsonResponse({
          repositories: [
            {
              default_branch: "main",
              full_name: "TheYorkshireCoder/Teyrin",
              html_url: "https://github.com/TheYorkshireCoder/Teyrin",
              id: 987,
              name: "Teyrin",
              owner: { login: "TheYorkshireCoder" },
              private: true,
            },
          ],
          total_count: 1,
        }),
      ],
      urls,
    ),
    now: () => NOW,
    scope,
    secretBroker: broker,
  });
  const connection = await seedConnection(connector);

  const repositories = await connector.listRepositories(connection);
  assert.deepEqual(
    repositories.map((repository) => repository.fullName),
    ["TheYorkshireCoder/Teyrin"],
  );
  // /user/repos answers what the signed-in person can see, which is not a
  // permission boundary and omits private repositories for an app with no
  // repository scope. Access comes from the installation, so that is read.
  assert.equal(
    urls.some((request) => request.url.includes("/user/repos")),
    false,
  );
  assert.equal(
    urls.some((request) => request.url.includes("/user/installations?")),
    true,
  );
  assert.equal(
    urls.some((request) =>
      request.url.includes("/user/installations/154151828/repositories"),
    ),
    true,
  );
});

test("a repository reachable through two installations is offered once", async () => {
  const broker = new FixtureSecretBroker();
  const repository = {
    default_branch: "main",
    full_name: "TheYorkshireCoder/Teyrin",
    html_url: "https://github.com/TheYorkshireCoder/Teyrin",
    id: 987,
    name: "Teyrin",
    owner: { login: "TheYorkshireCoder" },
    private: true,
  };
  const connector = new GitHubConnector({
    fetchImplementation: queuedFetch([
      jsonResponse(userResponse()),
      jsonResponse({
        installations: [{ id: 1 }, { id: 2 }],
        total_count: 2,
      }),
      jsonResponse({ repositories: [repository], total_count: 1 }),
      jsonResponse({ repositories: [repository], total_count: 1 }),
    ]),
    now: () => NOW,
    scope,
    secretBroker: broker,
  });
  const connection = await seedConnection(connector);

  // Listing it twice would offer the same grant twice.
  assert.equal((await connector.listRepositories(connection)).length, 1);
});
test("access summary reports each installation repository count", async () => {
  const broker = new FixtureSecretBroker();
  const shared = {
    default_branch: "main",
    full_name: "TheYorkshireCoder/Teyrin",
    html_url: "https://github.com/TheYorkshireCoder/Teyrin",
    id: 987,
    name: "Teyrin",
    owner: { login: "TheYorkshireCoder" },
    private: true,
  };
  const fieldRadar = {
    ...shared,
    full_name: "TheYorkshireCoder/FieldRadar",
    html_url: "https://github.com/TheYorkshireCoder/FieldRadar",
    id: 654,
    name: "FieldRadar",
  };
  const connector = new GitHubConnector({
    fetchImplementation: queuedFetch([
      jsonResponse(userResponse()),
      jsonResponse({
        installations: [{ id: 1 }, { id: 2 }],
        total_count: 2,
      }),
      jsonResponse({
        repositories: [shared, fieldRadar],
        total_count: 2,
      }),
      jsonResponse({ repositories: [shared], total_count: 1 }),
    ]),
    now: () => NOW,
    scope,
    secretBroker: broker,
  });
  const connection = await seedConnection(connector);

  assert.deepEqual(await connector.describeAccess(connection), {
    installations: 2,
    repositories: 2,
    repositoriesPerInstallation: [
      { installationId: "1", repositoryCount: 2 },
      { installationId: "2", repositoryCount: 1 },
    ],
  });
});

test("no installation is an answer, not a failure", async () => {
  const broker = new FixtureSecretBroker();
  const connector = new GitHubConnector({
    fetchImplementation: queuedFetch([
      jsonResponse(userResponse()),
      jsonResponse({ installations: [], total_count: 0 }),
    ]),
    now: () => NOW,
    scope,
    secretBroker: broker,
  });
  const connection = await seedConnection(connector);

  // Authorized but not installed is a distinct state from having no
  // credential, and the interface has to be able to tell them apart.
  assert.deepEqual(await connector.listRepositories(connection), []);
});

/** A connection made the simple way, so each test queues only what it asserts on. */
async function seedConnection(connector: GitHubConnector) {
  const result = await connector.connectPersonalToken(token);
  return result.profile;
}

test("an expiring token renews itself instead of dying overnight", async () => {
  const broker = new FixtureSecretBroker();
  let current = NOW.getTime();
  const urls: { body: string; url: string }[] = [];
  const connector = new GitHubConnector({
    fetchImplementation: queuedFetch(
      [
        jsonResponse({
          device_code: "device-code",
          expires_in: 900,
          interval: 1,
          user_code: "ABCD",
          verification_uri: "https://github.com/login/device",
        }),
        jsonResponse({
          access_token: token,
          expires_in: 28_800,
          refresh_token: "refresh-one",
          token_type: "bearer",
        }),
        jsonResponse(userResponse()),
        // Nine hours later the access token has aged out.
        jsonResponse({
          access_token: `${token}-renewed`,
          expires_in: 28_800,
          refresh_token: "refresh-two",
        }),
        jsonResponse({ installations: [], total_count: 0 }),
      ],
      urls,
    ),
    now: () => new Date(current),
    scope,
    secretBroker: broker,
  });

  const flow = await connector.beginDeviceFlow("Iv23lipublicclient");
  const result = await connector.pollDeviceFlow(flow.flowId);
  assert.equal(result.status, "connected");
  if (result.status !== "connected") return;

  current += 9 * 60 * 60 * 1_000;
  // Only the renewal matters here; what the listing then returns is covered
  // by the installation-scoped tests above.
  await connector
    .listRepositories(result.connection.profile)
    .catch(() => undefined);

  // Without renewal the connection simply stopped working overnight and the
  // only repair was signing in again, which is not a repair a person should
  // have to discover.
  assert.equal(
    urls.some(
      (request) =>
        request.url.includes("/login/oauth/access_token") &&
        request.body.includes("grant_type=refresh_token"),
    ),
    true,
    `requests were: ${urls.map((request) => request.url).join(" | ")}`,
  );
});

test("a token with life left in it is not renewed", async () => {
  const broker = new FixtureSecretBroker();
  const urls: { body: string; url: string }[] = [];
  const connector = new GitHubConnector({
    fetchImplementation: queuedFetch(
      [
        jsonResponse({
          device_code: "device-code",
          expires_in: 900,
          interval: 1,
          user_code: "ABCD",
          verification_uri: "https://github.com/login/device",
        }),
        jsonResponse({
          access_token: token,
          expires_in: 28_800,
          refresh_token: "refresh-one",
        }),
        jsonResponse(userResponse()),
        jsonResponse({ installations: [], total_count: 0 }),
      ],
      urls,
    ),
    now: () => NOW,
    scope,
    secretBroker: broker,
  });

  const flow = await connector.beginDeviceFlow("Iv23lipublicclient");
  const result = await connector.pollDeviceFlow(flow.flowId);
  if (result.status !== "connected") return;
  await connector
    .listRepositories(result.connection.profile)
    .catch(() => undefined);

  assert.equal(
    urls.some((request) => request.body.includes("grant_type=refresh_token")),
    false,
    "renewing a healthy token wastes a request and a refresh token",
  );
});

test("a provider-rejected token renews once and retries with the replacement", async () => {
  const broker = new FixtureSecretBroker();
  const requests: { body: string; headers: Headers; url: string }[] = [];
  const connector = new GitHubConnector({
    fetchImplementation: queuedFetch(
      [
        jsonResponse(userResponse()),
        new Response("", { status: 401 }),
        jsonResponse({
          access_token: `${token}-renewed`,
          expires_in: 28_800,
          refresh_token: "refresh-two",
        }),
        jsonResponse({ installations: [], total_count: 0 }),
      ],
      undefined,
      requests,
    ),
    now: () => NOW,
    scope,
    secretBroker: broker,
  });
  const connection = await seedConnection(connector);
  broker.credentials.set(connection.id, {
    accessToken: token,
    clientId: "Iv23lipublicclient",
    expiresAt: new Date(NOW.getTime() + 60 * 60 * 1_000).toISOString(),
    refreshToken: "refresh-one",
  });

  assert.deepEqual(await connector.listRepositories(connection), []);
  const installationRequests = requests.filter((request) =>
    request.url.includes("/user/installations?"),
  );
  // Octokit's own default auth strategy formats an opaque token as
  // `token <token>`, not `Bearer <token>` - a scheme GitHub's API accepts
  // equally for this token type, so this is Octokit's own default rather
  // than something this connector chooses.
  assert.deepEqual(
    installationRequests.map((request) => request.headers.get("authorization")),
    [`token ${token}`, `token ${token}-renewed`],
  );
  assert.equal(
    requests.filter((request) =>
      request.body.includes("grant_type=refresh_token"),
    ).length,
    1,
  );
});

test("repository review retries the whole uncommitted snapshot after token renewal", async () => {
  const fixture = runtimeFixture();
  const requests: { body: string; headers: Headers; url: string }[] = [];
  const connector = new GitHubConnector({
    fetchImplementation: queuedFetch(
      [
        jsonResponse(userResponse()),
        ...installationLookup(),
        jsonResponse(repositoryResponse()),
        jsonResponse(userResponse()),
        jsonResponse(repositoryResponse()),
        new Response("", { status: 401 }),
        jsonResponse({
          access_token: `${token}-renewed`,
          expires_in: 28_800,
          refresh_token: "refresh-two",
        }),
        jsonResponse(repositoryResponse()),
        jsonResponse(commitResponse()),
        jsonResponse({ sha: treeSha, tree: [], truncated: false }),
        archiveResponse({}),
      ],
      undefined,
      requests,
    ),
    now: () => NOW,
    scope,
    secretBroker: fixture.broker,
  });
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => NOW,
    repository: fixture.repository,
  });
  try {
    const connection = await connector.connectPersonalToken(token);
    fixture.broker.credentials.set(connection.profile.id, {
      accessToken: token,
      clientId: "Iv23lipublicclient",
      expiresAt: new Date(NOW.getTime() + 60 * 60 * 1_000).toISOString(),
      refreshToken: "refresh-one",
    });
    runtime.registerConnection(connection, "register_rejected_token");
    const grant = await runtime.grantRepository({
      classificationCeiling: "internal",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_rejected_token",
      providerRepositoryId: "123",
    });

    await runtime.syncRepository({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "sync_rejected_token",
    });

    assert.equal(fixture.repository.listSnapshots().length, 1);
    assert.equal(fixture.repository.listEvidence().length, 2);
    const commitRequests = requests.filter((request) =>
      request.url.includes("/commits/main"),
    );
    assert.deepEqual(
      commitRequests.map((request) => request.headers.get("authorization")),
      [`Bearer ${token}`, `Bearer ${token}-renewed`],
    );
  } finally {
    fixture.close();
  }
});

test("concurrent rejected reads share one rotating refresh-token exchange", async () => {
  const broker = new FixtureSecretBroker();
  let rejectedRequests = 0;
  let refreshRequests = 0;
  let releaseRejected!: () => void;
  const bothRejected = new Promise<void>((resolve) => {
    releaseRejected = resolve;
  });
  const connector = new GitHubConnector({
    fetchImplementation: async (url, init) => {
      if (url.endsWith("/user")) return jsonResponse(userResponse());
      if (url.includes("/login/oauth/access_token")) {
        refreshRequests += 1;
        return jsonResponse({
          access_token: `${token}-renewed`,
          expires_in: 28_800,
          refresh_token: "refresh-two",
        });
      }
      if (url.includes("/user/installations?")) {
        // Octokit's own default auth strategy sends `token <token>`, not
        // `Bearer <token>`.
        const authorization = new Headers(init.headers).get("authorization");
        if (authorization === `token ${token}`) {
          rejectedRequests += 1;
          if (rejectedRequests === 2) releaseRejected();
          await bothRejected;
          return new Response("", { status: 401 });
        }
        assert.equal(authorization, `token ${token}-renewed`);
        return withUrl(
          jsonResponse({ installations: [], total_count: 0 }),
          url,
        );
      }
      throw new Error(`Unexpected fetch ${url}`);
    },
    now: () => NOW,
    scope,
    secretBroker: broker,
  });
  const connection = await seedConnection(connector);
  broker.credentials.set(connection.id, {
    accessToken: token,
    clientId: "Iv23lipublicclient",
    expiresAt: new Date(NOW.getTime() + 60 * 60 * 1_000).toISOString(),
    refreshToken: "refresh-one",
  });

  const results = await Promise.all([
    connector.listRepositories(connection),
    connector.listRepositories(connection),
  ]);
  assert.deepEqual(results, [[], []]);
  assert.equal(rejectedRequests, 2);
  assert.equal(refreshRequests, 1);
});

test("disconnect cannot be undone by an in-flight token renewal", async () => {
  const broker = new FixtureSecretBroker();
  let markRefreshStarted!: () => void;
  let releaseRefresh!: () => void;
  const refreshStarted = new Promise<void>((resolve) => {
    markRefreshStarted = resolve;
  });
  const refreshReleased = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  const connector = new GitHubConnector({
    fetchImplementation: async (url) => {
      if (url.endsWith("/user")) return jsonResponse(userResponse());
      if (url.includes("/login/oauth/access_token")) {
        markRefreshStarted();
        await refreshReleased;
        return jsonResponse({
          access_token: `${token}-renewed`,
          expires_in: 28_800,
          refresh_token: "refresh-two",
        });
      }
      if (url.includes("/user/installations?")) {
        return new Response("", { status: 401 });
      }
      throw new Error(`Unexpected fetch ${url}`);
    },
    now: () => NOW,
    scope,
    secretBroker: broker,
  });
  const connection = await seedConnection(connector);
  broker.credentials.set(connection.id, {
    accessToken: token,
    clientId: "Iv23lipublicclient",
    expiresAt: new Date(NOW.getTime() + 60 * 60 * 1_000).toISOString(),
    refreshToken: "refresh-one",
  });

  const read = connector.listRepositories(connection);
  await refreshStarted;
  const revoke = connector.revoke(connection);
  releaseRefresh();

  await assert.rejects(
    read,
    (error: unknown) =>
      error instanceof GitHubConnectorError && error.code === "token_expired",
  );
  await revoke;
  assert.equal(broker.credentials.has(connection.id), false);
  assert.equal(broker.stored.has(connection.id), false);
});

test("a rejected personal token fails safely without a refresh loop", async () => {
  const broker = new FixtureSecretBroker();
  let providerRequests = 0;
  const connector = new GitHubConnector({
    fetchImplementation: async (url) => {
      providerRequests += 1;
      if (url.endsWith("/user")) return jsonResponse(userResponse());
      return new Response("provider secret detail", { status: 401 });
    },
    now: () => NOW,
    scope,
    secretBroker: broker,
  });
  const connection = await seedConnection(connector);

  await assert.rejects(
    connector.listRepositories(connection),
    (error: unknown) =>
      error instanceof GitHubConnectorError &&
      error.code === "token_expired" &&
      !error.message.includes("provider secret detail"),
  );
  assert.equal(providerRequests, 2, "one connect request and one failed read");
});

/**
 * base64 inflates raw bytes by 4/3, so a file just over 192 KB raw becomes
 * just over 256 KB of base64 text. requiredString's fixed 256 KB character cap
 * - meant for ordinary short fields like logins and refs - used to intercept
 * content that size before the blob's own, correctly larger, bound was ever
 * reached, failing sync for a file well inside the intended limit.
 */
test("a file near 200 KB syncs rather than tripping a hidden inner cap", async () => {
  const fixture = runtimeFixture();
  // 200,000 raw bytes: comfortably under the 256 KB file limit, but its base64
  // form (~266,667 characters) exceeds the 256 KB character cap that used to
  // gate every call to requiredString, GitHub content included.
  const file = Buffer.alloc(200_000, "a");
  const fileSha = gitBlobSha(file);
  const connector = new GitHubConnector({
    fetchImplementation: queuedFetch([
      jsonResponse(userResponse()),
      ...installationLookup(),
      jsonResponse(repositoryResponse()),
      jsonResponse(userResponse()),
      jsonResponse(repositoryResponse()),
      jsonResponse(commitResponse()),
      jsonResponse({
        sha: treeSha,
        tree: [
          {
            mode: "100644",
            path: "large-file.bin",
            sha: fileSha,
            size: file.length,
            type: "blob",
          },
        ],
        truncated: false,
      }),
      archiveResponse({ "large-file.bin": file }),
    ]),
    now: () => NOW,
    scope,
    secretBroker: fixture.broker,
  });
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => NOW,
    repository: fixture.repository,
  });
  try {
    const connection = await connector.connectPersonalToken(token);
    runtime.registerConnection(connection, "register_large_file");
    const grant = await runtime.grantRepository({
      classificationCeiling: "internal",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_large_file",
      providerRepositoryId: "123",
    });
    const snapshot = await runtime.syncRepository({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "sync_large_file",
    });
    assert.equal(snapshot.status, "complete");
    const evidence = fixture.repository
      .listEvidence()
      .find((candidate) => candidate.kind === "file");
    // sizeBytes is the serialized evidence envelope, not the raw file, so it
    // is checked as present and in the right range rather than pinned exactly.
    assert.ok(evidence, "the 200 KB file must be committed as evidence");
    assert.ok(
      evidence.sizeBytes >= file.length,
      "the committed payload must contain at least the file's own bytes",
    );
  } finally {
    fixture.close();
  }
});

test("repository calls use owner/name, never the by-id endpoint", async () => {
  const fixture = runtimeFixture();
  const urls: { body: string; url: string }[] = [];
  const connector = new GitHubConnector({
    fetchImplementation: queuedFetch(
      [
        jsonResponse(userResponse()),
        ...installationLookup(),
        jsonResponse(repositoryResponse()),
        jsonResponse(userResponse()),
      ],
      urls,
    ),
    now: () => NOW,
    scope,
    secretBroker: fixture.broker,
  });
  try {
    const connection = await connector.connectPersonalToken(token);
    await connector.inspectRepository(connection.profile, "123");

    // GitHub Apps are refused on /repositories/{id}; the documented path for a
    // user-to-server token is /repos/{owner}/{repo}. Using the by-id form made
    // every grant and every sync fail with access denied while the
    // installation listing succeeded.
    assert.equal(
      urls.some((request) => /\/repositories\/\d+/u.test(request.url)),
      false,
      "the by-id endpoint must never be called",
    );
    assert.equal(
      urls.some((request) =>
        request.url.includes("/repos/TheYorkshireCoder/Teyrin"),
      ),
      true,
    );
  } finally {
    fixture.close();
  }
});

test("a revoked grant does not bar the repository for ever", async () => {
  const fixture = runtimeFixture();
  const connector = githubConnector(
    fixture.broker,
    queuedFetch([
      jsonResponse(userResponse()),
      ...installationLookup(),
      jsonResponse(repositoryResponse()),
      jsonResponse(userResponse()),
      jsonResponse(repositoryResponse()),
      jsonResponse(userResponse()),
    ]),
  );
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => NOW,
    repository: fixture.repository,
  });
  try {
    const connection = await connector.connectPersonalToken(token);
    runtime.registerConnection(connection, "register_regrant");
    const first = await runtime.grantRepository({
      classificationCeiling: "internal",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_regrant_one",
      providerRepositoryId: "123",
    });

    // A provider error - including a transient one - withdraws the grant.
    fixture.repository.revokeGrant(
      first.id,
      NOW.toISOString(),
      "revoke_regrant",
    );

    const second = await runtime.grantRepository({
      classificationCeiling: "internal",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_regrant_two",
      providerRepositoryId: "123",
    });

    // Granting again is a new decision with its own identity. Reusing the
    // withdrawn one barred that connection from the repository permanently.
    assert.notEqual(second.id, first.id);
    assert.equal(second.status, "active");
    assert.equal(
      fixture.repository.listGrants().find((grant) => grant.id === first.id)
        ?.status,
      "revoked",
      "the withdrawn record must survive intact",
    );
  } finally {
    fixture.close();
  }
});

test("a snapshot survives an Actions permission this app does not hold", async () => {
  const fixture = runtimeFixture();
  const file = Buffer.from("export const value = 1;\n", "utf8");
  const fileSha = gitBlobSha(file);
  const connector = githubConnector(
    fixture.broker,
    queuedFetch([
      jsonResponse(userResponse()),
      ...installationLookup(),
      jsonResponse(repositoryResponse()),
      jsonResponse(userResponse()),
      jsonResponse(repositoryResponse()),
      jsonResponse(commitResponse()),
      jsonResponse({
        sha: treeSha,
        tree: [
          {
            mode: "100644",
            path: "src/value.ts",
            sha: fileSha,
            size: file.length,
            type: "blob",
          },
        ],
        truncated: false,
      }),
      archiveResponse({ "src/value.ts": file }),
      jsonResponse({ check_runs: [], total_count: 0 }),
      // Reading CI history needs the Actions permission, which this app does
      // not request: it is not needed to review code.
      new Response(
        JSON.stringify({ message: "Resource not accessible by integration" }),
        { headers: { "content-type": "application/json" }, status: 403 },
      ),
    ]),
  );
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => NOW,
    repository: fixture.repository,
  });
  try {
    const connection = await connector.connectPersonalToken(token);
    runtime.registerConnection(connection, "register_actions");
    const grant = await runtime.grantRepository({
      classificationCeiling: "internal",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_actions",
      providerRepositoryId: "123",
    });
    const snapshot = await runtime.syncRepository({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "sync_actions",
      includeChecks: true,
    });

    // The readable half is kept and the snapshot completes; failing the whole
    // review because one optional endpoint was refused threw away the code
    // that was reviewable.
    assert.equal(snapshot.status, "complete");
    const check = fixture.repository
      .listEvidence()
      .find((candidate) => candidate.kind === "check");
    assert.ok(check, "check evidence must still be committed");
    assert.equal(
      check.truncation.truncated,
      true,
      "the omitted workflow half must be recorded, not implied complete",
    );
  } finally {
    fixture.close();
  }
});

test("a private repository is classified confidential", async () => {
  const fixture = runtimeFixture();
  const file = Buffer.from("export const value = 1;", "utf8");
  const fileSha = gitBlobSha(file);
  const connector = githubConnector(
    fixture.broker,
    queuedFetch([
      jsonResponse(userResponse()),
      ...installationLookup(),
      jsonResponse(repositoryResponse(true)),
      jsonResponse(userResponse()),
      jsonResponse(repositoryResponse(true)),
      jsonResponse(commitResponse()),
      jsonResponse({
        sha: treeSha,
        tree: [
          {
            mode: "100644",
            path: "src/value.ts",
            sha: fileSha,
            size: file.length,
            type: "blob",
          },
        ],
        truncated: false,
      }),
      archiveResponse({ "src/value.ts": file }),
    ]),
  );
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => NOW,
    repository: fixture.repository,
  });
  try {
    const connection = await connector.connectPersonalToken(token);
    runtime.registerConnection(connection, "register_classification");
    const grant = await runtime.grantRepository({
      // The grant may carry up to confidential; that is a ceiling, not a label.
      classificationCeiling: "confidential",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_classification",
      providerRepositoryId: "123",
    });
    await runtime.syncRepository({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "sync_classification",
    });

    // Provider privacy, not a renderer or grant label, owns this decision.
    const evidence = fixture.repository
      .listEvidence()
      .find((candidate) => candidate.kind === "file");
    assert.ok(evidence);
    assert.equal(evidence.classification, "confidential");
  } finally {
    fixture.close();
  }
});

test("a lower grant ceiling cannot declassify repository evidence", async () => {
  const fixture = runtimeFixture();
  const file = Buffer.from("export const value = 1;", "utf8");
  const fileSha = gitBlobSha(file);
  const connector = githubConnector(
    fixture.broker,
    queuedFetch([
      jsonResponse(userResponse()),
      ...installationLookup(),
      jsonResponse(repositoryResponse()),
      jsonResponse(userResponse()),
      jsonResponse(repositoryResponse()),
      jsonResponse(commitResponse()),
      jsonResponse({
        sha: treeSha,
        tree: [
          {
            mode: "100644",
            path: "src/value.ts",
            sha: fileSha,
            size: file.length,
            type: "blob",
          },
        ],
        truncated: false,
      }),
      archiveResponse({ "src/value.ts": file }),
    ]),
  );
  const runtime = new GitHubDevelopmentRuntime({
    connector,
    now: () => NOW,
    repository: fixture.repository,
  });
  try {
    const connection = await connector.connectPersonalToken(token);
    runtime.registerConnection(connection, "register_public");
    const grant = await runtime.grantRepository({
      classificationCeiling: "public",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_public",
      providerRepositoryId: "123",
    });
    await assert.rejects(
      runtime.syncRepository({
        connectionId: connection.profile.id,
        grantId: grant.id,
        idempotencyKey: "sync_public",
      }),
      /classification ceiling/,
    );
    assert.equal(fixture.repository.listEvidence().length, 0);
  } finally {
    fixture.close();
  }
});
