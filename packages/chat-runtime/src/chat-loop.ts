import {
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  TASK_EVENT_V2_CONTRACT_VERSION,
  assertAuthenticatedControlPlaneSessionV2,
  assertAuthenticatedDesktopChatRequestV2,
  assertModelEvent,
  type AuthenticatedControlPlaneSessionV2,
  type AuthenticatedDesktopChatRequestV2,
  type CanonicalMessage,
  type ChatLoopEventV1,
  type DataClassification,
  type DesktopChatStreamEventV2,
  type ModelCompletedEvent,
  type ModelEvent,
  type ModelRequest,
  type ModelToolCallContentBlock,
  type SourceCitation,
  type ThinkingContentBlock,
} from "@teyrin/contracts";
import { stableJson } from "@teyrin/local-state";

import {
  drainSteeringNotes,
  prepareModelDispatch,
  prepareTurnContextSnapshot,
} from "./chat-loop-context.js";
import {
  accumulateRunUsage,
  anchorForProjection,
  applyModelUsage,
  assistantMessageForCompletion,
  assistantWithFinalText,
  boundedPartialText,
  boundedProviderUsage,
  checkCancelled,
  classifyExecutionFailureV1,
  completedRoundTranscripts,
  completionTextForParent,
  elapsedSince,
  emptyBudget,
  emptyRunUsage,
  errorCode,
  extractFailingAssertionSignatureV1,
  fallbackFailureCode,
  looksOfflineV1,
  getErrorStatus,
  inspectCitationMarkers,
  isAnchorActive,
  isContextLengthError,
  isRecoverableToolProtocolError,
  isTerminalRun,
  isTruncatedToolCallError,
  onlySaysWhatItWillDo,
  saysToolsAreMissing,
  loopLedgerKey,
  maxClassification,
  metricsForContext,
  metricsForRecoveredEvents,
  nextProviderEvent,
  normaliseProviderModelEvent,
  normalizeKnownCitationUrls,
  sha256,
  stripUnknownCitationMarkers,
  taskLedgerKey,
  textChunks,
  textFromAssistant,
  isAutoModelRoute,
  totalToolDuration,
  transitionParentAttempt,
  uniqueCitations,
} from "./chat-loop-helpers.js";
import {
  assertNewCallIds,
  executeToolBatch,
  toolForCall,
} from "./chat-loop-tools.js";
import { EARLY_LOOKUP_TOOLS, EarlyLookupsV1 } from "./early-lookups.js";
import {
  MAX_COMPLETION_TOKENS_PER_ROUND,
  MAX_ROUTE_FALLBACKS,
  MAX_STOP_HOOK_CONTINUATIONS,
  SHELL_PROBE_SPAM_ROUND_THRESHOLD,
  ChatLoopCancelledError,
  ChatLoopFailureError,
  IntentionalFixtureInterruptionError,
  type BoundedChatLoopContextMessageV1,
  type BoundedChatLoopDependenciesV1,
  type BoundedChatLoopRouteV1,
  type BoundedChatLoopStreamOptionsV1,
  type ChatLoopBudgetWrapUpV1,
  type ChatLoopCompletionResultV1,
  type ChatLoopRunUsageV1,
  type ChatLoopVerificationStatusV1,
  type LoopRunContext,
  type PreparedDispatch,
  type ProviderCompletionItem,
} from "./chat-loop-types.js";
import {
  buildTaskHandoverV1,
  taskHandoverContextMessageV1,
} from "./handover.js";
import {
  classifyCodingToolCallV1,
  evaluateCodingVerificationStateV1,
  evaluateVerificationOutputV1,
  formatVerificationHandoverEvidenceV1,
  reduceCodingVerificationLedgerEventsV1,
} from "./verification-reducer.js";

export {
  boundedPartialText,
  fallbackFailureCode,
  getErrorStatus,
  transitionParentAttempt,
} from "./chat-loop-helpers.js";
export { ChatLoopRunStoreV1 } from "./chat-loop-persistence.js";
export { createFixtureChatLoopPolicyV1 } from "./chat-loop-tools.js";
export type {
  BoundedChatLoopContextMessageV1,
  BoundedChatLoopDependenciesV1,
  BoundedChatLoopProviderFabricV1,
  BoundedChatLoopRouteV1,
  BoundedChatLoopStreamOptionsV1,
  ChatLoopAppendInputV1,
  ChatLoopBudgetWrapUpV1,
  ChatLoopCompletionResultV1,
  ChatLoopConfigurationV1,
  ChatLoopPolicyV1,
  ChatLoopRunUsageV1,
  ChatLoopVerificationStatusV1,
  ChatToolEligibilityContextV1,
  ChatToolExecutionMetadataV1,
  FixtureChatLoopConfigurationV1,
  FixtureChatLoopPolicyInputV1,
  FixtureChatLoopPolicyV1,
  FixtureToolRecordV1,
  MidLoopCompactionFnV1,
  MidLoopCompactionInputV1,
  ToolImageDescriberFnV1,
  ToolImageDescriptionInputV1,
  ParentChatExecutionV1,
  RouteResolutionOptionsV1,
  TrustedChatToolExecutionMetadataV1,
  TrustedChatToolRegistryV1,
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "./chat-loop-types.js";

export class BoundedDesktopChatLoopV1 {
  #lastAssistantEventId: string | undefined;
  #lastCompletionResult: ChatLoopCompletionResultV1 | undefined;
  #lastRunUsage: ChatLoopRunUsageV1 | undefined;

  public constructor(
    private readonly dependencies: BoundedChatLoopDependenciesV1,
  ) {}

  public get lastAssistantEventId(): string | undefined {
    return this.#lastAssistantEventId;
  }

  public get lastCompletionResult(): ChatLoopCompletionResultV1 | undefined {
    return this.#lastCompletionResult;
  }

  public get lastRunUsage(): ChatLoopRunUsageV1 | undefined {
    return this.#lastRunUsage;
  }

  public get lastBudgetWrapUp(): ChatLoopBudgetWrapUpV1 | undefined {
    return this.#lastCompletionResult?.budgetWrapUp;
  }

  public get lastVerificationReason(): string | undefined {
    return this.#lastCompletionResult?.verificationReason;
  }

  public get lastVerificationStatus():
    ChatLoopVerificationStatusV1 | undefined {
    return this.#lastCompletionResult?.verificationStatus;
  }

  public async *stream(
    input: AuthenticatedDesktopChatRequestV2,
    options?: BoundedChatLoopStreamOptionsV1,
  ): AsyncGenerator<DesktopChatStreamEventV2> {
    assertAuthenticatedDesktopChatRequestV2(input);
    this.#lastAssistantEventId = undefined;
    this.#lastCompletionResult = undefined;
    const context = this.#prepareNewRun(input);
    this.#lastRunUsage = context.usage;
    options?.onRunStarted?.(context.runId);
    let intentionalFixtureInterrupt = false;
    try {
      yield* this.#continue(context, options);
    } catch (error) {
      if (error instanceof IntentionalFixtureInterruptionError) {
        intentionalFixtureInterrupt = true;
        throw error;
      }
      this.#recordTerminal(context, options?.signal, error);
      throw error;
    } finally {
      if (!intentionalFixtureInterrupt) {
        this.#recordTerminal(
          context,
          options?.signal,
          new ChatLoopCancelledError(),
        );
      }
    }
  }

  /** Main-owned, explicit-only recovery; it is never an IPC or startup path. */
  public async *resume(
    session: AuthenticatedControlPlaneSessionV2,
    runId: string,
    options?: BoundedChatLoopStreamOptionsV1,
  ): AsyncGenerator<DesktopChatStreamEventV2> {
    assertAuthenticatedControlPlaneSessionV2(session);
    if (Date.parse(session.expiresAt) <= this.dependencies.now().getTime()) {
      throw new ChatLoopFailureError(
        "session_expired",
        "Desktop chat session has expired.",
      );
    }
    const context = this.#restoreRun(session, runId);
    this.#lastAssistantEventId = undefined;
    this.#lastCompletionResult = undefined;
    this.#lastRunUsage = context.usage;
    options?.onRunStarted?.(context.runId);
    let intentionalFixtureInterrupt = false;
    try {
      yield* this.#continue(context, options);
    } catch (error) {
      if (error instanceof IntentionalFixtureInterruptionError) {
        intentionalFixtureInterrupt = true;
        throw error;
      }
      this.#recordTerminal(context, options?.signal, error);
      throw error;
    } finally {
      if (!intentionalFixtureInterrupt) {
        this.#recordTerminal(
          context,
          options?.signal,
          new ChatLoopCancelledError(),
        );
      }
    }
  }

  #prepareNewRun(input: AuthenticatedDesktopChatRequestV2): LoopRunContext {
    const { request, session, taskId } = input;
    const scope = session.scope;
    if (Date.parse(session.expiresAt) <= this.dependencies.now().getTime()) {
      throw new ChatLoopFailureError(
        "session_expired",
        "Desktop chat session has expired.",
      );
    }
    if (
      this.dependencies.policy.runStore.hasPendingRun(
        scope,
        request.conversationId,
      )
    ) {
      throw new ChatLoopFailureError(
        "prior_loop_pending",
        "A prior chat loop must be recovered or closed before another can begin.",
      );
    }
    const conversation = this.dependencies.founderState.loadConversation(
      request.conversationId,
    );
    const parent = this.dependencies.parentExecution;
    const userEvent = parent
      ? conversation
          .events(scope, request.conversationId)
          .find((event) => event.id === parent.userEventId)
      : conversation.addMessage(scope, request.conversationId, {
          content: request.prompt,
          role: "user",
          sensitivity: input.inputClassification,
          sourcePointers: [],
          sourceTrust: "user",
        });
    if (!userEvent || userEvent.type !== "conversation.message_added") {
      throw new ChatLoopFailureError(
        "conversation_anchor_missing",
        "The canonical user message is unavailable.",
      );
    }
    const anchoredUser = conversation
      .project(scope, request.conversationId)
      .find((entry) => entry.eventId === userEvent.id);
    if (!anchoredUser) {
      throw new ChatLoopFailureError(
        "conversation_anchor_missing",
        "The new conversation message could not be projected.",
      );
    }
    const anchor = anchorForProjection(request.conversationId, anchoredUser);
    const runId = `loop_${sha256(
      stableJson({
        anchor,
        conversationId: request.conversationId,
        idempotencyKey: input.idempotencyKey,
        ...(parent
          ? {
              parentAttemptId: parent.attemptId,
              parentRunId: parent.runId,
            }
          : {}),
        taskId,
      }),
    ).slice(0, 32)}`;
    const now = this.dependencies.now().toISOString();
    const budget = emptyBudget();
    const initialContext = this.dependencies.initialContext ?? [];
    const citations = uniqueCitations(
      initialContext.flatMap((entry) => entry.citations ?? []),
    );
    this.dependencies.founderState.transaction((transaction) => {
      if (!parent) {
        this.dependencies.taskEvents.appendInTransaction(transaction, session, {
          contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
          idempotencyKey: taskLedgerKey(runId, "created"),
          occurredAt: now,
          payload: {
            descriptor: {
              family: "chat_assistant",
              name: request.prompt.trim().slice(0, 120) || "Assistant task",
            },
            kind: "task.created",
            requestFingerprint: sha256(stableJson({ request, scope, taskId })),
          },
          taskId,
          type: "task.created",
        });
      }
      this.dependencies.taskEvents.appendInTransaction(transaction, session, {
        contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
        idempotencyKey: taskLedgerKey(runId, "input-classified"),
        occurredAt: now,
        payload: {
          kind: "task.progressed",
          message: `Main classified direct user input as ${input.inputClassification}.`,
        },
        taskId,
        type: "task.progressed",
      });
      if (!parent) {
        this.dependencies.founderState.saveConversationInTransaction(
          transaction,
          conversation,
          request.conversationId,
        );
      } else {
        transitionParentAttempt(
          this.dependencies.founderState,
          transaction,
          parent,
          "running",
          "active",
          now,
        );
      }
      const startedAtEpochMs = Date.parse(now);
      const turnContextSnapshot = prepareTurnContextSnapshot(
        this.dependencies,
        {
          anchorEventId: anchor.eventId,
          conversation,
          conversationId: request.conversationId,
          initialContext: initialContext.map((entry) => ({
            classification: entry.classification,
            message: entry.message,
          })),
          runId,
          scope,
          startedAtEpochMs,
        },
      );
      this.dependencies.policy.runStore.appendInTransaction(transaction, {
        budget,
        conversationId: request.conversationId,
        idempotencyKey: loopLedgerKey(runId, 1, "prepared"),
        occurredAt: now,
        payload: {
          anchor,
          ...(turnContextSnapshot.persistableContextMessages.length > 0
            ? {
                contextMessages: turnContextSnapshot.persistableContextMessages,
              }
            : {}),
          inputFingerprint: sha256(
            stableJson({
              classification: input.inputClassification,
              prompt: request.prompt,
              scope,
            }),
          ),
          kind: "run.prepared",
          localTimeLine: turnContextSnapshot.turnLocalTimeLine,
          ...(parent
            ? {
                parentChatAttemptId: parent.attemptId,
                parentChatRunId: parent.runId,
              }
            : {}),
        },
        round: 1,
        runId,
        scope,
        state: "preparing",
        taskId,
        type: "run.prepared",
      });
    });
    const startedAtEpochMs = Date.parse(now);
    const preparedEvent = this.dependencies.policy.runStore
      .events(scope, runId)
      .find((event) => event.payload.kind === "run.prepared");
    const persistedContext =
      preparedEvent?.payload.kind === "run.prepared"
        ? preparedEvent.payload.contextMessages
        : undefined;
    const persistedTimeLine =
      preparedEvent?.payload.kind === "run.prepared"
        ? preparedEvent.payload.localTimeLine
        : undefined;
    const turnContextSnapshot = prepareTurnContextSnapshot(this.dependencies, {
      anchorEventId: anchor.eventId,
      conversation,
      conversationId: request.conversationId,
      initialContext: initialContext.map((entry) => ({
        classification: entry.classification,
        message: entry.message,
      })),
      runId,
      scope,
      startedAtEpochMs,
    });
    return {
      anchor,
      artifactLocators: [],
      budget,
      citations: [...citations],
      classification: input.inputClassification,
      conversation,
      frozenTurnContextMessages:
        persistedContext &&
        persistedContext.length ===
          turnContextSnapshot.frozenTurnContextMessages.length
          ? persistedContext
          : turnContextSnapshot.frozenTurnContextMessages,
      initialContext,
      input,
      monotonicStartedAt: this.dependencies.policy.monotonicNowMs(),
      partialText: "",
      requestId:
        parent?.requestId ?? `chat_${sha256(`${runId}:stream`).slice(0, 32)}`,
      round: 0,
      runId,
      sequence: 1,
      started: false,
      startedAtEpochMs,
      steeringByAfterRound: new Map(),
      steeringNoteCount: 0,
      stopHookContinuations: 0,
      turnLocalTimeLine:
        persistedTimeLine ?? turnContextSnapshot.turnLocalTimeLine,
      announceRoute: false,
      citationRepairAttempts: 0,
      dispatchAttempt: 0,
      failedRoutes: [],
      responseResetEmitted: false,
      toolResultImages: new Map(),
      toolResultImageDescriptions: new Map(),
      usage: emptyRunUsage(),
      webEvidenceUsed: false,
      toolExecutionDurationMs: 0,
      toolRounds: 0,
    };
  }

  #restoreRun(
    session: AuthenticatedControlPlaneSessionV2,
    runId: string,
  ): LoopRunContext {
    const events = this.dependencies.policy.runStore.events(
      session.scope,
      runId,
    );
    const prepared = events[0];
    if (!prepared) {
      throw new ChatLoopFailureError(
        "recovery_missing_run",
        "Chat loop recovery record is unavailable.",
      );
    }
    const preparedPayload = prepared.payload;
    if (preparedPayload.kind !== "run.prepared") {
      throw new ChatLoopFailureError(
        "recovery_missing_run",
        "Chat loop recovery record is unavailable.",
      );
    }
    if (isTerminalRun(events.at(-1))) {
      throw new ChatLoopFailureError(
        "recovery_terminal_run",
        "A terminal chat loop cannot be replayed.",
      );
    }
    if (
      elapsedSince(
        Date.parse(prepared.occurredAt),
        this.dependencies.now().getTime(),
      ) >= this.dependencies.policy.limits.maxWallClockMs
    ) {
      this.#failUnsafeRecovery(session, events, "wall_clock_limit");
      throw new ChatLoopFailureError(
        "wall_clock_limit",
        "The chat loop reached its wall-clock limit.",
      );
    }
    const lastDispatch = [...events]
      .reverse()
      .find((event) => event.payload.kind === "round.dispatch_intent");
    const completedRounds = completedRoundTranscripts(events);
    const latestRound = completedRounds.at(-1);
    if (
      !lastDispatch ||
      lastDispatch.payload.kind !== "round.dispatch_intent" ||
      !latestRound ||
      lastDispatch.round !== latestRound.round
    ) {
      this.#failUnsafeRecovery(session, events, "recovery_incomplete_boundary");
      throw new ChatLoopFailureError(
        "recovery_incomplete_boundary",
        "Chat loop recovery fails closed at an incomplete provider or tool boundary.",
      );
    }
    const conversation = this.dependencies.founderState.loadConversation(
      prepared.conversationId,
    );
    this.dependencies.founderState.assertConversationContinuation(
      prepared.conversationId,
    );
    const anchored = conversation
      .project(session.scope, prepared.conversationId)
      .find((entry) => entry.eventId === preparedPayload.anchor.eventId);
    if (
      !anchored ||
      !isAnchorActive(preparedPayload.anchor, anchored) ||
      !conversation
        .recentWindow(session.scope, prepared.conversationId, 16)
        .some((entry) => entry.eventId === preparedPayload.anchor.eventId)
    ) {
      this.#failUnsafeRecovery(session, events, "recovery_anchor_invalid");
      throw new ChatLoopFailureError(
        "recovery_anchor_invalid",
        "Chat loop recovery cannot verify the active conversation anchor.",
      );
    }
    const lastRecoveryState = events.at(-1)?.state;
    if (lastRecoveryState !== "model_continuation") {
      this.dependencies.founderState.transaction((transaction) => {
        const budget = events.at(-1)?.budget ?? latestRound.budget;
        if (lastRecoveryState !== "tool_results_ready") {
          this.dependencies.policy.runStore.appendInTransaction(transaction, {
            budget,
            conversationId: prepared.conversationId,
            idempotencyKey: loopLedgerKey(
              runId,
              latestRound.round,
              "results-ready-recovery",
            ),
            occurredAt: this.dependencies.now().toISOString(),
            payload: { kind: "round.results_ready" },
            round: latestRound.round,
            runId,
            scope: session.scope,
            state: "tool_results_ready",
            taskId: prepared.taskId,
            type: "round.results_ready",
          });
        }
        this.dependencies.policy.runStore.appendInTransaction(transaction, {
          budget,
          conversationId: prepared.conversationId,
          idempotencyKey: loopLedgerKey(
            runId,
            latestRound.round,
            "continuation-recovery",
          ),
          occurredAt: this.dependencies.now().toISOString(),
          payload: { kind: "round.continuation_ready" },
          round: latestRound.round,
          runId,
          scope: session.scope,
          state: "model_continuation",
          taskId: prepared.taskId,
          type: "round.continuation_ready",
        });
      });
    }
    const recoveredClassification = latestRound.messages.reduce(
      (current, entry) => maxClassification(current, entry.classification),
      maxClassification(
        anchored.message.sensitivity,
        lastDispatch.payload.classification,
      ),
    );
    const input: AuthenticatedDesktopChatRequestV2 = {
      idempotencyKey: taskLedgerKey(runId, "resume"),
      inputClassification: anchored.message.sensitivity,
      request: {
        contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
        conversationId: prepared.conversationId,
        modelRoute: lastDispatch.payload.route.model,
        prompt: anchored.message.content,
      },
      session,
      taskId: prepared.taskId,
    };
    const current = this.dependencies.policy.runStore.events(
      session.scope,
      runId,
    );
    const initialContext = this.dependencies.initialContext ?? [];
    const recoveredBudget = current.at(-1)?.budget ?? emptyBudget();
    const hasPriorToolState = events.some(
      (event) =>
        event.payload.kind === "tool.completed" ||
        event.payload.kind === "tool.failed",
    );
    const handoverMessage = hasPriorToolState
      ? buildVerificationAwareHandoverMessage(
          events,
          input.request.prompt,
          runId,
          this.dependencies.now().toISOString(),
          recoveredClassification,
        )
      : undefined;
    return {
      anchor: preparedPayload.anchor,
      artifactLocators: [],
      budget: recoveredBudget,
      citations: [
        ...uniqueCitations(
          initialContext.flatMap((entry) => entry.citations ?? []),
        ),
      ],
      classification: recoveredClassification,
      conversation,
      // Leave `frozenTurnContextMessages` unset on resume so Round 1 rebuilds
      // active non-system context (including pictures and any non-persisted
      // notes) cleanly while system rules stay anchored at the top.
      ...(handoverMessage ? { handoverMessage } : {}),
      initialContext,
      input,
      monotonicStartedAt: this.dependencies.policy.monotonicNowMs(),
      partialText: "",
      requestId: `chat_${sha256(`${runId}:resume`).slice(0, 32)}`,
      round: lastDispatch.round,
      routeIdentity: lastDispatch.payload.route,
      runId,
      sequence: 1,
      started: false,
      startedAtEpochMs: Date.parse(prepared.occurredAt),
      steeringByAfterRound: new Map(),
      steeringNoteCount: 0,
      stopHookContinuations: 0,
      ...(preparedPayload.localTimeLine !== undefined
        ? { turnLocalTimeLine: preparedPayload.localTimeLine }
        : {}),
      announceRoute: false,
      citationRepairAttempts: 0,
      dispatchAttempt: 0,
      failedRoutes: [],
      responseResetEmitted: false,
      toolResultImages: new Map(),
      toolResultImageDescriptions: new Map(),
      usage: {
        completionTokens: recoveredBudget.completionTokens,
        promptTokens: recoveredBudget.promptTokens,
        totalTokens: recoveredBudget.totalTokens,
      },
      webEvidenceUsed: events.some(
        (event) =>
          event.payload.kind === "tool.started" &&
          event.payload.toolName.startsWith("web."),
      ),
      toolExecutionDurationMs: totalToolDuration(events),
      toolRounds: completedRounds.length,
    };
  }

  async *#continue(
    context: LoopRunContext,
    options?: BoundedChatLoopStreamOptionsV1,
  ): AsyncGenerator<DesktopChatStreamEventV2> {
    let retriedEmptyReply = false;
    /** Set while looking for another model after one answered with nothing. */
    let emptyReplyError: unknown;
    while (true) {
      checkCancelled(options?.signal);
      if (context.round > 0 && context.dispatchAttempt === 0) {
        drainSteeringNotes(
          context,
          options?.consumeSteeringNotes,
          options?.classifySteeringNote ??
            this.dependencies.classifySteeringNote,
        );
      }
      const prevRoute = context.route;
      const prevRouteIdentity = context.routeIdentity;
      const prevRound = context.round;
      let dispatch: PreparedDispatch;
      try {
        dispatch = await prepareModelDispatch(
          this.dependencies,
          context,
          options?.signal,
          (ctx) => this.#assertActiveAnchor(ctx),
          (ctx) => this.#remainingWallClockMs(ctx),
        );
      } catch (error) {
        // If a fresh-eyes model rotation found no alternate provider, restore
        // the original route and round and continue with the step-back hint
        // instead of failing the run.
        const isNoAltRoute =
          (error instanceof ChatLoopFailureError &&
            error.code === "provider_failed") ||
          (error instanceof TypeError &&
            /no (?:other |approved )?(?:eligible )?(?:model|provider)/iu.test(
              error.message,
            ));
        if (
          context.freshEyesRouteChangePending &&
          isNoAltRoute &&
          context.failedRoutes.length > 0 &&
          options?.signal?.aborted !== true
        ) {
          context.failedRoutes.pop();
          context.route = prevRoute;
          context.routeIdentity = prevRouteIdentity;
          context.round = prevRound;
          context.freshEyesRouteChangePending = false;
          context.announceRoute = false;
          dispatch = await prepareModelDispatch(
            this.dependencies,
            context,
            options?.signal,
            (ctx) => this.#assertActiveAnchor(ctx),
            (ctx) => this.#remainingWallClockMs(ctx),
          );
        } else if (
          emptyReplyError !== undefined &&
          options?.signal?.aborted !== true
        ) {
          // Auto had no other model to turn to, so the same one is asked once
          // more, to answer instead of thinking.
          if (retriedEmptyReply) throw emptyReplyError;
          retriedEmptyReply = true;
          context.failedRoutes.pop();
          context.route = prevRoute;
          context.routeIdentity = prevRouteIdentity;
          context.round = prevRound;
          context.announceRoute = false;
          context.handoverMessage = undefined;
          context.retryEmptyReply = true;
          dispatch = await prepareModelDispatch(
            this.dependencies,
            context,
            options?.signal,
            (ctx) => this.#assertActiveAnchor(ctx),
            (ctx) => this.#remainingWallClockMs(ctx),
          );
        } else {
          throw error;
        }
      }
      emptyReplyError = undefined;
      context.freshEyesRouteChangePending = false;
      if (!context.started || context.announceRoute) {
        const first = !context.started;
        context.started = true;
        context.announceRoute = false;
        yield this.#event({
          conversationId: context.input.request.conversationId,
          occurredAt: this.dependencies.now().toISOString(),
          requestId: context.requestId,
          route: {
            model: dispatch.route.model,
            profileId: dispatch.route.profileId,
            provider: dispatch.route.provider,
            reason: dispatch.route.reason,
          },
          sequence: context.sequence++,
          taskId: context.input.taskId,
          type: "chat.routed",
        });
        if (first)
          yield this.#event({
            conversationId: context.input.request.conversationId,
            occurredAt: this.dependencies.now().toISOString(),
            requestId: context.requestId,
            sequence: context.sequence++,
            taskId: context.input.taskId,
            type: "chat.started",
          });
      }
      let providerCompletion: ModelCompletedEvent | undefined;
      let streamedThinking: ThinkingContentBlock | undefined;
      let streamedToUser = false;
      let streamedVisibleTextToUser = false;
      const partialTextBeforeRound = context.partialText;
      try {
        for await (const item of this.#collectProviderCompletion(
          context,
          dispatch.request,
          options?.signal,
          dispatch,
        )) {
          if (item.kind === "delta") {
            // A round's first text starts a new paragraph when an earlier
            // round's note ended mid-line, so "…first." and "The search…"
            // never run together.
            const text =
              !streamedToUser &&
              context.partialText.length > 0 &&
              !/\s$/u.test(context.partialText) &&
              !/^\s/u.test(item.text)
                ? `\n\n${item.text}`
                : item.text;
            streamedToUser = true;
            if (item.text.trim().length > 0) {
              streamedVisibleTextToUser = true;
              context.preservedPartialText = undefined;
            }
            context.partialText = boundedPartialText(
              context.partialText + text,
            );
            yield this.#event({
              content: text,
              conversationId: context.input.request.conversationId,
              occurredAt: this.dependencies.now().toISOString(),
              requestId: context.requestId,
              sequence: context.sequence++,
              taskId: context.input.taskId,
              type: "chat.delta",
            });
          } else if (item.kind === "thinking_delta") {
            if (item.text.length > 0) {
              options?.onThinkingDelta?.(item.text);
              if (
                this.dependencies.onThinkingDelta &&
                this.dependencies.onThinkingDelta !== options?.onThinkingDelta
              ) {
                this.dependencies.onThinkingDelta(item.text);
              }
            }
          } else {
            providerCompletion = item.completion;
            streamedThinking = item.streamedThinking;
          }
        }
        if (
          providerCompletion &&
          !context.repairDraft &&
          isAutoModelRoute(context.input.request.modelRoute) &&
          !providerCompletion.content.some(
            (block) =>
              block.type === "tool_call" ||
              (block.type === "text" && block.text.trim()),
          )
        ) {
          throw new ChatLoopFailureError(
            "provider_empty_final",
            "Provider completed without a final response.",
            true,
          );
        }
      } catch (error) {
        if (
          isRecoverableToolProtocolError(error) &&
          options?.signal?.aborted !== true &&
          (context.toolProtocolRetriesInRound ?? 0) < 2 &&
          context.dispatchAttempt < MAX_ROUTE_FALLBACKS + 3
        ) {
          this.dependencies.policy.runStore.append({
            budget: context.budget,
            conversationId: context.input.request.conversationId,
            idempotencyKey: loopLedgerKey(
              context.runId,
              dispatch.round,
              `dispatch-failed-${context.dispatchAttempt}`,
            ),
            occurredAt: this.dependencies.now().toISOString(),
            payload: {
              errorCode: "unavailable",
              kind: "round.dispatch_failed",
              requestId: dispatch.request.id,
            },
            round: dispatch.round,
            runId: context.runId,
            scope: context.input.session.scope,
            state: "model_running",
            taskId: context.input.taskId,
            type: "round.dispatch_failed",
          });
          if (streamedToUser) {
            context.partialText = partialTextBeforeRound;
            if (partialTextBeforeRound.length === 0) {
              yield this.#event({
                conversationId: context.input.request.conversationId,
                occurredAt: this.dependencies.now().toISOString(),
                requestId: context.requestId,
                sequence: context.sequence++,
                taskId: context.input.taskId,
                type: "chat.response_reset",
              });
            }
          }
          const offeredNames = (dispatch.request.tools ?? [])
            .map((tool) => tool.name)
            .slice(0, 40);
          context.toolProtocolCorrection = isTruncatedToolCallError(error)
            ? "Your previous tool call was cut off or exceeded the single-reply output limit (usually because a single file write was too large for one response). Do NOT write a huge file in one code.edit call (full-file write): split large modules into smaller focused helper files (~200-350 lines each) or make smaller targeted code.replace edits, then continue."
            : offeredNames.length > 0
              ? `Your previous response emitted an invalid or unavailable tool call. Only call tools from the offered tool list (${offeredNames.join(", ")}), or reply directly if no tool is needed. Retry this step now.`
              : "Your previous response emitted an invalid or unavailable tool call. No tools are available for this step — reply directly to the user.";
          context.toolProtocolRetriesInRound =
            (context.toolProtocolRetriesInRound ?? 0) + 1;
          context.dispatchAttempt += 1;
          context.round = dispatch.round - 1;
          continue;
        }
        if (
          !streamedVisibleTextToUser &&
          isContextLengthError(error) &&
          options?.signal?.aborted !== true &&
          (context.contextLengthRetriesInRound ?? 0) < 2 &&
          (dispatch.round > 1 || (context.emergencyPruneLevel ?? 0) === 0) &&
          context.dispatchAttempt < MAX_ROUTE_FALLBACKS + 5
        ) {
          this.dependencies.policy.runStore.append({
            budget: context.budget,
            conversationId: context.input.request.conversationId,
            idempotencyKey: loopLedgerKey(
              context.runId,
              dispatch.round,
              `dispatch-context-prune-${context.dispatchAttempt}`,
            ),
            occurredAt: this.dependencies.now().toISOString(),
            payload: {
              errorCode: "unavailable",
              kind: "round.dispatch_failed",
              requestId: dispatch.request.id,
            },
            round: dispatch.round,
            runId: context.runId,
            scope: context.input.session.scope,
            state: "model_running",
            taskId: context.input.taskId,
            type: "round.dispatch_failed",
          });
          if (streamedToUser) {
            context.partialText = partialTextBeforeRound;
            if (partialTextBeforeRound.length === 0) {
              yield this.#event({
                conversationId: context.input.request.conversationId,
                occurredAt: this.dependencies.now().toISOString(),
                requestId: context.requestId,
                sequence: context.sequence++,
                taskId: context.input.taskId,
                type: "chat.response_reset",
              });
            }
          }
          context.emergencyPruneLevel = (context.emergencyPruneLevel ?? 0) + 1;
          context.contextLengthRetriesInRound =
            (context.contextLengthRetriesInRound ?? 0) + 1;
          context.dispatchAttempt += 1;
          context.round = dispatch.round - 1;
          continue;
        }
        const failure = streamedVisibleTextToUser
          ? undefined
          : fallbackFailureCode(error);
        const errorStatus = getErrorStatus(error);
        const errorMessage = error instanceof Error ? error.message : "";
        const classifiedFailure = classifyExecutionFailureV1(error);
        const isTransientRateLimit =
          dispatch.round > 1 &&
          failure === "rate_limited" &&
          classifiedFailure.category === "rate_limiting" &&
          !(
            error instanceof ChatLoopFailureError && error.retryable === false
          ) &&
          errorStatus !== 402;
        const isTransientNetwork = failure === "network";
        const isTransientUnavailable =
          failure === "unavailable" &&
          (errorStatus === 408 ||
            (errorStatus !== undefined &&
              errorStatus >= 500 &&
              errorStatus < 600) ||
            (error instanceof ChatLoopFailureError &&
              error.retryable &&
              (dispatch.round > 1 || error.code !== "provider_empty_final")) ||
            (errorStatus === undefined &&
              !(error instanceof ChatLoopFailureError) &&
              /\bstatus\s+5\d\d\b|timed out|timeout|overloaded|provider emitted an in-stream error|provider returned an empty streaming response|provider stream ended without a terminal event|provider request failed: (?:unavailable|provider)/iu.test(
                errorMessage,
              )));
        const isEmptyReply =
          error instanceof ChatLoopFailureError &&
          error.code === "provider_empty_final";
        const transientBackoffSchedule = isTransientRateLimit
          ? ([3_000, 6_000, 12_000, 20_000, 30_000] as const)
          : isEmptyReply && isTransientUnavailable
            ? // Asking the same model again and again only wastes time.
              ([1_000] as const)
            : dispatch.round === 1 && looksOfflineV1(error)
              ? // Offline, with nothing done yet: say so quickly. Work under way
                // still waits longer, in case the connection comes back.
                ([1_000] as const)
              : isTransientNetwork || isTransientUnavailable
                ? ([1_000, 3_000, 6_000] as const)
                : undefined;
        const retryIndex = context.rateLimitRetriesInRound ?? 0;
        const rawRetryAfterMs =
          error && typeof error === "object" && "retryAfterMs" in error
            ? Number((error as { retryAfterMs: unknown }).retryAfterMs)
            : undefined;
        const providerRetryAfterMs =
          typeof rawRetryAfterMs === "number" &&
          Number.isFinite(rawRetryAfterMs) &&
          rawRetryAfterMs > 0
            ? Math.min(35_000, Math.max(1_000, Math.round(rawRetryAfterMs)))
            : undefined;
        const scheduledBackoffMs =
          transientBackoffSchedule &&
          retryIndex < transientBackoffSchedule.length
            ? Math.min(
                35_000,
                Math.max(
                  transientBackoffSchedule[retryIndex]!,
                  providerRetryAfterMs ?? 0,
                ),
              )
            : undefined;
        if (
          scheduledBackoffMs !== undefined &&
          options?.signal?.aborted !== true &&
          this.#remainingWallClockMs(context) > scheduledBackoffMs + 2_000
        ) {
          const retryNumber = retryIndex + 1;
          const backoffMs = scheduledBackoffMs;
          const retryErrorCode = isTransientRateLimit
            ? "rate_limited"
            : isTransientNetwork
              ? "network"
              : "unavailable";
          if (streamedToUser && !streamedVisibleTextToUser) {
            context.partialText = partialTextBeforeRound;
            if (partialTextBeforeRound.length === 0) {
              yield this.#event({
                conversationId: context.input.request.conversationId,
                occurredAt: this.dependencies.now().toISOString(),
                requestId: context.requestId,
                sequence: context.sequence++,
                taskId: context.input.taskId,
                type: "chat.response_reset",
              });
            }
          }
          this.dependencies.policy.runStore.append({
            budget: context.budget,
            conversationId: context.input.request.conversationId,
            idempotencyKey: loopLedgerKey(
              context.runId,
              dispatch.round,
              `dispatch-ratelimit-retry-${context.dispatchAttempt}`,
            ),
            occurredAt: this.dependencies.now().toISOString(),
            payload: {
              errorCode: retryErrorCode,
              kind: "round.dispatch_failed",
              requestId: dispatch.request.id,
            },
            round: dispatch.round,
            runId: context.runId,
            scope: context.input.session.scope,
            state: "model_running",
            taskId: context.input.taskId,
            type: "round.dispatch_failed",
          });
          if (this.dependencies.sleep) {
            await this.dependencies.sleep(backoffMs, options?.signal);
          } else {
            await new Promise<void>((resolve, reject) => {
              const onAbort = () => {
                clearTimeout(timer);
                reject(new ChatLoopCancelledError());
              };
              const timer = setTimeout(() => {
                options?.signal?.removeEventListener("abort", onAbort);
                resolve();
              }, backoffMs);
              if (options?.signal) {
                if (options.signal.aborted) {
                  onAbort();
                } else {
                  options.signal.addEventListener("abort", onAbort, {
                    once: true,
                  });
                }
              }
            });
          }
          context.rateLimitRetriesInRound = retryNumber;
          context.retryEmptyReply = isEmptyReply;
          context.dispatchAttempt += 1;
          context.round = dispatch.round - 1;
          continue;
        }
        if (
          !failure ||
          options?.signal?.aborted === true ||
          context.failedRoutes.length >= MAX_ROUTE_FALLBACKS
        )
          throw error;
        if (streamedToUser && !streamedVisibleTextToUser) {
          context.partialText = partialTextBeforeRound;
          if (partialTextBeforeRound.length === 0) {
            yield this.#event({
              conversationId: context.input.request.conversationId,
              occurredAt: this.dependencies.now().toISOString(),
              requestId: context.requestId,
              sequence: context.sequence++,
              taskId: context.input.taskId,
              type: "chat.response_reset",
            });
          }
        }
        // Nothing reached the person yet, so the round is sent again on the
        // next route; the ledger records why, and the stream says which
        // model answers instead.
        this.dependencies.policy.runStore.append({
          budget: context.budget,
          conversationId: context.input.request.conversationId,
          idempotencyKey: loopLedgerKey(
            context.runId,
            dispatch.round,
            `dispatch-failed-${context.dispatchAttempt}`,
          ),
          occurredAt: this.dependencies.now().toISOString(),
          payload: {
            errorCode: failure,
            kind: "round.dispatch_failed",
            requestId: dispatch.request.id,
          },
          round: dispatch.round,
          runId: context.runId,
          scope: context.input.session.scope,
          state: "model_running",
          taskId: context.input.taskId,
          type: "round.dispatch_failed",
        });
        context.failedRoutes.push({
          model: dispatch.route.model,
          provider: dispatch.route.provider,
        });
        const ledgerEvents = this.dependencies.policy.runStore.events(
          context.input.session.scope,
          context.runId,
        );
        if (
          dispatch.round > 1 ||
          ledgerEvents.some(
            (event) =>
              event.payload.kind === "tool.completed" ||
              event.payload.kind === "tool.failed",
          )
        ) {
          context.handoverMessage = buildVerificationAwareHandoverMessage(
            ledgerEvents,
            context.input.request.prompt,
            context.runId,
            this.dependencies.now().toISOString(),
            context.classification,
          );
        }
        context.rateLimitRetriesInRound = 0;
        context.retryEmptyReply = false;
        emptyReplyError = isEmptyReply ? error : undefined;
        context.dispatchAttempt += 1;
        context.round = dispatch.round - 1;
        context.announceRoute = true;
        continue;
      }
      context.dispatchAttempt = 0;
      context.rateLimitRetriesInRound = 0;
      context.contextLengthRetriesInRound = 0;
      if ((context.emergencyPruneLevel ?? 0) > 1) {
        context.emergencyPruneLevel = 1;
      }
      context.toolProtocolCorrection = undefined;
      context.toolProtocolRetriesInRound = 0;
      context.loopRecoveryHint = undefined;
      checkCancelled(options?.signal);
      if (!providerCompletion) {
        throw new ChatLoopFailureError(
          "provider_incomplete",
          "Provider stream ended before a final response.",
        );
      }
      const providerAssistant = assistantMessageForCompletion(
        context.runId,
        dispatch.round,
        providerCompletion,
        streamedThinking,
      );
      const restoredDraft =
        context.repairDraft &&
        (providerCompletion.finishReason === "stop" ||
          providerCompletion.finishReason === "length") &&
        !providerAssistant.content.some(
          (block) => block.type === "tool_call",
        ) &&
        !textFromAssistant(providerAssistant) &&
        !streamedToUser
          ? context.repairDraft
          : undefined;
      const assistant = restoredDraft
        ? assistantWithFinalText(providerAssistant, restoredDraft)
        : providerAssistant;
      const rawCalls = assistant.content.filter(
        (block): block is ModelToolCallContentBlock =>
          block.type === "tool_call",
      );
      const ignoredWrapUpToolCalls =
        Boolean(context.budgetWrapUp) && rawCalls.length > 0;
      const rawTextOnWrapUp = ignoredWrapUpToolCalls
        ? textFromAssistant(assistant)
        : "";
      const usedFallbackHandoff =
        ignoredWrapUpToolCalls && rawTextOnWrapUp.trim().length === 0;
      const effectiveAssistant = ignoredWrapUpToolCalls
        ? assistantWithFinalText(
            assistant,
            usedFallbackHandoff
              ? fallbackBudgetWrapUpHandoff(this.dependencies, context)
              : rawTextOnWrapUp,
          )
        : assistant;
      const calls = ignoredWrapUpToolCalls ? [] : rawCalls;
      if (!ignoredWrapUpToolCalls) {
        assertNewCallIds(this.dependencies, context, calls);
        if (
          calls.length > this.dependencies.policy.limits.maxToolCallsPerRound
        ) {
          throw new ChatLoopFailureError(
            "tool_round_limit",
            "The model proposed too many tool calls in one round.",
          );
        }
        if (
          context.budget.toolCalls + calls.length >
          this.dependencies.policy.limits.maxToolCalls
        ) {
          throw new ChatLoopFailureError(
            "tool_total_limit",
            "The chat loop reached its tool-call limit.",
          );
        }
      }
      let providerUsage: ReturnType<typeof boundedProviderUsage>;
      try {
        providerUsage = boundedProviderUsage(
          context,
          dispatch,
          providerCompletion,
          this.dependencies.policy.limits,
        );
      } catch (error) {
        const remainingRunCompletionTokens =
          this.dependencies.policy.limits.maxCompletionTokens -
          context.budget.completionTokens;
        if (
          error instanceof ChatLoopFailureError &&
          error.code === "provider_budget_exceeded" &&
          !streamedVisibleTextToUser &&
          options?.signal?.aborted !== true &&
          calls.length > 0 &&
          dispatch.maxCompletionTokens === MAX_COMPLETION_TOKENS_PER_ROUND &&
          remainingRunCompletionTokens > MAX_COMPLETION_TOKENS_PER_ROUND &&
          (context.toolProtocolRetriesInRound ?? 0) < 2 &&
          context.dispatchAttempt < MAX_ROUTE_FALLBACKS + 3
        ) {
          this.dependencies.policy.runStore.append({
            budget: context.budget,
            conversationId: context.input.request.conversationId,
            idempotencyKey: loopLedgerKey(
              context.runId,
              dispatch.round,
              `dispatch-oversized-round-${context.dispatchAttempt}`,
            ),
            occurredAt: this.dependencies.now().toISOString(),
            payload: {
              errorCode: "unavailable",
              kind: "round.dispatch_failed",
              requestId: dispatch.request.id,
            },
            round: dispatch.round,
            runId: context.runId,
            scope: context.input.session.scope,
            state: "model_running",
            taskId: context.input.taskId,
            type: "round.dispatch_failed",
          });
          if (streamedToUser) {
            context.partialText = partialTextBeforeRound;
            if (partialTextBeforeRound.length === 0) {
              yield this.#event({
                conversationId: context.input.request.conversationId,
                occurredAt: this.dependencies.now().toISOString(),
                requestId: context.requestId,
                sequence: context.sequence++,
                taskId: context.input.taskId,
                type: "chat.response_reset",
              });
            }
          }
          context.toolProtocolCorrection =
            "Your previous response exceeded the single-turn output size limit. Do NOT write huge files or batch many large file writes in one turn: split large modules into smaller focused files (~200-350 lines each) and emit at most 1-2 code.edit (full-file write) or targeted code.replace calls per turn, then continue.";
          context.toolProtocolRetriesInRound =
            (context.toolProtocolRetriesInRound ?? 0) + 1;
          context.dispatchAttempt += 1;
          context.round = dispatch.round - 1;
          continue;
        }
        throw error;
      }
      context.budget = applyModelUsage(
        context.budget,
        providerUsage,
        this.dependencies.estimateCostUsdCents?.(
          dispatch.route,
          providerUsage,
        ) ?? 0,
        this.dependencies.policy.limits,
      );
      context.usage = accumulateRunUsage(context.usage, providerUsage);
      this.#lastRunUsage = context.usage;
      options?.onRunUsage?.(context.usage);
      if (
        this.dependencies.onRunUsage &&
        this.dependencies.onRunUsage !== options?.onRunUsage
      ) {
        this.dependencies.onRunUsage(context.usage);
      }
      let precomputedFinal:
        | {
            readonly citationCheck: ReturnType<typeof inspectCitationMarkers>;
            readonly completionText: string;
            readonly needsRepair: boolean;
            readonly recordedAssistant: CanonicalMessage;
          }
        | undefined;
      const lengthLimited =
        providerCompletion.finishReason === "length" && calls.length === 0;
      if (
        (ignoredWrapUpToolCalls ||
          providerCompletion.finishReason === "stop" ||
          lengthLimited) &&
        calls.length === 0
      ) {
        const rawFinalText = textFromAssistant(effectiveAssistant);
        if (rawFinalText.trim()) {
          const groundingCitations = context.citations;
          let completionText = normalizeKnownCitationUrls(
            rawFinalText,
            groundingCitations,
          );
          let citationCheck = inspectCitationMarkers(
            completionText,
            groundingCitations,
          );
          let needsRepair = false;
          const stripAndAttachCitations =
            this.dependencies.policy.citationRepairMode === "strip_and_attach";
          if (context.webEvidenceUsed) {
            if (stripAndAttachCitations) {
              if (citationCheck.invalid.length > 0) {
                completionText = normalizeKnownCitationUrls(
                  rawFinalText,
                  groundingCitations,
                );
                completionText = stripUnknownCitationMarkers(
                  completionText,
                  groundingCitations,
                );
                citationCheck = inspectCitationMarkers(
                  completionText,
                  groundingCitations,
                );
              }
              if (
                citationCheck.citations.length === 0 &&
                groundingCitations.length > 0
              ) {
                citationCheck = {
                  citations: groundingCitations.slice(0, 6),
                  invalid: [],
                };
              }
            } else if (
              citationCheck.invalid.length > 0 ||
              citationCheck.citations.length === 0
            ) {
              if (
                !lengthLimited &&
                !context.budgetWrapUp &&
                context.citationRepairAttempts < 1
              ) {
                needsRepair = true;
              } else {
                completionText = normalizeKnownCitationUrls(
                  rawFinalText,
                  groundingCitations,
                );
                completionText = stripUnknownCitationMarkers(
                  completionText,
                  groundingCitations,
                );
                citationCheck = inspectCitationMarkers(
                  completionText,
                  groundingCitations,
                );
              }
            }
          } else if (citationCheck.invalid.length > 0) {
            completionText = stripUnknownCitationMarkers(
              rawFinalText,
              context.citations,
            );
            citationCheck = inspectCitationMarkers(
              completionText,
              context.citations,
            );
          }
          const recordedAssistant =
            !needsRepair && completionText !== rawFinalText
              ? assistantWithFinalText(effectiveAssistant, completionText)
              : effectiveAssistant;
          precomputedFinal = {
            citationCheck,
            completionText,
            needsRepair,
            recordedAssistant,
          };
        }
      }
      const recordedCompletion =
        precomputedFinal?.recordedAssistant ??
        (effectiveAssistant.content.length === 0
          ? assistantWithFinalText(
              effectiveAssistant,
              "[Provider returned no assistant content.]",
            )
          : effectiveAssistant);
      this.dependencies.policy.runStore.append({
        budget: context.budget,
        conversationId: context.input.request.conversationId,
        idempotencyKey: loopLedgerKey(
          context.runId,
          dispatch.round,
          "response",
        ),
        occurredAt: this.dependencies.now().toISOString(),
        payload: {
          completion: recordedCompletion,
          kind: "round.response_recorded",
          responseClassification: dispatch.classification,
          responseHash: sha256(stableJson(recordedCompletion)),
          usage: {
            completionTokens: providerUsage.completionTokens,
            promptTokens: providerUsage.promptTokens,
            totalTokens: providerUsage.totalTokens,
          },
        },
        round: dispatch.round,
        runId: context.runId,
        scope: context.input.session.scope,
        state: "model_response_recorded",
        taskId: context.input.taskId,
        type: "round.response_recorded",
      });
      context.classification = maxClassification(
        context.classification,
        dispatch.classification,
      );
      context.stopHookFeedback = undefined;
      context.retryEmptyReply = false;
      if (
        ignoredWrapUpToolCalls ||
        providerCompletion.finishReason === "stop" ||
        lengthLimited
      ) {
        if (calls.length > 0) {
          throw new ChatLoopFailureError(
            "provider_finish_mismatch",
            "Provider returned tool calls with a final response.",
          );
        }
        const finalText = textFromAssistant(effectiveAssistant);
        if (!finalText || !precomputedFinal) {
          if (
            !isAutoModelRoute(context.input.request.modelRoute) &&
            !streamedVisibleTextToUser &&
            !retriedEmptyReply &&
            dispatch.round < this.dependencies.policy.limits.maxModelRounds
          ) {
            retriedEmptyReply = true;
            if (streamedToUser) {
              context.partialText = partialTextBeforeRound;
              if (partialTextBeforeRound.length === 0) {
                yield this.#event({
                  conversationId: context.input.request.conversationId,
                  occurredAt: this.dependencies.now().toISOString(),
                  requestId: context.requestId,
                  sequence: context.sequence++,
                  taskId: context.input.taskId,
                  type: "chat.response_reset",
                });
              }
            }
            context.retryEmptyReply = true;
            this.dependencies.policy.runStore.append({
              budget: context.budget,
              conversationId: context.input.request.conversationId,
              idempotencyKey: loopLedgerKey(
                context.runId,
                dispatch.round,
                "retry-empty-reply",
              ),
              occurredAt: this.dependencies.now().toISOString(),
              payload: { kind: "round.continuation_ready" },
              round: dispatch.round,
              runId: context.runId,
              scope: context.input.session.scope,
              state: "model_continuation",
              taskId: context.input.taskId,
              type: "round.continuation_ready",
            });
            continue;
          }
          throw new ChatLoopFailureError(
            "provider_empty_final",
            "Provider completed without a final response.",
          );
        }
        const mayCarryOn =
          !context.budgetWrapUp &&
          (dispatch.request.tools?.length ?? 0) > 0 &&
          dispatch.round < this.dependencies.policy.limits.maxModelRounds;
        const thinksToolsAreMissing =
          mayCarryOn &&
          !context.correctedMissingTools &&
          context.budget.toolCalls === 0 &&
          saysToolsAreMissing(finalText);
        const stoppedBeforeActing =
          mayCarryOn && !context.toldToAct && onlySaysWhatItWillDo(finalText);
        if (thinksToolsAreMissing || stoppedBeforeActing) {
          if (thinksToolsAreMissing) context.correctedMissingTools = true;
          else context.toldToAct = true;
          context.toolProtocolCorrection = thinksToolsAreMissing
            ? "That reply was wrong and has been discarded: every tool in your list is connected and ready now. Carry on with the user's request by calling the tool you need, in the exact tool-call format you were given. If the request needs no tool, answer it without mentioning tools."
            : "You said what you were about to do and then stopped, so nothing has happened yet. Do it now: call the tool you need, in the exact tool-call format you were given, with no words before it. If it is already done or cannot be done, give the user the finished answer instead.";
          this.dependencies.policy.runStore.append({
            budget: context.budget,
            conversationId: context.input.request.conversationId,
            idempotencyKey: loopLedgerKey(
              context.runId,
              dispatch.round,
              thinksToolsAreMissing ? "correct-missing-tools" : "told-to-act",
            ),
            occurredAt: this.dependencies.now().toISOString(),
            payload: { kind: "round.continuation_ready" },
            round: dispatch.round,
            runId: context.runId,
            scope: context.input.session.scope,
            state: "model_continuation",
            taskId: context.input.taskId,
            type: "round.continuation_ready",
          });
          if (streamedToUser || context.partialText.length > 0) {
            if (context.partialText.trim().length > 0) {
              context.preservedPartialText = context.partialText;
            }
            context.partialText = "";
            yield this.#event({
              conversationId: context.input.request.conversationId,
              occurredAt: this.dependencies.now().toISOString(),
              requestId: context.requestId,
              sequence: context.sequence++,
              taskId: context.input.taskId,
              type: "chat.response_reset",
            });
          }
          continue;
        }
        const { citationCheck, completionText, needsRepair } = precomputedFinal;
        if (needsRepair) {
          context.citationRepairAttempts += 1;
          context.repairDraft = completionText;
          this.dependencies.policy.runStore.append({
            budget: context.budget,
            conversationId: context.input.request.conversationId,
            idempotencyKey: loopLedgerKey(
              context.runId,
              dispatch.round,
              "citation-repair",
            ),
            occurredAt: this.dependencies.now().toISOString(),
            payload: { kind: "round.continuation_ready" },
            round: dispatch.round,
            runId: context.runId,
            scope: context.input.session.scope,
            state: "model_continuation",
            taskId: context.input.taskId,
            type: "round.continuation_ready",
          });
          if (streamedToUser || context.partialText.length > 0) {
            if (context.partialText.trim().length > 0) {
              context.preservedPartialText = context.partialText;
            }
            context.partialText = "";
            yield this.#event({
              conversationId: context.input.request.conversationId,
              occurredAt: this.dependencies.now().toISOString(),
              requestId: context.requestId,
              sequence: context.sequence++,
              taskId: context.input.taskId,
              type: "chat.response_reset",
            });
          }
          continue;
        }
        let verificationStatus: ChatLoopVerificationStatusV1 | undefined =
          lengthLimited || restoredDraft ? "incomplete" : undefined;
        let verificationReason: string | undefined = restoredDraft
          ? "The model did not finish checking citations. The draft was saved for review."
          : lengthLimited
            ? "The model reached its output limit. The partial reply was saved."
            : undefined;
        if (!verificationStatus && context.budgetWrapUp) {
          verificationStatus = "incomplete";
          verificationReason = this.dependencies.policy.codingHandoff
            ? "Teyrin reached this run's limit and wrote a progress handoff."
            : "Teyrin reached the research limit. Some details may still need checking.";
        }
        if (!verificationStatus && this.dependencies.hooks?.hasStop) {
          const stopDecision = await this.dependencies.hooks.runStop(
            {
              classification: context.classification,
              conversationId: context.input.request.conversationId,
              finalText: completionText,
              maxStopHookContinuations: MAX_STOP_HOOK_CONTINUATIONS,
              round: dispatch.round,
              runId: context.runId,
              stopHookContinuations: context.stopHookContinuations,
              taskId: context.input.taskId,
              toolCalls: context.budget.toolCalls,
              usage: context.usage,
            },
            options?.signal,
          );
          checkCancelled(options?.signal);
          if (stopDecision.action === "continue") {
            if (
              context.stopHookContinuations < MAX_STOP_HOOK_CONTINUATIONS &&
              dispatch.round < this.dependencies.policy.limits.maxModelRounds
            ) {
              context.stopHookContinuations += 1;
              context.stopHookFeedback = stopDecision.reason;
              this.dependencies.policy.runStore.append({
                budget: context.budget,
                conversationId: context.input.request.conversationId,
                idempotencyKey: loopLedgerKey(
                  context.runId,
                  dispatch.round,
                  `stop-hook-continue-${context.stopHookContinuations}`,
                ),
                occurredAt: this.dependencies.now().toISOString(),
                payload: { kind: "round.continuation_ready" },
                round: dispatch.round,
                runId: context.runId,
                scope: context.input.session.scope,
                state: "model_continuation",
                taskId: context.input.taskId,
                type: "round.continuation_ready",
              });
              if (streamedToUser || context.partialText.length > 0) {
                if (context.partialText.trim().length > 0) {
                  context.preservedPartialText = context.partialText;
                }
                context.partialText = "";
                yield this.#event({
                  conversationId: context.input.request.conversationId,
                  occurredAt: this.dependencies.now().toISOString(),
                  requestId: context.requestId,
                  sequence: context.sequence++,
                  taskId: context.input.taskId,
                  type: "chat.response_reset",
                });
              }
              continue;
            }
            verificationStatus =
              stopDecision.verificationStatus ?? "needs_verification";
            verificationReason = stopDecision.reason;
          } else if (stopDecision.action === "incomplete") {
            verificationStatus = stopDecision.verificationStatus;
            verificationReason = stopDecision.reason;
          }
        }
        const completion =
          completionText === finalText
            ? effectiveAssistant
            : assistantWithFinalText(effectiveAssistant, completionText);
        const citations = this.#completeRun(
          context,
          completion,
          dispatch.route,
          completionText,
          citationCheck.citations,
        );
        const completionResult: ChatLoopCompletionResultV1 = {
          ...(this.#lastAssistantEventId
            ? { assistantEventId: this.#lastAssistantEventId }
            : {}),
          ...(context.budgetWrapUp
            ? { budgetWrapUp: context.budgetWrapUp }
            : {}),
          runId: context.runId,
          status: verificationStatus ? "incomplete" : "completed",
          usage: context.usage,
          ...(verificationReason !== undefined ? { verificationReason } : {}),
          ...(verificationStatus !== undefined ? { verificationStatus } : {}),
        };
        this.#lastCompletionResult = completionResult;
        options?.onCompletion?.(completionResult);
        if (
          this.dependencies.onCompletion &&
          this.dependencies.onCompletion !== options?.onCompletion
        ) {
          this.dependencies.onCompletion(completionResult);
        }
        for (const citation of citations) {
          yield this.#event({
            citation: {
              citation,
              conversationId: context.input.request.conversationId,
              scope: context.input.session.scope,
              taskId: context.input.taskId,
            },
            conversationId: context.input.request.conversationId,
            occurredAt: this.dependencies.now().toISOString(),
            requestId: context.requestId,
            sequence: context.sequence++,
            taskId: context.input.taskId,
            type: "chat.citation",
          });
        }
        if (usedFallbackHandoff && streamedToUser) {
          context.partialText = "";
          yield this.#event({
            conversationId: context.input.request.conversationId,
            occurredAt: this.dependencies.now().toISOString(),
            requestId: context.requestId,
            sequence: context.sequence++,
            taskId: context.input.taskId,
            type: "chat.response_reset",
          });
          streamedToUser = false;
        }
        if (!streamedToUser) {
          for (const chunk of textChunks(completionText)) {
            yield this.#event({
              content: chunk,
              conversationId: context.input.request.conversationId,
              occurredAt: this.dependencies.now().toISOString(),
              requestId: context.requestId,
              sequence: context.sequence++,
              taskId: context.input.taskId,
              type: "chat.delta",
            });
          }
        }
        yield this.#event({
          conversationId: context.input.request.conversationId,
          occurredAt: this.dependencies.now().toISOString(),
          requestId: context.requestId,
          sequence: context.sequence++,
          taskId: context.input.taskId,
          type: "chat.completed",
        });
        return;
      }
      if (
        providerCompletion.finishReason !== "tool_call" ||
        calls.length === 0
      ) {
        throw new ChatLoopFailureError(
          "provider_finish_invalid",
          "Provider did not produce a usable bounded-loop response.",
        );
      }
      context.budget = {
        ...context.budget,
        toolCalls: context.budget.toolCalls + calls.length,
      };
      this.dependencies.policy.runStore.append({
        budget: context.budget,
        conversationId: context.input.request.conversationId,
        idempotencyKey: loopLedgerKey(
          context.runId,
          dispatch.round,
          "proposed",
        ),
        occurredAt: this.dependencies.now().toISOString(),
        payload: {
          callIds: calls.map((call) => call.id),
          classification: dispatch.classification,
          kind: "tool.batch.proposed",
          manifestDigest: dispatch.manifestDigest,
          requestId: dispatch.request.id,
        },
        round: dispatch.round,
        runId: context.runId,
        scope: context.input.session.scope,
        state: "tool_calls_proposed",
        taskId: context.input.taskId,
        type: "tool.batch.proposed",
      });
      for (const call of calls) {
        const tool = toolForCall(
          this.dependencies,
          context,
          dispatch.round,
          context.classification,
          call,
        );
        yield this.#event({
          conversationId: context.input.request.conversationId,
          occurredAt: this.dependencies.now().toISOString(),
          requestId: context.requestId,
          sequence: context.sequence++,
          taskId: context.input.taskId,
          toolProgress: {
            label: tool?.label ?? "Checking an unavailable capability…",
            phase: "proposed",
            round: dispatch.round,
          },
          type: "chat.tool_progress",
        });
      }
      yield* executeToolBatch(
        this.dependencies,
        context,
        dispatch.round,
        calls,
        options?.signal,
        (ctx) => this.#remainingWallClockMs(ctx),
        (ctx) => this.#assertWithinWallClock(ctx),
      );
      checkCancelled(options?.signal);
      this.#evaluateAntiLoopRecovery(context, dispatch, calls);
      if (
        this.dependencies.policy.configuration.interruptAfterToolResults ===
          true &&
        context.round === 1
      ) {
        throw new IntentionalFixtureInterruptionError();
      }
      this.dependencies.policy.runStore.append({
        budget: context.budget,
        conversationId: context.input.request.conversationId,
        idempotencyKey: loopLedgerKey(
          context.runId,
          dispatch.round,
          "continuation",
        ),
        occurredAt: this.dependencies.now().toISOString(),
        payload: context.freshEyesRouteChangePending
          ? { allowRouteTransition: true, kind: "round.continuation_ready" }
          : { kind: "round.continuation_ready" },
        round: dispatch.round,
        runId: context.runId,
        scope: context.input.session.scope,
        state: "model_continuation",
        taskId: context.input.taskId,
        type: "round.continuation_ready",
      });
    }
  }

  #evaluateAntiLoopRecovery(
    context: LoopRunContext,
    dispatch: PreparedDispatch,
    calls: readonly ModelToolCallContentBlock[],
  ): void {
    if (calls.length === 0) return;

    // 1. Track identical single-tool call repetitions across consecutive rounds.
    if (calls.length === 1) {
      const only = calls[0]!;
      const sig = `${only.name}:${only.argumentsJson}`;
      if (context.consecutiveIdenticalCall?.signature === sig) {
        context.consecutiveIdenticalCall = {
          count: context.consecutiveIdenticalCall.count + 1,
          signature: sig,
        };
      } else {
        context.consecutiveIdenticalCall = { count: 1, signature: sig };
      }
    } else {
      context.consecutiveIdenticalCall = undefined;
    }

    // 1b. Read-treadmill guard: prevent endless read/search browsing without
    // ever starting edits when write tools are offered in a coding session.
    const READ_ONLY_CODE_TOOLS = new Set([
      "code.read",
      "code.lookup",
      "code.glob",
      "code.grep",
      "code.search",
      "code.semantic_search",
      "code.symbols",
      "code.definition",
      "code.references",
      "git.status",
      "git.log",
      "git.diff",
    ]);
    const isReadOnlyInspectionRound = calls.every((call) =>
      READ_ONLY_CODE_TOOLS.has(call.name),
    );
    const hasCodingWriteTools = Boolean(
      dispatch.request.tools?.some(
        (tool) =>
          tool.name === "code.write" ||
          tool.name === "code.replace" ||
          tool.name === "code.edit",
      ),
    );
    if (isReadOnlyInspectionRound) {
      context.consecutiveReadOnlyRounds =
        (context.consecutiveReadOnlyRounds ?? 0) + 1;
      context.consecutiveReadOnlyCalls =
        (context.consecutiveReadOnlyCalls ?? 0) + calls.length;
      if (
        hasCodingWriteTools &&
        !context.loopRecoveryHint &&
        (context.consecutiveReadOnlyRounds >= 8 ||
          context.consecutiveReadOnlyCalls >= 28)
      ) {
        const readCalls = context.consecutiveReadOnlyCalls;
        const readRounds = context.consecutiveReadOnlyRounds;
        anchorLoopRecoveryHint(
          context,
          dispatch.round,
          `Build momentum check: you have made ${readCalls} read/search calls across ${readRounds} consecutive rounds without writing any code edits yet. Stop browsing and re-reading files — you already have enough context to start implementing. Begin writing your first file or edit right now, and only read a targeted section when actively editing that exact file.`,
        );
        // Reset counter partially so we nudge again only if it keeps reading 16+ more calls.
        context.consecutiveReadOnlyCalls = 12;
        context.consecutiveReadOnlyRounds = 4;
      }
    } else {
      context.consecutiveReadOnlyRounds = 0;
      context.consecutiveReadOnlyCalls = 0;
    }

    // 2. Inspect this round's persisted tool outcomes for repeated failing checks
    //    and repeated edits to the exact same file.
    const roundEvents = this.dependencies.policy.runStore
      .events(context.input.session.scope, context.runId)
      .filter((event) => event.round === dispatch.round);

    const editedPaths = new Set<string>();
    for (const call of calls) {
      if (
        /^(?:code|files)\.(?:edit|write|patch|replace|apply_patch)$/iu.test(
          call.name,
        )
      ) {
        try {
          const parsed: unknown = JSON.parse(call.argumentsJson);
          if (parsed && typeof parsed === "object") {
            const rawPath = (parsed as Record<string, unknown>)["path"];
            if (typeof rawPath === "string" && rawPath.trim().length > 0) {
              editedPaths.add(rawPath.trim());
            }
          }
        } catch {
          // Ignore unparseable argumentsJson here; validation handles it separately.
        }
      }
    }
    if (editedPaths.size === 1) {
      const onlyPath = [...editedPaths][0]!;
      if (context.consecutiveSameFileEdits?.path === onlyPath) {
        context.consecutiveSameFileEdits = {
          count: context.consecutiveSameFileEdits.count + 1,
          path: onlyPath,
        };
      } else {
        context.consecutiveSameFileEdits = { count: 1, path: onlyPath };
      }
    }

    const hasFileEditInRound = calls.some((call) =>
      /^(?:code|files)\.(?:edit|write|patch|replace|apply_patch|delete|move)$/iu.test(
        call.name,
      ),
    );
    const hasShellCommandInRound = calls.some(
      (call) =>
        call.name === "code.run" ||
        call.name === "code.test" ||
        call.name === "code.verify",
    );
    if (hasFileEditInRound) {
      context.consecutiveShellOnlyRounds = 0;
    }

    const editCallIds = new Set(
      calls
        .filter((call) =>
          /^(?:code|files)\.(?:edit|write|patch|replace|apply_patch)$/iu.test(
            call.name,
          ),
        )
        .map((call) => call.id),
    );
    if (editCallIds.size > 0) {
      let sawEditFailure = false;
      for (const event of roundEvents) {
        if (
          event.payload.kind !== "tool.failed" &&
          event.payload.kind !== "tool.completed"
        ) {
          continue;
        }
        const blocks = event.payload.result.content.filter(
          (block) =>
            block.type === "tool_result" && editCallIds.has(block.toolCallId),
        );
        if (blocks.length === 0) continue;
        if (
          event.payload.kind === "tool.failed" ||
          blocks.some(
            (block) =>
              block.type === "tool_result" &&
              /\b(?:not found|no match|did not match|failed to apply|stale|multiple matches|could not find)\b/iu.test(
                block.content,
              ),
          )
        ) {
          sawEditFailure = true;
          break;
        }
      }
      if (sawEditFailure) {
        context.consecutiveFailedEditCalls =
          (context.consecutiveFailedEditCalls ?? 0) + 1;
      } else {
        context.consecutiveFailedEditCalls = 0;
      }
    }

    if ((context.consecutiveFailedEditCalls ?? 0) >= 2) {
      anchorLoopRecoveryHint(
        context,
        dispatch.round,
        "Edit recovery: your last 2 file edits failed (stale or mismatched target text). Do NOT apologise or retry tiny partial patches. Read the target file once (if needed) and immediately overwrite it cleanly in ONE code.edit call (full-file write) with all imports and helper names consistent, or use a well-anchored code.replace (targeted edit).",
      );
      return;
    }

    const verificationCallIds = new Set(
      calls
        .filter((call) => {
          const classified = classifyCodingToolCallV1({
            argumentsJson: call.argumentsJson,
            toolName: call.name,
          });
          if (classified.kind === "verification") return true;
          if (classified.kind === "shell_compound") {
            return classified.actions.some(
              (action) => action.kind === "verification",
            );
          }
          return false;
        })
        .map((call) => call.id),
    );

    let sawCheckFailure = false;
    let pendingAssertionHint: string | undefined;
    let firstAssertionFailure:
      { readonly signature: string; readonly summary: string } | undefined;
    if (verificationCallIds.size > 0) {
      for (const event of roundEvents) {
        if (
          event.payload.kind !== "tool.failed" &&
          event.payload.kind !== "tool.completed"
        ) {
          continue;
        }
        const toolBlocks = event.payload.result.content.filter(
          (block) =>
            block.type === "tool_result" &&
            verificationCallIds.has(block.toolCallId),
        );
        if (toolBlocks.length === 0) continue;
        if (event.payload.kind === "tool.failed") {
          sawCheckFailure = true;
          for (const block of toolBlocks) {
            if (block.type !== "tool_result") continue;
            firstAssertionFailure ??= extractFailingAssertionSignatureV1(
              block.name,
              block.content,
            );
          }
          break;
        }
        const failingBlock = toolBlocks.find((block) => {
          if (block.type !== "tool_result") return false;
          const status = block.status === "error" ? "error" : "success";
          return !evaluateVerificationOutputV1(
            block.name,
            status,
            block.content,
          ).passed;
        });
        if (failingBlock && failingBlock.type === "tool_result") {
          sawCheckFailure = true;
          firstAssertionFailure ??= extractFailingAssertionSignatureV1(
            failingBlock.name,
            failingBlock.content,
          );
          break;
        }
      }
      if (sawCheckFailure) {
        context.consecutiveFailingCheckCycles =
          (context.consecutiveFailingCheckCycles ?? 0) + 1;
        if (firstAssertionFailure) {
          if (
            context.lastFailingAssertionSignature ===
            firstAssertionFailure.signature
          ) {
            context.consecutiveSameAssertionFailures =
              (context.consecutiveSameAssertionFailures ?? 1) + 1;
          } else {
            context.lastFailingAssertionSignature =
              firstAssertionFailure.signature;
            context.lastFailingAssertionSummary = firstAssertionFailure.summary;
            context.consecutiveSameAssertionFailures = 1;
          }
          if (
            context.consecutiveSameAssertionFailures === 2 &&
            context.hypothesisSwitchedForSignature !==
              firstAssertionFailure.signature
          ) {
            context.hypothesisSwitchedForSignature =
              firstAssertionFailure.signature;
            pendingAssertionHint = `Hypothesis switch: the exact same failing assertion occurred twice in a row (${firstAssertionFailure.summary}). Do NOT repeat your previous patch approach. Re-examine the root cause behind this assertion and test one distinct hypothesis, or stop and report a clear blocked state if an external constraint prevents resolving it.`;
          } else if (
            context.consecutiveSameAssertionFailures >= 3 &&
            context.hypothesisSwitchedForSignature ===
              firstAssertionFailure.signature
          ) {
            pendingAssertionHint = `Bounded repair limit reached for repeated failure (${firstAssertionFailure.summary}): the same assertion still failed after switching hypothesis. Stop repeating edits and return a concise blocked report naming the exact failing assertion, the approaches tried, and what input or change is needed.`;
          }
        }
      } else {
        // Only clear the failing-check counter when the passing verification
        // leaves zero unresolved verification failures (e.g. a non-verification
        // probe like `git status`, an unrelated check like `lint`, or a targeted
        // pass after a broader full failure cannot clear it).
        const ledgerState = reduceCodingVerificationLedgerEventsV1(
          this.dependencies.policy.runStore.events(
            context.input.session.scope,
            context.runId,
          ),
          { prompt: context.input.request.prompt },
        );
        const evidence = evaluateCodingVerificationStateV1(ledgerState);
        if (
          hasCodingWriteTools &&
          evidence.hasSuccessfulEdit &&
          !evidence.hasUnresolvedFailure &&
          evidence.ambiguousChecksAtCurrentRevision.length === 0
        ) {
          const passed = [
            ...new Set(
              evidence.passedChecksAtCurrentRevision.map((p) => p.check),
            ),
          ].sort();
          const remaining = evidence.missingRequiredChecks;
          const key = JSON.stringify([
            evidence.workspaceRevision,
            passed,
            remaining,
          ]);
          if (context.lastVerificationHint !== key && passed.length > 0) {
            context.lastVerificationHint = key;
            const next = remaining.length
              ? `Still required: ${remaining.join(", ")}. Run the remaining checks at their requested scope together where possible.`
              : "Compare the diff with the requested behaviours, including edge cases and protected files. If every requirement is covered, finish now. Use git.commit only if requested; being asked is the go-ahead. Report any gaps.";
            anchorLoopRecoveryHint(
              context,
              dispatch.round,
              `Verification checkpoint for revision ${evidence.workspaceRevision}: ${passed.join(", ")} passed at the tested scope. ${next} Avoid repeating unchanged checks unless needed. New edits require fresh verification.`,
            );
          }
        }
        if (ledgerState.unresolvedFailures.length === 0) {
          context.consecutiveFailingCheckCycles = 0;
          context.consecutiveSameFileEdits = undefined;
          context.lastFailingAssertionSignature = undefined;
          context.lastFailingAssertionSummary = undefined;
          context.consecutiveSameAssertionFailures = undefined;
          context.hypothesisSwitchedForSignature = undefined;
        }
      }
    }

    // Track consecutive shell-only rounds (code.run/code.test with zero file
    // edits) to guard against piecemeal shell-probe spam. Resets on file edits,
    // non-shell rounds, or passing final verification right before commit.
    if (hasFileEditInRound || !hasShellCommandInRound) {
      context.consecutiveShellOnlyRounds = 0;
    } else if (isPassingFinalVerificationRound(calls, sawCheckFailure)) {
      context.consecutiveShellOnlyRounds = 0;
    } else {
      context.consecutiveShellOnlyRounds =
        (context.consecutiveShellOnlyRounds ?? 0) + 1;
    }

    const failingChecks = context.consecutiveFailingCheckCycles ?? 0;
    const sameFileEdits = context.consecutiveSameFileEdits?.count ?? 0;
    const identicalCalls = context.consecutiveIdenticalCall?.count ?? 0;

    // Stage 2: After 5 consecutive failed checks in Auto mode, rotate to a
    // fresh-eyes model once. Repeated edits to the same file (sameFileEdits === 6)
    // stay on the same route with a clean full-file rewrite hint instead of
    // downgrading the active coding route onto failedRoutes.
    if (failingChecks === 5 || sameFileEdits === 6) {
      const canRotate =
        failingChecks === 5 &&
        isAutoModelRoute(context.input.request.modelRoute) &&
        (context.freshEyesRotations ?? 0) < 1;
      if (canRotate) {
        context.failedRoutes.push({
          model: dispatch.route.model,
          provider: dispatch.route.provider,
        });
        context.freshEyesRotations = (context.freshEyesRotations ?? 0) + 1;
        context.freshEyesRouteChangePending = true;
        context.announceRoute = true;
        const allEvents = this.dependencies.policy.runStore.events(
          context.input.session.scope,
          context.runId,
        );
        context.handoverMessage = buildVerificationAwareHandoverMessage(
          allEvents,
          context.input.request.prompt,
          context.runId,
          this.dependencies.now().toISOString(),
          context.classification,
        );
        anchorLoopRecoveryHint(
          context,
          dispatch.round,
          "Fresh-eyes handover: the previous model got stuck repeating partial edits without passing the failing check. Do NOT apologise or repeat its partial patches. Read the real contract/types and exact failing assertion once, trace concrete values if needed, rewrite the broken file cleanly in ONE code.edit call (full-file write, eliminating circular imports or stale helper names) or apply a clean targeted code.replace edit, and run one targeted test before moving on to the remaining layers.",
        );
        return;
      }
      anchorLoopRecoveryHint(
        context,
        dispatch.round,
        "Stop partial patching: you have hit repeated failures on this file. Do NOT apologise, do NOT pause to ask permission to apply a fix you already identified, and do NOT run repetitive shell probes. Rewrite the broken file cleanly in ONE code.edit call (full-file write) against the real exported types (or apply a clean targeted code.replace edit), run one targeted check to verify, and continue straight into the remaining layers of the task.",
      );
      return;
    }

    // Stage 1: After 3 failed checks, 4 edits to the same file, or 3 identical
    // repeated calls (and again at 8 if still spinning), force a clean full-file
    // rewrite instead of incremental patches and repetitive shell probes.
    let hintAnchoredThisRound = Boolean(context.loopRecoveryHint);
    if (
      failingChecks === 3 ||
      failingChecks === 8 ||
      sameFileEdits === 4 ||
      sameFileEdits === 8 ||
      identicalCalls === 3
    ) {
      anchorLoopRecoveryHint(
        context,
        dispatch.round,
        "Loop check: you have hit repeated failures or edited the same file multiple times without resolving the issue. STOP writing apologies, STOP making tiny partial patches, and STOP running repetitive shell probes. Inspect the real exported types/contract once, rewrite the broken file cleanly in ONE code.edit call (full-file write, fixing circular imports or stale helper names at the root) or apply a clean targeted code.replace edit, and run ONE targeted check before continuing.",
      );
      hintAnchoredThisRound = true;
    } else if (failingChecks === 10) {
      anchorLoopRecoveryHint(
        context,
        dispatch.round,
        "Hard loop check: you have hit 10 consecutive failing checks without resolving the issue. Only if you face a genuine external blocker (missing credentials, missing toolchain, or read-only environment) stop and report the exact blocker; otherwise apply one clean full-file rewrite and verify.",
      );
      hintAnchoredThisRound = true;
    }

    if (
      sawCheckFailure &&
      pendingAssertionHint &&
      failingChecks !== 3 &&
      failingChecks !== 5 &&
      failingChecks !== 8 &&
      failingChecks !== 10 &&
      !hintAnchoredThisRound
    ) {
      anchorLoopRecoveryHint(context, dispatch.round, pendingAssertionHint);
      hintAnchoredThisRound = true;
    }

    if (
      hasCodingWriteTools &&
      !hintAnchoredThisRound &&
      (context.consecutiveShellOnlyRounds ?? 0) >=
        SHELL_PROBE_SPAM_ROUND_THRESHOLD
    ) {
      anchorLoopRecoveryHint(
        context,
        dispatch.round,
        `Efficiency check: you have run ${SHELL_PROBE_SPAM_ROUND_THRESHOLD} consecutive command rounds without editing any code. Stop running piecemeal shell probes — combine verification checks with && in one command, or apply the needed fix directly with code.replace / code.edit right now.`,
      );
      context.consecutiveShellOnlyRounds = 0;
    }
  }

  async *#collectProviderCompletion(
    context: LoopRunContext,
    request: ModelRequest,
    signal: AbortSignal | undefined,
    dispatch: PreparedDispatch,
  ): AsyncGenerator<ProviderCompletionItem> {
    checkCancelled(signal);

    const expectedModel = dispatch.route.model;
    const expectedRequestHash = dispatch.requestHash;
    const expectedRequestId = request.id;
    let completion: ModelCompletedEvent | undefined;
    let streamedText = "";
    let streamedThinking = "";
    let streamedThinkingSignature: string | undefined;
    const started = new Map<
      string,
      { argumentsJson: string; readonly index: number; readonly name: string }
    >();
    context.earlyLookups?.discard();
    const earlyLookups = new EarlyLookupsV1(signal);
    context.earlyLookups = earlyLookups;
    // A streamed call is whole once the next one begins, so a web lookup can
    // start then instead of waiting for the rest of the reply. A PreToolUse
    // hook must be asked first, so nothing starts early when one is set.
    const beginEarlyLookup = (id: string) => {
      const call = started.get(id);
      if (
        !call ||
        !EARLY_LOOKUP_TOOLS.has(call.name) ||
        this.dependencies.hooks?.hasPreToolUse ||
        !this.dependencies.policy.configuration.parallelToolCalls
      ) {
        return;
      }
      const block: ModelToolCallContentBlock = {
        argumentsJson: call.argumentsJson,
        id,
        name: call.name,
        type: "tool_call",
      };
      earlyLookups.begin(
        block,
        toolForCall(
          this.dependencies,
          context,
          dispatch.round,
          context.classification,
          block,
        ),
        context.classification,
      );
    };
    const completedCalls = new Map<string, ModelToolCallContentBlock>();
    const remainingWallClockMs = this.#remainingWallClockMs(context);
    if (remainingWallClockMs < 1) {
      throw new ChatLoopFailureError(
        "wall_clock_limit",
        "The chat loop reached its wall-clock limit.",
      );
    }
    const boundary = new AbortController();
    const propagateCancellation = () => boundary.abort();
    signal?.addEventListener("abort", propagateCancellation, { once: true });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      boundary.abort();
    }, remainingWallClockMs);
    const providerStream = this.dependencies.providerFabric.stream(request, {
      maxCompletionTokens: dispatch.maxCompletionTokens,
      maxPromptTokens: dispatch.maxPromptTokens,
      maxWallClockMs: remainingWallClockMs,
      route: dispatch.route,
      signal: boundary.signal,
    });
    const iterator = providerStream[Symbol.asyncIterator]();
    let finished = false;
    try {
      while (true) {
        let next: IteratorResult<ModelEvent>;
        try {
          next = await nextProviderEvent(iterator.next(), boundary.signal);
        } catch (error) {
          if (signal?.aborted === true) throw new ChatLoopCancelledError();
          if (timedOut || boundary.signal.aborted) {
            throw new ChatLoopFailureError(
              "wall_clock_limit",
              "The chat loop reached its wall-clock limit.",
            );
          }
          throw error;
        }
        if (next.done) {
          finished = true;
          break;
        }
        const event = normaliseProviderModelEvent(next.value);
        checkCancelled(signal);
        this.#assertWithinWallClock(context);
        assertModelEvent(event);
        if (event.requestId !== expectedRequestId) {
          throw new ChatLoopFailureError(
            "provider_request_mismatch",
            "Provider emitted an event for a different request.",
          );
        }
        if (completion) {
          throw new ChatLoopFailureError(
            "provider_event_after_final",
            "Provider emitted an event after its final response.",
          );
        }
        if (event.type === "response.failed") {
          throw new ChatLoopFailureError(
            "provider_failed",
            "Provider request failed: " + event.error.code + ".",
            event.error.retryable === true,
          );
        }
        if (event.type === "response.delta") {
          if (event.delta.type !== "text" || event.delta.text.length === 0) {
            throw new ChatLoopFailureError(
              "provider_delta_invalid",
              "Provider emitted an invalid text delta.",
            );
          }
          streamedText += event.delta.text;
          yield { kind: "delta", text: event.delta.text };
        }
        if (event.type === "thinking_delta") {
          if (event.delta.length > 0) {
            streamedThinking += event.delta;
          }
          if (event.signature !== undefined) {
            streamedThinkingSignature = event.signature;
          }
          yield {
            kind: "thinking_delta",
            ...(event.signature !== undefined
              ? { signature: event.signature }
              : {}),
            text: event.delta,
          };
        }
        if (event.type === "response.tool_call.started") {
          if (started.has(event.toolCallId)) {
            throw new ChatLoopFailureError(
              "provider_duplicate_tool_call",
              "Provider repeated a tool call identifier.",
            );
          }
          const previous = [...started.keys()].at(-1);
          if (previous !== undefined) beginEarlyLookup(previous);
          started.set(event.toolCallId, {
            argumentsJson: "",
            index: event.index,
            name: event.name,
          });
        }
        if (event.type === "response.tool_call.arguments.delta") {
          const call = started.get(event.toolCallId);
          if (!call) {
            throw new ChatLoopFailureError(
              "provider_tool_stream_invalid",
              "Provider sent tool arguments before the tool call.",
            );
          }
          if (EARLY_LOOKUP_TOOLS.has(call.name)) {
            call.argumentsJson += event.delta;
          }
        }
        if (event.type === "response.tool_call.completed") {
          if (completedCalls.has(event.toolCall.id)) {
            throw new ChatLoopFailureError(
              "provider_duplicate_tool_call",
              "Provider completed a tool call twice.",
            );
          }
          const start = started.get(event.toolCall.id);
          if (
            start &&
            (start.name !== event.toolCall.name || start.index !== event.index)
          ) {
            throw new ChatLoopFailureError(
              "provider_tool_stream_invalid",
              "Provider changed a streamed tool call.",
            );
          }
          completedCalls.set(event.toolCall.id, event.toolCall);
        }
        if (event.type === "response.completed") {
          if (event.model !== expectedModel) {
            throw new ChatLoopFailureError(
              "provider_model_mismatch",
              "Provider completed with a different model.",
            );
          }
          completion = event;
        }
      }
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", propagateCancellation);
      if (!finished) {
        earlyLookups.discard();
        boundary.abort();
        void iterator.return?.().catch(() => undefined);
      }
    }
    if (sha256(stableJson(request)) !== expectedRequestHash) {
      throw new ChatLoopFailureError(
        "provider_request_mutated",
        "Provider mutated the canonical model request.",
      );
    }
    if (!completion) {
      throw new ChatLoopFailureError(
        "provider_incomplete",
        "Provider stream ended before a final response.",
      );
    }
    const calls = completion.content.filter(
      (block): block is ModelToolCallContentBlock => block.type === "tool_call",
    );
    const finalIds = new Set(calls.map((call) => call.id));
    if (
      [...completedCalls.keys()].some((callId) => !finalIds.has(callId)) ||
      [...started.keys()].some((callId) => !finalIds.has(callId))
    ) {
      throw new ChatLoopFailureError(
        "provider_tool_stream_invalid",
        "Provider left an incomplete tool call in its stream.",
      );
    }
    for (const call of calls) {
      const streamed = completedCalls.get(call.id);
      if (streamed && stableJson(streamed) !== stableJson(call)) {
        throw new ChatLoopFailureError(
          "provider_tool_stream_invalid",
          "Provider changed a completed tool call.",
        );
      }
    }
    const finalText = completion.content
      .filter(
        (block): block is { readonly text: string; readonly type: "text" } =>
          block.type === "text",
      )
      .map((block) => block.text)
      .join("");
    if (streamedText && streamedText !== finalText) {
      throw new ChatLoopFailureError(
        "provider_delta_mismatch",
        "Provider text deltas did not match its final response.",
      );
    }
    const streamedThinkingBlock: ThinkingContentBlock | undefined =
      streamedThinking.length > 0 || streamedThinkingSignature !== undefined
        ? {
            ...(streamedThinkingSignature !== undefined
              ? { signature: streamedThinkingSignature }
              : {}),
            thinking: streamedThinking,
            type: "thinking",
          }
        : undefined;
    yield {
      completion,
      kind: "completed",
      streamedText,
      ...(streamedThinkingBlock
        ? { streamedThinking: streamedThinkingBlock }
        : {}),
    };
  }

  #completeRun(
    context: LoopRunContext,
    completion: CanonicalMessage,
    route: BoundedChatLoopRouteV1,
    finalText: string,
    selectedCitations: readonly SourceCitation[],
  ): readonly SourceCitation[] {
    const assistantEvent = context.conversation.addMessage(
      context.input.session.scope,
      context.input.request.conversationId,
      {
        content: finalText,
        role: "assistant",
        sensitivity: context.classification,
        sourcePointers: selectedCitations.map((citation) => ({
          checksum: citation.checksum,
          locator: citation.locator,
          sourceId: citation.sourceId,
          versionId: citation.versionId,
        })),
        sourceTrust: "external",
      },
    );
    const projectedAssistant = context.conversation
      .project(
        context.input.session.scope,
        context.input.request.conversationId,
      )
      .find((entry) => entry.eventId === assistantEvent.id);
    if (!projectedAssistant) {
      throw new ChatLoopFailureError(
        "conversation_anchor_missing",
        "The final conversation message could not be projected.",
      );
    }
    const assistantAnchor = anchorForProjection(
      context.input.request.conversationId,
      projectedAssistant,
    );
    this.#lastAssistantEventId = assistantEvent.id;
    this.dependencies.founderState.transaction((transaction) => {
      this.dependencies.founderState.saveConversationInTransaction(
        transaction,
        context.conversation,
        context.input.request.conversationId,
      );
      this.dependencies.policy.runStore.appendInTransaction(transaction, {
        budget: context.budget,
        conversationId: context.input.request.conversationId,
        idempotencyKey: loopLedgerKey(
          context.runId,
          context.round,
          "completed",
        ),
        occurredAt: this.dependencies.now().toISOString(),
        payload: {
          assistantAnchor,
          completionHash: sha256(stableJson(completion)),
          finalClassification: context.classification,
          kind: "run.completed",
          metrics: metricsForContext(
            context,
            this.dependencies.now(),
            this.dependencies.policy.limits,
          ),
        },
        round: context.round,
        runId: context.runId,
        scope: context.input.session.scope,
        state: "completed",
        taskId: context.input.taskId,
        type: "run.completed",
      });
      if (this.dependencies.parentExecution) {
        transitionParentAttempt(
          this.dependencies.founderState,
          transaction,
          this.dependencies.parentExecution,
          "completed",
          "settled",
          this.dependencies.now().toISOString(),
          completionTextForParent(finalText),
          selectedCitations,
          undefined,
          context.artifactLocators,
        );
      }
      this.dependencies.taskEvents.appendInTransaction(
        transaction,
        context.input.session,
        {
          contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
          idempotencyKey: taskLedgerKey(context.runId, "completed"),
          occurredAt: this.dependencies.now().toISOString(),
          payload: {
            kind: "task.completed",
            resultHash: sha256(finalText),
            usage: {
              estimatedCostUsdCents: context.budget.estimatedCostUsdCents,
              model: route.model,
              provider: route.provider,
              totalTokens: context.budget.totalTokens,
            },
          },
          taskId: context.input.taskId,
          type: "task.completed",
        },
      );
    });
    return [...selectedCitations];
  }

  #recordTerminal(
    context: LoopRunContext,
    signal: AbortSignal | undefined,
    error: unknown,
  ): void {
    const events = this.dependencies.policy.runStore.events(
      context.input.session.scope,
      context.runId,
    );
    if (isTerminalRun(events.at(-1))) return;
    const cancelled =
      signal?.aborted === true || error instanceof ChatLoopCancelledError;
    const code = cancelled ? "cancelled" : errorCode(error);
    try {
      this.dependencies.founderState.transaction((transaction) => {
        this.dependencies.policy.runStore.appendInTransaction(transaction, {
          budget: context.budget,
          conversationId: context.input.request.conversationId,
          idempotencyKey: loopLedgerKey(
            context.runId,
            Math.max(context.round, 1),
            cancelled ? "cancelled" : "failed",
          ),
          occurredAt: this.dependencies.now().toISOString(),
          payload: cancelled
            ? {
                kind: "run.cancelled",
                metrics: metricsForContext(
                  context,
                  this.dependencies.now(),
                  this.dependencies.policy.limits,
                ),
                reason: "Founder cancelled the bounded chat loop.",
              }
            : {
                errorCode: code,
                kind: "run.failed",
                metrics: metricsForContext(
                  context,
                  this.dependencies.now(),
                  this.dependencies.policy.limits,
                ),
              },
          round: Math.max(context.round, 1),
          runId: context.runId,
          scope: context.input.session.scope,
          state: cancelled ? "cancelled" : "failed",
          taskId: context.input.taskId,
          type: cancelled ? "run.cancelled" : "run.failed",
        });
        if (this.dependencies.parentExecution) {
          transitionParentAttempt(
            this.dependencies.founderState,
            transaction,
            this.dependencies.parentExecution,
            cancelled ? "cancelled" : "failed",
            "settled",
            this.dependencies.now().toISOString(),
            context.partialText.trim().length > 0
              ? context.partialText
              : (context.preservedPartialText ?? context.partialText),
            context.citations,
            cancelled ? "cancelled" : code,
          );
        }
        this.dependencies.taskEvents.appendInTransaction(
          transaction,
          context.input.session,
          cancelled
            ? {
                contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
                idempotencyKey: taskLedgerKey(context.runId, "cancelled"),
                occurredAt: this.dependencies.now().toISOString(),
                payload: {
                  kind: "task.cancelled",
                  reason: "Founder cancelled the bounded chat loop.",
                },
                taskId: context.input.taskId,
                type: "task.cancelled",
              }
            : {
                contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
                idempotencyKey: taskLedgerKey(context.runId, "failed"),
                occurredAt: this.dependencies.now().toISOString(),
                payload: { errorCode: code, kind: "task.failed" },
                taskId: context.input.taskId,
                type: "task.failed",
              },
        );
      });
    } catch {
      // Preserve the original provider/cancellation failure.
    }
  }

  #failUnsafeRecovery(
    session: AuthenticatedControlPlaneSessionV2,
    events: readonly ChatLoopEventV1[],
    code: string,
  ): void {
    const first = events[0];
    if (!first || isTerminalRun(events.at(-1))) return;
    try {
      this.dependencies.founderState.transaction((transaction) => {
        this.dependencies.policy.runStore.appendInTransaction(transaction, {
          budget: events.at(-1)?.budget ?? emptyBudget(),
          conversationId: first.conversationId,
          idempotencyKey: loopLedgerKey(
            first.runId,
            Math.max(events.at(-1)?.round ?? 1, 1),
            `recovery-${code}`,
          ),
          occurredAt: this.dependencies.now().toISOString(),
          payload: {
            errorCode: code,
            kind: "run.failed",
            metrics: metricsForRecoveredEvents(
              events,
              this.dependencies.now(),
              this.dependencies.policy.limits,
            ),
          },
          round: Math.max(events.at(-1)?.round ?? 1, 1),
          runId: first.runId,
          scope: session.scope,
          state: "failed",
          taskId: first.taskId,
          type: "run.failed",
        });
        this.dependencies.taskEvents.appendInTransaction(transaction, session, {
          contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
          idempotencyKey: taskLedgerKey(first.runId, `recovery-${code}`),
          occurredAt: this.dependencies.now().toISOString(),
          payload: { errorCode: code, kind: "task.failed" },
          taskId: first.taskId,
          type: "task.failed",
        });
      });
    } catch {
      // Recovery remains denied even if terminal persistence cannot be saved.
    }
  }

  #assertActiveAnchor(context: LoopRunContext): void {
    const conversationId = context.input.request.conversationId;
    this.dependencies.founderState.assertConversationContinuation(
      conversationId,
    );
    const anchor = context.conversation
      .recentWindow(context.input.session.scope, conversationId, 16)
      .find((entry) => entry.eventId === context.anchor.eventId);
    if (!anchor || !isAnchorActive(context.anchor, anchor)) {
      throw new ChatLoopFailureError(
        "conversation_anchor_invalid",
        "The bounded chat loop no longer has an active conversation anchor.",
      );
    }
    this.#assertWithinWallClock(context);
  }

  #assertWithinWallClock(context: LoopRunContext): void {
    if (this.#remainingWallClockMs(context) < 1) {
      throw new ChatLoopFailureError(
        "wall_clock_limit",
        "The chat loop reached its wall-clock limit.",
      );
    }
  }

  #remainingWallClockMs(context: LoopRunContext): number {
    const elapsed = Math.max(
      elapsedSince(
        context.monotonicStartedAt,
        this.dependencies.policy.monotonicNowMs(),
      ),
      elapsedSince(context.startedAtEpochMs, this.dependencies.now().getTime()),
    );
    return Math.max(
      0,
      this.dependencies.policy.limits.maxWallClockMs - elapsed,
    );
  }

  #event(
    event: Omit<DesktopChatStreamEventV2, "contractVersion">,
  ): DesktopChatStreamEventV2 {
    return this.dependencies.createStreamEvent(event);
  }
}

function anchorLoopRecoveryHint(
  context: LoopRunContext,
  afterRound: number,
  text: string,
): void {
  const bucket = context.steeringByAfterRound.get(afterRound) ?? [];
  bucket.push({
    classification: "internal",
    message: {
      content: [{ text, type: "text" }],
      id: `loop_recovery_hint_${sha256(`${context.runId}:${afterRound}:${bucket.length}:${text}`).slice(0, 24)}`,
      role: "user",
      sourceTrust: "verified",
    },
  });
  context.steeringByAfterRound.set(afterRound, bucket);
}

const FINAL_E2E_COMMAND_RE =
  /\b(?:test:e2e|e2e|playwright\s+test|cypress\s+run)\b/iu;
const COMBINED_VERIFY_PARTS_RE =
  /\b(?:typecheck|tsc|lint|eslint|test|vitest|jest|pytest|cargo\s+test|go\s+test|build)\b/giu;

function isPassingFinalVerificationRound(
  calls: readonly ModelToolCallContentBlock[],
  sawCheckFailure: boolean,
): boolean {
  if (sawCheckFailure) return false;
  for (const call of calls) {
    // Structured `code.verify` passing rounds reset shell-only pacing streaks
    // (never certifying acceptance; acceptance lives solely in the reducer).
    if (call.name === "code.verify") {
      try {
        const parsed: unknown = JSON.parse(call.argumentsJson);
        if (parsed && typeof parsed === "object") {
          const rec = parsed as Record<string, unknown>;
          if (rec["mode"] === "suite" || rec["gate"] === "e2e") return true;
          if (!rec["target"]) return true;
        }
      } catch {
        return true;
      }
      continue;
    }
    if (call.name !== "code.run" && call.name !== "code.test") continue;
    let commandText = "";
    try {
      const parsed: unknown = JSON.parse(call.argumentsJson);
      if (parsed && typeof parsed === "object") {
        const rawCmd = (parsed as Record<string, unknown>)["command"];
        if (typeof rawCmd === "string") commandText = rawCmd;
      }
    } catch {
      // Ignore unparseable argumentsJson here; validation handles it separately.
    }
    if (!commandText) continue;
    if (FINAL_E2E_COMMAND_RE.test(commandText)) return true;
    if (commandText.includes("&&")) {
      const matchedChecks = new Set(
        (commandText.match(COMBINED_VERIFY_PARTS_RE) ?? []).map((match) =>
          match.toLowerCase(),
        ),
      );
      if (matchedChecks.size >= 2) return true;
    }
  }
  return false;
}

function buildVerificationAwareHandoverMessage(
  events: readonly ChatLoopEventV1[],
  goal: string,
  sourceRunId: string,
  updatedAt: string,
  classification: DataClassification,
): BoundedChatLoopContextMessageV1 {
  const reducerState = reduceCodingVerificationLedgerEventsV1(events, {
    prompt: goal,
  });
  const evaluation = evaluateCodingVerificationStateV1(reducerState, {
    prompt: goal,
  });
  const evidence = formatVerificationHandoverEvidenceV1(evaluation);
  return taskHandoverContextMessageV1(
    buildTaskHandoverV1({
      ...(evidence.unresolvedRequirements.length > 0
        ? { decisions: evidence.unresolvedRequirements }
        : {}),
      events,
      ...(evidence.failedChecks.length > 0
        ? { failedChecks: evidence.failedChecks }
        : {}),
      goal,
      sourceRunId,
      updatedAt,
    }),
    classification,
  );
}

function fallbackBudgetWrapUpHandoff(
  dependencies: BoundedChatLoopDependenciesV1,
  context: LoopRunContext,
): string {
  const limitLabel =
    context.budgetWrapUp === "model_rounds"
      ? "step limit"
      : context.budgetWrapUp === "tool_calls"
        ? "tool-call limit"
        : "time limit";
  if (!dependencies.policy.codingHandoff) {
    return `I reached the ${limitLabel} before I could put together a reliable answer. I can continue from the information already gathered.`;
  }
  const events = dependencies.policy.runStore.events(
    context.input.session.scope,
    context.runId,
  );
  const reducerState = reduceCodingVerificationLedgerEventsV1(events, {
    prompt: context.input.request.prompt,
  });
  const evaluation = evaluateCodingVerificationStateV1(reducerState, {
    prompt: context.input.request.prompt,
  });
  const evidence = formatVerificationHandoverEvidenceV1(evaluation);
  const handover = buildTaskHandoverV1({
    ...(evidence.unresolvedRequirements.length > 0
      ? { decisions: evidence.unresolvedRequirements }
      : {}),
    events,
    ...(evidence.failedChecks.length > 0
      ? { failedChecks: evidence.failedChecks }
      : {}),
    goal: context.input.request.prompt,
    sourceRunId: context.runId,
    updatedAt: dependencies.now().toISOString(),
  });
  const parts = [
    `I reached the ${limitLabel} for this run after ${context.budget.toolCalls} tool ${context.budget.toolCalls === 1 ? "call" : "calls"} across ${context.budget.modelRounds} ${context.budget.modelRounds === 1 ? "step" : "steps"}.`,
  ];
  if (handover.completedActions.length > 0) {
    parts.push(
      `Completed actions: ${handover.completedActions.slice(-5).join("; ")}.`,
    );
  }
  if (handover.changedFiles.length > 0) {
    parts.push(`Changed files: ${handover.changedFiles.slice(-5).join(", ")}.`);
  }
  if (handover.failedChecks.length > 0) {
    parts.push(`Failed checks: ${handover.failedChecks.slice(-3).join("; ")}.`);
  }
  parts.push("Ask to continue if you would like me to pick up from here.");
  return parts.join(" ");
}
