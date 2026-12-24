import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import type * as TaskRuntimeModule from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};

import type { ToolWriteGateV1 } from "../connector-tools.js";
import type { HostGit, HostGitAuthorV1 } from "../host-git.js";
import type { ModelScorecardStoreV1 } from "../model-scorecard.js";
import {
  ToolWriteGate,
  type ToolApprovalDecisionV1,
  type ToolApprovalPreferencesV1,
  type ToolApproverV1,
} from "../tool-approval.js";
import type { VerificationBaselineV1 } from "../verification-baseline.js";
import {
  collectWorktreeReviewDiff,
  commitVerifiedStepInWorktree,
  computeGitChangedFiles,
  executePolicyGatedMerge,
  prepareGitWorktree,
  resolveGitCurrentBranch,
  resolveGitHeadSha,
} from "./git-worktree.js";
import {
  loadTaskRuntime,
  RECHECK_GOAL_BEFORE_MERGING,
  type ArchitectReviewRunnerV1,
  type DesktopGoalCampaignResumeInputV1,
  type DesktopGoalCampaignRunInputV1,
  type DesktopGoalCampaignRunOutputV1,
  type DesktopGoalRunAdaptersFactoryV1,
  type DesktopOrchestratorMergeGateConfigV1,
  type DesktopParallelCampaignRunInputV1,
  type OrchestrationSummaryViewV1,
  type OrchestratorKeepAwakeV1,
  type TrustedVerifierCommandRunnerV1,
} from "./types.js";
import {
  applyArchitectReview,
  enrichWorkerResult,
  recordVerificationBaseline,
  resolveScopedWorkPackageVerification,
  runIndependentVerifier,
  runTrustedStepVerifier,
  trustedVerificationCommands,
} from "./verifier-runner.js";
import {
  mapGoalRunToSummaryViewV1,
  mapWorkPackageToSummaryViewV1,
  OrchestrationAgentTracker,
  parallelGoalView,
  publishParallelGoal,
} from "./views.js";

export interface GoalRuntimeContextV1 {
  readonly hostGit: HostGit;
  readonly scorecard?: ModelScorecardStoreV1;
  readonly keepAwake?: OrchestratorKeepAwakeV1;
  readonly now?: () => string;
  readonly nowMs?: () => number;
  readonly provisionWorktreeDependencies?: (
    worktreePath: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly verificationBaselines: Map<string, VerificationBaselineV1>;
  readonly activeGoalRunners: Map<
    string,
    TaskRuntimeModule.GoalCampaignRunnerV1
  >;
  readonly activeParallelRuns: Map<
    string,
    TaskRuntimeModule.ParallelCampaignRunnerV1
  >;
  readonly externalGoalRuns: Map<
    string,
    {
      state: TaskRuntimeModule.GoalRunStateV1;
      abort?: () => void;
    }
  >;
  readonly mergingGoals: Set<string>;
  readonly goalStateListeners: Set<
    (
      state: TaskRuntimeModule.GoalRunStateV1,
      summary: OrchestrationSummaryViewV1,
    ) => void
  >;
  readonly defaultGoalRunAdaptersFactory?: DesktopGoalRunAdaptersFactoryV1;
  isReconciledOnStartup(): boolean;
  reconcileOnStartup(): Promise<
    readonly TaskRuntimeModule.WriteAheadIntentV1[]
  >;
  getGoalRunStore(): Promise<TaskRuntimeModule.GoalRunStoreV1>;
  getWriteAheadStore(): Promise<TaskRuntimeModule.OrchestrationWriteAheadStoreV1>;
  getParallelRunStore(): Promise<TaskRuntimeModule.ParallelRunStoreV1>;
  getParallelRun(
    runId: string,
  ): Promise<TaskRuntimeModule.ParallelRunStateV1 | undefined>;
  runParallelCampaign(
    input: DesktopParallelCampaignRunInputV1,
  ): Promise<TaskRuntimeModule.ParallelRunStateV1>;
  recordExternalGoalRunState(
    state: TaskRuntimeModule.GoalRunStateV1,
    summary?: OrchestrationSummaryViewV1,
    abort?: () => void,
  ): void;
}

export function buildGoalRunnerImpl(
  ctx: GoalRuntimeContextV1,
  input: {
    readonly taskRuntime: typeof TaskRuntimeModule;
    readonly goalStore: TaskRuntimeModule.GoalRunStoreV1;
    readonly writeAheadStore: TaskRuntimeModule.OrchestrationWriteAheadStoreV1;
    readonly resolvedRepo: string;
    readonly planSteps?: DesktopGoalCampaignRunInputV1["planSteps"];
    readonly estimatePlanSpendUsd?: number;
    readonly estimateStepSpendUsd?: number;
    readonly estimateFinalReviewSpendUsd?: number;
    readonly allowUnknownPricedRoutes?: boolean;
    readonly allowUnknownPricedProviders?: readonly string[];
    readonly estimatedArchitectSpendUsd?: number | null;
    readonly estimatedLocalWorkerSpendUsd?: number | null;
    readonly estimatedVerifierSpendUsd?: number | null;
    readonly estimatedCloudEscalationSpendUsd?: number | null;
    readonly runLocalWorker: DesktopGoalCampaignRunInputV1["runLocalWorker"];
    readonly runCloudEscalation?: DesktopGoalCampaignRunInputV1["runCloudEscalation"];
    readonly verifierCommandRunner?: TrustedVerifierCommandRunnerV1;
    readonly runVerifier?: DesktopGoalCampaignRunInputV1["runVerifier"];
    readonly verifierTimeoutMs?: number;
    /** The architect checks the verified diff against the goal before merge. */
    readonly runArchitectReview?: ArchitectReviewRunnerV1;
    readonly author?: HostGitAuthorV1;
    readonly onSummaryUpdated?: DesktopGoalCampaignRunInputV1["onSummaryUpdated"];
    readonly agentTracker: OrchestrationAgentTracker;
  },
): {
  readonly runner: TaskRuntimeModule.GoalCampaignRunnerV1;
  readonly getLatestStepSummary: () => OrchestrationSummaryViewV1 | undefined;
  readonly dispose: () => void;
} {
  let latestGoalState: TaskRuntimeModule.GoalRunStateV1 | undefined;
  let latestStepSummary: OrchestrationSummaryViewV1 | undefined;
  const emitGoalState = async (
    state: TaskRuntimeModule.GoalRunStateV1,
  ): Promise<void> => {
    latestGoalState = state;
    input.agentTracker.syncFromGoalState(state);
    const summary = mapGoalRunToSummaryViewV1(
      state,
      latestStepSummary,
      input.agentTracker.snapshot(),
    );
    for (const listener of ctx.goalStateListeners) {
      try {
        listener(state, summary);
      } catch {
        // Listeners must not break goal state persistence.
      }
    }
    if (input.onSummaryUpdated) {
      await input.onSummaryUpdated(summary, state);
    }
  };
  const unsubscribeTracker = input.agentTracker.subscribe(() => {
    if (!latestGoalState) return;
    const summary = mapGoalRunToSummaryViewV1(
      latestGoalState,
      latestStepSummary,
      input.agentTracker.snapshot(),
    );
    for (const listener of ctx.goalStateListeners) {
      try {
        listener(latestGoalState, summary);
      } catch {
        // Ignore listener errors.
      }
    }
    if (input.onSummaryUpdated) {
      void Promise.resolve(
        input.onSummaryUpdated(summary, latestGoalState),
      ).catch(() => undefined);
    }
  });

  const runner = new input.taskRuntime.GoalCampaignRunnerV1({
    store: input.goalStore,
    ...(ctx.now ? { now: ctx.now } : {}),
    ...(ctx.nowMs ? { nowMs: ctx.nowMs } : {}),
    ...(input.estimatePlanSpendUsd !== undefined
      ? { estimatePlanSpendUsd: input.estimatePlanSpendUsd }
      : {}),
    ...(input.estimateStepSpendUsd !== undefined
      ? { estimateStepSpendUsd: input.estimateStepSpendUsd }
      : {}),
    ...(input.estimateFinalReviewSpendUsd !== undefined
      ? { estimateFinalReviewSpendUsd: input.estimateFinalReviewSpendUsd }
      : {}),
    ...(input.allowUnknownPricedRoutes !== undefined
      ? { allowUnknownPricedRoutes: input.allowUnknownPricedRoutes }
      : {}),
    ...(input.allowUnknownPricedProviders !== undefined
      ? { allowUnknownPricedProviders: input.allowUnknownPricedProviders }
      : {}),
    ...(ctx.keepAwake
      ? {
          keepAwake: {
            acquire: (goalRunId) => ctx.keepAwake!.acquire(goalRunId),
            release: (goalRunId) => ctx.keepAwake!.release(goalRunId),
          },
        }
      : {}),
    prepareWorktree: (wtInput, signal) =>
      prepareGitWorktree({
        hostGit: ctx.hostGit,
        repoPath: input.resolvedRepo,
        workPackageId: wtInput.goalRunId,
        baseBranch: wtInput.baseBranch,
        ...(signal ? { signal } : {}),
        ...(ctx.provisionWorktreeDependencies
          ? { provisionDependencies: ctx.provisionWorktreeDependencies }
          : {}),
      }),
    planSteps:
      input.planSteps ??
      (async (planInput) => ({
        steps: [
          {
            id: "step-1",
            title: planInput.goal.slice(0, 80),
            description: planInput.goal,
          },
        ],
      })),
    verifyFinal: async (state, signal, spendGuard) => {
      const unavailable = (summary: string) => ({
        passed: false,
        summary,
        checks: [],
      });
      if (
        state.steps.length === 0 ||
        state.steps.some((step) => step.status !== "completed")
      ) {
        return unavailable(
          "Final verification requires all planned steps to complete.",
        );
      }
      const commit = state.steps.at(-1)?.commitSha;
      const gitOptions = {
        safeDirectories: [input.resolvedRepo, state.worktreePath],
        signal,
      };
      const checkRefs = async () => {
        const [head, base, status] = await Promise.all([
          resolveGitHeadSha(ctx.hostGit, state.worktreePath, undefined, signal),
          resolveGitHeadSha(
            ctx.hostGit,
            input.resolvedRepo,
            state.baseBranch,
            signal,
          ),
          ctx.hostGit.runLocalGit(
            state.worktreePath,
            ["status", "--porcelain=v1", "-uall"],
            gitOptions,
          ),
        ]);
        return Boolean(
          commit &&
          head === commit &&
          base === state.baseHeadSha &&
          status.exitCode === 0 &&
          !status.truncated &&
          !status.output.trim(),
        );
      };
      if (!(await checkRefs())) {
        return unavailable(
          "The checked-out branch, base branch or worktree changed. Inspect the worktree before accepting this goal.",
        );
      }
      if (state.spentUsd >= state.maxSpendUsd && state.maxSpendUsd > 0) {
        return unavailable(
          "The goal reached its spend limit before final verification.",
        );
      }
      const allRequiredFiles =
        input.taskRuntime.mergeRequiredFiles(
          state.requiredFiles,
          ...state.steps
            .filter((step) => step.readOnly !== true)
            .map((step) => step.requiredFiles),
        ) ?? [];
      if (
        commit === state.baseHeadSha &&
        state.steps.every((step) => step.readOnly)
      ) {
        if (allRequiredFiles.length > 0) {
          return unavailable(
            `The verified change did not touch required file(s): ${allRequiredFiles.join(", ")}.`,
          );
        }
        return {
          passed: true,
          summary: "Read-only goal complete. No changes to merge.",
          changedFiles: [],
          checks: [],
        };
      }
      const observed = await computeGitChangedFiles({
        hostGit: ctx.hostGit,
        worktreePath: state.worktreePath,
        baseHeadSha: state.baseHeadSha,
        repoPath: input.resolvedRepo,
        requireComplete: true,
        signal,
      });
      if (observed.changedFiles.length === 0 || !commit) {
        return unavailable("Git shows no combined change for this goal.");
      }
      if (allRequiredFiles.length > 0) {
        const missingRequired = input.taskRuntime.findMissingRequiredFiles(
          allRequiredFiles,
          observed.changedFiles,
        );
        if (missingRequired.length > 0) {
          return unavailable(
            `The verified change did not touch required file(s): ${missingRequired.join(", ")}.`,
          );
        }
      }
      const plannerCommands = trustedVerificationCommands(
        state.steps.flatMap((step) => step.verificationCommands ?? []),
      );
      const initialPkg = input.taskRuntime.createWorkPackageV1({
        identity: {
          workPackageId: `${state.goalRunId}-final`,
          taskId: state.taskId ?? `goal_task_${state.goalRunId}`,
          runId: state.runId ?? state.goalRunId,
        },
        intent: {
          goal: state.goal,
          acceptanceCriteria: state.steps.flatMap(
            (step) => step.acceptanceCriteria ?? [],
          ),
          ...(allRequiredFiles.length > 0
            ? { requiredFiles: allRequiredFiles }
            : {}),
        },
        context: state,
        authority: state,
        verification: { commands: plannerCommands, requireDiff: true },
      });
      const finalScope = resolveScopedWorkPackageVerification({
        workPackage: initialPkg,
        repoPath: input.resolvedRepo,
        gitChangedFiles: observed.changedFiles,
        baselineCommands: state.verificationCommands ?? [],
        plannerCommands,
        milestone: "integration",
      });
      const pkg = finalScope.workPackage;
      const attempt: TaskRuntimeModule.VerifierAttemptInfoV1 = {
        attemptNumber: 1,
        stage: "local_worker",
        providerId: state.localWorkerRoute?.providerId ?? "desktop",
        modelId: state.localWorkerRoute?.modelId ?? "worker",
        changedFiles: observed.changedFiles,
        diffSummary: observed.diffSummary,
        ...(spendGuard ? { spendGuard } : {}),
      };
      input.agentTracker.recordAction({
        id: "verifier",
        role: "verifier",
        label: "Independent Verifier",
        currentActivity: "Verifying the combined goal changes",
      });
      const verification = input.runVerifier
        ? await input.runVerifier(pkg, attempt, signal)
        : input.verifierCommandRunner
          ? await runIndependentVerifier({
              workPackage: pkg,
              changedFiles: observed.changedFiles,
              gitChangedFiles: observed.changedFiles,
              repoPath: input.resolvedRepo,
              baselineCommands: finalScope.scope.harnessCommands,
              milestone: "integration",
              commandRunner: input.verifierCommandRunner,
              ...(input.verifierTimeoutMs !== undefined
                ? { timeoutMs: input.verifierTimeoutMs }
                : {}),
              signal,
            })
          : undefined;
      if (
        !verification?.passed ||
        !verification.checks.length ||
        verification.checks.some((check) => !check.passed)
      ) {
        return verification
          ? {
              passed: false,
              summary: `Combined checks did not pass. ${verification.summary}`,
              checks: verification.checks,
            }
          : unavailable(
              "No independent verifier is available for the combined changes.",
            );
      }
      if (!input.runArchitectReview) {
        return {
          ...verification,
          passed: false,
          summary: "Combined checks passed. Architect review is unavailable.",
        };
      }
      const diff = await collectWorktreeReviewDiff({
        hostGit: ctx.hostGit,
        worktreePath: state.worktreePath,
        baseHeadSha: state.baseHeadSha,
        repoPath: input.resolvedRepo,
        signal,
      });
      if (diff.truncated || diff.text === "(no changes)") {
        return {
          ...verification,
          passed: false,
          summary:
            "Combined checks passed. The architect needs the complete diff before approving this goal.",
        };
      }
      const review = await input.runArchitectReview(
        {
          attempt,
          diff: diff.text,
          diffTruncated: false,
          verification,
          workPackage: pkg,
        },
        signal,
      );
      const result = applyArchitectReview(verification, review);
      const spendUsd =
        review.actualSpendUsd ??
        (spendGuard && spendGuard.spentUsd > 0 ? spendGuard.spentUsd : 0);
      if (
        state.maxSpendUsd > 0 &&
        state.spentUsd + spendUsd > state.maxSpendUsd
      ) {
        return {
          ...result,
          spendUsd,
          passed: false,
          summary: "Final review ran past the goal's spend limit.",
        };
      }
      if (!(await checkRefs())) {
        return {
          ...result,
          spendUsd,
          passed: false,
          summary: "The worktree or base changed during final verification.",
        };
      }
      return {
        passed: result.passed,
        summary: result.summary,
        checks: result.checks,
        spendUsd,
        ...(result.passed
          ? { commitSha: commit, changedFiles: observed.changedFiles }
          : {}),
      };
    },
    runStep: async (stepInput, signal) => {
      const currentWorktreeHead = await resolveGitHeadSha(
        ctx.hostGit,
        stepInput.state.worktreePath,
        undefined,
        signal,
      );
      const expectedHead =
        stepInput.completedSteps.at(-1)?.commitSha ??
        stepInput.state.baseHeadSha;
      if (!currentWorktreeHead || currentWorktreeHead !== expectedHead) {
        return {
          passed: false,
          setupRequired: true,
          verificationSummary:
            "The worktree HEAD differs from the last verified checkpoint. Inspect it before resuming.",
        };
      }
      const stepPkg = input.taskRuntime.createWorkPackageV1({
        ...stepInput.workPackage,
        context: {
          ...stepInput.workPackage.context,
          baseHeadSha: currentWorktreeHead,
        },
        execution: {
          ...stepInput.workPackage.execution,
          architectRoute: stepInput.workPackage.execution.architectRoute ?? {
            providerId: "desktop-architect",
            modelId: "default",
          },
        },
      });
      // Record the starting point for any check not yet recorded, but only
      // while the worktree has no uncommitted edits (a resumed step may).
      if (
        input.verifierCommandRunner &&
        !input.runVerifier &&
        input.runArchitectReview &&
        stepPkg.verification.commands.length > 0
      ) {
        const pending = await computeGitChangedFiles({
          hostGit: ctx.hostGit,
          worktreePath: stepInput.state.worktreePath,
          baseHeadSha: currentWorktreeHead,
          repoPath: input.resolvedRepo,
          ...(signal ? { signal } : {}),
        }).catch(() => undefined);
        if (pending && pending.changedFiles.length === 0) {
          const setup = await recordVerificationBaseline(
            ctx.verificationBaselines,
            {
              worktreePath: stepInput.state.worktreePath,
              commands: stepPkg.verification.commands,
              commandRunner: input.verifierCommandRunner,
              agentTracker: input.agentTracker,
              stepTitle: stepInput.step.title,
              ...(input.verifierTimeoutMs !== undefined
                ? { timeoutMs: input.verifierTimeoutMs }
                : {}),
              ...(signal ? { signal } : {}),
            },
          );
          if (setup && !signal?.aborted) {
            return {
              passed: false,
              setupRequired: true,
              verificationSummary: setup,
            };
          }
        }
      }
      const orchestrator = new input.taskRuntime.HybridOrchestratorV1({
        writeAheadStore: input.writeAheadStore,
        ...(ctx.now ? { now: ctx.now } : {}),
        ...(ctx.nowMs ? { nowMs: ctx.nowMs } : {}),
        defaultTaskKind: "orchestrate",
        ...(input.allowUnknownPricedRoutes !== undefined
          ? { allowUnknownPricedRoutes: input.allowUnknownPricedRoutes }
          : {}),
        ...(input.allowUnknownPricedProviders !== undefined
          ? {
              allowUnknownPricedProviders: input.allowUnknownPricedProviders,
            }
          : {}),
        runArchitect: async () => ({
          summary: stepInput.step.description,
          ...(stepInput.step.targetFiles
            ? { targetFiles: stepInput.step.targetFiles }
            : {}),
        }),
        prepareWorktree: async () => ({
          baseBranch: stepInput.state.baseBranch,
          baseHeadSha: currentWorktreeHead,
          worktreeBranch: stepInput.state.worktreeBranch,
          worktreePath: stepInput.state.worktreePath,
        }),
        runLocalWorker: async (pkg, attemptContext, workerSignal) => {
          const raw = await input.runLocalWorker(
            pkg,
            attemptContext,
            workerSignal,
          );
          return enrichWorkerResult(
            ctx.hostGit,
            input.resolvedRepo,
            pkg,
            raw,
            workerSignal,
          );
        },
        ...(input.runCloudEscalation
          ? {
              runCloudEscalation: async (
                pkg: TaskRuntimeModule.WorkPackageV1,
                failureContext: TaskRuntimeModule.WorkerAttemptContextV1,
                cloudSignal?: AbortSignal,
              ) => {
                const raw = await input.runCloudEscalation!(
                  pkg,
                  failureContext,
                  cloudSignal,
                );
                return enrichWorkerResult(
                  ctx.hostGit,
                  input.resolvedRepo,
                  pkg,
                  raw,
                  cloudSignal,
                );
              },
            }
          : {}),
        runVerifier: (pkg, attempt, verifySignal) =>
          runTrustedStepVerifier(ctx.hostGit, ctx.verificationBaselines, {
            resolvedRepo: input.resolvedRepo,
            pkg,
            attempt,
            ...(stepInput.state.verificationCommands !== undefined
              ? { baselineCommands: stepInput.state.verificationCommands }
              : {}),
            plannerCommands: stepInput.step.verificationCommands ?? [],
            milestone: "step",
            agentTracker: input.agentTracker,
            stepTitle: stepInput.step.title,
            provisionalStep: stepInput.state.steps
              .slice(stepInput.stepIndex + 1)
              .some((step) => !step.readOnly),
            ...(input.runVerifier ? { runVerifier: input.runVerifier } : {}),
            ...(input.verifierCommandRunner
              ? { verifierCommandRunner: input.verifierCommandRunner }
              : {}),
            ...(input.verifierTimeoutMs !== undefined
              ? { verifierTimeoutMs: input.verifierTimeoutMs }
              : {}),
            ...(input.runArchitectReview
              ? { runArchitectReview: input.runArchitectReview }
              : {}),
            ...(verifySignal ? { signal: verifySignal } : {}),
          }),
        requestMergeApproval: async () => ({
          approved: false,
          reason:
            "Step verified inside goal worktree; awaiting final merge approval after all steps complete.",
        }),
        executeMerge: async () => {
          throw new Error("Goal steps never auto-merge into baseBranch.");
        },
        onVerifiedOutcome: (outcome) => {
          if (!ctx.scorecard) return;
          try {
            ctx.scorecard.recordVerifiedTaskOutcome({
              costUsd: outcome.costUsd,
              ...(outcome.engineId ? { engineId: outcome.engineId } : {}),
              latencyMs: outcome.latencyMs,
              modelId: outcome.modelId,
              ...(outcome.modelLoadLatencyMs !== undefined
                ? { modelLoadLatencyMs: outcome.modelLoadLatencyMs }
                : {}),
              passed: outcome.verifiedPassed,
              providerId: outcome.providerId,
              ...(outcome.repairAttempts !== undefined
                ? { repairAttempts: outcome.repairAttempts }
                : {}),
              ...(outcome.scopeViolations !== undefined
                ? { scopeViolations: outcome.scopeViolations }
                : {}),
              taskKind: outcome.taskKind || outcome.stage,
              ...(outcome.toolCalls !== undefined
                ? { toolCalls: outcome.toolCalls }
                : {}),
              ...(outcome.toolFailures !== undefined
                ? { toolFailures: outcome.toolFailures }
                : {}),
              verificationSource: "orchestrator",
            });
          } catch {
            // Passive scorecard telemetry must never break a goal run.
          }
        },
        onStageChange: async (snapshot) => {
          input.agentTracker.syncFromWorkPackageSnapshot(
            snapshot,
            stepInput.step.title,
          );
          const pendingReconciliations =
            await input.writeAheadStore.listNeedsReconciliation(
              snapshot.workPackage.identity.workPackageId,
            );
          latestStepSummary = mapWorkPackageToSummaryViewV1(
            snapshot.workPackage,
            {
              reconciliationPendingCount: pendingReconciliations.length,
              agents: input.agentTracker.snapshot(),
            },
          );
          await emitGoalState(stepInput.state);
        },
      });

      const stepRunResult = await orchestrator.run(stepPkg, {
        ...(signal ? { signal } : {}),
        ...(stepInput.state.unlimitedBudget === true
          ? { unbounded: true }
          : {}),
        ...(input.estimatedArchitectSpendUsd !== undefined
          ? { estimatedArchitectSpendUsd: input.estimatedArchitectSpendUsd }
          : stepInput.workPackage.execution.architectRoute
            ? {}
            : { estimatedArchitectSpendUsd: null }),
        ...(input.estimatedLocalWorkerSpendUsd !== undefined
          ? {
              estimatedLocalWorkerSpendUsd: input.estimatedLocalWorkerSpendUsd,
            }
          : {}),
        ...(input.estimatedVerifierSpendUsd !== undefined
          ? { estimatedVerifierSpendUsd: input.estimatedVerifierSpendUsd }
          : {}),
        ...(input.estimatedCloudEscalationSpendUsd !== undefined
          ? {
              estimatedCloudEscalationSpendUsd:
                input.estimatedCloudEscalationSpendUsd,
            }
          : stepInput.workPackage.execution.cloudEscalationRoute
            ? {}
            : { estimatedCloudEscalationSpendUsd: null }),
      });
      input.agentTracker.syncFromWorkPackageFinal(
        stepRunResult.workPackage,
        stepInput.step.title,
      );
      latestStepSummary = mapWorkPackageToSummaryViewV1(
        stepRunResult.workPackage,
        {
          reconciliationPendingCount:
            stepRunResult.pendingReconciliationIntentIds.length,
          ...(stepRunResult.lastVerification !== undefined
            ? {
                lastVerificationPassed: stepRunResult.lastVerification.passed,
              }
            : {}),
          agents: input.agentTracker.snapshot(),
        },
      );
      const stepSpentUsd = Math.max(
        0,
        stepRunResult.budget.spentUsd - stepInput.state.spentUsd,
      );
      const stepGitChanges =
        stepRunResult.verified &&
        stepInput.step.readOnly !== true &&
        stepInput.step.requiredFiles &&
        stepInput.step.requiredFiles.length > 0
          ? await computeGitChangedFiles({
              hostGit: ctx.hostGit,
              worktreePath: stepInput.state.worktreePath,
              baseHeadSha: currentWorktreeHead,
              repoPath: input.resolvedRepo,
              requireComplete: true,
              ...(signal ? { signal } : {}),
            })
          : undefined;
      return {
        passed: stepRunResult.verified,
        spentUsd: stepSpentUsd,
        budgetReached:
          stepRunResult.workPackage.handoff.attempts.some(
            (a) => a.status === "budget_exceeded",
          ) ||
          (stepInput.state.maxSpendUsd > 0 &&
            stepRunResult.budget.spentUsd >= stepInput.state.maxSpendUsd &&
            !stepRunResult.verified),
        ...(stepRunResult.workPackage.handoff.verificationSummary
          ? {
              verificationSummary:
                stepRunResult.workPackage.handoff.verificationSummary,
            }
          : {}),
        ...(stepRunResult.errorMessage
          ? { errorMessage: stepRunResult.errorMessage }
          : {}),
        workPackage: stepRunResult.workPackage,
        status: stepRunResult.status,
        ...(stepRunResult.lastVerification?.checks
          ? { checks: stepRunResult.lastVerification.checks }
          : {}),
        ...(stepGitChanges
          ? { changedFiles: stepGitChanges.changedFiles }
          : {}),
        cancelled: stepRunResult.status === "cancelled",
      };
    },
    commitStep: ({ state, step, stepIndex, recordPrepared }, signal) =>
      commitVerifiedStepInWorktree({
        hostGit: ctx.hostGit,
        repoPath: input.resolvedRepo,
        worktreePath: state.worktreePath,
        goalRunId: state.goalRunId,
        stepTitle: step.title,
        stepIndex,
        recordPrepared,
        ...(input.author ? { author: input.author } : {}),
        ...(signal ? { signal } : {}),
      }),
    recoverCheckpoint: async (state, checkpoint, signal) => {
      const actual = await ctx.hostGit.runLocalGit(
        state.worktreePath,
        ["show", "-s", "--format=%H%n%P%n%T", "HEAD"],
        { safeDirectories: [input.resolvedRepo, state.worktreePath], signal },
      );
      if (actual.exitCode !== 0 || actual.truncated) {
        throw new Error("Could not read the interrupted Git checkpoint.");
      }
      const [head, parents, tree] = actual.output.trim().split("\n");
      if (head === checkpoint.parentSha) return undefined;
      if (
        parents !== checkpoint.parentSha ||
        tree !== checkpoint.treeSha ||
        !head ||
        !/^[0-9a-f]{40}$/u.test(head)
      ) {
        throw new Error(
          "The interrupted checkpoint no longer matches the verified tree.",
        );
      }
      const status = await ctx.hostGit.runLocalGit(
        state.worktreePath,
        ["status", "--porcelain=v1", "-uall"],
        {
          safeDirectories: [input.resolvedRepo, state.worktreePath],
          signal,
        },
      );
      if (status.exitCode !== 0 || status.truncated || status.output.trim()) {
        throw new Error(
          "The recovered checkpoint has additional unverified edits.",
        );
      }
      return head;
    },
    onStateChange: async (state) => {
      await emitGoalState(state);
    },
  });

  return {
    runner,
    getLatestStepSummary: () => latestStepSummary,
    dispose: unsubscribeTracker,
  };
}

export async function runGoalCampaignImpl(
  ctx: GoalRuntimeContextV1,
  input: DesktopGoalCampaignRunInputV1,
): Promise<DesktopGoalCampaignRunOutputV1> {
  if (input.parallel && input.goalRunId) {
    const configuration = input.parallel;
    let paidFallbackWorkerMax =
      typeof configuration.workerEstimate === "number" &&
      Number.isFinite(configuration.workerEstimate) &&
      configuration.workerEstimate > 0
        ? configuration.workerEstimate
        : 0;
    if (configuration.workerCosts) {
      for (const cost of configuration.workerCosts.values()) {
        if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) {
          paidFallbackWorkerMax = Math.max(paidFallbackWorkerMax, cost);
        }
      }
    }
    const taskRuntime = await loadTaskRuntime();
    const state = await ctx.runParallelCampaign({
      ...input,
      goalRunId: input.goalRunId,
      owner: {
        ...(input.conversationId
          ? { conversationId: input.conversationId }
          : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.runId ? { chatRunId: input.runId } : {}),
        ...(input.architectRoute
          ? { architectRoute: input.architectRoute }
          : {}),
        ...((input.localWorkerRoute ?? input.architectRoute)
          ? { workerRoute: input.localWorkerRoute ?? input.architectRoute }
          : {}),
        ...(configuration.reviewerRoute
          ? { reviewerRoute: configuration.reviewerRoute }
          : {}),
      },
      maxConcurrency: configuration.maxConcurrency,
      ...(configuration.resourceLimit
        ? { resourceLimit: configuration.resourceLimit }
        : {}),
      ...(configuration.selectNextSteps
        ? { selectNextSteps: configuration.selectNextSteps }
        : {}),
      ...(configuration.describeUnschedulable
        ? { describeUnschedulable: configuration.describeUnschedulable }
        : {}),
      ...(configuration.maxStepRetries !== undefined
        ? { maxStepRetries: configuration.maxStepRetries }
        : {}),
      ...(configuration.codingWorkerPool
        ? { codingWorkerPool: configuration.codingWorkerPool }
        : {}),
      ...(input.maxLocalRepairAttempts !== undefined
        ? { maxLocalRepairAttempts: input.maxLocalRepairAttempts }
        : {}),
      ...(input.maxCloudEscalations !== undefined
        ? { maxCloudEscalations: input.maxCloudEscalations }
        : {}),
      ...(input.cloudEscalationRoute
        ? { escalationRoute: input.cloudEscalationRoute }
        : {}),
      ...(input.runCloudEscalation
        ? { runCloudEscalation: input.runCloudEscalation }
        : {}),
      allowUnknownPricedRoutes: input.allowUnknownPricedRoutes === true,
      ...(input.allowUnknownPricedProviders !== undefined
        ? { allowUnknownPricedProviders: input.allowUnknownPricedProviders }
        : {}),
      estimatePlanSpendUsd: configuration.planEstimate,
      estimateStepSpendUsd: (step) => {
        const baseCost =
          step.route && configuration.workerCosts
            ? configuration.workerCosts.get(
                `${step.route.providerId}::${step.route.modelId}`,
              )
            : configuration.workerEstimate;
        if (baseCost === undefined) return undefined;
        const repairs = Math.max(
          0,
          Math.floor(input.maxLocalRepairAttempts ?? 0),
        );
        const escalations = Math.max(
          0,
          Math.floor(input.maxCloudEscalations ?? 0),
        );
        if (repairs === 0 && escalations === 0) return baseCost;
        const escalationCost =
          escalations > 0 &&
          input.cloudEscalationRoute &&
          configuration.workerCosts
            ? configuration.workerCosts.get(
                `${input.cloudEscalationRoute.providerId}::${input.cloudEscalationRoute.modelId}`,
              )
            : undefined;
        const concurrency = Math.max(
          1,
          Math.floor(configuration.maxConcurrency ?? 1),
        );
        const effectiveBase =
          typeof baseCost === "number" ? baseCost : paidFallbackWorkerMax;
        const effectiveEsc = Math.max(
          typeof escalationCost === "number" ? escalationCost : 0,
          paidFallbackWorkerMax,
          effectiveBase,
        );
        if (baseCost === null && effectiveEsc <= 0) {
          return null;
        }
        const numericBase = typeof baseCost === "number" ? baseCost : 0;
        const raw =
          (numericBase + effectiveBase * repairs + effectiveEsc * escalations) *
          3;
        const ceiling =
          !input.unlimitedBudget &&
          input.maxSpendUsd !== undefined &&
          input.maxSpendUsd > 0
            ? Math.max(numericBase, (input.maxSpendUsd * 0.45) / concurrency)
            : raw;
        return Math.min(raw, ceiling);
      },
      ...(configuration.runRoutedWorker
        ? { runRoutedWorker: configuration.runRoutedWorker }
        : {}),
      ...(configuration.nativeRepairRoute
        ? { nativeRepairRoute: configuration.nativeRepairRoute }
        : {}),
      ...(configuration.maxNativeRepairEscalations !== undefined
        ? {
            maxNativeRepairEscalations:
              configuration.maxNativeRepairEscalations,
          }
        : {}),
      ...(configuration.drainSteeringNotes
        ? { drainSteeringNotes: configuration.drainSteeringNotes }
        : {}),
      stepStallTimeoutMs: 20 * 60_000,
      estimateIntegrationSpendUsd: (() => {
        const reviewEstimate = configuration.reviewEstimate;
        if (reviewEstimate === undefined) return undefined;
        const repairs = Math.max(
          0,
          Math.floor(input.maxLocalRepairAttempts ?? 0),
        );
        const escalations = Math.max(
          0,
          Math.floor(input.maxCloudEscalations ?? 0),
        );
        if (repairs === 0 && escalations === 0) {
          return reviewEstimate;
        }
        const reviewNum =
          typeof reviewEstimate === "number" &&
          Number.isFinite(reviewEstimate) &&
          reviewEstimate > 0
            ? reviewEstimate
            : 0;
        const repairWorkerEst = Math.max(
          typeof configuration.workerEstimate === "number" &&
            Number.isFinite(configuration.workerEstimate) &&
            configuration.workerEstimate > 0
            ? configuration.workerEstimate
            : 0,
          paidFallbackWorkerMax,
        );
        if (reviewEstimate === null && repairWorkerEst <= 0) {
          return null;
        }
        const scaled = reviewNum * 3 + repairWorkerEst * 4;
        const ceiling =
          !input.unlimitedBudget &&
          input.maxSpendUsd !== undefined &&
          input.maxSpendUsd > 0
            ? Math.max(reviewNum, input.maxSpendUsd * 0.45)
            : scaled;
        return Math.min(scaled, ceiling);
      })(),
      planSteps: async (plan, signal, spendGuard) => {
        const planned = await input.planSteps(
          {
            goalRunId: plan.runId,
            goal: plan.goal,
            workspaceId: plan.workspaceId,
            ...plan.worktree,
            ...(spendGuard ? { spendGuard } : {}),
          },
          signal,
        );
        let codingStepIndex = 0;
        return {
          steps: planned.steps.map((step, index) => {
            const role = step.workerRole;
            const implRoute = configuration.workerRoutes?.implementation;
            const specialistRoute = configuration.workerRoutes?.specialist;
            const specialistInheritsBuilder =
              role === "specialist" &&
              (!specialistRoute ||
                (implRoute !== undefined &&
                  specialistRoute.providerId === implRoute.providerId &&
                  specialistRoute.modelId === implRoute.modelId));
            const isCodingRole =
              !role || role === "implementation" || specialistInheritsBuilder;
            const pooledCodingRoute =
              isCodingRole &&
              configuration.codingWorkerPool &&
              configuration.codingWorkerPool.length > 1
                ? configuration.codingWorkerPool[
                    codingStepIndex++ % configuration.codingWorkerPool.length
                  ]
                : undefined;
            const selected =
              pooledCodingRoute ??
              (role ? configuration.workerRoutes?.[role] : undefined) ??
              configuration.workerRoutes?.implementation;
            const engine = role
              ? configuration.workerEngines?.[role]
              : undefined;
            return {
              ...step,
              id: step.id ?? `step-${index + 1}`,
              ...(role ? { workerRole: role } : {}),
              readOnly:
                role === "research" || taskRuntime.isReadOnlyGoalStep(step),
              ...(selected
                ? {
                    route: selected,
                    engine: engine ?? selected.engineId ?? "native",
                  }
                : {}),
            };
          }),
          ...(planned.requiredFiles !== undefined
            ? { requiredFiles: planned.requiredFiles }
            : {}),
          ...(planned.actualSpendUsd !== undefined
            ? { spentUsd: planned.actualSpendUsd }
            : {}),
        };
      },
      ...(input.requiredFiles !== undefined
        ? { requiredFiles: input.requiredFiles }
        : {}),
      onStateUpdated: (next) => {
        void publishParallelGoal(
          next,
          ctx.goalStateListeners,
          input.onSummaryUpdated,
          input.agentTracker,
        ).catch(() => undefined);
      },
      requestMergeApproval: async () => ({ approved: false }),
      executeMerge: async () => {
        throw new Error("Use the native verified goal merge approval.");
      },
    });
    return publishParallelGoal(
      state,
      ctx.goalStateListeners,
      undefined,
      input.agentTracker,
    );
  }
  const taskRuntime = await loadTaskRuntime();
  const goalStore = await ctx.getGoalRunStore();
  const writeAheadStore = await ctx.getWriteAheadStore();
  if (!ctx.isReconciledOnStartup()) {
    await ctx.reconcileOnStartup();
  }
  const resolvedRepo = resolve(input.repoPath);
  const goalRunId =
    input.goalRunId ??
    `goal_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const agentTracker =
    input.agentTracker ??
    new OrchestrationAgentTracker({
      ...(ctx.now ? { now: ctx.now } : {}),
      ...(ctx.nowMs ? { nowMs: ctx.nowMs } : {}),
    });

  const { runner, getLatestStepSummary, dispose } = buildGoalRunnerImpl(ctx, {
    taskRuntime,
    goalStore,
    writeAheadStore,
    resolvedRepo,
    planSteps: input.planSteps,
    ...(input.estimatePlanSpendUsd !== undefined
      ? { estimatePlanSpendUsd: input.estimatePlanSpendUsd }
      : {}),
    ...(input.estimateStepSpendUsd !== undefined
      ? { estimateStepSpendUsd: input.estimateStepSpendUsd }
      : {}),
    ...(input.estimateFinalReviewSpendUsd !== undefined
      ? { estimateFinalReviewSpendUsd: input.estimateFinalReviewSpendUsd }
      : {}),
    ...(input.allowUnknownPricedRoutes !== undefined
      ? { allowUnknownPricedRoutes: input.allowUnknownPricedRoutes }
      : {}),
    ...(input.allowUnknownPricedProviders !== undefined
      ? { allowUnknownPricedProviders: input.allowUnknownPricedProviders }
      : {}),
    ...(input.estimatedArchitectSpendUsd !== undefined
      ? { estimatedArchitectSpendUsd: input.estimatedArchitectSpendUsd }
      : {}),
    ...(input.estimatedLocalWorkerSpendUsd !== undefined
      ? {
          estimatedLocalWorkerSpendUsd: input.estimatedLocalWorkerSpendUsd,
        }
      : {}),
    ...(input.estimatedVerifierSpendUsd !== undefined
      ? { estimatedVerifierSpendUsd: input.estimatedVerifierSpendUsd }
      : {}),
    ...(input.estimatedCloudEscalationSpendUsd !== undefined
      ? {
          estimatedCloudEscalationSpendUsd:
            input.estimatedCloudEscalationSpendUsd,
        }
      : {}),
    runLocalWorker: input.runLocalWorker,
    agentTracker,
    ...(input.runCloudEscalation
      ? { runCloudEscalation: input.runCloudEscalation }
      : {}),
    ...(input.verifierCommandRunner
      ? { verifierCommandRunner: input.verifierCommandRunner }
      : {}),
    ...(input.runVerifier ? { runVerifier: input.runVerifier } : {}),
    ...(input.verifierTimeoutMs !== undefined
      ? { verifierTimeoutMs: input.verifierTimeoutMs }
      : {}),
    ...(input.runArchitectReview
      ? { runArchitectReview: input.runArchitectReview }
      : {}),
    ...(input.author ? { author: input.author } : {}),
    ...(input.onSummaryUpdated
      ? { onSummaryUpdated: input.onSummaryUpdated }
      : {}),
  });

  ctx.activeGoalRunners.set(goalRunId, runner);
  try {
    const state = await runner.start({
      goalRunId,
      goal: input.goal,
      workspaceId: input.workspaceId,
      baseBranch: input.baseBranch,
      repoPath: resolvedRepo,
      ...(input.maxSpendUsd !== undefined
        ? { maxSpendUsd: input.maxSpendUsd }
        : {}),
      ...(input.unlimitedBudget === true ? { unlimitedBudget: true } : {}),
      ...(input.maxConsecutiveFailures !== undefined
        ? { maxConsecutiveFailures: input.maxConsecutiveFailures }
        : {}),
      ...(input.estimatePlanSpendUsd !== undefined
        ? { estimatePlanSpendUsd: input.estimatePlanSpendUsd }
        : {}),
      ...(input.estimateStepSpendUsd !== undefined
        ? { estimateStepSpendUsd: input.estimateStepSpendUsd }
        : {}),
      ...(input.estimateFinalReviewSpendUsd !== undefined
        ? { estimateFinalReviewSpendUsd: input.estimateFinalReviewSpendUsd }
        : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.conversationId !== undefined
        ? { conversationId: input.conversationId }
        : {}),
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.classification !== undefined
        ? { classification: input.classification }
        : {}),
      ...(input.verificationCommands !== undefined
        ? { verificationCommands: input.verificationCommands }
        : {}),
      ...(input.workerWritablePaths !== undefined
        ? { workerWritablePaths: input.workerWritablePaths }
        : {}),
      ...(input.verifierProtectedPaths !== undefined
        ? { verifierProtectedPaths: input.verifierProtectedPaths }
        : {}),
      ...(input.requiredFiles !== undefined
        ? { requiredFiles: input.requiredFiles }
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
        ? { architectRoute: input.architectRoute }
        : {}),
      ...(input.localWorkerRoute !== undefined
        ? { localWorkerRoute: input.localWorkerRoute }
        : {}),
      ...(input.cloudEscalationRoute !== undefined
        ? { cloudEscalationRoute: input.cloudEscalationRoute }
        : {}),
      ...(input.localFallbackRoute !== undefined
        ? { localFallbackRoute: input.localFallbackRoute }
        : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    agentTracker.syncFromGoalState(state);
    return {
      state,
      summary: mapGoalRunToSummaryViewV1(
        state,
        getLatestStepSummary(),
        agentTracker.snapshot(),
      ),
    };
  } finally {
    dispose();
    ctx.activeGoalRunners.delete(goalRunId);
  }
}

export async function mergeVerifiedGoalImpl(
  ctx: GoalRuntimeContextV1,
  input: {
    readonly goalRunId: string;
    readonly projectId: string | undefined;
    readonly writeGate: ToolWriteGateV1;
    confirm(title: string, detail: string): Promise<void>;
  },
): Promise<TaskRuntimeModule.GoalRunStateV1> {
  const { goalRunId } = input;
  if (ctx.mergingGoals.has(goalRunId))
    throw new Error("This goal is already being merged.");
  ctx.mergingGoals.add(goalRunId);
  try {
    const parallelStore = await ctx.getParallelRunStore();
    let parallel = await parallelStore.get(goalRunId);
    // A final receipt can reach the UI just before runner cleanup. Wait only
    // for that runner and never transfer approval to a different receipt.
    const active = ctx.activeParallelRuns.get(goalRunId);
    if (
      active &&
      parallel?.owner &&
      parallel.status === "awaiting_merge_approval" &&
      parallel.finalVerification?.passed &&
      parallel.finalVerification.commitSha &&
      parallel.projectId === input.projectId
    ) {
      const receipt = parallel.finalVerification;
      for (
        let i = 0;
        i < 40 && ctx.activeParallelRuns.get(goalRunId) === active;
        i++
      ) {
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      const latest = await parallelStore.get(goalRunId);
      if (
        !latest?.owner ||
        latest.status !== "awaiting_merge_approval" ||
        latest.projectId !== parallel.projectId ||
        latest.workspace?.baseHeadSha !== parallel.workspace?.baseHeadSha ||
        latest.workspace?.repoPath !== parallel.workspace?.repoPath ||
        latest.baseBranch !== parallel.baseBranch ||
        !latest.finalVerification?.passed ||
        latest.finalVerification.commitSha !== receipt.commitSha
      )
        throw new Error(
          "The verified goal changed. Review the current commit before merging.",
        );
      parallel = latest;
    }
    const store = await ctx.getGoalRunStore();
    const read = async () => {
      if (!parallel?.owner) return store.get(goalRunId, { reload: true });
      const current = await parallelStore.get(goalRunId);
      return current && parallelGoalView(current);
    };
    const state = await read();
    const receipt = state?.finalVerification;
    if (
      !state?.repoPath ||
      state.projectId !== input.projectId ||
      (state.status !== "awaiting_merge_approval" &&
        parallel?.status !== "needs_reconciliation") ||
      ctx.activeParallelRuns.has(goalRunId)
    ) {
      throw new Error(
        "This project goal has no verified commit ready to merge.",
      );
    }
    const repoPath = state.repoPath;
    const publish = async (next: TaskRuntimeModule.GoalRunStateV1) => {
      if (parallel?.owner) {
        const updated: TaskRuntimeModule.ParallelRunStateV1 = {
          ...parallel,
          status:
            next.status === "stalled"
              ? "needs_reconciliation"
              : next.status === "completed"
                ? "completed"
                : "awaiting_merge_approval",
          updatedAt: next.updatedAt,
          ...(next.finalVerification
            ? { finalVerification: next.finalVerification }
            : {}),
          ...(next.pausedReason ? { pausedReason: next.pausedReason } : {}),
          ...(next.status === "completed" && receipt?.commitSha
            ? { mergeCommitSha: receipt.commitSha }
            : {}),
        };
        await parallelStore.save(updated);
        return (await publishParallelGoal(updated, ctx.goalStateListeners))
          .state;
      }
      const saved = await store.save(next);
      for (const listener of ctx.goalStateListeners) {
        try {
          listener(saved, mapGoalRunToSummaryViewV1(saved));
        } catch {
          // A listener must not interrupt persistence.
        }
      }
      return saved;
    };
    if (!receipt?.passed || !receipt.commitSha) {
      return publish({
        ...state,
        status: "stalled",
        pausedReason: RECHECK_GOAL_BEFORE_MERGING,
        updatedAt: ctx.now?.() ?? new Date().toISOString(),
      });
    }
    const sha = receipt.commitSha;
    const base = await resolveGitHeadSha(
      ctx.hostGit,
      repoPath,
      state.baseBranch,
    );
    if (base === sha) {
      return publish({
        ...state,
        status: "completed",
        updatedAt: ctx.now?.() ?? new Date().toISOString(),
      });
    }
    if (base !== state.baseHeadSha) {
      const summary =
        "The base branch moved after verification. Review the changes against the new base before merging.";
      return publish({
        ...state,
        status: "stalled",
        pausedReason: summary,
        finalVerification: { ...receipt, passed: false, summary },
        updatedAt: ctx.now?.() ?? new Date().toISOString(),
      });
    }
    const assertCleanBase = async () => {
      const [status, branch] = await Promise.all([
        ctx.hostGit.runLocalGit(repoPath, [
          "status",
          "--porcelain=v1",
          "-uall",
        ]),
        resolveGitCurrentBranch(ctx.hostGit, repoPath),
      ]);
      if (
        branch !== state.baseBranch ||
        status.exitCode !== 0 ||
        status.truncated ||
        status.output.trim()
      ) {
        throw new Error(
          "Before merging, switch to the goal's base branch with a clean checkout.",
        );
      }
    };
    await assertCleanBase();
    const taskRuntime = await loadTaskRuntime();
    const requiredFiles =
      taskRuntime.mergeRequiredFiles(
        state.requiredFiles,
        parallel?.requiredFiles,
        ...state.steps
          .filter((step) => step.readOnly !== true)
          .map((step) => step.requiredFiles),
      ) ?? [];
    if (requiredFiles.length > 0) {
      const actualChanges = await computeGitChangedFiles({
        hostGit: ctx.hostGit,
        worktreePath: state.worktreePath,
        baseHeadSha: state.baseHeadSha,
        repoPath,
        requireComplete: true,
      });
      const missing = taskRuntime.findMissingRequiredFiles(
        requiredFiles,
        actualChanges.changedFiles,
      );
      if (missing.length > 0) {
        const reason = `Refusing to merge: the verified change did not touch required file(s): ${missing.join(", ")}.`;
        await publish({
          ...state,
          status: "stalled",
          pausedReason: reason,
          finalVerification: { ...receipt, passed: false, summary: reason },
          updatedAt: ctx.now?.() ?? new Date().toISOString(),
        });
        throw new Error(reason);
      }
    }
    await input.confirm(
      "Merge verified goal?",
      `${repoPath}\n\n${state.worktreeBranch} → ${state.baseBranch}\nVerified commit: ${sha}\n\n${receipt.summary}`,
    );
    if (
      parallel?.status === "needs_reconciliation" ||
      parallel?.status === "merging"
    ) {
      throw new Error(
        "Inspect the interrupted Git merge before requesting approval again.",
      );
    }
    const current = await read();
    if (
      !current ||
      ctx.activeParallelRuns.has(goalRunId) ||
      current.updatedAt !== state.updatedAt ||
      current.projectId !== input.projectId ||
      current.repoPath !== repoPath ||
      current.baseHeadSha !== state.baseHeadSha ||
      current.baseBranch !== state.baseBranch ||
      !current.finalVerification?.passed ||
      current.finalVerification.commitSha !== sha ||
      current.status !== "awaiting_merge_approval"
    ) {
      throw new Error("The goal changed while merge approval was open.");
    }
    await assertCleanBase();
    const workPackage = taskRuntime.createWorkPackageV1({
      identity: {
        workPackageId: goalRunId,
        taskId: state.taskId ?? goalRunId,
        runId: state.runId ?? goalRunId,
      },
      intent: {
        goal: state.goal,
        ...(requiredFiles.length > 0 ? { requiredFiles } : {}),
      },
      context: state,
      authority: state,
    });
    if (parallel?.owner) {
      await parallelStore.save({ ...parallel, status: "merging" });
    }
    const result = await executePolicyGatedMerge({
      hostGit: ctx.hostGit,
      repoPath,
      workPackage,
      verification: { ...receipt, diffPresent: true },
      writeGate: input.writeGate,
      expectedWorktreeHeadSha: sha,
      cleanupWorktree: false,
      toolCallId: `goal_merge_${goalRunId}_${randomUUID()}`,
    });
    if (result.status !== "merged") {
      if (parallel?.owner) {
        await parallelStore.save({
          ...parallel,
          status: "needs_reconciliation",
          lastError: result.reason,
        });
      }
      throw new Error(result.reason);
    }
    const mergedHead = await resolveGitHeadSha(
      ctx.hostGit,
      repoPath,
      state.baseBranch,
    );
    if (mergedHead !== sha || result.mergeCommitSha !== sha) {
      const reason =
        "Git did not confirm the exact verified commit on the base branch.";
      if (parallel?.owner) {
        await parallelStore.save({
          ...parallel,
          status: "needs_reconciliation",
          lastError: reason,
        });
      }
      throw new Error(reason);
    }
    return publish({
      ...state,
      status: "completed",
      updatedAt: ctx.now?.() ?? new Date().toISOString(),
    });
  } finally {
    ctx.mergingGoals.delete(goalRunId);
  }
}

export async function pauseGoalRunImpl(
  ctx: GoalRuntimeContextV1,
  goalRunId: string,
  reason = "Paused by owner.",
): Promise<TaskRuntimeModule.GoalRunStateV1> {
  const parallel = await ctx.getParallelRun(goalRunId);
  if (parallel?.owner) {
    if (
      ["completed", "cancelled", "merging", "needs_reconciliation"].includes(
        parallel.status,
      ) ||
      parallel.status === "awaiting_merge_approval"
    ) {
      return parallelGoalView(parallel);
    }
    const runner = ctx.activeParallelRuns.get(goalRunId);
    if (runner) {
      await runner.pause(goalRunId, reason);
      return parallelGoalView({
        ...parallel,
        status: "paused",
        pausedReason: reason,
      });
    }
    const updated = {
      ...parallel,
      status: "paused" as const,
      pausedReason: reason,
    };
    await (await ctx.getParallelRunStore()).save(updated);
    return (await publishParallelGoal(updated, ctx.goalStateListeners)).state;
  }
  const active = ctx.activeGoalRunners.get(goalRunId);
  if (active) {
    return active.pause(goalRunId, reason);
  }
  const taskRuntime = await loadTaskRuntime();
  const goalStore = await ctx.getGoalRunStore();
  const current = await goalStore.get(goalRunId, { reload: true });
  if (!current) {
    throw new taskRuntime.GoalRunNotFoundError(goalRunId);
  }
  if (
    current.status === "completed" ||
    current.status === "cancelled" ||
    current.status === "awaiting_merge_approval"
  ) {
    return current;
  }
  const paused = await goalStore.save({
    ...current,
    status: "paused",
    pausedReason: reason,
    steps: current.steps.map((step) =>
      step.status === "running"
        ? { ...step, status: "pending" as const }
        : step,
    ),
    updatedAt: ctx.now ? ctx.now() : new Date().toISOString(),
  });
  await ctx.keepAwake?.release(goalRunId);
  const summary = mapGoalRunToSummaryViewV1(paused);
  for (const listener of ctx.goalStateListeners) {
    try {
      listener(paused, summary);
    } catch {
      // Ignore listener errors.
    }
  }
  return paused;
}

export async function stopGoalRunImpl(
  ctx: GoalRuntimeContextV1,
  goalRunId: string,
  reason = "Stopped by owner.",
): Promise<TaskRuntimeModule.GoalRunStateV1> {
  const parallel = await ctx.getParallelRun(goalRunId);
  if (parallel?.owner) {
    if (
      ["completed", "cancelled", "merging", "needs_reconciliation"].includes(
        parallel.status,
      )
    ) {
      return parallelGoalView(parallel);
    }
    const runner = ctx.activeParallelRuns.get(goalRunId);
    if (runner) {
      await runner.stop(goalRunId, reason);
      return parallelGoalView({
        ...parallel,
        status: "cancelled",
        pausedReason: reason,
      });
    }
    const updated = {
      ...parallel,
      status: "cancelled" as const,
      pausedReason: reason,
    };
    await (await ctx.getParallelRunStore()).save(updated);
    return (await publishParallelGoal(updated, ctx.goalStateListeners)).state;
  }
  const active = ctx.activeGoalRunners.get(goalRunId);
  if (active) {
    return active.stop(goalRunId, reason);
  }
  const external = ctx.externalGoalRuns.get(goalRunId);
  if (external) {
    external.abort?.();
    if (
      external.state.status === "completed" ||
      external.state.status === "cancelled"
    ) {
      return external.state;
    }
    const stoppedExternal: TaskRuntimeModule.GoalRunStateV1 = {
      ...external.state,
      status: "cancelled",
      pausedReason: reason,
      steps: external.state.steps.map((step) =>
        step.status === "running"
          ? { ...step, status: "pending" as const }
          : step,
      ),
      updatedAt: ctx.now ? ctx.now() : new Date().toISOString(),
    };
    ctx.recordExternalGoalRunState(stoppedExternal);
    return stoppedExternal;
  }
  const taskRuntime = await loadTaskRuntime();
  const goalStore = await ctx.getGoalRunStore();
  const current = await goalStore.get(goalRunId, { reload: true });
  if (!current) {
    throw new taskRuntime.GoalRunNotFoundError(goalRunId);
  }
  if (current.status === "completed" || current.status === "cancelled") {
    return current;
  }
  const stopped = await goalStore.save({
    ...current,
    status: "cancelled",
    pausedReason: reason,
    steps: current.steps.map((step) =>
      step.status === "running"
        ? { ...step, status: "pending" as const }
        : step,
    ),
    updatedAt: ctx.now ? ctx.now() : new Date().toISOString(),
  });
  await ctx.keepAwake?.release(goalRunId);
  const summary = mapGoalRunToSummaryViewV1(stopped);
  for (const listener of ctx.goalStateListeners) {
    try {
      listener(stopped, summary);
    } catch {
      // Ignore listener errors.
    }
  }
  return stopped;
}

export async function resumeGoalRunImpl(
  ctx: GoalRuntimeContextV1,
  goalRunId: string,
  input: DesktopGoalCampaignResumeInputV1 = {},
): Promise<TaskRuntimeModule.GoalRunStateV1> {
  const parallel = await ctx.getParallelRun(goalRunId);
  if (parallel?.owner && parallel.workspace) {
    if (ctx.mergingGoals.has(goalRunId))
      throw new Error("This goal is already being merged.");
    const view = await parallelGoalView(parallel);
    if (
      [
        "merging",
        "needs_reconciliation",
        "completed",
        "cancelled",
        "awaiting_merge_approval",
      ].includes(parallel.status)
    )
      return view;
    const defaults = await ctx.defaultGoalRunAdaptersFactory?.(view);
    const adapters = { ...defaults, ...input };
    if (
      !adapters.runLocalWorker ||
      !adapters.repoPath ||
      !adapters.runArchitectReview
    ) {
      throw new Error(
        "The campaign's original workspace or worker is unavailable.",
      );
    }
    const resumed = await ctx.runParallelCampaign({
      goalRunId,
      repoPath: adapters.repoPath,
      goal: parallel.goal,
      workspaceId: parallel.workspaceId,
      baseBranch: parallel.baseBranch,
      ...(parallel.projectId ? { projectId: parallel.projectId } : {}),
      ...(parallel.classification
        ? { classification: parallel.classification }
        : {}),
      ...(parallel.requiredFiles !== undefined
        ? { requiredFiles: parallel.requiredFiles }
        : {}),
      owner: parallel.owner,
      workerWritablePaths: parallel.workspace.workerWritablePaths,
      verifierProtectedPaths: parallel.workspace.verifierProtectedPaths,
      verificationCommands: parallel.workspace.verificationCommands,
      resume: true,
      estimatePlanSpendUsd: null,
      estimateStepSpendUsd: (step) =>
        step.route && adapters.parallelWorkerCosts
          ? adapters.parallelWorkerCosts.get(
              `${step.route.providerId}::${step.route.modelId}`,
            )
          : adapters.parallelWorkerEstimate,
      ...(adapters.parallelRoutedWorker
        ? { runRoutedWorker: adapters.parallelRoutedWorker }
        : {}),
      ...(adapters.parallelResourceLimit
        ? { resourceLimit: adapters.parallelResourceLimit }
        : {}),
      ...(adapters.parallelSelectNextSteps
        ? { selectNextSteps: adapters.parallelSelectNextSteps }
        : {}),
      ...(adapters.parallelDescribeUnschedulable
        ? {
            describeUnschedulable: adapters.parallelDescribeUnschedulable,
          }
        : {}),
      ...(adapters.parallelMaxStepRetries !== undefined
        ? { maxStepRetries: adapters.parallelMaxStepRetries }
        : {}),
      stepStallTimeoutMs: 20 * 60_000,
      estimateIntegrationSpendUsd: adapters.parallelReviewEstimate,
      allowUnknownPricedRoutes: adapters.allowUnknownPricedRoutes === true,
      ...(adapters.allowUnknownPricedProviders !== undefined
        ? {
            allowUnknownPricedProviders: adapters.allowUnknownPricedProviders,
          }
        : {}),
      runLocalWorker: adapters.runLocalWorker,
      ...(adapters.runVerifier ? { runVerifier: adapters.runVerifier } : {}),
      ...(adapters.verifierCommandRunner
        ? { verifierCommandRunner: adapters.verifierCommandRunner }
        : {}),
      ...(adapters.runArchitectReview
        ? { runArchitectReview: adapters.runArchitectReview }
        : {}),
      ...(adapters.signal ? { signal: adapters.signal } : {}),
      planSteps: async () => {
        throw new Error("A resumed parallel campaign requires a saved plan.");
      },
      requestMergeApproval: async () => ({ approved: false }),
      executeMerge: async () => {
        throw new Error("Use the native verified goal merge approval.");
      },
      onStateUpdated: (next) => {
        void publishParallelGoal(
          next,
          ctx.goalStateListeners,
          adapters.onSummaryUpdated,
        ).catch(() => undefined);
      },
    });
    return (await publishParallelGoal(resumed, ctx.goalStateListeners)).state;
  }
  const active = ctx.activeGoalRunners.get(goalRunId);
  if (active) {
    return active.resume(goalRunId, {
      ...(input.maxSpendUsd !== undefined
        ? { maxSpendUsd: input.maxSpendUsd }
        : {}),
      ...(input.estimateStepSpendUsd !== undefined
        ? { estimateStepSpendUsd: input.estimateStepSpendUsd }
        : {}),
      ...(input.estimateFinalReviewSpendUsd !== undefined
        ? { estimateFinalReviewSpendUsd: input.estimateFinalReviewSpendUsd }
        : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }

  const taskRuntime = await loadTaskRuntime();
  const goalStore = await ctx.getGoalRunStore();
  const writeAheadStore = await ctx.getWriteAheadStore();
  if (!ctx.isReconciledOnStartup()) {
    await ctx.reconcileOnStartup();
  }
  const existing = await goalStore.get(goalRunId, { reload: true });
  if (!existing) {
    throw new taskRuntime.GoalRunNotFoundError(goalRunId);
  }
  if (
    existing.status === "completed" ||
    existing.status === "cancelled" ||
    (existing.status === "awaiting_merge_approval" &&
      existing.finalVerification?.passed &&
      existing.finalVerification.commitSha)
  ) {
    return existing;
  }

  const fallbackAdapters =
    !input.runLocalWorker && ctx.defaultGoalRunAdaptersFactory
      ? await ctx.defaultGoalRunAdaptersFactory(existing)
      : undefined;
  const effectiveInput: DesktopGoalCampaignResumeInputV1 = {
    ...fallbackAdapters,
    ...input,
  };
  if (!effectiveInput.runLocalWorker) {
    throw new Error(
      `Cannot resume goal run "${goalRunId}": no local worker executor is configured.`,
    );
  }
  const repoPath = effectiveInput.repoPath ?? existing.repoPath;
  if (!repoPath) {
    throw new Error(
      `Cannot resume goal run "${goalRunId}": repository path is unknown.`,
    );
  }

  const agentTracker =
    effectiveInput.agentTracker ??
    new OrchestrationAgentTracker({
      ...(ctx.now ? { now: ctx.now } : {}),
      ...(ctx.nowMs ? { nowMs: ctx.nowMs } : {}),
    });
  const { runner, dispose } = buildGoalRunnerImpl(ctx, {
    taskRuntime,
    goalStore,
    writeAheadStore,
    resolvedRepo: resolve(repoPath),
    ...(effectiveInput.estimateStepSpendUsd !== undefined
      ? { estimateStepSpendUsd: effectiveInput.estimateStepSpendUsd }
      : {}),
    ...(effectiveInput.estimateFinalReviewSpendUsd !== undefined
      ? {
          estimateFinalReviewSpendUsd:
            effectiveInput.estimateFinalReviewSpendUsd,
        }
      : {}),
    ...(effectiveInput.allowUnknownPricedRoutes !== undefined
      ? { allowUnknownPricedRoutes: effectiveInput.allowUnknownPricedRoutes }
      : {}),
    ...(effectiveInput.allowUnknownPricedProviders !== undefined
      ? {
          allowUnknownPricedProviders:
            effectiveInput.allowUnknownPricedProviders,
        }
      : {}),
    ...(effectiveInput.estimatedArchitectSpendUsd !== undefined
      ? {
          estimatedArchitectSpendUsd: effectiveInput.estimatedArchitectSpendUsd,
        }
      : {}),
    ...(effectiveInput.estimatedLocalWorkerSpendUsd !== undefined
      ? {
          estimatedLocalWorkerSpendUsd:
            effectiveInput.estimatedLocalWorkerSpendUsd,
        }
      : {}),
    ...(effectiveInput.estimatedVerifierSpendUsd !== undefined
      ? {
          estimatedVerifierSpendUsd: effectiveInput.estimatedVerifierSpendUsd,
        }
      : {}),
    ...(effectiveInput.estimatedCloudEscalationSpendUsd !== undefined
      ? {
          estimatedCloudEscalationSpendUsd:
            effectiveInput.estimatedCloudEscalationSpendUsd,
        }
      : {}),
    runLocalWorker: effectiveInput.runLocalWorker,
    agentTracker,
    ...(effectiveInput.runCloudEscalation
      ? { runCloudEscalation: effectiveInput.runCloudEscalation }
      : {}),
    ...(effectiveInput.verifierCommandRunner
      ? { verifierCommandRunner: effectiveInput.verifierCommandRunner }
      : {}),
    ...(effectiveInput.runVerifier
      ? { runVerifier: effectiveInput.runVerifier }
      : {}),
    ...(effectiveInput.verifierTimeoutMs !== undefined
      ? { verifierTimeoutMs: effectiveInput.verifierTimeoutMs }
      : {}),
    ...(effectiveInput.runArchitectReview
      ? { runArchitectReview: effectiveInput.runArchitectReview }
      : {}),
    ...(effectiveInput.author ? { author: effectiveInput.author } : {}),
    ...(effectiveInput.onSummaryUpdated
      ? { onSummaryUpdated: effectiveInput.onSummaryUpdated }
      : {}),
  });

  ctx.activeGoalRunners.set(goalRunId, runner);
  try {
    return await runner.resume(goalRunId, {
      ...(effectiveInput.maxSpendUsd !== undefined
        ? { maxSpendUsd: effectiveInput.maxSpendUsd }
        : {}),
      ...(effectiveInput.estimateStepSpendUsd !== undefined
        ? { estimateStepSpendUsd: effectiveInput.estimateStepSpendUsd }
        : {}),
      ...(effectiveInput.estimateFinalReviewSpendUsd !== undefined
        ? {
            estimateFinalReviewSpendUsd:
              effectiveInput.estimateFinalReviewSpendUsd,
          }
        : {}),
      ...(effectiveInput.signal ? { signal: effectiveInput.signal } : {}),
    });
  } finally {
    dispose();
    ctx.activeGoalRunners.delete(goalRunId);
  }
}

export function buildOrchestrationToolWriteGate(
  taskId: string,
  config: DesktopOrchestratorMergeGateConfigV1,
  capturedDecision: ToolApprovalDecisionV1 | undefined,
  nowMs?: () => number,
): ToolWriteGateV1 {
  if (!config.ledger || !config.authority) {
    throw new Error(
      "Merge execution requires either a ToolWriteGate or an ActionLedgerV1 + ActionAuthorityV1.",
    );
  }
  const preferences: ToolApprovalPreferencesV1 = config.preferences ?? {
    allowAlways: () => undefined,
    isAlwaysAllowed: () => false,
  };
  let decisionUsed = false;
  const approve: ToolApproverV1 = async (request, signal) => {
    if (capturedDecision && !decisionUsed) {
      decisionUsed = true;
      return capturedDecision;
    }
    if (config.approvalBroker) {
      return config.approvalBroker.requestApproval(request, {
        ...(config.conversationId
          ? { conversationId: config.conversationId }
          : {}),
        effectClass: "write",
        ...(config.runId ? { runId: config.runId } : {}),
        ...(signal ? { signal } : {}),
      });
    }
    if (config.approveWrite) {
      return config.approveWrite(request, signal);
    }
    return { alwaysAllow: false, approved: false };
  };
  return new ToolWriteGate({
    approve,
    authority: config.authority,
    // When requestMergeApproval already obtained a single-use approval receipt
    // from ApprovalBrokerV1, skip re-evaluating broker grants in evaluatePolicy
    // so we don't consume a second use before ToolWriteGate runs revalidation
    // on `capturedDecision`.
    ...(!capturedDecision && config.evaluateApprovalPolicy
      ? { evaluatePolicy: config.evaluateApprovalPolicy }
      : {}),
    ...(config.isApprovalDenied ? { isDenied: config.isApprovalDenied } : {}),
    ledger: config.ledger,
    ...(nowMs ? { now: () => new Date(nowMs()) } : {}),
    preferences,
    taskId,
  });
}
