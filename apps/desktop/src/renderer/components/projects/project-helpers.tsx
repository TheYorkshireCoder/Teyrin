export interface ProjectLinkedPathView {
  readonly addedAt: string;
  readonly id: string;
  readonly label: string;
  readonly path: string;
}

export interface ProjectSettingsPanelView {
  readonly instructions: string;
  readonly linkedFiles: readonly ProjectLinkedPathView[];
  readonly linkedFolders: readonly ProjectLinkedPathView[];
  readonly linkedMailAccountId?: string;
  readonly preferredModelId?: string;
  readonly preferredRouteId?: string;
  readonly projectId: string;
  readonly updatedAt: string;
}

export interface ProjectSettingsBridgeApi {
  readonly get: (projectId: string) => Promise<ProjectSettingsPanelView>;
  readonly pickFile: (
    projectId: string,
  ) => Promise<ProjectSettingsPanelView | null>;
  readonly pickFolder: (
    projectId: string,
  ) => Promise<ProjectSettingsPanelView | null>;
  readonly removeLink: (
    projectId: string,
    kind: "file" | "folder",
    linkId: string,
  ) => Promise<ProjectSettingsPanelView>;
  readonly save: (
    projectId: string,
    patch: {
      readonly instructions?: string;
      readonly linkedMailAccountId?: string | null;
      readonly preferredModelId?: string | null;
      readonly preferredRouteId?: string | null;
    },
  ) => Promise<ProjectSettingsPanelView>;
}

const PINNED_PROJECTS_STORAGE_KEY = "teyrin.projects.pinned.v1";

export type ProjectSummary = ProjectCatalogueView["projects"][number];

export function loadPinnedProjectIds(): readonly string[] {
  try {
    const raw = window.localStorage.getItem(PINNED_PROJECTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

export function savePinnedProjectIds(ids: readonly string[]): void {
  try {
    window.localStorage.setItem(
      PINNED_PROJECTS_STORAGE_KEY,
      JSON.stringify(ids),
    );
  } catch {
    // Ignore storage quota or private mode failures.
  }
}

/** "/Users/sam/Code/site" reads better as "~/Code/site". */
/** The same folder can be saved with or without a final slash. */
export function folderKey(path: string): string {
  const trimmed = path.trim();
  return trimmed === "/" ? trimmed : trimmed.replace(/[/\\]+$/u, "");
}

export function shortPath(path: string): string {
  return path.replace(/^(?:\/Users|\/home)\/[^/]+/u, "~");
}

/** Where a folder is, or where Teyrin's own copy of it came from. */
export function whereIs(workspace: CodeWorkspaceView): string {
  if (workspace.source.kind === "clone") {
    return workspace.source.url.replace(/^https:\/\/|\.git$/giu, "");
  }
  if (workspace.source.kind === "worktree") {
    return `Separate copy on ${workspace.source.branch}`;
  }
  return workspace.source.hostPath
    ? shortPath(workspace.source.hostPath)
    : workspace.source.label;
}

export function count(amount: number, one: string, many = `${one}s`): string {
  return `${amount} ${amount === 1 ? one : many}`;
}

/** A project's initial on its own colour, always the same for that project. */
export function ProjectTile({
  large = false,
  project,
}: {
  readonly large?: boolean;
  readonly project: { readonly id: string; readonly name: string };
}) {
  let hash = 0;
  for (const char of project.id) hash = (hash * 31 + char.charCodeAt(0)) % 997;
  return (
    <span
      aria-hidden="true"
      className={large ? "project-tile project-tile--large" : "project-tile"}
      data-tone={hash % 6}
    >
      {[...project.name.trim()][0]?.toLocaleUpperCase() ?? "?"}
    </span>
  );
}

export function getProjectSettingsBridge():
  ProjectSettingsBridgeApi | undefined {
  const bridge = window.teyrin as
    | (typeof window.teyrin & {
        readonly projectSettings?: ProjectSettingsBridgeApi;
      })
    | undefined;
  return bridge?.projectSettings;
}
