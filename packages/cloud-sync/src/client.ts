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

export type SyncSkipReasonKindV1 = "local_only" | "other" | "secret" | "size";

export interface SyncSkippedRecordV1 {
  readonly id: string;
  readonly reason: string;
  readonly reasonKind?: SyncSkipReasonKindV1;
  readonly title?: string;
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

export type SyncSnapshotKindV1 = "automatic" | "manual";

export interface SyncSnapshotSummaryV1 {
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly kind?: SyncSnapshotKindV1;
  readonly label: string;
  readonly recordCount: number;
  readonly skipped?: readonly SyncSkippedRecordV1[];
  readonly snapshotId: string;
}

const MAX_BATCH_ENVELOPES = 40;
const MAX_BATCH_BYTES = 750_000;
const MAX_SINGLE_ENVELOPE_BYTES = 250_000;
/** Max UTF-8 plaintext bytes per message-slice part so encrypted envelope stays well under 250 KB. */
const MAX_RECORD_PART_BYTES = 140_000;
/** Max UTF-8 bytes per HTTP chunk uploaded to `/v1/sync/snapshots/:id/chunk`. */
const MAX_SNAPSHOT_UPLOAD_CHUNK_BYTES = 500_000;

export interface SyncClientOptionsV1 {
  readonly baseUrl: string;
  readonly deviceName: string;
  readonly fetcher?: typeof fetch;
  readonly keys: DerivedSyncKeysV1;
  readonly licenceToken: string;
  readonly platform: "android" | "ios" | "linux" | "macos" | "windows";
}

function splitLargeConversationRecord(
  record: SyncPlaintextRecordV1,
): readonly SyncPlaintextRecordV1[] {
  if (
    record.kind !== "conversation_delta" ||
    record.deleted === true ||
    Buffer.byteLength(JSON.stringify(record), "utf8") <= MAX_RECORD_PART_BYTES
  ) {
    return [record];
  }
  const rawMessages = Array.isArray(record.payload["messages"])
    ? (record.payload["messages"] as readonly Record<string, unknown>[])
    : undefined;
  if (!rawMessages || rawMessages.length === 0) {
    return [record];
  }

  // Split individual giant messages if needed, then group into <= MAX_RECORD_PART_BYTES slices.
  const slices: Record<string, unknown>[][] = [];
  let current: Record<string, unknown>[] = [];
  let currentBytes = 0;

  for (const msg of rawMessages) {
    const content = typeof msg["content"] === "string" ? msg["content"] : "";
    if (Buffer.byteLength(content, "utf8") > MAX_RECORD_PART_BYTES - 8_192) {
      // Split single oversized message into clean sequential chunks.
      const stepChars = 60_000;
      const totalSub = Math.ceil(content.length / stepChars);
      for (let s = 0; s < totalSub; s += 1) {
        const subMsg: Record<string, unknown> = {
          ...msg,
          _continuedFromPrev: s > 0,
          content: content.slice(s * stepChars, (s + 1) * stepChars),
        };
        if (current.length > 0) {
          slices.push(current);
          current = [];
          currentBytes = 0;
        }
        slices.push([subMsg]);
      }
      continue;
    }
    const msgBytes = Buffer.byteLength(JSON.stringify(msg), "utf8") + 2;
    if (current.length > 0 && currentBytes + msgBytes > MAX_RECORD_PART_BYTES) {
      slices.push(current);
      current = [msg];
      currentBytes = msgBytes;
    } else {
      current.push(msg);
      currentBytes += msgBytes;
    }
  }
  if (current.length > 0) {
    slices.push(current);
  }
  if (slices.length <= 1) return [record];

  const totalParts = slices.length;
  const basePayloadWithoutMessages = { ...record.payload };
  delete basePayloadWithoutMessages["messages"];

  return slices.map((sliceMessages, index) => ({
    id: index === 0 ? record.id : `${record.id}__syncpart_${index}`,
    kind: record.kind,
    payload: {
      ...(index === 0 ? basePayloadWithoutMessages : {}),
      _partCount: totalParts,
      _partIndex: index,
      _partOf: record.id,
      _partRevision: record.revision,
      messages: sliceMessages,
    },
    revision: record.revision,
    updatedAt: record.updatedAt,
  }));
}

function reassembleChunkedRecords(
  records: readonly SyncPlaintextRecordV1[],
): readonly SyncPlaintextRecordV1[] {
  const partGroups = new Map<
    string,
    {
      readonly baseRecord: SyncPlaintextRecordV1;
      readonly expectedCount: number;
      readonly parts: Map<number, SyncPlaintextRecordV1>;
    }
  >();
  const plain: SyncPlaintextRecordV1[] = [];

  for (const rec of records) {
    const partOf = rec.payload["_partOf"];
    const partIndex = rec.payload["_partIndex"];
    const partCount = rec.payload["_partCount"];
    if (
      typeof partOf === "string" &&
      typeof partIndex === "number" &&
      typeof partCount === "number" &&
      partCount > 1
    ) {
      const groupKey = `${partOf}\0${String(rec.payload["_partRevision"] ?? rec.revision)}\0${partCount}`;
      let group = partGroups.get(groupKey);
      if (!group) {
        group = {
          baseRecord: rec,
          expectedCount: partCount,
          parts: new Map(),
        };
        partGroups.set(groupKey, group);
      }
      group.parts.set(partIndex, rec);
    } else {
      plain.push(rec);
    }
  }

  for (const group of partGroups.values()) {
    if (group.parts.size < group.expectedCount) {
      // Incomplete part set (still mid-transfer); wait until all parts arrive.
      continue;
    }
    const first = group.parts.get(0);
    if (!first) continue;
    const mergedMessages: Record<string, unknown>[] = [];
    for (let i = 0; i < group.expectedCount; i += 1) {
      const part = group.parts.get(i);
      const msgs = Array.isArray(part?.payload["messages"])
        ? (part.payload["messages"] as readonly Record<string, unknown>[])
        : [];
      for (const m of msgs) {
        if (m["_continuedFromPrev"] === true && mergedMessages.length > 0) {
          const prev = mergedMessages[mergedMessages.length - 1]!;
          prev["content"] =
            `${String(prev["content"] ?? "")}${String(m["content"] ?? "")}`;
        } else {
          const cleanMsg = { ...m };
          delete cleanMsg["_continuedFromPrev"];
          mergedMessages.push(cleanMsg);
        }
      }
    }
    const mergedPayload = { ...first.payload };
    delete mergedPayload["_partOf"];
    delete mergedPayload["_partIndex"];
    delete mergedPayload["_partCount"];
    delete mergedPayload["_partRevision"];
    mergedPayload["messages"] = mergedMessages;
    plain.push({
      id: String(first.payload["_partOf"]),
      kind: first.kind,
      payload: mergedPayload,
      revision: first.revision,
      updatedAt: first.updatedAt,
    });
  }

  return plain;
}

function classifySkipError(error: unknown): {
  readonly reason: string;
  readonly reasonKind: SyncSkipReasonKindV1;
} {
  const message =
    error instanceof Error ? error.message : "Record excluded from cloud sync.";
  if (/incognito|vault|local.only/iu.test(message)) {
    return { reason: message, reasonKind: "local_only" };
  }
  if (/API key|token|private key|strictly local|secret/iu.test(message)) {
    return { reason: message, reasonKind: "secret" };
  }
  if (/size limit|exceeds/iu.test(message)) {
    return { reason: message, reasonKind: "size" };
  }
  return { reason: message, reasonKind: "other" };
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
      const title =
        typeof record.payload["title"] === "string"
          ? record.payload["title"]
          : typeof record.payload["name"] === "string"
            ? record.payload["name"]
            : undefined;
      try {
        const parts = splitLargeConversationRecord(record);
        const encryptedParts: EncryptedSyncEnvelopeV1[] = [];
        let oversized = false;
        for (const part of parts) {
          const envelope = encryptSyncRecord(this.#keys, part);
          const bytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
          if (bytes > MAX_SINGLE_ENVELOPE_BYTES) {
            oversized = true;
            break;
          }
          encryptedParts.push(envelope);
        }
        if (oversized) {
          skipped.push({
            id: record.id,
            reason:
              "Item exceeds the 256 KB encrypted item size limit and stayed on this computer.",
            reasonKind: "size",
            ...(title ? { title } : {}),
          });
          continue;
        }
        envelopes.push(...encryptedParts);
      } catch (error) {
        const info = classifySkipError(error);
        skipped.push({
          id: record.id,
          reason: info.reason,
          reasonKind: info.reasonKind,
          ...(title ? { title } : {}),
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

  /** Whether another device has sent anything since, at almost no cost. */
  async hasNews(sinceCursor: number): Promise<boolean> {
    const res = await this.#fetcher(
      `${this.#baseUrl}/v1/sync/pull?namespaceId=${encodeURIComponent(this.#keys.namespaceId)}&cursor=${sinceCursor}&limit=1&peek=1`,
      { headers: this.#headers(), method: "GET" },
    );
    if (!res.ok) throw new Error(`Cloud sync check failed (${res.status}).`);
    const body = (await res.json()) as SyncPullResponseV1 & {
      readonly news?: boolean;
    };
    // A service that does not know the question answers with the records.
    return body.news ?? body.envelopes.length > 0;
  }

  async pull(sinceCursor = 0): Promise<{
    readonly nextCursor: number;
    readonly records: readonly SyncPlaintextRecordV1[];
  }> {
    const rawRecords: SyncPlaintextRecordV1[] = [];
    let cursor = sinceCursor;
    for (let page = 0; page < 200; page += 1) {
      const url = `${this.#baseUrl}/v1/sync/pull?namespaceId=${encodeURIComponent(this.#keys.namespaceId)}&cursor=${cursor}&limit=200`;
      const res = await this.#fetcher(url, {
        headers: this.#headers(),
        method: "GET",
      });
      if (!res.ok) {
        throw new Error(`Cloud sync pull failed (${res.status}).`);
      }
      const body = (await res.json()) as SyncPullResponseV1;
      for (const envelope of body.envelopes) {
        rawRecords.push(decryptSyncRecord(this.#keys, envelope));
      }
      if (body.envelopes.length === 0 || body.nextCursor <= cursor) {
        cursor = Math.max(cursor, body.nextCursor);
        break;
      }
      cursor = body.nextCursor;
      if (body.envelopes.length < 200) break;
    }
    return {
      nextCursor: cursor,
      records: reassembleChunkedRecords(rawRecords),
    };
  }

  async createSnapshot(
    label: string,
    records: readonly SyncPlaintextRecordV1[],
    options?: { readonly kind?: SyncSnapshotKindV1 },
  ): Promise<SyncSnapshotSummaryV1> {
    const kind: SyncSnapshotKindV1 = options?.kind ?? "manual";
    // Provider API keys are NEVER stored inside backup snapshots so restoring
    // an older backup can never resurrect a rotated or revoked API key.
    const snapshotRecords = records.filter(
      (record) => record.kind !== "provider_key_vault",
    );
    const excludedKeyCount = records.length - snapshotRecords.length;
    const { envelopes, skipped: encryptSkipped } =
      this.#encryptForSync(snapshotRecords);
    const skipped: SyncSkippedRecordV1[] = [
      ...encryptSkipped,
      ...(excludedKeyCount > 0
        ? [
            {
              id: "provider_key_vault",
              reason:
                "Synced provider API keys are excluded from backups so old backups never restore revoked keys.",
              reasonKind: "secret" as const,
              title: "Provider API keys",
            },
          ]
        : []),
    ];
    const totalPayloadBytes = Buffer.byteLength(
      JSON.stringify({
        envelopes,
        kind,
        label,
        namespaceId: this.#keys.namespaceId,
      }),
      "utf8",
    );

    // Use multi-part chunked upload whenever the backup is larger than a single chunk,
    // so accounts with 300+ long chats never hit an HTTP payload size limit.
    if (totalPayloadBytes > MAX_SNAPSHOT_UPLOAD_CHUNK_BYTES) {
      const startRes = await this.#fetcher(
        `${this.#baseUrl}/v1/sync/snapshots/start`,
        {
          body: JSON.stringify({
            kind,
            label,
            namespaceId: this.#keys.namespaceId,
          }),
          headers: this.#headers(),
          method: "POST",
        },
      );
      if (!startRes.ok) {
        throw new Error(`Cloud backup snapshot failed (${startRes.status}).`);
      }
      const started = (await startRes.json()) as {
        readonly snapshotId: string;
      };

      let chunkIndex = 0;
      let chunk: EncryptedSyncEnvelopeV1[] = [];
      let chunkBytes = 2;

      const sendChunk = async (): Promise<void> => {
        if (chunk.length === 0) return;
        const chunkRes = await this.#fetcher(
          `${this.#baseUrl}/v1/sync/snapshots/${encodeURIComponent(started.snapshotId)}/chunk`,
          {
            body: JSON.stringify({
              chunkIndex,
              envelopes: chunk,
              namespaceId: this.#keys.namespaceId,
            }),
            headers: this.#headers(),
            method: "POST",
          },
        );
        if (!chunkRes.ok) {
          throw new Error(`Cloud backup chunk failed (${chunkRes.status}).`);
        }
        chunkIndex += 1;
        chunk = [];
        chunkBytes = 2;
      };

      for (const env of envelopes) {
        const size = Buffer.byteLength(JSON.stringify(env), "utf8") + 2;
        if (
          chunk.length > 0 &&
          chunkBytes + size > MAX_SNAPSHOT_UPLOAD_CHUNK_BYTES
        ) {
          await sendChunk();
        }
        chunk.push(env);
        chunkBytes += size;
      }
      await sendChunk();

      const commitRes = await this.#fetcher(
        `${this.#baseUrl}/v1/sync/snapshots/${encodeURIComponent(started.snapshotId)}/commit`,
        {
          body: JSON.stringify({
            namespaceId: this.#keys.namespaceId,
            recordCount: records.length - skipped.length,
          }),
          headers: this.#headers(),
          method: "POST",
        },
      );
      if (!commitRes.ok) {
        throw new Error(`Cloud backup commit failed (${commitRes.status}).`);
      }
      const summary = (await commitRes.json()) as SyncSnapshotSummaryV1;
      return skipped.length > 0 ? { ...summary, skipped } : summary;
    }

    const res = await this.#fetcher(`${this.#baseUrl}/v1/sync/snapshots`, {
      body: JSON.stringify({
        envelopes,
        kind,
        label,
        namespaceId: this.#keys.namespaceId,
        recordCount: records.length - skipped.length,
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

  async deleteSnapshot(snapshotId: string): Promise<void> {
    const url = `${this.#baseUrl}/v1/sync/snapshots/${encodeURIComponent(snapshotId)}?namespaceId=${encodeURIComponent(this.#keys.namespaceId)}`;
    const res = await this.#fetcher(url, {
      headers: this.#headers(),
      method: "DELETE",
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Cloud backup deletion failed (${res.status}).`);
    }
  }

  async restoreSnapshot(
    snapshotId: string,
  ): Promise<readonly SyncPlaintextRecordV1[]> {
    const rawRecords: SyncPlaintextRecordV1[] = [];
    // Try paginated chunk download first; falls back seamlessly if server returns all envelopes.
    for (let chunkIndex = 0; chunkIndex < 1_000; chunkIndex += 1) {
      const url = `${this.#baseUrl}/v1/sync/snapshots/${encodeURIComponent(snapshotId)}?namespaceId=${encodeURIComponent(this.#keys.namespaceId)}&chunkIndex=${chunkIndex}`;
      const res = await this.#fetcher(url, {
        headers: this.#headers(),
        method: "GET",
      });
      if (!res.ok) {
        throw new Error(`Cloud backup restore failed (${res.status}).`);
      }
      const body = (await res.json()) as {
        readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
        readonly hasMore?: boolean;
      };
      for (const envelope of body.envelopes) {
        rawRecords.push(decryptSyncRecord(this.#keys, envelope));
      }
      if (body.hasMore !== true) break;
    }
    return reassembleChunkedRecords(rawRecords);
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
