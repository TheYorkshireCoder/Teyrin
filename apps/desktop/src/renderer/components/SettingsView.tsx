import { useEffect, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, ReactNode } from "react";

import "../styles/settings-responsive.css";
import { Icon } from "../components";
import type { IconName } from "../components";
import { McpServersSettings } from "../mcp-settings";
import {
  defaultQuickCaptureLabel,
  isMacPlatform,
} from "../utils/platform-shortcuts";
import {
  errorMessage,
  type AppearancePreference,
  type SettingsTabId,
} from "../types/app";
import {
  hydrateRegionalPreferencesFromMain,
  saveRegionalPreferences,
  SUPPORTED_CURRENCIES,
  SUPPORTED_REGIONS,
  useRegionalPreferences,
  type RegionalCurrencyDisplay,
  type RegionalDateFormat,
  type UnitSystem,
} from "../utils/regional";
import { AppUpdateCard } from "./settings/AppUpdateCard";
import { BackupSettingsTab } from "./settings/BackupSettingsTab";
import { SettingRow } from "./settings/SettingRow";
import { Choice } from "./Choice";
import { Switch } from "./Switch";
import { ConnectionsSettingsTab } from "./settings/ConnectionsSettingsTab";
import { MemorySettingsTab } from "./settings/MemorySettingsTab";
import { MobileSettingsTab } from "./settings/MobileSettingsTab";
import { ModelsSettingsTab } from "./settings/ModelsSettingsTab";
import { PlanCard } from "./settings/PlanCard";
import { SafetySettingsTab } from "./settings/SafetySettingsTab";
import { OS_NAME } from "../utils/platform-copy";

function QuickCaptureSettingsCard() {
  const defaultShortcut = defaultQuickCaptureLabel();
  const [status, setStatus] = useState<QuickCaptureStatusView | null>(null);
  const [shortcutDraft, setShortcutDraft] = useState(defaultShortcut);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    void window.teyrin?.quickCapture
      ?.getStatus()
      .then((next) => {
        setStatus(next);
        setShortcutDraft(next.shortcut);
      })
      .catch(() => undefined);
  }, []);

  async function handleToggleEnabled(enabled: boolean) {
    const api = window.teyrin?.quickCapture;
    if (!api) return;
    setBusy(true);
    setNotice(null);
    try {
      const next = await api.updateConfig({ enabled });
      setStatus(next);
      setShortcutDraft(next.shortcut);
      setNotice(
        next.enabled
          ? next.conflict
            ? (next.error ??
              `Shortcut ${next.shortcut} is in use by another app.`)
            : `Press ${next.shortcut} in any app.`
          : "Turned off.",
      );
    } catch (error) {
      setNotice(errorMessage(error, "That could not be changed."));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveShortcut(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const api = window.teyrin?.quickCapture;
    if (!api || !shortcutDraft.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const next = await api.updateConfig({ shortcut: shortcutDraft.trim() });
      setStatus(next);
      setShortcutDraft(next.shortcut);
      setNotice(
        next.conflict
          ? (next.error ??
              `Shortcut ${next.shortcut} is in use by another app.`)
          : `Saved. Press ${next.shortcut} in any app.`,
      );
    } catch (error) {
      setNotice(
        errorMessage(
          error,
          `Use a modifier (like ${isMacPlatform() ? "Option or Cmd+Shift" : "Alt or Ctrl+Shift"}) and one other key.`,
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  const unavailable = busy || !window.teyrin?.quickCapture;
  return (
    <section aria-labelledby="quick-capture-heading" className="state-card">
      <SettingRow
        detail={`Press ${status?.shortcut ?? defaultShortcut} in any app to ask Teyrin something or save a note.`}
        heading
        id="quick-capture-heading"
        title="Ask from anywhere"
      >
        <Switch
          checked={status?.enabled ?? true}
          disabled={unavailable}
          label="Ask from anywhere"
          onChange={(on) => void handleToggleEnabled(on)}
        />
      </SettingRow>
      <form
        className="setting-row"
        onSubmit={(event) => void handleSaveShortcut(event)}
      >
        <div className="setting-row__text">
          <h3>Shortcut</h3>
          {status?.conflict && <p>Another app already uses this one.</p>}
        </div>
        <div className="setting-row__control inline-form">
          <input
            aria-label="Shortcut"
            disabled={unavailable}
            maxLength={64}
            onChange={(event) => setShortcutDraft(event.target.value)}
            placeholder={defaultShortcut}
            value={shortcutDraft}
          />
          <button
            className="secondary-button"
            disabled={
              unavailable ||
              !shortcutDraft.trim() ||
              shortcutDraft.trim() === status?.shortcut
            }
            type="submit"
          >
            Save
          </button>
        </div>
      </form>
      {(notice || status?.error) && (
        <p className="memory-feedback" role="status">
          {notice ?? status?.error}
        </p>
      )}
    </section>
  );
}

type AppearanceTextSize = "compact" | "large" | "standard";
type AppearanceDensity = "comfortable" | "compact";

const TEXT_SIZE_STORAGE_KEY = "teyrin.appearance.textSize";
const DENSITY_STORAGE_KEY = "teyrin.appearance.density";

function readStoredTextSize(): AppearanceTextSize {
  try {
    const raw = window.localStorage.getItem(TEXT_SIZE_STORAGE_KEY);
    if (raw === "compact" || raw === "standard" || raw === "large") return raw;
  } catch {
    // Ignore storage access errors.
  }
  return "standard";
}

function readStoredDensity(): AppearanceDensity {
  try {
    const raw = window.localStorage.getItem(DENSITY_STORAGE_KEY);
    if (raw === "comfortable" || raw === "compact") return raw;
  } catch {
    // Ignore storage access errors.
  }
  return "comfortable";
}

function applyAppearanceDatasets(
  textSize: AppearanceTextSize,
  density: AppearanceDensity,
): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.textSize = textSize;
  document.documentElement.dataset.density = density;
}

const SETTINGS_TABS: readonly {
  readonly id: SettingsTabId;
  readonly label: string;
  readonly icon: IconName;
  readonly keywords: string;
}[] = [
  {
    id: "models",
    label: "Models & Keys",
    icon: "spark",
    keywords:
      "api provider ollama local routing subscription budget architect worker",
  },
  {
    id: "plans",
    label: "Plans & Usage",
    icon: "spark",
    keywords:
      "plan plans plus pro personal billing subscription extra credit topup top-up usage allowance free starter model licence upgrade",
  },
  {
    id: "connections",
    label: "Connections",
    icon: "plug",
    keywords:
      "services accounts gmail outlook google drive notion github calendar ssh oauth mcp plugins custom connector servers tools registry",
  },
  {
    id: "skills",
    label: "Skills",
    icon: "book",
    keywords: "skills recipes reusable instructions slash commands library",
  },
  {
    id: "memory",
    label: "Memory",
    icon: "memory",
    keywords: "personalization export memories",
  },
  {
    id: "safety",
    label: "Safety & Spending",
    icon: "shield",
    keywords:
      "browser computer control permissions approvals privacy confidential cost limit cookies",
  },
  {
    id: "backup",
    label: "Backup & Data",
    icon: "lock",
    keywords:
      "cloud sync multi-computer recovery key backups import restore export history vault",
  },
  {
    id: "mobile",
    label: "Phone",
    icon: "phone",
    keywords: "mobile companion device android iphone pairing",
  },
  {
    id: "appearance",
    label: "Appearance",
    icon: "theme",
    keywords:
      "theme colours dark light density spacing font text size keyboard quick capture region country units metric imperial celsius fahrenheit miles km currency date format worldwide",
  },
  {
    id: "about",
    label: "About",
    icon: "home",
    keywords:
      "about plan billing subscription licence version update updates install upgrade build feedback diagnostics report bug developer preview",
  },
];

function DeveloperPreviewCard({
  providerState,
}: {
  readonly providerState: FounderProviderStateView | null;
}) {
  const [copied, setCopied] = useState(false);
  const [about, setAbout] = useState<{
    readonly canSendFeedback?: boolean;
    readonly crashes: number;
    readonly version: string;
  } | null>(null);
  const bridge = (
    window.teyrin as
      | {
          readonly about?: {
            readonly get: () => Promise<{
              readonly canSendFeedback?: boolean;
              readonly crashes: number;
              readonly version: string;
            }>;
            readonly sendFeedback?: () => Promise<unknown>;
            readonly showCrashes: () => Promise<unknown>;
          };
        }
      | undefined
  )?.about;

  useEffect(() => {
    void bridge
      ?.get()
      .then(setAbout)
      .catch(() => undefined);
  }, [bridge]);

  async function copyDiagnostics() {
    const configured = (providerState?.profiles ?? [])
      .filter((profile) => profile.configured)
      .map((profile) => profile.id);
    const platformLabel =
      typeof navigator !== "undefined" && navigator.platform
        ? navigator.platform
        : "unknown";
    const lines = [
      `Teyrin ${about?.version ?? "Developer Preview"} (${platformLabel})`,
      ...(about ? [`Recorded crashes: ${about.crashes}`] : []),
      `Configured routes: ${configured.length > 0 ? configured.join(", ") : "none yet"}`,
      `Platform: ${platformLabel}`,
    ].join("\n");
    try {
      await navigator.clipboard?.writeText(lines);
      setCopied(true);
      setTimeout(() => setCopied(false), 2_500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section aria-labelledby="developer-preview-heading" className="state-card">
      <SettingRow
        detail="Your chats, files and settings stay on this computer. Teyrin has no tracking and sends no crash reports. What you ask goes to the AI models and services you connected, and to the web when a job needs it."
        heading
        id="developer-preview-heading"
        title={`Teyrin ${about?.version ?? ""}`.trim()}
      />
      <div className="action-row">
        <button
          className="secondary-button"
          onClick={() => void copyDiagnostics()}
          type="button"
        >
          {copied ? "Copied" : "Copy details for support"}
        </button>
        {about?.canSendFeedback ? (
          <button
            className="secondary-button"
            onClick={() => void bridge?.sendFeedback?.().catch(() => undefined)}
            type="button"
          >
            Send feedback
          </button>
        ) : null}
        {about && about.crashes > 0 ? (
          <button
            className="secondary-button"
            onClick={() => void bridge?.showCrashes().catch(() => undefined)}
            type="button"
          >
            Show crash records ({about.crashes})
          </button>
        ) : null}
      </div>
    </section>
  );
}

export interface SettingsViewProps {
  readonly activeTab: SettingsTabId;
  readonly localClis?: readonly LocalCliDetectionView[];
  readonly onLocalClisChanged?: (
    next: readonly LocalCliDetectionView[],
  ) => void;
  readonly onChatsImported?: (() => void) | undefined;
  readonly onSelectTab: (tab: SettingsTabId) => void;
  readonly providerState: FounderProviderStateView | null;
  readonly onProviderStateChanged: (next: FounderProviderStateView) => void;
  readonly skillsContent?: ReactNode;
  readonly focusConnectionRequest?: {
    readonly connectionId: string;
    readonly nonce: number;
  } | null;
  readonly themePreference: AppearancePreference;
  readonly onChangeTheme: (next: AppearancePreference) => void;
}

export function SettingsView({
  activeTab,
  focusConnectionRequest,
  localClis,
  onLocalClisChanged,
  onChatsImported,
  onSelectTab,
  providerState,
  onProviderStateChanged,
  skillsContent,
  themePreference,
  onChangeTheme,
}: SettingsViewProps) {
  const [settingsQuery, setSettingsQuery] = useState("");
  const regionalPrefs = useRegionalPreferences();
  const [textSize, setTextSize] =
    useState<AppearanceTextSize>(readStoredTextSize);
  const [density, setDensity] = useState<AppearanceDensity>(readStoredDensity);
  const [isCompactRail, setIsCompactRail] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth <= 1040 : false,
  );
  const shellScrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const tabButtonRefs = useRef<
    Partial<Record<SettingsTabId, HTMLButtonElement | null>>
  >({});

  useEffect(() => {
    void hydrateRegionalPreferencesFromMain();
  }, []);

  useEffect(() => {
    applyAppearanceDatasets(textSize, density);
    try {
      window.localStorage.setItem(TEXT_SIZE_STORAGE_KEY, textSize);
      window.localStorage.setItem(DENSITY_STORAGE_KEY, density);
    } catch {
      // Ignore storage write errors.
    }
  }, [textSize, density]);

  useEffect(() => {
    const shell = shellScrollRef.current;
    const computeCompact = () => {
      const containerWidth = shell?.clientWidth ?? window.innerWidth;
      setIsCompactRail(window.innerWidth <= 1040 || containerWidth <= 820);
    };
    computeCompact();
    window.addEventListener("resize", computeCompact);
    if (shell && typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(computeCompact);
      observer.observe(shell);
      return () => {
        observer.disconnect();
        window.removeEventListener("resize", computeCompact);
      };
    }
    return () => {
      window.removeEventListener("resize", computeCompact);
    };
  }, []);

  const effectiveTab: SettingsTabId =
    activeTab === "plugins" ? "connections" : activeTab;
  const settingsTerms = settingsQuery
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter(Boolean);
  const settingsMatches = settingsTerms.length
    ? SETTINGS_TABS.filter((tab) =>
        settingsTerms.every((term) =>
          `${tab.label.toLowerCase()} ${tab.keywords}`.includes(term),
        ),
      )
    : [];

  function openSearchResult(id: SettingsTabId) {
    onSelectTab(id);
    setSettingsQuery("");
    tabButtonRefs.current[id]?.focus();
  }

  useEffect(() => {
    if (shellScrollRef.current) {
      shellScrollRef.current.scrollTop = 0;
    }
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [effectiveTab]);

  function handleTabKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    const count = SETTINGS_TABS.length;
    let nextIndex: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = (index + 1) % count;
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex = (index - 1 + count) % count;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = count - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = SETTINGS_TABS[nextIndex];
    if (!nextTab) return;
    onSelectTab(nextTab.id);
    const nextButton = tabButtonRefs.current[nextTab.id];
    nextButton?.focus();
    nextButton?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  return (
    <div className="page-scroll settings-page-scroll" ref={shellScrollRef}>
      <section
        aria-labelledby="route-heading"
        className="page-container settings-container"
      >
        <header className="page-header settings-page-header">
          <div className="page-header__text">
            <h1 id="route-heading">Settings</h1>
          </div>
          <div className="settings-search">
            <form
              onSubmit={(event) => {
                event.preventDefault();
                const firstMatch = settingsMatches[0];
                if (firstMatch) openSearchResult(firstMatch.id);
              }}
              role="search"
            >
              <Icon name="search" />
              <input
                aria-label="Search settings"
                onChange={(event) => setSettingsQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && settingsQuery) {
                    event.stopPropagation();
                    setSettingsQuery("");
                  }
                }}
                placeholder="Search settings"
                type="search"
                value={settingsQuery}
              />
            </form>
            {settingsTerms.length > 0 && (
              <div
                aria-label="Settings search results"
                className="settings-search-results"
                role="region"
              >
                {settingsMatches.length ? (
                  settingsMatches.map((tab) => (
                    <button
                      key={tab.id}
                      onClick={() => openSearchResult(tab.id)}
                      type="button"
                    >
                      <Icon name={tab.icon} />
                      {tab.label}
                      <Icon name="chevron" />
                    </button>
                  ))
                ) : (
                  <p className="muted" role="status">
                    No settings match your search.
                  </p>
                )}
              </div>
            )}
          </div>
        </header>

        <div
          className={
            isCompactRail
              ? "settings-layout settings-layout--compact"
              : "settings-layout"
          }
        >
          <nav
            aria-label="Settings sections"
            aria-orientation={isCompactRail ? "horizontal" : "vertical"}
            className="settings-rail"
            role="tablist"
          >
            {SETTINGS_TABS.map((tab, index) => {
              const selected = effectiveTab === tab.id;
              return (
                <button
                  aria-controls={`settings-tabpanel-${tab.id}`}
                  aria-selected={selected}
                  className="settings-rail__item"
                  id={`settings-tab-${tab.id}`}
                  key={tab.id}
                  onClick={() => onSelectTab(tab.id)}
                  onKeyDown={(event) => handleTabKeyDown(event, index)}
                  ref={(node) => {
                    tabButtonRefs.current[tab.id] = node;
                  }}
                  role="tab"
                  tabIndex={selected ? 0 : -1}
                  type="button"
                >
                  <Icon className="settings-rail__icon" name={tab.icon} />
                  <span className="settings-rail__label">{tab.label}</span>
                </button>
              );
            })}
          </nav>

          <div
            aria-labelledby={`settings-tab-${effectiveTab}`}
            className="settings-content"
            id={`settings-tabpanel-${effectiveTab}`}
            ref={contentRef}
            role="tabpanel"
            tabIndex={0}
          >
            {effectiveTab === "models" && (
              <ModelsSettingsTab
                localClis={localClis}
                onLocalClisChanged={onLocalClisChanged}
                onProviderStateChanged={onProviderStateChanged}
                providerState={providerState}
              />
            )}
            {effectiveTab === "skills" && (skillsContent ?? null)}
            {effectiveTab === "connections" && (
              <ConnectionsSettingsTab
                developerContent={<McpServersSettings />}
                developerOpen={activeTab === "plugins"}
                focusConnectionRequest={focusConnectionRequest}
              />
            )}
            {effectiveTab === "memory" && (
              <MemorySettingsTab
                onOpenBackupTab={() => onSelectTab("backup")}
              />
            )}
            {effectiveTab === "safety" && <SafetySettingsTab />}
            {effectiveTab === "backup" && (
              <BackupSettingsTab
                onChatsImported={onChatsImported}
                onOpenPlansTab={() => onSelectTab("plans")}
              />
            )}
            {effectiveTab === "mobile" && <MobileSettingsTab />}
            {effectiveTab === "appearance" && (
              <div className="settings-stack">
                <section aria-labelledby="theme-heading" className="state-card">
                  <SettingRow heading id="theme-heading" title="Colours">
                    <Choice
                      label="Colours"
                      onChange={onChangeTheme}
                      options={[
                        ["system", `Same as ${OS_NAME}`],
                        ["light", "Light"],
                        ["dark", "Dark"],
                      ]}
                      value={themePreference}
                    />
                  </SettingRow>
                  <SettingRow title="Text size">
                    <Choice
                      label="Text size"
                      onChange={setTextSize}
                      options={[
                        ["compact", "Small"],
                        ["standard", "Normal"],
                        ["large", "Large"],
                      ]}
                      value={textSize}
                    />
                  </SettingRow>
                  <SettingRow title="Spacing">
                    <Choice
                      label="Spacing"
                      onChange={setDensity}
                      options={[
                        ["comfortable", "Roomy"],
                        ["compact", "Tight"],
                      ]}
                      value={density}
                    />
                  </SettingRow>
                </section>
                <section
                  aria-labelledby="region-heading"
                  className="state-card"
                >
                  <SettingRow
                    detail="Used for weather cards, locations, dates and currency display across Teyrin."
                    heading
                    id="region-heading"
                    title="Region & Units"
                  />
                  <SettingRow
                    detail="Auto matches your country (UK uses °C and mph; US uses °F and mph; Metric uses °C and km/h)."
                    title="Units"
                  >
                    <Choice<UnitSystem>
                      label="Units"
                      onChange={(unitSystem) =>
                        void saveRegionalPreferences({ unitSystem })
                      }
                      options={[
                        ["auto", "Auto"],
                        ["uk", "UK (°C, mph)"],
                        ["metric", "Metric (°C, km/h)"],
                        ["us", "US (°F, mph)"],
                      ]}
                      value={regionalPrefs.unitSystem}
                    />
                  </SettingRow>
                  <SettingRow
                    detail="Guides place and weather lookups so towns match the right country."
                    title="Region"
                  >
                    <select
                      aria-label="Region"
                      onChange={(event) =>
                        void saveRegionalPreferences({
                          regionCountry: event.target.value,
                        })
                      }
                      value={regionalPrefs.regionCountry}
                    >
                      {SUPPORTED_REGIONS.map((entry) => (
                        <option key={entry.code} value={entry.code}>
                          {entry.label}
                        </option>
                      ))}
                    </select>
                  </SettingRow>
                  <SettingRow
                    detail="Preferred currency symbol for cost summaries and limits."
                    title="Currency"
                  >
                    <select
                      aria-label="Currency"
                      onChange={(event) =>
                        void saveRegionalPreferences({
                          currencyDisplay: event.target
                            .value as RegionalCurrencyDisplay,
                        })
                      }
                      value={regionalPrefs.currencyDisplay}
                    >
                      {SUPPORTED_CURRENCIES.map((entry) => (
                        <option key={entry.code} value={entry.code}>
                          {entry.label}
                        </option>
                      ))}
                    </select>
                  </SettingRow>
                  <SettingRow title="Date format">
                    <Choice<RegionalDateFormat>
                      label="Date format"
                      onChange={(dateFormat) =>
                        void saveRegionalPreferences({ dateFormat })
                      }
                      options={[
                        ["auto", "Auto"],
                        ["dmy", "30 Dec"],
                        ["mdy", "Dec 30"],
                        ["iso", "2026-12-30"],
                      ]}
                      value={regionalPrefs.dateFormat}
                    />
                  </SettingRow>
                </section>
                <QuickCaptureSettingsCard />
              </div>
            )}
            {effectiveTab === "plans" && (
              <div className="settings-stack">
                <PlanCard
                  autoLoadPlans
                  onOpenCloudSync={() => onSelectTab("backup")}
                  onPlanChanged={() => {
                    void window.teyrin?.provider
                      ?.getState()
                      .then(onProviderStateChanged)
                      .catch(() => undefined);
                  }}
                />
              </div>
            )}
            {effectiveTab === "about" && (
              <div className="settings-stack">
                <section className="state-card">
                  <SettingRow
                    detail="View optional Plus and Pro plans, check usage, activate another computer, or manage billing."
                    title="Plans & Usage"
                  >
                    <button
                      className="secondary-button"
                      onClick={() => onSelectTab("plans")}
                      type="button"
                    >
                      Open Plans &amp; Usage
                    </button>
                  </SettingRow>
                </section>
                <DeveloperPreviewCard providerState={providerState} />
                <AppUpdateCard />
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
