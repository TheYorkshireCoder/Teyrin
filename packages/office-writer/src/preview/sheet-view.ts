/*
 * What a spreadsheet looks like, as plain data: the shown text of each cell,
 * its formula, and its look. The app draws the interactive sheet from this,
 * and the picture in the chat is drawn from the same data.
 */
import {
  evaluateExpr,
  isRange,
  parseCellRef,
  parseFormula,
  shiftFormula,
  toBoolean,
  type CellLookup,
  type CellValueV1,
  type Expr,
} from "../cells.js";
import { fromStoredFormula } from "../functions.js";
import { BUILT_IN_NUMBER_FORMATS, formatCellNumber } from "../number-format.js";
import { chartSvg, readChart, type ReadChartV1 } from "./chart-read.js";
import {
  attr,
  child,
  children,
  descendants,
  escapeHtml,
  fontStack,
  hexColor,
  named,
  numberAttr,
  PackageReader,
  previewPage,
  readTheme,
  tint,
  type OfficePreviewPageV1,
  type ThemeV1,
  type XmlElement,
} from "./package.js";
import { delimitedRows, parseWorkbookDataV1 } from "../workbook-read.js";

export const MAX_SHEET_VIEW_ROWS = 500;
export const MAX_SHEET_VIEW_COLUMNS = 60;
const MAX_SHEETS = 20;
const MAX_CELL_TEXT = 2_000;

export interface SheetCellStyleV1 {
  readonly align?: "center" | "left" | "right";
  readonly bold?: true;
  readonly borderBottom?: string;
  readonly borderLeft?: string;
  readonly borderRight?: string;
  readonly borderTop?: string;
  readonly color?: string;
  readonly fill?: string;
  readonly font?: string;
  readonly indent?: number;
  readonly italic?: true;
  readonly size?: number;
  readonly strike?: true;
  readonly underline?: true;
  readonly valign?: "bottom" | "middle" | "top";
  readonly wrap?: true;
}

export interface SheetViewCellV1 {
  readonly column: number;
  /** Set when the number format itself asks for a colour (red negatives). */
  readonly color?: string;
  readonly columnSpan?: number;
  readonly formula?: string;
  readonly kind: "number" | "other" | "text";
  readonly rowSpan?: number;
  readonly style: number;
  readonly text: string;
  readonly value?: number;
}

export interface SheetViewRowV1 {
  readonly cells: readonly SheetViewCellV1[];
  readonly height: number;
  readonly row: number;
}

export interface SheetViewChartV1 {
  readonly background?: string;
  readonly column: number;
  readonly height: number;
  readonly row: number;
  /** Drawn from checked numbers and escaped words: no script, no links. */
  readonly svg: string;
  readonly title: string;
  readonly width: number;
}

export interface SheetViewV1 {
  readonly charts: readonly SheetViewChartV1[];
  /** Widths in pixels, first column first. */
  readonly columns: readonly number[];
  readonly frozenColumns: number;
  readonly frozenRows: number;
  readonly gridLines: boolean;
  readonly moreColumns: number;
  readonly moreRows: number;
  readonly name: string;
  readonly rows: readonly SheetViewRowV1[];
  readonly styles: readonly SheetCellStyleV1[];
}

export interface WorkbookViewV1 {
  readonly contractVersion: 1;
  readonly sheets: readonly SheetViewV1[];
}

const THEME_ORDER = [
  "lt1",
  "dk1",
  "lt2",
  "dk2",
  "accent1",
  "accent2",
  "accent3",
  "accent4",
  "accent5",
  "accent6",
];
const INDEXED: readonly string[] =
  `000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 800000 008000 000080 808000 800080 008080 C0C0C0 808080 9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF 000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF 00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 003366 339966 003300 333300 993300 993366 333399 333333`.split(
    " ",
  );

function sheetColor(
  node: XmlElement | undefined,
  theme: ThemeV1,
): string | undefined {
  if (!node) return undefined;
  const themed = numberAttr(node, "theme");
  const indexed = numberAttr(node, "indexed");
  const hex =
    hexColor(attr(node, "rgb")) ??
    (themed !== undefined
      ? theme[THEME_ORDER[themed] ?? ""]
      : indexed !== undefined
        ? INDEXED[indexed]
        : undefined);
  return hex && tint(hex, numberAttr(node, "tint") ?? 0);
}

function borderCss(
  side: XmlElement | undefined,
  theme: ThemeV1,
): string | undefined {
  const style = attr(side, "style");
  if (!style || style === "none") return undefined;
  const width = style === "thick" ? 3 : style.startsWith("medium") ? 2 : 1;
  const line =
    style === "double"
      ? "double"
      : /dash/iu.test(style)
        ? "dashed"
        : /dot|hair/iu.test(style)
          ? "dotted"
          : "solid";
  return `${style === "double" ? 3 : width}px ${line} #${sheetColor(child(side, "color"), theme) ?? "000000"}`;
}

interface WorkbookStyles {
  readonly formats: readonly string[];
  readonly looks: readonly SheetCellStyleV1[];
  /** Looks for conditional rules, laid over the cell's own. */
  readonly rules: readonly SheetCellStyleV1[];
}

function fontLook(
  font: XmlElement | undefined,
  theme: ThemeV1,
): SheetCellStyleV1 {
  const on = (name: string) => {
    const node = child(font, name);
    return (
      Boolean(node) && !/^(?:0|false|none)$/u.test(attr(node, "val") ?? "")
    );
  };
  const color = sheetColor(child(font, "color"), theme);
  const name = attr(child(font, "name"), "val");
  const size = numberAttr(child(font, "sz"), "val");
  return {
    ...(on("b") ? { bold: true as const } : {}),
    ...(color ? { color } : {}),
    ...(name ? { font: name.slice(0, 60) } : {}),
    ...(on("i") ? { italic: true as const } : {}),
    ...(size ? { size: Math.min(96, Math.max(6, size)) } : {}),
    ...(on("strike") ? { strike: true as const } : {}),
    ...(on("u") ? { underline: true as const } : {}),
  };
}

function fillLook(
  fill: XmlElement | undefined,
  theme: ThemeV1,
  rule = false,
): SheetCellStyleV1 {
  const pattern = child(fill, "patternFill");
  const type = attr(pattern, "patternType");
  if (!pattern || type === "none" || type === "gray125") return {};
  // A conditional look keeps its colour in bgColor, a cell's in fgColor.
  const color = sheetColor(
    rule
      ? (child(pattern, "bgColor") ?? child(pattern, "fgColor"))
      : child(pattern, "fgColor"),
    theme,
  );
  return color ? { fill: color } : {};
}

function readStyles(reader: PackageReader, theme: ThemeV1): WorkbookStyles {
  const root = reader.xml("xl/styles.xml");
  const fonts = children(child(root, "fonts"), "font").map((font) =>
    fontLook(font, theme),
  );
  const fills = children(child(root, "fills"), "fill").map((fill) =>
    fillLook(fill, theme),
  );
  const borders = children(child(root, "borders"), "border").map(
    (border): SheetCellStyleV1 => {
      const side = (name: string) => borderCss(child(border, name), theme);
      const [top, right, bottom, left] = [
        side("top"),
        side("right"),
        side("bottom"),
        side("left"),
      ];
      return {
        ...(bottom ? { borderBottom: bottom } : {}),
        ...(left ? { borderLeft: left } : {}),
        ...(right ? { borderRight: right } : {}),
        ...(top ? { borderTop: top } : {}),
      };
    },
  );
  const custom = new Map<number, string>();
  for (const format of children(child(root, "numFmts"), "numFmt"))
    custom.set(
      numberAttr(format, "numFmtId") ?? -1,
      attr(format, "formatCode") ?? "General",
    );
  const formats: string[] = [];
  const looks = children(child(root, "cellXfs"), "xf").map(
    (xf): SheetCellStyleV1 => {
      const id = numberAttr(xf, "numFmtId") ?? 0;
      formats.push(custom.get(id) ?? BUILT_IN_NUMBER_FORMATS[id] ?? "General");
      const alignment = child(xf, "alignment");
      const across = attr(alignment, "horizontal");
      const down = attr(alignment, "vertical");
      const indent = numberAttr(alignment, "indent");
      return {
        ...fonts[numberAttr(xf, "fontId") ?? 0],
        ...fills[numberAttr(xf, "fillId") ?? 0],
        ...borders[numberAttr(xf, "borderId") ?? 0],
        ...(across === "center" || across === "centerContinuous"
          ? { align: "center" as const }
          : across === "right" || across === "left"
            ? { align: across }
            : {}),
        ...(indent ? { indent: Math.min(15, indent) } : {}),
        ...(down === "center"
          ? { valign: "middle" as const }
          : down === "top"
            ? { valign: "top" as const }
            : {}),
        ...(attr(alignment, "wrapText") === "1" ||
        attr(alignment, "wrapText") === "true"
          ? { wrap: true as const }
          : {}),
      };
    },
  );
  const rules = children(child(root, "dxfs"), "dxf").map((dxf) => ({
    ...fontLook(child(dxf, "font"), theme),
    ...fillLook(child(dxf, "fill"), theme, true),
  }));
  return {
    formats: formats.length > 0 ? formats : ["General"],
    looks: looks.length > 0 ? looks : [{}],
    rules,
  };
}

interface Area {
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
}

function readArea(range: string): Area | undefined {
  const [from, to = from] = range.replace(/\$/gu, "").split(":");
  const start = parseCellRef(from ?? "");
  const end = parseCellRef(to ?? "");
  return start && end
    ? {
        bottom: end.row,
        left: start.column,
        right: end.column,
        top: start.row,
      }
    : undefined;
}

/** Formula rules worked out for one sheet; a hostile file stops here. */
const MAX_RULE_WORK = 150_000;

/** Colouring rules: a comparison with a number, or a formula. */
function ruleLook(
  sheet: XmlElement,
  styles: WorkbookStyles,
  lookup: CellLookup,
): (
  column: number,
  row: number,
  value: number | undefined,
) => SheetCellStyleV1 | undefined {
  const rules = children(sheet, "conditionalFormatting").flatMap((block) => {
    const areas = (attr(block, "sqref") ?? "")
      .split(/\s+/u)
      .map(readArea)
      .filter((area) => area !== undefined);
    return children(block, "cfRule")
      .filter((rule) =>
        ["cellIs", "expression"].includes(attr(rule, "type") ?? ""),
      )
      .map((rule) => ({
        areas,
        expression:
          attr(rule, "type") === "expression"
            ? parseFormula(
                fromStoredFormula(child(rule, "formula")?.textContent ?? ""),
              )
            : undefined,
        look: styles.rules[numberAttr(rule, "dxfId") ?? -1],
        operator: attr(rule, "operator") ?? "",
        priority: numberAttr(rule, "priority") ?? 1,
        tests: children(rule, "formula").map((node) =>
          Number(node.textContent),
        ),
      }));
  });
  rules.sort((a, b) => a.priority - b.priority);
  let work = 0;
  const holds = (expression: Expr, area: Area, column: number, row: number) => {
    work += 1;
    if (work > MAX_RULE_WORK) return false;
    try {
      const answer = evaluateExpr(
        shiftFormula(expression, column - area.left, row - area.top),
        { depth: 0, lookup, visiting: new Set() },
      );
      return !isRange(answer) && toBoolean(answer);
    } catch {
      return false;
    }
  };
  return (column, row, value) => {
    for (const { areas, expression, look, operator, tests } of rules) {
      if (expression) {
        const area = areas.find(
          (one) =>
            column >= one.left &&
            column <= one.right &&
            row >= one.top &&
            row <= one.bottom,
        );
        // Excel reads the formula from the first area's top left cell.
        if (look && area && holds(expression, areas[0]!, column, row))
          return look;
        continue;
      }
      if (value === undefined) continue;
      const [a = NaN, b = NaN] = tests;
      if (
        look &&
        areas.some(
          (area) =>
            column >= area.left &&
            column <= area.right &&
            row >= area.top &&
            row <= area.bottom,
        ) &&
        ((operator === "lessThan" && value < a) ||
          (operator === "lessThanOrEqual" && value <= a) ||
          (operator === "greaterThan" && value > a) ||
          (operator === "greaterThanOrEqual" && value >= a) ||
          (operator === "equal" && value === a) ||
          (operator === "notEqual" && value !== a) ||
          (operator === "between" && value >= a && value <= b))
      )
        return look;
    }
    return undefined;
  };
}

/** What other cells hold, for the rules that ask. Read only if one does. */
function savedCells(sheet: XmlElement, shared: readonly string[]): CellLookup {
  let saved: Map<string, CellValueV1> | undefined;
  const read = () => {
    const cells = new Map<string, CellValueV1>();
    for (const row of children(child(sheet, "sheetData"), "row"))
      for (const c of children(row, "c")) {
        const at = parseCellRef(attr(c, "r") ?? "");
        const type = attr(c, "t") ?? "n";
        const value = child(c, "v")?.textContent ?? "";
        if (!at) continue;
        const key = `${at.column}:${at.row}`;
        if (type === "inlineStr" || type === "s" || type === "str") {
          const text =
            type === "s"
              ? (shared[Number(value)] ?? "")
              : type === "str"
                ? value
                : descendants(child(c, "is"), "t")
                    .map((t) => t.textContent ?? "")
                    .join("");
          if (text) cells.set(key, { kind: "text", value: text });
        } else if (type === "b")
          cells.set(key, { kind: "boolean", value: value === "1" });
        else if (value !== "" && Number.isFinite(Number(value)))
          cells.set(key, { kind: "number", value: Number(value) });
      }
    return cells;
  };
  return (_sheet, column, row) =>
    (saved ??= read()).get(`${column}:${row}`) ?? { kind: "empty" };
}

const COLUMN_PIXELS = (width: number) =>
  Math.min(1_000, Math.max(0, Math.round(width * 7 + 5)));

export function readWorkbookView(bytes: Uint8Array): WorkbookViewV1 {
  const reader = new PackageReader(bytes);
  const workbookPath =
    reader.linkOfType("_rels/.rels", "officeDocument") ?? "xl/workbook.xml";
  const links = reader.links(workbookPath);
  const theme = readTheme(
    reader.xml(reader.linkOfType(workbookPath, "theme") ?? ""),
  );
  const styles = readStyles(reader, theme);
  const shared = children(reader.xml("xl/sharedStrings.xml"), "si").map((si) =>
    descendants(si, "t")
      .filter((t) => named(t.parentNode as XmlElement) !== "rPh")
      .map((t) => t.textContent ?? "")
      .join(""),
  );
  // Only read when a formula carries no saved answer.
  let worked: ReturnType<typeof parseWorkbookDataV1> | undefined;
  const work = (sheet: string, column: number, row: number) => {
    try {
      worked ??= parseWorkbookDataV1(bytes);
    } catch {
      worked = { sheets: [] };
    }
    return worked.sheets.find((entry) => entry.name === sheet)?.rows[row - 1]?.[
      column - 1
    ]?.computed;
  };

  const sheets: SheetViewV1[] = [];
  for (const [index, entry] of children(
    child(reader.xml(workbookPath), "sheets"),
    "sheet",
  ).entries()) {
    if (sheets.length >= MAX_SHEETS) break;
    if (/hidden/iu.test(attr(entry, "state") ?? "")) continue;
    const path =
      links.get(attr(entry, "id") ?? "")?.target ??
      `xl/worksheets/sheet${index + 1}.xml`;
    const root = reader.xml(path);
    if (!root) continue;
    const name = attr(entry, "name") ?? `Sheet${index + 1}`;
    const lookOf = ruleLook(root, styles, savedCells(root, shared));

    const looks: SheetCellStyleV1[] = [];
    const lookIndex = new Map<string, number>();
    const styleNumber = (look: SheetCellStyleV1): number => {
      const key = JSON.stringify(look);
      let at = lookIndex.get(key);
      if (at === undefined) {
        at = looks.length;
        looks.push(look);
        lookIndex.set(key, at);
      }
      return at;
    };

    const spans = new Map<string, Area>();
    const covered = new Set<string>();
    for (const merge of children(child(root, "mergeCells"), "mergeCell")) {
      const area = readArea(attr(merge, "ref") ?? "");
      if (!area || area.top > MAX_SHEET_VIEW_ROWS) continue;
      spans.set(`${area.left}:${area.top}`, area);
      const bottom = Math.min(area.bottom, MAX_SHEET_VIEW_ROWS);
      const right = Math.min(area.right, MAX_SHEET_VIEW_COLUMNS);
      for (let row = area.top; row <= bottom; row += 1)
        for (let column = area.left; column <= right; column += 1)
          if (row !== area.top || column !== area.left)
            covered.add(`${column}:${row}`);
    }

    const format = child(root, "sheetFormatPr");
    const usualHeight = numberAttr(format, "defaultRowHeight") ?? 15;
    const rows: SheetViewRowV1[] = [];
    let lastRow = 0;
    let lastColumn = 0;
    for (const rowNode of children(child(root, "sheetData"), "row")) {
      const row = numberAttr(rowNode, "r") ?? lastRow + 1;
      let next = 1;
      const cells: SheetViewCellV1[] = [];
      let filled = false;
      for (const c of children(rowNode, "c")) {
        const at = parseCellRef(attr(c, "r") ?? "");
        const column = at?.column ?? next;
        next = column + 1;
        const type = attr(c, "t") ?? "n";
        const formulaNode = child(c, "f");
        const saved = child(c, "v")?.textContent ?? undefined;
        const xf = numberAttr(c, "s") ?? 0;
        const formula = fromStoredFormula(
          formulaNode?.textContent?.trim() ?? "",
        );
        let value: number | string | undefined;
        if (type === "s") value = shared[Number(saved)] ?? "";
        else if (type === "inlineStr")
          value = descendants(child(c, "is"), "t")
            .map((t) => t.textContent ?? "")
            .join("");
        else if (type === "b")
          value =
            saved === undefined ? undefined : saved === "1" ? "TRUE" : "FALSE";
        else if (type === "str" || type === "e" || type === "d") value = saved;
        else if (saved !== undefined && saved !== "") {
          const number = Number(saved);
          value = Number.isFinite(number) ? number : saved;
        }
        if (value === undefined && formula) {
          const answer = work(name, column, row);
          value =
            typeof answer === "boolean"
              ? String(answer).toUpperCase()
              : (answer ?? undefined);
        }
        if (value !== undefined && value !== "") {
          filled = true;
          lastColumn = Math.max(lastColumn, column);
        }
        if (row > MAX_SHEET_VIEW_ROWS || column > MAX_SHEET_VIEW_COLUMNS)
          continue;
        if (covered.has(`${column}:${row}`)) continue;
        const shown =
          typeof value === "number"
            ? formatCellNumber(value, styles.formats[xf] ?? "General")
            : { text: value ?? "" };
        const number = typeof value === "number" ? value : undefined;
        const look = { ...styles.looks[xf], ...lookOf(column, row, number) };
        const span = spans.get(`${column}:${row}`);
        const plain = Object.keys(look).every(
          (key) => key === "font" || key === "size",
        );
        if (!shown.text && !formula && !span && plain) continue;
        cells.push({
          column,
          ...(shown.color ? { color: shown.color } : {}),
          ...(span && span.right > span.left
            ? { columnSpan: span.right - span.left + 1 }
            : {}),
          ...(formula ? { formula: formula.slice(0, 8_192) } : {}),
          kind:
            number !== undefined
              ? "number"
              : type === "b" || type === "e"
                ? "other"
                : "text",
          ...(span && span.bottom > span.top
            ? { rowSpan: span.bottom - span.top + 1 }
            : {}),
          style: styleNumber(look),
          text: shown.text.slice(0, MAX_CELL_TEXT),
          ...(number !== undefined ? { value: number } : {}),
        });
      }
      if (filled || cells.length > 0) lastRow = Math.max(lastRow, row);
      if (row > MAX_SHEET_VIEW_ROWS || attr(rowNode, "hidden") === "1")
        continue;
      const points = numberAttr(rowNode, "ht") ?? usualHeight;
      if (cells.length > 0 || numberAttr(rowNode, "ht") !== undefined)
        rows.push({
          cells,
          height: Math.min(546, Math.max(12, Math.round((points * 4) / 3))),
          row,
        });
    }

    const styledColumn = rows.reduce(
      (most, row) =>
        row.cells.reduce(
          (inner, cell) =>
            Math.max(inner, cell.column + (cell.columnSpan ?? 1) - 1),
          most,
        ),
      0,
    );
    const shownColumns = Math.min(
      MAX_SHEET_VIEW_COLUMNS,
      Math.max(1, lastColumn, Math.min(styledColumn, lastColumn + 2)),
    );
    const usualWidth = COLUMN_PIXELS(
      numberAttr(format, "defaultColWidth") ?? 8.43,
    );
    const columns = Array.from({ length: shownColumns }, () => usualWidth);
    for (const col of children(child(root, "cols"), "col")) {
      const from = numberAttr(col, "min") ?? 1;
      const to = Math.min(numberAttr(col, "max") ?? from, shownColumns);
      const width = numberAttr(col, "width");
      for (let at = from; at <= to; at += 1)
        columns[at - 1] =
          attr(col, "hidden") === "1"
            ? 0
            : width === undefined
              ? usualWidth
              : COLUMN_PIXELS(width);
    }

    const viewNode = child(root, "sheetViews", "sheetView");
    const pane = child(viewNode, "pane");
    const frozen = /frozen/iu.test(attr(pane, "state") ?? "");
    sheets.push({
      charts: readSheetCharts(reader, path, root, theme, {
        columns,
        height: Math.round((usualHeight * 4) / 3),
        rows,
        usualWidth,
      }),
      columns,
      frozenColumns: frozen ? Math.min(5, numberAttr(pane, "xSplit") ?? 0) : 0,
      frozenRows: frozen ? Math.min(10, numberAttr(pane, "ySplit") ?? 0) : 0,
      gridLines: attr(viewNode, "showGridLines") !== "0",
      moreColumns: Math.max(0, lastColumn - MAX_SHEET_VIEW_COLUMNS),
      moreRows: Math.max(0, lastRow - MAX_SHEET_VIEW_ROWS),
      name: name.slice(0, 120),
      rows,
      styles: looks,
    });
  }
  return { contractVersion: 1, sheets };
}

function readSheetCharts(
  reader: PackageReader,
  sheetPath: string,
  sheet: XmlElement,
  theme: ThemeV1,
  size: {
    readonly columns: readonly number[];
    readonly height: number;
    readonly rows: readonly SheetViewRowV1[];
    readonly usualWidth: number;
  },
): SheetViewChartV1[] {
  const drawing = child(sheet, "drawing");
  const path = drawing
    ? reader.links(sheetPath).get(attr(drawing, "id") ?? "")?.target
    : undefined;
  if (!path) return [];
  const heights = new Map(size.rows.map((row) => [row.row, row.height]));
  const across = (from: number, to: number) => {
    let total = 0;
    for (let at = from; at < Math.min(to, from + 200); at += 1)
      total += size.columns[at] ?? size.usualWidth;
    return total;
  };
  const down = (from: number, to: number) => {
    let total = 0;
    for (let at = from; at < Math.min(to, from + 400); at += 1)
      total += heights.get(at + 1) ?? size.height;
    return total;
  };
  const charts: SheetViewChartV1[] = [];
  for (const anchor of children(reader.xml(path))) {
    if (charts.length >= 12) break;
    const chartNode = descendants(anchor, "chart")[0];
    const chart: ReadChartV1 | undefined = chartNode
      ? readChart(
          reader,
          reader.links(path).get(attr(chartNode, "id") ?? "")?.target,
          theme,
        )
      : undefined;
    if (!chart) continue;
    const place = (name: string, part: string) =>
      Number(child(anchor, name, part)?.textContent ?? "0") || 0;
    const column = place("from", "col");
    const row = place("from", "row");
    const extent = child(anchor, "ext");
    const width = extent
      ? (numberAttr(extent, "cx") ?? 0) / 9_525
      : across(column, place("to", "col")) + place("to", "colOff") / 9_525;
    const height = extent
      ? (numberAttr(extent, "cy") ?? 0) / 9_525
      : down(row, place("to", "row")) + place("to", "rowOff") / 9_525;
    const wide = Math.round(Math.min(1_400, Math.max(320, width)));
    const tall = Math.round(Math.min(800, Math.max(200, height)));
    charts.push({
      ...(chart.background ? { background: chart.background } : {}),
      column: column + 1,
      height: tall,
      row: row + 1,
      svg: chartSvg(chart, wide, tall),
      title: chart.plan.title ?? "Chart",
      width: wide,
    });
  }
  return charts;
}

// ---- The picture ---------------------------------------------------------

export function sheetCellCss(style: SheetCellStyleV1): string {
  const out: string[] = [];
  if (style.align) out.push(`text-align:${style.align}`);
  if (style.bold) out.push("font-weight:700");
  if (style.italic) out.push("font-style:italic");
  if (style.underline || style.strike)
    out.push(
      `text-decoration:${[style.underline && "underline", style.strike && "line-through"].filter(Boolean).join(" ")}`,
    );
  if (style.color) out.push(`color:#${style.color}`);
  if (style.fill) out.push(`background:#${style.fill}`);
  if (style.font && style.font !== "Calibri")
    out.push(`font-family:${fontStack(style.font).replace(/"/gu, "'")}`);
  if (style.size && style.size !== 11)
    out.push(`font-size:${((style.size * 4) / 3).toFixed(1)}px`);
  if (style.valign) out.push(`vertical-align:${style.valign}`);
  if (style.wrap) out.push("white-space:pre-wrap;overflow-wrap:break-word");
  if (style.indent)
    out.push(
      `padding-${style.align === "right" ? "right" : "left"}:${style.indent * 9 + 3}px`,
    );
  if (style.borderTop) out.push(`border-top:${style.borderTop}`);
  if (style.borderRight) out.push(`border-right:${style.borderRight}`);
  if (style.borderBottom) out.push(`border-bottom:${style.borderBottom}`);
  if (style.borderLeft) out.push(`border-left:${style.borderLeft}`);
  return out.join(";");
}

const PICTURE = { height: 800, width: 1_280 } as const;
const MARGIN = 28;

export function sheetPreviewPages(
  view: WorkbookViewV1,
  maxPages: number,
): OfficePreviewPageV1[] {
  return view.sheets
    .slice(0, maxPages)
    .map((sheet) => sheetPicture(sheet))
    .filter((page) => page !== undefined);
}

function sheetPicture(sheet: SheetViewV1): OfficePreviewPageV1 | undefined {
  // Wide sheets are drawn smaller, down to half size, before any is cut off.
  const chartWidth = Math.max(
    0,
    ...sheet.charts.map(
      (chart) =>
        sheet.columns.slice(0, chart.column - 1).reduce((a, b) => a + b, 0) +
        chart.width,
    ),
  );
  const tableWidth = sheet.columns.reduce((sum, width) => sum + width, 0);
  const natural = Math.max(tableWidth, Math.min(chartWidth, 1_600), 420);
  const width = Math.min(PICTURE.width, Math.max(520, natural + MARGIN * 2));
  const scale = Math.min(1, Math.max(0.5, (width - MARGIN * 2) / natural));
  const room = (PICTURE.height - MARGIN * 2) / scale;

  const usual = 20;
  const rows = new Map(sheet.rows.map((row) => [row.row, row]));
  const lastRow = Math.max(0, ...sheet.rows.map((row) => row.row));
  const tops: number[] = [0];
  let height = 0;
  const drawn: string[] = [];
  for (let at = 1; at <= lastRow && height < room; at += 1) {
    const row = rows.get(at);
    const tall = row?.height ?? usual;
    const cells = new Map(row?.cells.map((cell) => [cell.column, cell]));
    const covered = new Set<number>();
    const out: string[] = [];
    for (let column = 1; column <= sheet.columns.length; column += 1) {
      if (covered.has(column)) continue;
      const cell = cells.get(column);
      if (!cell) {
        out.push("<td></td>");
        continue;
      }
      const span = cell.columnSpan ?? 1;
      for (let next = 1; next < span; next += 1) covered.add(column + next);
      const style = sheetCellCss({
        ...(cell.kind === "number" ? { align: "right" as const } : {}),
        ...(cell.kind === "other" ? { align: "center" as const } : {}),
        ...sheet.styles[cell.style],
        ...(cell.color ? { color: cell.color } : {}),
      });
      // Words that do not fit run on over an empty neighbour, as in Excel.
      const spill =
        cell.kind === "text" &&
        !sheet.styles[cell.style]?.wrap &&
        !cells.get(column + span)?.text;
      out.push(
        `<td${span > 1 ? ` colspan="${span}"` : ""}${cell.rowSpan ? ` rowspan="${cell.rowSpan}"` : ""}${spill ? ' class="s"' : ""} style="${escapeHtml(style)}">${escapeHtml(cell.text)}</td>`,
      );
    }
    drawn.push(`<tr style="height:${tall}px">${out.join("")}</tr>`);
    height += tall;
    tops.push(height);
  }
  const charts = sheet.charts
    .map((chart) => {
      const top =
        chart.row - 1 < tops.length
          ? tops[chart.row - 1]!
          : height + (chart.row - tops.length) * usual;
      const left = sheet.columns
        .slice(0, chart.column - 1)
        .reduce((a, b) => a + b, 0);
      height = Math.max(height, Math.min(top + chart.height, room));
      return `<div class="c" style="left:${left}px;top:${top}px;width:${chart.width}px;height:${chart.height}px;background:${chart.background ?? "#fff"}">${chart.svg}</div>`;
    })
    .join("");
  if (height === 0) return undefined;
  const css = `body{font-family:${fontStack("Calibri")}}
.w{position:absolute;left:${MARGIN}px;top:${MARGIN}px;width:${Math.ceil(natural)}px;transform:scale(${scale.toFixed(4)});transform-origin:0 0;font-size:14.7px;line-height:1.25;color:#111827}
table{border-collapse:collapse;table-layout:fixed;width:${tableWidth}px}td{padding:0 4px;overflow:hidden;white-space:pre;vertical-align:bottom${sheet.gridLines ? ";border:1px solid #E3E6EA" : ""}}
td.s{overflow:visible}.c{position:absolute;overflow:hidden}`;
  const cut = lastRow > drawn.length || height >= room;
  return previewPage(
    {
      height: Math.min(
        PICTURE.height,
        Math.max(300, Math.ceil(height * scale) + MARGIN * 2),
      ),
      width: Math.ceil(width),
    },
    `${css}${cut ? `.f{position:absolute;left:0;right:0;bottom:0;height:56px;background:linear-gradient(rgba(255,255,255,0),#fff)}` : ""}`,
    `<div class="w"><table><colgroup>${sheet.columns.map((w) => `<col style="width:${w}px">`).join("")}</colgroup>${drawn.join("")}</table>${charts}</div>${cut ? '<div class="f"></div>' : ""}`,
  );
}

const DELIMITED_STYLES: readonly SheetCellStyleV1[] = [
  { borderBottom: "1px solid #E3E8EF", valign: "middle" },
  {
    bold: true,
    borderBottom: "1px solid #14213D",
    color: "14213D",
    fill: "F1F5F9",
    valign: "middle",
  },
  { align: "right", borderBottom: "1px solid #E3E8EF", valign: "middle" },
  {
    align: "right",
    bold: true,
    borderBottom: "1px solid #14213D",
    color: "14213D",
    fill: "F1F5F9",
    valign: "middle",
  },
];

/** A CSV or TSV file as the same kind of sheet, headings first. */
export function readDelimitedView(
  text: string,
  delimiter: "\t" | ",",
  name: string,
): WorkbookViewV1 {
  const source = delimitedRows(text, delimiter);
  const wide = source.reduce((most, row) => Math.max(most, row.length), 0);
  const shown = source.slice(0, MAX_SHEET_VIEW_ROWS);
  const columnCount = Math.min(wide, MAX_SHEET_VIEW_COLUMNS);
  const words = (row: number, column: number) =>
    (shown[row]?.[column] ?? "").trim();
  const columns: number[] = [];
  const numeric: boolean[] = [];
  for (let column = 0; column < columnCount; column += 1) {
    const values = shown.map((_, row) => words(row, column));
    const body = values.slice(1).filter((value) => value.trim() !== "");
    numeric.push(
      body.length > 0 &&
        body.every((value) =>
          /^[-+(]?\p{Sc}?-?[\d,]*\.?\d+%?\)?$/u.test(value),
        ),
    );
    const longest = Math.max(4, ...values.map((value) => value.length));
    columns.push(Math.min(360, Math.round(longest * 7.4 + 26)));
  }
  return {
    contractVersion: 1,
    sheets: [
      {
        charts: [],
        columns,
        frozenColumns: 0,
        frozenRows: 1,
        gridLines: false,
        moreColumns: Math.max(0, wide - columnCount),
        moreRows: Math.max(0, source.length - shown.length),
        name: name.slice(0, 120),
        rows: shown.map((_, row) => ({
          cells: columns.map((_, column) => ({
            column: column + 1,
            kind: "text" as const,
            style: (row === 0 ? 1 : 0) + (numeric[column] ? 2 : 0),
            text: words(row, column).slice(0, MAX_CELL_TEXT),
          })),
          height: row === 0 ? 30 : 26,
          row: row + 1,
        })),
        styles: DELIMITED_STYLES,
      },
    ],
  };
}
