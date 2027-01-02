import { useCallback, useEffect, useMemo, useState } from "react";

import "../styles/pages.css";

import { Icon } from "../components";
import { errorMessage, type ConversationSummary } from "../types/app";
import { Menu, type MenuItem } from "./Menu";
import { MoveProjectDialog } from "./projects/MoveProjectDialog";
import { NewProjectDialog } from "./projects/NewProjectDialog";
import { ProjectCard } from "./projects/ProjectCard";
import {
  count,
  loadPinnedProjectIds,
  savePinnedProjectIds,
  whereIs,
  type ProjectSummary,
} from "./projects/project-helpers";
import { ProjectPage } from "./projects/ProjectPage";
import { ShareProjectModal } from "./ShareProjectModal";

const SEARCH_FROM = 7;

export interface ProjectsViewProps {
  readonly artifacts?: readonly DesktopArtifactView[];
  readonly conversations: readonly ConversationSummary[];
  readonly customTitles?: Readonly<Record<string, string>>;
  readonly decisions: readonly ProjectDecisionRecordView[];
  readonly files: readonly WorkspaceFileSummaryView[];
  readonly onCloseProject: () => void;
  readonly onDecisionsChanged: () => Promise<void> | void;
  readonly onFilesChanged: () => Promise<void> | void;
  readonly onManageSkills?: () => void;
  readonly onNewChat: (projectId: string) => void;
  readonly onOpenArtifact?: (artifact: DesktopArtifactView) => void;
  readonly onOpenConversation: (conversationId: string) => void;
  readonly onOpenFolder: (
    workspaceId: string,
    projectId: string | null,
  ) => void;
  readonly onOpenProject: (projectId: string) => Promise<void> | void;
  readonly onProjectsChanged: (catalogue: ProjectCatalogueView) => void;
  readonly onRetryProjectLoad?: () => void;
  /** The project whose page is showing; the list shows without one. */
  readonly openProjectId: string | null;
  readonly projectCatalogue: ProjectCatalogueView | null;
  readonly projectLoadFailed?: boolean;
  /** The page was opened to see every chat, not only the newest. */
  readonly showAllChats?: number;
}

/** Folders opened in ordinary chats, which belong to no project. */
function LooseFolders({
  onOpenFolder,
  onStatus,
}: {
  readonly onOpenFolder: (workspaceId: string) => void;
  readonly onStatus: (message: string | null) => void;
}) {
  const [workspaces, setWorkspaces] = useState<readonly CodeWorkspaceView[]>(
    [],
  );
  const refresh = useCallback(async () => {
    const state = await window.teyrin?.code?.state(null).catch(() => undefined);
    setWorkspaces(
      (state?.workspaces ?? []).filter(({ projectId }) => !projectId),
    );
  }, []);
  useEffect(() => {
    void refresh();
    return window.teyrin?.code?.onChanged(() => void refresh());
  }, [refresh]);

  if (workspaces.length === 0) return null;
  return (
    <details className="more-options">
      <summary>Folders outside projects ({workspaces.length})</summary>
      <ul className="rows">
        {workspaces.map((workspace) => (
          <li className="row" key={workspace.id}>
            <button
              className="row__open"
              onClick={() => onOpenFolder(workspace.id)}
              title={`Open ${workspace.name}`}
              type="button"
            >
              <Icon name="folder" />
              <span className="row__main">
                <strong>{workspace.name}</strong>
                <small>{whereIs(workspace)}</small>
              </span>
            </button>
            <Menu
              items={[
                {
                  danger: true,
                  hint:
                    workspace.mode === "direct"
                      ? "Your files stay where they are"
                      : "Deletes Teyrin's copy",
                  icon: "trash",
                  label: "Remove from Teyrin",
                  onSelect: () =>
                    void window.teyrin?.code
                      ?.remove(workspace.id)
                      .then(refresh)
                      .catch((error) => {
                        const message = errorMessage(
                          error,
                          "The folder could not be removed.",
                        );
                        if (!/cancelled/iu.test(message)) onStatus(message);
                      }),
                },
              ]}
              label={`More actions for ${workspace.name}`}
            />
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Which projects are shared, kept up to date while this is on screen. */
function useShares(): readonly CollabShareGlobalView[] {
  const [shares, setShares] = useState<readonly CollabShareGlobalView[]>([]);
  useEffect(() => {
    const bridge = window.teyrin?.collab;
    if (!bridge) return undefined;
    let isCurrent = true;
    const load = () =>
      void bridge.listShares().then(
        (next) => isCurrent && setShares(next),
        () => undefined,
      );
    load();
    const stop = bridge.onChanged(load);
    return () => {
      isCurrent = false;
      stop();
    };
  }, []);
  return shares;
}

export function ProjectsView({
  artifacts,
  conversations,
  customTitles = {},
  decisions,
  files,
  onCloseProject,
  onDecisionsChanged,
  onFilesChanged,
  onManageSkills,
  onNewChat,
  onOpenArtifact,
  onOpenConversation,
  onOpenFolder,
  onOpenProject,
  onProjectsChanged,
  onRetryProjectLoad,
  openProjectId,
  projectCatalogue,
  projectLoadFailed,
  showAllChats = 0,
}: ProjectsViewProps) {
  const [status, setStatus] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  /** Making a project; the id is the one it goes inside, if any. */
  const [creating, setCreating] = useState<string | null>(null);
  const [moving, setMoving] = useState<ProjectSummary | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [pinnedIds, setPinnedIds] =
    useState<readonly string[]>(loadPinnedProjectIds);
  const [shareTarget, setShareTarget] = useState<ProjectSummary | null>(null);
  const shares = useShares();
  const projects = projectCatalogue?.projects ?? [];
  const openProject = projects.find(
    ({ id, status: state }) => id === openProjectId && state === "active",
  );
  const projectId = openProject?.id;
  const [madeHere, setMadeHere] = useState<{
    projectId: string;
    items: readonly DesktopArtifactView[];
  }>();
  useEffect(() => {
    const list = window.teyrin?.artifact?.listProject;
    if (!projectId || !list) return;
    let current = true;
    void list(projectId).then(
      (items) => {
        if (current) setMadeHere({ projectId, items });
      },
      () => {
        if (current) setMadeHere({ projectId, items: [] });
      },
    );
    return () => {
      current = false;
    };
  }, [projectId, artifacts, conversations]);

  // A project's chats count towards the one it is inside as well.
  const activity = useMemo(() => {
    const parents = new Map(
      projects.map(({ id, parentProjectId }) => [id, parentProjectId]),
    );
    const byProject = new Map<string, { chats: number; latest: string }>();
    for (const { projectId, updatedAt } of conversations) {
      for (const id of [projectId, projectId && parents.get(projectId)]) {
        if (!id) continue;
        const entry = byProject.get(id) ?? { chats: 0, latest: "" };
        entry.chats += 1;
        if (updatedAt > entry.latest) entry.latest = updatedAt;
        byProject.set(id, entry);
      }
    }
    return byProject;
  }, [conversations, projects]);
  const insideOf = (projectId: string) =>
    projects.filter(
      ({ parentProjectId, status: state }) =>
        parentProjectId === projectId && state === "active",
    );
  const openParentId = openProject?.parentProjectId;

  useEffect(() => {
    setStatus(null);
    void onDecisionsChanged();
  }, [openProjectId, projectCatalogue?.selectedProjectId]);

  async function mutate(
    failed: string,
    change: (request: {
      expectedRevision: number;
      idempotencyKey: string;
    }) => Promise<unknown>,
  ): Promise<boolean> {
    if (!projectCatalogue || !window.teyrin?.project) return false;
    setStatus(null);
    try {
      await change({
        expectedRevision: projectCatalogue.revision,
        idempotencyKey: `project_${crypto.randomUUID()}`,
      });
      onProjectsChanged(await window.teyrin.project.getCatalogue());
      return true;
    } catch (error) {
      const message = errorMessage(error, failed);
      if (!/cancelled/iu.test(message)) setStatus(message);
      return false;
    }
  }

  /** Said beside a project's name, so it's never forgotten. */
  function sharingOf(projectId: string): string | undefined {
    const share = shares.find((item) => item.projectId === projectId);
    if (!share?.invites.some(({ active }) => active)) return undefined;
    if (share.unreadMessages > 0) return count(share.unreadMessages, "message");
    return share.paused ? "Sharing paused" : "Shared";
  }

  function togglePin(projectId: string) {
    setPinnedIds((current) => {
      const next = current.includes(projectId)
        ? current.filter((id) => id !== projectId)
        : [...current, projectId];
      savePinnedProjectIds(next);
      return next;
    });
  }

  const rename = (projectId: string, name: string) =>
    mutate("The project could not be renamed.", (request) =>
      window.teyrin!.project.rename({ ...request, name, projectId }),
    );

  const move = (projectId: string, parentProjectId: string | undefined) =>
    mutate("The project could not be moved.", (request) =>
      window.teyrin!.project.move!({
        ...request,
        projectId,
        ...(parentProjectId ? { parentProjectId } : {}),
      }),
    );

  /** Back to where the open project is listed. */
  function leaveProject() {
    if (openParentId) void onOpenProject(openParentId);
    else onCloseProject();
  }

  async function archive(projectId: string) {
    if (insideOf(projectId).length > 0) {
      setStatus("Archive or move the projects inside this one first.");
      return;
    }
    const done = await mutate(
      "The project could not be archived.",
      async (request) => {
        if (projectCatalogue?.selectedProjectId !== projectId) {
          await window.teyrin!.project.archive({ ...request, projectId });
          return;
        }
        // The open project has to be left before it can be put away.
        await window.teyrin!.project.selectRoot(request);
        const { revision } = await window.teyrin!.project.getCatalogue();
        await window.teyrin!.project.archive({
          expectedRevision: revision,
          idempotencyKey: `${request.idempotencyKey}_archive`,
          projectId,
        });
      },
    );
    if (done && openProjectId === projectId) leaveProject();
  }

  function latestFirst(left: ProjectSummary, right: ProjectSummary): number {
    const pin =
      Number(pinnedIds.includes(right.id)) -
      Number(pinnedIds.includes(left.id));
    if (pin !== 0) return pin;
    const when = (project: ProjectSummary) =>
      activity.get(project.id)?.latest || project.updatedAt || "";
    return when(right).localeCompare(when(left));
  }

  /** What can be done to a project, the same in a list and on its page. */
  function actions(project: ProjectSummary): readonly MenuItem[] {
    const hasInside = projects.some(
      ({ parentProjectId }) => parentProjectId === project.id,
    );
    const canGoInside = projects.some(
      ({ id, parentProjectId, status: state }) =>
        id !== project.id && !parentProjectId && state === "active",
    );
    return [
      {
        icon: "pin",
        label: pinnedIds.includes(project.id) ? "Unpin" : "Pin to the top",
        onSelect: () => togglePin(project.id),
      },
      ...(window.teyrin?.project.move &&
      (project.parentProjectId || (canGoInside && !hasInside))
        ? [
            {
              icon: "arrow" as const,
              label: project.parentProjectId
                ? "Move out or elsewhere"
                : "Move inside another project",
              onSelect: () => setMoving(project),
            },
          ]
        : []),
      ...(project.parentProjectId
        ? []
        : [
            {
              icon: "plus" as const,
              label: "New project inside this one",
              onSelect: () => setCreating(project.id),
            },
          ]),
      {
        icon: "share",
        label: "Share",
        onSelect: () => setShareTarget(project),
      },
      {
        icon: "folder",
        label: "Archive",
        onSelect: () => void archive(project.id),
      },
    ];
  }

  function card(project: ProjectSummary, sayWhere = false) {
    return (
      <ProjectCard
        activity={activity.get(project.id)}
        inside={insideOf(project.id).length}
        items={[
          {
            icon: "message",
            label: "New chat",
            onSelect: () => onNewChat(project.id),
          },
          ...actions(project),
        ]}
        key={project.id}
        onOpen={() => void onOpenProject(project.id)}
        onRename={(name) => rename(project.id, name)}
        parentName={
          sayWhere
            ? projects.find(({ id }) => id === project.parentProjectId)?.name
            : undefined
        }
        pinned={pinnedIds.includes(project.id)}
        project={project}
        sharing={sharingOf(project.id)}
      />
    );
  }

  const dialogs = (
    <>
      {creating !== null && projectCatalogue && (
        <NewProjectDialog
          catalogue={projectCatalogue}
          insideId={creating}
          onClose={() => setCreating(null)}
          onCreated={async (projectId) => {
            const next = await window.teyrin?.project.getCatalogue();
            if (next) onProjectsChanged(next);
            await onOpenProject(projectId);
          }}
        />
      )}
      {moving && (
        <MoveProjectDialog
          onClose={() => setMoving(null)}
          onMove={(parentId) => move(moving.id, parentId)}
          parents={projects.filter(
            ({ id, parentProjectId, status: state }) =>
              id !== moving.id && !parentProjectId && state === "active",
          )}
          project={moving}
        />
      )}
      {shareTarget && (
        <ShareProjectModal
          key={shareTarget.id}
          onClose={() => setShareTarget(null)}
          projectId={shareTarget.id}
          projectName={shareTarget.name}
        />
      )}
    </>
  );

  if (openProject) {
    return (
      <>
        <ProjectPage
          artifacts={
            madeHere?.projectId === openProject.id ? madeHere.items : []
          }
          conversations={conversations.filter(
            ({ projectId }) => projectId === openProject.id,
          )}
          customTitles={customTitles}
          decisions={decisions}
          files={files.filter(({ projectId }) => projectId === openProject.id)}
          key={openProject.id}
          actions={actions(openProject)}
          notice={status}
          onBack={leaveProject}
          onDecisionsChanged={onDecisionsChanged}
          onFilesChanged={onFilesChanged}
          {...(onManageSkills ? { onManageSkills } : {})}
          onNewChat={() => onNewChat(openProject.id)}
          {...(onOpenArtifact ? { onOpenArtifact } : {})}
          onOpenConversation={onOpenConversation}
          onOpenFolder={(id) => onOpenFolder(id, openProject.id)}
          onNewInside={() => setCreating(openProject.id)}
          onRename={(name) => rename(openProject.id, name)}
          parent={projects.find(({ id }) => id === openProject.parentProjectId)}
          onShare={() => setShareTarget(openProject)}
          project={openProject}
          sharing={sharingOf(openProject.id)}
          showAllChats={showAllChats}
        >
          {insideOf(openProject.id)
            .sort(latestFirst)
            .map((project) => card(project))}
        </ProjectPage>
        {dialogs}
      </>
    );
  }

  const query = search.trim().toLocaleLowerCase();
  // A project inside another one is found by opening that one, or by searching.
  const active = projects
    .filter(
      ({ name, parentProjectId, status: state }) =>
        state === "active" &&
        (query
          ? name.toLocaleLowerCase().includes(query)
          : !projects.some(
              ({ id, status: parentState }) =>
                id === parentProjectId && parentState === "active",
            )),
    )
    .sort(latestFirst);
  const archived = projects.filter(({ status: state }) => state === "archived");
  const total = projects.length - archived.length;

  return (
    <div className="page-scroll">
      <section
        aria-labelledby="route-heading"
        className="page-container projects-page"
      >
        <header className="page-header">
          <div className="page-header__text">
            <h1 id="route-heading">Projects</h1>
            <p>Chats, folders and instructions that belong together.</p>
          </div>
          {total > 0 && (
            <div className="page-header__actions">
              <button
                className="primary-button"
                onClick={() => setCreating("")}
                type="button"
              >
                <Icon name="plus" />
                <span>New project</span>
              </button>
            </div>
          )}
        </header>

        {status && (
          <p className="status-banner" role="status">
            {status}
          </p>
        )}
        {projectLoadFailed && (
          <div className="status-banner" role="status">
            Projects could not be loaded.{" "}
            <button
              className="text-button"
              onClick={onRetryProjectLoad}
              type="button"
            >
              Try again
            </button>
          </div>
        )}

        {projectCatalogue && total === 0 && !projectLoadFailed && (
          <section
            aria-labelledby="projects-empty-heading"
            className="page-empty"
          >
            <span aria-hidden="true" className="page-empty__icon">
              <Icon name="folder" />
            </span>
            <h2 id="projects-empty-heading">Make your first project</h2>
            <p>
              Give Teyrin a folder, some files or a few instructions once, and
              every chat in the project starts with them.
            </p>
            <button
              className="primary-button"
              onClick={() => setCreating("")}
              type="button"
            >
              <Icon name="plus" />
              <span>New project</span>
            </button>
          </section>
        )}

        {(total >= SEARCH_FROM ||
          projects.some(({ parentProjectId }) => parentProjectId)) && (
          <input
            aria-label="Search projects"
            className="search-field"
            data-testid="projects-search-input"
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search projects"
            type="search"
            value={search}
          />
        )}

        {query && total > 0 && active.length === 0 && (
          <p className="muted">No project matches “{search.trim()}”.</p>
        )}
        {active.length > 0 && (
          <ul aria-label="Your projects" className="project-grid">
            {active.map((project) => card(project, Boolean(query)))}
          </ul>
        )}

        <LooseFolders
          onOpenFolder={(id) => onOpenFolder(id, null)}
          onStatus={setStatus}
        />

        {archived.length > 0 && (
          <details
            className="more-options"
            onToggle={(event) => setShowArchived(event.currentTarget.open)}
            open={showArchived}
          >
            <summary>Archived ({archived.length})</summary>
            <ul className="rows">
              {archived.map((project) => (
                <li className="row" key={project.id}>
                  <span className="row__main">
                    <strong>{project.name}</strong>
                  </span>
                  <button
                    className="secondary-button"
                    onClick={() =>
                      void mutate(
                        "The project could not be brought back.",
                        (request) =>
                          window.teyrin!.project.restore({
                            ...request,
                            projectId: project.id,
                          }),
                      )
                    }
                    type="button"
                  >
                    Restore
                  </button>
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>

      {dialogs}
    </div>
  );
}
