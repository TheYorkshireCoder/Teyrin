import {
  assertExactKeys,
  assertIdentifier,
  assertNonEmptyString,
  assertPositiveInteger,
  assertSha256,
  assertTimestamp,
  isRecord,
} from "./v2.js";

export const PROJECT_CATALOGUE_V1_CONTRACT_VERSION = "2026-08-14" as const;

export type ProjectStatusV1 = "active" | "archived";

export interface ProjectRecordV1 {
  readonly createdAt: string;
  readonly id: string;
  readonly name: string;
  readonly parentProjectId?: string;
  readonly revision: number;
  readonly status: ProjectStatusV1;
  readonly updatedAt: string;
  readonly workspaceId: string;
}

export interface ProjectSummaryV1 {
  readonly id: string;
  readonly name: string;
  readonly parentProjectId?: string;
  readonly revision: number;
  readonly selected: boolean;
  readonly status: ProjectStatusV1;
  readonly updatedAt: string;
}

export interface ProjectEventV1 {
  readonly eventHash: string;
  readonly id: string;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly previousHash?: string;
  readonly projectId: string;
  readonly requestHash: string;
  readonly revision: number;
  readonly type:
    | "project.archived"
    | "project.created"
    | "project.cleared"
    | "project.renamed"
    | "project.restored"
    | "project.selected";
  readonly workspaceId: string;
}

export interface ProjectCatalogueV1 {
  readonly contractVersion: typeof PROJECT_CATALOGUE_V1_CONTRACT_VERSION;
  readonly events: readonly ProjectEventV1[];
  readonly projects: readonly ProjectRecordV1[];
  readonly revision: number;
  readonly selectedProjectId?: string;
  readonly workspaceId: string;
}

export interface ProjectMutationRequestV1 {
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly name?: string;
  readonly parentProjectId?: string;
  readonly projectId?: string;
}

export interface ProjectMutationResultV1 {
  readonly catalogueRevision: number;
  readonly project: ProjectSummaryV1;
}

export interface SafeProjectCatalogueV1 {
  readonly projects: readonly ProjectSummaryV1[];
  readonly revision: number;
  readonly selectedProjectId?: string;
}

export function assertProjectCatalogueV1(
  value: unknown,
): asserts value is ProjectCatalogueV1 {
  if (!isRecord(value)) throw new TypeError("Project catalogue is required.");
  assertExactKeys(
    value,
    [
      "contractVersion",
      "events",
      "projects",
      "revision",
      "selectedProjectId",
      "workspaceId",
    ],
    "Project catalogue",
  );
  if (value.contractVersion !== PROJECT_CATALOGUE_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported project-catalogue contract.");
  }
  assertIdentifier(value.workspaceId, "Project catalogue workspaceId");
  assertPositiveInteger(value.revision, "Project catalogue revision");
  if (!Array.isArray(value.projects) || !Array.isArray(value.events)) {
    throw new TypeError("Project catalogue records and events are required.");
  }
  const ids = new Set<string>();
  for (const project of value.projects) {
    assertProjectRecordV1(project, value.workspaceId);
    if (ids.has(project.id))
      throw new TypeError("Project identifiers must be unique.");
    ids.add(project.id);
  }
  const projects = value.projects as readonly ProjectRecordV1[];
  const projectsById = new Map(
    projects.map((project) => [project.id, project]),
  );
  for (const project of projects) {
    if (project.parentProjectId === undefined) continue;
    const parent = projectsById.get(project.parentProjectId);
    if (
      !parent ||
      parent.parentProjectId !== undefined ||
      (parent.status === "archived" && project.status === "active")
    ) {
      throw new TypeError(
        "A subproject must belong to a top-level project in this workspace.",
      );
    }
  }
  for (const event of value.events) {
    assertProjectEventV1(event, value.workspaceId);
  }
  if (value.events.length > 0) {
    for (let index = 0; index < value.events.length; index += 1) {
      const event = value.events[index]!;
      const previous = value.events[index - 1];
      if (event.revision !== index + 2) {
        throw new TypeError("Project event revision chain is invalid.");
      }
      if (event.previousHash !== previous?.eventHash) {
        throw new TypeError("Project event hash chain is invalid.");
      }
    }
  }
  if (value.selectedProjectId !== undefined) {
    assertIdentifier(value.selectedProjectId, "Selected project id");
    const selected = value.projects.find(
      (project) => project.id === value.selectedProjectId,
    );
    if (!selected || selected.status !== "active") {
      throw new TypeError("Selected project must exist and be active.");
    }
  }
}

export function assertProjectMutationRequestV1(
  value: unknown,
): asserts value is ProjectMutationRequestV1 {
  if (!isRecord(value)) throw new TypeError("Project mutation is required.");
  assertExactKeys(
    value,
    [
      "expectedRevision",
      "idempotencyKey",
      "name",
      "parentProjectId",
      "projectId",
    ],
    "Project mutation",
  );
  assertPositiveInteger(value.expectedRevision, "Project expected revision");
  assertIdentifier(value.idempotencyKey, "Project idempotencyKey");
  if (value.projectId !== undefined)
    assertIdentifier(value.projectId, "Project id");
  if (value.parentProjectId !== undefined)
    assertIdentifier(value.parentProjectId, "Parent project id");
  if (value.name !== undefined) assertProjectName(value.name);
}

export function assertProjectName(value: unknown): asserts value is string {
  assertNonEmptyString(value, "Project name");
  if (typeof value !== "string" || value.trim().length > 80) {
    throw new TypeError("Project name exceeds the approved limit.");
  }
  if (/\p{C}/u.test(value)) {
    throw new TypeError("Project name contains unsupported characters.");
  }
}

function assertProjectRecordV1(value: unknown, workspaceId: string): void {
  if (!isRecord(value)) throw new TypeError("Project record is required.");
  assertExactKeys(
    value,
    [
      "createdAt",
      "id",
      "name",
      "parentProjectId",
      "revision",
      "status",
      "updatedAt",
      "workspaceId",
    ],
    "Project record",
  );
  assertIdentifier(value.id, "Project record id");
  if (value.parentProjectId !== undefined)
    assertIdentifier(value.parentProjectId, "Project record parent id");
  assertIdentifier(value.workspaceId, "Project record workspaceId");
  if (value.workspaceId !== workspaceId)
    throw new TypeError("Project record belongs to another workspace.");
  assertProjectName(value.name);
  assertPositiveInteger(value.revision, "Project record revision");
  assertTimestamp(value.createdAt, "Project record createdAt");
  assertTimestamp(value.updatedAt, "Project record updatedAt");
  if (value.status !== "active" && value.status !== "archived")
    throw new TypeError("Project status is unsupported.");
}

function assertProjectEventV1(value: unknown, workspaceId: string): void {
  if (!isRecord(value)) throw new TypeError("Project event is required.");
  assertExactKeys(
    value,
    [
      "eventHash",
      "id",
      "idempotencyKey",
      "occurredAt",
      "previousHash",
      "projectId",
      "requestHash",
      "revision",
      "type",
      "workspaceId",
    ],
    "Project event",
  );
  for (const key of [
    "id",
    "idempotencyKey",
    "projectId",
    "workspaceId",
  ] as const)
    assertIdentifier(value[key], `Project event ${key}`);
  if (value.workspaceId !== workspaceId)
    throw new TypeError("Project event belongs to another workspace.");
  assertTimestamp(value.occurredAt, "Project event occurredAt");
  assertPositiveInteger(value.revision, "Project event revision");
  assertSha256(value.eventHash, "Project event eventHash");
  assertSha256(value.requestHash, "Project event requestHash");
  if (value.previousHash !== undefined)
    assertSha256(value.previousHash, "Project event previousHash");
  if (
    ![
      "project.archived",
      "project.created",
      "project.cleared",
      "project.renamed",
      "project.restored",
      "project.selected",
    ].includes(String(value.type))
  ) {
    throw new TypeError("Project event type is unsupported.");
  }
}
