/*
 * Working time. Every moment is a whole number of minutes since 1 January
 * 1970 on the project's own clock, with no time zone, so a programme reads the
 * same wherever it is opened.
 */

export const DAY = 1_440;
/** Far beyond any real programme; stops a calendar with no work looping. */
const MAX_DAYS = 60_000;

export interface WorkingPeriodV1 {
  /** Minutes after midnight. */
  readonly from: number;
  readonly to: number;
}

export interface HolidayV1 {
  /** Whole days since 1970, both included. */
  readonly from: number;
  readonly name: string;
  readonly to: number;
}

export interface ProgrammeCalendarV1 {
  readonly holidays: readonly HolidayV1[];
  readonly name: string;
  readonly periods: readonly WorkingPeriodV1[];
  /** Sunday is 0. */
  readonly workingDays: readonly number[];
}

export function dayNumber(isoDate: string): number {
  return Math.round(Date.parse(`${isoDate}T00:00:00Z`) / 86_400_000);
}

export function isoDay(day: number): string {
  return new Date(day * 86_400_000).toISOString().slice(0, 10);
}

/** 2026-01-05T08:00:00, the way both file formats write a moment. */
export function isoMoment(at: number): string {
  return new Date(at * 60_000).toISOString().slice(0, 19);
}

export function weekday(day: number): number {
  return (((day + 4) % 7) + 7) % 7;
}

/** Answers questions about one calendar, remembering which days are worked. */
export class WorkingTime {
  readonly dayMinutes: number;
  readonly #holidays = new Set<number>();
  readonly #days: ReadonlySet<number>;

  public constructor(readonly calendar: ProgrammeCalendarV1) {
    this.dayMinutes = calendar.periods.reduce(
      (sum, period) => sum + period.to - period.from,
      0,
    );
    this.#days = new Set(calendar.workingDays);
    for (const holiday of calendar.holidays)
      for (let day = holiday.from; day <= holiday.to; day += 1)
        this.#holidays.add(day);
  }

  works(day: number): boolean {
    return this.#days.has(weekday(day)) && !this.#holidays.has(day);
  }

  /** The first moment, now or later, when work can begin. */
  nextStart(at: number): number {
    let day = Math.floor(at / DAY);
    for (let tries = 0; tries < MAX_DAYS; tries += 1, day += 1) {
      if (!this.works(day)) continue;
      for (const period of this.calendar.periods)
        if (at < day * DAY + period.to)
          return Math.max(at, day * DAY + period.from);
    }
    throw new RangeError(`"${this.calendar.name}" has no working days left.`);
  }

  /** The last moment, now or earlier, when work can end. */
  previousEnd(at: number): number {
    let day = Math.floor(at / DAY);
    for (let tries = 0; tries < MAX_DAYS; tries += 1, day -= 1) {
      if (!this.works(day)) continue;
      for (const period of this.calendar.periods.toReversed())
        if (at > day * DAY + period.from)
          return Math.min(at, day * DAY + period.to);
    }
    throw new RangeError(`"${this.calendar.name}" has no working days left.`);
  }

  /** The moment `minutes` of work from `at` is done; back in time if negative. */
  add(at: number, minutes: number): number {
    let left = Math.abs(minutes);
    let now = at;
    while (left > 0) {
      if (minutes > 0) {
        now = this.nextStart(now);
        const end = this.#periodAt(now, false).to;
        const step = Math.min(left, end - now);
        now += step;
        left -= step;
      } else {
        now = this.previousEnd(now);
        const start = this.#periodAt(now, true).from;
        const step = Math.min(left, now - start);
        now -= step;
        left -= step;
      }
    }
    return now;
  }

  /** Working minutes from `start` to `end`; negative when `end` is earlier. */
  between(start: number, end: number): number {
    if (end < start) return -this.between(end, start);
    let total = 0;
    for (
      let day = Math.floor(start / DAY);
      day <= Math.floor(end / DAY);
      day += 1
    ) {
      if (!this.works(day)) continue;
      for (const period of this.calendar.periods)
        total += Math.max(
          0,
          Math.min(end, day * DAY + period.to) -
            Math.max(start, day * DAY + period.from),
        );
    }
    return total;
  }

  #periodAt(at: number, ending: boolean): WorkingPeriodV1 {
    const day = Math.floor((ending ? at - 1 : at) / DAY);
    const minute = at - day * DAY;
    const period = this.calendar.periods.find((entry) =>
      ending
        ? minute > entry.from && minute <= entry.to
        : minute >= entry.from && minute < entry.to,
    )!;
    return { from: day * DAY + period.from, to: day * DAY + period.to };
  }
}
