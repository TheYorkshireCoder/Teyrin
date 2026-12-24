import { useId } from "react";

import { Icon } from "../../components";
import { MarkdownContent } from "../../markdown/MarkdownContent";
import { openSafeExternalUrl } from "../../services/use-chat-helpers";
import { formatMoney, relativeTime } from "../../types/app";
import { Menu } from "../Menu";
import { Switch } from "../Switch";
import {
  cadencePhrase,
  whenPhrase,
  type AttentionBlocker,
} from "./schedule-helpers";

const RESULT_WORDS: Readonly<Record<ScheduleRunLogView["status"], string>> = {
  cancelled: "Stopped",
  completed: "Done",
  failed: "Did not finish",
  running: "Running",
  skipped: "Skipped",
};

function seconds(ms: number): string {
  if (ms < 1_000) return "under a second";
  const total = Math.round(ms / 1_000);
  return total < 60 ? `${total} s` : `${Math.round(total / 60)} min`;
}

function RunResult({
  log,
  onOpenInChat,
  open,
}: {
  readonly log: ScheduleRunLogView;
  readonly onOpenInChat?: (() => void) | undefined;
  readonly open: boolean;
}) {
  return (
    <details className="run-result" open={open}>
      <summary>
        <strong>
          {RESULT_WORDS[log.status]} {relativeTime(log.startedAt).toLowerCase()}
        </strong>
        <small>
          {seconds(log.durationMs)} · {formatMoney(log.costUsdCents)}
        </small>
      </summary>
      <div className="run-result__body">
        {log.outputSummary ? (
          <MarkdownContent
            content={log.outputSummary}
            onOpenLink={openSafeExternalUrl}
          />
        ) : (
          <p>{log.errorMessage ?? log.plainEnglishSummary}</p>
        )}
        {log.status === "completed" && log.outputSummary && onOpenInChat && (
          <button
            className="secondary-button"
            onClick={onOpenInChat}
            type="button"
          >
            <Icon name="message" />
            <span>Talk about this</span>
          </button>
        )}
      </div>
    </details>
  );
}

/** One automation: on or off, when it runs, and what it last found. */
export function ScheduleRow({
  blocker,
  busy,
  logs,
  onBlockerAction,
  onDelete,
  onEdit,
  onOpenBriefingInChat,
  onRunNow,
  onToggleOpen,
  onToggleOn,
  open,
  running,
  schedule,
}: {
  readonly blocker: AttentionBlocker | null;
  readonly busy: boolean;
  readonly logs: readonly ScheduleRunLogView[] | undefined;
  readonly onBlockerAction: () => void;
  readonly onDelete: () => void;
  readonly onEdit: () => void;
  readonly onOpenBriefingInChat?: (
    scheduleName: string,
    log: ScheduleRunLogView,
  ) => void;
  readonly onRunNow: () => void;
  readonly onToggleOpen: () => void;
  readonly onToggleOn: () => void;
  readonly open: boolean;
  readonly running: boolean;
  readonly schedule: ScheduledTaskView;
}) {
  const detailsId = useId();
  const on = schedule.status === "active";
  const last = schedule.history[0];
  return (
    <li className="schedule" data-off={!on || undefined}>
      <div className="row schedule__row">
        <button
          aria-controls={detailsId}
          aria-expanded={open}
          className="row__open"
          onClick={onToggleOpen}
          type="button"
        >
          <Icon className="schedule__arrow" name="chevron" />
          <span className="row__main">
            <strong>{schedule.name}</strong>
            <small>
              {cadencePhrase(schedule.cadence, schedule.timeZone)}
              {on && schedule.nextRunAt && schedule.cadence.kind !== "one_off"
                ? ` · Next ${whenPhrase(schedule.nextRunAt, schedule.timeZone)}`
                : ""}
              {!on ? " · Off" : ""}
            </small>
          </span>
        </button>
        {running || last?.status === "running" ? (
          <span className="tag tag--accent">Running</span>
        ) : (
          last?.status === "completed" && (
            <small>Last run {relativeTime(last.startedAt).toLowerCase()}</small>
          )
        )}
        <Switch
          checked={on}
          disabled={busy}
          label={`${schedule.name} is on`}
          onChange={onToggleOn}
        />
        <Menu
          disabled={busy}
          items={[
            {
              disabled: !on,
              icon: "play",
              label: "Run now",
              onSelect: onRunNow,
            },
            { icon: "edit", label: "Edit", onSelect: onEdit },
            {
              danger: true,
              icon: "trash",
              label: "Delete",
              onSelect: onDelete,
            },
          ]}
          label={`More actions for ${schedule.name}`}
        />
      </div>

      {blocker && (
        <div className="notice" data-tone={blocker.tone} role="alert">
          <Icon name="warning" />
          <span>{blocker.message}</span>
          <button
            className="text-button"
            disabled={busy}
            onClick={onBlockerAction}
            type="button"
          >
            {blocker.actionLabel}
          </button>
        </div>
      )}

      {open && (
        <div className="schedule__details" id={detailsId}>
          <p className="schedule__prompt">{schedule.prompt}</p>
          <section aria-label={`Results from ${schedule.name}`}>
            {!logs ? (
              <p className="muted">Loading results…</p>
            ) : logs.length === 0 ? (
              <p className="muted">It has not run yet.</p>
            ) : (
              logs.map((log, index) => (
                <RunResult
                  key={log.runId}
                  log={log}
                  onOpenInChat={
                    onOpenBriefingInChat
                      ? () => onOpenBriefingInChat(schedule.name, log)
                      : undefined
                  }
                  open={index === 0}
                />
              ))
            )}
          </section>
        </div>
      )}
    </li>
  );
}
