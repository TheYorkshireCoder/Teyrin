import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";

import { Icon } from "../../components";
import { errorMessage } from "../../types/app";
import { Menu, type MenuItem } from "../Menu";
import {
  count,
  folderKey,
  getProjectSettingsBridge,
  shortPath,
  whereIs,
  type ProjectSettingsPanelView,
} from "./project-helpers";

/**
 * A project's folders in one list. A folder is either editable, which the
 * owner grants by choosing it in the system's own picker, or read-only.
 */
export function ProjectFolders({
  onOpenFolder,
  onSettingsChanged,
  onStatus,
  projectId,
  settings,
}: {
  readonly onOpenFolder: (workspaceId: string) => void;
  readonly onSettingsChanged: (settings: ProjectSettingsPanelView) => void;
  readonly onStatus: (message: string | null) => void;
  readonly projectId: string;
  readonly settings: ProjectSettingsPanelView | null;
}) {
  const [workspaces, setWorkspaces] = useState<readonly CodeWorkspaceView[]>(
    [],
  );
  const [changes, setChanges] = useState<Readonly<Record<string, number>>>({});
  const [busy, setBusy] = useState(false);
  const [cloneOpen, setCloneOpen] = useState(false);
  const [cloneUrl, setCloneUrl] = useState("");
  const code = window.teyrin?.code;
  const settingsApi = getProjectSettingsBridge();

  const refresh = useCallback(async () => {
    const api = window.teyrin?.code;
    const state = await api?.state(projectId).catch(() => undefined);
    const own = (state?.workspaces ?? []).filter(
      (workspace) => workspace.projectId === projectId,
    );
    setWorkspaces(own);
    const counts = await Promise.all(
      own.map(
        async (workspace) =>
          [
            workspace.id,
            (await api?.parsedDiff?.(workspace.id).catch(() => []))?.length ??
              0,
          ] as const,
      ),
    );
    setChanges(Object.fromEntries(counts));
  }, [projectId]);

  useEffect(() => {
    setWorkspaces([]);
    setChanges({});
    void refresh();
    return window.teyrin?.code?.onChanged(() => void refresh());
  }, [refresh]);

  async function run(action: () => Promise<unknown>, failed: string) {
    setBusy(true);
    onStatus(null);
    try {
      await action();
      const latest = await settingsApi?.get(projectId).catch(() => undefined);
      if (latest) onSettingsChanged(latest);
      await refresh();
    } catch (error) {
      const message = errorMessage(error, failed);
      if (!/cancelled/iu.test(message)) onStatus(message);
    } finally {
      setBusy(false);
    }
  }

  function addFolder(linkId?: string) {
    void run(
      () => code!.openFolder(projectId, linkId),
      "The folder could not be added.",
    );
  }

  const editablePaths = new Set(
    workspaces.flatMap(({ source }) =>
      source.kind === "folder" && source.hostPath
        ? [folderKey(source.hostPath)]
        : [],
    ),
  );
  const readOnly = (settings?.linkedFolders ?? []).filter(
    ({ path }) => !editablePaths.has(folderKey(path)),
  );
  const empty = workspaces.length === 0 && readOnly.length === 0;
  const more: MenuItem[] = [
    ...(settingsApi
      ? [
          {
            hint: "Teyrin can look but not change anything",
            icon: "eye" as const,
            label: "Add a read-only folder",
            onSelect: () =>
              void run(
                () => settingsApi.pickFolder(projectId),
                "The folder could not be added.",
              ),
          },
        ]
      : []),
    {
      hint: "Work on a copy of a repository",
      icon: "code",
      label: "Copy from GitHub",
      onSelect: () => setCloneOpen(true),
    },
    ...(code?.openWorktree
      ? [
          {
            hint: "A second copy on its own branch",
            icon: "copy" as const,
            label: "Add a separate copy of a repository",
            onSelect: () =>
              void run(
                () => code.openWorktree!(),
                "The separate copy could not be made.",
              ),
          },
        ]
      : []),
  ];

  function clone(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const url = cloneUrl.trim();
    if (!url || !code) return;
    void run(async () => {
      await code.clone(url);
      setCloneUrl("");
      setCloneOpen(false);
    }, "The repository could not be copied.");
  }

  return (
    <section
      aria-labelledby="project-folders-heading"
      className="side-card"
      data-testid="project-folders"
    >
      <header className="block__head">
        <h2 id="project-folders-heading">Folders</h2>
        {code && (
          <Menu
            disabled={busy}
            items={more}
            label="More ways to add a folder"
          />
        )}
      </header>
      {empty && (
        <p className="side-card__empty">
          Add a folder and Teyrin can read and edit what is in it. It still asks
          before running commands, unless you have allowed them.
        </p>
      )}
      {!empty && (
        <ul className="rows rows--tight">
          {workspaces.map((workspace) => {
            const sandboxed =
              workspace.mode === "sandbox" || workspace.execution === "sandbox";
            const changed = changes[workspace.id] ?? 0;
            const items: MenuItem[] = [
              ...(workspace.missing
                ? []
                : [
                    {
                      hint: "Changes, terminal and history",
                      icon: "code" as const,
                      label: "Open",
                      onSelect: () => onOpenFolder(workspace.id),
                    },
                  ]),
              ...(code?.setExecution &&
              !workspace.missing &&
              workspace.mode !== "sandbox"
                ? [
                    {
                      hint: sandboxed
                        ? "Uses your own installed tools"
                        : "Commands cannot reach the rest of your computer",
                      icon: "shield" as const,
                      label: sandboxed
                        ? "Run commands on this computer"
                        : "Run commands in a sandbox",
                      onSelect: () =>
                        void run(
                          () =>
                            code.setExecution!(
                              workspace.id,
                              sandboxed ? "host" : "sandbox",
                            ),
                          "That could not be changed.",
                        ),
                    },
                  ]
                : []),
              ...(code?.setReadOnly &&
              !workspace.missing &&
              workspace.mode === "direct" &&
              workspace.source.kind === "folder"
                ? [
                    {
                      icon: "eye" as const,
                      label: "Make read-only",
                      onSelect: () =>
                        void run(
                          () => code.setReadOnly!(workspace.id),
                          "The folder could not be made read-only.",
                        ),
                    },
                  ]
                : []),
              {
                danger: true,
                hint:
                  workspace.mode === "direct"
                    ? "Your files stay where they are"
                    : "Deletes Teyrin's copy",
                icon: "trash",
                label: "Remove from project",
                onSelect: () =>
                  void run(async () => {
                    await code!.remove(workspace.id);
                    const link = settings?.linkedFolders.find(
                      ({ path }) =>
                        workspace.source.kind === "folder" &&
                        Boolean(workspace.source.hostPath) &&
                        folderKey(path) ===
                          folderKey(workspace.source.hostPath ?? ""),
                    );
                    if (link) {
                      await settingsApi?.removeLink(
                        projectId,
                        "folder",
                        link.id,
                      );
                    }
                  }, "The folder could not be removed."),
              },
            ];
            return (
              <li
                className="row"
                data-testid="project-folder"
                key={workspace.id}
              >
                <button
                  className="row__open"
                  disabled={workspace.missing}
                  onClick={() => onOpenFolder(workspace.id)}
                  title={`Open ${workspace.name}`}
                  type="button"
                >
                  <Icon name="folder" />
                  <span className="row__main">
                    <strong>{workspace.name}</strong>
                    <small title={whereIs(workspace)}>
                      {whereIs(workspace)}
                    </small>
                  </span>
                </button>
                {changed > 0 && (
                  <span className="tag tag--accent">
                    {count(changed, "change")}
                  </span>
                )}
                {workspace.missing ? (
                  <span
                    className="tag"
                    title="It was moved or deleted, or its drive is not connected"
                  >
                    Not found
                  </span>
                ) : (
                  sandboxed && <span className="tag">Sandbox</span>
                )}
                <Menu
                  disabled={busy}
                  items={items}
                  label={`More actions for ${workspace.name}`}
                />
              </li>
            );
          })}
          {readOnly.map((folder) => (
            <li className="row" data-testid="project-folder" key={folder.id}>
              <Icon name="folder" />
              <span className="row__main">
                <strong>{folder.label}</strong>
                <small title={folder.path}>{shortPath(folder.path)}</small>
              </span>
              <span className="tag">Read-only</span>
              <Menu
                disabled={busy}
                items={[
                  ...(code
                    ? [
                        {
                          hint: "Choose the folder again to allow it",
                          icon: "edit" as const,
                          label: "Let Teyrin edit it",
                          onSelect: () => addFolder(folder.id),
                        },
                      ]
                    : []),
                  {
                    danger: true,
                    hint: "Your files stay where they are",
                    icon: "trash",
                    label: "Remove from project",
                    onSelect: () =>
                      void run(
                        () =>
                          settingsApi!.removeLink(
                            projectId,
                            "folder",
                            folder.id,
                          ),
                        "The folder could not be removed.",
                      ),
                  },
                ]}
                label={`More actions for ${folder.label}`}
              />
            </li>
          ))}
        </ul>
      )}
      {cloneOpen && (
        <form className="form form--boxed" onSubmit={clone}>
          <label className="field">
            <span>Repository address</span>
            <input
              autoFocus
              onChange={(event) => setCloneUrl(event.target.value)}
              placeholder="https://github.com/owner/repository"
              type="url"
              value={cloneUrl}
            />
          </label>
          <div className="form__actions">
            <button
              className="secondary-button"
              onClick={() => setCloneOpen(false)}
              type="button"
            >
              Cancel
            </button>
            <button
              className="primary-button"
              disabled={busy || !cloneUrl.trim()}
              type="submit"
            >
              {busy ? "Copying…" : "Copy"}
            </button>
          </div>
        </form>
      )}
      {code && !cloneOpen && (
        <button
          className="add-button"
          disabled={busy}
          onClick={() => addFolder()}
          type="button"
        >
          <Icon name="plus" />
          <span>Add folder</span>
        </button>
      )}
    </section>
  );
}
