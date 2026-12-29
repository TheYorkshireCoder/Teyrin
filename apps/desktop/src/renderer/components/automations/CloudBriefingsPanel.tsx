import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";

import { Icon } from "../../components";
import { MarkdownContent } from "../../markdown/MarkdownContent";
import { openSafeExternalUrl } from "../../services/use-chat-helpers";
import { errorMessage, relativeTime } from "../../types/app";
import { Switch } from "../Switch";
import type {
  CloudConnectorsBridge,
  PromotedCloudConnectorItemView,
} from "../settings/CloudConnectorOptInSwitch";

interface CloudBriefingsBridge extends CloudConnectorsBridge {
  readonly deleteCloudBriefing?: (input: {
    readonly id: string;
  }) => Promise<{ readonly deleted: true; readonly ok: true }>;
  readonly listCloudBriefingRuns?: (input?: {
    readonly limit?: number;
  }) => Promise<{ readonly runs: readonly CloudBriefingRunRecordView[] }>;
  readonly listCloudBriefings?: () => Promise<CloudBriefingsListStateView>;
  readonly runCloudBriefingNow?: (input: { readonly id: string }) => Promise<{
    readonly ok: true;
    readonly push: CloudBriefingPushSummaryView;
    readonly run: CloudBriefingRunRecordView;
  }>;
  readonly saveCloudBriefing?: (input: CloudBriefingSaveInputView) => Promise<{
    readonly briefing: CloudBriefingRecordView;
    readonly ok: true;
  }>;
}

const WEEKDAY_LABELS = [
  "Sun",
  "Mon",
  "Tue",
  "Wed",
  "Thu",
  "Fri",
  "Sat",
] as const;

const RUN_STATUS_LABELS: Readonly<
  Record<CloudBriefingRunRecordView["status"], string>
> = {
  completed: "Done",
  failed: "Did not finish",
  partial: "Partial",
  skipped: "Skipped",
};

function runStatusBadgeClass(
  status: CloudBriefingRunRecordView["status"],
): string {
  if (status === "partial") return "tag tag--warning";
  if (status === "failed") return "tag tag--danger";
  if (status === "completed") return "tag tag--accent";
  return "tag";
}

function formatCloudBriefingPausedLabel(pausedReason?: string | null): string {
  const cleaned = typeof pausedReason === "string" ? pausedReason.trim() : "";
  if (!cleaned) return "Paused";
  if (cleaned === "subscription_inactive") {
    return "Paused — subscription inactive (resumes automatically once renewed)";
  }
  return `Paused — ${cleaned.replace(/_/gu, " ")}`;
}

function getCloudBriefingsBridge(): CloudBriefingsBridge | undefined {
  return (
    window.teyrin as { readonly cloudSync?: CloudBriefingsBridge } | undefined
  )?.cloudSync;
}

function getLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function formatTwoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

function parseLocalScheduleInput(
  timeValue: string,
  scheduleKind: CloudBriefingScheduleKindView,
  localDayOfWeek: number,
  timezone: string,
): {
  readonly dayOfWeek?: number;
  readonly hourUtc: number;
  readonly localHour: number;
  readonly localMinute: number;
  readonly minuteUtc: number;
  readonly timezone: string;
} {
  const [rawHour, rawMinute] = timeValue.split(":");
  const parsedHour = Number(rawHour);
  const parsedMinute = Number(rawMinute);
  const localHour =
    Number.isInteger(parsedHour) && parsedHour >= 0 && parsedHour <= 23
      ? parsedHour
      : 8;
  const localMinute =
    Number.isInteger(parsedMinute) && parsedMinute >= 0 && parsedMinute <= 59
      ? parsedMinute
      : 0;
  const ref = new Date();
  if (scheduleKind === "weekly") {
    const delta = localDayOfWeek - ref.getDay();
    ref.setDate(ref.getDate() + delta);
  }
  ref.setHours(localHour, localMinute, 0, 0);
  return {
    ...(scheduleKind === "weekly" ? { dayOfWeek: localDayOfWeek } : {}),
    hourUtc: ref.getUTCHours(),
    localHour,
    localMinute,
    minuteUtc: ref.getUTCMinutes(),
    timezone,
  };
}

function formatCloudBriefingSchedule(
  briefing: CloudBriefingRecordView,
): string {
  const hasExplicitLocal =
    typeof briefing.localHour === "number" &&
    Number.isInteger(briefing.localHour) &&
    typeof briefing.localMinute === "number" &&
    Number.isInteger(briefing.localMinute);

  let timeLabel: string;
  let dayLabel: string;
  if (hasExplicitLocal) {
    timeLabel = `${formatTwoDigits(briefing.localHour!)}:${formatTwoDigits(briefing.localMinute!)}`;
    dayLabel =
      typeof briefing.dayOfWeek === "number" &&
      briefing.dayOfWeek >= 0 &&
      briefing.dayOfWeek <= 6
        ? (WEEKDAY_LABELS[briefing.dayOfWeek] ?? "Mon")
        : "Mon";
  } else {
    const ref = new Date();
    if (
      briefing.scheduleKind === "weekly" &&
      typeof briefing.dayOfWeek === "number" &&
      briefing.dayOfWeek >= 0 &&
      briefing.dayOfWeek <= 6
    ) {
      const delta = briefing.dayOfWeek - ref.getUTCDay();
      ref.setUTCDate(ref.getUTCDate() + delta);
    }
    ref.setUTCHours(briefing.hourUtc, briefing.minuteUtc, 0, 0);
    timeLabel = `${formatTwoDigits(ref.getHours())}:${formatTwoDigits(ref.getMinutes())}`;
    dayLabel = WEEKDAY_LABELS[ref.getDay()] ?? "Mon";
  }

  const tzSuffix = briefing.timezone ? ` (${briefing.timezone})` : "";
  if (briefing.scheduleKind === "daily") {
    return `Every day at ${timeLabel}${tzSuffix}`;
  }
  if (briefing.scheduleKind === "weekdays") {
    return `Weekdays at ${timeLabel}${tzSuffix}`;
  }
  return `Weekly (${dayLabel}) at ${timeLabel}${tzSuffix}`;
}

export function CloudBriefingsPanel() {
  const bridge = getCloudBriefingsBridge();
  const [signedIn, setSignedIn] = useState(false);
  const [briefings, setBriefings] = useState<
    readonly CloudBriefingRecordView[]
  >([]);
  const [runs, setRuns] = useState<readonly CloudBriefingRunRecordView[]>([]);
  const [promotedConnectors, setPromotedConnectors] = useState<
    readonly PromotedCloudConnectorItemView[]
  >([]);
  const [showAddForm, setShowAddForm] = useState(false);
  const [title, setTitle] = useState("");
  const [scheduleKind, setScheduleKind] =
    useState<CloudBriefingScheduleKindView>("weekdays");
  const [timeValue, setTimeValue] = useState("08:00");
  const [dayOfWeek, setDayOfWeek] = useState(1);
  const [includeWeather, setIncludeWeather] = useState(true);
  const [weatherLocation, setWeatherLocation] = useState("");
  const [selectedConnectorIds, setSelectedConnectorIds] = useState<
    readonly string[]
  >([]);
  const [promptTemplate, setPromptTemplate] = useState("");
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    if (!bridge?.listCloudBriefings) return;
    try {
      const listState = await bridge.listCloudBriefings();
      if (!listState.available || !listState.hasPaidPlan) {
        setSignedIn(false);
        return;
      }
      setSignedIn(true);
      setBriefings(listState.briefings ?? []);
      if (listState.error) {
        setFeedback(listState.error);
      }
      const [runsRes, connectorsRes] = await Promise.all([
        bridge.listCloudBriefingRuns?.({ limit: 20 }).catch(() => ({
          runs: [],
        })),
        bridge.listCloudConnectors?.().catch(() => undefined),
      ]);
      setRuns(runsRes?.runs ?? []);
      if (connectorsRes) {
        setPromotedConnectors(
          connectorsRes.connectors.filter(
            (connector) =>
              connector.enabled &&
              (connector.providerKind !== "google_workspace" ||
                connectorsRes.googleCloudConnectorsEnabled),
          ),
        );
      }
    } catch {
      // Fail quietly if cloud briefings cannot be loaded on initial mount.
    }
  }, [bridge]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  if (!bridge?.listCloudBriefings || !signedIn) {
    return null;
  }

  async function handleAddSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!bridge?.saveCloudBriefing) return;
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setFeedback("Enter a title for this cloud briefing.");
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const localSchedule = parseLocalScheduleInput(
        timeValue,
        scheduleKind,
        dayOfWeek,
        getLocalTimezone(),
      );
      const saved = await bridge.saveCloudBriefing({
        ...(localSchedule.dayOfWeek !== undefined
          ? { dayOfWeek: localSchedule.dayOfWeek }
          : {}),
        enabled: true,
        hourUtc: localSchedule.hourUtc,
        includeConnectorIds: selectedConnectorIds,
        includeWeather,
        localHour: localSchedule.localHour,
        localMinute: localSchedule.localMinute,
        minuteUtc: localSchedule.minuteUtc,
        ...(promptTemplate.trim()
          ? { promptTemplate: promptTemplate.trim() }
          : {}),
        scheduleKind,
        timezone: localSchedule.timezone,
        title: cleanTitle,
        ...(includeWeather && weatherLocation.trim()
          ? { weatherLocation: weatherLocation.trim() }
          : {}),
      });
      setBriefings((current) => [
        saved.briefing,
        ...current.filter((entry) => entry.id !== saved.briefing.id),
      ]);
      setTitle("");
      setWeatherLocation("");
      setSelectedConnectorIds([]);
      setPromptTemplate("");
      setShowAddForm(false);
      setFeedback(`Saved "${saved.briefing.title}".`);
    } catch (error) {
      setFeedback(
        errorMessage(error, "Could not save this cloud briefing. Try again."),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleEnabled(
    briefing: CloudBriefingRecordView,
    enabled: boolean,
  ) {
    if (!bridge?.saveCloudBriefing) return;
    setBusy(true);
    setFeedback(null);
    try {
      let localHour = briefing.localHour;
      let localMinute = briefing.localMinute;
      if (localHour === undefined || localMinute === undefined) {
        const ref = new Date();
        ref.setUTCHours(briefing.hourUtc, briefing.minuteUtc, 0, 0);
        localHour = ref.getHours();
        localMinute = ref.getMinutes();
      }
      const saved = await bridge.saveCloudBriefing({
        ...(briefing.dayOfWeek !== undefined
          ? { dayOfWeek: briefing.dayOfWeek }
          : {}),
        enabled,
        hourUtc: briefing.hourUtc,
        id: briefing.id,
        includeConnectorIds: briefing.includeConnectorIds,
        includeWeather: briefing.includeWeather,
        localHour,
        localMinute,
        minuteUtc: briefing.minuteUtc,
        ...(briefing.promptTemplate !== undefined
          ? { promptTemplate: briefing.promptTemplate }
          : {}),
        scheduleKind: briefing.scheduleKind,
        timezone: briefing.timezone || getLocalTimezone(),
        title: briefing.title,
        ...(briefing.weatherLocation !== undefined
          ? { weatherLocation: briefing.weatherLocation }
          : {}),
      });
      setBriefings((current) =>
        current.map((entry) =>
          entry.id === saved.briefing.id ? saved.briefing : entry,
        ),
      );
      setFeedback(
        enabled
          ? `Turned on "${saved.briefing.title}".`
          : `Paused "${saved.briefing.title}".`,
      );
    } catch (error) {
      setFeedback(errorMessage(error, "Could not update this cloud briefing."));
    } finally {
      setBusy(false);
    }
  }

  async function handleRunNow(briefing: CloudBriefingRecordView) {
    if (!bridge?.runCloudBriefingNow) return;
    setRunningId(briefing.id);
    setFeedback(null);
    try {
      const result = await bridge.runCloudBriefingNow({ id: briefing.id });
      setRuns((current) => [
        result.run,
        ...current.filter((entry) => entry.runId !== result.run.runId),
      ]);
      setExpandedRunId(result.run.runId);
      setFeedback(
        result.run.status === "partial"
          ? `Briefing "${briefing.title}" finished with partial results (some sources were unavailable).`
          : result.run.status === "failed"
            ? `Briefing "${briefing.title}" did not finish.`
            : `Briefing "${briefing.title}" is ready.`,
      );
    } catch (error) {
      setFeedback(
        errorMessage(error, "Could not run this cloud briefing right now."),
      );
    } finally {
      setRunningId(null);
    }
  }

  async function handleDelete(briefing: CloudBriefingRecordView) {
    if (!bridge?.deleteCloudBriefing) return;
    setBusy(true);
    setFeedback(null);
    try {
      await bridge.deleteCloudBriefing({ id: briefing.id });
      setBriefings((current) =>
        current.filter((entry) => entry.id !== briefing.id),
      );
      setRuns((current) =>
        current.filter((entry) => entry.briefingId !== briefing.id),
      );
      setFeedback(`Deleted "${briefing.title}".`);
    } catch (error) {
      setFeedback(errorMessage(error, "Could not delete this cloud briefing."));
    } finally {
      setBusy(false);
    }
  }

  function toggleConnectorSelection(connectorId: string) {
    setSelectedConnectorIds((current) =>
      current.includes(connectorId)
        ? current.filter((id) => id !== connectorId)
        : [...current, connectorId],
    );
  }

  return (
    <section
      aria-labelledby="cloud-briefings-heading"
      className="block"
      data-testid="cloud-briefings-panel"
    >
      <header className="block__head">
        <div>
          <h2 id="cloud-briefings-heading">Cloud briefings (24/7)</h2>
          <p>
            Read-only scheduled briefings that run in Teyrin Cloud even when
            this computer is off.
          </p>
        </div>
        <button
          className="secondary-button"
          data-testid="cloud-briefing-add-btn"
          disabled={busy}
          onClick={() => setShowAddForm((open) => !open)}
          type="button"
        >
          <Icon name="plus" />
          <span>{showAddForm ? "Close" : "Add briefing"}</span>
        </button>
      </header>

      {feedback && (
        <p
          className="status-banner"
          data-testid="cloud-briefings-feedback"
          role="status"
        >
          {feedback}
        </p>
      )}

      {showAddForm && (
        <form
          className="form form--boxed"
          data-testid="cloud-briefing-form"
          onSubmit={(event) => void handleAddSubmit(event)}
        >
          <div className="form__row">
            <label className="field">
              <span>Title</span>
              <input
                data-testid="cloud-briefing-title-input"
                disabled={busy}
                maxLength={120}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="Morning briefing"
                required
                value={title}
              />
            </label>
            <label className="field">
              <span>Cadence</span>
              <select
                data-testid="cloud-briefing-cadence-select"
                disabled={busy}
                onChange={(event) =>
                  setScheduleKind(
                    event.target.value as CloudBriefingScheduleKindView,
                  )
                }
                value={scheduleKind}
              >
                <option value="weekdays">Weekdays</option>
                <option value="daily">Every day</option>
                <option value="weekly">Weekly</option>
              </select>
            </label>
            {scheduleKind === "weekly" && (
              <label className="field">
                <span>Day</span>
                <select
                  data-testid="cloud-briefing-day-select"
                  disabled={busy}
                  onChange={(event) => setDayOfWeek(Number(event.target.value))}
                  value={dayOfWeek}
                >
                  {WEEKDAY_LABELS.map((label, index) => (
                    <option key={label} value={index}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="field">
              <span>Time ({getLocalTimezone()})</span>
              <input
                data-testid="cloud-briefing-time-input"
                disabled={busy}
                onChange={(event) => setTimeValue(event.target.value)}
                type="time"
                value={timeValue}
              />
            </label>
          </div>

          <div className="form__row">
            <label
              style={{
                alignItems: "center",
                display: "inline-flex",
                gap: "8px",
                fontSize: "var(--teyrin-text-sm)",
              }}
            >
              <input
                checked={includeWeather}
                data-testid="cloud-briefing-weather-checkbox"
                disabled={busy}
                onChange={(event) => setIncludeWeather(event.target.checked)}
                type="checkbox"
              />
              <span>Include weather</span>
            </label>
            {includeWeather && (
              <label className="field">
                <span>Weather location (optional)</span>
                <input
                  data-testid="cloud-briefing-weather-location"
                  disabled={busy}
                  maxLength={120}
                  onChange={(event) => setWeatherLocation(event.target.value)}
                  placeholder="London, UK"
                  value={weatherLocation}
                />
              </label>
            )}
          </div>

          {promotedConnectors.length > 0 && (
            <div className="field">
              <span>Read-only cloud connectors</span>
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: "10px",
                }}
              >
                {promotedConnectors.map((connector) => (
                  <label
                    key={connector.connectorId}
                    style={{
                      alignItems: "center",
                      display: "inline-flex",
                      gap: "6px",
                      fontSize: "var(--teyrin-text-sm)",
                    }}
                  >
                    <input
                      checked={selectedConnectorIds.includes(
                        connector.connectorId,
                      )}
                      disabled={busy}
                      onChange={() =>
                        toggleConnectorSelection(connector.connectorId)
                      }
                      type="checkbox"
                    />
                    <span>{connector.displayName}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          <label className="field">
            <span>Focus notes (optional)</span>
            <textarea
              data-testid="cloud-briefing-prompt-input"
              disabled={busy}
              maxLength={1000}
              onChange={(event) => setPromptTemplate(event.target.value)}
              placeholder="Highlight urgent replies and meetings before midday."
              rows={2}
              value={promptTemplate}
            />
          </label>

          <div className="action-row">
            <button
              className="primary-button"
              data-testid="cloud-briefing-save-btn"
              disabled={busy}
              type="submit"
            >
              {busy ? "Saving…" : "Save cloud briefing"}
            </button>
            <button
              className="text-button"
              disabled={busy}
              onClick={() => setShowAddForm(false)}
              type="button"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {briefings.length > 0 ? (
        <ul aria-label="Cloud briefings" className="rows">
          {briefings.map((briefing) => {
            const isRunning = runningId === briefing.id;
            return (
              <li
                className="row"
                data-muted={!briefing.enabled || undefined}
                data-testid={`cloud-briefing-row-${briefing.id}`}
                key={briefing.id}
              >
                <span className="row__main">
                  <strong>{briefing.title}</strong>
                  <small>
                    {formatCloudBriefingSchedule(briefing)}
                    {briefing.includeWeather
                      ? ` · Weather${briefing.weatherLocation ? ` (${briefing.weatherLocation})` : ""}`
                      : ""}
                    {briefing.includeConnectorIds.length > 0
                      ? ` · ${briefing.includeConnectorIds.join(", ")}`
                      : ""}
                  </small>
                </span>
                {!briefing.enabled && (
                  <span
                    className={
                      briefing.pausedReason?.trim() ? "tag tag--warning" : "tag"
                    }
                    data-testid={`cloud-briefing-paused-${briefing.id}`}
                  >
                    {formatCloudBriefingPausedLabel(briefing.pausedReason)}
                  </span>
                )}
                <Switch
                  checked={briefing.enabled}
                  disabled={busy || isRunning}
                  label={`Enable ${briefing.title}`}
                  onChange={(nextEnabled) =>
                    void handleToggleEnabled(briefing, nextEnabled)
                  }
                />
                <button
                  className="secondary-button"
                  data-testid={`cloud-briefing-run-now-${briefing.id}`}
                  disabled={busy || isRunning}
                  onClick={() => void handleRunNow(briefing)}
                  type="button"
                >
                  {isRunning ? "Running…" : "Run now"}
                </button>
                <button
                  className="text-button"
                  data-testid={`cloud-briefing-delete-${briefing.id}`}
                  disabled={busy || isRunning}
                  onClick={() => void handleDelete(briefing)}
                  type="button"
                >
                  Delete
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        !showAddForm && (
          <p className="muted" style={{ margin: 0 }}>
            No 24/7 cloud briefings scheduled yet. Add one to receive daily
            briefings on your phone and computer even when this computer is off.
          </p>
        )
      )}

      {runs.length > 0 && (
        <div
          className="rows"
          data-testid="cloud-briefing-runs"
          style={{ padding: "0 14px" }}
        >
          {runs.slice(0, 10).map((run, index) => (
            <details
              className="run-result"
              data-testid={`cloud-briefing-run-${run.runId}`}
              key={run.runId}
              open={expandedRunId === run.runId}
              style={index === 0 ? { borderTop: 0 } : undefined}
            >
              <summary
                onClick={(event) => {
                  event.preventDefault();
                  setExpandedRunId((current) =>
                    current === run.runId ? null : run.runId,
                  );
                }}
              >
                <strong>{run.title}</strong>
                <span
                  className={runStatusBadgeClass(run.status)}
                  data-testid={`cloud-briefing-run-status-${run.runId}`}
                  title={
                    run.status === "partial"
                      ? "Some connected sources could not be read during this briefing run."
                      : undefined
                  }
                >
                  {RUN_STATUS_LABELS[run.status] ?? run.status}
                </span>
                <small>{relativeTime(run.createdAt)}</small>
              </summary>
              <div className="run-result__body">
                <MarkdownContent
                  content={run.contentMarkdown}
                  onOpenLink={openSafeExternalUrl}
                />
              </div>
            </details>
          ))}
        </div>
      )}
    </section>
  );
}
