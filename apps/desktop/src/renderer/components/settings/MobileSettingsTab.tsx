import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";

import { Icon } from "../../components";
import { errorMessage, relativeTimeInline } from "../../types/app";
import { Switch } from "../Switch";
import {
  ANDROID_INSTALL_COMMAND,
  ANDROID_INSTALL_SHELL,
  OS_NAME,
  THIS_COMPUTER,
} from "../../utils/platform-copy";
import { SettingRow } from "./SettingRow";

type CompanionApi = NonNullable<Window["teyrin"]>["companion"];
type CompanionStatus = Awaited<
  ReturnType<NonNullable<CompanionApi>["getStatus"]>
>;
type CompanionPairing = Awaited<
  ReturnType<NonNullable<CompanionApi>["createPairing"]>
>;

function timeLeft(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

const PHONE_APP_URL = "https://teyrin.app/download#phone";

export function MobileSettingsTab() {
  const [status, setStatus] = useState<CompanionStatus | null>(null);
  const [pairing, setPairing] = useState<CompanionPairing | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number>(0);
  const [linkNotice, setLinkNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Until the real settings arrive, "off" and "not paired" would be guesses.
  const [loaded, setLoaded] = useState(() => !window.teyrin?.companion);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [fallbackCmd, setFallbackCmd] = useState<string | null>(null);
  const [cloudSummary, setCloudSummary] = useState<{
    readonly enabled: boolean;
    readonly hasPaidPlan: boolean;
    readonly planName?: string;
  } | null>(null);
  const [includeCloudHandoff, setIncludeCloudHandoff] = useState(true);

  const loadStatus = useCallback(async () => {
    const api = window.teyrin?.companion;
    if (!api) return;
    try {
      setStatus(await api.getStatus());
    } catch (error) {
      setFeedback(
        errorMessage(error, "Your phone settings could not be loaded."),
      );
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    const cs = (
      window.teyrin as
        | {
            readonly cloudSync?: {
              readonly status: () => Promise<{
                readonly enabled: boolean;
                readonly hasPaidPlan: boolean;
                readonly planName?: string;
              }>;
            };
          }
        | undefined
    )?.cloudSync;
    if (cs) {
      void cs
        .status()
        .then((next) =>
          setCloudSummary({
            enabled: next.enabled,
            hasPaidPlan: next.hasPaidPlan,
            ...(next.planName ? { planName: next.planName } : {}),
          }),
        )
        .catch(() => undefined);
    }
  }, [loadStatus]);

  // Connecting takes a moment, so keep looking until it is through.
  useEffect(() => {
    if (status?.link !== "connecting" && status?.link !== "offline") return;
    const timer = window.setTimeout(() => void loadStatus(), 2_000);
    return () => window.clearTimeout(timer);
  }, [loadStatus, status]);

  useEffect(() => {
    if (!pairing) {
      setSecondsLeft(0);
      return;
    }
    const updateCountdown = () => {
      const remaining = Math.max(
        0,
        Math.ceil((Date.parse(pairing.expiresAt) - Date.now()) / 1000),
      );
      setSecondsLeft(remaining);
      if (remaining === 0) {
        setPairing(null);
      }
    };
    updateCountdown();
    const timer = window.setInterval(updateCountdown, 1000);
    return () => window.clearInterval(timer);
  }, [pairing]);

  async function toggleEnabled(enabled: boolean) {
    const api = window.teyrin?.companion;
    if (!api) return;
    setBusy(true);
    setFeedback(null);
    try {
      const next = await api.setConfig({ enabled });
      setStatus(next);
      if (!enabled) setPairing(null);
    } catch (error) {
      setFeedback(errorMessage(error, "That could not be changed."));
    } finally {
      setBusy(false);
    }
  }

  async function toggleKeepAwake(keepAwake: boolean) {
    const api = window.teyrin?.companion;
    if (!api) return;
    setBusy(true);
    setFeedback(null);
    try {
      setStatus(await api.setConfig({ keepAwake }));
    } catch (error) {
      setFeedback(errorMessage(error, "That could not be changed."));
    } finally {
      setBusy(false);
    }
  }

  async function toggleRunInTray(runInTray: boolean) {
    const api = window.teyrin?.companion;
    if (!api) return;
    setBusy(true);
    setFeedback(null);
    try {
      setStatus(await api.setConfig({ runInTray }));
    } catch (error) {
      setFeedback(errorMessage(error, "That could not be changed."));
    } finally {
      setBusy(false);
    }
  }

  async function toggleStartWithWindows(startWithWindows: boolean) {
    const api = window.teyrin?.companion;
    if (!api) return;
    setBusy(true);
    setFeedback(null);
    try {
      setStatus(await api.setConfig({ startWithWindows }));
    } catch (error) {
      setFeedback(errorMessage(error, "That could not be changed."));
    } finally {
      setBusy(false);
    }
  }

  function openStartupSettings() {
    const about = (
      window.teyrin as
        | {
            readonly about?: {
              readonly openStartupSettings?: () => Promise<unknown>;
            };
          }
        | undefined
    )?.about;
    void about?.openStartupSettings?.().catch(() => undefined);
  }

  async function toggleLink(linkEnabled: boolean) {
    const api = window.teyrin?.companion;
    if (!api) return;
    setBusy(true);
    setFeedback(null);
    setPairing(null);
    try {
      setStatus(await api.setConfig({ linkEnabled }));
    } catch (error) {
      setFeedback(errorMessage(error, "That could not be changed."));
    } finally {
      setBusy(false);
    }
  }

  async function setupTailscale() {
    const api = window.teyrin?.companion;
    if (!api) return;
    setBusy(true);
    setFeedback(null);
    setFallbackCmd(null);
    try {
      const res = await api.configureTailscale();
      setStatus(res.status);
      setFeedback(res.message);
      if (!res.ok) setFallbackCmd(res.serveCommand);
    } catch (error) {
      setFeedback(errorMessage(error, "Tailscale could not be set up."));
    } finally {
      setBusy(false);
    }
  }

  const canOfferCloudHandoff = Boolean(
    cloudSummary && (cloudSummary.hasPaidPlan || cloudSummary.enabled),
  );

  async function generateQr() {
    const api = window.teyrin?.companion;
    if (!api) return;
    setBusy(true);
    setFeedback(null);
    setLinkNotice(null);
    try {
      setPairing(
        await (canOfferCloudHandoff && includeCloudHandoff
          ? api.createPairing({ includeCloudHandoff: true, purpose: "qr" })
          : api.createPairing()),
      );
    } catch (error) {
      setFeedback(errorMessage(error, "The code could not be made."));
    } finally {
      setBusy(false);
    }
  }

  // A copied link has to reach the phone first, so it is a fresh one that
  // lasts longer. What happened is said beside the button that was pressed.
  async function copyPairingLink() {
    const api = window.teyrin?.companion;
    if (!api) return;
    setBusy(true);
    setLinkNotice(null);
    try {
      const next = await api.createPairing("link");
      setPairing(next);
      await navigator.clipboard.writeText(next.uri);
      setLinkNotice(
        "Copied. Send it to your phone, then in the Teyrin app press Pair without the camera and paste it. It works once, so send it only to yourself.",
      );
    } catch (error) {
      setLinkNotice(errorMessage(error, "The link could not be copied."));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(deviceId: string) {
    const api = window.teyrin?.companion;
    if (!api) return;
    setBusy(true);
    setFeedback(null);
    try {
      setStatus(await api.revokeDevice(deviceId));
      setFeedback("That phone can no longer get in.");
    } catch (error) {
      setFeedback(errorMessage(error, "That phone could not be removed."));
    } finally {
      setBusy(false);
    }
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback(`${label} copied.`);
    } catch {
      setFeedback(`Could not copy ${label.toLowerCase()}.`);
    }
  }

  const hasLink = status !== null && status.link !== "unavailable";
  const linkOn = hasLink && status.link !== "stopped";
  const shouldSuggestPhoneLinkMigration =
    hasLink && !linkOn && Boolean(status?.tailscaleServeActive);
  const tailscaleDetail = status?.tailscaleServeActive
    ? `Connected privately through ${status.tailscaleDnsName ?? "Tailscale"}.`
    : `Sign in to the free Tailscale app on ${THIS_COMPUTER} and your phone, then press Connect. Only your own devices can get in.`;
  const tailscaleBody = (
    <>
      <div className="companion-actions">
        <button
          className="secondary-button"
          disabled={busy || !status?.enabled}
          onClick={() => void setupTailscale()}
          type="button"
        >
          {hasLink ? "Connect with Tailscale" : "Connect"}
        </button>
        <button
          className="text-button"
          disabled={busy}
          onClick={() => void loadStatus()}
          type="button"
        >
          Check again
        </button>
      </div>
      {fallbackCmd && (
        <div className="companion-cmd-row">
          <code>{fallbackCmd}</code>
          <button
            className="secondary-button"
            onClick={() => void copyText(fallbackCmd, "Command")}
            type="button"
          >
            Copy
          </button>
        </div>
      )}
    </>
  );
  const activeDevices = status?.devices.filter((d) => !d.revoked) ?? [];
  const steps: readonly SetupStep[] = [
    {
      body: null,
      detail:
        "Lets your phone reach Teyrin on this computer, and nothing else.",
      done: Boolean(status?.enabled && status.running),
      title: "Turn on phone access",
    },
    {
      // Someone with a released copy has no Teyrin folder to install from.
      body: hasLink ? (
        <div className="companion-actions">
          <button
            className="secondary-button"
            onClick={() =>
              void window.teyrin
                ?.openExternal?.(PHONE_APP_URL)
                .catch(() => undefined)
            }
            type="button"
          >
            See where to get it
          </button>
        </div>
      ) : (
        <div className="companion-cmd-row">
          <code>{ANDROID_INSTALL_COMMAND}</code>
          <button
            className="secondary-button"
            onClick={() => void copyText(ANDROID_INSTALL_COMMAND, "Command")}
            type="button"
          >
            Copy
          </button>
        </div>
      ),
      detail: hasLink
        ? "Teyrin has an app for iPhone and Android."
        : `Plug in your Android phone, then run this in ${ANDROID_INSTALL_SHELL} from the Teyrin folder.`,
      done: activeDevices.length > 0,
      title: "Put the app on your phone",
    },
    {
      body: hasLink ? (
        <>
          {shouldSuggestPhoneLinkMigration && (
            <div className="callout" role="status">
              <p>
                Direct Phone Link is now available, so your phone stays
                connected without needing Tailscale turned on. Switch once and
                scan a fresh code on your phone to finish moving over.
              </p>
              <button
                className="primary-button"
                disabled={busy || !status?.enabled}
                onClick={() => void toggleLink(true)}
                type="button"
              >
                Switch to direct Phone Link
              </button>
            </div>
          )}
          <div className="companion-actions">
            <button
              className={linkOn ? "secondary-button" : "primary-button"}
              disabled={busy || !status?.enabled}
              onClick={() => void toggleLink(!linkOn)}
              type="button"
            >
              {linkOn ? "Turn off" : "Connect"}
            </button>
          </div>
          <details className="more-options">
            <summary>Use Tailscale instead</summary>
            <p>{tailscaleDetail}</p>
            {tailscaleBody}
          </details>
        </>
      ) : (
        tailscaleBody
      ),
      detail: hasLink ? linkDetail(status?.link) : tailscaleDetail,
      done: status?.link === "online" || Boolean(status?.tailscaleServeActive),
      title: "Connect them privately",
    },
    {
      body: (
        <>
          {canOfferCloudHandoff && (
            <label
              style={{
                alignItems: "flex-start",
                cursor: "pointer",
                display: "flex",
                fontSize: "0.88rem",
                gap: "8px",
                lineHeight: 1.4,
                marginBottom: "0.55rem",
              }}
            >
              <input
                checked={includeCloudHandoff}
                data-testid="companion-include-cloud-handoff"
                disabled={busy}
                onChange={(event) =>
                  setIncludeCloudHandoff(event.target.checked)
                }
                style={{ flexShrink: 0, marginTop: "2px" }}
                type="checkbox"
              />
              <span>
                Also link my {cloudSummary?.planName ?? "paid"} plan and Cloud
                Sync when scanning this QR code (includes the key that unlocks
                your synced chats)
              </span>
            </label>
          )}
          <div className="companion-actions">
            <button
              className="primary-button"
              disabled={busy || !status?.enabled || !status.running}
              onClick={() => void generateQr()}
              type="button"
            >
              {pairing ? "Show a new code" : "Show the code"}
            </button>
          </div>
          {pairing && (
            <div className="companion-qr-card">
              <svg
                aria-label="Teyrin mobile pairing QR code"
                className="companion-qr-svg"
                role="img"
                shapeRendering="crispEdges"
                viewBox={`0 0 ${pairing.qrViewBoxSize} ${pairing.qrViewBoxSize}`}
              >
                <rect className="companion-qr-bg" height="100%" width="100%" />
                <path className="companion-qr-fg" d={pairing.qrPath} />
              </svg>
              <div className="companion-qr-meta">
                <strong>Expires in {timeLeft(secondsLeft)}</strong>
                <button
                  className="secondary-button"
                  disabled={busy}
                  onClick={() => void copyPairingLink()}
                  type="button"
                >
                  Copy pairing link
                </button>
                <p className="companion-qr-note" role="status">
                  {linkNotice ??
                    "No camera? Copy the link and paste it in the app. It lasts ten minutes."}
                </p>
              </div>
            </div>
          )}
        </>
      ),
      detail: "Scan the code in the Teyrin app, or copy a link to paste there.",
      done: activeDevices.length > 0,
      title: "Pair your phone",
    },
  ];
  const next = steps.find((step) => !step.done);
  const access = (
    <Switch
      checked={status?.enabled ?? false}
      disabled={busy || !status}
      label="Phone access"
      onChange={(on) => void toggleEnabled(on)}
    />
  );

  if (!loaded) {
    return (
      <p className="route-copy" role="status">
        Loading…
      </p>
    );
  }

  return (
    <div className="settings-stack">
      {feedback && (
        <p className="memory-feedback" role="status">
          {feedback}
        </p>
      )}
      {activeDevices.length > 0 && (
        <section
          aria-labelledby="paired-devices-heading"
          className="state-card"
        >
          <SettingRow
            detail="Chats and approvals reach it privately."
            heading
            id="paired-devices-heading"
            title="Your phone"
          >
            {access}
          </SettingRow>
          <ul aria-label="Paired phones" className="setting-items">
            {activeDevices.map((device) => (
              <li key={device.deviceId}>
                <span>
                  {device.deviceName}{" "}
                  <small>
                    Last seen {relativeTimeInline(device.lastSeenAt)}
                  </small>
                </span>
                <button
                  aria-label={`Remove ${device.deviceName}`}
                  className="text-button"
                  disabled={busy}
                  onClick={() => void revoke(device.deviceId)}
                  type="button"
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <SetupList
        finished={!next}
        paired={activeDevices.length > 0}
        steps={steps.map((step, index) =>
          index === 0 ? { ...step, body: access } : step,
        )}
        next={next?.title}
      />

      <section aria-labelledby="background-heading" className="state-card">
        <SettingRow
          detail="Keep Teyrin running in the background when its window is closed."
          heading
          id="background-heading"
          title="Carry on when I close the window"
        >
          <Switch
            checked={status?.runInTray ?? true}
            disabled={busy || !status}
            label="Carry on when I close the window"
            onChange={(on) => void toggleRunInTray(on)}
          />
        </SettingRow>
        <SettingRow
          detail={
            status?.startsFromWindowsSettings
              ? "Windows controls this for apps from the Microsoft Store. Switch Teyrin on in its Startup list."
              : `Open Teyrin quietly when ${OS_NAME} starts.`
          }
          title="Start with my computer"
        >
          {status?.startsFromWindowsSettings ? (
            <button
              className="secondary-button"
              onClick={openStartupSettings}
              type="button"
            >
              Open Windows settings
            </button>
          ) : (
            <Switch
              checked={status?.startWithWindows ?? false}
              disabled={busy || !status}
              label="Start with my computer"
              onChange={(on) => void toggleStartWithWindows(on)}
            />
          )}
        </SettingRow>
        <SettingRow
          detail={`Stop ${THIS_COMPUTER} sleeping while Teyrin is open, so your phone can always reach it.`}
          title="Stay awake"
        >
          <Switch
            checked={status?.keepAwake ?? false}
            disabled={busy || !status}
            label="Stay awake"
            onChange={(on) => void toggleKeepAwake(on)}
          />
        </SettingRow>
      </section>
    </div>
  );
}

function linkDetail(link: CompanionStatus["link"] | undefined): string {
  switch (link) {
    case "online":
      return "Connected. Your phone can reach this computer from anywhere, and only your phone and this computer can read what they send. If you turn this off, phones paired this way can't connect.";
    case "connecting":
      return "Connecting…";
    case "offline":
      return "Can't connect right now. Teyrin keeps trying, so check that this computer is online.";
    default:
      return "Lets your phone reach this computer from anywhere, free and without an account. Everything is encrypted between the two, so Teyrin can't read it.";
  }
}

interface SetupStep {
  readonly body: ReactNode;
  readonly detail: string;
  readonly done: boolean;
  readonly title: string;
}

/** Setting up a phone, one step at a time. */
function SetupList({
  finished,
  next,
  paired,
  steps,
}: {
  readonly finished: boolean;
  readonly next: string | undefined;
  readonly paired: boolean;
  readonly steps: readonly SetupStep[];
}) {
  const [opened, setOpened] = useState<string | null>(null);
  const current = opened ?? next;
  const list = (
    <ol aria-label="Phone setup steps" className="setup-steps">
      {steps.map((step, index) => {
        const open = step.title === current;
        return (
          <li data-done={step.done || undefined} key={step.title}>
            <button
              aria-expanded={open}
              onClick={() => setOpened(step.title)}
              type="button"
            >
              <span aria-hidden="true" className="setup-steps__mark">
                {step.done ? <Icon name="check" /> : index + 1}
              </span>
              <strong>{step.title}</strong>
              <span className="sr-only">
                {step.done ? " (done)" : " (to do)"}
              </span>
            </button>
            {open && (
              <div className="setup-steps__body">
                <p>{step.detail}</p>
                {step.body}
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
  if (paired) {
    return (
      <details className="more-options" open={!finished || undefined}>
        <summary>
          {finished ? "Set up another phone" : "Finish setting up"}
        </summary>
        {list}
      </details>
    );
  }
  return (
    <section aria-labelledby="mobile-setup-heading" className="state-card">
      <SettingRow
        detail="Chat with Teyrin and approve things from your phone."
        heading
        id="mobile-setup-heading"
        title="Use Teyrin on your phone"
      />
      {list}
    </section>
  );
}
