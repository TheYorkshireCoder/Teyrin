import { useEffect, useState } from "react";

import { DATE_LOCALE } from "../../types/app";
import { SettingRow } from "./SettingRow";

interface PlanWindowUsage {
  readonly heldMicroUsd: number;
  readonly limitMicroUsd: number;
  readonly remainingMicroUsd: number;
  readonly resetsAt: number;
  readonly settledMicroUsd: number;
}

interface PlanTopUpUsage {
  readonly availableMicroUsd: number;
  readonly balanceMicroUsd: number;
  readonly heldMicroUsd: number;
}

interface PlanFreeUsage {
  readonly limitMicroUsd: number;
  readonly poolStatus:
    | "available"
    | "ip_limit_reached"
    | "overflow_limit_reached"
    | "personal_limit_reached"
    | "shared_pool_exhausted";
  readonly remainingMicroUsd: number;
  readonly requestsLimit: number;
  readonly requestsUsed: number;
  readonly resetsAt: number;
  readonly usedMicroUsd: number;
}

interface PlanUsage {
  readonly asOf?: number;
  readonly fiveHour?: PlanWindowUsage;
  readonly fiveHourResetsAt?: number;
  readonly fiveHourUsedPercent?: number;
  readonly free?: PlanFreeUsage;
  readonly freeResetsAt?: number;
  readonly freeUsedPercent?: number;
  readonly limitingWindow?:
    | "five_hour"
    | "free_ip"
    | "free_overflow"
    | "free_pass"
    | "free_pool"
    | "monthly"
    | "none"
    | "weekly";
  readonly mode?: "free" | "paid";
  readonly monthly?: PlanWindowUsage;
  readonly planId?: "business" | "cloud_sync" | "pro" | "professional";
  readonly resetsAt: number;
  readonly schemaVersion?: 2;
  readonly topUp?: PlanTopUpUsage;
  readonly topUpBalanceUsd?: number;
  readonly usedPercent: number;
  readonly weekly?: PlanWindowUsage;
  readonly weeklyResetsAt?: number;
  readonly weeklyUsedPercent?: number;
}

function formatMicroUsdRemaining(microUsd: number): string {
  if (microUsd <= 0) return "$0.00 left";
  if (microUsd < 10_000) return "<$0.01 left";
  return `$${(microUsd / 1_000_000).toFixed(2)} left`;
}

function formatMicroUsdAmount(microUsd: number): string {
  if (microUsd > 0 && microUsd < 10_000) return "<$0.01";
  return `$${(microUsd / 1_000_000).toFixed(2)}`;
}

function formatLocalDateTime(ms: number): string {
  return new Date(ms).toLocaleString(DATE_LOCALE, {
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    month: "short",
  });
}

function formatCheckedTime(ms: number): string {
  return new Date(ms).toLocaleTimeString(DATE_LOCALE, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** How much of the plan's included AI (or daily free starter limit) is used. */
export function PlanUsageRow() {
  const [usage, setUsage] = useState<PlanUsage | "unknown" | null>(null);

  useEffect(() => {
    const bridge = (
      window.teyrin as
        | {
            readonly subscription?: {
              readonly usage?: () => Promise<PlanUsage>;
            };
          }
        | undefined
    )?.subscription;
    let current = true;
    void bridge
      ?.usage?.()
      .then((next) => current && setUsage(next))
      .catch(() => current && setUsage("unknown"));
    return () => {
      current = false;
    };
  }, []);

  if (!usage) return null;
  if (usage === "unknown") {
    return (
      <SettingRow
        detail="Teyrin couldn't check how much is left. The models still work."
        title="Included AI"
      />
    );
  }

  const checkedNote =
    usage.asOf !== undefined
      ? ` Checked at ${formatCheckedTime(usage.asOf)}.`
      : "";

  if (usage.mode === "free") {
    const resetText = formatLocalDateTime(
      usage.free?.resetsAt ?? usage.resetsAt,
    );
    const detail = (() => {
      if (usage.free?.poolStatus === "shared_pool_exhausted") {
        return `Teyrin's shared free daily pool is full right now. It resets ${resetText}. Your own keys and local models still work.${checkedNote}`;
      }
      if (usage.free?.poolStatus === "ip_limit_reached") {
        return `This network reached today's free starter limit. It resets ${resetText}. Your own keys and local models still work.${checkedNote}`;
      }
      if (usage.free) {
        const remaining = usage.free.remainingMicroUsd;
        const reqLeft = Math.max(
          0,
          usage.free.requestsLimit - usage.free.requestsUsed,
        );
        if (remaining <= 0 || reqLeft <= 0) {
          return `Today's free starter limit is used up. It resets ${resetText}, or upgrade to Plus for more.${checkedNote}`;
        }
        return `${formatMicroUsdRemaining(remaining)} (${reqLeft} of ${usage.free.requestsLimit} requests left today). Resets ${resetText}.${checkedNote}`;
      }
      return usage.usedPercent >= 100
        ? `Today's free starter limit is used up. It resets ${resetText}, or upgrade to Plus for more.${checkedNote}`
        : `${usage.usedPercent}% of today's free starter allowance used. Resets ${resetText}.${checkedNote}`;
    })();
    return (
      <SettingRow detail={detail} title="Free starter AI">
        <progress
          aria-label="Free starter AI used"
          className="plan-usage"
          max={100}
          value={usage.usedPercent}
        />
      </SettingRow>
    );
  }

  if (usage.planId === "cloud_sync" || usage.monthly?.limitMicroUsd === 0) {
    const freeDetail = usage.free
      ? `Included free model: ${formatMicroUsdRemaining(usage.free.remainingMicroUsd)} (${Math.max(0, usage.free.requestsLimit - usage.free.requestsUsed)} of ${usage.free.requestsLimit} requests left today).`
      : "Encrypted multi-computer sync and included free model active (up to 40 requests or $0.05/UTC day).";
    return (
      <SettingRow
        detail={`${freeDetail} Use your own API keys, subscriptions or local models, or upgrade to Plus for included hosted models.${checkedNote}`}
        title="Cloud Sync"
      />
    );
  }

  const date = new Date(usage.resetsAt).toLocaleDateString(DATE_LOCALE, {
    day: "numeric",
    month: "long",
  });
  const extras: string[] = [];
  if (usage.fiveHour) {
    const fiveReset = formatLocalDateTime(usage.fiveHour.resetsAt);
    extras.push(
      `5-hour: ${formatMicroUsdRemaining(usage.fiveHour.remainingMicroUsd)} (resets ${fiveReset})`,
    );
  } else if (usage.fiveHourUsedPercent !== undefined) {
    extras.push(`${usage.fiveHourUsedPercent}% of 5-hour pace`);
  }
  if (usage.weekly) {
    const weekReset = formatLocalDateTime(usage.weekly.resetsAt);
    extras.push(
      `Week: ${formatMicroUsdRemaining(usage.weekly.remainingMicroUsd)} (resets ${weekReset})`,
    );
  } else if (usage.weeklyUsedPercent !== undefined) {
    extras.push(`${usage.weeklyUsedPercent}% of week`);
  }
  if (usage.topUp) {
    if (usage.topUp.availableMicroUsd > 0 || usage.topUp.heldMicroUsd > 0) {
      const heldPart =
        usage.topUp.heldMicroUsd > 0
          ? `, ${formatMicroUsdAmount(usage.topUp.heldMicroUsd)} held`
          : "";
      extras.push(
        `Extra credit: ${formatMicroUsdRemaining(usage.topUp.availableMicroUsd)}${heldPart}`,
      );
    }
  } else if (usage.topUpBalanceUsd !== undefined && usage.topUpBalanceUsd > 0) {
    extras.push(`$${usage.topUpBalanceUsd.toFixed(2)} extra credit`);
  }
  if (usage.free) {
    const reqLeft = Math.max(
      0,
      usage.free.requestsLimit - usage.free.requestsUsed,
    );
    extras.push(
      `Free overflow: ${formatMicroUsdRemaining(usage.free.remainingMicroUsd)}, ${reqLeft}/${usage.free.requestsLimit} requests today`,
    );
  }
  const extraText = extras.length > 0 ? ` (${extras.join(" · ")})` : "";

  const monthlyExhausted = usage.monthly
    ? usage.monthly.remainingMicroUsd <= 0
    : usage.usedPercent >= 100;
  const heldMonthly =
    usage.monthly && usage.monthly.heldMicroUsd > 0
      ? ` ${formatMicroUsdAmount(usage.monthly.heldMicroUsd)} held for active replies.`
      : "";
  const primaryText = usage.monthly
    ? monthlyExhausted
      ? `Used up. It starts again after your payment on ${date}. Included free model and your own keys still work.${extraText}${checkedNote}`
      : `${formatMicroUsdRemaining(usage.monthly.remainingMicroUsd)} of ${formatMicroUsdAmount(usage.monthly.limitMicroUsd)} (${usage.usedPercent}% used).${heldMonthly} It starts again on ${date}.${extraText}${checkedNote}`
    : monthlyExhausted
      ? `Used up. It starts again after your payment on ${date}. Included free model and your own keys still work.${extraText}${checkedNote}`
      : `${usage.usedPercent}% used. It starts again on ${date}.${extraText}${checkedNote}`;

  return (
    <SettingRow detail={primaryText} title="Included AI">
      <progress
        aria-label="Included AI used"
        className="plan-usage"
        max={100}
        value={usage.usedPercent}
      />
    </SettingRow>
  );
}
