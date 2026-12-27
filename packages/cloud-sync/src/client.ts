import type {
  DerivedSyncKeysV1,
  EncryptedSyncEnvelopeV1,
  SyncPlaintextRecordV1,
} from "./crypto.js";
import { decryptSyncRecord, encryptSyncRecord } from "./crypto.js";

export interface SyncPullResponseV1 {
  readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
  readonly nextCursor: number;
}

export interface SyncSkippedRecordV1 {
  readonly id: string;
  readonly reason: string;
}

export interface SyncPushResponseV1 {
  readonly accepted: number;
  readonly cursor: number;
  readonly skipped?: readonly SyncSkippedRecordV1[];
}

export interface SyncDeviceSummaryV1 {
  readonly deviceId: string;
  readonly lastSeenAt: string;
  readonly name: string;
  readonly platform: string;
  readonly revoked: boolean;
}

export interface SyncSnapshotSummaryV1 {
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly label: string;
  readonly recordCount: number;
  readonly skipped?: readonly SyncSkippedRecordV1[];
  readonly snapshotId: string;
}

const MAX_BATCH_ENVELOPES = 40;
const MAX_BATCH_BYTES = 750_000;
const MAX_SINGLE_ENVELOPE_BYTES = 250_000;

export interface SyncClientOptionsV1 {
  readonly baseUrl: string;
  readonly deviceName: string;
  readonly fetcher?: typeof fetch;
  readonly keys: DerivedSyncKeysV1;
  readonly licenceToken: string;
  readonly platform: "android" | "ios" | "linux" | "macos" | "windows";
}

export class SyncClientV1 {
  readonly #baseUrl: string;
  readonly #deviceName: string;
  readonly #fetcher: typeof fetch;
  readonly #keys: DerivedSyncKeysV1;
  readonly #licenceToken: string;
  readonly #platform: SyncClientOptionsV1["platform"];

  public constructor(options: SyncClientOptionsV1) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/u, "");
    this.#deviceName = options.deviceName;
    this.#fetcher = options.fetcher ?? fetch;
    this.#keys = options.keys;
    this.#licenceToken = options.licenceToken;
    this.#platform = options.platform;
  }

  #headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.#licenceToken}`,
      "Content-Type": "application/json",
      "X-Teyrin-Device-Name": this.#deviceName,
      "X-Teyrin-Platform": this.#platform,
    };
  }

  #encryptForSync(records: readonly SyncPlaintextRecordV1[]): {
    readonly envelopes: EncryptedSyncEnvelopeV1[];
    readonly skipped: SyncSkippedRecordV1[];
  } {
    const envelopes: EncryptedSyncEnvelopeV1[] = [];
    const skipped: SyncSkippedRecordV1[] = [];
    for (const record of records) {
      try {
        const envelope = encryptSyncRecord(this.#keys, record);
        const bytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
        if (bytes > MAX_SINGLE_ENVELOPE_BYTES) {
          skipped.push({
            id: record.id,
            reason:
              "Item exceeds the 256 KB encrypted cloud sync limit and stayed on this computer.",
          });
          continue;
        }
        envelopes.push(envelope);
      } catch (error) {
        skipped.push({
          id: record.id,
          reason:
            error instanceof Error
              ? error.message
              : "Record excluded from cloud sync.",
        });
      }
    }
    return { envelopes, skipped };
  }

  async push(
    records: readonly SyncPlaintextRecordV1[],
  ): Promise<SyncPushResponseV1> {
    const { envelopes, skipped } = this.#encryptForSync(records);
    if (envelopes.length === 0) {
      return {
        accepted: 0,
        cursor: 0,
        ...(skipped.length > 0 ? { skipped } : {}),
      };
    }

    let totalAccepted = 0;
    let latestCursor = 0;
    let batch: EncryptedSyncEnvelopeV1[] = [];
    let batchBytes = 0;

    const flushBatch = async (): Promise<void> => {
      if (batch.length === 0) return;
      const res = await this.#fetcher(`${this.#baseUrl}/v1/sync/push`, {
        body: JSON.stringify({
          envelopes: batch,
          namespaceId: this.#keys.namespaceId,
        }),
        headers: this.#headers(),
        method: "POST",
      });
      if (!res.ok) {
        throw new Error(`Cloud sync push failed (${res.status}).`);
      }
      const body = (await res.json()) as SyncPushResponseV1;
      totalAccepted += body.accepted;
      if (body.cursor > latestCursor) latestCursor = body.cursor;
      batch = [];
      batchBytes = 0;
    };

    for (const envelope of envelopes) {
      const size = Buffer.byteLength(JSON.stringify(envelope), "utf8") + 2;
      if (
        batch.length >= MAX_BATCH_ENVELOPES ||
        (batch.length > 0 && batchBytes + size > MAX_BATCH_BYTES)
      ) {
        await flushBatch();
      }
      batch.push(envelope);
      batchBytes += size;
    }
    await flushBatch();

    return {
      accepted: totalAccepted,
      cursor: latestCursor,
      ...(skipped.length > 0 ? { skipped } : {}),
    };
  }

  async pull(sinceCursor = 0): Promise<{
    readonly nextCursor: number;
    readonly records: readonly SyncPlaintextRecordV1[];
  }> {
    const records: SyncPlaintextRecordV1[] = [];
    let cursor = sinceCursor;
    for (let page = 0; page < 50; page += 1) {
      const url = `${this.#baseUrl}/v1/sync/pull?namespaceId=${encodeURIComponent(this.#keys.namespaceId)}&cursor=${cursor}`;
      const res = await this.#fetcher(url, {
        headers: this.#headers(),
        method: "GET",
      });
      if (!res.ok) {
        throw new Error(`Cloud sync pull failed (${res.status}).`);
      }
      const body = (await res.json()) as SyncPullResponseV1;
      for (const envelope of body.envelopes) {
        records.push(decryptSyncRecord(this.#keys, envelope));
      }
      if (body.envelopes.length === 0 || body.nextCursor <= cursor) {
        cursor = Math.max(cursor, body.nextCursor);
        break;
      }
      cursor = body.nextCursor;
      if (body.envelopes.length < 200) break;
    }
    return { nextCursor: cursor, records };
  }

  async createSnapshot(
    label: string,
    records: readonly SyncPlaintextRecordV1[],
  ): Promise<SyncSnapshotSummaryV1> {
    const { envelopes, skipped } = this.#encryptForSync(records);
    const res = await this.#fetcher(`${this.#baseUrl}/v1/sync/snapshots`, {
      body: JSON.stringify({
        envelopes,
        label,
        namespaceId: this.#keys.namespaceId,
      }),
      headers: this.#headers(),
      method: "POST",
    });
    if (!res.ok) {
      throw new Error(`Cloud backup snapshot failed (${res.status}).`);
    }
    const summary = (await res.json()) as SyncSnapshotSummaryV1;
    return skipped.length > 0 ? { ...summary, skipped } : summary;
  }

  async listSnapshots(): Promise<readonly SyncSnapshotSummaryV1[]> {
    const url = `${this.#baseUrl}/v1/sync/snapshots?namespaceId=${encodeURIComponent(this.#keys.namespaceId)}`;
    const res = await this.#fetcher(url, {
      headers: this.#headers(),
      method: "GET",
    });
    if (!res.ok) {
      throw new Error(`Cloud backup list failed (${res.status}).`);
    }
    const body = (await res.json()) as {
      readonly snapshots: readonly SyncSnapshotSummaryV1[];
    };
    return body.snapshots;
  }

  async restoreSnapshot(
    snapshotId: string,
  ): Promise<readonly SyncPlaintextRecordV1[]> {
    const url = `${this.#baseUrl}/v1/sync/snapshots/${encodeURIComponent(snapshotId)}?namespaceId=${encodeURIComponent(this.#keys.namespaceId)}`;
    const res = await this.#fetcher(url, {
      headers: this.#headers(),
      method: "GET",
    });
    if (!res.ok) {
      throw new Error(`Cloud backup restore failed (${res.status}).`);
    }
    const body = (await res.json()) as {
      readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    };
    return body.envelopes.map((envelope) =>
      decryptSyncRecord(this.#keys, envelope),
    );
  }

  async listDevices(): Promise<readonly SyncDeviceSummaryV1[]> {
    const res = await this.#fetcher(`${this.#baseUrl}/v1/sync/devices`, {
      headers: this.#headers(),
      method: "GET",
    });
    if (!res.ok) {
      throw new Error(`Device list failed (${res.status}).`);
    }
    const body = (await res.json()) as {
      readonly devices: readonly SyncDeviceSummaryV1[];
    };
    return body.devices;
  }

  async revokeDevice(deviceId: string): Promise<void> {
    const res = await this.#fetcher(`${this.#baseUrl}/v1/sync/devices/revoke`, {
      body: JSON.stringify({ deviceId }),
      headers: this.#headers(),
      method: "POST",
    });
    if (!res.ok) {
      throw new Error(`Device revocation failed (${res.status}).`);
    }
  }

  async deleteAllSyncedData(): Promise<void> {
    const res = await this.#fetcher(`${this.#baseUrl}/v1/sync/data`, {
      headers: this.#headers(),
      method: "DELETE",
    });
    if (!res.ok) {
      throw new Error(`Synced data deletion failed (${res.status}).`);
    }
  }
}
