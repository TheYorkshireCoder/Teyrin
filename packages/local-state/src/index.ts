import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  assertCanonicalScopeV2,
  type CanonicalScopeV2,
} from "@teyrin/contracts";
import {
  cleanupVerifiedBackupOnConnection,
  getFreelistStatsOnConnection,
  vacuumIfBloatedOnConnection,
  type LocalStateFreelistStats,
  type LocalStateVacuumIfBloatedOptions,
  type LocalStateVacuumIfBloatedReport,
} from "./maintenance.js";
import { R3_POLICY_VERSION, resolveLocalStatePolicy } from "./policy-matrix.js";
import {
  LOCAL_STATE_JOURNAL_SIZE_LIMIT_BYTES,
  LOCAL_STATE_ROW_TABLE,
  LOCAL_STATE_STORAGE_VERSION,
  LOCAL_STATE_WAL_AUTOCHECKPOINT_PAGES,
} from "./storage-version.js";

export * from "./policy-matrix.js";
export * from "./maintenance.js";
export {
  LOCAL_STATE_JOURNAL_SIZE_LIMIT_BYTES,
  LOCAL_STATE_STORAGE_VERSION,
  LOCAL_STATE_WAL_AUTOCHECKPOINT_PAGES,
} from "./storage-version.js";

export const LOCAL_STATE_SCHEMA_VERSION = "2026-08-12" as const;
export const LOCAL_STATE_SCHEMA_VERSION_V2 = "2026-09-13" as const;

const ROW_TABLE = LOCAL_STATE_ROW_TABLE;
const RESOURCE_AUTHORITY_TABLE_V2 = "local_state_resource_authority_v2";
const CURRENT_ROWS_TABLE_V2 = "local_state_current_rows_v2";
const HISTORY_HEADS_TABLE_V2 = "local_state_history_heads_v2";
const CURRENT_RECEIPTS_TABLE_V2 = "local_state_current_receipts_v2";
const MIGRATION_JOBS_TABLE_V2 = "local_state_migration_jobs_v2";

const PROFILE_KEY_BYTES = 32;
const MAX_CURRENT_RECEIPTS = 256;
const RECEIPT_TTL_MS = 30 * 24 * 60 * 60 * 1_000; // 30 days
const COMPACT_MIN_FREE_BYTES = 1_048_576; // 1 MiB
const COMPACT_MIN_FREE_RATIO = 0.1;

/**
 * Developer-intelligence snapshot/evidence/index tables whose rows may be
 * physically purged once their parent snapshot has been retired from the
 * bounded retention window. Audit hash-chains and conversation/task logs are
 * intentionally excluded and can never be deleted through this surface.
 */
const RETIREABLE_EVIDENCE_TABLES: ReadonlySet<string> = new Set([
  "developer_connector_cursors_v1",
  "developer_evidence_by_snapshot_v1",
  "developer_evidence_envelopes_v1",
  "developer_evidence_generations_v1",
  "developer_evidence_payloads_v1",
  "developer_evidence_snapshot_state_v1",
  "developer_evidence_snapshots_v1",
  "developer_evidence_state_v1",
  "developer_evidence_summary_v1",
  "developer_repository_index_commits_v1",
  "developer_repository_indexes_v1",
]);

export interface LocalStateCompactReport {
  readonly backupRemoved: boolean;
  readonly bytesAfter: number;
  readonly bytesBefore: number;
  readonly quickCheck: string;
  readonly vacuumed: boolean;
  readonly walBytesAfter: number;
}

export interface LocalStateProfileKey {
  readonly key: Uint8Array;
  readonly keyId: string;
}

/** Electron supplies a safeStorage-unwrapped key in production. */
export interface LocalStateProfileKeyProvider {
  getProfileKey(profileId: string): LocalStateProfileKey;
}

export interface LocalStateStoreOptions {
  readonly databasePath: string;
  readonly keyProvider: LocalStateProfileKeyProvider;
  readonly profileId: string;
}

export interface LocalStateWrite<T> {
  readonly idempotencyKey?: string;
  readonly payload: T;
  readonly resourceId: string;
  readonly scope: CanonicalScopeV2;
  readonly sequence: number;
  readonly table: string;
}

export interface LocalStateAppendHistoryWrite<T> {
  readonly idempotencyKey?: string;
  readonly payload: T;
  readonly resourceId: string;
  readonly scope: CanonicalScopeV2;
  readonly table: string;
}

export interface LocalStateRead<T> {
  readonly createdAt: string;
  readonly idempotencyLookup?: string;
  readonly payload: T;
  readonly resourceId: string;
  readonly scope: CanonicalScopeV2;
  readonly sequence: number;
  readonly updatedAt: string;
}

export interface LocalStateCurrentWrite<T> {
  readonly expectedRevision?: number;
  readonly idempotencyKey?: string;
  readonly payload: T;
  readonly resourceId: string;
  readonly scope: CanonicalScopeV2;
  readonly table: string;
}

export interface LocalStateCurrentRead<T> {
  readonly createdAt: string;
  readonly payload: T;
  readonly resourceId: string;
  readonly revision: number;
  readonly scope: CanonicalScopeV2;
  readonly updatedAt: string;
}

export interface LocalStateHistoryProjectionRead<T> {
  readonly createdAt: string;
  readonly payload: T;
  readonly resourceId: string;
  readonly scope: CanonicalScopeV2;
  readonly sourceSequence: number;
  readonly terminalDigest: string;
  readonly updatedAt: string;
}

export interface LocalStateAppendWithProjectionWrite<TRecord, TProjection> {
  readonly idempotencyKey?: string;
  readonly payload: TRecord;
  readonly projection: TProjection;
  readonly resourceId: string;
  readonly scope: CanonicalScopeV2;
  readonly table: string;
}

export interface LocalStateResourceAuthorityV2 {
  readonly authorityHmac: string;
  readonly currentHash: string;
  readonly keyId: string;
  readonly mode: "legacy_v1" | "current_v2";
  readonly policyVersion: string;
  readonly resourceKey: string;
  readonly revision: number;
  readonly scopeKey: string;
  readonly sourceSequence: number;
  readonly tableName: string;
  readonly updatedAt: string;
}

export interface LocalStateEncryptedDatabaseRow {
  readonly ciphertext: Uint8Array;
  readonly created_at: string;
  readonly idempotency_key: string | null;
  readonly key_id: string;
  readonly nonce: Uint8Array;
  readonly payload_hash: string;
  readonly resource_key: string;
  readonly scope_key: string;
  readonly sequence: number;
  readonly table_name: string;
  readonly updated_at: string;
}

export interface LocalStateEncryptedCurrentRowV2 {
  readonly ciphertext: Uint8Array;
  readonly created_at: string;
  readonly key_id: string;
  readonly nonce: Uint8Array;
  readonly payload_hash: string;
  readonly resource_key: string;
  readonly revision: number;
  readonly scope_key: string;
  readonly table_name: string;
  readonly updated_at: string;
}

export interface LocalStateEncryptedHistoryHeadRowV2 {
  readonly ciphertext: Uint8Array;
  readonly created_at: string;
  readonly key_id: string;
  readonly nonce: Uint8Array;
  readonly payload_hash: string;
  readonly resource_key: string;
  readonly scope_key: string;
  readonly source_sequence: number;
  readonly table_name: string;
  readonly terminal_digest: string;
  readonly updated_at: string;
}

export interface LocalStateAuthorityRowV2 {
  readonly authority_hmac: string;
  readonly current_hash: string;
  readonly key_id: string;
  readonly mode: string;
  readonly policy_version: string;
  readonly resource_key: string;
  readonly revision: number;
  readonly scope_key: string;
  readonly source_sequence: number;
  readonly table_name: string;
  readonly updated_at: string;
}

export class LocalStateIntegrityError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "LocalStateIntegrityError";
  }
}

export class LocalStateStore {
  #closed = false;
  readonly #database: DatabaseSync;
  readonly #databasePath: string;
  readonly #key: Buffer;
  readonly #keyId: string;
  readonly #profileId: string;

  public constructor(options: LocalStateStoreOptions) {
    assertIdentifier(options.profileId, "Local state profileId");
    const supplied = options.keyProvider.getProfileKey(options.profileId);
    assertIdentifier(supplied.keyId, "Local state keyId");
    if (supplied.key.byteLength !== PROFILE_KEY_BYTES) {
      throw new TypeError("Local state profile key must be exactly 32 bytes.");
    }
    this.#key = Buffer.from(supplied.key);
    this.#keyId = supplied.keyId;
    this.#profileId = options.profileId;
    const databasePath = resolve(options.databasePath);
    this.#databasePath = databasePath;
    mkdirSync(dirname(databasePath), { recursive: true });
    this.#database = new DatabaseSync(databasePath, {
      enableForeignKeyConstraints: true,
      allowExtension: false,
    });
    this.#database.exec("PRAGMA journal_mode = WAL");
    this.#database.exec(
      `PRAGMA wal_autocheckpoint = ${LOCAL_STATE_WAL_AUTOCHECKPOINT_PAGES}`,
    );
    this.#database.exec(
      `PRAGMA journal_size_limit = ${LOCAL_STATE_JOURNAL_SIZE_LIMIT_BYTES}`,
    );
    this.#database.exec("PRAGMA synchronous = FULL");
    this.#database.exec("PRAGMA foreign_keys = ON");
    this.#database.exec("PRAGMA trusted_schema = OFF");
    this.#database.exec("PRAGMA busy_timeout = 5000");
    const isNewDatabase =
      this.#database
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(ROW_TABLE) === undefined;
    this.#database.exec(`
      CREATE TABLE IF NOT EXISTS ${ROW_TABLE} (
        table_name TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        idempotency_key TEXT,
        key_id TEXT NOT NULL,
        nonce BLOB NOT NULL,
        ciphertext BLOB NOT NULL,
        payload_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (table_name, scope_key, resource_key, sequence),
        UNIQUE (table_name, scope_key, resource_key, idempotency_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS local_state_rows_resource_index
        ON ${ROW_TABLE} (table_name, scope_key, resource_key, sequence);

      CREATE TABLE IF NOT EXISTS ${RESOURCE_AUTHORITY_TABLE_V2} (
        table_name TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('legacy_v1', 'current_v2')),
        policy_version TEXT NOT NULL,
        source_sequence INTEGER NOT NULL CHECK (source_sequence >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 0),
        current_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        key_id TEXT NOT NULL,
        authority_hmac TEXT NOT NULL,
        PRIMARY KEY (table_name, scope_key, resource_key)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS ${CURRENT_ROWS_TABLE_V2} (
        table_name TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        key_id TEXT NOT NULL,
        nonce BLOB NOT NULL,
        ciphertext BLOB NOT NULL,
        payload_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (table_name, scope_key, resource_key)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS ${HISTORY_HEADS_TABLE_V2} (
        table_name TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        source_sequence INTEGER NOT NULL CHECK (source_sequence >= 0),
        terminal_digest TEXT NOT NULL,
        key_id TEXT NOT NULL,
        nonce BLOB NOT NULL,
        ciphertext BLOB NOT NULL,
        payload_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (table_name, scope_key, resource_key)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS ${CURRENT_RECEIPTS_TABLE_V2} (
        table_name TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        idempotency_lookup TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        revision INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (table_name, scope_key, resource_key, idempotency_lookup)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS local_state_current_receipts_resource_created_idx
        ON ${CURRENT_RECEIPTS_TABLE_V2} (table_name, scope_key, resource_key, created_at);

      CREATE TABLE IF NOT EXISTS ${MIGRATION_JOBS_TABLE_V2} (
        owner TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        phase TEXT NOT NULL,
        cursor TEXT,
        policy_version TEXT NOT NULL,
        job_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner, resource_key)
      ) STRICT;
    `);
    // Opening never scans the whole file: a full integrity check on a large
    // profile cost seconds per store at every launch. The maintenance job runs
    // quick_check after compaction instead, and AEAD still authenticates every
    // row that is read.
    if (isNewDatabase) {
      this.#database.exec(
        `PRAGMA user_version = ${LOCAL_STATE_STORAGE_VERSION}`,
      );
    } else {
      // Startup sweep: when an already-migrated database opens cleanly and a
      // stale *.pre-storage-v1.bak exists beside it, verify integrity and
      // safely unlink the backup so users reclaim disk space on next launch.
      cleanupVerifiedBackupOnConnection(this.#database, databasePath, {
        isNewDatabase,
      });
    }
  }

  /**
   * Checkpoints the WAL file cleanly. Call after bulk pruning or on shutdown
   * so the WAL never stays bloated at tens of megabytes.
   */
  public checkpointWal(mode: "PASSIVE" | "TRUNCATE" = "TRUNCATE"): void {
    if (this.#closed || this.#database.isTransaction) return;
    try {
      this.#database.exec(`PRAGMA wal_checkpoint(${mode})`);
    } catch {
      if (mode !== "PASSIVE") {
        try {
          this.#database.exec("PRAGMA wal_checkpoint(PASSIVE)");
        } catch {
          // Best-effort when another reader holds a lock.
        }
      }
    }
  }

  /**
   * Truncates the WAL, reclaims unused SQLite pages via VACUUM when
   * worthwhile (or requested), verifies quick_check integrity, and sweeps any
   * stale verified migration backup.
   */
  public compactStorage(
    options: { readonly vacuum?: boolean } = {},
  ): LocalStateCompactReport {
    if (this.#closed) {
      throw new LocalStateIntegrityError("Local state store is closed.");
    }
    if (this.#database.isTransaction) {
      throw new LocalStateIntegrityError(
        "Cannot compact storage inside an active transaction.",
      );
    }
    const bytesBefore =
      safeFileSize(this.#databasePath) +
      safeFileSize(`${this.#databasePath}-wal`);
    this.checkpointWal("TRUNCATE");
    const pragmaNumber = (name: string): number =>
      Number(
        (
          this.#database.prepare(`PRAGMA ${name}`).get() as
            Record<string, number> | undefined
        )?.[name] ?? 0,
      );
    const pageSize = pragmaNumber("page_size");
    const pageCount = pragmaNumber("page_count");
    const freePages = pragmaNumber("freelist_count");
    const shouldVacuum =
      options.vacuum === true ||
      (options.vacuum !== false &&
        freePages > 0 &&
        pageCount > 0 &&
        (freePages * pageSize >= COMPACT_MIN_FREE_BYTES ||
          freePages / pageCount >= COMPACT_MIN_FREE_RATIO));

    let vacuumed = false;
    if (shouldVacuum) {
      this.#database.exec("VACUUM");
      this.checkpointWal("TRUNCATE");
      vacuumed = true;
    }
    const quickCheckRow = this.#database
      .prepare("PRAGMA quick_check(1)")
      .get() as { quick_check?: string } | undefined;
    const quickCheck = quickCheckRow?.quick_check ?? "unknown";
    const backupCleanup =
      quickCheck === "ok"
        ? cleanupVerifiedBackupOnConnection(this.#database, this.#databasePath)
        : undefined;
    const walBytesAfter = safeFileSize(`${this.#databasePath}-wal`);
    const bytesAfter = safeFileSize(this.#databasePath) + walBytesAfter;
    return {
      backupRemoved: backupCleanup?.removed ?? false,
      bytesAfter,
      bytesBefore,
      quickCheck,
      vacuumed,
      walBytesAfter,
    };
  }

  /**
   * Returns SQLite freelist and file-size metrics (`freelistCount`, `pageSize`,
   * `reclaimableBytes`, `fileBytes`, `pageCount`, `reclaimableRatio`).
   */
  public getFreelistStats(): LocalStateFreelistStats {
    if (this.#closed) {
      throw new LocalStateIntegrityError("Local state store is closed.");
    }
    return getFreelistStatsOnConnection(this.#database, this.#databasePath);
  }

  /**
   * Checkpoints the WAL and runs `VACUUM` + `PRAGMA quick_check(1)` when
   * reclaimable free pages exceed the bloat threshold (defaults:
   * `reclaimableBytes >= 32 MiB` OR `fileBytes >= 64 MiB && reclaimableRatio >= 0.25`).
   *
   * Never crashes an active session on busy/locked/closed/in-transaction states.
   */
  public vacuumIfBloated(
    options: LocalStateVacuumIfBloatedOptions = {},
  ): LocalStateVacuumIfBloatedReport {
    if (this.#closed) {
      const fileBytes = safeFileSize(this.#databasePath);
      const walBytes = safeFileSize(`${this.#databasePath}-wal`);
      const empty: LocalStateFreelistStats = {
        fileBytes,
        freelistCount: 0,
        pageCount: 0,
        pageSize: 0,
        reclaimableBytes: 0,
        reclaimableRatio: 0,
      };
      return {
        backupRemoved: false,
        bytesAfter: fileBytes + walBytes,
        bytesBefore: fileBytes + walBytes,
        freelistAfter: empty,
        freelistBefore: empty,
        quickCheck: "skipped_closed",
        reason: "closed",
        reclaimedBytes: 0,
        vacuumed: false,
        walBytesAfter: walBytes,
      };
    }
    return vacuumIfBloatedOnConnection(
      this.#database,
      this.#databasePath,
      options,
    );
  }

  public close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Another connection may hold a read lock; closing still succeeds.
    }
    this.#database.close();
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public get internalKeyId(): string {
    return this.#keyId;
  }

  /** Executes a synchronous, fail-closed write transaction under SQLite's writer lock. */
  public transaction<T>(
    operation: (transaction: LocalStateTransaction) => T,
  ): T {
    if (this.#database.isTransaction) {
      throw new LocalStateIntegrityError(
        "Nested local-state transactions are prohibited.",
      );
    }
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation(new LocalStateTransactionImpl(this));
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.#database.exec("ROLLBACK");
      } catch {
        // The original error is more informative and the connection fails closed.
      }
      throw error;
    }
  }

  public read<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    sequence: number,
  ): LocalStateRead<T> | undefined {
    return new LocalStateTransactionImpl(this).read(
      table,
      scope,
      resourceId,
      sequence,
    );
  }

  public list<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateRead<T>[] {
    return new LocalStateTransactionImpl(this).list(table, scope, resourceId);
  }

  public latestHistory<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateRead<T> | undefined {
    return new LocalStateTransactionImpl(this).latestHistory(
      table,
      scope,
      resourceId,
    );
  }

  public tailHistory<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    limit: number,
  ): LocalStateRead<T>[] {
    return new LocalStateTransactionImpl(this).tailHistory(
      table,
      scope,
      resourceId,
      limit,
    );
  }

  public listHistoryPage<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    afterSequence: number,
    limit: number,
  ): LocalStateRead<T>[] {
    return new LocalStateTransactionImpl(this).listHistoryPage(
      table,
      scope,
      resourceId,
      afterSequence,
      limit,
    );
  }

  public readCurrent<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateCurrentRead<T> | undefined {
    return new LocalStateTransactionImpl(this).readCurrent(
      table,
      scope,
      resourceId,
    );
  }

  public readHistoryProjection<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateHistoryProjectionRead<T> | undefined {
    return new LocalStateTransactionImpl(this).readHistoryProjection(
      table,
      scope,
      resourceId,
    );
  }

  public getAuthority(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateResourceAuthorityV2 | undefined {
    return new LocalStateTransactionImpl(this).getAuthority(
      table,
      scope,
      resourceId,
    );
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalAssertTable(table: string): void {
    assertIdentifier(table, "Local state table");
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalDerive(label: string, value: string): string {
    return createHmac("sha256", this.#key)
      .update(
        `${LOCAL_STATE_SCHEMA_VERSION}:${this.#profileId}:${label}:${value}`,
        "utf8",
      )
      .digest("hex");
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalScopeKey(scope: CanonicalScopeV2): string {
    assertCanonicalScopeV2(scope, "Local state scope");
    return this.internalDerive("scope", stableJson(scope));
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalResourceKey(scopeKey: string, resourceId: string): string {
    assertIdentifier(resourceId, "Local state resourceId");
    return this.internalDerive("resource", `${scopeKey}:${resourceId}`);
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalIdempotencyKey(
    scopeKey: string,
    resourceId: string,
    key: string,
  ): string {
    assertIdentifier(key, "Local state idempotencyKey");
    return this.internalDerive(
      "idempotency",
      `${scopeKey}:${resourceId}:${key}`,
    );
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalAad(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    sequence: number,
  ): Buffer {
    return Buffer.from(
      stableJson({
        resourceId,
        schemaVersion: LOCAL_STATE_SCHEMA_VERSION,
        scope,
        sequence,
        table,
      }),
      "utf8",
    );
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalAadV2Current(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    revision: number,
  ): Buffer {
    return Buffer.from(
      stableJson({
        domain: "local_state_current_v2",
        resourceId,
        revision,
        schemaVersion: LOCAL_STATE_SCHEMA_VERSION_V2,
        scope,
        table,
      }),
      "utf8",
    );
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalAadV2HistoryHead(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    sourceSequence: number,
    terminalDigest: string,
  ): Buffer {
    return Buffer.from(
      stableJson({
        domain: "local_state_history_head_v2",
        resourceId,
        schemaVersion: LOCAL_STATE_SCHEMA_VERSION_V2,
        scope,
        sourceSequence,
        table,
        terminalDigest,
      }),
      "utf8",
    );
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalEncrypt<T>(write: LocalStateWrite<T>): {
    ciphertext: Buffer;
    nonce: Buffer;
    payloadHash: string;
  } {
    const payload = Buffer.from(stableJson(write.payload), "utf8");
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(
      this.internalAad(
        write.table,
        write.scope,
        write.resourceId,
        write.sequence,
      ),
    );
    const ciphertext = Buffer.concat([
      cipher.update(payload),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return {
      ciphertext,
      nonce,
      payloadHash: createHash("sha256").update(payload).digest("hex"),
    };
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalDecrypt<T>(
    row: LocalStateEncryptedDatabaseRow,
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): T {
    if (row.key_id !== this.#keyId || row.ciphertext.byteLength < 17) {
      throw new LocalStateIntegrityError(
        "Local-state key or ciphertext is invalid.",
      );
    }
    try {
      const tag = row.ciphertext.subarray(-16);
      const encrypted = row.ciphertext.subarray(0, -16);
      const decipher = createDecipheriv("aes-256-gcm", this.#key, row.nonce);
      decipher.setAAD(this.internalAad(table, scope, resourceId, row.sequence));
      decipher.setAuthTag(tag);
      const payload = Buffer.concat([
        decipher.update(encrypted),
        decipher.final(),
      ]);
      const actualHash = createHash("sha256").update(payload).digest();
      const expectedHash = Buffer.from(row.payload_hash, "hex");
      if (
        expectedHash.byteLength !== actualHash.byteLength ||
        !timingSafeEqual(expectedHash, actualHash)
      ) {
        throw new LocalStateIntegrityError(
          "Local-state payload hash is invalid.",
        );
      }
      return JSON.parse(payload.toString("utf8")) as T;
    } catch (error) {
      if (error instanceof LocalStateIntegrityError) throw error;
      throw new LocalStateIntegrityError(
        "Local-state encrypted row authentication failed.",
      );
    }
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalEncryptV2Current<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    revision: number,
    payloadValue: T,
  ): {
    ciphertext: Buffer;
    nonce: Buffer;
    payloadHash: string;
  } {
    const payload = Buffer.from(stableJson(payloadValue), "utf8");
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(
      this.internalAadV2Current(table, scope, resourceId, revision),
    );
    const ciphertext = Buffer.concat([
      cipher.update(payload),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return {
      ciphertext,
      nonce,
      payloadHash: createHash("sha256").update(payload).digest("hex"),
    };
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalDecryptV2Current<T>(
    row: LocalStateEncryptedCurrentRowV2,
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): T {
    if (row.key_id !== this.#keyId || row.ciphertext.byteLength < 17) {
      throw new LocalStateIntegrityError(
        "Local-state key or ciphertext is invalid.",
      );
    }
    try {
      const tag = row.ciphertext.subarray(-16);
      const encrypted = row.ciphertext.subarray(0, -16);
      const decipher = createDecipheriv("aes-256-gcm", this.#key, row.nonce);
      decipher.setAAD(
        this.internalAadV2Current(table, scope, resourceId, row.revision),
      );
      decipher.setAuthTag(tag);
      const payload = Buffer.concat([
        decipher.update(encrypted),
        decipher.final(),
      ]);
      const actualHash = createHash("sha256").update(payload).digest();
      const expectedHash = Buffer.from(row.payload_hash, "hex");
      if (
        expectedHash.byteLength !== actualHash.byteLength ||
        !timingSafeEqual(expectedHash, actualHash)
      ) {
        throw new LocalStateIntegrityError(
          "Local-state payload hash is invalid.",
        );
      }
      return JSON.parse(payload.toString("utf8")) as T;
    } catch (error) {
      if (error instanceof LocalStateIntegrityError) throw error;
      throw new LocalStateIntegrityError(
        "Local-state encrypted row authentication failed.",
      );
    }
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalEncryptV2HistoryHead<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    sourceSequence: number,
    terminalDigest: string,
    payloadValue: T,
  ): {
    ciphertext: Buffer;
    nonce: Buffer;
    payloadHash: string;
  } {
    const payload = Buffer.from(stableJson(payloadValue), "utf8");
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(
      this.internalAadV2HistoryHead(
        table,
        scope,
        resourceId,
        sourceSequence,
        terminalDigest,
      ),
    );
    const ciphertext = Buffer.concat([
      cipher.update(payload),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return {
      ciphertext,
      nonce,
      payloadHash: createHash("sha256").update(payload).digest("hex"),
    };
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalDecryptV2HistoryHead<T>(
    row: LocalStateEncryptedHistoryHeadRowV2,
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): T {
    if (row.key_id !== this.#keyId || row.ciphertext.byteLength < 17) {
      throw new LocalStateIntegrityError(
        "Local-state key or ciphertext is invalid.",
      );
    }
    try {
      const tag = row.ciphertext.subarray(-16);
      const encrypted = row.ciphertext.subarray(0, -16);
      const decipher = createDecipheriv("aes-256-gcm", this.#key, row.nonce);
      decipher.setAAD(
        this.internalAadV2HistoryHead(
          table,
          scope,
          resourceId,
          row.source_sequence,
          row.terminal_digest,
        ),
      );
      decipher.setAuthTag(tag);
      const payload = Buffer.concat([
        decipher.update(encrypted),
        decipher.final(),
      ]);
      const actualHash = createHash("sha256").update(payload).digest();
      const expectedHash = Buffer.from(row.payload_hash, "hex");
      if (
        expectedHash.byteLength !== actualHash.byteLength ||
        !timingSafeEqual(expectedHash, actualHash)
      ) {
        throw new LocalStateIntegrityError(
          "Local-state payload hash is invalid.",
        );
      }
      return JSON.parse(payload.toString("utf8")) as T;
    } catch (error) {
      if (error instanceof LocalStateIntegrityError) throw error;
      throw new LocalStateIntegrityError(
        "Local-state encrypted row authentication failed.",
      );
    }
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalComputeAuthorityHmac(
    tableName: string,
    scopeKey: string,
    resourceKey: string,
    mode: string,
    policyVersion: string,
    sourceSequence: number,
    revision: number,
    currentHash: string,
    updatedAt: string,
    keyId: string,
  ): string {
    return createHmac("sha256", this.#key)
      .update(
        `${LOCAL_STATE_SCHEMA_VERSION_V2}:${this.#profileId}:authority:${tableName}:${scopeKey}:${resourceKey}:${mode}:${policyVersion}:${sourceSequence}:${revision}:${currentHash}:${updatedAt}:${keyId}`,
        "utf8",
      )
      .digest("hex");
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalVerifyAuthorityHmac(row: LocalStateAuthorityRowV2): void {
    const expected = this.internalComputeAuthorityHmac(
      row.table_name,
      row.scope_key,
      row.resource_key,
      row.mode,
      row.policy_version,
      row.source_sequence,
      row.revision,
      row.current_hash,
      row.updated_at,
      row.key_id,
    );
    const expectedBuf = Buffer.from(expected, "hex");
    const actualBuf = Buffer.from(row.authority_hmac, "hex");
    if (
      expectedBuf.byteLength !== actualBuf.byteLength ||
      !timingSafeEqual(expectedBuf, actualBuf)
    ) {
      throw new LocalStateIntegrityError(
        "Local-state authority HMAC verification failed.",
      );
    }
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalRowFrom(
    record: Record<string, unknown>,
  ): LocalStateEncryptedDatabaseRow {
    const binary = (name: string): Uint8Array => {
      const value = record[name];
      if (!(value instanceof Uint8Array))
        throw new LocalStateIntegrityError(`Local-state ${name} is invalid.`);
      return value;
    };
    const text = (name: string): string => {
      const value = record[name];
      if (typeof value !== "string")
        throw new LocalStateIntegrityError(`Local-state ${name} is invalid.`);
      return value;
    };
    const sequence = record.sequence;
    if (
      typeof sequence !== "number" ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1
    ) {
      throw new LocalStateIntegrityError("Local-state sequence is invalid.");
    }
    const rawIdempotency = record.idempotency_key;
    if (rawIdempotency !== null && typeof rawIdempotency !== "string") {
      throw new LocalStateIntegrityError(
        "Local-state idempotency key is invalid.",
      );
    }
    return {
      ciphertext: binary("ciphertext"),
      created_at: text("created_at"),
      idempotency_key: rawIdempotency,
      key_id: text("key_id"),
      nonce: binary("nonce"),
      payload_hash: text("payload_hash"),
      resource_key: text("resource_key"),
      scope_key: text("scope_key"),
      sequence,
      table_name: text("table_name"),
      updated_at: text("updated_at"),
    };
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalCurrentRowFrom(
    record: Record<string, unknown>,
  ): LocalStateEncryptedCurrentRowV2 {
    const binary = (name: string): Uint8Array => {
      const value = record[name];
      if (!(value instanceof Uint8Array))
        throw new LocalStateIntegrityError(`Local-state ${name} is invalid.`);
      return value;
    };
    const text = (name: string): string => {
      const value = record[name];
      if (typeof value !== "string")
        throw new LocalStateIntegrityError(`Local-state ${name} is invalid.`);
      return value;
    };
    const revision = record.revision;
    if (
      typeof revision !== "number" ||
      !Number.isSafeInteger(revision) ||
      revision < 1
    ) {
      throw new LocalStateIntegrityError("Local-state revision is invalid.");
    }
    return {
      ciphertext: binary("ciphertext"),
      created_at: text("created_at"),
      key_id: text("key_id"),
      nonce: binary("nonce"),
      payload_hash: text("payload_hash"),
      resource_key: text("resource_key"),
      revision,
      scope_key: text("scope_key"),
      table_name: text("table_name"),
      updated_at: text("updated_at"),
    };
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalHistoryHeadRowFrom(
    record: Record<string, unknown>,
  ): LocalStateEncryptedHistoryHeadRowV2 {
    const binary = (name: string): Uint8Array => {
      const value = record[name];
      if (!(value instanceof Uint8Array))
        throw new LocalStateIntegrityError(`Local-state ${name} is invalid.`);
      return value;
    };
    const text = (name: string): string => {
      const value = record[name];
      if (typeof value !== "string")
        throw new LocalStateIntegrityError(`Local-state ${name} is invalid.`);
      return value;
    };
    const sourceSequence = record.source_sequence;
    if (
      typeof sourceSequence !== "number" ||
      !Number.isSafeInteger(sourceSequence) ||
      sourceSequence < 0
    ) {
      throw new LocalStateIntegrityError(
        "Local-state source sequence is invalid.",
      );
    }
    return {
      ciphertext: binary("ciphertext"),
      created_at: text("created_at"),
      key_id: text("key_id"),
      nonce: binary("nonce"),
      payload_hash: text("payload_hash"),
      resource_key: text("resource_key"),
      scope_key: text("scope_key"),
      source_sequence: sourceSequence,
      table_name: text("table_name"),
      terminal_digest: text("terminal_digest"),
      updated_at: text("updated_at"),
    };
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalAuthorityFrom(
    record: Record<string, unknown>,
  ): LocalStateAuthorityRowV2 {
    const text = (name: string): string => {
      const value = record[name];
      if (typeof value !== "string")
        throw new LocalStateIntegrityError(`Local-state ${name} is invalid.`);
      return value;
    };
    const sourceSequence = record.source_sequence;
    if (
      typeof sourceSequence !== "number" ||
      !Number.isSafeInteger(sourceSequence) ||
      sourceSequence < 0
    ) {
      throw new LocalStateIntegrityError(
        "Local-state authority source sequence is invalid.",
      );
    }
    const revision = record.revision;
    if (
      typeof revision !== "number" ||
      !Number.isSafeInteger(revision) ||
      revision < 0
    ) {
      throw new LocalStateIntegrityError(
        "Local-state authority revision is invalid.",
      );
    }
    return {
      authority_hmac: text("authority_hmac"),
      current_hash: text("current_hash"),
      key_id: text("key_id"),
      mode: text("mode"),
      policy_version: text("policy_version"),
      resource_key: text("resource_key"),
      revision,
      scope_key: text("scope_key"),
      source_sequence: sourceSequence,
      table_name: text("table_name"),
      updated_at: text("updated_at"),
    };
  }

  /** @internal Shared only with the repository-owned transaction facade. */
  public internalStatement(sql: string): StatementSync {
    return this.#database.prepare(sql);
  }
}

/** Repository-owned transaction capabilities exposed to approved state facades. */
export interface LocalStateTransaction {
  write<T>(write: LocalStateWrite<T>): LocalStateRead<T>;
  appendHistory<T>(write: LocalStateAppendHistoryWrite<T>): LocalStateRead<T>;
  /**
   * Deletes every row older than the latest for one resource whose policy is
   * `replaceable_current`, so only the current value remains. Returns the
   * number of rows removed. Refuses any other policy.
   */
  pruneSuperseded(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): number;
  /**
   * Physically deletes all rows for one retired resource in an allow-listed
   * retireable developer-intelligence evidence/snapshot table. Refuses all
   * other tables (including audit logs and hash chains).
   */
  deleteRetiredResource(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): number;
  /**
   * Keeps only the latest `keepLatest` rows for one resource in an
   * allow-listed retireable developer-intelligence table. Refuses all other
   * tables.
   */
  pruneRetireableHistory(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    keepLatest: number,
  ): number;
  read<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    sequence: number,
  ): LocalStateRead<T> | undefined;
  list<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateRead<T>[];
  byIdempotency<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    idempotencyKey: string,
  ): LocalStateRead<T> | undefined;
  latestHistory<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateRead<T> | undefined;
  tailHistory<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    limit: number,
  ): LocalStateRead<T>[];
  listHistoryPage<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    afterSequence: number,
    limit: number,
  ): LocalStateRead<T>[];
  readCurrent<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateCurrentRead<T> | undefined;
  replaceCurrent<T>(write: LocalStateCurrentWrite<T>): LocalStateCurrentRead<T>;
  readHistoryProjection<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateHistoryProjectionRead<T> | undefined;
  appendHistoryWithProjection<TRecord, TProjection>(
    write: LocalStateAppendWithProjectionWrite<TRecord, TProjection>,
  ): {
    history: LocalStateRead<TRecord>;
    projection: LocalStateHistoryProjectionRead<TProjection>;
  };
  getAuthority(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateResourceAuthorityV2 | undefined;
  setAuthorityMarker(params: {
    table: string;
    scope: CanonicalScopeV2;
    resourceId: string;
    mode: "legacy_v1" | "current_v2";
    policyVersion?: string;
    sourceSequence?: number;
    revision?: number;
    currentHash?: string;
  }): LocalStateResourceAuthorityV2;
}

/** @internal The concrete transaction implementation remains local-state owned. */
class LocalStateTransactionImpl implements LocalStateTransaction {
  public constructor(private readonly store: LocalStateStore) {}

  public write<T>(write: LocalStateWrite<T>): LocalStateRead<T> {
    this.store.internalAssertTable(write.table);
    assertCanonicalScopeV2(write.scope, "Local state scope");
    assertIdentifier(write.resourceId, "Local state resourceId");
    assertSequence(write.sequence);
    const scopeKey = this.store.internalScopeKey(write.scope);
    const resourceKey = this.store.internalResourceKey(
      scopeKey,
      write.resourceId,
    );
    const idempotencyLookup = write.idempotencyKey
      ? this.store.internalIdempotencyKey(
          scopeKey,
          write.resourceId,
          write.idempotencyKey,
        )
      : undefined;
    const encrypted = this.store.internalEncrypt(write);
    const now = new Date().toISOString();
    this.store
      .internalStatement(
        `
      INSERT INTO ${ROW_TABLE} (
        table_name, scope_key, resource_key, sequence, idempotency_key, key_id,
        nonce, ciphertext, payload_hash, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        write.table,
        scopeKey,
        resourceKey,
        write.sequence,
        idempotencyLookup ?? null,
        this.store.internalKeyId,
        encrypted.nonce,
        encrypted.ciphertext,
        encrypted.payloadHash,
        now,
        now,
      );
    return {
      createdAt: now,
      idempotencyLookup,
      payload: write.payload,
      resourceId: write.resourceId,
      scope: write.scope,
      sequence: write.sequence,
      updatedAt: now,
    };
  }

  public appendHistory<T>(
    write: LocalStateAppendHistoryWrite<T>,
  ): LocalStateRead<T> {
    this.store.internalAssertTable(write.table);
    assertCanonicalScopeV2(write.scope, "Local state scope");
    assertIdentifier(write.resourceId, "Local state resourceId");

    const scopeKey = this.store.internalScopeKey(write.scope);
    const resourceKey = this.store.internalResourceKey(
      scopeKey,
      write.resourceId,
    );

    const maxRow = this.store
      .internalStatement(
        `SELECT MAX(sequence) as max_sequence FROM ${ROW_TABLE}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ?`,
      )
      .get(write.table, scopeKey, resourceKey) as
      { max_sequence: number | null } | undefined;

    const nextSequence = (maxRow?.max_sequence ?? 0) + 1;

    return this.write<T>({
      idempotencyKey: write.idempotencyKey,
      payload: write.payload,
      resourceId: write.resourceId,
      scope: write.scope,
      sequence: nextSequence,
      table: write.table,
    });
  }

  public pruneSuperseded(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): number {
    this.store.internalAssertTable(table);
    assertCanonicalScopeV2(scope, "Local state scope");
    assertIdentifier(resourceId, "Local state resourceId");
    if (
      resolveLocalStatePolicy(table, resourceId)?.policy !==
      "replaceable_current"
    ) {
      throw new LocalStateIntegrityError(
        `Only replaceable_current resources can be pruned ('${table}').`,
      );
    }
    const scopeKey = this.store.internalScopeKey(scope);
    const resourceKey = this.store.internalResourceKey(scopeKey, resourceId);
    const result = this.store
      .internalStatement(
        `DELETE FROM ${ROW_TABLE}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ?
           AND sequence < (
             SELECT MAX(sequence) FROM ${ROW_TABLE}
             WHERE table_name = ? AND scope_key = ? AND resource_key = ?
           )`,
      )
      .run(table, scopeKey, resourceKey, table, scopeKey, resourceKey);
    return Number(result.changes);
  }

  public deleteRetiredResource(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): number {
    this.store.internalAssertTable(table);
    assertCanonicalScopeV2(scope, "Local state scope");
    assertIdentifier(resourceId, "Local state resourceId");
    if (!RETIREABLE_EVIDENCE_TABLES.has(table)) {
      throw new LocalStateIntegrityError(
        `Table '${table}' is not eligible for retired resource deletion.`,
      );
    }
    const scopeKey = this.store.internalScopeKey(scope);
    const resourceKey = this.store.internalResourceKey(scopeKey, resourceId);
    const result = this.store
      .internalStatement(
        `DELETE FROM ${ROW_TABLE}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ?`,
      )
      .run(table, scopeKey, resourceKey);
    return Number(result.changes);
  }

  public pruneRetireableHistory(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    keepLatest: number,
  ): number {
    this.store.internalAssertTable(table);
    assertCanonicalScopeV2(scope, "Local state scope");
    assertIdentifier(resourceId, "Local state resourceId");
    if (!Number.isSafeInteger(keepLatest) || keepLatest < 1) {
      throw new TypeError("keepLatest must be a positive integer.");
    }
    if (!RETIREABLE_EVIDENCE_TABLES.has(table)) {
      throw new LocalStateIntegrityError(
        `Table '${table}' is not eligible for retireable history pruning.`,
      );
    }
    const scopeKey = this.store.internalScopeKey(scope);
    const resourceKey = this.store.internalResourceKey(scopeKey, resourceId);
    const result = this.store
      .internalStatement(
        `DELETE FROM ${ROW_TABLE}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ?
           AND sequence NOT IN (
             SELECT sequence FROM ${ROW_TABLE}
             WHERE table_name = ? AND scope_key = ? AND resource_key = ?
             ORDER BY sequence DESC
             LIMIT ?
           )`,
      )
      .run(
        table,
        scopeKey,
        resourceKey,
        table,
        scopeKey,
        resourceKey,
        keepLatest,
      );
    return Number(result.changes);
  }

  public read<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    sequence: number,
  ): LocalStateRead<T> | undefined {
    this.store.internalAssertTable(table);
    assertCanonicalScopeV2(scope, "Local state scope");
    assertIdentifier(resourceId, "Local state resourceId");
    assertSequence(sequence);
    const scopeKey = this.store.internalScopeKey(scope);
    const row = this.store
      .internalStatement(
        `
      SELECT * FROM ${ROW_TABLE}
      WHERE table_name = ? AND scope_key = ? AND resource_key = ? AND sequence = ?
    `,
      )
      .get(
        table,
        scopeKey,
        this.store.internalResourceKey(scopeKey, resourceId),
        sequence,
      );
    return row
      ? this.#toRead<T>(
          this.store.internalRowFrom(row),
          table,
          scope,
          resourceId,
        )
      : undefined;
  }

  public list<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateRead<T>[] {
    this.store.internalAssertTable(table);
    assertCanonicalScopeV2(scope, "Local state scope");
    assertIdentifier(resourceId, "Local state resourceId");
    const scopeKey = this.store.internalScopeKey(scope);
    const rows = this.store
      .internalStatement(
        `
      SELECT * FROM ${ROW_TABLE}
      WHERE table_name = ? AND scope_key = ? AND resource_key = ?
      ORDER BY sequence ASC
    `,
      )
      .all(
        table,
        scopeKey,
        this.store.internalResourceKey(scopeKey, resourceId),
      );
    return rows.map((row) =>
      this.#toRead<T>(
        this.store.internalRowFrom(row),
        table,
        scope,
        resourceId,
      ),
    );
  }

  public byIdempotency<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    idempotencyKey: string,
  ): LocalStateRead<T> | undefined {
    this.store.internalAssertTable(table);
    assertCanonicalScopeV2(scope, "Local state scope");
    assertIdentifier(resourceId, "Local state resourceId");
    const scopeKey = this.store.internalScopeKey(scope);
    const lookup = this.store.internalIdempotencyKey(
      scopeKey,
      resourceId,
      idempotencyKey,
    );
    const row = this.store
      .internalStatement(
        `
      SELECT * FROM ${ROW_TABLE}
      WHERE table_name = ? AND scope_key = ? AND resource_key = ? AND idempotency_key = ?
    `,
      )
      .get(
        table,
        scopeKey,
        this.store.internalResourceKey(scopeKey, resourceId),
        lookup,
      );
    return row
      ? this.#toRead<T>(
          this.store.internalRowFrom(row),
          table,
          scope,
          resourceId,
        )
      : undefined;
  }

  public latestHistory<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateRead<T> | undefined {
    this.store.internalAssertTable(table);
    assertCanonicalScopeV2(scope, "Local state scope");
    assertIdentifier(resourceId, "Local state resourceId");

    const scopeKey = this.store.internalScopeKey(scope);
    const resourceKey = this.store.internalResourceKey(scopeKey, resourceId);

    const row = this.store
      .internalStatement(
        `SELECT * FROM ${ROW_TABLE}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ?
         ORDER BY sequence DESC LIMIT 1`,
      )
      .get(table, scopeKey, resourceKey);

    return row
      ? this.#toRead<T>(
          this.store.internalRowFrom(row),
          table,
          scope,
          resourceId,
        )
      : undefined;
  }

  public tailHistory<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    limit: number,
  ): LocalStateRead<T>[] {
    this.store.internalAssertTable(table);
    assertCanonicalScopeV2(scope, "Local state scope");
    assertIdentifier(resourceId, "Local state resourceId");
    assertSequence(limit);

    const scopeKey = this.store.internalScopeKey(scope);
    const resourceKey = this.store.internalResourceKey(scopeKey, resourceId);

    const rows = this.store
      .internalStatement(
        `SELECT * FROM ${ROW_TABLE}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ?
         ORDER BY sequence DESC LIMIT ?`,
      )
      .all(table, scopeKey, resourceKey, limit);

    const reads = rows.map((row) =>
      this.#toRead<T>(
        this.store.internalRowFrom(row),
        table,
        scope,
        resourceId,
      ),
    );
    return reads.reverse();
  }

  public listHistoryPage<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
    afterSequence: number,
    limit: number,
  ): LocalStateRead<T>[] {
    this.store.internalAssertTable(table);
    assertCanonicalScopeV2(scope, "Local state scope");
    assertIdentifier(resourceId, "Local state resourceId");
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
      throw new TypeError(
        "Local state afterSequence must be a non-negative integer.",
      );
    }
    assertSequence(limit);

    const scopeKey = this.store.internalScopeKey(scope);
    const resourceKey = this.store.internalResourceKey(scopeKey, resourceId);

    const rows = this.store
      .internalStatement(
        `SELECT * FROM ${ROW_TABLE}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ? AND sequence > ?
         ORDER BY sequence ASC LIMIT ?`,
      )
      .all(table, scopeKey, resourceKey, afterSequence, limit);

    return rows.map((row) =>
      this.#toRead<T>(
        this.store.internalRowFrom(row),
        table,
        scope,
        resourceId,
      ),
    );
  }

  public readCurrent<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateCurrentRead<T> | undefined {
    this.store.internalAssertTable(table);
    assertCanonicalScopeV2(scope, "Local state scope");
    assertIdentifier(resourceId, "Local state resourceId");

    const policy = resolveLocalStatePolicy(table, resourceId);
    if (policy && policy.policy === "legacy_v1_only") {
      return undefined;
    }

    const scopeKey = this.store.internalScopeKey(scope);
    const resourceKey = this.store.internalResourceKey(scopeKey, resourceId);

    const authorityRow = this.store
      .internalStatement(
        `SELECT * FROM ${RESOURCE_AUTHORITY_TABLE_V2}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ?`,
      )
      .get(table, scopeKey, resourceKey) as Record<string, unknown> | undefined;

    if (!authorityRow) {
      return undefined;
    }

    const authority = this.store.internalAuthorityFrom(authorityRow);
    this.store.internalVerifyAuthorityHmac(authority);

    if (authority.mode === "legacy_v1") {
      return undefined;
    }

    const currentRow = this.store
      .internalStatement(
        `SELECT * FROM ${CURRENT_ROWS_TABLE_V2}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ?`,
      )
      .get(table, scopeKey, resourceKey) as Record<string, unknown> | undefined;

    if (!currentRow) {
      throw new LocalStateIntegrityError(
        "Current row missing for cutover current_v2 resource.",
      );
    }

    const current = this.store.internalCurrentRowFrom(currentRow);
    if (
      current.payload_hash !== authority.current_hash ||
      current.revision !== authority.revision
    ) {
      throw new LocalStateIntegrityError(
        "Current row hash or revision mismatch with authority.",
      );
    }

    const payload = this.store.internalDecryptV2Current<T>(
      current,
      table,
      scope,
      resourceId,
    );

    return {
      createdAt: current.created_at,
      payload,
      resourceId,
      revision: current.revision,
      scope,
      updatedAt: current.updated_at,
    };
  }

  public replaceCurrent<T>(
    write: LocalStateCurrentWrite<T>,
  ): LocalStateCurrentRead<T> {
    this.store.internalAssertTable(write.table);
    assertCanonicalScopeV2(write.scope, "Local state scope");
    assertIdentifier(write.resourceId, "Local state resourceId");

    const policy = resolveLocalStatePolicy(write.table, write.resourceId);
    if (policy && policy.policy === "legacy_v1_only") {
      throw new LocalStateIntegrityError(
        `Table '${write.table}' with resource '${write.resourceId}' is legacy_v1_only and cannot use replaceCurrent.`,
      );
    }

    const scopeKey = this.store.internalScopeKey(write.scope);
    const resourceKey = this.store.internalResourceKey(
      scopeKey,
      write.resourceId,
    );
    const now = new Date().toISOString();
    const requestHash = createHash("sha256")
      .update(stableJson(write.payload))
      .digest("hex");

    if (write.idempotencyKey) {
      const lookup = this.store.internalIdempotencyKey(
        scopeKey,
        write.resourceId,
        write.idempotencyKey,
      );
      const existingReceipt = this.store
        .internalStatement(
          `SELECT * FROM ${CURRENT_RECEIPTS_TABLE_V2}
           WHERE table_name = ? AND scope_key = ? AND resource_key = ? AND idempotency_lookup = ?`,
        )
        .get(write.table, scopeKey, resourceKey, lookup) as
        | {
            expires_at: string;
            request_hash: string;
            revision: number;
          }
        | undefined;

      if (existingReceipt) {
        if (existingReceipt.expires_at > now) {
          if (existingReceipt.request_hash !== requestHash) {
            throw new LocalStateIntegrityError(
              "Idempotent current request conflict: different payload for same idempotency key.",
            );
          }
          const current = this.readCurrent<T>(
            write.table,
            write.scope,
            write.resourceId,
          );
          if (!current) {
            throw new LocalStateIntegrityError(
              "Idempotent receipt exists but current row is missing.",
            );
          }
          return current;
        } else {
          this.store
            .internalStatement(
              `DELETE FROM ${CURRENT_RECEIPTS_TABLE_V2}
               WHERE table_name = ? AND scope_key = ? AND resource_key = ? AND idempotency_lookup = ?`,
            )
            .run(write.table, scopeKey, resourceKey, lookup);
        }
      }
    }

    const existingAuthorityRow = this.store
      .internalStatement(
        `SELECT * FROM ${RESOURCE_AUTHORITY_TABLE_V2}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ?`,
      )
      .get(write.table, scopeKey, resourceKey) as
      Record<string, unknown> | undefined;

    let currentRevision = 0;
    if (existingAuthorityRow) {
      const authority = this.store.internalAuthorityFrom(existingAuthorityRow);
      this.store.internalVerifyAuthorityHmac(authority);
      currentRevision = authority.revision;
    }

    if (write.expectedRevision !== undefined) {
      if (write.expectedRevision !== currentRevision) {
        throw new LocalStateIntegrityError(
          `Revision conflict: expected revision ${write.expectedRevision}, but current revision is ${currentRevision}.`,
        );
      }
    }

    const nextRevision = currentRevision + 1;
    const encrypted = this.store.internalEncryptV2Current(
      write.table,
      write.scope,
      write.resourceId,
      nextRevision,
      write.payload,
    );

    this.store
      .internalStatement(
        `INSERT INTO ${CURRENT_ROWS_TABLE_V2} (
          table_name, scope_key, resource_key, revision, key_id,
          nonce, ciphertext, payload_hash, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (table_name, scope_key, resource_key) DO UPDATE SET
          revision = excluded.revision,
          key_id = excluded.key_id,
          nonce = excluded.nonce,
          ciphertext = excluded.ciphertext,
          payload_hash = excluded.payload_hash,
          updated_at = excluded.updated_at`,
      )
      .run(
        write.table,
        scopeKey,
        resourceKey,
        nextRevision,
        this.store.internalKeyId,
        encrypted.nonce,
        encrypted.ciphertext,
        encrypted.payloadHash,
        now,
        now,
      );

    const policyVersion = policy?.policyVersion ?? R3_POLICY_VERSION;
    const authorityHmac = this.store.internalComputeAuthorityHmac(
      write.table,
      scopeKey,
      resourceKey,
      "current_v2",
      policyVersion,
      0,
      nextRevision,
      encrypted.payloadHash,
      now,
      this.store.internalKeyId,
    );

    this.store
      .internalStatement(
        `INSERT INTO ${RESOURCE_AUTHORITY_TABLE_V2} (
          table_name, scope_key, resource_key, mode, policy_version,
          source_sequence, revision, current_hash, updated_at, key_id, authority_hmac
        ) VALUES (?, ?, ?, 'current_v2', ?, 0, ?, ?, ?, ?, ?)
        ON CONFLICT (table_name, scope_key, resource_key) DO UPDATE SET
          mode = 'current_v2',
          policy_version = excluded.policy_version,
          revision = excluded.revision,
          current_hash = excluded.current_hash,
          updated_at = excluded.updated_at,
          key_id = excluded.key_id,
          authority_hmac = excluded.authority_hmac`,
      )
      .run(
        write.table,
        scopeKey,
        resourceKey,
        policyVersion,
        nextRevision,
        encrypted.payloadHash,
        now,
        this.store.internalKeyId,
        authorityHmac,
      );

    if (write.idempotencyKey) {
      const lookup = this.store.internalIdempotencyKey(
        scopeKey,
        write.resourceId,
        write.idempotencyKey,
      );
      const expiresAt = new Date(Date.now() + RECEIPT_TTL_MS).toISOString();

      this.store
        .internalStatement(
          `INSERT INTO ${CURRENT_RECEIPTS_TABLE_V2} (
            table_name, scope_key, resource_key, idempotency_lookup,
            request_hash, revision, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (table_name, scope_key, resource_key, idempotency_lookup) DO UPDATE SET
            request_hash = excluded.request_hash,
            revision = excluded.revision,
            expires_at = excluded.expires_at`,
        )
        .run(
          write.table,
          scopeKey,
          resourceKey,
          lookup,
          requestHash,
          nextRevision,
          now,
          expiresAt,
        );

      const countRow = this.store
        .internalStatement(
          `SELECT COUNT(*) as cnt FROM ${CURRENT_RECEIPTS_TABLE_V2}
           WHERE table_name = ? AND scope_key = ? AND resource_key = ?`,
        )
        .get(write.table, scopeKey, resourceKey) as { cnt: number };

      if (countRow.cnt > MAX_CURRENT_RECEIPTS) {
        const excess = countRow.cnt - MAX_CURRENT_RECEIPTS;
        this.store
          .internalStatement(
            `DELETE FROM ${CURRENT_RECEIPTS_TABLE_V2}
             WHERE table_name = ? AND scope_key = ? AND resource_key = ?
               AND idempotency_lookup IN (
                 SELECT idempotency_lookup FROM ${CURRENT_RECEIPTS_TABLE_V2}
                 WHERE table_name = ? AND scope_key = ? AND resource_key = ?
                 ORDER BY created_at ASC
                 LIMIT ?
               )`,
          )
          .run(
            write.table,
            scopeKey,
            resourceKey,
            write.table,
            scopeKey,
            resourceKey,
            excess,
          );
      }
    }

    return {
      createdAt: now,
      payload: write.payload,
      resourceId: write.resourceId,
      revision: nextRevision,
      scope: write.scope,
      updatedAt: now,
    };
  }

  public readHistoryProjection<T>(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateHistoryProjectionRead<T> | undefined {
    this.store.internalAssertTable(table);
    assertCanonicalScopeV2(scope, "Local state scope");
    assertIdentifier(resourceId, "Local state resourceId");

    const scopeKey = this.store.internalScopeKey(scope);
    const resourceKey = this.store.internalResourceKey(scopeKey, resourceId);

    const authorityRow = this.store
      .internalStatement(
        `SELECT * FROM ${RESOURCE_AUTHORITY_TABLE_V2}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ?`,
      )
      .get(table, scopeKey, resourceKey) as Record<string, unknown> | undefined;

    if (!authorityRow) {
      return undefined;
    }

    const authority = this.store.internalAuthorityFrom(authorityRow);
    this.store.internalVerifyAuthorityHmac(authority);

    if (authority.mode === "legacy_v1") {
      return undefined;
    }

    const headRow = this.store
      .internalStatement(
        `SELECT * FROM ${HISTORY_HEADS_TABLE_V2}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ?`,
      )
      .get(table, scopeKey, resourceKey) as Record<string, unknown> | undefined;

    if (!headRow) {
      throw new LocalStateIntegrityError(
        "History head projection row missing for current_v2 resource.",
      );
    }

    const head = this.store.internalHistoryHeadRowFrom(headRow);
    if (
      head.payload_hash !== authority.current_hash ||
      head.source_sequence !== authority.source_sequence
    ) {
      throw new LocalStateIntegrityError(
        "History head projection hash or sequence mismatch with authority.",
      );
    }

    const latestRow = this.store
      .internalStatement(
        `SELECT sequence, payload_hash FROM ${ROW_TABLE}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ?
         ORDER BY sequence DESC LIMIT 1`,
      )
      .get(table, scopeKey, resourceKey) as
      { payload_hash: string; sequence: number } | undefined;

    if (latestRow) {
      if (
        head.source_sequence !== latestRow.sequence ||
        head.terminal_digest !== latestRow.payload_hash
      ) {
        throw new LocalStateIntegrityError(
          "History projection terminal digest mismatch with underlying history.",
        );
      }
    } else {
      if (head.source_sequence !== 0) {
        throw new LocalStateIntegrityError(
          "History projection source sequence mismatch with empty history.",
        );
      }
    }

    const payload = this.store.internalDecryptV2HistoryHead<T>(
      head,
      table,
      scope,
      resourceId,
    );

    return {
      createdAt: head.created_at,
      payload,
      resourceId,
      scope,
      sourceSequence: head.source_sequence,
      terminalDigest: head.terminal_digest,
      updatedAt: head.updated_at,
    };
  }

  public appendHistoryWithProjection<TRecord, TProjection>(
    write: LocalStateAppendWithProjectionWrite<TRecord, TProjection>,
  ): {
    history: LocalStateRead<TRecord>;
    projection: LocalStateHistoryProjectionRead<TProjection>;
  } {
    this.store.internalAssertTable(write.table);
    assertCanonicalScopeV2(write.scope, "Local state scope");
    assertIdentifier(write.resourceId, "Local state resourceId");

    const policy = resolveLocalStatePolicy(write.table, write.resourceId);
    const scopeKey = this.store.internalScopeKey(write.scope);
    const resourceKey = this.store.internalResourceKey(
      scopeKey,
      write.resourceId,
    );

    const history = this.appendHistory<TRecord>({
      idempotencyKey: write.idempotencyKey,
      payload: write.payload,
      resourceId: write.resourceId,
      scope: write.scope,
      table: write.table,
    });

    const latestHistoryRow = this.store
      .internalStatement(
        `SELECT payload_hash FROM ${ROW_TABLE}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ? AND sequence = ?`,
      )
      .get(write.table, scopeKey, resourceKey, history.sequence) as {
      payload_hash: string;
    };
    const terminalDigest = latestHistoryRow.payload_hash;

    const encryptedHead = this.store.internalEncryptV2HistoryHead(
      write.table,
      write.scope,
      write.resourceId,
      history.sequence,
      terminalDigest,
      write.projection,
    );
    const now = new Date().toISOString();

    this.store
      .internalStatement(
        `INSERT INTO ${HISTORY_HEADS_TABLE_V2} (
          table_name, scope_key, resource_key, source_sequence, terminal_digest,
          key_id, nonce, ciphertext, payload_hash, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (table_name, scope_key, resource_key) DO UPDATE SET
          source_sequence = excluded.source_sequence,
          terminal_digest = excluded.terminal_digest,
          key_id = excluded.key_id,
          nonce = excluded.nonce,
          ciphertext = excluded.ciphertext,
          payload_hash = excluded.payload_hash,
          updated_at = excluded.updated_at`,
      )
      .run(
        write.table,
        scopeKey,
        resourceKey,
        history.sequence,
        terminalDigest,
        this.store.internalKeyId,
        encryptedHead.nonce,
        encryptedHead.ciphertext,
        encryptedHead.payloadHash,
        now,
        now,
      );

    const existingAuthorityRow = this.store
      .internalStatement(
        `SELECT * FROM ${RESOURCE_AUTHORITY_TABLE_V2}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ?`,
      )
      .get(write.table, scopeKey, resourceKey) as
      Record<string, unknown> | undefined;

    let currentRevision = 0;
    if (existingAuthorityRow) {
      const authority = this.store.internalAuthorityFrom(existingAuthorityRow);
      this.store.internalVerifyAuthorityHmac(authority);
      currentRevision = authority.revision;
    }
    const nextRevision = currentRevision + 1;
    const policyVersion = policy?.policyVersion ?? R3_POLICY_VERSION;
    const authorityHmac = this.store.internalComputeAuthorityHmac(
      write.table,
      scopeKey,
      resourceKey,
      "current_v2",
      policyVersion,
      history.sequence,
      nextRevision,
      encryptedHead.payloadHash,
      now,
      this.store.internalKeyId,
    );

    this.store
      .internalStatement(
        `INSERT INTO ${RESOURCE_AUTHORITY_TABLE_V2} (
          table_name, scope_key, resource_key, mode, policy_version,
          source_sequence, revision, current_hash, updated_at, key_id, authority_hmac
        ) VALUES (?, ?, ?, 'current_v2', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (table_name, scope_key, resource_key) DO UPDATE SET
          mode = 'current_v2',
          policy_version = excluded.policy_version,
          source_sequence = excluded.source_sequence,
          revision = excluded.revision,
          current_hash = excluded.current_hash,
          updated_at = excluded.updated_at,
          key_id = excluded.key_id,
          authority_hmac = excluded.authority_hmac`,
      )
      .run(
        write.table,
        scopeKey,
        resourceKey,
        policyVersion,
        history.sequence,
        nextRevision,
        encryptedHead.payloadHash,
        now,
        this.store.internalKeyId,
        authorityHmac,
      );

    return {
      history,
      projection: {
        createdAt: now,
        payload: write.projection,
        resourceId: write.resourceId,
        scope: write.scope,
        sourceSequence: history.sequence,
        terminalDigest,
        updatedAt: now,
      },
    };
  }

  public getAuthority(
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateResourceAuthorityV2 | undefined {
    this.store.internalAssertTable(table);
    assertCanonicalScopeV2(scope, "Local state scope");
    assertIdentifier(resourceId, "Local state resourceId");

    const scopeKey = this.store.internalScopeKey(scope);
    const resourceKey = this.store.internalResourceKey(scopeKey, resourceId);

    const authorityRow = this.store
      .internalStatement(
        `SELECT * FROM ${RESOURCE_AUTHORITY_TABLE_V2}
         WHERE table_name = ? AND scope_key = ? AND resource_key = ?`,
      )
      .get(table, scopeKey, resourceKey) as Record<string, unknown> | undefined;

    if (!authorityRow) {
      return undefined;
    }

    const authority = this.store.internalAuthorityFrom(authorityRow);
    this.store.internalVerifyAuthorityHmac(authority);
    return {
      authorityHmac: authority.authority_hmac,
      currentHash: authority.current_hash,
      keyId: authority.key_id,
      mode: authority.mode as "legacy_v1" | "current_v2",
      policyVersion: authority.policy_version,
      resourceKey: authority.resource_key,
      revision: authority.revision,
      scopeKey: authority.scope_key,
      sourceSequence: authority.source_sequence,
      tableName: authority.table_name,
      updatedAt: authority.updated_at,
    };
  }

  public setAuthorityMarker(params: {
    currentHash?: string;
    mode: "legacy_v1" | "current_v2";
    policyVersion?: string;
    resourceId: string;
    revision?: number;
    scope: CanonicalScopeV2;
    sourceSequence?: number;
    table: string;
  }): LocalStateResourceAuthorityV2 {
    this.store.internalAssertTable(params.table);
    assertCanonicalScopeV2(params.scope, "Local state scope");
    assertIdentifier(params.resourceId, "Local state resourceId");

    const scopeKey = this.store.internalScopeKey(params.scope);
    const resourceKey = this.store.internalResourceKey(
      scopeKey,
      params.resourceId,
    );
    const now = new Date().toISOString();
    const policyVersion = params.policyVersion ?? R3_POLICY_VERSION;
    const sourceSequence = params.sourceSequence ?? 0;
    const revision = params.revision ?? 0;
    const currentHash = params.currentHash ?? "";

    const authorityHmac = this.store.internalComputeAuthorityHmac(
      params.table,
      scopeKey,
      resourceKey,
      params.mode,
      policyVersion,
      sourceSequence,
      revision,
      currentHash,
      now,
      this.store.internalKeyId,
    );

    this.store
      .internalStatement(
        `INSERT INTO ${RESOURCE_AUTHORITY_TABLE_V2} (
          table_name, scope_key, resource_key, mode, policy_version,
          source_sequence, revision, current_hash, updated_at, key_id, authority_hmac
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (table_name, scope_key, resource_key) DO UPDATE SET
          mode = excluded.mode,
          policy_version = excluded.policy_version,
          source_sequence = excluded.source_sequence,
          revision = excluded.revision,
          current_hash = excluded.current_hash,
          updated_at = excluded.updated_at,
          key_id = excluded.key_id,
          authority_hmac = excluded.authority_hmac`,
      )
      .run(
        params.table,
        scopeKey,
        resourceKey,
        params.mode,
        policyVersion,
        sourceSequence,
        revision,
        currentHash,
        now,
        this.store.internalKeyId,
        authorityHmac,
      );

    return {
      authorityHmac,
      currentHash,
      keyId: this.store.internalKeyId,
      mode: params.mode,
      policyVersion,
      resourceKey,
      revision,
      scopeKey,
      sourceSequence,
      tableName: params.table,
      updatedAt: now,
    };
  }

  #toRead<T>(
    row: LocalStateEncryptedDatabaseRow,
    table: string,
    scope: CanonicalScopeV2,
    resourceId: string,
  ): LocalStateRead<T> {
    return {
      createdAt: row.created_at,
      idempotencyLookup: row.idempotency_key ?? undefined,
      payload: this.store.internalDecrypt<T>(row, table, scope, resourceId),
      resourceId,
      scope,
      sequence: row.sequence,
      updatedAt: row.updated_at,
    };
  }
}

export function stableJson(value: unknown): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  throw new TypeError("Local-state payload must be JSON compatible.");
}

function assertSequence(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError("Local state sequence must be a positive integer.");
  }
}

function assertIdentifier(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new TypeError(`${label} must be a safe identifier.`);
  }
}

function safeFileSize(path: string): number {
  try {
    return existsSync(path) ? statSync(path).size : 0;
  } catch {
    return 0;
  }
}
