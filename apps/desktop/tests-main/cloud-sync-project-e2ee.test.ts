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
import { ProjectCatalogueRepository } from "@teyrin/workspace-catalogue";

import {
  applySyncedProject,
  arrangeSyncedProjects,
} from "../src/main/cloud-sync-projects.js";
import {
  canonicalSyncProjectKey,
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

/** A computer with a real project list, sharing one vault with the others. */
async function makeComputer(options: {
  readonly deviceId: string;
  readonly dir: string;
  readonly nowMs: number;
  readonly privateKey: KeyObject;
  readonly server: ReturnType<typeof makeStatefulSyncServer>;
}) {
  const stored = new Map<string, unknown>();
  const list = new ProjectCatalogueRepository(
    {
      load: <T>(resource: string) => stored.get(resource) as T | undefined,
      save: <T>(resource: string, payload: T) =>
        void stored.set(resource, payload),
    },
    "workspace_one",
  );
  const workspace = {
    archiveProject: list.archive.bind(list),
    createProject: list.create.bind(list),
    moveProject: list.move.bind(list),
    projectCatalogue: list.safeCatalogue.bind(list),
    renameProject: list.rename.bind(list),
    restoreProject: list.restore.bind(list),
    selectProject: list.select.bind(list),
    selectProjectRoot: list.selectRoot.bind(list),
  };
  const conversations = new Map<string, CloudSyncConversationRecordV1>();
  const bridge: CloudSyncDataBridgeV1 = {
    ...makeFakeBridge().bridge,
    applyConversation(record) {
      conversations.set(record.id, record);
      return { action: "updated", conversationId: record.id };
    },
    applyProject: (record) => applySyncedProject(workspace, undefined, record),
    exportConversations: () => [...conversations.values()],
    exportProjects: () =>
      list.safeCatalogue().projects.map((project) => ({
        archived: project.status === "archived",
        id: project.id,
        instructions: "",
        name: project.name,
        ...(project.parentProjectId
          ? { parentProjectId: project.parentProjectId }
          : {}),
        updatedAt: project.updatedAt,
      })),
    arrangeProjects: (incoming, agreed) =>
      arrangeSyncedProjects(workspace, incoming, agreed),
  };
  const token = signLicence(
    {
      deviceId: options.deviceId,
      expiresAt: options.nowMs + 30 * 86_400_000,
      issuedAt: options.nowMs,
      paidThrough: options.nowMs + 30 * 86_400_000,
      plan: "pro",
      seats: 1,
      subscriptionId: "sub_two_computers",
      v: 1,
    },
    options.privateKey,
  );
  const runtime = await CloudSyncRuntime.create({
    channel: { schemaVersion: 1, serviceUrl: "https://sync.teyrin.app" },
    dataBridge: bridge,
    deviceName: options.deviceId,
    encryption: makeFakeEncryption(),
    fetcher: options.server.fetcher,
    file: join(options.dir, `${options.deviceId}.enc`),
    getPaidLicence: async () => ({
      deviceId: options.deviceId,
      planId: "pro",
      planName: "Pro",
      state: "active",
      token,
    }),
    now: () => options.nowMs,
    platform: "macos",
  });
  let step = 0;
  const change = () => ({
    expectedRevision: list.safeCatalogue().revision,
    idempotencyKey: `owner_step_${(step += 1)}`,
  });
  const id = (name: string) => {
    const found = list
      .safeCatalogue()
      .projects.find((project) => project.name === name);
    assert.ok(found, `${name} is missing`);
    return found.id;
  };
  return {
    add: (name: string, inside?: string) =>
      list.create({
        ...change(),
        name,
        ...(inside ? { parentProjectId: id(inside) } : {}),
      }),
    archive: (name: string) =>
      list.archive({ ...change(), projectId: id(name) }),
    close: () => list.selectRoot(change()),
    conversations,
    id,
    move: (name: string, inside?: string) =>
      list.move({
        ...change(),
        projectId: id(name),
        ...(inside ? { parentProjectId: id(inside) } : {}),
      }),
    open: (name: string) => list.select({ ...change(), projectId: id(name) }),
    openProject: () => list.safeCatalogue().selectedProjectId,
    rename: (from: string, to: string) =>
      list.rename({ ...change(), name: to, projectId: id(from) }),
    restore: (name: string) =>
      list.restore({ ...change(), projectId: id(name) }),
    runtime,
    /** Every project as "Parent > Name", in alphabetical order. */
    tree: () => {
      const { projects } = list.safeCatalogue();
      return projects
        .map(({ name, parentProjectId, status }) => {
          const parent = projects.find((item) => item.id === parentProjectId);
          return `${parent ? `${parent.name} > ` : ""}${name}${status === "archived" ? " (archived)" : ""}`;
        })
        .sort();
    },
  };
}

async function withTwoComputers(
  run: (computers: {
    readonly home: Awaited<ReturnType<typeof makeComputer>>;
    readonly inject: (record: SyncPlaintextRecordV1) => void;
    readonly office: Awaited<ReturnType<typeof makeComputer>>;
  }) => Promise<void>,
  before?: (home: Awaited<ReturnType<typeof makeComputer>>) => void,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-two-computers-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const shared = {
      dir,
      nowMs: Date.parse("2026-12-31T10:00:00.000Z"),
      privateKey,
      server: makeStatefulSyncServer(publicKey),
    };
    const home = await makeComputer({
      ...shared,
      deviceId: "11111111-1111-4111-8111-111111111111",
    });
    before?.(home);
    const { recoveryKey } = await home.runtime.setupNewVault();
    const office = await makeComputer({
      ...shared,
      deviceId: "22222222-2222-4222-8222-222222222222",
    });
    await office.runtime.connectExistingVault(recoveryKey);
    await run({
      home,
      inject: (record) =>
        shared.server.injectRemoteRecord(
          "sub_two_computers",
          recoveryKey,
          record,
        ),
      office,
    });
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

test("a second computer gets the projects in the same places, and stays where it was", () =>
  withTwoComputers(
    async ({ home, office }) => {
      assert.deepEqual(office.tree(), [
        "Development",
        "Development > Alphalab",
        "Development > Fieldradar",
        "Holiday",
      ]);
      assert.equal(office.openProject(), undefined);

      // Nothing is left to say, however often either one checks.
      for (const computer of [home, office, home, office]) {
        assert.equal((await computer.runtime.syncNow()).pushed, 0);
      }
    },
    (home) => {
      home.add("Development");
      home.add("Fieldradar", "Development");
      home.add("Alphalab", "Development");
      home.add("Holiday");
      home.close();
    },
  ));

type ComputerV1 = Awaited<ReturnType<typeof makeComputer>>;

/** The change is on both computers, and neither has anything more to say. */
async function assertSettled(
  from: ComputerV1,
  to: ComputerV1,
  tree: readonly string[],
): Promise<void> {
  await from.runtime.syncNow();
  await to.runtime.syncNow();
  assert.deepEqual(from.tree(), tree);
  assert.deepEqual(to.tree(), tree);
  for (const computer of [from, to, from, to]) {
    assert.equal((await computer.runtime.syncNow()).pushed, 0);
  }
  assert.deepEqual(from.tree(), tree);
  assert.deepEqual(to.tree(), tree);
}

const twoJobs = (home: ComputerV1) => {
  home.add("Jobs");
  home.add("Roof", "Jobs");
  home.add("Done");
  home.close();
};

test("a project moved on either computer moves on the other", () =>
  withTwoComputers(async ({ home, office }) => {
    office.move("Roof", "Done");
    await assertSettled(office, home, ["Done", "Done > Roof", "Jobs"]);
    home.move("Roof");
    await assertSettled(home, office, ["Done", "Jobs", "Roof"]);
    office.move("Roof", "Jobs");
    await assertSettled(office, home, ["Done", "Jobs", "Jobs > Roof"]);

    // Turned inside out: the inner project has to come out first.
    home.move("Roof");
    home.move("Jobs", "Roof");
    await assertSettled(home, office, ["Done", "Roof", "Roof > Jobs"]);
  }, twoJobs));

test("a move is not lost or undone when the other computer changes something else", () =>
  withTwoComputers(async ({ home, office }) => {
    office.move("Roof", "Done");
    home.rename("Roof", "New roof");
    await home.runtime.syncNow();
    await assertSettled(office, home, ["Done", "Done > New roof", "Jobs"]);

    // Both moved it. The first to reach the cloud stands, on both.
    home.move("New roof", "Jobs");
    office.move("New roof");
    await home.runtime.syncNow();
    await assertSettled(office, home, ["Done", "Jobs", "Jobs > New roof"]);
  }, twoJobs));

test("a project archived or brought back on one computer is on the other", () =>
  withTwoComputers(async ({ home, office }) => {
    home.archive("Done");
    await assertSettled(home, office, [
      "Done (archived)",
      "Jobs",
      "Jobs > Roof",
    ]);
    office.restore("Done");
    await assertSettled(office, home, ["Done", "Jobs", "Jobs > Roof"]);

    home.archive("Roof");
    home.archive("Jobs");
    const away = ["Done", "Jobs (archived)", "Jobs > Roof (archived)"];
    await assertSettled(home, office, away);
    home.restore("Jobs");
    home.restore("Roof");
    await assertSettled(home, office, ["Done", "Jobs", "Jobs > Roof"]);
  }, twoJobs));

test("the project open on this computer is archived once it is closed", () =>
  withTwoComputers(async ({ home, office }) => {
    office.open("Done");
    home.archive("Done");
    await home.runtime.syncNow();
    await office.runtime.syncNow();
    assert.ok(office.tree().includes("Done"));
    assert.equal(office.openProject(), office.id("Done"));

    // Working in it meanwhile does not bring it back on the other computer.
    office.rename("Done", "Finished");
    await office.runtime.syncNow();
    await home.runtime.syncNow();
    assert.ok(home.tree().includes("Finished (archived)"));

    office.close();
    await assertSettled(office, home, [
      "Finished (archived)",
      "Jobs",
      "Jobs > Roof",
    ]);
  }, twoJobs));

test("a copy of Teyrin that ignores moves cannot undo one", () =>
  withTwoComputers(async ({ home, inject, office }) => {
    home.move("Roof", "Done");
    home.archive("Jobs");
    const tree = ["Done", "Done > Roof", "Jobs (archived)"];
    await assertSettled(home, office, tree);
    for (const [name, parent] of [
      ["Roof", canonicalSyncProjectKey("Jobs")],
      ["Jobs", null],
    ] as const) {
      inject({
        id: canonicalSyncProjectKey(name),
        kind: "project",
        payload: {
          archived: false,
          instructions: "",
          name,
          parentProjectId: parent,
        },
        revision: 9,
        updatedAt: "2026-12-31T12:00:00.000Z",
      });
    }
    await assertSettled(home, office, tree);
  }, twoJobs));

test("a project renamed on one computer is renamed on the other, not added again", () =>
  withTwoComputers(
    async ({ home, office }) => {
      const before = office.id("Unit K");
      home.rename("Unit K", "C012 Unit K, Riverside");
      await home.runtime.syncNow();
      await office.runtime.syncNow();
      assert.deepEqual(office.tree(), [
        "Meadow",
        "Meadow > C012 Unit K, Riverside",
      ]);
      assert.equal(office.id("C012 Unit K, Riverside"), before);
      for (const computer of [home, office, home, office]) {
        assert.equal((await computer.runtime.syncNow()).pushed, 0);
      }

      // The old name is free again, for a different project.
      office.add("Unit K");
      await office.runtime.syncNow();
      await home.runtime.syncNow();
      assert.deepEqual(home.tree(), [
        "Meadow",
        "Meadow > C012 Unit K, Riverside",
        "Unit K",
      ]);
      assert.deepEqual(office.tree(), home.tree());
    },
    (home) => {
      home.add("Meadow");
      home.add("Unit K", "Meadow");
      home.close();
    },
  ));

test("a phone's new name for a project is used, and its old one is not brought back", () =>
  withTwoComputers(
    async ({ home, inject }) => {
      const id = home.id("Trip");
      const fromPhone = (projectId: string, name: string, minute: number) =>
        inject({
          id: mobileProjectRecordId(projectId),
          kind: "project",
          payload: {
            conversationIds: [],
            instructions: "",
            name,
            projectId,
            updatedAt: `2026-12-31T11:${String(minute).padStart(2, "0")}:00.000Z`,
          },
          revision: minute,
          updatedAt: `2026-12-31T11:${String(minute).padStart(2, "0")}:00.000Z`,
        });
      const tripId = canonicalSyncProjectKey("Trip");

      fromPhone(tripId, "Italy trip", 1);
      await home.runtime.syncNow();
      assert.deepEqual(home.tree(), ["Italy trip"]);
      assert.equal(home.id("Italy trip"), id);

      // Renamed on the computer since. The phone still says the name it knows.
      home.rename("Italy trip", "Italy 2027");
      await home.runtime.syncNow();
      fromPhone(tripId, "Italy trip", 2);
      await home.runtime.syncNow();
      assert.deepEqual(home.tree(), ["Italy 2027"]);
    },
    (home) => {
      home.add("Trip");
      home.close();
    },
  ));
