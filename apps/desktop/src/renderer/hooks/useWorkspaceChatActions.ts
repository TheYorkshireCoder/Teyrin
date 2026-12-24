import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";

import type { ChatMode } from "../components/Composer";
import type { InteractiveArtifactPayload } from "../markdown/artifact-extract";
import { decideApproval } from "../services/chat-bridge";
import {
  chatStore,
  type OrchestrationSummaryViewV1,
  type PendingApprovalItem,
} from "../store/chat-store";
import {
  errorMessage,
  parseModelOptionValue,
  type ConversationSummary,
  type NavDestination,
  type SettingsTabId,
} from "../types/app";

export interface AppActionNotice {
  readonly actionLabel?: string;
  readonly id: number;
  readonly message: string;
  readonly onAction?: () => void;
  readonly tone: "info" | "success" | "warning";
}

interface ChatMoveBridge {
  readonly moveToPrivate?: (conversationId: string) => Promise<{
    readonly removedConversationId: string;
    readonly vaultConversationId: string;
  }>;
  readonly moveToProject?: (
    conversationId: string,
    projectId: string | null,
  ) => Promise<{
    readonly conversationId: string;
    readonly projectId: string | null;
  }>;
}

function getChatMoveBridge(): ChatMoveBridge | undefined {
  return (window.teyrin as { readonly chat?: ChatMoveBridge } | undefined)
    ?.chat;
}

interface UseWorkspaceChatActionsInput {
  readonly activeConversationId: string | null;
  readonly handleOpenModelsSettings: () => void;
  readonly handleSend: (
    overridePrompt?: string,
    retryRunId?: string,
    forceNewConversation?: boolean,
    overrideChatMode?: ChatMode,
    workspaceOverride?: string,
  ) => Promise<void>;
  readonly projectCatalogue: ProjectCatalogueView | null;
  readonly refreshConversations: () => Promise<void>;
  readonly refreshDecisions: (projectId?: string) => Promise<void>;
  readonly refreshFiles: () => Promise<void>;
  readonly selectChatProject: (projectId: string | null) => Promise<void>;
  readonly selectedModelValue: string;
  readonly selectedProjectId: string | undefined;
  readonly setConversations: Dispatch<
    SetStateAction<readonly ConversationSummary[]>
  >;
  readonly setDestination: Dispatch<SetStateAction<NavDestination>>;
  readonly setProjectCatalogue: Dispatch<
    SetStateAction<ProjectCatalogueView | null>
  >;
  readonly setSettingsTab?: Dispatch<SetStateAction<SettingsTabId>>;
  readonly setStatusMessage: Dispatch<SetStateAction<string | null>>;
}

/**
 * Encapsulates secondary chat/project/decision/artifact mutation callbacks and
 * dismissible status banner notifications.
 */
export function useWorkspaceChatActions(input: UseWorkspaceChatActionsInput) {
  const {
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
    setStatusMessage,
  } = input;

  const [actionNotice, setActionNotice] = useState<AppActionNotice | null>(
    null,
  );
  const noticeSeqRef = useRef(0);

  const showActionNotice = useCallback(
    (notice: Omit<AppActionNotice, "id">) => {
      const id = ++noticeSeqRef.current;
      setActionNotice({ id, ...notice });
    },
    [],
  );

  useEffect(() => {
    if (!actionNotice) return;
    const timeoutMs = actionNotice.actionLabel ? 10_000 : 5_000;
    const timer = window.setTimeout(() => {
      setActionNotice((current) =>
        current?.id === actionNotice.id ? null : current,
      );
    }, timeoutMs);
    return () => window.clearTimeout(timer);
  }, [actionNotice]);

  const handleOpenArtifact = useCallback(
    (artifact: InteractiveArtifactPayload) => {
      chatStore.openDrawer("artifact", {
        payload: artifact,
        selectedId: artifact.id,
        title: artifact.title,
      });
    },
    [],
  );

  const handleOpenDesktopArtifact = useCallback(
    (artifact: DesktopArtifactView) => {
      void window.teyrin?.artifact
        ?.open?.({
          artifactId: artifact.artifactId,
          versionId: artifact.versionId,
        })
        .catch(() => undefined);
    },
    [],
  );

  const handleOpenPaletteFile = useCallback(
    (file: WorkspaceFileSummaryView) => {
      if (file.projectId && file.projectId !== selectedProjectId) {
        void selectChatProject(file.projectId)
          .then(() => setDestination("projects"))
          .catch(() => setDestination("projects"));
        return;
      }
      setDestination("projects");
    },
    [selectChatProject, selectedProjectId, setDestination],
  );

  const handleEnableConfidentialAndRetry = useCallback(
    async (
      retryRunId?: string,
      previousPrompt?: string,
      blockedProfileId?: string,
      overrideChatMode?: ChatMode,
    ) => {
      const bridge = window.teyrin?.models?.confidentialAccess;
      if (!bridge) {
        handleOpenModelsSettings();
        return;
      }
      try {
        const accessState = await bridge.get();
        const configured = accessState.providers.filter((p) => p.configured);
        if (configured.length === 0) {
          handleOpenModelsSettings();
          return;
        }
        const { routeId } = parseModelOptionValue(selectedModelValue);
        const preferredId =
          blockedProfileId &&
          blockedProfileId !== "auto" &&
          !blockedProfileId.startsWith("auto:")
            ? blockedProfileId
            : routeId !== "auto" && !routeId.startsWith("auto:")
              ? routeId
              : undefined;
        const explicitMatch = preferredId
          ? configured.find((p) => p.id === preferredId)
          : undefined;
        const targets = explicitMatch
          ? [explicitMatch]
          : configured.filter((p) => !p.allowed);
        for (const provider of targets) {
          if (!provider.allowed) {
            await bridge.set({ allowed: true, providerId: provider.id });
          }
        }
        if (retryRunId) {
          await handleSend("", retryRunId, false, overrideChatMode);
        } else if (previousPrompt) {
          await handleSend(previousPrompt, undefined, false, overrideChatMode);
        } else {
          setStatusMessage("Allowed. Send your message again to carry on.");
        }
      } catch (error) {
        setStatusMessage(
          errorMessage(
            error,
            "That could not be changed. Open Models & Keys to allow it there.",
          ),
        );
      }
    },
    [
      handleOpenModelsSettings,
      handleSend,
      selectedModelValue,
      setStatusMessage,
    ],
  );

  const handleGoalControlUpdated = useCallback(
    (
      messageId: string,
      nextOrchestration: OrchestrationSummaryViewV1,
      previousOrchestration: OrchestrationSummaryViewV1,
    ) => {
      if (!activeConversationId) return;
      chatStore.updateMessage(activeConversationId, messageId, (msg) =>
        msg.orchestration === previousOrchestration
          ? { ...msg, orchestration: nextOrchestration }
          : msg,
      );
    },
    [activeConversationId],
  );

  const handleReconciliationResolved = useCallback(
    (
      messageId: string,
      _workPackageId: string,
      resolution: "committed" | "failed",
    ) => {
      if (!activeConversationId) return;
      chatStore.updateMessage(activeConversationId, messageId, (msg) => {
        if (!msg.orchestration) return msg;
        return {
          ...msg,
          orchestration: {
            ...msg.orchestration,
            reconciliationPendingCount: 0,
            status:
              msg.orchestration.status === "needs_reconciliation"
                ? resolution === "committed"
                  ? "completed"
                  : "needs_verification"
                : msg.orchestration.status,
          },
        };
      });
    },
    [activeConversationId],
  );

  const handleUpdateDecision = useCallback(
    async (decisionInput: {
      readonly id: string;
      readonly projectId: string;
      readonly status: "active" | "superseded";
      readonly title: string;
      readonly decision: string;
      readonly rationale: string;
    }) => {
      const decisionsApi = window.teyrin?.decisions;
      if (!decisionsApi) return;
      if (decisionsApi.update) {
        await decisionsApi.update({
          decisionId: decisionInput.id,
          title: decisionInput.title,
          decision: decisionInput.decision,
          summary: decisionInput.decision,
          rationale: decisionInput.rationale,
          status: decisionInput.status,
        });
      } else {
        await decisionsApi.save({
          id: decisionInput.id,
          projectId: decisionInput.projectId,
          title: decisionInput.title,
          decision: decisionInput.decision,
          rationale: decisionInput.rationale,
          status: decisionInput.status,
        });
      }
      await refreshDecisions();
    },
    [refreshDecisions],
  );

  const handleMoveChatToProject = useCallback(
    async (conversationId: string, projectId: string | null) => {
      const moveApi = getChatMoveBridge()?.moveToProject;
      if (!moveApi) {
        showActionNotice({
          message: "Moving chats to projects is unavailable in this build.",
          tone: "warning",
        });
        return;
      }
      try {
        await moveApi(conversationId, projectId);
        const [freshConversations, freshCatalogue] = await Promise.all([
          window.teyrin?.chat?.listConversations().catch(() => undefined),
          window.teyrin?.project?.getCatalogue().catch(() => undefined),
        ]);
        if (freshConversations) {
          setConversations(freshConversations);
          if (
            chatStore.getState().activeConversationId === conversationId &&
            !freshConversations.some((c) => c.id === conversationId)
          ) {
            chatStore.setActiveConversation(null);
            chatStore.closeDrawer();
          }
        }
        if (freshCatalogue) {
          setProjectCatalogue(freshCatalogue);
        }
        void refreshFiles();
        void refreshDecisions(freshCatalogue?.selectedProjectId);

        const targetName =
          projectId === null
            ? "General"
            : ((freshCatalogue ?? projectCatalogue)?.projects.find(
                (p) => p.id === projectId,
              )?.name ?? "project");
        const toastMsg = `Moved chat to ${targetName}`;
        setStatusMessage(toastMsg);
        showActionNotice({ message: toastMsg, tone: "success" });
      } catch (error) {
        const msg = errorMessage(error, "Could not move that chat right now.");
        setStatusMessage(msg);
        showActionNotice({ message: msg, tone: "warning" });
      }
    },
    [
      projectCatalogue,
      refreshDecisions,
      refreshFiles,
      setConversations,
      setProjectCatalogue,
      setStatusMessage,
      showActionNotice,
    ],
  );

  const handleMoveChatToPrivate = useCallback(
    async (conversationId: string) => {
      const moveApi = getChatMoveBridge()?.moveToPrivate;
      if (!moveApi) {
        showActionNotice({
          message:
            "Moving chats to Private Vault is unavailable in this build.",
          tone: "warning",
        });
        return;
      }
      try {
        const result = await moveApi(conversationId);
        const removedId = result?.removedConversationId ?? conversationId;
        setConversations((prev) => prev.filter((c) => c.id !== removedId));
        chatStore.removeConversation(removedId);
        if (
          chatStore.getState().activeConversationId === removedId ||
          chatStore.getState().activeConversationId === conversationId
        ) {
          chatStore.setActiveConversation(null);
          chatStore.closeDrawer();
        }
        void refreshConversations();

        const successMsg =
          "Moved chat to Private Vault and removed the regular copy.";
        setStatusMessage(successMsg);
        showActionNotice({
          actionLabel: "Open Private Vault",
          message: successMsg,
          onAction: () => {
            setActionNotice(null);
            setDestination("private");
          },
          tone: "success",
        });
      } catch (error) {
        const rawMsg = errorMessage(
          error,
          "Could not move this chat to Private Vault.",
        );
        const isLockedVaultError = /vault|lock|pin|unlock/iu.test(rawMsg);
        if (isLockedVaultError) {
          const lockedMsg =
            "Your Private Vault is locked. Unlock Private Vault first, then move this chat again.";
          setStatusMessage(lockedMsg);
          showActionNotice({
            actionLabel: "Open Private Vault",
            message: lockedMsg,
            onAction: () => {
              setActionNotice(null);
              setDestination("private");
            },
            tone: "warning",
          });
        } else {
          setStatusMessage(rawMsg);
          showActionNotice({ message: rawMsg, tone: "warning" });
        }
      }
    },
    [
      refreshConversations,
      setConversations,
      setDestination,
      setStatusMessage,
      showActionNotice,
    ],
  );

  const handleDecideApproval = useCallback(
    async (
      approval: PendingApprovalItem,
      decision: ApprovalDecisionKindView,
      commandPattern?: string,
    ) => {
      try {
        await decideApproval(approval, decision, commandPattern);
      } catch (error) {
        setStatusMessage(
          errorMessage(error, "Approval could not be recorded."),
        );
      }
    },
    [setStatusMessage],
  );

  return {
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
  };
}
