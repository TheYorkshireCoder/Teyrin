import { createHash, randomUUID } from "node:crypto";

import {
  CONTEXT_CONTRACT_VERSION,
  assertContextCompileRequest,
  type ApplicationCacheEntry,
  type ApplicationCacheIdentity,
  type ApplicationCacheMetrics,
  type CheckpointSummary,
  type CompiledContextPackage,
  type ContextCompileRequest,
  type ContextItem,
  type ContextLayer,
  type ContextScope,
  type ContextTelemetryRecord,
  type ConversationEvent,
  type ConversationMessage,
  type ConversationProjectionMessage,
  type JsonValue,
  type ProviderPromptCacheCapability,
  type ProviderPromptCacheDecision,
  type ProviderPromptCachePolicy,
  type ProviderPromptCacheRecord,
} from "@teyrin/contracts";

import { estimateTokens } from "./tokens.js";

export * from "./conversation-path.js";
export * from "./conversation-window.js";
export { estimateTokens, truncateToTokenBudget } from "./tokens.js";

const LAYER_ORDER: Record<ContextLayer, number> = {
  system_policy: 0,
  task_state: 1,
  memory: 2,
  recent_conversation: 3,
  checkpoint: 4,
  conversation_recall: 5,
  source_evidence: 6,
  tool_schema: 7,
};

const CLASSIFICATION_ORDER = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
} as const;

export class ContextEngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextEngineError";
  }
}

/** Encrypted founder-state persistence only; not a renderer or provider API. */
export interface ConversationStateSnapshot {
  readonly checkpoints: readonly CheckpointSummary[];
  readonly conversationId: string;
  readonly events: readonly ConversationEvent[];
  readonly scope: ContextScope;
}

export class ConversationEventStore {
  readonly #checkpoints = new Map<string, CheckpointSummary[]>();
  readonly #events = new Map<string, ConversationEvent[]>();
  readonly #now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  addMessage(
    scope: ContextScope,
    conversationId: string,
    message: ConversationMessage,
  ): ConversationEvent {
    if (!message.content.trim())
      throw new ContextEngineError("Conversation message content is required.");
    return this.#append(scope, conversationId, {
      message,
      type: "conversation.message_added",
    });
  }

  correctMessage(
    scope: ContextScope,
    conversationId: string,
    targetEventId: string,
    replacement: ConversationMessage,
    reason: string,
  ): ConversationEvent {
    this.#requireActiveMessage(scope, conversationId, targetEventId);
    const event = this.#append(scope, conversationId, {
      reason,
      replacement,
      targetEventId,
      type: "conversation.message_corrected",
    });
    this.#invalidateCheckpoints(scope, conversationId, targetEventId);
    return event;
  }

  deleteMessage(
    scope: ContextScope,
    conversationId: string,
    targetEventId: string,
    reason: string,
  ): ConversationEvent {
    this.#requireActiveMessage(scope, conversationId, targetEventId);
    const event = this.#append(scope, conversationId, {
      reason,
      targetEventId,
      type: "conversation.message_deleted",
    });
    this.#invalidateCheckpoints(scope, conversationId, targetEventId);
    return event;
  }

  events(
    scope: ContextScope,
    conversationId: string,
  ): readonly ConversationEvent[] {
    return [
      ...(this.#events.get(conversationKey(scope, conversationId)) ?? []),
    ];
  }

  project(
    scope: ContextScope,
    conversationId: string,
  ): readonly ConversationProjectionMessage[] {
    const projected = new Map<string, ConversationProjectionMessage>();
    for (const event of this.events(scope, conversationId)) {
      if (event.type === "conversation.message_added") {
        projected.set(event.id, {
          eventHash: event.eventHash,
          eventId: event.id,
          message: event.message,
          occurredAt: event.occurredAt,
          sequence: event.sequence,
        });
      } else if (event.type === "conversation.message_corrected") {
        const target = projected.get(event.targetEventId);
        if (target)
          projected.set(event.targetEventId, {
            ...target,
            message: event.replacement,
          });
      } else {
        projected.delete(event.targetEventId);
      }
    }
    return [...projected.values()].sort(
      (left, right) => left.sequence - right.sequence,
    );
  }

  recentWindow(
    scope: ContextScope,
    conversationId: string,
    count: number,
  ): readonly ConversationProjectionMessage[] {
    if (!Number.isInteger(count) || count < 1 || count > 1_000) {
      throw new ContextEngineError(
        "Recent window count must be between 1 and 1,000.",
      );
    }
    return this.project(scope, conversationId).slice(-count);
  }

  createCheckpoint(
    scope: ContextScope,
    conversationId: string,
    input: {
      decisions: readonly string[];
      endSequence: number;
      namedEntities: readonly string[];
      startSequence: number;
      summariser: CheckpointSummary["summariser"];
      summary: string;
      unresolvedCommitments: readonly string[];
    },
  ): CheckpointSummary {
    if (!input.summary.trim())
      throw new ContextEngineError("Checkpoint summary is required.");
    const events = this.events(scope, conversationId).filter(
      (event) =>
        event.sequence >= input.startSequence &&
        event.sequence <= input.endSequence,
    );
    if (
      !events.length ||
      events[0]?.sequence !== input.startSequence ||
      events.at(-1)?.sequence !== input.endSequence
    ) {
      throw new ContextEngineError(
        "Checkpoint range must reference existing events.",
      );
    }
    const key = conversationKey(scope, conversationId);
    const checkpoints = this.#checkpoints.get(key) ?? [];
    const id = `chk_${randomUUID()}`;
    const version = checkpoints.length + 1;
    const sourcePointers = deduplicatePointers(
      this.project(scope, conversationId)
        .filter(
          (message) =>
            message.sequence >= input.startSequence &&
            message.sequence <= input.endSequence,
        )
        .flatMap((message) => message.message.sourcePointers),
    );
    const checkpoint: CheckpointSummary = {
      conversationId,
      createdAt: this.#now().toISOString(),
      decisions: input.decisions,
      endSequence: input.endSequence,
      eventHashes: events.map((event) => event.eventHash),
      eventIds: events.map((event) => event.id),
      id,
      namedEntities: input.namedEntities,
      sourcePointers,
      startSequence: input.startSequence,
      status: "active",
      summariser: input.summariser,
      summary: input.summary,
      unresolvedCommitments: input.unresolvedCommitments,
      version,
    };
    for (let index = 0; index < checkpoints.length; index += 1) {
      const existing = checkpoints[index];
      if (
        existing?.status === "active" &&
        rangesOverlap(existing, checkpoint)
      ) {
        checkpoints[index] = {
          ...existing,
          status: "superseded",
          supersededBy: id,
        };
      }
    }
    checkpoints.push(checkpoint);
    this.#checkpoints.set(key, checkpoints);
    return checkpoint;
  }

  checkpoints(
    scope: ContextScope,
    conversationId: string,
  ): readonly CheckpointSummary[] {
    return [
      ...(this.#checkpoints.get(conversationKey(scope, conversationId)) ?? []),
    ];
  }

  verifyEventChain(scope: ContextScope, conversationId: string): boolean {
    let previousHash: string | undefined;
    for (const event of this.events(scope, conversationId)) {
      const { eventHash, ...payload } = event;
      if (event.previousHash !== previousHash || hash(payload) !== eventHash)
        return false;
      previousHash = eventHash;
    }
    return true;
  }

  exportConversationState(
    scope: ContextScope,
    conversationId: string,
  ): ConversationStateSnapshot {
    assertScope(scope);
    assertIdentifier(conversationId, "conversationId");
    return {
      checkpoints: this.checkpoints(scope, conversationId),
      conversationId,
      events: this.events(scope, conversationId),
      scope,
    };
  }

  restoreConversationState(state: ConversationStateSnapshot): void {
    assertScope(state.scope);
    assertIdentifier(state.conversationId, "conversationId");
    const events = [...state.events].sort(
      (left, right) => left.sequence - right.sequence,
    );
    let previousHash: string | undefined;
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index];
      if (
        !event ||
        event.conversationId !== state.conversationId ||
        !sameScope(event.scope, state.scope) ||
        event.sequence !== index + 1
      ) {
        throw new ContextEngineError("Conversation state boundary is invalid.");
      }
      const { eventHash, ...payload } = event;
      if (event.previousHash !== previousHash || hash(payload) !== eventHash) {
        throw new ContextEngineError("Conversation event chain is invalid.");
      }
      previousHash = eventHash;
    }
    if (
      state.checkpoints.some(
        (checkpoint) => checkpoint.conversationId !== state.conversationId,
      )
    ) {
      throw new ContextEngineError(
        "Conversation checkpoint boundary is invalid.",
      );
    }
    const eventById = new Map(events.map((event) => [event.id, event]));
    for (const checkpoint of state.checkpoints) {
      if (
        checkpoint.startSequence < 1 ||
        checkpoint.endSequence < checkpoint.startSequence ||
        checkpoint.eventIds.length === 0 ||
        checkpoint.eventIds.length !== checkpoint.eventHashes.length ||
        checkpoint.eventIds.some(
          (eventId, index) =>
            eventById.get(eventId)?.eventHash !== checkpoint.eventHashes[index],
        )
      ) {
        throw new ContextEngineError(
          "Conversation checkpoint evidence is invalid.",
        );
      }
    }
    const key = conversationKey(state.scope, state.conversationId);
    this.#events.set(key, events);
    this.#checkpoints.set(key, [...state.checkpoints]);
  }

  #append(
    scope: ContextScope,
    conversationId: string,
    input:
      | Pick<
          Extract<ConversationEvent, { type: "conversation.message_added" }>,
          "message" | "type"
        >
      | Pick<
          Extract<
            ConversationEvent,
            { type: "conversation.message_corrected" }
          >,
          "reason" | "replacement" | "targetEventId" | "type"
        >
      | Pick<
          Extract<ConversationEvent, { type: "conversation.message_deleted" }>,
          "reason" | "targetEventId" | "type"
        >,
  ): ConversationEvent {
    assertScope(scope);
    assertIdentifier(conversationId, "conversationId");
    const key = conversationKey(scope, conversationId);
    const events = this.#events.get(key) ?? [];
    const previousHash = events.at(-1)?.eventHash;
    const payload = {
      ...input,
      contractVersion: CONTEXT_CONTRACT_VERSION,
      conversationId,
      id: `cev_${randomUUID()}`,
      occurredAt: this.#now().toISOString(),
      ...(previousHash ? { previousHash } : {}),
      scope,
      sequence: events.length + 1,
    };
    const event = { ...payload, eventHash: hash(payload) } as ConversationEvent;
    events.push(event);
    this.#events.set(key, events);
    return event;
  }

  #requireActiveMessage(
    scope: ContextScope,
    conversationId: string,
    targetEventId: string,
  ): void {
    if (
      !this.project(scope, conversationId).some(
        (message) => message.eventId === targetEventId,
      )
    ) {
      throw new ContextEngineError(
        "Conversation message is not active in this scope.",
      );
    }
  }

  #invalidateCheckpoints(
    scope: ContextScope,
    conversationId: string,
    targetEventId: string,
  ): void {
    const key = conversationKey(scope, conversationId);
    this.#checkpoints.set(
      key,
      (this.#checkpoints.get(key) ?? []).map((checkpoint) =>
        checkpoint.status === "active" &&
        checkpoint.eventIds.includes(targetEventId)
          ? { ...checkpoint, status: "invalidated" as const }
          : checkpoint,
      ),
    );
  }
}

export class ContextCompiler {
  compile(request: ContextCompileRequest): CompiledContextPackage {
    assertContextCompileRequest(request);
    const scoped = request.items.filter((item) =>
      sameScope(item.scope, request.scope),
    );
    const permissionDenied = scoped.filter(
      (item) =>
        item.layer === "source_evidence" && item.permissionStatus !== "active",
    );
    const candidates = scoped.filter(
      (item) =>
        item.layer !== "source_evidence" || item.permissionStatus === "active",
    );
    const requiredIds = new Set(
      candidates.filter((item) => item.required).map((item) => item.id),
    );
    for (const item of candidates) {
      if (!item.required || !item.contradictionGroup) continue;
      for (const companion of candidates) {
        if (companion.contradictionGroup === item.contradictionGroup) {
          requiredIds.add(companion.id);
        }
      }
    }
    const compare = (left: ContextItem, right: ContextItem) =>
      compareItems(left, right, request.asOf);
    const required = candidates
      .filter((item) => requiredIds.has(item.id))
      .sort(compare);
    if (!required.some((item) => item.layer === "system_policy")) {
      throw new ContextEngineError("Context requires a system/policy item.");
    }
    if (!required.some((item) => item.layer === "task_state")) {
      throw new ContextEngineError("Context requires a task-state item.");
    }
    const selected = new Map<
      string,
      ContextItem & { estimatedTokens: number }
    >();
    let sentTokens = 0;
    for (const item of required) {
      const estimatedTokens = estimateTokens(item.content);
      if (sentTokens + estimatedTokens > request.budgetTokens) {
        throw new ContextEngineError(
          "Required context exceeds the hard token budget.",
        );
      }
      selected.set(item.id, { ...item, estimatedTokens });
      sentTokens += estimatedTokens;
    }

    const optional = candidates
      .filter((item) => !requiredIds.has(item.id))
      .sort(compare);
    const processedGroups = new Set<string>();
    for (const item of optional) {
      if (selected.has(item.id)) continue;
      const group = item.contradictionGroup;
      if (group && processedGroups.has(group)) continue;
      const bundle = group
        ? optional.filter((candidate) => candidate.contradictionGroup === group)
        : [item];
      if (group) processedGroups.add(group);
      const bundleWithTokens = bundle.map((candidate) => ({
        ...candidate,
        estimatedTokens: estimateTokens(candidate.content),
      }));
      const bundleTokens = bundleWithTokens.reduce(
        (total, candidate) => total + candidate.estimatedTokens,
        0,
      );
      if (sentTokens + bundleTokens > request.budgetTokens) continue;
      for (const candidate of bundleWithTokens)
        selected.set(candidate.id, candidate);
      sentTokens += bundleTokens;
    }

    const items = [...selected.values()].sort(compare);
    const omittedItemIds = request.items
      .filter((item) => !selected.has(item.id))
      .map((item) => item.id)
      .sort();
    const rawCandidateTokens = Math.max(
      request.rawCandidateTokens,
      request.items.reduce(
        (total, item) => total + estimateTokens(item.content),
        0,
      ),
    );
    const metrics = {
      compactionRatio:
        rawCandidateTokens === 0 ? 1 : sentTokens / rawCandidateTokens,
      omittedItems: omittedItemIds.length,
      permissionDeniedItems: permissionDenied.length,
      rawCandidateTokens,
      selectedItems: items.length,
      sentTokens,
      tokensAvoided: Math.max(0, rawCandidateTokens - sentTokens),
    };
    return {
      asOf: request.asOf,
      budgetTokens: request.budgetTokens,
      contractVersion: CONTEXT_CONTRACT_VERSION,
      items,
      metrics,
      omittedItemIds,
      packageId: `ctx_${hash({
        asOf: request.asOf,
        budgetTokens: request.budgetTokens,
        items: items.map((item) => [item.id, hash(item.content)]),
        scope: request.scope,
        taskId: request.taskId,
      }).slice(0, 24)}`,
      scope: request.scope,
      taskId: request.taskId,
    };
  }
}

export class ApplicationCache {
  readonly #entries = new Map<string, ApplicationCacheEntry>();
  readonly #metrics: {
    -readonly [
      Key in keyof ApplicationCacheMetrics
    ]: ApplicationCacheMetrics[Key];
  } = {
    denied: 0,
    hits: 0,
    invalidations: 0,
    misses: 0,
    writes: 0,
  };
  readonly #now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  put(
    identity: ApplicationCacheIdentity,
    input: {
      classification: ApplicationCacheEntry["classification"];
      expiresAt?: string;
      permissionStatus: "active" | "revoked";
      value: JsonValue;
    },
  ): ApplicationCacheEntry {
    assertCacheIdentity(identity);
    if (input.permissionStatus !== "active") {
      this.#metrics.denied += 1;
      throw new ContextEngineError(
        "Revoked content cannot enter the application cache.",
      );
    }
    const entry: ApplicationCacheEntry = {
      ...identity,
      classification: input.classification,
      createdAt: this.#now().toISOString(),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      value: input.value,
    };
    this.#entries.set(cacheKey(identity), entry);
    this.#metrics.writes += 1;
    return entry;
  }

  get(
    identity: ApplicationCacheIdentity,
    input: { now: string; permissionStatus: "active" | "revoked" },
  ): { entry?: ApplicationCacheEntry; status: "denied" | "hit" | "miss" } {
    assertCacheIdentity(identity);
    if (input.permissionStatus !== "active") {
      this.#metrics.denied += 1;
      return { status: "denied" };
    }
    const entry = this.#entries.get(cacheKey(identity));
    if (
      !entry ||
      entry.invalidatedAt ||
      (entry.expiresAt && Date.parse(entry.expiresAt) <= Date.parse(input.now))
    ) {
      this.#metrics.misses += 1;
      return { status: "miss" };
    }
    this.#metrics.hits += 1;
    return { entry, status: "hit" };
  }

  invalidateSource(
    scope: Pick<ContextScope, "tenantId" | "workspaceId">,
    sourceId: string,
    reason: NonNullable<ApplicationCacheEntry["invalidationReason"]>,
  ): number {
    let invalidated = 0;
    for (const [key, entry] of this.#entries) {
      if (
        entry.tenantId === scope.tenantId &&
        entry.workspaceId === scope.workspaceId &&
        entry.sourceId === sourceId &&
        !entry.invalidatedAt
      ) {
        this.#entries.set(key, {
          ...entry,
          invalidatedAt: this.#now().toISOString(),
          invalidationReason: reason,
        });
        invalidated += 1;
      }
    }
    this.#metrics.invalidations += invalidated;
    return invalidated;
  }

  metrics(): ApplicationCacheMetrics {
    return { ...this.#metrics };
  }
}

export function decideProviderPromptCache(input: {
  capability: ProviderPromptCacheCapability;
  classification: ApplicationCacheEntry["classification"];
  identicalResponse: boolean;
  policy: ProviderPromptCachePolicy;
  route: string;
}): ProviderPromptCacheDecision {
  if (!input.policy.allowProviderCache || !input.capability.supported) {
    return { allowed: false, reason: "Provider prompt caching is disabled." };
  }
  if (!input.policy.allowedRoutes.includes(input.route)) {
    return {
      allowed: false,
      reason: "Route is not approved for prompt caching.",
    };
  }
  if (
    CLASSIFICATION_ORDER[input.classification] >
    CLASSIFICATION_ORDER[input.policy.maxClassification]
  ) {
    return {
      allowed: false,
      reason: "Data classification exceeds cache policy.",
    };
  }
  if (
    input.identicalResponse &&
    (!input.policy.allowIdenticalResponseCache ||
      !input.capability.supportsIdenticalResponseCache ||
      input.classification !== "public")
  ) {
    return {
      allowed: false,
      reason:
        "Identical-response caching requires public, explicitly allowed data.",
    };
  }
  const retentionMode = input.policy.requireEphemeralRetention
    ? input.capability.retentionModes.includes("ephemeral")
      ? "ephemeral"
      : undefined
    : input.capability.retentionModes[0];
  if (!retentionMode) {
    return {
      allowed: false,
      reason: "Required retention mode is unavailable.",
    };
  }
  return {
    allowed: true,
    reason: "Prompt cache policy passed.",
    retentionMode,
  };
}

export class ProviderPromptCacheLedger {
  readonly #records: ProviderPromptCacheRecord[] = [];

  record(record: ProviderPromptCacheRecord): ProviderPromptCacheRecord {
    this.#records.push(record);
    return record;
  }

  invalidate(
    scope: ContextScope,
    taskId: string,
    reason: string,
  ): readonly ProviderPromptCacheRecord[] {
    const changed: ProviderPromptCacheRecord[] = [];
    for (let index = 0; index < this.#records.length; index += 1) {
      const record = this.#records[index];
      if (
        record &&
        record.tenantId === scope.tenantId &&
        record.userId === scope.userId &&
        record.workspaceId === scope.workspaceId &&
        record.taskId === taskId &&
        !record.invalidationReason
      ) {
        const invalidated = { ...record, invalidationReason: reason };
        this.#records[index] = invalidated;
        changed.push(invalidated);
      }
    }
    return changed;
  }

  forTask(
    scope: ContextScope,
    taskId: string,
  ): readonly ProviderPromptCacheRecord[] {
    return this.#records.filter(
      (record) =>
        record.tenantId === scope.tenantId &&
        record.userId === scope.userId &&
        record.workspaceId === scope.workspaceId &&
        record.taskId === taskId,
    );
  }
}

export class ContextTelemetryLedger {
  readonly #records: ContextTelemetryRecord[] = [];

  record(record: ContextTelemetryRecord): ContextTelemetryRecord {
    this.#records.push(record);
    return record;
  }

  forTask(
    scope: ContextScope,
    taskId: string,
  ): readonly ContextTelemetryRecord[] {
    return this.#records.filter(
      (record) => sameScope(record.scope, scope) && record.taskId === taskId,
    );
  }
}

function compareItems(
  left: ContextItem,
  right: ContextItem,
  asOf: string,
): number {
  return (
    LAYER_ORDER[left.layer] - LAYER_ORDER[right.layer] ||
    score(right, asOf) - score(left, asOf) ||
    right.occurredAt.localeCompare(left.occurredAt) ||
    left.id.localeCompare(right.id)
  );
}

function score(item: ContextItem, asOf: string): number {
  const ageDays = Math.max(
    0,
    (Date.parse(asOf) - Date.parse(item.occurredAt)) / 86_400_000,
  );
  const recency = 1 / (1 + ageDays / 30);
  const density = Math.min(1, 200 / Math.max(200, item.content.length));
  return (
    item.relevance * 0.45 +
    item.provenanceScore * 0.3 +
    recency * 0.15 +
    density * 0.1
  );
}

function assertCacheIdentity(identity: ApplicationCacheIdentity): void {
  for (const value of [
    identity.tenantId,
    identity.workspaceId,
    identity.sourceId,
    identity.sourceVersion,
  ]) {
    assertIdentifier(value, "cache identity");
  }
  if (!/^[a-f0-9]{64}$/.test(identity.contentHash)) {
    throw new ContextEngineError("Cache content hash must be SHA-256.");
  }
}

function assertScope(scope: ContextScope): void {
  assertIdentifier(scope.tenantId, "tenantId");
  assertIdentifier(scope.userId, "userId");
  assertIdentifier(scope.workspaceId, "workspaceId");
}

function assertIdentifier(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new ContextEngineError(`${label} must be a safe identifier.`);
  }
}

function conversationKey(scope: ContextScope, conversationId: string): string {
  return `${scope.tenantId}:${scope.userId}:${scope.workspaceId}:${conversationId}`;
}

function cacheKey(identity: ApplicationCacheIdentity): string {
  return [
    identity.tenantId,
    identity.workspaceId,
    identity.sourceId,
    identity.sourceVersion,
    identity.kind,
    identity.contentHash,
  ].join(":");
}

function sameScope(left: ContextScope, right: ContextScope): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.userId === right.userId &&
    left.workspaceId === right.workspaceId
  );
}

function rangesOverlap(
  left: CheckpointSummary,
  right: CheckpointSummary,
): boolean {
  return (
    left.startSequence <= right.endSequence &&
    right.startSequence <= left.endSequence
  );
}

function deduplicatePointers(
  pointers: readonly CheckpointSummary["sourcePointers"][number][],
): CheckpointSummary["sourcePointers"] {
  const unique = new Map<string, CheckpointSummary["sourcePointers"][number]>();
  for (const pointer of pointers)
    unique.set(`${pointer.sourceId}:${pointer.locator}`, pointer);
  return [...unique.values()];
}

function hash(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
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

export interface ContextExhaustionForecastV1 {
  readonly projectedExhaustionRound: number | null;
  readonly recommendedAction:
    "none" | "prune_old_outputs" | "pre_compact_summary" | "wrap_up";
  readonly shouldPreCompact: boolean;
  readonly tokensRemaining: number;
  readonly utilisationPct: number;
}

/**
 * Forecasts context-window exhaustion from recent per-round token growth so
 * long runs prune or pre-compact proactively before hitting hard overflows.
 */
export function forecastContextExhaustionV1(input: {
  readonly contextBudgetTokens: number;
  readonly currentPromptTokens: number;
  readonly recentRoundGrowthTokens: number;
  readonly remainingRounds?: number;
}): ContextExhaustionForecastV1 {
  const budget = Math.max(1, input.contextBudgetTokens);
  const current = Math.max(0, input.currentPromptTokens);
  const tokensRemaining = Math.max(0, budget - current);
  const utilisationPct = Math.round((current / budget) * 1000) / 10;
  const growth = Math.max(0, input.recentRoundGrowthTokens);
  const rawRoundsLeft =
    growth > 0 ? Math.ceil(tokensRemaining / growth) : Number.POSITIVE_INFINITY;
  const fitsRemaining =
    input.remainingRounds !== undefined &&
    rawRoundsLeft > input.remainingRounds;
  const projectedExhaustionRound =
    !Number.isFinite(rawRoundsLeft) || fitsRemaining ? null : rawRoundsLeft;
  const shouldPreCompact =
    utilisationPct >= 75 ||
    (projectedExhaustionRound !== null && projectedExhaustionRound <= 2);
  const recommendedAction: ContextExhaustionForecastV1["recommendedAction"] =
    utilisationPct >= 95 ||
    (projectedExhaustionRound !== null && projectedExhaustionRound <= 1)
      ? "wrap_up"
      : utilisationPct >= 82 ||
          (projectedExhaustionRound !== null && projectedExhaustionRound <= 2)
        ? "pre_compact_summary"
        : utilisationPct >= 70
          ? "prune_old_outputs"
          : "none";
  return {
    projectedExhaustionRound,
    recommendedAction,
    shouldPreCompact,
    tokensRemaining,
    utilisationPct,
  };
}
