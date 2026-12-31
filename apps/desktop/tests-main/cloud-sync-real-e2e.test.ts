import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  decryptSyncRecord,
  deriveSyncKeys,
  encryptSyncRecord,
  generateSyncRecoveryKey,
  type EncryptedSyncEnvelopeV1,
} from "@teyrin/cloud-sync";
import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { signLicence, verifyLicence } from "@teyrin/licensing";

import {
  classifyBackupSnapshotKind,
  CloudSyncRuntime,
  planAutomaticBackupPruning,
  type CloudSyncDataBridgeV1,
  type CloudSyncDeletionLicenceV1,
  type CloudSyncPaidLicenceV1,
  type CloudSyncProjectRecordV1,
  type CloudSyncSkillRecordV1,
} from "../src/main/cloud-sync-runtime.js";
import { CloudSyncWatchV1 } from "../src/main/cloud-sync-watch.js";
import { canonicalSyncMemoryId } from "../src/main/founder-runtime-executions.js";
import { FounderDesktopRuntime } from "../src/main/founder-runtime.js";

/**
 * Real two-computer end-to-end Cloud Sync integration suite covering ALL 8
 * Cloud Sync findings from the 0.10.17 independent review:
 *   - Uses TWO (and three) real `FounderDesktopRuntime` instances backed by
 *     real encrypted `LocalStateStore` + `FounderStateRepository` SQLite stores.
 *   - Uses the real `services/sync` (`D1SyncStorageV1` + `createSyncHandler` +
 *     `services/sync/schema.sql`) on `node:sqlite` whenever present in the
 *     monorepo, with an identical SQLite protocol fallback for public checkouts.
 */

interface LocalProjectEntry {
  archived: boolean;
  id: string;
  instructions: string;
  name: string;
  updatedAt: string;
}

interface RealComputerFixture {
  readonly addChatMessage: (
    conversationId: string,
    msg: {
      readonly content: string;
      readonly role: "assistant" | "user";
      readonly sensitivity?:
        "confidential" | "internal" | "public" | "restricted";
      readonly sourceTrust?: "external" | "user" | "verified";
    },
    options?: {
      readonly projectId?: string | null;
      readonly routeId?: "auto" | "auto:local";
      readonly title?: string;
    },
  ) => void;
  readonly close: () => void;
  readonly createProject: (name: string, instructions?: string) => string;
  readonly deviceId: string;
  readonly projects: Map<string, LocalProjectEntry>;
  readonly runtime: FounderDesktopRuntime;
  readonly sync: CloudSyncRuntime;
  setAnswering: (answering: boolean) => void;
  setExpired: (expired: boolean) => void;
}

function makeEncryption() {
  return {
    decryptString: (buffer: Buffer) => buffer.toString("utf8"),
    encryptString: (plainText: string) => Buffer.from(plainText, "utf8"),
    isEncryptionAvailable: () => true,
  };
}

function makeSession(deviceId: string): AuthenticatedControlPlaneSessionV2 {
  return {
    authenticatedAt: "2026-12-27T08:00:00.000Z",
    capabilities: ["chat.stream", "provider.configure"],
    contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
    deviceId,
    expiresAt: "2099-12-27T08:00:00.000Z",
    processInstanceId: `proc_${deviceId}`,
    scope: {
      tenantId: "tenant_sync_real",
      userId: "user_sync_real",
      workspaceId: "ws_sync_real",
    },
    sessionId: `sess_${deviceId}`,
    transport: "electron-ipc",
  };
}

async function createRealSyncServer(options: {
  readonly getNow: () => number;
  readonly publicKey: KeyObject;
}): Promise<{
  readonly close: () => void;
  readonly countRows: (table: string) => number;
  readonly fetcher: typeof fetch;
  readonly hasLocalSyncService: boolean;
  readonly usedRealService: boolean;
}> {
  const candidateRoots = [
    resolve(process.cwd()),
    resolve(process.cwd(), "../.."),
    resolve(__dirname, "../../../.."),
  ];
  const repoRoot =
    candidateRoots.find((r) =>
      existsSync(join(r, "services/sync/dist/index.js")),
    ) ?? candidateRoots[0]!;
  const syncDistPath = join(repoRoot, "services/sync/dist/index.js");
  const schemaPath = join(repoRoot, "services/sync/schema.sql");

  if (existsSync(syncDistPath) && existsSync(schemaPath)) {
    const db = new DatabaseSync(":memory:");
    db.exec(readFileSync(schemaPath, "utf8"));
    const d1 = {
      prepare(sql: string) {
        let bound: (number | string | null)[] = [];
        const stmt = {
          bind(...values: (number | string | null)[]) {
            bound = [...values];
            return stmt;
          },
          async all<T>() {
            return { results: db.prepare(sql).all(...bound) as T[] };
          },
          async first<T>() {
            return (db.prepare(sql).get(...bound) as T | undefined) ?? null;
          },
          async run() {
            const info = db.prepare(sql).run(...bound);
            return { meta: { changes: Number(info.changes ?? 0) } };
          },
        };
        return stmt;
      },
    };
    const syncMod = (await import(pathToFileURL(syncDistPath).href)) as {
      createSyncHandler: (opts: {
        licencePublicKey: ReturnType<typeof generateKeyPairSync>["publicKey"];
        now: () => number;
        storage: unknown;
      }) => { fetch(req: Request): Promise<Response> };
      D1SyncStorageV1: new (db: unknown) => unknown;
    };
    const storage = new syncMod.D1SyncStorageV1(d1);
    const handler = syncMod.createSyncHandler({
      licencePublicKey: options.publicKey,
      now: options.getNow,
      storage,
    });
    return {
      close: () => db.close(),
      countRows: (table: string) =>
        (
          db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as {
            cnt: number;
          }
        ).cnt,
      fetcher: async (input, init) =>
        handler.fetch(new Request(String(input), init)),
      hasLocalSyncService: true,
      usedRealService: true,
    };
  }

  // Fallback SQLite sync server for public Apache-2.0 checkouts where private `services/sync` is excluded.
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE sync_devices (subscription_id TEXT NOT NULL, device_id TEXT NOT NULL, device_name TEXT NOT NULL, platform TEXT NOT NULL, last_seen_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (subscription_id, device_id));
    CREATE TABLE sync_envelopes (seq INTEGER PRIMARY KEY AUTOINCREMENT, subscription_id TEXT NOT NULL, namespace_id TEXT NOT NULL, record_id TEXT NOT NULL, record_kind TEXT NOT NULL, revision INTEGER NOT NULL, device_id TEXT NOT NULL, envelope_json TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (subscription_id, namespace_id, record_id, revision, device_id));
    CREATE TABLE sync_snapshots (snapshot_id TEXT PRIMARY KEY, subscription_id TEXT NOT NULL, namespace_id TEXT NOT NULL, label TEXT NOT NULL, snapshot_kind TEXT, record_count INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'complete', created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
    CREATE TABLE sync_snapshot_chunks (snapshot_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, chunk_json TEXT NOT NULL, PRIMARY KEY (snapshot_id, chunk_index));
  `);

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const token = (headers.get("Authorization") ?? "").replace(
      /^Bearer\s+/u,
      "",
    );
    const licence = verifyLicence(token, options.publicKey);
    if (!licence)
      return Response.json({ error: "invalid_licence" }, { status: 401 });
    const isDeleteAll =
      init?.method === "DELETE" && url.pathname === "/v1/sync/data";
    if (!isDeleteAll && licence.expiresAt <= options.getNow()) {
      return Response.json({ error: "licence_expired" }, { status: 401 });
    }
    if (isDeleteAll) {
      db.prepare("DELETE FROM sync_envelopes WHERE subscription_id = ?").run(
        licence.subscriptionId,
      );
      db.prepare(
        "DELETE FROM sync_snapshot_chunks WHERE snapshot_id IN (SELECT snapshot_id FROM sync_snapshots WHERE subscription_id = ?)",
      ).run(licence.subscriptionId);
      db.prepare("DELETE FROM sync_snapshots WHERE subscription_id = ?").run(
        licence.subscriptionId,
      );
      db.prepare("DELETE FROM sync_devices WHERE subscription_id = ?").run(
        licence.subscriptionId,
      );
      return Response.json({ deleted: true, ok: true });
    }
    db.prepare(
      `INSERT INTO sync_devices (subscription_id, device_id, device_name, platform, last_seen_at, revoked)
       VALUES (?, ?, ?, ?, ?, 0)
       ON CONFLICT (subscription_id, device_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
    ).run(
      licence.subscriptionId,
      licence.deviceId,
      headers.get("X-Teyrin-Device-Name") ?? "Computer",
      headers.get("X-Teyrin-Platform") ?? "macos",
      new Date(options.getNow()).toISOString(),
    );

    if (init?.method === "POST" && url.pathname === "/v1/sync/push") {
      const body = JSON.parse(String(init.body)) as {
        envelopes: {
          id: string;
          kind: string;
          revision: number;
          updatedAt: string;
        }[];
        namespaceId: string;
      };
      let accepted = 0;
      for (const env of body.envelopes) {
        const res = db
          .prepare(
            `INSERT OR IGNORE INTO sync_envelopes (subscription_id, namespace_id, record_id, record_kind, revision, device_id, envelope_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            licence.subscriptionId,
            body.namespaceId,
            env.id,
            env.kind,
            env.revision,
            licence.deviceId,
            JSON.stringify(env),
            env.updatedAt,
          );
        if (Number(res.changes ?? 0) > 0) {
          accepted += 1;
          db.prepare(
            "DELETE FROM sync_envelopes WHERE subscription_id = ? AND namespace_id = ? AND record_id = ? AND device_id = ? AND revision < ?",
          ).run(
            licence.subscriptionId,
            body.namespaceId,
            env.id,
            licence.deviceId,
            env.revision,
          );
        }
      }
      const maxRow = db
        .prepare(
          "SELECT COALESCE(MAX(seq), 0) AS m FROM sync_envelopes WHERE subscription_id = ? AND namespace_id = ?",
        )
        .get(licence.subscriptionId, body.namespaceId) as { m: number };
      return Response.json({ accepted, cursor: maxRow.m });
    }

    if (init?.method === "GET" && url.pathname === "/v1/sync/pull") {
      const ns = url.searchParams.get("namespaceId") ?? "";
      const cursor = Number(url.searchParams.get("cursor") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "200");
      const rows = db
        .prepare(
          "SELECT seq, envelope_json FROM sync_envelopes WHERE subscription_id = ? AND namespace_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
        )
        .all(licence.subscriptionId, ns, cursor, limit) as {
        envelope_json: string;
        seq: number;
      }[];
      return Response.json({
        envelopes: rows.map((r) => JSON.parse(r.envelope_json)),
        nextCursor: rows.at(-1)?.seq ?? cursor,
      });
    }

    if (
      init?.method === "POST" &&
      url.pathname === "/v1/sync/snapshots/start"
    ) {
      const body = JSON.parse(String(init.body)) as {
        kind?: "automatic" | "manual";
        label: string;
        namespaceId: string;
      };
      const snapshotId = `snap_${randomUUID()}`;
      const createdAt = new Date(options.getNow()).toISOString();
      const retentionDays =
        licence.plan === "pro" || licence.plan === "business" ? 365 : 30;
      const expiresAt = new Date(
        options.getNow() + retentionDays * 86_400_000,
      ).toISOString();
      db.prepare(
        "INSERT INTO sync_snapshots (snapshot_id, subscription_id, namespace_id, label, snapshot_kind, record_count, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 0, 'pending', ?, ?)",
      ).run(
        snapshotId,
        licence.subscriptionId,
        body.namespaceId,
        body.label,
        body.kind ?? null,
        createdAt,
        expiresAt,
      );
      return Response.json(
        { createdAt, expiresAt, snapshotId },
        { status: 201 },
      );
    }

    const chunkMatch = /^\/v1\/sync\/snapshots\/([^/]+)\/chunk$/u.exec(
      url.pathname,
    );
    if (init?.method === "POST" && chunkMatch?.[1]) {
      const body = JSON.parse(String(init.body)) as {
        chunkIndex: number;
        envelopes: unknown[];
      };
      db.prepare(
        "INSERT OR REPLACE INTO sync_snapshot_chunks (snapshot_id, chunk_index, chunk_json) VALUES (?, ?, ?)",
      ).run(chunkMatch[1], body.chunkIndex, JSON.stringify(body.envelopes));
      return Response.json({ accepted: body.envelopes.length, ok: true });
    }

    const commitMatch = /^\/v1\/sync\/snapshots\/([^/]+)\/commit$/u.exec(
      url.pathname,
    );
    if (init?.method === "POST" && commitMatch?.[1]) {
      const body = JSON.parse(String(init.body)) as { recordCount: number };
      db.prepare(
        "UPDATE sync_snapshots SET status = 'complete', record_count = ? WHERE snapshot_id = ?",
      ).run(body.recordCount, commitMatch[1]);
      const row = db
        .prepare("SELECT * FROM sync_snapshots WHERE snapshot_id = ?")
        .get(commitMatch[1]) as {
        created_at: string;
        expires_at: string;
        label: string;
        record_count: number;
        snapshot_id: string;
        snapshot_kind?: string | null;
      };
      return Response.json(
        {
          createdAt: row.created_at,
          expiresAt: row.expires_at,
          ...(row.snapshot_kind === "automatic" ||
          row.snapshot_kind === "manual"
            ? { kind: row.snapshot_kind }
            : {}),
          label: row.label,
          recordCount: row.record_count,
          snapshotId: row.snapshot_id,
        },
        { status: 201 },
      );
    }

    if (init?.method === "POST" && url.pathname === "/v1/sync/snapshots") {
      const body = JSON.parse(String(init.body)) as {
        envelopes: unknown[];
        kind?: "automatic" | "manual";
        label: string;
        namespaceId: string;
        recordCount?: number;
      };
      const snapshotId = `snap_${randomUUID()}`;
      const createdAt = new Date(options.getNow()).toISOString();
      const retentionDays =
        licence.plan === "pro" || licence.plan === "business" ? 365 : 30;
      const expiresAt = new Date(
        options.getNow() + retentionDays * 86_400_000,
      ).toISOString();
      const count = body.recordCount ?? body.envelopes.length;
      db.prepare(
        "INSERT INTO sync_snapshots (snapshot_id, subscription_id, namespace_id, label, snapshot_kind, record_count, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'complete', ?, ?)",
      ).run(
        snapshotId,
        licence.subscriptionId,
        body.namespaceId,
        body.label,
        body.kind ?? null,
        count,
        createdAt,
        expiresAt,
      );
      db.prepare(
        "INSERT INTO sync_snapshot_chunks (snapshot_id, chunk_index, chunk_json) VALUES (?, 0, ?)",
      ).run(snapshotId, JSON.stringify(body.envelopes));
      return Response.json(
        {
          createdAt,
          expiresAt,
          ...(body.kind === "automatic" || body.kind === "manual"
            ? { kind: body.kind }
            : {}),
          label: body.label,
          recordCount: count,
          snapshotId,
        },
        { status: 201 },
      );
    }

    if (init?.method === "GET" && url.pathname === "/v1/sync/snapshots") {
      const ns = url.searchParams.get("namespaceId") ?? "";
      const nowIso = new Date(options.getNow()).toISOString();
      const rows = db
        .prepare(
          "SELECT * FROM sync_snapshots WHERE subscription_id = ? AND namespace_id = ? AND status = 'complete' AND expires_at > ? ORDER BY created_at DESC",
        )
        .all(licence.subscriptionId, ns, nowIso) as {
        created_at: string;
        expires_at: string;
        label: string;
        record_count: number;
        snapshot_id: string;
        snapshot_kind?: string | null;
      }[];
      return Response.json({
        snapshots: rows.map((r) => ({
          createdAt: r.created_at,
          expiresAt: r.expires_at,
          ...(r.snapshot_kind === "automatic" || r.snapshot_kind === "manual"
            ? { kind: r.snapshot_kind }
            : {}),
          label: r.label,
          recordCount: r.record_count,
          snapshotId: r.snapshot_id,
        })),
      });
    }

    const snapMatch = /^\/v1\/sync\/snapshots\/([^/]+)$/u.exec(url.pathname);
    if (init?.method === "GET" && snapMatch?.[1]) {
      const idx = Number(url.searchParams.get("chunkIndex") ?? "0");
      const chunk = db
        .prepare(
          "SELECT chunk_json FROM sync_snapshot_chunks WHERE snapshot_id = ? AND chunk_index = ?",
        )
        .get(snapMatch[1], idx) as { chunk_json: string } | undefined;
      if (!chunk) return Response.json({ error: "not_found" }, { status: 404 });
      const next = db
        .prepare(
          "SELECT 1 FROM sync_snapshot_chunks WHERE snapshot_id = ? AND chunk_index = ?",
        )
        .get(snapMatch[1], idx + 1);
      return Response.json({
        envelopes: JSON.parse(chunk.chunk_json),
        hasMore: Boolean(next),
      });
    }

    if (init?.method === "DELETE" && snapMatch?.[1]) {
      db.prepare("DELETE FROM sync_snapshot_chunks WHERE snapshot_id = ?").run(
        snapMatch[1],
      );
      db.prepare("DELETE FROM sync_snapshots WHERE snapshot_id = ?").run(
        snapMatch[1],
      );
      return Response.json({ deleted: true, ok: true });
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  };

  return {
    close: () => db.close(),
    countRows: (table: string) =>
      (
        db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as {
          cnt: number;
        }
      ).cnt,
    fetcher,
    hasLocalSyncService: existsSync(schemaPath),
    usedRealService: false,
  };
}

async function createRealComputer(options: {
  readonly baseDir: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly fetcher: typeof fetch;
  readonly getNow: () => number;
  readonly plan?: "cloud_sync" | "pro";
  readonly platform: "macos" | "windows";
  readonly privateKey: KeyObject;
}): Promise<RealComputerFixture> {
  const dir = join(options.baseDir, options.deviceName.replace(/\s+/gu, "_"));
  const owned = new Map<string, unknown>();
  const runtime = await FounderDesktopRuntime.create(
    dir,
    makeSession(options.deviceId),
    {
      load: <T>(resource: string) => owned.get(resource) as T | undefined,
      save: <T>(resource: string, payload: T) =>
        void owned.set(resource, payload),
    },
    1,
    undefined,
    {
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: makeEncryption(),
    },
  );
  const projects = new Map<string, LocalProjectEntry>();
  const skills = new Map<string, CloudSyncSkillRecordV1>();
  let answering = false;
  let expired = false;

  const plan = options.plan ?? "cloud_sync";
  const makeToken = (valid: boolean) => {
    const now = options.getNow();
    return signLicence(
      {
        deviceId: options.deviceId,
        expiresAt: valid ? now + 30 * 86_400_000 : now - 5 * 86_400_000,
        issuedAt: now - 40 * 86_400_000,
        paidThrough: valid ? now + 30 * 86_400_000 : now - 10 * 86_400_000,
        plan,
        seats: 1,
        subscriptionId: "sub_real_e2e_owner",
        v: 1,
      },
      options.privateKey,
    );
  };

  const dataBridge: CloudSyncDataBridgeV1 = {
    applyConversation(record, applyOpts) {
      return runtime.applyCloudSyncConversation(record, applyOpts);
    },
    applyMemory(record, applyOpts) {
      return runtime.applyCloudSyncMemory(record, applyOpts);
    },
    applyProject(record: CloudSyncProjectRecordV1) {
      const existing = [...projects.values()].find(
        (p) =>
          p.id === record.id ||
          p.name.trim().toLowerCase() === record.name.trim().toLowerCase(),
      );
      if (existing) {
        const changed = existing.instructions !== record.instructions;
        if (changed) {
          existing.instructions = record.instructions;
          existing.updatedAt = record.updatedAt;
        }
        return { changed, localProjectId: existing.id };
      }
      const localId = `proj_${options.deviceName.slice(0, 3).toLowerCase()}_${randomUUID().slice(0, 8)}`;
      projects.set(localId, {
        archived: record.archived,
        id: localId,
        instructions: record.instructions,
        name: record.name,
        updatedAt: record.updatedAt,
      });
      return { changed: true, localProjectId: localId };
    },
    async applySkill(record) {
      const existing = skills.get(record.name);
      if (existing && existing.body === record.body) return { changed: false };
      skills.set(record.name, record);
      return { changed: true };
    },
    applyProviderKey(record, opts) {
      return runtime.applyCloudSyncProviderKey(record, opts);
    },
    exportConversations(projectIds) {
      return runtime.exportCloudSyncConversations(projectIds);
    },
    exportMemories() {
      return runtime.exportCloudSyncMemories();
    },
    exportProviderKeys() {
      return runtime.exportCloudSyncProviderKeys();
    },
    exportProjects() {
      return [...projects.values()].map((p) => ({
        archived: p.archived,
        id: p.id,
        instructions: p.instructions,
        name: p.name,
        updatedAt: p.updatedAt,
      }));
    },
    async exportSkills() {
      return [...skills.values()];
    },
    conversationProjects: () => runtime.conversationProjects(),
    moveConversation(id, projectId) {
      if (answering) throw new Error("Wait for the active reply to finish.");
      runtime.moveConversationToProject(id, projectId, {
        validProjectIds: [...projects.keys()],
      });
    },
  };

  const sync = await CloudSyncRuntime.create({
    channel: { schemaVersion: 1, serviceUrl: "https://sync.teyrin.app" },
    dataBridge,
    deviceName: options.deviceName,
    encryption: makeEncryption(),
    fetcher: options.fetcher,
    file: join(dir, "cloud-sync.enc"),
    getDeletionLicence: async (): Promise<CloudSyncDeletionLicenceV1> => ({
      deviceId: options.deviceId,
      token: makeToken(!expired),
    }),
    getPaidLicence: async (): Promise<CloudSyncPaidLicenceV1 | undefined> =>
      expired
        ? undefined
        : {
            deviceId: options.deviceId,
            planId: plan,
            planName: plan === "pro" ? "Teyrin Pro" : "Cloud Sync",
            state: "active",
            token: makeToken(true),
          },
    now: options.getNow,
    platform: options.platform,
  });

  const addChatMessage: RealComputerFixture["addChatMessage"] = (
    conversationId,
    msg,
    opts,
  ) => {
    const projectId = opts?.projectId ?? null;
    if (msg.role === "user") {
      const exec = runtime.prepareChatExecution({
        conversationId,
        projectId,
        prompt: msg.content,
        routeId: opts?.routeId ?? "auto",
        ...(msg.sensitivity === "confidential" ||
        msg.sensitivity === "restricted"
          ? { sensitivity: msg.sensitivity }
          : {}),
      });
      runtime.settleChatExecution(exec, "failed", "test_seed_user_only");
    } else {
      // Append an assistant reply using the real cloud-sync continuation path (preserving sensitivity & sourceTrust).
      const existing = runtime
        .exportCloudSyncConversations([...projects.keys()])
        .conversations.find((c) => c.id === conversationId);
      const nextMessages = [
        ...(existing?.messages ?? []),
        {
          content: msg.content,
          role: "assistant" as const,
          sensitivity: msg.sensitivity ?? "internal",
          sourceTrust: msg.sourceTrust ?? "verified",
        },
      ];
      runtime.applyCloudSyncConversation({
        archived: existing?.archived ?? false,
        id: conversationId,
        messages: nextMessages,
        metadataUpdatedAt:
          existing?.metadataUpdatedAt ??
          new Date(options.getNow()).toISOString(),
        pinned: existing?.pinned ?? false,
        projectId,
        title: opts?.title ?? existing?.title ?? "Chat",
        updatedAt: new Date(options.getNow()).toISOString(),
      });
    }
    if (opts?.title) {
      runtime.renameConversation(conversationId, opts.title, { projectId });
    }
  };

  return {
    addChatMessage,
    close: () => runtime.close(),
    createProject(name, instructions = "") {
      const localId = `proj_${options.deviceName.slice(0, 3).toLowerCase()}_${randomUUID().slice(0, 8)}`;
      projects.set(localId, {
        archived: false,
        id: localId,
        instructions,
        name,
        updatedAt: new Date(options.getNow()).toISOString(),
      });
      return localId;
    },
    deviceId: options.deviceId,
    projects,
    runtime,
    setAnswering(v: boolean) {
      answering = v;
    },
    setExpired(v: boolean) {
      expired = v;
    },
    sync,
  };
}

test("Real two-FounderDesktopRuntime + SQLite D1 Cloud Sync E2E: verifies Findings #1 through #7", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-real-sync-e2e-"));
  let nowMs = Date.parse("2026-12-27T10:00:00.000Z");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const server = await createRealSyncServer({
    getNow: () => nowMs,
    publicKey,
  });

  // Intercept hook for Finding #5 (mid-sync concurrent PC upload)
  let onMacAfterPull: (() => Promise<void>) | undefined;
  const macFetcher: typeof fetch = async (input, init) => {
    const res = await server.fetcher(input, init);
    if (
      onMacAfterPull &&
      String(input).includes("/v1/sync/pull") &&
      init?.method === "GET"
    ) {
      const hook = onMacAfterPull;
      onMacAfterPull = undefined;
      await hook();
    }
    return res;
  };

  const mac = await createRealComputer({
    baseDir: dir,
    deviceId: "11111111-1111-4111-8111-111111111111",
    deviceName: "Office Mac",
    fetcher: macFetcher,
    getNow: () => nowMs,
    platform: "macos",
    privateKey,
  });
  const pc = await createRealComputer({
    baseDir: dir,
    deviceId: "22222222-2222-4222-8222-222222222222",
    deviceName: "Home PC",
    fetcher: server.fetcher,
    getNow: () => nowMs,
    platform: "windows",
    privateKey,
  });

  try {
    assert.equal(
      server.usedRealService || !server.hasLocalSyncService,
      true,
      "Expected test to exercise the real D1SyncStorageV1 + createSyncHandler when services/sync is present",
    );
    // -------------------------------------------------------------------------
    // FINDING #1: Local-only chats never leave the computer; confidential & external sourceTrust preserved!
    // -------------------------------------------------------------------------
    mac.addChatMessage(
      "conv_local_only",
      {
        content: "Private local-only salary review that must NEVER upload",
        role: "user",
        sensitivity: "restricted",
      },
      { routeId: "auto:local", title: "Local only salary review" },
    );
    mac.addChatMessage(
      "conv_confidential",
      {
        content: "Confidential client bid figures for Project North",
        role: "user",
        sensitivity: "confidential",
      },
      { title: "Confidential bid" },
    );
    mac.addChatMessage("conv_confidential", {
      content: "Web excerpt summarised from supplier page",
      role: "assistant",
      sensitivity: "confidential",
      sourceTrust: "external",
    });

    // FINDING #3 (project setup): Both computers ALREADY have a project with the SAME name ("Client Work")!
    const macProjId = mac.createProject("Client Work", "Quote in GBP.");
    pc.createProject("Client Work", "Quote in GBP.");

    const setup = await mac.sync.setupNewVault();
    assert.equal(setup.status.localCounts.localOnlyExcluded, 1);

    // -------------------------------------------------------------------------
    // FINDING #6: Mistyped recovery key & wrong-vault key are refused with ZERO uploads!
    // -------------------------------------------------------------------------
    const envelopesBeforeTypo = server.countRows("sync_envelopes");
    const flipped = setup.recoveryKey.endsWith("0") ? "1" : "0";
    const mistyped = `${setup.recoveryKey.slice(0, -1)}${flipped}`;
    await assert.rejects(
      () => pc.sync.connectExistingVault(mistyped),
      /typing mistake/iu,
    );
    assert.equal(server.countRows("sync_envelopes"), envelopesBeforeTypo);
    assert.equal((await pc.sync.status()).enabled, false);

    const unusedValidKey = generateSyncRecoveryKey();
    await assert.rejects(
      () => pc.sync.connectExistingVault(unusedValidKey),
      /No sync vault found/iu,
    );
    assert.equal(server.countRows("sync_envelopes"), envelopesBeforeTypo);
    assert.equal((await pc.sync.status()).enabled, false);

    // Now connect PC with the real key!
    await pc.sync.connectExistingVault(setup.recoveryKey);

    // Verify Finding #1 on PC:
    const pcExport = pc.runtime.exportCloudSyncConversations([
      ...pc.projects.keys(),
    ]);
    assert.equal(
      pcExport.conversations.some((c) => c.id === "conv_local_only"),
      false,
      "Local-only chat must NEVER arrive on PC",
    );
    const pcConf = pcExport.conversations.find(
      (c) => c.id === "conv_confidential",
    );
    assert.ok(pcConf, "Confidential chat should arrive on PC");
    assert.equal(
      pcConf.messages[0]?.sensitivity,
      "confidential",
      "Confidential sensitivity must never downgrade",
    );
    assert.equal(
      pcConf.messages[1]?.sourceTrust,
      "external",
      "External sourceTrust must never become user trust",
    );

    // Verify same-named projects produce ZERO idle upload loops!
    await mac.sync.syncNow();
    await pc.sync.syncNow();
    for (let i = 0; i < 4; i += 1) {
      const r1 = await mac.sync.syncNow();
      const r2 = await pc.sync.syncNow();
      assert.equal(
        r1.pushed,
        0,
        "Mac must have 0 idle uploads with same-named project",
      );
      assert.equal(
        r2.pushed,
        0,
        "PC must have 0 idle uploads with same-named project",
      );
    }

    // -------------------------------------------------------------------------
    // FINDING #3: One clash converges to EXACTLY 2 chats, 0 idle uploads over 20 rounds, 0 extra copies after 3 messages!
    // -------------------------------------------------------------------------
    mac.addChatMessage(
      "conv_clash",
      { content: "Initial shared prompt", role: "user" },
      { projectId: macProjId, title: "Shared plan" },
    );
    mac.addChatMessage(
      "conv_clash",
      { content: "Initial shared reply", role: "assistant" },
      { projectId: macProjId },
    );
    await mac.sync.syncNow();
    await pc.sync.syncNow();

    const pcProjId = [...pc.projects.values()].find(
      (p) => p.name === "Client Work",
    )!.id;
    // Offline divergent edits on Mac and PC!
    mac.addChatMessage(
      "conv_clash",
      { content: "Mac offline turn: confirm brick spec", role: "user" },
      { projectId: macProjId },
    );
    pc.addChatMessage(
      "conv_clash",
      { content: "PC offline turn: confirm roof spec", role: "user" },
      { projectId: pcProjId },
    );

    // PC syncs first, then Mac, then PC, then Mac to fully converge
    await pc.sync.syncNow();
    await mac.sync.syncNow();
    await pc.sync.syncNow();
    await mac.sync.syncNow();

    const clashChats = (comp: RealComputerFixture) =>
      comp.runtime
        .exportCloudSyncConversations([...comp.projects.keys()])
        .conversations.filter((c) => c.id.startsWith("conv_clash"));

    assert.equal(
      clashChats(mac).length,
      2,
      "Mac must converge to exactly 2 chats after one clash",
    );
    assert.equal(
      clashChats(pc).length,
      2,
      "PC must converge to exactly 2 chats after one clash",
    );
    assert.deepEqual(
      clashChats(mac)
        .find((c) => c.id === "conv_clash")
        ?.messages.map((m) => m.content),
      clashChats(pc)
        .find((c) => c.id === "conv_clash")
        ?.messages.map((m) => m.content),
      "Mac and PC must agree on the exact same primary branch",
    );

    // 20 idle sync rounds: ZERO uploads!
    for (let round = 0; round < 20; round += 1) {
      const mRes = await mac.sync.syncNow();
      const pRes = await pc.sync.syncNow();
      assert.equal(
        mRes.pushed,
        0,
        `Mac idle round ${round + 1} must push 0 items`,
      );
      assert.equal(
        pRes.pushed,
        0,
        `PC idle round ${round + 1} must push 0 items`,
      );
    }

    // 3 ordinary new messages on Mac: still EXACTLY 2 chats on both!
    for (let turn = 1; turn <= 3; turn += 1) {
      mac.addChatMessage(
        "conv_clash",
        { content: `Follow-up question ${turn}`, role: "user" },
        { projectId: macProjId },
      );
      await mac.sync.syncNow();
      await pc.sync.syncNow();
    }
    assert.equal(clashChats(mac).length, 2);
    assert.equal(clashChats(pc).length, 2);
    assert.ok(
      clashChats(pc)
        .find((c) => c.id === "conv_clash")!
        .messages.some((m) => m.content === "Follow-up question 3"),
    );

    // -------------------------------------------------------------------------
    // FINDING #4: Rename, pin, archive & delete sync in 1 sync and NEVER revert!
    // -------------------------------------------------------------------------
    mac.addChatMessage(
      "conv_meta_pin",
      { content: "Chat to rename and pin", role: "user" },
      { title: "Original title" },
    );
    mac.addChatMessage(
      "conv_meta_arch",
      { content: "Chat to archive", role: "user" },
      { title: "Will archive" },
    );
    mac.addChatMessage(
      "conv_meta_del",
      { content: "Chat to delete across computers", role: "user" },
      { title: "Will delete" },
    );
    await mac.sync.syncNow();
    await pc.sync.syncNow();

    nowMs += 5_000;
    mac.runtime.renameConversation("conv_meta_pin", "Renamed on Mac");
    mac.runtime.setConversationPinned("conv_meta_pin", true);
    mac.runtime.setConversationArchived("conv_meta_arch", true);
    mac.runtime.deleteConversation("conv_meta_del");

    await mac.sync.syncNow();
    await pc.sync.syncNow();

    const pcPinSummary = pc.runtime
      .getConversationSummaries(false)
      .find((s) => s.id === "conv_meta_pin");
    assert.equal(pcPinSummary?.title, "Renamed on Mac");
    assert.equal(pcPinSummary?.pinned, true);

    const pcArchExport = pc.runtime
      .exportCloudSyncConversations([...pc.projects.keys()])
      .conversations.find((c) => c.id === "conv_meta_arch");
    assert.equal(pcArchExport?.archived, true);
    assert.equal(
      pc.runtime
        .exportCloudSyncConversations([...pc.projects.keys()])
        .conversations.some((c) => c.id === "conv_meta_del"),
      false,
      "Deleted chat must be removed on PC in one sync",
    );

    // Multiple subsequent syncs must NEVER revert rename, pin or archive!
    for (let i = 0; i < 4; i += 1) {
      await mac.sync.syncNow();
      await pc.sync.syncNow();
    }
    const macPinAfter = mac.runtime
      .getConversationSummaries(false)
      .find((s) => s.id === "conv_meta_pin");
    const pcPinAfter = pc.runtime
      .getConversationSummaries(false)
      .find((s) => s.id === "conv_meta_pin");
    assert.equal(macPinAfter?.title, "Renamed on Mac");
    assert.equal(macPinAfter?.pinned, true);
    assert.equal(pcPinAfter?.title, "Renamed on Mac");
    assert.equal(pcPinAfter?.pinned, true);

    // -------------------------------------------------------------------------
    // FINDING #2: Deleting a chat on Mac + replying on PC never halts sync, AND backup restore brings it back!
    // -------------------------------------------------------------------------
    mac.addChatMessage(
      "conv_backup_delete",
      { content: "Important draft before accidental delete", role: "user" },
      { title: "Important draft" },
    );
    await mac.sync.syncNow();
    await pc.sync.syncNow();

    const backupBeforeDelete = await mac.sync.createBackup("Before delete");
    // Delete on Mac while PC replies AND starts a new chat before Mac pushes deletion
    mac.runtime.deleteConversation("conv_backup_delete");
    pc.addChatMessage("conv_backup_delete", {
      content: "PC reply to chat Mac already deleted",
      role: "user",
    });
    pc.addChatMessage(
      "conv_brand_new_pc",
      { content: "New chat that must still arrive on Mac", role: "user" },
      { title: "New PC chat" },
    );
    await pc.sync.syncNow();

    // Mac syncs: must NOT throw "Conversation was deleted", and MUST receive conv_brand_new_pc!
    await mac.sync.syncNow();
    const macConvIds = mac.runtime
      .exportCloudSyncConversations([...mac.projects.keys()])
      .conversations.map((c) => c.id);
    assert.ok(
      macConvIds.includes("conv_brand_new_pc"),
      "Sync must keep working for new chats even when another chat was deleted",
    );
    assert.equal(macConvIds.includes("conv_backup_delete"), false);

    // Restoring the backup brings the deleted chat back cleanly!
    const restored = await mac.sync.restoreBackup(
      backupBeforeDelete.snapshotId,
    );
    assert.ok(restored.restoredConversations >= 1);
    const macRestored = mac.runtime
      .exportCloudSyncConversations([...mac.projects.keys()])
      .conversations.find((c) => c.id === "conv_backup_delete");
    assert.ok(macRestored, "Backup restore must recover deleted chat");
    assert.equal(macRestored.messages.length, 1);
    assert.equal(
      macRestored.messages[0]?.content,
      "Important draft before accidental delete",
    );

    // -------------------------------------------------------------------------
    // FINDING #5: Concurrent PC upload landing between Mac's pull & push is NEVER missed!
    // -------------------------------------------------------------------------
    mac.addChatMessage(
      "conv_mac_concurrent",
      { content: "Mac concurrent message", role: "user" },
      { title: "Mac concurrent" },
    );
    onMacAfterPull = async () => {
      pc.addChatMessage(
        "conv_pc_mid_sync",
        {
          content: "PC uploaded right between Mac pull and push",
          role: "user",
        },
        { title: "PC mid-sync" },
      );
      await pc.sync.syncNow();
    };
    await mac.sync.syncNow();
    // Next sync on Mac MUST pull `conv_pc_mid_sync` (cursor did NOT skip past PC's upload)!
    await mac.sync.syncNow();
    assert.ok(
      mac.runtime
        .exportCloudSyncConversations([...mac.projects.keys()])
        .conversations.some((c) => c.id === "conv_pc_mid_sync"),
      "Chat uploaded mid-sync by PC must never be missed by Mac",
    );

    // -------------------------------------------------------------------------
    // FINDING #7: Delete all online cloud data works AFTER disabling sync AND AFTER plan expires!
    // -------------------------------------------------------------------------
    await mac.sync.disableOnThisComputer();
    mac.setExpired(true);
    const endedStatus = await mac.sync.status();
    assert.equal(endedStatus.hasPaidPlan, false);
    assert.equal(endedStatus.enabled, false);
    assert.equal(endedStatus.canDeleteCloudData, true);

    await mac.sync.deleteAllCloudData();
    assert.equal(server.countRows("sync_envelopes"), 0);
    assert.equal(server.countRows("sync_snapshots"), 0);
    assert.equal(server.countRows("sync_snapshot_chunks"), 0);
    assert.equal(server.countRows("sync_devices"), 0);
  } finally {
    mac.close();
    pc.close();
    server.close();
    rmSync(dir, { force: true, maxRetries: 5, recursive: true });
  }
});

test("Real SQLite D1 Cloud Sync E2E (Finding #8): automatic daily backups + 300 long chats + 350 KB single chat back up and restore in full on a clean computer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-real-sync-300-"));
  let nowMs = Date.parse("2026-12-27T11:00:00.000Z");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const server = await createRealSyncServer({
    getNow: () => nowMs,
    publicKey,
  });

  const mac = await createRealComputer({
    baseDir: dir,
    deviceId: "33333333-3333-4333-8333-333333333333",
    deviceName: "Heavy Mac",
    fetcher: server.fetcher,
    getNow: () => nowMs,
    platform: "macos",
    privateKey,
  });
  const cleanPc = await createRealComputer({
    baseDir: dir,
    deviceId: "44444444-4444-4444-8444-444444444444",
    deviceName: "Clean PC",
    fetcher: server.fetcher,
    getNow: () => nowMs,
    platform: "windows",
    privateKey,
  });

  try {
    // Seed 300 substantial chats (~20 KB each = ~6 MB) + 1 huge 350 KB single chat!
    const filler = "Project specification and meeting notes summary. ".repeat(
      200,
    ); // ~9.8 KB per message
    for (let i = 0; i < 300; i += 1) {
      const id = `conv_long_${String(i).padStart(3, "0")}`;
      mac.runtime.applyCloudSyncConversation({
        archived: false,
        id,
        messages: [
          { content: `Chat ${i} question: ${filler}`, role: "user" },
          { content: `Chat ${i} answer: ${filler}`, role: "assistant" },
        ],
        metadataUpdatedAt: new Date(nowMs).toISOString(),
        pinned: false,
        projectId: null,
        title: `Long chat #${i}`,
        updatedAt: new Date(nowMs).toISOString(),
      });
    }
    // 1 single chat > 350 KB (10 messages x 36 KB)
    const hugeMessages = Array.from({ length: 10 }, (_, idx) => ({
      content: `Mega chat turn ${idx}: ` + "M".repeat(36_000),
      role: (idx % 2 === 0 ? "user" : "assistant") as "assistant" | "user",
    }));
    mac.runtime.applyCloudSyncConversation({
      archived: false,
      id: "conv_mega_350kb",
      messages: hugeMessages,
      metadataUpdatedAt: new Date(nowMs).toISOString(),
      pinned: true,
      projectId: null,
      title: "Huge 350 KB chat",
      updatedAt: new Date(nowMs).toISOString(),
    });

    // Setup triggers initial sync + first automatic daily backup (multi-part chunked upload!).
    const setup = await mac.sync.setupNewVault();
    assert.equal(setup.syncResult.skipped.length, 0);
    assert.ok(
      setup.status.lastAutoBackupAt,
      "Automatic daily backup must run automatically",
    );

    const snapsDay1 = await mac.sync.listBackups();
    assert.equal(snapsDay1.length, 1);
    assert.ok(snapsDay1[0]!.label.startsWith("Automatic daily backup"));
    assert.equal(snapsDay1[0]!.recordCount, 301);

    // 1 hour later: should NOT create a duplicate daily backup.
    nowMs += 60 * 60 * 1_000;
    await mac.sync.syncNow();
    assert.equal((await mac.sync.listBackups()).length, 1);

    // +25 hours later: MUST create the next day's automatic backup!
    nowMs += 25 * 60 * 60 * 1_000;
    await mac.sync.syncNow();
    assert.equal((await mac.sync.listBackups()).length, 2);

    // Clean computer connects and restores the 301-chat multi-MB backup in full!
    const backupToRestore = snapsDay1[0]!;
    await cleanPc.sync.connectExistingVault(setup.recoveryKey);
    const restoreRes = await cleanPc.sync.restoreBackup(
      backupToRestore.snapshotId,
    );
    assert.ok(restoreRes.restoredConversations >= 0);

    const cleanChats = cleanPc.runtime.exportCloudSyncConversations([
      ...cleanPc.projects.keys(),
    ]).conversations;
    assert.equal(
      cleanChats.length,
      301,
      "All 300 long chats + the 350 KB mega chat must be restored in full",
    );
    const megaRestored = cleanChats.find((c) => c.id === "conv_mega_350kb");
    assert.ok(megaRestored);
    assert.equal(megaRestored.messages.length, 10);
    assert.equal(megaRestored.messages[9]?.content, hugeMessages[9]?.content);
  } finally {
    mac.close();
    cleanPc.close();
    server.close();
    rmSync(dir, { force: true, maxRetries: 5, recursive: true });
  }
});

test("Product review P0 #1: 400-day Pro GFS backup retention, commit-before-prune on failed day-30 upload, manual slot separation, and oldest restore verification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-pro-400d-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const DAY_MS = 24 * 60 * 60 * 1_000;
  let nowMs = Date.parse("2026-01-01T12:00:00.000Z");
  let failSnapshotUploads = false;

  const baseServer = await createRealSyncServer({
    getNow: () => nowMs,
    publicKey,
  });
  const wrappedFetcher: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    if (
      failSnapshotUploads &&
      method === "POST" &&
      rawUrl.includes("/v1/sync/snapshots")
    ) {
      return Response.json({ error: "temporary_outage" }, { status: 503 });
    }
    return baseServer.fetcher(input, init);
  };

  const mac = await createRealComputer({
    baseDir: dir,
    deviceId: "55555555-5555-4555-8555-555555555555",
    deviceName: "Pro Mac",
    fetcher: wrappedFetcher,
    getNow: () => nowMs,
    plan: "pro",
    platform: "macos",
    privateKey,
  });
  const pc = await createRealComputer({
    baseDir: dir,
    deviceId: "66666666-6666-4666-8666-666666666666",
    deviceName: "Pro PC",
    fetcher: wrappedFetcher,
    getNow: () => nowMs,
    plan: "pro",
    platform: "windows",
    privateKey,
  });
  const restorePc = await createRealComputer({
    baseDir: dir,
    deviceId: "77777777-7777-4777-8777-777777777777",
    deviceName: "Restore PC",
    fetcher: wrappedFetcher,
    getNow: () => nowMs,
    plan: "pro",
    platform: "windows",
    privateKey,
  });

  try {
    // Day 1: seed unique Day-1 marker chat & set up Pro vault
    mac.addChatMessage("conv_day1", {
      content: "DAY_ONE_ANCHOR_PRO_VAULT",
      role: "user",
    });
    const setup = await mac.sync.setupNewVault();
    await pc.sync.connectExistingVault(setup.recoveryKey);

    const day1Snaps = await mac.sync.listBackups();
    assert.equal(day1Snaps.length, 1);
    const day1SnapshotId = day1Snaps[0]!.snapshotId;

    // Create manual snapshots early on — including a manual backup whose label starts
    // with "Automatic daily backup" (Review 0.10.19 P1: must stay manual and protected!).
    const manual1 = await mac.sync.createBackup("Before travel");
    assert.equal(manual1.kind, "manual");
    let manualPrefixedId = "";
    let countBeforeDay30Failure = 0;

    // Simulate Days 2..400 with two computers, offline gaps, renamed manual snapshots, and failed Day-30 upload!
    for (let day = 2; day <= 400; day += 1) {
      nowMs += DAY_MS;

      // Offline gap on Days 70..74 (neither computer syncs)
      if (day >= 70 && day <= 74) continue;

      if (day === 9) {
        // Add a unique Day-9 chat marker, create a manual backup named with the
        // automatic prefix BEFORE syncing Day 9, and prove it is stored as `kind: "manual"`,
        // does NOT suppress Day 9's automatic backup, and survives past Day 45 and Day 365!
        mac.addChatMessage("conv_day9_travel", {
          content: "DAY_NINE_BEFORE_TRAVEL_MARKER",
          role: "user",
        });
        const prefixedManual = await mac.sync.createBackup(
          "Automatic daily backup before travel",
        );
        assert.equal(prefixedManual.kind, "manual");
        manualPrefixedId = prefixedManual.snapshotId;
      }

      if (day === 15) {
        const day15Manual = await pc.sync.createBackup(
          "Manual Milestone Day 15",
        );
        assert.equal(day15Manual.kind, "manual");
      }

      if (day === 30) {
        // Inject Day-30 upload outage: existing backups MUST NOT be deleted!
        countBeforeDay30Failure = (await mac.sync.listBackups()).length;
        failSnapshotUploads = true;
        const failedRun = await mac.sync.syncNow();
        failSnapshotUploads = false;

        const countAfterDay30Failure = (await mac.sync.listBackups()).length;
        assert.equal(
          countAfterDay30Failure,
          countBeforeDay30Failure,
          "Commit-before-prune: failed Day-30 backup upload MUST NOT delete any existing backup!",
        );
        assert.equal(
          failedRun.status.lastBackupStatus,
          "failed",
          "Failed automatic backup must surface separately from sync status",
        );
        assert.ok(failedRun.status.lastBackupError);

        // Next sync succeeds cleanly and clears the backup error
        const recoveredRun = await mac.sync.syncNow();
        assert.equal(recoveredRun.status.lastBackupStatus, "ok");
        assert.equal(recoveredRun.status.lastBackupError, undefined);
        continue;
      }

      // Alternate syncing between Mac and PC across days
      if (day % 2 === 0) {
        await mac.sync.syncNow();
      } else {
        await pc.sync.syncNow();
      }

      if (day === 45) {
        const snapsDay45 = await mac.sync.listBackups();
        assert.ok(
          snapsDay45.some((s) => s.snapshotId === day1SnapshotId),
          "Day 1 snapshot must STILL be recoverable on Day 45 on Pro!",
        );
        assert.ok(
          snapsDay45.some((s) => s.snapshotId === manual1.snapshotId),
          "Manual snapshot 'Before travel' must never be evicted by automatic rotation",
        );
        const prefixedOnDay45 = snapsDay45.find(
          (s) => s.snapshotId === manualPrefixedId,
        );
        assert.ok(
          prefixedOnDay45,
          "Manual snapshot named 'Automatic daily backup before travel' must survive past Day 45!",
        );
        assert.equal(prefixedOnDay45.kind, "manual");
      }

      if (day === 365) {
        const snapsDay365 = await mac.sync.listBackups();
        assert.ok(
          snapsDay365.some((s) => s.snapshotId === day1SnapshotId),
          "Day 1 snapshot must STILL be recoverable on Day 365 (full 365-day Pro GFS promise)!",
        );
        assert.ok(
          snapsDay365.some((s) => s.snapshotId === manualPrefixedId),
          "Manual snapshot named 'Automatic daily backup before travel' must remain available through Day 365!",
        );
        const autoCount = snapsDay365.filter(
          (s) => classifyBackupSnapshotKind(s) === "automatic",
        ).length;
        assert.ok(
          autoCount >= 30 && autoCount <= 43,
          `Expected bounded 30 daily + up to 12 monthly auto snapshots on Day 365, got ${autoCount}`,
        );
      }
    }

    // Day 400: verify oldest promised restore point is ~1 year old (within 365 days),
    // total stays bounded, and restoring the oldest automatic restore point works cleanly!
    const snapsDay400 = await mac.sync.listBackups();
    const autoDay400 = snapsDay400
      .filter((s) => classifyBackupSnapshotKind(s) === "automatic")
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    assert.ok(autoDay400.length >= 30 && autoDay400.length <= 43);
    const oldestAuto = autoDay400[0]!;
    const oldestAgeDays = (nowMs - Date.parse(oldestAuto.createdAt)) / DAY_MS;
    assert.ok(
      oldestAgeDays >= 300 && oldestAgeDays <= 366,
      `Oldest Pro restore point on Day 400 should span ~11-12 months (got ${oldestAgeDays.toFixed(1)} days)`,
    );
    assert.ok(
      snapsDay400.some((s) => s.snapshotId === manual1.snapshotId) ||
        Date.parse(manual1.expiresAt) <= nowMs,
      "Manual snapshot preserved until its 365-day expiry",
    );

    // Restore oldest promised restore point onto a fresh Pro computer!
    await restorePc.sync.connectExistingVault(setup.recoveryKey);
    const restored = await restorePc.sync.restoreBackup(oldestAuto.snapshotId);
    assert.ok(restored.restoredConversations >= 0);
    const restoredChats = restorePc.runtime.exportCloudSyncConversations([
      ...restorePc.projects.keys(),
    ]).conversations;
    assert.ok(
      restoredChats.some((c) =>
        c.messages.some((m) => m.content.includes("DAY_ONE_ANCHOR_PRO_VAULT")),
      ),
      "Restoring the oldest Pro restore point must recover the original Day-1 chat",
    );

    // Fill every manual slot (10/10 on Pro, including another automatic-prefixed manual name),
    // prove overflow rejects cleanly without touching any automatic snapshot, AND restore the
    // automatic-prefixed manual copy cleanly!
    const currentManualCount = snapsDay400.filter(
      (s) => classifyBackupSnapshotKind(s) === "manual",
    ).length;
    let lastPrefixedManualId = "";
    for (let m = currentManualCount; m < 10; m += 1) {
      const label =
        m === currentManualCount
          ? "Automatic daily backup manual slot test"
          : `Manual extra #${m + 1}`;
      const createdManual = await mac.sync.createBackup(label);
      assert.equal(createdManual.kind, "manual");
      if (m === currentManualCount) {
        lastPrefixedManualId = createdManual.snapshotId;
      }
    }
    await assert.rejects(
      () => mac.sync.createBackup("Manual overflow"),
      /manual backup limit/iu,
    );
    const afterManualCap = await mac.sync.listBackups();
    assert.equal(
      afterManualCap.filter(
        (s) => classifyBackupSnapshotKind(s) === "automatic",
      ).length,
      autoDay400.length,
      "Hitting manual backup limit must leave every automatic restore point untouched",
    );
    assert.ok(lastPrefixedManualId);
    const restoredPrefixed =
      await restorePc.sync.restoreBackup(lastPrefixedManualId);
    assert.ok(restoredPrefixed.restoredConversations >= 0);

    // Also verify legacy snapshots lacking `kind` with ambiguous labels are NEVER pruned!
    const legacyPlan = planAutomaticBackupPruning(
      [
        {
          createdAt: "2026-01-01T12:00:00.000Z",
          expiresAt: "2027-01-01T12:00:00.000Z",
          label: "Automatic daily backup before travel",
          recordCount: 5,
          snapshotId: "snap_legacy_ambiguous",
        },
        ...Array.from({ length: 35 }, (_, i) => ({
          createdAt: new Date(
            Date.parse("2026-02-01T12:00:00.000Z") + i * DAY_MS,
          ).toISOString(),
          expiresAt: "2027-03-10T12:00:00.000Z",
          kind: "automatic" as const,
          label: `Automatic daily backup ${new Date(Date.parse("2026-02-01T12:00:00.000Z") + i * DAY_MS).toISOString().slice(0, 10)}`,
          recordCount: 5,
          snapshotId: `snap_auto_${i}`,
        })),
      ],
      {
        dailyAutoLimit: 30,
        manualLimit: 5,
        monthlyAutoLimit: 0,
        retentionDays: 30,
      },
      Date.parse("2026-03-10T12:00:00.000Z"),
    );
    assert.equal(
      legacyPlan.pruneIds.includes("snap_legacy_ambiguous"),
      false,
      "Ambiguous legacy backups without explicit kind must never be pruned automatically",
    );
  } finally {
    mac.close();
    pc.close();
    restorePc.close();
    baseServer.close();
    rmSync(dir, { force: true, maxRetries: 5, recursive: true });
  }
});

test("Opt-in Encrypted API Key Sync: off by default, Mac->Windows key sync, rotation, deletion, backup exclusion, and cloud wipe", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-key-sync-e2e-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  let nowMs = Date.parse("2026-12-27T16:00:00.000Z");
  const server = await createRealSyncServer({
    getNow: () => nowMs,
    publicKey,
  });

  const mac = await createRealComputer({
    baseDir: dir,
    deviceId: randomUUID(),
    deviceName: "Office Mac",
    fetcher: server.fetcher,
    getNow: () => nowMs,
    plan: "cloud_sync",
    platform: "macos",
    privateKey,
  });
  const pc = await createRealComputer({
    baseDir: dir,
    deviceId: randomUUID(),
    deviceName: "Home Windows PC",
    fetcher: server.fetcher,
    getNow: () => nowMs,
    plan: "cloud_sync",
    platform: "windows",
    privateKey,
  });

  try {
    const syntheticMistral1 = [
      "test",
      "mistral",
      "v1",
      "0123456789abcdef",
    ].join("_");
    const syntheticMistral2 = [
      "test",
      "mistral",
      "v2",
      "fedcba9876543210",
    ].join("_");
    const syntheticAnthropic = [
      "test",
      "anthropic",
      "v1",
      "abcdef0123456789",
    ].join("_");

    // 1. Add Mistral & Anthropic API keys on Office Mac.
    await mac.runtime.applyCloudSyncProviderKey({
      apiKey: syntheticMistral1,
      providerId: "mistral",
      updatedAt: new Date(nowMs).toISOString(),
    });
    await mac.runtime.applyCloudSyncProviderKey({
      apiKey: syntheticAnthropic,
      providerId: "anthropic",
      updatedAt: new Date(nowMs).toISOString(),
    });
    mac.addChatMessage("conv_keys_test", {
      content: "Ordinary chat synced alongside keys",
      role: "user",
    });

    // 2. Setup Cloud Sync on Mac & connect Windows PC — key sync is OFF by default!
    const setup = await mac.sync.setupNewVault();
    assert.equal(setup.status.syncProviderKeys, false);
    assert.deepEqual(setup.status.syncedProviderKeyIds, []);

    const pcConnect = await pc.sync.connectExistingVault(setup.recoveryKey);
    assert.equal(pcConnect.status.syncProviderKeys, false);
    assert.deepEqual(await pc.runtime.exportCloudSyncProviderKeys(), []);

    // 3. Opt IN on Office Mac -> uploads Mistral + Anthropic keys under domain-separated vault key.
    nowMs += 5_000;
    const macOptIn = await mac.sync.setSyncProviderKeys(true);
    assert.equal(macOptIn.syncProviderKeys, true);
    assert.deepEqual(macOptIn.syncedProviderKeyIds, ["anthropic", "mistral"]);

    // 4. Windows PC still has key sync OFF -> pulling must IGNORE provider_key_vault records!
    await pc.sync.syncNow();
    assert.deepEqual(await pc.runtime.exportCloudSyncProviderKeys(), []);

    // 5. Windows PC opts IN -> immediately receives BOTH keys straight into encrypted storage!
    nowMs += 5_000;
    const pcOptIn = await pc.sync.setSyncProviderKeys(true);
    assert.equal(pcOptIn.syncProviderKeys, true);
    assert.deepEqual(pcOptIn.syncedProviderKeyIds, ["anthropic", "mistral"]);
    const pcKeysAfterPull = await pc.runtime.exportCloudSyncProviderKeys();
    assert.equal(
      pcKeysAfterPull.find((k) => k.providerId === "mistral")?.apiKey,
      syntheticMistral1,
    );
    assert.equal(
      pcKeysAfterPull.find((k) => k.providerId === "anthropic")?.apiKey,
      syntheticAnthropic,
    );

    // 6. Create a manual cloud backup while keys are synced — backup must NEVER include keys!
    const backup = await mac.sync.createBackup("Snapshot with keys active");
    assert.ok(backup.recordCount >= 1);

    // 7. Rotate Mistral key & delete Anthropic key on Office Mac -> syncs to Windows PC cleanly!
    nowMs += 60_000;
    await mac.runtime.applyCloudSyncProviderKey({
      apiKey: syntheticMistral2,
      providerId: "mistral",
      updatedAt: new Date(nowMs).toISOString(),
    });
    await mac.runtime.applyCloudSyncProviderKey({
      deleted: true,
      providerId: "anthropic",
      updatedAt: new Date(nowMs).toISOString(),
    });
    await mac.sync.syncNow();
    await pc.sync.syncNow();

    const pcKeysAfterRotateDelete =
      await pc.runtime.exportCloudSyncProviderKeys();
    assert.equal(
      pcKeysAfterRotateDelete.find((k) => k.providerId === "mistral")?.apiKey,
      syntheticMistral2,
    );
    assert.equal(
      pcKeysAfterRotateDelete.find((k) => k.providerId === "anthropic"),
      undefined,
      "Deleted Anthropic key must be removed on synced Windows PC",
    );

    // 8. Restoring the older cloud backup must NEVER resurrect the deleted Anthropic key!
    await pc.sync.restoreBackup(backup.snapshotId);
    const pcKeysAfterRestore = await pc.runtime.exportCloudSyncProviderKeys();
    assert.equal(
      pcKeysAfterRestore.find((k) => k.providerId === "anthropic"),
      undefined,
      "Old cloud backup restore must never resurrect a revoked/deleted API key",
    );

    // 9. Remove synced keys from cloud on Mac -> turns OFF & pushes tombstones while keeping Mac's local key!
    nowMs += 60_000;
    const afterRemove = await mac.sync.removeSyncedProviderKeysFromCloud();
    assert.equal(afterRemove.syncProviderKeys, false);
    assert.deepEqual(afterRemove.syncedProviderKeyIds, []);
    const macLocalKeysAfterRemove =
      await mac.runtime.exportCloudSyncProviderKeys();
    assert.equal(
      macLocalKeysAfterRemove.find((k) => k.providerId === "mistral")?.apiKey,
      syntheticMistral2,
      "Removing synced keys from cloud must leave local keys on this computer untouched",
    );
  } finally {
    mac.close();
    pc.close();
    server.close();
    rmSync(dir, { force: true, maxRetries: 5, recursive: true });
  }
});

test("Phase S2.5: standalone mobile web-search citations round-trip into Desktop E2EE sync cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-s25-cite-sync-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const nowMs = Date.UTC(2026, 11, 29, 15, 0, 0);
  const dayMs = 24 * 60 * 60 * 1_000;
  const server = await createRealSyncServer({
    getNow: () => nowMs,
    publicKey,
  });
  const mac = await createRealComputer({
    baseDir: dir,
    deviceId: randomUUID(),
    deviceName: "Office Mac",
    fetcher: server.fetcher,
    getNow: () => nowMs,
    plan: "pro",
    platform: "macos",
    privateKey,
  });
  try {
    const enabled = await mac.sync.setupNewVault();
    const keys = deriveSyncKeys(enabled.recoveryKey);
    const mobileLic = signLicence(
      {
        deviceId: randomUUID(),
        expiresAt: nowMs + 7 * dayMs,
        issuedAt: nowMs,
        paidThrough: nowMs + 30 * dayMs,
        plan: "pro",
        seats: 1,
        subscriptionId: "sub_real_e2e_owner",
        v: 1,
      },
      privateKey,
    );

    const mobileEnvelope = encryptSyncRecord(keys, {
      id: "cloud_mobile_web_1",
      kind: "conversation_delta",
      payload: {
        archived: false,
        messages: [
          { content: "When does Beamish open?", role: "user" },
          {
            citations: [
              {
                id: "c1",
                locator: "https://www.beamish.org.uk/visit/",
                title: "Beamish Museum",
              },
            ],
            content: "Beamish opens at 10am daily [[cite:c1]].",
            role: "assistant",
          },
        ],
        pinned: false,
        projectId: null,
        title: "Beamish visit",
      },
      revision: 1,
      updatedAt: new Date(nowMs).toISOString(),
    });

    const pushRes = await server.fetcher(
      "https://sync.teyrin.app/v1/sync/push",
      {
        body: JSON.stringify({
          envelopes: [mobileEnvelope],
          namespaceId: keys.namespaceId,
        }),
        headers: {
          Authorization: `Bearer ${mobileLic}`,
          "Content-Type": "application/json",
          "X-Teyrin-Device-Name": "Pixel 9",
          "X-Teyrin-Platform": "android",
        },
        method: "POST",
      },
    );
    assert.equal(pushRes.status, 200);

    await mac.sync.syncNow();
    const exported = mac.runtime.exportCloudSyncConversations([]);
    const imported = exported.conversations.find(
      (c) => c.id === "cloud_mobile_web_1",
    );
    assert.ok(imported, "Desktop must import standalone mobile conversation");
    const assistant = imported.messages.find((m) => m.role === "assistant");
    assert.ok(assistant);
    assert.equal(assistant.citations?.length, 1);
    assert.equal(assistant.citations?.[0]?.id, "c1");
    assert.equal(
      assistant.citations?.[0]?.locator,
      "https://www.beamish.org.uk/visit/",
    );
  } finally {
    mac.close();
    server.close();
    rmSync(dir, { force: true, maxRetries: 5, recursive: true });
  }
});

test("Phase A: E2EE Personal Memory Sync exports safe slots, excludes local-only/Google/secrets/repo diagnostics, and merges mobile updates + deletions idempotently", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-phase-a-memory-sync-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const nowMs = Date.UTC(2026, 11, 29, 16, 0, 0);
  const dayMs = 24 * 60 * 60 * 1_000;
  const server = await createRealSyncServer({
    getNow: () => nowMs,
    publicKey,
  });
  const mac = await createRealComputer({
    baseDir: dir,
    deviceId: randomUUID(),
    deviceName: "Office Mac",
    fetcher: server.fetcher,
    getNow: () => nowMs,
    plan: "pro",
    platform: "macos",
    privateKey,
  });
  const pc = await createRealComputer({
    baseDir: dir,
    deviceId: randomUUID(),
    deviceName: "Home PC",
    fetcher: server.fetcher,
    getNow: () => nowMs,
    plan: "pro",
    platform: "windows",
    privateKey,
  });

  try {
    // 1. Seed Mac with safe personal memories (profile, preference, separate child slots, project)
    mac.runtime.remember({
      category: "fact",
      text: "You live in York, UK.",
    });
    mac.runtime.remember({
      category: "preference",
      text: "You prefer British English spelling.",
    });
    mac.runtime.remember({
      category: "fact",
      text: "Your daughter is Maeve.",
    });
    mac.runtime.remember({
      category: "fact",
      text: "Your son is Tom.",
    });
    mac.runtime.remember({
      category: "fact",
      text: "Your current project is launching FieldRadar v2.",
    });

    // 2. Seed Mac with memories that MUST NEVER leave the computer:
    //    - Local-only memory
    mac.runtime.remember({
      category: "fact",
      localOnly: true,
      text: "Local-only tax advisor phone note.",
    });
    //    - Secret-looking memory
    mac.runtime.remember({
      category: "fact",
      text: `Backup token ${["sk", "live", "1234567890abcdef"].join("_")}`,
    });
    //    - Repo-specific coding diagnostic with local path / compiler error
    mac.runtime.remember({
      category: "fact",
      text: "Build failed with TS2304: Cannot find name in /Users/dev/teyrin/src/main.ts",
    });
    //    - Google Workspace isolated memory (provenance referencing Gmail / Google Workspace)
    const macFounderState = new FounderStateRepository(
      mac.runtime.getLocalState(),
      {
        tenantId: "tenant_sync_real",
        userId: "user_sync_real",
        workspaceId: "ws_sync_real",
      },
    );
    //    - Google Workspace isolated memory (from a Google Workspace isolated conversation & Gmail provenance)
    macFounderState.markConversationGoogleWorkspaceIsolated(
      "conv_google_iso_1",
    );
    const googleMemEngine = macFounderState.loadMemory();
    googleMemEngine.remember({
      access: {
        teamIds: [],
        tenantId: "tenant_sync_real",
        userId: "user_sync_real",
        workspaceId: "ws_sync_real",
      },
      candidate: {
        category: "fact",
        confidence: 1,
        createdBy: "user",
        naturalLanguage: "Gmail thread says flight lands at 18:45.",
        object: "Gmail thread says flight lands at 18:45.",
        observedAt: new Date(nowMs).toISOString(),
        predicate: "user.context.travel_gmail",
        provenance: [
          {
            evidenceId: "gmail_msg_991",
            observedAt: new Date(nowMs).toISOString(),
            sourceId: "conv_google_iso_1",
            sourceType: "message",
            trust: "user_confirmed",
          },
        ],
        scope: {
          ownerUserId: "user_sync_real",
          scopeId: "user_sync_real",
          type: "user_private",
        },
        sensitivity: "confidential",
      },
      contractVersion: "2026-08-11",
      mode: "explicit_remember",
    });
    //    - Restricted sensitivity memory
    googleMemEngine.remember({
      access: {
        teamIds: [],
        tenantId: "tenant_sync_real",
        userId: "user_sync_real",
        workspaceId: "ws_sync_real",
      },
      candidate: {
        category: "fact",
        confidence: 1,
        createdBy: "user",
        naturalLanguage: "Strictly confidential medical note.",
        object: "Strictly confidential medical note.",
        observedAt: new Date(nowMs).toISOString(),
        predicate: "user.private.medical",
        provenance: [
          {
            evidenceId: "restricted_ev_1",
            observedAt: new Date(nowMs).toISOString(),
            sourceType: "user_statement",
            trust: "explicit_user",
          },
        ],
        scope: {
          ownerUserId: "user_sync_real",
          scopeId: "user_sync_real",
          type: "user_private",
        },
        sensitivity: "restricted",
      },
      contractVersion: "2026-08-11",
      mode: "explicit_remember",
    });
    macFounderState.saveMemory(googleMemEngine);

    // 3. Setup vault on Mac and connect PC: verify E2EE records on server match exact mobile contract
    const setup = await mac.sync.setupNewVault();
    const keys = deriveSyncKeys(setup.recoveryKey);
    const mobileLic = signLicence(
      {
        deviceId: randomUUID(),
        expiresAt: nowMs + 7 * dayMs,
        issuedAt: nowMs,
        paidThrough: nowMs + 30 * dayMs,
        plan: "pro",
        seats: 1,
        subscriptionId: "sub_real_e2e_owner",
        v: 1,
      },
      privateKey,
    );

    const pullRes = await server.fetcher(
      `https://sync.teyrin.app/v1/sync/pull?namespaceId=${encodeURIComponent(keys.namespaceId)}&cursor=0&limit=200`,
      {
        headers: {
          Authorization: `Bearer ${mobileLic}`,
          "X-Teyrin-Device-Name": "Pixel 9",
          "X-Teyrin-Platform": "android",
        },
        method: "GET",
      },
    );
    assert.equal(pullRes.status, 200);
    const pulledBody = (await pullRes.json()) as {
      readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    };
    const memoryRecords = pulledBody.envelopes
      .filter((env) => env.kind === "memory")
      .map((env) => decryptSyncRecord(keys, env));

    const exportedBySlot = new Map(
      memoryRecords.map((rec) => [
        String(rec.payload["slot"]),
        String(rec.payload["category"]),
      ]),
    );
    assert.equal(exportedBySlot.get("user.profile.region"), "profile");
    assert.equal(exportedBySlot.get("user.preference.language"), "preferences");
    assert.equal(exportedBySlot.get("user.family.daughter.maeve"), "family");
    assert.equal(exportedBySlot.get("user.family.son.tom"), "family");
    const portableCategories = new Set([
      "profile",
      "preferences",
      "family",
      "projects",
      "general",
    ]);
    assert.equal(
      memoryRecords.every(
        (rec) =>
          rec.id.startsWith("mem_") &&
          typeof rec.payload["slot"] === "string" &&
          portableCategories.has(String(rec.payload["category"])) &&
          typeof rec.payload["text"] === "string" &&
          typeof rec.payload["updatedAt"] === "string",
      ),
      true,
      "Every synced memory record must follow mem_<hash> + portable { slot, category, text, updatedAt }",
    );

    // Verify NONE of the excluded categories leaked into E2EE sync:
    const allSyncedText = memoryRecords
      .map((rec) => String(rec.payload["text"]))
      .join("\n");
    assert.doesNotMatch(allSyncedText, /Local-only tax advisor/iu);
    assert.doesNotMatch(allSyncedText, /sk_live_/u);
    assert.doesNotMatch(allSyncedText, /TS2304|\/Users\/dev/u);
    assert.doesNotMatch(allSyncedText, /Gmail thread/iu);
    assert.doesNotMatch(allSyncedText, /medical note/iu);

    // 4. Connect Home PC -> PC receives all safe personal memories including BOTH Maeve and Tom
    await pc.sync.connectExistingVault(setup.recoveryKey);
    const pcTexts = pc.runtime.getMemoryState().items.map((item) => item.text);
    assert.ok(pcTexts.includes("You live in York, UK."));
    assert.ok(pcTexts.includes("Your daughter is Maeve."));
    assert.ok(pcTexts.includes("Your son is Tom."));
    assert.ok(pcTexts.includes("You prefer British English spelling."));

    // 5. Idempotency check: second sync on PC pushes ZERO ping-pong duplicates
    const secondPcSync = await pc.sync.syncNow();
    assert.equal(secondPcSync.pushed, 0);
    assert.equal(secondPcSync.pulled, 0);

    // 6. Phone pushes all portable categories (`preferences`, `family`, `profile`, `projects`)
    //    AND a stale (older) overwrite for region:
    const phoneNewSlot = "user.preference.verbosity";
    const phoneNewUpdatedAt = new Date(Date.now() + 60_000).toISOString();
    const staleRegionUpdatedAt = new Date(
      Date.UTC(2020, 0, 1, 0, 0, 0),
    ).toISOString();
    const phoneEnvelopes = [
      encryptSyncRecord(keys, {
        id: canonicalSyncMemoryId(phoneNewSlot),
        kind: "memory",
        payload: {
          category: "preferences",
          slot: phoneNewSlot,
          text: "You prefer concise bullet-point summaries.",
          updatedAt: phoneNewUpdatedAt,
        },
        revision: 1,
        updatedAt: phoneNewUpdatedAt,
      }),
      encryptSyncRecord(keys, {
        id: canonicalSyncMemoryId("user.family.pet.dog"),
        kind: "memory",
        payload: {
          category: "family",
          slot: "user.family.pet.dog",
          text: "Your dog is called Mylo.",
          updatedAt: phoneNewUpdatedAt,
        },
        revision: 1,
        updatedAt: phoneNewUpdatedAt,
      }),
      encryptSyncRecord(keys, {
        id: canonicalSyncMemoryId("user.profile.role"),
        kind: "memory",
        payload: {
          category: "profile",
          slot: "user.profile.role",
          text: "Your role is product founder.",
          updatedAt: phoneNewUpdatedAt,
        },
        revision: 1,
        updatedAt: phoneNewUpdatedAt,
      }),
      encryptSyncRecord(keys, {
        id: canonicalSyncMemoryId("user.project.teyrin_mobile"),
        kind: "memory",
        payload: {
          category: "projects",
          slot: "user.project.teyrin_mobile",
          text: "Shipping standalone iOS and Android parity.",
          updatedAt: phoneNewUpdatedAt,
        },
        revision: 1,
        updatedAt: phoneNewUpdatedAt,
      }),
      encryptSyncRecord(keys, {
        id: canonicalSyncMemoryId("user.profile.region"),
        kind: "memory",
        payload: {
          category: "profile",
          slot: "user.profile.region",
          text: "You live in Old Town (stale).",
          updatedAt: staleRegionUpdatedAt,
        },
        revision: 99,
        updatedAt: staleRegionUpdatedAt,
      }),
    ];
    const phonePush = await server.fetcher(
      "https://sync.teyrin.app/v1/sync/push",
      {
        body: JSON.stringify({
          envelopes: phoneEnvelopes,
          namespaceId: keys.namespaceId,
        }),
        headers: {
          Authorization: `Bearer ${mobileLic}`,
          "Content-Type": "application/json",
          "X-Teyrin-Device-Name": "Pixel 9",
          "X-Teyrin-Platform": "android",
        },
        method: "POST",
      },
    );
    assert.equal(phonePush.status, 200);

    // Mac pulls phone's portable-category memories cleanly AND refuses to overwrite newer local York region:
    const macPullPhone = await mac.sync.syncNow();
    assert.equal(
      macPullPhone.pulled,
      4,
      "Desktop must apply all 4 new portable-category memories from mobile",
    );
    // Run TWO subsequent syncs and assert ZERO ping-pong pushes & portable categories preserved:
    const macSubsequent1 = await mac.sync.syncNow();
    assert.equal(
      macSubsequent1.pushed,
      0,
      "Pulling mobile portable categories must cause 0 ping-pong pushes on sync #1",
    );
    const macSubsequent2 = await mac.sync.syncNow();
    assert.equal(
      macSubsequent2.pushed,
      0,
      "Pulling mobile portable categories must cause 0 ping-pong pushes on sync #2",
    );
    assert.equal(macSubsequent2.pulled, 0);

    const macExportedAfterPhone = new Map(
      mac.runtime.exportCloudSyncMemories().map((m) => [m.slot, m.category]),
    );
    assert.equal(macExportedAfterPhone.get(phoneNewSlot), "preferences");
    assert.equal(macExportedAfterPhone.get("user.family.pet.dog"), "family");
    assert.equal(macExportedAfterPhone.get("user.profile.role"), "profile");
    assert.equal(
      macExportedAfterPhone.get("user.project.teyrin_mobile"),
      "projects",
    );

    const macItemsAfterPhone = mac.runtime.getMemoryState().items;
    assert.ok(
      macItemsAfterPhone.some(
        (item) =>
          item.text === "You prefer concise bullet-point summaries." &&
          item.category === "preference",
      ),
      "Desktop must map portable 'preferences' to Desktop 'preference'",
    );
    assert.ok(
      macItemsAfterPhone.some(
        (item) =>
          item.text === "Your dog is called Mylo." &&
          item.category === "relationship",
      ),
      "Desktop must map portable 'family' to Desktop 'relationship'",
    );
    assert.ok(
      macItemsAfterPhone.some(
        (item) =>
          item.text === "Shipping standalone iOS and Android parity." &&
          item.category === "decision",
      ),
      "Desktop must map portable 'projects' to Desktop 'decision'",
    );
    assert.ok(
      macItemsAfterPhone.some((item) => item.text === "You live in York, UK."),
      "Stale remote memory must NEVER overwrite newer local slot",
    );
    assert.equal(
      macItemsAfterPhone.some((item) => item.text.includes("Old Town")),
      false,
    );

    // 7. Phone deletes the preference memory via a newer tombstone -> Desktop deletes it cleanly:
    const phoneDeleteAt = new Date(Date.now() + 120_000).toISOString();
    const deleteEnvelope = encryptSyncRecord(keys, {
      deleted: true,
      id: canonicalSyncMemoryId(phoneNewSlot),
      kind: "memory",
      payload: {
        category: "preferences",
        deleted: true,
        slot: phoneNewSlot,
        text: "",
        updatedAt: phoneDeleteAt,
      },
      revision: 2,
      updatedAt: phoneDeleteAt,
    });
    const delPush = await server.fetcher(
      "https://sync.teyrin.app/v1/sync/push",
      {
        body: JSON.stringify({
          envelopes: [deleteEnvelope],
          namespaceId: keys.namespaceId,
        }),
        headers: {
          Authorization: `Bearer ${mobileLic}`,
          "Content-Type": "application/json",
          "X-Teyrin-Device-Name": "Pixel 9",
          "X-Teyrin-Platform": "android",
        },
        method: "POST",
      },
    );
    assert.equal(delPush.status, 200);

    await mac.sync.syncNow();
    assert.equal(
      mac.runtime
        .getMemoryState()
        .items.some(
          (item) => item.text === "You prefer concise bullet-point summaries.",
        ),
      false,
      "Remote deletion tombstone must remove matching synced memory on Desktop",
    );
  } finally {
    mac.close();
    pc.close();
    server.close();
    rmSync(dir, { force: true, maxRetries: 5, recursive: true });
  }
});

test("a chat moved to another project follows on the other computer, and keeps its new messages coming", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-moved-chat-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  let nowMs = Date.UTC(2026, 11, 31, 10, 0, 0);
  const server = await createRealSyncServer({
    getNow: () => nowMs,
    publicKey,
  });
  const shared = {
    baseDir: dir,
    fetcher: server.fetcher,
    getNow: () => nowMs,
    plan: "pro",
    platform: "macos",
    privateKey,
  } as const;
  const home = await createRealComputer({
    ...shared,
    deviceId: randomUUID(),
    deviceName: "Home Mac",
  });
  const office = await createRealComputer({
    ...shared,
    deviceId: randomUUID(),
    deviceName: "Office Mac",
  });
  type Computer = typeof home;
  const projectId = (computer: Computer, name: string | null) => {
    if (name === null) return null;
    const found = [...computer.projects.values()].find((p) => p.name === name);
    assert.ok(found, `${name} is missing`);
    return found.id;
  };
  const move = (computer: Computer, name: string | null) =>
    computer.runtime.moveConversationToProject(
      "conv_quote",
      projectId(computer, name),
      { validProjectIds: [...computer.projects.keys()] },
    );
  /** The one copy of the chat, and how many messages it holds. */
  const chat = (computer: Computer) =>
    computer.runtime
      .exportCloudSyncConversations([...computer.projects.keys()])
      .conversations.map((found) => [
        found.id,
        found.projectId
          ? (computer.projects.get(found.projectId)?.name ?? "?")
          : null,
        found.messages.length,
      ]);
  const say = (computer: Computer, project: string | null, content: string) => {
    nowMs += 60_000;
    computer.addChatMessage(
      "conv_quote",
      { content, role: "assistant" },
      { projectId: projectId(computer, project) },
    );
  };
  const assertSettled = async (
    from: Computer,
    to: Computer,
    project: string | null,
    messages: number,
  ) => {
    nowMs += 60_000;
    await from.sync.syncNow();
    await to.sync.syncNow();
    for (const computer of [from, to]) {
      assert.deepEqual(chat(computer), [["conv_quote", project, messages]]);
    }
    for (const computer of [from, to, from, to]) {
      assert.equal((await computer.sync.syncNow()).pushed, 0);
    }
  };

  try {
    home.createProject("Kitchen");
    home.createProject("Roof");
    home.addChatMessage(
      "conv_quote",
      { content: "What should this cost?", role: "user" },
      { projectId: projectId(home, "Kitchen") },
    );
    say(home, "Kitchen", "About a day's work.");
    const { recoveryKey } = await home.sync.setupNewVault();
    await office.sync.connectExistingVault(recoveryKey);
    await assertSettled(home, office, "Kitchen", 2);

    move(home, "Roof");
    await assertSettled(home, office, "Roof", 2);
    say(home, "Roof", "Plus materials.");
    await assertSettled(home, office, "Roof", 3);

    // Out of every project, from the other side, with a message on each.
    move(office, null);
    say(office, null, "I would allow two days.");
    await assertSettled(office, home, null, 4);
    move(office, "Kitchen");
    await assertSettled(office, home, "Kitchen", 4);

    // One moves it while the other carries on with it.
    move(office, "Roof");
    say(home, "Kitchen", "Three if it rains.");
    await home.sync.syncNow();
    await assertSettled(office, home, "Roof", 5);

    // Moved while this computer is answering in it: it follows afterwards.
    move(home, "Kitchen");
    office.setAnswering(true);
    await home.sync.syncNow();
    for (const computer of [office, home, office])
      await computer.sync.syncNow();
    assert.deepEqual(chat(office), [["conv_quote", "Roof", 5]]);
    assert.deepEqual(chat(home), [["conv_quote", "Kitchen", 5]]);
    office.setAnswering(false);
    await assertSettled(office, home, "Kitchen", 5);
  } finally {
    home.close();
    office.close();
    server.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a quick look costs the service one read, and brings a change across only when there is one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-quick-look-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  let nowMs = Date.UTC(2026, 11, 31, 10, 0, 0);
  const server = await createRealSyncServer({
    getNow: () => nowMs,
    publicKey,
  });
  const calls: string[] = [];
  const shared = {
    baseDir: dir,
    fetcher: (async (input, init) => {
      const url = new URL(String(input));
      calls.push(
        `${init?.method} ${url.pathname}${url.searchParams.has("peek") ? " peek" : ""}`,
      );
      return server.fetcher(input, init);
    }) satisfies typeof fetch,
    getNow: () => nowMs,
    plan: "pro",
    platform: "macos",
    privateKey,
  } as const;
  const home = await createRealComputer({
    ...shared,
    deviceId: randomUUID(),
    deviceName: "Home Mac",
  });
  const office = await createRealComputer({
    ...shared,
    deviceId: randomUUID(),
    deviceName: "Office Mac",
  });
  const titles = () =>
    office.runtime
      .exportCloudSyncConversations([])
      .conversations.map((chat) => chat.id);

  try {
    // Not turned on yet: nothing to do, and nothing asked.
    assert.equal(await office.sync.catchUp(false), true);
    assert.deepEqual(calls, []);

    const { recoveryKey } = await home.sync.setupNewVault();
    await office.sync.connectExistingVault(recoveryKey);
    for (const computer of [home, office, home, office]) {
      await computer.sync.syncNow();
    }

    calls.length = 0;
    assert.equal(await office.sync.catchUp(false), true);
    assert.deepEqual(calls, ["GET /v1/sync/pull peek"]);

    const before = home.runtime.syncedContentMark();
    home.addChatMessage("conv_new", { content: "Hello there", role: "user" });
    assert.notEqual(home.runtime.syncedContentMark(), before);
    nowMs += 5_000;
    assert.equal(await home.sync.catchUp(true), true);
    assert.deepEqual(titles(), []);
    assert.equal(await office.sync.catchUp(false), true);
    assert.deepEqual(titles(), ["conv_new"]);

    // Offline: it says so, and is tried again.
    office.setExpired(true);
    assert.equal(await office.sync.catchUp(false), false);
    assert.equal(await office.sync.catchUp(true), false);
  } finally {
    home.close();
    office.close();
    server.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("three computers left to themselves end up the same, then go quiet", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-three-computers-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  let nowMs = Date.UTC(2026, 11, 31, 10, 0, 0);
  const server = await createRealSyncServer({
    getNow: () => nowMs,
    publicKey,
  });
  let pushes = 0;
  const computers = await Promise.all(
    ["Home Mac", "Office Mac", "Laptop"].map((deviceName) =>
      createRealComputer({
        baseDir: dir,
        deviceId: randomUUID(),
        deviceName,
        fetcher: (async (input, init) => {
          if (new URL(String(input)).pathname === "/v1/sync/push") pushes += 1;
          return server.fetcher(input, init);
        }) satisfies typeof fetch,
        getNow: () => nowMs,
        plan: "pro",
        platform: "macos",
        privateKey,
      }),
    ),
  );
  const watches = computers.map(
    (computer) =>
      new CloudSyncWatchV1({
        catchUp: (changedHere) => computer.sync.catchUp(changedHere),
        contentMark: () =>
          JSON.stringify([...computer.projects.values()]) +
          computer.runtime.syncedContentMark(),
        inUse: () => true,
        now: () => nowMs,
      }),
  );
  const pass = async (seconds: number) => {
    for (let waited = 0; waited < seconds; waited += 5) {
      nowMs += 5_000;
      for (const watch of watches) await watch.tick();
    }
  };
  const chats = () =>
    computers.map((computer) =>
      computer.runtime
        .exportCloudSyncConversations([...computer.projects.keys()])
        .conversations.map((chat) => `${chat.id}:${chat.messages.length}`)
        .sort(),
    );
  const memories = () =>
    computers.map((computer) =>
      computer.runtime
        .exportCloudSyncMemories()
        .filter((memory) => !memory.deleted)
        .map((memory) => memory.text)
        .sort(),
    );

  try {
    const [home, office, laptop] = computers as [
      RealComputerFixture,
      RealComputerFixture,
      RealComputerFixture,
    ];
    const { recoveryKey } = await home.sync.setupNewVault();
    await office.sync.connectExistingVault(recoveryKey);
    await laptop.sync.connectExistingVault(recoveryKey);
    await pass(120);

    home.addChatMessage("conv_home", { content: "From home", role: "user" });
    office.addChatMessage("conv_office", { content: "At work", role: "user" });
    laptop.runtime.remember({ text: "I prefer tea to coffee" });
    laptop.createProject("Garden");
    await pass(60);

    assert.deepEqual(chats()[0], ["conv_home:1", "conv_office:1"]);
    assert.deepEqual(chats()[1], chats()[0]);
    assert.deepEqual(chats()[2], chats()[0]);
    assert.equal(memories()[0]?.length, 1);
    assert.deepEqual(memories()[1], memories()[0]);
    assert.deepEqual(memories()[2], memories()[0]);
    for (const computer of computers) {
      assert.deepEqual(
        [...computer.projects.values()].map((project) => project.name),
        ["Garden"],
      );
    }

    pushes = 0;
    const marks = computers.map((one) => one.runtime.syncedContentMark());
    await pass(300);
    assert.equal(pushes, 0);
    assert.deepEqual(
      computers.map((one) => one.runtime.syncedContentMark()),
      marks,
    );
  } finally {
    for (const computer of computers) computer.close();
    server.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a passing plan keeps its end date on every computer, and a replaced fact is not lost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-memory-dates-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  let nowMs = Date.now();
  const server = await createRealSyncServer({
    getNow: () => nowMs,
    publicKey,
  });
  const computer = (deviceName: string) =>
    createRealComputer({
      baseDir: dir,
      deviceId: randomUUID(),
      deviceName,
      fetcher: server.fetcher,
      getNow: () => nowMs,
      plan: "pro",
      platform: "macos",
      privateKey,
    });
  const home = await computer("Home Mac");
  const office = await computer("Office Mac");
  const day = (days: number) =>
    new Date(nowMs + days * 86_400_000).toISOString().slice(0, 10);
  const at = (seconds: number) =>
    new Date(nowMs + seconds * 1_000).toISOString();
  const trip = {
    category: "general" as const,
    id: "mem_from_a_phone",
    slot: "user.trip",
    text: "You are staying in Kendal.",
  };
  const held = (one: RealComputerFixture) =>
    one.runtime
      .exportCloudSyncMemories()
      .filter((memory) => !memory.deleted)
      .map((memory) => [memory.text, memory.expiresAt]);

  try {
    const { recoveryKey } = await home.sync.setupNewVault();
    await office.sync.connectExistingVault(recoveryKey);
    const agree = async () => {
      for (const one of [home, office, home, office]) {
        nowMs += 5_000;
        await one.sync.syncNow();
      }
    };

    // The date is not lost on the way to another computer.
    home.runtime.applyCloudSyncMemory({
      ...trip,
      expiresAt: day(5),
      updatedAt: at(0),
    });
    await agree();
    assert.deepEqual(held(home), [[trip.text, day(5)]]);
    assert.deepEqual(held(office), held(home));

    // A new date for the same words travels too, and then nothing is re-sent.
    home.runtime.applyCloudSyncMemory({
      ...trip,
      expiresAt: day(9),
      updatedAt: at(0),
    });
    await agree();
    assert.deepEqual(held(office), [[trip.text, day(9)]]);
    assert.equal((await home.sync.syncNow()).pushed, 0);
    assert.equal((await office.sync.syncNow()).pushed, 0);

    // An older version sends the same words without the date.
    office.runtime.applyCloudSyncMemory({ ...trip, updatedAt: at(0) });
    assert.deepEqual(held(office), [[trip.text, day(9)]]);

    // A phone replaces the fact and removes the old one at the same moment.
    const replacedAt = at(1);
    const lives = { ...trip, id: "mem_newer", text: "You live in Kendal." };
    home.runtime.applyCloudSyncMemory({ ...lives, updatedAt: replacedAt });
    home.runtime.applyCloudSyncMemory({
      ...trip,
      deleted: true,
      text: "",
      updatedAt: replacedAt,
    });
    await agree();
    assert.deepEqual(held(home), [[lives.text, undefined]]);
    assert.deepEqual(held(office), held(home));

    // Something already over is not brought in, and a real removal still works.
    home.runtime.applyCloudSyncMemory({
      ...trip,
      expiresAt: day(-3),
      slot: "user.old_trip",
      updatedAt: at(2),
    });
    assert.equal(held(home).length, 1);
    home.runtime.applyCloudSyncMemory({
      ...lives,
      deleted: true,
      text: "",
      updatedAt: at(3),
    });
    await agree();
    assert.deepEqual([held(home), held(office)], [[], []]);
  } finally {
    home.close();
    office.close();
    server.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
