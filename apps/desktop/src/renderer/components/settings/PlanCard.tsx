import { useCallback, useEffect, useState } from "react";

import { errorMessage, formatUsd } from "../../types/app";
import {
  formatRegionalDate,
  formatRegionalTime,
  useRegionalPreferences,
} from "../../utils/regional";
import { Choice } from "../Choice";
import { BrowserWait, PasskeyRows, type PasskeyBridge } from "./PasskeyRows";
import { PLAN_COVERS, PlanExtrasNotice, STAYS_HERE } from "./PlanExtrasNotice";
import { PlanUsageRow } from "./PlanUsageRow";
import { SettingRow } from "./SettingRow";

type BillingInterval = "annual" | "monthly";
type PaidPlanId = "business" | "cloud_sync" | "pro" | "professional";

interface PlanView {
  readonly available: boolean;
  readonly freeModelsEnabled?: boolean;
  readonly paidThrough?: number;
  readonly planId?:
    "business" | "cloud_sync" | "personal" | "pro" | "professional";
  readonly planName: string;
  readonly seats?: number;
  readonly state: "active" | "ended" | "grace" | "none" | "waiting";
}

interface PlanCatalogEntry {
  readonly computersPerSeat: number;
  readonly id: PaidPlanId;
  readonly intervals: readonly BillingInterval[];
  readonly maxSeats: number;
  readonly models: readonly string[];
  readonly name: string;
  readonly summary: string;
}

interface PlanCatalog {
  readonly freeModels: readonly string[];
  readonly freeModelsAvailable: boolean;
  readonly plans: readonly PlanCatalogEntry[];
  readonly topUpAvailable: boolean;
}

interface PlanBridge extends PasskeyBridge {
  readonly passkeySignIn?: () => Promise<PlanView>;
  readonly activate: (code: string) => Promise<PlanView>;
  /** `copied` when the code is on the clipboard, as it opens synced chats. */
  readonly addComputer: (options?: { readonly mine?: boolean }) => Promise<{
    readonly code?: string;
    readonly copied?: boolean;
    readonly expiresAt: number;
  }>;
  readonly billing: () => Promise<unknown>;
  readonly plans?: () => Promise<PlanCatalog>;
  readonly refresh: () => Promise<PlanView>;
  readonly removeComputer: () => Promise<PlanView>;
  readonly setFreeModels?: (enabled: boolean) => Promise<PlanView>;
  readonly status: () => Promise<PlanView>;
  readonly subscribe: (input: {
    readonly interval?: BillingInterval;
    readonly plan: PaidPlanId;
    readonly seats: number;
    readonly startFresh?: boolean;
  }) => Promise<PlanView>;
  readonly topUp?: () => Promise<unknown>;
  readonly setTopUpConsent?: (input: {
    readonly capUsd: number;
    readonly ttlMs?: number;
  }) => Promise<{
    readonly capMicroUsd: number;
    readonly consentId: string;
    readonly expiresAt: number;
  }>;
  readonly clearTopUpConsent?: () => Promise<unknown>;
  readonly getTopUpConsent?: () => Promise<{
    readonly capMicroUsd: number;
    readonly consentId: string;
    readonly expiresAt: number;
  } | null>;
}

const FALLBACK_CATALOG_PLANS: readonly PlanCatalogEntry[] = [
  {
    computersPerSeat: 3,
    id: "cloud_sync",
    intervals: ["monthly"],
    maxSeats: 1,
    models: [],
    name: "Cloud Sync",
    summary:
      "Encrypted sync across up to 3 computers, 30-day automatic backups (30 daily + 5 manual), phone link, and the included daily free model (fair-use daily limit).",
  },
  {
    computersPerSeat: 3,
    id: "professional",
    intervals: ["monthly"],
    maxSeats: 1,
    models: [],
    name: "Plus",
    summary:
      "Everyday zero-retention AI included, encrypted sync across up to 3 computers, 30-day automatic backups (30 daily + 5 manual), plus daily free overflow (fair-use daily limit).",
  },
  {
    computersPerSeat: 5,
    id: "pro",
    intervals: ["monthly"],
    maxSeats: 1,
    models: [],
    name: "Pro",
    summary:
      "More than 3× the monthly AI allowance, encrypted sync across up to 5 computers, 1-year backup history (30 daily + 12 monthly + 10 manual), plus daily free overflow (fair-use daily limit).",
  },
];

function planBridge(): PlanBridge | undefined {
  return (window.teyrin as { readonly subscription?: PlanBridge } | undefined)
    ?.subscription;
}

interface PlanCloudSyncStatus {
  readonly chatsOnAnotherDevice?: boolean;
  readonly enabled: boolean;
  readonly manuallyDisabled?: boolean;
  readonly planAgreed?: boolean;
  readonly syncProviderKeys?: boolean;
}

interface PlanCloudSyncBridge {
  readonly onUpdated?: (listener: () => void) => () => void;
  readonly setupNew?: () => Promise<{ readonly status: PlanCloudSyncStatus }>;
  readonly status: () => Promise<PlanCloudSyncStatus>;
}

function cloudSyncBridge(): PlanCloudSyncBridge | undefined {
  return (
    window.teyrin as { readonly cloudSync?: PlanCloudSyncBridge } | undefined
  )?.cloudSync;
}

function describe(view: PlanView): string {
  const date = view.paidThrough
    ? formatRegionalDate(new Date(view.paidThrough), undefined, {
        dateStyle: "long",
      })
    : "";
  switch (view.state) {
    case "active":
      return `Paid until ${date}.${(view.seats ?? 1) > 1 ? ` ${view.seats} seats.` : ""}`;
    case "grace":
      return `The last payment covered up to ${date}. Check your payment details in Manage billing.`;
    case "ended":
      return `Your paid plan ended after ${date}. Everything on this computer still works.`;
    case "waiting":
      return "Finish the payment in your browser, then select Check payment.";
    default:
      return "The complete desktop application, with your own API keys, local models or optional free models.";
  }
}

function syncDetail(status: PlanCloudSyncStatus | null): string {
  if (!status) return "Checking…";
  if (status.enabled) {
    return `On. Your chats, projects and memories are kept in step and backed up every day.${status.syncProviderKeys ? " Your AI model keys work on all your devices." : ""}`;
  }
  return status.manuallyDisabled
    ? "Off on this computer, because you turned it off."
    : "Getting your devices in step. This usually takes a few seconds.";
}

/** Shown only in a build that has a billing service. */
export function PlanCard({
  autoLoadPlans = false,
  onOpenCloudSync,
  onPlanChanged,
}: {
  readonly autoLoadPlans?: boolean;
  readonly onOpenCloudSync?: () => void;
  readonly onPlanChanged?: () => void;
}) {
  useRegionalPreferences();
  const bridge = planBridge();
  const [view, setView] = useState<PlanView | null>(null);
  const [catalog, setCatalog] = useState<PlanCatalog | null>(null);
  const [plansRequested, setPlansRequested] = useState(autoLoadPlans);
  const [interval, setInterval] = useState<BillingInterval>("monthly");
  const [busy, setBusy] = useState(false);
  const [inBrowser, setInBrowser] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeIsGood, setNoticeIsGood] = useState(false);
  const [freshSubscribeOffer, setFreshSubscribeOffer] = useState<{
    readonly interval?: BillingInterval;
    readonly plan: PaidPlanId;
    readonly seats: number;
  } | null>(null);
  const [code, setCode] = useState("");
  const [seats, setSeats] = useState(2);
  const [consentCapUsd, setConsentCapUsd] = useState("1.00");
  const [activeConsent, setActiveConsent] = useState<{
    readonly capMicroUsd: number;
    readonly consentId: string;
    readonly expiresAt: number;
  } | null>(null);
  const [cloudSyncStatus, setCloudSyncStatus] =
    useState<PlanCloudSyncStatus | null>(null);

  const loadCloudSyncStatus = useCallback(() => {
    const cs = cloudSyncBridge();
    if (!cs?.status) return;
    void cs
      .status()
      .then((next) => setCloudSyncStatus(next))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!bridge?.getTopUpConsent) return;
    void bridge
      .getTopUpConsent()
      .then((next) => setActiveConsent(next))
      .catch(() => undefined);
  }, [bridge]);

  useEffect(() => {
    void bridge
      ?.status()
      .then(setView)
      .catch(() => undefined);
    loadCloudSyncStatus();
  }, [bridge, loadCloudSyncStatus]);

  useEffect(() => {
    const cs = cloudSyncBridge();
    if (!cs?.onUpdated) return;
    return cs.onUpdated(() => {
      loadCloudSyncStatus();
    });
  }, [loadCloudSyncStatus]);

  useEffect(() => {
    if (!bridge || view?.state !== "waiting") return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      if (Date.now() - startedAt > 10 * 60_000) {
        window.clearInterval(timer);
        return;
      }
      void bridge
        .refresh()
        .then((next) => {
          if (next.state !== "waiting") {
            setView(next);
            onPlanChanged?.();
            loadCloudSyncStatus();
          }
        })
        .catch(() => undefined);
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [bridge, loadCloudSyncStatus, onPlanChanged, view?.state]);

  const shouldLoadCatalog =
    view !== null &&
    (autoLoadPlans || view.state !== "none" || view.freeModelsEnabled === true);

  useEffect(() => {
    if (!shouldLoadCatalog || catalog || !bridge?.plans) return;
    void bridge
      .plans()
      .then(setCatalog)
      .catch(() => undefined);
  }, [bridge, catalog, shouldLoadCatalog]);

  const loadPlans = useCallback(async () => {
    setPlansRequested(true);
    if (!bridge?.plans) return;
    setBusy(true);
    setNotice(null);
    try {
      setCatalog(await bridge.plans());
    } catch (error: unknown) {
      setNotice(errorMessage(error, "Could not load plans. Try again."));
    } finally {
      setBusy(false);
    }
  }, [bridge]);

  const run = useCallback(
    async (
      work: () => Promise<PlanView | string>,
      refreshProviders = false,
    ) => {
      setBusy(true);
      setNotice(null);
      setNoticeIsGood(false);
      try {
        const result = await work();
        if (typeof result === "string") {
          setNotice(result || null);
          setNoticeIsGood(true);
        } else setView(result);
        if (refreshProviders) onPlanChanged?.();
      } catch (error: unknown) {
        setNotice(errorMessage(error, "That didn't work. Try again."));
      } finally {
        setBusy(false);
      }
    },
    [onPlanChanged],
  );

  const runInBrowser = async (
    work: () => Promise<PlanView | string>,
    refreshProviders = false,
  ) => {
    setInBrowser(true);
    await run(work, refreshProviders);
    setInBrowser(false);
  };

  if (!bridge || !view?.available) {
    return (
      <section aria-labelledby="plan-heading" className="state-card">
        <SettingRow
          detail="Optional Teyrin cloud plans are not active in this build. You can use your own subscriptions, API keys, or local models directly in Models & Keys."
          heading
          id="plan-heading"
          title="Plans & Usage"
        />
      </section>
    );
  }
  const paid = view.state === "active" || view.state === "grace";
  const listedPlans = catalog ? catalog.plans : FALLBACK_CATALOG_PLANS;
  const hasAnnualOption = listedPlans.some((entry) =>
    entry.intervals.includes("annual"),
  );
  const visiblePlans = hasAnnualOption
    ? listedPlans.filter((entry) => entry.intervals.includes(interval))
    : listedPlans;
  const freeModelsAvailable =
    typeof bridge.setFreeModels === "function" &&
    (catalog === null || catalog.freeModelsAvailable === true);
  const showPlans = plansRequested || shouldLoadCatalog || catalog !== null;
  const isTeam = view.planId === "business";
  const needsOtherDevice = cloudSyncStatus?.chatsOnAnotherDevice === true;
  const addComputer = (mine: boolean) =>
    void run(async () => {
      const next = await bridge.addComputer({ mine });
      return next.copied
        ? "Copied. On your other computer, open Teyrin, then Settings, Plans & Usage, and paste it there."
        : `Code: ${next.code}`;
    });
  const signInRows = (
    <>
      {bridge.passkeySignIn && (
        <SettingRow
          detail="Brings your plan and your chats to this computer. You add the passkey first, on a device that is already signed in."
          title="Sign in with a passkey"
        >
          <button
            className="secondary-button"
            disabled={busy}
            onClick={() =>
              void runInBrowser(async () => {
                try {
                  return await bridge.passkeySignIn!();
                } catch (error) {
                  // The plan may be on even when the chats could not be linked.
                  setView(await bridge.status());
                  throw error;
                } finally {
                  loadCloudSyncStatus();
                }
              }, true)
            }
            type="button"
          >
            Sign in
          </button>
        </SettingRow>
      )}
      {inBrowser && <BrowserWait bridge={bridge} />}
    </>
  );
  const codeRow = (
    <SettingRow
      detail={
        needsOtherDevice
          ? "Your chats are on another of your devices. On that one, choose Add a computer, then paste the code here. If you no longer have it, choose Turn on in Backup & Data to start again here."
          : "On the device that has your plan, choose Add a computer, then paste the code here. It brings your chats too, so only use a code from a device of your own."
      }
      title={
        needsOtherDevice ? "Bring your chats here" : "Already have a plan?"
      }
    >
      <input
        aria-label="Code from your other device"
        className="amount-input amount-input--code"
        autoComplete="off"
        maxLength={400}
        onChange={(event) => setCode(event.target.value)}
        placeholder="Paste the code"
        spellCheck={false}
        value={code}
      />
      <button
        className="secondary-button"
        disabled={busy || !code.trim()}
        onClick={() =>
          void run(async () => {
            const pasted = code;
            setCode("");
            try {
              return await bridge.activate(pasted);
            } catch (error) {
              // The plan may be on even when the chats could not be linked.
              setView(await bridge.status());
              throw error;
            } finally {
              loadCloudSyncStatus();
            }
          }, true)
        }
        type="button"
      >
        Use code
      </button>
    </SettingRow>
  );

  return (
    <section aria-labelledby="plan-heading" className="state-card">
      <SettingRow
        detail={describe(view)}
        heading
        id="plan-heading"
        title={`Plan: ${view.planName}`}
      >
        {paid ? (
          <button
            className="secondary-button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await bridge.billing();
                return "";
              })
            }
            type="button"
          >
            Manage billing
          </button>
        ) : (
          view.state === "waiting" && (
            <button
              className="secondary-button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const next = await bridge.refresh();
                  setView(next);
                  return next.state === "waiting"
                    ? "No payment has arrived yet. It can take a minute."
                    : "";
                }, true)
              }
              type="button"
            >
              Check payment
            </button>
          )
        )}
      </SettingRow>
      {paid ? (
        <>
          <PlanUsageRow />
          {cloudSyncStatus?.planAgreed === false && (
            <PlanExtrasNotice onAnswered={loadCloudSyncStatus} />
          )}
          {cloudSyncStatus && !cloudSyncStatus.enabled && needsOtherDevice ? (
            <>
              {signInRows}
              {codeRow}
            </>
          ) : (
            onOpenCloudSync && (
              <SettingRow
                detail={syncDetail(cloudSyncStatus)}
                title="On all your devices"
              >
                <div className="action-row">
                  {cloudSyncStatus && !cloudSyncStatus.enabled && (
                    <button
                      className="primary-button"
                      data-testid="plan-turn-on-cloud-sync"
                      disabled={busy}
                      onClick={() => {
                        const cs = cloudSyncBridge();
                        if (!cs?.setupNew) {
                          onOpenCloudSync();
                          return;
                        }
                        setBusy(true);
                        setNotice(null);
                        void cs
                          .setupNew()
                          .then((result) => setCloudSyncStatus(result.status))
                          .catch((err: unknown) => {
                            setNotice(
                              errorMessage(
                                err,
                                "Could not turn on Cloud Sync.",
                              ),
                            );
                          })
                          .finally(() => setBusy(false));
                      }}
                      type="button"
                    >
                      Turn on
                    </button>
                  )}
                  <button
                    className="secondary-button"
                    data-testid="plan-open-cloud-sync"
                    onClick={onOpenCloudSync}
                    type="button"
                  >
                    Manage
                  </button>
                </div>
              </SettingRow>
            )
          )}
          {catalog?.topUpAvailable &&
            view.planId !== "cloud_sync" &&
            typeof bridge.topUp === "function" && (
              <SettingRow
                detail="Optional £10 top-up pack (inc. VAT) for extra zero-retention AI usage. Unused credit rolls over month to month while you have an active Plus or Pro plan, and waits if your plan pauses or ends. It is never spent automatically unless you authorise a temporary limit below."
                title="Extra AI credit"
              >
                <button
                  className="secondary-button"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await bridge.topUp?.();
                      return "";
                    })
                  }
                  type="button"
                >
                  Buy extra credit
                </button>
              </SettingRow>
            )}
          {view.planId !== "cloud_sync" &&
            typeof bridge.setTopUpConsent === "function" &&
            typeof bridge.clearTopUpConsent === "function" && (
              <SettingRow
                detail={
                  activeConsent
                    ? `Up to ${formatUsd(activeConsent.capMicroUsd / 1_000_000)} authorised until ${formatRegionalTime(new Date(activeConsent.expiresAt), undefined, { hour: "2-digit", minute: "2-digit" })}.`
                    : "When a plan or pace limit is reached, Teyrin pauses instead of touching extra credit. Authorise a capped amount here if you want to continue."
                }
                title="Extra credit limit for this session"
              >
                {activeConsent ? (
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await bridge.clearTopUpConsent?.();
                        setActiveConsent(null);
                        return "Extra credit limit cleared.";
                      })
                    }
                    type="button"
                  >
                    Revoke limit
                  </button>
                ) : (
                  <div className="action-row">
                    <input
                      aria-label="Extra credit spending cap in USD"
                      className="text-input"
                      min="0.01"
                      max="100"
                      step="0.5"
                      style={{ width: "5.5rem" }}
                      type="number"
                      value={consentCapUsd}
                      onChange={(e) => setConsentCapUsd(e.target.value)}
                    />
                    <button
                      className="secondary-button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          const parsed = Number(consentCapUsd);
                          const saved = await bridge.setTopUpConsent?.({
                            capUsd: parsed,
                            ttlMs: 60 * 60_000,
                          });
                          if (saved) setActiveConsent(saved);
                          return saved
                            ? `Authorised up to $${(saved.capMicroUsd / 1_000_000).toFixed(2)} for 1 hour.`
                            : "";
                        })
                      }
                      type="button"
                    >
                      Authorise 1 hr
                    </button>
                  </div>
                )}
              </SettingRow>
            )}
          {cloudSyncStatus?.enabled && (
            <PasskeyRows
              bridge={bridge}
              busy={busy}
              onRun={(work, opensBrowser) =>
                void (opensBrowser ? runInBrowser(work) : run(work))
              }
              waiting={inBrowser}
            />
          )}
          <SettingRow
            detail={
              isTeam
                ? "A code for a colleague adds only the plan. A code for your own computer also brings your chats. Each works once, for 24 hours."
                : `Copies one code to paste into Teyrin there. It brings your plan${cloudSyncStatus?.enabled ? " and your chats" : ""}. It works once, for 24 hours.`
            }
            title="Add a computer"
          >
            <div className="action-row">
              {isTeam && (
                <button
                  className="secondary-button"
                  disabled={busy}
                  onClick={() => addComputer(false)}
                  type="button"
                >
                  For a colleague
                </button>
              )}
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() => addComputer(true)}
                type="button"
              >
                {isTeam ? "For me" : "Copy code"}
              </button>
            </div>
          </SettingRow>
          <SettingRow
            detail="Frees a place on the plan. It does not cancel the subscription."
            title="Remove this computer"
          >
            <button
              className="secondary-button"
              disabled={busy}
              onClick={() => void run(() => bridge.removeComputer(), true)}
              type="button"
            >
              Remove
            </button>
          </SettingRow>
        </>
      ) : (
        <>
          {view.state !== "waiting" && signInRows}
          {freeModelsAvailable && (
            <SettingRow
              detail={
                view.freeModelsEnabled
                  ? "Enabled. Zero data retention, no card needed, daily fair-use limit."
                  : "Try Teyrin immediately with no card or API key. Zero data retention, daily fair-use limit."
              }
              title="Free starter model"
            >
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() =>
                  void run(
                    () => bridge.setFreeModels!(!view.freeModelsEnabled),
                    true,
                  )
                }
                type="button"
              >
                {view.freeModelsEnabled ? "Turn off" : "Enable free"}
              </button>
            </SettingRow>
          )}
          {view.freeModelsEnabled && <PlanUsageRow />}
          {!showPlans ? (
            <SettingRow
              detail="Optional monthly or yearly plans with included zero-retention AI models. Nothing contacts our billing service until you select View plans."
              title="Paid plans"
            >
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() => void loadPlans()}
                type="button"
              >
                View plans
              </button>
            </SettingRow>
          ) : (
            <>
              {hasAnnualOption && (
                <SettingRow
                  detail="Pay yearly to lower the effective monthly cost."
                  title="Billing cycle"
                >
                  <Choice
                    label="Billing cycle"
                    onChange={setInterval}
                    options={[
                      ["monthly", "Monthly"],
                      ["annual", "Yearly"],
                    ]}
                    value={interval}
                  />
                </SettingRow>
              )}
              <div
                data-testid="plan-tiers-grid"
                style={{
                  display: "grid",
                  gap: "0.65rem",
                  gridTemplateColumns: "repeat(auto-fit, minmax(195px, 1fr))",
                  padding: "0.4rem 0",
                }}
              >
                {visiblePlans.map((entry) => {
                  const isSync = entry.id === "cloud_sync";
                  const isPlus = entry.id === "professional";
                  const isPro = entry.id === "pro";
                  const priceLabel = isSync
                    ? "£7 / month"
                    : isPlus
                      ? "£12 / month"
                      : isPro
                        ? "£30 / month"
                        : "Per seat";
                  const tagline = isSync
                    ? "Use your own AI"
                    : isPlus
                      ? "AI included"
                      : isPro
                        ? "More AI & 1-year history"
                        : "Team seats";
                  const allowanceDetail = isSync
                    ? "Encrypted sync across up to 3 computers, 30-day automatic backups (30 daily + 5 manual), phone link, and the included daily free model."
                    : isPlus
                      ? "Everyday zero-retention AI included, encrypted sync across up to 3 computers, 30-day automatic backups (30 daily + 5 manual), plus daily free overflow."
                      : isPro
                        ? "More than 3× the monthly AI allowance, encrypted sync across up to 5 computers, 1-year backup history (30 daily + 12 monthly + 10 manual), plus daily free overflow."
                        : entry.summary;
                  const ctaLabel = isSync
                    ? "Get Cloud Sync — £7/mo"
                    : isPlus
                      ? "Get Plus — £12/mo"
                      : isPro
                        ? "Get Pro — £30/mo"
                        : "View price";
                  return (
                    <article
                      data-plan-card={entry.id}
                      key={entry.id}
                      style={{
                        border: isPlus
                          ? "1px solid var(--teyrin-accent)"
                          : "1px solid var(--teyrin-border)",
                        borderRadius: "12px",
                        display: "flex",
                        flexDirection: "column",
                        gap: "0.45rem",
                        justifyContent: "space-between",
                        padding: "0.8rem",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: "0.35rem",
                        }}
                      >
                        <div
                          style={{
                            alignItems: "center",
                            display: "flex",
                            gap: "0.5rem",
                            justifyContent: "space-between",
                          }}
                        >
                          <strong>{entry.name}</strong>
                          <span className="pill">
                            Up to {entry.computersPerSeat} computers
                          </span>
                        </div>
                        <div style={{ fontSize: "1.25rem", fontWeight: 700 }}>
                          {priceLabel}{" "}
                          <span
                            className="muted"
                            style={{ fontSize: "0.8rem", fontWeight: 400 }}
                          >
                            inc. VAT
                          </span>
                        </div>
                        <div style={{ fontSize: "0.88rem", fontWeight: 600 }}>
                          {tagline}
                        </div>
                        <p
                          className="muted"
                          style={{ fontSize: "0.84rem", margin: 0 }}
                        >
                          {allowanceDetail}
                        </p>
                        <p
                          className="muted"
                          style={{ fontSize: "0.8rem", margin: 0 }}
                        >
                          {isSync
                            ? "Bring your own API keys, subscriptions or local models · Cancel any time."
                            : "Zero-retention DeepSeek V4.1 Flash, GLM-5.3 & Kimi K3.1 Pro · Cancel any time."}
                        </p>
                      </div>
                      <div
                        className="action-row"
                        style={{ marginTop: "0.4rem" }}
                      >
                        {entry.id === "business" && (
                          <>
                            <input
                              aria-label="Seats"
                              className="amount-input"
                              max={entry.maxSeats}
                              min={1}
                              onChange={(event) =>
                                setSeats(event.target.valueAsNumber)
                              }
                              type="number"
                              value={Number.isNaN(seats) ? "" : seats}
                            />
                            <span>seats</span>
                          </>
                        )}
                        <button
                          className={
                            isPlus ? "primary-button" : "secondary-button"
                          }
                          disabled={
                            busy ||
                            (entry.id === "business" &&
                              (!Number.isInteger(seats) || seats < 1))
                          }
                          onClick={() =>
                            void run(async () => {
                              const req = {
                                ...(hasAnnualOption ? { interval } : {}),
                                plan: entry.id,
                                seats: entry.id === "business" ? seats : 1,
                              };
                              setFreshSubscribeOffer(null);
                              try {
                                return await bridge.subscribe(req);
                              } catch (err) {
                                const msg = errorMessage(
                                  err,
                                  "That didn't work. Try again.",
                                );
                                if (/hello@teyrin\.app/u.test(msg)) {
                                  setFreshSubscribeOffer(req);
                                }
                                throw err;
                              }
                            })
                          }
                          type="button"
                        >
                          {ctaLabel}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
              <p className="plan-covers" data-testid="plan-covers">
                <strong>Nothing to set up.</strong> Subscribing turns all of
                this on. {PLAN_COVERS} {STAYS_HERE} You can turn any of it off
                in Settings.
              </p>
              <p
                className="muted"
                style={{ fontSize: "0.8rem", margin: "0.15rem 0 0.35rem" }}
              >
                When your monthly allowance is used, you can keep chatting on
                the included daily free model (fair-use daily limit), connect
                your own API keys or local models, or add an optional Extra AI
                Credit pack. If a plan ends, online synced data is deleted
                automatically after 30 days (or immediately from Settings →
                Backup &amp; Data).
              </p>
            </>
          )}
          {codeRow}
        </>
      )}
      {notice && (
        <div
          className={noticeIsGood ? "notice notice--good" : "notice"}
          role="status"
        >
          <p style={{ margin: 0 }}>{notice}</p>
          {freshSubscribeOffer && (
            <div style={{ marginTop: "0.5rem" }}>
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const req = freshSubscribeOffer;
                    setFreshSubscribeOffer(null);
                    return bridge.subscribe({ ...req, startFresh: true });
                  })
                }
                type="button"
              >
                Start a fresh subscription instead
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
