import { useEffect, useState } from "react";

import { DATE_LOCALE } from "../../types/app";
import { SettingRow } from "./SettingRow";

interface PlanUsage {
  readonly fiveHourResetsAt?: number;
  readonly fiveHourUsedPercent?: number;
  readonly freeResetsAt?: number;
  readonly freeUsedPercent?: number;
  readonly mode?: "free" | "paid";
  readonly resetsAt: number;
  readonly topUpBalanceUsd?: number;
  readonly usedPercent: number;
  readonly weeklyResetsAt?: number;
  readonly weeklyUsedPercent?: number;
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

  if (usage.mode === "free") {
    return (
      <SettingRow
        detail={
          usage.usedPercent >= 100
            ? "Today's free starter limit is used up. It resets tomorrow, or upgrade to Plus for more."
            : `${usage.usedPercent}% of today's free starter allowance used.`
        }
        title="Free starter AI"
      >
        <progress
          aria-label="Free starter AI used"
          className="plan-usage"
          max={100}
          value={usage.usedPercent}
        />
      </SettingRow>
    );
  }

  const date = new Date(usage.resetsAt).toLocaleDateString(DATE_LOCALE, {
    day: "numeric",
    month: "long",
  });
  const extras: string[] = [];
  if (usage.fiveHourUsedPercent !== undefined) {
    extras.push(`${usage.fiveHourUsedPercent}% of 5-hour pace`);
  }
  if (usage.weeklyUsedPercent !== undefined) {
    extras.push(`${usage.weeklyUsedPercent}% of week`);
  }
  if (usage.topUpBalanceUsd !== undefined && usage.topUpBalanceUsd > 0) {
    extras.push(`$${usage.topUpBalanceUsd.toFixed(2)} extra credit`);
  }
  const extraText = extras.length > 0 ? ` (${extras.join(" · ")})` : "";
  return (
    <SettingRow
      detail={
        usage.usedPercent >= 100
          ? `Used up. It starts again after your payment on ${date}. Included free models and your own keys still work.${extraText}`
          : `${usage.usedPercent}% used. It starts again on ${date}.${extraText}`
      }
      title="Included AI"
    >
      <progress
        aria-label="Included AI used"
        className="plan-usage"
        max={100}
        value={usage.usedPercent}
      />
    </SettingRow>
  );
}
