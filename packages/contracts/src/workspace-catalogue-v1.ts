import {
  assertExactKeys,
  assertIdentifier,
  assertNonEmptyString,
  assertPositiveInteger,
  assertSha256,
  assertTimestamp,
  isRecord,
} from "./v2.js";

export const WORKSPACE_CATALOGUE_V1_CONTRACT_VERSION = "2026-08-13" as const;

export interface PrincipalScopeV1 {
  readonly tenantId: string;
  readonly userId: string;
}

export type WorkspaceStatusV1 = "active" | "archived";

export interface WorkspaceRecordV1 {
  readonly createdAt: string;
  readonly id: string;
  readonly name: string;
  readonly owner: PrincipalScopeV1;
  readonly revision: number;
  readonly status: WorkspaceStatusV1;
  readonly updatedAt: string;
}

export interface WorkspaceSummaryV1 {
  readonly id: string;
  readonly name: string;
  readonly revision: number;
  readonly selected: boolean;
  readonly status: WorkspaceStatusV1;
  readonly updatedAt: string;
}

export interface ActiveWorkspaceSelectionV1 {
  readonly selectedAt: string;
  readonly workspaceEpoch: number;
  readonly workspaceId: string;
}

export interface WorkspaceCatalogueV1 {
  readonly activeSelection: ActiveWorkspaceSelectionV1;
  readonly contractVersion: typeof WORKSPACE_CATALOGUE_V1_CONTRACT_VERSION;
  readonly principal: PrincipalScopeV1;
  readonly revision: number;
  readonly workspaces: readonly WorkspaceRecordV1[];
}

export type WorkspaceEventTypeV1 =
  | "workspace.archived"
  | "workspace.created"
  | "workspace.migrated"
  | "workspace.renamed"
  | "workspace.restored"
  | "workspace.selected";

export interface WorkspaceEventV1 {
  readonly eventHash: string;
  readonly id: string;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly previousHash?: string;
  readonly principal: PrincipalScopeV1;
  readonly requestHash: string;
  readonly revision: number;
  readonly type: WorkspaceEventTypeV1;
  readonly workspaceId: string;
}

export interface WorkspaceMutationRequestV1 {
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly name?: string;
  readonly workspaceId?: string;
}

export interface WorkspaceMutationResultV1 {
  readonly catalogueRevision: number;
  readonly workspace: WorkspaceSummaryV1;
}

export function assertPrincipalScopeV1(
  value: unknown,
): asserts value is PrincipalScopeV1 {
  if (!isRecord(value)) throw new TypeError("Principal scope is required.");
  assertExactKeys(value, ["tenantId", "userId"], "Principal scope");
  assertIdentifier(value.tenantId, "Principal tenantId");
  assertIdentifier(value.userId, "Principal userId");
}

export function assertWorkspaceCatalogueV1(
  value: unknown,
): asserts value is WorkspaceCatalogueV1 {
  if (!isRecord(value)) throw new TypeError("Workspace catalogue is required.");
  assertExactKeys(
    value,
    [
      "activeSelection",
      "contractVersion",
      "principal",
      "revision",
      "workspaces",
    ],
    "Workspace catalogue",
  );
  if (value.contractVersion !== WORKSPACE_CATALOGUE_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported workspace-catalogue contract.");
  }
  assertPrincipalScopeV1(value.principal);
  assertPositiveInteger(value.revision, "Workspace catalogue revision");
  if (!Array.isArray(value.workspaces) || value.workspaces.length === 0) {
    throw new TypeError("Workspace catalogue requires an active workspace.");
  }
  const ids = new Set<string>();
  for (const workspace of value.workspaces) {
    assertWorkspaceRecordV1(workspace, value.principal);
    if (ids.has(workspace.id)) {
      throw new TypeError("Workspace catalogue identifiers must be unique.");
    }
    ids.add(workspace.id);
  }
  assertActiveSelectionV1(value.activeSelection);
  const activeSelection = value.activeSelection;
  const selected = value.workspaces.find(
    (workspace) => workspace.id === activeSelection.workspaceId,
  );
  if (!selected || selected.status !== "active") {
    throw new TypeError("Selected workspace must exist and be active.");
  }
}

export function assertWorkspaceMutationRequestV1(
  value: unknown,
): asserts value is WorkspaceMutationRequestV1 {
  if (!isRecord(value)) throw new TypeError("Workspace mutation is required.");
  assertExactKeys(
    value,
    ["expectedRevision", "idempotencyKey", "name", "workspaceId"],
    "Workspace mutation",
  );
  assertPositiveInteger(value.expectedRevision, "Workspace expected revision");
  assertIdentifier(value.idempotencyKey, "Workspace idempotencyKey");
  if (value.workspaceId !== undefined) {
    assertIdentifier(value.workspaceId, "Workspace id");
  }
  if (value.name !== undefined) assertWorkspaceName(value.name);
}

export function assertWorkspaceEventV1(
  value: unknown,
): asserts value is WorkspaceEventV1 {
  if (!isRecord(value)) throw new TypeError("Workspace event is required.");
  assertExactKeys(
    value,
    [
      "eventHash",
      "id",
      "idempotencyKey",
      "occurredAt",
      "previousHash",
      "principal",
      "requestHash",
      "revision",
      "type",
      "workspaceId",
    ],
    "Workspace event",
  );
  for (const key of ["id", "idempotencyKey", "workspaceId"] as const) {
    assertIdentifier(value[key], `Workspace event ${key}`);
  }
  assertPrincipalScopeV1(value.principal);
  assertTimestamp(value.occurredAt, "Workspace event occurredAt");
  assertPositiveInteger(value.revision, "Workspace event revision");
  assertSha256(value.eventHash, "Workspace event eventHash");
  assertSha256(value.requestHash, "Workspace event requestHash");
  if (value.previousHash !== undefined) {
    assertSha256(value.previousHash, "Workspace event previousHash");
  }
  if (
    ![
      "workspace.archived",
      "workspace.created",
      "workspace.migrated",
      "workspace.renamed",
      "workspace.restored",
      "workspace.selected",
    ].includes(String(value.type))
  ) {
    throw new TypeError("Workspace event type is unsupported.");
  }
}

export function assertWorkspaceName(value: unknown): asserts value is string {
  assertNonEmptyString(value, "Workspace name");
  if (typeof value !== "string" || value.trim().length > 80) {
    throw new TypeError("Workspace name exceeds the approved limit.");
  }
  if (/\p{C}/u.test(value)) {
    throw new TypeError("Workspace name contains unsupported characters.");
  }
}

function assertWorkspaceRecordV1(
  value: unknown,
  principal: PrincipalScopeV1,
): asserts value is WorkspaceRecordV1 {
  if (!isRecord(value)) throw new TypeError("Workspace record is required.");
  assertExactKeys(
    value,
    ["createdAt", "id", "name", "owner", "revision", "status", "updatedAt"],
    "Workspace record",
  );
  assertIdentifier(value.id, "Workspace record id");
  assertWorkspaceName(value.name);
  assertPrincipalScopeV1(value.owner);
  if (
    value.owner.tenantId !== principal.tenantId ||
    value.owner.userId !== principal.userId
  ) {
    throw new TypeError(
      "Workspace owner does not match the catalogue principal.",
    );
  }
  assertPositiveInteger(value.revision, "Workspace record revision");
  assertTimestamp(value.createdAt, "Workspace record createdAt");
  assertTimestamp(value.updatedAt, "Workspace record updatedAt");
  if (value.status !== "active" && value.status !== "archived") {
    throw new TypeError("Workspace record status is unsupported.");
  }
}

function assertActiveSelectionV1(
  value: unknown,
): asserts value is ActiveWorkspaceSelectionV1 {
  if (!isRecord(value)) throw new TypeError("Workspace selection is required.");
  assertExactKeys(
    value,
    ["selectedAt", "workspaceEpoch", "workspaceId"],
    "Workspace selection",
  );
  assertIdentifier(value.workspaceId, "Workspace selection id");
  assertTimestamp(value.selectedAt, "Workspace selection selectedAt");
  assertPositiveInteger(value.workspaceEpoch, "Workspace selection epoch");
}
