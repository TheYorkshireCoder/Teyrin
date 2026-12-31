import type { ScheduleRecordV1 } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type { CompanionAutomationV1 } from "@teyrin/companion-protocol" with {
  "resolution-mode": "import",
};

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const FULL_DAYS = [
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
  "Sundays",
] as const;

function days(daysOfWeek: readonly number[]): string {
  // Sunday is 0 in older records and 7 in newer ones.
  const picked = [...new Set(daysOfWeek.map((day) => day || 7))].sort(
    (left, right) => left - right,
  );
  const key = picked.join("");
  if (key === "1234567") return "Every day";
  if (key === "12345") return "Weekdays";
  if (key === "67") return "Weekends";
  return picked.length <= 2
    ? picked.map((day) => FULL_DAYS[day - 1]).join(" and ")
    : picked.map((day) => DAYS[day - 1]).join(", ");
}

/** "Weekdays at 08:00", in the words the Automations page uses. */
export function automationTiming(
  schedule: Pick<ScheduleRecordV1, "cadence" | "timeZone">,
): string {
  const { cadence, timeZone } = schedule;
  if (cadence.kind === "one_off") {
    const at = new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      hour: "2-digit",
      hourCycle: "h23",
      minute: "2-digit",
      month: "short",
      timeZone,
      weekday: "short",
    }).formatToParts(new Date(cadence.runAt));
    const part = (type: Intl.DateTimeFormatPartTypes) =>
      at.find((entry) => entry.type === type)?.value ?? "";
    return `Once, ${part("weekday")} ${part("day")} ${part("month")} at ${part("hour")}:${part("minute")}`;
  }
  if (cadence.kind === "hourly") {
    return cadence.everyHours === 1
      ? "Every hour"
      : `Every ${cadence.everyHours} hours`;
  }
  return `${cadence.kind === "weekly" ? days(cadence.daysOfWeek) : "Every day"} at ${cadence.localTime}`;
}

/** What the phone sees: never the prompt, the model or where the output goes. */
export function companionAutomation(
  schedule: ScheduleRecordV1,
): CompanionAutomationV1 {
  const enabled = schedule.status === "active";
  return {
    enabled,
    name: schedule.name,
    ...(enabled && schedule.nextRunAt ? { nextRunAt: schedule.nextRunAt } : {}),
    scheduleId: schedule.scheduleId,
    when: automationTiming(schedule),
  };
}
