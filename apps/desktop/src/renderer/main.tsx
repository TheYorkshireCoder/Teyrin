import {
  StrictMode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";

import "@teyrin/design-system/tokens.css";
import "./markdown/markdown.css";
import "./styles/layout.css";
import "./styles/chat.css";
import "./styles/panels.css";
import "./styles/code.css";
import "./styles/settings.css";
import "./styles/connections-scorecard.css";
import "./styles/wave-c-features.css";
import "./styles/orchestration-card.css";
import "./styles/agent-sidebar.css";
import "./styles/skills-quickcapture.css";
import "./styles/onboarding.css";

import { Icon } from "./components";
import { CommandPalette } from "./components/CommandPalette";
import type { ChatMode, ChatModePreference } from "./components/Composer";
import { useUpdateReady } from "./components/settings/AppUpdateCard";
import { FirstLaunchOnboarding } from "./components/FirstLaunchOnboarding";
import { MainWorkspaceContent } from "./components/MainWorkspaceContent";
import { ModelCompareModal } from "./components/ModelCompareModal";
import { QuickCaptureRoot } from "./components/QuickCaptureRoot";
import { Sidebar } from "./components/Sidebar";
import { useAgentsSidebarSync } from "./hooks/useAgentsSidebarSync";
import { useChatSessionController } from "./hooks/useChatSessionController";
import {
  computeDraftKey,
  EMPTY_DRAFT_KEY,
  usePrivacyController,
} from "./hooks/usePrivacyController";
import { useWorkspaceBootstrap } from "./hooks/useWorkspaceBootstrap";
import { useWorkspaceChatActions } from "./hooks/useWorkspaceChatActions";
import { stopConversationStream } from "./services/chat-bridge";
import { resolveAutoChatMode } from "./services/chat-mode";
import { buildPaletteEntries } from "./services/palette-entries";
import {
  useActiveCodePane,
  useAutoOpenCodeSplitPane,
} from "./services/use-active-code-pane";
import {
  openSafeExternalUrl,
  useChatFileHandlers,
  useChatPreflight,
  useConversationMutations,
} from "./services/use-chat-helpers";
import {
  chatStore,
  useActiveConversationId,
  useChatStore,
  useCommandPaletteOpen,
  useConversationDraft,
  useConversationMessages,
  useConversationStream,
  useSplitPaneDrawer,
} from "./store/chat-store";
import {
  errorMessage,
  buildModelOptions,
  parseModelOptionValue,
  type AppearancePreference,
  type ConversationSummary,
  type InputSensitivity,
  type NavDestination,
  type PastedImageItem,
  type SettingsTabId,
} from "./types/app";

function App() {
  const [destination, setDestination] = useState<NavDestination>("chats");
  const destinationRef = useRef<NavDestination>(destination);
  destinationRef.current = destination;
  const [projectPageId, setProjectPageId] = useState<string | null>(null);
  // Counts the times it was asked for, so it works again after "Show fewer".
  const [projectPageAllChats, setProjectPageAllChats] = useState(0);
  const [openOfflineExampleToken, setOpenOfflineExampleToken] = useState(0);
  const [focusScheduleId, setFocusScheduleId] = useState<string | null>(null);
  useEffect(
    () =>
      window.teyrin?.schedule?.onOpen?.(({ scheduleId }) => {
        setFocusScheduleId(scheduleId);
        setDestination("automations");
      }),
    [],
  );

  const [settingsTab, setSettingsTab] = useState<SettingsTabId>("models");
  const updateReady = useUpdateReady();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [themePreference, setThemePreference] =
    useState<AppearancePreference>("system");
  const [conversations, setConversations] = useState<
    readonly ConversationSummary[]
  >([]);
  const [conversationLoadFailed, setConversationLoadFailed] = useState(false);
  const [projectLoadFailed, setProjectLoadFailed] = useState(false);
  const [customTitles, setCustomTitles] = useState<Record<string, string>>({});
  const [providerState, setProviderState] =
    useState<FounderProviderStateView | null>(null);
  const [localClis, setLocalClis] = useState<readonly LocalCliDetectionView[]>(
    [],
  );
  const [selectedModelValue, setSelectedModelValueState] = useState(() => {
    try {
      const saved = window.localStorage.getItem("teyrin:selectedModel");
      return saved && saved.trim() ? saved : "auto";
    } catch {
      return "auto";
    }
  });
  const setSelectedModelValue = useCallback((next: string) => {
    setSelectedModelValueState(next);
    try {
      window.localStorage.setItem("teyrin:selectedModel", next);
    } catch {
      // Ignore storage errors in sandboxed/private contexts.
    }
  }, []);

  const [sensitivity, setSensitivity] = useState<InputSensitivity>("auto");
  const [chatMode, setChatMode] = useState<ChatModePreference>("auto");
  const [compareModalOpen, setCompareModalOpen] = useState(false);
  const [onboardingState, setOnboardingState] =
    useState<OnboardingStateView | null>(null);
  const [skills, setSkills] = useState<readonly SkillStudioRecordView[]>([]);
  const [defaultRoutingPreset, setDefaultRoutingPreset] = useState<
    string | undefined
  >(undefined);
  const [proactiveUnreadCount, setProactiveUnreadCount] = useState(0);
  const [workforcePolicy, setWorkforcePolicy] =
    useState<WorkforcePolicyView | null>(null);
  const [backgroundGoalCount, setBackgroundGoalCount] = useState(0);
  const [goalChangeTick, setGoalChangeTick] = useState(0);
  const [projectCatalogue, setProjectCatalogue] =
    useState<ProjectCatalogueView | null>(null);
  const [files, setFiles] = useState<readonly WorkspaceFileSummaryView[]>([]);
  const [artifacts, setArtifacts] = useState<readonly DesktopArtifactView[]>(
    [],
  );
  const [decisions, setDecisions] = useState<
    readonly ProjectDecisionRecordView[]
  >([]);
  const [pastedImages, setPastedImages] = useState<readonly PastedImageItem[]>(
    [],
  );
  const [excludedFileIds, setExcludedFileIds] = useState<readonly string[]>([]);
  const [excludeMemory, setExcludeMemory] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [isCompactViewport, setIsCompactViewport] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth <= 1040 : false,
  );
  const autoCollapsedForDrawerRef = useRef(false);
  const sidebarCollapsedRef = useRef(false);
  sidebarCollapsedRef.current = sidebarCollapsed;

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mql = window.matchMedia("(max-width: 1040px)");
    const sync = () => setIsCompactViewport(mql.matches);
    sync();
    mql.addEventListener("change", sync);
    return () => mql.removeEventListener("change", sync);
  }, []);

  const handleChatModeChange = useCallback((nextMode: ChatModePreference) => {
    setChatMode(nextMode);
  }, []);

  const autoContinueCountsRef = useRef(new Map<string, number>());
  const pendingAutoContinueRef = useRef(
    new Map<string, { timerId?: number }>(),
  );
  const clearPendingAutoContinue = useCallback((conversationId: string) => {
    const entry = pendingAutoContinueRef.current.get(conversationId);
    if (entry?.timerId !== undefined) {
      window.clearTimeout(entry.timerId);
    }
    pendingAutoContinueRef.current.delete(conversationId);
  }, []);

  const {
    exitPrivateMode,
    handleBringPreviousRegularDraft,
    handleClearAndExitIncognito,
    incognitoLocalOnly,
    lockVaultNow,
    openVaultChat,
    previousRegularDraft,
    privacyMode,
    privacyModeRef,
    setIncognitoLocalOnly,
    startIncognitoChat,
    startNewVaultChat,
    vaultChatTitle,
  } = usePrivacyController({
    clearPendingAutoContinue,
    destination,
    setDestination,
    setStatusMessage,
  });

  const activeConversationId = useActiveConversationId();
  const messages = useConversationMessages(activeConversationId);
  const activeStream = useConversationStream(activeConversationId);
  const draftKey = computeDraftKey(privacyMode, activeConversationId);
  const composerValue = useConversationDraft(draftKey);
  const drawer = useSplitPaneDrawer();
  const commandPaletteOpen = useCommandPaletteOpen();
  const allPendingApprovals = useChatStore((s) => s.pendingApprovals);
  const streamsMap = useChatStore((s) => s.streamsByConversationId);

  const {
    agentsSidebarOpen,
    handleCloseAgentsSidebar,
    handleToggleAgentsSidebar,
    setAgentsSidebarOpen,
  } = useAgentsSidebarSync({
    activeConversationId,
    activeStream,
    autoCollapsedForDrawerRef,
    destination,
    drawerKind: drawer.kind,
    isCompactViewport,
    messages,
    setSidebarCollapsed,
    sidebarCollapsedRef,
  });

  const activeOrchestration = useMemo(
    () =>
      activeStream?.orchestration ??
      [...messages].reverse().find((msg) => msg.streaming && msg.orchestration)
        ?.orchestration,
    [activeStream?.orchestration, messages],
  );

  const backgroundRunsCount = useMemo(() => {
    const otherStreamCount = Object.keys(streamsMap).filter(
      (id) => id !== activeConversationId,
    ).length;
    return Math.max(otherStreamCount, backgroundGoalCount);
  }, [activeConversationId, backgroundGoalCount, streamsMap]);

  const streamingConversationIds = useMemo(
    () => new Set(Object.keys(streamsMap)),
    [streamsMap],
  );

  const currentApprovals = useMemo(
    () =>
      allPendingApprovals.filter(
        (item) =>
          !item.conversationId || item.conversationId === activeConversationId,
      ),
    [allPendingApprovals, activeConversationId],
  );

  const otherChatApprovals = useMemo(
    () =>
      allPendingApprovals.filter(
        (item) =>
          Boolean(item.conversationId) &&
          item.conversationId !== activeConversationId,
      ),
    [allPendingApprovals, activeConversationId],
  );

  useEffect(() => {
    let active = true;
    const loadRoutes = window.teyrin?.routes?.get;
    if (!loadRoutes) return;
    void loadRoutes()
      .then((routes) => {
        if (!active || !routes) return;
        const preset =
          routes.routingPreset ??
          (routes.autoRoutingMode === "lowest_cost"
            ? "economy"
            : routes.autoRoutingMode === "best_quality"
              ? "maximum_quality"
              : "balanced");
        setDefaultRoutingPreset(preset);
      })
      .catch(() => {
        // Keep balanced fallback if routes cannot be loaded yet.
      });
    return () => {
      active = false;
    };
  }, [providerState]);

  const modelOptions = useMemo(
    () => buildModelOptions(providerState, localClis, defaultRoutingPreset),
    [providerState, localClis, defaultRoutingPreset],
  );

  const activeProject = useMemo(
    () =>
      projectCatalogue?.projects.find(
        (p) => p.id === projectCatalogue.selectedProjectId,
      ),
    [projectCatalogue],
  );

  const selectedProjectId = projectCatalogue?.selectedProjectId;
  const [attachedFolders, setAttachedFolders] = useState<
    Record<string, string | null>
  >({});
  const folderKey = activeConversationId ?? EMPTY_DRAFT_KEY;
  const savedFolder = conversations.find(
    (entry) => entry.id === activeConversationId,
  )?.codeWorkspaceId;
  const scopedFolder = Object.hasOwn(attachedFolders, folderKey)
    ? attachedFolders[folderKey]
    : selectedProjectId
      ? savedFolder
      : (savedFolder ?? null);
  const codePane = useActiveCodePane(
    selectedProjectId,
    destination === "chats" ? scopedFolder : undefined,
    destination !== "code",
  );
  const hasProjectFolder = Boolean(
    codePane.activeWorkspace &&
    codePane.activeWorkspace.projectId === selectedProjectId &&
    scopedFolder !== null,
  );
  const suggestedChatMode: ChatMode =
    chatMode === "auto"
      ? resolveAutoChatMode(composerValue, hasProjectFolder)
      : chatMode;

  const {
    refreshConversations,
    refreshDecisions,
    refreshFiles,
    refreshProjects,
    refreshSkills,
    selectChatProject,
  } = useWorkspaceBootstrap({
    activeConversationId,
    destination,
    exitPrivateMode,
    goalChangeTick,
    privacyModeRef,
    projectCatalogue,
    selectedProjectId,
    setArtifacts,
    setBackgroundGoalCount,
    setConversationLoadFailed,
    setConversations,
    setDecisions,
    setExcludedFileIds,
    setFiles,
    setGoalChangeTick,
    setLocalClis,
    setOnboardingState,
    setPastedImages,
    setProactiveUnreadCount,
    setProjectCatalogue,
    setProjectLoadFailed,
    setProviderState,
    setSkills,
    setThemePreference,
    setWorkforcePolicy,
    themePreference,
  });

  const chatAttachedFiles = useMemo(
    () =>
      activeConversationId
        ? files.filter(
            (file) =>
              file.status === "ready" &&
              file.destination === "chat_only" &&
              file.conversationId === activeConversationId,
          )
        : [],
    [activeConversationId, files],
  );

  const effectivePreflight = useChatPreflight({
    activeConversationId,
    composerValue,
    modelOptions,
    selectedModelValue,
    sensitivity,
    filesCount: files.length,
    chatAttachedFiles,
    pastedImages,
    excludedFileIds,
    excludeMemory,
    incognitoLocalOnly,
    privacyMode,
  });

  const { closeDrawer: handleCloseDrawer, resetManualClose } =
    useAutoOpenCodeSplitPane({
      activeStreamRunId: activeStream?.runId,
      activeWorkspaceName: hasProjectFolder
        ? codePane.activeWorkspace?.name
        : undefined,
      changeSequence: codePane.changeSequence,
      destination,
      drawerKind: drawer.kind,
    });

  const {
    handleApprovePlan,
    handleAskAboutWorkspace,
    handleBranchFromMessage,
    handleOpenBriefingInChat,
    handleOpenProactiveActionInChat,
    handleRunSkillInChat,
    handleSend,
    handleSlashAction,
    openConversation,
    startNewChat,
    startScopedChat,
    steeredRunRef,
  } = useChatSessionController({
    activeConversationId,
    activeProjectId: activeProject?.id,
    activeStream,
    activeWorkspaceName: codePane.activeWorkspace?.name,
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
  });

  const skillSlashCommands = useMemo(
    () =>
      skills.map((skill) => ({
        cmd: skill.slashCommand,
        hint: `${skill.title} — ${skill.description}`.slice(0, 80),
      })),
    [skills],
  );

  const handleOpenConnections = useCallback(() => {
    setSettingsTab("connections");
    setDestination("settings");
  }, []);

  const handleOpenModelsSettings = useCallback(() => {
    setSettingsTab("models");
    setDestination("settings");
  }, []);
  // Brings first-time setup back for someone who chose to look around first.
  const handleConnectAi = useCallback(() => {
    const load = window.teyrin?.onboarding?.refresh;
    if (!load) {
      handleOpenModelsSettings();
      return;
    }
    void load()
      .then((state) => setOnboardingState({ ...state, shouldPrompt: true }))
      .catch(handleOpenModelsSettings);
  }, [handleOpenModelsSettings]);

  const {
    actionNotice,
    handleDecideApproval,
    handleEnableConfidentialAndRetry,
    handleGoalControlUpdated,
    handleMoveChatToPrivate,
    handleMoveChatToProject,
    handleOpenArtifact,
    handleOpenDesktopArtifact,
    handleOpenPaletteFile,
    handleReconciliationResolved,
    handleUpdateDecision,
    setActionNotice,
  } = useWorkspaceChatActions({
    activeConversationId,
    handleOpenModelsSettings,
    handleSend,
    projectCatalogue,
    refreshConversations,
    refreshDecisions,
    refreshFiles,
    selectChatProject,
    selectedModelValue,
    selectedProjectId,
    setConversations,
    setDestination,
    setProjectCatalogue,
    setSettingsTab,
    setStatusMessage,
  });

  const {
    handleRenameConversation,
    handleDeleteConversation,
    handleDeleteConversations,
  } = useConversationMutations({
    customTitles,
    refreshConversations,
    setConversations,
    setCustomTitles,
    setStatusMessage,
  });

  const activeProjects = useMemo(
    () =>
      projectCatalogue?.projects
        .filter((p) => p.status === "active")
        .map((p) => ({
          id: p.id,
          name: p.name,
          ...(p.parentProjectId ? { parentProjectId: p.parentProjectId } : {}),
        })) ?? [],
    [projectCatalogue],
  );

  const activeConversationSummary = useMemo(
    () =>
      activeConversationId
        ? conversations.find((c) => c.id === activeConversationId)
        : undefined,
    [activeConversationId, conversations],
  );

  const activeChatProjectId = useMemo(() => {
    if (activeConversationSummary && "projectId" in activeConversationSummary) {
      const raw = (
        activeConversationSummary as { readonly projectId?: string | null }
      ).projectId;
      return typeof raw === "string" && raw.trim() ? raw : null;
    }
    return activeProject?.id ?? null;
  }, [activeConversationSummary, activeProject?.id]);

  const activeChatProjectName = useMemo(() => {
    if (!activeChatProjectId) return undefined;
    return (
      projectCatalogue?.projects.find((p) => p.id === activeChatProjectId)
        ?.name ?? activeProject?.name
    );
  }, [activeChatProjectId, activeProject?.name, projectCatalogue?.projects]);

  const {
    handleAttachFile,
    handleDropFiles,
    handlePasteImages,
    handleRemoveFile,
    handleArtifactAction,
  } = useChatFileHandlers({
    activeConversationId,
    refreshFiles,
    refreshConversations,
    setPastedImages,
    setStatusMessage,
  });

  const cycleTheme = useCallback(() => {
    const next: AppearancePreference =
      themePreference === "system"
        ? "light"
        : themePreference === "light"
          ? "dark"
          : "system";
    setThemePreference(next);
    void window.teyrin?.appearance?.set(next).catch(() => undefined);
  }, [themePreference]);

  const setTheme = useCallback((next: AppearancePreference) => {
    setThemePreference(next);
    void window.teyrin?.appearance?.set(next).catch(() => undefined);
  }, []);

  const activeConversationTitle = useMemo(() => {
    if (privacyMode === "incognito") return "Incognito chat";
    if (privacyMode === "vault") return vaultChatTitle ?? "Private chat";
    if (!activeConversationId) return "New chat";
    if (customTitles[activeConversationId]) {
      return customTitles[activeConversationId];
    }
    return (
      conversations.find((c) => c.id === activeConversationId)?.title ??
      "New chat"
    );
  }, [
    activeConversationId,
    conversations,
    customTitles,
    privacyMode,
    vaultChatTitle,
  ]);

  const openProjectPage = useCallback(
    async (projectId: string, options?: { readonly allChats?: boolean }) => {
      try {
        setStatusMessage(null);
        await selectChatProject(projectId);
        setProjectPageAllChats((asked) => (options?.allChats ? asked + 1 : 0));
        setProjectPageId(projectId);
        setDestination("projects");
      } catch (error) {
        setStatusMessage(errorMessage(error, "That project could not open."));
      }
    },
    [selectChatProject, setStatusMessage],
  );

  // What a chat last said is not about the page opened after it.
  useEffect(() => {
    if (destination !== "chats") setStatusMessage(null);
  }, [destination, setStatusMessage]);

  const paletteEntries = useMemo(
    () =>
      buildPaletteEntries({
        conversations,
        customTitles,
        projectCatalogue,
        modelOptions,
        files,
        artifacts,
        sidebarCollapsed,
        onNewChat: startNewChat,
        onCycleTheme: cycleTheme,
        onToggleSidebar: () => setSidebarCollapsed((v) => !v),
        onNavigate: (next) => {
          setProjectPageId(null);
          setDestination(next);
        },
        onOpenSettingsTab: (tab) => {
          setSettingsTab(tab);
          setDestination("settings");
        },
        onOpenConversation: (id) => void openConversation(id),
        onOpenFile: handleOpenPaletteFile,
        onOpenArtifact: handleOpenDesktopArtifact,
        onSelectProject: (projectId) => void openProjectPage(projectId),
        onSelectModel: (val) => {
          setSelectedModelValue(val);
          setDestination("chats");
        },
      }),
    [
      artifacts,
      conversations,
      customTitles,
      cycleTheme,
      files,
      handleOpenDesktopArtifact,
      handleOpenPaletteFile,
      modelOptions,
      openConversation,
      openProjectPage,
      projectCatalogue,
      setSelectedModelValue,
      sidebarCollapsed,
      startNewChat,
    ],
  );

  return (
    <div
      className="app-shell"
      data-sidebar-collapsed={sidebarCollapsed ? "true" : "false"}
    >
      <Sidebar
        activeConversationId={activeConversationId}
        activeDestination={destination}
        activeProjectId={activeProject?.id ?? null}
        openProjectId={destination === "projects" ? projectPageId : null}
        onOpenProject={(projectId, options) =>
          void openProjectPage(projectId, options)
        }
        collapsed={sidebarCollapsed}
        conversations={conversations}
        conversationLoadFailed={conversationLoadFailed}
        onRetryConversationLoad={() => void refreshConversations()}
        customTitles={customTitles}
        onCycleTheme={cycleTheme}
        onDeleteConversation={(id) => void handleDeleteConversation(id)}
        onDeleteConversations={handleDeleteConversations}
        onMoveChatToPrivate={handleMoveChatToPrivate}
        onMoveChatToProject={handleMoveChatToProject}
        onNewChat={startNewChat}
        onNewProjectChat={(projectId) => void startScopedChat(projectId)}
        onOpenCommandPalette={() => chatStore.setCommandPaletteOpen(true)}
        onOpenQuickCaptureSettings={() => {
          setSettingsTab("appearance");
          setDestination("settings");
        }}
        onRenameConversation={(id, title) =>
          void handleRenameConversation(id, title)
        }
        onOpenUpdate={() => {
          setSettingsTab("about");
          setDestination("settings");
        }}
        onOpenPlans={() => {
          setSettingsTab("plans");
          setDestination("settings");
        }}
        updateReady={updateReady}
        onSelectConversation={(id) => void openConversation(id)}
        onSelectDestination={(next) => {
          setProjectPageId(null);
          setDestination(next);
        }}
        onToggleCollapse={() => {
          autoCollapsedForDrawerRef.current = false;
          setSidebarCollapsed((prev) => !prev);
        }}
        pendingApprovalCount={allPendingApprovals.length}
        proactiveUnreadCount={proactiveUnreadCount}
        projects={activeProjects}
        streamingConversationIds={streamingConversationIds}
        themePreference={themePreference}
      />

      <MainWorkspaceContent
        activeChatProjectId={activeChatProjectId}
        activeChatProjectName={activeChatProjectName}
        activeConversationId={activeConversationId}
        activeConversationTitle={activeConversationTitle}
        activeOrchestration={activeOrchestration}
        activeProject={activeProject}
        activeProjects={activeProjects}
        activeStream={activeStream}
        agentsSidebarOpen={agentsSidebarOpen}
        allPendingApprovals={allPendingApprovals}
        artifacts={artifacts}
        backgroundRunsCount={backgroundRunsCount}
        chatAttachedFiles={chatAttachedFiles}
        chatMode={chatMode}
        clearPendingAutoContinue={clearPendingAutoContinue}
        codePane={codePane}
        composerValue={composerValue}
        conversations={conversations}
        currentApprovals={currentApprovals}
        customTitles={customTitles}
        decisions={decisions}
        destination={destination}
        draftKey={draftKey}
        drawer={drawer}
        effectivePreflight={effectivePreflight}
        excludeMemory={excludeMemory}
        excludedFileIds={excludedFileIds}
        files={files}
        focusScheduleId={focusScheduleId}
        folderKey={folderKey}
        handleApprovePlan={handleApprovePlan}
        handleArtifactAction={handleArtifactAction}
        handleAskAboutWorkspace={handleAskAboutWorkspace}
        handleAttachFile={handleAttachFile}
        handleBranchFromMessage={handleBranchFromMessage}
        handleBringPreviousRegularDraft={handleBringPreviousRegularDraft}
        handleChatModeChange={handleChatModeChange}
        handleClearAndExitIncognito={handleClearAndExitIncognito}
        handleCloseAgentsSidebar={handleCloseAgentsSidebar}
        handleCloseDrawer={handleCloseDrawer}
        handleDecideApproval={handleDecideApproval}
        handleDropFiles={handleDropFiles}
        handleEnableConfidentialAndRetry={handleEnableConfidentialAndRetry}
        handleGoalControlUpdated={handleGoalControlUpdated}
        handleMoveChatToPrivate={handleMoveChatToPrivate}
        handleMoveChatToProject={handleMoveChatToProject}
        handleOpenArtifact={handleOpenArtifact}
        handleOpenBriefingInChat={handleOpenBriefingInChat}
        handleOpenConnections={handleOpenConnections}
        handleOpenDesktopArtifact={handleOpenDesktopArtifact}
        handleConnectAi={handleConnectAi}
        handleOpenModelsSettings={handleOpenModelsSettings}
        handleOpenProactiveActionInChat={handleOpenProactiveActionInChat}
        handlePasteImages={handlePasteImages}
        handleReconciliationResolved={handleReconciliationResolved}
        handleRemoveFile={handleRemoveFile}
        handleRunSkillInChat={handleRunSkillInChat}
        handleSend={handleSend}
        handleSlashAction={handleSlashAction}
        handleToggleAgentsSidebar={handleToggleAgentsSidebar}
        handleUpdateDecision={handleUpdateDecision}
        incognitoLocalOnly={incognitoLocalOnly}
        localClis={localClis}
        lockVaultNow={lockVaultNow}
        messages={messages}
        modelOptions={modelOptions}
        openConversation={openConversation}
        openOfflineExampleToken={openOfflineExampleToken}
        openProjectPage={openProjectPage}
        projectPageAllChats={projectPageAllChats}
        projectPageId={projectPageId}
        setProjectPageId={setProjectPageId}
        selectChatProject={selectChatProject}
        openVaultChat={openVaultChat}
        otherChatApprovals={otherChatApprovals}
        pastedImages={pastedImages}
        previousRegularDraft={previousRegularDraft}
        privacyMode={privacyMode}
        projectCatalogue={projectCatalogue}
        projectLoadFailed={projectLoadFailed}
        providerState={providerState}
        refreshDecisions={refreshDecisions}
        refreshFiles={refreshFiles}
        refreshProjects={refreshProjects}
        refreshSkills={refreshSkills}
        selectedModelValue={selectedModelValue}
        selectedProjectId={selectedProjectId}
        sensitivity={sensitivity}
        setAttachedFolders={setAttachedFolders}
        setCompareModalOpen={setCompareModalOpen}
        setDestination={setDestination}
        setExcludeMemory={setExcludeMemory}
        setExcludedFileIds={setExcludedFileIds}
        setIncognitoLocalOnly={setIncognitoLocalOnly}
        setLocalClis={setLocalClis}
        setPastedImages={setPastedImages}
        setProjectCatalogue={setProjectCatalogue}
        setProviderState={setProviderState}
        setSelectedModelValue={setSelectedModelValue}
        setSensitivity={setSensitivity}
        setSettingsTab={setSettingsTab}
        setStatusMessage={setStatusMessage}
        setTheme={setTheme}
        settingsTab={settingsTab}
        skillSlashCommands={skillSlashCommands}
        skills={skills}
        startIncognitoChat={startIncognitoChat}
        startNewVaultChat={startNewVaultChat}
        startScopedChat={startScopedChat}
        statusMessage={statusMessage}
        steeredRunRef={steeredRunRef}
        suggestedChatMode={suggestedChatMode}
        themePreference={themePreference}
        workforcePolicy={workforcePolicy}
      />

      {actionNotice && (
        <div
          aria-live="polite"
          className={`app-action-notice app-action-notice--${actionNotice.tone}`}
          data-testid="app-action-notice"
          role="status"
        >
          <span className="app-action-notice__message">
            {actionNotice.message}
          </span>
          <div className="app-action-notice__actions">
            {actionNotice.actionLabel && actionNotice.onAction && (
              <button
                className="secondary-button app-action-notice__cta"
                onClick={actionNotice.onAction}
                type="button"
              >
                {actionNotice.actionLabel}
              </button>
            )}
            <button
              aria-label="Dismiss notice"
              className="icon-button icon-button--sm"
              onClick={() => setActionNotice(null)}
              title="Dismiss"
              type="button"
            >
              <Icon name="close" />
            </button>
          </div>
        </div>
      )}

      <ModelCompareModal
        initialModelA={
          selectedModelValue !== "auto" ? selectedModelValue : undefined
        }
        initialPrompt={composerValue}
        modelOptions={modelOptions}
        onClose={() => setCompareModalOpen(false)}
        onOpenArtifact={(artifact) => {
          setCompareModalOpen(false);
          handleOpenArtifact(artifact);
        }}
        onOpenLink={openSafeExternalUrl}
        onRecordPreference={async (event) => {
          const parsed = parseModelOptionValue(event.winnerModelValue);
          const winningReply =
            event.winner === "a" ? event.replyA : event.replyB;
          await window.teyrin?.models
            ?.recordComparison?.({
              ...(winningReply.costUsd !== undefined
                ? { costUsd: winningReply.costUsd }
                : {}),
              ...(winningReply.latencyMs !== undefined
                ? { latencyMs: winningReply.latencyMs }
                : {}),
              ...(parsed.modelId ? { modelId: parsed.modelId } : {}),
              ...(winningReply.modelLabel
                ? { modelLabel: winningReply.modelLabel }
                : {}),
              providerId: parsed.routeId,
              taskKind: "comparison",
              winnerModelValue: event.winnerModelValue,
            })
            .catch(() => undefined);
        }}
        open={compareModalOpen}
        sensitivity={sensitivity}
      />

      <CommandPalette
        entries={paletteEntries}
        onClose={() => chatStore.setCommandPaletteOpen(false)}
        open={commandPaletteOpen}
      />

      {onboardingState?.shouldPrompt && (
        <FirstLaunchOnboarding
          initialState={onboardingState}
          onCompleted={async () => {
            setOnboardingState(null);
            await Promise.all([
              window.teyrin?.provider
                ?.getState()
                .then(setProviderState)
                .catch(() => undefined),
              window.teyrin?.models
                ?.listLocalClis?.(true)
                .then(setLocalClis)
                .catch(() => undefined),
            ]);
          }}
          onDismissed={() => setOnboardingState(null)}
          onTryExample={() => {
            setOnboardingState(null);
            setDestination("chats");
            setOpenOfflineExampleToken((n) => n + 1);
          }}
          onUseApiKey={() => {
            setOnboardingState(null);
            setSettingsTab("models");
            setDestination("settings");
          }}
          onViewPlans={() => {
            setOnboardingState(null);
            setSettingsTab("plans");
            setDestination("settings");
          }}
        />
      )}
    </div>
  );
}

const isQuickCaptureView =
  new URLSearchParams(window.location.search).get("view") === "quick-capture";

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      {isQuickCaptureView ? <QuickCaptureRoot /> : <App />}
    </StrictMode>,
  );
}
