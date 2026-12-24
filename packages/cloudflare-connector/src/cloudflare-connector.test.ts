import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertConnectorManifestV2 } from "@teyrin/contracts";

import {
  DeveloperIntelligenceError,
  DeveloperIntelligenceRepository,
} from "@teyrin/developer-intelligence";
import { LocalStateStore } from "@teyrin/local-state";

import {
  CLOUDFLARE_CAPABILITY_MANIFEST_V1,
  CLOUDFLARE_CONNECTOR_MANIFEST_V2,
  CloudflareApiTransport,
  CloudflareConnector,
  CloudflareConnectorError,
  CloudflareDevelopmentRuntime,
  type CloudflareSecretBroker,
} from "./index.js";

const accountId = "0123456789abcdef0123456789abcdef";
const token = ["fixture", "cloudflare", "credential"].join("-");

test("manifest refuses logs, source maps, writes, secret reads and storage mutation", () => {
  assert.deepEqual(CLOUDFLARE_CAPABILITY_MANIFEST_V1.allowedMethods, [
    "cloudflare.resources.read",
    "cloudflare.workers.snapshot",
    "cloudflare.pages.snapshot",
  ]);
  assert.ok(
    CLOUDFLARE_CAPABILITY_MANIFEST_V1.deniedCapabilities.includes(
      "cloudflare.secret.read",
    ),
  );
  assert.ok(
    CLOUDFLARE_CAPABILITY_MANIFEST_V1.deniedCapabilities.includes(
      "cloudflare.deploy",
    ),
  );
  assertConnectorManifestV2(CLOUDFLARE_CONNECTOR_MANIFEST_V2);
  assert.equal(CLOUDFLARE_CONNECTOR_MANIFEST_V2.transport, "fixed_https");
});

test("unknown methods fail before network access", async () => {
  let calls = 0;
  const transport = new CloudflareApiTransport({
    fetchImplementation: async () => {
      calls += 1;
      return json({ result: [], success: true });
    },
  });
  await assert.rejects(
    transport.read(
      accountId,
      token,
      "cloudflare.logs.summary" as "cloudflare.resources.read",
    ),
    (error: unknown) =>
      error instanceof CloudflareConnectorError &&
      error.code === "configuration",
  );
  assert.equal(calls, 0);
});

test("worker projection retains names and types but strips binding values and provider extras", async () => {
  const requested: string[] = [];
  const transport = new CloudflareApiTransport({
    fetchImplementation: async (url, init) => {
      requested.push(url);
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "manual");
      assert.equal(
        new Headers(init.headers).get("authorization"),
        `Bearer ${token}`,
      );
      if (url.endsWith("/workers/scripts")) {
        return json({
          result: [
            {
              compatibility_date: "2026-08-01",
              compatibility_flags: ["nodejs_compat"],
              id: "api-worker",
              routes: [{ pattern: "example.com/api/*", secret: "drop" }],
              provider_extra: "drop",
            },
          ],
          success: true,
        });
      }
      if (url.endsWith("/script-settings")) {
        return json({
          result: {
            bindings: [
              { name: "DATABASE_URL", type: "plain_text", value: "secret" },
              { name: "MY_KV", namespace_id: "private", type: "kv_namespace" },
            ],
            logpush: true,
            observability: { enabled: true },
            secret_values: ["drop"],
          },
          success: true,
        });
      }
      return json({
        result: {
          deployments: [
            {
              author_email: "drop@example.com",
              created_on: "2026-08-14T12:00:00.000Z",
              id: "deployment-1",
              source: "wrangler",
            },
          ],
        },
        success: true,
      });
    },
  });
  const result = await transport.read(
    accountId,
    token,
    "cloudflare.workers.snapshot",
  );
  assert.equal(requested.length, 3);
  const serialized = JSON.stringify(result);
  assert.match(serialized, /DATABASE_URL/);
  assert.match(serialized, /plain_text/);
  assert.doesNotMatch(serialized, /secret|private|drop@example/);
});

test("Pages projection strips environment, analytics and repository configuration values", async () => {
  const transport = new CloudflareApiTransport({
    fetchImplementation: async (url) => {
      if (url.includes("/deployments")) {
        return json({
          result: [
            {
              build_config: { env_vars: { KEY: { value: "secret" } } },
              created_on: "2026-08-14T12:00:00.000Z",
              environment: "production",
              id: "pages-deployment-1",
              latest_stage: { status: "success" },
              source: { config: { owner: "private-owner" } },
            },
          ],
          success: true,
        });
      }
      return json({
        result: [
          {
            build_config: {
              env_vars: { PASSWORD: { type: "secret_text", value: "secret" } },
              web_analytics_token: "private",
            },
            compatibility_date: "2026-08-01",
            compatibility_flags: [],
            created_on: "2026-08-01T00:00:00.000Z",
            name: "teyrin-pages",
            production_branch: "main",
          },
        ],
        success: true,
      });
    },
  });
  const result = await transport.read(
    accountId,
    token,
    "cloudflare.pages.snapshot",
  );
  const serialized = JSON.stringify(result);
  assert.match(serialized, /teyrin-pages/);
  assert.match(serialized, /pages-deployment-1/);
  assert.doesNotMatch(serialized, /PASSWORD|analytics|private-owner|secret/);
});

test("oversized and stalled responses fail closed", async () => {
  const oversized = new CloudflareApiTransport({
    fetchImplementation: async () =>
      new Response("{}", {
        headers: { "content-length": String(2 * 1024 * 1024 + 1) },
      }),
  });
  await assert.rejects(
    oversized.read(accountId, token, "cloudflare.workers.snapshot"),
    (error: unknown) =>
      error instanceof CloudflareConnectorError &&
      error.code === "invalid_provider_response",
  );

  const stalled = new CloudflareApiTransport({
    fetchImplementation: async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true },
        );
      }),
    timeoutMs: 5,
  });
  await assert.rejects(
    stalled.read(accountId, token, "cloudflare.workers.snapshot"),
    (error: unknown) =>
      error instanceof CloudflareConnectorError &&
      error.code === "provider_unavailable",
  );
});

test("aggregate deadline and caller cancellation stop resource fan-out", async () => {
  let calls = 0;
  const aggregateBound = new CloudflareApiTransport({
    fetchImplementation: async (url, init) => {
      calls += 1;
      if (url.endsWith("/workers/scripts")) {
        return json({
          result: [{ id: "first" }, { id: "second" }],
          success: true,
        });
      }
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true },
        );
      });
    },
    operationTimeoutMs: 10,
    timeoutMs: 1_000,
  });
  await assert.rejects(
    aggregateBound.read(accountId, token, "cloudflare.workers.snapshot"),
    (error: unknown) =>
      error instanceof CloudflareConnectorError &&
      error.code === "provider_unavailable",
  );
  assert.equal(calls, 3, "no request for the second Worker may start");

  let callerCalls = 0;
  const callerBound = new CloudflareApiTransport({
    fetchImplementation: async (_url, init) => {
      callerCalls += 1;
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true },
        );
      });
    },
    operationTimeoutMs: 1_000,
    timeoutMs: 1_000,
  });
  const controller = new AbortController();
  const pending = callerBound.read(
    accountId,
    token,
    "cloudflare.resources.read",
    controller.signal,
  );
  controller.abort();
  await assert.rejects(
    pending,
    (error: unknown) =>
      error instanceof CloudflareConnectorError &&
      error.code === "provider_unavailable",
  );
  assert.equal(callerCalls, 2);
});

test("connection token is stored only after exact account read permissions succeed", async () => {
  const stored: unknown[] = [];
  const broker: CloudflareSecretBroker = {
    async issueCloudflareApiToken() {
      return { apiToken: token };
    },
    async revokeCloudflareCredential() {},
    async storeCloudflareCredential(input) {
      stored.push(input);
    },
  };
  const connector = new CloudflareConnector({
    scope: {
      tenantId: "tenant_alpha",
      userId: "user_alpha",
      workspaceId: "workspace_alpha",
    },
    secretBroker: broker,
    transport: new CloudflareApiTransport({
      fetchImplementation: async () => json({ result: [], success: true }),
    }),
  });
  const result = await connector.connectApiToken(token, accountId);
  assert.equal(result.profile.provider, "cloudflare");
  assert.equal(result.profile.scope.workspaceId, "workspace_alpha");
  assert.equal(stored.length, 1);
});

test("snapshot survives restart and provider access loss revokes cached evidence", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-cloudflare-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "cloudflare.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: new Uint8Array(32).fill(19),
        keyId: "cloudflare-test-key",
      }),
    },
    profileId: "cloudflare-workspace-alpha",
  });
  const scope = {
    tenantId: "tenant_alpha",
    userId: "user_alpha",
    workspaceId: "workspace_alpha",
  } as const;
  let denied = false;
  const broker: CloudflareSecretBroker = {
    async issueCloudflareApiToken() {
      return { apiToken: token };
    },
    async revokeCloudflareCredential() {},
    async storeCloudflareCredential() {},
  };
  const transport = new CloudflareApiTransport({
    fetchImplementation: async (url) => {
      if (denied) return new Response("forbidden", { status: 403 });
      if (url.includes("/pages/projects")) {
        return json({ result: [], success: true });
      }
      return json({ result: [], success: true });
    },
  });
  try {
    const repository = new DeveloperIntelligenceRepository({
      manifests: [CLOUDFLARE_CAPABILITY_MANIFEST_V1],
      scope,
      store,
    });
    const connector = new CloudflareConnector({
      scope,
      secretBroker: broker,
      transport,
    });
    const runtime = new CloudflareDevelopmentRuntime({ connector, repository });
    const connection = await connector.connectApiToken(token, accountId);
    runtime.registerConnection(connection, "register_cloudflare");
    const grant = await runtime.grantAccount({
      accountId,
      classificationCeiling: "internal",
      connectionId: connection.profile.id,
      idempotencyKey: "grant_cloudflare",
    });
    const snapshot = await runtime.syncAccount({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: "sync_cloudflare",
    });
    const evidenceId = repository.listEvidence()[0]?.id;
    assert.ok(evidenceId);
    const restarted = new DeveloperIntelligenceRepository({
      manifests: [CLOUDFLARE_CAPABILITY_MANIFEST_V1],
      scope,
      store,
    });
    assert.equal(
      restarted.readEvidence(evidenceId, new Date()).envelope.locator
        .snapshotId,
      snapshot.id,
    );

    denied = true;
    await assert.rejects(
      runtime.syncAccount({
        connectionId: connection.profile.id,
        grantId: grant.id,
        idempotencyKey: "sync_cloudflare_denied",
      }),
      (error: unknown) =>
        error instanceof CloudflareConnectorError &&
        error.code === "access_denied",
    );
    assert.equal(
      repository.listGrants().find((candidate) => candidate.id === grant.id)
        ?.status,
      "revoked",
    );
    assert.throws(
      () => repository.readEvidence(evidenceId, new Date()),
      DeveloperIntelligenceError,
    );
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("Pages direct upload creates a missing project, sends a manifest keyed by digest and never leaks the token", async () => {
  const calls: { body?: unknown; method?: string; url: string }[] = [];
  const transport = new CloudflareApiTransport({
    fetchImplementation: async (url, init) => {
      calls.push({ body: init.body, method: init.method, url });
      assert.equal(
        new Headers(init.headers).get("authorization"),
        `Bearer ${token}`,
      );
      if (init.method === "GET") return new Response("{}", { status: 404 });
      if (url.endsWith("/pages/projects")) {
        assert.deepEqual(JSON.parse(String(init.body)), {
          name: "my-site",
          production_branch: "main",
        });
        return json({ result: { name: "my-site" }, success: true });
      }
      return json({
        result: {
          environment: "production",
          id: "dep-1",
          url: "https://abc123.my-site.pages.dev",
        },
        success: true,
      });
    },
  });
  const html = Buffer.from("<h1>hi</h1>");
  const result = await transport.deployPagesDirectUpload(accountId, token, {
    files: [
      { content: html, path: "index.html" },
      { content: html, path: "copy/index.html" },
      { content: Buffer.from("a{}"), path: "assets/app.css" },
    ],
    projectName: "my-site",
  });
  assert.deepEqual(result, {
    deploymentId: "dep-1",
    environment: "production",
    projectName: "my-site",
    url: "https://abc123.my-site.pages.dev",
  });
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.url.split("/client/v4")[1]}`),
    [
      `GET /accounts/${accountId}/pages/projects/my-site`,
      `POST /accounts/${accountId}/pages/projects`,
      `POST /accounts/${accountId}/pages/projects/my-site/deployments`,
    ],
  );
  const form = calls[2]!.body as FormData;
  assert.ok(form instanceof FormData);
  const manifest = JSON.parse(String(form.get("manifest"))) as Record<
    string,
    string
  >;
  assert.deepEqual(Object.keys(manifest).sort(), [
    "/assets/app.css",
    "/copy/index.html",
    "/index.html",
  ]);
  assert.equal(manifest["/index.html"], manifest["/copy/index.html"]);
  assert.match(manifest["/index.html"]!, /^[0-9a-f]{32}$/u);
  const uploaded = form.get(manifest["/index.html"]!) as File;
  assert.equal(await uploaded.text(), "<h1>hi</h1>");
  assert.equal(form.has("branch"), false);
  assert.ok(!JSON.stringify(manifest).includes(token));
});

test("Pages direct upload skips project creation when it exists and passes the branch", async () => {
  const methods: string[] = [];
  let sentBranch: unknown;
  const transport = new CloudflareApiTransport({
    fetchImplementation: async (_url, init) => {
      methods.push(String(init.method));
      if (init.method === "GET") {
        return json({ result: { name: "my-site" }, success: true });
      }
      sentBranch = (init.body as FormData).get("branch");
      return json({
        result: {
          environment: "preview",
          id: "dep-2",
          url: "https://x.my-site.pages.dev",
        },
        success: true,
      });
    },
  });
  const result = await transport.deployPagesDirectUpload(accountId, token, {
    branch: "feature/x",
    files: [{ content: Buffer.from("x"), path: "a.txt" }],
    projectName: "my-site",
  });
  assert.deepEqual(methods, ["GET", "POST"]);
  assert.equal(sentBranch, "feature/x");
  assert.equal(result.environment, "preview");
});

test("Pages direct upload validates names, paths and sizes before any request", async () => {
  let calls = 0;
  const transport = new CloudflareApiTransport({
    fetchImplementation: async () => {
      calls += 1;
      return json({ result: {}, success: true });
    },
  });
  const ok = [{ content: Buffer.from("x"), path: "index.html" }];
  const bad = (
    input: Parameters<typeof transport.deployPagesDirectUpload>[2],
  ) =>
    assert.rejects(
      transport.deployPagesDirectUpload(accountId, token, input),
      (error: unknown) =>
        error instanceof CloudflareConnectorError &&
        error.code === "configuration" &&
        !error.message.includes(token),
    );
  await bad({ files: ok, projectName: "Bad_Name" });
  await bad({ files: ok, projectName: "-leading" });
  await bad({ files: ok, projectName: "a".repeat(59) });
  await bad({ files: [], projectName: "ok" });
  await bad({
    files: [{ content: Buffer.from("x"), path: "../escape.txt" }],
    projectName: "ok",
  });
  await bad({
    files: [{ content: Buffer.from("x"), path: "/abs.txt" }],
    projectName: "ok",
  });
  await bad({
    files: [{ content: Buffer.from("x"), path: "a\\b.txt" }],
    projectName: "ok",
  });
  await bad({
    files: [
      { content: Buffer.from("x"), path: "a.txt" },
      { content: Buffer.from("y"), path: "a.txt" },
    ],
    projectName: "ok",
  });
  await bad({
    files: [{ content: Buffer.alloc(10 * 1024 * 1024 + 1), path: "big.bin" }],
    projectName: "ok",
  });
  await bad({
    files: Array.from({ length: 2_001 }, (_, index) => ({
      content: Buffer.from("x"),
      path: `f${index}.txt`,
    })),
    projectName: "ok",
  });
  await bad({ branch: "bad branch", files: ok, projectName: "ok" });
  assert.equal(calls, 0);
});

test("Pages deploy failures carry a short provider reason but never the token", async () => {
  const transport = new CloudflareApiTransport({
    fetchImplementation: async (_url, init) =>
      init.method === "GET"
        ? json({ result: {}, success: true })
        : new Response(
            JSON.stringify({
              errors: [{ code: 8000007, message: "Project not found" }],
              success: false,
            }),
            { status: 400 },
          ),
  });
  await assert.rejects(
    transport.deployPagesDirectUpload(accountId, token, {
      files: [{ content: Buffer.from("x"), path: "a.txt" }],
      projectName: "ok",
    }),
    (error: unknown) =>
      error instanceof CloudflareConnectorError &&
      error.code === "provider_unavailable" &&
      error.message.includes("8000007: Project not found") &&
      !error.message.includes(token),
  );
  const denied = new CloudflareApiTransport({
    fetchImplementation: async () =>
      new Response(`denied for ${token}`, { status: 403 }),
  });
  await assert.rejects(
    denied.deployPagesDirectUpload(accountId, token, {
      files: [{ content: Buffer.from("x"), path: "a.txt" }],
      projectName: "ok",
    }),
    (error: unknown) =>
      error instanceof CloudflareConnectorError &&
      error.code === "access_denied" &&
      !error.message.includes(token),
  );
});

test("Worker deploy sends an ES module multipart PUT and reports a workers.dev URL", async () => {
  let put: { body: FormData; url: string } | undefined;
  const transport = new CloudflareApiTransport({
    fetchImplementation: async (url, init) => {
      if (init.method === "PUT") {
        put = { body: init.body as FormData, url };
        return json({ result: { id: "edge-api" }, success: true });
      }
      assert.ok(url.endsWith("/workers/subdomain"));
      return json({ result: { subdomain: "owner" }, success: true });
    },
  });
  const result = await transport.deployWorkerScript(accountId, token, {
    compatibilityDate: "2026-05-01",
    moduleContent: "export default { fetch() { return new Response('ok'); } };",
    scriptName: "edge-api",
  });
  assert.deepEqual(result, {
    id: "edge-api",
    scriptName: "edge-api",
    url: "https://edge-api.owner.workers.dev",
    workersDevUrl: "https://edge-api.owner.workers.dev",
  });
  assert.ok(put);
  assert.ok(
    put.url.endsWith(`/accounts/${accountId}/workers/scripts/edge-api`),
  );
  const metadata = JSON.parse(await (put.body.get("metadata") as Blob).text());
  assert.deepEqual(metadata, {
    compatibility_date: "2026-05-01",
    main_module: "worker.js",
  });
  const module = put.body.get("worker.js") as File;
  assert.equal(module.type, "application/javascript+module");
  assert.match(await module.text(), /export default/u);
});

test("Worker deploy falls back to the dashboard link and validates names", async () => {
  const transport = new CloudflareApiTransport({
    fetchImplementation: async (_url, init) =>
      init.method === "PUT"
        ? json({ result: { id: "w" }, success: true })
        : new Response("no", { status: 404 }),
  });
  const result = await transport.deployWorkerScript(accountId, token, {
    moduleContent: "export default {};",
    scriptName: "w",
  });
  assert.match(result.url, /^https:\/\/dash\.cloudflare\.com\//u);
  assert.equal(result.workersDevUrl, undefined);
  for (const input of [
    { moduleContent: "x", scriptName: "Bad_Name" },
    { moduleContent: "x", scriptName: "ok", entryName: "../evil.js" },
    { moduleContent: "x", scriptName: "ok", entryName: "worker.py" },
    { moduleContent: "x", scriptName: "ok", compatibilityDate: "yesterday" },
    { moduleContent: "", scriptName: "ok" },
  ]) {
    await assert.rejects(
      transport.deployWorkerScript(accountId, token, input),
      (error: unknown) =>
        error instanceof CloudflareConnectorError &&
        error.code === "configuration",
    );
  }
});

test("connector deploy wrappers issue the token from the broker and never return it", async () => {
  let issued = 0;
  const broker: CloudflareSecretBroker = {
    async issueCloudflareApiToken() {
      issued += 1;
      return { apiToken: token };
    },
    async revokeCloudflareCredential() {},
    async storeCloudflareCredential() {},
  };
  const connector = new CloudflareConnector({
    scope: {
      tenantId: "tenant_alpha",
      userId: "user_alpha",
      workspaceId: "workspace_alpha",
    },
    secretBroker: broker,
    transport: new CloudflareApiTransport({
      fetchImplementation: async (url, init) => {
        assert.equal(
          new Headers(init.headers).get("authorization"),
          `Bearer ${token}`,
        );
        if (url.includes("/pages/projects?")) {
          return json({
            result: [
              {
                name: "site",
                production_branch: "main",
                subdomain: "site.pages.dev",
              },
            ],
            success: true,
          });
        }
        if (url.endsWith("/workers/scripts")) {
          return json({
            result: [{ id: "edge", modified_on: "2026-08-14T12:00:00.000Z" }],
            success: true,
          });
        }
        return json({
          result: {
            environment: "production",
            id: "dep",
            url: "https://dep.site.pages.dev",
          },
          success: true,
        });
      },
    }),
  });
  const { profile } = await connector.connectApiToken(token, accountId);
  issued = 0;
  const list = await connector.listProjects(profile, accountId);
  assert.deepEqual(list, {
    pages: [
      { name: "site", productionBranch: "main", url: "https://site.pages.dev" },
    ],
    workers: [{ modifiedOn: "2026-08-14T12:00:00.000Z", name: "edge" }],
  });
  const deployed = await connector.deployPages(profile, accountId, {
    createProjectIfMissing: false,
    files: [{ content: Buffer.from("x"), path: "index.html" }],
    projectName: "site",
  });
  assert.equal(deployed.url, "https://dep.site.pages.dev");
  assert.equal(issued, 2);
  assert.ok(!JSON.stringify({ deployed, list }).includes(token));
});

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
    status: 200,
  });
}
