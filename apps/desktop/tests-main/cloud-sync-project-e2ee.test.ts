import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  deriveSyncKeys,
  encryptSyncRecord,
  type EncryptedSyncEnvelopeV1,
  type SyncPlaintextRecordV1,
} from "@teyrin/cloud-sync";
import { signLicence, verifyLicence } from "@teyrin/licensing";

import {
  CloudSyncRuntime,
  type CloudSyncDataBridgeV1,
  type CloudSyncPaidLicenceV1,
  type CloudSyncProjectRecordV1,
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

function mobileProjectRecordId(projectId: string): string {
  const hash = createHash("sha256").update(projectId, "utf8").digest("hex");
  return `proj_${hash.slice(0, 24)}`;
}

function makeFakeBridge() {
  const projects = new Map<string, CloudSyncProjectRecordV1>();
  const conversations = new Map<string, CloudSyncConversationRecordV1>();
  let nextLocalProjectNumber = 1;

  const bridge: CloudSyncDataBridgeV1 = {
    applyConversation(record) {
      const existing = conversations.get(record.id);
      if (
        existing &&
        existing.projectId === record.projectId &&
        existing.messages.length === record.messages.length
      ) {
        return { action: "unchanged", conversationId: record.id };
      }
      conversations.set(record.id, record);
      return {
        action: existing ? "updated" : "created",
        conversationId: record.id,
      };
    },
    applyProject(record) {
      const existing = [...projects.values()].find(
        (p) => p.name.trim().toLowerCase() === record.name.trim().toLowerCase(),
      );
      if (existing) {
        const nextPreferredModelId = record.preserveUnspecifiedPreferences
          ? existing.preferredModelId
          : record.preferredModelId;
        const nextPreferredRouteId = record.preserveUnspecifiedPreferences
          ? existing.preferredRouteId
          : record.preferredRouteId;
        const changed =
          existing.instructions !== record.instructions ||
          existing.archived !== record.archived ||
          existing.preferredModelId !== nextPreferredModelId ||
          existing.preferredRouteId !== nextPreferredRouteId;
        if (changed) {
          projects.set(existing.id, {
            ...existing,
            archived: record.archived,
            instructions: record.instructions,
            ...(nextPreferredModelId
              ? { preferredModelId: nextPreferredModelId }
              : {}),
            ...(nextPreferredRouteId
              ? { preferredRouteId: nextPreferredRouteId }
              : {}),
            updatedAt: record.updatedAt,
          });
        }
        return { changed, localProjectId: existing.id };
      }
      const localId = `local_proj_${nextLocalProjectNumber}`;
      nextLocalProjectNumber += 1;
      projects.set(localId, {
        archived: record.archived,
        id: localId,
        instructions: record.instructions,
        name: record.name,
        ...(record.preferredModelId
          ? { preferredModelId: record.preferredModelId }
          : {}),
        ...(record.preferredRouteId
          ? { preferredRouteId: record.preferredRouteId }
          : {}),
        updatedAt: record.updatedAt,
      });
      return { changed: true, localProjectId: localId };
    },
    applySkill: async () => ({ changed: false }),
    exportConversations: () => [...conversations.values()],
    exportProjects: () => [...projects.values()],
    exportSkills: async () => [],
  };

  return { bridge, conversations, projects };
}

function makeStatefulSyncServer(publicKey: KeyObject) {
  let seq = 0;
  const envelopes: {
    readonly envelope: EncryptedSyncEnvelopeV1;
    readonly namespaceId: string;
    readonly seq: number;
    readonly subscriptionId: string;
  }[] = [];
  const pushedBatches: readonly EncryptedSyncEnvelopeV1[][] = [];

  const injectRemoteRecord = (
    subscriptionId: string,
    recoveryKey: string,
    record: SyncPlaintextRecordV1,
  ) => {
    const keys = deriveSyncKeys(recoveryKey);
    const envelope = encryptSyncRecord(keys, record);
    seq += 1;
    envelopes.push({
      envelope,
      namespaceId: keys.namespaceId,
      seq,
      subscriptionId,
    });
  };

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const token = (headers.get("Authorization") ?? "").replace(
      /^Bearer\s+/u,
      "",
    );
    const licence = verifyLicence(token, publicKey);
    if (!licence) {
      return Response.json({ error: "invalid_licence" }, { status: 401 });
    }

    if (init?.method === "POST" && url.pathname === "/v1/sync/push") {
      const body = JSON.parse(String(init.body)) as {
        readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
        readonly namespaceId: string;
      };
      (pushedBatches as EncryptedSyncEnvelopeV1[][]).push([...body.envelopes]);
      for (const env of body.envelopes) {
        seq += 1;
        envelopes.push({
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
        (entry) =>
          entry.subscriptionId === licence.subscriptionId &&
          entry.namespaceId === ns &&
          entry.seq > cursor,
      );
      const nextCursor = matching.at(-1)?.seq ?? cursor;
      return Response.json({
        envelopes: matching.map((entry) => entry.envelope),
        nextCursor,
      });
    }

    if (init?.method === "GET" && url.pathname === "/v1/sync/snapshots") {
      return Response.json({ snapshots: [] });
    }

    if (init?.method === "POST" && url.pathname === "/v1/sync/snapshots") {
      const body = JSON.parse(String(init.body)) as {
        readonly envelopes: readonly unknown[];
        readonly label: string;
      };
      return Response.json(
        {
          createdAt: "2026-12-29T10:00:00.000Z",
          expiresAt: "2027-01-28T10:00:00.000Z",
          kind: "automatic",
          label: body.label,
          recordCount: body.envelopes.length,
          snapshotId: "snap_auto_1",
        },
        { status: 201 },
      );
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  };

  return { fetcher, injectRemoteRecord, pushedBatches };
}

test("CloudSyncRuntime cleanly syncs mobile E2EE kind:'project' records (create, update, conversation link, delete, malformed) with 0 echo pushes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-project-e2ee-test-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const server = makeStatefulSyncServer(publicKey);
    const nowMs = Date.parse("2026-12-29T10:00:00.000Z");
    const subscriptionId = "sub_proj_e2ee";
    const licence: CloudSyncPaidLicenceV1 = {
      deviceId: "11111111-1111-4111-8111-111111111111",
      planId: "pro",
      planName: "Pro",
      state: "active",
      token: signLicence(
        {
          deviceId: "11111111-1111-4111-8111-111111111111",
          expiresAt: nowMs + 30 * 86_400_000,
          issuedAt: nowMs,
          paidThrough: nowMs + 30 * 86_400_000,
          plan: "pro",
          seats: 1,
          subscriptionId,
          v: 1,
        },
        privateKey,
      ),
    };

    const data = makeFakeBridge();
    const file = join(dir, "cloud-sync.enc");
    const createRuntime = () =>
      CloudSyncRuntime.create({
        channel: { schemaVersion: 1, serviceUrl: "https://sync.teyrin.app" },
        dataBridge: data.bridge,
        deviceName: "Office Mac",
        encryption: makeFakeEncryption(),
        fetcher: server.fetcher,
        file,
        getPaidLicence: async () => licence,
        now: () => nowMs,
        platform: "macos",
      });

    const runtime = await createRuntime();
    const setup = await runtime.setupNewVault();
    const recoveryKey = setup.recoveryKey;
    const pushesAfterSetup = server.pushedBatches.length;

    // 1. Mobile pushes a `kind: "project"` record (`proj_<24 hex>`) and a linked conversation.
    const mobileProjId = "mobile_proj_alpha_1";
    const mobileRecordId = mobileProjectRecordId(mobileProjId);
    assert.match(mobileRecordId, /^proj_[0-9a-f]{24}$/u);

    server.injectRemoteRecord(subscriptionId, recoveryKey, {
      id: mobileRecordId,
      kind: "project",
      payload: {
        conversationIds: ["conv_mob_1", "conv_mob_2"],
        instructions: "Always quote in GBP and cite UK FRS 102.",
        name: "Client Alpha",
        projectId: mobileProjId,
        updatedAt: "2026-12-29T10:05:00.000Z",
      },
      revision: 1,
      updatedAt: "2026-12-29T10:05:00.000Z",
    });

    server.injectRemoteRecord(subscriptionId, recoveryKey, {
      id: "conv_mob_1",
      kind: "conversation_delta",
      payload: {
        archived: false,
        messages: [
          { content: "Draft the engagement letter", role: "user" },
          {
            content: "Here is a clean UK engagement letter.",
            role: "assistant",
          },
        ],
        pinned: false,
        projectId: mobileProjId,
        title: "Engagement letter",
      },
      revision: 1,
      updatedAt: "2026-12-29T10:06:00.000Z",
    });

    const pull1 = await runtime.syncNow();
    // STRICT ZERO ECHO PUSHES!
    assert.equal(pull1.pushed, 0);
    assert.equal(server.pushedBatches.length, pushesAfterSetup);
    assert.equal(data.projects.size, 1);

    const localProj = [...data.projects.values()][0]!;
    assert.equal(localProj.name, "Client Alpha");
    assert.equal(
      localProj.instructions,
      "Always quote in GBP and cite UK FRS 102.",
    );
    // Conversation referencing mobile's raw `projectId` resolved into the Desktop local project.
    assert.equal(data.conversations.get("conv_mob_1")?.projectId, localProj.id);

    // Synced project metadata persisted cleanly and survives runtime restart.
    const reloaded = await createRuntime();
    const syncedMeta = await reloaded.listSyncedProjects();
    assert.equal(syncedMeta.length, 1);
    assert.deepEqual(syncedMeta[0], {
      conversationIds: ["conv_mob_1", "conv_mob_2"],
      instructions: "Always quote in GBP and cite UK FRS 102.",
      localProjectId: localProj.id,
      name: "Client Alpha",
      projectId: mobileProjId,
      recordId: mobileRecordId,
      updatedAt: "2026-12-29T10:05:00.000Z",
    });

    // Running another sync produces 0 echo pushes.
    const pull1Again = await reloaded.syncNow();
    assert.equal(pull1Again.pushed, 0);
    assert.equal(server.pushedBatches.length, pushesAfterSetup);

    // 2. Desktop sets a desktop-only preferredModelId, then Mobile updates instructions & conversationIds.
    // Desktop preserves preferredModelId, applies mobile instructions, and STILL produces 0 echo pushes!
    data.projects.set(localProj.id, {
      ...localProj,
      preferredModelId: "gpt-5",
    });
    server.injectRemoteRecord(subscriptionId, recoveryKey, {
      id: mobileRecordId,
      kind: "project",
      payload: {
        conversationIds: ["conv_mob_1", "conv_mob_2", "conv_mob_3"],
        instructions: "Cite UK FRS 102 and include VAT summary.",
        name: "Client Alpha",
        projectId: mobileProjId,
        updatedAt: "2026-12-29T10:10:00.000Z",
      },
      revision: 2,
      updatedAt: "2026-12-29T10:10:00.000Z",
    });

    const pull2 = await reloaded.syncNow();
    assert.equal(pull2.pushed, 0);
    assert.equal(server.pushedBatches.length, pushesAfterSetup);
    assert.equal(
      data.projects.get(localProj.id)?.instructions,
      "Cite UK FRS 102 and include VAT summary.",
    );
    assert.equal(data.projects.get(localProj.id)?.preferredModelId, "gpt-5");
    const syncedAfterUpdate = await reloaded.listSyncedProjects();
    assert.deepEqual(syncedAfterUpdate[0]?.conversationIds, [
      "conv_mob_1",
      "conv_mob_2",
      "conv_mob_3",
    ]);

    // 3. Mobile sends deletion tombstone (`deleted: true`) AND a malformed `kind: "project"` record.
    // Must not throw, must not corrupt state, and must produce 0 echo pushes!
    server.injectRemoteRecord(subscriptionId, recoveryKey, {
      deleted: true,
      id: mobileRecordId,
      kind: "project",
      payload: {
        deleted: true,
        projectId: mobileProjId,
        updatedAt: "2026-12-29T10:15:00.000Z",
      },
      revision: 3,
      updatedAt: "2026-12-29T10:15:00.000Z",
    });
    server.injectRemoteRecord(subscriptionId, recoveryKey, {
      id: mobileProjectRecordId("malformed_entry"),
      kind: "project",
      payload: {
        conversationIds: "not-an-array",
        name: 12345,
      },
      revision: 1,
      updatedAt: "2026-12-29T10:16:00.000Z",
    });

    const pull3 = await reloaded.syncNow();
    assert.equal(pull3.pushed, 0);
    assert.equal(server.pushedBatches.length, pushesAfterSetup);
    assert.equal((await reloaded.listSyncedProjects()).length, 0);
    const includingDeleted = await reloaded.listSyncedProjects({
      includeDeleted: true,
    });
    assert.equal(
      includingDeleted.find((p) => p.recordId === mobileRecordId)?.deleted,
      true,
    );

    // 4. Genuine local Desktop edit to instructions DOES push once (and 0 on next sync).
    const currentLocal = data.projects.get(localProj.id)!;
    data.projects.set(localProj.id, {
      ...currentLocal,
      instructions: "Desktop edited instructions",
      updatedAt: "2026-12-29T10:20:00.000Z",
    });
    const pushLocalEdit = await reloaded.syncNow();
    assert.equal(pushLocalEdit.pushed, 1);
    const settle = await reloaded.syncNow();
    assert.equal(settle.pushed, 0);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
