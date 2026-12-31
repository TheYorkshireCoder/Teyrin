import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

import "../styles/chat-compact.css";

import { Icon } from "../components";
import { formatArtifactDisplayFilename } from "../utils/artifact-filename";
import {
  defaultBrowserStopLabel,
  primaryModLabel,
} from "../utils/platform-shortcuts";
import type { InteractiveArtifactPayload } from "../markdown/artifact-extract";
import type { ActiveCodePaneState } from "../services/use-active-code-pane";
import { chatVersions } from "../services/chat-versions";
import { chatStore, useChatStore } from "../store/chat-store";
import type {
  OrchestrationSummaryViewV1,
  PendingApprovalItem,
  RichArtifactRef,
  RichChatMessage,
  RichCitation,
  RichMemorySavedItem,
  SplitPaneDrawerState,
} from "../store/chat-store";
import type {
  ChatPrivacyMode,
  InputSensitivity,
  ModelOption,
  PastedImageItem,
} from "../types/app";
import { errorMessage } from "../types/app";
import {
  AgentActivitySidebar,
  deriveAgentSidebarSnapshot,
} from "./AgentActivitySidebar";
import { ApprovalCard, OtherChatApprovalBanner } from "./ApprovalCard";
import {
  ArtifactPreviewDrawer,
  type ArtifactPreviewPageV1,
  type PreviewableArtifactV1,
} from "./ArtifactPreviewDrawer";
import { TeyrinRibbonMark } from "./BrandLogos";
import { CodeRemoteStatusPill } from "./CodeRemoteStatusPill";
import { Composer, type ChatMode, type ChatModePreference } from "./Composer";
import { IncognitoBanner } from "./IncognitoBanner";
import {
  MemorySavedChips,
  MessageItem,
  SensitiveMemoryPromptList,
  type SensitiveMemoryPromptItem,
} from "./MessageItem";
import { OfflineQuoteExampleCard } from "./OfflineQuoteExampleCard";
import { SplitPane } from "./SplitPane";
import { VoiceModeOverlay } from "./VoiceModeOverlay";

/** States with nothing for the owner to do. */
const QUIET_REMOTE_STATES: ReadonlySet<CodeRemoteStatusView["status"]> =
  new Set(["up_to_date", "no_remote", "unreachable"]);

const UNIFIED_STARTER_ACTIONS = [
  {
    id: "develop",
    label: "Build software",
    prompt: "Help me build or fix a software feature in this project",
  },
  {
    id: "open-project",
    label: "Open a project",
    prompt: "",
  },
  {
    id: "research",
    label: "Research a topic",
    prompt: "Research this topic thoroughly and compare the best options",
  },
  {
    id: "create-file",
    label: "Create a file",
    prompt:
      "Turn my notes and source files into a clear, sourced Word brief, spreadsheet or slide deck",
  },
  {
    id: "read-document",
    label: "Check a document",
    prompt:
      "Read the document I attach and tell me what matters, anything I should worry about, and what to do next",
  },
  {
    id: "plan",
    label: "Plan my week",
    prompt:
      "Help me plan my week. Ask me what is on and what matters most, then give me a simple day-by-day plan",
  },
  {
    id: "compare-quotes",
    label: "Compare three quotes",
    prompt:
      "Compare these supplier quotes line by line, flag any missing scope, VAT or duplicate rows, and build an auditable comparison workbook and decision brief",
  },
] as const;

/** Enough to show the range without pushing the message box down the window. */
const STARTERS_SHOWN_FIRST = 4;

const INCOGNITO_STARTER_PROMPTS = [
  "Brainstorm ideas without saving to memory",
  "Draft a private message",
  "Explain a concept privately",
  "Think through a sensitive decision",
] as const;

/** A browser nobody has used for this long is open, not being controlled. */
const BROWSER_QUIET_MS = 20_000;

interface BrowserControlStatusView {
  readonly active: boolean;
  readonly hotkey?: string;
  readonly title?: string;
  readonly url?: string;
}

interface BrowserControlBridge {
  readonly getStatus?: () => Promise<BrowserControlStatusView>;
  readonly onStatus?: (
    listener: (status: BrowserControlStatusView) => void,
  ) => () => void;
  readonly stop?: () => Promise<void>;
}

function getBrowserControlBridge(): BrowserControlBridge | undefined {
  const teyrin = window.teyrin as
    { readonly browserControl?: BrowserControlBridge } | undefined;
  return teyrin?.browserControl;
}

import type { ResolvedCurrencyCode } from "../utils/regional";
export interface ChatViewProps {
  readonly conversationId: string | null;
  readonly conversationTitle: string;
  readonly activeProjectId?: string | null;
  readonly activeProjectName?: string;
  readonly messages: readonly RichChatMessage[];
  readonly isStreaming: boolean;
  readonly currentApprovals: readonly PendingApprovalItem[];
  readonly otherChatApprovals: readonly PendingApprovalItem[];
  readonly drawer: SplitPaneDrawerState;
  readonly decisions: readonly ProjectDecisionRecordView[];
  readonly codePane?: ActiveCodePaneState;
  readonly onCodingFolderSelected?: (workspaceId: string | null) => void;
  readonly onSelectChatProject?: (projectId: string | null) => void;
  readonly onCreateChatProject?: () => void;
  readonly composerValue: string;
  readonly chatMode?: ChatModePreference;
  readonly suggestedChatMode?: ChatMode;
  readonly activeOrchestration?: OrchestrationSummaryViewV1;
  readonly backgroundRunsCount?: number;
  readonly currencyDisplay?: ResolvedCurrencyCode;
  readonly agentsSidebarOpen?: boolean;
  readonly modelOptions: readonly ModelOption[];
  readonly selectedModelValue: string;
  readonly sensitivity: InputSensitivity;
  readonly attachedFiles: readonly WorkspaceFileSummaryView[];
  readonly excludedFileIds?: readonly string[];
  readonly excludeMemory?: boolean;
  readonly mentionableFiles: readonly WorkspaceFileSummaryView[];
  readonly mentionableProjects: readonly {
    readonly id: string;
    readonly name: string;
  }[];
  readonly pastedImages: readonly PastedImageItem[];
  readonly preflight: ChatPreflightResultView | null;
  readonly statusMessage: string | null;
  readonly skillSlashCommands?: readonly {
    readonly cmd: string;
    readonly hint: string;
  }[];
  readonly onComposerChange: (value: string) => void;
  readonly onChatModeChange?: (mode: ChatModePreference) => void;
  readonly onToggleAgentsSidebar?: () => void;
  readonly onCloseAgentsSidebar?: () => void;
  readonly onGoalControlUpdated?: (
    messageId: string,
    nextOrchestration: OrchestrationSummaryViewV1,
    previousOrchestration: OrchestrationSummaryViewV1,
  ) => void;
  readonly onOpenCompare?: () => void;
  readonly onOpenMissionControl?: () => void;
  readonly onOpenProjects?: () => void;
  readonly privacyMode?: ChatPrivacyMode;
  readonly googleWorkspaceIsolated?: boolean;
  readonly incognitoLocalOnly?: boolean;
  readonly hasPreviousRegularDraft?: boolean;
  readonly onBringPreviousRegularDraft?: () => void;
  readonly onStartIncognito?: () => void;
  readonly onMoveChatToProject?: (
    conversationId: string,
    projectId: string | null,
  ) => Promise<void> | void;
  readonly onMoveChatToPrivate?: (
    conversationId: string,
  ) => Promise<void> | void;
  readonly onToggleIncognitoLocalOnly?: (localOnly: boolean) => void;
  readonly onClearAndExitIncognito?: () => void;
  readonly onLockVault?: () => void;
  readonly onApprovePlan?: (planSummary: string) => void;
  readonly onBranchFromMessage?: (messageId: string) => void;
  readonly onOpenArtifact?: (artifact: InteractiveArtifactPayload) => void;
  readonly onSelectModel: (value: string) => void;
  readonly onSelectSensitivity: (value: InputSensitivity) => void;
  readonly onSend: (overridePrompt?: string) => void;
  readonly onStop: () => void;
  readonly onRefreshRunStatus?: () => void;
  readonly onStopDetachedRun?: (runId: string) => Promise<void>;
  readonly onSteer: (note: string) => Promise<boolean> | boolean;
  readonly onRetry: (runId: string, chatMode?: ChatMode) => void;
  readonly onEnableConfidentialAndRetry?: (
    retryRunId?: string,
    previousPrompt?: string,
    blockedProfileId?: string,
    chatMode?: ChatMode,
  ) => Promise<void> | void;
  readonly onConnectAi?: () => void;
  readonly onOpenModelsSettings?: () => void;
  /** Asks a question again in place of `messageId`, keeping both versions. */
  readonly onRegenerate: (
    prompt: string,
    chatMode?: ChatMode,
    messageId?: string,
  ) => void;
  readonly onReconciliationResolved?: (
    messageId: string,
    workPackageId: string,
    resolution: "committed" | "failed",
  ) => void;
  readonly onPickFile: () => void;
  readonly onDropFiles: (files: readonly File[]) => void;
  readonly onRemoveFile: (fileId: string) => void;
  readonly onPasteImages: (files: readonly File[]) => void;
  readonly onRemovePastedImage: (id: string) => void;
  readonly onToggleExcludeFile?: (fileId: string) => void;
  readonly onToggleExcludeMemory?: (exclude: boolean) => void;
  readonly onOpenCodeView?: () => void;
  readonly onOpenCodeReference?: (filePath: string, line?: number) => void;
  readonly onOpenConnections?: () => void;
  readonly onDecideApproval: (
    approval: PendingApprovalItem,
    decision: ApprovalDecisionKindView,
    commandPattern?: string,
  ) => Promise<void> | void;
  readonly onJumpToConversation: (conversationId: string) => void;
  readonly onOpenDrawer: (
    kind:
      "artifact" | "browser" | "code" | "decisions" | "sources" | "work_studio",
    options?: {
      readonly selectedId?: string;
      readonly title?: string;
      readonly payload?: unknown;
    },
  ) => void;
  readonly onCloseDrawer: () => void;
  readonly onOpenLink: (url: string) => void;
  readonly onArtifactAction: (
    action: "open" | "save",
    artifact: RichArtifactRef,
  ) => void;
  readonly onSaveDecision: (input: {
    readonly title: string;
    readonly decision: string;
    readonly rationale: string;
  }) => Promise<void> | void;
  readonly onUpdateDecision?: (input: {
    readonly id: string;
    readonly projectId: string;
    readonly status: "active" | "superseded";
    readonly title: string;
    readonly decision: string;
    readonly rationale: string;
  }) => Promise<void> | void;
  readonly onDeleteDecision: (id: string) => Promise<void> | void;
  readonly onSlashAction: (command: string) => void;
  readonly recentReturnConversation?: {
    readonly id: string;
    readonly title: string;
    readonly updatedAt?: string;
  } | null;
  readonly recentReturnArtifact?: DesktopArtifactView | null;
  readonly pendingApprovalCount?: number;
  readonly onResumeConversation?: (conversationId: string) => void;
  readonly onOpenReturnArtifact?: (artifact: DesktopArtifactView) => void;
  readonly openOfflineExampleToken?: number;
  readonly onNewChat?: () => void;
}

export function ChatView({
  conversationId,
  conversationTitle,
  activeProjectId = null,
  activeProjectName,
  messages: allMessages,
  isStreaming,
  currentApprovals,
  otherChatApprovals,
  drawer,
  decisions,
  codePane,
  onCodingFolderSelected,
  onSelectChatProject,
  onCreateChatProject,
  composerValue,
  chatMode = "auto",
  suggestedChatMode = "ask",
  activeOrchestration,
  backgroundRunsCount = 0,
  currencyDisplay = "USD",
  agentsSidebarOpen = false,
  modelOptions,
  selectedModelValue,
  sensitivity,
  attachedFiles,
  excludedFileIds,
  excludeMemory,
  mentionableFiles,
  mentionableProjects,
  pastedImages,
  preflight,
  statusMessage,
  skillSlashCommands,
  onComposerChange,
  onChatModeChange,
  onToggleAgentsSidebar,
  onCloseAgentsSidebar,
  onGoalControlUpdated,
  onOpenCompare,
  onOpenMissionControl,
  onOpenProjects,
  privacyMode = "standard",
  googleWorkspaceIsolated = false,
  incognitoLocalOnly = false,
  hasPreviousRegularDraft = false,
  onBringPreviousRegularDraft,
  onStartIncognito,
  onMoveChatToProject,
  onMoveChatToPrivate,
  onToggleIncognitoLocalOnly,
  onClearAndExitIncognito,
  onLockVault,
  onApprovePlan,
  onBranchFromMessage,
  onOpenArtifact,
  onSelectModel,
  onSelectSensitivity,
  onSend,
  onStop,
  onRefreshRunStatus,
  onStopDetachedRun,
  onSteer,
  onRetry,
  onEnableConfidentialAndRetry,
  onConnectAi,
  onOpenModelsSettings,
  onRegenerate,
  onReconciliationResolved,
  onPickFile,
  onDropFiles,
  onRemoveFile,
  onPasteImages,
  onRemovePastedImage,
  onToggleExcludeFile,
  onToggleExcludeMemory,
  onOpenCodeView,
  onOpenCodeReference,
  onOpenConnections,
  onDecideApproval,
  onJumpToConversation,
  onOpenDrawer,
  onCloseDrawer,
  onOpenLink,
  onArtifactAction,
  onSaveDecision,
  onUpdateDecision,
  onDeleteDecision,
  onSlashAction,
  recentReturnConversation = null,
  recentReturnArtifact = null,
  pendingApprovalCount = 0,
  onResumeConversation,
  onOpenReturnArtifact,
  openOfflineExampleToken = 0,
  onNewChat,
}: ChatViewProps) {
  const chosenTurn = useChatStore((state) =>
    conversationId ? state.shownTurns[conversationId] : undefined,
  );
  const { messages, versions } = useMemo(
    () => chatVersions(allMessages, chosenTurn),
    [allMessages, chosenTurn],
  );
  const [showOfflineExample, setShowOfflineExample] = useState(false);
  const [showAllStarters, setShowAllStarters] = useState(false);
  useEffect(() => {
    if (openOfflineExampleToken > 0) {
      setShowOfflineExample(true);
    }
  }, [openOfflineExampleToken]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [browserStatus, setBrowserStatus] =
    useState<BrowserControlStatusView | null>(null);
  const [browserBusy, setBrowserBusy] = useState(false);
  const [stoppingBrowser, setStoppingBrowser] = useState(false);
  const [previewArtifact, setPreviewArtifact] =
    useState<PreviewableArtifactV1 | null>(null);
  const [previewSourceRef, setPreviewSourceRef] =
    useState<RichArtifactRef | null>(null);
  const [moveMenuOpen, setMoveMenuOpen] = useState(false);
  const [moveMenuSection, setMoveMenuSection] = useState<
    "confirm_private" | "projects" | "root"
  >("root");
  const [moveBusy, setMoveBusy] = useState(false);
  const moveTriggerRef = useRef<HTMLButtonElement | null>(null);
  const movePopoverRef = useRef<HTMLDivElement | null>(null);
  // One "Details" menu holds the side panels that are not live activity:
  // Sources always, Decisions and Workspace only inside a project.
  const [detailsMenuOpen, setDetailsMenuOpen] = useState(false);
  const detailsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const detailsMenuRef = useRef<HTMLDivElement | null>(null);
  const [chatSearchOpen, setChatSearchOpen] = useState(false);
  const [chatSearchQuery, setChatSearchQuery] = useState("");
  const [chatSearchIndex, setChatSearchIndex] = useState(0);
  const chatSearchInputRef = useRef<HTMLInputElement | null>(null);
  const [pendingMemoryPrompts, setPendingMemoryPrompts] = useState<
    readonly SensitiveMemoryPromptItem[]
  >([]);
  const [standaloneSavedByConv, setStandaloneSavedByConv] = useState<
    Readonly<Record<string, readonly RichMemorySavedItem[]>>
  >({});

  useEffect(() => {
    let cancelled = false;
    const listPending =
      window.teyrin?.memory?.listPending ?? window.teyrin?.memoryListPending;
    if (typeof listPending === "function") {
      void listPending()
        .then((items) => {
          if (cancelled || !Array.isArray(items)) return;
          setPendingMemoryPrompts((prev) => {
            const byId = new Map<string, SensitiveMemoryPromptItem>();
            for (const item of prev) byId.set(item.pendingId, item);
            for (const item of items) {
              if (!item?.pendingId || !item.text) continue;
              byId.set(item.pendingId, {
                ...(item.conversationId
                  ? { conversationId: item.conversationId }
                  : {}),
                ...(item.messageHash ? { messageHash: item.messageHash } : {}),
                pendingId: item.pendingId,
                ...(item.reason ? { reason: item.reason } : {}),
                scope:
                  item.scope === "workspace_private"
                    ? "workspace_private"
                    : "user_private",
                text: item.text,
              });
            }
            return [...byId.values()];
          });
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [conversationId]);

  useEffect(() => {
    const subscribeNotice =
      window.teyrin?.memory?.onMemoryNotice ??
      window.teyrin?.memory?.onNotice ??
      window.teyrin?.onMemoryNotice;
    if (typeof subscribeNotice !== "function") return undefined;
    return subscribeNotice((rawNotice) => {
      if (!rawNotice || typeof rawNotice !== "object") return;
      const notice = rawNotice as MemoryNoticeEventView;
      const text = typeof notice.text === "string" ? notice.text.trim() : "";
      if (!text) return;
      if (notice.kind === "ask_sensitive") {
        const pendingId =
          typeof notice.pendingId === "string" && notice.pendingId.trim()
            ? notice.pendingId.trim()
            : `pend_${Date.now()}`;
        setPendingMemoryPrompts((prev) => {
          if (prev.some((p) => p.pendingId === pendingId)) return prev;
          return [
            ...prev,
            {
              ...(notice.conversationId
                ? { conversationId: notice.conversationId }
                : {}),
              ...(notice.messageHash
                ? { messageHash: notice.messageHash }
                : {}),
              pendingId,
              ...(notice.reason ? { reason: notice.reason } : {}),
              scope: "user_private",
              text,
            },
          ];
        });
        return;
      }
      if (notice.kind === "saved") {
        const recordId =
          typeof notice.recordId === "string" && notice.recordId.trim()
            ? notice.recordId.trim()
            : "";
        if (!recordId) return;
        const savedItem: RichMemorySavedItem = {
          action: notice.action ?? "added",
          ...(notice.messageHash ? { messageHash: notice.messageHash } : {}),
          recordId,
          scope: "user_private",
          ...(Array.isArray(notice.supersededIds) &&
          notice.supersededIds.length > 0
            ? { supersededIds: notice.supersededIds }
            : {}),
          text,
        };
        const targetConvId =
          notice.conversationId ??
          chatStore.getState().activeConversationId ??
          "__active__";
        const attached =
          targetConvId !== "__active__" &&
          chatStore.appendSavedMemoryNotice(targetConvId, savedItem);
        if (!attached) {
          setStandaloneSavedByConv((prev) => {
            const existing = prev[targetConvId] ?? [];
            const idx = existing.findIndex((e) => e.recordId === recordId);
            const nextList =
              idx >= 0
                ? existing.map((e, i) => (i === idx ? savedItem : e))
                : [...existing, savedItem];
            return { ...prev, [targetConvId]: nextList };
          });
        }
      }
    });
  }, []);

  const visiblePendingPrompts = useMemo(
    () =>
      pendingMemoryPrompts.filter(
        (item) =>
          !item.conversationId ||
          !conversationId ||
          item.conversationId === conversationId,
      ),
    [pendingMemoryPrompts, conversationId],
  );
  const visibleStandaloneSaved = useMemo(
    () => standaloneSavedByConv[conversationId ?? "__active__"] ?? [],
    [standaloneSavedByConv, conversationId],
  );

  const normalizedChatSearch = chatSearchQuery.trim().toLowerCase();
  const matchedMessageIds = useMemo(() => {
    if (!chatSearchOpen || !normalizedChatSearch) return [] as string[];
    const matches: string[] = [];
    for (const msg of messages) {
      const haystack = [
        msg.content,
        msg.thinking ?? "",
        ...(msg.artifacts ?? []).map((a) => a.title),
      ]
        .join("\n")
        .toLowerCase();
      if (haystack.includes(normalizedChatSearch)) {
        matches.push(msg.id);
      }
    }
    return matches;
  }, [chatSearchOpen, messages, normalizedChatSearch]);
  const matchedMessageIdSet = useMemo(
    () => new Set(matchedMessageIds),
    [matchedMessageIds],
  );
  const activeMatchedMessageId =
    matchedMessageIds.length > 0
      ? matchedMessageIds[chatSearchIndex % matchedMessageIds.length]
      : undefined;

  // Reset in-chat search cleanly when switching conversations.
  useEffect(() => {
    setChatSearchOpen(false);
    setChatSearchQuery("");
    setChatSearchIndex(0);
  }, [conversationId]);

  // Global Cmd+F / Ctrl+F opens Search in chat; Escape closes it in capture
  // phase so pressing Escape never also stops an active streaming reply.
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && chatSearchOpen) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setChatSearchOpen(false);
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f" &&
        messages.length > 0
      ) {
        event.preventDefault();
        setChatSearchOpen(true);
        window.requestAnimationFrame(() => {
          chatSearchInputRef.current?.focus();
          chatSearchInputRef.current?.select();
        });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [chatSearchOpen, messages.length]);

  // Highlight matched words inside messages using the native CSS Custom
  // Highlight API so markdown DOM and selection stay untouched.
  useEffect(() => {
    type HighlightRegistryLike = {
      delete: (name: string) => void;
      set: (name: string, value: unknown) => void;
    };
    type HighlightCtor = new (...ranges: Range[]) => unknown;
    const cssObj = globalThis.CSS as
      (typeof CSS & { highlights?: HighlightRegistryLike }) | undefined;
    const HighlightClass = (
      globalThis as unknown as { Highlight?: HighlightCtor }
    ).Highlight;
    const registry = cssObj?.highlights;
    if (!registry || typeof HighlightClass !== "function") return;
    const clear = () => {
      registry.delete("chat-find-match");
      registry.delete("chat-find-current");
    };
    if (!chatSearchOpen || !normalizedChatSearch || !scrollRef.current) {
      clear();
      return;
    }
    const allRanges: Range[] = [];
    const currentRanges: Range[] = [];
    const containers = scrollRef.current.querySelectorAll<HTMLElement>(
      "[data-chat-message-id]",
    );
    const needleLen = normalizedChatSearch.length;
    for (const container of containers) {
      const msgId = container.getAttribute("data-chat-message-id");
      if (!msgId || !matchedMessageIdSet.has(msgId)) continue;
      const isCurrent = msgId === activeMatchedMessageId;
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        const text = node.textContent;
        if (text) {
          const lower = text.toLowerCase();
          let offset = lower.indexOf(normalizedChatSearch);
          while (offset >= 0 && allRanges.length < 500) {
            const range = document.createRange();
            range.setStart(node, offset);
            range.setEnd(node, offset + needleLen);
            if (isCurrent) {
              currentRanges.push(range);
            } else {
              allRanges.push(range);
            }
            offset = lower.indexOf(normalizedChatSearch, offset + needleLen);
          }
        }
        node = walker.nextNode();
      }
    }
    if (allRanges.length > 0) {
      registry.set("chat-find-match", new HighlightClass(...allRanges));
    } else {
      registry.delete("chat-find-match");
    }
    if (currentRanges.length > 0) {
      registry.set("chat-find-current", new HighlightClass(...currentRanges));
    } else {
      registry.delete("chat-find-current");
    }
    return clear;
  }, [
    activeMatchedMessageId,
    chatSearchOpen,
    matchedMessageIdSet,
    messages,
    normalizedChatSearch,
  ]);

  useEffect(() => {
    if (!activeMatchedMessageId || !scrollRef.current) return;
    const node = scrollRef.current.querySelector(
      `[data-chat-message-id="${CSS.escape(activeMatchedMessageId)}"]`,
    );
    node?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [activeMatchedMessageId]);

  useEffect(() => {
    if (!detailsMenuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (detailsMenuRef.current?.contains(target)) return;
      if (detailsTriggerRef.current?.contains(target)) return;
      setDetailsMenuOpen(false);
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setDetailsMenuOpen(false);
      window.requestAnimationFrame(() => detailsTriggerRef.current?.focus());
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [detailsMenuOpen]);

  useEffect(() => {
    setMoveMenuOpen(false);
    setMoveMenuSection("root");
  }, [conversationId, privacyMode]);

  useEffect(() => {
    if (!moveMenuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (movePopoverRef.current?.contains(target)) return;
      if (moveTriggerRef.current?.contains(target)) return;
      setMoveMenuOpen(false);
      setMoveMenuSection("root");
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMoveMenuOpen(false);
        setMoveMenuSection("root");
        window.requestAnimationFrame(() => {
          moveTriggerRef.current?.focus();
        });
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [moveMenuOpen]);

  useEffect(() => {
    if (!moveMenuOpen) return;
    const first = movePopoverRef.current?.querySelector<HTMLButtonElement>(
      "button:not(:disabled)",
    );
    first?.focus();
  }, [moveMenuOpen, moveMenuSection]);

  function handleMovePopoverKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const container = movePopoverRef.current;
    if (!container) return;
    const items = [
      ...container.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
    ];
    if (items.length === 0) return;
    event.preventDefault();
    const currentIndex = items.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex =
      currentIndex < 0
        ? 0
        : (currentIndex + delta + items.length) % items.length;
    items[nextIndex]?.focus();
  }

  async function handleHeaderMoveToProject(projectId: string | null) {
    if (!conversationId || !onMoveChatToProject) return;
    setMoveBusy(true);
    try {
      await onMoveChatToProject(conversationId, projectId);
      setMoveMenuOpen(false);
      setMoveMenuSection("root");
    } finally {
      setMoveBusy(false);
    }
  }

  async function handleHeaderMoveToPrivate() {
    if (!conversationId || !onMoveChatToPrivate) return;
    setMoveBusy(true);
    try {
      await onMoveChatToPrivate(conversationId);
      setMoveMenuOpen(false);
      setMoveMenuSection("root");
    } finally {
      setMoveBusy(false);
    }
  }

  async function openRichArtifactPreview(
    artifact: RichArtifactRef,
    initialPage?: number,
    previewPages?: readonly ArtifactPreviewPageV1[],
  ) {
    setPreviewSourceRef(artifact);
    const fallbackKind =
      artifact.format === "pdf"
        ? "pdf"
        : artifact.format === "png"
          ? "image"
          : artifact.format === "xlsx"
            ? "spreadsheet"
            : artifact.format === "pptx"
              ? "presentation"
              : artifact.format === "xml"
                ? "xml"
                : artifact.format === "docx"
                  ? "document"
                  : "structured";
    const fallbackFileName = formatArtifactDisplayFilename(
      artifact.title,
      artifact.format,
    );
    setPreviewArtifact({
      ...(artifact.previewDataUrl ? { dataUrl: artifact.previewDataUrl } : {}),
      fileName: fallbackFileName,
      id: artifact.artifactId,
      ...(initialPage !== undefined ? { initialPage } : {}),
      kind: fallbackKind,
      ...(previewPages && previewPages.length > 0 ? { previewPages } : {}),
    });
    try {
      const loaded = await window.teyrin?.artifact?.preview?.(
        artifact.artifactId,
      );
      if (loaded) {
        setPreviewArtifact({
          ...(loaded.dataUrl
            ? { dataUrl: loaded.dataUrl }
            : artifact.previewDataUrl
              ? { dataUrl: artifact.previewDataUrl }
              : {}),
          fileName: formatArtifactDisplayFilename(
            loaded.fileName,
            artifact.format,
          ),
          id: loaded.artifactId,
          ...(initialPage !== undefined ? { initialPage } : {}),
          kind: loaded.kind,
          mimeType: loaded.mimeType,
          ...(previewPages && previewPages.length > 0 ? { previewPages } : {}),
          ...(loaded.previewText ? { previewText: loaded.previewText } : {}),
        });
      }
    } catch {
      // Keep fallback preview already shown.
    }
  }

  useEffect(() => {
    const bridge = getBrowserControlBridge();
    if (!bridge) return;
    let active = true;
    if (bridge.getStatus) {
      void bridge
        .getStatus()
        .then((next) => {
          if (active) setBrowserStatus(next);
        })
        .catch(() => undefined);
    }
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = bridge.onStatus?.((next) => {
      if (!active) return;
      setBrowserStatus(next);
      // Another chat may be the one using it, so go by what the browser does.
      setBrowserBusy(next.active);
      clearTimeout(quiet);
      quiet = setTimeout(() => setBrowserBusy(false), BROWSER_QUIET_MS);
    });
    return () => {
      active = false;
      clearTimeout(quiet);
      unsubscribe?.();
    };
  }, []);

  // Bring the browser into view when Teyrin starts using it. A code workspace
  // that is already open shows it in its own Browser tab instead.
  const openDrawer = useRef(onOpenDrawer);
  const drawerKind = useRef(drawer.kind);
  useEffect(() => {
    openDrawer.current = onOpenDrawer;
    drawerKind.current = drawer.kind;
  });
  useEffect(() => {
    let driven = false;
    return window.teyrin?.browserPane?.onChanged((next) => {
      if (next.controlled && !driven && drawerKind.current !== "code") {
        openDrawer.current("browser", { title: "Browser" });
      }
      driven = next.controlled;
    });
  }, []);

  async function handleStopBrowser() {
    const bridge = getBrowserControlBridge();
    if (!bridge?.stop) return;
    setStoppingBrowser(true);
    try {
      await bridge.stop();
      setBrowserStatus((prev) => (prev ? { ...prev, active: false } : null));
    } finally {
      setStoppingBrowser(false);
    }
  }
  const latestAssistantText = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const candidate = messages[index];
      if (candidate?.role === "assistant" && candidate.content.trim()) {
        return candidate.content;
      }
    }
    return "";
  }, [messages]);
  const voiceLocalOnly =
    sensitivity === "restricted" ||
    (privacyMode === "incognito" && incognitoLocalOnly);

  const allCitations = useMemo<readonly RichCitation[]>(() => {
    const out: RichCitation[] = [];
    for (const msg of messages) {
      if (!msg.citations) continue;
      for (const cite of msg.citations) {
        if (
          !out.some((c) => c.locator === cite.locator && c.title === cite.title)
        ) {
          out.push(cite);
        }
      }
    }
    return out;
  }, [messages]);

  const agentSnapshot = useMemo(
    () => deriveAgentSidebarSnapshot(messages, isStreaming),
    [messages, isStreaming],
  );
  const showGoogleWorkspaceIsolationBadge = useMemo(() => {
    if (googleWorkspaceIsolated) return true;
    const googleTools = new Set([
      "gmail.search",
      "gmail.read",
      "gmail.create_draft",
      "gmail.send",
      "calendar.list_events",
      "calendar.create_event",
      "drive.search",
      "drive.read",
    ]);
    return messages.some((msg) =>
      (msg.toolSteps ?? []).some((step) =>
        googleTools.has((step.name ?? "").trim().toLowerCase()),
      ),
    );
  }, [googleWorkspaceIsolated, messages]);

  const contentSignature = useMemo(() => {
    const last = messages.at(-1);
    return `${messages.length}:${last?.content.length ?? 0}:${last?.thinking?.length ?? 0}:${last?.toolSteps?.length ?? 0}:${last?.memorySaved?.length ?? 0}:${last?.memoryUsed?.length ?? 0}:${last?.orchestration?.status ?? ""}:${last?.orchestration?.localAttempts ?? 0}:${last?.orchestration?.checks?.length ?? 0}:${last?.orchestration?.goalSteps?.length ?? 0}:${last?.orchestration?.completedSteps ?? 0}:${last?.orchestration?.pausedReason ?? ""}:${last?.orchestration?.agents?.length ?? 0}:${currentApprovals.length}:${visiblePendingPrompts.length}:${visibleStandaloneSaved.length}`;
  }, [
    messages,
    currentApprovals.length,
    visiblePendingPrompts.length,
    visibleStandaloneSaved.length,
  ]);

  useEffect(() => {
    autoScrollRef.current = true;
    setShowJumpLatest(false);
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [conversationId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (autoScrollRef.current && !isStreaming) {
      el.scrollTop = el.scrollHeight;
      setShowJumpLatest(false);
    }
  }, [contentSignature, isStreaming]);

  // Sending always shows the new message, wherever the reader had got to.
  const lastOwnMessageId = messages.findLast(
    (message) => message.role === "user",
  )?.id;
  const seenOwnMessage = useRef({ conversationId, id: lastOwnMessageId });
  useEffect(() => {
    const seen = seenOwnMessage.current;
    seenOwnMessage.current = { conversationId, id: lastOwnMessageId };
    if (!lastOwnMessageId || seen.id === lastOwnMessageId) return;
    autoScrollRef.current = true;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    setShowJumpLatest(false);
  }, [conversationId, lastOwnMessageId]);

  // Pictures, diagrams and file previews arrive just after the words. Until
  // the reader does something, stay with the end instead of leaving it below.
  useEffect(() => {
    const el = scrollRef.current;
    if (
      !el ||
      isStreaming ||
      !autoScrollRef.current ||
      typeof ResizeObserver !== "function"
    ) {
      return;
    }
    const observer = new ResizeObserver(() => {
      if (!autoScrollRef.current) return;
      el.scrollTop = el.scrollHeight;
      setShowJumpLatest(false);
    });
    observer.observe(el.firstElementChild ?? el);
    const stop = () => observer.disconnect();
    const timer = window.setTimeout(stop, 6_000);
    const signs = ["wheel", "pointerdown", "keydown", "touchstart"] as const;
    for (const sign of signs) {
      el.addEventListener(sign, stop, { once: true, passive: true });
    }
    return () => {
      stop();
      window.clearTimeout(timer);
      for (const sign of signs) el.removeEventListener(sign, stop);
    };
  }, [conversationId, contentSignature, isStreaming]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !isStreaming) return;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let rafId = 0;

    const easeToBottom = () => {
      rafId = 0;
      if (!autoScrollRef.current) return;
      const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (remaining <= 1) return;
      if (reduced || remaining > 480) {
        el.scrollTop = el.scrollHeight;
        setShowJumpLatest(false);
        return;
      }
      el.scrollTop += Math.max(2, Math.ceil(remaining * 0.35));
      setShowJumpLatest(false);
      if (el.scrollHeight - el.scrollTop - el.clientHeight > 1) {
        rafId = window.requestAnimationFrame(easeToBottom);
      }
    };

    const scheduleEase = () => {
      if (!autoScrollRef.current || rafId !== 0) return;
      if (reduced) {
        el.scrollTop = el.scrollHeight;
        setShowJumpLatest(false);
        return;
      }
      rafId = window.requestAnimationFrame(easeToBottom);
    };

    const observedTarget = el.firstElementChild ?? el;
    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(scheduleEase)
        : null;
    observer?.observe(observedTarget);
    scheduleEase();

    return () => {
      observer?.disconnect();
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [contentSignature, isStreaming]);

  function handleScroll() {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom < 64;
    // Content growing below is not the reader leaving; only going up is.
    const wentUp = el.scrollTop < lastScrollTopRef.current - 1;
    lastScrollTopRef.current = el.scrollTop;
    if (!nearBottom && !wentUp && autoScrollRef.current) return;
    autoScrollRef.current = nearBottom;
    setShowJumpLatest(!nearBottom && messages.length > 0);
  }

  function jumpToLatest() {
    const el = scrollRef.current;
    if (!el) return;
    autoScrollRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setShowJumpLatest(false);
  }

  const [folderPickerBusy, setFolderPickerBusy] = useState(false);
  const [folderPickerError, setFolderPickerError] = useState("");
  const latestDraft = useRef(composerValue);
  latestDraft.current = composerValue;
  const activeCodeWorkspace =
    privacyMode === "standard" &&
    codePane?.activeWorkspace?.projectId === (activeProjectId ?? undefined)
      ? (codePane?.activeWorkspace ?? null)
      : null;
  const scopedCodePane = activeCodeWorkspace ? codePane : undefined;
  const codeApi = window.teyrin?.code;
  async function seePage(workspaceId: string, madePage: string) {
    setFolderPickerError("");
    try {
      await codeApi?.seePage?.(workspaceId, madePage);
      onOpenDrawer("browser", { title: "Browser" });
    } catch (error) {
      setFolderPickerError(
        errorMessage(error, "Teyrin could not show that page. Try again."),
      );
    }
  }
  const lastMessage = messages.at(-1);
  const detachedRunId =
    privacyMode === "standard" && !isStreaming && lastMessage?.streaming
      ? lastMessage.runId
      : undefined;
  async function chooseCodingFolder() {
    if (!codeApi || folderPickerBusy) return;
    setFolderPickerBusy(true);
    setFolderPickerError("");
    try {
      const workspace = await codeApi.openFolder(activeProjectId);
      if (workspace) onCodingFolderSelected?.(workspace.id);
    } catch (error) {
      setFolderPickerError(
        error instanceof Error
          ? error.message
          : "Could not open the coding folder.",
      );
    } finally {
      setFolderPickerBusy(false);
    }
  }
  const isEmptyChat = messages.length === 0 && currentApprovals.length === 0;
  const showWorkPanel = Boolean(agentsSidebarOpen && drawer.kind === "none");
  const recentArtifacts = [
    ...new Map(
      messages
        .flatMap((message) => message.artifacts ?? [])
        .map((artifact) => [artifact.artifactId, artifact] as const),
    ).values(),
  ].reverse();
  // The welcome screen and an unanswered message each offer this already.
  const offersConnectAi =
    preflight?.noAiConnected === true &&
    (messages.length === 0 || lastMessage?.error !== undefined);
  const composerNode = (
    <Composer
      activeOrchestration={activeOrchestration}
      attachedFiles={attachedFiles}
      chatMode={chatMode}
      incognitoLocalOnly={incognitoLocalOnly}
      onToggleIncognitoLocalOnly={onToggleIncognitoLocalOnly}
      privacyMode={privacyMode}
      suggestedChatMode={suggestedChatMode}
      excludeMemory={excludeMemory}
      excludedFileIds={excludedFileIds}
      isStreaming={isStreaming}
      mentionableFiles={mentionableFiles}
      mentionableProjects={mentionableProjects}
      modelOptions={modelOptions}
      onChange={onComposerChange}
      workingFolderLabel={activeCodeWorkspace?.name}
      workingBranch={activeCodeWorkspace ? codePane?.branch : undefined}
      workingInWorktree={activeCodeWorkspace?.source.kind === "worktree"}
      chatProjectId={activeProjectId}
      onSelectChatProject={
        privacyMode === "standard" && !conversationId
          ? onSelectChatProject
          : undefined
      }
      onCreateChatProject={
        privacyMode === "standard" && !conversationId
          ? onCreateChatProject
          : undefined
      }
      onRemoveWorkingFolder={
        privacyMode === "standard" &&
        activeCodeWorkspace &&
        onCodingFolderSelected
          ? () => onCodingFolderSelected(null)
          : undefined
      }
      onChooseWorkingFolder={
        privacyMode === "standard" && codeApi?.openFolder
          ? () => void chooseCodingFolder()
          : undefined
      }
      onChatModeChange={onChatModeChange}
      onDropFiles={onDropFiles}
      onOpenCompare={onOpenCompare}
      onOpenVoice={() => setVoiceOpen(true)}
      onConnectAi={onConnectAi}
      onOpenModelsSettings={onOpenModelsSettings}
      onPasteImages={onPasteImages}
      onPickFile={onPickFile}
      onRemoveFile={onRemoveFile}
      onRemovePastedImage={onRemovePastedImage}
      onSelectModel={onSelectModel}
      onSelectSensitivity={onSelectSensitivity}
      onSlashAction={onSlashAction}
      onSteer={onSteer}
      onStop={onStop}
      onSubmit={() => onSend()}
      onToggleExcludeFile={onToggleExcludeFile}
      onToggleExcludeMemory={onToggleExcludeMemory}
      pastedImages={pastedImages}
      preflight={offersConnectAi ? null : preflight}
      selectedModelValue={selectedModelValue}
      sensitivity={sensitivity}
      skillSlashCommands={skillSlashCommands}
      statusMessage={statusMessage}
      value={composerValue}
    />
  );

  return (
    <div className="chat-workspace">
      <div className="chat-column">
        <header className="chat-topbar">
          <div className="chat-topbar__left">
            <h2 className="chat-topbar__title">{conversationTitle}</h2>
            {privacyMode === "vault" && (
              <span className="pill pill--accent private-vault-badge">
                <Icon name="lock" />
                <span>Private Vault</span>
              </span>
            )}
            {showGoogleWorkspaceIsolationBadge && (
              <span
                aria-label="Google Workspace protected. Non-training or zero-retention models only."
                className="pill pill--accent google-protected-badge"
                data-testid="chat-google-workspace-isolation-badge"
                title="Google Workspace Limited Use isolation is active for this chat. Only local offline models (Ollama), OpenRouter with forced Zero Data Retention, Anthropic/OpenAI commercial APIs, or Teyrin zero-retention plan models may answer. Nothing from this chat is saved to memory or Cloud Sync."
              >
                <Icon name="lock" />
                <span>Google protected</span>
              </span>
            )}
            {activeProjectName &&
              privacyMode === "standard" &&
              !activeCodeWorkspace && (
                <span className="pill pill--accent">{activeProjectName}</span>
              )}
            {activeCodeWorkspace && privacyMode === "standard" && (
              <div aria-label="Active folder" className="chat-folder">
                <Icon name="folder" />
                <span className="chat-folder__name">
                  {activeCodeWorkspace.name}
                </span>
                {codePane?.branch && (
                  <span className="chat-folder__branch">{codePane.branch}</span>
                )}
                {/* Only news is worth the space: being up to date is not. */}
                {codePane?.remoteStatus &&
                  !QUIET_REMOTE_STATES.has(codePane.remoteStatus.status) && (
                    <CodeRemoteStatusPill
                      busy={codePane.busy}
                      checking={codePane.remoteChecking}
                      compact
                      onOpenConnections={onOpenConnections}
                      onPullLatest={
                        codeApi?.pull
                          ? () => void codePane.pullLatest()
                          : undefined
                      }
                      remoteStatus={codePane.remoteStatus}
                    />
                  )}
              </div>
            )}
          </div>
          <div className="chat-topbar__right">
            {activeCodeWorkspace && privacyMode === "standard" && (
              <button
                aria-label="Open changes"
                aria-pressed={drawer.kind === "code"}
                className={
                  drawer.kind === "code"
                    ? "text-button chat-topbar__agents-btn--active"
                    : "text-button"
                }
                onClick={() =>
                  drawer.kind === "code"
                    ? onCloseDrawer()
                    : onOpenDrawer("code", {
                        title: `Changes · ${activeCodeWorkspace.name}`,
                      })
                }
                type="button"
              >
                <Icon name="code" />
                <span>
                  Changes
                  {codePane && codePane.changedFilesCount > 0
                    ? ` (${codePane.changedFilesCount})`
                    : ""}
                </span>
              </button>
            )}
            {privacyMode === "standard" &&
              conversationId &&
              (onMoveChatToProject || onMoveChatToPrivate) && (
                <button
                  aria-expanded={moveMenuOpen}
                  aria-haspopup="menu"
                  aria-label="Move chat"
                  className="text-button"
                  data-testid="chat-header-move-btn"
                  onClick={() => {
                    setMoveMenuOpen((prev) => !prev);
                    setMoveMenuSection("root");
                  }}
                  ref={moveTriggerRef}
                  title="Move chat to a project or Private Vault"
                  type="button"
                >
                  <Icon name="folder" />
                  <span>Move</span>
                </button>
              )}
            {privacyMode === "standard" && isEmptyChat && onStartIncognito && (
              <button
                aria-label="Start Incognito chat"
                className="text-button"
                onClick={onStartIncognito}
                title={`Incognito chat (${primaryModLabel()}+Shift+N)`}
                type="button"
              >
                <Icon name="incognito" />
                <span>Incognito</span>
              </button>
            )}
            {privacyMode === "vault" && onLockVault && (
              <button
                aria-label="Lock Private Vault"
                className="text-button"
                onClick={onLockVault}
                title="Lock the Private Vault"
                type="button"
              >
                <Icon name="lock" />
                <span>Lock</span>
              </button>
            )}
            {!isEmptyChat && (
              <button
                aria-expanded={chatSearchOpen}
                aria-label="Search in chat"
                className={
                  chatSearchOpen
                    ? "text-button chat-topbar__agents-btn chat-topbar__agents-btn--active"
                    : "text-button"
                }
                data-testid="chat-header-find-btn"
                onClick={() => {
                  setChatSearchOpen((prev) => {
                    const next = !prev;
                    if (next) {
                      window.requestAnimationFrame(() => {
                        chatSearchInputRef.current?.focus();
                        chatSearchInputRef.current?.select();
                      });
                    }
                    return next;
                  });
                }}
                title={`Search in chat (${primaryModLabel()}+F)`}
                type="button"
              >
                <Icon name="search" />
                <span>Find</span>
              </button>
            )}
            <button
              aria-label="Open work panel"
              aria-pressed={agentsSidebarOpen && drawer.kind === "none"}
              className={
                agentsSidebarOpen && drawer.kind === "none"
                  ? "text-button chat-topbar__agents-btn chat-topbar__agents-btn--active"
                  : "text-button chat-topbar__agents-btn"
              }
              data-testid="chat-header-agents-btn"
              onClick={onToggleAgentsSidebar}
              type="button"
            >
              {agentSnapshot.activeCount > 0 ? (
                <span aria-hidden="true" className="chat-topbar__agents-dot" />
              ) : (
                <Icon name="memory" />
              )}
              <span>
                {agentSnapshot.activeCount > 0
                  ? `Work · ${agentSnapshot.activeCount} active`
                  : "Work"}
              </span>
            </button>
            <button
              aria-expanded={detailsMenuOpen}
              aria-haspopup="menu"
              aria-label="Chat details"
              className={
                drawer.kind === "sources" ||
                drawer.kind === "decisions" ||
                drawer.kind === "code"
                  ? "text-button chat-topbar__agents-btn chat-topbar__agents-btn--active"
                  : "text-button"
              }
              data-testid="chat-header-details-btn"
              onClick={() => setDetailsMenuOpen((open) => !open)}
              ref={detailsTriggerRef}
              type="button"
            >
              <Icon name="panel" />
              <span>Details</span>
            </button>
          </div>
        </header>

        {chatSearchOpen && !isEmptyChat && (
          <div
            aria-label="Search in chat"
            className="chat-find-bar"
            data-testid="chat-find-bar"
            role="search"
          >
            <Icon name="search" />
            <input
              aria-label="Search in chat"
              className="chat-find-bar__input"
              onChange={(event) => {
                setChatSearchQuery(event.target.value);
                setChatSearchIndex(0);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setChatSearchOpen(false);
                } else if (
                  event.key === "Enter" &&
                  matchedMessageIds.length > 0
                ) {
                  event.preventDefault();
                  setChatSearchIndex((prev) =>
                    event.shiftKey
                      ? (prev - 1 + matchedMessageIds.length) %
                        matchedMessageIds.length
                      : (prev + 1) % matchedMessageIds.length,
                  );
                }
              }}
              placeholder="Search in this chat…"
              ref={chatSearchInputRef}
              type="search"
              value={chatSearchQuery}
            />
            {normalizedChatSearch && (
              <span
                aria-live="polite"
                className="chat-find-bar__count"
                data-testid="chat-find-count"
              >
                {matchedMessageIds.length > 0
                  ? `${(chatSearchIndex % matchedMessageIds.length) + 1} of ${matchedMessageIds.length}`
                  : "No matches"}
              </span>
            )}
            <div className="chat-find-bar__nav">
              <button
                aria-label="Previous match"
                className="text-button"
                disabled={matchedMessageIds.length === 0}
                onClick={() =>
                  setChatSearchIndex(
                    (prev) =>
                      (prev - 1 + matchedMessageIds.length) %
                      matchedMessageIds.length,
                  )
                }
                type="button"
              >
                Prev
              </button>
              <button
                aria-label="Next match"
                className="text-button"
                disabled={matchedMessageIds.length === 0}
                onClick={() =>
                  setChatSearchIndex(
                    (prev) => (prev + 1) % matchedMessageIds.length,
                  )
                }
                type="button"
              >
                Next
              </button>
              <button
                aria-label="Close search"
                className="text-button"
                onClick={() => setChatSearchOpen(false)}
                type="button"
              >
                <Icon name="close" />
              </button>
            </div>
          </div>
        )}

        {detailsMenuOpen && (
          <div
            aria-label="Chat details"
            className="chat-move-popover"
            data-testid="chat-header-details-menu"
            ref={detailsMenuRef}
            role="menu"
          >
            {privacyMode === "standard" && !isEmptyChat && onStartIncognito && (
              <button
                aria-label="Start Incognito chat"
                className="sidebar__chat-menu-item"
                onClick={() => {
                  setDetailsMenuOpen(false);
                  onStartIncognito();
                }}
                role="menuitem"
                type="button"
              >
                <Icon name="incognito" />
                <span className="sidebar__chat-menu-label">Incognito chat</span>
              </button>
            )}
            <button
              aria-label="Open Sources panel"
              className="sidebar__chat-menu-item"
              onClick={() => {
                setDetailsMenuOpen(false);
                if (drawer.kind === "sources") onCloseDrawer();
                else onOpenDrawer("sources", { title: "Sources" });
              }}
              role="menuitem"
              type="button"
            >
              <Icon name="book" />
              <span className="sidebar__chat-menu-label">
                Sources
                {allCitations.length > 0 ? ` (${allCitations.length})` : ""}
              </span>
            </button>
            {window.teyrin?.browserPane && (
              <button
                aria-label="Open Browser panel"
                className="sidebar__chat-menu-item"
                onClick={() => {
                  setDetailsMenuOpen(false);
                  if (drawer.kind === "browser") onCloseDrawer();
                  else onOpenDrawer("browser", { title: "Browser" });
                }}
                role="menuitem"
                type="button"
              >
                <Icon name="eye" />
                <span className="sidebar__chat-menu-label">Browser</span>
              </button>
            )}
            {activeProjectId && (
              <button
                aria-label="Open Decisions panel"
                className="sidebar__chat-menu-item"
                onClick={() => {
                  setDetailsMenuOpen(false);
                  if (drawer.kind === "decisions") onCloseDrawer();
                  else
                    onOpenDrawer("decisions", { title: "Project decisions" });
                }}
                role="menuitem"
                type="button"
              >
                <Icon name="panel" />
                <span className="sidebar__chat-menu-label">Decisions</span>
              </button>
            )}
            {activeProjectId &&
              !activeCodeWorkspace &&
              privacyMode === "standard" &&
              codeApi && (
                <button
                  aria-label="Open folder panel"
                  className="sidebar__chat-menu-item"
                  onClick={() => {
                    setDetailsMenuOpen(false);
                    if (drawer.kind === "code") onCloseDrawer();
                    else onOpenDrawer("code", { title: "Folder" });
                  }}
                  role="menuitem"
                  type="button"
                >
                  <Icon name="code" />
                  <span className="sidebar__chat-menu-label">Folder</span>
                </button>
              )}
          </div>
        )}

        {moveMenuOpen && privacyMode === "standard" && conversationId && (
          <div
            aria-label="Move chat"
            className="chat-move-popover"
            data-testid="chat-header-move-menu"
            onKeyDown={handleMovePopoverKeyDown}
            ref={movePopoverRef}
            role="menu"
          >
            {moveMenuSection === "root" && (
              <>
                {onMoveChatToProject && (
                  <button
                    className="sidebar__chat-menu-item"
                    disabled={moveBusy}
                    onClick={() => setMoveMenuSection("projects")}
                    role="menuitem"
                    type="button"
                  >
                    <Icon name="folder" />
                    <span className="sidebar__chat-menu-label">
                      Move to project…
                    </span>
                    <Icon
                      className="sidebar__chat-menu-chevron"
                      name="chevron"
                    />
                  </button>
                )}
                {onMoveChatToPrivate && (
                  <button
                    className="sidebar__chat-menu-item"
                    disabled={moveBusy}
                    onClick={() => setMoveMenuSection("confirm_private")}
                    role="menuitem"
                    type="button"
                  >
                    <Icon name="lock" />
                    <span className="sidebar__chat-menu-label">
                      Move to Private Vault
                    </span>
                  </button>
                )}
              </>
            )}

            {moveMenuSection === "projects" && (
              <div className="sidebar__chat-menu-sub">
                <div className="sidebar__chat-menu-head">
                  <button
                    aria-label="Back to move actions"
                    className="sidebar__chat-menu-back"
                    disabled={moveBusy}
                    onClick={() => setMoveMenuSection("root")}
                    type="button"
                  >
                    ← Back
                  </button>
                  <span className="sidebar__chat-menu-title">
                    Move to project
                  </span>
                </div>
                {mentionableProjects.length === 0 &&
                activeProjectId === null ? (
                  <p className="sidebar__chat-menu-empty">No projects yet.</p>
                ) : (
                  <>
                    {mentionableProjects.map((project) => {
                      const isCurrent = activeProjectId === project.id;
                      return (
                        <button
                          aria-checked={isCurrent}
                          className="sidebar__chat-menu-item"
                          data-current={isCurrent ? "true" : "false"}
                          disabled={moveBusy || isCurrent}
                          key={project.id}
                          onClick={() =>
                            void handleHeaderMoveToProject(project.id)
                          }
                          role="menuitemradio"
                          type="button"
                        >
                          <Icon name="folder" />
                          <span className="sidebar__chat-menu-label">
                            {project.name}
                          </span>
                          {isCurrent && (
                            <Icon
                              className="sidebar__chat-menu-check"
                              name="check"
                            />
                          )}
                        </button>
                      );
                    })}
                    {activeProjectId !== null && (
                      <button
                        aria-checked={false}
                        className="sidebar__chat-menu-item sidebar__chat-menu-item--divider"
                        disabled={moveBusy}
                        onClick={() => void handleHeaderMoveToProject(null)}
                        role="menuitemradio"
                        type="button"
                      >
                        <Icon name="message" />
                        <span className="sidebar__chat-menu-label">
                          General (no project)
                        </span>
                      </button>
                    )}
                  </>
                )}
              </div>
            )}

            {moveMenuSection === "confirm_private" && (
              <div
                aria-label="Confirm move to Private Vault"
                className="sidebar__chat-menu-confirm"
                data-testid="header-move-to-private-confirm"
                role="group"
              >
                <p className="sidebar__chat-menu-confirm-text">
                  Encrypt into your Private Vault and delete the regular copy?
                </p>
                <div className="sidebar__chat-menu-confirm-actions">
                  <button
                    className="primary-button sidebar__chat-menu-btn"
                    disabled={moveBusy}
                    onClick={() => void handleHeaderMoveToPrivate()}
                    type="button"
                  >
                    {moveBusy ? "Moving…" : "Move to Private"}
                  </button>
                  <button
                    className="secondary-button sidebar__chat-menu-btn"
                    disabled={moveBusy}
                    onClick={() => {
                      setMoveMenuOpen(false);
                      setMoveMenuSection("root");
                      window.requestAnimationFrame(() => {
                        moveTriggerRef.current?.focus();
                      });
                    }}
                    type="button"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {browserStatus?.active && (isStreaming || browserBusy) && (
          <div
            aria-live="assertive"
            className="browser-control-banner"
            data-testid="browser-control-banner"
            role="status"
          >
            <div className="browser-control-banner__meta">
              <span
                aria-hidden="true"
                className="browser-control-banner__dot"
              />
              <strong>Browser active</strong>
              {(browserStatus.title || browserStatus.url) && (
                <span className="browser-control-banner__target">
                  · {browserStatus.title || browserStatus.url}
                </span>
              )}
              <span className="kbd-hint">
                {browserStatus.hotkey || defaultBrowserStopLabel()}
              </span>
            </div>
            <button
              className="browser-control-banner__stop"
              disabled={stoppingBrowser}
              onClick={() => void handleStopBrowser()}
              type="button"
            >
              <Icon name="stop" />
              <span>{stoppingBrowser ? "Stopping…" : "Stop Browser"}</span>
            </button>
          </div>
        )}

        {privacyMode === "incognito" && (
          <IncognitoBanner
            busy={isStreaming}
            hasPreviousDraft={hasPreviousRegularDraft && !composerValue.trim()}
            localOnly={incognitoLocalOnly}
            onBringPreviousDraft={onBringPreviousRegularDraft}
            onClearAndExit={() => onClearAndExitIncognito?.()}
            onToggleLocalOnly={(next) => onToggleIncognitoLocalOnly?.(next)}
          />
        )}

        {privacyMode === "standard" &&
          (!isEmptyChat || composerValue.trim().length > 0) &&
          chatMode === "orchestrate" && (
            <p
              className="chat-orchestrate-target"
              data-testid="orchestrate-target"
              role="note"
            >
              {activeCodeWorkspace ? (
                <>
                  Orchestrate will work in{" "}
                  <strong>{activeCodeWorkspace.name}</strong>
                  {workspaceLocation(activeCodeWorkspace)
                    ? ` (${workspaceLocation(activeCodeWorkspace)})`
                    : ""}
                  , on a separate worktree branch.
                </>
              ) : (
                <>
                  <button
                    className="text-button"
                    disabled={folderPickerBusy || isStreaming}
                    onClick={() => void chooseCodingFolder()}
                    type="button"
                  >
                    {suggestedChatMode === "orchestrate"
                      ? "Choose repository folder"
                      : "Choose coding folder"}
                  </button>
                  {suggestedChatMode === "orchestrate" &&
                    " Teyrin creates the isolated worktree for this run."}
                </>
              )}
            </p>
          )}
        {folderPickerError && <p role="alert">{folderPickerError}</p>}
        {detachedRunId && (
          <div className="chat-orchestrate-target" role="status">
            <span>
              This run is marked active. Live progress is unavailable in this
              window.
            </span>
            {onRefreshRunStatus && (
              <button
                className="text-button"
                type="button"
                onClick={onRefreshRunStatus}
              >
                Refresh status
              </button>
            )}
            {onStopDetachedRun && (
              <button
                className="text-button"
                type="button"
                onClick={() => void onStopDetachedRun(detachedRunId)}
              >
                Stop run
              </button>
            )}
          </div>
        )}

        <OtherChatApprovalBanner
          approvals={otherChatApprovals}
          onJumpToConversation={onJumpToConversation}
        />

        {backgroundRunsCount > 0 && privacyMode === "standard" && (
          <div
            className="home-attention-strip"
            data-testid="home-attention-strip"
            role="status"
          >
            <span>
              {backgroundRunsCount} background{" "}
              {backgroundRunsCount === 1 ? "task" : "tasks"} running
            </span>
            {onOpenMissionControl && (
              <button
                className="text-button"
                onClick={onOpenMissionControl}
                type="button"
              >
                See them
              </button>
            )}
          </div>
        )}

        <div
          className={
            isEmptyChat ? "chat-scroll chat-scroll--empty" : "chat-scroll"
          }
          onScroll={handleScroll}
          ref={scrollRef}
        >
          {isEmptyChat ? (
            <div className="chat-empty-stage">
              {!showOfflineExample && (
                <section
                  className="chat-welcome"
                  aria-labelledby="welcome-heading"
                >
                  <div
                    aria-hidden="true"
                    className="chat-welcome__emblem"
                    data-testid="chat-welcome-emblem"
                  >
                    <TeyrinRibbonMark size={40} />
                  </div>
                  <h1 className="chat-welcome__heading" id="welcome-heading">
                    What are we working on?
                  </h1>
                  <p className="chat-welcome__sub">
                    {privacyMode === "incognito"
                      ? "Private session — nothing here is saved to chat history, search, or memory."
                      : "Ask anything. Build anything."}
                  </p>
                  {preflight?.noAiConnected && onConnectAi ? (
                    <div className="chat-welcome__prompts">
                      <button
                        className="primary-button"
                        onClick={onConnectAi}
                        type="button"
                      >
                        <Icon name="spark" /> Connect an AI to get started
                      </button>
                      <button
                        className="secondary-button"
                        data-testid="try-offline-example"
                        onClick={() => setShowOfflineExample(true)}
                        type="button"
                      >
                        Try an offline example
                      </button>
                    </div>
                  ) : privacyMode === "incognito" ? (
                    <div className="chat-welcome__prompts">
                      {INCOGNITO_STARTER_PROMPTS.map((starter) => (
                        <button
                          className="chat-starter-chip"
                          key={starter}
                          onClick={() => onComposerChange(starter)}
                          type="button"
                        >
                          {starter}
                        </button>
                      ))}
                    </div>
                  ) : activeCodeWorkspace ? (
                    <div className="chat-welcome__prompts">
                      {(
                        [
                          `Review ${activeCodeWorkspace.name}`,
                          "Look for bugs",
                          "Run the tests and fix what fails",
                          "Explain how it works",
                        ] as const
                      ).map((starter) => (
                        <button
                          className="chat-starter-chip"
                          key={starter}
                          onClick={() => onComposerChange(starter)}
                          type="button"
                        >
                          {starter}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="chat-welcome__prompts">
                      {(showAllStarters
                        ? UNIFIED_STARTER_ACTIONS
                        : UNIFIED_STARTER_ACTIONS.slice(0, STARTERS_SHOWN_FIRST)
                      ).map((starter) => (
                        <button
                          className="chat-starter-chip"
                          data-starter-id={starter.id}
                          key={starter.id}
                          onClick={() => {
                            if (starter.id === "open-project") {
                              if (codeApi?.openFolder) {
                                void chooseCodingFolder();
                              } else if (onOpenProjects) {
                                onOpenProjects();
                              } else {
                                onCreateChatProject?.();
                              }
                            } else {
                              if (
                                starter.id === "compare-quotes" &&
                                attachedFiles.length === 0
                              ) {
                                setShowOfflineExample(true);
                              }
                              onComposerChange(starter.prompt);
                            }
                          }}
                          type="button"
                        >
                          {starter.label}
                        </button>
                      ))}
                      {!showAllStarters && (
                        <button
                          aria-expanded={false}
                          className="chat-starter-chip chat-starter-chip--more"
                          onClick={() => setShowAllStarters(true)}
                          type="button"
                        >
                          More ideas
                        </button>
                      )}
                    </div>
                  )}
                </section>
              )}
              {showOfflineExample && (
                <div
                  style={{
                    display: "flex",
                    justifyContent: "center",
                    padding: "0 1rem 1rem",
                  }}
                >
                  <OfflineQuoteExampleCard
                    {...(onConnectAi
                      ? {
                          onConnectAi: () => {
                            setShowOfflineExample(false);
                            onConnectAi();
                          },
                        }
                      : {})}
                    onDismiss={() => setShowOfflineExample(false)}
                    onUseOwnFiles={() => {
                      setShowOfflineExample(false);
                      onPickFile();
                    }}
                  />
                </div>
              )}
              {composerNode}
              {privacyMode === "standard" &&
                (recentReturnArtifact ||
                  recentReturnConversation ||
                  pendingApprovalCount > 0) && (
                  <section
                    aria-label="Continue where you left off"
                    className="home-return-card"
                    data-testid="home-return-card"
                  >
                    <div className="home-return-card__head">
                      <strong>Continue where you left off</strong>
                      <div className="home-return-card__actions">
                        {pendingApprovalCount > 0 && (
                          <button
                            className="pill pill--warn"
                            onClick={onOpenMissionControl}
                            type="button"
                          >
                            {pendingApprovalCount}{" "}
                            {pendingApprovalCount === 1
                              ? "approval"
                              : "approvals"}{" "}
                            waiting
                          </button>
                        )}
                        {onOpenProjects && (
                          <button
                            className="text-button"
                            data-testid="home-return-open-projects"
                            onClick={onOpenProjects}
                            type="button"
                          >
                            Open Projects
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="home-return-card__items">
                      {recentReturnArtifact && (
                        <div className="home-return-card__row">
                          <div className="home-return-card__meta">
                            <span>{recentReturnArtifact.title}</span>
                            <span className="pill">
                              {(
                                recentReturnArtifact.format || "file"
                              ).toUpperCase()}
                            </span>
                          </div>
                          <button
                            className="secondary-button"
                            data-testid="home-return-open-artifact"
                            onClick={() =>
                              onOpenReturnArtifact?.(recentReturnArtifact)
                            }
                            type="button"
                          >
                            Open deliverable
                          </button>
                        </div>
                      )}
                      {recentReturnConversation && (
                        <div className="home-return-card__row">
                          <div className="home-return-card__meta">
                            <span>{recentReturnConversation.title}</span>
                          </div>
                          <button
                            className="secondary-button"
                            data-testid="home-return-resume-chat"
                            onClick={() =>
                              onResumeConversation?.(
                                recentReturnConversation.id,
                              )
                            }
                            type="button"
                          >
                            Resume chat
                          </button>
                        </div>
                      )}
                    </div>
                  </section>
                )}
            </div>
          ) : (
            <div className="chat-stream" role="log" aria-live="polite">
              {messages.map((message, index) => {
                const previousUser =
                  message.role === "assistant"
                    ? [...messages.slice(0, index)]
                        .reverse()
                        .find((m) => m.role === "user")
                    : undefined;
                const version = versions.get(previousUser?.id ?? message.id);
                const messageMode: ChatMode | undefined =
                  message.chatMode ??
                  (message.orchestration ? "orchestrate" : undefined);
                const searchState =
                  chatSearchOpen && normalizedChatSearch
                    ? activeMatchedMessageId === message.id
                      ? "current"
                      : matchedMessageIdSet.has(message.id)
                        ? "match"
                        : undefined
                    : undefined;
                return (
                  <div
                    className="chat-message-search-wrap"
                    data-chat-message-id={message.id}
                    data-chat-search={searchState}
                    key={message.id}
                  >
                    <MessageItem
                      version={
                        version?.sameQuestion === (message.role !== "user")
                          ? version
                          : undefined
                      }
                      onShowVersion={(chosen) => {
                        if (conversationId)
                          chatStore.showTurn(conversationId, chosen);
                      }}
                      chatMode={messageMode ?? suggestedChatMode}
                      conversationId={conversationId ?? undefined}
                      currencyDisplay={currencyDisplay}
                      message={message}
                      onJumpToConversation={onJumpToConversation}
                      onNewChat={onNewChat}
                      onOpenMissionControl={onOpenMissionControl}
                      onRerunWithMode={
                        previousUser
                          ? (mode) =>
                              onRegenerate(
                                previousUser.content,
                                mode,
                                previousUser.id,
                              )
                          : undefined
                      }
                      onStopActiveRun={onStop}
                      showWorkingStatus={
                        !detachedRunId || message.runId !== detachedRunId
                      }
                      onApprovePlan={onApprovePlan}
                      onArtifactAction={onArtifactAction}
                      onBranchFromMessage={onBranchFromMessage}
                      onCitationClick={(citeId, msgCitations) =>
                        onOpenDrawer("sources", {
                          payload: {
                            citations: msgCitations,
                            messageId: message.id,
                          },
                          selectedId: citeId,
                          title: "Sources",
                        })
                      }
                      onEditResend={
                        message.role === "user"
                          ? (edited) =>
                              onRegenerate(edited, undefined, message.id)
                          : undefined
                      }
                      onEnableConfidentialAndRetry={
                        onEnableConfidentialAndRetry
                          ? () =>
                              onEnableConfidentialAndRetry(
                                message.error?.retryable
                                  ? message.runId
                                  : undefined,
                                previousUser?.content,
                                message.route?.routeId,
                                messageMode,
                              )
                          : undefined
                      }
                      onOpenArtifact={(artifact) => {
                        if (onOpenArtifact) {
                          onOpenArtifact(artifact);
                        } else {
                          onOpenDrawer("artifact", {
                            selectedId: artifact.id,
                            title: artifact.title,
                            payload: artifact,
                          });
                        }
                      }}
                      onFixAllFindings={(prompt) => onSend(prompt)}
                      onOpenCodeDiff={
                        activeCodeWorkspace
                          ? () =>
                              onOpenDrawer("code", {
                                title: `Changes · ${activeCodeWorkspace.name}`,
                              })
                          : undefined
                      }
                      onSeePage={
                        activeCodeWorkspace && codeApi?.seePage
                          ? (madePage) =>
                              void seePage(activeCodeWorkspace.id, madePage)
                          : undefined
                      }
                      onOpenWorktreeDiff={({ text, truncated }) => {
                        if (
                          chatStore.getState().activeConversationId !==
                          conversationId
                        )
                          return;
                        onOpenDrawer("code", {
                          selectedId: "orchestration-review",
                          title: truncated
                            ? "Worktree diff (excerpt)"
                            : "Worktree diff",
                          payload: text,
                        });
                      }}
                      onChooseCodingFolder={
                        codeApi?.openFolder && !isStreaming && !folderPickerBusy
                          ? () => void chooseCodingFolder()
                          : undefined
                      }
                      onOpenConnections={onOpenConnections}
                      onOpenCodeReference={(filePath, line) => {
                        if (onOpenCodeReference) {
                          onOpenCodeReference(filePath, line);
                        } else {
                          onOpenDrawer("code", {
                            selectedId: filePath,
                            title: activeCodeWorkspace
                              ? `Code · ${activeCodeWorkspace.name}`
                              : filePath,
                            payload: { filePath, line },
                          });
                        }
                      }}
                      onAskAboutSelection={(promptText) =>
                        onComposerChange(
                          composerValue.trim()
                            ? `${composerValue.trimEnd()}\n\n${promptText}`
                            : promptText,
                        )
                      }
                      onOpenLink={onOpenLink}
                      googleWorkspaceProtected={
                        showGoogleWorkspaceIsolationBadge
                      }
                      connectFirst={
                        preflight?.noAiConnected === true &&
                        message === lastMessage
                      }
                      onConnectAi={onConnectAi}
                      onOpenModelsSettings={onOpenModelsSettings}
                      onOpenSources={(msgCitations) =>
                        onOpenDrawer("sources", {
                          payload: {
                            citations: msgCitations,
                            messageId: message.id,
                          },
                          title: "Sources",
                        })
                      }
                      onPreviewArtifact={(
                        artifact,
                        initialPage,
                        previewPages,
                      ) =>
                        void openRichArtifactPreview(
                          artifact,
                          initialPage,
                          previewPages,
                        )
                      }
                      onReconciliationResolved={
                        onReconciliationResolved
                          ? (workPackageId, resolution) =>
                              onReconciliationResolved(
                                message.id,
                                workPackageId,
                                resolution,
                              )
                          : undefined
                      }
                      onRegenerate={
                        previousUser
                          ? () =>
                              onRegenerate(
                                previousUser.content,
                                messageMode,
                                previousUser.id,
                              )
                          : undefined
                      }
                      onRetry={(runId) => onRetry(runId, messageMode)}
                      onReviseArtifact={(artifact) =>
                        onComposerChange(
                          `Please revise "${formatArtifactDisplayFilename(artifact.title, artifact.format)}" (${artifact.format.toUpperCase()}): `,
                        )
                      }
                    />
                  </div>
                );
              })}

              {visibleStandaloneSaved.length > 0 && (
                <MemorySavedChips
                  conversationId={conversationId ?? undefined}
                  items={visibleStandaloneSaved}
                />
              )}

              {visiblePendingPrompts.length > 0 && (
                <SensitiveMemoryPromptList
                  items={visiblePendingPrompts}
                  onResolved={(item, decision, recordId) => {
                    setPendingMemoryPrompts((prev) =>
                      prev.filter((p) => p.pendingId !== item.pendingId),
                    );
                    if (decision === "accept" && recordId) {
                      const savedItem: RichMemorySavedItem = {
                        action: "added",
                        ...(item.messageHash
                          ? { messageHash: item.messageHash }
                          : {}),
                        recordId,
                        scope: item.scope ?? "user_private",
                        text: item.text,
                      };
                      const targetConvId =
                        item.conversationId ?? conversationId ?? "__active__";
                      const attached =
                        targetConvId !== "__active__" &&
                        chatStore.appendSavedMemoryNotice(
                          targetConvId,
                          savedItem,
                        );
                      if (!attached) {
                        setStandaloneSavedByConv((prev) => ({
                          ...prev,
                          [targetConvId]: [
                            ...(prev[targetConvId] ?? []),
                            savedItem,
                          ],
                        }));
                      }
                    }
                  }}
                />
              )}

              {!showWorkPanel &&
                currentApprovals.map((approval) => (
                  <ApprovalCard
                    approval={approval}
                    key={approval.approvalId}
                    onDecide={onDecideApproval}
                  />
                ))}
            </div>
          )}
        </div>

        {showJumpLatest && (
          <div className="jump-latest-anchor">
            <button
              className="jump-latest"
              onClick={jumpToLatest}
              type="button"
            >
              <Icon name="arrow-down" />
              <span>Jump to latest</span>
            </button>
          </div>
        )}

        {!isEmptyChat && composerNode}
      </div>

      <SplitPane
        key={conversationId ?? activeProjectId ?? "new-chat"}
        viewId={
          privacyMode === "standard" ? (conversationId ?? undefined) : undefined
        }
        activeCodeWorkspace={activeCodeWorkspace}
        citations={allCitations}
        codeActionMessage={scopedCodePane?.actionMessage}
        codeAdditions={scopedCodePane?.additions}
        codeBranch={scopedCodePane?.branch}
        codeBusy={scopedCodePane?.busy}
        codeDeletions={scopedCodePane?.deletions}
        codeDiff={scopedCodePane?.rawDiff}
        codeMessages={messages}
        codeHasRemote={scopedCodePane?.hasRemote}
        codeParsedDiff={scopedCodePane?.parsedDiff}
        codeTerminalTail={scopedCodePane?.terminalTail}
        codeShellRunning={scopedCodePane?.shellRunning}
        decisions={decisions}
        drawer={drawer}
        onArtifactAction={onArtifactAction}
        onClose={onCloseDrawer}
        onCodeCommit={
          scopedCodePane && codeApi?.commit
            ? (msg) => scopedCodePane.commit(msg)
            : undefined
        }
        onCodeExportApply={
          scopedCodePane && codeApi?.exportApply
            ? () => scopedCodePane.exportApply()
            : undefined
        }
        onCodeExportPreview={
          scopedCodePane && codeApi?.exportPreview
            ? () => scopedCodePane.exportPreview()
            : undefined
        }
        onCodePush={
          scopedCodePane && codeApi?.push
            ? (targetBranch) => scopedCodePane.push(targetBranch)
            : undefined
        }
        onDeleteDecision={onDeleteDecision}
        onOpenInCode={onOpenCodeView}
        projectFiles={mentionableFiles}
        onOpenFileLocator={(locator) => {
          const match = /^workspace-file:\/\/([^#?/]+)/iu.exec(locator);
          const fileId = match?.[1];
          const matchedFile = fileId
            ? mentionableFiles.find((f) => f.fileId === fileId)
            : undefined;
          const isTabular = Boolean(
            matchedFile &&
            [
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              "text/csv",
            ].includes(matchedFile.mediaType),
          );
          if (isTabular && matchedFile) {
            onOpenDrawer("work_studio", {
              payload: {
                projectId:
                  matchedFile.projectId ?? activeProjectId ?? "general",
                projectName: activeProjectName ?? "Project",
                sourceFileId: matchedFile.fileId,
              },
              title: "Work Studio",
            });
          } else {
            onOpenProjects?.();
          }
        }}
        onOpenWorkStudio={() =>
          onOpenDrawer("work_studio", {
            payload: {
              projectId: activeProjectId ?? "general",
              projectName: activeProjectName ?? "Project",
            },
            title: "Work Studio",
          })
        }
        onShellRunningChange={scopedCodePane?.setShellRunning}
        onAddReviewNote={(location, note) => {
          const context = `Review note for ${JSON.stringify(location)}\n${note}`;
          const draft = latestDraft.current.trimEnd();
          onComposerChange(draft ? `${draft}\n\n${context}` : context);
        }}
        onOpenLink={onOpenLink}
        onRevertCodeFile={
          scopedCodePane
            ? (filePath) => void scopedCodePane.revertFile(filePath)
            : undefined
        }
        onRevertCodeHunk={
          scopedCodePane
            ? (filePath, hunkIndex) =>
                void scopedCodePane.revertHunk(filePath, hunkIndex)
            : undefined
        }
        onReviseArtifact={(artifact) => {
          onComposerChange(
            `Please revise "${formatArtifactDisplayFilename(artifact.title, artifact.format)}" (${artifact.format.toUpperCase()}): `,
          );
          onCloseDrawer();
        }}
        onSaveDecision={onSaveDecision}
        onUpdateDecision={onUpdateDecision}
      />
      <AgentActivitySidebar
        onClose={() => onCloseAgentsSidebar?.()}
        onGoalControlUpdated={onGoalControlUpdated}
        open={showWorkPanel}
        snapshot={agentSnapshot}
        workSections={
          <div className="work-panel-sections">
            <div className="work-panel-shortcuts">
              <button
                className="text-button"
                onClick={() => onOpenDrawer("sources", { title: "Sources" })}
                type="button"
              >
                <Icon name="file" /> Sources
              </button>
              <button
                className="text-button"
                onClick={() =>
                  onOpenDrawer("decisions", { title: "Project decisions" })
                }
                type="button"
              >
                <Icon name="check" /> Decisions
              </button>
              {activeCodeWorkspace && (
                <button
                  className="text-button"
                  onClick={() =>
                    onOpenDrawer("code", {
                      title: `Changes · ${activeCodeWorkspace.name}`,
                    })
                  }
                  type="button"
                >
                  <Icon name="code" /> Workspace
                </button>
              )}
            </div>
            {currentApprovals.length > 0 && (
              <section aria-label="Approvals">
                <h3>Approvals</h3>
                {currentApprovals.map((approval) => (
                  <ApprovalCard
                    key={approval.approvalId}
                    approval={approval}
                    onDecide={onDecideApproval}
                  />
                ))}
              </section>
            )}
            {(recentArtifacts.length > 0 || attachedFiles.length > 0) && (
              <section aria-label="Files">
                <h3>Files</h3>
                <ul>
                  {recentArtifacts.map((artifact) => (
                    <li key={artifact.artifactId}>
                      <button
                        type="button"
                        className="text-button work-panel-file"
                        onClick={() => void openRichArtifactPreview(artifact)}
                      >
                        <Icon name="file" />
                        <span>
                          {formatArtifactDisplayFilename(
                            artifact.title,
                            artifact.format,
                          )}
                        </span>
                      </button>
                    </li>
                  ))}
                  {attachedFiles.map((file) => (
                    <li key={file.fileId} className="work-panel-file">
                      <Icon name="attach" />
                      <span>{file.displayName}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {agentSnapshot.totalCount > 0 && <h3>Progress</h3>}
          </div>
        }
      />
      <VoiceModeOverlay
        conversationId={
          privacyMode === "incognito"
            ? undefined
            : (conversationId ?? undefined)
        }
        isStreaming={isStreaming}
        latestAssistantText={latestAssistantText}
        localOnly={voiceLocalOnly}
        onClose={() => setVoiceOpen(false)}
        onSendTranscript={(text) => onSend(text)}
        onStopAssistant={onStop}
        open={voiceOpen}
        sensitivity={sensitivity}
      />
      <ArtifactPreviewDrawer
        artifact={previewArtifact}
        onClose={() => {
          setPreviewArtifact(null);
          setPreviewSourceRef(null);
        }}
        onOpenExternal={
          previewSourceRef
            ? () => onArtifactAction("open", previewSourceRef)
            : undefined
        }
        onRevise={
          previewSourceRef
            ? (section) => {
                const filename = formatArtifactDisplayFilename(
                  previewSourceRef.title,
                  previewSourceRef.format,
                );
                onComposerChange(
                  section
                    ? `Please revise ${section.toLowerCase()} of "${filename}": `
                    : `Please revise "${filename}": `,
                );
                setPreviewArtifact(null);
                setPreviewSourceRef(null);
              }
            : undefined
        }
        onSaveAs={
          previewSourceRef
            ? () => onArtifactAction("save", previewSourceRef)
            : undefined
        }
      />
    </div>
  );
}

/** Where a code workspace lives, as shown before an Orchestrate run. */
function workspaceLocation(workspace: CodeWorkspaceView): string | undefined {
  const source = workspace.source as {
    readonly hostPath?: string;
    readonly hostRepoPath?: string;
    readonly url?: string;
  };
  return source.hostPath ?? source.hostRepoPath ?? source.url;
}
