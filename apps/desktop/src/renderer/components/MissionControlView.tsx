import { useCallback, useEffect, useMemo, useState } from "react";

import { Icon } from "../components";
import { errorMessage, formatUsd, relativeTime } from "../types/app";
import { useRegionalPreferences } from "../utils/regional";
import { BuildReleasePanel } from "./BuildReleasePanel";
import "./MissionControlView.css";

export interface MissionControlViewProps {
  /** Part of the Activity page rather than a page of its own. */
  readonly embedded?: boolean;
  readonly onOpenConversation?: (conversationId: string) => void;
  readonly onOpenChats?: () => void;
}

interface DagNodePosition {
  readonly step: MissionControlStepView;
  readonly col: number;
  readonly row: number;
  readonly x: number;
  readonly y: number;
}

interface DagEdge {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly path: string;
}

const NODE_WIDTH = 224;
const NODE_HEIGHT = 96;
const COL_GAP = 64;
const ROW_GAP = 20;
const CANVAS_PAD = 16;

function computeStepDagLayout(steps: readonly MissionControlStepView[]): {
  readonly nodes: readonly DagNodePosition[];
  readonly edges: readonly DagEdge[];
  readonly width: number;
  readonly height: number;
} {
  if (steps.length === 0) {
    return { nodes: [], edges: [], width: 320, height: 120 };
  }
  const byId = new Map(steps.map((step) => [step.stepId, step]));
  const memo = new Map<string, number>();

  const depthOf = (stepId: string, visiting: Set<string>): number => {
    const cached = memo.get(stepId);
    if (cached !== undefined) return cached;
    const step = byId.get(stepId);
    if (!step || !step.dependencies || step.dependencies.length === 0) {
      memo.set(stepId, 0);
      return 0;
    }
    visiting.add(stepId);
    let maxDep = -1;
    for (const depId of step.dependencies) {
      if (!byId.has(depId) || visiting.has(depId)) continue;
      maxDep = Math.max(maxDep, depthOf(depId, visiting));
    }
    visiting.delete(stepId);
    const depth = maxDep + 1;
    memo.set(stepId, depth);
    return depth;
  };

  const columns = new Map<number, MissionControlStepView[]>();
  let maxCol = 0;
  for (const step of steps) {
    const col = depthOf(step.stepId, new Set());
    maxCol = Math.max(maxCol, col);
    const bucket = columns.get(col) ?? [];
    bucket.push(step);
    columns.set(col, bucket);
  }

  const nodes: DagNodePosition[] = [];
  const posById = new Map<string, DagNodePosition>();
  let maxRows = 1;

  for (let col = 0; col <= maxCol; col += 1) {
    const bucket = columns.get(col) ?? [];
    maxRows = Math.max(maxRows, bucket.length);
    bucket.forEach((step, row) => {
      const node: DagNodePosition = {
        step,
        col,
        row,
        x: CANVAS_PAD + col * (NODE_WIDTH + COL_GAP),
        y: CANVAS_PAD + row * (NODE_HEIGHT + ROW_GAP),
      };
      nodes.push(node);
      posById.set(step.stepId, node);
    });
  }

  const edges: DagEdge[] = [];
  for (const node of nodes) {
    for (const depId of node.step.dependencies ?? []) {
      const from = posById.get(depId);
      if (!from) continue;
      const x1 = from.x + NODE_WIDTH;
      const y1 = from.y + NODE_HEIGHT / 2;
      const x2 = node.x;
      const y2 = node.y + NODE_HEIGHT / 2;
      const midX = x1 + (x2 - x1) / 2;
      edges.push({
        id: `${depId}->${node.step.stepId}`,
        fromId: depId,
        toId: node.step.stepId,
        path: `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`,
      });
    }
  }

  const width = CANVAS_PAD * 2 + (maxCol + 1) * NODE_WIDTH + maxCol * COL_GAP;
  const height =
    CANVAS_PAD * 2 + maxRows * NODE_HEIGHT + Math.max(0, maxRows - 1) * ROW_GAP;
  return { nodes, edges, width, height };
}

function statusPillTone(status: string): string {
  switch (status) {
    case "completed":
      return "mission-control__pill mission-control__pill--success";
    case "running":
    case "verifying":
    case "planning":
    case "awaiting_merge_approval":
      return "mission-control__pill mission-control__pill--accent";
    case "paused":
    case "stalled":
    case "degraded":
      return "mission-control__pill mission-control__pill--warning";
    case "failed":
    case "cancelled":
    case "critical":
      return "mission-control__pill mission-control__pill--danger";
    default:
      return "mission-control__pill";
  }
}

function formatStatusLabel(status: string): string {
  return status.replace(/_/gu, " ");
}

function shortSha(sha: string | undefined): string {
  if (!sha) return "—";
  return sha.slice(0, 10);
}

function normalizeGoalRunFallback(
  raw: unknown,
): MissionControlCampaignView | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const g = raw as Record<string, unknown>;
  const goalRunId = typeof g["goalRunId"] === "string" ? g["goalRunId"] : "";
  if (!goalRunId) return null;
  const rawSteps = Array.isArray(g["steps"]) ? g["steps"] : [];
  const steps: MissionControlStepView[] = rawSteps
    .filter((s): s is Record<string, unknown> =>
      Boolean(s && typeof s === "object"),
    )
    .map((s) => {
      const route =
        s["route"] && typeof s["route"] === "object"
          ? (s["route"] as Record<string, unknown>)
          : undefined;
      return {
        stepId: String(s["stepId"] ?? s["id"] ?? ""),
        title: String(s["title"] ?? "Step"),
        status: String(s["status"] ?? "pending"),
        ...(typeof s["health"] === "string" ? { health: s["health"] } : {}),
        ...(typeof s["workerRole"] === "string"
          ? { workerRole: s["workerRole"] }
          : {}),
        ...(typeof route?.["providerId"] === "string"
          ? { providerId: route["providerId"] }
          : typeof s["providerId"] === "string"
            ? { providerId: s["providerId"] }
            : {}),
        ...(typeof route?.["modelId"] === "string"
          ? { modelId: route["modelId"] }
          : typeof s["modelId"] === "string"
            ? { modelId: s["modelId"] }
            : {}),
        ...(typeof s["engine"] === "string" ? { engine: s["engine"] } : {}),
        ...(Array.isArray(s["dependencies"])
          ? {
              dependencies: s["dependencies"].filter(
                (d): d is string => typeof d === "string",
              ),
            }
          : {}),
        ...(typeof s["branch"] === "string"
          ? { branch: s["branch"] }
          : typeof g["worktreeBranch"] === "string" && g["worktreeBranch"]
            ? { branch: g["worktreeBranch"] }
            : {}),
        ...(typeof s["commitSha"] === "string"
          ? { commitSha: s["commitSha"] }
          : {}),
        ...(typeof s["progressNote"] === "string"
          ? { progressNote: s["progressNote"] }
          : typeof s["verificationSummary"] === "string"
            ? { progressNote: s["verificationSummary"] }
            : {}),
        ...(typeof s["pausedReason"] === "string"
          ? { pausedReason: s["pausedReason"] }
          : typeof s["lastError"] === "string"
            ? { pausedReason: s["lastError"] }
            : {}),
        ...(typeof s["startedAt"] === "string"
          ? { startedAt: s["startedAt"] }
          : {}),
        ...(typeof s["completedAt"] === "string"
          ? { completedAt: s["completedAt"] }
          : typeof s["finishedAt"] === "string"
            ? { completedAt: s["finishedAt"] }
            : {}),
      };
    });
  const activeConcurrency = steps.filter((s) => s.status === "running").length;
  const fv =
    g["finalVerification"] && typeof g["finalVerification"] === "object"
      ? (g["finalVerification"] as Record<string, unknown>)
      : undefined;
  return {
    goalRunId,
    ...(typeof g["conversationId"] === "string"
      ? { conversationId: g["conversationId"] }
      : {}),
    ...(typeof g["projectId"] === "string"
      ? { projectId: g["projectId"] }
      : {}),
    title: String(g["title"] ?? g["goal"] ?? goalRunId),
    status: String(g["status"] ?? "running"),
    activeConcurrency:
      typeof g["activeConcurrency"] === "number"
        ? g["activeConcurrency"]
        : activeConcurrency,
    maxConcurrency:
      typeof g["maxConcurrency"] === "number"
        ? g["maxConcurrency"]
        : Math.max(1, activeConcurrency),
    spentUsd: typeof g["spentUsd"] === "number" ? g["spentUsd"] : 0,
    reservedUsd:
      typeof g["reservedUsd"] === "number"
        ? g["reservedUsd"]
        : typeof g["reservedSpendUsd"] === "number"
          ? g["reservedSpendUsd"]
          : 0,
    budgetUsd:
      typeof g["budgetUsd"] === "number"
        ? g["budgetUsd"]
        : typeof g["maxSpendUsd"] === "number"
          ? g["maxSpendUsd"]
          : 0,
    ...(typeof g["baseBranch"] === "string" && g["baseBranch"]
      ? { baseBranch: g["baseBranch"] }
      : {}),
    ...(typeof g["baseHeadSha"] === "string" && g["baseHeadSha"]
      ? { baseHeadSha: g["baseHeadSha"] }
      : {}),
    ...(typeof g["verifiedCommitSha"] === "string"
      ? { verifiedCommitSha: g["verifiedCommitSha"] }
      : typeof fv?.["commitSha"] === "string"
        ? { verifiedCommitSha: fv["commitSha"] }
        : {}),
    ...(typeof g["worktreeBranch"] === "string" && g["worktreeBranch"]
      ? { worktreeBranch: g["worktreeBranch"] }
      : {}),
    ...(typeof g["verificationPassed"] === "boolean"
      ? { verificationPassed: g["verificationPassed"] }
      : typeof fv?.["passed"] === "boolean"
        ? { verificationPassed: fv["passed"] }
        : {}),
    ...(typeof g["verificationSummary"] === "string"
      ? { verificationSummary: g["verificationSummary"] }
      : typeof fv?.["summary"] === "string"
        ? { verificationSummary: fv["summary"] }
        : {}),
    steps,
    updatedAt:
      typeof g["updatedAt"] === "string"
        ? g["updatedAt"]
        : new Date().toISOString(),
  };
}

export function MissionControlView({
  embedded = false,
  onOpenConversation,
  onOpenChats,
}: MissionControlViewProps) {
  useRegionalPreferences();
  const [snapshot, setSnapshot] = useState<MissionControlSnapshotView>({
    campaigns: [],
  });
  const [resourceDetails, setResourceDetails] =
    useState<LocalResourceStatusGlobalView | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);
  const [diffByGoal, setDiffByGoal] = useState<
    Readonly<Record<string, MissionControlDiffView>>
  >({});
  const [diffLoading, setDiffLoading] = useState(false);

  const loadSnapshot = useCallback(async () => {
    try {
      const orch = window.teyrin?.orchestrate;
      let nextSnapshot: MissionControlSnapshotView = { campaigns: [] };
      if (orch?.getMissionControlSnapshot) {
        nextSnapshot = await orch.getMissionControlSnapshot();
      } else if (orch?.listGoalRuns) {
        const rawRuns = await orch.listGoalRuns();
        nextSnapshot = {
          campaigns: rawRuns
            .map(normalizeGoalRunFallback)
            .filter(
              (item): item is MissionControlCampaignView => item !== null,
            ),
        };
      }
      setSnapshot(nextSnapshot);
      const localRes = await window.teyrin?.localResources
        ?.status?.()
        .catch(() => null);
      if (localRes) {
        setResourceDetails(localRes);
      }
      setSelectedGoalId((prev) => {
        if (prev && nextSnapshot.campaigns.some((c) => c.goalRunId === prev)) {
          return prev;
        }
        return nextSnapshot.campaigns[0]?.goalRunId ?? null;
      });
    } catch (error) {
      setErrorBanner(errorMessage(error, "The team runs could not be loaded."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSnapshot();
    const unsubscribe = window.teyrin?.orchestrate?.onGoalChanged?.(() => {
      void loadSnapshot();
    });
    const timer = window.setInterval(() => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      void loadSnapshot();
    }, 5_000);
    return () => {
      unsubscribe?.();
      window.clearInterval(timer);
    };
  }, [loadSnapshot]);

  const selectedCampaign = useMemo(
    () =>
      snapshot.campaigns.find((c) => c.goalRunId === selectedGoalId) ??
      snapshot.campaigns[0] ??
      null,
    [selectedGoalId, snapshot.campaigns],
  );

  useEffect(() => {
    if (!selectedCampaign) {
      setSelectedStepId(null);
      return;
    }
    setSelectedStepId((prev) => {
      if (prev && selectedCampaign.steps.some((s) => s.stepId === prev)) {
        return prev;
      }
      return selectedCampaign.steps[0]?.stepId ?? null;
    });
  }, [selectedCampaign]);

  const selectedStep = useMemo(
    () =>
      selectedCampaign?.steps.find((s) => s.stepId === selectedStepId) ??
      selectedCampaign?.steps[0] ??
      null,
    [selectedCampaign, selectedStepId],
  );

  const dag = useMemo(
    () => computeStepDagLayout(selectedCampaign?.steps ?? []),
    [selectedCampaign],
  );

  const activeDiff = selectedCampaign
    ? diffByGoal[selectedCampaign.goalRunId]
    : undefined;

  async function runStepControl(
    action: "pause" | "resume" | "retry" | "cancel",
    step: MissionControlStepView,
  ) {
    if (!selectedCampaign) return;
    const orch = window.teyrin?.orchestrate;
    if (!orch) return;
    setErrorBanner(null);
    setSuccessBanner(null);
    setBusyAction(`${action}:${step.stepId}`);
    try {
      if (action === "pause") {
        await orch.pauseParallelStep?.({
          goalRunId: selectedCampaign.goalRunId,
          stepId: step.stepId,
          reason: "Paused by the owner.",
        });
      } else if (action === "resume") {
        await orch.resumeParallelStep?.({
          goalRunId: selectedCampaign.goalRunId,
          stepId: step.stepId,
        });
      } else if (action === "retry") {
        await orch.retryParallelStep?.({
          goalRunId: selectedCampaign.goalRunId,
          stepId: step.stepId,
        });
      } else {
        await orch.cancelParallelStep?.({
          goalRunId: selectedCampaign.goalRunId,
          stepId: step.stepId,
          reason: "Cancelled by the owner.",
        });
      }
      setSuccessBanner(`Step "${step.title}" ${action} requested.`);
      await loadSnapshot();
    } catch (error) {
      setErrorBanner(
        errorMessage(error, `Could not ${action} step "${step.title}".`),
      );
    } finally {
      setBusyAction(null);
    }
  }

  async function runCampaignControl(action: "pause" | "resume" | "stop") {
    if (!selectedCampaign) return;
    const orch = window.teyrin?.orchestrate;
    if (!orch) return;
    setErrorBanner(null);
    setSuccessBanner(null);
    setBusyAction(`campaign:${action}`);
    try {
      if (action === "pause") {
        await orch.pauseGoalRun?.(selectedCampaign.goalRunId);
      } else if (action === "resume") {
        await orch.resumeGoalRun?.(selectedCampaign.goalRunId);
      } else {
        await orch.stopGoalRun?.(selectedCampaign.goalRunId);
      }
      setSuccessBanner(`Campaign ${action} requested.`);
      await loadSnapshot();
    } catch (error) {
      setErrorBanner(errorMessage(error, `Could not ${action} this campaign.`));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleInspectDiff() {
    if (!selectedCampaign) return;
    const orch = window.teyrin?.orchestrate;
    if (!orch) return;
    setErrorBanner(null);
    setDiffLoading(true);
    try {
      let result: MissionControlDiffView;
      if (orch.getGoalDiff) {
        result = await orch.getGoalDiff(selectedCampaign.goalRunId);
      } else if (orch.review) {
        const review = await orch.review({
          workPackageId: selectedCampaign.goalRunId,
          goalRunId: selectedCampaign.goalRunId,
        });
        result = {
          goalRunId: selectedCampaign.goalRunId,
          ...(selectedCampaign.baseHeadSha
            ? { baseHeadSha: selectedCampaign.baseHeadSha }
            : {}),
          ...(selectedCampaign.verifiedCommitSha
            ? { verifiedCommitSha: selectedCampaign.verifiedCommitSha }
            : {}),
          files: [],
          diffText: review.text,
          truncated: review.truncated,
        };
      } else {
        throw new Error("Diff inspection is unavailable.");
      }
      setDiffByGoal((prev) => ({
        ...prev,
        [selectedCampaign.goalRunId]: result,
      }));
    } catch (error) {
      setErrorBanner(errorMessage(error, "Could not load worktree diff."));
    } finally {
      setDiffLoading(false);
    }
  }

  async function handleDiscardCampaign(goalRunId: string) {
    const orch = window.teyrin?.orchestrate;
    if (!orch?.dismissGoalRun) return;
    setErrorBanner(null);
    setSuccessBanner(null);
    setBusyAction(`discard:${goalRunId}`);
    try {
      await orch.dismissGoalRun(goalRunId);
      setSuccessBanner("Run discarded.");
      await loadSnapshot();
    } catch (error) {
      setErrorBanner(errorMessage(error, "Could not discard this run."));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleApproveMerge() {
    if (!selectedCampaign) return;
    const orch = window.teyrin?.orchestrate;
    if (!orch?.mergeVerifiedGoal) return;
    setErrorBanner(null);
    setSuccessBanner(null);
    setBusyAction("merge");
    try {
      await orch.mergeVerifiedGoal(selectedCampaign.goalRunId);
      setSuccessBanner(
        `Merged verified commit ${shortSha(selectedCampaign.verifiedCommitSha)} into ${selectedCampaign.baseBranch ?? "base branch"}.`,
      );
      await loadSnapshot();
    } catch (error) {
      setErrorBanner(errorMessage(error, "Could not merge verified commit."));
    } finally {
      setBusyAction(null);
    }
  }

  const pressure = snapshot.resourcePressure;
  const pressureLevel =
    pressure?.pressureLevel ?? resourceDetails?.pressureLevel ?? "normal";
  const highSwap = pressure?.highSwap ?? resourceDetails?.highSwap ?? false;
  const heavyBuildActive =
    pressure?.heavyBuildActive ?? resourceDetails?.heavyBuildActive ?? false;
  const loadedModelId =
    pressure?.loadedModelId ?? resourceDetails?.loadedModel?.modelId;
  const maxLocalConcurrent =
    pressure?.maxLocalConcurrent ??
    (pressureLevel === "critical" || heavyBuildActive
      ? 0
      : pressureLevel === "warn" || highSwap
        ? 1
        : 2);

  const canApproveMerge = Boolean(
    selectedCampaign &&
    selectedCampaign.status === "awaiting_merge_approval" &&
    selectedCampaign.verificationPassed === true &&
    selectedCampaign.verifiedCommitSha,
  );

  const spentRatio =
    selectedCampaign && selectedCampaign.budgetUsd > 0
      ? Math.min(
          100,
          (selectedCampaign.spentUsd / selectedCampaign.budgetUsd) * 100,
        )
      : 0;
  const reservedRatio =
    selectedCampaign && selectedCampaign.budgetUsd > 0
      ? Math.min(
          100 - spentRatio,
          (selectedCampaign.reservedUsd / selectedCampaign.budgetUsd) * 100,
        )
      : 0;

  if (embedded && !errorBanner && snapshot.campaigns.length === 0) {
    return (
      <p className="muted" data-testid="mission-control-empty-embedded">
        No coding team runs right now.
      </p>
    );
  }

  return (
    <section
      aria-label="Team runs"
      className={
        embedded
          ? "mission-control mission-control--embedded"
          : "mission-control"
      }
      data-testid="mission-control-view"
    >
      <header className="mission-control__header">
        <div className="mission-control__title-group">
          {embedded ? (
            <h2 className="mission-control__title">Running now</h2>
          ) : (
            <>
              <h1 className="mission-control__title">Team runs</h1>
              <p className="mission-control__subtitle">
                Several workers on one job, and anything they need you to
                approve.
              </p>
            </>
          )}
        </div>
        <div className="mission-control__header-actions">
          <button
            className="secondary-button"
            disabled={loading}
            onClick={() => void loadSnapshot()}
            type="button"
          >
            <Icon name="refresh" />
            <span>Refresh</span>
          </button>
        </div>
      </header>

      <div
        aria-label="Local resource pressure"
        className="mission-control__resource-strip"
        data-testid="mission-control-resource-strip"
      >
        <div className="mission-control__resource-item">
          <span className="mission-control__resource-label">Memory:</span>
          <span className={statusPillTone(pressureLevel)}>
            {formatStatusLabel(pressureLevel)}
          </span>
        </div>
        <div className="mission-control__resource-item">
          <span className="mission-control__resource-label">Swap:</span>
          <span className="mission-control__resource-value">
            {highSwap ? "High swap" : "Normal"}
            {resourceDetails?.swapUsedMb !== undefined
              ? ` (${Math.round(resourceDetails.swapUsedMb)} MB)`
              : ""}
          </span>
        </div>
        <div className="mission-control__resource-item">
          <span className="mission-control__resource-label">Local slots:</span>
          <span className="mission-control__resource-value">
            {maxLocalConcurrent} max concurrent
          </span>
        </div>
        {loadedModelId && (
          <div className="mission-control__resource-item">
            <span className="mission-control__resource-label">
              Loaded model:
            </span>
            <span className="mission-control__resource-value mission-control__mono">
              {loadedModelId}
            </span>
          </div>
        )}
        {heavyBuildActive && (
          <span className="mission-control__pill mission-control__pill--warning">
            Heavy build active
          </span>
        )}
      </div>

      {errorBanner && (
        <div className="mission-control__banner" role="alert">
          <span>{errorBanner}</span>
          <button
            aria-label="Dismiss error"
            className="icon-button icon-button--sm"
            onClick={() => setErrorBanner(null)}
            type="button"
          >
            <Icon name="close" />
          </button>
        </div>
      )}

      {successBanner && (
        <div
          className="mission-control__banner mission-control__banner--success"
          role="status"
        >
          <span>{successBanner}</span>
          <button
            aria-label="Dismiss status"
            className="icon-button icon-button--sm"
            onClick={() => setSuccessBanner(null)}
            type="button"
          >
            <Icon name="close" />
          </button>
        </div>
      )}

      {!loading && snapshot.campaigns.length === 0 ? (
        <div
          className="mission-control__empty"
          data-testid="mission-control-empty"
        >
          <h2 className="mission-control__empty-title">No team runs yet</h2>
          <p className="mission-control__empty-body">
            In a chat with a folder, choose Orchestrate for a big job. Teyrin
            splits it between several workers, and you follow them here.
          </p>
          {onOpenChats && (
            <button
              className="primary-button"
              onClick={onOpenChats}
              type="button"
            >
              Go to Chats
            </button>
          )}
        </div>
      ) : (
        <div className="mission-control__layout">
          <aside
            aria-label="Campaigns"
            className="mission-control__campaigns"
            data-testid="mission-control-campaign-list"
          >
            <h2 className="mission-control__section-label">
              Campaigns ({snapshot.campaigns.length})
            </h2>
            {snapshot.campaigns.map((campaign) => {
              const selected =
                campaign.goalRunId === selectedCampaign?.goalRunId;
              const doneSteps = campaign.steps.filter(
                (s) => s.status === "completed",
              ).length;
              return (
                <button
                  aria-pressed={selected}
                  className={
                    selected
                      ? "mission-control__campaign-card mission-control__campaign-card--selected"
                      : "mission-control__campaign-card"
                  }
                  data-testid={`mc-campaign-${campaign.goalRunId}`}
                  key={campaign.goalRunId}
                  onClick={() => setSelectedGoalId(campaign.goalRunId)}
                  type="button"
                >
                  <div className="mission-control__campaign-top">
                    <span className="mission-control__campaign-title">
                      {campaign.title}
                    </span>
                    <span className={statusPillTone(campaign.status)}>
                      {campaign.worktreeMissing
                        ? "Folder removed"
                        : formatStatusLabel(campaign.status)}
                    </span>
                  </div>
                  <div className="mission-control__campaign-meta">
                    <span>
                      Steps {doneSteps}/{campaign.steps.length}
                    </span>
                    <span>
                      Workers {campaign.activeConcurrency}/
                      {campaign.maxConcurrency}
                    </span>
                    <span>
                      {formatUsd(campaign.spentUsd)} /{" "}
                      {formatUsd(campaign.budgetUsd)}
                    </span>
                    {campaign.projectId && <span>{campaign.projectId}</span>}
                  </div>
                </button>
              );
            })}
          </aside>

          {selectedCampaign && (
            <div className="mission-control__detail">
              <div className="mission-control__panel">
                <div className="mission-control__panel-head">
                  <div>
                    <h2 className="mission-control__panel-title">
                      {selectedCampaign.title}
                    </h2>
                    <div className="mission-control__campaign-meta">
                      <span className={statusPillTone(selectedCampaign.status)}>
                        {formatStatusLabel(selectedCampaign.status)}
                      </span>
                      {selectedCampaign.worktreeMissing && (
                        <span className="mission-control__pill mission-control__pill--warning">
                          Folder removed — safe to discard
                        </span>
                      )}
                      <span>
                        Updated {relativeTime(selectedCampaign.updatedAt)}
                      </span>
                      {selectedCampaign.worktreeBranch && (
                        <span className="mission-control__mono">
                          {selectedCampaign.worktreeBranch}
                          {selectedCampaign.baseBranch
                            ? ` → ${selectedCampaign.baseBranch}`
                            : ""}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="mission-control__actions">
                    {selectedCampaign.conversationId && onOpenConversation && (
                      <button
                        className="secondary-button"
                        onClick={() =>
                          onOpenConversation(selectedCampaign.conversationId!)
                        }
                        type="button"
                      >
                        Open chat
                      </button>
                    )}
                    {selectedCampaign.status === "running" && (
                      <button
                        className="secondary-button"
                        disabled={busyAction !== null}
                        onClick={() => void runCampaignControl("pause")}
                        type="button"
                      >
                        Pause run
                      </button>
                    )}
                    {(selectedCampaign.status === "paused" ||
                      selectedCampaign.status === "stalled") && (
                      <button
                        className="secondary-button"
                        disabled={busyAction !== null}
                        onClick={() => void runCampaignControl("resume")}
                        type="button"
                      >
                        Resume run
                      </button>
                    )}
                    {selectedCampaign.status !== "completed" &&
                      selectedCampaign.status !== "cancelled" &&
                      !selectedCampaign.worktreeMissing && (
                        <button
                          className="secondary-button"
                          disabled={busyAction !== null}
                          onClick={() => void runCampaignControl("stop")}
                          type="button"
                        >
                          Stop run
                        </button>
                      )}
                    {selectedCampaign.status !== "running" &&
                      selectedCampaign.status !== "verifying" &&
                      selectedCampaign.status !== "planning" &&
                      window.teyrin?.orchestrate?.dismissGoalRun && (
                        <button
                          className="text-button"
                          data-testid="mc-discard-btn"
                          disabled={busyAction !== null}
                          onClick={() =>
                            void handleDiscardCampaign(
                              selectedCampaign.goalRunId,
                            )
                          }
                          type="button"
                        >
                          {busyAction ===
                          `discard:${selectedCampaign.goalRunId}`
                            ? "Discarding…"
                            : "Discard"}
                        </button>
                      )}
                  </div>
                </div>

                <div className="mission-control__metrics-grid">
                  <div className="mission-control__metric">
                    <span className="mission-control__metric-label">
                      Budget (spent / reserved / cap)
                    </span>
                    <span className="mission-control__metric-value">
                      {formatUsd(selectedCampaign.spentUsd)} /{" "}
                      {formatUsd(selectedCampaign.reservedUsd)} /{" "}
                      {formatUsd(selectedCampaign.budgetUsd)}
                    </span>
                    <div
                      aria-hidden="true"
                      className="mission-control__budget-track"
                    >
                      <div
                        className="mission-control__budget-spent"
                        style={{ width: `${spentRatio}%` }}
                      />
                      <div
                        className="mission-control__budget-reserved"
                        style={{ width: `${reservedRatio}%` }}
                      />
                    </div>
                  </div>
                  <div className="mission-control__metric">
                    <span className="mission-control__metric-label">
                      Parallel concurrency
                    </span>
                    <span className="mission-control__metric-value">
                      {selectedCampaign.activeConcurrency} active /{" "}
                      {selectedCampaign.maxConcurrency} max
                    </span>
                    <span className="mission-control__metric-sub">
                      {selectedCampaign.steps.length} total step
                      {selectedCampaign.steps.length === 1 ? "" : "s"}
                    </span>
                  </div>
                  <div className="mission-control__metric">
                    <span className="mission-control__metric-label">
                      Verification
                    </span>
                    <span className="mission-control__metric-value">
                      {selectedCampaign.verificationPassed === true
                        ? "Passed"
                        : selectedCampaign.verificationPassed === false
                          ? "Failed"
                          : "Pending"}
                    </span>
                    <span className="mission-control__metric-sub mission-control__mono">
                      {selectedCampaign.verifiedCommitSha
                        ? `SHA ${shortSha(selectedCampaign.verifiedCommitSha)}`
                        : selectedCampaign.baseHeadSha
                          ? `Base ${shortSha(selectedCampaign.baseHeadSha)}`
                          : "No verified commit yet"}
                    </span>
                  </div>
                </div>

                {selectedCampaign.verificationSummary && (
                  <p className="mission-control__note">
                    {selectedCampaign.verificationSummary}
                  </p>
                )}

                {canApproveMerge && !selectedCampaign.worktreeMissing && (
                  <div
                    className="mission-control__merge-bar"
                    data-testid="mc-merge-approval-bar"
                  >
                    <div className="mission-control__merge-info">
                      <strong>Verified commit ready to merge</strong>
                      <span className="mission-control__mono">
                        {selectedCampaign.worktreeBranch ?? "worktree"} →{" "}
                        {selectedCampaign.baseBranch ?? "main"} · Exact SHA:{" "}
                        {selectedCampaign.verifiedCommitSha}
                      </span>
                    </div>
                    <button
                      className="primary-button"
                      data-testid="mc-approve-merge-btn"
                      disabled={busyAction !== null}
                      onClick={() => void handleApproveMerge()}
                      type="button"
                    >
                      {busyAction === "merge"
                        ? "Merging…"
                        : `Approve merge (${shortSha(selectedCampaign.verifiedCommitSha)})`}
                    </button>
                  </div>
                )}
              </div>

              <div className="mission-control__panel">
                <div className="mission-control__panel-head">
                  <h3 className="mission-control__panel-title">
                    Worker dependency graph
                  </h3>
                  <span className="mission-control__metric-sub">
                    Click any worker node to inspect diagnostics and controls
                  </span>
                </div>
                <div
                  className="mission-control__dag-scroll"
                  data-testid="mc-dependency-graph"
                >
                  <div
                    className="mission-control__dag-canvas"
                    style={{
                      width: `${dag.width}px`,
                      height: `${dag.height}px`,
                    }}
                  >
                    <svg
                      aria-hidden="true"
                      className="mission-control__dag-svg"
                      height={dag.height}
                      width={dag.width}
                    >
                      <defs>
                        <marker
                          id="mc-arrow"
                          markerHeight="8"
                          markerWidth="8"
                          orient="auto"
                          refX="7"
                          refY="4"
                        >
                          <path
                            d="M 0 1 L 7 4 L 0 7 z"
                            fill="var(--teyrin-border-strong)"
                          />
                        </marker>
                      </defs>
                      {dag.edges.map((edge) => {
                        const active =
                          selectedStep?.stepId === edge.fromId ||
                          selectedStep?.stepId === edge.toId;
                        return (
                          <path
                            className={
                              active
                                ? "mission-control__dag-edge mission-control__dag-edge--active"
                                : "mission-control__dag-edge"
                            }
                            d={edge.path}
                            key={edge.id}
                            markerEnd="url(#mc-arrow)"
                          />
                        );
                      })}
                    </svg>

                    {dag.nodes.map(({ step, x, y }) => {
                      const isSelected = selectedStep?.stepId === step.stepId;
                      const statusClass =
                        step.status === "running"
                          ? "mission-control__dag-node--running"
                          : step.status === "completed"
                            ? "mission-control__dag-node--completed"
                            : step.status === "failed"
                              ? "mission-control__dag-node--failed"
                              : step.status === "paused"
                                ? "mission-control__dag-node--paused"
                                : "";
                      return (
                        <button
                          aria-pressed={isSelected}
                          className={`mission-control__dag-node ${statusClass} ${isSelected ? "mission-control__dag-node--selected" : ""}`}
                          data-testid={`mc-dag-node-${step.stepId}`}
                          key={step.stepId}
                          onClick={() => setSelectedStepId(step.stepId)}
                          style={{
                            left: `${x}px`,
                            top: `${y}px`,
                            width: `${NODE_WIDTH}px`,
                            height: `${NODE_HEIGHT}px`,
                          }}
                          type="button"
                        >
                          <div className="mission-control__dag-node-head">
                            <span
                              className="mission-control__dag-node-title"
                              title={step.title}
                            >
                              {step.title}
                            </span>
                            <span className={statusPillTone(step.status)}>
                              {formatStatusLabel(step.status)}
                            </span>
                          </div>
                          <div className="mission-control__dag-node-meta">
                            {step.health && (
                              <span className={statusPillTone(step.health)}>
                                {step.health}
                              </span>
                            )}
                            {step.engine && <span>{step.engine}</span>}
                            {step.modelId && (
                              <span className="mission-control__mono">
                                {step.modelId}
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {selectedStep && (
                <div
                  className="mission-control__panel"
                  data-testid="mc-step-inspector"
                >
                  <div className="mission-control__panel-head">
                    <div>
                      <h3 className="mission-control__panel-title">
                        Worker: {selectedStep.title}
                      </h3>
                      <div className="mission-control__campaign-meta">
                        <span className={statusPillTone(selectedStep.status)}>
                          {formatStatusLabel(selectedStep.status)}
                        </span>
                        {selectedStep.health && (
                          <span className={statusPillTone(selectedStep.health)}>
                            Health: {selectedStep.health}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="mission-control__actions">
                      <button
                        className="secondary-button"
                        data-testid="mc-step-pause-btn"
                        disabled={
                          busyAction !== null ||
                          (selectedStep.status !== "running" &&
                            selectedStep.status !== "pending")
                        }
                        onClick={() =>
                          void runStepControl("pause", selectedStep)
                        }
                        type="button"
                      >
                        Pause
                      </button>
                      <button
                        className="secondary-button"
                        data-testid="mc-step-resume-btn"
                        disabled={
                          busyAction !== null ||
                          selectedStep.status !== "paused"
                        }
                        onClick={() =>
                          void runStepControl("resume", selectedStep)
                        }
                        type="button"
                      >
                        Resume
                      </button>
                      <button
                        className="secondary-button"
                        data-testid="mc-step-retry-btn"
                        disabled={
                          busyAction !== null ||
                          (selectedStep.status !== "failed" &&
                            selectedStep.status !== "cancelled" &&
                            selectedStep.status !== "paused")
                        }
                        onClick={() =>
                          void runStepControl("retry", selectedStep)
                        }
                        type="button"
                      >
                        Retry
                      </button>
                      <button
                        className="secondary-button"
                        data-testid="mc-step-cancel-btn"
                        disabled={
                          busyAction !== null ||
                          selectedStep.status === "completed" ||
                          selectedStep.status === "cancelled"
                        }
                        onClick={() =>
                          void runStepControl("cancel", selectedStep)
                        }
                        type="button"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>

                  <div className="mission-control__inspector-grid">
                    <div className="mission-control__inspector-field">
                      <span className="mission-control__inspector-key">
                        Role
                      </span>
                      <span className="mission-control__inspector-val">
                        {selectedStep.workerRole ?? "worker"}
                      </span>
                    </div>
                    <div className="mission-control__inspector-field">
                      <span className="mission-control__inspector-key">
                        Model / Provider
                      </span>
                      <span className="mission-control__inspector-val mission-control__mono">
                        {[selectedStep.providerId, selectedStep.modelId]
                          .filter(Boolean)
                          .join(" / ") || "Auto"}
                      </span>
                    </div>
                    <div className="mission-control__inspector-field">
                      <span className="mission-control__inspector-key">
                        Engine
                      </span>
                      <span className="mission-control__inspector-val">
                        {selectedStep.engine ?? "native"}
                      </span>
                    </div>
                    <div className="mission-control__inspector-field">
                      <span className="mission-control__inspector-key">
                        Branch / Commit
                      </span>
                      <span className="mission-control__inspector-val mission-control__mono">
                        {selectedStep.branch ?? "—"}
                        {selectedStep.commitSha
                          ? ` (${shortSha(selectedStep.commitSha)})`
                          : ""}
                      </span>
                    </div>
                    {selectedStep.dependencies &&
                      selectedStep.dependencies.length > 0 && (
                        <div className="mission-control__inspector-field">
                          <span className="mission-control__inspector-key">
                            Dependencies
                          </span>
                          <span className="mission-control__inspector-val mission-control__mono">
                            {selectedStep.dependencies.join(", ")}
                          </span>
                        </div>
                      )}
                  </div>

                  {selectedStep.progressNote && (
                    <p className="mission-control__note">
                      {selectedStep.progressNote}
                    </p>
                  )}
                  {selectedStep.pausedReason && (
                    <p className="mission-control__note mission-control__note--warning">
                      {selectedStep.pausedReason}
                    </p>
                  )}
                </div>
              )}

              <div className="mission-control__panel">
                <div className="mission-control__panel-head">
                  <h3 className="mission-control__panel-title">
                    Worktree Git diff
                  </h3>
                  <button
                    className="secondary-button"
                    data-testid="mc-inspect-diff-btn"
                    disabled={diffLoading}
                    onClick={() => void handleInspectDiff()}
                    type="button"
                  >
                    {diffLoading
                      ? "Loading diff…"
                      : activeDiff
                        ? "Refresh diff"
                        : "Inspect diff"}
                  </button>
                </div>

                {activeDiff && (
                  <>
                    {activeDiff.files.length > 0 && (
                      <div
                        className="mission-control__diff-files"
                        data-testid="mc-diff-files"
                      >
                        {activeDiff.files.map((file) => (
                          <div
                            className="mission-control__diff-file-row"
                            key={file.path}
                          >
                            <span className="mission-control__mono">
                              {file.path}
                            </span>
                            <span className="mission-control__diff-counts">
                              <span className="mission-control__diff-add">
                                +{file.additions}
                              </span>
                              <span className="mission-control__diff-del">
                                -{file.deletions}
                              </span>
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                    {activeDiff.truncated && (
                      <p className="mission-control__note mission-control__note--warning">
                        Diff output was bounded to 64 KiB and secret values were
                        scrubbed.
                      </p>
                    )}
                    <pre
                      className="mission-control__diff-pre"
                      data-testid="mc-diff-preview"
                    >
                      {(activeDiff.diffText || "No uncommitted changes.")
                        .split("\n")
                        .map((line, index) => {
                          const cls = line.startsWith("+")
                            ? "mission-control__diff-line mission-control__diff-line--add"
                            : line.startsWith("-")
                              ? "mission-control__diff-line mission-control__diff-line--del"
                              : line.startsWith("@@")
                                ? "mission-control__diff-line mission-control__diff-line--hunk"
                                : "mission-control__diff-line";
                          return (
                            <span className={cls} key={index}>
                              {line}
                            </span>
                          );
                        })}
                    </pre>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}
      <BuildReleasePanel />
    </section>
  );
}
