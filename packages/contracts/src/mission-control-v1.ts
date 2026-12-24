import {
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertNonEmptyString,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

export const MISSION_CONTROL_V1_CONTRACT_VERSION = "2026-09-01" as const;

/**
 * Bounded, renderer-safe explanations for a failed Mission Control run.
 * Provider/task error identifiers are deliberately mapped to this closed
 * vocabulary before they cross the main-process boundary.
 */
export type MissionControlFailureCodeV1 =
  | "budget_exceeded"
  | "evidence_unavailable"
  | "permission_denied"
  | "provider_failed"
  | "recovery_failed"
  | "route_unavailable"
  | "timed_out"
  | "tool_failed"
  | "unknown_failure"
  | "unsupported"
  | "validation_failed";

export const MISSION_CONTROL_FAILURE_CODES_V1 = [
  "budget_exceeded",
  "evidence_unavailable",
  "permission_denied",
  "provider_failed",
  "recovery_failed",
  "route_unavailable",
  "timed_out",
  "tool_failed",
  "unknown_failure",
  "unsupported",
  "validation_failed",
] as const satisfies readonly MissionControlFailureCodeV1[];

export type RunInterventionKindV1 = "cancel" | "pause" | "resume" | "retry";

export interface RunInterventionIntentV1 {
  readonly contractVersion: typeof MISSION_CONTROL_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly idempotencyKey: string;
  readonly interventionId: string;
  readonly kind: RunInterventionKindV1;
  readonly reason?: string;
  readonly runId: string;
  readonly scope: CanonicalScopeV2;
}

export type MissionControlRunStatusV1 =
  | "awaiting_approval"
  | "cancelled"
  | "completed"
  | "created"
  | "failed"
  | "paused"
  | "queued"
  | "running";

export type MissionControlTaskTypeV1 =
  | "chat_assistant"
  | "connector_sync"
  | "development_agent"
  | "document_processing"
  | "repository_review"
  | "scheduled_job";

export interface MissionControlRunV1 {
  readonly completedAt?: string;
  readonly completedSteps?: number;
  readonly contractVersion: typeof MISSION_CONTROL_V1_CONTRACT_VERSION;
  readonly costUsdCents: number;
  readonly currentStepId?: string;
  /** Closed, renderer-safe reason for a failed run. */
  readonly failureCode?: MissionControlFailureCodeV1;
  readonly name: string;
  readonly parentRunId?: string;
  readonly pendingApprovalId?: string;
  readonly provider?: string;
  readonly runId: string;
  readonly scope: CanonicalScopeV2;
  readonly startedAt: string;
  readonly status: MissionControlRunStatusV1;
  readonly taskType: MissionControlTaskTypeV1;
  readonly tokensUsed: number;
  readonly totalSteps?: number;
  readonly updatedAt: string;
}

export interface TaskDependencyNodeV1 {
  readonly id: string;
  readonly kind: "artifact" | "connector" | "run" | "schedule" | "step";
  readonly label: string;
  readonly status: string;
}

export interface TaskDependencyEdgeV1 {
  readonly source: string;
  readonly target: string;
  readonly type: "approval" | "evidence" | "subtask" | "trigger";
}

export interface TaskDependencyGraphV1 {
  readonly contractVersion: typeof MISSION_CONTROL_V1_CONTRACT_VERSION;
  readonly edges: readonly TaskDependencyEdgeV1[];
  readonly nodes: readonly TaskDependencyNodeV1[];
}

export interface ProviderCostMetricV1 {
  readonly costCents: number;
  readonly tokens: number;
}

export interface CostRollupV1 {
  readonly byProvider: Record<string, ProviderCostMetricV1>;
  readonly byTaskFamily: Record<string, ProviderCostMetricV1>;
  readonly contractVersion: typeof MISSION_CONTROL_V1_CONTRACT_VERSION;
  readonly totalCostUsdCents: number;
  readonly totalTokensUsed: number;
  readonly workspaceId: string;
}

export function assertRunInterventionIntentV1(
  value: unknown,
): asserts value is RunInterventionIntentV1 {
  if (!isRecord(value)) {
    throw new TypeError("RunInterventionIntentV1 must be an object.");
  }
  const allowedKeys = [
    "contractVersion",
    "createdAt",
    "idempotencyKey",
    "interventionId",
    "kind",
    "reason",
    "runId",
    "scope",
  ];
  assertExactKeys(value, allowedKeys, "RunInterventionIntentV1");

  const candidate = value as unknown as RunInterventionIntentV1;
  if (candidate.contractVersion !== MISSION_CONTROL_V1_CONTRACT_VERSION) {
    throw new Error(
      `Invalid intervention contract version: expected ${MISSION_CONTROL_V1_CONTRACT_VERSION}`,
    );
  }
  assertIdentifier(candidate.interventionId, "interventionId");
  assertIdentifier(candidate.runId, "runId");
  assertNonEmptyString(candidate.idempotencyKey, "idempotencyKey");
  assertTimestamp(candidate.createdAt, "createdAt");
  assertCanonicalScopeV2(candidate.scope);

  if (
    candidate.kind !== "cancel" &&
    candidate.kind !== "pause" &&
    candidate.kind !== "resume" &&
    candidate.kind !== "retry"
  ) {
    throw new Error(`Invalid intervention kind: ${String(candidate.kind)}`);
  }

  if (candidate.reason !== undefined) {
    assertNonEmptyString(candidate.reason, "reason");
  }
}

export function assertMissionControlRunV1(
  value: unknown,
): asserts value is MissionControlRunV1 {
  if (!isRecord(value)) {
    throw new TypeError("MissionControlRunV1 must be an object.");
  }
  const allowedKeys = [
    "completedAt",
    "completedSteps",
    "contractVersion",
    "costUsdCents",
    "currentStepId",
    "failureCode",
    "name",
    "parentRunId",
    "pendingApprovalId",
    "provider",
    "runId",
    "scope",
    "startedAt",
    "status",
    "taskType",
    "tokensUsed",
    "totalSteps",
    "updatedAt",
  ];
  assertExactKeys(value, allowedKeys, "MissionControlRunV1");

  const candidate = value as unknown as MissionControlRunV1;
  if (candidate.contractVersion !== MISSION_CONTROL_V1_CONTRACT_VERSION) {
    throw new Error(
      `Invalid mission control run contract version: expected ${MISSION_CONTROL_V1_CONTRACT_VERSION}`,
    );
  }
  assertIdentifier(candidate.runId, "runId");
  assertNonEmptyString(candidate.name, "name");
  assertTimestamp(candidate.startedAt, "startedAt");
  assertTimestamp(candidate.updatedAt, "updatedAt");
  assertCanonicalScopeV2(candidate.scope);

  if (
    typeof candidate.costUsdCents !== "number" ||
    candidate.costUsdCents < 0
  ) {
    throw new Error("Invalid costUsdCents: expected non-negative number");
  }
  if (typeof candidate.tokensUsed !== "number" || candidate.tokensUsed < 0) {
    throw new Error("Invalid tokensUsed: expected non-negative number");
  }

  const validStatuses: readonly MissionControlRunStatusV1[] = [
    "awaiting_approval",
    "cancelled",
    "completed",
    "created",
    "failed",
    "paused",
    "queued",
    "running",
  ];
  if (!validStatuses.includes(candidate.status)) {
    throw new Error(
      `Invalid mission control run status: ${String(candidate.status)}`,
    );
  }

  const validTaskTypes: readonly MissionControlTaskTypeV1[] = [
    "chat_assistant",
    "connector_sync",
    "development_agent",
    "document_processing",
    "repository_review",
    "scheduled_job",
  ];
  if (!validTaskTypes.includes(candidate.taskType)) {
    throw new Error(`Invalid task type: ${String(candidate.taskType)}`);
  }

  if (candidate.completedAt !== undefined) {
    assertTimestamp(candidate.completedAt, "completedAt");
  }
  if (candidate.parentRunId !== undefined) {
    assertIdentifier(candidate.parentRunId, "parentRunId");
  }
  if (candidate.provider !== undefined) {
    assertNonEmptyString(candidate.provider, "provider");
  }
  if (candidate.pendingApprovalId !== undefined) {
    assertIdentifier(candidate.pendingApprovalId, "pendingApprovalId");
  }
  if (candidate.failureCode !== undefined) {
    if (candidate.status !== "failed") {
      throw new Error(
        "Mission Control failureCode is only valid for failed runs.",
      );
    }
    if (!MISSION_CONTROL_FAILURE_CODES_V1.includes(candidate.failureCode)) {
      throw new Error("Mission Control failureCode is not recognised.");
    }
  }
  if (candidate.status === "failed" && candidate.failureCode === undefined) {
    throw new Error("Failed Mission Control runs require a failureCode.");
  }
}

export function assertTaskDependencyGraphV1(
  value: unknown,
): asserts value is TaskDependencyGraphV1 {
  if (!isRecord(value)) {
    throw new TypeError("TaskDependencyGraphV1 must be an object.");
  }
  assertExactKeys(
    value,
    ["contractVersion", "edges", "nodes"],
    "TaskDependencyGraphV1",
  );
  const candidate = value as unknown as TaskDependencyGraphV1;
  if (candidate.contractVersion !== MISSION_CONTROL_V1_CONTRACT_VERSION) {
    throw new Error("Invalid dependency graph contract version");
  }
  if (!Array.isArray(candidate.nodes) || !Array.isArray(candidate.edges)) {
    throw new Error("Invalid dependency graph nodes/edges array");
  }
}

export function assertCostRollupV1(
  value: unknown,
): asserts value is CostRollupV1 {
  if (!isRecord(value)) {
    throw new TypeError("CostRollupV1 must be an object.");
  }
  assertExactKeys(
    value,
    [
      "byProvider",
      "byTaskFamily",
      "contractVersion",
      "totalCostUsdCents",
      "totalTokensUsed",
      "workspaceId",
    ],
    "CostRollupV1",
  );
  const candidate = value as unknown as CostRollupV1;
  if (candidate.contractVersion !== MISSION_CONTROL_V1_CONTRACT_VERSION) {
    throw new Error("Invalid cost rollup contract version");
  }
  assertIdentifier(candidate.workspaceId, "workspaceId");
  if (
    typeof candidate.totalCostUsdCents !== "number" ||
    candidate.totalCostUsdCents < 0
  ) {
    throw new Error("Invalid totalCostUsdCents");
  }
  if (
    typeof candidate.totalTokensUsed !== "number" ||
    candidate.totalTokensUsed < 0
  ) {
    throw new Error("Invalid totalTokensUsed");
  }
  if (!isRecord(candidate.byProvider) || !isRecord(candidate.byTaskFamily)) {
    throw new Error("Invalid byProvider/byTaskFamily objects");
  }
}
