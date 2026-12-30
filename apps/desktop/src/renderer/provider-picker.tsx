import { formatRegionalDateTime } from "./utils/regional";
import { useState } from "react";

import { Menu } from "./components/Menu";
import { SettingRow } from "./components/settings/SettingRow";
import { Switch } from "./components/Switch";
import {
  favouriteModelKey,
  toggleFavouriteModel,
  useFavouriteModels,
} from "./services/favourite-models";
import { SECURE_STORAGE } from "./utils/platform-copy";

export interface ProviderPickerProfile {
  readonly configured: boolean;
  readonly configuredDefaultModel?: string;
  readonly disabled?: boolean;
  readonly endpoint: string;
  readonly guidance: {
    readonly capabilities: readonly ("chat" | "local" | "research")[];
    readonly description: string;
    readonly recommendedFor: string;
  };
  readonly id: string;
  readonly local: boolean;
  readonly model: string;
  readonly models: readonly string[];
  readonly modelsFetchedAt?: string;
  readonly provider: string;
  readonly requiresCredential: boolean;
}

function formatModelsUpdatedAt(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return formatRegionalDateTime(new Date(parsed), undefined, {
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    month: "short",
  });
}

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return endpoint;
  }
}

/**
 * The AI companies the owner has a key for, each with its model and an on/off
 * switch, and one line to add another. Where a key would be sent stays
 * visible, because the owner is trusting that address with it.
 */
export function ProviderPicker({
  detectedLocalCliCount = 0,
  onConfigure,
  onRefreshProvider,
  onSelectDefaultModel,
  onToggleDisabled,
  profiles,
  refreshingProviderId = null,
  saving,
  togglingProviderId = null,
}: {
  readonly detectedLocalCliCount?: number;
  readonly onConfigure: (providerId: string) => void;
  readonly onRefreshProvider?: (providerId?: string) => void | Promise<void>;
  readonly onSelectDefaultModel?: (
    providerId: string,
    model: string,
  ) => void | Promise<void>;
  readonly onToggleDisabled?: (
    providerId: string,
    disabled: boolean,
  ) => void | Promise<void>;
  readonly profiles: readonly ProviderPickerProfile[];
  readonly refreshingProviderId?: string | null;
  readonly saving: boolean;
  readonly togglingProviderId?: string | null;
}) {
  const keyed = profiles.filter((profile) => profile.requiresCredential);
  const connected = keyed.filter((profile) => profile.configured);
  const others = keyed.filter((profile) => !profile.configured);
  const [addingId, setAddingId] = useState("");
  const [modelFilter, setModelFilter] = useState("");
  const favourites = useFavouriteModels();
  const adding = others.find((profile) => profile.id === addingId) ?? others[0];
  const refreshing = Boolean(refreshingProviderId);
  const filterTerms = modelFilter
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter(Boolean);
  const hasSearchableModels = connected.some(
    (profile) => profile.models.length > 3,
  );

  return (
    <section
      aria-labelledby="providers-heading"
      className="state-card"
      data-testid="model-providers"
    >
      <SettingRow
        detail={
          connected.length > 0
            ? `Keys stay in ${SECURE_STORAGE}. They never appear on this page or reach an AI model.`
            : detectedLocalCliCount > 0
              ? "You can already chat with your subscription. Add a key to use more models."
              : "Add a key from any of these to use its models. It opens in its own secure window."
        }
        heading
        id="providers-heading"
        title="Keys for AI models"
      >
        {connected.length > 0 && (
          <button
            className="text-button"
            disabled={refreshing || saving || !onRefreshProvider}
            onClick={() => void onRefreshProvider?.()}
            type="button"
          >
            {refreshing ? "Checking…" : "Check for new models"}
          </button>
        )}
      </SettingRow>

      {connected.length > 0 && hasSearchableModels && (
        <div className="provider-model-search">
          <input
            aria-label="Search provider models"
            className="model-search__input"
            onChange={(event) => setModelFilter(event.target.value)}
            placeholder="Search models across connected providers…"
            type="search"
            value={modelFilter}
          />
        </div>
      )}

      {connected.length > 0 && (
        <ul aria-label="Connected AI models" className="setting-items">
          {connected.map((profile) => {
            const model = profile.configuredDefaultModel ?? profile.model;
            const allModels = [...new Set([model, ...profile.models])].filter(
              Boolean,
            );
            const filteredModels =
              filterTerms.length === 0
                ? allModels
                : allModels.filter(
                    (name) =>
                      name === model ||
                      filterTerms.every((term) =>
                        `${profile.provider} ${name}`
                          .toLowerCase()
                          .includes(term),
                      ),
                  );
            const favModels = filteredModels.filter((name) =>
              favourites.has(favouriteModelKey(profile.id, name)),
            );
            const otherModels = filteredModels.filter(
              (name) => !favourites.has(favouriteModelKey(profile.id, name)),
            );
            const selectedKey = favouriteModelKey(profile.id, model);
            const isSelectedFav = favourites.has(selectedKey);
            return (
              <li data-off={profile.disabled || undefined} key={profile.id}>
                <span>{profile.provider}</span>
                <select
                  aria-label={`${profile.provider} model`}
                  disabled={saving || !onSelectDefaultModel}
                  onChange={(event) =>
                    void onSelectDefaultModel?.(profile.id, event.target.value)
                  }
                  value={model}
                >
                  {favModels.length > 0 ? (
                    <>
                      <optgroup label="Favourites">
                        {favModels.map((name) => (
                          <option key={name} value={name}>
                            ★ {name}
                          </option>
                        ))}
                      </optgroup>
                      {otherModels.length > 0 ? (
                        <optgroup label="All models">
                          {otherModels.map((name) => (
                            <option key={name} value={name}>
                              {name}
                            </option>
                          ))}
                        </optgroup>
                      ) : null}
                    </>
                  ) : (
                    filteredModels.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))
                  )}
                </select>
                {model ? (
                  <button
                    aria-label={
                      isSelectedFav
                        ? `Remove ${model} from favourites`
                        : `Favourite ${model}`
                    }
                    aria-pressed={isSelectedFav}
                    className="model-search__fav"
                    data-favourite={isSelectedFav ? "true" : undefined}
                    onClick={() => toggleFavouriteModel(selectedKey)}
                    title={
                      isSelectedFav
                        ? "Remove from favourites"
                        : "Favourite this model"
                    }
                    type="button"
                  >
                    {isSelectedFav ? "★" : "☆"}
                  </button>
                ) : null}
                {onToggleDisabled && (
                  <Switch
                    checked={!profile.disabled}
                    disabled={saving || togglingProviderId === profile.id}
                    label={`Use ${profile.provider}`}
                    onChange={(on) => void onToggleDisabled(profile.id, !on)}
                  />
                )}
                <Menu
                  disabled={saving}
                  items={[
                    {
                      disabled: refreshing || !onRefreshProvider,
                      hint: profile.modelsFetchedAt
                        ? `Last checked ${formatModelsUpdatedAt(profile.modelsFetchedAt)}`
                        : "Not checked yet",
                      icon: "refresh",
                      label: "Check for new models",
                      onSelect: () => void onRefreshProvider?.(profile.id),
                    },
                    {
                      hint: `Sent only to ${hostOf(profile.endpoint)}`,
                      icon: "lock",
                      label: "Replace key",
                      onSelect: () => onConfigure(profile.id),
                    },
                  ]}
                  label={`More actions for ${profile.provider}`}
                />
              </li>
            );
          })}
        </ul>
      )}

      {adding && (
        <div>
          <div className="inline-form">
            <select
              aria-label="Provider"
              onChange={(event) => setAddingId(event.target.value)}
              value={adding.id}
            >
              {others.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.provider}
                </option>
              ))}
            </select>
            <button
              className={
                connected.length > 0 ? "secondary-button" : "primary-button"
              }
              disabled={saving}
              onClick={() => onConfigure(adding.id)}
              type="button"
            >
              {saving ? "Saving…" : "Add key"}
            </button>
          </div>
          <p className="route-copy setting-note">
            {adding.guidance.recommendedFor
              ? `${adding.guidance.recommendedFor.replace(/\.$/u, "")}. `
              : ""}
            The key is only ever sent to {hostOf(adding.endpoint)}.
          </p>
        </div>
      )}
    </section>
  );
}
