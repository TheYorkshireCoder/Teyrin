import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  CONNECTOR_CONTRACT_VERSION,
  type ConnectorSyncCursor,
  type WorkspaceScope,
} from "@teyrin/contracts";
import { WorkspaceSourceIndex } from "@teyrin/workspace";

import {
  MicrosoftConnector,
  MicrosoftConnectorError,
  parseSharePointSiteUrl,
  type FetchImplementation,
  type SecretBroker,
  validateGraphUrl,
} from "./index.js";

const NOW = "2026-08-11T12:00:00.000Z";
const CLIENT_ID = "11111111-1111-4111-8111-111111111111";
const EXTERNAL_TENANT_ID = "22222222-2222-4222-8222-222222222222";
const scope: WorkspaceScope = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
};
const fixtureAccessToken = ["fixture", "access", "credential"].join("-");
const fixtureRefreshToken = ["fixture", "refresh", "credential"].join("-");

class FixtureBroker implements SecretBroker {
  readonly replaced: {
    connectionId: string;
    refreshToken: string;
  }[] = [];
  readonly stored: {
    connectionId: string;
    refreshToken: string;
  }[] = [];
  revoked = false;

  async issueMicrosoftAccessToken() {
    if (this.revoked) throw new Error("revoked");
    return {
      accessToken: fixtureAccessToken,
      expiresAt: "2026-08-11T13:00:00.000Z",
    };
  }

  async revokeMicrosoftCredential(connectionId: string) {
    this.revoked = true;
    assert.ok(connectionId.startsWith("conn_ms_"));
  }

  async replaceMicrosoftRefreshCredential(
    input: { connectionId: string; refreshToken: string },
    persistPublicState: () => Promise<void>,
  ) {
    this.replaced.push(input);
    await persistPublicState();
  }

  async storeMicrosoftRefreshCredential(input: {
    connectionId: string;
    refreshToken: string;
  }) {
    this.stored.push(input);
  }
}

interface FetchCall {
  readonly init: RequestInit;
  readonly url: string;
}

function json(
  value: unknown,
  status = 200,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json", ...headers },
    status,
  });
}

function fixtureFetch(
  calls: FetchCall[],
  routes: readonly {
    match: (url: URL) => boolean;
    response: () => Response;
  }[] = [],
): FetchImplementation {
  return async (input, init) => {
    calls.push({ init, url: input });
    const url = new URL(input);
    if (url.hostname === "login.microsoftonline.com") {
      const requestedScopes = new URLSearchParams(String(init.body)).get(
        "scope",
      );
      return json({
        access_token: fixtureAccessToken,
        expires_in: 3600,
        refresh_token: fixtureRefreshToken,
        scope: requestedScopes
          ?.split(/\s+/)
          .filter((scope) => scope !== "offline_access")
          .join(" "),
        token_type: "Bearer",
      });
    }
    if (url.pathname === "/v1.0/me" && url.searchParams.has("$select")) {
      return json({
        displayName: "Founder User",
        id: "external_user_1",
        userPrincipalName: "founder@example.test",
      });
    }
    const route = routes.find((candidate) => candidate.match(url));
    if (route) return route.response();
    throw new Error(`Unexpected fixture URL: ${url.toString()}`);
  };
}

async function connectedFixture(
  routes: Parameters<typeof fixtureFetch>[1] = [],
  options: {
    sleep?: (milliseconds: number) => Promise<void>;
    tenantId?: string;
  } = {},
) {
  const calls: FetchCall[] = [];
  const broker = new FixtureBroker();
  const connector = new MicrosoftConnector({
    fetchImplementation: fixtureFetch(calls, routes),
    now: () => new Date(NOW),
    secretBroker: broker,
    ...(options.sleep ? { sleep: options.sleep } : {}),
  });
  const flow = connector.beginAuthorisation({
    capabilities: ["mail", "files", "sites"],
    clientId: CLIENT_ID,
    contractVersion: CONNECTOR_CONTRACT_VERSION,
    redirectUri: "http://127.0.0.1:43125/oauth/callback",
    scope,
    tenantId: options.tenantId ?? EXTERNAL_TENANT_ID,
  });
  const authorisationUrl = new URL(flow.authorisationUrl);
  const connection = await connector.completeAuthorisation({
    code: "single-use-code",
    contractVersion: CONNECTOR_CONTRACT_VERSION,
    flowId: flow.flowId,
    state: authorisationUrl.searchParams.get("state")!,
  });
  return { broker, calls, connection, connector, flow };
}

test("keeps the selected authority through browser consent and token exchange", async () => {
  for (const tenantId of ["organizations", "common", "consumers"]) {
    const { calls, connection, flow } = await connectedFixture([], {
      tenantId,
    });
    assert.equal(
      new URL(flow.authorisationUrl).pathname,
      "/" + tenantId + "/oauth2/v2.0/authorize",
    );
    assert.equal(
      calls.find((call) => call.url.endsWith("/token"))?.url,
      "https://login.microsoftonline.com/" + tenantId + "/oauth2/v2.0/token",
    );
    assert.equal(connection.externalTenantId, tenantId);
  }
});

test("a sign-in from another computer connects only the same account, and stores no credential", async () => {
  const broker = new FixtureBroker();
  const connector = new MicrosoftConnector({
    fetchImplementation: fixtureFetch([]),
    now: () => new Date(NOW),
    secretBroker: broker,
  });
  const input = {
    accessToken: fixtureAccessToken,
    capabilities: ["mail"] as const,
    externalTenantId: EXTERNAL_TENANT_ID,
    externalUserId: "external_user_1",
    grantedScopes: ["Mail.Read", "User.Read"],
    scope,
  };
  await assert.rejects(
    connector.connectIssuedSession({ ...input, externalUserId: "someone" }),
    /different account/u,
  );
  assert.deepEqual(connector.listConnections(scope), []);
  const connection = await connector.connectIssuedSession(input);
  assert.equal(connection.userPrincipalName, "founder@example.test");
  assert.equal(connector.health(scope, connection.id).status, "connected");
  assert.deepEqual(broker.stored, []);
});

test("uses S256 PKCE, one-time state, and broker-only refresh-token custody", async () => {
  const fixture = await connectedFixture();
  const url = new URL(fixture.flow.authorisationUrl);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.hostname, "login.microsoftonline.com");
  assert.equal(url.pathname.includes(EXTERNAL_TENANT_ID), true);
  assert.equal(url.searchParams.get("scope")?.includes("Mail.Send"), false);

  const tokenCall = fixture.calls.find((call) => call.url.endsWith("/token"))!;
  const body = new URLSearchParams(String(tokenCall.init.body));
  const verifier = body.get("code_verifier")!;
  const expectedChallenge = createHash("sha256")
    .update(verifier)
    .digest("base64url");
  assert.equal(url.searchParams.get("code_challenge"), expectedChallenge);
  assert.equal(fixture.broker.stored[0]?.refreshToken, fixtureRefreshToken);
  assert.equal(
    fixture.connection.grantedScopes.includes("offline_access"),
    true,
  );
  const publicConnection = JSON.stringify(fixture.connection);
  assert.equal(publicConnection.includes(fixtureRefreshToken), false);
  assert.equal(publicConnection.includes(fixtureAccessToken), false);

  await assert.rejects(
    fixture.connector.completeAuthorisation({
      code: "replay",
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      flowId: fixture.flow.flowId,
      state: url.searchParams.get("state")!,
    }),
    /invalid or expired/,
  );
});

test("a hostile wrong-state callback cannot consume the valid PKCE flow", async () => {
  const calls: FetchCall[] = [];
  const connector = new MicrosoftConnector({
    fetchImplementation: fixtureFetch(calls),
    now: () => new Date(NOW),
    secretBroker: new FixtureBroker(),
  });
  const flow = connector.beginAuthorisation({
    capabilities: ["mail"],
    clientId: CLIENT_ID,
    contractVersion: CONNECTOR_CONTRACT_VERSION,
    redirectUri: "http://127.0.0.1:43125/oauth/callback",
    scope,
    tenantId: EXTERNAL_TENANT_ID,
  });
  const state = new URL(flow.authorisationUrl).searchParams.get("state")!;
  await assert.rejects(
    connector.completeAuthorisation({
      code: "hostile-code",
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      flowId: flow.flowId,
      state: "wrong-state",
    }),
    /state is invalid/,
  );
  const connection = await connector.completeAuthorisation({
    code: "valid-code",
    contractVersion: CONNECTOR_CONTRACT_VERSION,
    flowId: flow.flowId,
    state,
  });
  assert.equal(connection.status, "connected");
});

test("aborts a stalled Microsoft token exchange at the configured deadline", async () => {
  let observedAbort = false;
  const connector = new MicrosoftConnector({
    fetchImplementation: async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => {
            observedAbort = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
      }),
    requestTimeoutMs: 10,
    secretBroker: new FixtureBroker(),
  });
  const flow = connector.beginAuthorisation({
    capabilities: ["mail"],
    clientId: CLIENT_ID,
    contractVersion: CONNECTOR_CONTRACT_VERSION,
    redirectUri: "http://127.0.0.1:43125/oauth/callback",
    scope,
    tenantId: EXTERNAL_TENANT_ID,
  });
  await assert.rejects(
    connector.completeAuthorisation({
      code: "stalled-code",
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      flowId: flow.flowId,
      state: new URL(flow.authorisationUrl).searchParams.get("state")!,
    }),
    (error: unknown) =>
      error instanceof MicrosoftConnectorError &&
      error.code === "invalid_provider_response" &&
      /timed out/.test(error.message),
  );
  assert.equal(observedAbort, true);
});

test("upgrades the same connection with incremental SharePoint consent and explicit site-drive discovery", async () => {
  const calls: FetchCall[] = [];
  const broker = new FixtureBroker();
  const connector = new MicrosoftConnector({
    fetchImplementation: fixtureFetch(calls, [
      {
        match: (url) =>
          url.pathname === "/v1.0/sites" &&
          url.searchParams.get("search") === "Founder",
        response: () =>
          json({
            value: [
              {
                displayName: "Founder site",
                id: "site_1",
                webUrl: "https://example.sharepoint.com/sites/founder",
              },
            ],
          }),
      },
      {
        match: (url) =>
          url.pathname === "/v1.0/sites/example.sharepoint.com:/sites/founder",
        response: () =>
          json({
            displayName: "Founder site",
            id: "site_1",
            webUrl: "https://example.sharepoint.com/sites/founder",
          }),
      },
      {
        match: (url) => url.pathname === "/v1.0/sites/site_1/drives",
        response: () =>
          json({
            value: [
              {
                driveType: "documentLibrary",
                id: "sharepoint_drive_1",
                name: "Documents",
                webUrl:
                  "https://example.sharepoint.com/sites/founder/Documents",
              },
            ],
          }),
      },
    ]),
    now: () => new Date(NOW),
    secretBroker: broker,
  });
  const initialFlow = connector.beginAuthorisation({
    capabilities: ["mail", "files"],
    clientId: CLIENT_ID,
    contractVersion: CONNECTOR_CONTRACT_VERSION,
    redirectUri: "http://127.0.0.1:43125/oauth/callback",
    scope,
    tenantId: EXTERNAL_TENANT_ID,
  });
  const connection = await connector.completeAuthorisation({
    code: "initial-code",
    contractVersion: CONNECTOR_CONTRACT_VERSION,
    flowId: initialFlow.flowId,
    state: new URL(initialFlow.authorisationUrl).searchParams.get("state")!,
  });
  assert.equal(connection.capabilities.includes("sites"), false);
  assert.equal(connection.grantedScopes.includes("Sites.Read.All"), false);
  await assert.rejects(
    connector.searchSharePointSites(scope, connection.id, "Founder"),
    (error: unknown) =>
      error instanceof MicrosoftConnectorError &&
      error.code === "consent_required",
  );

  const upgradeFlow = connector.beginCapabilityUpgrade({
    capabilities: ["sites"],
    clientId: CLIENT_ID,
    connectionId: connection.id,
    contractVersion: CONNECTOR_CONTRACT_VERSION,
    redirectUri: "http://127.0.0.1:43125/oauth/callback",
    scope,
    tenantId: EXTERNAL_TENANT_ID,
  });
  const upgradeUrl = new URL(upgradeFlow.authorisationUrl);
  assert.equal(
    upgradeUrl.searchParams.get("scope")?.includes("Sites.Read.All"),
    true,
  );
  assert.equal(
    upgradeUrl.searchParams.get("scope")?.includes("Mail.Read"),
    true,
  );
  let persistedId = "";
  const upgraded = await connector.completeAuthorisation(
    {
      code: "upgrade-code",
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      flowId: upgradeFlow.flowId,
      state: upgradeUrl.searchParams.get("state")!,
    },
    {
      persistConnection: async (candidate) => {
        persistedId = candidate.id;
        assert.equal(
          connector
            .connection(scope, candidate.id)
            .capabilities.includes("sites"),
          true,
        );
      },
    },
  );
  assert.equal(upgraded.id, connection.id);
  assert.equal(upgraded.connectedAt, connection.connectedAt);
  assert.equal(persistedId, connection.id);
  assert.equal(broker.replaced[0]?.connectionId, connection.id);
  assert.equal(broker.stored.length, 1);

  const sites = await connector.searchSharePointSites(
    scope,
    connection.id,
    "Founder",
  );
  assert.equal(sites[0]?.providerObjectId, "site_1");
  assert.deepEqual(
    await connector.resolveSharePointSite(
      scope,
      connection.id,
      "https://example.sharepoint.com/sites/founder",
    ),
    sites[0],
  );
  const drives = await connector.listSharePointDrives(
    scope,
    connection.id,
    sites[0]!.providerObjectId,
  );
  assert.deepEqual(drives[0], {
    connectionId: connection.id,
    deepLink: "https://example.sharepoint.com/sites/founder/Documents",
    kind: "microsoft_sharepoint",
    name: "Documents",
    providerObjectId: "sharepoint_drive_1",
    providerParentObjectId: "site_1",
    scope,
  });
  assert.throws(
    () =>
      connector.beginCapabilityUpgrade({
        capabilities: ["sites"],
        clientId: CLIENT_ID,
        connectionId: connection.id,
        contractVersion: CONNECTOR_CONTRACT_VERSION,
        redirectUri: "http://127.0.0.1:43125/oauth/callback",
        scope,
        tenantId: EXTERNAL_TENANT_ID,
      }),
    /already has/,
  );
});

test("parses only exact SharePoint tenant site URLs", () => {
  assert.deepEqual(
    parseSharePointSiteUrl("https://example.sharepoint.com/sites/founder"),
    {
      hostname: "example.sharepoint.com",
      serverRelativePath: "sites/founder",
    },
  );
  for (const value of [
    "http://example.sharepoint.com/sites/founder",
    "https://example.sharepoint.com/sites/founder?redirect=1",
    "https://attacker.example/sites/founder",
    "https://example.sharepoint.com/_layouts/15/start.aspx",
    "https://example.sharepoint.com/sites/%2fadmin",
  ]) {
    assert.throws(() => parseSharePointSiteUrl(value), /exact HTTPS tenant/);
  }
});

test("preserves the original connection when capability persistence or identity validation fails", async () => {
  const calls: FetchCall[] = [];
  const broker = new FixtureBroker();
  let profileId = "external_user_1";
  const baseFetch = fixtureFetch(calls);
  const connector = new MicrosoftConnector({
    fetchImplementation: async (input, init) => {
      const url = new URL(input);
      if (url.pathname === "/v1.0/me" && url.searchParams.has("$select")) {
        return json({
          displayName: "Founder User",
          id: profileId,
          userPrincipalName: "founder@example.test",
        });
      }
      return baseFetch(input, init);
    },
    now: () => new Date(NOW),
    secretBroker: broker,
  });
  const authorise = async () => {
    const flow = connector.beginAuthorisation({
      capabilities: ["mail", "files"],
      clientId: CLIENT_ID,
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      redirectUri: "http://127.0.0.1:43125/oauth/callback",
      scope,
      tenantId: EXTERNAL_TENANT_ID,
    });
    return connector.completeAuthorisation({
      code: "initial-code",
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      flowId: flow.flowId,
      state: new URL(flow.authorisationUrl).searchParams.get("state")!,
    });
  };
  const connection = await authorise();
  const beginUpgrade = () =>
    connector.beginCapabilityUpgrade({
      capabilities: ["sites"],
      clientId: CLIENT_ID,
      connectionId: connection.id,
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      redirectUri: "http://127.0.0.1:43125/oauth/callback",
      scope,
      tenantId: EXTERNAL_TENANT_ID,
    });

  const persistenceFlow = beginUpgrade();
  await assert.rejects(
    connector.completeAuthorisation(
      {
        code: "upgrade-code",
        contractVersion: CONNECTOR_CONTRACT_VERSION,
        flowId: persistenceFlow.flowId,
        state: new URL(persistenceFlow.authorisationUrl).searchParams.get(
          "state",
        )!,
      },
      {
        persistConnection: async () => {
          throw new Error("state unavailable");
        },
      },
    ),
    /state unavailable/,
  );
  assert.equal(
    connector.connection(scope, connection.id).capabilities.includes("sites"),
    false,
  );

  profileId = "external_user_2";
  const identityFlow = beginUpgrade();
  await assert.rejects(
    connector.completeAuthorisation(
      {
        code: "other-user-code",
        contractVersion: CONNECTOR_CONTRACT_VERSION,
        flowId: identityFlow.flowId,
        state: new URL(identityFlow.authorisationUrl).searchParams.get(
          "state",
        )!,
      },
      { persistConnection: async () => undefined },
    ),
    (error: unknown) =>
      error instanceof MicrosoftConnectorError &&
      error.code === "scope_mismatch",
  );
  assert.equal(broker.replaced.length, 1);
  assert.equal(
    connector.connection(scope, connection.id).capabilities.includes("sites"),
    false,
  );
});

test("normalises Outlook and OneDrive roots, search results, permissions, and citations", async () => {
  const routes = [
    {
      match: (url: URL) => url.pathname.endsWith("/mailFolders/inbox"),
      response: () => json({ displayName: "Inbox", id: "inbox_1" }),
    },
    {
      match: (url: URL) => url.pathname.endsWith("/me/drive"),
      response: () =>
        json({
          id: "drive_1",
          name: "OneDrive",
          webUrl: "https://example.sharepoint.com/drive",
        }),
    },
    {
      match: (url: URL) =>
        url.pathname.endsWith("/me/mailFolders/inbox_1/messages"),
      response: () =>
        json({
          value: [
            {
              bodyPreview: "P03 was approved for issue on Friday.",
              changeKey: "change_1",
              conversationId: "thread_1",
              hasAttachments: true,
              id: "message_1",
              lastModifiedDateTime: NOW,
              parentFolderId: "inbox_1",
              receivedDateTime: NOW,
              subject: "Bradford drawing revision",
              webLink: "https://outlook.office.com/mail/message_1",
            },
          ],
        }),
    },
    {
      match: (url: URL) => url.pathname.endsWith("/me/messages/message_1"),
      response: () =>
        json({
          bodyPreview: "P03 was approved for issue on Friday.",
          changeKey: "change_1",
          conversationId: "thread_1",
          hasAttachments: true,
          id: "message_1",
          lastModifiedDateTime: NOW,
          parentFolderId: "inbox_1",
          receivedDateTime: NOW,
          subject: "Bradford drawing revision",
          webLink: "https://outlook.office.com/mail/message_1",
        }),
    },
    {
      match: (url: URL) => url.pathname.includes("/root/search"),
      response: () =>
        json({
          value: [
            {
              createdDateTime: NOW,
              eTag: '"etag_1"',
              file: { mimeType: "application/pdf" },
              id: "file_1",
              lastModifiedDateTime: NOW,
              name: "Bradford P03.pdf",
              parentReference: { driveId: "drive_1", id: "folder_1" },
              size: 1024,
              webUrl: "https://example.sharepoint.com/file_1",
            },
          ],
        }),
    },
    {
      match: (url: URL) => url.pathname.endsWith("/items/file_1"),
      response: () =>
        json({
          createdDateTime: NOW,
          eTag: '"etag_1"',
          file: { mimeType: "application/pdf" },
          id: "file_1",
          lastModifiedDateTime: NOW,
          name: "Bradford P03.pdf",
          parentReference: { driveId: "drive_1", id: "folder_1" },
          size: 1024,
          webUrl: "https://example.sharepoint.com/file_1",
        }),
    },
    {
      match: (url: URL) => url.pathname.endsWith("/items/file_1/permissions"),
      response: () => json({ value: [{ id: "permission_1" }] }),
    },
  ];
  const { connection, connector } = await connectedFixture(routes);
  const roots = await connector.listRoots(scope, connection.id);
  assert.deepEqual(
    roots.map((root) => root.kind),
    ["microsoft_outlook", "microsoft_onedrive"],
  );
  const mail = await connector.searchMail({
    connectionId: connection.id,
    limit: 10,
    query: "Bradford P03",
    rootProviderObjectId: "inbox_1",
    scope,
  });
  assert.equal(mail[0]?.title, "Bradford drawing revision");
  assert.equal(mail[0]?.permissionSnapshot.allowedUserIds[0], scope.userId);
  assert.equal(
    mail[0]?.deepLink?.startsWith("https://outlook.office.com"),
    true,
  );

  const files = await connector.searchFiles({
    connectionId: connection.id,
    driveId: "drive_1",
    limit: 10,
    query: "Bradford P03",
    scope,
  });
  assert.equal(files[0]?.title, "Bradford P03.pdf");
  assert.deepEqual(files[0]?.permissionSnapshot.lineage, [
    "delegated-user:external_user_1",
    "permission:permission_1",
  ]);
  const exactMail = await connector.readSource({
    connectionId: connection.id,
    providerObjectId: "message_1",
    rootProviderObjectId: "inbox_1",
    scope,
    sourceType: "email",
  });
  const exactFile = await connector.readSource({
    connectionId: connection.id,
    providerObjectId: "file_1",
    rootProviderObjectId: "drive_1",
    scope,
    sourceType: "file",
  });
  assert.equal(exactMail.version, mail[0]?.version);
  assert.equal(exactFile.checksum, files[0]?.checksum);
  assert.deepEqual(exactFile.permissionSnapshot.lineage, [
    "delegated-user:external_user_1",
    "permission:permission_1",
  ]);
});

test("delta sync deduplicates the latest object and tombstones revoked content in retrieval", async () => {
  const deltaLink =
    "https://graph.microsoft.com/v1.0/users/external_user_1/mailfolders('inbox_1')/messages/delta?$deltatoken=opaque";
  const routes = [
    {
      match: (url: URL) => url.pathname.includes("/messages/delta"),
      response: () =>
        json({
          "@odata.deltaLink": deltaLink,
          value: [
            {
              bodyPreview: "old content",
              changeKey: "1",
              id: "message_1",
              parentFolderId: "inbox_1",
              subject: "Old",
            },
            {
              bodyPreview: "Bradford P03 approved",
              changeKey: "2",
              id: "message_1",
              parentFolderId: "inbox_1",
              subject: "Current decision",
            },
            { "@removed": { reason: "deleted" }, id: "message_deleted" },
          ],
        }),
    },
  ];
  const { connection, connector } = await connectedFixture(routes);
  const page = await connector.syncMailPage({
    connectionId: connection.id,
    folderId: "inbox_1",
    scope,
  });
  assert.equal(page.changes.length, 1);
  assert.equal(page.changes[0]?.title, "Current decision");
  assert.deepEqual(page.deletedProviderObjectIds, ["message_deleted"]);
  assert.equal(page.hasMore, false);

  const index = new WorkspaceSourceIndex({ now: () => new Date(NOW) });
  index.createWorkspace({ name: "Founder workspace", scope });
  index.createConnectorSourceRoot({
    connectionId: connection.id,
    kind: "microsoft_outlook",
    name: "Inbox",
    providerObjectId: "inbox_1",
    scope,
  });
  const source = index.upsertConnectorText(scope, page.changes[0]!);
  assert.equal(
    index.search({
      contractVersion: "2026-08-11",
      limit: 10,
      query: "Bradford P03",
      scope,
    }).length,
    1,
  );
  index.tombstoneConnectorSource(scope, {
    connectionId: connection.id,
    deletedAt: NOW,
    providerObjectId: source.providerObjectId!,
  });
  assert.equal(
    index.search({
      contractVersion: "2026-08-11",
      limit: 10,
      query: "Bradford P03",
      scope,
    }).length,
    0,
  );
});

test("rejects a provider mail result outside the selected folder", async () => {
  const routes = [
    {
      match: (url: URL) =>
        url.pathname.endsWith("/me/mailFolders/inbox_1/messages"),
      response: () =>
        json({
          value: [
            {
              bodyPreview: "Content from another folder",
              changeKey: "change_1",
              id: "message_1",
              parentFolderId: "archive_1",
              subject: "Wrong root",
            },
          ],
        }),
    },
  ];
  const { connection, connector } = await connectedFixture(routes);

  await assert.rejects(
    connector.searchMail({
      connectionId: connection.id,
      limit: 10,
      query: "project",
      rootProviderObjectId: "inbox_1",
      scope,
    }),
    (error: unknown) =>
      error instanceof MicrosoftConnectorError &&
      error.code === "invalid_provider_response" &&
      /selected folder/.test(error.message),
  );
});

test("rejects provider file results and continuation cursors outside the selected root", async () => {
  const routes = [
    {
      match: (url: URL) => url.pathname.includes("/root/search"),
      response: () =>
        json({
          value: [
            {
              eTag: '"etag_1"',
              file: { mimeType: "application/pdf" },
              id: "file_1",
              name: "Wrong drive.pdf",
              parentReference: { driveId: "drive_2", id: "folder_1" },
            },
          ],
        }),
    },
    {
      match: (url: URL) => url.pathname.endsWith("/items/file_1/permissions"),
      response: () => json({ value: [{ id: "permission_1" }] }),
    },
  ];
  const { connection, connector } = await connectedFixture(routes);
  await assert.rejects(
    connector.searchFiles({
      connectionId: connection.id,
      driveId: "drive_1",
      limit: 10,
      query: "project",
      scope,
    }),
    (error: unknown) =>
      error instanceof MicrosoftConnectorError &&
      error.code === "invalid_provider_response" &&
      /selected drive/.test(error.message),
  );

  const escapedCursor: ConnectorSyncCursor = {
    connectionId: connection.id,
    cursor:
      "https://graph.microsoft.com/v1.0/me/mailFolders('archive_1')/messages/delta?$deltatoken=opaque",
    rootProviderObjectId: "inbox_1",
    scope,
    updatedAt: NOW,
  };
  await assert.rejects(
    connector.syncMailPage({
      connectionId: connection.id,
      cursor: escapedCursor,
      folderId: "inbox_1",
      scope,
    }),
    (error: unknown) =>
      error instanceof MicrosoftConnectorError &&
      error.code === "invalid_provider_response" &&
      /selected source root/.test(error.message),
  );

  const escapedDriveCursor: ConnectorSyncCursor = {
    connectionId: connection.id,
    cursor:
      "https://graph.microsoft.com/v1.0/drives/drive_2/items/root_2/delta?$deltatoken=opaque",
    rootProviderObjectId: "drive_1",
    scope,
    updatedAt: NOW,
  };
  await assert.rejects(
    connector.syncDrivePage({
      connectionId: connection.id,
      cursor: escapedDriveCursor,
      driveId: "drive_1",
      scope,
    }),
    (error: unknown) =>
      error instanceof MicrosoftConnectorError &&
      error.code === "invalid_provider_response" &&
      /selected source root/.test(error.message),
  );
});

test("accepts an item-form delta cursor only within the selected drive", async () => {
  const continuation =
    "https://graph.microsoft.com/v1.0/drives/drive_1/items/root_item_1/delta?$deltatoken=opaque";
  const { connection, connector } = await connectedFixture([
    {
      match: (url: URL) => url.pathname.endsWith("/root/delta"),
      response: () => json({ "@odata.deltaLink": continuation, value: [] }),
    },
  ]);

  const page = await connector.syncDrivePage({
    connectionId: connection.id,
    driveId: "drive_1",
    scope,
  });
  assert.equal(page.cursor.cursor, continuation);
});

test("does not project non-file delta folders as evidence while retaining tombstones", async () => {
  const continuation =
    "https://graph.microsoft.com/v1.0/drives/drive_1/root/delta?$deltatoken=opaque";
  const { connection, connector } = await connectedFixture([
    {
      match: (url: URL) => url.pathname.endsWith("/root/delta"),
      response: () =>
        json({
          "@odata.deltaLink": continuation,
          value: [
            { folder: {}, id: "folder_1", name: "Project folder" },
            { "@removed": { reason: "deleted" }, id: "deleted_file_1" },
          ],
        }),
    },
  ]);

  const page = await connector.syncDrivePage({
    connectionId: connection.id,
    driveId: "drive_1",
    scope,
  });
  assert.deepEqual(page.changes, []);
  assert.deepEqual(page.deletedProviderObjectIds, ["deleted_file_1"]);
});

test("normalises only percent encoding for the same selected delta root", async () => {
  const continuation =
    "https://graph.microsoft.com/v1.0/me/mailfolders('inbox%3D1')/messages/microsoft.graph.delta?$deltatoken=opaque";
  const { connection, connector } = await connectedFixture([
    {
      match: (url: URL) => url.pathname.endsWith("/messages/delta"),
      response: () => json({ "@odata.deltaLink": continuation, value: [] }),
    },
  ]);

  const page = await connector.syncMailPage({
    connectionId: connection.id,
    folderId: "inbox=1",
    scope,
  });
  assert.equal(page.cursor.cursor, continuation);
});

test("rejects oversized provider pages and evidence text before indexing", async () => {
  const oversizedPage = Array.from({ length: 51 }, (_, index) => ({
    id: `message_${index}`,
    parentFolderId: "inbox_1",
  }));
  const pageFixture = await connectedFixture([
    {
      match: (url: URL) =>
        url.pathname.endsWith("/me/mailFolders/inbox_1/messages"),
      response: () => json({ value: oversizedPage }),
    },
  ]);
  await assert.rejects(
    pageFixture.connector.searchMail({
      connectionId: pageFixture.connection.id,
      limit: 10,
      query: "project",
      rootProviderObjectId: "inbox_1",
      scope,
    }),
    /Graph page is invalid/,
  );

  const textFixture = await connectedFixture([
    {
      match: (url: URL) =>
        url.pathname.endsWith("/me/mailFolders/inbox_1/messages"),
      response: () =>
        json({
          value: [
            {
              bodyPreview: "x".repeat(16 * 1_024 + 1),
              id: "message_1",
              parentFolderId: "inbox_1",
              subject: "Oversized",
            },
          ],
        }),
    },
  ]);
  await assert.rejects(
    textFixture.connector.searchMail({
      connectionId: textFixture.connection.id,
      limit: 10,
      query: "project",
      rootProviderObjectId: "inbox_1",
      scope,
    }),
    /mail preview exceeds the permitted size/,
  );

  const responseFixture = await connectedFixture([
    {
      match: (url: URL) =>
        url.pathname.endsWith("/me/mailFolders/inbox_1/messages"),
      response: () =>
        new Response('{"value":[]}', {
          headers: { "content-length": String(5 * 1_024 * 1_024 + 1) },
          status: 200,
        }),
    },
  ]);
  await assert.rejects(
    responseFixture.connector.searchMail({
      connectionId: responseFixture.connection.id,
      limit: 10,
      query: "project",
      rootProviderObjectId: "inbox_1",
      scope,
    }),
    /response exceeds the permitted size/,
  );
});

test("omits provider-controlled deep links outside approved Microsoft hosts", async () => {
  const { connection, connector } = await connectedFixture([
    {
      match: (url: URL) =>
        url.pathname.endsWith("/me/mailFolders/inbox_1/messages"),
      response: () =>
        json({
          value: [
            {
              bodyPreview: "Project content",
              id: "message_1",
              parentFolderId: "inbox_1",
              subject: "Project",
              webLink: "https://evil.example/phish",
            },
          ],
        }),
    },
  ]);
  const [record] = await connector.searchMail({
    connectionId: connection.id,
    limit: 10,
    query: "project",
    rootProviderObjectId: "inbox_1",
    scope,
  });
  assert.equal(record?.deepLink, undefined);
});

test("rejects hostile cursors and cross-workspace connection access before retrieval", async () => {
  const { connection, connector } = await connectedFixture();
  const hostileCursor: ConnectorSyncCursor = {
    connectionId: connection.id,
    cursor: "https://evil.example/steal",
    rootProviderObjectId: "inbox_1",
    scope,
    updatedAt: NOW,
  };
  await assert.rejects(
    connector.syncMailPage({
      connectionId: connection.id,
      cursor: hostileCursor,
      folderId: "inbox_1",
      scope,
    }),
    /approved endpoint/,
  );
  assert.throws(
    () =>
      connector.health({ ...scope, workspaceId: "workspace_2" }, connection.id),
    /not available in this scope/,
  );
  assert.throws(() => validateGraphUrl("http://graph.microsoft.com/v1.0/me"));
  assert.throws(() =>
    validateGraphUrl("https://graph.microsoft.com.evil.example/v1.0/me"),
  );
});

test("bounds rate-limit retries and records redacted health", async () => {
  let driveAttempts = 0;
  const sleeps: number[] = [];
  const routes = [
    {
      match: (url: URL) => url.pathname.endsWith("/mailFolders/inbox"),
      response: () => json({ displayName: "Inbox", id: "inbox_1" }),
    },
    {
      match: (url: URL) => url.pathname.endsWith("/me/drive"),
      response: () => {
        driveAttempts += 1;
        return driveAttempts < 3
          ? json({ error: { code: "TooManyRequests" } }, 429, {
              "request-id": "request_fixture",
              "retry-after": "2",
            })
          : json({ id: "drive_1", name: "OneDrive" });
      },
    },
  ];
  const { connection, connector } = await connectedFixture(routes, {
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
  });
  const roots = await connector.listRoots(scope, connection.id);
  assert.equal(roots.length, 2);
  assert.deepEqual(sleeps, [2_000, 2_000]);
  const health = connector.health(scope, connection.id);
  assert.equal(health.status, "connected");
  assert.equal(JSON.stringify(health).includes(fixtureAccessToken), false);
});

test("a revoked access grant transitions health to reauthorisation", async () => {
  const { broker, connection, connector } = await connectedFixture();
  broker.revoked = true;
  await assert.rejects(
    connector.searchMail({
      connectionId: connection.id,
      limit: 10,
      query: "project",
      rootProviderObjectId: "inbox_1",
      scope,
    }),
    (error: unknown) =>
      error instanceof MicrosoftConnectorError &&
      error.code === "token_revoked",
  );
  assert.equal(
    connector.health(scope, connection.id).status,
    "needs_reauthorisation",
  );
  assert.equal(
    JSON.stringify(connector.health(scope, connection.id)).includes(
      fixtureRefreshToken,
    ),
    false,
  );
});

test("removes only explicitly revoked connections from active desktop state", async () => {
  const { connection, connector } = await connectedFixture();
  assert.throws(
    () => connector.removeRevokedConnection(scope, connection.id),
    /must be revoked/,
  );
  await connector.revoke(scope, connection.id);
  connector.removeRevokedConnection(scope, connection.id);
  assert.deepEqual(connector.listConnections(scope), []);
});

test("restores reauthorisation health without restoring credentials", async () => {
  const { connection } = await connectedFixture();
  const broker = new FixtureBroker();
  const restored = new MicrosoftConnector({
    initialConnections: [{ ...connection, status: "needs_reauthorisation" }],
    now: () => new Date(NOW),
    secretBroker: broker,
  });
  assert.equal(
    restored.health(scope, connection.id).status,
    "needs_reauthorisation",
  );
  assert.equal(
    restored.health(scope, connection.id).errorCode,
    "token_revoked",
  );
  await restored.revoke(scope, connection.id);
  assert.equal(broker.revoked, true);
  restored.removeRevokedConnection(scope, connection.id);
  assert.deepEqual(restored.listConnections(scope), []);
});
