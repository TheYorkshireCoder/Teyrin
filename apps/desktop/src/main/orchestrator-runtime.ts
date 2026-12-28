import { lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";

import type * as TaskRuntimeModule from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};

import type { ToolWriteGateV1 } from "./connector-tools.js";
import { HostGit } from "./host-git.js";
import type { ModelScorecardStoreV1 } from "./model-scorecard.js";
import type { ToolApprovalDecisionV1 } from "./tool-approval.js";
import type { VerificationBaselineV1 } from "./verification-baseline.js";
import {
  resolveVerificationCommands,
  resolveVerificationScope,
  type ResolveVerificationScopeInputV1,
  type VerificationMilestoneV1,
  type VerificationScopeResolutionV1,
} from "./verification-scope.js";
import {
  buildOrchestrationMergeWriteRequest,
  collectWorktreeContextSnapshot,
  collectWorktreeReviewDiff,
  commitVerifiedStepInWorktree,
  computeGitChangedFiles,
  executePolicyGatedMerge,
  prepareGitWorktree,
  resolveGitCurrentBranch,
  resolveGitHeadSha,
} from "./orchestrator/git-worktree.js";
import {
  buildOrchestrationToolWriteGate,
  mergeVerifiedGoalImpl,
  pauseGoalRunImpl,
  resumeGoalRunImpl,
  runGoalCampaignImpl,
  stopGoalRunImpl,
  type GoalRuntimeContextV1,
} from "./orchestrator/goal-campaign.js";
import {
  runParallelCampaignImpl,
  type ParallelRuntimeContextV1,
} from "./orchestrator/parallel-campaign.js";
import { selectOrchestrationRoutes } from "./orchestrator/route-selection.js";
import {
  loadTaskRuntime,
  NO_FILE_CHANGES_PREFIX,
  type ArchitectReviewInputV1,
  type ArchitectReviewResultV1,
  type ArchitectReviewRunnerV1,
  type ComputeGitChangedFilesInputV1,
  type ComputeGitChangedFilesResultV1,
  type DesktopGoalCampaignResumeInputV1,
  type DesktopGoalCampaignRunInputV1,
  type DesktopGoalCampaignRunOutputV1,
  type DesktopGoalRunAdaptersFactoryV1,
  type DesktopOrchestratorMergeGateConfigV1,
  type DesktopOrchestratorRunInputV1,
  type DesktopOrchestratorRunOutputV1,
  type DesktopOrchestratorRuntimeOptionsV1,
  type DesktopParallelCampaignRunInputV1,
  type ExecutePolicyGatedMergeInputV1,
  type ExecutePolicyGatedMergeResultV1,
  type OrchestrationAgentActivityViewV1,
  type OrchestrationAgentRoleViewV1,
  type OrchestrationAgentStatusViewV1,
  type OrchestrationGoalStepViewV1,
  type OrchestrationIntegrationStageViewV1,
  type OrchestrationRoutesSelectionV1,
  type OrchestrationStageViewV1,
  type OrchestrationSummaryCheckViewV1,
  type OrchestrationSummaryViewV1,
  type OrchestratorKeepAwakeV1,
  type PrepareGitWorktreeInputV1,
  type ResolveOrchestrationReconciliationInputV1,
  type SelectOrchestrationRoutesInputV1,
  type TrustedVerifierCommandResultV1,
  type TrustedVerifierCommandRunnerV1,
  type WorktreeContextSnapshotOptionsV1,
  type WorktreeContextSnapshotV1,
  type WorktreeContextSnippetV1,
} from "./orchestrator/types.js";
import {
  applyArchitectReview,
  buildScrubbedWorktreeEnv,
  captureVerificationBaseline,
  createSandboxVerifierCommandRunner,
  createWorktreeVerifierCommandRunner,
  detectDefaultVerificationCommands,
  detectPackageScriptRunner,
  enrichWorkerResult,
  noChangeVerificationResult,
  recordVerificationBaseline,
  resolveScopedWorkPackageVerification,
  runIndependentVerifier,
  runSafeWorktreeInspectionCommand,
  sweepOrphanedVerifierProcesses,
  trustedVerificationCommands,
  withArchitectReview,
} from "./orchestrator/verifier-runner.js";
export { sweepOrphanedVerifierProcesses };
import {
  mapGoalRunToSummaryViewV1,
  mapWorkPackageToSummaryViewV1,
  OrchestrationAgentTracker,
  parallelGoalView,
  publishParallelGoal,
  stoppedOrchestrationSummary,
} from "./orchestrator/views.js";

export {
  applyArchitectReview,
  buildOrchestrationMergeWriteRequest,
  buildScrubbedWorktreeEnv,
  captureVerificationBaseline,
  collectWorktreeContextSnapshot,
  collectWorktreeReviewDiff,
  commitVerifiedStepInWorktree,
  computeGitChangedFiles,
  createSandboxVerifierCommandRunner,
  createWorktreeVerifierCommandRunner,
  detectDefaultVerificationCommands,
  detectPackageScriptRunner,
  executePolicyGatedMerge,
  mapGoalRunToSummaryViewV1,
  mapWorkPackageToSummaryViewV1,
  NO_FILE_CHANGES_PREFIX,
  noChangeVerificationResult,
  OrchestrationAgentTracker,
  prepareGitWorktree,
  resolveGitCurrentBranch,
  resolveGitHeadSha,
  resolveVerificationCommands,
  resolveVerificationScope,
  runIndependentVerifier,
  runSafeWorktreeInspectionCommand,
  selectOrchestrationRoutes,
  stoppedOrchestrationSummary,
  trustedVerificationCommands,
  type ArchitectReviewInputV1,
  type ArchitectReviewResultV1,
  type ArchitectReviewRunnerV1,
  type ComputeGitChangedFilesInputV1,
  type ComputeGitChangedFilesResultV1,
  type DesktopGoalCampaignResumeInputV1,
  type DesktopGoalCampaignRunInputV1,
  type DesktopGoalCampaignRunOutputV1,
  type DesktopGoalRunAdaptersFactoryV1,
  type DesktopOrchestratorMergeGateConfigV1,
  type DesktopOrchestratorRunInputV1,
  type DesktopOrchestratorRunOutputV1,
  type DesktopOrchestratorRuntimeOptionsV1,
  type DesktopParallelCampaignRunInputV1,
  type ExecutePolicyGatedMergeInputV1,
  type ExecutePolicyGatedMergeResultV1,
  type OrchestrationAgentActivityViewV1,
  type OrchestrationAgentRoleViewV1,
  type OrchestrationAgentStatusViewV1,
  type OrchestrationGoalStepViewV1,
  type OrchestrationIntegrationStageViewV1,
  type OrchestrationRoutesSelectionV1,
  type OrchestrationStageViewV1,
  type OrchestrationSummaryCheckViewV1,
  type OrchestrationSummaryViewV1,
  type OrchestratorKeepAwakeV1,
  type PrepareGitWorktreeInputV1,
  type ResolveOrchestrationReconciliationInputV1,
  type ResolveVerificationScopeInputV1,
  type SelectOrchestrationRoutesInputV1,
  type TrustedVerifierCommandResultV1,
  type TrustedVerifierCommandRunnerV1,
  type VerificationMilestoneV1,
  type VerificationScopeResolutionV1,
  type WorktreeContextSnapshotOptionsV1,
  type WorktreeContextSnapshotV1,
  type WorktreeContextSnippetV1,
};

/*
 * Stage H5 — Desktop Orchestrator Runtime.
 *
 * Bridges `@teyrin/task-runtime`'s pure sequential `HybridOrchestratorV1`,
 * `OrchestrationWriteAheadStoreV1`, `BudgetReservationLedgerV1`, and
 * `WorkPackageV1` contract to the Electron desktop main process:
 * - Durable write-ahead intent persistence with startup `needs_reconciliation`
 *   recovery (interrupted side effects never silently mark completed).
 * - Isolated `.teyrin-worktrees/orch-<id>` git worktrees via hardened `HostGit`
 *   (no hooks, no fsmonitor, no filters, no network).
 * - Ground-truth git changed-file computation so workers cannot hide edits to
 *   `verifierProtectedPaths` or files outside `workerWritablePaths`.
 * - Independent trusted verifier execution outside worker-writable control.
 * - Policy-gated merges through `ApprovalBrokerV1` + `ToolWriteGate` with live
 *   `expectedHeadSha` / `resolveCurrentHeadSha` revalidation.
 * - Honest verified outcome reporting to `ModelScorecardStoreV1`.
 */

/**
 * Desktop Orchestrator Runtime wrapping `@teyrin/task-runtime`'s
 * `HybridOrchestratorV1`, `GoalCampaignRunnerV1`, `OrchestrationWriteAheadStoreV1`,
 * `HostGit`, `ToolWriteGate`, and `ModelScorecardStoreV1`.
 */
export class DesktopOrchestratorRuntimeV1 {
  readonly #hostGit: HostGit;
  readonly #singleRunReviews = new Map<
    string,
    {
      readonly projectId?: string;
      readonly repoPath?: string;
      readonly worktreePath: string;
      readonly baseHeadSha: string;
    }
  >();
  /** Verification results on untouched code, by worktree path. */
  readonly #verificationBaselines = new Map<string, VerificationBaselineV1>();
  readonly #scorecard?: ModelScorecardStoreV1;
  readonly #writeAheadFilePath?: string;
  readonly #writeAheadAdapter?: TaskRuntimeModule.WriteAheadPersistenceAdapterV1;
  readonly #providedWriteAheadStore?: TaskRuntimeModule.OrchestrationWriteAheadStoreV1;
  readonly #goalRunFilePath?: string;
  readonly #goalRunAdapter?: TaskRuntimeModule.GoalRunPersistenceAdapterV1;
  readonly #parallelRunAdapter?: TaskRuntimeModule.ParallelRunPersistenceAdapterV1;
  #parallelRunStore?: TaskRuntimeModule.ParallelRunStoreV1;
  readonly #activeParallelRuns = new Map<
    string,
    TaskRuntimeModule.ParallelCampaignRunnerV1
  >();
  readonly #providedGoalRunStore?: TaskRuntimeModule.GoalRunStoreV1;
  #keepAwake?: OrchestratorKeepAwakeV1;
  #defaultGoalRunAdaptersFactory?: DesktopGoalRunAdaptersFactoryV1;
  readonly #now?: () => string;
  readonly #nowMs?: () => number;
  readonly #provisionWorktreeDependencies?: (
    worktreePath: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  #writeAheadStorePromise:
    Promise<TaskRuntimeModule.OrchestrationWriteAheadStoreV1> | undefined;
  #goalRunStorePromise: Promise<TaskRuntimeModule.GoalRunStoreV1> | undefined;
  readonly #activeGoalRunners = new Map<
    string,
    TaskRuntimeModule.GoalCampaignRunnerV1
  >();
  readonly #externalGoalRuns = new Map<
    string,
    {
      state: TaskRuntimeModule.GoalRunStateV1;
      abort?: () => void;
    }
  >();
  readonly #lastParallelStepDiagnostics = new Map<string, string>();
  readonly #nativeRepairEscalationsUsed = new Map<string, number>();
  readonly #mergingGoals = new Set<string>();
  readonly #goalStateListeners = new Set<
    (
      state: TaskRuntimeModule.GoalRunStateV1,
      summary: OrchestrationSummaryViewV1,
    ) => void
  >();
  #reconciledOnStartup = false;
  #prunedStaleTempOnce = false;
  readonly #startedAtMs = Date.now();

  public constructor(options: DesktopOrchestratorRuntimeOptionsV1 = {}) {
    this.#hostGit = options.hostGit ?? new HostGit();
    this.#scorecard = options.scorecard;
    this.#writeAheadFilePath = options.writeAheadFilePath;
    this.#writeAheadAdapter = options.writeAheadAdapter;
    this.#providedWriteAheadStore = options.writeAheadStore;
    this.#goalRunFilePath = options.goalRunFilePath;
    this.#goalRunAdapter = options.goalRunAdapter;
    this.#parallelRunAdapter = options.parallelRunAdapter;
    this.#providedGoalRunStore = options.goalRunStore;
    this.#keepAwake = options.keepAwake;
    this.#now = options.now;
    this.#nowMs = options.nowMs;
    this.#provisionWorktreeDependencies = options.provisionWorktreeDependencies;
  }

  public setKeepAwake(keepAwake?: OrchestratorKeepAwakeV1): void {
    this.#keepAwake = keepAwake;
  }

  public setDefaultGoalRunAdaptersFactory(
    factory?: DesktopGoalRunAdaptersFactoryV1,
  ): void {
    this.#defaultGoalRunAdaptersFactory = factory;
  }

  public onGoalStateUpdated(
    listener: (
      state: TaskRuntimeModule.GoalRunStateV1,
      summary: OrchestrationSummaryViewV1,
    ) => void,
  ): () => void {
    this.#goalStateListeners.add(listener);
    return () => {
      this.#goalStateListeners.delete(listener);
    };
  }

  public async getGoalRunStore(): Promise<TaskRuntimeModule.GoalRunStoreV1> {
    if (this.#providedGoalRunStore) {
      return this.#providedGoalRunStore;
    }
    this.#goalRunStorePromise ??= (async () => {
      const taskRuntime = await loadTaskRuntime();
      const adapter =
        this.#goalRunAdapter ??
        (this.#goalRunFilePath
          ? new taskRuntime.JsonFileGoalRunPersistenceV1(this.#goalRunFilePath)
          : new taskRuntime.InMemoryGoalRunPersistenceV1());
      return new taskRuntime.GoalRunStoreV1(adapter, {
        ...(this.#now ? { now: this.#now } : {}),
      });
    })();
    return this.#goalRunStorePromise;
  }

  async #getParallelRunStore(): Promise<TaskRuntimeModule.ParallelRunStoreV1> {
    const taskRuntime = await loadTaskRuntime();
    return (this.#parallelRunStore ??= new taskRuntime.ParallelRunStoreV1(
      this.#parallelRunAdapter,
    ));
  }

  #goalContext(): GoalRuntimeContextV1 {
    return {
      hostGit: this.#hostGit,
      ...(this.#scorecard ? { scorecard: this.#scorecard } : {}),
      ...(this.#keepAwake ? { keepAwake: this.#keepAwake } : {}),
      ...(this.#now ? { now: this.#now } : {}),
      ...(this.#nowMs ? { nowMs: this.#nowMs } : {}),
      ...(this.#provisionWorktreeDependencies
        ? { provisionWorktreeDependencies: this.#provisionWorktreeDependencies }
        : {}),
      verificationBaselines: this.#verificationBaselines,
      activeGoalRunners: this.#activeGoalRunners,
      activeParallelRuns: this.#activeParallelRuns,
      externalGoalRuns: this.#externalGoalRuns,
      mergingGoals: this.#mergingGoals,
      goalStateListeners: this.#goalStateListeners,
      ...(this.#defaultGoalRunAdaptersFactory
        ? { defaultGoalRunAdaptersFactory: this.#defaultGoalRunAdaptersFactory }
        : {}),
      isReconciledOnStartup: () => this.#reconciledOnStartup,
      reconcileOnStartup: () => this.reconcileOnStartup(),
      getGoalRunStore: () => this.getGoalRunStore(),
      getWriteAheadStore: () => this.getWriteAheadStore(),
      getParallelRunStore: () => this.#getParallelRunStore(),
      getParallelRun: (runId) => this.getParallelRun(runId),
      runParallelCampaign: (input) => this.runParallelCampaign(input),
      recordExternalGoalRunState: (state, summary, abort) =>
        this.recordExternalGoalRunState(state, summary, abort),
    };
  }

  #parallelContext(): ParallelRuntimeContextV1 {
    return {
      hostGit: this.#hostGit,
      ...(this.#scorecard ? { scorecard: this.#scorecard } : {}),
      ...(this.#keepAwake ? { keepAwake: this.#keepAwake } : {}),
      ...(this.#now ? { now: this.#now } : {}),
      ...(this.#nowMs ? { nowMs: this.#nowMs } : {}),
      ...(this.#provisionWorktreeDependencies
        ? { provisionWorktreeDependencies: this.#provisionWorktreeDependencies }
        : {}),
      activeParallelRuns: this.#activeParallelRuns,
      lastParallelStepDiagnostics: this.#lastParallelStepDiagnostics,
      nativeRepairEscalationsUsed: this.#nativeRepairEscalationsUsed,
      getParallelRunStore: () => this.#getParallelRunStore(),
    };
  }

  public recordExternalGoalRunState(
    state: TaskRuntimeModule.GoalRunStateV1,
    summary?: OrchestrationSummaryViewV1,
    abort?: () => void,
  ): void {
    const existing = this.#externalGoalRuns.get(state.goalRunId);
    const isTerminal =
      state.status === "completed" ||
      state.status === "failed" ||
      state.status === "cancelled";
    this.#externalGoalRuns.set(state.goalRunId, {
      state,
      ...(isTerminal
        ? {}
        : abort
          ? { abort }
          : existing?.abort
            ? { abort: existing.abort }
            : {}),
    });
    if (this.#externalGoalRuns.size > 50) {
      for (const [id, entry] of this.#externalGoalRuns.entries()) {
        if (
          entry.state.status === "completed" ||
          entry.state.status === "failed" ||
          entry.state.status === "cancelled"
        ) {
          this.#externalGoalRuns.delete(id);
          if (this.#externalGoalRuns.size <= 50) break;
        }
      }
    }
    const effectiveSummary = summary ?? mapGoalRunToSummaryViewV1(state);
    for (const listener of this.#goalStateListeners) {
      try {
        listener(state, effectiveSummary);
      } catch {
        /* A listener cannot interrupt execution. */
      }
    }
  }

  public async listParallelRuns(): Promise<
    readonly TaskRuntimeModule.ParallelRunStateV1[]
  > {
    return (await this.#getParallelRunStore()).list();
  }

  public async listGoalRuns(): Promise<
    readonly TaskRuntimeModule.GoalRunStateV1[]
  > {
    if (!this.#prunedStaleTempOnce) {
      this.#prunedStaleTempOnce = true;
      await this.pruneStaleTempGoalRuns().catch(() => 0);
    }
    const [store, parallel] = await Promise.all([
      this.getGoalRunStore(),
      this.listParallelRuns(),
    ]);
    const goals = await store.list({ reload: true });
    const parallelGoals = await Promise.all(
      parallel
        .filter((state) => state.owner)
        .map((state) => parallelGoalView(state)),
    );
    const seen = new Set<string>([
      ...goals.map((g) => g.goalRunId),
      ...parallelGoals.map((g) => g.goalRunId),
    ]);
    const externalGoals = [...this.#externalGoalRuns.values()]
      .map((entry) => entry.state)
      .filter((state) => !seen.has(state.goalRunId));
    return [...goals, ...parallelGoals, ...externalGoals].map((state) =>
      this.#settleInterrupted(state),
    );
  }

  /**
   * A campaign saved as running by an earlier session has nothing running it:
   * Teyrin was closed part-way. Show it as paused, which it is, so it can be
   * resumed and never counts as background work.
   */
  #settleInterrupted(
    state: TaskRuntimeModule.GoalRunStateV1,
  ): TaskRuntimeModule.GoalRunStateV1 {
    const updatedAtMs = Date.parse(state.updatedAt);
    if (
      (state.status !== "running" && state.status !== "planning") ||
      this.#activeGoalRunners.has(state.goalRunId) ||
      this.#activeParallelRuns.has(state.goalRunId) ||
      this.#externalGoalRuns.has(state.goalRunId) ||
      !Number.isFinite(updatedAtMs) ||
      updatedAtMs >= this.#startedAtMs
    ) {
      return state;
    }
    return {
      ...state,
      pausedReason:
        "Teyrin closed while this was running. Resume to carry on from the last finished step.",
      status: "paused",
      steps: state.steps.map((step) =>
        step.status === "running"
          ? { ...step, status: "pending" as const }
          : step,
      ),
    };
  }

  public async getGoalRun(
    goalRunId: string,
  ): Promise<TaskRuntimeModule.GoalRunStateV1 | undefined> {
    const parallel = await this.getParallelRun(goalRunId);
    if (parallel?.owner) return parallelGoalView(parallel);
    const external = this.#externalGoalRuns.get(goalRunId);
    if (external) return external.state;
    const store = await this.getGoalRunStore();
    return store.get(goalRunId, { reload: true });
  }

  public async readWorktreeReview(input: {
    readonly goalRunId?: string;
    readonly projectId?: string;
    readonly workPackageId: string;
  }): Promise<{ readonly text: string; readonly truncated: boolean }> {
    const target = input.goalRunId
      ? await this.getGoalRun(input.goalRunId)
      : this.#singleRunReviews.get(input.workPackageId);
    if (
      !target ||
      target.projectId !== input.projectId ||
      !target.worktreePath
    ) {
      throw new Error("The worktree is unavailable in this project.");
    }
    const info = await lstat(target.worktreePath).catch(() => undefined);
    if (!info?.isDirectory() || info.isSymbolicLink()) {
      throw new Error("The worktree has been removed.");
    }
    return collectWorktreeReviewDiff({
      ...target,
      hostGit: this.#hostGit,
      maxChars: 64_000,
    });
  }

  public close(): void {
    for (const [id, runner] of this.#activeParallelRuns) {
      void runner.pause(id, "Paused automatically when desktop app closed.");
    }
    for (const [goalRunId, runner] of this.#activeGoalRunners.entries()) {
      void runner
        .pause(goalRunId, "Paused automatically when desktop app closed.")
        .catch(() => undefined);
    }
    this.#activeGoalRunners.clear();
    void this.#keepAwake?.releaseAll?.();
  }

  public async getWriteAheadStore(): Promise<TaskRuntimeModule.OrchestrationWriteAheadStoreV1> {
    if (this.#providedWriteAheadStore) {
      return this.#providedWriteAheadStore;
    }
    this.#writeAheadStorePromise ??= (async () => {
      const taskRuntime = await loadTaskRuntime();
      const adapter =
        this.#writeAheadAdapter ??
        (this.#writeAheadFilePath
          ? new taskRuntime.JsonFileWriteAheadPersistenceV1(
              this.#writeAheadFilePath,
            )
          : new taskRuntime.InMemoryWriteAheadPersistenceV1());
      return new taskRuntime.OrchestrationWriteAheadStoreV1(adapter, {
        ...(this.#now ? { now: this.#now } : {}),
      });
    })();
    return this.#writeAheadStorePromise;
  }

  /**
   * Transitions any write-ahead intents still in `"pending"` from an
   * interrupted prior process into `"needs_reconciliation"`.
   */
  public async reconcileOnStartup(
    reason = "Desktop process restarted while an orchestration side effect was pending; review before retrying.",
  ): Promise<readonly TaskRuntimeModule.WriteAheadIntentV1[]> {
    const store = await this.getWriteAheadStore();
    const transitioned = await store.reconcileUncertainIntents(reason);
    this.#reconciledOnStartup = true;
    return transitioned;
  }

  public async listReconciliations(
    workPackageId?: string,
  ): Promise<readonly TaskRuntimeModule.WriteAheadIntentV1[]> {
    const store = await this.getWriteAheadStore();
    if (!this.#reconciledOnStartup) {
      await this.reconcileOnStartup();
    }
    return store.listNeedsReconciliation(workPackageId);
  }

  public async resolveReconciliation(
    input: ResolveOrchestrationReconciliationInputV1,
  ): Promise<TaskRuntimeModule.WriteAheadIntentV1> {
    const store = await this.getWriteAheadStore();
    if (!this.#reconciledOnStartup) {
      await this.reconcileOnStartup();
    }
    const note =
      input.note?.trim() || `Resolved by owner as ${input.resolution}.`;
    return store.resolveReconciliation(input.intentId, {
      status: input.resolution,
      note,
      ...(input.actualSpendUsd !== undefined
        ? { actualSpendUsd: input.actualSpendUsd }
        : {}),
    });
  }

  public async runWorkPackage(
    input: DesktopOrchestratorRunInputV1,
  ): Promise<DesktopOrchestratorRunOutputV1> {
    const taskRuntime = await loadTaskRuntime();
    const writeAheadStore = await this.getWriteAheadStore();
    if (!this.#reconciledOnStartup) {
      await this.reconcileOnStartup();
    }

    const normalizedExecution = {
      ...(input.workPackageInput.execution ?? {}),
      architectRoute: input.workPackageInput.execution?.architectRoute ?? {
        providerId: "desktop-architect",
        modelId: "default",
      },
      ...(input.workPackageInput.execution?.allowCloudEscalation &&
      !input.workPackageInput.execution.cloudEscalationRoute
        ? {
            cloudEscalationRoute: {
              providerId: "desktop-cloud",
              modelId: "default",
            },
          }
        : {}),
    };
    const callerVerificationCommands =
      input.workPackageInput.verification?.commands ?? [];
    const workPackage = taskRuntime.createWorkPackageV1({
      ...input.workPackageInput,
      execution: normalizedExecution,
    });
    const resolvedRepo = resolve(input.repoPath);

    // Captures a single owner approval decision from requestMergeApproval so
    // executeMerge can feed it into ToolWriteGate without prompting twice while
    // STILL running ToolWriteGate's live HEAD SHA + payloadHash + receipt checks!
    let pendingMergeDecision: ToolApprovalDecisionV1 | undefined;
    let lastVerificationForMerge:
      TaskRuntimeModule.VerifierRunResultV1 | undefined;
    const agentTracker =
      input.agentTracker ??
      new OrchestrationAgentTracker({
        ...(this.#now ? { now: this.#now } : {}),
        ...(this.#nowMs ? { nowMs: this.#nowMs } : {}),
      });
    let latestSnapshot:
      TaskRuntimeModule.OrchestratorStageChangeSnapshotV1 | undefined;
    let latestReconciliationCount = 0;
    const unsubscribeTracker = agentTracker.subscribe(() => {
      if (!input.onSummaryUpdated || !latestSnapshot) return;
      const liveSummary = mapWorkPackageToSummaryViewV1(
        latestSnapshot.workPackage,
        {
          reconciliationPendingCount: latestReconciliationCount,
          agents: agentTracker.snapshot(),
        },
      );
      void Promise.resolve(
        input.onSummaryUpdated(liveSummary, latestSnapshot),
      ).catch(() => undefined);
    });

    let architectProposedCommands: readonly string[] = [];
    const enrichWorkerResultWithGitFiles = (
      pkg: TaskRuntimeModule.WorkPackageV1,
      raw: TaskRuntimeModule.WorkerRunResultV1,
      signal?: AbortSignal,
    ): Promise<TaskRuntimeModule.WorkerRunResultV1> =>
      enrichWorkerResult(this.#hostGit, resolvedRepo, pkg, raw, signal);

    const orchestrator = new taskRuntime.HybridOrchestratorV1({
      writeAheadStore,
      ...(this.#now ? { now: this.#now } : {}),
      ...(this.#nowMs ? { nowMs: this.#nowMs } : {}),
      defaultTaskKind: "orchestrate",
      ...(input.estimateArchitectSpendUsd
        ? { estimateArchitectSpendUsd: input.estimateArchitectSpendUsd }
        : {}),
      ...(input.estimateLocalWorkerSpendUsd
        ? {
            estimateLocalWorkerSpendUsd: input.estimateLocalWorkerSpendUsd,
          }
        : {}),
      ...(input.estimateVerifierSpendUsd
        ? { estimateVerifierSpendUsd: input.estimateVerifierSpendUsd }
        : {}),
      ...(input.estimateCloudEscalationSpendUsd
        ? {
            estimateCloudEscalationSpendUsd:
              input.estimateCloudEscalationSpendUsd,
          }
        : {}),
      ...(input.allowUnknownPricedRoutes !== undefined
        ? { allowUnknownPricedRoutes: input.allowUnknownPricedRoutes }
        : {}),
      ...(input.allowUnknownPricedProviders !== undefined
        ? { allowUnknownPricedProviders: input.allowUnknownPricedProviders }
        : {}),
      runArchitect: async (architectInput, signal) => {
        const architectResult = await input.runArchitect(
          architectInput,
          signal,
        );
        architectProposedCommands = architectResult.verificationCommands ?? [];
        return architectResult;
      },
      prepareWorktree: async (pkg, signal) => {
        const created = await prepareGitWorktree({
          hostGit: this.#hostGit,
          repoPath: resolvedRepo,
          workPackageId: pkg.identity.workPackageId,
          baseBranch: pkg.context.baseBranch,
          ...(signal ? { signal } : {}),
          ...(this.#provisionWorktreeDependencies
            ? { provisionDependencies: this.#provisionWorktreeDependencies }
            : {}),
        });
        // Failures already on the starting commit are excused only where the
        // architect reviews the result and can say the step had to fix them.
        if (
          input.verifierCommandRunner &&
          !input.runVerifier &&
          input.runArchitectReview
        ) {
          await recordVerificationBaseline(this.#verificationBaselines, {
            worktreePath: created.worktreePath,
            commands: pkg.verification.commands,
            commandRunner: input.verifierCommandRunner,
            agentTracker,
            ...(input.verifierTimeoutMs !== undefined
              ? { timeoutMs: input.verifierTimeoutMs }
              : {}),
            ...(signal ? { signal } : {}),
          });
        }
        return created;
      },
      runLocalWorker: async (pkg, attemptContext, signal) => {
        const raw = await input.runLocalWorker(pkg, attemptContext, signal);
        return enrichWorkerResultWithGitFiles(pkg, raw, signal);
      },
      ...(input.runCloudEscalation
        ? {
            runCloudEscalation: async (
              pkg: TaskRuntimeModule.WorkPackageV1,
              failureContext: TaskRuntimeModule.WorkerAttemptContextV1,
              signal?: AbortSignal,
            ) => {
              const raw = await input.runCloudEscalation!(
                pkg,
                failureContext,
                signal,
              );
              return enrichWorkerResultWithGitFiles(pkg, raw, signal);
            },
          }
        : {}),
      runVerifier: async (pkg, attempt, signal) => {
        // Always pass ground-truth git changed files to the independent verifier.
        const gitObserved = await computeGitChangedFiles({
          hostGit: this.#hostGit,
          worktreePath: pkg.context.worktreePath,
          baseHeadSha: pkg.context.baseHeadSha,
          repoPath: resolvedRepo,
          ...(signal ? { signal } : {}),
        });
        const mergedChanged = [
          ...new Set([...gitObserved.changedFiles, ...attempt.changedFiles]),
        ];
        if (
          pkg.verification.requireDiff &&
          pkg.intent.requiredFiles &&
          pkg.intent.requiredFiles.length > 0
        ) {
          const missingRequired = taskRuntime.findMissingRequiredFiles(
            pkg.intent.requiredFiles,
            gitObserved.changedFiles,
          );
          if (missingRequired.length > 0) {
            const detail = `Required file(s) were not touched: ${missingRequired.join(", ")}.`;
            const failedRequired: TaskRuntimeModule.VerifierRunResultV1 = {
              passed: false,
              checks: [
                {
                  command: "required-files",
                  passed: false,
                  exitCode: 1,
                  durationMs: 0,
                  errorMessage: detail,
                },
              ],
              diffPresent: gitObserved.changedFiles.length > 0,
              summary: `Verification failed: ${detail}`,
              failureDiagnostics: `${detail} Make sure the edit modifies every required file.`,
              durationMs: 0,
            };
            lastVerificationForMerge = failedRequired;
            return failedRequired;
          }
        }
        const scoped = resolveScopedWorkPackageVerification({
          workPackage: pkg,
          repoPath: resolvedRepo,
          gitChangedFiles: gitObserved.changedFiles,
          baselineCommands: callerVerificationCommands,
          plannerCommands: architectProposedCommands,
          milestone: "step",
        });
        const scopedPkg = scoped.workPackage;
        const reviewed = (
          result: TaskRuntimeModule.VerifierRunResultV1,
        ): Promise<TaskRuntimeModule.VerifierRunResultV1> =>
          withArchitectReview(this.#hostGit, result, {
            resolvedRepo,
            pkg: scopedPkg,
            attempt: { ...attempt, changedFiles: mergedChanged },
            ...(input.runArchitectReview
              ? { review: input.runArchitectReview }
              : {}),
            agentTracker,
            ...(signal ? { signal } : {}),
          });
        if (input.runVerifier) {
          const result = await reviewed(
            await input.runVerifier(
              scopedPkg,
              {
                ...attempt,
                changedFiles: mergedChanged,
                diffSummary: attempt.diffSummary ?? gitObserved.diffSummary,
              },
              signal,
            ),
          );
          lastVerificationForMerge = result;
          return result;
        }
        if (!input.verifierCommandRunner) {
          const result: TaskRuntimeModule.VerifierRunResultV1 = {
            passed: false,
            checks: [],
            diffPresent: mergedChanged.length > 0,
            summary:
              "No trusted independent verifier command runner is configured.",
            failureDiagnostics:
              "Provide a sandboxed verifierCommandRunner to verify worktree changes.",
          };
          lastVerificationForMerge = result;
          return result;
        }
        const noChange = noChangeVerificationResult({
          workPackage: scopedPkg,
          gitChangedFiles: gitObserved.changedFiles,
          ...(attempt.summary ? { workerSummary: attempt.summary } : {}),
        });
        if (noChange) {
          agentTracker.recordAction({
            id: "verifier",
            role: "verifier",
            label: "Independent Verifier",
            currentActivity: "No file changes to check",
            action:
              "Skipped the checks: no file changes since the step started",
          });
          lastVerificationForMerge = noChange;
          return noChange;
        }
        const baseline = input.runArchitectReview
          ? this.#verificationBaselines.get(scopedPkg.context.worktreePath)
          : undefined;
        const result = await runIndependentVerifier({
          workPackage: scopedPkg,
          changedFiles: mergedChanged,
          gitChangedFiles: gitObserved.changedFiles,
          repoPath: resolvedRepo,
          baselineCommands: scoped.scope.harnessCommands,
          milestone: "step",
          commandRunner: input.verifierCommandRunner,
          ...(baseline ? { baseline } : {}),
          onCheckStarted: (command) => {
            agentTracker.recordAction({
              id: "verifier",
              role: "verifier",
              label: "Independent Verifier",
              currentActivity: `Running ${command}`,
            });
          },
          onCheckFinished: (check) => {
            agentTracker.recordAction({
              id: "verifier",
              role: "verifier",
              label: "Independent Verifier",
              currentActivity: check.passed
                ? `Passed ${check.command}`
                : (check.errorMessage ?? `Failed ${check.command}`),
              action: check.passed
                ? `Passed ${check.command} (exit ${check.exitCode ?? 0})`
                : `Failed ${check.command} (exit ${check.exitCode ?? 1})`,
            });
          },
          ...(input.verifierTimeoutMs !== undefined
            ? { timeoutMs: input.verifierTimeoutMs }
            : {}),
          ...(signal ? { signal } : {}),
        }).then(reviewed);
        lastVerificationForMerge = result;
        return result;
      },
      requestMergeApproval: async (pkg, verification, signal) => {
        lastVerificationForMerge = verification;
        pendingMergeDecision = undefined;
        const mergeGate = input.mergeGate;
        if (!mergeGate) {
          return {
            approved: false,
            reason:
              "No merge approval gate is configured; verified worktree branch preserved.",
          };
        }
        const requiredFiles = pkg.intent.requiredFiles ?? [];
        if (requiredFiles.length > 0) {
          try {
            const actualChanges = await computeGitChangedFiles({
              hostGit: this.#hostGit,
              worktreePath: resolve(pkg.context.worktreePath),
              baseHeadSha: pkg.context.baseHeadSha,
              repoPath: resolvedRepo,
              requireComplete: true,
              ...(signal ? { signal } : {}),
            });
            const missing = taskRuntime.findMissingRequiredFiles(
              requiredFiles,
              actualChanges.changedFiles,
            );
            if (missing.length > 0) {
              return {
                approved: false,
                reason: `Refusing to request merge approval: the verified change did not touch required file(s): ${missing.join(", ")}.`,
              };
            }
          } catch (error: unknown) {
            return {
              approved: false,
              reason: `Refusing to request merge approval: could not verify required files (${error instanceof Error ? error.message : String(error)}).`,
            };
          }
        }
        const resolveCurrentHead = () =>
          resolveGitHeadSha(
            this.#hostGit,
            resolvedRepo,
            pkg.context.baseBranch,
            signal,
          );
        const mergeRequest = buildOrchestrationMergeWriteRequest({
          workPackage: pkg,
          verification,
          resolveCurrentHeadSha: resolveCurrentHead,
        });

        // If caller passed a direct ToolWriteGate without a separate
        // approvalBroker/approveWrite, let executeMerge run the gate directly.
        if (
          mergeGate.writeGate &&
          !mergeGate.approvalBroker &&
          !mergeGate.approveWrite
        ) {
          return { approved: true };
        }

        if (mergeGate.approvalBroker) {
          const decision = await mergeGate.approvalBroker.requestApproval(
            mergeRequest,
            {
              ...(mergeGate.conversationId
                ? { conversationId: mergeGate.conversationId }
                : {}),
              effectClass: "write",
              ...(mergeGate.runId ? { runId: mergeGate.runId } : {}),
              ...(signal ? { signal } : {}),
            },
          );
          if (!decision.approved) {
            return {
              approved: false,
              reason:
                decision.reason ??
                "Owner declined merge approval; worktree branch preserved.",
            };
          }
          pendingMergeDecision = decision;
          return {
            approved: true,
            ...(decision.grantId ? { approvalGrantId: decision.grantId } : {}),
          };
        }

        if (mergeGate.approveWrite) {
          const decision = await mergeGate.approveWrite(mergeRequest, signal);
          if (!decision.approved) {
            return {
              approved: false,
              reason:
                decision.reason ??
                "Owner declined merge approval; worktree branch preserved.",
            };
          }
          pendingMergeDecision = decision;
          return {
            approved: true,
            ...(decision.grantId ? { approvalGrantId: decision.grantId } : {}),
          };
        }

        return {
          approved: false,
          reason:
            "Merge approval is required before merging into the base branch.",
        };
      },
      executeMerge: async (pkg, _approval, signal) => {
        const mergeGate = input.mergeGate;
        const verification = lastVerificationForMerge ?? {
          passed: false,
          checks: pkg.verification.checks,
          diffPresent: false,
          summary: pkg.handoff.verificationSummary ?? "Missing verification.",
        };
        if (!mergeGate) {
          throw new Error("Merge gate is not configured.");
        }

        const effectiveWriteGate: ToolWriteGateV1 =
          mergeGate.writeGate ??
          buildOrchestrationToolWriteGate(
            pkg.identity.taskId,
            mergeGate,
            pendingMergeDecision,
            this.#nowMs,
          );

        const merged = await executePolicyGatedMerge({
          hostGit: this.#hostGit,
          repoPath: resolvedRepo,
          workPackage: pkg,
          verification,
          writeGate: effectiveWriteGate,
          ...(mergeGate.author ? { author: mergeGate.author } : {}),
          ...(mergeGate.cleanupWorktree !== undefined
            ? { cleanupWorktree: mergeGate.cleanupWorktree }
            : {}),
          ...(signal ? { signal } : {}),
        });

        if (merged.status !== "merged") {
          throw new Error(merged.reason);
        }
        return {
          mergeCommitSha: merged.mergeCommitSha,
          summary: merged.summary,
        };
      },
      onVerifiedOutcome: (outcome) => {
        if (!this.#scorecard) return;
        try {
          this.#scorecard.recordVerifiedTaskOutcome({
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
          // Passive scorecard telemetry must never break an orchestration run.
        }
      },
      onStageChange: async (snapshot) => {
        latestSnapshot = snapshot;
        const { context, identity } = snapshot.workPackage;
        if (context.worktreePath && context.baseHeadSha) {
          this.#singleRunReviews.set(identity.workPackageId, {
            projectId: context.projectId,
            repoPath: resolvedRepo,
            worktreePath: context.worktreePath,
            baseHeadSha: context.baseHeadSha,
          });
          if (this.#singleRunReviews.size > 50) {
            const oldest = this.#singleRunReviews.keys().next();
            if (!oldest.done) this.#singleRunReviews.delete(oldest.value);
          }
        }
        agentTracker.syncFromWorkPackageSnapshot(snapshot);
        if (!input.onSummaryUpdated) return;
        const pendingReconciliations =
          await writeAheadStore.listNeedsReconciliation(
            snapshot.workPackage.identity.workPackageId,
          );
        latestReconciliationCount = pendingReconciliations.length;
        const summary = mapWorkPackageToSummaryViewV1(snapshot.workPackage, {
          reconciliationPendingCount: pendingReconciliations.length,
          agents: agentTracker.snapshot(),
        });
        await input.onSummaryUpdated(summary, snapshot);
      },
    });

    let result: TaskRuntimeModule.HybridOrchestratorRunResultV1;
    try {
      result = await orchestrator.run(workPackage, {
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.unbounded === true ? { unbounded: true } : {}),
        ...(input.estimatedArchitectSpendUsd !== undefined
          ? { estimatedArchitectSpendUsd: input.estimatedArchitectSpendUsd }
          : input.estimateArchitectSpendUsd === undefined &&
              input.workPackageInput.execution?.architectRoute === undefined
            ? { estimatedArchitectSpendUsd: null }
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
          : input.estimateCloudEscalationSpendUsd === undefined &&
              input.workPackageInput.execution?.cloudEscalationRoute ===
                undefined
            ? { estimatedCloudEscalationSpendUsd: null }
            : {}),
        ...(input.allowUnknownPricedRoutes !== undefined
          ? { allowUnknownPricedRoutes: input.allowUnknownPricedRoutes }
          : {}),
        ...(input.allowUnknownPricedProviders !== undefined
          ? { allowUnknownPricedProviders: input.allowUnknownPricedProviders }
          : {}),
      });
    } finally {
      unsubscribeTracker();
    }

    agentTracker.syncFromWorkPackageFinal(result.workPackage);
    const summary = mapWorkPackageToSummaryViewV1(result.workPackage, {
      reconciliationPendingCount: result.pendingReconciliationIntentIds.length,
      ...(result.lastVerification !== undefined
        ? { lastVerificationPassed: result.lastVerification.passed }
        : {}),
      agents: agentTracker.snapshot(),
    });

    return { result, summary };
  }

  public async runGoalCampaign(
    input: DesktopGoalCampaignRunInputV1,
  ): Promise<DesktopGoalCampaignRunOutputV1> {
    return runGoalCampaignImpl(this.#goalContext(), input);
  }

  public async mergeVerifiedGoal(input: {
    readonly goalRunId: string;
    readonly projectId: string | undefined;
    readonly writeGate: ToolWriteGateV1;
    confirm(title: string, detail: string): Promise<void>;
  }): Promise<TaskRuntimeModule.GoalRunStateV1> {
    return mergeVerifiedGoalImpl(this.#goalContext(), input);
  }

  public async pauseGoalRun(
    goalRunId: string,
    reason = "Paused by owner.",
  ): Promise<TaskRuntimeModule.GoalRunStateV1> {
    return pauseGoalRunImpl(this.#goalContext(), goalRunId, reason);
  }

  public async stopGoalRun(
    goalRunId: string,
    reason = "Stopped by owner.",
  ): Promise<TaskRuntimeModule.GoalRunStateV1> {
    return stopGoalRunImpl(this.#goalContext(), goalRunId, reason);
  }

  /**
   * Dismisses a coding team run from persisted history without ever touching
   * the owner's main repository. Active runs are stopped first; safe worktrees
   * inside `.teyrin-worktrees` are left untouched if already gone.
   */
  public async dismissGoalRun(goalRunId: string): Promise<boolean> {
    if (this.#activeGoalRunners.has(goalRunId)) {
      await this.stopGoalRun(goalRunId, "Discarded by owner.").catch(
        () => undefined,
      );
    }
    if (this.#activeParallelRuns.has(goalRunId)) {
      await this.stopParallelRun(goalRunId, "Discarded by owner.").catch(
        () => undefined,
      );
    }
    const removedExternal = this.#externalGoalRuns.delete(goalRunId);
    const [store, parallelStore] = await Promise.all([
      this.getGoalRunStore(),
      this.#getParallelRunStore(),
    ]);
    const removedGoal = await store.delete(goalRunId);
    const removedParallel = await parallelStore.delete(goalRunId);
    const removed = removedExternal || removedGoal || removedParallel;
    if (removed) {
      this.#lastParallelStepDiagnostics.delete(goalRunId);
      this.#nativeRepairEscalationsUsed.delete(goalRunId);
    }
    return removed;
  }

  /**
   * Removes orphaned runs whose repo or worktree lived strictly inside an OS
   * temporary directory and no longer exists on disk. Never auto-removes runs
   * pointing at real user repositories.
   */
  public async pruneStaleTempGoalRuns(): Promise<number> {
    const [store, parallelStore] = await Promise.all([
      this.getGoalRunStore(),
      this.#getParallelRunStore(),
    ]);
    const goals = await store.list({ reload: true });
    const parallels = await parallelStore.list();
    let pruned = 0;

    for (const goal of goals) {
      if (
        this.#activeGoalRunners.has(goal.goalRunId) ||
        this.#externalGoalRuns.has(goal.goalRunId) ||
        !goal.repoPath ||
        !isOsTempPath(goal.repoPath)
      ) {
        continue;
      }
      if (goal.worktreePath && !isOsTempPath(goal.worktreePath)) {
        continue;
      }
      const missingRepo = await isPathDefinitelyNotFound(goal.repoPath);
      const missingWorktree = goal.worktreePath
        ? await isPathDefinitelyNotFound(goal.worktreePath)
        : true;
      if (missingRepo && missingWorktree) {
        if (await store.delete(goal.goalRunId)) {
          pruned += 1;
        }
      }
    }

    for (const run of parallels) {
      if (this.#activeParallelRuns.has(run.runId)) continue;
      const candidateRepo = run.workspace?.repoPath;
      const candidateWorktree = run.integrationWorktree?.worktreePath;
      // Never auto-delete a run whose repo lives outside an OS temp directory
      // (even if its temporary integration worktree was cleaned up).
      if (!candidateRepo || !isOsTempPath(candidateRepo)) continue;
      if (candidateWorktree && !isOsTempPath(candidateWorktree)) continue;
      const missingRepo = await isPathDefinitelyNotFound(candidateRepo);
      const missingWorktree = candidateWorktree
        ? await isPathDefinitelyNotFound(candidateWorktree)
        : true;
      if (missingRepo && missingWorktree) {
        if (await parallelStore.delete(run.runId)) {
          pruned += 1;
        }
      }
    }

    return pruned;
  }

  public async resumeGoalRun(
    goalRunId: string,
    input: DesktopGoalCampaignResumeInputV1 = {},
  ): Promise<TaskRuntimeModule.GoalRunStateV1> {
    return resumeGoalRunImpl(this.#goalContext(), goalRunId, input);
  }

  public async getParallelRun(
    runId: string,
  ): Promise<TaskRuntimeModule.ParallelRunStateV1 | undefined> {
    return (await this.#getParallelRunStore()).get(runId);
  }

  public async pauseParallelRun(runId: string, reason?: string): Promise<void> {
    await this.#activeParallelRuns.get(runId)?.pause(runId, reason);
  }

  public async stopParallelRun(runId: string, reason?: string): Promise<void> {
    await this.#activeParallelRuns.get(runId)?.stop(runId, reason);
  }

  async #createInactiveParallelStepControlRunner(options?: {
    readonly allowUnknownPricedRoutes?: boolean;
    readonly allowUnknownPricedProviders?: readonly string[];
    readonly estimateStepSpendUsd?: (
      step: TaskRuntimeModule.ParallelStepStateV1,
    ) => number | null | undefined;
    readonly maxStepRetries?: number;
  }): Promise<TaskRuntimeModule.ParallelCampaignRunnerV1> {
    const taskRuntime = await loadTaskRuntime();
    const store = await this.#getParallelRunStore();
    const unsupported = async (): Promise<never> => {
      throw new Error(
        "Step control runner cannot execute campaign lifecycle phases.",
      );
    };
    return new taskRuntime.ParallelCampaignRunnerV1({
      store,
      ...(this.#now ? { now: this.#now } : {}),
      ...(this.#nowMs ? { nowMs: this.#nowMs } : {}),
      ...(options?.estimateStepSpendUsd
        ? { estimateStepSpendUsd: options.estimateStepSpendUsd }
        : {}),
      ...(options?.maxStepRetries !== undefined
        ? { maxStepRetries: options.maxStepRetries }
        : { maxStepRetries: 3 }),
      allowUnknownPricedRoutes: options?.allowUnknownPricedRoutes === true,
      ...(options?.allowUnknownPricedProviders !== undefined
        ? { allowUnknownPricedProviders: options.allowUnknownPricedProviders }
        : {}),
      plan: unsupported,
      prepareWorktree: unsupported,
      runStep: unsupported,
      integrate: unsupported,
      requestMergeApproval: unsupported,
      executeMerge: unsupported,
    });
  }

  public async pauseParallelStep(
    goalRunId: string,
    stepId: string,
    reason?: string,
  ): Promise<TaskRuntimeModule.GoalRunStateV1> {
    const taskRuntime = await loadTaskRuntime();
    const active = this.#activeParallelRuns.get(goalRunId);
    let updated: TaskRuntimeModule.ParallelRunStateV1;
    if (active) {
      updated = await active.pauseStep(goalRunId, stepId, reason);
    } else {
      const existing = await this.getParallelRun(goalRunId);
      if (!existing) throw new taskRuntime.GoalRunNotFoundError(goalRunId);
      const runner = await this.#createInactiveParallelStepControlRunner();
      updated = await runner.pauseStep(goalRunId, stepId, reason);
    }
    return (await publishParallelGoal(updated, this.#goalStateListeners)).state;
  }

  public async resumeParallelStep(
    goalRunId: string,
    stepId: string,
  ): Promise<TaskRuntimeModule.GoalRunStateV1> {
    const taskRuntime = await loadTaskRuntime();
    const active = this.#activeParallelRuns.get(goalRunId);
    let updated: TaskRuntimeModule.ParallelRunStateV1;
    if (active) {
      updated = await active.resumeStep(goalRunId, stepId);
    } else {
      const existing = await this.getParallelRun(goalRunId);
      if (!existing) throw new taskRuntime.GoalRunNotFoundError(goalRunId);
      const runner = await this.#createInactiveParallelStepControlRunner();
      updated = await runner.resumeStep(goalRunId, stepId);
    }
    return (await publishParallelGoal(updated, this.#goalStateListeners)).state;
  }

  public async cancelParallelStep(
    goalRunId: string,
    stepId: string,
    reason?: string,
  ): Promise<TaskRuntimeModule.GoalRunStateV1> {
    const taskRuntime = await loadTaskRuntime();
    const active = this.#activeParallelRuns.get(goalRunId);
    let updated: TaskRuntimeModule.ParallelRunStateV1;
    if (active) {
      updated = await active.cancelStep(goalRunId, stepId, reason);
    } else {
      const existing = await this.getParallelRun(goalRunId);
      if (!existing) throw new taskRuntime.GoalRunNotFoundError(goalRunId);
      const runner = await this.#createInactiveParallelStepControlRunner();
      updated = await runner.cancelStep(goalRunId, stepId, reason);
    }
    return (await publishParallelGoal(updated, this.#goalStateListeners)).state;
  }

  public async retryParallelStep(
    goalRunId: string,
    stepId: string,
    options?: {
      readonly maxRetries?: number;
      readonly estimateStepSpendUsd?: (
        step: TaskRuntimeModule.ParallelStepStateV1,
      ) => number | null | undefined;
      readonly allowUnknownPricedRoutes?: boolean;
      readonly allowUnknownPricedProviders?: readonly string[];
    },
  ): Promise<TaskRuntimeModule.GoalRunStateV1> {
    const taskRuntime = await loadTaskRuntime();
    const active = this.#activeParallelRuns.get(goalRunId);
    let updated: TaskRuntimeModule.ParallelRunStateV1;
    if (active) {
      updated = await active.retryStep(
        goalRunId,
        stepId,
        options?.maxRetries !== undefined
          ? { maxRetries: options.maxRetries }
          : undefined,
      );
    } else {
      const existing = await this.getParallelRun(goalRunId);
      if (!existing) throw new taskRuntime.GoalRunNotFoundError(goalRunId);
      const view = await parallelGoalView(existing);
      const defaults =
        options?.estimateStepSpendUsd === undefined &&
        this.#defaultGoalRunAdaptersFactory
          ? await this.#defaultGoalRunAdaptersFactory(view)
          : undefined;
      const estimateStepSpendUsd =
        options?.estimateStepSpendUsd ??
        (defaults
          ? (step: TaskRuntimeModule.ParallelStepStateV1) =>
              step.route && defaults.parallelWorkerCosts
                ? defaults.parallelWorkerCosts.get(
                    `${step.route.providerId}::${step.route.modelId}`,
                  )
                : defaults.parallelWorkerEstimate
          : (step: TaskRuntimeModule.ParallelStepStateV1) =>
              taskRuntime.isLocalOrchestratorRoute(step.route)
                ? null
                : undefined);
      const allowUnknownPricedProviders =
        options?.allowUnknownPricedProviders ??
        defaults?.allowUnknownPricedProviders;
      const runner = await this.#createInactiveParallelStepControlRunner({
        estimateStepSpendUsd,
        allowUnknownPricedRoutes:
          options?.allowUnknownPricedRoutes ??
          defaults?.allowUnknownPricedRoutes === true,
        ...(allowUnknownPricedProviders !== undefined
          ? { allowUnknownPricedProviders }
          : {}),
        maxStepRetries: options?.maxRetries ?? 3,
      });
      updated = await runner.retryStep(
        goalRunId,
        stepId,
        options?.maxRetries !== undefined
          ? { maxRetries: options.maxRetries }
          : undefined,
      );
    }
    return (await publishParallelGoal(updated, this.#goalStateListeners)).state;
  }

  public async escalateParallelStep(
    goalRunId: string,
    stepId: string,
    route: TaskRuntimeModule.OrchestratorRouteRefV1,
    engine?: string,
    options?: {
      readonly validateRoute?: (
        route: TaskRuntimeModule.OrchestratorRouteRefV1,
        state: TaskRuntimeModule.ParallelRunStateV1,
        engine?: string,
      ) => void | Promise<void>;
    },
  ): Promise<TaskRuntimeModule.GoalRunStateV1> {
    const taskRuntime = await loadTaskRuntime();
    const existing = await this.getParallelRun(goalRunId);
    if (!existing) throw new taskRuntime.GoalRunNotFoundError(goalRunId);
    // F01 invariant: restricted campaigns may NEVER escalate to a non-local route.
    if (
      existing.classification === "restricted" &&
      !taskRuntime.isLocalOrchestratorRoute(route)
    ) {
      throw new Error(
        `Cannot escalate restricted campaign step "${stepId}" to non-local route "${route.providerId}/${route.modelId}".`,
      );
    }
    if (options?.validateRoute) {
      await options.validateRoute(route, existing, engine);
    }
    const active = this.#activeParallelRuns.get(goalRunId);
    let updated: TaskRuntimeModule.ParallelRunStateV1;
    if (active) {
      updated = await active.escalateStep(goalRunId, stepId, route, engine);
    } else {
      const runner = await this.#createInactiveParallelStepControlRunner();
      updated = await runner.escalateStep(goalRunId, stepId, route, engine);
    }
    return (await publishParallelGoal(updated, this.#goalStateListeners)).state;
  }

  /**
   * Runs a dependency-aware, genuinely concurrent campaign using
   * `ParallelCampaignRunnerV1`. Each step is executed in its own isolated
   * worktree, verified and committed, then all step branches are merged into an
   * integration worktree and the combined result is verified before owner merge
   * approval.
   */
  public async runParallelCampaign(
    input: DesktopParallelCampaignRunInputV1,
  ): Promise<TaskRuntimeModule.ParallelRunStateV1> {
    return runParallelCampaignImpl(this.#parallelContext(), input);
  }
}

function isOsTempPath(candidatePath: string): boolean {
  const normalized = resolve(candidatePath);
  const sysTmp = resolve(tmpdir());
  const prefixes = [
    sysTmp.endsWith(sep) ? sysTmp : `${sysTmp}${sep}`,
    "/tmp/",
    "/private/tmp/",
    "/var/folders/",
    "/private/var/folders/",
  ];
  return prefixes.some((prefix) => normalized.startsWith(prefix));
}

async function isPathDefinitelyNotFound(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}
