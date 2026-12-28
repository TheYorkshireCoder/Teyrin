import { useState } from "react";
import type { FormEvent } from "react";

import { openSafeExternalUrl } from "../../services/use-chat-helpers";
import { errorMessage } from "../../types/app";
import { BrandLogo } from "../BrandLogos";
import type { PersonalMailProviderId } from "./connector-directory-data";
import { SECURE_STORAGE, THIS_COMPUTER } from "../../utils/platform-copy";

export interface PersonalMailAccountView {
  readonly createdAt: string;
  readonly email: string;
  readonly id: string;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly label: string;
  readonly lastError?: string;
  readonly lastVerifiedAt?: string;
  readonly provider: PersonalMailProviderId;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly status: "connected" | "error";
  readonly username: string;
}

export interface PersonalMailAddInput {
  readonly email: string;
  readonly imapHost?: string;
  readonly imapPort?: number;
  readonly label: string;
  readonly provider: PersonalMailProviderId;
  readonly smtpHost?: string;
  readonly smtpPort?: number;
  readonly username?: string;
}

export interface PersonalMailBridge {
  readonly add: (
    input: PersonalMailAddInput,
  ) => Promise<PersonalMailAccountView>;
  readonly list: () => Promise<readonly PersonalMailAccountView[]>;
  readonly remove: (
    accountId: string,
  ) => Promise<readonly PersonalMailAccountView[]>;
  readonly test?: (accountId: string) => Promise<{
    readonly error?: string;
    readonly messageCount?: number;
    readonly ok: boolean;
  }>;
}

export function getPersonalMailBridge(): PersonalMailBridge | undefined {
  const teyrin = window.teyrin as
    { readonly personalMail?: PersonalMailBridge } | undefined;
  return teyrin?.personalMail;
}

interface GoogleOAuthExtendedStatus extends GoogleOAuthConfigStatusView {
  readonly includedServices?: readonly string[];
  readonly readyForSignIn?: boolean;
  readonly setupGuidance?: string;
  readonly testingModeNotice?: string;
}

interface MailProviderPreset {
  readonly docsLabel?: string;
  readonly docsUrl?: string;
  readonly hint: string;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly label: string;
  readonly logoKey: string;
  readonly placeholderEmail: string;
  readonly smtpHost: string;
  readonly smtpPort: number;
}

const MAIL_PROVIDER_PRESETS: Readonly<
  Record<PersonalMailProviderId, MailProviderPreset>
> = {
  gmail: {
    docsLabel: "Create a Google App Password",
    docsUrl: "https://myaccount.google.com/apppasswords",
    hint: "Turn on 2-Step Verification and generate a 16-character Google App Password. Works with personal @gmail.com and Workspace accounts.",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    label: "Gmail",
    logoKey: "gmail",
    placeholderEmail: "you@gmail.com",
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
  },
  outlook_personal: {
    docsLabel: "Microsoft account security",
    docsUrl: "https://account.microsoft.com/security",
    hint: "Works directly with personal @outlook.com, @hotmail.com, and @live.com accounts — no Microsoft 365 work tenant required.",
    imapHost: "outlook.office365.com",
    imapPort: 993,
    label: "Outlook.com / Hotmail",
    logoKey: "outlook",
    placeholderEmail: "you@outlook.com",
    smtpHost: "smtp-mail.outlook.com",
    smtpPort: 587,
  },
  icloud: {
    docsLabel: "Create an Apple app-specific password",
    docsUrl: "https://appleid.apple.com/account/manage",
    hint: "Generate an app-specific password in your Apple Account under Sign-In and Security.",
    imapHost: "imap.mail.me.com",
    imapPort: 993,
    label: "iCloud Mail",
    logoKey: "icloud",
    placeholderEmail: "you@icloud.com",
    smtpHost: "smtp.mail.me.com",
    smtpPort: 587,
  },
  fastmail: {
    docsLabel: "Fastmail app passwords",
    docsUrl: "https://app.fastmail.com/settings/security/apps",
    hint: "Create an app password in Fastmail Settings → Privacy & Security → Third-party apps (IMAP + SMTP).",
    imapHost: "imap.fastmail.com",
    imapPort: 993,
    label: "Fastmail",
    logoKey: "email",
    placeholderEmail: "you@fastmail.com",
    smtpHost: "smtp.fastmail.com",
    smtpPort: 465,
  },
  imap: {
    hint: "Connect any personal or custom domain inbox using encrypted IMAPS and SMTPS/STARTTLS.",
    imapHost: "",
    imapPort: 993,
    label: "Custom IMAP/SMTP",
    logoKey: "email",
    placeholderEmail: "you@yourdomain.com",
    smtpHost: "",
    smtpPort: 587,
  },
};

const PROVIDER_ORDER: readonly PersonalMailProviderId[] = [
  "gmail",
  "outlook_personal",
  "icloud",
  "fastmail",
  "imap",
];

const GOOGLE_SERVICE_LABELS: Readonly<Record<string, string>> = {
  calendar: "Google Calendar",
  drive: "Google Drive",
  gmail: "Gmail",
};

export interface PersonalMailDrawerProps {
  readonly accounts: readonly PersonalMailAccountView[];
  readonly defaultProvider: PersonalMailProviderId;
  readonly entry: ConnectorDirectoryEntryView;
  readonly googleAccount?: ConnectionSummaryView;
  readonly googleError?: string | null;
  readonly googleOAuthStatus?: GoogleOAuthConfigStatusView | null;
  readonly isBusy: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onClose: () => void;
  readonly microsoftSignIn?: React.ReactNode;
  readonly onGoogleConnect?: () => Promise<void>;
  readonly onGoogleDisconnect?: (connectionId: string) => Promise<void>;
  readonly onGoogleOAuthSaved?: (next: GoogleOAuthConfigStatusView) => void;
  readonly onRefresh: (force?: boolean) => Promise<void>;
  readonly onStatusMessage: (message: string | null) => void;
}

export function PersonalMailDrawer({
  accounts,
  defaultProvider,
  entry,
  googleAccount,
  googleError,
  googleOAuthStatus,
  isBusy,
  onBusyChange,
  onClose,
  microsoftSignIn,
  onGoogleConnect,
  onGoogleDisconnect,
  onGoogleOAuthSaved,
  onRefresh,
  onStatusMessage,
}: PersonalMailDrawerProps) {
  const initialPreset = MAIL_PROVIDER_PRESETS[defaultProvider];
  const [provider, setProvider] =
    useState<PersonalMailProviderId>(defaultProvider);
  const [label, setLabel] = useState(
    accounts.length === 0 ? "Personal" : "Work",
  );
  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("");
  const [imapHost, setImapHost] = useState(initialPreset.imapHost);
  const [imapPort, setImapPort] = useState(String(initialPreset.imapPort));
  const [smtpHost, setSmtpHost] = useState(initialPreset.smtpHost);
  const [smtpPort, setSmtpPort] = useState(String(initialPreset.smtpPort));
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [savingImap, setSavingImap] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [googleSigningIn, setGoogleSigningIn] = useState(false);
  const [googleSheetOpen, setGoogleSheetOpen] = useState(false);
  const [googleClientId, setGoogleClientId] = useState("");
  const [savingGoogleOAuth, setSavingGoogleOAuth] = useState(false);

  const preset = MAIL_PROVIDER_PRESETS[provider];
  const extendedGoogleStatus =
    googleOAuthStatus as GoogleOAuthExtendedStatus | null;
  const googleNeedsSecret =
    extendedGoogleStatus?.readyForSignIn === false ||
    Boolean(extendedGoogleStatus?.setupGuidance);
  const includedGoogleServices = (
    extendedGoogleStatus?.includedServices &&
    extendedGoogleStatus.includedServices.length > 0
      ? extendedGoogleStatus.includedServices
      : ["gmail", "calendar", "drive"]
  ).map((svc) => GOOGLE_SERVICE_LABELS[svc] ?? svc);

  function handleProviderChange(next: PersonalMailProviderId) {
    setProvider(next);
    const nextPreset = MAIL_PROVIDER_PRESETS[next];
    setImapHost(nextPreset.imapHost);
    setImapPort(String(nextPreset.imapPort));
    setSmtpHost(nextPreset.smtpHost);
    setSmtpPort(String(nextPreset.smtpPort));
    setDrawerError(null);
  }

  async function handleGoogleProceed() {
    if (!onGoogleConnect) return;
    setGoogleSigningIn(true);
    setDrawerError(null);
    onStatusMessage(null);
    try {
      await onGoogleConnect();
      setGoogleSheetOpen(false);
    } catch (error) {
      setDrawerError(
        errorMessage(error, "Google sign-in could not be completed."),
      );
    } finally {
      setGoogleSigningIn(false);
    }
  }

  async function handleSaveGoogleOAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const configure = window.teyrin?.google?.configureOAuth;
    if (!configure || !googleClientId.trim()) return;
    setSavingGoogleOAuth(true);
    setDrawerError(null);
    onStatusMessage(null);
    try {
      const next = await configure({
        clientId: googleClientId.trim(),
        // The secret is typed in Teyrin's secure key window, not here.
        enterSecret: true,
      });
      onGoogleOAuthSaved?.(next);
      setGoogleClientId("");
      onStatusMessage(
        `Google OAuth credentials saved securely in ${SECURE_STORAGE}.`,
      );
    } catch (error) {
      setDrawerError(
        errorMessage(error, "Google OAuth credentials could not be saved."),
      );
    } finally {
      setSavingGoogleOAuth(false);
    }
  }

  async function handleAddAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const bridge = getPersonalMailBridge();
    if (!bridge?.add) {
      setDrawerError(
        "Personal email storage is not enabled in this build yet.",
      );
      return;
    }
    const trimmedEmail = email.trim();
    if (!trimmedEmail) return;
    if (provider === "imap" && (!imapHost.trim() || !smtpHost.trim())) {
      setDrawerError("Enter both your IMAP host and SMTP host.");
      return;
    }

    setSavingImap(true);
    onBusyChange(true);
    setDrawerError(null);
    onStatusMessage(null);
    try {
      const parsedImapPort = Number.parseInt(imapPort, 10);
      const parsedSmtpPort = Number.parseInt(smtpPort, 10);
      await bridge.add({
        email: trimmedEmail,
        ...(imapHost.trim() ? { imapHost: imapHost.trim() } : {}),
        ...(Number.isFinite(parsedImapPort) && parsedImapPort > 0
          ? { imapPort: parsedImapPort }
          : {}),
        label: label.trim() || "Personal",
        provider,
        ...(smtpHost.trim() ? { smtpHost: smtpHost.trim() } : {}),
        ...(Number.isFinite(parsedSmtpPort) && parsedSmtpPort > 0
          ? { smtpPort: parsedSmtpPort }
          : {}),
        ...(username.trim() ? { username: username.trim() } : {}),
      });
      setEmail("");
      setUsername("");
      setLabel("Work");
      await onRefresh(false);
      onStatusMessage(
        `${trimmedEmail} verified and saved in ${SECURE_STORAGE}.`,
      );
    } catch (error) {
      setDrawerError(
        errorMessage(
          error,
          "Could not verify or save that email account. Check your email and app password.",
        ),
      );
    } finally {
      setSavingImap(false);
      onBusyChange(false);
    }
  }

  async function handleRemoveAccount(account: PersonalMailAccountView) {
    const bridge = getPersonalMailBridge();
    if (!bridge?.remove) return;
    setRemovingId(account.id);
    onBusyChange(true);
    setDrawerError(null);
    onStatusMessage(null);
    try {
      await bridge.remove(account.id);
      await onRefresh(false);
      onStatusMessage(`Removed ${account.email}.`);
    } catch (error) {
      setDrawerError(errorMessage(error, `Could not remove ${account.email}.`));
    } finally {
      setRemovingId(null);
      onBusyChange(false);
    }
  }

  async function handleTestAccount(account: PersonalMailAccountView) {
    const bridge = getPersonalMailBridge();
    if (!bridge?.test) return;
    setTestingId(account.id);
    setDrawerError(null);
    try {
      const result = await bridge.test(account.id);
      await onRefresh(false);
      if (result.ok) {
        onStatusMessage(
          `${account.email} verified${typeof result.messageCount === "number" ? ` (${result.messageCount} messages in Inbox)` : ""}.`,
        );
      } else {
        setDrawerError(
          result.error ?? `Connection check failed for ${account.email}.`,
        );
      }
    } catch (error) {
      setDrawerError(
        errorMessage(error, `Connection check failed for ${account.email}.`),
      );
    } finally {
      setTestingId(null);
    }
  }

  const hasAnyConnected = accounts.length > 0 || Boolean(googleAccount);
  const isGmailEntry = entry.id === "gmail";
  const activeError = drawerError ?? (isGmailEntry ? googleError : null);
  const showGoogleSheet =
    googleSheetOpen || (isGmailEntry && Boolean(googleError));

  const imapFormBlock = (
    <div className="conn-drawer__section">
      {!isGmailEntry && (
        <div className="conn-mail-section-title">
          {hasAnyConnected ? "Add another account" : "Connect an email account"}
        </div>
      )}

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
        onSubmit={(event) => void handleAddAccount(event)}
      >
        <label className="conn-drawer__field">
          <span>Email provider</span>
          <select
            onChange={(event) =>
              handleProviderChange(event.target.value as PersonalMailProviderId)
            }
            value={provider}
          >
            {PROVIDER_ORDER.map((id) => (
              <option key={id} value={id}>
                {MAIL_PROVIDER_PRESETS[id].label}
              </option>
            ))}
          </select>
        </label>

        <div className="conn-drawer__row">
          <label className="conn-drawer__field">
            <span>Account label</span>
            <input
              onChange={(event) => setLabel(event.target.value)}
              placeholder="Personal, Work, Side business…"
              required
              value={label}
            />
          </label>
          <label className="conn-drawer__field">
            <span>Email address</span>
            <input
              autoComplete="email"
              onChange={(event) => setEmail(event.target.value)}
              placeholder={preset.placeholderEmail}
              required
              type="email"
              value={email}
            />
          </label>
        </div>

        <p className="conn-drawer__hint">
          When you choose Test &amp; Save Account, Teyrin opens its secure key
          window for the app password. It is stored encrypted and never shown
          here.
        </p>

        <details className="conn-oauth-details" open={provider === "imap"}>
          <summary>Advanced IMAP &amp; SMTP settings</summary>
          <div className="conn-drawer__form">
            <label className="conn-drawer__field">
              <span>Login username (optional — defaults to email)</span>
              <input
                autoComplete="off"
                onChange={(event) => setUsername(event.target.value)}
                placeholder="Leave blank to use email address"
                spellCheck={false}
                value={username}
              />
            </label>
            <div className="conn-drawer__row">
              <label className="conn-drawer__field">
                <span>IMAP host</span>
                <input
                  onChange={(event) => setImapHost(event.target.value)}
                  placeholder="imap.example.com"
                  required={provider === "imap"}
                  spellCheck={false}
                  value={imapHost}
                />
              </label>
              <label className="conn-drawer__field">
                <span>IMAP port</span>
                <input
                  inputMode="numeric"
                  onChange={(event) => setImapPort(event.target.value)}
                  placeholder="993"
                  value={imapPort}
                />
              </label>
            </div>
            <div className="conn-drawer__row">
              <label className="conn-drawer__field">
                <span>SMTP host</span>
                <input
                  onChange={(event) => setSmtpHost(event.target.value)}
                  placeholder="smtp.example.com"
                  required={provider === "imap"}
                  spellCheck={false}
                  value={smtpHost}
                />
              </label>
              <label className="conn-drawer__field">
                <span>SMTP port</span>
                <input
                  inputMode="numeric"
                  onChange={(event) => setSmtpPort(event.target.value)}
                  placeholder="465 or 587"
                  value={smtpPort}
                />
              </label>
            </div>
          </div>
        </details>

        <div className="conn-drawer__actions">
          <button
            className={isGmailEntry ? "secondary-button" : "primary-button"}
            disabled={savingImap || !email.trim()}
            type="submit"
          >
            {savingImap ? "Testing & saving…" : "Test & Save Account"}
          </button>
          <button
            className="text-button"
            disabled={savingImap}
            onClick={onClose}
            type="button"
          >
            Done
          </button>
        </div>
      </form>
    </div>
  );

  return (
    <div
      aria-label={`${entry.name} accounts`}
      className="conn-drawer conn-mail-drawer"
      role="region"
    >
      {activeError && (
        <div className="conn-alert conn-alert--danger" role="alert">
          {activeError}
        </div>
      )}

      {isGmailEntry && onGoogleConnect && !googleAccount && (
        <div className="conn-google-hero">
          <div className="conn-google-hero__head">
            <div className="conn-google-hero__copy">
              <strong className="conn-google-hero__title">
                Sign in with Google
              </strong>
              <p className="conn-drawer__hint">
                Connect Gmail, Google Calendar, and Google Drive together in one
                sign-in. Reading is automatic; drafting, sending email and
                editing calendar events follow your approval settings. You can
                untick individual permissions in Google&apos;s consent screen.
              </p>
              <p className="conn-drawer__hint">
                Note: Google is currently reviewing Teyrin for general accounts.
                If Google shows a verification block, use the App Password
                option below or contact hello@teyrin.app for tester access.
              </p>
              <div className="conn-google-services">
                {includedGoogleServices.map((service) => (
                  <span className="conn-mail-badge" key={service}>
                    {service}
                  </span>
                ))}
              </div>
              <div
                className="conn-alert"
                data-testid="google-workspace-isolation-notice"
                role="note"
              >
                <strong>
                  Google Workspace Limited Use — AI data isolation
                </strong>
                <p className="conn-drawer__hint">
                  Allowed for Gmail, Drive &amp; Calendar chats:{" "}
                  <strong>Ollama</strong> (local / offline),{" "}
                  <strong>OpenRouter</strong> (forced Zero Data Retention and
                  data collection denied; free endpoints blocked),{" "}
                  <strong>Anthropic API</strong> (commercial),{" "}
                  <strong>OpenAI API</strong> (commercial), and{" "}
                  <strong>Teyrin hosted plans</strong> (DeepInfra Zero Data
                  Retention).
                </p>
                <p className="conn-drawer__hint">
                  Blocked automatically: DeepSeek, Google Gemini BYOK API,
                  Mistral BYOK API, Alibaba Cloud, MiniMax, NVIDIA, AllModels,
                  custom generic endpoints, and consumer CLI subscriptions.
                  Google Workspace chats stay local on this computer (excluded
                  from Cloud Sync and automatic memory extraction).
                </p>
              </div>
            </div>
            <div className="conn-google-hero__cta">
              <button
                className="primary-button"
                disabled={googleSigningIn || isBusy}
                onClick={() => setGoogleSheetOpen((prev) => !prev)}
                type="button"
              >
                {googleSigningIn ? "Signing in…" : "Sign in with Google"}
              </button>
            </div>
          </div>

          {showGoogleSheet && (
            <div
              aria-label="Google sign-in confirmation and setup"
              className="conn-google-sheet"
              role="region"
            >
              <div className="conn-google-sheet__title">
                Before opening your browser
              </div>
              <p className="conn-drawer__hint">
                Teyrin will open Google in your default browser to request
                access to read{" "}
                <strong>{includedGoogleServices.join(", ")}</strong>, manage
                drafts, send mail and edit calendar events. You can decline any
                permission. Teyrin checks your approval settings before it takes
                an action and never replays a write automatically after
                reconnecting. Tokens stay encrypted in {SECURE_STORAGE}.
              </p>
              <p className="conn-drawer__hint">
                Setup steps: Browser opened → Account authorised → Tools
                discovered → First read completed.
              </p>

              {googleNeedsSecret && (
                <div className="conn-alert conn-alert--warning" role="status">
                  {extendedGoogleStatus?.setupGuidance ??
                    `Google requires a Desktop OAuth Client ID and Client Secret before browser sign-in can finish. Enter them below to store them encrypted on ${THIS_COMPUTER}.`}
                </div>
              )}

              {extendedGoogleStatus?.testingModeNotice && (
                <p className="conn-drawer__hint conn-google-sheet__notice">
                  {extendedGoogleStatus.testingModeNotice}
                </p>
              )}

              <div className="conn-drawer__actions">
                <button
                  className="primary-button"
                  disabled={googleSigningIn || isBusy || googleNeedsSecret}
                  onClick={() => void handleGoogleProceed()}
                  type="button"
                >
                  {googleSigningIn
                    ? "Waiting for Google sign-in…"
                    : "Continue to Google sign-in"}
                </button>
                <button
                  className="text-button"
                  disabled={googleSigningIn}
                  onClick={() => setGoogleSheetOpen(false)}
                  type="button"
                >
                  Cancel
                </button>
              </div>

              <details
                className="conn-oauth-details"
                open={
                  googleNeedsSecret ||
                  Boolean(googleError) ||
                  Boolean(googleOAuthStatus?.hasCustomClientId)
                }
              >
                <summary>
                  Google Desktop OAuth credentials (Client ID &amp; Secret)
                </summary>
                <form
                  className="conn-drawer__form"
                  onSubmit={(event) => void handleSaveGoogleOAuth(event)}
                >
                  <label className="conn-drawer__field">
                    <span>Google OAuth Client ID</span>
                    <input
                      autoComplete="off"
                      onChange={(event) =>
                        setGoogleClientId(event.target.value)
                      }
                      placeholder="1234567890-abc.apps.googleusercontent.com"
                      required
                      spellCheck={false}
                      value={googleClientId}
                    />
                  </label>
                  <p className="conn-drawer__hint">
                    Next, Teyrin&apos;s secure key window asks for the Client
                    Secret, so it never enters this page. It is stored encrypted
                    in {SECURE_STORAGE}.
                  </p>
                  <div className="conn-drawer__actions">
                    <button
                      className="secondary-button"
                      disabled={savingGoogleOAuth || !googleClientId.trim()}
                      type="submit"
                    >
                      {savingGoogleOAuth
                        ? "Saving…"
                        : "Save and enter Client Secret…"}
                    </button>
                  </div>
                </form>
              </details>
            </div>
          )}
        </div>
      )}

      {hasAnyConnected && (
        <div className="conn-drawer__section">
          <div className="conn-mail-section-title">Connected accounts</div>
          <ul className="conn-mail-list">
            {googleAccount && isGmailEntry && (
              <li className="conn-mail-item" key={googleAccount.connectionId}>
                <div className="conn-mail-item__main">
                  <BrandLogo logoKey="gmail" size={18} />
                  <div className="conn-mail-item__copy">
                    <div className="conn-mail-item__title">
                      <strong>{googleAccount.displayIdentity}</strong>
                      <span className="conn-mail-badge">Google OAuth</span>
                      <span className="conn-mail-badge conn-mail-badge--ok">
                        Verified
                      </span>
                    </div>
                    <span className="conn-mail-item__meta">
                      Connected for Gmail, Google Calendar, and Google Drive
                    </span>
                    <span
                      className="conn-mail-item__meta"
                      data-testid="google-workspace-isolation-connected-note"
                    >
                      Limited Use isolation active: only Ollama (local),
                      OpenRouter (Zero Data Retention), Anthropic API, OpenAI
                      API, or Teyrin hosted plans may access chats containing
                      Google Workspace data.
                    </span>
                  </div>
                </div>
                {onGoogleDisconnect && (
                  <button
                    className="text-button danger-button"
                    disabled={googleSigningIn || isBusy}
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

            {accounts.map((account) => {
              const accPreset = MAIL_PROVIDER_PRESETS[account.provider];
              const isTesting = testingId === account.id;
              const isRemoving = removingId === account.id;
              return (
                <li className="conn-mail-item" key={account.id}>
                  <div className="conn-mail-item__main">
                    <BrandLogo logoKey={accPreset.logoKey} size={18} />
                    <div className="conn-mail-item__copy">
                      <div className="conn-mail-item__title">
                        <strong>{account.email}</strong>
                        <span className="conn-mail-badge">{account.label}</span>
                        <span
                          className={
                            account.status === "error"
                              ? "conn-mail-badge conn-mail-badge--warn"
                              : "conn-mail-badge conn-mail-badge--ok"
                          }
                        >
                          {account.status === "error"
                            ? "Needs attention"
                            : "Verified"}
                        </span>
                      </div>
                      <span className="conn-mail-item__meta">
                        {accPreset.label} · {account.imapHost}
                        {account.lastError ? ` · ${account.lastError}` : ""}
                      </span>
                    </div>
                  </div>
                  <div className="conn-mail-item__actions">
                    {getPersonalMailBridge()?.test && (
                      <button
                        className="text-button"
                        disabled={savingImap || isTesting || isRemoving}
                        onClick={() => void handleTestAccount(account)}
                        type="button"
                      >
                        {isTesting ? "Checking…" : "Test"}
                      </button>
                    )}
                    <button
                      className="text-button danger-button"
                      disabled={savingImap || isTesting || isRemoving}
                      onClick={() => void handleRemoveAccount(account)}
                      type="button"
                    >
                      {isRemoving ? "Removing…" : "Remove"}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {microsoftSignIn}
      {isGmailEntry || microsoftSignIn ? (
        <details className="conn-oauth-details conn-mail-alt-section">
          <summary>Other ways to connect (App Password / IMAP)</summary>
          {imapFormBlock}
        </details>
      ) : (
        imapFormBlock
      )}
    </div>
  );
}
