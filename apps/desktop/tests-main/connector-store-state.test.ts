import assert from "node:assert/strict";
import test from "node:test";

import type { DeveloperConnectorStateV2 } from "@teyrin/developer-intelligence";

import {
  safeConnectorStoreState,
  summariseConnections,
  type DeveloperConnectorStoreStateV1,
} from "../src/main/connector-store-state.js";

test("connector Store projection omits canonical scope and provider authority", () => {
  const internal = {
    accounts: [
      {
        displayIdentity: "team@example.test",
        id: "connection_github_1",
        principal: { tenantId: "tenant-secret", userId: "user-secret" },
        provider: "github",
        status: "connected",
      },
    ],
    generations: [],
    grants: [
      {
        capabilityMethods: ["repository.read"],
        connectionId: "connection_github_1",
        displayName: "Teyrin",
        id: "grant_github_1",
        provider: "github",
        providerResourceId: "private-provider-resource-id",
        resourceKind: "github.repository",
        scope: {
          tenantId: "tenant-secret",
          userId: "user-secret",
          workspaceId: "workspace-secret",
        },
        status: "active",
      },
    ],
    health: [
      {
        checkedAt: "2026-08-20T10:00:00.000Z",
        connectionId: "connection_github_1",
        correlationId: "provider-correlation-secret",
        contractVersion: 2,
        lifecycle: "ready",
        provider: "github",
        resourceCount: 1,
      },
    ],
    manifests: [{ manifestHash: "manifest-secret" }],
  } as unknown as DeveloperConnectorStateV2;

  const safe = safeConnectorStoreState(internal);

  assert.deepEqual(safe.accounts, [
    {
      displayIdentity: "team@example.test",
      id: "connection_github_1",
      provider: "github",
      status: "connected",
    },
  ]);
  assert.deepEqual(safe.grants, [
    {
      connectionId: "connection_github_1",
      displayName: "Teyrin",
      id: "grant_github_1",
      provider: "github",
      resourceKind: "github.repository",
      status: "active",
    },
  ]);
  const serialised = JSON.stringify(safe);
  for (const forbidden of [
    "tenant-secret",
    "user-secret",
    "workspace-secret",
    "private-provider-resource-id",
    "repository.read",
    "manifest-secret",
    "provider-correlation-secret",
  ]) {
    assert.equal(serialised.includes(forbidden), false, forbidden);
  }
});

test("each provider account becomes one record with one status", () => {
  const developer: DeveloperConnectorStoreStateV1 = {
    accounts: [
      {
        displayIdentity: "old",
        id: "conn_gh_old",
        provider: "github",
        status: "connected",
      },
      {
        displayIdentity: "me",
        id: "conn_gh",
        provider: "github",
        status: "connected",
      },
      {
        displayIdentity: "Notion workspace",
        id: "conn_nt",
        provider: "notion",
        status: "connected",
      },
      {
        displayIdentity: "acme",
        id: "conn_sentry_gone",
        provider: "sentry",
        status: "revoked",
      },
    ],
    grants: [
      {
        connectionId: "conn_nt",
        displayName: "Plans",
        id: "grant_nt",
        provider: "notion",
        resourceKind: "notion_page_root",
        status: "active",
      },
      {
        connectionId: "conn_nt",
        displayName: "Old",
        id: "grant_old",
        provider: "notion",
        resourceKind: "notion_page_root",
        status: "revoked",
      },
    ],
    health: [
      {
        checkedAt: "2026-10-22T09:00:00.000Z",
        connectionId: "conn_nt",
        error: {
          recoveryAction: "reconnect",
          safeMessage: "Notion asked to sign in again.",
        },
        lifecycle: "reconnect_required",
        provider: "notion",
        resourceCount: 1,
      },
    ],
  };
  const google: DeveloperConnectorStoreStateV1 = {
    accounts: [
      {
        displayIdentity: "me@example.com",
        id: "conn_google",
        provider: "google",
        status: "connected",
      },
    ],
    grants: [],
    health: [
      {
        checkedAt: "2026-10-22T09:00:00.000Z",
        connectionId: "conn_google",
        lastSuccessfulSyncAt: "2026-10-22T08:00:00.000Z",
        lifecycle: "ready",
        provider: "google",
        resourceCount: 2,
      },
    ],
  };
  const summaries = summariseConnections({
    developer,
    github: {
      account: {
        connectionId: "conn_gh",
        displayIdentity: "me",
        state: "signed_in",
      },
      discovery: { readableRepositoryCount: 0, state: "select_repositories" },
    },
    google,
  });
  assert.deepEqual(
    summaries.map((summary) => [
      summary.provider,
      summary.connectionId,
      summary.lifecycle,
      summary.status,
    ]),
    [
      ["github", "conn_gh", "connected_no_resources", "connected"],
      ["notion", "conn_nt", "reconnect_required", "needs_reauth"],
      ["google", "conn_google", "ready", "connected"],
    ],
    "GitHub uses main's canonical account; a revoked account has no record",
  );
  assert.equal(
    summaries[0]?.detail,
    "Choose which repositories Teyrin may read on GitHub.",
  );
  assert.equal(summaries[1]?.detail, "Notion asked to sign in again.");
  assert.deepEqual(summaries[1]?.resources, [
    { displayName: "Plans", id: "grant_nt", kind: "notion_page_root" },
  ]);
  assert.equal(summaries[2]?.lastSyncedAt, "2026-10-22T08:00:00.000Z");
});

test("GitHub's first repository check shows as syncing, not needing attention", () => {
  const account = {
    connectionId: "conn_gh",
    displayIdentity: "me",
    state: "signed_in",
  };
  const developer: DeveloperConnectorStoreStateV1 = {
    accounts: [
      {
        displayIdentity: "me",
        id: "conn_gh",
        provider: "github",
        status: "connected",
      },
    ],
    grants: [],
    health: [],
  };
  const checking = summariseConnections({
    developer,
    github: {
      account,
      discovery: {
        readableRepositoryCount: 0,
        refreshing: true,
        state: "degraded",
      },
    },
  });
  assert.equal(checking[0]?.lifecycle, "syncing");
  assert.equal(checking[0]?.status, "connected");
  const failed = summariseConnections({
    developer,
    github: {
      account,
      discovery: {
        readableRepositoryCount: 0,
        refreshing: false,
        state: "degraded",
      },
    },
  });
  assert.equal(failed[0]?.lifecycle, "degraded");
  assert.equal(failed[0]?.status, "error");
});
