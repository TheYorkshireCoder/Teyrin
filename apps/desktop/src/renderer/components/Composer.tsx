import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, DragEvent, KeyboardEvent } from "react";
import { pastedTextFile } from "../services/pasted-text";

import "../styles/wave-c-features.css";
import "../styles/orchestration-card.css";
import "../styles/chat-compact.css";

import { Icon } from "../components";
import { isOrchestrationPrerequisiteBlocked } from "../services/chat-bridge";
import { pickRecommendedModelOptions } from "../types/model-recommendations";
import { useChatPace } from "../services/chat-pace";
import { ModelSearchPanel } from "./ModelSearchPanel";
import type { OrchestrationSummaryViewV1 } from "../store/chat-store";
import {
  fileReadDescription,
  formatUsd,
  type ChatPrivacyMode,
  type InputSensitivity,
  type ModelOption,
  type PastedImageItem,
} from "../types/app";

export type ChatMode = "ask" | "plan" | "build" | "orchestrate";
export type ChatModePreference = ChatMode | "auto";

const NEW_PROJECT_VALUE = "__new_project__";

const AUTO_CHAT_MODE_OPTION: {
  readonly id: ChatModePreference;
  readonly label: string;
  readonly subtitle: string;
  readonly title: string;
} = {
  id: "auto",
  label: "Auto",
  subtitle: "Handles answers, edits, browser, and teams automatically",
  title: "Auto chooses the right approach for each request",
};

const ADVANCED_CHAT_MODE_OPTIONS: readonly {
  readonly id: ChatModePreference;
  readonly label: string;
  readonly subtitle: string;
  readonly title: string;
}[] = [
  {
    id: "ask",
    label: "Ask",
    subtitle: "Questions and analysis (read-only)",
    title: "Ask — plain conversation, Q&A, and analysis",
  },
  {
    id: "plan",
    label: "Plan",
    subtitle: "Read-only checklist before any edits",
    title: "Plan — produce a reviewable step-by-step checklist before editing",
  },
  {
    id: "build",
    label: "Build",
    subtitle: "Single-folder tools and edits",
    title: "Build — full agentic execution with tools and file edits",
  },
  {
    id: "orchestrate",
    label: "Orchestrate",
    subtitle: "Builds in a worktree until done",
    title:
      "Frontier architect → isolated local worktree → independent verifier → approved merge",
  },
];

const CHAT_MODE_OPTIONS = [
  AUTO_CHAT_MODE_OPTION,
  ...ADVANCED_CHAT_MODE_OPTIONS,
];

interface PopupCandidate {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly insert: string;
  readonly action?: () => void;
}

export interface ComposerProps {
  readonly workingFolderLabel?: string;
  readonly workingBranch?: string;
  readonly workingInWorktree?: boolean;
  readonly onChooseWorkingFolder?: () => void;
  readonly onRemoveWorkingFolder?: () => void;
  readonly chatProjectId?: string | null;
  readonly onSelectChatProject?: (projectId: string | null) => void;
  readonly onCreateChatProject?: () => void;
  readonly value: string;
  readonly isStreaming: boolean;
  readonly modelOptions: readonly ModelOption[];
  readonly selectedModelValue: string;
  readonly sensitivity: InputSensitivity;
  readonly chatMode?: ChatModePreference;
  readonly suggestedChatMode?: ChatMode;
  readonly activeOrchestration?: OrchestrationSummaryViewV1;
  readonly privacyMode?: ChatPrivacyMode;
  readonly incognitoLocalOnly?: boolean;
  readonly onToggleIncognitoLocalOnly?: (localOnly: boolean) => void;
  readonly attachedFiles: readonly WorkspaceFileSummaryView[];
  readonly mentionableFiles: readonly WorkspaceFileSummaryView[];
  readonly mentionableProjects: readonly {
    readonly id: string;
    readonly name: string;
  }[];
  readonly pastedImages: readonly PastedImageItem[];
  readonly excludedFileIds?: readonly string[];
  readonly excludeMemory?: boolean;
  readonly preflight: ChatPreflightResultView | null;
  readonly statusMessage: string | null;
  readonly onChange: (value: string) => void;
  readonly onSelectModel: (value: string) => void;
  readonly onSelectSensitivity: (value: InputSensitivity) => void;
  readonly onChatModeChange?: (mode: ChatModePreference) => void;
  readonly onOpenCompare?: () => void;
  readonly onOpenVoice?: () => void;
  readonly compareDisabled?: boolean;
  readonly onSubmit: () => void;
  readonly onStop: () => void;
  readonly onSteer: (note: string) => Promise<boolean> | boolean;
  readonly onPickFile: () => void;
  readonly onDropFiles: (files: readonly File[]) => void;
  readonly onRemoveFile: (fileId: string) => void;
  readonly onPasteImages: (files: readonly File[]) => void;
  readonly onRemovePastedImage: (id: string) => void;
  readonly onToggleExcludeFile?: (fileId: string) => void;
  readonly onToggleExcludeMemory?: (exclude: boolean) => void;
  readonly onSlashAction?: (command: string) => void;
  readonly skillSlashCommands?: readonly {
    readonly cmd: string;
    readonly hint: string;
  }[];
  readonly onConnectAi?: () => void;
  readonly onOpenModelsSettings?: () => void;
}

/** Matches the main process chat prompt limit. */
const MAX_MESSAGE_CHARS = 32_000;
/** Pastes at least this long are attached as a text file. */
const LONG_PASTE_ATTACH_THRESHOLD_CHARS = 8_000;

const SLASH_COMMANDS: readonly {
  readonly cmd: string;
  readonly hint: string;
}[] = [
  { cmd: "/new", hint: "Start a new chat" },
  { cmd: "/projects", hint: "Open Projects" },
  { cmd: "/skills", hint: "Open Skills & Recipes" },
  { cmd: "/automations", hint: "Open Automations" },
  { cmd: "/code", hint: "Manage workspace settings" },
  { cmd: "/settings", hint: "Open Settings" },
  { cmd: "/sources", hint: "Open Sources side panel" },
  { cmd: "/decisions", hint: "Open Project Decisions panel" },
];

export function Composer({
  workingFolderLabel,
  workingBranch,
  workingInWorktree,
  onChooseWorkingFolder,
  onRemoveWorkingFolder,
  chatProjectId,
  onSelectChatProject,
  onCreateChatProject,
  value,
  isStreaming,
  modelOptions,
  selectedModelValue,
  sensitivity,
  chatMode,
  suggestedChatMode,
  activeOrchestration,
  privacyMode = "standard",
  incognitoLocalOnly = false,
  onToggleIncognitoLocalOnly,
  attachedFiles,
  mentionableFiles,
  mentionableProjects,
  pastedImages,
  excludedFileIds = [],
  excludeMemory = false,
  preflight,
  statusMessage,
  onChange,
  onSelectModel,
  onSelectSensitivity,
  onChatModeChange,
  onOpenCompare,
  onOpenVoice,
  compareDisabled = false,
  onSubmit,
  onStop,
  onSteer,
  onPickFile,
  onDropFiles,
  onRemoveFile,
  onPasteImages,
  onRemovePastedImage,
  onToggleExcludeFile,
  onToggleExcludeMemory,
  onSlashAction,
  skillSlashCommands = [],
  onConnectAi,
  onOpenModelsSettings,
}: ComposerProps) {
  const [dragging, setDragging] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [localChatMode, setLocalChatMode] =
    useState<ChatModePreference>("auto");
  const [steerBusy, setSteerBusy] = useState(false);
  const [steerFeedback, setSteerFeedback] = useState<
    "idle" | "not_queued" | "sent"
  >("idle");
  const [popupIndex, setPopupIndex] = useState(0);
  const [dismissedTriggerValue, setDismissedTriggerValue] = useState<
    string | null
  >(null);
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false);
  const [composerWidth, setComposerWidth] = useState<number | null>(null);
  const [bypassPermissions, setBypassPermissions] = useState(false);
  const [bypassBusy, setBypassBusy] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composerBoxRef = useRef<HTMLDivElement>(null);
  const toolsMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const api = window.teyrin?.toolApprovals?.bypassPermissions;
    if (!api?.get) return;
    void api
      .get()
      .then((res) => setBypassPermissions(res.enabled === true))
      .catch(() => undefined);
    const onChanged = (event: Event) => {
      const enabled = (event as CustomEvent<{ enabled?: boolean }>).detail
        ?.enabled;
      if (typeof enabled === "boolean") setBypassPermissions(enabled);
    };
    window.addEventListener("teyrin:bypass-permissions-changed", onChanged);
    const unsubIpc = api.onChanged?.((payload) => {
      if (typeof payload?.enabled === "boolean") {
        setBypassPermissions(payload.enabled);
      }
    });
    return () => {
      window.removeEventListener(
        "teyrin:bypass-permissions-changed",
        onChanged,
      );
      unsubIpc?.();
    };
  }, []);

  async function handleToggleBypassPermissions() {
    const api = window.teyrin?.toolApprovals?.bypassPermissions?.set;
    if (!api || bypassBusy) return;
    setBypassBusy(true);
    try {
      const updated = await api(!bypassPermissions);
      const enabled = updated.enabled === true;
      setBypassPermissions(enabled);
      window.dispatchEvent(
        new CustomEvent("teyrin:bypass-permissions-changed", {
          detail: { enabled },
        }),
      );
    } catch {
      // Cancelled confirmation or IPC failure leaves the current setting intact.
    } finally {
      setBypassBusy(false);
    }
  }

  useEffect(() => {
    const el = composerBoxRef.current;
    if (!el) return;
    const updateWidth = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0) setComposerWidth(rect.width);
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", updateWidth);
      return () => window.removeEventListener("resize", updateWidth);
    }
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width && width > 0) setComposerWidth(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const isCompact =
    composerWidth !== null
      ? composerWidth <= 680
      : typeof window !== "undefined" && window.innerWidth <= 1000;

  useEffect(() => {
    if (!toolsMenuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (
        toolsMenuRef.current &&
        event.target instanceof Node &&
        !toolsMenuRef.current.contains(event.target)
      ) {
        setToolsMenuOpen(false);
      }
    };
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setToolsMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKey);
    };
  }, [toolsMenuOpen]);

  const effectiveChatMode = chatMode ?? localChatMode;
  const activeModeMeta =
    CHAT_MODE_OPTIONS.find((mode) => mode.id === effectiveChatMode) ??
    CHAT_MODE_OPTIONS[0]!;
  const handleSelectMode = (nextMode: ChatModePreference) => {
    setLocalChatMode(nextMode);
    onChatModeChange?.(nextMode);
  };
  const renderModeOption = (mode: (typeof CHAT_MODE_OPTIONS)[number]) => {
    const active = effectiveChatMode === mode.id;
    return (
      <button
        aria-pressed={active}
        className={
          active
            ? "composer-tools-mode composer-tools-mode--active"
            : "composer-tools-mode"
        }
        data-mode={mode.id}
        disabled={isStreaming}
        key={mode.id}
        onClick={() => {
          handleSelectMode(mode.id);
          setToolsMenuOpen(false);
        }}
        title={mode.title}
        type="button"
      >
        <span className="composer-tools-mode__name">{mode.label}</span>
        <span className="composer-tools-mode__sub">{mode.subtitle}</span>
        {active && <Icon className="composer-tools-mode__check" name="check" />}
      </button>
    );
  };
  const composerPlaceholder = isStreaming
    ? "Add guidance while it works. It is used at the next step."
    : effectiveChatMode === "plan"
      ? "Describe what you want to plan… (produces a reviewable checklist)"
      : effectiveChatMode === "build"
        ? "Describe what you want Teyrin to build or edit…"
        : effectiveChatMode === "orchestrate"
          ? "Describe a larger task for Teyrin's team to plan, work on, and check…"
          : "Message Teyrin… (@ to mention files, / for commands, or drop files here)";

  const triggerDismissed =
    dismissedTriggerValue !== null && dismissedTriggerValue === value;

  const triggerMatch = useMemo(() => {
    if (triggerDismissed) return null;
    const slash = /^\/([a-z0-9_-]*)$/iu.exec(value.trim());
    if (slash)
      return { kind: "slash" as const, query: slash[1]!.toLowerCase() };
    const mention = /(?:^|\s)@([^\s@]*)$/u.exec(value);
    if (mention)
      return { kind: "mention" as const, query: mention[1]!.toLowerCase() };
    return null;
  }, [triggerDismissed, value]);

  const popupItems = useMemo<readonly PopupCandidate[]>(() => {
    if (!triggerMatch) return [];
    if (triggerMatch.kind === "slash") {
      const builtInSet = new Set(SLASH_COMMANDS.map((entry) => entry.cmd));
      const allSlashCommands = [
        ...SLASH_COMMANDS,
        ...skillSlashCommands.filter((entry) => !builtInSet.has(entry.cmd)),
      ];
      return allSlashCommands
        .filter(
          (item) =>
            item.cmd.slice(1).includes(triggerMatch.query) ||
            item.hint.toLowerCase().includes(triggerMatch.query),
        )
        .slice(0, 12)
        .map((item) => ({
          id: item.cmd,
          label: item.cmd,
          hint: item.hint,
          insert: "",
          action: () => {
            onChange("");
            onSlashAction?.(item.cmd);
          },
        }));
    }
    const q = triggerMatch.query;
    const files: PopupCandidate[] = mentionableFiles
      .filter((f) => f.displayName.toLowerCase().includes(q))
      .slice(0, 6)
      .map((f) => ({
        id: `file-${f.fileId}`,
        label: `@${f.displayName}`,
        hint: fileReadDescription(f),
        insert: `@${f.displayName} `,
      }));
    const projects: PopupCandidate[] = mentionableProjects
      .filter((p) => p.name.toLowerCase().includes(q))
      .slice(0, 4)
      .map((p) => ({
        id: `proj-${p.id}`,
        label: `@${p.name}`,
        hint: "Project",
        insert: `@${p.name} `,
      }));
    return [...projects, ...files];
  }, [
    triggerMatch,
    mentionableFiles,
    mentionableProjects,
    onChange,
    onSlashAction,
    skillSlashCommands,
  ]);

  // The picker opens on Auto, one recommended model per provider
  // (subscriptions first) and the current choice; the rest follow.
  const [showModelSearch, setShowModelSearch] = useState(false);
  const pace = useChatPace();
  const closeModelSearch = useCallback(() => setShowModelSearch(false), []);
  const recommendedModelOptions = useMemo(
    () => pickRecommendedModelOptions(modelOptions, selectedModelValue),
    [modelOptions, selectedModelValue],
  );

  const selectedModel = useMemo(
    () => modelOptions.find((option) => option.value === selectedModelValue),
    [modelOptions, selectedModelValue],
  );
  const selectedModelTitle = selectedModel?.group
    ? `${selectedModel.group} · ${selectedModel.label}`
    : selectedModel?.label;

  const clampedIndex =
    popupItems.length > 0 ? Math.min(popupIndex, popupItems.length - 1) : 0;

  function applyCandidate(item: PopupCandidate) {
    if (item.action) {
      item.action();
      return;
    }
    const replaced = value.replace(/(?:^|\s)@([^\s@]*)$/u, (match) => {
      const lead = match.startsWith(" ") ? " " : "";
      return `${lead}${item.insert}`;
    });
    onChange(replaced);
    textareaRef.current?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (popupItems.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setPopupIndex((i) => (i + 1) % popupItems.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setPopupIndex((i) => (i - 1 + popupItems.length) % popupItems.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        applyCandidate(popupItems[clampedIndex]!);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissedTriggerValue(value);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (event.nativeEvent.isComposing) return;
      if (isStreaming) void submitSteer();
      else if (canSend) onSubmit();
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const items = [...(event.clipboardData?.files ?? [])].filter((f) =>
      f.type.startsWith("image/"),
    );
    if (items.length > 0) {
      event.preventDefault();
      onPasteImages(items);
      return;
    }
    // Long pasted text becomes an attached file, as in Claude, so it is read
    // in full instead of hitting the message length limit.
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (text.length >= LONG_PASTE_ATTACH_THRESHOLD_CHARS) {
      event.preventDefault();
      onDropFiles([pastedTextFile(text)]);
    }
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    if (!dragging) setDragging(true);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null))
      return;
    setDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length > 0) onDropFiles(files);
  }

  /**
   * While a reply is being written the same box steers it: the note is used at
   * the next step. If the reply has just ended, it goes as the next message.
   */
  async function submitSteer() {
    const note = value.trim();
    if (!note || steerBusy) return;
    setSteerBusy(true);
    let queued: boolean;
    try {
      queued = Boolean(await onSteer(note));
    } catch {
      queued = false;
    }
    setSteerBusy(false);
    if (queued) onChange("");
    setSteerFeedback(queued ? "sent" : "not_queued");
    globalThis.setTimeout(() => setSteerFeedback("idle"), 4_000);
  }

  const estimatedCost =
    preflight?.estimatedCostUsd ?? preflight?.estimatedInputCostUsd;
  const instructionsCount =
    preflight?.activeProjectInstructionsCount ??
    preflight?.activeInstructionsCount ??
    0;
  const includedAttachedCount = attachedFiles.filter(
    (file) => !excludedFileIds.includes(file.fileId),
  ).length;
  const messageTooLong = value.length > MAX_MESSAGE_CHARS;
  const canSend =
    !messageTooLong && Boolean(value.trim() || pastedImages.length > 0);
  const isOrchestrationSteeringActive = Boolean(
    isStreaming &&
    activeOrchestration?.workPackageId &&
    !isOrchestrationPrerequisiteBlocked(activeOrchestration) &&
    activeOrchestration.status !== "completed" &&
    activeOrchestration.status !== "cancelled" &&
    activeOrchestration.status !== "failed" &&
    activeOrchestration.status !== "needs_verification" &&
    activeOrchestration.status !== "needs_reconciliation",
  );
  const effectiveLocalOnly =
    privacyMode === "incognito"
      ? incognitoLocalOnly
      : sensitivity === "restricted";
  const hasPrivacyRestriction =
    effectiveLocalOnly || sensitivity === "confidential";
  const hasReadOnlyRestriction =
    effectiveChatMode === "ask" || effectiveChatMode === "plan";
  const activeProjectName = useMemo(() => {
    if (!chatProjectId) return undefined;
    return mentionableProjects.find((p) => p.id === chatProjectId)?.name;
  }, [chatProjectId, mentionableProjects]);

  return (
    <div className="composer-dock">
      <div className="composer-wrap">
        {preflight && preflight.warnings.length > 0 && (
          <div className="composer-warnings" role="status">
            {preflight.warnings.map((warning) => (
              <div key={warning}>{warning}</div>
            ))}
            {preflight.noAiConnected && onConnectAi && (
              <div>
                <button
                  className="secondary-button"
                  onClick={onConnectAi}
                  type="button"
                >
                  Connect an AI
                </button>
              </div>
            )}
            {onOpenModelsSettings &&
              (preflight.confidentialRouteBlocked === true ||
                preflight.warnings.some((w) =>
                  /classified as confidential|no approved provider route|confidential data/iu.test(
                    w,
                  ),
                )) && (
                <div style={{ marginTop: "4px" }}>
                  <button
                    className="secondary-button"
                    onClick={onOpenModelsSettings}
                    type="button"
                  >
                    Open Models &amp; Keys
                  </button>
                </div>
              )}
          </div>
        )}

        {!inspectorOpen &&
          preflight?.routeDisplayName &&
          value.trim() &&
          !isStreaming && (
            <button
              className="text-button composer-route-preview"
              type="button"
              aria-expanded={false}
              onClick={() => setInspectorOpen(true)}
              title={preflight.routeReason}
            >
              {(() => {
                const payer = selectedModel?.local
                  ? "Free on this computer"
                  : selectedModel?.freePlanModel
                    ? "Included free model"
                    : selectedModel?.subscription
                      ? "Teyrin plan"
                      : selectedModel?.routeId === "teyrin"
                        ? "Teyrin plan"
                        : "Your provider";
                const costText =
                  estimatedCost === undefined
                    ? "Input cost unknown"
                    : `Est. input ${formatUsd(estimatedCost)}`;
                return `${preflight.routeDisplayName} · ${payer} · ${costText} · Details`;
              })()}
            </button>
          )}
        {inspectorOpen && (
          <section
            aria-label="What Teyrin will see"
            className="composer-inspector"
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <strong>What Teyrin will see</strong>
              <button
                className="text-button"
                onClick={() => setInspectorOpen(false)}
                type="button"
              >
                Hide
              </button>
            </div>
            {preflight?.routeReason && <span>{preflight.routeReason}</span>}
            <div className="composer-inspector__grid">
              <span>
                Route:{" "}
                <strong>{preflight?.routeDisplayName ?? "Automatic"}</strong>
              </span>
              <span>
                Payer:{" "}
                <strong>
                  {selectedModel?.local
                    ? "Free on this computer"
                    : selectedModel?.freePlanModel
                      ? "Included free model"
                      : selectedModel?.subscription ||
                          selectedModel?.routeId === "teyrin"
                        ? "Teyrin plan"
                        : "Your provider"}
                </strong>
              </span>
              <span>
                Est. tokens: <strong>{preflight?.estimatedTokens ?? 0}</strong>
              </span>
              {estimatedCost !== undefined && (
                <span>
                  Est. input cost: <strong>{formatUsd(estimatedCost)}</strong>
                </span>
              )}
              <span>
                Memories:{" "}
                <strong>
                  {excludeMemory
                    ? "Off"
                    : (preflight?.activeMemoriesCount ?? 0)}
                </strong>
              </span>
              <span>
                Project instructions: <strong>{instructionsCount}</strong>
              </span>
              <span>
                Files:{" "}
                <strong>
                  {attachedFiles.length > 0
                    ? includedAttachedCount
                    : (preflight?.activeFiles.length ?? 0)}
                </strong>
              </span>
              {preflight?.supportsVision !== undefined && (
                <span>
                  Vision:{" "}
                  <strong>{preflight.supportsVision ? "Yes" : "No"}</strong>
                </span>
              )}
            </div>
            {(onToggleExcludeMemory ||
              (onToggleExcludeFile && attachedFiles.length > 0)) && (
              <div className="composer-inspector__toggles">
                {onToggleExcludeMemory && (
                  <label className="composer-inspector__toggle">
                    <input
                      checked={!excludeMemory}
                      onChange={(event) =>
                        onToggleExcludeMemory(!event.target.checked)
                      }
                      type="checkbox"
                    />
                    <span>
                      Include memories ({preflight?.activeMemoriesCount ?? 0})
                    </span>
                  </label>
                )}
                {onToggleExcludeFile &&
                  attachedFiles.map((file) => {
                    const included = !excludedFileIds.includes(file.fileId);
                    return (
                      <label
                        className="composer-inspector__toggle"
                        key={file.fileId}
                      >
                        <input
                          checked={included}
                          onChange={() => onToggleExcludeFile(file.fileId)}
                          type="checkbox"
                        />
                        <span>Include {file.displayName}</span>
                      </label>
                    );
                  })}
              </div>
            )}
            {preflight && preflight.activeFiles.length > 0 && (
              <div className="muted">
                Active files: {preflight.activeFiles.join(", ")}
              </div>
            )}
          </section>
        )}

        {showModelSearch ? (
          <ModelSearchPanel
            onClose={closeModelSearch}
            onSelect={onSelectModel}
            options={modelOptions}
            recommended={recommendedModelOptions}
            selectedValue={selectedModelValue}
          />
        ) : null}

        {popupItems.length > 0 && (
          <ul
            aria-label={
              triggerMatch?.kind === "slash"
                ? "Slash commands"
                : "Mention suggestions"
            }
            className="composer-popup"
            role="listbox"
          >
            {popupItems.map((item, idx) => (
              <li
                key={item.id}
                role="option"
                aria-selected={idx === clampedIndex}
              >
                <button
                  className="composer-popup__item"
                  data-selected={idx === clampedIndex ? "true" : undefined}
                  onClick={() => applyCandidate(item)}
                  type="button"
                >
                  <strong>{item.label}</strong>
                  <span className="muted">{item.hint}</span>
                </button>
              </li>
            ))}
          </ul>
        )}

        <div
          className={[
            "composer-box",
            dragging ? "composer-box--dragging" : "",
            isCompact ? "composer-box--compact" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          data-compact={isCompact ? "true" : "false"}
          onDragLeave={handleDragLeave}
          onDragOver={handleDragOver}
          onDrop={handleDrop}
          ref={composerBoxRef}
        >
          {(attachedFiles.length > 0 || pastedImages.length > 0) && (
            <div className="composer-attachments">
              {attachedFiles.map((file) => (
                <span className="composer-file-pill" key={file.fileId}>
                  <Icon name="file" />
                  <span>{file.displayName}</span>
                  <span className="muted">· {fileReadDescription(file)}</span>
                  <button
                    aria-label={`Remove ${file.displayName}`}
                    className="icon-button icon-button--sm"
                    onClick={() => onRemoveFile(file.fileId)}
                    type="button"
                  >
                    <Icon name="close" />
                  </button>
                </span>
              ))}
              {pastedImages.map((img) => (
                <span className="composer-file-pill" key={img.id}>
                  <img
                    alt={img.name}
                    className="composer-img-thumb"
                    src={img.dataUrl}
                  />
                  <span>{img.name}</span>
                  <button
                    aria-label={`Remove ${img.name}`}
                    className="icon-button icon-button--sm"
                    onClick={() => onRemovePastedImage(img.id)}
                    type="button"
                  >
                    <Icon name="close" />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            aria-label="Message Teyrin"
            className="composer-textarea"
            onChange={(event) => {
              if (dismissedTriggerValue !== null) {
                setDismissedTriggerValue(null);
              }
              onChange(event.target.value);
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={composerPlaceholder}
            ref={textareaRef}
            rows={2}
            value={value}
          />

          <div
            aria-label="Project file access"
            className="composer-context-anchor"
            data-testid="composer-context-anchor"
          >
            {activeProjectName && (
              <>
                {onSelectChatProject ? (
                  <button
                    aria-label={`Project: ${activeProjectName}`}
                    className="composer-context-anchor__btn composer-project-chip"
                    data-testid="composer-project-chip"
                    disabled={isStreaming}
                    onClick={() => setToolsMenuOpen(true)}
                    title={`Project: ${activeProjectName}`}
                    type="button"
                  >
                    <Icon name="workspace" />
                    <span>{activeProjectName}</span>
                  </button>
                ) : (
                  <span
                    aria-label={`Project: ${activeProjectName}`}
                    className="composer-context-anchor__btn composer-project-chip"
                    data-testid="composer-project-chip"
                    title={`Project: ${activeProjectName}`}
                  >
                    <Icon name="workspace" />
                    <span>{activeProjectName}</span>
                  </span>
                )}
                <span
                  aria-hidden="true"
                  className="composer-context-anchor__sep"
                >
                  ·
                </span>
              </>
            )}
            <span className="composer-context-anchor__group">
              <button
                aria-label={
                  workingFolderLabel
                    ? `Folder: ${workingFolderLabel} — click to change folder`
                    : "Folder: none — click to add a folder"
                }
                className="composer-context-anchor__btn"
                data-testid="composer-anchor-folder"
                disabled={
                  isStreaming ||
                  !onChooseWorkingFolder ||
                  privacyMode !== "standard"
                }
                onClick={() => onChooseWorkingFolder?.()}
                title={
                  workingFolderLabel
                    ? workingBranch
                      ? `Working folder: ${workingFolderLabel} (${workingInWorktree ? `worktree · ${workingBranch}` : workingBranch})`
                      : `Working folder: ${workingFolderLabel}`
                    : "Let Teyrin work in a folder"
                }
                type="button"
              >
                <Icon name="folder" />
                <span>{workingFolderLabel ?? "Add folder"}</span>
              </button>
              {workingFolderLabel && onRemoveWorkingFolder && (
                <button
                  aria-label="Stop using this folder"
                  className="composer-context-anchor__clear"
                  disabled={isStreaming}
                  onClick={onRemoveWorkingFolder}
                  title="Stop using this folder"
                  type="button"
                >
                  <Icon name="close" />
                </button>
              )}
            </span>
            {hasPrivacyRestriction && (
              <>
                <span
                  aria-hidden="true"
                  className="composer-context-anchor__sep"
                >
                  ·
                </span>
                <button
                  aria-label={
                    effectiveLocalOnly
                      ? "Privacy: Local only — click to return to normal cloud access"
                      : "Privacy: Confidential — click to return to normal cloud access"
                  }
                  aria-pressed={true}
                  className="composer-context-anchor__btn composer-context-anchor__btn--active"
                  data-testid="composer-anchor-privacy"
                  disabled={
                    privacyMode === "incognito" && !onToggleIncognitoLocalOnly
                  }
                  onClick={() => {
                    if (privacyMode === "incognito") {
                      onToggleIncognitoLocalOnly?.(false);
                    } else {
                      onSelectSensitivity("auto");
                    }
                  }}
                  title="Active privacy restriction — click to return to normal cloud access"
                  type="button"
                >
                  <Icon name="shield" />
                  <span>
                    {effectiveLocalOnly ? "Local only" : "Confidential"}
                  </span>
                </button>
              </>
            )}
            {hasReadOnlyRestriction && (
              <>
                <span
                  aria-hidden="true"
                  className="composer-context-anchor__sep"
                >
                  ·
                </span>
                <button
                  aria-label={
                    effectiveChatMode === "plan"
                      ? "Access ceiling: Plan first — click to return to automatic mode"
                      : "Access ceiling: Read only — click to return to automatic mode"
                  }
                  aria-pressed={true}
                  className="composer-context-anchor__btn composer-context-anchor__btn--active"
                  data-testid="composer-anchor-mode"
                  disabled={isStreaming}
                  onClick={() => handleSelectMode("auto")}
                  title="Active mode restriction — click to return to automatic mode"
                  type="button"
                >
                  <span>
                    {effectiveChatMode === "plan" ? "Plan first" : "Read only"}
                  </span>
                </button>
              </>
            )}
          </div>

          <div className="composer-toolbar">
            <div className="composer-toolbar__left">
              <div className="composer-tools-wrap" ref={toolsMenuRef}>
                <button
                  aria-expanded={toolsMenuOpen}
                  aria-haspopup="dialog"
                  aria-label="Tools and modes"
                  className={
                    toolsMenuOpen
                      ? "icon-button composer-tools-btn composer-tools-btn--open"
                      : "icon-button composer-tools-btn"
                  }
                  data-testid="composer-tools-btn"
                  onClick={() => setToolsMenuOpen((open) => !open)}
                  title="Attach files, switch mode, privacy, and tools"
                  type="button"
                >
                  <Icon name="plus" />
                </button>
                {toolsMenuOpen && (
                  <div
                    aria-label="Tools and modes"
                    className="composer-tools-popover"
                    data-testid="composer-tools-popover"
                    role="dialog"
                  >
                    <div className="composer-tools-section">
                      <button
                        aria-label="Attach file"
                        className="composer-tools-action"
                        disabled={isStreaming}
                        onClick={() => {
                          setToolsMenuOpen(false);
                          onPickFile();
                        }}
                        type="button"
                      >
                        <span className="composer-tools-action__lead">
                          <Icon name="attach" />
                          <span>Attach file</span>
                        </span>
                        <span className="composer-tools-action__hint">
                          PDF, Office, image, code
                        </span>
                      </button>
                      {(onChooseWorkingFolder || onRemoveWorkingFolder) && (
                        <div className="composer-tools-row">
                          {onChooseWorkingFolder && (
                            <button
                              className="composer-tools-action"
                              disabled={isStreaming}
                              type="button"
                              onClick={() => {
                                setToolsMenuOpen(false);
                                onChooseWorkingFolder();
                              }}
                            >
                              <span className="composer-tools-action__lead">
                                <Icon name="folder" />
                                {workingFolderLabel
                                  ? "Change working folder"
                                  : "Link folder"}
                              </span>
                            </button>
                          )}
                          {onRemoveWorkingFolder && (
                            <button
                              aria-label="Remove folder from chat"
                              className="composer-tools-action composer-tools-action--inline"
                              disabled={isStreaming}
                              title="Remove folder from chat"
                              type="button"
                              onClick={() => {
                                setToolsMenuOpen(false);
                                onRemoveWorkingFolder();
                              }}
                            >
                              Remove
                            </button>
                          )}
                        </div>
                      )}
                      {onSelectChatProject && (
                        <label className="composer-tools-action">
                          <span className="composer-tools-action__lead">
                            Project
                          </span>
                          <select
                            aria-label="Chat project"
                            value={chatProjectId ?? ""}
                            onChange={(event) => {
                              setToolsMenuOpen(false);
                              if (event.target.value === NEW_PROJECT_VALUE) {
                                onCreateChatProject?.();
                                return;
                              }
                              onSelectChatProject(event.target.value || null);
                            }}
                          >
                            <option value="">General chat</option>
                            {mentionableProjects?.map((project) => (
                              <option key={project.id} value={project.id}>
                                {project.name}
                              </option>
                            ))}
                            {onCreateChatProject && (
                              <option value={NEW_PROJECT_VALUE}>
                                New project…
                              </option>
                            )}
                          </select>
                        </label>
                      )}
                      {onCreateChatProject && !onSelectChatProject && (
                        <button
                          className="composer-tools-action"
                          type="button"
                          onClick={() => {
                            setToolsMenuOpen(false);
                            onCreateChatProject();
                          }}
                        >
                          <span className="composer-tools-action__lead">
                            New project
                          </span>
                        </button>
                      )}
                    </div>

                    <div className="composer-tools-section">
                      <span className="composer-tools-section__label">
                        Mode
                      </span>
                      <div
                        aria-label="Chat mode"
                        className="composer-tools-modes"
                        role="group"
                      >
                        {renderModeOption(AUTO_CHAT_MODE_OPTION)}
                      </div>
                      <details
                        className="composer-tools-advanced-modes"
                        data-testid="composer-manual-modes"
                        open={effectiveChatMode !== "auto"}
                      >
                        <summary className="composer-tools-advanced-modes__summary">
                          Advanced mode override
                        </summary>
                        <div className="composer-tools-modes">
                          {ADVANCED_CHAT_MODE_OPTIONS.map((mode) =>
                            renderModeOption(mode),
                          )}
                        </div>
                      </details>
                    </div>

                    <div className="composer-tools-section">
                      <label className="composer-tools-privacy">
                        <span className="composer-tools-section__label">
                          Privacy
                        </span>
                        <select
                          aria-label="Privacy level"
                          className="composer-select composer-tools-privacy__select"
                          onChange={(event) =>
                            onSelectSensitivity(
                              event.target.value as InputSensitivity,
                            )
                          }
                          value={sensitivity}
                        >
                          <option value="auto">Privacy: Auto</option>
                          <option value="confidential">Confidential</option>
                          <option value="restricted">Local only</option>
                        </select>
                      </label>
                      <button
                        aria-label="Read only mode"
                        aria-pressed={effectiveChatMode === "ask"}
                        className="composer-tools-action"
                        data-testid="composer-tools-readonly-toggle"
                        disabled={isStreaming}
                        onClick={() =>
                          handleSelectMode(
                            effectiveChatMode === "ask" ? "auto" : "ask",
                          )
                        }
                        type="button"
                      >
                        <span className="composer-tools-action__lead">
                          <Icon name="eye" />
                          <span>Read only</span>
                        </span>
                        {effectiveChatMode === "ask" && (
                          <span className="composer-tools-action__state">
                            On
                          </span>
                        )}
                      </button>
                    </div>

                    <div className="composer-tools-section composer-tools-section--footer composer-tools-quick">
                      <button
                        aria-expanded={inspectorOpen}
                        aria-label="What Teyrin will see"
                        title="What Teyrin will see"
                        className="composer-tools-action"
                        onClick={() => {
                          setInspectorOpen((open) => !open);
                          setToolsMenuOpen(false);
                        }}
                        type="button"
                      >
                        <span className="composer-tools-action__lead">
                          <Icon name="eye" />
                          <span>Context</span>
                        </span>
                        {inspectorOpen && (
                          <span className="composer-tools-action__state">
                            On
                          </span>
                        )}
                      </button>
                      {onOpenCompare && (
                        <button
                          aria-label="Compare two models"
                          title="Compare two models"
                          className="composer-tools-action"
                          disabled={compareDisabled || isStreaming}
                          onClick={() => {
                            setToolsMenuOpen(false);
                            onOpenCompare();
                          }}
                          type="button"
                        >
                          <span className="composer-tools-action__lead">
                            <Icon name="panel" />
                            <span>Compare</span>
                          </span>
                        </button>
                      )}
                      {onOpenModelsSettings && (
                        <button
                          aria-label="Why this model?"
                          title="Inspect active Auto selection rules and Models & Keys"
                          className="composer-tools-action"
                          onClick={() => {
                            setToolsMenuOpen(false);
                            onOpenModelsSettings();
                          }}
                          type="button"
                        >
                          <span className="composer-tools-action__lead">
                            <Icon name="spark" />
                            <span>Why this model?</span>
                          </span>
                        </button>
                      )}
                      {onOpenVoice && (
                        <button
                          aria-label="Voice mode"
                          title="Voice mode"
                          className="composer-tools-action"
                          onClick={() => {
                            setToolsMenuOpen(false);
                            onOpenVoice();
                          }}
                          type="button"
                        >
                          <span className="composer-tools-action__lead">
                            <Icon name="mic" />
                            <span>Voice</span>
                          </span>
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {effectiveChatMode !== "ask" && (
                <span
                  className="composer-active-chip composer-active-chip--mode"
                  data-active-mode={effectiveChatMode}
                >
                  <button
                    className="composer-active-chip__body"
                    disabled={isStreaming}
                    onClick={() => setToolsMenuOpen(true)}
                    title={activeModeMeta.title}
                    type="button"
                  >
                    <span>
                      {activeModeMeta.label}
                      {effectiveChatMode === "auto" &&
                      suggestedChatMode &&
                      suggestedChatMode !== "ask"
                        ? ` · ${CHAT_MODE_OPTIONS.find((mode) => mode.id === suggestedChatMode)?.label}`
                        : ""}
                    </span>
                  </button>
                  {effectiveChatMode !== "auto" && (
                    <button
                      aria-label="Switch back to Auto mode"
                      className="composer-active-chip__clear"
                      disabled={isStreaming}
                      onClick={() => handleSelectMode("auto")}
                      title="Back to Auto mode"
                      type="button"
                    >
                      <Icon name="close" />
                    </button>
                  )}
                </span>
              )}

              {sensitivity !== "auto" && !hasPrivacyRestriction && (
                <span
                  className="composer-active-chip composer-active-chip--privacy"
                  data-active-privacy={sensitivity}
                >
                  <button
                    className="composer-active-chip__body"
                    onClick={() => setToolsMenuOpen(true)}
                    type="button"
                  >
                    <Icon name="shield" />
                    <span>
                      {sensitivity === "restricted"
                        ? "Local only"
                        : "Confidential"}
                    </span>
                  </button>
                  <button
                    aria-label="Reset privacy to Auto"
                    className="composer-active-chip__clear"
                    onClick={() => onSelectSensitivity("auto")}
                    title="Reset privacy to Auto"
                    type="button"
                  >
                    <Icon name="close" />
                  </button>
                </span>
              )}
              {window.teyrin?.toolApprovals?.bypassPermissions?.set &&
                (bypassPermissions ? (
                  <span
                    className="composer-active-chip composer-bypass-indicator"
                    data-bypass-permissions="on"
                    data-testid="composer-bypass-indicator"
                    role="status"
                  >
                    <button
                      aria-pressed={true}
                      className="composer-active-chip__body composer-bypass-indicator__status"
                      disabled={bypassBusy}
                      onClick={() => void handleToggleBypassPermissions()}
                      title="Teyrin is working without asking, in every folder. Click to be asked again."
                      type="button"
                    >
                      <Icon name="shield" />
                      <span>Not asking</span>
                    </button>
                    <span
                      className="composer-bypass-indicator__scope"
                      title="This applies everywhere until you turn it off"
                    >
                      All folders
                    </span>
                    <button
                      aria-label="Ask me again"
                      className="composer-bypass-indicator__revoke"
                      disabled={bypassBusy}
                      onClick={() => void handleToggleBypassPermissions()}
                      title="Ask me before anything that matters"
                      type="button"
                    >
                      Ask again
                    </button>
                  </span>
                ) : (
                  <span
                    className="composer-active-chip"
                    data-bypass-permissions="off"
                  >
                    <button
                      aria-pressed={false}
                      className="composer-active-chip__body"
                      disabled={bypassBusy}
                      onClick={() => void handleToggleBypassPermissions()}
                      title="Teyrin asks before anything that matters. Click to let it work without asking."
                      type="button"
                    >
                      <Icon name="shield" />
                      <span>Ask</span>
                    </button>
                  </span>
                ))}
            </div>

            <div className="composer-toolbar__right">
              <button
                aria-expanded={showModelSearch}
                aria-haspopup="dialog"
                aria-label="Model route"
                className="composer-select composer-select--model"
                data-model-picker
                data-value={selectedModelValue}
                onClick={() => setShowModelSearch((open) => !open)}
                title={selectedModelTitle}
                type="button"
              >
                <span>
                  {selectedModel?.label ?? "Choose a model"}
                  {pace !== "normal" &&
                    ` · ${pace === "quick" ? "Quick" : "Thorough"}`}
                </span>
                <Icon name="chevron" />
              </button>
              {isStreaming && value.trim() && (
                <button
                  className="primary-button composer-send-btn"
                  data-testid={
                    isOrchestrationSteeringActive
                      ? "composer-steer-team-btn"
                      : "composer-steer-btn"
                  }
                  disabled={steerBusy}
                  onClick={() => void submitSteer()}
                  title="Used at the next step, without stopping the work"
                  type="button"
                >
                  <Icon name="send" />
                  <span>
                    {isOrchestrationSteeringActive
                      ? "Send note to team"
                      : "Add guidance"}
                  </span>
                </button>
              )}
              {isStreaming ? (
                <button
                  aria-label="Stop response"
                  className="secondary-button danger-button"
                  onClick={onStop}
                  title="Stop (Esc)"
                  type="button"
                >
                  <Icon name="stop" />
                  <span>Stop</span>
                </button>
              ) : (
                <button
                  aria-label="Send message"
                  className="primary-button composer-send-btn"
                  disabled={!canSend}
                  onClick={onSubmit}
                  type="button"
                >
                  <Icon name="send" />
                  <span>Send</span>
                </button>
              )}
            </div>
          </div>
        </div>

        {(messageTooLong ||
          steerFeedback !== "idle" ||
          Boolean(statusMessage)) && (
          <div className="composer-status-line" role="status">
            <span>
              {messageTooLong
                ? `This message is ${value.length.toLocaleString()} characters; the limit is ${MAX_MESSAGE_CHARS.toLocaleString()}. Paste long text to attach it as a file instead.`
                : steerFeedback === "sent"
                  ? isOrchestrationSteeringActive
                    ? "Sent to the team. It will be used at the next step."
                    : "Added. It will be used at the next step."
                  : steerFeedback === "not_queued"
                    ? "That reply had already ended. Press Send to ask it as a new message."
                    : (statusMessage ?? "")}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
