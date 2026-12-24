import { useState } from "react";
import type { FormEvent } from "react";

import {
  CORE_CATEGORIES,
  type ActiveProjectSummary,
  type MemoryCategoryValue,
  type MemoryScopeValue,
} from "./memory-types";

export interface MemoryAddFormInput {
  readonly category: MemoryCategoryValue;
  readonly localOnly: boolean;
  readonly pinned: boolean;
  readonly scope: MemoryScopeValue;
  readonly text: string;
}

export interface MemoryAddFormProps {
  readonly activeProject: ActiveProjectSummary | null;
  readonly busy: boolean;
  readonly onSubmit: (input: MemoryAddFormInput) => Promise<void>;
}

export function MemoryAddForm({
  activeProject,
  busy,
  onSubmit,
}: MemoryAddFormProps) {
  const [draft, setDraft] = useState("");
  const [draftScope, setDraftScope] =
    useState<MemoryScopeValue>("user_private");
  const [draftCategory, setDraftCategory] =
    useState<MemoryCategoryValue>("preference");
  const [draftPinned, setDraftPinned] = useState(false);
  const [draftLocalOnly, setDraftLocalOnly] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    await onSubmit({
      category: draftCategory,
      localOnly: draftLocalOnly,
      pinned: draftPinned,
      scope: draftScope,
      text,
    });
    setDraft("");
    setDraftPinned(false);
    setDraftLocalOnly(false);
  }

  return (
    <form
      className="memory-add-form"
      onSubmit={(event) => void handleSubmit(event)}
    >
      <div className="inline-form">
        <input
          aria-label="New memory"
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Tell Teyrin something to remember"
          value={draft}
        />
        <button
          className="secondary-button"
          disabled={busy || !draft.trim()}
          type="submit"
        >
          Remember
        </button>
      </div>
      {draft.trim() && (
        <div className="memory-add-form__controls">
          <select
            aria-label="Where to use it"
            onChange={(event) =>
              setDraftScope(event.target.value as MemoryScopeValue)
            }
            value={draftScope}
          >
            <option value="user_private">In every project</option>
            <option value="workspace_private">
              {activeProject
                ? `Only in ${activeProject.name}`
                : "Only in this project"}
            </option>
          </select>
          <select
            aria-label="What kind of thing it is"
            onChange={(event) =>
              setDraftCategory(event.target.value as MemoryCategoryValue)
            }
            value={draftCategory}
          >
            {CORE_CATEGORIES.map((category) => (
              <option key={category.value} value={category.value}>
                {category.label}
              </option>
            ))}
          </select>
          <label className="memory-pin-checkbox">
            <input
              checked={draftPinned}
              onChange={(event) => setDraftPinned(event.target.checked)}
              type="checkbox"
            />
            <span>Use in every chat</span>
          </label>
          <label
            className="memory-pin-checkbox"
            title="Only models that run on this computer will see it"
          >
            <input
              checked={draftLocalOnly}
              onChange={(event) => setDraftLocalOnly(event.target.checked)}
              type="checkbox"
            />
            <span>Keep on this computer</span>
          </label>
        </div>
      )}
    </form>
  );
}
