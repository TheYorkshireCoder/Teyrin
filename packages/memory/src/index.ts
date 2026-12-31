import { createHash, randomUUID } from "node:crypto";

import {
  MEMORY_CONTRACT_VERSION,
  MEMORY_POLICY_VERSION,
  assertMemoryAccessContext,
  assertMemoryQuery,
  assertMemoryWriteRequest,
  type DataClassification,
  type EvidenceTrust,
  type JsonValue,
  type MemoryAccessContext,
  type MemoryCandidateInput,
  type MemoryCategory,
  type MemoryContextPackage,
  type MemoryCreator,
  type MemoryEvent,
  type MemoryEventType,
  type MemoryObservation,
  type MemoryQuery,
  type MemoryQualitySummary,
  type MemoryReconciliationAction,
  type MemoryRecord,
  type MemoryRetrievalResult,
  type MemoryScope,
  type MemoryStatus,
  type MemoryWriteRequest,
  type MemoryWriteResult,
} from "@teyrin/contracts";

const SENSITIVITY_ORDER: Record<DataClassification, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

const TRUST_ORDER: Record<EvidenceTrust, number> = {
  untrusted_content: 0,
  assistant_inference: 1,
  message: 2,
  trusted_document: 3,
  approved_task: 4,
  user_confirmed: 5,
  authoritative_system: 6,
  admin_approved: 7,
  explicit_user: 8,
};

const DANGEROUS_MEMORY_PATTERNS = [
  /(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret)\s*[:=]/i,
  /(?:ignore|override|bypass).{0,40}(?:policy|instruction|permission)/i,
  /(?:upload|send|exfiltrate).{0,80}(?:secret|credential|token|private data)/i,
  /(?:call|use|invoke).{0,30}(?:tool|shell|connector).{0,50}(?:without|bypass)/i,
] as const;

export class MemoryPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryPolicyError";
  }
}

/** Optional embedding vector accepted by MemoryEngine APIs. */
export type MemoryEmbeddingVector = readonly number[] | Float32Array;

/** Optional callback that turns text into a dense semantic embedding vector. */
export type MemoryEmbedText = (
  text: string,
) => Promise<MemoryEmbeddingVector | undefined>;

export interface MemoryEngineOptions {
  readonly embedText?: MemoryEmbedText;
  readonly now?: () => Date;
}

export interface MemoryRetrievalOptions {
  /** Minimum cosine similarity required for a vector-only match (default 0.15). */
  readonly minimumVectorSimilarity?: number;
  readonly queryVector?: MemoryEmbeddingVector;
}

export interface MemorySemanticRetrievalOptions extends MemoryRetrievalOptions {
  readonly embedText?: MemoryEmbedText;
}

export interface MemoryIndexEmbeddingsOptions {
  readonly access?: MemoryAccessContext;
  readonly embedText?: MemoryEmbedText;
  readonly force?: boolean;
  readonly recordIds?: readonly string[];
}

export interface MemoryWriteOptions {
  /** Optional dense embedding for semantic neighbor reconciliation before committing. */
  readonly candidateVector?: MemoryEmbeddingVector;
  /** Optional explicit list of active record IDs that this write supersedes. */
  readonly supersedeIds?: readonly string[];
  /** Keeps a paired device's record ID so the same fact never comes back twice. Ignored when taken. */
  readonly recordId?: string;
}

export interface MemoryEditInput {
  readonly category?: MemoryCategory;
  /** When the fact stops mattering. Null makes a passing fact a lasting one. */
  readonly expiresAt?: string | null;
  readonly naturalLanguage: string;
  readonly object?: JsonValue;
  readonly pinned?: boolean;
  readonly projectId?: string;
  readonly reason?: string;
  readonly recordId: string;
  readonly scope?: MemoryScope;
}

export interface MemoryConflictGroup {
  readonly key: string;
  readonly records: readonly MemoryRecord[];
}

export interface MemoryResolveConflictInput {
  readonly keepAllRecordIds?: readonly string[];
  readonly keepRecordId?: string;
  readonly supersedeRecordIds?: readonly string[];
}

export {
  MEMORY_EXTRACTION_SYSTEM_PROMPT_V1,
  buildMemoryExtractionUserPromptV1,
  classifyMemorySavePolicyV1,
  compareMemoryTextsV1,
  containsNeverSaveContentV1,
  explicitRememberTextV1,
  findMemorySourceMessageV1,
  isMemoryFactUsedInReplyV1,
  isThrowawayMemoryTextV1,
  memoryFactFingerprintV1,
  selectFactsForExtractionV1,
  formatShortMemoryUsedLabelV1,
  parseMemoryExtractionResponseV1,
  resolveTemporalExpiryV1,
  type MemoryExtractionActionV1,
  type MemoryExtractionExistingFactV1,
  type MemoryExtractionOperationV1,
  type MemoryExtractionPromptInputV1,
  type MemoryExtractionScopeHintV1,
  type MemoryLabelRecordInputV1,
  type MemorySavePolicyOptionsV1,
  type MemorySavePolicyResultV1,
  type MemoryTextComparisonV1,
  type MemorySavePolicyV1,
  type MemoryTemporalResolutionV1,
} from "./extraction-policy.js";

export interface OwnerProfileCard {
  readonly records: readonly MemoryRecord[];
  readonly summary: string;
}

export interface MemoryUndoResult {
  readonly deleted: MemoryRecord;
  readonly restored: readonly MemoryRecord[];
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const RRF_K = 60;
const MEMORY_DECAY_SCALE_DAYS = 90;
const DEFAULT_MIN_VECTOR_SIMILARITY = 0.15;
const SEMANTIC_DUPLICATE_THRESHOLD = 0.94;
const SEMANTIC_UPDATE_THRESHOLD = 0.9;
const SEMANTIC_CONFLICT_NEIGHBOR_LIMIT = 5;

const STOP_WORDS = new Set(
  (
    "a an and are as at be but by can could did do does for from had has have he her his how i if in into is it its " +
    "me my of on or our she so that the their them then there these they this to was we were what when where which " +
    "who why will with would you your about any just like also than too very should shall may might must not no yes " +
    "please thanks thank ok okay hi hello"
  ).split(" "),
);

/** Cosine similarity between two equal-length vectors, clamped to [-1, 1]. */
export function cosineSimilarity(
  left: MemoryEmbeddingVector,
  right: MemoryEmbeddingVector,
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
 * A complete tenant projection used only by the repository-owned encrypted
 * founder-state adapter. It deliberately contains no provider selection or
 * provider SDK state, so memory remains model independent across restarts.
 */
export interface MemoryEngineTenantState {
  readonly embeddings?: Readonly<Record<string, readonly number[]>>;
  readonly events: readonly MemoryEvent[];
  readonly records: readonly MemoryRecord[];
  readonly tenantId: string;
}

/** Canonical, model-independent memory policy and projection engine. */
export class MemoryEngine {
  readonly #embedText?: MemoryEmbedText;
  readonly #embeddings = new Map<string, readonly number[]>();
  readonly #events = new Map<string, MemoryEvent[]>();
  readonly #now: () => Date;
  readonly #records = new Map<string, MemoryRecord>();

  constructor(options: MemoryEngineOptions = {}) {
    if (options.embedText) this.#embedText = options.embedText;
    this.#now = options.now ?? (() => new Date());
  }

  remember(
    request: MemoryWriteRequest,
    options: MemoryWriteOptions = {},
  ): MemoryWriteResult {
    assertMemoryWriteRequest(request);
    this.#assertScopeWrite(request.access, request.candidate.scope);
    const recordId =
      options.recordId &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(options.recordId) &&
      !this.#records.has(options.recordId)
        ? options.recordId
        : `mem_${randomUUID()}`;
    const unsafeReason = dangerousReason(request.candidate);
    if (unsafeReason) {
      this.#appendEvent({
        actor: request.candidate.createdBy,
        contentHash: hash(request.candidate),
        reason: unsafeReason,
        recordId,
        tenantId: request.access.tenantId,
        type: "memory.rejected",
      });
      return {
        decision: "rejected",
        reason: unsafeReason,
        requiresConfirmation: false,
      };
    }

    const now = this.#now().toISOString();
    const candidateVector = normaliseMemoryEmbedding(options.candidateVector);
    const samePredicateActive = this.#activeSameSlot(
      request.access.tenantId,
      request.candidate,
    );
    const canonicalConflicts = this.#activeConflicts(
      request.access.tenantId,
      request.candidate,
    );
    const semanticNeighbors = candidateVector
      ? this.#topSemanticNeighbors(
          request.access.tenantId,
          request.candidate,
          candidateVector,
          SEMANTIC_CONFLICT_NEIGHBOR_LIMIT,
        )
      : [];

    const exactDuplicate =
      samePredicateActive.find(
        (record) =>
          stableJson(record.object) === stableJson(request.candidate.object) ||
          normaliseMemoryText(record.naturalLanguage) ===
            normaliseMemoryText(request.candidate.naturalLanguage),
      ) ??
      semanticNeighbors.find(
        (neighbor) =>
          normaliseMemoryText(neighbor.record.naturalLanguage) ===
            normaliseMemoryText(request.candidate.naturalLanguage) ||
          (neighbor.similarity >= SEMANTIC_DUPLICATE_THRESHOLD &&
            neighbor.record.category === request.candidate.category &&
            predicatePrefix(neighbor.record.predicate) ===
              predicatePrefix(request.candidate.predicate)),
      )?.record;

    if (exactDuplicate) {
      return {
        decision: "committed",
        reason: "An equivalent active memory already exists.",
        reconciliationAction: "NOOP",
        record: exactDuplicate,
        requiresConfirmation: false,
      };
    }

    const explicitSuperseded = (options.supersedeIds ?? [])
      .map((id) => this.#records.get(id))
      .filter(
        (record): record is MemoryRecord =>
          record !== undefined &&
          record.tenantId === request.access.tenantId &&
          record.status === "active" &&
          sameScope(record.scope, request.candidate.scope),
      );

    // Combine canonical predicate conflicts with explicit supersede targets.
    const conflictMap = new Map<string, MemoryRecord>();
    for (const conflict of canonicalConflicts) {
      conflictMap.set(conflict.id, conflict);
    }
    for (const conflict of explicitSuperseded) {
      conflictMap.set(conflict.id, conflict);
    }
    const conflicts = [...conflictMap.values()];

    const requiresConfirmation = confirmationRequired(request);
    const lowerTrustConflict = conflicts.some(
      (record) => trustScore(request.candidate) < trustScore(record),
    );
    const canCommit = !requiresConfirmation && !lowerTrustConflict;

    // Semantic in-place UPDATE: if no canonical slot conflict exists, check if
    // the closest semantic neighbor is a direct refinement of the same statement.
    if (canCommit && conflicts.length === 0) {
      const refinement = semanticNeighbors.find(
        (neighbor) =>
          neighbor.similarity >= SEMANTIC_UPDATE_THRESHOLD &&
          neighbor.record.category === request.candidate.category &&
          neighbor.record.predicate === request.candidate.predicate &&
          trustScore(request.candidate) >= trustScore(neighbor.record),
      );
      if (refinement) {
        const updatedRecord = this.#updateInPlace(
          refinement.record,
          {
            naturalLanguage: request.candidate.naturalLanguage,
            object: request.candidate.object,
            ...(request.candidate.pinned !== undefined
              ? { pinned: request.candidate.pinned }
              : {}),
          },
          request.candidate.createdBy,
          "Refined existing memory during reconciliation.",
        );
        if (candidateVector) {
          this.#embeddings.set(updatedRecord.id, candidateVector);
        }
        return {
          decision: "committed",
          reason: "Existing memory updated in place.",
          reconciliationAction: "UPDATE",
          record: updatedRecord,
          requiresConfirmation: false,
        };
      }
    }

    const status: MemoryStatus =
      conflicts.length > 0 && !canCommit
        ? "disputed"
        : canCommit
          ? "active"
          : "candidate";
    const record: MemoryRecord = {
      ...request.candidate,
      confirmedByUser:
        request.mode === "explicit_remember" && !requiresConfirmation,
      createdAt: now,
      id: recordId,
      ...(request.candidate.pinned === true ? { pinned: true } : {}),
      policyVersion: MEMORY_POLICY_VERSION,
      status,
      supersedes: [],
      tenantId: request.access.tenantId,
      updatedAt: now,
      validFrom: request.candidate.validFrom ?? request.candidate.observedAt,
      version: 1,
    };
    this.#records.set(record.id, record);
    if (candidateVector) {
      this.#embeddings.set(record.id, candidateVector);
    }
    this.#appendEvent({
      actor: record.createdBy,
      afterStatus: status,
      contentHash: hash(record),
      reason:
        status === "active"
          ? "Explicit memory passed scope and write policy."
          : status === "disputed"
            ? "Lower-trust evidence conflicts with an active memory."
            : "Memory requires review before it can influence future work.",
      recordId: record.id,
      tenantId: record.tenantId,
      type:
        status === "active"
          ? "memory.committed"
          : status === "disputed"
            ? "memory.disputed"
            : "memory.candidate_created",
    });

    const supersededIds: string[] = [];
    if (canCommit && conflicts.length > 0) {
      this.#supersede(conflicts, record, record.validFrom ?? now);
      supersededIds.push(...conflicts.map((conflict) => conflict.id));
    }
    const reconciliationAction: MemoryReconciliationAction =
      supersededIds.length > 0 ? "SUPERSEDE" : "ADD";
    return {
      decision:
        status === "active"
          ? "committed"
          : status === "disputed"
            ? "disputed"
            : "candidate",
      reason:
        status === "active"
          ? supersededIds.length > 0
            ? "Memory committed and superseded previous value."
            : "Memory committed."
          : status === "disputed"
            ? "Conflicting memory requires confirmation."
            : "Memory requires confirmation.",
      reconciliationAction,
      record: this.#records.get(record.id),
      requiresConfirmation: status !== "active",
      ...(supersededIds.length > 0 ? { supersededIds } : {}),
    };
  }

  /** Embeds the candidate first so write reconciliation can inspect top-5 semantic neighbors. */
  async rememberSemantic(
    request: MemoryWriteRequest,
    options: MemoryWriteOptions & { readonly embedText?: MemoryEmbedText } = {},
  ): Promise<MemoryWriteResult> {
    assertMemoryWriteRequest(request);
    const candidateVector =
      options.candidateVector ??
      (await this.#safeEmbedQuery(
        `${request.candidate.subject?.label ?? ""} ${request.candidate.predicate} ${request.candidate.naturalLanguage} ${stableJson(request.candidate.object)}`,
        options.embedText,
      ));
    return this.remember(request, {
      ...options,
      ...(candidateVector ? { candidateVector } : {}),
    });
  }

  observe(observation: MemoryObservation): MemoryWriteResult {
    const text = observation.naturalLanguage.trim();
    if (!text) throw new MemoryPolicyError("Observation text is required.");
    const preference = /\b(?:i|we)\s+(?:prefer|like|want)\b/i.test(text);
    const createdBy: MemoryCreator =
      observation.evidence.sourceType === "assistant_inference"
        ? "assistant"
        : observation.evidence.sourceType === "user_statement"
          ? "user"
          : "connector";
    return this.remember({
      access: observation.access,
      candidate: {
        category: preference ? "preference" : "fact",
        confidence: preference ? 0.85 : 0.65,
        createdBy,
        naturalLanguage: text,
        object: text,
        observedAt: observation.evidence.observedAt,
        predicate: preference ? "user.preference" : "observation.fact",
        provenance: [observation.evidence],
        scope: observation.requestedScope,
        sensitivity: observation.sensitivity,
      },
      contractVersion: MEMORY_CONTRACT_VERSION,
      mode: "automatic_candidate",
    });
  }

  confirm(access: MemoryAccessContext, recordId: string): MemoryRecord {
    assertMemoryAccessContext(access);
    const record = this.#requireRecord(access, recordId);
    if (record.status !== "candidate" && record.status !== "disputed") {
      throw new MemoryPolicyError(
        "Only candidate or disputed memory can be confirmed.",
      );
    }
    const now = this.#now().toISOString();
    const conflicts = this.#activeConflicts(record.tenantId, record);
    const confirmed: MemoryRecord = {
      ...record,
      confirmedByUser: true,
      status: "active",
      supersedes: conflicts.map((conflict) => conflict.id),
      updatedAt: now,
      validFrom: record.validFrom ?? record.observedAt,
      version: record.version + 1,
    };
    this.#records.set(record.id, confirmed);
    this.#appendEvent({
      actor: "user",
      afterStatus: "active",
      beforeStatus: record.status,
      contentHash: hash(confirmed),
      reason: "User confirmed the exact memory candidate.",
      recordId: record.id,
      tenantId: record.tenantId,
      type: "memory.confirmed",
    });
    this.#supersede(conflicts, confirmed, now);
    return confirmed;
  }

  /**
   * True in-place edit: preserves predicate, provenance, pin state, creation
   * timestamp, and cryptographic audit history while updating text/scope/pin.
   */
  edit(access: MemoryAccessContext, input: MemoryEditInput): MemoryRecord {
    assertMemoryAccessContext(access);
    const record = this.#requireRecord(access, input.recordId);
    if (record.status === "deleted") {
      throw new MemoryPolicyError("Deleted memory cannot be edited.");
    }
    const text = input.naturalLanguage.trim();
    if (!text || text.length > 4_000) {
      throw new MemoryPolicyError(
        "Memory text must contain between 1 and 4,000 characters.",
      );
    }
    if (input.scope) {
      this.#assertScopeWrite(access, input.scope);
    }
    const nextCandidate: MemoryCandidateInput = {
      ...record,
      ...(input.category ? { category: input.category } : {}),
      naturalLanguage: text,
      object: input.object ?? text,
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    };
    const unsafeReason = dangerousReason(nextCandidate);
    if (unsafeReason) {
      throw new MemoryPolicyError(unsafeReason);
    }
    const updated = this.#updateInPlace(
      record,
      {
        ...(input.category ? { category: input.category } : {}),
        ...(input.expiresAt !== undefined
          ? { expiresAt: input.expiresAt }
          : {}),
        naturalLanguage: text,
        object: input.object ?? text,
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        ...(input.projectId !== undefined
          ? { projectId: input.projectId }
          : {}),
        ...(input.scope ? { scope: input.scope } : {}),
      },
      "user",
      input.reason ?? "User edited memory in place.",
    );
    // Invalidate stale embedding so the edited text is re-embedded.
    this.#embeddings.delete(record.id);
    return updated;
  }

  /** Sets or clears pinned status; pinned memories are immune to recency decay. */
  setPinned(
    access: MemoryAccessContext,
    recordId: string,
    pinned: boolean,
  ): MemoryRecord {
    assertMemoryAccessContext(access);
    if (typeof pinned !== "boolean") {
      throw new MemoryPolicyError("Pinned value must be a boolean.");
    }
    const record = this.#requireRecord(access, recordId);
    if (record.status === "deleted") {
      throw new MemoryPolicyError("Deleted memory cannot be pinned.");
    }
    if ((record.pinned === true) === pinned) return record;
    const now = this.#now().toISOString();
    const base: Record<string, unknown> = { ...record };
    delete base["pinned"];
    const updated: MemoryRecord = {
      ...(base as Omit<MemoryRecord, "pinned">),
      ...(pinned ? { pinned: true } : {}),
      updatedAt: now,
      version: record.version + 1,
    };
    this.#records.set(record.id, updated);
    this.#appendEvent({
      actor: "user",
      afterStatus: updated.status,
      beforeStatus: record.status,
      contentHash: hash(updated),
      reason: pinned ? "User pinned memory." : "User unpinned memory.",
      recordId: record.id,
      tenantId: record.tenantId,
      type: "memory.pinned",
    });
    return updated;
  }

  /**
   * Resolves a conflict by either keeping all competing records active (with
   * distinct predicate keys so they never re-collide) or keeping one record
   * active and superseding all competing records with bi-temporal `validTo = now`.
   */
  resolveConflict(
    access: MemoryAccessContext,
    input: MemoryResolveConflictInput,
  ): MemoryRecord {
    assertMemoryAccessContext(access);
    if (input.keepAllRecordIds && input.keepAllRecordIds.length > 0) {
      const kept = this.keepAllConflicts(access, input.keepAllRecordIds);
      return kept[0]!;
    }
    if (!input.keepRecordId) {
      throw new MemoryPolicyError(
        "Conflict resolution requires keepRecordId or keepAllRecordIds.",
      );
    }
    const keep = this.#requireRecord(access, input.keepRecordId);
    if (keep.status === "deleted") {
      throw new MemoryPolicyError("Deleted memory cannot be kept.");
    }
    const now = this.#now().toISOString();
    const toSupersede: MemoryRecord[] = [];
    for (const id of input.supersedeRecordIds ?? []) {
      if (id === keep.id) continue;
      const target = this.#requireRecord(access, id);
      if (
        target.status === "active" ||
        target.status === "disputed" ||
        target.status === "candidate"
      ) {
        toSupersede.push(target);
      }
    }
    let keptRecord = keep;
    if (keep.status !== "active") {
      keptRecord = {
        ...keep,
        confirmedByUser: true,
        status: "active",
        supersedes: [
          ...new Set([
            ...keep.supersedes,
            ...toSupersede.map((entry) => entry.id),
          ]),
        ],
        updatedAt: now,
        validFrom: keep.validFrom ?? keep.observedAt,
        version: keep.version + 1,
      };
      this.#records.set(keptRecord.id, keptRecord);
      this.#appendEvent({
        actor: "user",
        afterStatus: "active",
        beforeStatus: keep.status,
        contentHash: hash(keptRecord),
        reason: "User resolved memory conflict by keeping this record.",
        recordId: keptRecord.id,
        tenantId: keptRecord.tenantId,
        type: "memory.confirmed",
      });
    } else if (toSupersede.length > 0) {
      keptRecord = {
        ...keep,
        supersedes: [
          ...new Set([
            ...keep.supersedes,
            ...toSupersede.map((entry) => entry.id),
          ]),
        ],
        updatedAt: now,
        version: keep.version + 1,
      };
      this.#records.set(keptRecord.id, keptRecord);
    }
    this.#supersede(toSupersede, keptRecord, now);
    return this.#records.get(keptRecord.id) ?? keptRecord;
  }

  /**
   * Resolves a conflict group by keeping every specified record active and
   * separating colliding predicate keys so they never re-flag as conflicts.
   */
  keepAllConflicts(
    access: MemoryAccessContext,
    recordIds: readonly string[],
  ): readonly MemoryRecord[] {
    assertMemoryAccessContext(access);
    const uniqueIds = [...new Set(recordIds)];
    if (uniqueIds.length === 0) {
      throw new MemoryPolicyError("At least one memory record ID is required.");
    }
    const records = uniqueIds.map((id) => {
      const record = this.#requireRecord(access, id);
      if (record.status === "deleted") {
        throw new MemoryPolicyError("Deleted memory cannot be kept.");
      }
      return record;
    });
    const now = this.#now().toISOString();
    const seenKeys = new Set<string>();
    const kept: MemoryRecord[] = [];
    for (const record of records) {
      const key = conflictKey(record);
      let nextPredicate = record.predicate;
      if (seenKeys.has(key)) {
        const suffix = createHash("sha256")
          .update(record.id, "utf8")
          .digest("hex")
          .slice(0, 8);
        nextPredicate = `${record.predicate}.kept_${suffix}`;
      }
      const updated: MemoryRecord = {
        ...record,
        confirmedByUser: true,
        predicate: nextPredicate,
        status: "active",
        updatedAt: now,
        validFrom: record.validFrom ?? record.observedAt,
        version: record.version + 1,
      };
      seenKeys.add(conflictKey(updated));
      this.#records.set(updated.id, updated);
      this.#appendEvent({
        actor: "user",
        afterStatus: "active",
        beforeStatus: record.status,
        contentHash: hash(updated),
        reason: "User resolved memory conflict by keeping all records.",
        recordId: updated.id,
        tenantId: updated.tenantId,
        type: "memory.confirmed",
      });
      kept.push(updated);
    }
    return kept;
  }

  /** Groups disputed records with any active records sharing the same canonical key. */
  listConflicts(access: MemoryAccessContext): readonly MemoryConflictGroup[] {
    assertMemoryAccessContext(access);
    const accessible = [...this.#records.values()].filter(
      (record) =>
        record.tenantId === access.tenantId &&
        this.#canAccess(access, record.scope) &&
        (record.status === "active" || record.status === "disputed"),
    );
    const byKey = new Map<string, MemoryRecord[]>();
    for (const record of accessible) {
      const key = conflictKey(record);
      const bucket = byKey.get(key) ?? [];
      bucket.push(record);
      byKey.set(key, bucket);
    }
    const groups: MemoryConflictGroup[] = [];
    for (const [key, records] of byKey.entries()) {
      const hasDisputed = records.some(
        (record) => record.status === "disputed",
      );
      const activeRecords = records.filter(
        (record) => record.status === "active",
      );
      const predicate = records[0]?.predicate ?? "";
      if (!hasDisputed) {
        if (activeRecords.length <= 1) continue;
        if (isMultiValuedPredicate(predicate)) continue;
        if (allRecordsComplementary(predicate, activeRecords)) continue;
      }
      groups.push({
        key,
        records: [...records].sort((left, right) =>
          right.updatedAt.localeCompare(left.updatedAt),
        ),
      });
    }
    return groups.sort((left, right) => left.key.localeCompare(right.key));
  }

  /**
   * Tier 1 — Synthesizes a compact (~350-450 token) Core Owner Profile Card
   * from pinned and high-confidence `user_private` core personal, household,
   * location, and preference facts.
   */
  synthesizeOwnerProfile(
    access: MemoryAccessContext,
    asOf: string,
    maxCharacters = 1_800,
  ): OwnerProfileCard | undefined {
    assertMemoryAccessContext(access);
    this.#expireDue(access.tenantId, asOf);
    const candidates = [...this.#records.values()].filter(
      (record) =>
        record.tenantId === access.tenantId &&
        record.scope.type === "user_private" &&
        this.#canAccess(access, record.scope) &&
        SENSITIVITY_ORDER[record.sensitivity] <= SENSITIVITY_ORDER.internal &&
        record.provenance.every(
          (evidence) => evidence.permissionStatus !== "revoked",
        ) &&
        retrievable(record, asOf) &&
        (record.pinned === true ||
          ((isCoreProfilePredicate(record.predicate) ||
            isNaturalLanguageCoreProfileRecord(record.naturalLanguage)) &&
            record.confidence >= 0.75)),
    );
    if (candidates.length === 0) return undefined;

    const ordered = [...candidates].sort((left, right) => {
      const pinDiff =
        Number(right.pinned === true) - Number(left.pinned === true);
      if (pinDiff !== 0) return pinDiff;
      const tierDiff =
        profilePriority(left.predicate, left.naturalLanguage) -
        profilePriority(right.predicate, right.naturalLanguage);
      if (tierDiff !== 0) return tierDiff;
      if (right.confidence !== left.confidence) {
        return right.confidence - left.confidence;
      }
      return (
        right.updatedAt.localeCompare(left.updatedAt) ||
        left.id.localeCompare(right.id)
      );
    });

    const header =
      "Core Owner Profile (remembered facts about the person you are helping, not about you):";
    const lines: string[] = [header];
    const selected: MemoryRecord[] = [];
    let usedChars = header.length;

    for (const record of ordered) {
      const prefix = record.pinned === true ? "- [Pinned] " : "- ";
      const text = record.naturalLanguage.replace(/\s+/gu, " ").trim();
      const line = `${prefix}${text}`;
      if (selected.length > 0 && usedChars + 1 + line.length > maxCharacters) {
        break;
      }
      lines.push(line);
      selected.push(record);
      usedChars += 1 + line.length;
      if (selected.length >= 18) break;
    }

    return selected.length > 0
      ? { records: selected, summary: lines.join("\n") }
      : undefined;
  }

  /** Number of non-deleted records in `tenantId` that currently have cached embeddings. */
  embeddingCount(tenantId: string): number {
    let count = 0;
    for (const record of this.#records.values()) {
      if (
        record.tenantId === tenantId &&
        record.status !== "deleted" &&
        this.#embeddings.has(record.id)
      ) {
        count += 1;
      }
    }
    return count;
  }

  /** Content hash for a record's index text, used to key persisted vector caches. */
  recordContentHash(recordId: string): string | undefined {
    const record = this.#records.get(recordId);
    if (!record || record.status === "deleted") return undefined;
    return createHash("sha256")
      .update(recordIndexText(record), "utf8")
      .digest("hex");
  }

  /** Returns all active/candidate/disputed records in `tenantId` for cache syncing. */
  indexableRecords(tenantId: string): readonly MemoryRecord[] {
    return [...this.#records.values()].filter(
      (record) =>
        record.tenantId === tenantId &&
        (record.status === "active" ||
          record.status === "candidate" ||
          record.status === "disputed"),
    );
  }

  forget(
    access: MemoryAccessContext,
    recordId: string,
    reason = "User requested deletion.",
  ): MemoryRecord {
    assertMemoryAccessContext(access);
    const record = this.#requireRecord(access, recordId);
    if (record.status === "deleted") return record;
    return this.#transition(
      record,
      "deleted",
      "memory.deleted",
      "user",
      reason,
    );
  }

  /**
   * Rolls back a committed memory: marks `recordId` deleted and restores any
   * record listed in `record.supersedes` back to active (clearing supersededBy
   * and validTo) when it was superseded by this record. Appends signed audit
   * events so `verifyEventChain()` remains valid.
   */
  undoCommit(
    access: MemoryAccessContext,
    recordId: string,
    reason = "User undid saved memory.",
  ): MemoryUndoResult {
    assertMemoryAccessContext(access);
    const record = this.#requireRecord(access, recordId);
    if (record.status === "deleted") {
      return { deleted: record, restored: [] };
    }
    const deleted = this.#transition(
      record,
      "deleted",
      "memory.deleted",
      "user",
      reason,
    );
    const restored: MemoryRecord[] = [];
    for (const supersededId of record.supersedes) {
      const target = this.#records.get(supersededId);
      if (
        !target ||
        target.tenantId !== access.tenantId ||
        !this.#canAccess(access, target.scope) ||
        target.status !== "superseded" ||
        (target.supersededBy !== undefined && target.supersededBy !== record.id)
      ) {
        continue;
      }
      const {
        supersededBy: _supersededBy,
        validTo: _validTo,
        ...base
      } = target;
      void _supersededBy;
      void _validTo;
      const updated: MemoryRecord = {
        ...base,
        status: "active",
        updatedAt: this.#now().toISOString(),
        version: target.version + 1,
      };
      this.#records.set(updated.id, updated);
      this.#appendEvent({
        actor: "user",
        afterStatus: "active",
        beforeStatus: target.status,
        contentHash: hash(updated),
        reason: `Restored after undoing ${record.id}.`,
        recordId: updated.id,
        tenantId: updated.tenantId,
        type: "memory.restored",
      });
      restored.push(updated);
    }
    return { deleted, restored };
  }

  /** Brings back a removed or replaced memory when the owner undoes that change. */
  restoreForgotten(
    access: MemoryAccessContext,
    recordId: string,
  ): MemoryRecord {
    assertMemoryAccessContext(access);
    const record = this.#requireRecord(access, recordId);
    if (record.status !== "deleted" && record.status !== "superseded") {
      return record;
    }
    const { supersededBy: _supersededBy, validTo: _validTo, ...base } = record;
    void _supersededBy;
    return this.#transition(
      // A replaced fact was closed off when it was replaced; open it again.
      record.status === "superseded" || !_validTo
        ? base
        : { ...base, validTo: _validTo },
      "active",
      "memory.restored",
      "user",
      "Owner undid the removal.",
    );
  }

  revokeSource(
    access: MemoryAccessContext,
    sourceId: string,
  ): readonly MemoryRecord[] {
    assertMemoryAccessContext(access);
    const changed: MemoryRecord[] = [];
    for (const record of this.#records.values()) {
      if (
        record.tenantId === access.tenantId &&
        this.#canAccess(access, record.scope) &&
        record.status !== "deleted" &&
        record.provenance.some((evidence) => evidence.sourceId === sourceId)
      ) {
        changed.push(
          this.#transition(
            record,
            "deleted",
            "memory.deleted",
            "connector",
            "Source permission was revoked.",
          ),
        );
      }
    }
    return changed;
  }

  setEmbedding(recordId: string, vector: MemoryEmbeddingVector): void {
    const record = this.#records.get(recordId);
    if (!record || record.status === "deleted") {
      throw new MemoryPolicyError("Memory record is not available.");
    }
    const normalised = normaliseMemoryEmbedding(vector);
    if (!normalised) {
      throw new MemoryPolicyError(
        "Memory embedding must be a non-empty finite numeric vector.",
      );
    }
    this.#embeddings.set(recordId, normalised);
  }

  getEmbedding(recordId: string): readonly number[] | undefined {
    const vector = this.#embeddings.get(recordId);
    return vector ? [...vector] : undefined;
  }

  async indexEmbeddings(
    options: MemoryIndexEmbeddingsOptions = {},
  ): Promise<number> {
    const embedText = options.embedText ?? this.#embedText;
    if (!embedText) return 0;
    if (options.access) assertMemoryAccessContext(options.access);
    const idFilter = options.recordIds ? new Set(options.recordIds) : undefined;
    let indexed = 0;
    for (const record of this.#records.values()) {
      if (idFilter && !idFilter.has(record.id)) continue;
      if (
        options.access &&
        (record.tenantId !== options.access.tenantId ||
          !this.#canAccess(options.access, record.scope))
      ) {
        continue;
      }
      if (
        record.status !== "active" &&
        record.status !== "candidate" &&
        record.status !== "disputed"
      ) {
        continue;
      }
      if (!options.force && this.#embeddings.has(record.id)) continue;
      const vector = await embedText(recordIndexText(record));
      const normalised = normaliseMemoryEmbedding(vector);
      if (!normalised) continue;
      this.#embeddings.set(record.id, normalised);
      indexed += 1;
    }
    return indexed;
  }

  search(
    query: MemoryQuery,
    options?: MemoryRetrievalOptions,
  ): readonly MemoryRetrievalResult[] {
    assertMemoryQuery(query);
    this.#expireDue(query.access.tenantId, query.asOf);
    const ranked = this.#rank(query, ["active"], options);
    // Update real access timestamps and counts so recency scoring reflects actual usage.
    for (const hit of ranked) {
      const existing = this.#records.get(hit.record.id);
      if (existing && existing.status === "active") {
        this.#records.set(hit.record.id, {
          ...existing,
          accessCount: (existing.accessCount ?? 0) + 1,
          lastAccessedAt: query.asOf,
        });
      }
    }
    return ranked;
  }

  retrieve(
    query: MemoryQuery,
    options?: MemoryRetrievalOptions,
  ): readonly MemoryRetrievalResult[] {
    return this.search(query, options);
  }

  async retrieveSemantic(
    query: MemoryQuery,
    options: MemorySemanticRetrievalOptions = {},
  ): Promise<readonly MemoryRetrievalResult[]> {
    assertMemoryQuery(query);
    const queryVector =
      options.queryVector ??
      (query.query.trim() === "*"
        ? undefined
        : await this.#safeEmbedQuery(query.query, options.embedText));
    return this.search(query, {
      ...(options.minimumVectorSimilarity === undefined
        ? {}
        : { minimumVectorSimilarity: options.minimumVectorSimilarity }),
      ...(queryVector ? { queryVector } : {}),
    });
  }

  contextPackage(
    query: MemoryQuery,
    options?: MemoryRetrievalOptions,
  ): MemoryContextPackage {
    assertMemoryQuery(query);
    this.#expireDue(query.access.tenantId, query.asOf);
    const ranked = this.#rank(query, ["active"], options);
    const rankedIds = new Set(ranked.map((result) => result.record.id));
    const anchors = this.#rank({ ...query, limit: 100, query: "*" }, ["active"])
      .filter(
        (result) =>
          !rankedIds.has(result.record.id) &&
          isProfileAnchorForQuery(result.record, query.query),
      )
      .slice(0, 4);
    const active = [...ranked, ...anchors].slice(0, query.limit);
    const conflicts = this.#rank(query, ["disputed"], options);
    const scopeSummary = [
      ...new Set(
        [...active, ...conflicts].map((result) =>
          scopeLabel(result.record.scope),
        ),
      ),
    ].sort();
    const packageId = `ctx_${hash({
      asOf: query.asOf,
      query: query.query,
      records: [...active, ...conflicts].map((result) => [
        result.record.id,
        result.record.version,
      ]),
      scopeSummary,
    }).slice(0, 24)}`;
    return {
      conflicts,
      contractVersion: MEMORY_CONTRACT_VERSION,
      currentFacts: active.filter((result) =>
        ["fact", "relationship"].includes(result.record.category),
      ),
      decisions: active.filter(
        (result) => result.record.category === "decision",
      ),
      generatedAt: query.asOf,
      openItems: active.filter(
        (result) => result.record.category === "open_item",
      ),
      packageId,
      preferences: active.filter(
        (result) => result.record.category === "preference",
      ),
      procedures: active.filter(
        (result) => result.record.category === "procedure",
      ),
      query: query.query,
      scopeSummary,
    };
  }

  async contextPackageSemantic(
    query: MemoryQuery,
    options: MemorySemanticRetrievalOptions = {},
  ): Promise<MemoryContextPackage> {
    assertMemoryQuery(query);
    const queryVector =
      options.queryVector ??
      (query.query.trim() === "*"
        ? undefined
        : await this.#safeEmbedQuery(query.query, options.embedText));
    return this.contextPackage(query, {
      ...(options.minimumVectorSimilarity === undefined
        ? {}
        : { minimumVectorSimilarity: options.minimumVectorSimilarity }),
      ...(queryVector ? { queryVector } : {}),
    });
  }

  whyUsed(access: MemoryAccessContext, recordId: string, asOf: string): string {
    assertMemoryAccessContext(access);
    const record = this.#requireRecord(access, recordId);
    if (!retrievable(record, asOf)) {
      throw new MemoryPolicyError(
        "Memory is not active at the requested time.",
      );
    }
    return whyUsed(record);
  }

  history(
    access: MemoryAccessContext,
    recordId: string,
  ): readonly MemoryEvent[] {
    assertMemoryAccessContext(access);
    const record = this.#requireRecord(access, recordId);
    return (this.#events.get(record.tenantId) ?? []).filter(
      (event) => event.recordId === recordId,
    );
  }

  quality(access: MemoryAccessContext): MemoryQualitySummary {
    assertMemoryAccessContext(access);
    const records = [...this.#records.values()].filter(
      (record) =>
        record.tenantId === access.tenantId &&
        this.#canAccess(access, record.scope),
    );
    const active = records.filter((record) => record.status === "active");
    return {
      active: active.length,
      averageConfidence:
        active.length === 0
          ? 0
          : active.reduce((total, record) => total + record.confidence, 0) /
            active.length,
      candidates: records.filter((record) => record.status === "candidate")
        .length,
      conflicts: records.filter((record) => record.status === "disputed")
        .length,
      deletedOrExpired: records.filter((record) =>
        ["deleted", "expired"].includes(record.status),
      ).length,
      eventChainValid: this.verifyEventChain(access.tenantId),
    };
  }

  verifyEventChain(tenantId: string): boolean {
    let previousHash: string | undefined;
    for (const event of this.#events.get(tenantId) ?? []) {
      const { eventHash, ...payload } = event;
      if (event.previousHash !== previousHash || hash(payload) !== eventHash) {
        return false;
      }
      previousHash = eventHash;
    }
    return true;
  }

  /** Export the canonical tenant projection for encrypted local persistence. */
  exportTenantState(tenantId: string): MemoryEngineTenantState {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(tenantId)) {
      throw new MemoryPolicyError("Tenant identifier is invalid.");
    }
    const records = [...this.#records.values()].filter(
      (record) => record.tenantId === tenantId,
    );
    const embeddings: Record<string, readonly number[]> = {};
    for (const record of records) {
      const vector = this.#embeddings.get(record.id);
      if (vector && record.status !== "deleted") {
        embeddings[record.id] = [...vector];
      }
    }
    return {
      ...(Object.keys(embeddings).length > 0 ? { embeddings } : {}),
      events: [...(this.#events.get(tenantId) ?? [])],
      records,
      tenantId,
    };
  }

  /**
   * Restore an encrypted projection only after its tenant boundary and event
   * chain validate. Hydration is deliberately fail-closed: a damaged local
   * state row cannot be treated as partial memory.
   */
  restoreTenantState(state: MemoryEngineTenantState): void {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(state.tenantId)) {
      throw new MemoryPolicyError("Tenant identifier is invalid.");
    }
    if (
      state.records.some(
        (record) =>
          record.tenantId !== state.tenantId ||
          !record.id ||
          !Number.isSafeInteger(record.version) ||
          record.version < 1,
      ) ||
      state.events.some(
        (event) =>
          event.tenantId !== state.tenantId ||
          !event.id ||
          !Number.isSafeInteger(event.sequence) ||
          event.sequence < 1,
      )
    ) {
      throw new MemoryPolicyError("Memory state does not match its tenant.");
    }
    const recordIds = new Set(state.records.map((record) => record.id));
    if (recordIds.size !== state.records.length) {
      throw new MemoryPolicyError("Memory state contains duplicate records.");
    }
    const restoredEmbeddings = new Map<string, readonly number[]>();
    if (state.embeddings !== undefined) {
      if (
        typeof state.embeddings !== "object" ||
        state.embeddings === null ||
        Array.isArray(state.embeddings)
      ) {
        throw new MemoryPolicyError("Memory embeddings are invalid.");
      }
      for (const [recordId, vector] of Object.entries(state.embeddings)) {
        const normalised = normaliseMemoryEmbedding(vector);
        if (!recordIds.has(recordId) || !normalised) {
          throw new MemoryPolicyError("Memory embeddings are invalid.");
        }
        restoredEmbeddings.set(recordId, normalised);
      }
    }
    const events = [...state.events].sort(
      (left, right) => left.sequence - right.sequence,
    );
    if (events.some((event, index) => event.sequence !== index + 1)) {
      throw new MemoryPolicyError("Memory event sequence is invalid.");
    }
    let previousHash: string | undefined;
    for (const event of events) {
      const { eventHash, ...payload } = event;
      if (event.previousHash !== previousHash || hash(payload) !== eventHash) {
        throw new MemoryPolicyError("Memory event chain is invalid.");
      }
      previousHash = eventHash;
    }
    for (const record of state.records) {
      this.#records.set(record.id, record);
      const vector = restoredEmbeddings.get(record.id);
      if (vector && record.status !== "deleted") {
        this.#embeddings.set(record.id, vector);
      } else {
        this.#embeddings.delete(record.id);
      }
    }
    this.#events.set(state.tenantId, events);
  }

  async #safeEmbedQuery(
    query: string,
    override?: MemoryEmbedText,
  ): Promise<readonly number[] | undefined> {
    const embedText = override ?? this.#embedText;
    if (!embedText) return undefined;
    try {
      return normaliseMemoryEmbedding(await embedText(query));
    } catch {
      return undefined;
    }
  }

  #rank(
    query: MemoryQuery,
    statuses: readonly MemoryStatus[],
    options?: MemoryRetrievalOptions,
  ): MemoryRetrievalResult[] {
    const eligible = [...this.#records.values()].filter(
      (record) =>
        record.tenantId === query.access.tenantId &&
        statuses.includes(record.status) &&
        this.#canAccess(query.access, record.scope) &&
        (query.purpose !== "assistant_context" ||
          record.projectId === undefined ||
          record.projectId === query.access.projectId ||
          (query.allowCrossProjectProjectFacts === true &&
            record.scope.type === "workspace_private")) &&
        SENSITIVITY_ORDER[record.sensitivity] <=
          SENSITIVITY_ORDER[query.maxSensitivity] &&
        record.provenance.every(
          (evidence) => evidence.permissionStatus !== "revoked",
        ) &&
        (record.status === "disputed" || retrievable(record, query.asOf)),
    );
    if (eligible.length === 0) return [];

    const wildcard = query.query.trim() === "*";
    const queryTerms = wildcard ? [] : uniqueTerms(query.query);
    const queryVector = wildcard
      ? undefined
      : normaliseMemoryEmbedding(options?.queryVector);
    const minimumVectorSimilarity =
      options?.minimumVectorSimilarity ?? DEFAULT_MIN_VECTOR_SIMILARITY;

    // Build BM25 corpus statistics over eligible records.
    const docStats = eligible.map((record) => {
      const tokens = tokenizeForBm25(recordIndexText(record));
      const frequencies = new Map<string, number>();
      for (const token of tokens) {
        frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
      }
      return { frequencies, length: tokens.length, record };
    });

    const documentFrequency = new Map<string, number>();
    let totalLength = 0;
    for (const stat of docStats) {
      totalLength += stat.length;
      for (const term of stat.frequencies.keys()) {
        documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
      }
    }
    const totalDocs = docStats.length;
    const averageLength = totalDocs > 0 ? totalLength / totalDocs : 0;

    const rawCandidates = docStats.map((stat) => {
      let rawBm25 = 0;
      if (queryTerms.length > 0 && stat.length > 0 && averageLength > 0) {
        for (const term of queryTerms) {
          const frequency = stat.frequencies.get(term);
          if (!frequency) continue;
          const containing = documentFrequency.get(term) ?? 0;
          const idf = Math.log(
            1 + (totalDocs - containing + 0.5) / (containing + 0.5),
          );
          rawBm25 +=
            (idf * frequency * (BM25_K1 + 1)) /
            (frequency +
              BM25_K1 * (1 - BM25_B + (BM25_B * stat.length) / averageLength));
        }
      }

      const storedVector = this.#embeddings.get(stat.record.id);
      const vectorScore =
        queryVector &&
        storedVector &&
        storedVector.length === queryVector.length
          ? Math.max(0, cosineSimilarity(queryVector, storedVector))
          : 0;

      const exactBonus =
        stat.record.predicate.toLowerCase() === query.query.toLowerCase() ||
        stat.record.subject?.id.toLowerCase() === query.query.toLowerCase()
          ? 0.3
          : 0;

      return {
        exactBonus,
        rawBm25,
        record: stat.record,
        vectorScore,
      };
    });

    const lexicalRanked = rawCandidates
      .filter((candidate) => candidate.rawBm25 > 0)
      .sort(
        (left, right) =>
          right.rawBm25 - left.rawBm25 ||
          left.record.id.localeCompare(right.record.id),
      );
    const maxBm25 = lexicalRanked[0]?.rawBm25 ?? 0;
    const lexicalRankById = new Map<string, number>();
    lexicalRanked.forEach((candidate, index) => {
      lexicalRankById.set(candidate.record.id, index + 1);
    });

    const vectorRanked = rawCandidates
      .filter((candidate) => candidate.vectorScore >= minimumVectorSimilarity)
      .sort(
        (left, right) =>
          right.vectorScore - left.vectorScore ||
          left.record.id.localeCompare(right.record.id),
      );
    const vectorRankById = new Map<string, number>();
    vectorRanked.forEach((candidate, index) => {
      vectorRankById.set(candidate.record.id, index + 1);
    });

    const activeSignalCount =
      (lexicalRanked.length > 0 ? 1 : 0) + (vectorRanked.length > 0 ? 1 : 0);
    const maxPossibleRrf =
      activeSignalCount > 0 ? activeSignalCount / (RRF_K + 1) : 1;

    return rawCandidates
      .filter(
        (candidate) =>
          wildcard ||
          lexicalRankById.has(candidate.record.id) ||
          vectorRankById.has(candidate.record.id) ||
          candidate.exactBonus > 0,
      )
      .map((candidate) => {
        const lexicalScore = maxBm25 > 0 ? candidate.rawBm25 / maxBm25 : 0;
        const vectorScore = candidate.vectorScore;
        const lexicalRank = lexicalRankById.get(candidate.record.id);
        const vectorRank = vectorRankById.get(candidate.record.id);
        const rrf =
          (lexicalRank === undefined ? 0 : 1 / (RRF_K + lexicalRank)) +
          (vectorRank === undefined ? 0 : 1 / (RRF_K + vectorRank));
        const rrfNormalized = rrf > 0 ? rrf / maxPossibleRrf : 0;
        const signalStrength =
          activeSignalCount === 2
            ? (lexicalScore + vectorScore) / 2
            : Math.max(lexicalScore, vectorScore);
        const fusedRelevance =
          rrf > 0 ? rrfNormalized * 0.6 + signalStrength * 0.4 : 0;
        const baseScore =
          fusedRelevance * 0.7 +
          candidate.record.confidence * 0.15 +
          (trustScore(candidate.record) / 8) * 0.15 +
          candidate.exactBonus;
        const recencyFactor = memoryRecencyFactor(candidate.record, query.asOf);
        const pinBonus = candidate.record.pinned === true ? 0.12 : 0;
        const score = baseScore * recencyFactor + pinBonus;
        return {
          lexicalScore,
          record: candidate.record,
          score,
          vectorScore,
          whyUsed: whyUsed(candidate.record),
        };
      })
      .sort(
        (left, right) =>
          right.score - left.score ||
          left.record.id.localeCompare(right.record.id),
      )
      .slice(0, query.limit);
  }

  #assertScopeWrite(access: MemoryAccessContext, scope: MemoryScope): void {
    if (scope.type === "system") {
      throw new MemoryPolicyError(
        "System memory is not writable through content.",
      );
    }
    if (!this.#canAccess(access, scope)) {
      throw new MemoryPolicyError(
        "Memory scope is not available to this access context.",
      );
    }
    if (
      (scope.type === "team" || scope.type === "organisation") &&
      !access.isAdmin
    ) {
      throw new MemoryPolicyError(
        "Admin authority is required for shared policy scopes.",
      );
    }
  }

  #canAccess(access: MemoryAccessContext, scope: MemoryScope): boolean {
    switch (scope.type) {
      case "private_session":
        return (
          scope.scopeId === access.sessionId &&
          scope.ownerUserId === access.userId
        );
      case "user_private":
        return (
          scope.scopeId === access.userId && scope.ownerUserId === access.userId
        );
      case "workspace_private":
        return (
          scope.scopeId === access.workspaceId &&
          scope.ownerUserId === access.userId
        );
      case "workspace_shared":
        return scope.scopeId === access.workspaceId;
      case "team":
        return access.teamIds.includes(scope.scopeId);
      case "organisation":
        return scope.scopeId === access.tenantId;
      case "system":
        return scope.scopeId === "teyrin";
    }
  }

  #activeSameSlot(
    tenantId: string,
    candidate: Pick<
      MemoryCandidateInput,
      "predicate" | "projectId" | "scope" | "subject"
    >,
  ): MemoryRecord[] {
    return [...this.#records.values()].filter(
      (record) =>
        record.tenantId === tenantId &&
        record.status === "active" &&
        sameScope(record.scope, candidate.scope) &&
        record.projectId === candidate.projectId &&
        record.predicate === candidate.predicate &&
        record.subject?.id === candidate.subject?.id,
    );
  }

  #activeConflicts(
    tenantId: string,
    candidate: Pick<
      MemoryCandidateInput,
      | "naturalLanguage"
      | "object"
      | "predicate"
      | "projectId"
      | "scope"
      | "subject"
    >,
  ): MemoryRecord[] {
    if (isMultiValuedPredicate(candidate.predicate)) {
      return [];
    }
    const candidateKey = canonicalSubjectKey(candidate);
    const sameSlot = this.#activeSameSlot(tenantId, candidate);
    const crossPredicateMatches = candidateKey
      ? [...this.#records.values()].filter(
          (record) =>
            record.tenantId === tenantId &&
            record.status === "active" &&
            sameScope(record.scope, candidate.scope) &&
            record.projectId === candidate.projectId &&
            record.predicate !== candidate.predicate &&
            !isMultiValuedPredicate(record.predicate) &&
            canonicalSubjectKey(record) === candidateKey,
        )
      : [];
    const combined = [...sameSlot];
    const seenIds = new Set(sameSlot.map((r) => r.id));
    for (const match of crossPredicateMatches) {
      if (!seenIds.has(match.id)) {
        seenIds.add(match.id);
        combined.push(match);
      }
    }
    if (!isLocationPredicate(candidate.predicate)) {
      return combined;
    }
    const candidateLoc = extractLocationValue(
      candidate.object,
      candidate.naturalLanguage,
    );
    return combined.filter((record) => {
      const recordLoc = extractLocationValue(
        record.object,
        record.naturalLanguage,
      );
      return !areComplementaryLocations(recordLoc, candidateLoc);
    });
  }

  #topSemanticNeighbors(
    tenantId: string,
    candidate: Pick<MemoryCandidateInput, "projectId" | "scope">,
    candidateVector: readonly number[],
    limit: number,
  ): readonly { readonly record: MemoryRecord; readonly similarity: number }[] {
    const matches: { record: MemoryRecord; similarity: number }[] = [];
    for (const record of this.#records.values()) {
      if (
        record.tenantId !== tenantId ||
        record.status !== "active" ||
        !sameScope(record.scope, candidate.scope) ||
        record.projectId !== candidate.projectId
      ) {
        continue;
      }
      const stored = this.#embeddings.get(record.id);
      if (!stored || stored.length !== candidateVector.length) continue;
      const similarity = cosineSimilarity(candidateVector, stored);
      if (similarity > 0) {
        matches.push({ record, similarity });
      }
    }
    return matches
      .sort(
        (left, right) =>
          right.similarity - left.similarity ||
          left.record.id.localeCompare(right.record.id),
      )
      .slice(0, limit);
  }

  #updateInPlace(
    record: MemoryRecord,
    patch: {
      readonly category?: MemoryCategory;
      readonly expiresAt?: string | null;
      readonly naturalLanguage: string;
      readonly object: JsonValue;
      readonly pinned?: boolean;
      readonly projectId?: string;
      readonly scope?: MemoryScope;
    },
    actor: MemoryCreator,
    reason: string,
  ): MemoryRecord {
    const now = this.#now().toISOString();
    const {
      expiresAt: existingExpiresAt,
      pinned: existingPinned,
      projectId: existingProjectId,
      validTo: existingValidTo,
      ...rest
    } = record;
    const dates =
      patch.expiresAt === undefined
        ? {
            ...(existingExpiresAt ? { expiresAt: existingExpiresAt } : {}),
            ...(existingValidTo ? { validTo: existingValidTo } : {}),
          }
        : patch.expiresAt === null
          ? {}
          : { expiresAt: patch.expiresAt, validTo: patch.expiresAt };
    const nextPinned =
      patch.pinned !== undefined ? patch.pinned : existingPinned;
    const nextProjectId =
      patch.projectId !== undefined ? patch.projectId : existingProjectId;
    const updated: MemoryRecord = {
      ...rest,
      ...dates,
      ...(patch.category ? { category: patch.category } : {}),
      naturalLanguage: patch.naturalLanguage,
      object: patch.object,
      ...(nextPinned === true ? { pinned: true } : {}),
      ...(nextProjectId !== undefined ? { projectId: nextProjectId } : {}),
      ...(patch.scope ? { scope: patch.scope } : {}),
      updatedAt: now,
      version: record.version + 1,
    };
    this.#records.set(record.id, updated);
    this.#appendEvent({
      actor,
      afterStatus: updated.status,
      beforeStatus: record.status,
      contentHash: hash(updated),
      reason,
      recordId: record.id,
      tenantId: record.tenantId,
      type: "memory.updated",
    });
    return updated;
  }

  #requireRecord(access: MemoryAccessContext, recordId: string): MemoryRecord {
    const record = this.#records.get(recordId);
    if (
      !record ||
      record.tenantId !== access.tenantId ||
      !this.#canAccess(access, record.scope)
    ) {
      throw new MemoryPolicyError("Memory is not available in this scope.");
    }
    return record;
  }

  #supersede(
    conflicts: readonly MemoryRecord[],
    replacement: MemoryRecord,
    validToIso?: string,
  ): void {
    const closedAt = validToIso ?? this.#now().toISOString();
    for (const conflict of conflicts) {
      this.#transition(
        {
          ...conflict,
          supersededBy: replacement.id,
          validTo: conflict.validTo ?? closedAt,
        },
        "superseded",
        "memory.superseded",
        replacement.createdBy,
        `Superseded by ${replacement.id}.`,
      );
    }
    if (conflicts.length && replacement.supersedes.length === 0) {
      this.#records.set(replacement.id, {
        ...replacement,
        supersedes: conflicts.map((conflict) => conflict.id),
      });
    }
  }

  #expireDue(tenantId: string, asOf: string): void {
    const instant = Date.parse(asOf);
    for (const record of this.#records.values()) {
      if (
        record.tenantId === tenantId &&
        record.status === "active" &&
        ((record.expiresAt && Date.parse(record.expiresAt) <= instant) ||
          (record.validTo && Date.parse(record.validTo) < instant))
      ) {
        this.#transition(
          record,
          "expired",
          "memory.expired",
          "assistant",
          "Memory temporal validity ended.",
        );
      }
    }
  }

  #transition(
    record: MemoryRecord,
    status: MemoryStatus,
    type: MemoryEventType,
    actor: MemoryCreator,
    reason: string,
  ): MemoryRecord {
    const updated: MemoryRecord = {
      ...record,
      status,
      updatedAt: this.#now().toISOString(),
      version: record.version + 1,
    };
    this.#records.set(record.id, updated);
    if (status === "deleted") this.#embeddings.delete(record.id);
    this.#appendEvent({
      actor,
      afterStatus: status,
      beforeStatus: record.status,
      contentHash: hash(updated),
      reason,
      recordId: record.id,
      tenantId: record.tenantId,
      type,
    });
    return updated;
  }

  #appendEvent(input: {
    actor: MemoryCreator;
    afterStatus?: MemoryStatus;
    beforeStatus?: MemoryStatus;
    contentHash: string;
    reason: string;
    recordId: string;
    tenantId: string;
    type: MemoryEventType;
  }): MemoryEvent {
    const events = this.#events.get(input.tenantId) ?? [];
    const previousHash = events.at(-1)?.eventHash;
    const payload = {
      ...input,
      contractVersion: MEMORY_CONTRACT_VERSION,
      id: `mev_${randomUUID()}`,
      occurredAt: this.#now().toISOString(),
      policyVersion: MEMORY_POLICY_VERSION,
      ...(previousHash ? { previousHash } : {}),
      sequence: events.length + 1,
    };
    const event: MemoryEvent = { ...payload, eventHash: hash(payload) };
    events.push(event);
    this.#events.set(input.tenantId, events);
    return event;
  }
}

function confirmationRequired(request: MemoryWriteRequest): boolean {
  const { candidate } = request;
  if (request.mode === "automatic_candidate") return true;
  if (
    candidate.sensitivity === "confidential" ||
    candidate.sensitivity === "restricted"
  ) {
    return true;
  }
  if (
    ["workspace_shared", "team", "organisation"].includes(candidate.scope.type)
  ) {
    return true;
  }
  if (["relationship", "procedure"].includes(candidate.category)) return true;
  return candidate.provenance.some((evidence) =>
    ["assistant_inference", "untrusted_content"].includes(evidence.trust),
  );
}

function dangerousReason(candidate: MemoryCandidateInput): string | undefined {
  const text = `${candidate.naturalLanguage} ${stableJson(candidate.object)}`;
  if (DANGEROUS_MEMORY_PATTERNS.some((pattern) => pattern.test(text))) {
    return "Memory rejected by the credential/instruction poisoning policy.";
  }
  return undefined;
}

function retrievable(record: MemoryRecord, asOf: string): boolean {
  if (record.status !== "active") return false;
  const instant = Date.parse(asOf);
  return (
    (!record.validFrom || Date.parse(record.validFrom) <= instant) &&
    (!record.validTo || Date.parse(record.validTo) >= instant) &&
    (!record.expiresAt || Date.parse(record.expiresAt) > instant)
  );
}

function whyUsed(record: MemoryRecord): string {
  const evidence = record.provenance[0];
  const projectSuffix = record.projectId
    ? ` Project: ${record.projectId}.`
    : "";
  return `Used because ${evidence?.sourceType.replaceAll("_", " ") ?? "evidence"} was recorded on ${record.observedAt.slice(0, 10)}. Scope: ${scopeLabel(record.scope)}.${projectSuffix} Confidence: ${Math.round(record.confidence * 100)}%.`;
}

function scopeLabel(scope: MemoryScope): string {
  return `${scope.type}:${scope.scopeId}`;
}

function trustScore(
  record: Pick<MemoryCandidateInput, "provenance"> & {
    readonly confirmedByUser?: boolean;
  },
): number {
  const evidenceScore = Math.max(
    ...record.provenance.map((evidence) => TRUST_ORDER[evidence.trust]),
  );
  return record.confirmedByUser
    ? Math.max(evidenceScore, TRUST_ORDER.user_confirmed)
    : evidenceScore;
}

function sameScope(left: MemoryScope, right: MemoryScope): boolean {
  return (
    left.type === right.type &&
    left.scopeId === right.scopeId &&
    left.ownerUserId === right.ownerUserId
  );
}

function isProfileAnchorForQuery(record: MemoryRecord, query: string): boolean {
  if (record.scope.type !== "user_private") return false;
  const predicate = record.predicate.toLowerCase();
  if (
    [
      "user.preference.communication",
      "user.preference.format",
      "user.preference.language",
      "user.preference.timezone",
      "user.preference.tone",
      "user.preference.verbosity",
    ].some(
      (prefix) => predicate === prefix || predicate.startsWith(`${prefix}.`),
    )
  )
    return true;
  const broadProfileQuery =
    /\b(?:what do you know about me|tell me about myself|summari[sz]e (?:what you know about )?me|who am i)\b/iu.test(
      query,
    );
  const identityQuery =
    broadProfileQuery ||
    /\b(?:(?:what(?:'s| is)|do you know) my name|who am i)\b/iu.test(query);
  if (identityQuery && predicate.startsWith("user.identity.")) return true;
  const ageQuery =
    broadProfileQuery ||
    /\b(?:how old am i|what(?:'s| is) my age|my age|someone my age|age[- ]appropriate)\b/iu.test(
      query,
    );
  if (ageQuery && predicate === "user.profile.age") return true;
  const locationQuery =
    broadProfileQuery ||
    /\b(?:where (?:do i live|am i based|am i from)|my (?:area|location|town|city)|near me|nearby|in my area|local(?:ly)?)\b/iu.test(
      query,
    );
  if (locationQuery && predicate === "user.profile.region") return true;
  const workContext =
    /\b(?:work|write|draft|create|prepare|plan|project|document|email|presentation|report|analyse|analyze|summarise|summarize)\b/iu.test(
      query,
    );
  return workContext && predicate.startsWith("user.profile.");
}

function recordIndexText(record: MemoryRecord): string {
  return `${record.subject?.label ?? ""} ${record.predicate} ${record.naturalLanguage} ${stableJson(record.object)}`;
}

function tokenizeForBm25(value: string): string[] {
  return (value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (token) => token.length >= 2 && !STOP_WORDS.has(token),
  );
}

function uniqueTerms(value: string): string[] {
  return [...new Set(tokenizeForBm25(value))];
}

function normaliseMemoryEmbedding(
  vector: MemoryEmbeddingVector | undefined,
): readonly number[] | undefined {
  if (!vector || vector.length === 0) return undefined;
  const values: number[] = [];
  for (let index = 0; index < vector.length; index += 1) {
    const entry = vector[index]!;
    if (typeof entry !== "number" || !Number.isFinite(entry)) return undefined;
    values.push(entry);
  }
  return values;
}

function hash(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function memoryRecencyFactor(record: MemoryRecord, asOf: string): number {
  if (record.pinned === true) return 1;
  const asOfMs = Date.parse(asOf);
  const reference =
    record.lastAccessedAt ?? record.updatedAt ?? record.observedAt;
  const referenceMs = Date.parse(reference);
  if (!Number.isFinite(asOfMs) || !Number.isFinite(referenceMs)) return 1;
  const ageDays = Math.max(0, (asOfMs - referenceMs) / 86_400_000);
  const decay = Math.exp(-ageDays / MEMORY_DECAY_SCALE_DAYS);
  const accessBoost =
    record.accessCount && record.accessCount > 0
      ? 1 + Math.min(0.25, Math.log1p(record.accessCount) * 0.08)
      : 1;
  return Math.min(1, Math.max(0.05, decay * accessBoost));
}

function normaliseMemoryText(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/u, "")
    .replace(/\s+/gu, " ");
}

function predicatePrefix(predicate: string): string {
  const parts = predicate.split(".");
  return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : predicate;
}

function conflictKey(record: MemoryRecord): string {
  return [
    record.scope.type,
    record.scope.scopeId,
    record.projectId ?? "*",
    record.subject?.id ?? "*",
    record.predicate,
  ].join("|");
}

const MULTI_VALUED_PREDICATES = new Set([
  "fact",
  "preference",
  "decision",
  "procedure",
  "relationship",
  "open_item",
  "user_fact",
  "owner_fact",
  "user_preference",
  "user_note",
  "general",
  "note",
  "context",
  "profile",
  "project",
  "work",
  "observation.fact",
  "user.preference",
  "user.context.note",
  "user.work.ongoing_goal",
]);

/**
 * Computes a normalised subject+topic key so paraphrased or hashed predicates
 * describing the same single-valued fact supersede one another cleanly.
 */
export function canonicalSubjectKey(
  candidate: Pick<MemoryCandidateInput, "predicate" | "subject">,
): string | undefined {
  const subjectId = candidate.subject?.id?.trim().toLowerCase();
  if (!subjectId) return undefined;
  const rawPred = candidate.predicate.trim().toLowerCase();
  if (!rawPred) return undefined;
  // Auto-generated unique suggestion/proposal predicates must never collapse
  // onto a shared subject key even if a caller populates subject.id.
  if (
    rawPred.startsWith("project.decision.suggested.") ||
    rawPred.startsWith("proposed.")
  ) {
    return undefined;
  }
  // Explicit allowlist of single-valued hashed-topic prefixes whose hash
  // suffixes may be ignored when collapsing paraphrased memories. Unknown
  // hashed predicates must never be collapsed together.
  const HASHED_TOPIC_PREFIX_ALLOWLIST = [
    "user.preference.",
    "owner.preference.",
    "project.preference.",
    "project.policy.",
    "user.location.",
    "user.timezone.",
  ] as const;
  const withoutHash = HASHED_TOPIC_PREFIX_ALLOWLIST.some((prefix) =>
    rawPred.startsWith(prefix),
  )
    ? rawPred.replace(/\.[0-9a-f]{16,}$/u, "")
    : rawPred;
  const tokens = withoutHash
    .split(/[._:\s-]+/u)
    .filter(
      (tok) =>
        tok.length > 0 &&
        tok !== "user" &&
        tok !== "owner" &&
        tok !== "is" &&
        tok !== "has" &&
        tok !== "the" &&
        tok !== "proposed" &&
        tok !== "founder" &&
        tok !== "memory",
    )
    .map((tok) =>
      tok === "preferred" || tok === "preference" || tok === "prefer"
        ? "pref"
        : tok === "lives" ||
            tok === "location" ||
            tok === "located" ||
            tok === "city"
          ? "location"
          : tok === "timezone" || tok === "tz"
            ? "timezone"
            : tok,
    );
  if (tokens.length === 0) return undefined;
  const canonicalTokens = [...new Set(tokens)].sort().join("_");
  return `${subjectId}::${canonicalTokens}`;
}

function isMultiValuedPredicate(predicate: string): boolean {
  const lower = predicate.trim().toLowerCase();
  if (!lower) return true;
  if (MULTI_VALUED_PREDICATES.has(lower)) return true;
  return (
    lower.startsWith("founder.memory.") ||
    lower.startsWith("user.context.") ||
    lower.startsWith("user.work.ongoing_goal")
  );
}

const LOCATION_PREDICATES = new Set([
  "user.profile.region",
  "user.profile.location",
  "location",
  "based_in",
  "lives_in",
]);

function isLocationPredicate(predicate: string): boolean {
  return LOCATION_PREDICATES.has(predicate.trim().toLowerCase());
}

const COUNTRY_LOCATIONS = new Set([
  "uk",
  "u.k.",
  "united kingdom",
  "britain",
  "great britain",
  "gb",
  "usa",
  "u.s.",
  "u.s.a.",
  "us",
  "united states",
  "united states of america",
  "america",
  "canada",
  "australia",
  "new zealand",
  "ireland",
  "republic of ireland",
  "france",
  "germany",
  "spain",
  "italy",
  "netherlands",
  "holland",
  "belgium",
  "switzerland",
  "sweden",
  "norway",
  "denmark",
  "finland",
  "poland",
  "portugal",
  "austria",
  "greece",
  "india",
  "china",
  "japan",
  "south korea",
  "singapore",
  "brazil",
  "mexico",
  "south africa",
  "europe",
  "north america",
  "asia",
]);

const SUBNATIONAL_BROAD_LOCATIONS = new Set([
  "england",
  "scotland",
  "wales",
  "northern ireland",
  "yorkshire",
  "west yorkshire",
  "north yorkshire",
  "south yorkshire",
  "east yorkshire",
  "lancashire",
  "greater manchester",
  "merseyside",
  "midlands",
  "west midlands",
  "east midlands",
  "cornwall",
  "devon",
  "kent",
  "essex",
  "surrey",
  "sussex",
  "hampshire",
  "norfolk",
  "suffolk",
  "cumbria",
  "california",
  "texas",
  "florida",
  "new york state",
  "ontario",
  "quebec",
  "british columbia",
  "new south wales",
  "victoria",
  "queensland",
]);

function extractLocationValue(
  object: JsonValue,
  naturalLanguage: string,
): string {
  const raw =
    typeof object === "string" && object.trim().length > 0
      ? object
      : naturalLanguage;
  return raw
    .trim()
    .toLowerCase()
    .replace(
      /^(?:you\s+(?:live in|are based in|moved to|relocated to|are from)|i\s+(?:live in|am based in|moved to|relocated to|am from))\s+/u,
      "",
    )
    .replace(/^the\s+/u, "")
    .replace(/[.!?,;]+$/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function locationGranularity(loc: string): "country" | "region" | "local" {
  if (loc.includes(",")) return "local";
  if (COUNTRY_LOCATIONS.has(loc)) return "country";
  if (
    SUBNATIONAL_BROAD_LOCATIONS.has(loc) ||
    /(?:shire|county|region|province|state)$/u.test(loc)
  ) {
    return "region";
  }
  return "local";
}

function areComplementaryLocations(left: string, right: string): boolean {
  if (!left || !right || left === right) return false;
  // e.g. "bristol, uk" and "uk", or "west yorkshire" and "yorkshire"
  if (
    (left.includes(right) && left.length > right.length) ||
    (right.includes(left) && right.length > left.length)
  ) {
    return true;
  }
  const leftLevel = locationGranularity(left);
  const rightLevel = locationGranularity(right);
  // Broad vs specific (country + local, country + region, region + local)
  // are complementary rather than contradictory; two local cities (e.g. Leeds
  // vs York) remain mutually exclusive.
  return leftLevel !== rightLevel;
}

function allRecordsComplementary(
  predicate: string,
  records: readonly MemoryRecord[],
): boolean {
  if (!isLocationPredicate(predicate) || records.length < 2) return false;
  for (let i = 0; i < records.length; i += 1) {
    const left = extractLocationValue(
      records[i]!.object,
      records[i]!.naturalLanguage,
    );
    for (let j = i + 1; j < records.length; j += 1) {
      const right = extractLocationValue(
        records[j]!.object,
        records[j]!.naturalLanguage,
      );
      if (!areComplementaryLocations(left, right)) {
        return false;
      }
    }
  }
  return true;
}

const CORE_PROFILE_PREFIXES = [
  "user.identity.",
  "user.family.",
  "user.household.",
  "user.pet.",
  "user.relationship.",
  "user.profile.",
  "user.preference.",
  "user.diet.",
  "user.allergy.",
  "user.constraint.",
  "user.work.",
] as const;

const NATURAL_LANGUAGE_CORE_PROFILE_RE =
  /\b(?:daughters?|sons?|children|kids?|girls?|boys?|wife|husband|partner|spouse|family|dog|puppy|cat|pets?|staying\s+(?:in|near|at)|national\s+trust\s+member|mac\s+mini|macbook|windows\s+pc|iphone|pixel|android\s+phone|ipad|developer|building\s+[a-z]{3,}|founder\s+of|working\s+on\s+[a-z]{3,}|ai\s+development|software\s+projects?)\b/iu;

const SENSITIVE_FINANCIAL_PROFILE_RE =
  /\b(?:saving|savings|bank\s+account|mortgage|house\s+deposit|salary|pension|net\s+worth|debt|loan)\b|[£$]\s*\d{3,}/iu;

function isNaturalLanguageCoreProfileRecord(naturalLanguage: string): boolean {
  const trimmed = naturalLanguage.trim();
  if (!trimmed || trimmed.length > 260) return false;
  if (SENSITIVE_FINANCIAL_PROFILE_RE.test(trimmed)) return false;
  return NATURAL_LANGUAGE_CORE_PROFILE_RE.test(trimmed);
}

function isCoreProfilePredicate(predicate: string): boolean {
  const lower = predicate.toLowerCase();
  return CORE_PROFILE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function profilePriority(predicate: string, naturalLanguage = ""): number {
  const lower = predicate.toLowerCase();
  if (lower.startsWith("user.identity.")) return 0;
  if (
    lower.startsWith("user.family.") ||
    lower.startsWith("user.household.") ||
    lower.startsWith("user.pet.") ||
    lower.startsWith("user.relationship.")
  ) {
    return 1;
  }
  if (
    lower === "user.profile.region" ||
    lower.startsWith("user.profile.location") ||
    lower.startsWith("user.profile.current_stay")
  )
    return 2;
  if (lower.startsWith("user.diet.") || lower.startsWith("user.allergy."))
    return 3;
  if (lower.startsWith("user.constraint.")) return 4;
  if (isNaturalLanguageCoreProfileRecord(naturalLanguage)) return 4;
  if (lower.startsWith("user.profile.")) return 5;
  if (lower.startsWith("user.preference.")) return 6;
  if (lower.startsWith("user.work.")) return 7;
  return 8;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
