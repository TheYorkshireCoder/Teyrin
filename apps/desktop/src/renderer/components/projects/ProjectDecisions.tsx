import { useState } from "react";
import type { FormEvent } from "react";

import { errorMessage } from "../../types/app";
import { Menu } from "../Menu";

interface Draft {
  readonly decision: string;
  readonly rationale: string;
  readonly title: string;
}

const EMPTY: Draft = { decision: "", rationale: "", title: "" };

function DecisionForm({
  busy,
  initial,
  onCancel,
  onSave,
}: {
  readonly busy: boolean;
  readonly initial: Draft;
  readonly onCancel: () => void;
  readonly onSave: (draft: Draft) => void;
}) {
  const [draft, setDraft] = useState(initial);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = {
      decision: draft.decision.trim(),
      rationale: draft.rationale.trim(),
      title: draft.title.trim(),
    };
    if (next.title && next.decision) onSave(next);
  }
  return (
    <form className="form form--boxed" onSubmit={submit}>
      <label className="field">
        <span>Title</span>
        <input
          aria-label="Decision title"
          autoFocus
          onChange={(event) =>
            setDraft({ ...draft, title: event.target.value })
          }
          value={draft.title}
        />
      </label>
      <label className="field">
        <span>What was decided</span>
        <input
          aria-label="Decision summary"
          onChange={(event) =>
            setDraft({ ...draft, decision: event.target.value })
          }
          value={draft.decision}
        />
      </label>
      <label className="field">
        <span>Why (optional)</span>
        <textarea
          aria-label="Decision rationale"
          onChange={(event) =>
            setDraft({ ...draft, rationale: event.target.value })
          }
          rows={2}
          value={draft.rationale}
        />
      </label>
      <div className="form__actions">
        <button className="secondary-button" onClick={onCancel} type="button">
          Cancel
        </button>
        <button
          className="primary-button"
          disabled={busy || !draft.title.trim() || !draft.decision.trim()}
          type="submit"
        >
          Save decision
        </button>
      </div>
    </form>
  );
}

/** Choices worth remembering, which Teyrin reads in this project's chats. */
export function ProjectDecisions({
  adding,
  decisions,
  onAddingChange,
  onChanged,
  onStatus,
  projectId,
}: {
  readonly adding: boolean;
  readonly decisions: readonly ProjectDecisionRecordView[];
  readonly onAddingChange: (adding: boolean) => void;
  readonly onChanged: () => Promise<void> | void;
  readonly onStatus: (message: string | null) => void;
  readonly projectId: string;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    onStatus(null);
    try {
      await action();
      await onChanged();
      setEditingId(null);
      onAddingChange(false);
    } catch (error) {
      onStatus(errorMessage(error, "The decision could not be saved."));
    } finally {
      setBusy(false);
    }
  }

  const api = window.teyrin?.decisions;
  if (!api || (!adding && decisions.length === 0)) return null;
  return (
    <section aria-labelledby="project-decisions-heading" className="block">
      <header className="block__head">
        <h2 id="project-decisions-heading">Decisions</h2>
        {!adding && (
          <button
            className="text-button"
            onClick={() => onAddingChange(true)}
            type="button"
          >
            Add
          </button>
        )}
      </header>
      {adding && (
        <DecisionForm
          busy={busy}
          initial={EMPTY}
          onCancel={() => onAddingChange(false)}
          onSave={(draft) =>
            void run(() => api.save({ ...draft, projectId, status: "active" }))
          }
        />
      )}
      <ul aria-label="Project decisions list" className="rows">
        {decisions.map((item) =>
          editingId === item.id ? (
            <li key={item.id}>
              <DecisionForm
                busy={busy}
                initial={item}
                onCancel={() => setEditingId(null)}
                onSave={(draft) =>
                  void run(() =>
                    api.update
                      ? api.update({
                          ...draft,
                          decisionId: item.id,
                          status: item.status,
                          summary: draft.decision,
                        })
                      : api.save({
                          ...draft,
                          id: item.id,
                          projectId: item.projectId,
                          status: item.status,
                        }),
                  )
                }
              />
            </li>
          ) : (
            <li
              className="row row--top"
              data-muted={item.status !== "active" || undefined}
              key={item.id}
            >
              <div className="row__main">
                <strong>{item.title}</strong>
                <span>{item.decision}</span>
                {item.rationale && <small>{item.rationale}</small>}
              </div>
              {item.status !== "active" && (
                <span className="tag">No longer used</span>
              )}
              <Menu
                disabled={busy}
                items={[
                  {
                    icon: "edit",
                    label: "Edit",
                    onSelect: () => setEditingId(item.id),
                  },
                  {
                    icon: "refresh",
                    label:
                      item.status === "active"
                        ? "Mark as no longer used"
                        : "Use again",
                    onSelect: () =>
                      void run(() =>
                        api.save({
                          decision: item.decision,
                          id: item.id,
                          projectId: item.projectId,
                          rationale: item.rationale,
                          status:
                            item.status === "active" ? "superseded" : "active",
                          title: item.title,
                        }),
                      ),
                  },
                  {
                    danger: true,
                    icon: "trash",
                    label: "Delete",
                    onSelect: () => void run(() => api.delete(item.id)),
                  },
                ]}
                label={`More actions for ${item.title}`}
              />
            </li>
          ),
        )}
      </ul>
    </section>
  );
}
