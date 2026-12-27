import { useState } from "react";
import type { FormEvent } from "react";

import { openSafeExternalUrl } from "../../services/use-chat-helpers";
import { errorMessage } from "../../types/app";
import { BrandLogo } from "../BrandLogos";

export type PersonalCalendarProviderId =
  "caldav" | "google_ics" | "icloud" | "ics" | "outlook_ics";

export interface PersonalCalendarAccountView {
  readonly createdAt?: string;
  readonly id: string;
  readonly label: string;
  readonly lastError?: string;
  readonly provider: PersonalCalendarProviderId | string;
  readonly status?: "connected" | "error";
  readonly url?: string;
  readonly username?: string;
}

export interface PersonalCalendarAddInput {
  readonly label: string;
  readonly provider: PersonalCalendarProviderId;
  readonly url: string;
  readonly username?: string;
}

export interface PersonalCalendarBridge {
  readonly add: (
    input: PersonalCalendarAddInput,
  ) => Promise<PersonalCalendarAccountView>;
  readonly list: () => Promise<readonly PersonalCalendarAccountView[]>;
  readonly remove: (
    calendarId: string,
  ) => Promise<readonly PersonalCalendarAccountView[]>;
  readonly test?: (calendarId: string) => Promise<{
    readonly error?: string;
    readonly eventCount?: number;
    readonly ok: boolean;
  }>;
}

export function getPersonalCalendarBridge():
  PersonalCalendarBridge | undefined {
  const teyrin = window.teyrin as
    { readonly personalCalendars?: PersonalCalendarBridge } | undefined;
  return teyrin?.personalCalendars;
}

interface CalendarProviderPreset {
  readonly defaultUrl: string;
  readonly docsLabel?: string;
  readonly docsUrl?: string;
  readonly hint: string;
  readonly label: string;
  readonly logoKey: string;
  readonly needsCredentials: boolean;
  readonly urlLabel: string;
  readonly urlPlaceholder: string;
}

const CALENDAR_PRESETS: Readonly<
  Record<PersonalCalendarProviderId, CalendarProviderPreset>
> = {
  google_ics: {
    defaultUrl: "",
    docsLabel: "Find your Google Calendar secret iCal address",
    docsUrl: "https://calendar.google.com/calendar/u/0/r/settings",
    hint: "In Google Calendar Settings → choose a calendar → Integrate calendar → copy the Secret address in iCal format (.ics).",
    label: "Google Calendar (iCal / ICS)",
    logoKey: "google_calendar",
    needsCredentials: false,
    urlLabel: "Secret iCal (.ics) URL",
    urlPlaceholder: "https://calendar.google.com/calendar/ical/.../basic.ics",
  },
  icloud: {
    defaultUrl: "https://caldav.icloud.com/",
    docsLabel: "Create an Apple app-specific password",
    docsUrl: "https://appleid.apple.com/account/manage",
    hint: "Connect iCloud Calendar via CalDAV using your Apple ID and an app-specific password.",
    label: "iCloud Calendar (CalDAV)",
    logoKey: "icloud",
    needsCredentials: true,
    urlLabel: "CalDAV server URL",
    urlPlaceholder: "https://caldav.icloud.com/",
  },
  outlook_ics: {
    defaultUrl: "",
    docsLabel: "Publish an Outlook.com ICS link",
    docsUrl:
      "https://outlook.live.com/calendar/0/options/calendar/SharedCalendars",
    hint: "In Outlook.com Settings → Calendar → Shared calendars → Publish a calendar and copy the ICS link.",
    label: "Outlook / Hotmail (ICS)",
    logoKey: "outlook",
    needsCredentials: false,
    urlLabel: "Published ICS URL",
    urlPlaceholder: "https://outlook.live.com/owa/calendar/.../calendar.ics",
  },
  caldav: {
    defaultUrl: "",
    hint: "Connect Fastmail, Nextcloud, Proton Bridge, or any standard CalDAV server with your username and app password.",
    label: "CalDAV (Fastmail / Nextcloud / Custom)",
    logoKey: "google_calendar",
    needsCredentials: true,
    urlLabel: "CalDAV URL",
    urlPlaceholder: "https://caldav.fastmail.com/dav/calendars/user/...",
  },
  ics: {
    defaultUrl: "",
    hint: "Attach any read-only webcal:// or https:// .ics calendar feed (work, family, team, or sports schedules).",
    label: "ICS / WebCal Feed URL",
    logoKey: "google_calendar",
    needsCredentials: false,
    urlLabel: "Calendar feed URL (.ics or webcal://)",
    urlPlaceholder: "https://example.com/calendar.ics",
  },
};

const PROVIDER_ORDER: readonly PersonalCalendarProviderId[] = [
  "google_ics",
  "icloud",
  "outlook_ics",
  "caldav",
  "ics",
];

function logoForProvider(provider: string): string {
  if (provider in CALENDAR_PRESETS) {
    return CALENDAR_PRESETS[provider as PersonalCalendarProviderId].logoKey;
  }
  return "google_calendar";
}

function labelForProvider(provider: string): string {
  if (provider in CALENDAR_PRESETS) {
    return CALENDAR_PRESETS[provider as PersonalCalendarProviderId].label;
  }
  return provider;
}

export interface CalendarAccountDrawerProps {
  readonly calendars: readonly PersonalCalendarAccountView[];
  readonly defaultProvider?: PersonalCalendarProviderId;
  readonly entryName: string;
  readonly googleAccount?: ConnectionSummaryView;
  readonly googleError?: string | null;
  readonly googleNeedsSetup?: boolean;
  readonly isBusy: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onClose: () => void;
  readonly onGoogleConnect?: () => Promise<void>;
  readonly onGoogleDisconnect?: (connectionId: string) => Promise<void>;
  readonly onRefresh: (force?: boolean) => Promise<void>;
  readonly onStatusMessage: (message: string | null) => void;
}

export function CalendarAccountDrawer({
  calendars,
  defaultProvider = "google_ics",
  entryName,
  googleAccount,
  googleError,
  googleNeedsSetup,
  isBusy,
  onBusyChange,
  onClose,
  onGoogleConnect,
  onGoogleDisconnect,
  onRefresh,
  onStatusMessage,
}: CalendarAccountDrawerProps) {
  const initialPreset = CALENDAR_PRESETS[defaultProvider];
  const [provider, setProvider] =
    useState<PersonalCalendarProviderId>(defaultProvider);
  const [label, setLabel] = useState(
    calendars.length === 0 ? "Personal" : "Work",
  );
  const [url, setUrl] = useState(initialPreset.defaultUrl);
  const [username, setUsername] = useState("");
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);

  const preset = CALENDAR_PRESETS[provider];

  function handleProviderChange(next: PersonalCalendarProviderId) {
    setProvider(next);
    setUrl(CALENDAR_PRESETS[next].defaultUrl);
    setDrawerError(null);
  }

  async function handleAddCalendar(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const bridge = getPersonalCalendarBridge();
    if (!bridge?.add) {
      setDrawerError(
        "Multi-account calendar storage is not enabled in this build yet.",
      );
      return;
    }
    const trimmedUrl = url.trim();
    if (!trimmedUrl) return;
    if (preset.needsCredentials && !username.trim()) {
      setDrawerError("Enter your account email or username.");
      return;
    }

    onBusyChange(true);
    setDrawerError(null);
    onStatusMessage(null);
    try {
      await bridge.add({
        label: label.trim() || "Personal",
        provider,
        url: trimmedUrl,
        ...(username.trim() ? { username: username.trim() } : {}),
      });
      setUrl(preset.defaultUrl);
      setUsername("");
      setLabel("Work");
      await onRefresh(false);
      onStatusMessage(
        `${label.trim() || "Calendar"} connected and saved in encrypted storage.`,
      );
    } catch (error) {
      setDrawerError(
        errorMessage(
          error,
          "Could not verify or save that calendar. Check the URL and credentials.",
        ),
      );
    } finally {
      onBusyChange(false);
    }
  }

  async function handleRemoveCalendar(calendar: PersonalCalendarAccountView) {
    const bridge = getPersonalCalendarBridge();
    if (!bridge?.remove) return;
    onBusyChange(true);
    setDrawerError(null);
    onStatusMessage(null);
    try {
      await bridge.remove(calendar.id);
      await onRefresh(false);
      onStatusMessage(`Removed calendar "${calendar.label}".`);
    } catch (error) {
      setDrawerError(
        errorMessage(error, `Could not remove "${calendar.label}".`),
      );
    } finally {
      onBusyChange(false);
    }
  }

  async function handleTestCalendar(calendar: PersonalCalendarAccountView) {
    const bridge = getPersonalCalendarBridge();
    if (!bridge?.test) return;
    setTestingId(calendar.id);
    setDrawerError(null);
    try {
      const result = await bridge.test(calendar.id);
      await onRefresh(false);
      if (result.ok) {
        onStatusMessage(
          `"${calendar.label}" verified${typeof result.eventCount === "number" ? ` (${result.eventCount} upcoming events)` : ""}.`,
        );
      } else {
        setDrawerError(
          result.error ?? `Calendar check failed for "${calendar.label}".`,
        );
      }
    } catch (error) {
      setDrawerError(
        errorMessage(error, `Calendar check failed for "${calendar.label}".`),
      );
    } finally {
      setTestingId(null);
    }
  }

  const hasAnyConnected = calendars.length > 0 || Boolean(googleAccount);

  return (
    <div
      aria-label={`${entryName} calendars`}
      className="conn-drawer conn-mail-drawer"
      role="region"
    >
      {(drawerError || googleError) && (
        <div className="conn-alert conn-alert--danger" role="alert">
          {drawerError ?? googleError}
        </div>
      )}

      {hasAnyConnected && (
        <div className="conn-drawer__section">
          <div className="conn-mail-section-title">Connected calendars</div>
          <ul className="conn-mail-list">
            {googleAccount && (
              <li className="conn-mail-item" key={googleAccount.connectionId}>
                <div className="conn-mail-item__main">
                  <BrandLogo logoKey="google_calendar" size={18} />
                  <div className="conn-mail-item__copy">
                    <div className="conn-mail-item__title">
                      <strong>{googleAccount.displayIdentity}</strong>
                      <span className="conn-mail-badge">Google OAuth</span>
                      <span className="conn-mail-badge conn-mail-badge--ok">
                        Connected
                      </span>
                    </div>
                    <span className="conn-mail-item__meta">
                      Connected via Google sign-in
                    </span>
                  </div>
                </div>
                {onGoogleDisconnect && (
                  <button
                    className="text-button danger-button"
                    disabled={isBusy}
                    onClick={() =>
                      void onGoogleDisconnect(googleAccount.connectionId)
                    }
                    type="button"
                  >
                    Remove
                  </button>
                )}
              </li>
            )}

            {calendars.map((cal) => {
              const isTesting = testingId === cal.id;
              return (
                <li className="conn-mail-item" key={cal.id}>
                  <div className="conn-mail-item__main">
                    <BrandLogo
                      logoKey={logoForProvider(cal.provider)}
                      size={18}
                    />
                    <div className="conn-mail-item__copy">
                      <div className="conn-mail-item__title">
                        <strong>{cal.label}</strong>
                        <span className="conn-mail-badge">
                          {labelForProvider(cal.provider)}
                        </span>
                        <span
                          className={
                            cal.status === "error"
                              ? "conn-mail-badge conn-mail-badge--warn"
                              : "conn-mail-badge conn-mail-badge--ok"
                          }
                        >
                          {cal.status === "error"
                            ? "Needs attention"
                            : "Active"}
                        </span>
                      </div>
                      <span className="conn-mail-item__meta">
                        {cal.username || cal.url || "Saved calendar"}
                        {cal.lastError ? ` · ${cal.lastError}` : ""}
                      </span>
                    </div>
                  </div>
                  <div className="conn-mail-item__actions">
                    {getPersonalCalendarBridge()?.test && (
                      <button
                        className="text-button"
                        disabled={isBusy || isTesting}
                        onClick={() => void handleTestCalendar(cal)}
                        type="button"
                      >
                        {isTesting ? "Checking…" : "Test"}
                      </button>
                    )}
                    <button
                      className="text-button danger-button"
                      disabled={isBusy || isTesting}
                      onClick={() => void handleRemoveCalendar(cal)}
                      type="button"
                    >
                      Remove
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {onGoogleConnect && !googleAccount && (
        <div className="conn-mail-oauth-alt">
          <span className="conn-drawer__hint">
            {googleNeedsSetup
              ? "Google browser sign-in needs to be configured for this installation first. Calendar, Gmail and Drive share the same setup."
              : "Google sign-in is currently awaiting Google's verification for general accounts. Until approved, use CalDAV/calendar feed below or request tester access at hello@teyrin.app."}
          </span>
          <button
            className="primary-button"
            disabled={isBusy}
            onClick={() => void onGoogleConnect()}
            type="button"
          >
            {googleNeedsSetup ? "Open Google setup" : "Sign in with Google"}
          </button>
        </div>
      )}
      <details
        className="conn-oauth-details"
        open={!onGoogleConnect || undefined}
      >
        <summary>
          {onGoogleConnect
            ? "Other ways to connect (calendar feed or CalDAV)"
            : "iCloud, CalDAV or calendar feed"}
        </summary>
        <div className="conn-drawer__section">
          <div className="conn-mail-section-title">
            {hasAnyConnected ? "Add another calendar" : "Connect a calendar"}
          </div>

          <p className="conn-drawer__hint">
            {preset.hint}{" "}
            {preset.docsUrl && preset.docsLabel && (
              <a
                className="conn-drawer__link"
                href={preset.docsUrl}
                onClick={(event) => {
                  event.preventDefault();
                  if (preset.docsUrl) openSafeExternalUrl(preset.docsUrl);
                }}
                rel="noreferrer"
              >
                {preset.docsLabel}
              </a>
            )}
          </p>

          <form
            className="conn-drawer__form"
            onSubmit={(event) => void handleAddCalendar(event)}
          >
            <div className="conn-drawer__row">
              <label className="conn-drawer__field">
                <span>Calendar provider</span>
                <select
                  onChange={(event) =>
                    handleProviderChange(
                      event.target.value as PersonalCalendarProviderId,
                    )
                  }
                  value={provider}
                >
                  {PROVIDER_ORDER.map((id) => (
                    <option key={id} value={id}>
                      {CALENDAR_PRESETS[id].label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="conn-drawer__field">
                <span>Calendar label</span>
                <input
                  onChange={(event) => setLabel(event.target.value)}
                  placeholder="Personal, Work, Family…"
                  required
                  value={label}
                />
              </label>
            </div>

            <label className="conn-drawer__field">
              <span>{preset.urlLabel}</span>
              <input
                onChange={(event) => setUrl(event.target.value)}
                placeholder={preset.urlPlaceholder}
                required
                spellCheck={false}
                value={url}
              />
            </label>

            {preset.needsCredentials && (
              <div className="conn-drawer__row">
                <label className="conn-drawer__field">
                  <span>Account email / username</span>
                  <input
                    autoComplete="username"
                    onChange={(event) => setUsername(event.target.value)}
                    placeholder="you@icloud.com"
                    required
                    value={username}
                  />
                </label>
                <p className="conn-drawer__hint">
                  Teyrin asks for the app password in its secure key window when
                  you add the calendar.
                </p>
              </div>
            )}

            <div className="conn-drawer__actions">
              <button
                className="primary-button"
                disabled={isBusy || !url.trim() || !label.trim()}
                type="submit"
              >
                {isBusy ? "Saving calendar…" : "Add calendar"}
              </button>
              <button
                className="text-button"
                disabled={isBusy}
                onClick={onClose}
                type="button"
              >
                Done
              </button>
            </div>
          </form>
        </div>
      </details>
    </div>
  );
}
