import type { Dispatch, MutableRefObject, SetStateAction } from "react";

import { Icon } from "../components";
import {
  resolveActiveDisplayCurrency,
  useRegionalPreferences,
} from "../utils/regional";
import { AutomationsView } from "./AutomationsView";
import { ChatView } from "./ChatView";
import { CodeView } from "./CodeView";
import type { ChatMode, ChatModePreference } from "./Composer";
import { MissionControlView } from "./MissionControlView";
import { PrivateVaultPanel } from "./PrivateVaultPanel";
import { ProjectsView } from "./ProjectsView";
import { SettingsView } from "./SettingsView";
import { SkillsStudioView } from "./SkillsStudioView";
import type { InteractiveArtifactPayload } from "../markdown/artifact-extract";
import {
  isOrchestrationPrerequisiteBlocked,
  steerConversationStream,
  steerOrchestrationTeam,
  stopConversationStream,
} from "../services/chat-bridge";
import {
  openSafeExternalUrl,
  type useChatPreflight,
} from "../services/use-chat-helpers";
import type { useActiveCodePane } from "../services/use-active-code-pane";
import {
  chatStore,
  type ActiveConversationStream,
  type OrchestrationSummaryViewV1,
  type PendingApprovalItem,
  type RichArtifactRef,
  type RichChatMessage,
  type SplitPaneDrawerState,
} from "../store/chat-store";
import {
  errorMessage,
  type AppearancePreference,
  type ChatPrivacyMode,
  type ConversationSummary,
  type InputSensitivity,
  type ModelOption,
  type NavDestination,
  type PastedImageItem,
  type SettingsTabId,
} from "../types/app";

export interface MainWorkspaceContentProps {
  readonly activeChatProjectId: string | null;
  readonly activeChatProjectName: string | undefined;
  readonly activeConversationId: string | null;
  readonly activeConversationTitle: string;
  readonly activeOrchestration: OrchestrationSummaryViewV1 | undefined;
  readonly activeProject: ProjectCatalogueView["projects"][number] | undefined;
  readonly activeProjects: readonly {
    readonly id: string;
    readonly name: string;
    readonly parentProjectId?: string;
  }[];
  readonly activeStream: ActiveConversationStream | undefined;
  readonly agentsSidebarOpen: boolean;
  readonly allPendingApprovals: readonly PendingApprovalItem[];
  readonly artifacts: readonly DesktopArtifactView[];
  readonly backgroundRunsCount: number;
  readonly chatAttachedFiles: readonly WorkspaceFileSummaryView[];
  readonly chatMode: ChatModePreference;
  readonly clearPendingAutoContinue: (id: string) => void;
  readonly codePane: ReturnType<typeof useActiveCodePane>;
  readonly composerValue: string;
  readonly conversations: readonly ConversationSummary[];
  readonly currentApprovals: readonly PendingApprovalItem[];
  readonly customTitles: Record<string, string>;
  readonly decisions: readonly ProjectDecisionRecordView[];
  readonly destination: NavDestination;
  readonly draftKey: string;
  readonly drawer: SplitPaneDrawerState;
  readonly effectivePreflight: ReturnType<typeof useChatPreflight>;
  readonly excludeMemory: boolean;
  readonly excludedFileIds: readonly string[];
  readonly files: readonly WorkspaceFileSummaryView[];
  readonly focusScheduleId: string | null;
  readonly folderKey: string;
  readonly handleApprovePlan: (summary: string) => void;
  readonly handleArtifactAction: (
    action: "open" | "save",
    artifact: RichArtifactRef,
  ) => Promise<void>;
  readonly handleAskAboutWorkspace: (
    prompt: string,
    workspaceName?: string,
    mode?: ChatMode,
    workspaceId?: string,
  ) => void;
  readonly handleAttachFile: () => Promise<void>;
  readonly handleBranchFromMessage: (messageId: string) => Promise<void>;
  readonly handleBringPreviousRegularDraft: (draftKey: string) => void;
  readonly handleChatModeChange: (nextMode: ChatModePreference) => void;
  readonly handleClearAndExitIncognito: () => void;
  readonly handleCloseAgentsSidebar: () => void;
  readonly handleCloseDrawer: () => void;
  readonly handleDecideApproval: (
    approval: PendingApprovalItem,
    decision: ApprovalDecisionKindView,
    commandPattern?: string,
  ) => Promise<void>;
  readonly handleDropFiles: (dropped: readonly File[]) => Promise<void>;
  readonly handleEnableConfidentialAndRetry: (
    retryRunId?: string,
    previousPrompt?: string,
    blockedProfileId?: string,
    overrideChatMode?: ChatMode,
  ) => Promise<void>;
  readonly handleGoalControlUpdated: (
    messageId: string,
    nextOrchestration: OrchestrationSummaryViewV1,
    previousOrchestration: OrchestrationSummaryViewV1,
  ) => void;
  readonly handleMoveChatToPrivate: (conversationId: string) => Promise<void>;
  readonly handleMoveChatToProject: (
    conversationId: string,
    projectId: string | null,
  ) => Promise<void>;
  readonly handleOpenArtifact: (artifact: InteractiveArtifactPayload) => void;
  readonly handleOpenBriefingInChat: (
    scheduleName: string,
    log: ScheduleRunLogView,
  ) => void;
  readonly handleOpenConnections: () => void;
  readonly handleOpenDesktopArtifact: (artifact: DesktopArtifactView) => void;
  readonly handleConnectAi: () => void;
  readonly handleOpenModelsSettings: () => void;
  readonly handleOpenProactiveActionInChat: (payload: {
    readonly item: { readonly title: string };
    readonly label: string;
    readonly prompt: string;
  }) => void;
  readonly handlePasteImages: (files: readonly File[]) => void;
  readonly handleReconciliationResolved: (
    messageId: string,
    workPackageId: string,
    resolution: "committed" | "failed",
  ) => void;
  readonly handleRemoveFile: (id: string) => Promise<void>;
  readonly handleRunSkillInChat: (payload: {
    readonly mode?: ChatMode;
    readonly prompt: string;
    readonly skill: { readonly title: string };
  }) => void;
  readonly handleSend: (
    overridePrompt?: string,
    retryRunId?: string,
    forceNewConversation?: boolean,
    overrideChatMode?: ChatMode,
    workspaceOverride?: string,
    replacesMessageId?: string,
  ) => Promise<void>;
  readonly handleSlashAction: (command: string) => void;
  readonly handleToggleAgentsSidebar: () => void;
  readonly handleUpdateDecision: (input: {
    readonly id: string;
    readonly projectId: string;
    readonly status: "active" | "superseded";
    readonly title: string;
    readonly decision: string;
    readonly rationale: string;
  }) => Promise<void>;
  readonly incognitoLocalOnly: boolean;
  readonly localClis: readonly LocalCliDetectionView[];
  readonly lockVaultNow: () => Promise<void>;
  readonly messages: readonly RichChatMessage[];
  readonly modelOptions: readonly ModelOption[];
  readonly openProjectPage: (projectId: string) => Promise<void>;
  /** Above zero when that page was opened to see every chat in the project. */
  readonly projectPageAllChats: number;
  /** The project whose own page is showing under Projects. */
  readonly projectPageId: string | null;
  readonly selectChatProject: (projectId: string | null) => Promise<void>;
  readonly setProjectPageId: Dispatch<SetStateAction<string | null>>;
  readonly openConversation: (conversationId: string) => Promise<void>;
  readonly openOfflineExampleToken?: number;
  readonly openVaultChat: (vaultConversationId: string) => Promise<void>;
  readonly otherChatApprovals: readonly PendingApprovalItem[];
  readonly pastedImages: readonly PastedImageItem[];
  readonly previousRegularDraft: string;
  readonly privacyMode: ChatPrivacyMode;
  readonly projectCatalogue: ProjectCatalogueView | null;
  readonly projectLoadFailed: boolean;
  readonly providerState: FounderProviderStateView | null;
  readonly refreshDecisions: (projectId?: string) => Promise<void>;
  readonly refreshFiles: () => Promise<void>;
  readonly refreshProjects: () => Promise<void>;
  readonly refreshSkills: () => Promise<readonly SkillStudioRecordView[]>;
  readonly selectedModelValue: string;
  readonly selectedProjectId: string | undefined;
  readonly sensitivity: InputSensitivity;
  readonly setAttachedFolders: Dispatch<
    SetStateAction<Record<string, string | null>>
  >;
  readonly setCompareModalOpen: Dispatch<SetStateAction<boolean>>;
  readonly setDestination: Dispatch<SetStateAction<NavDestination>>;
  readonly setExcludeMemory: Dispatch<SetStateAction<boolean>>;
  readonly setExcludedFileIds: Dispatch<SetStateAction<readonly string[]>>;
  readonly setIncognitoLocalOnly: Dispatch<SetStateAction<boolean>>;
  readonly setLocalClis: Dispatch<
    SetStateAction<readonly LocalCliDetectionView[]>
  >;
  readonly setPastedImages: Dispatch<
    SetStateAction<readonly PastedImageItem[]>
  >;
  readonly setProjectCatalogue: Dispatch<
    SetStateAction<ProjectCatalogueView | null>
  >;
  readonly setProviderState: Dispatch<
    SetStateAction<FounderProviderStateView | null>
  >;
  readonly setSelectedModelValue: (next: string) => void;
  readonly setSensitivity: Dispatch<SetStateAction<InputSensitivity>>;
  readonly setSettingsTab: Dispatch<SetStateAction<SettingsTabId>>;
  readonly setStatusMessage: Dispatch<SetStateAction<string | null>>;
  readonly setTheme: (next: AppearancePreference) => void;
  readonly focusConnectionRequest?: {
    readonly connectionId: string;
    readonly nonce: number;
  } | null;
  readonly settingsTab: SettingsTabId;
  readonly skillSlashCommands: readonly {
    readonly cmd: string;
    readonly hint: string;
  }[];
  readonly skills: readonly SkillStudioRecordView[];
  readonly startIncognitoChat: () => void;
  readonly startNewVaultChat: () => void;
  readonly startScopedChat: (
    projectId: string | null,
    keepDraft?: boolean,
  ) => Promise<void>;
  readonly statusMessage: string | null;
  readonly steeredRunRef: MutableRefObject<{
    readonly conversationId: string;
    readonly runId: string;
    stopped: boolean;
  } | null>;
  readonly suggestedChatMode: ChatMode;
  readonly themePreference: AppearancePreference;
  readonly workforcePolicy: WorkforcePolicyView | null;
}

/**
 * Renders the active desktop workspace route inside `<main className="app-main">`.
 */
export function MainWorkspaceContent(props: MainWorkspaceContentProps) {
  const {
    activeChatProjectId,
    activeChatProjectName,
    activeConversationId,
    activeConversationTitle,
    activeOrchestration,
    activeProject,
    activeProjects,
    activeStream,
    agentsSidebarOpen,
    allPendingApprovals,
    artifacts,
    backgroundRunsCount,
    chatAttachedFiles,
    chatMode,
    clearPendingAutoContinue,
    codePane,
    composerValue,
    conversations,
    currentApprovals,
    customTitles,
    decisions,
    destination,
    draftKey,
    drawer,
    effectivePreflight,
    excludeMemory,
    excludedFileIds,
    files,
    focusScheduleId,
    folderKey,
    handleApprovePlan,
    handleArtifactAction,
    handleAskAboutWorkspace,
    handleAttachFile,
    handleBranchFromMessage,
    handleBringPreviousRegularDraft,
    handleChatModeChange,
    handleClearAndExitIncognito,
    handleCloseAgentsSidebar,
    handleCloseDrawer,
    handleDecideApproval,
    handleDropFiles,
    handleEnableConfidentialAndRetry,
    handleGoalControlUpdated,
    handleMoveChatToPrivate,
    handleMoveChatToProject,
    handleOpenArtifact,
    handleOpenBriefingInChat,
    handleOpenConnections,
    handleOpenDesktopArtifact,
    handleConnectAi,
    handleOpenModelsSettings,
    handleOpenProactiveActionInChat,
    handlePasteImages,
    handleReconciliationResolved,
    handleRemoveFile,
    handleRunSkillInChat,
    handleSend,
    handleSlashAction,
    handleToggleAgentsSidebar,
    handleUpdateDecision,
    incognitoLocalOnly,
    localClis,
    lockVaultNow,
    messages,
    modelOptions,
    openConversation,
    openOfflineExampleToken,
    openVaultChat,
    otherChatApprovals,
    pastedImages,
    previousRegularDraft,
    privacyMode,
    projectCatalogue,
    projectLoadFailed,
    providerState,
    refreshDecisions,
    refreshFiles,
    refreshProjects,
    refreshSkills,
    selectedModelValue,
    openProjectPage,
    projectPageAllChats,
    projectPageId,
    selectChatProject,
    selectedProjectId,
    setProjectPageId,
    sensitivity,
    setAttachedFolders,
    setCompareModalOpen,
    setDestination,
    setExcludeMemory,
    setExcludedFileIds,
    setIncognitoLocalOnly,
    setLocalClis,
    setPastedImages,
    setProjectCatalogue,
    setProviderState,
    setSelectedModelValue,
    setSensitivity,
    setSettingsTab,
    setStatusMessage,
    setTheme,
    focusConnectionRequest,
    settingsTab,
    skillSlashCommands,
    skills,
    startIncognitoChat,
    startNewVaultChat,
    startScopedChat,
    statusMessage,
    steeredRunRef,
    suggestedChatMode,
    themePreference,
    workforcePolicy,
  } = props;

  const regionalPrefs = useRegionalPreferences();
  const effectiveCurrencyDisplay = resolveActiveDisplayCurrency(
    workforcePolicy?.currencyDisplay,
    regionalPrefs,
  );
  return (
    <main className="app-main">
      {destination !== "chats" && statusMessage && (
        <div className="status-banner status-banner--app" role="status">
          <span>{statusMessage}</span>
          <button
            aria-label="Dismiss"
            className="icon-button"
            onClick={() => setStatusMessage(null)}
            type="button"
          >
            <Icon name="close" />
          </button>
        </div>
      )}
      {destination === "chats" && (
        <ChatView
          activeOrchestration={activeOrchestration}
          activeProjectId={activeChatProjectId}
          activeProjectName={activeChatProjectName}
          attachedFiles={chatAttachedFiles}
          backgroundRunsCount={backgroundRunsCount}
          chatMode={chatMode}
          currencyDisplay={effectiveCurrencyDisplay}
          suggestedChatMode={suggestedChatMode}
          codePane={codePane}
          onCodingFolderSelected={(workspaceId) =>
            setAttachedFolders((current) => ({
              ...current,
              [folderKey]: workspaceId,
            }))
          }
          onSelectChatProject={(projectId) =>
            void startScopedChat(projectId, true)
          }
          onCreateChatProject={() => setDestination("projects")}
          composerValue={composerValue}
          conversationId={activeConversationId}
          conversationTitle={activeConversationTitle}
          currentApprovals={currentApprovals}
          decisions={decisions}
          drawer={drawer}
          excludeMemory={excludeMemory}
          excludedFileIds={excludedFileIds}
          googleWorkspaceIsolated={
            activeConversationId
              ? conversations.some(
                  (entry) =>
                    entry.id === activeConversationId &&
                    entry.googleWorkspaceIsolated === true,
                )
              : false
          }
          isStreaming={Boolean(activeStream)}
          mentionableFiles={files.filter((f) => f.status === "ready")}
          mentionableProjects={activeProjects}
          messages={messages}
          modelOptions={modelOptions}
          onApprovePlan={handleApprovePlan}
          onArtifactAction={(action, art) =>
            void handleArtifactAction(action, art)
          }
          onBranchFromMessage={(msgId) => void handleBranchFromMessage(msgId)}
          onChatModeChange={handleChatModeChange}
          agentsSidebarOpen={agentsSidebarOpen}
          onToggleAgentsSidebar={handleToggleAgentsSidebar}
          onCloseAgentsSidebar={handleCloseAgentsSidebar}
          onGoalControlUpdated={handleGoalControlUpdated}
          onCloseDrawer={handleCloseDrawer}
          onComposerChange={(val) => chatStore.setDraft(draftKey, val)}
          onDecideApproval={handleDecideApproval}
          onDeleteDecision={async (id) => {
            await window.teyrin?.decisions?.delete(id);
            await refreshDecisions();
          }}
          onDropFiles={(dropped) => void handleDropFiles(dropped)}
          onEnableConfidentialAndRetry={handleEnableConfidentialAndRetry}
          onJumpToConversation={(id) => void openConversation(id)}
          onMoveChatToPrivate={handleMoveChatToPrivate}
          onMoveChatToProject={handleMoveChatToProject}
          onOpenArtifact={handleOpenArtifact}
          onNewChat={() => void startScopedChat(null)}
          onOpenCodeView={() => {
            setDestination("code");
          }}
          openOfflineExampleToken={openOfflineExampleToken}
          onRefreshRunStatus={
            activeConversationId
              ? () => void openConversation(activeConversationId)
              : undefined
          }
          onStopDetachedRun={async (runId) => {
            if (!activeConversationId) return;
            try {
              const stopped = await window.teyrin?.chat?.stopCurrentRun?.({
                conversationId: activeConversationId,
                runId,
              });
              await openConversation(activeConversationId);
              setStatusMessage(
                stopped
                  ? "Stop requested."
                  : "Teyrin found no live run to stop. The chat status has been refreshed.",
              );
            } catch (error) {
              setStatusMessage(errorMessage(error, "Could not stop this run."));
            }
          }}
          incognitoLocalOnly={incognitoLocalOnly}
          hasPreviousRegularDraft={Boolean(previousRegularDraft)}
          onBringPreviousRegularDraft={() =>
            handleBringPreviousRegularDraft(draftKey)
          }
          onClearAndExitIncognito={handleClearAndExitIncognito}
          onLockVault={() => void lockVaultNow()}
          onOpenCompare={() => setCompareModalOpen(true)}
          onOpenMissionControl={() => setDestination("mission-control")}
          onOpenProjects={() => {
            setProjectPageId(null);
            setDestination("projects");
          }}
          onStartIncognito={startIncognitoChat}
          onToggleIncognitoLocalOnly={setIncognitoLocalOnly}
          privacyMode={privacyMode}
          onOpenConnections={handleOpenConnections}
          onOpenDrawer={(kind, opts) => chatStore.openDrawer(kind, opts)}
          onOpenLink={openSafeExternalUrl}
          onOpenModelsSettings={handleOpenModelsSettings}
          onConnectAi={handleConnectAi}
          onPasteImages={handlePasteImages}
          onPickFile={() => void handleAttachFile()}
          onReconciliationResolved={handleReconciliationResolved}
          onRegenerate={(prompt, mode, messageId) =>
            void handleSend(
              prompt,
              undefined,
              false,
              mode,
              undefined,
              messageId,
            )
          }
          onRemoveFile={(id) => void handleRemoveFile(id)}
          onRemovePastedImage={(id) =>
            setPastedImages((prev) => prev.filter((item) => item.id !== id))
          }
          onRetry={(runId, mode) => void handleSend("", runId, false, mode)}
          onSaveDecision={async (input) => {
            await window.teyrin?.decisions?.save({
              ...(activeProject ? { projectId: activeProject.id } : {}),
              ...(activeConversationId
                ? { sourceConversationId: activeConversationId }
                : {}),
              ...input,
            });
            await refreshDecisions();
          }}
          onUpdateDecision={handleUpdateDecision}
          onSelectModel={setSelectedModelValue}
          onSelectSensitivity={setSensitivity}
          onSend={(override) => void handleSend(override)}
          onSlashAction={handleSlashAction}
          onSteer={async (note) => {
            if (
              activeOrchestration?.workPackageId &&
              !isOrchestrationPrerequisiteBlocked(activeOrchestration) &&
              activeOrchestration.status !== "completed" &&
              activeOrchestration.status !== "cancelled" &&
              activeOrchestration.status !== "failed" &&
              activeOrchestration.status !== "needs_verification" &&
              activeOrchestration.status !== "needs_reconciliation" &&
              window.teyrin?.orchestrate?.steer
            ) {
              const res = await steerOrchestrationTeam(
                activeOrchestration.workPackageId,
                note,
              );
              if (res?.queued) return true;
            }
            if (!activeConversationId || !activeStream) return false;
            const accepted = await steerConversationStream(
              activeConversationId,
              note,
            );
            if (accepted) {
              steeredRunRef.current = {
                conversationId: activeConversationId,
                runId: activeStream.runId,
                stopped: false,
              };
            }
            return accepted;
          }}
          onStop={() => {
            if (steeredRunRef.current) steeredRunRef.current.stopped = true;
            if (activeConversationId) {
              clearPendingAutoContinue(activeConversationId);
              void stopConversationStream(activeConversationId);
            }
          }}
          onToggleExcludeFile={(fileId) =>
            setExcludedFileIds((prev) =>
              prev.includes(fileId)
                ? prev.filter((id) => id !== fileId)
                : [...prev, fileId],
            )
          }
          onToggleExcludeMemory={setExcludeMemory}
          otherChatApprovals={otherChatApprovals}
          pastedImages={pastedImages}
          pendingApprovalCount={allPendingApprovals.length}
          preflight={effectivePreflight}
          recentReturnArtifact={artifacts[0] ?? null}
          recentReturnConversation={
            conversations[0]
              ? {
                  id: conversations[0].id,
                  title:
                    customTitles[conversations[0].id] ?? conversations[0].title,
                  updatedAt: conversations[0].updatedAt,
                }
              : null
          }
          onOpenReturnArtifact={handleOpenDesktopArtifact}
          onResumeConversation={(id) => void openConversation(id)}
          selectedModelValue={selectedModelValue}
          sensitivity={sensitivity}
          skillSlashCommands={skillSlashCommands}
          statusMessage={statusMessage}
        />
      )}

      {destination === "private" && (
        <PrivateVaultPanel
          activeVaultChatId={
            privacyMode === "vault" ? activeConversationId : null
          }
          onOpenVaultChat={(id) => void openVaultChat(id)}
          onStartNewVaultChat={startNewVaultChat}
        />
      )}

      {destination === "projects" && (
        <ProjectsView
          activeWorkspaceRoot={
            codePane.activeWorkspace?.source.kind === "folder"
              ? codePane.activeWorkspace.source.hostPath
              : codePane.activeWorkspace?.source.kind === "worktree"
                ? codePane.activeWorkspace.source.worktreePath
                : undefined
          }
          artifacts={artifacts}
          conversations={conversations}
          customTitles={customTitles}
          decisions={decisions}
          files={files}
          onCloseProject={() => setProjectPageId(null)}
          onDecisionsChanged={refreshDecisions}
          onFilesChanged={refreshFiles}
          onManageSkills={() => {
            setSettingsTab("skills");
            setDestination("settings");
          }}
          onNewChat={(projectId) => void startScopedChat(projectId)}
          onOpenArtifact={handleOpenDesktopArtifact}
          onOpenConversation={(id) => void openConversation(id)}
          onOpenFolder={(workspaceId, projectId) =>
            void selectChatProject(projectId)
              .then(() => window.teyrin?.code?.select(workspaceId))
              .then(() => setDestination("code"))
              .catch((error) =>
                setStatusMessage(
                  errorMessage(error, "That folder could not open."),
                ),
              )
          }
          onOpenProject={openProjectPage}
          onProjectsChanged={setProjectCatalogue}
          onRetryProjectLoad={() => void refreshProjects()}
          openProjectId={projectPageId}
          projectCatalogue={projectCatalogue}
          projectLoadFailed={projectLoadFailed}
          showAllChats={projectPageAllChats}
        />
      )}

      {destination === "automations" && (
        <AutomationsView
          focusScheduleId={focusScheduleId}
          onOpenApprovedActionInChat={handleOpenProactiveActionInChat}
          onOpenBriefingInChat={handleOpenBriefingInChat}
          onOpenConversation={(id) => void openConversation(id)}
        />
      )}

      {destination === "mission-control" && (
        <MissionControlView
          onOpenChats={() => setDestination("chats")}
          onOpenConversation={(id) => void openConversation(id)}
        />
      )}

      {destination === "code" && (
        <CodeView
          onAskAboutWorkspace={handleAskAboutWorkspace}
          onBack={() => {
            setProjectPageId(selectedProjectId ?? null);
            setDestination("projects");
          }}
          onOpenConnections={handleOpenConnections}
          projectName={activeProject?.name}
        />
      )}

      {(destination === "settings" || destination === "skills") && (
        <SettingsView
          activeTab={destination === "skills" ? "skills" : settingsTab}
          focusConnectionRequest={focusConnectionRequest}
          localClis={localClis}
          onChangeTheme={setTheme}
          onLocalClisChanged={setLocalClis}
          onProviderStateChanged={setProviderState}
          onSelectTab={(nextTab) => {
            setSettingsTab(nextTab);
            if (destination === "skills") setDestination("settings");
          }}
          providerState={providerState}
          skillsContent={
            <SkillsStudioView
              onDeleteSkill={async (slug) => {
                await window.teyrin?.skills?.delete(slug);
                await refreshSkills();
              }}
              onLoadSkills={refreshSkills}
              onRenderPrompt={async (slug, values) => {
                if (window.teyrin?.skills?.renderPrompt) {
                  return window.teyrin.skills.renderPrompt(slug, values);
                }
                const found = skills.find((item) => item.name === slug);
                return {
                  ...(found?.mode ? { mode: found.mode } : {}),
                  prompt: found?.body ?? "",
                };
              }}
              onResetBuiltIn={async (slug) => {
                const api = window.teyrin?.skills;
                if (!api) {
                  throw new Error("Skills studio is unavailable.");
                }
                const restored = await api.resetBuiltIn(slug);
                await refreshSkills();
                return restored;
              }}
              onRunSkill={handleRunSkillInChat}
              onSaveSkill={async (input) => {
                const api = window.teyrin?.skills;
                if (!api) {
                  throw new Error("Skills studio is unavailable.");
                }
                const saved = await api.save(input);
                await refreshSkills();
                return saved;
              }}
              skills={skills}
            />
          }
          themePreference={themePreference}
        />
      )}
    </main>
  );
}
