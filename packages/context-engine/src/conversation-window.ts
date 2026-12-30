import type {
  CheckpointSummary,
  ConversationProjectionMessage,
  DataClassification,
} from "@teyrin/contracts";

import { Bm25Index, tokenize } from "./bm25.js";
import { checkpointsOnPath, conversationPath } from "./conversation-path.js";
import { estimateTokens } from "./tokens.js";

export { Bm25Index, tokenize, type Bm25Hit } from "./bm25.js";

/*
 * Long-conversation context: how much history a request carries, when older
 * turns are folded into a checkpoint summary, and lexical recall of turns that
 * fell out of the window. Pure functions and an in-memory index only; callers
 * own persistence and any model call.
 */

/** Window assumed when the model's own window is unknown (for example Auto). */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 64_000;
/** Upper bound on what one request carries by default (cost and safety control). */
export const MAX_CONTEXT_BUDGET_TOKENS = 128_000;
/** Minimum explicitly verified window required before raising the prefix-cached cloud budget. */
export const MIN_VERIFIED_LARGE_WINDOW_TOKENS = 512_000;
/** Upper bound for verified large-window cloud tool-calling routes to preserve KV prefix caches. */
export const MAX_PREFIX_CACHED_CONTEXT_BUDGET_TOKENS = 384_000;
const MIN_CONTEXT_BUDGET_TOKENS = 4_000;

/**
 * Prompt budget for a model with `windowTokens` of context, keeping room for
 * the answer and, when tools are offered, their schemas and results.
 * Unknown, local, non-tool, and <512k routes remain capped at `MAX_CONTEXT_BUDGET_TOKENS`.
 */
export function contextBudgetForWindow(
  windowTokens: number | undefined,
  options: {
    readonly prefixCachedCloud?: boolean;
    readonly toolCalling?: boolean;
  } = {},
): number {
  const verifiedWindow =
    windowTokens !== undefined &&
    Number.isSafeInteger(windowTokens) &&
    windowTokens > 0
      ? windowTokens
      : undefined;
  const window = verifiedWindow ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  const outputReserve = Math.min(16_384, Math.floor(window * 0.2));
  const toolReserve = options.toolCalling
    ? Math.min(8_192, Math.floor(window * 0.1))
    : 0;
  const safetyMargin = Math.floor(window * 0.05);
  const ceiling =
    options.prefixCachedCloud === true &&
    verifiedWindow !== undefined &&
    verifiedWindow >= MIN_VERIFIED_LARGE_WINDOW_TOKENS
      ? MAX_PREFIX_CACHED_CONTEXT_BUDGET_TOKENS
      : MAX_CONTEXT_BUDGET_TOKENS;
  return Math.max(
    MIN_CONTEXT_BUDGET_TOKENS,
    Math.min(ceiling, window - outputReserve - toolReserve - safetyMargin),
  );
}

export interface ConversationWindow {
  /** Active checkpoints, oldest first, standing in for the turns they cover. */
  readonly checkpoints: readonly CheckpointSummary[];
  /** The newest uncovered messages that fit, oldest first. */
  readonly messages: readonly ConversationProjectionMessage[];
  /** Uncovered messages left out for space; recall can still reach them. */
  readonly omittedMessages: number;
  readonly estimatedTokens: number;
}

/**
 * The history a request carries within `budgetTokens`: every active
 * checkpoint, then the newest messages no checkpoint covers. The newest
 * message is always kept, even alone over budget. Versions replaced by
 * Regenerate or Edit are left out.
 */
export function selectConversationWindow(
  projection: readonly ConversationProjectionMessage[],
  checkpoints: readonly CheckpointSummary[],
  budgetTokens: number,
): ConversationWindow {
  const active = activeCheckpoints(checkpointsOnPath(projection, checkpoints));
  let estimatedTokens = active.reduce(
    (total, checkpoint) => total + estimateTokens(checkpoint.summary),
    0,
  );
  const uncovered = uncoveredMessages(conversationPath(projection), active);
  const messages: ConversationProjectionMessage[] = [];
  for (let index = uncovered.length - 1; index >= 0; index -= 1) {
    const message = uncovered[index]!;
    const tokens = estimateTokens(message.message.content);
    if (messages.length > 0 && estimatedTokens + tokens > budgetTokens) break;
    messages.unshift(message);
    estimatedTokens += tokens;
  }
  return {
    checkpoints: active,
    estimatedTokens,
    messages,
    omittedMessages: uncovered.length - messages.length,
  };
}

export interface CheckpointPlan {
  /** Always 1: one rolling checkpoint covers everything it summarises. */
  readonly startSequence: number;
  readonly endSequence: number;
  /** The summary this one replaces, to be folded into the new summary. */
  readonly previous?: CheckpointSummary;
  /** Messages after `previous` (or from the start) that the summary must cover. */
  readonly messages: readonly ConversationProjectionMessage[];
  readonly classification: DataClassification;
}

/**
 * Decides whether a conversation has outgrown its window. When the uncovered
 * history passes `threshold` of the budget, the oldest uncovered messages are
 * planned into one rolling checkpoint, leaving about `keep` of the budget as
 * verbatim recent turns.
 */
export function planCheckpoint(
  projection: readonly ConversationProjectionMessage[],
  checkpoints: readonly CheckpointSummary[],
  budgetTokens: number,
  options: {
    readonly threshold?: number;
    readonly keep?: number;
    readonly minimumMessages?: number;
  } = {},
): CheckpointPlan | undefined {
  const threshold = options.threshold ?? 0.6;
  const keep = options.keep ?? 0.3;
  const minimumMessages = options.minimumMessages ?? 4;
  const active = activeCheckpoints(checkpointsOnPath(projection, checkpoints));
  const previous = active.at(-1);
  const uncovered = uncoveredMessages(
    conversationPath(projection),
    active,
  ).filter((message) => !previous || message.sequence > previous.endSequence);
  const uncoveredTokens = uncovered.reduce(
    (total, message) => total + estimateTokens(message.message.content),
    0,
  );
  if (uncoveredTokens <= budgetTokens * threshold) return undefined;
  let keptTokens = 0;
  let split = uncovered.length;
  while (split > 0) {
    const tokens = estimateTokens(uncovered[split - 1]!.message.content);
    if (keptTokens + tokens > budgetTokens * keep) break;
    keptTokens += tokens;
    split -= 1;
  }
  const messages = uncovered.slice(0, split);
  if (messages.length < minimumMessages) return undefined;
  return {
    classification: highestClassification([
      ...messages.map((message) => message.message.sensitivity),
      ...(previous
        ? [classificationOfRange(projection, 1, previous.endSequence)]
        : []),
    ]),
    endSequence: messages.at(-1)!.sequence,
    messages,
    ...(previous ? { previous } : {}),
    startSequence: 1,
  };
}

/** The highest classification among the messages a checkpoint range covers. */
export function classificationOfRange(
  projection: readonly ConversationProjectionMessage[],
  startSequence: number,
  endSequence: number,
): DataClassification {
  return highestClassification(
    projection
      .filter(
        (message) =>
          message.sequence >= startSequence && message.sequence <= endSequence,
      )
      .map((message) => message.message.sensitivity),
  );
}

export type RecallEmbeddingVector = readonly number[] | Float32Array;

export interface RecallDocument {
  readonly content: string;
  readonly conversationId: string;
  readonly embedding?: readonly number[];
  readonly eventId: string;
  readonly occurredAt: string;
  readonly role: string;
  readonly sensitivity: DataClassification;
  readonly sequence: number;
}

export interface RecallResult extends RecallDocument {
  /** Relative relevance in (0, 1]; the best match in a result set is 1. */
  readonly score: number;
}

export interface RecallSearchOptions {
  /** Reference timestamp for recency decay (defaults to current wall clock). */
  readonly asOf?: string;
  /** Turns already in the request, by event id. */
  readonly excludeEventIds?: ReadonlySet<string>;
  readonly limit?: number;
  /** Minimum share of the query's distinct terms a turn must contain. */
  readonly minimumTermCoverage?: number;
  /** Minimum cosine similarity required for a vector-only match (default 0.15). */
  readonly minimumVectorSimilarity?: number;
  readonly queryVector?: RecallEmbeddingVector;
}

const RECALL_RRF_K = 60;
const RECALL_DECAY_HALF_SCALE_DAYS = 90;
const DEFAULT_MIN_RECALL_VECTOR_SIMILARITY = 0.15;

/** Cosine similarity between two equal-length vectors, clamped to [-1, 1]. */
export function recallCosineSimilarity(
  left: RecallEmbeddingVector,
  right: RecallEmbeddingVector,
): number {
  if (left.length === 0 || left.length !== right.length) return 0;
  let dot = 0;
  let normLeft = 0;
  let normRight = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    dot += a * b;
    normLeft += a * a;
    normRight += b * b;
  }
  if (normLeft === 0 || normRight === 0) return 0;
  return Math.max(-1, Math.min(1, dot / Math.sqrt(normLeft * normRight)));
}

/**
 * Conversation turns in a hybrid BM25 + dense vector index, grouped by
 * conversation so single conversations update incrementally without rebuilding
 * the entire project.
 */
export class ConversationRecallIndex {
  readonly #documents = new Map<string, RecallDocument>();
  readonly #conversationKeys = new Map<string, Set<string>>();
  readonly #index = new Bm25Index<RecallDocument>((document) => ({
    group: document.conversationId,
    key: recallDocumentKey(document.conversationId, document.eventId),
    text: document.content,
  }));

  get size(): number {
    return this.#documents.size;
  }

  get embeddedCount(): number {
    let count = 0;
    for (const document of this.#documents.values()) {
      if (document.embedding) count += 1;
    }
    return count;
  }

  hasConversation(conversationId: string): boolean {
    return this.#conversationKeys.has(conversationId);
  }

  /**
   * Incrementally updates one conversation: removes deleted turns, leaves
   * unchanged turns (and any cached embeddings) untouched, and re-indexes only
   * added or edited turns.
   */
  upsertConversation(
    conversationId: string,
    documents: readonly RecallDocument[],
  ): void {
    const existingKeys =
      this.#conversationKeys.get(conversationId) ?? new Set<string>();
    const nextKeys = new Set<string>();

    for (const incoming of documents) {
      const key = recallDocumentKey(conversationId, incoming.eventId);
      const previous = this.#documents.get(key);
      const incomingEmbedding = normaliseEmbedding(incoming.embedding);
      const contentUnchanged =
        previous !== undefined && previous.content === incoming.content;
      const embedding =
        incomingEmbedding ??
        (contentUnchanged ? previous.embedding : undefined);

      const normalised: RecallDocument = {
        content: incoming.content,
        conversationId,
        ...(embedding ? { embedding } : {}),
        eventId: incoming.eventId,
        occurredAt: incoming.occurredAt,
        role: incoming.role,
        sensitivity: incoming.sensitivity,
        sequence: incoming.sequence,
      };

      const hasLexicalTokens = tokenize(normalised.content).length > 0;
      if (!hasLexicalTokens && !normalised.embedding) {
        if (previous) {
          this.#index.remove(key);
          this.#documents.delete(key);
        }
        continue;
      }

      nextKeys.add(key);
      if (
        previous &&
        contentUnchanged &&
        previous.occurredAt === normalised.occurredAt &&
        previous.role === normalised.role &&
        previous.sensitivity === normalised.sensitivity &&
        previous.sequence === normalised.sequence &&
        sameEmbedding(previous.embedding, normalised.embedding)
      ) {
        continue;
      }

      this.#documents.set(key, normalised);
      if (!previous || !contentUnchanged) {
        this.#index.add(normalised);
      } else if (hasLexicalTokens) {
        // Keep metadata (role/sensitivity/sequence/embedding) in sync in BM25.
        this.#index.add(normalised);
      }
    }

    for (const staleKey of existingKeys) {
      if (!nextKeys.has(staleKey)) {
        this.#index.remove(staleKey);
        this.#documents.delete(staleKey);
      }
    }

    if (nextKeys.size > 0) {
      this.#conversationKeys.set(conversationId, nextKeys);
    } else {
      this.#conversationKeys.delete(conversationId);
    }
  }

  /** Replaces everything indexed for one conversation. */
  indexConversation(
    conversationId: string,
    documents: readonly RecallDocument[],
  ): void {
    this.upsertConversation(conversationId, documents);
  }

  /** Attaches or updates embeddings for turns already in `conversationId`. */
  setEmbeddings(
    conversationId: string,
    embeddingsByEventId: ReadonlyMap<string, RecallEmbeddingVector>,
  ): number {
    let updated = 0;
    for (const [eventId, rawVector] of embeddingsByEventId) {
      const vector = normaliseEmbedding(rawVector);
      if (!vector) continue;
      const key = recallDocumentKey(conversationId, eventId);
      const existing = this.#documents.get(key);
      if (!existing) continue;
      if (sameEmbedding(existing.embedding, vector)) continue;
      const next: RecallDocument = { ...existing, embedding: vector };
      this.#documents.set(key, next);
      if (tokenize(next.content).length > 0) {
        this.#index.add(next);
      }
      updated += 1;
    }
    return updated;
  }

  /** Indexed turns that do not yet have an embedding vector. */
  unembeddedDocuments(conversationId?: string): readonly RecallDocument[] {
    if (conversationId !== undefined) {
      const keys = this.#conversationKeys.get(conversationId);
      if (!keys) return [];
      const missing: RecallDocument[] = [];
      for (const key of keys) {
        const document = this.#documents.get(key);
        if (document && !document.embedding) missing.push(document);
      }
      return missing;
    }
    const missing: RecallDocument[] = [];
    for (const document of this.#documents.values()) {
      if (!document.embedding) missing.push(document);
    }
    return missing;
  }

  removeConversation(conversationId: string): void {
    const keys = this.#conversationKeys.get(conversationId);
    if (keys) {
      for (const key of keys) {
        this.#documents.delete(key);
      }
      this.#conversationKeys.delete(conversationId);
    }
    this.#index.removeGroup(conversationId);
  }

  search(
    query: string,
    options: RecallSearchOptions = {},
  ): readonly RecallResult[] {
    const limit = options.limit ?? 5;
    const queryVector = normaliseEmbedding(options.queryVector);
    const asOfMs = parseTimestampMs(options.asOf) ?? Date.now();
    const excludeEventIds = options.excludeEventIds;
    const include = excludeEventIds
      ? (document: RecallDocument) => !excludeEventIds.has(document.eventId)
      : undefined;
    const tieBreak = (left: RecallDocument, right: RecallDocument) =>
      right.occurredAt.localeCompare(left.occurredAt) ||
      left.eventId.localeCompare(right.eventId);

    const bm25Limit = Math.max(limit * 4, 50, this.#documents.size);
    const bm25Hits = this.#index.search(query, {
      ...(include ? { include } : {}),
      limit: bm25Limit,
      ...(options.minimumTermCoverage === undefined
        ? {}
        : { minimumTermCoverage: options.minimumTermCoverage }),
      tieBreak,
    });

    if (!queryVector) {
      if (bm25Hits.length === 0) return [];
      const decayed = bm25Hits
        .map(({ document, score }) => ({
          document,
          score: score * recallRecencyFactor(document.occurredAt, asOfMs),
        }))
        .sort(
          (left, right) =>
            right.score - left.score || tieBreak(left.document, right.document),
        );
      const best = decayed[0]?.score ?? 1;
      return decayed.slice(0, limit).map(({ document, score }) => ({
        ...document,
        score: best > 0 ? Math.min(1, score / best) : 0,
      }));
    }

    const minimumVectorSimilarity =
      options.minimumVectorSimilarity ?? DEFAULT_MIN_RECALL_VECTOR_SIMILARITY;
    const vectorHits: { document: RecallDocument; score: number }[] = [];
    for (const document of this.#documents.values()) {
      if (include && !include(document)) continue;
      if (
        !document.embedding ||
        document.embedding.length !== queryVector.length
      ) {
        continue;
      }
      const similarity = recallCosineSimilarity(
        queryVector,
        document.embedding,
      );
      if (similarity >= minimumVectorSimilarity) {
        vectorHits.push({ document, score: similarity });
      }
    }

    if (vectorHits.length === 0) {
      if (bm25Hits.length === 0) return [];
      const decayed = bm25Hits
        .map(({ document, score }) => ({
          document,
          score: score * recallRecencyFactor(document.occurredAt, asOfMs),
        }))
        .sort(
          (left, right) =>
            right.score - left.score || tieBreak(left.document, right.document),
        );
      const best = decayed[0]?.score ?? 1;
      return decayed.slice(0, limit).map(({ document, score }) => ({
        ...document,
        score: best > 0 ? Math.min(1, score / best) : 0,
      }));
    }

    vectorHits.sort(
      (left, right) =>
        right.score - left.score || tieBreak(left.document, right.document),
    );

    const fused = new Map<
      string,
      {
        bm25Score: number;
        document: RecallDocument;
        rrf: number;
        vectorScore: number;
      }
    >();

    bm25Hits.forEach(({ document, score }, index) => {
      const key = recallDocumentKey(document.conversationId, document.eventId);
      fused.set(key, {
        bm25Score: score,
        document,
        rrf: 1 / (RECALL_RRF_K + index + 1),
        vectorScore: 0,
      });
    });

    vectorHits.forEach(({ document, score }, index) => {
      const key = recallDocumentKey(document.conversationId, document.eventId);
      const existing = fused.get(key);
      const vectorRrf = 1 / (RECALL_RRF_K + index + 1);
      if (existing) {
        existing.rrf += vectorRrf;
        existing.vectorScore = score;
      } else {
        fused.set(key, {
          bm25Score: 0,
          document,
          rrf: vectorRrf,
          vectorScore: score,
        });
      }
    });

    const ranked = [...fused.values()]
      .map((entry) => ({
        ...entry,
        decayedScore:
          entry.rrf * recallRecencyFactor(entry.document.occurredAt, asOfMs),
      }))
      .sort(
        (left, right) =>
          right.decayedScore - left.decayedScore ||
          right.vectorScore +
            right.bm25Score -
            (left.vectorScore + left.bm25Score) ||
          tieBreak(left.document, right.document),
      );
    const best = ranked[0]?.decayedScore ?? 1;
    return ranked.slice(0, limit).map(({ document, decayedScore }) => ({
      ...document,
      score: best > 0 ? Math.min(1, decayedScore / best) : 0,
    }));
  }
}

function parseTimestampMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function recallRecencyFactor(occurredAt: string, asOfMs: number): number {
  const occurredMs = parseTimestampMs(occurredAt);
  if (occurredMs === undefined) return 1;
  const ageDays = Math.max(0, (asOfMs - occurredMs) / 86_400_000);
  return Math.max(0.05, Math.exp(-ageDays / RECALL_DECAY_HALF_SCALE_DAYS));
}

function recallDocumentKey(conversationId: string, eventId: string): string {
  return `${conversationId}:${eventId}`;
}

function normaliseEmbedding(
  vector: RecallEmbeddingVector | undefined,
): readonly number[] | undefined {
  if (!vector || vector.length === 0) return undefined;
  const values: number[] = [];
  for (let index = 0; index < vector.length; index += 1) {
    const value = vector[index]!;
    if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
    values.push(value);
  }
  return values;
}

function sameEmbedding(
  left: readonly number[] | undefined,
  right: readonly number[] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function activeCheckpoints(
  checkpoints: readonly CheckpointSummary[],
): CheckpointSummary[] {
  return checkpoints
    .filter((checkpoint) => checkpoint.status === "active")
    .sort((left, right) => left.startSequence - right.startSequence);
}

function uncoveredMessages(
  projection: readonly ConversationProjectionMessage[],
  active: readonly CheckpointSummary[],
): ConversationProjectionMessage[] {
  return projection.filter(
    (message) =>
      !active.some(
        (checkpoint) =>
          checkpoint.startSequence <= message.sequence &&
          message.sequence <= checkpoint.endSequence,
      ),
  );
}

const CLASSIFICATION_RANK: Record<DataClassification, number> = {
  confidential: 2,
  internal: 1,
  public: 0,
  restricted: 3,
};

function highestClassification(
  classifications: readonly DataClassification[],
): DataClassification {
  return classifications.reduce<DataClassification>(
    (highest, candidate) =>
      CLASSIFICATION_RANK[candidate] > CLASSIFICATION_RANK[highest]
        ? candidate
        : highest,
    "public",
  );
}
