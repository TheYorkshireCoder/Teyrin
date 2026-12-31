import type { ChiefOfStaffBriefingSectionView } from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};

/** Something the owner told Teyrin they still have to do. */
export interface OwnerOpenItemV1 {
  readonly text: string;
  /** When it was saved or last changed (ISO). */
  readonly updatedAt: string;
}

export interface DatedOpenItemV1 extends OwnerOpenItemV1 {
  /** Whole days from today to the date in the text; undefined without one. */
  readonly daysAway?: number;
}

const DAY_MS = 86_400_000;
/** A date this long gone, or an undated item this old, stops being repeated. */
const PASSED_DAYS_SHOWN = 7;
const UNDATED_DAYS_SHOWN = 60;

const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];
const MONTH =
  "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DAY = "(\\d{1,2})(?:st|nd|rd|th)?";
const YEAR = "(?:,?\\s+(\\d{4}))?";
const DATE_RE = new RegExp(
  `\\b(\\d{4})-(\\d{2})-(\\d{2})\\b|\\b${DAY}\\s+(?:of\\s+)?${MONTH}\\b${YEAR}|\\b${MONTH}\\s+${DAY}\\b${YEAR}`,
  "giu",
);

function dayNumber(year: number, month: number, day: number) {
  const time = Date.UTC(year, month, day);
  const made = new Date(time);
  return made.getUTCMonth() === month && made.getUTCDate() === day
    ? Math.round(time / DAY_MS)
    : undefined;
}

const localDay = (date: Date) =>
  dayNumber(date.getFullYear(), date.getMonth(), date.getDate())!;

/** Days from `now` to the next date written in the text, or the last one gone. */
export function daysUntilDateIn(
  text: string,
  savedAt: string,
  now: Date,
): number | undefined {
  const saved = new Date(savedAt);
  const from = Number.isNaN(saved.getTime()) ? now : saved;
  const found: number[] = [];
  for (const match of text.matchAll(DATE_RE)) {
    let day: number | undefined;
    if (match[1]) {
      day = dayNumber(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    } else {
      const month = MONTHS.indexOf(
        (match[5] ?? match[7])!.slice(0, 3).toLowerCase(),
      );
      const date = Number(match[4] ?? match[8]);
      const year = match[6] ?? match[9];
      // Without a year it means the first such date after it was written down.
      day = year
        ? dayNumber(Number(year), month, date)
        : [from.getFullYear(), from.getFullYear() + 1]
            .map((next) => dayNumber(next, month, date))
            .find((next) => next !== undefined && next >= localDay(from));
    }
    if (day !== undefined) found.push(day - localDay(now));
  }
  const ahead = found.filter((days) => days >= 0);
  if (ahead.length > 0) return Math.min(...ahead);
  return found.length > 0 ? Math.max(...found) : undefined;
}

/**
 * "The shop launches on 14 February. Open item: write the welcome email."
 * reads better as the thing to do, with its background only when that holds
 * the date.
 */
function plainWords(text: string, item: OwnerOpenItemV1, now: Date): string {
  const parts =
    /^(.*?)[\s.;:,–-]*\b(?:open item|to do|todo)\s*:\s*(.+)$/iu.exec(text);
  if (!parts?.[2]) return text;
  const task = parts[2].charAt(0).toUpperCase() + parts[2].slice(1);
  const background = parts[1]!;
  return background &&
    daysUntilDateIn(task, item.updatedAt, now) === undefined &&
    daysUntilDateIn(background, item.updatedAt, now) !== undefined
    ? `${task.replace(/[.\s]+$/u, "")} (${background})`
    : task;
}

/** Soonest first, then anything just missed, then things without a date. */
export function orderOpenItems(
  items: readonly OwnerOpenItemV1[],
  now: Date,
): readonly DatedOpenItemV1[] {
  const seen = new Set<string>();
  const rank = (item: DatedOpenItemV1) =>
    item.daysAway === undefined ? 2 : item.daysAway < 0 ? 1 : 0;
  return items
    .flatMap((item): DatedOpenItemV1[] => {
      const text = plainWords(
        item.text.replace(/\s+/gu, " ").trim(),
        item,
        now,
      ).slice(0, 220);
      const key = text.toLowerCase();
      if (!text || seen.has(key)) return [];
      seen.add(key);
      const daysAway = daysUntilDateIn(text, item.updatedAt, now);
      if (daysAway !== undefined) {
        return daysAway < -PASSED_DAYS_SHOWN
          ? []
          : [{ text, updatedAt: item.updatedAt, daysAway }];
      }
      const age = (now.getTime() - Date.parse(item.updatedAt)) / DAY_MS;
      return age > UNDATED_DAYS_SHOWN
        ? []
        : [{ text, updatedAt: item.updatedAt }];
    })
    .sort(
      (left, right) =>
        rank(left) - rank(right) ||
        Math.abs(left.daysAway ?? 0) - Math.abs(right.daysAway ?? 0) ||
        right.updatedAt.localeCompare(left.updatedAt),
    );
}

/** Adds lines to one section of a briefing, making the section if needed. */
export function addBriefingItems(
  sections: readonly ChiefOfStaffBriefingSectionView[],
  kind: ChiefOfStaffBriefingSectionView["kind"],
  title: string,
  items: readonly string[],
): readonly ChiefOfStaffBriefingSectionView[] {
  if (items.length === 0) return sections;
  const existing = sections.find((section) => section.kind === kind);
  if (!existing) {
    const added = { kind, title, items };
    return kind === "today" ? [added, ...sections] : [...sections, added];
  }
  const known = new Set(existing.items.map((item) => item.toLowerCase()));
  return sections.map((section) =>
    section === existing
      ? {
          ...section,
          items: [
            ...section.items,
            ...items.filter((item) => !known.has(item.toLowerCase())),
          ],
        }
      : section,
  );
}
