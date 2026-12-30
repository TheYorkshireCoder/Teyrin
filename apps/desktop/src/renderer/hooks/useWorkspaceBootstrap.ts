import { hydrateRegionalPreferencesFromMain } from "../utils/regional";
import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";

import {
  parseOrchestrationSummary,
  subscribeApprovals,
  isConversationStarting,
} from "../services/chat-bridge";
import {
  resolveThemePreference,
  useThemeSync,
} from "../services/use-chat-helpers";
import { chatStore } from "../store/chat-store";
import {
  hydrateConversationMessages,
  unsavedFailedMessages,
  type AppearancePreference,
  type ChatPrivacyMode,
  type ConversationSummary,
  type NavDestination,
  type PastedImageItem,
} from "../types/app";

const EMPTY_DRAFT_KEY = "__new__";

function computeDraftKey(
  privacyMode: ChatPrivacyMode,
  conversationId: string | null,
): string {
  if (privacyMode === "incognito") {
    return conversationId ? `incognito:${conversationId}` : "__incognito_new__";
  }
  if (privacyMode === "vault") {
    return conversationId ? `vault:${conversationId}` : "__vault_new__";
  }
  return conversationId ?? EMPTY_DRAFT_KEY;
}

interface UseWorkspaceBootstrapInput {
  readonly activeConversationId: string | null;
  readonly destination: NavDestination;
  readonly exitPrivateMode: () => void;
  readonly goalChangeTick: number;
  readonly privacyModeRef: MutableRefObject<ChatPrivacyMode>;
  readonly projectCatalogue: ProjectCatalogueView | null;
  readonly selectedProjectId: string | undefined;
  readonly setArtifacts: Dispatch<
    SetStateAction<readonly DesktopArtifactView[]>
  >;
  readonly setBackgroundGoalCount: Dispatch<SetStateAction<number>>;
  readonly setConversationLoadFailed: Dispatch<SetStateAction<boolean>>;
  readonly setConversations: Dispatch<
    SetStateAction<readonly ConversationSummary[]>
  >;
  readonly setDecisions: Dispatch<
    SetStateAction<readonly ProjectDecisionRecordView[]>
  >;
  readonly setExcludedFileIds: Dispatch<SetStateAction<readonly string[]>>;
  readonly setFiles: Dispatch<
    SetStateAction<readonly WorkspaceFileSummaryView[]>
  >;
  readonly setGoalChangeTick: Dispatch<SetStateAction<number>>;
  readonly setLocalClis: Dispatch<
    SetStateAction<readonly LocalCliDetectionView[]>
  >;
  readonly setOnboardingState: Dispatch<
    SetStateAction<OnboardingStateView | null>
  >;
  readonly setPastedImages: Dispatch<
    SetStateAction<readonly PastedImageItem[]>
  >;
  readonly setProactiveUnreadCount: Dispatch<SetStateAction<number>>;
  readonly setProjectCatalogue: Dispatch<
    SetStateAction<ProjectCatalogueView | null>
  >;
  readonly setProjectLoadFailed: Dispatch<SetStateAction<boolean>>;
  readonly setProviderState: Dispatch<
    SetStateAction<FounderProviderStateView | null>
  >;
  readonly setSkills: Dispatch<
    SetStateAction<readonly SkillStudioRecordView[]>
  >;
  readonly setThemePreference: Dispatch<SetStateAction<AppearancePreference>>;
  readonly setWorkforcePolicy: Dispatch<
    SetStateAction<WorkforcePolicyView | null>
  >;
  readonly themePreference: AppearancePreference;
}

/**
 * Owns desktop workspace data refreshers, theme/appearance sync, initial IPC
 * bootstrap subscriptions, and project-scoped cleanup when switching projects.
 */
export function useWorkspaceBootstrap(input: UseWorkspaceBootstrapInput) {
  const {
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
  } = input;

  const conversationFetch = useRef(0);
  const projectFetch = useRef(0);
  const selectedProjectIdRef = useRef<string | undefined>(undefined);
  selectedProjectIdRef.current = selectedProjectId;
  const projectInitRef = useRef(false);
  const prevProjectIdRef = useRef<string | undefined>(undefined);

  const refreshConversations = useCallback(async () => {
    const api = window.teyrin?.chat;
    if (!api) return;
    const request = ++conversationFetch.current;
    try {
      const list = await api.listConversations();
      if (request !== conversationFetch.current) return;
      setConversations(list);
      setConversationLoadFailed(false);
    } catch {
      if (request === conversationFetch.current) {
        setConversationLoadFailed(true);
      }
    }
  }, [setConversationLoadFailed, setConversations]);

  const refreshProjects = useCallback(async () => {
    const api = window.teyrin?.project;
    if (!api) return;
    const request = ++projectFetch.current;
    try {
      const catalogue = await api.getCatalogue();
      if (request !== projectFetch.current) return;
      setProjectCatalogue(catalogue);
      setProjectLoadFailed(false);
    } catch {
      if (request === projectFetch.current) setProjectLoadFailed(true);
    }
  }, [setProjectCatalogue, setProjectLoadFailed]);

  const selectChatProject = useCallback(
    async (projectId: string | null) => {
      const api = window.teyrin?.project;
      if (!api) return;
      const catalogue = await api.getCatalogue();
      if ((catalogue.selectedProjectId ?? null) === projectId) return;
      const previousSelectedProjectId = prevProjectIdRef.current;
      prevProjectIdRef.current = projectId ?? undefined;
      try {
        const request = {
          expectedRevision: catalogue.revision,
          idempotencyKey: `chat_scope_${crypto.randomUUID()}`,
        };
        if (projectId) await api.select({ ...request, projectId });
        else await api.selectRoot(request);
        const fresh = await api.getCatalogue();
        prevProjectIdRef.current = fresh.selectedProjectId;
        setProjectCatalogue(fresh);
        void refreshConversations();
      } catch (error) {
        prevProjectIdRef.current = previousSelectedProjectId;
        throw error;
      }
    },
    [refreshConversations, setProjectCatalogue],
  );

  const refreshFiles = useCallback(async () => {
    const list = await window.teyrin?.files?.list?.().catch(() => undefined);
    if (list) setFiles(list);
  }, [setFiles]);

  const refreshArtifacts = useCallback(async () => {
    const list = await window.teyrin?.artifact?.list?.().catch(() => undefined);
    if (list) setArtifacts(list);
  }, [setArtifacts]);

  const refreshDecisions = useCallback(
    async (projectId?: string) => {
      const pid = projectId ?? selectedProjectIdRef.current;
      const list = await window.teyrin?.decisions
        ?.list(pid)
        .catch(() => undefined);
      if (list) setDecisions(list);
    },
    [setDecisions],
  );

  const refreshSkills = useCallback(async () => {
    const list = await window.teyrin?.skills?.list().catch(() => undefined);
    if (list) setSkills(list);
    return list ?? [];
  }, [setSkills]);

  useEffect(() => {
    let active = true;
    const loadPolicy = window.teyrin?.models?.getWorkforcePolicy;
    if (!loadPolicy) return;
    void loadPolicy()
      .then((policy) => {
        if (active && policy) setWorkforcePolicy(policy);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [destination, setWorkforcePolicy]);

  useEffect(() => {
    let active = true;
    const listGoals = window.teyrin?.orchestrate?.listGoalRuns;
    if (!listGoals) return;
    const countRunning = (raw: unknown): number => {
      if (!Array.isArray(raw)) return 0;
      return raw.filter((item) => {
        if (!item || typeof item !== "object") return false;
        const rec = item as Record<string, unknown>;
        const st = typeof rec.status === "string" ? rec.status : "";
        const convId =
          typeof rec.conversationId === "string"
            ? rec.conversationId
            : undefined;
        if (convId && convId === activeConversationId) return false;
        return (
          st === "planning" ||
          st === "running" ||
          st === "architecting" ||
          st === "implementing" ||
          st === "verifying" ||
          st === "repairing" ||
          st === "escalating" ||
          st === "merging"
        );
      }).length;
    };
    void listGoals()
      .then((runs) => {
        if (active) setBackgroundGoalCount(countRunning(runs));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [activeConversationId, goalChangeTick, setBackgroundGoalCount]);

  useThemeSync(themePreference);

  useEffect(() => {
    const windowBridge = (
      window.teyrin as
        | {
            readonly window?: {
              readonly setTitleBarTheme?: (
                theme: "dark" | "light",
              ) => Promise<void>;
            };
          }
        | undefined
    )?.window;
    const syncTitleBar = () => {
      const resolved = resolveThemePreference(themePreference);
      void windowBridge?.setTitleBarTheme?.(resolved).catch(() => undefined);
    };
    syncTitleBar();
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener?.("change", syncTitleBar);
    return () => media?.removeEventListener?.("change", syncTitleBar);
  }, [themePreference]);

  useEffect(() => {
    const syncAppearanceAttrs = () => {
      try {
        const rawTextSize =
          window.localStorage?.getItem("teyrin.appearance.textSize") ??
          window.localStorage?.getItem("teyrin.textSize");
        const rawDensity =
          window.localStorage?.getItem("teyrin.appearance.density") ??
          window.localStorage?.getItem("teyrin.density");
        if (
          rawTextSize === "compact" ||
          rawTextSize === "standard" ||
          rawTextSize === "large"
        ) {
          document.documentElement.dataset.textSize = rawTextSize;
        } else if (!document.documentElement.dataset.textSize) {
          document.documentElement.dataset.textSize = "standard";
        }
        if (rawDensity === "comfortable" || rawDensity === "compact") {
          document.documentElement.dataset.density = rawDensity;
        } else if (!document.documentElement.dataset.density) {
          document.documentElement.dataset.density = "comfortable";
        }
      } catch {
        // Ignore storage errors in restricted environments.
      }
    };
    syncAppearanceAttrs();
    if (
      typeof navigator !== "undefined" &&
      /\bElectron\b/iu.test(navigator.userAgent) &&
      /\bWindows\b/iu.test(navigator.userAgent)
    ) {
      document.documentElement.dataset.framelessWin = "true";
    }
    if (
      typeof navigator !== "undefined" &&
      /\bElectron\b/iu.test(navigator.userAgent) &&
      /\bMacintosh\b/iu.test(navigator.userAgent)
    ) {
      document.documentElement.dataset.framelessMac = "true";
    }
    window.addEventListener("storage", syncAppearanceAttrs);
    return () => window.removeEventListener("storage", syncAppearanceAttrs);
  }, []);

  useEffect(() => {
    void window.teyrin?.appearance
      ?.get()
      .then((res) => setThemePreference(res.preference))
      .catch(() => undefined);
    void window.teyrin?.provider
      ?.getState()
      .then(setProviderState)
      .catch(() => undefined);
    void window.teyrin?.models
      ?.listLocalClis?.(false)
      .then(setLocalClis)
      .catch(() => undefined);
    void window.teyrin?.onboarding
      ?.getState?.()
      .then((next) => {
        if (next.shouldPrompt) setOnboardingState(next);
      })
      .catch(() => undefined);
    void refreshProjects();
    void refreshConversations();
    void window.teyrin?.files
      ?.list?.()
      .then(setFiles)
      .catch(() => undefined);
    void window.teyrin?.artifact
      ?.list?.()
      .then(setArtifacts)
      .catch(() => undefined);
    void window.teyrin?.decisions
      ?.list()
      .then(setDecisions)
      .catch(() => undefined);
    void window.teyrin?.skills
      ?.list()
      .then(setSkills)
      .catch(() => undefined);
    void window.teyrin?.proactive
      ?.getState()
      .then((state) => setProactiveUnreadCount(state.unreadCount))
      .catch(() => undefined);

    const stopApprovals = subscribeApprovals();
    const stopProactive = window.teyrin?.proactive?.onChanged?.((state) => {
      setProactiveUnreadCount(state.unreadCount);
    });
    const stopProjects = window.teyrin?.project?.onChanged?.(() => {
      void refreshProjects();
      void refreshConversations();
      void window.teyrin?.files
        ?.list?.()
        .then(setFiles)
        .catch(() => undefined);
      void window.teyrin?.artifact
        ?.list?.()
        .then(setArtifacts)
        .catch(() => undefined);
    });
    let syncHydrateSeq = 0;
    const refreshChangedConversations = () => {
      const api = window.teyrin?.chat;
      void refreshConversations();
      const state = chatStore.getState();
      const id = state.activeConversationId;
      if (
        !api ||
        privacyModeRef.current !== "standard" ||
        !id ||
        state.streamsByConversationId[id] ||
        isConversationStarting(id)
      ) {
        // An answer being written here reloads the whole chat when it ends.
        return;
      }
      const seq = ++syncHydrateSeq;
      void api
        .getConversation(id)
        .then((fresh) => {
          if (seq !== syncHydrateSeq) return;
          const current = chatStore.getState();
          if (
            !fresh ||
            current.streamsByConversationId[id] ||
            isConversationStarting(id)
          ) {
            return;
          }
          const saved = hydrateConversationMessages(fresh);
          chatStore.hydrateConversation(id, [
            ...saved,
            ...unsavedFailedMessages(
              current.messagesByConversationId[id] ?? [],
              saved,
            ),
          ]);
        })
        .catch(() => undefined);
    };
    const stopCompanionSync = window.teyrin?.companion?.onSync?.(
      refreshChangedConversations,
    );
    const stopConversationsChanged =
      window.teyrin?.chat?.onConversationsChanged?.(
        refreshChangedConversations,
      );
    const stopGoalChanges = window.teyrin?.orchestrate?.onGoalChanged?.(
      (event) => {
        setGoalChangeTick((n) => n + 1);
        if (!event || typeof event !== "object") return;
        const { conversationId, runId, orchestration } = event as Record<
          string,
          unknown
        >;
        if (typeof conversationId !== "string" || typeof runId !== "string") {
          return;
        }
        const state = chatStore.getState();
        if (state.streamsByConversationId[conversationId]?.runId === runId) {
          return;
        }
        const message = state.messagesByConversationId[conversationId]?.find(
          (entry) => entry.role === "assistant" && entry.runId === runId,
        );
        const summary = parseOrchestrationSummary(orchestration);
        if (!message || !summary) return;
        chatStore.updateMessage(conversationId, message.id, (entry) => ({
          ...entry,
          orchestration: summary,
          error: undefined,
        }));
      },
    );
    return () => {
      syncHydrateSeq += 1;
      stopApprovals();
      stopProactive?.();
      stopProjects?.();
      stopCompanionSync?.();
      stopConversationsChanged?.();
      stopGoalChanges?.();
    };
  }, [
    privacyModeRef,
    refreshConversations,
    refreshProjects,
    setArtifacts,
    setDecisions,
    setFiles,
    setGoalChangeTick,
    setLocalClis,
    setOnboardingState,
    setProactiveUnreadCount,
    setProviderState,
    setSkills,
    setThemePreference,
  ]);

  useEffect(() => {
    if (!projectCatalogue) return;
    if (!projectInitRef.current) {
      projectInitRef.current = true;
      prevProjectIdRef.current = selectedProjectId;
      void refreshDecisions(selectedProjectId);
      return;
    }
    if (prevProjectIdRef.current === selectedProjectId) return;
    prevProjectIdRef.current = selectedProjectId;
    const prevDraft =
      privacyModeRef.current === "standard"
        ? (chatStore.getState().draftsByConversationId[
            computeDraftKey(
              "standard",
              chatStore.getState().activeConversationId,
            )
          ] ?? "")
        : "";
    exitPrivateMode();
    chatStore.setActiveConversation(null);
    if (
      prevDraft.trim() &&
      !(
        chatStore.getState().draftsByConversationId[EMPTY_DRAFT_KEY] ?? ""
      ).trim()
    ) {
      chatStore.setDraft(EMPTY_DRAFT_KEY, prevDraft);
    }
    chatStore.closeDrawer();
    setPastedImages([]);
    setExcludedFileIds([]);
    void refreshDecisions(selectedProjectId);
    void refreshFiles();
    void refreshArtifacts();
    void refreshConversations();
  }, [
    exitPrivateMode,
    privacyModeRef,
    projectCatalogue,
    refreshArtifacts,
    refreshConversations,
    refreshDecisions,
    refreshFiles,
    selectedProjectId,
    setExcludedFileIds,
    setPastedImages,
  ]);

  useEffect(() => {
    const cloudSync = (
      window.teyrin as
        | {
            readonly cloudSync?: {
              readonly onUpdated?: (
                listener: (payload: { readonly updatedAt: string }) => void,
              ) => () => void;
            };
          }
        | undefined
    )?.cloudSync;
    if (!cloudSync?.onUpdated) return;
    return cloudSync.onUpdated(() => {
      void refreshProjects();
      void refreshConversations();
      void refreshSkills();
      void hydrateRegionalPreferencesFromMain();
    });
  }, [refreshConversations, refreshProjects, refreshSkills]);

  return {
    refreshArtifacts,
    refreshConversations,
    refreshDecisions,
    refreshFiles,
    refreshProjects,
    refreshSkills,
    selectChatProject,
  };
}
