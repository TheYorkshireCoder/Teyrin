import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  assertBoundedInteger,
  assertNonEmptyString,
  assertNonNegativeFiniteNumber,
  findMissingRequiredFiles,
  formatErrorMessage,
  linkAbortSignal,
  mergeRequiredFiles,
  validateRequiredFiles,
} from "./boundary.js";
import {
  GoalRunNotFoundError,
  GoalRunStoreV1,
  InMemoryGoalRunPersistenceV1,
} from "./goal-store.js";
import {
  createModelRequestSpendGuard,
  isUnknownPricedRouteAllowed,
  roundUsd,
} from "./spend-guard.js";
import {
  DEFAULT_CLOUD_ESCALATIONS,
  DEFAULT_GOAL_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_GOAL_SESSION_TIMEOUT_MS,
  DEFAULT_LOCAL_REPAIR_ATTEMPTS,
  GOAL_RUN_STATE_V1_SCHEMA_VERSION,
  type GoalCampaignResumeOptionsV1,
  type GoalCampaignStartInputV1,
  type GoalCompletedStepSummaryV1,
  type GoalFinalVerificationV1,
  type GoalKeepAwakeHookV1,
  type GoalPendingCheckpointV1,
  type GoalPlanInputV1,
  type GoalPlanResultV1,
  type GoalRunStateV1,
  type GoalRunStatusV1,
  type GoalStepExecutionInputV1,
  type GoalStepExecutionResultV1,
  type GoalStepV1,
  type ModelRequestSpendGuardV1,
  type WorkPackageV1,
  type WorktreePrepareResultV1,
} from "./types.js";
import { createWorkPackageV1 } from "./validation.js";

const READ_ONLY_STEP_PATTERNS: readonly RegExp[] = [
  /\bread[- ]only\b/iu,
  /\b(?:do not|don't|never|must not)\s+(?:write|modify|change|edit|create)\s+(?:any\s+)?files?\b/iu,
  /\bno files? (?:are |is )?(?:modified|changed|written|created)\b/iu,
  /\bwithout (?:modifying|changing|writing|editing) (?:any )?files?\b/iu,
];

/**
 * Decides whether a planned goal step is read-only. The planner's explicit
 * flag wins; otherwise wording such as "read-only" or "do not write files" in
 * the title, description or acceptance criteria marks the step read-only, so
 * audit and investigation steps are not rejected for producing no diff.
 */
export function isReadOnlyGoalStep(step: {
  readonly title: string;
  readonly description: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly readOnly?: boolean;
}): boolean {
  if (typeof step.readOnly === "boolean") return step.readOnly;
  const text = [
    step.title,
    step.description,
    ...(step.acceptanceCriteria ?? []),
  ].join("\n");
  return READ_ONLY_STEP_PATTERNS.some((pattern) => pattern.test(text));
}

const RUNTIME_WORKTREE_SETUP_TITLE =
  /^(?:set up|create|prepare|initialize) (?:an? |the )?(?:isolated |orchestrate |git )*worktree(?: and (?:its |the )?(?:git )?branch)?[.!]?$/iu;

export interface GoalCampaignRunnerDependenciesV1 {
  readonly store?: GoalRunStoreV1;
  readonly now?: () => string;
  readonly nowMs?: () => number;
  readonly keepAwake?: GoalKeepAwakeHookV1;
  /** Maximum active time between deliberate owner starts or resumes. */
  readonly sessionTimeoutMs?: number;
  readonly estimatePlanSpendUsd?: number;
  readonly estimateStepSpendUsd?: number;
  readonly estimateFinalReviewSpendUsd?: number;
  /** Owner authorisation for metered routes whose price is unknown. */
  readonly allowUnknownPricedRoutes?: boolean;
  /** Owner per-provider authorisation for metered routes whose price is unknown. */
  readonly allowUnknownPricedProviders?: readonly string[];
  planSteps(
    input: GoalPlanInputV1,
    signal?: AbortSignal,
  ): Promise<GoalPlanResultV1>;
  prepareWorktree(
    input: {
      readonly goalRunId: string;
      readonly goal: string;
      readonly workspaceId: string;
      readonly baseBranch: string;
      readonly baseHeadSha?: string;
    },
    signal?: AbortSignal,
  ): Promise<WorktreePrepareResultV1>;
  runStep(
    input: GoalStepExecutionInputV1,
    signal?: AbortSignal,
  ): Promise<GoalStepExecutionResultV1>;
  commitStep?(
    input: {
      readonly state: GoalRunStateV1;
      readonly step: GoalStepV1;
      readonly stepIndex: number;
      recordPrepared(
        checkpoint: Omit<
          GoalPendingCheckpointV1,
          "stepId" | "verificationSummary"
        >,
      ): Promise<void>;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly commitSha?: string }>;
  recoverCheckpoint?(
    state: GoalRunStateV1,
    checkpoint: GoalPendingCheckpointV1,
    signal: AbortSignal,
  ): Promise<string | undefined>;
  verifyFinal?(
    state: GoalRunStateV1,
    signal: AbortSignal,
    spendGuard?: ModelRequestSpendGuardV1,
  ): Promise<GoalFinalVerificationV1 & { readonly spendUsd?: number }>;
  onStateChange?(state: GoalRunStateV1): void | Promise<void>;
}

interface ActiveGoalControl {
  readonly abortController: AbortController;
  action?: "pause" | "stop";
  reason?: string;
  completion?: Promise<GoalRunStateV1>;
}

function startGoalDeadline(
  control: ActiveGoalControl,
  timeoutMs: number,
): NodeJS.Timeout {
  return setTimeout(() => {
    if (control.abortController.signal.aborted) return;
    control.action = "pause";
    control.reason =
      "The unattended session reached its time limit. Resume to continue from the last saved step.";
    control.abortController.abort();
  }, timeoutMs).unref();
}

function buildFreshStepWorkPackage(
  state: GoalRunStateV1,
  step: GoalStepV1,
  stepIndex: number,
  completedSteps: readonly GoalCompletedStepSummaryV1[],
): WorkPackageV1 {
  const checklistText =
    completedSteps.length > 0
      ? completedSteps
          .map(
            (done) =>
              `- [x] ${done.title}${done.verificationSummary ? ` (${done.verificationSummary})` : ""}${done.commitSha ? ` [${done.commitSha.slice(0, 8)}]` : ""}`,
          )
          .join("\n")
      : "- (none yet)";
  const freshSummary = [
    `Goal: ${state.goal}`,
    `Completed steps (${completedSteps.length}/${state.steps.length}):\n${checklistText}`,
    `Current step (${stepIndex + 1}/${state.steps.length}): ${step.title}`,
    `Objective: ${step.description}`,
  ].join("\n\n");

  const verificationCommands =
    step.verificationCommands && step.verificationCommands.length > 0
      ? step.verificationCommands
      : (state.verificationCommands ?? []);

  return createWorkPackageV1({
    identity: {
      workPackageId: `${state.goalRunId}-${step.id}-a${step.attempts}`,
      taskId: state.taskId ?? `goal_task_${state.goalRunId}`,
      runId: state.runId ?? state.goalRunId,
      createdAt: state.updatedAt,
    },
    intent: {
      ownerGoal: state.goal,
      goal: `${step.title}: ${step.description}`,
      summary: freshSummary,
      acceptanceCriteria:
        step.acceptanceCriteria && step.acceptanceCriteria.length > 0
          ? step.acceptanceCriteria
          : [step.description || step.title],
      ...(step.targetFiles && step.targetFiles.length > 0
        ? { targetFiles: step.targetFiles }
        : {}),
      ...(step.requiredFiles && step.requiredFiles.length > 0
        ? { requiredFiles: step.requiredFiles }
        : {}),
    },
    context: {
      ...(state.projectId ? { projectId: state.projectId } : {}),
      workspaceId: state.workspaceId,
      baseBranch: state.baseBranch,
      baseHeadSha: state.baseHeadSha,
      worktreeBranch: state.worktreeBranch,
      worktreePath: state.worktreePath,
      classification: state.classification ?? "internal",
    },
    authority: {
      allowedTools: ["code.read", "code.edit", "code.replace", "code.test"],
      workerWritablePaths: state.workerWritablePaths ?? [],
      verifierProtectedPaths: state.verifierProtectedPaths ?? [],
      mergePolicy: "owner_approval_required",
    },
    execution: {
      maxLocalRepairAttempts:
        state.maxLocalRepairAttempts ?? DEFAULT_LOCAL_REPAIR_ATTEMPTS,
      allowCloudEscalation: state.allowCloudEscalation ?? false,
      maxCloudEscalations:
        state.maxCloudEscalations ?? DEFAULT_CLOUD_ESCALATIONS,
      maxSpendUsd: state.maxSpendUsd,
      spentUsd: state.spentUsd,
      maxWallClockMs: 0,
      runUntilComplete: true,
      ...(state.architectRoute ? { architectRoute: state.architectRoute } : {}),
      ...((state.localWorkerRoute ?? state.architectRoute)
        ? {
            localWorkerRoute: state.localWorkerRoute ?? state.architectRoute,
          }
        : {}),
      ...(state.cloudEscalationRoute
        ? { cloudEscalationRoute: state.cloudEscalationRoute }
        : {}),
      ...(state.localFallbackRoute
        ? { localFallbackRoute: state.localFallbackRoute }
        : {}),
    },
    verification: {
      commands: verificationCommands,
      requireDiff: step.readOnly !== true,
    },
  });
}

function findNextIncompleteStepIndex(steps: readonly GoalStepV1[]): number {
  return steps.findIndex(
    (step) => step.status !== "completed" && step.status !== "skipped",
  );
}

/**
 * Pure checkpointed multi-step Goal Engine for `"Run until complete"` mode.
 *
 * Persists `GoalRunStateV1` after every step transition, executes each step
 * with a fresh-context `WorkPackageV1`, enforces consecutive-failure stalling
 * and spend-cap safety rails, manages injectable `keepAwake` hooks, and stops
 * cleanly at `"awaiting_merge_approval"` without unattended merges or pushes.
 */
export class GoalCampaignRunnerV1 {
  readonly #deps: GoalCampaignRunnerDependenciesV1;
  readonly #store: GoalRunStoreV1;
  readonly #now: () => string;
  readonly #nowMs: () => number;
  readonly #active = new Map<string, ActiveGoalControl>();
  readonly #stepScope = new AsyncLocalStorage<string>();

  public constructor(deps: GoalCampaignRunnerDependenciesV1) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date().toISOString());
    this.#nowMs = deps.nowMs ?? (() => Date.now());
    this.#store =
      deps.store ??
      new GoalRunStoreV1(new InMemoryGoalRunPersistenceV1(), {
        now: this.#now,
      });
  }

  public get store(): GoalRunStoreV1 {
    return this.#store;
  }

  public async get(goalRunId: string): Promise<GoalRunStateV1 | undefined> {
    return this.#store.get(goalRunId);
  }

  public async list(): Promise<readonly GoalRunStateV1[]> {
    return this.#store.list();
  }

  async #persistAndNotify(state: GoalRunStateV1): Promise<GoalRunStateV1> {
    const saved = await this.#store.save(state);
    if (this.#deps.onStateChange) {
      await this.#deps.onStateChange(saved);
    }
    return saved;
  }

  public async start(input: GoalCampaignStartInputV1): Promise<GoalRunStateV1> {
    assertNonEmptyString(input.goal, "goal");
    assertNonEmptyString(input.workspaceId, "workspaceId");
    assertNonEmptyString(input.baseBranch, "baseBranch");
    const unlimitedBudget = input.unlimitedBudget === true;
    const maxSpendUsd = unlimitedBudget
      ? (input.maxSpendUsd ?? 0)
      : (input.maxSpendUsd ?? 1);
    assertNonNegativeFiniteNumber(maxSpendUsd, "maxSpendUsd");
    const maxConsecutiveFailures =
      input.maxConsecutiveFailures ?? DEFAULT_GOAL_MAX_CONSECUTIVE_FAILURES;
    assertBoundedInteger(
      maxConsecutiveFailures,
      1,
      20,
      "maxConsecutiveFailures",
    );

    const goalRunId = input.goalRunId ?? `goal_${randomUUID()}`;
    const ownerRequiredFiles = validateRequiredFiles(input.requiredFiles, {
      workerWritablePaths: input.workerWritablePaths,
      verifierProtectedPaths: input.verifierProtectedPaths,
      label: "campaign requiredFiles",
    });
    const createdAt = this.#now();
    const control: ActiveGoalControl = {
      abortController: new AbortController(),
    };
    const unlinkSignal = linkAbortSignal(input.signal, control.abortController);
    const deadline = startGoalDeadline(
      control,
      this.#deps.sessionTimeoutMs ?? DEFAULT_GOAL_SESSION_TIMEOUT_MS,
    );
    this.#active.set(goalRunId, control);

    const runPromise = (async (): Promise<GoalRunStateV1> => {
      let state: GoalRunStateV1 = {
        schemaVersion: GOAL_RUN_STATE_V1_SCHEMA_VERSION,
        goalRunId,
        goal: input.goal.trim(),
        workspaceId: input.workspaceId,
        baseBranch: input.baseBranch,
        baseHeadSha: "",
        worktreeBranch: "",
        worktreePath: "",
        runUntilComplete: true,
        status: "planning",
        steps: [],
        currentStepIndex: 0,
        elapsedMs: 0,
        spentUsd: 0,
        maxSpendUsd: roundUsd(maxSpendUsd),
        ...(unlimitedBudget ? { unlimitedBudget: true } : {}),
        consecutiveFailures: 0,
        maxConsecutiveFailures,
        createdAt,
        updatedAt: createdAt,
        ...(input.repoPath !== undefined ? { repoPath: input.repoPath } : {}),
        ...(input.projectId !== undefined
          ? { projectId: input.projectId }
          : {}),
        ...(input.conversationId !== undefined
          ? { conversationId: input.conversationId }
          : {}),
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.classification !== undefined
          ? { classification: input.classification }
          : {}),
        ...(input.verificationCommands !== undefined
          ? { verificationCommands: [...input.verificationCommands] }
          : {}),
        ...(input.workerWritablePaths !== undefined
          ? { workerWritablePaths: [...input.workerWritablePaths] }
          : {}),
        ...(input.verifierProtectedPaths !== undefined
          ? { verifierProtectedPaths: [...input.verifierProtectedPaths] }
          : {}),
        ...(ownerRequiredFiles !== undefined
          ? { requiredFiles: [...ownerRequiredFiles] }
          : {}),
        ...(input.allowCloudEscalation !== undefined
          ? { allowCloudEscalation: input.allowCloudEscalation }
          : {}),
        ...(input.maxLocalRepairAttempts !== undefined
          ? { maxLocalRepairAttempts: input.maxLocalRepairAttempts }
          : {}),
        ...(input.maxCloudEscalations !== undefined
          ? { maxCloudEscalations: input.maxCloudEscalations }
          : {}),
        ...(input.architectRoute !== undefined
          ? { architectRoute: { ...input.architectRoute } }
          : {}),
        ...(input.localWorkerRoute !== undefined
          ? { localWorkerRoute: { ...input.localWorkerRoute } }
          : {}),
        ...(input.cloudEscalationRoute !== undefined
          ? { cloudEscalationRoute: { ...input.cloudEscalationRoute } }
          : {}),
        ...(input.localFallbackRoute !== undefined
          ? { localFallbackRoute: { ...input.localFallbackRoute } }
          : {}),
      };

      const startMs = this.#nowMs();
      await this.#deps.keepAwake?.acquire(goalRunId);
      try {
        state = await this.#persistAndNotify(state);

        const preControl = this.#checkControl(control, input.signal);
        if (preControl) {
          state = await this.#persistAndNotify({
            ...state,
            status: preControl.status,
            pausedReason: preControl.reason,
            elapsedMs: Math.max(0, this.#nowMs() - startMs),
            updatedAt: this.#now(),
          });
          return state;
        }

        const worktree = await this.#deps.prepareWorktree(
          {
            goalRunId,
            goal: state.goal,
            workspaceId: state.workspaceId,
            baseBranch: state.baseBranch,
          },
          control.abortController.signal,
        );
        state = await this.#persistAndNotify({
          ...state,
          baseBranch: worktree.baseBranch,
          baseHeadSha: worktree.baseHeadSha,
          worktreeBranch: worktree.worktreeBranch,
          worktreePath: worktree.worktreePath,
          elapsedMs: Math.max(0, this.#nowMs() - startMs),
          updatedAt: this.#now(),
        });

        const estimatedPlanSpend =
          input.estimatePlanSpendUsd ?? this.#deps.estimatePlanSpendUsd ?? 0;
        if (
          !state.unlimitedBudget &&
          state.maxSpendUsd > 0 &&
          estimatedPlanSpend > 0 &&
          state.spentUsd + estimatedPlanSpend > state.maxSpendUsd
        ) {
          state = await this.#persistAndNotify({
            ...state,
            status: "budget_reached",
            pausedReason: `Spend cap reached ($${state.spentUsd.toFixed(2)} / $${state.maxSpendUsd.toFixed(2)}) before planning.`,
            elapsedMs: Math.max(0, this.#nowMs() - startMs),
            updatedAt: this.#now(),
          });
          return state;
        }

        const planGuard = createModelRequestSpendGuard({
          unbounded: state.unlimitedBudget === true,
          stageLimitUsd:
            estimatedPlanSpend > 0
              ? estimatedPlanSpend
              : isUnknownPricedRouteAllowed(
                    state.architectRoute?.providerId,
                    this.#deps.allowUnknownPricedRoutes,
                    this.#deps.allowUnknownPricedProviders,
                  )
                ? Math.max(0, roundUsd(state.maxSpendUsd - state.spentUsd))
                : 0,
          allowUnknownPricing: this.#deps.allowUnknownPricedRoutes ?? false,
          ...(this.#deps.allowUnknownPricedProviders
            ? {
                allowUnknownPricedProviders:
                  this.#deps.allowUnknownPricedProviders,
              }
            : {}),
          ...(state.architectRoute?.providerId
            ? { defaultProviderId: state.architectRoute.providerId }
            : {}),
        });
        const plan = await this.#deps.planSteps(
          {
            goalRunId,
            goal: state.goal,
            workspaceId: state.workspaceId,
            baseBranch: state.baseBranch,
            worktreeBranch: state.worktreeBranch,
            worktreePath: state.worktreePath,
            ...(ownerRequiredFiles !== undefined
              ? { requiredFiles: [...ownerRequiredFiles] }
              : {}),
            spendGuard: planGuard,
          },
          control.abortController.signal,
        );
        const planSpend =
          plan.actualSpendUsd ??
          (planGuard.spentUsd > 0 ? planGuard.spentUsd : estimatedPlanSpend);
        const planControl = this.#checkControl(control, input.signal);
        if (planControl) {
          state = await this.#persistAndNotify({
            ...state,
            status: planControl.status,
            pausedReason: planControl.reason,
            spentUsd: roundUsd(state.spentUsd + planSpend),
            elapsedMs: Math.max(0, this.#nowMs() - startMs),
            updatedAt: this.#now(),
          });
          return state;
        }

        // This worktree exists before the planner starts. A redundant opening
        // setup step cannot produce a source diff and should not reach a worker.
        const [firstStep, ...remainingSteps] = plan.steps;
        const plannedSteps =
          firstStep &&
          remainingSteps.length > 0 &&
          !firstStep.targetFiles?.length &&
          !firstStep.requiredFiles?.length &&
          !firstStep.verificationCommands?.length &&
          RUNTIME_WORKTREE_SETUP_TITLE.test(firstStep.title.trim())
            ? remainingSteps
            : plan.steps;
        const rawSteps =
          plannedSteps.length > 0
            ? plannedSteps
            : [
                {
                  id: "step-1",
                  title: state.goal.slice(0, 80),
                  description: state.goal,
                },
              ];
        const plannedCampaignRequiredFiles = validateRequiredFiles(
          plan.requiredFiles,
          {
            workerWritablePaths: state.workerWritablePaths,
            verifierProtectedPaths: state.verifierProtectedPaths,
            label: "plan requiredFiles",
          },
        );
        const mergedCampaignRequiredFiles = mergeRequiredFiles(
          ownerRequiredFiles,
          plannedCampaignRequiredFiles,
        );
        const steps: GoalStepV1[] = rawSteps.map((step, index) => {
          const stepId = step.id?.trim() || `step-${index + 1}`;
          const readOnly = isReadOnlyGoalStep(step);
          const validatedRequiredFiles = validateRequiredFiles(
            step.requiredFiles,
            {
              readOnly,
              workerWritablePaths: state.workerWritablePaths,
              verifierProtectedPaths: state.verifierProtectedPaths,
              label: `step "${stepId}" requiredFiles`,
            },
          );
          return {
            id: stepId,
            title: step.title.trim() || `Step ${index + 1}`,
            description: step.description.trim() || step.title.trim(),
            status: "pending",
            attempts: 0,
            ...(step.targetFiles && step.targetFiles.length > 0
              ? { targetFiles: [...step.targetFiles] }
              : {}),
            ...(validatedRequiredFiles && validatedRequiredFiles.length > 0
              ? { requiredFiles: [...validatedRequiredFiles] }
              : {}),
            ...(step.acceptanceCriteria && step.acceptanceCriteria.length > 0
              ? { acceptanceCriteria: [...step.acceptanceCriteria] }
              : {}),
            ...(step.verificationCommands &&
            step.verificationCommands.length > 0
              ? { verificationCommands: [...step.verificationCommands] }
              : {}),
            ...(step.dependencies && step.dependencies.length > 0
              ? { dependencies: [...step.dependencies] }
              : {}),
            ...(readOnly ? { readOnly: true } : {}),
          };
        });

        state = await this.#persistAndNotify({
          ...state,
          status: "running",
          steps,
          ...(mergedCampaignRequiredFiles !== undefined
            ? { requiredFiles: [...mergedCampaignRequiredFiles] }
            : {}),
          currentStepIndex: 0,
          spentUsd: roundUsd(state.spentUsd + planSpend),
          elapsedMs: Math.max(0, this.#nowMs() - startMs),
          updatedAt: this.#now(),
        });

        return await this.#executeLoop(state, control, startMs, {
          estimateStepSpendUsd: input.estimateStepSpendUsd,
          estimateFinalReviewSpendUsd: input.estimateFinalReviewSpendUsd,
          signal: input.signal,
        });
      } catch (error: unknown) {
        const ctrl = this.#checkControl(control, input.signal);
        const message = formatErrorMessage(error);
        const fallbackStatus: GoalRunStatusV1 = ctrl ? ctrl.status : "failed";
        state = await this.#persistAndNotify({
          ...state,
          status: fallbackStatus,
          ...(ctrl
            ? { pausedReason: ctrl.reason }
            : { lastError: message, pausedReason: message }),
          elapsedMs: Math.max(0, this.#nowMs() - startMs),
          updatedAt: this.#now(),
        });
        return state;
      } finally {
        clearTimeout(deadline);
        unlinkSignal();
        this.#active.delete(goalRunId);
        await this.#deps.keepAwake?.release(goalRunId);
      }
    })();

    control.completion = runPromise;
    return runPromise;
  }

  public async resume(
    goalRunId: string,
    options: GoalCampaignResumeOptionsV1 = {},
  ): Promise<GoalRunStateV1> {
    const existingActive = this.#active.get(goalRunId);
    if (existingActive?.completion) {
      return existingActive.completion;
    }

    const loaded = await this.#store.get(goalRunId, { reload: true });
    if (!loaded) {
      throw new GoalRunNotFoundError(goalRunId);
    }
    if (
      loaded.status === "completed" ||
      loaded.status === "cancelled" ||
      (loaded.status === "awaiting_merge_approval" &&
        (!this.#deps.verifyFinal ||
          (loaded.finalVerification?.passed &&
            loaded.finalVerification.commitSha)))
    ) {
      return loaded;
    }

    const control: ActiveGoalControl = {
      abortController: new AbortController(),
    };
    const unlinkSignal = linkAbortSignal(
      options.signal,
      control.abortController,
    );
    const deadline = startGoalDeadline(
      control,
      this.#deps.sessionTimeoutMs ?? DEFAULT_GOAL_SESSION_TIMEOUT_MS,
    );
    this.#active.set(goalRunId, control);

    const runPromise = (async (): Promise<GoalRunStateV1> => {
      const baseElapsedMs = loaded.elapsedMs;
      const startMs = this.#nowMs();
      const updatedMaxSpend =
        options.maxSpendUsd !== undefined
          ? roundUsd(options.maxSpendUsd)
          : loaded.maxSpendUsd;
      const unlimitedBudget =
        options.maxSpendUsd !== undefined
          ? false
          : loaded.unlimitedBudget === true;

      // Reset any step left mid-flight as "running" during a crash back to "pending".
      const recoveredSteps: GoalStepV1[] = loaded.steps.map((step) =>
        step.status === "running"
          ? { ...step, status: "pending" as const }
          : step,
      );
      const nextIndex = findNextIncompleteStepIndex(recoveredSteps);

      const baseState: GoalRunStateV1 = {
        ...loaded,
        status: "running",
        steps: recoveredSteps,
        currentStepIndex: nextIndex >= 0 ? nextIndex : recoveredSteps.length,
        maxSpendUsd: updatedMaxSpend,
        unlimitedBudget,
        consecutiveFailures: 0,
        updatedAt: this.#now(),
      };
      const mutableState = { ...baseState } as {
        pausedReason?: string;
        lastError?: string;
      };
      delete mutableState.pausedReason;
      delete mutableState.lastError;
      let state: GoalRunStateV1 = mutableState as GoalRunStateV1;

      await this.#deps.keepAwake?.acquire(goalRunId);
      try {
        if (loaded.pendingCheckpoint && this.#deps.recoverCheckpoint) {
          const pending = loaded.pendingCheckpoint;
          const recoveredSha = await this.#deps.recoverCheckpoint(
            loaded,
            pending,
            control.abortController.signal,
          );
          delete (state as { pendingCheckpoint?: GoalPendingCheckpointV1 })
            .pendingCheckpoint;
          if (recoveredSha) {
            state = {
              ...state,
              steps: state.steps.map((step) =>
                step.id === pending.stepId
                  ? {
                      ...step,
                      status: "completed",
                      commitSha: recoveredSha,
                      ...(pending.verificationSummary
                        ? { verificationSummary: pending.verificationSummary }
                        : {}),
                    }
                  : step,
              ),
            };
          }
        }
        state = await this.#persistAndNotify(state);
        return await this.#executeLoop(state, control, startMs, {
          baseElapsedMs,
          estimateStepSpendUsd: options.estimateStepSpendUsd,
          estimateFinalReviewSpendUsd: options.estimateFinalReviewSpendUsd,
          signal: options.signal,
        });
      } catch (error: unknown) {
        const ctrl = this.#checkControl(control, options.signal);
        const message = formatErrorMessage(error);
        state = await this.#persistAndNotify({
          ...state,
          status: ctrl ? ctrl.status : "failed",
          ...(ctrl
            ? { pausedReason: ctrl.reason }
            : { lastError: message, pausedReason: message }),
          elapsedMs: baseElapsedMs + Math.max(0, this.#nowMs() - startMs),
          updatedAt: this.#now(),
        });
        return state;
      } finally {
        clearTimeout(deadline);
        unlinkSignal();
        this.#active.delete(goalRunId);
        await this.#deps.keepAwake?.release(goalRunId);
      }
    })();

    control.completion = runPromise;
    return runPromise;
  }

  public async pause(
    goalRunId: string,
    reason = "Paused by owner.",
  ): Promise<GoalRunStateV1> {
    const active = this.#active.get(goalRunId);
    if (active) {
      active.action = "pause";
      active.reason = reason;
      active.abortController.abort();
      if (this.#stepScope.getStore() !== goalRunId && active.completion) {
        return active.completion;
      }
      const currentInStep = await this.#store.get(goalRunId);
      if (currentInStep) {
        return {
          ...currentInStep,
          status: "paused",
          pausedReason: reason,
        };
      }
    }
    const current = await this.#store.get(goalRunId, { reload: true });
    if (!current) {
      throw new GoalRunNotFoundError(goalRunId);
    }
    if (
      current.status === "completed" ||
      current.status === "cancelled" ||
      current.status === "awaiting_merge_approval"
    ) {
      return current;
    }
    const paused = await this.#persistAndNotify({
      ...current,
      status: "paused",
      pausedReason: reason,
      steps: current.steps.map((step) =>
        step.status === "running"
          ? { ...step, status: "pending" as const }
          : step,
      ),
      updatedAt: this.#now(),
    });
    await this.#deps.keepAwake?.release(goalRunId);
    return paused;
  }

  public async stop(
    goalRunId: string,
    reason = "Stopped by owner.",
  ): Promise<GoalRunStateV1> {
    const active = this.#active.get(goalRunId);
    if (active) {
      active.action = "stop";
      active.reason = reason;
      active.abortController.abort();
      if (this.#stepScope.getStore() !== goalRunId && active.completion) {
        return active.completion;
      }
      const currentInStep = await this.#store.get(goalRunId);
      if (currentInStep) {
        return {
          ...currentInStep,
          status: "cancelled",
          pausedReason: reason,
        };
      }
    }
    const current = await this.#store.get(goalRunId, { reload: true });
    if (!current) {
      throw new GoalRunNotFoundError(goalRunId);
    }
    if (current.status === "completed" || current.status === "cancelled") {
      return current;
    }
    const stopped = await this.#persistAndNotify({
      ...current,
      status: "cancelled",
      pausedReason: reason,
      steps: current.steps.map((step) =>
        step.status === "running"
          ? { ...step, status: "pending" as const }
          : step,
      ),
      updatedAt: this.#now(),
    });
    await this.#deps.keepAwake?.release(goalRunId);
    return stopped;
  }

  #checkControl(
    control: ActiveGoalControl,
    externalSignal?: AbortSignal,
  ):
    | {
        readonly status: "paused" | "cancelled";
        readonly reason: string;
      }
    | undefined {
    if (control.action === "pause") {
      return {
        status: "paused",
        reason: control.reason ?? "Paused by owner.",
      };
    }
    if (control.action === "stop" || externalSignal?.aborted) {
      return {
        status: "cancelled",
        reason: control.reason ?? "Stopped by owner.",
      };
    }
    return undefined;
  }

  async #executeLoop(
    initialState: GoalRunStateV1,
    control: ActiveGoalControl,
    startMs: number,
    options: {
      readonly baseElapsedMs?: number;
      readonly estimateStepSpendUsd?: number;
      readonly estimateFinalReviewSpendUsd?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<GoalRunStateV1> {
    const baseElapsedMs = options.baseElapsedMs ?? 0;
    const elapsedNow = (): number =>
      baseElapsedMs + Math.max(0, this.#nowMs() - startMs);
    let state = initialState;

    while (true) {
      const ctrlBefore = this.#checkControl(control, options.signal);
      if (ctrlBefore) {
        return this.#persistAndNotify({
          ...state,
          status: ctrlBefore.status,
          pausedReason: ctrlBefore.reason,
          elapsedMs: elapsedNow(),
          updatedAt: this.#now(),
        });
      }

      const nextIndex = findNextIncompleteStepIndex(state.steps);
      if (nextIndex === -1) {
        if (this.#deps.verifyFinal) {
          const estimatedFinalReview =
            options.estimateFinalReviewSpendUsd ??
            this.#deps.estimateFinalReviewSpendUsd ??
            0;
          if (
            !state.unlimitedBudget &&
            state.maxSpendUsd > 0 &&
            estimatedFinalReview > 0 &&
            roundUsd(state.spentUsd + estimatedFinalReview) > state.maxSpendUsd
          ) {
            return this.#persistAndNotify({
              ...state,
              status: "budget_reached",
              pausedReason: `Spend cap reached ($${state.spentUsd.toFixed(2)} / $${state.maxSpendUsd.toFixed(2)}) before the final review.`,
              elapsedMs: elapsedNow(),
              updatedAt: this.#now(),
            });
          }
          const finalReviewGuard = createModelRequestSpendGuard({
            unbounded: state.unlimitedBudget === true,
            stageLimitUsd:
              estimatedFinalReview > 0
                ? estimatedFinalReview
                : isUnknownPricedRouteAllowed(
                      state.architectRoute?.providerId,
                      this.#deps.allowUnknownPricedRoutes,
                      this.#deps.allowUnknownPricedProviders,
                    )
                  ? Math.max(0, roundUsd(state.maxSpendUsd - state.spentUsd))
                  : 0,
            allowUnknownPricing: this.#deps.allowUnknownPricedRoutes ?? false,
            ...(this.#deps.allowUnknownPricedProviders
              ? {
                  allowUnknownPricedProviders:
                    this.#deps.allowUnknownPricedProviders,
                }
              : {}),
            ...(state.architectRoute?.providerId
              ? { defaultProviderId: state.architectRoute.providerId }
              : {}),
          });
          const { spendUsd: reportedFinalSpend, ...rawFinalVerification } =
            await this.#deps
              .verifyFinal(
                state,
                control.abortController.signal,
                finalReviewGuard,
              )
              .catch((error: unknown) => ({
                passed: false,
                summary: `Final verification could not complete: ${formatErrorMessage(error)}`,
                checks: [],
                spendUsd: estimatedFinalReview,
              }));
          const allRequiredFiles =
            mergeRequiredFiles(
              state.requiredFiles,
              ...state.steps
                .filter((step) => step.readOnly !== true)
                .map((step) => step.requiredFiles),
            ) ?? [];
          let finalVerification: GoalFinalVerificationV1 = rawFinalVerification;
          if (finalVerification.passed && allRequiredFiles.length > 0) {
            const missing = findMissingRequiredFiles(
              allRequiredFiles,
              finalVerification.changedFiles ?? [],
            );
            if (missing.length > 0) {
              finalVerification = {
                ...finalVerification,
                passed: false,
                summary: `Final verification refused: the verified change did not touch required file(s): ${missing.join(", ")}.`,
              };
            }
          }
          const spendUsd =
            reportedFinalSpend ??
            (finalReviewGuard.spentUsd > 0
              ? finalReviewGuard.spentUsd
              : estimatedFinalReview);
          state = {
            ...state,
            spentUsd: roundUsd(state.spentUsd + spendUsd),
            finalVerification,
          };
          const interrupted = this.#checkControl(control, options.signal);
          if (!finalVerification.passed || interrupted) {
            return this.#persistAndNotify({
              ...state,
              status: interrupted?.status ?? "stalled",
              pausedReason: interrupted?.reason ?? finalVerification.summary,
              elapsedMs: elapsedNow(),
              updatedAt: this.#now(),
            });
          }
        }
        const clean = { ...state } as {
          pausedReason?: string;
          lastError?: string;
        };
        delete clean.pausedReason;
        delete clean.lastError;
        return this.#persistAndNotify({
          ...(clean as GoalRunStateV1),
          status:
            this.#deps.verifyFinal && !state.finalVerification?.commitSha
              ? "completed"
              : "awaiting_merge_approval",
          currentStepIndex: state.steps.length,
          consecutiveFailures: 0,
          elapsedMs: elapsedNow(),
          updatedAt: this.#now(),
        });
      }

      const estimatedStepSpend =
        options.estimateStepSpendUsd ?? this.#deps.estimateStepSpendUsd ?? 0;
      if (
        !state.unlimitedBudget &&
        state.maxSpendUsd > 0 &&
        (state.spentUsd >= state.maxSpendUsd ||
          (estimatedStepSpend > 0 &&
            roundUsd(state.spentUsd + estimatedStepSpend) > state.maxSpendUsd))
      ) {
        return this.#persistAndNotify({
          ...state,
          status: "budget_reached",
          currentStepIndex: nextIndex,
          pausedReason: `Spend cap reached ($${state.spentUsd.toFixed(2)} / $${state.maxSpendUsd.toFixed(2)}). Increase your spend limit or review completed steps.`,
          elapsedMs: elapsedNow(),
          updatedAt: this.#now(),
        });
      }

      const currentStep = state.steps[nextIndex]!;
      const runningStep: GoalStepV1 = {
        ...currentStep,
        status: "running",
        attempts: currentStep.attempts + 1,
      };
      const runningSteps = state.steps.map((s, idx) =>
        idx === nextIndex ? runningStep : s,
      );
      state = await this.#persistAndNotify({
        ...state,
        status: "running",
        currentStepIndex: nextIndex,
        steps: runningSteps,
        elapsedMs: elapsedNow(),
        updatedAt: this.#now(),
      });

      const completedSummaries: GoalCompletedStepSummaryV1[] = state.steps
        .filter((s) => s.status === "completed")
        .map((s) => ({
          id: s.id,
          title: s.title,
          ...(s.verificationSummary !== undefined
            ? { verificationSummary: s.verificationSummary }
            : {}),
          ...(s.commitSha !== undefined ? { commitSha: s.commitSha } : {}),
        }));

      const stepWorkPackage = buildFreshStepWorkPackage(
        state,
        runningStep,
        nextIndex,
        completedSummaries,
      );

      let stepResult: GoalStepExecutionResultV1;
      try {
        stepResult = await this.#stepScope.run(state.goalRunId, () =>
          this.#deps.runStep(
            {
              state,
              goalRunId: state.goalRunId,
              goal: state.goal,
              completedSteps: completedSummaries,
              step: runningStep,
              stepIndex: nextIndex,
              totalSteps: state.steps.length,
              workPackage: stepWorkPackage,
            },
            control.abortController.signal,
          ),
        );
      } catch (error: unknown) {
        const ctrlOnThrow = this.#checkControl(control, options.signal);
        if (ctrlOnThrow) {
          return this.#persistAndNotify({
            ...state,
            status: ctrlOnThrow.status,
            pausedReason: ctrlOnThrow.reason,
            steps: state.steps.map((s, idx) =>
              idx === nextIndex ? { ...runningStep, status: "pending" } : s,
            ),
            elapsedMs: elapsedNow(),
            updatedAt: this.#now(),
          });
        }
        stepResult = {
          passed: false,
          errorMessage: formatErrorMessage(error),
        };
      }

      if (
        stepResult.passed &&
        runningStep.readOnly !== true &&
        runningStep.requiredFiles &&
        runningStep.requiredFiles.length > 0
      ) {
        const stepChangedFiles =
          stepResult.changedFiles ??
          stepResult.workPackage?.handoff.attempts.at(-1)?.changedFiles ??
          [];
        const missing = findMissingRequiredFiles(
          runningStep.requiredFiles,
          stepChangedFiles,
        );
        if (missing.length > 0) {
          stepResult = {
            ...stepResult,
            passed: false,
            errorMessage: `Step "${runningStep.id}" did not touch required file(s): ${missing.join(", ")}.`,
          };
        }
      }

      const nextSpentUsd = roundUsd(
        state.spentUsd +
          (stepResult.spentUsd ??
            (estimatedStepSpend > 0 ? estimatedStepSpend : 0)),
      );
      const ctrlAfter = this.#checkControl(control, options.signal);
      if (ctrlAfter && !stepResult.passed) {
        return this.#persistAndNotify({
          ...state,
          status: ctrlAfter.status,
          pausedReason: ctrlAfter.reason,
          spentUsd: nextSpentUsd,
          steps: state.steps.map((s, idx) =>
            idx === nextIndex ? { ...runningStep, status: "pending" } : s,
          ),
          elapsedMs: elapsedNow(),
          updatedAt: this.#now(),
        });
      }

      if (stepResult.passed) {
        let commitSha: string | undefined;
        if (this.#deps.commitStep) {
          try {
            const committed = await this.#deps.commitStep(
              {
                state,
                step: runningStep,
                stepIndex: nextIndex,
                recordPrepared: async (checkpoint) => {
                  state = await this.#persistAndNotify({
                    ...state,
                    pendingCheckpoint: {
                      ...checkpoint,
                      stepId: runningStep.id,
                      ...(stepResult.verificationSummary
                        ? {
                            verificationSummary: stepResult.verificationSummary,
                          }
                        : {}),
                    },
                    spentUsd: nextSpentUsd,
                    elapsedMs: elapsedNow(),
                    updatedAt: this.#now(),
                  });
                },
              },
              control.abortController.signal,
            );
            commitSha = committed.commitSha;
          } catch (error) {
            const interruption = this.#checkControl(control, options.signal);
            return this.#persistAndNotify({
              ...state,
              status: interruption?.status ?? "stalled",
              pausedReason:
                interruption?.reason ??
                `Checkpoint could not complete: ${formatErrorMessage(error)}`,
              spentUsd: nextSpentUsd,
              elapsedMs: elapsedNow(),
              updatedAt: this.#now(),
            });
          }
        }
        const stepWithoutErr = { ...runningStep } as { lastError?: string };
        delete stepWithoutErr.lastError;
        const completedStep: GoalStepV1 = {
          ...(stepWithoutErr as GoalStepV1),
          status: "completed",
          ...(commitSha ? { commitSha } : {}),
          ...(stepResult.verificationSummary !== undefined
            ? { verificationSummary: stepResult.verificationSummary }
            : {}),
        };
        const nextSteps = state.steps.map((s, idx) =>
          idx === nextIndex ? completedStep : s,
        );
        const nextPendingIndex = findNextIncompleteStepIndex(nextSteps);
        state = {
          ...state,
          steps: nextSteps,
          currentStepIndex:
            nextPendingIndex >= 0 ? nextPendingIndex : nextSteps.length,
          spentUsd: nextSpentUsd,
          consecutiveFailures: 0,
          elapsedMs: elapsedNow(),
          updatedAt: this.#now(),
        };
        delete (state as { pendingCheckpoint?: GoalPendingCheckpointV1 })
          .pendingCheckpoint;

        if (ctrlAfter) {
          return this.#persistAndNotify({
            ...state,
            status: ctrlAfter.status,
            pausedReason: ctrlAfter.reason,
          });
        }

        if (
          !state.unlimitedBudget &&
          nextPendingIndex >= 0 &&
          state.maxSpendUsd > 0 &&
          nextSpentUsd >= state.maxSpendUsd
        ) {
          return this.#persistAndNotify({
            ...state,
            status: "budget_reached",
            pausedReason: `Spend cap reached ($${nextSpentUsd.toFixed(2)} / $${state.maxSpendUsd.toFixed(2)}). Increase your spend limit or review completed steps.`,
          });
        }

        state = await this.#persistAndNotify(state);
        continue;
      }

      // Step did not pass verification.
      const failureMessage =
        stepResult.errorMessage ??
        stepResult.verificationSummary ??
        "Step verification did not pass.";

      if (
        !state.unlimitedBudget &&
        (stepResult.budgetReached ||
          (state.maxSpendUsd > 0 && nextSpentUsd >= state.maxSpendUsd))
      ) {
        const failedStep: GoalStepV1 = {
          ...runningStep,
          status: "failed",
          lastError: failureMessage,
          ...(stepResult.verificationSummary !== undefined
            ? { verificationSummary: stepResult.verificationSummary }
            : {}),
        };
        return this.#persistAndNotify({
          ...state,
          status: "budget_reached",
          spentUsd: nextSpentUsd,
          steps: state.steps.map((s, idx) =>
            idx === nextIndex ? failedStep : s,
          ),
          pausedReason: `Spend cap reached ($${nextSpentUsd.toFixed(2)} / $${state.maxSpendUsd.toFixed(2)}).`,
          lastError: failureMessage,
          elapsedMs: elapsedNow(),
          updatedAt: this.#now(),
        });
      }

      const consecutiveFailures = state.consecutiveFailures + 1;
      const failedStep: GoalStepV1 = {
        ...runningStep,
        status: "failed",
        lastError: failureMessage,
        ...(stepResult.verificationSummary !== undefined
          ? { verificationSummary: stepResult.verificationSummary }
          : {}),
      };
      const updatedSteps = state.steps.map((s, idx) =>
        idx === nextIndex ? failedStep : s,
      );

      if (
        stepResult.setupRequired ||
        consecutiveFailures >= state.maxConsecutiveFailures
      ) {
        return this.#persistAndNotify({
          ...state,
          status: "stalled",
          spentUsd: nextSpentUsd,
          consecutiveFailures: stepResult.setupRequired
            ? state.consecutiveFailures
            : consecutiveFailures,
          steps: updatedSteps,
          pausedReason: stepResult.setupRequired
            ? failureMessage
            : `Paused after ${consecutiveFailures} consecutive step failures: ${failureMessage}`,
          lastError: failureMessage,
          elapsedMs: elapsedNow(),
          updatedAt: this.#now(),
        });
      }

      state = await this.#persistAndNotify({
        ...state,
        status: "running",
        spentUsd: nextSpentUsd,
        consecutiveFailures,
        steps: updatedSteps,
        lastError: failureMessage,
        elapsedMs: elapsedNow(),
        updatedAt: this.#now(),
      });
    }
  }
}
