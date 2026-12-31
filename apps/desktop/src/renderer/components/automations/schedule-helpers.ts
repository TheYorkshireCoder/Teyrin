import { formatMoney } from "../../types/app";
import { resolveRegionalDateLocale } from "../../utils/regional";

export const DEFAULT_MAX_COST_CENTS = 25;
/** Less each time for something that runs through the day. */
export const HOURLY_MAX_COST_CENTS = 10;
export const DEFAULT_MAX_DURATION_MS = 300_000;

export type Cadence = "daily" | "hourly" | "one_off" | "weekly";
export type MissedRunPolicy = "coalesce" | "run_on_resume" | "skip";

export const LOCAL_TIME_ZONE =
  Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export const WEEKDAY_LABELS: Readonly<Record<number, string>> = {
  1: "Mon",
  2: "Tue",
  3: "Wed",
  4: "Thu",
  5: "Fri",
  6: "Sat",
  7: "Sun",
};

const WEEKDAY_NAMES: Readonly<Record<number, string>> = {
  1: "Mondays",
  2: "Tuesdays",
  3: "Wednesdays",
  4: "Thursdays",
  5: "Fridays",
  6: "Saturdays",
  7: "Sundays",
};

/** Monday first, ISO weekday numbers (1 = Mon .. 7 = Sun). */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 7] as const;

export function normalizeIsoDay(day: number): number {
  return day === 0 ? 7 : day;
}

function clock(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
    timeZone,
  }).format(date);
}

/** "today at 18:30", "tomorrow at 08:00" or "Fri 25 Dec at 08:00". */
export function whenPhrase(
  value: string,
  timeZone: string,
  now: Date = new Date(),
): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const dayKey = (moment: Date) =>
    new Intl.DateTimeFormat("en-CA", { timeZone }).format(moment);
  const key = dayKey(date);
  const day =
    key === dayKey(now)
      ? "today"
      : key === dayKey(new Date(now.getTime() + 86_400_000))
        ? "tomorrow"
        : new Intl.DateTimeFormat(resolveRegionalDateLocale(), {
            day: "numeric",
            month: "short",
            timeZone,
            weekday: "short",
          })
            .format(date)
            .replace(",", "");
  return `${day} at ${clock(date, timeZone)}`;
}

/** "Weekdays", "Mondays and Fridays" or "Mon, Wed, Fri". */
export function weeklyDaysLabel(days: readonly number[]): string {
  const set = new Set(days.map(normalizeIsoDay));
  if (set.size === 7) return "Every day";
  if (set.size === 5 && [1, 2, 3, 4, 5].every((day) => set.has(day))) {
    return "Weekdays";
  }
  if (set.size === 2 && set.has(6) && set.has(7)) return "Weekends";
  const picked = WEEK_ORDER.filter((day) => set.has(day));
  return picked.length <= 2
    ? picked.map((day) => WEEKDAY_NAMES[day]).join(" and ")
    : picked.map((day) => WEEKDAY_LABELS[day]).join(", ");
}

export function cadencePhrase(
  cadence: ScheduledTaskView["cadence"],
  timeZone: string,
): string {
  const zone = timeZone === LOCAL_TIME_ZONE ? "" : ` (${timeZone})`;
  if (cadence.kind === "one_off") {
    return `Once, ${whenPhrase(cadence.runAt, timeZone)}${zone}`;
  }
  if (cadence.kind === "hourly") {
    return cadence.everyHours === 1
      ? "Every hour"
      : `Every ${cadence.everyHours} hours`;
  }
  const days =
    cadence.kind === "weekly"
      ? weeklyDaysLabel(cadence.daysOfWeek)
      : "Every day";
  return `${days} at ${cadence.localTime}${zone}`;
}

export function formatLocalDateTimeInput(date: Date): string {
  const copy = new Date(date.getTime());
  copy.setSeconds(0, 0);
  return new Date(copy.getTime() - copy.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
}

export function validateOneOffRunAt(value: string):
  | { readonly ok: true; readonly iso: string }
  | {
      readonly ok: false;
      readonly message: string;
    } {
  const trimmed = value.trim();
  if (!trimmed) {
    return {
      ok: false,
      message: "Pick a future date and time, such as tomorrow at 09:00.",
    };
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return {
      ok: false,
      message: "Enter a valid future date and time, such as tomorrow at 09:00.",
    };
  }
  if (parsed.getTime() <= Date.now()) {
    return {
      ok: false,
      message:
        "That date and time is in the past. Pick a future date and time, such as tomorrow at 09:00.",
    };
  }
  return { ok: true, iso: parsed.toISOString() };
}

function getZoneParts(
  utcMs: number,
  timeZone: string,
): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly isoWeekday: number;
} {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
    month: "2-digit",
    timeZone,
    weekday: "short",
    year: "numeric",
  });
  const parts = formatter.formatToParts(new Date(utcMs));
  const lookup = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  const weekdayMap: Readonly<Record<string, number>> = {
    Fri: 5,
    Mon: 1,
    Sat: 6,
    Sun: 7,
    Thu: 4,
    Tue: 2,
    Wed: 3,
  };
  return {
    day: Number.parseInt(lookup("day"), 10),
    hour: Number.parseInt(lookup("hour"), 10),
    isoWeekday: weekdayMap[lookup("weekday")] ?? 1,
    minute: Number.parseInt(lookup("minute"), 10),
    month: Number.parseInt(lookup("month"), 10),
    year: Number.parseInt(lookup("year"), 10),
  };
}

function resolveZonedWallClock(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const firstParts = getZoneParts(targetAsUtc, timeZone);
  const firstAsUtc = Date.UTC(
    firstParts.year,
    firstParts.month - 1,
    firstParts.day,
    firstParts.hour,
    firstParts.minute,
    0,
    0,
  );
  const offset1 = firstAsUtc - targetAsUtc;
  const candidateMs = targetAsUtc - offset1;
  const secondParts = getZoneParts(candidateMs, timeZone);
  const secondAsUtc = Date.UTC(
    secondParts.year,
    secondParts.month - 1,
    secondParts.day,
    secondParts.hour,
    secondParts.minute,
    0,
    0,
  );
  const offset2 = secondAsUtc - candidateMs;
  if (offset2 === offset1) {
    return new Date(candidateMs);
  }
  // DST transition: shift once to honour the new local offset cleanly.
  return new Date(targetAsUtc - offset2);
}

/** When a schedule being written would first run, or undefined if it cannot. */
export function nextRun(input: {
  readonly cadence: Cadence;
  readonly days: readonly number[];
  readonly everyHours?: number;
  readonly localTime: string;
  readonly now?: Date;
  readonly runAt: string;
  readonly timeZone: string;
}): string | undefined {
  const now = input.now ?? new Date();

  if (input.cadence === "one_off") {
    const validated = validateOneOffRunAt(input.runAt);
    if (!validated.ok) return undefined;
    return validated.iso;
  }

  if (input.cadence === "hourly") {
    // On the hour, on hours that divide by the step.
    const from = (Math.floor(now.getTime() / 60_000) + 1) * 60_000;
    const { minute: past } = getZoneParts(from, input.timeZone);
    let at = from + ((60 - past) % 60) * 60_000;
    for (let tries = 0; tries <= 26; tries += 1, at += 3_600_000) {
      const local = getZoneParts(at, input.timeZone);
      if (local.minute === 0 && local.hour % (input.everyHours ?? 1) === 0) {
        return new Date(at).toISOString();
      }
    }
    return undefined;
  }

  const timeMatch = /^(\d{2}):(\d{2})$/u.exec(input.localTime.trim());
  if (!timeMatch) return undefined;
  const hour = Number.parseInt(timeMatch[1]!, 10);
  const minute = Number.parseInt(timeMatch[2]!, 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined;

  const allowedDays =
    input.cadence === "weekly"
      ? new Set(input.days.map(normalizeIsoDay))
      : new Set([1, 2, 3, 4, 5, 6, 7]);
  if (allowedDays.size === 0) return undefined;

  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: input.timeZone }).format();
  } catch {
    return undefined;
  }

  const nowParts = getZoneParts(now.getTime(), input.timeZone);
  const baseDateUtc = Date.UTC(
    nowParts.year,
    nowParts.month - 1,
    nowParts.day,
    12,
    0,
    0,
    0,
  );

  for (let offset = 0; offset < 400; offset += 1) {
    const probe = getZoneParts(
      baseDateUtc + offset * 24 * 60 * 60 * 1_000,
      input.timeZone,
    );
    if (!allowedDays.has(probe.isoWeekday)) continue;
    const candidate = resolveZonedWallClock(
      probe.year,
      probe.month,
      probe.day,
      hour,
      minute,
      input.timeZone,
    );
    if (candidate.getTime() <= now.getTime() + 1_000) continue;
    return candidate.toISOString();
  }

  return undefined;
}

/** The most a month of runs could cost, for the owner to judge beforehand. */
export function monthlyMaxCost(input: {
  readonly cadence: Cadence;
  readonly days: readonly number[];
  readonly everyHours?: number;
  readonly maxCostCentsPerRun: number;
}): string {
  const perRun = formatMoney(input.maxCostCentsPerRun);
  if (input.cadence === "one_off") return `Costs ${perRun} at most.`;
  const runs =
    input.cadence === "daily"
      ? 31
      : input.cadence === "hourly"
        ? (24 / (input.everyHours ?? 1)) * 31
        : Math.max(
            1,
            Math.round(new Set(input.days.map(normalizeIsoDay)).size * 4.35),
          );
  return `Costs ${perRun} a time at most, or ${formatMoney(input.maxCostCentsPerRun * runs)} a month.`;
}

export interface AttentionBlocker {
  readonly actionKind: "logs" | "pause" | "resume" | "run_now";
  readonly actionLabel: string;
  readonly message: string;
  readonly tone: "danger" | "warning";
}

export function classifyScheduleBlocker(
  schedule: ScheduledTaskView,
  logs: readonly ScheduleRunLogView[],
): AttentionBlocker | null {
  const latestRun = schedule.history[0];
  const latestLog = logs[0];
  const budget = schedule.budget;

  if (budget && budget.maxCostUsdCentsPerRun <= 0) {
    return {
      actionKind: schedule.status === "active" ? "pause" : "logs",
      actionLabel:
        schedule.status === "active" ? "Turn off" : "See what happened",
      message:
        "Its cost limit is $0.00, so it never runs. Edit it to raise the limit.",
      tone: "warning",
    };
  }

  const latestStatus = latestLog?.status ?? latestRun?.status;
  const errorCode = latestLog?.errorCode ?? latestRun?.errorCode;
  const errorDetail = latestLog?.errorMessage;

  if (errorCode === "daily_run_limit") {
    return {
      actionKind: "logs",
      actionLabel: "See what happened",
      message:
        "It has run as often as you allow in one day. It starts again tomorrow.",
      tone: "warning",
    };
  }
  if (errorCode === "cost_cap_exceeded") {
    return {
      actionKind: "logs",
      actionLabel: "See what happened",
      message: `It stopped early at its ${formatMoney(budget?.maxCostUsdCentsPerRun ?? DEFAULT_MAX_COST_CENTS)} cost limit.`,
      tone: "warning",
    };
  }
  if (errorCode === "duration_limit") {
    const mins = Math.max(
      1,
      Math.round((budget?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS) / 60_000),
    );
    return {
      actionKind: "logs",
      actionLabel: "See what happened",
      message: `It ran out of time after ${mins} minutes. Ask for less at once, or allow longer.`,
      tone: "warning",
    };
  }
  if (errorCode === "missed_run_skipped") {
    return {
      actionKind: schedule.status === "active" ? "run_now" : "resume",
      actionLabel: schedule.status === "active" ? "Run it now" : "Turn on",
      message:
        "It missed its last run because Teyrin was closed or the computer was asleep.",
      tone: "warning",
    };
  }
  if (
    errorCode === "paired_device_offline" ||
    errorCode === "paired_device_mismatch" ||
    errorCode === "paired_device_lease_expired"
  ) {
    return {
      actionKind: "logs",
      actionLabel: "See what happened",
      message:
        errorDetail ||
        "It was skipped because this computer was not available.",
      tone: "warning",
    };
  }
  if (latestStatus === "failed" || latestStatus === "cancelled") {
    return {
      actionKind: schedule.status === "active" ? "run_now" : "logs",
      actionLabel:
        schedule.status === "active" ? "Try again" : "See what happened",
      message:
        errorDetail ||
        (latestStatus === "cancelled"
          ? "The last run was stopped before it finished."
          : "The last run did not finish."),
      tone: "danger",
    };
  }
  if (latestStatus === "skipped") {
    return {
      actionKind: schedule.status === "active" ? "run_now" : "logs",
      actionLabel:
        schedule.status === "active" ? "Run it now" : "See what happened",
      message: errorDetail || "The last run was skipped.",
      tone: "warning",
    };
  }
  if (schedule.status === "active" && !schedule.nextRunAt) {
    return {
      actionKind: "pause",
      actionLabel: "Turn off",
      message: "It is on but has no next run. Edit it to choose a new time.",
      tone: "warning",
    };
  }

  return null;
}
