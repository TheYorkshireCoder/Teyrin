import { errorMessage, formatFriendlyProviderLabel } from "../../types/app";
import { Switch } from "../Switch";
import { SettingRow } from "./SettingRow";

export interface RoutingConfigV2View {
  readonly approach: "auto" | "custom" | "manual";
  readonly customRoles: Readonly<
    Record<string, { readonly model: string; readonly providerId: string }>
  >;
  readonly manualFallbackAllowed: boolean;
  readonly manualSelection?:
    { readonly model: string; readonly providerId: string } | null | undefined;
  readonly preset: "balanced" | "economy" | "maximum";
  readonly shadowModeEnabled: boolean;
  readonly shadowSummary?: {
    readonly divergenceCount: number;
    readonly totalObserved: number;
  };
}

export interface RoutingModelOptionView {
  readonly label?: string | undefined;
  readonly model: string;
  readonly providerId: string;
}

const CUSTOM_TEAM_ROLES = [
  ["architect", "Planner"],
  ["task_classifier", "Sorts requests"],
  ["general_assistant", "Everyday chats"],
  ["fast_assistant", "Quick answers"],
  ["local_offline_assistant", "Offline chats"],
  ["routine_coding_worker", "Everyday coding"],
  ["complex_coding_worker", "Hard coding"],
  ["researcher", "Researcher"],
  ["document_specialist", "Documents"],
  ["independent_reviewer", "Checker"],
  ["verification_specialist", "Tester"],
  ["recovery_specialist", "Fixer"],
] as const;

const ROLE_GROUPS = [
  ["Everyday", CUSTOM_TEAM_ROLES.slice(1, 5)],
  [
    "Planning and coding",
    [CUSTOM_TEAM_ROLES[0], ...CUSTOM_TEAM_ROLES.slice(5, 7)],
  ],
  ["Research and documents", CUSTOM_TEAM_ROLES.slice(7, 9)],
  ["Checking and fixing", CUSTOM_TEAM_ROLES.slice(9)],
] as const;

const APPROACHES = [
  ["auto", "Teyrin (recommended)"],
  ["manual", "Me, the same one every time"],
  ["custom", "Me, one for each role"],
] as const;

const STAGE_LABELS: Readonly<Record<string, string>> = {
  benchmarked: "Tested",
  capability_checked: "Checked",
  deprecated: "Being phased out",
  discovered: "New",
  eligible: "Allowed",
  experimental: "Being tried",
  production: "In use",
  qualified: "Proven",
  retired: "Retired",
};

type RoutingConfigPatch = Parameters<
  NonNullable<
    NonNullable<NonNullable<Window["teyrin"]>["models"]>["routingConfig"]
  >["set"]
>[0];

export interface ModelsRoutingV2SectionProps {
  readonly models: readonly RoutingModelOptionView[];
  readonly qualificationRecords: readonly Record<string, unknown>[];
  readonly routingConfigV2: RoutingConfigV2View;
  readonly savingRoutingV2: boolean;
  readonly showAllQualifications: boolean;
  readonly onErrorStatus: (message: string) => void;
  readonly onSetQualificationRecords: (
    next: readonly Record<string, unknown>[],
  ) => void;
  readonly onSetRoutingConfigV2: (next: RoutingConfigV2View) => void;
  readonly onSetSavingRoutingV2: (saving: boolean) => void;
  readonly onToggleShowAllQualifications: () => void;
}

const modelKey = (entry: {
  readonly model: string;
  readonly providerId: string;
}) => `${entry.providerId}::${entry.model}`;

export function ModelsRoutingV2Section({
  models,
  onErrorStatus,
  onSetQualificationRecords,
  onSetRoutingConfigV2,
  onSetSavingRoutingV2,
  onToggleShowAllQualifications,
  qualificationRecords,
  routingConfigV2,
  savingRoutingV2,
  showAllQualifications,
}: ModelsRoutingV2SectionProps) {
  const save = (patch: RoutingConfigPatch) => {
    const update = window.teyrin?.models?.routingConfig?.set;
    if (!update) return;
    onSetSavingRoutingV2(true);
    void update(patch)
      .then((next) => onSetRoutingConfigV2(next))
      .catch((error: unknown) =>
        onErrorStatus(errorMessage(error, "That could not be saved.")),
      )
      .finally(() => onSetSavingRoutingV2(false));
  };

  const options = models.map((entry) => ({
    key: modelKey(entry),
    text: `${entry.label ?? entry.model} (${formatFriendlyProviderLabel(entry.providerId)})`,
  }));
  const pick = (key: string) => {
    const found = models.find((entry) => modelKey(entry) === key);
    return found ? { model: found.model, providerId: found.providerId } : null;
  };

  const rollBack = (modelId: string, providerId: string) => {
    const rollback = window.teyrin?.models?.qualification?.rollback;
    if (!rollback) return;
    onSetSavingRoutingV2(true);
    void rollback({
      modelId,
      providerId,
      reason: "Owner rolled back in Settings.",
    })
      .then((res) => {
        if (Array.isArray(res?.records)) onSetQualificationRecords(res.records);
      })
      .catch((error: unknown) =>
        onErrorStatus(errorMessage(error, "That model could not be changed.")),
      )
      .finally(() => onSetSavingRoutingV2(false));
  };

  const shadow = routingConfigV2.shadowSummary;
  const shownRecords = showAllQualifications
    ? qualificationRecords
    : qualificationRecords.slice(0, 12);

  return (
    <section
      aria-labelledby="who-picks-heading"
      className="state-card"
      data-testid="routing-config-v2-card"
    >
      <SettingRow heading id="who-picks-heading" title="Who picks the model">
        <select
          aria-label="Who picks the model"
          disabled={savingRoutingV2}
          onChange={(event) =>
            save({
              approach: event.target.value as "auto" | "custom" | "manual",
            })
          }
          value={routingConfigV2.approach}
        >
          {APPROACHES.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </SettingRow>

      {routingConfigV2.approach === "manual" && (
        <SettingRow title="The one to use">
          <select
            aria-label="The one to use"
            disabled={savingRoutingV2}
            onChange={(event) =>
              save({ manualSelection: pick(event.target.value) })
            }
            value={
              routingConfigV2.manualSelection
                ? modelKey(routingConfigV2.manualSelection)
                : ""
            }
          >
            <option value="">Whichever the chat is set to</option>
            {options.map((option) => (
              <option key={option.key} value={option.key}>
                {option.text}
              </option>
            ))}
          </select>
        </SettingRow>
      )}

      {routingConfigV2.approach === "custom" &&
        ROLE_GROUPS.map(([group, roles]) => (
          <fieldset className="role-group" key={group}>
            <legend>{group}</legend>
            {roles.map(([roleKey, roleLabel]) => {
              const current = routingConfigV2.customRoles[roleKey];
              return (
                <SettingRow key={roleKey} title={roleLabel}>
                  <select
                    aria-label={roleLabel}
                    disabled={savingRoutingV2}
                    onChange={(event) => {
                      const customRoles = { ...routingConfigV2.customRoles };
                      const picked = pick(event.target.value);
                      if (picked) customRoles[roleKey] = picked;
                      else delete customRoles[roleKey];
                      save({ customRoles });
                    }}
                    value={current ? modelKey(current) : ""}
                  >
                    <option value="">Teyrin picks</option>
                    {options.map((option) => (
                      <option key={option.key} value={option.key}>
                        {option.text}
                      </option>
                    ))}
                  </select>
                </SettingRow>
              );
            })}
          </fieldset>
        ))}

      <SettingRow
        detail="When you pick a model yourself and it fails. With this off, Teyrin tells you and waits."
        title="Let another model step in"
      >
        <Switch
          checked={routingConfigV2.manualFallbackAllowed}
          disabled={savingRoutingV2}
          label="Let another model step in"
          onChange={(manualFallbackAllowed) => save({ manualFallbackAllowed })}
        />
      </SettingRow>

      <SettingRow
        detail={`Notes when a newer way of picking would have chosen differently. It costs nothing.${
          shadow
            ? ` ${shadow.totalObserved} compared, ${shadow.divergenceCount} different.`
            : ""
        }`}
        title="Compare picks in the background"
      >
        <Switch
          checked={routingConfigV2.shadowModeEnabled}
          disabled={savingRoutingV2}
          label="Compare picks in the background"
          onChange={(shadowModeEnabled) => save({ shadowModeEnabled })}
        />
      </SettingRow>

      {qualificationRecords.length > 0 && (
        <details
          className="more-options"
          data-testid="model-qualification-list"
        >
          <summary>
            Models Teyrin has tested{" "}
            <small>{qualificationRecords.length}</small>
          </summary>
          <ul aria-label="Tested models" className="setting-items">
            {shownRecords.map((record) => {
              const providerId = String(record["providerId"] ?? "");
              const modelId = String(record["modelId"] ?? "");
              const stage = String(record["stage"] ?? "discovered");
              return (
                <li key={`${providerId}::${modelId}`}>
                  <span>
                    {modelId}{" "}
                    <small>{formatFriendlyProviderLabel(providerId)}</small>
                  </span>
                  <small>{STAGE_LABELS[stage] ?? stage}</small>
                  {(stage === "production" || stage === "qualified") && (
                    <button
                      aria-label={`Test again first: ${modelId}`}
                      className="text-button"
                      disabled={savingRoutingV2}
                      onClick={() => rollBack(modelId, providerId)}
                      type="button"
                    >
                      Test again first
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          {qualificationRecords.length > 12 && (
            <button
              className="text-button"
              onClick={onToggleShowAllQualifications}
              type="button"
            >
              {showAllQualifications
                ? "Show fewer"
                : `Show all ${qualificationRecords.length}`}
            </button>
          )}
        </details>
      )}
    </section>
  );
}
