import { randomUUID } from "node:crypto";
import {
  assertNonEmptyString,
  findMissingRequiredFiles,
  formatErrorMessage,
  mergeRequiredFiles,
  mergeUniqueStrings,
  validateRequiredFiles,
  WorkerBoundaryViolationError,
  checkWorkerBoundaryCompliance,
  WorkPackageValidationError,
  assertWorkerBoundaryCompliance,
  normalizeRequiredFilePath,
} from "./orchestrator/boundary.js";
import { BudgetReservationLedgerV1 } from "./orchestrator/budget-ledger.js";
import {
  GoalCampaignRunnerV1,
  isReadOnlyGoalStep,
  type GoalCampaignRunnerDependenciesV1,
} from "./orchestrator/goal-campaign.js";
import {
  GoalRunNotFoundError,
  GoalRunStoreV1,
  GoalRunValidationError,
  InMemoryGoalRunPersistenceV1,
  JsonFileGoalRunPersistenceV1,
} from "./orchestrator/goal-store.js";
import {
  createModelRequestSpendGuard,
  isLocalOrchestratorRoute,
  isUnknownPricedRouteAllowed,
  ModelRequestBudgetExceededError,
  resolvePreDispatchReservationUsd,
  UnknownModelPricingError,
} from "./orchestrator/spend-guard.js";
import {
  DEFAULT_CLOUD_ESCALATIONS,
  DEFAULT_GOAL_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_LOCAL_REPAIR_ATTEMPTS,
  DEFAULT_LOCAL_WORKER_MAX_WALL_CLOCK_MS,
  DEFAULT_MAX_WALL_CLOCK_MS,
  DEFAULT_TRUSTED_VERIFIER_ID,
  GOAL_RUN_STATE_V1_SCHEMA_VERSION,
  GOAL_RUN_STATUSES,
  GOAL_STEP_STATUSES,
  MAX_CLOUD_ESCALATIONS_HARD_LIMIT,
  MAX_LOCAL_REPAIR_ATTEMPTS_HARD_LIMIT,
  ORCHESTRATOR_STAGES,
  WORK_PACKAGE_CLASSIFICATIONS,
  WORK_PACKAGE_HANDOFF_STATUSES,
  WORK_PACKAGE_MERGE_POLICIES,
  WORK_PACKAGE_V1_SCHEMA_VERSION,
  WRITE_AHEAD_STORE_VERSION,
  type ArchitectRunInputV1,
  type ArchitectRunResultV1,
  type BudgetLedgerSnapshotV1,
  type BudgetReleaseResultV1,
  type BudgetReservationResultV1,
  type BudgetSettlementResultV1,
  type CreateWorkPackageV1Input,
  type GoalCampaignResumeOptionsV1,
  type GoalCampaignStartInputV1,
  type GoalCompletedStepSummaryV1,
  type GoalFinalVerificationV1,
  type GoalKeepAwakeHookV1,
  type GoalPendingCheckpointV1,
  type GoalPlanInputV1,
  type GoalPlanResultV1,
  type GoalRunPersistenceAdapterV1,
  type GoalRunStateV1,
  type GoalRunStatusV1,
  type GoalRunStoreStateV1,
  type GoalStepExecutionInputV1,
  type GoalStepExecutionResultV1,
  type GoalStepPlanInputV1,
  type GoalStepStatusV1,
  type GoalStepV1,
  type HybridOrchestratorRunOptionsV1,
  type HybridOrchestratorRunResultV1,
  type LocalWorkerSpendEstimateContextV1,
  type MergeApprovalDecisionV1,
  type MergeExecuteResultV1,
  type ModelRequestSpendGuardV1,
  type ModelRequestSpendReservationV1,
  type OrchestrationWorkerRoleV1,
  type OrchestratorAttemptRecordV1,
  type OrchestratorAttemptStageV1,
  type OrchestratorAttemptStatusV1,
  type OrchestratorRouteRefV1,
  type OrchestratorStageChangeSnapshotV1,
  type OrchestratorStageV1,
  type OrchestratorVerificationCheckV1,
  type OrchestratorVerifiedOutcomeV1,
  type RecordWriteAheadIntentInputV1,
  type RecordWriteAheadIntentResultV1,
  type VerifierAttemptInfoV1,
  type VerifierRunResultV1,
  type WorkPackageAuthorityV1,
  type WorkPackageClassificationV1,
  type WorkPackageContextV1,
  type WorkPackageExecutionV1,
  type WorkPackageHandoffStatusV1,
  type WorkPackageHandoffV1,
  type WorkPackageIdentityV1,
  type WorkPackageIntentV1,
  type WorkPackageMergePolicyV1,
  type WorkPackageV1,
  type WorkPackageVerificationV1,
  type WorkerAttemptContextV1,
  type WorkerBoundaryCheckResultV1,
  type WorkerBoundaryViolationReasonV1,
  type WorkerBoundaryViolationV1,
  type WorkerHandoffNoteRefV1,
  type WorkerRunResultV1,
  type WorktreePrepareResultV1,
  type WriteAheadIntentStageV1,
  type WriteAheadIntentStatusV1,
  type WriteAheadIntentV1,
  type WriteAheadPersistenceAdapterV1,
  type WriteAheadReconciliationResolutionV1,
  type WriteAheadStoreStateV1,
} from "./orchestrator/types.js";
import {
  assertWorkPackageV1,
  countOrchestratorLocalAttempts,
  countOrchestratorRepairAttempts,
  createWorkPackageV1,
  formatWallClockTimeoutMessage,
} from "./orchestrator/validation.js";
import {
  hashWriteAheadPayload,
  InMemoryWriteAheadPersistenceV1,
  JsonFileWriteAheadPersistenceV1,
  OrchestrationWriteAheadStoreV1,
  WriteAheadIdempotencyConflictError,
  WriteAheadIntentNotFoundError,
  WriteAheadReconciliationStateError,
} from "./orchestrator/write-ahead.js";

export {
  assertWorkerBoundaryCompliance,
  assertWorkPackageV1,
  BudgetReservationLedgerV1,
  checkWorkerBoundaryCompliance,
  countOrchestratorLocalAttempts,
  countOrchestratorRepairAttempts,
  createModelRequestSpendGuard,
  createWorkPackageV1,
  DEFAULT_CLOUD_ESCALATIONS,
  DEFAULT_GOAL_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_LOCAL_REPAIR_ATTEMPTS,
  DEFAULT_LOCAL_WORKER_MAX_WALL_CLOCK_MS,
  DEFAULT_MAX_WALL_CLOCK_MS,
  DEFAULT_TRUSTED_VERIFIER_ID,
  findMissingRequiredFiles,
  formatWallClockTimeoutMessage,
  GOAL_RUN_STATE_V1_SCHEMA_VERSION,
  GOAL_RUN_STATUSES,
  GOAL_STEP_STATUSES,
  GoalCampaignRunnerV1,
  GoalRunNotFoundError,
  GoalRunStoreV1,
  GoalRunValidationError,
  hashWriteAheadPayload,
  InMemoryGoalRunPersistenceV1,
  InMemoryWriteAheadPersistenceV1,
  isLocalOrchestratorRoute,
  isReadOnlyGoalStep,
  isUnknownPricedRouteAllowed,
  JsonFileGoalRunPersistenceV1,
  JsonFileWriteAheadPersistenceV1,
  MAX_CLOUD_ESCALATIONS_HARD_LIMIT,
  MAX_LOCAL_REPAIR_ATTEMPTS_HARD_LIMIT,
  mergeRequiredFiles,
  ModelRequestBudgetExceededError,
  normalizeRequiredFilePath,
  ORCHESTRATOR_STAGES,
  OrchestrationWriteAheadStoreV1,
  UnknownModelPricingError,
  validateRequiredFiles,
  WORK_PACKAGE_CLASSIFICATIONS,
  WORK_PACKAGE_HANDOFF_STATUSES,
  WORK_PACKAGE_MERGE_POLICIES,
  WORK_PACKAGE_V1_SCHEMA_VERSION,
  WorkerBoundaryViolationError,
  WorkPackageValidationError,
  WRITE_AHEAD_STORE_VERSION,
  WriteAheadIdempotencyConflictError,
  WriteAheadIntentNotFoundError,
  WriteAheadReconciliationStateError,
  type ArchitectRunInputV1,
  type ArchitectRunResultV1,
  type BudgetLedgerSnapshotV1,
  type BudgetReleaseResultV1,
  type BudgetReservationResultV1,
  type BudgetSettlementResultV1,
  type CreateWorkPackageV1Input,
  type GoalCampaignResumeOptionsV1,
  type GoalCampaignRunnerDependenciesV1,
  type GoalCampaignStartInputV1,
  type GoalCompletedStepSummaryV1,
  type GoalFinalVerificationV1,
  type GoalKeepAwakeHookV1,
  type GoalPendingCheckpointV1,
  type GoalPlanInputV1,
  type GoalPlanResultV1,
  type GoalRunPersistenceAdapterV1,
  type GoalRunStateV1,
  type GoalRunStatusV1,
  type GoalRunStoreStateV1,
  type GoalStepExecutionInputV1,
  type GoalStepExecutionResultV1,
  type GoalStepPlanInputV1,
  type GoalStepStatusV1,
  type GoalStepV1,
  type HybridOrchestratorRunOptionsV1,
  type HybridOrchestratorRunResultV1,
  type LocalWorkerSpendEstimateContextV1,
  type MergeApprovalDecisionV1,
  type MergeExecuteResultV1,
  type ModelRequestSpendGuardV1,
  type ModelRequestSpendReservationV1,
  type OrchestrationWorkerRoleV1,
  type OrchestratorAttemptRecordV1,
  type OrchestratorAttemptStageV1,
  type OrchestratorAttemptStatusV1,
  type OrchestratorRouteRefV1,
  type OrchestratorStageChangeSnapshotV1,
  type OrchestratorStageV1,
  type OrchestratorVerificationCheckV1,
  type OrchestratorVerifiedOutcomeV1,
  type RecordWriteAheadIntentInputV1,
  type RecordWriteAheadIntentResultV1,
  type VerifierAttemptInfoV1,
  type VerifierRunResultV1,
  type WorkPackageAuthorityV1,
  type WorkPackageClassificationV1,
  type WorkPackageContextV1,
  type WorkPackageExecutionV1,
  type WorkPackageHandoffStatusV1,
  type WorkPackageHandoffV1,
  type WorkPackageIdentityV1,
  type WorkPackageIntentV1,
  type WorkPackageMergePolicyV1,
  type WorkPackageV1,
  type WorkPackageVerificationV1,
  type WorkerAttemptContextV1,
  type WorkerBoundaryCheckResultV1,
  type WorkerBoundaryViolationReasonV1,
  type WorkerBoundaryViolationV1,
  type WorkerHandoffNoteRefV1,
  type WorkerRunResultV1,
  type WorktreePrepareResultV1,
  type WriteAheadIntentStageV1,
  type WriteAheadIntentStatusV1,
  type WriteAheadIntentV1,
  type WriteAheadPersistenceAdapterV1,
  type WriteAheadReconciliationResolutionV1,
  type WriteAheadStoreStateV1,
};

/** The provider rejected work before a reply because its quota is exhausted. */
export class WorkerProviderQuotaError extends Error {
  public constructor() {
    super(
      "The model provider is out of credits or has reached its usage limit.",
    );
    this.name = "WorkerProviderQuotaError";
  }
}

export class WorkerModelStalledError extends Error {
  public constructor() {
    super(
      "The worker reached its time limit before returning an edit. Trying the fallback model.",
    );
    this.name = "WorkerModelStalledError";
  }
}

export interface HybridOrchestratorDependenciesV1 {
  readonly writeAheadStore?: OrchestrationWriteAheadStoreV1;
  runArchitect(
    input: ArchitectRunInputV1,
    signal?: AbortSignal,
  ): Promise<ArchitectRunResultV1>;
  prepareWorktree(
    pkg: WorkPackageV1,
    signal?: AbortSignal,
  ): Promise<WorktreePrepareResultV1>;
  runLocalWorker(
    pkg: WorkPackageV1,
    attemptContext: WorkerAttemptContextV1,
    signal?: AbortSignal,
  ): Promise<WorkerRunResultV1>;
  runVerifier(
    pkg: WorkPackageV1,
    attempt: VerifierAttemptInfoV1,
    signal?: AbortSignal,
  ): Promise<VerifierRunResultV1>;
  runCloudEscalation?(
    pkg: WorkPackageV1,
    failureContext: WorkerAttemptContextV1,
    signal?: AbortSignal,
  ): Promise<WorkerRunResultV1>;
  requestMergeApproval(
    pkg: WorkPackageV1,
    verification: VerifierRunResultV1,
    signal?: AbortSignal,
  ): Promise<MergeApprovalDecisionV1>;
  executeMerge(
    pkg: WorkPackageV1,
    approval: MergeApprovalDecisionV1,
    signal?: AbortSignal,
  ): Promise<MergeExecuteResultV1>;
  estimateArchitectSpendUsd?(pkg: WorkPackageV1): number | null | undefined;
  estimateLocalWorkerSpendUsd?(
    pkg: WorkPackageV1,
    context: LocalWorkerSpendEstimateContextV1,
  ): number | null | undefined;
  estimateVerifierSpendUsd?(
    pkg: WorkPackageV1,
    attempt: VerifierAttemptInfoV1,
  ): number | null | undefined;
  estimateCloudEscalationSpendUsd?(
    pkg: WorkPackageV1,
    escalationNumber: number,
  ): number | null | undefined;
  onVerifiedOutcome?(
    outcome: OrchestratorVerifiedOutcomeV1,
  ): void | Promise<void>;
  onStageChange?(
    snapshot: OrchestratorStageChangeSnapshotV1,
  ): void | Promise<void>;
  readonly now?: () => string;
  readonly nowMs?: () => number;
  readonly defaultTaskKind?: string;
  /** Owner authorisation for metered routes whose price is unknown. */
  readonly allowUnknownPricedRoutes?: boolean;
  /** Owner per-provider authorisation for metered routes whose price is unknown. */
  readonly allowUnknownPricedProviders?: readonly string[];
  /** Optional ceiling on simultaneous in-flight budget reservations. */
  readonly maxInFlightReservationUsd?: number;
}

function evaluateVerification(
  pkg: WorkPackageV1,
  raw: VerifierRunResultV1,
  changedFiles?: readonly string[],
): {
  readonly passed: boolean;
  readonly summary: string;
  readonly failureDiagnostics?: string;
  readonly effectiveResult: VerifierRunResultV1;
} {
  const zeroDiffRejected = pkg.verification.requireDiff && !raw.diffPresent;
  const requiredFiles = pkg.intent.requiredFiles ?? [];
  const missingRequiredFiles =
    pkg.verification.requireDiff && requiredFiles.length > 0
      ? findMissingRequiredFiles(requiredFiles, changedFiles ?? [])
      : [];
  const missingRequiredRejected =
    !zeroDiffRejected && missingRequiredFiles.length > 0;
  const passed = raw.passed && !zeroDiffRejected && !missingRequiredRejected;
  const summary = zeroDiffRejected
    ? `${raw.summary} (Rejected: this step changed no files, but it is expected to change files. Mark audit or investigation steps as read-only.)`
    : missingRequiredRejected
      ? `${raw.summary} (Rejected: required file(s) were not touched: ${missingRequiredFiles.join(", ")}.)`
      : raw.summary;
  const failureDiagnostics = zeroDiffRejected
    ? [
        raw.failureDiagnostics,
        "Zero-diff output rejected because verification.requireDiff is true.",
      ]
        .filter((part): part is string =>
          Boolean(part && part.trim().length > 0),
        )
        .join("\n")
    : missingRequiredRejected
      ? [
          raw.failureDiagnostics,
          `Required file(s) were not touched: ${missingRequiredFiles.join(", ")}.`,
        ]
          .filter((part): part is string =>
            Boolean(part && part.trim().length > 0),
          )
          .join("\n")
      : raw.failureDiagnostics;

  return {
    passed,
    summary,
    failureDiagnostics,
    effectiveResult: {
      ...raw,
      passed,
      summary,
      ...(failureDiagnostics !== undefined ? { failureDiagnostics } : {}),
    },
  };
}

export class HybridOrchestratorV1 {
  readonly #deps: HybridOrchestratorDependenciesV1;
  readonly #writeAhead: OrchestrationWriteAheadStoreV1;
  readonly #now: () => string;
  readonly #nowMs: () => number;
  readonly #defaultTaskKind: string;

  public constructor(deps: HybridOrchestratorDependenciesV1) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date().toISOString());
    this.#nowMs = deps.nowMs ?? (() => Date.now());
    this.#writeAhead =
      deps.writeAheadStore ??
      new OrchestrationWriteAheadStoreV1(
        new InMemoryWriteAheadPersistenceV1(),
        {
          now: this.#now,
        },
      );
    this.#defaultTaskKind = deps.defaultTaskKind ?? "coding";
  }

  public get writeAheadStore(): OrchestrationWriteAheadStoreV1 {
    return this.#writeAhead;
  }

  public async run(
    initialWorkPackage: WorkPackageV1,
    options: HybridOrchestratorRunOptionsV1 = {},
  ): Promise<HybridOrchestratorRunResultV1> {
    assertWorkPackageV1(initialWorkPackage);
    const signal = options.signal;
    const runStartMs = this.#nowMs();
    const maxLocalRepairs = Math.min(
      initialWorkPackage.execution.maxLocalRepairAttempts,
      MAX_LOCAL_REPAIR_ATTEMPTS_HARD_LIMIT,
    );
    const maxCloudEscalations = Math.min(
      initialWorkPackage.execution.maxCloudEscalations,
      MAX_CLOUD_ESCALATIONS_HARD_LIMIT,
    );

    const maxInFlightReservationUsd =
      options.maxInFlightReservationUsd ?? this.#deps.maxInFlightReservationUsd;
    const budget = new BudgetReservationLedgerV1({
      maxSpendUsd: initialWorkPackage.execution.maxSpendUsd,
      initialSpentUsd: initialWorkPackage.execution.spentUsd,
      ...(options.unbounded === true ? { unbounded: true } : {}),
      ...(maxInFlightReservationUsd !== undefined
        ? { maxInFlightReservationUsd }
        : {}),
    });
    const allowUnknownPricedRoutes =
      options.allowUnknownPricedRoutes ??
      this.#deps.allowUnknownPricedRoutes ??
      false;
    const allowUnknownPricedProviders =
      options.allowUnknownPricedProviders ??
      this.#deps.allowUnknownPricedProviders;

    let pkg: WorkPackageV1 = {
      ...initialWorkPackage,
      execution: {
        ...initialWorkPackage.execution,
        reservedSpendUsd: budget.reservedSpendUsd,
        spentUsd: budget.spentUsd,
      },
    };
    let attemptCounter = pkg.handoff.attempts.length;
    let lastVerification: VerifierRunResultV1 | undefined;

    const syncBudgetIntoPkg = (): void => {
      pkg = {
        ...pkg,
        execution: {
          ...pkg.execution,
          reservedSpendUsd: budget.reservedSpendUsd,
          spentUsd: budget.spentUsd,
        },
      };
    };

    const appendAttempt = (record: OrchestratorAttemptRecordV1): void => {
      pkg = {
        ...pkg,
        handoff: {
          ...pkg.handoff,
          attempts: [...pkg.handoff.attempts, record],
          updatedAt: this.#now(),
        },
      };
    };

    const transition = async (
      status: WorkPackageHandoffStatusV1,
      stage: OrchestratorStageV1,
      note?: string,
    ): Promise<void> => {
      const previousStage = pkg.handoff.currentStage;
      const timestamp = this.#now();
      syncBudgetIntoPkg();
      pkg = {
        ...pkg,
        handoff: {
          ...pkg.handoff,
          status,
          currentStage: stage,
          updatedAt: timestamp,
        },
      };
      if (this.#deps.onStageChange) {
        await this.#deps.onStageChange({
          workPackage: pkg,
          previousStage,
          currentStage: stage,
          status,
          budget: budget.getSnapshot(),
          timestamp,
          ...(note !== undefined ? { note } : {}),
        });
      }
    };

    const buildResult = async (extra: {
      readonly verified: boolean;
      readonly merged: boolean;
      readonly boundaryViolations?: readonly WorkerBoundaryViolationV1[];
      readonly errorMessage?: string;
    }): Promise<HybridOrchestratorRunResultV1> => {
      syncBudgetIntoPkg();
      const pendingReconciliation =
        await this.#writeAhead.listNeedsReconciliation(
          pkg.identity.workPackageId,
        );
      return {
        workPackage: pkg,
        status: pkg.handoff.status,
        verified: extra.verified,
        merged: extra.merged,
        budget: budget.getSnapshot(),
        ...(lastVerification !== undefined ? { lastVerification } : {}),
        ...(extra.boundaryViolations !== undefined
          ? { boundaryViolations: extra.boundaryViolations }
          : {}),
        pendingReconciliationIntentIds: pendingReconciliation.map(
          (item) => item.intentId,
        ),
        ...(extra.errorMessage !== undefined
          ? { errorMessage: extra.errorMessage }
          : {}),
      };
    };

    const checkAbortOrTimeout = async (): Promise<
      HybridOrchestratorRunResultV1 | undefined
    > => {
      if (signal?.aborted) {
        await transition("cancelled", "cancelled", "Run cancelled by signal.");
        return buildResult({
          verified: false,
          merged: false,
          errorMessage: "Orchestrator run cancelled.",
        });
      }
      if (
        pkg.execution.runUntilComplete !== true &&
        pkg.execution.maxWallClockMs > 0 &&
        this.#nowMs() - runStartMs > pkg.execution.maxWallClockMs
      ) {
        const message = formatWallClockTimeoutMessage(
          pkg.execution.maxWallClockMs,
        );
        pkg = {
          ...pkg,
          handoff: {
            ...pkg.handoff,
            verificationSummary: message,
            updatedAt: this.#now(),
          },
        };
        await transition("failed", "failed", message);
        return buildResult({
          verified: false,
          merged: false,
          errorMessage: message,
        });
      }
      return undefined;
    };

    // Fail closed if unresolved reconciliation intents already exist for this work package.
    const existingUncertain = await this.#writeAhead.listNeedsReconciliation(
      pkg.identity.workPackageId,
    );
    if (existingUncertain.length > 0) {
      const note = `Work package has ${existingUncertain.length} unresolved write-ahead intent(s) requiring reconciliation before continuing.`;
      pkg = {
        ...pkg,
        handoff: {
          ...pkg.handoff,
          verificationSummary: note,
          updatedAt: this.#now(),
        },
      };
      await transition("needs_reconciliation", "needs_reconciliation", note);
      return buildResult({
        verified: false,
        merged: false,
        errorMessage: note,
      });
    }

    const abortedBeforeStart = await checkAbortOrTimeout();
    if (abortedBeforeStart) return abortedBeforeStart;

    // -----------------------------------------------------------------------
    // Step 1 — Single Frontier Architect (never mutates workspace files)
    // -----------------------------------------------------------------------
    await transition("architecting", "architect");
    attemptCounter += 1;
    const architectAttemptNumber = attemptCounter;
    const architectStartedAt = this.#now();
    const architectStartMs = this.#nowMs();
    const architectEstimatedSpend = resolvePreDispatchReservationUsd({
      explicitEstimate: options.estimatedArchitectSpendUsd,
      dependencyEstimate: this.#deps.estimateArchitectSpendUsd?.(pkg),
      route: pkg.execution.architectRoute,
      field: "estimatedArchitectSpendUsd",
      allowUnknownPricedRoutes,
      ...(allowUnknownPricedProviders ? { allowUnknownPricedProviders } : {}),
      remainingSpendUsd: budget.remainingSpendUsd,
      unbounded: budget.unbounded,
      missingRouteIsFree: true,
    });
    const architectIntentId = `intent-architect-${pkg.identity.workPackageId}-${architectAttemptNumber}`;
    const architectIdempotencyKey = `${pkg.identity.workPackageId}:architect:${architectAttemptNumber}`;

    const architectReserve = budget.reserve(
      architectIntentId,
      architectEstimatedSpend,
    );
    if (!architectReserve.ok) {
      appendAttempt({
        attemptId: `attempt-${randomUUID()}`,
        attemptNumber: architectAttemptNumber,
        stage: "architect",
        status: "budget_exceeded",
        startedAt: architectStartedAt,
        finishedAt: this.#now(),
        latencyMs: Math.max(0, this.#nowMs() - architectStartMs),
        summary: architectReserve.reason,
      });
      pkg = {
        ...pkg,
        handoff: {
          ...pkg.handoff,
          verificationSummary: architectReserve.reason,
          updatedAt: this.#now(),
        },
      };
      await transition("failed", "failed", architectReserve.reason);
      return buildResult({
        verified: false,
        merged: false,
        errorMessage: architectReserve.reason,
      });
    }
    syncBudgetIntoPkg();
    const architectGuard = createModelRequestSpendGuard({
      stageLimitUsd: architectEstimatedSpend,
      unbounded: budget.unbounded,
      allowUnknownPricing: allowUnknownPricedRoutes,
      ...(allowUnknownPricedProviders ? { allowUnknownPricedProviders } : {}),
      ...(pkg.execution.architectRoute?.providerId
        ? { defaultProviderId: pkg.execution.architectRoute.providerId }
        : {}),
    });

    const architectPayloadHash = hashWriteAheadPayload({
      workPackageId: pkg.identity.workPackageId,
      taskId: pkg.identity.taskId,
      runId: pkg.identity.runId,
      stage: "architect",
      goal: pkg.intent.goal,
      relevantFiles: pkg.context.relevantFiles,
      ...(pkg.execution.architectRoute !== undefined
        ? { architectRoute: pkg.execution.architectRoute }
        : {}),
    });

    const { intent: architectIntent } = await this.#writeAhead.recordIntent({
      intentId: architectIntentId,
      idempotencyKey: architectIdempotencyKey,
      workPackageId: pkg.identity.workPackageId,
      stage: "architect",
      attemptNumber: architectAttemptNumber,
      payloadHash: architectPayloadHash,
      estimatedSpendUsd: architectEstimatedSpend,
    });

    try {
      const architectResult = await this.#deps.runArchitect(
        {
          workPackage: pkg,
          intentId: architectIntent.intentId,
          idempotencyKey: architectIntent.idempotencyKey,
          spendGuard: architectGuard,
        },
        signal,
      );
      const actualArchitectSpend =
        architectResult.actualSpendUsd ??
        (architectGuard.spentUsd > 0
          ? architectGuard.spentUsd
          : architectEstimatedSpend);
      budget.settle(architectIntentId, actualArchitectSpend);
      syncBudgetIntoPkg();
      await this.#writeAhead.markCommitted(architectIntent.intentId, {
        actualSpendUsd: actualArchitectSpend,
        ...(architectResult.summary !== undefined
          ? { note: architectResult.summary }
          : {}),
      });

      const mergedTargetFiles =
        architectResult.targetFiles ??
        architectResult.intent?.targetFiles ??
        pkg.intent.targetFiles;
      const mergedVerifierProtected = mergeUniqueStrings(
        pkg.authority.verifierProtectedPaths,
        architectResult.verifierProtectedPaths,
      );
      const mergedWritablePaths =
        pkg.authority.workerWritablePaths.length === 0 &&
        architectResult.workerWritablePaths !== undefined
          ? [...architectResult.workerWritablePaths]
          : pkg.authority.workerWritablePaths;
      const architectRequiredFiles = validateRequiredFiles(
        architectResult.requiredFiles ?? architectResult.intent?.requiredFiles,
        {
          readOnly: !pkg.verification.requireDiff,
          workerWritablePaths: mergedWritablePaths,
          verifierProtectedPaths: mergedVerifierProtected,
          label: "architect requiredFiles",
        },
      );
      const mergedRequiredFiles = mergeRequiredFiles(
        pkg.intent.requiredFiles,
        architectRequiredFiles,
      );
      const architectIntentRest: Partial<WorkPackageIntentV1> = {
        ...(architectResult.intent ?? {}),
      };
      delete (architectIntentRest as { requiredFiles?: readonly string[] })
        .requiredFiles;
      const mergedCommands = mergeUniqueStrings(
        pkg.verification.commands,
        architectResult.verificationCommands,
      );

      pkg = {
        ...pkg,
        intent: {
          ...pkg.intent,
          ...architectIntentRest,
          goal: pkg.intent.goal,
          ownerGoal: pkg.intent.ownerGoal ?? pkg.intent.goal,
          acceptanceCriteria: mergeUniqueStrings(
            pkg.intent.acceptanceCriteria,
            architectIntentRest.acceptanceCriteria,
          ),
          ...(pkg.intent.nonGoals
            ? {
                nonGoals: mergeUniqueStrings(
                  pkg.intent.nonGoals,
                  architectIntentRest.nonGoals,
                ),
              }
            : {}),
          ...(mergedTargetFiles !== undefined
            ? { targetFiles: [...mergedTargetFiles] }
            : {}),
          ...(mergedRequiredFiles !== undefined
            ? { requiredFiles: [...mergedRequiredFiles] }
            : {}),
        },
        context: {
          ...pkg.context,
          relevantFiles: mergeUniqueStrings(
            pkg.context.relevantFiles,
            architectResult.relevantFiles,
          ),
        },
        authority: {
          ...pkg.authority,
          workerWritablePaths: mergedWritablePaths,
          verifierProtectedPaths: mergedVerifierProtected,
        },
        verification: {
          ...pkg.verification,
          commands: mergedCommands,
        },
      };
      appendAttempt({
        attemptId: `attempt-${randomUUID()}`,
        attemptNumber: architectAttemptNumber,
        stage: "architect",
        status: "succeeded",
        startedAt: architectStartedAt,
        finishedAt: this.#now(),
        latencyMs:
          architectResult.latencyMs ??
          Math.max(0, this.#nowMs() - architectStartMs),
        providerId:
          architectResult.providerId ??
          pkg.execution.architectRoute?.providerId,
        modelId:
          architectResult.modelId ?? pkg.execution.architectRoute?.modelId,
        costUsd: actualArchitectSpend,
        summary:
          architectResult.summary ?? "Work package refined by architect.",
        intentId: architectIntent.intentId,
      });
      assertWorkPackageV1(pkg);
    } catch (error: unknown) {
      budget.release(architectIntentId);
      syncBudgetIntoPkg();
      const message = formatErrorMessage(error);
      await this.#writeAhead.markFailed(architectIntent.intentId, {
        note: message,
      });
      const cancelled = Boolean(signal?.aborted);
      appendAttempt({
        attemptId: `attempt-${randomUUID()}`,
        attemptNumber: architectAttemptNumber,
        stage: "architect",
        status: cancelled ? "cancelled" : "failed",
        startedAt: architectStartedAt,
        finishedAt: this.#now(),
        latencyMs: Math.max(0, this.#nowMs() - architectStartMs),
        failureDiagnostics: message,
        intentId: architectIntent.intentId,
      });
      await transition(
        cancelled ? "cancelled" : "failed",
        cancelled ? "cancelled" : "failed",
        message,
      );
      return buildResult({
        verified: false,
        merged: false,
        errorMessage: message,
      });
    }

    const abortedAfterArchitect = await checkAbortOrTimeout();
    if (abortedAfterArchitect) return abortedAfterArchitect;

    // -----------------------------------------------------------------------
    // Step 2 — Isolated Git Worktree
    // -----------------------------------------------------------------------
    await transition("implementing", "worktree");
    try {
      const worktree = await this.#deps.prepareWorktree(pkg, signal);
      assertNonEmptyString(worktree.baseBranch, "worktree.baseBranch");
      assertNonEmptyString(worktree.baseHeadSha, "worktree.baseHeadSha");
      assertNonEmptyString(worktree.worktreeBranch, "worktree.worktreeBranch");
      assertNonEmptyString(worktree.worktreePath, "worktree.worktreePath");
      pkg = {
        ...pkg,
        context: {
          ...pkg.context,
          baseBranch: worktree.baseBranch,
          baseHeadSha: worktree.baseHeadSha,
          worktreeBranch: worktree.worktreeBranch,
          worktreePath: worktree.worktreePath,
        },
      };
      assertWorkPackageV1(pkg);
    } catch (error: unknown) {
      const message = formatErrorMessage(error);
      const cancelled = Boolean(signal?.aborted);
      await transition(
        cancelled ? "cancelled" : "failed",
        cancelled ? "cancelled" : "failed",
        message,
      );
      return buildResult({
        verified: false,
        merged: false,
        errorMessage: message,
      });
    }

    // -----------------------------------------------------------------------
    // Steps 3, 4 & 5 — Single Local Worker + Independent Trusted Verifier +
    // Bounded Local Repair (max 2 attempts)
    // -----------------------------------------------------------------------
    let verifiedPassed = false;
    let lastFailureDiagnostics: string | undefined;
    let lastChecks: readonly OrchestratorVerificationCheckV1[] = [];
    let localRepairsUsed = 0;
    let earlyEscalationReason: string | undefined;
    const canEscalate = Boolean(
      (pkg.execution.allowCloudEscalation ||
        pkg.execution.localFallbackRoute) &&
      maxCloudEscalations > 0 &&
      this.#deps.runCloudEscalation,
    );

    for (
      let localRepairCount = 0;
      localRepairCount <= maxLocalRepairs;
      localRepairCount += 1
    ) {
      const abortedBeforeLocal = await checkAbortOrTimeout();
      if (abortedBeforeLocal) return abortedBeforeLocal;
      localRepairsUsed = localRepairCount;

      const stage: "local_worker" | "local_repair" =
        localRepairCount === 0 ? "local_worker" : "local_repair";
      await transition(
        localRepairCount === 0 ? "implementing" : "repairing",
        stage,
      );

      attemptCounter += 1;
      const currentAttemptNumber = attemptCounter;
      const attemptStartedAt = this.#now();
      const attemptStartMs = this.#nowMs();
      const workerSpendId = `worker-spend-${currentAttemptNumber}`;
      const workerEstimateContext: LocalWorkerSpendEstimateContextV1 = {
        stage,
        attemptNumber: currentAttemptNumber,
        localRepairCount,
      };
      const workerEstimatedSpend = resolvePreDispatchReservationUsd({
        explicitEstimate: options.estimatedLocalWorkerSpendUsd,
        dependencyEstimate: this.#deps.estimateLocalWorkerSpendUsd?.(
          pkg,
          workerEstimateContext,
        ),
        route: pkg.execution.localWorkerRoute,
        missingRouteIsFree: true,
        field: "estimatedLocalWorkerSpendUsd",
        allowUnknownPricedRoutes,
        ...(allowUnknownPricedProviders ? { allowUnknownPricedProviders } : {}),
        remainingSpendUsd: budget.remainingSpendUsd,
        unbounded: budget.unbounded,
      });
      const workerReservation = budget.reserve(
        workerSpendId,
        workerEstimatedSpend,
      );
      if (!workerReservation.ok) {
        await transition(
          "needs_verification",
          "needs_verification",
          workerReservation.reason,
        );
        return buildResult({
          verified: false,
          merged: false,
          errorMessage: workerReservation.reason,
        });
      }

      const workerGuard = createModelRequestSpendGuard({
        stageLimitUsd: workerEstimatedSpend,
        unbounded: budget.unbounded,
        allowUnknownPricing: allowUnknownPricedRoutes,
        ...(allowUnknownPricedProviders ? { allowUnknownPricedProviders } : {}),
        ...(pkg.execution.localWorkerRoute?.providerId
          ? { defaultProviderId: pkg.execution.localWorkerRoute.providerId }
          : {}),
      });
      let workerResult: WorkerRunResultV1;
      try {
        workerResult = await this.#deps.runLocalWorker(
          pkg,
          {
            attemptNumber: currentAttemptNumber,
            stage,
            localRepairCount,
            cloudEscalationCount: 0,
            ...(lastFailureDiagnostics !== undefined
              ? { failureDiagnostics: lastFailureDiagnostics }
              : {}),
            ...(lastChecks.length > 0 ? { previousChecks: lastChecks } : {}),
            spendGuard: workerGuard,
          },
          signal,
        );
      } catch (error: unknown) {
        budget.release(workerSpendId);
        const message = formatErrorMessage(error);
        const cancelled = Boolean(signal?.aborted);
        appendAttempt({
          attemptId: `attempt-${randomUUID()}`,
          attemptNumber: currentAttemptNumber,
          stage,
          status: cancelled ? "cancelled" : "failed",
          startedAt: attemptStartedAt,
          finishedAt: this.#now(),
          latencyMs: Math.max(0, this.#nowMs() - attemptStartMs),
          failureDiagnostics: message,
        });
        if (cancelled) {
          await transition("cancelled", "cancelled", message);
          return buildResult({
            verified: false,
            merged: false,
            errorMessage: message,
          });
        }
        if (
          error instanceof UnknownModelPricingError ||
          error instanceof ModelRequestBudgetExceededError
        ) {
          appendAttempt({
            attemptId: `attempt-${randomUUID()}`,
            attemptNumber: currentAttemptNumber,
            stage,
            status: "budget_exceeded",
            startedAt: attemptStartedAt,
            finishedAt: this.#now(),
            latencyMs: Math.max(0, this.#nowMs() - attemptStartMs),
            summary: message,
            failureDiagnostics: message,
          });
          await transition("needs_verification", "needs_verification", message);
          return buildResult({
            verified: false,
            merged: false,
            errorMessage: message,
          });
        }
        lastFailureDiagnostics = message;
        if (error instanceof WorkerModelStalledError && canEscalate) {
          earlyEscalationReason = message;
          break;
        }
        if (error instanceof WorkerProviderQuotaError) {
          if (canEscalate) {
            earlyEscalationReason = message;
            break;
          }
          await transition("needs_verification", "needs_verification", message);
          return buildResult({
            verified: false,
            merged: false,
            errorMessage: message,
          });
        }
        continue;
      }
      const workerActualSpend =
        workerResult.actualSpendUsd ??
        (workerGuard.spentUsd > 0
          ? workerGuard.spentUsd
          : workerEstimatedSpend);
      budget.settle(workerSpendId, workerActualSpend);
      syncBudgetIntoPkg();

      // Immediately check boundary compliance before running trusted verifier!
      const boundary = checkWorkerBoundaryCompliance(
        workerResult.changedFiles,
        pkg.authority,
      );
      if (!boundary.ok) {
        const violationError = new WorkerBoundaryViolationError(
          boundary.violations,
        );
        const latencyMs =
          workerResult.latencyMs ?? Math.max(0, this.#nowMs() - attemptStartMs);
        appendAttempt({
          attemptId: `attempt-${randomUUID()}`,
          attemptNumber: currentAttemptNumber,
          stage,
          status: "boundary_violation",
          startedAt: attemptStartedAt,
          finishedAt: this.#now(),
          latencyMs,
          providerId: workerResult.providerId,
          modelId: workerResult.modelId,
          costUsd: workerActualSpend,
          changedFiles: [...workerResult.changedFiles],
          verifiedPassed: false,
          summary: violationError.message,
          failureDiagnostics: violationError.message,
        });
        pkg = {
          ...pkg,
          handoff: {
            ...pkg.handoff,
            verificationSummary: violationError.message,
            updatedAt: this.#now(),
          },
        };
        if (this.#deps.onVerifiedOutcome) {
          await this.#deps.onVerifiedOutcome({
            workPackageId: pkg.identity.workPackageId,
            taskId: pkg.identity.taskId,
            runId: pkg.identity.runId,
            providerId: workerResult.providerId,
            modelId: workerResult.modelId,
            ...(workerResult.engineId
              ? { engineId: workerResult.engineId }
              : {}),
            taskKind: workerResult.taskKind ?? this.#defaultTaskKind,
            stage,
            attemptNumber: currentAttemptNumber,
            verifiedPassed: false,
            costUsd: workerActualSpend,
            latencyMs,
            ...(workerResult.modelLoadLatencyMs !== undefined
              ? { modelLoadLatencyMs: workerResult.modelLoadLatencyMs }
              : {}),
            repairAttempts: workerResult.repairAttempts ?? localRepairCount,
            scopeViolations: Math.max(1, workerResult.scopeViolations ?? 0),
            ...(workerResult.toolCalls !== undefined
              ? { toolCalls: workerResult.toolCalls }
              : {}),
            ...(workerResult.toolFailures !== undefined
              ? { toolFailures: workerResult.toolFailures }
              : {}),
            verificationSummary: violationError.message,
          });
        }
        await transition("failed", "failed", violationError.message);
        return buildResult({
          verified: false,
          merged: false,
          boundaryViolations: boundary.violations,
          errorMessage: violationError.message,
        });
      }

      // Step 4 — Independent Trusted Verifier
      await transition("verifying", "verifier");
      const verifierAttemptBase: VerifierAttemptInfoV1 = {
        attemptNumber: currentAttemptNumber,
        stage,
        changedFiles: [...workerResult.changedFiles],
        providerId: workerResult.providerId,
        modelId: workerResult.modelId,
        ...(workerResult.diffSummary !== undefined
          ? { diffSummary: workerResult.diffSummary }
          : {}),
        ...(workerResult.summary !== undefined
          ? { summary: workerResult.summary }
          : {}),
      };
      const verifierEstimatorProvided =
        options.estimatedVerifierSpendUsd !== undefined ||
        this.#deps.estimateVerifierSpendUsd !== undefined;
      const verifierEstimatedSpend = verifierEstimatorProvided
        ? resolvePreDispatchReservationUsd({
            explicitEstimate: options.estimatedVerifierSpendUsd,
            dependencyEstimate: this.#deps.estimateVerifierSpendUsd?.(
              pkg,
              verifierAttemptBase,
            ),
            route: pkg.execution.architectRoute,
            field: "estimatedVerifierSpendUsd",
            allowUnknownPricedRoutes,
            ...(allowUnknownPricedProviders
              ? { allowUnknownPricedProviders }
              : {}),
            remainingSpendUsd: budget.remainingSpendUsd,
            unbounded: budget.unbounded,
            missingRouteIsFree: true,
          })
        : 0;
      const verifierGuard = createModelRequestSpendGuard({
        stageLimitUsd: verifierEstimatedSpend,
        unbounded: budget.unbounded,
        allowUnknownPricing: allowUnknownPricedRoutes,
        ...(allowUnknownPricedProviders ? { allowUnknownPricedProviders } : {}),
        ...(pkg.execution.architectRoute?.providerId
          ? { defaultProviderId: pkg.execution.architectRoute.providerId }
          : {}),
      });
      const verifierAttempt: VerifierAttemptInfoV1 = {
        ...verifierAttemptBase,
        spendGuard: verifierGuard,
      };
      const verifierSpendId = `verifier-spend-${currentAttemptNumber}`;
      const verifierReservation = budget.reserve(
        verifierSpendId,
        verifierEstimatedSpend,
      );
      if (!verifierReservation.ok) {
        const reason = `Verifier review budget: ${verifierReservation.reason}`;
        await transition("needs_verification", "needs_verification", reason);
        return buildResult({
          verified: false,
          merged: false,
          errorMessage: reason,
        });
      }
      syncBudgetIntoPkg();
      let rawVerification: VerifierRunResultV1;
      try {
        rawVerification = await this.#deps.runVerifier(
          pkg,
          verifierAttempt,
          signal,
        );
      } catch (error: unknown) {
        budget.release(verifierSpendId);
        syncBudgetIntoPkg();
        if (
          error instanceof UnknownModelPricingError ||
          error instanceof ModelRequestBudgetExceededError
        ) {
          const reason = formatErrorMessage(error);
          await transition("needs_verification", "needs_verification", reason);
          return buildResult({
            verified: false,
            merged: false,
            errorMessage: reason,
          });
        }
        throw error;
      }
      budget.settle(
        verifierSpendId,
        rawVerification.actualSpendUsd ??
          (verifierGuard.requestCount > 0 ? verifierGuard.spentUsd : 0),
      );
      syncBudgetIntoPkg();
      const evaluated = evaluateVerification(
        pkg,
        rawVerification,
        workerResult.changedFiles,
      );
      lastVerification = evaluated.effectiveResult;
      lastChecks = evaluated.effectiveResult.checks;
      lastFailureDiagnostics = evaluated.failureDiagnostics;

      const latencyMs =
        workerResult.latencyMs ?? Math.max(0, this.#nowMs() - attemptStartMs);
      pkg = {
        ...pkg,
        verification: {
          ...pkg.verification,
          checks: [...evaluated.effectiveResult.checks],
        },
        handoff: {
          ...pkg.handoff,
          ...(workerResult.diffSummary !== undefined
            ? { finalDiffSummary: workerResult.diffSummary }
            : {}),
          verificationSummary: evaluated.summary,
          updatedAt: this.#now(),
        },
      };
      appendAttempt({
        attemptId: `attempt-${randomUUID()}`,
        attemptNumber: currentAttemptNumber,
        stage,
        status: evaluated.passed ? "succeeded" : "failed",
        startedAt: attemptStartedAt,
        finishedAt: this.#now(),
        latencyMs,
        providerId: workerResult.providerId,
        modelId: workerResult.modelId,
        costUsd: workerActualSpend,
        changedFiles: [...workerResult.changedFiles],
        verifiedPassed: evaluated.passed,
        summary: evaluated.summary,
        ...(evaluated.failureDiagnostics !== undefined
          ? { failureDiagnostics: evaluated.failureDiagnostics }
          : {}),
      });

      if (this.#deps.onVerifiedOutcome) {
        await this.#deps.onVerifiedOutcome({
          workPackageId: pkg.identity.workPackageId,
          taskId: pkg.identity.taskId,
          runId: pkg.identity.runId,
          providerId: workerResult.providerId,
          modelId: workerResult.modelId,
          ...(workerResult.engineId ? { engineId: workerResult.engineId } : {}),
          taskKind: workerResult.taskKind ?? this.#defaultTaskKind,
          stage,
          attemptNumber: currentAttemptNumber,
          verifiedPassed: evaluated.passed,
          costUsd: workerActualSpend,
          latencyMs,
          ...(workerResult.modelLoadLatencyMs !== undefined
            ? { modelLoadLatencyMs: workerResult.modelLoadLatencyMs }
            : {}),
          repairAttempts: workerResult.repairAttempts ?? localRepairCount,
          ...(workerResult.scopeViolations !== undefined
            ? { scopeViolations: workerResult.scopeViolations }
            : {}),
          ...(workerResult.toolCalls !== undefined
            ? { toolCalls: workerResult.toolCalls }
            : {}),
          ...(workerResult.toolFailures !== undefined
            ? { toolFailures: workerResult.toolFailures }
            : {}),
          verificationSummary: evaluated.summary,
        });
      }

      if (evaluated.passed) {
        verifiedPassed = true;
        break;
      }
      if (
        canEscalate &&
        pkg.verification.requireDiff &&
        !evaluated.effectiveResult.diffPresent
      ) {
        earlyEscalationReason =
          "The worker produced no usable changes. Trying the fallback model.";
        break;
      }
    }

    // -----------------------------------------------------------------------
    // Step 6 — Budgeted Cloud Escalation (ONLY when local + repairs failed)
    // -----------------------------------------------------------------------
    if (!verifiedPassed) {
      const runEscalation = this.#deps.runCloudEscalation;
      if (!canEscalate || !runEscalation) {
        const reason = !pkg.execution.allowCloudEscalation
          ? "Local worker and bounded repairs did not pass verification; cloud escalation is disabled."
          : "Local worker and bounded repairs did not pass verification; no cloud escalation runner configured.";
        pkg = {
          ...pkg,
          handoff: {
            ...pkg.handoff,
            escalationReason: reason,
            updatedAt: this.#now(),
          },
        };
        await transition("needs_verification", "needs_verification", reason);
        return buildResult({
          verified: false,
          merged: false,
          errorMessage: reason,
        });
      }

      for (
        let escalationCount = 1;
        escalationCount <= maxCloudEscalations;
        escalationCount += 1
      ) {
        const abortedBeforeEscalation = await checkAbortOrTimeout();
        if (abortedBeforeEscalation) return abortedBeforeEscalation;

        const escalationReason =
          escalationCount > 1
            ? "The fallback model produced a patch. Trying one repair with the latest verification feedback."
            : (earlyEscalationReason ??
              `The worker did not pass verification after ${localRepairsUsed} repair attempt(s). Trying the fallback model.`);
        pkg = {
          ...pkg,
          handoff: {
            ...pkg.handoff,
            escalationReason,
            updatedAt: this.#now(),
          },
        };
        await transition("escalating", "cloud_escalation", escalationReason);

        attemptCounter += 1;
        const currentAttemptNumber = attemptCounter;
        const attemptStartedAt = this.#now();
        const attemptStartMs = this.#nowMs();
        const escalationRoute =
          pkg.execution.localFallbackRoute ??
          pkg.execution.cloudEscalationRoute;
        const estimatedEscalationSpend = resolvePreDispatchReservationUsd({
          explicitEstimate: options.estimatedCloudEscalationSpendUsd,
          dependencyEstimate: this.#deps.estimateCloudEscalationSpendUsd?.(
            pkg,
            escalationCount,
          ),
          route: escalationRoute,
          field: "estimatedCloudEscalationSpendUsd",
          allowUnknownPricedRoutes,
          ...(allowUnknownPricedProviders
            ? { allowUnknownPricedProviders }
            : {}),
          remainingSpendUsd: budget.remainingSpendUsd,
          unbounded: budget.unbounded,
        });
        const escalationIntentId = `intent-cloud-${pkg.identity.workPackageId}-${escalationCount}`;
        const escalationIdempotencyKey = `${pkg.identity.workPackageId}:cloud_escalation:${escalationCount}`;

        const reservation = budget.reserve(
          escalationIntentId,
          estimatedEscalationSpend,
        );
        if (!reservation.ok) {
          appendAttempt({
            attemptId: `attempt-${randomUUID()}`,
            attemptNumber: currentAttemptNumber,
            stage: "cloud_escalation",
            status: "budget_exceeded",
            startedAt: attemptStartedAt,
            finishedAt: this.#now(),
            latencyMs: Math.max(0, this.#nowMs() - attemptStartMs),
            summary: reservation.reason,
            failureDiagnostics: reservation.reason,
          });
          pkg = {
            ...pkg,
            handoff: {
              ...pkg.handoff,
              escalationReason: reservation.reason,
              verificationSummary: reservation.reason,
              updatedAt: this.#now(),
            },
          };
          await transition(
            "needs_verification",
            "needs_verification",
            reservation.reason,
          );
          return buildResult({
            verified: false,
            merged: false,
            errorMessage: reservation.reason,
          });
        }
        syncBudgetIntoPkg();
        const escalationGuard = createModelRequestSpendGuard({
          stageLimitUsd: estimatedEscalationSpend,
          unbounded: budget.unbounded,
          allowUnknownPricing: allowUnknownPricedRoutes,
          ...(allowUnknownPricedProviders
            ? { allowUnknownPricedProviders }
            : {}),
          ...(escalationRoute?.providerId
            ? { defaultProviderId: escalationRoute.providerId }
            : {}),
        });

        const escalationPayloadHash = hashWriteAheadPayload({
          workPackageId: pkg.identity.workPackageId,
          stage: "cloud_escalation",
          escalationCount,
          failureDiagnostics: lastFailureDiagnostics ?? "",
          ...(pkg.execution.cloudEscalationRoute !== undefined
            ? { cloudEscalationRoute: pkg.execution.cloudEscalationRoute }
            : {}),
          ...(pkg.execution.localFallbackRoute !== undefined
            ? { localFallbackRoute: pkg.execution.localFallbackRoute }
            : {}),
        });
        const { intent: escalationIntent } =
          await this.#writeAhead.recordIntent({
            intentId: escalationIntentId,
            idempotencyKey: escalationIdempotencyKey,
            workPackageId: pkg.identity.workPackageId,
            stage: "cloud_escalation",
            attemptNumber: currentAttemptNumber,
            payloadHash: escalationPayloadHash,
            estimatedSpendUsd: estimatedEscalationSpend,
          });

        let escalationResult: WorkerRunResultV1;
        try {
          escalationResult = await runEscalation(
            pkg,
            {
              attemptNumber: currentAttemptNumber,
              stage: "cloud_escalation",
              localRepairCount: localRepairsUsed,
              cloudEscalationCount: escalationCount,
              escalationReason,
              ...(lastFailureDiagnostics !== undefined
                ? { failureDiagnostics: lastFailureDiagnostics }
                : {}),
              ...(lastChecks.length > 0 ? { previousChecks: lastChecks } : {}),
              intentId: escalationIntent.intentId,
              idempotencyKey: escalationIntent.idempotencyKey,
              spendGuard: escalationGuard,
            },
            signal,
          );
        } catch (error: unknown) {
          budget.release(escalationIntentId);
          syncBudgetIntoPkg();
          const message = formatErrorMessage(error);
          await this.#writeAhead.markFailed(escalationIntent.intentId, {
            note: message,
          });
          const cancelled = Boolean(signal?.aborted);
          appendAttempt({
            attemptId: `attempt-${randomUUID()}`,
            attemptNumber: currentAttemptNumber,
            stage: "cloud_escalation",
            status: cancelled ? "cancelled" : "failed",
            startedAt: attemptStartedAt,
            finishedAt: this.#now(),
            latencyMs: Math.max(0, this.#nowMs() - attemptStartMs),
            failureDiagnostics: message,
            intentId: escalationIntent.intentId,
          });
          if (cancelled) {
            await transition("cancelled", "cancelled", message);
            return buildResult({
              verified: false,
              merged: false,
              errorMessage: message,
            });
          }
          if (
            error instanceof UnknownModelPricingError ||
            error instanceof ModelRequestBudgetExceededError
          ) {
            await transition(
              "needs_verification",
              "needs_verification",
              message,
            );
            return buildResult({
              verified: false,
              merged: false,
              errorMessage: message,
            });
          }
          lastFailureDiagnostics = message;
          if (
            error instanceof WorkerProviderQuotaError ||
            error instanceof WorkerModelStalledError
          )
            break;
          continue;
        }

        const actualEscalationSpend =
          escalationResult.actualSpendUsd ??
          (escalationGuard.spentUsd > 0
            ? escalationGuard.spentUsd
            : estimatedEscalationSpend);
        budget.settle(escalationIntentId, actualEscalationSpend);
        syncBudgetIntoPkg();
        await this.#writeAhead.markCommitted(escalationIntent.intentId, {
          actualSpendUsd: actualEscalationSpend,
          ...(escalationResult.summary !== undefined
            ? { note: escalationResult.summary }
            : {}),
        });

        // Enforce worker boundary check on cloud escalation output as well!
        const boundary = checkWorkerBoundaryCompliance(
          escalationResult.changedFiles,
          pkg.authority,
        );
        if (!boundary.ok) {
          const violationError = new WorkerBoundaryViolationError(
            boundary.violations,
          );
          const latencyMs =
            escalationResult.latencyMs ??
            Math.max(0, this.#nowMs() - attemptStartMs);
          appendAttempt({
            attemptId: `attempt-${randomUUID()}`,
            attemptNumber: currentAttemptNumber,
            stage: "cloud_escalation",
            status: "boundary_violation",
            startedAt: attemptStartedAt,
            finishedAt: this.#now(),
            latencyMs,
            providerId: escalationResult.providerId,
            modelId: escalationResult.modelId,
            costUsd: actualEscalationSpend,
            changedFiles: [...escalationResult.changedFiles],
            verifiedPassed: false,
            summary: violationError.message,
            failureDiagnostics: violationError.message,
            intentId: escalationIntent.intentId,
          });
          pkg = {
            ...pkg,
            handoff: {
              ...pkg.handoff,
              verificationSummary: violationError.message,
              updatedAt: this.#now(),
            },
          };
          if (this.#deps.onVerifiedOutcome) {
            await this.#deps.onVerifiedOutcome({
              workPackageId: pkg.identity.workPackageId,
              taskId: pkg.identity.taskId,
              runId: pkg.identity.runId,
              providerId: escalationResult.providerId,
              modelId: escalationResult.modelId,
              ...(escalationResult.engineId
                ? { engineId: escalationResult.engineId }
                : {}),
              taskKind: escalationResult.taskKind ?? this.#defaultTaskKind,
              stage: "cloud_escalation",
              attemptNumber: currentAttemptNumber,
              verifiedPassed: false,
              costUsd: actualEscalationSpend,
              latencyMs,
              ...(escalationResult.modelLoadLatencyMs !== undefined
                ? { modelLoadLatencyMs: escalationResult.modelLoadLatencyMs }
                : {}),
              repairAttempts:
                escalationResult.repairAttempts ?? localRepairsUsed,
              scopeViolations: Math.max(
                1,
                escalationResult.scopeViolations ?? 0,
              ),
              ...(escalationResult.toolCalls !== undefined
                ? { toolCalls: escalationResult.toolCalls }
                : {}),
              ...(escalationResult.toolFailures !== undefined
                ? { toolFailures: escalationResult.toolFailures }
                : {}),
              verificationSummary: violationError.message,
            });
          }
          await transition("failed", "failed", violationError.message);
          return buildResult({
            verified: false,
            merged: false,
            boundaryViolations: boundary.violations,
            errorMessage: violationError.message,
          });
        }

        // MUST re-run independent trusted verifier after cloud escalation!
        await transition("verifying", "verifier");
        const cloudVerifierAttemptBase: VerifierAttemptInfoV1 = {
          attemptNumber: currentAttemptNumber,
          stage: "cloud_escalation",
          changedFiles: [...escalationResult.changedFiles],
          providerId: escalationResult.providerId,
          modelId: escalationResult.modelId,
          ...(escalationResult.diffSummary !== undefined
            ? { diffSummary: escalationResult.diffSummary }
            : {}),
          ...(escalationResult.summary !== undefined
            ? { summary: escalationResult.summary }
            : {}),
        };
        const cloudVerifierEstimatorProvided =
          options.estimatedVerifierSpendUsd !== undefined ||
          this.#deps.estimateVerifierSpendUsd !== undefined;
        const cloudVerifierEstimatedSpend = cloudVerifierEstimatorProvided
          ? resolvePreDispatchReservationUsd({
              explicitEstimate: options.estimatedVerifierSpendUsd,
              dependencyEstimate: this.#deps.estimateVerifierSpendUsd?.(
                pkg,
                cloudVerifierAttemptBase,
              ),
              route: pkg.execution.architectRoute,
              field: "estimatedVerifierSpendUsd",
              allowUnknownPricedRoutes,
              ...(allowUnknownPricedProviders
                ? { allowUnknownPricedProviders }
                : {}),
              remainingSpendUsd: budget.remainingSpendUsd,
              unbounded: budget.unbounded,
              missingRouteIsFree: true,
            })
          : 0;
        const cloudVerifierGuard = createModelRequestSpendGuard({
          stageLimitUsd: cloudVerifierEstimatedSpend,
          unbounded: budget.unbounded,
          allowUnknownPricing: allowUnknownPricedRoutes,
          ...(allowUnknownPricedProviders
            ? { allowUnknownPricedProviders }
            : {}),
          ...(pkg.execution.architectRoute?.providerId
            ? { defaultProviderId: pkg.execution.architectRoute.providerId }
            : {}),
        });
        const cloudVerifierAttempt: VerifierAttemptInfoV1 = {
          ...cloudVerifierAttemptBase,
          spendGuard: cloudVerifierGuard,
        };
        const cloudVerifierSpendId = `verifier-spend-cloud-${currentAttemptNumber}`;
        const cloudVerifierReservation = budget.reserve(
          cloudVerifierSpendId,
          cloudVerifierEstimatedSpend,
        );
        if (!cloudVerifierReservation.ok) {
          const reason = `Verifier review budget: ${cloudVerifierReservation.reason}`;
          await transition("needs_verification", "needs_verification", reason);
          return buildResult({
            verified: false,
            merged: false,
            errorMessage: reason,
          });
        }
        syncBudgetIntoPkg();
        let rawVerification: VerifierRunResultV1;
        try {
          rawVerification = await this.#deps.runVerifier(
            pkg,
            cloudVerifierAttempt,
            signal,
          );
        } catch (error: unknown) {
          budget.release(cloudVerifierSpendId);
          syncBudgetIntoPkg();
          throw error;
        }
        budget.settle(
          cloudVerifierSpendId,
          rawVerification.actualSpendUsd ??
            (cloudVerifierGuard.requestCount > 0
              ? cloudVerifierGuard.spentUsd
              : 0),
        );
        syncBudgetIntoPkg();
        const evaluated = evaluateVerification(
          pkg,
          rawVerification,
          escalationResult.changedFiles,
        );
        lastVerification = evaluated.effectiveResult;
        lastChecks = evaluated.effectiveResult.checks;
        lastFailureDiagnostics = evaluated.failureDiagnostics;

        const latencyMs =
          escalationResult.latencyMs ??
          Math.max(0, this.#nowMs() - attemptStartMs);
        pkg = {
          ...pkg,
          verification: {
            ...pkg.verification,
            checks: [...evaluated.effectiveResult.checks],
          },
          handoff: {
            ...pkg.handoff,
            ...(escalationResult.diffSummary !== undefined
              ? { finalDiffSummary: escalationResult.diffSummary }
              : {}),
            verificationSummary: evaluated.summary,
            updatedAt: this.#now(),
          },
        };
        appendAttempt({
          attemptId: `attempt-${randomUUID()}`,
          attemptNumber: currentAttemptNumber,
          stage: "cloud_escalation",
          status: evaluated.passed ? "succeeded" : "failed",
          startedAt: attemptStartedAt,
          finishedAt: this.#now(),
          latencyMs,
          providerId: escalationResult.providerId,
          modelId: escalationResult.modelId,
          costUsd: actualEscalationSpend,
          changedFiles: [...escalationResult.changedFiles],
          verifiedPassed: evaluated.passed,
          summary: evaluated.summary,
          ...(evaluated.failureDiagnostics !== undefined
            ? { failureDiagnostics: evaluated.failureDiagnostics }
            : {}),
          intentId: escalationIntent.intentId,
        });

        if (this.#deps.onVerifiedOutcome) {
          await this.#deps.onVerifiedOutcome({
            workPackageId: pkg.identity.workPackageId,
            taskId: pkg.identity.taskId,
            runId: pkg.identity.runId,
            providerId: escalationResult.providerId,
            modelId: escalationResult.modelId,
            ...(escalationResult.engineId
              ? { engineId: escalationResult.engineId }
              : {}),
            taskKind: escalationResult.taskKind ?? this.#defaultTaskKind,
            stage: "cloud_escalation",
            attemptNumber: currentAttemptNumber,
            verifiedPassed: evaluated.passed,
            costUsd: actualEscalationSpend,
            latencyMs,
            ...(escalationResult.modelLoadLatencyMs !== undefined
              ? { modelLoadLatencyMs: escalationResult.modelLoadLatencyMs }
              : {}),
            repairAttempts: escalationResult.repairAttempts ?? localRepairsUsed,
            ...(escalationResult.scopeViolations !== undefined
              ? { scopeViolations: escalationResult.scopeViolations }
              : {}),
            ...(escalationResult.toolCalls !== undefined
              ? { toolCalls: escalationResult.toolCalls }
              : {}),
            ...(escalationResult.toolFailures !== undefined
              ? { toolFailures: escalationResult.toolFailures }
              : {}),
            verificationSummary: evaluated.summary,
          });
        }

        if (evaluated.passed) {
          verifiedPassed = true;
          break;
        }
        if (!evaluated.effectiveResult.diffPresent || lastChecks.length === 0)
          break;
      }

      if (!verifiedPassed) {
        const message =
          "Verification still failing after bounded local repairs and cloud escalation.";
        await transition("needs_verification", "needs_verification", message);
        return buildResult({
          verified: false,
          merged: false,
          errorMessage: message,
        });
      }
    }

    // -----------------------------------------------------------------------
    // Step 7 — Policy-Gated Merge (ONLY after independent verification passes)
    // -----------------------------------------------------------------------
    const abortedBeforeMerge = await checkAbortOrTimeout();
    if (abortedBeforeMerge) return abortedBeforeMerge;

    if (!lastVerification || !lastVerification.passed) {
      const message =
        "Refusing to merge without a passing independent verification result.";
      await transition("needs_verification", "needs_verification", message);
      return buildResult({
        verified: false,
        merged: false,
        errorMessage: message,
      });
    }

    attemptCounter += 1;
    const mergeAttemptNumber = attemptCounter;
    const mergeStartedAt = this.#now();
    const mergeStartMs = this.#nowMs();
    const mergeIntentId = `intent-merge-${pkg.identity.workPackageId}-${mergeAttemptNumber}`;
    const mergeIdempotencyKey = `${pkg.identity.workPackageId}:merge:${pkg.context.worktreeBranch}:${pkg.context.baseHeadSha}`;
    const mergePayloadHash = hashWriteAheadPayload({
      workPackageId: pkg.identity.workPackageId,
      baseBranch: pkg.context.baseBranch,
      baseHeadSha: pkg.context.baseHeadSha,
      worktreeBranch: pkg.context.worktreeBranch,
      worktreePath: pkg.context.worktreePath,
      mergePolicy: pkg.authority.mergePolicy,
    });

    const { intent: mergeIntent } = await this.#writeAhead.recordIntent({
      intentId: mergeIntentId,
      idempotencyKey: mergeIdempotencyKey,
      workPackageId: pkg.identity.workPackageId,
      stage: "merge",
      attemptNumber: mergeAttemptNumber,
      payloadHash: mergePayloadHash,
      estimatedSpendUsd: 0,
    });

    if (mergeIntent.status === "needs_reconciliation") {
      const note =
        "Merge write-ahead intent is already in needs_reconciliation; refusing to re-execute merge.";
      await transition("needs_reconciliation", "needs_reconciliation", note);
      return buildResult({
        verified: true,
        merged: false,
        errorMessage: note,
      });
    }

    await transition("awaiting_merge_approval", "merge_approval");
    let approval: MergeApprovalDecisionV1;
    try {
      approval = await this.#deps.requestMergeApproval(
        pkg,
        lastVerification,
        signal,
      );
    } catch (error: unknown) {
      const message = formatErrorMessage(error);
      await this.#writeAhead.markFailed(mergeIntent.intentId, {
        note: `Merge approval failed before merge started: ${message}`,
      });
      const cancelled = Boolean(signal?.aborted);
      await transition(
        cancelled ? "cancelled" : "awaiting_merge_approval",
        cancelled ? "cancelled" : "merge_approval",
        message,
      );
      return buildResult({
        verified: true,
        merged: false,
        errorMessage: message,
      });
    }

    if (!approval.approved) {
      const reason =
        approval.reason ??
        "Merge approval declined; worktree branch preserved.";
      await this.#writeAhead.markFailed(mergeIntent.intentId, {
        note: reason,
      });
      appendAttempt({
        attemptId: `attempt-${randomUUID()}`,
        attemptNumber: mergeAttemptNumber,
        stage: "merge",
        status: "declined",
        startedAt: mergeStartedAt,
        finishedAt: this.#now(),
        latencyMs: Math.max(0, this.#nowMs() - mergeStartMs),
        summary: reason,
        intentId: mergeIntent.intentId,
      });
      await transition("awaiting_merge_approval", "merge_approval", reason);
      return buildResult({
        verified: true,
        merged: false,
      });
    }

    if (approval.approvalGrantId) {
      pkg = {
        ...pkg,
        authority: {
          ...pkg.authority,
          approvalGrantIds: mergeUniqueStrings(
            pkg.authority.approvalGrantIds ?? [],
            [approval.approvalGrantId],
          ),
        },
      };
    }

    await transition("merging", "merge");
    try {
      const mergeResult = await this.#deps.executeMerge(pkg, approval, signal);
      assertNonEmptyString(
        mergeResult.mergeCommitSha,
        "mergeResult.mergeCommitSha",
      );
      await this.#writeAhead.markCommitted(mergeIntent.intentId, {
        actualSpendUsd: 0,
        note:
          mergeResult.summary ??
          `Merged cleanly as commit ${mergeResult.mergeCommitSha}.`,
      });
      pkg = {
        ...pkg,
        handoff: {
          ...pkg.handoff,
          mergeCommitSha: mergeResult.mergeCommitSha,
          updatedAt: this.#now(),
        },
      };
      appendAttempt({
        attemptId: `attempt-${randomUUID()}`,
        attemptNumber: mergeAttemptNumber,
        stage: "merge",
        status: "succeeded",
        startedAt: mergeStartedAt,
        finishedAt: this.#now(),
        latencyMs: Math.max(0, this.#nowMs() - mergeStartMs),
        summary:
          mergeResult.summary ??
          `Merged cleanly as commit ${mergeResult.mergeCommitSha}.`,
        intentId: mergeIntent.intentId,
      });
      await transition("completed", "completed", mergeResult.summary);
      return buildResult({
        verified: true,
        merged: true,
      });
    } catch (error: unknown) {
      const message = `Merge threw after starting; git state requires reconciliation: ${formatErrorMessage(error)}`;
      await this.#writeAhead.markNeedsReconciliation(
        mergeIntent.intentId,
        message,
      );
      appendAttempt({
        attemptId: `attempt-${randomUUID()}`,
        attemptNumber: mergeAttemptNumber,
        stage: "merge",
        status: "needs_reconciliation",
        startedAt: mergeStartedAt,
        finishedAt: this.#now(),
        latencyMs: Math.max(0, this.#nowMs() - mergeStartMs),
        failureDiagnostics: message,
        intentId: mergeIntent.intentId,
      });
      pkg = {
        ...pkg,
        handoff: {
          ...pkg.handoff,
          verificationSummary: message,
          updatedAt: this.#now(),
        },
      };
      await transition("needs_reconciliation", "needs_reconciliation", message);
      return buildResult({
        verified: true,
        merged: false,
        errorMessage: message,
      });
    }
  }
}
