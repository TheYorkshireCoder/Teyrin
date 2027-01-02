import type { ChosenTurn } from "../services/chat-versions";
import { useMemo, useSyncExternalStore } from "react";

import {
  COMPLETED_TOOL_LABELS,
  formatToolStepLabel,
} from "../services/tool-step-format.js";
import type {
  ActiveConversationStream,
  ChatStreamEventInput,
  OrchestrationSummaryViewV1,
  PendingApprovalItem,
  RichArtifactRef,
  RichChatMessage,
  RichCitation,
  RichMemorySavedItem,
  RichMemoryUsedItem,
  RichToolStep,
  SplitPaneDrawerKind,
  SplitPaneDrawerState,
  StartStreamInput,
} from "./chat-store-types";

export type {
  ActiveConversationStream,
  ChatModeKind,
  ChatStreamEventInput,
  MemoryScopeKind,
  OrchestrationCheckViewV1,
  OrchestrationStageViewV1,
  OrchestrationSummaryViewV1,
  PendingApprovalItem,
  RichArtifactRef,
  RichAuthorInfo,
  RichChatMessage,
  RichCitation,
  RichMemorySavedItem,
  RichMemoryUsedItem,
  RichMessageError,
  RichRouteInfo,
  RichToolDraft,
  RichToolStep,
  RichToolStepStatus,
  RichUsageInfo,
  SplitPaneDrawerKind,
  SplitPaneDrawerState,
  StartStreamInput,
  StreamStatus,
  TaskRouteDecisionViewV1,
} from "./chat-store-types";

export interface ChatStoreState {
  readonly activeConversationId: string | null;
  readonly messagesByConversationId: Readonly<
    Record<string, readonly RichChatMessage[]>
  >;
  readonly streamsByConversationId: Readonly<
    Record<string, ActiveConversationStream>
  >;
  readonly conversationIdByRunId: Readonly<Record<string, string>>;
  readonly draftsByConversationId: Readonly<Record<string, string>>;
  readonly pendingApprovals: readonly PendingApprovalItem[];
  readonly drawer: SplitPaneDrawerState;
  readonly commandPaletteOpen: boolean;
  /** Chats where an earlier version of a question or reply is on show. */
  readonly shownTurns: Readonly<Record<string, ChosenTurn>>;
}

export interface ChatStore {
  readonly getState: () => ChatStoreState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly setActiveConversation: (conversationId: string | null) => void;
  readonly showTurn: (conversationId: string, chosen: ChosenTurn) => void;
  readonly hydrateConversation: (
    conversationId: string,
    messages: readonly RichChatMessage[],
  ) => void;
  readonly appendMessage: (
    conversationId: string,
    message: RichChatMessage,
  ) => void;
  readonly appendSavedMemoryNotice: (
    conversationId: string,
    item: RichMemorySavedItem,
  ) => boolean;
  readonly updateMessage: (
    conversationId: string,
    messageId: string,
    updater: (message: RichChatMessage) => RichChatMessage,
  ) => void;
  readonly startStream: (input: StartStreamInput) => void;
  readonly resetStream: (conversationId: string) => void;
  readonly applyStreamEvent: (
    conversationId: string,
    runId: string,
    event: ChatStreamEventInput,
  ) => void;
  readonly applyRunEvent: (runId: string, event: ChatStreamEventInput) => void;
  readonly setDraft: (conversationId: string, draft: string) => void;
  readonly clearDraft: (conversationId: string) => void;
  readonly setPendingApprovals: (
    approvals: readonly PendingApprovalItem[],
  ) => void;
  readonly upsertPendingApproval: (approval: PendingApprovalItem) => void;
  readonly removePendingApproval: (approvalId: string) => void;
  readonly openDrawer: (
    kind: Exclude<SplitPaneDrawerKind, "none">,
    options?: {
      readonly selectedId?: string;
      readonly title?: string;
      readonly payload?: unknown;
    },
  ) => void;
  readonly selectDrawerItem: (
    selectedId: string | undefined,
    payload?: unknown,
  ) => void;
  readonly closeDrawer: () => void;
  readonly setCommandPaletteOpen: (open: boolean) => void;
  readonly toggleCommandPalette: () => void;
  readonly removeConversation: (conversationId: string) => void;
  readonly reset: () => void;
}

const EMPTY_MESSAGES: readonly RichChatMessage[] = Object.freeze([]);
const DEFAULT_DRAWER: SplitPaneDrawerState = Object.freeze({ kind: "none" });

function createInitialState(
  overrides?: Partial<ChatStoreState>,
): ChatStoreState {
  return {
    activeConversationId: null,
    messagesByConversationId: {},
    streamsByConversationId: {},
    conversationIdByRunId: {},
    draftsByConversationId: {},
    pendingApprovals: [],
    drawer: DEFAULT_DRAWER,
    commandPaletteOpen: false,
    shownTurns: {},
    ...overrides,
  };
}

function normalizeStepLabel(label: string): string {
  return label.replace(/(?:\.\.\.|…)+$/u, "").trim();
}

function completedCanonicalLabel(
  step: Pick<RichToolStep, "label" | "name">,
): string {
  const cleaned = normalizeStepLabel(step.label);
  return (
    COMPLETED_TOOL_LABELS[cleaned] ??
    formatToolStepLabel({
      label: step.label,
      name: step.name,
      status: "completed",
    })
  );
}

function stepsReferToSameTool(
  runningStep: RichToolStep,
  nextStep: RichToolStep,
): boolean {
  if (runningStep.name && nextStep.name && runningStep.name === nextStep.name) {
    return true;
  }
  const runClean = normalizeStepLabel(runningStep.label);
  const nextClean = normalizeStepLabel(nextStep.label);
  if (runClean.length > 0 && runClean === nextClean) {
    return true;
  }
  if (
    runClean.length > 0 &&
    COMPLETED_TOOL_LABELS[runClean] !== undefined &&
    COMPLETED_TOOL_LABELS[runClean] === nextClean
  ) {
    return true;
  }
  const runCanon = completedCanonicalLabel(runningStep);
  const nextCanon = completedCanonicalLabel(nextStep);
  return runCanon.length > 0 && runCanon === nextCanon;
}

function upsertToolStep(
  steps: readonly RichToolStep[],
  next: RichToolStep,
): readonly RichToolStep[] {
  const idx = steps.findIndex((s) => s.id === next.id);
  if (idx >= 0) {
    const existing = steps[idx]!;
    const copy = steps.slice();
    copy[idx] = {
      ...(existing.argsPreview && !next.argsPreview
        ? { argsPreview: existing.argsPreview }
        : {}),
      ...(existing.startedAt !== undefined
        ? { startedAt: existing.startedAt }
        : {}),
      ...next,
    };
    return copy;
  }
  if (next.status !== "running") {
    let matchIdx = steps.findIndex(
      (s) =>
        s.status === "running" &&
        s.round === next.round &&
        stepsReferToSameTool(s, next),
    );
    if (matchIdx < 0) {
      matchIdx = steps.findIndex(
        (s) => s.status === "running" && stepsReferToSameTool(s, next),
      );
    }
    if (matchIdx >= 0) {
      const existing = steps[matchIdx]!;
      const copy = steps.slice();
      copy[matchIdx] = {
        ...(existing.argsPreview && !next.argsPreview
          ? { argsPreview: existing.argsPreview }
          : {}),
        ...next,
      };
      return copy;
    }
  }
  return [
    ...steps,
    next.status === "running" ? { ...next, startedAt: Date.now() } : next,
  ];
}

function finalizeRunningToolSteps(
  steps: readonly RichToolStep[],
  terminalStatus: "completed" | "failed",
): readonly RichToolStep[] {
  if (!steps.some((step) => step.status === "running")) return steps;
  return steps.map((step) =>
    step.status === "running"
      ? {
          ...step,
          phase: terminalStatus,
          status: terminalStatus,
        }
      : step,
  );
}

function appendUniqueCitation(
  citations: readonly RichCitation[],
  next: RichCitation,
): readonly RichCitation[] {
  const exists = citations.some(
    (c) =>
      (next.id && c.id === next.id) ||
      (c.locator === next.locator && c.title === next.title),
  );
  return exists ? citations : [...citations, next];
}

function appendUniqueArtifact(
  artifacts: readonly RichArtifactRef[],
  next: RichArtifactRef,
): readonly RichArtifactRef[] {
  const exists = artifacts.some(
    (a) => a.artifactId === next.artifactId && a.versionId === next.versionId,
  );
  return exists ? artifacts : [...artifacts, next];
}

function mergeMemorySaved(
  existing: readonly RichMemorySavedItem[],
  incoming: readonly RichMemorySavedItem[],
): readonly RichMemorySavedItem[] {
  if (incoming.length === 0) return existing;
  const copy = existing.slice();
  for (const item of incoming) {
    const idx = copy.findIndex((entry) => entry.recordId === item.recordId);
    if (idx >= 0) {
      const prev = copy[idx]!;
      copy[idx] = {
        ...prev,
        ...item,
        ...((item.supersededIds ?? prev.supersededIds)
          ? { supersededIds: item.supersededIds ?? prev.supersededIds }
          : {}),
        ...((item.messageHash ?? prev.messageHash)
          ? { messageHash: item.messageHash ?? prev.messageHash }
          : {}),
      };
    } else {
      copy.push(item);
    }
  }
  return copy;
}

function mergeMemoryUsed(
  existing: readonly RichMemoryUsedItem[],
  incoming: readonly RichMemoryUsedItem[],
): readonly RichMemoryUsedItem[] {
  if (incoming.length === 0) return existing;
  const copy = existing.slice();
  for (const item of incoming) {
    const idx = copy.findIndex((entry) => entry.recordId === item.recordId);
    if (idx >= 0) {
      copy[idx] = item;
    } else {
      copy.push(item);
    }
  }
  return copy;
}

function syncStreamToMessage(
  messages: readonly RichChatMessage[],
  stream: ActiveConversationStream,
): readonly RichChatMessage[] {
  const idx = messages.findIndex((m) => m.id === stream.messageId);
  const streaming =
    stream.status === "streaming" ||
    stream.status === "awaiting_approval" ||
    stream.status === "completing";
  const base = idx >= 0 ? messages[idx]! : undefined;
  const parsedStart = stream.startedAtMs ?? Date.parse(stream.startedAt);
  const startedAtMs = Number.isFinite(parsedStart) ? parsedStart : undefined;
  const updated: RichChatMessage = {
    id: base?.id ?? stream.messageId,
    role: base?.role ?? "assistant",
    content: stream.content,
    ...(stream.chatMode
      ? { chatMode: stream.chatMode }
      : base?.chatMode
        ? { chatMode: base.chatMode }
        : {}),
    ...(stream.thinking ? { thinking: stream.thinking } : {}),
    ...(stream.draft ? { draft: stream.draft } : {}),
    ...(stream.earlyCards && stream.status === "streaming"
      ? { earlyCards: stream.earlyCards }
      : {}),
    ...(stream.toolSteps.length > 0
      ? { toolSteps: stream.toolSteps }
      : base?.toolSteps
        ? { toolSteps: base.toolSteps }
        : {}),
    ...(stream.citations.length > 0
      ? { citations: stream.citations }
      : base?.citations
        ? { citations: base.citations }
        : {}),
    ...(stream.artifacts.length > 0
      ? { artifacts: stream.artifacts }
      : base?.artifacts
        ? { artifacts: base.artifacts }
        : {}),
    ...(stream.memorySaved.length > 0
      ? { memorySaved: stream.memorySaved }
      : base?.memorySaved
        ? { memorySaved: base.memorySaved }
        : {}),
    ...(stream.memoryUsed.length > 0
      ? { memoryUsed: stream.memoryUsed }
      : base?.memoryUsed
        ? { memoryUsed: base.memoryUsed }
        : {}),
    ...(stream.route
      ? { route: stream.route }
      : base?.route
        ? { route: base.route }
        : {}),
    ...(stream.routeDecision
      ? { routeDecision: stream.routeDecision }
      : base?.routeDecision
        ? { routeDecision: base.routeDecision }
        : {}),
    ...(stream.usage
      ? { usage: stream.usage }
      : base?.usage
        ? { usage: base.usage }
        : {}),
    ...(base?.author ? { author: base.author } : {}),
    ...(stream.error
      ? { error: stream.error }
      : base?.error
        ? { error: base.error }
        : {}),
    ...(stream.verificationStatus
      ? { verificationStatus: stream.verificationStatus }
      : base?.verificationStatus
        ? { verificationStatus: base.verificationStatus }
        : {}),
    ...(stream.verificationReason
      ? { verificationReason: stream.verificationReason }
      : base?.verificationReason
        ? { verificationReason: base.verificationReason }
        : {}),
    ...(stream.orchestration
      ? { orchestration: stream.orchestration }
      : base?.orchestration
        ? { orchestration: base.orchestration }
        : {}),
    createdAt: base?.createdAt ?? stream.startedAt,
    ...(stream.status === "cancelled" || base?.stopped
      ? { stopped: true }
      : {}),
    streaming,
    ...(startedAtMs !== undefined ? { startedAt: startedAtMs } : {}),
    ...(!streaming && stream.elapsedMs !== undefined
      ? { elapsedMs: stream.elapsedMs }
      : {}),
    runId: stream.runId,
  };
  if (idx < 0) return [...messages, updated];
  const copy = messages.slice();
  copy[idx] = updated;
  return copy;
}

const SETTLED_ORCHESTRATION_STATUSES = new Set<string>([
  "awaiting_merge_approval",
  "cancelled",
  "completed",
  "failed",
  "needs_reconciliation",
  "needs_verification",
  "paused",
]);

/**
 * The Orchestrate card once the owner pressed Stop: no agent is left shown as
 * working and the run reads "cancelled" (mirrors the main process).
 */
export function stoppedOrchestration(
  orchestration: OrchestrationSummaryViewV1,
  stoppedAt: string,
): OrchestrationSummaryViewV1 {
  if (SETTLED_ORCHESTRATION_STATUSES.has(orchestration.status)) {
    return orchestration;
  }
  return {
    ...orchestration,
    status: "cancelled",
    currentStage: "Stopped",
    canPause: false,
    ...(orchestration.agents
      ? {
          agents: orchestration.agents.map((agent) =>
            agent.status === "running" || agent.status === "queued"
              ? {
                  ...agent,
                  status: "paused" as const,
                  currentActivity: "Stopped",
                  finishedAt: agent.finishedAt ?? stoppedAt,
                }
              : agent,
          ),
        }
      : {}),
    ...(orchestration.goalSteps
      ? {
          goalSteps: orchestration.goalSteps.map((step) =>
            /^(?:running|active|in_progress)$/iu.test(step.status)
              ? { ...step, status: "pending" }
              : step,
          ),
        }
      : {}),
  };
}

export function createChatStore(
  initialState?: Partial<ChatStoreState>,
): ChatStore {
  let state: ChatStoreState = createInitialState(initialState);
  const listeners = new Set<() => void>();

  const emit = (next: ChatStoreState) => {
    if (Object.is(next, state)) return;
    state = next;
    for (const listener of listeners) listener();
  };

  const applyStreamEvent = (
    conversationId: string,
    runId: string,
    event: ChatStreamEventInput,
  ) => {
    const existing = state.streamsByConversationId[conversationId];
    if (!existing || existing.runId !== runId) return;
    if (event.seq !== undefined && event.seq <= existing.lastSeq) return;

    const now = new Date().toISOString();
    const nextSeq = event.seq ?? existing.lastSeq + 1;
    let nextStream: ActiveConversationStream = {
      ...existing,
      lastSeq: nextSeq,
      updatedAt: now,
    };
    let terminal = false;
    const settle = (): { readonly elapsedMs: number } => {
      const startMs = existing.startedAtMs ?? Date.parse(existing.startedAt);
      const endMs = Date.parse(now);
      return {
        elapsedMs:
          Number.isFinite(startMs) && Number.isFinite(endMs)
            ? Math.max(0, endMs - startMs)
            : 0,
      };
    };

    switch (event.type) {
      case "text_delta": {
        const shouldReset =
          existing.pendingReset === true && event.delta.trim().length > 0;
        nextStream = {
          ...nextStream,
          status: "streaming",
          content: shouldReset
            ? event.delta
            : (existing.pendingRoundBreak === true &&
              existing.content.length > 0 &&
              !/\s$/u.test(existing.content) &&
              !/^\s/u.test(event.delta)
                ? existing.content + "\n\n"
                : existing.content) + event.delta,
          draft: undefined,
          pendingReset: shouldReset ? false : existing.pendingReset,
          pendingRoundBreak: false,
        };
        break;
      }
      case "thinking_delta":
        nextStream = {
          ...nextStream,
          draft: undefined,
          thinking: existing.thinking + event.delta,
        };
        break;
      case "tool_progress":
        nextStream = {
          ...nextStream,
          draft: undefined,
          toolSteps: upsertToolStep(existing.toolSteps, event.step),
          pendingRoundBreak: true,
        };
        break;
      case "early_card":
        if (!existing.earlyCards?.includes(event.card)) {
          nextStream = {
            ...nextStream,
            earlyCards: [...(existing.earlyCards ?? []), event.card],
          };
        }
        break;
      case "tool_draft":
        nextStream = { ...nextStream, draft: event.draft };
        break;
      case "citation":
        nextStream = {
          ...nextStream,
          citations: appendUniqueCitation(existing.citations, event.citation),
        };
        break;
      case "artifact":
        nextStream = {
          ...nextStream,
          artifacts: appendUniqueArtifact(existing.artifacts, event.artifact),
        };
        break;
      case "route":
        nextStream = { ...nextStream, route: event.route };
        break;
      case "route_decision":
        nextStream = {
          ...nextStream,
          routeDecision: event.routeDecision,
          ...(nextStream.chatMode
            ? {}
            : { chatMode: event.routeDecision.resolvedMode }),
        };
        break;
      case "usage":
        nextStream = { ...nextStream, usage: event.usage };
        break;
      case "approval_wait":
        nextStream = {
          ...nextStream,
          status: event.waiting ? "awaiting_approval" : "streaming",
        };
        break;
      case "memory_saved":
        nextStream = {
          ...nextStream,
          memorySaved: mergeMemorySaved(existing.memorySaved, event.items),
        };
        break;
      case "memory_used":
        nextStream = {
          ...nextStream,
          memoryUsed: mergeMemoryUsed(existing.memoryUsed, event.items),
        };
        break;
      case "orchestration_updated":
        nextStream = {
          ...nextStream,
          orchestration: event.orchestration,
        };
        break;
      case "completed":
        terminal = true;
        nextStream = {
          ...nextStream,
          status: "completed",
          ...settle(),
          content:
            event.finalContent !== undefined
              ? event.finalContent
              : existing.content,
          toolSteps: finalizeRunningToolSteps(existing.toolSteps, "completed"),
          usage: event.usage ?? existing.usage,
          route: event.route ?? existing.route,
          routeDecision: event.routeDecision ?? existing.routeDecision,
          ...(event.routeDecision && !existing.chatMode
            ? { chatMode: event.routeDecision.resolvedMode }
            : {}),
          citations: event.citations ?? existing.citations,
          artifacts: event.artifacts ?? existing.artifacts,
          memorySaved: event.memorySaved
            ? mergeMemorySaved(existing.memorySaved, event.memorySaved)
            : existing.memorySaved,
          memoryUsed: event.memoryUsed
            ? mergeMemoryUsed(existing.memoryUsed, event.memoryUsed)
            : existing.memoryUsed,
          ...(event.verificationStatus
            ? { verificationStatus: event.verificationStatus }
            : {}),
          ...(event.verificationReason
            ? { verificationReason: event.verificationReason }
            : {}),
          ...(event.orchestration
            ? { orchestration: event.orchestration }
            : {}),
        };
        break;
      case "failed":
        terminal = true;
        nextStream = {
          ...nextStream,
          status: "failed",
          ...settle(),
          toolSteps: finalizeRunningToolSteps(existing.toolSteps, "failed"),
          error: event.error,
        };
        break;
      case "cancelled":
        terminal = true;
        nextStream = {
          ...nextStream,
          status: "cancelled",
          ...settle(),
          toolSteps: finalizeRunningToolSteps(existing.toolSteps, "failed"),
          usage: event.usage ?? existing.usage,
          ...(existing.orchestration
            ? {
                orchestration: stoppedOrchestration(
                  existing.orchestration,
                  now,
                ),
              }
            : {}),
        };
        break;
    }

    const currentMsgs = state.messagesByConversationId[conversationId] ?? [];
    const nextMsgs = syncStreamToMessage(currentMsgs, nextStream);

    const nextStreams = { ...state.streamsByConversationId };
    const nextRunMap = { ...state.conversationIdByRunId };
    if (terminal) {
      delete nextStreams[conversationId];
      delete nextRunMap[runId];
    } else {
      nextStreams[conversationId] = nextStream;
    }

    emit({
      ...state,
      messagesByConversationId: {
        ...state.messagesByConversationId,
        [conversationId]: nextMsgs,
      },
      streamsByConversationId: nextStreams,
      conversationIdByRunId: nextRunMap,
    });
  };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setActiveConversation: (conversationId) => {
      if (state.activeConversationId === conversationId) return;
      emit({ ...state, activeConversationId: conversationId });
    },
    hydrateConversation: (conversationId, messages) => {
      const prevMessages = state.messagesByConversationId[conversationId] ?? [];
      const prevById = new Map<string, RichChatMessage>();
      const prevByRunId = new Map<string, RichChatMessage>();
      for (const prev of prevMessages) {
        prevById.set(prev.id, prev);
        if (prev.runId) prevByRunId.set(prev.runId, prev);
      }
      const preservedMessages = messages.map((msg) => {
        const prev =
          prevById.get(msg.id) ??
          (msg.runId ? prevByRunId.get(msg.runId) : undefined);
        if (!prev) return msg;
        const memorySaved =
          msg.memorySaved && msg.memorySaved.length > 0
            ? msg.memorySaved
            : prev.memorySaved;
        const memoryUsed =
          msg.memoryUsed && msg.memoryUsed.length > 0
            ? msg.memoryUsed
            : prev.memoryUsed;
        const chatMode = msg.chatMode ?? prev.chatMode;
        const verificationStatus =
          msg.verificationStatus ?? prev.verificationStatus;
        const verificationReason =
          msg.verificationReason ?? prev.verificationReason;
        const orchestration = msg.orchestration ?? prev.orchestration;
        const routeDecision = msg.routeDecision ?? prev.routeDecision;
        const error = msg.error ?? prev.error;
        if (
          chatMode === msg.chatMode &&
          memorySaved === msg.memorySaved &&
          memoryUsed === msg.memoryUsed &&
          verificationStatus === msg.verificationStatus &&
          verificationReason === msg.verificationReason &&
          orchestration === msg.orchestration &&
          routeDecision === msg.routeDecision &&
          error === msg.error
        ) {
          return msg;
        }
        return {
          ...msg,
          ...(chatMode ? { chatMode } : {}),
          ...(memorySaved && memorySaved.length > 0 ? { memorySaved } : {}),
          ...(memoryUsed && memoryUsed.length > 0 ? { memoryUsed } : {}),
          ...(verificationStatus ? { verificationStatus } : {}),
          ...(verificationReason ? { verificationReason } : {}),
          ...(orchestration ? { orchestration } : {}),
          ...(routeDecision ? { routeDecision } : {}),
          ...(error ? { error } : {}),
        };
      });
      const activeStream = state.streamsByConversationId[conversationId];
      const merged = activeStream
        ? syncStreamToMessage(preservedMessages, activeStream)
        : preservedMessages;
      emit({
        ...state,
        messagesByConversationId: {
          ...state.messagesByConversationId,
          [conversationId]: merged,
        },
      });
    },
    appendMessage: (conversationId, message) => {
      const existing = state.messagesByConversationId[conversationId] ?? [];
      emit({
        ...state,
        messagesByConversationId: {
          ...state.messagesByConversationId,
          [conversationId]: [...existing, message],
        },
      });
    },
    updateMessage: (conversationId, messageId, updater) => {
      const existing = state.messagesByConversationId[conversationId];
      if (!existing) return;
      const idx = existing.findIndex((m) => m.id === messageId);
      if (idx < 0) return;
      const updated = updater(existing[idx]!);
      if (Object.is(updated, existing[idx])) return;
      const copy = existing.slice();
      copy[idx] = updated;
      emit({
        ...state,
        messagesByConversationId: {
          ...state.messagesByConversationId,
          [conversationId]: copy,
        },
      });
    },
    startStream: (input) => {
      const startedAt = input.startedAt ?? new Date().toISOString();
      const stream: ActiveConversationStream = {
        conversationId: input.conversationId,
        runId: input.runId,
        ...(input.attemptId ? { attemptId: input.attemptId } : {}),
        ...(input.streamId ? { streamId: input.streamId } : {}),
        messageId: input.messageId,
        ...(input.chatMode ? { chatMode: input.chatMode } : {}),
        status: "streaming",
        startedAt,
        ...(Number.isFinite(Date.parse(startedAt))
          ? { startedAtMs: Date.parse(startedAt) }
          : {}),
        updatedAt: startedAt,
        lastSeq: 0,
        content: "",
        thinking: "",
        toolSteps: [],
        citations: [],
        artifacts: [],
        memorySaved: [],
        memoryUsed: [],
        ...(input.route ? { route: input.route } : {}),
        ...(input.routeDecision ? { routeDecision: input.routeDecision } : {}),
      };
      const placeholder: RichChatMessage = {
        id: input.messageId,
        role: "assistant",
        content: "",
        ...(input.chatMode ? { chatMode: input.chatMode } : {}),
        ...(input.route ? { route: input.route } : {}),
        ...(input.routeDecision ? { routeDecision: input.routeDecision } : {}),
        ...(input.author ? { author: input.author } : {}),
        createdAt: startedAt,
        streaming: true,
        ...(Number.isFinite(Date.parse(startedAt))
          ? { startedAt: Date.parse(startedAt) }
          : {}),
        runId: input.runId,
      };
      const prevMsgs =
        state.messagesByConversationId[input.conversationId] ?? [];
      const existingIdx = prevMsgs.findIndex((m) => m.id === input.messageId);
      const nextMsgs =
        existingIdx >= 0
          ? prevMsgs.map((m, i) => (i === existingIdx ? placeholder : m))
          : [...prevMsgs, placeholder];

      const nextRunMap = { ...state.conversationIdByRunId };
      const replaced = state.streamsByConversationId[input.conversationId];
      if (replaced && replaced.runId !== input.runId) {
        delete nextRunMap[replaced.runId];
      }
      nextRunMap[input.runId] = input.conversationId;

      emit({
        ...state,
        messagesByConversationId: {
          ...state.messagesByConversationId,
          [input.conversationId]: nextMsgs,
        },
        streamsByConversationId: {
          ...state.streamsByConversationId,
          [input.conversationId]: stream,
        },
        conversationIdByRunId: nextRunMap,
      });
    },
    resetStream: (conversationId) => {
      const existing = state.streamsByConversationId[conversationId];
      if (!existing) return;
      const nextStream: ActiveConversationStream = {
        ...existing,
        // Defer clearing visible content until replacement deltas arrive so
        // coding continuations never wipe the user's output on screen or lose
        // it if the next round hits a rate limit or timeout.
        ...(existing.content.trim().length > 0
          ? { pendingReset: true }
          : { content: "" }),
        thinking: "",
        updatedAt: new Date().toISOString(),
      };
      const prevMsgs = state.messagesByConversationId[conversationId] ?? [];
      const nextMsgs = syncStreamToMessage(prevMsgs, nextStream);
      emit({
        ...state,
        messagesByConversationId: {
          ...state.messagesByConversationId,
          [conversationId]: nextMsgs,
        },
        streamsByConversationId: {
          ...state.streamsByConversationId,
          [conversationId]: nextStream,
        },
      });
    },
    applyStreamEvent,
    applyRunEvent: (runId, event) => {
      const conversationId = state.conversationIdByRunId[runId];
      if (!conversationId) return;
      applyStreamEvent(conversationId, runId, event);
    },
    setDraft: (conversationId, draft) => {
      if ((state.draftsByConversationId[conversationId] ?? "") === draft)
        return;
      const nextDrafts = { ...state.draftsByConversationId };
      if (draft) nextDrafts[conversationId] = draft;
      else delete nextDrafts[conversationId];
      emit({ ...state, draftsByConversationId: nextDrafts });
    },
    clearDraft: (conversationId) => {
      if (!(conversationId in state.draftsByConversationId)) return;
      const nextDrafts = { ...state.draftsByConversationId };
      delete nextDrafts[conversationId];
      emit({ ...state, draftsByConversationId: nextDrafts });
    },
    setPendingApprovals: (approvals) => {
      emit({ ...state, pendingApprovals: approvals });
    },
    upsertPendingApproval: (approval) => {
      const idx = state.pendingApprovals.findIndex(
        (a) => a.approvalId === approval.approvalId,
      );
      const next =
        idx >= 0
          ? state.pendingApprovals.map((a, i) => (i === idx ? approval : a))
          : [...state.pendingApprovals, approval];
      emit({ ...state, pendingApprovals: next });
    },
    removePendingApproval: (approvalId) => {
      const next = state.pendingApprovals.filter(
        (a) => a.approvalId !== approvalId,
      );
      if (next.length === state.pendingApprovals.length) return;
      emit({ ...state, pendingApprovals: next });
    },
    openDrawer: (kind, options) => {
      emit({
        ...state,
        drawer: {
          kind,
          ...(options?.selectedId !== undefined
            ? { selectedId: options.selectedId }
            : {}),
          ...(options?.title !== undefined ? { title: options.title } : {}),
          ...(options?.payload !== undefined
            ? { payload: options.payload }
            : {}),
        },
      });
    },
    selectDrawerItem: (selectedId, payload) => {
      if (state.drawer.kind === "none") return;
      emit({
        ...state,
        drawer: {
          ...state.drawer,
          selectedId,
          ...(payload !== undefined ? { payload } : {}),
        },
      });
    },
    closeDrawer: () => {
      if (state.drawer.kind === "none") return;
      emit({ ...state, drawer: DEFAULT_DRAWER });
    },
    appendSavedMemoryNotice: (conversationId, item) => {
      const current = state.messagesByConversationId[conversationId] ?? [];
      let targetIdx = -1;
      for (let i = current.length - 1; i >= 0; i -= 1) {
        const msg = current[i]!;
        if (
          msg.role === "assistant" &&
          msg.memorySaved?.some((entry) => entry.recordId === item.recordId)
        ) {
          targetIdx = i;
          break;
        }
      }
      if (targetIdx < 0) {
        for (let i = current.length - 1; i >= 0; i -= 1) {
          if (current[i]?.role === "assistant") {
            targetIdx = i;
            break;
          }
        }
      }
      if (targetIdx < 0) return false;
      const targetMsg = current[targetIdx]!;
      const nextSaved = mergeMemorySaved(targetMsg.memorySaved ?? [], [item]);
      const nextList = current.slice();
      nextList[targetIdx] = { ...targetMsg, memorySaved: nextSaved };
      emit({
        ...state,
        messagesByConversationId: {
          ...state.messagesByConversationId,
          [conversationId]: nextList,
        },
      });
      return true;
    },
    setCommandPaletteOpen: (open) => {
      if (state.commandPaletteOpen === open) return;
      emit({ ...state, commandPaletteOpen: open });
    },
    showTurn: (conversationId, chosen) => {
      emit({
        ...state,
        shownTurns: { ...state.shownTurns, [conversationId]: chosen },
      });
    },
    toggleCommandPalette: () => {
      emit({ ...state, commandPaletteOpen: !state.commandPaletteOpen });
    },
    removeConversation: (conversationId) => {
      const nextMessages = { ...state.messagesByConversationId };
      delete nextMessages[conversationId];
      const nextStreams = { ...state.streamsByConversationId };
      const active = nextStreams[conversationId];
      delete nextStreams[conversationId];
      const nextRunMap = { ...state.conversationIdByRunId };
      if (active) delete nextRunMap[active.runId];
      const nextDrafts = { ...state.draftsByConversationId };
      delete nextDrafts[conversationId];
      emit({
        ...state,
        activeConversationId:
          state.activeConversationId === conversationId
            ? null
            : state.activeConversationId,
        messagesByConversationId: nextMessages,
        streamsByConversationId: nextStreams,
        conversationIdByRunId: nextRunMap,
        draftsByConversationId: nextDrafts,
        pendingApprovals: state.pendingApprovals.filter(
          (a) => a.conversationId !== conversationId,
        ),
      });
    },
    reset: () => {
      emit(createInitialState());
    },
  };
}

export const chatStore: ChatStore = createChatStore();

export function useChatStore<T>(
  selector: (state: ChatStoreState) => T,
  store: ChatStore = chatStore,
): T {
  const getSnapshot = () => selector(store.getState());
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

export const useActiveConversationId = (store: ChatStore = chatStore) =>
  useChatStore((s) => s.activeConversationId, store);

export const useConversationMessages = (
  conversationId: string | null,
  store: ChatStore = chatStore,
): readonly RichChatMessage[] =>
  useChatStore(
    (s) =>
      conversationId
        ? (s.messagesByConversationId[conversationId] ?? EMPTY_MESSAGES)
        : EMPTY_MESSAGES,
    store,
  );

export const useConversationStream = (
  conversationId: string | null,
  store: ChatStore = chatStore,
): ActiveConversationStream | undefined =>
  useChatStore(
    (s) =>
      conversationId ? s.streamsByConversationId[conversationId] : undefined,
    store,
  );

export const useConversationDraft = (
  conversationId: string | null,
  store: ChatStore = chatStore,
): string =>
  useChatStore(
    (s) =>
      conversationId ? (s.draftsByConversationId[conversationId] ?? "") : "",
    store,
  );

export function usePendingApprovals(
  conversationId?: string | null,
  store: ChatStore = chatStore,
): readonly PendingApprovalItem[] {
  const all = useChatStore((s) => s.pendingApprovals, store);
  return useMemo(
    () =>
      conversationId
        ? all.filter(
            (a) => !a.conversationId || a.conversationId === conversationId,
          )
        : all,
    [all, conversationId],
  );
}

export const useSplitPaneDrawer = (store: ChatStore = chatStore) =>
  useChatStore((s) => s.drawer, store);

export const useCommandPaletteOpen = (store: ChatStore = chatStore) =>
  useChatStore((s) => s.commandPaletteOpen, store);
