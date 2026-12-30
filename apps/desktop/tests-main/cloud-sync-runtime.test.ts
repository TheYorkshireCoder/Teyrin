import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { signLicence, verifyLicence } from "@teyrin/licensing";

import {
  CloudSyncRuntime,
  type CloudSyncDataBridgeV1,
  type CloudSyncPaidLicenceV1,
  type CloudSyncProjectRecordV1,
  type CloudSyncSkillRecordV1,
} from "../src/main/cloud-sync-runtime.js";
import type { CloudSyncConversationRecordV1 } from "../src/main/founder-runtime-executions.js";

function makeFakeEncryption() {
  return {
    decryptString(value: Buffer): string {
      return Buffer.from(value.toString("utf8"), "base64").toString("utf8");
    },
    encryptString(value: string): Buffer {
      return Buffer.from(Buffer.from(value, "utf8").toString("base64"), "utf8");
    },
  };
}

function makeFakeDataBridge() {
  const projects = new Map<string, CloudSyncProjectRecordV1>();
  const conversations = new Map<string, CloudSyncConversationRecordV1>();
  const skills = new Map<string, CloudSyncSkillRecordV1>();
  let changeNotifications = 0;

  const bridge: CloudSyncDataBridgeV1 = {
    applyConversation(record) {
      const existing = conversations.get(record.id);
      if (!existing) {
        conversations.set(record.id, record);
        return { action: "created", conversationId: record.id };
      }
      const samePrefix = (
        shorter: readonly { content: string; role: string }[],
        longer: readonly { content: string; role: string }[],
      ) =>
        shorter.length <= longer.length &&
        shorter.every(
          (m, i) =>
            m.role === longer[i]?.role && m.content === longer[i]?.content,
        );
      if (
        existing.messages.length === record.messages.length &&
        samePrefix(existing.messages, record.messages)
      ) {
        return { action: "unchanged", conversationId: record.id };
      }
      if (samePrefix(existing.messages, record.messages)) {
        conversations.set(record.id, record);
        return { action: "updated", conversationId: record.id };
      }
      if (samePrefix(record.messages, existing.messages)) {
        return { action: "unchanged", conversationId: record.id };
      }
      const conflictId = `${record.id}__sync_copy`;
      if (conversations.has(conflictId)) {
        return { action: "unchanged", conversationId: conflictId };
      }
      conversations.set(conflictId, {
        ...record,
        id: conflictId,
        title: `${record.title} (sync copy)`,
      });
      return { action: "conflict_copy", conversationId: conflictId };
    },
    applyProject(record) {
      const byName = [...projects.values()].find(
        (p) => p.name.toLowerCase() === record.name.toLowerCase(),
      );
      if (byName) {
        const changed = byName.instructions !== record.instructions;
        if (changed)
          projects.set(byName.id, { ...byName, ...record, id: byName.id });
        return { changed, localProjectId: byName.id };
      }
      const localId = `local_${record.id}`;
      projects.set(localId, { ...record, id: localId });
      return { changed: true, localProjectId: localId };
    },
    async applySkill(record) {
      const existing = skills.get(record.name);
      if (existing && existing.body === record.body) return { changed: false };
      skills.set(record.name, record);
      return { changed: true };
    },
    exportConversations() {
      return [...conversations.values()];
    },
    exportProjects() {
      return [...projects.values()];
    },
    async exportSkills() {
      return [...skills.values()];
    },
    onDataChanged() {
      changeNotifications += 1;
    },
  };

  return {
    bridge,
    conversations,
    getChangeNotifications: () => changeNotifications,
    projects,
    skills,
  };
}

function makeFakeSyncServer(publicKey: KeyObject) {
  let seq = 0;
  const envelopes: {
    readonly deviceId: string;
    readonly envelope: Record<string, unknown>;
    readonly namespaceId: string;
    readonly seq: number;
    readonly subscriptionId: string;
  }[] = [];
  const snapshots = new Map<
    string,
    {
      readonly createdAt: string;
      readonly envelopes: readonly Record<string, unknown>[];
      readonly expiresAt: string;
      readonly label: string;
      readonly namespaceId: string;
      readonly snapshotId: string;
      readonly subscriptionId: string;
    }
  >();
  const deleteRequests: {
    readonly namespaceId: string | null;
    readonly ownerId: string | null;
  }[] = [];
  const devices = new Map<
    string,
    {
      readonly deviceId: string;
      lastSeenAt: string;
      name: string;
      platform: string;
      revoked: boolean;
    }
  >();

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const auth = headers.get("Authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/u, "");
    const licence = verifyLicence(token, publicKey);
    if (!licence)
      return Response.json({ error: "invalid_licence" }, { status: 401 });

    const devKey = `${licence.subscriptionId}:${licence.deviceId}`;
    const existingDevice = devices.get(devKey);
    if (existingDevice?.revoked) {
      return Response.json({ error: "device_revoked" }, { status: 403 });
    }
    devices.set(devKey, {
      deviceId: licence.deviceId,
      lastSeenAt: new Date().toISOString(),
      name: headers.get("X-Teyrin-Device-Name") ?? "Computer",
      platform: headers.get("X-Teyrin-Platform") ?? "macos",
      revoked: false,
    });

    if (init?.method === "POST" && url.pathname === "/v1/sync/push") {
      const body = JSON.parse(String(init.body)) as {
        readonly envelopes: readonly Record<string, unknown>[];
        readonly namespaceId: string;
      };
      for (const env of body.envelopes) {
        seq += 1;
        envelopes.push({
          deviceId: licence.deviceId,
          envelope: env,
          namespaceId: body.namespaceId,
          seq,
          subscriptionId: licence.subscriptionId,
        });
      }
      return Response.json({ accepted: body.envelopes.length, cursor: seq });
    }

    if (init?.method === "GET" && url.pathname === "/v1/sync/pull") {
      const ns = url.searchParams.get("namespaceId") ?? "";
      const cursor = Number(url.searchParams.get("cursor") ?? "0");
      const matching = envelopes.filter(
        (e) =>
          e.subscriptionId === licence.subscriptionId &&
          e.namespaceId === ns &&
          e.seq > cursor,
      );
      const nextCursor = matching.at(-1)?.seq ?? cursor;
      return Response.json({
        envelopes: matching.map((m) => m.envelope),
        nextCursor,
      });
    }

    if (init?.method === "POST" && url.pathname === "/v1/sync/snapshots") {
      const body = JSON.parse(String(init.body)) as {
        readonly envelopes: readonly Record<string, unknown>[];
        readonly label: string;
        readonly namespaceId: string;
      };
      const snapshotId = `snap_${snapshots.size + 1}`;
      const createdAt = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
      snapshots.set(snapshotId, {
        createdAt,
        envelopes: body.envelopes,
        expiresAt,
        label: body.label,
        namespaceId: body.namespaceId,
        snapshotId,
        subscriptionId: licence.subscriptionId,
      });
      return Response.json(
        {
          createdAt,
          expiresAt,
          label: body.label,
          recordCount: body.envelopes.length,
          snapshotId,
        },
        { status: 201 },
      );
    }

    if (init?.method === "GET" && url.pathname === "/v1/sync/snapshots") {
      const ns = url.searchParams.get("namespaceId") ?? "";
      const list = [...snapshots.values()]
        .filter(
          (s) =>
            s.subscriptionId === licence.subscriptionId && s.namespaceId === ns,
        )
        .map(
          ({ createdAt, envelopes: envs, expiresAt, label, snapshotId }) => ({
            createdAt,
            expiresAt,
            label,
            recordCount: envs.length,
            snapshotId,
          }),
        );
      return Response.json({ snapshots: list });
    }

    const snapMatch = /^\/v1\/sync\/snapshots\/([^/]+)$/u.exec(url.pathname);
    if (init?.method === "GET" && snapMatch?.[1]) {
      const snap = snapshots.get(snapMatch[1]);
      if (!snap) return Response.json({ error: "not_found" }, { status: 404 });
      return Response.json({ envelopes: snap.envelopes });
    }

    if (init?.method === "GET" && url.pathname === "/v1/sync/devices") {
      return Response.json({
        devices: [...devices.entries()]
          .filter(([k]) => k.startsWith(`${licence.subscriptionId}:`))
          .map(([, d]) => d),
      });
    }

    if (init?.method === "POST" && url.pathname === "/v1/sync/devices/revoke") {
      const body = JSON.parse(String(init.body)) as {
        readonly deviceId: string;
      };
      const target = devices.get(`${licence.subscriptionId}:${body.deviceId}`);
      if (target) target.revoked = true;
      return Response.json({ ok: true });
    }

    if (init?.method === "DELETE" && url.pathname === "/v1/sync/data") {
      deleteRequests.push({
        namespaceId: url.searchParams.get("namespaceId"),
        ownerId: headers.get("X-Teyrin-Owner-Id"),
      });
      envelopes.length = 0;
      snapshots.clear();
      devices.clear();
      return Response.json({ deleted: true, ok: true });
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  };

  return { deleteRequests, devices, envelopes, fetcher, snapshots };
}

test("CloudSyncRuntime: two-PC encrypted sync, secret skip, conflict preservation, backups, device revocation, and cloud deletion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-cloud-sync-test-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const server = makeFakeSyncServer(publicKey);
    const nowMs = Date.parse("2026-12-27T09:00:00.000Z");

    const makePaidLicence = (deviceId: string): CloudSyncPaidLicenceV1 => ({
      deviceId,
      planId: "cloud_sync",
      planName: "Cloud Sync",
      state: "active",
      token: signLicence(
        {
          deviceId,
          expiresAt: nowMs + 30 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "cloud_sync",
          seats: 1,
          subscriptionId: "sub_sync_e2e",
          v: 1,
        },
        privateKey,
      ),
    });

    const macId = "11111111-1111-4111-8111-111111111111";
    const pcId = "22222222-2222-4222-8222-222222222222";

    // Free user cannot enable Cloud Sync.
    const freeBridge = makeFakeDataBridge();
    const freeRuntime = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: "https://sync.teyrin.app" },
      dataBridge: freeBridge.bridge,
      deviceName: "Free Mac",
      encryption: makeFakeEncryption(),
      fetcher: server.fetcher,
      file: join(dir, "free.enc"),
      getPaidLicence: async () => undefined,
      now: () => nowMs,
      platform: "macos",
    });
    const freeStatus = await freeRuntime.status();
    assert.equal(freeStatus.hasPaidPlan, false);
    await assert.rejects(
      () => freeRuntime.setupNewVault(),
      /Cloud Sync requires/u,
    );

    // Computer 1 (Office Mac) has a project, a clean chat, a chat with an API key, and a custom skill.
    const macData = makeFakeDataBridge();
    macData.projects.set("proj_kitchen", {
      archived: false,
      id: "proj_kitchen",
      instructions: "Always quote in GBP with VAT.",
      name: "Kitchen Refit",
      updatedAt: "2026-12-27T08:50:00.000Z",
    });
    macData.conversations.set("conv_kitchen", {
      archived: false,
      id: "conv_kitchen",
      messages: [
        { content: "Compare the three builder quotes", role: "user" },
        {
          content: "Harlow & Sons is £18,750 including skip hire.",
          role: "assistant",
        },
      ],
      pinned: true,
      projectId: "proj_kitchen",
      title: "Builder quotes",
      updatedAt: "2026-12-27T08:55:00.000Z",
    });
    const fakeKey = ["sk", "proj", "1234567890abcdef1234567890"].join("-");
    macData.conversations.set("conv_secret", {
      archived: false,
      id: "conv_secret",
      messages: [{ content: `Here is my key: ${fakeKey}`, role: "user" }],
      pinned: false,
      projectId: null,
      title: "Accidental key paste",
      updatedAt: "2026-12-27T08:56:00.000Z",
    });
    macData.skills.set("uk-qs-check", {
      body: "Verify JCT rates and provisional sums.",
      category: "Surveying",
      description: "Checks tender returns",
      enabled: true,
      inputs: [],
      name: "uk-qs-check",
      title: "UK QS Check",
    });

    const macRuntime = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: "https://sync.teyrin.app" },
      dataBridge: macData.bridge,
      deviceName: "Office Mac",
      encryption: makeFakeEncryption(),
      fetcher: server.fetcher,
      file: join(dir, "mac.enc"),
      getPaidLicence: async () => makePaidLicence(macId),
      now: () => nowMs,
      platform: "macos",
    });

    const setup = await macRuntime.setupNewVault();
    assert.ok(setup.recoveryKey.length >= 20);
    assert.equal(setup.status.enabled, true);
    assert.equal(setup.syncResult.pushed, 3); // project + clean chat + skill
    assert.equal(setup.syncResult.skipped.length, 1);
    assert.equal(setup.syncResult.skipped[0]?.id, "conv_secret");
    assert.equal(
      JSON.stringify(server.envelopes).includes("Harlow & Sons"),
      false,
      "Plaintext must NEVER appear on sync server",
    );

    // Computer 2 (Home Windows PC) connects with the same recovery key and pulls everything!
    const pcData = makeFakeDataBridge();
    const pcRuntime = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: "https://sync.teyrin.app" },
      dataBridge: pcData.bridge,
      deviceName: "Home Windows PC",
      encryption: makeFakeEncryption(),
      fetcher: server.fetcher,
      file: join(dir, "pc.enc"),
      getPaidLicence: async () => makePaidLicence(pcId),
      now: () => nowMs,
      platform: "windows",
    });

    const connected = await pcRuntime.connectExistingVault(setup.recoveryKey);
    assert.equal(connected.syncResult.pulled, 3);
    assert.equal(pcData.projects.size, 1);
    const pcProject = [...pcData.projects.values()][0]!;
    assert.equal(pcProject.name, "Kitchen Refit");
    assert.equal(
      pcData.conversations.get("conv_kitchen")?.projectId,
      pcProject.id,
    );
    assert.equal(pcData.conversations.has("conv_secret"), false);
    assert.equal(pcData.skills.get("uk-qs-check")?.title, "UK QS Check");
    assert.ok(pcData.getChangeNotifications() >= 1);

    // Offline conflict test: both Mac and PC append DIFFERENT messages to conv_kitchen!
    macData.conversations.set("conv_kitchen", {
      ...macData.conversations.get("conv_kitchen")!,
      messages: [
        ...macData.conversations.get("conv_kitchen")!.messages,
        { content: "Office Mac note: confirm plastering spec", role: "user" },
      ],
      updatedAt: "2026-12-27T09:05:00.000Z",
    });
    pcData.conversations.set("conv_kitchen", {
      ...pcData.conversations.get("conv_kitchen")!,
      messages: [
        ...pcData.conversations.get("conv_kitchen")!.messages,
        { content: "Home PC note: ask for fixed start date", role: "user" },
      ],
      updatedAt: "2026-12-27T09:06:00.000Z",
    });

    await macRuntime.syncNow();
    const pcConflictSync = await pcRuntime.syncNow();
    assert.equal(pcConflictSync.conflicts, 1);
    assert.ok(pcData.conversations.has("conv_kitchen"));
    assert.ok(pcData.conversations.has("conv_kitchen__sync_copy"));

    // Encrypted cloud backup creation & restore!
    const snap = await macRuntime.createBackup("Before client meeting");
    assert.equal(snap.label, "Before client meeting");
    assert.equal(snap.skipped?.length, 1); // secret chat skipped from backup too!
    const snaps = await macRuntime.listBackups();
    assert.ok(
      snaps.some((s) => s.label === "Before client meeting"),
      "Manual backup must be listed",
    );
    assert.ok(
      snaps.some((s) => s.label.startsWith("Automatic daily backup")),
      "Automatic daily backup must also be created",
    );
    const restored = await macRuntime.restoreBackup(snap.snapshotId);
    assert.equal(typeof restored.restoredConversations, "number");

    // Device listing & remote revocation!
    const devicesBefore = await macRuntime.listDevices();
    assert.equal(devicesBefore.length, 2);
    assert.equal(
      devicesBefore.find((d) => d.deviceId === macId)?.isCurrentDevice,
      true,
    );
    const devicesAfter = await macRuntime.revokeDevice(pcId);
    assert.equal(devicesAfter.find((d) => d.deviceId === pcId)?.revoked, true);
    await assert.rejects(() => pcRuntime.syncNow(), /403/u);

    // Delete all synced cloud data wipes server & disables locally, preserving local data!
    const afterDelete = await macRuntime.deleteAllCloudData();
    assert.equal(afterDelete.enabled, false);
    assert.equal(server.envelopes.length, 0);
    assert.equal(server.snapshots.size, 0);
    assert.equal(macData.conversations.has("conv_kitchen"), true);
    assert.match(
      server.deleteRequests[0]?.namespaceId ?? "",
      /^[0-9a-f]{40}$/u,
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Finding 5 & Photo Strip: CloudSyncRuntime exports private connector taint monotonically and strips legacy data:image blobs from synced chats", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-cloud-sync-taint-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const server = makeFakeSyncServer(publicKey);
    const nowMs = Date.parse("2026-12-29T11:00:00.000Z");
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
          subscriptionId: "sub_taint_test",
          v: 1,
        },
        privateKey,
      ),
    });

    const macData = makeFakeDataBridge();
    const tinyPngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const legacyGalleryMarkdown = [
      "Yes, dogs are welcome on leads in the grounds.",
      "```teyrin-gallery",
      JSON.stringify({
        images: [
          {
            alt: "Alnwick Castle",
            dataUrl: `data:image/png;base64,${tinyPngBase64}`,
            thumbDataUrl: `data:image/png;base64,${tinyPngBase64}`,
            url: "https://upload.wikimedia.org/wikipedia/commons/a/a1/Alnwick_Castle.jpg",
          },
        ],
        schemaVersion: 1,
      }),
      "```",
    ].join("\n");

    // 1. Conversation with private connector citations + legacy data:image gallery
    macData.conversations.set("conv_payroll_mail", {
      archived: false,
      hasPrivateConnectorData: true,
      hasUntrustedExternalContent: true,
      id: "conv_payroll_mail",
      messages: [
        { content: "Check my latest payroll email", role: "user" },
        {
          citations: [
            {
              id: "microsoft.0123456789abcdef",
              locator: "teyrin-service://microsoft/msg-42",
              title: "Microsoft 365 · Payroll Q4",
            },
          ],
          content: `Found salary 41250 Smith.\n${legacyGalleryMarkdown}`,
          role: "assistant",
          sensitivity: "confidential",
          sourceTrust: "external",
        },
      ],
      pinned: false,
      projectId: null,
      title: "Payroll mail",
      updatedAt: "2026-12-29T11:01:00.000Z",
    });

    const macRuntime = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: "https://sync.teyrin.app" },
      dataBridge: macData.bridge,
      deviceName: "Office Mac",
      encryption: makeFakeEncryption(),
      fetcher: server.fetcher,
      file: join(dir, "mac.enc"),
      getPaidLicence: async () =>
        makePaid("11111111-1111-4111-8111-111111111111"),
      now: () => nowMs,
      platform: "macos",
    });
    const setup = await macRuntime.setupNewVault();

    // Verify encrypted conversation_delta pushed to Cloud Sync carries BOTH taint flags AND zero data:image!
    const { decryptSyncRecord, deriveSyncKeys } =
      await import("@teyrin/cloud-sync");
    const syncKeys = deriveSyncKeys(setup.recoveryKey);
    const decryptedEnvelopes = server.envelopes.map((entry) =>
      decryptSyncRecord(
        syncKeys,
        entry.envelope as unknown as Parameters<typeof decryptSyncRecord>[1],
      ),
    );
    const convDelta = decryptedEnvelopes.find(
      (rec) =>
        rec.kind === "conversation_delta" && rec.id === "conv_payroll_mail",
    );
    assert.ok(convDelta, "Expected exported conversation_delta record");
    assert.equal(convDelta.payload["hasPrivateConnectorData"], true);
    assert.equal(convDelta.payload["hasUntrustedExternalContent"], true);
    const serialized = JSON.stringify(convDelta.payload);
    assert.equal(
      serialized.includes("data:image"),
      false,
      "Synced conversation_delta must NEVER contain base64 data:image blobs",
    );
    assert.equal(
      serialized.includes(
        "https://upload.wikimedia.org/wikipedia/commons/a/a1/Alnwick_Castle.jpg",
      ),
      true,
      "Validated HTTPS Wikimedia URL must remain intact",
    );

    // 2. Second computer pulls -> receives BOTH taint flags monotonically!
    const pcData = makeFakeDataBridge();
    const pcRuntime = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: "https://sync.teyrin.app" },
      dataBridge: pcData.bridge,
      deviceName: "Home PC",
      encryption: makeFakeEncryption(),
      fetcher: server.fetcher,
      file: join(dir, "pc.enc"),
      getPaidLicence: async () =>
        makePaid("22222222-2222-4222-8222-222222222222"),
      now: () => nowMs + 1_000,
      platform: "windows",
    });
    await pcRuntime.connectExistingVault(setup.recoveryKey);
    const pulledConv = pcData.conversations.get("conv_payroll_mail");
    assert.ok(pulledConv);
    assert.equal(pulledConv.hasPrivateConnectorData, true);
    assert.equal(pulledConv.hasUntrustedExternalContent, true);
    assert.equal(
      JSON.stringify(pulledConv.messages).includes("data:image"),
      false,
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Region & Units preferences sync via favourite_models:prefs_regional_v1 with LWW and ignore pristine defaults", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-cloud-regional-sync-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const server = makeFakeSyncServer(publicKey);
  const nowMs = Date.parse("2026-12-30T10:00:00.000Z");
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
        subscriptionId: "sub_regional_test",
        v: 1,
      },
      privateKey,
    ),
  });
  try {
    let macPrefs: {
      currencyDisplay: "AUD" | "AUTO" | "CAD" | "EUR" | "GBP" | "USD";
      dateFormat: "auto" | "dmy" | "iso" | "mdy";
      regionCountry: string;
      schemaVersion: 1;
      unitSystem: "auto" | "metric" | "uk" | "us";
      updatedAt?: string;
    } = {
      currencyDisplay: "AUTO",
      dateFormat: "auto",
      regionCountry: "AUTO",
      schemaVersion: 1,
      unitSystem: "auto",
    };
    const makeBridge = (
      get: () => typeof macPrefs,
      set: (p: typeof macPrefs) => void,
    ): CloudSyncDataBridgeV1 => ({
      ...makeFakeDataBridge().bridge,
      applyRegionalPreferences(remote) {
        const cur = get();
        const remoteMs = remote.updatedAt ? Date.parse(remote.updatedAt) : NaN;
        const localMs = cur.updatedAt ? Date.parse(cur.updatedAt) : 0;
        if (!Number.isFinite(remoteMs) || remoteMs <= localMs) {
          return { changed: false, keptLocal: true };
        }
        set({ ...remote });
        return { changed: true };
      },
      exportRegionalPreferences: () => get(),
    });

    // 1. Pristine default (no updatedAt) emits zero regional sync records.
    const mac = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: "https://sync.teyrin.app" },
      dataBridge: makeBridge(
        () => macPrefs,
        (next) => {
          macPrefs = next;
        },
      ),
      deviceName: "Mac",
      encryption: makeFakeEncryption(),
      fetcher: server.fetcher,
      file: join(dir, "mac.enc"),
      getPaidLicence: async () =>
        makePaid("11111111-1111-4111-8111-111111111111"),
      now: () => nowMs,
      platform: "macos",
    });
    const setup = await mac.setupNewVault();
    const { decryptSyncRecord, deriveSyncKeys } =
      await import("@teyrin/cloud-sync");
    const syncKeys = deriveSyncKeys(setup.recoveryKey);
    const decryptAll = () =>
      server.envelopes.map((entry) =>
        decryptSyncRecord(
          syncKeys,
          entry.envelope as unknown as Parameters<typeof decryptSyncRecord>[1],
        ),
      );
    assert.equal(
      decryptAll().some((rec) => rec.id === "prefs_regional_v1"),
      false,
    );

    // 2. Saving preferences on Mac pushes favourite_models:prefs_regional_v1.
    macPrefs = {
      currencyDisplay: "GBP",
      dateFormat: "dmy",
      regionCountry: "GB",
      schemaVersion: 1,
      unitSystem: "uk",
      updatedAt: "2026-12-30T10:05:00.000Z",
    };
    await mac.syncNow();
    assert.equal(
      decryptAll().some(
        (rec) =>
          rec.kind === "favourite_models" && rec.id === "prefs_regional_v1",
      ),
      true,
    );

    // 3. Second device (Android/PC) with untouched defaults pulls GB/UK/GBP/dmy cleanly.
    let pcPrefs: typeof macPrefs = {
      currencyDisplay: "AUTO",
      dateFormat: "auto",
      regionCountry: "AUTO",
      schemaVersion: 1,
      unitSystem: "auto",
    };
    const pc = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: "https://sync.teyrin.app" },
      dataBridge: makeBridge(
        () => pcPrefs,
        (next) => {
          pcPrefs = next;
        },
      ),
      deviceName: "Phone",
      encryption: makeFakeEncryption(),
      fetcher: server.fetcher,
      file: join(dir, "pc.enc"),
      getPaidLicence: async () =>
        makePaid("22222222-2222-4222-8222-222222222222"),
      now: () => nowMs + 1_000,
      platform: "windows",
    });
    await pc.connectExistingVault(setup.recoveryKey);
    assert.equal(pcPrefs.currencyDisplay, "GBP");
    assert.equal(pcPrefs.unitSystem, "uk");
    assert.equal(pcPrefs.regionCountry, "GB");
    assert.equal(pcPrefs.dateFormat, "dmy");
    assert.equal(pcPrefs.updatedAt, "2026-12-30T10:05:00.000Z");

    // 4. Newer update on second device wins on Mac; older Mac update does not overwrite.
    const envelopesBefore = server.envelopes.length;
    await pc.syncNow();
    assert.equal(
      server.envelopes.length,
      envelopesBefore,
      "Pulled preferences must not echo-push back",
    );

    pcPrefs = {
      currencyDisplay: "EUR",
      dateFormat: "iso",
      regionCountry: "DE",
      schemaVersion: 1,
      unitSystem: "metric",
      updatedAt: "2026-12-30T10:10:00.000Z",
    };
    await pc.syncNow();
    await mac.syncNow();
    assert.equal(macPrefs.currencyDisplay, "EUR");
    assert.equal(macPrefs.unitSystem, "metric");
    assert.equal(macPrefs.regionCountry, "DE");
    assert.equal(macPrefs.dateFormat, "iso");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("autoSetupOnFirstSubscription enables sync once, tracks recovery reminder, respects manual disable and other active devices", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-cloud-sync-auto-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const server = makeFakeSyncServer(publicKey);
  const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);
  const dev1 = "11111111-1111-4111-8111-111111111111";
  const dev2 = "22222222-2222-4222-8222-222222222222";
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
        subscriptionId: "sub_auto_setup_test",
        v: 1,
      },
      privateKey,
    ),
  });
  try {
    // 1. Fresh first paid activation enables Cloud Sync and sets recoveryKeyBackupPending.
    const pc1 = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: "https://sync.teyrin.app" },
      dataBridge: makeFakeDataBridge().bridge,
      deviceName: "Mac",
      encryption: makeFakeEncryption(),
      fetcher: server.fetcher,
      file: join(dir, "pc1.enc"),
      getPaidLicence: async () => makePaid(dev1),
      now: () => nowMs,
      platform: "macos",
    });
    // Someone who has not been told what the plan covers is left alone.
    const early = await pc1.autoSetupOnFirstSubscription();
    assert.equal(early.autoEnabled, false);
    assert.equal(early.status.planAgreed, false);
    await pc1.agreeToPlan();

    const first = await pc1.autoSetupOnFirstSubscription();
    assert.equal(first.autoEnabled, true);
    assert.equal(first.status.enabled, true);
    assert.equal(first.status.planAgreed, true);
    // Subscribing is the yes for model keys and connections too.
    assert.equal(first.status.syncProviderKeys, true);
    assert.equal((await pc1.readConnectionSharing()).all, true);
    assert.equal(first.status.recoveryKeyBackupPending, true);

    // Calling again is a no-op.
    const second = await pc1.autoSetupOnFirstSubscription();
    assert.equal(second.autoEnabled, false);
    assert.equal(second.status.recoveryKeyBackupPending, true);

    // Dismissing reminder clears recoveryKeyBackupPending.
    const acked = await pc1.acknowledgeRecoveryKeyBackup();
    assert.equal(acked.recoveryKeyBackupPending ?? false, false);

    // After manual disable, auto-setup MUST NOT turn sync back on.
    const disabled = await pc1.disableOnThisComputer();
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.manuallyDisabled, true);
    const afterDisable = await pc1.autoSetupOnFirstSubscription();
    assert.equal(afterDisable.autoEnabled, false);
    assert.equal(afterDisable.status.enabled, false);

    // 2. A second computer under the same subscription sees active dev1 on server -> does NOT create conflicting vault.
    const pc2 = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: "https://sync.teyrin.app" },
      dataBridge: makeFakeDataBridge().bridge,
      deviceName: "Laptop",
      encryption: makeFakeEncryption(),
      fetcher: server.fetcher,
      file: join(dir, "pc2.enc"),
      getPaidLicence: async () => makePaid(dev2),
      now: () => nowMs + 1_000,
      platform: "macos",
    });
    await pc2.agreeToPlan();
    const pc2Result = await pc2.autoSetupOnFirstSubscription();
    assert.equal(pc2Result.autoEnabled, false);
    assert.equal(pc2Result.status.enabled, false);
    // So the plan screen can ask for the other device's code.
    assert.equal(pc2Result.status.chatsOnAnotherDevice, true);

    // Review Finding 2: a 0.10.29-shaped saved file with enabled: false and no
    // manuallyDisabled field MUST be treated as opted out and stay off on renewal.
    const legacyDir = mkdtempSync(join(tmpdir(), "teyrin-cloud-sync-legacy-"));
    try {
      const legacyEnc = makeFakeEncryption();
      const legacyStatePath = join(legacyDir, "cloud-sync.enc");
      const legacyJson = JSON.stringify({
        conversationTaint: {},
        cursor: 0,
        enabled: false,
        knownSyncedProviderKeys: {},
        ownerScopeShared: false,
        schemaVersion: 1,
      });
      const { writeFileSync } = await import("node:fs");
      writeFileSync(legacyStatePath, legacyEnc.encryptString(legacyJson));
      const dev3 = "33333333-3333-4333-8333-333333333333";
      const legacyRuntime = await CloudSyncRuntime.create({
        channel: { schemaVersion: 1, serviceUrl: "https://sync.teyrin.app" },
        dataBridge: makeFakeDataBridge().bridge,
        deviceName: "Legacy Mac",
        encryption: legacyEnc,
        fetcher: server.fetcher,
        file: legacyStatePath,
        getPaidLicence: async () => makePaid(dev3),
        now: () => nowMs + 2_000,
        platform: "macos",
      });
      const legacyStatus = await legacyRuntime.status();
      assert.equal(legacyStatus.enabled, false);
      assert.equal(legacyStatus.manuallyDisabled, true);
      const afterRenewal = await legacyRuntime.autoSetupOnFirstSubscription();
      assert.equal(afterRenewal.autoEnabled, false);
      assert.equal(afterRenewal.status.enabled, false);
      // Until they say yes to everything the plan covers now.
      await legacyRuntime.agreeToPlan({ everything: true });
      assert.equal((await legacyRuntime.status()).manuallyDisabled, undefined);
    } finally {
      rmSync(legacyDir, { force: true, recursive: true });
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a no is remembered after subscribing, and a paired phone links itself once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-cloud-plan-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const server = makeFakeSyncServer(publicKey);
  const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);
  const encryption = makeFakeEncryption();
  const licence = (
    deviceId: string,
    planId: CloudSyncPaidLicenceV1["planId"],
  ): CloudSyncPaidLicenceV1 => ({
    deviceId,
    planId,
    planName: "Plan",
    state: "active",
    token: signLicence(
      {
        deviceId,
        expiresAt: nowMs + 30 * 86_400_000,
        issuedAt: nowMs,
        paidThrough: nowMs + 30 * 86_400_000,
        plan: planId,
        seats: planId === "business" ? 3 : 1,
        subscriptionId: `sub_${planId}`,
        v: 1,
      },
      privateKey,
    ),
  });
  const open = (
    name: string,
    paid: () => CloudSyncPaidLicenceV1 | undefined,
  ): Promise<CloudSyncRuntime> =>
    CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: "https://sync.teyrin.app" },
      dataBridge: makeFakeDataBridge().bridge,
      deviceName: name,
      encryption,
      fetcher: server.fetcher,
      file: join(dir, `${name}.enc`),
      getPaidLicence: async () => paid(),
      now: () => nowMs,
      platform: "macos",
    });
  const dev1 = "11111111-1111-4111-8111-111111111111";
  const dev2 = "22222222-2222-4222-8222-222222222222";
  try {
    // Something saved before there was a plan must not read as "turned off".
    let paid: CloudSyncPaidLicenceV1 | undefined = undefined;
    await (await open("mac", () => paid)).getCloudOwnerId();
    const mac = await open("mac", () => paid);
    assert.equal((await mac.status()).manuallyDisabled, undefined);
    assert.equal(await mac.linkPhoneOnce("phone-1"), false);

    // They press Subscribe, then the payment arrives.
    await mac.agreeToPlan();
    paid = licence(dev1, "pro");
    assert.equal((await mac.autoSetupOnFirstSubscription()).autoEnabled, true);
    assert.equal(await mac.linkPhoneOnce("phone-1"), true);
    assert.equal(await mac.linkPhoneOnce("phone-1"), false);
    assert.equal(await mac.linkPhoneOnce("phone-2"), true);

    // Turned off by hand, then the app restarts and the plan renews.
    await mac.setSyncProviderKeys(false);
    await mac.saveConnectionSharing({ all: false, except: [], toDelete: [] });
    await mac.syncNow();
    const restarted = await open("mac", () => paid);
    await restarted.agreeToPlan();
    await restarted.autoSetupOnFirstSubscription();
    assert.equal((await restarted.status()).syncProviderKeys, false);
    assert.equal((await restarted.readConnectionSharing()).all, false);
    assert.equal(await restarted.linkPhoneOnce("phone-1"), false);

    // On a team, the other devices are colleagues', so theirs still starts.
    const boss = await open("boss", () => licence(dev1, "business"));
    await boss.agreeToPlan();
    assert.equal((await boss.autoSetupOnFirstSubscription()).autoEnabled, true);
    const colleague = await open("colleague", () => licence(dev2, "business"));
    await colleague.agreeToPlan();
    const theirs = await colleague.autoSetupOnFirstSubscription();
    assert.equal(theirs.autoEnabled, true);
    assert.notEqual(
      await colleague.getCloudOwnerId(),
      await boss.getCloudOwnerId(),
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
