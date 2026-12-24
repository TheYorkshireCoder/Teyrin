export const WORK_PACKAGE_V1_SCHEMA_VERSION = "2026-12-01" as const;
export const DEFAULT_LOCAL_REPAIR_ATTEMPTS = 2 as const;
export const MAX_LOCAL_REPAIR_ATTEMPTS_HARD_LIMIT = 2 as const;
export const DEFAULT_CLOUD_ESCALATIONS = 1 as const;
export const MAX_CLOUD_ESCALATIONS_HARD_LIMIT = 2 as const;
export const DEFAULT_MAX_WALL_CLOCK_MS = 15 * 60_000;
export const DEFAULT_LOCAL_WORKER_MAX_WALL_CLOCK_MS = 45 * 60_000;
export const DEFAULT_TRUSTED_VERIFIER_ID =
  "teyrin-trusted-verifier-v1" as const;
export const WRITE_AHEAD_STORE_VERSION = 1 as const;
export const GOAL_RUN_STATE_V1_SCHEMA_VERSION = 1 as const;
export const DEFAULT_GOAL_MAX_CONSECUTIVE_FAILURES = 3 as const;
export const DEFAULT_GOAL_SESSION_TIMEOUT_MS = 45 * 60_000;

export const USD_SCALE = 1_000_000;

export const WORK_PACKAGE_CLASSIFICATIONS = [
  "public",
  "internal",
  "confidential",
  "restricted",
] as const;

export type WorkPackageClassificationV1 =
  (typeof WORK_PACKAGE_CLASSIFICATIONS)[number];

export const WORK_PACKAGE_MERGE_POLICIES = [
  "owner_approval_required",
  "scoped_grant",
] as const;

export type WorkPackageMergePolicyV1 =
  (typeof WORK_PACKAGE_MERGE_POLICIES)[number];

export const WORK_PACKAGE_HANDOFF_STATUSES = [
  "draft",
  "architecting",
  "implementing",
  "verifying",
  "repairing",
  "escalating",
  "awaiting_merge_approval",
  "merging",
  "completed",
  "needs_verification",
  "needs_reconciliation",
  "failed",
  "cancelled",
] as const;

export type WorkPackageHandoffStatusV1 =
  (typeof WORK_PACKAGE_HANDOFF_STATUSES)[number];

export const ORCHESTRATOR_STAGES = [
  "draft",
  "architect",
  "worktree",
  "local_worker",
  "verifier",
  "local_repair",
  "cloud_escalation",
  "merge_approval",
  "merge",
  "completed",
  "needs_verification",
  "needs_reconciliation",
  "failed",
  "cancelled",
] as const;

export type OrchestratorStageV1 = (typeof ORCHESTRATOR_STAGES)[number];

export type OrchestratorAttemptStageV1 =
  | "architect"
  | "local_worker"
  | "local_repair"
  | "cloud_escalation"
  | "verifier"
  | "merge";

export type OrchestratorAttemptStatusV1 =
  | "succeeded"
  | "failed"
  | "boundary_violation"
  | "budget_exceeded"
  | "needs_reconciliation"
  | "declined"
  | "cancelled";

export const VALID_CLASSIFICATIONS = new Set<string>(
  WORK_PACKAGE_CLASSIFICATIONS,
);
export const VALID_MERGE_POLICIES = new Set<string>(
  WORK_PACKAGE_MERGE_POLICIES,
);
export const VALID_HANDOFF_STATUSES = new Set<string>(
  WORK_PACKAGE_HANDOFF_STATUSES,
);
export const VALID_STAGES = new Set<string>(ORCHESTRATOR_STAGES);
export const VALID_ATTEMPT_STAGES = new Set<string>([
  "architect",
  "local_worker",
  "local_repair",
  "cloud_escalation",
  "verifier",
  "merge",
]);
export const VALID_ATTEMPT_STATUSES = new Set<string>([
  "succeeded",
  "failed",
  "boundary_violation",
  "budget_exceeded",
  "needs_reconciliation",
  "declined",
  "cancelled",
]);

export interface OrchestratorRouteRefV1 {
  readonly providerId: string;
  readonly modelId: string;
  readonly routeId?: string;
  readonly label?: string;
  readonly engineId?: string;
  readonly reasoningEffort?: string;
}

export interface OrchestratorVerificationCheckV1 {
  readonly command: string;
  readonly passed: boolean;
  readonly exitCode?: number;
  readonly durationMs?: number;
  readonly outputPreview?: string;
  readonly errorMessage?: string;
}

export interface OrchestratorAttemptRecordV1 {
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly stage: OrchestratorAttemptStageV1;
  readonly status: OrchestratorAttemptStatusV1;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly latencyMs: number;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly costUsd?: number;
  readonly changedFiles?: readonly string[];
  readonly verifiedPassed?: boolean;
  readonly summary?: string;
  readonly failureDiagnostics?: string;
  readonly intentId?: string;
}

export interface WorkPackageIdentityV1 {
  readonly workPackageId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly createdAt: string;
  readonly schemaVersion: typeof WORK_PACKAGE_V1_SCHEMA_VERSION;
}

export interface WorkPackageIntentV1 {
  readonly goal: string;
  /** Original owner request when goal describes only one step. */
  readonly ownerGoal?: string;
  readonly summary: string;
  readonly acceptanceCriteria: readonly string[];
  readonly nonGoals?: readonly string[];
  readonly targetFiles?: readonly string[];
  /**
   * Files the verified change must touch before merge approval. Unlike
   * `targetFiles` (a planning hint), a missing required file blocks the merge.
   */
  readonly requiredFiles?: readonly string[];
}

export interface WorkPackageContextV1 {
  readonly projectId?: string;
  readonly workspaceId: string;
  readonly baseBranch: string;
  readonly baseHeadSha: string;
  readonly worktreeBranch: string;
  readonly worktreePath: string;
  readonly classification: WorkPackageClassificationV1;
  readonly relevantFiles: readonly string[];
}

export interface WorkPackageAuthorityV1 {
  readonly allowedTools: readonly string[];
  readonly workerWritablePaths: readonly string[];
  readonly verifierProtectedPaths: readonly string[];
  readonly approvalGrantIds?: readonly string[];
  readonly mergePolicy: WorkPackageMergePolicyV1;
}

export interface WorkPackageExecutionV1 {
  readonly maxLocalRepairAttempts: number;
  readonly allowCloudEscalation: boolean;
  readonly maxCloudEscalations: number;
  readonly maxSpendUsd: number;
  readonly reservedSpendUsd: number;
  readonly spentUsd: number;
  readonly maxWallClockMs: number;
  readonly runUntilComplete?: boolean;
  readonly architectRoute?: OrchestratorRouteRefV1;
  readonly localWorkerRoute?: OrchestratorRouteRefV1;
  readonly cloudEscalationRoute?: OrchestratorRouteRefV1;
  readonly localFallbackRoute?: OrchestratorRouteRefV1;
}

export interface WorkPackageVerificationV1 {
  readonly commands: readonly string[];
  readonly requireDiff: boolean;
  readonly trustedVerifierId: string;
  readonly checks: readonly OrchestratorVerificationCheckV1[];
}

export interface WorkPackageHandoffV1 {
  readonly status: WorkPackageHandoffStatusV1;
  readonly currentStage: OrchestratorStageV1;
  readonly attempts: readonly OrchestratorAttemptRecordV1[];
  readonly finalDiffSummary?: string;
  readonly verificationSummary?: string;
  readonly escalationReason?: string;
  readonly mergeCommitSha?: string;
  readonly updatedAt: string;
}

export interface WorkPackageV1 {
  readonly identity: WorkPackageIdentityV1;
  readonly intent: WorkPackageIntentV1;
  readonly context: WorkPackageContextV1;
  readonly authority: WorkPackageAuthorityV1;
  readonly execution: WorkPackageExecutionV1;
  readonly verification: WorkPackageVerificationV1;
  readonly handoff: WorkPackageHandoffV1;
}

export interface CreateWorkPackageV1Input {
  readonly identity: {
    readonly workPackageId?: string;
    readonly taskId: string;
    readonly runId: string;
    readonly createdAt?: string;
  };
  readonly intent: {
    readonly goal: string;
    /** Original owner request when goal describes only one step. */
    readonly ownerGoal?: string;
    readonly summary?: string;
    readonly acceptanceCriteria?: readonly string[];
    readonly nonGoals?: readonly string[];
    readonly targetFiles?: readonly string[];
    readonly requiredFiles?: readonly string[];
  };
  readonly context: {
    readonly projectId?: string;
    readonly workspaceId: string;
    readonly baseBranch: string;
    readonly baseHeadSha?: string;
    readonly worktreeBranch?: string;
    readonly worktreePath?: string;
    readonly classification?: WorkPackageClassificationV1;
    readonly relevantFiles?: readonly string[];
  };
  readonly authority?: {
    readonly allowedTools?: readonly string[];
    readonly workerWritablePaths?: readonly string[];
    readonly verifierProtectedPaths?: readonly string[];
    readonly approvalGrantIds?: readonly string[];
    readonly mergePolicy?: WorkPackageMergePolicyV1;
  };
  readonly execution?: {
    readonly maxLocalRepairAttempts?: number;
    readonly allowCloudEscalation?: boolean;
    readonly maxCloudEscalations?: number;
    readonly maxSpendUsd?: number;
    readonly reservedSpendUsd?: number;
    readonly spentUsd?: number;
    readonly maxWallClockMs?: number;
    readonly runUntilComplete?: boolean;
    readonly architectRoute?: OrchestratorRouteRefV1;
    readonly localWorkerRoute?: OrchestratorRouteRefV1;
    readonly cloudEscalationRoute?: OrchestratorRouteRefV1;
    readonly localFallbackRoute?: OrchestratorRouteRefV1;
  };
  readonly verification?: {
    readonly commands?: readonly string[];
    readonly requireDiff?: boolean;
    readonly trustedVerifierId?: string;
    readonly checks?: readonly OrchestratorVerificationCheckV1[];
  };
  readonly handoff?: {
    readonly status?: WorkPackageHandoffStatusV1;
    readonly currentStage?: OrchestratorStageV1;
    readonly attempts?: readonly OrchestratorAttemptRecordV1[];
    readonly finalDiffSummary?: string;
    readonly verificationSummary?: string;
    readonly escalationReason?: string;
    readonly mergeCommitSha?: string;
    readonly updatedAt?: string;
  };
}

export interface ModelRequestSpendReservationV1 {
  readonly intentId: string;
  readonly reservedUsd: number;
}

/**
 * Enforces a reservation before every individual model request within one
 * orchestrator stage. A worker stage can make several internal turns, retries
 * and fallback requests; this guard makes each one reserve first and settle
 * afterwards instead of relying on one estimate for the whole stage.
 */
export interface ModelRequestSpendGuardV1 {
  readonly stageLimitUsd: number;
  readonly maxInFlightReservationUsd?: number;
  readonly spentUsd: number;
  readonly reservedUsd: number;
  readonly remainingSpendUsd: number;
  /** Number of individual model requests that reserved through this guard. */
  readonly requestCount: number;
  reserve(input: {
    readonly label: string;
    readonly providerId?: string;
    readonly estimatedSpendUsd?: number | null;
    readonly knownFree?: boolean;
  }): ModelRequestSpendReservationV1;
  /** Requests additional stage budget headroom from the parent campaign ledger. */
  tryExpandStageBudget?(additionalUsd: number): number;
  /** `undefined` actual spend is charged at the reservation, never refunded. */
  settle(intentId: string, actualSpendUsd?: number): void;
  release(intentId: string): void;
}

export type WriteAheadIntentStatusV1 =
  "pending" | "committed" | "failed" | "needs_reconciliation";

export type WriteAheadIntentStageV1 =
  | "architect"
  | "local_worker"
  | "local_repair"
  | "cloud_escalation"
  | "merge"
  | "external_write";

export interface WriteAheadIntentV1 {
  readonly intentId: string;
  readonly idempotencyKey: string;
  readonly workPackageId: string;
  readonly stage: WriteAheadIntentStageV1;
  readonly attemptNumber: number;
  readonly payloadHash: string;
  readonly estimatedSpendUsd: number;
  readonly actualSpendUsd?: number;
  readonly status: WriteAheadIntentStatusV1;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly note?: string;
}

export interface WriteAheadStoreStateV1 {
  readonly version: typeof WRITE_AHEAD_STORE_VERSION;
  readonly intents: readonly WriteAheadIntentV1[];
  readonly updatedAt?: string;
}

export interface WriteAheadPersistenceAdapterV1 {
  load():
    | WriteAheadStoreStateV1
    | undefined
    | Promise<WriteAheadStoreStateV1 | undefined>;
  save(state: WriteAheadStoreStateV1): void | Promise<void>;
}

export interface RecordWriteAheadIntentInputV1 {
  readonly intentId?: string;
  readonly idempotencyKey: string;
  readonly workPackageId: string;
  readonly stage: WriteAheadIntentStageV1;
  readonly attemptNumber: number;
  readonly payloadHash: string;
  readonly estimatedSpendUsd: number;
  readonly note?: string;
}

export interface RecordWriteAheadIntentResultV1 {
  readonly intent: WriteAheadIntentV1;
  readonly created: boolean;
}

export interface WriteAheadReconciliationResolutionV1 {
  readonly status: "committed" | "failed";
  readonly note: string;
  readonly actualSpendUsd?: number;
}

export interface BudgetLedgerSnapshotV1 {
  readonly maxSpendUsd: number;
  readonly maxInFlightReservationUsd?: number;
  readonly spentUsd: number;
  readonly reservedSpendUsd: number;
  readonly remainingSpendUsd: number;
  readonly activeReservations: Readonly<Record<string, number>>;
}

export type BudgetReservationResultV1 =
  | {
      readonly ok: true;
      readonly intentId: string;
      readonly reservedUsd: number;
      readonly maxSpendUsd: number;
      readonly spentUsd: number;
      readonly reservedSpendUsd: number;
      readonly remainingSpendUsd: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly intentId: string;
      readonly requestedUsd: number;
      readonly maxSpendUsd: number;
      readonly spentUsd: number;
      readonly reservedSpendUsd: number;
      readonly remainingSpendUsd: number;
    };

export interface BudgetSettlementResultV1 {
  readonly intentId: string;
  readonly reservedUsd: number;
  readonly actualSpendUsd: number;
  readonly refundedUsd: number;
  readonly maxSpendUsd: number;
  readonly spentUsd: number;
  readonly reservedSpendUsd: number;
  readonly remainingSpendUsd: number;
}

export interface BudgetReleaseResultV1 {
  readonly released: boolean;
  readonly intentId: string;
  readonly releasedUsd: number;
  readonly maxSpendUsd: number;
  readonly spentUsd: number;
  readonly reservedSpendUsd: number;
  readonly remainingSpendUsd: number;
}

export type WorkerBoundaryViolationReasonV1 =
  "verifier_protected" | "outside_writable_scope" | "path_traversal";

export interface WorkerBoundaryViolationV1 {
  readonly filePath: string;
  readonly reason: WorkerBoundaryViolationReasonV1;
  readonly matchedRule?: string;
}

export interface WorkerBoundaryCheckResultV1 {
  readonly ok: boolean;
  readonly violations: readonly WorkerBoundaryViolationV1[];
}

export interface ArchitectRunInputV1 {
  readonly workPackage: WorkPackageV1;
  readonly intentId: string;
  readonly idempotencyKey: string;
  readonly spendGuard?: ModelRequestSpendGuardV1;
}

export interface ArchitectRunResultV1 {
  readonly intent?: Partial<WorkPackageIntentV1>;
  readonly targetFiles?: readonly string[];
  readonly requiredFiles?: readonly string[];
  readonly relevantFiles?: readonly string[];
  readonly verifierProtectedPaths?: readonly string[];
  readonly workerWritablePaths?: readonly string[];
  readonly verificationCommands?: readonly string[];
  readonly summary?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly actualSpendUsd?: number;
  readonly latencyMs?: number;
}

export interface WorktreePrepareResultV1 {
  readonly baseBranch: string;
  readonly baseHeadSha: string;
  readonly worktreeBranch: string;
  readonly worktreePath: string;
}

export interface WorkerHandoffNoteRefV1 {
  readonly fromStepId: string;
  readonly kind: "contract" | "finding" | "warning" | "artifact";
  readonly summary: string;
  readonly files?: readonly string[];
  readonly createdAt: string;
}

export interface WorkerAttemptContextV1 {
  readonly reportProgress?: (note?: string) => void;
  readonly dependencyContext?: string;
  readonly handoffNotes?: readonly WorkerHandoffNoteRefV1[];
  readonly attemptNumber: number;
  readonly stage: "local_worker" | "local_repair" | "cloud_escalation";
  readonly localRepairCount: number;
  readonly cloudEscalationCount: number;
  readonly failureDiagnostics?: string;
  readonly previousChecks?: readonly OrchestratorVerificationCheckV1[];
  readonly escalationReason?: string;
  readonly intentId?: string;
  readonly idempotencyKey?: string;
  readonly spendGuard?: ModelRequestSpendGuardV1;
}

export interface WorkerRunResultV1 {
  readonly changedFiles: readonly string[];
  readonly diffSummary?: string;
  readonly summary?: string;
  readonly providerId: string;
  readonly modelId: string;
  /** Execution engine that produced the verified work, when not native. */
  readonly engineId?: string;
  readonly actualSpendUsd?: number;
  readonly latencyMs?: number;
  readonly modelLoadLatencyMs?: number;
  readonly repairAttempts?: number;
  readonly scopeViolations?: number;
  readonly toolCalls?: number;
  readonly toolFailures?: number;
  readonly taskKind?: string;
  readonly handoffNotes?: readonly WorkerHandoffNoteRefV1[];
}

export interface VerifierAttemptInfoV1 {
  readonly attemptNumber: number;
  readonly stage: "local_worker" | "local_repair" | "cloud_escalation";
  readonly changedFiles: readonly string[];
  readonly providerId: string;
  readonly modelId: string;
  readonly diffSummary?: string;
  readonly summary?: string;
  readonly spendGuard?: ModelRequestSpendGuardV1;
}

export interface VerifierRunResultV1 {
  readonly passed: boolean;
  readonly checks: readonly OrchestratorVerificationCheckV1[];
  readonly diffPresent: boolean;
  readonly summary: string;
  readonly failureDiagnostics?: string;
  readonly durationMs?: number;
  /** Metered spend attributable to the verifier or its model review. */
  readonly actualSpendUsd?: number;
}

/** Context supplied to a pre-dispatch local worker/repair spend estimate. */
export interface LocalWorkerSpendEstimateContextV1 {
  readonly stage: "local_worker" | "local_repair";
  readonly attemptNumber: number;
  readonly localRepairCount: number;
}

export interface MergeApprovalDecisionV1 {
  readonly approved: boolean;
  readonly approvalGrantId?: string;
  readonly reason?: string;
}

export interface MergeExecuteResultV1 {
  readonly mergeCommitSha: string;
  readonly summary?: string;
}

export interface OrchestratorVerifiedOutcomeV1 {
  readonly workPackageId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly providerId: string;
  readonly modelId: string;
  /** Execution engine that produced the verified work, when not native. */
  readonly engineId?: string;
  readonly taskKind: string;
  readonly stage: "local_worker" | "local_repair" | "cloud_escalation";
  readonly attemptNumber: number;
  readonly verifiedPassed: boolean;
  readonly costUsd: number;
  readonly latencyMs: number;
  readonly modelLoadLatencyMs?: number;
  readonly repairAttempts?: number;
  readonly scopeViolations?: number;
  readonly toolCalls?: number;
  readonly toolFailures?: number;
  readonly verificationSummary: string;
}

export interface OrchestratorStageChangeSnapshotV1 {
  readonly workPackage: WorkPackageV1;
  readonly previousStage?: OrchestratorStageV1;
  readonly currentStage: OrchestratorStageV1;
  readonly status: WorkPackageHandoffStatusV1;
  readonly budget: BudgetLedgerSnapshotV1;
  readonly timestamp: string;
  readonly note?: string;
}

export interface HybridOrchestratorRunOptionsV1 {
  readonly signal?: AbortSignal;
  readonly estimatedArchitectSpendUsd?: number | null;
  readonly estimatedLocalWorkerSpendUsd?: number | null;
  readonly estimatedVerifierSpendUsd?: number | null;
  readonly estimatedCloudEscalationSpendUsd?: number | null;
  readonly allowUnknownPricedRoutes?: boolean;
  readonly allowUnknownPricedProviders?: readonly string[];
  readonly maxInFlightReservationUsd?: number;
  readonly unbounded?: boolean;
}

export interface HybridOrchestratorRunResultV1 {
  readonly workPackage: WorkPackageV1;
  readonly status: WorkPackageHandoffStatusV1;
  readonly verified: boolean;
  readonly merged: boolean;
  readonly budget: BudgetLedgerSnapshotV1;
  readonly lastVerification?: VerifierRunResultV1;
  readonly boundaryViolations?: readonly WorkerBoundaryViolationV1[];
  readonly pendingReconciliationIntentIds: readonly string[];
  readonly errorMessage?: string;
}

export const GOAL_RUN_STATUSES = [
  "planning",
  "running",
  "paused",
  "completed",
  "stalled",
  "budget_reached",
  "awaiting_merge_approval",
  "failed",
  "cancelled",
] as const;

export type GoalRunStatusV1 = (typeof GOAL_RUN_STATUSES)[number];

export const GOAL_STEP_STATUSES = [
  "pending",
  "running",
  "paused",
  "completed",
  "failed",
  "skipped",
  "cancelled",
] as const;

export type GoalStepStatusV1 = (typeof GOAL_STEP_STATUSES)[number];

export interface GoalStepV1 {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly status: GoalStepStatusV1;
  readonly attempts: number;
  readonly commitSha?: string;
  readonly verificationSummary?: string;
  readonly lastError?: string;
  readonly targetFiles?: readonly string[];
  readonly requiredFiles?: readonly string[];
  readonly acceptanceCriteria?: readonly string[];
  readonly verificationCommands?: readonly string[];
  /**
   * True when the step only inspects, audits or reports and must not change
   * files. Read-only steps complete on passing checks without a diff.
   */
  readonly readOnly?: boolean;
  /** IDs of steps that must complete before this one can start (Phase C). */
  readonly dependencies?: readonly string[];
}

export interface GoalRunStateV1 {
  readonly schemaVersion: typeof GOAL_RUN_STATE_V1_SCHEMA_VERSION;
  readonly goalRunId: string;
  readonly goal: string;
  readonly workspaceId: string;
  readonly baseBranch: string;
  readonly baseHeadSha: string;
  readonly worktreeBranch: string;
  readonly worktreePath: string;
  readonly runUntilComplete: true;
  readonly status: GoalRunStatusV1;
  readonly steps: readonly GoalStepV1[];
  readonly currentStepIndex: number;
  readonly elapsedMs: number;
  readonly spentUsd: number;
  readonly maxSpendUsd: number;
  readonly unlimitedBudget?: boolean;
  readonly consecutiveFailures: number;
  readonly maxConsecutiveFailures: number;
  readonly pausedReason?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly repoPath?: string;
  readonly projectId?: string;
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly classification?: WorkPackageClassificationV1;
  readonly verificationCommands?: readonly string[];
  readonly workerWritablePaths?: readonly string[];
  readonly verifierProtectedPaths?: readonly string[];
  readonly requiredFiles?: readonly string[];
  readonly allowCloudEscalation?: boolean;
  readonly maxLocalRepairAttempts?: number;
  readonly maxCloudEscalations?: number;
  readonly architectRoute?: OrchestratorRouteRefV1;
  readonly localWorkerRoute?: OrchestratorRouteRefV1;
  readonly cloudEscalationRoute?: OrchestratorRouteRefV1;
  readonly localFallbackRoute?: OrchestratorRouteRefV1;
  readonly lastError?: string;
  readonly finalVerification?: GoalFinalVerificationV1;
  readonly pendingCheckpoint?: GoalPendingCheckpointV1;
}

export interface GoalPendingCheckpointV1 {
  readonly stepId: string;
  readonly parentSha: string;
  readonly treeSha: string;
  readonly verificationSummary?: string;
}

export interface GoalFinalVerificationV1 {
  readonly passed: boolean;
  readonly summary: string;
  readonly commitSha?: string;
  readonly changedFiles?: readonly string[];
  readonly checks: readonly OrchestratorVerificationCheckV1[];
}

export interface GoalRunStoreStateV1 {
  readonly version: typeof GOAL_RUN_STATE_V1_SCHEMA_VERSION;
  readonly runs: readonly GoalRunStateV1[];
  readonly updatedAt?: string;
}

export interface GoalRunPersistenceAdapterV1 {
  load():
    GoalRunStoreStateV1 | undefined | Promise<GoalRunStoreStateV1 | undefined>;
  save(state: GoalRunStoreStateV1): void | Promise<void>;
}

export type OrchestrationWorkerRoleV1 =
  "implementation" | "research" | "repair" | "specialist";

export interface GoalStepPlanInputV1 {
  readonly workerRole?: OrchestrationWorkerRoleV1;
  readonly id?: string;
  readonly title: string;
  readonly description: string;
  /** IDs of steps that must complete before this one can start (Phase C). */
  readonly dependencies?: readonly string[];
  readonly targetFiles?: readonly string[];
  readonly requiredFiles?: readonly string[];
  readonly acceptanceCriteria?: readonly string[];
  readonly verificationCommands?: readonly string[];
  readonly readOnly?: boolean;
}

export interface GoalPlanInputV1 {
  readonly goalRunId: string;
  readonly goal: string;
  readonly workspaceId: string;
  readonly baseBranch: string;
  readonly worktreeBranch: string;
  readonly worktreePath: string;
  readonly requiredFiles?: readonly string[];
  readonly spendGuard?: ModelRequestSpendGuardV1;
}

export interface GoalPlanResultV1 {
  readonly steps: readonly GoalStepPlanInputV1[];
  readonly requiredFiles?: readonly string[];
  readonly actualSpendUsd?: number;
  readonly summary?: string;
}

export interface GoalCompletedStepSummaryV1 {
  readonly id: string;
  readonly title: string;
  readonly verificationSummary?: string;
  readonly commitSha?: string;
}

export interface GoalStepExecutionInputV1 {
  readonly state: GoalRunStateV1;
  readonly goalRunId: string;
  readonly goal: string;
  readonly completedSteps: readonly GoalCompletedStepSummaryV1[];
  readonly step: GoalStepV1;
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly workPackage: WorkPackageV1;
}

export interface GoalStepExecutionResultV1 {
  readonly passed: boolean;
  readonly spentUsd?: number;
  readonly budgetReached?: boolean;
  readonly setupRequired?: boolean;
  readonly verificationSummary?: string;
  readonly errorMessage?: string;
  readonly workPackage?: WorkPackageV1;
  readonly status?: WorkPackageHandoffStatusV1;
  readonly checks?: readonly OrchestratorVerificationCheckV1[];
  readonly changedFiles?: readonly string[];
  readonly cancelled?: boolean;
}

export interface GoalKeepAwakeHookV1 {
  acquire(goalRunId: string): void | Promise<void>;
  release(goalRunId: string): void | Promise<void>;
}

export interface GoalCampaignStartInputV1 {
  readonly goalRunId?: string;
  readonly goal: string;
  readonly workspaceId: string;
  readonly baseBranch: string;
  readonly maxSpendUsd?: number;
  readonly unlimitedBudget?: boolean;
  readonly maxConsecutiveFailures?: number;
  readonly estimatePlanSpendUsd?: number;
  readonly estimateStepSpendUsd?: number;
  readonly estimateFinalReviewSpendUsd?: number;
  readonly repoPath?: string;
  readonly projectId?: string;
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly classification?: WorkPackageClassificationV1;
  readonly verificationCommands?: readonly string[];
  readonly workerWritablePaths?: readonly string[];
  readonly verifierProtectedPaths?: readonly string[];
  readonly requiredFiles?: readonly string[];
  readonly allowCloudEscalation?: boolean;
  readonly maxLocalRepairAttempts?: number;
  readonly maxCloudEscalations?: number;
  readonly architectRoute?: OrchestratorRouteRefV1;
  readonly localWorkerRoute?: OrchestratorRouteRefV1;
  readonly cloudEscalationRoute?: OrchestratorRouteRefV1;
  readonly localFallbackRoute?: OrchestratorRouteRefV1;
  readonly signal?: AbortSignal;
}

export interface GoalCampaignResumeOptionsV1 {
  readonly estimateStepSpendUsd?: number;
  readonly estimateFinalReviewSpendUsd?: number;
  readonly maxSpendUsd?: number;
  readonly signal?: AbortSignal;
}
