import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";

import "../styles/wave-c-features.css";

import { Icon } from "../components";
import { ChatBuildArtifacts } from "./ChatBuildArtifacts";
import type { InteractiveArtifactPayload } from "../markdown/artifact-extract";
import { MarkdownContent } from "../markdown/MarkdownContent";
import { isOrchestrationPrerequisiteBlocked } from "../services/chat-bridge";
import {
  countEditedFilesFromSteps,
  pageToSeeFromSteps,
  formatToolStepLabel,
  livePlanFromSteps,
  passedChecksFromSteps,
  PLAN_STEP_NAME,
} from "../services/tool-step-format";
import type { ChosenTurn, MessageVersion } from "../services/chat-versions";
import { formatArtifactDisplayFilename } from "../utils/artifact-filename";
import { useSmoothedStreamText } from "../utils/streaming-text-smoother";
import {
  plainVerificationReason,
  splitVerificationNotice,
} from "../utils/verification-notice";
import type {
  MemoryScopeKind,
  RichArtifactRef,
  RichChatMessage,
  RichCitation,
  RichMemorySavedItem,
  RichMemoryUsedItem,
  RichToolStep,
} from "../store/chat-store";
import {
  citationTitleLabel,
  errorMessage,
  formatBytes,
  formatFriendlyModelLabel,
  formatUsd,
  needsModelSetup,
} from "../types/app";
import { formatMarkdownWithCitationsForExport } from "../markdown/parser";
import { THIS_COMPUTER } from "../utils/platform-copy";
import type { ChatMode } from "./Composer";
import {
  formatElapsed,
  LivePlanCard,
  ResultCard,
  WorkingStatusLine,
} from "./RunProgress";
import {
  fetchArtifactPreviewPages,
  fetchArtifactWorkbook,
  isSafeImagePreviewUrl,
  officeOpenAppLabel,
  type ArtifactPreviewPageV1,
} from "./ArtifactPreviewDrawer";
import { OrchestrationCard } from "./OrchestrationCard";
import { ReportReplyButton, ReportReplyDialog } from "./ReportReply";
import {
  extractPlanFromMarkdown,
  PlanChecklistCard,
} from "./PlanChecklistCard";

function BranchIcon() {
  return (
    <svg
      aria-hidden="true"
      className="app-icon"
      fill="none"
      viewBox="0 0 24 24"
    >
      <circle cx="6" cy="6" r="2.5" stroke="currentColor" strokeWidth="1.7" />
      <circle cx="18" cy="8" r="2.5" stroke="currentColor" strokeWidth="1.7" />
      <circle cx="6" cy="18" r="2.5" stroke="currentColor" strokeWidth="1.7" />
      <path
        d="M6 8.5v7M18 10.5c0 4-3 5-6 5H8.5"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.7"
      />
    </svg>
  );
}

function memoryScopeLabel(scope: MemoryScopeKind): string {
  return scope === "workspace_private" ? "Project" : "Global";
}

function whatEndsLikePeanut(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return lower === "peanuts" || lower === "nuts";
}

function truncateShortLabel(value: string): string {
  const clean = value.replace(/\s+/gu, " ").trim();
  if (clean.length <= 48) return clean;
  return `${clean.slice(0, 45).trimEnd()}...`;
}

export function deriveFallbackShortMemoryLabel(rawText: string): string {
  const raw = rawText
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[.!?]+$/u, "")
    .trim();
  if (!raw) return "a saved note";

  const relativeAllergy = raw.match(
    /\b(?:my|your)\s+(daughter|son|wife|husband|partner|spouse|mum|mom|dad|mother|father|brother|sister|child|friend)\s+is\s+allergic\s+to\s+([a-z0-9 -]{2,32})/iu,
  );
  if (relativeAllergy) {
    const who = relativeAllergy[1]!.toLowerCase();
    const what = relativeAllergy[2]!
      .trim()
      .toLowerCase()
      .replace(/s$/u, (s) =>
        s === "s" && whatEndsLikePeanut(relativeAllergy[2]!) ? "" : s,
      );
    return truncateShortLabel(`your ${who}'s ${what} allergy`);
  }

  const ownAllergyHave = raw.match(
    /\b(?:have|has)\s+(?:a|an)\s+([a-z0-9 -]{2,28}?)\s+allergy\b/iu,
  );
  if (ownAllergyHave) {
    return truncateShortLabel(
      `your ${ownAllergyHave[1]!.trim().toLowerCase()} allergy`,
    );
  }

  const ownAllergicTo = raw.match(/\ballergic\s+to\s+([a-z0-9 -]{2,28})/iu);
  if (ownAllergicTo) {
    const item = ownAllergicTo[1]!
      .trim()
      .toLowerCase()
      .replace(/s$/u, (s) => (whatEndsLikePeanut(ownAllergicTo[1]!) ? "" : s));
    return truncateShortLabel(`your ${item} allergy`);
  }

  const petMatch = raw.match(
    /\b(dog|puppy|cat|kitten|rabbit|hamster|pet)\s+(?:is\s+)?(?:called|named)\s+([A-Z][A-Za-z'’-]{1,24})\b/u,
  );
  if (petMatch) {
    return truncateShortLabel(
      `your ${petMatch[1]!.toLowerCase()} ${petMatch[2]!}`,
    );
  }

  const familyMatch = raw.match(
    /\b(?:my|your)\s+(wife|husband|partner|spouse|daughter|son|mum|mom|dad|brother|sister)\s+(?:is\s+)?(?:called|named)\s+([A-Z][A-Za-z'’-]{1,24})\b/iu,
  );
  if (familyMatch) {
    return truncateShortLabel(
      `your ${familyMatch[1]!.toLowerCase()} ${familyMatch[2]!}`,
    );
  }

  const jobMatch = raw.match(
    /\b(?:new\s+job|work(?:s|ing)?|job)\s+(?:at|for)\s+([A-Z][A-Za-z0-9&'’ .-]{1,28}?)(?:\s+(?:now|since|from)\b|$)/u,
  );
  if (jobMatch) {
    return truncateShortLabel(`your job at ${jobMatch[1]!.trim()}`);
  }

  const homeMatch = raw.match(
    /\b(?:live[sd]?|moved|house|home|based)\s+(?:in|to)\s+([A-Z][A-Za-z'’-]+(?:\s+[A-Z][A-Za-z'’-]+)?)/u,
  );
  if (homeMatch) {
    return truncateShortLabel(`your home in ${homeMatch[1]!.trim()}`);
  }

  const tripMatch = raw.match(
    /\b(?:going|heading|travelling|traveling|flying)\s+to\s+([A-Z][A-Za-z'’-]+(?:\s+[A-Z][A-Za-z'’-]+)?)/u,
  );
  if (tripMatch) {
    return truncateShortLabel(`your trip to ${tripMatch[1]!.trim()}`);
  }

  if (/\btype\s*1\s+diabet(?:ic|es)\b/iu.test(raw)) {
    return "your type 1 diabetes note";
  }
  if (/\bdiabet(?:ic|es)\b/iu.test(raw)) {
    return "your diabetes note";
  }

  const cleaned = raw
    .replace(
      /^(?:you\s+(?:are|have|live|work|prefer|stated\s+that\s+you)|i\s+(?:am|have|live|work|prefer)|i['’]m|i['’]ve\s+got|we['’]ve\s+got|we\s+have|your|my|our)\s+/iu,
      "",
    )
    .trim();
  const label = cleaned ? `your ${cleaned}` : raw;
  return truncateShortLabel(label);
}

export function formatMemoryUsedPillLabel(
  items: readonly RichMemoryUsedItem[],
): string {
  if (items.length === 0) return "Used: a saved note";
  const first = items[0]!;
  const firstLabel =
    first.shortLabel?.trim() || deriveFallbackShortMemoryLabel(first.text);
  return items.length > 1
    ? `Used: ${firstLabel} +${items.length - 1}`
    : `Used: ${firstLabel}`;
}

function formatMemorySourceDate(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d{4}-\d{2}-\d{2}(?:[T\s].*)?$/u.test(trimmed)) {
    const dateValue =
      trimmed.length === 10 ? `${trimmed}T00:00:00.000Z` : trimmed;
    const parsed = Date.parse(dateValue);
    if (Number.isFinite(parsed)) {
      return new Intl.DateTimeFormat("en-GB", {
        day: "numeric",
        month: "short",
        timeZone: "UTC",
        year: "numeric",
      }).format(new Date(parsed));
    }
  }
  return trimmed;
}

async function editInlineMemoryRecord(
  recordId: string,
  text: string,
  scope: MemoryScopeKind,
): Promise<void> {
  const api = window.teyrin?.memory;
  if (!api) {
    throw new Error("Memory editing is unavailable.");
  }
  await api.edit({ recordId, text, scope });
}

export interface SensitiveMemoryPromptItem {
  readonly conversationId?: string;
  readonly messageHash?: string;
  readonly pendingId: string;
  readonly reason?: string;
  readonly scope?: MemoryScopeKind;
  readonly text: string;
}

export function SensitiveMemoryPromptList({
  items,
  onResolved,
}: {
  readonly items: readonly SensitiveMemoryPromptItem[];
  readonly onResolved: (
    item: SensitiveMemoryPromptItem,
    decision: "accept" | "dismiss",
    recordId?: string,
  ) => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  if (items.length === 0) return null;

  async function handleRespond(
    item: SensitiveMemoryPromptItem,
    decision: "accept" | "dismiss",
  ) {
    const responder =
      window.teyrin?.memory?.respondPending ??
      window.teyrin?.memoryRespondPending;
    setBusyId(item.pendingId);
    setErrorText(null);
    try {
      const result = responder
        ? await responder({ decision, pendingId: item.pendingId })
        : undefined;
      onResolved(item, decision, result?.recordId);
    } catch (error) {
      setErrorText(
        errorMessage(error, "Could not update this memory preference."),
      );
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div
      className="memory-saved-wrap"
      role="region"
      aria-label="Remember this?"
    >
      {items.map((item) => {
        const isBusy = busyId === item.pendingId;
        return (
          <div
            className="memory-saved-chip memory-sensitive-card"
            data-testid="memory-sensitive-card"
            key={item.pendingId}
          >
            <Icon className="memory-chip__icon" name="memory" />
            <span className="memory-saved-chip__label">Remember this?</span>
            <span className="memory-saved-chip__text">{item.text}</span>
            <div className="memory-saved-chip__actions">
              <button
                className="memory-chip-btn memory-chip-btn--primary"
                disabled={isBusy}
                onClick={() => void handleRespond(item, "accept")}
                type="button"
              >
                Remember
              </button>
              <button
                className="memory-chip-btn"
                disabled={isBusy}
                onClick={() => void handleRespond(item, "dismiss")}
                type="button"
              >
                Don&apos;t save
              </button>
            </div>
          </div>
        );
      })}
      {errorText && <span className="memory-chip-error">{errorText}</span>}
    </div>
  );
}

export function MemorySavedChips({
  conversationId,
  items,
}: {
  readonly conversationId?: string;
  readonly items: readonly RichMemorySavedItem[];
}) {
  const [expanded, setExpanded] = useState(false);
  const [undoneById, setUndoneById] = useState<
    Readonly<Record<string, { readonly restoredCount: number }>>
  >({});
  const [editedTextById, setEditedTextById] = useState<
    Readonly<Record<string, string>>
  >({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  async function handleUndo(item: RichMemorySavedItem) {
    const undoFn = window.teyrin?.memory?.undo ?? window.teyrin?.memoryUndo;
    const forgetFn = window.teyrin?.memory?.forget;
    if (!undoFn && !forgetFn) return;
    setBusyId(item.recordId);
    setErrorText(null);
    try {
      let restoredCount = item.supersededIds?.length ?? 0;
      if (undoFn) {
        const result = await undoFn({
          recordId: item.recordId,
          ...(conversationId ? { conversationId } : {}),
          ...(item.messageHash ? { messageHash: item.messageHash } : {}),
          ...(item.action === "removed" ? { restore: true } : {}),
        });
        if (item.action === "removed") {
          restoredCount = 0;
        } else if (result && Array.isArray(result.restoredIds)) {
          restoredCount = result.restoredIds.length;
        }
      } else if (forgetFn && item.action !== "removed") {
        await forgetFn(item.recordId);
      }
      setUndoneById((prev) => ({
        ...prev,
        [item.recordId]: { restoredCount },
      }));
      if (editingId === item.recordId) {
        setEditingId(null);
        setEditDraft("");
      }
    } catch (error) {
      setErrorText(errorMessage(error, "Could not undo this saved memory."));
    } finally {
      setBusyId(null);
    }
  }

  async function handleSaveEdit(item: RichMemorySavedItem) {
    const nextText = editDraft.trim();
    if (!nextText) return;
    setBusyId(item.recordId);
    setErrorText(null);
    try {
      await editInlineMemoryRecord(item.recordId, nextText, item.scope);
      setEditedTextById((prev) => ({ ...prev, [item.recordId]: nextText }));
      setEditingId(null);
      setEditDraft("");
    } catch (error) {
      setErrorText(errorMessage(error, "Could not update this memory."));
    } finally {
      setBusyId(null);
    }
  }

  function renderItemRow(item: RichMemorySavedItem, showScopeAlways: boolean) {
    const undoneState = undoneById[item.recordId];
    const isUndone = undoneState !== undefined;
    const isEditing = editingId === item.recordId;
    const isBusy = busyId === item.recordId;
    const displayText = editedTextById[item.recordId] ?? item.text;

    if (isUndone) {
      return (
        <div
          className="memory-saved-chip memory-saved-chip--forgotten"
          data-testid="memory-saved-chip-undone"
          key={item.recordId}
        >
          <Icon className="memory-chip__icon" name="memory" />
          <span className="memory-saved-chip__label">
            {item.action === "removed" ? "Kept" : "Undone"}
          </span>
          <span className="memory-saved-chip__text">{displayText}</span>
          {undoneState.restoredCount > 0 && (
            <span
              className="memory-saved-chip__restored"
              data-testid="memory-restored-count"
            >
              Restored {undoneState.restoredCount} replaced{" "}
              {undoneState.restoredCount === 1 ? "memory" : "memories"}
            </span>
          )}
        </div>
      );
    }

    if (isEditing) {
      return (
        <form
          className="memory-saved-chip memory-saved-chip--editing"
          key={item.recordId}
          onSubmit={(event) => {
            event.preventDefault();
            void handleSaveEdit(item);
          }}
        >
          <Icon className="memory-chip__icon" name="memory" />
          <input
            aria-label="Edit saved memory"
            autoFocus
            className="memory-saved-chip__input"
            disabled={isBusy}
            onChange={(event) => setEditDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setEditingId(null);
                setEditDraft("");
              }
            }}
            value={editDraft}
          />
          <div className="memory-saved-chip__actions">
            <button
              className="memory-chip-btn memory-chip-btn--primary"
              disabled={isBusy || !editDraft.trim()}
              type="submit"
            >
              {isBusy ? "Saving…" : "Save"}
            </button>
            <button
              className="memory-chip-btn"
              disabled={isBusy}
              onClick={() => {
                setEditingId(null);
                setEditDraft("");
              }}
              type="button"
            >
              Cancel
            </button>
          </div>
        </form>
      );
    }

    return (
      <div
        className="memory-saved-chip"
        data-testid="memory-saved-chip"
        key={item.recordId}
      >
        <Icon className="memory-chip__icon" name="memory" />
        <span className="memory-saved-chip__text">{displayText}</span>
        {(showScopeAlways || item.scope === "workspace_private") && (
          <span
            className={
              item.scope === "workspace_private"
                ? "memory-scope-badge memory-scope-badge--project"
                : "memory-scope-badge"
            }
          >
            {memoryScopeLabel(item.scope)}
          </span>
        )}
        <div className="memory-saved-chip__actions">
          <span
            className="memory-saved-chip__notice"
            data-testid="memory-saved-notice"
          >
            <span className="memory-saved-chip__label">
              {item.action === "removed" ? "Removed" : "Saved"}
            </span>
            <span aria-hidden="true" className="memory-saved-chip__sep">
              {" · "}
            </span>
            <button
              className="memory-chip-btn memory-chip-btn--undo"
              disabled={isBusy}
              onClick={() => void handleUndo(item)}
              type="button"
            >
              {isBusy ? "Undoing…" : "Undo"}
            </button>
          </span>
          {item.action !== "removed" && (
            <button
              className="memory-chip-btn"
              disabled={isBusy}
              onClick={() => {
                setEditingId(item.recordId);
                setEditDraft(displayText);
                setErrorText(null);
              }}
              type="button"
            >
              Edit
            </button>
          )}
        </div>
      </div>
    );
  }

  if (items.length === 1) {
    return (
      <div className="memory-saved-wrap" role="status">
        {renderItemRow(items[0]!, false)}
        {errorText && <span className="memory-chip-error">{errorText}</span>}
      </div>
    );
  }

  const allUndone = items.every((item) => Boolean(undoneById[item.recordId]));
  const summaryLabel = allUndone
    ? `Undone (${items.length})`
    : items.some((item) => item.action === "removed")
      ? `Memory changed (${items.length}) · Undo`
      : `Saved (${items.length}) · Undo`;

  return (
    <div className="memory-saved-wrap" role="status">
      <button
        aria-expanded={expanded}
        className={
          allUndone
            ? "memory-saved-summary memory-saved-summary--forgotten"
            : "memory-saved-summary"
        }
        onClick={() => setExpanded((prev) => !prev)}
        type="button"
      >
        <Icon className="memory-chip__icon" name="memory" />
        <span>{summaryLabel}</span>
        <Icon
          className={
            expanded
              ? "memory-chip__chevron memory-chip__chevron--open"
              : "memory-chip__chevron"
          }
          name="chevron"
        />
      </button>
      {expanded && (
        <div className="memory-saved-list">
          {items.map((item) => renderItemRow(item, true))}
        </div>
      )}
      {errorText && <span className="memory-chip-error">{errorText}</span>}
    </div>
  );
}

function MemoryUsedPanel({
  googleWorkspaceProtected = false,
  items,
  onJumpToConversation,
}: {
  readonly googleWorkspaceProtected?: boolean;
  readonly items: readonly RichMemoryUsedItem[];
  readonly onJumpToConversation?: (conversationId: string) => void;
}) {
  const [pinnedById, setPinnedById] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [forgottenIds, setForgottenIds] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const api = window.teyrin?.memory;
  const canPin = Boolean(api);

  async function handleTogglePin(
    item: RichMemoryUsedItem,
    nextPinned: boolean,
  ) {
    if (!api) return;
    setBusyId(item.recordId);
    setErrorText(null);
    try {
      await api.setPinned({ recordId: item.recordId, pinned: nextPinned });
      setPinnedById((prev) => ({ ...prev, [item.recordId]: nextPinned }));
    } catch (error) {
      setErrorText(errorMessage(error, "Could not update pin status."));
    } finally {
      setBusyId(null);
    }
  }

  async function handleForget(recordId: string) {
    if (!api) return;
    setBusyId(recordId);
    setErrorText(null);
    try {
      await api.forget(recordId);
      setForgottenIds((prev) => ({ ...prev, [recordId]: true }));
    } catch (error) {
      setErrorText(errorMessage(error, "Could not forget this memory."));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div
      aria-label="Memories used in this reply"
      className="memory-used-panel"
      data-testid="memory-used-panel"
      role="region"
    >
      {googleWorkspaceProtected && (
        <p className="memory-used-panel__note">
          Existing saved preferences can shape replies here; nothing from this
          Google Workspace chat is saved to memory or Cloud Sync.
        </p>
      )}
      <ul className="memory-used-list">
        {items.map((item) => {
          const isForgotten = Boolean(forgottenIds[item.recordId]);
          const isPinned = pinnedById[item.recordId] ?? Boolean(item.pinned);
          const isBusy = busyId === item.recordId;
          const formattedDate = formatMemorySourceDate(item.sourceDate);
          const hasProjectBadge =
            Boolean(item.projectName) || item.scope === "workspace_private";
          return (
            <li
              className={
                isForgotten
                  ? "memory-used-row memory-used-row--forgotten"
                  : "memory-used-row"
              }
              key={item.recordId}
            >
              <div className="memory-used-row__main">
                <span className="memory-used-row__text">{item.text}</span>
                <div className="memory-used-row__badges">
                  <span
                    className={
                      hasProjectBadge
                        ? "memory-scope-badge memory-scope-badge--project"
                        : "memory-scope-badge"
                    }
                    data-testid={
                      item.projectName ? "memory-used-project-badge" : undefined
                    }
                  >
                    {item.projectName ?? memoryScopeLabel(item.scope)}
                  </span>
                  {isPinned && !isForgotten && (
                    <span className="memory-pin-badge">
                      <Icon className="memory-pin-badge__icon" name="pin" />
                      <span>Pinned</span>
                    </span>
                  )}
                  {(item.sourceConversationTitle || formattedDate) && (
                    <span
                      className="memory-used-row__source"
                      data-testid="memory-used-source-attribution"
                    >
                      {item.sourceConversationTitle && formattedDate
                        ? `From "${item.sourceConversationTitle}" · ${formattedDate}`
                        : item.sourceConversationTitle
                          ? `From "${item.sourceConversationTitle}"`
                          : formattedDate}
                    </span>
                  )}
                  {isForgotten && (
                    <span className="memory-used-row__status">Forgotten</span>
                  )}
                </div>
              </div>
              {!isForgotten && (
                <div className="memory-used-row__actions">
                  {item.sourceConversationId && onJumpToConversation && (
                    <button
                      aria-label={
                        item.sourceConversationTitle
                          ? `Open source chat ${item.sourceConversationTitle}`
                          : "Open source chat"
                      }
                      className="memory-chip-btn memory-used-source-btn"
                      data-testid="memory-used-open-source-chat"
                      onClick={() =>
                        onJumpToConversation(item.sourceConversationId!)
                      }
                      type="button"
                    >
                      Open chat
                    </button>
                  )}
                  {canPin && (
                    <button
                      aria-pressed={isPinned}
                      className={
                        isPinned
                          ? "memory-chip-btn memory-chip-btn--pinned"
                          : "memory-chip-btn"
                      }
                      disabled={isBusy}
                      onClick={() => void handleTogglePin(item, !isPinned)}
                      type="button"
                    >
                      {isPinned ? "Unpin" : "Pin"}
                    </button>
                  )}
                  <button
                    className="memory-chip-btn memory-chip-btn--danger"
                    disabled={isBusy}
                    onClick={() => void handleForget(item.recordId)}
                    type="button"
                  >
                    Forget
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {errorText && <span className="memory-chip-error">{errorText}</span>}
    </div>
  );
}

export { formatToolStepLabel };

export function isGoogleWorkspaceRouteBlockError(message: string): boolean {
  return message.startsWith("Google Workspace data protection ");
}

function isConfidentialRouteBlockError(message: string): boolean {
  // Older saved chats mention private files in the used-up message.
  if (message.startsWith("All your models have reached their limits")) {
    return false;
  }
  return /classified as confidential|see private files|no approved provider route|confidential data|not eligible for the scoped request data/iu.test(
    message,
  );
}

const CODE_REF_RE =
  /^(?:[A-Za-z0-9_@.-]+[/\\])*[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}:(\d+)(?:-\d+)?$/u;

export function parseCodeReference(
  raw: string,
): { readonly line: number; readonly path: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("://") || trimmed.length > 220) return null;
  const match = CODE_REF_RE.exec(trimmed);
  if (!match) return null;
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx <= 0) return null;
  const path = trimmed.slice(0, colonIdx);
  const line = Number.parseInt(match[1] ?? "", 10);
  if (!Number.isFinite(line) || line <= 0) return null;
  return { line, path };
}

export function hasCodeReviewFindings(content: string): boolean {
  if (!content || content.length < 40) return false;
  const hasFileRef =
    /(?:^|[\s(`"'])[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:[cm]?[jt]sx?|py|rs|go|kt|java|swift|css|html|json):\d+/u.test(
      content,
    );
  if (/codebase findings|review findings/iu.test(content)) return true;
  if (
    /\b(?:P0|P1|P2)\b/u.test(content) &&
    (hasFileRef ||
      /\b(?:defect|regression|bug|fix|finding|severity)\b/iu.test(content))
  ) {
    return true;
  }
  if (/\|\s*priority\s*\|/iu.test(content) && hasFileRef) return true;
  if (/\[(?:critical|high|medium)\]/iu.test(content) && hasFileRef) return true;
  return false;
}

const FIX_ALL_FINDINGS_PROMPT =
  "Fix all findings listed above in priority order (P0 first, then P1 and P2), then run the relevant typecheck and tests to verify every fix.";

import type { ResolvedCurrencyCode } from "../utils/regional";
export interface MessageItemProps {
  readonly conversationId?: string;
  readonly message: RichChatMessage;
  readonly onJumpToConversation?: (conversationId: string) => void;
  readonly showWorkingStatus?: boolean;
  readonly chatMode?: ChatMode;
  readonly onCopyText?: (text: string) => void;
  readonly onEditResend?: (newPrompt: string) => void;
  readonly onRegenerate?: () => void;
  readonly onShowVersion?: (chosen: ChosenTurn) => void;
  /** Set where the question was asked again: which version this is. */
  readonly version?: MessageVersion;
  readonly onRetry?: (runId: string) => void;
  readonly onEnableConfidentialAndRetry?: () => Promise<void> | void;
  /** This is the latest message, and no AI is connected to answer it. */
  readonly connectFirst?: boolean;
  /** Opens first-time setup, when no AI is connected. */
  readonly onConnectAi?: () => void;
  readonly onOpenModelsSettings?: () => void;
  readonly onCitationClick?: (
    citeId: string,
    citations: readonly RichCitation[],
  ) => void;
  readonly onOpenCodeDiff?: () => void;
  readonly onSeePage?: (page: string) => void;
  readonly onOpenWorktreeDiff?: (diff: {
    readonly text: string;
    readonly truncated: boolean;
  }) => void;
  readonly onChooseCodingFolder?: () => void;
  readonly onOpenCodeReference?: (filePath: string, line?: number) => void;
  readonly onOpenConnections?: () => void;
  readonly onReconciliationResolved?: (
    workPackageId: string,
    resolution: "committed" | "failed",
  ) => void;
  readonly onFixAllFindings?: (prompt: string) => void;
  readonly onOpenSources?: (citations: readonly RichCitation[]) => void;
  readonly onOpenLink?: (url: string) => void;
  readonly onOpenArtifact?: (artifact: InteractiveArtifactPayload) => void;
  readonly onApprovePlan?: (planSummary: string) => void;
  readonly onBranchFromMessage?: (messageId: string) => void;
  readonly currencyDisplay?: ResolvedCurrencyCode;
  readonly googleWorkspaceProtected?: boolean;
  readonly onNewChat?: () => void;
  readonly onOpenMissionControl?: () => void;
  readonly onStopActiveRun?: () => void;
  readonly onRerunWithMode?: (mode: ChatMode) => void;
  readonly onPreviewArtifact?: (
    artifact: RichArtifactRef,
    initialPage?: number,
    previewPages?: readonly ArtifactPreviewPageV1[],
  ) => void;
  readonly onArtifactAction?: (
    action: "open" | "save",
    artifact: RichArtifactRef,
  ) => void;
  readonly onReviseArtifact?: (artifact: RichArtifactRef) => void;
  readonly onAskAboutSelection?: (promptText: string) => void;
}

/** ‹ 2 / 3 › between the versions left by Regenerate and Edit. */
function VersionPicker({
  onShow,
  version,
}: {
  readonly onShow?: (chosen: ChosenTurn) => void;
  readonly version?: MessageVersion;
}) {
  if (!version || !onShow) return null;
  const { count, index, next, previous } = version;
  return (
    <span
      aria-label={`Version ${index} of ${count}`}
      className="msg__versions"
      data-testid="message-versions"
      role="group"
    >
      <button
        aria-label="Show the version before"
        className="text-button"
        disabled={!previous}
        onClick={() => previous && onShow(previous)}
        type="button"
      >
        <Icon className="msg__versions-back" name="chevron" />
      </button>
      <span aria-hidden="true">
        {index} / {count}
      </span>
      <button
        aria-label="Show the version after"
        className="text-button"
        disabled={!next}
        onClick={() => next && onShow(next)}
        type="button"
      >
        <Icon className="msg__versions-on" name="chevron" />
      </button>
    </span>
  );
}

export interface VersionedArtifactGroup {
  readonly displayFileName: string;
  readonly key: string;
  readonly versions: readonly RichArtifactRef[];
}

export function groupVersionedArtifacts(
  artifacts: readonly RichArtifactRef[],
): readonly VersionedArtifactGroup[] {
  const groups: {
    readonly key: string;
    displayFileName: string;
    readonly versions: RichArtifactRef[];
  }[] = [];
  const byKey = new Map<string, (typeof groups)[number]>();

  for (const artifact of artifacts) {
    const displayFileName = formatArtifactDisplayFilename(
      artifact.title,
      artifact.format,
    );
    const key = displayFileName.trim().toLowerCase();
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = { key, displayFileName, versions: [] };
      byKey.set(key, bucket);
      groups.push(bucket);
    }
    const alreadyPresent = bucket.versions.some(
      (existing) =>
        existing.artifactId === artifact.artifactId &&
        existing.versionId === artifact.versionId,
    );
    if (!alreadyPresent) {
      bucket.versions.push(artifact);
      bucket.displayFileName = displayFileName;
    }
  }
  return groups;
}

/** The first lines of a table or text file, shown in the chat itself. */
function InlineFilePreview({
  artifact,
  fileName,
  onOpen,
}: {
  readonly artifact: RichArtifactRef;
  readonly fileName: string;
  readonly onOpen: () => void;
}) {
  const [workbook, setWorkbook] = useState<WorkbookPreviewView>();
  const [text, setText] = useState<string>();
  const { artifactId, format } = artifact;
  useEffect(() => {
    let cancelled = false;
    setWorkbook(undefined);
    setText(undefined);
    // A project file's code says nothing to a person, so it is not shown.
    if (/^(?:docx|pptx|xlsx|pdf|png|xml)$/u.test(format)) return undefined;
    void (async () => {
      if (format === "csv" || format === "tsv") {
        const view = await fetchArtifactWorkbook(artifactId);
        if (view) {
          if (!cancelled) setWorkbook(view);
          return;
        }
      }
      const loaded = await window.teyrin?.artifact
        ?.preview?.(artifactId)
        .catch(() => null);
      if (!cancelled && loaded?.previewText)
        setText(
          // A drawing is shown whole or not at all.
          format === "svg"
            ? loaded.previewText.length <= 500_000
              ? loaded.previewText
              : undefined
            : loaded.previewText.slice(0, 1_600),
        );
    })();
    return () => {
      cancelled = true;
    };
  }, [artifactId, format]);

  const sheet = workbook?.sheets[0];
  if (!sheet && !text) return null;
  return (
    <div
      className={
        format === "svg"
          ? "artifact-card__peek artifact-card__peek--picture"
          : "artifact-card__peek"
      }
      data-testid="artifact-peek"
    >
      {format === "svg" ? (
        // As an image, a drawing cannot run scripts or load anything.
        <img
          alt={fileName}
          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(text ?? "")}`}
        />
      ) : sheet ? (
        <table>
          <tbody>
            {sheet.rows.slice(0, 7).map((row) => (
              <tr key={row.row}>
                {row.cells.slice(0, 7).map((cell) =>
                  row.row === 1 ? (
                    <th
                      data-number={sheet.styles[cell.style]?.align === "right"}
                      key={cell.column}
                    >
                      {cell.text}
                    </th>
                  ) : (
                    <td
                      data-number={sheet.styles[cell.style]?.align === "right"}
                      key={cell.column}
                    >
                      {cell.text}
                    </td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      ) : format === "md" ? (
        <div aria-hidden="true" className="artifact-card__peek-words">
          <MarkdownContent content={text ?? ""} />
        </div>
      ) : (
        <pre>{text}</pre>
      )}
      <button
        aria-label={`Open ${fileName}`}
        className="artifact-card__peek-open"
        onClick={onOpen}
        type="button"
      />
    </div>
  );
}

function VersionedArtifactCard({
  group,
  onArtifactAction,
  onPreviewArtifact,
  onReviseArtifact,
}: {
  readonly group: VersionedArtifactGroup;
  readonly onArtifactAction?: (
    action: "open" | "save",
    artifact: RichArtifactRef,
  ) => void;
  readonly onPreviewArtifact?: (
    artifact: RichArtifactRef,
    initialPage?: number,
    previewPages?: readonly ArtifactPreviewPageV1[],
  ) => void;
  readonly onReviseArtifact?: (artifact: RichArtifactRef) => void;
  readonly onAskAboutSelection?: (promptText: string) => void;
}) {
  const latestIdx = Math.max(0, group.versions.length - 1);
  const [selectedIdx, setSelectedIdx] = useState(latestIdx);
  const prevCountRef = useRef(group.versions.length);

  useEffect(() => {
    if (group.versions.length !== prevCountRef.current) {
      prevCountRef.current = group.versions.length;
      setSelectedIdx(Math.max(0, group.versions.length - 1));
    }
  }, [group.versions.length]);

  const clampedIdx = Math.min(selectedIdx, latestIdx);
  const activeArtifact = group.versions[clampedIdx] ?? group.versions[0]!;
  const displayFileName = formatArtifactDisplayFilename(
    activeArtifact.title,
    activeArtifact.format,
  );
  const [previewPages, setPreviewPages] = useState<
    readonly ArtifactPreviewPageV1[]
  >([]);

  useEffect(() => {
    let cancelled = false;
    setPreviewPages([]);
    void fetchArtifactPreviewPages(activeArtifact.artifactId).then((loaded) => {
      if (!cancelled) setPreviewPages(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [activeArtifact.artifactId, activeArtifact.versionId]);

  const stripPages: readonly ArtifactPreviewPageV1[] = useMemo(() => {
    if (previewPages.length > 0) return previewPages;
    if (isSafeImagePreviewUrl(activeArtifact.previewDataUrl)) {
      return [{ page: 1, dataUrl: activeArtifact.previewDataUrl }];
    }
    return [];
  }, [activeArtifact.previewDataUrl, previewPages]);

  const openLabel = officeOpenAppLabel(displayFileName, activeArtifact.format);
  // A picture is the answer itself, so it is shown large and first.
  const picture = /\.(?:jpe?g|png|webp)$/iu.test(displayFileName)
    ? stripPages[0]
    : undefined;
  const unitLabel =
    activeArtifact.format === "pptx" ||
    displayFileName.toLowerCase().endsWith(".pptx")
      ? "Slide"
      : activeArtifact.format === "xlsx"
        ? "Sheet"
        : "Page";

  return (
    <div
      className="artifact-card artifact-card--rich"
      data-artifact-group={group.key}
    >
      {picture && (
        <button
          aria-label={`Preview ${displayFileName}`}
          className="artifact-card__picture"
          data-testid="artifact-picture"
          onClick={() =>
            onPreviewArtifact?.(activeArtifact, picture.page, stripPages)
          }
          title="See it full size"
          type="button"
        >
          <img
            alt={activeArtifact.title ?? displayFileName}
            src={picture.dataUrl}
          />
        </button>
      )}
      <div className="artifact-card__head">
        {stripPages.length === 0 ? (
          <span className="artifact-card__icon-wrap">
            <Icon name="file" />
          </span>
        ) : null}
        <div className="artifact-card__info">
          <div className="artifact-card__title-row">
            <strong className="artifact-card__title" title={displayFileName}>
              {displayFileName}
            </strong>
            {group.versions.length > 1 && (
              <div
                aria-label={`Versions of ${displayFileName}`}
                className="artifact-card__versions"
                data-testid="artifact-version-switcher"
                role="group"
              >
                {group.versions.map((ver, idx) => {
                  const isActive = idx === clampedIdx;
                  return (
                    <button
                      aria-pressed={isActive}
                      className={
                        isActive
                          ? "artifact-card__ver-btn artifact-card__ver-btn--active"
                          : "artifact-card__ver-btn"
                      }
                      key={`${ver.artifactId}:${ver.versionId}`}
                      onClick={() => setSelectedIdx(idx)}
                      type="button"
                    >
                      v{idx + 1}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <span className="artifact-card__meta">
            {activeArtifact.format.toUpperCase()}
            {activeArtifact.sizeBytes !== undefined
              ? ` · ${formatBytes(activeArtifact.sizeBytes)}`
              : ""}
            {stripPages.length > 0 && !picture
              ? ` · ${stripPages.length} ${unitLabel.toLowerCase()}${stripPages.length === 1 ? "" : "s"}`
              : ""}
          </span>
        </div>
        <div className="artifact-card__actions">
          {onPreviewArtifact && !picture && (
            <button
              aria-label={`Preview ${displayFileName}`}
              className="secondary-button"
              onClick={() =>
                onPreviewArtifact(
                  activeArtifact,
                  stripPages[0]?.page,
                  stripPages.length > 0 ? stripPages : undefined,
                )
              }
              type="button"
            >
              Preview
            </button>
          )}
          {onArtifactAction && (
            <button
              className="text-button"
              onClick={() => onArtifactAction("save", activeArtifact)}
              type="button"
            >
              Save as
            </button>
          )}
          {onArtifactAction && (
            <button
              className="secondary-button"
              onClick={() => onArtifactAction("open", activeArtifact)}
              type="button"
            >
              {openLabel}
            </button>
          )}
          {onReviseArtifact && (
            <button
              className="text-button"
              onClick={() => onReviseArtifact(activeArtifact)}
              type="button"
            >
              {picture ? "Change it" : "Revise"}
            </button>
          )}
        </div>
      </div>

      {stripPages.length === 0 && onPreviewArtifact ? (
        <InlineFilePreview
          artifact={activeArtifact}
          fileName={displayFileName}
          onOpen={() => onPreviewArtifact(activeArtifact)}
        />
      ) : null}
      {stripPages.length > 0 && !picture && (
        <div
          aria-label={`${displayFileName} page previews`}
          className={
            stripPages.length === 1
              ? "artifact-card__preview-strip artifact-card__preview-strip--single"
              : "artifact-card__preview-strip"
          }
          data-testid="artifact-preview-strip"
        >
          {stripPages.map((entry) => (
            <button
              aria-label={`Open ${unitLabel} ${entry.page} of ${displayFileName}`}
              className="artifact-card__page-thumb"
              key={entry.page}
              onClick={() =>
                onPreviewArtifact?.(activeArtifact, entry.page, stripPages)
              }
              title={`Preview ${unitLabel} ${entry.page} at full size`}
              type="button"
            >
              <img
                alt={`${unitLabel} ${entry.page} of ${displayFileName}`}
                className="artifact-card__page-img"
                loading="lazy"
                src={entry.dataUrl}
              />
              <span className="artifact-card__page-badge">{entry.page}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function stepStatusLabel(status: RichToolStep["status"]): string {
  switch (status) {
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "denied":
      return "Denied";
    default:
      return "Running";
  }
}

function stepPillClass(status: RichToolStep["status"]): string {
  switch (status) {
    case "completed":
      return "pill pill--success";
    case "failed":
      return "pill pill--danger";
    case "denied":
      return "pill pill--warning";
    default:
      return "pill pill--accent";
  }
}

/** How a finished run reads: time and steps, with failures only if any stand. */
function formatFinishedRun(
  steps: readonly RichToolStep[],
  elapsedMs: number | undefined,
): string {
  const count = `${steps.length} step${steps.length === 1 ? "" : "s"}`;
  // A step that failed and was then put right is part of the work, so it is
  // mentioned quietly rather than counted as something that stopped.
  // A web page that would not open says nothing about the answer, so it is
  // left to the list of steps.
  const failed = steps.filter(
    (step) => step.status === "failed" && !step.name.startsWith("web."),
  ).length;
  const denied = steps.filter((step) => step.status === "denied").length;
  return [
    elapsedMs !== undefined && elapsedMs >= 1000
      ? `Worked for ${formatElapsed(elapsedMs)}`
      : "Worked",
    count,
    ...(failed > 0 ? [`${failed} needed another go`] : []),
    ...(denied > 0 ? [`${denied} not allowed`] : []),
  ].join(" · ");
}

function ToolStepRow({ step }: { readonly step: RichToolStep }) {
  return (
    <details className="tool-step-card">
      <summary className="tool-step-card__summary">
        <span className={stepPillClass(step.status)}>
          {stepStatusLabel(step.status)}
        </span>
        <span className="tool-step-card__label">
          {formatToolStepLabel(step)}
        </span>
        <span className="tool-step-card__name">{step.name}</span>
        {step.durationMs !== undefined && (
          <span className="tool-step-card__duration">{step.durationMs}ms</span>
        )}
      </summary>
      {(step.argsPreview || step.outputPreview) && (
        <div className="tool-step-card__body">
          {step.argsPreview && (
            <div>
              <span className="muted">Input</span>
              <pre className="tool-step-card__pre">{step.argsPreview}</pre>
            </div>
          )}
          {step.outputPreview && (
            <div>
              <span className="muted">Result</span>
              <pre className="tool-step-card__pre">{step.outputPreview}</pre>
            </div>
          )}
        </div>
      )}
    </details>
  );
}

/**
 * Puts photos and weather where the finished answer will have them, straight
 * after its first paragraph, so nothing jumps when the answer completes.
 */
function withEarlyCards(content: string, cards: readonly string[]): string {
  const missing = cards.filter((card) => {
    const kind = /^```(teyrin-[a-z]+)/u.exec(card)?.[1];
    return kind !== undefined && !content.includes(`\`\`\`${kind}`);
  });
  if (missing.length === 0) return content;
  const block = missing.join("\n\n");
  const text = content.trimStart();
  if (!text) return block;
  const firstBreak = text.indexOf("\n\n");
  return firstBreak > 0
    ? `${text.slice(0, firstBreak)}\n\n${block}\n\n${text.slice(firstBreak + 2)}`
    : `${text}\n\n${block}`;
}

export const MessageItem = memo(function MessageItem({
  message,
  showWorkingStatus = true,
  chatMode,
  onCopyText,
  onEditResend,
  onRegenerate,
  onShowVersion,
  version,
  onRetry,
  onEnableConfidentialAndRetry,
  connectFirst = false,
  onConnectAi,
  onOpenModelsSettings,
  onCitationClick,
  onOpenCodeDiff,
  onSeePage,
  onOpenWorktreeDiff,
  onChooseCodingFolder,
  onOpenCodeReference,
  onOpenConnections,
  onReconciliationResolved,
  onFixAllFindings,
  onOpenSources,
  onOpenLink,
  onOpenArtifact,
  onApprovePlan,
  onBranchFromMessage,
  currencyDisplay = "USD",
  googleWorkspaceProtected = false,
  onNewChat,
  onOpenMissionControl,
  onStopActiveRun,
  onRerunWithMode,
  onPreviewArtifact,
  onArtifactAction,
  onReviseArtifact,
  onAskAboutSelection,
  conversationId,
  onJumpToConversation,
}: MessageItemProps) {
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(message.content);
  const [enablingConfidential, setEnablingConfidential] = useState(false);
  const [memoryUsedOpen, setMemoryUsedOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [routeDisclosureOpen, setRouteDisclosureOpen] = useState(false);
  const routePopoverRef = useRef<HTMLDivElement>(null);
  const routePillRef = useRef<HTMLButtonElement>(null);
  const markdownWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!routeDisclosureOpen) return undefined;
    const handlePointerDown = (event: globalThis.MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (
        routePopoverRef.current?.contains(target) ||
        routePillRef.current?.contains(target)
      ) {
        return;
      }
      setRouteDisclosureOpen(false);
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setRouteDisclosureOpen(false);
        routePillRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [routeDisclosureOpen]);

  const canFixFindings = useMemo(
    () =>
      message.role === "assistant" &&
      !message.streaming &&
      Boolean(onFixAllFindings) &&
      hasCodeReviewFindings(message.content),
    [message.content, message.role, message.streaming, onFixAllFindings],
  );

  useEffect(() => {
    const root = markdownWrapRef.current;
    if (!root || message.role !== "assistant") return;
    const codeEls = root.querySelectorAll<HTMLElement>("code.md-inline-code");
    for (const el of codeEls) {
      const parsed = parseCodeReference(el.textContent ?? "");
      if (parsed) {
        el.classList.add("md-code-ref-pill");
        el.setAttribute("role", "button");
        el.setAttribute("tabindex", "0");
        el.setAttribute("title", `Open ${parsed.path} at line ${parsed.line}`);
        el.dataset.codeRefPath = parsed.path;
        el.dataset.codeRefLine = String(parsed.line);
      } else if (el.classList.contains("md-code-ref-pill")) {
        el.classList.remove("md-code-ref-pill");
        el.removeAttribute("role");
        el.removeAttribute("tabindex");
        el.removeAttribute("title");
        delete el.dataset.codeRefPath;
        delete el.dataset.codeRefLine;
      }
    }
  }, [message.content, message.role, message.streaming]);

  const triggerCodeRefElement = useCallback(
    (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      const pill = target.closest<HTMLElement>(".md-code-ref-pill");
      if (!pill) return false;
      const path = pill.dataset.codeRefPath;
      if (!path) return false;
      const lineNum = Number.parseInt(pill.dataset.codeRefLine ?? "", 10);
      const line = Number.isFinite(lineNum) ? lineNum : undefined;
      if (onOpenCodeReference) {
        onOpenCodeReference(path, line);
      } else if (onOpenCodeDiff) {
        onOpenCodeDiff();
      }
      return true;
    },
    [onOpenCodeDiff, onOpenCodeReference],
  );

  const handleMarkdownClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (triggerCodeRefElement(event.target)) {
        event.preventDefault();
      }
    },
    [triggerCodeRefElement],
  );

  const handleMarkdownKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Enter" || event.key === " ") {
        if (triggerCodeRefElement(event.target)) {
          event.preventDefault();
        }
      }
    },
    [triggerCodeRefElement],
  );

  const extractedPlan = useMemo(() => {
    if (message.role !== "assistant" || message.streaming || !message.content) {
      return null;
    }
    return extractPlanFromMarkdown(message.content, {
      allowHeadingChecklist: chatMode === "plan",
    });
  }, [chatMode, message.content, message.role, message.streaming]);

  const toolStepsBodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const body = toolStepsBodyRef.current;
    if (!body || !message.streaming) return;
    body.scrollTop = body.scrollHeight;
  }, [message.streaming, message.toolSteps?.length]);

  const { citationLabels, citationLocators, citationTitles } = useMemo(() => {
    if (!message.citations || message.citations.length === 0) {
      return {
        citationLabels: undefined,
        citationLocators: undefined,
        citationTitles: undefined,
      };
    }
    const labels: Record<string, string> = {};
    const locators: Record<string, string> = {};
    const titles: Record<string, string> = {};
    message.citations.forEach((cite, idx) => {
      const chip = `[${idx + 1}]`;
      const title = citationTitleLabel(cite);
      const locator = cite.locator;
      const citeKey = `cite-${idx + 1}`;
      const numKey = String(idx + 1);
      if (cite.id) {
        labels[cite.id] = chip;
        locators[cite.id] = locator;
        titles[cite.id] = title;
      }
      labels[citeKey] = chip;
      locators[citeKey] = locator;
      titles[citeKey] = title;
      labels[numKey] = chip;
      locators[numKey] = locator;
      titles[numKey] = title;
    });
    return {
      citationLabels: labels,
      citationLocators: locators,
      citationTitles: titles,
    };
  }, [message.citations]);

  function handleCopy() {
    const exportedText = formatMarkdownWithCitationsForExport(
      message.content,
      message.citations,
    );
    if (onCopyText) {
      onCopyText(exportedText);
    } else if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(exportedText);
    }
    setCopied(true);
    globalThis.setTimeout(() => setCopied(false), 1500);
  }

  if (message.role === "user") {
    return (
      <article className="msg msg--user" data-role="user">
        {editing ? (
          <div className="msg__edit-box">
            <textarea
              aria-label="Edit message"
              autoFocus
              className="msg__edit-textarea"
              onChange={(event) => setEditDraft(event.target.value)}
              value={editDraft}
            />
            <div className="msg__edit-actions">
              <button
                className="text-button"
                onClick={() => {
                  setEditing(false);
                  setEditDraft(message.content);
                }}
                type="button"
              >
                Cancel
              </button>
              <button
                className="primary-button"
                disabled={!editDraft.trim()}
                onClick={() => {
                  const trimmed = editDraft.trim();
                  if (!trimmed) return;
                  setEditing(false);
                  onEditResend?.(trimmed);
                }}
                type="button"
              >
                Send edited
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="msg__bubble">{message.content}</div>
            <div
              className={
                version ? "msg__footer msg__footer--pinned" : "msg__footer"
              }
            >
              <div className="msg__actions">
                <VersionPicker onShow={onShowVersion} version={version} />
                <button
                  aria-label="Copy message"
                  className="text-button"
                  onClick={handleCopy}
                  type="button"
                >
                  <Icon name={copied ? "check" : "copy"} />
                  <span>{copied ? "Copied" : "Copy"}</span>
                </button>
                {onEditResend && (
                  <button
                    aria-label="Edit and resend"
                    className="text-button"
                    onClick={() => {
                      setEditDraft(message.content);
                      setEditing(true);
                    }}
                    type="button"
                  >
                    <Icon name="edit" />
                    <span>Edit</span>
                  </button>
                )}
                {onBranchFromMessage && (
                  <button
                    aria-label="Branch conversation from here"
                    className="text-button msg__branch-btn"
                    onClick={() => onBranchFromMessage(message.id)}
                    title="Fork a new branch from this message"
                    type="button"
                  >
                    <BranchIcon />
                    <span>Branch</span>
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </article>
    );
  }

  const answeredBy = formatFriendlyModelLabel(
    message.usage?.model,
    message.route,
  );
  const routePillText = answeredBy
    ? message.error
      ? `Attempted with ${answeredBy}`
      : `Answered by ${answeredBy}`
    : undefined;
  const routeDecision = message.routeDecision;
  const walletLabel =
    routeDecision?.walletHint === "local" ||
    message.route?.local ||
    /ollama|mlx|local/iu.test(message.route?.provider ?? "")
      ? "Local"
      : routeDecision?.walletHint === "subscription" ||
          /-cli$/iu.test(message.route?.provider ?? "")
        ? "Subscription"
        : "Direct";
  const resolvedModeForPill =
    message.chatMode ??
    routeDecision?.resolvedMode ??
    (message.orchestration ? "orchestrate" : "ask");
  const trustPillLabel =
    message.orchestration ||
    resolvedModeForPill === "orchestrate" ||
    routeDecision?.topology === "parallel_team"
      ? message.orchestration?.verificationPassed
        ? "Team · Independently verified"
        : "Team · Multi-agent"
      : routeDecision?.topology === "planned_sequential" ||
          resolvedModeForPill === "plan"
        ? `${walletLabel} · Planned`
        : routeDecision?.topology === "specialist" ||
            resolvedModeForPill === "build"
          ? `${walletLabel} · Specialist`
          : walletLabel === "Local"
            ? "Local · Private"
            : `${walletLabel} · Fast`;
  const trustReason =
    routeDecision?.reason ??
    message.route?.reason ??
    "Chosen automatically for this request and your privacy settings.";
  // The footer shows one plain pill: the model that answered (or the team).
  // Routing vocabulary (wallet, topology, reason) lives in its tooltip and in
  // the details it opens.
  const isTeamRoute = trustPillLabel.startsWith("Team");
  const footerRouteLabel = isTeamRoute
    ? trustPillLabel
    : answeredBy
      ? message.error
        ? `Tried ${answeredBy}`
        : answeredBy
      : trustPillLabel;
  const footerRouteTitle = `${routePillText ?? trustPillLabel} · ${trustPillLabel}. ${trustReason}`;
  const deeperTargetMode: ChatMode =
    resolvedModeForPill === "ask"
      ? routeDecision?.readOnlyCeiling
        ? "plan"
        : "build"
      : "orchestrate";
  const costText =
    message.usage?.costUsd !== undefined
      ? message.usage.hasUnpricedUsage ||
        message.usage.costCompleteness === "partial"
        ? `${formatUsd(message.usage.costUsd, currencyDisplay)}+ (partial)`
        : formatUsd(message.usage.costUsd, currencyDisplay)
      : message.usage?.costCompleteness === "unknown"
        ? "cost unknown"
        : undefined;
  // "$0" under every answer from a plan or a model on this computer says
  // nothing; the receipt still explains it.
  const costIncluded =
    walletLabel !== "Direct" &&
    message.usage?.costUsd === 0 &&
    !message.usage.hasUnpricedUsage;
  const nothingSpent =
    costIncluded ||
    (message.stopped === true &&
      message.usage?.costUsd === 0 &&
      !message.usage.hasUnpricedUsage);
  const editedFileCount = useMemo(
    () => countEditedFilesFromSteps(message.toolSteps),
    [message.toolSteps],
  );

  const pageToSee = useMemo(
    () => pageToSeeFromSteps(message.toolSteps),
    [message.toolSteps],
  );
  const livePlan = useMemo(
    () => livePlanFromSteps(message.toolSteps),
    [message.toolSteps],
  );
  const checksPassed = useMemo(
    () => passedChecksFromSteps(message.toolSteps),
    [message.toolSteps],
  );
  // The plan is drawn as a plan, so its updates are not listed as steps too.
  const workSteps = useMemo(
    () =>
      (message.toolSteps ?? []).filter((step) => step.name !== PLAN_STEP_NAME),
    [message.toolSteps],
  );

  const prerequisiteBlocked = isOrchestrationPrerequisiteBlocked(
    message.orchestration,
  );
  const storedGoalRecap =
    Boolean(message.orchestration?.goalRunId) &&
    !message.streaming &&
    /^Goal run (?:completed|paused|stopped|ended) /u.test(message.content);
  const { notice: verificationNotice, text: shownContent } =
    message.verificationStatus
      ? splitVerificationNotice(message.content)
      : { notice: undefined, text: message.content };
  const smoothedContent = useSmoothedStreamText(
    message.id,
    shownContent,
    Boolean(message.streaming),
  );
  const verificationDetail =
    verificationNotice ||
    (message.verificationReason
      ? plainVerificationReason(message.verificationReason)
      : message.verificationStatus === "incomplete"
        ? "The task finished without changing any files."
        : "Files were changed, but no check has passed since the last edit.");
  const visibleError =
    message.error &&
    !(
      prerequisiteBlocked &&
      /check the selected route/iu.test(message.error.message)
    )
      ? message.error
      : undefined;

  const workingLine = (
    <WorkingStatusLine
      message={message}
      modelLabel={answeredBy}
      stepCount={workSteps.length}
    >
      {workSteps.length > 0 && (
        <div
          aria-label="Tool steps"
          className="tool-steps-list tool-steps-group__body"
          ref={toolStepsBodyRef}
        >
          {workSteps.map((step) => (
            <ToolStepRow key={step.id} step={step} />
          ))}
        </div>
      )}
    </WorkingStatusLine>
  );

  return (
    <article className="msg msg--assistant" data-role="assistant">
      {(() => {
        const confirmedSkillLabels = (message.toolSteps ?? [])
          .filter(
            (step) =>
              step.name === "skills.load" &&
              step.status === "completed" &&
              typeof step.outputPreview === "string" &&
              step.outputPreview.startsWith("Using · "),
          )
          // The preview runs lines together, so take the name, not the line.
          .map(
            (step) =>
              /^Using · (.{1,80}?) v\d+(?=\s|$)/u.exec(
                step.outputPreview!,
              )?.[1],
          )
          .map((title) => (title ? `Using ${title}` : ""))
          .filter(
            (label, idx, arr) => label.length > 0 && arr.indexOf(label) === idx,
          );
        if (confirmedSkillLabels.length === 0) return null;
        return (
          <div
            aria-label="Confirmed loaded skills"
            className="skill-receipt-row"
            data-testid="skill-usage-receipt"
          >
            {confirmedSkillLabels.map((label) => (
              <span className="pill pill--accent" key={label}>
                {label}
              </span>
            ))}
          </div>
        );
      })()}

      {message.orchestration && (
        <OrchestrationCard
          currencyDisplay={currencyDisplay}
          onChooseCodingFolder={onChooseCodingFolder}
          onOpenMissionControl={onOpenMissionControl}
          onOpenWorktreeDiff={onOpenWorktreeDiff}
          onReconciliationResolved={onReconciliationResolved}
          onStopActiveRun={message.streaming ? onStopActiveRun : undefined}
          orchestration={message.orchestration}
        />
      )}
      {livePlan && (
        <LivePlanCard plan={livePlan} streaming={Boolean(message.streaming)} />
      )}
      {message.thinking?.trim() && (
        <details className="thinking-block">
          <summary className="thinking-block__summary">
            <Icon name="spark" />
            <span>
              {message.streaming ? "Show thinking" : "Thought process"}
            </span>
          </summary>
          <div className="thinking-block__body">{message.thinking}</div>
        </details>
      )}
      {!message.streaming && workSteps.length > 0 && (
        <details
          aria-label="Tool steps"
          className="tool-steps-list tool-steps-group"
        >
          <summary className="tool-steps-group__summary">
            <span className="run-finished">
              {formatFinishedRun(workSteps, message.elapsedMs)}
            </span>
            <Icon className="tool-steps-group__chevron" name="chevron" />
          </summary>
          <div className="tool-steps-group__body">
            {workSteps.map((step) => (
              <ToolStepRow key={step.id} step={step} />
            ))}
          </div>
        </details>
      )}
      {showWorkingStatus &&
        message.streaming &&
        !message.content &&
        workingLine}

      {storedGoalRecap && (
        <details className="msg__markdown">
          <summary>Original run summary</summary>
          <MarkdownContent content={message.content} />
        </details>
      )}
      {!storedGoalRecap && (shownContent || message.streaming) && (
        <div
          className="msg__markdown"
          onClick={handleMarkdownClick}
          onKeyDown={handleMarkdownKeyDown}
          ref={markdownWrapRef}
        >
          <MarkdownContent
            citationLabels={citationLabels}
            citationLocators={citationLocators}
            citationTitles={citationTitles}
            content={
              message.streaming && message.earlyCards
                ? withEarlyCards(smoothedContent, message.earlyCards)
                : smoothedContent
            }
            onAskAboutSelection={onAskAboutSelection}
            onCitationClick={
              onCitationClick && message.citations
                ? (citeId) => onCitationClick(citeId, message.citations!)
                : undefined
            }
            onCopyCode={onCopyText ? (code) => onCopyText(code) : undefined}
            onOpenArtifact={onOpenArtifact}
            onOpenLink={onOpenLink}
            streaming={Boolean(message.streaming)}
          />
        </div>
      )}
      {/* Once text is flowing, the activity line follows the newest words. */}
      {showWorkingStatus && message.streaming && message.content && workingLine}

      {extractedPlan && (
        <PlanChecklistCard onApprovePlan={onApprovePlan} plan={extractedPlan} />
      )}

      {!message.streaming && editedFileCount > 0 && (
        <ResultCard
          checksPassed={checksPassed}
          costText={nothingSpent ? undefined : costText}
          editedFileCount={editedFileCount}
          needsVerification={message.verificationStatus !== undefined}
          onReview={onOpenCodeDiff}
          onSeePage={
            pageToSee && onSeePage ? () => onSeePage(pageToSee) : undefined
          }
          stopped={message.stopped === true}
        />
      )}

      {(() => {
        const buildStep = message.toolSteps?.find(
          (step) => step.name === "build.run" && step.status === "completed",
        );
        if (!buildStep) return null;
        const profile =
          typeof buildStep.args?.["profile"] === "string"
            ? buildStep.args["profile"]
            : undefined;
        return <ChatBuildArtifacts profileId={profile} />;
      })()}

      {!message.streaming &&
        onOpenConnections &&
        /Settings\W{1,6}Connections/u.test(message.content) && (
          <button
            className="secondary-button msg__open-connections"
            onClick={onOpenConnections}
            type="button"
          >
            <Icon name="plug" />
            Open Connections
          </button>
        )}

      {message.artifacts && message.artifacts.length > 0 && (
        <div className="artifact-list" aria-label="Created files">
          {groupVersionedArtifacts(message.artifacts).map((group) => (
            <VersionedArtifactCard
              group={group}
              key={group.key}
              onArtifactAction={onArtifactAction}
              onPreviewArtifact={onPreviewArtifact}
              onReviseArtifact={onReviseArtifact}
            />
          ))}
        </div>
      )}

      {visibleError &&
        (needsModelSetup(visibleError.message) || connectFirst ? (
          <div className="msg__recovery-card" role="alert">
            <div className="msg__recovery-head">
              <Icon name="spark" />
              <span>
                {connectFirst ? "Connect an AI first" : "Ready when you are"}
              </span>
            </div>
            <p className="msg__recovery-copy">
              {connectFirst
                ? `Teyrin needs an AI to answer with. Use a plan you already pay for, a key, or a free model on ${THIS_COMPUTER}.`
                : "An AI is connected now, so Teyrin can answer this."}
            </p>
            {(connectFirst ? onConnectAi : onRegenerate) && (
              <div className="msg__recovery-actions">
                <button
                  className="primary-button"
                  onClick={connectFirst ? onConnectAi : onRegenerate}
                  type="button"
                >
                  {connectFirst ? "Connect an AI" : "Try again"}
                </button>
              </div>
            )}
          </div>
        ) : isConfidentialRouteBlockError(visibleError.message) ? (
          <div className="msg__recovery-card" role="alert">
            <div className="msg__recovery-head">
              <Icon name="shield" />
              <span>Paused to protect something private</span>
            </div>
            <p className="msg__recovery-copy">
              {/usage limit/iu.test(visibleError.message)
                ? visibleError.message
                : "Your message or files look private, and none of your cloud models may see them yet."}
            </p>
            <div className="msg__recovery-actions">
              {onEnableConfidentialAndRetry && (
                <button
                  className="primary-button"
                  disabled={enablingConfidential}
                  onClick={() => {
                    setEnablingConfidential(true);
                    void Promise.resolve(
                      onEnableConfidentialAndRetry(),
                    ).finally(() => setEnablingConfidential(false));
                  }}
                  type="button"
                >
                  {enablingConfidential
                    ? "Trying again…"
                    : "Allow it and try again"}
                </button>
              )}
              {onOpenModelsSettings && (
                <button
                  className="secondary-button"
                  onClick={onOpenModelsSettings}
                  type="button"
                >
                  Open Models &amp; Keys
                </button>
              )}
            </div>
          </div>
        ) : isGoogleWorkspaceRouteBlockError(visibleError.message) ? (
          <div
            className="msg__recovery-card"
            data-testid="google-workspace-block-recovery"
            role="alert"
          >
            <div className="msg__recovery-head">
              <Icon name="lock" />
              <span>Model blocked for Google Workspace protection</span>
            </div>
            <p className="msg__recovery-copy">{visibleError.message}</p>
            <div className="msg__recovery-actions">
              {onOpenModelsSettings && (
                <button
                  className="primary-button"
                  onClick={onOpenModelsSettings}
                  type="button"
                >
                  Choose an allowed model
                </button>
              )}
              {onNewChat && (
                <button
                  className="secondary-button"
                  onClick={onNewChat}
                  type="button"
                >
                  New chat without Google data
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="msg__error" role="alert">
            <span>{visibleError.message}</span>
            {visibleError.retryable && message.runId && onRetry && (
              <button
                className="secondary-button"
                onClick={() => onRetry(message.runId!)}
                type="button"
              >
                Retry
              </button>
            )}
          </div>
        ))}

      {message.memorySaved && message.memorySaved.length > 0 && (
        <MemorySavedChips
          conversationId={conversationId}
          items={message.memorySaved}
        />
      )}

      {!message.streaming &&
        message.verificationStatus &&
        !prerequisiteBlocked && (
          <details className="verification-note">
            <summary>
              <span className="pill pill--warning">
                {message.verificationStatus === "incomplete"
                  ? "Incomplete"
                  : "Not checked yet"}
              </span>
              <span className="verification-note__hint">Why?</span>
            </summary>
            <p>{verificationDetail}</p>
          </details>
        )}

      {!message.streaming && message.stopped && (
        <p className="msg__stopped" role="status">
          You stopped this reply.
        </p>
      )}

      {!message.streaming && (
        <div
          className={
            memoryUsedOpen || routeDisclosureOpen || canFixFindings || version
              ? "msg__footer msg__footer--hover-reveal msg__footer--pinned"
              : "msg__footer msg__footer--hover-reveal"
          }
        >
          <div className="msg__meta">
            <button
              aria-expanded={routeDisclosureOpen}
              aria-label={routePillText ?? trustPillLabel}
              className="route-trust-pill"
              data-route-kind={trustPillLabel}
              data-testid="route-trust-pill"
              onClick={() => setRouteDisclosureOpen((prev) => !prev)}
              ref={routePillRef}
              title={footerRouteTitle}
              type="button"
            >
              <span>{footerRouteLabel}</span>
              <Icon
                className={
                  routeDisclosureOpen
                    ? "memory-chip__chevron memory-chip__chevron--open"
                    : "memory-chip__chevron"
                }
                name="chevron"
              />
            </button>
            {costText && !nothingSpent && (
              <span className="pill">{costText}</span>
            )}
            {message.memoryUsed && message.memoryUsed.length > 0 && (
              <button
                aria-expanded={memoryUsedOpen}
                className="memory-used-pill"
                data-testid="memory-used-pill"
                onClick={() => setMemoryUsedOpen((prev) => !prev)}
                type="button"
              >
                <Icon className="memory-chip__icon" name="memory" />
                <span>{formatMemoryUsedPillLabel(message.memoryUsed)}</span>
                <Icon
                  className={
                    memoryUsedOpen
                      ? "memory-chip__chevron memory-chip__chevron--open"
                      : "memory-chip__chevron"
                  }
                  name="chevron"
                />
              </button>
            )}
            {message.citations &&
              message.citations.length > 0 &&
              onOpenSources &&
              (() => {
                const hasInlineCitations =
                  message.content.includes("[[cite:") ||
                  message.content.includes("[[source:");
                const count = message.citations.length;
                return (
                  <button
                    className="text-button"
                    onClick={() => onOpenSources(message.citations!)}
                    type="button"
                  >
                    <Icon name="book" />
                    <span>
                      {hasInlineCitations
                        ? `${count} source${count === 1 ? "" : "s"}`
                        : `${count} page${count === 1 ? "" : "s"} checked`}
                    </span>
                  </button>
                );
              })()}
          </div>
          <div className="msg__actions">
            <VersionPicker onShow={onShowVersion} version={version} />
            {canFixFindings && onFixAllFindings && (
              <button
                aria-label="Fix all findings"
                className="msg__fix-findings-btn"
                onClick={() => onFixAllFindings(FIX_ALL_FINDINGS_PROMPT)}
                title="Ask Teyrin to fix all findings above in priority order and run tests"
                type="button"
              >
                <Icon name="spark" />
                <span>Fix all findings</span>
              </button>
            )}
            {message.content && (
              <button
                aria-label="Copy response"
                className="text-button"
                onClick={handleCopy}
                type="button"
              >
                <Icon name={copied ? "check" : "copy"} />
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
            )}
            {onRegenerate && (
              <button
                aria-label="Regenerate response"
                className="text-button"
                onClick={onRegenerate}
                type="button"
              >
                <Icon name="refresh" />
                <span>Regenerate</span>
              </button>
            )}
            {onBranchFromMessage && (
              <button
                aria-label="Branch conversation from here"
                className="text-button msg__branch-btn"
                onClick={() => onBranchFromMessage(message.id)}
                title="Fork a new branch from this message"
                type="button"
              >
                <BranchIcon />
                <span>Branch</span>
              </button>
            )}
          </div>
        </div>
      )}

      {!message.streaming && routeDisclosureOpen && (
        <div
          aria-label="Why this model?"
          className="route-trust-popover"
          data-testid="route-trust-popover"
          ref={routePopoverRef}
          role="dialog"
        >
          <div className="route-trust-popover__head">
            <strong className="route-trust-popover__heading">
              Why this model?
            </strong>
            <button
              aria-label="Close model receipt"
              className="icon-button icon-button--sm"
              onClick={() => {
                setRouteDisclosureOpen(false);
                routePillRef.current?.focus();
              }}
              type="button"
            >
              <Icon name="close" />
            </button>
          </div>
          <dl className="route-trust-receipt">
            <div className="route-trust-receipt__row">
              <dt>Model</dt>
              <dd data-testid="route-receipt-model">
                {answeredBy ??
                  message.usage?.model ??
                  message.route?.model ??
                  (walletLabel === "Local" ? "Local model" : "Not recorded")}
              </dd>
            </div>
            <div className="route-trust-receipt__row">
              <dt>Endpoint</dt>
              <dd data-testid="route-receipt-endpoint">
                {message.route?.provider
                  ? `${message.route.provider} · ${walletLabel}`
                  : message.usage?.provider
                    ? `${message.usage.provider} · ${walletLabel}`
                    : walletLabel}
              </dd>
            </div>
            <div className="route-trust-receipt__row">
              <dt>Spend</dt>
              <dd data-testid="route-receipt-spend">
                {costIncluded && walletLabel === "Subscription"
                  ? "Included in your plan"
                  : costIncluded
                    ? "Free (local)"
                    : (costText ??
                      (walletLabel === "Local"
                        ? "Free (local)"
                        : "Not recorded"))}
              </dd>
            </div>
            <div className="route-trust-receipt__row route-trust-receipt__row--reason">
              <dt>Reason</dt>
              <dd className="route-trust-popover__reason">{trustReason}</dd>
            </div>
          </dl>
          <div className="route-trust-popover__meta">
            <span className="pill">{trustPillLabel}</span>
            {routeDecision?.domain && (
              <span className="pill">{routeDecision.domain}</span>
            )}
            {routeDecision?.readOnlyCeiling && (
              <span className="pill">Read-only</span>
            )}
            {!message.streaming && (message.elapsedMs ?? 0) >= 1000 && (
              <span className="pill">
                Worked for {formatElapsed(message.elapsedMs!)}
              </span>
            )}
            {message.usage?.totalTokens !== undefined &&
              message.usage.totalTokens > 0 && (
                <span className="pill">
                  {message.usage.totalTokens.toLocaleString()} tokens
                </span>
              )}
            {message.route?.reason &&
              /fallback|escalat/iu.test(message.route.reason) && (
                <span className="pill">Escalated</span>
              )}
            {message.verificationStatus && (
              <span className="pill">
                Verification: {message.verificationStatus.replaceAll("_", " ")}
              </span>
            )}
          </div>
          {((onRerunWithMode && resolvedModeForPill !== "orchestrate") ||
            onOpenModelsSettings) && (
            <div className="route-trust-popover__actions">
              {onRerunWithMode && resolvedModeForPill !== "orchestrate" && (
                <>
                  <button
                    className="secondary-button"
                    data-testid="route-trust-deeper-btn"
                    onClick={() => {
                      setRouteDisclosureOpen(false);
                      onRerunWithMode(deeperTargetMode);
                    }}
                    title={
                      routeDecision?.readOnlyCeiling
                        ? "Re-run with a deeper plan while staying read-only"
                        : "Re-run with a deeper approach within your current limits"
                    }
                    type="button"
                  >
                    Try deeper
                  </button>
                  <button
                    className="secondary-button"
                    data-testid="route-trust-team-btn"
                    onClick={() => {
                      setRouteDisclosureOpen(false);
                      onRerunWithMode("orchestrate");
                    }}
                    title="Switch this request to a coordinated team within your current limits"
                    type="button"
                  >
                    Switch to team
                  </button>
                </>
              )}
              {onOpenModelsSettings && (
                <button
                  className="text-button"
                  data-testid="route-trust-models-btn"
                  onClick={() => {
                    setRouteDisclosureOpen(false);
                    onOpenModelsSettings();
                  }}
                  type="button"
                >
                  Open Models &amp; Keys
                </button>
              )}
            </div>
          )}
          {onRerunWithMode && resolvedModeForPill !== "orchestrate" && (
            <p className="route-trust-popover__limit-note">
              Actions keep your current privacy and spend limits.
            </p>
          )}
          {message.content && (
            <ReportReplyButton
              onOpen={() => {
                setRouteDisclosureOpen(false);
                setReportOpen(true);
              }}
            />
          )}
        </div>
      )}

      {reportOpen && (
        <ReportReplyDialog
          onClose={() => setReportOpen(false)}
          reply={message.content}
        />
      )}

      {!message.streaming &&
        memoryUsedOpen &&
        message.memoryUsed &&
        message.memoryUsed.length > 0 && (
          <MemoryUsedPanel
            googleWorkspaceProtected={googleWorkspaceProtected}
            items={message.memoryUsed}
            onJumpToConversation={onJumpToConversation}
          />
        )}
    </article>
  );
});
