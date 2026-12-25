import { DOMParser, type Element } from "@xmldom/xmldom";

import { DocumentPlanError } from "../plan.js";
import { DAY, isoDay } from "./calendar.js";
import { HOLIDAY_CODES, publicHolidays } from "./holidays.js";
import { ACTIVITY_ID_FIELD, LINK_TYPES, MSPDI_NAMESPACE } from "./mspdi.js";
import { MAX_PROGRAMME_TASKS, type ProgrammeLinkV1 } from "./plan.js";
import type { ScheduledProgrammeV1 } from "./schedule.js";

type Entry = Record<string, unknown>;

/** A programme as a request, ready to be changed and scheduled again. */
export interface ReadProgrammeV1 {
  /** What the file held that a programme here can't carry. */
  readonly leftOut: readonly string[];
  readonly request: Entry & { readonly tasks: readonly Entry[] };
}

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MAX_XML_CHARS = 40 * 1024 * 1024;

export function isProjectXml(xml: string): boolean {
  return (
    xml.slice(0, 4_000).includes(MSPDI_NAMESPACE) &&
    /<Project[\s>]/u.test(xml.slice(0, 4_000))
  );
}

const children = (parent: Element | undefined, name: string): Element[] => {
  const found: Element[] = [];
  for (let node = parent?.firstChild; node; node = node.nextSibling)
    if (node.nodeType === 1 && (node as Element).localName === name)
      found.push(node as Element);
  return found;
};
const child = (parent: Element | undefined, name: string) =>
  children(parent, name)[0];
const value = (parent: Element | undefined, name: string): string =>
  child(parent, name)?.textContent?.trim() ?? "";

function minutes(duration: string): number {
  const match = /^PT(\d+)H(\d+)M(\d+)(?:\.\d+)?S$/u.exec(duration);
  return match ? Number(match[1]) * 60 + Number(match[2]) : 0;
}

/** Reads Microsoft Project XML, whether it was made here or in Project. */
export function readProjectXml(xml: string): ReadProgrammeV1 {
  if (!isProjectXml(xml) || xml.length > MAX_XML_CHARS)
    throw new DocumentPlanError(
      "That file is not a Microsoft Project XML programme. In Project, use Save As and choose XML.",
    );
  // A programme has no use for a DTD, and one can be made to grow without end.
  if (/<!(?:DOCTYPE|ENTITY)/iu.test(xml))
    throw new DocumentPlanError("That XML file declares a DTD.");
  let project: Element | null;
  try {
    project = new DOMParser({
      onError: (level, message) => {
        if (level !== "warning") throw new Error(message);
      },
    }).parseFromString(xml, "text/xml").documentElement;
  } catch {
    throw new DocumentPlanError("That Project XML file is damaged.");
  }
  if (!project) throw new DocumentPlanError("That Project XML file is empty.");
  const root = project;
  const leftOut: string[] = [];
  const dayMinutes = Number(value(root, "MinutesPerDay")) || 480;

  const calendarOf = new Map(
    children(child(root, "Calendars"), "Calendar").map((entry) => [
      value(entry, "UID"),
      entry,
    ]),
  );
  const readCalendar = (calendar: Element | undefined) => {
    const week = children(child(calendar, "WeekDays"), "WeekDay");
    const working = week.filter(
      (day) =>
        value(day, "DayType") !== "0" && value(day, "DayWorking") === "1",
    );
    const exceptions = children(child(calendar, "Exceptions"), "Exception");
    const spans = (
      exceptions.length > 0
        ? exceptions
        : week.filter((day) => value(day, "DayType") === "0")
    ).filter((one) => value(one, "DayWorking") !== "1");
    return {
      holidays: spans.flatMap((one) => {
        const period = child(one, "TimePeriod");
        const from = value(period, "FromDate").slice(0, 10);
        const to = value(period, "ToDate").slice(0, 10);
        return from && to
          ? [{ from, name: value(one, "Name") || "Holiday", to }]
          : [];
      }),
      hours: children(child(working[0], "WorkingTimes"), "WorkingTime").map(
        (period) => ({
          from: value(period, "FromTime").slice(0, 5),
          to: value(period, "ToTime").slice(0, 5).replace("00:00", "24:00"),
        }),
      ),
      workingDays: working.map(
        (day) => DAY_NAMES[Number(value(day, "DayType")) - 1],
      ),
    };
  };
  const site = readCalendar(calendarOf.get(value(root, "CalendarUID")));

  const entries = children(child(root, "Tasks"), "Task").filter(
    (task) => value(task, "IsNull") !== "1",
  );
  const named = entries.filter((task) => value(task, "OutlineLevel") !== "0");
  if (named.length === 0)
    throw new DocumentPlanError("That Project XML file has no tasks in it.");
  if (named.length > MAX_PROGRAMME_TASKS)
    throw new DocumentPlanError(
      `That programme has ${named.length} tasks; the most that can be revised here is ${MAX_PROGRAMME_TASKS}.`,
    );
  const ids = new Map<string, string>();
  const taken = new Set<string>();
  for (const task of named) {
    const own = children(task, "ExtendedAttribute").find(
      (field) => value(field, "FieldID") === ACTIVITY_ID_FIELD,
    );
    const given = value(own, "Value").slice(0, 40);
    const id =
      given && !taken.has(given) ? given : `T${value(task, "UID") || "0"}`;
    taken.add(id);
    ids.set(value(task, "UID"), id);
  }
  const groups = new Set(
    named.flatMap((task) =>
      value(task, "Summary") === "1" ? [value(task, "UID")] : [],
    ),
  );
  const resourceName = new Map(
    children(child(root, "Resources"), "Resource").map((one) => [
      value(one, "UID"),
      value(one, "Name"),
    ]),
  );
  const workedBy = new Map<string, string[]>();
  for (const one of children(child(root, "Assignments"), "Assignment")) {
    const name = resourceName.get(value(one, "ResourceUID"));
    if (!name) continue;
    const task = value(one, "TaskUID");
    workedBy.set(task, [...(workedBy.get(task) ?? []), name]);
  }

  const calendars = new Map<string, Entry>();
  let groupLinks = 0;
  let constraints = 0;
  let progress = 0;
  const above: string[] = [];
  const tasks = named.map((task): Entry => {
    const uid = value(task, "UID");
    const id = ids.get(uid)!;
    const level = Math.max(1, Number(value(task, "OutlineLevel")) || 1);
    above.length = level - 1;
    const parent = above.findLast(Boolean);
    above[level - 1] = id;
    const group = groups.has(uid);
    const due = value(task, "Deadline").slice(0, 10);
    const notes = value(task, "Notes");
    if (Number(value(task, "PercentComplete")) > 0) progress += 1;
    const base: Entry = {
      id,
      name: value(task, "Name") || id,
      ...(parent ? { parent } : {}),
      ...(due ? { deadline: due } : {}),
      ...(notes ? { notes } : {}),
    };
    if (group) {
      groupLinks += children(task, "PredecessorLink").length;
      return base;
    }
    const constraint = value(task, "ConstraintType");
    const pinned = constraint === "4" || constraint === "2";
    if (!pinned && constraint && constraint !== "0") constraints += 1;
    const calendarUid = value(task, "CalendarUID");
    const calendar =
      calendarUid !== value(root, "CalendarUID")
        ? calendarOf.get(calendarUid)
        : undefined;
    const calendarName = value(calendar, "Name");
    if (calendar && !calendars.has(calendarName)) {
      const read = readCalendar(calendar);
      if (JSON.stringify(read.hours) !== JSON.stringify(site.hours))
        leftOut.push(`the separate working hours of "${calendarName}"`);
      if (read.workingDays.length > 0)
        calendars.set(calendarName, {
          name: calendarName,
          workingDays: read.workingDays,
          worksHolidays: read.holidays.length === 0,
        });
    }
    const after = children(task, "PredecessorLink").flatMap((link) => {
      const before = value(link, "PredecessorUID");
      if (!ids.has(before) || groups.has(before)) {
        groupLinks += 1;
        return [];
      }
      return [
        {
          id: ids.get(before),
          lagDays: Number(value(link, "LinkLag")) / 10 / dayMinutes || 0,
          type: LINK_TYPES[Number(value(link, "Type") || 1)] ?? "FS",
        },
      ];
    });
    return {
      ...base,
      days:
        value(task, "Milestone") === "1" && !minutes(value(task, "Duration"))
          ? 0
          : minutes(value(task, "Duration")) / dayMinutes,
      ...(after.length > 0 ? { after } : {}),
      ...(calendars.has(calendarName) ? { calendar: calendarName } : {}),
      ...(workedBy.has(uid) ? { resources: workedBy.get(uid) } : {}),
      ...(pinned && value(task, "ConstraintDate")
        ? { startNoEarlierThan: value(task, "ConstraintDate").slice(0, 10) }
        : {}),
    };
  });
  if (groupLinks)
    leftOut.push(
      `${groupLinks} links to or from groups, which need linking to a task instead`,
    );
  if (constraints)
    leftOut.push(`${constraints} date constraints other than start no earlier`);
  if (progress) leftOut.push(`progress on ${progress} tasks`);

  const start = value(root, "StartDate").slice(0, 10);
  const kept = /\(([A-Z]{2}(?:-[A-Z]{2,3})?)\)$/u.exec(
    value(calendarOf.get(value(root, "CalendarUID")), "Name"),
  )?.[1];
  const region = start ? holidayRegion(site.holidays, start, kept) : undefined;
  const assumptions = value(
    entries.find((task) => value(task, "OutlineLevel") === "0"),
    "Notes",
  );
  // "Every day" is built in, so the file's own copy of it isn't needed.
  for (const name of calendars.keys())
    if (name.toLowerCase() === "every day") calendars.delete(name);
  return {
    leftOut,
    request: {
      ...(assumptions.startsWith("Assumptions: ")
        ? { assumptions: assumptions.slice(13).split(" | ") }
        : {}),
      ...(region ? { publicHolidays: region.code } : {}),
      calendars: [...calendars.values()],
      holidays: region ? region.others : site.holidays,
      startDate: start,
      tasks,
      title: value(root, "Title") || value(root, "Name") || "Programme",
      ...(site.workingDays.length > 0 ? { workingDays: site.workingDays } : {}),
      ...(site.hours.length > 0 ? { workingHours: site.hours } : {}),
    },
  };
}

/**
 * Which public holidays the file was made with, so a later finish keeps them
 * even past the last one written in it. The country that explains the most of
 * its days wins, so a part of a country with days of its own is not missed.
 */
export function holidayRegion(
  holidays: readonly { from: string; name: string; to: string }[],
  start: string,
  named: string | undefined,
) {
  const year = Number(start.slice(0, 4));
  const last = holidays.reduce(
    (latest, one) => (one.from > latest ? one.from : latest),
    "",
  );
  const written = new Set(
    holidays.flatMap((one) => (one.from === one.to ? [one.from] : [])),
  );
  if (written.size < 3) return undefined;
  const lastYear = Math.min(year + 10, Number(last.slice(0, 4)) || year);
  let best: { code: string; days: number } | undefined;
  for (const code of named && HOLIDAY_CODES.includes(named)
    ? [named]
    : HOLIDAY_CODES) {
    const expected = publicHolidays(code, year, lastYear)
      .map((one) => isoDay(one.from))
      .filter((day) => day >= start && day <= last);
    if (
      expected.length > Math.max(2, best?.days ?? 0) &&
      expected.every((day) => written.has(day))
    )
      best = { code, days: expected.length };
  }
  if (!best) return undefined;
  const known = new Set(
    publicHolidays(best.code, year - 1, year + 10).map((one) =>
      isoDay(one.from),
    ),
  );
  return {
    code: best.code,
    others: holidays.filter(
      (one) => one.from !== one.to || !known.has(one.from),
    ),
  };
}

/**
 * Applies changes to a programme: a task with a known id has the given parts
 * replaced, a new id is added after the last task beside it.
 */
export function reviseProgramme(
  request: ReadProgrammeV1["request"],
  changes: Readonly<Entry>,
): Entry {
  const { remove, tasks: changed, ...others } = changes;
  const gone = new Set(Array.isArray(remove) ? remove.map(String) : []);
  const known = new Set(request.tasks.map((task) => String(task["id"])));
  for (const id of gone)
    if (!known.has(id))
      throw new DocumentPlanError(
        `There is no task ${id} to remove. Use documents.read to see the ids.`,
      );
  // Removing a group takes what is in it.
  for (const task of request.tasks)
    if (gone.has(String(task["parent"]))) gone.add(String(task["id"]));
  const tasks = request.tasks.filter((task) => !gone.has(String(task["id"])));
  for (const entry of Array.isArray(changed) ? (changed as Entry[]) : []) {
    const id = String(entry?.["id"] ?? "");
    const at = tasks.findIndex((task) => task["id"] === id);
    if (at >= 0) tasks[at] = { ...tasks[at], ...entry };
    else tasks.push(entry);
  }
  return {
    ...request,
    ...others,
    tasks: tasks.map((task) =>
      Array.isArray(task["after"])
        ? {
            ...task,
            after: task["after"].filter(
              (link: unknown) =>
                !gone.has(
                  typeof link === "string"
                    ? link.trim()
                    : String((link as Entry | null)?.["id"]),
                ),
            ),
          }
        : task,
    ),
  };
}

/** Links as a planner writes them: "A20, B10 SS+5". */
export function linkText(links: readonly ProgrammeLinkV1[]): string {
  return links
    .map(({ id, lagDays, type }) => {
      const kind = type === "FS" && !lagDays ? "" : ` ${type}`;
      const lag = lagDays ? `${lagDays > 0 ? "+" : ""}${lagDays}` : "";
      return `${id}${kind}${lag}`;
    })
    .join(", ");
}

/** The programme as lines to read: one for each activity. */
export function describeProgramme(programme: ScheduledProgrammeV1): string[] {
  const site = programme.plan.calendars[0]!;
  const dayMinutes = site.periods.reduce(
    (sum, one) => sum + one.to - one.from,
    0,
  );
  const inDays = (minutes: number) =>
    Math.round((minutes / dayMinutes) * 10) / 10;
  return programme.tasks.map((one) => {
    const { task } = one;
    const dates = `${isoDay(Math.floor(one.start / DAY))} to ${isoDay(Math.floor(one.finish / DAY))}`;
    const detail = one.group
      ? ["group", dates]
      : [
          one.minutes ? `${inDays(one.minutes)}d` : "milestone",
          one.minutes ? dates : dates.slice(-10),
          task.links.length ? `after ${linkText(task.links)}` : "",
          one.critical
            ? "critical"
            : `float ${inDays(one.totalFloat)}d${one.driving ? ", drives the finish" : ""}`,
          task.calendar
            ? programme.plan.calendars[task.calendar]!.name.toLowerCase()
            : "",
          task.resources.join(", "),
        ];
    return `${"  ".repeat(one.depth)}${task.id} ${task.name} | ${detail.filter(Boolean).join(" | ")}`;
  });
}
