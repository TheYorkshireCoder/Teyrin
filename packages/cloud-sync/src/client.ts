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

export interface SyncPushResponseV1 {
  readonly accepted: number;
  readonly cursor: number;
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
  readonly snapshotId: string;
}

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

  async push(
    records: readonly SyncPlaintextRecordV1[],
  ): Promise<SyncPushResponseV1> {
    const envelopes = records.map((record) =>
      encryptSyncRecord(this.#keys, record),
    );
    const res = await this.#fetcher(`${this.#baseUrl}/v1/sync/push`, {
      body: JSON.stringify({
        envelopes,
        namespaceId: this.#keys.namespaceId,
      }),
      headers: this.#headers(),
      method: "POST",
    });
    if (!res.ok) {
      throw new Error(`Cloud sync push failed (${res.status}).`);
    }
    return (await res.json()) as SyncPushResponseV1;
  }

  async pull(sinceCursor = 0): Promise<{
    readonly nextCursor: number;
    readonly records: readonly SyncPlaintextRecordV1[];
  }> {
    const url = `${this.#baseUrl}/v1/sync/pull?namespaceId=${encodeURIComponent(this.#keys.namespaceId)}&cursor=${sinceCursor}`;
    const res = await this.#fetcher(url, {
      headers: this.#headers(),
      method: "GET",
    });
    if (!res.ok) {
      throw new Error(`Cloud sync pull failed (${res.status}).`);
    }
    const body = (await res.json()) as SyncPullResponseV1;
    const records = body.envelopes.map((envelope) =>
      decryptSyncRecord(this.#keys, envelope),
    );
    return { nextCursor: body.nextCursor, records };
  }

  async createSnapshot(
    label: string,
    records: readonly SyncPlaintextRecordV1[],
  ): Promise<SyncSnapshotSummaryV1> {
    const envelopes = records.map((record) =>
      encryptSyncRecord(this.#keys, record),
    );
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
    return (await res.json()) as SyncSnapshotSummaryV1;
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
}
