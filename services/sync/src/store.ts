import type {
  EncryptedSyncEnvelopeV1,
  SyncDeviceSummaryV1,
  SyncSnapshotKindV1,
  SyncSnapshotSummaryV1,
} from "@teyrin/cloud-sync";

export type CloudAutomationCadenceV1 =
  "daily" | "hourly" | "weekdays" | "weekly";

export interface CloudAutomationRecordV1 {
  readonly automationId: string;
  readonly cadence: CloudAutomationCadenceV1;
  readonly createdAt: string;
  readonly enabled: boolean;
  readonly hourUtc: number;
  readonly lastRunAt?: string;
  readonly minuteUtc: number;
  readonly model: string;
  readonly nextRunAt: string;
  readonly prompt: string;
  readonly subscriptionId: string;
  readonly title: string;
}

export interface CloudAutomationRunRecordV1 {
  readonly automationId: string;
  readonly model: string;
  readonly ranAt: string;
  readonly runId: string;
  readonly status: "completed" | "failed";
  readonly subscriptionId: string;
  readonly summary: string;
}

export interface SyncStorageAdapterV1 {
  recordSubscriptionActivity(input: {
    readonly nowIso: string;
    readonly paidThroughIso: string;
    readonly subscriptionId: string;
  }): Promise<void>;
  purgeLapsedSubscriptions(cutoffIso: string): Promise<number>;

  upsertDevice(input: {
    readonly deviceId: string;
    readonly deviceName: string;
    readonly nowIso: string;
    readonly platform: string;
    readonly subscriptionId: string;
  }): Promise<{
    readonly revoked: boolean;
    readonly totalActiveDevices: number;
  }>;
  listDevices(subscriptionId: string): Promise<readonly SyncDeviceSummaryV1[]>;
  revokeDevice(subscriptionId: string, deviceId: string): Promise<void>;
  isDeviceRevoked(subscriptionId: string, deviceId: string): Promise<boolean>;

  appendEnvelopes(input: {
    readonly deviceId: string;
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly namespaceId: string;
    readonly subscriptionId: string;
  }): Promise<{ readonly accepted: number; readonly cursor: number }>;
  pullEnvelopes(input: {
    readonly cursor: number;
    readonly limit: number;
    readonly namespaceId: string;
    readonly subscriptionId: string;
  }): Promise<{
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly nextCursor: number;
  }>;

  saveSnapshot(input: {
    readonly createdAt: string;
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly expiresAt: string;
    readonly kind?: SyncSnapshotKindV1;
    readonly label: string;
    readonly namespaceId: string;
    readonly recordCount?: number;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<SyncSnapshotSummaryV1>;
  startChunkedSnapshot(input: {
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
  }>;
  appendSnapshotChunk(input: {
    readonly chunkIndex: number;
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly namespaceId: string;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<boolean>;
  commitChunkedSnapshot(input: {
    readonly namespaceId: string;
    readonly recordCount: number;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<SyncSnapshotSummaryV1 | undefined>;
  deleteSnapshot(
    subscriptionId: string,
    namespaceId: string,
    snapshotId: string,
  ): Promise<boolean>;
  listSnapshots(
    subscriptionId: string,
    namespaceId: string,
    nowMs: number,
  ): Promise<readonly SyncSnapshotSummaryV1[]>;
  getSnapshot(
    subscriptionId: string,
    namespaceId: string,
    snapshotId: string,
    nowMs: number,
  ): Promise<readonly EncryptedSyncEnvelopeV1[] | undefined>;
  getSnapshotChunk(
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
  >;
  purgeExpiredSnapshots(nowIso: string): Promise<number>;
  deleteAllSubscriptionData(subscriptionId: string): Promise<void>;

  saveAutomation(record: CloudAutomationRecordV1): Promise<void>;
  listAutomations(
    subscriptionId: string,
  ): Promise<readonly CloudAutomationRecordV1[]>;
  deleteAutomation(
    subscriptionId: string,
    automationId: string,
  ): Promise<boolean>;
  listDueAutomations(
    nowIso: string,
  ): Promise<readonly CloudAutomationRecordV1[]>;
  recordAutomationRun(
    run: CloudAutomationRunRecordV1,
    nextRunAt: string,
  ): Promise<void>;
  listAutomationRuns(
    subscriptionId: string,
    automationId?: string,
  ): Promise<readonly CloudAutomationRunRecordV1[]>;
  getSubscriptionStorageUsage?(subscriptionId: string): Promise<{
    readonly namespaces: readonly string[];
    readonly totalBytes: number;
  }>;
}

interface StoredEnvelopeRow {
  readonly deviceId: string;
  readonly envelope: EncryptedSyncEnvelopeV1;
  readonly namespaceId: string;
  readonly seq: number;
  readonly subscriptionId: string;
}

interface StoredSnapshotRow {
  readonly chunks: EncryptedSyncEnvelopeV1[][];
  readonly namespaceId: string;
  status: "complete" | "pending";
  readonly subscriptionId: string;
  summary: SyncSnapshotSummaryV1;
}

/** Deterministic in-memory storage adapter for tests and local simulation. */
export class InMemorySyncStorageV1 implements SyncStorageAdapterV1 {
  readonly #subscriptions = new Map<string, string>();
  readonly #devices = new Map<string, SyncDeviceSummaryV1>();
  readonly #envelopes: StoredEnvelopeRow[] = [];
  readonly #snapshots = new Map<string, StoredSnapshotRow>();
  readonly #automations = new Map<string, CloudAutomationRecordV1>();
  readonly #runs: CloudAutomationRunRecordV1[] = [];
  #seq = 0;

  async recordSubscriptionActivity(input: {
    readonly nowIso: string;
    readonly paidThroughIso: string;
    readonly subscriptionId: string;
  }): Promise<void> {
    const existing = this.#subscriptions.get(input.subscriptionId);
    if (!existing || input.paidThroughIso > existing) {
      this.#subscriptions.set(input.subscriptionId, input.paidThroughIso);
    }
  }

  async purgeLapsedSubscriptions(cutoffIso: string): Promise<number> {
    const cutoffMs = Date.parse(cutoffIso);
    let purged = 0;
    for (const [subId, paidThroughIso] of [...this.#subscriptions.entries()]) {
      if (Date.parse(paidThroughIso) <= cutoffMs) {
        await this.deleteAllSubscriptionData(subId);
        purged += 1;
      }
    }
    return purged;
  }

  #deviceKey(subscriptionId: string, deviceId: string): string {
    return `${subscriptionId}\0${deviceId}`;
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
    const key = this.#deviceKey(input.subscriptionId, input.deviceId);
    const existing = this.#devices.get(key);
    if (existing?.revoked) {
      return {
        revoked: true,
        totalActiveDevices: (
          await this.listDevices(input.subscriptionId)
        ).filter((d) => !d.revoked).length,
      };
    }
    this.#devices.set(key, {
      deviceId: input.deviceId,
      lastSeenAt: input.nowIso,
      name: input.deviceName,
      platform: input.platform,
      revoked: false,
    });
    const activeCount = (await this.listDevices(input.subscriptionId)).filter(
      (d) => !d.revoked,
    ).length;
    return { revoked: false, totalActiveDevices: activeCount };
  }

  async listDevices(
    subscriptionId: string,
  ): Promise<readonly SyncDeviceSummaryV1[]> {
    const prefix = `${subscriptionId}\0`;
    const out: SyncDeviceSummaryV1[] = [];
    for (const [key, value] of this.#devices.entries()) {
      if (key.startsWith(prefix)) out.push(value);
    }
    return out;
  }

  async revokeDevice(subscriptionId: string, deviceId: string): Promise<void> {
    const key = this.#deviceKey(subscriptionId, deviceId);
    const existing = this.#devices.get(key);
    this.#devices.set(key, {
      deviceId,
      lastSeenAt: existing?.lastSeenAt ?? new Date().toISOString(),
      name: existing?.name ?? "Revoked device",
      platform: existing?.platform ?? "unknown",
      revoked: true,
    });
  }

  async isDeviceRevoked(
    subscriptionId: string,
    deviceId: string,
  ): Promise<boolean> {
    return (
      this.#devices.get(this.#deviceKey(subscriptionId, deviceId))?.revoked ===
      true
    );
  }

  async appendEnvelopes(input: {
    readonly deviceId: string;
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly namespaceId: string;
    readonly subscriptionId: string;
  }): Promise<{ readonly accepted: number; readonly cursor: number }> {
    let accepted = 0;
    for (const envelope of input.envelopes) {
      const duplicate = this.#envelopes.some(
        (row) =>
          row.subscriptionId === input.subscriptionId &&
          row.namespaceId === input.namespaceId &&
          row.deviceId === input.deviceId &&
          row.envelope.id === envelope.id &&
          row.envelope.revision === envelope.revision,
      );
      if (duplicate) continue;
      // Prune superseded older revisions from the same device so storage stays bounded.
      for (let i = this.#envelopes.length - 1; i >= 0; i -= 1) {
        const existing = this.#envelopes[i];
        if (
          existing &&
          existing.subscriptionId === input.subscriptionId &&
          existing.namespaceId === input.namespaceId &&
          existing.deviceId === input.deviceId &&
          existing.envelope.id === envelope.id &&
          existing.envelope.revision < envelope.revision
        ) {
          this.#envelopes.splice(i, 1);
        }
      }
      this.#seq += 1;
      this.#envelopes.push({
        deviceId: input.deviceId,
        envelope,
        namespaceId: input.namespaceId,
        seq: this.#seq,
        subscriptionId: input.subscriptionId,
      });
      accepted += 1;
    }
    return { accepted, cursor: this.#seq };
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
    const matching = this.#envelopes
      .filter(
        (row) =>
          row.subscriptionId === input.subscriptionId &&
          row.namespaceId === input.namespaceId &&
          row.seq > input.cursor,
      )
      .slice(0, input.limit);
    const nextCursor = matching.at(-1)?.seq ?? input.cursor;
    return {
      envelopes: matching.map((row) => row.envelope),
      nextCursor,
    };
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
    const summary: SyncSnapshotSummaryV1 = {
      createdAt: input.createdAt,
      expiresAt: input.expiresAt,
      ...(input.kind ? { kind: input.kind } : {}),
      label: input.label,
      recordCount: input.recordCount ?? input.envelopes.length,
      snapshotId: input.snapshotId,
    };
    this.#snapshots.set(input.snapshotId, {
      chunks: [[...input.envelopes]],
      namespaceId: input.namespaceId,
      status: "complete",
      subscriptionId: input.subscriptionId,
      summary,
    });
    return summary;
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
    this.#snapshots.set(input.snapshotId, {
      chunks: [],
      namespaceId: input.namespaceId,
      status: "pending",
      subscriptionId: input.subscriptionId,
      summary: {
        createdAt: input.createdAt,
        expiresAt: input.expiresAt,
        ...(input.kind ? { kind: input.kind } : {}),
        label: input.label,
        recordCount: 0,
        snapshotId: input.snapshotId,
      },
    });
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
    const row = this.#snapshots.get(input.snapshotId);
    if (
      !row ||
      row.subscriptionId !== input.subscriptionId ||
      row.namespaceId !== input.namespaceId ||
      row.status !== "pending"
    ) {
      return false;
    }
    row.chunks[input.chunkIndex] = [...input.envelopes];
    return true;
  }

  async commitChunkedSnapshot(input: {
    readonly namespaceId: string;
    readonly recordCount: number;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<SyncSnapshotSummaryV1 | undefined> {
    const row = this.#snapshots.get(input.snapshotId);
    if (
      !row ||
      row.subscriptionId !== input.subscriptionId ||
      row.namespaceId !== input.namespaceId
    ) {
      return undefined;
    }
    row.status = "complete";
    row.summary = { ...row.summary, recordCount: input.recordCount };
    return row.summary;
  }

  async deleteSnapshot(
    subscriptionId: string,
    namespaceId: string,
    snapshotId: string,
  ): Promise<boolean> {
    const row = this.#snapshots.get(snapshotId);
    if (
      !row ||
      row.subscriptionId !== subscriptionId ||
      row.namespaceId !== namespaceId
    ) {
      return false;
    }
    return this.#snapshots.delete(snapshotId);
  }

  async listSnapshots(
    subscriptionId: string,
    namespaceId: string,
    nowMs: number,
  ): Promise<readonly SyncSnapshotSummaryV1[]> {
    const out: SyncSnapshotSummaryV1[] = [];
    for (const row of this.#snapshots.values()) {
      if (
        row.status === "complete" &&
        row.subscriptionId === subscriptionId &&
        row.namespaceId === namespaceId &&
        Date.parse(row.summary.expiresAt) > nowMs
      ) {
        out.push(row.summary);
      }
    }
    return out;
  }

  async getSnapshot(
    subscriptionId: string,
    namespaceId: string,
    snapshotId: string,
    nowMs: number,
  ): Promise<readonly EncryptedSyncEnvelopeV1[] | undefined> {
    const row = this.#snapshots.get(snapshotId);
    if (
      !row ||
      row.status !== "complete" ||
      row.subscriptionId !== subscriptionId ||
      row.namespaceId !== namespaceId ||
      Date.parse(row.summary.expiresAt) <= nowMs
    ) {
      return undefined;
    }
    return row.chunks.flat();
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
    const row = this.#snapshots.get(snapshotId);
    if (
      !row ||
      row.status !== "complete" ||
      row.subscriptionId !== subscriptionId ||
      row.namespaceId !== namespaceId ||
      Date.parse(row.summary.expiresAt) <= nowMs
    ) {
      return undefined;
    }
    const envelopes = row.chunks[chunkIndex] ?? [];
    return {
      envelopes,
      hasMore: chunkIndex + 1 < row.chunks.length,
    };
  }

  async purgeExpiredSnapshots(nowIso: string): Promise<number> {
    const nowMs = Date.parse(nowIso);
    let purged = 0;
    for (const [id, row] of this.#snapshots.entries()) {
      if (Date.parse(row.summary.expiresAt) <= nowMs) {
        this.#snapshots.delete(id);
        purged += 1;
      }
    }
    return purged;
  }

  async deleteAllSubscriptionData(subscriptionId: string): Promise<void> {
    this.#subscriptions.delete(subscriptionId);
    const prefix = `${subscriptionId}\0`;
    for (const key of [...this.#devices.keys()]) {
      if (key.startsWith(prefix)) this.#devices.delete(key);
    }
    for (let i = this.#envelopes.length - 1; i >= 0; i -= 1) {
      if (this.#envelopes[i]?.subscriptionId === subscriptionId) {
        this.#envelopes.splice(i, 1);
      }
    }
    for (const [id, row] of [...this.#snapshots.entries()]) {
      if (row.subscriptionId === subscriptionId) this.#snapshots.delete(id);
    }
    for (const [id, auto] of [...this.#automations.entries()]) {
      if (auto.subscriptionId === subscriptionId) this.#automations.delete(id);
    }
    for (let i = this.#runs.length - 1; i >= 0; i -= 1) {
      if (this.#runs[i]?.subscriptionId === subscriptionId) {
        this.#runs.splice(i, 1);
      }
    }
  }

  async saveAutomation(record: CloudAutomationRecordV1): Promise<void> {
    this.#automations.set(record.automationId, record);
  }

  async listAutomations(
    subscriptionId: string,
  ): Promise<readonly CloudAutomationRecordV1[]> {
    return [...this.#automations.values()].filter(
      (item) => item.subscriptionId === subscriptionId,
    );
  }

  async deleteAutomation(
    subscriptionId: string,
    automationId: string,
  ): Promise<boolean> {
    const existing = this.#automations.get(automationId);
    if (!existing || existing.subscriptionId !== subscriptionId) return false;
    return this.#automations.delete(automationId);
  }

  async listDueAutomations(
    nowIso: string,
  ): Promise<readonly CloudAutomationRecordV1[]> {
    const nowMs = Date.parse(nowIso);
    return [...this.#automations.values()].filter(
      (item) => item.enabled && Date.parse(item.nextRunAt) <= nowMs,
    );
  }

  async recordAutomationRun(
    run: CloudAutomationRunRecordV1,
    nextRunAt: string,
  ): Promise<void> {
    this.#runs.push(run);
    const existing = this.#automations.get(run.automationId);
    if (existing) {
      this.#automations.set(run.automationId, {
        ...existing,
        lastRunAt: run.ranAt,
        nextRunAt,
      });
    }
  }

  async listAutomationRuns(
    subscriptionId: string,
    automationId?: string,
  ): Promise<readonly CloudAutomationRunRecordV1[]> {
    return this.#runs.filter(
      (run) =>
        run.subscriptionId === subscriptionId &&
        (!automationId || run.automationId === automationId),
    );
  }

  async getSubscriptionStorageUsage(subscriptionId: string): Promise<{
    readonly namespaces: readonly string[];
    readonly totalBytes: number;
  }> {
    const namespaces = new Set<string>();
    let totalBytes = 0;
    for (const row of this.#envelopes) {
      if (row.subscriptionId !== subscriptionId) continue;
      namespaces.add(row.namespaceId);
      totalBytes += Buffer.byteLength(JSON.stringify(row.envelope), "utf8");
    }
    for (const row of this.#snapshots.values()) {
      if (row.subscriptionId !== subscriptionId) continue;
      namespaces.add(row.namespaceId);
      for (const chunk of row.chunks) {
        totalBytes += Buffer.byteLength(JSON.stringify(chunk), "utf8");
      }
    }
    return { namespaces: [...namespaces], totalBytes };
  }
}
