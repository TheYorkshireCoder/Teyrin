import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import "../styles/agent-sidebar.css";

import { Icon } from "../components";
import {
  formatOrchestrationPlainEnglishText,
  isOrchestrationPrerequisiteBlocked,
} from "../services/chat-bridge";
import { formatToolStepLabel } from "../services/tool-step-format";
import type {
  OrchestrationAgentActivityViewV1,
  OrchestrationAgentRoleViewV1,
  OrchestrationAgentStatusViewV1,
  OrchestrationStageViewV1,
  OrchestrationSummaryViewV1,
  RichChatMessage,
} from "../store/chat-store-types";
import {
  errorMessage,
  formatFriendlyModelLabel,
  formatFriendlyProviderLabel,
} from "../types/app";

type SidebarAgentRole = OrchestrationAgentRoleViewV1 | "tool";

export interface SidebarAgentCardItem {
  readonly id: string;
  readonly role: SidebarAgentRole;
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

export interface AgentSidebarSnapshot {
  readonly agents: readonly SidebarAgentCardItem[];
  readonly activeCount: number;
  readonly totalCount: number;
  readonly orchestrationMessageId?: string;
  readonly orchestration?: OrchestrationSummaryViewV1;
}

const ROLE_META: Readonly<
  Record<SidebarAgentRole, { readonly badge: string; readonly title: string }>
> = {
  architect: { badge: "Architect", title: "Frontier Architect" },
  local_worker: { badge: "Worker", title: "Local Worker" },
  local_repair: { badge: "Repair", title: "Local Repair" },
  verifier: { badge: "Verifier", title: "Independent Verifier" },
  cloud_escalation: { badge: "Escalation", title: "Model Escalation" },
  merge: { badge: "Merge", title: "Merge" },
  subagent: { badge: "Subagent", title: "Subagent" },
  tool: { badge: "Tool", title: "Active Tool" },
};

const SHORT_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  alibaba: "Alibaba Cloud",
  anthropic: "Anthropic",
  "antigravity-cli": "Antigravity",
  "claude-cli": "Claude",
  "codex-cli": "Codex",
  deepseek: "DeepSeek",
  "gemini-cli": "Gemini",
  google: "Google",
  minimax: "MiniMax",
  nvidia: "NVIDIA",
  ollama: "Ollama",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  teyrin: "Teyrin plan",
};

export function formatAgentModelPill(
  providerId?: string,
  modelId?: string,
): string | null {
  const model = modelId?.trim();
  const provider = providerId?.trim();
  if (!model && !provider) return null;

  if (model) {
    const friendly = formatFriendlyModelLabel(model) ?? model;
    if (provider && /^ollama/iu.test(provider)) {
      return `Ollama · ${friendly}`;
    }
    if (friendly !== model) {
      return friendly;
    }
    if (provider) {
      const pLabel =
        SHORT_PROVIDER_LABELS[provider] ??
        formatFriendlyProviderLabel(provider);
      if (friendly.toLowerCase().startsWith(pLabel.toLowerCase())) {
        return friendly;
      }
      return `${pLabel} · ${friendly}`;
    }
    return friendly;
  }

  return (
    SHORT_PROVIDER_LABELS[provider!] ?? formatFriendlyProviderLabel(provider!)
  );
}

function formatAgentElapsed(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalSeconds = Math.floor(safe / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    const remSeconds = totalSeconds % 60;
    return remSeconds > 0
      ? `${totalMinutes}m ${remSeconds}s`
      : `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

function formatAgentCost(costUsd: number): string {
  const safe = Number.isFinite(costUsd) ? Math.max(0, costUsd) : 0;
  return `$${safe.toFixed(2)}`;
}

function agentStatusMeta(status: OrchestrationAgentStatusViewV1): {
  readonly label: string;
  readonly pillClass: string;
} {
  switch (status) {
    case "running":
      return { label: "Running", pillClass: "pill pill--accent" };
    case "completed":
      return { label: "Completed", pillClass: "pill pill--success" };
    case "paused":
      return { label: "Paused", pillClass: "pill pill--warning" };
    case "failed":
      return { label: "Failed", pillClass: "pill pill--danger" };
    case "queued":
      return { label: "Queued", pillClass: "pill" };
  }
}

function pickGoalStepTitle(
  orchestration: OrchestrationSummaryViewV1,
): string | undefined {
  const steps = orchestration.goalSteps ?? [];
  if (steps.length === 0) return undefined;
  const running = steps.find((s) =>
    /^(running|active|in_progress)$/iu.test(s.status),
  );
  if (running) return running.title;
  const attention = steps.find((s) =>
    /^(paused|failed|error)$/iu.test(s.status),
  );
  if (attention) return attention.title;
  return steps.at(-1)?.title;
}

function deriveFallbackOrchestrationAgents(
  msg: RichChatMessage,
  orchestration: OrchestrationSummaryViewV1,
): readonly SidebarAgentCardItem[] {
  const items: SidebarAgentCardItem[] = [];
  const status = orchestration.status;
  const stage = orchestration.currentStage.toLowerCase();
  const startedAt = msg.createdAt;
  const routeProvider = msg.route?.provider;
  const routeModel = msg.route?.model;
  const activeStepTitle = pickGoalStepTitle(orchestration);

  const hasWorkerStage =
    status !== "architecting" ||
    orchestration.localAttempts > 0 ||
    Boolean(orchestration.worktreeBranch) ||
    /worktree|implement|repair|verif|escalat|merge|reconcil/u.test(stage);

  const hasRepairStage =
    status === "repairing" ||
    (orchestration.repairAttempts ?? 0) > 0 ||
    orchestration.localAttempts > 1 ||
    /repair/u.test(stage);

  const hasVerifierStage =
    status === "verifying" ||
    status === "awaiting_merge_approval" ||
    status === "merging" ||
    status === "completed" ||
    status === "needs_verification" ||
    status === "needs_reconciliation" ||
    Boolean(orchestration.checks && orchestration.checks.length > 0) ||
    orchestration.verificationPassed !== undefined ||
    /verif|merge|reconcil/u.test(stage);

  const hasCloudEscalation =
    orchestration.cloudEscalated || status === "escalating";

  const hasMergeStage =
    status === "awaiting_merge_approval" ||
    status === "merging" ||
    status === "completed" ||
    status === "needs_reconciliation" ||
    Boolean(orchestration.mergeCommitSha) ||
    /merge|reconcil/u.test(stage);

  const isArchitectRunning = status === "architecting";
  const isArchitectFailed =
    status === "failed" && !hasWorkerStage && /architect/u.test(stage);
  const isArchitectPaused = status === "paused" && !hasWorkerStage;

  items.push({
    id: `${orchestration.workPackageId}-architect`,
    role: "architect",
    label: "Frontier Architect",
    ...(routeProvider ? { providerId: routeProvider } : {}),
    ...(routeModel ? { modelId: routeModel } : {}),
    status: isArchitectRunning
      ? "running"
      : isArchitectPaused
        ? "paused"
        : isArchitectFailed
          ? "failed"
          : "completed",
    currentActivity: isArchitectRunning
      ? "Planning implementation steps and checks"
      : orchestration.goalSteps && orchestration.goalSteps.length > 0
        ? `Planned ${orchestration.goalSteps.length} checkpointed steps`
        : "Prepared implementation plan",
    startedAt,
    ...(orchestration.elapsedMs !== undefined && !hasWorkerStage
      ? { elapsedMs: orchestration.elapsedMs }
      : {}),
    ...(orchestration.spentUsd > 0 && !hasWorkerStage
      ? { costUsd: orchestration.spentUsd }
      : {}),
  });

  if (hasWorkerStage) {
    const workerRunning =
      status === "preparing_worktree" || status === "implementing";
    const workerPaused =
      status === "paused" && !/verif|repair|merge/u.test(stage);
    const workerFailed =
      status === "failed" &&
      !hasVerifierStage &&
      !hasRepairStage &&
      !/verif|merge/u.test(stage);
    items.push({
      id: `${orchestration.workPackageId}-local-worker`,
      role: "local_worker",
      label: "Local Worker",
      status: workerRunning
        ? "running"
        : workerPaused
          ? "paused"
          : workerFailed
            ? "failed"
            : "completed",
      currentActivity:
        status === "preparing_worktree"
          ? "Preparing isolated Git worktree"
          : workerRunning
            ? "Applying edits in isolated worktree"
            : workerFailed && orchestration.verificationSummary
              ? formatOrchestrationPlainEnglishText(
                  orchestration.verificationSummary,
                )
              : orchestration.worktreeBranch
                ? `Updated branch ${orchestration.worktreeBranch}`
                : "Completed local edits",
      ...(activeStepTitle ? { stepTitle: activeStepTitle } : {}),
      startedAt,
    });
  }

  if (hasRepairStage) {
    const repairCount = Math.max(
      1,
      orchestration.repairAttempts ??
        Math.max(0, orchestration.localAttempts - 1),
    );
    const repairRunning = status === "repairing";
    const repairPaused = status === "paused" && /repair/u.test(stage);
    const repairFailed = status === "failed" && /repair/u.test(stage);
    items.push({
      id: `${orchestration.workPackageId}-local-repair`,
      role: "local_repair",
      label: "Local Repair",
      status: repairRunning
        ? "running"
        : repairPaused
          ? "paused"
          : repairFailed
            ? "failed"
            : "completed",
      currentActivity: `Repair attempt ${repairCount}/${orchestration.maxLocalRepairAttempts}`,
      ...(activeStepTitle ? { stepTitle: activeStepTitle } : {}),
      startedAt,
    });
  }

  if (hasCloudEscalation) {
    const escalationRunning = status === "escalating";
    items.push({
      id: `${orchestration.workPackageId}-cloud-escalation`,
      role: "cloud_escalation",
      label: "Model Escalation",
      ...(routeProvider ? { providerId: routeProvider } : {}),
      ...(routeModel ? { modelId: routeModel } : {}),
      status: escalationRunning ? "running" : "completed",
      currentActivity: orchestration.escalationReason
        ? formatOrchestrationPlainEnglishText(orchestration.escalationReason)
        : "Assisting with escalated repair",
      startedAt,
    });
  }

  if (hasVerifierStage) {
    const verifierRunning = status === "verifying";
    const verifierFailed =
      status === "needs_verification" ||
      orchestration.verificationPassed === false ||
      (status === "failed" && /verif/u.test(stage));
    const verifierPaused = status === "paused" && /verif/u.test(stage);
    const checkActions = (orchestration.checks ?? []).map(
      (check) =>
        `${check.passed ? "Passed" : "Failed"}: ${check.name}${
          check.summary
            ? ` — ${formatOrchestrationPlainEnglishText(check.summary)}`
            : ""
        }`,
    );
    items.push({
      id: `${orchestration.workPackageId}-verifier`,
      role: "verifier",
      label: "Independent Verifier",
      status: verifierRunning
        ? "running"
        : verifierPaused
          ? "paused"
          : verifierFailed
            ? "failed"
            : "completed",
      currentActivity: orchestration.verificationSummary
        ? formatOrchestrationPlainEnglishText(orchestration.verificationSummary)
        : verifierRunning
          ? "Running independent verification checks"
          : verifierFailed
            ? "Verification requires attention"
            : "All verification checks passed",
      startedAt,
      ...(checkActions.length > 0 ? { recentActions: checkActions } : {}),
    });
  }

  if (hasMergeStage) {
    const mergeRunning = status === "merging";
    const mergePaused =
      status === "awaiting_merge_approval" ||
      status === "needs_reconciliation" ||
      (status === "paused" && /merge/u.test(stage));
    const mergeFailed = status === "failed" && /merge/u.test(stage);
    items.push({
      id: `${orchestration.workPackageId}-merge`,
      role: "merge",
      label: "Merge",
      status: mergeRunning
        ? "running"
        : mergePaused
          ? "paused"
          : mergeFailed
            ? "failed"
            : "completed",
      currentActivity: orchestration.mergeCommitSha
        ? `Merged commit ${orchestration.mergeCommitSha.slice(0, 7)}`
        : status === "awaiting_merge_approval"
          ? "Awaiting merge approval"
          : status === "needs_reconciliation"
            ? "Needs reconciliation review"
            : "Merging verified changes",
      startedAt,
    });
  }

  return items;
}

function normalizeAgentWithOrchestrationStatus(
  agent: OrchestrationAgentActivityViewV1,
  orchStatus: OrchestrationStageViewV1,
): SidebarAgentCardItem {
  let effectiveStatus = agent.status;
  if (orchStatus === "paused" && effectiveStatus === "running") {
    effectiveStatus = "paused";
  } else if (
    (orchStatus === "cancelled" || orchStatus === "failed") &&
    (effectiveStatus === "running" || effectiveStatus === "queued")
  ) {
    effectiveStatus = "failed";
  } else if (orchStatus === "completed" && effectiveStatus === "running") {
    effectiveStatus = "completed";
  } else if (
    (orchStatus === "needs_verification" ||
      orchStatus === "needs_reconciliation") &&
    effectiveStatus === "running"
  ) {
    effectiveStatus = "paused";
  }
  return {
    ...agent,
    status: effectiveStatus,
  };
}

export function deriveAgentSidebarSnapshot(
  messages: readonly RichChatMessage[],
  isStreaming: boolean,
): AgentSidebarSnapshot {
  let latestOrchMessage: RichChatMessage | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i];
    if (
      candidate?.orchestration &&
      !isOrchestrationPrerequisiteBlocked(candidate.orchestration)
    ) {
      latestOrchMessage = candidate;
      break;
    }
  }

  const agents: SidebarAgentCardItem[] = [];
  const seenIds = new Set<string>();

  if (latestOrchMessage?.orchestration) {
    const orch = latestOrchMessage.orchestration;
    const rawAgents =
      orch.agents && orch.agents.length > 0
        ? orch.agents.map((agent) =>
            normalizeAgentWithOrchestrationStatus(agent, orch.status),
          )
        : deriveFallbackOrchestrationAgents(latestOrchMessage, orch);
    for (const agent of rawAgents) {
      if (seenIds.has(agent.id)) continue;
      seenIds.add(agent.id);
      agents.push(agent);
    }
  }

  for (const msg of messages) {
    const steps = msg.toolSteps ?? [];
    for (const step of steps) {
      const isSubagent = step.name.toLowerCase().startsWith("subagent");
      const isActiveTool =
        step.status === "running" && Boolean(msg.streaming || isStreaming);
      if (!isSubagent && !(isActiveTool && !msg.orchestration)) {
        continue;
      }
      const itemId = `tool-${step.id}`;
      if (seenIds.has(itemId) || seenIds.has(step.id)) continue;
      seenIds.add(itemId);

      const recentActions: string[] = [];
      if (step.argsPreview) recentActions.push(step.argsPreview);
      if (step.outputPreview) recentActions.push(step.outputPreview);

      const status: OrchestrationAgentStatusViewV1 =
        step.status === "running"
          ? "running"
          : step.status === "completed"
            ? "completed"
            : "failed";

      const displayLabel = isSubagent
        ? step.label || "Subagent"
        : formatToolStepLabel({
            label: step.label,
            name: step.name,
            status: step.status,
          });

      agents.push({
        id: itemId,
        role: isSubagent ? "subagent" : "tool",
        label: displayLabel,
        ...(msg.route?.provider ? { providerId: msg.route.provider } : {}),
        ...(msg.route?.model ? { modelId: msg.route.model } : {}),
        status,
        currentActivity:
          step.argsPreview ??
          (step.status === "running"
            ? `${displayLabel} in progress`
            : displayLabel),
        startedAt: msg.createdAt,
        ...(step.durationMs !== undefined
          ? { elapsedMs: step.durationMs }
          : {}),
        ...(recentActions.length > 0 ? { recentActions } : {}),
      });
    }
  }

  const activeCount = agents.filter((a) => a.status === "running").length;
  return {
    agents,
    activeCount,
    totalCount: agents.length,
    ...(latestOrchMessage
      ? {
          orchestrationMessageId: latestOrchMessage.id,
          orchestration: latestOrchMessage.orchestration,
        }
      : {}),
  };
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

export interface AgentActivitySidebarProps {
  readonly workSections?: ReactNode;
  readonly open: boolean;
  readonly snapshot: AgentSidebarSnapshot;
  readonly onClose: () => void;
  readonly onGoalControlUpdated?: (
    messageId: string,
    nextOrchestration: OrchestrationSummaryViewV1,
    previousOrchestration: OrchestrationSummaryViewV1,
  ) => void;
}

export function AgentActivitySidebar({
  workSections,
  open,
  snapshot,
  onClose,
  onGoalControlUpdated,
}: AgentActivitySidebarProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [goalActionPending, setGoalActionPending] = useState<
    "pause" | "resume" | "stop" | null
  >(null);
  const [goalControlError, setGoalControlError] = useState<string | null>(null);

  const hasRunning = snapshot.activeCount > 0;
  useEffect(() => {
    if (!open || !hasRunning) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, hasRunning]);

  const orchestration = snapshot.orchestration;
  const orchestrationMessageId = snapshot.orchestrationMessageId;

  useEffect(() => {
    setGoalControlError(null);
  }, [orchestration?.workPackageId, orchestration?.status]);

  if (!open) return null;

  const isGoalRun = Boolean(
    orchestration &&
    (orchestration.runUntilComplete ||
      (orchestration.goalSteps?.length ?? 0) > 0),
  );
  const prerequisiteBlocked = isOrchestrationPrerequisiteBlocked(orchestration);
  const effectiveStatus = orchestration?.status;
  const isPausedGoalState = Boolean(
    orchestration &&
    (effectiveStatus === "paused" ||
      orchestration.canResume === true ||
      (Boolean(orchestration.pausedReason) &&
        effectiveStatus !== "completed" &&
        effectiveStatus !== "cancelled")),
  );
  const isTerminalGoalState = Boolean(
    orchestration &&
    (effectiveStatus === "completed" ||
      effectiveStatus === "cancelled" ||
      (effectiveStatus === "failed" && !orchestration.canResume)),
  );
  const showGoalControls = Boolean(
    orchestration && isGoalRun && !prerequisiteBlocked && !isTerminalGoalState,
  );
  const showPauseBtn =
    showGoalControls && !isPausedGoalState && (orchestration?.canPause ?? true);
  const showResumeBtn = showGoalControls && isPausedGoalState;
  const showStopBtn = showGoalControls;

  async function handleGoalAction(action: "pause" | "resume" | "stop") {
    if (!orchestration) return;
    const api = window.teyrin?.orchestrate;
    const goalRunId = orchestration.goalRunId ?? orchestration.workPackageId;
    setGoalActionPending(action);
    setGoalControlError(null);
    try {
      const raw =
        action === "pause"
          ? await api?.pauseGoalRun?.(goalRunId)
          : action === "resume"
            ? await api?.resumeGoalRun?.(goalRunId)
            : await api?.stopGoalRun?.(goalRunId);

      const rec =
        raw && typeof raw === "object"
          ? (raw as Record<string, unknown>)
          : undefined;
      const mappedStatus = mapGoalControlStatus(
        typeof rec?.status === "string" ? rec.status.trim() : undefined,
      );
      const nextStatus: OrchestrationStageViewV1 =
        mappedStatus ??
        (action === "pause"
          ? "paused"
          : action === "resume"
            ? "implementing"
            : "cancelled");
      const nextCanPause =
        typeof rec?.canPause === "boolean" ? rec.canPause : action === "resume";
      const nextCanResume =
        typeof rec?.canResume === "boolean"
          ? rec.canResume
          : action === "pause";
      const nextPausedReason =
        action === "resume" || action === "stop"
          ? undefined
          : typeof rec?.pausedReason === "string"
            ? rec.pausedReason.trim() || undefined
            : (orchestration.pausedReason ?? "Paused by owner");

      if (orchestrationMessageId && onGoalControlUpdated) {
        onGoalControlUpdated(
          orchestrationMessageId,
          {
            ...orchestration,
            status: nextStatus,
            canPause: nextCanPause,
            canResume: nextCanResume,
            pausedReason: nextPausedReason,
          },
          orchestration,
        );
      }
    } catch (error) {
      setGoalControlError(
        errorMessage(error, `Could not ${action} this goal run.`),
      );
    } finally {
      setGoalActionPending(null);
    }
  }

  return (
    <aside
      aria-label="Work"
      className="agent-sidebar"
      data-testid="agent-activity-sidebar"
    >
      <header className="agent-sidebar__header">
        <div className="agent-sidebar__header-top">
          <div className="agent-sidebar__title-group">
            <h2 className="agent-sidebar__title">Work</h2>
            <span
              className={
                snapshot.activeCount > 0
                  ? "agent-sidebar__count agent-sidebar__count--active"
                  : "agent-sidebar__count"
              }
              data-testid="agent-sidebar-count"
            >
              {snapshot.activeCount > 0
                ? `${snapshot.activeCount} active · ${snapshot.totalCount} total`
                : `${snapshot.totalCount} total`}
            </span>
          </div>
          <button
            aria-label="Close work panel"
            className="icon-button"
            data-testid="agent-sidebar-close-btn"
            onClick={onClose}
            type="button"
          >
            <Icon name="close" />
          </button>
        </div>

        {showGoalControls && (
          <div
            className="agent-sidebar__controls"
            data-testid="agent-sidebar-goal-controls"
          >
            {showPauseBtn && (
              <button
                aria-label="Pause goal run"
                className="secondary-button agent-sidebar__control-btn"
                data-testid="agent-sidebar-pause-btn"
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
                aria-label="Resume goal run"
                className="primary-button agent-sidebar__control-btn"
                data-testid="agent-sidebar-resume-btn"
                disabled={goalActionPending !== null}
                onClick={() => void handleGoalAction("resume")}
                type="button"
              >
                <Icon name="play" />
                <span>
                  {goalActionPending === "resume" ? "Resuming…" : "Resume"}
                </span>
              </button>
            )}
            {showStopBtn && (
              <button
                aria-label="Stop goal run"
                className="secondary-button danger-button agent-sidebar__control-btn"
                data-testid="agent-sidebar-stop-btn"
                disabled={goalActionPending !== null}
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
              <p className="agent-sidebar__control-error" role="status">
                {goalControlError}
              </p>
            )}
          </div>
        )}
      </header>

      <div className="agent-sidebar__body">
        {workSections}
        {snapshot.agents.length === 0 ? (
          <div
            className="empty-state agent-sidebar__empty"
            data-testid="agent-sidebar-empty"
          >
            <Icon name="memory" />
            <p>
              No agents have run in this chat yet. Start an Orchestrate task or
              subagent run to watch live activity here.
            </p>
          </div>
        ) : (
          <ul
            aria-label="Spawned agents"
            className="agent-sidebar__list"
            data-testid="agent-sidebar-list"
          >
            {snapshot.agents.map((agent) => {
              const roleMeta = ROLE_META[agent.role];
              const statusMeta = agentStatusMeta(agent.status);
              const modelPill = formatAgentModelPill(
                agent.providerId,
                agent.modelId,
              );
              const startedMs = Date.parse(agent.startedAt);
              const computedElapsed =
                agent.elapsedMs !== undefined
                  ? agent.elapsedMs
                  : agent.status === "running" && Number.isFinite(startedMs)
                    ? Math.max(0, nowMs - startedMs)
                    : undefined;

              return (
                <li
                  className={`agent-card agent-card--${agent.status}`}
                  data-agent-id={agent.id}
                  data-agent-role={agent.role}
                  data-agent-status={agent.status}
                  data-testid="agent-sidebar-card"
                  key={agent.id}
                >
                  <div className="agent-card__head">
                    <div className="agent-card__identity">
                      <div className="agent-card__title-row">
                        <span className="agent-card__role-badge">
                          {roleMeta.badge}
                        </span>
                        <span className="agent-card__title">
                          {agent.label || roleMeta.title}
                        </span>
                      </div>
                    </div>
                    <span
                      className={`${statusMeta.pillClass} agent-card__status-pill`}
                      data-testid="agent-card-status"
                    >
                      {agent.status === "running" && (
                        <span
                          aria-hidden="true"
                          className="agent-card__status-dot"
                        />
                      )}
                      <span>{statusMeta.label}</span>
                    </span>
                  </div>

                  {(modelPill ||
                    computedElapsed !== undefined ||
                    agent.costUsd !== undefined) && (
                    <div className="agent-card__meta">
                      {modelPill && (
                        <span
                          className="agent-card__model-pill"
                          data-testid="agent-card-model"
                        >
                          {modelPill}
                        </span>
                      )}
                      {computedElapsed !== undefined && (
                        <span
                          className="agent-card__metric"
                          data-testid="agent-card-elapsed"
                        >
                          {formatAgentElapsed(computedElapsed)}
                        </span>
                      )}
                      {agent.costUsd !== undefined && (
                        <span
                          className="agent-card__metric"
                          data-testid="agent-card-spend"
                        >
                          {formatAgentCost(agent.costUsd)}
                        </span>
                      )}
                    </div>
                  )}

                  {(agent.stepTitle || agent.currentActivity) && (
                    <div className="agent-card__activity-box">
                      {agent.stepTitle && (
                        <span className="agent-card__step">
                          {agent.stepTitle}
                        </span>
                      )}
                      {agent.currentActivity && (
                        <p className="agent-card__activity">
                          {agent.currentActivity}
                        </p>
                      )}
                    </div>
                  )}

                  {agent.recentActions && agent.recentActions.length > 0 && (
                    <details
                      className="agent-card__actions"
                      data-testid="agent-card-actions"
                    >
                      <summary className="agent-card__actions-summary">
                        <span>
                          Recent actions ({agent.recentActions.length})
                        </span>
                        <Icon
                          className="agent-card__actions-chevron"
                          name="chevron"
                        />
                      </summary>
                      <ul className="agent-card__actions-list">
                        {agent.recentActions.map((action, idx) => (
                          <li
                            className="agent-card__actions-item"
                            key={`${agent.id}-act-${idx}`}
                          >
                            {action}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
