import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  ConnectorSyncCursor,
  MicrosoftRootDescriptor,
  MicrosoftSourceRecord,
} from "@teyrin/contracts";
import { LocalStateStore } from "@teyrin/local-state";

import {
  MICROSOFT_EVIDENCE_STATE_VERSION,
  MICROSOFT_EVIDENCE_LOCAL_STATE_RESOURCE,
  MICROSOFT_EVIDENCE_LOCAL_STATE_TABLE,
  MicrosoftEvidenceLocalStateRepository,
  MicrosoftEvidenceWorkspace,
  validateEvidenceState,
  type MicrosoftEvidenceState,
} from "./index.js";

const NOW = "2026-08-11T12:00:00.000Z";
const CONNECTION_ID = "conn_ms_founder";
const scope = {
  tenantId: "local_tenant",
  userId: "founder",
  workspaceId: "founder_workspace",
};
const inbox: MicrosoftRootDescriptor = {
  connectionId: CONNECTION_ID,
  kind: "microsoft_outlook",
  name: "Inbox",
  providerObjectId: "inbox_1",
  scope,
};
const drive: MicrosoftRootDescriptor = {
  connectionId: CONNECTION_ID,
  deepLink: "https://example.sharepoint.com/drive",
  kind: "microsoft_onedrive",
  name: "OneDrive",
  providerObjectId: "drive_1",
  scope,
};
const noSharePointDrives = async () => [];
const noSharePointSites = async () => [];

test("persists a complete evidence baseline across restart before accepting an unchanged delta", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-evidence-"));
  const store = localState(directory);
  const repository = new MicrosoftEvidenceLocalStateRepository({
    scope,
    store,
  });
  const seenCursors: Array<string | undefined> = [];
  const connector = {
    listRoots: async () => [inbox],
    listSharePointDrives: noSharePointDrives,
    searchFiles: async () => [],
    searchMail: async () => [mailRecord("message_1", "Retained decision")],
    searchSharePointSites: noSharePointSites,
    syncDrivePage: async () => syncPage(drive, "unused"),
    syncMailPage: async (input: { cursor?: ConnectorSyncCursor }) => {
      seenCursors.push(input.cursor?.cursor);
      return input.cursor
        ? syncPage(inbox, "unchanged")
        : syncPage(inbox, "initial", false, [
            mailRecord("message_1", "Retained decision"),
          ]);
    },
  };
  try {
    const first = new MicrosoftEvidenceWorkspace({
      connector,
      initialState: selectedState(),
      localState: repository,
      scope,
    });
    await first.sync(CONNECTION_ID);
    assert.equal(
      (
        await first.search({
          connectionId: CONNECTION_ID,
          limit: 10,
          query: "Retained",
        })
      ).length,
      1,
    );

    const restarted = new MicrosoftEvidenceWorkspace({
      connector,
      localState: repository,
      scope,
    });
    await restarted.sync(CONNECTION_ID);
    const results = await restarted.search({
      connectionId: CONNECTION_ID,
      limit: 10,
      query: "Retained",
    });
    assert.equal(seenCursors[1]?.endsWith("initial"), true);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.title, "Retained decision");
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("persists an empty first delta page without losing its selected root", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-evidence-"));
  const store = localState(directory);
  const repository = new MicrosoftEvidenceLocalStateRepository({
    scope,
    store,
  });
  const workspace = new MicrosoftEvidenceWorkspace({
    connector: {
      listRoots: async () => [inbox],
      listSharePointDrives: noSharePointDrives,
      searchFiles: async () => [],
      searchMail: async () => [],
      searchSharePointSites: noSharePointSites,
      syncDrivePage: async () => syncPage(drive, "unused"),
      syncMailPage: async () => syncPage(inbox, "empty"),
    },
    localState: repository,
    scope,
  });
  try {
    await workspace.refreshRoots(CONNECTION_ID);
    await workspace.setRootSelected({
      connectionId: CONNECTION_ID,
      providerObjectId: inbox.providerObjectId,
      selected: true,
    });
    await workspace.sync(CONNECTION_ID);
    const restored = new MicrosoftEvidenceWorkspace({
      connector: {
        listRoots: async () => [inbox],
        listSharePointDrives: noSharePointDrives,
        searchFiles: async () => [],
        searchMail: async () => [],
        searchSharePointSites: noSharePointSites,
        syncDrivePage: async () => syncPage(drive, "unused"),
        syncMailPage: async () => syncPage(inbox, "unchanged"),
      },
      localState: repository,
      scope,
    });
    assert.equal(restored.snapshot().records.length, 0);
    assert.equal(
      restored.snapshot().roots[0]?.cursor?.rootProviderObjectId,
      inbox.providerObjectId,
    );
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("persists deletion and permission-loss tombstones and purges them on deselection", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-evidence-"));
  const store = localState(directory);
  const repository = new MicrosoftEvidenceLocalStateRepository({
    scope,
    store,
  });
  let cycle = 0;
  const connector = {
    listRoots: async () => [inbox],
    listSharePointDrives: noSharePointDrives,
    searchFiles: async () => [],
    searchMail: async () => [],
    searchSharePointSites: noSharePointSites,
    syncDrivePage: async () => syncPage(drive, "unused"),
    syncMailPage: async () => {
      cycle += 1;
      if (cycle === 1)
        return syncPage(inbox, "first", false, [
          mailRecord("message_1", "Deleted decision"),
        ]);
      if (cycle === 2)
        return syncPage(inbox, "deleted", false, [], ["message_1"]);
      const revoked = mailRecord("message_2", "Revoked decision");
      return syncPage(inbox, "revoked", false, [
        {
          ...revoked,
          permissionSnapshot: {
            ...revoked.permissionSnapshot,
            status: "revoked",
          },
        },
      ]);
    },
  };
  try {
    const workspace = new MicrosoftEvidenceWorkspace({
      connector,
      initialState: selectedState(),
      localState: repository,
      scope,
    });
    await workspace.sync(CONNECTION_ID);
    await workspace.sync(CONNECTION_ID);
    await workspace.sync(CONNECTION_ID);
    const restarted = new MicrosoftEvidenceWorkspace({
      connector,
      localState: repository,
      scope,
    });
    assert.equal(
      (
        await restarted.search({
          connectionId: CONNECTION_ID,
          limit: 10,
          query: "decision",
        })
      ).length,
      0,
    );
    assert.equal(restarted.snapshot().tombstones.length, 2);
    await restarted.setRootSelected({
      connectionId: CONNECTION_ID,
      providerObjectId: inbox.providerObjectId,
      selected: false,
    });
    const deselected = new MicrosoftEvidenceWorkspace({
      connector,
      localState: repository,
      scope,
    });
    assert.equal(deselected.snapshot().tombstones.length, 0);
    assert.equal(deselected.snapshot().roots[0]?.cursor, undefined);
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("does not fall back to a stale cursor when the latest durable generation is incomplete", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-evidence-"));
  const store = localState(directory);
  const repository = new MicrosoftEvidenceLocalStateRepository({
    scope,
    store,
  });
  const valid = stateWithRoots([
    {
      cursor: syncPage(inbox, "old").cursor,
      descriptor: inbox,
      lastSyncedAt: NOW,
      selected: true,
    },
  ]);
  repository.save(valid);
  store.transaction((transaction) => {
    transaction.write({
      payload: {
        ...valid,
        baselines: [{ ...valid.baselines[0]!, recordCount: 1 }],
      },
      resourceId: MICROSOFT_EVIDENCE_LOCAL_STATE_RESOURCE,
      scope,
      sequence: 2,
      table: MICROSOFT_EVIDENCE_LOCAL_STATE_TABLE,
    });
  });
  const seenCursors: Array<string | undefined> = [];
  const connector = {
    listRoots: async () => [inbox],
    listSharePointDrives: noSharePointDrives,
    searchFiles: async () => [],
    searchMail: async () => [],
    searchSharePointSites: noSharePointSites,
    syncDrivePage: async () => syncPage(drive, "unused"),
    syncMailPage: async (input: { cursor?: ConnectorSyncCursor }) => {
      seenCursors.push(input.cursor?.cursor);
      return syncPage(inbox, "rebuilt");
    },
  };
  try {
    const restarted = new MicrosoftEvidenceWorkspace({
      connector,
      localState: repository,
      scope,
    });
    await restarted.sync(CONNECTION_ID);
    assert.equal(seenCursors[0], undefined);
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("searches only explicitly selected roots through the permission-first index", async () => {
  let fileSearches = 0;
  let persistedRoots = 0;
  let exactReadDenied = false;
  let exactRecord = mailRecord("message_1", "Project P03 approved");
  const workspace = new MicrosoftEvidenceWorkspace({
    connector: {
      listRoots: async () => [inbox, drive],
      listSharePointDrives: noSharePointDrives,
      readSource: async () => {
        if (exactReadDenied) throw new Error("permission revoked");
        return exactRecord;
      },
      searchFiles: async () => {
        fileSearches += 1;
        return [];
      },
      searchMail: async () => [mailRecord("message_1", "Project P03 approved")],
      searchSharePointSites: noSharePointSites,
      syncDrivePage: async () => syncPage(drive, "drive-cursor"),
      syncMailPage: async () => syncPage(inbox, "mail-cursor"),
    },
    persist: async (state) => {
      persistedRoots = state.roots.length;
    },
    scope,
  });
  await workspace.refreshRoots(CONNECTION_ID);
  await workspace.setRootSelected({
    connectionId: CONNECTION_ID,
    providerObjectId: inbox.providerObjectId,
    selected: true,
  });
  const results = await workspace.search({
    connectionId: CONNECTION_ID,
    limit: 10,
    query: "Project P03",
  });

  assert.equal(persistedRoots, 2);
  assert.equal(fileSearches, 0);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.title, "Project P03 approved");
  assert.equal(results[0]?.citation.permissionStatus, "active");
  assert.deepEqual(results[0]?.citation.permissionLineage, [
    "delegated-user:external_user_1",
  ]);
  assert.match(results[0]?.citation.locator ?? "", /^microsoft:\/\//);
  assert.equal(
    workspace.sourceDeepLink({
      connectionId: CONNECTION_ID,
      sourceId: results[0]!.citation.sourceId,
    }),
    "https://outlook.office.com/mail/message_1",
  );
  assert.throws(
    () =>
      workspace.sourceDeepLink({
        connectionId: "conn_ms_other",
        sourceId: results[0]!.citation.sourceId,
      }),
    /source link is not available/,
  );
  const restored = await workspace.revalidateCitation({
    checksum: results[0]!.citation.checksum,
    displayLocator: results[0]!.citation.locator,
    sourceId: results[0]!.citation.sourceId,
    versionId: results[0]!.citation.versionId,
  });
  assert.equal(restored?.title, "Project P03 approved");
  exactRecord = {
    ...exactRecord,
    checksum: "changed-checksum",
    version: "2",
  };
  assert.equal(
    await workspace.revalidateCitation({
      checksum: results[0]!.citation.checksum,
      displayLocator: results[0]!.citation.locator,
      sourceId: results[0]!.citation.sourceId,
      versionId: results[0]!.citation.versionId,
    }),
    undefined,
  );
  exactReadDenied = true;
  assert.equal(
    await workspace.revalidateCitation({
      checksum: "changed-checksum",
      displayLocator: results[0]!.citation.locator,
      sourceId: results[0]!.citation.sourceId,
      versionId: "2",
    }),
    undefined,
  );
});

test("does not return a cached result omitted by the current provider permission search", async () => {
  let authorised = true;
  const workspace = new MicrosoftEvidenceWorkspace({
    connector: {
      listRoots: async () => [inbox],
      listSharePointDrives: noSharePointDrives,
      searchFiles: async () => [],
      searchMail: async () =>
        authorised ? [mailRecord("message_1", "Revoked project note")] : [],
      searchSharePointSites: noSharePointSites,
      syncDrivePage: async () => syncPage(drive, "unused"),
      syncMailPage: async () => syncPage(inbox, "mail-cursor"),
    },
    initialState: selectedState(),
    scope,
  });

  assert.equal(
    (
      await workspace.search({
        connectionId: CONNECTION_ID,
        limit: 10,
        query: "Revoked project",
      })
    ).length,
    1,
  );
  authorised = false;
  assert.equal(
    (
      await workspace.search({
        connectionId: CONNECTION_ID,
        limit: 10,
        query: "Revoked project",
      })
    ).length,
    0,
  );
});

test("checkpoints every delta page and resumes from the encrypted cursor", async () => {
  const seenCursors: Array<string | undefined> = [];
  let persisted = selectedState();
  const connector = {
    listRoots: async () => [inbox],
    listSharePointDrives: noSharePointDrives,
    searchFiles: async () => [],
    searchMail: async () => [],
    searchSharePointSites: noSharePointSites,
    syncDrivePage: async () => syncPage(drive, "unused"),
    syncMailPage: async (input: { cursor?: ConnectorSyncCursor }) => {
      seenCursors.push(input.cursor?.cursor);
      if (!input.cursor) {
        return syncPage(inbox, "page-2", true, [
          mailRecord("message_1", "First"),
        ]);
      }
      return syncPage(
        inbox,
        input.cursor.cursor.endsWith("page-2") ? "final" : "next",
      );
    },
  };
  const workspace = new MicrosoftEvidenceWorkspace({
    connector,
    initialState: persisted,
    persist: async (state) => {
      persisted = state;
    },
    scope,
  });
  const first = await workspace.sync(CONNECTION_ID);
  assert.deepEqual(first, {
    changed: 1,
    deleted: 0,
    hasMore: false,
    rootsProcessed: 1,
  });
  assert.equal(persisted.roots[0]?.cursor?.cursor.endsWith("final"), true);

  const restored = new MicrosoftEvidenceWorkspace({
    connector,
    initialState: persisted,
    scope,
  });
  await restored.sync(CONNECTION_ID);
  assert.equal(seenCursors[0], undefined);
  assert.equal(seenCursors[1]?.endsWith("page-2"), true);
  assert.equal(seenCursors[2]?.endsWith("final"), true);
});

test("tombstones permission-lost evidence and clears local state on deselection", async () => {
  let remoteRecords: readonly MicrosoftSourceRecord[] = [
    mailRecord("message_1", "Revoked project decision"),
  ];
  const workspace = new MicrosoftEvidenceWorkspace({
    connector: {
      listRoots: async () => [inbox],
      listSharePointDrives: noSharePointDrives,
      searchFiles: async () => [],
      searchMail: async () => remoteRecords,
      searchSharePointSites: noSharePointSites,
      syncDrivePage: async () => syncPage(drive, "unused"),
      syncMailPage: async () => {
        remoteRecords = [];
        return syncPage(inbox, "revoked", false, [], ["message_1"]);
      },
    },
    initialState: selectedState(),
    scope,
  });
  assert.equal(
    (
      await workspace.search({
        connectionId: CONNECTION_ID,
        limit: 10,
        query: "Revoked project",
      })
    ).length,
    1,
  );
  await workspace.sync(CONNECTION_ID);
  assert.equal(
    (
      await workspace.search({
        connectionId: CONNECTION_ID,
        limit: 10,
        query: "Revoked project",
      })
    ).length,
    0,
  );
  await workspace.setRootSelected({
    connectionId: CONNECTION_ID,
    providerObjectId: inbox.providerObjectId,
    selected: false,
  });
  assert.equal(workspace.snapshot().roots[0]?.cursor, undefined);
  await assert.rejects(
    workspace.search({
      connectionId: CONNECTION_ID,
      limit: 10,
      query: "project",
    }),
    /Select at least one/,
  );
});

test("rejects hostile or cross-scope persisted cursors before retrieval", () => {
  let hostile = selectedState();
  hostile = {
    ...hostile,
    roots: [
      {
        ...hostile.roots[0]!,
        cursor: {
          connectionId: CONNECTION_ID,
          cursor: "https://evil.example/steal",
          rootProviderObjectId: inbox.providerObjectId,
          scope,
          updatedAt: NOW,
        },
      },
    ],
  };
  assert.throws(
    () => validateEvidenceState(hostile, scope),
    /approved endpoint/,
  );
  assert.throws(
    () =>
      validateEvidenceState(selectedState(), {
        ...scope,
        workspaceId: "other_workspace",
      }),
    /source root is invalid/,
  );
});

test("rolls back root selection when encrypted state persistence fails", async () => {
  const workspace = new MicrosoftEvidenceWorkspace({
    connector: {
      listRoots: async () => [inbox],
      listSharePointDrives: noSharePointDrives,
      searchFiles: async () => [],
      searchMail: async () => [],
      searchSharePointSites: noSharePointSites,
      syncDrivePage: async () => syncPage(drive, "unused"),
      syncMailPage: async () => syncPage(inbox, "unused"),
    },
    initialState: stateWithRoots([{ descriptor: inbox, selected: false }]),
    persist: async () => {
      throw new Error("disk unavailable");
    },
    scope,
  });

  await assert.rejects(
    workspace.setRootSelected({
      connectionId: CONNECTION_ID,
      providerObjectId: inbox.providerObjectId,
      selected: true,
    }),
    /disk unavailable/,
  );
  assert.equal(workspace.snapshot().roots[0]?.selected, false);
});

test("requires an explicitly searched site before adding and retrieving a SharePoint drive", async () => {
  let listedSite = "";
  let searchedDrive = "";
  let returnedParent = "other_site";
  let duplicateDrive = false;
  const site = {
    connectionId: CONNECTION_ID,
    deepLink: "https://example.sharepoint.com/sites/founder",
    name: "Founder site",
    providerObjectId: "site_1",
    scope,
  } as const;
  const sharePointDrive: MicrosoftRootDescriptor = {
    connectionId: CONNECTION_ID,
    deepLink: "https://example.sharepoint.com/sites/founder/Documents",
    kind: "microsoft_sharepoint",
    name: "Documents",
    providerObjectId: "sharepoint_drive_1",
    providerParentObjectId: site.providerObjectId,
    scope,
  };
  const workspace = new MicrosoftEvidenceWorkspace({
    connector: {
      listRoots: async () => [inbox],
      listSharePointDrives: async (_scope, _connectionId, siteId) => {
        listedSite = siteId;
        const returned = {
          ...sharePointDrive,
          providerParentObjectId: returnedParent,
        };
        return duplicateDrive ? [returned, returned] : [returned];
      },
      searchFiles: async ({ driveId }) => {
        searchedDrive = driveId;
        return [];
      },
      searchMail: async () => [],
      searchSharePointSites: async () => [site],
      syncDrivePage: async () => syncPage(sharePointDrive, "sharepoint"),
      syncMailPage: async () => syncPage(inbox, "unused"),
    },
    scope,
  });

  await assert.rejects(
    workspace.discoverSharePointDrives({
      connectionId: CONNECTION_ID,
      siteProviderObjectId: "forged_site",
    }),
    /explicitly choose/,
  );
  assert.equal(listedSite, "");

  const sites = await workspace.searchSharePointSites(CONNECTION_ID, "Founder");
  assert.equal(sites[0]?.providerObjectId, site.providerObjectId);
  await assert.rejects(
    workspace.discoverSharePointDrives({
      connectionId: CONNECTION_ID,
      siteProviderObjectId: site.providerObjectId,
    }),
    /escaped the explicitly selected site/,
  );
  returnedParent = site.providerObjectId;
  duplicateDrive = true;
  await assert.rejects(
    workspace.discoverSharePointDrives({
      connectionId: CONNECTION_ID,
      siteProviderObjectId: site.providerObjectId,
    }),
    /duplicate SharePoint drives/,
  );
  duplicateDrive = false;
  const roots = await workspace.discoverSharePointDrives({
    connectionId: CONNECTION_ID,
    siteProviderObjectId: site.providerObjectId,
  });
  assert.equal(listedSite, site.providerObjectId);
  assert.equal(
    roots.roots[0]?.providerObjectId,
    sharePointDrive.providerObjectId,
  );
  assert.equal(roots.roots[0]?.providerParentObjectId, site.providerObjectId);
  await workspace.setRootSelected({
    connectionId: CONNECTION_ID,
    providerObjectId: sharePointDrive.providerObjectId,
    selected: true,
  });
  await workspace.search({
    connectionId: CONNECTION_ID,
    limit: 10,
    query: "project",
  });
  assert.equal(searchedDrive, sharePointDrive.providerObjectId);
  assert.equal((await workspace.sync(CONNECTION_ID)).rootsProcessed, 1);
});

test("migrates version-one roots but rejects a persisted site ID as a SharePoint drive", () => {
  const migrated = validateEvidenceState(
    {
      roots: [{ descriptor: inbox, selected: false }],
      version: 1,
    },
    scope,
  );
  assert.equal(migrated.version, MICROSOFT_EVIDENCE_STATE_VERSION);
  assert.throws(
    () =>
      validateEvidenceState(
        {
          roots: [
            {
              descriptor: {
                connectionId: CONNECTION_ID,
                kind: "microsoft_sharepoint",
                name: "Ambiguous legacy site",
                providerObjectId: "site_1",
                scope,
              },
              selected: true,
            },
          ],
          version: 1,
        },
        scope,
      ),
    /source root is invalid/,
  );
});

test("opens only SharePoint links bound to the selected root tenant and site", async () => {
  const selectedDrive = {
    ...drive,
    deepLink: "https://example.sharepoint.com/sites/founder/Documents",
  };
  let deepLink =
    "https://example.sharepoint.com/sites/founder/Documents/project.txt";
  const connector = {
    listRoots: async () => [selectedDrive],
    listSharePointDrives: noSharePointDrives,
    searchFiles: async () => [driveRecord(deepLink)],
    searchMail: async () => [],
    searchSharePointSites: noSharePointSites,
    syncDrivePage: async () => syncPage(selectedDrive, "drive-cursor"),
    syncMailPage: async () => syncPage(inbox, "unused"),
  };
  const workspace = new MicrosoftEvidenceWorkspace({
    connector,
    initialState: stateWithRoots([
      { descriptor: selectedDrive, selected: true },
    ]),
    scope,
  });
  const [result] = await workspace.search({
    connectionId: CONNECTION_ID,
    limit: 10,
    query: "Project file",
  });
  assert.ok(result);
  assert.equal(
    workspace.sourceDeepLink({
      connectionId: CONNECTION_ID,
      sourceId: result.citation.sourceId,
    }),
    deepLink,
  );

  deepLink = "https://attacker.sharepoint.com/sites/founder/project.txt";
  const [unbound] = await workspace.search({
    connectionId: CONNECTION_ID,
    limit: 10,
    query: "Project file",
  });
  assert.ok(unbound);
  assert.throws(
    () =>
      workspace.sourceDeepLink({
        connectionId: CONNECTION_ID,
        sourceId: unbound.citation.sourceId,
      }),
    /escaped its selected SharePoint site/,
  );
});

function selectedState(): MicrosoftEvidenceState {
  return stateWithRoots([{ descriptor: inbox, selected: true }]);
}

function stateWithRoots(
  roots: MicrosoftEvidenceState["roots"],
): MicrosoftEvidenceState {
  return {
    baselines: roots
      .filter(({ selected }) => selected)
      .map(({ descriptor }) => ({
        recordCount: 0,
        recordsHash:
          "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
        rootKey: `${descriptor.connectionId}:${descriptor.providerObjectId}`,
        syncedAt: "1970-01-01T00:00:00.000Z",
      })),
    records: [],
    roots,
    tombstones: [],
    version: MICROSOFT_EVIDENCE_STATE_VERSION,
  };
}

function mailRecord(id: string, title: string): MicrosoftSourceRecord {
  return {
    checksum: `${id}-checksum`,
    classification: "confidential",
    connectionId: CONNECTION_ID,
    content: `${title} with authoritative evidence`,
    deepLink: `https://outlook.office.com/mail/${id}`,
    mimeType: "message/rfc822",
    permissionSnapshot: {
      allowedUserIds: [scope.userId],
      capturedAt: NOW,
      connectionId: CONNECTION_ID,
      externalTenantId: "external_tenant_1",
      lineage: ["delegated-user:external_user_1"],
      status: "active",
    },
    providerObjectId: id,
    relativePath: `messages/${id}`,
    rootProviderObjectId: inbox.providerObjectId,
    sourceType: "email",
    title,
    version: "1",
  };
}

function driveRecord(deepLink: string): MicrosoftSourceRecord {
  return {
    checksum: "drive-file-checksum",
    classification: "confidential",
    connectionId: CONNECTION_ID,
    content: "Project file with authoritative evidence",
    deepLink,
    mimeType: "text/plain",
    permissionSnapshot: {
      allowedUserIds: [scope.userId],
      capturedAt: NOW,
      connectionId: CONNECTION_ID,
      externalTenantId: "external_tenant_1",
      lineage: ["delegated-user:external_user_1"],
      status: "active",
    },
    providerObjectId: "file_1",
    relativePath: "Documents/project.txt",
    rootProviderObjectId: drive.providerObjectId,
    sourceType: "file",
    title: "Project file",
    version: "1",
  };
}

function syncPage(
  root: MicrosoftRootDescriptor,
  cursor: string,
  hasMore = false,
  changes: readonly MicrosoftSourceRecord[] = [],
  deletedProviderObjectIds: readonly string[] = [],
) {
  return {
    changes,
    cursor: {
      connectionId: root.connectionId,
      cursor: `https://graph.microsoft.com/v1.0/delta?token=${cursor}`,
      rootProviderObjectId: root.providerObjectId,
      scope,
      updatedAt: NOW,
    },
    deletedProviderObjectIds,
    hasMore,
  };
}

function localState(directory: string): LocalStateStore {
  return new LocalStateStore({
    databasePath: join(directory, "evidence.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: new Uint8Array(32).fill(7),
        keyId: "test-key",
      }),
    },
    profileId: "founder-alpha",
  });
}
