import assert from "node:assert/strict";
import test from "node:test";

import {
  deriveCloudOwnerId,
  fetchCloudConnectorAccessToken,
  isGoogleCloudConnectorsEnabled,
  listPromotedCloudConnectors,
  migrateCloudOwner,
  normalizeCloudConnectorId,
  promoteConnectorToCloud,
  revokeCloudConnector,
  validateCloudOwnerId,
} from "../src/main/connected-services.js";
import { McpHub, type McpServerConfigV1 } from "../src/main/mcp-hub.js";

const TEST_LICENCE = "teyrin-test-licence-token-v1";
const TEST_SERVICE_URL = "https://sync.teyrin.app";
const TEST_OWNER_ID = deriveCloudOwnerId("test-desktop-owner-seed-1");

test("Phase B: promoteConnectorToCloud posts exact OAuth bundle for Microsoft 365, GitHub, Notion, Linear, Stripe, and Remote HTTPS MCP with X-Teyrin-Owner-Id and X-Teyrin-Platform", async () => {
  const requests: {
    readonly auth: string | null;
    readonly body: Record<string, unknown>;
    readonly method: string;
    readonly ownerId: string | null;
    readonly platform: string | null;
    readonly url: string;
  }[] = [];

  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : {};
    requests.push({
      auth: headers.get("Authorization"),
      body,
      method: init?.method ?? "GET",
      ownerId: headers.get("X-Teyrin-Owner-Id"),
      platform: headers.get("X-Teyrin-Platform"),
      url,
    });
    const idMatch = /\/v1\/cloud-connectors\/([^/]+)\/promote$/u.exec(url);
    const connectorId = idMatch?.[1] ?? "unknown";
    return Response.json({
      connector: {
        connectorId,
        displayName: String(body["displayName"] ?? connectorId),
        enabled: true,
        ...(typeof body["endpointUrl"] === "string"
          ? { endpointUrl: body["endpointUrl"] }
          : {}),
        executionBadge: "Via Teyrin Cloud",
        hasRefreshToken: Boolean(
          (body["oauthBundle"] as Record<string, unknown> | undefined)?.[
            "refreshToken"
          ],
        ),
        hasSecret: true,
        providerKind: body["providerKind"],
        revision: 1,
        tools: [],
        updatedAt: "2026-12-29T16:00:00.000Z",
        zdrRequired: body["providerKind"] === "google_workspace",
      },
      ok: true,
      promoted: true,
    });
  };

  // 1. Microsoft 365 with full OAuth bundle (including refresh token + tokenEndpoint + clientId)
  const msAccessSample = ["ms", "access", "token", "sample"].join("-");
  const msRefreshSample = ["ms", "refresh", "token", "sample"].join("-");
  const msOAuthExchangeUrl =
    "https://login.microsoftonline.com/common/oauth2/v2.0/token";
  const mcpOAuthExchangeUrl = "https://auth.example.com/oauth/token";
  const msRes = await promoteConnectorToCloud({
    connectorId: "microsoft",
    displayName: "Microsoft 365 (owner@example.com)",
    explicitOptIn: true,
    fetcher,
    licenceToken: TEST_LICENCE,
    oauthBundle: {
      accessToken: msAccessSample,
      clientId: "00000000-0000-4000-8000-000000000001",
      expiresAt: "2026-12-29T17:00:00.000Z",
      refreshToken: msRefreshSample,
      scope: "User.Read Mail.Read Calendars.Read",
      tokenEndpoint: msOAuthExchangeUrl,
    },
    ownerId: TEST_OWNER_ID,
    platform: "macos",
    providerKind: "microsoft_365",
    serviceUrl: TEST_SERVICE_URL,
  });
  assert.equal(msRes.ok, true);
  assert.equal(msRes.promoted, true);
  assert.equal(msRes.connector.connectorId, "microsoft_365");
  assert.equal(msRes.connector.executionBadge, "Via Teyrin Cloud");
  assert.equal(msRes.connector.hasRefreshToken, true);
  assert.equal(
    requests[0]?.url,
    "https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/promote",
  );
  assert.equal(requests[0]?.auth, `Bearer ${TEST_LICENCE}`);
  assert.equal(requests[0]?.ownerId, TEST_OWNER_ID);
  assert.equal(requests[0]?.platform, "macos");
  assert.equal(requests[0]?.body["explicitOptIn"], true);
  assert.equal(requests[0]?.body["providerKind"], "microsoft_365");
  assert.deepEqual(requests[0]?.body["oauthBundle"], {
    accessToken: msAccessSample,
    clientId: "00000000-0000-4000-8000-000000000001",
    expiresAt: "2026-12-29T17:00:00.000Z",
    refreshToken: msRefreshSample,
    scope: "User.Read Mail.Read Calendars.Read",
    tokenEndpoint: msOAuthExchangeUrl,
  });

  // 2. GitHub, Notion, Linear, Stripe, and Remote HTTPS MCP
  for (const scenario of [
    {
      connectorId: "github",
      oauthBundle: {
        accessToken: ["gh", "oauth", "access", "token"].join("-"),
      },
      providerKind: "github" as const,
    },
    {
      connectorId: "notion",
      oauthBundle: {
        accessToken: ["ntn", "oauth", "access", "token"].join("-"),
      },
      providerKind: "notion" as const,
    },
    {
      connectorId: "linear",
      secret: ["lin", "api", "token", "sample"].join("-"),
      providerKind: "linear" as const,
    },
    {
      connectorId: "stripe",
      secret: ["stripe", "restricted", "key", "sample"].join("-"),
      providerKind: "stripe" as const,
    },
    {
      connectorId: "mcp_custom_crm",
      endpointUrl: "https://mcp.example.com/v1/mcp",
      oauthBundle: {
        accessToken: ["mcp", "access", "token"].join("-"),
        clientId: "mcp-client-1",
        refreshToken: ["mcp", "refresh", "token"].join("-"),
        tokenEndpoint: mcpOAuthExchangeUrl,
      },
      providerKind: "remote_mcp" as const,
    },
  ]) {
    const promoted = await promoteConnectorToCloud({
      ...scenario,
      displayName: scenario.connectorId,
      explicitOptIn: true,
      fetcher,
      licenceToken: TEST_LICENCE,
      ownerId: TEST_OWNER_ID,
      platform: "macos",
      serviceUrl: TEST_SERVICE_URL,
    });
    assert.equal(promoted.promoted, true);
    assert.equal(promoted.connector.connectorId, scenario.connectorId);
  }
  assert.equal(requests.length, 6);
  for (const req of requests) {
    assert.equal(req.ownerId, TEST_OWNER_ID);
    assert.equal(req.platform, "macos");
  }
});

test("Phase B: explicitOptIn, Google Workspace CASA gate, and SSRF endpoint checks fail closed", async () => {
  let networkCalls = 0;
  const countingFetcher: typeof fetch = async () => {
    networkCalls += 1;
    return Response.json(
      {
        error: "google_cloud_connectors_disabled",
        message: "Google Workspace cloud connectors are disabled.",
      },
      { status: 403 },
    );
  };

  assert.equal(isGoogleCloudConnectorsEnabled(undefined, {}), false);
  assert.equal(
    isGoogleCloudConnectorsEnabled(undefined, {
      TEYRIN_GOOGLE_CLOUD_CONNECTORS_ENABLED: "true",
    }),
    true,
  );
  assert.equal(normalizeCloudConnectorId("gmail"), "google_workspace");

  // 1. Refuses silent promotion without explicitOptIn: true
  await assert.rejects(
    () =>
      promoteConnectorToCloud({
        connectorId: "github",
        explicitOptIn: false,
        fetcher: countingFetcher,
        licenceToken: TEST_LICENCE,
        oauthBundle: { accessToken: "tok" },
        providerKind: "github",
        serviceUrl: TEST_SERVICE_URL,
      }),
    /explicit opt-in/iu,
  );

  // 2. Google Workspace stays strictly desktop-only by default (zero network calls!)
  await assert.rejects(
    () =>
      promoteConnectorToCloud({
        connectorId: "google_workspace",
        explicitOptIn: true,
        fetcher: countingFetcher,
        licenceToken: TEST_LICENCE,
        oauthBundle: { accessToken: "goog-tok" },
        providerKind: "google_workspace",
        serviceUrl: TEST_SERVICE_URL,
      }),
    /CASA/u,
  );
  assert.equal(networkCalls, 0);

  // 3. Even when local flag is enabled, server 403 CASA gate produces a clear error
  await assert.rejects(
    () =>
      promoteConnectorToCloud({
        connectorId: "google_workspace",
        explicitOptIn: true,
        fetcher: countingFetcher,
        googleCloudConnectorsEnabled: true,
        licenceToken: TEST_LICENCE,
        oauthBundle: { accessToken: "goog-tok" },
        providerKind: "google_workspace",
        serviceUrl: TEST_SERVICE_URL,
      }),
    /CASA/u,
  );
  assert.equal(networkCalls, 1);

  // 4. Rejects private / localhost / non-HTTPS Remote MCP endpoints before any fetch
  for (const badUrl of [
    "http://mcp.example.com/mcp",
    "https://localhost/mcp",
    "https://127.0.0.1/mcp",
    "https://192.168.1.10/mcp",
    "https://mcp.example.com:8443/mcp",
  ]) {
    await assert.rejects(() =>
      promoteConnectorToCloud({
        connectorId: "mcp_bad",
        endpointUrl: badUrl,
        explicitOptIn: true,
        fetcher: countingFetcher,
        licenceToken: TEST_LICENCE,
        secret: "tok",
        providerKind: "remote_mcp",
        serviceUrl: TEST_SERVICE_URL,
      }),
    );
  }
  assert.equal(networkCalls, 1);
});

test("Phase B + Finding 2/4: revokeCloudConnector calls /demote FIRST with X-Teyrin-Owner-Id + falls back to DELETE cleanly, and list/access-token send owner headers", async () => {
  const seen: string[] = [];
  const seenOwnerIds: (string | null)[] = [];
  const seenPlatforms: (string | null)[] = [];
  const handedBackAccess = ["ms", "handed", "back", "access"].join("-");
  const handedBackRefresh = ["ms", "handed", "back", "refresh"].join("-");

  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    seen.push(`${method} ${url}`);
    seenOwnerIds.push(headers.get("X-Teyrin-Owner-Id"));
    seenPlatforms.push(headers.get("X-Teyrin-Platform"));

    if (
      method === "POST" &&
      url.endsWith("/v1/cloud-connectors/microsoft_365/demote")
    ) {
      return Response.json({
        deleted: true,
        oauthBundle: {
          accessToken: handedBackAccess,
          expiresAt: "2026-12-29T18:00:00.000Z",
          refreshToken: handedBackRefresh,
        },
        ok: true,
      });
    }
    if (
      method === "POST" &&
      url.endsWith("/v1/cloud-connectors/github/demote")
    ) {
      return Response.json(
        { error: "static_secret_not_exportable" },
        { status: 403 },
      );
    }
    if (method === "DELETE" && url.endsWith("/v1/cloud-connectors/github")) {
      return Response.json({ deleted: true, ok: true });
    }
    if (
      method === "POST" &&
      url.endsWith("/v1/cloud-connectors/notion/demote")
    ) {
      return Response.json({ error: "connector_not_found" }, { status: 404 });
    }
    if (method === "DELETE" && url.endsWith("/v1/cloud-connectors/notion")) {
      return Response.json({ error: "connector_not_found" }, { status: 404 });
    }
    if (method === "GET" && url.endsWith("/v1/cloud-connectors")) {
      return Response.json({
        connectors: [
          {
            connectorId: "microsoft_365",
            displayName: "Microsoft 365",
            enabled: true,
            executionBadge: "Via Teyrin Cloud",
            hasRefreshToken: true,
            hasSecret: true,
            providerKind: "microsoft_365",
            revision: 2,
            tools: [],
            updatedAt: "2026-12-29T16:10:00.000Z",
            zdrRequired: false,
          },
        ],
        executionBadge: "Via Teyrin Cloud",
      });
    }
    if (
      method === "POST" &&
      url.endsWith("/v1/cloud-connectors/microsoft_365/access-token")
    ) {
      return Response.json({
        accessToken: ["short", "lived", "token", "v2"].join("-"),
        connectorId: "microsoft_365",
        expiresAt: "2026-12-29T17:10:00.000Z",
        ok: true,
        providerKind: "microsoft_365",
        refreshed: true,
        revision: 3,
        scope: "User.Read Mail.Read",
      });
    }
    return Response.json({ error: "unexpected" }, { status: 500 });
  };

  // 1. Demote returns rotated OAuth bundle without calling DELETE afterwards
  const demotedMs = await revokeCloudConnector({
    connectorId: "microsoft",
    fetcher,
    licenceToken: TEST_LICENCE,
    ownerId: TEST_OWNER_ID,
    platform: "macos",
    serviceUrl: TEST_SERVICE_URL,
  });
  assert.equal(demotedMs.ok, true);
  assert.equal(demotedMs.deleted, true);
  assert.equal(demotedMs.demoted, true);
  assert.deepEqual(demotedMs.oauthBundle, {
    accessToken: handedBackAccess,
    expiresAt: "2026-12-29T18:00:00.000Z",
    refreshToken: handedBackRefresh,
  });

  // 2. Static key demote 403 falls back cleanly to DELETE
  const revoked = await revokeCloudConnector({
    connectorId: "github",
    fetcher,
    licenceToken: TEST_LICENCE,
    ownerId: TEST_OWNER_ID,
    platform: "macos",
    serviceUrl: TEST_SERVICE_URL,
  });
  assert.deepEqual(revoked, {
    connectorId: "github",
    deleted: true,
    ok: true,
  });

  // 3. Missing connector (404 connector_not_found) MUST fail truthfully instead of reporting fake success (Finding 2)
  await assert.rejects(
    () =>
      revokeCloudConnector({
        connectorId: "notion",
        fetcher,
        licenceToken: TEST_LICENCE,
        ownerId: TEST_OWNER_ID,
        platform: "macos",
        serviceUrl: TEST_SERVICE_URL,
      }),
    /not found in Teyrin Cloud/iu,
  );

  const list = await listPromotedCloudConnectors({
    fetcher,
    licenceToken: TEST_LICENCE,
    ownerId: TEST_OWNER_ID,
    platform: "macos",
    serviceUrl: TEST_SERVICE_URL,
  });
  assert.equal(list.length, 1);
  assert.equal(list[0]?.connectorId, "microsoft_365");

  const token = await fetchCloudConnectorAccessToken({
    connectorId: "microsoft",
    fetcher,
    forceRefresh: true,
    licenceToken: TEST_LICENCE,
    ownerId: TEST_OWNER_ID,
    platform: "macos",
    serviceUrl: TEST_SERVICE_URL,
  });
  assert.equal(token.accessToken, "short-lived-token-v2");
  assert.equal(token.refreshed, true);
  assert.equal(token.revision, 3);
  assert.deepEqual(seen, [
    "POST https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/demote",
    "POST https://sync.teyrin.app/v1/cloud-connectors/github/demote",
    "DELETE https://sync.teyrin.app/v1/cloud-connectors/github",
    "POST https://sync.teyrin.app/v1/cloud-connectors/notion/demote",
    "GET https://sync.teyrin.app/v1/cloud-connectors",
    "POST https://sync.teyrin.app/v1/cloud-connectors/microsoft_365/access-token",
  ]);
  for (const id of seenOwnerIds) {
    assert.equal(id, TEST_OWNER_ID);
  }
  for (const platform of seenPlatforms) {
    assert.equal(platform, "macos");
  }

  // Verify ownerId helper validation & normalization
  assert.equal(
    deriveCloudOwnerId("  teyrin-sync-aabbccdd  "),
    deriveCloudOwnerId("TEYRIN-SYNC-AABBCCDD"),
  );
  assert.throws(() => validateCloudOwnerId("short"), /invalid/u);
});

test("Phase B: McpHub.exportCloudConnectorCredential exports OAuth/Bearer credentials for remote HTTPS MCP and refuses stdio", async () => {
  const configs: McpServerConfigV1[] = [
    {
      addedAt: "2026-12-29T16:00:00.000Z",
      authMode: "oauth",
      enabled: true,
      id: "srv_linear",
      name: "Linear",
      transport: "http",
      url: "https://mcp.linear.app/mcp",
    },
    {
      addedAt: "2026-12-29T16:00:00.000Z",
      authMode: "header",
      enabled: true,
      headers: { Authorization: "Bearer stripe-header-secret-123" },
      id: "srv_stripe",
      name: "Stripe",
      transport: "http",
      url: "https://mcp.stripe.com",
    },
    {
      addedAt: "2026-12-29T16:00:00.000Z",
      command: "npx",
      enabled: true,
      id: "srv_local",
      name: "Local Stdio",
      transport: "stdio",
    },
  ];
  const hub = new McpHub(
    {
      load: () => configs,
      save: () => undefined,
    },
    async () => {
      throw new Error("not used");
    },
    () => undefined,
    {
      clearOAuthTokens: async () => undefined,
      connect: async () => "connected",
      exportStoredOAuthBundle: async (id) => {
        const linearExchangeUrl = "https://api.linear.app/oauth/token";
        return id === "srv_linear"
          ? {
              accessToken: ["linear", "oauth", "access"].join("-"),
              clientId: "linear-client",
              refreshToken: ["linear", "oauth", "refresh"].join("-"),
              tokenEndpoint: linearExchangeUrl,
            }
          : undefined;
      },
      getOAuthStatus: () => "connected",
      getValidAccessToken: async () => ["linear", "oauth", "access"].join("-"),
    },
  );

  const linearCred = await hub.exportCloudConnectorCredential("srv_linear");
  assert.ok(linearCred);
  assert.equal(linearCred.endpointUrl, "https://mcp.linear.app/mcp");
  assert.equal(linearCred.oauthBundle?.accessToken, "linear-oauth-access");
  assert.equal(linearCred.oauthBundle?.refreshToken, "linear-oauth-refresh");

  const stripeCred = await hub.exportCloudConnectorCredential("srv_stripe");
  assert.ok(stripeCred);
  assert.equal(stripeCred.endpointUrl, "https://mcp.stripe.com/");
  assert.equal(stripeCred.secret, "stripe-header-secret-123");

  const stdioCred = await hub.exportCloudConnectorCredential("srv_local");
  assert.equal(stdioCred, undefined);
});

test("Smaller Point #1 & Finding 2: two-phase /demote saves OAuth bundle BEFORE /demote-confirm, aborts on save failure, rejects 404/deleted:false, and migrateCloudOwner posts targetOwnerId", async () => {
  const calls: {
    readonly body: Record<string, unknown>;
    readonly method: string;
    readonly ownerId: string | null;
    readonly path: string;
  }[] = [];
  let cloudStillExists = true;
  let confirmMode: "deleted_false" | "not_found" | "ok" = "ok";
  const commitTokenSample = ["demote", "commit", "tok", "1234"].join("_");
  const accessSample = ["ms", "two", "phase", "access"].join("-");
  const refreshSample = ["ms", "two", "phase", "refresh"].join("-");
  const targetOwnerId = deriveCloudOwnerId("TEYRIN-SYNC-TARGET-OWNER-KEY");

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : {};
    calls.push({
      body,
      method,
      ownerId: headers.get("X-Teyrin-Owner-Id"),
      path: url.pathname,
    });

    if (method === "POST" && url.pathname === "/v1/cloud-owner/migrate") {
      return Response.json({
        migrated: {
          approvals: 1,
          briefingRuns: 3,
          briefings: 2,
          connectors: 1,
          pushDevices: 1,
        },
        ok: true,
      });
    }
    if (
      method === "POST" &&
      url.pathname === "/v1/cloud-connectors/microsoft_365/demote"
    ) {
      assert.equal(body["commitAfterSave"], true);
      if (!cloudStillExists) {
        return Response.json(
          { deleted: false, error: "connector_not_found" },
          { status: 404 },
        );
      }
      return Response.json({
        commitToken: commitTokenSample,
        deleted: false,
        oauthBundle: {
          accessToken: accessSample,
          expiresAt: "2026-12-29T18:00:00.000Z",
          refreshToken: refreshSample,
        },
        ok: true,
      });
    }
    if (
      method === "POST" &&
      url.pathname === "/v1/cloud-connectors/microsoft_365/demote-confirm"
    ) {
      assert.equal(body["commitToken"], commitTokenSample);
      if (confirmMode === "not_found") {
        return Response.json(
          { deleted: false, error: "connector_not_found" },
          { status: 404 },
        );
      }
      if (confirmMode === "deleted_false") {
        return Response.json({ deleted: false, ok: false });
      }
      cloudStillExists = false;
      return Response.json({ deleted: true, ok: true });
    }
    return Response.json({ error: "unexpected" }, { status: 500 });
  };

  // 1. Atomic owner migration passes fromOwnerId header + targetOwnerId body
  const migrated = await migrateCloudOwner({
    fetcher,
    fromOwnerId: TEST_OWNER_ID,
    licenceToken: TEST_LICENCE,
    platform: "macos",
    serviceUrl: TEST_SERVICE_URL,
    targetOwnerId,
  });
  assert.equal(migrated.ok, true);
  assert.equal(migrated.migrated.connectors, 1);
  assert.equal(migrated.migrated.briefings, 2);
  assert.equal(calls[0]?.ownerId, TEST_OWNER_ID);
  assert.equal(calls[0]?.body["targetOwnerId"], targetOwnerId);

  // 2. If local safeStorage save returns false -> MUST throw and NEVER call /demote-confirm!
  await assert.rejects(
    () =>
      revokeCloudConnector({
        connectorId: "microsoft_365",
        fetcher,
        licenceToken: TEST_LICENCE,
        ownerId: targetOwnerId,
        platform: "macos",
        saveHandedBackOAuthBundle: async () => false,
        serviceUrl: TEST_SERVICE_URL,
      }),
    /kept intact/iu,
  );
  assert.equal(
    calls.some((c) => c.path.endsWith("/demote-confirm")),
    false,
    "Must NEVER call /demote-confirm when local save returns false",
  );
  assert.equal(cloudStillExists, true);

  // 3. If local safeStorage save throws -> MUST propagate and NEVER call /demote-confirm!
  await assert.rejects(
    () =>
      revokeCloudConnector({
        connectorId: "microsoft_365",
        fetcher,
        licenceToken: TEST_LICENCE,
        ownerId: targetOwnerId,
        platform: "macos",
        saveHandedBackOAuthBundle: async () => {
          throw new Error("keychain locked");
        },
        serviceUrl: TEST_SERVICE_URL,
      }),
    /keychain locked/iu,
  );
  assert.equal(
    calls.some((c) => c.path.endsWith("/demote-confirm")),
    false,
  );
  assert.equal(cloudStillExists, true);

  // 4. If /demote-confirm returns 404 or deleted: false -> surface clear error (never fake success!)
  confirmMode = "not_found";
  await assert.rejects(
    () =>
      revokeCloudConnector({
        connectorId: "microsoft_365",
        fetcher,
        licenceToken: TEST_LICENCE,
        ownerId: targetOwnerId,
        platform: "macos",
        saveHandedBackOAuthBundle: async () => true,
        serviceUrl: TEST_SERVICE_URL,
      }),
    /not found in Teyrin Cloud/iu,
  );

  confirmMode = "deleted_false";
  await assert.rejects(
    () =>
      revokeCloudConnector({
        connectorId: "microsoft_365",
        fetcher,
        licenceToken: TEST_LICENCE,
        ownerId: targetOwnerId,
        platform: "macos",
        saveHandedBackOAuthBundle: async () => true,
        serviceUrl: TEST_SERVICE_URL,
      }),
    /did not confirm removal/iu,
  );

  // 5. Verified local save === true -> calls /demote-confirm { commitToken } and wipes cloud copy!
  confirmMode = "ok";
  const events: string[] = [];
  const res = await revokeCloudConnector({
    connectorId: "microsoft_365",
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      events.push(`http:${url.pathname}`);
      return fetcher(input, init);
    },
    licenceToken: TEST_LICENCE,
    ownerId: targetOwnerId,
    platform: "macos",
    saveHandedBackOAuthBundle: async (bundle) => {
      assert.equal(bundle.refreshToken, refreshSample);
      events.push("local:saved");
      assert.equal(
        cloudStillExists,
        true,
        "Cloud copy MUST still exist until local save succeeds",
      );
      return true;
    },
    serviceUrl: TEST_SERVICE_URL,
  });
  assert.equal(res.ok, true);
  assert.equal(res.deleted, true);
  assert.equal(cloudStillExists, false);
  assert.deepEqual(events, [
    "http:/v1/cloud-connectors/microsoft_365/demote",
    "local:saved",
    "http:/v1/cloud-connectors/microsoft_365/demote-confirm",
  ]);
});
