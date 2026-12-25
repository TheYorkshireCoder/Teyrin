import { DocumentPlanError } from "../plan.js";
import { isoDay } from "./calendar.js";
import { EVERY_DAY, MAX_PROGRAMME_TASKS } from "./plan.js";
import { holidayRegion, type ReadProgrammeV1 } from "./revise.js";
import { SERIAL_OFFSET } from "./xer.js";

type Entry = Record<string, unknown>;
type Row = Readonly<Record<string, string>>;

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MAX_CHARS = 120 * 1024 * 1024;
const MAX_GROUP_DEPTH = 7;

export const isPrimaveraXer = (text: string): boolean =>
  text.replace(/^\uFEFF/u, "").startsWith("ERMHDR");

/** Every column read below, so one a file leaves out is only empty. */
const BLANK: Row = Object.fromEntries(
  (
    "clndr_data clndr_id clndr_name cstr_date " +
    "cstr_date2 cstr_type cstr_type2 day_hr_cnt default_flag " +
    "export_flag lag_hr_cnt last_recalc_date " +
    "parent_wbs_id plan_start_date pred_task_id pred_type " +
    "proj_id proj_node_flag proj_short_name rsrc_id start_date " +
    "rsrc_name rsrc_short_name rsrc_type seq_num " +
    "status_code target_drtn_hr_cnt target_end_date target_start_date " +
    "task_code task_id task_memo task_name " +
    "task_type wbs_id wbs_name wbs_short_name"
  )
    .split(" ")
    .map((field) => [field, ""]),
);

function tables(text: string): ReadonlyMap<string, readonly Row[]> {
  const found = new Map<string, Row[]>();
  let fields: readonly string[] = [];
  let rows: Row[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const [kind, ...cells] = line.split("\t");
    if (kind === "%T") {
      rows = found.get(cells[0]!.trim()) ?? [];
      found.set(cells[0]!.trim(), rows);
    } else if (kind === "%F") fields = cells.map((cell) => cell.trim());
    else if (kind === "%R")
      rows.push({
        ...BLANK,
        ...Object.fromEntries(
          fields.map((field, index) => {
            const cell = cells[index]?.trim() ?? "";
            return [
              field,
              // Codes such as TT_Task: other programs vary the capitals.
              /^[a-z]{2}_[a-z0-9]+$/iu.test(cell) ? cell.toUpperCase() : cell,
            ];
          }),
        ),
      });
  }
  return found;
}

/** "08:00" or "8:00 AM" as minutes. */
function clock(value: string): number {
  const match = /^(\d{1,2}):(\d{2})\s*([AP]M)?$/iu.exec(value.trim());
  if (!match) return 0;
  const hour = Number(match[1]);
  const half = match[3]?.toUpperCase();
  return (
    (half ? (hour % 12) + (half === "PM" ? 12 : 0) : hour) * 60 +
    Number(match[2])
  );
}
const written = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

interface WeekV1 {
  readonly dayMinutes: number;
  readonly holidays: { from: string; name: string; to: string }[];
  readonly hours: { from: string; to: string }[];
  /** Days worked for other hours than usual. */
  readonly odd: number;
  readonly workingDays: string[];
}

function readCalendar(row: Row | undefined): WeekV1 {
  // P6 breaks the lines of this one field with the character 127.
  const data = (row?.["clndr_data"] ?? "").replace(/[\u007F\s]+/gu, " ");
  const shifts = (part: string) =>
    [...part.matchAll(/\(\s*([sf])\|([^|)]+)\|([sf])\|([^|)]+)\)/gu)]
      .map(([, first, one, , other]) => {
        const [from, to] = first === "s" ? [one!, other!] : [other!, one!];
        return { from: clock(from), to: clock(to) || 1_440 };
      })
      .filter((shift) => shift.to > shift.from)
      .sort((left, right) => left.from - right.from);
  const split = data.indexOf("Exceptions");
  const week = split < 0 ? data : data.slice(0, split);
  const days = [
    ...week.matchAll(/\(0\|\|([1-7])\(\)\s*(.*?)(?=\(0\|\|[1-7]\(\)|$)/gu),
  ].map(([, day, part]) => ({ day: Number(day) - 1, shifts: shifts(part!) }));
  const worked = days.filter((one) => one.shifts.length > 0);
  // The hours most of the week keeps: a short Friday shouldn't set them all.
  const tally = new Map<string, number>();
  for (const one of worked) {
    const key = JSON.stringify(one.shifts);
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  const usual = [...tally].sort((one, other) => other[1] - one[1])[0]?.[0];
  const hours = (
    usual ? (JSON.parse(usual) as { from: number; to: number }[]) : []
  ).slice(0, 4);
  const holidays: WeekV1["holidays"] = [];
  let odd = worked.filter((one) => JSON.stringify(one.shifts) !== usual).length;
  if (split >= 0)
    for (const [, serial, part] of data
      .slice(split)
      .matchAll(/\(d\|(\d+)\)\s*(.*?)(?=\(0\|\|\d+\s*\(d\||$)/gu)) {
      if (shifts(part!).length > 0) {
        odd += 1;
        continue;
      }
      const day = isoDay(Number(serial) - SERIAL_OFFSET);
      holidays.push({ from: day, name: "Holiday", to: day });
    }
  holidays.sort((one, other) => one.from.localeCompare(other.from));
  const own = hours.reduce((sum, one) => sum + one.to - one.from, 0);
  return {
    dayMinutes: own || Number(row?.["day_hr_cnt"]) * 60 || 480,
    holidays,
    hours: hours.map((one) => ({
      from: written(one.from),
      to: written(one.to),
    })),
    odd,
    workingDays: worked
      .map((one) => one.day)
      .sort((one, other) => one - other)
      .map((day) => DAY_NAMES[day]!),
  };
}

/** Days off one after another, as one entry. */
function joined(days: WeekV1["holidays"]): WeekV1["holidays"] {
  const made: WeekV1["holidays"] = [];
  for (const one of days) {
    const last = made.at(-1);
    const next = last && Date.parse(one.from) - Date.parse(last.to);
    if (
      last &&
      next! <= 86_400_000 &&
      Date.parse(one.to) - Date.parse(last.from) < 360 * 86_400_000
    )
      last.to = one.to;
    else made.push({ ...one });
  }
  return made;
}

/**
 * Reads a Primavera P6 XER file, already decoded: the planned work, its
 * links, calendars and trades. Progress is counted, not carried.
 */
export function readPrimaveraXer(text: string): ReadProgrammeV1 {
  if (!isPrimaveraXer(text) || text.length > MAX_CHARS)
    throw new DocumentPlanError("That file is not a Primavera P6 XER file.");
  const all = tables(text);
  const of = (name: string) => all.get(name) ?? [];
  const inProject = new Map<string, number>();
  for (const task of of("TASK"))
    inProject.set(task["proj_id"]!, (inProject.get(task["proj_id"]!) ?? 0) + 1);
  const projects = of("PROJECT").filter((one) =>
    inProject.has(one["proj_id"]!),
  );
  const project = [...projects].sort(
    (one, other) =>
      Number(other["export_flag"] === "Y") -
        Number(one["export_flag"] === "Y") ||
      inProject.get(other["proj_id"]!)! - inProject.get(one["proj_id"]!)!,
  )[0];
  if (!project)
    throw new DocumentPlanError("That P6 file has no activities in it.");
  const mine = (row: Row) => row["proj_id"] === project["proj_id"];
  const leftOut: string[] = [];
  if (projects.length > 1)
    leftOut.push(`${projects.length - 1} other projects in the file`);

  const every = of("TASK").filter(mine);
  // Bars that stretch over other work have no length of their own.
  const work = every.filter(
    (task) => !["TT_LOE", "TT_WBS"].includes(task["task_type"]!),
  );
  if (work.length < every.length)
    leftOut.push(
      `${every.length - work.length} level of effort or summary activities`,
    );
  if (work.length === 0)
    throw new DocumentPlanError("That P6 file has no activities in it.");

  const calendarRows = new Map(
    of("CALENDAR").map((row) => [row["clndr_id"]!, row]),
  );
  // An activity that names no calendar keeps the project's, or the usual one.
  const usual = calendarRows.has(project["clndr_id"]!)
    ? project["clndr_id"]!
    : (of("CALENDAR").find((row) => row["default_flag"] === "Y")?.[
        "clndr_id"
      ] ?? "");
  const calendarOf = (task: Row) =>
    calendarRows.has(task["clndr_id"]!) ? task["clndr_id"]! : usual;
  const uses = new Map<string, number>();
  for (const task of work)
    uses.set(calendarOf(task), (uses.get(calendarOf(task)) ?? 0) + 1);
  const siteId = uses.has(usual)
    ? usual
    : [...uses].sort((one, other) => other[1] - one[1])[0]![0];
  const weeks = new Map(
    [...new Set([siteId, ...uses.keys()])].map((id) => [
      id,
      readCalendar(calendarRows.get(id)),
    ]),
  );
  const site = weeks.get(siteId)!;
  const calendars = new Map<string, Entry & { name: string }>();
  for (const id of uses.keys()) {
    const week = weeks.get(id)!;
    if (week.workingDays.length === 0)
      leftOut.push(
        `the calendar "${calendarRows.get(id)?.["clndr_name"] ?? id}", which could not be read, so a usual working week was used`,
      );
    if (week.odd > 0)
      leftOut.push(
        `${week.odd} days with hours of their own in the calendar "${calendarRows.get(id)?.["clndr_name"] ?? id}"`,
      );
    if (id === siteId || week.workingDays.length === 0) continue;
    const same =
      JSON.stringify(week.workingDays) === JSON.stringify(site.workingDays);
    const worksHolidays =
      week.holidays.length === 0 && site.holidays.length > 0;
    if (JSON.stringify(week.hours) !== JSON.stringify(site.hours))
      leftOut.push(
        `the separate working hours of "${calendarRows.get(id)?.["clndr_name"] ?? id}"`,
      );
    if (same && !worksHolidays) continue;
    if (
      week.workingDays.length === 7 &&
      worksHolidays &&
      JSON.stringify(week.hours) === JSON.stringify(site.hours)
    ) {
      calendars.set(id, { builtIn: true, name: EVERY_DAY });
      continue;
    }
    if (calendars.size >= 10) continue;
    let name = (calendarRows.get(id)?.["clndr_name"] || `Calendar ${id}`).slice(
      -52,
    );
    while (
      /^(?:every day|site working week.*)$/iu.test(name) ||
      [...calendars.values()].some(
        (one) => one.name.toLowerCase() === name.toLowerCase(),
      )
    )
      name = `${name} ${id}`;
    calendars.set(id, { name, workingDays: week.workingDays, worksHolidays });
  }

  const taskIds = new Map<string, string>();
  const taken = new Set<string>();
  const claim = (wanted: string, spare: string) => {
    const id = wanted && !taken.has(wanted) ? wanted : spare;
    taken.add(id);
    return id;
  };
  for (const task of work)
    taskIds.set(
      task["task_id"]!,
      claim(task["task_code"]!.slice(0, 40), `T${task["task_id"]!}`),
    );

  const resourceName = new Map(
    of("RSRC").map((row) => [
      row["rsrc_id"]!,
      row["rsrc_name"] || row["rsrc_short_name"]!,
    ]),
  );
  const workedBy = new Map<string, Set<string>>();
  for (const row of of("TASKRSRC")) {
    const name = resourceName.get(row["rsrc_id"]!);
    if (!name || row["rsrc_type"] === "RT_MAT") continue;
    const names = workedBy.get(row["task_id"]!) ?? new Set();
    if (names.size < 20) names.add(name);
    workedBy.set(row["task_id"]!, names);
  }
  const notes = new Map<string, string>();
  for (const row of of("TASKMEMO")) {
    const words = (row["task_memo"] ?? "")
      .replace(/<[^>]*>/gu, " ")
      .replace(/&nbsp;/gu, " ")
      .replace(/&lt;/gu, "<")
      .replace(/&gt;/gu, ">")
      .replace(/&amp;/gu, "&")
      .replace(/[\u007F\s]+/gu, " ")
      .trim();
    const before = notes.get(row["task_id"]!);
    if (words)
      notes.set(
        row["task_id"]!,
        `${before ? `${before} ` : ""}${words}`.slice(0, 2_000),
      );
  }

  const links = new Map<string, Map<string, Entry>>();
  let outside = 0;
  let doubled = 0;
  for (const row of of("TASKPRED")) {
    if (!taskIds.has(row["task_id"]!)) continue;
    const before = taskIds.get(row["pred_task_id"]!);
    if (!before) {
      outside += 1;
      continue;
    }
    const own = links.get(row["task_id"]!) ?? new Map<string, Entry>();
    links.set(row["task_id"]!, own);
    if (own.has(before)) {
      doubled += 1;
      continue;
    }
    own.set(before, {
      id: before,
      lagDays: ((Number(row["lag_hr_cnt"]) || 0) * 60) / site.dayMinutes,
      type: /^PR_(FF|FS|SF|SS)/u.exec(row["pred_type"]!)?.[1] ?? "FS",
    });
  }
  if (outside)
    leftOut.push(`${outside} links to activities that are not carried`);
  if (doubled)
    leftOut.push(`${doubled} second links between the same two activities`);

  const constraints = { other: 0, progress: 0 };
  const task = (row: Row, parent: string | undefined): Entry => {
    if (row["status_code"] !== "TK_NOTSTART" && row["status_code"])
      constraints.progress += 1;
    let earliest: string | undefined;
    let deadline: string | undefined;
    for (const [type, date] of [
      [row["cstr_type"], row["cstr_date"]],
      [row["cstr_type2"], row["cstr_date2"]],
    ]) {
      if (!type) continue;
      const day = date?.slice(0, 10);
      if (type === "CS_MSOA" && day) earliest = day;
      else if ((type === "CS_MEOB" || type === "CS_MSOB") && day)
        deadline = day;
      else if (type === "CS_MEOA" && day && row["task_type"] === "TT_FINMILE")
        earliest = day;
      else constraints.other += 1;
    }
    const id = row["task_id"]!;
    const calendar = calendars.get(calendarOf(row));
    const after = [...(links.get(id)?.values() ?? [])].slice(0, 100);
    const own = weeks.get(calendarOf(row))?.dayMinutes ?? site.dayMinutes;
    return {
      id: taskIds.get(id)!,
      name: row["task_name"] || taskIds.get(id)!,
      ...(parent ? { parent } : {}),
      days: ["TT_FINMILE", "TT_MILE"].includes(row["task_type"]!)
        ? 0
        : ((Number(row["target_drtn_hr_cnt"]) || 0) * 60) / own,
      ...(after.length ? { after } : {}),
      ...(calendar ? { calendar: calendar.name } : {}),
      ...(deadline ? { deadline } : {}),
      ...(notes.has(id) ? { notes: notes.get(id) } : {}),
      ...(workedBy.has(id) ? { resources: [...workedBy.get(id)!] } : {}),
      ...(earliest ? { startNoEarlierThan: earliest } : {}),
    };
  };

  const groups = of("PROJWBS").filter(mine);
  const groupIds = new Set(groups.map((row) => row["wbs_id"]!));
  const inside = new Map<string, Row[]>();
  for (const row of work)
    inside.set(row["wbs_id"]!, [...(inside.get(row["wbs_id"]!) ?? []), row]);
  const below = new Map<string, Row[]>();
  const tops: Row[] = [];
  for (const row of [...groups].sort(
    (one, other) =>
      (Number(one["seq_num"]) || 0) - (Number(other["seq_num"]) || 0),
  ))
    if (row["proj_node_flag"] === "Y" || !groupIds.has(row["parent_wbs_id"]!))
      tops.push(row);
    else
      below.set(row["parent_wbs_id"]!, [
        ...(below.get(row["parent_wbs_id"]!) ?? []),
        row,
      ]);
  const byDate = (one: Row, other: Row) =>
    (one["target_start_date"] ?? "").localeCompare(
      other["target_start_date"] ?? "",
    ) ||
    (one["target_end_date"] ?? "").localeCompare(
      other["target_end_date"] ?? "",
    ) ||
    one["task_code"]!.localeCompare(other["task_code"]!);
  const placed = new Set<string>();
  const place = (
    row: Row,
    parent: string | undefined,
    depth: number,
  ): Entry[] => {
    const wbs = row["wbs_id"]!;
    if (placed.has(wbs)) return [];
    placed.add(wbs);
    const root = row["proj_node_flag"] === "Y";
    // Deeper than a programme here can go: kept in the last group it can.
    const flat = root || depth >= MAX_GROUP_DEPTH;
    const id = flat
      ? parent
      : claim(row["wbs_short_name"]!.slice(0, 40), `W${wbs}`);
    const within = [
      ...[...(inside.get(wbs) ?? [])].sort(byDate).map((one) => task(one, id)),
      ...(below.get(wbs) ?? []).flatMap((one) =>
        place(one, id, flat ? depth : depth + 1),
      ),
    ];
    return within.length === 0 || flat
      ? within
      : [
          {
            id,
            name: row["wbs_name"] || id,
            ...(parent ? { parent } : {}),
          },
          ...within,
        ];
  };
  const tasks = tops.flatMap((row) => place(row, undefined, 0));
  for (const row of work)
    if (!placed.has(row["wbs_id"]!)) tasks.push(task(row, undefined));
  if (tasks.length > MAX_PROGRAMME_TASKS)
    throw new DocumentPlanError(
      `That programme has ${tasks.length} lines; the most that can be revised here is ${MAX_PROGRAMME_TASKS}.`,
    );
  if (constraints.other)
    leftOut.push(`${constraints.other} date constraints of other kinds`);
  if (constraints.progress)
    leftOut.push(`progress on ${constraints.progress} activities`);

  const planned =
    (project["plan_start_date"] || project["start_date"])!.slice(0, 10) ||
    work
      .map((row) => row["target_start_date"]!.slice(0, 10))
      .filter(Boolean)
      .sort()[0] ||
    "";
  const dataDate = project["last_recalc_date"]?.slice(0, 10) ?? "";
  // Work not yet begun is scheduled from P6's data date.
  const start =
    !constraints.progress && dataDate > planned ? dataDate : planned;
  if (!start)
    throw new DocumentPlanError("That P6 file does not say when it starts.");
  const later = site.holidays.filter((one) => one.to >= start);
  const kept = /\(([A-Z]{2}(?:-[A-Z]{2,3})?)\)$/u.exec(
    calendarRows.get(siteId)?.["clndr_name"] ?? "",
  )?.[1];
  const region = holidayRegion(later, start, kept);
  const title =
    groups.find((row) => row["proj_node_flag"] === "Y")?.["wbs_name"] ||
    project["proj_short_name"] ||
    "Programme";
  return {
    leftOut,
    request: {
      ...(region ? { publicHolidays: region.code } : {}),
      calendars: [...calendars.values()].filter((one) => !one["builtIn"]),
      holidays: joined(region ? region.others : later).slice(0, 200),
      startDate: start,
      tasks,
      title,
      ...(site.workingDays.length ? { workingDays: site.workingDays } : {}),
      ...(site.hours.length ? { workingHours: site.hours } : {}),
    },
  };
}
