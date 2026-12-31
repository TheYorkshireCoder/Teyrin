import { useCallback, useEffect, useRef, useState } from "react";

import "../styles/orchestration-card.css";

import { Icon } from "../components";
import {
  formatOrchestrationPlainEnglishText,
  isOrchestrationPrerequisiteBlocked,
} from "../services/chat-bridge";
import type {
  OrchestrationStageViewV1,
  OrchestrationSummaryViewV1,
} from "../store/chat-store";
import type { OrchestrationGoalStepViewV1 } from "../store/chat-store-types";
import { errorMessage } from "../types/app";

interface GoalControlOverride {
  readonly canPause?: boolean;
  readonly canResume?: boolean;
  readonly goalSteps?: readonly OrchestrationGoalStepViewV1[];
  readonly hasPausedReasonOverride?: boolean;
  readonly pausedReason?: string;
  readonly status?: OrchestrationStageViewV1;
}

import {
  currencySymbolFor,
  resolveActiveDisplayCurrency,
  type ResolvedCurrencyCode,
} from "../utils/regional";

type NormalizedGoalStepStatus =
  "cancelled" | "completed" | "failed" | "paused" | "pending" | "running";

export interface OrchestrationCardProps {
  readonly orchestration: OrchestrationSummaryViewV1;
  readonly currencyDisplay?: ResolvedCurrencyCode;
  readonly onChooseCodingFolder?: () => void;
  readonly onOpenMissionControl?: () => void;
  readonly onStopActiveRun?: () => void;
  readonly onOpenWorktreeDiff?: (diff: {
    readonly text: string;
    readonly truncated: boolean;
  }) => void;
  readonly onReconciliationResolved?: (
    workPackageId: string,
    resolution: "committed" | "failed",
  ) => void;
}

type RailStepState = "active" | "done" | "failed" | "pending" | "warning";

interface PendingReconciliationItem {
  readonly attemptNumber?: number;
  readonly createdAt?: string;
  readonly intentId: string;
  readonly note?: string;
  readonly operation: string;
  readonly payloadHash?: string;
  readonly stage: string;
  readonly target?: string;
  readonly workPackageId?: string;
  readonly worktreePath?: string;
}

function getPipelineSteps(
  orchestration: OrchestrationSummaryViewV1,
): readonly { readonly id: string; readonly label: string }[] {
  const domain = orchestration.domain;
  const workerLabel =
    domain === "research"
      ? "Researcher"
      : domain === "documents"
        ? "Document Specialist"
        : "Builder / Specialist";
  const deliverLabel =
    domain === "research" ||
    domain === "documents" ||
    (domain === "general" && !orchestration.worktreeBranch)
      ? "Deliver"
      : "Merge";
  return [
    { id: "architect", label: "Planner" },
    { id: "local_worker", label: workerLabel },
    { id: "verifier", label: "Independent Checker" },
    { id: "merge", label: deliverLabel },
  ];
}

function formatOperationLabel(stageOrOp: string): string {
  const normalized = stageOrOp.trim().toLowerCase();
  switch (normalized) {
    case "merge":
    case "merging":
      return "Merge worktree branch";
    case "external_write":
      return "External write action";
    case "cloud_escalation":
    case "escalating":
      return "Cloud escalation";
    case "local_repair":
    case "repairing":
      return "Local repair attempt";
    case "local_worker":
    case "implementing":
      return "Local worker implementation";
    case "architect":
    case "architecting":
      return "Architect plan";
    default:
      return stageOrOp
        .replace(/[_-]+/gu, " ")
        .replace(/^\w/u, (ch) => ch.toUpperCase());
  }
}

function parseReconciliationItems(
  raw: unknown,
  orchestration: OrchestrationSummaryViewV1,
): readonly PendingReconciliationItem[] {
  if (!Array.isArray(raw)) return [];
  const parsed: PendingReconciliationItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const status =
      typeof rec.status === "string" ? rec.status.trim().toLowerCase() : "";
    if (status && status !== "needs_reconciliation" && status !== "pending") {
      continue;
    }
    const intentId =
      typeof rec.intentId === "string" && rec.intentId.trim()
        ? rec.intentId.trim()
        : typeof rec.id === "string" && rec.id.trim()
          ? rec.id.trim()
          : "";
    if (!intentId) continue;
    const workPackageId =
      typeof rec.workPackageId === "string" && rec.workPackageId.trim()
        ? rec.workPackageId.trim()
        : undefined;
    const rawStage =
      typeof rec.stage === "string" && rec.stage.trim()
        ? rec.stage.trim()
        : typeof rec.operation === "string" && rec.operation.trim()
          ? rec.operation.trim()
          : orchestration.currentStage || "merge";
    const operation =
      typeof rec.operation === "string" && rec.operation.trim()
        ? rec.operation.trim()
        : formatOperationLabel(rawStage);
    const target =
      (typeof rec.targetBranch === "string" && rec.targetBranch.trim()) ||
      (typeof rec.worktreeBranch === "string" && rec.worktreeBranch.trim()) ||
      (typeof rec.branch === "string" && rec.branch.trim()) ||
      (typeof rec.target === "string" && rec.target.trim()) ||
      orchestration.worktreeBranch ||
      orchestration.baseBranch ||
      undefined;
    const worktreePath =
      typeof rec.worktreePath === "string" && rec.worktreePath.trim()
        ? rec.worktreePath.trim()
        : undefined;
    const note =
      (typeof rec.note === "string" && rec.note.trim()) ||
      (typeof rec.evidence === "string" && rec.evidence.trim()) ||
      undefined;
    const payloadHash =
      typeof rec.payloadHash === "string" && rec.payloadHash.trim()
        ? rec.payloadHash.trim()
        : undefined;
    const attemptNumber =
      typeof rec.attemptNumber === "number" &&
      Number.isFinite(rec.attemptNumber)
        ? rec.attemptNumber
        : undefined;
    const createdAt =
      typeof rec.createdAt === "string" && rec.createdAt.trim()
        ? rec.createdAt.trim()
        : typeof rec.updatedAt === "string" && rec.updatedAt.trim()
          ? rec.updatedAt.trim()
          : undefined;
    parsed.push({
      intentId,
      stage: rawStage,
      operation,
      ...(workPackageId ? { workPackageId } : {}),
      ...(target ? { target } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...(note ? { note } : {}),
      ...(payloadHash ? { payloadHash } : {}),
      ...(attemptNumber !== undefined ? { attemptNumber } : {}),
      ...(createdAt ? { createdAt } : {}),
    });
  }
  const matching = parsed.filter(
    (item) =>
      !item.workPackageId || item.workPackageId === orchestration.workPackageId,
  );
  return matching.length > 0 ? matching : parsed;
}

function buildFallbackReconciliationItem(
  orchestration: OrchestrationSummaryViewV1,
): PendingReconciliationItem {
  const stage =
    orchestration.currentStage &&
    orchestration.currentStage !== "needs_reconciliation"
      ? orchestration.currentStage
      : "merge";
  const target =
    orchestration.worktreeBranch && orchestration.baseBranch
      ? `${orchestration.worktreeBranch} -> ${orchestration.baseBranch}`
      : (orchestration.worktreeBranch ?? orchestration.baseBranch);
  return {
    intentId: orchestration.workPackageId,
    stage,
    operation: formatOperationLabel(stage),
    workPackageId: orchestration.workPackageId,
    ...(target ? { target } : {}),
    note:
      orchestration.verificationSummary ??
      orchestration.escalationReason ??
      "Interrupted before completion. Check your repository branch history to confirm whether the change landed.",
  };
}

export function orchestrationStatusMeta(status: OrchestrationStageViewV1): {
  readonly cardVariant:
    "active" | "completed" | "danger" | "neutral" | "warning";
  readonly label: string;
  readonly pillClass: string;
} {
  switch (status) {
    case "architecting":
      return {
        label: "Architecting",
        pillClass: "pill pill--accent",
        cardVariant: "active",
      };
    case "preparing_worktree":
    case "implementing":
      return {
        label: "Working locally",
        pillClass: "pill pill--accent",
        cardVariant: "active",
      };
    case "verifying":
      return {
        label: "Verifying",
        pillClass: "pill pill--accent",
        cardVariant: "active",
      };
    case "repairing":
      return {
        label: "Repairing",
        pillClass: "pill pill--warning",
        cardVariant: "warning",
      };
    case "escalating":
      return {
        label: "Cloud escalation",
        pillClass: "pill pill--warning",
        cardVariant: "warning",
      };
    case "awaiting_merge_approval":
      return {
        label: "Awaiting merge approval",
        pillClass: "pill pill--warning",
        cardVariant: "warning",
      };
    case "merging":
      return {
        label: "Merging",
        pillClass: "pill pill--accent",
        cardVariant: "active",
      };
    case "completed":
      return {
        label: "Merged & verified",
        pillClass: "pill pill--success",
        cardVariant: "completed",
      };
    case "needs_verification":
      return {
        label: "Not checked yet",
        pillClass: "pill pill--warning",
        cardVariant: "warning",
      };
    case "needs_reconciliation":
      return {
        label: "Needs reconciliation",
        pillClass: "pill pill--warning",
        cardVariant: "warning",
      };
    case "paused":
      return {
        label: "Paused",
        pillClass: "pill pill--warning",
        cardVariant: "warning",
      };
    case "failed":
      return {
        label: "Failed",
        pillClass: "pill pill--danger",
        cardVariant: "danger",
      };
    case "cancelled":
      return {
        label: "Cancelled",
        pillClass: "pill",
        cardVariant: "neutral",
      };
  }
}

function inferStoppedStageIndex(
  orchestration: OrchestrationSummaryViewV1,
): number {
  const stage = orchestration.currentStage.toLowerCase();
  if (
    /merge|reconcil/u.test(stage) ||
    orchestration.verificationPassed === true
  ) {
    return 3;
  }
  if (
    /verif/u.test(stage) ||
    (orchestration.checks && orchestration.checks.length > 0)
  ) {
    return 2;
  }
  if (
    /worktree|implement|repair|escalat|local/u.test(stage) ||
    Boolean(orchestration.worktreeBranch) ||
    orchestration.localAttempts > 0
  ) {
    return 1;
  }
  return 0;
}

function computeRailStates(
  orchestration: OrchestrationSummaryViewV1,
  options?: {
    readonly prerequisiteBlocked?: boolean;
    readonly reconciliationCleared?: boolean;
    readonly resolvedOutcome?: "committed" | "failed" | null;
  },
): readonly [RailStepState, RailStepState, RailStepState, RailStepState] {
  if (options?.prerequisiteBlocked) {
    return ["pending", "pending", "pending", "pending"];
  }
  if (
    options?.reconciliationCleared &&
    orchestration.status === "needs_reconciliation"
  ) {
    return options.resolvedOutcome === "committed"
      ? ["done", "done", "done", "done"]
      : ["done", "done", "done", "pending"];
  }
  switch (orchestration.status) {
    case "architecting":
      return ["active", "pending", "pending", "pending"];
    case "preparing_worktree":
    case "implementing":
      return ["done", "active", "pending", "pending"];
    case "verifying":
      return ["done", "done", "active", "pending"];
    case "repairing":
      return ["done", "active", "warning", "pending"];
    case "escalating":
      return ["done", "warning", "pending", "pending"];
    case "awaiting_merge_approval":
      return ["done", "done", "done", "warning"];
    case "merging":
      return ["done", "done", "done", "active"];
    case "completed":
      return ["done", "done", "done", "done"];
    case "needs_verification":
      return ["done", "done", "warning", "pending"];
    case "needs_reconciliation":
      return ["done", "done", "done", "warning"];
    case "paused": {
      const idx = inferStoppedStageIndex(orchestration);
      return [0, 1, 2, 3].map((i) =>
        i < idx ? "done" : i === idx ? "warning" : "pending",
      ) as [RailStepState, RailStepState, RailStepState, RailStepState];
    }
    case "failed": {
      const idx = inferStoppedStageIndex(orchestration);
      return [0, 1, 2, 3].map((i) =>
        i < idx ? "done" : i === idx ? "failed" : "pending",
      ) as [RailStepState, RailStepState, RailStepState, RailStepState];
    }
    case "cancelled": {
      const idx = inferStoppedStageIndex(orchestration);
      return [0, 1, 2, 3].map((i) => (i < idx ? "done" : "pending")) as [
        RailStepState,
        RailStepState,
        RailStepState,
        RailStepState,
      ];
    }
  }
}

function formatBudgetCurrency(
  amount: number,
  currencyDisplay?: ResolvedCurrencyCode,
): string {
  const safe = Number.isFinite(amount) ? Math.max(0, amount) : 0;
  const symbol = currencySymbolFor(
    resolveActiveDisplayCurrency(currencyDisplay),
  );
  return `${symbol}${safe.toFixed(2)}`;
}

function formatElapsedDuration(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalMinutes = Math.floor(safe / 60_000);
  if (totalMinutes < 1) {
    return `${Math.floor(safe / 1000)}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${totalMinutes}m`;
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

function normalizeGoalStepStatus(status: string): NormalizedGoalStepStatus {
  const normalized = status.trim().toLowerCase();
  if (
    normalized === "completed" ||
    normalized === "done" ||
    normalized === "passed"
  ) {
    return "completed";
  }
  if (
    normalized === "running" ||
    normalized === "active" ||
    normalized === "in_progress"
  ) {
    return "running";
  }
  if (normalized === "paused") return "paused";
  if (normalized === "failed" || normalized === "error") return "failed";
  if (normalized === "cancelled" || normalized === "skipped") {
    return "cancelled";
  }
  return "pending";
}

function goalStepStatusMeta(status: NormalizedGoalStepStatus): {
  readonly label: string;
  readonly pillClass: string;
} {
  switch (status) {
    case "completed":
      return { label: "Completed", pillClass: "pill pill--success" };
    case "running":
      return { label: "Running", pillClass: "pill pill--accent" };
    case "paused":
      return { label: "Paused", pillClass: "pill pill--warning" };
    case "failed":
      return { label: "Failed", pillClass: "pill pill--danger" };
    case "cancelled":
      return { label: "Stopped", pillClass: "pill" };
    case "pending":
      return { label: "Pending", pillClass: "pill" };
  }
}

function stepHealthMeta(health: "degraded" | "healthy" | "stalled"): {
  readonly label: string;
  readonly pillClass: string;
} {
  switch (health) {
    case "healthy":
      return {
        label: "Healthy",
        pillClass: "orchestration-card__pill orchestration-card__pill--success",
      };
    case "degraded":
      return {
        label: "Slow",
        pillClass: "orchestration-card__pill orchestration-card__pill--warning",
      };
    case "stalled":
      return {
        label: "Stalled",
        pillClass: "pill pill--danger",
      };
  }
}

function formatWorkerRoleLabel(
  role: string,
  domain?: OrchestrationSummaryViewV1["domain"],
): string {
  switch (role.trim().toLowerCase()) {
    case "architect":
    case "planner":
      return "Planner";
    case "research":
      return "Researcher";
    case "repair":
    case "local_repair":
      return "Fixer";
    case "verifier":
    case "reviewer":
      return "Independent Checker";
    case "specialist":
      return "Specialist";
    case "local_worker":
    case "implementation":
      return domain === "research"
        ? "Researcher"
        : domain === "documents"
          ? "Document Specialist"
          : "Builder / Specialist";
    default:
      return role
        .replace(/[_-]+/gu, " ")
        .replace(/^\w/u, (ch) => ch.toUpperCase());
  }
}

function computeGoalStepLabel(
  steps: readonly OrchestrationGoalStepViewV1[],
  completedStepsProp: number | undefined,
  totalStepsProp: number | undefined,
  effectiveStatus: OrchestrationStageViewV1,
): string | null {
  const total = totalStepsProp ?? steps.length;
  if (total <= 0) return null;
  const completedCount =
    completedStepsProp ??
    steps.filter((s) => normalizeGoalStepStatus(s.status) === "completed")
      .length;
  const runningCount = steps.filter(
    (s) => normalizeGoalStepStatus(s.status) === "running",
  ).length;
  if (runningCount > 1) {
    return `${runningCount} running · ${completedCount}/${total} done`;
  }
  const runningIdx = steps.findIndex(
    (s) => normalizeGoalStepStatus(s.status) === "running",
  );
  if (runningIdx >= 0) {
    return `Step ${Math.min(total, runningIdx + 1)} of ${total}`;
  }
  const attentionIdx = steps.findIndex((s) => {
    const st = normalizeGoalStepStatus(s.status);
    return st === "paused" || st === "failed";
  });
  if (attentionIdx >= 0) {
    return `Step ${Math.min(total, attentionIdx + 1)} of ${total}`;
  }
  if (effectiveStatus === "completed" || completedCount >= total) {
    return `Step ${total} of ${total}`;
  }
  return `Step ${Math.min(total, completedCount + 1)} of ${total}`;
}

function mapGoalControlStatus(
  rawStatus: string | undefined,
): OrchestrationStageViewV1 | undefined {
  switch (rawStatus) {
    case "planning":
      return "architecting";
    case "running":
      return "implementing";
    case "stalled":
    case "budget_reached":
      return "needs_verification";
    case "paused":
    case "cancelled":
    case "completed":
    case "failed":
    case "awaiting_merge_approval":
    case "needs_verification":
    case "implementing":
    case "architecting":
    case "verifying":
    case "repairing":
      return rawStatus;
    default:
      return undefined;
  }
}

function parseGoalControlSteps(
  rawSteps: unknown,
): readonly OrchestrationGoalStepViewV1[] | undefined {
  if (!Array.isArray(rawSteps)) return undefined;
  const parsed: OrchestrationGoalStepViewV1[] = [];
  for (const item of rawSteps) {
    if (!item || typeof item !== "object") continue;
    const step = item as Record<string, unknown>;
    const id = typeof step.id === "string" ? step.id.trim() : "";
    const title = typeof step.title === "string" ? step.title.trim() : "";
    const status = typeof step.status === "string" ? step.status.trim() : "";
    if (!id || !title || !status) continue;
    const route =
      step.route && typeof step.route === "object"
        ? (step.route as Record<string, unknown>)
        : undefined;
    const providerId =
      typeof step.providerId === "string" && step.providerId.trim()
        ? step.providerId.trim()
        : typeof route?.providerId === "string" && route.providerId.trim()
          ? route.providerId.trim()
          : undefined;
    const modelId =
      typeof step.modelId === "string" && step.modelId.trim()
        ? step.modelId.trim()
        : typeof route?.modelId === "string" && route.modelId.trim()
          ? route.modelId.trim()
          : undefined;
    const workerRole =
      typeof step.workerRole === "string" && step.workerRole.trim()
        ? step.workerRole.trim()
        : undefined;
    const engine =
      typeof step.engine === "string" && step.engine.trim()
        ? step.engine.trim()
        : undefined;
    const lastHeartbeatAt =
      typeof step.lastHeartbeatAt === "string" && step.lastHeartbeatAt.trim()
        ? step.lastHeartbeatAt.trim()
        : undefined;
    const dependencies = Array.isArray(step.dependencies)
      ? step.dependencies
          .filter((dep): dep is string => typeof dep === "string")
          .map((dep) => dep.trim())
          .filter(Boolean)
      : undefined;
    const health =
      step.health === "healthy" ||
      step.health === "degraded" ||
      step.health === "stalled"
        ? step.health
        : undefined;
    const progressNote =
      typeof step.progressNote === "string" && step.progressNote.trim()
        ? step.progressNote.trim()
        : undefined;
    const pausedReason =
      typeof step.pausedReason === "string" && step.pausedReason.trim()
        ? step.pausedReason.trim()
        : undefined;
    const escalations =
      typeof step.escalations === "number" &&
      Number.isFinite(step.escalations) &&
      step.escalations > 0
        ? Math.floor(step.escalations)
        : undefined;
    const handoffNotesCount =
      typeof step.handoffNotesCount === "number" &&
      Number.isFinite(step.handoffNotesCount) &&
      step.handoffNotesCount > 0
        ? Math.floor(step.handoffNotesCount)
        : Array.isArray(step.handoffNotes) && step.handoffNotes.length > 0
          ? step.handoffNotes.length
          : undefined;
    parsed.push({
      id,
      title,
      status,
      ...(providerId ? { providerId } : {}),
      ...(modelId ? { modelId } : {}),
      ...(workerRole ? { workerRole } : {}),
      ...(engine ? { engine } : {}),
      ...(lastHeartbeatAt ? { lastHeartbeatAt } : {}),
      ...(dependencies && dependencies.length > 0 ? { dependencies } : {}),
      ...(health ? { health } : {}),
      ...(progressNote ? { progressNote } : {}),
      ...(pausedReason ? { pausedReason } : {}),
      ...(escalations !== undefined ? { escalations } : {}),
      ...(handoffNotesCount !== undefined ? { handoffNotesCount } : {}),
    });
  }
  return parsed.length > 0 ? parsed : undefined;
}

function parseGoalControlResponse(
  raw: unknown,
  fallback: GoalControlOverride,
): GoalControlOverride {
  if (!raw || typeof raw !== "object") return fallback;
  const rec = raw as Record<string, unknown>;
  const rawStatus =
    typeof rec.status === "string" ? rec.status.trim() : undefined;
  const validStatus = mapGoalControlStatus(rawStatus) ?? fallback.status;
  const derivedCanPause =
    validStatus === "architecting" ||
    validStatus === "implementing" ||
    validStatus === "verifying" ||
    validStatus === "repairing";
  const derivedCanResume =
    validStatus === "paused" ||
    validStatus === "needs_verification" ||
    validStatus === "failed";
  const clearsPausedReason =
    validStatus === "cancelled" ||
    validStatus === "completed" ||
    validStatus === "awaiting_merge_approval" ||
    derivedCanPause;
  const hasPausedReason = typeof rec.pausedReason === "string";
  const parsedSteps = parseGoalControlSteps(rec.goalSteps ?? rec.steps);
  return {
    ...(validStatus ? { status: validStatus } : {}),
    ...(typeof rec.canPause === "boolean"
      ? { canPause: rec.canPause }
      : validStatus !== undefined
        ? { canPause: derivedCanPause }
        : fallback.canPause !== undefined
          ? { canPause: fallback.canPause }
          : {}),
    ...(typeof rec.canResume === "boolean"
      ? { canResume: rec.canResume }
      : validStatus !== undefined
        ? { canResume: derivedCanResume }
        : fallback.canResume !== undefined
          ? { canResume: fallback.canResume }
          : {}),
    ...(parsedSteps ? { goalSteps: parsedSteps } : {}),
    ...(clearsPausedReason
      ? { hasPausedReasonOverride: true, pausedReason: undefined }
      : hasPausedReason
        ? {
            hasPausedReasonOverride: true,
            pausedReason: (rec.pausedReason as string).trim() || undefined,
          }
        : fallback.hasPausedReasonOverride
          ? {
              hasPausedReasonOverride: true,
              pausedReason: fallback.pausedReason,
            }
          : {}),
  };
}

function isFailureDetailsAutoExpanded(status: string): boolean {
  return (
    status === "needs_verification" ||
    status === "failed" ||
    status === "stalled"
  );
}

export function OrchestrationCard({
  orchestration,
  currencyDisplay = "USD",
  onChooseCodingFolder,
  onOpenMissionControl,
  onStopActiveRun,
  onOpenWorktreeDiff,
  onReconciliationResolved,
}: OrchestrationCardProps) {
  const prerequisiteBlocked = isOrchestrationPrerequisiteBlocked(orchestration);
  const initiallyPendingReconciliation =
    !prerequisiteBlocked &&
    (orchestration.status === "needs_reconciliation" ||
      (orchestration.reconciliationPendingCount ?? 0) > 0);

  const [reviewOpen, setReviewOpen] = useState(false);
  const [worktreeReview, setWorktreeReview] = useState<{
    readonly text: string;
    readonly truncated: boolean;
  }>();
  const [worktreeLoading, setWorktreeLoading] = useState(false);
  const [worktreeError, setWorktreeError] = useState("");
  const [loadingReconciliations, setLoadingReconciliations] = useState(false);
  const [pendingItems, setPendingItems] = useState<
    readonly PendingReconciliationItem[] | null
  >(null);
  const [reconciliationCleared, setReconciliationCleared] = useState(false);
  const [resolvedOutcome, setResolvedOutcome] = useState<
    "committed" | "failed" | null
  >(null);
  const [resolvingIntentId, setResolvingIntentId] = useState<string | null>(
    null,
  );
  const [reconciliationError, setReconciliationError] = useState<string | null>(
    null,
  );
  const [goalControlOverride, setGoalControlOverride] =
    useState<GoalControlOverride | null>(null);
  const [goalActionPending, setGoalActionPending] = useState<
    "pause" | "resume" | "setup" | "stop" | "merge" | null
  >(null);
  const [stepActionPending, setStepActionPending] = useState<{
    readonly action: "cancel" | "pause" | "resume" | "retry";
    readonly stepId: string;
  } | null>(null);
  const goalActionSequence = useRef(0);
  const [goalControlError, setGoalControlError] = useState<string | null>(null);

  const loadReconciliations = useCallback(
    async (options?: { readonly clearWhenEmpty?: boolean }) => {
      const api = window.teyrin?.orchestrate;
      if (!api?.listReconciliations) {
        setPendingItems([buildFallbackReconciliationItem(orchestration)]);
        return;
      }
      setLoadingReconciliations(true);
      setReconciliationError(null);
      try {
        const raw = await api.listReconciliations();
        const items = parseReconciliationItems(raw, orchestration);
        setPendingItems(items);
        if (items.length === 0 && options?.clearWhenEmpty) {
          setReconciliationCleared(true);
          setReviewOpen(false);
        }
      } catch (error) {
        setPendingItems([buildFallbackReconciliationItem(orchestration)]);
        setReconciliationError(
          errorMessage(
            error,
            "Could not load pending reconciliation details from the background store.",
          ),
        );
      } finally {
        setLoadingReconciliations(false);
      }
    },
    [orchestration],
  );

  const latestOrchestrationRef = useRef(orchestration);
  latestOrchestrationRef.current = orchestration;

  useEffect(() => {
    setReconciliationCleared(false);
    setResolvedOutcome(null);
    setReviewOpen(false);
    setPendingItems(null);
    setReconciliationError(null);
  }, [orchestration.workPackageId]);

  useEffect(() => {
    setGoalControlOverride(null);
    setGoalControlError(null);
  }, [
    orchestration.workPackageId,
    orchestration.goalRunId,
    orchestration.status,
    orchestration.canPause,
    orchestration.canResume,
    orchestration.pausedReason,
    orchestration.goalSteps,
  ]);

  useEffect(() => {
    if (!initiallyPendingReconciliation) return;
    const api = window.teyrin?.orchestrate;
    if (!api?.listReconciliations) return;
    let active = true;
    void api
      .listReconciliations()
      .then((raw) => {
        if (!active) return;
        const items = parseReconciliationItems(
          raw,
          latestOrchestrationRef.current,
        );
        setPendingItems(items);
        if (items.length === 0) {
          setReconciliationCleared(true);
          setReviewOpen(false);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [initiallyPendingReconciliation, orchestration.workPackageId]);

  async function handleToggleReview() {
    const nextOpen = !reviewOpen;
    setReviewOpen(nextOpen);
    if (nextOpen) {
      await loadReconciliations({ clearWhenEmpty: false });
    }
  }

  async function handleResolve(
    item: PendingReconciliationItem,
    resolution: "committed" | "failed",
  ) {
    setResolvingIntentId(item.intentId);
    setReconciliationError(null);
    const note =
      resolution === "committed"
        ? "Owner confirmed change already landed"
        : "Owner marked interrupted action as not applied";
    try {
      const api = window.teyrin?.orchestrate;
      if (api?.resolveReconciliation) {
        await api.resolveReconciliation({
          intentId: item.intentId,
          note,
          resolution,
        });
      }
      if (api?.listReconciliations) {
        const refreshedRaw = await api.listReconciliations();
        const remaining = parseReconciliationItems(refreshedRaw, orchestration);
        setPendingItems(remaining);
        if (remaining.length === 0) {
          setReconciliationCleared(true);
          setResolvedOutcome(resolution);
          setReviewOpen(false);
          onReconciliationResolved?.(orchestration.workPackageId, resolution);
        }
      } else {
        setPendingItems([]);
        setReconciliationCleared(true);
        setResolvedOutcome(resolution);
        setReviewOpen(false);
        onReconciliationResolved?.(orchestration.workPackageId, resolution);
      }
    } catch (error) {
      setReconciliationError(
        errorMessage(error, "Could not record reconciliation outcome."),
      );
    } finally {
      setResolvingIntentId(null);
    }
  }

  const showReconciliationWarning =
    initiallyPendingReconciliation && !reconciliationCleared;

  const isPrivateChatPrerequisite =
    orchestration.prerequisiteMissing === "private_chat";

  const effectiveStatus: OrchestrationStageViewV1 =
    goalControlOverride?.status ?? orchestration.status;
  const shouldAutoExpandDetails =
    isFailureDetailsAutoExpanded(effectiveStatus) ||
    isFailureDetailsAutoExpanded(orchestration.status);
  const [detailsOpen, setDetailsOpen] = useState(shouldAutoExpandDetails);
  const prevAutoExpandRef = useRef(shouldAutoExpandDetails);
  const prevWorkPackageForDetailsRef = useRef(orchestration.workPackageId);

  useEffect(() => {
    if (prevWorkPackageForDetailsRef.current !== orchestration.workPackageId) {
      prevWorkPackageForDetailsRef.current = orchestration.workPackageId;
      prevAutoExpandRef.current = shouldAutoExpandDetails;
      setDetailsOpen(shouldAutoExpandDetails);
      return;
    }
    if (shouldAutoExpandDetails && !prevAutoExpandRef.current) {
      setDetailsOpen(true);
    }
    prevAutoExpandRef.current = shouldAutoExpandDetails;
  }, [orchestration.workPackageId, shouldAutoExpandDetails]);
  const effectiveCanPause =
    goalControlOverride?.canPause ?? orchestration.canPause;
  const effectiveCanResume =
    goalControlOverride?.canResume ?? orchestration.canResume;
  const rawPausedReason = goalControlOverride?.hasPausedReasonOverride
    ? goalControlOverride.pausedReason
    : orchestration.pausedReason;
  const formattedPausedReason = rawPausedReason
    ? formatOrchestrationPlainEnglishText(rawPausedReason)
    : undefined;
  const formattedVerificationSummary = orchestration.verificationSummary
    ? formatOrchestrationPlainEnglishText(orchestration.verificationSummary)
    : undefined;
  const formattedEscalationReason = orchestration.escalationReason
    ? formatOrchestrationPlainEnglishText(orchestration.escalationReason)
    : undefined;
  const rawTimeoutText =
    (/maxWallClockMs/iu.test(orchestration.verificationSummary ?? "")
      ? formattedVerificationSummary
      : undefined) ??
    (/maxWallClockMs/iu.test(orchestration.escalationReason ?? "")
      ? formattedEscalationReason
      : undefined);

  const isPausedGoalState =
    effectiveStatus === "paused" ||
    effectiveCanResume === true ||
    (Boolean(formattedPausedReason) &&
      effectiveStatus !== "completed" &&
      effectiveStatus !== "cancelled");
  const isTerminalGoalState =
    effectiveStatus === "completed" ||
    effectiveStatus === "cancelled" ||
    (effectiveStatus === "failed" && !effectiveCanResume);
  const isCompletedReceipt =
    !prerequisiteBlocked &&
    !showReconciliationWarning &&
    resolvedOutcome === null &&
    effectiveStatus === "completed";
  const [cardExpanded, setCardExpanded] = useState(!isCompletedReceipt);
  const prevCompletedReceiptRef = useRef(isCompletedReceipt);
  const prevWorkPackageForCollapseRef = useRef(orchestration.workPackageId);

  useEffect(() => {
    if (prevWorkPackageForCollapseRef.current !== orchestration.workPackageId) {
      prevWorkPackageForCollapseRef.current = orchestration.workPackageId;
      prevCompletedReceiptRef.current = isCompletedReceipt;
      setCardExpanded(!isCompletedReceipt);
      return;
    }
    if (isCompletedReceipt !== prevCompletedReceiptRef.current) {
      prevCompletedReceiptRef.current = isCompletedReceipt;
      setCardExpanded(!isCompletedReceipt);
    }
  }, [isCompletedReceipt, orchestration.workPackageId]);

  const statusMeta = prerequisiteBlocked
    ? {
        label: isPrivateChatPrerequisite
          ? "Regular chat required"
          : "Repository required",
        pillClass: "pill pill--warning",
        cardVariant: "warning" as const,
      }
    : reconciliationCleared && orchestration.status === "needs_reconciliation"
      ? resolvedOutcome === "failed"
        ? {
            label: "Not applied",
            pillClass: "pill",
            cardVariant: "neutral" as const,
          }
        : {
            // Only the owner's own answer is known here; nothing was re-checked.
            label:
              resolvedOutcome === "committed"
                ? "Marked as merged"
                : "Already answered",
            pillClass: "pill",
            cardVariant: "neutral" as const,
          }
      : isPausedGoalState && effectiveStatus !== "failed"
        ? orchestrationStatusMeta("paused")
        : orchestrationStatusMeta(effectiveStatus);

  const effectiveOrchestration =
    effectiveStatus === orchestration.status
      ? orchestration
      : { ...orchestration, status: effectiveStatus };

  const railStates = computeRailStates(effectiveOrchestration, {
    prerequisiteBlocked,
    reconciliationCleared,
    resolvedOutcome,
  });
  const checks = orchestration.checks ?? [];
  const readWorktree = window.teyrin?.orchestrate?.review;
  const worktreeReviewAvailable = Boolean(
    readWorktree &&
    orchestration.worktreeBranch &&
    (orchestration.status === "awaiting_merge_approval" ||
      orchestration.status === "needs_verification" ||
      orchestration.status === "completed"),
  );

  async function loadWorktreeReview() {
    if (!readWorktree || worktreeLoading) return;
    setWorktreeLoading(true);
    setWorktreeError("");
    try {
      const review = await readWorktree({
        workPackageId: orchestration.workPackageId,
        ...(orchestration.goalRunId
          ? { goalRunId: orchestration.goalRunId }
          : {}),
      });
      setWorktreeReview(review);
      onOpenWorktreeDiff?.(review);
    } catch (failure) {
      setWorktreeReview(undefined);
      setWorktreeError(
        errorMessage(failure, "Could not read the worktree diff."),
      );
    } finally {
      setWorktreeLoading(false);
    }
  }
  const passedChecks = checks.filter((c) => c.passed).length;
  const hasDetails =
    checks.length > 0 ||
    (!prerequisiteBlocked && Boolean(formattedVerificationSummary)) ||
    Boolean(formattedEscalationReason) ||
    Boolean(orchestration.mergeCommitSha);

  const displayedRepairs = Math.max(
    0,
    orchestration.repairAttempts ??
      Math.max(0, orchestration.localAttempts - 1),
  );
  const goalSteps =
    goalControlOverride?.goalSteps ?? orchestration.goalSteps ?? [];
  const agentsByStepId = new Map(
    (orchestration.agents ?? []).map((agent) => [agent.id, agent]),
  );
  const runningStepCount =
    orchestration.activeConcurrency ??
    goalSteps.filter(
      (step) => normalizeGoalStepStatus(step.status) === "running",
    ).length;
  const showConcurrencyPill =
    !isTerminalGoalState &&
    (orchestration.parallelMode === true ||
      runningStepCount > 1 ||
      (orchestration.maxConcurrency ?? 0) > 1);
  const showIntegrationPill =
    orchestration.integrationStage === "integrating" ||
    orchestration.integrationStage === "verifying";
  const showApproveMergeBtn = Boolean(
    orchestration.goalRunId &&
    effectiveStatus === "awaiting_merge_approval" &&
    window.teyrin?.orchestrate?.mergeVerifiedGoal,
  );
  const isGoalRun = Boolean(
    orchestration.runUntilComplete || goalSteps.length > 0,
  );
  const stepCounterLabel = isGoalRun
    ? computeGoalStepLabel(
        goalSteps,
        orchestration.completedSteps,
        orchestration.totalSteps,
        effectiveStatus,
      )
    : null;
  const effectiveGoalRunId =
    orchestration.goalRunId ?? orchestration.workPackageId;
  const showGoalControls =
    !prerequisiteBlocked &&
    !isTerminalGoalState &&
    (isGoalRun ||
      Boolean(window.teyrin?.orchestrate?.pauseGoalRun) ||
      Boolean(window.teyrin?.orchestrate?.stopGoalRun) ||
      Boolean(onStopActiveRun));
  const showPauseBtn =
    showGoalControls &&
    !isPausedGoalState &&
    (effectiveCanPause ?? true) &&
    (isGoalRun || Boolean(window.teyrin?.orchestrate?.pauseGoalRun));
  const showResumeBtn = showGoalControls && isPausedGoalState;
  const canPrepareDependencies =
    showResumeBtn &&
    /mac/iu.test(navigator.platform) &&
    /Project dependencies are missing in the worktree/u.test(
      rawPausedReason ?? "",
    ) &&
    Boolean(window.teyrin?.orchestrate?.prepareGoalDependencies);
  const showStopBtn =
    showGoalControls &&
    (isGoalRun ||
      Boolean(window.teyrin?.orchestrate?.stopGoalRun) ||
      Boolean(onStopActiveRun));

  async function handleGoalAction(
    action: "pause" | "resume" | "setup" | "stop" | "merge",
  ) {
    const api = window.teyrin?.orchestrate;
    const sequence = ++goalActionSequence.current;
    const hasNewerGoalState = () =>
      sequence !== goalActionSequence.current ||
      latestOrchestrationRef.current !== orchestration;
    setGoalActionPending(action);
    setGoalControlError(null);
    try {
      if (action === "merge") {
        if (!api?.mergeVerifiedGoal) return;
        const res = await api.mergeVerifiedGoal(effectiveGoalRunId);
        if (hasNewerGoalState()) return;
        setGoalControlOverride(parseGoalControlResponse(res, {}));
      } else if (action === "pause") {
        const res = api?.pauseGoalRun
          ? await api.pauseGoalRun(effectiveGoalRunId)
          : undefined;
        if (hasNewerGoalState()) return;
        setGoalControlOverride(
          parseGoalControlResponse(res, {
            status: "paused",
            canPause: false,
            canResume: true,
            hasPausedReasonOverride: true,
            pausedReason: formattedPausedReason ?? "Paused by owner",
          }),
        );
      } else if (action === "resume" || action === "setup") {
        const res =
          action === "setup"
            ? await api?.prepareGoalDependencies?.(effectiveGoalRunId)
            : await api?.resumeGoalRun?.(effectiveGoalRunId);
        if (hasNewerGoalState()) return;
        setGoalControlOverride(
          parseGoalControlResponse(res, {
            status: "implementing",
            canPause: true,
            canResume: false,
            hasPausedReasonOverride: true,
            pausedReason: undefined,
          }),
        );
      } else {
        const res = api?.stopGoalRun
          ? await api.stopGoalRun(effectiveGoalRunId)
          : undefined;
        onStopActiveRun?.();
        if (hasNewerGoalState()) return;
        setGoalControlOverride(
          parseGoalControlResponse(res, {
            status: "cancelled",
            canPause: false,
            canResume: false,
            hasPausedReasonOverride: true,
            pausedReason: undefined,
          }),
        );
      }
    } catch (error) {
      if (sequence !== goalActionSequence.current) return;
      setGoalControlError(
        errorMessage(error, `Could not ${action} this goal run.`),
      );
    } finally {
      if (sequence === goalActionSequence.current) setGoalActionPending(null);
    }
  }

  const showPerStepControls =
    orchestration.parallelMode === true &&
    Boolean(orchestration.goalRunId) &&
    !prerequisiteBlocked &&
    !isTerminalGoalState &&
    effectiveStatus !== "awaiting_merge_approval" &&
    effectiveStatus !== "merging";

  async function handleStepAction(
    stepId: string,
    action: "cancel" | "pause" | "resume" | "retry",
  ) {
    const api = window.teyrin?.orchestrate;
    const goalRunId = orchestration.goalRunId;
    if (!api || !goalRunId) return;
    const sequence = ++goalActionSequence.current;
    const hasNewerGoalState = () =>
      sequence !== goalActionSequence.current ||
      latestOrchestrationRef.current !== orchestration;
    setStepActionPending({ action, stepId });
    setGoalControlError(null);
    try {
      let res: unknown;
      if (action === "pause" && api.pauseParallelStep) {
        res = await api.pauseParallelStep({ goalRunId, stepId });
      } else if (action === "resume" && api.resumeParallelStep) {
        res = await api.resumeParallelStep({ goalRunId, stepId });
      } else if (action === "retry" && api.retryParallelStep) {
        res = await api.retryParallelStep({ goalRunId, stepId });
      } else if (action === "cancel" && api.cancelParallelStep) {
        res = await api.cancelParallelStep({ goalRunId, stepId });
      } else {
        return;
      }
      if (hasNewerGoalState()) return;
      setGoalControlOverride(parseGoalControlResponse(res, {}));
    } catch (error) {
      if (sequence !== goalActionSequence.current) return;
      setGoalControlError(
        errorMessage(error, `Could not ${action} step "${stepId}".`),
      );
    } finally {
      if (sequence === goalActionSequence.current) setStepActionPending(null);
    }
  }

  const pipelineSteps = getPipelineSteps(orchestration);
  const uncertainSpend =
    effectiveStatus === "failed" ||
    effectiveStatus === "cancelled" ||
    effectiveStatus === "needs_reconciliation" ||
    isPausedGoalState;
  const resourceText =
    orchestration.walletSummary?.trim() ||
    (orchestration.maxSpendUsd <= 0
      ? orchestration.spentUsd > 0
        ? `${formatBudgetCurrency(orchestration.spentUsd, currencyDisplay)} ${uncertainSpend ? "budgeted" : "spent"}`
        : "Local · Free"
      : `${formatBudgetCurrency(orchestration.spentUsd, currencyDisplay)} / ${formatBudgetCurrency(orchestration.maxSpendUsd, currencyDisplay)}`);

  const cardClass = [
    "orchestration-card",
    statusMeta.cardVariant !== "neutral"
      ? `orchestration-card--${statusMeta.cardVariant}`
      : "",
    !cardExpanded ? "orchestration-card--collapsed" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const detailsLabel =
    checks.length > 0
      ? `Verifier checks (${passedChecks}/${checks.length} passed)`
      : "Pipeline details";

  const displayedPendingCount =
    pendingItems && pendingItems.length > 0
      ? pendingItems.length
      : (orchestration.reconciliationPendingCount ?? 0);

  const itemsForReview: readonly PendingReconciliationItem[] =
    pendingItems && pendingItems.length > 0
      ? pendingItems
      : [buildFallbackReconciliationItem(orchestration)];

  const prerequisiteCopy =
    formattedVerificationSummary ??
    "Choose a Git repository folder in this chat. Teyrin will create an isolated worktree for the run.";

  return (
    <section
      aria-label="Orchestration pipeline status"
      className={cardClass}
      data-orchestration-status={
        prerequisiteBlocked
          ? "prerequisite"
          : reconciliationCleared &&
              orchestration.status === "needs_reconciliation"
            ? "reconciled"
            : isPausedGoalState && effectiveStatus !== "failed"
              ? "paused"
              : effectiveStatus
      }
      data-testid="orchestration-card"
    >
      <div className="orchestration-card__header">
        <button
          aria-expanded={cardExpanded}
          className="orchestration-card__collapse-btn"
          data-testid="orchestration-collapse-toggle"
          onClick={() => setCardExpanded((prev) => !prev)}
          type="button"
        >
          <Icon className="orchestration-card__icon" name="spark" />
          <span className="orchestration-card__title">Team plan</span>
          {isGoalRun && (
            <span
              className="orchestration-card__goal-badge"
              data-testid="orchestration-goal-mode-badge"
            >
              Run until complete
            </span>
          )}
          {orchestration.goal && (
            <span
              className="orchestration-card__goal"
              title={orchestration.goal}
            >
              · {orchestration.goal}
            </span>
          )}
          {!cardExpanded && orchestration.mergeCommitSha && (
            <span className="orchestration-card__pill orchestration-card__pill--mono orchestration-card__pill--success">
              Merged {orchestration.mergeCommitSha.slice(0, 7)}
            </span>
          )}
          {!cardExpanded && (
            <span className="orchestration-card__pill">{resourceText}</span>
          )}
          <Icon
            className={
              cardExpanded
                ? "orchestration-card__chevron orchestration-card__chevron--open"
                : "orchestration-card__chevron"
            }
            name="chevron"
          />
        </button>
        <div className="orchestration-card__header-actions">
          {onOpenMissionControl && (
            <button
              className="text-button orchestration-card__mc-btn"
              data-testid="orchestration-mission-control-btn"
              onClick={onOpenMissionControl}
              type="button"
            >
              Open in Automations
            </button>
          )}
          <span
            className={statusMeta.pillClass}
            data-testid="orchestration-status-badge"
          >
            {statusMeta.label}
          </span>
        </div>
      </div>

      {cardExpanded && (
        <>
          {prerequisiteBlocked && (
            <div
              className="orchestration-card__callout orchestration-card__prerequisite"
              data-testid="orchestration-prerequisite-callout"
              role="status"
            >
              <Icon
                className="orchestration-card__callout-icon"
                name="folder"
              />
              <div className="orchestration-card__callout-body">
                <span className="orchestration-card__callout-title">
                  {isPrivateChatPrerequisite
                    ? "Switch to a regular chat before running Orchestrate"
                    : "Choose a Git repository before running Orchestrate"}
                </span>
                <span>{prerequisiteCopy}</span>
                {!isPrivateChatPrerequisite && onChooseCodingFolder && (
                  <div className="orchestration-card__callout-actions">
                    <button
                      className="primary-button orchestration-card__action-btn"
                      data-testid="orchestration-choose-folder-btn"
                      onClick={onChooseCodingFolder}
                      type="button"
                    >
                      <Icon name="folder" />
                      <span>Choose repository folder</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          <ol
            aria-label="Orchestration stages"
            className="orchestration-rail"
            data-testid="orchestration-rail"
          >
            {pipelineSteps.map((step, index) => {
              const stepState = railStates[index]!;
              return (
                <li
                  aria-current={stepState === "active" ? "step" : undefined}
                  className={`orchestration-rail__step orchestration-rail__step--${stepState}`}
                  data-step-id={step.id}
                  data-step-state={stepState}
                  key={step.id}
                >
                  <span
                    aria-hidden="true"
                    className="orchestration-rail__bar"
                  />
                  <span className="orchestration-rail__label-row">
                    <span
                      aria-hidden="true"
                      className="orchestration-rail__dot"
                    />
                    <span className="orchestration-rail__label">
                      {step.label}
                    </span>
                  </span>
                </li>
              );
            })}
          </ol>

          <div className="orchestration-card__meta">
            {orchestration.worktreeBranch && (
              <span
                className="orchestration-card__pill orchestration-card__pill--mono"
                title={
                  orchestration.baseBranch
                    ? `Worktree branch ${orchestration.worktreeBranch} (base: ${orchestration.baseBranch})`
                    : `Worktree branch ${orchestration.worktreeBranch}`
                }
              >
                {orchestration.worktreeBranch}
              </span>
            )}
            {stepCounterLabel && (
              <span
                className="orchestration-card__pill orchestration-card__pill--accent"
                data-testid="orchestration-step-counter"
              >
                {stepCounterLabel}
              </span>
            )}
            {showConcurrencyPill && (
              <span
                className="orchestration-card__pill orchestration-card__pill--accent"
                data-testid="orchestration-concurrency-pill"
                title="Active parallel workers versus configured limit"
              >
                {runningStepCount > 0 && orchestration.maxConcurrency
                  ? `${runningStepCount}/${orchestration.maxConcurrency} workers active`
                  : runningStepCount > 0
                    ? `${runningStepCount} workers active`
                    : `Parallel (max ${orchestration.maxConcurrency})`}
              </span>
            )}
            {showIntegrationPill && (
              <span
                className="orchestration-card__pill orchestration-card__pill--accent"
                data-testid="orchestration-integration-pill"
              >
                Combined verification
              </span>
            )}
            {orchestration.elapsedMs !== undefined && (
              <span
                className="orchestration-card__pill"
                data-testid="orchestration-elapsed"
                title="Total elapsed time for this run"
              >
                <Icon name="clock" />
                <span>{formatElapsedDuration(orchestration.elapsedMs)}</span>
              </span>
            )}
            {orchestration.reviewerModelLabel && (
              <span
                className="orchestration-card__pill"
                data-testid="orchestration-reviewer-pill"
                title="Independent checker model"
              >
                Checker: {orchestration.reviewerModelLabel}
              </span>
            )}
            {(orchestration.stepAttempt ?? 1) > 1 &&
              orchestration.maxStepAttempts !== undefined && (
                <span
                  className="orchestration-card__pill"
                  data-testid="orchestration-step-attempt-pill"
                  title="A failed step is tried again; this many failures in a row pause the run"
                >
                  Attempt {orchestration.stepAttempt} of{" "}
                  {orchestration.maxStepAttempts}
                </span>
              )}
            {(displayedRepairs > 0 || orchestration.status === "repairing") && (
              <span
                className="orchestration-card__pill"
                data-testid="orchestration-repairs-pill"
              >
                Repairs: {displayedRepairs}/
                {orchestration.maxLocalRepairAttempts}
              </span>
            )}
            {orchestration.reservedSpendUsd !== undefined &&
              orchestration.reservedSpendUsd > 0 && (
                <span
                  className="orchestration-card__pill"
                  data-testid="orchestration-reserved-spend-pill"
                  title="Budget currently reserved by in-flight parallel workers"
                >
                  Reserved{" "}
                  {formatBudgetCurrency(
                    orchestration.reservedSpendUsd,
                    currencyDisplay,
                  )}
                </span>
              )}
            {orchestration.cloudEscalated && (
              <span className="orchestration-card__pill orchestration-card__pill--warning">
                Cloud escalated
              </span>
            )}
            {orchestration.mergeCommitSha && (
              <span
                className="orchestration-card__pill orchestration-card__pill--mono orchestration-card__pill--success"
                title={`Merged commit ${orchestration.mergeCommitSha}`}
              >
                Merged {orchestration.mergeCommitSha.slice(0, 7)}
              </span>
            )}
          </div>

          {(orchestration.steeringCount ?? 0) > 0 && (
            <div
              className="orchestration-card__steer-ack"
              data-testid="orchestration-steering-ack"
              role="status"
            >
              <Icon name="spark" />
              <span>
                Note received ({orchestration.steeringCount})
                {orchestration.lastSteeringNote
                  ? ` · "${orchestration.lastSteeringNote}"`
                  : ""}
              </span>
            </div>
          )}
          {worktreeReviewAvailable && !detailsOpen && (
            <button
              className="secondary-button orchestration-card__action-btn"
              onClick={() => {
                setDetailsOpen(true);
                void loadWorktreeReview();
              }}
              type="button"
            >
              Review worktree diff
            </button>
          )}

          {rawTimeoutText && (
            <div
              className="orchestration-card__callout"
              data-testid="orchestration-timeout-callout"
              role="status"
            >
              <Icon className="orchestration-card__callout-icon" name="clock" />
              <div className="orchestration-card__callout-body">
                <span>{rawTimeoutText}</span>
              </div>
            </div>
          )}

          {formattedPausedReason &&
            effectiveStatus !== "cancelled" &&
            effectiveStatus !== "completed" &&
            effectiveStatus !== "awaiting_merge_approval" && (
              <div
                className="orchestration-card__callout"
                data-testid="orchestration-paused-callout"
                role="status"
              >
                <Icon
                  className="orchestration-card__callout-icon"
                  name={effectiveStatus === "failed" ? "warning" : "clock"}
                />
                <div className="orchestration-card__callout-body">
                  <span className="orchestration-card__callout-title">
                    {effectiveStatus === "failed"
                      ? "Goal run stalled"
                      : "Goal run paused"}
                  </span>
                  <span>{formattedPausedReason}</span>
                </div>
              </div>
            )}

          {isGoalRun && goalSteps.length > 0 && (
            <ol
              aria-label="Checkpointed goal steps"
              className="orchestration-goal-steps"
              data-testid="orchestration-goal-steps"
            >
              {goalSteps.map((step, index) => {
                let stepStatus = normalizeGoalStepStatus(step.status);
                if (isPausedGoalState && stepStatus === "running") {
                  stepStatus = "paused";
                } else if (
                  effectiveStatus === "cancelled" &&
                  (stepStatus === "running" || stepStatus === "paused")
                ) {
                  stepStatus = "cancelled";
                }
                const stepMeta = goalStepStatusMeta(stepStatus);
                const matchedAgent = agentsByStepId.get(step.id);
                const stepProviderId =
                  step.providerId ?? matchedAgent?.providerId;
                const stepModelId = step.modelId ?? matchedAgent?.modelId;
                const stepModelLabel = stepModelId ?? stepProviderId;
                const stepRouteTitle = [
                  stepProviderId && stepModelId
                    ? `${stepProviderId} / ${stepModelId}`
                    : stepModelLabel,
                  step.engine ? `engine: ${step.engine}` : undefined,
                ]
                  .filter(Boolean)
                  .join(" · ");
                const healthMeta = step.health
                  ? stepHealthMeta(step.health)
                  : undefined;
                const stepNote = step.progressNote ?? step.pausedReason;
                const orchestrateApi = window.teyrin?.orchestrate;
                const stepBusy =
                  goalActionPending !== null || stepActionPending !== null;
                const canPauseStep =
                  showPerStepControls &&
                  Boolean(orchestrateApi?.pauseParallelStep) &&
                  (stepStatus === "running" || stepStatus === "pending");
                const canResumeStep =
                  showPerStepControls &&
                  Boolean(orchestrateApi?.resumeParallelStep) &&
                  stepStatus === "paused";
                const canRetryStep =
                  showPerStepControls &&
                  Boolean(orchestrateApi?.retryParallelStep) &&
                  (stepStatus === "failed" || stepStatus === "cancelled");
                const canCancelStep =
                  showPerStepControls &&
                  Boolean(orchestrateApi?.cancelParallelStep) &&
                  (stepStatus === "running" ||
                    stepStatus === "pending" ||
                    stepStatus === "paused");
                return (
                  <li
                    className={`orchestration-goal-steps__item orchestration-goal-steps__item--${stepStatus}`}
                    data-provider-id={stepProviderId}
                    data-step-health={step.health}
                    data-step-id={step.id}
                    data-step-status={stepStatus}
                    data-worker-role={step.workerRole}
                    key={step.id}
                  >
                    <span className="orchestration-goal-steps__lead">
                      <span
                        aria-hidden="true"
                        className="orchestration-goal-steps__icon"
                      >
                        {stepStatus === "completed" ? (
                          <Icon name="check" />
                        ) : stepStatus === "running" ? (
                          <Icon name="spark" />
                        ) : stepStatus === "paused" ? (
                          <Icon name="clock" />
                        ) : stepStatus === "failed" ? (
                          <Icon name="warning" />
                        ) : stepStatus === "cancelled" ? (
                          <Icon name="stop" />
                        ) : (
                          <span className="orchestration-goal-steps__dot" />
                        )}
                      </span>
                      <span className="orchestration-goal-steps__index">
                        {index + 1}.
                      </span>
                      <span className="orchestration-goal-steps__title">
                        {step.title}
                      </span>
                      {step.workerRole && (
                        <span className="orchestration-card__pill">
                          {formatWorkerRoleLabel(
                            step.workerRole,
                            orchestration.domain,
                          )}
                        </span>
                      )}
                      {stepModelLabel && (
                        <span
                          className="orchestration-card__pill orchestration-card__pill--mono"
                          title={stepRouteTitle || undefined}
                        >
                          {stepModelLabel}
                        </span>
                      )}
                      {healthMeta && (
                        <span
                          className={healthMeta.pillClass}
                          data-testid={`orchestration-step-health-${step.id}`}
                          title={
                            stepNote ?? `Worker health: ${healthMeta.label}`
                          }
                        >
                          {healthMeta.label}
                        </span>
                      )}
                      {(step.escalations ?? 0) > 0 && (
                        <span
                          className="orchestration-card__pill orchestration-card__pill--warning"
                          title="Times this worker step was escalated"
                        >
                          Escalated ×{step.escalations}
                        </span>
                      )}
                      {(step.handoffNotesCount ?? 0) > 0 && (
                        <span
                          className="orchestration-card__pill"
                          title="Structured handoff notes emitted for downstream steps"
                        >
                          {step.handoffNotesCount}{" "}
                          {step.handoffNotesCount === 1 ? "note" : "notes"}
                        </span>
                      )}
                      {stepStatus === "pending" &&
                        step.dependencies &&
                        step.dependencies.length > 0 && (
                          <span
                            className="orchestration-card__pill"
                            title={`Waiting on ${step.dependencies.join(", ")}`}
                          >
                            After {step.dependencies.join(", ")}
                          </span>
                        )}
                      {stepNote && (
                        <span
                          className="orchestration-goal-steps__note"
                          title={stepNote}
                        >
                          {stepNote}
                        </span>
                      )}
                    </span>
                    <span className="orchestration-goal-steps__trail">
                      {(canPauseStep ||
                        canResumeStep ||
                        canRetryStep ||
                        canCancelStep) && (
                        <span
                          className="orchestration-goal-steps__actions"
                          data-testid={`orchestration-step-controls-${step.id}`}
                        >
                          {canPauseStep && (
                            <button
                              aria-label={`Pause step ${step.title}`}
                              className="secondary-button orchestration-goal-steps__btn"
                              data-testid={`orchestration-step-pause-btn-${step.id}`}
                              disabled={stepBusy}
                              onClick={() =>
                                void handleStepAction(step.id, "pause")
                              }
                              type="button"
                            >
                              {stepActionPending?.stepId === step.id &&
                              stepActionPending.action === "pause"
                                ? "Pausing…"
                                : "Pause"}
                            </button>
                          )}
                          {canResumeStep && (
                            <button
                              aria-label={`Resume step ${step.title}`}
                              className="secondary-button orchestration-goal-steps__btn"
                              data-testid={`orchestration-step-resume-btn-${step.id}`}
                              disabled={stepBusy}
                              onClick={() =>
                                void handleStepAction(step.id, "resume")
                              }
                              type="button"
                            >
                              {stepActionPending?.stepId === step.id &&
                              stepActionPending.action === "resume"
                                ? "Resuming…"
                                : "Resume"}
                            </button>
                          )}
                          {canRetryStep && (
                            <button
                              aria-label={`Retry step ${step.title}`}
                              className="secondary-button orchestration-goal-steps__btn"
                              data-testid={`orchestration-step-retry-btn-${step.id}`}
                              disabled={stepBusy}
                              onClick={() =>
                                void handleStepAction(step.id, "retry")
                              }
                              type="button"
                            >
                              {stepActionPending?.stepId === step.id &&
                              stepActionPending.action === "retry"
                                ? "Retrying…"
                                : "Retry"}
                            </button>
                          )}
                          {canCancelStep && (
                            <button
                              aria-label={`Cancel step ${step.title}`}
                              className="secondary-button orchestration-goal-steps__btn"
                              data-testid={`orchestration-step-cancel-btn-${step.id}`}
                              disabled={stepBusy}
                              onClick={() =>
                                void handleStepAction(step.id, "cancel")
                              }
                              type="button"
                            >
                              {stepActionPending?.stepId === step.id &&
                              stepActionPending.action === "cancel"
                                ? "Cancelling…"
                                : "Cancel"}
                            </button>
                          )}
                        </span>
                      )}
                      <span
                        className={stepMeta.pillClass}
                        title={
                          step.lastHeartbeatAt
                            ? `Last heartbeat: ${step.lastHeartbeatAt}`
                            : undefined
                        }
                      >
                        {stepMeta.label}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ol>
          )}

          {showGoalControls && (
            <div
              className="orchestration-goal-controls"
              data-testid="orchestration-goal-controls"
            >
              {showPauseBtn && (
                <button
                  className="secondary-button orchestration-card__action-btn"
                  data-testid="orchestration-goal-pause-btn"
                  disabled={goalActionPending !== null}
                  onClick={() => void handleGoalAction("pause")}
                  type="button"
                >
                  <Icon name="clock" />
                  <span>
                    {goalActionPending === "pause" ? "Pausing…" : "Pause"}
                  </span>
                </button>
              )}
              {showResumeBtn && (
                <button
                  className="primary-button orchestration-card__action-btn"
                  data-testid="orchestration-goal-resume-btn"
                  disabled={goalActionPending !== null}
                  onClick={() =>
                    void handleGoalAction(
                      canPrepareDependencies ? "setup" : "resume",
                    )
                  }
                  type="button"
                >
                  <Icon name="play" />
                  <span>
                    {goalActionPending === "setup"
                      ? "Preparing…"
                      : goalActionPending === "resume"
                        ? "Resuming…"
                        : canPrepareDependencies
                          ? "Install dependencies and resume"
                          : "Resume"}
                  </span>
                </button>
              )}
              {showApproveMergeBtn && (
                <button
                  className="primary-button orchestration-card__action-btn"
                  data-testid="orchestration-goal-merge-btn"
                  disabled={goalActionPending !== null}
                  onClick={() => void handleGoalAction("merge")}
                  type="button"
                >
                  <Icon name="check" />
                  <span>
                    {goalActionPending === "merge"
                      ? "Merging…"
                      : "Approve merge"}
                  </span>
                </button>
              )}
              {showStopBtn && (
                <button
                  className="secondary-button danger-button orchestration-card__action-btn"
                  data-testid="orchestration-goal-stop-btn"
                  disabled={
                    goalActionPending !== null && goalActionPending !== "setup"
                  }
                  onClick={() => void handleGoalAction("stop")}
                  type="button"
                >
                  <Icon name="stop" />
                  <span>
                    {goalActionPending === "stop" ? "Stopping…" : "Stop"}
                  </span>
                </button>
              )}
              {goalControlError && (
                <span
                  className="orchestration-goal-controls__error"
                  role="status"
                >
                  {goalControlError}
                </span>
              )}
            </div>
          )}

          {showReconciliationWarning && (
            <div
              className="orchestration-card__callout"
              data-testid="orchestration-reconciliation-callout"
              role="alert"
            >
              <Icon
                className="orchestration-card__callout-icon"
                name="warning"
              />
              <div className="orchestration-card__callout-body">
                <span className="orchestration-card__callout-title">
                  Action interrupted — review before retrying
                </span>
                <span>
                  An external action was interrupted before it finished
                  {displayedPendingCount > 0
                    ? ` (${displayedPendingCount} pending ${
                        displayedPendingCount === 1 ? "item" : "items"
                      })`
                    : ""}
                  . Check whether the change already landed before running this
                  step again.
                </span>
                <div className="orchestration-card__callout-actions">
                  <button
                    aria-expanded={reviewOpen}
                    className="secondary-button orchestration-card__action-btn"
                    data-testid="orchestration-review-reconciliation-btn"
                    disabled={loadingReconciliations}
                    onClick={() => void handleToggleReview()}
                    type="button"
                  >
                    {loadingReconciliations
                      ? "Loading pending action…"
                      : reviewOpen
                        ? "Hide pending action"
                        : "Review pending action"}
                  </button>
                </div>

                {reviewOpen && (
                  <div
                    aria-label="Pending reconciliation review"
                    className="orchestration-reconcile-panel"
                    data-testid="orchestration-reconciliation-panel"
                    role="region"
                  >
                    {itemsForReview.map((item) => {
                      const isBusy = resolvingIntentId === item.intentId;
                      return (
                        <div
                          className="orchestration-reconcile-item"
                          key={item.intentId}
                        >
                          <dl className="orchestration-reconcile-meta">
                            <div className="orchestration-reconcile-meta__row">
                              <dt>Operation</dt>
                              <dd>
                                {item.operation}{" "}
                                <span className="orchestration-reconcile-stage">
                                  ({item.stage})
                                </span>
                              </dd>
                            </div>
                            {item.target && (
                              <div className="orchestration-reconcile-meta__row">
                                <dt>Target</dt>
                                <dd className="orchestration-reconcile-mono">
                                  {item.target}
                                </dd>
                              </div>
                            )}
                            {item.worktreePath && (
                              <div className="orchestration-reconcile-meta__row">
                                <dt>Worktree</dt>
                                <dd className="orchestration-reconcile-mono">
                                  {item.worktreePath}
                                </dd>
                              </div>
                            )}
                            <div className="orchestration-reconcile-meta__row">
                              <dt>Evidence</dt>
                              <dd>
                                {item.note ??
                                  "Interrupted before completion. Confirm in Git or the target system whether the change landed."}
                                {item.payloadHash
                                  ? ` · Intent ${item.payloadHash.slice(0, 10)}`
                                  : ""}
                              </dd>
                            </div>
                          </dl>
                          <div className="orchestration-reconcile-actions">
                            <button
                              className="primary-button orchestration-card__action-btn"
                              data-testid="orchestration-confirm-landed-btn"
                              disabled={resolvingIntentId !== null}
                              onClick={() =>
                                void handleResolve(item, "committed")
                              }
                              type="button"
                            >
                              {isBusy ? "Saving…" : "Confirm already landed"}
                            </button>
                            <button
                              className="secondary-button orchestration-card__action-btn"
                              data-testid="orchestration-mark-not-applied-btn"
                              disabled={resolvingIntentId !== null}
                              onClick={() => void handleResolve(item, "failed")}
                              type="button"
                            >
                              {isBusy ? "Saving…" : "Mark as not applied"}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                    {reconciliationError && (
                      <p
                        className="orchestration-reconcile-error"
                        role="status"
                      >
                        {reconciliationError}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {(resolvedOutcome !== null ||
            (reconciliationCleared && initiallyPendingReconciliation)) && (
            <div
              className={
                resolvedOutcome === "committed"
                  ? "orchestration-card__resolved"
                  : "orchestration-card__resolved orchestration-card__resolved--neutral"
              }
              data-testid="orchestration-reconciliation-resolved"
              role="status"
            >
              <Icon
                className="orchestration-card__resolved-icon"
                name="check"
              />
              <span>
                {resolvedOutcome === "committed"
                  ? "You said this change had already landed. Teyrin did not run it again."
                  : resolvedOutcome === "failed"
                    ? "You said this change was not applied. Teyrin did not run it again."
                    : "This was answered earlier, so nothing is waiting. Check the branch if you are not sure the change landed."}
              </span>
            </div>
          )}

          {(hasDetails || worktreeReviewAvailable) && (
            <details
              className="orchestration-card__details"
              data-testid="orchestration-details"
              onToggle={(event) => setDetailsOpen(event.currentTarget.open)}
              open={detailsOpen}
            >
              <summary className="orchestration-card__details-summary">
                <span>{detailsLabel}</span>
                <Icon className="orchestration-card__chevron" name="chevron" />
              </summary>
              <div className="orchestration-card__details-body">
                {worktreeReviewAvailable && (
                  <section
                    aria-label="Worktree review"
                    className="orchestration-worktree-review"
                  >
                    <button
                      className="secondary-button"
                      disabled={worktreeLoading}
                      onClick={() => void loadWorktreeReview()}
                      type="button"
                    >
                      {worktreeLoading
                        ? "Reading worktree…"
                        : worktreeReview
                          ? "Refresh worktree diff"
                          : "Review worktree diff"}
                    </button>
                    {showApproveMergeBtn && !showGoalControls && (
                      <button
                        className="secondary-button"
                        disabled={goalActionPending !== null}
                        onClick={() => void handleGoalAction("merge")}
                        type="button"
                      >
                        {goalActionPending === "merge"
                          ? "Merging…"
                          : "Approve merge"}
                      </button>
                    )}
                    {effectiveStatus === "awaiting_merge_approval" &&
                      goalControlError && (
                        <p role="alert">{goalControlError}</p>
                      )}
                    {worktreeError && <p role="alert">{worktreeError}</p>}
                    {worktreeReview && !onOpenWorktreeDiff && (
                      <>
                        <pre
                          aria-label="Worktree diff"
                          className="code-diff-pre"
                        >
                          {worktreeReview.text}
                        </pre>
                        {worktreeReview.truncated && (
                          <p className="muted">
                            This preview shows the first part of the diff.
                          </p>
                        )}
                      </>
                    )}
                  </section>
                )}
                {!prerequisiteBlocked && formattedVerificationSummary && (
                  <p className="orchestration-card__summary-note">
                    <strong>Verification:</strong>{" "}
                    {formattedVerificationSummary}
                  </p>
                )}
                {formattedEscalationReason && (
                  <p className="orchestration-card__summary-note">
                    <strong>Escalation:</strong> {formattedEscalationReason}
                  </p>
                )}
                {checks.length > 0 && (
                  <ul
                    aria-label="Verifier checks"
                    className="orchestration-checks"
                  >
                    {checks.map((check) => (
                      <li
                        className="orchestration-checks__item"
                        key={check.name}
                      >
                        <div className="orchestration-checks__main">
                          <span className="orchestration-checks__name">
                            {check.name}
                          </span>
                          {check.summary && (
                            <span className="orchestration-checks__summary">
                              {formatOrchestrationPlainEnglishText(
                                check.summary,
                              )}
                            </span>
                          )}
                        </div>
                        <span
                          className={
                            check.passed
                              ? "pill pill--success"
                              : "pill pill--danger"
                          }
                        >
                          {check.passed ? "Passed" : "Failed"}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </details>
          )}

          <div
            className="orchestration-card__resource-footer"
            data-testid="orchestration-resource-footer"
          >
            <span className="orchestration-card__pill">{resourceText}</span>
            {uncertainSpend && orchestration.spentUsd > 0 && (
              <span>
                May include unsettled reservations. Check Usage for recorded
                charges.
              </span>
            )}
            {orchestration.walletSummary &&
              (orchestration.maxSpendUsd > 0 || orchestration.spentUsd > 0) && (
                <span className="orchestration-card__pill">
                  {orchestration.maxSpendUsd > 0
                    ? `${formatBudgetCurrency(
                        orchestration.spentUsd,
                        currencyDisplay,
                      )} / ${formatBudgetCurrency(
                        orchestration.maxSpendUsd,
                        currencyDisplay,
                      )}`
                    : `${formatBudgetCurrency(
                        orchestration.spentUsd,
                        currencyDisplay,
                      )} ${uncertainSpend ? "budgeted" : "spent"}`}
                </span>
              )}
          </div>
        </>
      )}
    </section>
  );
}
