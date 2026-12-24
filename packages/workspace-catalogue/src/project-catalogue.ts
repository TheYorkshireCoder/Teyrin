import { createHash, randomUUID } from "node:crypto";

import {
  PROJECT_CATALOGUE_V1_CONTRACT_VERSION,
  assertProjectCatalogueV1,
  assertProjectMutationRequestV1,
  assertProjectName,
  type ProjectCatalogueV1,
  type ProjectEventV1,
  type ProjectMutationRequestV1,
  type ProjectMutationResultV1,
  type ProjectRecordV1,
  type ProjectSummaryV1,
  type SafeProjectCatalogueV1,
} from "@teyrin/contracts";

const ROOT_PROJECT_ID = "workspace_root";

export interface ProjectCatalogueStateStore {
  load<T>(resource: string): T | undefined;
  save<T>(resource: string, payload: T): void;
}

export class ProjectCatalogueConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ProjectCatalogueConflictError";
  }
}

export class ProjectCatalogueRepository {
  readonly #resource: string;

  public constructor(
    private readonly state: ProjectCatalogueStateStore,
    readonly workspaceId: string,
  ) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(workspaceId)) {
      throw new TypeError("Project catalogue workspace is invalid.");
    }
    this.#resource = `projects_${workspaceId}`;
  }

  public getCatalogue(): ProjectCatalogueV1 {
    const existing = this.state.load<ProjectCatalogueV1>(this.#resource);
    if (existing) {
      assertProjectCatalogueV1(existing);
      if (existing.workspaceId !== this.workspaceId)
        throw new TypeError("Project catalogue belongs to another workspace.");
      return existing;
    }
    const catalogue: ProjectCatalogueV1 = {
      contractVersion: PROJECT_CATALOGUE_V1_CONTRACT_VERSION,
      events: [],
      projects: [],
      revision: 1,
      workspaceId: this.workspaceId,
    };
    this.state.save(this.#resource, catalogue);
    return catalogue;
  }

  public safeCatalogue(): SafeProjectCatalogueV1 {
    const catalogue = this.getCatalogue();
    return {
      projects: catalogue.projects.map((project) =>
        summary(catalogue, project),
      ),
      revision: catalogue.revision,
      ...(catalogue.selectedProjectId
        ? { selectedProjectId: catalogue.selectedProjectId }
        : {}),
    };
  }

  public create(request: ProjectMutationRequestV1): ProjectMutationResultV1 {
    assertProjectMutationRequestV1(request);
    if (request.name === undefined)
      throw new TypeError("Project name is required.");
    assertProjectName(request.name);
    const projectId = `project_${randomUUID().replaceAll("-", "")}`;
    return this.#mutate(
      request,
      "project.created",
      projectId,
      (catalogue, now) => {
        if (request.parentProjectId !== undefined) {
          const parent = catalogue.projects.find(
            ({ id }) => id === request.parentProjectId,
          );
          if (
            !parent ||
            parent.parentProjectId !== undefined ||
            parent.status !== "active"
          ) {
            throw new ProjectCatalogueConflictError(
              "Choose an active top-level parent project.",
            );
          }
        }
        const project: ProjectRecordV1 = {
          createdAt: now,
          id: projectId,
          name: request.name!.trim(),
          ...(request.parentProjectId
            ? { parentProjectId: request.parentProjectId }
            : {}),
          revision: 1,
          status: "active",
          updatedAt: now,
          workspaceId: this.workspaceId,
        };
        return {
          catalogue: {
            ...catalogue,
            projects: [...catalogue.projects, project],
            selectedProjectId: projectId,
          },
          project,
        };
      },
    );
  }

  public select(request: ProjectMutationRequestV1): ProjectMutationResultV1 {
    assertProjectMutationRequestV1(request);
    const project = this.#requireProject(request);
    if (project.status !== "active")
      throw new ProjectCatalogueConflictError(
        "Archived project cannot be selected.",
      );
    return this.#mutate(
      request,
      "project.selected",
      project.id,
      (catalogue) => ({
        catalogue: { ...catalogue, selectedProjectId: project.id },
        project,
      }),
    );
  }

  public selectRoot(request: ProjectMutationRequestV1): SafeProjectCatalogueV1 {
    assertProjectMutationRequestV1(request);
    if (request.projectId !== undefined || request.name !== undefined)
      throw new TypeError("Workspace-root selection cannot include a project.");
    this.#mutate(
      request,
      "project.cleared",
      ROOT_PROJECT_ID,
      (catalogue, now) => ({
        catalogue: { ...catalogue, selectedProjectId: undefined },
        project: {
          createdAt: now,
          id: ROOT_PROJECT_ID,
          name: "Workspace root",
          revision: 1,
          status: "active",
          updatedAt: now,
          workspaceId: this.workspaceId,
        },
      }),
    );
    return this.safeCatalogue();
  }

  public rename(request: ProjectMutationRequestV1): ProjectMutationResultV1 {
    assertProjectMutationRequestV1(request);
    if (request.name === undefined)
      throw new TypeError("Project name is required.");
    assertProjectName(request.name);
    const project = this.#requireProject(request);
    return this.#mutate(
      request,
      "project.renamed",
      project.id,
      (catalogue, now) => {
        const changed = {
          ...project,
          name: request.name!.trim(),
          revision: project.revision + 1,
          updatedAt: now,
        };
        return {
          catalogue: replaceProject(catalogue, changed),
          project: changed,
        };
      },
    );
  }

  /** Puts a project inside another one, or on its own without a parent. */
  public move(request: ProjectMutationRequestV1): ProjectMutationResultV1 {
    assertProjectMutationRequestV1(request);
    const project = this.#requireProject(request);
    const { projects } = this.getCatalogue();
    const parentId = request.parentProjectId;
    if (parentId !== undefined) {
      const parent = projects.find(({ id }) => id === parentId);
      if (
        !parent ||
        parent.id === project.id ||
        parent.parentProjectId !== undefined ||
        parent.status !== "active"
      ) {
        throw new ProjectCatalogueConflictError(
          "Choose an active top-level parent project.",
        );
      }
      if (projects.some((item) => item.parentProjectId === project.id)) {
        throw new ProjectCatalogueConflictError(
          "Move the projects inside this one out first.",
        );
      }
    }
    // Recorded as an edit of the project, like a rename. Copies of Teyrin from
    // before moving existed refuse a list holding a kind of event they do not
    // know, and the owner can go back to one.
    return this.#mutate(
      request,
      "project.renamed",
      project.id,
      (catalogue, now) => {
        const changed: {
          -readonly [K in keyof ProjectRecordV1]: ProjectRecordV1[K];
        } = {
          ...project,
          revision: project.revision + 1,
          updatedAt: now,
        };
        if (parentId === undefined) delete changed.parentProjectId;
        else changed.parentProjectId = parentId;
        return {
          catalogue: replaceProject(catalogue, changed),
          project: changed,
        };
      },
    );
  }

  public archive(request: ProjectMutationRequestV1): ProjectMutationResultV1 {
    assertProjectMutationRequestV1(request);
    const project = this.#requireProject(request);
    if (project.id === this.getCatalogue().selectedProjectId)
      throw new ProjectCatalogueConflictError(
        "Open the workspace root or another project first.",
      );
    if (project.status !== "active")
      throw new ProjectCatalogueConflictError("Project is already archived.");
    if (
      this.getCatalogue().projects.some(
        (item) =>
          item.parentProjectId === project.id && item.status === "active",
      )
    ) {
      throw new ProjectCatalogueConflictError(
        "Archive or move the projects inside this one first.",
      );
    }
    return this.#mutate(
      request,
      "project.archived",
      project.id,
      (catalogue, now) => {
        const changed = {
          ...project,
          revision: project.revision + 1,
          status: "archived" as const,
          updatedAt: now,
        };
        return {
          catalogue: replaceProject(catalogue, changed),
          project: changed,
        };
      },
    );
  }

  public restore(request: ProjectMutationRequestV1): ProjectMutationResultV1 {
    assertProjectMutationRequestV1(request);
    const project = this.#requireProject(request);
    if (project.status !== "archived")
      throw new ProjectCatalogueConflictError("Project is not archived.");
    if (
      project.parentProjectId &&
      this.getCatalogue().projects.find(
        ({ id }) => id === project.parentProjectId,
      )?.status !== "active"
    ) {
      throw new ProjectCatalogueConflictError(
        "Bring back the project it was inside first.",
      );
    }
    return this.#mutate(
      request,
      "project.restored",
      project.id,
      (catalogue, now) => {
        const changed = {
          ...project,
          revision: project.revision + 1,
          status: "active" as const,
          updatedAt: now,
        };
        return {
          catalogue: replaceProject(catalogue, changed),
          project: changed,
        };
      },
    );
  }

  #requireProject(request: ProjectMutationRequestV1): ProjectRecordV1 {
    if (!request.projectId) throw new TypeError("Project id is required.");
    const project = this.getCatalogue().projects.find(
      (candidate) => candidate.id === request.projectId,
    );
    if (!project)
      throw new ProjectCatalogueConflictError(
        "Project does not exist in this workspace.",
      );
    return project;
  }

  #mutate(
    request: ProjectMutationRequestV1,
    type: ProjectEventV1["type"],
    projectId: string,
    change: (
      catalogue: ProjectCatalogueV1,
      now: string,
    ) => { catalogue: ProjectCatalogueV1; project: ProjectRecordV1 },
  ): ProjectMutationResultV1 {
    const catalogue = this.getCatalogue();
    const requestHash = sha256(
      stableJson({ request, type, workspaceId: this.workspaceId }),
    );
    const replay = catalogue.events.find(
      (event) => event.idempotencyKey === request.idempotencyKey,
    );
    if (replay) {
      if (replay.requestHash !== requestHash)
        throw new ProjectCatalogueConflictError(
          "Project idempotency key was reused with a changed request.",
        );
      const project = catalogue.projects.find(
        (item) => item.id === replay.projectId,
      );
      if (!project)
        throw new ProjectCatalogueConflictError(
          "Project replay target is unavailable.",
        );
      return {
        catalogueRevision: catalogue.revision,
        project: summary(catalogue, project),
      };
    }
    if (catalogue.revision !== request.expectedRevision)
      throw new ProjectCatalogueConflictError(
        "Project catalogue revision changed.",
      );
    const now = new Date().toISOString();
    const changed = change(catalogue, now);
    const revision = catalogue.revision + 1;
    const previousHash = catalogue.events.at(-1)?.eventHash;
    const eventBase = {
      id: `project_event_${randomUUID().replaceAll("-", "")}`,
      idempotencyKey: request.idempotencyKey,
      occurredAt: now,
      ...(previousHash ? { previousHash } : {}),
      projectId,
      requestHash,
      revision,
      type,
      workspaceId: this.workspaceId,
    };
    const event: ProjectEventV1 = {
      ...eventBase,
      eventHash: sha256(stableJson(eventBase)),
    };
    const next: ProjectCatalogueV1 = {
      ...changed.catalogue,
      events: [...catalogue.events, event],
      revision,
    };
    assertProjectCatalogueV1(next);
    this.state.save(this.#resource, next);
    return {
      catalogueRevision: revision,
      project: summary(next, changed.project),
    };
  }
}

function replaceProject(
  catalogue: ProjectCatalogueV1,
  project: ProjectRecordV1,
): ProjectCatalogueV1 {
  return {
    ...catalogue,
    projects: catalogue.projects.map((item) =>
      item.id === project.id ? project : item,
    ),
  };
}

function summary(
  catalogue: ProjectCatalogueV1,
  project: ProjectRecordV1,
): ProjectSummaryV1 {
  return {
    id: project.id,
    name: project.name,
    ...(project.parentProjectId
      ? { parentProjectId: project.parentProjectId }
      : {}),
    revision: project.revision,
    selected: catalogue.selectedProjectId === project.id,
    status: project.status,
    updatedAt: project.updatedAt,
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function stableJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
    .join(",")}}`;
}
