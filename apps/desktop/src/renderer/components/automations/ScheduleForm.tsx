import { useMemo, useState } from "react";
import type { FormEvent } from "react";

import { Dialog, Icon } from "../../components";
import { errorMessage } from "../../types/app";
import { PlanForAutomations } from "./PlanForAutomations";
import {
  cadencePhrase,
  DEFAULT_MAX_COST_CENTS,
  HOURLY_MAX_COST_CENTS,
  DEFAULT_MAX_DURATION_MS,
  formatLocalDateTimeInput,
  LOCAL_TIME_ZONE,
  monthlyMaxCost,
  nextRun,
  normalizeIsoDay,
  validateOneOffRunAt,
  WEEK_ORDER,
  WEEKDAY_LABELS,
  whenPhrase,
  type MissedRunPolicy,
} from "./schedule-helpers";

const TIME_ZONES = [
  "Europe/London",
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Europe/Paris",
  "Europe/Berlin",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
] as const;

const WEEKDAYS = [1, 2, 3, 4, 5] as const;

export interface ScheduleIdea {
  readonly days: readonly number[];
  readonly description: string;
  readonly localTime: string;
  readonly name: string;
  readonly prompt: string;
  readonly skillHint?: string;
}

export const SCHEDULE_IDEAS: readonly ScheduleIdea[] = [
  {
    days: WEEKDAYS,
    description: "Today's calendar, emails needing you, and open follow-ups",
    localTime: "08:00",
    name: "Morning brief",
    prompt:
      "Check my permitted connected sources first, then prepare a concise morning brief using the same calm structure: Today's calendar, Waiting on you, Open commitments, and What moved. Lead with decisions first and state plainly if any source was turned off, paused, stale, or unavailable.",
    skillHint: "morning-brief",
  },
  {
    days: [5],
    description: "What finished, what slipped, and next week's focus",
    localTime: "16:00",
    name: "Weekly review",
    prompt:
      "Review my week: what finished, what slipped, open threads that need follow-up, and the three most important outcomes for next week.",
  },
  {
    days: WEEKDAYS,
    description: "New changes, open risks and reviews in your code",
    localTime: "09:00",
    name: "Code digest",
    prompt:
      "Prepare a short digest from my connected project tools: merged changes, open risks, blocked checks, and items needing review today. Keep it read-only.",
  },
];

type Repeat = "daily" | "hourly" | "once" | "weekdays" | "weekly";
type Result = "document" | "summary";

function repeatOf(cadence: ScheduledTaskView["cadence"]): Repeat {
  if (cadence.kind === "one_off") return "once";
  if (cadence.kind === "daily") return "daily";
  if (cadence.kind === "hourly") return "hourly";
  const days = [...new Set(cadence.daysOfWeek.map(normalizeIsoDay))].sort();
  return days.join() === WEEKDAYS.join() ? "weekdays" : "weekly";
}

function nameFrom(prompt: string): string {
  const first =
    prompt
      .trim()
      .split(/[\n!?]|\.(?=\s|$)/u)[0]
      ?.trim() ?? "";
  if (first.length <= 48) return first;
  return `${first.slice(0, 48).replace(/\s+\S*$/u, "")}…`;
}

/** One form for a new automation and for changing one. */
export function ScheduleForm({
  editing,
  idea,
  onClose,
  onSaved,
  projects,
  skills,
}: {
  readonly editing?: ScheduledTaskView | undefined;
  readonly idea?: ScheduleIdea | undefined;
  readonly onClose: () => void;
  readonly onSaved: (message: string) => Promise<void> | void;
  readonly projects: readonly {
    readonly id: string;
    readonly name: string;
    readonly parentProjectId?: string;
  }[];
  readonly skills: readonly SkillStudioRecordView[];
}) {
  const cadence = editing?.cadence;
  const [prompt, setPrompt] = useState(editing?.prompt ?? idea?.prompt ?? "");
  const [name, setName] = useState(editing?.name ?? idea?.name ?? "");
  const [repeat, setRepeat] = useState<Repeat>(
    cadence
      ? repeatOf(cadence)
      : idea && idea.days.length < 5
        ? "weekly"
        : "weekdays",
  );
  const [days, setDays] = useState<readonly number[]>(
    cadence?.kind === "weekly"
      ? cadence.daysOfWeek.map(normalizeIsoDay)
      : (idea?.days ?? [1]),
  );
  const [localTime, setLocalTime] = useState(
    cadence?.kind === "daily" || cadence?.kind === "weekly"
      ? cadence.localTime
      : (idea?.localTime ?? "09:00"),
  );
  const [everyHours, setEveryHours] = useState(
    cadence?.kind === "hourly" ? cadence.everyHours : 1,
  );
  const [runAt, setRunAt] = useState(() =>
    formatLocalDateTimeInput(
      cadence?.kind === "one_off"
        ? new Date(cadence.runAt)
        : new Date(Date.now() + 60 * 60_000),
    ),
  );
  const [timeZone, setTimeZone] = useState(
    editing?.timeZone ?? LOCAL_TIME_ZONE,
  );
  const [result, setResult] = useState<Result>(
    editing?.taskCapability === "create_artifact" ? "document" : "summary",
  );
  const [projectId, setProjectId] = useState(editing?.sourceIds?.[0] ?? "");
  const [skillName, setSkillName] = useState(
    editing?.skillRef?.skillId ??
      (idea?.skillHint && skills.some(({ name: id }) => id === idea.skillHint)
        ? idea.skillHint
        : ""),
  );
  const [missed, setMissed] = useState<MissedRunPolicy>(
    editing?.missedRunPolicy ?? "coalesce",
  );
  const [route, setRoute] = useState(editing?.modelRouteId ?? "auto");
  const [privacy, setPrivacy] = useState<"confidential" | "internal">(
    editing?.privacyCeiling === "confidential" ? "confidential" : "internal",
  );
  const [chosenCost, setCost] = useState(editing?.budget.maxCostUsdCentsPerRun);
  const [minutes, setMinutes] = useState(
    Math.round(
      (editing?.budget.maxDurationMs ?? DEFAULT_MAX_DURATION_MS) / 60_000,
    ),
  );
  const [perDay, setPerDay] = useState(editing?.budget.maxRunsPerDay ?? 1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const kind =
    repeat === "once"
      ? "one_off"
      : repeat === "daily" || repeat === "hourly"
        ? repeat
        : "weekly";
  const pickedDays = repeat === "weekdays" ? WEEKDAYS : days;
  const next = useMemo(
    () =>
      nextRun({
        cadence: kind,
        days: pickedDays,
        everyHours,
        localTime,
        runAt,
        timeZone,
      }),
    [kind, pickedDays, everyHours, localTime, runAt, timeZone],
  );
  const once = kind === "one_off" ? validateOneOffRunAt(runAt) : null;
  const chosenCadence: ScheduledTaskView["cadence"] | undefined =
    kind === "one_off"
      ? once?.ok
        ? { kind, runAt: once.iso }
        : undefined
      : kind === "daily"
        ? { kind, localTime }
        : kind === "hourly"
          ? {
              everyHours,
              kind,
              minute: cadence?.kind === "hourly" ? cadence.minute : 0,
            }
          : pickedDays.length > 0
            ? {
                daysOfWeek: [...new Set(pickedDays)].sort((a, b) => a - b),
                kind,
                localTime,
              }
            : undefined;
  const cost =
    chosenCost ??
    (kind === "hourly" ? HOURLY_MAX_COST_CENTS : DEFAULT_MAX_COST_CENTS);
  const problem =
    once && !once.ok
      ? once.message
      : !chosenCadence
        ? "Pick at least one day."
        : null;
  const skill = skills.find(({ name: id }) => id === skillName);
  const zones = [...new Set([LOCAL_TIME_ZONE, timeZone, ...TIME_ZONES])];

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const api = window.teyrin?.schedule;
    if (!api || !chosenCadence || !prompt.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const schedule: ScheduledTaskInputView = {
        budget: {
          maxCostUsdCentsPerRun: cost,
          maxDurationMs: minutes * 60_000,
          maxRunsPerDay:
            kind === "hourly" ? Math.max(perDay, 24 / everyHours) : perDay,
        },
        cadence: chosenCadence,
        idempotencyKey: `schedule_${editing ? "update" : "create"}_${crypto.randomUUID()}`,
        missedRunPolicy: missed,
        modelRouteId: route,
        name: name.trim() || nameFrom(prompt) || "Automation",
        privacyCeiling: privacy,
        prompt: prompt.trim().slice(0, 8_000),
        requiresLocalDevice: false,
        ...(skill && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(skill.name)
          ? {
              skillRef: {
                skillId: skill.name,
                skillVersion: Math.max(1, skill.version ?? 1),
              },
            }
          : {}),
        sourceIds: /^[A-Za-z0-9._:-]{1,128}$/u.test(projectId)
          ? [projectId]
          : [],
        taskCapability: result === "document" ? "create_artifact" : "analyse",
        timeZone,
      };
      if (editing) {
        await api.update?.({
          expectedRevision: editing.revision,
          schedule,
          scheduleId: editing.scheduleId,
        });
      } else {
        await api.create(schedule);
      }
      await onSaved(editing ? "Changes saved." : `${schedule.name} is on.`);
      onClose();
    } catch (cause) {
      const message = errorMessage(cause, "The automation was not saved.");
      if (!/cancelled/iu.test(message)) setError(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      ariaLabel={editing ? `Edit ${editing.name}` : "New automation"}
      className="page-dialog"
      onClose={() => !busy && onClose()}
    >
      <header className="page-dialog__head">
        <h2>{editing ? "Edit automation" : "New automation"}</h2>
        <button
          aria-label="Close"
          className="icon-button"
          onClick={onClose}
          type="button"
        >
          <Icon name="close" />
        </button>
      </header>
      <form className="form" onSubmit={(event) => void submit(event)}>
        <label className="field">
          <span>What should Teyrin do?</span>
          <textarea
            aria-label="What should Teyrin do?"
            data-autofocus
            maxLength={8000}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder="Summarise my new emails and tell me which ones need a reply."
            rows={4}
            value={prompt}
          />
        </label>

        <div className="form__row">
          <label className="field">
            <span>Repeat</span>
            <select
              aria-label="Repeat"
              onChange={(event) => setRepeat(event.target.value as Repeat)}
              value={repeat}
            >
              <option value="hourly">Through the day</option>
              <option value="daily">Every day</option>
              <option value="weekdays">Weekdays</option>
              <option value="weekly">Certain days</option>
              <option value="once">Just once</option>
            </select>
          </label>
          {repeat === "once" ? (
            <label className="field">
              <span>Date and time</span>
              <input
                aria-invalid={once && !once.ok ? "true" : undefined}
                aria-label="Date and time"
                min={formatLocalDateTimeInput(new Date(Date.now() + 60_000))}
                onChange={(event) => setRunAt(event.target.value)}
                type="datetime-local"
                value={runAt}
              />
            </label>
          ) : repeat === "hourly" ? (
            <label className="field">
              <span>How often</span>
              <select
                aria-label="How often"
                onChange={(event) => setEveryHours(Number(event.target.value))}
                value={everyHours}
              >
                {[1, 2, 3, 4, 6, 8, 12].map((hours) => (
                  <option key={hours} value={hours}>
                    {hours === 1 ? "Every hour" : `Every ${hours} hours`}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <label className="field">
              <span>Time</span>
              <input
                aria-label="Time"
                onChange={(event) => setLocalTime(event.target.value)}
                required
                type="time"
                value={localTime}
              />
            </label>
          )}
        </div>

        {repeat === "weekly" && (
          <div
            aria-label="Days of the week"
            className="day-picker"
            role="group"
          >
            {WEEK_ORDER.map((day) => (
              <button
                aria-pressed={days.includes(day)}
                key={day}
                onClick={() =>
                  setDays((current) =>
                    current.includes(day)
                      ? current.filter((entry) => entry !== day)
                      : [...current, day],
                  )
                }
                type="button"
              >
                {WEEKDAY_LABELS[day]}
              </button>
            ))}
          </div>
        )}

        <details className="more-options">
          <summary>More options</summary>
          <div className="form">
            <label className="field">
              <span>Name</span>
              <input
                aria-label="Name"
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
                placeholder={nameFrom(prompt) || "Morning brief"}
                value={name}
              />
            </label>
            <div className="form__row">
              <label className="field">
                <span>Result</span>
                <select
                  aria-label="Result"
                  onChange={(event) => setResult(event.target.value as Result)}
                  value={result}
                >
                  <option value="summary">A summary for me</option>
                  <option value="document">A draft document</option>
                </select>
              </label>
              <label className="field">
                <span>Project</span>
                <select
                  aria-label="Project"
                  onChange={(event) => setProjectId(event.target.value)}
                  value={projectId}
                >
                  <option value="">None</option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {[
                        projects.find(
                          ({ id }) => id === project.parentProjectId,
                        )?.name,
                        project.name,
                      ]
                        .filter(Boolean)
                        .join(" › ")}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="form__row">
              <label className="field">
                <span>Skill</span>
                <select
                  aria-label="Skill"
                  onChange={(event) => setSkillName(event.target.value)}
                  value={skillName}
                >
                  <option value="">None</option>
                  {skills.map((entry) => (
                    <option key={entry.name} value={entry.name}>
                      {entry.title}
                      {entry.source === "workspace" ? " (from a folder)" : ""}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>If it is missed</span>
                <select
                  aria-label="If it is missed"
                  onChange={(event) =>
                    setMissed(event.target.value as MissedRunPolicy)
                  }
                  value={missed}
                >
                  <option value="coalesce">Catch up once</option>
                  <option value="run_on_resume">Run as soon as possible</option>
                  <option value="skip">Wait for the next time</option>
                </select>
              </label>
            </div>
            <div className="form__row">
              <label className="field">
                <span>AI model</span>
                <select
                  aria-label="AI model"
                  onChange={(event) => setRoute(event.target.value)}
                  value={route}
                >
                  <option value="auto">Same as everywhere else</option>
                  <option value="auto:economy">Cheapest</option>
                  <option value="auto:balanced">Balanced</option>
                  <option value="auto:maximum">Best quality</option>
                  <option value="auto:local">Only on this computer</option>
                  <option value="auto:custom">My own choice of models</option>
                  {!/^auto(?::|$)/u.test(route) && (
                    <option value={route}>{route}</option>
                  )}
                </select>
              </label>
              <label className="field">
                <span>Privacy</span>
                <select
                  aria-label="Privacy"
                  onChange={(event) =>
                    setPrivacy(
                      event.target.value === "confidential"
                        ? "confidential"
                        : "internal",
                    )
                  }
                  value={privacy}
                >
                  <option value="internal">Leave out confidential items</option>
                  <option value="confidential">
                    May use confidential items
                  </option>
                </select>
              </label>
            </div>
            <div className="form__row">
              <label className="field">
                <span>Cost limit each time</span>
                <select
                  aria-label="Cost limit each time"
                  onChange={(event) => setCost(Number(event.target.value))}
                  value={cost}
                >
                  {[...new Set([10, 25, 50, 100, cost])]
                    .sort((a, b) => a - b)
                    .map((cents) => (
                      <option key={cents} value={cents}>
                        ${(cents / 100).toFixed(2)}
                      </option>
                    ))}
                </select>
              </label>
              <label className="field">
                <span>Time limit</span>
                <select
                  aria-label="Time limit"
                  onChange={(event) => setMinutes(Number(event.target.value))}
                  value={minutes}
                >
                  {[...new Set([2, 5, 10, 15, minutes])]
                    .sort((a, b) => a - b)
                    .map((limit) => (
                      <option key={limit} value={limit}>
                        {limit} minutes
                      </option>
                    ))}
                </select>
              </label>
              <label className="field">
                <span>Most runs in a day</span>
                <select
                  aria-label="Most runs in a day"
                  onChange={(event) => setPerDay(Number(event.target.value))}
                  value={perDay}
                >
                  {[...new Set([1, 2, 4, 12, perDay])]
                    .sort((a, b) => a - b)
                    .map((limit) => (
                      <option key={limit} value={limit}>
                        {limit}
                      </option>
                    ))}
                </select>
              </label>
            </div>
            <label className="field">
              <span>Time zone</span>
              <select
                aria-label="Time zone"
                onChange={(event) => setTimeZone(event.target.value)}
                value={timeZone}
              >
                {zones.map((zone) => (
                  <option key={zone} value={zone}>
                    {zone.replaceAll("_", " ")}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </details>

        {problem ? (
          <p className="form__error" role="alert">
            {problem}
          </p>
        ) : (
          <p className="form__summary" data-testid="schedule-summary">
            {chosenCadence && (
              <strong>{cadencePhrase(chosenCadence, timeZone)}.</strong>
            )}{" "}
            {next && kind !== "one_off" && (
              <>First run {whenPhrase(next, timeZone)}. </>
            )}
            {monthlyMaxCost({
              cadence: kind,
              days: pickedDays,
              everyHours,
              maxCostCentsPerRun: cost,
            })}{" "}
            It can read and draft, but it cannot send, publish, delete or buy
            anything.
          </p>
        )}
        <PlanForAutomations />
        {error && (
          <p className="form__error" role="alert">
            {error}
          </p>
        )}
        <div className="form__actions">
          <button className="secondary-button" onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="primary-button"
            disabled={busy || !prompt.trim() || problem !== null}
            type="submit"
          >
            {editing ? "Save changes" : "Turn on"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
