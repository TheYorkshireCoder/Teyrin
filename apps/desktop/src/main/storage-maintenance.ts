import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { LocalStateMigrationReport } from "@teyrin/local-state" with {
  "resolution-mode": "import",
};

const DAY_MS = 24 * 60 * 60 * 1_000;

/** The main process is CommonJS; local-state is an ES module. */
const loadLocalState = () => import("@teyrin/local-state");

export interface StorageStartupOutcome {
  readonly migrated: readonly LocalStateMigrationReport[];
  readonly vacuumed: number;
  /** Databases left as they were because a step failed; the app still opens them. */
  readonly failed: readonly string[];
}

/**
 * Every local-state database under the profile's secure directory, including
 * one whose migration stopped after its original was renamed to the backup.
 */
export async function findLocalStateDatabases(
  userDataDirectory: string,
): Promise<string[]> {
  const backupSuffix = (await loadLocalState()).localStateBackupPath("");
  const found = new Set<string>();
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > 6) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path, depth + 1);
      else if (!entry.isFile()) continue;
      else if (entry.name.endsWith(".sqlite")) found.add(path);
      else if (entry.name.endsWith(backupSuffix)) {
        found.add(path.slice(0, -backupSuffix.length));
      }
    }
  };
  await walk(join(userDataDirectory, "secure"), 0);
  return [...found].sort();
}

/**
 * Runs before any store opens a database: finishes the one-time bounded
 * storage migration and any VACUUM that maintenance asked for. A failure
 * leaves that database as it was; the app opens it unchanged.
 */
export async function prepareLocalStorage(
  userDataDirectory: string,
  hooks: { readonly onMigrationStart?: () => void } = {},
): Promise<StorageStartupOutcome> {
  const {
    inspectLocalStateDatabase,
    migrateLocalStateDatabase,
    vacuumLocalStateDatabaseIfPending,
  } = await loadLocalState();
  const databases = await findLocalStateDatabases(userDataDirectory);
  const failed: string[] = [];
  const pending = databases.filter((databasePath) => {
    try {
      return inspectLocalStateDatabase(databasePath).needsMigration;
    } catch {
      failed.push(databasePath);
      return false;
    }
  });
  if (pending.length > 0) hooks.onMigrationStart?.();
  const migrated: LocalStateMigrationReport[] = [];
  for (const databasePath of pending) {
    try {
      const report = await migrateLocalStateDatabase({
        databasePath,
        yieldBetweenChunks: () => nextTurn(),
      });
      if (report.migrated) {
        migrated.push(report);
        console.info(
          `[storage] migrated ${basename(databasePath)}: kept ${report.keptRows} rows, removed ${report.removedRows}, ${megabytes(report.bytesBefore)} -> ${megabytes(report.bytesAfter)}`,
        );
      }
    } catch (error) {
      failed.push(databasePath);
      console.warn(
        `[storage] migration of ${basename(databasePath)} failed; it was left unchanged (${errorName(error)})`,
      );
    }
  }
  let vacuumed = 0;
  for (const databasePath of databases) {
    if (failed.includes(databasePath)) continue;
    try {
      const report = vacuumLocalStateDatabaseIfPending(databasePath);
      if (report.vacuumed) {
        vacuumed += 1;
        console.info(
          `[storage] compacted ${basename(databasePath)}: ${megabytes(report.bytesBefore)} -> ${megabytes(report.bytesAfter)}, quick_check ${report.quickCheck}`,
        );
      }
    } catch (error) {
      console.warn(
        `[storage] vacuum of ${basename(databasePath)} failed (${errorName(error)})`,
      );
    }
  }
  return { failed, migrated, vacuumed };
}

/**
 * Compacts superseded rows in the background while the app runs: first after
 * `initialDelayMs`, then every `intervalMs`. Each batch is a short transaction
 * followed by a turn of the event loop.
 */
export function startStorageMaintenance(
  userDataDirectory: string,
  options: {
    readonly initialDelayMs?: number;
    readonly intervalMs?: number;
  } = {},
): { stop(): void } {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const run = async (): Promise<void> => {
    const { maintainLocalStateDatabase } = await loadLocalState();
    for (const databasePath of await findLocalStateDatabases(
      userDataDirectory,
    )) {
      if (controller.signal.aborted) return;
      try {
        const report = await maintainLocalStateDatabase({
          databasePath,
          signal: controller.signal,
          yieldBetweenBatches: () => nextTurn(),
        });
        if (report.deletedRows > 0) {
          console.info(
            `[storage] removed ${report.deletedRows} superseded rows from ${basename(databasePath)}`,
          );
        }
      } catch (error) {
        console.warn(
          `[storage] maintenance of ${basename(databasePath)} failed (${errorName(error)})`,
        );
      }
    }
  };
  const schedule = (delay: number) => {
    timer = setTimeout(() => {
      void run().finally(() => {
        if (!controller.signal.aborted) {
          schedule(options.intervalMs ?? DAY_MS);
        }
      });
    }, delay);
    timer.unref();
  };
  schedule(options.initialDelayMs ?? 10 * 60 * 1_000);
  return {
    stop() {
      controller.abort();
      if (timer) clearTimeout(timer);
    },
  };
}

function megabytes(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(0)} MB`;
}

/** The error's class only: messages can carry paths. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown error";
}
