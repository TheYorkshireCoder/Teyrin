import { Icon } from "../../components";
import { relativeTime } from "../../types/app";
import {
  formatCategoryLabel,
  formatHistoryType,
  formatTimestamp,
  normalizeScope,
  scopeLabel,
  type MemoryScopeValue,
} from "./memory-types";
import { YOUR_COMPUTER } from "../../utils/platform-copy";

export interface MemoryItemRowProps {
  readonly busy: boolean;
  readonly editPinned: boolean;
  readonly editScope: MemoryScopeValue;
  readonly editText: string;
  readonly isEditing: boolean;
  readonly isHistoryOpen: boolean;
  readonly isLocalOnly: boolean;
  readonly isWhyOpen: boolean;
  readonly item: MemoryItemView;
  readonly onCancelEdit: () => void;
  readonly onEditPinnedChange: (pinned: boolean) => void;
  readonly onEditScopeChange: (scope: MemoryScopeValue) => void;
  readonly onEditTextChange: (text: string) => void;
  readonly onForget: (item: MemoryItemView) => void;
  readonly onSaveEdit: (id: string) => void;
  readonly onStartEdit: (item: MemoryItemView) => void;
  readonly onToggleHistory: (id: string) => void;
  readonly onToggleLocalOnly: (item: MemoryItemView) => void;
  readonly onTogglePin: (item: MemoryItemView) => void;
  readonly onToggleWhy: (item: MemoryItemView) => void;
  readonly projectLabel?: string;
  readonly resolvedWhy?: string;
}

export function MemoryItemRow({
  busy,
  editPinned,
  editScope,
  editText,
  isEditing,
  isHistoryOpen,
  isLocalOnly,
  isWhyOpen,
  item,
  onCancelEdit,
  onEditPinnedChange,
  onEditScopeChange,
  onEditTextChange,
  onForget,
  onSaveEdit,
  onStartEdit,
  onToggleHistory,
  onToggleLocalOnly,
  onTogglePin,
  onToggleWhy,
  projectLabel,
  resolvedWhy,
}: MemoryItemRowProps) {
  const isPinned = Boolean(item.pinned);
  const isSuperseded = item.status === "superseded";
  const itemScope = normalizeScope(item.scope);

  return (
    <li
      className={
        isSuperseded
          ? "memory-card memory-card--superseded"
          : isPinned
            ? "memory-card memory-card--pinned"
            : "memory-card"
      }
    >
      {isEditing ? (
        <form
          className="memory-edit-form"
          onSubmit={(event) => {
            event.preventDefault();
            onSaveEdit(item.id);
          }}
        >
          <input
            aria-label="Edit memory text"
            autoFocus
            className="memory-edit-form__input"
            onChange={(event) => onEditTextChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                onCancelEdit();
              }
            }}
            value={editText}
          />
          <div className="memory-edit-form__bar">
            <select
              aria-label="Edit memory scope"
              className="memory-edit-form__select"
              onChange={(event) =>
                onEditScopeChange(event.target.value as MemoryScopeValue)
              }
              value={editScope}
            >
              <option value="user_private">Global</option>
              <option value="workspace_private">Project</option>
            </select>
            <label className="memory-pin-checkbox">
              <input
                checked={editPinned}
                onChange={(event) => onEditPinnedChange(event.target.checked)}
                type="checkbox"
              />
              <span>Pinned</span>
            </label>
            <div className="memory-edit-form__actions">
              <button
                className="primary-button memory-compact-btn"
                disabled={busy || !editText.trim()}
                type="submit"
              >
                Save
              </button>
              <button
                className="text-button"
                onClick={onCancelEdit}
                type="button"
              >
                Cancel
              </button>
            </div>
          </div>
        </form>
      ) : (
        <>
          <div className="memory-card__top">
            <div className="memory-card__badges">
              <span
                className={
                  itemScope === "workspace_private"
                    ? "pill pill--accent"
                    : "pill"
                }
                title={
                  projectLabel
                    ? `Project: ${projectLabel}`
                    : scopeLabel(item.scope)
                }
              >
                {itemScope === "workspace_private" && projectLabel
                  ? `Project · ${projectLabel}`
                  : scopeLabel(item.scope)}
              </span>
              <span className="pill">{formatCategoryLabel(item.category)}</span>
              {isPinned && (
                <span className="pill pill--accent">
                  <Icon className="memory-inline-icon" name="pin" />
                  <span>Pinned</span>
                </span>
              )}
              {isLocalOnly && (
                <span
                  className="pill pill--success"
                  title="Stays on local models only — never sent to cloud providers"
                >
                  <Icon className="memory-inline-icon" name="lock" />
                  <span>Local-only</span>
                </span>
              )}
              {isSuperseded && (
                <span className="pill pill--warning">Superseded</span>
              )}
              {item.status === "disputed" && (
                <span className="pill pill--warning">Needs review</span>
              )}
              <span className="muted memory-card__time">
                Updated {relativeTime(item.updatedAt)}
              </span>
            </div>

            <div className="memory-card__actions">
              {!isSuperseded && (
                <>
                  <button
                    aria-label={
                      isLocalOnly
                        ? "Unlock memory from local-only mode"
                        : "Lock memory to local models only"
                    }
                    aria-pressed={isLocalOnly}
                    className={
                      isLocalOnly
                        ? "text-button memory-local-btn memory-local-btn--active"
                        : "text-button memory-local-btn"
                    }
                    disabled={busy}
                    onClick={() => onToggleLocalOnly(item)}
                    title={
                      isLocalOnly
                        ? "Locked to local models only (click to allow eligible cloud models)"
                        : `Lock to local models only so this memory never leaves ${YOUR_COMPUTER}`
                    }
                    type="button"
                  >
                    <Icon className="memory-inline-icon" name="lock" />
                    <span>Local-only</span>
                  </button>
                  <button
                    aria-label={isPinned ? "Unpin memory" : "Pin memory"}
                    aria-pressed={isPinned}
                    className={
                      isPinned
                        ? "text-button memory-pin-btn memory-pin-btn--active"
                        : "text-button memory-pin-btn"
                    }
                    disabled={busy}
                    onClick={() => onTogglePin(item)}
                    title={
                      isPinned
                        ? "Unpin from Core Owner Profile"
                        : "Pin to Core Owner Profile"
                    }
                    type="button"
                  >
                    <Icon className="memory-inline-icon" name="pin" />
                    <span>{isPinned ? "Pinned" : "Pin"}</span>
                  </button>
                </>
              )}
              <button
                aria-expanded={isWhyOpen}
                className="text-button"
                onClick={() => onToggleWhy(item)}
                type="button"
              >
                Why?
              </button>
              {item.history && item.history.length > 0 && (
                <button
                  aria-expanded={isHistoryOpen}
                  className="text-button"
                  onClick={() => onToggleHistory(item.id)}
                  type="button"
                >
                  <Icon className="memory-inline-icon" name="clock" />
                  <span>History ({item.history.length})</span>
                </button>
              )}
              {!isSuperseded && (
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() => onStartEdit(item)}
                  type="button"
                >
                  Edit
                </button>
              )}
              <button
                className="text-button danger-button"
                disabled={busy}
                onClick={() => onForget(item)}
                type="button"
              >
                Forget
              </button>
            </div>
          </div>

          <p className="memory-card__text">{item.text}</p>

          {isWhyOpen && resolvedWhy && (
            <div className="memory-card__why">{resolvedWhy}</div>
          )}

          {isHistoryOpen && item.history && item.history.length > 0 && (
            <ol aria-label="Memory history" className="memory-history-timeline">
              {item.history.map((entry, idx) => (
                <li
                  className="memory-history-entry"
                  key={`${item.id}-hist-${idx}`}
                >
                  <span className="memory-history-entry__type">
                    {formatHistoryType(entry.type)}
                  </span>
                  <span className="memory-history-entry__reason">
                    {entry.reason}
                  </span>
                  <span className="memory-history-entry__time">
                    {formatTimestamp(entry.occurredAt)}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </li>
  );
}
