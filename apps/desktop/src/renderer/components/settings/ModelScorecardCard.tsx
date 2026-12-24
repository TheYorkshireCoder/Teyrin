import { useEffect, useMemo, useState } from "react";

import { errorMessage, formatFriendlyProviderLabel } from "../../types/app";
import { Switch } from "../Switch";
import { SettingRow } from "./SettingRow";

const RATE_LIMIT_DECAY_WINDOW_MS = 48 * 60 * 60 * 1_000;

interface ExtendedScorecardRow extends ModelScorecardSummaryRowView {
  readonly lastRateLimitFailureAt?: string;
  readonly rateLimitFailures?: number;
}

function formatAvgSpeed(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatTotalCost(usd: number, unpricedRequests = 0): string {
  if (!Number.isFinite(usd) || usd <= 0) {
    return unpricedRequests > 0 ? "Unknown" : "$0";
  }
  const formatted = usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
  return unpricedRequests > 0 ? `${formatted}+` : formatted;
}

function ratingPillClass(rating: ModelScorecardRatingView): string {
  switch (rating) {
    case "Great value":
    case "Reliable":
      return "pill pill--success";
    case "Fast":
      return "pill pill--accent";
    case "Mixed":
      return "pill pill--warning";
    case "Needs attention":
      return "pill pill--danger";
  }
}

function resolveEffectiveRating(row: ExtendedScorecardRow): {
  readonly decayedRecovered: boolean;
  readonly rating: ModelScorecardRatingView;
} {
  if (row.rating !== "Needs attention") {
    return { decayedRecovered: false, rating: row.rating };
  }
  const nowMs = Date.now();
  const rateLimitAtMs = row.lastRateLimitFailureAt
    ? Date.parse(row.lastRateLimitFailureAt)
    : Number.NaN;
  const rateLimitExpired =
    Number.isFinite(rateLimitAtMs) &&
    nowMs - rateLimitAtMs >= RATE_LIMIT_DECAY_WINDOW_MS;
  const lastUsedMs = Date.parse(row.lastUsedAt);
  const staleWithoutRecentIssue =
    Number.isFinite(lastUsedMs) &&
    nowMs - lastUsedMs >= RATE_LIMIT_DECAY_WINDOW_MS &&
    row.reliabilityPct >= 70;

  if (rateLimitExpired || staleWithoutRecentIssue) {
    return {
      decayedRecovered: true,
      rating: row.reliabilityPct >= 85 ? "Reliable" : "Mixed",
    };
  }
  return { decayedRecovered: false, rating: row.rating };
}

export interface ModelScorecardCardProps {
  readonly refreshKey?: string;
}

export function ModelScorecardCard({ refreshKey }: ModelScorecardCardProps) {
  const [rows, setRows] = useState<readonly ExtendedScorecardRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [resetting, setResetting] = useState(false);
  const [evalPolicy, setEvalPolicy] = useState<{
    readonly enabled: boolean;
    readonly maxCycleBudgetUsd: number;
    readonly maxWeeklyBudgetUsd: number;
  } | null>(null);
  const [evaluating, setEvaluating] = useState(false);
  const [optimizing, setOptimizing] = useState(false);
  const [externalPriors, setExternalPriors] =
    useState<ExternalRoutingPriorsStatusView | null>(null);
  const [refreshingPriors, setRefreshingPriors] = useState(false);
  const [savingAaKey, setSavingAaKey] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const loader = window.teyrin?.models?.scorecard;
    const policyLoader = window.teyrin?.models?.evalPolicy?.get;
    const priorsLoader = window.teyrin?.models?.externalPriors?.get;
    if (!loader) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void Promise.all([
      loader(),
      policyLoader ? policyLoader().catch(() => null) : Promise.resolve(null),
      priorsLoader ? priorsLoader().catch(() => null) : Promise.resolve(null),
    ])
      .then(([list, loadedPolicy, loadedPriors]) => {
        if (!active) return;
        setRows((list ?? []) as readonly ExtendedScorecardRow[]);
        if (loadedPolicy) setEvalPolicy(loadedPolicy);
        if (loadedPriors) setExternalPriors(loadedPriors);
      })
      .catch(() => {
        if (active) setRows([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  // A model Teyrin only tried out by itself has no record worth judging yet.
  const used = useMemo(() => rows.filter((row) => row.requests > 0), [rows]);
  const triedOnly = rows.length - used.length;

  const summary = useMemo(() => {
    if (used.length === 0) return null;
    let totalRequests = 0;
    let weightedReliability = 0;
    let totalCostUsd = 0;
    for (const row of used) {
      totalRequests += row.requests;
      weightedReliability += row.reliabilityPct * row.requests;
    }
    for (const row of rows) totalCostUsd += Math.max(0, row.totalCostUsd);
    return {
      avgReliability: Math.max(
        0,
        Math.min(100, Math.round(weightedReliability / totalRequests)),
      ),
      totalCostUsd,
      totalRequests,
    };
  }, [rows, used]);

  async function handleReset() {
    const resetFn = window.teyrin?.models?.resetScorecard;
    if (!resetFn) return;
    setResetting(true);
    setFeedback(null);
    try {
      await resetFn();
      setRows([]);
      setFeedback("Cleared.");
    } catch (error) {
      setFeedback(errorMessage(error, "The results could not be cleared."));
    } finally {
      setResetting(false);
    }
  }

  async function handleToggleAutoEval(enabled: boolean) {
    const setter = window.teyrin?.models?.evalPolicy?.set;
    if (!setter || !evalPolicy) return;
    setFeedback(null);
    try {
      const updated = await setter({ enabled });
      setEvalPolicy(updated);
      setFeedback(
        updated.enabled
          ? "Saved. New models are tried out when they appear."
          : "Saved. New models are not tried out.",
      );
    } catch (error) {
      setFeedback(errorMessage(error, "That could not be saved."));
    }
  }

  async function handleRunEval() {
    const runFn = window.teyrin?.models?.runAutonomousEval;
    if (!runFn) return;
    setEvaluating(true);
    setFeedback(null);
    try {
      const outcome = await runFn({ triggeredBy: "owner" });
      if (window.teyrin?.models?.scorecard) {
        const refreshed = await window.teyrin.models.scorecard();
        setRows((refreshed ?? []) as readonly ExtendedScorecardRow[]);
      }
      if (outcome.candidatesEvaluated.length === 0) {
        setFeedback(
          outcome.skippedReason === "budget_exhausted"
            ? "This week’s limit for trying models is used up."
            : "Nothing new to try. Your models are up to date.",
        );
      } else {
        const count = outcome.candidatesEvaluated.length;
        setFeedback(
          `Tried ${count} ${count === 1 ? "model" : "models"} for ${formatTotalCost(outcome.spentUsd)}.`,
        );
      }
    } catch (error) {
      setFeedback(errorMessage(error, "The models could not be tried."));
    } finally {
      setEvaluating(false);
    }
  }

  async function handleOptimizeRoles() {
    const optimizeFn = window.teyrin?.models?.optimizeRoles;
    if (!optimizeFn) return;
    setOptimizing(true);
    setFeedback(null);
    try {
      const outcome = await optimizeFn();
      const updatedCount = outcome.result.updatedRoles.length;
      const lockedCount = outcome.result.skippedLockedRoles.length;
      setFeedback(
        updatedCount === 0
          ? "Your models already suit their work best."
          : `Changed ${updatedCount} ${updatedCount === 1 ? "choice" : "choices"}.${lockedCount > 0 ? ` Kept the ${lockedCount} you fixed.` : ""}`,
      );
    } catch (error) {
      setFeedback(errorMessage(error, "The choices could not be updated."));
    } finally {
      setOptimizing(false);
    }
  }

  async function handleToggleExternalPriors(enabled: boolean) {
    const setter = window.teyrin?.models?.externalPriors?.setEnabled;
    if (!setter) return;
    setFeedback(null);
    try {
      const updated = await setter({ enabled });
      setExternalPriors(updated);
      setFeedback(
        updated.enabled
          ? "Saved. Public rankings help with models you have not used yet."
          : "Saved. Only your own results are used.",
      );
    } catch (error) {
      setFeedback(errorMessage(error, "That could not be saved."));
    }
  }

  async function handleRefreshExternalPriors() {
    const refreshFn = window.teyrin?.models?.externalPriors?.refresh;
    if (!refreshFn) return;
    setRefreshingPriors(true);
    setFeedback(null);
    try {
      const updated = await refreshFn();
      setExternalPriors(updated);
      setFeedback(
        updated.totalEntries > 0
          ? `Up to date, with ${updated.totalEntries} ${updated.totalEntries === 1 ? "model" : "models"} ranked.`
          : "No rankings yet. Connect OpenRouter or add an Artificial Analysis key.",
      );
    } catch (error) {
      setFeedback(errorMessage(error, "The rankings could not be updated."));
    } finally {
      setRefreshingPriors(false);
    }
  }

  /** remove=false opens Teyrin's secure key window to add or replace it. */
  async function handleAaKey(remove: boolean) {
    const priors = window.teyrin?.models?.externalPriors;
    const action = remove
      ? priors?.removeArtificialAnalysisKey
      : priors?.enterArtificialAnalysisKey;
    if (!action) return;
    setSavingAaKey(true);
    setFeedback(null);
    try {
      const updated = await action();
      setExternalPriors(updated);
      if (remove) {
        setFeedback("Key removed.");
      } else {
        setFeedback("Key saved and rankings updated.");
      }
    } catch (error) {
      setFeedback(errorMessage(error, "The key could not be changed."));
    } finally {
      setSavingAaKey(false);
    }
  }

  const models = window.teyrin?.models;
  const rankings = externalPriors
    ? [
        externalPriors.sources.openRouterRankings.status === "ok" &&
          `${externalPriors.sources.openRouterRankings.count ?? 0} from OpenRouter`,
        externalPriors.sources.artificialAnalysis.status === "ok" &&
          `${externalPriors.sources.artificialAnalysis.count ?? 0} from Artificial Analysis`,
      ].filter(Boolean)
    : [];

  return (
    <section aria-labelledby="model-scorecard-heading" className="state-card">
      <SettingRow
        detail="From your own chats and jobs. These figures stay on this computer."
        heading
        id="model-scorecard-heading"
        title="How your models are doing"
      />

      {summary && (
        <dl className="figures">
          <div>
            <dt>Requests</dt>
            <dd>{summary.totalRequests.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Went well</dt>
            <dd>{summary.avgReliability}%</dd>
          </div>
          <div>
            <dt>Spent</dt>
            <dd>{formatTotalCost(summary.totalCostUsd)}</dd>
          </div>
        </dl>
      )}

      {!loading && used.length === 0 ? (
        <p className="route-copy">
          Nothing yet. Speed, reliability and cost appear here once you have
          used Teyrin for a while.
        </p>
      ) : used.length > 0 ? (
        <div className="scorecard-table-wrap">
          <table className="scorecard-table">
            <thead>
              <tr>
                <th scope="col">Model</th>
                <th scope="col">Used</th>
                <th scope="col">Went well</th>
                <th scope="col">Usual time</th>
                <th scope="col">Cost</th>
                <th scope="col">Verdict</th>
              </tr>
            </thead>
            <tbody>
              {used.map((row) => {
                const { decayedRecovered, rating } =
                  resolveEffectiveRating(row);
                const checked =
                  (row.verifiedPasses ?? 0) + (row.verifiedFailures ?? 0);
                const redone = row.retries + row.regenerations + row.undos;
                const notes = [
                  checked > 0 &&
                    `${row.verifiedPasses ?? 0} of ${checked} checked jobs passed`,
                  redone > 0 &&
                    `${redone} ${redone === 1 ? "answer" : "answers"} redone or undone`,
                  (row.scopeViolations ?? 0) > 0 &&
                    `tried to go outside its folder ${row.scopeViolations} ${row.scopeViolations === 1 ? "time" : "times"}`,
                  decayedRecovered && "an older problem has cleared",
                ].filter(Boolean);
                return (
                  <tr
                    key={`${row.providerId}:${row.modelId}:${row.engineId ?? "native"}`}
                  >
                    <td>
                      <div className="scorecard-model-cell">
                        <strong>{row.modelLabel}</strong>
                        <span className="scorecard-model-meta">
                          {[
                            formatFriendlyProviderLabel(row.providerId),
                            ...notes,
                          ].join(" · ")}
                        </span>
                      </div>
                    </td>
                    <td className="scorecard-num">{row.requests}</td>
                    <td className="scorecard-num">
                      {Math.max(
                        0,
                        Math.min(100, Math.round(row.reliabilityPct)),
                      )}
                      %
                    </td>
                    <td className="scorecard-num">
                      {formatAvgSpeed(row.avgLatencyMs)}
                    </td>
                    <td className="scorecard-num">
                      {formatTotalCost(
                        row.totalCostUsd,
                        row.unpricedRequests ?? 0,
                      )}
                    </td>
                    <td>
                      <span className={ratingPillClass(rating)}>{rating}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
      {triedOnly > 0 && (
        <p className="route-copy">
          Teyrin has also tried out {triedOnly}{" "}
          {triedOnly === 1 ? "model" : "models"} you have not used yet.
        </p>
      )}

      {(evalPolicy || externalPriors || rows.length > 0) && (
        <details className="more-options">
          <summary>Trying new models</summary>
          {evalPolicy && (
            <SettingRow
              detail={`Gives each new model a few short tests, for up to $${evalPolicy.maxCycleBudgetUsd.toFixed(2)} a time and $${evalPolicy.maxWeeklyBudgetUsd.toFixed(2)} a week.`}
              title="Try new models when they appear"
            >
              {models?.runAutonomousEval && (
                <button
                  className="secondary-button"
                  disabled={evaluating || optimizing}
                  onClick={() => void handleRunEval()}
                  type="button"
                >
                  {evaluating ? "Trying…" : "Try now"}
                </button>
              )}
              <Switch
                checked={evalPolicy.enabled}
                label="Try new models when they appear"
                onChange={(enabled) => void handleToggleAutoEval(enabled)}
              />
            </SettingRow>
          )}
          {evalPolicy && models?.optimizeRoles && (
            <SettingRow
              detail="Gives each kind of work to the model that has done it best."
              title="Match models to work"
            >
              <button
                className="secondary-button"
                disabled={evaluating || optimizing}
                onClick={() => void handleOptimizeRoles()}
                type="button"
              >
                {optimizing ? "Matching…" : "Match now"}
              </button>
            </SettingRow>
          )}
          {externalPriors && (
            <SettingRow
              detail={`Helps choose between models you have not used yet.${rankings.length > 0 ? ` ${rankings.join(", ")}.` : ""}`}
              title="Use public rankings"
            >
              {models?.externalPriors?.refresh && (
                <button
                  className="secondary-button"
                  disabled={refreshingPriors || savingAaKey}
                  onClick={() => void handleRefreshExternalPriors()}
                  type="button"
                >
                  {refreshingPriors ? "Updating…" : "Update"}
                </button>
              )}
              <Switch
                checked={externalPriors.enabled}
                label="Use public rankings"
                onChange={(enabled) => void handleToggleExternalPriors(enabled)}
              />
            </SettingRow>
          )}
          {externalPriors &&
            models?.externalPriors?.enterArtificialAnalysisKey && (
              <SettingRow
                detail="A free key adds more rankings. You enter it in a separate, secure window."
                title="Artificial Analysis key"
              >
                {externalPriors.hasArtificialAnalysisKey && (
                  <button
                    className="text-button"
                    disabled={savingAaKey}
                    onClick={() => void handleAaKey(true)}
                    type="button"
                  >
                    Remove
                  </button>
                )}
                <button
                  className="secondary-button"
                  disabled={savingAaKey}
                  onClick={() => void handleAaKey(false)}
                  type="button"
                >
                  {savingAaKey
                    ? "Saving…"
                    : externalPriors.hasArtificialAnalysisKey
                      ? "Replace"
                      : "Add key"}
                </button>
              </SettingRow>
            )}
          {rows.length > 0 && models?.resetScorecard && (
            <SettingRow
              detail="Forgets the figures above and starts counting again."
              title="Start again"
            >
              <button
                className="secondary-button"
                disabled={resetting}
                onClick={() => void handleReset()}
                type="button"
              >
                {resetting ? "Clearing…" : "Clear results"}
              </button>
            </SettingRow>
          )}
        </details>
      )}

      {feedback && (
        <p className="memory-feedback" role="status">
          {feedback}
        </p>
      )}
    </section>
  );
}
