import { useEffect, useMemo, useState } from "react";

import "../styles/pages.css";

import { Icon } from "../components";
import { errorMessage, formatMoney } from "../types/app";
import { useRegionalPreferences } from "../utils/regional";
import {
  classifyScheduleBlocker,
  weeklyDaysLabel,
  type AttentionBlocker,
} from "./automations/schedule-helpers";
import { CloudBriefingsPanel } from "./automations/CloudBriefingsPanel";
import {
  SCHEDULE_IDEAS,
  ScheduleForm,
  type ScheduleIdea,
} from "./automations/ScheduleForm";
import { PlanForAutomations } from "./automations/PlanForAutomations";
import { ScheduleRow } from "./automations/ScheduleRow";
import { MissionControlView } from "./MissionControlView";
import { PersistentAgentsPanel } from "./PersistentAgentsPanel";
import {
  FollowUpsPanel,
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
  useRegionalPreferences();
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
  const [briefing, setBriefing] = useState<ChiefOfStaffBriefingView | null>(
    null,
  );
  const [dismissedProposalIds, setDismissedProposalIds] = useState<
    readonly string[]
  >([]);
  const [briefBusy, setBriefBusy] = useState(false);
  const [agentsRefreshSignal, setAgentsRefreshSignal] = useState(0);
  const [delegationResults, setDelegationResults] = useState<
    Readonly<Record<string, PersistentAgentRunResultView>>
  >({});
  const [hasActiveCodingRun, setHasActiveCodingRun] = useState(false);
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
    void window.teyrin?.agents
      ?.getLatestBriefing?.()
      .then((latest) => {
        if (latest) {
          setBriefing(latest);
          setDismissedProposalIds(latest.dismissedProposalIds ?? []);
        }
      })
      .catch(() => undefined);
    void window.teyrin?.orchestrate
      ?.getMissionControlSnapshot?.()
      .then((snapshot) => {
        setHasActiveCodingRun(
          (snapshot?.campaigns ?? []).some(
            (campaign) =>
              campaign.status === "running" ||
              campaign.status === "verifying" ||
              campaign.status === "planning",
          ),
        );
      })
      .catch(() => undefined);
  }, []);

  async function handleRunBriefing() {
    const api = window.teyrin?.agents;
    if (!api) return;
    setBriefBusy(true);
    setStatus(null);
    try {
      const agentsList = await api.list().catch(() => []);
      const chiefAgent = agentsList.find(
        (entry) => entry.roleTemplate === "chief_of_staff",
      );
      const nextBriefing = await api.chiefOfStaffReview(chiefAgent?.id);
      setBriefing(nextBriefing);
      setDismissedProposalIds(nextBriefing.dismissedProposalIds ?? []);
      setStatus("Your briefing is ready.");
      setAgentsRefreshSignal((n) => n + 1);
    } catch (error) {
      setStatus(errorMessage(error, "The briefing could not be prepared."));
    } finally {
      setBriefBusy(false);
    }
  }

  async function handleApproveProposal(
    proposal: ChiefOfStaffDelegationProposalView,
  ) {
    const api = window.teyrin?.agents;
    if (!api || !proposal.targetAgentId) return;
    setBriefBusy(true);
    setStatus(null);
    try {
      const outcome = api.approveProposal
        ? await api.approveProposal(proposal.id)
        : undefined;
      if (outcome) {
        if (outcome.result) {
          setDelegationResults((current) => ({
            ...current,
            [proposal.targetAgentId!]: outcome.result!,
          }));
        }
        const latest = await api.getLatestBriefing?.().catch(() => null);
        if (latest) {
          setBriefing(latest);
          setDismissedProposalIds(latest.dismissedProposalIds ?? []);
        } else if (outcome.ok) {
          setDismissedProposalIds((current) =>
            current.includes(proposal.id) ? current : [...current, proposal.id],
          );
        }
        if (outcome.ok && outcome.status === "completed") {
          setStatus(`Draft ready from ${proposal.targetAgentName}.`);
        } else if (outcome.blockedReason) {
          setStatus(
            `${proposal.targetAgentName} could not do that: ${outcome.blockedReason}`,
          );
        } else {
          setStatus(
            outcome.error || outcome.summary || "That could not be passed on.",
          );
        }
        setAgentsRefreshSignal((n) => n + 1);
        return;
      }
      setStatus("Update Teyrin to approve briefing proposals.");
    } catch (error) {
      setStatus(errorMessage(error, "That could not be passed on."));
    } finally {
      setBriefBusy(false);
    }
  }

  function handleHideProposalResult(proposalId: string) {
    setDismissedProposalIds((current) =>
      current.includes(proposalId) ? current : [...current, proposalId],
    );
    void window.teyrin?.agents
      ?.hideProposalResult?.(proposalId)
      .catch(() => undefined);
  }

  function handleDismissProposal(proposalId: string) {
    setDismissedProposalIds((current) =>
      current.includes(proposalId) ? current : [...current, proposalId],
    );
    void window.teyrin?.agents
      ?.dismissProposal?.(proposalId)
      .catch(() => undefined);
  }

  useEffect(() => {
    if (!focusScheduleId) return;
    setOpenId(focusScheduleId);
    void refresh().catch(() => undefined);
    void loadLogs(focusScheduleId);
  }, [focusScheduleId]);

  // Keep the briefing in sync when inbox items change (Mark done / Snooze).
  useEffect(() => {
    if (!inbox.available) return;
    void window.teyrin?.agents
      ?.getLatestBriefing?.()
      .then((latest) => {
        if (latest) {
          setBriefing(latest);
          setDismissedProposalIds(latest.dismissedProposalIds ?? []);
        }
      })
      .catch(() => undefined);
  }, [inbox.activeItems.length, inbox.available]);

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

  const visibleBriefingProposals = briefing
    ? briefing.proposals.filter(
        (proposal) => !dismissedProposalIds.includes(proposal.id),
      )
    : [];

  return (
    <div className="page-scroll">
      <section
        aria-labelledby="route-heading"
        className="page-container automations-page"
      >
        <header className="page-header">
          <div className="page-header__text">
            <h1 id="route-heading">Automations</h1>
            <p>Quiet background help, briefings, and scheduled routines.</p>
          </div>
          <div className="page-header__actions">
            {window.teyrin?.agents && (
              <button
                className="secondary-button"
                disabled={briefBusy}
                onClick={() => void handleRunBriefing()}
                type="button"
              >
                {briefBusy ? "Briefing…" : "Brief me"}
              </button>
            )}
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

        {briefing && (
          <section
            aria-label="Briefing"
            className="briefing block"
            data-testid="daily-briefing"
          >
            {briefing.headline && <h2>{briefing.headline}</h2>}
            <p>{briefing.summary}</p>
            {briefing.coverage &&
              briefing.coverage.length > 0 &&
              (() => {
                const warningSources = briefing.coverage.filter(
                  (entry) =>
                    entry.source !== "specialists" &&
                    !(
                      entry.source === "commitments" && entry.status === "off"
                    ) &&
                    entry.status !== "fresh" &&
                    entry.status !== "ok" &&
                    entry.status !== "demo" &&
                    entry.status !== "not_connected",
                );
                const healthySources = briefing.coverage.filter(
                  (entry) => !warningSources.includes(entry),
                );
                const activeConnectedHealthySources = healthySources.filter(
                  (entry) =>
                    entry.source !== "specialists" &&
                    (entry.status === "fresh" || entry.status === "ok"),
                );
                const isQuietCard =
                  warningSources.length === 0 &&
                  (!briefing.sections || briefing.sections.length === 0) &&
                  briefing.priorities.length === 0 &&
                  visibleBriefingProposals.length === 0;
                const displayHealthySources = isQuietCard
                  ? activeConnectedHealthySources
                  : healthySources;
                if (
                  warningSources.length === 0 &&
                  displayHealthySources.length === 0
                ) {
                  return null;
                }
                return (
                  <div
                    className="briefing__coverage"
                    data-testid="briefing-coverage"
                  >
                    {warningSources.length > 0 && (
                      <div className="status-banner" role="status">
                        <span>
                          {warningSources
                            .map((entry) => {
                              if (entry.source === "calendar") {
                                const base =
                                  entry.status === "off"
                                    ? "Calendar check is turned off. Meeting preparation may be incomplete."
                                    : entry.status === "paused"
                                      ? "Calendar check is paused. Meeting preparation may be incomplete."
                                      : entry.status === "never_checked"
                                        ? "Calendar has not been checked yet. Meeting preparation may be incomplete."
                                        : entry.status === "stale"
                                          ? "Calendar check is out of date. Meeting preparation may be incomplete."
                                          : entry.status === "partial"
                                            ? `Calendar check was partial (${entry.detail ?? "one account failed"}).`
                                            : "Calendar unavailable. Meeting preparation may be incomplete.";
                                return entry.checkedAt
                                  ? `${base} Last checked ${new Date(entry.checkedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}.`
                                  : base;
                              }
                              const name =
                                entry.source.charAt(0).toUpperCase() +
                                entry.source.slice(1);
                              return `${name}: ${entry.status.replace(/_/g, " ")}${entry.detail ? ` (${entry.detail})` : ""}`;
                            })
                            .join(" · ")}
                        </span>
                        <button
                          className="text-button"
                          disabled={briefBusy}
                          onClick={() => void handleRunBriefing()}
                          type="button"
                        >
                          Retry
                        </button>
                      </div>
                    )}
                    {displayHealthySources.length > 0 && (
                      <details className="muted">
                        <summary>Source status</summary>
                        <p>
                          {displayHealthySources
                            .map(
                              (entry) =>
                                `${entry.source.charAt(0).toUpperCase()}${entry.source.slice(1)}: ${entry.status.replace(/_/g, " ")}${entry.detail ? ` (${entry.detail})` : ""}`,
                            )
                            .join(" · ")}
                        </p>
                      </details>
                    )}
                  </div>
                );
              })()}
            {briefing.sections && briefing.sections.length > 0 ? (
              <div className="briefing__sections">
                {briefing.sections.map((section) => (
                  <div className="briefing__section" key={section.kind}>
                    <strong>{section.title}</strong>
                    <ul>
                      {section.items.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            ) : (
              briefing.priorities.length > 0 && (
                <ol>
                  {briefing.priorities.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ol>
              )
            )}
            {visibleBriefingProposals.length > 0 && (
              <ul aria-label="Suggested work" className="rows">
                {visibleBriefingProposals.map((proposal) => (
                  <li className="row row--top" key={proposal.id}>
                    <span className="row__main">
                      <strong>{proposal.objective}</strong>
                      <small>
                        For {proposal.targetAgentName} · {proposal.rationale} ·
                        about {formatMoney(proposal.estimatedCostUsdCents)}
                      </small>
                      {proposal.status === "completed" &&
                        proposal.resultSummary && (
                          <small className="muted">
                            <strong>Draft ready</strong> —{" "}
                            {proposal.resultSummary}
                          </small>
                        )}
                      {!proposal.targetAgentId &&
                        proposal.status !== "completed" && (
                          <small className="muted">
                            No matching specialist is currently active.
                          </small>
                        )}
                      {proposal.blockedReason && (
                        <small className="status-banner" role="alert">
                          {proposal.blockedReason}
                        </small>
                      )}
                    </span>
                    {proposal.status === "completed" ? (
                      <button
                        className="text-button"
                        disabled={briefBusy}
                        onClick={() => handleHideProposalResult(proposal.id)}
                        type="button"
                      >
                        Hide
                      </button>
                    ) : (
                      <>
                        <button
                          className="secondary-button"
                          disabled={briefBusy || !proposal.targetAgentId}
                          onClick={() => void handleApproveProposal(proposal)}
                          type="button"
                        >
                          {proposal.status === "interrupted"
                            ? "Review needed"
                            : "Approve"}
                        </button>
                        <button
                          className="text-button"
                          disabled={briefBusy}
                          onClick={() => handleDismissProposal(proposal.id)}
                          type="button"
                        >
                          Dismiss
                        </button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        <NeedsYou inbox={inbox} />

        <CloudBriefingsPanel />

        {!form && <PlanForAutomations />}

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
            <p className="muted" style={{ marginTop: "8px" }}>
              Tip: you can also ask in any chat — for example, &ldquo;Every
              weekday at 8am, tell me what needs a reply.&rdquo;
            </p>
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
          <FollowUpsPanel />
          <details className="more-options" data-testid="specialists">
            <summary>Specialists</summary>
            <PersistentAgentsPanel
              externalBriefing={briefing}
              externalDismissedProposalIds={dismissedProposalIds}
              externalRunResults={delegationResults}
              hideBriefingControls
              onExternalBriefingChange={setBriefing}
              onExternalDismissProposal={handleDismissProposal}
              onExternalRunResult={(agentId, result) =>
                setDelegationResults((current) => ({
                  ...current,
                  [agentId]: result,
                }))
              }
              onExternalStatusMessage={setStatus}
              refreshSignal={agentsRefreshSignal}
            />
          </details>
          <details
            className="more-options"
            data-testid="coding-team-runs"
            open={hasActiveCodingRun}
          >
            <summary>Coding team runs</summary>
            <MissionControlView
              embedded
              {...(onOpenConversation ? { onOpenConversation } : {})}
            />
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
