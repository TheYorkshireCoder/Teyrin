import {
  dialog,
  type IpcMainInvokeEvent,
  type OpenDialogOptions,
} from "electron";
import { randomBytes, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";

import type { WorkspaceFileImportRequestV1 } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import { safeChatError } from "./chat-errors.js";
import { recordChatFailure } from "./chat-diagnostics.js";
import { authorizesChatCancellationV1 } from "./chat-operation-authorization.js";
import {
  CHAT_STREAM_GENESIS_DIGEST_V1,
  createChatStreamEnvelopeV1,
} from "./chat-stream-integrity.js";
import { waitForCompanionAnswer } from "./companion-answer-wait.js";
import { connectedServices } from "./connected-services.js";
import type { ToolWriteRequestV1 } from "./connector-tools.js";
import { withMainConversationId } from "./conversation-id.js";
import type {
  FounderChatExecutionV1,
  FounderDocumentChatResult,
} from "./founder-runtime.js";
import type {
  PrivateVaultService,
  PrivateVaultStatusV1,
} from "./private-vault.js";
import {
  approvalText,
  resolveApprovalRuleKey,
  type ToolApprovalDecisionV1,
} from "./tool-approval.js";
import { replyMayUseNaturalVoiceV1 } from "./spoken-reply-privacy.js";
import type { DesktopVoiceRuntime } from "./voice-runtime.js";
import type { WebResearchQueryConfirmationV1 } from "./web-research-session.js";
import type {
  ActiveChatOperationV1,
  DesktopChatDeltaEventV2,
  DesktopChatThinkingDeltaEventV1,
  MainIpcContext,
} from "./main-context.js";
import {
  assertDroppedFileRequest,
  assertWorkspaceFileDeleteRequest,
  assertWorkspaceFilePickerRequest,
  boundedChatProjectionText,
  isChatCancellation,
  isPrivateChatInput,
  isSourceCitation,
  PICKER_EXTENSIONS,
  requireIdentifier,
  requireRecord,
  requireText,
} from "./main-ipc-validation.js";

export function chatOperationKey(input: {
  readonly attemptId: string;
  readonly runId: string;
}): string {
  return `${input.runId}:${input.attemptId}`;
}

export function privateVaultStatusView(status: PrivateVaultStatusV1) {
  return {
    ...status,
    remainingLockoutSeconds: Math.ceil(status.remainingLockoutMs / 1000),
  };
}

export function createChatOperations(
  deps: Pick<
    MainIpcContext,
    | "activeChatCompletions"
    | "activeChatOperations"
    | "approvalBroker"
    | "desktopSession"
    | "getCompanionServer"
    | "getDeveloperRuntime"
    | "getGoogleRuntime"
    | "getMicrosoftRuntime"
    | "getPrimaryWindow"
    | "highRiskAlwaysAllowSet"
    | "isCurrentSession"
    | "notifyDesktopConversationsChanged"
    | "requireFounderRuntime"
    | "requireMicrosoftRuntime"
  >,
) {
  function assertActiveChatOperation(operation: ActiveChatOperationV1): void {
    if (
      operation.controller.signal.aborted ||
      (operation.sender && operation.sender.isDestroyed()) ||
      deps.activeChatOperations.get(chatOperationKey(operation.execution)) !==
        operation ||
      !deps.isCurrentSession(operation.sessionId)
    ) {
      throw new Error("Chat operation was cancelled.");
    }
  }

  function cancelChatOperation(operation: ActiveChatOperationV1): boolean {
    if (operation.controller.signal.aborted) return false;
    let requested = false;
    try {
      requested = deps
        .requireFounderRuntime()
        .requestChatCancellation(operation.execution);
    } catch {
      // The abort below still prevents this operation from committing.
    } finally {
      operation.controller.abort();
    }
    return requested;
  }

  function sendChatPayload(
    operation: ActiveChatOperationV1,
    payload: Record<string, unknown>,
  ): void {
    if (
      (operation.sender && operation.sender.isDestroyed()) ||
      !deps.isCurrentSession(operation.sessionId) ||
      (operation.controller.signal.aborted &&
        typeof payload["error"] !== "string")
    ) {
      return;
    }
    const { attemptId, conversationId, requestId, runId, streamId, taskId } =
      operation.execution;
    const chatEvent = payload["chatEvent"];
    if (
      chatEvent &&
      typeof chatEvent === "object" &&
      !Array.isArray(chatEvent)
    ) {
      const record = chatEvent as Record<string, unknown>;
      if (record["type"] === "chat.response_reset") {
        // Defer clearing partialText until replacement deltas arrive so a
        // reconnecting phone does not see an empty message mid-continuation.
        if (operation.partialText.trim().length > 0) {
          operation.pendingReset = true;
        } else {
          operation.partialText = "";
        }
      }
      if (
        record["type"] === "chat.delta" &&
        typeof record["content"] === "string"
      ) {
        if (operation.pendingReset && record["content"].trim().length > 0) {
          operation.partialText = boundedChatProjectionText(record["content"]);
          operation.pendingReset = false;
        } else {
          operation.partialText = boundedChatProjectionText(
            operation.partialText + record["content"],
          );
        }
      }
      const citationEnvelope = record["citation"];
      if (
        citationEnvelope &&
        typeof citationEnvelope === "object" &&
        !Array.isArray(citationEnvelope)
      ) {
        const source = (citationEnvelope as Record<string, unknown>)[
          "citation"
        ];
        if (isSourceCitation(source)) {
          const duplicate = operation.sourceLocators.some(
            (candidate) =>
              candidate.sourceId === source.sourceId &&
              candidate.versionId === source.versionId &&
              candidate.checksum === source.checksum,
          );
          if (!duplicate && operation.sourceLocators.length < 64) {
            operation.sourceLocators.push(source);
          }
        }
      }
    }
    const sequence = operation.nextEventSequence;
    const previousDigest = operation.previousEventDigest;
    const eventDigest = createChatStreamEnvelopeV1(
      { attemptId, conversationId, requestId, runId, streamId, taskId },
      payload,
      sequence,
      previousDigest,
    ).eventDigest;
    deps.requireFounderRuntime().checkpointChatExecution(operation.execution, {
      eventDigest,
      partialText: operation.partialText,
      previousEventDigest: previousDigest,
      sequence,
      sourceLocators: operation.sourceLocators,
    });
    operation.nextEventSequence += 1;
    operation.previousEventDigest = eventDigest;
    const eventPayload = {
      ...payload,
      attemptId,
      conversationId,
      eventDigest,
      previousDigest,
      requestId,
      runId,
      sequence,
      streamId,
      taskId,
    };
    if (operation.sender && !operation.sender.isDestroyed()) {
      operation.sender.send("teyrin:chat:event", eventPayload);
    }
    const companionServer = deps.getCompanionServer();
    if (operation.isPrivate) {
      companionServer?.sendPrivateEventToDevice(
        operation.companionDeviceId,
        "chat.event",
        eventPayload,
      );
    } else {
      companionServer?.publishChatEvent(eventPayload);
    }
  }

  function sendCompletedDocumentChatResponse(
    operation: ActiveChatOperationV1,
    documentResult: FounderDocumentChatResult,
  ): void {
    const occurredAt = new Date().toISOString();
    const { execution } = operation;
    const base = {
      contractVersion: "2026-08-13" as const,
      conversationId: execution.conversationId,
      occurredAt,
      requestId: execution.requestId,
      taskId: execution.taskId,
    };
    sendChatPayload(operation, {
      chatEvent: { ...base, sequence: 1, type: "chat.started" },
    });
    sendChatPayload(operation, {
      chatEvent: {
        ...base,
        content: documentResult.message,
        sequence: 2,
        type: "chat.delta",
      },
    });
    sendChatPayload(operation, {
      artifacts: documentResult.artifacts,
      chatEvent: { ...base, sequence: 3, type: "chat.completed" },
    });
  }

  /**
   * Fallback native approval dialog used only when no in-app UI window or
   * companion subscriber is available to render the approval card.
   */
  async function approveToolWriteNative(
    request: ToolWriteRequestV1,
    signal?: AbortSignal,
  ): Promise<ToolApprovalDecisionV1> {
    const window = deps.getPrimaryWindow();
    if (!window || signal?.aborted)
      return { alwaysAllow: false, approved: false };
    if (window.isMinimized()) window.restore();
    window.focus();
    const approvalKey = resolveApprovalRuleKey(request);
    const allowAlwaysPermitted = !deps.highRiskAlwaysAllowSet.has(approvalKey);
    const result = await dialog.showMessageBox(window, {
      buttons: ["Approve", "Cancel"],
      cancelId: 1,
      ...(allowAlwaysPermitted
        ? { checkboxLabel: `Always allow ${approvalKey} without asking` }
        : {}),
      defaultId: 1,
      detail: approvalText(request),
      message: request.question,
      noLink: true,
      ...(signal ? { signal } : {}),
      title: "Teyrin · Approve",
      type: "question",
    });
    if (signal?.aborted) return { alwaysAllow: false, approved: false };
    return {
      alwaysAllow:
        allowAlwaysPermitted && result.response === 0 && result.checkboxChecked,
      approved: result.response === 0,
    };
  }

  /**
   * Routes tool-write approvals through the non-blocking main-owned
   * `ApprovalBrokerV1` whenever the desktop UI window is open and ready (or a
   * companion subscriber is connected), falling back to a native dialog only when
   * no UI window is open/subscribed.
   */
  async function approveToolWrite(
    request: ToolWriteRequestV1,
    signal?: AbortSignal,
    context?: {
      readonly conversationId?: string;
      readonly runId?: string;
    },
  ): Promise<ToolApprovalDecisionV1> {
    if (signal?.aborted) return { alwaysAllow: false, approved: false };
    if (deps.approvalBroker.isAutoApproved(request)) {
      return deps.approvalBroker.requestApproval(request, {
        ...(context?.conversationId
          ? { conversationId: context.conversationId }
          : {}),
        ...(context?.runId ? { runId: context.runId } : {}),
        ...(signal ? { signal } : {}),
      });
    }
    const primaryWindow = deps.getPrimaryWindow();
    const uiReady =
      primaryWindow !== undefined &&
      !primaryWindow.isDestroyed() &&
      !primaryWindow.webContents.isDestroyed() &&
      !primaryWindow.webContents.isLoading();
    const companionReady =
      (deps.getCompanionServer()?.connectedClientCount ?? 0) > 0;
    if (uiReady || companionReady || deps.approvalBroker.subscriberCount > 1) {
      return deps.approvalBroker.requestApproval(request, {
        ...(context?.conversationId
          ? { conversationId: context.conversationId }
          : {}),
        ...(context?.runId ? { runId: context.runId } : {}),
        ...(signal ? { signal } : {}),
      });
    }
    return approveToolWriteNative(request, signal);
  }

  async function confirmWebQueryNative(
    input: WebResearchQueryConfirmationV1,
    signal: AbortSignal,
  ): Promise<boolean> {
    const window = deps.getPrimaryWindow();
    if (!window) throw new Error("The trusted desktop window is unavailable.");
    const options =
      input.options.recencyDays === undefined
        ? "No date filter"
        : `Recent sources from the last ${input.options.recencyDays} days`;
    const result = await dialog.showMessageBox(window, {
      buttons: ["Allow this search", "Cancel"],
      cancelId: 1,
      defaultId: 1,
      detail: [
        "Teyrin can search the public web for an updated answer.",
        `Search: ${input.query}`,
        options,
        "Your workspace files, memory and private connector data will stay private.",
      ].join("\n\n"),
      message: "Use public web search for this updated query?",
      noLink: true,
      title: "Teyrin · Refined public-web search",
      type: "question",
    });
    if (signal.aborted) return false;
    return result.response === 0;
  }

  async function streamFounderChat(
    operation: ActiveChatOperationV1,
    input: unknown,
    signal: AbortSignal,
    onBeforeTerminalPayload?: () => void,
  ): Promise<void> {
    const { execution, sessionId } = operation;
    const inputRecord =
      input && typeof input === "object"
        ? (input as { readonly modelId?: unknown; readonly routeId?: unknown })
        : {};
    const failureContext: {
      dispatched: boolean;
      modelId?: string;
      providerId?: string;
      providerLabel?: string;
      stage: string;
    } = {
      dispatched: false,
      ...(typeof inputRecord.modelId === "string" && inputRecord.modelId
        ? { modelId: inputRecord.modelId }
        : {}),
      ...(typeof inputRecord.routeId === "string" &&
      inputRecord.routeId &&
      !inputRecord.routeId.startsWith("auto")
        ? { providerId: inputRecord.routeId }
        : {}),
      stage: "stream",
    };
    try {
      let pendingDelta: DesktopChatDeltaEventV2 | undefined;
      let pendingDeltaStartedAt = 0;
      let pendingThinkingDelta: DesktopChatThinkingDeltaEventV1 | undefined;
      let pendingThinkingStartedAt = 0;
      const flushDelta = () => {
        if (!pendingDelta) return;
        sendChatPayload(operation, { chatEvent: pendingDelta });
        pendingDelta = undefined;
        pendingDeltaStartedAt = 0;
      };
      const flushThinkingDelta = () => {
        if (!pendingThinkingDelta) return;
        sendChatPayload(operation, { chatEvent: pendingThinkingDelta });
        pendingThinkingDelta = undefined;
        pendingThinkingStartedAt = 0;
      };
      const developerRuntime = deps.getDeveloperRuntime();
      const googleRuntime = deps.getGoogleRuntime();
      const microsoftRuntime = deps.getMicrosoftRuntime();
      for await (const chatEvent of deps.requireFounderRuntime().streamChat(
        input,
        async (query) =>
          (
            await deps
              .requireMicrosoftRuntime()
              .searchFounderChatEvidence(query)
          ).map((result) => ({
            citation: result.citation,
            classification: result.classification,
            content: result.snippet,
            score: 1,
          })),
        {
          approveWrite: (request, writeSignal) =>
            approveToolWrite(request, writeSignal, {
              conversationId: execution.conversationId,
              runId: execution.runId,
            }),
          confirmWebQuery: confirmWebQueryNative,
          evaluateApprovalPolicy: (request) =>
            deps.approvalBroker.evaluatePolicy(request),
          execution,
          services: await connectedServices({
            ...(developerRuntime ? { developer: developerRuntime } : {}),
            ...(googleRuntime ? { google: googleRuntime } : {}),
            ...(microsoftRuntime ? { microsoft: microsoftRuntime } : {}),
          }),
          signal,
        },
      )) {
        assertActiveChatOperation(operation);
        if (chatEvent.type === "chat.delta") {
          failureContext.dispatched = true;
          flushThinkingDelta();
          if (typeof chatEvent.content !== "string") {
            throw new TypeError("Chat delta content is invalid.");
          }
          const delta = chatEvent as DesktopChatDeltaEventV2;
          pendingDeltaStartedAt ||= Date.now();
          pendingDelta = pendingDelta
            ? {
                ...delta,
                content: pendingDelta.content + delta.content,
              }
            : delta;
          if (
            Buffer.byteLength(pendingDelta.content, "utf8") < 2_048 &&
            Date.now() - pendingDeltaStartedAt < 100
          ) {
            continue;
          }
          flushDelta();
          continue;
        }
        if (chatEvent.type === "chat.thinking_delta") {
          failureContext.dispatched = true;
          flushDelta();
          const thinkingDelta = chatEvent;
          pendingThinkingStartedAt ||= Date.now();
          pendingThinkingDelta = pendingThinkingDelta
            ? {
                ...thinkingDelta,
                content: pendingThinkingDelta.content + thinkingDelta.content,
              }
            : thinkingDelta;
          if (
            Buffer.byteLength(pendingThinkingDelta.content, "utf8") < 2_048 &&
            Date.now() - pendingThinkingStartedAt < 100
          ) {
            continue;
          }
          flushThinkingDelta();
          continue;
        }
        flushDelta();
        flushThinkingDelta();
        if (chatEvent.type === "chat.routed" && "route" in chatEvent) {
          const routeObj = chatEvent.route as {
            readonly model?: unknown;
            readonly profileId?: unknown;
            readonly provider?: unknown;
          };
          failureContext.dispatched = true;
          if (typeof routeObj.profileId === "string" && routeObj.profileId) {
            failureContext.providerId = routeObj.profileId;
          }
          if (typeof routeObj.provider === "string" && routeObj.provider) {
            failureContext.providerLabel = routeObj.provider;
          }
          if (typeof routeObj.model === "string" && routeObj.model) {
            failureContext.modelId = routeObj.model;
          }
        }
        sendChatPayload(operation, { chatEvent });
      }
      flushDelta();
      flushThinkingDelta();
    } catch (error) {
      // Pressing Stop is a choice, not a fault worth logging.
      if (!signal.aborted) recordChatFailure("stream", error, failureContext);
      const runtime = deps.requireFounderRuntime();
      const artifacts = runtime.artifactsForTask(execution.taskId);
      // After Stop, whatever the interrupted step threw (often a model
      // route or network error) is not the story: the owner stopped it.
      const userSafeError = signal.aborted
        ? "Stopped."
        : safeChatError(error, failureContext.providerId);
      const loopErrorCode =
        error instanceof Error &&
        error.name === "ChatLoopFailureError" &&
        "code" in error &&
        typeof (error as { readonly code?: unknown }).code === "string"
          ? (error as { readonly code: string }).code
          : undefined;
      runtime.settleChatExecution(
        execution,
        signal.aborted ? "cancelled" : "failed",
        signal.aborted ? "cancelled" : (loopErrorCode ?? "chat_runtime_failed"),
        signal.aborted ? undefined : userSafeError,
      );
      onBeforeTerminalPayload?.();
      if (
        (!operation.sender || !operation.sender.isDestroyed()) &&
        deps.isCurrentSession(sessionId)
      ) {
        // A stopped reply still cost something: its estimated usage is
        // recorded as the chat loop unwinds, so show it under the reply.
        const stoppedUsage = signal.aborted
          ? runtime.usageForRun(execution.runId)
          : undefined;
        sendChatPayload(operation, {
          error: userSafeError,
          ...(signal.aborted ? { cancelled: true } : {}),
          ...(stoppedUsage
            ? {
                usage: {
                  ...(stoppedUsage.cacheCreationTokens !== undefined
                    ? { cacheCreationTokens: stoppedUsage.cacheCreationTokens }
                    : {}),
                  ...(stoppedUsage.cacheReadTokens !== undefined
                    ? { cacheReadTokens: stoppedUsage.cacheReadTokens }
                    : {}),
                  completionTokens: stoppedUsage.completionTokens,
                  ...(stoppedUsage.costUsd !== undefined
                    ? { costUsd: stoppedUsage.costUsd }
                    : {}),
                  model: stoppedUsage.model,
                  promptTokens: stoppedUsage.promptTokens,
                  provider: stoppedUsage.provider,
                },
              }
            : {}),
          ...(artifacts.length > 0 ? { artifacts } : {}),
        });
      }
    }
  }

  async function launchFounderChatOperation(
    event: IpcMainInvokeEvent,
    chatInput: { readonly conversationId: string },
    execution: FounderChatExecutionV1,
    reconciledDocument?: FounderDocumentChatResult,
  ): Promise<FounderChatExecutionV1 & { readonly cancelCapability: string }> {
    const startSession = deps.desktopSession.require("chat.stream");
    const runtime = deps.requireFounderRuntime();
    const controller = new AbortController();
    const operation: ActiveChatOperationV1 = {
      cancelCapability: randomBytes(32).toString("base64url"),
      controller,
      execution,
      sender: event.sender,
      senderId: event.sender.id,
      sessionId: startSession.sessionId,
      source: "desktop",
      nextEventSequence: 1,
      partialText: "",
      previousEventDigest: CHAT_STREAM_GENESIS_DIGEST_V1,
      sourceLocators: [],
    };
    const key = chatOperationKey(execution);
    if (deps.activeChatOperations.has(key)) {
      throw new TypeError("Chat attempt is already active.");
    }
    deps.activeChatOperations.set(key, operation);
    const cancelOnSenderDestroyed = () => cancelChatOperation(operation);
    event.sender.once("destroyed", cancelOnSenderDestroyed);
    // Incognito and vault chats never show up in Recent Chats or on the phone.
    const isPrivateChat = isPrivateChatInput(chatInput);
    if (!isPrivateChat) {
      deps.getCompanionServer()?.publishChatRunStarted({
        conversationId: execution.conversationId,
        runId: execution.runId,
        source: "desktop",
      });
      deps.notifyDesktopConversationsChanged({
        conversationId: execution.conversationId,
        runId: execution.runId,
        type: "chat_started",
      });
    }
    let finalStatus = "completed";
    let cleanedUp = false;
    const releaseOperation = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      operation.sender?.removeListener("destroyed", cancelOnSenderDestroyed);
      if (deps.activeChatOperations.get(key) === operation) {
        deps.activeChatOperations.delete(key);
      }
      deps.activeChatCompletions.delete(key);
      if (isPrivateChat) return;
      deps.getCompanionServer()?.publishChatRunFinished({
        conversationId: execution.conversationId,
        runId: execution.runId,
        status: controller.signal.aborted ? "cancelled" : finalStatus,
      });
      deps.notifyDesktopConversationsChanged({
        conversationId: execution.conversationId,
        runId: execution.runId,
        status: controller.signal.aborted ? "cancelled" : finalStatus,
        type: "chat_finished",
      });
    };
    const completion = (async () => {
      try {
        if (reconciledDocument) {
          assertActiveChatOperation(operation);
          runtime.completeLocalChatExecution(
            execution,
            reconciledDocument.message,
            "external",
            reconciledDocument.artifactLocators,
          );
          releaseOperation();
          sendCompletedDocumentChatResponse(operation, reconciledDocument);
          return;
        }
        assertActiveChatOperation(operation);
        await streamFounderChat(
          operation,
          chatInput,
          controller.signal,
          releaseOperation,
        );
      } catch (error) {
        const startRoute = (chatInput as { readonly routeId?: unknown })
          .routeId;
        const startModel = (chatInput as { readonly modelId?: unknown })
          .modelId;
        recordChatFailure("start", error, {
          dispatched: false,
          ...(typeof startModel === "string" && startModel
            ? { modelId: startModel }
            : {}),
          ...(typeof startRoute === "string" &&
          startRoute &&
          !startRoute.startsWith("auto")
            ? { providerId: startRoute }
            : {}),
          stage: "start",
        });
        finalStatus = controller.signal.aborted ? "cancelled" : "failed";
        const artifacts = runtime.artifactsForTask(execution.taskId);
        const userSafeError = safeChatError(error);
        runtime.settleChatExecution(
          execution,
          controller.signal.aborted ? "cancelled" : "failed",
          controller.signal.aborted ? "cancelled" : "chat_start_failed",
          controller.signal.aborted ? undefined : userSafeError,
        );
        releaseOperation();
        if (
          !event.sender.isDestroyed() &&
          deps.isCurrentSession(operation.sessionId)
        ) {
          sendChatPayload(operation, {
            error: userSafeError,
            ...(artifacts.length > 0 ? { artifacts } : {}),
          });
        }
      }
    })().finally(() => {
      releaseOperation();
    });
    deps.activeChatCompletions.set(key, completion);
    void completion;
    return { ...execution, cancelCapability: operation.cancelCapability };
  }

  async function launchCompanionChatOperation(
    chatInput: {
      readonly attachmentIds?: readonly string[];
      readonly budgetUsd?: number;
      readonly conversationId: string;
      readonly chatMode?: "ask" | "auto" | "plan" | "build" | "orchestrate";
      readonly codeWorkspaceId?: string | null;
      readonly engineId?:
        | "auto"
        | "native"
        | "opencode"
        | "claude-cli"
        | "codex-cli"
        | "gemini-cli"
        | "antigravity-cli";
      readonly ephemeralAttachments?: readonly {
        readonly ephemeralAttachmentId: string;
        readonly fileName: string;
        readonly mediaType: string;
        readonly sizeBytes: number;
        readonly textPreview?: string;
        readonly base64Data?: string;
      }[];
      readonly incognitoLocalOnly?: boolean;
      readonly privacyMode?: "incognito" | "standard";
      readonly projectId?: string | null;
      readonly prompt: string;
      readonly routeId?: string;
      readonly modelId?: string;
    },
    execution: FounderChatExecutionV1,
    companionContext?: {
      readonly companionDeviceId?: string;
      readonly isPrivate?: boolean;
    },
  ): Promise<void> {
    const startSession = deps.desktopSession.require("chat.stream");
    const runtime = deps.requireFounderRuntime();
    const controller = new AbortController();
    const isPrivate = companionContext?.isPrivate === true;
    const companionDeviceId = companionContext?.companionDeviceId;
    const operation: ActiveChatOperationV1 = {
      cancelCapability: randomBytes(32).toString("base64url"),
      ...(companionDeviceId ? { companionDeviceId } : {}),
      controller,
      execution,
      ...(isPrivate ? { isPrivate: true } : {}),
      senderId: -1,
      sessionId: startSession.sessionId,
      source: "companion",
      nextEventSequence: 1,
      partialText: "",
      previousEventDigest: CHAT_STREAM_GENESIS_DIGEST_V1,
      sourceLocators: [],
    };
    const key = chatOperationKey(execution);
    if (deps.activeChatOperations.has(key)) {
      throw new TypeError("Chat attempt is already active.");
    }
    deps.activeChatOperations.set(key, operation);
    const companionServer = deps.getCompanionServer();
    if (isPrivate) {
      companionServer?.sendPrivateEventToDevice(
        companionDeviceId,
        "chat.run_started",
        {
          conversationId: execution.conversationId,
          runId: execution.runId,
          source: "companion",
        },
      );
    } else {
      companionServer?.publishChatRunStarted({
        conversationId: execution.conversationId,
        runId: execution.runId,
        source: "companion",
      });
      const primaryWindow = deps.getPrimaryWindow();
      if (
        primaryWindow &&
        !primaryWindow.isDestroyed() &&
        !primaryWindow.webContents.isDestroyed()
      ) {
        primaryWindow.webContents.send("teyrin:companion:sync", {
          type: "chat_started",
          conversationId: execution.conversationId,
          runId: execution.runId,
        });
      }
    }
    let finalStatus = "completed";
    const completion = (async () => {
      try {
        assertActiveChatOperation(operation);
        await streamFounderChat(operation, chatInput, controller.signal);
      } catch (error) {
        recordChatFailure("resume", error, {
          dispatched: false,
          ...(typeof chatInput.modelId === "string" && chatInput.modelId
            ? { modelId: chatInput.modelId }
            : {}),
          ...(typeof chatInput.routeId === "string" &&
          chatInput.routeId &&
          !chatInput.routeId.startsWith("auto")
            ? { providerId: chatInput.routeId }
            : {}),
          stage: "resume",
        });
        finalStatus = controller.signal.aborted ? "cancelled" : "failed";
        const artifacts = runtime.artifactsForTask(execution.taskId);
        const userSafeError = safeChatError(error);
        runtime.settleChatExecution(
          execution,
          controller.signal.aborted ? "cancelled" : "failed",
          controller.signal.aborted ? "cancelled" : "chat_start_failed",
          controller.signal.aborted ? undefined : userSafeError,
        );
        if (deps.isCurrentSession(operation.sessionId)) {
          sendChatPayload(operation, {
            error: userSafeError,
            ...(artifacts.length > 0 ? { artifacts } : {}),
          });
        }
      }
    })().finally(() => {
      if (deps.activeChatOperations.get(key) === operation) {
        deps.activeChatOperations.delete(key);
      }
      deps.activeChatCompletions.delete(key);
      const currentCompanionServer = deps.getCompanionServer();
      if (isPrivate) {
        currentCompanionServer?.sendPrivateEventToDevice(
          companionDeviceId,
          "chat.run_finished",
          {
            conversationId: execution.conversationId,
            runId: execution.runId,
            status: controller.signal.aborted ? "cancelled" : finalStatus,
          },
        );
      } else {
        currentCompanionServer?.publishChatRunFinished({
          conversationId: execution.conversationId,
          runId: execution.runId,
          status: controller.signal.aborted ? "cancelled" : finalStatus,
        });
        const primaryWindow = deps.getPrimaryWindow();
        if (
          primaryWindow &&
          !primaryWindow.isDestroyed() &&
          !primaryWindow.webContents.isDestroyed()
        ) {
          primaryWindow.webContents.send("teyrin:companion:sync", {
            type: "chat_finished",
            conversationId: execution.conversationId,
            runId: execution.runId,
          });
        }
      }
    });
    deps.activeChatCompletions.set(key, completion);
    void completion;
  }

  return {
    cancelChatOperation,
    launchCompanionChatOperation,
    launchFounderChatOperation,
  };
}

/** Imports one chosen or dropped file for a chat or the project. */
async function importWorkspaceFileFor(
  ctx: MainIpcContext,
  input: WorkspaceFileImportRequestV1,
  path: string,
) {
  const runtime = ctx.requireFounderRuntime();
  let conversationId = input.conversationId;
  if (input.destination === "chat_only") {
    if (conversationId) runtime.assertConversationContinuation(conversationId);
    else conversationId = runtime.reserveAttachmentConversation();
  }
  const request: WorkspaceFileImportRequestV1 = {
    ...(conversationId ? { conversationId } : {}),
    destination: input.destination,
  };
  assertWorkspaceFilePickerRequest(request);
  const file = await runtime.importWorkspaceFile(path, request);
  return {
    ...(conversationId ? { conversationId } : {}),
    file,
    status: "imported" as const,
  };
}

export function registerPrivateVaultIpc(ctx: MainIpcContext): void {
  const { requirePrivateVault, secureHandle } = ctx;
  const vaultText = (value: unknown, label: string): string => {
    if (typeof value !== "string" || value.length > 4096) {
      throw new TypeError(`${label} is invalid.`);
    }
    return value;
  };
  secureHandle("teyrin:private-vault:status", "chat.stream", () =>
    privateVaultStatusView(requirePrivateVault().getStatus()),
  );
  secureHandle(
    "teyrin:private-vault:setup-pin",
    "chat.stream",
    (pin: unknown, autoLockMinutes: unknown) =>
      privateVaultStatusView(
        requirePrivateVault().setupPin(
          vaultText(pin, "PIN"),
          ...(autoLockMinutes === undefined
            ? []
            : [
                autoLockMinutes as Parameters<
                  PrivateVaultService["setupPin"]
                >[1],
              ]),
        ),
      ),
  );
  secureHandle("teyrin:private-vault:unlock", "chat.stream", (pin: unknown) =>
    privateVaultStatusView(requirePrivateVault().unlock(vaultText(pin, "PIN"))),
  );
  secureHandle("teyrin:private-vault:lock", "chat.stream", () =>
    privateVaultStatusView(requirePrivateVault().lock()),
  );
  secureHandle(
    "teyrin:private-vault:change-pin",
    "chat.stream",
    (currentPin: unknown, newPin: unknown) =>
      privateVaultStatusView(
        requirePrivateVault().changePin(
          vaultText(currentPin, "Current PIN"),
          vaultText(newPin, "New PIN"),
        ),
      ),
  );
  secureHandle(
    "teyrin:private-vault:set-auto-lock",
    "chat.stream",
    (minutes: unknown) =>
      privateVaultStatusView(
        requirePrivateVault().setAutoLockMinutes(
          minutes as Parameters<PrivateVaultService["setAutoLockMinutes"]>[0],
        ),
      ),
  );
  secureHandle("teyrin:private-vault:list", "chat.stream", () =>
    requirePrivateVault().listConversations(),
  );
  secureHandle(
    "teyrin:private-vault:get-conversation",
    "chat.stream",
    (conversationId: unknown) =>
      requirePrivateVault().getConversation(
        requireIdentifier(conversationId, "conversationId"),
      ) ?? null,
  );
  secureHandle(
    "teyrin:private-vault:rename",
    "chat.stream",
    (conversationId: unknown, title: unknown) =>
      requirePrivateVault().renameConversation(
        requireIdentifier(conversationId, "conversationId"),
        vaultText(title, "Title"),
      ),
  );
  secureHandle(
    "teyrin:private-vault:delete",
    "chat.stream",
    (conversationId: unknown) =>
      requirePrivateVault().deleteConversation(
        requireIdentifier(conversationId, "conversationId"),
      ),
  );
  secureHandle(
    "teyrin:private-vault:reset",
    "chat.stream",
    (confirmText: unknown) =>
      privateVaultStatusView(
        requirePrivateVault().resetVault(
          vaultText(confirmText, "Confirmation"),
        ),
      ),
  );
}

export function registerVoiceIpc(ctx: MainIpcContext): void {
  const { requireFounderRuntime, requireVoiceRuntime, secureHandle } = ctx;
  secureHandle("teyrin:voice:status", "chat.stream", async () => {
    const status = await requireVoiceRuntime().getStatus();
    return {
      ...status,
      geminiConfigured: status.geminiConfigured,
      localMacOsAvailable: Boolean(status.localMacOsSttAvailable),
      localWindowsAvailable: status.localWindowsSttAvailable,
      openaiConfigured: status.openAiConfigured,
      windowsVoices: status.systemTtsVoices,
    };
  });
  secureHandle("teyrin:voice:update-config", "chat.stream", (patch: unknown) =>
    requireVoiceRuntime().updateConfig(
      patch as Parameters<DesktopVoiceRuntime["updateConfig"]>[0],
    ),
  );
  secureHandle("teyrin:voice:transcribe", "chat.stream", (request: unknown) =>
    requireVoiceRuntime().transcribeAudio(
      request as Parameters<DesktopVoiceRuntime["transcribeAudio"]>[0],
    ),
  );
  secureHandle(
    "teyrin:voice:synthesize",
    "chat.stream",
    async (request: unknown, conversationId?: unknown) => {
      let naturalVoiceAllowed = false;
      if (typeof conversationId === "string" && conversationId.length > 0) {
        try {
          naturalVoiceAllowed = replyMayUseNaturalVoiceV1(
            await requireFounderRuntime().getConversation(conversationId),
          );
        } catch {
          // A chat that can't be checked is read by the computer's own voice.
        }
      }
      return requireVoiceRuntime().synthesizeSpeech(
        request as Parameters<DesktopVoiceRuntime["synthesizeSpeech"]>[0],
        naturalVoiceAllowed,
      );
    },
  );
}

export function registerChatAndFilesIpc(ctx: MainIpcContext): void {
  const {
    activeChatCompletions,
    activeChatOperations,
    cancelChatOperation,
    desktopSession,
    getCompanionServer,
    getPrimaryWindow,
    getWorkspaceRuntime,
    launchFounderChatOperation,
    notifyDesktopConversationsChanged,
    requireFounderRuntime,
    requireMicrosoftRuntime,
    secureHandle,
    secureHandleWithEvent,
    trackWorkspaceOperation,
  } = ctx;

  secureHandle(
    "teyrin:chat-history:preview",
    "workspace.configure",
    (input: unknown) => requireFounderRuntime().previewChatHistory(input),
  );
  secureHandle(
    "teyrin:chat-history:commit",
    "workspace.configure",
    (input: unknown) => requireFounderRuntime().commitChatHistory(input),
  );
  secureHandleWithEvent(
    "teyrin:chat:start",
    "chat.stream",
    async (event, input: unknown) => {
      await waitForCompanionAnswer({
        completions: activeChatCompletions,
        conversationId: (input as { conversationId?: unknown } | null)
          ?.conversationId,
        operations: activeChatOperations,
      });
      const runtime = requireFounderRuntime();
      if (
        input &&
        typeof input === "object" &&
        !Array.isArray(input) &&
        "projectId" in input &&
        (input as { readonly projectId?: unknown }).projectId !== undefined
      ) {
        const requested = (input as { readonly projectId?: unknown }).projectId;
        const normalized =
          requested === null || requested === "workspace_root"
            ? undefined
            : requested;
        if (normalized !== runtime.getActiveProjectId()) {
          throw new TypeError(
            "Desktop chat requests must target the active project.",
          );
        }
      }
      let resolvedOwnerProjectId: string | null | undefined;
      const rawChatInput = withMainConversationId(input, (conversationId) => {
        resolvedOwnerProjectId =
          runtime.resolveConversationContinuationProjectId(conversationId);
      });
      const chatInput =
        resolvedOwnerProjectId !== undefined &&
        !(
          "projectId" in rawChatInput && rawChatInput["projectId"] !== undefined
        ) &&
        resolvedOwnerProjectId !== (runtime.getActiveProjectId() ?? null)
          ? { ...rawChatInput, projectId: resolvedOwnerProjectId }
          : rawChatInput;
      const execution = runtime.prepareChatExecution(chatInput);
      return launchFounderChatOperation(event, chatInput, execution);
    },
  );
  secureHandleWithEvent(
    "teyrin:chat:retry",
    "chat.stream",
    async (event, runId: unknown) => {
      const prepared = requireFounderRuntime().prepareChatRetry(runId);
      return launchFounderChatOperation(
        event,
        prepared.input,
        prepared.execution,
        prepared.reconciledDocument,
      );
    },
  );
  secureHandleWithEvent(
    "teyrin:chat:cancel",
    "chat.stream",
    (event, input: unknown) => {
      if (!isChatCancellation(input)) {
        throw new TypeError("Chat stream cancellation is invalid.");
      }
      const operation = activeChatOperations.get(chatOperationKey(input));
      if (
        !operation ||
        !authorizesChatCancellationV1({
          active: operation,
          callerSenderId: event.sender.id,
          currentSessionId: desktopSession.require("chat.stream").sessionId,
          request: input,
        })
      ) {
        return { cancelled: false };
      }
      cancelChatOperation(operation);
      return { cancelled: true };
    },
  );
  secureHandleWithEvent(
    "teyrin:chat:stop-current-run",
    "chat.stream",
    (event, input: unknown) => {
      const record = requireRecord(input);
      const conversationId = requireIdentifier(
        record["conversationId"],
        "conversationId",
      );
      const runId = requireIdentifier(record["runId"], "runId");
      requireFounderRuntime().resolveConversationContinuationProjectId(
        conversationId,
      );
      const sessionId = desktopSession.require("chat.stream").sessionId;
      const operation = [...activeChatOperations.values()].find(
        (entry) =>
          entry.sessionId === sessionId &&
          !entry.isPrivate &&
          entry.execution.conversationId === conversationId &&
          entry.execution.runId === runId &&
          (entry.source === "companion" || entry.senderId === event.sender.id),
      );
      if (!operation) return false;
      cancelChatOperation(operation);
      return true;
    },
  );
  secureHandle("teyrin:chat:steer", "chat.stream", (input: unknown) => {
    const record = requireRecord(input);
    const runId = requireIdentifier(record["runId"], "runId");
    const note = requireText(record["note"], "steering note");
    if (note.length > 16_384) {
      throw new TypeError("Steering note exceeds the local safety limit.");
    }
    return requireFounderRuntime().steerChatRun(runId, note);
  });
  secureHandle(
    "teyrin:chat:take-unused-steering",
    "chat.stream",
    (input: unknown) => {
      const record = requireRecord(input);
      const runId = requireIdentifier(record["runId"], "runId");
      return requireFounderRuntime().takeUnusedSteeringNotes(runId);
    },
  );
  secureHandle("teyrin:chat:preflight", "chat.stream", (input: unknown) =>
    requireFounderRuntime().preflightChat(input),
  );
  secureHandle(
    "teyrin:chat:clear-incognito",
    "chat.stream",
    (conversationId: unknown) => ({
      cleared: requireFounderRuntime().clearIncognitoConversation(
        requireIdentifier(conversationId, "conversationId"),
      ),
    }),
  );
  registerPrivateVaultIpc(ctx);
  registerVoiceIpc(ctx);
  secureHandle("teyrin:chat:list-conversations", "chat.stream", () =>
    requireFounderRuntime().getConversationSummaries(true),
  );
  secureHandle("teyrin:artifact:list", "artifact.read", () =>
    requireFounderRuntime().listArtifacts(),
  );
  secureHandle(
    "teyrin:artifact:list-project",
    "artifact.read",
    (input: unknown) =>
      requireFounderRuntime().listProjectArtifacts(
        requireText(input, "project id"),
      ),
  );
  secureHandle("teyrin:file:list", "workspace.read", () =>
    requireFounderRuntime().listWorkspaceFiles(),
  );
  secureHandleWithEvent(
    "teyrin:file:import",
    "workspace.configure",
    async (_event, input: unknown) => {
      const operation = (async () => {
        assertWorkspaceFilePickerRequest(input);
        const initiatingSession = desktopSession.require("workspace.configure");
        const picker: OpenDialogOptions = {
          filters: [
            {
              name: "Supported files",
              extensions: [...PICKER_EXTENSIONS],
            },
          ],
          properties: ["openFile"],
          title: "Attach a file to Teyrin",
        };
        const primaryWindow = getPrimaryWindow();
        const selection = primaryWindow
          ? await dialog.showOpenDialog(primaryWindow, picker)
          : await dialog.showOpenDialog(picker);
        if (selection.canceled || selection.filePaths.length !== 1)
          return { status: "cancelled" as const };
        desktopSession.requireSameSession(
          initiatingSession.sessionId,
          "workspace.configure",
        );
        return importWorkspaceFileFor(ctx, input, selection.filePaths[0]!);
      })();
      return trackWorkspaceOperation(operation);
    },
  );
  secureHandleWithEvent(
    "teyrin:file:import-dropped",
    "workspace.configure",
    async (_event, input: unknown) => {
      const operation = (async () => {
        const { path, request } = assertDroppedFileRequest(input);
        const initiatingSession = desktopSession.require("workspace.configure");
        // The path came from a drop the person made; it must still name an
        // ordinary file, which the import then reads through a scoped grant.
        const details = await stat(path);
        if (!details.isFile())
          throw new TypeError("Only files can be dropped into Teyrin.");
        desktopSession.requireSameSession(
          initiatingSession.sessionId,
          "workspace.configure",
        );
        return importWorkspaceFileFor(ctx, request, path);
      })();
      return trackWorkspaceOperation(operation);
    },
  );
  secureHandle(
    "teyrin:files:import-pasted-text",
    "workspace.configure",
    async (input: unknown) => {
      const operation = (async () => {
        const initiatingSession = desktopSession.require("workspace.configure");
        desktopSession.requireSameSession(
          initiatingSession.sessionId,
          "workspace.configure",
        );
        return requireFounderRuntime().importPastedText(input);
      })();
      return trackWorkspaceOperation(operation);
    },
  );
  secureHandleWithEvent(
    "teyrin:files:import-pasted-image",
    "workspace.configure",
    async (_event, input: unknown) => {
      const operation = (async () => {
        const initiatingSession = desktopSession.require("workspace.configure");
        desktopSession.requireSameSession(
          initiatingSession.sessionId,
          "workspace.configure",
        );
        return requireFounderRuntime().importPastedImage(input);
      })();
      return trackWorkspaceOperation(operation);
    },
  );
  secureHandle(
    "teyrin:file:delete",
    "workspace.configure",
    async (input: unknown) => {
      const operation = (async () => {
        assertWorkspaceFileDeleteRequest(input);
        const initiatingSession = desktopSession.require("workspace.configure");
        desktopSession.requireSameSession(
          initiatingSession.sessionId,
          "workspace.configure",
        );
        return requireFounderRuntime().deleteWorkspaceFile(input.fileId);
      })();
      return trackWorkspaceOperation(operation);
    },
  );
  secureHandle(
    "teyrin:artifact:create-project-brief",
    "artifact.create",
    (input) => requireFounderRuntime().createProjectBrief(input),
  );
  secureHandle("teyrin:artifact:open", "artifact.read", (input) =>
    requireFounderRuntime().openArtifact(input),
  );
  secureHandle(
    "teyrin:artifact:preview",
    "artifact.read",
    (artifactId: unknown) =>
      requireFounderRuntime().previewArtifact(artifactId),
  );
  secureHandle(
    "teyrin:artifact:workbook",
    "artifact.read",
    (artifactId: unknown) =>
      requireFounderRuntime().artifactWorkbook(artifactId),
  );
  secureHandle("teyrin:artifact:save", "artifact.read", (input) =>
    requireFounderRuntime().saveArtifact(input),
  );
  secureHandle(
    "teyrin:work-studio:load",
    "workspace.read",
    (input: unknown) => {
      const record = requireRecord(input);
      const projectId = requireIdentifier(record["projectId"], "projectId");
      return requireFounderRuntime().workStudioLoad({
        projectId,
        ...(typeof record["projectName"] === "string"
          ? { projectName: record["projectName"] }
          : {}),
        ...(typeof record["sheetName"] === "string"
          ? { sheetName: record["sheetName"] }
          : {}),
        ...(typeof record["sourceFileId"] === "string"
          ? { sourceFileId: record["sourceFileId"] }
          : {}),
      });
    },
  );
  secureHandle(
    "teyrin:work-studio:apply",
    "workspace.configure",
    (input: unknown) => {
      const record = requireRecord(input);
      const projectId = requireIdentifier(record["projectId"], "projectId");
      const sourceFileId = requireIdentifier(
        record["sourceFileId"],
        "sourceFileId",
      );
      if (!Array.isArray(record["edits"])) {
        throw new TypeError("Work Studio edits must be an array.");
      }
      const edits = record["edits"].map((item) => {
        const entry = requireRecord(item);
        const cellRef = requireText(entry["cellRef"], "cellRef");
        const sheetName = requireText(entry["sheetName"], "sheetName");
        const rawVal = entry["value"];
        if (
          rawVal !== null &&
          typeof rawVal !== "number" &&
          typeof rawVal !== "string"
        ) {
          throw new TypeError("Work Studio edit value is invalid.");
        }
        return { cellRef, sheetName, value: rawVal };
      });
      return requireFounderRuntime().workStudioApply({
        createEditedCopy: record["createEditedCopy"] === true,
        edits,
        forceOverwriteExternalChange:
          record["forceOverwriteExternalChange"] === true,
        ...(typeof record["note"] === "string" ? { note: record["note"] } : {}),
        projectId,
        ...(typeof record["projectName"] === "string"
          ? { projectName: record["projectName"] }
          : {}),
        replaceOriginal: record["replaceOriginal"] === true,
        sourceFileId,
      });
    },
  );
  secureHandle(
    "teyrin:work-studio:undo",
    "workspace.configure",
    (input: unknown) => {
      const record = requireRecord(input);
      const projectId = requireIdentifier(record["projectId"], "projectId");
      return requireFounderRuntime().workStudioUndo({
        projectId,
        ...(typeof record["projectName"] === "string"
          ? { projectName: record["projectName"] }
          : {}),
        ...(typeof record["sourceFileId"] === "string"
          ? { sourceFileId: record["sourceFileId"] }
          : {}),
      });
    },
  );
  secureHandle(
    "teyrin:work-studio:redo",
    "workspace.configure",
    (input: unknown) => {
      const record = requireRecord(input);
      const projectId = requireIdentifier(record["projectId"], "projectId");
      return requireFounderRuntime().workStudioRedo({
        projectId,
        ...(typeof record["projectName"] === "string"
          ? { projectName: record["projectName"] }
          : {}),
        ...(typeof record["sourceFileId"] === "string"
          ? { sourceFileId: record["sourceFileId"] }
          : {}),
      });
    },
  );
  secureHandle(
    "teyrin:work-studio:reload",
    "workspace.configure",
    (input: unknown) => {
      const record = requireRecord(input);
      const projectId = requireIdentifier(record["projectId"], "projectId");
      const sourceFileId = requireIdentifier(
        record["sourceFileId"],
        "sourceFileId",
      );
      return requireFounderRuntime().workStudioReload({
        projectId,
        ...(typeof record["projectName"] === "string"
          ? { projectName: record["projectName"] }
          : {}),
        sourceFileId,
      });
    },
  );
  secureHandle(
    "teyrin:work-studio:regenerate",
    "artifact.create",
    (input: unknown) => {
      const record = requireRecord(input);
      const projectId = requireIdentifier(record["projectId"], "projectId");
      const formats = Array.isArray(record["formats"])
        ? record["formats"].filter(
            (f): f is "docx" | "pdf" | "pptx" | "xlsx" | "xml" =>
              f === "docx" ||
              f === "pdf" ||
              f === "pptx" ||
              f === "xlsx" ||
              f === "xml",
          )
        : undefined;
      return requireFounderRuntime().workStudioRegenerate({
        ...(formats ? { formats } : {}),
        projectId,
        ...(typeof record["projectName"] === "string"
          ? { projectName: record["projectName"] }
          : {}),
        ...(typeof record["sourceFileId"] === "string"
          ? { sourceFileId: record["sourceFileId"] }
          : {}),
      });
    },
  );
  secureHandle(
    "teyrin:chat:get-conversation",
    "chat.stream",
    (conversationId: unknown) =>
      requireFounderRuntime().getConversation(
        conversationId,
        async (locator) => {
          const result =
            await requireMicrosoftRuntime().revalidateFounderChatCitation(
              locator,
            );
          return result
            ? {
                classification: result.classification,
                locator: result.citation.locator,
                title: result.title,
              }
            : undefined;
        },
      ),
  );
  secureHandle("teyrin:chat:set-archived", "chat.stream", (input: unknown) => {
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).length !== 2
    ) {
      throw new TypeError("Conversation archive request is invalid.");
    }
    const record = input as { archived?: unknown; conversationId?: unknown };
    const result = requireFounderRuntime().setConversationArchived(
      record.conversationId,
      record.archived,
    );
    getCompanionServer()?.publishConversationsChanged(result.id);
    return result;
  });
  secureHandle("teyrin:chat:set-pinned", "chat.stream", (input: unknown) => {
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).length !== 2
    ) {
      throw new TypeError("Conversation pin request is invalid.");
    }
    const record = input as { conversationId?: unknown; pinned?: unknown };
    const result = requireFounderRuntime().setConversationPinned(
      record.conversationId,
      record.pinned,
    );
    getCompanionServer()?.publishConversationsChanged(result.id);
    return result;
  });
  secureHandle("teyrin:chat:branch", "chat.stream", (input: unknown) => {
    const result = requireFounderRuntime().branchConversation(input);
    notifyDesktopConversationsChanged({
      conversationId: result.conversationId,
      runId: `branch_${randomUUID()}`,
      type: "chat_finished",
    });
    getCompanionServer()?.publishConversationsChanged(result.conversationId);
    return result;
  });
  secureHandle("teyrin:chat:rename", "chat.stream", (input: unknown) => {
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).length !== 2
    ) {
      throw new TypeError("Conversation rename request is invalid.");
    }
    const record = input as { conversationId?: unknown; title?: unknown };
    const result = requireFounderRuntime().renameConversation(
      record.conversationId,
      record.title,
    );
    getCompanionServer()?.publishConversationsChanged(result.id);
    return result;
  });
  secureHandle(
    "teyrin:chat:move-to-project",
    "memory.write",
    (input: unknown) => {
      const record = requireRecord(input);
      const allowedKeys = new Set(["conversationId", "projectId"]);
      for (const key of Object.keys(record)) {
        if (!allowedKeys.has(key)) {
          throw new TypeError(
            "Move chat to project request has unexpected keys.",
          );
        }
      }
      const conversationId = requireIdentifier(
        record["conversationId"],
        "conversationId",
      );
      const rawProjectId = record["projectId"];
      const projectId =
        rawProjectId === undefined || rawProjectId === null
          ? null
          : requireIdentifier(rawProjectId, "projectId");
      const hasActiveOperation = [...activeChatOperations.values()].some(
        (operation) => operation.execution.conversationId === conversationId,
      );
      if (hasActiveOperation) {
        throw new TypeError(
          "Wait for the active reply to finish before moving this chat.",
        );
      }
      const workspaceRuntime = getWorkspaceRuntime();
      const validProjectIds = workspaceRuntime
        ? workspaceRuntime
            .projectCatalogue()
            .projects.filter((project) => project.status === "active")
            .map((project) => project.id)
        : undefined;
      const result = requireFounderRuntime().moveConversationToProject(
        conversationId,
        projectId,
        validProjectIds ? { validProjectIds } : undefined,
      );
      notifyDesktopConversationsChanged({
        conversationId: result.conversationId,
        runId: `move_${randomUUID()}`,
        type: "chat_finished",
      });
      getCompanionServer()?.publishConversationsChanged(result.conversationId);
      return result;
    },
  );
  secureHandle(
    "teyrin:chat:move-to-private",
    "memory.write",
    (input: unknown) => {
      const conversationId =
        typeof input === "string"
          ? requireIdentifier(input, "conversationId")
          : (() => {
              const record = requireRecord(input);
              const keys = Object.keys(record);
              if (keys.length !== 1 || keys[0] !== "conversationId") {
                throw new TypeError(
                  "Move chat to private vault request is invalid.",
                );
              }
              return requireIdentifier(
                record["conversationId"],
                "conversationId",
              );
            })();
      const hasActiveOperation = [...activeChatOperations.values()].some(
        (operation) => operation.execution.conversationId === conversationId,
      );
      if (hasActiveOperation) {
        throw new TypeError(
          "Wait for the active reply to finish before moving this chat.",
        );
      }
      const result =
        requireFounderRuntime().moveConversationToPrivateVault(conversationId);
      notifyDesktopConversationsChanged({
        conversationId: result.removedConversationId,
        runId: `move_private_${randomUUID()}`,
        type: "chat_finished",
      });
      getCompanionServer()?.publishConversationsChanged(
        result.removedConversationId,
      );
      return result;
    },
  );
  secureHandle(
    "teyrin:chat:delete",
    "chat.stream",
    async (conversationId: unknown) => {
      if (typeof conversationId !== "string") {
        throw new TypeError("Conversation identifier is invalid.");
      }
      const matching = [...activeChatOperations.entries()].filter(
        ([, operation]) =>
          operation.execution.conversationId === conversationId,
      );
      for (const [, operation] of matching) cancelChatOperation(operation);
      const completions = matching.flatMap(([key]) => {
        const completion = activeChatCompletions.get(key);
        return completion ? [completion] : [];
      });
      if (completions.length > 0) await Promise.all(completions);
      const result = requireFounderRuntime().deleteConversation(conversationId);
      getCompanionServer()?.publishConversationsChanged(conversationId);
      return result;
    },
  );
}
