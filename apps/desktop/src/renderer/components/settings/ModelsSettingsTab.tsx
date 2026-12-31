import { useEffect, useEffectEvent, useState } from "react";
import type { FormEvent } from "react";

import "../../styles/models-catalogue.css";

import { ProviderPicker } from "../../provider-picker";
import {
  errorMessage,
  FALLBACK_LOCAL_CLI_MODELS,
  formatFriendlyProviderLabel,
  isSignedOutCli,
} from "../../types/app";
import { Switch } from "../Switch";
import { ModelRoutingSettings, TIER_LABELS } from "./ModelRoutingSettings";
import { ModelScorecardCard } from "./ModelScorecardCard";
import { OpenRouterCatalogueCard } from "./OpenRouterCatalogueCard";
import { PlanUsageRow } from "./PlanUsageRow";
import { SettingRow } from "./SettingRow";
import {
  SECURE_STORAGE,
  THIS_COMPUTER,
  YOUR_COMPUTER,
} from "../../utils/platform-copy";

const DEFAULT_LOCAL_CLIS: readonly LocalCliDetectionView[] = [
  {
    command: "claude",
    displayName: "Claude (Subscription)",
    id: "claude-cli",
    installHint: "npm i -g @anthropic-ai/claude-code",
    installed: false,
    loginHint: "Run claude in a terminal to sign in with your Claude account.",
  },
  {
    command: "codex",
    displayName: "ChatGPT / Codex (Subscription)",
    id: "codex-cli",
    installHint: "npm i -g @openai/codex",
    installed: false,
    loginHint: "Run codex in a terminal to sign in with your ChatGPT account.",
  },
  {
    command: "agy",
    displayName: "Google Antigravity (Subscription)",
    id: "antigravity-cli",
    installHint: "irm https://antigravity.google/cli/install.ps1 | iex",
    installed: false,
    loginHint:
      "Run `agy` in a terminal to sign in with your Google AI Pro / Ultra account.",
  },
  {
    command: "gemini",
    displayName: "Google Gemini (Subscription)",
    id: "gemini-cli",
    installHint: "npm i -g @google/gemini-cli",
    installed: false,
    loginHint: "Run gemini in a terminal to sign in with Google.",
  },
];

type ModelsSubTabId = "models" | "routing" | "usage";

/** The choice that lets the owner type a model name. */
const OTHER_MODEL = "__other__";

const MODELS_SUBTABS: readonly {
  readonly id: ModelsSubTabId;
  readonly label: string;
}[] = [
  { id: "models", label: "Models" },
  { id: "routing", label: "Which model does what" },
  { id: "usage", label: "How they are doing" },
];

export interface ModelsSettingsTabProps {
  readonly localClis?: readonly LocalCliDetectionView[];
  readonly onLocalClisChanged?: (
    next: readonly LocalCliDetectionView[],
  ) => void;
  readonly providerState: FounderProviderStateView | null;
  readonly onProviderStateChanged: (next: FounderProviderStateView) => void;
}

export function ModelsSettingsTab({
  localClis,
  onLocalClisChanged,
  providerState,
  onProviderStateChanged,
}: ModelsSettingsTabProps) {
  const [activeSubTab, setActiveSubTab] = useState<ModelsSubTabId>("models");
  const [saving, setSaving] = useState(false);
  const [checkingClis, setCheckingClis] = useState(false);
  /** The owner was sent to another window to sign in or get an app. */
  const [connecting, setConnecting] = useState(false);
  const [detectedClis, setDetectedClis] = useState<
    readonly LocalCliDetectionView[]
  >(localClis && localClis.length > 0 ? localClis : DEFAULT_LOCAL_CLIS);
  const [status, setStatus] = useState<string | null>(null);
  const [endpoint, setEndpoint] = useState("");
  const [model, setModel] = useState("");
  const [customCliModels, setCustomCliModels] = useState<
    Readonly<Record<string, string>>
  >({});
  const [savingCliId, setSavingCliId] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState("0");
  const [localDiscovery, setLocalDiscovery] =
    useState<LocalModelsDiscoveryView | null>(null);
  const [scanningLocal, setScanningLocal] = useState(false);
  const [refreshingProviderId, setRefreshingProviderId] = useState<
    string | null
  >(null);
  const [togglingProviderId, setTogglingProviderId] = useState<string | null>(
    null,
  );
  const [freeModelsAvailable, setFreeModelsAvailable] = useState(false);
  const [enablingFreeModels, setEnablingFreeModels] = useState(false);

  useEffect(() => {
    let active = true;
    const sub = (
      window.teyrin as
        | {
            readonly subscription?: {
              readonly status?: () => Promise<{
                readonly available?: boolean;
                readonly freeModelsEnabled?: boolean;
                readonly state?: string;
              }>;
              readonly setFreeModels?: (enabled: boolean) => Promise<unknown>;
            };
          }
        | undefined
    )?.subscription;
    if (!sub?.status || !sub?.setFreeModels) return;
    void sub
      .status()
      .then((view) => {
        if (!active) return;
        setFreeModelsAvailable(
          Boolean(
            view.available && view.state === "none" && !view.freeModelsEnabled,
          ),
        );
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [refreshKey, providerState]);

  async function enableFreePlanModels() {
    const sub = (
      window.teyrin as
        | {
            readonly subscription?: {
              readonly setFreeModels?: (enabled: boolean) => Promise<unknown>;
            };
          }
        | undefined
    )?.subscription;
    if (!sub?.setFreeModels) return;
    setEnablingFreeModels(true);
    setStatus(null);
    try {
      await sub.setFreeModels(true);
      setFreeModelsAvailable(false);
      const next = await window.teyrin?.provider
        ?.getState()
        .catch(() => undefined);
      if (next) onProviderStateChanged(next);
      setRefreshKey(String(Date.now()));
      setStatus("Free starter models enabled. No key or card is needed.");
    } catch (error) {
      setStatus(
        errorMessage(error, "Could not enable free starter models right now."),
      );
    } finally {
      setEnablingFreeModels(false);
    }
  }

  useEffect(() => {
    if (localClis && localClis.length > 0) {
      setDetectedClis(localClis);
    }
  }, [localClis]);

  useEffect(() => {
    let active = true;
    const discover = window.teyrin?.models?.discoverLocalModels;
    if (!discover) return;
    void discover(false)
      .then((result) => {
        if (active && result) setLocalDiscovery(result);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  async function rescanLocalModels() {
    const discover = window.teyrin?.models?.discoverLocalModels;
    if (!discover) return;
    setScanningLocal(true);
    setStatus(null);
    try {
      const result = await discover(true);
      setLocalDiscovery(result);
      const nextProviderState = await window.teyrin?.provider
        ?.getState()
        .catch(() => undefined);
      if (nextProviderState) onProviderStateChanged(nextProviderState);
      setRefreshKey(String(Date.now()));
      const runningCount = result.models.filter((m) => m.running).length;
      const diskOnlyCount = result.models.filter((m) => !m.running).length;
      if (runningCount > 0) {
        setStatus(
          `Found ${runningCount} running local model${runningCount === 1 ? "" : "s"} ready to use${diskOnlyCount > 0 ? ` and ${diskOnlyCount} installed on disk` : ""}.`,
        );
      } else if (diskOnlyCount > 0) {
        setStatus(
          `Found ${diskOnlyCount} local model${diskOnlyCount === 1 ? "" : "s"} installed on disk. Start the local server to chat offline.`,
        );
      } else {
        setStatus(
          `Scanned ${THIS_COMPUTER}: no local model servers or on-disk models found.`,
        );
      }
    } catch (error) {
      setStatus(errorMessage(error, "Could not scan local models."));
    } finally {
      setScanningLocal(false);
    }
  }

  useEffect(() => {
    let active = true;
    const detect = window.teyrin?.models?.listLocalClis;
    if (!detect) return;
    void detect(false)
      .then((list) => {
        if (!active || list.length === 0) return;
        setDetectedClis(list);
        onLocalClisChanged?.(list);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [onLocalClisChanged]);

  // Coming back from signing in shows the result without a button to press.
  const checkAgain = useEffectEvent(() => void recheckLocalClis());
  useEffect(() => {
    if (!connecting) return undefined;
    window.addEventListener("focus", checkAgain);
    return () => window.removeEventListener("focus", checkAgain);
  }, [connecting]);

  async function connectCli(cli: LocalCliDetectionView) {
    setStatus(null);
    try {
      if (cli.installed) await window.teyrin?.onboarding?.signIn?.(cli.id);
      else if (cli.getUrl) await window.teyrin?.openExternal?.(cli.getUrl);
      setConnecting(true);
      setStatus("Finish in the window that opened, then come back here.");
    } catch (error) {
      setStatus(errorMessage(error, "That could not be opened."));
    }
  }

  async function recheckLocalClis() {
    const detect = window.teyrin?.models?.listLocalClis;
    if (!detect) return;
    setCheckingClis(true);
    setStatus(null);
    try {
      const list = await detect(true);
      if (list.length > 0) {
        setDetectedClis(list);
        onLocalClisChanged?.(list);
      }
      const nextProviderState = await window.teyrin?.provider
        ?.getState()
        .catch(() => undefined);
      if (nextProviderState) onProviderStateChanged(nextProviderState);
      setRefreshKey(String(Date.now()));
      const found = list.filter(
        (cli) => cli.installed && !isSignedOutCli(cli),
      ).length;
      setStatus(
        found > 0
          ? `${found} subscription${found === 1 ? "" : "s"} ready to use.`
          : "No subscription is signed in yet.",
      );
    } catch (error) {
      setStatus(
        errorMessage(error, "Your subscriptions could not be checked."),
      );
    } finally {
      setCheckingClis(false);
    }
  }

  async function saveLocalCliDefaultModel(
    providerId: LocalCliDetectionView["id"],
    nextModel: string | null,
    clearCustomInput = false,
  ) {
    const api = window.teyrin?.models?.setLocalCliDefaultModel;
    if (!api) return;
    setSavingCliId(providerId);
    setStatus(null);
    try {
      const list = await api({ model: nextModel, providerId });
      if (list.length > 0) {
        setDetectedClis(list);
        onLocalClisChanged?.(list);
      }
      if (clearCustomInput) {
        setCustomCliModels((prev) =>
          Object.fromEntries(
            Object.entries(prev).filter(([id]) => id !== providerId),
          ),
        );
      }
      const nextProviderState = await window.teyrin?.provider
        ?.getState()
        .catch(() => undefined);
      if (nextProviderState) onProviderStateChanged(nextProviderState);
      setRefreshKey(String(Date.now()));
      setStatus("Saved.");
    } catch (error) {
      setStatus(errorMessage(error, "Subscription model could not be saved."));
    } finally {
      setSavingCliId(null);
    }
  }

  async function configureProvider(providerId: string) {
    const api = window.teyrin?.provider;
    if (!api) return;
    setSaving(true);
    setStatus(null);
    try {
      const next = await api.configure({ providerId });
      onProviderStateChanged(next);
      setRefreshKey(String(Date.now()));
      setStatus(`Key saved in ${SECURE_STORAGE}.`);
    } catch (error) {
      const msg = errorMessage(
        error,
        "Provider setup was cancelled or failed.",
      );
      if (!/cancelled/iu.test(msg)) setStatus(msg);
    } finally {
      setSaving(false);
    }
  }

  async function configureGeneric(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const api = window.teyrin?.provider;
    if (!api || !endpoint.trim() || !model.trim()) return;
    setSaving(true);
    setStatus(null);
    try {
      const next = await api.configureGeneric({
        endpoint: endpoint.trim(),
        model: model.trim(),
      });
      onProviderStateChanged(next);
      setEndpoint("");
      setModel("");
      setRefreshKey(String(Date.now()));
      setStatus("Custom OpenAI-compatible endpoint configured.");
    } catch (error) {
      setStatus(errorMessage(error, "Custom endpoint could not be saved."));
    } finally {
      setSaving(false);
    }
  }

  async function configureResearch(
    kind: "brave" | "tavily" | "perplexity" | "firecrawl",
  ) {
    const api = window.teyrin?.provider;
    if (!api) return;
    setSaving(true);
    setStatus(null);
    try {
      if (kind === "brave") await api.configureResearchBrave();
      else if (kind === "tavily") await api.configureResearchTavily();
      else if (kind === "perplexity") await api.configureResearchPerplexity();
      else await api.configureResearchFirecrawl();
      const next = await api.getState();
      onProviderStateChanged(next);
      setStatus("Web search key saved securely.");
    } catch (error) {
      const msg = errorMessage(error, "Search key setup was cancelled.");
      if (!/cancelled/iu.test(msg)) setStatus(msg);
    } finally {
      setSaving(false);
    }
  }

  async function handleRefreshProvider(providerId?: string) {
    const api = window.teyrin?.models?.refreshProvider;
    if (!api) return;
    setRefreshingProviderId(providerId ?? "__all__");
    setStatus(null);
    try {
      const next = await api(providerId);
      onProviderStateChanged(next);
      setRefreshKey(String(Date.now()));
      setStatus(
        providerId
          ? `Refreshed available models for ${formatFriendlyProviderLabel(providerId)}.`
          : "Refreshed available models for all connected providers.",
      );
    } catch (error) {
      setStatus(errorMessage(error, "Could not refresh provider models."));
    } finally {
      setRefreshingProviderId(null);
    }
  }

  async function handleSelectProviderDefaultModel(
    providerId: string,
    nextModel: string,
  ) {
    const api = window.teyrin?.models?.setProviderDefaultModel;
    if (!api) return;
    setStatus(null);
    try {
      const next = await api({ model: nextModel, providerId });
      onProviderStateChanged(next);
      setRefreshKey(String(Date.now()));
      setStatus(
        `Saved default model ${nextModel} for ${formatFriendlyProviderLabel(providerId)}.`,
      );
    } catch (error) {
      setStatus(errorMessage(error, "Default model could not be saved."));
    }
  }

  const localModelsOff =
    providerState?.profiles.some(
      ({ disabled, id }) => id === "ollama" && disabled === true,
    ) ?? false;

  async function handleToggleProviderDisabled(
    providerId: string,
    nextDisabled: boolean,
  ) {
    const setDisabled = window.teyrin?.provider?.setDisabled;
    if (!setDisabled) return;
    setTogglingProviderId(providerId);
    setStatus(null);
    try {
      const nextProviderState = await setDisabled({
        providerId,
        disabled: nextDisabled,
      });
      onProviderStateChanged(nextProviderState);
      const refreshedClis = await window.teyrin?.models
        ?.listLocalClis?.()
        .catch(() => undefined);
      if (refreshedClis) {
        setDetectedClis(refreshedClis);
        onLocalClisChanged?.(refreshedClis);
      }
      setRefreshKey(String(Date.now()));
      const profile = nextProviderState.profiles.find(
        (entry) => entry.id === providerId,
      );
      const label = profile?.provider ?? providerId;
      setStatus(
        providerId === "ollama"
          ? `Models on ${THIS_COMPUTER} are ${nextDisabled ? "off" : "on"}.`
          : nextDisabled
            ? `${label} paused. Credentials remain connected, and Teyrin will skip it until re-enabled.`
            : `${label} re-enabled and available again.`,
      );
    } catch (error) {
      setStatus(
        errorMessage(error, "Provider availability could not be updated."),
      );
    } finally {
      setTogglingProviderId((current) =>
        current === providerId ? null : current,
      );
    }
  }

  async function handleOpenRouterSelectionSaved() {
    const nextProviderState = await window.teyrin?.provider
      ?.getState()
      .catch(() => undefined);
    if (nextProviderState) onProviderStateChanged(nextProviderState);
    setRefreshKey(String(Date.now()));
  }

  const ollama = providerState?.profiles.find((p) => p.id === "ollama");
  const planProfile = providerState?.profiles.find((p) => p.id === "teyrin");
  const openRouterConfigured = Boolean(
    providerState?.profiles.some(
      (profile) => profile.id === "openrouter" && profile.configured,
    ),
  );
  const nowMs = Date.now();
  const staleCloudProviders = (providerState?.profiles ?? []).filter(
    (profile) => {
      if (
        !profile.configured ||
        profile.local ||
        !profile.requiresCredential ||
        profile.id === "generic" ||
        profile.id === "openrouter"
      ) {
        return false;
      }
      if (!profile.modelsFetchedAt) return true;
      const fetchedMs = Date.parse(profile.modelsFetchedAt);
      return (
        !Number.isFinite(fetchedMs) || nowMs - fetchedMs >= 6 * 60 * 60 * 1_000
      );
    },
  );
  const detectedCliCount = detectedClis.filter(
    (cli) => cli.installed && !isSignedOutCli(cli),
  ).length;
  const runningServers = (localDiscovery?.servers ?? []).filter(
    (server) => server.running,
  );
  const runningLocalModels = runningServers.length
    ? runningServers.flatMap((server) =>
        server.models.length > 0
          ? server.models.map((entry) => ({
              detail: `${server.displayName}, ${(TIER_LABELS[entry.tier] ?? entry.tier).toLowerCase()}`,
              key: `${server.id}:${entry.id}`,
              label: entry.label,
            }))
          : [
              {
                detail: "Running, with no model loaded yet",
                key: server.id,
                label: server.displayName,
              },
            ],
      )
    : ollama?.configured
      ? (ollama.models.length > 0 ? ollama.models : [ollama.model]).map(
          (label) => ({ detail: "Ollama", key: label, label }),
        )
      : [];
  const idleLocalModels = (localDiscovery?.models ?? [])
    .filter((entry) => !entry.running)
    .map((entry) => ({
      detail:
        localDiscovery?.servers.find(({ id }) => id === entry.serverId)
          ?.startHint ?? `Open ${entry.serverDisplayName} to use it.`,
      key: `${entry.serverId}:${entry.id}`,
      label: entry.label,
    }));
  const needsModel = Boolean(
    providerState &&
    !providerState.profiles.some(
      (profile) =>
        profile.configured || (profile.local && profile.models.length > 0),
    ) &&
    !detectedCliCount,
  );

  return (
    <div className="settings-stack">
      <div
        aria-label="Models & Keys sections"
        className="models-subnav"
        role="group"
      >
        {MODELS_SUBTABS.map((sub) => (
          <button
            aria-pressed={activeSubTab === sub.id}
            className={
              activeSubTab === sub.id
                ? "models-subnav__btn models-subnav__btn--active"
                : "models-subnav__btn"
            }
            data-models-subtab={sub.id}
            key={sub.id}
            onClick={() => setActiveSubTab(sub.id)}
            type="button"
          >
            {sub.label}
          </button>
        ))}
      </div>

      {status && (
        <p className="memory-feedback" role="status">
          {status}
        </p>
      )}

      {activeSubTab === "models" && (
        <>
          {needsModel && (
            <section
              aria-labelledby="first-model-heading"
              className="state-card"
            >
              <SettingRow
                detail="Any one of these is enough: a subscription you already pay for, a key, or a free model on this computer."
                heading
                id="first-model-heading"
                title="Connect your first AI model"
              />
            </section>
          )}
          {planProfile ? (
            <section
              aria-labelledby="plan-models-heading"
              className="state-card"
            >
              <SettingRow
                detail={`${(planProfile.modelEntries ?? []).map(({ label }) => label).join(", ")}. No key is needed, and your messages aren't kept or used for training.`}
                heading
                id="plan-models-heading"
                title="Included with your plan"
              >
                <Switch
                  checked={!planProfile.disabled}
                  disabled={togglingProviderId === planProfile.id}
                  label="Use the included models"
                  onChange={(on) =>
                    void handleToggleProviderDisabled(planProfile.id, !on)
                  }
                />
              </SettingRow>
              <PlanUsageRow />
            </section>
          ) : (
            freeModelsAvailable && (
              <section
                aria-labelledby="free-models-heading"
                className="state-card"
              >
                <SettingRow
                  detail="Start immediately with zero-retention free models. No card or API key is needed."
                  heading
                  id="free-models-heading"
                  title="Try Teyrin's free models"
                >
                  <button
                    className="secondary-button"
                    disabled={enablingFreeModels}
                    onClick={() => void enableFreePlanModels()}
                    type="button"
                  >
                    {enablingFreeModels ? "Enabling…" : "Enable free models"}
                  </button>
                </SettingRow>
              </section>
            )
          )}
          <section aria-labelledby="local-clis-heading" className="state-card">
            <SettingRow
              detail={`Use a plan you already pay for. Teyrin works through the company's own app on ${YOUR_COMPUTER}, so it never sees your password.`}
              heading
              id="local-clis-heading"
              title="Your subscriptions"
            >
              <button
                className="text-button"
                disabled={checkingClis}
                onClick={() => void recheckLocalClis()}
                type="button"
              >
                {checkingClis ? "Checking…" : "Check again"}
              </button>
            </SettingRow>

            {detectedClis.some((cli) => cli.installed) && (
              <ul aria-label="Your subscriptions" className="setting-items">
                {detectedClis
                  .filter((cli) => cli.installed)
                  .map((cli) => {
                    const curated =
                      cli.models && cli.models.length > 0
                        ? cli.models
                        : (FALLBACK_LOCAL_CLI_MODELS[cli.id] ?? []);
                    const currentDefault =
                      cli.configuredDefaultModel ??
                      cli.defaultModel ??
                      curated.find((entry) => entry.isDefault)?.id ??
                      curated[0]?.id ??
                      "";
                    const customDraft = customCliModels[cli.id];
                    if (isSignedOutCli(cli)) {
                      return (
                        <li key={cli.id}>
                          <span>
                            {cli.displayName}
                            <small className="setting-items__help">
                              {cli.canSignIn
                                ? "Installed. It only needs you to sign in."
                                : cli.loginHint}
                            </small>
                          </span>
                          {cli.canSignIn && (
                            <button
                              aria-label={`Sign in to ${cli.displayName}`}
                              className="secondary-button"
                              onClick={() => void connectCli(cli)}
                              type="button"
                            >
                              Sign in
                            </button>
                          )}
                        </li>
                      );
                    }
                    const off =
                      cli.disabled ??
                      Boolean(
                        providerState?.disabledProviders?.includes(cli.id),
                      );
                    return (
                      <li data-off={off || undefined} key={cli.id}>
                        <span>
                          {cli.displayName}
                          {cli.version && <small> {cli.version}</small>}
                        </span>
                        {customDraft === undefined ? (
                          <select
                            aria-label={`${cli.displayName} model`}
                            disabled={savingCliId === cli.id}
                            onChange={(event) => {
                              if (event.target.value === OTHER_MODEL) {
                                setCustomCliModels((prev) => ({
                                  ...prev,
                                  [cli.id]: "",
                                }));
                                return;
                              }
                              void saveLocalCliDefaultModel(
                                cli.id,
                                event.target.value,
                              );
                            }}
                            value={currentDefault}
                          >
                            {curated.map((entry) => (
                              <option key={entry.id} value={entry.id}>
                                {entry.label}
                              </option>
                            ))}
                            {cli.configuredDefaultModel &&
                              !curated.some(
                                (entry) =>
                                  entry.id === cli.configuredDefaultModel,
                              ) && (
                                <option value={cli.configuredDefaultModel}>
                                  {cli.configuredDefaultModel}
                                </option>
                              )}
                            <option value={OTHER_MODEL}>Another model…</option>
                          </select>
                        ) : (
                          <form
                            className="inline-form"
                            onSubmit={(event) => {
                              event.preventDefault();
                              const slug = customDraft.trim();
                              if (!slug) return;
                              void saveLocalCliDefaultModel(cli.id, slug, true);
                            }}
                          >
                            <input
                              aria-label={`${cli.displayName} model name`}
                              autoFocus
                              disabled={savingCliId === cli.id}
                              onChange={(event) =>
                                setCustomCliModels((prev) => ({
                                  ...prev,
                                  [cli.id]: event.target.value,
                                }))
                              }
                              placeholder="Model name"
                              value={customDraft}
                            />
                            <button
                              className="secondary-button"
                              disabled={
                                savingCliId === cli.id || !customDraft.trim()
                              }
                              type="submit"
                            >
                              Save
                            </button>
                          </form>
                        )}
                        {window.teyrin?.provider?.setDisabled && (
                          <Switch
                            checked={!off}
                            disabled={togglingProviderId === cli.id}
                            label={`Use ${cli.displayName}`}
                            onChange={(on) =>
                              void handleToggleProviderDisabled(cli.id, !on)
                            }
                          />
                        )}
                      </li>
                    );
                  })}
              </ul>
            )}
            {detectedClis.some((cli) => !cli.installed) && (
              <details className="more-options" open={needsModel || undefined}>
                <summary>
                  {detectedCliCount > 0
                    ? "Add another subscription"
                    : "Add a subscription"}
                </summary>
                <ul aria-label="More subscriptions" className="setting-items">
                  {detectedClis
                    .filter((cli) => !cli.installed)
                    .map((cli) => (
                      <li key={cli.id}>
                        <span>
                          {cli.displayName}
                          <small className="setting-items__help">
                            {cli.getUrl ? (
                              "Get its free app, then sign in with your plan."
                            ) : (
                              <>
                                In a terminal, run{" "}
                                <code>{cli.installHint}</code>, then{" "}
                                {cli.loginHint.charAt(0).toLowerCase() +
                                  cli.loginHint.slice(1)}
                              </>
                            )}
                          </small>
                        </span>
                        {cli.getUrl && (
                          <button
                            aria-label={`Get ${cli.displayName}`}
                            className="secondary-button"
                            onClick={() => void connectCli(cli)}
                            type="button"
                          >
                            Get it
                          </button>
                        )}
                      </li>
                    ))}
                </ul>
              </details>
            )}
          </section>

          {providerState && (
            <ProviderPicker
              detectedLocalCliCount={detectedCliCount}
              onConfigure={(providerId) => void configureProvider(providerId)}
              onRefreshProvider={(providerId) =>
                void handleRefreshProvider(providerId)
              }
              onSelectDefaultModel={(providerId, nextModel) =>
                void handleSelectProviderDefaultModel(providerId, nextModel)
              }
              onToggleDisabled={(providerId, nextDisabled) =>
                void handleToggleProviderDisabled(providerId, nextDisabled)
              }
              profiles={providerState.profiles}
              refreshingProviderId={refreshingProviderId}
              saving={saving}
              togglingProviderId={togglingProviderId}
            />
          )}

          {staleCloudProviders.length > 0 && (
            <p className="route-copy setting-note" role="status">
              New models may be out for{" "}
              {staleCloudProviders
                .map((profile) => profile.provider)
                .join(", ")}
              .{" "}
              <button
                className="text-button"
                disabled={Boolean(refreshingProviderId) || saving}
                onClick={() => void handleRefreshProvider()}
                type="button"
              >
                {refreshingProviderId ? "Checking…" : "Check now"}
              </button>
            </p>
          )}

          {openRouterConfigured && (
            <OpenRouterCatalogueCard
              onSelectionSaved={handleOpenRouterSelectionSaved}
              refreshKey={refreshKey}
            />
          )}

          <section
            aria-labelledby="local-models-heading"
            className="state-card"
          >
            <SettingRow
              detail="Free, private, and work without the internet. Teyrin finds models from Ollama, LM Studio, llama.cpp and Jan by itself."
              heading
              id="local-models-heading"
              title={`On ${THIS_COMPUTER}`}
            >
              <button
                className="text-button"
                disabled={scanningLocal}
                onClick={() => void rescanLocalModels()}
                type="button"
              >
                {scanningLocal ? "Looking…" : "Look again"}
              </button>
            </SettingRow>
            {runningLocalModels.length > 0 &&
              window.teyrin?.provider?.setDisabled && (
                <SettingRow
                  detail={
                    localModelsOff
                      ? "Off. Teyrin leaves them out of every chat."
                      : "Show them in the model list, and let Auto pick one."
                  }
                  title="Use these models"
                >
                  <Switch
                    checked={!localModelsOff}
                    disabled={togglingProviderId === "ollama"}
                    label={`Use models on ${THIS_COMPUTER}`}
                    onChange={(on) =>
                      void handleToggleProviderDisabled("ollama", !on)
                    }
                  />
                </SettingRow>
              )}
            {runningLocalModels.length + idleLocalModels.length > 0 ? (
              <ul
                aria-label={`Models on ${THIS_COMPUTER}`}
                className="setting-items"
              >
                {runningLocalModels.map((entry) => (
                  <li key={entry.key}>
                    <span>
                      {entry.label} <small>{entry.detail}</small>
                    </span>
                    {!localModelsOff && (
                      <span className="tag tag--accent">Ready</span>
                    )}
                  </li>
                ))}
                {idleLocalModels.map((entry) => (
                  <li key={entry.key}>
                    <span>
                      {entry.label}
                      <small className="setting-items__help">
                        {entry.detail}
                      </small>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="route-copy">
                None found. Install{" "}
                <button
                  className="text-button"
                  onClick={() =>
                    void window.teyrin?.openExternal?.("https://ollama.com")
                  }
                  type="button"
                >
                  Ollama
                </button>{" "}
                to run a model here.
              </p>
            )}
          </section>

          <details className="settings-advanced">
            <summary>More keys and your own model server</summary>
            <section
              aria-labelledby="research-keys-heading"
              className="state-card"
            >
              <SettingRow
                detail="Teyrin can already search the web. A key from one of these lets it dig deeper."
                heading
                id="research-keys-heading"
                title="Web search"
              />
              <ul aria-label="Web search keys" className="setting-items">
                {(
                  [
                    ["brave", "Brave Search"],
                    ["tavily", "Tavily"],
                    ["perplexity", "Perplexity"],
                    ["firecrawl", "Firecrawl"],
                  ] as const
                ).map(([id, label]) => (
                  <li key={id}>
                    <span>{label}</span>
                    <button
                      aria-label={`Enter ${label} key`}
                      className="secondary-button"
                      disabled={saving}
                      onClick={() => void configureResearch(id)}
                      type="button"
                    >
                      Enter key
                    </button>
                  </li>
                ))}
              </ul>
            </section>
            <section
              className="state-card"
              aria-labelledby="custom-endpoint-heading"
            >
              <h2 id="custom-endpoint-heading">Your own model server</h2>
              <form
                className="field-row"
                onSubmit={(e) => void configureGeneric(e)}
              >
                <label className="field">
                  <span>Address</span>
                  <input
                    onChange={(event) => setEndpoint(event.target.value)}
                    placeholder="https://api.example.com/v1/chat/completions"
                    type="url"
                    value={endpoint}
                  />
                </label>
                <label className="field">
                  <span>Model name</span>
                  <input
                    onChange={(event) => setModel(event.target.value)}
                    placeholder="model-id"
                    value={model}
                  />
                </label>
                <button
                  className="secondary-button"
                  disabled={saving || !endpoint.trim() || !model.trim()}
                  type="submit"
                >
                  Save
                </button>
              </form>
            </section>
          </details>
        </>
      )}

      {activeSubTab === "routing" && (
        <ModelRoutingSettings refreshKey={refreshKey} />
      )}

      {activeSubTab === "usage" && (
        <ModelScorecardCard refreshKey={refreshKey} />
      )}
    </div>
  );
}
