import { randomUUID } from "node:crypto";

import type { CloudSyncProjectRecordV1 } from "./cloud-sync-runtime.js";
import type { FounderDesktopRuntime } from "./founder-runtime.js";
import type { DesktopWorkspaceRuntime } from "./workspace-runtime.js";

type ProjectListV1 = Pick<
  DesktopWorkspaceRuntime,
  | "archiveProject"
  | "createProject"
  | "moveProject"
  | "projectCatalogue"
  | "renameProject"
  | "restoreProject"
  | "selectProject"
  | "selectProjectRoot"
>;

type ProjectSettingsStoreV1 = Pick<
  FounderDesktopRuntime,
  "getProjectSettings" | "saveProjectSettings"
>;

const change = (expectedRevision: number) => ({
  expectedRevision,
  idempotencyKey: `cloud-sync-${randomUUID()}`,
});

/** Brings a project from another device into the list on this computer. */
export function applySyncedProject(
  workspace: ProjectListV1,
  settings: ProjectSettingsStoreV1 | undefined,
  record: CloudSyncProjectRecordV1,
): { readonly changed: boolean; readonly localProjectId: string } {
  const catalogue = workspace.projectCatalogue();
  const name = record.name.trim().toLowerCase();
  const existing =
    catalogue.projects.find((p) => p.id === record.id) ??
    catalogue.projects.find((p) => p.name.trim().toLowerCase() === name) ??
    catalogue.projects.find((p) => p.id === record.localProjectId);
  let localProjectId: string;
  let changed = false;
  if (existing) {
    localProjectId = existing.id;
    if (record.renamed && existing.id === record.localProjectId) {
      workspace.renameProject({
        ...change(catalogue.revision),
        name: record.name.slice(0, 80),
        projectId: existing.id,
      });
      changed = true;
    }
  } else {
    const created = workspace.createProject({
      ...change(catalogue.revision),
      name: record.name.slice(0, 80),
    });
    localProjectId = created.project.id;
    changed = true;
    // Making a project opens it, but the owner did not ask for this one.
    if (catalogue.selectedProjectId) {
      workspace.selectProject({
        ...change(created.catalogueRevision),
        projectId: catalogue.selectedProjectId,
      });
    } else {
      workspace.selectProjectRoot(change(created.catalogueRevision));
    }
  }
  if (settings) {
    const current = settings.getProjectSettings(localProjectId);
    const remoteNewer =
      !existing ||
      Date.parse(record.updatedAt) >
        Date.parse(current.updatedAt || "1970-01-01T00:00:00Z");
    const preferredModelId = record.preserveUnspecifiedPreferences
      ? current.preferredModelId
      : record.preferredModelId;
    const preferredRouteId = record.preserveUnspecifiedPreferences
      ? current.preferredRouteId
      : record.preferredRouteId;
    if (
      remoteNewer &&
      (record.instructions !== current.instructions ||
        preferredModelId !== current.preferredModelId ||
        preferredRouteId !== current.preferredRouteId)
    ) {
      settings.saveProjectSettings(localProjectId, {
        instructions: record.instructions,
        preferredModelId: preferredModelId ?? null,
        preferredRouteId: preferredRouteId ?? null,
      });
      changed = true;
    }
  }
  return { changed, localProjectId };
}

/** Where a project sits in the list on this computer. */
export interface ProjectPlaceV1 {
  readonly archived: boolean;
  readonly parentId: string | null;
}

/** Where another device says a project sits. What is left out is not known. */
export interface IncomingProjectPlaceV1 {
  readonly archived?: boolean;
  /**
   * The device keeps to moves made elsewhere. Older copies of Teyrin do not,
   * so a difference in what they send need not be a change anyone made.
   */
  readonly deliberate: boolean;
  readonly localProjectId: string;
  readonly parentId?: string | null;
}

/**
 * Moves, archives and brings back projects to match another computer. What the
 * two last agreed on tells which of them changed since. If both did, the change
 * that reached the cloud first stands.
 *
 * Returns the places that could not be taken up yet, such as archiving the
 * project that is open here. They are tried again at the next sync.
 */
export function arrangeSyncedProjects(
  workspace: ProjectListV1,
  incoming: readonly IncomingProjectPlaceV1[],
  agreed: Readonly<Record<string, ProjectPlaceV1>>,
): {
  readonly changed: boolean;
  readonly waiting: Readonly<Record<string, ProjectPlaceV1>>;
} {
  const wanted = new Map<string, ProjectPlaceV1>();
  const projects = workspace.projectCatalogue().projects;
  for (const item of incoming) {
    const project = projects.find(({ id }) => id === item.localProjectId);
    if (!project) continue;
    const here = placeOf(project);
    const before = agreed[project.id];
    // The first revision means nobody has renamed or moved it on this computer.
    const untouched = project.revision === 1;
    const takesPlace =
      item.parentId !== undefined &&
      (before
        ? item.deliberate && item.parentId !== before.parentId
        : item.deliberate || (untouched && item.parentId !== null));
    // With nothing agreed yet, a project in use is not put away unasked.
    const takesStatus =
      item.archived !== undefined &&
      (before
        ? item.deliberate && item.archived !== before.archived
        : item.archived
          ? untouched
          : item.deliberate);
    wanted.set(project.id, {
      archived: takesStatus ? item.archived! : here.archived,
      parentId: takesPlace ? item.parentId! : here.parentId,
    });
  }

  const find = (projectId: string) =>
    workspace.projectCatalogue().projects.find(({ id }) => id === projectId);
  let changed = false;
  /** One change can make room for another, so keep going while any succeeds. */
  const settle = (
    step: (projectId: string, place: ProjectPlaceV1) => boolean,
  ) => {
    for (let again = true; again;) {
      again = false;
      for (const [projectId, place] of wanted) {
        try {
          if (step(projectId, place)) again = changed = true;
        } catch {
          // Not possible yet, or not at all.
        }
      }
    }
  };
  const request = (projectId: string) => ({
    ...change(workspace.projectCatalogue().revision),
    projectId,
  });
  const move = (projectId: string, { parentId }: ProjectPlaceV1) => {
    const project = find(projectId);
    if (!project || (project.parentProjectId ?? null) === parentId) {
      return false;
    }
    workspace.moveProject({
      ...request(projectId),
      ...(parentId ? { parentProjectId: parentId } : {}),
    });
    return true;
  };
  const restore = (projectId: string, { archived }: ProjectPlaceV1) => {
    if (archived || find(projectId)?.status !== "archived") return false;
    workspace.restoreProject(request(projectId));
    return true;
  };
  settle((id, place) => move(id, place) || restore(id, place));
  settle((projectId, { archived }) => {
    if (!archived || find(projectId)?.status !== "active") return false;
    workspace.archiveProject(request(projectId));
    return true;
  });

  const waiting: Record<string, ProjectPlaceV1> = {};
  for (const [projectId, place] of wanted) {
    const project = find(projectId);
    if (!project) continue;
    const here = placeOf(project);
    if (here.archived !== place.archived || here.parentId !== place.parentId) {
      waiting[projectId] = place;
    }
  }
  return { changed, waiting };
}

function placeOf(project: {
  readonly parentProjectId?: string;
  readonly status: string;
}): ProjectPlaceV1 {
  return {
    archived: project.status === "archived",
    parentId: project.parentProjectId ?? null,
  };
}
