import { strToU8, zipSync } from "fflate";

import {
  cellRef,
  cellValue,
  columnName,
  evaluateFormula,
  parseCellRef,
  type CellValueV1,
  type FormulaValueV1,
} from "./cells.js";
import type {
  ChartPlanV1,
  ColumnFormatV1,
  DocumentBrandProfileV1,
  SheetPlanV1,
} from "./plan.js";
import { parseWorkbookDataV1 } from "./workbook-read.js";
import { escapeXml, NS, XML_HEADER } from "./xml.js";

/*
 * SpreadsheetML written directly: one sheet per plan sheet, a bold frozen
 * header row, numbers as numbers, formulas with cached values where they can
 * be worked out, native charts bound to ranges inside Print_Area, and fitToPage.
 */

const STYLE_PLAIN = 0;
const STYLE_HEADER = 1;
const STYLE_NUMBER = 2;
const STYLE_INTEGER = 3;
const STYLE_GBP = 4;
const STYLE_USD = 5;
const STYLE_EUR = 6;
const STYLE_PERCENT = 7;
const STYLE_DATE = 8;
const STYLE_TOTAL = 9;
const STYLE_TOTAL_GBP = 10;
const STYLE_TOTAL_USD = 11;
const STYLE_TOTAL_EUR = 12;
const STYLE_TOTAL_NUMBER = 13;
const STYLE_TOTAL_PERCENT = 14;
const STYLE_INPUT_NUMBER = 15;
const STYLE_HEADER_RIGHT = 16;

export interface ChartBindingV1 {
  readonly categories?: readonly string[];
  readonly categoryFormula: string;
  readonly series: readonly {
    readonly nameRef?: string;
    readonly values?: readonly number[];
    readonly valuesFormula: string;
  }[];
}

function quoteSheetName(name: string): string {
  return `'${name.replace(/'/gu, "''")}'`;
}

function formatAbsoluteSheetRange(
  sheetName: string,
  startCol: number,
  startRow: number,
  endCol: number,
  endRow: number,
): string {
  const start = `$${columnName(startCol)}$${startRow}`;
  const end = `$${columnName(endCol)}$${endRow}`;
  return `${quoteSheetName(sheetName)}!${start === end ? start : `${start}:${end}`}`;
}

function parseSheetRangeRef(
  raw: string,
  defaultSheetName: string,
):
  | {
      readonly endCol: number;
      readonly endRow: number;
      readonly sheetName: string;
      readonly startCol: number;
      readonly startRow: number;
    }
  | undefined {
  const trimmed = raw.trim();
  const bang = trimmed.indexOf("!");
  let sheetName = defaultSheetName;
  let rangePart = trimmed;
  if (bang >= 0) {
    const rawSheet = trimmed.slice(0, bang).trim();
    sheetName =
      rawSheet.startsWith("'") && rawSheet.endsWith("'")
        ? rawSheet.slice(1, -1).replace(/''/gu, "'")
        : rawSheet;
    rangePart = trimmed.slice(bang + 1).trim();
  }
  const [startText, endText] = rangePart.split(":");
  const start = startText ? parseCellRef(startText) : undefined;
  if (!start) return undefined;
  const end = endText ? parseCellRef(endText) : start;
  if (!end) return undefined;
  return {
    endCol: Math.max(start.column, end.column),
    endRow: Math.max(start.row, end.row),
    sheetName,
    startCol: Math.min(start.column, end.column),
    startRow: Math.min(start.row, end.row),
  };
}

function resolveCellScalar(
  sheetIndex: number,
  col: number,
  row: number,
  sheets: readonly SheetPlanV1[],
  grids: readonly (readonly (readonly CellValueV1[])[])[],
): FormulaValueV1 | undefined {
  const cell = grids[sheetIndex]?.[row - 1]?.[col - 1];
  if (!cell || cell.kind === "empty") return undefined;
  if (
    cell.kind === "text" ||
    cell.kind === "number" ||
    cell.kind === "boolean"
  ) {
    return cell.value;
  }
  const lookup = (
    sheetName: string | undefined,
    c: number,
    r: number,
  ): CellValueV1 => {
    const idx =
      sheetName === undefined
        ? sheetIndex
        : sheets.findIndex(
            (s) => s.name.toLowerCase() === sheetName.toLowerCase(),
          );
    return grids[idx]?.[r - 1]?.[c - 1] ?? { kind: "empty" };
  };
  return evaluateFormula(
    cell.formula,
    lookup,
    new Set<string>(),
    0,
    sheets[sheetIndex]?.name,
  );
}

function findMatchingVisibleChartBinding(
  sheet: SheetPlanV1,
  sheetIndex: number,
  sheets: readonly SheetPlanV1[],
  grids: readonly (readonly (readonly CellValueV1[])[])[],
): ChartBindingV1 | undefined {
  const chart = sheet.chart;
  if (!chart) return undefined;

  if (
    chart.categoryRange &&
    chart.series.every((entry) => Boolean(entry.valuesRange))
  ) {
    const catRange = parseSheetRangeRef(chart.categoryRange, sheet.name);
    const catSheetIdx = catRange
      ? sheets.findIndex(
          (s) => s.name.toLowerCase() === catRange.sheetName.toLowerCase(),
        )
      : -1;
    if (catRange && catSheetIdx >= 0) {
      const resolvedCategories: string[] = [];
      for (let r = catRange.startRow; r <= catRange.endRow; r += 1) {
        for (let c = catRange.startCol; c <= catRange.endCol; c += 1) {
          const val = resolveCellScalar(catSheetIdx, c, r, sheets, grids);
          resolvedCategories.push(val === undefined ? "" : String(val));
        }
      }
      const resolvedSeries = chart.series.map((entry) => {
        const valRange = parseSheetRangeRef(entry.valuesRange!, sheet.name);
        const valSheetIdx = valRange
          ? sheets.findIndex(
              (s) => s.name.toLowerCase() === valRange.sheetName.toLowerCase(),
            )
          : -1;
        const nameRange = entry.nameRef
          ? parseSheetRangeRef(entry.nameRef, sheet.name)
          : undefined;
        const nameSheetIdx = nameRange
          ? sheets.findIndex(
              (s) => s.name.toLowerCase() === nameRange.sheetName.toLowerCase(),
            )
          : -1;
        const values: number[] = [];
        if (valRange && valSheetIdx >= 0) {
          for (let r = valRange.startRow; r <= valRange.endRow; r += 1) {
            for (let c = valRange.startCol; c <= valRange.endCol; c += 1) {
              const val = resolveCellScalar(valSheetIdx, c, r, sheets, grids);
              values.push(typeof val === "number" ? val : 0);
            }
          }
        }
        return {
          ...(nameRange && nameSheetIdx >= 0
            ? {
                nameRef: formatAbsoluteSheetRange(
                  sheets[nameSheetIdx]!.name,
                  nameRange.startCol,
                  nameRange.startRow,
                  nameRange.endCol,
                  nameRange.endRow,
                ),
              }
            : {}),
          ...(values.length === resolvedCategories.length ? { values } : {}),
          valuesFormula:
            valRange && valSheetIdx >= 0
              ? formatAbsoluteSheetRange(
                  sheets[valSheetIdx]!.name,
                  valRange.startCol,
                  valRange.startRow,
                  valRange.endCol,
                  valRange.endRow,
                )
              : entry.valuesRange!,
        };
      });
      return {
        ...(resolvedCategories.length > 0
          ? { categories: resolvedCategories }
          : {}),
        categoryFormula: formatAbsoluteSheetRange(
          sheets[catSheetIdx]!.name,
          catRange.startCol,
          catRange.startRow,
          catRange.endCol,
          catRange.endRow,
        ),
        series: resolvedSeries,
      };
    }
  }

  // Otherwise match chart categories and series against contiguous visible rows on this sheet.
  const grid = grids[sheetIndex]!;
  const pointCount = chart.categories.length;
  if (pointCount === 0 || grid.length < pointCount + 1) return undefined;
  const maxCols = Math.max(0, ...grid.map((row) => row.length));

  for (
    let startRow = 2;
    startRow + pointCount - 1 <= grid.length;
    startRow += 1
  ) {
    let catCol: number | undefined;
    for (let col = 1; col <= maxCols; col += 1) {
      let matches = true;
      for (let i = 0; i < pointCount; i += 1) {
        const scalar = resolveCellScalar(
          sheetIndex,
          col,
          startRow + i,
          sheets,
          grids,
        );
        const text = scalar === undefined ? "" : String(scalar);
        if (text !== chart.categories[i]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        catCol = col;
        break;
      }
    }
    if (!catCol) continue;

    const seriesCols: number[] = [];
    let allSeriesMatched = true;
    for (const entry of chart.series) {
      const candidateCols: number[] = [];
      for (let col = 1; col <= maxCols; col += 1) {
        if (col === catCol) continue;
        let matches = true;
        for (let i = 0; i < pointCount; i += 1) {
          const scalar = resolveCellScalar(
            sheetIndex,
            col,
            startRow + i,
            sheets,
            grids,
          );
          if (
            typeof scalar !== "number" ||
            !Number.isFinite(scalar) ||
            Math.abs(scalar - entry.values[i]!) > 1e-9
          ) {
            matches = false;
            break;
          }
        }
        if (matches) candidateCols.push(col);
      }
      if (candidateCols.length === 0) {
        allSeriesMatched = false;
        break;
      }
      const headerPreferred = candidateCols.find((col) => {
        const header = resolveCellScalar(sheetIndex, col, 1, sheets, grids);
        return (
          typeof header === "string" &&
          header.trim().toLowerCase() === entry.name.trim().toLowerCase()
        );
      });
      seriesCols.push(headerPreferred ?? candidateCols[0]!);
    }

    if (allSeriesMatched) {
      const endRow = startRow + pointCount - 1;
      return {
        categoryFormula: formatAbsoluteSheetRange(
          sheet.name,
          catCol,
          startRow,
          catCol,
          endRow,
        ),
        series: seriesCols.map((col) => ({
          valuesFormula: formatAbsoluteSheetRange(
            sheet.name,
            col,
            startRow,
            col,
            endRow,
          ),
        })),
      };
    }
  }

  return undefined;
}

export function buildWorkbook(input: {
  readonly brandProfile?: DocumentBrandProfileV1;
  readonly sheets: readonly SheetPlanV1[];
  readonly title: string;
}): Uint8Array {
  // Bind charts directly to visible sheet cells whenever they match or specify
  // cell ranges; fall back to a hidden data sheet only for disconnected values.
  const userGrids = input.sheets.map((sheet) => [
    sheet.columns.map((column) => cellValue(column)),
    ...sheet.rows.map((row) => row.map((cell) => cellValue(cell))),
  ]);
  const taken = new Set(input.sheets.map((sheet) => sheet.name.toLowerCase()));
  const chartBindings = new Map<number, ChartBindingV1 | string>();
  const dataSheets: SheetPlanV1[] = [];
  input.sheets.forEach((sheet, index) => {
    if (!sheet.chart) return;
    const liveBinding = findMatchingVisibleChartBinding(
      sheet,
      index,
      input.sheets,
      userGrids,
    );
    if (liveBinding) {
      chartBindings.set(index, liveBinding);
      return;
    }
    let name = `Chart ${dataSheets.length + 1} data`;
    for (let suffix = 2; taken.has(name.toLowerCase()); suffix++)
      name = `Chart ${dataSheets.length + 1} data ${suffix}`;
    taken.add(name.toLowerCase());
    chartBindings.set(index, name);
    dataSheets.push({
      columns: ["Category", ...sheet.chart.series.map((series) => series.name)],
      name,
      rows: sheet.chart.categories.map((category, point) => [
        category,
        ...sheet.chart!.series.map((series) => series.values[point] ?? null),
      ]),
    });
  });
  const hidden = new Set(dataSheets.map((sheet) => sheet.name));
  const sheets = [...input.sheets, ...dataSheets];
  const grids = [
    ...userGrids,
    ...dataSheets.map((sheet) => [
      sheet.columns.map((column) => cellValue(column)),
      ...sheet.rows.map((row) => row.map((cell) => cellValue(cell))),
    ]),
  ];
  const lookup = (sheetName: string | undefined, home: number) => {
    const index =
      sheetName === undefined
        ? home
        : sheets.findIndex(
            (sheet) => sheet.name.toLowerCase() === sheetName.toLowerCase(),
          );
    return (column: number, row: number): CellValueV1 =>
      grids[index]?.[row - 1]?.[column - 1] ?? { kind: "empty" };
  };
  const files: Record<string, Uint8Array> = {};
  const overrides: string[] = [];
  const printAreas: string[] = [];
  let chartNumber = 0;
  sheets.forEach((sheet, index) => {
    const number = index + 1;
    const grid = grids[index]!;
    const hasFormulasOnSheet = grid.some(
      (rowCells, rIdx) =>
        rIdx > 0 && rowCells.some((c) => c.kind === "formula"),
    );
    const inferredFormats: ColumnFormatV1[] = sheet.columns.map(
      (colTitle, cIdx) => {
        const explicit = sheet.columnFormats?.[cIdx];
        if (explicit && explicit !== "auto") return explicit;
        const lower = colTitle.toLowerCase();
        if (/(\(£\)|£|\bgbp\b)/u.test(lower)) return "currency_gbp";
        if (/(\(\$\)|\$|\busd\b)/u.test(lower)) return "currency_usd";
        if (/(\(€\)|€|\beur\b)/u.test(lower)) return "currency_eur";
        if (/(%|\bpct\b|percent|margin)/u.test(lower)) return "percent";
        if (/\b(date|due|start|end|milestone)\b/u.test(lower)) return "date";
        return explicit ?? "auto";
      },
    );
    const evalCell = (formula: string) =>
      evaluateFormula(formula, (sheetName, column, cellRow) =>
        lookup(sheetName, index)(column, cellRow),
      );
    const width = Math.max(1, ...grid.map((cells) => cells.length));
    const numericFormats = new Set<ColumnFormatV1>([
      "currency_gbp",
      "currency_usd",
      "currency_eur",
      "percent",
      "integer",
      "decimal2",
    ]);
    const columnIsNumeric: boolean[] = Array.from(
      { length: width },
      (_, cIdx) => {
        const fmt = inferredFormats[cIdx];
        if (fmt && numericFormats.has(fmt)) return true;
        let sawNumeric = false;
        for (let rIdx = 1; rIdx < grid.length; rIdx += 1) {
          const cell = grid[rIdx]?.[cIdx];
          if (!cell || cell.kind === "empty") continue;
          if (cell.kind === "number") {
            sawNumeric = true;
          } else if (cell.kind === "formula") {
            const cached = evalCell(cell.formula);
            if (typeof cached === "number") {
              sawNumeric = true;
            } else if (typeof cached === "string" && cached.trim().length > 0) {
              return false;
            }
          } else if (cell.kind === "text" && cell.value.trim().length > 0) {
            return false;
          }
        }
        return sawNumeric;
      },
    );

    const rows = grid
      .map((cells, rowIndex) => {
        const row = rowIndex + 1;
        const firstCellText =
          cells[0]?.kind === "text" ? cells[0].value.trim() : "";
        const isTotalRow =
          rowIndex > 0 &&
          /^(total|subtotal|grand\s+total|net\s+total)\b/iu.test(firstCellText);
        const xml = cells
          .map((cell, columnIndex) =>
            cellXml(
              cell,
              cellRef(columnIndex + 1, row),
              row === 1,
              evalCell,
              inferredFormats[columnIndex] ?? "auto",
              isTotalRow,
              hasFormulasOnSheet,
              columnIsNumeric[columnIndex] === true,
            ),
          )
          .join("");
        return `<row r="${row}">${xml}</row>`;
      })
      .join("");
    const placeChartBelow = Boolean(sheet.chart) && width > 5;
    const addChartSpacerColumn = Boolean(sheet.chart) && !placeChartBelow;
    const columns =
      Array.from({ length: width }, (_, column) => {
        const chosen = sheet.columnWidths?.[column];
        const longest = Math.max(
          10,
          ...grid.map((cells) => displayLength(cells[column])),
        );
        const value = chosen ?? Math.min(60, longest + 3);
        return `<col min="${column + 1}" max="${column + 1}" width="${value}" customWidth="1"/>`;
      }).join("") +
      (addChartSpacerColumn
        ? `<col min="${width + 1}" max="${width + 1}" width="3" customWidth="1"/>`
        : "");

    let drawing = "";
    let chartBoxColsEnd = width;
    let chartBoxRowsEnd = Math.max(1, grid.length);
    if (sheet.chart) {
      chartNumber += 1;
      const anchor = placeChartBelow
        ? {
            fromCol: 0,
            fromRow: grid.length + 1,
            toCol: Math.max(width - 1, 7),
            toRow: grid.length + 17,
          }
        : {
            fromCol: width + 1,
            fromRow: 1,
            toCol: width + 7,
            toRow: Math.max(18, grid.length),
          };
      chartBoxColsEnd = Math.max(width, anchor.toCol + 1);
      chartBoxRowsEnd = Math.max(grid.length, anchor.toRow + 1);
      files[`xl/charts/chart${chartNumber}.xml`] = strToU8(
        chartXml(sheet.chart, chartBindings.get(index)),
      );
      files[`xl/drawings/drawing${chartNumber}.xml`] = strToU8(
        drawingXml(anchor, chartNumber),
      );
      files[`xl/drawings/_rels/drawing${chartNumber}.xml.rels`] = strToU8(
        relationships([[`rId1`, "chart", `../charts/chart${chartNumber}.xml`]]),
      );
      files[`xl/worksheets/_rels/sheet${number}.xml.rels`] = strToU8(
        relationships([
          [`rId1`, "drawing", `../drawings/drawing${chartNumber}.xml`],
        ]),
      );
      overrides.push(
        override(
          `/xl/charts/chart${chartNumber}.xml`,
          "application/vnd.openxmlformats-officedocument.drawingml.chart+xml",
        ),
        override(
          `/xl/drawings/drawing${chartNumber}.xml`,
          "application/vnd.openxmlformats-officedocument.drawing+xml",
        ),
      );
      drawing = `<drawing r:id="rId1"/>`;
    }

    const condFormatsXml = (sheet.conditionalFormatting ?? [])
      .map((rule, ruleIdx) => {
        const refRange = rule.range.includes("!")
          ? rule.range.split("!")[1]!
          : rule.range;
        const cleanRange = refRange.replace(/\$/gu, "");
        if (rule.type === "negative_red") {
          return `<conditionalFormatting sqref="${escapeXml(cleanRange)}"><cfRule type="cellIs" dxfId="0" priority="${ruleIdx + 1}" operator="lessThan"><formula>0</formula></cfRule></conditionalFormatting>`;
        }
        const threshold = rule.threshold ?? 0;
        const op = rule.type === "above_threshold" ? "greaterThan" : "lessThan";
        const dxfId = rule.type === "above_threshold" ? 1 : 2;
        return `<conditionalFormatting sqref="${escapeXml(cleanRange)}"><cfRule type="cellIs" dxfId="${dxfId}" priority="${ruleIdx + 1}" operator="${op}"><formula>${threshold}</formula></cfRule></conditionalFormatting>`;
      })
      .join("");

    const lastCell = cellRef(width, Math.max(1, grid.length));
    const orientation =
      sheet.orientation ??
      (width >= 6 || sheet.chart ? "landscape" : "portrait");
    const fitToHeight = chartBoxRowsEnd <= 42 ? 1 : 0;
    files[`xl/worksheets/sheet${number}.xml`] = strToU8(
      `${XML_HEADER}<worksheet xmlns="${NS.spreadsheet}" xmlns:r="${NS.officeRelationships}">` +
        `<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>` +
        `<dimension ref="A1:${lastCell}"/>` +
        `<sheetViews><sheetView workbookViewId="0"${index === 0 ? ' tabSelected="1"' : ""}>` +
        `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
        `<sheetFormatPr defaultRowHeight="16"/>` +
        `<cols>${columns}</cols><sheetData>${rows}</sheetData>` +
        (grid.length > 1 ? `<autoFilter ref="A1:${lastCell}"/>` : "") +
        condFormatsXml +
        `<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.25" footer="0.25"/>` +
        `<pageSetup orientation="${orientation}" fitToWidth="1" fitToHeight="${fitToHeight}"/>` +
        drawing +
        `</worksheet>`,
    );
    overrides.push(
      override(
        `/xl/worksheets/sheet${number}.xml`,
        "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml",
      ),
    );
    if (!hidden.has(sheet.name)) {
      printAreas.push(
        `<definedName name="_xlnm.Print_Area" localSheetId="${index}">${escapeXml(quoteSheetName(sheet.name))}!$A$1:$${columnName(chartBoxColsEnd)}$${chartBoxRowsEnd}</definedName>`,
      );
    }
  });
  files["xl/workbook.xml"] = strToU8(
    `${XML_HEADER}<workbook xmlns="${NS.spreadsheet}" xmlns:r="${NS.officeRelationships}">` +
      `<bookViews><workbookView/></bookViews><sheets>` +
      sheets
        .map(
          (sheet, index) =>
            `<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}"${hidden.has(sheet.name) ? ' state="hidden"' : ""} r:id="rId${index + 1}"/>`,
        )
        .join("") +
      `</sheets>` +
      (printAreas.length > 0
        ? `<definedNames>${printAreas.join("")}</definedNames>`
        : "") +
      `<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`,
  );
  files["xl/_rels/workbook.xml.rels"] = strToU8(
    relationships([
      ...sheets.map(
        (_, index) =>
          [
            `rId${index + 1}`,
            "worksheet",
            `worksheets/sheet${index + 1}.xml`,
          ] as const,
      ),
      [`rId${sheets.length + 1}`, "styles", "styles.xml"],
    ]),
  );
  files["xl/styles.xml"] = strToU8(buildStylesXml(input.brandProfile));
  files["docProps/core.xml"] = strToU8(coreProperties(input.title));
  files["docProps/app.xml"] = strToU8(
    `${XML_HEADER}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Teyrin</Application></Properties>`,
  );
  files["_rels/.rels"] = strToU8(
    `${XML_HEADER}<Relationships xmlns="${NS.packageRelationships}">` +
      `<Relationship Id="rId1" Type="${NS.officeRelationships}/officeDocument" Target="xl/workbook.xml"/>` +
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
      `<Relationship Id="rId3" Type="${NS.officeRelationships}/extended-properties" Target="docProps/app.xml"/>` +
      `</Relationships>`,
  );
  files["[Content_Types].xml"] = strToU8(
    `${XML_HEADER}<Types xmlns="${NS.contentTypes}">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      override(
        "/xl/workbook.xml",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
      ) +
      override(
        "/xl/styles.xml",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml",
      ) +
      override(
        "/docProps/core.xml",
        "application/vnd.openxmlformats-package.core-properties+xml",
      ) +
      override(
        "/docProps/app.xml",
        "application/vnd.openxmlformats-officedocument.extended-properties+xml",
      ) +
      overrides.join("") +
      `</Types>`,
  );
  return zipSync(files, { level: 6, mtime: new Date("2026-01-01T00:00:00Z") });
}

function styleIndexForNumber(
  value: number | undefined,
  format: ColumnFormatV1,
  isTotalRow: boolean,
  isFormula: boolean,
  hasFormulasOnSheet: boolean,
): number {
  if (isTotalRow) {
    if (format === "currency_gbp") return STYLE_TOTAL_GBP;
    if (format === "currency_usd") return STYLE_TOTAL_USD;
    if (format === "currency_eur") return STYLE_TOTAL_EUR;
    if (format === "percent") return STYLE_TOTAL_PERCENT;
    if (
      format === "decimal2" ||
      (value !== undefined && !Number.isInteger(value))
    ) {
      return STYLE_TOTAL_NUMBER;
    }
    return STYLE_TOTAL;
  }
  if (format === "currency_gbp") return STYLE_GBP;
  if (format === "currency_usd") return STYLE_USD;
  if (format === "currency_eur") return STYLE_EUR;
  if (format === "percent") return STYLE_PERCENT;
  if (format === "integer") return STYLE_INTEGER;
  if (format === "date") return STYLE_DATE;
  if (
    format === "decimal2" ||
    (value !== undefined && !Number.isInteger(value))
  ) {
    return STYLE_NUMBER;
  }
  if (!isFormula && hasFormulasOnSheet) return STYLE_INPUT_NUMBER;
  return STYLE_PLAIN;
}

/** One cell's XML; formulas carry a cached value when it can be computed. */
export function cellXml(
  cell: CellValueV1,
  ref: string,
  header: boolean,
  evaluate: (formula: string) => FormulaValueV1 | undefined,
  columnFormat: ColumnFormatV1 | boolean = "auto",
  isTotalRow = false,
  hasFormulasOnSheet = false,
  headerRightAligned = false,
): string {
  const format: ColumnFormatV1 =
    columnFormat === true
      ? "decimal2"
      : columnFormat === false
        ? "auto"
        : columnFormat;
  const headerStyle = ` s="${headerRightAligned ? STYLE_HEADER_RIGHT : STYLE_HEADER}"`;
  const textStyle = header
    ? headerStyle
    : isTotalRow
      ? ` s="${STYLE_TOTAL}"`
      : "";
  const numericStyleAttr = (value: number | undefined, isFormula: boolean) => {
    if (header) return headerStyle;
    const id = styleIndexForNumber(
      value,
      format,
      isTotalRow,
      isFormula,
      hasFormulasOnSheet,
    );
    return id === STYLE_PLAIN ? "" : ` s="${id}"`;
  };
  switch (cell.kind) {
    case "empty":
      return header
        ? `<c r="${ref}"${headerStyle}/>`
        : isTotalRow
          ? `<c r="${ref}" s="${STYLE_TOTAL}"/>`
          : "";
    case "text":
      return `<c r="${ref}" t="inlineStr"${textStyle}><is><t xml:space="preserve">${escapeXml(cell.value)}</t></is></c>`;
    case "number":
      return `<c r="${ref}"${numericStyleAttr(cell.value, false)}><v>${cell.value}</v></c>`;
    case "boolean":
      return `<c r="${ref}" t="b"${textStyle}><v>${cell.value ? 1 : 0}</v></c>`;
    case "formula": {
      const cached = evaluate(cell.formula);
      if (typeof cached === "string") {
        return `<c r="${ref}" t="str"${textStyle}><f>${escapeXml(cell.formula)}</f><v>${escapeXml(cached)}</v></c>`;
      }
      if (typeof cached === "boolean") {
        return `<c r="${ref}" t="b"${textStyle}><f>${escapeXml(cell.formula)}</f><v>${cached ? 1 : 0}</v></c>`;
      }
      return `<c r="${ref}"${numericStyleAttr(cached, true)}><f>${escapeXml(cell.formula)}</f>${cached === undefined ? "" : `<v>${cached}</v>`}</c>`;
    }
  }
}

function displayLength(cell: CellValueV1 | undefined): number {
  if (!cell) return 0;
  if (cell.kind === "text")
    return Math.min(
      60,
      Math.max(...cell.value.split("\n").map((line) => line.length)),
    );
  if (cell.kind === "number") return String(cell.value).length + 2;
  if (cell.kind === "formula") return 12;
  return 4;
}

export interface ChartXmlOptionsV1 {
  /** Only set when the chart XML has a matching `.rels` entry (e.g. Word embedded workbooks). */
  readonly externalDataRelId?: string;
}

/** A native chart bound to visible or hidden sheet cells with cached values. */
export function chartXml(
  chart: ChartPlanV1,
  binding?: ChartBindingV1 | string,
  options?: ChartXmlOptionsV1,
): string {
  const sheetRef =
    typeof binding === "string" ? quoteSheetName(binding) : undefined;
  const resolvedBinding = typeof binding === "object" ? binding : undefined;
  const categories = resolvedBinding?.categories ?? chart.categories;
  const last = categories.length + 1;
  const points = (values: readonly (number | string)[], numeric: boolean) =>
    `<c:ptCount val="${values.length}"/>` +
    values
      .map(
        (value, index) =>
          `<c:pt idx="${index}"><c:v>${numeric ? value : escapeXml(String(value))}</c:v></c:pt>`,
      )
      .join("");
  const series = chart.series
    .map((entry, index) => {
      const boundSeries = resolvedBinding?.series[index];
      const seriesValues = boundSeries?.values ?? entry.values;
      const catFormula =
        resolvedBinding?.categoryFormula ??
        (sheetRef ? `${sheetRef}!${absoluteRange(1, last)}` : undefined);
      const valFormula =
        boundSeries?.valuesFormula ??
        (sheetRef
          ? `${sheetRef}!${absoluteRange(index + 2, last)}`
          : undefined);
      const txXml = boundSeries?.nameRef
        ? `<c:tx><c:strRef><c:f>${escapeXml(boundSeries.nameRef)}</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${escapeXml(entry.name)}</c:v></c:pt></c:strCache></c:strRef></c:tx>`
        : `<c:tx><c:v>${escapeXml(entry.name)}</c:v></c:tx>`;
      const serColor = entry.color?.replace(/^#/u, "") || colour(index);

      if (chart.type === "scatter") {
        const xVals = entry.xValues ?? categories.map((_, idx) => idx + 1);
        return (
          `<c:ser><c:idx val="${index}"/><c:order val="${index}"/>${txXml}` +
          `<c:spPr><a:ln w="0"><a:noFill/></a:ln></c:spPr>` +
          `<c:marker><c:symbol val="circle"/><c:size val="7"/><c:spPr><a:solidFill><a:srgbClr val="${serColor}"/></a:solidFill></c:spPr></c:marker>` +
          `<c:xVal><c:numLit><c:formatCode>General</c:formatCode>${points(xVals, true)}</c:numLit></c:xVal>` +
          (valFormula
            ? `<c:yVal><c:numRef><c:f>${escapeXml(valFormula)}</c:f><c:numCache><c:formatCode>General</c:formatCode>${points(seriesValues, true)}</c:numCache></c:numRef></c:yVal>`
            : `<c:yVal><c:numLit><c:formatCode>General</c:formatCode>${points(seriesValues, true)}</c:numLit></c:yVal>`) +
          `</c:ser>`
        );
      }

      const isLineLike = chart.type === "line" || chart.type === "timeline";
      const isPieLike = chart.type === "pie" || chart.type === "donut";
      return (
        `<c:ser><c:idx val="${index}"/><c:order val="${index}"/>${txXml}` +
        // Colours are explicit: a workbook without a theme has no defaults.
        (isLineLike
          ? `<c:spPr><a:ln w="28575"><a:solidFill><a:srgbClr val="${serColor}"/></a:solidFill></a:ln></c:spPr>` +
            `<c:marker><c:symbol val="circle"/><c:size val="6"/><c:spPr><a:solidFill><a:srgbClr val="${serColor}"/></a:solidFill></c:spPr></c:marker>`
          : isPieLike
            ? categories
                .map(
                  (_, point) =>
                    `<c:dPt><c:idx val="${point}"/><c:bubble3D val="0"/><c:spPr><a:solidFill><a:srgbClr val="${colour(point)}"/></a:solidFill><a:ln><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:ln></c:spPr></c:dPt>`,
                )
                .join("")
            : `<c:spPr><a:solidFill><a:srgbClr val="${serColor}"/></a:solidFill></c:spPr><c:invertIfNegative val="0"/>`) +
        (catFormula && valFormula
          ? `<c:cat><c:strRef><c:f>${escapeXml(catFormula)}</c:f><c:strCache>${points(categories, false)}</c:strCache></c:strRef></c:cat>` +
            `<c:val><c:numRef><c:f>${escapeXml(valFormula)}</c:f><c:numCache><c:formatCode>General</c:formatCode>${points(seriesValues, true)}</c:numCache></c:numRef></c:val>`
          : `<c:cat><c:strLit>${points(categories, false)}</c:strLit></c:cat>` +
            `<c:val><c:numLit><c:formatCode>General</c:formatCode>${points(seriesValues, true)}</c:numLit></c:val>`) +
        (isLineLike ? `<c:smooth val="0"/>` : "") +
        `</c:ser>`
      );
    })
    .join("");
  const axes = `<c:axId val="500000001"/><c:axId val="500000002"/>`;
  const plot =
    chart.type === "pie"
      ? `<c:pieChart><c:varyColors val="1"/>${series}<c:firstSliceAng val="0"/></c:pieChart>`
      : chart.type === "donut"
        ? `<c:doughnutChart><c:varyColors val="1"/>${series}<c:firstSliceAng val="0"/><c:holeSize val="50"/></c:doughnutChart>`
        : chart.type === "line" || chart.type === "timeline"
          ? `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}<c:marker val="1"/>${axes}</c:lineChart>`
          : chart.type === "area"
            ? `<c:areaChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}${axes}</c:areaChart>`
            : chart.type === "scatter"
              ? `<c:scatterChart><c:scatterStyle val="lineMarker"/><c:varyColors val="0"/>${series}${axes}</c:scatterChart>`
              : chart.type === "horizontal_bar" || chart.type === "gantt"
                ? `<c:barChart><c:barDir val="bar"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series}<c:gapWidth val="140"/>${axes}</c:barChart>`
                : chart.type === "stacked_bar"
                  ? `<c:barChart><c:barDir val="col"/><c:grouping val="stacked"/><c:varyColors val="0"/>${series}<c:gapWidth val="140"/>${axes}</c:barChart>`
                  : `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series}<c:gapWidth val="${chart.type === "histogram" ? "10" : "150"}"/>${axes}</c:barChart>`;
  const axisTitleXml = (textVal?: string) =>
    textVal
      ? `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>${escapeXml(textVal)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`
      : "";
  const isBarLikeChart =
    chart.type === "bar" ||
    chart.type === "horizontal_bar" ||
    chart.type === "stacked_bar" ||
    chart.type === "histogram";
  const allBarValues = isBarLikeChart
    ? chart.series.flatMap((entry, index) => {
        const boundSeries = resolvedBinding?.series[index];
        return (boundSeries?.values ?? entry.values).filter(
          (value): value is number =>
            typeof value === "number" && Number.isFinite(value),
        );
      })
    : [];
  const pinValAxisMinZero =
    isBarLikeChart &&
    allBarValues.length > 0 &&
    allBarValues.every((value) => value >= 0);
  const valAxisScalingXml = pinValAxisMinZero
    ? `<c:scaling><c:orientation val="minMax"/><c:min val="0"/></c:scaling>`
    : `<c:scaling><c:orientation val="minMax"/></c:scaling>`;
  const axisXml =
    chart.type === "pie" || chart.type === "donut"
      ? ""
      : chart.type === "scatter"
        ? `<c:valAx><c:axId val="500000001"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/>${axisTitleXml(chart.xAxisLabel)}<c:numFmt formatCode="General" sourceLinked="0"/><c:tickLblPos val="nextTo"/><c:crossAx val="500000002"/><c:crosses val="autoZero"/></c:valAx>` +
          `<c:valAx><c:axId val="500000002"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/>${axisTitleXml(chart.yAxisLabel)}<c:majorGridlines/><c:numFmt formatCode="General" sourceLinked="0"/><c:tickLblPos val="nextTo"/><c:crossAx val="500000001"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`
        : `<c:catAx><c:axId val="500000001"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${chart.type === "horizontal_bar" || chart.type === "gantt" ? "l" : "b"}"/>${axisTitleXml(chart.xAxisLabel)}<c:numFmt formatCode="General" sourceLinked="0"/><c:tickLblPos val="nextTo"/><c:crossAx val="500000002"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/></c:catAx>` +
          `<c:valAx><c:axId val="500000002"/>${valAxisScalingXml}<c:delete val="0"/><c:axPos val="${chart.type === "horizontal_bar" || chart.type === "gantt" ? "b" : "l"}"/>${axisTitleXml(chart.yAxisLabel)}<c:majorGridlines/><c:numFmt formatCode="General" sourceLinked="0"/><c:tickLblPos val="nextTo"/><c:crossAx val="500000001"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`;
  const title = chart.title
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>${escapeXml(chart.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>`
    : `<c:autoTitleDeleted val="1"/>`;
  const externalDataXml = options?.externalDataRelId
    ? `<c:externalData r:id="${escapeXml(options.externalDataRelId)}"><c:autoUpdate val="0"/></c:externalData>`
    : "";
  return (
    `${XML_HEADER}<c:chartSpace xmlns:c="${NS.c}" xmlns:a="${NS.a}" xmlns:r="${NS.officeRelationships}">` +
    `<c:roundedCorners val="0"/><c:chart>${title}<c:plotArea><c:layout/>${plot}${axisXml}</c:plotArea>` +
    `<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend><c:plotVisOnly val="1"/></c:chart>${externalDataXml}</c:chartSpace>`
  );
}

function drawingXml(
  anchor: {
    readonly fromCol: number;
    readonly fromRow: number;
    readonly toCol: number;
    readonly toRow: number;
  },
  chart: number,
): string {
  return (
    `${XML_HEADER}<xdr:wsDr xmlns:xdr="${NS.xdr}" xmlns:a="${NS.a}" xmlns:r="${NS.officeRelationships}" xmlns:c="${NS.c}">` +
    `<xdr:twoCellAnchor><xdr:from><xdr:col>${anchor.fromCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${anchor.fromRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
    `<xdr:to><xdr:col>${anchor.toCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${anchor.toRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
    `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${chart + 1}" name="Chart ${chart}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
    `<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>` +
    `<a:graphic><a:graphicData uri="${NS.c}"><c:chart r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>`
  );
}

function relationships(
  entries: readonly (readonly [string, string, string])[],
): string {
  return (
    `${XML_HEADER}<Relationships xmlns="${NS.packageRelationships}">` +
    entries
      .map(
        ([id, type, target]) =>
          `<Relationship Id="${id}" Type="${NS.officeRelationships}/${type}" Target="${target}"/>`,
      )
      .join("") +
    `</Relationships>`
  );
}

function override(part: string, contentType: string): string {
  return `<Override PartName="${part}" ContentType="${contentType}"/>`;
}

export function coreProperties(title: string): string {
  return (
    `${XML_HEADER}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
    `<dc:title>${escapeXml(title)}</dc:title><dc:creator>Teyrin</dc:creator></cp:coreProperties>`
  );
}

function buildStylesXml(brandProfile?: DocumentBrandProfileV1): string {
  const primary = brandProfile?.primaryColor?.replace(/^#/u, "").toUpperCase();
  const accent = brandProfile?.accentColor?.replace(/^#/u, "").toUpperCase();
  const fontName = escapeXml(brandProfile?.bodyFont ?? "Calibri");
  let xml = STYLES;
  if (primary && /^[0-9A-F]{6}$/u.test(primary)) {
    xml = xml.replaceAll("FF14213D", `FF${primary}`);
  }
  if (accent && /^[0-9A-F]{6}$/u.test(accent)) {
    xml = xml.replaceAll("FF2B59C3", `FF${accent}`);
  }
  if (brandProfile?.bodyFont) {
    xml = xml.replaceAll('<name val="Calibri"/>', `<name val="${fontName}"/>`);
  }
  return xml;
}

const STYLES =
  `${XML_HEADER}<styleSheet xmlns="${NS.spreadsheet}">` +
  `<numFmts count="6">` +
  `<numFmt numFmtId="164" formatCode="#,##0.00"/>` +
  `<numFmt numFmtId="165" formatCode="#,##0"/>` +
  `<numFmt numFmtId="166" formatCode="£#,##0.00;[Red]-£#,##0.00"/>` +
  `<numFmt numFmtId="167" formatCode="$#,##0.00;[Red]-$#,##0.00"/>` +
  `<numFmt numFmtId="168" formatCode="€#,##0.00;[Red]-€#,##0.00"/>` +
  `<numFmt numFmtId="169" formatCode="yyyy-mm-dd"/>` +
  `</numFmts>` +
  `<fonts count="4">` +
  `<font><sz val="11"/><name val="Calibri"/></font>` +
  `<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>` +
  `<font><b/><sz val="11"/><color rgb="FF14213D"/><name val="Calibri"/></font>` +
  `<font><sz val="11"/><color rgb="FF1D4ED8"/><name val="Calibri"/></font>` +
  `</fonts>` +
  `<fills count="5">` +
  `<fill><patternFill patternType="none"/></fill>` +
  `<fill><patternFill patternType="gray125"/></fill>` +
  `<fill><patternFill patternType="solid"><fgColor rgb="FF14213D"/><bgColor indexed="64"/></patternFill></fill>` +
  `<fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/><bgColor indexed="64"/></patternFill></fill>` +
  `<fill><patternFill patternType="solid"><fgColor rgb="FFEEF3FC"/><bgColor indexed="64"/></patternFill></fill>` +
  `</fills>` +
  `<borders count="3">` +
  `<border><left/><right/><top/><bottom/><diagonal/></border>` +
  `<border><left/><right/><top/><bottom style="medium"><color rgb="FF2B59C3"/></bottom><diagonal/></border>` +
  `<border><left/><right/><top style="thin"><color rgb="FF94A3B8"/></top><bottom style="double"><color rgb="FF14213D"/></bottom><diagonal/></border>` +
  `</borders>` +
  `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
  `<cellXfs count="17">` +
  `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` + // 0 plain
  `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>` + // 1 header
  `<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` + // 2 decimal2
  `<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` + // 3 integer
  `<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` + // 4 gbp
  `<xf numFmtId="167" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` + // 5 usd
  `<xf numFmtId="168" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` + // 6 eur
  `<xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` + // 7 percent 0.00%
  `<xf numFmtId="169" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` + // 8 date
  `<xf numFmtId="0" fontId="2" fillId="3" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>` + // 9 total
  `<xf numFmtId="166" fontId="2" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>` + // 10 total gbp
  `<xf numFmtId="167" fontId="2" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>` + // 11 total usd
  `<xf numFmtId="168" fontId="2" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>` + // 12 total eur
  `<xf numFmtId="164" fontId="2" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>` + // 13 total decimal2
  `<xf numFmtId="10" fontId="2" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>` + // 14 total percent
  `<xf numFmtId="0" fontId="3" fillId="4" borderId="0" xfId="0" applyFont="1" applyFill="1"/>` + // 15 input numeric
  `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right"/></xf>` + // 16 header right-aligned
  `</cellXfs>` +
  `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
  `<dxfs count="3">` +
  `<dxf><font><color rgb="FF991B1B"/></font><fill><patternFill patternType="solid"><bgColor rgb="FFFEE2E2"/></patternFill></fill></dxf>` +
  `<dxf><font><color rgb="FF166534"/></font><fill><patternFill patternType="solid"><bgColor rgb="FFDCFCE7"/></patternFill></fill></dxf>` +
  `<dxf><font><color rgb="FF92400E"/></font><fill><patternFill patternType="solid"><bgColor rgb="FFFEF3C7"/></patternFill></fill></dxf>` +
  `</dxfs>` +
  `</styleSheet>`;

export interface WorkbookFormulaCheckResultV1 {
  readonly formulaCount: number;
  readonly mismatches: readonly {
    readonly computed: string | number | boolean | null;
    readonly formula: string;
    readonly ref: string;
    readonly sheet: string;
    readonly stored: string | number | boolean | null;
  }[];
  readonly valid: boolean;
}

/** Unzips a workbook, recalculates every formula cell, and checks stored vs recalculated values. */
export function verifyWorkbookFormulas(
  bytes: Uint8Array,
): WorkbookFormulaCheckResultV1 {
  const parsed = parseWorkbookDataV1(bytes);
  const mismatches: {
    readonly computed: string | number | boolean | null;
    readonly formula: string;
    readonly ref: string;
    readonly sheet: string;
    readonly stored: string | number | boolean | null;
  }[] = [];
  let formulaCount = 0;

  for (const sheet of parsed.sheets) {
    for (const row of sheet.rows) {
      for (const cell of row) {
        if (!cell.formula) continue;
        formulaCount += 1;
        const stored = cell.storedValue ?? null;
        const computed = cell.computed ?? null;
        if (
          typeof stored === "string" &&
          /^#(REF|NAME|DIV\/0|VALUE|N\/A|NUM|ERROR)[!?]?$/u.test(stored.trim())
        ) {
          mismatches.push({
            computed,
            formula: cell.formula,
            ref: cell.ref,
            sheet: sheet.name,
            stored,
          });
          continue;
        }
        if (typeof computed === "number" && typeof stored === "number") {
          if (Math.abs(computed - stored) > 1e-6) {
            mismatches.push({
              computed,
              formula: cell.formula,
              ref: cell.ref,
              sheet: sheet.name,
              stored,
            });
          }
        } else if (stored === null || computed !== stored) {
          mismatches.push({
            computed,
            formula: cell.formula,
            ref: cell.ref,
            sheet: sheet.name,
            stored,
          });
        }
      }
    }
  }

  return {
    formulaCount,
    mismatches,
    valid: mismatches.length === 0,
  };
}

/** "$B$2:$B$5": one column from row 2 to the given row. */
function absoluteRange(column: number, lastRow: number): string {
  const letters = columnName(column);
  return `$${letters}$2:$${letters}$${lastRow}`;
}

const PALETTE = [
  "2F5B8A",
  "E07A5F",
  "81B29A",
  "F2CC8F",
  "3D405B",
  "8E9AAF",
  "BC6C25",
  "457B9D",
];

function colour(index: number): string {
  return PALETTE[index % PALETTE.length]!;
}
