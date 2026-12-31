import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

import teyrinMark from "../assets/teyrin-mark-v2.png";
import { Icon } from "../components";
import { UpdateNotice, type UpdateReadyView } from "./settings/AppUpdateCard";
import type { IconName } from "../components";
import {
  defaultQuickCaptureLabel,
  primaryModLabel,
} from "../utils/platform-shortcuts";
import type {
  AppearancePreference,
  ConversationSummary,
  NavDestination,
} from "../types/app";

type DateGroupLabel = "Today" | "Yesterday" | "Previous 7 days" | "Older";

const DATE_GROUP_ORDER: readonly DateGroupLabel[] = [
  "Today",
  "Yesterday",
  "Previous 7 days",
  "Older",
];

export function groupConversationsByDate(
  conversations: readonly ConversationSummary[],
  now: Date = new Date(),
): readonly {
  readonly items: readonly ConversationSummary[];
  readonly label: DateGroupLabel;
}[] {
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  const startOfWeek = startOfToday - 7 * 86_400_000;

  const buckets: Record<DateGroupLabel, ConversationSummary[]> = {
    Today: [],
    Yesterday: [],
    "Previous 7 days": [],
    Older: [],
  };

  for (const conv of conversations) {
    const ts = Date.parse(conv.updatedAt);
    if (!Number.isFinite(ts)) {
      buckets.Older.push(conv);
    } else if (ts >= startOfToday) {
      buckets.Today.push(conv);
    } else if (ts >= startOfYesterday) {
      buckets.Yesterday.push(conv);
    } else if (ts >= startOfWeek) {
      buckets["Previous 7 days"].push(conv);
    } else {
      buckets.Older.push(conv);
    }
  }

  return DATE_GROUP_ORDER.filter((label) => buckets[label].length > 0).map(
    (label) => ({
      items: buckets[label],
      label,
    }),
  );
}

interface QuickCaptureBridgeWithStatus {
  readonly getStatus?: () => Promise<QuickCaptureStatusView>;
  readonly status?: () => Promise<{
    readonly hotkey: string;
    readonly registered: boolean;
  }>;
}

const PRIMARY_NAV: readonly {
  readonly id: NavDestination;
  readonly label: string;
  readonly icon: IconName;
}[] = [
  { id: "projects", label: "Projects", icon: "folder" },
  { id: "automations", label: "Automations", icon: "clock" },
  { id: "private", label: "Private", icon: "lock" },
];

/** How many recent chats are drawn at first, and added by each "Show older chats". */
const RECENT_CHATS_SHOWN = 60;

/** Marks a project's own chats as unfolded, apart from the project itself. */
const ownChatsKey = (projectId: string) => `${projectId}:chats`;

/** How many of a project's chats the sidebar lists before "All chats". */
const PROJECT_CHATS_SHOWN = 5;

export interface SidebarProps {
  readonly activeDestination: NavDestination;
  readonly collapsed: boolean;
  readonly conversations: readonly ConversationSummary[];
  readonly conversationLoadFailed?: boolean;
  readonly onRetryConversationLoad?: () => void;
  readonly activeConversationId: string | null;
  readonly streamingConversationIds: ReadonlySet<string>;
  readonly pendingApprovalCount: number;
  readonly proactiveUnreadCount?: number;
  readonly activeProjectId?: string | null;
  /** The project whose page is showing, if any. */
  readonly openProjectId?: string | null;
  readonly projects?: readonly {
    readonly id: string;
    readonly name: string;
    readonly parentProjectId?: string;
  }[];
  readonly themePreference: AppearancePreference;
  readonly customTitles: Readonly<Record<string, string>>;
  /** A newer released version is waiting to be installed. */
  readonly updateReady?: UpdateReadyView | null;
  readonly onOpenUpdate?: () => void;
  readonly onOpenPlans?: () => void;
  readonly onSelectDestination: (destination: NavDestination) => void;
  readonly onToggleCollapse: () => void;
  readonly onNewChat: () => void;
  readonly onNewProjectChat?: (projectId: string) => void;
  /** Opens a project's own page. */
  readonly onOpenProject?: (
    projectId: string,
    options?: { readonly allChats?: boolean },
  ) => void;
  readonly onOpenCommandPalette: () => void;
  readonly onOpenQuickCaptureSettings?: () => void;
  readonly onSelectConversation: (conversationId: string) => void;
  readonly onRenameConversation: (
    conversationId: string,
    title: string,
  ) => void;
  readonly onArchiveConversation?: (
    conversationId: string,
    archived: boolean,
  ) => void;
  readonly onArchiveConversations?: (
    conversationIds: readonly string[],
    archived: boolean,
  ) => Promise<void> | void;
  readonly onDeleteConversation: (conversationId: string) => void;
  readonly onDeleteConversations?: (
    conversationIds: readonly string[],
  ) => Promise<void> | void;
  readonly onMoveChatToProject?: (
    conversationId: string,
    projectId: string | null,
  ) => Promise<void> | void;
  readonly onMoveChatToPrivate?: (
    conversationId: string,
  ) => Promise<void> | void;
  readonly onCycleTheme: () => void;
}

type ChatRowMenuSection = "confirm_private" | "projects" | "root";

function resolveConversationProjectId(
  conv: ConversationSummary,
  fallbackProjectId?: string | null,
): string | null {
  if ("projectId" in conv) {
    const raw = (conv as { readonly projectId?: string | null }).projectId;
    return typeof raw === "string" && raw.trim() ? raw : null;
  }
  return fallbackProjectId ?? null;
}

const RECENT_COLLAPSED_STORAGE_KEY = "teyrin.sidebar.recentCollapsed";
const QC_NOTICE_DISMISSED_KEY = "teyrin.sidebar.quickCaptureNoticeDismissed";

function loadRecentCollapsed(): boolean {
  try {
    return (
      window.localStorage?.getItem(RECENT_COLLAPSED_STORAGE_KEY) === "true"
    );
  } catch {
    return false;
  }
}

export function Sidebar({
  activeDestination,
  collapsed,
  conversations,
  conversationLoadFailed,
  onRetryConversationLoad,
  activeConversationId,
  streamingConversationIds,
  pendingApprovalCount,
  proactiveUnreadCount = 0,
  activeProjectId = null,
  openProjectId = null,
  projects = [],
  themePreference,
  customTitles,
  updateReady = null,
  onOpenUpdate,
  onOpenPlans,
  onSelectDestination,
  onToggleCollapse,
  onNewChat,
  onNewProjectChat,
  onOpenProject,
  onOpenCommandPalette,
  onOpenQuickCaptureSettings,
  onSelectConversation,
  onRenameConversation,
  onArchiveConversation,
  onArchiveConversations,
  onDeleteConversation,
  onDeleteConversations,
  onMoveChatToProject,
  onMoveChatToPrivate,
  onCycleTheme,
}: SidebarProps) {
  const [search, setSearch] = useState("");
  const [recentShown, setRecentShown] = useState(RECENT_CHATS_SHOWN);
  const [openProjects, setOpenProjects] = useState<ReadonlySet<string>>(
    new Set(),
  );
  // Opening a chat shows where it lives: its project unfolds in the list.
  const activeChatProjectId =
    conversations.find(({ id }) => id === activeConversationId)?.projectId ??
    undefined;
  // So does opening a project's page. A project inside another one is only
  // seen when that one is unfolded too.
  const parentOf = (id: string | null | undefined) =>
    projects.find((project) => project.id === id)?.parentProjectId;
  const chatParentId = parentOf(activeChatProjectId);
  const pageParentId = parentOf(openProjectId);
  const unfold = (...ids: readonly (string | null | undefined)[]) =>
    setOpenProjects((open) => {
      const added = ids.filter((id): id is string => !!id && !open.has(id));
      return added.length === 0 ? open : new Set([...open, ...added]);
    });
  useEffect(
    () =>
      unfold(
        activeChatProjectId,
        chatParentId,
        activeChatProjectId && ownChatsKey(activeChatProjectId),
      ),
    [activeChatProjectId, chatParentId],
  );
  useEffect(
    () => unfold(openProjectId, pageParentId),
    [openProjectId, pageParentId],
  );
  const { projectRoots, projectChildren, projectChats } = useMemo(() => {
    type Project = NonNullable<SidebarProps["projects"]>[number];
    const ids = new Set(projects.map(({ id }) => id));
    const roots: Project[] = [];
    const children = new Map<string, Project[]>();
    const chats = new Map<string, ConversationSummary[]>();

    for (const project of projects) {
      const parentId = project.parentProjectId;
      if (parentId && ids.has(parentId)) {
        const siblings = children.get(parentId) ?? [];
        siblings.push(project);
        children.set(parentId, siblings);
      } else {
        roots.push(project);
      }
    }

    for (const chat of conversations) {
      if (chat.archived === true) continue;
      const projectId = resolveConversationProjectId(chat);
      if (!projectId || !ids.has(projectId)) continue;
      const own = chats.get(projectId) ?? [];
      own.push(chat);
      chats.set(projectId, own);
    }

    return {
      projectRoots: roots,
      projectChildren: children,
      projectChats: chats,
    };
  }, [projects, conversations]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [recentCollapsed, setRecentCollapsed] =
    useState<boolean>(loadRecentCollapsed);
  const [selectMode, setSelectMode] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [openMenuChatId, setOpenMenuChatId] = useState<string | null>(null);
  const [menuSection, setMenuSection] = useState<ChatRowMenuSection>("root");
  const [movingChatId, setMovingChatId] = useState<string | null>(null);
  const [quickCaptureConflict, setQuickCaptureConflict] = useState<{
    readonly hotkey: string;
  } | null>(null);
  const [planBadge, setPlanBadge] = useState<{
    readonly label: string;
    readonly sublabel: string;
  } | null>(null);

  useEffect(() => {
    const sub = (
      window.teyrin as
        | {
            readonly subscription?: {
              readonly status?: () => Promise<{
                readonly available: boolean;
                readonly planName?: string;
                readonly state?: string;
              }>;
            };
          }
        | undefined
    )?.subscription;
    if (!sub?.status) return;
    let alive = true;
    void sub
      .status()
      .then((view) => {
        if (!alive || !view.available) return;
        const active = view.state === "active" || view.state === "grace";
        setPlanBadge(
          active
            ? {
                label: `Teyrin ${view.planName ?? "Plan"}`,
                sublabel: "Usage & billing",
              }
            : {
                label: "Teyrin Plans",
                sublabel: "Sync £7 · Plus £12 · Pro £30",
              },
        );
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  const [dismissedQcHotkey, setDismissedQcHotkey] = useState<string | null>(
    () => {
      try {
        return window.localStorage?.getItem(QC_NOTICE_DISMISSED_KEY) ?? null;
      } catch {
        return null;
      }
    },
  );
  const dismissedQcConflict =
    quickCaptureConflict !== null &&
    dismissedQcHotkey === quickCaptureConflict.hotkey;
  const dismissQcConflict = () => {
    const hotkey = quickCaptureConflict?.hotkey ?? "";
    setDismissedQcHotkey(hotkey);
    try {
      window.localStorage?.setItem(QC_NOTICE_DISMISSED_KEY, hotkey);
    } catch {
      // Storage can be unavailable; the notice then stays dismissed this session.
    }
  };
  const navRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const menuContainerRef = useRef<HTMLDivElement | null>(null);
  const menuTriggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  function closeChatMenu(restoreFocus = false) {
    const closingId = openMenuChatId;
    setOpenMenuChatId(null);
    setMenuSection("root");
    if (restoreFocus && closingId) {
      window.requestAnimationFrame(() => {
        menuTriggerRefs.current[closingId]?.focus();
      });
    }
  }

  useEffect(() => {
    if (!openMenuChatId) return;
    if (!conversations.some((c) => c.id === openMenuChatId)) {
      setOpenMenuChatId(null);
      setMenuSection("root");
    }
  }, [conversations, openMenuChatId]);

  useEffect(() => {
    if (!openMenuChatId) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (menuContainerRef.current?.contains(target)) return;
      const trigger = menuTriggerRefs.current[openMenuChatId];
      if (trigger?.contains(target)) return;
      setOpenMenuChatId(null);
      setMenuSection("root");
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        const closingId = openMenuChatId;
        setOpenMenuChatId(null);
        setMenuSection("root");
        window.requestAnimationFrame(() => {
          menuTriggerRefs.current[closingId]?.focus();
        });
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [openMenuChatId]);

  useEffect(() => {
    if (!openMenuChatId) return;
    const container = menuContainerRef.current;
    if (!container) return;
    const first = container.querySelector<HTMLButtonElement>(
      "button:not(:disabled)",
    );
    first?.focus();
  }, [openMenuChatId, menuSection]);

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const container = menuContainerRef.current;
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

  async function runMoveToProject(
    conversationId: string,
    projectId: string | null,
  ) {
    if (!onMoveChatToProject) return;
    setMovingChatId(conversationId);
    try {
      await onMoveChatToProject(conversationId, projectId);
      closeChatMenu(false);
    } finally {
      setMovingChatId((prev) => (prev === conversationId ? null : prev));
    }
  }

  async function runMoveToPrivate(conversationId: string) {
    if (!onMoveChatToPrivate) return;
    setMovingChatId(conversationId);
    try {
      await onMoveChatToPrivate(conversationId);
      closeChatMenu(false);
    } finally {
      setMovingChatId((prev) => (prev === conversationId ? null : prev));
    }
  }

  useEffect(() => {
    const qc = (
      window.teyrin as
        { readonly quickCapture?: QuickCaptureBridgeWithStatus } | undefined
    )?.quickCapture;
    if (!qc) return;
    let cancelled = false;
    void (async () => {
      try {
        if (qc.status) {
          const st = await qc.status();
          if (!cancelled && st && st.registered === false) {
            setQuickCaptureConflict({
              hotkey: st.hotkey || defaultQuickCaptureLabel(),
            });
            return;
          }
        }
        if (qc.getStatus) {
          const full = await qc.getStatus();
          if (!cancelled && full?.enabled && full.conflict) {
            setQuickCaptureConflict({
              hotkey: full.shortcut || defaultQuickCaptureLabel(),
            });
          }
        }
      } catch {
        // Ignore bridge errors when Quick Capture status isn't available.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const projectNamesById = useMemo(
    () => new Map(projects.map((p) => [p.id, p.name])),
    [projects],
  );
  const query = search.trim().toLocaleLowerCase();
  const archivedCount = useMemo(
    () => conversations.filter((c) => c.archived === true).length,
    [conversations],
  );
  useEffect(() => {
    if (showArchived && archivedCount === 0) setShowArchived(false);
  }, [archivedCount, showArchived]);

  // A project's chats live under that project, unless chats are being picked.
  const filtered = useMemo(
    () =>
      conversations.filter((conv) => {
        const isArchived = conv.archived === true;
        if (showArchived ? !isArchived : isArchived) return false;
        if (!selectMode && !showArchived) {
          const projectId = resolveConversationProjectId(conv);
          return !projectId || !projectNamesById.has(projectId);
        }
        const label = customTitles[conv.id] ?? conv.title;
        return !query || label.toLocaleLowerCase().includes(query);
      }),
    [
      conversations,
      customTitles,
      projectNamesById,
      query,
      selectMode,
      showArchived,
    ],
  );
  // Only drawn rows can be picked, so "Select all" never deletes an unseen chat.
  const shown = useMemo(
    () => filtered.slice(0, recentShown),
    [filtered, recentShown],
  );
  const dateGroups = useMemo(() => groupConversationsByDate(shown), [shown]);

  const activeSelectedIds = conversations
    .map((c) => c.id)
    .filter((id) => selectedIds.has(id));
  const selectedCount = activeSelectedIds.length;
  const allShownSelected =
    shown.length > 0 && shown.every((c) => selectedIds.has(c.id));

  function toggleRecentCollapsed() {
    setRecentCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage?.setItem(
          RECENT_COLLAPSED_STORAGE_KEY,
          String(next),
        );
      } catch {
        // Ignore storage errors in restricted environments.
      }
      if (next) {
        setSelectMode(false);
        setSelectedIds(new Set());
        setConfirmBulkDelete(false);
        setOpenMenuChatId(null);
        setMenuSection("root");
      }
      return next;
    });
  }

  function toggleSelectMode() {
    setOpenMenuChatId(null);
    setMenuSection("root");
    setSearch("");
    setSelectMode((prev) => {
      if (prev) {
        setSelectedIds(new Set());
        setConfirmBulkDelete(false);
      }
      return !prev;
    });
  }

  function renderChatRow(conv: ConversationSummary): React.ReactElement {
    const title = customTitles[conv.id] ?? conv.title;
    const active =
      activeDestination === "chats" && activeConversationId === conv.id;
    const isStreaming = streamingConversationIds.has(conv.id);
    const isSelected = selectedIds.has(conv.id);
    const isMenuOpen =
      !selectMode && editingId !== conv.id && openMenuChatId === conv.id;
    const isMoving = movingChatId === conv.id;
    const currentProjectId = resolveConversationProjectId(
      conv,
      activeProjectId,
    );
    const canMove = Boolean(
      onMoveChatToProject || onMoveChatToPrivate || onArchiveConversation,
    );
    const rowClass = active
      ? isMenuOpen
        ? "sidebar__chat-row sidebar__chat-row--active sidebar__chat-row--menu-open"
        : "sidebar__chat-row sidebar__chat-row--active"
      : isMenuOpen
        ? "sidebar__chat-row sidebar__chat-row--menu-open"
        : "sidebar__chat-row";
    return (
      <li
        className="sidebar__chat-item"
        data-conversation-id={conv.id}
        key={conv.id}
      >
        <div className={rowClass}>
          {selectMode ? (
            <label className="sidebar__chat-select-row" title={title}>
              <input
                aria-label={`Select ${title}`}
                checked={isSelected}
                className="sidebar__chat-checkbox"
                onChange={() => toggleSelectChat(conv.id)}
                type="checkbox"
              />
              <span className="sidebar__chat-title" title={title}>
                {title}
              </span>
              {currentProjectId && projectNamesById.has(currentProjectId) && (
                <span className="sidebar__chat-project">
                  {projectNamesById.get(currentProjectId)}
                </span>
              )}
            </label>
          ) : editingId === conv.id ? (
            <input
              aria-label={`Rename ${title}`}
              autoFocus
              className="sidebar__search-input"
              onBlur={() => commitRename(conv.id)}
              onChange={(event) => setEditDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitRename(conv.id);
                if (event.key === "Escape") setEditingId(null);
              }}
              value={editDraft}
            />
          ) : (
            <>
              <button
                aria-current={active ? "page" : undefined}
                aria-label={title}
                className="sidebar__chat-btn"
                onClick={() => onSelectConversation(conv.id)}
                title={title}
                type="button"
              >
                {isStreaming && (
                  <span
                    aria-hidden="true"
                    className="sidebar__stream-dot"
                    title="Streaming"
                  />
                )}
                <span className="sidebar__chat-title" title={title}>
                  {title}
                </span>
              </button>
              <div className="sidebar__chat-actions">
                {canMove && (
                  <button
                    aria-expanded={isMenuOpen}
                    aria-haspopup="menu"
                    aria-label={`More actions for ${title}`}
                    className="icon-button icon-button--sm sidebar__chat-more-btn"
                    data-testid={`chat-row-more-${conv.id}`}
                    onClick={() => {
                      if (isMenuOpen) {
                        closeChatMenu(false);
                      } else {
                        setOpenMenuChatId(conv.id);
                        setMenuSection("root");
                      }
                    }}
                    ref={(el) => {
                      menuTriggerRefs.current[conv.id] = el;
                    }}
                    title="More actions"
                    type="button"
                  >
                    <span
                      aria-hidden="true"
                      className="sidebar__chat-more-dots"
                    >
                      ···
                    </span>
                  </button>
                )}
                <button
                  aria-label={`Rename ${title}`}
                  className="icon-button icon-button--sm"
                  onClick={() => {
                    closeChatMenu(false);
                    setEditingId(conv.id);
                    setEditDraft(title);
                  }}
                  title="Rename"
                  type="button"
                >
                  <Icon name="edit" />
                </button>
                <button
                  aria-label={`Delete ${title}`}
                  className="icon-button icon-button--sm danger-button"
                  onClick={() => {
                    closeChatMenu(false);
                    onDeleteConversation(conv.id);
                  }}
                  title="Delete"
                  type="button"
                >
                  <Icon name="trash" />
                </button>
              </div>
            </>
          )}
        </div>

        {isMenuOpen && (
          <div
            aria-label={`Actions for ${title}`}
            className="sidebar__chat-menu"
            data-testid={`chat-row-menu-${conv.id}`}
            onKeyDown={handleMenuKeyDown}
            ref={menuContainerRef}
            role="menu"
          >
            {menuSection === "root" && (
              <>
                {onMoveChatToProject && (
                  <button
                    className="sidebar__chat-menu-item"
                    disabled={isMoving}
                    onClick={() => setMenuSection("projects")}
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
                {onArchiveConversation && (
                  <button
                    className="sidebar__chat-menu-item"
                    disabled={isMoving}
                    onClick={() => {
                      closeChatMenu(false);
                      onArchiveConversation(conv.id, conv.archived !== true);
                    }}
                    role="menuitem"
                    type="button"
                  >
                    <Icon name="folder" />
                    <span className="sidebar__chat-menu-label">
                      {conv.archived ? "Restore from archive" : "Archive chat"}
                    </span>
                  </button>
                )}
                {onMoveChatToPrivate && (
                  <button
                    className="sidebar__chat-menu-item"
                    disabled={isMoving}
                    onClick={() => setMenuSection("confirm_private")}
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

            {menuSection === "projects" && (
              <div className="sidebar__chat-menu-sub">
                <div className="sidebar__chat-menu-head">
                  <button
                    aria-label="Back to chat actions"
                    className="sidebar__chat-menu-back"
                    disabled={isMoving}
                    onClick={() => setMenuSection("root")}
                    type="button"
                  >
                    ← Back
                  </button>
                  <span className="sidebar__chat-menu-title">
                    Move to project
                  </span>
                </div>
                {projects.length === 0 && currentProjectId === null ? (
                  <p className="sidebar__chat-menu-empty">No projects yet.</p>
                ) : (
                  <>
                    {projectRoots
                      .flatMap((root) => [
                        root,
                        ...(projectChildren.get(root.id) ?? []),
                      ])
                      .map((project) => {
                        const isCurrent = currentProjectId === project.id;
                        return (
                          <button
                            aria-checked={isCurrent}
                            className="sidebar__chat-menu-item"
                            data-current={isCurrent ? "true" : "false"}
                            disabled={isMoving || isCurrent}
                            key={project.id}
                            onClick={() =>
                              void runMoveToProject(conv.id, project.id)
                            }
                            role="menuitemradio"
                            type="button"
                          >
                            <Icon name="folder" />
                            <span className="sidebar__chat-menu-label">
                              {project.parentProjectId &&
                                projectNamesById.has(project.parentProjectId) &&
                                `${projectNamesById.get(project.parentProjectId)} › `}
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
                    {currentProjectId !== null && (
                      <button
                        aria-checked={false}
                        className="sidebar__chat-menu-item sidebar__chat-menu-item--divider"
                        disabled={isMoving}
                        onClick={() => void runMoveToProject(conv.id, null)}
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

            {menuSection === "confirm_private" && (
              <div
                aria-label="Confirm move to Private Vault"
                className="sidebar__chat-menu-confirm"
                data-testid="move-to-private-confirm"
                role="group"
              >
                <p className="sidebar__chat-menu-confirm-text">
                  Move “{conv.title}” to your Private Vault? It is encrypted
                  there and the regular copy is deleted.
                </p>
                <div className="sidebar__chat-menu-confirm-actions">
                  <button
                    className="primary-button sidebar__chat-menu-btn"
                    disabled={isMoving}
                    onClick={() => void runMoveToPrivate(conv.id)}
                    type="button"
                  >
                    {isMoving ? "Moving…" : "Move to Private"}
                  </button>
                  <button
                    className="secondary-button sidebar__chat-menu-btn"
                    disabled={isMoving}
                    onClick={() => closeChatMenu(true)}
                    type="button"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </li>
    );
  }

  function toggleOpen(key: string) {
    setOpenProjects((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function renderProject(
    project: NonNullable<SidebarProps["projects"]>[number],
  ): React.ReactElement {
    const children = projectChildren.get(project.id) ?? [];
    const chats = projectChats.get(project.id) ?? [];
    const canExpand = children.length > 0 || chats.length > 0;
    const expanded = canExpand && openProjects.has(project.id);
    // Below the projects inside it, its own chats would pass for theirs. They
    // stay folded under a line that says whose they are.
    const ownChats = ownChatsKey(project.id);
    const labelChats = children.length > 0;
    const showChats =
      chats.length > 0 && (!labelChats || openProjects.has(ownChats));
    const isOpenPage =
      activeDestination === "projects" && openProjectId === project.id;
    return (
      <div className="sidebar__project" key={project.id}>
        <div
          className={
            isOpenPage
              ? "sidebar__project-row sidebar__project-row--active"
              : "sidebar__project-row"
          }
        >
          <button
            aria-expanded={expanded}
            aria-label={`${expanded ? "Hide" : "Show"} what is in ${project.name}`}
            className="sidebar__project-toggle"
            data-parent={children.length > 0 || undefined}
            disabled={!canExpand}
            type="button"
            onClick={() => {
              toggleOpen(project.id);
            }}
          >
            <Icon className="sidebar__project-folder" name="folder" />
            <Icon
              className={
                expanded
                  ? "sidebar__section-chevron"
                  : "sidebar__section-chevron sidebar__section-chevron--collapsed"
              }
              name="chevron"
            />
          </button>
          <button
            aria-current={isOpenPage ? "page" : undefined}
            className="sidebar__project-name"
            onClick={() => onOpenProject?.(project.id)}
            title={project.name}
            type="button"
          >
            {project.name}
          </button>
          <button
            aria-label={`New chat in ${project.name}`}
            className="icon-button icon-button--sm sidebar__project-new"
            title="New chat in this project"
            type="button"
            onClick={() => {
              setOpenProjects((current) => new Set([...current, project.id]));
              onNewProjectChat?.(project.id);
            }}
          >
            <Icon name="plus" />
          </button>
        </div>
        {expanded && (
          <div className="sidebar__project-children">
            {children.map(renderProject)}
            {labelChats && chats.length > 0 && (
              <button
                aria-expanded={showChats}
                className="sidebar__own-chats"
                onClick={() => toggleOpen(ownChats)}
                type="button"
              >
                <Icon
                  className={
                    showChats
                      ? "sidebar__section-chevron"
                      : "sidebar__section-chevron sidebar__section-chevron--collapsed"
                  }
                  name="chevron"
                />
                <span>Chats in {project.name}</span>
                <small>{chats.length}</small>
              </button>
            )}
            {showChats && (
              <ul
                aria-label={`Recent chats in ${project.name}`}
                className="sidebar__project-chats"
              >
                {chats.slice(0, PROJECT_CHATS_SHOWN).map(renderChatRow)}
                {chats.length > PROJECT_CHATS_SHOWN && (
                  <li>
                    <button
                      className="sidebar__more-chats"
                      onClick={() =>
                        onOpenProject?.(project.id, { allChats: true })
                      }
                      type="button"
                    >
                      All {chats.length} chats
                    </button>
                  </li>
                )}
              </ul>
            )}
          </div>
        )}
      </div>
    );
  }

  function toggleSelectChat(id: string) {
    setConfirmBulkDelete(false);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectAllShown() {
    setConfirmBulkDelete(false);
    if (allShownSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const conv of shown) next.delete(conv.id);
        return next;
      });
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const conv of shown) next.add(conv.id);
        return next;
      });
    }
  }

  async function runBulkArchive() {
    if (activeSelectedIds.length === 0) return;
    const nextArchived = !showArchived;
    if (onArchiveConversations) {
      await onArchiveConversations(activeSelectedIds, nextArchived);
    } else if (onArchiveConversation) {
      for (const id of activeSelectedIds) {
        onArchiveConversation(id, nextArchived);
      }
    }
    setSelectedIds(new Set());
    setConfirmBulkDelete(false);
    setSelectMode(false);
  }

  async function runBulkDelete() {
    if (activeSelectedIds.length === 0) return;
    if (onDeleteConversations) {
      await onDeleteConversations(activeSelectedIds);
    } else {
      for (const id of activeSelectedIds) {
        onDeleteConversation(id);
      }
    }
    setSelectedIds(new Set());
    setConfirmBulkDelete(false);
    setSelectMode(false);
  }

  function handleNavKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const target =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? PRIMARY_NAV.length - 1
          : (index +
              (event.key === "ArrowDown" ? 1 : -1) +
              PRIMARY_NAV.length) %
            PRIMARY_NAV.length;
    navRefs.current[target]?.focus();
  }

  function commitRename(id: string) {
    const next = editDraft.trim();
    if (next) onRenameConversation(id, next);
    setEditingId(null);
  }

  const themeLabel =
    themePreference === "dark"
      ? "Dark"
      : themePreference === "light"
        ? "Light"
        : "System";

  return (
    <aside className="sidebar" aria-label="Sidebar">
      <div className="sidebar__header">
        {!collapsed && (
          <button
            className="sidebar__brand"
            onClick={() => onSelectDestination("chats")}
            type="button"
          >
            <img alt="" className="sidebar__mark" src={teyrinMark} />
            <span>Teyrin</span>
          </button>
        )}
        <button
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          className="icon-button"
          onClick={onToggleCollapse}
          title={
            collapsed
              ? `Expand sidebar (${primaryModLabel()}+B)`
              : `Collapse sidebar (${primaryModLabel()}+B)`
          }
          type="button"
        >
          <Icon name="sidebar" />
        </button>
      </div>

      <div className="sidebar__actions">
        <button
          aria-label="New chat"
          className={collapsed ? "icon-button" : "sidebar__new-chat"}
          onClick={onNewChat}
          title={`New chat (${primaryModLabel()}+N)`}
          type="button"
        >
          <Icon name="plus" />
          {!collapsed && <span>New chat</span>}
        </button>
        <button
          aria-label="Quick search"
          className="icon-button"
          onClick={onOpenCommandPalette}
          title={`Quick search (${primaryModLabel()}+K)`}
          type="button"
        >
          <Icon name="search" />
        </button>
      </div>

      <nav aria-label="Primary" className="sidebar__nav">
        {(pendingApprovalCount > 0 || collapsed) && (
          <button
            aria-current={activeDestination === "chats" ? "page" : undefined}
            aria-label={
              pendingApprovalCount > 0
                ? `Waiting for you: ${pendingApprovalCount}`
                : "Chats"
            }
            className={
              pendingApprovalCount > 0
                ? "sidebar__nav-item sidebar__nav-item--waiting"
                : "sidebar__nav-item"
            }
            onClick={() => onSelectDestination("chats")}
            title={
              pendingApprovalCount > 0
                ? `${pendingApprovalCount} waiting for your OK`
                : "Chats"
            }
            type="button"
          >
            <Icon name={pendingApprovalCount > 0 ? "shield" : "message"} />
            {!collapsed && <span>Waiting for you</span>}
            {!collapsed && (
              <span className="sidebar__nav-badge">{pendingApprovalCount}</span>
            )}
          </button>
        )}
        {PRIMARY_NAV.map((item, index) => (
          <button
            aria-current={
              activeDestination === item.id &&
              !(item.id === "projects" && openProjectId)
                ? "page"
                : undefined
            }
            aria-label={item.label}
            className="sidebar__nav-item"
            key={item.id}
            onClick={() => onSelectDestination(item.id)}
            onKeyDown={(event) => handleNavKeyDown(event, index)}
            ref={(el) => {
              navRefs.current[index] = el;
            }}
            title={collapsed ? item.label : undefined}
            type="button"
          >
            <Icon name={item.icon} />
            {!collapsed && <span>{item.label}</span>}
            {!collapsed &&
              item.id === "automations" &&
              proactiveUnreadCount > 0 && (
                <span
                  className="sidebar__nav-badge"
                  title={`${proactiveUnreadCount} thing${proactiveUnreadCount === 1 ? "" : "s"} for you to look at`}
                >
                  {proactiveUnreadCount}
                </span>
              )}
          </button>
        ))}
      </nav>

      {!collapsed && (
        <div className="sidebar__scroll">
          {projects.length > 0 && !selectMode && (
            <section className="sidebar__projects" aria-label="Project chats">
              <h2 className="sidebar__section-title">Your projects</h2>
              {projectRoots.map((project) => renderProject(project))}
            </section>
          )}
          <div className="sidebar__chats">
            <div className="sidebar__section-head">
              <button
                aria-expanded={!recentCollapsed}
                className="sidebar__section-toggle"
                onClick={toggleRecentCollapsed}
                type="button"
              >
                <span className="sidebar__section-title">
                  {showArchived
                    ? `Archived (${archivedCount})`
                    : "Recent chats"}
                </span>
                <Icon
                  className={
                    recentCollapsed
                      ? "sidebar__section-chevron sidebar__section-chevron--collapsed"
                      : "sidebar__section-chevron"
                  }
                  name="chevron"
                />
              </button>
              <div className="sidebar__section-actions">
                {!recentCollapsed && archivedCount > 0 && (
                  <button
                    aria-pressed={showArchived}
                    className="sidebar__select-btn"
                    onClick={() => {
                      setShowArchived((prev) => !prev);
                      setSelectedIds(new Set());
                      setConfirmBulkDelete(false);
                    }}
                    type="button"
                  >
                    {showArchived ? "Active" : `Archived (${archivedCount})`}
                  </button>
                )}
                {!recentCollapsed && filtered.length > 0 && (
                  <button
                    aria-pressed={selectMode}
                    className="sidebar__select-btn"
                    onClick={toggleSelectMode}
                    type="button"
                  >
                    {selectMode ? "Cancel" : "Select"}
                  </button>
                )}
              </div>
            </div>
            {!recentCollapsed && (
              <>
                {selectMode && (
                  <div className="sidebar__search">
                    <Icon className="sidebar__search-icon" name="search" />
                    <input
                      aria-label="Filter chats"
                      className="sidebar__search-input"
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder="Search chats…"
                      type="search"
                      value={search}
                    />
                  </div>
                )}
                {selectMode && (
                  <div
                    aria-label="Bulk chat actions"
                    className="sidebar__bulk-bar"
                  >
                    <button
                      className="sidebar__select-btn"
                      onClick={toggleSelectAllShown}
                      type="button"
                    >
                      {allShownSelected ? "Clear all" : "Select all"}
                    </button>
                    {confirmBulkDelete ? (
                      <div className="sidebar__bulk-confirm">
                        <button
                          className="sidebar__bulk-delete"
                          onClick={() => void runBulkDelete()}
                          type="button"
                        >
                          Confirm ({selectedCount})
                        </button>
                        <button
                          className="sidebar__select-btn"
                          onClick={() => setConfirmBulkDelete(false)}
                          type="button"
                        >
                          Keep
                        </button>
                      </div>
                    ) : (
                      <div className="sidebar__bulk-confirm">
                        {(onArchiveConversations || onArchiveConversation) && (
                          <button
                            className="sidebar__bulk-archive"
                            disabled={selectedCount === 0}
                            onClick={() => void runBulkArchive()}
                            type="button"
                          >
                            {showArchived
                              ? `Restore (${selectedCount})`
                              : `Archive (${selectedCount})`}
                          </button>
                        )}
                        <button
                          className="sidebar__bulk-delete"
                          disabled={selectedCount === 0}
                          onClick={() => setConfirmBulkDelete(true)}
                          type="button"
                        >
                          Delete ({selectedCount})
                        </button>
                      </div>
                    )}
                  </div>
                )}
                <ul className="sidebar__chat-list" aria-label="Conversations">
                  {conversationLoadFailed && (
                    <li className="muted" role="status">
                      Chat history could not be loaded.{" "}
                      <button
                        className="text-button"
                        onClick={onRetryConversationLoad}
                        type="button"
                      >
                        Retry
                      </button>
                    </li>
                  )}
                  {filtered.length === 0
                    ? !conversationLoadFailed && (
                        <li
                          className="muted"
                          style={{
                            padding: "8px 10px",
                            fontSize: "var(--teyrin-text-xs)",
                          }}
                        >
                          {query ? "No matching chats" : "No chats yet"}
                        </li>
                      )
                    : dateGroups.map((group) => (
                        <li
                          className="sidebar__date-group"
                          data-date-group={group.label}
                          key={group.label}
                        >
                          <div className="sidebar__date-group-label">
                            {group.label}
                          </div>
                          <ul
                            aria-label={group.label}
                            className="sidebar__date-group-items"
                          >
                            {group.items.map((conv) => renderChatRow(conv))}
                          </ul>
                        </li>
                      ))}
                  {filtered.length > shown.length && (
                    <li>
                      <button
                        className="sidebar__more-chats"
                        onClick={() =>
                          setRecentShown((count) => count + RECENT_CHATS_SHOWN)
                        }
                        type="button"
                      >
                        Show older chats
                      </button>
                    </li>
                  )}
                </ul>
              </>
            )}
          </div>
        </div>
      )}

      {!collapsed && quickCaptureConflict && !dismissedQcConflict && (
        <div
          className="sidebar__qc-notice"
          data-testid="quick-capture-conflict-notice"
          role="status"
        >
          <div className="sidebar__qc-notice-body">
            <Icon className="sidebar__qc-notice-icon" name="warning" />
            <span>
              Quick Capture ({quickCaptureConflict.hotkey}) is in use by another
              app.
            </span>
          </div>
          <div className="sidebar__qc-notice-actions">
            {onOpenQuickCaptureSettings && (
              <button
                className="sidebar__qc-notice-link"
                onClick={onOpenQuickCaptureSettings}
                type="button"
              >
                Change
              </button>
            )}
            <button
              aria-label="Dismiss Quick Capture notice"
              className="icon-button icon-button--sm"
              onClick={dismissQcConflict}
              title="Dismiss"
              type="button"
            >
              <Icon name="close" />
            </button>
          </div>
        </div>
      )}

      {updateReady !== null && (
        <UpdateNotice
          byHand={updateReady.byHand === true}
          collapsed={collapsed}
          onOpenSettings={() => onOpenUpdate?.()}
          version={updateReady.version}
        />
      )}
      {planBadge !== null && onOpenPlans && (
        <div
          style={{
            padding: collapsed ? "0 6px 4px" : "0 10px 6px",
          }}
        >
          <button
            aria-label={`${planBadge.label} — ${planBadge.sublabel}`}
            className="sidebar__nav-item"
            data-testid="sidebar-plans-button"
            onClick={onOpenPlans}
            style={{
              border: "1px solid var(--teyrin-border)",
              borderRadius: "10px",
              justifyContent: collapsed ? "center" : "space-between",
              width: "100%",
            }}
            title={
              collapsed
                ? `${planBadge.label} (${planBadge.sublabel})`
                : undefined
            }
            type="button"
          >
            <span
              style={{
                alignItems: "center",
                display: "inline-flex",
                gap: "8px",
              }}
            >
              <Icon name="spark" />
              {!collapsed && <span>{planBadge.label}</span>}
            </span>
            {!collapsed && (
              <span
                className="muted"
                style={{ fontSize: "var(--teyrin-text-xs)" }}
              >
                {planBadge.sublabel}
              </span>
            )}
          </button>
        </div>
      )}
      <div className="sidebar__footer">
        <button
          aria-current={activeDestination === "settings" ? "page" : undefined}
          aria-label="Settings"
          className="sidebar__nav-item sidebar__settings"
          onClick={() => onSelectDestination("settings")}
          title={collapsed ? "Settings" : undefined}
          type="button"
        >
          <Icon name="settings" />
          {!collapsed && <span>Settings</span>}
        </button>
        <button
          aria-label={`Theme: ${themeLabel}`}
          className="icon-button"
          onClick={onCycleTheme}
          title={`Theme: ${themeLabel} (click to switch)`}
          type="button"
        >
          <Icon name="theme" />
        </button>
      </div>
    </aside>
  );
}
