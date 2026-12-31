import type * as TaskRuntimeModule from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};

import {
  loadTaskRuntime,
  MAX_CHECK_SUMMARY_CHARS,
  RECHECK_GOAL_BEFORE_MERGING,
  type DesktopGoalCampaignRunInputV1,
  type DesktopGoalCampaignRunOutputV1,
  type OrchestrationAgentActivityViewV1,
  type OrchestrationAgentRoleViewV1,
  type OrchestrationAgentStatusViewV1,
  type OrchestrationGoalStepViewV1,
  type OrchestrationIntegrationStageViewV1,
  type OrchestrationStageViewV1,
  type OrchestrationSummaryCheckViewV1,
  type OrchestrationSummaryViewV1,
} from "./types.js";

interface MutableAgentActivityEntry {
  readonly id: string;
  readonly role: OrchestrationAgentRoleViewV1;
  label: string;
  providerId?: string;
  modelId?: string;
  status: OrchestrationAgentStatusViewV1;
  currentActivity: string;
  stepTitle?: string;
  readonly startedAt: string;
  readonly startedAtMs: number;
  finishedAt?: string;
  elapsedMs?: number;
  costUsd?: number;
  readonly recentActions: string[];
}

const MAX_AGENT_RECENT_ACTIONS = 20;

/**
 * Tracks live spawned orchestration agents (Architect, Local Worker,
 * Independent Verifier, Bounded Repair, Cloud Escalation, Merge) across stages
 * and inner inspection/verification actions.
 */
export class OrchestrationAgentTracker {
  readonly #entries = new Map<string, MutableAgentActivityEntry>();
  readonly #listeners = new Set<() => void>();
  readonly #now: () => string;
  readonly #nowMs: () => number;

  public constructor(options?: {
    readonly now?: () => string;
    readonly nowMs?: () => number;
  }) {
    this.#now = options?.now ?? (() => new Date().toISOString());
    this.#nowMs = options?.nowMs ?? (() => Date.now());
  }

  public subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #notify(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch {
        // Live roster notifications must never interrupt orchestration.
      }
    }
  }

  #pushAction(entry: MutableAgentActivityEntry, action?: string): void {
    const cleaned = action?.replace(/\s+/gu, " ").trim().slice(0, 280);
    if (!cleaned) return;
    if (entry.recentActions[entry.recentActions.length - 1] === cleaned) return;
    entry.recentActions.push(cleaned);
    if (entry.recentActions.length > MAX_AGENT_RECENT_ACTIONS) {
      entry.recentActions.splice(
        0,
        entry.recentActions.length - MAX_AGENT_RECENT_ACTIONS,
      );
    }
  }

  public upsertAgent(input: {
    readonly id: string;
    readonly role: OrchestrationAgentRoleViewV1;
    readonly label: string;
    readonly providerId?: string;
    readonly modelId?: string;
    readonly status: OrchestrationAgentStatusViewV1;
    readonly currentActivity: string;
    readonly stepTitle?: string;
    readonly action?: string;
    readonly costUsd?: number;
    readonly elapsedMs?: number;
    readonly emit?: boolean;
  }): void {
    const nowIso = this.#now();
    const nowMs = this.#nowMs();
    let entry = this.#entries.get(input.id);
    if (!entry) {
      entry = {
        id: input.id,
        role: input.role,
        label: input.label,
        status: input.status,
        currentActivity: input.currentActivity,
        startedAt: nowIso,
        startedAtMs: nowMs,
        recentActions: [],
      };
      this.#entries.set(input.id, entry);
    }
    entry.label = input.label;
    entry.status = input.status;
    entry.currentActivity = input.currentActivity;
    if (input.providerId) entry.providerId = input.providerId;
    if (input.modelId) entry.modelId = input.modelId;
    if (input.stepTitle) entry.stepTitle = input.stepTitle;
    if (input.costUsd !== undefined && Number.isFinite(input.costUsd)) {
      entry.costUsd = input.costUsd;
    }
    if (input.status === "running") {
      delete entry.finishedAt;
      entry.elapsedMs =
        input.elapsedMs ?? Math.max(0, nowMs - entry.startedAtMs);
    } else if (
      input.status === "completed" ||
      input.status === "failed" ||
      input.status === "paused"
    ) {
      entry.finishedAt ??= nowIso;
      entry.elapsedMs =
        input.elapsedMs ?? Math.max(0, nowMs - entry.startedAtMs);
    }
    this.#pushAction(entry, input.action);
    if (input.emit !== false) {
      this.#notify();
    }
  }

  public recordAction(input: {
    readonly id: string;
    readonly role: OrchestrationAgentRoleViewV1;
    readonly label: string;
    readonly currentActivity: string;
    readonly action?: string;
    readonly providerId?: string;
    readonly modelId?: string;
    readonly stepTitle?: string;
    readonly costUsd?: number;
    readonly status?: OrchestrationAgentStatusViewV1;
  }): void {
    this.upsertAgent({
      ...input,
      status: input.status ?? "running",
      emit: true,
    });
  }

  public completeAgent(
    id: string,
    currentActivity: string,
    extra?: {
      readonly action?: string;
      readonly costUsd?: number;
      readonly elapsedMs?: number;
      readonly status?: "completed" | "failed" | "paused";
      readonly emit?: boolean;
    },
  ): void {
    const entry = this.#entries.get(id);
    if (!entry) return;
    this.upsertAgent({
      id: entry.id,
      role: entry.role,
      label: entry.label,
      ...(entry.providerId ? { providerId: entry.providerId } : {}),
      ...(entry.modelId ? { modelId: entry.modelId } : {}),
      ...(entry.stepTitle ? { stepTitle: entry.stepTitle } : {}),
      status: extra?.status ?? "completed",
      currentActivity,
      ...(extra?.action ? { action: extra.action } : {}),
      ...(extra?.costUsd !== undefined ? { costUsd: extra.costUsd } : {}),
      ...(extra?.elapsedMs !== undefined ? { elapsedMs: extra.elapsedMs } : {}),
      emit: extra?.emit ?? false,
    });
  }

  #finishRunningOthers(
    activeId: string | undefined,
    status: "completed" | "failed" | "paused",
    activity: string,
  ): void {
    for (const entry of this.#entries.values()) {
      if (entry.id !== activeId && entry.status === "running") {
        this.completeAgent(entry.id, activity, { status, emit: false });
      }
    }
  }

  public syncFromWorkPackageSnapshot(
    snapshot: TaskRuntimeModule.OrchestratorStageChangeSnapshotV1,
    stepTitle?: string,
  ): void {
    const pkg = snapshot.workPackage;
    const stage = snapshot.currentStage;
    const attempts = pkg.handoff.attempts;
    const latestAttemptFor = (
      attemptStage: TaskRuntimeModule.OrchestratorAttemptStageV1,
    ) => [...attempts].reverse().find((a) => a.stage === attemptStage);

    const archAttempt = latestAttemptFor("architect");
    const archCost = archAttempt?.costUsd;
    const archElapsed = archAttempt?.latencyMs;
    const archRoute = pkg.execution.architectRoute;
    const workerRoute = pkg.execution.localWorkerRoute ?? archRoute;
    const escalationRoute =
      pkg.execution.localFallbackRoute ?? pkg.execution.cloudEscalationRoute;

    if (stage === "architect") {
      this.upsertAgent({
        id: "architect",
        role: "architect",
        label: "Frontier Architect",
        ...(archRoute
          ? { providerId: archRoute.providerId, modelId: archRoute.modelId }
          : {}),
        ...(stepTitle ? { stepTitle } : {}),
        status: "running",
        currentActivity: "Analyzing repository & planning changes",
        emit: false,
      });
      return;
    }

    if (stage === "worktree") {
      if (this.#entries.has("architect") || archAttempt) {
        this.upsertAgent({
          id: "architect",
          role: "architect",
          label: "Frontier Architect",
          ...(archAttempt?.providerId || archRoute?.providerId
            ? { providerId: archAttempt?.providerId ?? archRoute?.providerId }
            : {}),
          ...(archAttempt?.modelId || archRoute?.modelId
            ? { modelId: archAttempt?.modelId ?? archRoute?.modelId }
            : {}),
          ...(stepTitle ? { stepTitle } : {}),
          status: "completed",
          currentActivity: "Plan & verification checks ready",
          ...(archCost !== undefined ? { costUsd: archCost } : {}),
          ...(archElapsed !== undefined ? { elapsedMs: archElapsed } : {}),
          emit: false,
        });
      }
      return;
    }

    if (stage === "local_worker") {
      if (this.#entries.get("architect")?.status === "running") {
        this.completeAgent("architect", "Plan & verification checks ready", {
          ...(archCost !== undefined ? { costUsd: archCost } : {}),
          ...(archElapsed !== undefined ? { elapsedMs: archElapsed } : {}),
        });
      }
      this.#finishRunningOthers("local_worker", "completed", "Completed");
      this.upsertAgent({
        id: "local_worker",
        role: "local_worker",
        label: "Local Worker",
        ...(workerRoute
          ? { providerId: workerRoute.providerId, modelId: workerRoute.modelId }
          : {}),
        ...(stepTitle ? { stepTitle } : {}),
        status: "running",
        currentActivity: "Inspecting worktree & implementing edits",
        emit: false,
      });
      return;
    }

    if (stage === "local_repair") {
      const repairCount = attempts.filter(
        (a) => a.stage === "local_repair",
      ).length;
      if (this.#entries.get("verifier")?.status === "running") {
        this.completeAgent(
          "verifier",
          pkg.handoff.verificationSummary ?? "Verification failed",
          { status: "failed" },
        );
      }
      this.#finishRunningOthers("local_repair", "completed", "Completed");
      this.upsertAgent({
        id: "local_repair",
        role: "local_repair",
        label: "Local Repair",
        ...(workerRoute
          ? { providerId: workerRoute.providerId, modelId: workerRoute.modelId }
          : {}),
        ...(stepTitle ? { stepTitle } : {}),
        status: "running",
        currentActivity: `Repairing verification failures (attempt ${repairCount + 1})`,
        emit: false,
      });
      return;
    }

    if (stage === "verifier") {
      const lastWorkerAttempt = [...attempts]
        .reverse()
        .find(
          (a) =>
            a.stage === "local_worker" ||
            a.stage === "local_repair" ||
            a.stage === "cloud_escalation",
        );
      if (lastWorkerAttempt) {
        const workerId = lastWorkerAttempt.stage;
        if (this.#entries.has(workerId)) {
          this.completeAgent(
            workerId,
            lastWorkerAttempt.summary ??
              ((lastWorkerAttempt.changedFiles?.length ?? 0) > 0
                ? "Submitted edits for verification"
                : "Returned no file changes"),
            {
              ...(lastWorkerAttempt.costUsd !== undefined
                ? { costUsd: lastWorkerAttempt.costUsd }
                : {}),
              ...(lastWorkerAttempt.latencyMs !== undefined
                ? { elapsedMs: lastWorkerAttempt.latencyMs }
                : {}),
            },
          );
        }
      }
      this.#finishRunningOthers(
        "verifier",
        "completed",
        "Handed to the verifier",
      );
      this.upsertAgent({
        id: "verifier",
        role: "verifier",
        label: "Independent Verifier",
        ...(stepTitle ? { stepTitle } : {}),
        status: "running",
        currentActivity:
          pkg.verification.commands.length > 0
            ? `Running ${pkg.verification.commands.length} verification ${pkg.verification.commands.length === 1 ? "check" : "checks"}`
            : "Checking worktree diff & boundaries",
        emit: false,
      });
      return;
    }

    if (stage === "cloud_escalation") {
      if (this.#entries.get("verifier")?.status === "running") {
        this.completeAgent(
          "verifier",
          pkg.handoff.verificationSummary ?? "Verification failed",
          { status: "failed" },
        );
      }
      this.#finishRunningOthers("cloud_escalation", "completed", "Completed");
      this.upsertAgent({
        id: "cloud_escalation",
        role: "cloud_escalation",
        label: "Model Escalation",
        ...(escalationRoute
          ? {
              providerId: escalationRoute.providerId,
              modelId: escalationRoute.modelId,
            }
          : {}),
        ...(stepTitle ? { stepTitle } : {}),
        status: "running",
        currentActivity: pkg.handoff.escalationReason ?? "Trying another model",
        emit: false,
      });
      return;
    }

    if (stage === "merge_approval") {
      this.#finishRunningOthers(
        "merge",
        "completed",
        pkg.handoff.verificationSummary ?? "Verified",
      );
      if (this.#entries.has("verifier")) {
        this.completeAgent(
          "verifier",
          pkg.handoff.verificationSummary ?? "All verification checks passed",
          { status: "completed" },
        );
      }
      this.upsertAgent({
        id: "merge",
        role: "merge",
        label: "Merge Gate",
        ...(stepTitle ? { stepTitle } : {}),
        status: "paused",
        currentActivity: "Awaiting owner merge approval",
        emit: false,
      });
      return;
    }

    if (stage === "merge") {
      this.#finishRunningOthers("merge", "completed", "Verified");
      this.upsertAgent({
        id: "merge",
        role: "merge",
        label: "Merge Gate",
        ...(stepTitle ? { stepTitle } : {}),
        status: "running",
        currentActivity: `Merging ${pkg.context.worktreeBranch} into ${pkg.context.baseBranch}`,
        emit: false,
      });
      return;
    }

    this.syncFromWorkPackageFinal(pkg, stepTitle);
  }

  public syncFromWorkPackageFinal(
    pkg: TaskRuntimeModule.WorkPackageV1,
    stepTitle?: string,
  ): void {
    const status = pkg.handoff.status;
    if (status === "completed") {
      this.#finishRunningOthers("merge", "completed", "Completed");
      if (this.#entries.has("verifier")) {
        this.completeAgent(
          "verifier",
          pkg.handoff.verificationSummary ?? "Verification passed",
          { status: "completed" },
        );
      }
      if (pkg.handoff.mergeCommitSha || this.#entries.has("merge")) {
        this.upsertAgent({
          id: "merge",
          role: "merge",
          label: "Merge Gate",
          ...(stepTitle ? { stepTitle } : {}),
          status: "completed",
          currentActivity: pkg.handoff.mergeCommitSha
            ? `Merged at ${pkg.handoff.mergeCommitSha.slice(0, 10)}`
            : "Completed",
          ...(pkg.handoff.mergeCommitSha
            ? {
                action: `Merged commit ${pkg.handoff.mergeCommitSha.slice(0, 10)}`,
              }
            : {}),
          emit: false,
        });
      }
      return;
    }

    if (status === "awaiting_merge_approval") {
      this.#finishRunningOthers("merge", "completed", "Verified");
      if (this.#entries.has("verifier")) {
        this.completeAgent(
          "verifier",
          pkg.handoff.verificationSummary ?? "Verification passed",
          { status: "completed" },
        );
      }
      this.upsertAgent({
        id: "merge",
        role: "merge",
        label: "Merge Gate",
        ...(stepTitle ? { stepTitle } : {}),
        status: "paused",
        currentActivity: "Awaiting owner merge approval",
        emit: false,
      });
      return;
    }

    if (status === "cancelled") {
      this.#finishRunningOthers(undefined, "paused", "Cancelled");
      return;
    }

    if (
      status === "needs_verification" ||
      status === "failed" ||
      status === "needs_reconciliation"
    ) {
      const reason =
        pkg.handoff.verificationSummary ??
        pkg.handoff.escalationReason ??
        "Verification did not pass";
      if (this.#entries.get("verifier")?.status === "running") {
        this.completeAgent("verifier", reason, { status: "failed" });
      }
      this.#finishRunningOthers(undefined, "failed", reason);
    }
  }

  public syncFromGoalState(goalState: TaskRuntimeModule.GoalRunStateV1): void {
    const runningStep =
      goalState.steps.find((step) => step.status === "running") ??
      goalState.steps[goalState.currentStepIndex];
    const stepTitle = runningStep?.title;

    if (goalState.status === "planning") {
      if (!this.#entries.has("architect")) {
        this.upsertAgent({
          id: "architect",
          role: "architect",
          label: "Frontier Architect",
          ...(goalState.architectRoute
            ? {
                providerId: goalState.architectRoute.providerId,
                modelId: goalState.architectRoute.modelId,
              }
            : {}),
          status: "running",
          currentActivity: "Planning goal steps in worktree",
          emit: false,
        });
      }
      return;
    }

    if (goalState.status === "running") {
      if (this.#entries.get("architect")?.status === "running") {
        this.completeAgent(
          "architect",
          `Planned ${goalState.steps.length} step(s)`,
          { action: `Planned ${goalState.steps.length} step(s)` },
        );
      }
      return;
    }

    if (goalState.status === "awaiting_merge_approval") {
      this.#finishRunningOthers("merge", "completed", "Verified");
      if (this.#entries.has("verifier")) {
        this.completeAgent(
          "verifier",
          `All ${goalState.steps.length} step(s) verified`,
          { status: "completed" },
        );
      }
      this.upsertAgent({
        id: "merge",
        role: "merge",
        label: "Merge Gate",
        ...(stepTitle ? { stepTitle } : {}),
        status: "paused",
        currentActivity: "Awaiting owner merge approval",
        action: `All ${goalState.steps.length} step(s) verified on ${goalState.worktreeBranch}`,
        emit: false,
      });
      return;
    }

    if (goalState.status === "completed") {
      this.#finishRunningOthers(undefined, "completed", "Completed");
      return;
    }

    if (
      goalState.status === "paused" ||
      goalState.status === "cancelled" ||
      goalState.status === "budget_reached"
    ) {
      this.#finishRunningOthers(
        undefined,
        "paused",
        goalState.pausedReason ?? "Paused",
      );
      return;
    }

    if (goalState.status === "stalled" || goalState.status === "failed") {
      this.#finishRunningOthers(
        undefined,
        "failed",
        goalState.lastError ?? goalState.pausedReason ?? "Failed",
      );
    }
  }

  public snapshot(): readonly OrchestrationAgentActivityViewV1[] {
    const out: OrchestrationAgentActivityViewV1[] = [];
    for (const entry of this.#entries.values()) {
      out.push({
        id: entry.id,
        role: entry.role,
        label: entry.label,
        ...(entry.providerId ? { providerId: entry.providerId } : {}),
        ...(entry.modelId ? { modelId: entry.modelId } : {}),
        status: entry.status,
        currentActivity: entry.currentActivity,
        ...(entry.stepTitle ? { stepTitle: entry.stepTitle } : {}),
        startedAt: entry.startedAt,
        ...(entry.finishedAt ? { finishedAt: entry.finishedAt } : {}),
        ...(entry.elapsedMs !== undefined
          ? { elapsedMs: entry.elapsedMs }
          : {}),
        ...(entry.costUsd !== undefined ? { costUsd: entry.costUsd } : {}),
        ...(entry.recentActions.length > 0
          ? { recentActions: [...entry.recentActions] }
          : {}),
      });
    }
    return out;
  }
}

/**
 * Maps a `WorkPackageV1` snapshot into the renderer-safe
 * `OrchestrationSummaryViewV1` wire contract.
 */
const SETTLED_ORCHESTRATION_STAGES: ReadonlySet<OrchestrationStageViewV1> =
  new Set([
    "awaiting_merge_approval",
    "cancelled",
    "completed",
    "failed",
    "needs_reconciliation",
    "needs_verification",
    "paused",
  ]);

/**
 * The card after the owner pressed Stop (M10): the run is "cancelled", no
 * agent is shown working, a running step goes back to pending (as the goal
 * store does) and Pause is no longer offered. A run that had already settled
 * is left as it was.
 */
export function stoppedOrchestrationSummary(
  summary: OrchestrationSummaryViewV1,
  stoppedAt: string,
  reason = "Stopped by owner.",
): OrchestrationSummaryViewV1 {
  if (SETTLED_ORCHESTRATION_STAGES.has(summary.status)) return summary;
  return {
    ...summary,
    status: "cancelled",
    currentStage: "Stopped",
    canPause: false,
    pausedReason: reason,
    ...(summary.agents
      ? {
          agents: summary.agents.map((agent) =>
            agent.status === "running" || agent.status === "queued"
              ? {
                  ...agent,
                  status: "paused" as const,
                  currentActivity: "Stopped",
                  finishedAt: agent.finishedAt ?? stoppedAt,
                }
              : agent,
          ),
        }
      : {}),
    ...(summary.goalSteps
      ? {
          goalSteps: summary.goalSteps.map((step) =>
            /^(?:running|active|in_progress)$/iu.test(step.status)
              ? { ...step, status: "pending" }
              : step,
          ),
        }
      : {}),
  };
}

export function mapWorkPackageToSummaryViewV1(
  workPackage: TaskRuntimeModule.WorkPackageV1,
  options?: {
    readonly reconciliationPendingCount?: number;
    readonly lastVerificationPassed?: boolean;
    readonly agents?: readonly OrchestrationAgentActivityViewV1[];
  },
): OrchestrationSummaryViewV1 {
  const status = mapHandoffStatusToStageView(
    workPackage.handoff.status,
    workPackage.handoff.currentStage,
  );
  const localAttempts = workPackage.handoff.attempts.filter(
    (attempt) =>
      attempt.stage === "local_worker" || attempt.stage === "local_repair",
  ).length;
  const repairAttempts = Math.max(0, localAttempts - 1);
  const cloudEscalated =
    workPackage.handoff.status === "escalating" ||
    workPackage.handoff.currentStage === "cloud_escalation" ||
    workPackage.handoff.attempts.some(
      (attempt) => attempt.stage === "cloud_escalation",
    );

  const checks: OrchestrationSummaryCheckViewV1[] =
    workPackage.verification.checks.map((check) => {
      const rawSummary = check.errorMessage ?? check.outputPreview;
      const summary =
        typeof rawSummary === "string" && rawSummary.trim().length > 0
          ? rawSummary.trim().slice(0, MAX_CHECK_SUMMARY_CHARS)
          : undefined;
      return {
        name: check.command,
        passed: check.passed,
        ...(summary !== undefined ? { summary } : {}),
      };
    });

  const latestVerifiedAttempt = [...workPackage.handoff.attempts]
    .reverse()
    .find((attempt) => attempt.verifiedPassed !== undefined);
  const verificationPassed =
    options?.lastVerificationPassed !== undefined
      ? options.lastVerificationPassed
      : checks.length > 0
        ? checks.every((check) => check.passed)
        : latestVerifiedAttempt?.verifiedPassed;

  return {
    workPackageId: workPackage.identity.workPackageId,
    status,
    currentStage: workPackage.handoff.currentStage,
    goal: workPackage.intent.goal,
    ...(workPackage.context.baseBranch
      ? { baseBranch: workPackage.context.baseBranch }
      : {}),
    ...(workPackage.context.worktreeBranch
      ? { worktreeBranch: workPackage.context.worktreeBranch }
      : {}),
    localAttempts,
    repairAttempts,
    maxLocalRepairAttempts: workPackage.execution.maxLocalRepairAttempts,
    cloudEscalated,
    spentUsd: workPackage.execution.spentUsd,
    maxSpendUsd: workPackage.execution.maxSpendUsd,
    ...(workPackage.execution.runUntilComplete === true
      ? { runUntilComplete: true }
      : {}),
    ...(verificationPassed !== undefined ? { verificationPassed } : {}),
    ...(workPackage.handoff.verificationSummary
      ? { verificationSummary: workPackage.handoff.verificationSummary }
      : {}),
    ...(workPackage.handoff.mergeCommitSha
      ? { mergeCommitSha: workPackage.handoff.mergeCommitSha }
      : {}),
    ...(workPackage.handoff.escalationReason
      ? { escalationReason: workPackage.handoff.escalationReason }
      : {}),
    ...(options?.reconciliationPendingCount !== undefined &&
    options.reconciliationPendingCount > 0
      ? { reconciliationPendingCount: options.reconciliationPendingCount }
      : {}),
    ...(checks.length > 0 ? { checks } : {}),
    ...(options?.agents && options.agents.length > 0
      ? { agents: options.agents }
      : {}),
  };
}

function mapHandoffStatusToStageView(
  status: TaskRuntimeModule.WorkPackageHandoffStatusV1,
  currentStage: TaskRuntimeModule.OrchestratorStageV1,
): OrchestrationStageViewV1 {
  if (currentStage === "worktree" && status === "implementing") {
    return "preparing_worktree";
  }
  if (status === "draft") {
    return "architecting";
  }
  return status;
}

/**
 * Maps a checkpointed `GoalRunStateV1` into the renderer-safe
 * `OrchestrationSummaryViewV1` contract.
 */
export function mapGoalRunToSummaryViewV1(
  goalState: TaskRuntimeModule.GoalRunStateV1,
  latestStepSummary?: OrchestrationSummaryViewV1,
  agents?: readonly OrchestrationAgentActivityViewV1[],
): OrchestrationSummaryViewV1 {
  const statusMap: Record<
    TaskRuntimeModule.GoalRunStatusV1,
    OrchestrationStageViewV1
  > = {
    planning: "architecting",
    running: latestStepSummary?.status ?? "implementing",
    paused: "paused",
    stalled: "needs_verification",
    budget_reached: "needs_verification",
    awaiting_merge_approval: "awaiting_merge_approval",
    completed: "completed",
    failed: "failed",
    cancelled: "cancelled",
  };

  const completedSteps = goalState.steps.filter(
    (step) => step.status === "completed",
  ).length;
  const totalSteps = goalState.steps.length;
  const localAttempts = latestStepSummary?.localAttempts ?? 0;
  const repairAttempts =
    latestStepSummary?.repairAttempts ?? Math.max(0, localAttempts - 1);
  const canPause =
    goalState.status === "planning" || goalState.status === "running";
  const needsFinalVerification =
    goalState.status === "awaiting_merge_approval" &&
    !(
      goalState.finalVerification?.passed &&
      goalState.finalVerification.commitSha
    );
  const canResume =
    needsFinalVerification ||
    goalState.status === "paused" ||
    goalState.status === "stalled" ||
    goalState.status === "budget_reached" ||
    goalState.status === "failed";
  const verificationPassed = needsFinalVerification
    ? false
    : (goalState.finalVerification?.passed ??
      (goalState.status === "completed"
        ? true
        : latestStepSummary?.verificationPassed));
  const stepVerificationSummary =
    goalState.finalVerification?.summary ??
    latestStepSummary?.verificationSummary;
  const reasonText = needsFinalVerification
    ? RECHECK_GOAL_BEFORE_MERGING
    : (goalState.pausedReason ?? goalState.lastError);
  const verificationSummary =
    stepVerificationSummary &&
    reasonText &&
    !reasonText.includes(stepVerificationSummary) &&
    (goalState.status === "stalled" ||
      goalState.status === "failed" ||
      goalState.status === "budget_reached")
      ? `${stepVerificationSummary} (${reasonText})`
      : (reasonText ?? stepVerificationSummary);
  const effectiveAgents = agents ?? latestStepSummary?.agents;

  return {
    workPackageId: latestStepSummary?.workPackageId ?? goalState.goalRunId,
    status: needsFinalVerification
      ? "needs_verification"
      : statusMap[goalState.status],
    currentStage:
      goalState.status === "running"
        ? (latestStepSummary?.currentStage ?? "running")
        : needsFinalVerification
          ? "needs_verification"
          : goalState.status,
    goal: goalState.goal,
    baseBranch: goalState.baseBranch,
    ...(goalState.worktreeBranch
      ? { worktreeBranch: goalState.worktreeBranch }
      : {}),
    localAttempts,
    repairAttempts,
    maxLocalRepairAttempts:
      latestStepSummary?.maxLocalRepairAttempts ??
      goalState.maxLocalRepairAttempts ??
      2,
    cloudEscalated: latestStepSummary?.cloudEscalated ?? false,
    spentUsd: goalState.spentUsd,
    maxSpendUsd: goalState.maxSpendUsd,
    ...(verificationPassed !== undefined ? { verificationPassed } : {}),
    ...(verificationSummary ? { verificationSummary } : {}),
    ...(goalState.finalVerification
      ? {
          checks: goalState.finalVerification.checks.map((check) => ({
            name: check.command,
            passed: check.passed,
            summary: check.errorMessage ?? check.outputPreview,
          })),
        }
      : latestStepSummary?.checks
        ? { checks: latestStepSummary.checks }
        : {}),
    ...(effectiveAgents && effectiveAgents.length > 0
      ? { agents: effectiveAgents }
      : {}),
    runUntilComplete: true,
    stepAttempt: Math.min(
      goalState.maxConsecutiveFailures,
      goalState.status === "running" || goalState.status === "planning"
        ? goalState.consecutiveFailures + 1
        : Math.max(1, goalState.consecutiveFailures),
    ),
    maxStepAttempts: goalState.maxConsecutiveFailures,
    goalRunId: goalState.goalRunId,
    goalSteps: goalState.steps.map((step) => ({
      id: step.id,
      title: step.title,
      status: step.status,
    })),
    completedSteps,
    totalSteps,
    elapsedMs: goalState.elapsedMs,
    canPause,
    canResume,
    ...(goalState.pausedReason ? { pausedReason: goalState.pausedReason } : {}),
  };
}

export async function parallelGoalView(
  state: TaskRuntimeModule.ParallelRunStateV1,
): Promise<TaskRuntimeModule.GoalRunStateV1> {
  const taskRuntime = await loadTaskRuntime();
  const status =
    state.status === "running" && state.steps.length === 0
      ? "planning"
      : state.status === "merging"
        ? "awaiting_merge_approval"
        : state.status === "needs_reconciliation"
          ? "stalled"
          : state.status;
  return {
    schemaVersion: taskRuntime.GOAL_RUN_STATE_V1_SCHEMA_VERSION,
    goalRunId: state.runId,
    goal: state.goal,
    workspaceId: state.workspaceId,
    baseBranch: state.baseBranch,
    baseHeadSha: state.workspace?.baseHeadSha ?? "",
    worktreeBranch: state.integrationWorktree?.worktreeBranch ?? "",
    worktreePath: state.integrationWorktree?.worktreePath ?? "",
    runUntilComplete: true,
    status,
    steps: state.steps,
    currentStepIndex:
      state.steps.findIndex((step) => step.status !== "completed") < 0
        ? state.steps.length
        : state.steps.findIndex((step) => step.status !== "completed"),
    elapsedMs: state.elapsedMs,
    spentUsd: state.spentUsd,
    maxSpendUsd: state.maxSpendUsd,
    consecutiveFailures: 0,
    maxConsecutiveFailures: 1,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    ...(state.workspace
      ? {
          repoPath: state.workspace.repoPath,
          verificationCommands: state.workspace.verificationCommands,
          workerWritablePaths: state.workspace.workerWritablePaths,
          verifierProtectedPaths: state.workspace.verifierProtectedPaths,
        }
      : {}),
    ...(state.owner?.chatRunId ? { runId: state.owner.chatRunId } : {}),
    ...(state.owner?.conversationId
      ? { conversationId: state.owner.conversationId }
      : {}),
    ...(state.owner?.taskId ? { taskId: state.owner.taskId } : {}),
    ...(state.owner?.workerRoute
      ? { localWorkerRoute: state.owner.workerRoute }
      : {}),
    ...(state.classification ? { classification: state.classification } : {}),
    ...(state.projectId ? { projectId: state.projectId } : {}),
    ...(state.requiredFiles !== undefined
      ? { requiredFiles: [...state.requiredFiles] }
      : {}),
    ...(state.pausedReason ? { pausedReason: state.pausedReason } : {}),
    ...(state.lastError ? { lastError: state.lastError } : {}),
    ...(state.finalVerification
      ? { finalVerification: state.finalVerification }
      : {}),
  };
}

export async function publishParallelGoal(
  state: TaskRuntimeModule.ParallelRunStateV1,
  goalStateListeners: ReadonlySet<
    (
      state: TaskRuntimeModule.GoalRunStateV1,
      summary: OrchestrationSummaryViewV1,
    ) => void
  >,
  callback?: DesktopGoalCampaignRunInputV1["onSummaryUpdated"],
  agentTracker?: OrchestrationAgentTracker,
): Promise<DesktopGoalCampaignRunOutputV1> {
  const goal = await parallelGoalView(state);
  const workerRoleToAgentMeta = (
    role: TaskRuntimeModule.OrchestrationWorkerRoleV1 | undefined,
  ): {
    readonly role: OrchestrationAgentRoleViewV1;
    readonly label: string;
  } => {
    switch (role) {
      case "research":
        return { role: "subagent", label: "Research worker" };
      case "repair":
        return { role: "local_repair", label: "Repair worker" };
      case "specialist":
        return { role: "subagent", label: "Specialist worker" };
      case "implementation":
      default:
        return { role: "local_worker", label: "Implementation worker" };
    }
  };
  const trackedSnapshot = agentTracker?.snapshot() ?? [];
  const trackedWorker = trackedSnapshot.find(
    (agent) => agent.role === "local_worker",
  );
  const stepAgents: OrchestrationAgentActivityViewV1[] = state.steps
    .filter((step) => step.startedAt)
    .map((step) => {
      const meta = workerRoleToAgentMeta(step.workerRole);
      const providerId =
        step.route?.providerId ??
        state.owner?.workerRoute?.providerId ??
        trackedWorker?.providerId;
      const modelId =
        step.route?.modelId ??
        state.owner?.workerRoute?.modelId ??
        trackedWorker?.modelId;
      const startMs = Date.parse(step.startedAt!);
      const endIso = step.finishedAt ?? step.lastHeartbeatAt;
      const endMs = endIso ? Date.parse(endIso) : Number.NaN;
      const elapsedMs =
        Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
          ? endMs - startMs
          : undefined;
      const attachTrackedActions =
        state.steps.length === 1 &&
        trackedWorker?.recentActions &&
        trackedWorker.recentActions.length > 0;
      return {
        id: step.id,
        role: meta.role,
        label: meta.label,
        ...(providerId ? { providerId } : {}),
        ...(modelId ? { modelId } : {}),
        stepTitle: step.title,
        currentActivity:
          step.progressNote ??
          step.verificationSummary ??
          step.lastError ??
          step.title,
        status:
          step.status === "pending"
            ? "queued"
            : step.status === "cancelled"
              ? "failed"
              : step.status,
        startedAt: step.startedAt!,
        ...(step.finishedAt ? { finishedAt: step.finishedAt } : {}),
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        ...(attachTrackedActions
          ? { recentActions: [...trackedWorker.recentActions!] }
          : {}),
      };
    });
  const allStepsCompleted =
    state.steps.length > 0 &&
    state.steps.every((step) => step.status === "completed");
  const agents: OrchestrationAgentActivityViewV1[] = [];
  for (const tracked of trackedSnapshot) {
    if (tracked.role === "architect") {
      agents.push(tracked);
    }
  }
  agents.push(...stepAgents);
  if (state.finalVerification) {
    const checkActions = state.finalVerification.checks.map(
      (check) => `${check.passed ? "Passed" : "Failed"} ${check.command}`,
    );
    agents.push({
      id: "verifier",
      role: "verifier",
      label: "Independent Verifier",
      status: state.finalVerification.passed ? "completed" : "failed",
      currentActivity: state.finalVerification.summary,
      startedAt: state.updatedAt,
      finishedAt: state.updatedAt,
      ...(checkActions.length > 0 ? { recentActions: checkActions } : {}),
    });
  } else if (allStepsCompleted && state.status === "running") {
    agents.push({
      id: "verifier",
      role: "verifier",
      label: "Independent Verifier",
      status: "running",
      currentActivity: "Running combined verification",
      startedAt: state.updatedAt,
    });
  }
  if (
    state.status === "awaiting_merge_approval" ||
    state.status === "merging" ||
    state.status === "completed" ||
    state.status === "needs_reconciliation"
  ) {
    agents.push({
      id: "merge",
      role: "merge",
      label: "Merge Gate",
      status:
        state.status === "completed"
          ? "completed"
          : state.status === "merging"
            ? "running"
            : "paused",
      currentActivity:
        state.status === "completed"
          ? "Merged verified commit"
          : state.status === "merging"
            ? "Merging verified commit"
            : state.status === "needs_reconciliation"
              ? "Merge interrupted — needs reconciliation"
              : "Awaiting owner merge approval",
      startedAt: state.updatedAt,
      ...(state.status === "completed" ? { finishedAt: state.updatedAt } : {}),
    });
  }
  const baseSummary = mapGoalRunToSummaryViewV1(goal, undefined, agents);
  const activeConcurrency = state.steps.filter(
    (step) => step.status === "running",
  ).length;
  const integrationStage: OrchestrationIntegrationStageViewV1 =
    state.status === "completed"
      ? "completed"
      : state.status === "merging"
        ? "merging"
        : state.status === "needs_reconciliation"
          ? "needs_reconciliation"
          : state.status === "awaiting_merge_approval"
            ? "awaiting_merge_approval"
            : state.status === "running" && allStepsCompleted
              ? "verifying"
              : state.status === "failed" && allStepsCompleted
                ? "failed"
                : "idle";
  const status: OrchestrationStageViewV1 =
    state.status === "merging"
      ? "merging"
      : state.status === "needs_reconciliation"
        ? "needs_reconciliation"
        : state.status === "running" && allStepsCompleted
          ? "verifying"
          : baseSummary.status;
  const currentStage =
    state.status === "merging"
      ? "merging"
      : state.status === "needs_reconciliation"
        ? "needs_reconciliation"
        : state.status === "running" && allStepsCompleted
          ? "integrating"
          : baseSummary.currentStage;
  const goalSteps: OrchestrationGoalStepViewV1[] = state.steps.map((step) => {
    const providerId =
      step.route?.providerId ?? state.owner?.workerRoute?.providerId;
    const modelId = step.route?.modelId ?? state.owner?.workerRoute?.modelId;
    return {
      id: step.id,
      title: step.title,
      status: step.status,
      ...(providerId ? { providerId } : {}),
      ...(modelId ? { modelId } : {}),
      ...(step.workerRole ? { workerRole: step.workerRole } : {}),
      ...(step.engine ? { engine: step.engine } : {}),
      ...(step.lastHeartbeatAt
        ? { lastHeartbeatAt: step.lastHeartbeatAt }
        : {}),
      ...(step.dependencies.length > 0
        ? { dependencies: [...step.dependencies] }
        : {}),
      ...(step.health ? { health: step.health } : {}),
      ...(step.progressNote ? { progressNote: step.progressNote } : {}),
      ...(step.pausedReason ? { pausedReason: step.pausedReason } : {}),
      ...(step.escalations !== undefined && step.escalations > 0
        ? { escalations: step.escalations }
        : {}),
      ...(step.handoffNotes && step.handoffNotes.length > 0
        ? { handoffNotesCount: step.handoffNotes.length }
        : {}),
    };
  });
  const mergeCommitSha =
    state.mergeCommitSha ??
    (state.status === "completed"
      ? state.finalVerification?.commitSha
      : undefined);
  const summary: OrchestrationSummaryViewV1 = {
    ...baseSummary,
    status,
    currentStage,
    goalSteps,
    parallelMode: true,
    activeConcurrency,
    maxConcurrency: state.maxConcurrency,
    reservedSpendUsd: state.reservedSpendUsd,
    integrationStage,
    ...(mergeCommitSha ? { mergeCommitSha } : {}),
    ...(state.status === "needs_reconciliation"
      ? { reconciliationPendingCount: 1 }
      : {}),
  };
  for (const listener of goalStateListeners) {
    try {
      listener(goal, summary);
    } catch {
      /* A listener cannot interrupt execution. */
    }
  }
  await callback?.(summary, goal);
  return { state: goal, summary };
}
