import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Icon } from "../components";
import { ComputerControlSettingsCard } from "./settings/ComputerControlSettingsCard";
import { errorMessage } from "../types/app";
import { THIS_COMPUTER } from "../utils/platform-copy";

type OnboardingStep = "ai" | "capabilities";
type BrowserPlace = "chrome" | "pane" | "window";

const ONBOARDING_BROWSER_PLACES: readonly {
  readonly detail: string;
  readonly label: string;
  readonly place: BrowserPlace;
}[] = [
  {
    detail:
      "Opens beside your chat. Works straight away with nothing else to install.",
    label: "Inside Teyrin (recommended)",
    place: "pane",
  },
  {
    detail: "Opens a separate browser window dedicated to Teyrin.",
    label: "Separate window",
    place: "window",
  },
  {
    detail:
      "Connects to your own Chrome via the extension so you can use existing sign-ins.",
    label: "Your own Chrome",
    place: "chrome",
  },
];

export interface FirstLaunchOnboardingProps {
  readonly initialState: OnboardingStateView;
  readonly onCompleted: () => void | Promise<void>;
  readonly onDismissed: () => void;
  /** Leaves setup for the screen where an API key is added. */
  readonly onUseApiKey: () => void;
  /** Opens the labelled offline synthetic quote comparison example. */
  readonly onTryExample?: () => void;
  /** Leaves setup for the About page showing Teyrin Plus & Pro. */
  readonly onViewPlans?: () => void;
}

const isReady = (entry: OnboardingProviderCardView): boolean =>
  entry.installed && entry.authStatus === "authenticated";

export function FirstLaunchOnboarding({
  initialState,
  onCompleted,
  onDismissed,
  onTryExample,
  onUseApiKey,
  onViewPlans,
}: FirstLaunchOnboardingProps) {
  const [state, setState] = useState<OnboardingStateView>(initialState);
  const [approvedIds, setApprovedIds] = useState<readonly string[]>(() =>
    initialState.providers
      .filter((entry) => entry.approved)
      .map((entry) => entry.id),
  );
  const [confidentialIds, setConfidentialIds] = useState<readonly string[]>(
    () =>
      initialState.completed
        ? initialState.providers
            .filter(
              (entry) => entry.confidentialAllowed && entry.kind !== "local",
            )
            .map((entry) => entry.id)
        : initialState.providers
            .filter(
              (entry) =>
                entry.approved &&
                entry.installed &&
                entry.authStatus === "authenticated" &&
                entry.kind !== "local",
            )
            .map((entry) => entry.id),
  );
  const [refreshing, setRefreshing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [step, setStep] = useState<OnboardingStep>("ai");
  const [signingIn, setSigningIn] = useState(false);
  const [browserPlace, setBrowserPlace] = useState<BrowserPlace>("pane");
  const [browserSaving, setBrowserSaving] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  /** The account being signed in to, or fetched, in another window. */
  const [waitingFor, setWaitingFor] = useState<string | null>(null);

  useEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    const previous = document.activeElement;
    panel.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus();
    };
  }, []);

  useEffect(() => {
    dialog.current?.focus();
  }, [step]);

  useEffect(() => {
    setState(initialState);
  }, [initialState]);

  useEffect(() => {
    if (step !== "capabilities") return;
    const browserApi = (
      window.teyrin as
        | {
            readonly browserControl?: {
              readonly getSettings?: () => Promise<{
                readonly place: BrowserPlace;
              }>;
            };
          }
        | undefined
    )?.browserControl;
    void browserApi
      ?.getSettings?.()
      .then((loaded) => setBrowserPlace(loaded.place))
      .catch(() => undefined);
  }, [step]);

  async function selectBrowserPlace(place: BrowserPlace) {
    setBrowserPlace(place);
    const browserApi = (
      window.teyrin as
        | {
            readonly browserControl?: {
              readonly setSettings?: (next: {
                readonly place: BrowserPlace;
              }) => Promise<{ readonly place: BrowserPlace }>;
            };
          }
        | undefined
    )?.browserControl;
    if (!browserApi?.setSettings) return;
    setBrowserSaving(true);
    try {
      const saved = await browserApi.setSettings({ place });
      setBrowserPlace(saved.place);
    } catch {
      // Keep UI responsive even if bridge is unavailable in preview mode.
    } finally {
      setBrowserSaving(false);
    }
  }

  // Coming back from signing in shows the result without a button to press.
  const checkAgain = useEffectEvent(() => void handleRefresh());
  useEffect(() => {
    if (!waitingFor) return undefined;
    window.addEventListener("focus", checkAgain);
    return () => window.removeEventListener("focus", checkAgain);
  }, [waitingFor]);

  function toggleProvider(providerId: string) {
    setErrorText(null);
    setApprovedIds((prev) =>
      prev.includes(providerId)
        ? prev.filter((id) => id !== providerId)
        : [...prev, providerId],
    );
  }

  function toggleConfidential(providerId: string) {
    setErrorText(null);
    setConfidentialIds((prev) =>
      prev.includes(providerId)
        ? prev.filter((id) => id !== providerId)
        : [...prev, providerId],
    );
  }

  async function handleRefresh() {
    const refreshFn = window.teyrin?.onboarding?.refresh;
    if (!refreshFn || refreshing) return;
    setRefreshing(true);
    setErrorText(null);
    try {
      const priorReadyIds = new Set(
        state.providers
          .filter(
            (entry) => entry.installed && entry.authStatus === "authenticated",
          )
          .map((entry) => entry.id),
      );
      const next = await refreshFn();
      setState(next);
      const newlyReady = next.providers
        .filter(
          (entry) =>
            !priorReadyIds.has(entry.id) &&
            entry.installed &&
            entry.authStatus === "authenticated",
        )
        .map((entry) => entry.id);
      const validIds = new Set(next.providers.map((entry) => entry.id));
      setApprovedIds((prev) => [
        ...prev.filter((id) => validIds.has(id)),
        ...newlyReady.filter((id) => !prev.includes(id)),
      ]);
      const newlyReadyCloud = next.providers
        .filter(
          (entry) => newlyReady.includes(entry.id) && entry.kind !== "local",
        )
        .map((entry) => entry.id);
      setConfidentialIds((prev) => [
        ...prev.filter((id) => validIds.has(id)),
        ...newlyReadyCloud.filter((id) => !prev.includes(id)),
      ]);
    } catch (error) {
      setErrorText(
        errorMessage(error, "Could not refresh installed subscriptions."),
      );
    } finally {
      setRefreshing(false);
    }
  }

  async function handleComplete() {
    const completeFn = window.teyrin?.onboarding?.complete;
    if (!completeFn) return;
    setSubmitting(true);
    setErrorText(null);
    try {
      await completeFn({
        approvedProviders: approvedIds,
        confidentialCloudProviders: confidentialIds.filter((id) =>
          approvedIds.includes(id),
        ),
        dismiss: false,
      });
      await onCompleted();
    } catch (error) {
      setErrorText(
        errorMessage(error, "Could not save your provider selections."),
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function connect(provider: OnboardingProviderCardView) {
    setErrorText(null);
    try {
      if (provider.canSignIn) {
        await window.teyrin?.onboarding?.signIn?.(provider.id);
      } else if (provider.getUrl) {
        await window.teyrin?.openExternal?.(provider.getUrl);
      }
      setWaitingFor(provider.id);
    } catch (error) {
      setErrorText(errorMessage(error, "That could not be opened."));
    }
  }

  async function handleSkip(then: () => void = onDismissed) {
    const completeFn = window.teyrin?.onboarding?.complete;
    if (!completeFn) {
      then();
      return;
    }
    setSubmitting(true);
    setErrorText(null);
    try {
      // Unticking an account is a no, whichever way someone leaves this screen.
      // With nothing unticked there is nothing to save yet.
      const turnedDown = ready.some((entry) => !approvedIds.includes(entry.id));
      await completeFn(
        turnedDown
          ? {
              approvedProviders: approvedIds,
              confidentialCloudProviders: confidentialIds.filter((id) =>
                approvedIds.includes(id),
              ),
              dismiss: false,
            }
          : { dismiss: true },
      );
      // The model list still shows what was just turned down.
      if (turnedDown) await onCompleted();
      then();
    } catch (error) {
      setErrorText(errorMessage(error, "Could not skip setup."));
    } finally {
      setSubmitting(false);
    }
  }

  const chosen = approvedIds.length > 0;
  const ready = state.providers.filter(isReady);
  const notReady = state.providers.filter((entry) => !isReady(entry));
  const confidentialEligibleProviders = ready.filter(
    (entry) => entry.kind !== "local",
  );
  const confidentialCount = confidentialEligibleProviders.filter(
    (entry) =>
      approvedIds.includes(entry.id) && confidentialIds.includes(entry.id),
  ).length;

  const passkeys = (
    window.teyrin as
      | {
          readonly subscription?: {
            readonly passkeyCancel?: () => Promise<unknown>;
            readonly passkeySignIn?: () => Promise<unknown>;
          };
        }
      | undefined
  )?.subscription;

  /** Somebody with a plan already gets it, and their chats, straight away. */
  async function signInToPlan() {
    if (!passkeys?.passkeySignIn) return;
    setSubmitting(true);
    setSigningIn(true);
    setErrorText(null);
    try {
      await passkeys.passkeySignIn();
      await window.teyrin?.onboarding?.complete?.({
        approvedProviders: approvedIds,
        confidentialCloudProviders: confidentialIds.filter((id) =>
          approvedIds.includes(id),
        ),
        dismiss: false,
      });
      await onCompleted();
    } catch (error) {
      setErrorText(errorMessage(error, "Could not sign in. Try again."));
    } finally {
      setSigningIn(false);
      setSubmitting(false);
    }
  }

  async function startWithFreeModels() {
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
    setSubmitting(true);
    setErrorText(null);
    try {
      await sub.setFreeModels(true);
      await window.teyrin?.onboarding?.complete?.({
        approvedProviders: approvedIds,
        confidentialCloudProviders: confidentialIds.filter((id) =>
          approvedIds.includes(id),
        ),
        dismiss: false,
      });
      await onCompleted();
    } catch (error) {
      setErrorText(
        errorMessage(error, "Could not start free models right now."),
      );
    } finally {
      setSubmitting(false);
    }
  }

  const connectList = (
    <ul className="onboarding-provider-list">
      <li className="onboarding-provider onboarding-provider--guide">
        <div className="onboarding-provider__top">
          <span className="onboarding-provider__name">
            <strong>Three easy ways to start</strong>
            <span className="onboarding-provider__summary">
              <strong>Try now:</strong> Teyrin hosted free starter (zero data
              retention, £0 to start). <strong>Use a model I have:</strong>{" "}
              connect an existing AI plan or API key (billed by your provider).{" "}
              <strong>Run locally:</strong> use Ollama on {THIS_COMPUTER} (data
              stays on this machine, free).
            </span>
          </span>
        </div>
      </li>
      {state.billingAvailable && !state.hasTeyrinPlan && (
        <li className="onboarding-provider">
          <div className="onboarding-provider__top">
            <span className="onboarding-provider__name">
              <strong>Teyrin Hosted AI (Free Starter, Plus &amp; Pro)</strong>
              <span className="onboarding-provider__summary">
                Start immediately with no API key or card using the free starter
                model, or choose Plus (£12/mo) or Pro (£30/mo) with zero data
                retention.
              </span>
            </span>
            <div className="action-row">
              <button
                className="primary-button"
                disabled={submitting}
                onClick={() => void startWithFreeModels()}
                type="button"
              >
                Start free
              </button>
              {onViewPlans && (
                <button
                  className="secondary-button"
                  disabled={submitting}
                  onClick={() => void handleSkip(onViewPlans)}
                  type="button"
                >
                  See Plus &amp; Pro
                </button>
              )}
            </div>
          </div>
        </li>
      )}
      {notReady.map((provider) => (
        <li className="onboarding-provider" key={provider.id}>
          <div className="onboarding-provider__top">
            <span className="onboarding-provider__name">
              <strong>{provider.displayName}</strong>
              <span className="onboarding-provider__summary">
                {waitingFor === provider.id
                  ? refreshing
                    ? "Checking…"
                    : "Finish in the window that opened, then come back here."
                  : provider.kind === "local"
                    ? `Free and private. Runs on ${THIS_COMPUTER}, with no account.`
                    : provider.installed
                      ? "Installed. It only needs you to sign in."
                      : "Use a plan you already pay for. Get its free app first."}
              </span>
            </span>
            {(provider.canSignIn || provider.getUrl) && (
              <button
                aria-label={`${provider.canSignIn ? "Sign in to" : "Get"} ${provider.displayName}`}
                className="secondary-button"
                disabled={submitting}
                onClick={() => void connect(provider)}
                type="button"
              >
                {provider.canSignIn ? "Sign in" : "Get it"}
              </button>
            )}
          </div>
          {provider.installed && !provider.canSignIn && (
            <p className="onboarding-provider__hint">{provider.loginHint}</p>
          )}
        </li>
      ))}
      <li className="onboarding-provider">
        <div className="onboarding-provider__top">
          <span className="onboarding-provider__name">
            <strong>An API key</strong>
            <span className="onboarding-provider__summary">
              Pay for what you use with OpenAI, Anthropic, Google, OpenRouter
              and others.
            </span>
          </span>
          <button
            className="secondary-button"
            disabled={submitting}
            onClick={() => void handleSkip(onUseApiKey)}
            type="button"
          >
            Add a key
          </button>
        </div>
      </li>
    </ul>
  );

  return (
    <div
      aria-labelledby="first-launch-onboarding-title"
      aria-modal="true"
      className="onboarding-backdrop"
      ref={dialog}
      role="dialog"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !submitting) {
          event.preventDefault();
          void handleSkip();
        }
        if (event.key !== "Tab") return;
        const focusable = [
          ...event.currentTarget.querySelectorAll<HTMLElement>(
            'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]',
          ),
        ].filter((element) => element.getClientRects().length > 0);
        const first = focusable[0];
        const last = focusable.at(-1);
        const active = document.activeElement;
        if (
          !focusable.includes(active as HTMLElement) ||
          (event.shiftKey ? active === first : active === last)
        ) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }}
    >
      <div className="onboarding-card">
        <div className="onboarding-card__header">
          <div>
            <p className="onboarding-card__eyebrow">
              Welcome to Teyrin · Step {step === "ai" ? "1" : "2"} of 2
            </p>
            <h1 id="first-launch-onboarding-title">
              {step === "capabilities"
                ? "Browser & computer setup (optional)"
                : ready.length > 0
                  ? "You’re ready to go"
                  : "Choose an AI to get started"}
            </h1>
            <p className="onboarding-card__subtitle">
              {step === "capabilities" ? (
                <>
                  Turn on optional browser and desktop control now so you never
                  have to hunt through Settings later. Every consequential
                  action asks first, and you can change these any time.
                </>
              ) : ready.length > 0 &&
                ready.every((it) => it.kind === "local") ? (
                <>
                  Teyrin found AI models on {THIS_COMPUTER}. They are free and
                  private, but slower than a paid plan. You can connect one of
                  those below.
                </>
              ) : ready.length > 0 ? (
                <>
                  Teyrin found {ready.length}{" "}
                  {ready.length === 1 ? "AI account" : "AI accounts"} already
                  signed in on {THIS_COMPUTER}. Untick any you don&apos;t want
                  it to use.
                </>
              ) : (
                <>
                  Teyrin works with the AI you choose. Pick any one of these;
                  you can add more later.
                </>
              )}
            </p>
          </div>
          <button
            className="secondary-button"
            disabled={refreshing || submitting}
            onClick={() => void handleRefresh()}
            type="button"
          >
            <Icon name="refresh" />
            {refreshing ? "Checking…" : "Check again"}
          </button>
        </div>

        {step === "capabilities" ? (
          <div
            data-testid="onboarding-capabilities-step"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "0.85rem",
            }}
          >
            <section className="state-card">
              <div style={{ marginBottom: "0.5rem" }}>
                <h2 style={{ fontSize: "1rem", margin: 0 }}>
                  1. Browser control
                </h2>
                <p
                  className="muted"
                  style={{ fontSize: "0.88rem", margin: "0.2rem 0 0" }}
                >
                  Choose where Teyrin opens pages when researching or filling
                  forms for you.
                </p>
              </div>
              <div
                aria-label="Browser control mode"
                role="radiogroup"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.45rem",
                }}
              >
                {ONBOARDING_BROWSER_PLACES.map((option) => (
                  <label
                    key={option.place}
                    style={{
                      alignItems: "flex-start",
                      border:
                        browserPlace === option.place
                          ? "1px solid var(--teyrin-accent)"
                          : "1px solid var(--teyrin-border)",
                      borderRadius: "10px",
                      cursor: "pointer",
                      display: "flex",
                      gap: "0.6rem",
                      padding: "0.6rem 0.75rem",
                    }}
                  >
                    <input
                      checked={browserPlace === option.place}
                      disabled={browserSaving}
                      name="onboarding-browser-place"
                      onChange={() => void selectBrowserPlace(option.place)}
                      type="radio"
                    />
                    <span>
                      <strong>{option.label}</strong>
                      <span
                        className="muted"
                        style={{ display: "block", fontSize: "0.84rem" }}
                      >
                        {option.detail}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </section>
            <ComputerControlSettingsCard />
          </div>
        ) : (
          <>
            {ready.length > 0 ? (
              <>
                <ul className="onboarding-provider-list">
                  {ready.map((provider) => (
                    <li
                      className="onboarding-provider onboarding-provider--ready"
                      key={provider.id}
                    >
                      <div className="onboarding-provider__top">
                        <label className="onboarding-provider__select">
                          <input
                            aria-label={`Use ${provider.displayName}`}
                            checked={approvedIds.includes(provider.id)}
                            disabled={submitting}
                            onChange={() => toggleProvider(provider.id)}
                            type="checkbox"
                          />
                          <span>
                            <strong>{provider.displayName}</strong>
                            <span className="onboarding-provider__summary">
                              {provider.kind === "local"
                                ? provider.authSummary
                                : provider.id === "codex-cli"
                                  ? "Uses the plan you already pay for. Also makes pictures."
                                  : "Uses the plan you already pay for."}
                            </span>
                          </span>
                        </label>
                        <span className="pill pill--success">
                          {provider.statusLabel}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
                <details className="settings-advanced">
                  <summary>Connect another AI</summary>
                  {connectList}
                </details>
              </>
            ) : (
              connectList
            )}

            {step === "ai" && confidentialEligibleProviders.length > 0 && (
              <details className="settings-advanced onboarding-privacy-details">
                <summary>
                  {confidentialCount > 0
                    ? `Confidential files: allowed for ${confidentialCount} of these`
                    : "Confidential files: kept on this computer"}
                </summary>
                <div className="onboarding-privacy-details__list">
                  {confidentialEligibleProviders.map((provider) => {
                    const checked = approvedIds.includes(provider.id);
                    const confidentialChecked = confidentialIds.includes(
                      provider.id,
                    );
                    return (
                      <label
                        className="onboarding-provider__confidential"
                        key={provider.id}
                      >
                        <input
                          aria-label={`Allow confidential files via ${provider.displayName}`}
                          checked={confidentialChecked}
                          disabled={!checked || submitting}
                          onChange={() => toggleConfidential(provider.id)}
                          type="checkbox"
                        />
                        <span>
                          Allow confidential work to be sent to{" "}
                          {provider.displayName}. Untick to keep it on this
                          computer. Passwords and other restricted material
                          never leave it either way.
                        </span>
                      </label>
                    );
                  })}
                </div>
              </details>
            )}
          </>
        )}

        {step === "ai" && (
          <>
            {state.billingAvailable &&
              !state.hasTeyrinPlan &&
              passkeys?.passkeySignIn && (
                <div
                  style={{
                    alignItems: "center",
                    display: "flex",
                    flexWrap: "wrap",
                    gap: "0.75rem",
                    justifyContent: "space-between",
                  }}
                >
                  <span className="muted" style={{ fontSize: "0.86rem" }}>
                    {signingIn
                      ? "Finish in your browser. Teyrin carries on by itself."
                      : "Already have a Teyrin plan? Your chats come too."}
                  </span>
                  <button
                    className="secondary-button"
                    disabled={submitting && !signingIn}
                    onClick={() =>
                      void (signingIn
                        ? passkeys.passkeyCancel?.()
                        : signInToPlan())
                    }
                    type="button"
                  >
                    {signingIn ? "Cancel" : "Sign in with a passkey"}
                  </button>
                </div>
              )}
            <div className="onboarding-safety-note">
              Teyrin always asks before it buys anything or deletes your files.
              Background checks stay paused until you turn them on in
              Automations.
            </div>

            <div
              style={{
                alignItems: "center",
                display: "flex",
                flexWrap: "wrap",
                gap: "0.75rem",
                justifyContent: "space-between",
              }}
            >
              <span className="muted" style={{ fontSize: "0.86rem" }}>
                Want browser &amp; computer control ready straight away?
              </span>
              <button
                className="secondary-button"
                data-testid="onboarding-open-capabilities"
                disabled={submitting}
                onClick={() => setStep("capabilities")}
                type="button"
              >
                Set up browser &amp; computer control
              </button>
            </div>
          </>
        )}

        {errorText && (
          <p className="memory-feedback" role="alert">
            {errorText}
          </p>
        )}

        <div className="onboarding-card__footer">
          {step === "capabilities" && (
            <button
              className="secondary-button"
              disabled={submitting}
              onClick={() => setStep("ai")}
              type="button"
            >
              Back to AI setup
            </button>
          )}
          {step === "ai" && onTryExample && (
            <button
              className="text-button"
              disabled={submitting}
              onClick={() => void handleSkip(onTryExample)}
              type="button"
            >
              Try an offline example
            </button>
          )}
          {step === "ai" && chosen && (
            <button
              className="text-button"
              disabled={submitting}
              onClick={() => void handleSkip()}
              type="button"
            >
              Set up later
            </button>
          )}
          <button
            // With no AI yet, connecting one above is the way forward.
            className={
              chosen || step === "capabilities"
                ? "primary-button"
                : "secondary-button"
            }
            disabled={submitting || refreshing}
            // Only complete onboarding when at least one provider stays ticked.
            onClick={() => void (chosen ? handleComplete() : handleSkip())}
            type="button"
          >
            {submitting
              ? "Setting up…"
              : chosen || step === "capabilities"
                ? "Start using Teyrin"
                : "Look around first"}
          </button>
        </div>
      </div>
    </div>
  );
}
