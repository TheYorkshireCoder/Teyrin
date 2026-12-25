import { DocumentPlanError } from "../plan.js";
import { printedWords } from "../printed-words.js";
import {
  dayNumber,
  isoDay,
  type HolidayV1,
  type ProgrammeCalendarV1,
  type WorkingPeriodV1,
} from "./calendar.js";
import {
  HOLIDAY_CODES,
  holidayCalendar,
  publicHolidays,
  type HolidayCalendarV1,
} from "./holidays.js";

export type LinkTypeV1 = "FF" | "FS" | "SF" | "SS";

export interface ProgrammeLinkV1 {
  readonly id: string;
  /** Working days on the later task's calendar; negative for an overlap. */
  readonly lagDays: number;
  readonly type: LinkTypeV1;
}

export interface ProgrammeTaskV1 {
  /** Index into `calendars`; the first is the project's own. */
  readonly calendar: number;
  /** Days since 1970. Shown and warned about; never moves the task. */
  readonly deadline?: number;
  readonly days: number;
  readonly id: string;
  readonly links: readonly ProgrammeLinkV1[];
  readonly name: string;
  readonly notes?: string;
  readonly parent?: string;
  readonly resources: readonly string[];
  /** Days since 1970. */
  readonly startNoEarlierThan?: number;
}

export interface ProgrammePlanV1 {
  readonly assumptions: readonly string[];
  readonly calendars: readonly ProgrammeCalendarV1[];
  /** Two letters, when the programme says whose public holidays it keeps. */
  readonly country?: string;
  /** Words printed on the chart, by their English ones, in another language. */
  readonly labels: Readonly<Record<string, string>>;
  /** A language code such as de or pt-BR; English when absent. */
  readonly language?: string;
  readonly start: number;
  /** In programme order: every group is followed by what is in it. */
  readonly tasks: readonly ProgrammeTaskV1[];
  readonly title: string;
}

/** Everything the charts say that is not the planner's own words. */
export const PROGRAMME_LABELS = [
  "ID",
  "Activity",
  "Days",
  "Start",
  "Finish",
  "Float",
  "Critical",
  "Has float",
  "Milestone",
  "Deadline",
  "Starts",
  "Finishes",
  "working days",
  "activities",
  "Type",
  "Stage",
  "After",
  "Trades",
  "Yes",
  "Assumptions",
  "Critical path",
  "Working time",
  "Notes and sources",
  "Not worked",
  "all week",
  "including holidays",
  "Programme",
  "Basis of this programme",
  "Page",
] as const;
export type ProgrammeLabelV1 = (typeof PROGRAMME_LABELS)[number];

/** The word to print, in the programme's own language where it was given. */
export function programmeLabel(
  plan: ProgrammePlanV1,
  label: ProgrammeLabelV1,
): string {
  return plan.labels[label] ?? label;
}

export const isEnglish = (language: string | undefined) =>
  !language || /^en\b/iu.test(language);

export const MAX_PROGRAMME_TASKS = 2_000;
/** Work that carries on through weekends and holidays: curing, lead times. */
export const EVERY_DAY = "every day";
const MAX_DEPTH = 8;
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

type Raw = Readonly<Record<string, unknown>>;

function fail(message: string): never {
  throw new DocumentPlanError(message);
}

function record(value: unknown, where: string): Raw {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(`${where} must be an object.`);
  return value as Raw;
}

function list(value: unknown, where: string, max: number): readonly unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(`${where} must be a list.`);
  if (value.length > max) fail(`${where} can have at most ${max} entries.`);
  return value;
}

/** One tidy line: both file formats break on control characters. */
function text(value: unknown, where: string, max: number): string {
  if (typeof value !== "string" && typeof value !== "number")
    fail(`${where} must be text.`);
  const clean = String(value)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!clean) fail(`${where} is empty.`);
  return [...clean].slice(0, max).join("");
}

function date(value: unknown, where: string): number {
  const iso = typeof value === "string" ? value.trim().slice(0, 10) : "";
  const day = /^\d{4}-\d{2}-\d{2}$/u.test(iso) ? dayNumber(iso) : Number.NaN;
  if (
    !Number.isFinite(day) ||
    new Date(day * 86_400_000).toISOString().slice(0, 10) !== iso
  )
    fail(`${where} must be a real date written YYYY-MM-DD.`);
  if (iso < "1990" || iso > "2100") fail(`${where} is outside 1990 to 2099.`);
  return day;
}

function halfDays(value: unknown, where: string, low: number): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    fail(`${where} must be a number of days.`);
  if (value < low || value > 5_000)
    fail(`${where} must be between ${low} and 5000 days.`);
  return Math.round(value * 4) / 4;
}

function workingDays(value: unknown, where: string): readonly number[] {
  const days = list(value, where, 7).map((entry) => {
    const index = DAY_NAMES.indexOf(String(entry).slice(0, 3).toLowerCase());
    if (index < 0) fail(`${where} has "${String(entry)}", which is not a day.`);
    return index;
  });
  return [...new Set(days)].sort((a, b) => a - b);
}

function clock(value: unknown, where: string): number {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(String(value));
  const minutes = match ? Number(match[1]) * 60 + Number(match[2]) : -1;
  if (!match || Number(match[2]) > 59 || minutes > 1_440)
    fail(`${where} must be a time such as 08:00.`);
  return minutes;
}

function periods(value: unknown): readonly WorkingPeriodV1[] {
  const read = list(value, "workingHours", 4).map((entry, index) => {
    const raw = record(entry, `workingHours ${index + 1}`);
    return {
      from: clock(raw["from"], `workingHours ${index + 1} from`),
      to: clock(raw["to"], `workingHours ${index + 1} to`),
    };
  });
  if (read.length === 0)
    return [
      { from: 480, to: 720 },
      { from: 780, to: 1_020 },
    ];
  read.forEach((period, index) => {
    if (
      period.to <= period.from ||
      (index && period.from < read[index - 1]!.to)
    )
      fail(
        "workingHours must run in order through one day without overlapping.",
      );
  });
  return read;
}

/** The country whose public holidays the programme keeps, if it names one. */
function holidayRegion(raw: Raw): HolidayCalendarV1 | undefined {
  // Programmes made before other countries were known said bankHolidays.
  const wanted = raw["publicHolidays"] ?? raw["bankHolidays"];
  if (wanted === undefined || wanted === "none") return undefined;
  const found = holidayCalendar(String(wanted).trim());
  if (!found)
    fail(
      `There is no public holiday calendar for "${String(wanted)}". Use a country such as US, or one with a region such as GB-SCT, DE-BY or AU-NSW: ${HOLIDAY_CODES.join(", ")}. For anywhere else, set none and list the days in holidays.`,
    );
  return found;
}

function holidays(
  raw: Raw,
  start: number,
  region: HolidayCalendarV1 | undefined,
): readonly HolidayV1[] {
  const own = list(raw["holidays"], "holidays", 200).map((entry, index) => {
    const where = `holidays ${index + 1}`;
    const value = record(entry, where);
    const from = date(value["from"], `${where} from`);
    const to =
      value["to"] === undefined ? from : date(value["to"], `${where} to`);
    if (to < from || to - from > 366)
      fail(`${where} must end after it starts, within a year.`);
    return { from, name: text(value["name"] ?? "Holiday", where, 60), to };
  });
  if (!region) return own;
  const year = new Date(start * 86_400_000).getUTCFullYear();
  const covered = (day: number) =>
    own.some((entry) => day >= entry.from && day <= entry.to);
  return [
    ...own,
    ...publicHolidays(region.code, year, year + 10).filter(
      (entry) => !covered(entry.from),
    ),
  ].sort((left, right) => left.from - right.from);
}

function link(
  value: unknown,
  where: string,
  ids: ReadonlySet<string>,
): ProgrammeLinkV1 {
  // "A20", "A20 SS", "A20FS+5" and "A20 FF-2d" are how planners write them.
  if (typeof value === "string") {
    const whole = value.trim();
    if (ids.has(whole)) return { id: whole, lagDays: 0, type: "FS" };
    const match =
      /^(.+?)\s*(FS|SS|FF|SF)?\s*(?:([+-])\s*(\d+(?:\.\d+)?)\s*d?)?$/iu.exec(
        whole,
      );
    if (!match) fail(`${where} could not be read.`);
    return {
      id: text(match[1], where, 40),
      lagDays: match[4] ? Number(`${match[3]}${match[4]}`) : 0,
      type: (match[2]?.toUpperCase() ?? "FS") as LinkTypeV1,
    };
  }
  const raw = record(value, where);
  const type = String(raw["type"] ?? "FS").toUpperCase();
  if (!["FF", "FS", "SF", "SS"].includes(type))
    fail(`${where} type must be FS, SS, FF or SF.`);
  return {
    id: text(raw["id"], `${where} id`, 40),
    lagDays:
      raw["lagDays"] === undefined
        ? 0
        : halfDays(raw["lagDays"], `${where} lagDays`, -500),
    type: type as LinkTypeV1,
  };
}

function languageOf(raw: Raw): string | undefined {
  const given = raw["language"];
  if (given === undefined || given === "") return undefined;
  try {
    return Intl.getCanonicalLocales(String(given))[0];
  } catch {
    fail("language must be a code such as de, fr-CA or ar.");
  }
}

function labelsOf(raw: Raw): Readonly<Record<string, string>> {
  const language = raw["language"];
  const built = printedWords(
    "programme",
    PROGRAMME_LABELS,
    typeof language === "string" ? language.replaceAll("_", "-") : undefined,
  );
  const given = raw["labels"];
  if (given === undefined) return built;
  const words = record(given, "labels");
  return {
    ...built,
    ...Object.fromEntries(
      PROGRAMME_LABELS.flatMap((label) =>
        typeof words[label] === "string" && words[label].trim()
          ? [[label, text(words[label], `labels ${label}`, 60)]]
          : [],
      ),
    ),
  };
}

/** Checks a programme from the model and puts its tasks in programme order. */
export function parseProgrammePlan(value: unknown): ProgrammePlanV1 {
  const raw = record(value, "The programme");
  const title = text(raw["title"], "title", 200).replace(/[|<>]/gu, "-");
  const start = date(raw["startDate"], "startDate");
  const hours = periods(raw["workingHours"]);
  const language = languageOf(raw);
  const region = holidayRegion(raw);
  const closed = holidays(raw, start, region);
  const days = workingDays(raw["workingDays"], "workingDays");
  const calendars: ProgrammeCalendarV1[] = [
    {
      holidays: closed,
      // The code lets a later revision find the same holidays again.
      name: `Site working week${region ? ` (${region.code})` : ""}`,
      periods: hours,
      workingDays: days.length
        ? days
        : (region?.workingDays ?? [1, 2, 3, 4, 5]),
    },
    {
      holidays: [],
      name: "Every day",
      periods: hours,
      workingDays: [0, 1, 2, 3, 4, 5, 6],
    },
  ];
  list(raw["calendars"], "calendars", 10).forEach((entry, index) => {
    const where = `calendars ${index + 1}`;
    const given = record(entry, where);
    const own = workingDays(given["workingDays"], `${where} workingDays`);
    if (own.length === 0) fail(`${where} needs workingDays.`);
    const name = text(given["name"], `${where} name`, 60);
    if (
      calendars.some((known) => known.name.toLowerCase() === name.toLowerCase())
    )
      fail(`There are two calendars called "${name}".`);
    calendars.push({
      holidays: given["worksHolidays"] === true ? [] : closed,
      name,
      periods: hours,
      workingDays: own,
    });
  });

  const entries = list(raw["tasks"], "tasks", MAX_PROGRAMME_TASKS);
  if (entries.length === 0) fail("tasks is empty.");
  const ids = new Set(
    entries.map((entry) => String((entry as Raw | null)?.["id"] ?? "").trim()),
  );
  const byId = new Map<string, ProgrammeTaskV1>();
  for (const [index, entry] of entries.entries()) {
    const given = record(entry, `Task ${index + 1}`);
    const id = text(given["id"], `Task ${index + 1} id`, 40);
    const where = `Task ${id}`;
    if (byId.has(id)) fail(`Two tasks have the id ${id}.`);
    const wanted =
      given["calendar"] === undefined
        ? calendars[0]!.name
        : String(given["calendar"]).replace(/_/gu, " ");
    const calendar = calendars.findIndex(
      (known) => known.name.toLowerCase() === wanted.trim().toLowerCase(),
    );
    if (calendar < 0)
      fail(
        `${where} uses the calendar "${wanted}". Use ${EVERY_DAY}, or list it in calendars.`,
      );
    const resources = list(given["resources"], `${where} resources`, 20).map(
      (name) => text(name, `${where} resource`, 80).replace(/[;,[\]]/gu, " "),
    );
    byId.set(id, {
      calendar,
      days:
        given["days"] === undefined
          ? 0
          : halfDays(given["days"], `${where} days`, 0),
      ...(given["deadline"] === undefined
        ? {}
        : { deadline: date(given["deadline"], `${where} deadline`) }),
      id,
      links: list(given["after"], `${where} after`, 100).map((one, at) =>
        link(one, `${where} after ${at + 1}`, ids),
      ),
      name: text(given["name"], `${where} name`, 240),
      ...(typeof given["notes"] === "string" && given["notes"].trim()
        ? { notes: text(given["notes"], `${where} notes`, 2_000) }
        : {}),
      ...(given["parent"] === undefined || given["parent"] === ""
        ? {}
        : { parent: text(given["parent"], `${where} parent`, 40) }),
      resources: [...new Set(resources)],
      ...(given["startNoEarlierThan"] === undefined
        ? {}
        : {
            startNoEarlierThan: date(
              given["startNoEarlierThan"],
              `${where} startNoEarlierThan`,
            ),
          }),
    });
  }

  const inside = new Map<string | undefined, ProgrammeTaskV1[]>();
  for (const task of byId.values()) {
    if (task.parent !== undefined && !byId.has(task.parent))
      fail(`Task ${task.id} is in ${task.parent}, which does not exist.`);
    inside.set(task.parent, [...(inside.get(task.parent) ?? []), task]);
  }
  for (const task of byId.values()) {
    if (
      inside.has(task.id) &&
      (task.links.length > 0 || task.startNoEarlierThan)
    )
      fail(
        `${task.id} (${task.name}) is a group, so its dates come from the tasks in it. Put its links on those tasks.`,
      );
    const seen = new Set<string>();
    for (const one of task.links) {
      if (one.id === task.id) fail(`Task ${task.id} follows itself.`);
      if (!byId.has(one.id))
        fail(`Task ${task.id} follows ${one.id}, which does not exist.`);
      if (inside.has(one.id))
        fail(
          `Task ${task.id} follows ${one.id}, which is a group. Link it to a task in that group.`,
        );
      if (seen.has(one.id))
        fail(`Task ${task.id} is linked to ${one.id} twice. Keep one link.`);
      seen.add(one.id);
    }
  }
  const tasks: ProgrammeTaskV1[] = [];
  const place = (parent: string | undefined, depth: number) => {
    if (depth > MAX_DEPTH) fail(`Groups can be at most ${MAX_DEPTH} deep.`);
    for (const task of inside.get(parent) ?? []) {
      tasks.push(task);
      place(task.id, depth + 1);
    }
  };
  place(undefined, 0);
  if (tasks.length < byId.size)
    fail("Some groups contain each other. Check the parent of each task.");
  const assumptions = list(raw["assumptions"], "assumptions", 60).map(
    (entry, at) => text(entry, `assumptions ${at + 1}`, 600),
  );
  return {
    assumptions:
      region?.caution && !assumptions.includes(region.caution)
        ? [...assumptions, region.caution]
        : assumptions,
    calendars,
    ...(region ? { country: region.code.slice(0, 2) } : {}),
    labels: labelsOf(raw),
    ...(language ? { language } : {}),
    start,
    tasks,
    title,
  };
}

const FEASTS: Readonly<Record<string, string>> = {
  "easter monday": "Easter Monday",
  "good friday": "Good Friday",
};

/**
 * Sends back a request that would make a neat but useless programme. Only for
 * what a model writes: an imported file may well have loose activities.
 */
export function checkProgrammeRequest(raw: Raw, isNew: boolean): void {
  if (raw["deadline"] !== undefined)
    fail("Put deadline on the completion milestone in tasks, not at the top.");
  for (const entry of list(raw["holidays"], "holidays", 200)) {
    const one = record(entry, "holidays");
    const feast = FEASTS[String(one["name"]).trim().toLowerCase()];
    if (!feast) continue;
    const day = date(one["from"], feast);
    const year = Number(isoDay(day).slice(0, 4));
    const dates = ["GB-ENG", "GR"].map(
      (code) =>
        publicHolidays(code, year, year).find(
          (holiday) => holiday.name === feast,
        )!.from,
    );
    if (!dates.includes(day))
      fail(
        `${feast} ${year} is ${isoDay(dates[0]!)}${dates[0] === dates[1] ? "" : ` (Orthodox ${isoDay(dates[1]!)})`}, not ${isoDay(day)}. Leave public holidays out of holidays and set publicHolidays to the country.`,
      );
  }
  if (!isNew) return;
  const work = list(raw["tasks"], "tasks", MAX_PROGRAMME_TASKS)
    .map((entry) => record(entry, "tasks"))
    .filter((task) => task["days"] !== undefined);
  const loose = work.filter(
    (task) =>
      list(task["after"], "after", 100).length === 0 &&
      task["startNoEarlierThan"] === undefined,
  );
  if (loose.length > 3 && loose.length > work.length / 2)
    fail(
      `${loose.length} of ${work.length} activities have nothing before them, so they would all start on day one. Give each one after, for example "after": ["A10"], in the order the work is built. Only the first activity should have nothing before it.`,
    );
}
