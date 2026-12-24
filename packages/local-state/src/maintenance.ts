import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { LOCAL_STATE_POLICY_MATRIX } from "./policy-matrix.js";
import {
  LOCAL_STATE_JOURNAL_SIZE_LIMIT_BYTES,
  LOCAL_STATE_ROW_TABLE,
  LOCAL_STATE_STORAGE_VERSION,
  LOCAL_STATE_WAL_AUTOCHECKPOINT_PAGES,
} from "./storage-version.js";

/*
 * Storage maintenance for local-state databases.
 *
 * Only superseded rows of `replaceable_current` tables are ever removed: the
 * latest row of every resource is kept, and append-only logs, hash chains and
 * immutable content are never touched. Maintenance reads plaintext row
 * metadata only (table name, hashed keys, sequence, timestamps), so it needs
 * no profile key and never decrypts anything.
 *
 * Two entry points:
 *
 * - `migrateLocalStateDatabase` runs once per database written before bounded
 *   storage, before anything else opens it. The original file is renamed to a
 *   backup, and a compact copy of the rows worth keeping is built beside it.
 *   A filtered copy reads the file once; deleting a million scattered rows in
 *   place took several times longer. Any failure puts the original back, and a
 *   run interrupted after the rename rebuilds from the backup next time.
 * - `maintainLocalStateDatabase` runs periodically while the application has
 *   the database open, in short write transactions.
 */

const ROW_TABLE = LOCAL_STATE_ROW_TABLE;
const MAINTENANCE_TABLE = "local_state_maintenance_v1";
const DAY_MS = 24 * 60 * 60 * 1_000;
/** Free space worth reclaiming with a full VACUUM. */
const VACUUM_MIN_FREE_BYTES = 32 * 1024 * 1024;
const VACUUM_MIN_FREE_RATIO = 0.2;

/** Default thresholds for `vacuumIfBloated`: 32 MiB free, or 64 MiB file with >=25% free. */
export const LOCAL_STATE_VACUUM_MIN_RECLAIMABLE_BYTES = 32 * 1024 * 1024;
export const LOCAL_STATE_VACUUM_MIN_FILE_BYTES = 64 * 1024 * 1024;
export const LOCAL_STATE_VACUUM_MIN_RECLAIMABLE_RATIO = 0.25;

export const LOCAL_STATE_DEFAULT_RETENTION_DAYS = 30;

export class LocalStateMaintenanceError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "LocalStateMaintenanceError";
  }
}

export interface LocalStateDatabaseStatus {
  /** A local-state database exists here, or an interrupted migration does. */
  readonly applicable: boolean;
  readonly storageVersion: number;
  readonly needsMigration: boolean;
  readonly vacuumPending: boolean;
}

export interface LocalStateMigrationOptions {
  readonly databasePath: string;
  /** Superseded rows newer than this many days are kept. Defaults to 30. */
  readonly retentionDays?: number;
  readonly now?: Date;
  /** Source rows examined per copy step. Defaults to 10,000. */
  readonly chunkRows?: number;
  /** Awaited between copy steps so the caller's event loop stays responsive. */
  readonly yieldBetweenChunks?: () => Promise<void>;
}

export interface LocalStateMigrationReport {
  readonly databasePath: string;
  readonly migrated: boolean;
  /** The untouched original, kept after a migration. */
  readonly backupPath?: string;
  readonly keptRows: number;
  readonly removedRows: number;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
}

export interface LocalStateMaintenanceOptions {
  readonly databasePath: string;
  /**
   * Superseded rows newer than this many days are kept. Defaults to 30;
   * 0 keeps only the latest row of every replaceable resource.
   */
  readonly retentionDays?: number;
  readonly now?: Date;
  /** Resources compacted per write transaction. Defaults to 500. */
  readonly batchSize?: number;
  /** Awaited between batches so the caller's event loop stays responsive. */
  readonly yieldBetweenBatches?: () => Promise<void>;
  /** Stops after this many batches; the next run carries on. */
  readonly maxBatches?: number;
  readonly signal?: AbortSignal;
}

export interface LocalStateMaintenanceReport {
  readonly databasePath: string;
  /** False when absent, not local-state, or still awaiting migration. */
  readonly applicable: boolean;
  readonly deletedRows: number;
  /** False when the run stopped early (maxBatches or abort). */
  readonly completed: boolean;
  /** Enough free space to be worth a VACUUM before the next open. */
  readonly vacuumPending: boolean;
}

export interface LocalStateVacuumReport {
  readonly databasePath: string;
  readonly vacuumed: boolean;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  /** `ok`, or the first problem PRAGMA quick_check reported. */
  readonly quickCheck: string;
}

export interface LocalStateFreelistStats {
  readonly fileBytes: number;
  readonly freelistCount: number;
  readonly pageCount: number;
  readonly pageSize: number;
  readonly reclaimableBytes: number;
  readonly reclaimableRatio: number;
}

export interface LocalStateVacuumIfBloatedOptions {
  readonly minFileBytes?: number;
  readonly minReclaimableBytes?: number;
  readonly minReclaimableRatio?: number;
}

export interface LocalStateVacuumIfBloatedReport {
  readonly backupRemoved: boolean;
  readonly bytesAfter: number;
  readonly bytesBefore: number;
  readonly freelistAfter: LocalStateFreelistStats;
  readonly freelistBefore: LocalStateFreelistStats;
  readonly quickCheck: string;
  readonly reason:
    | "below_threshold"
    | "busy_or_locked"
    | "closed"
    | "in_transaction"
    | "missing"
    | "vacuumed";
  readonly reclaimedBytes: number;
  readonly vacuumed: boolean;
  readonly walBytesAfter: number;
}

export interface LocalStateBackupCleanupReport {
  readonly backupPath: string;
  readonly bytesReclaimed: number;
  readonly databasePath: string;
  readonly reason:
    | "database_missing"
    | "integrity_check_failed"
    | "needs_migration"
    | "no_backup"
    | "not_local_state"
    | "removed"
    | "unlink_failed";
  readonly removed: boolean;
}

/** Tables in which every resource keeps only its current value. */
export function compactableLocalStateTables(): readonly string[] {
  const byTable = new Map<string, boolean>();
  for (const entry of LOCAL_STATE_POLICY_MATRIX) {
    const compactable = entry.policy === "replaceable_current";
    byTable.set(entry.table, (byTable.get(entry.table) ?? true) && compactable);
  }
  return [...byTable]
    .filter(([, compactable]) => compactable)
    .map(([table]) => table)
    .sort();
}

export function localStateBackupPath(databasePath: string): string {
  return `${databasePath}.pre-storage-v${LOCAL_STATE_STORAGE_VERSION}.bak`;
}

function hasAnyBackupFiles(backupPath: string): boolean {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (existsSync(`${backupPath}${suffix}`)) return true;
  }
  return false;
}

function totalDatabaseFilesSize(path: string): number {
  let total = 0;
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    total += fileSize(`${path}${suffix}`);
  }
  return total;
}

/**
 * Verifies an already-open local-state database connection and, only when the
 * live database is healthy at the current storage version, unlinks any stale
 * `*.pre-storage-v1.bak` file (and its `-wal`/`-shm`/`-journal` siblings).
 *
 * Never touches the backup when the live database was newly created (could be
 * an interrupted migration), is still on version 0, fails `PRAGMA quick_check`,
 * or cannot complete a read/checkpoint flush.
 *
 * @internal Shared with `LocalStateStore` startup/close/compaction paths.
 */
export function cleanupVerifiedBackupOnConnection(
  database: DatabaseSync,
  databasePath: string,
  options: {
    readonly isNewDatabase?: boolean;
    readonly readOnly?: boolean;
  } = {},
): LocalStateBackupCleanupReport {
  const backupPath = localStateBackupPath(databasePath);
  if (!hasAnyBackupFiles(backupPath)) {
    return {
      backupPath,
      bytesReclaimed: 0,
      databasePath,
      reason: "no_backup",
      removed: false,
    };
  }
  if (options.isNewDatabase || !existsSync(databasePath)) {
    return {
      backupPath,
      bytesReclaimed: 0,
      databasePath,
      reason: "database_missing",
      removed: false,
    };
  }
  try {
    if (!hasTable(database, ROW_TABLE)) {
      return {
        backupPath,
        bytesReclaimed: 0,
        databasePath,
        reason: "not_local_state",
        removed: false,
      };
    }
    if (userVersion(database) < LOCAL_STATE_STORAGE_VERSION) {
      return {
        backupPath,
        bytesReclaimed: 0,
        databasePath,
        reason: "needs_migration",
        removed: false,
      };
    }
    // Verify the live table is readable and passes SQLite quick integrity check.
    database.prepare(`SELECT 1 FROM ${ROW_TABLE} LIMIT 1`).get();
    if (runQuickCheck(database) !== "ok") {
      return {
        backupPath,
        bytesReclaimed: 0,
        databasePath,
        reason: "integrity_check_failed",
        removed: false,
      };
    }
    if (!options.readOnly) {
      database.exec("PRAGMA wal_checkpoint(PASSIVE)");
    }
  } catch {
    return {
      backupPath,
      bytesReclaimed: 0,
      databasePath,
      reason: "integrity_check_failed",
      removed: false,
    };
  }

  const bytesReclaimed = totalDatabaseFilesSize(backupPath);
  try {
    removeDatabaseFiles(backupPath);
  } catch {
    return {
      backupPath,
      bytesReclaimed: 0,
      databasePath,
      reason: "unlink_failed",
      removed: false,
    };
  }
  return {
    backupPath,
    bytesReclaimed,
    databasePath,
    reason: "removed",
    removed: true,
  };
}

/**
 * Safely removes a stale `*.pre-storage-v1.bak` backup (and sibling
 * `-wal`/`-shm`/`-journal` files) once the live migrated database at
 * `databasePath` opens cleanly, is on the current schema version, and passes
 * `PRAGMA quick_check`. Never touches the backup if any check fails.
 */
export function cleanupStaleLocalStateBackup(
  databasePath: string,
): LocalStateBackupCleanupReport {
  const backupPath = localStateBackupPath(databasePath);
  if (!hasAnyBackupFiles(backupPath)) {
    return {
      backupPath,
      bytesReclaimed: 0,
      databasePath,
      reason: "no_backup",
      removed: false,
    };
  }
  if (!existsSync(databasePath)) {
    return {
      backupPath,
      bytesReclaimed: 0,
      databasePath,
      reason: "database_missing",
      removed: false,
    };
  }
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(databasePath, {
      allowExtension: false,
      readOnly: true,
    });
    return cleanupVerifiedBackupOnConnection(database, databasePath, {
      isNewDatabase: false,
      readOnly: true,
    });
  } catch {
    return {
      backupPath,
      bytesReclaimed: 0,
      databasePath,
      reason: "integrity_check_failed",
      removed: false,
    };
  } finally {
    try {
      database?.close();
    } catch {
      // Closing a failed handle is best-effort.
    }
  }
}

export function inspectLocalStateDatabase(
  databasePath: string,
): LocalStateDatabaseStatus {
  if (!existsSync(databasePath)) {
    // The original is renamed to the backup before the compact copy exists.
    const interrupted = existsSync(localStateBackupPath(databasePath));
    return {
      applicable: interrupted,
      needsMigration: interrupted,
      storageVersion: 0,
      vacuumPending: false,
    };
  }
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    if (!hasTable(database, ROW_TABLE)) {
      return {
        applicable: false,
        needsMigration: false,
        storageVersion: 0,
        vacuumPending: false,
      };
    }
    const storageVersion = userVersion(database);
    return {
      applicable: true,
      needsMigration: storageVersion < LOCAL_STATE_STORAGE_VERSION,
      storageVersion,
      vacuumPending:
        hasTable(database, MAINTENANCE_TABLE) &&
        readMarker(database, "vacuum_pending") === "1",
    };
  } finally {
    database.close();
  }
}

/**
 * Migrates one database to bounded storage. Requires exclusive access: call it
 * before any store opens the file.
 */
export async function migrateLocalStateDatabase(
  options: LocalStateMigrationOptions,
): Promise<LocalStateMigrationReport> {
  const { databasePath } = options;
  const cutoff = retentionCutoff(options.retentionDays, options.now);
  const chunkRows = options.chunkRows ?? 10_000;
  if (!Number.isSafeInteger(chunkRows) || chunkRows < 1) {
    throw new RangeError("Chunk rows must be a positive integer.");
  }
  const backupPath = localStateBackupPath(databasePath);
  const unchanged: LocalStateMigrationReport = {
    bytesAfter: fileSize(databasePath),
    bytesBefore: fileSize(databasePath),
    databasePath,
    keptRows: 0,
    migrated: false,
    removedRows: 0,
  };
  const status = inspectLocalStateDatabase(databasePath);
  if (!status.needsMigration) return unchanged;

  if (existsSync(databasePath)) {
    if (existsSync(backupPath)) {
      throw new LocalStateMaintenanceError(
        "A storage backup already exists for a database that still needs migrating; leaving both untouched.",
      );
    }
    // Fold the WAL into the main file so the renamed file is complete alone.
    const original = new DatabaseSync(databasePath);
    original.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    original.close();
    if (fileSize(`${databasePath}-wal`) > 0) {
      throw new LocalStateMaintenanceError(
        "The database is still open elsewhere; migration needs exclusive access.",
      );
    }
    renameSync(databasePath, backupPath);
    rmSync(`${databasePath}-wal`, { force: true });
    rmSync(`${databasePath}-shm`, { force: true });
  }

  const workPath = `${databasePath}.migrating`;
  try {
    const counts = await buildCompactCopy(
      backupPath,
      workPath,
      cutoff,
      chunkRows,
      options.yieldBetweenChunks,
    );
    renameSync(workPath, databasePath);
    // Opening the backup read-only leaves empty WAL sidecars beside it.
    if (fileSize(`${backupPath}-wal`) === 0) {
      rmSync(`${backupPath}-wal`, { force: true });
      rmSync(`${backupPath}-shm`, { force: true });
    }
    return {
      backupPath,
      bytesAfter: fileSize(databasePath),
      bytesBefore: fileSize(backupPath),
      databasePath,
      keptRows: counts.kept,
      migrated: true,
      removedRows: counts.source - counts.kept,
    };
  } catch (error) {
    removeDatabaseFiles(workPath);
    if (!existsSync(databasePath)) renameSync(backupPath, databasePath);
    throw error;
  }
}

/**
 * Deletes superseded rows of replaceable tables older than the retention
 * window and checkpoints the WAL. Safe while the application has the same
 * database open: every batch is a short write transaction on its own
 * connection. Does nothing to a database that still needs migrating.
 */
export async function maintainLocalStateDatabase(
  options: LocalStateMaintenanceOptions,
): Promise<LocalStateMaintenanceReport> {
  const cutoff = retentionCutoff(options.retentionDays, options.now);
  const batchSize = options.batchSize ?? 500;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new RangeError("Batch size must be a positive integer.");
  }
  const skipped: LocalStateMaintenanceReport = {
    applicable: false,
    completed: true,
    databasePath: options.databasePath,
    deletedRows: 0,
    vacuumPending: false,
  };
  const status = inspectLocalStateDatabase(options.databasePath);
  if (!status.applicable || status.needsMigration) return skipped;

  const database = openForMaintenance(options.databasePath);
  try {
    ensureMaintenanceTable(database);
    let deletedRows = 0;
    let batches = 0;
    let completed = true;
    const deleteSuperseded = database.prepare(
      `DELETE FROM ${ROW_TABLE}
       WHERE table_name = ? AND scope_key = ? AND resource_key = ?
         AND sequence < ? AND created_at < ?`,
    );
    compaction: for (const table of compactableLocalStateTables()) {
      const resources = database
        .prepare(
          `SELECT scope_key, resource_key, MAX(sequence) AS latest
           FROM ${ROW_TABLE} WHERE table_name = ?
           GROUP BY scope_key, resource_key HAVING COUNT(*) > 1`,
        )
        .all(table) as {
        latest: number;
        resource_key: string;
        scope_key: string;
      }[];
      for (let start = 0; start < resources.length; start += batchSize) {
        if (
          options.signal?.aborted ||
          (options.maxBatches !== undefined && batches >= options.maxBatches)
        ) {
          completed = false;
          break compaction;
        }
        database.exec("BEGIN IMMEDIATE");
        try {
          for (const resource of resources.slice(start, start + batchSize)) {
            deletedRows += Number(
              deleteSuperseded.run(
                table,
                resource.scope_key,
                resource.resource_key,
                resource.latest,
                cutoff,
              ).changes,
            );
          }
          database.exec("COMMIT");
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
        batches += 1;
        await options.yieldBetweenBatches?.();
      }
    }

    if (deletedRows > 0) {
      try {
        database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } catch {
        database.exec("PRAGMA wal_checkpoint(PASSIVE)");
      }
    } else {
      database.exec("PRAGMA wal_checkpoint(PASSIVE)");
    }
    if (completed) {
      writeMarker(
        database,
        "last_compacted_at",
        (options.now ?? new Date()).toISOString(),
      );
      if (worthVacuuming(database))
        writeMarker(database, "vacuum_pending", "1");
    }
    cleanupVerifiedBackupOnConnection(database, options.databasePath);
    return {
      applicable: true,
      completed,
      databasePath: options.databasePath,
      deletedRows,
      vacuumPending: readMarker(database, "vacuum_pending") === "1",
    };
  } finally {
    database.close();
  }
}

/**
 * Rewrites the file when maintenance flagged reclaimable space, then runs
 * PRAGMA quick_check. VACUUM blocks every other writer, so call this only
 * while no other connection has the database open (application startup).
 */
export function vacuumLocalStateDatabaseIfPending(
  databasePath: string,
): LocalStateVacuumReport {
  const bytesBefore = fileSize(databasePath);
  const status = inspectLocalStateDatabase(databasePath);
  if (!status.applicable || status.needsMigration || !status.vacuumPending) {
    return {
      bytesAfter: bytesBefore,
      bytesBefore,
      databasePath,
      quickCheck: "ok",
      vacuumed: false,
    };
  }
  const database = openForMaintenance(databasePath);
  try {
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    database.exec("VACUUM");
    const quickCheck = runQuickCheck(database);
    writeMarker(database, "vacuum_pending", "0");
    writeMarker(database, "last_vacuumed_at", new Date().toISOString());
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    if (quickCheck === "ok") {
      cleanupVerifiedBackupOnConnection(database, databasePath);
    }
    return {
      bytesAfter: fileSize(databasePath),
      bytesBefore,
      databasePath,
      quickCheck,
      vacuumed: true,
    };
  } finally {
    database.close();
  }
}

function emptyFreelistStats(fileBytes = 0): LocalStateFreelistStats {
  return {
    fileBytes,
    freelistCount: 0,
    pageCount: 0,
    pageSize: 0,
    reclaimableBytes: 0,
    reclaimableRatio: 0,
  };
}

function isSqliteBusyOrLockedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const candidate = error as Error & { errcode?: unknown; errstr?: unknown };
  if (typeof candidate.errcode === "number") {
    const primaryCode = candidate.errcode & 0xff;
    // SQLITE_BUSY (5) or SQLITE_LOCKED (6)
    if (primaryCode === 5 || primaryCode === 6) return true;
  }
  const text = `${error.message} ${typeof candidate.errstr === "string" ? candidate.errstr : ""}`;
  return /database is locked|database table is locked|database schema is locked|sqlite_busy|sqlite_locked|cannot vacuum|sql statements in progress/iu.test(
    text,
  );
}

/**
 * Inspects SQLite freelist and file-size metrics on an already-open connection.
 *
 * @internal Shared with `LocalStateStore.getFreelistStats()`.
 */
export function getFreelistStatsOnConnection(
  database: DatabaseSync,
  databasePath: string,
): LocalStateFreelistStats {
  const pragma = (name: string): number =>
    Number(
      (
        database.prepare(`PRAGMA ${name}`).get() as
          Record<string, number> | undefined
      )?.[name] ?? 0,
    );
  const pageSize = pragma("page_size");
  const pageCount = pragma("page_count");
  const freelistCount = pragma("freelist_count");
  const reclaimableBytes = freelistCount * pageSize;
  const fileBytes = fileSize(databasePath);
  const reclaimableRatio = pageCount > 0 ? freelistCount / pageCount : 0;
  return {
    fileBytes,
    freelistCount,
    pageCount,
    pageSize,
    reclaimableBytes,
    reclaimableRatio,
  };
}

/**
 * Reads freelist and file-size statistics for a local-state SQLite database on
 * disk without opening a write transaction.
 */
export function getFreelistStats(
  databasePath: string,
): LocalStateFreelistStats {
  if (!existsSync(databasePath)) return emptyFreelistStats(0);
  const database = new DatabaseSync(databasePath, {
    allowExtension: false,
    readOnly: true,
  });
  try {
    return getFreelistStatsOnConnection(database, databasePath);
  } finally {
    database.close();
  }
}

/**
 * Checkpoints the WAL and runs `VACUUM` + `PRAGMA quick_check(1)` on an open
 * connection when reclaimable free pages exceed the bloat threshold.
 *
 * Defaults trigger VACUUM when `reclaimableBytes >= 32 MiB` OR
 * (`fileBytes >= 64 MiB` AND `reclaimableRatio >= 0.25`).
 *
 * SQLite busy/locked errors are caught cleanly and reported as
 * `reason: "busy_or_locked"` so an active session never crashes.
 *
 * @internal Shared with `LocalStateStore.vacuumIfBloated()`.
 */
export function vacuumIfBloatedOnConnection(
  database: DatabaseSync,
  databasePath: string,
  options: LocalStateVacuumIfBloatedOptions = {},
): LocalStateVacuumIfBloatedReport {
  const minReclaimableBytes =
    options.minReclaimableBytes ?? LOCAL_STATE_VACUUM_MIN_RECLAIMABLE_BYTES;
  const minFileBytes =
    options.minFileBytes ?? LOCAL_STATE_VACUUM_MIN_FILE_BYTES;
  const minReclaimableRatio =
    options.minReclaimableRatio ?? LOCAL_STATE_VACUUM_MIN_RECLAIMABLE_RATIO;

  if (!Number.isFinite(minReclaimableBytes) || minReclaimableBytes < 0) {
    throw new RangeError("minReclaimableBytes must be a non-negative number.");
  }
  if (!Number.isFinite(minFileBytes) || minFileBytes < 0) {
    throw new RangeError("minFileBytes must be a non-negative number.");
  }
  if (
    !Number.isFinite(minReclaimableRatio) ||
    minReclaimableRatio < 0 ||
    minReclaimableRatio > 1
  ) {
    throw new RangeError(
      "minReclaimableRatio must be a finite number between 0 and 1.",
    );
  }

  const bytesBefore = fileSize(databasePath) + fileSize(`${databasePath}-wal`);
  if (database.isTransaction) {
    const stats = getFreelistStatsOnConnection(database, databasePath);
    const walBytesAfter = fileSize(`${databasePath}-wal`);
    const bytesAfter = fileSize(databasePath) + walBytesAfter;
    return {
      backupRemoved: false,
      bytesAfter,
      bytesBefore,
      freelistAfter: stats,
      freelistBefore: stats,
      quickCheck: "skipped_in_transaction",
      reason: "in_transaction",
      reclaimedBytes: 0,
      vacuumed: false,
      walBytesAfter,
    };
  }

  // Fold pending WAL frames first so freelist_count and fileBytes reflect
  // the real on-disk state before deciding whether VACUUM is needed.
  try {
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (error) {
    if (isSqliteBusyOrLockedError(error)) {
      try {
        database.exec("PRAGMA wal_checkpoint(PASSIVE)");
      } catch {
        // Best-effort while another reader holds a lock.
      }
    } else {
      throw error;
    }
  }

  const freelistBefore = getFreelistStatsOnConnection(database, databasePath);
  const shouldVacuum =
    freelistBefore.freelistCount > 0 &&
    (freelistBefore.reclaimableBytes >= minReclaimableBytes ||
      (freelistBefore.fileBytes >= minFileBytes &&
        freelistBefore.reclaimableRatio >= minReclaimableRatio));

  if (!shouldVacuum) {
    const walBytesAfter = fileSize(`${databasePath}-wal`);
    const bytesAfter = fileSize(databasePath) + walBytesAfter;
    return {
      backupRemoved: false,
      bytesAfter,
      bytesBefore,
      freelistAfter: freelistBefore,
      freelistBefore,
      quickCheck: "ok",
      reason: "below_threshold",
      reclaimedBytes: Math.max(0, bytesBefore - bytesAfter),
      vacuumed: false,
      walBytesAfter,
    };
  }

  try {
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    database.exec("VACUUM");
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (error) {
    if (isSqliteBusyOrLockedError(error)) {
      const freelistAfter = getFreelistStatsOnConnection(
        database,
        databasePath,
      );
      const walBytesAfter = fileSize(`${databasePath}-wal`);
      const bytesAfter = fileSize(databasePath) + walBytesAfter;
      return {
        backupRemoved: false,
        bytesAfter,
        bytesBefore,
        freelistAfter,
        freelistBefore,
        quickCheck: "skipped_busy",
        reason: "busy_or_locked",
        reclaimedBytes: Math.max(0, bytesBefore - bytesAfter),
        vacuumed: false,
        walBytesAfter,
      };
    }
    throw error;
  }

  const quickCheck = runQuickCheck(database);
  const backupCleanup =
    quickCheck === "ok"
      ? cleanupVerifiedBackupOnConnection(database, databasePath)
      : undefined;
  const freelistAfter = getFreelistStatsOnConnection(database, databasePath);
  const walBytesAfter = fileSize(`${databasePath}-wal`);
  const bytesAfter = fileSize(databasePath) + walBytesAfter;
  return {
    backupRemoved: backupCleanup?.removed ?? false,
    bytesAfter,
    bytesBefore,
    freelistAfter,
    freelistBefore,
    quickCheck,
    reason: "vacuumed",
    reclaimedBytes: Math.max(0, bytesBefore - bytesAfter),
    vacuumed: true,
    walBytesAfter,
  };
}

/**
 * Opens a local-state database, checkpoints the WAL, and runs `VACUUM` +
 * `PRAGMA quick_check(1)` if reclaimable freelist pages exceed the bloat
 * thresholds. Catches busy/locked errors cleanly.
 */
export function vacuumIfBloated(
  databasePath: string,
  options: LocalStateVacuumIfBloatedOptions = {},
): LocalStateVacuumIfBloatedReport {
  if (!existsSync(databasePath)) {
    const empty = emptyFreelistStats(0);
    return {
      backupRemoved: false,
      bytesAfter: 0,
      bytesBefore: 0,
      freelistAfter: empty,
      freelistBefore: empty,
      quickCheck: "ok",
      reason: "missing",
      reclaimedBytes: 0,
      vacuumed: false,
      walBytesAfter: 0,
    };
  }
  let database: DatabaseSync | undefined;
  try {
    database = openForMaintenance(databasePath);
    return vacuumIfBloatedOnConnection(database, databasePath, options);
  } catch (error) {
    if (isSqliteBusyOrLockedError(error)) {
      const size = fileSize(databasePath);
      const wal = fileSize(`${databasePath}-wal`);
      const empty = emptyFreelistStats(size);
      return {
        backupRemoved: false,
        bytesAfter: size + wal,
        bytesBefore: size + wal,
        freelistAfter: empty,
        freelistBefore: empty,
        quickCheck: "skipped_busy",
        reason: "busy_or_locked",
        reclaimedBytes: 0,
        vacuumed: false,
        walBytesAfter: wal,
      };
    }
    throw error;
  } finally {
    try {
      database?.close();
    } catch {
      // Closing a handle after an error is best-effort.
    }
  }
}

/**
 * Copies every table from `sourcePath` into a new file at `workPath`, leaving
 * out superseded replaceable rows older than `cutoff`, then verifies that
 * nothing else was lost.
 */
async function buildCompactCopy(
  sourcePath: string,
  workPath: string,
  cutoff: string,
  chunkRows: number,
  yieldBetweenChunks: (() => Promise<void>) | undefined,
): Promise<{ readonly kept: number; readonly source: number }> {
  removeDatabaseFiles(workPath);
  const target = new DatabaseSync(workPath, { allowExtension: false });
  try {
    // A half-built work file is discarded, so it needs no journal.
    target.exec("PRAGMA journal_mode = OFF");
    target.exec("PRAGMA synchronous = OFF");
    target.exec("PRAGMA cache_size = -65536");
    target
      .prepare("ATTACH DATABASE ? AS source")
      .run(`${pathToFileURL(sourcePath).href}?mode=ro`);
    const objects = target
      .prepare(
        `SELECT type, name, sql FROM source.sqlite_master
         WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'`,
      )
      .all() as { name: string; sql: string; type: string }[];
    const tables = objects.filter((object) => object.type === "table");
    for (const table of tables) target.exec(table.sql);

    const compactable = compactableLocalStateTables();
    const placeholders = compactable.map(() => "?").join(", ");
    const copyChunk = target.prepare(
      `INSERT INTO main.${ROW_TABLE}
       SELECT row.* FROM source.${ROW_TABLE} AS row
       WHERE row.rowid BETWEEN ? AND ?
         AND (
           row.table_name NOT IN (${placeholders})
           OR row.created_at >= ?
           OR row.sequence = (
             SELECT MAX(latest.sequence) FROM source.${ROW_TABLE} AS latest
             WHERE latest.table_name = row.table_name
               AND latest.scope_key = row.scope_key
               AND latest.resource_key = row.resource_key
           )
         )`,
    );
    const bounds = target
      .prepare(
        `SELECT MIN(rowid) AS low, MAX(rowid) AS high FROM source.${ROW_TABLE}`,
      )
      .get() as { high: number | null; low: number | null };
    if (bounds.low !== null && bounds.high !== null) {
      for (let low = bounds.low; low <= bounds.high; low += chunkRows) {
        target.exec("BEGIN");
        copyChunk.run(low, low + chunkRows - 1, ...compactable, cutoff);
        target.exec("COMMIT");
        await yieldBetweenChunks?.();
      }
    }
    target.exec("BEGIN");
    for (const table of tables) {
      if (table.name === ROW_TABLE) continue;
      const name = quoteIdentifier(table.name);
      target.exec(`INSERT INTO main.${name} SELECT * FROM source.${name}`);
    }
    for (const index of objects.filter((object) => object.type === "index")) {
      target.exec(index.sql);
    }
    target.exec("COMMIT");

    // Nothing outside superseded replaceable rows may have been dropped.
    const countByTable = (schema: string) =>
      new Map(
        (
          target
            .prepare(
              `SELECT table_name, COUNT(*) AS n FROM ${schema}.${ROW_TABLE}
               GROUP BY table_name`,
            )
            .all() as { n: number; table_name: string }[]
        ).map((row) => [row.table_name, Number(row.n)]),
      );
    const sourceCounts = countByTable("source");
    const keptCounts = countByTable("main");
    for (const [table, count] of sourceCounts) {
      const kept = keptCounts.get(table) ?? 0;
      if (compactable.includes(table) ? kept < 1 : kept !== count) {
        throw new LocalStateMaintenanceError(
          `Storage migration would lose rows of ${table}; the original was restored.`,
        );
      }
    }
    for (const table of tables) {
      if (table.name === ROW_TABLE) continue;
      const name = quoteIdentifier(table.name);
      const count = (schema: string) =>
        Number(
          (
            target
              .prepare(`SELECT COUNT(*) AS n FROM ${schema}.${name}`)
              .get() as { n: number }
          ).n,
        );
      if (count("main") !== count("source")) {
        throw new LocalStateMaintenanceError(
          `Storage migration would lose rows of ${table.name}; the original was restored.`,
        );
      }
    }
    target.exec("DETACH DATABASE source");
    target.exec(`PRAGMA user_version = ${LOCAL_STATE_STORAGE_VERSION}`);
    target.exec("PRAGMA journal_mode = WAL");
    const quickCheck = runQuickCheck(target);
    if (quickCheck !== "ok") {
      throw new LocalStateMaintenanceError(
        `Migrated storage failed its integrity check (${quickCheck}); the original was restored.`,
      );
    }
    const sum = (counts: Map<string, number>) =>
      [...counts.values()].reduce((total, value) => total + value, 0);
    return { kept: sum(keptCounts), source: sum(sourceCounts) };
  } finally {
    target.close();
  }
}

function retentionCutoff(
  retentionDays: number | undefined,
  now?: Date,
): string {
  const days = retentionDays ?? LOCAL_STATE_DEFAULT_RETENTION_DAYS;
  if (!Number.isFinite(days) || days < 0) {
    throw new RangeError("Retention days must be zero or more.");
  }
  return new Date((now ?? new Date()).getTime() - days * DAY_MS).toISOString();
}

function openForMaintenance(databasePath: string): DatabaseSync {
  const database = new DatabaseSync(databasePath, { allowExtension: false });
  database.exec("PRAGMA journal_mode = WAL");
  database.exec(
    `PRAGMA wal_autocheckpoint = ${LOCAL_STATE_WAL_AUTOCHECKPOINT_PAGES}`,
  );
  database.exec(
    `PRAGMA journal_size_limit = ${LOCAL_STATE_JOURNAL_SIZE_LIMIT_BYTES}`,
  );
  database.exec("PRAGMA synchronous = FULL");
  database.exec("PRAGMA trusted_schema = OFF");
  database.exec("PRAGMA busy_timeout = 5000");
  database.exec("PRAGMA cache_size = -16384");
  return database;
}

function hasTable(database: DatabaseSync, name: string): boolean {
  return (
    database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  );
}

function userVersion(database: DatabaseSync): number {
  const row = database.prepare("PRAGMA user_version").get() as
    { user_version?: number } | undefined;
  return Number(row?.user_version ?? 0);
}

function ensureMaintenanceTable(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${MAINTENANCE_TABLE} (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
  `);
}

function readMarker(database: DatabaseSync, key: string): string | undefined {
  if (!hasTable(database, MAINTENANCE_TABLE)) return undefined;
  const row = database
    .prepare(`SELECT value FROM ${MAINTENANCE_TABLE} WHERE key = ?`)
    .get(key) as { value?: string } | undefined;
  return row?.value;
}

function writeMarker(database: DatabaseSync, key: string, value: string): void {
  ensureMaintenanceTable(database);
  database
    .prepare(
      `INSERT INTO ${MAINTENANCE_TABLE} (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(key, value, new Date().toISOString());
}

function worthVacuuming(database: DatabaseSync): boolean {
  const pragma = (name: string) =>
    Number(
      (database.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[
        name
      ] ?? 0,
    );
  const pageSize = pragma("page_size");
  const pageCount = pragma("page_count");
  const freePages = pragma("freelist_count");
  if (pageCount === 0) return false;
  return (
    freePages * pageSize >= VACUUM_MIN_FREE_BYTES &&
    freePages / pageCount >= VACUUM_MIN_FREE_RATIO
  );
}

function runQuickCheck(database: DatabaseSync): string {
  const row = database.prepare("PRAGMA quick_check(1)").get() as
    { quick_check?: string } | undefined;
  return row?.quick_check ?? "unknown";
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function fileSize(path: string): number {
  try {
    return existsSync(path) ? statSync(path).size : 0;
  } catch {
    return 0;
  }
}

function removeDatabaseFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    rmSync(`${path}${suffix}`, { force: true });
  }
}
