import { useEffect, useMemo, useState } from "react";

import "../styles/pages.css";

import { Icon } from "../components";
import { errorMessage } from "../types/app";
import {
  classifyScheduleBlocker,
  weeklyDaysLabel,
  type AttentionBlocker,
} from "./automations/schedule-helpers";
import {
  SCHEDULE_IDEAS,
  ScheduleForm,
  type ScheduleIdea,
} from "./automations/ScheduleForm";
import { ScheduleRow } from "./automations/ScheduleRow";
import { MissionControlView } from "./MissionControlView";
import { PersistentAgentsPanel } from "./PersistentAgentsPanel";
import {
  NeedsYou,
  useProactiveInbox,
  WatchSettings,
  type ProactiveInboxItemView,
} from "./ProactiveInboxPanel";

export interface AutomationsViewProps {
  readonly onOpenApprovedActionInChat?: (payload: {
    readonly item: ProactiveInboxItemView;
    readonly label: string;
    readonly prompt: string;
  }) => void;
  readonly onOpenBriefingInChat?: (
    scheduleName: string,
    log: ScheduleRunLogView,
  ) => void;
  readonly onOpenConversation?: (conversationId: string) => void;
  /** A schedule to show with its results open, such as from a notification. */
  readonly focusScheduleId?: string | null;
}

/**
 * Everything Teyrin does without being asked each time, on one page: what
 * needs the owner, what is running now, and what runs on a schedule.
 */
export function AutomationsView({
  focusScheduleId,
  onOpenApprovedActionInChat,
  onOpenBriefingInChat,
  onOpenConversation,
}: AutomationsViewProps) {
  const [schedules, setSchedules] = useState<
    readonly ScheduledTaskView[] | null
  >(null);
  const [projects, setProjects] = useState<
    readonly {
      readonly id: string;
      readonly name: string;
      readonly parentProjectId?: string;
    }[]
  >([]);
  const [skills, setSkills] = useState<readonly SkillStudioRecordView[]>([]);
  const [form, setForm] = useState<{
    readonly editing?: ScheduledTaskView;
    readonly idea?: ScheduleIdea;
  } | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [runningIds, setRunningIds] = useState<ReadonlySet<string>>(new Set());
  const [logs, setLogs] = useState<
    Readonly<Record<string, readonly ScheduleRunLogView[]>>
  >({});
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const inbox = useProactiveInbox({
    ...(onOpenApprovedActionInChat ? { onOpenApprovedActionInChat } : {}),
  });

  async function refresh() {
    setSchedules((await window.teyrin?.schedule?.list()) ?? []);
  }

  async function loadLogs(scheduleId: string) {
    try {
      const next =
        (await window.teyrin?.schedule?.runLogs?.(scheduleId, 20)) ?? [];
      setLogs((current) => ({ ...current, [scheduleId]: next }));
    } catch (error) {
      setStatus(errorMessage(error, "The results could not be loaded."));
    }
  }

  useEffect(() => {
    void refresh().catch((error) =>
      setStatus(errorMessage(error, "Automations could not be loaded.")),
    );
    void window.teyrin?.project
      ?.getCatalogue?.()
      .then((catalogue) =>
        setProjects(
          (catalogue?.projects ?? []).filter(
            (project) => project.status !== "archived",
          ),
        ),
      )
      .catch(() => undefined);
    void window.teyrin?.skills
      ?.list?.()
      .then((list) => list && setSkills(list))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!focusScheduleId) return;
    setOpenId(focusScheduleId);
    void refresh().catch(() => undefined);
    void loadLogs(focusScheduleId);
  }, [focusScheduleId]);

  const rows = useMemo(
    () =>
      (schedules ?? [])
        .map((schedule) => ({
          blocker: classifyScheduleBlocker(
            schedule,
            logs[schedule.scheduleId] ?? [],
          ),
          schedule,
        }))
        .sort((left, right) => {
          const rank = (entry: typeof left) =>
            entry.blocker ? 0 : entry.schedule.status === "active" ? 1 : 2;
          const next = (entry: typeof left) =>
            entry.schedule.nextRunAt
              ? Date.parse(entry.schedule.nextRunAt)
              : Number.MAX_SAFE_INTEGER;
          return (
            rank(left) - rank(right) ||
            next(left) - next(right) ||
            left.schedule.name.localeCompare(right.schedule.name)
          );
        }),
    [logs, schedules],
  );

  function show(scheduleId: string) {
    setOpenId(scheduleId);
    void loadLogs(scheduleId);
  }

  async function mutate(
    schedule: ScheduledTaskView,
    action: "delete" | "pause" | "resume" | "runNow",
  ) {
    const api = window.teyrin?.schedule;
    if (!api) return;
    const id = schedule.scheduleId;
    // A run takes minutes; the rest of the page stays usable meanwhile.
    if (action === "runNow") {
      setRunningIds((current) => new Set([...current, id]));
    } else setBusy(true);
    setStatus(null);
    try {
      await api[action]({
        expectedRevision: schedule.revision,
        idempotencyKey: `schedule_${action}_${crypto.randomUUID()}`,
        scheduleId: id,
      });
      await refresh();
      if (action === "runNow") show(id);
    } catch (error) {
      const message = errorMessage(error, "That did not work. Try again.");
      if (!/cancelled/iu.test(message)) setStatus(message);
      await refresh().catch(() => undefined);
    } finally {
      setBusy(false);
      setRunningIds(
        (current) => new Set([...current].filter((entry) => entry !== id)),
      );
    }
  }

  const [confirmClearPaused, setConfirmClearPaused] = useState(false);

  const pausedSchedules = useMemo(
    () => rows.filter(({ schedule }) => schedule.status === "paused"),
    [rows],
  );

  async function deletePausedSchedules() {
    const api = window.teyrin?.schedule;
    if (!api || pausedSchedules.length === 0) return;
    setConfirmClearPaused(false);
    setBusy(true);
    setStatus(null);
    try {
      for (const { schedule } of pausedSchedules) {
        await api.delete({
          expectedRevision: schedule.revision,
          idempotencyKey: `schedule_delete_${crypto.randomUUID()}`,
          scheduleId: schedule.scheduleId,
        });
      }
      await refresh();
      setStatus("Cleared paused automations.");
    } catch (error) {
      setStatus(
        errorMessage(error, "Paused automations could not be cleared."),
      );
      await refresh().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  function solve(schedule: ScheduledTaskView, blocker: AttentionBlocker) {
    if (blocker.actionKind === "logs") {
      show(schedule.scheduleId);
      return;
    }
    void mutate(
      schedule,
      blocker.actionKind === "run_now" ? "runNow" : blocker.actionKind,
    );
  }

  return (
    <div className="page-scroll">
      <section
        aria-labelledby="route-heading"
        className="page-container automations-page"
      >
        <header className="page-header">
          <div className="page-header__text">
            <h1 id="route-heading">Automations</h1>
            <p>Jobs Teyrin does for you, on a schedule.</p>
          </div>
          <div className="page-header__actions">
            <button
              className="primary-button"
              data-testid="create-automation-top-btn"
              onClick={() => setForm({})}
              type="button"
            >
              <Icon name="plus" />
              <span>New automation</span>
            </button>
          </div>
        </header>

        {(status ?? inbox.statusMessage) && (
          <p className="status-banner" role="status">
            {status ?? inbox.statusMessage}
          </p>
        )}

        <MissionControlView
          embedded
          {...(onOpenConversation ? { onOpenConversation } : {})}
        />

        {rows.length > 0 && (
          <section aria-labelledby="schedules-heading" className="block">
            <header className="block__head">
              <h2 id="schedules-heading">Scheduled ({rows.length})</h2>
              {pausedSchedules.length > 0 &&
                (confirmClearPaused ? (
                  <div className="action-row" role="group">
                    <span className="muted">
                      Delete {pausedSchedules.length} paused automation
                      {pausedSchedules.length === 1 ? "" : "s"} permanently?
                    </span>
                    <button
                      className="secondary-button"
                      disabled={busy}
                      onClick={() => void deletePausedSchedules()}
                      type="button"
                    >
                      Delete paused
                    </button>
                    <button
                      className="text-button"
                      disabled={busy}
                      onClick={() => setConfirmClearPaused(false)}
                      type="button"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    className="text-button"
                    disabled={busy}
                    onClick={() => setConfirmClearPaused(true)}
                    type="button"
                  >
                    Clear paused ({pausedSchedules.length})
                  </button>
                ))}
            </header>
            <ul aria-label="Your automations" className="rows">
              {rows.map(({ blocker, schedule }) => (
                <ScheduleRow
                  blocker={blocker}
                  busy={busy || runningIds.has(schedule.scheduleId)}
                  key={schedule.scheduleId}
                  logs={logs[schedule.scheduleId]}
                  onBlockerAction={() => blocker && solve(schedule, blocker)}
                  onDelete={() => void mutate(schedule, "delete")}
                  onEdit={() => setForm({ editing: schedule })}
                  {...(onOpenBriefingInChat ? { onOpenBriefingInChat } : {})}
                  onRunNow={() => void mutate(schedule, "runNow")}
                  onToggleOn={() =>
                    void mutate(
                      schedule,
                      schedule.status === "active" ? "pause" : "resume",
                    )
                  }
                  onToggleOpen={() =>
                    openId === schedule.scheduleId
                      ? setOpenId(null)
                      : show(schedule.scheduleId)
                  }
                  open={openId === schedule.scheduleId}
                  running={runningIds.has(schedule.scheduleId)}
                  schedule={schedule}
                />
              ))}
            </ul>
          </section>
        )}

        <NeedsYou inbox={inbox} />

        {schedules && rows.length === 0 && (
          <section aria-labelledby="ideas-heading" className="block">
            <header className="block__head">
              <h2 id="ideas-heading">Start with one of these</h2>
            </header>
            <div className="idea-grid">
              {SCHEDULE_IDEAS.map((idea) => (
                <button
                  className="idea"
                  key={idea.name}
                  onClick={() => setForm({ idea })}
                  type="button"
                >
                  <strong>{idea.name}</strong>
                  <span>{idea.description}</span>
                  <small>
                    {weeklyDaysLabel(idea.days)} at {idea.localTime}
                  </small>
                </button>
              ))}
            </div>
          </section>
        )}

        <div className="page-extras">
          {schedules &&
            rows.length > 0 &&
            rows.length < SCHEDULE_IDEAS.length && (
              <details className="more-options">
                <summary>Starter ideas</summary>
                <div className="idea-grid" style={{ marginTop: "10px" }}>
                  {SCHEDULE_IDEAS.filter(
                    ({ name }) =>
                      !rows.some(({ schedule }) => schedule.name === name),
                  ).map((idea) => (
                    <button
                      className="idea"
                      key={idea.name}
                      onClick={() => setForm({ idea })}
                      type="button"
                    >
                      <strong>{idea.name}</strong>
                      <span>{idea.description}</span>
                      <small>
                        {weeklyDaysLabel(idea.days)} at {idea.localTime}
                      </small>
                    </button>
                  ))}
                </div>
              </details>
            )}
          <WatchSettings inbox={inbox} />
          <details className="more-options" data-testid="specialists">
            <summary>Specialists</summary>
            <PersistentAgentsPanel />
          </details>
        </div>
      </section>

      {form && (
        <ScheduleForm
          editing={form.editing}
          idea={form.idea}
          onClose={() => setForm(null)}
          onSaved={async (message) => {
            setStatus(message);
            await refresh();
          }}
          projects={projects}
          skills={skills}
        />
      )}
    </div>
  );
}
