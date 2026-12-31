import { useEffect, useState } from "react";
import type { FormEvent } from "react";

import "../styles/pages.css";

import { Icon } from "../components";
import { MarkdownContent } from "../markdown/MarkdownContent";
import { openSafeExternalUrl } from "../services/use-chat-helpers";
import { errorMessage, formatMoney, relativeTimeInline } from "../types/app";
import {
  FALLBACK_TEMPLATES,
  SpecialistForm,
} from "./automations/SpecialistForm";
import { Menu } from "./Menu";
import { Switch } from "./Switch";

const ACTIVITY_KIND_LABELS: Readonly<
  Record<PersistentAgentActivityView["kind"], string>
> = {
  briefing: "Briefing",
  delegation: "Passed on",
  paused: "Turned off",
  permission_revoked: "Access taken away",
  resumed: "Turned on",
  run: "Asked",
  trigger: "Started by itself",
};

function getAgentsApi() {
  return window.teyrin?.agents;
}

export interface PersistentAgentsPanelProps {
  readonly externalBriefing?: ChiefOfStaffBriefingView | null;
  readonly externalDismissedProposalIds?: readonly string[];
  readonly onExternalBriefingChange?: (
    briefing: ChiefOfStaffBriefingView | null,
  ) => void;
  readonly onExternalDismissProposal?: (proposalId: string) => void;
  readonly onExternalStatusMessage?: (message: string | null) => void;
  readonly externalRunResults?: Readonly<
    Record<string, PersistentAgentRunResultView>
  >;
  readonly onExternalRunResult?: (
    agentId: string,
    result: PersistentAgentRunResultView,
  ) => void;
  /** When hoisted to AutomationsView header/top card, omit duplicate Brief me / Briefing UI. */
  readonly hideBriefingControls?: boolean;
  readonly refreshSignal?: number;
}

export function PersistentAgentsPanel({
  externalBriefing,
  externalDismissedProposalIds,
  externalRunResults,
  onExternalBriefingChange,
  onExternalDismissProposal,
  onExternalRunResult,
  onExternalStatusMessage,
  hideBriefingControls = false,
  refreshSignal = 0,
}: PersistentAgentsPanelProps = {}) {
  const [agents, setAgents] = useState<readonly PersistentAgentProfileView[]>(
    [],
  );
  const [templates, setTemplates] =
    useState<readonly PersistentAgentTemplateView[]>(FALLBACK_TEMPLATES);
  const [activity, setActivity] = useState<
    readonly PersistentAgentActivityView[]
  >([]);
  const [internalBriefing, setInternalBriefing] =
    useState<ChiefOfStaffBriefingView | null>(null);
  const [internalDismissedProposalIds, setInternalDismissedProposalIds] =
    useState<readonly string[]>([]);
  const briefing =
    externalBriefing !== undefined ? externalBriefing : internalBriefing;
  const dismissedProposalIds =
    externalDismissedProposalIds !== undefined
      ? externalDismissedProposalIds
      : internalDismissedProposalIds;
  const setBriefing = (next: ChiefOfStaffBriefingView | null) => {
    setInternalBriefing(next);
    onExternalBriefingChange?.(next);
  };
  const dismissProposalId = (id: string) => {
    setInternalDismissedProposalIds((current) =>
      current.includes(id) ? current : [...current, id],
    );
    onExternalDismissProposal?.(id);
  };

  const [creating, setCreating] = useState(false);
  const [objectiveByAgent, setObjectiveByAgent] = useState<
    Readonly<Record<string, string>>
  >({});
  const [internalRunResultByAgent, setRunResultByAgent] = useState<
    Readonly<Record<string, PersistentAgentRunResultView>>
  >({});
  const runResultByAgent = externalRunResults
    ? { ...internalRunResultByAgent, ...externalRunResults }
    : internalRunResultByAgent;
  const [openAgentId, setOpenAgentId] = useState<string | null>(null);
  const [memoriesByAgent, setMemoriesByAgent] = useState<
    Readonly<Record<string, readonly PersistentAgentMemoryView[]>>
  >({});
  const [newMemoryByAgent, setNewMemoryByAgent] = useState<
    Readonly<Record<string, string>>
  >({});

  const [askingId, setAskingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  async function refreshAll() {
    const api = getAgentsApi();
    if (!api) return;
    const [nextAgents, nextActivity] = await Promise.all([
      api.list(),
      api.listActivity(),
    ]);
    setAgents(nextAgents);
    setActivity(nextActivity);
  }

  useEffect(() => {
    const api = getAgentsApi();
    if (!api) return;
    void (async () => {
      try {
        const [loadedTemplates, nextAgents, nextActivity] = await Promise.all([
          api.templates().catch(() => []),
          api.list(),
          api.listActivity(),
        ]);
        if (loadedTemplates.length > 0) {
          setTemplates(loadedTemplates);
        }
        setAgents(nextAgents);
        setActivity(nextActivity);
      } catch (error) {
        setStatusMessage(
          errorMessage(error, "Specialists could not be loaded."),
        );
      }
    })();
  }, []);

  useEffect(() => {
    if (refreshSignal <= 0) return;
    void refreshAll().catch(() => undefined);
  }, [refreshSignal]);

  async function handleRunBriefing() {
    const api = getAgentsApi();
    if (!api) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      const chiefAgent = agents.find(
        (entry) => entry.roleTemplate === "chief_of_staff",
      );
      const nextBriefing = await api.chiefOfStaffReview(chiefAgent?.id);
      setBriefing(nextBriefing);
      setInternalDismissedProposalIds([]);
      const msg = "Your briefing is ready.";
      setStatusMessage(msg);
      onExternalStatusMessage?.(msg);
      await refreshAll();
    } catch (error) {
      setStatusMessage(
        errorMessage(error, "The briefing could not be prepared."),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handlePauseAll() {
    const api = getAgentsApi();
    if (!api) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      const result = await api.pauseAll();
      setStatusMessage(
        result.pausedCount === 1
          ? "Turned 1 specialist off."
          : `Turned ${result.pausedCount} specialists off.`,
      );
      await refreshAll();
    } catch (error) {
      setStatusMessage(errorMessage(error, "They could not be turned off."));
    } finally {
      setBusy(false);
    }
  }

  async function handleAgentAction(
    agent: PersistentAgentProfileView,
    action: "delete" | "pause" | "resume" | "revokePermissions",
  ) {
    const api = getAgentsApi();
    if (!api) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      if (action === "pause") {
        await api.pause(agent.id);
        setStatusMessage(`${agent.name} is off.`);
      } else if (action === "resume") {
        await api.resume(agent.id);
        setStatusMessage(`${agent.name} is on.`);
      } else if (action === "revokePermissions") {
        await api.revokePermissions(agent.id);
        setStatusMessage(
          `${agent.name} no longer has any tools, folders or shared notes.`,
        );
      } else {
        await api.delete(agent.id);
        if (openAgentId === agent.id) setOpenAgentId(null);
        setStatusMessage(`${agent.name} was deleted.`);
      }
      await refreshAll();
    } catch (error) {
      setStatusMessage(
        errorMessage(error, `Could not update "${agent.name}".`),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRunObjective(
    event: FormEvent<HTMLFormElement>,
    agent: PersistentAgentProfileView,
  ) {
    event.preventDefault();
    const api = getAgentsApi();
    const objective = (objectiveByAgent[agent.id] ?? "").trim();
    if (!api || !objective) return;
    setBusy(true);
    setAskingId(agent.id);
    setStatusMessage(null);
    try {
      const result = await api.run(agent.id, objective);
      setRunResultByAgent((current) => ({ ...current, [agent.id]: result }));
      onExternalRunResult?.(agent.id, result);
      setObjectiveByAgent((current) => ({ ...current, [agent.id]: "" }));
      setStatusMessage(
        result.blockedReason
          ? `${agent.name} could not do that: ${result.blockedReason}`
          : `${agent.name} has finished.`,
      );
      await refreshAll();
    } catch (error) {
      setStatusMessage(errorMessage(error, `Could not run "${agent.name}".`));
    } finally {
      setAskingId(null);
      setBusy(false);
    }
  }

  async function loadAgentMemories(agentId: string) {
    const api = getAgentsApi();
    if (!api) return;
    const list = await api.listMemories(agentId);
    setMemoriesByAgent((current) => ({ ...current, [agentId]: list }));
  }

  async function handleToggleOpen(agentId: string) {
    if (openAgentId === agentId) {
      setOpenAgentId(null);
      return;
    }
    setOpenAgentId(agentId);
    try {
      await loadAgentMemories(agentId);
    } catch (error) {
      setStatusMessage(errorMessage(error, "The notes could not be loaded."));
    }
  }

  async function handleAddMemory(
    event: FormEvent<HTMLFormElement>,
    agent: PersistentAgentProfileView,
  ) {
    event.preventDefault();
    const api = getAgentsApi();
    const content = (newMemoryByAgent[agent.id] ?? "").trim();
    if (!api || !content) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      await api.addMemory(agent.id, {
        content,
        projectId: agent.assignedProjectIds[0],
      });
      setNewMemoryByAgent((current) => ({ ...current, [agent.id]: "" }));
      await loadAgentMemories(agent.id);
      setStatusMessage("Note saved.");
    } catch (error) {
      setStatusMessage(errorMessage(error, "The note could not be saved."));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteMemory(agentId: string, memoryId: string) {
    const api = getAgentsApi();
    if (!api) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      await api.deleteMemory(agentId, memoryId);
      await loadAgentMemories(agentId);
      setStatusMessage("Note deleted.");
    } catch (error) {
      setStatusMessage(errorMessage(error, "The note could not be deleted."));
    } finally {
      setBusy(false);
    }
  }

  async function handleApproveProposal(
    proposal: ChiefOfStaffDelegationProposalView,
  ) {
    const api = getAgentsApi();
    if (!api || !proposal.targetAgentId) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      const outcome = api.approveProposal
        ? await api.approveProposal(proposal.id)
        : undefined;
      if (!outcome) {
        setStatusMessage("Update Teyrin to approve briefing proposals.");
        return;
      }
      if (outcome.result) {
        setRunResultByAgent((current) => ({
          ...current,
          [proposal.targetAgentId!]: outcome.result!,
        }));
      }
      const latest = await api.getLatestBriefing?.().catch(() => null);
      if (latest) {
        setBriefing(latest);
        setInternalDismissedProposalIds(latest.dismissedProposalIds ?? []);
      }
      const msg =
        outcome.ok && outcome.status === "completed"
          ? `Draft ready from ${proposal.targetAgentName}.`
          : outcome.blockedReason
            ? `${proposal.targetAgentName} could not do that: ${outcome.blockedReason}`
            : outcome.error ||
              outcome.summary ||
              "That could not be passed on.";
      setStatusMessage(msg);
      onExternalStatusMessage?.(msg);
      await refreshAll();
    } catch (error) {
      setStatusMessage(errorMessage(error, "That could not be passed on."));
    } finally {
      setBusy(false);
    }
  }

  const activeCount = agents.filter(
    (entry) => entry.status === "active",
  ).length;
  const visibleProposals = briefing
    ? briefing.proposals.filter(
        (proposal) => !dismissedProposalIds.includes(proposal.id),
      )
    : [];

  return (
    <div className="block" data-testid="specialists-panel">
      <div className="block__head">
        <p>Helpers with one job, their own notes and a daily spending limit.</p>
        {!hideBriefingControls && (
          <button
            className="secondary-button"
            disabled={busy}
            onClick={() => void handleRunBriefing()}
            type="button"
          >
            Brief me
          </button>
        )}
        <button
          className="secondary-button"
          onClick={() => setCreating(true)}
          type="button"
        >
          <Icon name="plus" />
          <span>New specialist</span>
        </button>
        {activeCount > 0 && (
          <Menu
            disabled={busy}
            items={[
              {
                icon: "stop",
                label: "Turn all off",
                onSelect: () => void handlePauseAll(),
              },
            ]}
            label="More actions for specialists"
          />
        )}
      </div>

      {statusMessage && (
        <p className="status-banner" role="status">
          {statusMessage}
        </p>
      )}

      {!hideBriefingControls && briefing && (
        <section aria-label="Briefing" className="briefing">
          <p>{briefing.summary}</p>
          {briefing.priorities.length > 0 && (
            <ol>
              {briefing.priorities.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ol>
          )}
          {visibleProposals.length > 0 && (
            <ul aria-label="Suggested work" className="rows">
              {visibleProposals.map((proposal) => (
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
                      disabled={busy}
                      onClick={() => {
                        setInternalDismissedProposalIds((current) =>
                          current.includes(proposal.id)
                            ? current
                            : [...current, proposal.id],
                        );
                        void getAgentsApi()
                          ?.hideProposalResult?.(proposal.id)
                          .catch(() => undefined);
                      }}
                      type="button"
                    >
                      Hide
                    </button>
                  ) : (
                    <>
                      <button
                        className="secondary-button"
                        disabled={busy || !proposal.targetAgentId}
                        onClick={() => void handleApproveProposal(proposal)}
                        type="button"
                      >
                        Approve
                      </button>
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() => dismissProposalId(proposal.id)}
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

      {agents.length > 0 && (
        <ul aria-label="Your specialists" className="rows">
          {agents.map((agent) => {
            const open = openAgentId === agent.id;
            const memories = memoriesByAgent[agent.id] ?? [];
            const result = runResultByAgent[agent.id];
            const on = agent.status === "active";
            return (
              <li
                className="schedule"
                data-off={!on || undefined}
                data-testid="specialist"
                key={agent.id}
              >
                <div className="row schedule__row">
                  <button
                    aria-expanded={open}
                    className="row__open"
                    onClick={() => void handleToggleOpen(agent.id)}
                    type="button"
                  >
                    <Icon className="schedule__arrow" name="chevron" />
                    <span className="row__main">
                      <strong>{agent.name}</strong>
                      <small>
                        {agent.purpose ? `${agent.purpose} · ` : ""}
                        {formatMoney(agent.spentTodayUsdCents)} of{" "}
                        {formatMoney(agent.budget.maxCostUsdCentsPerDay)} spent
                        today
                      </small>
                    </span>
                  </button>
                  <Switch
                    checked={on}
                    disabled={busy}
                    label={`${agent.name} is on`}
                    onChange={() =>
                      void handleAgentAction(agent, on ? "pause" : "resume")
                    }
                  />
                  <Menu
                    disabled={busy}
                    items={[
                      {
                        hint: `${agent.approvedTools.length} tools, ${agent.permittedFolderIds.length} folders`,
                        icon: "lock",
                        label: "Take away its access",
                        onSelect: () =>
                          void handleAgentAction(agent, "revokePermissions"),
                      },
                      {
                        danger: true,
                        icon: "trash",
                        label: "Delete",
                        onSelect: () => void handleAgentAction(agent, "delete"),
                      },
                    ]}
                    label={`More actions for ${agent.name}`}
                  />
                </div>
                {open && (
                  <div className="schedule__details">
                    <form
                      className="inline-form"
                      onSubmit={(event) =>
                        void handleRunObjective(event, agent)
                      }
                    >
                      <input
                        aria-label={`Ask ${agent.name}`}
                        disabled={busy || !on}
                        onChange={(event) =>
                          setObjectiveByAgent((current) => ({
                            ...current,
                            [agent.id]: event.target.value,
                          }))
                        }
                        placeholder={
                          on
                            ? `Ask ${agent.name} to do something`
                            : "Turned off"
                        }
                        value={objectiveByAgent[agent.id] ?? ""}
                      />
                      <button
                        className="secondary-button"
                        disabled={
                          busy ||
                          !on ||
                          !(objectiveByAgent[agent.id] ?? "").trim()
                        }
                        type="submit"
                      >
                        {askingId === agent.id ? "Working…" : "Ask"}
                      </button>
                    </form>
                    {result &&
                      (result.blockedReason ? (
                        <p className="schedule__prompt" role="status">
                          {result.blockedReason}
                        </p>
                      ) : (
                        <div className="run-result__body" role="status">
                          <MarkdownContent
                            content={result.outputText}
                            onOpenLink={openSafeExternalUrl}
                          />
                        </div>
                      ))}
                    <section aria-label={`Notes for ${agent.name}`}>
                      <h3>Notes it keeps</h3>
                      {memories.map((memory) => (
                        <div className="note" key={memory.id}>
                          <span>{memory.content}</span>
                          <button
                            aria-label="Delete note"
                            className="icon-button icon-button--sm"
                            disabled={busy}
                            onClick={() =>
                              void handleDeleteMemory(agent.id, memory.id)
                            }
                            title="Delete note"
                            type="button"
                          >
                            <Icon name="close" />
                          </button>
                        </div>
                      ))}
                      <form
                        className="inline-form"
                        onSubmit={(event) => void handleAddMemory(event, agent)}
                      >
                        <input
                          aria-label={`Add a note for ${agent.name}`}
                          onChange={(event) =>
                            setNewMemoryByAgent((current) => ({
                              ...current,
                              [agent.id]: event.target.value,
                            }))
                          }
                          placeholder="Something it should remember"
                          value={newMemoryByAgent[agent.id] ?? ""}
                        />
                        <button
                          className="secondary-button"
                          disabled={
                            busy || !(newMemoryByAgent[agent.id] ?? "").trim()
                          }
                          type="submit"
                        >
                          Save note
                        </button>
                      </form>
                    </section>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {activity.length > 0 && (
        <details className="more-options">
          <summary>What they did</summary>
          <ul aria-label="What your specialists did" className="rows">
            {activity.map((entry) => (
              <li className="row row--top" key={entry.id}>
                <span className="row__main">
                  <strong>
                    {entry.agentName}
                    {entry.status === "failed" && (
                      <span className="tag tag--danger">Did not finish</span>
                    )}
                  </strong>
                  <span>{entry.summary}</span>
                  <small>
                    {ACTIVITY_KIND_LABELS[entry.kind]} ·{" "}
                    {relativeTimeInline(entry.createdAt) || "just now"} ·{" "}
                    {formatMoney(entry.costUsdCents)}
                  </small>
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {creating && (
        <SpecialistForm
          onClose={() => setCreating(false)}
          onCreated={async (name) => {
            setStatusMessage(`${name} is ready.`);
            await refreshAll();
          }}
          templates={templates}
        />
      )}
    </div>
  );
}
