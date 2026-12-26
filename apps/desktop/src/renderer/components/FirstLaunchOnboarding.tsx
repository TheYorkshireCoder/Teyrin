import { useEffect, useEffectEvent, useState } from "react";

import { Icon } from "../components";
import { errorMessage } from "../types/app";
import { THIS_COMPUTER } from "../utils/platform-copy";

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
  /** The account being signed in to, or fetched, in another window. */
  const [waitingFor, setWaitingFor] = useState<string | null>(null);

  useEffect(() => {
    setState(initialState);
  }, [initialState]);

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
      await completeFn({ dismiss: true });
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
      {state.billingAvailable && !state.hasTeyrinPlan && (
        <li className="onboarding-provider">
          <div className="onboarding-provider__top">
            <span className="onboarding-provider__name">
              <strong>Teyrin Free Models</strong>
              <span className="onboarding-provider__summary">
                Start immediately with no API key or card. Zero data retention,
                daily fair-use limit.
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
                  View Plus &amp; Pro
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
      role="dialog"
    >
      <div className="onboarding-card">
        <div className="onboarding-card__header">
          <div>
            <p className="onboarding-card__eyebrow">Welcome to Teyrin</p>
            <h1 id="first-launch-onboarding-title">
              {ready.length > 0
                ? "You’re ready to go"
                : "Choose an AI to get started"}
            </h1>
            <p className="onboarding-card__subtitle">
              {ready.length > 0 && ready.every((it) => it.kind === "local") ? (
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
                          {provider.authSummary}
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

        {confidentialEligibleProviders.length > 0 && (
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
                      computer. Passwords and other restricted material never
                      leave it either way.
                    </span>
                  </label>
                );
              })}
            </div>
          </details>
        )}

        <div className="onboarding-safety-note">
          Teyrin always asks before it buys anything or deletes your files.
          Background checks stay paused until you turn them on in Automations.
        </div>

        {errorText && (
          <p className="memory-feedback" role="alert">
            {errorText}
          </p>
        )}

        <div className="onboarding-card__footer">
          {onTryExample && (
            <button
              className="text-button"
              disabled={submitting}
              onClick={() => void handleSkip(onTryExample)}
              type="button"
            >
              Try an offline example
            </button>
          )}
          {chosen && (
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
            className="primary-button"
            disabled={submitting || refreshing}
            // Only complete onboarding when at least one provider stays ticked.
            onClick={() => void (chosen ? handleComplete() : handleSkip())}
            type="button"
          >
            {submitting
              ? "Setting up…"
              : chosen
                ? "Start using Teyrin"
                : "Look around first"}
          </button>
        </div>
      </div>
    </div>
  );
}
