import { DOCUMENT_THEME } from "../docx.js";
import { escapeXml } from "../xml.js";
import { paperOf } from "../locale.js";
import { DAY, isoDay, weekday, WorkingTime } from "./calendar.js";
import { isEnglish, programmeLabel, type ProgrammePlanV1 } from "./plan.js";
import type { ScheduledProgrammeV1, ScheduledTaskV1 } from "./schedule.js";

/** Millimetres inside the margins of a large landscape sheet. */
const SHEETS = {
  A4: { css: "A3 landscape", height: 276, width: 400 },
  Letter: { css: "17in 11in", height: 258, width: 411 },
};
const HEAD = 17;
const SCALE = 10;
const ROW = 5.6;
const LINE = 3.2;
const COLUMN = { date: 17, days: 11, float: 13, name: 86 };
const CRITICAL = "C8372D";
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

const parts = (day: number) => {
  const [year, month, date] = isoDay(day).split("-").map(Number);
  return { date: date!, month: month! - 1, year: year! };
};

/** 1 Apr 26, as it is written on site. */
export function shortDate(minute: number, language?: string): string {
  if (!isEnglish(language))
    return new Intl.DateTimeFormat(language, {
      calendar: "gregory",
      day: "numeric",
      month: "short",
      timeZone: "UTC",
      year: "2-digit",
    }).format(Math.floor(minute / DAY) * 86_400_000);
  const { date, month, year } = parts(Math.floor(minute / DAY));
  return `${date} ${MONTHS[month]} ${String(year).slice(2)}`;
}

const round = (value: number) => Math.round(value * 100) / 100;
const inDays = (minutes: number, dayMinutes: number) =>
  String(Math.round((minutes / dayMinutes) * 10) / 10);

/** When work is done and not done, in words. */
export function workingTimeLines(programme: ScheduledProgrammeV1): string[] {
  const { plan, tasks } = programme;
  const site = plan.calendars[0];
  const startDay = Math.floor(programme.start / DAY);
  const endDay = Math.floor(programme.finish / DAY) + 1;
  const holidays = site!.holidays.filter(
    (one) => one.to >= startDay && one.from < endDay,
  );
  const others = plan.calendars.filter(
    (_, index) => index > 0 && tasks.some((one) => one.task.calendar === index),
  );
  const say = (label: Parameters<typeof programmeLabel>[1]) =>
    programmeLabel(plan, label);
  const names = [0, 1, 2, 3, 4, 5, 6].map((day) =>
    new Intl.DateTimeFormat(plan.language ?? "en", {
      timeZone: "UTC",
      weekday: "long",
      // 4 January 1970 was a Sunday.
    }).format((3 + day) * 86_400_000),
  );
  const week = (worked: readonly number[]) =>
    [1, 2, 3, 4, 5, 6, 0]
      .filter((day) => worked.includes(day))
      .map((day) => names[day])
      .join(", ");
  const time = (minutes: number) =>
    `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  return [
    `${site!.name}: ${week(site!.workingDays)}, ${site!.periods.map((one) => `${time(one.from)}–${time(one.to)}`).join(", ")}`,
    ...others.map(
      (one) =>
        `${one.name}: ${one.workingDays.length === 7 ? say("all week") : week(one.workingDays)}${one.holidays.length ? "" : `, ${say("including holidays")}`}: ${tasks
          .filter((entry) => plan.calendars[entry.task.calendar] === one)
          .map((entry) => entry.task.id)
          .join(", ")}`,
    ),
    ...holidays.map(
      (one) =>
        `${say("Not worked")}: ${shortDate(one.from * DAY, plan.language)}${one.to > one.from ? ` – ${shortDate(one.to * DAY, plan.language)}` : ""} (${one.name})`,
    ),
  ];
}

/** Shown in red: on the path to the finish, or late for a deadline. */
export const key = (one: ScheduledTaskV1): boolean =>
  one.critical || one.driving;

/**
 * The programme as a bar chart to print or send: a page of A3 for every fifty
 * or so activities, then what it was based on. It holds no scripts.
 */
export function buildProgrammeHtml(programme: ScheduledProgrammeV1): string {
  const { plan, tasks } = programme;
  const { language } = plan;
  const english = isEnglish(language);
  const SHEET = SHEETS[paperOf(plan.country)];
  const say = (label: Parameters<typeof programmeLabel>[1]) =>
    escapeXml(programmeLabel(plan, label));
  const dated = (minute: number) => escapeXml(shortDate(minute, language));
  const t = DOCUMENT_THEME;
  const [site] = plan.calendars;
  const opens = site!.periods[0]!.from;
  const closes = site!.periods.at(-1)!.to;
  const dayMinutes = site!.periods.reduce(
    (sum, one) => sum + one.to - one.from,
    0,
  );
  const length = new WorkingTime(site!).between(
    programme.start,
    programme.finish,
  );
  const activities = tasks.filter((one) => !one.group);
  const deadlines = tasks.flatMap((one) => one.task.deadline ?? []);

  const idWidth = Math.min(
    26,
    Math.max(
      11,
      3 + 1.65 * Math.max(...tasks.map((one) => one.task.id.length)),
    ),
  );
  const table =
    idWidth + COLUMN.name + COLUMN.days + COLUMN.date * 2 + COLUMN.float;
  const chart = SHEET.width - table;

  const startDay = Math.floor(programme.start / DAY);
  const endDay = Math.floor(programme.finish / DAY) + 1;
  // Starts on a Monday, and leaves room for a deadline just past the finish.
  const from = startDay - ((weekday(startDay) + 6) % 7);
  const to =
    Math.max(
      endDay,
      ...deadlines.filter((day) => day - endDay < (endDay - from) / 4),
    ) + Math.max(3, Math.ceil((endDay - from) * 0.02));
  const perDay = chart / (to - from);
  const dayX = (day: number) => round((day - from) * perDay);
  // A working day fills its whole square, so bars meet end to end.
  const x = (minute: number) => {
    const day = Math.floor(minute / DAY);
    const through = (minute - day * DAY - opens) / (closes - opens);
    return dayX(day + Math.min(1, Math.max(0, through)));
  };

  const days = Array.from({ length: to - from }, (_, index) => from + index);
  /** Runs of days that share a label, for example a month. */
  const bands = (label: (day: number) => string) => {
    const found: { from: number; label: string; to: number }[] = [];
    for (const day of days) {
      const name = label(day);
      const last = found.at(-1);
      if (last?.label === name) last.to = day + 1;
      else found.push({ from: day, label: name, to: day + 1 });
    }
    return found;
  };
  const byYear = (day: number) => String(parts(day).year);
  const monthName = new Intl.DateTimeFormat(language ?? "en", {
    month: "short",
    timeZone: "UTC",
  });
  const byMonth = (day: number) =>
    `${english ? MONTHS[parts(day).month] : monthName.format(day * 86_400_000)} ${parts(day).year}`;
  const byQuarter = (day: number) =>
    `Q${Math.floor(parts(day).month / 3) + 1} ${parts(day).year}`;
  const byWeek = (day: number) => isoDay(day - ((weekday(day) + 6) % 7));
  const [upper, lower, short] =
    perDay * 7 >= 4.6
      ? [byMonth, byWeek, (label: string) => String(Number(label.slice(8)))]
      : perDay * 30 >= 6.5
        ? [byYear, byMonth, (label: string) => label.split(" ")[0]!.slice(0, 5)]
        : [byYear, byQuarter, (label: string) => label.slice(0, 2)];
  const top = bands(upper);
  const bottom = bands(lower);

  const closed = days.filter((day) =>
    plan.calendars[0]!.holidays.some((one) => day >= one.from && day <= one.to),
  );
  const shaded =
    perDay >= 0.7
      ? days.filter(
          (day) =>
            !site!.workingDays.includes(weekday(day)) || closed.includes(day),
        )
      : closed;

  // Share the rows out between sheets; a short programme gets taller ones.
  const room = SHEET.height - HEAD - SCALE - 1;
  const rowHeight = Math.min(7.5, Math.max(ROW, room / (tasks.length * 1.1)));
  const linesOf = (one: ScheduledTaskV1) =>
    Math.min(
      4,
      Math.ceil(
        [...one.task.name].length /
          ((COLUMN.name - one.depth * 3 - 3) / (one.group ? 1.62 : 1.5)),
      ),
    );
  const sheets: {
    height: number;
    rows: { one: ScheduledTaskV1; height: number; y: number }[];
  }[] = [];
  for (const one of tasks) {
    const height = rowHeight + (linesOf(one) - 1) * LINE;
    let sheet = sheets.at(-1);
    if (!sheet || sheet.height + height > room) {
      sheet = { height: 0, rows: [] };
      sheets.push(sheet);
    }
    sheet.rows.push({ height, one, y: sheet.height });
    sheet.height += height;
  }

  const byId = new Map(tasks.map((one) => [one.task.id, one]));
  const position = new Map(tasks.map((one, index) => [one.task.id, index]));

  const drawSheet = (sheet: (typeof sheets)[number]) => {
    const middle = new Map(
      sheet.rows.map((row) => [row.one.task.id, row.y + row.height / 2]),
    );
    const firstOnSheet = position.get(sheet.rows[0]!.one.task.id)!;
    // A link to another sheet runs off the edge towards it.
    const yOf = (id: string) =>
      middle.get(id) ??
      (position.get(id)! < firstOnSheet ? -8 : sheet.height + 8);

    const links = activities.flatMap((later) =>
      later.task.links.flatMap((link) => {
        if (!middle.has(link.id) && !middle.has(later.task.id)) return [];
        const before = byId.get(link.id)!;
        const y1 = yOf(link.id);
        const y2 = yOf(later.task.id);
        const down = y2 > y1 ? 1 : -1;
        const x1 = x(link.type[0] === "F" ? before.finish : before.start);
        const x2 = x(link.type[1] === "S" ? later.start : later.finish);
        const milestone = later.minutes === 0;
        const colour = key(before) && key(later) ? CRITICAL : "8A94A6";
        const reach = milestone ? 1.5 : 0;
        let path: string;
        let arrow: string;
        if (link.type === "FS" && x2 >= x1) {
          const at = milestone ? x2 : x2 + 0.7;
          const tip = y2 - down * (milestone ? 1.6 : 1.5);
          path = `M${x1} ${y1}H${at}V${tip}`;
          arrow = `M${at} ${tip}l-0.7 ${-down * 1.1}h1.4z`;
        } else {
          const right = link.type[1] === "F";
          const out = right ? Math.max(x1, x2) + 1.8 : Math.min(x1, x2) - 1.8;
          const tip = right ? x2 + reach : x2 - reach;
          const turn =
            link.type[0] === link.type[1]
              ? `H${out}`
              : `H${x1 + (right ? -1.4 : 1.4)}V${y2 - down * 2.8}H${out}`;
          path = `M${x1} ${y1}${turn}V${y2}H${tip}`;
          arrow = `M${tip} ${y2}l${right ? 1.1 : -1.1} -0.7v1.4z`;
        }
        return [
          `<path d="${path}" fill="none" stroke="#${colour}" stroke-width="0.22"/><path d="${arrow}" fill="#${colour}"/>`,
        ];
      }),
    );

    const bars = sheet.rows.map(({ height, one, y }) => {
      const mid = round(y + height / 2);
      const left = x(one.start);
      const right = x(one.finish);
      const width = Math.max(0.5, round(right - left));
      const colour = key(one) ? CRITICAL : t.accent;
      const due =
        one.task.deadline === undefined || one.task.deadline >= to
          ? ""
          : `<path d="M${dayX(one.task.deadline + 1)} ${mid - 2.2}v4.4" stroke="#${CRITICAL}" stroke-width="0.6"/><path d="M${dayX(one.task.deadline + 1)} ${mid - 2.2}l1.7 0.9l-1.7 0.9z" fill="#${CRITICAL}"/>`;
      if (one.group)
        return `<path d="M${left} ${mid - 1.3}h${width}v2.8l-1.1 -1.4h${round(Math.min(0, 2.2 - width))}l-1.1 1.4z" fill="#${t.navy}"/>${due}`;
      if (one.minutes === 0) {
        const near =
          chart - left < 17 ||
          (one.task.deadline !== undefined &&
            Math.abs(dayX(one.task.deadline + 1) - left) < 17);
        return `<path d="M${left} ${round(mid - 1.7)}l1.7 1.7l-1.7 1.7l-1.7 -1.7z" fill="#${key(one) ? CRITICAL : t.navy}"/><rect x="${round(left + (near ? -13.6 : 2.1))}" y="${round(mid - 1.4)}" width="11.5" height="2.8" fill="#fff"/><text x="${round(left + (near ? -2.6 : 2.6))}" y="${round(mid + 0.9)}" font-size="2.5" text-anchor="${near ? "end" : "start"}" fill="#${t.muted}">${dated(one.finish)}</text>${due}`;
      }
      const slack = x(one.lateFinish);
      return `${
        one.totalFloat > 0 && slack > right
          ? `<path d="M${right} ${mid}H${slack}" stroke="#9FB2DF" stroke-width="0.7"/><path d="M${slack} ${mid - 0.8}v1.6" stroke="#9FB2DF" stroke-width="0.4"/>`
          : ""
      }<rect x="${left}" y="${mid - 1.5}" width="${width}" height="3" rx="0.5" fill="#${colour}"/>${due}`;
    });

    const rows = sheet.rows.map(({ height, one, y }) => {
      const cell = (width: number, value: string, kind = "") =>
        `<span class="cell ${kind}" style="width:${width}mm">${escapeXml(value)}</span>`;
      const kinds = [
        "row",
        one.group ? "group" : "",
        one.group && one.depth === 0 ? "top" : "",
        one.critical && !one.group ? "critical" : "",
      ]
        .filter(Boolean)
        .join(" ");
      return `<div class="${kinds}" style="top:${round(y)}mm;height:${round(height)}mm">${[
        cell(round(idWidth), one.task.id, "id"),
        `<span class="cell name" style="width:${COLUMN.name}mm;padding-left:${1 + one.depth * 3}mm"><span dir="auto">${escapeXml(one.task.name)}</span></span>`,
        cell(COLUMN.days, inDays(one.minutes, dayMinutes), "number"),
        cell(COLUMN.date, shortDate(one.start, language), "number"),
        cell(COLUMN.date, shortDate(one.finish, language), "number"),
        cell(COLUMN.float, inDays(one.totalFloat, dayMinutes), "number"),
      ].join("")}</div>`;
    });

    const scale = [
      ...top.map((band, index) => {
        const width = dayX(band.to) - dayX(band.from);
        const name =
          width > 16
            ? band.label
            : width > 7
              ? band.label.replace(/ \d+$/u, "")
              : "";
        return `${index ? `<path d="M${dayX(band.from)} 0v5" stroke="#FFFFFF" stroke-width="0.25" opacity="0.5"/>` : ""}<text x="${dayX(band.from) + 1.2}" y="3.6" font-size="2.7" font-weight="600" fill="#FFFFFF">${name}</text>`;
      }),
      ...bottom.map(
        (band) =>
          `<text x="${dayX(band.from) + 0.7}" y="8.4" font-size="2.4" fill="#FFFFFF" opacity="0.85">${dayX(band.to) - dayX(band.from) > 3 ? short(band.label) : ""}</text>`,
      ),
    ];
    const height = round(sheet.height);
    return `<section class="sheet">
<header><div><h1>${escapeXml(plan.title)}</h1><p>${[
      `${say("Starts")} ${dated(programme.start)}`,
      `<b>${say("Finishes")} ${dated(programme.finish)}</b>`,
      `${inDays(length, dayMinutes)} ${say("working days")}`,
      `${activities.length.toLocaleString(language ?? "en")} ${say("activities")}`,
    ].join("<i>·</i>")}</p></div>
<div class="key">${[
      [
        `<rect y="1" width="7" height="3" rx="0.5" fill="#${CRITICAL}"/>`,
        say("Critical"),
      ],
      [
        `<rect y="1" width="7" height="3" rx="0.5" fill="#${t.accent}"/>`,
        say("Has float"),
      ],
      [
        '<path d="M0 2.5h7M7 1.6v1.8" stroke="#9FB2DF" stroke-width="0.7"/>',
        say("Float"),
      ],
      [
        `<path d="M3.5 0.8l1.7 1.7l-1.7 1.7l-1.7 -1.7z" fill="#${t.navy}"/>`,
        say("Milestone"),
      ],
      ...(deadlines.length
        ? [
            [
              `<path d="M3 0.3v4.4" stroke="#${CRITICAL}" stroke-width="0.6"/><path d="M3 0.3l1.7 0.9l-1.7 0.9z" fill="#${CRITICAL}"/>`,
              say("Deadline"),
            ],
          ]
        : []),
    ]
      .map(
        ([mark, name]) =>
          `<span><svg viewBox="0 0 7 5" width="7mm" height="5mm">${mark}</svg>${name}</span>`,
      )
      .join("")}</div></header>
<div class="titles"><span class="cell" style="width:${round(idWidth)}mm">${say("ID")}</span><span class="cell" style="width:${COLUMN.name}mm">${say("Activity")}</span><span class="cell number" style="width:${COLUMN.days}mm">${say("Days")}</span><span class="cell number" style="width:${COLUMN.date}mm">${say("Start")}</span><span class="cell number" style="width:${COLUMN.date}mm">${say("Finish")}</span><span class="cell number" style="width:${COLUMN.float}mm">${say("Float")}</span><svg viewBox="0 0 ${round(chart)} ${SCALE}" width="${round(chart)}mm" height="${SCALE}mm">${scale.join("")}</svg></div>
<div class="body" style="height:${height}mm">${rows.join("")}<svg class="chart" style="left:${round(table)}mm" viewBox="0 0 ${round(chart)} ${height}" width="${round(chart)}mm" height="${height}mm">${[
      ...shaded.map(
        (day) =>
          `<rect x="${dayX(day)}" width="${round(perDay)}" height="${height}" fill="#${closed.includes(day) ? "E4E8F0" : "F3F5F9"}"/>`,
      ),
      ...bottom.map(
        (band) =>
          `<path d="M${dayX(band.from)} 0V${height}" stroke="#${t.rule}" stroke-width="0.12"/>`,
      ),
      ...links,
      ...bars,
    ].join("")}</svg></div></section>`;
  };

  const noted = tasks.filter((one) => one.task.notes);
  const critical = activities.filter(key);
  const points = (items: readonly string[]) =>
    `<ul>${items.map((item) => `<li>${escapeXml(item)}</li>`).join("")}</ul>`;
  const block = (title: string, body: string) =>
    body ? `<div class="block"><h2>${title}</h2>${body}</div>` : "";
  const basis = [
    block(
      say("Assumptions"),
      plan.assumptions.length ? points(plan.assumptions) : "",
    ),
    block(
      "Points to check",
      english && programme.warnings.length ? points(programme.warnings) : "",
    ),
    block(
      say("Critical path"),
      `<p>${
        !english
          ? ""
          : critical.some((one) => one.totalFloat > 0)
            ? "These set the finish date or miss a deadline. Float shown on them is only the time to the next working day."
            : "A delay to any of these moves the finish or misses a deadline."
      }</p><table>${critical
        .map(
          (one) =>
            `<tr><td>${escapeXml(one.task.id)}</td><td>${escapeXml(one.task.name)}</td><td>${dated(one.start)}</td><td>${dated(one.finish)}</td></tr>`,
        )
        .join("")}</table>`,
    ),
    block(say("Working time"), points(workingTimeLines(programme))),
    block(
      say("Notes and sources"),
      noted.length
        ? `<table>${noted.map((one) => `<tr><td>${escapeXml(one.task.id)}</td><td><b>${escapeXml(one.task.name)}</b><br>${escapeXml(one.task.notes!)}</td></tr>`).join("")}</table>`
        : "",
    ),
  ].join("");

  return `<!doctype html><html lang="${language ?? "en"}"><head><meta charset="utf-8"><title>${escapeXml(plan.title)}</title><style>
@page { size: ${SHEET.css}; margin: 10mm 10mm 11mm; }
* { box-sizing: border-box; margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
html { font-size: 7.4pt; }
body { color: #${t.body}; font-family: 'Segoe UI', -apple-system, 'Helvetica Neue', Arial, sans-serif; font-variant-numeric: tabular-nums; width: ${SHEET.width}mm; }
.sheet { height: ${SHEET.height - 1}mm; overflow: hidden; }
.sheet + .sheet, .basis { break-before: page; }
header { align-items: flex-start; display: flex; height: ${HEAD}mm; justify-content: space-between; }
h1 { color: #${t.navy}; font-size: 17pt; font-weight: 700; letter-spacing: -0.01em; line-height: 8mm; max-width: 270mm; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
header p { color: #${t.muted}; font-size: 9pt; line-height: 5mm; }
header b { color: #${t.navy}; }
header i { font-style: normal; padding: 0 2mm; }
.key { color: #${t.muted}; display: flex; font-size: 8pt; gap: 5mm; padding-top: 2mm; }
.key span { align-items: center; display: flex; gap: 1.5mm; }
.titles { background: #${t.navy}; border-radius: 1mm 1mm 0 0; color: #fff; display: flex; font-weight: 600; height: ${SCALE}mm; }
.titles .cell { align-items: flex-end; padding-bottom: 1.6mm; }
.body { border-bottom: 0.2mm solid #${t.rule}; position: relative; }
.row { border-bottom: 0.12mm solid #E9ECF2; display: flex; left: 0; position: absolute; width: 100%; }
.cell { align-items: center; display: flex; flex: none; line-height: ${LINE}mm; overflow: hidden; padding: 0 1mm; }
.number { justify-content: flex-end; white-space: nowrap; }
.number:nth-child(6) { padding-right: 2.5mm; }
.id { color: #${t.muted}; white-space: nowrap; }
.group { color: #${t.navy}; font-weight: 700; }
.top { background: #EEF2FA; }
.critical .number:last-child { color: #${CRITICAL}; font-weight: 600; }
.chart { overflow: hidden; position: absolute; top: 0; }
.basis { columns: 2; column-gap: 12mm; font-size: 9pt; line-height: 1.45; }
.basis > h1 { column-span: all; line-height: 9mm; margin-bottom: 4mm; }
.block { margin-bottom: 6mm; }
h2 { border-bottom: 0.3mm solid #${t.accent}; break-after: avoid; color: #${t.navy}; font-size: 11pt; margin-bottom: 2mm; padding-bottom: 1mm; }
ul { padding-left: 4.5mm; }
li { margin-bottom: 1mm; }
table { border-collapse: collapse; width: 100%; }
tr { break-inside: avoid; }
td { border-bottom: 0.12mm solid #${t.rule}; padding: 1mm 2mm 1mm 0; vertical-align: top; }
td:first-child { color: #${t.muted}; white-space: nowrap; width: 16mm; }
.basis td:nth-child(n + 3) { text-align: right; white-space: nowrap; }
</style></head><body>${sheets.map(drawSheet).join("")}<section class="basis"><h1>${say("Basis of this programme")}</h1>${basis}</section></body></html>`;
}

/** The page number and title in the sheet's margin. */
export function programmePrintChrome(plan: ProgrammePlanV1): {
  readonly footerTemplate: string;
  readonly headerTemplate: string;
} {
  return {
    footerTemplate: `<div style="color:#${DOCUMENT_THEME.muted};display:flex;font-family:'Segoe UI',-apple-system,'Helvetica Neue',Arial,sans-serif;font-size:7pt;justify-content:space-between;padding:0 10mm;width:100%"><span>${escapeXml(plan.title)}</span><span>${escapeXml(programmeLabel(plan, "Page"))} <span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`,
    headerTemplate: "<span></span>",
  };
}
