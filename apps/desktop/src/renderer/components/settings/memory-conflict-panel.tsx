import { Icon } from "../../components";
import { relativeTime } from "../../types/app";
import {
  formatCategoryLabel,
  normalizeScope,
  scopeLabel,
} from "./memory-types";

export interface MemoryConflictPanelProps {
  readonly busy: boolean;
  readonly conflictGroups: readonly MemoryConflictGroupView[];
  readonly onKeepAll: (group: MemoryConflictGroupView) => void;
  readonly onResolve: (
    keepRecordId: string,
    group: MemoryConflictGroupView,
  ) => void;
}

export function MemoryConflictPanel({
  busy,
  conflictGroups,
  onKeepAll,
  onResolve,
}: MemoryConflictPanelProps) {
  if (conflictGroups.length === 0) return null;

  return (
    <section
      aria-labelledby="memory-conflicts-heading"
      className="memory-conflict-banner"
    >
      <div className="memory-conflict-banner__head">
        <Icon className="memory-conflict-banner__icon" name="warning" />
        <div>
          <h2 id="memory-conflicts-heading">
            Resolve conflicting memories ({conflictGroups.length})
          </h2>
          <p className="route-copy">
            Teyrin spotted facts that may overlap or disagree. Pick which one is
            current, or keep both if both are true.
          </p>
        </div>
      </div>

      <div className="memory-conflict-groups">
        {conflictGroups.map((group) => (
          <div className="memory-conflict-group" key={group.key}>
            <div className="memory-conflict-group__head">
              <div className="memory-conflict-group__label">
                {formatCategoryLabel(
                  group.records[0]?.category ??
                    group.key.split(":")[0] ??
                    "Fact",
                )}
              </div>
              {group.records.length >= 2 && (
                <button
                  className="secondary-button memory-compact-btn"
                  disabled={busy}
                  onClick={() => onKeepAll(group)}
                  type="button"
                >
                  {group.records.length === 2 ? "Keep both" : "Keep all"}
                </button>
              )}
            </div>
            <div className="memory-conflict-grid">
              {group.records.map((record) => (
                <article className="memory-conflict-option" key={record.id}>
                  <div className="memory-card__badges">
                    <span
                      className={
                        normalizeScope(record.scope) === "workspace_private"
                          ? "pill pill--accent"
                          : "pill"
                      }
                    >
                      {scopeLabel(record.scope)}
                    </span>
                    <span className="pill">
                      {formatCategoryLabel(record.category)}
                    </span>
                    <span className="muted memory-card__time">
                      {relativeTime(record.updatedAt)}
                    </span>
                  </div>
                  <p className="memory-conflict-option__text">{record.text}</p>
                  <div className="memory-conflict-option__foot">
                    <button
                      className="primary-button memory-compact-btn"
                      disabled={busy}
                      onClick={() => onResolve(record.id, group)}
                      type="button"
                    >
                      Keep this one
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
