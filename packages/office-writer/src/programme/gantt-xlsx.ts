import { strToU8, zipSync } from "fflate";

import { cellRef, columnName } from "../cells.js";
import { DOCUMENT_THEME } from "../docx.js";
import { paperOf } from "../locale.js";
import { escapeXml, NS, XML_HEADER } from "../xml.js";
import { coreProperties, override, relationships } from "../xlsx.js";
import { DAY } from "./calendar.js";
import { key, shortDate, workingTimeLines } from "./gantt-html.js";
import { isEnglish, programmeLabel } from "./plan.js";
import { linkText } from "./revise.js";
import type { ScheduledProgrammeV1, ScheduledTaskV1 } from "./schedule.js";

const RED = "C8372D";
/** Excel counts days from 30 December 1899. */
const EXCEL_DAY = 25_569;
const FIRST_ROW = 5;
/** More empty chart cells than this and Excel's column styles do instead. */
const MAX_DRAWN_CELLS = 60_000;
const MAX_CELL = 32_000;

/** In the order of the cellXfs in STYLES, after the plain default. */
const STYLE = {
  title: 1,
  subtitle: 2,
  head: 3,
  headRight: 4,
  band: 5,
  tick: 6,
  text: 7,
  number: 8,
  date: 9,
  stageText: 10,
  stageNumber: 11,
  stageDate: 12,
  chart: 13,
  heading: 14,
  note: 15,
} as const;

const xf = (
  format: number,
  font: number,
  fill: number,
  border: number,
  align: string,
) =>
  `<xf numFmtId="${format}" fontId="${font}" fillId="${fill}" borderId="${border}" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment ${align}/></xf>`;
const solid = (colour: string) =>
  `<fill><patternFill patternType="solid"><fgColor rgb="FF${colour}"/><bgColor indexed="64"/></patternFill></fill>`;
const font = (size: number, colour: string, bold = false) =>
  `<font>${bold ? "<b/>" : ""}<sz val="${size}"/><color rgb="FF${colour}"/><name val="Calibri"/></font>`;
const bar = (colour: string) =>
  `<dxf><font><color rgb="FF${colour}"/></font><fill><patternFill patternType="solid"><bgColor rgb="FF${colour}"/></patternFill></fill></dxf>`;

function stylesXml(): string {
  const t = DOCUMENT_THEME;
  const line = (side: string, colour: string) =>
    `<${side} style="thin"><color rgb="FF${colour}"/></${side}>`;
  const middle = 'vertical="center"';
  const styles = [
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
    xf(0, 1, 0, 0, middle),
    xf(0, 2, 0, 0, middle),
    xf(0, 3, 2, 0, `horizontal="left" indent="1" ${middle} wrapText="1"`),
    xf(0, 3, 2, 0, `horizontal="right" ${middle} wrapText="1"`),
    xf(0, 3, 2, 0, `horizontal="left" ${middle}`),
    xf(165, 3, 2, 0, `horizontal="center" ${middle}`),
    xf(0, 0, 0, 1, `horizontal="left" indent="1" ${middle}`),
    xf(166, 0, 0, 1, `horizontal="right" ${middle}`),
    xf(164, 0, 0, 1, `horizontal="right" ${middle}`),
    xf(0, 4, 3, 1, `horizontal="left" indent="1" ${middle}`),
    xf(166, 4, 3, 1, `horizontal="right" ${middle}`),
    xf(164, 4, 3, 1, `horizontal="right" ${middle}`),
    xf(0, 4, 0, 2, `horizontal="center" ${middle}`),
    xf(0, 4, 3, 1, `horizontal="left" ${middle}`),
    xf(0, 0, 0, 1, 'horizontal="left" vertical="top" wrapText="1"'),
  ];
  return (
    `${XML_HEADER}<styleSheet xmlns="${NS.spreadsheet}">` +
    '<numFmts count="3"><numFmt numFmtId="164" formatCode="d mmm yy"/><numFmt numFmtId="165" formatCode="d"/><numFmt numFmtId="166" formatCode="General"/></numFmts>' +
    `<fonts count="5">${font(10, t.body)}${font(16, t.navy, true)}${font(10, t.muted)}${font(10, "FFFFFF", true)}${font(10, t.navy, true)}</fonts>` +
    `<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${solid(t.navy)}${solid("EEF2FA")}</fills>` +
    `<borders count="3"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/>${line("bottom", "E3E8EF")}<diagonal/></border><border>${line("left", "EDF0F5")}<right/><top/>${line("bottom", "E3E8EF")}<diagonal/></border></borders>` +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${styles.length}">${styles.join("")}</cellXfs>` +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    `<dxfs count="5">${bar(t.navy)}${bar(RED)}${bar(t.accent)}<dxf><font><color rgb="FF${RED}"/></font></dxf><dxf><font><b/><color rgb="FF${RED}"/></font></dxf></dxfs>` +
    "</styleSheet>"
  );
}

const words = (ref: string, value: string, style: number) =>
  value
    ? `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value.slice(0, MAX_CELL))}</t></is></c>`
    : `<c r="${ref}" s="${style}"/>`;
const amount = (ref: string, value: number, style: number) =>
  `<c r="${ref}" s="${style}"><v>${value}</v></c>`;

/** Work breakdown numbers: 1, 1.1, 1.2, 2 and so on. */
function breakdown(tasks: readonly ScheduledTaskV1[]): Map<string, string> {
  const counts = new Map<string, number>();
  const numbers = new Map<string, string>();
  for (const { task } of tasks) {
    const parent = task.parent ?? "";
    const count = (counts.get(parent) ?? 0) + 1;
    counts.set(parent, count);
    numbers.set(
      task.id,
      task.parent === undefined
        ? String(count)
        : `${numbers.get(parent)!}.${count}`,
    );
  }
  return numbers;
}

type Scale = "day" | "month" | "week";

/** The first day of each column of the chart. */
function ticks(from: number, to: number, scale: Scale): number[] {
  const days: number[] = [];
  if (scale === "month") {
    const date = new Date(from * 86_400_000);
    date.setUTCDate(1);
    while (date.getTime() / 86_400_000 <= to) {
      days.push(date.getTime() / 86_400_000);
      date.setUTCMonth(date.getUTCMonth() + 1);
    }
    return days;
  }
  // 1 January 1970 was a Thursday.
  const start = scale === "week" ? from - ((from + 3) % 7) : from;
  for (let day = start; day <= to; day += scale === "week" ? 7 : 1)
    days.push(day);
  return days;
}

/**
 * The programme as an Excel workbook: every activity with its dates and
 * links, a Gantt chart drawn in the cells beside them, and the basis on a
 * second sheet. The bars are conditional formatting on the dates, so they
 * follow when someone types a new date.
 */
export function buildProgrammeWorkbook(
  programme: ScheduledProgrammeV1,
): Uint8Array {
  const { plan, tasks } = programme;
  const say = (label: Parameters<typeof programmeLabel>[1]) =>
    programmeLabel(plan, label);
  /** The word as it sits inside a formula. */
  const quoted = (label: Parameters<typeof programmeLabel>[1]) =>
    say(label).replaceAll('"', '""');
  const dayMinutes = plan.calendars[0]!.periods.reduce(
    (sum, one) => sum + one.to - one.from,
    0,
  );
  const inDays = (minutes: number) =>
    Math.round((minutes / dayMinutes) * 10) / 10;
  const from = Math.floor(programme.start / DAY);
  const to = Math.max(
    Math.floor(programme.finish / DAY),
    ...tasks.map((one) => one.task.deadline ?? 0),
  );
  const length = to - from;
  const scale: Scale =
    length <= 62 ? "day" : length <= 1_100 ? "week" : "month";
  const days = ticks(from, to, scale);
  const numbers = breakdown(tasks);
  const last = FIRST_ROW + tasks.length - 1;

  const tradesWidth = Math.min(
    44,
    Math.max(
      12,
      ...tasks.map((one) => one.task.resources.join(", ").length + 3),
    ),
  );
  const heads: readonly (readonly [string, number, boolean])[] = [
    [say("ID"), 9, false],
    [say("Activity"), 46, false],
    ["WBS", 8, false],
    [say("Type"), 10, false],
    [say("Days"), 7, true],
    [say("Start"), 11, true],
    [say("Finish"), 11, true],
    [say("Float"), 7, true],
    [say("Critical"), 10, false],
    [say("Deadline"), 11, true],
    [say("After"), 20, false],
    [say("Trades"), tradesWidth, false],
  ];
  const chart = heads.length + 1;
  const end = heads.length + days.length;
  const at = (column: number, row: number) => cellRef(column, row);
  const first = columnName(chart);
  const tick = `${first}$${FIRST_ROW - 1}`;
  const next =
    scale === "month"
      ? `EDATE(${tick},1)`
      : `${tick}+${scale === "week" ? 7 : 1}`;

  // Months above weeks and days, years above months.
  const bandOf = (day: number) =>
    scale === "month"
      ? String(new Date(day * 86_400_000).getUTCFullYear())
      : isEnglish(plan.language)
        ? shortDate(day * DAY).replace(/^\d+ /u, "")
        : new Intl.DateTimeFormat(plan.language, {
            calendar: "gregory",
            month: "short",
            timeZone: "UTC",
            year: "2-digit",
          }).format(day * 86_400_000);
  const bands: { from: number; name: string; to: number }[] = [];
  days.forEach((day, index) => {
    const name = bandOf(day);
    const open = bands.at(-1);
    if (open?.name === name) open.to = index;
    else bands.push({ from: index, name, to: index });
  });

  const drawn = tasks.length * days.length <= MAX_DRAWN_CELLS;
  const rows = tasks.map((one, index) => {
    const row = FIRST_ROW + index;
    const { task } = one;
    const [text, figure, date] = one.group
      ? [STYLE.stageText, STYLE.stageNumber, STYLE.stageDate]
      : [STYLE.text, STYLE.number, STYLE.date];
    const excelDay = (day: number) => day + EXCEL_DAY;
    const milestone = !one.group && one.minutes === 0;
    const cells = [
      words(at(1, row), task.id, text),
      words(at(2, row), `${"   ".repeat(one.depth)}${task.name}`, text),
      words(at(3, row), numbers.get(task.id)!, text),
      words(
        at(4, row),
        one.group
          ? say("Stage")
          : milestone
            ? say("Milestone")
            : say("Activity"),
        text,
      ),
      amount(at(5, row), inDays(one.minutes), figure),
      amount(at(6, row), excelDay(Math.floor(one.start / DAY)), date),
      amount(at(7, row), excelDay(Math.floor(one.finish / DAY)), date),
      amount(at(8, row), inDays(one.totalFloat), figure),
      words(at(9, row), key(one) && !one.group ? say("Yes") : "", text),
      task.deadline === undefined
        ? words(at(10, row), "", date)
        : amount(at(10, row), excelDay(task.deadline), date),
      words(at(11, row), linkText(task.links), text),
      words(at(12, row), task.resources.join(", "), text),
    ];
    if (drawn || milestone)
      days.forEach((day, column) => {
        const ref = at(chart + column, row);
        if (!milestone) {
          cells.push(`<c r="${ref}" s="${STYLE.chart}"/>`);
          return;
        }
        const finish = Math.floor(one.finish / DAY);
        const here = finish >= day && finish < (days[column + 1] ?? Infinity);
        const own = `${columnName(chart + column)}$${FIRST_ROW - 1}`;
        const until =
          scale === "month"
            ? `EDATE(${own},1)`
            : `${own}+${scale === "week" ? 7 : 1}`;
        cells.push(
          `<c r="${ref}" s="${STYLE.chart}" t="str"><f>${escapeXml(`IF(AND($G${row}>=${own},$G${row}<${until}),"◆","")`)}</f><v>${here ? "◆" : ""}</v></c>`,
        );
      });
    const level = Math.min(7, one.depth);
    return `<row r="${row}" ht="16" customHeight="1"${level ? ` outlineLevel="${level}"` : ""}>${cells.join("")}</row>`;
  });

  const activities = tasks.filter((one) => !one.group).length;
  const summary = `${say("Starts")} ${shortDate(programme.start, plan.language)}. ${say("Finishes")} ${shortDate(programme.finish, plan.language)}. ${activities} ${say("activities")}.${isEnglish(plan.language) ? " Red is the critical path." : ""}`;
  const top = [
    `<row r="1" ht="26" customHeight="1">${words("A1", plan.title, STYLE.title)}</row>`,
    `<row r="2" ht="18" customHeight="1">${words("A2", summary, STYLE.subtitle)}</row>`,
    `<row r="3" ht="17" customHeight="1">${heads
      .map((_, index) => words(at(index + 1, 3), "", STYLE.head))
      .join("")}${days
      .map((_, index) =>
        words(
          at(chart + index, 3),
          bands.find((band) => band.from === index)?.name ?? "",
          STYLE.band,
        ),
      )
      .join("")}</row>`,
    `<row r="4" ht="17" customHeight="1">${heads
      .map(([name, , right], index) =>
        words(at(index + 1, 4), name, right ? STYLE.headRight : STYLE.head),
      )
      .join("")}${days
      .map((day, index) =>
        amount(at(chart + index, 4), day + EXCEL_DAY, STYLE.tick),
      )
      .join("")}</row>`,
  ];

  const inside = `$F${FIRST_ROW}<${next},$G${FIRST_ROW}>=${tick}`;
  const area = `${at(chart, FIRST_ROW)}:${at(end, last)}`;
  const rule = (priority: number, look: number, formula: string) =>
    `<cfRule type="expression" dxfId="${look}" priority="${priority}"><formula>${escapeXml(formula)}</formula></cfRule>`;
  const is = (type: string) => `$D${FIRST_ROW}="${type}"`;
  const critical = `$I${FIRST_ROW}="${quoted("Yes")}"`;
  const looks =
    `<conditionalFormatting sqref="${area}">` +
    rule(1, 0, `AND(${is(quoted("Stage"))},${inside})`) +
    rule(2, 3, `AND(${is(quoted("Milestone"))},${critical})`) +
    rule(3, 1, `AND(${is(quoted("Activity"))},${critical},${inside})`) +
    rule(4, 2, `AND(${is(quoted("Activity"))},${inside})`) +
    `</conditionalFormatting><conditionalFormatting sqref="G${FIRST_ROW}:G${last} J${FIRST_ROW}:J${last}">` +
    // Late for its deadline.
    rule(5, 4, `AND($J${FIRST_ROW}<>"",$G${FIRST_ROW}>$J${FIRST_ROW})`) +
    "</conditionalFormatting>";
  const merges = bands
    .filter((band) => band.to > band.from)
    .map(
      (band) =>
        `<mergeCell ref="${at(chart + band.from, 3)}:${at(chart + band.to, 3)}"/>`,
    );
  const table = `A${FIRST_ROW - 1}:${at(heads.length, last)}`;
  const deepest = Math.min(7, Math.max(...tasks.map((one) => one.depth)));
  const paper =
    paperOf(plan.country) === "Letter"
      ? { landscape: 3, portrait: 1 }
      : { landscape: 8, portrait: 9 };
  const page = (orientation: "landscape" | "portrait", tall = 0) =>
    '<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.6" header="0.25" footer="0.3"/>' +
    `<pageSetup paperSize="${paper[orientation]}" orientation="${orientation}" fitToWidth="1" fitToHeight="${tall}"/>` +
    `<headerFooter><oddFooter>&amp;L${escapeXml(plan.title.replaceAll("&", "&&").slice(0, 120))}&amp;R${escapeXml(say("Page"))} &amp;P / &amp;N</oddFooter></headerFooter>`;
  const sheet =
    `${XML_HEADER}<worksheet xmlns="${NS.spreadsheet}" xmlns:r="${NS.officeRelationships}">` +
    '<sheetPr><outlinePr summaryBelow="0"/><pageSetUpPr fitToPage="1"/></sheetPr>' +
    `<dimension ref="A1:${at(end, last)}"/>` +
    `<sheetViews><sheetView showGridLines="0" tabSelected="1" workbookViewId="0"><pane xSplit="2" ySplit="${FIRST_ROW - 1}" topLeftCell="C${FIRST_ROW}" activePane="bottomRight" state="frozen"/></sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="16"${deepest ? ` outlineLevelRow="${deepest}"` : ""}/>` +
    `<cols>${heads
      .map(
        ([, width], index) =>
          `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`,
      )
      .join(
        "",
      )}<col min="${chart}" max="${end}" width="3"${drawn ? "" : ` style="${STYLE.chart}"`} customWidth="1"/></cols>` +
    `<sheetData>${top.join("")}${rows.join("")}</sheetData>` +
    `<autoFilter ref="${table}"/>` +
    (merges.length
      ? `<mergeCells count="${merges.length}">${merges.join("")}</mergeCells>`
      : "") +
    looks +
    // A programme this long is still readable on one A3 page.
    page("landscape", tasks.length <= 75 ? 1 : 0) +
    "</worksheet>";

  // The second sheet says what the dates rest on.
  const english = isEnglish(plan.language);
  const basis: (readonly [string, string, number])[] = [
    [
      english ? "How to use this file" : programmeLabel(plan, "Programme"),
      !english
        ? plan.title
        : "Teyrin worked out the dates from the durations and links. Type a new date and its bar moves, but later activities do not: ask Teyrin for the change, or open the Project XML file, to move them too.",
      STYLE.note,
    ] as const,
    ...plan.assumptions.map(
      (one, index) =>
        [index ? "" : say("Assumptions"), one, STYLE.note] as const,
    ),
    ...(english ? programme.warnings : []).map(
      (one, index) =>
        [index ? "" : "Points to check", one, STYLE.note] as const,
    ),
    ...workingTimeLines(programme).map(
      (one, index) =>
        [index ? "" : say("Working time"), one, STYLE.note] as const,
    ),
    ...tasks.flatMap((one) =>
      one.task.notes
        ? [
            [
              `${one.task.id} ${one.task.name}`,
              one.task.notes,
              STYLE.note,
            ] as const,
          ]
        : [],
    ),
  ];
  const notes =
    `${XML_HEADER}<worksheet xmlns="${NS.spreadsheet}" xmlns:r="${NS.officeRelationships}">` +
    '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>' +
    `<dimension ref="A1:B${basis.length + 1}"/>` +
    '<sheetViews><sheetView showGridLines="0" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="16"/><cols><col min="1" max="1" width="44" customWidth="1"/><col min="2" max="2" width="96" customWidth="1"/></cols>' +
    `<sheetData><row r="1" ht="18" customHeight="1">${words("A1", say("Basis of this programme"), STYLE.head)}${words("B1", "", STYLE.head)}</row>${basis
      .map(([name, text, style], index) => {
        const lines = Math.max(
          Math.ceil(name.length / 42),
          text
            .split("\n")
            .reduce(
              (sum, one) => sum + Math.max(1, Math.ceil(one.length / 100)),
              0,
            ),
        );
        return `<row r="${index + 2}" ht="${Math.min(400, 4 + lines * 13)}" customHeight="1">${words(`A${index + 2}`, name, style)}${words(`B${index + 2}`, text, style)}</row>`;
      })
      .join("")}</sheetData>${page("portrait")}</worksheet>`;

  const part = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  const absolute = (range: string) =>
    range.replace(/([A-Z]+)(\d+)/gu, "$$$1$$$2");
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      `${XML_HEADER}<Types xmlns="${NS.contentTypes}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
        override("/xl/workbook.xml", `${part}.sheet.main+xml`) +
        override("/xl/styles.xml", `${part}.styles+xml`) +
        override("/xl/worksheets/sheet1.xml", `${part}.worksheet+xml`) +
        override("/xl/worksheets/sheet2.xml", `${part}.worksheet+xml`) +
        override(
          "/docProps/core.xml",
          "application/vnd.openxmlformats-package.core-properties+xml",
        ) +
        "</Types>",
    ),
    "_rels/.rels": strToU8(
      `${XML_HEADER}<Relationships xmlns="${NS.packageRelationships}"><Relationship Id="rId1" Type="${NS.officeRelationships}/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    ),
    "docProps/core.xml": strToU8(coreProperties(plan.title)),
    "xl/_rels/workbook.xml.rels": strToU8(
      relationships([
        ["rId1", "worksheet", "worksheets/sheet1.xml"],
        ["rId2", "worksheet", "worksheets/sheet2.xml"],
        ["rId3", "styles", "styles.xml"],
      ]),
    ),
    "xl/styles.xml": strToU8(stylesXml()),
    "xl/workbook.xml": strToU8(
      `${XML_HEADER}<workbook xmlns="${NS.spreadsheet}" xmlns:r="${NS.officeRelationships}"><bookViews><workbookView/></bookViews><sheets><sheet name="Programme" sheetId="1" r:id="rId1"/><sheet name="Basis" sheetId="2" r:id="rId2"/></sheets>` +
        `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Programme!${absolute(table)}</definedName><definedName name="_xlnm.Print_Titles" localSheetId="0">Programme!$3:$${FIRST_ROW - 1}</definedName></definedNames>` +
        '<calcPr calcId="191029"/></workbook>',
    ),
    "xl/worksheets/sheet1.xml": strToU8(sheet),
    "xl/worksheets/sheet2.xml": strToU8(notes),
  };
  return zipSync(files, { level: 6, mtime: new Date("2026-01-01T00:00:00Z") });
}
