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
  SyncStorageAdapterV1,
} from "./store.js";

/** Minimal Cloudflare D1 interface used by the sync service. */
export interface SyncD1Statement {
  all<T>(): Promise<{ readonly results: readonly T[] }>;
  bind(...values: readonly (number | string | null)[]): SyncD1Statement;
  first<T>(): Promise<T | null>;
  run(): Promise<{ readonly meta: { readonly changes: number } }>;
}

export interface SyncD1Database {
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
    await this.#db
      .prepare(
        `INSERT INTO sync_devices (subscription_id, device_id, device_name, platform, last_seen_at, revoked)
         VALUES (?, ?, 'Revoked device', 'unknown', ?, 1)
         ON CONFLICT (subscription_id, device_id) DO UPDATE SET revoked = 1`,
      )
      .bind(subscriptionId, deviceId, new Date().toISOString())
      .run();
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

  async appendEnvelopes(input: {
    readonly deviceId: string;
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly namespaceId: string;
    readonly subscriptionId: string;
  }): Promise<{ readonly accepted: number; readonly cursor: number }> {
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

  async pullEnvelopes(input: {
    readonly cursor: number;
    readonly limit: number;
    readonly namespaceId: string;
    readonly subscriptionId: string;
  }): Promise<{
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly nextCursor: number;
  }> {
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
    return { envelopes, nextCursor };
  }

  async saveSnapshot(input: {
    readonly createdAt: string;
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
    readonly namespaceId: string;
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
      .prepare("SELECT snapshot_id FROM sync_snapshots WHERE expires_at <= ?")
      .bind(nowIso)
      .all<{ readonly snapshot_id: string }>();
    for (const row of expired.results) {
      await this.#db
        .prepare("DELETE FROM sync_snapshot_chunks WHERE snapshot_id = ?")
        .bind(row.snapshot_id)
        .run();
      await this.#db
        .prepare("DELETE FROM sync_snapshots WHERE snapshot_id = ?")
        .bind(row.snapshot_id)
        .run();
    }
    return expired.results.length;
  }

  async deleteAllSubscriptionData(subscriptionId: string): Promise<void> {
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
      .prepare("DELETE FROM sync_devices WHERE subscription_id = ?")
      .bind(subscriptionId)
      .run();
    await this.#db
      .prepare("DELETE FROM sync_subscriptions WHERE subscription_id = ?")
      .bind(subscriptionId)
      .run();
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
}
