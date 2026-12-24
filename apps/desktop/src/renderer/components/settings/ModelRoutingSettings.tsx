import { useEffect, useState } from "react";

import { ConfidentialCloudAccessSettings } from "../../model-settings";
import { errorMessage, formatFriendlyProviderLabel } from "../../types/app";
import { Switch } from "../Switch";
import {
  ModelsRoutingV2Section,
  type RoutingConfigV2View,
} from "./ModelsRoutingV2Section";
import { SettingRow } from "./SettingRow";

type OrchestrateRoleKey =
  | "architect"
  | "background"
  | "cloudEscalation"
  | "localWorker"
  | "reviewer"
  | "research"
  | "repair"
  | "specialist";

interface RoleMeta {
  readonly description: string;
  readonly key: OrchestrateRoleKey;
  readonly label: string;
}

const PRIMARY_WORKFORCE_ROLES: readonly RoleMeta[] = [
  {
    description: "Does most of the work: writing, coding and fixing.",
    key: "localWorker",
    label: "Main model",
  },
  {
    description: "Look-ups, summaries and other small things.",
    key: "background",
    label: "Quick jobs",
  },
  {
    description: "Steps in when the main model is busy or over its limit.",
    key: "cloudEscalation",
    label: "Backup",
  },
];

const ADVANCED_WORKFORCE_ROLES: readonly RoleMeta[] = [
  {
    description: "Works out the steps before the work starts.",
    key: "architect",
    label: "Planner",
  },
  {
    description: "Looks over the finished work with fresh eyes.",
    key: "reviewer",
    label: "Checker",
  },
  {
    description: "Takes over when a problem will not go away.",
    key: "repair",
    label: "Fixer",
  },
  {
    description: "Finds things out without changing any files.",
    key: "research",
    label: "Researcher",
  },
  {
    description: "Handles parts that need particular knowledge.",
    key: "specialist",
    label: "Specialist",
  },
];

const ALL_ORCHESTRATE_ROLE_KEYS: readonly OrchestrateRoleKey[] = [
  ...PRIMARY_WORKFORCE_ROLES.map((r) => r.key),
  ...ADVANCED_WORKFORCE_ROLES.map((r) => r.key),
];

interface PresetOption {
  readonly description: string;
  readonly id: RoutingPresetView;
  readonly label: string;
}

const PRIMARY_PRESET_OPTIONS: readonly PresetOption[] = [
  {
    description: "Quick models for small things, stronger ones for real work.",
    id: "balanced",
    label: "Balanced",
  },
  {
    description: "The strongest models you have, whatever they cost.",
    id: "maximum_quality",
    label: "Best quality",
  },
  {
    description: "The cheapest model that can do the job properly.",
    id: "cheapest_verified",
    label: "Lowest cost",
  },
  {
    description: "Plans you already pay for, before anything charged per use.",
    id: "subscription_first",
    label: "My subscriptions first",
  },
  {
    description: "Uses only models that run on this computer.",
    id: "local_only",
    label: "Only on this computer",
  },
];

const ADVANCED_PRESET_OPTIONS: readonly PresetOption[] = [
  {
    description: "The quickest model that can do the job.",
    id: "speed",
    label: "Fastest",
  },
  {
    description: "Whichever has given you the best results for the money.",
    id: "autonomous_value",
    label: "Learn from my results",
  },
  {
    description: "Only the models you pick for each kind of work below.",
    id: "custom",
    label: "My own choices",
  },
];

const NON_METERED_ORCHESTRATION_PROVIDERS = new Set([
  "ollama",
  "mlx",
  "teyrin",
  "claude-cli",
  "codex-cli",
  "gemini-cli",
  "antigravity-cli",
  "opencode-cli",
]);

function formatCooldown(remainingMs: number): string {
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
}

function presetForMode(
  mode: AutoRoutingModeView | undefined,
): RoutingPresetView {
  return mode === "best_quality"
    ? "maximum_quality"
    : mode === "lowest_cost"
      ? "cheapest_verified"
      : "balanced";
}

const routeModelKey = (entry: {
  readonly model: string;
  readonly providerId: string;
}) => `${entry.providerId}|${entry.model}`;

/** Which model does what: the simple choice first, the detail folded away. */
export function ModelRoutingSettings({
  refreshKey,
}: {
  readonly refreshKey?: string;
}) {
  const [state, setState] = useState<RouteTableStateView | null>(null);
  const [orchState, setOrchState] =
    useState<OrchestrationRoutesStateView | null>(null);
  const [workforcePolicy, setWorkforcePolicy] =
    useState<WorkforcePolicyView | null>(null);
  const [budgetDraft, setBudgetDraft] = useState("1.00");
  const [savingMode, setSavingMode] = useState(false);
  const [savingOrch, setSavingOrch] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [modeStatus, setModeStatus] = useState<string | null>(null);
  const [workforceStatus, setWorkforceStatus] = useState<string | null>(null);
  const [advancedRolesFeedback, setAdvancedRolesFeedback] = useState<
    string | null
  >(null);
  const [overrideStatus, setOverrideStatus] = useState<string | null>(null);
  const [routingConfigV2, setRoutingConfigV2] =
    useState<RoutingConfigV2View | null>(null);
  const [qualificationRecords, setQualificationRecords] = useState<
    readonly Record<string, unknown>[]
  >([]);
  const [showAllQualifications, setShowAllQualifications] = useState(false);
  const [savingRoutingV2, setSavingRoutingV2] = useState(false);

  useEffect(() => {
    let active = true;
    void window.teyrin?.routes
      ?.get()
      .then((next) => {
        if (active) setState(next);
      })
      .catch(() => {
        if (active) setModeStatus("Your model choices could not be loaded.");
      });
    const getOrchRoutes = window.teyrin?.orchestrate?.getRoutes;
    if (getOrchRoutes) {
      void getOrchRoutes()
        .then((next) => {
          if (active) setOrchState(next);
        })
        .catch(() => undefined);
    }
    const getPolicy = window.teyrin?.models?.getWorkforcePolicy;
    if (getPolicy) {
      void getPolicy()
        .then((policy) => {
          if (!active || !policy) return;
          setWorkforcePolicy(policy);
          setBudgetDraft(policy.maxTaskBudgetUsd.toFixed(2));
        })
        .catch(() => undefined);
    }
    const getRoutingCfg = window.teyrin?.models?.routingConfig?.get;
    if (getRoutingCfg) {
      void getRoutingCfg()
        .then((cfg) => {
          if (active && cfg) setRoutingConfigV2(cfg);
        })
        .catch(() => undefined);
    }
    const listQualifications = window.teyrin?.models?.qualification?.list;
    if (listQualifications) {
      void listQualifications()
        .then((records) => {
          if (active && Array.isArray(records)) {
            setQualificationRecords(records);
          }
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
    };
  }, [refreshKey]);

  async function saveWorkforcePolicy(
    patch: Partial<Omit<WorkforcePolicyView, "version">>,
  ) {
    const setter = window.teyrin?.models?.setWorkforcePolicy;
    if (!setter) return;
    setSavingPolicy(true);
    setWorkforceStatus(null);
    try {
      const updated = await setter(patch);
      setWorkforcePolicy(updated);
      setBudgetDraft(updated.maxTaskBudgetUsd.toFixed(2));
      setWorkforceStatus("Saved.");
    } catch (error) {
      setWorkforceStatus(errorMessage(error, "That could not be saved."));
    } finally {
      setSavingPolicy(false);
    }
  }

  async function persistOrchRoleUpdate(
    roleKey: OrchestrateRoleKey,
    nextChoice: OrchestrationRouteChoiceView | null,
    targetFeedback: "advanced" | "primary",
  ) {
    const api = window.teyrin?.orchestrate?.setRoutes;
    if (!api || !orchState) return;
    const payload: Partial<
      Record<OrchestrateRoleKey, OrchestrationRouteChoiceView | null>
    > = {};
    for (const key of ALL_ORCHESTRATE_ROLE_KEYS) {
      if (key === roleKey) {
        payload[key] = nextChoice;
      } else if (orchState.routes[key]) {
        payload[key] = orchState.routes[key];
      }
    }
    setSavingOrch(true);
    if (targetFeedback === "primary") setWorkforceStatus(null);
    else setAdvancedRolesFeedback(null);
    try {
      const next = await api(payload);
      setOrchState(next);
      const msg = "Saved.";
      if (targetFeedback === "primary") setWorkforceStatus(msg);
      else setAdvancedRolesFeedback(msg);
    } catch (error) {
      const msg = errorMessage(error, "That model could not be saved.");
      if (targetFeedback === "primary") setWorkforceStatus(msg);
      else setAdvancedRolesFeedback(msg);
    } finally {
      setSavingOrch(false);
    }
  }

  async function chooseOrchRole(
    roleKey: OrchestrateRoleKey,
    value: string,
    targetFeedback: "advanced" | "primary",
  ) {
    if (!orchState) return;
    const picked = value
      ? orchState.models.find((entry) => routeModelKey(entry) === value)
      : undefined;
    const existing = orchState.routes[roleKey];
    const nextChoice: OrchestrationRouteChoiceView | null = picked
      ? {
          ...(existing?.engineId ? { engineId: existing.engineId } : {}),
          ...(existing?.locked ? { locked: true } : {}),
          model: picked.model,
          providerId: picked.providerId,
          ...(existing?.reasoningEffort
            ? { reasoningEffort: existing.reasoningEffort }
            : {}),
        }
      : null;
    await persistOrchRoleUpdate(roleKey, nextChoice, targetFeedback);
  }

  async function toggleOrchRoleLock(
    roleKey: OrchestrateRoleKey,
    locked: boolean,
  ) {
    if (!orchState) return;
    const existing = orchState.routes[roleKey];
    if (!existing) return;
    const nextChoice: OrchestrationRouteChoiceView = {
      ...existing,
      locked,
    };
    await persistOrchRoleUpdate(roleKey, nextChoice, "primary");
  }

  async function chooseOrchRoleOption(
    roleKey: OrchestrateRoleKey,
    patch: {
      readonly engineId?: ExecutionEngineIdView | "";
      readonly reasoningEffort?: ReasoningEffortView | "";
    },
  ) {
    if (!orchState) return;
    const existing = orchState.routes[roleKey];
    if (!existing) return;
    const nextEngineId =
      patch.engineId !== undefined
        ? patch.engineId || undefined
        : existing.engineId;
    const nextReasoningEffort =
      patch.reasoningEffort !== undefined
        ? patch.reasoningEffort || undefined
        : existing.reasoningEffort;
    const engineProvider = engineProviderFor(nextEngineId);
    let model = existing.model;
    let providerId = existing.providerId;
    if (engineProvider && providerId !== engineProvider) {
      const replacement = orchState.models.find(
        (entry) => entry.providerId === engineProvider,
      );
      if (!replacement) {
        setAdvancedRolesFeedback(
          `${engineLabelFor(nextEngineId!)} is not connected yet. Connect it under Models first, or let Teyrin run it.`,
        );
        return;
      }
      model = replacement.model;
      providerId = replacement.providerId;
    }
    const nextChoice: OrchestrationRouteChoiceView = {
      ...(nextEngineId ? { engineId: nextEngineId } : {}),
      ...(existing.locked ? { locked: true } : {}),
      model,
      providerId,
      ...(nextReasoningEffort ? { reasoningEffort: nextReasoningEffort } : {}),
    };
    await persistOrchRoleUpdate(roleKey, nextChoice, "advanced");
  }

  async function chooseConcurrency(value: "auto" | number) {
    const save = window.teyrin?.orchestrate?.setConcurrency;
    if (!save) return;
    setSavingOrch(true);
    setWorkforceStatus(null);
    try {
      setOrchState(await save(value));
      setWorkforceStatus("Saved.");
    } catch (error) {
      setWorkforceStatus(
        errorMessage(error, "The number of helpers could not be saved."),
      );
    } finally {
      setSavingOrch(false);
    }
  }

  async function chooseUnknownPrice(enabled: boolean) {
    const api = window.teyrin?.orchestrate?.setUnknownPriceModels;
    if (!api || !orchState) return;
    setSavingOrch(true);
    setAdvancedRolesFeedback(null);
    try {
      const next = await api(enabled);
      setOrchState(next);
      setAdvancedRolesFeedback(
        enabled
          ? "Saved. Models with no listed price can be used."
          : "Saved. Models with no listed price are skipped.",
      );
    } catch (error) {
      setAdvancedRolesFeedback(errorMessage(error, "That could not be saved."));
    } finally {
      setSavingOrch(false);
    }
  }

  async function toggleUnknownPriceProvider(
    providerId: string,
    enabled: boolean,
  ) {
    const api = window.teyrin?.orchestrate?.setUnknownPriceProviders;
    if (!api || !orchState) return;
    setSavingOrch(true);
    setAdvancedRolesFeedback(null);
    const nextProviders = new Set(orchState.allowUnknownPricedProviders ?? []);
    if (enabled) nextProviders.add(providerId);
    else nextProviders.delete(providerId);
    try {
      const next = await api([...nextProviders].sort());
      setOrchState(next);
      setAdvancedRolesFeedback(
        enabled
          ? `Saved. ${formatFriendlyProviderLabel(providerId)} models can be used without a listed price.`
          : `Saved. ${formatFriendlyProviderLabel(providerId)} models with no listed price are skipped.`,
      );
    } catch (error) {
      setAdvancedRolesFeedback(errorMessage(error, "That could not be saved."));
    } finally {
      setSavingOrch(false);
    }
  }

  if (!state) {
    if (!modeStatus && window.teyrin?.routes) {
      return (
        <p className="route-copy" role="status">
          Loading…
        </p>
      );
    }
    return (
      <>
        {modeStatus && <p className="route-copy">{modeStatus}</p>}
        <ConfidentialCloudAccessSettings refreshKey={refreshKey} />
      </>
    );
  }

  const currentPreset: RoutingPresetView =
    state.routingPreset ?? presetForMode(state.autoRoutingMode);
  const pinnedCount = Object.keys(state.table).length;
  const allowedUnknownPriceProviders =
    orchState?.allowUnknownPricedProviders ?? [];
  const meteredUnknownPriceProviders = orchState
    ? [
        ...new Set([
          ...orchState.models
            .map((entry) => entry.providerId)
            .filter((id) => !NON_METERED_ORCHESTRATION_PROVIDERS.has(id)),
          ...allowedUnknownPriceProviders,
        ]),
      ].sort()
    : [];
  const configuredRoleEntries = orchState
    ? ALL_ORCHESTRATE_ROLE_KEYS.map((key) => {
        const meta =
          PRIMARY_WORKFORCE_ROLES.find((r) => r.key === key) ??
          ADVANCED_WORKFORCE_ROLES.find((r) => r.key === key);
        const choice = orchState.routes[key];
        return meta && choice ? { meta, choice } : null;
      }).filter(
        (
          item,
        ): item is {
          readonly meta: RoleMeta;
          readonly choice: OrchestrationRouteChoiceView;
        } => item !== null,
      )
    : [];

  async function choosePreset(preset: RoutingPresetView) {
    if (preset === currentPreset) return;
    setSavingMode(true);
    setModeStatus(null);
    try {
      const setPreset = window.teyrin?.models?.setRoutingPreset;
      if (setPreset) {
        setState(await setPreset(preset));
      } else {
        // Older preload: map back to the three legacy modes.
        const setMode = window.teyrin?.models?.setAutoRoutingMode;
        if (!setMode) return;
        setState(
          await setMode(
            preset === "maximum_quality"
              ? "best_quality"
              : preset === "cheapest_verified"
                ? "lowest_cost"
                : "balanced",
          ),
        );
      }
      setModeStatus("Saved.");
    } catch {
      setModeStatus("That could not be saved.");
    } finally {
      setSavingMode(false);
    }
  }

  async function chooseOverride(kind: string, value: string) {
    if (!state || !window.teyrin) return;
    const table: Record<
      string,
      { locked?: boolean; model: string; providerId: string }
    > = { ...state.table };
    if (value) {
      const model = state.models.find(
        (entry) => routeModelKey(entry) === value,
      );
      if (model) {
        table[kind] = {
          model: model.model,
          providerId: model.providerId,
          ...(table[kind]?.locked === true ? { locked: true } : {}),
        };
      }
    } else {
      delete table[kind];
    }
    try {
      setState(await window.teyrin.routes.set(table));
      setOverrideStatus("Saved.");
    } catch {
      setOverrideStatus("That model could not be chosen.");
    }
  }

  async function toggleLock(kind: string, locked: boolean) {
    if (!state || !window.teyrin?.routes?.set) return;
    const current = state.table[kind];
    if (!current) return;
    const table = {
      ...state.table,
      [kind]: { ...current, locked },
    };
    try {
      setState(await window.teyrin.routes.set(table));
      setOverrideStatus(
        locked
          ? "Saved. Only this model is used, even if it fails."
          : "Saved. Another model can step in if this one fails.",
      );
    } catch {
      setOverrideStatus("That could not be saved.");
    }
  }

  const helpersAvailable = Boolean(
    orchState && window.teyrin?.orchestrate?.setConcurrency,
  );
  const policyAvailable = Boolean(
    workforcePolicy || window.teyrin?.models?.setWorkforcePolicy,
  );
  const budgetOn = workforcePolicy?.taskBudgetEnabled === true;

  const presetRadio = (option: PresetOption) => (
    <label className="option-list__item" key={option.id}>
      <input
        checked={currentPreset === option.id}
        disabled={savingMode}
        name="routing-preset"
        onChange={() => void choosePreset(option.id)}
        type="radio"
      />
      <span>
        <strong>{option.label}</strong>
        <small>{option.description}</small>
      </span>
    </label>
  );

  const roleRow = (role: RoleMeta, feedback: "advanced" | "primary") => {
    if (!orchState) return null;
    const route = orchState.routes[role.key];
    const value = route ? routeModelKey(route) : "";
    const engineProvider = engineProviderFor(route?.engineId);
    const models = engineProvider
      ? orchState.models.filter((entry) => entry.providerId === engineProvider)
      : orchState.models;
    const listed =
      !value || models.some((entry) => routeModelKey(entry) === value);
    return (
      <SettingRow detail={role.description} key={role.key} title={role.label}>
        {route && feedback === "primary" && (
          <label className="only-this">
            <input
              aria-label={`Only ever use this for ${role.label}`}
              checked={route.locked === true}
              disabled={savingOrch}
              onChange={(event) =>
                void toggleOrchRoleLock(role.key, event.target.checked)
              }
              type="checkbox"
            />
            Only this one
          </label>
        )}
        <select
          aria-label={role.label}
          disabled={savingOrch}
          onChange={(event) =>
            void chooseOrchRole(role.key, event.target.value, feedback)
          }
          value={value}
        >
          <option value="">Teyrin picks</option>
          {!listed && route && (
            <option value={value}>
              {route.model} ({formatFriendlyProviderLabel(route.providerId)})
            </option>
          )}
          {models.map((entry) => (
            <option key={routeModelKey(entry)} value={routeModelKey(entry)}>
              {entry.label ?? entry.model} (
              {formatFriendlyProviderLabel(entry.providerId)}) ·{" "}
              {TIER_LABELS[entry.tier] ?? entry.tier}
            </option>
          ))}
        </select>
      </SettingRow>
    );
  };

  return (
    <>
      <section
        aria-labelledby="routes-heading"
        className="state-card"
        data-testid="routing-presets"
      >
        <SettingRow
          detail="You can still pick a model yourself in any chat."
          heading
          id="routes-heading"
          title="How Teyrin picks a model"
        />
        <fieldset className="option-list">
          <legend className="sr-only">How Teyrin picks a model</legend>
          {PRIMARY_PRESET_OPTIONS.map(presetRadio)}
        </fieldset>
        <details
          className="more-options"
          open={ADVANCED_PRESET_OPTIONS.some(
            (option) => option.id === currentPreset,
          )}
        >
          <summary>More ways to pick</summary>
          <fieldset className="option-list">
            <legend className="sr-only">More ways to pick</legend>
            {ADVANCED_PRESET_OPTIONS.map(presetRadio)}
          </fieldset>
        </details>
        {modeStatus && (
          <p className="memory-feedback" role="status">
            {modeStatus}
          </p>
        )}
        {state.cooldowns && state.cooldowns.length > 0 && (
          <p className="route-copy" role="status">
            Resting after errors, so another model steps in for now:{" "}
            {state.cooldowns
              .map((entry) => {
                const [providerId = "", model = entry.key] =
                  entry.key.split("::");
                return `${model} from ${formatFriendlyProviderLabel(providerId)} (back in ${formatCooldown(entry.remainingMs)})`;
              })
              .join(", ")}
            .
          </p>
        )}
      </section>

      {(orchState || policyAvailable) && (
        <section
          aria-labelledby="workforce-heading"
          className="state-card"
          data-testid="routing-roles"
        >
          <SettingRow
            detail="Leave these alone and Teyrin picks the best one you have."
            heading
            id="workforce-heading"
            title="Your models"
          />
          {PRIMARY_WORKFORCE_ROLES.map((role) => roleRow(role, "primary"))}

          <details
            className="more-options"
            data-testid="workforce-policy-controls"
          >
            <summary>Big jobs</summary>
            {helpersAvailable && orchState && (
              <SettingRow
                detail="Teyrin can split a big job between several helpers."
                title="Helpers at once"
              >
                <select
                  aria-label="Helpers at once"
                  disabled={savingOrch}
                  onChange={(event) =>
                    void chooseConcurrency(
                      event.target.value === "auto"
                        ? "auto"
                        : Number(event.target.value),
                    )
                  }
                  value={orchState.concurrency ?? "auto"}
                >
                  <option value="auto">As many as suit</option>
                  {Array.from({ length: 16 }, (_, index) => index + 1).map(
                    (limit) => (
                      <option key={limit} value={limit}>
                        {limit}
                      </option>
                    ),
                  )}
                </select>
              </SettingRow>
            )}
            {policyAvailable && (
              <>
                <SettingRow
                  detail="Runs parts that do not depend on each other side by side."
                  title="Work on several parts at once"
                >
                  <Switch
                    checked={workforcePolicy?.parallelExecution ?? true}
                    disabled={savingPolicy}
                    label="Work on several parts at once"
                    onChange={(parallelExecution) =>
                      void saveWorkforcePolicy({ parallelExecution })
                    }
                  />
                </SettingRow>
                <SettingRow
                  detail="Brings in a planner and more helpers when a job turns out to be hard."
                  title="Get more help when stuck"
                >
                  <Switch
                    checked={workforcePolicy?.autoEscalate ?? true}
                    disabled={savingPolicy}
                    label="Get more help when stuck"
                    onChange={(autoEscalate) =>
                      void saveWorkforcePolicy({ autoEscalate })
                    }
                  />
                </SettingRow>
                <SettingRow
                  detail="Stops a job when it reaches the amount you set."
                  title="Limit what one job can cost"
                >
                  {budgetOn && (
                    <>
                      <select
                        aria-label="Currency"
                        disabled={savingPolicy}
                        onChange={(event) =>
                          void saveWorkforcePolicy({
                            currencyDisplay: event.target.value as
                              "GBP" | "USD",
                          })
                        }
                        value={workforcePolicy?.currencyDisplay ?? "USD"}
                      >
                        <option value="USD">$</option>
                        <option value="GBP">£</option>
                      </select>
                      <input
                        aria-label="Most one job can cost"
                        className="amount-input"
                        disabled={savingPolicy}
                        max={50}
                        min={0.05}
                        onBlur={() => {
                          const parsed = Number.parseFloat(budgetDraft);
                          const clamped = Number.isFinite(parsed)
                            ? Math.min(50, Math.max(0.05, parsed))
                            : (workforcePolicy?.maxTaskBudgetUsd ?? 1);
                          setBudgetDraft(clamped.toFixed(2));
                          if (clamped !== workforcePolicy?.maxTaskBudgetUsd) {
                            void saveWorkforcePolicy({
                              maxTaskBudgetUsd: clamped,
                            });
                          }
                        }}
                        onChange={(event) => setBudgetDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") event.currentTarget.blur();
                        }}
                        step={0.05}
                        type="number"
                        value={budgetDraft}
                      />
                    </>
                  )}
                  <Switch
                    checked={budgetOn}
                    disabled={savingPolicy}
                    label="Limit what one job can cost"
                    onChange={(taskBudgetEnabled) =>
                      void saveWorkforcePolicy({ taskBudgetEnabled })
                    }
                  />
                </SettingRow>
              </>
            )}
          </details>
          {workforceStatus && (
            <p className="memory-feedback" role="status">
              {workforceStatus}
            </p>
          )}
        </section>
      )}

      <ConfidentialCloudAccessSettings refreshKey={refreshKey} />

      <details
        className="settings-advanced"
        data-testid="routing-more-control"
        open={pinnedCount > 0}
      >
        <summary>More control</summary>

        <section
          aria-labelledby="task-overrides-heading"
          className="state-card"
          data-testid="routing-by-work"
        >
          <SettingRow
            detail="If the one you choose is unavailable, another steps in and the reply says so. Tick “Only this one” to stop that."
            heading
            id="task-overrides-heading"
            title="A model for each kind of work"
          />
          {state.kinds.map(({ kind, label }) => {
            const route = state.table[kind];
            return (
              <SettingRow key={kind} title={label}>
                {route && (
                  <label className="only-this">
                    <input
                      aria-label={`Only ever use this for ${label}`}
                      checked={route.locked === true}
                      onChange={(event) =>
                        void toggleLock(kind, event.target.checked)
                      }
                      type="checkbox"
                    />
                    Only this one
                  </label>
                )}
                <select
                  aria-label={`${label} model`}
                  onChange={(event) =>
                    void chooseOverride(kind, event.target.value)
                  }
                  value={route ? routeModelKey(route) : ""}
                >
                  <option value="">Teyrin picks</option>
                  {state.models.map((model) => (
                    <option
                      key={routeModelKey(model)}
                      value={routeModelKey(model)}
                    >
                      {model.label ?? model.model} (
                      {formatFriendlyProviderLabel(model.providerId)})
                    </option>
                  ))}
                </select>
              </SettingRow>
            );
          })}
          {overrideStatus && (
            <p className="memory-feedback" role="status">
              {overrideStatus}
            </p>
          )}
        </section>

        {orchState && (
          <section
            aria-labelledby="orchestrate-roles-heading"
            className="state-card"
          >
            <SettingRow
              detail="On a big job each helper has its own part to play. Local-only chats never use a cloud model, whatever you pick here."
              heading
              id="orchestrate-roles-heading"
              title="Helpers on big jobs"
            />
            {ADVANCED_WORKFORCE_ROLES.map((role) => roleRow(role, "advanced"))}

            {configuredRoleEntries.length > 0 && (
              <details className="more-options">
                <summary>How each one runs</summary>
                {configuredRoleEntries.map(({ meta, choice }) => (
                  <SettingRow key={meta.key} title={meta.label}>
                    <select
                      aria-label={`${meta.label} runs in`}
                      disabled={savingOrch}
                      onChange={(event) =>
                        void chooseOrchRoleOption(meta.key, {
                          engineId: event.target.value as
                            ExecutionEngineIdView | "",
                        })
                      }
                      value={choice.engineId ?? ""}
                    >
                      <option value="">Teyrin picks</option>
                      {EXECUTION_ENGINE_OPTIONS.map((engine) => (
                        <option key={engine.id} value={engine.id}>
                          Runs in {engine.label}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={`${meta.label} thinking`}
                      disabled={savingOrch}
                      onChange={(event) =>
                        void chooseOrchRoleOption(meta.key, {
                          reasoningEffort: event.target.value as
                            ReasoningEffortView | "",
                        })
                      }
                      value={choice.reasoningEffort ?? ""}
                    >
                      <option value="">Usual thinking</option>
                      {REASONING_EFFORT_OPTIONS.map((effort) => (
                        <option key={effort.id} value={effort.id}>
                          {effort.label}
                        </option>
                      ))}
                    </select>
                  </SettingRow>
                ))}
              </details>
            )}

            <SettingRow
              detail="Some new models do not say what they cost. With this off, helpers skip them."
              title="Use models with no listed price"
            >
              <Switch
                checked={orchState.allowUnknownPricedModels}
                disabled={savingOrch}
                label="Use models with no listed price"
                onChange={(enabled) => void chooseUnknownPrice(enabled)}
              />
            </SettingRow>
            {!orchState.allowUnknownPricedModels &&
              window.teyrin?.orchestrate?.setUnknownPriceProviders &&
              meteredUnknownPriceProviders.map((providerId) => {
                const name = formatFriendlyProviderLabel(providerId);
                return (
                  <SettingRow key={providerId} title={`Allow it for ${name}`}>
                    <Switch
                      checked={allowedUnknownPriceProviders.includes(
                        providerId,
                      )}
                      disabled={savingOrch}
                      label={`Use ${name} models with no listed price`}
                      onChange={(enabled) =>
                        void toggleUnknownPriceProvider(providerId, enabled)
                      }
                    />
                  </SettingRow>
                );
              })}
            {advancedRolesFeedback && (
              <p className="memory-feedback" role="status">
                {advancedRolesFeedback}
              </p>
            )}
          </section>
        )}

        {routingConfigV2 && (
          <ModelsRoutingV2Section
            models={state.models}
            onErrorStatus={setOverrideStatus}
            onSetQualificationRecords={setQualificationRecords}
            onSetRoutingConfigV2={setRoutingConfigV2}
            onSetSavingRoutingV2={setSavingRoutingV2}
            onToggleShowAllQualifications={() =>
              setShowAllQualifications((prev) => !prev)
            }
            qualificationRecords={qualificationRecords}
            routingConfigV2={routingConfigV2}
            savingRoutingV2={savingRoutingV2}
            showAllQualifications={showAllQualifications}
          />
        )}
      </details>
    </>
  );
}

const EXECUTION_ENGINE_OPTIONS: readonly {
  readonly id: ExecutionEngineIdView;
  readonly label: string;
}[] = [
  { id: "native", label: "Teyrin" },
  { id: "claude-cli", label: "Claude Code" },
  { id: "codex-cli", label: "Codex" },
  { id: "gemini-cli", label: "Gemini CLI" },
  { id: "antigravity-cli", label: "Antigravity" },
];

function engineProviderFor(
  engineId: ExecutionEngineIdView | undefined,
): string | undefined {
  switch (engineId) {
    case "opencode":
      return "opencode-cli";
    case "claude-cli":
    case "codex-cli":
    case "gemini-cli":
    case "antigravity-cli":
      return engineId;
    default:
      return undefined;
  }
}

function engineLabelFor(engineId: ExecutionEngineIdView): string {
  return (
    EXECUTION_ENGINE_OPTIONS.find((engine) => engine.id === engineId)?.label ??
    engineId
  );
}

const REASONING_EFFORT_OPTIONS: readonly {
  readonly id: ReasoningEffortView;
  readonly label: string;
}[] = [
  { id: "default", label: "The model’s own setting" },
  { id: "low", label: "A little thinking" },
  { id: "medium", label: "Some thinking" },
  { id: "high", label: "A lot of thinking" },
  { id: "xhigh", label: "The most thinking" },
];

export const TIER_LABELS: Readonly<Record<ModelQualityTierView, string>> = {
  fast: "Fast",
  flagship: "Strongest",
  strong: "Strong",
};
