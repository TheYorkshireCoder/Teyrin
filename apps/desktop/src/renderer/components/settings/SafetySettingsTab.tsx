import { useEffect, useState } from "react";
import type { FormEvent } from "react";

import { ComputerControlSettingsCard } from "./ComputerControlSettingsCard";
import { PrivateDetailsCard } from "./PrivateDetailsCard";
import { StandingPermissionsSettingsCard } from "./StandingPermissionsSettingsCard";
import { errorMessage, formatUsd } from "../../types/app";
import {
  formatRegionalDate,
  useRegionalPreferences,
} from "../../utils/regional";
import { Switch } from "../Switch";
import { SettingRow } from "./SettingRow";
import { THIS_COMPUTER } from "../../utils/platform-copy";

/**
 * The tool names below mirror `AUTONOMY_PRESETS_V1` in the main process. The
 * main process stays the source of truth and applies every change; the
 * renderer only needs them to show which switches are on.
 */
const PRESET_TOOLS: Readonly<Record<AutonomyPresetIdView, readonly string[]>> =
  (() => {
    const codeBuild = [
      "code.export_to_host",
      "code.export_artifacts",
      "code.clone",
    ];
    // Matches AUTONOMY_PRESETS_V1 in main: GitHub writes are never part of a
    // preset; "Always allow" on a card keeps them per repository.
    const gitGithub = ["git.fetch", "git.pull", "git.merge"];
    const appDeploy: string[] = [];
    return {
      all_builder: [...new Set([...codeBuild, ...gitGithub, ...appDeploy])],
      app_deploy: appDeploy,
      code_build: codeBuild,
      git_github: gitGithub,
    };
  })();

function presetStatusFor(
  current: readonly string[],
): Record<AutonomyPresetIdView, boolean> {
  const allowed = new Set(current);
  const isOn = (id: AutonomyPresetIdView) => {
    const tools = PRESET_TOOLS[id];
    return tools.length > 0 && tools.every((tool) => allowed.has(tool));
  };
  return {
    all_builder: isOn("all_builder"),
    app_deploy: isOn("app_deploy"),
    code_build: isOn("code_build"),
    git_github: isOn("git_github"),
  };
}

interface AutonomyToolMeta {
  readonly description: string;
  readonly id: string;
  readonly scope: "external" | "local";
}

const LOCAL_SANDBOX_TOOLS: readonly AutonomyToolMeta[] = [
  {
    description: "Apply sandbox changes to your granted workspace folder",
    id: "code.export_to_host",
    scope: "local",
  },
  {
    description: "Export build artifacts from the coding sandbox",
    id: "code.export_artifacts",
    scope: "local",
  },
  {
    description: "Clone repositories into your local coding workspace",
    id: "code.clone",
    scope: "local",
  },
];

const LOCAL_GIT_TOOLS: readonly AutonomyToolMeta[] = [
  {
    description: "Fetch remote refs into your local repository",
    id: "git.fetch",
    scope: "local",
  },
  {
    description: "Pull updates into your local branch",
    id: "git.pull",
    scope: "local",
  },
  {
    description: "Merge branches locally inside your repository",
    id: "git.merge",
    scope: "local",
  },
];

const EXTERNAL_GITHUB_TOOLS: readonly AutonomyToolMeta[] = [
  {
    description: "Open pull requests on GitHub",
    id: "github.create_pull_request",
    scope: "external",
  },
  {
    description: "Create issues on GitHub",
    id: "github.create_issue",
    scope: "external",
  },
  {
    description: "Post comments on GitHub pull requests and issues",
    id: "github.comment",
    scope: "external",
  },
  {
    description: "Trigger GitHub Actions workflows",
    id: "github.trigger_workflow",
    scope: "external",
  },
  {
    description: "Create GitHub releases",
    id: "github.create_release",
    scope: "external",
  },
];

const ALL_BUILDER_TOOL_META: readonly AutonomyToolMeta[] = [
  ...LOCAL_SANDBOX_TOOLS,
  ...LOCAL_GIT_TOOLS,
];

/** "git.fetch:owner/repo" in words, with where it applies. */
function toolName(key: string): string {
  const [id = key, ...where] = key.split(":");
  const known = [...ALL_BUILDER_TOOL_META, ...EXTERNAL_GITHUB_TOOLS].find(
    (tool) => tool.id === id,
  )?.description;
  const words = id.replace(/[._]/gu, " ");
  const name = known ?? words.charAt(0).toUpperCase() + words.slice(1);
  const place = where.join(":");
  return place && place !== "unscoped" ? `${name} (${place})` : name;
}

export function SafetySettingsTab() {
  useRegionalPreferences();
  const [limits, setLimits] = useState<ChatLimitsView | null>(null);
  const [limitsDraft, setLimitsDraft] = useState({
    costDollars: "0.50",
    maxModelRounds: "24",
    maxToolCalls: "60",
    maxToolCallsPerRound: "12",
  });
  const [limitsStatus, setLimitsStatus] = useState<string | null>(null);

  const [usage, setUsage] = useState<UsageSummaryView | null>(null);
  const [rollingCapsDraft, setRollingCapsDraft] = useState({
    dailyDollars: "",
    weeklyDollars: "",
    monthlyDollars: "",
  });
  const [rollingCapsStatus, setRollingCapsStatus] = useState<string | null>(
    null,
  );
  const [alertThresholdDollars, setAlertThresholdDollars] = useState("");
  const [alertSavedCents, setAlertSavedCents] = useState<number | null>(null);
  const [alertStatus, setAlertStatus] = useState<string | null>(null);

  const [sessionRules, setSessionRules] = useState<
    readonly ApprovalSessionRuleView[]
  >([]);
  const [rulesStatus, setRulesStatus] = useState<string | null>(null);

  const [allowedTools, setAllowedTools] = useState<readonly string[]>([]);
  const [autonomyBusy, setAutonomyBusy] = useState(false);
  const [autonomyStatus, setAutonomyStatus] = useState<string | null>(null);
  const [fullPresetPreviewOpen, setFullPresetPreviewOpen] = useState(false);
  const [migrationNotice, setMigrationNotice] = useState<{
    readonly dismissed: boolean;
    readonly migratedAt: string;
    readonly removedTools: readonly string[];
    readonly version: 1;
  } | null>(null);
  const [blockCliUnattended, setBlockCliUnattended] = useState(true);
  const [cliGuardrailBusy, setCliGuardrailBusy] = useState(false);
  const [cliGuardrailStatus, setCliGuardrailStatus] = useState<string | null>(
    null,
  );
  const [bypassPermissions, setBypassPermissions] = useState(false);
  const [bypassBusy, setBypassBusy] = useState(false);
  const [bypassStatus, setBypassStatus] = useState<string | null>(null);
  const presetStatus = presetStatusFor(allowedTools);

  useEffect(() => {
    void window.teyrin?.toolApprovals
      ?.alwaysAllowed()
      .then(setAllowedTools)
      .catch(() => setAllowedTools([]));

    void window.teyrin?.toolApprovals
      ?.migrationNotice?.()
      .then(setMigrationNotice)
      .catch(() => undefined);

    void window.teyrin?.toolApprovals?.subscriptionGuardrail
      ?.get()
      .then((res) => setBlockCliUnattended(res.blockUnattended))
      .catch(() => undefined);

    void window.teyrin?.toolApprovals?.bypassPermissions
      ?.get()
      .then((res) => setBypassPermissions(res.enabled === true))
      .catch(() => undefined);

    const onBypassChanged = (event: Event) => {
      const enabled = (event as CustomEvent<{ enabled?: boolean }>).detail
        ?.enabled;
      if (typeof enabled === "boolean") setBypassPermissions(enabled);
    };
    window.addEventListener(
      "teyrin:bypass-permissions-changed",
      onBypassChanged,
    );
    const unsubIpc =
      window.teyrin?.toolApprovals?.bypassPermissions?.onChanged?.(
        (payload) => {
          if (typeof payload?.enabled === "boolean") {
            setBypassPermissions(payload.enabled);
          }
        },
      );
    return () => {
      window.removeEventListener(
        "teyrin:bypass-permissions-changed",
        onBypassChanged,
      );
      unsubIpc?.();
    };
  }, []);

  useEffect(() => {
    void window.teyrin?.chatLimits
      ?.get()
      .then((next) => {
        setLimits(next);
        setLimitsDraft({
          costDollars: (next.maxEstimatedCostUsdCents / 100).toFixed(2),
          maxModelRounds: String(next.maxModelRounds ?? 24),
          maxToolCalls: String(next.maxToolCalls),
          maxToolCallsPerRound: String(next.maxToolCallsPerRound),
        });
      })
      .catch(() => undefined);

    void window.teyrin?.usage
      ?.summary()
      .then(setUsage)
      .catch(() => undefined);

    void window.teyrin?.usage
      ?.getRollingCaps?.()
      .then((caps) => {
        setRollingCapsDraft({
          dailyDollars:
            caps.dailyUsdCents !== null
              ? (caps.dailyUsdCents / 100).toFixed(2)
              : "",
          weeklyDollars:
            caps.weeklyUsdCents !== null
              ? (caps.weeklyUsdCents / 100).toFixed(2)
              : "",
          monthlyDollars:
            caps.monthlyUsdCents !== null
              ? (caps.monthlyUsdCents / 100).toFixed(2)
              : "",
        });
      })
      .catch(() => undefined);

    void window.teyrin?.usage
      ?.getMonthlyAlert?.()
      .then((res) => {
        setAlertSavedCents(res.thresholdUsdCents);
        setAlertThresholdDollars(
          res.thresholdUsdCents !== null
            ? (res.thresholdUsdCents / 100).toFixed(2)
            : "",
        );
      })
      .catch(() => undefined);

    void window.teyrin?.approvals
      ?.sessionRules()
      .then(setSessionRules)
      .catch(() => undefined);
  }, []);

  async function saveLimits(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!window.teyrin?.chatLimits) return;
    setLimitsStatus(null);
    try {
      const cents = Math.round(
        Number.parseFloat(limitsDraft.costDollars) * 100,
      );
      const next = await window.teyrin.chatLimits.set({
        maxEstimatedCostUsdCents: Number.isFinite(cents) ? cents : 50,
        maxModelRounds: Number.parseInt(limitsDraft.maxModelRounds, 10) || 24,
        maxToolCalls: Number.parseInt(limitsDraft.maxToolCalls, 10) || 60,
        maxToolCallsPerRound:
          Number.parseInt(limitsDraft.maxToolCallsPerRound, 10) || 12,
      });
      setLimits(next);
      setLimitsStatus("Per-request limits saved.");
    } catch (error) {
      setLimitsStatus(errorMessage(error, "Limits could not be saved."));
    }
  }

  async function changePreset(
    presetId: AutonomyPresetIdView,
    enabled: boolean,
  ) {
    const api = window.teyrin?.toolApprovals?.setPreset;
    if (!api) return;
    setAutonomyBusy(true);
    setAutonomyStatus(null);
    try {
      setAllowedTools(await api(presetId, enabled));
      if (presetId === "all_builder") {
        setFullPresetPreviewOpen(false);
      }
      setAutonomyStatus(
        enabled
          ? "Saved. Teyrin will now run these actions without asking."
          : "Saved. Teyrin will ask before these actions again.",
      );
    } catch (error) {
      setAutonomyStatus(errorMessage(error, "Setting could not be saved."));
    } finally {
      setAutonomyBusy(false);
    }
  }

  async function askAgainForTool(toolName: string) {
    const api = window.teyrin?.toolApprovals?.askAgain;
    if (!api) return;
    setAutonomyBusy(true);
    setAutonomyStatus(null);
    try {
      setAllowedTools(await api(toolName));
      setAutonomyStatus(`Saved. Teyrin will ask before running ${toolName}.`);
    } catch (error) {
      setAutonomyStatus(
        errorMessage(error, "Tool setting could not be updated."),
      );
    } finally {
      setAutonomyBusy(false);
    }
  }

  async function resetAllApprovals() {
    const api = window.teyrin?.toolApprovals?.resetAll;
    if (!api) return;
    setAutonomyBusy(true);
    setAutonomyStatus(null);
    try {
      setAllowedTools(await api());
      setAutonomyStatus("Done. Teyrin will ask every time.");
    } catch (error) {
      setAutonomyStatus(errorMessage(error, "Reset failed."));
    } finally {
      setAutonomyBusy(false);
    }
  }

  async function dismissNotice() {
    const api = window.teyrin?.toolApprovals?.dismissMigrationNotice;
    if (!api) return;
    try {
      await api();
      setMigrationNotice(null);
    } catch {
      // Keep banner visible if persisting dismissal fails.
    }
  }

  async function toggleBypassPermissions(nextEnabled: boolean) {
    const api = window.teyrin?.toolApprovals?.bypassPermissions?.set;
    if (!api) return;
    setBypassBusy(true);
    setBypassStatus(null);
    try {
      const updated = await api(nextEnabled);
      const enabled = updated.enabled === true;
      setBypassPermissions(enabled);
      window.dispatchEvent(
        new CustomEvent("teyrin:bypass-permissions-changed", {
          detail: { enabled },
        }),
      );
      setBypassStatus(
        enabled
          ? "Teyrin now works without asking. Buying and deleting your own data still ask."
          : "Teyrin asks before anything that matters.",
      );
    } catch (error) {
      setBypassStatus(errorMessage(error, "That could not be changed."));
    } finally {
      setBypassBusy(false);
    }
  }

  async function toggleCliGuardrail(nextBlocked: boolean) {
    const api = window.teyrin?.toolApprovals?.subscriptionGuardrail?.set;
    if (!api) return;
    setCliGuardrailBusy(true);
    setCliGuardrailStatus(null);
    try {
      const updated = await api(nextBlocked);
      setBlockCliUnattended(updated.blockUnattended);
      setCliGuardrailStatus(
        updated.blockUnattended
          ? "Protected: unattended scheduled tasks will only use API keys or local Ollama models."
          : "Override enabled: scheduled tasks are allowed to invoke personal subscription CLI logins.",
      );
    } catch (error) {
      setCliGuardrailStatus(
        errorMessage(error, "Subscription guardrail could not be updated."),
      );
    } finally {
      setCliGuardrailBusy(false);
    }
  }

  async function applyAutonomousLimits() {
    if (!window.teyrin?.chatLimits) return;
    setLimitsStatus(null);
    try {
      const next = await window.teyrin.chatLimits.set({
        maxEstimatedCostUsdCents: 500,
        maxModelRounds: 80,
        maxToolCalls: 250,
        maxToolCallsPerRound: 16,
      });
      setLimits(next);
      setLimitsDraft({
        costDollars: (next.maxEstimatedCostUsdCents / 100).toFixed(2),
        maxModelRounds: String(next.maxModelRounds ?? 80),
        maxToolCalls: String(next.maxToolCalls),
        maxToolCallsPerRound: String(next.maxToolCallsPerRound),
      });
      setLimitsStatus("Autonomous Builder limits saved.");
    } catch (error) {
      setLimitsStatus(errorMessage(error, "Limits could not be saved."));
    }
  }

  async function saveMonthlyAlert(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const api = window.teyrin?.usage?.setMonthlyAlert;
    if (!api) return;
    setAlertStatus(null);
    const trimmed = alertThresholdDollars.trim();
    const cents = trimmed ? Math.round(Number.parseFloat(trimmed) * 100) : null;
    if (trimmed && (!Number.isFinite(cents) || (cents ?? 0) <= 0)) {
      setAlertStatus(
        "Enter an amount in dollars, or leave it empty for no warning.",
      );
      return;
    }
    try {
      const res = await api(cents);
      setAlertSavedCents(res.thresholdUsdCents);
      setAlertStatus(
        res.thresholdUsdCents !== null
          ? `Teyrin will warn you at ${formatUsd(res.thresholdUsdCents / 100)} a month.`
          : "The monthly warning is off.",
      );
    } catch (error) {
      setAlertStatus(
        errorMessage(error, "The monthly warning could not be changed."),
      );
    }
  }

  async function saveRollingCaps(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const api = window.teyrin?.usage?.setRollingCaps;
    if (!api) return;
    setRollingCapsStatus(null);
    const parseCapField = (raw: string, label: string): number | null => {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const parsed = Number.parseFloat(trimmed);
      const cents = Math.round(parsed * 100);
      if (
        !Number.isFinite(parsed) ||
        !Number.isSafeInteger(cents) ||
        cents < 0
      ) {
        throw new TypeError(
          `${label} must be 0 or a positive dollar amount (or left blank to disable).`,
        );
      }
      return cents;
    };
    try {
      const next = await api({
        dailyUsdCents: parseCapField(
          rollingCapsDraft.dailyDollars,
          "Daily cap",
        ),
        weeklyUsdCents: parseCapField(
          rollingCapsDraft.weeklyDollars,
          "Weekly cap",
        ),
        monthlyUsdCents: parseCapField(
          rollingCapsDraft.monthlyDollars,
          "Monthly cap",
        ),
      });
      setRollingCapsDraft({
        dailyDollars:
          next.dailyUsdCents !== null
            ? (next.dailyUsdCents / 100).toFixed(2)
            : "",
        weeklyDollars:
          next.weeklyUsdCents !== null
            ? (next.weeklyUsdCents / 100).toFixed(2)
            : "",
        monthlyDollars:
          next.monthlyUsdCents !== null
            ? (next.monthlyUsdCents / 100).toFixed(2)
            : "",
      });
      setRollingCapsStatus("Enforced Teyrin rolling spend caps saved.");
    } catch (error) {
      setRollingCapsStatus(
        errorMessage(error, "Rolling spend caps could not be saved."),
      );
    }
  }

  async function clearSessionRules() {
    const api = window.teyrin?.approvals?.clearSessionRules;
    if (!api) return;
    try {
      setSessionRules(await api());
      setRulesStatus("Session approval rules cleared.");
    } catch (error) {
      setRulesStatus(
        errorMessage(error, "Session rules could not be cleared."),
      );
    }
  }

  const monthSpendUsd =
    usage?.month?.costUsd ??
    (usage?.thirtyDays ?? usage?.week ?? []).reduce(
      (sum, d) => sum + d.costUsd,
      0,
    );
  const weekSpendUsd = (usage?.week ?? []).reduce(
    (sum, d) => sum + d.costUsd,
    0,
  );
  const todayUnpricedRequests = usage?.today.unpricedRequests ?? 0;
  const weekUnpricedRequests = (usage?.week ?? []).reduce(
    (sum, d) => sum + (d.unpricedRequests ?? 0),
    0,
  );
  const monthUnpricedRequests =
    usage?.month?.unpricedRequests ??
    (usage?.thirtyDays ?? usage?.week ?? []).reduce(
      (sum, d) => sum + (d.unpricedRequests ?? 0),
      0,
    );
  const alertThresholdUsd =
    alertSavedCents !== null ? alertSavedCents / 100 : null;
  const meterRatio =
    alertThresholdUsd && alertThresholdUsd > 0
      ? Math.min(100, Math.round((monthSpendUsd / alertThresholdUsd) * 100))
      : 0;

  return (
    <div className="settings-stack">
      <section
        aria-labelledby="bypass-permissions-heading"
        className="state-card"
      >
        <SettingRow
          detail="Commands, file changes, the browser and everyday tools run without asking each time. Buying things and deleting your mail, files or vault still ask."
          heading
          id="bypass-permissions-heading"
          title="Work without asking"
        >
          <Switch
            checked={bypassPermissions}
            disabled={
              bypassBusy ||
              !window.teyrin?.toolApprovals?.bypassPermissions?.set
            }
            label="Work without asking"
            onChange={(on) => void toggleBypassPermissions(on)}
          />
        </SettingRow>
        {bypassStatus && (
          <p className="memory-feedback" role="status">
            {bypassStatus}
          </p>
        )}
        {allowedTools.length > 0 && (
          <SettingRow
            detail="You chose Always allow for these. Take any of them back at any time."
            title="Always allowed"
          />
        )}
        {allowedTools.length > 0 && (
          <ul aria-label="Always allowed" className="setting-items">
            {allowedTools.map((tool) => (
              <li key={tool}>
                <span>{toolName(tool)}</span>
                <button
                  aria-label={`Ask again for ${toolName(tool)}`}
                  className="text-button"
                  onClick={() => void askAgainForTool(tool)}
                  type="button"
                >
                  Ask again
                </button>
              </li>
            ))}
          </ul>
        )}
        {sessionRules.length > 0 && (
          <>
            <SettingRow
              detail="These end when Teyrin closes."
              title="Allowed for now"
            >
              <button
                className="secondary-button"
                onClick={() => void clearSessionRules()}
                type="button"
              >
                Clear
              </button>
            </SettingRow>
            <ul aria-label="Allowed for now" className="setting-items">
              {sessionRules.map((rule) => (
                <li key={rule.id}>
                  <span>
                    {toolName(rule.toolName)}
                    {rule.pattern && <small> {rule.pattern}</small>}
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
        {rulesStatus && (
          <p className="memory-feedback" role="status">
            {rulesStatus}
          </p>
        )}
        <StandingPermissionsSettingsCard />
      </section>

      <BrowserProfileCard />
      <ComputerControlSettingsCard />
      <PrivateDetailsCard />

      <section aria-labelledby="monthly-alert-heading" className="state-card">
        <SettingRow
          detail="What your AI providers have charged through Teyrin, as closely as it can tell. Subscriptions you sign in to count as nothing."
          heading
          id="monthly-alert-heading"
          title="Spending"
        />
        {usage && (
          <dl className="spend-figures">
            {[
              ["Today", usage.today.costUsd, todayUnpricedRequests] as const,
              ["Last 7 days", weekSpendUsd, weekUnpricedRequests] as const,
              ["Last 30 days", monthSpendUsd, monthUnpricedRequests] as const,
            ].map(([label, cost, unpriced]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>
                  {formatUsd(cost)}
                  {unpriced > 0 ? "+" : ""}
                </dd>
                {unpriced > 0 && (
                  <small>plus {unpriced} with no price given</small>
                )}
              </div>
            ))}
          </dl>
        )}
        {alertThresholdUsd !== null && (
          <div>
            <div className="spend-meter">
              <div
                className={
                  meterRatio >= 100
                    ? "spend-meter__fill spend-meter__fill--over"
                    : meterRatio >= 80
                      ? "spend-meter__fill spend-meter__fill--warn"
                      : "spend-meter__fill"
                }
                style={{ width: `${meterRatio}%` }}
              />
            </div>
            <p className="route-copy">
              {formatUsd(monthSpendUsd)} of your {formatUsd(alertThresholdUsd)}{" "}
              monthly warning
            </p>
          </div>
        )}
        <form
          className="setting-row"
          onSubmit={(event) => void saveMonthlyAlert(event)}
        >
          <div className="setting-row__text">
            <h3>Warn me at</h3>
            <p>Tells you when a month reaches this much. Nothing stops.</p>
          </div>
          <div className="setting-row__control">
            <span className="money-field">
              $
              <input
                aria-label="Monthly warning in dollars"
                inputMode="decimal"
                min={0}
                onChange={(event) =>
                  setAlertThresholdDollars(event.target.value)
                }
                placeholder="Off"
                step={1}
                type="number"
                value={alertThresholdDollars}
              />
            </span>
            <button className="secondary-button" type="submit">
              Save
            </button>
          </div>
        </form>
        {alertStatus && (
          <p className="memory-feedback" role="status">
            {alertStatus}
          </p>
        )}
        <form
          className="setting-row setting-row--stack"
          onSubmit={(event) => void saveRollingCaps(event)}
        >
          <div className="setting-row__text">
            <h3>Stop at</h3>
            <p>
              Teyrin stops using paid models once it reaches a limit. Free
              models on this computer and your subscriptions carry on.
            </p>
          </div>
          <div className="setting-row__control">
            {(
              [
                ["dailyDollars", "A day"],
                ["weeklyDollars", "A week"],
                ["monthlyDollars", "A month"],
              ] as const
            ).map(([key, label]) => (
              <label className="money-field" key={key}>
                <span>{label}</span>$
                <input
                  aria-label={`${label}, in dollars`}
                  inputMode="decimal"
                  min={0}
                  onChange={(event) =>
                    setRollingCapsDraft({
                      ...rollingCapsDraft,
                      [key]: event.target.value,
                    })
                  }
                  placeholder="Off"
                  step={1}
                  type="number"
                  value={rollingCapsDraft[key]}
                />
              </label>
            ))}
            <button
              className="secondary-button"
              disabled={!window.teyrin?.usage?.setRollingCaps}
              type="submit"
            >
              Save limits
            </button>
          </div>
        </form>
        {rollingCapsStatus && (
          <p className="memory-feedback" role="status">
            {rollingCapsStatus}
          </p>
        )}
        {usage && usage.week.length > 0 && (
          <details className="more-options">
            <summary>Day by day</summary>
            <ul aria-label="Spending day by day" className="setting-items">
              {usage.week.map((day) => (
                <li key={day.day}>
                  <span>
                    {formatRegionalDate(
                      new Date(`${day.day}T12:00:00`),
                      undefined,
                      { day: "numeric", month: "short", weekday: "short" },
                    )}
                  </span>
                  <small>
                    {formatUsd(day.costUsd)}
                    {day.unpricedRequests > 0
                      ? `, plus ${day.unpricedRequests} with no price given`
                      : ""}
                  </small>
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>

      {/* Developer automation & GitHub permissions */}
      <details
        className="settings-advanced"
        open={Boolean(
          presetStatus.all_builder ||
          (migrationNotice && migrationNotice.removedTools.length > 0),
        )}
      >
        <summary>For developers: code and GitHub</summary>
        {/* Autonomous Builder Mode */}
        <section className="state-card" aria-labelledby="autonomy-heading">
          <h2 id="autonomy-heading">Autonomous Builder Mode</h2>
          {migrationNotice && migrationNotice.removedTools.length > 0 && (
            <div
              className="status-banner"
              role="status"
              style={{
                alignItems: "center",
                display: "flex",
                gap: "12px",
                justifyContent: "space-between",
              }}
            >
              <div>
                <strong>Updated approval defaults:</strong> For safety, Teyrin
                returned <code>{migrationNotice.removedTools.join(", ")}</code>{" "}
                to <em>Ask every time</em> so offline sandbox runs no longer
                grant network access, host deletions, git pushes, PR merges, or
                live deploys automatically.
              </div>
              <button
                className="text-button"
                onClick={() => void dismissNotice()}
                type="button"
              >
                Dismiss
              </button>
            </div>
          )}
          <p className="route-copy">
            Autonomous Builder covers two separate areas: local coding sandbox
            actions on {THIS_COMPUTER} and external GitHub actions that contact
            GitHub on your behalf. Every action is recorded in your audit trail,
            while high-risk actions (pushing code, merging pull requests,
            deleting host files, networked shell commands, and live deploys)
            always ask first.
          </p>

          <div className="autonomy-actions-bar">
            <button
              className={
                presetStatus.all_builder
                  ? "secondary-button danger-button"
                  : "primary-button"
              }
              disabled={
                autonomyBusy || !window.teyrin?.toolApprovals?.setPreset
              }
              onClick={() => {
                if (presetStatus.all_builder) {
                  setFullPresetPreviewOpen(false);
                  void changePreset("all_builder", false);
                } else {
                  setFullPresetPreviewOpen((prev) => !prev);
                }
              }}
              type="button"
            >
              {presetStatus.all_builder
                ? "Turn off Autonomous Builder"
                : fullPresetPreviewOpen
                  ? "Hide preset preview"
                  : "Enable Full Autonomous Builder"}
            </button>
            <button
              className="text-button"
              disabled={
                autonomyBusy ||
                allowedTools.length === 0 ||
                !window.teyrin?.toolApprovals?.resetAll
              }
              onClick={() => {
                setFullPresetPreviewOpen(false);
                void resetAllApprovals();
              }}
              type="button"
            >
              Reset all to ask every time
            </button>
          </div>

          {fullPresetPreviewOpen &&
            !presetStatus.all_builder &&
            (() => {
              const allowedSet = new Set(allowedTools);
              const pendingChanges = ALL_BUILDER_TOOL_META.filter(
                (tool) => !allowedSet.has(tool.id),
              );
              const pendingLocal = pendingChanges;
              return (
                <div
                  aria-label="Preview Full Autonomous Builder permission changes"
                  className="autonomy-preview"
                  role="region"
                >
                  <div className="autonomy-preview__head">
                    <h3>
                      Review approval changes before enabling Full Autonomous
                      Builder
                    </h3>
                    <p className="route-copy">
                      Confirming switches {pendingChanges.length}{" "}
                      {pendingChanges.length === 1 ? "tool" : "tools"} from{" "}
                      <strong>Ask every time</strong> to{" "}
                      <strong>Run without asking</strong>. All of them stay on
                      this computer.
                    </p>
                  </div>
                  <div className="autonomy-preview__columns">
                    <div className="autonomy-preview__col">
                      <strong>
                        Local sandbox &amp; git ({pendingLocal.length} changing)
                      </strong>
                      {pendingLocal.length === 0 ? (
                        <span className="route-copy">
                          All local preset tools are already enabled.
                        </span>
                      ) : (
                        <ul className="autonomy-preview__list">
                          {pendingLocal.map((tool) => (
                            <li key={tool.id}>
                              <code>{tool.id}</code> — {tool.description}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                    <div className="autonomy-preview__col">
                      <strong>External GitHub — still asks</strong>
                      <span className="route-copy">
                        Pull requests, issues, comments, workflow runs and
                        releases keep asking. Always allow on a card covers one
                        repository.
                      </span>
                    </div>
                  </div>
                  <div className="autonomy-actions-bar">
                    <button
                      className="primary-button"
                      disabled={
                        autonomyBusy || !window.teyrin?.toolApprovals?.setPreset
                      }
                      onClick={() => void changePreset("all_builder", true)}
                      type="button"
                    >
                      Confirm &amp; enable Full Autonomous Builder
                    </button>
                    <button
                      className="secondary-button"
                      disabled={autonomyBusy}
                      onClick={() => setFullPresetPreviewOpen(false)}
                      type="button"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              );
            })()}

          <div className="autonomy-groups">
            {/* Group 1: Local coding sandbox actions */}
            <div className="autonomy-group">
              <div className="autonomy-group__head">
                <div className="autonomy-group__title-row">
                  <h3>Local coding sandbox actions</h3>
                  <span className="pill">Stays on {THIS_COMPUTER}</span>
                </div>
                <p className="autonomy-group__policy">
                  Editing workspace files and running offline tests/builds stay
                  inside your coding sandbox. Turning on{" "}
                  <strong>Code &amp; Build Automation</strong> lets these local
                  workspace tools run without asking each time:
                </p>
              </div>
              <ul className="autonomy-group__tools">
                {LOCAL_SANDBOX_TOOLS.map((tool) => {
                  const isAllowed = allowedTools.includes(tool.id);
                  return (
                    <li className="autonomy-group__tool" key={tool.id}>
                      <div className="autonomy-group__tool-copy">
                        <span>{tool.description}</span>
                        <code>{tool.id}</code>
                      </div>
                      <div className="autonomy-group__tool-state">
                        <span
                          className={isAllowed ? "pill pill--success" : "pill"}
                        >
                          {isAllowed ? "Auto-allowed" : "Ask every time"}
                        </span>
                        {isAllowed && (
                          <button
                            className="text-button"
                            disabled={autonomyBusy}
                            onClick={() => void askAgainForTool(tool.id)}
                            type="button"
                          >
                            Ask again
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
              <div className="autonomy-group__foot">
                <strong>Code &amp; Build Automation</strong>
                <button
                  aria-pressed={presetStatus.code_build}
                  className="secondary-button"
                  disabled={
                    autonomyBusy || !window.teyrin?.toolApprovals?.setPreset
                  }
                  onClick={() =>
                    void changePreset("code_build", !presetStatus.code_build)
                  }
                  type="button"
                >
                  {presetStatus.code_build ? "On · turn off" : "Off · turn on"}
                </button>
              </div>
            </div>

            {/* Group 2: External GitHub actions */}
            <div className="autonomy-group autonomy-group--external">
              <div className="autonomy-group__head">
                <div className="autonomy-group__title-row">
                  <h3>External GitHub actions</h3>
                  <span className="pill pill--warning">
                    Leaves your machine
                  </span>
                </div>
                <p className="autonomy-group__policy">
                  Turning on <strong>Git &amp; GitHub Shipping</strong> runs
                  local git updates (<code>git.fetch</code>,{" "}
                  <code>git.pull</code>, <code>git.merge</code>) without asking.
                  The GitHub actions below always ask, unless you choose{" "}
                  <em>Always allow</em> on an approval card, which allows that
                  action on that one repository only.
                </p>
              </div>
              <ul className="autonomy-group__tools">
                {EXTERNAL_GITHUB_TOOLS.map((tool) => {
                  const repositoryKeys = allowedTools.filter(
                    (key) =>
                      key.startsWith(`${tool.id}:`) &&
                      !key.endsWith(":unscoped"),
                  );
                  return (
                    <li className="autonomy-group__tool" key={tool.id}>
                      <div className="autonomy-group__tool-copy">
                        <span>{tool.description}</span>
                        <code>{tool.id}</code>
                      </div>
                      <div className="autonomy-group__tool-state">
                        {repositoryKeys.length === 0 ? (
                          <span className="pill">Ask every time</span>
                        ) : (
                          repositoryKeys.map((key) => (
                            <span className="autonomy-group__repo" key={key}>
                              <span className="pill pill--warning">
                                Allowed on {key.slice(tool.id.length + 1)}
                              </span>
                              <button
                                aria-label={`Ask again for ${tool.id} on ${key.slice(tool.id.length + 1)}`}
                                className="text-button"
                                disabled={autonomyBusy}
                                onClick={() => void askAgainForTool(key)}
                                type="button"
                              >
                                Ask again
                              </button>
                            </span>
                          ))
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
              <div className="autonomy-group__foot">
                <strong>Git &amp; GitHub Shipping</strong>
                <button
                  aria-pressed={presetStatus.git_github}
                  className="secondary-button"
                  disabled={
                    autonomyBusy || !window.teyrin?.toolApprovals?.setPreset
                  }
                  onClick={() =>
                    void changePreset("git_github", !presetStatus.git_github)
                  }
                  type="button"
                >
                  {presetStatus.git_github ? "On · turn off" : "Off · turn on"}
                </button>
              </div>
            </div>
          </div>

          <p className="autonomy-always-asks">
            <strong>Always asks first (never auto-allowed by presets):</strong>{" "}
            Pushing code (<code>git.push</code>), merging pull requests (
            <code>github.merge_pull_request</code>), deleting host files (
            <code>code.delete</code>), networked shell commands (
            <code>code.network_run</code>, <code>code.network_process</code>),
            and live deploys (Cloudflare, Vercel, Netlify).
          </p>
          {autonomyStatus && (
            <p className="memory-feedback" role="status">
              {autonomyStatus}
            </p>
          )}
        </section>
      </details>

      {/* Advanced technical limits */}
      <details className="settings-advanced">
        <summary>For developers: technical limits</summary>
        {/* Subscription CLI guardrail */}
        <section className="state-card" aria-labelledby="cli-guardrail-heading">
          <SettingRow
            detail="Automations use API keys or models on this computer, never your Claude, ChatGPT or Gemini subscription."
            heading
            id="cli-guardrail-heading"
            title="Keep subscriptions out of automations"
          >
            <Switch
              checked={blockCliUnattended}
              disabled={
                cliGuardrailBusy ||
                !window.teyrin?.toolApprovals?.subscriptionGuardrail?.set
              }
              label="Keep subscriptions out of automations"
              onChange={(on) => void toggleCliGuardrail(on)}
            />
          </SettingRow>
          {cliGuardrailStatus && (
            <p className="memory-feedback" role="status">
              {cliGuardrailStatus}
            </p>
          )}
        </section>

        {/* Per-request safety limits */}
        <form
          className="state-card limits-form"
          onSubmit={(e) => void saveLimits(e)}
        >
          <div className="panel-card__head">
            <h2>Limits for one task</h2>
          </div>
          <div className="field-row">
            <label className="field">
              <span>Turns</span>
              <input
                max={limits?.ceilings.maxModelRounds ?? 150}
                min={1}
                onChange={(e) =>
                  setLimitsDraft({
                    ...limitsDraft,
                    maxModelRounds: e.target.value,
                  })
                }
                type="number"
                value={limitsDraft.maxModelRounds}
              />
            </label>
            <label className="field">
              <span>Steps in all</span>
              <input
                max={limits?.ceilings.maxToolCalls ?? 400}
                min={1}
                onChange={(e) =>
                  setLimitsDraft({
                    ...limitsDraft,
                    maxToolCalls: e.target.value,
                  })
                }
                type="number"
                value={limitsDraft.maxToolCalls}
              />
            </label>
            <label className="field">
              <span>Steps at once</span>
              <input
                max={limits?.ceilings.maxToolCallsPerRound ?? 24}
                min={1}
                onChange={(e) =>
                  setLimitsDraft({
                    ...limitsDraft,
                    maxToolCallsPerRound: e.target.value,
                  })
                }
                type="number"
                value={limitsDraft.maxToolCallsPerRound}
              />
            </label>
            <label className="field">
              <span>Cost in dollars</span>
              <input
                inputMode="decimal"
                max={(limits?.ceilings.maxEstimatedCostUsdCents ?? 2500) / 100}
                min={0.01}
                onChange={(e) =>
                  setLimitsDraft({
                    ...limitsDraft,
                    costDollars: e.target.value,
                  })
                }
                step={0.01}
                type="number"
                value={limitsDraft.costDollars}
              />
            </label>
          </div>
          <div>
            <button
              className="secondary-button"
              disabled={!limits}
              type="submit"
            >
              Save limits
            </button>{" "}
            <button
              className="secondary-button"
              disabled={!limits}
              onClick={() => void applyAutonomousLimits()}
              type="button"
            >
              Use the high limits (200 turns, 600 steps, $10)
            </button>
          </div>
          {limitsStatus && (
            <p className="memory-feedback" role="status">
              {limitsStatus}
            </p>
          )}
        </form>
      </details>
    </div>
  );
}

type BrowserPlace = "chrome" | "pane" | "window";

interface BrowserProfileBridge {
  readonly clearProfile?: () => Promise<void>;
  readonly getSettings?: () => Promise<{ readonly place: BrowserPlace }>;
  readonly setSettings?: (settings: {
    readonly place: BrowserPlace;
  }) => Promise<{ readonly place: BrowserPlace }>;
}

const BROWSER_PLACES: readonly {
  readonly detail: string;
  readonly label: string;
  readonly place: BrowserPlace;
}[] = [
  {
    detail: "Opens beside your chat. Nothing else to install.",
    label: "Inside Teyrin",
    place: "pane",
  },
  {
    detail: "Opens a Chrome window that belongs to Teyrin.",
    label: "A separate window",
    place: "window",
  },
  {
    detail:
      "Uses sites you are already signed in to, in Teyrin's own tabs. It asks before each new site.",
    label: "Your own Chrome",
    place: "chrome",
  },
];

function browserProfileBridge(): BrowserProfileBridge | undefined {
  const teyrin = (window as { readonly teyrin?: unknown }).teyrin as
    { readonly browserControl?: BrowserProfileBridge } | undefined;
  return teyrin?.browserControl;
}

/** Connecting Teyrin's extension in the owner's Chrome. */
function OwnChromeSetup() {
  const chrome = window.teyrin?.browserChrome;
  const [state, setState] = useState<BrowserChromeStateView | null>(null);
  const [copied, setCopied] = useState(false);
  const [folder, setFolder] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    void chrome
      ?.getState()
      .then((next) => {
        if (current) setState(next);
      })
      .catch(() => undefined);
    const stop = chrome?.onChanged(setState);
    return () => {
      current = false;
      stop?.();
    };
  }, [chrome]);

  if (!chrome || !state) return null;
  if (state.connected) {
    return (
      <div className="browser-place__setup">
        <p role="status">Connected to your Chrome.</p>
        <button
          className="secondary-button"
          onClick={() => void chrome.disconnect().catch(() => undefined)}
          type="button"
        >
          Disconnect
        </button>
      </div>
    );
  }
  return (
    <div className="browser-place__setup">
      {state.problem && <p role="alert">{state.problem}</p>}
      <ol>
        <li>
          In Chrome, open <code>chrome://extensions</code> and turn on Developer
          mode.
        </li>
        <li>
          Click <strong>Load unpacked</strong> and choose the{" "}
          <strong>Teyrin Chrome Extension</strong> folder.{" "}
          <button
            className="text-button"
            onClick={() =>
              void chrome
                .showExtension()
                .then((shown) => setFolder(shown?.folder ?? null))
                .catch(() => undefined)
            }
            type="button"
          >
            Show me the folder
          </button>
          {folder && <small> It is at {folder}</small>}
        </li>
        <li>
          Click Teyrin in Chrome&rsquo;s toolbar and paste the pairing code.{" "}
          <button
            className="text-button"
            onClick={() =>
              void chrome
                .copyCode()
                .then(() => setCopied(true))
                .catch(() => undefined)
            }
            type="button"
          >
            {copied ? "Copied" : "Copy the code"}
          </button>
        </li>
      </ol>
      <p className="muted">
        Edge and Brave can use the same extension: open{" "}
        <code>edge://extensions</code> or <code>brave://extensions</code>{" "}
        instead. For Safari and Firefox, Teyrin works on the screen itself: turn
        on Computer control below.
      </p>
    </div>
  );
}

/** Which browser web tasks use, what it keeps, and how to sign it out. */
function BrowserProfileCard() {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const clearProfile = browserProfileBridge()?.clearProfile;
  const [place, setPlace] = useState<BrowserPlace | null>(null);

  useEffect(() => {
    let current = true;
    void browserProfileBridge()
      ?.getSettings?.()
      .then((settings) => {
        if (current) setPlace(settings.place);
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, []);

  async function choose(next: BrowserPlace) {
    const before = place;
    setPlace(next);
    setStatus(null);
    try {
      const saved = await browserProfileBridge()?.setSettings?.({
        place: next,
      });
      if (saved) setPlace(saved.place);
    } catch {
      setPlace(before);
      setStatus("Could not save that choice. Try again.");
    }
  }

  async function clear() {
    if (!clearProfile) return;
    setBusy(true);
    setStatus(null);
    try {
      await clearProfile();
      setStatus("Teyrin's browser is signed out of every site.");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setStatus(
        /cancel/i.test(message)
          ? "Nothing was cleared."
          : `Could not clear: ${message}`,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="state-card" aria-labelledby="browser-profile-heading">
      <SettingRow
        detail="Which browser Teyrin uses for you. Sending, posting and submitting ask first; paying always does."
        heading
        id="browser-profile-heading"
        title="Browser"
      />
      {place && (
        <fieldset className="browser-place">
          <legend>Browser to use</legend>
          {BROWSER_PLACES.map((option) => (
            <label className="browser-place__option" key={option.place}>
              <input
                checked={place === option.place}
                name="browser-place"
                onChange={() => void choose(option.place)}
                type="radio"
              />
              <span>
                <strong>{option.label}</strong>
                <span className="muted">{option.detail}</span>
              </span>
            </label>
          ))}
          {place === "chrome" && <OwnChromeSetup />}
        </fieldset>
      )}
      {place !== "chrome" && (
        <SettingRow
          detail="Teyrin's browser remembers its own sign-ins, apart from your everyday one."
          title="Signed-in sites"
        >
          <button
            className="secondary-button"
            disabled={busy || !clearProfile}
            onClick={() => void clear()}
            type="button"
          >
            Sign out of all sites
          </button>
        </SettingRow>
      )}
      {status && (
        <p className="memory-feedback" role="status">
          {status}
        </p>
      )}
    </section>
  );
}
