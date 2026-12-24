import { useState } from "react";
import type { FormEvent } from "react";

import { Dialog } from "../../components";
import type { ProjectSummary } from "./project-helpers";

/** Puts a project inside another one, or takes it back out. */
export function MoveProjectDialog({
  onClose,
  onMove,
  parents,
  project,
}: {
  readonly onClose: () => void;
  readonly onMove: (parentProjectId: string | undefined) => Promise<boolean>;
  readonly parents: readonly ProjectSummary[];
  readonly project: ProjectSummary;
}) {
  const [parentId, setParentId] = useState(project.parentProjectId ?? "");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    await onMove(parentId || undefined);
    onClose();
  }

  return (
    <Dialog
      ariaLabel={`Move ${project.name}`}
      className="page-dialog"
      onClose={onClose}
    >
      <header className="page-dialog__head">
        <h2>Move {project.name}</h2>
      </header>
      <form className="form" onSubmit={(event) => void submit(event)}>
        <label className="field">
          <span>Where it goes</span>
          <select
            data-autofocus
            onChange={(event) => setParentId(event.target.value)}
            value={parentId}
          >
            <option value="">On its own, in Projects</option>
            {parents.map(({ id, name }) => (
              <option key={id} value={id}>
                Inside {name}
              </option>
            ))}
          </select>
        </label>
        <p className="muted">Its chats, folders and files go with it.</p>
        <div className="form__actions">
          <button className="secondary-button" onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="primary-button"
            disabled={busy || parentId === (project.parentProjectId ?? "")}
            type="submit"
          >
            Move
          </button>
        </div>
      </form>
    </Dialog>
  );
}
