import { useEffect, useState } from "react";
import type { FormEvent } from "react";

import "../styles/pages.css";
import { Icon, type IconName } from "../components";
import { errorMessage, relativeTime, relativeTimeInline } from "../types/app";
import { Menu } from "./Menu";
import { Switch } from "./Switch";
import { describeGitHubAttention } from "./settings/connections-settings-helpers";

export interface WatchedUrlMonitorView {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly lastHash?: string;
  readonly lastCheckedAt?: string;
  readonly lastChangedAt?: string;
}

export interface ProactiveHeartbeatConfigView {
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly intervalMinutes: number;
  readonly quietHoursEnabled: boolean;
  readonly quietHoursStart: string;
  readonly quietHoursEnd: string;
  readonly monitors: {
    readonly email: boolean;
    readonly calendar: boolean;
    readonly github: boolean;
    readonly commitments?: boolean;
    readonly followUps?: boolean;
    readonly standingOrders?: readonly StandingOrderGlobalView[];
    readonly watchedUrls: readonly WatchedUrlMonitorView[];
  };
}

export interface ProactiveHeartbeatConfigPatchView {
  readonly enabled?: boolean;
  readonly paused?: boolean;
  readonly intervalMinutes?: number;
  readonly quietHoursEnabled?: boolean;
  readonly quietHoursStart?: string;
  readonly quietHoursEnd?: string;
  readonly monitors?: {
    readonly email?: boolean;
    readonly calendar?: boolean;
    readonly github?: boolean;
    readonly commitments?: boolean;
    readonly followUps?: boolean;
  };
}

export interface ProactiveDraftedActionView {
  readonly label: string;
  readonly kind: "reply_email" | "review_pr" | "open_chat" | "follow_up";
  readonly prompt: string;
  readonly requiresApproval: true;
}

export interface ProactiveInboxItemView {
  readonly id: string;
  readonly fingerprint: string;
  readonly source:
    "calendar" | "email" | "follow_ups" | "github" | "system" | "web";
  readonly severity: "urgent" | "important" | "info";
  readonly title: string;
  readonly summary: string;
  readonly detail?: string;
  readonly draftedAction?: ProactiveDraftedActionView;
  readonly status: "unread" | "approved" | "dismissed" | "snoozed";
  readonly snoozedUntil?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProactiveHeartbeatRunView {
  readonly runId: string;
  readonly ranAt: string;
  readonly outcome:
    | "no_reply"
    | "surfaced"
    | "skipped_quiet_hours"
    | "skipped_paused"
    | "error";
  readonly surfacedCount: number;
  readonly checkedSources: readonly string[];
  readonly note?: string;
}

export interface ProactiveStateView {
  readonly config: ProactiveHeartbeatConfigView;
  readonly items: readonly ProactiveInboxItemView[];
  readonly activeItems: readonly ProactiveInboxItemView[];
  readonly unreadCount: number;
  readonly recentRuns: readonly ProactiveHeartbeatRunView[];
  readonly lastRun: ProactiveHeartbeatRunView | null;
}

export interface ProactiveApproveResultView {
  readonly item: ProactiveInboxItemView;
  readonly draftedAction?: ProactiveDraftedActionView;
  readonly prompt: string;
  readonly requiresApproval: true;
}

interface ProactivePreloadBridge {
  getState(): Promise<ProactiveStateView>;
  updateConfig(
    patch: ProactiveHeartbeatConfigPatchView,
  ): Promise<ProactiveHeartbeatConfigView>;
  addStandingOrder?(input: {
    readonly category?:
      | "custom"
      | "follow_ups"
      | "marketing"
      | "operations"
      | "revenue"
      | "web_watch";
    readonly instruction: string;
    readonly title: string;
  }): Promise<StandingOrderGlobalView>;
  updateStandingOrder?(input: {
    readonly enabled?: boolean;
    readonly id: string;
    readonly instruction?: string;
    readonly title?: string;
  }): Promise<StandingOrderGlobalView>;
  removeStandingOrder?(id: string): Promise<boolean | void>;
  addWatchedUrl(input: {
    readonly label: string;
    readonly url: string;
  }): Promise<WatchedUrlMonitorView>;
  removeWatchedUrl(id: string): Promise<boolean | void>;
  runNow(options?: {
    readonly force?: boolean;
    readonly ignoreQuietHours?: boolean;
  }): Promise<ProactiveHeartbeatRunView>;
  approveItem(id: string): Promise<ProactiveApproveResultView>;
  dismissItem(id: string): Promise<ProactiveInboxItemView>;
  snoozeItem(id: string, minutes: number): Promise<ProactiveInboxItemView>;
  onChanged?(listener: (state: ProactiveStateView) => void): () => void;
}

export interface ProactiveInboxPanelProps {
  readonly onOpenApprovedActionInChat?: (payload: {
    readonly item: ProactiveInboxItemView;
    readonly label: string;
    readonly prompt: string;
  }) => void;
}

const INTERVAL_OPTIONS = [5, 15, 30, 60, 120, 240] as const;

const SEVERITY_ORDER: Readonly<
  Record<ProactiveInboxItemView["severity"], number>
> = {
  urgent: 0,
  important: 1,
  info: 2,
};

function getProactiveApi(): ProactivePreloadBridge | undefined {
  const bridge = (
    window as unknown as {
      readonly teyrin?: { readonly proactive?: ProactivePreloadBridge };
    }
  ).teyrin;
  return bridge?.proactive;
}

function formatOutcomeSummary(run: ProactiveHeartbeatRunView | null): string {
  if (!run) return "Not checked yet";
  const when = relativeTime(run.ranAt);
  const suffix = when ? ` · ${when}` : "";
  switch (run.outcome) {
    case "no_reply":
      return `Nothing needed you${suffix}`;
    case "surfaced":
      return `${run.surfacedCount} ${run.surfacedCount === 1 ? "thing" : "things"} found${suffix}`;
    case "skipped_quiet_hours":
      return `Quiet hours${suffix}`;
    case "skipped_paused":
      return `Paused${suffix}`;
    case "error":
      return `The last check did not finish${suffix}`;
  }
}

function sourceLabel(source: ProactiveInboxItemView["source"]): string {
  switch (source) {
    case "email":
      return "Email";
    case "calendar":
      return "Calendar";
    case "follow_ups":
      return "Follow-ups";
    case "github":
      return "GitHub";
    case "web":
      return "Web";
    case "system":
      return "System";
  }
}

type SourceHealth = boolean | "needs_attention" | null;

interface ConnectedSourceStatus {
  readonly email: boolean | null;
  readonly calendar: boolean | null;
  readonly github: SourceHealth;
}

function findLastSuccessfulRun(
  state: ProactiveStateView | null,
): ProactiveHeartbeatRunView | null {
  if (!state) return null;
  if (
    state.lastRun &&
    (state.lastRun.outcome === "no_reply" ||
      state.lastRun.outcome === "surfaced")
  ) {
    return state.lastRun;
  }
  return (
    state.recentRuns.find(
      (run) => run.outcome === "no_reply" || run.outcome === "surfaced",
    ) ?? null
  );
}

/** What Teyrin has noticed for the owner, and what it keeps an eye on. */
export function useProactiveInbox({
  onOpenApprovedActionInChat,
}: ProactiveInboxPanelProps) {
  const [state, setState] = useState<ProactiveStateView | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [watchLabel, setWatchLabel] = useState("");
  const [watchUrl, setWatchUrl] = useState("");
  const [orderTitle, setOrderTitle] = useState("");
  const [orderInstruction, setOrderInstruction] = useState("");
  const [connectedSources, setConnectedSources] =
    useState<ConnectedSourceStatus>({
      email: null,
      calendar: null,
      github: null,
    });

  async function refresh() {
    const api = getProactiveApi();
    if (!api) return;
    const next = await api.getState();
    setState(next);
  }

  useEffect(() => {
    const api = getProactiveApi();
    if (!api) return undefined;
    void refresh().catch((error) =>
      setStatusMessage(errorMessage(error, "This could not be loaded.")),
    );
    const unsubscribe = api.onChanged?.((next) => {
      setState(next);
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

  // Inspect which underlying accounts/sources are actually connected so we can
  // distinguish Enabled monitors from Connected sources (W11).
  useEffect(() => {
    let cancelled = false;
    async function detectConnectedSources() {
      const bridge = window.teyrin;
      if (!bridge) return;
      const [mailAccounts, devState, directory, connections] =
        await Promise.all([
          bridge.personalMail?.list
            ? bridge.personalMail.list().catch(() => null)
            : Promise.resolve(null),
          bridge.developer?.getState
            ? bridge.developer.getState().catch(() => null)
            : Promise.resolve(null),
          bridge.connectors?.directory
            ? bridge.connectors.directory().catch(() => null)
            : Promise.resolve(null),
          bridge.connections?.list
            ? bridge.connections.list().catch(() => null)
            : Promise.resolve(null),
        ]);
      if (cancelled) return;
      const dirEntries = Array.isArray(directory) ? directory : [];
      const dirHasConnected = (ids: readonly string[]) =>
        dirEntries.some(
          (entry) =>
            entry.connected === true &&
            ids.some(
              (needle) =>
                entry.id.toLowerCase().includes(needle) ||
                entry.name.toLowerCase().includes(needle),
            ),
        );

      const hasMailBridge = mailAccounts !== null || dirEntries.length > 0;
      const emailConnected = hasMailBridge
        ? Boolean(
            (Array.isArray(mailAccounts) &&
              mailAccounts.some((acct) => acct.status === "connected")) ||
            dirHasConnected([
              "gmail",
              "outlook",
              "google",
              "microsoft",
              "mail",
            ]),
          )
        : null;

      const calendarConnected =
        dirEntries.length > 0
          ? dirHasConnected(["calendar", "google", "microsoft"])
          : null;

      const hasGithubBridge = devState !== null || dirEntries.length > 0;
      const githubSignedIn = Boolean(
        devState?.github?.account?.state === "signed_in" ||
        devState?.github?.account?.connectionStatus === "connected" ||
        dirHasConnected(["github"]),
      );
      // Signed in is not enough: the monitor needs readable repositories. Ask
      // exactly what the Connections screen asks, so both pages agree.
      const githubHealthy =
        describeGitHubAttention(
          devState?.github ?? undefined,
          Array.isArray(connections)
            ? connections.find((entry) => entry.provider === "github")
            : undefined,
        ) === undefined;
      const githubConnected: SourceHealth = hasGithubBridge
        ? githubSignedIn
          ? githubHealthy
            ? true
            : "needs_attention"
          : false
        : null;

      setConnectedSources({
        email: emailConnected,
        calendar: calendarConnected,
        github: githubConnected,
      });
    }
    void detectConnectedSources();
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleCheckNow() {
    const api = getProactiveApi();
    if (!api) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      const run = await api.runNow({ ignoreQuietHours: true });
      await refresh();
      setStatusMessage(
        run.outcome === "no_reply"
          ? "Checked. Nothing needs you."
          : run.outcome === "surfaced"
            ? `${run.surfacedCount} new ${run.surfacedCount === 1 ? "thing" : "things"} found.`
            : formatOutcomeSummary(run),
      );
    } catch (error) {
      setStatusMessage(errorMessage(error, "The check could not run."));
    } finally {
      setBusy(false);
    }
  }

  async function handlePatchConfig(patch: ProactiveHeartbeatConfigPatchView) {
    const api = getProactiveApi();
    if (!api) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      await api.updateConfig(patch);
      await refresh();
    } catch (error) {
      setStatusMessage(errorMessage(error, "That could not be saved."));
    } finally {
      setBusy(false);
    }
  }

  async function handleAddWatchedUrl(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const api = getProactiveApi();
    if (!api || !watchLabel.trim() || !watchUrl.trim()) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      await api.addWatchedUrl({
        label: watchLabel.trim(),
        url: watchUrl.trim(),
      });
      setWatchLabel("");
      setWatchUrl("");
      setStatusMessage("Teyrin is watching that page.");
      await refresh();
    } catch (error) {
      setStatusMessage(
        errorMessage(error, "Could not add that watched web page."),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveWatchedUrl(id: string) {
    const api = getProactiveApi();
    if (!api) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      await api.removeWatchedUrl(id);
      await refresh();
    } catch (error) {
      setStatusMessage(
        errorMessage(error, "Could not remove watched web page."),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleAddStandingOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const api = getProactiveApi();
    if (
      !api?.addStandingOrder ||
      !orderTitle.trim() ||
      !orderInstruction.trim()
    ) {
      return;
    }
    setBusy(true);
    setStatusMessage(null);
    try {
      await api.addStandingOrder({
        category: "custom",
        instruction: orderInstruction.trim(),
        title: orderTitle.trim(),
      });
      setOrderTitle("");
      setOrderInstruction("");
      setStatusMessage("Added standing order.");
      await refresh();
    } catch (error) {
      setStatusMessage(errorMessage(error, "Could not save standing order."));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleStandingOrder(id: string, enabled: boolean) {
    const api = getProactiveApi();
    if (!api?.updateStandingOrder) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      await api.updateStandingOrder({ enabled, id });
      await refresh();
    } catch (error) {
      setStatusMessage(errorMessage(error, "Could not update standing order."));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveStandingOrder(id: string) {
    const api = getProactiveApi();
    if (!api?.removeStandingOrder) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      await api.removeStandingOrder(id);
      await refresh();
    } catch (error) {
      setStatusMessage(errorMessage(error, "Could not remove standing order."));
    } finally {
      setBusy(false);
    }
  }

  async function handleApprove(item: ProactiveInboxItemView) {
    const api = getProactiveApi();
    if (!api) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      const result = await api.approveItem(item.id);
      await refresh();
      onOpenApprovedActionInChat?.({
        item: result.item,
        label: result.draftedAction?.label ?? item.title,
        prompt: result.prompt,
      });
    } catch (error) {
      setStatusMessage(errorMessage(error, "That could not be opened."));
    } finally {
      setBusy(false);
    }
  }

  async function handleSnooze(item: ProactiveInboxItemView) {
    const api = getProactiveApi();
    if (!api) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      await api.snoozeItem(item.id, 60);
      await refresh();
      setStatusMessage("Teyrin will remind you in an hour.");
    } catch (error) {
      setStatusMessage(errorMessage(error, "That could not be put off."));
    } finally {
      setBusy(false);
    }
  }

  async function handleDismiss(item: ProactiveInboxItemView) {
    const api = getProactiveApi();
    if (!api) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      await api.dismissItem(item.id);
      await refresh();
    } catch (error) {
      setStatusMessage(errorMessage(error, "That could not be dismissed."));
    } finally {
      setBusy(false);
    }
  }

  const config = state?.config;
  const activeItems = [...(state?.activeItems ?? [])].sort((left, right) => {
    const rankDelta =
      SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity];
    if (rankDelta !== 0) return rankDelta;
    return right.createdAt.localeCompare(left.createdAt);
  });

  const isActive = Boolean(config && config.enabled && !config.paused);
  const lastSuccessfulRun = findLastSuccessfulRun(state);
  const checkedSourcesSet = new Set(
    (
      lastSuccessfulRun?.checkedSources ??
      state?.lastRun?.checkedSources ??
      []
    ).map((src) => src.toLowerCase()),
  );

  const effectiveConnected = {
    email:
      connectedSources.email !== null
        ? connectedSources.email
        : checkedSourcesSet.has("email")
          ? true
          : null,
    calendar:
      connectedSources.calendar !== null
        ? connectedSources.calendar
        : checkedSourcesSet.has("calendar")
          ? true
          : null,
    github:
      connectedSources.github !== null
        ? connectedSources.github
        : checkedSourcesSet.has("github")
          ? true
          : null,
  };

  async function handleDismissAll() {
    const api = getProactiveApi();
    if (!api || activeItems.length === 0) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      for (const item of activeItems) {
        await api.dismissItem(item.id);
      }
      await refresh();
      setStatusMessage("Cleared all items that needed you.");
    } catch (error) {
      setStatusMessage(errorMessage(error, "Some items could not be cleared."));
    } finally {
      setBusy(false);
    }
  }

  return {
    activeItems,
    available: Boolean(getProactiveApi()),
    busy,
    config,
    connected: effectiveConnected,
    handleAddStandingOrder,
    handleAddWatchedUrl,
    handleApprove,
    handleCheckNow,
    handleDismiss,
    handleDismissAll,
    handlePatchConfig,
    handleRemoveStandingOrder,
    handleRemoveWatchedUrl,
    handleSnooze,
    handleToggleStandingOrder,
    isActive,
    lastRun: lastSuccessfulRun ?? state?.lastRun ?? null,
    orderInstruction,
    orderTitle,
    setOrderInstruction,
    setOrderTitle,
    setWatchLabel,
    setWatchUrl,
    statusMessage,
    watchLabel,
    watchUrl,
  };
}

type ProactiveInbox = ReturnType<typeof useProactiveInbox>;

const SOURCE_ICONS: Readonly<
  Record<ProactiveInboxItemView["source"], IconName>
> = {
  calendar: "clock",
  email: "message",
  follow_ups: "clock",
  github: "code",
  system: "spark",
  web: "eye",
};

/** Strip raw markdown markers and ragged hard-cut word stubs from inbox summaries. */
export function formatInboxSummary(raw: string): string {
  const cleaned = raw
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/(^|\s)#{1,6}\s+/gu, "$1")
    .replace(/(\*\*|__|~~|`)/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return "";
  // Older pollers sliced summaries at a fixed character count, leaving mid-word tails.
  const looksHardCut =
    raw.trim().length >= 150 &&
    !/[.!?…"')\]]$/u.test(cleaned) &&
    /[A-Za-z0-9]$/u.test(cleaned);
  if (!looksHardCut) return cleaned;
  const lastSpace = cleaned.lastIndexOf(" ");
  if (lastSpace > 40) {
    return `${cleaned.slice(0, lastSpace).replace(/[,:;\-–—]+$/u, "")}…`;
  }
  return `${cleaned}…`;
}

const NEEDS_YOU_SHOWN = 4;

/** Things Teyrin found that need the owner. Nothing shows when it is quiet. */
export function NeedsYou({ inbox }: { readonly inbox: ProactiveInbox }) {
  const { activeItems, busy } = inbox;
  const [showAll, setShowAll] = useState(false);
  if (activeItems.length === 0) return null;
  return (
    <section aria-labelledby="needs-you-heading" className="block">
      <header className="block__head">
        <h2 id="needs-you-heading">Needs you ({activeItems.length})</h2>
        <button
          className="text-button"
          disabled={busy}
          onClick={() => void inbox.handleDismissAll()}
          type="button"
        >
          Clear all
        </button>
      </header>
      <ul className="rows">
        {(showAll ? activeItems : activeItems.slice(0, NEEDS_YOU_SHOWN)).map(
          (item) => (
            <li className="row row--top" data-testid="needs-you" key={item.id}>
              <Icon name={SOURCE_ICONS[item.source]} />
              <div className="row__main">
                <strong>
                  {item.title}
                  {item.severity === "urgent" && (
                    <span className="tag tag--danger">Urgent</span>
                  )}
                </strong>
                <span>{formatInboxSummary(item.summary)}</span>
                {item.detail && <small>{item.detail}</small>}
                <small>
                  {sourceLabel(item.source)} ·{" "}
                  {relativeTimeInline(item.createdAt)}
                  {item.draftedAction &&
                    ` · Teyrin can help: ${item.draftedAction.label}`}
                </small>
              </div>
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() => void inbox.handleApprove(item)}
                title={item.draftedAction?.prompt}
                type="button"
              >
                Open in chat
              </button>
              <Menu
                disabled={busy}
                items={[
                  {
                    icon: "clock",
                    label: "Remind me in an hour",
                    onSelect: () => void inbox.handleSnooze(item),
                  },
                  {
                    icon: "close",
                    label: "Dismiss",
                    onSelect: () => void inbox.handleDismiss(item),
                  },
                ]}
                label={`More actions for ${item.title}`}
              />
            </li>
          ),
        )}
      </ul>
      {activeItems.length > NEEDS_YOU_SHOWN && !showAll && (
        <button
          className="text-button"
          onClick={() => setShowAll(true)}
          type="button"
        >
          Show {activeItems.length - NEEDS_YOU_SHOWN} more
        </button>
      )}
    </section>
  );
}

function sourceHint(status: boolean | "needs_attention" | null): string {
  if (status === true) return "Connected";
  if (status === "needs_attention") return "Needs attention in Connections";
  if (status === false) return "Not connected yet. Add it in Connections";
  return "Uses your connected account";
}

/** What Teyrin keeps an eye on between chats, folded away until wanted. */
export function WatchSettings({ inbox }: { readonly inbox: ProactiveInbox }) {
  const { busy, config, isActive } = inbox;
  if (!config) return null;
  const sources = [
    ["email", "Email"],
    ["calendar", "Calendar"],
    ["github", "GitHub"],
  ] as const;
  return (
    <details className="more-options" data-testid="watch-settings">
      <summary>
        Watch for things I should know
        <small>{isActive ? "On" : "Off"}</small>
      </summary>
      <div className="settings-list">
        <div className="settings-list__row">
          <span className="row__main">
            <strong>Keep watch</strong>
            <small>
              {formatOutcomeSummary(inbox.lastRun)}. Teyrin only looks: it never
              replies or changes anything by itself.
            </small>
          </span>
          <button
            className="text-button"
            disabled={busy}
            onClick={() => void inbox.handleCheckNow()}
            type="button"
          >
            Check now
          </button>
          <Switch
            checked={isActive}
            disabled={busy}
            label="Keep watch"
            onChange={(on) =>
              void inbox.handlePatchConfig(
                on ? { enabled: true, paused: false } : { paused: true },
              )
            }
          />
        </div>
        {sources.map(([key, label]) => (
          <div className="settings-list__row" key={key}>
            <span className="row__main">
              <strong>{label}</strong>
              <small>{sourceHint(inbox.connected[key])}</small>
            </span>
            <Switch
              // Nothing is being watched until the account is connected.
              checked={config.monitors[key] && inbox.connected[key] !== false}
              disabled={busy || inbox.connected[key] === false}
              label={label}
              onChange={(on) =>
                void inbox.handlePatchConfig({ monitors: { [key]: on } })
              }
            />
          </div>
        ))}
        <div className="settings-list__row">
          <span className="row__main">
            <strong>Track open commitments</strong>
            <small>
              Spots things you said you would do in recent chats. Checked on
              this computer, never by an online AI.
            </small>
          </span>
          <Switch
            checked={config.monitors.commitments === true}
            disabled={busy}
            label="Track open commitments"
            onChange={(on) =>
              void inbox.handlePatchConfig({ monitors: { commitments: on } })
            }
          />
        </div>
        <div className="settings-list__row">
          <span className="row__main">
            <strong>Track follow-ups</strong>
            <small>
              Nudges you gently when a client, lead, or supplier follow-up falls
              due. Never sends anything without your approval.
            </small>
          </span>
          <Switch
            checked={config.monitors.followUps !== false}
            disabled={busy}
            label="Track follow-ups"
            onChange={(on) =>
              void inbox.handlePatchConfig({ monitors: { followUps: on } })
            }
          />
        </div>
        <div className="settings-list__row">
          <span className="row__main">
            <strong>How often</strong>
          </span>
          <select
            aria-label="How often"
            disabled={busy}
            onChange={(event) =>
              void inbox.handlePatchConfig({
                intervalMinutes: Number(event.target.value),
              })
            }
            value={config.intervalMinutes}
          >
            {[...new Set([...INTERVAL_OPTIONS, config.intervalMinutes])]
              .sort((a, b) => a - b)
              .map((minutes) => (
                <option key={minutes} value={minutes}>
                  {minutes < 60
                    ? `Every ${minutes} minutes`
                    : minutes === 60
                      ? "Every hour"
                      : `Every ${minutes / 60} hours`}
                </option>
              ))}
          </select>
        </div>
        <div className="settings-list__row">
          <span className="row__main">
            <strong>Quiet hours</strong>
          </span>
          {config.quietHoursEnabled && (
            <span className="time-range">
              <input
                aria-label="Quiet hours start"
                disabled={busy}
                onChange={(event) =>
                  void inbox.handlePatchConfig({
                    quietHoursStart: event.target.value,
                  })
                }
                type="time"
                value={config.quietHoursStart}
              />
              to
              <input
                aria-label="Quiet hours end"
                disabled={busy}
                onChange={(event) =>
                  void inbox.handlePatchConfig({
                    quietHoursEnd: event.target.value,
                  })
                }
                type="time"
                value={config.quietHoursEnd}
              />
            </span>
          )}
          <Switch
            checked={config.quietHoursEnabled}
            disabled={busy}
            label="Quiet hours"
            onChange={(on) =>
              void inbox.handlePatchConfig({ quietHoursEnabled: on })
            }
          />
        </div>
        {config.monitors.watchedUrls.map((entry) => (
          <div className="settings-list__row" key={entry.id}>
            <span className="row__main">
              <strong>{entry.label}</strong>
              <small>{entry.url}</small>
            </span>
            <button
              aria-label={`Stop watching ${entry.label}`}
              className="icon-button icon-button--sm"
              disabled={busy}
              onClick={() => void inbox.handleRemoveWatchedUrl(entry.id)}
              title="Stop watching"
              type="button"
            >
              <Icon name="close" />
            </button>
          </div>
        ))}
        <form
          className="settings-list__row settings-list__form"
          onSubmit={(event) => void inbox.handleAddWatchedUrl(event)}
        >
          <input
            aria-label="Name of the page"
            disabled={busy}
            maxLength={80}
            onChange={(event) => inbox.setWatchLabel(event.target.value)}
            placeholder="Name"
            value={inbox.watchLabel}
          />
          <input
            aria-label="Web address to watch"
            disabled={busy}
            maxLength={2048}
            onChange={(event) => inbox.setWatchUrl(event.target.value)}
            placeholder="https://example.com/news"
            type="url"
            value={inbox.watchUrl}
          />
          <button
            className="secondary-button"
            disabled={
              busy || !inbox.watchLabel.trim() || !inbox.watchUrl.trim()
            }
            type="submit"
          >
            Watch page
          </button>
        </form>
        {(config.monitors.standingOrders ?? []).map((order) => (
          <div
            className="settings-list__row"
            data-testid="standing-order-row"
            key={order.id}
          >
            <span className="row__main">
              <strong>{order.title}</strong>
              <small>{order.instruction}</small>
            </span>
            <Switch
              checked={order.enabled}
              disabled={busy}
              label={order.title}
              onChange={(on) =>
                void inbox.handleToggleStandingOrder(order.id, on)
              }
            />
            <button
              aria-label={`Remove standing order ${order.title}`}
              className="icon-button icon-button--sm"
              disabled={busy}
              onClick={() => void inbox.handleRemoveStandingOrder(order.id)}
              title="Remove standing order"
              type="button"
            >
              <Icon name="close" />
            </button>
          </div>
        ))}
        <form
          className="settings-list__row settings-list__form"
          data-testid="standing-order-form"
          onSubmit={(event) => void inbox.handleAddStandingOrder(event)}
        >
          <input
            aria-label="Standing order name"
            disabled={busy}
            maxLength={80}
            onChange={(event) => inbox.setOrderTitle(event.target.value)}
            placeholder="Standing rule name"
            value={inbox.orderTitle}
          />
          <input
            aria-label="Standing order instruction"
            disabled={busy}
            maxLength={400}
            onChange={(event) => inbox.setOrderInstruction(event.target.value)}
            placeholder="Alert me only when…"
            value={inbox.orderInstruction}
          />
          <button
            className="secondary-button"
            disabled={
              busy || !inbox.orderTitle.trim() || !inbox.orderInstruction.trim()
            }
            type="submit"
          >
            Add rule
          </button>
        </form>
      </div>
    </details>
  );
}

/** Compact, collapsed-by-default follow-up ledger tucked into Automations. */
export function FollowUpsPanel() {
  const [entries, setEntries] = useState<readonly FollowUpEntryGlobalView[]>(
    [],
  );
  const [busy, setBusy] = useState(false);
  const [contactName, setContactName] = useState("");
  const [topic, setTopic] = useState("");

  async function refresh() {
    const api = window.teyrin?.followups;
    if (!api?.list) return;
    try {
      const list = await api.list({ status: "open" });
      setEntries(Array.isArray(list) ? list : []);
    } catch {
      // Never clutter or break Automations if followups bridge is absent.
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  if (!window.teyrin?.followups?.list) return null;

  async function handleLog(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const api = window.teyrin?.followups;
    if (!api?.log || !contactName.trim() || !topic.trim()) return;
    setBusy(true);
    try {
      await api.log({
        contactName: contactName.trim(),
        followUpInDays: 3,
        topic: topic.trim(),
      });
      setContactName("");
      setTopic("");
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function handleResolve(id: string, status: "replied" | "closed") {
    const api = window.teyrin?.followups;
    if (!api?.update) return;
    setBusy(true);
    try {
      await api.update({ id, status });
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="more-options" data-testid="follow-ups-panel">
      <summary>
        Follow-ups
        {entries.length > 0 && <small>{entries.length} open</small>}
      </summary>
      <div className="settings-list">
        {entries.length === 0 ? (
          <div className="settings-list__row">
            <span className="row__main">
              <small>
                No open follow-ups yet. Add one below or ask Teyrin in any chat
                to track a quote, enquiry, or reply.
              </small>
            </span>
          </div>
        ) : (
          entries.map((entry) => (
            <div
              className="settings-list__row"
              data-testid="follow-up-row"
              key={entry.id}
            >
              <span className="row__main">
                <strong>
                  {entry.contactName}
                  {entry.organisation ? ` · ${entry.organisation}` : ""}
                </strong>
                <small>
                  {entry.topic} · Due {relativeTimeInline(entry.nextDueAt)}
                </small>
              </span>
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() => void handleResolve(entry.id, "replied")}
                type="button"
              >
                Replied
              </button>
              <button
                aria-label={`Close follow-up for ${entry.contactName}`}
                className="icon-button icon-button--sm"
                disabled={busy}
                onClick={() => void handleResolve(entry.id, "closed")}
                title="Close"
                type="button"
              >
                <Icon name="close" />
              </button>
            </div>
          ))
        )}
        <form
          className="settings-list__row settings-list__form"
          data-testid="follow-up-form"
          onSubmit={(event) => void handleLog(event)}
        >
          <input
            aria-label="Contact name"
            disabled={busy}
            maxLength={80}
            onChange={(event) => setContactName(event.target.value)}
            placeholder="Contact name"
            value={contactName}
          />
          <input
            aria-label="Follow-up topic"
            disabled={busy}
            maxLength={180}
            onChange={(event) => setTopic(event.target.value)}
            placeholder="Quote, enquiry, or topic"
            value={topic}
          />
          <button
            className="secondary-button"
            disabled={busy || !contactName.trim() || !topic.trim()}
            type="submit"
          >
            Track
          </button>
        </form>
      </div>
    </details>
  );
}
