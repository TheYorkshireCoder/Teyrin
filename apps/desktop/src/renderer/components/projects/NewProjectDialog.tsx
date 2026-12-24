import { useCallback, useState } from "react";
import type { FormEvent } from "react";

import { Dialog, Icon } from "../../components";
import { errorMessage } from "../../types/app";
import {
  getProjectSettingsBridge,
  type ProjectSummary,
} from "./project-helpers";

function repositoryName(url: string): string {
  return (
    url
      .trim()
      .replace(/\/+$/u, "")
      .replace(/\.git$/iu, "")
      .split("/")
      .at(-1) ?? ""
  );
}

/** Name it, or start from a folder or a GitHub repository. */
export function NewProjectDialog({
  catalogue,
  insideId = "",
  onClose,
  onCreated,
}: {
  readonly catalogue: ProjectCatalogueView;
  /** The project to put it in, when it is made from that project's page. */
  readonly insideId?: string;
  readonly onClose: () => void;
  readonly onCreated: (projectId: string) => Promise<void> | void;
}) {
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [parentProjectId, setParentProjectId] = useState(insideId);
  const [cloning, setCloning] = useState(false);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const parents = catalogue.projects.filter(
    (project: ProjectSummary) =>
      project.status === "active" && !project.parentProjectId,
  );
  const canStartElsewhere = Boolean(
    window.teyrin?.project.createFromFolder || window.teyrin?.code?.clone,
  );
  const close = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);

  async function run(label: string, action: () => Promise<string | undefined>) {
    setBusy(label);
    setError(null);
    try {
      const id = await action();
      if (!id) return;
      await onCreated(id);
      onClose();
    } catch (cause) {
      setError(errorMessage(cause, "The project could not be created."));
    } finally {
      setBusy(null);
    }
  }

  async function create(projectName: string): Promise<string | undefined> {
    const made = (await window.teyrin?.project.create({
      expectedRevision: catalogue.revision,
      idempotencyKey: `project_create_${crypto.randomUUID()}`,
      name: projectName,
      ...(parentProjectId ? { parentProjectId } : {}),
    })) as { readonly project?: { readonly id: string } } | undefined;
    return (
      made?.project?.id ??
      (await window.teyrin?.project.getCatalogue())?.projects.findLast(
        (project) => project.name === projectName,
      )?.id
    );
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (cloning) {
      const repository = repositoryName(url);
      if (!repository) return;
      void run("Copying from GitHub…", async () => {
        const id = await create(trimmed || repository);
        if (id) await window.teyrin?.code?.clone(url.trim());
        return id;
      });
      return;
    }
    if (!trimmed) return;
    void run("Creating…", async () => {
      const id = await create(trimmed);
      if (id && instructions.trim()) {
        await getProjectSettingsBridge()?.save(id, {
          instructions: instructions.trim(),
        });
      }
      return id;
    });
  }

  return (
    <Dialog ariaLabel="New project" className="page-dialog" onClose={close}>
      <header className="page-dialog__head">
        <h2>New project</h2>
        <button
          aria-label="Close"
          className="icon-button"
          onClick={close}
          type="button"
        >
          <Icon name="close" />
        </button>
      </header>

      {!cloning && canStartElsewhere && (
        <div className="new-project__starts">
          {window.teyrin?.project.createFromFolder && (
            <button
              className="new-project__start"
              disabled={busy !== null}
              onClick={() =>
                void run("Opening the folder…", async () => {
                  const made = (await window.teyrin?.project.createFromFolder?.(
                    {
                      expectedRevision: catalogue.revision,
                      idempotencyKey: `project_folder_${crypto.randomUUID()}`,
                    },
                  )) as
                    { readonly project?: { readonly id: string } } | undefined;
                  const id = made?.project?.id;
                  if (id && parentProjectId) {
                    const next = await window.teyrin!.project.getCatalogue();
                    await window.teyrin!.project.move?.({
                      expectedRevision: next.revision,
                      idempotencyKey: `project_move_${crypto.randomUUID()}`,
                      parentProjectId,
                      projectId: id,
                    });
                  }
                  return id;
                })
              }
              type="button"
            >
              <Icon name="folder" />
              <strong>Use a folder</strong>
              <span>Teyrin can read and edit what is in it.</span>
            </button>
          )}
          {window.teyrin?.code?.clone && (
            <button
              className="new-project__start"
              disabled={busy !== null}
              onClick={() => setCloning(true)}
              type="button"
            >
              <Icon name="code" />
              <strong>Copy from GitHub</strong>
              <span>Work on a copy of a repository.</span>
            </button>
          )}
        </div>
      )}

      <form className="form" onSubmit={submit}>
        {cloning ? (
          <label className="field">
            <span>Repository address</span>
            <input
              data-autofocus
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://github.com/owner/repository"
              type="url"
              value={url}
            />
          </label>
        ) : (
          canStartElsewhere && (
            <p className="new-project__or">or start with a name</p>
          )
        )}
        <label className="field">
          <span>{cloning ? "Name (optional)" : "Name"}</span>
          <input
            aria-label="New project name"
            data-autofocus={cloning ? undefined : true}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            placeholder={cloning ? repositoryName(url) : "House move"}
            value={name}
          />
        </label>
        {!cloning && (
          <label className="field">
            <span>Instructions (optional)</span>
            <textarea
              aria-label="Instructions for the new project"
              onChange={(event) => setInstructions(event.target.value)}
              placeholder="What should Teyrin always know or do here?"
              rows={3}
              value={instructions}
            />
          </label>
        )}
        {parents.length > 0 && (
          <details className="more-options" open={insideId !== ""}>
            <summary>Put it inside another project</summary>
            <label className="field">
              <span>Parent project</span>
              <select
                onChange={(event) => setParentProjectId(event.target.value)}
                value={parentProjectId}
              >
                <option value="">None</option>
                {parents.map(({ id, name: parentName }) => (
                  <option key={id} value={id}>
                    {parentName}
                  </option>
                ))}
              </select>
            </label>
          </details>
        )}
        {error && (
          <p className="form__error" role="alert">
            {error}
          </p>
        )}
        <div className="form__actions">
          {cloning && (
            <button
              className="secondary-button"
              disabled={busy !== null}
              onClick={() => setCloning(false)}
              type="button"
            >
              Back
            </button>
          )}
          <button
            className="primary-button"
            disabled={
              busy !== null || (cloning ? !repositoryName(url) : !name.trim())
            }
            type="submit"
          >
            {busy ?? "Create project"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
