/**
 * Brings the world map into our own storage, a piece at a time.
 *
 * It is one file of about 140 GB, so each run copies for a few minutes and the
 * next carries on. The old map stays in use until the new one is complete.
 */
export const CURRENT_MAP = "maps/current.json";
const COPY_STATE = "maps/copy.json";
const PART_BYTES = 100 * 1_024 * 1_024;
const AT_ONCE = 4;
const RUN_FOR_MS = 10 * 60_000;
/** Longer than a run can last, so two never copy at the same time. */
const LEASE_MS = 14 * 60_000;
const REFRESH_AFTER_MS = 90 * 24 * 60 * 60_000;
/** The publisher keeps about a week of daily maps. */
const DAYS_TO_TRY = 6;
const DAY_MS = 24 * 60 * 60_000;

export interface CurrentMap {
  readonly build: string;
  readonly copiedAt: number;
  readonly key: string;
}

interface CopyState {
  readonly build: string;
  readonly busyUntil: number;
  readonly etag: string;
  readonly key: string;
  readonly parts: readonly { readonly etag: string; readonly n: number }[];
  readonly size: number;
  readonly uploadId: string;
}

export interface CopyOptions {
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly partBytes?: number;
  readonly source: string;
  readonly store: R2Bucket;
}

export type CopyResult = "busy" | "copying" | "done" | "nothing_to_do";

async function readJson<T>(
  store: R2Bucket,
  key: string,
): Promise<T | undefined> {
  const found = await store.get(key);
  return found ? await found.json<T>() : undefined;
}

export function readCurrentMap(
  store: R2Bucket,
): Promise<CurrentMap | undefined> {
  return readJson<CurrentMap>(store, CURRENT_MAP);
}

async function startCopy({
  fetch: ask,
  now,
  source,
  store,
}: CopyOptions): Promise<CopyState | undefined> {
  for (let days = 1; days <= DAYS_TO_TRY; days += 1) {
    const build = new Date(now() - days * DAY_MS)
      .toISOString()
      .slice(0, 10)
      .replaceAll("-", "");
    const response = await ask(`${source}/${build}.pmtiles`, {
      method: "HEAD",
    });
    const size = Number(response.headers.get("Content-Length"));
    const etag = response.headers.get("ETag");
    if (!response.ok || !(size > 0) || !etag) continue;
    const key = `maps/${build}.pmtiles`;
    const { uploadId } = await store.createMultipartUpload(key);
    return { build, busyUntil: 0, etag, key, parts: [], size, uploadId };
  }
  return undefined;
}

export async function copyMap(options: CopyOptions): Promise<CopyResult> {
  const { fetch: ask, now, source, store } = options;
  const partBytes = options.partBytes ?? PART_BYTES;
  const current = await readCurrentMap(store);
  let state = await readJson<CopyState>(store, COPY_STATE);
  if (!state) {
    if (current && now() - current.copiedAt < REFRESH_AFTER_MS) {
      return "nothing_to_do";
    }
    state = await startCopy(options);
    if (!state) return "nothing_to_do";
  } else if (state.busyUntil > now()) {
    return "busy";
  }

  const job = state;
  const save = (parts: CopyState["parts"], busyUntil: number) =>
    store.put(COPY_STATE, JSON.stringify({ ...job, busyUntil, parts }));
  const startedAt = now();
  await save(job.parts, startedAt + LEASE_MS);

  const upload = store.resumeMultipartUpload(job.key, job.uploadId);
  const parts = new Map(job.parts.map((part) => [part.n, part]));
  const waiting = Array.from(
    { length: Math.ceil(job.size / partBytes) },
    (_, index) => index + 1,
  ).filter((n) => !parts.has(n));

  let changed = false;
  const copyPart = async (n: number) => {
    const start = (n - 1) * partBytes;
    const length = Math.min(partBytes, job.size - start);
    const response = await ask(`${source}/${job.build}.pmtiles`, {
      headers: {
        "If-Match": job.etag,
        Range: `bytes=${start}-${start + length - 1}`,
      },
    });
    if (response.status === 404 || response.status === 412) {
      // Taken down or replaced part-way through: begin again with a newer one.
      changed = true;
    }
    if (response.status !== 206 || !response.body) {
      await response.body?.cancel();
      throw new Error(`The map source answered ${response.status}.`);
    }
    const { readable, writable } = new FixedLengthStream(length);
    const [part] = await Promise.all([
      upload.uploadPart(n, readable),
      response.body.pipeTo(writable),
    ]);
    parts.set(n, { etag: part.etag, n });
  };

  const worker = async () => {
    while (now() - startedAt < RUN_FOR_MS && !changed) {
      const n = waiting.shift();
      if (n === undefined) return;
      await copyPart(n);
    }
  };
  const results = await Promise.allSettled(
    Array.from({ length: AT_ONCE }, worker),
  );

  if (changed) {
    await upload.abort().catch(() => undefined);
    await store.delete(COPY_STATE);
    return "copying";
  }
  const done = [...parts.values()].sort((a, b) => a.n - b.n);
  if (done.length < Math.ceil(job.size / partBytes)) {
    await save(done, 0);
    const failed = results.find((result) => result.status === "rejected");
    if (failed && done.length === job.parts.length) throw failed.reason;
    return "copying";
  }
  await upload.complete(done.map(({ etag, n }) => ({ etag, partNumber: n })));
  const next: CurrentMap = {
    build: job.build,
    copiedAt: now(),
    key: job.key,
  };
  await store.put(CURRENT_MAP, JSON.stringify(next));
  await store.delete(COPY_STATE);
  if (current && current.key !== next.key) await store.delete(current.key);
  return "done";
}
