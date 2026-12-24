import {
  CHAT_LOOP_LIMIT_CEILINGS_V1,
  CHAT_LOOP_V1_CONTRACT_VERSION,
  DEFAULT_CHAT_LOOP_LIMITS_V1,
  assertChatLoopEventV1,
  assertChatLoopLimitsV1,
  type AuthenticatedControlPlaneSessionV2,
  type ChatLoopEventV1,
  type ChatLoopLimitsV1,
  type DataClassification,
  type ModelToolCallContentBlock,
} from "@teyrin/contracts";
import {
  stableJson,
  type LocalStateStore,
  type LocalStateTransaction,
} from "@teyrin/local-state";

import {
  assertSafeIdentifier,
  callIdsInEvent,
  conversationCacheKey,
  isTerminalRun,
  loopLedgerKey,
  maxClassification,
  metricsForRecoveredEvents,
  normaliseRunIds,
  runCacheKey,
  sameAppendInput,
  sha256,
} from "./chat-loop-helpers.js";
import {
  CLASSIFICATION_ORDER,
  LOOP_EVENT_TABLE,
  LOOP_INDEX_TABLE,
  type ChatLoopAppendInputV1,
} from "./chat-loop-types.js";

interface CachedVerifiedRun {
  conversationId: string | undefined;
  readonly events: ChatLoopEventV1[];
  readonly seenCallIds: Set<string>;
  semanticState: SemanticChainState;
  tailEventHash: string | undefined;
  tailSequence: number;
  terminal: boolean;
}

interface CachedConversationRuns {
  indexSequence: number;
  runIds: string[];
  readonly runTailDigests: Map<string, string>;
  readonly seenCallIds: Set<string>;
  readonly terminalRuns: Set<string>;
}

interface SemanticChainState {
  activeDispatch: ActiveDispatch | undefined;
  awaitingFinalResponse: ChatLoopEventV1 | undefined;
  lastDispatchRound: number;
  minimumClassification: DataClassification;
  pending: PendingTranscriptRound | undefined;
  routeDigest: string | undefined;
  routeTransitionPending: boolean;
  synthesisEligibleRound: number | undefined;
  terminated: boolean;
}

interface PendingTranscriptRound {
  readonly callIds: readonly string[];
  readonly callsById: ReadonlyMap<string, ModelToolCallContentBlock>;
  readonly classification: DataClassification;
  readonly manifestDigest: string;
  readonly requestId: string;
  readonly round: number;
  readonly startedCallIds: Set<string>;
  readonly terminalCallIds: string[];
  proposed: boolean;
  resultsReady: boolean;
}

interface ActiveDispatch {
  readonly classification: DataClassification;
  readonly manifestDigest: string;
  readonly requestId: string;
  readonly round: number;
}

/** Encrypted append-only loop state in the existing LocalStateStore. */
/**
 * Stored events were written by runs with their own limits (a coding run may
 * use far more rounds than a plain chat), so reading them back checks them
 * against the absolute ceilings, not this store's limits. Otherwise a long
 * coding run makes its whole conversation unreadable.
 */
const STORED_EVENT_LIMITS: ChatLoopLimitsV1 = CHAT_LOOP_LIMIT_CEILINGS_V1;

export class ChatLoopRunStoreV1 {
  readonly #runCache = new Map<string, CachedVerifiedRun>();
  readonly #conversationCache = new Map<string, CachedConversationRuns>();

  public constructor(
    private readonly localState: LocalStateStore,
    readonly limits: ChatLoopLimitsV1 = DEFAULT_CHAT_LOOP_LIMITS_V1,
  ) {
    assertChatLoopLimitsV1(limits);
  }

  /** Clears in-memory verified caches so the next read performs a full cold verification. */
  public clearCache(): void {
    this.#runCache.clear();
    this.#conversationCache.clear();
  }

  public append(input: ChatLoopAppendInputV1): ChatLoopEventV1 {
    return this.localState.transaction((transaction) =>
      this.appendInTransaction(transaction, input),
    );
  }

  public appendInTransaction(
    transaction: LocalStateTransaction,
    input: ChatLoopAppendInputV1,
    validationLimits: ChatLoopLimitsV1 = this.limits,
  ): ChatLoopEventV1 {
    assertSafeIdentifier(input.idempotencyKey, "Chat loop idempotency key");
    assertSafeIdentifier(input.runId, "Chat loop runId");
    const replay = transaction.byIdempotency<ChatLoopEventV1>(
      LOOP_EVENT_TABLE,
      input.scope,
      input.runId,
      input.idempotencyKey,
    );
    const verified = this.#loadVerifiedRun(
      transaction,
      input.scope,
      input.runId,
    );
    if (replay) {
      assertChatLoopEventV1(replay.payload, STORED_EVENT_LIMITS);
      if (!sameAppendInput(replay.payload, input)) {
        throw new TypeError(
          "Chat loop idempotency key conflicts with prior event.",
        );
      }
      return replay.payload;
    }
    const previous = verified.events.at(-1);
    const sequence = verified.tailSequence + 1;
    const withoutHash = {
      budget: input.budget,
      contractVersion: CHAT_LOOP_V1_CONTRACT_VERSION,
      conversationId: input.conversationId,
      id: `loop_event_${sha256(input.idempotencyKey).slice(0, 32)}`,
      occurredAt: input.occurredAt,
      payload: input.payload,
      ...(previous ? { previousHash: previous.eventHash } : {}),
      round: input.round,
      runId: input.runId,
      scope: { ...input.scope },
      sequence,
      state: input.state,
      taskId: input.taskId,
      type: input.type,
    };
    const event: ChatLoopEventV1 = {
      ...withoutHash,
      eventHash: sha256(stableJson(withoutHash)),
    };
    assertChatLoopEventV1(event, validationLimits);
    const nextSemanticState = cloneSemanticChainState(verified.semanticState);
    advanceSemanticChain(nextSemanticState, event, verified.events.length);
    transaction.write({
      idempotencyKey: input.idempotencyKey,
      payload: event,
      resourceId: input.runId,
      scope: input.scope,
      sequence,
      table: LOOP_EVENT_TABLE,
    });
    let nextIndexSequence: number | undefined;
    let nextIndexRunIds: string[] | undefined;
    if (event.type === "run.prepared") {
      const latestIndex = transaction.latestHistory<readonly string[]>(
        LOOP_INDEX_TABLE,
        input.scope,
        input.conversationId,
      );
      const index = latestIndex?.payload ?? [];
      if (!index.includes(input.runId)) {
        const updated = [...index, input.runId];
        const writtenIndex = transaction.write({
          payload: updated,
          resourceId: input.conversationId,
          scope: input.scope,
          sequence: index.length + 1,
          table: LOOP_INDEX_TABLE,
        });
        nextIndexSequence = writtenIndex.sequence;
        nextIndexRunIds = updated;
      } else {
        nextIndexSequence = latestIndex?.sequence;
        nextIndexRunIds = [...index];
      }
    }
    // Incrementally update in-memory verified caches. If the outer SQLite
    // transaction later rolls back, the O(1) tail check on the next read will
    // detect the mismatch and reload cleanly from SQLite.
    verified.events.push(event);
    verified.conversationId = event.conversationId;
    verified.tailEventHash = event.eventHash;
    verified.tailSequence = sequence;
    verified.semanticState = nextSemanticState;
    verified.terminal = isTerminalRun(event);
    const addedCallIds = callIdsInEvent(event);
    for (const callId of addedCallIds) {
      verified.seenCallIds.add(callId);
    }
    const convKey = conversationCacheKey(input.scope, input.conversationId);
    const cachedConv = this.#conversationCache.get(convKey);
    if (cachedConv) {
      cachedConv.runTailDigests.set(input.runId, event.eventHash);
      for (const callId of addedCallIds) {
        cachedConv.seenCallIds.add(callId);
      }
      if (nextIndexSequence !== undefined && nextIndexRunIds !== undefined) {
        cachedConv.indexSequence = nextIndexSequence;
        cachedConv.runIds = nextIndexRunIds;
      }
    }
    return event;
  }

  public events(
    scope: AuthenticatedControlPlaneSessionV2["scope"],
    runId: string,
  ): readonly ChatLoopEventV1[] {
    assertSafeIdentifier(runId, "Chat loop runId");
    const verified = this.#loadVerifiedRun(this.localState, scope, runId);
    return [...verified.events];
  }

  public runIds(
    scope: AuthenticatedControlPlaneSessionV2["scope"],
    conversationId: string,
  ): readonly string[] {
    assertSafeIdentifier(conversationId, "Chat loop conversationId");
    const latest = this.localState.latestHistory<readonly string[]>(
      LOOP_INDEX_TABLE,
      scope,
      conversationId,
    );
    return normaliseRunIds(latest?.payload);
  }

  public eventsForConversation(
    scope: AuthenticatedControlPlaneSessionV2["scope"],
    conversationId: string,
  ): readonly (readonly ChatLoopEventV1[])[] {
    const conv = this.#syncConversationCache(scope, conversationId);
    return conv.runIds.map((runId) => {
      const cached = this.#runCache.get(runCacheKey(scope, runId));
      if (!cached) {
        throw new TypeError("Chat loop verified cache entry is unavailable.");
      }
      return [...cached.events];
    });
  }

  /**
   * Returns all tool call IDs seen across every run in this conversation.
   * Cold open verifies all runs; subsequent rounds run in O(1) via incremental
   * cache updates and tail-digest verification of non-terminal runs.
   */
  public seenCallIdsForConversation(
    scope: AuthenticatedControlPlaneSessionV2["scope"],
    conversationId: string,
  ): ReadonlySet<string> {
    const conv = this.#syncConversationCache(scope, conversationId);
    return conv.seenCallIds;
  }

  /**
   * Returns true if any run in this conversation has not reached a terminal state.
   */
  public hasPendingRun(
    scope: AuthenticatedControlPlaneSessionV2["scope"],
    conversationId: string,
  ): boolean {
    const conv = this.#syncConversationCache(scope, conversationId);
    return conv.runIds.some((runId) => !conv.terminalRuns.has(runId));
  }

  /**
   * Reconciles any non-terminal runs in `conversationId` by appending a valid
   * hash-chained terminal `run.failed` event inside a transaction. Callers must
   * only invoke this when no live in-memory loop holds a lease on the
   * conversation (e.g. startup recovery or before starting a new turn/retry).
   */
  public closeOrphanedPendingRuns(
    scope: AuthenticatedControlPlaneSessionV2["scope"],
    conversationId: string,
    code = "orphaned_run_recovered",
    occurredAt = new Date().toISOString(),
  ): readonly string[] {
    return this.localState.transaction((transaction) =>
      this.closeOrphanedPendingRunsInTransaction(
        transaction,
        scope,
        conversationId,
        code,
        occurredAt,
      ),
    );
  }

  public closeOrphanedPendingRunsInTransaction(
    transaction: LocalStateTransaction,
    scope: AuthenticatedControlPlaneSessionV2["scope"],
    conversationId: string,
    code = "orphaned_run_recovered",
    occurredAt = new Date().toISOString(),
  ): readonly string[] {
    const conv = this.#syncConversationCache(scope, conversationId);
    const pendingRunIds = conv.runIds.filter(
      (runId) => !conv.terminalRuns.has(runId),
    );
    if (pendingRunIds.length === 0) return [];
    const closed: string[] = [];
    const safeCode = /^[a-z0-9_]{1,64}$/u.test(code)
      ? code
      : "orphaned_run_recovered";
    for (const runId of pendingRunIds) {
      const verified = this.#loadVerifiedRun(transaction, scope, runId);
      const first = verified.events[0];
      const last = verified.events.at(-1);
      if (!first || !last || isTerminalRun(last)) continue;
      this.appendInTransaction(
        transaction,
        {
          budget: last.budget,
          conversationId: first.conversationId,
          idempotencyKey: loopLedgerKey(
            first.runId,
            Math.max(last.round, 1),
            `reconciled-${safeCode}`,
          ),
          occurredAt,
          payload: {
            errorCode: safeCode,
            kind: "run.failed",
            metrics: metricsForRecoveredEvents(
              verified.events,
              new Date(occurredAt),
              STORED_EVENT_LIMITS,
            ),
          },
          round: Math.max(last.round, 1),
          runId: first.runId,
          scope,
          state: "failed",
          taskId: first.taskId,
          type: "run.failed",
        },
        STORED_EVENT_LIMITS,
      );
      conv.terminalRuns.add(runId);
      closed.push(runId);
    }
    return closed;
  }

  /**
   * Returns verified run-tail event hashes keyed by runId for this conversation.
   */
  public verifiedRunTailDigests(
    scope: AuthenticatedControlPlaneSessionV2["scope"],
    conversationId: string,
  ): ReadonlyMap<string, string> {
    const conv = this.#syncConversationCache(scope, conversationId);
    return new Map(conv.runTailDigests);
  }

  #syncConversationCache(
    scope: AuthenticatedControlPlaneSessionV2["scope"],
    conversationId: string,
  ): CachedConversationRuns {
    assertSafeIdentifier(conversationId, "Chat loop conversationId");
    const latestIndex = this.localState.latestHistory<readonly string[]>(
      LOOP_INDEX_TABLE,
      scope,
      conversationId,
    );
    const indexSequence = latestIndex?.sequence ?? 0;
    const ids = normaliseRunIds(latestIndex?.payload);
    const convKey = conversationCacheKey(scope, conversationId);
    let conv = this.#conversationCache.get(convKey);
    let rebuildSeenCallIds = false;

    if (!conv || conv.indexSequence !== indexSequence) {
      if (!conv) {
        conv = {
          indexSequence,
          runIds: [...ids],
          runTailDigests: new Map(),
          seenCallIds: new Set(),
          terminalRuns: new Set(),
        };
        this.#conversationCache.set(convKey, conv);
        rebuildSeenCallIds = true;
      } else {
        const previousSet = new Set(conv.runIds);
        const currentSet = new Set(ids);
        // If index rolled back or removed any runId, reset conversation cache cleanly.
        const shrunk = [...previousSet].some((id) => !currentSet.has(id));
        if (shrunk) {
          conv.runTailDigests.clear();
          conv.seenCallIds.clear();
          conv.terminalRuns.clear();
          rebuildSeenCallIds = true;
        }
        conv.indexSequence = indexSequence;
        conv.runIds = [...ids];
      }
    }

    for (const runId of conv.runIds) {
      const rKey = runCacheKey(scope, runId);
      const cachedRun = this.#runCache.get(rKey);
      // Prior runs already verified as committed terminal runs are immutable;
      // skip re-decrypting and re-hashing them on every subsequent round.
      if (
        cachedRun &&
        conv.terminalRuns.has(runId) &&
        cachedRun.tailEventHash !== undefined &&
        conv.runTailDigests.get(runId) === cachedRun.tailEventHash
      ) {
        continue;
      }
      const prevTailHash = conv.runTailDigests.get(runId);
      const verified = this.#loadVerifiedRun(this.localState, scope, runId);
      if (
        verified.events.some((event) => event.conversationId !== conversationId)
      ) {
        throw new TypeError(
          "Chat loop run does not match its conversation index.",
        );
      }
      if (verified.tailEventHash !== undefined) {
        if (
          prevTailHash !== undefined &&
          prevTailHash !== verified.tailEventHash &&
          verified.events.length === 0
        ) {
          rebuildSeenCallIds = true;
        }
        conv.runTailDigests.set(runId, verified.tailEventHash);
      } else if (prevTailHash !== undefined) {
        conv.runTailDigests.delete(runId);
        rebuildSeenCallIds = true;
      }
      if (verified.terminal && verified.tailEventHash !== undefined) {
        conv.terminalRuns.add(runId);
      } else {
        conv.terminalRuns.delete(runId);
      }
      for (const callId of verified.seenCallIds) {
        conv.seenCallIds.add(callId);
      }
    }

    if (rebuildSeenCallIds) {
      conv.seenCallIds.clear();
      for (const runId of conv.runIds) {
        const cached = this.#runCache.get(runCacheKey(scope, runId));
        if (!cached) continue;
        for (const callId of cached.seenCallIds) {
          conv.seenCallIds.add(callId);
        }
      }
    }

    return conv;
  }

  #loadVerifiedRun(
    source: Pick<LocalStateStore, "latestHistory" | "list">,
    scope: AuthenticatedControlPlaneSessionV2["scope"],
    runId: string,
  ): CachedVerifiedRun {
    const key = runCacheKey(scope, runId);
    const cached = this.#runCache.get(key);
    if (cached) {
      // O(1) tail verification against SQLite detects rollbacks or external writes.
      const latest = source.latestHistory<ChatLoopEventV1>(
        LOOP_EVENT_TABLE,
        scope,
        runId,
      );
      const matches =
        latest === undefined
          ? cached.tailSequence === 0
          : latest.sequence === cached.tailSequence &&
            latest.payload.eventHash === cached.tailEventHash;
      if (matches) {
        return cached;
      }
      this.#runCache.delete(key);
    }
    const events = source
      .list<ChatLoopEventV1>(LOOP_EVENT_TABLE, scope, runId)
      .map((row) => row.payload);
    const semanticState = assertChatLoopChain(
      scope,
      runId,
      events,
      STORED_EVENT_LIMITS,
    );
    const seenCallIds = new Set<string>();
    for (const event of events) {
      for (const callId of callIdsInEvent(event)) {
        seenCallIds.add(callId);
      }
    }
    const last = events.at(-1);
    const entry: CachedVerifiedRun = {
      conversationId: last?.conversationId,
      events: [...events],
      seenCallIds,
      semanticState,
      tailEventHash: last?.eventHash,
      tailSequence: events.length,
      terminal: isTerminalRun(last),
    };
    this.#runCache.set(key, entry);
    return entry;
  }
}

function createSemanticChainState(): SemanticChainState {
  return {
    activeDispatch: undefined,
    awaitingFinalResponse: undefined,
    lastDispatchRound: 0,
    minimumClassification: "public",
    pending: undefined,
    routeDigest: undefined,
    routeTransitionPending: false,
    synthesisEligibleRound: undefined,
    terminated: false,
  };
}

function cloneSemanticChainState(
  state: SemanticChainState,
): SemanticChainState {
  return {
    activeDispatch: state.activeDispatch
      ? { ...state.activeDispatch }
      : undefined,
    awaitingFinalResponse: state.awaitingFinalResponse,
    lastDispatchRound: state.lastDispatchRound,
    minimumClassification: state.minimumClassification,
    pending: state.pending
      ? {
          ...state.pending,
          startedCallIds: new Set(state.pending.startedCallIds),
          terminalCallIds: [...state.pending.terminalCallIds],
        }
      : undefined,
    routeDigest: state.routeDigest,
    routeTransitionPending: state.routeTransitionPending,
    synthesisEligibleRound: state.synthesisEligibleRound,
    terminated: state.terminated,
  };
}

function assertChatLoopChain(
  scope: AuthenticatedControlPlaneSessionV2["scope"],
  runId: string,
  events: readonly ChatLoopEventV1[],
  limits: ChatLoopLimitsV1,
): SemanticChainState {
  let previousHash: string | undefined;
  for (const [index, event] of events.entries()) {
    assertChatLoopEventV1(event, limits);
    if (
      event.runId !== runId ||
      event.sequence !== index + 1 ||
      event.scope.tenantId !== scope.tenantId ||
      event.scope.userId !== scope.userId ||
      event.scope.workspaceId !== scope.workspaceId ||
      event.previousHash !== previousHash
    ) {
      throw new TypeError("Chat loop event chain is invalid.");
    }
    const withoutHash = {
      budget: event.budget,
      contractVersion: event.contractVersion,
      conversationId: event.conversationId,
      id: event.id,
      occurredAt: event.occurredAt,
      payload: event.payload,
      ...(event.previousHash ? { previousHash: event.previousHash } : {}),
      round: event.round,
      runId: event.runId,
      scope: event.scope,
      sequence: event.sequence,
      state: event.state,
      taskId: event.taskId,
      type: event.type,
    };
    if (event.eventHash !== sha256(stableJson(withoutHash))) {
      throw new TypeError("Chat loop event hash is invalid.");
    }
    previousHash = event.eventHash;
  }
  return assertChatLoopSemanticChain(events);
}

/**
 * Hashes establish tamper evidence; this establishes that persisted tool data
 * can only be re-entered after a complete, canonical model/tool/result round.
 * Deliberately interrupted boundaries remain valid ledger states and are later
 * handled by the explicit fail-closed recovery policy.
 */
function assertChatLoopSemanticChain(
  events: readonly ChatLoopEventV1[],
): SemanticChainState {
  const state = createSemanticChainState();
  for (const [index, event] of events.entries()) {
    advanceSemanticChain(state, event, index);
  }
  return state;
}

function advanceSemanticChain(
  state: SemanticChainState,
  event: ChatLoopEventV1,
  index: number,
): void {
  if (state.terminated) {
    throw new TypeError("A terminal chat loop event must end the ledger.");
  }
  const payload = event.payload;
  switch (payload.kind) {
    case "run.prepared":
      if (index !== 0) {
        throw new TypeError("A chat loop may only be prepared once.");
      }
      break;
    case "round.dispatch_failed":
      // A route failed before answering: the round is dispatched again,
      // and only then may the route change.
      if (
        state.activeDispatch === undefined ||
        state.activeDispatch.requestId !== payload.requestId ||
        state.activeDispatch.round !== event.round
      ) {
        throw new TypeError("Chat loop dispatch failure ordering is invalid.");
      }
      state.activeDispatch = undefined;
      state.lastDispatchRound = event.round - 1;
      state.routeTransitionPending = true;
      break;
    case "round.dispatch_intent":
      if (
        state.activeDispatch !== undefined ||
        state.awaitingFinalResponse ||
        state.pending ||
        event.round !== state.lastDispatchRound + 1
      ) {
        throw new TypeError("Chat loop dispatch ordering is invalid.");
      }
      if (state.routeDigest && state.routeDigest !== payload.route.digest) {
        if (!state.routeTransitionPending) {
          throw new TypeError("Chat loop route continuity is invalid.");
        }
        state.routeTransitionPending = false;
      }
      if (
        CLASSIFICATION_ORDER[payload.classification] <
        CLASSIFICATION_ORDER[state.minimumClassification]
      ) {
        throw new TypeError("Chat loop dispatch classification downgraded.");
      }
      state.minimumClassification = maxClassification(
        state.minimumClassification,
        payload.classification,
      );
      state.routeDigest = payload.route.digest;
      state.activeDispatch = {
        classification: payload.classification,
        manifestDigest: payload.manifestDigest,
        requestId: payload.requestId,
        round: event.round,
      };
      state.lastDispatchRound = event.round;
      state.synthesisEligibleRound = undefined;
      break;
    case "round.response_recorded": {
      if (
        state.activeDispatch?.round !== event.round ||
        state.awaitingFinalResponse ||
        state.pending
      ) {
        throw new TypeError("Chat loop response ordering is invalid.");
      }
      if (
        payload.responseClassification !== state.activeDispatch.classification
      ) {
        throw new TypeError(
          "Chat loop response classification does not match its dispatch.",
        );
      }
      if (
        CLASSIFICATION_ORDER[payload.responseClassification] <
        CLASSIFICATION_ORDER[state.minimumClassification]
      ) {
        throw new TypeError("Chat loop response classification downgraded.");
      }
      state.minimumClassification = maxClassification(
        state.minimumClassification,
        payload.responseClassification,
      );
      const dispatch = state.activeDispatch;
      state.activeDispatch = undefined;
      const calls = payload.completion.content.filter(
        (block): block is ModelToolCallContentBlock =>
          block.type === "tool_call",
      );
      const callIds = calls.map((call) => call.id);
      if (new Set(callIds).size !== callIds.length) {
        throw new TypeError(
          "Chat loop response repeats a tool call identifier.",
        );
      }
      if (calls.length === 0) {
        state.awaitingFinalResponse = event;
        state.routeTransitionPending =
          payload.completion.content.length === 1 &&
          payload.completion.content[0]?.type === "text" &&
          payload.completion.content[0].text.trim() === "SEARCH";
        break;
      }
      state.pending = {
        callIds,
        callsById: new Map(calls.map((call) => [call.id, call])),
        classification: dispatch.classification,
        manifestDigest: dispatch.manifestDigest,
        proposed: false,
        requestId: dispatch.requestId,
        resultsReady: false,
        round: event.round,
        startedCallIds: new Set(),
        terminalCallIds: [],
      };
      break;
    }
    case "tool.batch.proposed":
      if (
        !state.pending ||
        state.pending.proposed ||
        event.round !== state.pending.round ||
        payload.classification !== state.pending.classification ||
        payload.manifestDigest !== state.pending.manifestDigest ||
        payload.requestId !== state.pending.requestId ||
        stableJson(payload.callIds) !== stableJson(state.pending.callIds)
      ) {
        throw new TypeError(
          "Chat loop tool batch does not match its proposal.",
        );
      }
      state.pending.proposed = true;
      break;
    case "tool.started": {
      const expected = state.pending?.callsById.get(payload.toolCallId);
      if (
        !state.pending?.proposed ||
        event.round !== state.pending.round ||
        !expected ||
        expected.name !== payload.toolName ||
        state.pending.startedCallIds.has(payload.toolCallId) ||
        state.pending.terminalCallIds.includes(payload.toolCallId)
      ) {
        throw new TypeError(
          "Chat loop tool start does not match its proposal.",
        );
      }
      state.pending.startedCallIds.add(payload.toolCallId);
      break;
    }
    case "tool.completed":
    case "tool.failed": {
      if (!state.pending?.proposed || event.round !== state.pending.round) {
        throw new TypeError("Chat loop tool result has no active proposal.");
      }
      const block = payload.result.content[0];
      if (
        payload.result.content.length !== 1 ||
        !block ||
        block.type !== "tool_result"
      ) {
        throw new TypeError(
          "Chat loop tool result is not a canonical single result.",
        );
      }
      const expected = state.pending.callsById.get(block.toolCallId);
      const expectedNextId =
        state.pending.callIds[state.pending.terminalCallIds.length];
      if (
        !expected ||
        expected.name !== block.name ||
        expectedNextId !== block.toolCallId ||
        state.pending.terminalCallIds.includes(block.toolCallId) ||
        (payload.kind === "tool.completed" &&
          !state.pending.startedCallIds.has(block.toolCallId))
      ) {
        throw new TypeError(
          "Chat loop tool result does not match its proposal.",
        );
      }
      state.pending.terminalCallIds.push(block.toolCallId);
      state.minimumClassification = maxClassification(
        state.minimumClassification,
        payload.resultClassification,
      );
      break;
    }
    case "round.results_ready":
      if (
        !state.pending ||
        !state.pending.proposed ||
        state.pending.resultsReady ||
        event.round !== state.pending.round ||
        state.pending.terminalCallIds.length !== state.pending.callIds.length
      ) {
        throw new TypeError("Chat loop results are not complete.");
      }
      state.pending.resultsReady = true;
      break;
    case "round.continuation_ready":
      if (state.pending) {
        if (
          !state.pending.resultsReady ||
          event.round !== state.pending.round ||
          state.pending.terminalCallIds.length !== state.pending.callIds.length
        ) {
          throw new TypeError("Chat loop continuation is not ready.");
        }
        state.pending = undefined;
        state.synthesisEligibleRound = event.round;
        if (payload.allowRouteTransition === true) {
          state.routeTransitionPending = true;
        }
        break;
      }
      // A no-tool response can also deliberately hand the loop back to the
      // model. Automatic web uses this audited transition for its hidden
      // SEARCH decision before the first public-web tool round.
      if (
        !state.awaitingFinalResponse ||
        event.round !== state.awaitingFinalResponse.round
      ) {
        throw new TypeError("Chat loop continuation is not ready.");
      }
      state.awaitingFinalResponse = undefined;
      break;
    case "round.synthesis_ready": {
      if (state.pending) {
        throw new TypeError("Chat loop synthesis transition is not ready.");
      }
      const synthesisPredecessorRound =
        state.awaitingFinalResponse?.round ?? state.synthesisEligibleRound;
      if (
        synthesisPredecessorRound === undefined ||
        event.round !== synthesisPredecessorRound
      ) {
        throw new TypeError("Chat loop synthesis transition is not ready.");
      }
      state.awaitingFinalResponse = undefined;
      state.synthesisEligibleRound = undefined;
      break;
    }
    case "run.completed":
      if (
        state.pending ||
        !state.awaitingFinalResponse ||
        event.round !== state.awaitingFinalResponse.round
      ) {
        throw new TypeError(
          "Chat loop completion has no final model response.",
        );
      }
      state.awaitingFinalResponse = undefined;
      break;
    case "run.failed":
    case "run.cancelled":
    case "transcript.invalidated":
      break;
  }
  if (isTerminalRun(event)) {
    state.terminated = true;
  }
}
