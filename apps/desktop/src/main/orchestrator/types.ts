import type { DataClassification } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type * as TaskRuntimeModule from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};

import type { ApprovalBrokerV1 } from "../approval-broker.js";
import type {
  ToolWriteGateV1,
  ToolWriteRequestV1,
} from "../connector-tools.js";
import type { HostGit, HostGitAuthorV1 } from "../host-git.js";
import type { RuntimeProviderDefinition } from "../local-cli-providers.js";
import type {
  AutoRouteDecisionV1,
  AvailableModelV1,
  CampaignPinnedRoutesInputV1,
  OrderCandidatesOptionsV1,
  RouteTableV1,
  RoutingPresetV1,
  ScorecardChampionRouteV1,
} from "../model-routes.js";
import type {
  ModelScorecardBucketV1,
  ModelScorecardStoreV1,
} from "../model-scorecard.js";
import type {
  ActionAuthorityV1,
  ActionLedgerV1,
  ToolApprovalPolicyEvaluationV1,
  ToolApprovalPreferencesV1,
  ToolApproverV1,
} from "../tool-approval.js";
import type { OrchestrationAgentTracker } from "./views.js";

export type OrchestrationStageViewV1 =
  | "architecting"
  | "preparing_worktree"
  | "implementing"
  | "verifying"
  | "repairing"
  | "escalating"
  | "awaiting_merge_approval"
  | "merging"
  | "completed"
  | "needs_verification"
  | "needs_reconciliation"
  | "paused"
  | "failed"
  | "cancelled";

export interface OrchestrationSummaryCheckViewV1 {
  readonly name: string;
  readonly passed: boolean;
  readonly summary?: string;
}

export type OrchestrationAgentRoleViewV1 =
  | "architect"
  | "local_worker"
  | "local_repair"
  | "verifier"
  | "cloud_escalation"
  | "merge"
  | "subagent";

export type OrchestrationAgentStatusViewV1 =
  "queued" | "running" | "completed" | "paused" | "failed";

export interface OrchestrationAgentActivityViewV1 {
  readonly id: string;
  readonly role: OrchestrationAgentRoleViewV1;
  readonly label: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly status: OrchestrationAgentStatusViewV1;
  readonly currentActivity: string;
  readonly stepTitle?: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly elapsedMs?: number;
  readonly costUsd?: number;
  readonly recentActions?: readonly string[];
}

export interface OrchestrationGoalStepViewV1 {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly workerRole?: string;
  readonly engine?: string;
  readonly lastHeartbeatAt?: string;
  readonly dependencies?: readonly string[];
  readonly health?: "healthy" | "degraded" | "stalled";
  readonly progressNote?: string;
  readonly pausedReason?: string;
  readonly escalations?: number;
  readonly handoffNotesCount?: number;
}

export type OrchestrationIntegrationStageViewV1 =
  | "idle"
  | "integrating"
  | "verifying"
  | "awaiting_merge_approval"
  | "merging"
  | "completed"
  | "needs_reconciliation"
  | "failed";

export interface OrchestrationSummaryViewV1 {
  readonly workPackageId: string;
  readonly status: OrchestrationStageViewV1;
  readonly currentStage: string;
  readonly goal: string;
  readonly baseBranch?: string;
  readonly worktreeBranch?: string;
  readonly localAttempts: number;
  readonly repairAttempts?: number;
  readonly maxLocalRepairAttempts: number;
  /**
   * Goal runs: which try this is at the current step (a failed step is tried
   * again until `maxStepAttempts` failures in a row pause the run).
   */
  readonly stepAttempt?: number;
  readonly maxStepAttempts?: number;
  readonly cloudEscalated: boolean;
  readonly spentUsd: number;
  readonly maxSpendUsd: number;
  readonly reservedSpendUsd?: number;
  readonly verificationPassed?: boolean;
  readonly verificationSummary?: string;
  readonly mergeCommitSha?: string;
  readonly escalationReason?: string;
  readonly reconciliationPendingCount?: number;
  readonly prerequisiteMissing?:
    "git_workspace" | "private_chat" | "disposable_workspace";
  readonly checks?: readonly OrchestrationSummaryCheckViewV1[];
  readonly agents?: readonly OrchestrationAgentActivityViewV1[];
  readonly runUntilComplete?: boolean;
  readonly goalRunId?: string;
  readonly goalSteps?: readonly OrchestrationGoalStepViewV1[];
  readonly completedSteps?: number;
  readonly totalSteps?: number;
  readonly elapsedMs?: number;
  readonly canPause?: boolean;
  readonly canResume?: boolean;
  readonly pausedReason?: string;
  readonly parallelMode?: boolean;
  readonly activeConcurrency?: number;
  readonly maxConcurrency?: number;
  readonly integrationStage?: OrchestrationIntegrationStageViewV1;
  readonly domain?: "coding" | "research" | "documents" | "general";
  readonly steeringCount?: number;
  readonly lastSteeringNote?: string;
  readonly reviewerModelLabel?: string;
  readonly walletSummary?: string;
}

export interface OrchestratorKeepAwakeV1 {
  acquire(goalRunId: string): void | Promise<void>;
  release(goalRunId: string): void | Promise<void>;
  releaseAll?(): void | Promise<void>;
}

export interface OrchestrationRoutesSelectionV1 {
  readonly architectRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
  readonly localWorkerRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
  readonly cloudEscalationRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
  readonly localFallbackRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
  /** Read-only reviewer used for architect review; independent of the architect. */
  readonly reviewerRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
  readonly allowCloudEscalation: boolean;
  readonly classification: TaskRuntimeModule.WorkPackageClassificationV1;
  readonly decisions?: {
    readonly architect?: AutoRouteDecisionV1;
    readonly escalation?: AutoRouteDecisionV1;
    readonly worker?: AutoRouteDecisionV1;
  };
}

export interface SelectOrchestrationRoutesInputV1 {
  readonly providers: readonly RuntimeProviderDefinition[];
  readonly classification: DataClassification;
  readonly goal?: string;
  readonly verifiedHistory?: readonly ModelScorecardBucketV1[];
  readonly allowCloudEscalation?: boolean;
  readonly routingPreset?: RoutingPresetV1;
  readonly availableModels?: readonly AvailableModelV1[];
  readonly scorecard?: OrderCandidatesOptionsV1["scorecard"];
  readonly champions?: readonly ScorecardChampionRouteV1[];
  readonly cooldownKeys?: ReadonlySet<string>;
  readonly engineId?: string;
  readonly routeTable?: RouteTableV1;
  readonly campaignId?: string;
  readonly campaignPinnedRoutes?: CampaignPinnedRoutesInputV1;
  readonly interactiveSession?: boolean;
  readonly allowUnknownPricedModels?: boolean;
  readonly allowUnknownPricedProviders?: readonly string[];
  readonly preferredArchitectRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
  readonly preferredLocalWorkerRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
  readonly requiredWorkerRoute?: {
    readonly providerId: string;
    readonly modelId?: string;
  };
  readonly preferredCloudEscalationRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
  readonly preferredReviewerRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
}

export interface TrustedVerifierCommandResultV1 {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut?: boolean;
}

export type TrustedVerifierCommandRunnerV1 = (
  command: string,
  options: {
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
  },
) => Promise<TrustedVerifierCommandResultV1>;

export interface PrepareGitWorktreeInputV1 {
  readonly hostGit: HostGit;
  readonly repoPath: string;
  readonly workPackageId: string;
  readonly baseBranch?: string;
  readonly baseHeadSha?: string;
  readonly signal?: AbortSignal;
  /**
   * Optional, best-effort dependency provisioning after the worktree exists.
   * It must not throw: verification reports missing setup separately, and an
   * install failure must never prevent the worktree from being created.
   */
  readonly provisionDependencies?: (
    worktreePath: string,
    signal?: AbortSignal,
  ) => Promise<void>;
}

export interface ComputeGitChangedFilesInputV1 {
  readonly hostGit: HostGit;
  readonly worktreePath: string;
  readonly baseHeadSha: string;
  readonly repoPath?: string;
  readonly signal?: AbortSignal;
  readonly requireComplete?: boolean;
}

export interface ComputeGitChangedFilesResultV1 {
  readonly changedFiles: readonly string[];
  readonly diffSummary: string;
}

export interface ExecutePolicyGatedMergeInputV1 {
  readonly hostGit: HostGit;
  readonly repoPath: string;
  readonly workPackage: TaskRuntimeModule.WorkPackageV1;
  readonly verification: TaskRuntimeModule.VerifierRunResultV1;
  readonly writeGate: ToolWriteGateV1;
  readonly author?: HostGitAuthorV1;
  readonly cleanupWorktree?: boolean;
  readonly signal?: AbortSignal;
  readonly toolCallId?: string;
  readonly expectedWorktreeHeadSha?: string;
}

export type ExecutePolicyGatedMergeResultV1 =
  | {
      readonly status: "merged";
      readonly mergeCommitSha: string;
      readonly summary: string;
    }
  | {
      readonly status: "declined";
      readonly reason: string;
    }
  | {
      readonly status: "failed";
      readonly reason: string;
    };

export interface ResolveOrchestrationReconciliationInputV1 {
  readonly intentId: string;
  readonly resolution: "committed" | "failed";
  readonly note?: string;
  readonly actualSpendUsd?: number;
}

export interface DesktopOrchestratorRuntimeOptionsV1 {
  readonly hostGit?: HostGit;
  readonly scorecard?: ModelScorecardStoreV1;
  readonly writeAheadFilePath?: string;
  readonly writeAheadAdapter?: TaskRuntimeModule.WriteAheadPersistenceAdapterV1;
  readonly writeAheadStore?: TaskRuntimeModule.OrchestrationWriteAheadStoreV1;
  readonly goalRunFilePath?: string;
  readonly goalRunAdapter?: TaskRuntimeModule.GoalRunPersistenceAdapterV1;
  readonly parallelRunAdapter?: TaskRuntimeModule.ParallelRunPersistenceAdapterV1;
  readonly goalRunStore?: TaskRuntimeModule.GoalRunStoreV1;
  readonly keepAwake?: OrchestratorKeepAwakeV1;
  readonly now?: () => string;
  readonly nowMs?: () => number;
  /**
   * Best-effort dependency provisioning for every orchestration worktree.
   * Supplied by the desktop runtime so the orchestrator core stays free of
   * sandbox and package-manager details.
   */
  readonly provisionWorktreeDependencies?: (
    worktreePath: string,
    signal?: AbortSignal,
  ) => Promise<void>;
}

export interface DesktopOrchestratorMergeGateConfigV1 {
  /** Direct ToolWriteGate (or custom ToolWriteGateV1) for policy-gated merge. */
  readonly writeGate?: ToolWriteGateV1;
  /** ApprovalBrokerV1 + ToolWriteGate builder pieces so approval happens once without double-prompting. */
  readonly approvalBroker?: ApprovalBrokerV1;
  readonly approveWrite?: ToolApproverV1;
  readonly evaluateApprovalPolicy?: (
    request: ToolWriteRequestV1,
  ) => ToolApprovalPolicyEvaluationV1;
  readonly isApprovalDenied?: (request: ToolWriteRequestV1) => boolean;
  readonly ledger?: ActionLedgerV1;
  readonly authority?: ActionAuthorityV1;
  readonly preferences?: ToolApprovalPreferencesV1;
  readonly conversationId?: string;
  readonly runId?: string;
  readonly author?: HostGitAuthorV1;
  readonly cleanupWorktree?: boolean;
}

export interface DesktopOrchestratorRunInputV1 {
  readonly repoPath: string;
  readonly workPackageInput: TaskRuntimeModule.CreateWorkPackageV1Input;
  readonly runArchitect: (
    input: TaskRuntimeModule.ArchitectRunInputV1,
    signal?: AbortSignal,
  ) => Promise<TaskRuntimeModule.ArchitectRunResultV1>;
  readonly runLocalWorker: (
    pkg: TaskRuntimeModule.WorkPackageV1,
    attemptContext: TaskRuntimeModule.WorkerAttemptContextV1,
    signal?: AbortSignal,
  ) => Promise<TaskRuntimeModule.WorkerRunResultV1>;
  readonly runCloudEscalation?: (
    pkg: TaskRuntimeModule.WorkPackageV1,
    failureContext: TaskRuntimeModule.WorkerAttemptContextV1,
    signal?: AbortSignal,
  ) => Promise<TaskRuntimeModule.WorkerRunResultV1>;
  /** Trusted command runner executed outside worker-writable control. */
  readonly verifierCommandRunner?: TrustedVerifierCommandRunnerV1;
  /** Optional full custom verifier override (still receives real git changedFiles). */
  readonly runVerifier?: (
    pkg: TaskRuntimeModule.WorkPackageV1,
    attempt: TaskRuntimeModule.VerifierAttemptInfoV1,
    signal?: AbortSignal,
  ) => Promise<TaskRuntimeModule.VerifierRunResultV1>;
  readonly mergeGate?: DesktopOrchestratorMergeGateConfigV1;
  readonly estimateArchitectSpendUsd?: (
    pkg: TaskRuntimeModule.WorkPackageV1,
  ) => number | null | undefined;
  readonly estimateLocalWorkerSpendUsd?: (
    pkg: TaskRuntimeModule.WorkPackageV1,
    context: TaskRuntimeModule.LocalWorkerSpendEstimateContextV1,
  ) => number | null | undefined;
  readonly estimateVerifierSpendUsd?: (
    pkg: TaskRuntimeModule.WorkPackageV1,
    attempt: TaskRuntimeModule.VerifierAttemptInfoV1,
  ) => number | null | undefined;
  /** Owner authorisation for metered routes whose price is unknown. */
  readonly allowUnknownPricedRoutes?: boolean;
  /** Owner per-provider authorisation for metered routes whose price is unknown. */
  readonly allowUnknownPricedProviders?: readonly string[];
  readonly estimateCloudEscalationSpendUsd?: (
    pkg: TaskRuntimeModule.WorkPackageV1,
    escalationNumber: number,
  ) => number | null | undefined;
  readonly estimatedArchitectSpendUsd?: number | null;
  readonly estimatedLocalWorkerSpendUsd?: number | null;
  readonly estimatedVerifierSpendUsd?: number | null;
  readonly estimatedCloudEscalationSpendUsd?: number | null;
  readonly unbounded?: boolean;
  readonly onSummaryUpdated?: (
    summary: OrchestrationSummaryViewV1,
    snapshot: TaskRuntimeModule.OrchestratorStageChangeSnapshotV1,
  ) => void | Promise<void>;
  readonly agentTracker?: OrchestrationAgentTracker;
  readonly verifierTimeoutMs?: number;
  /** The architect checks the verified diff against the goal before merge. */
  readonly runArchitectReview?: ArchitectReviewRunnerV1;
  readonly signal?: AbortSignal;
}

export interface DesktopOrchestratorRunOutputV1 {
  readonly result: TaskRuntimeModule.HybridOrchestratorRunResultV1;
  readonly summary: OrchestrationSummaryViewV1;
}

export interface WorktreeContextSnapshotOptionsV1 {
  readonly targetFiles?: readonly string[];
  readonly maxTreeFiles?: number;
  readonly maxDepth?: number;
  readonly maxFileSnippets?: number;
  readonly maxSnippetCharsPerFile?: number;
  readonly maxTotalChars?: number;
  readonly includePackageJson?: boolean;
  readonly includeKeyFiles?: boolean;
}

export interface WorktreeContextSnippetV1 {
  readonly path: string;
  readonly content: string;
  readonly truncated: boolean;
}

export interface WorktreeContextSnapshotV1 {
  readonly fileTree: readonly string[];
  readonly fileTreeTruncated: boolean;
  readonly packageScripts?: Readonly<Record<string, string>>;
  readonly snippets: readonly WorktreeContextSnippetV1[];
  readonly promptText: string;
}

/** What the architect sees when it checks a worker's verified change. */
export interface ArchitectReviewInputV1 {
  readonly workPackage: TaskRuntimeModule.WorkPackageV1;
  readonly attempt: TaskRuntimeModule.VerifierAttemptInfoV1;
  readonly verification: TaskRuntimeModule.VerifierRunResultV1;
  /** `git diff` against the base plus new files, capped. Untrusted data. */
  readonly diff: string;
  readonly diffTruncated: boolean;
}

export interface ArchitectReviewResultV1 {
  readonly approved: boolean;
  /** Why it approved, or what the worker must change. */
  readonly feedback: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly actualSpendUsd?: number;
}

export type ArchitectReviewRunnerV1 = (
  input: ArchitectReviewInputV1,
  signal?: AbortSignal,
) => Promise<ArchitectReviewResultV1>;

export interface DesktopGoalCampaignRunInputV1 {
  readonly goalRunId?: string;
  readonly repoPath: string;
  readonly goal: string;
  readonly workspaceId: string;
  readonly baseBranch: string;
  readonly maxSpendUsd?: number;
  readonly unlimitedBudget?: boolean;
  readonly maxConsecutiveFailures?: number;
  readonly parallel?: {
    readonly maxConcurrency: number;
    readonly resourceLimit?: () => number;
    readonly selectNextSteps?: TaskRuntimeModule.ParallelCampaignDependenciesV1["selectNextSteps"];
    readonly describeUnschedulable?: TaskRuntimeModule.ParallelCampaignDependenciesV1["describeUnschedulable"];
    readonly maxStepRetries?: number;
    readonly workerRoutes?: Readonly<
      Partial<
        Record<
          TaskRuntimeModule.OrchestrationWorkerRoleV1,
          TaskRuntimeModule.OrchestratorRouteRefV1
        >
      >
    >;
    readonly codingWorkerPool?: readonly TaskRuntimeModule.OrchestratorRouteRefV1[];
    /** Owner-configured execution engine per worker role. */
    readonly workerEngines?: Readonly<
      Partial<Record<TaskRuntimeModule.OrchestrationWorkerRoleV1, string>>
    >;
    readonly workerCosts?: ReadonlyMap<string, number | null | undefined>;
    readonly runRoutedWorker?: DesktopParallelCampaignRunInputV1["runRoutedWorker"];
    readonly planEstimate: number | null | undefined;
    readonly workerEstimate: number | null | undefined;
    readonly reviewEstimate: number | null | undefined;
    readonly reviewerRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
    readonly nativeRepairRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
    readonly maxNativeRepairEscalations?: number;
    readonly drainSteeringNotes?: () => readonly string[];
  };
  readonly estimatePlanSpendUsd?: number;
  readonly estimateStepSpendUsd?: number;
  readonly estimateFinalReviewSpendUsd?: number;
  readonly allowUnknownPricedRoutes?: boolean;
  readonly allowUnknownPricedProviders?: readonly string[];
  readonly estimatedArchitectSpendUsd?: number | null;
  readonly estimatedLocalWorkerSpendUsd?: number | null;
  readonly estimatedVerifierSpendUsd?: number | null;
  readonly estimatedCloudEscalationSpendUsd?: number | null;
  readonly projectId?: string;
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly classification?: TaskRuntimeModule.WorkPackageClassificationV1;
  readonly verificationCommands?: readonly string[];
  readonly workerWritablePaths?: readonly string[];
  readonly verifierProtectedPaths?: readonly string[];
  readonly requiredFiles?: readonly string[];
  readonly allowCloudEscalation?: boolean;
  readonly maxLocalRepairAttempts?: number;
  readonly maxCloudEscalations?: number;
  readonly architectRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
  readonly localWorkerRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
  readonly cloudEscalationRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
  readonly localFallbackRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
  readonly planSteps: (
    input: TaskRuntimeModule.GoalPlanInputV1,
    signal?: AbortSignal,
  ) => Promise<TaskRuntimeModule.GoalPlanResultV1>;
  readonly runLocalWorker: (
    pkg: TaskRuntimeModule.WorkPackageV1,
    attemptContext: TaskRuntimeModule.WorkerAttemptContextV1,
    signal?: AbortSignal,
  ) => Promise<TaskRuntimeModule.WorkerRunResultV1>;
  readonly runCloudEscalation?: (
    pkg: TaskRuntimeModule.WorkPackageV1,
    failureContext: TaskRuntimeModule.WorkerAttemptContextV1,
    signal?: AbortSignal,
  ) => Promise<TaskRuntimeModule.WorkerRunResultV1>;
  readonly verifierCommandRunner?: TrustedVerifierCommandRunnerV1;
  readonly runVerifier?: (
    pkg: TaskRuntimeModule.WorkPackageV1,
    attempt: TaskRuntimeModule.VerifierAttemptInfoV1,
    signal?: AbortSignal,
  ) => Promise<TaskRuntimeModule.VerifierRunResultV1>;
  readonly verifierTimeoutMs?: number;
  /** The architect checks the verified diff against the goal before merge. */
  readonly runArchitectReview?: ArchitectReviewRunnerV1;
  readonly author?: HostGitAuthorV1;
  readonly onSummaryUpdated?: (
    summary: OrchestrationSummaryViewV1,
    state: TaskRuntimeModule.GoalRunStateV1,
  ) => void | Promise<void>;
  readonly agentTracker?: OrchestrationAgentTracker;
  readonly signal?: AbortSignal;
}

export interface DesktopGoalCampaignResumeInputV1 {
  readonly repoPath?: string;
  readonly maxSpendUsd?: number;
  readonly parallelWorkerEstimate?: number | null;
  readonly parallelWorkerCosts?: ReadonlyMap<string, number | null | undefined>;
  readonly parallelRoutedWorker?: DesktopParallelCampaignRunInputV1["runRoutedWorker"];
  readonly parallelResourceLimit?: () => number;
  readonly parallelSelectNextSteps?: TaskRuntimeModule.ParallelCampaignDependenciesV1["selectNextSteps"];
  readonly parallelDescribeUnschedulable?: TaskRuntimeModule.ParallelCampaignDependenciesV1["describeUnschedulable"];
  readonly parallelMaxStepRetries?: number;
  readonly parallelReviewEstimate?: number | null;
  readonly estimateStepSpendUsd?: number;
  readonly estimateFinalReviewSpendUsd?: number;
  readonly allowUnknownPricedRoutes?: boolean;
  readonly allowUnknownPricedProviders?: readonly string[];
  readonly estimatedArchitectSpendUsd?: number | null;
  readonly estimatedLocalWorkerSpendUsd?: number | null;
  readonly estimatedVerifierSpendUsd?: number | null;
  readonly estimatedCloudEscalationSpendUsd?: number | null;
  readonly runLocalWorker?: DesktopGoalCampaignRunInputV1["runLocalWorker"];
  readonly runCloudEscalation?: DesktopGoalCampaignRunInputV1["runCloudEscalation"];
  readonly verifierCommandRunner?: TrustedVerifierCommandRunnerV1;
  readonly runVerifier?: DesktopGoalCampaignRunInputV1["runVerifier"];
  readonly verifierTimeoutMs?: number;
  /** The architect checks the verified diff against the goal before merge. */
  readonly runArchitectReview?: ArchitectReviewRunnerV1;
  readonly author?: HostGitAuthorV1;
  readonly onSummaryUpdated?: DesktopGoalCampaignRunInputV1["onSummaryUpdated"];
  readonly agentTracker?: OrchestrationAgentTracker;
  readonly signal?: AbortSignal;
}

export interface DesktopGoalCampaignRunOutputV1 {
  readonly state: TaskRuntimeModule.GoalRunStateV1;
  readonly summary: OrchestrationSummaryViewV1;
}

/**
 * Inputs for the Phase C parallel campaign runner. The step executor runs each
 * step in its own isolated worktree, then merges the verified branches and
 * requires owner merge approval.
 */
export interface DesktopParallelCampaignRunInputV1 {
  readonly goalRunId: string;
  readonly repoPath: string;
  readonly projectId?: string;
  readonly owner?: TaskRuntimeModule.ParallelGoalOwnerV1;
  readonly resume?: boolean;
  readonly onStateUpdated?: (
    state: TaskRuntimeModule.ParallelRunStateV1,
  ) => void;
  readonly stepStallTimeoutMs?: number;
  readonly goal: string;
  readonly workspaceId: string;
  readonly baseBranch: string;
  readonly maxSpendUsd?: number;
  readonly unlimitedBudget?: boolean;
  readonly maxConcurrency?: number;
  readonly classification?: TaskRuntimeModule.WorkPackageClassificationV1;
  readonly verificationCommands?: readonly string[];
  readonly workerWritablePaths?: readonly string[];
  readonly verifierProtectedPaths?: readonly string[];
  readonly requiredFiles?: readonly string[];
  readonly allowUnknownPricedRoutes?: boolean;
  readonly allowUnknownPricedProviders?: readonly string[];
  readonly estimatePlanSpendUsd: number | null | undefined;
  readonly estimateStepSpendUsd?:
    | number
    | null
    | ((
        step: TaskRuntimeModule.ParallelStepStateV1,
      ) => number | null | undefined);
  readonly estimateIntegrationSpendUsd?: number | null;
  readonly planSteps: (
    input: TaskRuntimeModule.ParallelPlanInputV1 & {
      readonly worktree: TaskRuntimeModule.WorktreePrepareResultV1;
    },
    signal?: AbortSignal,
    spendGuard?: TaskRuntimeModule.ModelRequestSpendGuardV1,
  ) => Promise<TaskRuntimeModule.ParallelPlanResultV1>;
  readonly runLocalWorker: DesktopGoalCampaignRunInputV1["runLocalWorker"];
  /** The route resolver and engine adapter must enforce owner policy. */
  readonly runRoutedWorker?: (
    step: TaskRuntimeModule.ParallelStepStateV1,
    ...args: Parameters<DesktopGoalCampaignRunInputV1["runLocalWorker"]>
  ) => ReturnType<DesktopGoalCampaignRunInputV1["runLocalWorker"]>;
  readonly resourceLimit?: () => number;
  readonly selectNextSteps?: TaskRuntimeModule.ParallelCampaignDependenciesV1["selectNextSteps"];
  readonly describeUnschedulable?: TaskRuntimeModule.ParallelCampaignDependenciesV1["describeUnschedulable"];
  readonly maxStepRetries?: number;
  readonly codingWorkerPool?: readonly TaskRuntimeModule.OrchestratorRouteRefV1[];
  readonly maxLocalRepairAttempts?: number;
  readonly maxCloudEscalations?: number;
  readonly escalationRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
  readonly runCloudEscalation?: DesktopGoalCampaignRunInputV1["runCloudEscalation"];
  readonly nativeRepairRoute?: TaskRuntimeModule.OrchestratorRouteRefV1;
  readonly maxNativeRepairEscalations?: number;
  readonly drainSteeringNotes?: () => readonly string[];
  readonly verifierCommandRunner?: TrustedVerifierCommandRunnerV1;
  readonly runVerifier?: DesktopGoalCampaignRunInputV1["runVerifier"];
  readonly runArchitectReview?: DesktopGoalCampaignRunInputV1["runArchitectReview"];
  readonly verifierTimeoutMs?: number;
  readonly author?: HostGitAuthorV1;
  readonly requestMergeApproval: (
    integration: TaskRuntimeModule.ParallelIntegrationResultV1,
    signal?: AbortSignal,
  ) => Promise<TaskRuntimeModule.MergeApprovalDecisionV1>;
  readonly executeMerge: (
    integration: TaskRuntimeModule.ParallelIntegrationResultV1,
    approval: TaskRuntimeModule.MergeApprovalDecisionV1,
    signal?: AbortSignal,
  ) => Promise<TaskRuntimeModule.MergeExecuteResultV1>;
  readonly signal?: AbortSignal;
}

export type DesktopGoalRunAdaptersFactoryV1 = (
  state: TaskRuntimeModule.GoalRunStateV1,
) =>
  Promise<DesktopGoalCampaignResumeInputV1> | DesktopGoalCampaignResumeInputV1;

export const DEFAULT_ORCHESTRATOR_AUTHOR: HostGitAuthorV1 = {
  email: "teyrin@localhost",
  name: "Teyrin",
};

export const DEFAULT_VERIFIER_TIMEOUT_MS = 360_000;
export const MAX_CHECK_SUMMARY_CHARS = 600;
export const MAX_DIAGNOSTICS_CHARS = 4_000;
export const MAX_VERIFIER_CAPTURE_BYTES = 256 * 1024;
export const MAX_INSPECTION_OUTPUT_CHARS = 6_000;
export const WORKTREE_WALK_EXCLUDES = new Set<string>([
  ".git",
  "node_modules",
  "dist",
  ".teyrin-worktrees",
  "build",
  "coverage",
  ".next",
  ".turbo",
  "out",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
  "test-results",
  ".parcel-cache",
  ".svelte-kit",
  ".nuxt",
]);

/** Text a worker summary starts with when Git shows no change. */
export const NO_FILE_CHANGES_PREFIX = "No file changes in the worktree";

export const ARCHITECT_REVIEW_CHECK = "architect-review";
export const RECHECK_GOAL_BEFORE_MERGING =
  "Resume this goal to verify the complete change before approving its merge.";
export const MAX_REVIEW_DIFF_CHARS = 24_000;
export const MAX_REVIEW_NEW_FILE_LINES = 300;

let taskRuntimeModulePromise: Promise<typeof TaskRuntimeModule> | undefined;

export async function loadTaskRuntime(): Promise<typeof TaskRuntimeModule> {
  taskRuntimeModulePromise ??= import("@teyrin/task-runtime");
  return taskRuntimeModulePromise;
}
