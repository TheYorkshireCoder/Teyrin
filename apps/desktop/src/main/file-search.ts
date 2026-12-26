import type {
  DataClassification,
  SourceCitation,
} from "@teyrin/contracts" with { "resolution-mode": "import" };
import type * as ContextEngineModule from "@teyrin/context-engine" with {
  "resolution-mode": "import",
};
import type { ExtractedChunk } from "@teyrin/file-extraction" with {
  "resolution-mode": "import",
};

/*
 * Ranked search over the chunks of the person's files: BM25 always, plus
 * cosine similarity from a local embedding model when one is installed,
 * fused by reciprocal rank. Everything stays on the machine.
 */

export interface IndexedFileV1 {
  readonly checksum: string;
  readonly classification: DataClassification;
  readonly displayName: string;
  readonly fileId: string;
  readonly revision: number;
}

export interface FileSearchHitV1 {
  readonly chunk: ExtractedChunk;
  readonly citation: SourceCitation;
  readonly classification: DataClassification;
  readonly file: IndexedFileV1;
  /** Relative relevance in (0, 1]. */
  readonly score: number;
}

/** A query vector and the model that produced it. */
export interface QueryVectorV1 {
  readonly model: string;
  readonly vector: Float32Array;
}

interface ChunkEntry {
  readonly chunk: ExtractedChunk;
  readonly file: IndexedFileV1;
}

const RRF_K = 60;

export interface FileSearchOptionsV1 {
  readonly fileIds?: ReadonlySet<string>;
  readonly limit?: number;
  readonly maxChunksPerFile?: number;
  readonly minCosineSimilarity?: number;
  readonly minLexicalScore?: number;
  readonly queryVector?: QueryVectorV1;
}

export interface FileSearchCoverageResultV1 {
  readonly hits: readonly FileSearchHitV1[];
  readonly missingFileIds: readonly string[];
}

const DEFAULT_MIN_COSINE_SIMILARITY = 0.2;

export class WorkspaceFileSearch {
  readonly #lexical: InstanceType<
    typeof ContextEngineModule.Bm25Index<ChunkEntry>
  >;
  /** Chunk vectors keyed by chunk id, each tagged with its model. */
  readonly #vectors = new Map<
    string,
    { readonly model: string; readonly vector: Float32Array }
  >();
  readonly #entries = new Map<string, ChunkEntry>();
  readonly #files = new Map<string, IndexedFileV1>();

  public constructor(engine: typeof ContextEngineModule) {
    this.#lexical = new engine.Bm25Index<ChunkEntry>((entry) => ({
      group: entry.file.fileId,
      key: entry.chunk.id,
      text: `${entry.chunk.unitLabel}\n${entry.chunk.text}`,
    }));
  }

  has(fileId: string, revision: number): boolean {
    return this.#files.get(fileId)?.revision === revision;
  }

  /** Indexes one file's chunks, replacing any earlier revision. */
  index(file: IndexedFileV1, chunks: readonly ExtractedChunk[]): void {
    this.remove(file.fileId);
    this.#files.set(file.fileId, file);
    const entries = chunks.map((chunk) => ({ chunk, file }));
    for (const entry of entries) this.#entries.set(entry.chunk.id, entry);
    this.#lexical.replaceGroup(file.fileId, entries);
  }

  /** Adds vectors for chunks already indexed; unknown chunk ids are ignored. */
  setVectors(
    model: string,
    chunkIds: readonly string[],
    vectors: readonly Float32Array[],
  ): void {
    if (chunkIds.length !== vectors.length) return;
    chunkIds.forEach((chunkId, index) => {
      if (!this.#entries.has(chunkId)) return;
      this.#vectors.set(chunkId, {
        model,
        vector: normalise(vectors[index]!),
      });
    });
  }

  remove(fileId: string): void {
    this.#lexical.removeGroup(fileId);
    for (const [key, entry] of [...this.#entries]) {
      if (entry.file.fileId !== fileId) continue;
      this.#entries.delete(key);
      this.#vectors.delete(key);
    }
    this.#files.delete(fileId);
  }

  searchWithCoverage(
    query: string,
    options: FileSearchOptionsV1 = {},
  ): FileSearchCoverageResultV1 {
    const limit = Math.max(1, options.limit ?? 6);
    const minLexicalScore = options.minLexicalScore ?? 0;
    const minCosineSimilarity =
      options.minCosineSimilarity ?? DEFAULT_MIN_COSINE_SIMILARITY;
    const requestedFileCount = options.fileIds?.size ?? 0;
    const maxChunksPerFile =
      options.maxChunksPerFile ??
      (requestedFileCount > 1
        ? Math.max(2, Math.ceil(limit / requestedFileCount))
        : undefined);
    const include = (entry: ChunkEntry) =>
      !options.fileIds || options.fileIds.has(entry.file.fileId);
    const lexical = this.#lexical.search(query, {
      include,
      limit: limit * 4,
      minimumTermCoverage: 0.25,
    });
    const ranks = new Map<string, { entry: ChunkEntry; score: number }>();
    lexical
      .filter((hit) => hit.score > minLexicalScore)
      .forEach((hit, rank) => {
        ranks.set(hit.document.chunk.id, {
          entry: hit.document,
          score: 1 / (RRF_K + rank + 1),
        });
      });
    const queryVector = options.queryVector;
    if (queryVector) {
      const target = normalise(queryVector.vector);
      const scored: { chunkId: string; similarity: number }[] = [];
      for (const [chunkId, stored] of this.#vectors) {
        if (stored.model !== queryVector.model) continue;
        const entry = this.#entries.get(chunkId);
        if (!entry || !include(entry)) continue;
        const similarity = dot(target, stored.vector);
        if (similarity < minCosineSimilarity) continue;
        scored.push({ chunkId, similarity });
      }
      scored
        .sort((left, right) => right.similarity - left.similarity)
        .slice(0, limit * 4)
        .forEach(({ chunkId }, rank) => {
          const entry = this.#entries.get(chunkId)!;
          const existing = ranks.get(chunkId);
          ranks.set(chunkId, {
            entry,
            score: (existing?.score ?? 0) + 1 / (RRF_K + rank + 1),
          });
        });
    }
    const ordered = [...ranks.values()].sort(
      (left, right) => right.score - left.score,
    );
    const perFileCounts = new Map<string, number>();
    const selected: { entry: ChunkEntry; score: number }[] = [];
    for (const item of ordered) {
      if (selected.length >= limit) break;
      const fid = item.entry.file.fileId;
      if (maxChunksPerFile !== undefined) {
        const count = perFileCounts.get(fid) ?? 0;
        if (count >= maxChunksPerFile) continue;
        perFileCounts.set(fid, count + 1);
      }
      selected.push(item);
    }
    const survivingFileIds = new Set(
      selected.map((item) => item.entry.file.fileId),
    );
    const missingFileIds = options.fileIds
      ? [...options.fileIds].filter((fileId) => !survivingFileIds.has(fileId))
      : [];
    const best = selected[0]?.score ?? 1;
    const hits = selected.map(({ entry, score }) => ({
      chunk: entry.chunk,
      citation: unitCitation(
        entry.file,
        entry.chunk.unitKind,
        entry.chunk.unitIndex,
        entry.chunk.unitLabel,
      ),
      classification: entry.file.classification,
      file: entry.file,
      score: score / best,
    }));
    return { hits, missingFileIds };
  }

  search(
    query: string,
    options: FileSearchOptionsV1 = {},
  ): readonly FileSearchHitV1[] {
    return this.searchWithCoverage(query, options).hits;
  }
}

/**
 * Where a page, slide, sheet or section lives, in a form the loop can cite
 * and the UI can open. Every chunk of one unit shares its unit's citation.
 */
export function unitCitation(
  file: IndexedFileV1,
  kind: string,
  index: number,
  label: string,
): SourceCitation {
  return {
    checksum: file.checksum,
    classification: file.classification,
    locator: `workspace-file://${file.fileId}#${kind}=${index}`,
    permissionStatus: "active",
    sourceId: `${file.fileId}.${kind}${index}`,
    title:
      kind === "text"
        ? file.displayName
        : `${file.displayName}, ${label.charAt(0).toLowerCase()}${label.slice(1)}`,
    versionId: `${file.fileId}.r${file.revision}`,
  };
}

/** Parses a unit locator back into its file and unit. */
export function parseUnitLocator(
  locator: string,
): { fileId: string; index: number; kind: string } | undefined {
  const match =
    /^workspace-file:\/\/(file_[A-Za-z0-9-]{1,80})#(page|section|sheet|slide|text)=([1-9][0-9]{0,5})$/u.exec(
      locator,
    );
  return match
    ? { fileId: match[1]!, index: Number(match[3]), kind: match[2]! }
    : undefined;
}

function normalise(vector: Float32Array): Float32Array {
  let length = 0;
  for (const value of vector) length += value * value;
  length = Math.sqrt(length) || 1;
  return Float32Array.from(vector, (value) => value / length);
}

function dot(left: Float32Array, right: Float32Array): number {
  let total = 0;
  const size = Math.min(left.length, right.length);
  for (let index = 0; index < size; index++) {
    total += left[index]! * right[index]!;
  }
  return total;
}
