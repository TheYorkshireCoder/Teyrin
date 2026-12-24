/**
 * Recorded in `PRAGMA user_version`. Version 0 is a database written before
 * bounded storage; it needs the one-time maintenance migration (backup, then
 * compaction of superseded rows). Databases created by this build start at the
 * current version and never need it.
 */
export const LOCAL_STATE_STORAGE_VERSION = 1 as const;

/** SQLite WAL auto-checkpoint threshold (in 4 KiB pages = ~4 MiB). */
export const LOCAL_STATE_WAL_AUTOCHECKPOINT_PAGES = 1_000 as const;

/** Cap retained WAL/journal size to 8 MiB after checkpoints. */
export const LOCAL_STATE_JOURNAL_SIZE_LIMIT_BYTES = 8_388_608 as const;

/** @internal Shared by the store and the maintenance job. */
export const LOCAL_STATE_ROW_TABLE = "local_state_rows";
