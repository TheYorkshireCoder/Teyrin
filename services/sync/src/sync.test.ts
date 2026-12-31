import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  deriveSyncKeys,
  generateSyncRecoveryKey,
  runCloudGeneralChat,
  SyncClientV1,
} from "@teyrin/cloud-sync";
import { signLicence } from "@teyrin/licensing";

import {
  createSyncHandler,
  D1SyncStorageV1,
  InMemorySyncStorageV1,
  type SyncD1Database,
  type SyncD1Statement,
  type ZeroContentPushWakeupV1,
} from "./index.js";

function createSqliteD1Adapter(): {
  readonly db: DatabaseSync;
  readonly d1: SyncD1Database;
} {
  const db = new DatabaseSync(":memory:");
  const schemaSql = readFileSync(
    new URL("../schema.sql", import.meta.url),
    "utf8",
  );
  db.exec(schemaSql);

  const d1: SyncD1Database = {
    prepare(sql: string): SyncD1Statement {
      let bound: (number | string | null)[] = [];
      const stmt: SyncD1Statement = {
        bind(...values) {
          bound = [...values];
          return stmt;
        },
        async all<T>() {
          const rows = db.prepare(sql).all(...bound) as T[];
          return { results: rows };
        },
        async first<T>() {
          const row = db.prepare(sql).get(...bound) as T | undefined;
          return row ?? null;
        },
        async run() {
          const info = db.prepare(sql).run(...bound);
          return { meta: { changes: Number(info.changes ?? 0) } };
        },
      };
      return stmt;
    },
  };
  return { db, d1 };
}

test("Phase S2+S3 end-to-end: multi-PC E2EE sync, phone cloud general chat, device limits & revocation, backups, and 24/7 cloud automations", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const nowMs = Date.parse("2026-12-27T07:00:00.000Z");
  const storage = new InMemorySyncStorageV1();
  const pushWakeups: ZeroContentPushWakeupV1[] = [];

  const handler = createSyncHandler({
    executeCloudAutomation: async ({ prompt }) =>
      `Briefing complete for: ${prompt.slice(0, 30)}`,
    licencePublicKey: publicKey,
    now: () => nowMs,
    sendPush: async (wakeup) => {
      pushWakeups.push(wakeup);
    },
    storage,
  });

  const makeLicence = (
    deviceId: string,
    plan: "pro" | "professional" = "professional",
  ) =>
    signLicence(
      {
        deviceId,
        expiresAt: nowMs + 30 * 86_400_000,
        issuedAt: nowMs,
        paidThrough: nowMs + 30 * 86_400_000,
        plan,
        seats: 1,
        subscriptionId: "sub_owner_1",
        v: 1,
      },
      privateKey,
    );

  const localFetch: typeof fetch = async (input, init) =>
    handler.fetch(new Request(String(input), init));

  const macId = "11111111-1111-4111-8111-111111111111";
  const pcId = "22222222-2222-4222-8222-222222222222";
  const phoneId = "33333333-3333-4333-8333-333333333333";

  const keys = deriveSyncKeys(generateSyncRecoveryKey());
  const macClient = new SyncClientV1({
    baseUrl: "https://sync.teyrin.app",
    deviceName: "Office Mac",
    fetcher: localFetch,
    keys,
    licenceToken: makeLicence(macId),
    platform: "macos",
  });
  const pcClient = new SyncClientV1({
    baseUrl: "https://sync.teyrin.app",
    deviceName: "Home Windows PC",
    fetcher: localFetch,
    keys,
    licenceToken: makeLicence(pcId),
    platform: "windows",
  });
  const phoneClient = new SyncClientV1({
    baseUrl: "https://sync.teyrin.app",
    deviceName: "Pixel 11 Pro XL",
    fetcher: localFetch,
    keys,
    licenceToken: makeLicence(phoneId),
    platform: "android",
  });

  // 1. Office Mac pushes a project & portable Git repo binding; Home PC pulls & decrypts it.
  const pushRes = await macClient.push([
    {
      id: "proj_teyrin",
      kind: "project",
      payload: { instructions: "Use British English", name: "Teyrin" },
      revision: 1,
      updatedAt: new Date(nowMs).toISOString(),
    },
    {
      id: "repo_teyrin",
      kind: "repo_binding",
      payload: {
        displayName: "Teyrin",
        normalizedRemote: "github.com/theyorkshirecoder/teyrin",
        projectId: "proj_teyrin",
      },
      revision: 1,
      updatedAt: new Date(nowMs).toISOString(),
    },
  ]);
  assert.equal(pushRes.accepted, 2);

  const pcPull = await pcClient.pull(0);
  assert.equal(pcPull.records.length, 2);
  assert.equal(pcPull.records[0]?.payload["name"], "Teyrin");

  // 2. Both PCs are asleep: Phone runs a Cloud General Chat and pushes encrypted delta.
  const cloudChat = await runCloudGeneralChat(
    {
      conversationId: "conv_train_1",
      prompt: "Give me 3 bullet points for tomorrow's client call",
      revision: 1,
    },
    {
      billingUrl: "https://billing.teyrin.app",
      fetcher: async () =>
        Response.json({
          choices: [
            { message: { content: "1. Scope 2. Timeline 3. Pricing" } },
          ],
        }),
      licenceToken: makeLicence(phoneId),
      now: () => new Date(nowMs),
      syncClient: phoneClient,
    },
  );
  assert.equal(cloudChat.mode, "cloud_direct");
  assert.ok((cloudChat.syncedCursor ?? 0) > pushRes.cursor);

  // Office Mac wakes up and pulls the phone's cloud chat automatically!
  const macPull = await macClient.pull(pushRes.cursor);
  assert.equal(macPull.records.length, 1);
  assert.equal(macPull.records[0]?.id, "conv_train_1");

  // 3. Plus plan allows 3 computers PLUS up to 2 companion phones per seat.
  const linuxId = "44444444-4444-4444-8444-444444444444";
  const fourthComputerId = "55555555-5555-4555-8555-555555555555";
  const iphoneId = "66666666-6666-4666-8666-666666666666";
  const thirdPhoneId = "77777777-7777-4777-8777-777777777777";

  const linuxClient = new SyncClientV1({
    baseUrl: "https://sync.teyrin.app",
    deviceName: "Linux Workstation",
    fetcher: localFetch,
    keys,
    licenceToken: makeLicence(linuxId),
    platform: "linux",
  });
  await linuxClient.pull(0);

  // 4th computer is rejected cleanly.
  const fourthComputer = new SyncClientV1({
    baseUrl: "https://sync.teyrin.app",
    deviceName: "Extra Laptop",
    fetcher: localFetch,
    keys,
    licenceToken: makeLicence(fourthComputerId),
    platform: "linux",
  });
  await assert.rejects(() => fourthComputer.pull(0), /403/u);

  // 2nd companion phone (iOS) succeeds alongside the 3 computers; 3rd phone is rejected.
  const iphoneClient = new SyncClientV1({
    baseUrl: "https://sync.teyrin.app",
    deviceName: "Hedley iPhone",
    fetcher: localFetch,
    keys,
    licenceToken: makeLicence(iphoneId),
    platform: "ios",
  });
  await iphoneClient.pull(0);

  const thirdPhone = new SyncClientV1({
    baseUrl: "https://sync.teyrin.app",
    deviceName: "Spare Tablet",
    fetcher: localFetch,
    keys,
    licenceToken: makeLicence(thirdPhoneId),
    platform: "android",
  });
  await assert.rejects(() => thirdPhone.pull(0), /403/u);

  // 3b. Opt-in provider_key_vault syncs to Windows & Phone, and is excluded from backup snapshots.
  const syntheticKey = ["test", "anthropic", "key", "9876543210fedcba"].join(
    "_",
  );
  const keyPush = await macClient.push([
    {
      id: "provider_key_anthropic",
      kind: "provider_key_vault",
      payload: {
        apiKey: syntheticKey,
        providerId: "anthropic",
        schemaVersion: 1,
        updatedAt: new Date(nowMs).toISOString(),
      },
      revision: 1,
      updatedAt: new Date(nowMs).toISOString(),
    },
  ]);
  assert.equal(keyPush.accepted, 1);
  const phoneKeyPull = await phoneClient.pull(0);
  const syncedKeyRec = phoneKeyPull.records.find(
    (r) => r.kind === "provider_key_vault" && r.id === "provider_key_anthropic",
  );
  assert.equal(syncedKeyRec?.payload["apiKey"], syntheticKey);

  // 4. Encrypted backup snapshot creation & full restore (excludes provider_key_vault).
  const snap = await macClient.createSnapshot("Before travel", [
    ...macPull.records,
    ...(syncedKeyRec ? [syncedKeyRec] : []),
  ]);
  assert.equal(snap.recordCount, 1);
  assert.ok(snap.skipped?.some((s) => s.id === "provider_key_vault"));
  const snaps = await pcClient.listSnapshots();
  assert.equal(snaps.length, 1);
  const restored = await pcClient.restoreSnapshot(snap.snapshotId);
  assert.equal(restored.length, 1);
  assert.equal(restored[0]?.id, "conv_train_1");
  assert.equal(
    restored.some((r) => r.kind === "provider_key_vault"),
    false,
  );

  // 5. Revoking a lost device immediately blocks it from pulling or pushing.
  await macClient.revokeDevice(pcId);
  await assert.rejects(() => pcClient.pull(0), /403/u);

  // 6. Unfinished cloud automations stay disabled (501) until E2EE execution ships.
  const automationsRes = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/automations", {
      body: JSON.stringify({
        cadence: "daily",
        hourUtc: 8,
        minuteUtc: 0,
        prompt: "Summarise top UK construction software news",
        title: "Morning briefing",
      }),
      headers: {
        Authorization: `Bearer ${makeLicence(macId)}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(automationsRes.status, 501);
  assert.equal(pushWakeups.length, 0);
});

test("D1 real-SQLite sync hardening: dual-device conflict preservation, per-record secret skip, chunked snapshots, size limits, expiry purge, and full deletion", async () => {
  const { db, d1 } = createSqliteD1Adapter();
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    let nowMs = Date.parse("2026-12-27T08:00:00.000Z");
    const storage = new D1SyncStorageV1(d1);
    const handler = createSyncHandler({
      licencePublicKey: publicKey,
      now: () => nowMs,
      storage,
    });

    const makeLicence = (deviceId: string, days = 400) =>
      signLicence(
        {
          deviceId,
          expiresAt: nowMs + days * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + days * 86_400_000,
          plan: "pro",
          seats: 1,
          subscriptionId: "sub_d1_test",
          v: 1,
        },
        privateKey,
      );

    const localFetch: typeof fetch = async (input, init) =>
      handler.fetch(new Request(String(input), init));

    const macId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const pcId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const keys = deriveSyncKeys(generateSyncRecoveryKey());

    const macClient = new SyncClientV1({
      baseUrl: "https://sync.teyrin.app",
      deviceName: "Office Mac",
      fetcher: localFetch,
      keys,
      licenceToken: makeLicence(macId),
      platform: "macos",
    });
    const pcClient = new SyncClientV1({
      baseUrl: "https://sync.teyrin.app",
      deviceName: "Home PC",
      fetcher: localFetch,
      keys,
      licenceToken: makeLicence(pcId),
      platform: "windows",
    });

    // 1. Offline conflicting edits on the SAME (id, revision) from two computers are BOTH preserved!
    const macConflict = await macClient.push([
      {
        id: "conv_shared",
        kind: "conversation_delta",
        payload: { edit: "Office Mac offline edit" },
        revision: 2,
        updatedAt: new Date(nowMs).toISOString(),
      },
    ]);
    assert.equal(macConflict.accepted, 1);

    const pcConflict = await pcClient.push([
      {
        id: "conv_shared",
        kind: "conversation_delta",
        payload: { edit: "Home PC offline edit" },
        revision: 2,
        updatedAt: new Date(nowMs + 1_000).toISOString(),
      },
    ]);
    assert.equal(pcConflict.accepted, 1);

    const pulledAll = await macClient.pull(0);
    assert.equal(pulledAll.records.length, 2);
    const edits = pulledAll.records.map((r) => r.payload["edit"]).sort();
    assert.deepEqual(edits, [
      "Home PC offline edit",
      "Office Mac offline edit",
    ]);

    // 2. Per-record secret screening: one chat containing an API key is skipped, clean chats sync!
    const fakeKey = ["sk", "proj", "1234567890abcdef1234567890"].join("-");
    const mixedPush = await macClient.push([
      {
        id: "conv_clean_1",
        kind: "conversation_delta",
        payload: { text: "Clean chat one" },
        revision: 1,
        updatedAt: new Date(nowMs).toISOString(),
      },
      {
        id: "conv_with_secret",
        kind: "conversation_delta",
        payload: { text: `Accidentally pasted ${fakeKey}` },
        revision: 1,
        updatedAt: new Date(nowMs).toISOString(),
      },
      {
        id: "conv_clean_2",
        kind: "conversation_delta",
        payload: { text: "Clean chat two" },
        revision: 1,
        updatedAt: new Date(nowMs).toISOString(),
      },
    ]);
    assert.equal(mixedPush.accepted, 2);
    assert.equal(mixedPush.skipped?.length, 1);
    assert.equal(mixedPush.skipped?.[0]?.id, "conv_with_secret");

    const pcAfterMixed = await pcClient.pull(pcConflict.cursor);
    assert.deepEqual(
      pcAfterMixed.records.map((r) => r.id),
      ["conv_clean_1", "conv_clean_2"],
    );

    // 3. Multi-chunk backup snapshot (> 450 KB total JSON, spanning multiple sync_snapshot_chunks rows)
    const bigRecords = Array.from({ length: 12 }, (_, idx) => ({
      id: `conv_big_${idx}`,
      kind: "conversation_delta" as const,
      payload: { body: `section-${idx}-` + "x".repeat(45_000) },
      revision: 1,
      updatedAt: new Date(nowMs).toISOString(),
    }));
    const snap = await macClient.createSnapshot(
      "Large chunked backup",
      bigRecords,
    );
    assert.equal(snap.recordCount, 12);

    const chunkCountRow = db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM sync_snapshot_chunks WHERE snapshot_id = ?",
      )
      .get(snap.snapshotId) as { cnt: number };
    assert.ok(
      chunkCountRow.cnt >= 2,
      `expected snapshot to span >= 2 chunks, got ${chunkCountRow.cnt}`,
    );

    const restored = await pcClient.restoreSnapshot(snap.snapshotId);
    assert.equal(restored.length, 12);
    assert.equal(restored[11]?.id, "conv_big_11");
    assert.equal(
      restored[11]?.payload["body"],
      bigRecords[11]?.payload["body"],
    );

    // 4. Oversized push (> 1 MB) returns HTTP 413 cleanly
    const hugeRes = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/sync/push", {
        body: "x".repeat(1_100_000),
        headers: {
          Authorization: `Bearer ${makeLicence(macId)}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(hugeRes.status, 413);

    // 5. Scheduled cleanup preserves active snapshots (Pro retains 365 days) and purges expired ones + chunks!
    nowMs += 95 * 86_400_000;
    await handler.runScheduled();
    const stillActiveSnapCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM sync_snapshots")
      .get() as { cnt: number };
    assert.equal(stillActiveSnapCount.cnt, 1);

    nowMs += 275 * 86_400_000;
    await handler.runScheduled();
    const expiredSnapCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM sync_snapshots")
      .get() as { cnt: number };
    const expiredChunkCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM sync_snapshot_chunks")
      .get() as { cnt: number };
    assert.equal(expiredSnapCount.cnt, 0);
    assert.equal(expiredChunkCount.cnt, 0);

    // 6. Revision pruning (Finding #11): 10 updates to the same chat from one computer keep only 1 row!
    for (let rev = 1; rev <= 10; rev += 1) {
      await macClient.push([
        {
          id: "conv_pruned",
          kind: "conversation_delta",
          payload: { text: `Message revision ${rev}` },
          revision: rev,
          updatedAt: new Date(nowMs + rev * 1_000).toISOString(),
        },
      ]);
    }
    const prunedRows = db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM sync_envelopes WHERE record_id = 'conv_pruned'",
      )
      .get() as { cnt: number };
    assert.equal(prunedRows.cnt, 1);

    // 7. Single-chat > 250 KB splits transparently and reassembles identically on pull & backup restore!
    const largeMessages = Array.from({ length: 12 }, (_, idx) => ({
      content: `Large turn ${idx}: ` + "A".repeat(32_000),
      role: idx % 2 === 0 ? "user" : "assistant",
    }));
    const largePush = await macClient.push([
      {
        id: "conv_huge_380kb",
        kind: "conversation_delta",
        payload: { messages: largeMessages, title: "Very long thread" },
        revision: 1,
        updatedAt: new Date(nowMs + 20_000).toISOString(),
      },
    ]);
    assert.ok(largePush.accepted >= 3);
    assert.equal(largePush.skipped?.length ?? 0, 0);
    const pulledLarge = await pcClient.pull(0);
    const reassembled = pulledLarge.records.find(
      (r) => r.id === "conv_huge_380kb",
    );
    assert.ok(reassembled);
    assert.equal(reassembled.payload["title"], "Very long thread");
    assert.deepEqual(reassembled.payload["messages"], largeMessages);

    // 8. Explicit snapshot_kind persists independently of user-chosen labels & single snapshot deletion works cleanly.
    const extraSnap = await macClient.createSnapshot(
      "Automatic daily backup before travel",
      [
        {
          id: "conv_temp",
          kind: "conversation_delta",
          payload: { text: "hello" },
          revision: 1,
          updatedAt: new Date(nowMs).toISOString(),
        },
      ],
      { kind: "manual" },
    );
    const autoSnap = await macClient.createSnapshot(
      "Automatic daily backup 2026-12-27",
      [
        {
          id: "conv_temp",
          kind: "conversation_delta",
          payload: { text: "hello" },
          revision: 1,
          updatedAt: new Date(nowMs).toISOString(),
        },
      ],
      { kind: "automatic" },
    );
    assert.equal(extraSnap.kind, "manual");
    assert.equal(autoSnap.kind, "automatic");
    const listedSnaps = await macClient.listSnapshots();
    assert.equal(listedSnaps.length, 2);
    assert.equal(
      listedSnaps.find((s) => s.snapshotId === extraSnap.snapshotId)?.kind,
      "manual",
    );
    assert.equal(
      listedSnaps.find((s) => s.snapshotId === autoSnap.snapshotId)?.kind,
      "automatic",
    );
    await macClient.deleteSnapshot(extraSnap.snapshotId);
    await macClient.deleteSnapshot(autoSnap.snapshotId);
    assert.equal((await macClient.listSnapshots()).length, 0);

    // 9. Finding #7: Expired licence can STILL delete all online synced data!
    nowMs += 500 * 86_400_000; // Well past 400-day licence expiry
    await assert.rejects(() => macClient.pull(0), /401/u);
    await macClient.deleteAllSyncedData();
    const remainingEnvelopes = db
      .prepare("SELECT COUNT(*) AS cnt FROM sync_envelopes")
      .get() as { cnt: number };
    const remainingDevices = db
      .prepare("SELECT COUNT(*) AS cnt FROM sync_devices")
      .get() as { cnt: number };
    assert.equal(remainingEnvelopes.cnt, 0);
    assert.equal(remainingDevices.cnt, 0);

    // 10. Finding #7: Lapsed subscription data is automatically purged 30 days after paidThrough!
    const lapsedStart = nowMs;
    const lapsedLicence = signLicence(
      {
        deviceId: macId,
        expiresAt: lapsedStart + 10 * 86_400_000,
        issuedAt: lapsedStart,
        paidThrough: lapsedStart + 10 * 86_400_000,
        plan: "professional",
        seats: 1,
        subscriptionId: "sub_lapsed_auto",
        v: 1,
      },
      privateKey,
    );
    const lapsedClient = new SyncClientV1({
      baseUrl: "https://sync.teyrin.app",
      deviceName: "Lapsed Mac",
      fetcher: localFetch,
      keys,
      licenceToken: lapsedLicence,
      platform: "macos",
    });
    await lapsedClient.push([
      {
        id: "conv_lapsed",
        kind: "conversation_delta",
        payload: { text: "Will auto-purge after 30 days lapsed" },
        revision: 1,
        updatedAt: new Date(lapsedStart).toISOString(),
      },
    ]);
    // 25 days after paidThrough (day 35): still kept during 30-day grace window
    nowMs = lapsedStart + 35 * 86_400_000;
    await handler.runScheduled();
    assert.equal(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM sync_envelopes WHERE subscription_id = 'sub_lapsed_auto'",
          )
          .get() as { cnt: number }
      ).cnt,
      1,
    );
    // 31 days after paidThrough (day 41): automatically purged!
    nowMs = lapsedStart + 41 * 86_400_000;
    await handler.runScheduled();
    assert.equal(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM sync_envelopes WHERE subscription_id = 'sub_lapsed_auto'",
          )
          .get() as { cnt: number }
      ).cnt,
      0,
    );
    assert.equal(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM sync_subscriptions WHERE subscription_id = 'sub_lapsed_auto'",
          )
          .get() as { cnt: number }
      ).cnt,
      0,
    );
  } finally {
    db.close();
  }
});

test("Wave 7 vault device membership tracking: read-only second device join, empty typo-namespace guard, snapshot-backed vaults, revocation & deletion cleanup (InMemory & Real SQLite D1)", async () => {
  for (const mode of ["in-memory", "sqlite-d1"] as const) {
    const sqlite = mode === "sqlite-d1" ? createSqliteD1Adapter() : undefined;
    try {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      let nowMs = Date.parse("2026-12-29T17:00:00.000Z");
      const storage = sqlite
        ? new D1SyncStorageV1(sqlite.d1)
        : new InMemorySyncStorageV1();
      const handler = createSyncHandler({
        licencePublicKey: publicKey,
        now: () => nowMs,
        storage,
      });

      const localFetch: typeof fetch = async (input, init) =>
        handler.fetch(new Request(String(input), init));

      const subId = "sub_wave7_vault_members";
      const makeLicence = (
        deviceId: string,
        opts?: {
          readonly plan?: "business" | "pro";
          readonly seats?: number;
          readonly subscriptionId?: string;
        },
      ) =>
        signLicence(
          {
            deviceId,
            expiresAt: nowMs + 60 * 86_400_000,
            issuedAt: nowMs,
            paidThrough: nowMs + 60 * 86_400_000,
            plan: opts?.plan ?? "pro",
            seats: opts?.seats ?? 1,
            subscriptionId: opts?.subscriptionId ?? subId,
            v: 1,
          },
          privateKey,
        );

      const pullRaw = async (input: {
        readonly cursor?: number;
        readonly deviceId: string;
        readonly deviceName: string;
        readonly namespaceId: string;
        readonly platform: "android" | "ios" | "macos" | "windows";
        readonly subscriptionId?: string;
      }): Promise<{
        readonly envelopes: readonly unknown[];
        readonly nextCursor: number;
        readonly otherDevicesPresent: boolean;
        readonly vaultDeviceCount: number;
      }> => {
        const res = await handler.fetch(
          new Request(
            `https://sync.teyrin.app/v1/sync/pull?namespaceId=${encodeURIComponent(input.namespaceId)}&cursor=${input.cursor ?? 0}&limit=200`,
            {
              headers: {
                Authorization: `Bearer ${makeLicence(input.deviceId, {
                  ...(input.subscriptionId
                    ? { subscriptionId: input.subscriptionId }
                    : {}),
                })}`,
                "X-Teyrin-Device-Name": input.deviceName,
                "X-Teyrin-Platform": input.platform,
              },
              method: "GET",
            },
          ),
        );
        assert.equal(res.status, 200);
        return (await res.json()) as {
          readonly envelopes: readonly unknown[];
          readonly nextCursor: number;
          readonly otherDevicesPresent: boolean;
          readonly vaultDeviceCount: number;
        };
      };

      const countStoredMembers = async (
        subscriptionId: string,
        namespaceId?: string,
      ): Promise<number> => {
        const listed = await storage.listVaultMembers!(
          subscriptionId,
          namespaceId,
        );
        if (sqlite) {
          const sqlCount =
            namespaceId !== undefined
              ? (
                  sqlite.db
                    .prepare(
                      "SELECT COUNT(*) AS cnt FROM sync_vault_members WHERE subscription_id = ? AND namespace_id = ?",
                    )
                    .get(subscriptionId, namespaceId) as { cnt: number }
                ).cnt
              : (
                  sqlite.db
                    .prepare(
                      "SELECT COUNT(*) AS cnt FROM sync_vault_members WHERE subscription_id = ?",
                    )
                    .get(subscriptionId) as { cnt: number }
                ).cnt;
          assert.equal(listed.length, sqlCount);
        }
        return listed.length;
      };

      const dev1 = "11111111-1111-4111-8111-111111111111";
      const dev2 = "22222222-2222-4222-8222-222222222222";
      const phone3 = "33333333-3333-4333-8333-333333333333";

      const vaultKeys = deriveSyncKeys(generateSyncRecoveryKey());
      const typoKeys = deriveSyncKeys(generateSyncRecoveryKey());

      // 1. Device 2 probing a non-existent empty namespaceId writes ZERO rows into sync_vault_members!
      const preProbe = await pullRaw({
        deviceId: dev2,
        deviceName: "Second Mac",
        namespaceId: typoKeys.namespaceId,
        platform: "macos",
      });
      assert.deepEqual(preProbe.envelopes, []);
      assert.equal(preProbe.nextCursor, 0);
      assert.equal(preProbe.otherDevicesPresent, false);
      assert.equal(preProbe.vaultDeviceCount, 0);
      assert.equal(await countStoredMembers(subId), 0);

      // 2. Device 1 pushes vault_manifest and pulls: otherDevicesPresent === false, vaultDeviceCount === 1.
      const dev1Client = new SyncClientV1({
        baseUrl: "https://sync.teyrin.app",
        deviceName: "Primary Mac",
        fetcher: localFetch,
        keys: vaultKeys,
        licenceToken: makeLicence(dev1),
        platform: "macos",
      });
      const manifestPush = await dev1Client.push([
        {
          id: "manifest",
          kind: "vault_manifest",
          payload: { createdAt: new Date(nowMs).toISOString(), version: 1 },
          revision: 1,
          updatedAt: new Date(nowMs).toISOString(),
        },
      ]);
      assert.equal(manifestPush.accepted, 1);
      assert.equal(await countStoredMembers(subId, vaultKeys.namespaceId), 1);

      const dev1InitialPull = await pullRaw({
        deviceId: dev1,
        deviceName: "Primary Mac",
        namespaceId: vaultKeys.namespaceId,
        platform: "macos",
      });
      assert.equal(dev1InitialPull.envelopes.length, 1);
      assert.equal(dev1InitialPull.otherDevicesPresent, false);
      assert.equal(dev1InitialPull.vaultDeviceCount, 1);

      // Probing a mistyped namespaceId AFTER Vault A exists still returns 0 devices and writes 0 rows for typoKeys!
      const postTypoProbe = await pullRaw({
        deviceId: dev2,
        deviceName: "Second Mac",
        namespaceId: typoKeys.namespaceId,
        platform: "macos",
      });
      assert.deepEqual(postTypoProbe.envelopes, []);
      assert.equal(postTypoProbe.otherDevicesPresent, false);
      assert.equal(postTypoProbe.vaultDeviceCount, 0);
      assert.equal(await countStoredMembers(subId, typoKeys.namespaceId), 0);
      assert.equal(await countStoredMembers(subId, vaultKeys.namespaceId), 1);

      // 3. Device 2 calls ONLY GET /v1/sync/pull?namespaceId=...&cursor=0 (ZERO pushes!):
      //    Device 2 receives otherDevicesPresent === true, vaultDeviceCount === 2,
      //    AND Device 1's very next GET /v1/sync/pull (both cursor=0 and cursor=manifestPush.cursor)
      //    ALSO receives otherDevicesPresent === true, vaultDeviceCount === 2!
      nowMs += 5_000;
      const dev2JoinPull = await pullRaw({
        cursor: 0,
        deviceId: dev2,
        deviceName: "Second Mac",
        namespaceId: vaultKeys.namespaceId,
        platform: "macos",
      });
      assert.equal(dev2JoinPull.envelopes.length, 1);
      assert.equal(dev2JoinPull.otherDevicesPresent, true);
      assert.equal(dev2JoinPull.vaultDeviceCount, 2);
      assert.equal(await countStoredMembers(subId, vaultKeys.namespaceId), 2);

      nowMs += 5_000;
      const dev1IncrementalPull = await pullRaw({
        cursor: manifestPush.cursor,
        deviceId: dev1,
        deviceName: "Primary Mac",
        namespaceId: vaultKeys.namespaceId,
        platform: "macos",
      });
      assert.equal(dev1IncrementalPull.envelopes.length, 0);
      assert.equal(dev1IncrementalPull.nextCursor, manifestPush.cursor);
      assert.equal(dev1IncrementalPull.otherDevicesPresent, true);
      assert.equal(dev1IncrementalPull.vaultDeviceCount, 2);

      const dev1FullPull = await pullRaw({
        cursor: 0,
        deviceId: dev1,
        deviceName: "Primary Mac",
        namespaceId: vaultKeys.namespaceId,
        platform: "macos",
      });
      assert.equal(dev1FullPull.otherDevicesPresent, true);
      assert.equal(dev1FullPull.vaultDeviceCount, 2);

      // 4. Phone 3 also pulls read-only -> vaultDeviceCount === 3; revoking Phone 3 & Device 2 cleans up sync_vault_members!
      const phoneJoinPull = await pullRaw({
        cursor: 0,
        deviceId: phone3,
        deviceName: "iPhone",
        namespaceId: vaultKeys.namespaceId,
        platform: "ios",
      });
      assert.equal(phoneJoinPull.otherDevicesPresent, true);
      assert.equal(phoneJoinPull.vaultDeviceCount, 3);
      assert.equal(await countStoredMembers(subId, vaultKeys.namespaceId), 3);

      await dev1Client.revokeDevice(phone3);
      assert.equal(await countStoredMembers(subId, vaultKeys.namespaceId), 2);
      const afterPhoneRevoke = await pullRaw({
        cursor: manifestPush.cursor,
        deviceId: dev1,
        deviceName: "Primary Mac",
        namespaceId: vaultKeys.namespaceId,
        platform: "macos",
      });
      assert.equal(afterPhoneRevoke.otherDevicesPresent, true);
      assert.equal(afterPhoneRevoke.vaultDeviceCount, 2);

      await dev1Client.revokeDevice(dev2);
      assert.equal(await countStoredMembers(subId, vaultKeys.namespaceId), 1);
      const afterDev2Revoke = await pullRaw({
        cursor: manifestPush.cursor,
        deviceId: dev1,
        deviceName: "Primary Mac",
        namespaceId: vaultKeys.namespaceId,
        platform: "macos",
      });
      assert.equal(afterDev2Revoke.otherDevicesPresent, false);
      assert.equal(afterDev2Revoke.vaultDeviceCount, 1);

      // Even if another device pushed an envelope into sync_envelopes and is later revoked,
      // revoking it cleans up sync_vault_members and excludes it from active vaultDeviceCount!
      const phonePusher = "77777777-7777-4777-8777-777777777777";
      const phonePusherClient = new SyncClientV1({
        baseUrl: "https://sync.teyrin.app",
        deviceName: "Android Companion",
        fetcher: localFetch,
        keys: vaultKeys,
        licenceToken: makeLicence(phonePusher),
        platform: "android",
      });
      await phonePusherClient.push([
        {
          id: "conv_from_phone",
          kind: "conversation_delta",
          payload: { title: "Quick note" },
          revision: 1,
          updatedAt: new Date(nowMs).toISOString(),
        },
      ]);
      assert.equal(await countStoredMembers(subId, vaultKeys.namespaceId), 2);
      const beforePusherRevoke = await pullRaw({
        cursor: 0,
        deviceId: dev1,
        deviceName: "Primary Mac",
        namespaceId: vaultKeys.namespaceId,
        platform: "macos",
      });
      assert.equal(beforePusherRevoke.otherDevicesPresent, true);
      assert.equal(beforePusherRevoke.vaultDeviceCount, 2);

      await dev1Client.revokeDevice(phonePusher);
      assert.equal(await countStoredMembers(subId, vaultKeys.namespaceId), 1);
      const afterPusherRevoke = await pullRaw({
        cursor: 0,
        deviceId: dev1,
        deviceName: "Primary Mac",
        namespaceId: vaultKeys.namespaceId,
        platform: "macos",
      });
      assert.equal(afterPusherRevoke.otherDevicesPresent, false);
      assert.equal(afterPusherRevoke.vaultDeviceCount, 1);

      // Separate Worker isolate (independent D1SyncStorageV1 + createSyncHandler over the same SQLite DB)
      // sees exact membership state with zero in-memory state sharing:
      if (sqlite) {
        const isolate2Handler = createSyncHandler({
          licencePublicKey: publicKey,
          now: () => nowMs,
          storage: new D1SyncStorageV1(sqlite.d1),
        });
        const isolate3Handler = createSyncHandler({
          licencePublicKey: publicKey,
          now: () => nowMs,
          storage: new D1SyncStorageV1(sqlite.d1),
        });
        const freshComputer = "88888888-8888-4888-8888-888888888888";
        const joinViaIsolate2 = await isolate2Handler.fetch(
          new Request(
            `https://sync.teyrin.app/v1/sync/pull?namespaceId=${encodeURIComponent(vaultKeys.namespaceId)}&cursor=0&limit=200`,
            {
              headers: {
                Authorization: `Bearer ${makeLicence(freshComputer)}`,
                "X-Teyrin-Device-Name": "Studio Mac",
                "X-Teyrin-Platform": "macos",
              },
              method: "GET",
            },
          ),
        );
        const joinIso2Body = (await joinViaIsolate2.json()) as {
          readonly otherDevicesPresent: boolean;
          readonly vaultDeviceCount: number;
        };
        assert.equal(joinIso2Body.otherDevicesPresent, true);
        assert.equal(joinIso2Body.vaultDeviceCount, 2);

        const checkViaIsolate3 = await isolate3Handler.fetch(
          new Request(
            `https://sync.teyrin.app/v1/sync/pull?namespaceId=${encodeURIComponent(vaultKeys.namespaceId)}&cursor=0&limit=200`,
            {
              headers: {
                Authorization: `Bearer ${makeLicence(dev1)}`,
                "X-Teyrin-Device-Name": "Primary Mac",
                "X-Teyrin-Platform": "macos",
              },
              method: "GET",
            },
          ),
        );
        const checkIso3Body = (await checkViaIsolate3.json()) as {
          readonly otherDevicesPresent: boolean;
          readonly vaultDeviceCount: number;
        };
        assert.equal(checkIso3Body.otherDevicesPresent, true);
        assert.equal(checkIso3Body.vaultDeviceCount, 2);

        await dev1Client.revokeDevice(freshComputer);
      }

      // 5. Snapshot-only vault: uncommitted pending chunked snapshot does NOT admit members,
      //    while a completed snapshot DOES count as an existing vault!
      const snapOnlyKeys = deriveSyncKeys(generateSyncRecoveryKey());
      const startPendingRes = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/sync/snapshots/start", {
          body: JSON.stringify({
            kind: "manual",
            label: "Pending backup",
            namespaceId: snapOnlyKeys.namespaceId,
          }),
          headers: {
            Authorization: `Bearer ${makeLicence(dev1)}`,
            "Content-Type": "application/json",
            "X-Teyrin-Device-Name": "Primary Mac",
            "X-Teyrin-Platform": "macos",
          },
          method: "POST",
        }),
      );
      assert.equal(startPendingRes.status, 201);
      const startedSnap = (await startPendingRes.json()) as {
        readonly snapshotId: string;
      };

      const thirdComputer = "44444444-4444-4444-8444-444444444444";
      const pendingProbe = await pullRaw({
        deviceId: thirdComputer,
        deviceName: "Linux Desktop",
        namespaceId: snapOnlyKeys.namespaceId,
        platform: "windows",
      });
      assert.equal(pendingProbe.otherDevicesPresent, false);
      assert.equal(pendingProbe.vaultDeviceCount, 0);
      assert.equal(
        await countStoredMembers(subId, snapOnlyKeys.namespaceId),
        0,
      );

      const commitSnapRes = await handler.fetch(
        new Request(
          `https://sync.teyrin.app/v1/sync/snapshots/${encodeURIComponent(startedSnap.snapshotId)}/commit`,
          {
            body: JSON.stringify({
              namespaceId: snapOnlyKeys.namespaceId,
              recordCount: 0,
            }),
            headers: {
              Authorization: `Bearer ${makeLicence(dev1)}`,
              "Content-Type": "application/json",
              "X-Teyrin-Device-Name": "Primary Mac",
              "X-Teyrin-Platform": "macos",
            },
            method: "POST",
          },
        ),
      );
      assert.equal(commitSnapRes.status, 201);

      const committedSnapJoin = await pullRaw({
        deviceId: thirdComputer,
        deviceName: "Linux Desktop",
        namespaceId: snapOnlyKeys.namespaceId,
        platform: "windows",
      });
      assert.equal(committedSnapJoin.otherDevicesPresent, true);
      assert.equal(committedSnapJoin.vaultDeviceCount, 2);
      assert.equal(
        await countStoredMembers(subId, snapOnlyKeys.namespaceId),
        2,
      );

      // 6. Team member namespace deletion cleans up only that namespace's sync_vault_members,
      //    and full subscription deletion cleans up all sync_vault_members!
      const teamSubId = "sub_wave7_team_cleanup";
      const memberAKeys = deriveSyncKeys(generateSyncRecoveryKey());
      const memberBKeys = deriveSyncKeys(generateSyncRecoveryKey());
      const teamClientA = new SyncClientV1({
        baseUrl: "https://sync.teyrin.app",
        deviceName: "Member A Mac",
        fetcher: localFetch,
        keys: memberAKeys,
        licenceToken: makeLicence(dev1, {
          plan: "business",
          seats: 3,
          subscriptionId: teamSubId,
        }),
        platform: "macos",
      });
      const teamClientB = new SyncClientV1({
        baseUrl: "https://sync.teyrin.app",
        deviceName: "Member B Mac",
        fetcher: localFetch,
        keys: memberBKeys,
        licenceToken: makeLicence(dev2, {
          plan: "business",
          seats: 3,
          subscriptionId: teamSubId,
        }),
        platform: "macos",
      });
      await teamClientA.push([
        {
          id: "manifest",
          kind: "vault_manifest",
          payload: { version: 1 },
          revision: 1,
          updatedAt: new Date(nowMs).toISOString(),
        },
      ]);
      await teamClientB.push([
        {
          id: "manifest",
          kind: "vault_manifest",
          payload: { version: 1 },
          revision: 1,
          updatedAt: new Date(nowMs).toISOString(),
        },
      ]);
      // Member B's vault on the same Team subscription does NOT leak into Member A's vaultDeviceCount!
      const memberAPull = await handler.fetch(
        new Request(
          `https://sync.teyrin.app/v1/sync/pull?namespaceId=${encodeURIComponent(memberAKeys.namespaceId)}&cursor=0&limit=200`,
          {
            headers: {
              Authorization: `Bearer ${makeLicence(dev1, {
                plan: "business",
                seats: 3,
                subscriptionId: teamSubId,
              })}`,
              "X-Teyrin-Device-Name": "Member A Mac",
              "X-Teyrin-Platform": "macos",
            },
            method: "GET",
          },
        ),
      );
      const memberABody = (await memberAPull.json()) as {
        readonly otherDevicesPresent: boolean;
        readonly vaultDeviceCount: number;
      };
      assert.equal(memberABody.otherDevicesPresent, false);
      assert.equal(memberABody.vaultDeviceCount, 1);

      const delMemberARes = await handler.fetch(
        new Request(
          `https://sync.teyrin.app/v1/sync/data?namespaceId=${encodeURIComponent(memberAKeys.namespaceId)}`,
          {
            headers: {
              Authorization: `Bearer ${makeLicence(dev1, {
                plan: "business",
                seats: 3,
                subscriptionId: teamSubId,
              })}`,
              "X-Teyrin-Owner-Id": "team_member_a_owner_scope_001",
              "X-Teyrin-Platform": "macos",
            },
            method: "DELETE",
          },
        ),
      );
      assert.equal(delMemberARes.status, 200);
      assert.equal(
        await countStoredMembers(teamSubId, memberAKeys.namespaceId),
        0,
      );
      assert.equal(
        await countStoredMembers(teamSubId, memberBKeys.namespaceId),
        1,
      );

      // Full subscription deletion cleans up all remaining sync_vault_members for subId!
      await dev1Client.deleteAllSyncedData();
      assert.equal(await countStoredMembers(subId), 0);
    } finally {
      sqlite?.db.close();
    }
  }
});

test("Wave 7 D1SyncStorageV1 auto-migrates sync_vault_members on legacy SQLite databases initialized without the table and unions pre-existing sync_envelopes device IDs", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const rawSchema = readFileSync(
      new URL("../schema.sql", import.meta.url),
      "utf8",
    );
    const legacySchema = rawSchema.replace(
      /CREATE TABLE IF NOT EXISTS sync_vault_members[\s\S]*?\);\s*/u,
      "",
    );
    assert.equal(legacySchema.includes("sync_vault_members"), false);
    db.exec(legacySchema);

    const d1: SyncD1Database = {
      prepare(sql: string): SyncD1Statement {
        let bound: (number | string | null)[] = [];
        const stmt: SyncD1Statement = {
          bind(...values) {
            bound = [...values];
            return stmt;
          },
          async all<T>() {
            const rows = db.prepare(sql).all(...bound) as T[];
            return { results: rows };
          },
          async first<T>() {
            const row = db.prepare(sql).get(...bound) as T | undefined;
            return row ?? null;
          },
          async run() {
            const info = db.prepare(sql).run(...bound);
            return { meta: { changes: Number(info.changes ?? 0) } };
          },
        };
        return stmt;
      },
    };

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const nowMs = Date.parse("2026-12-29T18:00:00.000Z");
    const keys = deriveSyncKeys(generateSyncRecoveryKey());
    const legacyDev1 = "aaaaaaaa-1111-4111-8111-111111111111";
    const joiningDev2 = "bbbbbbbb-2222-4222-8222-222222222222";
    const subId = "sub_legacy_pre_wave7";

    // Seed a pre-Wave-7 envelope directly into sync_envelopes BEFORE sync_vault_members even exists!
    db.prepare(
      `INSERT INTO sync_envelopes
         (subscription_id, namespace_id, record_id, record_kind, revision, device_id, envelope_json, updated_at)
       VALUES (?, ?, 'manifest', 'vault_manifest', 1, ?, ?, ?)`,
    ).run(
      subId,
      keys.namespaceId,
      legacyDev1,
      JSON.stringify({
        ciphertextBase64: "AA==",
        id: "manifest",
        ivBase64: "AAAAAAAAAAAAAAAA",
        kind: "vault_manifest",
        namespaceId: keys.namespaceId,
        revision: 1,
        schemaVersion: 1,
        tagBase64: "AAAAAAAAAAAAAAAAAAAAAA==",
        updatedAt: new Date(nowMs).toISOString(),
      }),
      new Date(nowMs).toISOString(),
    );

    const storage = new D1SyncStorageV1(d1);
    const handler = createSyncHandler({
      licencePublicKey: publicKey,
      now: () => nowMs,
      storage,
    });
    const dev2Licence = signLicence(
      {
        deviceId: joiningDev2,
        expiresAt: nowMs + 30 * 86_400_000,
        issuedAt: nowMs,
        paidThrough: nowMs + 30 * 86_400_000,
        plan: "pro",
        seats: 1,
        subscriptionId: subId,
        v: 1,
      },
      privateKey,
    );

    const pullRes = await handler.fetch(
      new Request(
        `https://sync.teyrin.app/v1/sync/pull?namespaceId=${encodeURIComponent(keys.namespaceId)}&cursor=0&limit=100`,
        {
          headers: {
            Authorization: `Bearer ${dev2Licence}`,
            "X-Teyrin-Device-Name": "Joining Windows PC",
            "X-Teyrin-Platform": "windows",
          },
          method: "GET",
        },
      ),
    );
    assert.equal(pullRes.status, 200);
    const pulled = (await pullRes.json()) as {
      readonly envelopes: readonly unknown[];
      readonly otherDevicesPresent: boolean;
      readonly vaultDeviceCount: number;
    };
    assert.equal(pulled.envelopes.length, 1);
    assert.equal(pulled.otherDevicesPresent, true);
    assert.equal(pulled.vaultDeviceCount, 2);

    const migratedRows = db
      .prepare(
        "SELECT device_id FROM sync_vault_members WHERE subscription_id = ? AND namespace_id = ?",
      )
      .all(subId, keys.namespaceId) as { device_id: string }[];
    assert.deepEqual(
      migratedRows.map((r) => r.device_id),
      [joiningDev2],
    );
  } finally {
    db.close();
  }
});

test("a quick look says whether there is news, writes nothing for a known device, and still turns away a removed one", async () => {
  for (const mode of ["in-memory", "sqlite-d1"] as const) {
    const sqlite = mode === "sqlite-d1" ? createSqliteD1Adapter() : undefined;
    try {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      let nowMs = Date.parse("2026-12-31T10:00:00.000Z");
      const storage = sqlite
        ? new D1SyncStorageV1(sqlite.d1)
        : new InMemorySyncStorageV1();
      const handler = createSyncHandler({
        licencePublicKey: publicKey,
        now: () => nowMs,
        storage,
      });
      const keys = deriveSyncKeys(generateSyncRecoveryKey());
      const deviceOn = (deviceId: string, recoveryKeys = keys) =>
        new SyncClientV1({
          baseUrl: "https://sync.teyrin.app",
          deviceName: deviceId,
          fetcher: async (input, init) =>
            handler.fetch(new Request(String(input), init)),
          keys: recoveryKeys,
          licenceToken: signLicence(
            {
              deviceId,
              expiresAt: nowMs + 60 * 86_400_000,
              issuedAt: nowMs,
              paidThrough: nowMs + 60 * 86_400_000,
              plan: "pro",
              seats: 1,
              subscriptionId: "sub_quick_look",
              v: 1,
            },
            privateKey,
          ),
          platform: "macos",
        });
      const homeId = "11111111-1111-4111-8111-111111111111";
      const officeId = "22222222-2222-4222-8222-222222222222";
      const home = deviceOn(homeId);
      const office = deviceOn(officeId);

      assert.equal(await office.hasNews(0), false);
      await home.push([
        {
          id: "conv_quick",
          kind: "conversation_delta",
          payload: { text: "Hello" },
          revision: 1,
          updatedAt: new Date(nowMs).toISOString(),
        },
      ]);
      assert.equal(await office.hasNews(0), true);
      const pulled = await office.pull(0);
      assert.equal(pulled.records.length, 1);
      assert.equal(await office.hasNews(pulled.nextCursor), false);

      // Another vault's news is not this one's.
      const other = deviceOn(homeId, deriveSyncKeys(generateSyncRecoveryKey()));
      assert.equal(await other.hasNews(0), false);

      const seen = async () =>
        (await storage.listDevices("sub_quick_look")).find(
          (device) => device.deviceId === officeId,
        )?.lastSeenAt;
      const before = await seen();
      nowMs += 60_000;
      await office.hasNews(pulled.nextCursor);
      assert.equal(await seen(), before);

      await storage.revokeDevice("sub_quick_look", officeId);
      await assert.rejects(() => office.hasNews(0), /403/u);
    } finally {
      sqlite?.db.close();
    }
  }
});
