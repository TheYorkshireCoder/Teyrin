import { createHash, randomUUID } from "node:crypto";
import {
  registrationPlan,
  registrationFollowUp,
} from "./proactive-preparation.js";
import type {
  ChatLoopLimitsV1,
  ChatRunArtifactLocatorV1,
  ChatRunRecordV1,
  ChatRunSourceLocatorV1,
  ConversationProjectionMessage,
  DataClassification,
  MemoryCategory,
  PublicEvidenceReceiptSourceV1,
  SourceCitation,
  SourceTrust,
  WorkspaceFileSummaryV1,
} from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type * as FounderStateModule from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};
import type {
  LocalStateStore,
  LocalStateTransaction,
} from "@teyrin/local-state" with {
  "resolution-mode": "import",
};
import type * as TaskRuntimeModule from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};
import type { CollabItemV1 } from "./collab-host.js";
import { serviceForSourceId } from "./connector-tools.js";
import { repairConversationClassifications } from "./conversation-classification-repair.js";
import type { DesktopArtifactViewV1 } from "./document-runtime.js";
import { classifyTask, isAutoRoute } from "./model-routes.js";
import type { OrchestrationSummaryViewV1 } from "./orchestrator-runtime.js";
import {
  type IncognitoConversationRecordV1,
  PrivateVaultLockedError,
  type PrivateVaultService,
} from "./private-vault.js";
import {
  phoneReadableAnswerV1,
  stripInlineDataImagesFromText,
} from "./rich-answer-cards.js";
import { classifyUserPrompt } from "./prompt-classification.js";
import {
  ALLOWED_PASTED_IMAGE_MIME_TYPES,
  type DesktopWorkspaceFileRuntime,
  MAX_PASTED_IMAGE_BYTES,
  type PastedImageMimeTypeV1,
} from "./workspace-file-runtime.js";
import {
  assertFounderChatInput,
  isReadOnlyReviewTurn,
  boundedChatText,
  canonicalChatCompletionSources,
  highestDataClassification,
  isRecord,
  resolveProjectContext,
  rtAccess,
  rtActiveSession,
  withoutChatRunRecordHash,
} from "./founder-runtime-helpers.js";
import { rtProjectSettingsStore } from "./founder-runtime-integrations.js";
import { getActiveCodeWorkspace } from "./founder-runtime-workspaces.js";
import { embedLocalDeterministic } from "./local-embedder.js";
import { looksLikePromptInjection } from "./memory-import-parsers.js";
import {
  endOfDayIfDateOnly,
  rtLoadLocalOnlyMemoryIds,
  rtLoadMemoryWithCachedEmbeddingsSync,
  rtPersistMemoryAndVectorCacheSync,
  rtPurgeEphemeralMemoryForConversation,
  rtRememberAutomaticChatStatement,
} from "./founder-runtime-memory.js";
import {
  extendedChatRunMetadataKey,
  normalisePersistedExtendedChatRunMetadata,
  retryRouteId,
} from "./founder-runtime-routing-helpers.js";
import {
  EXTENDED_CHAT_RUN_METADATA_TABLE,
  type FounderActionView,
  type FounderAppearanceState,
  type FounderChatCheckpointV1,
  type FounderChatExecutionV1,
  type FounderChatInput,
  type FounderChatLimitsState,
  type FounderChatPrivacyModeV1,
  type FounderChatRetryPreparationV1,
  type FounderConversationView,
  type FounderRestoredCitationV1,
  type FounderRuntimeContext,
  type PersistedExtendedChatRunMetadataV1,
} from "./founder-runtime-types.js";
import {
  rtFriendlyModelLabel,
  rtRecordScorecardEvent,
} from "./founder-runtime-workspaces.js";

export function getTaskEvents(
  ctx: FounderRuntimeContext,
): TaskRuntimeModule.TransactionalTaskEventStoreV2 {
  return new ctx.state.TransactionalTaskEventStoreV2(ctx.state.localState);
}

export function attachPrivateVault(
  ctx: FounderRuntimeContext,
  vault: PrivateVaultService | undefined,
): void {
  ctx.state.privateVault = vault;
}

export function getPrivateVault(
  ctx: FounderRuntimeContext,
): PrivateVaultService | undefined {
  return ctx.state.privateVault;
}

export function clearIncognitoConversation(
  ctx: FounderRuntimeContext,
  conversationId: string,
): boolean {
  for (const [runId, entry] of ctx.state.ephemeralExecutions.entries()) {
    if (
      entry.privacyMode === "incognito" &&
      entry.conversationId === conversationId
    ) {
      ctx.state.ephemeralExecutions.delete(runId);
    }
  }
  return ctx.state.incognitoSessions.clear(conversationId);
}

export function clearAllIncognitoConversations(
  ctx: FounderRuntimeContext,
): number {
  for (const [runId, entry] of ctx.state.ephemeralExecutions.entries()) {
    if (entry.privacyMode === "incognito") {
      ctx.state.ephemeralExecutions.delete(runId);
    }
  }
  return ctx.state.incognitoSessions.clearAll();
}

export function getIncognitoConversation(
  ctx: FounderRuntimeContext,
  conversationId: string,
): IncognitoConversationRecordV1 | undefined {
  return ctx.state.incognitoSessions.get(conversationId);
}

export function listIncognitoConversationIds(
  ctx: FounderRuntimeContext,
): readonly string[] {
  return ctx.state.incognitoSessions.listIds();
}

export function assertCompanionAttachmentsInContext(
  ctx: FounderRuntimeContext,
  conversationId: string,
  attachmentIds: readonly string[],
): void {
  if (attachmentIds.length === 0) return;
  if (
    conversationId.startsWith("incog_") ||
    conversationId.startsWith("vault_")
  ) {
    throw new TypeError("These attachments require a standard conversation.");
  }
  const allowed = new Set(
    ctx.state.workspaceFileRuntime
      .accessibleFiles(conversationId)
      .filter(
        (file) =>
          file.destination === "chat_only" &&
          file.conversationId === conversationId &&
          file.projectId === ctx.state.projectId,
      )
      .map((file) => file.fileId),
  );
  if (
    attachmentIds.some(
      (fileId) => fileId.startsWith("einc_") || !allowed.has(fileId),
    )
  ) {
    throw new TypeError(
      "An attachment is not available in this conversation and project.",
    );
  }
}

export function prepareChatExecution(
  ctx: FounderRuntimeContext,
  input: unknown,
  companionReceipt?: FounderStateModule.CompanionChatReceiptKeyV1,
): FounderChatExecutionV1 {
  const requestedChat = assertFounderChatInput(input);
  const targetCtx = resolveProjectContext(ctx, requestedChat.projectId);
  const rawChat: FounderChatInput = isReadOnlyReviewTurn(
    targetCtx,
    requestedChat,
  )
    ? { ...requestedChat, chatMode: "ask", runUntilComplete: false }
    : requestedChat;
  const activeProjectSettings =
    (rawChat.privacyMode ?? "standard") === "standard" &&
    targetCtx.state.projectId
      ? rtProjectSettingsStore(targetCtx).get(targetCtx.state.projectId)
      : undefined;
  const chat: FounderChatInput = (() => {
    if (
      !activeProjectSettings?.preferredModelId ||
      rawChat.modelId ||
      !isAutoRoute(rawChat.routeId)
    ) {
      return rawChat;
    }
    const pref = activeProjectSettings.preferredModelId.trim();
    const colonIdx = pref.indexOf(":");
    if (colonIdx > 0) {
      const providerPart = pref.slice(0, colonIdx) as NonNullable<
        FounderChatInput["routeId"]
      >;
      const modelPart = pref.slice(colonIdx + 1).trim();
      return {
        ...rawChat,
        ...(modelPart ? { modelId: modelPart } : {}),
        routeId: providerPart,
      };
    }
    return {
      ...rawChat,
      modelId: pref,
    };
  })();
  const privacyMode: FounderChatPrivacyModeV1 = chat.privacyMode ?? "standard";
  if (companionReceipt && privacyMode !== "standard") {
    throw new TypeError(
      "Private chats cannot create durable companion receipts.",
    );
  }
  if (privacyMode === "incognito" || privacyMode === "vault") {
    if (privacyMode === "vault") {
      if (!ctx.state.privateVault || !ctx.state.privateVault.isUnlocked()) {
        throw new PrivateVaultLockedError();
      }
      ctx.state.privateVault.touchActivity();
    }
    const conversationId =
      chat.conversationId ??
      (privacyMode === "incognito"
        ? `incog_${randomUUID()}`
        : `vault_${randomUUID()}`);
    const baseClassified = classifyUserPrompt(chat.prompt, chat.sensitivity);
    const inputClassification: DataClassification =
      privacyMode === "incognito" && chat.incognitoLocalOnly === true
        ? "restricted"
        : baseClassified.classification;
    const runId = `run_${randomUUID()}`;
    const attemptId = `attempt_${randomUUID()}`;
    const requestId = `chat_${randomUUID()}`;
    const streamId = `stream_${randomUUID()}`;
    const taskId = `task_${randomUUID()}`;
    const userEventId = `${privacyMode === "incognito" ? "incog" : "vault"}_user_${randomUUID()}`;
    const userEventDigest = createHash("sha256")
      .update(`${conversationId}:${userEventId}:${chat.prompt}`, "utf8")
      .digest("hex");
    const execution: FounderChatExecutionV1 = {
      attemptId,
      conversationId,
      inputClassification,
      requestId,
      runId,
      streamId,
      taskId,
      userEventDigest,
      userEventId,
    };
    if (ctx.state.ephemeralExecutions.size >= 256) {
      const oldestKey = ctx.state.ephemeralExecutions.keys().next().value;
      if (oldestKey) ctx.state.ephemeralExecutions.delete(oldestKey);
    }
    ctx.state.ephemeralExecutions.set(runId, {
      ...execution,
      privacyMode,
      prompt: chat.prompt,
      status: "active",
    });
    return execution;
  }
  if (!chat.conversationId) {
    throw new TypeError("Main-issued conversation identifier is required.");
  }
  if (
    chat.conversationId.startsWith("incog_") ||
    chat.conversationId.startsWith("vault_")
  ) {
    throw new TypeError(
      "Private conversation identifiers require their matching privacyMode.",
    );
  }
  targetCtx.state.founderState.bindConversationOrigin(chat.conversationId);
  if (chat.attachmentIds?.length) {
    assertCompanionAttachmentsInContext(
      targetCtx,
      chat.conversationId,
      chat.attachmentIds,
    );
  }
  if (chat.codeWorkspaceId !== undefined) {
    if (
      chat.codeWorkspaceId !== null &&
      !getActiveCodeWorkspace(targetCtx, chat.codeWorkspaceId)
    ) {
      throw new TypeError(
        "This folder is unavailable in the current chat's project.",
      );
    }
    targetCtx.state.founderState.saveConversationFolder(
      chat.conversationId,
      chat.codeWorkspaceId,
    );
  }
  repairConversationClassifications({
    conversationId: chat.conversationId,
    founderState: targetCtx.state.founderState,
    scope: targetCtx.state.session.scope,
  });
  if (
    targetCtx.state.founderState
      .listChatRuns(chat.conversationId)
      .some(
        (run) =>
          run.status === "active" || run.status === "reconciliation_required",
      )
  ) {
    throw new TypeError("This conversation already has an active run.");
  }
  const classified = classifyUserPrompt(chat.prompt, chat.sensitivity);
  const now = new Date().toISOString();
  const execution = {
    attemptId: `attempt_${randomUUID()}`,
    conversationId: chat.conversationId,
    inputClassification: classified.classification,
    projectId: targetCtx.state.projectId ?? null,
    requestId: `chat_${randomUUID()}`,
    runId: `run_${randomUUID()}`,
    streamId: `stream_${randomUUID()}`,
    taskId: `task_${randomUUID()}`,
  };
  const conversation = targetCtx.state.founderState.loadConversation(
    chat.conversationId,
  );
  const userEvent = conversation.addMessage(
    targetCtx.state.session.scope,
    chat.conversationId,
    {
      content: chat.prompt,
      role: "user",
      sensitivity: classified.classification,
      sourcePointers: [],
      sourceTrust: "user",
      ...(chat.turnsBack ? { turnsBack: chat.turnsBack } : {}),
    },
  );
  const taskEvents = new targetCtx.state.TransactionalTaskEventStoreV2(
    targetCtx.state.localState,
  );
  const created = targetCtx.state.founderState.transaction((transaction) => {
    targetCtx.state.founderState.saveConversationWithClassificationAttestationsInTransaction(
      transaction,
      conversation,
      chat.conversationId!,
      [userEvent.id],
    );
    const run = targetCtx.state.founderState.appendChatRunInTransaction(
      transaction,
      {
        attempts: [
          {
            artifactLocators: [],
            attemptId: execution.attemptId,
            checkpointSequence: 0,
            createdAt: now,
            leaseStatus: "not_started",
            partialText: "",
            partialTextTruncated: false,
            requestId: execution.requestId,
            sourceLocators: [],
            status: "prepared",
            streamId: execution.streamId,
            taskId: execution.taskId,
            updatedAt: now,
          },
        ],
        contractVersion: "2026-09-12",
        conversationId: chat.conversationId!,
        createdAt: now,
        request: {
          inputClassification: classified.classification,
          ...(chat.intent ? { intent: chat.intent } : {}),
          ...(chat.modelId ? { modelId: chat.modelId } : {}),
          modelRoute: chat.routeId ?? "auto",
          promptDigest: createHash("sha256")
            .update(chat.prompt, "utf8")
            .digest("hex"),
          ...(chat.researchProviderId && chat.researchProviderId !== "brave"
            ? { researchProviderId: chat.researchProviderId }
            : {}),
        },
        revision: 1,
        runId: execution.runId,
        scope: targetCtx.state.session.scope,
        status: "active",
        updatedAt: now,
        userEventDigest: userEvent.eventHash,
        userEventId: userEvent.id,
      },
    );
    taskEvents.appendInTransaction(transaction, rtActiveSession(targetCtx), {
      contractVersion: "2026-08-12",
      idempotencyKey: `${execution.attemptId}.created`,
      occurredAt: now,
      payload: {
        descriptor: {
          family: "chat_assistant",
          name: chat.prompt.trim().slice(0, 120) || "Assistant task",
        },
        kind: "task.created",
        requestFingerprint: createHash("sha256")
          .update(
            JSON.stringify({
              conversationId: chat.conversationId,
              promptDigest: run.request.promptDigest,
              runId: run.runId,
              scope: targetCtx.state.session.scope,
              taskId: execution.taskId,
            }),
            "utf8",
          )
          .digest("hex"),
      },
      taskId: execution.taskId,
      type: "task.created",
    });
    if (
      (chat.chatMode && chat.chatMode !== "auto") ||
      chat.researchProviderId === "brave"
    ) {
      rtSaveExtendedChatRunMetadataInTransaction(
        targetCtx,
        transaction,
        execution.runId,
        {
          ...(chat.chatMode && chat.chatMode !== "auto"
            ? { chatMode: chat.chatMode }
            : {}),
          ...(chat.researchProviderId === "brave"
            ? { researchProviderId: "brave" }
            : {}),
        },
      );
    }
    if (companionReceipt) {
      targetCtx.state.founderState.saveCompanionChatReceiptInTransaction(
        transaction,
        companionReceipt,
        run,
      );
    }
    return run;
  });
  if (chat.excludeMemory !== true) {
    void rtRememberAutomaticChatStatement(
      targetCtx,
      chat.prompt,
      classified.classification,
      { conversationId: execution.conversationId },
    )
      .then((saved) => {
        if (saved.length > 0) {
          targetCtx.state.pendingRunMemorySaved.set(execution.runId, saved);
          if (targetCtx.state.pendingRunMemorySaved.size > 128) {
            const oldestKey = targetCtx.state.pendingRunMemorySaved
              .keys()
              .next().value;
            if (oldestKey) {
              targetCtx.state.pendingRunMemorySaved.delete(oldestKey);
            }
          }
        }
      })
      .catch(() => undefined);
  }
  const memoryConsideredAt = new Date().toISOString();
  targetCtx.state.founderState.transaction((transaction) => {
    const write = withoutChatRunRecordHash(created);
    targetCtx.state.founderState.appendChatRunInTransaction(transaction, {
      ...write,
      memoryConsideredAt,
      previousRecordHash: created.recordHash,
      revision: created.revision + 1,
      updatedAt: memoryConsideredAt,
    });
  });
  return {
    ...execution,
    userEventDigest: userEvent.eventHash,
    userEventId: userEvent.id,
  };
}

export function prepareChatRetry(
  ctx: FounderRuntimeContext,
  runId: unknown,
): FounderChatRetryPreparationV1 {
  if (
    typeof runId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)
  ) {
    throw new TypeError("Chat run identifier is invalid.");
  }
  const existing = ctx.state.founderState.loadChatRun(runId);
  if (!existing) throw new TypeError("Chat run is unavailable.");
  ctx.state.founderState.assertConversationContinuation(
    existing.conversationId,
  );
  const now = new Date().toISOString();
  let prepared: FounderChatRetryPreparationV1 | undefined;
  const taskEvents = new ctx.state.TransactionalTaskEventStoreV2(
    ctx.state.localState,
  );
  ctx.state.founderState.transaction((transaction) => {
    const current = ctx.state.founderState.loadChatRunInTransaction(
      transaction,
      runId,
    );
    if (!current || current.status !== "retryable") {
      throw new TypeError("Chat run is not retryable.");
    }
    if (current.attempts.length >= 4) {
      throw new TypeError("Chat retry limit has been reached.");
    }
    const prior = current.attempts.at(-1);
    if (
      !prior ||
      prior.leaseStatus !== "settled" ||
      ![
        "cancelled",
        "failed",
        "interrupted",
        "reconciliation_required",
      ].includes(prior.status)
    ) {
      throw new TypeError("Prior chat attempt has not settled.");
    }
    const reconciledArtifacts = ctx.state.documentRuntime.artifactsForLocators(
      prior.artifactLocators,
    );
    if (
      prior.artifactLocators.length > 0 &&
      reconciledArtifacts.length !== prior.artifactLocators.length
    ) {
      throw new TypeError("Prior chat artifacts require reconciliation.");
    }
    const conversation = ctx.state.founderState.loadConversationInTransaction(
      transaction,
      current.conversationId,
    );
    const anchored = conversation
      .project(ctx.state.session.scope, current.conversationId)
      .find((entry) => entry.eventId === current.userEventId);
    if (
      !anchored ||
      anchored.message.role !== "user" ||
      anchored.eventHash !== current.userEventDigest ||
      createHash("sha256")
        .update(anchored.message.content, "utf8")
        .digest("hex") !== current.request.promptDigest
    ) {
      throw new TypeError("Chat run user-event anchor is invalid.");
    }
    const execution: FounderChatExecutionV1 = {
      attemptId: `attempt_${randomUUID()}`,
      conversationId: current.conversationId,
      inputClassification: current.request.inputClassification,
      projectId: ctx.state.projectId ?? null,
      requestId: `chat_${randomUUID()}`,
      runId: current.runId,
      streamId: `stream_${randomUUID()}`,
      taskId: `task_${randomUUID()}`,
      userEventDigest: current.userEventDigest,
      userEventId: current.userEventId,
    };
    const priorExtendedMeta = rtLoadExtendedChatRunMetadataInTransaction(
      ctx,
      transaction,
      current.runId,
    );
    const input: FounderChatRetryPreparationV1["input"] = {
      ...(priorExtendedMeta?.chatMode
        ? { chatMode: priorExtendedMeta.chatMode }
        : {}),
      conversationId: current.conversationId,
      ...(current.request.intent ? { intent: current.request.intent } : {}),
      ...(current.request.modelId ? { modelId: current.request.modelId } : {}),
      prompt: anchored.message.content,
      routeId: retryRouteId(current.request.modelRoute),
      ...(priorExtendedMeta?.researchProviderId
        ? { researchProviderId: priorExtendedMeta.researchProviderId }
        : current.request.researchProviderId
          ? { researchProviderId: current.request.researchProviderId }
          : {}),
      ...(current.request.inputClassification === "public"
        ? {}
        : { sensitivity: current.request.inputClassification }),
    };
    const write = withoutChatRunRecordHash(current);
    ctx.state.founderState.appendChatRunInTransaction(transaction, {
      ...write,
      attempts: [
        ...current.attempts,
        {
          artifactLocators: [],
          attemptId: execution.attemptId,
          checkpointSequence: 0,
          createdAt: now,
          leaseStatus: "not_started",
          partialText: "",
          partialTextTruncated: false,
          requestId: execution.requestId,
          sourceLocators: [],
          status: "prepared",
          streamId: execution.streamId,
          taskId: execution.taskId,
          updatedAt: now,
        },
      ],
      previousRecordHash: current.recordHash,
      revision: current.revision + 1,
      status: "active",
      updatedAt: now,
    });
    taskEvents.appendInTransaction(transaction, rtActiveSession(ctx), {
      contractVersion: "2026-08-12",
      idempotencyKey: `${execution.attemptId}.created`,
      occurredAt: now,
      payload: {
        descriptor: {
          family: "chat_assistant",
          name:
            anchored.message.content.trim().slice(0, 120) || "Assistant task",
        },
        kind: "task.created",
        requestFingerprint: createHash("sha256")
          .update(
            JSON.stringify({
              attemptId: execution.attemptId,
              promptDigest: current.request.promptDigest,
              runId: current.runId,
              scope: ctx.state.session.scope,
              taskId: execution.taskId,
            }),
            "utf8",
          )
          .digest("hex"),
      },
      taskId: execution.taskId,
      type: "task.created",
    });
    prepared = {
      execution,
      input,
      ...(reconciledArtifacts.length > 0
        ? {
            reconciledDocument: {
              artifactLocators: prior.artifactLocators,
              artifacts: reconciledArtifacts,
              conversationId: current.conversationId,
              message:
                "I restored the structurally validated and render-verified document from the prior attempt. You can open or save it below; it is also available in Files.",
            },
          }
        : {}),
    };
  });
  if (!prepared) throw new TypeError("Chat retry could not be prepared.");
  const priorMeta = ctx.state.founderState.loadChatRunMetadata(runId);
  if (priorMeta?.route) {
    rtRecordScorecardEvent(ctx, {
      modelId: priorMeta.route.model,
      modelLabel: rtFriendlyModelLabel(
        ctx,
        priorMeta.route.providerId,
        priorMeta.route.model,
      ),
      outcome: "retry",
      providerId: priorMeta.route.providerId,
      taskKind: classifyTask(
        prepared.input.prompt,
        {},
        { hasActiveCodeWorkspace: Boolean(ctx.state.activeCodeWorkspace) },
      ),
    });
  }
  rtReconcileOrphanedLoopRuns(
    ctx,
    prepared.execution.conversationId,
    "retry_reconciled",
  );
  return prepared;
}

export function checkpointChatExecution(
  ctx: FounderRuntimeContext,
  execution: FounderChatExecutionV1,
  checkpoint: FounderChatCheckpointV1,
): boolean {
  if (
    !Number.isSafeInteger(checkpoint.sequence) ||
    checkpoint.sequence < 1 ||
    !/^[a-f0-9]{64}$/.test(checkpoint.eventDigest) ||
    !/^[a-f0-9]{64}$/.test(checkpoint.previousEventDigest)
  ) {
    throw new TypeError("Chat checkpoint identity is invalid.");
  }
  const ephemeral = ctx.state.ephemeralExecutions.get(execution.runId);
  if (ephemeral && ephemeral.attemptId === execution.attemptId) {
    return ephemeral.status === "active";
  }
  const targetCtx = resolveProjectContext(ctx, execution.projectId);
  let committed = false;
  targetCtx.state.founderState.transaction((transaction) => {
    const current = rtRequireChatExecution(targetCtx, transaction, execution);
    const attempt = current.attempts.at(-1)!;
    if (
      current.status === "completed" ||
      current.status === "retryable" ||
      current.status === "abandoned"
    ) {
      return;
    }
    if (attempt.status !== "prepared" && attempt.status !== "running") {
      throw new TypeError("Chat attempt cannot accept a checkpoint.");
    }
    const partialText = boundedChatText(checkpoint.partialText);
    const partialTextTruncated =
      Buffer.byteLength(checkpoint.partialText, "utf8") > 65_536;
    const sourceLocators = canonicalChatCompletionSources(
      checkpoint.sourceLocators ?? [],
    ).sourceLocators;
    if (checkpoint.sequence === attempt.checkpointSequence) {
      if (
        checkpoint.eventDigest !== attempt.eventDigest ||
        partialText !== attempt.partialText ||
        (attempt.partialTextTruncated || partialTextTruncated) !==
          attempt.partialTextTruncated ||
        (sourceLocators.length > 0 &&
          JSON.stringify(sourceLocators) !==
            JSON.stringify(attempt.sourceLocators))
      ) {
        throw new TypeError("Chat checkpoint conflicts with durable state.");
      }
      committed = true;
      return;
    }
    if (
      checkpoint.sequence !== attempt.checkpointSequence + 1 ||
      checkpoint.previousEventDigest !== (attempt.eventDigest ?? "0".repeat(64))
    ) {
      throw new TypeError("Chat checkpoint sequence is not contiguous.");
    }
    const updatedAt = new Date().toISOString();
    const write = withoutChatRunRecordHash(current);
    targetCtx.state.founderState.appendChatRunInTransaction(transaction, {
      ...write,
      attempts: [
        ...current.attempts.slice(0, -1),
        {
          ...attempt,
          checkpointSequence: checkpoint.sequence,
          eventDigest: checkpoint.eventDigest,
          leaseStatus: "active",
          partialText,
          partialTextTruncated:
            attempt.partialTextTruncated || partialTextTruncated,
          previousEventDigest: checkpoint.previousEventDigest,
          ...(sourceLocators.length > 0 ? { sourceLocators } : {}),
          status: "running",
          updatedAt,
        },
      ],
      previousRecordHash: current.recordHash,
      revision: current.revision + 1,
      updatedAt,
    });
    committed = true;
  });
  return committed;
}

export function requestChatCancellation(
  ctx: FounderRuntimeContext,
  execution: FounderChatExecutionV1,
): boolean {
  const ephemeral = ctx.state.ephemeralExecutions.get(execution.runId);
  if (ephemeral && ephemeral.attemptId === execution.attemptId) {
    if (ephemeral.status !== "active") return false;
    ephemeral.status = "cancelled";
    return true;
  }
  const targetCtx = resolveProjectContext(ctx, execution.projectId);
  let requested = false;
  targetCtx.state.founderState.transaction((transaction) => {
    const current = rtRequireChatExecution(targetCtx, transaction, execution);
    const attempt = current.attempts.at(-1)!;
    if (
      current.status === "completed" ||
      current.status === "retryable" ||
      current.status === "abandoned"
    ) {
      return;
    }
    if (attempt.status === "cancel_requested") {
      requested = true;
      return;
    }
    if (attempt.status !== "prepared" && attempt.status !== "running") {
      throw new TypeError("Chat attempt cannot be cancelled.");
    }
    const updatedAt = new Date().toISOString();
    const write = withoutChatRunRecordHash(current);
    targetCtx.state.founderState.appendChatRunInTransaction(transaction, {
      ...write,
      attempts: [
        ...current.attempts.slice(0, -1),
        {
          ...attempt,
          leaseStatus: "active",
          status: "cancel_requested",
          updatedAt,
        },
      ],
      previousRecordHash: current.recordHash,
      revision: current.revision + 1,
      updatedAt,
    });
    requested = true;
  });
  return requested;
}

type TransactionalTaskEventStore = InstanceType<
  FounderRuntimeContext["state"]["TransactionalTaskEventStoreV2"]
>;

function appendTerminalTaskEventIfOpen(
  taskEvents: TransactionalTaskEventStore,
  transaction: LocalStateTransaction,
  session: ReturnType<typeof rtActiveSession>,
  input: Parameters<TransactionalTaskEventStore["appendInTransaction"]>[2],
  options?: { readonly allowMissingInitial?: boolean },
): void {
  try {
    taskEvents.appendInTransaction(transaction, session, input);
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.name === "TaskEventIntegrityError" &&
      (/Terminal tasks cannot accept further events/iu.test(error.message) ||
        (options?.allowMissingInitial === true &&
          /(?:must begin with task\.created|requires initial task\.created)/iu.test(
            error.message,
          )))
    ) {
      return;
    }
    throw error;
  }
}

function recoverSingleActiveChatRun(
  ctx: FounderRuntimeContext,
  taskEvents: TaskRuntimeModule.TransactionalTaskEventStoreV2,
  loopRunStore: InstanceType<
    FounderRuntimeContext["state"]["ChatLoopRunStoreV1"]
  >,
  indexed: ChatRunRecordV1,
): void {
  const indexedAttempt = indexed.attempts.at(-1);
  const artifactLocators = indexedAttempt
    ? ctx.state.documentRuntime.artifactLocatorsForTask(indexedAttempt.taskId)
    : [];
  ctx.state.founderState.transaction((transaction) => {
    const current = ctx.state.founderState.loadChatRunInTransaction(
      transaction,
      indexed.runId,
    );
    const attempt = current?.attempts.at(-1);
    if (!current || current.status !== "active" || !attempt) return;
    const interruptedAt = new Date().toISOString();
    const write = withoutChatRunRecordHash(current);
    ctx.state.founderState.appendChatRunInTransaction(transaction, {
      ...write,
      attempts: [
        ...current.attempts.slice(0, -1),
        {
          ...attempt,
          artifactLocators: [...artifactLocators],
          completedAt: interruptedAt,
          leaseStatus: "settled",
          safeErrorCode: "restart_interrupted",
          status: "interrupted",
          updatedAt: interruptedAt,
        },
      ],
      previousRecordHash: current.recordHash,
      revision: current.revision + 1,
      status: "retryable",
      updatedAt: interruptedAt,
    });
    loopRunStore.closeOrphanedPendingRunsInTransaction(
      transaction,
      ctx.state.session.scope,
      current.conversationId,
      "restart_interrupted",
      interruptedAt,
    );
    appendTerminalTaskEventIfOpen(
      taskEvents,
      transaction,
      rtActiveSession(ctx),
      {
        contractVersion: "2026-08-12",
        idempotencyKey: `${attempt.attemptId}.interrupted`,
        occurredAt: interruptedAt,
        payload: {
          errorCode: "restart_interrupted",
          kind: "task.failed",
        },
        taskId: attempt.taskId,
        type: "task.failed",
      },
      { allowMissingInitial: true },
    );
  });
}

export function recoverInterruptedChatRuns(ctx: FounderRuntimeContext): void {
  const taskEvents = new ctx.state.TransactionalTaskEventStoreV2(
    ctx.state.localState,
  );
  const loopRunStore = new ctx.state.ChatLoopRunStoreV1(ctx.state.localState);
  const recoveredConversations = new Set<string>();
  for (const indexed of ctx.state.founderState.listActiveChatRuns()) {
    recoveredConversations.add(indexed.conversationId);
    recoverSingleActiveChatRun(ctx, taskEvents, loopRunStore, indexed);
  }
  for (const conversationId of recoveredConversations) {
    rtReconcileOrphanedLoopRuns(ctx, conversationId, "restart_interrupted");
  }
}

/**
 * Chunked async version of `recoverInterruptedChatRuns` used at startup so
 * large conversation histories are checked in small yielded steps instead of
 * freezing the main thread for seconds at launch.
 */
export async function recoverInterruptedChatRunsAsync(
  ctx: FounderRuntimeContext,
  batchSize = 5,
): Promise<void> {
  const taskEvents = new ctx.state.TransactionalTaskEventStoreV2(
    ctx.state.localState,
  );
  const loopRunStore = new ctx.state.ChatLoopRunStoreV1(ctx.state.localState);
  const recoveredConversations = new Set<string>();
  const summaries = ctx.state.founderState.listConversations("all");
  const boundedBatch = Math.max(1, Math.trunc(batchSize));
  for (let i = 0; i < summaries.length; i += boundedBatch) {
    const slice = summaries.slice(i, i + boundedBatch);
    for (const summary of slice) {
      const activeRuns = ctx.state.founderState
        .listChatRuns(summary.conversationId)
        .filter((run) => run.status === "active");
      for (const indexed of activeRuns) {
        recoveredConversations.add(indexed.conversationId);
        recoverSingleActiveChatRun(ctx, taskEvents, loopRunStore, indexed);
      }
    }
    if (i + boundedBatch < summaries.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  for (const conversationId of recoveredConversations) {
    rtReconcileOrphanedLoopRuns(ctx, conversationId, "restart_interrupted");
  }
}

export function rtReconcileOrphanedLoopRuns(
  ctx: FounderRuntimeContext,
  conversationId: string,
  code = "orphaned_run_recovered",
): void {
  if ((ctx.state.activeConversationRuns.get(conversationId) ?? 0) > 0) return;
  try {
    const loopRunStore = new ctx.state.ChatLoopRunStoreV1(ctx.state.localState);
    loopRunStore.closeOrphanedPendingRuns(
      ctx.state.session.scope,
      conversationId,
      code,
      new Date(ctx.state.now()).toISOString(),
    );
  } catch {
    // If the conversation has no valid loop index yet, leave normal validation intact.
  }
}

export function completeLocalChatExecution(
  ctx: FounderRuntimeContext,
  execution: FounderChatExecutionV1,
  rawAnswer: string,
  sourceTrust: "external" | "verified" = "verified",
  rawArtifactLocators: readonly ChatRunArtifactLocatorV1[] = [],
  sensitivity?: DataClassification,
  sourceCitations: readonly SourceCitation[] = [],
  extendedMetadata?: PersistedExtendedChatRunMetadataV1,
): void {
  const sanitizedAnswer = ctx.state.sanitizeCliAssistantText(rawAnswer);
  const answer = sanitizedAnswer.trim() ? sanitizedAnswer : rawAnswer;
  if (!answer.trim()) throw new TypeError("Chat answer is required.");
  const excludedArtifactIds = new Set(
    extendedMetadata?.supersededArtifactIds ?? [],
  );
  const taskArtifacts = ctx.state.documentRuntime.artifactLocatorsForTask(
    execution.taskId,
  );
  const seenArtifactIds = new Set(
    rawArtifactLocators.map((entry) => entry.artifactId),
  );
  const artifactLocators: readonly ChatRunArtifactLocatorV1[] = [
    ...rawArtifactLocators.filter(
      (entry) => !excludedArtifactIds.has(entry.artifactId),
    ),
    ...taskArtifacts.filter(
      (entry) =>
        !seenArtifactIds.has(entry.artifactId) &&
        !excludedArtifactIds.has(entry.artifactId),
    ),
  ];
  const ephemeral = ctx.state.ephemeralExecutions.get(execution.runId);
  if (ephemeral && ephemeral.attemptId === execution.attemptId) {
    ephemeral.status = "completed";
    const assistantSensitivity = highestDataClassification([
      execution.inputClassification,
      ...(sensitivity ? [sensitivity] : []),
    ]);
    if (ephemeral.privacyMode === "incognito") {
      ctx.state.incognitoSessions.appendTurn(execution.conversationId, {
        content: ephemeral.prompt,
        id: execution.userEventId,
        role: "user",
        sensitivity: execution.inputClassification,
      });
      ctx.state.incognitoSessions.appendTurn(execution.conversationId, {
        content: answer,
        role: "assistant",
        sensitivity: assistantSensitivity,
      });
    } else if (ctx.state.privateVault?.isUnlocked()) {
      const existing = ctx.state.privateVault.getConversation(
        execution.conversationId,
      );
      const nowIso = new Date(ctx.state.now()).toISOString();
      ctx.state.privateVault.saveConversation({
        id: execution.conversationId,
        messages: [
          ...(existing?.messages ?? []),
          {
            content: ephemeral.prompt,
            createdAt: nowIso,
            id: execution.userEventId,
            role: "user",
            sensitivity: execution.inputClassification,
          },
          {
            content: answer,
            createdAt: nowIso,
            role: "assistant",
            sensitivity: assistantSensitivity,
          },
        ],
        ...(existing?.title ? { title: existing.title } : {}),
      });
    }
    return;
  }
  const completionSources = canonicalChatCompletionSources(sourceCitations);
  const publicLocators = completionSources.sourceLocators.filter(
    (locator) => locator.kind === "public_web",
  );
  if (
    publicLocators.length !== completionSources.publicEvidenceSources.length
  ) {
    throw new TypeError(
      "Public chat citations require active search or fetch provenance.",
    );
  }
  const targetCtx = resolveProjectContext(ctx, execution.projectId);
  const assistantSensitivity = highestDataClassification([
    execution.inputClassification,
    ...(sensitivity ? [sensitivity] : []),
  ]);
  const conversation = targetCtx.state.founderState.loadConversation(
    execution.conversationId,
  );
  const taskEvents = new targetCtx.state.TransactionalTaskEventStoreV2(
    targetCtx.state.localState,
  );
  const receiptStore = new targetCtx.state.PublicEvidenceReceiptStoreV1(
    targetCtx.state.localState,
  );
  let completedAssistantEventId: string | undefined;
  targetCtx.state.founderState.transaction((transaction) => {
    let current = rtRequireChatExecution(targetCtx, transaction, execution);
    const latest = current.attempts.at(-1)!;
    if (current.status === "completed" && latest.status === "completed") {
      if (
        latest.partialText !== boundedChatText(answer) ||
        JSON.stringify(latest.artifactLocators) !==
          JSON.stringify(artifactLocators) ||
        JSON.stringify(latest.sourceLocators) !==
          JSON.stringify(completionSources.sourceLocators)
      ) {
        throw new TypeError("Chat completion conflicts with durable state.");
      }
      if (publicLocators.length > 0) {
        const restored = receiptStore.verifiedSourcesForParent({
          activeMessages: conversation.project(
            targetCtx.state.session.scope,
            execution.conversationId,
          ),
          conversationId: execution.conversationId,
          parentAttemptId: latest.attemptId,
          parentAttemptStatus: latest.status,
          parentInputClassification: current.request.inputClassification,
          parentRunId: current.runId,
          parentRunStatus: current.status,
          parentSourceLocators: latest.sourceLocators,
          scope: targetCtx.state.session.scope,
          taskId: latest.taskId,
          userEventDigest: current.userEventDigest,
          userEventId: current.userEventId,
        });
        if (
          JSON.stringify(restored) !==
          JSON.stringify(completionSources.publicEvidenceSources)
        ) {
          throw new TypeError(
            "Chat completion has no matching durable public evidence receipt.",
          );
        }
      }
      return;
    }
    if (latest.status === "prepared") {
      const write = withoutChatRunRecordHash(current);
      current = targetCtx.state.founderState.appendChatRunInTransaction(
        transaction,
        {
          ...write,
          attempts: [
            ...current.attempts.slice(0, -1),
            {
              ...latest,
              leaseStatus: "active",
              status: "running",
              updatedAt: new Date().toISOString(),
            },
          ],
          previousRecordHash: current.recordHash,
          revision: current.revision + 1,
          updatedAt: new Date().toISOString(),
        },
      );
    }
    const running = current.attempts.at(-1)!;
    if (running.status !== "running") {
      throw new TypeError("Chat execution is not running.");
    }
    const completedAt = new Date().toISOString();
    const assistantEvent = conversation.addMessage(
      targetCtx.state.session.scope,
      execution.conversationId,
      {
        content: answer,
        role: "assistant",
        sensitivity: assistantSensitivity,
        sourcePointers: completionSources.sourcePointers,
        sourceTrust,
      },
    );
    const activeMessages = conversation.project(
      targetCtx.state.session.scope,
      execution.conversationId,
    );
    const userMessage = activeMessages.find(
      (entry) => entry.eventId === execution.userEventId,
    );
    const assistantMessage = activeMessages.find(
      (entry) => entry.eventId === assistantEvent.id,
    );
    if (
      !userMessage ||
      userMessage.eventHash !== execution.userEventDigest ||
      !assistantMessage
    ) {
      throw new TypeError("Chat completion conversation anchors are invalid.");
    }
    targetCtx.state.founderState.saveConversationInTransaction(
      transaction,
      conversation,
      execution.conversationId,
    );
    if (completionSources.publicEvidenceSources.length > 0) {
      receiptStore.recordInTransaction(transaction, {
        assistantMessage,
        conversationId: execution.conversationId,
        finalClassification: assistantSensitivity,
        occurredAt: completedAt,
        parentChatAttemptId: running.attemptId,
        parentChatRunId: current.runId,
        parentInputClassification: current.request.inputClassification,
        scope: targetCtx.state.session.scope,
        sources: completionSources.publicEvidenceSources,
        taskId: running.taskId,
        userMessage,
      });
    }
    const write = withoutChatRunRecordHash(current);
    targetCtx.state.founderState.appendChatRunInTransaction(transaction, {
      ...write,
      attempts: [
        ...current.attempts.slice(0, -1),
        {
          ...running,
          artifactLocators: [...artifactLocators],
          completedAt,
          leaseStatus: "settled",
          partialText: boundedChatText(answer),
          partialTextTruncated: Buffer.byteLength(answer, "utf8") > 65_536,
          sourceLocators: completionSources.sourceLocators,
          status: "completed",
          updatedAt: completedAt,
        },
      ],
      previousRecordHash: current.recordHash,
      revision: current.revision + 1,
      status: "completed",
      updatedAt: completedAt,
    });
    completedAssistantEventId = assistantEvent.id;
    if (extendedMetadata) {
      rtSaveExtendedChatRunMetadataInTransaction(
        targetCtx,
        transaction,
        current.runId,
        extendedMetadata,
      );
    }
    appendTerminalTaskEventIfOpen(
      taskEvents,
      transaction,
      rtActiveSession(targetCtx),
      {
        contractVersion: "2026-08-12",
        idempotencyKey: `${execution.attemptId}.completed`,
        occurredAt: completedAt,
        payload: {
          kind: "task.completed",
          resultHash: createHash("sha256").update(answer, "utf8").digest("hex"),
        },
        taskId: execution.taskId,
        type: "task.completed",
      },
    );
  });
  if (completedAssistantEventId) {
    const existingMeta = targetCtx.state.founderState.loadChatRunMetadata(
      execution.runId,
    );
    targetCtx.state.founderState.saveChatRunMetadata(execution.runId, {
      ...existingMeta,
      assistantMessageId: completedAssistantEventId,
      userMessageId: execution.userEventId,
    });
  }
}

export function settleChatExecution(
  ctx: FounderRuntimeContext,
  execution: FounderChatExecutionV1,
  disposition: "cancelled" | "failed",
  safeErrorCode: string = disposition,
  errorMessage?: string,
  orchestration?: OrchestrationSummaryViewV1,
): void {
  const ephemeral = ctx.state.ephemeralExecutions.get(execution.runId);
  if (ephemeral && ephemeral.attemptId === execution.attemptId) {
    if (ephemeral.status === "active") {
      ephemeral.status = disposition;
    }
    return;
  }
  const targetCtx = resolveProjectContext(ctx, execution.projectId);
  let artifactLocators: readonly ChatRunArtifactLocatorV1[] = [];
  try {
    artifactLocators = targetCtx.state.documentRuntime.artifactLocatorsForTask(
      execution.taskId,
    );
  } catch {
    // Database may already be closed during app shutdown; settle safely.
    return;
  }
  const taskEvents = new targetCtx.state.TransactionalTaskEventStoreV2(
    targetCtx.state.localState,
  );
  try {
    targetCtx.state.founderState.transaction((transaction) => {
      const current = targetCtx.state.founderState.loadChatRunInTransaction(
        transaction,
        execution.runId,
      );
      const attempt = current?.attempts.at(-1);
      if (!current || !attempt || attempt.attemptId !== execution.attemptId) {
        throw new TypeError("Chat execution identity is unavailable.");
      }
      if (
        current.status === "completed" ||
        current.status === "retryable" ||
        current.status === "abandoned"
      ) {
        return;
      }
      const completedAt = new Date().toISOString();
      const write = withoutChatRunRecordHash(current);
      targetCtx.state.founderState.appendChatRunInTransaction(transaction, {
        ...write,
        attempts: [
          ...current.attempts.slice(0, -1),
          {
            ...attempt,
            artifactLocators: [...artifactLocators],
            completedAt,
            leaseStatus: "settled",
            safeErrorCode,
            status: disposition,
            updatedAt: completedAt,
          },
        ],
        previousRecordHash: current.recordHash,
        revision: current.revision + 1,
        status: "retryable",
        updatedAt: completedAt,
      });
      if (errorMessage || orchestration) {
        rtSaveExtendedChatRunMetadataInTransaction(
          targetCtx,
          transaction,
          current.runId,
          {
            ...(errorMessage ? { errorMessage } : {}),
            ...(orchestration ? { orchestration } : {}),
          },
        );
      }
      appendTerminalTaskEventIfOpen(
        taskEvents,
        transaction,
        rtActiveSession(targetCtx),
        disposition === "cancelled"
          ? {
              contractVersion: "2026-08-12",
              idempotencyKey: `${execution.attemptId}.cancelled`,
              occurredAt: completedAt,
              payload: {
                kind: "task.cancelled",
                reason: "Founder cancelled the chat request.",
              },
              taskId: execution.taskId,
              type: "task.cancelled",
            }
          : {
              contractVersion: "2026-08-12",
              idempotencyKey: `${execution.attemptId}.failed`,
              occurredAt: completedAt,
              payload: { errorCode: safeErrorCode, kind: "task.failed" },
              taskId: execution.taskId,
              type: "task.failed",
            },
      );
    });
  } catch {
    // Database may already be closed during app shutdown; ignore settle error.
  }
}

export function artifactsForTask(
  ctx: FounderRuntimeContext,
  taskId: string,
): readonly DesktopArtifactViewV1[] {
  try {
    const locators = ctx.state.documentRuntime.artifactLocatorsForTask(taskId);
    if (locators.length === 0) return [];
    return ctx.state.documentRuntime.artifactsForLocators(locators);
  } catch {
    return [];
  }
}

export function rtRequireChatExecution(
  ctx: FounderRuntimeContext,
  transaction: LocalStateTransaction,
  execution: FounderChatExecutionV1,
) {
  const current = ctx.state.founderState.loadChatRunInTransaction(
    transaction,
    execution.runId,
  );
  const attempt = current?.attempts.at(-1);
  if (
    !current ||
    current.conversationId !== execution.conversationId ||
    !attempt ||
    attempt.attemptId !== execution.attemptId ||
    attempt.taskId !== execution.taskId ||
    attempt.requestId !== execution.requestId ||
    attempt.streamId !== execution.streamId
  ) {
    throw new TypeError("Chat execution identity is unavailable.");
  }
  return current;
}

/** Main-process-only encrypted state used by canonical scoped runtimes. */
export function getLocalState(ctx: FounderRuntimeContext): LocalStateStore {
  return ctx.state.localState;
}

export function getActions(
  ctx: FounderRuntimeContext,
): readonly FounderActionView[] {
  return ctx.state.actions.list().map((summary) => {
    const action = ctx.state.actions.get(summary.actionId);
    return {
      ...summary,
      payloadHash: action.payloadHash,
      previewHash: action.previewHash,
      revision: action.revision,
    };
  });
}

export function approveAction(
  ctx: FounderRuntimeContext,
  actionId: unknown,
): readonly FounderActionView[] {
  if (typeof actionId !== "string") {
    throw new TypeError("Action identifier is invalid.");
  }
  ctx.state.actions.approve(actionId, {
    deviceId: ctx.state.session.deviceId,
    sessionEpoch: ctx.state.workspaceEpoch,
    scope: ctx.state.session.scope,
  });
  return ctx.runtime.getActions();
}

export function cancelAction(
  ctx: FounderRuntimeContext,
  actionId: unknown,
): readonly FounderActionView[] {
  if (typeof actionId !== "string") {
    throw new TypeError("Action identifier is invalid.");
  }
  ctx.state.actions.cancel(actionId, {
    deviceId: ctx.state.session.deviceId,
    sessionEpoch: ctx.state.workspaceEpoch,
    scope: ctx.state.session.scope,
  });
  return ctx.runtime.getActions();
}

export function getAppearanceState(
  ctx: FounderRuntimeContext,
): FounderAppearanceState {
  return { preference: ctx.state.founderState.loadAppearancePreference() };
}

export interface OpenCommitmentCandidateV1 {
  readonly conversationId: string;
  readonly createdAt: string;
  readonly id: string;
  readonly snippet: string;
  readonly title: string;
  readonly turnId: string;
}

export interface OpenCommitmentScanResultV1 {
  readonly open: readonly OpenCommitmentCandidateV1[];
  readonly resolvedIds: readonly string[];
}

const COMMITMENT_PROMISE_RE =
  /\b(?:i['’]?ll\s+(?:send|follow\s+up|reply|check|share|update|get\s+back|book|confirm|call|email|arrange)|i\s+will\s+(?:send|follow\s+up|reply|check|share|update|get\s+back|book|confirm|call|email|arrange)|promise\s+to|remind\s+me\s+to)\b/iu;
const COMMITMENT_RESOLVED_RE =
  /\b(?:sent\b|already\s+(?:sent|replied|shared|checked|updated|done|finished|followed\s+up|booked|confirmed|called|emailed)|all\s+done|done\s+now|never\s+mind|no\s+longer\s+need|cancel(?:led)?\b|forget\s+about\s+that|sorted\s+that|handled\s+that|followed\s+up)\b/iu;
const COMMITMENT_STOP_WORDS = new Set([
  "that",
  "this",
  "with",
  "from",
  "will",
  "send",
  "have",
  "done",
  "sent",
  "over",
  "just",
  "today",
  "later",
  "tomorrow",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "week",
  "already",
  "about",
  "follow",
  "check",
  "share",
  "update",
  "back",
  "need",
  "cancel",
  "cancelled",
  "sorted",
  "handled",
  "never",
  "mind",
  "forget",
  "please",
  "remind",
  "promise",
  "reply",
  "book",
  "booked",
  "confirm",
  "confirmed",
  "email",
  "emailed",
  "call",
  "called",
]);

function commitmentKeywords(text: string): ReadonlySet<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/gu, " ")
    .split(/\s+/u);
  const out = new Set<string>();
  for (const word of words) {
    if (word.length >= 4 && !COMMITMENT_STOP_WORDS.has(word)) {
      out.add(word);
    }
  }
  return out;
}

/**
 * Bounded local scan over recent non-isolated, non-archived, non-private chats.
 * Excludes isolated/private/archived conversations before reading message text,
 * tracks all open promises per chat, and only emits explicit resolution IDs
 * when a later turn resolves a promise unambiguously.
 */
export function scanCommitmentsDetailed(
  ctx: FounderRuntimeContext,
  options?: {
    readonly limit?: number;
    readonly maxConversations?: number;
    readonly maxMessagesPerConversation?: number;
  },
): OpenCommitmentScanResultV1 {
  const maxConversations = Math.max(
    1,
    Math.min(50, options?.maxConversations ?? 15),
  );
  const maxMessages = Math.max(
    1,
    Math.min(100, options?.maxMessagesPerConversation ?? 20),
  );
  const limit = Math.max(1, Math.min(20, options?.limit ?? 10));

  const summaries = [...ctx.state.founderState.listConversations("all")].sort(
    (left, right) => right.updatedAt.localeCompare(left.updatedAt),
  );

  const open: OpenCommitmentCandidateV1[] = [];
  const resolvedIds = new Set<string>();
  let scanned = 0;

  for (const summary of summaries) {
    if (scanned >= maxConversations) break;
    const id = summary.conversationId;
    if (
      !id ||
      summary.archived === true ||
      id.startsWith("incog_") ||
      id.startsWith("private_") ||
      id.startsWith("vault_")
    ) {
      continue;
    }
    if (ctx.state.founderState.isConversationGoogleWorkspaceIsolated(id)) {
      continue;
    }
    scanned += 1;
    let projected;
    try {
      projected = ctx.state.founderState
        .loadConversation(id)
        .project(ctx.state.session.scope, id);
    } catch {
      continue;
    }
    if (projected.some((entry) => entry.message.sensitivity === "restricted")) {
      continue;
    }

    const recent = projected.slice(-maxMessages);
    let openTurns: {
      readonly createdAt: string;
      readonly id: string;
      readonly keywords: ReadonlySet<string>;
      readonly text: string;
    }[] = [];

    for (const entry of recent) {
      if (
        entry.message.role !== "user" ||
        typeof entry.message.content !== "string"
      ) {
        continue;
      }
      const text = entry.message.content.replace(/\s+/gu, " ").trim();
      if (!text) continue;

      const promise =
        COMMITMENT_PROMISE_RE.test(text) || registrationPlan(text);
      if (
        /\b(?:already|have|['’]ve) (?:registered|entered|signed up)\b/iu.test(
          text,
        )
      ) {
        const registrations = openTurns.filter((turn) =>
          registrationFollowUp(turn.text),
        );
        if (registrations.length === 1) {
          const registration = registrations[0]!;
          resolvedIds.add(`${id}:${registration.id}`);
          openTurns = openTurns.filter((turn) => turn !== registration);
        }
      }
      if (openTurns.length > 0 && COMMITMENT_RESOLVED_RE.test(text)) {
        if (openTurns.length === 1) {
          const only = openTurns[0]!;
          resolvedIds.add(`${id}:${only.id}`);
          openTurns = [];
          continue;
        }
        const replyKeywords = commitmentKeywords(text);
        if (replyKeywords.size > 0) {
          const remaining: typeof openTurns = [];
          for (const turn of openTurns) {
            let matched = false;
            for (const kw of replyKeywords) {
              if (turn.keywords.has(kw)) {
                matched = true;
                break;
              }
            }
            if (matched) {
              resolvedIds.add(`${id}:${turn.id}`);
            } else {
              remaining.push(turn);
            }
          }
          openTurns = remaining;
          if (!promise) continue;
        } else {
          // Ambiguous generic resolution ("Sent it.") when multiple promises are open:
          // keep all open turns unresolved rather than closing the wrong one.
          if (!promise) continue;
        }
      }

      if (promise) {
        openTurns.push({
          createdAt: entry.occurredAt,
          id: entry.eventId,
          keywords: commitmentKeywords(text),
          text,
        });
      }
    }

    for (const turn of openTurns) {
      if (open.length >= limit) break;
      open.push({
        conversationId: id,
        createdAt: turn.createdAt || summary.updatedAt,
        id: `${id}:${turn.id}`,
        snippet: turn.text.slice(0, 180),
        title: summary.title || "Recent chat",
        turnId: turn.id,
      });
    }
  }

  return {
    open,
    resolvedIds: [...resolvedIds],
  };
}

export function scanOpenCommitments(
  ctx: FounderRuntimeContext,
  options?: {
    readonly limit?: number;
    readonly maxConversations?: number;
    readonly maxMessagesPerConversation?: number;
  },
): readonly OpenCommitmentCandidateV1[] {
  return scanCommitmentsDetailed(ctx, options).open;
}

export function getConversations(
  ctx: FounderRuntimeContext,
): readonly FounderConversationView[] {
  return ctx.state.founderState
    .listConversations()
    .map((summary) => rtConversationView(ctx, summary));
}

export function getConversationSummaries(
  ctx: FounderRuntimeContext,
  sidebar = false,
  projectId?: string | null,
): readonly FounderConversationView[] {
  const targetCtx = resolveProjectContext(ctx, projectId);
  const summaries = sidebar
    ? targetCtx.state.founderState.listSidebarConversations()
    : targetCtx.state.founderState.listConversations("all");
  return summaries.map((summary) => {
    const conversationCtx = sidebar
      ? resolveProjectContext(targetCtx, summary.projectId ?? null)
      : targetCtx;
    const codeWorkspaceId =
      conversationCtx.state.founderState.loadConversationFolder(
        summary.conversationId,
      );
    const googleWorkspaceIsolated =
      conversationCtx.state.founderState.isConversationGoogleWorkspaceIsolated(
        summary.conversationId,
      );
    return {
      ...(summary.archived === true ? { archived: true } : {}),
      id: summary.conversationId,
      ...(codeWorkspaceId !== undefined ? { codeWorkspaceId } : {}),
      ...(googleWorkspaceIsolated ? { googleWorkspaceIsolated: true } : {}),
      messages: [],
      pinned: summary.pinned,
      projectId: summary.projectId ?? null,
      runs: [],
      title: summary.title,
      updatedAt: summary.updatedAt,
    };
  });
}

export function reserveAttachmentConversation(
  ctx: FounderRuntimeContext,
): string {
  const conversationId = `conversation_${randomUUID()}`;
  ctx.state.founderState.reserveConversation(conversationId);
  return conversationId;
}

export function importWorkspaceFile(
  ctx: FounderRuntimeContext,
  selectedPath: string,
  request: Parameters<DesktopWorkspaceFileRuntime["importSelectedFile"]>[1],
) {
  return ctx.state.workspaceFileRuntime.importSelectedFile(
    selectedPath,
    request,
  );
}

/**
 * Validates and imports a clipboard-pasted image (strict MIME allowlist,
 * 10 MB cap, magic-byte check) into the active workspace/project file store.
 */
/** Largest pasted text attached as a file (characters). */
const MAX_PASTED_TEXT_CHARS = 2_000_000;

/**
 * Attaches long pasted text as a .txt file. The text is the owner's own
 * input from the composer, stored like any other chat attachment.
 */
export async function importPastedText(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<{
  readonly conversationId?: string;
  readonly file: WorkspaceFileSummaryV1;
  readonly status: "imported";
}> {
  if (!isRecord(input)) {
    throw new TypeError("Pasted text import request is invalid.");
  }
  const allowedKeys = new Set([
    "conversationId",
    "destination",
    "name",
    "text",
  ]);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      throw new TypeError(`Pasted text import must not contain ${key}.`);
    }
  }
  const text = typeof input["text"] === "string" ? input["text"] : "";
  if (!text.trim()) throw new TypeError("Pasted text is empty.");
  if (text.length > MAX_PASTED_TEXT_CHARS) {
    throw new TypeError("Pasted text is too long to attach.");
  }
  const destination =
    input["destination"] === "workspace_knowledge"
      ? ("workspace_knowledge" as const)
      : ("chat_only" as const);
  let conversationId: string | undefined;
  if (input["conversationId"] !== undefined) {
    if (
      typeof input["conversationId"] !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input["conversationId"])
    ) {
      throw new TypeError("Conversation identifier is invalid.");
    }
    conversationId = input["conversationId"];
  }
  if (destination === "workspace_knowledge") {
    if (conversationId !== undefined) {
      throw new TypeError(
        "Workspace knowledge text cannot target a single conversation.",
      );
    }
  } else if (conversationId) {
    ctx.runtime.assertConversationContinuation(conversationId);
  } else {
    conversationId = ctx.runtime.reserveAttachmentConversation();
  }
  const rawName =
    typeof input["name"] === "string" && input["name"].trim()
      ? input["name"].trim()
      : "Pasted text.txt";
  const safeBase = rawName.replace(/[^A-Za-z0-9 ._-]/gu, "").slice(0, 80);
  const name = /\.txt$/iu.test(safeBase)
    ? safeBase
    : `${safeBase || "Pasted text"}.txt`;
  const file = await ctx.state.workspaceFileRuntime.importBytes({
    bytes: new TextEncoder().encode(text),
    displayName: name,
    request: {
      ...(conversationId ? { conversationId } : {}),
      destination,
    },
  });
  return {
    ...(conversationId ? { conversationId } : {}),
    file,
    status: "imported",
  };
}

export async function importPastedImage(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<{
  readonly conversationId?: string;
  readonly file: WorkspaceFileSummaryV1;
  readonly status: "imported";
}> {
  if (!isRecord(input)) {
    throw new TypeError("Pasted image import request is invalid.");
  }
  const allowedKeys = new Set([
    "conversationId",
    "dataUrl",
    "destination",
    "mimeType",
    "name",
    "projectId",
  ]);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      throw new TypeError(`Pasted image import must not contain ${key}.`);
    }
  }
  const dataUrl = typeof input["dataUrl"] === "string" ? input["dataUrl"] : "";
  const dataUrlMatch =
    /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/u.exec(
      dataUrl.trim(),
    );
  if (!dataUrlMatch) {
    throw new TypeError(
      "Pasted image must be a base64 PNG, JPEG, WebP, or GIF image.",
    );
  }
  const dataUrlMime = dataUrlMatch[1]!.toLowerCase() as PastedImageMimeTypeV1;
  const rawMime =
    typeof input["mimeType"] === "string" && input["mimeType"].trim()
      ? input["mimeType"].trim().toLowerCase()
      : dataUrlMime;
  if (
    !ALLOWED_PASTED_IMAGE_MIME_TYPES.includes(rawMime as PastedImageMimeTypeV1)
  ) {
    throw new TypeError(
      "Only PNG, JPEG, WebP, and GIF pasted images are supported.",
    );
  }
  if (rawMime !== dataUrlMime) {
    throw new TypeError(
      "Pasted image MIME type does not match the image payload.",
    );
  }
  const cleanedBase64 = dataUrlMatch[2]!.replace(/\s+/gu, "");
  const maxBase64Chars = Math.ceil((MAX_PASTED_IMAGE_BYTES * 4) / 3) + 8;
  if (!cleanedBase64 || cleanedBase64.length > maxBase64Chars) {
    throw new TypeError("Pasted image exceeds the 10 MB size limit.");
  }
  const bytes = Buffer.from(cleanedBase64, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PASTED_IMAGE_BYTES) {
    throw new TypeError("Pasted image exceeds the 10 MB size limit.");
  }
  const destination =
    input["destination"] === "workspace_knowledge"
      ? ("workspace_knowledge" as const)
      : ("chat_only" as const);
  let conversationId: string | undefined;
  if (input["conversationId"] !== undefined) {
    if (
      typeof input["conversationId"] !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input["conversationId"])
    ) {
      throw new TypeError("Conversation identifier is invalid.");
    }
    conversationId = input["conversationId"];
  }
  if (destination === "workspace_knowledge") {
    if (conversationId !== undefined) {
      throw new TypeError(
        "Workspace knowledge images cannot target a single conversation.",
      );
    }
  } else if (conversationId) {
    ctx.runtime.assertConversationContinuation(conversationId);
  } else {
    conversationId = ctx.runtime.reserveAttachmentConversation();
  }
  const name =
    typeof input["name"] === "string" && input["name"].trim()
      ? input["name"].trim()
      : "pasted-image";
  const file = await ctx.state.workspaceFileRuntime.importPastedImage({
    bytes: new Uint8Array(bytes),
    displayName: name,
    mimeType: rawMime as PastedImageMimeTypeV1,
    request: {
      ...(conversationId ? { conversationId } : {}),
      destination,
    },
  });
  return {
    ...(conversationId ? { conversationId } : {}),
    file,
    status: "imported",
  };
}

export function listWorkspaceFiles(ctx: FounderRuntimeContext) {
  return ctx.state.workspaceFileRuntime.listFiles();
}

export function deleteWorkspaceFile(
  ctx: FounderRuntimeContext,
  fileId: string,
) {
  return ctx.state.workspaceFileRuntime.deleteFile(fileId);
}

export function chatUsesWorkspaceFiles(
  ctx: FounderRuntimeContext,
  conversationId: string,
): boolean {
  return ctx.state.workspaceFileRuntime.hasConversationContext(conversationId);
}

export function assertConversationContinuation(
  ctx: FounderRuntimeContext,
  conversationId: string,
  projectId?: string | null,
): void {
  if (conversationId.startsWith("incog_")) {
    // A first message that failed or was stopped has no saved turn yet, but
    // the person can still carry on in the same private chat.
    const startedHere = [...ctx.state.ephemeralExecutions.values()].some(
      (entry) =>
        entry.privacyMode === "incognito" &&
        entry.conversationId === conversationId,
    );
    if (!startedHere && !ctx.state.incognitoSessions.has(conversationId)) {
      throw new TypeError("Incognito conversation is unavailable.");
    }
    return;
  }
  if (conversationId.startsWith("vault_")) {
    if (!ctx.state.privateVault || !ctx.state.privateVault.isUnlocked()) {
      throw new PrivateVaultLockedError();
    }
    const startedHere = [...ctx.state.ephemeralExecutions.values()].some(
      (entry) =>
        entry.privacyMode === "vault" &&
        entry.conversationId === conversationId,
    );
    if (
      !startedHere &&
      !ctx.state.privateVault.getConversation(conversationId)
    ) {
      throw new TypeError("Private vault conversation is unavailable.");
    }
    return;
  }
  const targetCtx = resolveProjectContext(ctx, projectId);
  targetCtx.state.founderState.assertConversationContinuation(conversationId);
}

export function resolveConversationContinuationProjectId(
  ctx: FounderRuntimeContext,
  conversationId: string,
): string | null | undefined {
  if (
    conversationId.startsWith("incog_") ||
    conversationId.startsWith("vault_")
  ) {
    assertConversationContinuation(ctx, conversationId);
    return undefined;
  }
  const ownerProjectId =
    ctx.state.founderState.resolveConversationOriginProjectId(conversationId);
  assertConversationContinuation(ctx, conversationId, ownerProjectId);
  return ownerProjectId;
}

export async function getConversation(
  ctx: FounderRuntimeContext,
  conversationId: unknown,
  resolveConnectorCitation?: (
    locator: ChatRunSourceLocatorV1,
  ) => Promise<FounderRestoredCitationV1 | undefined>,
  options?: { readonly projectId?: string | null },
): Promise<FounderConversationView> {
  if (
    typeof conversationId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(conversationId)
  ) {
    throw new TypeError("Conversation identifier is invalid.");
  }
  const targetCtx = resolveProjectContext(ctx, options?.projectId);
  const summary = targetCtx.state.founderState.findConversation(conversationId);
  if (!summary) throw new TypeError("Conversation is unavailable.");
  const connectorCitations = new Map<
    string,
    readonly FounderRestoredCitationV1[]
  >();
  if (resolveConnectorCitation) {
    for (const run of targetCtx.state.founderState.listChatRuns(
      conversationId,
    )) {
      const attempt = run.attempts.at(-1);
      if (!attempt) continue;
      const restored = (
        await Promise.all(
          attempt.sourceLocators
            .filter((locator) => locator.kind === "connector")
            .map(async (locator) => {
              try {
                return await resolveConnectorCitation(locator);
              } catch {
                return undefined;
              }
            }),
        )
      ).filter(
        (citation): citation is FounderRestoredCitationV1 =>
          citation !== undefined,
      );
      connectorCitations.set(`${run.runId}:${attempt.attemptId}`, restored);
    }
  }
  const view = rtConversationView(targetCtx, summary, connectorCitations);
  const codeWorkspaceId =
    targetCtx.state.founderState.loadConversationFolder(conversationId);
  return {
    ...view,
    projectId: summary.projectId ?? null,
    ...(codeWorkspaceId !== undefined ? { codeWorkspaceId } : {}),
  };
}

/**
 * What an owner could share from one project. Archived chats, and chats kept
 * apart because they read the owner's Google account, are never offered.
 * Private and Incognito chats aren't stored here at all.
 */
export function listShareableItems(
  ctx: FounderRuntimeContext,
  projectId: string,
): readonly CollabItemV1[] {
  const { documentRuntime, founderState, workspaceFileRuntime } =
    resolveProjectContext(ctx, projectId).state;
  const chats = getConversationSummaries(ctx, false, projectId).filter(
    (chat) =>
      chat.projectId === projectId &&
      !chat.archived &&
      !chat.googleWorkspaceIsolated,
  );
  const madeIn = new Map<string, Set<string>>();
  for (const { id } of chats) {
    for (const run of founderState.listChatRuns(id)) {
      for (const { artifactLocators } of run.attempts) {
        for (const { artifactId } of artifactLocators) {
          const from = madeIn.get(artifactId);
          if (from) from.add(id);
          else madeIn.set(artifactId, new Set([id]));
        }
      }
    }
  }
  return [
    ...chats.map(({ id, title, updatedAt }) => ({
      id,
      kind: "chat" as const,
      title,
      updatedAt,
    })),
    ...documentRuntime.listArtifacts().flatMap((file) => {
      const from = madeIn.get(file.artifactId);
      return from
        ? [
            {
              chatIds: [...from],
              fileName: `${file.title}.${file.format}`,
              id: file.artifactId,
              kind: "file" as const,
              sizeBytes: file.sizeBytes,
              title: file.title,
              updatedAt: file.createdAt,
            },
          ]
        : [];
    }),
    ...workspaceFileRuntime.listFiles().map((file) => ({
      fileName: file.displayName,
      id: file.fileId,
      kind: "file" as const,
      sizeBytes: file.sizeBytes,
      title: file.displayName,
      updatedAt: file.createdAt,
      uploaded: true,
    })),
  ];
}

export function readShareableFile(
  ctx: FounderRuntimeContext,
  projectId: string,
  fileId: string,
): {
  readonly bytes: Uint8Array;
  readonly fileName: string;
  readonly mimeType: string;
} {
  const { documentRuntime, workspaceFileRuntime } = resolveProjectContext(
    ctx,
    projectId,
  ).state;
  const made = documentRuntime
    .listArtifacts()
    .find(({ artifactId }) => artifactId === fileId);
  if (made) {
    return documentRuntime.getArtifactDownload({
      artifactId: made.artifactId,
      versionId: made.versionId,
    });
  }
  const uploaded = workspaceFileRuntime.readProjectFileBytes(fileId);
  if (!uploaded) throw new TypeError("That file is unavailable.");
  return {
    bytes: uploaded.bytes,
    fileName: uploaded.displayName,
    mimeType: uploaded.mediaType,
  };
}

export function setConversationArchived(
  ctx: FounderRuntimeContext,
  conversationId: unknown,
  archived: unknown,
  options?: { readonly projectId?: string | null },
): FounderConversationView {
  if (
    typeof conversationId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(conversationId) ||
    typeof archived !== "boolean"
  ) {
    throw new TypeError("Conversation archive request is invalid.");
  }
  const targetCtx = resolveProjectContext(ctx, options?.projectId);
  return rtConversationView(
    targetCtx,
    targetCtx.state.founderState.setConversationArchived(
      conversationId,
      archived,
    ),
  );
}

export function setConversationPinned(
  ctx: FounderRuntimeContext,
  conversationId: unknown,
  pinned: unknown,
  options?: { readonly projectId?: string | null },
): FounderConversationView {
  if (
    typeof conversationId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(conversationId) ||
    typeof pinned !== "boolean"
  ) {
    throw new TypeError("Conversation pin request is invalid.");
  }
  const targetCtx = resolveProjectContext(ctx, options?.projectId);
  return rtConversationView(
    targetCtx,
    targetCtx.state.founderState.setConversationPinned(conversationId, pinned),
  );
}

export function renameConversation(
  ctx: FounderRuntimeContext,
  conversationId: unknown,
  title: unknown,
  options?: { readonly projectId?: string | null },
): FounderConversationView {
  if (
    typeof conversationId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(conversationId) ||
    typeof title !== "string"
  ) {
    throw new TypeError("Conversation rename request is invalid.");
  }
  const targetCtx = resolveProjectContext(ctx, options?.projectId);
  return rtConversationView(
    targetCtx,
    targetCtx.state.founderState.renameConversation(conversationId, title),
  );
}

export function deleteConversation(
  ctx: FounderRuntimeContext,
  conversationId: unknown,
  options?: { readonly projectId?: string | null },
): readonly FounderConversationView[] {
  if (
    typeof conversationId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(conversationId)
  ) {
    throw new TypeError("Conversation identifier is invalid.");
  }
  const targetCtx = resolveProjectContext(ctx, options?.projectId);
  targetCtx.state.founderState.assertConversationContinuation(conversationId);
  targetCtx.state.founderState.deleteConversation(conversationId);
  targetCtx.state.conversationMemory.forgetConversation(conversationId);
  rtPurgeEphemeralMemoryForConversation(targetCtx, conversationId);
  return getConversationSummaries(targetCtx);
}

export function branchConversation(
  ctx: FounderRuntimeContext,
  input: unknown,
): {
  readonly conversationId: string;
  readonly title: string;
} {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Conversation branch request is invalid.");
  }
  const record = input as Record<string, unknown>;
  const sourceConversationId = record["conversationId"];
  const upToMessageId = record["upToMessageId"];
  if (
    typeof sourceConversationId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(sourceConversationId) ||
    typeof upToMessageId !== "string" ||
    !upToMessageId.trim() ||
    upToMessageId.length > 256
  ) {
    throw new TypeError("Conversation branch request is invalid.");
  }
  ctx.state.founderState.assertConversationContinuation(sourceConversationId);
  const sourceSummary =
    ctx.state.founderState.findConversation(sourceConversationId);
  if (!sourceSummary) {
    throw new TypeError("Conversation is unavailable.");
  }
  const projected = ctx.state.founderState
    .loadConversation(sourceConversationId)
    .project(ctx.state.session.scope, sourceConversationId)
    .filter(
      (entry) =>
        entry.message.role === "user" || entry.message.role === "assistant",
    );
  if (projected.length === 0) {
    throw new TypeError("Conversation has no messages to branch from.");
  }
  let targetIndex = projected.findIndex(
    (entry) => entry.eventId === upToMessageId,
  );
  if (targetIndex < 0) {
    const msgIdxMatch = new RegExp(
      `^${sourceConversationId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}-msg-(\\d+)$`,
    ).exec(upToMessageId);
    if (msgIdxMatch?.[1]) {
      const parsedIdx = Number(msgIdxMatch[1]);
      if (
        Number.isSafeInteger(parsedIdx) &&
        parsedIdx >= 0 &&
        parsedIdx < projected.length
      ) {
        targetIndex = parsedIdx;
      }
    }
  }
  if (targetIndex < 0) {
    const runPrefix = `${sourceConversationId}-run-`;
    if (upToMessageId.startsWith(runPrefix)) {
      const runId = upToMessageId.slice(runPrefix.length);
      const run = ctx.state.founderState
        .listChatRuns(sourceConversationId)
        .find((entry) => entry.runId === runId);
      if (run?.userEventId) {
        const userIdx = projected.findIndex(
          (entry) => entry.eventId === run.userEventId,
        );
        if (userIdx >= 0) {
          targetIndex =
            projected[userIdx + 1]?.message.role === "assistant"
              ? userIdx + 1
              : userIdx;
        }
      }
    }
  }
  if (targetIndex < 0) {
    // Fallback: if the renderer passed an optimistic client message ID for the latest turn, branch all turns.
    targetIndex = projected.length - 1;
  }

  // A branch carries the version it was made from, not the ones it replaced.
  const slice = ctx.state.contextEngine.conversationPath(
    projected,
    projected[targetIndex]!.eventId,
  );
  const branchedId = `conv_${randomUUID().replace(/-/gu, "")}`;
  ctx.state.founderState.bindConversationOrigin(branchedId);
  const branchedConversation =
    ctx.state.founderState.loadConversation(branchedId);
  const createdEventIds: string[] = [];
  for (const entry of slice) {
    const added = branchedConversation.addMessage(
      ctx.state.session.scope,
      branchedId,
      {
        content: entry.message.content,
        role: entry.message.role,
        sensitivity: entry.message.sensitivity,
        sourcePointers: entry.message.sourcePointers,
        sourceTrust: entry.message.sourceTrust,
      },
    );
    createdEventIds.push(added.id);
  }
  ctx.state.founderState.transaction((transaction) => {
    ctx.state.founderState.saveConversationWithClassificationAttestationsInTransaction(
      transaction,
      branchedConversation,
      branchedId,
      createdEventIds,
    );
  });
  const baseTitle =
    (sourceSummary.title || "Conversation")
      .replace(/\s+\(Branch\)$/iu, "")
      .trim()
      .slice(0, 100) || "Conversation";
  const branchTitle = `${baseTitle} (Branch)`;
  ctx.state.founderState.renameConversation(branchedId, branchTitle);
  return {
    conversationId: branchedId,
    title: branchTitle,
  };
}

const CONVERSATION_INDEX_TABLE = "conversation.index";
const CONVERSATION_INDEX_RESOURCE = "conversations";
const CONVERSATION_LIFECYCLE_TABLE = "conversation.lifecycle";

export interface MoveConversationToProjectOptionsV1 {
  readonly principalState?: FounderStateModule.FounderPrincipalStateStore;
  readonly validProjectIds?: readonly string[];
}

export interface MoveConversationToProjectResultV1 {
  readonly conversationId: string;
  readonly projectId: string | null;
}

export interface MoveConversationToPrivateVaultResultV1 {
  readonly removedConversationId: string;
  readonly vaultConversationId: string;
}

function conversationOriginResource(conversationId: string): string {
  return `conversation-origin-${createHash("sha256")
    .update(conversationId, "utf8")
    .digest("hex")
    .slice(0, 32)}`;
}

function compareConversationSummaries(
  left: FounderStateModule.FounderConversationSummary,
  right: FounderStateModule.FounderConversationSummary,
): number {
  const pinOrder = Number(right.pinned === true) - Number(left.pinned === true);
  return pinOrder || right.updatedAt.localeCompare(left.updatedAt);
}

function readPrincipalStateValue<T>(
  principalState: FounderStateModule.FounderPrincipalStateStore,
  resource: string,
): T | undefined {
  if (principalState.loadResult) {
    const result = principalState.loadResult<T>(resource);
    return result.status === "present" ? result.value : undefined;
  }
  return principalState.load<T>(resource);
}

function assertTargetProjectExists(
  ctx: FounderRuntimeContext,
  projectId: string,
  options?: MoveConversationToProjectOptionsV1,
): void {
  if (options?.validProjectIds !== undefined) {
    if (!options.validProjectIds.includes(projectId)) {
      throw new TypeError("Target project was not found.");
    }
    return;
  }
  if (options?.principalState) {
    const catalogue = readPrincipalStateValue<{
      readonly projects?: readonly {
        readonly id?: unknown;
        readonly status?: unknown;
      }[];
    }>(
      options.principalState,
      `projects_${ctx.state.session.scope.workspaceId}`,
    );
    const match = Array.isArray(catalogue?.projects)
      ? catalogue.projects.find((entry) => entry?.id === projectId)
      : undefined;
    if (!match) {
      throw new TypeError("Target project was not found.");
    }
    if (match.status === "archived") {
      throw new TypeError("Cannot move a chat into an archived project.");
    }
    return;
  }
  throw new TypeError("Target project was not found.");
}

export function moveConversationToProject(
  ctx: FounderRuntimeContext,
  conversationId: unknown,
  projectId: unknown,
  options?: MoveConversationToProjectOptionsV1,
): MoveConversationToProjectResultV1 {
  if (typeof conversationId !== "string" || !conversationId) {
    throw new TypeError("Conversation identifier is invalid.");
  }
  if (conversationId.startsWith("vault_")) {
    throw new TypeError(
      "Private Vault chats cannot be moved to a regular project.",
    );
  }
  if (conversationId.startsWith("incog_")) {
    throw new TypeError("Incognito chats cannot be moved to a project.");
  }
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(conversationId)) {
    throw new TypeError("Conversation identifier is invalid.");
  }
  const normalizedProjectId = projectId === null ? null : projectId;
  if (
    normalizedProjectId !== null &&
    (typeof normalizedProjectId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(normalizedProjectId))
  ) {
    throw new TypeError("Project identifier is invalid.");
  }
  if (normalizedProjectId !== null) {
    assertTargetProjectExists(ctx, normalizedProjectId, options);
  }
  if (options?.principalState) {
    const origin = readPrincipalStateValue<{
      readonly conversationId?: unknown;
      readonly deleted?: unknown;
      readonly workspaceId?: unknown;
    }>(options.principalState, conversationOriginResource(conversationId));
    if (
      origin &&
      (origin.deleted === true ||
        origin.conversationId !== conversationId ||
        origin.workspaceId !== ctx.state.session.scope.workspaceId)
    ) {
      throw new TypeError("Conversation belongs to a different workspace.");
    }
  }
  if (
    ctx.state.founderState
      .listChatRuns(conversationId)
      .some((run) => run.status === "active")
  ) {
    throw new TypeError(
      "Wait for the active reply to finish before moving this chat.",
    );
  }

  ctx.state.localState.transaction((transaction) => {
    const tombstone = transaction.latestHistory<{ readonly reason?: unknown }>(
      CONVERSATION_LIFECYCLE_TABLE,
      ctx.state.session.scope,
      conversationId,
    )?.payload;
    if (tombstone?.reason === "user_deleted") {
      throw new TypeError("Conversation was deleted.");
    }
    const index =
      transaction.latestHistory<
        readonly FounderStateModule.FounderConversationSummary[]
      >(
        CONVERSATION_INDEX_TABLE,
        ctx.state.session.scope,
        CONVERSATION_INDEX_RESOURCE,
      )?.payload ?? [];
    const existing = index.find(
      (entry) => entry.conversationId === conversationId,
    );
    if (!existing) {
      throw new TypeError("Conversation is unavailable.");
    }
    const preserved: Record<string, unknown> = { ...existing };
    delete preserved["projectId"];
    const updatedSummary: FounderStateModule.FounderConversationSummary = {
      ...preserved,
      conversationId: existing.conversationId,
      ...(existing.customTitle === true ? { customTitle: true } : {}),
      pinned: existing.pinned === true,
      ...(normalizedProjectId !== null
        ? { projectId: normalizedProjectId }
        : {}),
      title:
        typeof existing.title === "string" && existing.title.trim()
          ? existing.title.trim().slice(0, 140)
          : "Untitled chat",
      updatedAt: existing.updatedAt,
    };
    const nextIndex = [
      ...index.filter((entry) => entry.conversationId !== conversationId),
      updatedSummary,
    ].sort(compareConversationSummaries);
    transaction.appendHistory({
      payload: nextIndex,
      resourceId: CONVERSATION_INDEX_RESOURCE,
      scope: ctx.state.session.scope,
      table: CONVERSATION_INDEX_TABLE,
    });
  });

  if (options?.principalState) {
    options.principalState.save(conversationOriginResource(conversationId), {
      conversationId,
      ...(normalizedProjectId !== null
        ? { projectId: normalizedProjectId }
        : {}),
      workspaceId: ctx.state.session.scope.workspaceId,
    });
  }
  ctx.state.conversationMemory.resetIndex();
  return {
    conversationId,
    projectId: normalizedProjectId,
  };
}

export function moveConversationToPrivateVault(
  ctx: FounderRuntimeContext,
  conversationId: unknown,
): MoveConversationToPrivateVaultResultV1 {
  const vault = ctx.state.privateVault;
  if (!vault || !vault.isUnlocked()) {
    throw new PrivateVaultLockedError(
      "Unlock your Private Vault first before moving a chat into it.",
    );
  }
  if (typeof conversationId !== "string" || !conversationId) {
    throw new TypeError("Conversation identifier is invalid.");
  }
  if (conversationId.startsWith("vault_")) {
    throw new TypeError("This chat is already in your Private Vault.");
  }
  if (conversationId.startsWith("incog_")) {
    throw new TypeError(
      "Incognito chats cannot be moved to your Private Vault.",
    );
  }
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(conversationId)) {
    throw new TypeError("Conversation identifier is invalid.");
  }

  ctx.state.founderState.assertConversationContinuation(conversationId);
  if (
    ctx.state.founderState
      .listChatRuns(conversationId)
      .some((run) => run.status === "active")
  ) {
    throw new TypeError(
      "Wait for the active reply to finish before moving this chat.",
    );
  }

  const index =
    ctx.state.localState.latestHistory<
      readonly FounderStateModule.FounderConversationSummary[]
    >(
      CONVERSATION_INDEX_TABLE,
      ctx.state.session.scope,
      CONVERSATION_INDEX_RESOURCE,
    )?.payload ?? [];
  const summary = index.find(
    (entry) =>
      entry.conversationId === conversationId &&
      entry.projectId === ctx.state.projectId,
  );
  if (!summary) {
    throw new TypeError("Conversation is unavailable.");
  }

  // The private copy cannot show older versions, so it keeps the current one.
  const projected = ctx.state.contextEngine
    .conversationPath(
      ctx.state.founderState
        .loadConversation(conversationId)
        .project(ctx.state.session.scope, conversationId),
    )
    .filter(
      (entry) =>
        entry.message.role === "user" || entry.message.role === "assistant",
    );

  const vaultMessages = projected.map((entry) => ({
    content: entry.message.content,
    createdAt: entry.occurredAt,
    id: `vault_msg_${entry.eventId}`,
    role: entry.message.role as "assistant" | "user",
    sensitivity: entry.message.sensitivity,
  }));
  const createdAt = vaultMessages[0]?.createdAt ?? summary.updatedAt;
  const updatedAt =
    vaultMessages.at(-1)?.createdAt &&
    vaultMessages.at(-1)!.createdAt > summary.updatedAt
      ? vaultMessages.at(-1)!.createdAt
      : summary.updatedAt;

  // Crash-safe step 1: write encrypted conversation into Private Vault and verify persistence first.
  const saved = vault.saveConversation({
    createdAt,
    messages: vaultMessages,
    title: summary.title,
    updatedAt,
  });
  const verified = vault.getConversation(saved.id);
  if (!verified || verified.messages.length !== vaultMessages.length) {
    throw new Error(
      "Could not verify the chat was saved to your Private Vault. Your original chat was left untouched.",
    );
  }

  // Crash-safe step 2: only after vault write succeeds, delete regular conversation and purge recall/vector index.
  ctx.state.founderState.deleteConversation(conversationId);
  ctx.state.conversationMemory.forgetConversation(conversationId);
  try {
    const cachedVectors =
      ctx.state.founderState.loadVectorCache("conversation");
    const entityPrefix = `${conversationId}:`;
    const filteredVectors = cachedVectors.filter(
      (entry) => !entry.entityId.startsWith(entityPrefix),
    );
    if (filteredVectors.length !== cachedVectors.length) {
      ctx.state.founderState.saveVectorCache("conversation", filteredVectors);
    }
  } catch {
    // Best-effort persisted vector cache cleanup; in-memory recall is already purged.
  }

  return {
    removedConversationId: conversationId,
    vaultConversationId: verified.id,
  };
}

/** What one chat request may spend, with the ceilings Settings may use. */
export async function getChatLimitsState(
  ctx: FounderRuntimeContext,
): Promise<FounderChatLimitsState> {
  const { CHAT_LOOP_LIMIT_CEILINGS_V1 } = await import("@teyrin/contracts");
  const limits = await rtChatLoopLimits(ctx);
  return {
    ceilings: {
      maxEstimatedCostUsdCents:
        CHAT_LOOP_LIMIT_CEILINGS_V1.maxEstimatedCostUsdCents,
      maxModelRounds: CHAT_LOOP_LIMIT_CEILINGS_V1.maxModelRounds,
      maxToolCalls: CHAT_LOOP_LIMIT_CEILINGS_V1.maxToolCalls,
      maxToolCallsPerRound: CHAT_LOOP_LIMIT_CEILINGS_V1.maxToolCallsPerRound,
    },
    maxEstimatedCostUsdCents: limits.maxEstimatedCostUsdCents,
    maxModelRounds: limits.maxModelRounds,
    maxToolCalls: limits.maxToolCalls,
    maxToolCallsPerRound: limits.maxToolCallsPerRound,
  };
}

export async function setChatLimitsPreference(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<FounderChatLimitsState> {
  const record =
    typeof input === "object" && input !== null
      ? (input as Record<string, unknown>)
      : {};
  const rawRounds = record["maxModelRounds"];
  ctx.state.founderState.saveChatLimitsPreference({
    maxEstimatedCostUsdCents: Number(record["maxEstimatedCostUsdCents"]),
    ...(rawRounds !== undefined ? { maxModelRounds: Number(rawRounds) } : {}),
    maxToolCalls: Number(record["maxToolCalls"]),
    maxToolCallsPerRound: Number(record["maxToolCallsPerRound"]),
  });
  return ctx.runtime.getChatLimitsState();
}

export function setAppearancePreference(
  ctx: FounderRuntimeContext,
  input: unknown,
): FounderAppearanceState {
  if (input !== "dark" && input !== "light" && input !== "system") {
    throw new TypeError("Appearance preference is invalid.");
  }
  ctx.state.founderState.saveAppearancePreference(input);
  return ctx.runtime.getAppearanceState();
}

/**
 * Queues a mid-run user course-correction note for an active chat run.
 * Returns false when no matching run is currently streaming.
 */
export function steerChatRun(
  ctx: FounderRuntimeContext,
  runId: string,
  note: string,
): boolean {
  if (typeof runId !== "string" || typeof note !== "string") return false;
  const key = runId.trim();
  if (!key) return false;
  const runtime = ctx.state.activeChatRuntimes.get(key);
  if (!runtime) return false;
  return runtime.steerRun(key, note);
}

const MAX_REMEMBERED_UNUSED_STEERING_RUNS = 50;
const STEERING_CLEANUP_WAIT_MS = 5_000;

/**
 * Called when a chat run is cleaned up: remembers notes the run never used
 * and wakes anyone waiting for them.
 */
export function recordUnusedSteeringNotes(
  ctx: FounderRuntimeContext,
  runIds: readonly string[],
  notes: readonly string[],
): void {
  if (notes.length > 0) {
    const map = (ctx.state.unusedSteeringNotes ??= new Map());
    for (const runId of runIds) map.set(runId, notes);
    while (map.size > MAX_REMEMBERED_UNUSED_STEERING_RUNS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  const waiters = ctx.state.chatRunCleanupWaiters;
  if (!waiters) return;
  for (const runId of runIds) {
    const pending = waiters.get(runId);
    waiters.delete(runId);
    for (const resolve of pending ?? []) resolve();
  }
}

/**
 * Returns, once, the steering notes a run finished without using. Waits
 * briefly when the run is still being cleaned up.
 */
export async function takeUnusedSteeringNotes(
  ctx: FounderRuntimeContext,
  runId: string,
): Promise<readonly string[]> {
  if (typeof runId !== "string") return [];
  const key = runId.trim();
  if (!key) return [];
  if (ctx.state.activeChatRuntimes.has(key)) {
    await new Promise<void>((resolve) => {
      const waiters = (ctx.state.chatRunCleanupWaiters ??= new Map());
      const list = waiters.get(key) ?? [];
      list.push(resolve);
      waiters.set(key, list);
      setTimeout(resolve, STEERING_CLEANUP_WAIT_MS).unref?.();
    });
  }
  const notes = ctx.state.unusedSteeringNotes?.get(key) ?? [];
  ctx.state.unusedSteeringNotes?.delete(key);
  return notes;
}

const LOCAL_MODEL_MIN_WALL_CLOCK_MS = 30 * 60_000;

/** Loop limits: generous coding defaults for coding sessions, always honoring explicit owner Settings caps. */
export async function rtChatLoopLimits(
  ctx: FounderRuntimeContext,
  codingActive = false,
  isLocalModel = false,
): Promise<ChatLoopLimitsV1> {
  const {
    CHAT_LOOP_LIMIT_CEILINGS_V1,
    CODING_CHAT_LOOP_LIMITS_V1,
    DEFAULT_CHAT_LOOP_LIMITS_V1,
  } = await import("@teyrin/contracts");
  const base = codingActive
    ? CODING_CHAT_LOOP_LIMITS_V1
    : DEFAULT_CHAT_LOOP_LIMITS_V1;
  const applyLocalWallClock = (limits: ChatLoopLimitsV1): ChatLoopLimitsV1 =>
    isLocalModel
      ? {
          ...limits,
          maxWallClockMs: Math.min(
            CHAT_LOOP_LIMIT_CEILINGS_V1.maxWallClockMs,
            Math.max(limits.maxWallClockMs, LOCAL_MODEL_MIN_WALL_CLOCK_MS),
          ),
        }
      : limits;
  const preference = ctx.state.founderState.loadChatLimitsPreference();
  if (!preference) return applyLocalWallClock({ ...base });
  const maxToolCalls = codingActive
    ? Math.max(preference.maxToolCalls, CODING_CHAT_LOOP_LIMITS_V1.maxToolCalls)
    : preference.maxToolCalls;
  const maxModelRounds = codingActive
    ? Math.max(
        preference.maxModelRounds ?? 0,
        CODING_CHAT_LOOP_LIMITS_V1.maxModelRounds,
      )
    : (preference.maxModelRounds ?? base.maxModelRounds);
  const maxToolCallsPerRound = codingActive
    ? Math.max(
        preference.maxToolCallsPerRound,
        CODING_CHAT_LOOP_LIMITS_V1.maxToolCallsPerRound,
      )
    : preference.maxToolCallsPerRound;
  const maxEstimatedCostUsdCents = codingActive
    ? Math.max(
        preference.maxEstimatedCostUsdCents,
        CODING_CHAT_LOOP_LIMITS_V1.maxEstimatedCostUsdCents,
      )
    : preference.maxEstimatedCostUsdCents;
  return applyLocalWallClock({
    ...base,
    maxEstimatedCostUsdCents,
    maxModelRounds,
    maxToolCalls,
    maxToolCallsPerRound: Math.min(maxToolCallsPerRound, maxToolCalls),
  });
}

export function rtConversationView(
  ctx: FounderRuntimeContext,
  summary: {
    readonly archived?: boolean;
    readonly conversationId: string;
    readonly pinned: boolean;
    readonly title: string;
    readonly updatedAt: string;
  },
  connectorCitations: ReadonlyMap<
    string,
    readonly FounderRestoredCitationV1[]
  > = new Map(),
): FounderConversationView {
  const { archived, conversationId, pinned, title, updatedAt } = summary;
  const activeMessages = ctx.state.founderState
    .loadConversation(conversationId)
    .project(ctx.state.session.scope, conversationId);
  const current = new Set(
    ctx.state.contextEngine
      .conversationPath(activeMessages)
      .map((entry) => entry.eventId),
  );
  const messages = activeMessages.flatMap((entry) =>
    entry.message.role === "assistant" || entry.message.role === "user"
      ? [
          {
            content: entry.message.content,
            id: entry.eventId,
            ...(current.has(entry.eventId) ? {} : { replaced: true as const }),
            role: entry.message.role,
            ...(entry.message.turnsBack
              ? { turnsBack: entry.message.turnsBack }
              : {}),
          },
        ]
      : [],
  );
  const runs = ctx.state.founderState
    .listChatRuns(conversationId)
    .map((run) => {
      const attempt = run.attempts.at(-1)!;
      const metadata = ctx.state.founderState.loadChatRunMetadata(run.runId);
      const extendedMeta = rtLoadExtendedChatRunMetadata(ctx, run.runId);
      const citations = [
        ...rtRestoredCitations(
          ctx,
          run,
          attempt,
          activeMessages,
          metadata?.citations,
        ),
        ...(connectorCitations.get(`${run.runId}:${attempt.attemptId}`) ?? []),
      ];
      return {
        artifacts: ctx.state.documentRuntime.artifactsForLocators(
          attempt.artifactLocators,
        ),
        ...(metadata?.assistantMessageId
          ? { assistantMessageId: metadata.assistantMessageId }
          : {}),
        attemptId: attempt.attemptId,
        ...(metadata?.author ? { author: metadata.author } : {}),
        ...(extendedMeta?.chatMode ? { chatMode: extendedMeta.chatMode } : {}),
        citations,
        ...(extendedMeta?.errorMessage
          ? { errorMessage: extendedMeta.errorMessage }
          : {}),
        ...(metadata?.memorySaved && metadata.memorySaved.length > 0
          ? { memorySaved: metadata.memorySaved }
          : {}),
        ...(metadata?.memoryUsed && metadata.memoryUsed.length > 0
          ? { memoryUsed: metadata.memoryUsed }
          : {}),
        ...(extendedMeta?.orchestration
          ? { orchestration: extendedMeta.orchestration }
          : {}),
        partialText: attempt.partialText,
        partialTextTruncated: attempt.partialTextTruncated,
        ...(metadata?.route ? { route: metadata.route } : {}),
        ...(extendedMeta?.routeDecision
          ? { routeDecision: extendedMeta.routeDecision }
          : {}),
        runId: run.runId,
        ...(attempt.safeErrorCode
          ? { safeErrorCode: attempt.safeErrorCode }
          : {}),
        status: run.status,
        ...(metadata?.thinking ? { thinking: metadata.thinking } : {}),
        ...(metadata?.toolSteps && metadata.toolSteps.length > 0
          ? { toolSteps: metadata.toolSteps }
          : {}),
        ...(ctx.state.usageLog.forRun(run.runId)
          ? { usage: ctx.state.usageLog.forRun(run.runId)! }
          : {}),
        userEventId: run.userEventId,
        userMessageId: metadata?.userMessageId ?? run.userEventId,
        unavailableSourceCount: Math.max(
          0,
          attempt.sourceLocators.length - citations.length,
        ),
        ...(extendedMeta?.verificationReason
          ? { verificationReason: extendedMeta.verificationReason }
          : {}),
        ...(extendedMeta?.verificationStatus
          ? { verificationStatus: extendedMeta.verificationStatus }
          : {}),
      };
    });
  const googleWorkspaceIsolated =
    ctx.state.founderState.isConversationGoogleWorkspaceIsolated(
      conversationId,
    );
  return {
    ...(archived === true ? { archived: true } : {}),
    ...(googleWorkspaceIsolated ? { googleWorkspaceIsolated: true } : {}),
    id: conversationId,
    messages,
    pinned,
    runs,
    title,
    updatedAt,
  };
}

export function rtLoadExtendedChatRunMetadata(
  ctx: FounderRuntimeContext,
  runId: string,
): PersistedExtendedChatRunMetadataV1 | undefined {
  try {
    const stored = ctx.state.localState.readCurrent<unknown>(
      EXTENDED_CHAT_RUN_METADATA_TABLE,
      ctx.state.session.scope,
      extendedChatRunMetadataKey(runId),
    )?.payload;
    return normalisePersistedExtendedChatRunMetadata(stored);
  } catch {
    return undefined;
  }
}

export function rtLoadExtendedChatRunMetadataInTransaction(
  ctx: FounderRuntimeContext,
  transaction: LocalStateTransaction,
  runId: string,
): PersistedExtendedChatRunMetadataV1 | undefined {
  try {
    const stored = transaction.readCurrent<unknown>(
      EXTENDED_CHAT_RUN_METADATA_TABLE,
      ctx.state.session.scope,
      extendedChatRunMetadataKey(runId),
    )?.payload;
    return normalisePersistedExtendedChatRunMetadata(stored);
  } catch {
    return undefined;
  }
}

export function rtSaveExtendedChatRunMetadataInTransaction(
  ctx: FounderRuntimeContext,
  transaction: LocalStateTransaction,
  runId: string,
  patch: PersistedExtendedChatRunMetadataV1,
): void {
  const existing = rtLoadExtendedChatRunMetadataInTransaction(
    ctx,
    transaction,
    runId,
  );
  const merged = normalisePersistedExtendedChatRunMetadata({
    ...existing,
    ...patch,
  });
  if (!merged) return;
  transaction.replaceCurrent({
    payload: merged,
    resourceId: extendedChatRunMetadataKey(runId),
    scope: ctx.state.session.scope,
    table: EXTENDED_CHAT_RUN_METADATA_TABLE,
  });
}

export function rtSaveExtendedChatRunMetadata(
  ctx: FounderRuntimeContext,
  runId: string,
  patch: PersistedExtendedChatRunMetadataV1,
): void {
  ctx.state.localState.transaction((transaction) => {
    rtSaveExtendedChatRunMetadataInTransaction(ctx, transaction, runId, patch);
  });
}

export function rtRestoredCitations(
  ctx: FounderRuntimeContext,
  run: ChatRunRecordV1,
  attempt: ChatRunRecordV1["attempts"][number],
  activeMessages: readonly ConversationProjectionMessage[],
  metadataCitations?: readonly FounderStateModule.PersistedCitationV1[],
): readonly FounderRestoredCitationV1[] {
  const { conversationId } = run;
  const verificationInput = {
    activeMessages,
    conversationId,
    parentAttemptId: attempt.attemptId,
    parentAttemptStatus: attempt.status,
    parentInputClassification: run.request.inputClassification,
    parentRunId: run.runId,
    parentRunStatus: run.status,
    parentSourceLocators: attempt.sourceLocators,
    scope: ctx.state.session.scope,
    taskId: attempt.taskId,
    userEventDigest: run.userEventDigest,
    userEventId: run.userEventId,
  };
  let receiptSources: readonly PublicEvidenceReceiptSourceV1[];
  try {
    receiptSources = new ctx.state.PublicEvidenceReceiptStoreV1(
      ctx.state.localState,
    ).verifiedSourcesForParent(verificationInput);
  } catch {
    // Corrupt, partial or unverifiable receipt data is withheld.
    receiptSources = [];
  }
  const subordinate = new ctx.state.ChatLoopRunStoreV1(
    ctx.state.localState,
  ).eventsForConversation(ctx.state.session.scope, conversationId);
  const loopSources = subordinate.flatMap((events) =>
    ctx.state.verifiedPublicChatLoopSourcesForParentV1(
      events,
      verificationInput,
    ),
  );
  const metadataBySourceId = new Map(
    (metadataCitations ?? []).map((item) => [item.sourceId, item]),
  );
  const metadataByLocator = new Map(
    (metadataCitations ?? []).map((item) => [item.locator, item]),
  );
  const resolveWebTitle = (
    primaryTitle: string | undefined,
    sourceId: string,
    locator: string,
  ): string => {
    const isReadable = (candidate: string | undefined): candidate is string =>
      typeof candidate === "string" &&
      candidate.trim().length > 0 &&
      candidate.trim() !== locator &&
      !/^https?:\/\//iu.test(candidate.trim());
    if (isReadable(primaryTitle)) return primaryTitle.trim();
    const meta =
      metadataBySourceId.get(sourceId) ?? metadataByLocator.get(locator);
    if (isReadable(meta?.title)) return meta.title.trim();
    try {
      const parsed = new URL(locator);
      if (parsed.hostname) return parsed.hostname;
    } catch {
      // Fall through to locator.
    }
    return locator;
  };
  const restored: FounderRestoredCitationV1[] = [];
  const seenSourceIds = new Set<string>();
  const seenLocators = new Set<string>();
  const pushUnique = (entry: FounderRestoredCitationV1): void => {
    const idKey = entry.sourceId?.trim() ?? "";
    const locKey = entry.locator.trim();
    if (idKey && seenSourceIds.has(idKey)) return;
    if (locKey && seenLocators.has(locKey)) return;
    if (idKey) seenSourceIds.add(idKey);
    if (locKey) seenLocators.add(locKey);
    restored.push(entry);
  };
  const isSafePublicHttpUrl = (value: string): boolean => {
    try {
      const parsed = new URL(value.trim());
      return parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
      return false;
    }
  };
  for (const locator of attempt.sourceLocators) {
    if (locator.kind === "workspace" || locator.kind === "local_file") {
      const citation = ctx.state.workspaceFileRuntime.resolveCitation(
        conversationId,
        locator,
      );
      if (citation) {
        pushUnique({
          classification: citation.classification,
          locator: citation.locator,
          sourceId: locator.sourceId,
          title: citation.title,
        });
        continue;
      }
      // A connected service's record links to the service itself.
      const service = serviceForSourceId(locator.sourceId);
      if (service && locator.displayLocator.startsWith("https://")) {
        pushUnique({
          classification: "confidential" as const,
          locator: locator.displayLocator,
          sourceId: locator.sourceId,
          title: service,
        });
      }
      continue;
    }
    if (locator.kind !== "public_web") continue;
    const metaMatch =
      metadataBySourceId.get(locator.sourceId) ??
      metadataByLocator.get(locator.displayLocator);
    const receiptSource = receiptSources.find(
      (source) =>
        source.locator.sourceId === locator.sourceId &&
        source.locator.versionId === locator.versionId &&
        source.locator.checksum === locator.checksum &&
        source.locator.displayLocator === locator.displayLocator,
    );
    if (receiptSource) {
      pushUnique({
        ...(metaMatch?.claim ? { claim: metaMatch.claim } : {}),
        classification: "public" as const,
        locator: locator.displayLocator,
        sourceId: locator.sourceId,
        title: resolveWebTitle(
          receiptSource.title,
          locator.sourceId,
          locator.displayLocator,
        ),
      });
      continue;
    }
    const loopSource = loopSources.find(
      (source) =>
        source.locator.sourceId === locator.sourceId &&
        source.locator.versionId === locator.versionId &&
        source.locator.checksum === locator.checksum &&
        source.locator.displayLocator === locator.displayLocator,
    );
    if (loopSource) {
      pushUnique({
        ...(metaMatch?.claim ? { claim: metaMatch.claim } : {}),
        classification: loopSource.classification,
        locator: locator.displayLocator,
        sourceId: locator.sourceId,
        title: resolveWebTitle(
          undefined,
          locator.sourceId,
          locator.displayLocator,
        ),
      });
      continue;
    }
    // Fix 4: Marker-only or replayed public web runs still keep their saved URL, title, and claim.
    if (
      metaMatch &&
      metaMatch.classification === "public" &&
      isSafePublicHttpUrl(metaMatch.locator)
    ) {
      pushUnique({
        ...(metaMatch.claim ? { claim: metaMatch.claim } : {}),
        classification: "public" as const,
        locator: metaMatch.locator,
        sourceId: metaMatch.sourceId || locator.sourceId,
        title: resolveWebTitle(
          metaMatch.title,
          metaMatch.sourceId || locator.sourceId,
          metaMatch.locator,
        ),
      });
    }
  }
  for (const meta of metadataCitations ?? []) {
    if (
      meta.classification !== "public" ||
      !isSafePublicHttpUrl(meta.locator)
    ) {
      continue;
    }
    pushUnique({
      ...(meta.claim ? { claim: meta.claim } : {}),
      classification: "public" as const,
      locator: meta.locator,
      sourceId: meta.sourceId,
      title: resolveWebTitle(meta.title, meta.sourceId, meta.locator),
    });
  }
  return restored;
}

export interface CloudSyncCitationV1 {
  readonly claim?: string;
  readonly id: string;
  readonly locator: string;
  readonly title: string;
}

export interface CloudSyncConversationMessageV1 {
  readonly citations?: readonly CloudSyncCitationV1[];
  readonly content: string;
  readonly role: "assistant" | "user";
  readonly sensitivity?: DataClassification;
  readonly sourceTrust?: SourceTrust;
}

export interface CloudSyncConversationRecordV1 {
  readonly archived: boolean;
  readonly deleted?: boolean;
  readonly deletedAt?: string;
  readonly hasPrivateConnectorData?: boolean;
  readonly hasUntrustedExternalContent?: boolean;
  readonly id: string;
  readonly messages: readonly CloudSyncConversationMessageV1[];
  readonly metadataUpdatedAt?: string;
  readonly pinned: boolean;
  readonly projectId: string | null;
  readonly title: string;
  readonly updatedAt: string;
}

export interface CloudSyncDeletedConversationV1 {
  readonly conversationId: string;
  readonly deletedAt: string;
  readonly projectId: string | null;
}

export interface CloudSyncConversationsExportV1 {
  readonly conversations: readonly CloudSyncConversationRecordV1[];
  readonly deletions: readonly CloudSyncDeletedConversationV1[];
  readonly skippedLocalOnly: readonly {
    readonly id: string;
    readonly title: string;
  }[];
}

export interface CloudSyncApplyConversationOptionsV1 {
  readonly applyRemoteDeletions?: boolean;
  readonly mode?: "restore" | "sync";
}

export interface CloudSyncApplyConversationResultV1 {
  readonly action:
    "conflict_copy" | "created" | "deleted" | "unchanged" | "updated";
  readonly conversationId: string;
  readonly keptLocalAsPrimary?: boolean;
}

function isValidClassification(value: unknown): value is DataClassification {
  return (
    value === "public" ||
    value === "internal" ||
    value === "confidential" ||
    value === "restricted"
  );
}

function isValidSourceTrust(value: unknown): value is SourceTrust {
  return value === "user" || value === "verified" || value === "external";
}

function resolveImportedSensitivity(
  msg: CloudSyncConversationMessageV1,
): DataClassification {
  const incoming: DataClassification = isValidClassification(msg.sensitivity)
    ? msg.sensitivity
    : "internal";
  if (msg.role === "user") {
    const detected = classifyUserPrompt(msg.content).classification;
    return highestDataClassification([incoming, detected]);
  }
  return incoming;
}

function resolveImportedSourceTrust(
  msg: CloudSyncConversationMessageV1,
): SourceTrust {
  if (isValidSourceTrust(msg.sourceTrust)) {
    return msg.sourceTrust;
  }
  return msg.role === "user" ? "user" : "verified";
}

function resolveImportedSourcePointers(
  msg: CloudSyncConversationMessageV1,
): readonly { readonly locator: string; readonly sourceId: string }[] {
  if (!Array.isArray(msg.citations)) return [];
  const out: { readonly locator: string; readonly sourceId: string }[] = [];
  const seen = new Set<string>();
  for (const item of msg.citations.slice(0, 20)) {
    if (!item || typeof item !== "object") continue;
    const sourceId =
      typeof item.id === "string" ? item.id.trim().slice(0, 80) : "";
    const locator =
      typeof item.locator === "string"
        ? item.locator.trim().slice(0, 2_048)
        : "";
    if (!sourceId || !locator || seen.has(`${sourceId}|${locator}`)) continue;
    seen.add(`${sourceId}|${locator}`);
    out.push({ locator, sourceId });
  }
  return out;
}

function normalizeSyncMessageContentForComparison(
  msg: Pick<CloudSyncConversationMessageV1, "content" | "role">,
): string {
  return msg.role === "assistant"
    ? // Charts, maps and cards travel as words too, so the drawn and the worded
      // copy of one answer are the same answer.
      phoneReadableAnswerV1(stripLegacyDataImagesForCloudSync(msg.content))
    : msg.content;
}

function firstDivergentMessageIndex(
  a: readonly CloudSyncConversationMessageV1[],
  b: readonly CloudSyncConversationMessageV1[],
): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i += 1) {
    if (
      a[i]?.role !== b[i]?.role ||
      normalizeSyncMessageContentForComparison(a[i]!) !==
        normalizeSyncMessageContentForComparison(b[i]!)
    ) {
      return i;
    }
  }
  return minLen;
}

function deterministicBranchKey(
  messages: readonly CloudSyncConversationMessageV1[],
  divIdx: number,
): string {
  const pivot = messages[divIdx];
  const pivotText = pivot
    ? `${pivot.role}:${normalizeSyncMessageContentForComparison(pivot)}`
    : "";
  return createHash("sha256").update(pivotText, "utf8").digest("hex");
}

function canonicalMessageHistoryHash(
  messages: readonly CloudSyncConversationMessageV1[],
): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        messages.map((m) => ({
          content: normalizeSyncMessageContentForComparison(m),
          role: m.role,
        })),
      ),
      "utf8",
    )
    .digest("hex");
}

const PRIVATE_CONNECTOR_TOOL_NAME_RE =
  /^(?:gmail|calendar|drive|outlook|sharepoint|microsoft|google|github|notion|sentry|mail|personal_mail|personal_calendar|imap|caldav|linear|stripe|mcp|cloud_connector|connector|slack|hubspot|salesforce|jira|confluence)[._:]/iu;
const UNTRUSTED_EXTERNAL_TOOL_NAME_RE =
  /^(?:web|browser|computer|http|fetch)[._:]/iu;
const PRIVATE_CONNECTOR_SOURCE_ID_RE =
  /^(?:gmail|calendar|drive|outlook|sharepoint|microsoft|google|github|notion|sentry|mail|linear|stripe|mcp|connector)[._:]/iu;

/**
 * Strips any legacy inline base64 `data:image` / `dataUrl` / `thumbDataUrl`
 * blobs from message markdown before exporting to Cloud Sync so mobile devices
 * and follow-up model turns never receive bloated inline image payloads.
 */
export function stripLegacyDataImagesForCloudSync(content: string): string {
  return stripInlineDataImagesFromText(content);
}

/**
 * Exports all sync-eligible conversations (excluding Incognito, Private Vault,
 * and Local-only / restricted chats) plus deletion tombstones across root and
 * every supplied project partition.
 */
export function exportCloudSyncConversations(
  ctx: FounderRuntimeContext,
  projectIds: readonly string[],
): CloudSyncConversationsExportV1 {
  const seenIds = new Set<string>();
  const seenDeletions = new Set<string>();
  const conversations: CloudSyncConversationRecordV1[] = [];
  const deletions: CloudSyncDeletedConversationV1[] = [];
  const skippedLocalOnly: { readonly id: string; readonly title: string }[] =
    [];
  const scopes: readonly (string | null)[] = [null, ...projectIds];

  for (const projectId of scopes) {
    let targetCtx: FounderRuntimeContext;
    try {
      targetCtx = resolveProjectContext(ctx, projectId);
    } catch {
      continue;
    }
    const summaries = targetCtx.state.founderState.listConversations("all");
    for (const summary of summaries) {
      const id = summary.conversationId;
      if (
        !id ||
        seenIds.has(id) ||
        id.startsWith("incog_") ||
        id.startsWith("private_") ||
        id.startsWith("vault_")
      ) {
        continue;
      }
      seenIds.add(id);
      let projected;
      try {
        projected = targetCtx.state.founderState
          .loadConversation(id)
          .project(targetCtx.state.session.scope, id);
      } catch {
        continue;
      }

      // Finding #1: Local-only / restricted conversations NEVER leave this computer.
      const chatRuns = targetCtx.state.founderState.listChatRuns(id);
      const hasRestrictedMessage = projected.some(
        (entry) => entry.message.sensitivity === "restricted",
      );
      const hasLocalOnlyRun = chatRuns.some(
        (run) =>
          run.request.inputClassification === "restricted" ||
          run.request.modelRoute === "local_only" ||
          run.request.modelRoute === "auto:local",
      );
      const isGoogleWorkspaceIsolated =
        targetCtx.state.founderState.isConversationGoogleWorkspaceIsolated(id);
      if (
        hasRestrictedMessage ||
        hasLocalOnlyRun ||
        isGoogleWorkspaceIsolated
      ) {
        skippedLocalOnly.push({ id, title: summary.title });
        continue;
      }

      // Finding 5: Detect private connector tool calls/results and untrusted
      // external content so linked mobile devices preserve prompt-injection guards.
      let hasPrivateConnectorData = false;
      let hasUntrustedExternalContent = false;
      for (const run of chatRuns) {
        const meta = targetCtx.state.founderState.loadChatRunMetadata(
          run.runId,
        );
        for (const step of meta?.toolSteps ?? []) {
          if (PRIVATE_CONNECTOR_TOOL_NAME_RE.test(step.name)) {
            hasPrivateConnectorData = true;
            hasUntrustedExternalContent = true;
          } else if (UNTRUSTED_EXTERNAL_TOOL_NAME_RE.test(step.name)) {
            hasUntrustedExternalContent = true;
          }
        }
        for (const attempt of run.attempts) {
          for (const locator of attempt.sourceLocators) {
            if (
              serviceForSourceId(locator.sourceId) ||
              PRIVATE_CONNECTOR_SOURCE_ID_RE.test(locator.sourceId) ||
              locator.displayLocator.startsWith("teyrin-service://")
            ) {
              hasPrivateConnectorData = true;
              hasUntrustedExternalContent = true;
            } else if (/^https?:\/\//iu.test(locator.displayLocator)) {
              hasUntrustedExternalContent = true;
            }
          }
        }
      }

      const messages: CloudSyncConversationMessageV1[] = [];
      for (const entry of projected) {
        if (entry.message.sourceTrust === "external") {
          hasUntrustedExternalContent = true;
        }
        for (const ptr of entry.message.sourcePointers ?? []) {
          if (
            serviceForSourceId(ptr.sourceId) ||
            PRIVATE_CONNECTOR_SOURCE_ID_RE.test(ptr.sourceId) ||
            ptr.locator.startsWith("teyrin-service://")
          ) {
            hasPrivateConnectorData = true;
            hasUntrustedExternalContent = true;
          } else if (/^https?:\/\//iu.test(ptr.locator)) {
            hasUntrustedExternalContent = true;
          }
        }
        if (
          (entry.message.role === "user" ||
            entry.message.role === "assistant") &&
          typeof entry.message.content === "string"
        ) {
          const citations: CloudSyncCitationV1[] = [];
          for (const ptr of entry.message.sourcePointers ?? []) {
            if (!ptr.sourceId || !ptr.locator) continue;
            let title = ptr.sourceId;
            try {
              const parsedUrl = new URL(ptr.locator);
              if (parsedUrl.protocol === "https:") {
                title = parsedUrl.hostname.replace(/^www\./iu, "");
              }
            } catch {
              // Non-URL locator keeps sourceId as title
            }
            citations.push({
              id: ptr.sourceId,
              locator: ptr.locator,
              title,
            });
          }
          messages.push({
            ...(citations.length > 0 ? { citations } : {}),
            content:
              entry.message.role === "assistant"
                ? stripLegacyDataImagesForCloudSync(entry.message.content)
                : entry.message.content,
            role: entry.message.role,
            sensitivity: entry.message.sensitivity,
            sourceTrust: entry.message.sourceTrust,
          });
        }
      }
      if (messages.length === 0) continue;
      conversations.push({
        archived: summary.archived === true,
        ...(hasPrivateConnectorData ? { hasPrivateConnectorData: true } : {}),
        ...(hasUntrustedExternalContent
          ? { hasUntrustedExternalContent: true }
          : {}),
        id,
        messages,
        metadataUpdatedAt: summary.metadataUpdatedAt ?? summary.updatedAt,
        pinned: summary.pinned === true,
        projectId: projectId ?? summary.projectId ?? null,
        title: summary.title,
        updatedAt: summary.updatedAt,
      });
    }

    for (const del of targetCtx.state.founderState.listDeletedConversations()) {
      const id = del.conversationId;
      if (
        !id ||
        seenDeletions.has(id) ||
        seenIds.has(id) ||
        id.startsWith("incog_") ||
        id.startsWith("private_") ||
        id.startsWith("vault_")
      ) {
        continue;
      }
      seenDeletions.add(id);
      deletions.push({
        conversationId: id,
        deletedAt: del.deletedAt,
        projectId: projectId ?? del.projectId ?? null,
      });
    }
  }
  return { conversations, deletions, skippedLocalOnly };
}

function messagesPrefixMatch(
  shorter: readonly CloudSyncConversationMessageV1[],
  longer: readonly CloudSyncConversationMessageV1[],
): boolean {
  if (shorter.length > longer.length) return false;
  for (let i = 0; i < shorter.length; i += 1) {
    if (
      shorter[i]?.role !== longer[i]?.role ||
      normalizeSyncMessageContentForComparison(shorter[i]!) !==
        normalizeSyncMessageContentForComparison(longer[i]!)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Applies a decrypted synced conversation record (or deletion tombstone) into
 * local storage with strict privacy preservation and deterministic convergence:
 * - Preserves message `sensitivity` and `sourceTrust` (never downgrading).
 * - Handles locally deleted chats cleanly (skips on sync; un-tombstones on
 *   explicit backup restore).
 * - Uses a deterministic first-differing-message hash rule for offline clashes
 *   so every computer converges to the exact same primary chat + one sync copy.
 * - Tracks title/pin/archive timestamps via `metadataUpdatedAt` so changes sync
 *   cleanly and never revert.
 */
export function applyCloudSyncConversation(
  ctx: FounderRuntimeContext,
  record: CloudSyncConversationRecordV1,
  options?: CloudSyncApplyConversationOptionsV1,
): CloudSyncApplyConversationResultV1 {
  const mode = options?.mode ?? "sync";
  const applyRemoteDeletions = options?.applyRemoteDeletions !== false;
  const safeId = /^[A-Za-z0-9_-]{1,120}$/u.test(record.id)
    ? record.id
    : `sync_${createHash("sha256").update(record.id).digest("hex").slice(0, 16)}`;
  if (
    safeId.startsWith("incog_") ||
    safeId.startsWith("private_") ||
    safeId.startsWith("vault_")
  ) {
    return { action: "unchanged", conversationId: safeId };
  }

  let targetCtx: FounderRuntimeContext;
  try {
    targetCtx = resolveProjectContext(ctx, record.projectId ?? null);
  } catch {
    targetCtx = resolveProjectContext(ctx, null);
  }

  // Handle synced deletions (Finding #4)
  if (record.deleted === true) {
    if (mode === "restore" || !applyRemoteDeletions) {
      return { action: "unchanged", conversationId: safeId };
    }
    if (targetCtx.state.founderState.isConversationDeleted(safeId)) {
      return { action: "unchanged", conversationId: safeId };
    }
    const targetSummary = targetCtx.state.founderState
      .listConversations("all")
      .find((s) => s.conversationId === safeId);
    if (targetSummary) {
      targetCtx.state.founderState.deleteConversation(
        safeId,
        record.deletedAt ?? record.updatedAt,
      );
      return { action: "deleted", conversationId: safeId };
    }
    if (record.projectId !== null) {
      const rootCtx = resolveProjectContext(ctx, null);
      if (
        !rootCtx.state.founderState.isConversationDeleted(safeId) &&
        rootCtx.state.founderState
          .listConversations("all")
          .some((s) => s.conversationId === safeId)
      ) {
        rootCtx.state.founderState.deleteConversation(
          safeId,
          record.deletedAt ?? record.updatedAt,
        );
        return { action: "deleted", conversationId: safeId };
      }
    }
    return { action: "unchanged", conversationId: safeId };
  }

  const buildFreshStore = (
    targetId: string,
    messages: readonly CloudSyncConversationMessageV1[],
  ) => {
    const store = new targetCtx.state.contextEngine.ConversationEventStore();
    const attestationIds: string[] = [];
    for (const msg of messages) {
      const event = store.addMessage(targetCtx.state.session.scope, targetId, {
        content: msg.content,
        role: msg.role,
        sensitivity: resolveImportedSensitivity(msg),
        sourcePointers: resolveImportedSourcePointers(msg),
        sourceTrust: resolveImportedSourceTrust(msg),
      });
      attestationIds.push(event.id);
    }
    return { attestationIds, store };
  };

  const writeNewConversation = (
    targetId: string,
    title: string,
    messages: readonly CloudSyncConversationMessageV1[],
    meta: {
      readonly archived: boolean;
      readonly metadataUpdatedAt: string;
      readonly pinned: boolean;
    },
  ) => {
    targetCtx.state.founderState.bindConversationOrigin(targetId);
    const { attestationIds, store } = buildFreshStore(targetId, messages);
    targetCtx.state.founderState.saveConversationWithClassificationAttestations(
      store,
      targetId,
      attestationIds,
    );
    try {
      targetCtx.state.founderState.setConversationMetadataForSync(targetId, {
        archived: meta.archived,
        metadataUpdatedAt: meta.metadataUpdatedAt,
        pinned: meta.pinned,
        title: title.trim().slice(0, 120) || "Synced chat",
      });
    } catch {
      // Non-fatal
    }
  };

  const replaceConversation = (
    targetId: string,
    title: string,
    messages: readonly CloudSyncConversationMessageV1[],
    meta: {
      readonly archived: boolean;
      readonly metadataUpdatedAt: string;
      readonly pinned: boolean;
    },
  ) => {
    targetCtx.state.founderState.bindConversationOrigin(targetId);
    const { attestationIds, store } = buildFreshStore(targetId, messages);
    targetCtx.state.founderState.replaceConversationForSyncConflict(
      targetId,
      store,
      attestationIds,
    );
    try {
      targetCtx.state.founderState.setConversationMetadataForSync(targetId, {
        archived: meta.archived,
        metadataUpdatedAt: meta.metadataUpdatedAt,
        pinned: meta.pinned,
        title: title.trim().slice(0, 120) || "Synced chat",
      });
    } catch {
      // Non-fatal
    }
  };

  const incomingMeta = {
    archived: record.archived === true,
    metadataUpdatedAt: record.metadataUpdatedAt ?? record.updatedAt,
    pinned: record.archived === true ? false : record.pinned === true,
  };

  // Finding #2: Handle locally deleted conversations gracefully.
  if (targetCtx.state.founderState.isConversationDeleted(safeId)) {
    if (mode !== "restore") {
      return { action: "unchanged", conversationId: safeId };
    }
    targetCtx.state.founderState.restoreDeletedConversation(safeId);
    replaceConversation(safeId, record.title, record.messages, incomingMeta);
    return { action: "created", conversationId: safeId };
  }

  const summaries = targetCtx.state.founderState.listConversations("all");
  const existingSummary = summaries.find((s) => s.conversationId === safeId);

  if (!existingSummary) {
    writeNewConversation(safeId, record.title, record.messages, incomingMeta);
    return { action: "created", conversationId: safeId };
  }

  const applyMetadataIfNewer = (): boolean => {
    const incomingTitle = record.title.trim().slice(0, 120);
    const metaDiffers =
      (Boolean(incomingTitle) && incomingTitle !== existingSummary.title) ||
      incomingMeta.pinned !== (existingSummary.pinned === true) ||
      incomingMeta.archived !== (existingSummary.archived === true);
    const localMetaMs =
      Date.parse(
        existingSummary.metadataUpdatedAt ?? existingSummary.updatedAt,
      ) || 0;
    const remoteMetaMs = Date.parse(incomingMeta.metadataUpdatedAt) || 0;
    if (remoteMetaMs <= localMetaMs) return false;
    try {
      targetCtx.state.founderState.setConversationMetadataForSync(safeId, {
        archived: incomingMeta.archived,
        metadataUpdatedAt: incomingMeta.metadataUpdatedAt,
        pinned: incomingMeta.pinned,
        title: incomingTitle || existingSummary.title,
      });
      // Taking on the time alone is not news to the owner, but without it each
      // computer would keep sending the other its own.
      return metaDiffers;
    } catch {
      return false;
    }
  };

  const existingProjected = targetCtx.state.founderState
    .loadConversation(safeId)
    .project(targetCtx.state.session.scope, safeId);
  const localMessages: CloudSyncConversationMessageV1[] =
    existingProjected.flatMap((entry) =>
      entry.message.role === "user" || entry.message.role === "assistant"
        ? [
            {
              content: entry.message.content,
              role: entry.message.role,
              sensitivity: entry.message.sensitivity,
              sourceTrust: entry.message.sourceTrust,
            },
          ]
        : [],
    );

  // Identical message history: apply metadata changes if newer.
  if (
    localMessages.length === record.messages.length &&
    messagesPrefixMatch(localMessages, record.messages)
  ) {
    const changed = applyMetadataIfNewer();
    return {
      action: changed ? "updated" : "unchanged",
      conversationId: safeId,
    };
  }

  // Incoming is a strict continuation of local: append only new messages.
  if (messagesPrefixMatch(localMessages, record.messages)) {
    const aggregate = targetCtx.state.founderState.loadConversation(safeId);
    const newEventIds: string[] = [];
    for (let i = localMessages.length; i < record.messages.length; i += 1) {
      const msg = record.messages[i]!;
      const event = aggregate.addMessage(
        targetCtx.state.session.scope,
        safeId,
        {
          content: msg.content,
          role: msg.role,
          sensitivity: resolveImportedSensitivity(msg),
          sourcePointers: resolveImportedSourcePointers(msg),
          sourceTrust: resolveImportedSourceTrust(msg),
        },
      );
      newEventIds.push(event.id);
    }
    targetCtx.state.founderState.saveConversationWithClassificationAttestations(
      aggregate,
      safeId,
      newEventIds,
    );
    applyMetadataIfNewer();
    return { action: "updated", conversationId: safeId };
  }

  // Local is already strictly ahead of incoming: keep local messages intact,
  // but still apply newer metadata changes (title/pin/archive).
  if (messagesPrefixMatch(record.messages, localMessages)) {
    const metaChanged = applyMetadataIfNewer();
    return {
      action: metaChanged ? "updated" : "unchanged",
      conversationId: safeId,
    };
  }

  // Finding #3: Deterministic conflict convergence!
  // Both computers compute the exact same winner for `safeId` using the first
  // differing message hash, and place the displaced branch under a single
  // stable sync-copy ID so neither computer loops or creates extra copies.
  const divIdx = firstDivergentMessageIndex(localMessages, record.messages);
  const localKey = deterministicBranchKey(localMessages, divIdx);
  const remoteKey = deterministicBranchKey(record.messages, divIdx);
  const localWins =
    localKey !== remoteKey
      ? localKey < remoteKey
      : localMessages.length !== record.messages.length
        ? localMessages.length > record.messages.length
        : canonicalMessageHistoryHash(localMessages) <=
          canonicalMessageHistoryHash(record.messages);

  const baseTitle = (
    existingSummary.title ||
    record.title ||
    "Synced chat"
  ).slice(0, 95);

  if (localWins) {
    const conflictId = `${safeId.slice(0, 100)}__sync_${remoteKey.slice(0, 8)}`;
    if (
      targetCtx.state.founderState.isConversationDeleted(conflictId) &&
      mode !== "restore"
    ) {
      return {
        action: "unchanged",
        conversationId: conflictId,
        keptLocalAsPrimary: true,
      };
    }
    if (summaries.some((s) => s.conversationId === conflictId)) {
      return {
        action: "unchanged",
        conversationId: conflictId,
        keptLocalAsPrimary: true,
      };
    }
    writeNewConversation(
      conflictId,
      `${baseTitle} (sync copy)`,
      record.messages,
      {
        archived: false,
        metadataUpdatedAt: incomingMeta.metadataUpdatedAt,
        pinned: false,
      },
    );
    return {
      action: "conflict_copy",
      conversationId: conflictId,
      keptLocalAsPrimary: true,
    };
  }

  // Remote branch deterministically wins `safeId`:
  // 1) Preserve displaced local branch into its stable conflict copy first!
  const conflictId = `${safeId.slice(0, 100)}__sync_${localKey.slice(0, 8)}`;
  if (
    !summaries.some((s) => s.conversationId === conflictId) &&
    !targetCtx.state.founderState.isConversationDeleted(conflictId)
  ) {
    writeNewConversation(
      conflictId,
      `${baseTitle} (sync copy)`,
      localMessages,
      {
        archived: false,
        metadataUpdatedAt:
          existingSummary.metadataUpdatedAt ?? existingSummary.updatedAt,
        pinned: false,
      },
    );
  }
  // 2) Atomically replace `safeId` with the winning remote branch.
  replaceConversation(safeId, record.title, record.messages, incomingMeta);
  return {
    action: "conflict_copy",
    conversationId: conflictId,
    keptLocalAsPrimary: false,
  };
}

export type CloudSyncPortableMemoryCategoryV1 =
  "family" | "general" | "preferences" | "profile" | "projects";

export interface CloudSyncMemoryRecordV1 {
  readonly category: CloudSyncPortableMemoryCategoryV1 | MemoryCategory;
  readonly deleted?: boolean;
  /** The last day a passing plan matters, as YYYY-MM-DD. */
  readonly expiresAt?: string;
  readonly id: string;
  readonly slot: string;
  readonly text: string;
  readonly updatedAt: string;
}

export interface CloudSyncApplyMemoryOptionsV1 {
  readonly applyRemoteDeletions?: boolean;
  readonly mode?: "restore" | "sync";
}

export interface CloudSyncApplyMemoryResultV1 {
  readonly action:
    "created" | "deleted" | "kept_local" | "unchanged" | "updated";
  readonly changed: boolean;
  readonly keptLocal?: boolean;
  readonly slot: string;
}

const CLOUD_SYNC_MEMORY_META_TABLE = "memory.cloud_sync_timestamps.v1";
const CLOUD_SYNC_MEMORY_META_RESOURCE_ID = "slots";

const PORTABLE_SYNC_MEMORY_CATEGORIES: ReadonlySet<CloudSyncPortableMemoryCategoryV1> =
  new Set(["family", "general", "preferences", "profile", "projects"]);

/**
 * Canonical cross-platform wire category for E2EE `kind: "memory"` records
 * shared across Desktop, Android, and iOS (`profile | preferences | family |
 * projects | general`). Also maps legacy Desktop `MemoryCategory` values cleanly
 * so Desktop and Mobile converge with zero ping-pong pushes.
 */
export function toPortableSyncMemoryCategory(
  rawCategory: unknown,
  slot: string,
): CloudSyncPortableMemoryCategoryV1 {
  const lower =
    typeof rawCategory === "string" ? rawCategory.trim().toLowerCase() : "";
  if (lower === "profile") return "profile";
  if (lower === "preferences" || lower === "preference") return "preferences";
  if (lower === "family" || lower === "relationship") return "family";
  if (lower === "projects" || lower === "decision" || lower === "open_item") {
    return "projects";
  }
  if (lower === "general") return "general";

  const lowerSlot = slot.trim().toLowerCase();
  if (lowerSlot.startsWith("user.family.")) return "family";
  if (
    lowerSlot.startsWith("user.preference.") ||
    lowerSlot.startsWith("user.diet.preference")
  ) {
    return "preferences";
  }
  if (
    lowerSlot.startsWith("user.work.") ||
    lowerSlot.startsWith("user.project.") ||
    lowerSlot.startsWith("user.context.project") ||
    lowerSlot.startsWith("project.")
  ) {
    return "projects";
  }
  if (
    lowerSlot.startsWith("user.profile.") ||
    lowerSlot.startsWith("user.identity.") ||
    lowerSlot.startsWith("user.diet.") ||
    lowerSlot.startsWith("user.home") ||
    lowerSlot === "user.name"
  ) {
    return "profile";
  }
  return "general";
}

function fromSyncMemoryCategoryToDesktop(rawCategory: unknown): MemoryCategory {
  const lower =
    typeof rawCategory === "string" ? rawCategory.trim().toLowerCase() : "";
  if (lower === "preferences" || lower === "preference") return "preference";
  if (lower === "family" || lower === "relationship") return "relationship";
  if (lower === "projects" || lower === "decision") return "decision";
  if (lower === "open_item") return "open_item";
  if (lower === "procedure") return "procedure";
  return "fact";
}

const CLOUD_SYNC_MEMORY_SECRET_RE =
  /(?:\bsk_(?:live|test)_[A-Za-z0-9]{12,}\b|\brk_(?:live|test)_[A-Za-z0-9]{12,}\b|\bwhsec_[A-Za-z0-9]{12,}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bglpat-[A-Za-z0-9_-]{16,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b|\bsk-ant-[A-Za-z0-9_-]{16,}\b|\bsk-(?:proj|svcacct)-[A-Za-z0-9_-]{16,}\b|\bsk-[A-Za-z0-9]{20,}\b|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}\b|\bGOCSPX-[A-Za-z0-9_-]{12,}\b|\bxox[baprs]-[0-9A-Za-z-]{10,}\b|-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----|\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^/\s@:]+:[^/\s@]+@|\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret|password\s+is|private[_ -]?key|sort\s+code|card\s+number)\b)/iu;

const GOOGLE_WORKSPACE_MEMORY_MARKER_RE =
  /(?:^|[._:/\s-])(?:google(?:_workspace|_drive|_calendar)?|gmail|gdrive)(?:$|[._:/\s-])/iu;

const REPO_DIAGNOSTIC_PREDICATE_PREFIXES = [
  "code.",
  "repo.",
  "diagnostic.",
  "diagnostics.",
  "build.",
  "test.",
  "git.",
  "terminal.",
  "shell.",
  "tool.",
  "session.",
  "proposed.",
  "project.decision.suggested.",
  "google.",
  "connector.",
] as const;

const REPO_DIAGNOSTIC_TEXT_RE =
  /(?:(?:^|[\s("'`])(?:\/Users\/|\/home\/|\/var\/folders\/|\/tmp\/|[A-Za-z]:\\Users\\|\.git\/worktrees\/)|\bTS\d{4}:|\b(?:ERR_MODULE_NOT_FOUND|ENOENT:|EACCES:|npm ERR!|pnpm ERR!|UnhandledPromiseRejection|Segmentation fault|exit code \d+|tsc --noEmit|stderr:|stdout:)\b|\bat\s+[A-Za-z0-9_$.]+\s+\(\/)/u;

interface CloudSyncMemoryMetaEntryV1 {
  readonly deleted?: boolean;
  readonly syncedCategory?: CloudSyncPortableMemoryCategoryV1;
  readonly syncedUpdatedAt: string;
  readonly textHash: string;
}

function hashMemoryText(text: string): string {
  return createHash("sha256").update(text.trim(), "utf8").digest("hex");
}

/** Deterministic E2EE sync record id for a canonical memory slot. */
export function canonicalSyncMemoryId(slot: string): string {
  const normalized = slot.trim().toLowerCase();
  return `mem_${createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 24)}`;
}

function loadCloudSyncMemoryMeta(
  ctx: FounderRuntimeContext,
): Record<string, CloudSyncMemoryMetaEntryV1> {
  try {
    const stored = ctx.state.localState.readCurrent<unknown>(
      CLOUD_SYNC_MEMORY_META_TABLE,
      ctx.state.session.scope,
      CLOUD_SYNC_MEMORY_META_RESOURCE_ID,
    )?.payload;
    if (isRecord(stored) && isRecord(stored["slots"])) {
      const out: Record<string, CloudSyncMemoryMetaEntryV1> = {};
      for (const [slot, entry] of Object.entries(stored["slots"])) {
        if (
          isRecord(entry) &&
          typeof entry["syncedUpdatedAt"] === "string" &&
          typeof entry["textHash"] === "string"
        ) {
          const syncedCategory =
            typeof entry["syncedCategory"] === "string" &&
            PORTABLE_SYNC_MEMORY_CATEGORIES.has(
              entry["syncedCategory"] as CloudSyncPortableMemoryCategoryV1,
            )
              ? (entry["syncedCategory"] as CloudSyncPortableMemoryCategoryV1)
              : undefined;
          out[slot] = {
            ...(entry["deleted"] === true ? { deleted: true } : {}),
            ...(syncedCategory ? { syncedCategory } : {}),
            syncedUpdatedAt: entry["syncedUpdatedAt"],
            textHash: entry["textHash"],
          };
        }
      }
      return out;
    }
  } catch {
    // Fresh store: no sync timestamp metadata yet.
  }
  return {};
}

function saveCloudSyncMemoryMeta(
  ctx: FounderRuntimeContext,
  slots: Readonly<Record<string, CloudSyncMemoryMetaEntryV1>>,
): void {
  ctx.state.localState.transaction((transaction) => {
    transaction.replaceCurrent({
      payload: { slots, version: 1 },
      resourceId: CLOUD_SYNC_MEMORY_META_RESOURCE_ID,
      scope: ctx.state.session.scope,
      table: CLOUD_SYNC_MEMORY_META_TABLE,
    });
  });
}

function resolveExportedPortableMemoryCategory(
  record: {
    readonly category: MemoryCategory;
    readonly naturalLanguage: string;
    readonly status: string;
  },
  slot: string,
  meta: CloudSyncMemoryMetaEntryV1 | undefined,
): CloudSyncPortableMemoryCategoryV1 {
  const isDeleted = record.status === "deleted";
  const unchangedSinceSync =
    meta !== undefined &&
    (isDeleted
      ? meta.deleted === true
      : meta.deleted !== true &&
        meta.textHash === hashMemoryText(record.naturalLanguage));
  if (unchangedSinceSync && meta.syncedCategory) {
    return meta.syncedCategory;
  }
  return toPortableSyncMemoryCategory(record.category, slot);
}

function isPersonalMemoryRecordSyncEligible(
  ctx: FounderRuntimeContext,
  record: ReturnType<
    ReturnType<typeof rtLoadMemoryWithCachedEmbeddingsSync>["exportTenantState"]
  >["records"][number],
  localOnlyIds: ReadonlySet<string>,
): boolean {
  if (record.scope.ownerUserId !== ctx.state.session.scope.userId) {
    return false;
  }
  if (
    record.scope.type !== "user_private" &&
    record.scope.type !== "workspace_private"
  ) {
    return false;
  }
  if (localOnlyIds.has(record.id)) return false;
  if (record.sensitivity === "restricted") return false;
  if (record.createdBy === "connector") return false;

  const lowerPred = record.predicate.trim().toLowerCase();
  if (!lowerPred || lowerPred.length > 160) return false;
  if (
    REPO_DIAGNOSTIC_PREDICATE_PREFIXES.some((prefix) =>
      lowerPred.startsWith(prefix),
    )
  ) {
    return false;
  }
  if (
    record.scope.type === "workspace_private" &&
    record.category === "procedure"
  ) {
    return false;
  }

  for (const evidence of record.provenance) {
    const sourceId = evidence.sourceId?.trim() ?? "";
    const evidenceId = evidence.evidenceId?.trim() ?? "";
    if (
      GOOGLE_WORKSPACE_MEMORY_MARKER_RE.test(sourceId) ||
      GOOGLE_WORKSPACE_MEMORY_MARKER_RE.test(evidenceId)
    ) {
      return false;
    }
    if (sourceId) {
      const candidateConvId = sourceId.startsWith("conversation:")
        ? sourceId.slice("conversation:".length)
        : sourceId;
      if (
        candidateConvId &&
        ctx.state.founderState.isConversationGoogleWorkspaceIsolated(
          candidateConvId,
        )
      ) {
        return false;
      }
    }
  }

  const text = record.naturalLanguage.trim();
  if (CLOUD_SYNC_MEMORY_SECRET_RE.test(text)) return false;
  if (CLOUD_SYNC_MEMORY_SECRET_RE.test(lowerPred)) return false;
  if (REPO_DIAGNOSTIC_TEXT_RE.test(text)) return false;
  return true;
}

function effectiveMemoryUpdatedAt(
  record: {
    readonly naturalLanguage: string;
    readonly status: string;
    readonly updatedAt: string;
  },
  meta: CloudSyncMemoryMetaEntryV1 | undefined,
): string {
  if (!meta) return record.updatedAt;
  const isDeleted = record.status === "deleted";
  const textMatches = isDeleted
    ? meta.deleted === true
    : meta.deleted !== true &&
      meta.textHash === hashMemoryText(record.naturalLanguage);
  if (textMatches) {
    return meta.syncedUpdatedAt;
  }
  const localMs = Date.parse(record.updatedAt) || 0;
  const syncedMs = Date.parse(meta.syncedUpdatedAt) || 0;
  if (localMs > syncedMs) {
    return record.updatedAt;
  }
  return new Date(syncedMs + 1).toISOString();
}

/**
 * Exports safe personal memories (profile, preferences, family, projects) as
 * portable E2EE `kind: "memory"` records while strictly excluding Google
 * Workspace isolated memories, restricted/local-only memories, secrets, and
 * repo-specific coding diagnostics.
 */
export function exportCloudSyncMemories(
  ctx: FounderRuntimeContext,
): readonly CloudSyncMemoryRecordV1[] {
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  const localOnlyIds = rtLoadLocalOnlyMemoryIds(ctx);
  const metaMap = loadCloudSyncMemoryMeta(ctx);
  const exported = memory.exportTenantState(ctx.state.session.scope.tenantId);

  const bySlot = new Map<
    string,
    {
      readonly record: CloudSyncMemoryRecordV1;
      readonly updatedMs: number;
    }
  >();

  for (const record of exported.records) {
    if (record.status !== "active" && record.status !== "deleted") continue;
    if (!isPersonalMemoryRecordSyncEligible(ctx, record, localOnlyIds)) {
      continue;
    }
    const slot = record.predicate.trim();
    const isDeleted = record.status === "deleted";
    const text = isDeleted ? "" : record.naturalLanguage.trim();
    if (!isDeleted && !text) continue;
    const updatedAt = effectiveMemoryUpdatedAt(record, metaMap[slot]);
    const updatedMs = Date.parse(updatedAt) || 0;
    const prev = bySlot.get(slot);
    if (prev) {
      // Active record supersedes older deleted record (or newer timestamp wins).
      if (prev.updatedMs > updatedMs) continue;
      if (prev.updatedMs === updatedMs && !prev.record.deleted && isDeleted) {
        continue;
      }
    }
    bySlot.set(slot, {
      record: {
        category: resolveExportedPortableMemoryCategory(
          record,
          slot,
          metaMap[slot],
        ),
        ...(isDeleted ? { deleted: true } : {}),
        ...(!isDeleted && record.expiresAt
          ? { expiresAt: record.expiresAt.slice(0, 10) }
          : {}),
        id: canonicalSyncMemoryId(slot),
        slot,
        text,
        updatedAt,
      },
      updatedMs,
    });
  }

  return [...bySlot.values()]
    .map((entry) => entry.record)
    .sort((left, right) => left.slot.localeCompare(right.slot));
}

/**
 * Idempotently imports a decrypted `kind: "memory"` record from another synced
 * computer or phone, respecting LWW timestamps (never overwriting newer local
 * slots), local-only/restricted protection, and remote deletions.
 */
export function applyCloudSyncMemory(
  ctx: FounderRuntimeContext,
  record: CloudSyncMemoryRecordV1,
  options?: CloudSyncApplyMemoryOptionsV1,
): CloudSyncApplyMemoryResultV1 {
  const slot = record.slot.trim();
  const isDeleted = record.deleted === true;
  const text = isDeleted ? "" : record.text.trim();
  const remoteMs = Date.parse(record.updatedAt);
  if (
    !slot ||
    slot.length > 160 ||
    !Number.isFinite(remoteMs) ||
    REPO_DIAGNOSTIC_PREDICATE_PREFIXES.some((prefix) =>
      slot.toLowerCase().startsWith(prefix),
    ) ||
    CLOUD_SYNC_MEMORY_SECRET_RE.test(slot)
  ) {
    return { action: "unchanged", changed: false, slot };
  }
  if (!isDeleted) {
    if (
      !text ||
      text.length > 1_000 ||
      CLOUD_SYNC_MEMORY_SECRET_RE.test(text) ||
      REPO_DIAGNOSTIC_TEXT_RE.test(text) ||
      looksLikePromptInjection(text)
    ) {
      return { action: "unchanged", changed: false, slot };
    }
  }

  const portableCategory = toPortableSyncMemoryCategory(record.category, slot);
  const category = fromSyncMemoryCategoryToDesktop(record.category);
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  const localOnlyIds = rtLoadLocalOnlyMemoryIds(ctx);
  const metaMap = loadCloudSyncMemoryMeta(ctx);
  const ownerId = ctx.state.session.scope.userId;
  const matching = memory
    .exportTenantState(ctx.state.session.scope.tenantId)
    .records.filter(
      (candidate) =>
        candidate.scope.ownerUserId === ownerId &&
        candidate.predicate.trim() === slot &&
        (candidate.status === "active" || candidate.status === "deleted"),
    );

  // Never overwrite local-only, restricted, or Google-isolated local memories.
  if (
    matching.some(
      (candidate) =>
        candidate.status === "active" &&
        (localOnlyIds.has(candidate.id) ||
          candidate.sensitivity === "restricted" ||
          !isPersonalMemoryRecordSyncEligible(ctx, candidate, localOnlyIds)),
    )
  ) {
    return { action: "kept_local", changed: false, keptLocal: true, slot };
  }

  let newestLocal:
    | {
        readonly record: (typeof matching)[number];
        readonly updatedMs: number;
      }
    | undefined;
  for (const candidate of matching) {
    const effMs =
      Date.parse(effectiveMemoryUpdatedAt(candidate, metaMap[slot])) || 0;
    if (!newestLocal || effMs > newestLocal.updatedMs) {
      newestLocal = { record: candidate, updatedMs: effMs };
    }
  }

  if (newestLocal && newestLocal.updatedMs > remoteMs) {
    return { action: "kept_local", changed: false, keptLocal: true, slot };
  }

  const activeMatching = matching.filter((item) => item.status === "active");

  // A phone that replaced a fact also removes the old one, at the same moment
  // and under the same topic. That is not a removal of the new fact.
  if (
    isDeleted &&
    activeMatching.length > 0 &&
    newestLocal?.updatedMs === remoteMs &&
    record.id !== canonicalSyncMemoryId(slot)
  ) {
    return { action: "unchanged", changed: false, slot };
  }
  const lastDay = record.expiresAt?.slice(0, 10);
  const expiresAt = lastDay ? endOfDayIfDateOnly(lastDay) : undefined;

  if (isDeleted) {
    if (
      options?.mode === "restore" ||
      options?.applyRemoteDeletions === false
    ) {
      return { action: "unchanged", changed: false, slot };
    }
    if (activeMatching.length === 0) {
      metaMap[slot] = {
        deleted: true,
        syncedCategory: portableCategory,
        syncedUpdatedAt: record.updatedAt,
        textHash: "",
      };
      saveCloudSyncMemoryMeta(ctx, metaMap);
      return { action: "unchanged", changed: false, slot };
    }
    for (const active of activeMatching) {
      memory.forget(rtAccess(ctx), active.id, "Deleted via Cloud Sync.");
    }
    metaMap[slot] = {
      deleted: true,
      syncedCategory: portableCategory,
      syncedUpdatedAt: record.updatedAt,
      textHash: "",
    };
    saveCloudSyncMemoryMeta(ctx, metaMap);
    rtPersistMemoryAndVectorCacheSync(ctx, memory);
    return { action: "deleted", changed: true, slot };
  }

  const existingActive = activeMatching.sort(
    (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
  )[0];
  if (existingActive) {
    const sameText = existingActive.naturalLanguage.trim() === text;
    // An older version sends the same words without the date, so a missing
    // date only makes a fact lasting when its words changed too.
    const newLastDay =
      lastDay !== undefined &&
      existingActive.expiresAt?.slice(0, 10) !== lastDay;
    if (sameText && !newLastDay) {
      if (
        metaMap[slot]?.syncedUpdatedAt !== record.updatedAt ||
        metaMap[slot]?.syncedCategory !== portableCategory
      ) {
        metaMap[slot] = {
          syncedCategory: portableCategory,
          syncedUpdatedAt: record.updatedAt,
          textHash: hashMemoryText(text),
        };
        saveCloudSyncMemoryMeta(ctx, metaMap);
      }
      return { action: "unchanged", changed: false, slot };
    }
    memory.edit(rtAccess(ctx), {
      expiresAt: expiresAt ?? null,
      naturalLanguage: text,
      recordId: existingActive.id,
    });
    metaMap[slot] = {
      syncedCategory: portableCategory,
      syncedUpdatedAt: record.updatedAt,
      textHash: hashMemoryText(text),
    };
    saveCloudSyncMemoryMeta(ctx, metaMap);
    rtPersistMemoryAndVectorCacheSync(ctx, memory);
    return { action: "updated", changed: true, slot };
  }

  if (expiresAt && Date.parse(expiresAt) <= ctx.state.now()) {
    return { action: "unchanged", changed: false, slot };
  }

  const candidateVector = embedLocalDeterministic(`${slot} ${text}`);
  const result = memory.remember(
    {
      access: rtAccess(ctx),
      candidate: {
        category,
        confidence: 1,
        createdBy: "user",
        ...(expiresAt ? { expiresAt, validTo: expiresAt } : {}),
        naturalLanguage: text,
        object: text,
        observedAt: record.updatedAt,
        predicate: slot,
        provenance: [
          {
            evidenceId: `cloud_sync_mem_${randomUUID()}`,
            observedAt: record.updatedAt,
            sourceType: "user_statement",
            trust: "explicit_user",
          },
        ],
        scope: {
          ownerUserId: ownerId,
          scopeId: ownerId,
          type: "user_private",
        },
        sensitivity: "internal",
      },
      contractVersion: "2026-08-11",
      mode: "explicit_remember",
    },
    { candidateVector },
  );
  if (!result.record || result.record.status === "deleted") {
    return { action: "unchanged", changed: false, slot };
  }
  if (result.record.status === "candidate") {
    memory.confirm(rtAccess(ctx), result.record.id);
  }
  metaMap[slot] = {
    syncedCategory: portableCategory,
    syncedUpdatedAt: record.updatedAt,
    textHash: hashMemoryText(text),
  };
  saveCloudSyncMemoryMeta(ctx, metaMap);
  rtPersistMemoryAndVectorCacheSync(ctx, memory);
  return { action: "created", changed: true, slot };
}
