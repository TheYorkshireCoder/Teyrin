import assert from "node:assert/strict";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  findLocalStateDatabases,
  prepareLocalStorage,
} from "../src/main/storage-maintenance.js";

const scope = {
  tenantId: "tenant-1",
  userId: "user-1",
  workspaceId: "workspace-1",
};

async function profileDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-storage-"));
  mkdirSync(join(directory, "secure", "workspaces", "w1", "google"), {
    recursive: true,
  });
  return directory;
}

/** A local-state database with 20 versions of one replaceable resource. */
async function writeStore(path: string, legacy: boolean): Promise<void> {
  const { LocalStateStore } = await import("@teyrin/local-state");
  const store = new LocalStateStore({
    databasePath: path,
    keyProvider: {
      getProfileKey: () => ({
        key: new Uint8Array(32).fill(3),
        keyId: "test-key",
      }),
    },
    profileId: "profile-1",
  });
  store.transaction((transaction) => {
    for (let version = 1; version <= 20; version++) {
      transaction.appendHistory({
        payload: { version },
        resourceId: "conversations",
        scope,
        table: "conversation.index",
      });
    }
  });
  store.close();
  if (legacy) {
    const database = new DatabaseSync(path);
    database.exec("PRAGMA user_version = 0");
    database
      .prepare("UPDATE local_state_rows SET created_at = ?")
      .run("2020-01-01T00:00:00.000Z");
    database.close();
  }
}

function rows(path: string): number {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return Number(
      (
        database
          .prepare("SELECT COUNT(*) AS n FROM local_state_rows")
          .get() as {
          n: number;
        }
      ).n,
    );
  } finally {
    database.close();
  }
}

test("startup migrates legacy profile databases once and leaves current ones alone", async () => {
  const directory = await profileDirectory();
  const legacy = join(directory, "secure", "founder-state.sqlite");
  const current = join(
    directory,
    "secure",
    "workspaces",
    "w1",
    "google",
    "google.sqlite",
  );
  const unrelated = join(directory, "secure", "workspace-catalogue.sqlite");
  await writeStore(legacy, true);
  await writeStore(current, false);
  const other = new DatabaseSync(unrelated);
  other.exec("CREATE TABLE catalogue (id INTEGER PRIMARY KEY)");
  other.close();

  let splashShown = 0;
  const outcome = await prepareLocalStorage(directory, {
    onMigrationStart: () => {
      splashShown += 1;
    },
  });
  assert.equal(splashShown, 1);
  assert.deepEqual(outcome.failed, []);
  assert.deepEqual(
    outcome.migrated.map((report) => report.databasePath),
    [legacy],
  );
  assert.equal(rows(legacy), 1);
  assert.equal(rows(`${legacy}.pre-storage-v1.bak`), 20);
  // Current databases keep their history until periodic maintenance ages it.
  assert.equal(rows(current), 20);
  assert.equal(existsSync(`${current}.pre-storage-v1.bak`), false);

  const again = await prepareLocalStorage(directory, {
    onMigrationStart: () => {
      splashShown += 1;
    },
  });
  assert.equal(splashShown, 1);
  assert.deepEqual(again.migrated, []);
});

test("an interrupted migration is found from its backup and finished", async () => {
  const directory = await profileDirectory();
  const legacy = join(directory, "secure", "founder-state.sqlite");
  await writeStore(legacy, true);
  renameSync(legacy, `${legacy}.pre-storage-v1.bak`);

  assert.deepEqual(await findLocalStateDatabases(directory), [legacy]);
  const outcome = await prepareLocalStorage(directory);
  assert.equal(outcome.migrated.length, 1);
  assert.equal(rows(legacy), 1);
});
