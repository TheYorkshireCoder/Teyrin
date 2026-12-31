import type {
  EncryptedSyncEnvelopeV1,
  SyncDeviceSummaryV1,
  SyncSnapshotKindV1,
  SyncSnapshotSummaryV1,
} from "@teyrin/cloud-sync";

import type {
  CloudAutomationCadenceV1,
  CloudAutomationRecordV1,
  CloudAutomationRunRecordV1,
  OwnerScopeMigrationCommitV1,
  OwnerScopeSnapshotV1,
  SyncStorageAdapterV1,
  SyncVaultMemberV1,
} from "./store.js";
import type { ApnsEnvironmentV1 } from "./apns.js";
import {
  computeNextBriefingRunIso,
  type CloudBriefingRunStatusV1,
  type CloudBriefingScheduleKindV1,
  type StoredCloudBriefingRunV1,
  type StoredCloudBriefingV1,
} from "./cloud-briefings.js";
import {
  defaultSingleSeatOwnerId,
  type CloudConnectorApprovalStatusV1,
  type CloudConnectorProviderKindV1,
  type CloudConnectorToolDescriptorV1,
  type StoredCloudConnectorApprovalV1,
  type StoredCloudConnectorV1,
  type StoredConnectorDemoteTokenV1,
} from "./cloud-connectors.js";
import type { PushPlatformV1, StoredPushDeviceV1 } from "./push.js";

/** Minimal Cloudflare D1 interface used by the sync service. */
export interface SyncD1Statement {
  all<T>(): Promise<{ readonly results: readonly T[] }>;
  bind(...values: readonly (number | string | null)[]): SyncD1Statement;
  first<T>(): Promise<T | null>;
  run(): Promise<{ readonly meta: { readonly changes: number } }>;
}

export interface SyncD1Database {
  batch?(statements: readonly SyncD1Statement[]): Promise<readonly unknown[]>;
  prepare(sql: string): SyncD1Statement;
}

interface DeviceRow {
  readonly device_id: string;
  readonly device_name: string;
  readonly last_seen_at: string;
  readonly platform: string;
  readonly revoked: number;
}

interface EnvelopeRow {
  readonly envelope_json: string;
  readonly seq: number;
}

interface SnapshotRow {
  readonly created_at: string;
  readonly envelopes_json?: string;
  readonly expires_at: string;
  readonly label: string;
  readonly record_count: number;
  readonly snapshot_id: string;
  readonly snapshot_kind?: string | null;
}

function parseSnapshotKind(
  value: string | null | undefined,
): SyncSnapshotKindV1 | undefined {
  return value === "automatic" || value === "manual" ? value : undefined;
}

interface AutomationRow {
  readonly automation_id: string;
  readonly cadence: string;
  readonly created_at: string;
  readonly enabled: number;
  readonly hour_utc: number;
  readonly last_run_at: string | null;
  readonly minute_utc: number;
  readonly model: string;
  readonly next_run_at: string;
  readonly prompt: string;
  readonly subscription_id: string;
  readonly title: string;
}

interface AutomationRunRow {
  readonly automation_id: string;
  readonly model: string;
  readonly ran_at: string;
  readonly run_id: string;
  readonly status: string;
  readonly subscription_id: string;
  readonly summary: string;
}

function toAutomationRecord(row: AutomationRow): CloudAutomationRecordV1 {
  return {
    automationId: row.automation_id,
    cadence: row.cadence as CloudAutomationCadenceV1,
    createdAt: row.created_at,
    enabled: row.enabled === 1,
    hourUtc: row.hour_utc,
    ...(row.last_run_at ? { lastRunAt: row.last_run_at } : {}),
    minuteUtc: row.minute_utc,
    model: row.model,
    nextRunAt: row.next_run_at,
    prompt: row.prompt,
    subscriptionId: row.subscription_id,
    title: row.title,
  };
}

/** Maximum UTF-8 bytes per D1 snapshot chunk row (well under D1's 2 MB row ceiling). */
const MAX_SNAPSHOT_CHUNK_BYTES = 400_000;

function chunkEnvelopesForD1(
  envelopes: readonly EncryptedSyncEnvelopeV1[],
): readonly string[] {
  const chunks: string[] = [];
  let current: EncryptedSyncEnvelopeV1[] = [];
  let currentBytes = 2; // "[]"
  for (const env of envelopes) {
    const serialized = JSON.stringify(env);
    const itemBytes = Buffer.byteLength(serialized, "utf8") + 1;
    if (
      current.length > 0 &&
      currentBytes + itemBytes > MAX_SNAPSHOT_CHUNK_BYTES
    ) {
      chunks.push(JSON.stringify(current));
      current = [env];
      currentBytes = 2 + itemBytes;
    } else {
      current.push(env);
      currentBytes += itemBytes;
    }
  }
  if (current.length > 0 || chunks.length === 0) {
    chunks.push(JSON.stringify(current));
  }
  return chunks;
}

const ensuredVaultMembersByDb = new WeakMap<SyncD1Database, Promise<void>>();

const CREATE_SYNC_VAULT_MEMBERS_SQL = `CREATE TABLE IF NOT EXISTS sync_vault_members (
  subscription_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (subscription_id, namespace_id, device_id)
)`;

async function ensureSyncVaultMembersTable(db: SyncD1Database): Promise<void> {
  let ready = ensuredVaultMembersByDb.get(db);
  if (!ready) {
    ready = db
      .prepare(CREATE_SYNC_VAULT_MEMBERS_SQL)
      .run()
      .then(
        () => undefined,
        (error: unknown) => {
          if (ensuredVaultMembersByDb.get(db) === ready) {
            ensuredVaultMembersByDb.delete(db);
          }
          throw error;
        },
      );
    ensuredVaultMembersByDb.set(db, ready);
  }
  await ready;
}

interface VaultMemberRow {
  readonly device_id: string;
  readonly last_seen_at: string;
  readonly namespace_id: string;
  readonly subscription_id: string;
}

/** Cloudflare D1-backed storage for end-to-end encrypted sync and chunked backup snapshots. */
export class D1SyncStorageV1 implements SyncStorageAdapterV1 {
  readonly #db: SyncD1Database;

  public constructor(db: SyncD1Database) {
    this.#db = db;
  }

  async recordSubscriptionActivity(input: {
    readonly nowIso: string;
    readonly paidThroughIso: string;
    readonly subscriptionId: string;
  }): Promise<void> {
    const existingIso = await this.getSubscriptionPaidThrough(
      input.subscriptionId,
    );
    await this.#db
      .prepare(
        `INSERT INTO sync_subscriptions (subscription_id, paid_through_at, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT (subscription_id) DO UPDATE SET
           paid_through_at = CASE WHEN excluded.paid_through_at > sync_subscriptions.paid_through_at THEN excluded.paid_through_at ELSE sync_subscriptions.paid_through_at END,
           updated_at = excluded.updated_at`,
      )
      .bind(input.subscriptionId, input.paidThroughIso, input.nowIso)
      .run();
    const paidMs = Date.parse(input.paidThroughIso);
    const nowMs = Date.parse(input.nowIso);
    const existingMs = existingIso ? Date.parse(existingIso) : Number.NaN;
    if (
      Number.isFinite(paidMs) &&
      Number.isFinite(nowMs) &&
      paidMs > nowMs &&
      (!Number.isFinite(existingMs) || paidMs > existingMs)
    ) {
      await this.resumePausedCloudBriefingsForSubscription(
        input.subscriptionId,
        input.nowIso,
      ).catch(() => 0);
    }
  }

  async getSubscriptionPaidThrough(
    subscriptionId: string,
  ): Promise<string | undefined> {
    const row = await this.#db
      .prepare(
        "SELECT paid_through_at FROM sync_subscriptions WHERE subscription_id = ?",
      )
      .bind(subscriptionId)
      .first<{ readonly paid_through_at: string }>();
    return row?.paid_through_at;
  }

  async purgeLapsedSubscriptions(cutoffIso: string): Promise<number> {
    const lapsed = await this.#db
      .prepare(
        "SELECT subscription_id FROM sync_subscriptions WHERE paid_through_at <= ?",
      )
      .bind(cutoffIso)
      .all<{ readonly subscription_id: string }>();
    for (const row of lapsed.results) {
      await this.deleteAllSubscriptionData(row.subscription_id);
    }
    return lapsed.results.length;
  }

  async upsertDevice(input: {
    readonly deviceId: string;
    readonly deviceName: string;
    readonly nowIso: string;
    readonly platform: string;
    readonly subscriptionId: string;
  }): Promise<{
    readonly revoked: boolean;
    readonly totalActiveDevices: number;
  }> {
    const existing = await this.#db
      .prepare(
        "SELECT revoked FROM sync_devices WHERE subscription_id = ? AND device_id = ?",
      )
      .bind(input.subscriptionId, input.deviceId)
      .first<{ readonly revoked: number }>();

    if (existing?.revoked === 1) {
      const countRow = await this.#db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM sync_devices WHERE subscription_id = ? AND revoked = 0",
        )
        .bind(input.subscriptionId)
        .first<{ readonly cnt: number }>();
      return { revoked: true, totalActiveDevices: countRow?.cnt ?? 0 };
    }

    await this.#db
      .prepare(
        `INSERT INTO sync_devices (subscription_id, device_id, device_name, platform, last_seen_at, revoked)
         VALUES (?, ?, ?, ?, ?, 0)
         ON CONFLICT (subscription_id, device_id) DO UPDATE SET
           device_name = excluded.device_name,
           platform = excluded.platform,
           last_seen_at = excluded.last_seen_at`,
      )
      .bind(
        input.subscriptionId,
        input.deviceId,
        input.deviceName,
        input.platform,
        input.nowIso,
      )
      .run();

    const countRow = await this.#db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM sync_devices WHERE subscription_id = ? AND revoked = 0",
      )
      .bind(input.subscriptionId)
      .first<{ readonly cnt: number }>();
    return { revoked: false, totalActiveDevices: countRow?.cnt ?? 1 };
  }

  async listDevices(
    subscriptionId: string,
  ): Promise<readonly SyncDeviceSummaryV1[]> {
    const rows = await this.#db
      .prepare(
        "SELECT device_id, device_name, platform, last_seen_at, revoked FROM sync_devices WHERE subscription_id = ? ORDER BY last_seen_at DESC",
      )
      .bind(subscriptionId)
      .all<DeviceRow>();
    return rows.results.map((row) => ({
      deviceId: row.device_id,
      lastSeenAt: row.last_seen_at,
      name: row.device_name,
      platform: row.platform,
      revoked: row.revoked === 1,
    }));
  }

  async revokeDevice(subscriptionId: string, deviceId: string): Promise<void> {
    await ensureSyncVaultMembersTable(this.#db);
    await this.#db
      .prepare(
        `INSERT INTO sync_devices (subscription_id, device_id, device_name, platform, last_seen_at, revoked)
         VALUES (?, ?, 'Revoked device', 'unknown', ?, 1)
         ON CONFLICT (subscription_id, device_id) DO UPDATE SET revoked = 1`,
      )
      .bind(subscriptionId, deviceId, new Date().toISOString())
      .run();
    const trimmedDeviceId = deviceId.trim();
    if (trimmedDeviceId) {
      await this.#db
        .prepare(
          "DELETE FROM sync_vault_members WHERE subscription_id = ? AND device_id = ?",
        )
        .bind(subscriptionId, trimmedDeviceId)
        .run();
    }
  }

  async isDeviceRevoked(
    subscriptionId: string,
    deviceId: string,
  ): Promise<boolean> {
    const row = await this.#db
      .prepare(
        "SELECT revoked FROM sync_devices WHERE subscription_id = ? AND device_id = ?",
      )
      .bind(subscriptionId, deviceId)
      .first<{ readonly revoked: number }>();
    return row?.revoked === 1;
  }

  async #recordVaultMember(input: {
    readonly deviceId: string;
    readonly namespaceId: string;
    readonly nowIso: string;
    readonly subscriptionId: string;
  }): Promise<void> {
    const trimmedDeviceId = input.deviceId.trim();
    if (!trimmedDeviceId) return;
    await ensureSyncVaultMembersTable(this.#db);
    await this.#db
      .prepare(
        `INSERT INTO sync_vault_members (subscription_id, namespace_id, device_id, last_seen_at)
         SELECT ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM sync_devices
           WHERE subscription_id = ? AND device_id = ? AND revoked = 1
         )
         ON CONFLICT (subscription_id, namespace_id, device_id) DO UPDATE SET
           last_seen_at = excluded.last_seen_at`,
      )
      .bind(
        input.subscriptionId,
        input.namespaceId,
        trimmedDeviceId,
        input.nowIso,
        input.subscriptionId,
        trimmedDeviceId,
      )
      .run();
  }

  async #pruneOrphanVaultMembers(
    subscriptionId: string,
    namespaceId: string,
  ): Promise<void> {
    await ensureSyncVaultMembersTable(this.#db);
    await this.#db
      .prepare(
        `DELETE FROM sync_vault_members
         WHERE subscription_id = ?
           AND namespace_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM sync_envelopes e
             WHERE e.subscription_id = sync_vault_members.subscription_id
               AND e.namespace_id = sync_vault_members.namespace_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM sync_snapshots s
             WHERE s.subscription_id = sync_vault_members.subscription_id
               AND s.namespace_id = sync_vault_members.namespace_id
               AND s.status = 'complete'
           )`,
      )
      .bind(subscriptionId, namespaceId)
      .run();
  }

  async listVaultMembers(
    subscriptionId: string,
    namespaceId?: string,
  ): Promise<readonly SyncVaultMemberV1[]> {
    await ensureSyncVaultMembersTable(this.#db);
    const rows =
      namespaceId !== undefined
        ? await this.#db
            .prepare(
              `SELECT subscription_id, namespace_id, device_id, last_seen_at
               FROM sync_vault_members
               WHERE subscription_id = ? AND namespace_id = ?
               ORDER BY device_id ASC`,
            )
            .bind(subscriptionId, namespaceId)
            .all<VaultMemberRow>()
        : await this.#db
            .prepare(
              `SELECT subscription_id, namespace_id, device_id, last_seen_at
               FROM sync_vault_members
               WHERE subscription_id = ?
               ORDER BY namespace_id ASC, device_id ASC`,
            )
            .bind(subscriptionId)
            .all<VaultMemberRow>();
    return rows.results.map((row) => ({
      deviceId: row.device_id,
      lastSeenAt: row.last_seen_at,
      namespaceId: row.namespace_id,
      subscriptionId: row.subscription_id,
    }));
  }

  async appendEnvelopes(input: {
    readonly deviceId: string;
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly namespaceId: string;
    readonly nowIso?: string;
    readonly subscriptionId: string;
  }): Promise<{ readonly accepted: number; readonly cursor: number }> {
    await this.#recordVaultMember({
      deviceId: input.deviceId,
      namespaceId: input.namespaceId,
      nowIso: input.nowIso ?? new Date().toISOString(),
      subscriptionId: input.subscriptionId,
    });
    let accepted = 0;
    for (const envelope of input.envelopes) {
      const res = await this.#db
        .prepare(
          `INSERT OR IGNORE INTO sync_envelopes
             (subscription_id, namespace_id, record_id, record_kind, revision, device_id, envelope_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          input.subscriptionId,
          input.namespaceId,
          envelope.id,
          envelope.kind,
          envelope.revision,
          input.deviceId,
          JSON.stringify(envelope),
          envelope.updatedAt,
        )
        .run();
      if (res.meta.changes > 0) {
        accepted += 1;
        // Prune superseded older revisions from this device so D1 stays compact.
        await this.#db
          .prepare(
            `DELETE FROM sync_envelopes
             WHERE subscription_id = ? AND namespace_id = ? AND record_id = ? AND device_id = ? AND revision < ?`,
          )
          .bind(
            input.subscriptionId,
            input.namespaceId,
            envelope.id,
            input.deviceId,
            envelope.revision,
          )
          .run();
      }
    }
    const maxRow = await this.#db
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM sync_envelopes WHERE subscription_id = ? AND namespace_id = ?",
      )
      .bind(input.subscriptionId, input.namespaceId)
      .first<{ readonly max_seq: number }>();
    return { accepted, cursor: maxRow?.max_seq ?? 0 };
  }

  async latestEnvelopeSeq(
    subscriptionId: string,
    namespaceId: string,
  ): Promise<number> {
    const row = await this.#db
      .prepare(
        "SELECT seq FROM sync_envelopes WHERE subscription_id = ? AND namespace_id = ? ORDER BY seq DESC LIMIT 1",
      )
      .bind(subscriptionId, namespaceId)
      .first<{ readonly seq: number }>();
    return row?.seq ?? 0;
  }

  async pullEnvelopes(input: {
    readonly cursor: number;
    readonly deviceId?: string;
    readonly limit: number;
    readonly namespaceId: string;
    readonly nowIso?: string;
    readonly subscriptionId: string;
  }): Promise<{
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly nextCursor: number;
    readonly otherDevicesPresent: boolean;
    readonly vaultDeviceCount: number;
  }> {
    await ensureSyncVaultMembersTable(this.#db);
    const callerDeviceId = input.deviceId?.trim() ?? "";
    if (callerDeviceId) {
      const nowIso = input.nowIso ?? new Date().toISOString();
      await this.#db
        .prepare(
          `INSERT INTO sync_vault_members (subscription_id, namespace_id, device_id, last_seen_at)
           SELECT ?, ?, ?, ?
           WHERE (
             EXISTS (
               SELECT 1 FROM sync_envelopes
               WHERE subscription_id = ? AND namespace_id = ?
             )
             OR EXISTS (
               SELECT 1 FROM sync_snapshots
               WHERE subscription_id = ? AND namespace_id = ? AND status = 'complete'
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM sync_devices
             WHERE subscription_id = ? AND device_id = ? AND revoked = 1
           )
           ON CONFLICT (subscription_id, namespace_id, device_id) DO UPDATE SET
             last_seen_at = excluded.last_seen_at`,
        )
        .bind(
          input.subscriptionId,
          input.namespaceId,
          callerDeviceId,
          nowIso,
          input.subscriptionId,
          input.namespaceId,
          input.subscriptionId,
          input.namespaceId,
          input.subscriptionId,
          callerDeviceId,
        )
        .run();
    }
    const rows = await this.#db
      .prepare(
        `SELECT seq, envelope_json
         FROM sync_envelopes
         WHERE subscription_id = ? AND namespace_id = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .bind(input.subscriptionId, input.namespaceId, input.cursor, input.limit)
      .all<EnvelopeRow>();
    const envelopes = rows.results.map(
      (row) => JSON.parse(row.envelope_json) as EncryptedSyncEnvelopeV1,
    );
    const nextCursor = rows.results.at(-1)?.seq ?? input.cursor;
    const memberRows = await this.#db
      .prepare(
        `SELECT DISTINCT m.device_id AS device_id
         FROM (
           SELECT TRIM(device_id) AS device_id
           FROM sync_vault_members
           WHERE subscription_id = ? AND namespace_id = ? AND TRIM(device_id) <> ''
           UNION
           SELECT TRIM(device_id) AS device_id
           FROM sync_envelopes
           WHERE subscription_id = ? AND namespace_id = ? AND TRIM(device_id) <> ''
         ) AS m
         WHERE NOT EXISTS (
           SELECT 1 FROM sync_devices d
           WHERE d.subscription_id = ?
             AND d.device_id = m.device_id
             AND d.revoked = 1
         )`,
      )
      .bind(
        input.subscriptionId,
        input.namespaceId,
        input.subscriptionId,
        input.namespaceId,
        input.subscriptionId,
      )
      .all<{ readonly device_id: string }>();
    const activeDeviceIds = memberRows.results.map((r) => r.device_id);
    const otherDevicesPresent = callerDeviceId
      ? activeDeviceIds.some((id) => id !== callerDeviceId)
      : activeDeviceIds.length > 1;
    return {
      envelopes,
      nextCursor,
      otherDevicesPresent,
      vaultDeviceCount: activeDeviceIds.length,
    };
  }

  async saveSnapshot(input: {
    readonly createdAt: string;
    readonly deviceId?: string;
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly expiresAt: string;
    readonly kind?: SyncSnapshotKindV1;
    readonly label: string;
    readonly namespaceId: string;
    readonly recordCount?: number;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<SyncSnapshotSummaryV1> {
    const count = input.recordCount ?? input.envelopes.length;
    await this.#db
      .prepare(
        `INSERT INTO sync_snapshots
           (snapshot_id, subscription_id, namespace_id, label, snapshot_kind, record_count, status, envelopes_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'complete', '[]', ?, ?)`,
      )
      .bind(
        input.snapshotId,
        input.subscriptionId,
        input.namespaceId,
        input.label,
        input.kind ?? null,
        count,
        input.createdAt,
        input.expiresAt,
      )
      .run();
    const chunks = chunkEnvelopesForD1(input.envelopes);
    for (let idx = 0; idx < chunks.length; idx += 1) {
      await this.#db
        .prepare(
          `INSERT INTO sync_snapshot_chunks (snapshot_id, chunk_index, chunk_json)
           VALUES (?, ?, ?)`,
        )
        .bind(input.snapshotId, idx, chunks[idx]!)
        .run();
    }
    if (input.deviceId) {
      await this.#recordVaultMember({
        deviceId: input.deviceId,
        namespaceId: input.namespaceId,
        nowIso: input.createdAt,
        subscriptionId: input.subscriptionId,
      });
    }
    return {
      createdAt: input.createdAt,
      expiresAt: input.expiresAt,
      ...(input.kind ? { kind: input.kind } : {}),
      label: input.label,
      recordCount: count,
      snapshotId: input.snapshotId,
    };
  }

  async startChunkedSnapshot(input: {
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly kind?: SyncSnapshotKindV1;
    readonly label: string;
    readonly namespaceId: string;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<{
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly snapshotId: string;
  }> {
    await this.#db
      .prepare(
        `INSERT INTO sync_snapshots
           (snapshot_id, subscription_id, namespace_id, label, snapshot_kind, record_count, status, envelopes_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, 0, 'pending', '[]', ?, ?)`,
      )
      .bind(
        input.snapshotId,
        input.subscriptionId,
        input.namespaceId,
        input.label,
        input.kind ?? null,
        input.createdAt,
        input.expiresAt,
      )
      .run();
    return {
      createdAt: input.createdAt,
      expiresAt: input.expiresAt,
      snapshotId: input.snapshotId,
    };
  }

  async appendSnapshotChunk(input: {
    readonly chunkIndex: number;
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly namespaceId: string;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const owner = await this.#db
      .prepare(
        `SELECT snapshot_id FROM sync_snapshots
         WHERE snapshot_id = ? AND subscription_id = ? AND namespace_id = ? AND status = 'pending'`,
      )
      .bind(input.snapshotId, input.subscriptionId, input.namespaceId)
      .first<{ readonly snapshot_id: string }>();
    if (!owner) return false;
    const maxRow = await this.#db
      .prepare(
        "SELECT COALESCE(MAX(chunk_index), -1) AS max_idx FROM sync_snapshot_chunks WHERE snapshot_id = ?",
      )
      .bind(input.snapshotId)
      .first<{ readonly max_idx: number }>();
    let nextIdx = (maxRow?.max_idx ?? -1) + 1;
    const subChunks = chunkEnvelopesForD1(input.envelopes);
    for (const sub of subChunks) {
      await this.#db
        .prepare(
          `INSERT INTO sync_snapshot_chunks (snapshot_id, chunk_index, chunk_json)
           VALUES (?, ?, ?)`,
        )
        .bind(input.snapshotId, nextIdx, sub)
        .run();
      nextIdx += 1;
    }
    return true;
  }

  async commitChunkedSnapshot(input: {
    readonly deviceId?: string;
    readonly namespaceId: string;
    readonly nowIso?: string;
    readonly recordCount: number;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<SyncSnapshotSummaryV1 | undefined> {
    const res = await this.#db
      .prepare(
        `UPDATE sync_snapshots
         SET status = 'complete', record_count = ?
         WHERE snapshot_id = ? AND subscription_id = ? AND namespace_id = ?`,
      )
      .bind(
        input.recordCount,
        input.snapshotId,
        input.subscriptionId,
        input.namespaceId,
      )
      .run();
    if (res.meta.changes === 0) return undefined;
    const row = await this.#db
      .prepare(
        `SELECT snapshot_id, label, snapshot_kind, record_count, created_at, expires_at
         FROM sync_snapshots
         WHERE snapshot_id = ? AND subscription_id = ? AND namespace_id = ?`,
      )
      .bind(input.snapshotId, input.subscriptionId, input.namespaceId)
      .first<SnapshotRow>();
    if (!row) return undefined;
    if (input.deviceId) {
      await this.#recordVaultMember({
        deviceId: input.deviceId,
        namespaceId: input.namespaceId,
        nowIso: input.nowIso ?? row.created_at,
        subscriptionId: input.subscriptionId,
      });
    }
    const kind = parseSnapshotKind(row.snapshot_kind);
    return {
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      ...(kind ? { kind } : {}),
      label: row.label,
      recordCount: row.record_count,
      snapshotId: row.snapshot_id,
    };
  }

  async deleteSnapshot(
    subscriptionId: string,
    namespaceId: string,
    snapshotId: string,
  ): Promise<boolean> {
    const existing = await this.#db
      .prepare(
        "SELECT snapshot_id FROM sync_snapshots WHERE snapshot_id = ? AND subscription_id = ? AND namespace_id = ?",
      )
      .bind(snapshotId, subscriptionId, namespaceId)
      .first<{ readonly snapshot_id: string }>();
    if (!existing) return false;
    await this.#db
      .prepare("DELETE FROM sync_snapshot_chunks WHERE snapshot_id = ?")
      .bind(snapshotId)
      .run();
    await this.#db
      .prepare("DELETE FROM sync_snapshots WHERE snapshot_id = ?")
      .bind(snapshotId)
      .run();
    await this.#pruneOrphanVaultMembers(subscriptionId, namespaceId);
    return true;
  }

  async listSnapshots(
    subscriptionId: string,
    namespaceId: string,
    nowMs: number,
  ): Promise<readonly SyncSnapshotSummaryV1[]> {
    const nowIso = new Date(nowMs).toISOString();
    const rows = await this.#db
      .prepare(
        `SELECT snapshot_id, label, snapshot_kind, record_count, created_at, expires_at
         FROM sync_snapshots
         WHERE subscription_id = ? AND namespace_id = ? AND status = 'complete' AND expires_at > ?
         ORDER BY created_at DESC`,
      )
      .bind(subscriptionId, namespaceId, nowIso)
      .all<SnapshotRow>();
    return rows.results.map((row) => {
      const kind = parseSnapshotKind(row.snapshot_kind);
      return {
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        ...(kind ? { kind } : {}),
        label: row.label,
        recordCount: row.record_count,
        snapshotId: row.snapshot_id,
      };
    });
  }

  async getSnapshot(
    subscriptionId: string,
    namespaceId: string,
    snapshotId: string,
    nowMs: number,
  ): Promise<readonly EncryptedSyncEnvelopeV1[] | undefined> {
    const nowIso = new Date(nowMs).toISOString();
    const row = await this.#db
      .prepare(
        `SELECT envelopes_json
         FROM sync_snapshots
         WHERE snapshot_id = ? AND subscription_id = ? AND namespace_id = ? AND status = 'complete' AND expires_at > ?`,
      )
      .bind(snapshotId, subscriptionId, namespaceId, nowIso)
      .first<{ readonly envelopes_json: string }>();
    if (!row) return undefined;
    const chunks = await this.#db
      .prepare(
        `SELECT chunk_json
         FROM sync_snapshot_chunks
         WHERE snapshot_id = ?
         ORDER BY chunk_index ASC`,
      )
      .bind(snapshotId)
      .all<{ readonly chunk_json: string }>();
    if (chunks.results.length > 0) {
      const out: EncryptedSyncEnvelopeV1[] = [];
      for (const chunk of chunks.results) {
        const parsed = JSON.parse(
          chunk.chunk_json,
        ) as EncryptedSyncEnvelopeV1[];
        out.push(...parsed);
      }
      return out;
    }
    return JSON.parse(row.envelopes_json) as EncryptedSyncEnvelopeV1[];
  }

  async getSnapshotChunk(
    subscriptionId: string,
    namespaceId: string,
    snapshotId: string,
    chunkIndex: number,
    nowMs: number,
  ): Promise<
    | {
        readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
        readonly hasMore: boolean;
      }
    | undefined
  > {
    const nowIso = new Date(nowMs).toISOString();
    const row = await this.#db
      .prepare(
        `SELECT envelopes_json
         FROM sync_snapshots
         WHERE snapshot_id = ? AND subscription_id = ? AND namespace_id = ? AND status = 'complete' AND expires_at > ?`,
      )
      .bind(snapshotId, subscriptionId, namespaceId, nowIso)
      .first<{ readonly envelopes_json: string }>();
    if (!row) return undefined;
    const chunkRow = await this.#db
      .prepare(
        `SELECT chunk_json
         FROM sync_snapshot_chunks
         WHERE snapshot_id = ? AND chunk_index = ?`,
      )
      .bind(snapshotId, chunkIndex)
      .first<{ readonly chunk_json: string }>();
    if (!chunkRow) {
      if (chunkIndex === 0) {
        return {
          envelopes: JSON.parse(
            row.envelopes_json,
          ) as EncryptedSyncEnvelopeV1[],
          hasMore: false,
        };
      }
      return { envelopes: [], hasMore: false };
    }
    const nextRow = await this.#db
      .prepare(
        `SELECT chunk_index
         FROM sync_snapshot_chunks
         WHERE snapshot_id = ? AND chunk_index = ?`,
      )
      .bind(snapshotId, chunkIndex + 1)
      .first<{ readonly chunk_index: number }>();
    return {
      envelopes: JSON.parse(chunkRow.chunk_json) as EncryptedSyncEnvelopeV1[],
      hasMore: nextRow !== null,
    };
  }

  async purgeExpiredSnapshots(nowIso: string): Promise<number> {
    const expired = await this.#db
      .prepare(
        "SELECT snapshot_id, subscription_id, namespace_id FROM sync_snapshots WHERE expires_at <= ?",
      )
      .bind(nowIso)
      .all<{
        readonly namespace_id: string;
        readonly snapshot_id: string;
        readonly subscription_id: string;
      }>();
    const touchedVaults = new Set<string>();
    for (const row of expired.results) {
      await this.#db
        .prepare("DELETE FROM sync_snapshot_chunks WHERE snapshot_id = ?")
        .bind(row.snapshot_id)
        .run();
      await this.#db
        .prepare("DELETE FROM sync_snapshots WHERE snapshot_id = ?")
        .bind(row.snapshot_id)
        .run();
      touchedVaults.add(`${row.subscription_id}\0${row.namespace_id}`);
    }
    for (const vaultKey of touchedVaults) {
      const sep = vaultKey.indexOf("\0");
      if (sep > 0) {
        await this.#pruneOrphanVaultMembers(
          vaultKey.slice(0, sep),
          vaultKey.slice(sep + 1),
        );
      }
    }
    return expired.results.length;
  }

  async deleteAllSubscriptionData(subscriptionId: string): Promise<void> {
    await ensureSyncVaultMembersTable(this.#db);
    const snaps = await this.#db
      .prepare(
        "SELECT snapshot_id FROM sync_snapshots WHERE subscription_id = ?",
      )
      .bind(subscriptionId)
      .all<{ readonly snapshot_id: string }>();
    for (const row of snaps.results) {
      await this.#db
        .prepare("DELETE FROM sync_snapshot_chunks WHERE snapshot_id = ?")
        .bind(row.snapshot_id)
        .run();
    }
    await this.#db
      .prepare("DELETE FROM sync_snapshots WHERE subscription_id = ?")
      .bind(subscriptionId)
      .run();
    await this.#db
      .prepare("DELETE FROM sync_envelopes WHERE subscription_id = ?")
      .bind(subscriptionId)
      .run();
    await this.#db
      .prepare("DELETE FROM sync_vault_members WHERE subscription_id = ?")
      .bind(subscriptionId)
      .run();
    await this.#db
      .prepare("DELETE FROM sync_devices WHERE subscription_id = ?")
      .bind(subscriptionId)
      .run();
    await this.#db
      .prepare("DELETE FROM sync_subscriptions WHERE subscription_id = ?")
      .bind(subscriptionId)
      .run();
    await this.#db
      .prepare(
        "DELETE FROM cloud_connector_approvals WHERE subscription_id = ?",
      )
      .bind(subscriptionId)
      .run()
      .catch(() => undefined);
    await this.#db
      .prepare("DELETE FROM connector_demote_tokens WHERE subscription_id = ?")
      .bind(subscriptionId)
      .run()
      .catch(() => undefined);
    await this.#db
      .prepare("DELETE FROM cloud_connectors WHERE subscription_id = ?")
      .bind(subscriptionId)
      .run()
      .catch(() => undefined);
    await this.#db
      .prepare("DELETE FROM push_devices WHERE subscription_id = ?")
      .bind(subscriptionId)
      .run()
      .catch(() => undefined);
    await this.#db
      .prepare("DELETE FROM cloud_briefing_runs WHERE subscription_id = ?")
      .bind(subscriptionId)
      .run()
      .catch(() => undefined);
    await this.#db
      .prepare("DELETE FROM cloud_briefings WHERE subscription_id = ?")
      .bind(subscriptionId)
      .run()
      .catch(() => undefined);
  }

  async deleteMemberSyncData(input: {
    readonly namespaceId?: string;
    readonly ownerId: string;
    readonly subscriptionId: string;
  }): Promise<void> {
    const { namespaceId, ownerId, subscriptionId } = input;
    await this.#db
      .prepare(
        "DELETE FROM cloud_connector_approvals WHERE subscription_id = ? AND owner_id = ?",
      )
      .bind(subscriptionId, ownerId)
      .run()
      .catch(() => undefined);
    await this.#db
      .prepare(
        "DELETE FROM connector_demote_tokens WHERE subscription_id = ? AND owner_id = ?",
      )
      .bind(subscriptionId, ownerId)
      .run()
      .catch(() => undefined);
    await this.#db
      .prepare(
        "DELETE FROM cloud_connectors WHERE subscription_id = ? AND owner_id = ?",
      )
      .bind(subscriptionId, ownerId)
      .run()
      .catch(() => undefined);
    await this.#db
      .prepare(
        "DELETE FROM push_devices WHERE subscription_id = ? AND owner_id = ?",
      )
      .bind(subscriptionId, ownerId)
      .run()
      .catch(() => undefined);
    await this.#db
      .prepare(
        "DELETE FROM cloud_briefing_runs WHERE subscription_id = ? AND owner_id = ?",
      )
      .bind(subscriptionId, ownerId)
      .run()
      .catch(() => undefined);
    await this.#db
      .prepare(
        "DELETE FROM cloud_briefings WHERE subscription_id = ? AND owner_id = ?",
      )
      .bind(subscriptionId, ownerId)
      .run()
      .catch(() => undefined);

    if (namespaceId) {
      const snaps = await this.#db
        .prepare(
          "SELECT snapshot_id FROM sync_snapshots WHERE subscription_id = ? AND namespace_id = ?",
        )
        .bind(subscriptionId, namespaceId)
        .all<{ readonly snapshot_id: string }>();
      for (const row of snaps.results) {
        await this.#db
          .prepare("DELETE FROM sync_snapshot_chunks WHERE snapshot_id = ?")
          .bind(row.snapshot_id)
          .run();
      }
      await this.#db
        .prepare(
          "DELETE FROM sync_snapshots WHERE subscription_id = ? AND namespace_id = ?",
        )
        .bind(subscriptionId, namespaceId)
        .run();
      await this.#db
        .prepare(
          "DELETE FROM sync_envelopes WHERE subscription_id = ? AND namespace_id = ?",
        )
        .bind(subscriptionId, namespaceId)
        .run();
      await ensureSyncVaultMembersTable(this.#db);
      await this.#db
        .prepare(
          "DELETE FROM sync_vault_members WHERE subscription_id = ? AND namespace_id = ?",
        )
        .bind(subscriptionId, namespaceId)
        .run();
    }
  }

  async saveAutomation(record: CloudAutomationRecordV1): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO cloud_automations
           (automation_id, subscription_id, title, cadence, hour_utc, minute_utc, model, prompt, enabled, last_run_at, next_run_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (automation_id) DO UPDATE SET
           title = excluded.title,
           cadence = excluded.cadence,
           hour_utc = excluded.hour_utc,
           minute_utc = excluded.minute_utc,
           model = excluded.model,
           prompt = excluded.prompt,
           enabled = excluded.enabled,
           last_run_at = excluded.last_run_at,
           next_run_at = excluded.next_run_at`,
      )
      .bind(
        record.automationId,
        record.subscriptionId,
        record.title,
        record.cadence,
        record.hourUtc,
        record.minuteUtc,
        record.model,
        record.prompt,
        record.enabled ? 1 : 0,
        record.lastRunAt ?? null,
        record.nextRunAt,
        record.createdAt,
      )
      .run();
  }

  async listAutomations(
    subscriptionId: string,
  ): Promise<readonly CloudAutomationRecordV1[]> {
    const rows = await this.#db
      .prepare(
        "SELECT * FROM cloud_automations WHERE subscription_id = ? ORDER BY created_at DESC",
      )
      .bind(subscriptionId)
      .all<AutomationRow>();
    return rows.results.map(toAutomationRecord);
  }

  async deleteAutomation(
    subscriptionId: string,
    automationId: string,
  ): Promise<boolean> {
    const res = await this.#db
      .prepare(
        "DELETE FROM cloud_automations WHERE subscription_id = ? AND automation_id = ?",
      )
      .bind(subscriptionId, automationId)
      .run();
    return res.meta.changes > 0;
  }

  async listDueAutomations(
    nowIso: string,
  ): Promise<readonly CloudAutomationRecordV1[]> {
    const rows = await this.#db
      .prepare(
        "SELECT * FROM cloud_automations WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT 50",
      )
      .bind(nowIso)
      .all<AutomationRow>();
    return rows.results.map(toAutomationRecord);
  }

  async recordAutomationRun(
    run: CloudAutomationRunRecordV1,
    nextRunAt: string,
  ): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO cloud_automation_runs
           (run_id, automation_id, subscription_id, status, summary, model, ran_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        run.runId,
        run.automationId,
        run.subscriptionId,
        run.status,
        run.summary,
        run.model,
        run.ranAt,
      )
      .run();
    await this.#db
      .prepare(
        "UPDATE cloud_automations SET last_run_at = ?, next_run_at = ? WHERE automation_id = ?",
      )
      .bind(run.ranAt, nextRunAt, run.automationId)
      .run();
  }

  async listAutomationRuns(
    subscriptionId: string,
    automationId?: string,
  ): Promise<readonly CloudAutomationRunRecordV1[]> {
    const rows = automationId
      ? await this.#db
          .prepare(
            "SELECT * FROM cloud_automation_runs WHERE subscription_id = ? AND automation_id = ? ORDER BY ran_at DESC LIMIT 50",
          )
          .bind(subscriptionId, automationId)
          .all<AutomationRunRow>()
      : await this.#db
          .prepare(
            "SELECT * FROM cloud_automation_runs WHERE subscription_id = ? ORDER BY ran_at DESC LIMIT 50",
          )
          .bind(subscriptionId)
          .all<AutomationRunRow>();
    return rows.results.map((row) => ({
      automationId: row.automation_id,
      model: row.model,
      ranAt: row.ran_at,
      runId: row.run_id,
      status: row.status === "failed" ? "failed" : "completed",
      subscriptionId: row.subscription_id,
      summary: row.summary,
    }));
  }

  async getSubscriptionStorageUsage(subscriptionId: string): Promise<{
    readonly namespaces: readonly string[];
    readonly totalBytes: number;
  }> {
    const [envNs, snapNs, envBytes, snapBytes] = await Promise.all([
      this.#db
        .prepare(
          "SELECT DISTINCT namespace_id FROM sync_envelopes WHERE subscription_id = ?",
        )
        .bind(subscriptionId)
        .all<{ readonly namespace_id: string }>(),
      this.#db
        .prepare(
          "SELECT DISTINCT namespace_id FROM sync_snapshots WHERE subscription_id = ?",
        )
        .bind(subscriptionId)
        .all<{ readonly namespace_id: string }>(),
      this.#db
        .prepare(
          "SELECT COALESCE(SUM(LENGTH(envelope_json)), 0) AS bytes FROM sync_envelopes WHERE subscription_id = ?",
        )
        .bind(subscriptionId)
        .first<{ readonly bytes: number }>(),
      this.#db
        .prepare(
          `SELECT COALESCE(SUM(LENGTH(c.chunk_json)), 0) AS bytes
           FROM sync_snapshot_chunks c
           INNER JOIN sync_snapshots s ON s.snapshot_id = c.snapshot_id
           WHERE s.subscription_id = ?`,
        )
        .bind(subscriptionId)
        .first<{ readonly bytes: number }>(),
    ]);
    const namespaces = new Set<string>();
    for (const row of envNs.results) namespaces.add(row.namespace_id);
    for (const row of snapNs.results) namespaces.add(row.namespace_id);
    return {
      namespaces: [...namespaces],
      totalBytes: (envBytes?.bytes ?? 0) + (snapBytes?.bytes ?? 0),
    };
  }

  #resolveOwner(subscriptionId: string, ownerId?: string): string {
    return ownerId !== undefined
      ? ownerId
      : defaultSingleSeatOwnerId(subscriptionId);
  }

  async listCloudConnectors(
    subscriptionId: string,
    ownerId?: string,
  ): Promise<readonly StoredCloudConnectorV1[]> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const rows = await this.#db
      .prepare(
        "SELECT * FROM cloud_connectors WHERE subscription_id = ? AND owner_id = ? ORDER BY connector_id ASC",
      )
      .bind(subscriptionId, resolvedOwner)
      .all<CloudConnectorRow>();
    return rows.results.map(toCloudConnectorRecord);
  }

  async getCloudConnector(
    subscriptionId: string,
    connectorId: string,
    ownerId?: string,
  ): Promise<StoredCloudConnectorV1 | undefined> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const row = await this.#db
      .prepare(
        "SELECT * FROM cloud_connectors WHERE subscription_id = ? AND owner_id = ? AND connector_id = ?",
      )
      .bind(subscriptionId, resolvedOwner, connectorId)
      .first<CloudConnectorRow>();
    return row ? toCloudConnectorRecord(row) : undefined;
  }

  async upsertCloudConnector(record: StoredCloudConnectorV1): Promise<void> {
    const ownerId =
      record.ownerId || defaultSingleSeatOwnerId(record.subscriptionId);
    await this.#db
      .prepare(
        `INSERT INTO cloud_connectors
           (subscription_id, owner_id, connector_id, provider_kind, display_name, endpoint_url,
            enabled, zdr_required, revision, secret_revision, encrypted_secret_json,
            cached_tools_json, last_tested_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (subscription_id, owner_id, connector_id) DO UPDATE SET
           provider_kind = excluded.provider_kind,
           display_name = excluded.display_name,
           endpoint_url = excluded.endpoint_url,
           enabled = excluded.enabled,
           zdr_required = excluded.zdr_required,
           revision = excluded.revision,
           secret_revision = excluded.secret_revision,
           encrypted_secret_json = excluded.encrypted_secret_json,
           cached_tools_json = excluded.cached_tools_json,
           last_tested_at = excluded.last_tested_at,
           updated_at = excluded.updated_at`,
      )
      .bind(
        record.subscriptionId,
        ownerId,
        record.connectorId,
        record.providerKind,
        record.displayName,
        record.endpointUrl ?? null,
        record.enabled ? 1 : 0,
        record.zdrRequired ? 1 : 0,
        record.revision,
        record.secretRevision,
        record.encryptedSecretJson ?? null,
        JSON.stringify(record.cachedTools),
        record.lastTestedAt ?? null,
        record.updatedAt,
      )
      .run();
    await this.#db
      .prepare(
        "DELETE FROM connector_demote_tokens WHERE subscription_id = ? AND owner_id = ? AND connector_id = ?",
      )
      .bind(record.subscriptionId, ownerId, record.connectorId)
      .run()
      .catch(() => undefined);
  }

  async compareAndSwapCloudConnectorSecret(input: {
    readonly connectorId: string;
    readonly encryptedSecretJson: string;
    readonly expectedSecretRevision: number;
    readonly ownerId?: string;
    readonly subscriptionId: string;
    readonly updatedAt: string;
  }): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const res = await this.#db
      .prepare(
        `UPDATE cloud_connectors
         SET encrypted_secret_json = ?,
             secret_revision = secret_revision + 1,
             updated_at = ?
         WHERE subscription_id = ?
           AND owner_id = ?
           AND connector_id = ?
           AND secret_revision = ?`,
      )
      .bind(
        input.encryptedSecretJson,
        input.updatedAt,
        input.subscriptionId,
        resolvedOwner,
        input.connectorId,
        input.expectedSecretRevision,
      )
      .run();
    if (res.meta.changes > 0) {
      await this.#db
        .prepare(
          "DELETE FROM connector_demote_tokens WHERE subscription_id = ? AND owner_id = ? AND connector_id = ?",
        )
        .bind(input.subscriptionId, resolvedOwner, input.connectorId)
        .run()
        .catch(() => undefined);
    }
    return res.meta.changes > 0;
  }

  async tryAcquireConnectorRefreshLock(input: {
    readonly connectorId: string;
    readonly leaseUntilMs: number;
    readonly lockOwner: string;
    readonly nowMs: number;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const res = await this.#db
      .prepare(
        `UPDATE cloud_connectors
         SET refresh_lock_owner = ?,
             refresh_lock_until = ?
         WHERE subscription_id = ?
           AND owner_id = ?
           AND connector_id = ?
           AND (refresh_lock_until IS NULL OR refresh_lock_until <= ? OR refresh_lock_owner = ?)`,
      )
      .bind(
        input.lockOwner,
        input.leaseUntilMs,
        input.subscriptionId,
        resolvedOwner,
        input.connectorId,
        input.nowMs,
        input.lockOwner,
      )
      .run();
    return res.meta.changes > 0;
  }

  async releaseConnectorRefreshLock(input: {
    readonly connectorId: string;
    readonly lockOwner: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<void> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    await this.#db
      .prepare(
        `UPDATE cloud_connectors
         SET refresh_lock_owner = NULL,
             refresh_lock_until = NULL
         WHERE subscription_id = ?
           AND owner_id = ?
           AND connector_id = ?
           AND refresh_lock_owner = ?`,
      )
      .bind(
        input.subscriptionId,
        resolvedOwner,
        input.connectorId,
        input.lockOwner,
      )
      .run();
  }

  async deleteCloudConnector(
    subscriptionId: string,
    connectorId: string,
    ownerId?: string,
  ): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    await this.#db
      .prepare(
        "DELETE FROM connector_demote_tokens WHERE subscription_id = ? AND owner_id = ? AND connector_id = ?",
      )
      .bind(subscriptionId, resolvedOwner, connectorId)
      .run()
      .catch(() => undefined);
    const res = await this.#db
      .prepare(
        "DELETE FROM cloud_connectors WHERE subscription_id = ? AND owner_id = ? AND connector_id = ?",
      )
      .bind(subscriptionId, resolvedOwner, connectorId)
      .run();
    return res.meta.changes > 0;
  }

  async saveConnectorDemoteToken(
    record: StoredConnectorDemoteTokenV1,
  ): Promise<void> {
    const ownerId =
      record.ownerId || defaultSingleSeatOwnerId(record.subscriptionId);
    await this.#db
      .prepare(
        `INSERT INTO connector_demote_tokens
           (subscription_id, owner_id, connector_id, token_hash, secret_revision, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (subscription_id, owner_id, connector_id) DO UPDATE SET
           token_hash = excluded.token_hash,
           secret_revision = excluded.secret_revision,
           expires_at = excluded.expires_at,
           created_at = excluded.created_at`,
      )
      .bind(
        record.subscriptionId,
        ownerId,
        record.connectorId,
        record.tokenHash,
        record.secretRevision,
        record.expiresAt,
        record.createdAt,
      )
      .run();
  }

  async getConnectorDemoteToken(
    subscriptionId: string,
    connectorId: string,
    ownerId?: string,
  ): Promise<StoredConnectorDemoteTokenV1 | undefined> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const row = await this.#db
      .prepare(
        `SELECT subscription_id, owner_id, connector_id, token_hash, secret_revision, expires_at, created_at
         FROM connector_demote_tokens
         WHERE subscription_id = ? AND owner_id = ? AND connector_id = ?`,
      )
      .bind(subscriptionId, resolvedOwner, connectorId)
      .first<ConnectorDemoteTokenRow>();
    if (!row) return undefined;
    return {
      connectorId: row.connector_id,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      ownerId:
        row.owner_id !== null && row.owner_id !== ""
          ? row.owner_id
          : defaultSingleSeatOwnerId(row.subscription_id),
      secretRevision: row.secret_revision,
      subscriptionId: row.subscription_id,
      tokenHash: row.token_hash,
    };
  }

  async deleteConnectorDemoteToken(
    subscriptionId: string,
    connectorId: string,
    ownerId?: string,
  ): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const res = await this.#db
      .prepare(
        "DELETE FROM connector_demote_tokens WHERE subscription_id = ? AND owner_id = ? AND connector_id = ?",
      )
      .bind(subscriptionId, resolvedOwner, connectorId)
      .run();
    return res.meta.changes > 0;
  }

  async confirmCloudConnectorDemote(input: {
    readonly connectorId: string;
    readonly ownerId?: string;
    readonly resolvedAt: string;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const existing = await this.getCloudConnector(
      input.subscriptionId,
      input.connectorId,
      resolvedOwner,
    );
    if (!existing) {
      await this.deleteConnectorDemoteToken(
        input.subscriptionId,
        input.connectorId,
        resolvedOwner,
      ).catch(() => false);
      return false;
    }
    const stmts: SyncD1Statement[] = [
      this.#db
        .prepare(
          `UPDATE cloud_connector_approvals
           SET status = 'denied',
               args_json = '{}',
               result_json = NULL,
               resolved_at = ?
           WHERE subscription_id = ? AND owner_id = ? AND connector_id = ? AND status = 'pending'`,
        )
        .bind(
          input.resolvedAt,
          input.subscriptionId,
          resolvedOwner,
          input.connectorId,
        ),
      this.#db
        .prepare(
          "DELETE FROM connector_demote_tokens WHERE subscription_id = ? AND owner_id = ? AND connector_id = ?",
        )
        .bind(input.subscriptionId, resolvedOwner, input.connectorId),
      this.#db
        .prepare(
          "DELETE FROM cloud_connectors WHERE subscription_id = ? AND owner_id = ? AND connector_id = ?",
        )
        .bind(input.subscriptionId, resolvedOwner, input.connectorId),
    ];
    if (this.#db.batch) {
      const results = (await this.#db.batch(stmts)) as readonly (
        { readonly meta?: { readonly changes?: number } } | undefined
      )[];
      const deleteRes = results[2];
      if (deleteRes && typeof deleteRes.meta?.changes === "number") {
        return deleteRes.meta.changes > 0;
      }
      return true;
    }
    await stmts[0]!.run();
    await stmts[1]!.run().catch(() => undefined);
    const delRes = await stmts[2]!.run();
    return delRes.meta.changes > 0;
  }

  async getOwnerScopeSnapshot(
    subscriptionId: string,
    ownerId: string,
  ): Promise<OwnerScopeSnapshotV1> {
    const [connectors, approvals, briefings, briefingRuns, pushDevices] =
      await Promise.all([
        this.#db
          .prepare(
            "SELECT * FROM cloud_connectors WHERE subscription_id = ? AND owner_id = ? ORDER BY connector_id ASC",
          )
          .bind(subscriptionId, ownerId)
          .all<CloudConnectorRow>(),
        this.#db
          .prepare(
            "SELECT * FROM cloud_connector_approvals WHERE subscription_id = ? AND owner_id = ? ORDER BY created_at ASC",
          )
          .bind(subscriptionId, ownerId)
          .all<CloudConnectorApprovalRow>(),
        this.#db
          .prepare(
            "SELECT * FROM cloud_briefings WHERE subscription_id = ? AND owner_id = ? ORDER BY id ASC",
          )
          .bind(subscriptionId, ownerId)
          .all<CloudBriefingRow>(),
        this.#db
          .prepare(
            "SELECT * FROM cloud_briefing_runs WHERE subscription_id = ? AND owner_id = ? ORDER BY created_at ASC",
          )
          .bind(subscriptionId, ownerId)
          .all<CloudBriefingRunRow>(),
        this.#db
          .prepare(
            "SELECT * FROM push_devices WHERE subscription_id = ? AND owner_id = ? ORDER BY device_id ASC",
          )
          .bind(subscriptionId, ownerId)
          .all<PushDeviceRow>(),
      ]);
    return {
      approvals: approvals.results.map(toCloudConnectorApprovalRecord),
      briefingRuns: briefingRuns.results.map(toCloudBriefingRunRecord),
      briefings: briefings.results.map(toCloudBriefingRecord),
      connectors: connectors.results.map(toCloudConnectorRecord),
      pushDevices: pushDevices.results.map(toPushDeviceRecord),
    };
  }

  async commitOwnerScopeMigration(
    input: OwnerScopeMigrationCommitV1,
  ): Promise<void> {
    const { fromOwnerId, subscriptionId, toOwnerId } = input;
    const stmts: SyncD1Statement[] = [];

    // 1. Insert/upsert all migrated target-owner rows BEFORE removing source rows
    //    (and execute inside a single D1 batch transaction when available).
    for (const record of input.connectors) {
      stmts.push(
        this.#db
          .prepare(
            `INSERT INTO cloud_connectors
               (subscription_id, owner_id, connector_id, provider_kind, display_name, endpoint_url,
                enabled, zdr_required, revision, secret_revision, encrypted_secret_json,
                cached_tools_json, last_tested_at, refresh_lock_owner, refresh_lock_until, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
             ON CONFLICT (subscription_id, owner_id, connector_id) DO UPDATE SET
               provider_kind = excluded.provider_kind,
               display_name = excluded.display_name,
               endpoint_url = excluded.endpoint_url,
               enabled = excluded.enabled,
               zdr_required = excluded.zdr_required,
               revision = excluded.revision,
               secret_revision = excluded.secret_revision,
               encrypted_secret_json = excluded.encrypted_secret_json,
               cached_tools_json = excluded.cached_tools_json,
               last_tested_at = excluded.last_tested_at,
               refresh_lock_owner = NULL,
               refresh_lock_until = NULL,
               updated_at = excluded.updated_at`,
          )
          .bind(
            subscriptionId,
            toOwnerId,
            record.connectorId,
            record.providerKind,
            record.displayName,
            record.endpointUrl ?? null,
            record.enabled ? 1 : 0,
            record.zdrRequired ? 1 : 0,
            record.revision,
            record.secretRevision,
            record.encryptedSecretJson ?? null,
            JSON.stringify(record.cachedTools),
            record.lastTestedAt ?? null,
            record.updatedAt,
          ),
      );
    }

    for (const briefing of input.briefings) {
      stmts.push(
        this.#db
          .prepare(
            `INSERT INTO cloud_briefings
               (id, subscription_id, owner_id, title, schedule_kind, hour_utc, minute_utc,
                local_hour, local_minute, day_of_week, timezone, enabled, paused_reason,
                include_weather, weather_location, include_connector_ids_json,
                prompt_template, encrypted_config_json, claim_owner, claim_until,
                last_run_at, next_run_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)
             ON CONFLICT (subscription_id, owner_id, id) DO UPDATE SET
               title = excluded.title,
               schedule_kind = excluded.schedule_kind,
               hour_utc = excluded.hour_utc,
               minute_utc = excluded.minute_utc,
               local_hour = excluded.local_hour,
               local_minute = excluded.local_minute,
               day_of_week = excluded.day_of_week,
               timezone = excluded.timezone,
               enabled = excluded.enabled,
               paused_reason = excluded.paused_reason,
               include_weather = excluded.include_weather,
               weather_location = excluded.weather_location,
               include_connector_ids_json = excluded.include_connector_ids_json,
               prompt_template = excluded.prompt_template,
               encrypted_config_json = excluded.encrypted_config_json,
               claim_owner = NULL,
               claim_until = NULL,
               last_run_at = excluded.last_run_at,
               next_run_at = excluded.next_run_at,
               updated_at = excluded.updated_at`,
          )
          .bind(
            briefing.id,
            subscriptionId,
            toOwnerId,
            briefing.title,
            briefing.scheduleKind,
            briefing.hourUtc,
            briefing.minuteUtc,
            briefing.localHour,
            briefing.localMinute,
            briefing.dayOfWeek,
            briefing.timezone,
            briefing.enabled ? 1 : 0,
            briefing.pausedReason,
            briefing.includeWeather ? 1 : 0,
            briefing.weatherLocation,
            JSON.stringify(briefing.includeConnectorIds),
            briefing.promptTemplate,
            briefing.encryptedConfigJson,
            briefing.lastRunAt,
            briefing.nextRunAt,
            briefing.createdAt,
            briefing.updatedAt,
          ),
      );
    }

    for (const device of input.pushDevices) {
      stmts.push(
        this.#db
          .prepare(
            `INSERT INTO push_devices
               (subscription_id, owner_id, device_id, platform, push_token_encrypted,
                apns_environment, enabled, quiet_hours_start, quiet_hours_end,
                timezone, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (subscription_id, owner_id, device_id) DO UPDATE SET
               platform = excluded.platform,
               push_token_encrypted = excluded.push_token_encrypted,
               apns_environment = excluded.apns_environment,
               enabled = excluded.enabled,
               quiet_hours_start = excluded.quiet_hours_start,
               quiet_hours_end = excluded.quiet_hours_end,
               timezone = excluded.timezone,
               updated_at = excluded.updated_at`,
          )
          .bind(
            subscriptionId,
            toOwnerId,
            device.deviceId,
            device.platform,
            device.pushTokenEncrypted,
            device.apnsEnvironment,
            device.enabled ? 1 : 0,
            device.quietHoursStart,
            device.quietHoursEnd,
            device.timezone,
            device.createdAt,
            device.updatedAt,
          ),
      );
    }

    for (const appr of input.approvals) {
      stmts.push(
        this.#db
          .prepare(
            `UPDATE cloud_connector_approvals
             SET owner_id = ?, args_json = ?, result_json = ?
             WHERE subscription_id = ? AND owner_id = ? AND approval_id = ?`,
          )
          .bind(
            toOwnerId,
            appr.argsJson,
            appr.resultJson ?? null,
            subscriptionId,
            fromOwnerId,
            appr.approvalId,
          ),
      );
    }

    for (const run of input.briefingRuns) {
      stmts.push(
        this.#db
          .prepare(
            `UPDATE cloud_briefing_runs
             SET owner_id = ?, encrypted_content_json = ?
             WHERE subscription_id = ? AND owner_id = ? AND id = ?`,
          )
          .bind(
            toOwnerId,
            run.encryptedContentJson,
            subscriptionId,
            fromOwnerId,
            run.id,
          ),
      );
    }

    // 2. Remove migrated source-owner rows and invalidate any pending demote tokens.
    if (input.connectors.length > 0) {
      stmts.push(
        this.#db
          .prepare(
            "DELETE FROM connector_demote_tokens WHERE subscription_id = ? AND owner_id = ?",
          )
          .bind(subscriptionId, fromOwnerId),
      );
      for (const record of input.connectors) {
        stmts.push(
          this.#db
            .prepare(
              "DELETE FROM cloud_connectors WHERE subscription_id = ? AND owner_id = ? AND connector_id = ?",
            )
            .bind(subscriptionId, fromOwnerId, record.connectorId),
        );
      }
    }

    for (const briefing of input.briefings) {
      stmts.push(
        this.#db
          .prepare(
            "DELETE FROM cloud_briefings WHERE subscription_id = ? AND owner_id = ? AND id = ?",
          )
          .bind(subscriptionId, fromOwnerId, briefing.id),
      );
    }

    for (const device of input.pushDevices) {
      stmts.push(
        this.#db
          .prepare(
            "DELETE FROM push_devices WHERE subscription_id = ? AND owner_id = ? AND device_id = ?",
          )
          .bind(subscriptionId, fromOwnerId, device.deviceId),
      );
    }

    if (stmts.length === 0) return;
    if (this.#db.batch) {
      await this.#db.batch(stmts);
      return;
    }
    for (const stmt of stmts) {
      await stmt.run();
    }
  }

  async createCloudConnectorApproval(
    approval: StoredCloudConnectorApprovalV1,
  ): Promise<void> {
    const ownerId =
      approval.ownerId || defaultSingleSeatOwnerId(approval.subscriptionId);
    await this.#db
      .prepare(
        `INSERT INTO cloud_connector_approvals
           (approval_id, subscription_id, owner_id, connector_id, connector_name, connector_revision,
            provider_kind, endpoint_url, conversation_id, tool_name,
            args_json, args_digest, summary, zdr_required, status, result_json,
            created_at, expires_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        approval.approvalId,
        approval.subscriptionId,
        ownerId,
        approval.connectorId,
        approval.connectorName,
        approval.connectorRevision,
        approval.providerKind,
        approval.endpointUrl ?? null,
        approval.conversationId ?? null,
        approval.toolName,
        approval.argsJson,
        approval.argsDigest,
        approval.summary,
        approval.zdrRequired ? 1 : 0,
        approval.status,
        approval.resultJson ?? null,
        approval.createdAt,
        approval.expiresAt,
        approval.resolvedAt ?? null,
      )
      .run();
  }

  async getCloudConnectorApproval(
    subscriptionId: string,
    approvalId: string,
    ownerId?: string,
  ): Promise<StoredCloudConnectorApprovalV1 | undefined> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const row = await this.#db
      .prepare(
        "SELECT * FROM cloud_connector_approvals WHERE subscription_id = ? AND owner_id = ? AND approval_id = ?",
      )
      .bind(subscriptionId, resolvedOwner, approvalId)
      .first<CloudConnectorApprovalRow>();
    return row ? toCloudConnectorApprovalRecord(row) : undefined;
  }

  async listPendingCloudConnectorApprovals(
    subscriptionId: string,
    nowIso: string,
    ownerId?: string,
  ): Promise<readonly StoredCloudConnectorApprovalV1[]> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const rows = await this.#db
      .prepare(
        `SELECT * FROM cloud_connector_approvals
         WHERE subscription_id = ? AND owner_id = ? AND status = 'pending' AND expires_at > ?
         ORDER BY created_at DESC LIMIT 50`,
      )
      .bind(subscriptionId, resolvedOwner, nowIso)
      .all<CloudConnectorApprovalRow>();
    return rows.results.map(toCloudConnectorApprovalRecord);
  }

  async claimCloudConnectorApproval(input: {
    readonly approvalId: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const res = await this.#db
      .prepare(
        `UPDATE cloud_connector_approvals
         SET status = 'in_progress'
         WHERE subscription_id = ? AND owner_id = ? AND approval_id = ? AND status = 'pending'`,
      )
      .bind(input.subscriptionId, resolvedOwner, input.approvalId)
      .run();
    return res.meta.changes > 0;
  }

  async finalizeCloudConnectorApproval(input: {
    readonly approvalId: string;
    readonly expectedStatus: "in_progress" | "pending";
    readonly ownerId?: string;
    readonly resolvedAt: string;
    readonly status: Exclude<
      CloudConnectorApprovalStatusV1,
      "in_progress" | "pending"
    >;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const res = await this.#db
      .prepare(
        `UPDATE cloud_connector_approvals
         SET status = ?,
             args_json = '{}',
             result_json = NULL,
             resolved_at = ?
         WHERE subscription_id = ? AND owner_id = ? AND approval_id = ? AND status = ?`,
      )
      .bind(
        input.status,
        input.resolvedAt,
        input.subscriptionId,
        resolvedOwner,
        input.approvalId,
        input.expectedStatus,
      )
      .run();
    return res.meta.changes > 0;
  }

  async invalidatePendingCloudConnectorApprovals(input: {
    readonly connectorId: string;
    readonly ownerId?: string;
    readonly resolvedAt: string;
    readonly subscriptionId: string;
  }): Promise<number> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const res = await this.#db
      .prepare(
        `UPDATE cloud_connector_approvals
         SET status = 'denied',
             args_json = '{}',
             result_json = NULL,
             resolved_at = ?
         WHERE subscription_id = ? AND owner_id = ? AND connector_id = ? AND status = 'pending'`,
      )
      .bind(
        input.resolvedAt,
        input.subscriptionId,
        resolvedOwner,
        input.connectorId,
      )
      .run();
    return res.meta.changes;
  }

  async purgeExpiredCloudConnectorApprovals(nowIso: string): Promise<number> {
    const expiredPending = await this.#db
      .prepare(
        `UPDATE cloud_connector_approvals
         SET status = 'denied',
             args_json = '{}',
             result_json = NULL,
             resolved_at = COALESCE(resolved_at, ?)
         WHERE status = 'pending' AND expires_at <= ?`,
      )
      .bind(nowIso, nowIso)
      .run();
    const expiredInProgress = await this.#db
      .prepare(
        `UPDATE cloud_connector_approvals
         SET status = 'unknown_outcome',
             args_json = '{}',
             result_json = NULL,
             resolved_at = COALESCE(resolved_at, ?)
         WHERE status = 'in_progress' AND expires_at <= ?`,
      )
      .bind(nowIso, nowIso)
      .run();
    const strayPayloads = await this.#db
      .prepare(
        `UPDATE cloud_connector_approvals
         SET args_json = '{}',
             result_json = NULL
         WHERE status NOT IN ('pending', 'in_progress')
           AND (args_json != '{}' OR result_json IS NOT NULL)`,
      )
      .run();
    return (
      expiredPending.meta.changes +
      expiredInProgress.meta.changes +
      strayPayloads.meta.changes
    );
  }

  async updateCloudConnectorApproval(input: {
    readonly approvalId: string;
    readonly ownerId?: string;
    readonly resolvedAt: string;
    readonly resultJson?: string;
    readonly status: CloudConnectorApprovalStatusV1;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const isTerminal =
      input.status !== "pending" && input.status !== "in_progress";
    const res = await this.#db
      .prepare(
        isTerminal
          ? `UPDATE cloud_connector_approvals
             SET status = ?, args_json = '{}', result_json = NULL, resolved_at = ?
             WHERE subscription_id = ? AND owner_id = ? AND approval_id = ? AND status = 'pending'`
          : `UPDATE cloud_connector_approvals
             SET status = ?, result_json = ?, resolved_at = ?
             WHERE subscription_id = ? AND owner_id = ? AND approval_id = ? AND status = 'pending'`,
      )
      .bind(
        ...(isTerminal
          ? [
              input.status,
              input.resolvedAt,
              input.subscriptionId,
              resolvedOwner,
              input.approvalId,
            ]
          : [
              input.status,
              input.resultJson ?? null,
              input.resolvedAt,
              input.subscriptionId,
              resolvedOwner,
              input.approvalId,
            ]),
      )
      .run();
    return res.meta.changes > 0;
  }

  async upsertPushDevice(record: StoredPushDeviceV1): Promise<void> {
    const ownerId =
      record.ownerId || defaultSingleSeatOwnerId(record.subscriptionId);
    await this.#db
      .prepare(
        `INSERT INTO push_devices
           (subscription_id, owner_id, device_id, platform, push_token_encrypted,
            apns_environment, enabled, quiet_hours_start, quiet_hours_end,
            timezone, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (subscription_id, owner_id, device_id) DO UPDATE SET
           platform = excluded.platform,
           push_token_encrypted = excluded.push_token_encrypted,
           apns_environment = excluded.apns_environment,
           enabled = excluded.enabled,
           quiet_hours_start = excluded.quiet_hours_start,
           quiet_hours_end = excluded.quiet_hours_end,
           timezone = excluded.timezone,
           updated_at = excluded.updated_at`,
      )
      .bind(
        record.subscriptionId,
        ownerId,
        record.deviceId,
        record.platform,
        record.pushTokenEncrypted,
        record.apnsEnvironment,
        record.enabled ? 1 : 0,
        record.quietHoursStart,
        record.quietHoursEnd,
        record.timezone,
        record.createdAt,
        record.updatedAt,
      )
      .run();
  }

  async getPushDevice(
    subscriptionId: string,
    deviceId: string,
    ownerId?: string,
  ): Promise<StoredPushDeviceV1 | undefined> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const row = await this.#db
      .prepare(
        "SELECT * FROM push_devices WHERE subscription_id = ? AND owner_id = ? AND device_id = ?",
      )
      .bind(subscriptionId, resolvedOwner, deviceId)
      .first<PushDeviceRow>();
    return row ? toPushDeviceRecord(row) : undefined;
  }

  async listPushDevices(
    subscriptionId: string,
    ownerId?: string,
  ): Promise<readonly StoredPushDeviceV1[]> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const rows = await this.#db
      .prepare(
        "SELECT * FROM push_devices WHERE subscription_id = ? AND owner_id = ? ORDER BY device_id ASC",
      )
      .bind(subscriptionId, resolvedOwner)
      .all<PushDeviceRow>();
    return rows.results.map(toPushDeviceRecord);
  }

  async deletePushDevice(
    subscriptionId: string,
    deviceId: string,
    ownerId?: string,
  ): Promise<boolean> {
    const res =
      ownerId !== undefined
        ? await this.#db
            .prepare(
              "DELETE FROM push_devices WHERE subscription_id = ? AND owner_id = ? AND device_id = ?",
            )
            .bind(subscriptionId, ownerId, deviceId)
            .run()
        : await this.#db
            .prepare(
              "DELETE FROM push_devices WHERE subscription_id = ? AND device_id = ?",
            )
            .bind(subscriptionId, deviceId)
            .run();
    return res.meta.changes > 0;
  }

  async upsertCloudBriefing(record: StoredCloudBriefingV1): Promise<void> {
    const ownerId =
      record.ownerId || defaultSingleSeatOwnerId(record.subscriptionId);
    await this.#db
      .prepare(
        `INSERT INTO cloud_briefings
           (id, subscription_id, owner_id, title, schedule_kind, hour_utc, minute_utc,
            local_hour, local_minute, day_of_week, timezone, enabled, paused_reason,
            include_weather, weather_location, include_connector_ids_json,
            prompt_template, encrypted_config_json, claim_owner, claim_until,
            last_run_at, next_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)
         ON CONFLICT (subscription_id, owner_id, id) DO UPDATE SET
           title = excluded.title,
           schedule_kind = excluded.schedule_kind,
           hour_utc = excluded.hour_utc,
           minute_utc = excluded.minute_utc,
           local_hour = excluded.local_hour,
           local_minute = excluded.local_minute,
           day_of_week = excluded.day_of_week,
           timezone = excluded.timezone,
           enabled = excluded.enabled,
           paused_reason = excluded.paused_reason,
           include_weather = excluded.include_weather,
           weather_location = excluded.weather_location,
           include_connector_ids_json = excluded.include_connector_ids_json,
           prompt_template = excluded.prompt_template,
           encrypted_config_json = excluded.encrypted_config_json,
           claim_owner = NULL,
           claim_until = NULL,
           last_run_at = excluded.last_run_at,
           next_run_at = excluded.next_run_at,
           updated_at = excluded.updated_at`,
      )
      .bind(
        record.id,
        record.subscriptionId,
        ownerId,
        record.title,
        record.scheduleKind,
        record.hourUtc,
        record.minuteUtc,
        record.localHour,
        record.localMinute,
        record.dayOfWeek,
        record.timezone,
        record.enabled ? 1 : 0,
        record.pausedReason,
        record.includeWeather ? 1 : 0,
        record.weatherLocation,
        JSON.stringify(record.includeConnectorIds),
        record.promptTemplate,
        record.encryptedConfigJson,
        record.lastRunAt,
        record.nextRunAt,
        record.createdAt,
        record.updatedAt,
      )
      .run();
  }

  async getCloudBriefing(
    subscriptionId: string,
    briefingId: string,
    ownerId?: string,
  ): Promise<StoredCloudBriefingV1 | undefined> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const row = await this.#db
      .prepare(
        "SELECT * FROM cloud_briefings WHERE subscription_id = ? AND owner_id = ? AND id = ?",
      )
      .bind(subscriptionId, resolvedOwner, briefingId)
      .first<CloudBriefingRow>();
    return row ? toCloudBriefingRecord(row) : undefined;
  }

  async listCloudBriefings(
    subscriptionId: string,
    ownerId?: string,
  ): Promise<readonly StoredCloudBriefingV1[]> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const rows = await this.#db
      .prepare(
        "SELECT * FROM cloud_briefings WHERE subscription_id = ? AND owner_id = ? ORDER BY id ASC",
      )
      .bind(subscriptionId, resolvedOwner)
      .all<CloudBriefingRow>();
    return rows.results.map(toCloudBriefingRecord);
  }

  async deleteCloudBriefing(
    subscriptionId: string,
    briefingId: string,
    ownerId?: string,
  ): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const res = await this.#db
      .prepare(
        "DELETE FROM cloud_briefings WHERE subscription_id = ? AND owner_id = ? AND id = ?",
      )
      .bind(subscriptionId, resolvedOwner, briefingId)
      .run();
    return res.meta.changes > 0;
  }

  async listDueCloudBriefings(
    nowIso: string,
    limit: number,
  ): Promise<readonly StoredCloudBriefingV1[]> {
    const nowMs = Date.parse(nowIso);
    const rows = await this.#db
      .prepare(
        `SELECT * FROM cloud_briefings
         WHERE enabled = 1
           AND next_run_at <= ?
           AND (claim_until IS NULL OR claim_until <= ?)
         ORDER BY next_run_at ASC
         LIMIT ?`,
      )
      .bind(nowIso, nowMs, Math.max(1, limit))
      .all<CloudBriefingRow>();
    return rows.results.map(toCloudBriefingRecord);
  }

  async listSubscriptionsWithPausedCloudBriefings(
    pausedReason: string,
    limit: number,
  ): Promise<readonly string[]> {
    const rows = await this.#db
      .prepare(
        `SELECT DISTINCT subscription_id FROM cloud_briefings
         WHERE enabled = 0 AND paused_reason = ?
         LIMIT ?`,
      )
      .bind(pausedReason, Math.max(1, limit))
      .all<{ readonly subscription_id: string }>();
    return rows.results.map((r) => r.subscription_id);
  }

  async resumePausedCloudBriefingsForSubscription(
    subscriptionId: string,
    nowIso: string,
  ): Promise<number> {
    const rows = await this.#db
      .prepare(
        `SELECT * FROM cloud_briefings
         WHERE subscription_id = ?
           AND enabled = 0
           AND paused_reason = 'subscription_inactive'`,
      )
      .bind(subscriptionId)
      .all<CloudBriefingRow>();
    if (rows.results.length === 0) return 0;
    const parsedNow = Date.parse(nowIso);
    const afterMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
    const stmts: SyncD1Statement[] = [];
    for (const row of rows.results) {
      const record = toCloudBriefingRecord(row);
      const nextRunAt = computeNextBriefingRunIso({
        afterMs,
        dayOfWeek: record.dayOfWeek,
        hourUtc: record.hourUtc,
        localHour: record.localHour,
        localMinute: record.localMinute,
        minuteUtc: record.minuteUtc,
        scheduleKind: record.scheduleKind,
        timezone: record.timezone,
      });
      const nextRunDate = new Date(nextRunAt);
      stmts.push(
        this.#db
          .prepare(
            `UPDATE cloud_briefings
             SET enabled = 1,
                 paused_reason = NULL,
                 hour_utc = ?,
                 minute_utc = ?,
                 next_run_at = ?,
                 claim_owner = NULL,
                 claim_until = NULL,
                 updated_at = ?
             WHERE subscription_id = ?
               AND owner_id = ?
               AND id = ?
               AND enabled = 0
               AND paused_reason = 'subscription_inactive'`,
          )
          .bind(
            nextRunDate.getUTCHours(),
            nextRunDate.getUTCMinutes(),
            nextRunAt,
            nowIso,
            subscriptionId,
            row.owner_id ?? "",
            record.id,
          ),
      );
    }
    if (this.#db.batch) {
      await this.#db.batch(stmts);
      return rows.results.length;
    }
    let resumed = 0;
    for (const stmt of stmts) {
      const res = await stmt.run();
      resumed += res.meta.changes;
    }
    return resumed;
  }

  async claimDueCloudBriefings(input: {
    readonly claimOwner: string;
    readonly claimUntilIso: string;
    readonly limit: number;
    readonly nowIso: string;
  }): Promise<readonly StoredCloudBriefingV1[]> {
    const nowMs = Date.parse(input.nowIso);
    const claimUntilMs = Date.parse(input.claimUntilIso);
    const limit = Math.max(1, input.limit);
    await this.#db
      .prepare(
        `UPDATE cloud_briefings
         SET claim_owner = ?,
             claim_until = ?
         WHERE rowid IN (
           SELECT rowid FROM cloud_briefings
           WHERE enabled = 1
             AND next_run_at <= ?
             AND (claim_until IS NULL OR claim_until <= ?)
           ORDER BY next_run_at ASC
           LIMIT ?
         )
         AND enabled = 1
         AND next_run_at <= ?
         AND (claim_until IS NULL OR claim_until <= ?)`,
      )
      .bind(
        input.claimOwner,
        claimUntilMs,
        input.nowIso,
        nowMs,
        limit,
        input.nowIso,
        nowMs,
      )
      .run();
    const rows = await this.#db
      .prepare(
        `SELECT * FROM cloud_briefings
         WHERE claim_owner = ?
           AND claim_until = ?
         ORDER BY next_run_at ASC`,
      )
      .bind(input.claimOwner, claimUntilMs)
      .all<CloudBriefingRow>();
    return rows.results.map(toCloudBriefingRecord);
  }

  async pauseCloudBriefing(input: {
    readonly briefingId: string;
    readonly ownerId?: string;
    readonly pausedReason: string;
    readonly subscriptionId: string;
    readonly updatedAt: string;
  }): Promise<void> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    await this.#db
      .prepare(
        `UPDATE cloud_briefings
         SET enabled = 0,
             paused_reason = ?,
             claim_owner = NULL,
             claim_until = NULL,
             updated_at = ?
         WHERE subscription_id = ?
           AND owner_id = ?
           AND id = ?`,
      )
      .bind(
        input.pausedReason,
        input.updatedAt,
        input.subscriptionId,
        resolvedOwner,
        input.briefingId,
      )
      .run();
  }

  async updateCloudBriefingSchedule(input: {
    readonly briefingId: string;
    readonly claimOwner?: string;
    readonly lastRunAt: string;
    readonly nextRunAt: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
    readonly updatedAt: string;
  }): Promise<void> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    if (input.claimOwner) {
      await this.#db
        .prepare(
          `UPDATE cloud_briefings
           SET last_run_at = ?,
               next_run_at = ?,
               claim_owner = NULL,
               claim_until = NULL,
               updated_at = ?
           WHERE subscription_id = ?
             AND owner_id = ?
             AND id = ?
             AND (claim_owner = ? OR claim_owner IS NULL)`,
        )
        .bind(
          input.lastRunAt,
          input.nextRunAt,
          input.updatedAt,
          input.subscriptionId,
          resolvedOwner,
          input.briefingId,
          input.claimOwner,
        )
        .run();
      return;
    }
    await this.#db
      .prepare(
        `UPDATE cloud_briefings
         SET last_run_at = ?,
             next_run_at = ?,
             claim_owner = NULL,
             claim_until = NULL,
             updated_at = ?
         WHERE subscription_id = ?
           AND owner_id = ?
           AND id = ?`,
      )
      .bind(
        input.lastRunAt,
        input.nextRunAt,
        input.updatedAt,
        input.subscriptionId,
        resolvedOwner,
        input.briefingId,
      )
      .run();
  }

  async createCloudBriefingRun(run: StoredCloudBriefingRunV1): Promise<void> {
    const ownerId = run.ownerId || defaultSingleSeatOwnerId(run.subscriptionId);
    await this.#db
      .prepare(
        `INSERT INTO cloud_briefing_runs
           (id, briefing_id, subscription_id, owner_id, status, encrypted_content_json,
            summary_title, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        run.id,
        run.briefingId,
        run.subscriptionId,
        ownerId,
        run.status,
        run.encryptedContentJson,
        run.summaryTitle,
        run.createdAt,
        run.expiresAt,
      )
      .run();
  }

  async listCloudBriefingRuns(input: {
    readonly briefingId?: string;
    readonly limit: number;
    readonly nowIso: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<readonly StoredCloudBriefingRunV1[]> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const rows = input.briefingId
      ? await this.#db
          .prepare(
            `SELECT * FROM cloud_briefing_runs
             WHERE subscription_id = ? AND owner_id = ? AND briefing_id = ? AND expires_at > ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?`,
          )
          .bind(
            input.subscriptionId,
            resolvedOwner,
            input.briefingId,
            input.nowIso,
            Math.max(1, input.limit),
          )
          .all<CloudBriefingRunRow>()
      : await this.#db
          .prepare(
            `SELECT * FROM cloud_briefing_runs
             WHERE subscription_id = ? AND owner_id = ? AND expires_at > ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?`,
          )
          .bind(
            input.subscriptionId,
            resolvedOwner,
            input.nowIso,
            Math.max(1, input.limit),
          )
          .all<CloudBriefingRunRow>();
    return rows.results.map(toCloudBriefingRunRecord);
  }

  async deleteCloudBriefingRunsForBriefing(
    subscriptionId: string,
    briefingId: string,
    ownerId?: string,
  ): Promise<number> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const res = await this.#db
      .prepare(
        "DELETE FROM cloud_briefing_runs WHERE subscription_id = ? AND owner_id = ? AND briefing_id = ?",
      )
      .bind(subscriptionId, resolvedOwner, briefingId)
      .run();
    return res.meta.changes;
  }

  async purgeExpiredCloudBriefingRuns(nowIso: string): Promise<number> {
    const res = await this.#db
      .prepare("DELETE FROM cloud_briefing_runs WHERE expires_at <= ?")
      .bind(nowIso)
      .run();
    return res.meta.changes;
  }
}

interface ConnectorDemoteTokenRow {
  readonly connector_id: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly owner_id: string | null;
  readonly secret_revision: number;
  readonly subscription_id: string;
  readonly token_hash: string;
}

interface CloudConnectorRow {
  readonly cached_tools_json: string;
  readonly connector_id: string;
  readonly display_name: string;
  readonly enabled: number;
  readonly encrypted_secret_json: string | null;
  readonly endpoint_url: string | null;
  readonly last_tested_at: string | null;
  readonly owner_id: string | null;
  readonly provider_kind: string;
  readonly revision: number | null;
  readonly secret_revision: number | null;
  readonly subscription_id: string;
  readonly updated_at: string;
  readonly zdr_required: number;
}

interface CloudConnectorApprovalRow {
  readonly approval_id: string;
  readonly args_digest: string;
  readonly args_json: string;
  readonly connector_id: string;
  readonly connector_name: string;
  readonly connector_revision: number | null;
  readonly conversation_id: string | null;
  readonly created_at: string;
  readonly endpoint_url: string | null;
  readonly expires_at: string;
  readonly owner_id: string | null;
  readonly provider_kind: string | null;
  readonly resolved_at: string | null;
  readonly result_json: string | null;
  readonly status: string;
  readonly subscription_id: string;
  readonly summary: string;
  readonly tool_name: string;
  readonly zdr_required: number;
}

function toCloudConnectorRecord(
  row: CloudConnectorRow,
): StoredCloudConnectorV1 {
  let cachedTools: CloudConnectorToolDescriptorV1[] = [];
  try {
    const parsed = JSON.parse(row.cached_tools_json);
    if (Array.isArray(parsed)) cachedTools = parsed;
  } catch {
    cachedTools = [];
  }
  return {
    cachedTools,
    connectorId: row.connector_id,
    displayName: row.display_name,
    enabled: row.enabled === 1,
    ...(row.endpoint_url ? { endpointUrl: row.endpoint_url } : {}),
    ...(row.encrypted_secret_json
      ? { encryptedSecretJson: row.encrypted_secret_json }
      : {}),
    ...(row.last_tested_at ? { lastTestedAt: row.last_tested_at } : {}),
    ownerId:
      row.owner_id !== null && row.owner_id !== ""
        ? row.owner_id
        : defaultSingleSeatOwnerId(row.subscription_id),
    providerKind: row.provider_kind as CloudConnectorProviderKindV1,
    revision:
      typeof row.revision === "number" && row.revision >= 1 ? row.revision : 1,
    secretRevision:
      typeof row.secret_revision === "number" && row.secret_revision >= 1
        ? row.secret_revision
        : 1,
    subscriptionId: row.subscription_id,
    updatedAt: row.updated_at,
    zdrRequired: row.zdr_required === 1,
  };
}

function toCloudConnectorApprovalRecord(
  row: CloudConnectorApprovalRow,
): StoredCloudConnectorApprovalV1 {
  return {
    approvalId: row.approval_id,
    argsDigest: row.args_digest,
    argsJson: row.args_json,
    connectorId: row.connector_id,
    connectorName: row.connector_name,
    connectorRevision:
      typeof row.connector_revision === "number" && row.connector_revision >= 1
        ? row.connector_revision
        : 1,
    ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
    createdAt: row.created_at,
    ...(row.endpoint_url ? { endpointUrl: row.endpoint_url } : {}),
    expiresAt: row.expires_at,
    ownerId:
      row.owner_id !== null && row.owner_id !== ""
        ? row.owner_id
        : defaultSingleSeatOwnerId(row.subscription_id),
    providerKind: (row.provider_kind ??
      "remote_mcp") as CloudConnectorProviderKindV1,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
    ...(row.result_json ? { resultJson: row.result_json } : {}),
    status: row.status as CloudConnectorApprovalStatusV1,
    subscriptionId: row.subscription_id,
    summary: row.summary,
    toolName: row.tool_name,
    zdrRequired: row.zdr_required === 1,
  };
}

interface PushDeviceRow {
  readonly apns_environment: string;
  readonly created_at: string;
  readonly device_id: string;
  readonly enabled: number;
  readonly owner_id: string | null;
  readonly platform: string;
  readonly push_token_encrypted: string;
  readonly quiet_hours_end: number | null;
  readonly quiet_hours_start: number | null;
  readonly subscription_id: string;
  readonly timezone: string;
  readonly updated_at: string;
}

interface CloudBriefingRow {
  readonly claim_owner: string | null;
  readonly claim_until: number | null;
  readonly created_at: string;
  readonly day_of_week: number | null;
  readonly enabled: number;
  readonly encrypted_config_json: string | null;
  readonly hour_utc: number;
  readonly id: string;
  readonly include_connector_ids_json: string;
  readonly include_weather: number;
  readonly last_run_at: string | null;
  readonly local_hour: number | null;
  readonly local_minute: number | null;
  readonly minute_utc: number;
  readonly next_run_at: string;
  readonly owner_id: string | null;
  readonly paused_reason: string | null;
  readonly prompt_template: string | null;
  readonly schedule_kind: string;
  readonly subscription_id: string;
  readonly timezone: string;
  readonly title: string;
  readonly updated_at: string;
  readonly weather_location: string | null;
}

interface CloudBriefingRunRow {
  readonly briefing_id: string;
  readonly created_at: string;
  readonly encrypted_content_json: string;
  readonly expires_at: string;
  readonly id: string;
  readonly owner_id: string | null;
  readonly status: string;
  readonly subscription_id: string;
  readonly summary_title: string;
}

function toPushDeviceRecord(row: PushDeviceRow): StoredPushDeviceV1 {
  return {
    apnsEnvironment:
      row.apns_environment === "sandbox"
        ? "sandbox"
        : ("production" as ApnsEnvironmentV1),
    createdAt: row.created_at,
    deviceId: row.device_id,
    enabled: row.enabled === 1,
    ownerId:
      row.owner_id !== null && row.owner_id !== ""
        ? row.owner_id
        : defaultSingleSeatOwnerId(row.subscription_id),
    platform: (row.platform === "ios" ? "ios" : "android") as PushPlatformV1,
    pushTokenEncrypted: row.push_token_encrypted,
    quietHoursEnd:
      typeof row.quiet_hours_end === "number" ? row.quiet_hours_end : null,
    quietHoursStart:
      typeof row.quiet_hours_start === "number" ? row.quiet_hours_start : null,
    subscriptionId: row.subscription_id,
    timezone: row.timezone || "UTC",
    updatedAt: row.updated_at,
  };
}

function toCloudBriefingRecord(row: CloudBriefingRow): StoredCloudBriefingV1 {
  let includeConnectorIds: string[] = [];
  try {
    const parsed = JSON.parse(row.include_connector_ids_json);
    if (Array.isArray(parsed)) {
      includeConnectorIds = parsed.filter(
        (v): v is string => typeof v === "string",
      );
    }
  } catch {
    includeConnectorIds = [];
  }
  const localHour =
    typeof row.local_hour === "number" ? row.local_hour : row.hour_utc;
  const localMinute =
    typeof row.local_minute === "number" ? row.local_minute : row.minute_utc;
  return {
    claimOwner: row.claim_owner ?? null,
    claimUntilMs: typeof row.claim_until === "number" ? row.claim_until : null,
    createdAt: row.created_at,
    dayOfWeek: typeof row.day_of_week === "number" ? row.day_of_week : null,
    enabled: row.enabled === 1,
    encryptedConfigJson: row.encrypted_config_json ?? null,
    hourUtc: row.hour_utc,
    id: row.id,
    includeConnectorIds,
    includeWeather: row.include_weather === 1,
    lastRunAt: row.last_run_at ?? null,
    localHour,
    localMinute,
    minuteUtc: row.minute_utc,
    nextRunAt: row.next_run_at,
    ownerId:
      row.owner_id !== null && row.owner_id !== ""
        ? row.owner_id
        : defaultSingleSeatOwnerId(row.subscription_id),
    pausedReason: row.paused_reason ?? null,
    promptTemplate: row.prompt_template ?? null,
    scheduleKind: (row.schedule_kind === "weekdays" ||
    row.schedule_kind === "weekly"
      ? row.schedule_kind
      : "daily") as CloudBriefingScheduleKindV1,
    subscriptionId: row.subscription_id,
    timezone: row.timezone || "UTC",
    title: row.title,
    updatedAt: row.updated_at,
    weatherLocation: row.weather_location ?? null,
  };
}

function toCloudBriefingRunRecord(
  row: CloudBriefingRunRow,
): StoredCloudBriefingRunV1 {
  const status: CloudBriefingRunStatusV1 =
    row.status === "failed" ||
    row.status === "partial" ||
    row.status === "skipped"
      ? row.status
      : "completed";
  return {
    briefingId: row.briefing_id,
    createdAt: row.created_at,
    encryptedContentJson: row.encrypted_content_json,
    expiresAt: row.expires_at,
    id: row.id,
    ownerId:
      row.owner_id !== null && row.owner_id !== ""
        ? row.owner_id
        : defaultSingleSeatOwnerId(row.subscription_id),
    status,
    subscriptionId: row.subscription_id,
    summaryTitle: row.summary_title,
  };
}
