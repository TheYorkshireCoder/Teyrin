export type RichToolStepStatus = "running" | "completed" | "failed" | "denied";

export interface RichToolStep {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly phase: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly argsPreview?: string;
  readonly outputPreview?: string;
  readonly status: RichToolStepStatus;
  /** Live detail while running, such as "12 of 48 tests". */
  readonly detail?: string;
  /** Epoch ms when this window first saw the step running. */
  readonly startedAt?: number;
  readonly durationMs?: number;
  readonly round: number;
}

export interface RichCitation {
  readonly id?: string;
  readonly checksum?: string;
  readonly claim?: string;
  readonly classification: string;
  readonly locator: string;
  readonly title: string;
  readonly snippet?: string;
  readonly deepLink?: string;
  readonly versionId?: string;
}

export interface RichArtifactRef {
  readonly artifactId: string;
  readonly versionId: string;
  readonly title: string;
  readonly format: string;
  readonly sizeBytes?: number;
  readonly createdAt?: string;
  readonly previewDataUrl?: string;
  readonly status?: string;
}

export interface RichRouteInfo {
  readonly provider: string;
  readonly model: string;
  readonly routeId?: string;
  readonly displayName?: string;
  readonly reason?: string;
  readonly local?: boolean;
}

export interface RichUsageInfo {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens?: number;
  readonly costCompleteness?: "complete" | "free" | "partial" | "unknown";
  readonly costUsd?: number;
  readonly hasUnpricedUsage?: boolean;
  readonly model?: string;
  readonly provider?: string;
  readonly unpricedRounds?: number;
}

export interface RichAuthorInfo {
  readonly kind: "user" | "assistant" | "subagent" | "schedule" | "system";
  readonly id?: string;
  readonly displayName: string;
  readonly role?: string;
}

export interface RichMessageError {
  readonly code?: string;
  readonly message: string;
  readonly retryable?: boolean;
}

export type MemoryScopeKind = "user_private" | "workspace_private";

export interface RichMemorySavedItem {
  readonly recordId: string;
  readonly text: string;
  readonly action: "added" | "removed" | "superseded" | "updated";
  readonly scope: MemoryScopeKind;
  readonly supersededIds?: readonly string[];
  readonly messageHash?: string;
}

export interface RichMemoryUsedItem {
  readonly recordId: string;
  readonly text: string;
  readonly scope: MemoryScopeKind;
  readonly pinned?: boolean;
  readonly score?: number;
  readonly sourceConversationId?: string;
  readonly sourceConversationTitle?: string;
  readonly sourceDate?: string;
  readonly projectName?: string;
  readonly shortLabel?: string;
}

export type VerificationStatusKind = "incomplete" | "needs_verification";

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

export interface OrchestrationCheckViewV1 {
  readonly name: string;
  readonly passed: boolean;
  readonly summary?: string;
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

export type ChatModeKind = "ask" | "build" | "orchestrate" | "plan";

export interface OrchestrationSummaryViewV1 {
  readonly workPackageId: string;
  readonly status: OrchestrationStageViewV1;
  readonly currentStage: string;
  readonly goal: string;
  readonly baseBranch?: string;
  readonly worktreeBranch?: string;
  readonly localAttempts: number;
  readonly maxLocalRepairAttempts: number;
  readonly repairAttempts?: number;
  /** Goal runs: the current try at this step, of `maxStepAttempts`. */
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
  readonly prerequisiteMissing?: string;
  readonly reconciliationPendingCount?: number;
  readonly checks?: readonly OrchestrationCheckViewV1[];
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
  readonly agents?: readonly OrchestrationAgentActivityViewV1[];
  readonly domain?: "coding" | "research" | "documents" | "general";
  readonly steeringCount?: number;
  readonly lastSteeringNote?: string;
  readonly reviewerModelLabel?: string;
  readonly walletSummary?: string;
}

export interface TaskRouteDecisionViewV1 {
  readonly version: "task-route-v1";
  readonly resolvedMode: ChatModeKind;
  readonly topology:
    "direct" | "specialist" | "planned_sequential" | "parallel_team";
  readonly domain:
    "general" | "coding" | "research" | "documents" | "browser" | "automation";
  readonly stage:
    | "user_override"
    | "deterministic"
    | "local_context"
    | "background_classifier";
  readonly confidence: number;
  readonly readOnlyCeiling: boolean;
  readonly decomposabilityScore: number;
  readonly reason: string;
  readonly walletHint?: "local" | "subscription" | "api";
}

export interface RichToolDraft {
  readonly characters: number;
  readonly toolName?: string;
}

export interface RichChatMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly content: string;
  readonly chatMode?: ChatModeKind;
  readonly thinking?: string;
  /** The next step while the model is still writing it out. */
  readonly draft?: RichToolDraft;
  readonly earlyCards?: readonly string[];
  readonly toolSteps?: readonly RichToolStep[];
  readonly citations?: readonly RichCitation[];
  readonly artifacts?: readonly RichArtifactRef[];
  readonly memorySaved?: readonly RichMemorySavedItem[];
  readonly memoryUsed?: readonly RichMemoryUsedItem[];
  readonly route?: RichRouteInfo;
  readonly routeDecision?: TaskRouteDecisionViewV1;
  readonly usage?: RichUsageInfo;
  readonly author?: RichAuthorInfo;
  readonly createdAt: string;
  readonly streaming?: boolean;
  /** Epoch ms when the run started. Drives the live working timer. */
  readonly startedAt?: number;
  /** Total working time in ms, set once the run has finished. */
  readonly elapsedMs?: number;
  readonly error?: RichMessageError;
  /** The owner pressed Stop before the reply finished. */
  readonly stopped?: boolean;
  /** For a question asked again: how many questions back it follows. */
  readonly turnsBack?: number;
  readonly runId?: string;
  readonly verificationStatus?: VerificationStatusKind;
  readonly verificationReason?: string;
  readonly orchestration?: OrchestrationSummaryViewV1;
}

export type StreamStatus =
  | "streaming"
  | "awaiting_approval"
  | "completing"
  | "completed"
  | "failed"
  | "cancelled";

export interface ActiveConversationStream {
  readonly conversationId: string;
  readonly runId: string;
  readonly attemptId?: string;
  readonly streamId?: string;
  readonly messageId: string;
  readonly chatMode?: ChatModeKind;
  readonly status: StreamStatus;
  readonly startedAt: string;
  /** Epoch ms form of startedAt, for the live timer. */
  readonly startedAtMs?: number;
  /** Total working time in ms, set when the run reaches a final state. */
  readonly elapsedMs?: number;
  /** True after a tool step, so the next text starts a new paragraph. */
  readonly pendingRoundBreak?: boolean;
  /**
   * True after `chat.response_reset`: keeps the previous output visible until
   * replacement text arrives, so a continuation never blanks the screen or
   * loses output on rate-limit/timeout errors.
   */
  readonly pendingReset?: boolean;
  readonly updatedAt: string;
  readonly lastSeq: number;
  readonly content: string;
  readonly thinking: string;
  readonly draft?: RichToolDraft;
  /** Photos and weather that arrived before the answer was finished. */
  readonly earlyCards?: readonly string[];
  readonly toolSteps: readonly RichToolStep[];
  readonly citations: readonly RichCitation[];
  readonly artifacts: readonly RichArtifactRef[];
  readonly memorySaved: readonly RichMemorySavedItem[];
  readonly memoryUsed: readonly RichMemoryUsedItem[];
  readonly route?: RichRouteInfo;
  readonly routeDecision?: TaskRouteDecisionViewV1;
  readonly usage?: RichUsageInfo;
  readonly error?: RichMessageError;
  readonly verificationStatus?: VerificationStatusKind;
  readonly verificationReason?: string;
  readonly orchestration?: OrchestrationSummaryViewV1;
}

export interface PendingApprovalScope {
  readonly argumentPattern?: string;
  readonly expiresAt?: string;
  readonly maxUses?: number;
  readonly operation?: string;
  readonly permittedDomains?: readonly string[];
  readonly projectId?: string;
  readonly targetBranch?: string;
  readonly targetOrigin?: string;
  readonly workspaceId?: string;
  readonly worktreePath?: string;
}

export interface PendingApprovalItem {
  readonly requiresOneTimeApproval?: boolean;
  readonly approvalId: string;
  readonly nonce: string;
  readonly conversationId?: string;
  readonly runId?: string;
  readonly destination?: string;
  readonly expectedHeadSha?: string;
  readonly fields?: readonly {
    readonly label: string;
    readonly value: string;
  }[];
  readonly payloadHash?: string;
  readonly scope?: PendingApprovalScope;
  readonly toolName: string;
  readonly title: string;
  readonly summary: string;
  readonly payloadText: string;
  readonly effectClass: string;
  readonly createdAt: string;
}

export type SplitPaneDrawerKind =
  | "none"
  | "artifact"
  | "browser"
  | "code"
  | "sources"
  | "decisions"
  | "work_studio";

export interface SplitPaneDrawerState {
  readonly kind: SplitPaneDrawerKind;
  readonly selectedId?: string;
  readonly title?: string;
  readonly payload?: unknown;
}

export type ChatStreamEventInput =
  | {
      readonly type: "text_delta";
      readonly delta: string;
      readonly seq?: number;
    }
  | {
      readonly type: "thinking_delta";
      readonly delta: string;
      readonly seq?: number;
    }
  | {
      readonly type: "early_card";
      readonly card: string;
      readonly seq?: number;
    }
  | {
      readonly type: "tool_draft";
      readonly draft: RichToolDraft;
      readonly seq?: number;
    }
  | {
      readonly type: "tool_progress";
      readonly step: RichToolStep;
      readonly seq?: number;
    }
  | {
      readonly type: "citation";
      readonly citation: RichCitation;
      readonly seq?: number;
    }
  | {
      readonly type: "artifact";
      readonly artifact: RichArtifactRef;
      readonly seq?: number;
    }
  | {
      readonly type: "route";
      readonly route: RichRouteInfo;
      readonly seq?: number;
    }
  | {
      readonly type: "route_decision";
      readonly routeDecision: TaskRouteDecisionViewV1;
      readonly seq?: number;
    }
  | {
      readonly type: "usage";
      readonly usage: RichUsageInfo;
      readonly seq?: number;
    }
  | {
      readonly type: "approval_wait";
      readonly waiting: boolean;
      readonly seq?: number;
    }
  | {
      readonly type: "memory_saved";
      readonly items: readonly RichMemorySavedItem[];
      readonly seq?: number;
    }
  | {
      readonly type: "memory_used";
      readonly items: readonly RichMemoryUsedItem[];
      readonly seq?: number;
    }
  | {
      readonly type: "orchestration_updated";
      readonly orchestration: OrchestrationSummaryViewV1;
      readonly seq?: number;
    }
  | {
      readonly type: "completed";
      readonly finalContent?: string;
      readonly usage?: RichUsageInfo;
      readonly route?: RichRouteInfo;
      readonly routeDecision?: TaskRouteDecisionViewV1;
      readonly citations?: readonly RichCitation[];
      readonly artifacts?: readonly RichArtifactRef[];
      readonly memorySaved?: readonly RichMemorySavedItem[];
      readonly memoryUsed?: readonly RichMemoryUsedItem[];
      readonly verificationStatus?: VerificationStatusKind;
      readonly verificationReason?: string;
      readonly orchestration?: OrchestrationSummaryViewV1;
      readonly seq?: number;
    }
  | {
      readonly type: "failed";
      readonly error: RichMessageError;
      readonly seq?: number;
    }
  | {
      readonly type: "cancelled";
      readonly seq?: number;
      readonly usage?: RichUsageInfo;
    };

export interface StartStreamInput {
  readonly conversationId: string;
  readonly runId: string;
  readonly messageId: string;
  readonly chatMode?: ChatModeKind;
  readonly attemptId?: string;
  readonly streamId?: string;
  readonly route?: RichRouteInfo;
  readonly routeDecision?: TaskRouteDecisionViewV1;
  readonly author?: RichAuthorInfo;
  readonly startedAt?: string;
}
