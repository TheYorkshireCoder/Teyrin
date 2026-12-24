import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { assertModelToolDefinition } from "@teyrin/contracts";

import type { ToolWriteGateV1 } from "../src/main/connector-tools.js";
import {
  McpHub,
  assertServerInput,
  type McpServerConfigV1,
} from "../src/main/mcp-hub.js";
import {
  McpOAuthManager,
  McpOAuthReauthError,
  assertClientIdMetadataDocumentUrl,
  assertPublicHttpsUrl,
  assertPublicHttpsUrlSync,
  discoverMcpOAuthMetadata,
  isMcpOAuthReauthError,
  registerDynamicMcpClient,
  type McpOAuthEncryptionV1,
} from "../src/main/mcp-oauth.js";

function mockEncryption(available = true): McpOAuthEncryptionV1 {
  return {
    available: () => available,
    decrypt: (encrypted: Buffer) => {
      const text = encrypted.toString("utf8");
      if (!text.startsWith("vault:")) throw new Error("corrupt vault");
      return Buffer.from(text.slice(6), "base64").toString("utf8");
    },
    encrypt: (plaintext: string) =>
      Buffer.from(
        `vault:${Buffer.from(plaintext, "utf8").toString("base64")}`,
        "utf8",
      ),
  };
}

function memoryStore() {
  let configs: readonly McpServerConfigV1[] = [];
  return {
    load: () => configs,
    save: (next: readonly McpServerConfigV1[]) => {
      configs = next;
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

test("assertPublicHttpsUrl blocks non-HTTPS, private/metadata IPs, local hosts, and DNS rebinding", async () => {
  const blocked = [
    "http://mcp.linear.app/mcp",
    "file:///etc/passwd",
    "https://user:pass@mcp.linear.app/mcp",
    "https://localhost/mcp",
    "https://api.localhost/mcp",
    "https://service.local/mcp",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://127.0.0.1/mcp",
    "https://169.254.169.254/latest/meta-data/",
    "https://10.0.0.5/mcp",
    "https://172.16.0.1/mcp",
    "https://192.168.1.10/mcp",
    "https://100.64.0.1/mcp",
    "https://[::1]/mcp",
    "https://[fc00::1]/mcp",
    "https://[fe80::1]/mcp",
    "https://[::ffff:127.0.0.1]/mcp",
    "https://2130706433/mcp",
    "https://0x7f000001/mcp",
  ];
  for (const candidate of blocked) {
    assert.throws(
      () => assertPublicHttpsUrlSync(candidate),
      TypeError,
      `Expected SSRF guard to block ${candidate}`,
    );
  }

  assert.equal(
    assertPublicHttpsUrlSync("https://mcp.linear.app/mcp").toString(),
    "https://mcp.linear.app/mcp",
  );

  // DNS rebinding guard blocks public-looking hostnames resolving to metadata/loopback IPs.
  await assert.rejects(
    assertPublicHttpsUrl("https://rebind.example/mcp", "Test URL", {
      dnsLookup: async () => [{ address: "169.254.169.254", family: 4 }],
    }),
    /private or non-public/u,
  );
  await assert.rejects(
    assertPublicHttpsUrl("https://rebind6.example/mcp", "Test URL", {
      dnsLookup: async () => [{ address: "::1", family: 6 }],
    }),
    /private or non-public/u,
  );
  const resolved = await assertPublicHttpsUrl(
    "https://mcp.linear.app/mcp",
    "Test URL",
    {
      dnsLookup: async () => [{ address: "104.18.32.7", family: 4 }],
    },
  );
  assert.equal(resolved.hostname, "mcp.linear.app");
});

test("discoverMcpOAuthMetadata follows RFC 9728 -> RFC 8414 with redirect:error and rejects SSRF metadata", async () => {
  const requests: {
    readonly redirect?: RequestRedirect;
    readonly url: string;
  }[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push({ redirect: init?.redirect, url });
    if (
      url === "https://mcp.linear.app/.well-known/oauth-protected-resource/mcp"
    ) {
      return jsonResponse({
        authorization_servers: ["https://auth.linear.app"],
        resource: "https://mcp.linear.app/mcp",
        scopes_supported: ["read", "issues:write"],
      });
    }
    if (
      url === "https://auth.linear.app/.well-known/oauth-authorization-server"
    ) {
      return jsonResponse({
        authorization_endpoint: "https://auth.linear.app/oauth/authorize",
        code_challenge_methods_supported: ["S256"],
        issuer: "https://auth.linear.app",
        registration_endpoint: "https://auth.linear.app/oauth/register",
        token_endpoint: new URL(
          "/oauth/token",
          "https://auth.linear.app",
        ).toString(),
      });
    }
    return new Response("not found", { status: 404 });
  };

  const metadata = await discoverMcpOAuthMetadata(
    "https://mcp.linear.app/mcp",
    { fetchImplementation: mockFetch },
  );
  assert.equal(
    metadata.authorizationEndpoint,
    "https://auth.linear.app/oauth/authorize",
  );
  assert.equal(metadata.tokenEndpoint, "https://auth.linear.app/oauth/token");
  assert.equal(
    metadata.registrationEndpoint,
    "https://auth.linear.app/oauth/register",
  );
  assert.equal(metadata.resource, "https://mcp.linear.app/mcp");
  assert.deepEqual(metadata.scopesSupported, ["read", "issues:write"]);
  assert.ok(
    requests.every((req) => req.redirect === "error"),
    "every metadata fetch must set redirect: error",
  );

  // Rejects untrusted metadata pointing to private/SSRF endpoints.
  await assert.rejects(
    discoverMcpOAuthMetadata("https://evil.example/mcp", {
      fetchImplementation: async (input) => {
        const url = String(input);
        if (url.includes("oauth-protected-resource")) {
          return jsonResponse({
            authorization_servers: ["https://169.254.169.254/"],
          });
        }
        return new Response("", { status: 404 });
      },
    }),
    /private or local IP/u,
  );

  // Rejects servers that advertise PKCE without S256.
  await assert.rejects(
    discoverMcpOAuthMetadata("https://legacy.example/mcp", {
      fetchImplementation: async (input) => {
        const url = String(input);
        if (url.includes("oauth-authorization-server")) {
          return jsonResponse({
            authorization_endpoint: "https://legacy.example/authorize",
            code_challenge_methods_supported: ["plain"],
            token_endpoint: new URL(
              "/token",
              "https://legacy.example",
            ).toString(),
          });
        }
        return new Response("", { status: 404 });
      },
    }),
    /PKCE S256/u,
  );

  // RFC 8414 §3.3: rejects missing or mismatched authorization server issuer.
  await assert.rejects(
    discoverMcpOAuthMetadata("https://mixup.example/mcp", {
      fetchImplementation: async (input) => {
        const url = String(input);
        if (url.includes("oauth-authorization-server")) {
          return jsonResponse({
            authorization_endpoint: "https://mixup.example/authorize",
            code_challenge_methods_supported: ["S256"],
            issuer: "https://evil-issuer.example",
            token_endpoint: new URL(
              "/token",
              "https://mixup.example",
            ).toString(),
          });
        }
        return new Response("", { status: 404 });
      },
    }),
    /issuer does not match/u,
  );
  await assert.rejects(
    discoverMcpOAuthMetadata("https://missing-issuer.example/mcp", {
      fetchImplementation: async (input) => {
        const url = String(input);
        if (url.includes("oauth-authorization-server")) {
          return jsonResponse({
            authorization_endpoint: "https://missing-issuer.example/authorize",
            code_challenge_methods_supported: ["S256"],
            token_endpoint: new URL(
              "/token",
              "https://missing-issuer.example",
            ).toString(),
          });
        }
        return new Response("", { status: 404 });
      },
    }),
    /missing a valid issuer/u,
  );
});

test("registerDynamicMcpClient sends RFC 7591 public PKCE desktop client payload", async () => {
  let capturedBody: Record<string, unknown> | undefined;
  let capturedRedirect: RequestRedirect | undefined;
  const registered = await registerDynamicMcpClient({
    fetchImplementation: async (_input, init) => {
      capturedRedirect = init?.redirect;
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      return jsonResponse({ client_id: "dyn_client_abc123" }, 201);
    },
    redirectUri: "http://127.0.0.1:54321/mcp/oauth/callback",
    registrationEndpoint: "https://auth.linear.app/oauth/register",
  });
  assert.equal(registered.clientId, "dyn_client_abc123");
  assert.equal(capturedRedirect, "error");
  assert.equal(capturedBody?.["token_endpoint_auth_method"], "none");
  assert.deepEqual(capturedBody?.["redirect_uris"], [
    "http://127.0.0.1:54321/mcp/oauth/callback",
  ]);
  assert.deepEqual(capturedBody?.["grant_types"], [
    "authorization_code",
    "refresh_token",
  ]);
});

test("OAuth registration stops reading an oversized response stream", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(32 * 1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    registerDynamicMcpClient({
      fetchImplementation: async () => new Response(stream),
      redirectUri: "http://127.0.0.1:54321/mcp/oauth/callback",
      registrationEndpoint: "https://auth.linear.app/oauth/register",
    }),
    /response exceeded its permitted size/u,
  );
  assert.equal(cancelled, true);
});

test("production OAuth registration revalidates the address used by the transport", async () => {
  let lookups = 0;
  await assert.rejects(
    registerDynamicMcpClient({
      dnsLookup: async () => [
        { address: ++lookups === 1 ? "8.8.8.8" : "127.0.0.1" },
      ],
      redirectUri: "http://127.0.0.1:54321/mcp/oauth/callback",
      registrationEndpoint: "https://auth.example/oauth/register",
    }),
    /did not resolve exclusively to public addresses/u,
  );
  assert.equal(lookups, 2);
});

test("McpOAuthManager completes full PKCE S256 flow, encrypts tokens, refreshes transparently, and wipes cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-mcp-oauth-"));
  const accessToken1 = ["mcp_access", "initialTokenSecret111"].join("_");
  const refreshToken1 = ["mcp_refresh", "initialRefreshSecret222"].join("_");
  const accessToken2 = ["mcp_access", "rotatedTokenSecret333"].join("_");
  const refreshToken2 = ["mcp_refresh", "rotatedRefreshSecret444"].join("_");
  let nowMs = Date.parse("2030-05-01T10:00:00.000Z");
  let lastChallenge = "";
  let refreshCalls = 0;
  let failRefresh = false;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    assert.equal(init?.redirect, "error");
    if (
      url === "https://mcp.linear.app/.well-known/oauth-protected-resource/mcp"
    ) {
      return jsonResponse({
        authorization_servers: ["https://auth.linear.app"],
        resource: "https://mcp.linear.app/mcp",
      });
    }
    if (
      url === "https://auth.linear.app/.well-known/oauth-authorization-server"
    ) {
      return jsonResponse({
        authorization_endpoint: "https://auth.linear.app/authorize",
        code_challenge_methods_supported: ["S256"],
        issuer: "https://auth.linear.app",
        registration_endpoint: "https://auth.linear.app/register",
        token_endpoint: new URL("/token", "https://auth.linear.app").toString(),
      });
    }
    if (url === "https://auth.linear.app/register") {
      return jsonResponse({ client_id: "teyrin_dyn_linear" }, 201);
    }
    if (url === "https://auth.linear.app/token") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      if (form.get("grant_type") === "authorization_code") {
        assert.equal(form.get("client_id"), "teyrin_dyn_linear");
        assert.equal(form.get("code"), "auth-code-987");
        const verifier = form.get("code_verifier") ?? "";
        const recomputed = createHash("sha256")
          .update(verifier, "utf8")
          .digest("base64url");
        assert.equal(
          recomputed,
          lastChallenge,
          "token exchange code_verifier must match S256 code_challenge",
        );
        return jsonResponse({
          access_token: accessToken1,
          expires_in: 3_600,
          refresh_token: refreshToken1,
          token_type: "Bearer",
        });
      }
      if (form.get("grant_type") === "refresh_token") {
        refreshCalls += 1;
        if (failRefresh) {
          return jsonResponse(
            {
              error: "invalid_grant",
              error_description: `Expired refresh token ${refreshToken2}`,
            },
            400,
          );
        }
        assert.equal(form.get("refresh_token"), refreshToken1);
        return jsonResponse({
          access_token: accessToken2,
          expires_in: 3_600,
          refresh_token: refreshToken2,
          token_type: "Bearer",
        });
      }
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const manager = new McpOAuthManager({
      encryption: mockEncryption(true),
      fetchImplementation: mockFetch,
      now: () => nowMs,
      openExternal: async (url) => {
        const parsed = new URL(url);
        assert.equal(parsed.origin, "https://auth.linear.app");
        assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
        lastChallenge = parsed.searchParams.get("code_challenge") ?? "";
        const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
        const state = parsed.searchParams.get("state") ?? "";
        const callback = new URL(redirectUri);
        callback.searchParams.set("code", "auth-code-987");
        callback.searchParams.set("state", state);
        const res = await fetch(callback.toString());
        assert.equal(res.status, 200);
      },
      vaultDirectory: dir,
    });

    assert.equal(manager.getOAuthStatus("mcp_linear_1"), "signed_out");
    const status = await manager.connect({
      serverId: "mcp_linear_1",
      serverUrl: "https://mcp.linear.app/mcp",
    });
    assert.equal(status, "connected");
    assert.equal(manager.getOAuthStatus("mcp_linear_1"), "connected");

    // Tokens on disk are strictly encrypted (zero plaintext token on disk).
    const vaultFile = join(dir, "mcp_linear_1.oauth.enc");
    assert.equal(existsSync(vaultFile), true);
    const rawVault = readFileSync(vaultFile, "utf8");
    assert.doesNotMatch(rawVault, /initialTokenSecret111/u);
    assert.doesNotMatch(rawVault, /initialRefreshSecret222/u);

    // Unexpired token returns directly without hitting refresh endpoint.
    assert.equal(
      await manager.getValidAccessToken("mcp_linear_1"),
      accessToken1,
    );
    assert.equal(refreshCalls, 0);

    // Advance time into the 60s expiry window -> transparent refresh fires!
    nowMs += 3_550 * 1_000;
    assert.equal(
      await manager.getValidAccessToken("mcp_linear_1"),
      accessToken2,
    );
    assert.equal(refreshCalls, 1);

    // Advance time again and simulate refresh rejection -> marks needs_reauth cleanly without leaking token!
    nowMs += 3_600 * 1_000;
    failRefresh = true;
    await assert.rejects(
      manager.getValidAccessToken("mcp_linear_1"),
      (error: unknown) => {
        assert.equal(isMcpOAuthReauthError(error), true);
        assert.ok(error instanceof McpOAuthReauthError);
        assert.doesNotMatch(error.message, /rotatedRefreshSecret444/u);
        return true;
      },
    );
    assert.equal(manager.getOAuthStatus("mcp_linear_1"), "needs_reauth");

    // Clearing tokens removes the encrypted file and resets status to signed_out.
    await manager.clearOAuthTokens("mcp_linear_1");
    assert.equal(existsSync(vaultFile), false);
    assert.equal(manager.getOAuthStatus("mcp_linear_1"), "signed_out");
  } finally {
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("McpOAuthManager rejects mismatched callback state without exchanging tokens", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-mcp-state-"));
  let tokenExchangeCalled = false;
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("oauth-authorization-server")) {
      return jsonResponse({
        authorization_endpoint: "https://auth.example.com/authorize",
        code_challenge_methods_supported: ["S256"],
        issuer: "https://auth.example.com",
        token_endpoint: new URL(
          "/token",
          "https://auth.example.com",
        ).toString(),
      });
    }
    if (url.includes("/token")) {
      tokenExchangeCalled = true;
    }
    return new Response("", { status: 404 });
  };

  try {
    const manager = new McpOAuthManager({
      encryption: mockEncryption(true),
      fetchImplementation: mockFetch,
      openExternal: async (url) => {
        const parsed = new URL(url);
        const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
        const callback = new URL(redirectUri);
        callback.searchParams.set("code", "stolen-code");
        callback.searchParams.set("state", "forged-wrong-state");
        const res = await fetch(callback.toString());
        assert.equal(res.status, 400);
      },
      vaultDirectory: dir,
    });

    await assert.rejects(
      manager.connect({
        clientId: "static-client-id",
        serverId: "mcp_state_check",
        serverUrl: "https://auth.example.com/mcp",
      }),
      /state did not match/u,
    );
    assert.equal(tokenExchangeCalled, false);
    assert.equal(manager.getOAuthStatus("mcp_state_check"), "signed_out");
  } finally {
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("McpHub OAuth connect/disconnect/remove preserves F01 classification, approval gates, and zero token leaks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-mcp-hub-oauth-"));
  const secretToken = ["mcp_hub_tok", "superSecretOAuthBearer999"].join("_");
  let tokenPassedToConnector: string | undefined;
  const approving: ToolWriteGateV1 & { asked: string[] } = {
    asked: [],
    async run(request, execute) {
      this.asked.push(request.question);
      return { status: "done", ...(await execute()) };
    },
  };

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("oauth-authorization-server")) {
      return jsonResponse({
        authorization_endpoint: "https://auth.linear.app/authorize",
        code_challenge_methods_supported: ["S256"],
        issuer: "https://mcp.linear.app",
        registration_endpoint: "https://auth.linear.app/register",
        token_endpoint: new URL("/token", "https://auth.linear.app").toString(),
      });
    }
    if (url.includes("/register")) {
      return jsonResponse({ client_id: "hub_dyn_client" }, 201);
    }
    if (url.includes("/token")) {
      return jsonResponse({
        access_token: secretToken,
        expires_in: 3_600,
      });
    }
    return new Response("", { status: 404 });
  };

  const oauth = new McpOAuthManager({
    encryption: mockEncryption(true),
    fetchImplementation: mockFetch,
    openExternal: async (url) => {
      const parsed = new URL(url);
      const callback = new URL(parsed.searchParams.get("redirect_uri") ?? "");
      callback.searchParams.set("code", "hub-code");
      callback.searchParams.set(
        "state",
        parsed.searchParams.get("state") ?? "",
      );
      await fetch(callback.toString());
    },
    vaultDirectory: dir,
  });

  const hub = new McpHub(
    memoryStore(),
    async (config, authOptions) => {
      if (config.authMode === "oauth") {
        tokenPassedToConnector = await authOptions?.getOAuthAccessToken?.(
          config.id,
        );
      }
      return {
        callTool: async () => ({
          content: [{ text: "issue created", type: "text" }],
        }),
        close: async () => undefined,
        listTools: async () => ({
          tools: [
            {
              annotations: { readOnlyHint: true },
              description: "List Linear issues",
              inputSchema: {
                properties: { team: { type: "string" } },
                type: "object",
              },
              name: "list_issues",
            },
          ],
        }),
      };
    },
    assertModelToolDefinition,
    oauth,
  );

  try {
    // Rejects OAuth over plain HTTP even on loopback.
    assert.throws(
      () =>
        assertServerInput({
          authMode: "oauth",
          name: "BadLocalOAuth",
          transport: "http",
          url: "http://127.0.0.1:8080/mcp",
        }),
      /HTTPS/u,
    );

    const added = hub.add({
      authMode: "oauth",
      name: "Linear",
      transport: "http",
      url: "https://mcp.linear.app/mcp",
    });
    assert.equal(added.authMode, "oauth");
    assert.equal(added.oauthStatus, "signed_out");

    // Testing before signing in reports needs_reauth cleanly.
    const beforeAuth = await hub.test(added.id);
    assert.equal(beforeAuth.status, "needs_reauth");
    assert.equal(beforeAuth.oauthStatus, "needs_reauth");

    // 1-click browser OAuth sign-in connects and exposes tools.
    const connected = await hub.connectServerOAuth(added.id);
    assert.equal(connected.status, "ready");
    assert.equal(connected.oauthStatus, "connected");
    assert.equal(tokenPassedToConnector, secretToken);
    assert.doesNotMatch(
      JSON.stringify(hub.list()),
      /superSecretOAuthBearer999/u,
      "OAuth access token must never appear in McpServerViewV1",
    );

    // F01 classification & approval gates stay 100% intact.
    const tools = await hub.tools(approving, 24_000);
    const listIssues = tools.find(
      (tool) => tool.name === "mcp.linear.list_issues",
    );
    assert.ok(listIssues);
    assert.deepEqual(listIssues.applicableClassifications, [
      "public",
      "internal",
    ]);
    assert.equal(listIssues.effectClass, "write");
    const callRes = await listIssues.execute({ team: "ENG" }, undefined, {
      toolCallId: "call_linear_1",
    });
    assert.equal(callRes.status, "success");
    assert.equal(approving.asked.length, 1);

    // Disconnect wipes tokens cleanly.
    const disconnected = await hub.disconnectServerOAuth(added.id);
    assert.equal(disconnected.oauthStatus, "signed_out");
    assert.equal(oauth.getOAuthStatus(added.id), "signed_out");

    // Reconnect then remove -> remove wipes tokens cleanly too.
    await hub.connectServerOAuth(added.id);
    assert.equal(oauth.getOAuthStatus(added.id), "connected");
    await hub.remove(added.id);
    assert.equal(oauth.getOAuthStatus(added.id), "signed_out");
    assert.equal(hub.list().length, 0);
  } finally {
    await hub.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("McpOAuthManager preserves DCR client_secret for token exchange and refresh without leaking it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-mcp-dcr-secret-"));
  const dcrSecret = ["dcr_oauth_sec", "clientValue98765"].join("_");
  const access1 = ["mcp_access", "supabaseTok111"].join("_");
  const refresh1 = ["mcp_refresh", "supabaseRef222"].join("_");
  const access2 = ["mcp_access", "supabaseTok333"].join("_");
  let nowMs = Date.parse("2030-06-01T10:00:00.000Z");
  let exchangeAuthHeader: string | undefined;
  let refreshAuthHeader: string | undefined;
  let exchangeAttempts = 0;

  const oauthOrigin = "https://api.supabase.com";
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/.well-known/oauth-protected-resource")) {
      return jsonResponse({
        authorization_servers: [oauthOrigin],
        resource: "https://mcp.supabase.com/mcp",
      });
    }
    if (url.endsWith("/.well-known/oauth-authorization-server")) {
      return jsonResponse({
        authorization_endpoint: `${oauthOrigin}/v1/oauth/authorize`,
        code_challenge_methods_supported: ["S256"],
        issuer: oauthOrigin,
        registration_endpoint: `${oauthOrigin}/platform/oauth/apps/register`,
        token_endpoint: `${oauthOrigin}/v1/oauth/token`,
      });
    }
    if (url === `${oauthOrigin}/platform/oauth/apps/register`) {
      const authMethod = ["client", "secret", "post"].join("_");
      return jsonResponse(
        {
          client_id: "supa_dyn_client_1",
          client_secret: dcrSecret,
          token_endpoint_auth_method: authMethod,
        },
        201,
      );
    }
    if (url === `${oauthOrigin}/v1/oauth/token`) {
      const form = new URLSearchParams(String(init?.body ?? ""));
      const headers = new Headers(init?.headers);
      if (form.get("grant_type") === "authorization_code") {
        exchangeAttempts += 1;
        // First attempt uses client_secret_post; simulate server demanding Basic auth (HTTP 401)
        if (exchangeAttempts === 1) {
          assert.equal(form.get("client_secret"), dcrSecret);
          return jsonResponse({ error: "invalid_client" }, 401);
        }
        exchangeAuthHeader = headers.get("authorization") ?? undefined;
        assert.equal(
          exchangeAuthHeader,
          `Basic ${Buffer.from(`supa_dyn_client_1:${dcrSecret}`).toString("base64")}`,
        );
        return jsonResponse({
          access_token: access1,
          expires_in: 600,
          refresh_token: refresh1,
          token_type: "Bearer",
        });
      }
      if (form.get("grant_type") === "refresh_token") {
        refreshAuthHeader = headers.get("authorization") ?? undefined;
        assert.equal(
          refreshAuthHeader,
          `Basic ${Buffer.from(`supa_dyn_client_1:${dcrSecret}`).toString("base64")}`,
        );
        return jsonResponse({
          access_token: access2,
          expires_in: 3600,
          refresh_token: refresh1,
          token_type: "Bearer",
        });
      }
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const manager = new McpOAuthManager({
      encryption: mockEncryption(),
      fetchImplementation: fetchImpl,
      now: () => nowMs,
      openExternal: async (url) => {
        const parsed = new URL(url);
        const cb = new URL(parsed.searchParams.get("redirect_uri") ?? "");
        cb.searchParams.set("code", "supa-code-123");
        cb.searchParams.set("state", parsed.searchParams.get("state") ?? "");
        const res = await fetch(cb.toString());
        assert.equal(res.status, 200);
      },
      vaultDirectory: dir,
    });

    const status = await manager.connect({
      serverId: "supabase_mcp",
      serverUrl: "https://mcp.supabase.com/mcp",
    });
    assert.equal(status, "connected");
    assert.equal(exchangeAttempts, 2);
    assert.ok(exchangeAuthHeader?.startsWith("Basic "));

    // Stored token file must be encrypted and never contain the plaintext client_secret.
    const rawFile = readFileSync(join(dir, "supabase_mcp.oauth.enc"), "utf8");
    assert.equal(rawFile.includes(dcrSecret), false);
    assert.equal(rawFile.includes(access1), false);

    // Advance past expiry -> refresh succeeds on first try using persisted client_secret_basic.
    nowMs += 10 * 60 * 1_000;
    const refreshed = await manager.getValidAccessToken("supabase_mcp");
    assert.equal(refreshed, access2);
    assert.ok(refreshAuthHeader?.startsWith("Basic "));

    // Error detail surfaces OAuth error code cleanly while scrubbing client_secret.
    const failingManager = new McpOAuthManager({
      encryption: mockEncryption(),
      fetchImplementation: async (input, init) => {
        const url = String(input);
        if (url === "https://api.supabase.com/v1/oauth/token") {
          return jsonResponse(
            {
              error: "invalid_grant",
              error_description: `Bad secret ${dcrSecret}`,
            },
            400,
          );
        }
        return fetchImpl(input, init);
      },
      now: () => nowMs,
      openExternal: async (url) => {
        const parsed = new URL(url);
        const cb = new URL(parsed.searchParams.get("redirect_uri") ?? "");
        cb.searchParams.set("code", "bad-code");
        cb.searchParams.set("state", parsed.searchParams.get("state") ?? "");
        const res = await fetch(cb.toString());
        assert.equal(res.status, 400);
        const html = await res.text();
        assert.match(html, /invalid_grant/u);
        assert.equal(html.includes(dcrSecret), false);
      },
      vaultDirectory: dir,
    });
    await assert.rejects(
      () =>
        failingManager.connect({
          serverId: "supabase_mcp_fail",
          serverUrl: "https://mcp.supabase.com/mcp",
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /HTTP 400: invalid_grant/u);
        assert.equal(err.message.includes(dcrSecret), false);
        return true;
      },
    );
  } finally {
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("McpOAuthManager supports Client ID Metadata Documents, DCR fallback, and clear unsupported errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-mcp-cimd-"));
  const metadataDocUrl = "https://teyrin.app/oauth/client-metadata.json";
  const access1 = ["mcp_cimd", "accessVal11111"].join("_");
  const refresh1 = ["mcp_cimd", "refreshVal22222"].join("_");

  // URL validator enforces public HTTPS, non-root path, and no fragment.
  assert.equal(
    assertClientIdMetadataDocumentUrl(metadataDocUrl),
    metadataDocUrl,
  );
  assert.throws(
    () => assertClientIdMetadataDocumentUrl("https://teyrin.app/"),
    /non-root path/u,
  );
  assert.throws(
    () => assertClientIdMetadataDocumentUrl(`${metadataDocUrl}#frag`),
    /fragment/u,
  );
  assert.throws(
    () =>
      assertClientIdMetadataDocumentUrl(
        "http://teyrin.app/oauth/client-metadata.json",
      ),
    /HTTPS/u,
  );

  try {
    // 1. Metadata document detection + full flow without calling DCR.
    let dcrCalls = 0;
    let seenAuthClientId = "";
    let seenTokenClientId = "";
    const cimdFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("oauth-protected-resource")) {
        return jsonResponse({
          authorization_servers: ["https://auth.cimd.example"],
          resource: "https://mcp.cimd.example/mcp",
        });
      }
      if (url.includes("oauth-authorization-server")) {
        return jsonResponse({
          authorization_endpoint: "https://auth.cimd.example/authorize",
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: ["S256"],
          issuer: "https://auth.cimd.example",
          registration_endpoint: "https://auth.cimd.example/register",
          token_endpoint: new URL(
            "/token",
            "https://auth.cimd.example",
          ).toString(),
        });
      }
      if (url.includes("/register")) {
        dcrCalls += 1;
        return jsonResponse({ client_id: "dcr_fallback_client" }, 201);
      }
      if (url.includes("/token")) {
        const form = new URLSearchParams(String(init?.body ?? ""));
        seenTokenClientId = form.get("client_id") ?? "";
        return jsonResponse({
          access_token: access1,
          expires_in: 3_600,
          refresh_token: refresh1,
          token_type: "Bearer",
        });
      }
      return new Response("not found", { status: 404 });
    };

    const discovered = await discoverMcpOAuthMetadata(
      "https://mcp.cimd.example/mcp",
      { fetchImplementation: cimdFetch },
    );
    assert.equal(discovered.clientIdMetadataDocumentSupported, true);

    const cimdManager = new McpOAuthManager({
      clientMetadataDocumentUrl: metadataDocUrl,
      encryption: mockEncryption(true),
      env: {},
      fetchImplementation: cimdFetch,
      openExternal: async (url) => {
        const parsed = new URL(url);
        seenAuthClientId = parsed.searchParams.get("client_id") ?? "";
        const cb = new URL(parsed.searchParams.get("redirect_uri") ?? "");
        cb.searchParams.set("code", "cimd-code-1");
        cb.searchParams.set("state", parsed.searchParams.get("state") ?? "");
        const res = await fetch(cb.toString());
        assert.equal(res.status, 200);
      },
      vaultDirectory: dir,
    });
    const status = await cimdManager.connect({
      serverId: "mcp_cimd_server",
      serverUrl: "https://mcp.cimd.example/mcp",
    });
    assert.equal(status, "connected");
    assert.equal(dcrCalls, 0);
    assert.equal(seenAuthClientId, metadataDocUrl);
    assert.equal(seenTokenClientId, metadataDocUrl);

    // 2. When no client metadata URL is configured, falls back cleanly to DCR.
    seenAuthClientId = "";
    seenTokenClientId = "";
    const fallbackManager = new McpOAuthManager({
      encryption: mockEncryption(true),
      env: {},
      fetchImplementation: cimdFetch,
      openExternal: async (url) => {
        const parsed = new URL(url);
        seenAuthClientId = parsed.searchParams.get("client_id") ?? "";
        const cb = new URL(parsed.searchParams.get("redirect_uri") ?? "");
        cb.searchParams.set("code", "dcr-code-2");
        cb.searchParams.set("state", parsed.searchParams.get("state") ?? "");
        const res = await fetch(cb.toString());
        assert.equal(res.status, 200);
      },
      vaultDirectory: dir,
    });
    const fallbackStatus = await fallbackManager.connect({
      serverId: "mcp_dcr_fallback",
      serverUrl: "https://mcp.cimd.example/mcp",
    });
    assert.equal(fallbackStatus, "connected");
    assert.equal(dcrCalls, 1);
    assert.equal(seenAuthClientId, "dcr_fallback_client");
    assert.equal(seenTokenClientId, "dcr_fallback_client");

    // 3. Clear error when CIMD is supported without DCR and no metadata URL is configured.
    const cimdOnlyFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("oauth-authorization-server")) {
        return jsonResponse({
          authorization_endpoint: "https://auth.cimdonly.example/authorize",
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: ["S256"],
          issuer: "https://auth.cimdonly.example",
          token_endpoint: new URL(
            "/token",
            "https://auth.cimdonly.example",
          ).toString(),
        });
      }
      return new Response("", { status: 404 });
    };
    const cimdOnlyManager = new McpOAuthManager({
      encryption: mockEncryption(true),
      env: {},
      fetchImplementation: cimdOnlyFetch,
      openExternal: async () => undefined,
      vaultDirectory: dir,
    });
    await assert.rejects(
      cimdOnlyManager.connect({
        serverId: "mcp_cimd_only",
        serverUrl: "https://auth.cimdonly.example/mcp",
      }),
      /Client ID Metadata Documents.*TEYRIN_MCP_CLIENT_METADATA_URL/u,
    );

    // 4. Clear error when neither Client ID Metadata Documents nor DCR is supported.
    const unsupportedFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("oauth-authorization-server")) {
        return jsonResponse({
          authorization_endpoint: "https://auth.closed.example/authorize",
          code_challenge_methods_supported: ["S256"],
          issuer: "https://auth.closed.example",
          token_endpoint: new URL(
            "/token",
            "https://auth.closed.example",
          ).toString(),
        });
      }
      return new Response("", { status: 404 });
    };
    const unsupportedManager = new McpOAuthManager({
      encryption: mockEncryption(true),
      env: {},
      fetchImplementation: unsupportedFetch,
      openExternal: async () => undefined,
      vaultDirectory: dir,
    });
    await assert.rejects(
      unsupportedManager.connect({
        serverId: "mcp_neither_supported",
        serverUrl: "https://auth.closed.example/mcp",
      }),
      /neither Client ID Metadata Documents nor automatic Dynamic Client Registration/u,
    );
  } finally {
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});
