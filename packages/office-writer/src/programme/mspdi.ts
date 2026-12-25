import { currencyDecimals, currencyOf, currencySymbol } from "../locale.js";
import { escapeXml } from "../xml.js";
import { DAY, isoDay, isoMoment, type HolidayV1 } from "./calendar.js";
import type { LinkTypeV1 } from "./plan.js";
import type { ScheduledProgrammeV1, ScheduledTaskV1 } from "./schedule.js";

export const MSPDI_NAMESPACE = "http://schemas.microsoft.com/project";
/** Where a task's own id is kept, so it survives a trip through Project. */
export const ACTIVITY_ID_FIELD = "188743731";
export const LINK_TYPES: readonly LinkTypeV1[] = ["FF", "FS", "SF", "SS"];

/** Holidays from the start until a year past the finish, to allow for delay. */
export function holidayMatters(
  programme: ScheduledProgrammeV1,
  holiday: HolidayV1,
): boolean {
  return (
    holiday.to * DAY >= programme.start - 31 * DAY &&
    holiday.from * DAY <= programme.finish + 366 * DAY
  );
}

/** The most jobs a trade is on at once: how many gangs the dates assume. */
export function gangsNeeded(
  programme: ScheduledProgrammeV1,
  resource: string,
): number {
  const jobs = programme.tasks.filter(
    (one) =>
      !one.group && one.minutes > 0 && one.task.resources.includes(resource),
  );
  return Math.max(
    1,
    ...jobs.map(
      (one) =>
        jobs.filter(
          (other) => other.start <= one.start && other.finish > one.start,
        ).length,
    ),
  );
}

type Value = boolean | number | string | undefined;

function tag(name: string, value: Value): string {
  if (value === undefined) return "";
  const text = typeof value === "boolean" ? (value ? "1" : "0") : String(value);
  return `<${name}>${escapeXml(text)}</${name}>`;
}

function clock(minutes: number): string {
  // A shift that ends at midnight is written as 00:00 the next day.
  return isoMoment(minutes % DAY).slice(11);
}

function duration(minutes: number): string {
  return `PT${Math.floor(minutes / 60)}H${minutes % 60}M0S`;
}

/**
 * The programme as Microsoft Project XML, which Asta Powerproject and
 * Primavera P6 also import. Elements must keep Microsoft's order.
 */
export function buildProjectXml(
  programme: ScheduledProgrammeV1,
  options: { readonly created?: Date; readonly currency?: string } = {},
): string {
  const { plan, tasks } = programme;
  const currency = options.currency ?? currencyOf(plan.country) ?? "USD";
  const [site] = plan.calendars;
  const periods = site!.periods;
  const dayMinutes = periods.reduce((sum, one) => sum + one.to - one.from, 0);
  const uid = new Map(tasks.map((one, index) => [one.task.id, index + 1]));
  const used = new Set(tasks.map((one) => one.task.calendar));

  const calendars = plan.calendars.flatMap((calendar, index) => {
    if (index > 0 && !used.has(index)) return [];
    const times = `<WorkingTimes>${periods
      .map(
        (period) =>
          `<WorkingTime>${tag("FromTime", clock(period.from))}${tag("ToTime", clock(period.to))}</WorkingTime>`,
      )
      .join("")}</WorkingTimes>`;
    const span = (from: number, to: number) =>
      `<TimePeriod>${tag("FromDate", `${isoDay(from)}T00:00:00`)}${tag("ToDate", `${isoDay(to)}T23:59:00`)}</TimePeriod>`;
    const closed = calendar.holidays.filter((one) =>
      holidayMatters(programme, one),
    );
    return [
      `<Calendar>${tag("UID", index + 1)}${tag("Name", calendar.name)}${tag("IsBaseCalendar", true)}${tag("BaseCalendarUID", -1)}<WeekDays>`,
      ...[0, 1, 2, 3, 4, 5, 6].map((day) => {
        const working = calendar.workingDays.includes(day);
        return `<WeekDay>${tag("DayType", day + 1)}${tag("DayWorking", working)}${working ? times : ""}</WeekDay>`;
      }),
      // Project writes holidays both ways; older readers know only this one.
      ...closed.map(
        (one) =>
          `<WeekDay>${tag("DayType", 0)}${tag("DayWorking", false)}${span(one.from, one.to)}</WeekDay>`,
      ),
      "</WeekDays>",
      closed.length > 0
        ? `<Exceptions>${closed
            .map(
              (one) =>
                `<Exception>${tag("EnteredByOccurrences", false)}${span(one.from, one.to)}${tag("Occurrences", 1)}${tag("Name", one.name)}${tag("Type", 1)}${tag("DayWorking", false)}</Exception>`,
            )
            .join("")}</Exceptions>`
        : "",
      "</Calendar>",
    ];
  });

  const counters: number[] = [];
  const taskXml = (one: ScheduledTaskV1): string => {
    counters.length = one.depth + 1;
    counters[one.depth] = (counters[one.depth] ?? 0) + 1;
    const outline = counters.join(".");
    const { task } = one;
    const id = uid.get(task.id)!;
    const milestone = !one.group && one.minutes === 0;

    return [
      "<Task>",
      tag("UID", id),
      tag("ID", id),
      tag("Name", task.name),
      tag("Type", 1),
      tag("IsNull", false),
      tag("WBS", outline),
      tag("OutlineNumber", outline),
      tag("OutlineLevel", one.depth + 1),
      tag("Priority", 500),
      tag("Start", isoMoment(one.start)),
      tag("Finish", isoMoment(one.finish)),
      tag("Duration", duration(one.minutes)),
      tag("DurationFormat", 7),
      tag("ResumeValid", false),
      tag("EffortDriven", false),
      tag("Recurring", false),
      tag("OverAllocated", false),
      tag("Estimated", false),
      tag("Milestone", milestone),
      tag("Summary", one.group),
      tag("Critical", one.critical),
      tag("IsSubproject", false),
      tag("IsSubprojectReadOnly", false),
      tag("ExternalTask", false),
      tag("EarlyStart", isoMoment(one.start)),
      tag("EarlyFinish", isoMoment(one.finish)),
      tag("LateStart", isoMoment(one.lateStart)),
      tag("LateFinish", isoMoment(one.lateFinish)),
      tag(
        "FreeSlack",
        Math.min(one.freeFloat, Math.max(0, one.totalFloat)) * 10,
      ),
      tag("TotalSlack", one.totalFloat * 10),
      tag("FixedCostAccrual", 3),
      tag("PercentComplete", 0),
      tag("PercentWorkComplete", 0),
      tag("ActualDuration", duration(0)),
      tag("RemainingDuration", duration(one.minutes)),
      tag("ConstraintType", one.pinned === undefined ? 0 : 4),
      tag("CalendarUID", task.calendar > 0 ? task.calendar + 1 : -1),
      one.pinned === undefined
        ? ""
        : tag("ConstraintDate", isoMoment(one.pinned)),
      task.deadline === undefined
        ? ""
        : tag("Deadline", isoMoment(task.deadline * DAY + periods.at(-1)!.to)),
      tag("LevelAssignments", true),
      tag("LevelingCanSplit", true),
      tag("IgnoreResourceCalendar", task.calendar > 0),
      tag("Notes", task.notes),
      tag("HideBar", false),
      tag("Rollup", false),
      ...task.links.map(
        (link) =>
          `<PredecessorLink>${tag("PredecessorUID", uid.get(link.id))}${tag("Type", LINK_TYPES.indexOf(link.type))}${tag("CrossProject", false)}${tag("LinkLag", Math.round(link.lagDays * dayMinutes * 10))}${tag("LagFormat", 7)}</PredecessorLink>`,
      ),
      `<ExtendedAttribute>${tag("FieldID", ACTIVITY_ID_FIELD)}${tag("Value", task.id)}</ExtendedAttribute>`,
      "</Task>",
    ].join("");
  };

  const named = [
    ...new Set(tasks.flatMap((one) => (one.group ? [] : one.task.resources))),
  ];
  const resourceCalendar = (index: number) => plan.calendars.length + index + 1;
  const work = tasks.filter((one) => !one.group && one.minutes > 0);
  const assignments = work.flatMap((one) =>
    one.task.resources.map((name) => ({ name, one })),
  );
  const created = isoMoment(
    Math.floor((options.created ?? new Date()).getTime() / 60_000),
  );
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n',
    `<Project xmlns="${MSPDI_NAMESPACE}">`,
    tag("SaveVersion", 14),
    tag("Name", `${plan.title}.xml`),
    tag("Title", plan.title),
    tag("CreationDate", created),
    tag("LastSaved", created),
    tag("ScheduleFromStart", true),
    tag("StartDate", isoMoment(programme.start)),
    tag("FinishDate", isoMoment(programme.finish)),
    tag("FYStartDate", 1),
    tag("CriticalSlackLimit", 0),
    tag("CurrencyDigits", currencyDecimals(currency)),
    tag("CurrencySymbol", currencySymbol(currency)),
    tag("CurrencyCode", currency),
    tag("CurrencySymbolPosition", 0),
    tag("CalendarUID", 1),
    tag("DefaultStartTime", clock(periods[0]!.from)),
    tag("DefaultFinishTime", clock(periods.at(-1)!.to)),
    tag("MinutesPerDay", dayMinutes),
    tag("MinutesPerWeek", dayMinutes * site!.workingDays.length),
    tag("DaysPerMonth", 20),
    tag("DefaultTaskType", 1),
    tag("DefaultFixedCostAccrual", 3),
    tag("DurationFormat", 7),
    tag("WorkFormat", 2),
    tag("HonorConstraints", true),
    tag("MultipleCriticalPaths", false),
    tag("NewTasksEffortDriven", false),
    tag("NewTasksEstimated", false),
    tag("WeekStartDay", 1),
    tag("Autolink", false),
    `<ExtendedAttributes><ExtendedAttribute>${tag("FieldID", ACTIVITY_ID_FIELD)}${tag("FieldName", "Text1")}${tag("Alias", "Activity ID")}</ExtendedAttribute></ExtendedAttributes>`,
    "<Calendars>",
    ...calendars,
    // Project dates a task by its resource's calendar, so each follows the site's.
    ...named.map(
      (name, index) =>
        `<Calendar>${tag("UID", resourceCalendar(index))}${tag("Name", name)}${tag("IsBaseCalendar", false)}${tag("BaseCalendarUID", 1)}</Calendar>`,
    ),
    "</Calendars><Tasks>",
    "<Task>",
    tag("UID", 0),
    tag("ID", 0),
    tag("Name", plan.title),
    tag("Type", 1),
    tag("IsNull", false),
    tag("WBS", "0"),
    tag("OutlineNumber", "0"),
    tag("OutlineLevel", 0),
    tag("Start", isoMoment(programme.start)),
    tag("Finish", isoMoment(programme.finish)),
    tag("Milestone", false),
    tag("Summary", true),
    plan.assumptions.length > 0
      ? tag("Notes", `Assumptions: ${plan.assumptions.join(" | ")}`)
      : "",
    "</Task>",
    ...tasks.map(taskXml),
    "</Tasks><Resources>",
    ...named.map((name, index) => {
      const units = gangsNeeded(programme, name);
      return `<Resource>${tag("UID", index + 1)}${tag("ID", index + 1)}${tag("Name", name)}${tag("Type", 1)}${tag("IsNull", false)}${tag("MaxUnits", units)}${tag("PeakUnits", units)}${tag("CanLevel", true)}${tag("AccrueAt", 3)}${tag("CalendarUID", resourceCalendar(index))}</Resource>`;
    }),
    "</Resources><Assignments>",
    ...assignments.map(
      ({ name, one }, index) =>
        `<Assignment>${tag("UID", index + 1)}${tag("TaskUID", uid.get(one.task.id))}${tag("ResourceUID", named.indexOf(name) + 1)}${tag("Finish", isoMoment(one.finish))}${tag("RemainingWork", duration(one.minutes))}${tag("Start", isoMoment(one.start))}${tag("Units", 1)}${tag("Work", duration(one.minutes))}</Assignment>`,
    ),
    "</Assignments></Project>\n",
  ].join("");
}
