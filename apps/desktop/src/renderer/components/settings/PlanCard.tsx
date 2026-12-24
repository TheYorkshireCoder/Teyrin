import { useCallback, useEffect, useState } from "react";

import { DATE_LOCALE, errorMessage } from "../../types/app";
import { Choice } from "../Choice";
import { PlanUsageRow } from "./PlanUsageRow";
import { SettingRow } from "./SettingRow";

type BillingInterval = "annual" | "monthly";
type PaidPlanId = "business" | "pro" | "professional";

interface PlanView {
  readonly available: boolean;
  readonly freeModelsEnabled?: boolean;
  readonly paidThrough?: number;
  readonly planId?: "business" | "personal" | "pro" | "professional";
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

interface PlanBridge {
  readonly activate: (code: string) => Promise<PlanView>;
  readonly addComputer: () => Promise<{
    readonly code: string;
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
  }) => Promise<PlanView>;
  readonly topUp?: () => Promise<unknown>;
}

const FALLBACK_CATALOG_PLANS: readonly PlanCatalogEntry[] = [
  {
    computersPerSeat: 3,
    id: "professional",
    intervals: ["monthly"],
    maxSeats: 1,
    models: [],
    name: "Plus",
    summary:
      "AI models included each month, with no key to set up. For one person, on up to three computers.",
  },
  {
    computersPerSeat: 3,
    id: "business",
    intervals: ["monthly"],
    maxSeats: 500,
    models: [],
    name: "Business",
    summary:
      "The same for each person in a team, billed per seat on one invoice.",
  },
];

function planBridge(): PlanBridge | undefined {
  return (window.teyrin as { readonly subscription?: PlanBridge } | undefined)
    ?.subscription;
}

function describe(view: PlanView): string {
  const date = view.paidThrough
    ? new Date(view.paidThrough).toLocaleDateString(DATE_LOCALE, {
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

/** Shown only in a build that has a billing service. */
export function PlanCard({
  onPlanChanged,
}: {
  readonly onPlanChanged?: () => void;
}) {
  const bridge = planBridge();
  const [view, setView] = useState<PlanView | null>(null);
  const [catalog, setCatalog] = useState<PlanCatalog | null>(null);
  const [plansRequested, setPlansRequested] = useState(false);
  const [interval, setInterval] = useState<BillingInterval>("monthly");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [seats, setSeats] = useState(2);

  useEffect(() => {
    void bridge
      ?.status()
      .then(setView)
      .catch(() => undefined);
  }, [bridge]);

  const shouldLoadCatalog =
    view !== null && (view.state !== "none" || view.freeModelsEnabled === true);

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
      try {
        const result = await work();
        if (typeof result === "string") setNotice(result || null);
        else setView(result);
        if (refreshProviders) onPlanChanged?.();
      } catch (error: unknown) {
        setNotice(errorMessage(error, "That didn't work. Try again."));
      } finally {
        setBusy(false);
      }
    },
    [onPlanChanged],
  );

  if (!bridge || !view?.available) return null;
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
          {catalog?.topUpAvailable && typeof bridge.topUp === "function" && (
            <SettingRow
              detail="£10 adds $8 of wholesale zero-retention AI usage. Unused credit rolls over month to month while you have an active Plus or Pro plan, and waits if your plan pauses or ends."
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
          <SettingRow
            detail="Creates a code to enter in Teyrin on the other computer. It works once, for 24 hours."
            title="Add a computer"
          >
            <button
              className="secondary-button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const next = await bridge.addComputer();
                  return `Activation code: ${next.code}`;
                })
              }
              type="button"
            >
              Create code
            </button>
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
          {freeModelsAvailable && (
            <SettingRow
              detail={
                view.freeModelsEnabled
                  ? "Enabled. Zero data retention, no card needed, daily fair-use limit."
                  : "Try Teyrin immediately with no card or API key. Zero data retention, daily fair-use limit."
              }
              title="Free starter models"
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
              {visiblePlans.map((entry) =>
                entry.id === "business" ? (
                  <SettingRow
                    detail={entry.summary}
                    key={entry.id}
                    title={entry.name}
                  >
                    <input
                      aria-label="Seats"
                      className="amount-input"
                      max={entry.maxSeats}
                      min={1}
                      onChange={(event) => setSeats(event.target.valueAsNumber)}
                      type="number"
                      value={Number.isNaN(seats) ? "" : seats}
                    />
                    <span>seats</span>
                    <button
                      className="secondary-button"
                      disabled={busy || !Number.isInteger(seats) || seats < 1}
                      onClick={() =>
                        void run(() =>
                          bridge.subscribe({
                            ...(hasAnnualOption ? { interval } : {}),
                            plan: entry.id,
                            seats,
                          }),
                        )
                      }
                      type="button"
                    >
                      View price
                    </button>
                  </SettingRow>
                ) : (
                  <SettingRow
                    detail={entry.summary}
                    key={entry.id}
                    title={entry.name}
                  >
                    <button
                      className="secondary-button"
                      disabled={busy}
                      onClick={() =>
                        void run(() =>
                          bridge.subscribe({
                            ...(hasAnnualOption ? { interval } : {}),
                            plan: entry.id,
                            seats: 1,
                          }),
                        )
                      }
                      type="button"
                    >
                      View price
                    </button>
                  </SettingRow>
                ),
              )}
            </>
          )}
          <SettingRow
            detail="From Settings, About on a computer that already has the plan."
            title="Activation code"
          >
            <input
              aria-label="Activation code"
              className="amount-input amount-input--code"
              autoComplete="off"
              maxLength={60}
              onChange={(event) => setCode(event.target.value)}
              spellCheck={false}
              value={code}
            />
            <button
              className="secondary-button"
              disabled={busy || !code.trim()}
              onClick={() =>
                void run(async () => {
                  const next = await bridge.activate(code);
                  setCode("");
                  return next;
                }, true)
              }
              type="button"
            >
              Activate
            </button>
          </SettingRow>
        </>
      )}
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
