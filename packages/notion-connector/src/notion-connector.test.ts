import assert from "node:assert/strict";
import test from "node:test";

import {
  DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  assertConnectorManifestV2,
  type CanonicalScopeV2,
  type ConnectionProfileV1,
  type ConnectorPermissionSnapshotV1,
  type ResourceGrantV1,
} from "@teyrin/contracts";
import type { DeveloperReadAuthorityV1 } from "@teyrin/developer-intelligence";

import {
  NOTION_DEVELOPER_CAPABILITY_MANIFEST_V1,
  NOTION_CONNECTOR_MANIFEST_V2,
  NotionConnector,
  NotionConnectorError,
  allowedNotionTools,
  assertToolAllowed,
  type NotionFetchImplementation,
  type NotionSecretBroker,
} from "./index.js";

const scope: CanonicalScopeV2 = {
  tenantId: "local_tenant",
  userId: "founder",
  workspaceId: "work_workspace",
};
const token = ["notion", "fixture", "credential"].join("_");

class FixtureBroker implements NotionSecretBroker {
  readonly stored = new Map<string, string>();
  async issueNotionAccessToken(input: { readonly connectionId: string }) {
    const accessToken = this.stored.get(input.connectionId);
    if (!accessToken) throw new Error("missing credential");
    return { accessToken };
  }
  async revokeNotionCredential(connectionId: string) {
    this.stored.delete(connectionId);
  }
  async storeNotionCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
  }) {
    this.stored.set(input.connectionId, input.accessToken);
  }
}

function rpcResponse(result: unknown): Response {
  return new Response(JSON.stringify({ id: "1", jsonrpc: "2.0", result }), {
    headers: { "content-type": "application/json" },
  });
}

function queued(
  responses: readonly Response[],
  bodies?: string[],
): NotionFetchImplementation {
  let index = 0;
  return async (_input, init) => {
    bodies?.push(String(init.body ?? ""));
    const next = responses[index++];
    if (!next) throw new Error(`unexpected request ${index}`);
    return next;
  };
}

const rootId = "11111111111111111111111111111111";
const childId = "22222222222222222222222222222222";
const leafId = "44444444444444444444444444444444";
const rootUrl = `https://www.notion.so/Root-${rootId}`;
const childUrl = `https://www.notion.so/Child-${childId}`;
const leafUrl = `https://www.notion.so/Leaf-${leafId}`;

function pageResult(input: {
  readonly content: string;
  readonly id: string;
  readonly path?: readonly unknown[];
  readonly truncated?: boolean;
}): Response {
  const url =
    input.id === rootId ? rootUrl : input.id === childId ? childUrl : leafUrl;
  return rpcResponse({
    content: [
      {
        text: JSON.stringify({
          metadata: { type: "page" },
          path: input.path ?? [],
          text: `<page url="${url}">\n<content>\n${input.content}\n</content>\n</page>`,
          title: input.id === rootId ? "Root" : "Child",
          truncated: input.truncated ?? false,
          url,
        }),
        type: "text",
      },
    ],
  });
}

function authority(providerResourceId = rootId): DeveloperReadAuthorityV1 {
  const connection: ConnectionProfileV1 = {
    authType: "delegated_pkce",
    capabilityManifestHash:
      NOTION_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash,
    capabilityManifestId: NOTION_DEVELOPER_CAPABILITY_MANIFEST_V1.id,
    checkedAt: "2030-01-01T00:00:00.000Z",
    connectedAt: "2030-01-01T00:00:00.000Z",
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    createdAt: "2030-01-01T00:00:00.000Z",
    displayIdentity: "Notion workspace",
    id: "connection_notion_test",
    provider: "notion",
    scope,
    status: "connected",
  };
  const canonical = providerResourceId.replaceAll("-", "").toLowerCase();
  const grant: ResourceGrantV1 = {
    capabilityMethods: ["notion.page.fetch"],
    checkedAt: "2030-01-01T00:00:00.000Z",
    classificationCeiling: "internal",
    connectionId: connection.id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    displayName: "Selected page",
    grantedAt: "2030-01-01T00:00:00.000Z",
    id: "grant_notion_test",
    provider: "notion",
    providerResourceId,
    resourceKind: "notion_page_root",
    scope,
    selectors: [{ kind: "path", value: `notion-page-root-v1:${canonical}` }],
    status: "active",
  };
  const permission: ConnectorPermissionSnapshotV1 = {
    checkedAt: "2030-01-01T00:00:00.000Z",
    connectionId: connection.id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    hash: "permission_hash",
    providerPermissions: ["notion:read"],
    providerPrincipalId: `notion_root_${canonical}`,
    resourceGrantId: grant.id,
    status: "active",
  };
  return {
    connection,
    grant,
    manifest: NOTION_DEVELOPER_CAPABILITY_MANIFEST_V1,
    permission,
  };
}

function freezeConnector(
  responses: readonly Response[],
  bodies: string[] = [],
): NotionConnector {
  const broker = new FixtureBroker();
  broker.stored.set("connection_notion_test", token);
  return new NotionConnector({
    fetchImplementation: queued(responses, bodies),
    scope,
    secretBroker: broker,
  });
}

test("the compiled manifest exposes reads only and denies every Notion write", () => {
  const manifest = NOTION_DEVELOPER_CAPABILITY_MANIFEST_V1;
  assert.deepEqual([...manifest.allowedMethods].sort(), [
    "notion.page.fetch",
    "notion.search",
  ]);
  for (const denied of [
    "notion.comment.write",
    "notion.database.mutate",
    "notion.page.write",
    "secret.read",
    "arbitrary.command",
  ]) {
    assert.equal(manifest.deniedCapabilities.includes(denied as never), true);
  }
  assertConnectorManifestV2(NOTION_CONNECTOR_MANIFEST_V2);
  assert.equal(NOTION_CONNECTOR_MANIFEST_V2.transport, "hosted_mcp_https");
});

test("a write tool is unreachable even when named explicitly", () => {
  // Notion's hosted server really does expose these alongside search and
  // fetch. Teyrin refuses them before a request is built, rather than relying
  // on the server not offering them.
  for (const tool of [
    "notion-create-pages",
    "notion-update-page",
    "notion-move-pages",
    "notion-duplicate-page",
    "notion-create-comment",
    "notion-create-database",
  ]) {
    assert.throws(
      () => assertToolAllowed(tool),
      (error: unknown) =>
        error instanceof NotionConnectorError && error.code === "access_denied",
    );
  }
  assert.deepEqual([...allowedNotionTools()].sort(), [
    "notion-fetch",
    "notion-search",
  ]);
});

test("the server's advertised tool list is never consulted", async () => {
  const broker = new FixtureBroker();
  const bodies: string[] = [];
  const connector = new NotionConnector({
    fetchImplementation: queued(
      [rpcResponse({ protocolVersion: "2025-11-25", serverInfo: {} })],
      bodies,
    ),
    scope,
    secretBroker: broker,
  });

  await connector.connectAuthorisedSession(token);

  // Connecting performs the handshake and nothing else. Teyrin never asks the
  // server what it can do, because the answer would not change what Teyrin
  // will call.
  assert.equal(bodies.length, 1);
  assert.equal(
    bodies.some((body) => body.includes("tools/list")),
    false,
  );
  assert.equal(
    JSON.stringify([...broker.stored.keys()]).includes(token),
    false,
  );
});

test("a credential that fails the handshake is never stored", async () => {
  const broker = new FixtureBroker();
  const connector = new NotionConnector({
    fetchImplementation: queued([new Response("nope", { status: 401 })]),
    scope,
    secretBroker: broker,
  });
  await assert.rejects(
    () => connector.connectAuthorisedSession(token),
    (error: unknown) =>
      error instanceof NotionConnectorError && error.code === "token_expired",
  );
  assert.equal(broker.stored.size, 0);
});

test("a foreign origin and an oversized response both fail closed", async () => {
  const broker = new FixtureBroker();
  const seen: string[] = [];
  const connector = new NotionConnector({
    fetchImplementation: async (input) => {
      seen.push(input);
      return rpcResponse({});
    },
    scope,
    secretBroker: broker,
  });
  await connector.connectAuthorisedSession(token);
  // Every request goes to the one approved endpoint; no route is taken from
  // provider input.
  assert.equal(
    seen.every((url) => url === "https://mcp.notion.com/mcp"),
    true,
  );

  const oversized = new NotionConnector({
    fetchImplementation: async () =>
      new Response("x".repeat(5 * 1024 * 1024), {
        headers: { "content-type": "application/json" },
      }),
    scope,
    secretBroker: new FixtureBroker(),
  });
  await assert.rejects(() => oversized.connectAuthorisedSession(token));
});

test("freeze fetches only the exact granted root and structural descendants", async () => {
  const bodies: string[] = [];
  const connector = freezeConnector(
    [
      pageResult({
        content: `<page url="${childUrl}">Child</page>`,
        id: rootId,
      }),
      pageResult({
        content: "Child body",
        id: childId,
        path: [rootUrl, childUrl],
      }),
    ],
    bodies,
  );

  const generation = await connector.freeze(authority());

  assert.deepEqual(
    generation.entries.map((entry) => entry.envelope.locator.providerObjectId),
    [`page:${rootId}`, `page:${childId}`],
  );
  assert.equal(bodies.length, 2);
  assert.equal(
    bodies.every((body) => body.includes('"name":"notion-fetch"')),
    true,
  );
  assert.equal(
    bodies.some((body) => body.includes("notion-search")),
    false,
  );
});

test("escaped, mentioned and fenced page text never widens traversal", async () => {
  const bodies: string[] = [];
  const connector = freezeConnector(
    [
      pageResult({
        content: [
          `\\<page url="${childUrl}">Literal</page>`,
          `<mention-page url="${childUrl}">Mention</mention-page>`,
          "```text",
          `<page url="${childUrl}">Code</page>`,
          "```",
        ].join("\n"),
        id: rootId,
      }),
    ],
    bodies,
  );

  const generation = await connector.freeze(authority());

  assert.equal(generation.entries.length, 1);
  assert.equal(bodies.length, 1);
});

test("a moved child fails lineage re-attestation", async () => {
  const connector = freezeConnector([
    pageResult({
      content: `<page url="${childUrl}">Child</page>`,
      id: rootId,
    }),
    pageResult({
      content: "Moved child",
      id: childId,
      path: [
        "https://www.notion.so/Other-33333333333333333333333333333333",
        childUrl,
      ],
    }),
  ]);

  await assert.rejects(
    () => connector.freeze(authority()),
    (error: unknown) =>
      error instanceof NotionConnectorError &&
      error.code === "invalid_provider_response",
  );
});

test("a moved subtree fails full root-relative lineage re-attestation", async () => {
  const connector = freezeConnector([
    pageResult({
      content: `<page url="${childUrl}">Parent</page>`,
      id: rootId,
    }),
    pageResult({
      content: `<page url="${leafUrl}">Leaf</page>`,
      id: childId,
      path: [rootUrl, childUrl],
    }),
    pageResult({
      content: "Moved leaf",
      id: leafId,
      path: [
        "https://www.notion.so/Unrelated-33333333333333333333333333333333",
        childUrl,
        leafUrl,
      ],
    }),
  ]);

  await assert.rejects(
    () => connector.freeze(authority()),
    (error: unknown) =>
      error instanceof NotionConnectorError &&
      error.code === "invalid_provider_response",
  );
});

test("truncated and cyclic page trees fail closed", async () => {
  const truncated = freezeConnector([
    pageResult({ content: "Incomplete", id: rootId, truncated: true }),
  ]);
  await assert.rejects(
    () => truncated.freeze(authority()),
    (error: unknown) =>
      error instanceof NotionConnectorError &&
      error.code === "invalid_provider_response",
  );

  const cyclic = freezeConnector([
    pageResult({
      content: `<page url="${childUrl}">Child</page>`,
      id: rootId,
    }),
    pageResult({
      content: `<page url="${rootUrl}">Root again</page>`,
      id: childId,
      path: [rootUrl, childUrl],
    }),
  ]);
  await assert.rejects(
    () => cyclic.freeze(authority()),
    (error: unknown) =>
      error instanceof NotionConnectorError &&
      error.code === "invalid_provider_response",
  );
});

test("an invalid legacy root is rejected before any provider call", async () => {
  const bodies: string[] = [];
  const connector = freezeConnector([], bodies);

  await assert.rejects(
    () => connector.freeze(authority("workspace_identity")),
    (error: unknown) =>
      error instanceof NotionConnectorError &&
      error.code === "invalid_provider_response",
  );
  assert.equal(bodies.length, 0);
});

test("F09 grantedRootPageIds enforcement filters live search hits and blocks ungranted fetchPage reads", async () => {
  const outsideId = "33333333333333333333333333333333";
  const outsideUrl = `https://www.notion.so/Outside-${outsideId}`;
  const conn = authority().connection;

  // 1. Live search with grantedRootPageIds keeps root + attested child, drops outside/unattested hits.
  const searchConnector = freezeConnector([
    rpcResponse({
      content: [
        {
          text: JSON.stringify({
            results: [
              {
                highlight: "Root match",
                id: rootId,
                title: "Root Page",
                type: "page",
                url: rootUrl,
              },
              {
                highlight: "Attested child match",
                id: childId,
                path: [rootUrl, childUrl],
                title: "Child Page",
                type: "page",
                url: childUrl,
              },
              {
                highlight: "Secret outside match",
                id: outsideId,
                path: [outsideUrl],
                title: "Ungranted Page",
                type: "page",
                url: outsideUrl,
              },
              {
                highlight: "No lineage proof",
                id: leafId,
                title: "Unattested Leaf",
                type: "page",
                url: leafUrl,
              },
            ],
          }),
          type: "text",
        },
      ],
    }),
  ]);

  const hits = await searchConnector.search(conn, "match", 10, {
    grantedRootPageIds: [rootUrl],
  });
  assert.deepEqual(
    hits.map((h) => h.id),
    [rootId, childId],
  );

  // Empty grantedRootPageIds returns [] without hitting the network.
  const emptySearchBodies: string[] = [];
  const emptyConnector = freezeConnector([], emptySearchBodies);
  const emptyHits = await emptyConnector.search(conn, "match", 10, {
    grantedRootPageIds: [],
  });
  assert.deepEqual(emptyHits, []);
  assert.equal(emptySearchBodies.length, 0);

  // 2. fetchPage allows direct granted root and attested descendant, refuses outside page and empty roots.
  const fetchConnector = freezeConnector([
    pageResult({ content: "Root content", id: rootId }),
    pageResult({
      content: "Child content",
      id: childId,
      path: [rootUrl, childUrl],
    }),
    rpcResponse({
      content: [
        {
          text: JSON.stringify({
            metadata: { type: "page" },
            path: [outsideUrl],
            text: "Ungranted body",
            title: "Outside",
            url: outsideUrl,
          }),
          type: "text",
        },
      ],
    }),
  ]);

  const rootPage = await fetchConnector.fetchPage(conn, rootId, {
    grantedRootPageIds: [rootId],
  });
  assert.match(rootPage.text, /Root content/);

  const childPage = await fetchConnector.fetchPage(conn, childUrl, {
    grantedRootPageIds: [rootId],
  });
  assert.match(childPage.text, /Child content/);

  await assert.rejects(
    () =>
      fetchConnector.fetchPage(conn, outsideId, {
        grantedRootPageIds: [rootId],
      }),
    (error: unknown) =>
      error instanceof NotionConnectorError && error.code === "access_denied",
  );

  await assert.rejects(
    () =>
      emptyConnector.fetchPage(conn, rootId, {
        grantedRootPageIds: [],
      }),
    (error: unknown) =>
      error instanceof NotionConnectorError && error.code === "access_denied",
  );
  assert.equal(emptySearchBodies.length, 0);
});
