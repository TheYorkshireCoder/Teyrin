/*
 * BM25 ranking over in-memory documents, grouped so a whole conversation or
 * file can be replaced at once. Local and lexical: nothing leaves the machine
 * to build or query it.
 */

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const STOP_WORDS = new Set(
  (
    "a an and are as at be but by can could did do does for from had has have he her his how i if in into is it its " +
    "me my of on or our she so that the their them then there these they this to was we were what when where which " +
    "who why will with would you your about any just like also than too very should shall may might must not no yes " +
    "please thanks thank ok okay hi hello"
  ).split(" "),
);

/** Lower-cased words and numbers of two or more characters, minus stop words. */
export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu) ?? [])
    .map((token) => token.replace(/['_-]+$/u, ""))
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

export interface Bm25Hit<T> {
  readonly document: T;
  /** Relative relevance in (0, 1]; the best match in a result set is 1. */
  readonly score: number;
}

interface Indexed<T> {
  readonly document: T;
  readonly frequencies: ReadonlyMap<string, number>;
  readonly group: string;
  readonly length: number;
}

export class Bm25Index<T> {
  readonly #documents = new Map<string, Indexed<T>>();
  readonly #groups = new Map<string, Set<string>>();
  readonly #documentFrequency = new Map<string, number>();
  readonly #postings = new Map<string, Set<string>>();
  readonly #maxDocuments: number | undefined;
  #totalLength = 0;

  public constructor(
    private readonly describe: (document: T) => {
      readonly group: string;
      readonly key: string;
      readonly text: string;
    },
    options?: {
      readonly maxDocuments?: number;
    },
  ) {
    this.#maxDocuments =
      options?.maxDocuments !== undefined && options.maxDocuments > 0
        ? Math.floor(options.maxDocuments)
        : undefined;
  }

  get size(): number {
    return this.#documents.size;
  }

  /** Replaces everything indexed under one group. */
  replaceGroup(group: string, documents: readonly T[]): void {
    this.removeGroup(group);
    for (const document of documents) this.add(document);
  }

  add(document: T): void {
    const { group, key, text } = this.describe(document);
    if (this.#documents.has(key)) this.#remove(key);
    const tokens = tokenize(text);
    if (tokens.length === 0) return;
    const frequencies = new Map<string, number>();
    for (const token of tokens) {
      frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    }
    this.#documents.set(key, {
      document,
      frequencies,
      group,
      length: tokens.length,
    });
    const keys = this.#groups.get(group) ?? new Set();
    keys.add(key);
    this.#groups.set(group, keys);
    for (const term of frequencies.keys()) {
      this.#documentFrequency.set(
        term,
        (this.#documentFrequency.get(term) ?? 0) + 1,
      );
      const postings = this.#postings.get(term) ?? new Set<string>();
      postings.add(key);
      this.#postings.set(term, postings);
    }
    this.#totalLength += tokens.length;
    if (this.#maxDocuments !== undefined) {
      while (this.#documents.size > this.#maxDocuments) {
        const oldestKey = this.#documents.keys().next().value;
        if (oldestKey === undefined) break;
        this.#remove(oldestKey);
      }
    }
  }

  remove(key: string): void {
    this.#remove(key);
  }

  removeGroup(group: string): void {
    for (const key of [...(this.#groups.get(group) ?? [])]) this.#remove(key);
    this.#groups.delete(group);
  }

  search(
    query: string,
    options: {
      readonly limit?: number;
      readonly include?: (document: T) => boolean;
      /** Minimum share of the query's distinct terms a document must contain. */
      readonly minimumTermCoverage?: number;
      readonly tieBreak?: (left: T, right: T) => number;
    } = {},
  ): readonly Bm25Hit<T>[] {
    const terms = [...new Set(tokenize(query))];
    if (terms.length === 0 || this.#documents.size === 0) return [];
    const minimumCoverage =
      options.minimumTermCoverage ??
      Math.min(0.34, 2 / Math.max(1, terms.length));
    const averageLength = this.#totalLength / this.#documents.size;
    const total = this.#documents.size;
    const candidateKeys = new Set<string>();
    for (const term of terms) {
      const postings = this.#postings.get(term);
      if (!postings) continue;
      for (const docKey of postings) candidateKeys.add(docKey);
    }
    if (candidateKeys.size === 0) return [];
    const scored: { document: T; key: string; score: number }[] = [];
    for (const docKey of candidateKeys) {
      const indexed = this.#documents.get(docKey);
      if (!indexed) continue;
      if (options.include && !options.include(indexed.document)) continue;
      let score = 0;
      let matched = 0;
      for (const term of terms) {
        const frequency = indexed.frequencies.get(term);
        if (!frequency) continue;
        matched += 1;
        const containing = this.#documentFrequency.get(term) ?? 0;
        const inverse = Math.log(
          1 + (total - containing + 0.5) / (containing + 0.5),
        );
        score +=
          (inverse * frequency * (BM25_K1 + 1)) /
          (frequency +
            BM25_K1 * (1 - BM25_B + (BM25_B * indexed.length) / averageLength));
      }
      if (score > 0 && matched / terms.length >= minimumCoverage) {
        scored.push({ document: indexed.document, key: docKey, score });
      }
    }
    scored.sort(
      (left, right) =>
        right.score - left.score ||
        (options.tieBreak?.(left.document, right.document) ?? 0),
    );
    const best = scored[0]?.score ?? 1;
    const results = scored.slice(0, options.limit ?? 5);
    if (this.#maxDocuments !== undefined) {
      for (const entry of results) {
        const existing = this.#documents.get(entry.key);
        if (existing) {
          this.#documents.delete(entry.key);
          this.#documents.set(entry.key, existing);
        }
      }
    }
    return results.map(({ document, score }) => ({
      document,
      score: Math.min(1, score / best),
    }));
  }

  #remove(key: string): void {
    const indexed = this.#documents.get(key);
    if (!indexed) return;
    for (const term of indexed.frequencies.keys()) {
      const count = (this.#documentFrequency.get(term) ?? 1) - 1;
      if (count > 0) this.#documentFrequency.set(term, count);
      else this.#documentFrequency.delete(term);
      const postings = this.#postings.get(term);
      if (postings) {
        postings.delete(key);
        if (postings.size === 0) this.#postings.delete(term);
      }
    }
    this.#totalLength -= indexed.length;
    this.#documents.delete(key);
    this.#groups.get(indexed.group)?.delete(key);
  }
}
