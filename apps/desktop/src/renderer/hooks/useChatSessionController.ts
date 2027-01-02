import { turnsBackForNext } from "../services/chat-versions";
import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";

import type { ChatMode, ChatModePreference } from "../components/Composer";
import { startChatTurn, uploadPastedImages } from "../services/chat-bridge";
import {
  buildBriefingFollowUpPrompt,
  useGlobalShortcuts,
} from "../services/use-chat-helpers";
import {
  chatStore,
  type ActiveConversationStream,
  type RichChatMessage,
} from "../store/chat-store";
import {
  errorMessage,
  hydrateConversationMessages,
  parseModelOptionValue,
  type ChatPrivacyMode,
  type ConversationSummary,
  type InputSensitivity,
  type NavDestination,
  type PastedImageItem,
} from "../types/app";
import { computeDraftKey, EMPTY_DRAFT_KEY } from "./usePrivacyController";

const MAX_AUTO_CONTINUES = 5;
const AUTO_CONTINUE_PROMPT =
  "Continue the task from your progress handoff above. Check the current state first (git status, the last failing check), then work through the remaining steps. When everything is done and verified, say so plainly.";

interface UseChatSessionControllerInput {
  readonly activeConversationId: string | null;
  readonly activeProjectId: string | undefined;
  readonly activeStream: ActiveConversationStream | undefined;
  readonly activeWorkspaceName: string | undefined;
  readonly autoContinueCountsRef: MutableRefObject<Map<string, number>>;
  readonly chatMode: ChatModePreference;
  readonly clearPendingAutoContinue: (conversationId: string) => void;
  readonly commandPaletteOpen: boolean;
  readonly composerValue: string;
  readonly conversations: readonly ConversationSummary[];
  readonly destination: NavDestination;
  readonly destinationRef: MutableRefObject<NavDestination>;
  readonly draftKey: string;
  readonly excludeMemory: boolean;
  readonly excludedFileIds: readonly string[];
  readonly exitPrivateMode: () => void;
  readonly incognitoLocalOnly: boolean;
  readonly messages: readonly RichChatMessage[];
  readonly pastedImages: readonly PastedImageItem[];
  readonly pendingAutoContinueRef: MutableRefObject<
    Map<string, { timerId?: number }>
  >;
  readonly privacyModeRef: MutableRefObject<ChatPrivacyMode>;
  readonly refreshConversations: () => Promise<void>;
  readonly refreshFiles: () => Promise<void>;
  readonly resetManualClose: () => void;
  readonly scopedFolder: string | null | undefined;
  readonly selectChatProject: (projectId: string | null) => Promise<void>;
  readonly selectedModelValue: string;
  readonly sensitivity: InputSensitivity;
  readonly setAgentsSidebarOpen: Dispatch<SetStateAction<boolean>>;
  readonly setAttachedFolders: Dispatch<
    SetStateAction<Record<string, string | null>>
  >;
  readonly setChatMode: Dispatch<SetStateAction<ChatModePreference>>;
  readonly setConversationLoadFailed: Dispatch<SetStateAction<boolean>>;
  readonly setConversations: Dispatch<
    SetStateAction<readonly ConversationSummary[]>
  >;
  readonly setDestination: Dispatch<SetStateAction<NavDestination>>;
  readonly setExcludedFileIds: Dispatch<SetStateAction<readonly string[]>>;
  readonly setPastedImages: Dispatch<
    SetStateAction<readonly PastedImageItem[]>
  >;
  readonly setSidebarCollapsed: Dispatch<SetStateAction<boolean>>;
  readonly setStatusMessage: Dispatch<SetStateAction<string | null>>;
  readonly skills: readonly SkillStudioRecordView[];
  readonly stopConversationStream: (id: string) => Promise<boolean>;
}

/**
 * Owns chat turn submission, automatic continuation, conversation switching,
 * steering flush handling, branching, skill/briefing triggers, and shortcuts.
 */
export function useChatSessionController(input: UseChatSessionControllerInput) {
  const {
    activeConversationId,
    activeProjectId,
    activeStream,
    activeWorkspaceName,
    autoContinueCountsRef,
    chatMode,
    clearPendingAutoContinue,
    commandPaletteOpen,
    composerValue,
    conversations,
    destination,
    destinationRef,
    draftKey,
    excludeMemory,
    excludedFileIds,
    exitPrivateMode,
    incognitoLocalOnly,
    messages,
    pastedImages,
    pendingAutoContinueRef,
    privacyModeRef,
    refreshConversations,
    refreshFiles,
    resetManualClose,
    scopedFolder,
    selectChatProject,
    selectedModelValue,
    sensitivity,
    setAgentsSidebarOpen,
    setAttachedFolders,
    setChatMode,
    setConversationLoadFailed,
    setConversations,
    setDestination,
    setExcludedFileIds,
    setPastedImages,
    setSidebarCollapsed,
    setStatusMessage,
    skills,
    stopConversationStream,
  } = input;

  const resetChat = useCallback(() => {
    exitPrivateMode();
    setChatMode("auto");
    chatStore.setActiveConversation(null);
    chatStore.closeDrawer();
    setAttachedFolders((current) => {
      const rest = { ...current };
      delete rest[EMPTY_DRAFT_KEY];
      return rest;
    });
    setPastedImages([]);
    setExcludedFileIds([]);
    setAgentsSidebarOpen(false);
    setDestination("chats");
    setStatusMessage(null);
  }, [
    exitPrivateMode,
    setAgentsSidebarOpen,
    setAttachedFolders,
    setChatMode,
    setDestination,
    setExcludedFileIds,
    setPastedImages,
    setStatusMessage,
  ]);

  const startScopedChat = useCallback(
    async (projectId: string | null, keepDraft = false) => {
      try {
        await selectChatProject(projectId);
        resetChat();
        if (!keepDraft) chatStore.clearDraft(EMPTY_DRAFT_KEY);
      } catch (error) {
        setStatusMessage(
          errorMessage(error, "Could not switch the chat's project."),
        );
      }
    },
    [resetChat, selectChatProject, setStatusMessage],
  );

  const startNewChat = useCallback(
    () => void startScopedChat(null),
    [startScopedChat],
  );

  const handleOpenBriefingInChat = useCallback(
    (scheduleName: string, log: ScheduleRunLogView) => {
      exitPrivateMode();
      chatStore.setActiveConversation(null);
      chatStore.closeDrawer();
      chatStore.setDraft(
        EMPTY_DRAFT_KEY,
        buildBriefingFollowUpPrompt(scheduleName, log),
      );
      setDestination("chats");
      setStatusMessage(null);
    },
    [exitPrivateMode, setDestination, setStatusMessage],
  );

  useGlobalShortcuts({
    activeConversationId,
    commandPaletteOpen,
    isStreaming: Boolean(activeStream),
    onNewChat: startNewChat,
    onStopStream: (id) => {
      clearPendingAutoContinue(id);
      void stopConversationStream(id);
    },
    onToggleSidebar: () => setSidebarCollapsed((prev) => !prev),
  });

  const openConversation = useCallback(
    async (conversationId: string) => {
      const summary = conversations.find(
        (entry) => entry.id === conversationId,
      );
      if (summary?.projectId !== undefined) {
        try {
          await selectChatProject(summary.projectId);
        } catch (error) {
          setStatusMessage(
            errorMessage(error, "Could not open the chat's project."),
          );
          return;
        }
      }
      exitPrivateMode();
      const currentState = chatStore.getState();
      if (
        currentState.activeConversationId !== conversationId &&
        currentState.drawer.kind === "code"
      ) {
        chatStore.closeDrawer();
      }
      setDestination("chats");
      chatStore.setActiveConversation(conversationId);
      setStatusMessage(null);
      const isStreaming = Boolean(
        chatStore.getState().streamsByConversationId[conversationId],
      );
      if (isStreaming) return;

      const existing =
        chatStore.getState().messagesByConversationId[conversationId];
      if (!existing || existing.length === 0) {
        const cached = conversations.find((c) => c.id === conversationId);
        if (cached) {
          chatStore.hydrateConversation(
            cached.id,
            hydrateConversationMessages(cached),
          );
        }
      }
      try {
        const fresh =
          await window.teyrin?.chat?.getConversation(conversationId);
        if (fresh) {
          chatStore.hydrateConversation(
            fresh.id,
            hydrateConversationMessages(fresh),
          );
        }
      } catch {
        if (chatStore.getState().activeConversationId === conversationId) {
          setStatusMessage(
            "This chat could not be loaded. Select it again to retry.",
          );
        }
      }
    },
    [
      conversations,
      exitPrivateMode,
      selectChatProject,
      setDestination,
      setStatusMessage,
    ],
  );

  const handleSendRef = useRef<
    (
      overridePrompt?: string,
      retryRunId?: string,
      forceNewConversation?: boolean,
      overrideChatMode?: ChatMode,
      workspaceOverride?: string,
      replacesMessageId?: string,
    ) => Promise<void>
  >(async () => {});

  const schedulePendingAutoContinue = useCallback(
    (conversationId: string) => {
      const counts = autoContinueCountsRef.current;
      const used = counts.get(conversationId) ?? 0;
      if (used >= MAX_AUTO_CONTINUES) {
        clearPendingAutoContinue(conversationId);
        if (
          chatStore.getState().activeConversationId === conversationId &&
          destinationRef.current === "chats"
        ) {
          setStatusMessage(
            `Teyrin paused after ${MAX_AUTO_CONTINUES} automatic continues. Say "continue" to keep going.`,
          );
        }
        return;
      }
      const existing = pendingAutoContinueRef.current.get(conversationId);
      if (existing?.timerId !== undefined) {
        window.clearTimeout(existing.timerId);
      }
      if (
        chatStore.getState().activeConversationId !== conversationId ||
        destinationRef.current !== "chats"
      ) {
        pendingAutoContinueRef.current.set(conversationId, {});
        return;
      }
      if (chatStore.getState().streamsByConversationId[conversationId]) {
        pendingAutoContinueRef.current.delete(conversationId);
        return;
      }
      const entry: { timerId?: number } = {};
      pendingAutoContinueRef.current.set(conversationId, entry);
      entry.timerId = window.setTimeout(() => {
        if (pendingAutoContinueRef.current.get(conversationId) !== entry) {
          return;
        }
        if (
          chatStore.getState().activeConversationId !== conversationId ||
          destinationRef.current !== "chats"
        ) {
          entry.timerId = undefined;
          return;
        }
        pendingAutoContinueRef.current.delete(conversationId);
        if (chatStore.getState().streamsByConversationId[conversationId]) {
          return;
        }
        const latestUsed =
          autoContinueCountsRef.current.get(conversationId) ?? 0;
        if (latestUsed >= MAX_AUTO_CONTINUES) {
          setStatusMessage(
            `Teyrin paused after ${MAX_AUTO_CONTINUES} automatic continues. Say "continue" to keep going.`,
          );
          return;
        }
        autoContinueCountsRef.current.set(conversationId, latestUsed + 1);
        void handleSendRef.current(AUTO_CONTINUE_PROMPT);
      }, 400);
    },
    [
      autoContinueCountsRef,
      clearPendingAutoContinue,
      destinationRef,
      pendingAutoContinueRef,
      setStatusMessage,
    ],
  );

  const handleSend = useCallback(
    async (
      overridePrompt?: string,
      retryRunId?: string,
      forceNewConversation = false,
      overrideChatMode?: ChatMode,
      workspaceOverride?: string,
      /** The question being asked again, for Regenerate and Edit. */
      replacesMessageId?: string,
    ) => {
      const rawPrompt = (overridePrompt ?? composerValue).trim();
      if (overridePrompt !== AUTO_CONTINUE_PROMPT && activeConversationId) {
        autoContinueCountsRef.current.delete(activeConversationId);
        clearPendingAutoContinue(activeConversationId);
      }
      const hasPendingImages = !overridePrompt && pastedImages.length > 0;
      if (!rawPrompt && !retryRunId && !hasPendingImages) return;
      setStatusMessage(null);

      const currentPrivacy = privacyModeRef.current;
      if (currentPrivacy !== "standard") {
        if (retryRunId) {
          setStatusMessage(
            "Retry is not available in private chats. Send your message again.",
          );
          return;
        }
        if (hasPendingImages) {
          setStatusMessage("Images are not supported in private chats yet.");
          return;
        }
      }
      let targetConvId = forceNewConversation ? null : activeConversationId;
      if (hasPendingImages) {
        const upload = await uploadPastedImages({
          images: pastedImages,
          conversationId: activeConversationId,
          projectId: activeProjectId,
        });
        if (upload.status !== "ok") {
          setStatusMessage(upload.message);
          return;
        }
        targetConvId = upload.conversationId;
        setPastedImages([]);
        await refreshFiles();
      }

      if (!overridePrompt) chatStore.clearDraft(draftKey);
      const prompt =
        rawPrompt ||
        (hasPendingImages ? "Please inspect the attached image." : "");
      const retriedMessage = retryRunId
        ? messages.find((msg) => msg.runId === retryRunId)
        : undefined;
      const storedRetryMode: ChatMode | undefined =
        overrideChatMode ??
        retriedMessage?.chatMode ??
        (retriedMessage?.orchestration ? "orchestrate" : undefined);
      const effectiveChatMode: ChatModePreference = storedRetryMode ?? chatMode;
      if (
        storedRetryMode &&
        chatMode !== "auto" &&
        storedRetryMode !== chatMode
      ) {
        setChatMode(storedRetryMode);
      }
      const { routeId, modelId } = parseModelOptionValue(selectedModelValue);
      const chosenFolder =
        currentPrivacy === "standard"
          ? (workspaceOverride ?? scopedFolder)
          : undefined;
      // Private chats keep one plain list, so nothing is replaced there.
      const { messagesByConversationId, shownTurns } = chatStore.getState();
      const turnsBack =
        currentPrivacy === "standard" && targetConvId && !retryRunId
          ? turnsBackForNext(
              messagesByConversationId[targetConvId] ?? [],
              shownTurns[targetConvId],
              replacesMessageId,
            )
          : undefined;
      await startChatTurn({
        ...(currentPrivacy === "standard" && !targetConvId
          ? { projectId: activeProjectId ?? null }
          : {}),
        ...(turnsBack ? { turnsBack } : {}),
        ...(currentPrivacy !== "standard"
          ? { privacyMode: currentPrivacy }
          : {}),
        ...(currentPrivacy === "incognito" && incognitoLocalOnly
          ? { incognitoLocalOnly: true }
          : {}),
        chatMode: effectiveChatMode,
        useCodingFolder: typeof chosenFolder === "string",
        folderless: chosenFolder === null,
        ...(chosenFolder !== undefined
          ? { codeWorkspaceId: chosenFolder }
          : {}),
        ...(effectiveChatMode === "orchestrate"
          ? { runUntilComplete: true }
          : {}),
        conversationId: targetConvId,
        prompt,
        routeId,
        modelId,
        sensitivity,
        retryRunId,
        ...(excludedFileIds.length > 0 ? { excludedFileIds } : {}),
        ...(excludeMemory ? { excludeMemory: true } : {}),
        onPrerequisiteBlocked: (blockedConvId) => {
          if (!prompt) return;
          const restoreKey = computeDraftKey(
            currentPrivacy,
            blockedConvId || targetConvId,
          );
          const existingDraft =
            chatStore.getState().draftsByConversationId[restoreKey] ?? "";
          if (!existingDraft.trim()) {
            chatStore.setDraft(restoreKey, prompt);
          }
        },
        onConversationsChanged: (next) => {
          if (next) {
            setConversations(next);
            setConversationLoadFailed(false);
          } else void refreshConversations();
        },
        onConversationAssigned: (conversationId) => {
          if (typeof chosenFolder === "string") {
            setAttachedFolders((current) => ({
              ...current,
              [conversationId]: chosenFolder,
            }));
          }
        },
        onStatusMessage: setStatusMessage,
        onAutoContinue: (continuedConvId) => {
          schedulePendingAutoContinue(continuedConvId);
        },
      });
    },
    [
      activeConversationId,
      activeProjectId,
      autoContinueCountsRef,
      chatMode,
      clearPendingAutoContinue,
      composerValue,
      draftKey,
      excludeMemory,
      excludedFileIds,
      incognitoLocalOnly,
      messages,
      pastedImages,
      privacyModeRef,
      refreshConversations,
      refreshFiles,
      schedulePendingAutoContinue,
      scopedFolder,
      selectedModelValue,
      sensitivity,
      setAttachedFolders,
      setChatMode,
      setConversationLoadFailed,
      setConversations,
      setPastedImages,
      setStatusMessage,
    ],
  );

  handleSendRef.current = handleSend;

  useEffect(() => {
    if (destination !== "chats" || !activeConversationId) return;
    if (!pendingAutoContinueRef.current.has(activeConversationId)) return;
    schedulePendingAutoContinue(activeConversationId);
  }, [
    activeConversationId,
    destination,
    pendingAutoContinueRef,
    schedulePendingAutoContinue,
  ]);

  useEffect(() => {
    const pendingMap = pendingAutoContinueRef.current;
    return () => {
      for (const entry of pendingMap.values()) {
        if (entry.timerId !== undefined) {
          window.clearTimeout(entry.timerId);
        }
      }
      pendingMap.clear();
    };
  }, [pendingAutoContinueRef]);

  const steeredRunRef = useRef<{
    readonly conversationId: string;
    readonly runId: string;
    stopped: boolean;
  } | null>(null);
  const activeStreamRunId = activeStream?.runId;

  useEffect(() => {
    const steered = steeredRunRef.current;
    if (!steered || activeStreamRunId === steered.runId) return;
    steeredRunRef.current = null;
    if (activeConversationId !== steered.conversationId) return;
    void (async () => {
      const notes =
        (await window.teyrin?.chat
          ?.takeUnusedSteering?.(steered.runId)
          .catch(() => [])) ?? [];
      const text = notes.join("\n\n").trim();
      if (!text) return;
      if (steered.stopped) {
        chatStore.setDraft(
          computeDraftKey(privacyModeRef.current, steered.conversationId),
          text,
        );
        return;
      }
      void handleSendRef.current(text);
    })();
  }, [activeConversationId, activeStreamRunId, privacyModeRef]);

  useEffect(() => {
    const stopCaptured = window.teyrin?.quickCapture?.onCaptured?.(
      (payload) => {
        if (payload.mode === "memory") {
          setStatusMessage("Saved to Memory via Quick Capture.");
          return;
        }
        const trimmed = payload.text.trim();
        if (!trimmed) return;
        exitPrivateMode();
        chatStore.setActiveConversation(null);
        chatStore.closeDrawer();
        setDestination("chats");
        setStatusMessage(null);
        void handleSendRef.current(trimmed, undefined, true);
      },
    );
    return () => {
      stopCaptured?.();
    };
  }, [exitPrivateMode, setDestination, setStatusMessage]);

  const handleApprovePlan = useCallback(
    (planSummary: string) => {
      setChatMode("build");
      void handleSend(
        `Proceed and implement the approved plan below:\n\n${planSummary}`,
        undefined,
        false,
        "build",
      );
    },
    [handleSend, setChatMode],
  );

  const handleBranchFromMessage = useCallback(
    async (messageId: string) => {
      const branchApi = window.teyrin?.chat?.branch;
      if (!activeConversationId || !branchApi) return;
      setStatusMessage(null);
      try {
        const branched = await branchApi({
          conversationId: activeConversationId,
          upToMessageId: messageId,
        });
        await refreshConversations();
        await openConversation(branched.conversationId);
        setStatusMessage(`Branched conversation: ${branched.title}`);
      } catch (error) {
        setStatusMessage(
          errorMessage(error, "Could not branch this conversation."),
        );
      }
    },
    [
      activeConversationId,
      openConversation,
      refreshConversations,
      setStatusMessage,
    ],
  );

  const handleOpenProactiveActionInChat = useCallback(
    (payload: {
      readonly item: { readonly title: string };
      readonly label: string;
      readonly prompt: string;
    }) => {
      exitPrivateMode();
      chatStore.setActiveConversation(null);
      chatStore.closeDrawer();
      chatStore.setDraft(EMPTY_DRAFT_KEY, payload.prompt);
      setDestination("chats");
      setStatusMessage(`Loaded "${payload.label}" from Proactive Inbox.`);
    },
    [exitPrivateMode, setDestination, setStatusMessage],
  );

  const handleRunSkillInChat = useCallback(
    (payload: {
      readonly mode?: ChatMode;
      readonly prompt: string;
      readonly skill: { readonly title: string };
    }) => {
      if (payload.mode) setChatMode(payload.mode);
      exitPrivateMode();
      chatStore.setActiveConversation(null);
      chatStore.closeDrawer();
      setDestination("chats");
      setStatusMessage(null);
      void handleSend(payload.prompt, undefined, true, payload.mode);
    },
    [
      exitPrivateMode,
      handleSend,
      setChatMode,
      setDestination,
      setStatusMessage,
    ],
  );

  const handleAskAboutWorkspace = useCallback(
    (
      prompt: string,
      workspaceName?: string,
      mode?: ChatMode,
      workspaceId?: string,
    ) => {
      const trimmed = prompt.trim();
      if (!trimmed) return;
      const label = workspaceName ?? activeWorkspaceName;
      if (mode) setChatMode(mode);
      exitPrivateMode();
      chatStore.setActiveConversation(null);
      resetManualClose();
      chatStore.openDrawer("code", {
        title: label ? `Changes · ${label}` : "Changes",
      });
      setDestination("chats");
      setStatusMessage(null);
      void handleSend(trimmed, undefined, true, mode, workspaceId);
    },
    [
      activeWorkspaceName,
      exitPrivateMode,
      handleSend,
      resetManualClose,
      setChatMode,
      setDestination,
      setStatusMessage,
    ],
  );

  const handleSlashAction = useCallback(
    (command: string) => {
      if (command === "/new") startNewChat();
      else if (command === "/projects") setDestination("projects");
      else if (command === "/skills") setDestination("skills");
      else if (command === "/automations") setDestination("automations");
      else if (command === "/code") setDestination("code");
      else if (command === "/settings") setDestination("settings");
      else if (command === "/sources")
        chatStore.openDrawer("sources", { title: "Sources" });
      else if (command === "/decisions")
        chatStore.openDrawer("decisions", { title: "Project decisions" });
      else {
        const matchedSkill = skills.find(
          (skill) => skill.slashCommand.toLowerCase() === command.toLowerCase(),
        );
        if (matchedSkill) {
          if (matchedSkill.inputs.some((field) => field.required)) {
            setDestination("skills");
            return;
          }
          void (async () => {
            try {
              const rendered = window.teyrin?.skills?.renderPrompt
                ? await window.teyrin.skills.renderPrompt(matchedSkill.name, {})
                : { mode: matchedSkill.mode, prompt: matchedSkill.body };
              const nextMode = rendered.mode ?? chatMode;
              setChatMode(nextMode);
              chatStore.setDraft(draftKey, rendered.prompt);
              setDestination("chats");
            } catch (error) {
              setStatusMessage(
                errorMessage(error, "Could not expand that skill command."),
              );
            }
          })();
        }
      }
    },
    [
      chatMode,
      draftKey,
      setChatMode,
      setDestination,
      setStatusMessage,
      skills,
      startNewChat,
    ],
  );

  return {
    handleApprovePlan,
    handleAskAboutWorkspace,
    handleBranchFromMessage,
    handleOpenBriefingInChat,
    handleOpenProactiveActionInChat,
    handleRunSkillInChat,
    handleSend,
    handleSlashAction,
    openConversation,
    resetChat,
    startNewChat,
    startScopedChat,
    steeredRunRef,
  };
}
