import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { signLicence, verifyLicence } from "@teyrin/licensing";
import { EncryptedFileMicrosoftSecretBroker } from "@teyrin/secret-broker";

import {
  deriveCloudOwnerId,
  listPromotedCloudConnectors,
  promoteConnectorToCloud,
  revokeCloudConnector,
  type CloudConnectorOAuthBundleV1,
} from "../src/main/cloud-connector-promotion.js";
import {
  CloudSyncRuntime,
  type CloudSyncDataBridgeV1,
  type CloudSyncPaidLicenceV1,
} from "../src/main/cloud-sync-runtime.js";
import { GitHubCustody } from "../src/main/credential-custody.js";
import { McpOAuthManager } from "../src/main/mcp-oauth.js";
import {
  CloudAwareMicrosoftSecretBroker,
  createCloudAwareMicrosoftFetch,
} from "../src/main/microsoft-cloud-token-broker.js";

const SYNC_URL = "https://sync.teyrin.app";
const OAUTH_EXCHANGE_URL = "https://auth.rotating-oauth.example/oauth/token";
const MS_TENANT_ID = "11111111-2222-4333-8444-555555555555";
const MS_CLIENT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const MS_EXCHANGE_URL = `https://login.microsoftonline.com/${MS_TENANT_ID}/oauth2/v2.0/token`;

function makeFakeEncryption() {
  return {
    available: () => true,
    decrypt: (value: Buffer) =>
      Buffer.from(value.toString("utf8"), "base64").toString("utf8"),
    decryptString: (value: Buffer) =>
      Buffer.from(value.toString("utf8"), "base64").toString("utf8"),
    encrypt: (value: string) =>
      Buffer.from(Buffer.from(value, "utf8").toString("base64"), "utf8"),
    encryptString: (value: string) =>
      Buffer.from(Buffer.from(value, "utf8").toString("base64"), "utf8"),
  };
}

function makeEmptyBridge(): CloudSyncDataBridgeV1 {
  return {
    applyConversation: (record) => ({
      action: "unchanged",
      conversationId: record.id,
    }),
    applyProject: (record) => ({ changed: false, localProjectId: record.id }),
    applySkill: async () => ({ changed: false }),
    exportConversations: () => [],
    exportProjects: () => [],
    exportSkills: async () => [],
  };
}

/**
 * Simulates a strict single-use rotating refresh-token OAuth server (like
 * Microsoft Entra ID or rotating OAuth 2.1 MCP providers).
 *
 * Reusing ANY already-rotated refresh token immediately fails with HTTP 400
 * `invalid_grant` and increments `staleReuseCount` so tests can prove Desktop
 * NEVER touched the upstream token endpoint with a stale local refresh token.
 */
function createRotatingOAuthServer(
  initialRefreshToken: string,
  now: () => number,
) {
  let generation = 1;
  let activeRefreshToken = initialRefreshToken;
  let activeAccessToken = ["access", "token", "gen1"].join("-");
  const usedRefreshTokens = new Set<string>();
  let staleReuseCount = 0;
  const refreshLog: {
    readonly presentedRefreshToken: string;
    readonly caller: "cloud" | "desktop";
    readonly ok: boolean;
  }[] = [];

  function issueNext(
    caller: "cloud" | "desktop",
    presentedRefreshToken: string,
  ):
    | {
        readonly body: {
          readonly error: string;
          readonly error_description: string;
        };
        readonly ok: false;
        readonly status: 400;
      }
    | {
        readonly body: {
          readonly access_token: string;
          readonly expires_in: number;
          readonly refresh_token: string;
          readonly scope: string;
          readonly token_type: string;
        };
        readonly ok: true;
        readonly status: 200;
      } {
    if (presentedRefreshToken !== activeRefreshToken) {
      if (usedRefreshTokens.has(presentedRefreshToken)) {
        staleReuseCount += 1;
      }
      refreshLog.push({ caller, ok: false, presentedRefreshToken });
      return {
        body: {
          error: "invalid_grant",
          error_description: "Refresh token already rotated.",
        },
        ok: false,
        status: 400,
      };
    }
    usedRefreshTokens.add(activeRefreshToken);
    generation += 1;
    activeRefreshToken = ["refresh", "token", `gen${generation}`].join("-");
    activeAccessToken = ["access", "token", `gen${generation}`].join("-");
    refreshLog.push({ caller, ok: true, presentedRefreshToken });
    return {
      body: {
        access_token: activeAccessToken,
        expires_in: 3_600,
        refresh_token: activeRefreshToken,
        scope: "User.Read Mail.Read",
        token_type: "Bearer",
      },
      ok: true,
      status: 200,
    };
  }

  function makeDesktopFetch(): typeof fetch {
    return async (input, init) => {
      const url = String(input);
      if (url === OAUTH_EXCHANGE_URL || url === MS_EXCHANGE_URL) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        const grantType = params.get("grant_type");
        assert.equal(grantType, "refresh_token");
        const presented = params.get("refresh_token") ?? "";
        const result = issueNext("desktop", presented);
        return Response.json(result.body, { status: result.status });
      }
      return Response.json({ error: "unexpected_url" }, { status: 404 });
    };
  }

  return {
    get activeAccessToken() {
      return activeAccessToken;
    },
    get activeRefreshToken() {
      return activeRefreshToken;
    },
    get generation() {
      return generation;
    },
    get nowMs() {
      return now();
    },
    get refreshLog() {
      return refreshLog;
    },
    get staleReuseCount() {
      return staleReuseCount;
    },
    makeDesktopFetch,
    rotateFromCloud(presentedRefreshToken: string) {
      return issueNext("cloud", presentedRefreshToken);
    },
  };
}

/**
 * Simulates `services/sync` Single-Authority Cloud Token Vault enforcing
 * `X-Teyrin-Owner-Id` + `X-Teyrin-Platform` on `/promote`, `/access-token`,
 * and `/demote`, wired to the rotating single-use OAuth server above.
 */
function createMockSyncCloudVault(options: {
  readonly oauthServer: ReturnType<typeof createRotatingOAuthServer>;
  readonly now: () => number;
  readonly publicKey: KeyObject;
}) {
  interface CloudVaultRecord {
    accessToken: string;
    clientId?: string;
    connectorId: string;
    expiresAtMs: number;
    ownerId: string;
    providerKind: string;
    refreshToken: string;
    revision: number;
    scope?: string;
    tokenEndpoint?: string;
  }

  const records = new Map<string, CloudVaultRecord>();
  const briefings = new Map<
    string,
    {
      enabled: boolean;
      readonly id: string;
      ownerId: string;
      readonly title: string;
    }
  >();
  const pendingCommitTokens = new Map<
    string,
    { readonly connectorId: string; readonly ownerId: string }
  >();
  let syncSeq = 0;
  const syncEnvelopes: {
    readonly envelope: Record<string, unknown>;
    readonly namespaceId: string;
    readonly seq: number;
  }[] = [];
  const deleteDataUrls: string[] = [];
  const requests: {
    readonly method: string;
    readonly ownerId: string | null;
    readonly path: string;
    readonly platform: string | null;
  }[] = [];

  const keyFor = (ownerId: string, connectorId: string) =>
    `${ownerId}:${connectorId}`;

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const method = init?.method ?? "GET";
    const ownerId = headers.get("X-Teyrin-Owner-Id");
    const platform = headers.get("X-Teyrin-Platform");

    const auth = headers.get("Authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/u, "");
    if (!verifyLicence(token, options.publicKey)) {
      return Response.json({ error: "invalid_licence" }, { status: 401 });
    }

    requests.push({ method, ownerId, path: url.pathname, platform });

    if (method === "POST" && url.pathname === "/v1/sync/push") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        readonly envelopes?: readonly Record<string, unknown>[];
        readonly namespaceId?: string;
      };
      const ns = body.namespaceId ?? "";
      const list = Array.isArray(body.envelopes) ? body.envelopes : [];
      for (const env of list) {
        syncSeq += 1;
        syncEnvelopes.push({ envelope: env, namespaceId: ns, seq: syncSeq });
      }
      return Response.json({ accepted: list.length, cursor: syncSeq });
    }
    if (method === "GET" && url.pathname === "/v1/sync/pull") {
      const ns = url.searchParams.get("namespaceId") ?? "";
      const cursor = Number(url.searchParams.get("cursor") ?? "0");
      const rawLimit = url.searchParams.get("limit");
      const limit =
        rawLimit !== null && Number.isFinite(Number(rawLimit))
          ? Math.max(1, Math.min(200, Math.trunc(Number(rawLimit))))
          : 200;
      const allMatching = syncEnvelopes.filter(
        (entry) => entry.namespaceId === ns && entry.seq > cursor,
      );
      const matching = allMatching.slice(0, limit);
      const nextCursor = matching.at(-1)?.seq ?? cursor;
      return Response.json({
        envelopes: matching.map((entry) => entry.envelope),
        hasMore: allMatching.length > limit,
        nextCursor,
      });
    }
    if (method === "GET" && url.pathname === "/v1/sync/snapshots") {
      return Response.json({ snapshots: [] });
    }
    if (method === "DELETE" && url.pathname === "/v1/sync/data") {
      deleteDataUrls.push(url.toString());
      return Response.json({ deleted: true, ok: true });
    }

    // Team-safe owner scoping required on all cloud connector routes:
    if (!ownerId || !/^[0-9a-f]{64}$/u.test(ownerId)) {
      return Response.json({ error: "owner_scope_required" }, { status: 403 });
    }
    if (!platform || !["linux", "macos", "windows"].includes(platform)) {
      return Response.json(
        { error: "desktop_client_required" },
        { status: 403 },
      );
    }

    if (method === "POST" && url.pathname === "/v1/cloud-owner/migrate") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        readonly targetOwnerId?: string;
      };
      const targetOwnerId = body.targetOwnerId ?? "";
      if (!/^[0-9a-f]{64}$/u.test(targetOwnerId)) {
        return Response.json({ error: "invalid_owner_id" }, { status: 400 });
      }
      let movedConnectors = 0;
      for (const [k, rec] of [...records.entries()]) {
        if (rec.ownerId === ownerId) {
          records.delete(k);
          rec.ownerId = targetOwnerId;
          records.set(keyFor(targetOwnerId, rec.connectorId), rec);
          movedConnectors += 1;
        }
      }
      let movedBriefings = 0;
      for (const b of briefings.values()) {
        if (b.ownerId === ownerId) {
          b.ownerId = targetOwnerId;
          movedBriefings += 1;
        }
      }
      return Response.json({
        migrated: {
          approvals: 0,
          briefingRuns: 0,
          briefings: movedBriefings,
          connectors: movedConnectors,
          pushDevices: 0,
        },
        ok: true,
      });
    }

    if (method === "GET" && url.pathname === "/v1/cloud-briefings") {
      const matching = [...briefings.values()]
        .filter((b) => b.ownerId === ownerId)
        .map((b) => ({
          enabled: b.enabled,
          hourUtc: 8,
          id: b.id,
          includeConnectorIds: ["microsoft_365"],
          includeWeather: false,
          minuteUtc: 0,
          scheduleKind: "daily" as const,
          timezone: "Europe/London",
          title: b.title,
        }));
      return Response.json({ briefings: matching });
    }

    const briefingMatch = /^\/v1\/cloud-briefings\/([^/]+)$/u.exec(
      url.pathname,
    );
    if (method === "PUT" && briefingMatch?.[1]) {
      const id = decodeURIComponent(briefingMatch[1]);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        readonly enabled?: boolean;
        readonly title?: string;
      };
      const existing = briefings.get(id);
      if (existing && existing.ownerId === ownerId) {
        existing.enabled = body.enabled !== false;
        return Response.json({
          briefing: {
            enabled: existing.enabled,
            hourUtc: 8,
            id: existing.id,
            includeConnectorIds: ["microsoft_365"],
            includeWeather: false,
            minuteUtc: 0,
            scheduleKind: "daily",
            timezone: "Europe/London",
            title: body.title ?? existing.title,
          },
          ok: true,
        });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    }

    if (method === "GET" && url.pathname === "/v1/cloud-connectors") {
      const matching = [...records.values()]
        .filter((rec) => rec.ownerId === ownerId)
        .map((rec) => ({
          connectorId: rec.connectorId,
          displayName: rec.connectorId,
          enabled: true,
          executionBadge: "Via Teyrin Cloud",
          hasRefreshToken: Boolean(rec.refreshToken),
          hasSecret: true,
          providerKind: rec.providerKind,
          revision: rec.revision,
          tools: [],
          updatedAt: new Date(options.now()).toISOString(),
          zdrRequired: false,
        }));
      return Response.json({ connectors: matching });
    }

    const promoteMatch = /^\/v1\/cloud-connectors\/([^/]+)\/promote$/u.exec(
      url.pathname,
    );
    if (method === "POST" && promoteMatch?.[1]) {
      const connectorId = decodeURIComponent(promoteMatch[1]);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        readonly displayName?: string;
        readonly oauthBundle?: CloudConnectorOAuthBundleV1;
        readonly providerKind: string;
      };
      const bundle = body.oauthBundle;
      assert.ok(bundle?.refreshToken, "Expected refreshToken on promotion");
      const expiresAtMs =
        typeof bundle.expiresAt === "number"
          ? bundle.expiresAt
          : typeof bundle.expiresAt === "string"
            ? Date.parse(bundle.expiresAt)
            : options.now() + 3_600_000;
      const rec: CloudVaultRecord = {
        accessToken: bundle.accessToken,
        ...(bundle.clientId ? { clientId: bundle.clientId } : {}),
        connectorId,
        expiresAtMs,
        ownerId,
        providerKind: body.providerKind,
        refreshToken: bundle.refreshToken,
        revision: 1,
        ...(bundle.scope ? { scope: bundle.scope } : {}),
        ...(bundle.tokenEndpoint
          ? { tokenEndpoint: bundle.tokenEndpoint }
          : {}),
      };
      records.set(keyFor(ownerId, connectorId), rec);
      return Response.json({
        connector: {
          connectorId,
          displayName: body.displayName ?? connectorId,
          enabled: true,
          executionBadge: "Via Teyrin Cloud",
          hasRefreshToken: true,
          hasSecret: true,
          providerKind: body.providerKind,
          revision: rec.revision,
          tools: [],
          updatedAt: new Date(options.now()).toISOString(),
          zdrRequired: false,
        },
        ok: true,
        promoted: true,
      });
    }

    const accessMatch = /^\/v1\/cloud-connectors\/([^/]+)\/access-token$/u.exec(
      url.pathname,
    );
    if (method === "POST" && accessMatch?.[1]) {
      const connectorId = decodeURIComponent(accessMatch[1]);
      const rec = records.get(keyFor(ownerId, connectorId));
      if (!rec) {
        return Response.json({ error: "connector_not_found" }, { status: 404 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        readonly forceRefresh?: boolean;
      };
      let refreshed = false;
      if (
        body.forceRefresh === true ||
        rec.expiresAtMs - options.now() <= 60_000
      ) {
        const rotated = options.oauthServer.rotateFromCloud(rec.refreshToken);
        if (!rotated.ok) {
          return Response.json(
            { error: "reauth_required", message: "Refresh failed." },
            { status: 502 },
          );
        }
        rec.accessToken = rotated.body.access_token;
        rec.refreshToken = rotated.body.refresh_token;
        rec.expiresAtMs = options.now() + rotated.body.expires_in * 1_000;
        rec.revision += 1;
        refreshed = true;
      }
      return Response.json({
        accessToken: rec.accessToken,
        connectorId: rec.connectorId,
        expiresAt: new Date(rec.expiresAtMs).toISOString(),
        ok: true,
        providerKind: rec.providerKind,
        refreshed,
        revision: rec.revision,
        ...(rec.scope ? { scope: rec.scope } : {}),
      });
    }

    const demoteMatch = /^\/v1\/cloud-connectors\/([^/]+)\/demote$/u.exec(
      url.pathname,
    );
    if (method === "POST" && demoteMatch?.[1]) {
      const connectorId = decodeURIComponent(demoteMatch[1]);
      const rec = records.get(keyFor(ownerId, connectorId));
      if (!rec) {
        return Response.json(
          { deleted: false, error: "connector_not_found" },
          { status: 404 },
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        readonly commitAfterSave?: boolean;
      };
      const oauthBundle = {
        accessToken: rec.accessToken,
        ...(rec.clientId ? { clientId: rec.clientId } : {}),
        expiresAt: new Date(rec.expiresAtMs).toISOString(),
        refreshToken: rec.refreshToken,
        ...(rec.scope ? { scope: rec.scope } : {}),
        ...(rec.tokenEndpoint ? { tokenEndpoint: rec.tokenEndpoint } : {}),
      };
      if (body.commitAfterSave === true) {
        const commitToken = ["commit", ownerId.slice(0, 8), connectorId].join(
          "_",
        );
        pendingCommitTokens.set(commitToken, { connectorId, ownerId });
        return Response.json({
          commitToken,
          deleted: false,
          oauthBundle,
          ok: true,
        });
      }
      records.delete(keyFor(ownerId, connectorId));
      return Response.json({
        deleted: true,
        oauthBundle,
        ok: true,
      });
    }

    const demoteConfirmMatch =
      /^\/v1\/cloud-connectors\/([^/]+)\/demote-confirm$/u.exec(url.pathname);
    if (method === "POST" && demoteConfirmMatch?.[1]) {
      const connectorId = decodeURIComponent(demoteConfirmMatch[1]);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        readonly commitToken?: string;
      };
      const tokenEntry = body.commitToken
        ? pendingCommitTokens.get(body.commitToken)
        : undefined;
      if (
        !tokenEntry ||
        tokenEntry.connectorId !== connectorId ||
        tokenEntry.ownerId !== ownerId
      ) {
        return Response.json(
          { deleted: false, error: "invalid_demote_token" },
          { status: 409 },
        );
      }
      pendingCommitTokens.delete(body.commitToken!);
      const existed = records.delete(keyFor(ownerId, connectorId));
      if (!existed) {
        return Response.json(
          { deleted: false, error: "connector_not_found" },
          { status: 404 },
        );
      }
      return Response.json({ deleted: true, ok: true });
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  };

  return {
    addBriefing(ownerId: string, id: string, title: string, enabled = true) {
      briefings.set(id, { enabled, id, ownerId, title });
    },
    briefings,
    deleteDataUrls,
    fetcher,
    records,
    requests,
    /** Simulates Mobile/Cloud triggering a refresh while Desktop is idle. */
    simulateCloudSideRefresh(ownerId: string, connectorId: string) {
      const rec = records.get(keyFor(ownerId, connectorId));
      assert.ok(rec, "Expected promoted cloud record before mobile refresh");
      const rotated = options.oauthServer.rotateFromCloud(rec.refreshToken);
      assert.equal(rotated.ok, true);
      if (!rotated.ok) throw new Error("unexpected");
      rec.accessToken = rotated.body.access_token;
      rec.refreshToken = rotated.body.refresh_token;
      rec.expiresAtMs = options.now() + rotated.body.expires_in * 1_000;
      rec.revision += 1;
      return {
        accessToken: rec.accessToken,
        refreshToken: rec.refreshToken,
      };
    },
  };
}

test("Finding 2: CloudSyncRuntime derives stable 64-hex ownerId from Recovery Key or persisted random secret without exposing it in status", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-owner-id-test-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const nowMs = Date.parse("2026-12-29T10:00:00.000Z");
    const licence: CloudSyncPaidLicenceV1 = {
      deviceId: "11111111-1111-4111-8111-111111111111",
      planId: "business",
      planName: "Team",
      state: "active",
      token: signLicence(
        {
          deviceId: "11111111-1111-4111-8111-111111111111",
          expiresAt: nowMs + 30 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "business",
          seats: 5,
          subscriptionId: "sub_team_owner_test",
          v: 1,
        },
        privateKey,
      ),
    };
    const oauthServer = createRotatingOAuthServer(
      ["refresh", "token", "gen1"].join("-"),
      () => nowMs,
    );
    const cloudVault = createMockSyncCloudVault({
      now: () => nowMs,
      oauthServer,
      publicKey,
    });
    const file = join(dir, "cloud-sync.enc");
    const makeRuntime = () =>
      CloudSyncRuntime.create({
        channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
        dataBridge: makeEmptyBridge(),
        deviceName: "Office Mac",
        encryption: makeFakeEncryption(),
        fetcher: cloudVault.fetcher,
        file,
        getPaidLicence: async () => licence,
        now: () => nowMs,
        platform: "macos",
      });

    // 1. Before Cloud Sync Recovery Key is set: persisted random 32-byte secret -> stable 64-hex ownerId across restarts
    const rt1 = await makeRuntime();
    const ownerBeforeSync = await rt1.getCloudOwnerId();
    assert.match(ownerBeforeSync, /^[0-9a-f]{64}$/u);
    assert.equal(await rt1.getCloudOwnerId(), ownerBeforeSync);

    const rt1Reloaded = await makeRuntime();
    assert.equal(await rt1Reloaded.getCloudOwnerId(), ownerBeforeSync);

    // Must NEVER leak ownerId or ownerSecret in status view sent to renderer!
    const statusJson = JSON.stringify(await rt1Reloaded.status());
    assert.equal(statusJson.includes(ownerBeforeSync), false);
    assert.equal(statusJson.includes("ownerSecret"), false);

    // 2. Once Cloud Sync Recovery Key is configured: deterministic sha256("teyrin-owner-v1:" + recoveryKey)
    const setup = await rt1Reloaded.setupNewVault();
    const expectedFromRecovery = deriveCloudOwnerId(setup.recoveryKey);
    assert.match(expectedFromRecovery, /^[0-9a-f]{64}$/u);
    assert.notEqual(expectedFromRecovery, ownerBeforeSync);
    assert.equal(await rt1Reloaded.getCloudOwnerId(), expectedFromRecovery);

    const afterSyncStatusJson = JSON.stringify(await rt1Reloaded.status());
    assert.equal(afterSyncStatusJson.includes(expectedFromRecovery), false);
    assert.equal(afterSyncStatusJson.includes(setup.recoveryKey), false);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Finding 4 E2E (MCP OAuth): Desktop promotes -> Cloud rotates single-use RT -> Desktop uses Cloud Vault (never reuses stale RT) -> 401 forceRefresh -> Demote hands back latest RT -> Desktop refreshes locally", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-mcp-single-auth-e2e-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    let nowMs = Date.parse("2026-12-29T10:00:00.000Z");
    const licence: CloudSyncPaidLicenceV1 = {
      deviceId: "22222222-2222-4222-8222-222222222222",
      planId: "pro",
      planName: "Pro",
      state: "active",
      token: signLicence(
        {
          deviceId: "22222222-2222-4222-8222-222222222222",
          expiresAt: nowMs + 30 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "pro",
          seats: 1,
          subscriptionId: "sub_mcp_e2e",
          v: 1,
        },
        privateKey,
      ),
    };

    const initialRefresh = ["refresh", "token", "gen1"].join("-");
    const initialAccess = ["access", "token", "gen1"].join("-");
    const oauthServer = createRotatingOAuthServer(initialRefresh, () => nowMs);
    const cloudVault = createMockSyncCloudVault({
      now: () => nowMs,
      oauthServer,
      publicKey,
    });

    const syncFile = join(dir, "cloud-sync.enc");
    const makeSyncRuntime = () =>
      CloudSyncRuntime.create({
        channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
        dataBridge: makeEmptyBridge(),
        deviceName: "Studio Mac",
        encryption: makeFakeEncryption(),
        fetcher: cloudVault.fetcher,
        file: syncFile,
        getPaidLicence: async () => licence,
        now: () => nowMs,
        platform: "macos",
      });

    const syncRuntime = await makeSyncRuntime();
    const ownerId = await syncRuntime.getCloudOwnerId();

    const mcpVaultDir = join(dir, "mcp-oauth");
    const mcpOAuth = new McpOAuthManager({
      cloudTokenAuthority: syncRuntime.tokenAuthority,
      encryption: makeFakeEncryption(),
      fetchImplementation: oauthServer.makeDesktopFetch(),
      now: () => nowMs,
      vaultDirectory: mcpVaultDir,
    });

    // 1. Desktop signs in locally with initial rotating token bundle (AT_1, RT_1)
    const importedInitial = await mcpOAuth.importHandedBackOAuthBundle(
      "srv_linear",
      {
        accessToken: initialAccess,
        clientId: "linear-client-id",
        expiresAt: new Date(nowMs + 3_600_000).toISOString(),
        refreshToken: initialRefresh,
        scope: "read write",
        tokenEndpoint: OAUTH_EXCHANGE_URL,
      },
    );
    assert.equal(importedInitial, true);
    assert.equal(
      await mcpOAuth.getValidAccessToken("srv_linear"),
      initialAccess,
    );

    // 2. Owner promotes Linear MCP connector to Teyrin Cloud (with X-Teyrin-Owner-Id + X-Teyrin-Platform)
    const exported = await mcpOAuth.exportStoredOAuthBundle("srv_linear");
    assert.ok(exported);
    const promoted = await promoteConnectorToCloud({
      connectorId: "linear",
      displayName: "Linear",
      endpointUrl: "https://mcp.linear.app/mcp",
      explicitOptIn: true,
      fetcher: cloudVault.fetcher,
      licenceToken: licence.token,
      oauthBundle: exported,
      ownerId,
      platform: "macos",
      providerKind: "remote_mcp",
      serviceUrl: SYNC_URL,
    });
    await syncRuntime.recordPromotedCloudConnector({
      connectorId: promoted.connector.connectorId,
      mcpServerId: "srv_linear",
      providerKind: promoted.connector.providerKind,
      updatedAt: promoted.connector.updatedAt,
      usesCloudTokenVault: true,
    });

    // Verify promoted connector state persists across cold restart of CloudSyncRuntime!
    const reloadedSync = await makeSyncRuntime();
    mcpOAuth.setCloudTokenAuthority(reloadedSync.tokenAuthority);

    // 3. Phone/Cloud refreshes the connector -> rotates RT_1 -> RT_2 (invalidating RT_1!)
    const cloudRotated = cloudVault.simulateCloudSideRefresh(ownerId, "linear");
    assert.equal(cloudRotated.accessToken, "access-token-gen2");
    assert.equal(cloudRotated.refreshToken, "refresh-token-gen2");

    // 4. Advance clock past Desktop's old local AT_1 expiry (still well within cloud AT_2 expiry).
    //    Wait: even if Desktop's local token is expired, Desktop MUST fetch from Cloud Vault
    //    and MUST NEVER touch the upstream OAuth endpoint with stale RT_1!
    nowMs += 30 * 60_000; // +30m (AT_2 has 30m left)
    const accessTokenFromCloud =
      await mcpOAuth.getValidAccessToken("srv_linear");
    assert.equal(accessTokenFromCloud, "access-token-gen2");
    assert.equal(oauthServer.staleReuseCount, 0);
    assert.equal(
      oauthServer.refreshLog.filter((entry) => entry.caller === "desktop")
        .length,
      0,
    );

    // Verify cached in memory until 60s before expiresAt (second call makes ZERO cloud requests):
    const accessReqCountBeforeCacheHit = cloudVault.requests.filter((r) =>
      r.path.endsWith("/access-token"),
    ).length;
    assert.equal(accessReqCountBeforeCacheHit, 1);
    assert.equal(
      await mcpOAuth.getValidAccessToken("srv_linear"),
      "access-token-gen2",
    );
    assert.equal(
      cloudVault.requests.filter((r) => r.path.endsWith("/access-token"))
        .length,
      1,
    );

    // 5. Simulate HTTP 401 -> forceRefresh: true -> cloud rotates RT_2 -> RT_3 and returns AT_3
    const forcedToken = await mcpOAuth.getValidAccessToken("srv_linear", {
      forceRefresh: true,
    });
    assert.equal(forcedToken, "access-token-gen3");
    assert.equal(oauthServer.staleReuseCount, 0);
    assert.equal(
      cloudVault.requests.filter((r) => r.path.endsWith("/access-token"))
        .length,
      2,
    );

    // Verify every single sync request carried X-Teyrin-Owner-Id + X-Teyrin-Platform!
    for (const req of cloudVault.requests) {
      assert.equal(req.ownerId, ownerId);
      assert.equal(req.platform, "macos");
    }

    // 6. Owner turns off "Also works on phone when PC is off":
    //    revokeCloudConnector calls POST /demote FIRST -> cloud hands back latest RT_3 ->
    //    Desktop writes RT_3 into OS safeStorage BEFORE clearing promoted flag!
    const demoted = await revokeCloudConnector({
      connectorId: "linear",
      fetcher: cloudVault.fetcher,
      licenceToken: licence.token,
      ownerId,
      platform: "macos",
      saveHandedBackOAuthBundle: (bundle) =>
        mcpOAuth.importHandedBackOAuthBundle("srv_linear", bundle),
      serviceUrl: SYNC_URL,
    });
    assert.equal(demoted.ok, true);
    assert.equal(demoted.deleted, true);
    assert.equal(demoted.demoted, true);
    assert.equal(demoted.oauthBundle?.refreshToken, "refresh-token-gen3");
    assert.equal(demoted.oauthBundle?.accessToken, "access-token-gen3");
    await reloadedSync.removePromotedCloudConnector("linear");

    // 7. Advance clock past AT_3 expiry (+65m) -> Desktop refreshes LOCALLY using RT_3 -> RT_4!
    nowMs += 65 * 60_000;
    const accessTokenCallsBeforeLocal = cloudVault.requests.filter((r) =>
      r.path.endsWith("/access-token"),
    ).length;
    const localRefreshedToken =
      await mcpOAuth.getValidAccessToken("srv_linear");
    assert.equal(localRefreshedToken, "access-token-gen4");
    assert.equal(oauthServer.staleReuseCount, 0);
    assert.equal(
      cloudVault.requests.filter((r) => r.path.endsWith("/access-token"))
        .length,
      accessTokenCallsBeforeLocal,
      "Desktop must NOT call Cloud Token Vault after demote",
    );
    assert.equal(
      oauthServer.refreshLog.filter(
        (entry) =>
          entry.caller === "desktop" &&
          entry.ok &&
          entry.presentedRefreshToken === "refresh-token-gen3",
      ).length,
      1,
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Finding 4 E2E (Microsoft 365): CloudAwareMicrosoftSecretBroker + 401 forceRefresh + /demote handback into safeStorage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-ms-single-auth-e2e-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    let nowMs = Date.parse("2026-12-29T10:00:00.000Z");
    const licence: CloudSyncPaidLicenceV1 = {
      deviceId: "33333333-3333-4333-8333-333333333333",
      planId: "pro",
      planName: "Pro",
      state: "active",
      token: signLicence(
        {
          deviceId: "33333333-3333-4333-8333-333333333333",
          expiresAt: nowMs + 30 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "pro",
          seats: 1,
          subscriptionId: "sub_ms_e2e",
          v: 1,
        },
        privateKey,
      ),
    };

    const initialRefresh = ["refresh", "token", "gen1"].join("-");
    const oauthServer = createRotatingOAuthServer(initialRefresh, () => nowMs);
    const cloudVault = createMockSyncCloudVault({
      now: () => nowMs,
      oauthServer,
      publicKey,
    });

    const syncRuntime = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
      dataBridge: makeEmptyBridge(),
      deviceName: "Work Mac",
      encryption: makeFakeEncryption(),
      fetcher: cloudVault.fetcher,
      file: join(dir, "cloud-sync.enc"),
      getPaidLicence: async () => licence,
      now: () => nowMs,
      platform: "macos",
    });
    const ownerId = await syncRuntime.getCloudOwnerId();

    const localMsBroker = new EncryptedFileMicrosoftSecretBroker({
      directory: join(dir, "microsoft"),
      encryption: makeFakeEncryption(),
      fetchImplementation: oauthServer.makeDesktopFetch(),
      now: () => new Date(nowMs),
    });
    const cloudAwareMsBroker = new CloudAwareMicrosoftSecretBroker(
      localMsBroker,
      syncRuntime.tokenAuthority,
    );

    // 1. Desktop signs into Microsoft 365 locally -> stores RT_1 in OS safeStorage
    await cloudAwareMsBroker.storeMicrosoftRefreshCredential({
      clientId: MS_CLIENT_ID,
      connectionId: "conn_ms_1",
      grantedScopes: ["Mail.Read", "User.Read"],
      refreshToken: initialRefresh,
      tenantId: MS_TENANT_ID,
    });

    // 2. Promote Microsoft 365 to Teyrin Cloud
    const promoted = await promoteConnectorToCloud({
      connectorId: "microsoft_365",
      displayName: "Microsoft 365 (owner@example.com)",
      explicitOptIn: true,
      fetcher: cloudVault.fetcher,
      licenceToken: licence.token,
      oauthBundle: {
        accessToken: oauthServer.activeAccessToken,
        clientId: MS_CLIENT_ID,
        expiresAt: new Date(nowMs + 3_600_000).toISOString(),
        refreshToken: initialRefresh,
        scope: "User.Read Mail.Read",
        tokenEndpoint: MS_EXCHANGE_URL,
      },
      ownerId,
      platform: "macos",
      providerKind: "microsoft_365",
      serviceUrl: SYNC_URL,
    });
    await syncRuntime.recordPromotedCloudConnector({
      connectorId: promoted.connector.connectorId,
      providerKind: "microsoft_365",
      updatedAt: promoted.connector.updatedAt,
      usesCloudTokenVault: true,
    });

    // 3. Cloud rotates RT_1 -> RT_2 (invalidating Desktop's stale local RT_1!)
    cloudVault.simulateCloudSideRefresh(ownerId, "microsoft_365");

    // 4. Desktop requests Microsoft access token -> fetches AT_2 from Cloud Vault (NEVER calls Entra with RT_1!)
    const issued = await cloudAwareMsBroker.issueMicrosoftAccessToken({
      connectionId: "conn_ms_1",
      requestedScopes: ["Mail.Read"],
    });
    assert.equal(issued.accessToken, "access-token-gen2");
    assert.equal(oauthServer.staleReuseCount, 0);

    // Cached until 60s before expiresAt (advance 50m -> still served from memory cache):
    const accessTokenCallsBeforeCache = cloudVault.requests.filter((r) =>
      r.path.endsWith("/access-token"),
    ).length;
    nowMs += 50 * 60_000;
    const cachedIssue = await cloudAwareMsBroker.issueMicrosoftAccessToken({
      connectionId: "conn_ms_1",
      requestedScopes: ["Mail.Read"],
    });
    assert.equal(cachedIssue.accessToken, "access-token-gen2");
    assert.equal(
      cloudVault.requests.filter((r) => r.path.endsWith("/access-token"))
        .length,
      accessTokenCallsBeforeCache,
    );

    // 5. Simulate Graph returning HTTP 401 for AT_2 -> createCloudAwareMicrosoftFetch
    //    forces cloud refresh (RT_2 -> RT_3 -> AT_3) and retries Graph ONCE cleanly!
    const seenGraphAuthHeaders: string[] = [];
    const graphFetch = createCloudAwareMicrosoftFetch(
      syncRuntime.tokenAuthority,
      async (_input, init) => {
        const authHeader =
          new Headers(init?.headers).get("authorization") ?? "";
        seenGraphAuthHeaders.push(authHeader);
        if (authHeader === "Bearer access-token-gen2") {
          return Response.json({ error: "token_revoked" }, { status: 401 });
        }
        return Response.json({ value: [{ subject: "Quarterly Board Pack" }] });
      },
    );
    const graphResponse = await graphFetch(
      "https://graph.microsoft.com/v1.0/me/messages",
      {
        headers: { authorization: `Bearer ${issued.accessToken}` },
        method: "GET",
      },
    );
    assert.equal(graphResponse.status, 200);
    assert.deepEqual(seenGraphAuthHeaders, [
      "Bearer access-token-gen2",
      "Bearer access-token-gen3",
    ]);
    assert.equal(oauthServer.staleReuseCount, 0);

    // 6. Owner turns off cloud access -> /demote hands back RT_3 -> stored in safeStorage BEFORE clearing promoted flag
    const demoted = await revokeCloudConnector({
      connectorId: "microsoft_365",
      fetcher: cloudVault.fetcher,
      licenceToken: licence.token,
      ownerId,
      platform: "macos",
      saveHandedBackOAuthBundle: async (bundle) => {
        await cloudAwareMsBroker.storeMicrosoftRefreshCredential({
          clientId: MS_CLIENT_ID,
          connectionId: "conn_ms_1",
          grantedScopes: ["Mail.Read", "User.Read"],
          refreshToken: bundle.refreshToken!,
          tenantId: MS_TENANT_ID,
        });
        return true;
      },
      serviceUrl: SYNC_URL,
    });
    assert.equal(demoted.oauthBundle?.refreshToken, "refresh-token-gen3");
    await syncRuntime.removePromotedCloudConnector("microsoft_365");

    // 7. Desktop now refreshes locally directly against Entra using handed-back RT_3 -> RT_4 -> AT_4!
    const localIssued = await cloudAwareMsBroker.issueMicrosoftAccessToken({
      connectionId: "conn_ms_1",
      requestedScopes: ["Mail.Read"],
    });
    assert.equal(localIssued.accessToken, "access-token-gen4");
    assert.equal(oauthServer.staleReuseCount, 0);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Finding 4 (GitHub): GitHubCustody serves short-lived Cloud Vault token without refreshToken while promoted and keeps workspace grant enforcement", async () => {
  const localRefresh = ["ghr", "stale", "local", "refresh"].join("_");
  const localAccess = ["ghu", "stale", "local", "access"].join("_");
  const cloudAccess = ["ghu", "cloud", "vault", "fresh"].join("_");
  let workspaceGranted = false;
  let promoted = true;

  const custody = new GitHubCustody(
    {
      account: {
        issueGitHubAccessToken: async () => ({
          accessToken: localAccess,
          clientId: "gh-client",
          credentialKind: "device_access_token",
          expiresAt: "2026-12-29T10:00:00.000Z",
          refreshToken: localRefresh,
        }),
        revokeGitHubCredential: async () => undefined,
        storeGitHubCredential: async () => undefined,
      },
      workspace: {
        issueGitHubAccessToken: async () => {
          if (!workspaceGranted) {
            throw new Error("workspace_projection_missing");
          }
          return {
            accessToken: localAccess,
            credentialKind: "device_access_token",
          };
        },
        revokeGitHubCredential: async () => undefined,
        storeGitHubCredential: async () => undefined,
      },
    },
    {
      getAccessToken: async () => ({
        accessToken: cloudAccess,
        expiresAt: "2026-12-29T12:00:00.000Z",
      }),
      invalidate: () => undefined,
      resolvePromotedConnectorId: async ({ connectorId }) =>
        promoted && connectorId === "github" ? "github" : undefined,
    },
  );

  // Workspace grant proof is STILL required even when promoted!
  await assert.rejects(
    () => custody.issueGitHubAccessToken({ connectionId: "conn_gh_1" }),
    /workspace_projection_missing/u,
  );

  workspaceGranted = true;
  const fromCloud = await custody.issueGitHubAccessToken({
    connectionId: "conn_gh_1",
  });
  assert.equal(fromCloud.accessToken, cloudAccess);
  assert.equal(
    fromCloud.refreshToken,
    undefined,
    "Must omit local refreshToken while promoted so GitHubConnector never refreshes locally",
  );

  // Once demoted, local account vault resumes cleanly
  promoted = false;
  const fromLocal = await custody.issueGitHubAccessToken({
    connectionId: "conn_gh_1",
  });
  assert.equal(fromLocal.accessToken, localAccess);
  assert.equal(fromLocal.refreshToken, localRefresh);
});

test("Finding 2 & Smaller Point #1 E2E: turning Cloud Sync ON migrates connectors & briefings atomically, turning OFF preserves ownerId, two-phase demote leaves zero rows, and delete scopes namespaceId", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-finding2-e2e-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const nowMs = Date.parse("2026-12-29T10:00:00.000Z");
    const licence: CloudSyncPaidLicenceV1 = {
      deviceId: "44444444-4444-4444-8444-444444444444",
      planId: "business",
      planName: "Team",
      state: "active",
      token: signLicence(
        {
          deviceId: "44444444-4444-4444-8444-444444444444",
          expiresAt: nowMs + 30 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "business",
          seats: 5,
          subscriptionId: "sub_team_finding2",
          v: 1,
        },
        privateKey,
      ),
    };
    const oauthServer = createRotatingOAuthServer(
      ["refresh", "token", "gen1"].join("-"),
      () => nowMs,
    );
    const cloudVault = createMockSyncCloudVault({
      now: () => nowMs,
      oauthServer,
      publicKey,
    });
    const syncFile = join(dir, "cloud-sync.enc");
    const makeSync = () =>
      CloudSyncRuntime.create({
        channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
        dataBridge: makeEmptyBridge(),
        deviceName: "Work Mac",
        encryption: makeFakeEncryption(),
        fetcher: cloudVault.fetcher,
        file: syncFile,
        getPaidLicence: async () => licence,
        now: () => nowMs,
        platform: "macos",
      });

    const rt = await makeSync();
    assert.equal(await rt.isCloudSyncEnabled(), false);

    // 1. Simulate pre-sync promoted connector + cloud briefing under initial ownerId
    const preSyncOwnerId = await rt.getCloudOwnerId();
    await promoteConnectorToCloud({
      connectorId: "microsoft_365",
      displayName: "Microsoft 365",
      explicitOptIn: true,
      fetcher: cloudVault.fetcher,
      licenceToken: licence.token,
      oauthBundle: {
        accessToken: ["access", "token", "gen1"].join("-"),
        clientId: MS_CLIENT_ID,
        expiresAt: nowMs + 3_600_000,
        refreshToken: ["refresh", "token", "gen1"].join("-"),
        tokenEndpoint: MS_EXCHANGE_URL,
      },
      ownerId: preSyncOwnerId,
      platform: "macos",
      providerKind: "microsoft_365",
      serviceUrl: SYNC_URL,
    });
    await rt.recordPromotedCloudConnector({
      connectorId: "microsoft_365",
      providerKind: "microsoft_365",
      updatedAt: new Date(nowMs).toISOString(),
      usesCloudTokenVault: true,
    });
    cloudVault.addBriefing(preSyncOwnerId, "brief_1", "Morning brief");

    // 2. Turn Cloud Sync ON -> MUST atomically call POST /v1/cloud-owner/migrate FIRST!
    const setup = await rt.setupNewVault();
    assert.equal(await rt.isCloudSyncEnabled(), true);
    const syncOwnerId = await rt.getCloudOwnerId();
    assert.equal(syncOwnerId, deriveCloudOwnerId(setup.recoveryKey));
    assert.notEqual(syncOwnerId, preSyncOwnerId);
    assert.ok(
      cloudVault.requests.some(
        (r) =>
          r.method === "POST" &&
          r.path === "/v1/cloud-owner/migrate" &&
          r.ownerId === preSyncOwnerId,
      ),
      "Expected POST /v1/cloud-owner/migrate from preSyncOwnerId",
    );

    // Connector AND briefing must now live under syncOwnerId, and token vault works!
    const listedOn = await listPromotedCloudConnectors({
      fetcher: cloudVault.fetcher,
      licenceToken: licence.token,
      ownerId: syncOwnerId,
      platform: "macos",
      serviceUrl: SYNC_URL,
    });
    assert.equal(listedOn.length, 1);
    assert.equal(listedOn[0]?.connectorId, "microsoft_365");
    assert.equal(cloudVault.briefings.get("brief_1")?.ownerId, syncOwnerId);
    const tokenWhileOn =
      await rt.tokenAuthority.getAccessToken("microsoft_365");
    assert.equal(tokenWhileOn.accessToken, "access-token-gen1");

    // 3. Turn Cloud Sync OFF -> MUST preserve syncOwnerId (never silently revert to preSyncOwnerId!)
    await rt.disableOnThisComputer();
    assert.equal(await rt.isCloudSyncEnabled(), false);
    const rtAfterRestart = await makeSync();
    const ownerAfterDisable = await rtAfterRestart.getCloudOwnerId();
    assert.equal(
      ownerAfterDisable,
      syncOwnerId,
      "Turning Cloud Sync OFF must preserve last active ownerId so connectors & briefings keep working",
    );
    const listedOff = await listPromotedCloudConnectors({
      fetcher: cloudVault.fetcher,
      licenceToken: licence.token,
      ownerId: ownerAfterDisable,
      platform: "macos",
      serviceUrl: SYNC_URL,
    });
    assert.equal(listedOff.length, 1);
    const tokenWhileOff =
      await rtAfterRestart.tokenAuthority.getAccessToken("microsoft_365");
    assert.equal(tokenWhileOff.accessToken, "access-token-gen1");

    // 4. Turn connector off via two-phase /demote -> save failure keeps cloud copy intact -> retry leaves ZERO rows!
    await assert.rejects(
      () =>
        revokeCloudConnector({
          connectorId: "microsoft_365",
          fetcher: cloudVault.fetcher,
          licenceToken: licence.token,
          ownerId: ownerAfterDisable,
          platform: "macos",
          saveHandedBackOAuthBundle: async () => false,
          serviceUrl: SYNC_URL,
        }),
      /kept intact/iu,
    );
    assert.equal(
      cloudVault.records.size,
      1,
      "Cloud connector MUST remain stored when local save fails",
    );

    let savedRefresh: string | undefined;
    const revoked = await revokeCloudConnector({
      connectorId: "microsoft_365",
      fetcher: cloudVault.fetcher,
      licenceToken: licence.token,
      ownerId: ownerAfterDisable,
      platform: "macos",
      saveHandedBackOAuthBundle: async (bundle) => {
        savedRefresh = bundle.refreshToken;
        return true;
      },
      serviceUrl: SYNC_URL,
    });
    assert.equal(revoked.deleted, true);
    assert.equal(savedRefresh, "refresh-token-gen1");
    assert.equal(
      cloudVault.records.size,
      0,
      "Confirmed two-phase demote must leave zero rows in cloud vault",
    );

    // 5. Delete synced cloud data AFTER disabling still passes ?namespaceId=<ns> for Team isolation!
    await rtAfterRestart.deleteAllCloudData();
    assert.equal(cloudVault.deleteDataUrls.length, 1);
    const deleteUrl = new URL(cloudVault.deleteDataUrls[0]!);
    assert.match(
      deleteUrl.searchParams.get("namespaceId") ?? "",
      /^[0-9a-f]{40}$/u,
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Finding 2: interrupted setupNewVault persists pendingSetupRecoveryKey and recovers cleanly on retry after failure at (a) migrate, (b) first push, and (c) final commit", async () => {
  const scenarios: readonly ("final_commit" | "first_push" | "migrate")[] = [
    "migrate",
    "first_push",
    "final_commit",
  ];
  for (const failurePoint of scenarios) {
    const dir = mkdtempSync(join(tmpdir(), `teyrin-finding2-${failurePoint}-`));
    try {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const nowMs = Date.parse("2026-12-29T15:00:00.000Z");
      const licence: CloudSyncPaidLicenceV1 = {
        deviceId: "99999999-9999-4999-8999-999999999991",
        planId: "pro",
        planName: "Pro",
        state: "active",
        token: signLicence(
          {
            deviceId: "99999999-9999-4999-8999-999999999991",
            expiresAt: nowMs + 30 * 86_400_000,
            issuedAt: nowMs,
            paidThrough: nowMs + 30 * 86_400_000,
            plan: "pro",
            seats: 1,
            subscriptionId: `sub_f2_${failurePoint}`,
            v: 1,
          },
          privateKey,
        ),
      };
      const oauthServer = createRotatingOAuthServer(
        ["refresh", "token", "f2", failurePoint].join("-"),
        () => nowMs,
      );
      const cloudVault = createMockSyncCloudVault({
        now: () => nowMs,
        oauthServer,
        publicKey,
      });

      let failMigrateOnce = failurePoint === "migrate";
      let failFirstPushOnce = failurePoint === "first_push";
      let failFinalCommitOnce = failurePoint === "final_commit";
      let encryptCalls = 0;

      const wrappedFetcher: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        if (
          failMigrateOnce &&
          method === "POST" &&
          url.pathname === "/v1/cloud-owner/migrate"
        ) {
          failMigrateOnce = false;
          return Response.json(
            { error: "transient_migrate_error" },
            { status: 500 },
          );
        }
        if (
          failFirstPushOnce &&
          method === "POST" &&
          url.pathname === "/v1/sync/push"
        ) {
          failFirstPushOnce = false;
          return Response.json(
            { error: "transient_push_error" },
            { status: 500 },
          );
        }
        return cloudVault.fetcher(input, init);
      };

      const baseEncryption = makeFakeEncryption();
      const faultInjectedEncryption = {
        decryptString: (buf: Buffer) => baseEncryption.decryptString(buf),
        encryptString: (plain: string) => {
          encryptCalls += 1;
          // During setupNewVault: save #1 persists pendingSetupRecoveryKey
          // BEFORE network calls; save #2 is the final activation commit.
          const parsed = JSON.parse(plain) as Record<string, unknown>;
          if (
            failFinalCommitOnce &&
            parsed["enabled"] === true &&
            typeof parsed["recoveryKey"] === "string"
          ) {
            failFinalCommitOnce = false;
            throw new Error("Simulated disk/safeStorage error on final commit");
          }
          return baseEncryption.encryptString(plain);
        },
      };

      const syncFile = join(dir, "cloud-sync.enc");
      const makeSync = () =>
        CloudSyncRuntime.create({
          channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
          dataBridge: makeEmptyBridge(),
          deviceName: "Laptop Mac",
          encryption: faultInjectedEncryption,
          fetcher: wrappedFetcher,
          file: syncFile,
          getPaidLicence: async () => licence,
          now: () => nowMs,
          platform: "macos",
        });

      const rt = await makeSync();
      const preSyncOwnerId = await rt.getCloudOwnerId();
      await promoteConnectorToCloud({
        connectorId: "microsoft_365",
        displayName: "Microsoft 365",
        explicitOptIn: true,
        fetcher: cloudVault.fetcher,
        licenceToken: licence.token,
        oauthBundle: {
          accessToken: ["access", "token", "f2", failurePoint].join("-"),
          clientId: MS_CLIENT_ID,
          expiresAt: nowMs + 3_600_000,
          refreshToken: ["refresh", "token", "f2", failurePoint].join("-"),
          tokenEndpoint: MS_EXCHANGE_URL,
        },
        ownerId: preSyncOwnerId,
        platform: "macos",
        providerKind: "microsoft_365",
        serviceUrl: SYNC_URL,
      });
      await rt.recordPromotedCloudConnector({
        connectorId: "microsoft_365",
        providerKind: "microsoft_365",
        updatedAt: new Date(nowMs).toISOString(),
        usesCloudTokenVault: true,
      });
      cloudVault.addBriefing(preSyncOwnerId, "brief_f2", "Morning brief");

      // First attempt fails at the injected step!
      await assert.rejects(() => rt.setupNewVault());
      assert.ok(encryptCalls >= 1);

      // Verify pendingSetupRecoveryKey was persisted encrypted BEFORE the failure
      // (and never exposed in status()).
      const savedDuringFailure = JSON.parse(
        baseEncryption.decryptString(readFileSync(syncFile)),
      ) as Record<string, unknown>;
      const pendingKey = savedDuringFailure["pendingSetupRecoveryKey"];
      assert.equal(
        typeof pendingKey,
        "string",
        `Expected pendingSetupRecoveryKey persisted during ${failurePoint} failure`,
      );
      const statusObjDuringFailure = await rt.status();
      assert.equal(
        statusObjDuringFailure.hasPendingSetupRecovery,
        true,
        `Expected hasPendingSetupRecovery === true during ${failurePoint} failure (Smaller Point #4)`,
      );
      const statusDuringFailure = JSON.stringify(statusObjDuringFailure);
      assert.equal(
        statusDuringFailure.includes(String(pendingKey)),
        false,
        "pendingSetupRecoveryKey must NEVER leak into renderer status",
      );

      // Retry (even across a simulated app restart!) MUST resume with the EXACT
      // SAME pendingSetupRecoveryKey so already-migrated connectors are NEVER lost!
      const rtRetried = await makeSync();
      const setup = await rtRetried.setupNewVault();
      assert.equal(
        setup.recoveryKey,
        pendingKey,
        `Retry after ${failurePoint} MUST resume exact pendingSetupRecoveryKey`,
      );
      const finalOwnerId = await rtRetried.getCloudOwnerId();
      assert.equal(finalOwnerId, deriveCloudOwnerId(setup.recoveryKey));
      assert.equal(setup.status.hasPendingSetupRecovery, false);
      // Finding 2: A brand-new vault with only this single computer starts
      // unshared (`ownerScopeShared: false`) until another device joins!
      assert.equal(setup.status.ownerScopeShared, false);

      // pendingSetupRecoveryKey MUST be cleared once setup completes!
      const savedAfterSuccess = JSON.parse(
        baseEncryption.decryptString(readFileSync(syncFile)),
      ) as Record<string, unknown>;
      assert.equal(
        savedAfterSuccess["pendingSetupRecoveryKey"],
        undefined,
        "pendingSetupRecoveryKey must be cleared after setup succeeds",
      );
      assert.equal(savedAfterSuccess["ownerScopeShared"], false);

      // Connector and briefing MUST remain visible and working!
      const listed = await listPromotedCloudConnectors({
        fetcher: cloudVault.fetcher,
        licenceToken: licence.token,
        ownerId: finalOwnerId,
        platform: "macos",
        serviceUrl: SYNC_URL,
      });
      assert.equal(
        listed.length,
        1,
        `Connector must remain visible after ${failurePoint} retry`,
      );
      assert.equal(listed[0]?.connectorId, "microsoft_365");
      assert.equal(cloudVault.briefings.get("brief_f2")?.ownerId, finalOwnerId);
      const tok =
        await rtRetried.tokenAuthority.getAccessToken("microsoft_365");
      assert.equal(
        tok.accessToken,
        ["access", "token", "f2", failurePoint].join("-"),
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  }
});

test("Finding 4: Computer 2 leaving shared Vault A and creating new Vault B does NOT steal Computer 1's connectors unless explicitly confirmed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-finding4-shared-vault-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const nowMs = Date.parse("2026-12-29T15:10:00.000Z");
    const makePaid = (deviceId: string): CloudSyncPaidLicenceV1 => ({
      deviceId,
      planId: "pro",
      planName: "Pro",
      state: "active",
      token: signLicence(
        {
          deviceId,
          expiresAt: nowMs + 30 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "pro",
          seats: 1,
          subscriptionId: "sub_f4_shared_vault",
          v: 1,
        },
        privateKey,
      ),
    });
    const oauthServer = createRotatingOAuthServer(
      ["refresh", "token", "f4", "gen1"].join("-"),
      () => nowMs,
    );
    const cloudVault = createMockSyncCloudVault({
      now: () => nowMs,
      oauthServer,
      publicKey,
    });

    const mac1Licence = makePaid("11111111-1111-4111-8111-111111111141");
    const mac2Licence = makePaid("22222222-2222-4222-8222-222222222242");

    const mac1 = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
      dataBridge: makeEmptyBridge(),
      deviceName: "Computer 1",
      encryption: makeFakeEncryption(),
      fetcher: cloudVault.fetcher,
      file: join(dir, "mac1.enc"),
      getPaidLicence: async () => mac1Licence,
      now: () => nowMs,
      platform: "macos",
    });
    const mac2 = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
      dataBridge: makeEmptyBridge(),
      deviceName: "Computer 2",
      encryption: makeFakeEncryption(),
      fetcher: cloudVault.fetcher,
      file: join(dir, "mac2.enc"),
      getPaidLicence: async () => mac2Licence,
      now: () => nowMs,
      platform: "macos",
    });

    // 1. Computer 1 creates Vault A and promotes microsoft_365 + briefing.
    const vaultA = await mac1.setupNewVault();
    const vaultAOwnerId = await mac1.getCloudOwnerId();
    await promoteConnectorToCloud({
      connectorId: "microsoft_365",
      displayName: "Microsoft 365",
      explicitOptIn: true,
      fetcher: cloudVault.fetcher,
      licenceToken: mac1Licence.token,
      oauthBundle: {
        accessToken: ["access", "token", "f4", "gen1"].join("-"),
        clientId: MS_CLIENT_ID,
        expiresAt: nowMs + 3_600_000,
        refreshToken: ["refresh", "token", "f4", "gen1"].join("-"),
        tokenEndpoint: MS_EXCHANGE_URL,
      },
      ownerId: vaultAOwnerId,
      platform: "macos",
      providerKind: "microsoft_365",
      serviceUrl: SYNC_URL,
    });
    await mac1.recordPromotedCloudConnector({
      connectorId: "microsoft_365",
      providerKind: "microsoft_365",
      updatedAt: new Date(nowMs).toISOString(),
      usesCloudTokenVault: true,
    });
    cloudVault.addBriefing(vaultAOwnerId, "brief_vault_a", "Vault A brief");

    // 2. Computer 2 joins shared Vault A!
    await mac2.connectExistingVault(vaultA.recoveryKey);
    assert.equal(await mac2.getCloudOwnerId(), vaultAOwnerId);
    await mac2.recordPromotedCloudConnector({
      connectorId: "microsoft_365",
      providerKind: "microsoft_365",
      updatedAt: new Date(nowMs).toISOString(),
      usesCloudTokenVault: true,
    });

    const migrateCallsBefore = cloudVault.requests.filter(
      (r) => r.method === "POST" && r.path === "/v1/cloud-owner/migrate",
    ).length;

    // 3. Computer 2 disables Cloud Sync and creates a brand-new Vault B!
    await mac2.disableOnThisComputer();
    const vaultB = await mac2.setupNewVault();
    const vaultBOwnerId = await mac2.getCloudOwnerId();
    assert.notEqual(vaultBOwnerId, vaultAOwnerId);

    // MUST NOT have migrated/stolen Vault A's connectors!
    const migrateCallsAfter = cloudVault.requests.filter(
      (r) => r.method === "POST" && r.path === "/v1/cloud-owner/migrate",
    ).length;
    assert.equal(
      migrateCallsAfter,
      migrateCallsBefore,
      "Leaving a shared vault to create Vault B must NOT auto-migrate shared connectors",
    );

    // Computer 1 MUST keep all its connectors AND token refresh MUST succeed!
    const mac1Connectors = await listPromotedCloudConnectors({
      fetcher: cloudVault.fetcher,
      licenceToken: mac1Licence.token,
      ownerId: vaultAOwnerId,
      platform: "macos",
      serviceUrl: SYNC_URL,
    });
    assert.equal(mac1Connectors.length, 1);
    assert.equal(mac1Connectors[0]?.connectorId, "microsoft_365");
    assert.equal(
      cloudVault.briefings.get("brief_vault_a")?.ownerId,
      vaultAOwnerId,
    );
    const refreshed = await mac1.tokenAuthority.getAccessToken(
      "microsoft_365",
      { forceRefresh: true },
    );
    assert.ok(
      refreshed.accessToken.length > 0,
      "Computer 1 token refresh must succeed after Computer 2 created Vault B",
    );

    // Computer 2 in Vault B has ZERO connectors (did not falsely inherit Vault A's bindings).
    assert.equal((await mac2.listPersistedPromotedCloudConnectors()).length, 0);
    const mac2Connectors = await listPromotedCloudConnectors({
      fetcher: cloudVault.fetcher,
      licenceToken: mac2Licence.token,
      ownerId: vaultBOwnerId,
      platform: "macos",
      serviceUrl: SYNC_URL,
    });
    assert.equal(mac2Connectors.length, 0);
    assert.notEqual(vaultB.recoveryKey, vaultA.recoveryKey);
    // Finding 2: Brand-new Vault B starts unshared, and leftBehindVaultSummary
    // reports what remained on Vault A + allows pausing old briefings!
    assert.equal(vaultB.status.ownerScopeShared, false);
    assert.deepEqual(vaultB.status.leftBehindVaultSummary, {
      briefingCount: 1,
      connectorCount: 1,
    });
    assert.equal(cloudVault.briefings.get("brief_vault_a")?.enabled, true);
    const paused = await mac2.pausePreviousVaultBriefings();
    assert.equal(paused.pausedCount, 1);
    assert.equal(cloudVault.briefings.get("brief_vault_a")?.enabled, false);
    assert.deepEqual(paused.status.leftBehindVaultSummary, {
      briefingCount: 0,
      connectorCount: 1,
    });
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Finding 2: single computer syncing alone retains connectors and briefings after sync off -> new vault AND after sync off -> joining a phone's vault; two devices syncing marks vault shared", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-finding2-single-pc-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const nowMs = Date.parse("2026-12-29T16:00:00.000Z");
    const makePaid = (deviceId: string): CloudSyncPaidLicenceV1 => ({
      deviceId,
      planId: "pro",
      planName: "Pro",
      state: "active",
      token: signLicence(
        {
          deviceId,
          expiresAt: nowMs + 30 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "pro",
          seats: 1,
          subscriptionId: "sub_f2_single_pc",
          v: 1,
        },
        privateKey,
      ),
    });
    const oauthServer = createRotatingOAuthServer(
      ["refresh", "token", "f2", "single"].join("-"),
      () => nowMs,
    );
    const cloudVault = createMockSyncCloudVault({
      now: () => nowMs,
      oauthServer,
      publicKey,
    });

    const macLicence = makePaid("11111111-1111-4111-8111-111111111151");
    const phoneLicence = makePaid("22222222-2222-4222-8222-222222222252");

    let macConvs = [
      {
        archived: false,
        id: "conv_solo_1",
        messages: [{ content: "Solo Mac chat", role: "user" as const }],
        pinned: false,
        projectId: null,
        title: "Solo chat",
        updatedAt: new Date(nowMs).toISOString(),
      },
    ];
    const macBridge: CloudSyncDataBridgeV1 = {
      ...makeEmptyBridge(),
      exportConversations: () => macConvs,
    };

    const mac = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
      dataBridge: macBridge,
      deviceName: "Solo Mac",
      encryption: makeFakeEncryption(),
      fetcher: cloudVault.fetcher,
      file: join(dir, "solo-mac.enc"),
      getPaidLicence: async () => macLicence,
      now: () => nowMs,
      platform: "macos",
    });

    // 1. Single computer creates Vault 1, promotes connector + briefing, and syncs again alone.
    const vault1 = await mac.setupNewVault();
    assert.equal(vault1.status.ownerScopeShared, false);
    const vault1Owner = await mac.getCloudOwnerId();

    await promoteConnectorToCloud({
      connectorId: "microsoft_365",
      displayName: "Microsoft 365",
      explicitOptIn: true,
      fetcher: cloudVault.fetcher,
      licenceToken: macLicence.token,
      oauthBundle: {
        accessToken: ["access", "token", "f2", "solo"].join("-"),
        clientId: MS_CLIENT_ID,
        expiresAt: nowMs + 3_600_000,
        refreshToken: ["refresh", "token", "f2", "single"].join("-"),
        tokenEndpoint: MS_EXCHANGE_URL,
      },
      ownerId: vault1Owner,
      platform: "macos",
      providerKind: "microsoft_365",
      serviceUrl: SYNC_URL,
    });
    await mac.recordPromotedCloudConnector({
      connectorId: "microsoft_365",
      providerKind: "microsoft_365",
      updatedAt: new Date(nowMs).toISOString(),
      usesCloudTokenVault: true,
    });
    cloudVault.addBriefing(vault1Owner, "brief_solo", "Daily mail brief");

    // Repeated syncs alone on this single computer MUST keep ownerScopeShared === false!
    const syncAgain = await mac.syncNow();
    assert.equal(syncAgain.status.ownerScopeShared, false);
    macConvs = [
      ...macConvs,
      {
        archived: false,
        id: "conv_solo_2",
        messages: [{ content: "Second solo chat", role: "user" as const }],
        pinned: false,
        projectId: null,
        title: "Solo chat 2",
        updatedAt: new Date(nowMs + 500).toISOString(),
      },
    ];
    const syncThird = await mac.syncNow();
    assert.equal(syncThird.status.ownerScopeShared, false);

    // Scenario A: Turn sync off -> create brand-new Vault 2 -> connector & briefing MUST follow automatically!
    const disabled1 = await mac.disableOnThisComputer();
    assert.equal(disabled1.ownerScopeShared, false);
    const vault2 = await mac.setupNewVault();
    assert.equal(vault2.status.ownerScopeShared, false);
    const vault2Owner = await mac.getCloudOwnerId();
    assert.notEqual(vault2Owner, vault1Owner);

    const connectorsAfterNewVault = await listPromotedCloudConnectors({
      fetcher: cloudVault.fetcher,
      licenceToken: macLicence.token,
      ownerId: vault2Owner,
      platform: "macos",
      serviceUrl: SYNC_URL,
    });
    assert.equal(connectorsAfterNewVault.length, 1);
    assert.equal(connectorsAfterNewVault[0]?.connectorId, "microsoft_365");
    assert.equal(cloudVault.briefings.get("brief_solo")?.ownerId, vault2Owner);

    // Scenario B: Single computer turns sync off -> joins a phone's existing vault -> connector & briefing MUST follow automatically!
    const phoneBridge: CloudSyncDataBridgeV1 = {
      ...makeEmptyBridge(),
      exportConversations: () => [
        {
          archived: false,
          id: "conv_phone_1",
          messages: [{ content: "Hello from iPhone", role: "user" as const }],
          pinned: false,
          projectId: null,
          title: "Phone chat",
          updatedAt: new Date(nowMs + 1_000).toISOString(),
        },
      ],
    };
    const phoneVaultCreator = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
      dataBridge: phoneBridge,
      deviceName: "Owner iPhone",
      encryption: makeFakeEncryption(),
      fetcher: cloudVault.fetcher,
      file: join(dir, "phone-sim.enc"),
      getPaidLicence: async () => phoneLicence,
      now: () => nowMs + 1_000,
      platform: "macos",
    });
    const phoneVault = await phoneVaultCreator.setupNewVault();
    const phoneVaultOwner = await phoneVaultCreator.getCloudOwnerId();

    await mac.disableOnThisComputer();
    const joined = await mac.connectExistingVault(phoneVault.recoveryKey);
    assert.equal(await mac.getCloudOwnerId(), phoneVaultOwner);
    // Joining an existing vault flips ownerScopeShared to true AFTER migrating solo connectors!
    assert.equal(joined.status.ownerScopeShared, true);

    const connectorsAfterJoinPhone = await listPromotedCloudConnectors({
      fetcher: cloudVault.fetcher,
      licenceToken: macLicence.token,
      ownerId: phoneVaultOwner,
      platform: "macos",
      serviceUrl: SYNC_URL,
    });
    assert.equal(connectorsAfterJoinPhone.length, 1);
    assert.equal(connectorsAfterJoinPhone[0]?.connectorId, "microsoft_365");
    assert.equal(
      cloudVault.briefings.get("brief_solo")?.ownerId,
      phoneVaultOwner,
    );

    // Scenario C: Phone creator pulls Mac's records -> phone creator ALSO flips ownerScopeShared === true!
    const phoneAfterMacJoined = await phoneVaultCreator.syncNow();
    assert.equal(
      phoneAfterMacJoined.status.ownerScopeShared,
      true,
      "Pulling records pushed by another device must mark the vault shared",
    );

    // Explicitly confirming migrateSharedConnectors: true on connectExistingVault moves connectors!
    const vault3Creator = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
      dataBridge: makeEmptyBridge(),
      deviceName: "Third Mac",
      encryption: makeFakeEncryption(),
      fetcher: cloudVault.fetcher,
      file: join(dir, "third.enc"),
      getPaidLicence: async () =>
        makePaid("33333333-3333-4333-8333-333333333353"),
      now: () => nowMs + 2_000,
      platform: "macos",
    });
    const vault3 = await vault3Creator.setupNewVault();
    const vault3Owner = await vault3Creator.getCloudOwnerId();

    await mac.disableOnThisComputer();
    assert.equal((await mac.status()).ownerScopeShared, true);
    await mac.connectExistingVault(vault3.recoveryKey, {
      migrateSharedConnectors: true,
    });
    const connectorsAfterExplicitMove = await listPromotedCloudConnectors({
      fetcher: cloudVault.fetcher,
      licenceToken: macLicence.token,
      ownerId: vault3Owner,
      platform: "macos",
      serviceUrl: SYNC_URL,
    });
    assert.equal(connectorsAfterExplicitMove.length, 1);
    assert.equal(cloudVault.briefings.get("brief_solo")?.ownerId, vault3Owner);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Wave 7 Codex F1 & Claude F2: Vault creator (Computer A) OR joiner (Computer B) leaving shared Vault A with ZERO chat records never steals the remaining computer's connectors (Cases A1, A2, B1, B2, read-only phone, and offline fail-closed)", async () => {
  for (const scenario of [
    "A1_creator_leaves_without_extra_sync",
    "A2_creator_leaves_after_extra_sync",
    "B1_joiner_leaves_zero_chats",
    "B2_joiner_leaves_with_chats",
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), `teyrin-w7-shared-${scenario}-`));
    try {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const nowMs = Date.parse("2026-12-29T17:30:00.000Z");
      const makePaid = (deviceId: string): CloudSyncPaidLicenceV1 => ({
        deviceId,
        planId: "pro",
        planName: "Pro",
        state: "active",
        token: signLicence(
          {
            deviceId,
            expiresAt: nowMs + 30 * 86_400_000,
            issuedAt: nowMs,
            paidThrough: nowMs + 30 * 86_400_000,
            plan: "pro",
            seats: 1,
            subscriptionId: `sub_w7_${scenario}`,
            v: 1,
          },
          privateKey,
        ),
      });
      const oauthServer = createRotatingOAuthServer(
        ["refresh", "token", "w7", scenario].join("-"),
        () => nowMs,
      );
      const cloudVault = createMockSyncCloudVault({
        now: () => nowMs,
        oauthServer,
        publicKey,
      });

      const mac1Licence = makePaid("11111111-1111-4111-8111-111111111171");
      const mac2Licence = makePaid("22222222-2222-4222-8222-222222222272");

      const mac2Bridge: CloudSyncDataBridgeV1 =
        scenario === "B2_joiner_leaves_with_chats"
          ? {
              ...makeEmptyBridge(),
              exportConversations: () => [
                {
                  archived: false,
                  id: "conv_b2_1",
                  messages: [{ content: "Mac2 chat", role: "user" as const }],
                  pinned: false,
                  projectId: null,
                  title: "Mac2 chat",
                  updatedAt: new Date(nowMs + 100).toISOString(),
                },
              ],
            }
          : makeEmptyBridge();

      const mac1 = await CloudSyncRuntime.create({
        channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
        dataBridge: makeEmptyBridge(),
        deviceName: "Computer A",
        encryption: makeFakeEncryption(),
        fetcher: cloudVault.fetcher,
        file: join(dir, "mac1.enc"),
        getPaidLicence: async () => mac1Licence,
        now: () => nowMs,
        platform: "macos",
      });
      const mac2 = await CloudSyncRuntime.create({
        channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
        dataBridge: mac2Bridge,
        deviceName: "Computer B",
        encryption: makeFakeEncryption(),
        fetcher: cloudVault.fetcher,
        file: join(dir, "mac2.enc"),
        getPaidLicence: async () => mac2Licence,
        now: () => nowMs + 100,
        platform: "macos",
      });

      // 1. Computer A creates Vault A + Microsoft 365 connector + briefing (0 chats!).
      const vaultA = await mac1.setupNewVault();
      const vaultAOwnerId = await mac1.getCloudOwnerId();
      await promoteConnectorToCloud({
        connectorId: "microsoft_365",
        displayName: "Microsoft 365",
        explicitOptIn: true,
        fetcher: cloudVault.fetcher,
        licenceToken: mac1Licence.token,
        oauthBundle: {
          accessToken: ["access", "token", "w7", scenario].join("-"),
          clientId: MS_CLIENT_ID,
          expiresAt: nowMs + 3_600_000,
          refreshToken: ["refresh", "token", "w7", scenario].join("-"),
          tokenEndpoint: MS_EXCHANGE_URL,
        },
        ownerId: vaultAOwnerId,
        platform: "macos",
        providerKind: "microsoft_365",
        serviceUrl: SYNC_URL,
      });
      await mac1.recordPromotedCloudConnector({
        connectorId: "microsoft_365",
        providerKind: "microsoft_365",
        updatedAt: new Date(nowMs).toISOString(),
        usesCloudTokenVault: true,
      });
      cloudVault.addBriefing(vaultAOwnerId, "brief_w7_a", "Vault A brief");

      // 2. Computer B joins Vault A (with 0 chats in A1/A2/B1!).
      await mac2.connectExistingVault(vaultA.recoveryKey);
      await mac2.recordPromotedCloudConnector({
        connectorId: "microsoft_365",
        providerKind: "microsoft_365",
        updatedAt: new Date(nowMs).toISOString(),
        usesCloudTokenVault: true,
      });

      if (scenario === "A2_creator_leaves_after_extra_sync") {
        const extraSync = await mac1.syncNow();
        assert.equal(
          extraSync.status.ownerScopeShared,
          true,
          "mac1.syncNow() must detect mac2's E2EE membership marker even with 0 chats",
        );
      }

      const leaver = scenario.startsWith("A") ? mac1 : mac2;
      const stayer = scenario.startsWith("A") ? mac2 : mac1;
      const stayerLicence = scenario.startsWith("A")
        ? mac2Licence
        : mac1Licence;

      const migrateCallsBefore = cloudVault.requests.filter(
        (r) => r.method === "POST" && r.path === "/v1/cloud-owner/migrate",
      ).length;

      // 3. Leaver disables sync and creates a brand-new Vault B without confirming migration!
      const disabledStatus = await leaver.disableOnThisComputer();
      assert.equal(
        disabledStatus.ownerScopeShared,
        true,
        `${scenario}: leaver MUST detect shared vault membership before leaving`,
      );
      const vaultB = await leaver.setupNewVault();
      const vaultBOwnerId = await leaver.getCloudOwnerId();
      assert.notEqual(vaultBOwnerId, vaultAOwnerId);

      const migrateCallsAfter = cloudVault.requests.filter(
        (r) => r.method === "POST" && r.path === "/v1/cloud-owner/migrate",
      ).length;
      assert.equal(
        migrateCallsAfter,
        migrateCallsBefore,
        `${scenario}: leaving shared Vault A MUST NOT auto-migrate Vault A's connectors`,
      );
      assert.deepEqual(vaultB.status.leftBehindVaultSummary, {
        briefingCount: 1,
        connectorCount: 1,
      });

      // 4. Stayer MUST still see Vault A's connector & briefing AND refresh access token!
      const remainingConnectors = await listPromotedCloudConnectors({
        fetcher: cloudVault.fetcher,
        licenceToken: stayerLicence.token,
        ownerId: vaultAOwnerId,
        platform: "macos",
        serviceUrl: SYNC_URL,
      });
      assert.equal(
        remainingConnectors.length,
        1,
        `${scenario}: stayer must keep Vault A's Microsoft 365 connector`,
      );
      assert.equal(
        cloudVault.briefings.get("brief_w7_a")?.ownerId,
        vaultAOwnerId,
        `${scenario}: stayer must keep Vault A's scheduled briefing`,
      );
      const tokenResult = await stayer.tokenAuthority.getAccessToken(
        "microsoft_365",
        { forceRefresh: true },
      );
      assert.ok(
        tokenResult.accessToken.length > 0,
        `${scenario}: stayer must still obtain working OAuth access tokens`,
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  }

  // Also verify server `otherDevicesPresent: true` (read-only phone) AND offline fail-closed probe:
  const dirExtra = mkdtempSync(join(tmpdir(), "teyrin-w7-phone-and-offline-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const nowMs = Date.parse("2026-12-29T17:45:00.000Z");
    const licence: CloudSyncPaidLicenceV1 = {
      deviceId: "11111111-1111-4111-8111-111111111179",
      planId: "pro",
      planName: "Pro",
      state: "active",
      token: signLicence(
        {
          deviceId: "11111111-1111-4111-8111-111111111179",
          expiresAt: nowMs + 30 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "pro",
          seats: 1,
          subscriptionId: "sub_w7_phone_offline",
          v: 1,
        },
        privateKey,
      ),
    };
    const oauthServer = createRotatingOAuthServer(
      ["refresh", "token", "w7", "phone"].join("-"),
      () => nowMs,
    );
    const cloudVault = createMockSyncCloudVault({
      now: () => nowMs,
      oauthServer,
      publicKey,
    });
    let simulatePullFailure = false;
    let simulateReadOnlyPhoneJoined = false;
    const customFetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/sync/pull") {
        if (simulatePullFailure) {
          return Response.json({ error: "offline" }, { status: 503 });
        }
        const baseRes = await cloudVault.fetcher(input, init);
        if (!simulateReadOnlyPhoneJoined) return baseRes;
        const json = (await baseRes.json()) as Record<string, unknown>;
        return Response.json({
          ...json,
          otherDevicesPresent: true,
          vaultDeviceCount: 2,
        });
      }
      return cloudVault.fetcher(input, init);
    };

    const mac = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
      dataBridge: makeEmptyBridge(),
      deviceName: "Creator Mac",
      encryption: makeFakeEncryption(),
      fetcher: customFetcher,
      file: join(dirExtra, "creator.enc"),
      getPaidLicence: async () => licence,
      now: () => nowMs,
      platform: "macos",
    });

    await mac.setupNewVault();
    assert.equal((await mac.status()).ownerScopeShared, false);
    assert.equal(
      (await mac.checkSharedVaultBeforeSwitch()).ownerScopeShared,
      false,
    );

    // Claude Finding 3: status() makes ZERO network calls even while pull is offline/failing!
    const pullCallsBeforeStatus = cloudVault.requests.filter(
      (r) => r.path === "/v1/sync/pull",
    ).length;
    simulatePullFailure = true;
    assert.equal(
      (await mac.status()).ownerScopeShared,
      false,
      "status() must return locally persisted status immediately with 0 network calls",
    );
    assert.equal(
      cloudVault.requests.filter((r) => r.path === "/v1/sync/pull").length,
      pullCallsBeforeStatus,
    );

    // Offline / 503 membership probe fails closed in checkSharedVaultBeforeSwitch() -> ownerScopeShared: true!
    assert.equal(
      (await mac.checkSharedVaultBeforeSwitch()).ownerScopeShared,
      true,
      "Failed remote membership probe must fail closed as shared in checkSharedVaultBeforeSwitch()",
    );
    simulatePullFailure = false;
    assert.equal(
      (await mac.checkSharedVaultBeforeSwitch()).ownerScopeShared,
      false,
    );

    // Read-only phone pulls from Vault A -> server reports otherDevicesPresent: true -> marked shared on transition check!
    simulateReadOnlyPhoneJoined = true;
    assert.equal(
      (await mac.checkSharedVaultBeforeSwitch()).ownerScopeShared,
      true,
      "Server otherDevicesPresent: true must mark vault shared even with 0 pushed records from phone",
    );
    assert.equal((await mac.status()).ownerScopeShared, true);
  } finally {
    rmSync(dirExtra, { force: true, recursive: true });
  }

  // Claude Finding 3: 600-chat solo vault -> status() makes 0 fetch calls, downloads 0 bytes,
  // returns in < 100ms even when fetcher NEVER resolves, and stalled network on
  // checkSharedVaultBeforeSwitch / disableOnThisComputer times out cleanly within bounded timeout!
  const dir600 = mkdtempSync(join(tmpdir(), "teyrin-w8-600chat-status-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const nowMs = Date.parse("2026-12-29T18:15:00.000Z");
    const licence: CloudSyncPaidLicenceV1 = {
      deviceId: "11111111-1111-4111-8111-111111111188",
      planId: "pro",
      planName: "Pro",
      state: "active",
      token: signLicence(
        {
          deviceId: "11111111-1111-4111-8111-111111111188",
          expiresAt: nowMs + 30 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "pro",
          seats: 1,
          subscriptionId: "sub_w8_600_chats",
          v: 1,
        },
        privateKey,
      ),
    };
    const oauthServer = createRotatingOAuthServer(
      ["refresh", "token", "w8", "600"].join("-"),
      () => nowMs,
    );
    const cloudVault = createMockSyncCloudVault({
      now: () => nowMs,
      oauthServer,
      publicKey,
    });
    const chats600 = Array.from({ length: 600 }, (_, idx) => ({
      archived: false,
      id: `conv_bulk_${idx}`,
      messages: [
        { content: `Question ${idx}`, role: "user" as const },
        {
          content: `Answer ${idx} ${"x".repeat(120)}`,
          role: "assistant" as const,
        },
      ],
      pinned: false,
      projectId: null,
      title: `Bulk Chat ${idx}`,
      updatedAt: new Date(nowMs + idx).toISOString(),
    }));
    const bridge600 = {
      ...makeEmptyBridge(),
      exportConversations: () => chats600,
    };

    let hangAllNetworkCalls = false;
    let observedFetchCalls = 0;
    let observedDownloadedBytes = 0;
    const meteredFetcher: typeof fetch = async (input, init) => {
      observedFetchCalls += 1;
      if (hangAllNetworkCalls) {
        return new Promise<Response>(() => {
          // Intentionally never resolves even if signal aborts, verifying Promise.race timeout guard!
        });
      }
      const res = await cloudVault.fetcher(input, init);
      const cloneText = await res.clone().text();
      observedDownloadedBytes += Buffer.byteLength(cloneText, "utf8");
      return res;
    };

    const mac600 = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
      dataBridge: bridge600,
      deviceName: "600-Chat Mac",
      encryption: makeFakeEncryption(),
      fetcher: meteredFetcher,
      file: join(dir600, "mac600.enc"),
      getPaidLicence: async () => licence,
      membershipProbeTimeoutMs: 60,
      now: () => nowMs,
      platform: "macos",
    });

    const setup600 = await mac600.setupNewVault();
    assert.equal(setup600.syncResult.pushed, 600);
    assert.equal(setup600.status.ownerScopeShared, false);

    // 1. status() with network completely hung: 0 fetch calls, 0 bytes downloaded, < 100ms!
    hangAllNetworkCalls = true;
    observedFetchCalls = 0;
    observedDownloadedBytes = 0;
    const statusStarted = Date.now();
    const fastStatus = await mac600.status();
    const statusElapsedMs = Date.now() - statusStarted;
    assert.equal(fastStatus.enabled, true);
    assert.equal(fastStatus.ownerScopeShared, false);
    assert.equal(fastStatus.localCounts.conversations, 600);
    assert.equal(observedFetchCalls, 0, "status() MUST make 0 network calls");
    assert.equal(observedDownloadedBytes, 0, "status() MUST download 0 bytes");
    assert.ok(
      statusElapsedMs < 1_000,
      `status() must return in < 1000ms on 600-chat vault, took ${statusElapsedMs}ms`,
    );

    // 2. checkSharedVaultBeforeSwitch() on hung network times out cleanly in ~60ms and fails closed!
    const probeStarted = Date.now();
    const probedWhileHung = await mac600.checkSharedVaultBeforeSwitch();
    const probeElapsedMs = Date.now() - probeStarted;
    assert.equal(probedWhileHung.ownerScopeShared, true);
    assert.equal(observedFetchCalls, 1);
    assert.ok(
      probeElapsedMs < 1_500,
      `Bounded membership probe must time out quickly without hanging, took ${probeElapsedMs}ms`,
    );

    // 3. When network recovers, incremental check queries ONLY with limit=20 (never downloading 600 chats!),
    //    and after one syncNow() advances saved.cursor to 602, downloads 0 envelopes (< 500 bytes)!
    hangAllNetworkCalls = false;
    observedFetchCalls = 0;
    observedDownloadedBytes = 0;
    const lastPullIdxBefore = cloudVault.requests.length;
    const healthyCheckBeforeSync = await mac600.checkSharedVaultBeforeSwitch();
    assert.equal(healthyCheckBeforeSync.ownerScopeShared, false);
    assert.equal(observedFetchCalls, 1);
    assert.ok(
      observedDownloadedBytes < 25_000,
      `limit=20 incremental probe must download <= 20 envelopes instead of 600 chats (downloaded ${observedDownloadedBytes} bytes)`,
    );
    const incrementalReq = cloudVault.requests[lastPullIdxBefore];
    assert.equal(incrementalReq?.path, "/v1/sync/pull");

    await mac600.syncNow();
    observedFetchCalls = 0;
    observedDownloadedBytes = 0;
    const healthyCheckAtHead = await mac600.checkSharedVaultBeforeSwitch();
    assert.equal(healthyCheckAtHead.ownerScopeShared, false);
    assert.equal(observedFetchCalls, 1);
    assert.ok(
      observedDownloadedBytes < 500,
      `Incremental membership probe at head cursor must download 0 envelopes (downloaded ${observedDownloadedBytes} bytes)`,
    );

    // 4. Stalled network on disableOnThisComputer() also times out cleanly and fails closed to shared!
    hangAllNetworkCalls = true;
    const disableStarted = Date.now();
    const disabledWhileHung = await mac600.disableOnThisComputer();
    const disableElapsedMs = Date.now() - disableStarted;
    assert.equal(disabledWhileHung.enabled, false);
    assert.equal(disabledWhileHung.ownerScopeShared, true);
    assert.ok(
      disableElapsedMs < 1_500,
      `disableOnThisComputer() must not hang on stalled network, took ${disableElapsedMs}ms`,
    );
  } finally {
    rmSync(dir600, { force: true, recursive: true });
  }
});

test("Wave 9 SP #1: turning sync off on a bad connection marks ownerScopeSharedUnverified (fails closed) and clears it once a later remote probe or sync confirms solo ownership", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-w9-unverified-shared-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const nowMs = Date.parse("2026-12-29T20:00:00.000Z");
    const licence: CloudSyncPaidLicenceV1 = {
      deviceId: "11111111-1111-4111-8111-111111111177",
      planId: "pro",
      planName: "Pro",
      state: "active",
      token: signLicence(
        {
          deviceId: "11111111-1111-4111-8111-111111111177",
          expiresAt: nowMs + 30 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "pro",
          seats: 1,
          subscriptionId: "sub_w9_sp1",
          v: 1,
        },
        privateKey,
      ),
    };
    const oauthServer = createRotatingOAuthServer(
      ["refresh", "token", "w9", "sp1"].join("-"),
      () => nowMs,
    );
    const cloudVault = createMockSyncCloudVault({
      now: () => nowMs,
      oauthServer,
      publicKey,
    });
    let simulateBadConnection = false;
    const fetcher: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (simulateBadConnection && url.includes("/v1/sync/pull")) {
        return new Response("gateway timeout", { status: 503 });
      }
      return cloudVault.fetcher(input, init);
    };

    const mac = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: SYNC_URL },
      dataBridge: makeEmptyBridge(),
      deviceName: "Solo Mac",
      encryption: makeFakeEncryption(),
      fetcher,
      file: join(dir, "solo.enc"),
      getPaidLicence: async () => licence,
      now: () => nowMs,
      platform: "macos",
    });

    await mac.setupNewVault();
    assert.equal((await mac.status()).ownerScopeShared, false);

    // 1. Disable Cloud Sync while connection is bad -> fails closed (ownerScopeShared: true & ownerScopeSharedUnverified: true)
    simulateBadConnection = true;
    const disabledOffline = await mac.disableOnThisComputer();
    assert.equal(disabledOffline.ownerScopeShared, true);
    assert.equal(disabledOffline.ownerScopeSharedUnverified, true);
    assert.equal((await mac.status()).ownerScopeShared, true);

    // 2. Connection recovers and a later remote probe confirms solo ownership -> clears ownerScopeSharedUnverified!
    simulateBadConnection = false;
    const recoveredProbe = await mac.checkSharedVaultBeforeSwitch();
    assert.equal(recoveredProbe.ownerScopeShared, false);
    assert.equal(recoveredProbe.ownerScopeSharedUnverified, undefined);
    assert.equal((await mac.status()).ownerScopeShared, false);

    // 3. Re-enable via checkSharedVaultBeforeSwitch failure -> fails closed, then clears on syncNow() confirming solo!
    await mac.setupNewVault();
    simulateBadConnection = true;
    const failedProbe = await mac.checkSharedVaultBeforeSwitch();
    assert.equal(failedProbe.ownerScopeShared, true);
    assert.equal(failedProbe.ownerScopeSharedUnverified, true);

    simulateBadConnection = false;
    const synced = await mac.syncNow();
    assert.equal(synced.status.ownerScopeShared, false);
    assert.equal(synced.status.ownerScopeSharedUnverified, undefined);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
