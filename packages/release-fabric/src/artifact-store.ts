import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

import type { BuildArtifactV1 } from "./build-artifact-v1.js";
import { assertBuildArtifactV1, safeDownloadName } from "./build-artifact-v1.js";
import { assertIdentifier } from "./validation.js";

/*
 * Build artifact delivery.
 *
 * Build outputs are far larger than documents (an Android App Bundle or a DMG
 * is routinely hundreds of megabytes), so they are stored as plain files next
 * to a small metadata record and streamed back to the desktop and the phone.
 * The checksum is computed while the bytes are copied, never afterwards, and a
 * download can ask for one HTTP range so a phone can resume a large file.
 *
 * Nothing here decides who may download: the companion server authenticates the
 * device first and then asks this store for the bytes.
 */

export interface StoredBuildArtifactV1 {
  readonly artifact: BuildArtifactV1;
  readonly downloadName: string;
  readonly storedAt: string;
}

export interface BuildArtifactDownloadV1 {
  readonly fileName: string;
  readonly mediaType: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly path: string;
}

export interface BuildArtifactRangeV1 {
  readonly end: number;
  readonly start: number;
}

export interface BuildArtifactStoreOptionsV1 {
  readonly maxArtifactBytes?: number;
  readonly maxArtifacts?: number;
  readonly now?: () => Date;
}

const DEFAULT_MAX_ARTIFACTS = 500;

export class BuildArtifactStore {
  readonly #directory: string;
  readonly #maxArtifactBytes: number;
  readonly #maxArtifacts: number;
  readonly #now: () => Date;

  public constructor(
    directory: string,
    options: BuildArtifactStoreOptionsV1 = {},
  ) {
    this.#directory = directory;
    this.#maxArtifactBytes = options.maxArtifactBytes ?? 8 * 1024 * 1024 * 1024;
    this.#maxArtifacts = options.maxArtifacts ?? DEFAULT_MAX_ARTIFACTS;
    this.#now = options.now ?? (() => new Date());
  }

  /**
   * Copies a finished build file into the store, computing its SHA-256 as it
   * goes. Re-ingesting the same artifact id is idempotent: identical bytes
   * return the existing record, different bytes are refused.
   */
  public async ingest(input: {
    readonly artifact: BuildArtifactV1;
    readonly sourcePath: string;
  }): Promise<StoredBuildArtifactV1> {
    assertBuildArtifactV1(input.artifact);
    const id = assertIdentifier(input.artifact.artifactId, "Build artifact id");
    const existing = this.get(id);
    if (existing) {
      if (
        existing.artifact.sha256 === input.artifact.sha256 &&
        existing.artifact.sizeBytes === input.artifact.sizeBytes
      ) {
        return existing;
      }
      throw new TypeError(
        "A build artifact with this id already exists with different bytes.",
      );
    }
    if (this.list().length >= this.#maxArtifacts) {
      throw new TypeError(
        `The build artifact store already holds ${this.#maxArtifacts} artifacts. Remove old builds first.`,
      );
    }
    const info = lstatSync(input.sourcePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new TypeError("The build output is not a plain file.");
    }
    if (info.size > this.#maxArtifactBytes) {
      throw new TypeError(
        `The build artifact is larger than ${Math.floor(this.#maxArtifactBytes / (1024 * 1024 * 1024))} GiB.`,
      );
    }
    mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
    const finalPath = this.#artifactPath(id);
    const temporary = `${finalPath}.${randomUUID()}.tmp`;
    const hash = createHash("sha256");
    let streamedBytes = 0;
    const maxBytes = this.#maxArtifactBytes;
    const hashing = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        streamedBytes += chunk.byteLength;
        if (streamedBytes > maxBytes) {
          callback(
            new TypeError(
              `The build artifact is larger than ${Math.floor(maxBytes / (1024 * 1024 * 1024))} GiB.`,
            ),
          );
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(
        createReadStream(input.sourcePath),
        hashing,
        createWriteStream(temporary, { mode: 0o600 }),
      );
      const sha256 = hash.digest("hex");
      if (input.artifact.sha256 && input.artifact.sha256 !== sha256) {
        throw new TypeError(
          "The build artifact's recorded checksum does not match its bytes.",
        );
      }
      renameSync(temporary, finalPath);
      const preservedStatus: BuildArtifactV1["verification"]["status"] =
        input.artifact.verification.status === "failed"
          ? "failed"
          : input.artifact.verification.status === "warning"
            ? "warning"
            : "passed";
      const preservedStages = input.artifact.verification.stages
        ? {
            ...input.artifact.verification.stages,
            artifactCollected: true,
            integrityVerified: true,
          }
        : undefined;
      const storedArtifact: BuildArtifactV1 = {
        ...input.artifact,
        sha256,
        sizeBytes: streamedBytes,
        status: "ready",
        verification: {
          checks: [
            ...input.artifact.verification.checks,
            { code: "artifact_stored", status: "passed" as const },
          ],
          ...(preservedStages ? { stages: preservedStages } : {}),
          status: preservedStatus,
        },
      };
      assertBuildArtifactV1(storedArtifact);
      const stored: StoredBuildArtifactV1 = {
        artifact: storedArtifact,
        downloadName: safeDownloadName(storedArtifact.projectName, storedArtifact),
        storedAt: this.#now().toISOString(),
      };
      this.#writeMetadata(stored);
      return stored;
    } catch (error) {
      rmSync(temporary, { force: true });
      rmSync(finalPath, { force: true });
      throw error;
    }
  }

  /** Registers metadata for an artifact already placed by the caller. */
  public register(stored: StoredBuildArtifactV1): StoredBuildArtifactV1 {
    assertBuildArtifactV1(stored.artifact);
    if (!existsSync(this.#artifactPath(stored.artifact.artifactId))) {
      throw new TypeError("The build artifact bytes are missing from the store.");
    }
    this.#writeMetadata(stored);
    return stored;
  }

  public get(artifactId: string): StoredBuildArtifactV1 | undefined {
    const id = assertIdentifier(artifactId, "Build artifact id");
    const metadataPath = this.#metadataPath(id);
    if (!existsSync(metadataPath)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(metadataPath, "utf8")) as unknown;
      assertStoredBuildArtifactV1(parsed);
      return parsed;
    } catch {
      return undefined;
    }
  }

  public list(): readonly StoredBuildArtifactV1[] {
    if (!existsSync(this.#directory)) return [];
    const items: StoredBuildArtifactV1[] = [];
    for (const entry of readdirSync(this.#directory)) {
      if (!entry.endsWith(".json")) continue;
      const id = entry.slice(0, -".json".length);
      const stored = this.get(id);
      if (stored) items.push(stored);
    }
    return items.sort((left, right) =>
      right.storedAt < left.storedAt ? -1 : 1,
    );
  }

  public download(artifactId: string): BuildArtifactDownloadV1 | undefined {
    const stored = this.get(artifactId);
    if (!stored || !stored.artifact.sha256) return undefined;
    const path = this.#artifactPath(stored.artifact.artifactId);
    if (!existsSync(path)) return undefined;
    return {
      fileName: stored.downloadName,
      mediaType: stored.artifact.mediaType,
      path,
      sha256: stored.artifact.sha256,
      sizeBytes: stored.artifact.sizeBytes,
    };
  }

  /** A bounded byte stream, optionally for one HTTP range (inclusive). */
  public openStream(
    artifactId: string,
    range?: BuildArtifactRangeV1,
  ): {
    readonly end: number;
    readonly start: number;
    readonly stream: ReturnType<typeof createReadStream>;
    readonly totalBytes: number;
  } | undefined {
    const download = this.download(artifactId);
    if (!download) return undefined;
    const totalBytes = download.sizeBytes;
    let start = 0;
    let end = Math.max(0, totalBytes - 1);
    if (range) {
      start = Math.max(0, Math.min(range.start, totalBytes - 1));
      end = Math.max(start, Math.min(range.end, totalBytes - 1));
    }
    return {
      end,
      start,
      stream: createReadStream(download.path, { end, start }),
      totalBytes,
    };
  }

  public remove(artifactId: string): boolean {
    const id = assertIdentifier(artifactId, "Build artifact id");
    const existed = existsSync(this.#metadataPath(id));
    rmSync(this.#metadataPath(id), { force: true });
    rmSync(this.#artifactPath(id), { force: true });
    return existed;
  }

  #artifactPath(id: string): string {
    return join(this.#directory, `${id}.bin`);
  }

  #metadataPath(id: string): string {
    return join(this.#directory, `${id}.json`);
  }

  #writeMetadata(stored: StoredBuildArtifactV1): void {
    const target = this.#metadataPath(stored.artifact.artifactId);
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(stored), { mode: 0o600 });
      renameSync(temporary, target);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }
}

export function parseHttpRange(
  header: string | undefined,
  totalBytes: number,
): BuildArtifactRangeV1 | undefined | "invalid" {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (!match) return "invalid";
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return "invalid";
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix < 1) return "invalid";
    return { end: totalBytes - 1, start: Math.max(0, totalBytes - suffix) };
  }
  const start = Number(rawStart);
  const end = rawEnd ? Number(rawEnd) : totalBytes - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    start >= totalBytes
  ) {
    return "invalid";
  }
  return { end: Math.min(end, totalBytes - 1), start };
}

export function assertStoredBuildArtifactV1(
  value: unknown,
): asserts value is StoredBuildArtifactV1 {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Stored build artifact is required.");
  }
  const record = value as Record<string, unknown>;
  assertBuildArtifactV1(record["artifact"]);
  if (
    typeof record["downloadName"] !== "string" ||
    record["downloadName"].length === 0 ||
    record["downloadName"].length > 200 ||
    /[/\\]/u.test(record["downloadName"]) || [...record["downloadName"]].some((character) => (character.codePointAt(0) ?? 0) < 32)
  ) {
    throw new TypeError("Stored build artifact download name is invalid.");
  }
  if (typeof record["storedAt"] !== "string") {
    throw new TypeError("Stored build artifact time is invalid.");
  }
}
