import { currentChatPace } from "./chat-pace";
import { chatStore } from "../store/chat-store";
import type {
  MemoryScopeKind,
  OrchestrationCheckViewV1,
  OrchestrationStageViewV1,
  OrchestrationSummaryViewV1,
  PendingApprovalItem,
  RichArtifactRef,
  RichCitation,
  RichMemorySavedItem,
  RichMemoryUsedItem,
  RichRouteInfo,
  RichToolStep,
  RichToolStepStatus,
  TaskRouteDecisionViewV1,
} from "../store/chat-store";
import type {
  OrchestrationAgentActivityViewV1,
  OrchestrationAgentRoleViewV1,
  OrchestrationAgentStatusViewV1,
  OrchestrationGoalStepViewV1,
} from "../store/chat-store-types";
import {
  errorMessage,
  hydrateConversationMessages,
  vaultConversationToSummary,
  type ChatPrivacyMode,
  type ConversationSummary,
  type InputSensitivity,
  type PastedImageItem,
} from "../types/app";

/**
 * Coordinates concurrent chat streams, run cancellation, mid-run steering,
 * and approval subscriptions between `window.teyrin` and `chatStore`.
 *
 * Multiple conversations can stream simultaneously without interfering with
 * each other's messages, thinking traces, tool steps, citations, or artifacts.
 */

const activeControls = new Map<string, ChatStreamControlV1>();
const pendingTempToReal = new Map<string, string>();
const startingConversations = new Set<string>();

/** True from pressing Send until the main process accepts the message. */
export function isConversationStarting(conversationId: string): boolean {
  return startingConversations.has(conversationId);
}
const cancelledBeforeStart = new Set<string>();

type RouteIdParam = NonNullable<
  Parameters<NonNullable<Window["teyrin"]>["chat"]["start"]>[0]["routeId"]
>;

interface IncomingChatPayload {
  readonly accepted?: boolean;
  readonly artifacts?: readonly DesktopArtifactView[];
  readonly attemptId?: string;
  readonly conversationId?: string;
  readonly error?: string;
  /** The run ended because the owner pressed Stop. */
  readonly cancelled?: boolean;
  /** Estimated usage of a stopped run. */
  readonly usage?: {
    readonly completionTokens?: number;
    readonly costUsd?: number;
    readonly model?: string;
    readonly promptTokens?: number;
    readonly provider?: string;
  };
  readonly memorySaved?: readonly MemorySavedTelemetryView[];
  readonly memoryUsed?: readonly MemoryUsedTelemetryView[];
  readonly reloadRequired?: boolean;
  readonly runId?: string;
  readonly streamId?: string;
  readonly chatEvent?: {
    readonly citation?: {
      readonly citation?: {
        readonly checksum?: string;
        readonly classification?: string;
        readonly locator?: string;
        readonly sourceId?: string;
        readonly title?: string;
        readonly versionId?: string;
      };
    };
    readonly card?: string;
    readonly content?: string;
    readonly memorySaved?: readonly MemorySavedTelemetryView[];
    readonly memoryUsed?: readonly MemoryUsedTelemetryView[];
    readonly orchestration?: OrchestrationSummaryViewV1;
    readonly route?: {
      readonly displayName?: string;
      readonly model?: string;
      readonly profileId?: string;
      readonly provider?: string;
      readonly reason?: string;
      readonly local?: boolean;
    };
    readonly routeDecision?: TaskRouteDecisionViewV1;
    readonly draft?: {
      readonly characters: number;
      readonly toolName?: string;
    };
    readonly toolProgress?: {
      readonly argsPreview?: string;
      readonly detail?: string;
      readonly durationMs?: number;
      readonly id?: string;
      readonly label?: string;
      readonly outputPreview?: string;
      readonly phase?: string;
      readonly round?: number;
      readonly status?: string;
      readonly toolName?: string;
    };
    readonly type?: string;
    readonly verificationReason?: string;
    readonly verificationStatus?: "incomplete" | "needs_verification";
    /** The run stopped at a limit with a handoff; continue it automatically. */
    readonly autoContinue?: boolean;
    readonly usage?: {
      readonly completionTokens?: number;
      readonly costUsd?: number;
      readonly model?: string;
      readonly promptTokens?: number;
      readonly provider?: string;
    };
  };
}

function normalizeMemoryScope(value: unknown): MemoryScopeKind {
  return value === "workspace_private" || value === "project"
    ? "workspace_private"
    : "user_private";
}

function normalizeMemorySavedAction(
  value: unknown,
): RichMemorySavedItem["action"] {
  if (value === "updated" || value === "update") return "updated";
  if (value === "removed") return "removed";
  if (value === "superseded" || value === "supersede") return "superseded";
  return "added";
}

export function parseMemorySavedItems(
  raw: unknown,
): readonly RichMemorySavedItem[] {
  if (!raw) return [];
  const entries = Array.isArray(raw) ? raw : [raw];
  const out: RichMemorySavedItem[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const recordId =
      typeof rec.recordId === "string"
        ? rec.recordId
        : typeof rec.id === "string"
          ? rec.id
          : "";
    const text = typeof rec.text === "string" ? rec.text.trim() : "";
    if (!recordId || !text) continue;
    if (out.some((item) => item.recordId === recordId)) continue;
    const supersededIds = Array.isArray(rec.supersededIds)
      ? rec.supersededIds
          .filter((id): id is string => typeof id === "string")
          .map((id) => id.trim())
          .filter((id) => id.length > 0)
      : undefined;
    const messageHash =
      typeof rec.messageHash === "string" && rec.messageHash.trim()
        ? rec.messageHash.trim()
        : undefined;
    out.push({
      recordId,
      text,
      action: normalizeMemorySavedAction(rec.action),
      scope: normalizeMemoryScope(rec.scope),
      ...(supersededIds && supersededIds.length > 0 ? { supersededIds } : {}),
      ...(messageHash ? { messageHash } : {}),
    });
  }
  return out;
}

export function parseMemoryUsedItems(
  raw: unknown,
): readonly RichMemoryUsedItem[] {
  if (!raw) return [];
  const entries = Array.isArray(raw) ? raw : [raw];
  const out: RichMemoryUsedItem[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const recordId =
      typeof rec.recordId === "string"
        ? rec.recordId
        : typeof rec.id === "string"
          ? rec.id
          : "";
    const text = typeof rec.text === "string" ? rec.text.trim() : "";
    if (!recordId || !text) continue;
    if (out.some((item) => item.recordId === recordId)) continue;
    out.push({
      recordId,
      text,
      scope: normalizeMemoryScope(rec.scope),
      ...(typeof rec.pinned === "boolean" ? { pinned: rec.pinned } : {}),
      ...(typeof rec.score === "number" && Number.isFinite(rec.score)
        ? { score: rec.score }
        : {}),
      ...(typeof rec.sourceConversationId === "string" &&
      rec.sourceConversationId.trim()
        ? { sourceConversationId: rec.sourceConversationId.trim() }
        : {}),
      ...(typeof rec.sourceConversationTitle === "string" &&
      rec.sourceConversationTitle.trim()
        ? { sourceConversationTitle: rec.sourceConversationTitle.trim() }
        : {}),
      ...(typeof rec.sourceDate === "string" && rec.sourceDate.trim()
        ? { sourceDate: rec.sourceDate.trim() }
        : {}),
      ...(typeof rec.projectName === "string" && rec.projectName.trim()
        ? { projectName: rec.projectName.trim() }
        : {}),
      ...(typeof rec.shortLabel === "string" && rec.shortLabel.trim()
        ? { shortLabel: rec.shortLabel.trim() }
        : {}),
    });
  }
  return out;
}

const ORCHESTRATION_STAGES = new Set<OrchestrationStageViewV1>([
  "architecting",
  "preparing_worktree",
  "implementing",
  "verifying",
  "repairing",
  "escalating",
  "awaiting_merge_approval",
  "merging",
  "completed",
  "needs_verification",
  "needs_reconciliation",
  "paused",
  "failed",
  "cancelled",
]);

/** Rewrites legacy raw `maxWallClockMs (...)` error copy into plain English. */
export function formatOrchestrationPlainEnglishText(text: string): string {
  if (!/maxWallClockMs/iu.test(text)) return text;
  const msMatch = /maxWallClockMs\s*(?:\(|:\s*)?\s*(\d+)\s*ms\)?/iu.exec(text);
  if (!msMatch) {
    return "Stopped after reaching the step time limit. Enable 'Run until complete' for longer local-model tasks.";
  }
  const ms = Number.parseInt(msMatch[1]!, 10);
  if (!Number.isFinite(ms) || ms <= 0) {
    return "Stopped after reaching the step time limit. Enable 'Run until complete' for longer local-model tasks.";
  }
  let durationLabel: string;
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) {
    const hours = ms / 3_600_000;
    durationLabel = `${hours} ${hours === 1 ? "hour" : "hours"}`;
  } else if (ms >= 60_000) {
    const minutes = Math.round(ms / 60_000);
    durationLabel = `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  } else {
    const seconds = Math.max(1, Math.round(ms / 1000));
    durationLabel = `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  }
  return `Stopped after ${durationLabel} (time limit reached). Enable 'Run until complete' for longer local-model tasks.`;
}

function isOrchestrationStage(
  value: unknown,
): value is OrchestrationStageViewV1 {
  return (
    typeof value === "string" &&
    ORCHESTRATION_STAGES.has(value as OrchestrationStageViewV1)
  );
}

function parseNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : undefined;
}

const ORCHESTRATION_AGENT_ROLES = new Set<OrchestrationAgentRoleViewV1>([
  "architect",
  "local_worker",
  "local_repair",
  "verifier",
  "cloud_escalation",
  "merge",
  "subagent",
]);

const ORCHESTRATION_AGENT_STATUSES = new Set<OrchestrationAgentStatusViewV1>([
  "queued",
  "running",
  "completed",
  "paused",
  "failed",
]);

function parseOrchestrationAgents(
  raw: unknown,
): readonly OrchestrationAgentActivityViewV1[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const agents: OrchestrationAgentActivityViewV1[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const role = typeof rec.role === "string" ? rec.role.trim() : "";
    const status = typeof rec.status === "string" ? rec.status.trim() : "";
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    if (
      !id ||
      !ORCHESTRATION_AGENT_ROLES.has(role as OrchestrationAgentRoleViewV1) ||
      !ORCHESTRATION_AGENT_STATUSES.has(
        status as OrchestrationAgentStatusViewV1,
      )
    ) {
      continue;
    }
    const currentActivity =
      typeof rec.currentActivity === "string" ? rec.currentActivity.trim() : "";
    const startedAt =
      typeof rec.startedAt === "string" && rec.startedAt.trim()
        ? rec.startedAt.trim()
        : new Date().toISOString();
    const recentActions = Array.isArray(rec.recentActions)
      ? rec.recentActions
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
      : undefined;
    const elapsedMs =
      typeof rec.elapsedMs === "number" && Number.isFinite(rec.elapsedMs)
        ? Math.max(0, rec.elapsedMs)
        : undefined;
    const costUsd =
      typeof rec.costUsd === "number" && Number.isFinite(rec.costUsd)
        ? Math.max(0, rec.costUsd)
        : undefined;

    agents.push({
      id,
      role: role as OrchestrationAgentRoleViewV1,
      label: label || role,
      ...(typeof rec.providerId === "string" && rec.providerId.trim()
        ? { providerId: rec.providerId.trim() }
        : {}),
      ...(typeof rec.modelId === "string" && rec.modelId.trim()
        ? { modelId: rec.modelId.trim() }
        : {}),
      status: status as OrchestrationAgentStatusViewV1,
      currentActivity,
      ...(typeof rec.stepTitle === "string" && rec.stepTitle.trim()
        ? { stepTitle: rec.stepTitle.trim() }
        : {}),
      startedAt,
      ...(typeof rec.finishedAt === "string" && rec.finishedAt.trim()
        ? { finishedAt: rec.finishedAt.trim() }
        : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(recentActions && recentActions.length > 0 ? { recentActions } : {}),
    });
  }
  return agents;
}

function parseGoalSteps(
  raw: unknown,
): readonly OrchestrationGoalStepViewV1[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const steps: OrchestrationGoalStepViewV1[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const status = typeof rec.status === "string" ? rec.status.trim() : "";
    if (!id || !title || !status) continue;
    steps.push({ id, title, status });
  }
  return steps;
}

export function parseOrchestrationSummary(
  raw: unknown,
): OrchestrationSummaryViewV1 | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const workPackageId =
    typeof rec.workPackageId === "string" ? rec.workPackageId.trim() : "";
  const status = rec.status;
  if (!workPackageId || !isOrchestrationStage(status)) return undefined;
  const currentStage =
    typeof rec.currentStage === "string" && rec.currentStage.trim().length > 0
      ? rec.currentStage.trim()
      : status;
  const goal = typeof rec.goal === "string" ? rec.goal : "";
  const localAttempts = parseNonNegativeInt(rec.localAttempts) ?? 0;
  const maxLocalRepairAttempts =
    parseNonNegativeInt(rec.maxLocalRepairAttempts) ?? 0;
  const repairAttempts = parseNonNegativeInt(rec.repairAttempts);
  const spentUsd =
    typeof rec.spentUsd === "number" && Number.isFinite(rec.spentUsd)
      ? Math.max(0, rec.spentUsd)
      : 0;
  const maxSpendUsd =
    typeof rec.maxSpendUsd === "number" && Number.isFinite(rec.maxSpendUsd)
      ? Math.max(0, rec.maxSpendUsd)
      : 0;
  let checks: readonly OrchestrationCheckViewV1[] | undefined;
  if (Array.isArray(rec.checks)) {
    const parsedChecks: OrchestrationCheckViewV1[] = [];
    for (const item of rec.checks) {
      if (!item || typeof item !== "object") continue;
      const checkRec = item as Record<string, unknown>;
      const name =
        typeof checkRec.name === "string" ? checkRec.name.trim() : "";
      if (!name || typeof checkRec.passed !== "boolean") continue;
      parsedChecks.push({
        name,
        passed: checkRec.passed,
        ...(typeof checkRec.summary === "string" && checkRec.summary.trim()
          ? { summary: checkRec.summary.trim() }
          : {}),
      });
    }
    checks = parsedChecks;
  }
  const goalSteps = parseGoalSteps(rec.goalSteps);
  const agents = parseOrchestrationAgents(rec.agents);
  const completedSteps = parseNonNegativeInt(rec.completedSteps);
  const totalSteps = parseNonNegativeInt(rec.totalSteps);
  const elapsedMs =
    typeof rec.elapsedMs === "number" && Number.isFinite(rec.elapsedMs)
      ? Math.max(0, rec.elapsedMs)
      : undefined;

  return {
    workPackageId,
    status,
    currentStage,
    goal,
    ...(typeof rec.baseBranch === "string" && rec.baseBranch.trim()
      ? { baseBranch: rec.baseBranch.trim() }
      : {}),
    ...(typeof rec.worktreeBranch === "string" && rec.worktreeBranch.trim()
      ? { worktreeBranch: rec.worktreeBranch.trim() }
      : {}),
    localAttempts,
    maxLocalRepairAttempts,
    ...(repairAttempts !== undefined ? { repairAttempts } : {}),
    cloudEscalated: rec.cloudEscalated === true,
    spentUsd,
    maxSpendUsd,
    ...(typeof rec.verificationPassed === "boolean"
      ? { verificationPassed: rec.verificationPassed }
      : {}),
    ...(typeof rec.verificationSummary === "string" &&
    rec.verificationSummary.trim()
      ? { verificationSummary: rec.verificationSummary.trim() }
      : {}),
    ...(typeof rec.mergeCommitSha === "string" && rec.mergeCommitSha.trim()
      ? { mergeCommitSha: rec.mergeCommitSha.trim() }
      : {}),
    ...(typeof rec.escalationReason === "string" && rec.escalationReason.trim()
      ? { escalationReason: rec.escalationReason.trim() }
      : {}),
    ...(typeof rec.prerequisiteMissing === "string" &&
    rec.prerequisiteMissing.trim()
      ? { prerequisiteMissing: rec.prerequisiteMissing.trim() }
      : {}),
    ...(typeof rec.reconciliationPendingCount === "number" &&
    Number.isFinite(rec.reconciliationPendingCount)
      ? {
          reconciliationPendingCount: Math.max(
            0,
            Math.floor(rec.reconciliationPendingCount),
          ),
        }
      : {}),
    ...(checks !== undefined ? { checks } : {}),
    ...(typeof rec.runUntilComplete === "boolean"
      ? { runUntilComplete: rec.runUntilComplete }
      : {}),
    ...(typeof rec.goalRunId === "string" && rec.goalRunId.trim()
      ? { goalRunId: rec.goalRunId.trim() }
      : {}),
    ...(goalSteps !== undefined ? { goalSteps } : {}),
    ...(completedSteps !== undefined ? { completedSteps } : {}),
    ...(totalSteps !== undefined ? { totalSteps } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(typeof rec.canPause === "boolean" ? { canPause: rec.canPause } : {}),
    ...(typeof rec.canResume === "boolean" ? { canResume: rec.canResume } : {}),
    ...(typeof rec.pausedReason === "string" && rec.pausedReason.trim()
      ? { pausedReason: rec.pausedReason.trim() }
      : {}),
    ...(typeof rec.parallelMode === "boolean"
      ? { parallelMode: rec.parallelMode }
      : {}),
    ...(parseNonNegativeInt(rec.activeConcurrency) !== undefined
      ? { activeConcurrency: parseNonNegativeInt(rec.activeConcurrency) }
      : {}),
    ...(parseNonNegativeInt(rec.maxConcurrency) !== undefined
      ? { maxConcurrency: parseNonNegativeInt(rec.maxConcurrency) }
      : {}),
    ...(typeof rec.integrationStage === "string" && rec.integrationStage.trim()
      ? {
          integrationStage:
            rec.integrationStage.trim() as OrchestrationSummaryViewV1["integrationStage"],
        }
      : {}),
    ...(typeof rec.reservedSpendUsd === "number" &&
    Number.isFinite(rec.reservedSpendUsd)
      ? { reservedSpendUsd: Math.max(0, rec.reservedSpendUsd) }
      : {}),
    ...(rec.domain === "coding" ||
    rec.domain === "research" ||
    rec.domain === "documents" ||
    rec.domain === "general"
      ? { domain: rec.domain }
      : {}),
    ...(parseNonNegativeInt(rec.steeringCount) !== undefined
      ? { steeringCount: parseNonNegativeInt(rec.steeringCount) }
      : {}),
    ...(typeof rec.lastSteeringNote === "string" && rec.lastSteeringNote.trim()
      ? { lastSteeringNote: rec.lastSteeringNote.trim() }
      : {}),
    ...(typeof rec.reviewerModelLabel === "string" &&
    rec.reviewerModelLabel.trim()
      ? { reviewerModelLabel: rec.reviewerModelLabel.trim() }
      : {}),
    ...(typeof rec.walletSummary === "string" && rec.walletSummary.trim()
      ? { walletSummary: rec.walletSummary.trim() }
      : {}),
    ...(agents !== undefined ? { agents } : {}),
  };
}

function parseTaskRouteDecision(
  raw: unknown,
): TaskRouteDecisionViewV1 | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  if (rec.version !== "task-route-v1") return undefined;
  const resolvedMode = rec.resolvedMode;
  if (
    resolvedMode !== "ask" &&
    resolvedMode !== "plan" &&
    resolvedMode !== "build" &&
    resolvedMode !== "orchestrate"
  ) {
    return undefined;
  }
  const topology = rec.topology;
  if (
    topology !== "direct" &&
    topology !== "specialist" &&
    topology !== "planned_sequential" &&
    topology !== "parallel_team"
  ) {
    return undefined;
  }
  const domain = rec.domain;
  if (
    domain !== "general" &&
    domain !== "coding" &&
    domain !== "research" &&
    domain !== "documents" &&
    domain !== "browser" &&
    domain !== "automation"
  ) {
    return undefined;
  }
  const stage = rec.stage;
  if (
    stage !== "user_override" &&
    stage !== "deterministic" &&
    stage !== "local_context" &&
    stage !== "background_classifier"
  ) {
    return undefined;
  }
  const confidence =
    typeof rec.confidence === "number" && Number.isFinite(rec.confidence)
      ? rec.confidence
      : 0.7;
  const decomposabilityScore =
    typeof rec.decomposabilityScore === "number" &&
    Number.isFinite(rec.decomposabilityScore)
      ? rec.decomposabilityScore
      : 0;
  const reason =
    typeof rec.reason === "string" && rec.reason.trim()
      ? rec.reason.trim()
      : "Routed automatically.";
  const walletHint =
    rec.walletHint === "local" ||
    rec.walletHint === "subscription" ||
    rec.walletHint === "api"
      ? rec.walletHint
      : undefined;
  return {
    version: "task-route-v1",
    resolvedMode,
    topology,
    domain,
    stage,
    confidence,
    readOnlyCeiling: rec.readOnlyCeiling === true,
    decomposabilityScore,
    reason,
    ...(walletHint ? { walletHint } : {}),
  };
}

export function isOrchestrationPrerequisiteBlocked(
  orchestration: OrchestrationSummaryViewV1 | undefined,
): boolean {
  if (!orchestration) return false;
  if (orchestration.currentStage.toLowerCase() === "prerequisite") return true;
  if (
    typeof orchestration.prerequisiteMissing === "string" &&
    orchestration.prerequisiteMissing.trim().length > 0
  ) {
    return true;
  }
  return (
    orchestration.status === "needs_verification" &&
    !orchestration.worktreeBranch &&
    orchestration.localAttempts === 0 &&
    (!orchestration.checks || orchestration.checks.length === 0) &&
    /git repository|open a repository|workspace is not a git/iu.test(
      orchestration.verificationSummary ?? "",
    )
  );
}

function mapToolStatus(
  status: string | undefined,
  phase: string | undefined,
): RichToolStepStatus {
  if (
    status === "completed" ||
    status === "failed" ||
    status === "denied" ||
    status === "running"
  ) {
    return status;
  }
  if (status === "done") return "completed";
  if (status === "error") return "failed";
  if (phase === "completed" || phase === "done") return "completed";
  if (phase === "failed" || phase === "error") return "failed";
  return "running";
}

function mapApprovalToStore(item: ApprovalRequestView): PendingApprovalItem {
  return {
    approvalId: item.approvalId,
    nonce: item.nonce,
    ...(item.conversationId ? { conversationId: item.conversationId } : {}),
    ...(item.runId ? { runId: item.runId } : {}),
    ...(item.destination ? { destination: item.destination } : {}),
    ...(item.expectedHeadSha ? { expectedHeadSha: item.expectedHeadSha } : {}),
    ...(item.fields ? { fields: item.fields } : {}),
    ...(item.payloadHash ? { payloadHash: item.payloadHash } : {}),
    ...(item.scope ? { scope: item.scope } : {}),
    toolName: item.toolName,
    title: item.title,
    summary: item.summary,
    payloadText: item.payloadText,
    ...(item.requiresOneTimeApproval ? { requiresOneTimeApproval: true } : {}),
    effectClass: item.effectClass,
    createdAt: item.createdAt,
  };
}

export function subscribeApprovals(
  onSessionRulesChanged?: (rules: readonly ApprovalSessionRuleView[]) => void,
): () => void {
  const api = window.teyrin?.approvals;
  if (!api) return () => undefined;

  void api
    .list()
    .then((pending) => {
      chatStore.setPendingApprovals(pending.map(mapApprovalToStore));
    })
    .catch(() => undefined);

  if (onSessionRulesChanged) {
    void api
      .sessionRules()
      .then(onSessionRulesChanged)
      .catch(() => undefined);
  }

  return api.onChanged((event) => {
    chatStore.setPendingApprovals(event.pending.map(mapApprovalToStore));
    onSessionRulesChanged?.(event.sessionRules);
  });
}

export interface DecideApprovalOptions {
  readonly denyScope?: ApprovalResourceScopeView;
  readonly effect?: ApprovalGrantEffectView;
  readonly expiresAt?: string;
  readonly maxUses?: number;
  readonly reason?: string;
  readonly scope?: ApprovalResourceScopeView;
}

export async function decideApproval(
  approval: Pick<PendingApprovalItem, "approvalId" | "nonce">,
  decision: ApprovalDecisionKindView,
  commandPattern?: string,
  options?: DecideApprovalOptions,
): Promise<boolean> {
  const api = window.teyrin?.approvals;
  if (!api) return false;
  const result = await api.decide({
    approvalId: approval.approvalId,
    ...(commandPattern ? { commandPattern } : {}),
    decision,
    ...(options?.denyScope ? { denyScope: options.denyScope } : {}),
    ...(options?.effect ? { effect: options.effect } : {}),
    ...(options?.expiresAt ? { expiresAt: options.expiresAt } : {}),
    ...(options?.maxUses !== undefined ? { maxUses: options.maxUses } : {}),
    nonce: approval.nonce,
    ...(options?.reason ? { reason: options.reason } : {}),
    ...(options?.scope ? { scope: options.scope } : {}),
  });
  chatStore.setPendingApprovals(result.pending.map(mapApprovalToStore));
  return result.resolved;
}

export function getActiveControl(
  conversationId: string | null,
): ChatStreamControlV1 | undefined {
  if (!conversationId) return undefined;
  return activeControls.get(conversationId);
}

export async function stopConversationStream(
  conversationId: string,
): Promise<boolean> {
  const realId = pendingTempToReal.get(conversationId) ?? conversationId;
  const control =
    activeControls.get(realId) ?? activeControls.get(conversationId);
  if (!control) {
    if (
      startingConversations.has(conversationId) ||
      startingConversations.has(realId)
    ) {
      cancelledBeforeStart.add(conversationId);
      cancelledBeforeStart.add(realId);
      const stream =
        chatStore.getState().streamsByConversationId[realId] ??
        chatStore.getState().streamsByConversationId[conversationId];
      if (stream) {
        chatStore.applyStreamEvent(stream.conversationId, stream.runId, {
          type: "cancelled",
        });
      }
      return true;
    }
    return false;
  }
  const cancelled = await control.stop().catch(() => false);
  const runId = control.identity.runId;
  if (!cancelled) {
    control.dispose();
    activeControls.delete(realId);
    activeControls.delete(conversationId);
    chatStore.applyStreamEvent(realId, runId, { type: "cancelled" });
  }
  return cancelled;
}

export async function steerConversationStream(
  conversationId: string,
  note: string,
): Promise<boolean> {
  const trimmed = note.trim();
  if (!trimmed) return false;
  const stream = chatStore.getState().streamsByConversationId[conversationId];
  const steerApi = window.teyrin?.chat?.steer;
  if (!stream || !steerApi) return false;
  return steerApi(stream.runId, trimmed);
}

export async function steerOrchestrationTeam(
  workPackageId: string,
  note: string,
): Promise<{
  readonly queued: boolean;
  readonly workPackageId: string;
  readonly queueLength: number;
} | null> {
  const trimmed = note.trim();
  const steerApi = window.teyrin?.orchestrate?.steer;
  if (!trimmed || !workPackageId.trim() || !steerApi) return null;
  return steerApi({ workPackageId: workPackageId.trim(), note: trimmed });
}

export interface StartChatTurnOptions {
  readonly projectId?: string | null;
  readonly codeWorkspaceId?: string | null;
  readonly useCodingFolder?: boolean;
  readonly folderless?: boolean;
  readonly chatMode?: "ask" | "auto" | "build" | "orchestrate" | "plan";
  readonly runUntilComplete?: boolean;
  readonly conversationId: string | null;
  readonly prompt: string;
  readonly routeId: string;
  readonly modelId?: string;
  readonly sensitivity: InputSensitivity;
  readonly retryRunId?: string;
  readonly excludedFileIds?: readonly string[];
  readonly excludeMemory?: boolean;
  /** For Regenerate and Edit: how many questions back this one follows. */
  readonly turnsBack?: number;
  readonly incognitoLocalOnly?: boolean;
  readonly privacyMode?: ChatPrivacyMode;
  readonly onConversationsChanged: (
    next?: readonly ConversationSummary[],
  ) => void;
  readonly onConversationAssigned?: (conversationId: string) => void;
  readonly onPrerequisiteBlocked?: (conversationId: string) => void;
  readonly onStatusMessage?: (status: string | null) => void;
  /** A coding run stopped at a limit with a handoff and can carry on. */
  readonly onAutoContinue?: (conversationId: string) => void;
}

function inferMimeTypeFromDataUrl(dataUrl: string): string {
  const match = /^data:([^;,]+)[;,]/iu.exec(dataUrl);
  return match?.[1] || "image/png";
}

export async function uploadPastedImages(input: {
  readonly images: readonly PastedImageItem[];
  readonly conversationId: string | null;
  readonly projectId?: string;
}): Promise<
  | { readonly status: "ok"; readonly conversationId: string | null }
  | { readonly status: "unavailable" | "error"; readonly message: string }
> {
  if (input.images.length === 0) {
    return { status: "ok", conversationId: input.conversationId };
  }
  const importPasted = window.teyrin?.files?.importPastedImage;
  if (!importPasted) {
    return {
      status: "unavailable",
      message:
        "Pasted image upload is unavailable right now. Attach saved image files or remove the pasted image to send text.",
    };
  }
  let targetConvId = input.conversationId ?? undefined;
  try {
    for (const img of input.images) {
      const result = await importPasted({
        ...(targetConvId ? { conversationId: targetConvId } : {}),
        dataUrl: img.dataUrl,
        destination: "chat_only",
        mimeType: img.file?.type || inferMimeTypeFromDataUrl(img.dataUrl),
        name: img.name,
        ...(input.projectId ? { projectId: input.projectId } : {}),
      });
      if (result.conversationId && !targetConvId) {
        targetConvId = result.conversationId;
        chatStore.setActiveConversation(targetConvId);
      }
    }
    return { status: "ok", conversationId: targetConvId ?? null };
  } catch (error) {
    return {
      status: "error",
      message: errorMessage(error, "Pasted image could not be attached."),
    };
  }
}

export async function startChatTurn(
  options: StartChatTurnOptions,
): Promise<void> {
  const chatApi = window.teyrin?.chat;
  if (!chatApi) {
    options.onStatusMessage?.("Open the desktop app to chat with Teyrin.");
    return;
  }

  const prompt = options.prompt.trim();
  if (!prompt && !options.retryRunId) return;

  const tempConversationId =
    options.conversationId ?? `pending-${crypto.randomUUID()}`;
  const isNewConversation = options.conversationId === null;
  const assistantMessageId = `msg-asst-${crypto.randomUUID()}`;
  const startedAt = new Date().toISOString();

  if (isNewConversation) {
    chatStore.setActiveConversation(tempConversationId);
  }

  if (!options.retryRunId) {
    chatStore.appendMessage(tempConversationId, {
      id: `msg-user-${crypto.randomUUID()}`,
      role: "user",
      content: prompt,
      createdAt: startedAt,
      ...(options.turnsBack ? { turnsBack: options.turnsBack } : {}),
    });
  }

  const initialConcreteChatMode =
    options.chatMode && options.chatMode !== "auto"
      ? options.chatMode
      : undefined;

  // Show the reply and its live activity line at once, before the backend
  // has accepted the run, so a send never looks like nothing happened.
  chatStore.appendMessage(tempConversationId, {
    id: assistantMessageId,
    role: "assistant",
    content: "",
    ...(initialConcreteChatMode ? { chatMode: initialConcreteChatMode } : {}),
    createdAt: startedAt,
    streaming: true,
    ...(Number.isFinite(Date.parse(startedAt))
      ? { startedAt: Date.parse(startedAt) }
      : {}),
  });

  let resolvedConversationId = tempConversationId;
  let resolvedRunId = `run-pending-${crypto.randomUUID()}`;
  let streamStarted = false;
  let settled = false;
  let control: ChatStreamControlV1 | undefined;

  cancelledBeforeStart.delete(tempConversationId);
  startingConversations.add(tempConversationId);

  // Private chats are never read back from the normal chat history.
  const loadSavedConversation = async (
    savedConversationId: string,
  ): Promise<ConversationSummary | undefined> => {
    if (options.privacyMode === "incognito") return undefined;
    if (options.privacyMode === "vault") {
      const record =
        await window.teyrin?.privateVault?.getConversation(savedConversationId);
      return record ? vaultConversationToSummary(record) : undefined;
    }
    return chatApi.getConversation(savedConversationId);
  };

  const refreshConversationList = () => {
    void chatApi
      .listConversations()
      .then((list) => options.onConversationsChanged(list))
      .catch(() => options.onConversationsChanged());
  };

  const ensureStarted = (
    convId: string,
    runId: string,
    attemptId?: string,
    streamId?: string,
  ) => {
    if (streamStarted) return;
    streamStarted = true;
    resolvedConversationId = convId;
    resolvedRunId = runId;

    if (convId !== tempConversationId) {
      pendingTempToReal.set(tempConversationId, convId);
      if (startingConversations.has(tempConversationId)) {
        startingConversations.add(convId);
      }
      if (cancelledBeforeStart.has(tempConversationId)) {
        cancelledBeforeStart.add(convId);
      }
      const state = chatStore.getState();
      const pendingMsgs =
        state.messagesByConversationId[tempConversationId] ?? [];
      const existingReal = state.messagesByConversationId[convId] ?? [];
      const merged = existingReal.length > 0 ? existingReal : [...pendingMsgs];
      chatStore.hydrateConversation(convId, merged);
      if (state.activeConversationId === tempConversationId) {
        chatStore.setActiveConversation(convId);
      }
      chatStore.removeConversation(tempConversationId);
      options.onConversationAssigned?.(convId);
      refreshConversationList();
    }

    chatStore.startStream({
      conversationId: convId,
      runId,
      messageId: assistantMessageId,
      ...(initialConcreteChatMode ? { chatMode: initialConcreteChatMode } : {}),
      ...(attemptId ? { attemptId } : {}),
      ...(streamId ? { streamId } : {}),
      startedAt,
    });
  };

  const cleanup = () => {
    settled = true;
    control?.dispose();
    if (activeControls.get(resolvedConversationId) === control) {
      activeControls.delete(resolvedConversationId);
    }
    startingConversations.delete(tempConversationId);
    startingConversations.delete(resolvedConversationId);
    cancelledBeforeStart.delete(tempConversationId);
    cancelledBeforeStart.delete(resolvedConversationId);
    pendingTempToReal.delete(tempConversationId);
  };

  const handlePayload = (raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    const payload = raw as IncomingChatPayload;

    const convId =
      typeof payload.conversationId === "string"
        ? payload.conversationId
        : resolvedConversationId;
    const runId =
      typeof payload.runId === "string" ? payload.runId : resolvedRunId;

    if (
      payload.accepted === true &&
      typeof payload.conversationId === "string"
    ) {
      ensureStarted(convId, runId, payload.attemptId, payload.streamId);
      return;
    }

    ensureStarted(convId, runId, payload.attemptId, payload.streamId);

    if (payload.reloadRequired === true) {
      cleanup();
      chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
        type: "cancelled",
      });
      void loadSavedConversation(resolvedConversationId)
        .then((saved) => {
          if (!saved) return;
          chatStore.hydrateConversation(
            saved.id,
            hydrateConversationMessages(saved),
          );
          options.onStatusMessage?.("Reloaded conversation from saved state.");
        })
        .catch(() => undefined);
      return;
    }

    if (Array.isArray(payload.artifacts)) {
      for (const art of payload.artifacts) {
        const ref: RichArtifactRef = {
          artifactId: art.artifactId,
          versionId: art.versionId,
          title: art.title,
          format: art.format,
          sizeBytes: art.sizeBytes,
          createdAt: art.createdAt,
          ...(art.previewDataUrl ? { previewDataUrl: art.previewDataUrl } : {}),
          status: art.status,
        };
        chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
          type: "artifact",
          artifact: ref,
        });
      }
    }

    const topMemorySaved = parseMemorySavedItems(payload.memorySaved);
    if (topMemorySaved.length > 0) {
      chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
        type: "memory_saved",
        items: topMemorySaved,
      });
    }

    const topMemoryUsed = parseMemoryUsedItems(payload.memoryUsed);
    if (topMemoryUsed.length > 0) {
      chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
        type: "memory_used",
        items: topMemoryUsed,
      });
    }

    if (typeof payload.error === "string" && payload.cancelled === true) {
      const stoppedUsage = payload.usage;
      chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
        type: "cancelled",
        ...(stoppedUsage &&
        typeof stoppedUsage.promptTokens === "number" &&
        typeof stoppedUsage.completionTokens === "number"
          ? {
              usage: {
                promptTokens: stoppedUsage.promptTokens,
                completionTokens: stoppedUsage.completionTokens,
                ...(stoppedUsage.costUsd !== undefined
                  ? { costUsd: stoppedUsage.costUsd }
                  : {}),
                ...(stoppedUsage.model ? { model: stoppedUsage.model } : {}),
                ...(stoppedUsage.provider
                  ? { provider: stoppedUsage.provider }
                  : {}),
              },
            }
          : {}),
      });
      cleanup();
      refreshConversationList();
      return;
    }

    if (typeof payload.error === "string") {
      const currentStream =
        chatStore.getState().streamsByConversationId[resolvedConversationId];
      const blockedByPrerequisite = isOrchestrationPrerequisiteBlocked(
        currentStream?.orchestration,
      );
      if (
        blockedByPrerequisite &&
        /check the selected route/iu.test(payload.error)
      ) {
        chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
          type: "completed",
        });
        cleanup();
        refreshConversationList();
        return;
      }
      chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
        type: "failed",
        error: {
          message: formatOrchestrationPlainEnglishText(payload.error),
          retryable: true,
        },
      });
      cleanup();
      refreshConversationList();
      return;
    }

    const ev = payload.chatEvent;
    if (!ev) return;

    if (ev.type === "chat.started") {
      const startedRouteDecision = parseTaskRouteDecision(ev.routeDecision);
      if (startedRouteDecision) {
        chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
          type: "route_decision",
          routeDecision: startedRouteDecision,
        });
      }
    } else if (
      ev.type === "chat.routed" &&
      ev.route?.model &&
      ev.route?.provider
    ) {
      const route: RichRouteInfo = {
        provider: ev.route.provider,
        model: ev.route.model,
        ...(ev.route.profileId ? { routeId: ev.route.profileId } : {}),
        ...(ev.route.displayName ? { displayName: ev.route.displayName } : {}),
        ...(ev.route.reason ? { reason: ev.route.reason } : {}),
        ...(ev.route.local !== undefined ? { local: ev.route.local } : {}),
      };
      chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
        type: "route",
        route,
      });
      const routedDecision = parseTaskRouteDecision(ev.routeDecision);
      if (routedDecision) {
        chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
          type: "route_decision",
          routeDecision: routedDecision,
        });
      }
      const routedMemoryUsed = parseMemoryUsedItems(ev.memoryUsed);
      if (routedMemoryUsed.length > 0) {
        chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
          type: "memory_used",
          items: routedMemoryUsed,
        });
      }
    } else if (ev.type === "chat.memory_saved") {
      const savedItems = parseMemorySavedItems(ev.memorySaved);
      if (savedItems.length > 0) {
        chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
          type: "memory_saved",
          items: savedItems,
        });
      }
    } else if (ev.type === "chat.memory_used") {
      const usedItems = parseMemoryUsedItems(ev.memoryUsed);
      if (usedItems.length > 0) {
        chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
          type: "memory_used",
          items: usedItems,
        });
      }
    } else if (
      ev.type === "chat.thinking_delta" &&
      typeof ev.content === "string"
    ) {
      chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
        type: "thinking_delta",
        delta: ev.content,
      });
    } else if (ev.type === "chat.early_card" && typeof ev.card === "string") {
      chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
        card: ev.card,
        type: "early_card",
      });
    } else if (ev.type === "chat.tool_draft" && ev.draft) {
      chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
        draft: ev.draft,
        type: "tool_draft",
      });
    } else if (ev.type === "chat.delta" && typeof ev.content === "string") {
      chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
        type: "text_delta",
        delta: ev.content,
      });
    } else if (ev.type === "chat.tool_progress" && ev.toolProgress?.label) {
      const tp = ev.toolProgress;
      if (tp.phase === "proposed") return;
      const label = ev.toolProgress.label;
      const round = typeof tp.round === "number" ? tp.round : 0;
      const step: RichToolStep = {
        id: tp.id ?? `${round}-${tp.toolName ?? label}`,
        name: tp.toolName ?? label,
        label,
        phase: tp.phase ?? "running",
        ...(tp.argsPreview ? { argsPreview: tp.argsPreview } : {}),
        ...(tp.detail ? { detail: tp.detail } : {}),
        ...(tp.outputPreview ? { outputPreview: tp.outputPreview } : {}),
        status: mapToolStatus(tp.status, tp.phase),
        ...(tp.durationMs !== undefined ? { durationMs: tp.durationMs } : {}),
        round,
      };
      chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
        type: "tool_progress",
        step,
      });
    } else if (ev.type === "chat.citation" && ev.citation?.citation) {
      const c = ev.citation.citation;
      if (c.locator && c.title) {
        const citation: RichCitation = {
          ...(c.sourceId ? { id: c.sourceId } : {}),
          ...(c.checksum ? { checksum: c.checksum } : {}),
          classification: c.classification ?? "public",
          locator: c.locator,
          title: c.title,
          ...(c.versionId ? { versionId: c.versionId } : {}),
        };
        chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
          type: "citation",
          citation,
        });
      }
    } else if (ev.type === "orchestration.updated") {
      const orchestration = parseOrchestrationSummary(ev.orchestration);
      if (orchestration) {
        if (isOrchestrationPrerequisiteBlocked(orchestration)) {
          options.onPrerequisiteBlocked?.(resolvedConversationId);
        }
        chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
          type: "orchestration_updated",
          orchestration,
        });
      }
    } else if (ev.type === "chat.response_reset") {
      chatStore.resetStream(resolvedConversationId);
    } else if (ev.type === "chat.completed") {
      const completedConvId = resolvedConversationId;
      const completedRunId = resolvedRunId;
      const completedMemorySaved = parseMemorySavedItems(ev.memorySaved);
      const completedMemoryUsed = parseMemoryUsedItems(ev.memoryUsed);
      const completedOrchestration = parseOrchestrationSummary(
        ev.orchestration,
      );
      const completedRouteDecision = parseTaskRouteDecision(ev.routeDecision);
      if (isOrchestrationPrerequisiteBlocked(completedOrchestration)) {
        options.onPrerequisiteBlocked?.(completedConvId);
      }
      const verificationStatus =
        ev.verificationStatus === "incomplete" ||
        ev.verificationStatus === "needs_verification"
          ? ev.verificationStatus
          : undefined;
      const verificationReason =
        typeof ev.verificationReason === "string" &&
        ev.verificationReason.trim().length > 0
          ? ev.verificationReason
          : undefined;
      chatStore.applyStreamEvent(completedConvId, completedRunId, {
        type: "completed",
        // The finished answer, with its cards in place and its links checked.
        // An Incognito or Private chat has no saved copy to load it from.
        ...(typeof ev.content === "string" && ev.content.trim().length > 0
          ? { finalContent: ev.content }
          : {}),
        ...(completedMemorySaved.length > 0
          ? { memorySaved: completedMemorySaved }
          : {}),
        ...(completedMemoryUsed.length > 0
          ? { memoryUsed: completedMemoryUsed }
          : {}),
        ...(verificationStatus ? { verificationStatus } : {}),
        ...(verificationReason ? { verificationReason } : {}),
        ...(completedOrchestration
          ? { orchestration: completedOrchestration }
          : {}),
        ...(completedRouteDecision
          ? { routeDecision: completedRouteDecision }
          : {}),
        ...(ev.usage &&
        typeof ev.usage.promptTokens === "number" &&
        typeof ev.usage.completionTokens === "number"
          ? {
              usage: {
                promptTokens: ev.usage.promptTokens,
                completionTokens: ev.usage.completionTokens,
                ...(ev.usage.costUsd !== undefined
                  ? { costUsd: ev.usage.costUsd }
                  : {}),
                ...(ev.usage.model ? { model: ev.usage.model } : {}),
                ...(ev.usage.provider ? { provider: ev.usage.provider } : {}),
              },
            }
          : {}),
      });
      cleanup();
      if (ev.autoContinue === true) options.onAutoContinue?.(completedConvId);
      void loadSavedConversation(completedConvId)
        .then((saved) => {
          if (!saved) return;
          const hydrated = hydrateConversationMessages(saved);
          const storeState = chatStore.getState();
          const activeNextStream = storeState.streamsByConversationId[saved.id];
          const currentMsgs =
            storeState.messagesByConversationId[saved.id] ?? [];
          const completedIdx = currentMsgs.findIndex(
            (m) => m.id === assistantMessageId || m.runId === completedRunId,
          );
          const trailing =
            completedIdx >= 0 ? currentMsgs.slice(completedIdx + 1) : [];
          const preserved = trailing.filter((msg) => {
            if (activeNextStream && msg.id === activeNextStream.messageId) {
              return false;
            }
            if (hydrated.some((h) => h.id === msg.id)) return false;
            if (msg.role === "user") {
              const lastHydrated = hydrated.at(-1);
              if (
                lastHydrated &&
                lastHydrated.role === "user" &&
                lastHydrated.content === msg.content
              ) {
                return false;
              }
              return true;
            }
            return Boolean(msg.runId && msg.runId !== completedRunId);
          });
          chatStore.hydrateConversation(
            saved.id,
            preserved.length > 0 ? [...hydrated, ...preserved] : hydrated,
          );
        })
        .catch(() => undefined)
        .finally(() => {
          refreshConversationList();
        });
    }
  };

  type ChatStartInput = Parameters<typeof chatApi.start>[0] & {
    readonly projectId?: string | null;
    readonly runUntilComplete?: boolean;
  };

  try {
    const pace = currentChatPace();
    const startInput: ChatStartInput = {
      ...(options.projectId !== undefined
        ? { projectId: options.projectId }
        : {}),
      ...(options.codeWorkspaceId !== undefined
        ? { codeWorkspaceId: options.codeWorkspaceId }
        : {}),
      ...(options.chatMode ? { chatMode: options.chatMode } : {}),
      ...(options.chatMode === "orchestrate"
        ? { runUntilComplete: options.runUntilComplete ?? true }
        : {}),
      // A chat whose first send failed early still has its temporary name,
      // which the main process never issued. Leaving it out starts it afresh.
      ...(options.conversationId &&
      !options.conversationId.startsWith("pending-")
        ? { conversationId: options.conversationId }
        : {}),
      ...(options.excludedFileIds && options.excludedFileIds.length > 0
        ? { excludedFileIds: options.excludedFileIds }
        : {}),
      ...(options.excludeMemory ? { excludeMemory: true } : {}),
      ...(options.turnsBack ? { turnsBack: options.turnsBack } : {}),
      ...(pace === "normal" ? {} : { pace }),
      ...(options.privacyMode && options.privacyMode !== "standard"
        ? { privacyMode: options.privacyMode }
        : {}),
      ...(options.privacyMode === "incognito" && options.incognitoLocalOnly
        ? { incognitoLocalOnly: true }
        : {}),
      intent: options.useCodingFolder
        ? "work"
        : options.folderless
          ? "chat"
          : "auto",
      prompt,
      routeId: (options.routeId || "auto") as RouteIdParam,
      ...(options.modelId ? { modelId: options.modelId } : {}),
      ...(options.sensitivity === "auto"
        ? {}
        : { sensitivity: options.sensitivity }),
    };
    control = options.retryRunId
      ? await chatApi.retry(options.retryRunId, handlePayload)
      : await chatApi.start(
          startInput as Parameters<typeof chatApi.start>[0],
          handlePayload,
        );

    const wasCancelledEarly =
      cancelledBeforeStart.delete(tempConversationId) ||
      cancelledBeforeStart.delete(resolvedConversationId) ||
      cancelledBeforeStart.delete(control.identity.conversationId);

    ensureStarted(
      control.identity.conversationId,
      control.identity.runId,
      control.identity.attemptId,
      control.identity.streamId,
    );
    startingConversations.delete(tempConversationId);
    startingConversations.delete(resolvedConversationId);

    if (wasCancelledEarly) {
      await control.stop().catch(() => false);
      chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
        type: "cancelled",
      });
      cleanup();
      refreshConversationList();
    } else if (settled) {
      control.dispose();
    } else {
      activeControls.set(resolvedConversationId, control);
    }
  } catch (error) {
    const message = errorMessage(
      error,
      "Teyrin couldn't start this request. Try again.",
    );
    if (streamStarted) {
      chatStore.applyStreamEvent(resolvedConversationId, resolvedRunId, {
        type: "failed",
        error: { message, retryable: false },
      });
    } else {
      const failed = {
        id: assistantMessageId,
        role: "assistant" as const,
        content: "",
        ...(initialConcreteChatMode
          ? { chatMode: initialConcreteChatMode }
          : {}),
        error: { message, retryable: false },
        createdAt: new Date().toISOString(),
      };
      const shown = (
        chatStore.getState().messagesByConversationId[resolvedConversationId] ??
        []
      ).some((entry) => entry.id === assistantMessageId);
      if (shown) {
        chatStore.updateMessage(
          resolvedConversationId,
          assistantMessageId,
          () => failed,
        );
      } else {
        chatStore.appendMessage(resolvedConversationId, failed);
      }
    }
    cleanup();
    refreshConversationList();
  }
}
