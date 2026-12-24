import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  cleanupStaleLocalStateBackup,
  compactableLocalStateTables,
  getFreelistStats,
  inspectLocalStateDatabase,
  LOCAL_STATE_JOURNAL_SIZE_LIMIT_BYTES,
  LOCAL_STATE_STORAGE_VERSION,
  LOCAL_STATE_WAL_AUTOCHECKPOINT_PAGES,
  LocalStateIntegrityError,
  LocalStateMaintenanceError,
  LocalStateStore,
  localStateBackupPath,
  maintainLocalStateDatabase,
  migrateLocalStateDatabase,
  vacuumIfBloated,
  vacuumLocalStateDatabaseIfPending,
  type LocalStateProfileKeyProvider,
} from "./index.js";

const scope = {
  tenantId: "tenant-1",
  userId: "user-1",
  workspaceId: "workspace-1",
};
const provider: LocalStateProfileKeyProvider = {
  getProfileKey: () => ({
    key: new Uint8Array(32).fill(7),
    keyId: "test-key-1",
  }),
};
const NOW = new Date("2026-10-21T12:00:00.000Z");
const OLD = "2026-08-01T00:00:00.000Z";
const RECENT = "2026-10-20T00:00:00.000Z";

async function databasePath(): Promise<string> {
  return join(
    await mkdtemp(join(tmpdir(), "teyrin-local-state-maintenance-")),
    "profile.sqlite",
  );
}

function openStore(path: string): LocalStateStore {
  return new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });
}

/** Simulates a profile written before bounded storage, with aged rows. */
function makeLegacy(path: string, createdAt: string): void {
  const database = new DatabaseSync(path);
  database.exec("PRAGMA user_version = 0");
  database.prepare("UPDATE local_state_rows SET created_at = ?").run(createdAt);
  database.close();
}

/**
 * Adds rows 1..(latest - 1) beneath every existing row of `table`, with random
 * ciphertext that cannot be decrypted. Seeding history this way is fast, and
 * any read that touches a superseded row fails instead of passing silently.
 */
function addOpaqueHistory(path: string, table: string, latest: number): void {
  const database = new DatabaseSync(path);
  database
    .prepare(
      `WITH RECURSIVE sequences(value) AS (
         SELECT 1 UNION ALL SELECT value + 1 FROM sequences WHERE value < ?
       )
       INSERT INTO local_state_rows (
         table_name, scope_key, resource_key, sequence, idempotency_key, key_id,
         nonce, ciphertext, payload_hash, created_at, updated_at
       )
       SELECT row.table_name, row.scope_key, row.resource_key, sequences.value,
         NULL, row.key_id, row.nonce, randomblob(64), row.payload_hash,
         row.created_at, row.updated_at
       FROM local_state_rows AS row, sequences
       WHERE row.table_name = ? AND row.sequence = ?`,
    )
    .run(latest - 1, table, latest);
  database.close();
}

function rowCount(path: string, table?: string): number {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const row = (
      table
        ? database
            .prepare(
              "SELECT COUNT(*) AS n FROM local_state_rows WHERE table_name = ?",
            )
            .get(table)
        : database.prepare("SELECT COUNT(*) AS n FROM local_state_rows").get()
    ) as { n: number };
    return Number(row.n);
  } finally {
    database.close();
  }
}

test("only tables whose every resource is replaceable_current are compactable", () => {
  const tables = compactableLocalStateTables();
  assert.ok(tables.includes("developer_evidence_state_v1"));
  assert.ok(tables.includes("conversation.snapshot"));
  for (const log of [
    "task_events",
    "chat_loop_v1",
    "chat.run.v1",
    "conversation.lifecycle",
    "developer_evidence_payloads_v1",
    "scheduled_tasks",
  ]) {
    assert.equal(tables.includes(log), false, `${log} must never be compacted`);
  }
});

test("pruneSuperseded keeps only the latest row and refuses history tables", async () => {
  const path = await databasePath();
  const store = openStore(path);
  store.transaction((transaction) => {
    for (let index = 1; index <= 5; index++) {
      transaction.appendHistory({
        payload: { index },
        resourceId: "evidence-1",
        scope,
        table: "developer_evidence_state_v1",
      });
      transaction.appendHistory({
        payload: { index },
        resourceId: "task-1",
        scope,
        table: "task_events",
      });
    }
    assert.equal(
      transaction.pruneSuperseded(
        "developer_evidence_state_v1",
        scope,
        "evidence-1",
      ),
      4,
    );
    assert.throws(
      () => transaction.pruneSuperseded("task_events", scope, "task-1"),
      LocalStateIntegrityError,
    );
  });
  const latest = store.latestHistory<{ index: number }>(
    "developer_evidence_state_v1",
    scope,
    "evidence-1",
  );
  assert.equal(latest?.sequence, 5);
  assert.equal(latest?.payload.index, 5);
  // The next append continues the sequence rather than reusing a pruned one.
  store.transaction((transaction) =>
    transaction.appendHistory({
      payload: { index: 6 },
      resourceId: "evidence-1",
      scope,
      table: "developer_evidence_state_v1",
    }),
  );
  assert.equal(
    store.latestHistory("developer_evidence_state_v1", scope, "evidence-1")
      ?.sequence,
    6,
  );
  assert.equal(store.list("task_events", scope, "task-1").length, 5);
  store.close();
});

test("a new database starts at the current storage version and is not migrated", async () => {
  const path = await databasePath();
  openStore(path).close();
  const status = inspectLocalStateDatabase(path);
  assert.equal(status.applicable, true);
  assert.equal(status.storageVersion, LOCAL_STATE_STORAGE_VERSION);
  assert.equal(status.needsMigration, false);
  const report = await migrateLocalStateDatabase({ databasePath: path });
  assert.equal(report.migrated, false);
  assert.equal(existsSync(localStateBackupPath(path)), false);
});

test("maintenance ignores missing files and non local-state databases", async () => {
  const missing = await databasePath();
  assert.equal(inspectLocalStateDatabase(missing).applicable, false);
  assert.equal(
    (await migrateLocalStateDatabase({ databasePath: missing })).migrated,
    false,
  );
  const other = await databasePath();
  const database = new DatabaseSync(other);
  database.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
  database.close();
  assert.equal(
    (await migrateLocalStateDatabase({ databasePath: other })).migrated,
    false,
  );
  assert.equal(
    (await maintainLocalStateDatabase({ databasePath: other })).applicable,
    false,
  );
  assert.equal(existsSync(localStateBackupPath(other)), false);
});

/** 1,000 replaceable resources with 50 versions each, plus 2,000 log rows. */
async function legacyProfile(): Promise<{
  readonly path: string;
  readonly originalRows: number;
}> {
  const path = await databasePath();
  const store = openStore(path);
  store.transaction((transaction) => {
    for (let resource = 0; resource < 1_000; resource++) {
      transaction.write({
        payload: { resource, version: 50 },
        resourceId: `evidence-${resource}`,
        scope,
        sequence: 50,
        table: "developer_evidence_state_v1",
      });
    }
    for (let task = 0; task < 20; task++) {
      for (let event = 1; event <= 100; event++) {
        transaction.write({
          payload: { event },
          resourceId: `task-${task}`,
          scope,
          sequence: event,
          table: "task_events",
        });
      }
    }
  });
  store.close();
  addOpaqueHistory(path, "developer_evidence_state_v1", 50);
  makeLegacy(path, OLD);
  return { originalRows: rowCount(path), path };
}

function assertMigratedProfile(path: string): void {
  assert.equal(inspectLocalStateDatabase(path).needsMigration, false);
  assert.equal(rowCount(path, "developer_evidence_state_v1"), 1_000);
  assert.equal(rowCount(path, "task_events"), 2_000);
  const store = openStore(path);
  for (const resource of [0, 499, 999]) {
    const latest = store.latestHistory<{ resource: number; version: number }>(
      "developer_evidence_state_v1",
      scope,
      `evidence-${resource}`,
    );
    assert.deepEqual(latest?.payload, { resource, version: 50 });
    assert.equal(latest?.sequence, 50);
  }
  assert.equal(store.list("task_events", scope, "task-7").length, 100);
  // Writes continue from the latest sequence.
  store.transaction((transaction) =>
    transaction.appendHistory({
      payload: { resource: 0, version: 51 },
      resourceId: "evidence-0",
      scope,
      table: "developer_evidence_state_v1",
    }),
  );
  store.close();
}

test("migrates a large legacy database, keeping the untouched original as the backup", async () => {
  const { path, originalRows } = await legacyProfile();
  assert.equal(originalRows, 1_000 * 50 + 2_000);
  assert.equal(inspectLocalStateDatabase(path).needsMigration, true);

  let yields = 0;
  const report = await migrateLocalStateDatabase({
    chunkRows: 5_000,
    databasePath: path,
    now: NOW,
    yieldBetweenChunks: async () => {
      yields += 1;
    },
  });
  assert.equal(report.migrated, true);
  assert.equal(report.removedRows, 1_000 * 49);
  assert.equal(report.keptRows, 3_000);
  assert.ok(yields > 1, "the copy yields between chunks");
  assert.ok(report.bytesAfter < report.bytesBefore);
  assert.equal(report.backupPath, localStateBackupPath(path));
  assert.equal(rowCount(localStateBackupPath(path)), originalRows);
  assertMigratedProfile(path);

  const again = await migrateLocalStateDatabase({ databasePath: path });
  assert.equal(again.migrated, false);
});

test("a migration interrupted after the rename rebuilds from the backup", async () => {
  const { path, originalRows } = await legacyProfile();
  // The process stopped after renaming the original and before the copy.
  renameSync(path, localStateBackupPath(path));
  writeFileSync(`${path}.migrating`, "half-written");
  assert.equal(inspectLocalStateDatabase(path).needsMigration, true);

  const report = await migrateLocalStateDatabase({
    databasePath: path,
    now: NOW,
  });
  assert.equal(report.migrated, true);
  assert.equal(existsSync(`${path}.migrating`), false);
  assert.equal(rowCount(localStateBackupPath(path)), originalRows);
  assertMigratedProfile(path);
});

test("a failed migration puts the original back unchanged", async () => {
  const { path, originalRows } = await legacyProfile();
  // A row that violates its table's CHECK makes the copy fail midway.
  const database = new DatabaseSync(path);
  database.exec(
    "CREATE TABLE extra (value INTEGER NOT NULL CHECK (value > 0))",
  );
  database.exec("PRAGMA ignore_check_constraints = ON");
  database.exec("INSERT INTO extra (value) VALUES (0)");
  database.close();

  await assert.rejects(
    migrateLocalStateDatabase({ databasePath: path, now: NOW }),
  );
  assert.equal(existsSync(localStateBackupPath(path)), false);
  assert.equal(existsSync(`${path}.migrating`), false);
  assert.equal(rowCount(path), originalRows);
  assert.equal(inspectLocalStateDatabase(path).needsMigration, true);
});

test("an unexpected existing backup stops the migration without touching either file", async () => {
  const { path, originalRows } = await legacyProfile();
  writeFileSync(localStateBackupPath(path), "an earlier backup");
  await assert.rejects(
    migrateLocalStateDatabase({ databasePath: path, now: NOW }),
    LocalStateMaintenanceError,
  );
  assert.equal(rowCount(path), originalRows);
  assert.equal(
    readFileSync(localStateBackupPath(path), "utf8"),
    "an earlier backup",
  );
});

test("periodic maintenance compacts outside the retention window and resumes", async () => {
  const path = await databasePath();
  const store = openStore(path);
  store.transaction((transaction) => {
    for (let resource = 0; resource < 10; resource++) {
      for (let version = 1; version <= 4; version++) {
        transaction.write({
          payload: { version },
          resourceId: `index-${resource}`,
          scope,
          sequence: version,
          table: "conversation.index",
        });
      }
    }
  });
  const database = new DatabaseSync(path);
  database
    .prepare(
      "UPDATE local_state_rows SET created_at = CASE WHEN sequence <= 2 THEN ? ELSE ? END",
    )
    .run(OLD, RECENT);
  database.close();

  // Runs while the store is still open, as the application does.
  const interrupted = await maintainLocalStateDatabase({
    batchSize: 4,
    databasePath: path,
    maxBatches: 1,
    now: NOW,
  });
  assert.equal(interrupted.completed, false);
  assert.equal(interrupted.deletedRows, 4 * 2);
  const resumed = await maintainLocalStateDatabase({
    batchSize: 4,
    databasePath: path,
    now: NOW,
  });
  assert.equal(resumed.completed, true);
  assert.equal(resumed.deletedRows, 6 * 2);
  assert.equal(rowCount(path, "conversation.index"), 20);
  assert.equal(
    store.latestHistory<{ version: number }>(
      "conversation.index",
      scope,
      "index-3",
    )?.payload.version,
    4,
  );

  const immediate = await maintainLocalStateDatabase({
    databasePath: path,
    now: NOW,
    retentionDays: 0,
  });
  assert.equal(immediate.deletedRows, 10);
  assert.equal(rowCount(path, "conversation.index"), 10);
  store.close();
});

test("periodic maintenance leaves a database awaiting migration alone", async () => {
  const { path, originalRows } = await legacyProfile();
  const report = await maintainLocalStateDatabase({
    databasePath: path,
    now: NOW,
  });
  assert.equal(report.applicable, false);
  assert.equal(rowCount(path), originalRows);
});

test("vacuum runs only when maintenance flagged reclaimable space", async () => {
  const path = await databasePath();
  openStore(path).close();
  await maintainLocalStateDatabase({ databasePath: path });
  assert.equal(vacuumLocalStateDatabaseIfPending(path).vacuumed, false);

  const database = new DatabaseSync(path);
  database
    .prepare(
      "INSERT INTO local_state_maintenance_v1 (key, value, updated_at) VALUES ('vacuum_pending', '1', ?)",
    )
    .run(NOW.toISOString());
  database.close();
  assert.equal(inspectLocalStateDatabase(path).vacuumPending, true);

  const report = vacuumLocalStateDatabaseIfPending(path);
  assert.equal(report.vacuumed, true);
  assert.equal(report.quickCheck, "ok");
  assert.equal(inspectLocalStateDatabase(path).vacuumPending, false);
  openStore(path).close();
});

test("latest-state reads stay flat as history grows to 100k rows", async () => {
  const path = await databasePath();
  const store = openStore(path);
  // Real latest rows; everything beneath them is undecryptable filler, so the
  // reads below would throw if they touched any superseded row.
  store.transaction((transaction) => {
    transaction.write({
      payload: { sequence: 100_000 },
      resourceId: "large",
      scope,
      sequence: 100_000,
      table: "task_events",
    });
    for (let sequence = 1; sequence <= 1_000; sequence++) {
      transaction.write({
        payload: { sequence },
        resourceId: "small",
        scope,
        sequence,
        table: "task_events",
      });
    }
  });
  store.close();
  addOpaqueHistory(path, "task_events", 100_000);
  const reopened = openStore(path);
  assert.equal(rowCount(path, "task_events"), 101_000);

  const medianReadMs = (resourceId: string) => {
    const samples: number[] = [];
    for (let run = 0; run < 41; run++) {
      const started = performance.now();
      const latest = reopened.latestHistory<{ sequence: number }>(
        "task_events",
        scope,
        resourceId,
      );
      samples.push(performance.now() - started);
      assert.ok(latest);
    }
    return samples.sort((left, right) => left - right)[20]!;
  };
  medianReadMs("small");
  const small = medianReadMs("small");
  const large = medianReadMs("large");
  assert.equal(
    reopened.latestHistory<{ sequence: number }>("task_events", scope, "large")
      ?.payload.sequence,
    100_000,
  );
  // One indexed seek and one decrypt either way: a scan of 100x the rows
  // would be roughly 100x slower.
  assert.ok(
    large < small * 5 + 1,
    `latest read took ${large.toFixed(3)}ms at 100k rows vs ${small.toFixed(3)}ms at 1k`,
  );
  reopened.close();
});

test("verified healthy migrated database removes stale .pre-storage-v1.bak and sidecars on open", async () => {
  const path = await databasePath();
  const dir = dirname(path);
  try {
    const store = openStore(path);
    store.transaction((tx) => {
      for (let version = 1; version <= 10; version++) {
        tx.appendHistory({
          payload: { version },
          resourceId: "conversations",
          scope,
          table: "conversation.index",
        });
      }
    });
    store.close();
    makeLegacy(path, OLD);

    const report = await migrateLocalStateDatabase({
      databasePath: path,
      now: NOW,
    });
    assert.equal(report.migrated, true);
    const backup = localStateBackupPath(path);
    assert.equal(existsSync(backup), true);
    // Simulate leftover WAL/SHM sidecars beside the backup as well.
    writeFileSync(`${backup}-wal`, "stale wal sidecar");
    writeFileSync(`${backup}-shm`, "stale shm sidecar");

    // Opening the healthy migrated DB runs the startup sweep and reclaims the backup.
    const reopened = openStore(path);
    assert.equal(existsSync(backup), false);
    assert.equal(existsSync(`${backup}-wal`), false);
    assert.equal(existsSync(`${backup}-shm`), false);
    assert.equal(
      reopened.latestHistory<{ version: number }>(
        "conversation.index",
        scope,
        "conversations",
      )?.payload.version,
      10,
    );
    reopened.close();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("broken, unmigrated, or missing live database preserves .pre-storage-v1.bak untouched", async () => {
  const path = await databasePath();
  const dir = dirname(path);
  try {
    const backup = localStateBackupPath(path);

    // 1. Live database still on legacy version 0 -> backup MUST stay untouched.
    const store = openStore(path);
    store.transaction((tx) => {
      tx.appendHistory({
        payload: { version: 1 },
        resourceId: "conversations",
        scope,
        table: "conversation.index",
      });
    });
    store.close();
    makeLegacy(path, OLD);
    writeFileSync(backup, "precious-pre-migration-backup");

    const unmigrated = cleanupStaleLocalStateBackup(path);
    assert.equal(unmigrated.removed, false);
    assert.equal(unmigrated.reason, "needs_migration");
    assert.equal(existsSync(backup), true);

    // Opening a version-0 store also must NOT remove the backup.
    const legacyStore = openStore(path);
    legacyStore.close();
    assert.equal(existsSync(backup), true);

    // 2. Corrupted live database -> backup MUST stay untouched.
    writeFileSync(path, "not a valid sqlite database at all");
    const broken = cleanupStaleLocalStateBackup(path);
    assert.equal(broken.removed, false);
    assert.equal(broken.reason, "integrity_check_failed");
    assert.equal(existsSync(backup), true);

    // 3. Missing live database (interrupted migration) -> backup MUST stay untouched,
    // even if someone constructs LocalStateStore on the missing path.
    rmSync(path, { force: true });
    const missing = cleanupStaleLocalStateBackup(path);
    assert.equal(missing.removed, false);
    assert.equal(missing.reason, "database_missing");
    assert.equal(existsSync(backup), true);

    const freshStore = openStore(path);
    freshStore.close();
    assert.equal(readFileSync(backup, "utf8"), "precious-pre-migration-backup");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("LocalStateStore enforces WAL caps, truncates WAL on close, and compacts unused pages", async () => {
  const path = await databasePath();
  const dir = dirname(path);
  try {
    const store = openStore(path);
    const autocheckpoint = store
      .internalStatement("PRAGMA wal_autocheckpoint")
      .get() as { wal_autocheckpoint: number };
    const journalLimit = store
      .internalStatement("PRAGMA journal_size_limit")
      .get() as { journal_size_limit: number };
    assert.equal(
      Number(autocheckpoint.wal_autocheckpoint),
      LOCAL_STATE_WAL_AUTOCHECKPOINT_PAGES,
    );
    assert.equal(
      Number(journalLimit.journal_size_limit),
      LOCAL_STATE_JOURNAL_SIZE_LIMIT_BYTES,
    );

    // Write substantial data, then purge via retired resource deletion and compact.
    const filler = "x".repeat(4096);
    store.transaction((tx) => {
      for (let i = 0; i < 60; i++) {
        tx.write({
          payload: { blob: filler, index: i },
          resourceId: `payload_test_${i}`,
          scope,
          sequence: 1,
          table: "developer_evidence_payloads_v1",
        });
      }
    });
    const sizeWithData =
      statSync(path).size +
      (existsSync(`${path}-wal`) ? statSync(`${path}-wal`).size : 0);

    store.transaction((tx) => {
      for (let i = 0; i < 60; i++) {
        tx.deleteRetiredResource(
          "developer_evidence_payloads_v1",
          scope,
          `payload_test_${i}`,
        );
      }
      // Audit tables must remain strictly non-deletable.
      assert.throws(
        () => tx.deleteRetiredResource("task_events", scope, "task-1"),
        LocalStateIntegrityError,
      );
    });

    const compact = store.compactStorage({ vacuum: true });
    assert.equal(compact.quickCheck, "ok");
    assert.equal(compact.vacuumed, true);
    assert.equal(compact.walBytesAfter, 0);
    assert.ok(compact.bytesAfter < sizeWithData);

    // Further writes must also truncate WAL cleanly on close.
    store.transaction((tx) => {
      tx.appendHistory({
        payload: { blob: filler },
        resourceId: "evidence-wal-close",
        scope,
        table: "developer_evidence_state_v1",
      });
    });
    store.close();
    const walAfterClose = existsSync(`${path}-wal`)
      ? statSync(`${path}-wal`).size
      : 0;
    assert.equal(walAfterClose, 0);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("getFreelistStats and vacuumIfBloated shrink actual .sqlite file on disk after pruning large rows", async () => {
  const path = await databasePath();
  const dir = dirname(path);
  try {
    const store = openStore(path);
    const largeBlob = "A".repeat(16_384);
    store.transaction((tx) => {
      for (let version = 1; version <= 80; version++) {
        tx.appendHistory({
          payload: { blob: largeBlob, version },
          resourceId: "bloated-evidence",
          scope,
          table: "developer_evidence_state_v1",
        });
      }
    });
    store.checkpointWal("TRUNCATE");
    const sizeBeforePrune = statSync(path).size;
    assert.ok(
      sizeBeforePrune > 1_000_000,
      `Expected >1 MiB database before prune, got ${sizeBeforePrune}`,
    );

    // Prune superseded versions and checkpoint WITHOUT vacuum: file stays bloated with free pages!
    store.transaction((tx) => {
      const pruned = tx.pruneSuperseded(
        "developer_evidence_state_v1",
        scope,
        "bloated-evidence",
      );
      assert.equal(pruned, 79);
    });
    const noVacuumCompact = store.compactStorage({ vacuum: false });
    assert.equal(noVacuumCompact.vacuumed, false);

    const statsBefore = store.getFreelistStats();
    assert.ok(statsBefore.pageSize > 0);
    assert.ok(statsBefore.freelistCount > 0);
    assert.equal(
      statsBefore.reclaimableBytes,
      statsBefore.freelistCount * statsBefore.pageSize,
    );
    assert.equal(statsBefore.fileBytes, statSync(path).size);
    assert.ok(
      statsBefore.reclaimableBytes > 500_000,
      `Expected >500 KiB reclaimable free pages, got ${statsBefore.reclaimableBytes}`,
    );
    assert.ok(statsBefore.reclaimableRatio > 0.5);

    // Default thresholds (32 MiB free OR 64 MiB + 25%) skip small DB cleanly.
    const skipped = store.vacuumIfBloated();
    assert.equal(skipped.vacuumed, false);
    assert.equal(skipped.reason, "below_threshold");
    assert.equal(statSync(path).size, statsBefore.fileBytes);

    // Standalone read-only getFreelistStats matches open store stats.
    const standaloneStats = getFreelistStats(path);
    assert.equal(standaloneStats.freelistCount, statsBefore.freelistCount);
    assert.equal(
      standaloneStats.reclaimableBytes,
      statsBefore.reclaimableBytes,
    );

    // Ratio-based threshold (fileBytes >= 512 KiB && reclaimableRatio >= 0.25) triggers VACUUM
    // and measurably shrinks the actual .sqlite file on disk.
    const report = store.vacuumIfBloated({
      minFileBytes: 512 * 1024,
      minReclaimableBytes: 64 * 1024 * 1024,
      minReclaimableRatio: 0.25,
    });
    assert.equal(report.vacuumed, true);
    assert.equal(report.reason, "vacuumed");
    assert.equal(report.quickCheck, "ok");
    assert.equal(report.walBytesAfter, 0);
    assert.equal(report.freelistAfter.freelistCount, 0);
    assert.equal(report.freelistAfter.reclaimableBytes, 0);

    const sizeAfterVacuum = statSync(path).size;
    assert.ok(
      sizeAfterVacuum < Math.floor(sizeBeforePrune * 0.25),
      `Expected .sqlite file to shrink dramatically (${sizeBeforePrune} -> ${sizeAfterVacuum})`,
    );
    assert.ok(report.reclaimedBytes > 500_000);

    // Remaining latest row stays intact and readable after VACUUM.
    const latest = store.latestHistory<{ version: number }>(
      "developer_evidence_state_v1",
      scope,
      "bloated-evidence",
    );
    assert.equal(latest?.sequence, 80);
    assert.equal(latest?.payload.version, 80);

    // Re-bloat and verify standalone vacuumIfBloated(path) + busy/locked handling.
    store.transaction((tx) => {
      for (let version = 81; version <= 120; version++) {
        tx.appendHistory({
          payload: { blob: largeBlob, version },
          resourceId: "bloated-evidence",
          scope,
          table: "developer_evidence_state_v1",
        });
      }
      tx.pruneSuperseded(
        "developer_evidence_state_v1",
        scope,
        "bloated-evidence",
      );
    });
    store.checkpointWal("TRUNCATE");

    // Simulate an active lock from another connection with 0ms busy timeout on store:
    // vacuumIfBloated must catch busy/locked cleanly without crashing.
    const blocker = new DatabaseSync(path);
    try {
      blocker.exec("BEGIN EXCLUSIVE");
      store.internalStatement("PRAGMA busy_timeout = 0").run();
      const lockedReport = store.vacuumIfBloated({
        minReclaimableBytes: 64 * 1024,
      });
      assert.equal(lockedReport.vacuumed, false);
      assert.equal(lockedReport.reason, "busy_or_locked");
    } finally {
      blocker.exec("ROLLBACK");
      blocker.close();
      store.internalStatement("PRAGMA busy_timeout = 5000").run();
    }

    const sizeBeforeStandalone = statSync(path).size;
    store.close();

    // Closed store returns reason: "closed" cleanly without throwing.
    const closedReport = store.vacuumIfBloated({
      minReclaimableBytes: 1,
    });
    assert.equal(closedReport.vacuumed, false);
    assert.equal(closedReport.reason, "closed");

    // Standalone vacuumIfBloated(path) shrinks the file on disk too.
    const standaloneVacuum = vacuumIfBloated(path, {
      minReclaimableBytes: 64 * 1024,
    });
    assert.equal(standaloneVacuum.vacuumed, true);
    assert.equal(standaloneVacuum.quickCheck, "ok");
    assert.ok(statSync(path).size < sizeBeforeStandalone);
  } finally {
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});
