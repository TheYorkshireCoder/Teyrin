import { isCurrency } from "./locale.js";
import { DOMParser, type Element as XmlElement } from "@xmldom/xmldom";
import { strFromU8, unzipSync } from "fflate";

import {
  cellRef,
  cellValue,
  columnName,
  evaluateFormula,
  parseCellRef,
  type CellValueV1,
  type FormulaValueV1,
} from "./cells.js";
import { fromStoredFormula } from "./functions.js";
import { BUILT_IN_NUMBER_FORMATS } from "./number-format.js";

const MAX_ZIP_ENTRIES = 2_048;
const MAX_EXPANDED_BYTES = 128 * 1024 * 1024;
const MAX_PARSE_ROWS = 5_000;
const MAX_PARSE_COLS = 100;
const MAX_SPARSE_CELLS = 50_000;
const EXCEL_MAX_ROW = 1_048_576;
const EXCEL_MAX_COL = 16_384;

export type ParsedColumnKindV1 =
  "currency" | "percent" | "number" | "date" | "text";

export interface ParsedWorkbookCellV1 {
  readonly col: number;
  readonly computed: string | number | boolean | null;
  readonly currency?: string;
  readonly editable: boolean;
  readonly formula?: string;
  readonly isDate?: boolean;
  readonly isPercent?: boolean;
  readonly missing: boolean;
  readonly numFmt?: string;
  readonly raw: string | number | boolean | null;
  readonly ref: string;
  readonly row: number;
  readonly storedValue?: string | number | boolean | null;
  readonly unit?: string;
}

export interface ParsedColumnProfileV1 {
  readonly average?: number;
  readonly currency?: string;
  readonly hasNegative: boolean;
  readonly index: number;
  readonly kind: ParsedColumnKindV1;
  readonly max?: number;
  readonly min?: number;
  readonly missingCount: number;
  readonly name: string;
  readonly nonEmptyCount: number;
  readonly sum?: number;
  readonly unit?: string;
}

export interface ParsedWorkbookSheetV1 {
  readonly columns: readonly ParsedColumnProfileV1[];
  readonly formulaCount: number;
  readonly name: string;
  readonly rows: readonly (readonly ParsedWorkbookCellV1[])[];
}

export interface ParsedWorkbookDataV1 {
  readonly sheets: readonly ParsedWorkbookSheetV1[];
}

function parseXmlDoc(xml: string) {
  return new DOMParser({ onError: () => undefined }).parseFromString(
    xml,
    "application/xml",
  );
}

function directChildrenByLocalName(
  parent: XmlElement,
  localName: string,
): XmlElement[] {
  const result: XmlElement[] = [];
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (child.nodeType !== 1) continue;
    const elem = child as XmlElement;
    if ((elem.localName ?? elem.nodeName) === localName) {
      result.push(elem);
    }
  }
  return result;
}

function allByLocalName(
  parent: XmlElement | null,
  localName: string,
): XmlElement[] {
  if (!parent) return [];
  const result: XmlElement[] = [];
  const walk = (node: XmlElement) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType !== 1) continue;
      const elem = child as XmlElement;
      if ((elem.localName ?? elem.nodeName) === localName) {
        result.push(elem);
      }
      walk(elem);
    }
  };
  walk(parent);
  return result;
}

const BUILTIN_NUM_FMTS: Readonly<Record<number, string>> = {
  ...BUILT_IN_NUMBER_FORMATS,
  // These follow each reader's own currency, so they name none here.
  5: "#,##0",
  6: "#,##0",
  7: "#,##0.00",
  8: "#,##0.00",
  44: "$#,##0.00",
  164: "#,##0.00",
};

function inferCurrencyAndKindFromFmt(fmt?: string): {
  readonly currency?: string;
  readonly isDate?: boolean;
  readonly isPercent?: boolean;
} {
  if (!fmt) return {};
  if (fmt.includes("%")) return { isPercent: true };
  // [$₹-4009] and [$CHF] name a currency; [$-809] only names a language.
  const named = /\[\$([^\]-]+)/u.exec(fmt)?.[1]?.trim();
  if (named) return { currency: named };
  const sign = /\p{Sc}/u.exec(fmt.replace(/\[\$-[^\]]*\]/gu, ""))?.[0];
  if (sign) return { currency: sign };
  const code = /"\s*([A-Z]{3})\s*"/u.exec(fmt)?.[1];
  if (code && isCurrency(code)) return { currency: code };
  const stripped = fmt.replace(/"[^"]*"/gu, "").toLowerCase();
  if (/[ydm]{2,4}/u.test(stripped) && !stripped.includes("#")) {
    return { isDate: true };
  }
  return {};
}

function extractInlineOrNumericText(rawText: string): {
  readonly currency?: string;
  readonly isDate?: boolean;
  readonly isPercent?: boolean;
  readonly missing: boolean;
  readonly numericValue?: number;
  readonly unit?: string;
} {
  const trimmed = rawText.trim();
  if (trimmed === "" || trimmed === "-" || /^N\/?A$/iu.test(trimmed)) {
    return { missing: trimmed === "" };
  }
  if (/^\d{4}-\d{2}-\d{2}(?:[T\s].*)?$/u.test(trimmed)) {
    return { isDate: true, missing: false };
  }
  if (/^\d{1,2}\/\d{1,2}\/\d{2,4}$/u.test(trimmed)) {
    return { isDate: true, missing: false };
  }
  const currencyMatch = /^(-?)\s*(\p{Sc})\s*(-?[\d,]+(?:\.\d+)?)$/u.exec(
    trimmed,
  );
  if (currencyMatch) {
    const sign =
      currencyMatch[1] === "-" || currencyMatch[3]!.startsWith("-") ? -1 : 1;
    const magnitude = Number(currencyMatch[3]!.replace(/[-,]/gu, ""));
    if (Number.isFinite(magnitude)) {
      return {
        currency: currencyMatch[2],
        missing: false,
        numericValue: sign * magnitude,
      };
    }
  }
  const pctMatch = /^(-?[\d,]+(?:\.\d+)?)\s*%$/u.exec(trimmed);
  if (pctMatch) {
    const num = Number(pctMatch[1]!.replace(/,/gu, ""));
    if (Number.isFinite(num)) {
      return { isPercent: true, missing: false, numericValue: num };
    }
  }
  const unitMatch =
    /^(-?[\d,]+(?:\.\d+)?)\s*(h|hr|hrs|hours|kg|g|l|ml|units?|days?|wks?|months?|m²|sqft)$/iu.exec(
      trimmed,
    );
  if (unitMatch) {
    const num = Number(unitMatch[1]!.replace(/,/gu, ""));
    if (Number.isFinite(num)) {
      return {
        missing: false,
        numericValue: num,
        unit: unitMatch[2]!.toLowerCase(),
      };
    }
  }
  if (/^-?(?:\d+|\d*\.\d+)$/u.test(trimmed)) {
    return { missing: false, numericValue: Number(trimmed) };
  }
  return { missing: false };
}

function excelSerialToIsoDate(serial: number): string {
  if (!Number.isFinite(serial) || serial < 1 || serial > 100_000) {
    return String(serial);
  }
  const epoch = serial < 60 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
  const date = new Date(epoch + Math.round(serial) * 86_400_000);
  return Number.isNaN(date.getTime())
    ? String(serial)
    : date.toISOString().slice(0, 10);
}

function inferUnitFromHeader(header: string): {
  readonly currency?: string;
  readonly isDate?: boolean;
  readonly isPercent?: boolean;
  readonly unit?: string;
} {
  const lower = header.toLowerCase();
  const sign = /\p{Sc}/u.exec(header)?.[0];
  if (sign) return { currency: sign };
  if (/gbp/u.test(lower)) return { currency: "£" };
  if (/usd/u.test(lower)) return { currency: "$" };
  if (/eur/u.test(lower)) return { currency: "€" };
  const code = (header.match(/\b[A-Z]{3}\b/gu) ?? []).find(isCurrency);
  if (code) return { currency: code };
  if (
    /(%|\bpct\b|percent|margin|rate)/u.test(lower) &&
    !/hourly/u.test(lower)
  ) {
    return { isPercent: true, unit: "%" };
  }
  if (/\b(hours?|hrs?|\(h\))\b/u.test(lower)) return { unit: "h" };
  if (/\b(days?)\b/u.test(lower)) return { unit: "days" };
  if (/\b(qty|units?|stock|count)\b/u.test(lower)) return { unit: "units" };
  if (/\b(date|start|end|milestone|due)\b/u.test(lower))
    return { isDate: true };
  return {};
}

function profileColumns(
  headers: readonly string[],
  rawRows: readonly (readonly ParsedWorkbookCellV1[])[],
): ParsedColumnProfileV1[] {
  const dataRows = rawRows.slice(1);
  return headers.map((name, colIdx) => {
    const headerHints = inferUnitFromHeader(name);
    let nonEmptyCount = 0;
    let missingCount = 0;
    let numericCount = 0;
    let dateCount = 0;
    let textCount = 0;
    let currency = headerHints.currency;
    let isPercent = headerHints.isPercent ?? false;
    let unit = headerHints.unit;
    const nums: number[] = [];

    for (const row of dataRows) {
      const cell = row[colIdx];
      if (
        !cell ||
        cell.missing ||
        cell.computed === null ||
        cell.computed === ""
      ) {
        missingCount += 1;
        continue;
      }
      nonEmptyCount += 1;
      if (cell.currency && !currency) currency = cell.currency;
      if (cell.isPercent) isPercent = true;
      if (cell.unit && !unit) unit = cell.unit;
      if (cell.isDate) {
        dateCount += 1;
        continue;
      }
      if (typeof cell.computed === "number" && Number.isFinite(cell.computed)) {
        numericCount += 1;
        nums.push(cell.computed);
      } else if (typeof cell.computed === "string") {
        const parsed = extractInlineOrNumericText(cell.computed);
        if (parsed.currency && !currency) currency = parsed.currency;
        if (parsed.isPercent) isPercent = true;
        if (parsed.unit && !unit) unit = parsed.unit;
        if (parsed.isDate) {
          dateCount += 1;
        } else if (parsed.numericValue !== undefined) {
          numericCount += 1;
          nums.push(parsed.numericValue);
        } else {
          textCount += 1;
        }
      } else {
        textCount += 1;
      }
    }

    let kind: ParsedColumnKindV1 = "text";
    if (dateCount > 0 && numericCount === 0 && textCount === 0) {
      kind = "date";
    } else if (numericCount > 0 && numericCount >= textCount) {
      kind = currency ? "currency" : isPercent ? "percent" : "number";
    } else if (headerHints.isDate && nonEmptyCount > 0 && numericCount === 0) {
      kind = "date";
    }

    if (kind === "number" || kind === "currency" || kind === "percent") {
      if (nums.length > 0) {
        const sum = nums.reduce((acc, v) => acc + v, 0);
        const min = Math.min(...nums);
        const max = Math.max(...nums);
        return {
          average: Number((sum / nums.length).toFixed(4)),
          ...(currency ? { currency } : {}),
          hasNegative: min < 0,
          index: colIdx,
          kind,
          max,
          min,
          missingCount,
          name,
          nonEmptyCount,
          sum: Number(sum.toFixed(4)),
          ...(unit ? { unit } : isPercent ? { unit: "%" } : {}),
        };
      }
    }

    return {
      ...(currency ? { currency } : {}),
      hasNegative: false,
      index: colIdx,
      kind,
      missingCount,
      name,
      nonEmptyCount,
      ...(unit ? { unit } : {}),
    };
  });
}

interface RawSparseCell {
  readonly col: number;
  readonly row: number;
  readonly value: CellValueV1;
}

function resolveGridFormulas(
  sheetsRaw: readonly {
    readonly name: string;
    readonly sparseCells?: readonly RawSparseCell[];
    readonly grid: (readonly {
      readonly col: number;
      readonly currency?: string;
      readonly formula?: string;
      readonly isDate?: boolean;
      readonly isPercent?: boolean;
      readonly missing: boolean;
      readonly numFmt?: string;
      readonly raw: string | number | boolean | null;
      readonly ref: string;
      readonly row: number;
      readonly storedValue?: string | number | boolean | null;
      readonly unit?: string;
    }[])[];
  }[],
): ParsedWorkbookDataV1 {
  const cellValueGrid = (sheetIdx: number): (readonly CellValueV1[])[] =>
    sheetsRaw[sheetIdx]!.grid.map((row) =>
      row.map((cell): CellValueV1 => {
        if (cell.formula) {
          return { formula: cell.formula, kind: "formula" };
        }
        if (cell.missing || cell.raw === null || cell.raw === "") {
          return { kind: "empty" };
        }
        if (typeof cell.raw === "number") {
          return { kind: "number", value: cell.raw };
        }
        if (typeof cell.raw === "boolean") {
          return { kind: "boolean", value: cell.raw };
        }
        const parsed = extractInlineOrNumericText(cell.raw);
        if (parsed.numericValue !== undefined && !cell.isDate) {
          return { kind: "number", value: parsed.numericValue };
        }
        return cellValue(cell.raw);
      }),
    );

  const grids = sheetsRaw.map((_, idx) => cellValueGrid(idx));
  const sparseMaps = sheetsRaw.map((rawSheet) => {
    const map = new Map<string, CellValueV1>();
    for (const entry of rawSheet.sparseCells ?? []) {
      map.set(`${entry.col}:${entry.row}`, entry.value);
    }
    return map;
  });
  const populatedBySheet = sheetsRaw.map((rawSheet, idx) => {
    const coords: { readonly column: number; readonly row: number }[] = [];
    const seen = new Set<string>();
    const grid = grids[idx]!;
    for (let r = 0; r < grid.length; r += 1) {
      const rowCells = grid[r]!;
      for (let c = 0; c < rowCells.length; c += 1) {
        if (rowCells[c]!.kind !== "empty") {
          const key = `${c + 1}:${r + 1}`;
          seen.add(key);
          coords.push({ column: c + 1, row: r + 1 });
        }
      }
    }
    for (const entry of rawSheet.sparseCells ?? []) {
      if (entry.value.kind === "empty") continue;
      const key = `${entry.col}:${entry.row}`;
      if (!seen.has(key)) {
        seen.add(key);
        coords.push({ column: entry.col, row: entry.row });
      }
    }
    return coords;
  });

  const lookup =
    (homeIdx: number) =>
    (sheetName: string | undefined, col: number, row: number): CellValueV1 => {
      const targetIdx =
        sheetName === undefined
          ? homeIdx
          : sheetsRaw.findIndex(
              (s) => s.name.toLowerCase() === sheetName.toLowerCase(),
            );
      if (targetIdx < 0) return { kind: "empty" };
      const dense = grids[targetIdx]?.[row - 1]?.[col - 1];
      if (dense !== undefined) return dense;
      return sparseMaps[targetIdx]?.get(`${col}:${row}`) ?? { kind: "empty" };
    };

  const listPopulatedCells =
    (homeIdx: number) =>
    (
      sheetName: string | undefined,
      minCol: number,
      minRow: number,
      maxCol: number,
      maxRow: number,
    ) => {
      const targetIdx =
        sheetName === undefined
          ? homeIdx
          : sheetsRaw.findIndex(
              (s) => s.name.toLowerCase() === sheetName.toLowerCase(),
            );
      if (targetIdx < 0) return [];
      const coords = populatedBySheet[targetIdx] ?? [];
      return coords.filter(
        (coord) =>
          coord.column >= minCol &&
          coord.column <= maxCol &&
          coord.row >= minRow &&
          coord.row <= maxRow,
      );
    };

  const sheets: ParsedWorkbookSheetV1[] = sheetsRaw.map(
    (rawSheet, sheetIdx) => {
      let formulaCount = 0;
      const sheetLookup = lookup(sheetIdx);
      const sheetCellIndex = listPopulatedCells(sheetIdx);
      const rows: ParsedWorkbookCellV1[][] = rawSheet.grid.map((row) =>
        row.map((cell) => {
          let computed: string | number | boolean | null = cell.raw;
          if (cell.formula) {
            formulaCount += 1;
            const evaluated: FormulaValueV1 | undefined = evaluateFormula(
              cell.formula,
              sheetLookup,
              new Set<string>(),
              0,
              rawSheet.name,
              sheetCellIndex,
            );
            if (evaluated !== undefined) {
              computed = evaluated;
            } else {
              computed = cell.storedValue ?? null;
            }
          } else if (cell.isDate && typeof cell.raw === "number") {
            computed = excelSerialToIsoDate(cell.raw);
          }
          const editable =
            !cell.formula &&
            cell.row > 1 &&
            typeof cell.raw === "number" &&
            !cell.isDate;
          return {
            col: cell.col,
            computed,
            ...(cell.currency ? { currency: cell.currency } : {}),
            editable,
            ...(cell.formula ? { formula: cell.formula } : {}),
            ...(cell.isDate ? { isDate: true } : {}),
            ...(cell.isPercent ? { isPercent: true } : {}),
            missing: cell.missing,
            ...(cell.numFmt ? { numFmt: cell.numFmt } : {}),
            raw: cell.raw,
            ref: cell.ref,
            row: cell.row,
            ...(cell.storedValue !== undefined
              ? { storedValue: cell.storedValue }
              : {}),
            ...(cell.unit ? { unit: cell.unit } : {}),
          };
        }),
      );

      const headerCells = rows[0] ?? [];
      const headers = headerCells.map((cell, idx) =>
        cell.computed !== null && String(cell.computed).trim() !== ""
          ? String(cell.computed).trim()
          : `Column ${columnName(idx + 1)}`,
      );
      const columns = profileColumns(headers, rows);
      return {
        columns,
        formulaCount,
        name: rawSheet.name,
        rows,
      };
    },
  );

  return { sheets };
}

/** Parses an `.xlsx` byte buffer into structured sheets, cells, formulas, and units. */
export function parseWorkbookDataV1(bytes: Uint8Array): ParsedWorkbookDataV1 {
  const entries = unzipSync(bytes);
  const names = Object.keys(entries);
  if (names.length > MAX_ZIP_ENTRIES) {
    throw new Error("Workbook archive exceeds maximum ZIP entry limit.");
  }
  let expandedBytes = 0;
  for (const name of names) {
    expandedBytes += entries[name]!.byteLength;
    if (expandedBytes > MAX_EXPANDED_BYTES) {
      throw new Error("Workbook expanded size exceeds maximum safety limit.");
    }
  }

  const readText = (path: string): string | undefined => {
    const clean = path.replace(/^\/+/u, "");
    const raw = entries[clean];
    return raw ? strFromU8(raw) : undefined;
  };

  // Shared strings
  const sharedStrings: string[] = [];
  const sstXml = readText("xl/sharedStrings.xml");
  if (sstXml) {
    const sstDoc = parseXmlDoc(sstXml);
    const items = allByLocalName(sstDoc.documentElement, "si");
    for (const si of items) {
      const ts = allByLocalName(si, "t");
      sharedStrings.push(ts.map((t) => t.textContent ?? "").join(""));
    }
  }

  // Number formats from styles.xml
  const xfNumFmtIds: number[] = [];
  const customNumFmts = new Map<number, string>();
  const stylesXml = readText("xl/styles.xml");
  if (stylesXml) {
    const stylesDoc = parseXmlDoc(stylesXml);
    for (const numFmt of allByLocalName(stylesDoc.documentElement, "numFmt")) {
      const id = Number(numFmt.getAttribute("numFmtId"));
      const code = numFmt.getAttribute("formatCode") ?? "";
      if (Number.isInteger(id) && code) {
        customNumFmts.set(id, code);
      }
    }
    const cellXfsList = allByLocalName(stylesDoc.documentElement, "cellXfs");
    if (cellXfsList[0]) {
      for (const xf of directChildrenByLocalName(cellXfsList[0], "xf")) {
        xfNumFmtIds.push(Number(xf.getAttribute("numFmtId") ?? "0"));
      }
    }
  }

  // Relationships for xl/workbook.xml
  const relTargets = new Map<string, string>();
  const wbRelsXml = readText("xl/_rels/workbook.xml.rels");
  if (wbRelsXml) {
    const relsDoc = parseXmlDoc(wbRelsXml);
    for (const rel of allByLocalName(relsDoc.documentElement, "Relationship")) {
      const id = rel.getAttribute("Id");
      const target = rel.getAttribute("Target");
      if (id && target) {
        const normalized = target.startsWith("/")
          ? target.slice(1)
          : target.startsWith("xl/")
            ? target
            : `xl/${target.replace(/^\.\//u, "")}`;
        relTargets.set(id, normalized);
      }
    }
  }

  const workbookXml = readText("xl/workbook.xml");
  if (!workbookXml) {
    throw new Error("Workbook archive is missing xl/workbook.xml.");
  }
  const wbDoc = parseXmlDoc(workbookXml);
  const sheetElems = allByLocalName(wbDoc.documentElement, "sheet");

  const parsedSheetsRaw: {
    readonly name: string;
    readonly sparseCells?: readonly RawSparseCell[];
    readonly grid: (readonly {
      readonly col: number;
      readonly currency?: string;
      readonly formula?: string;
      readonly isDate?: boolean;
      readonly isPercent?: boolean;
      readonly missing: boolean;
      readonly numFmt?: string;
      readonly raw: string | number | boolean | null;
      readonly ref: string;
      readonly row: number;
      readonly storedValue?: string | number | boolean | null;
      readonly unit?: string;
    }[])[];
  }[] = [];

  sheetElems.forEach((sheetEl, sheetIdx) => {
    const stateAttr = sheetEl.getAttribute("state");
    if (stateAttr === "hidden" || stateAttr === "veryHidden") return;
    const name = sheetEl.getAttribute("name") || `Sheet${sheetIdx + 1}`;
    const rid =
      sheetEl.getAttribute("r:id") ??
      sheetEl.getAttributeNS(
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
        "id",
      ) ??
      "";
    const sheetPath =
      relTargets.get(rid) ?? `xl/worksheets/sheet${sheetIdx + 1}.xml`;
    const sheetXml = readText(sheetPath);
    if (!sheetXml) return;

    const doc = parseXmlDoc(sheetXml);
    const sheetData = allByLocalName(doc.documentElement, "sheetData")[0];
    if (!sheetData) return;

    const cellMap = new Map<
      string,
      {
        readonly col: number;
        readonly currency?: string;
        readonly formula?: string;
        readonly isDate?: boolean;
        readonly isPercent?: boolean;
        readonly missing: boolean;
        readonly numFmt?: string;
        readonly raw: string | number | boolean | null;
        readonly ref: string;
        readonly row: number;
        readonly storedValue?: string | number | boolean | null;
        readonly unit?: string;
      }
    >();
    const sparseCells: RawSparseCell[] = [];
    let maxRow = 0;
    let maxCol = 0;

    for (const rowEl of directChildrenByLocalName(sheetData, "row")) {
      const explicitRow = Number(rowEl.getAttribute("r") ?? "0");
      for (const cEl of directChildrenByLocalName(rowEl, "c")) {
        const refAttr = cEl.getAttribute("r") ?? "";
        const coords = parseCellRef(refAttr);
        const col = coords ? coords.column : maxCol + 1;
        const row = coords ? coords.row : Math.max(explicitRow, 1);
        if (row < 1 || row > EXCEL_MAX_ROW || col < 1 || col > EXCEL_MAX_COL)
          continue;

        const typeAttr = cEl.getAttribute("t") ?? "";
        const styleAttr = cEl.getAttribute("s");
        const styleIdx = styleAttr !== null ? Number(styleAttr) : undefined;
        const numFmtId =
          styleIdx !== undefined ? xfNumFmtIds[styleIdx] : undefined;
        const numFmt =
          numFmtId !== undefined
            ? (customNumFmts.get(numFmtId) ?? BUILTIN_NUM_FMTS[numFmtId])
            : undefined;
        const fmtHints = inferCurrencyAndKindFromFmt(numFmt);

        const fEl = directChildrenByLocalName(cEl, "f")[0];
        const vEl = directChildrenByLocalName(cEl, "v")[0];
        const isEl = directChildrenByLocalName(cEl, "is")[0];

        const formula =
          fromStoredFormula(fEl?.textContent?.trim() ?? "") || undefined;
        let scalar: string | number | boolean | null = null;
        let missing = false;

        if (typeAttr === "inlineStr" && isEl) {
          const text = allByLocalName(isEl, "t")
            .map((t) => t.textContent ?? "")
            .join("");
          scalar = text;
          missing = text.trim() === "";
        } else if (typeAttr === "s" && vEl) {
          const idx = Number(vEl.textContent ?? "");
          const text = sharedStrings[idx] ?? "";
          scalar = text;
          missing = text.trim() === "";
        } else if (typeAttr === "str" && vEl) {
          const text = vEl.textContent ?? "";
          scalar = text;
          missing = text.trim() === "";
        } else if (typeAttr === "b" && vEl) {
          scalar = vEl.textContent === "1";
        } else if (typeAttr === "e" && vEl) {
          scalar = vEl.textContent ?? "#ERROR!";
        } else if (vEl && vEl.textContent !== null && vEl.textContent !== "") {
          const num = Number(vEl.textContent);
          scalar = Number.isFinite(num) ? num : vEl.textContent;
        } else {
          missing = true;
        }

        if (row > MAX_PARSE_ROWS || col > MAX_PARSE_COLS) {
          // Retain sparse cells beyond the dense display cap so full-sheet formulas
          // (e.g. COUNTA overflow guards up to row 1,048,576) evaluate accurately.
          if (sparseCells.length < MAX_SPARSE_CELLS) {
            let value: CellValueV1 = { kind: "empty" };
            if (formula) {
              value = { formula, kind: "formula" };
            } else if (!missing && scalar !== null && scalar !== "") {
              if (typeof scalar === "number") {
                value = { kind: "number", value: scalar };
              } else if (typeof scalar === "boolean") {
                value = { kind: "boolean", value: scalar };
              } else {
                value = cellValue(scalar);
              }
            }
            if (value.kind !== "empty") {
              sparseCells.push({ col, row, value });
            }
          }
          continue;
        }

        maxRow = Math.max(maxRow, row);
        maxCol = Math.max(maxCol, col);

        const stringHints =
          typeof scalar === "string"
            ? extractInlineOrNumericText(scalar)
            : undefined;
        const currency = fmtHints.currency ?? stringHints?.currency;
        const isPercent =
          Boolean(fmtHints.isPercent) || Boolean(stringHints?.isPercent);
        const isDate = Boolean(fmtHints.isDate) || Boolean(stringHints?.isDate);
        const unit = stringHints?.unit;

        cellMap.set(cellRef(col, row), {
          col,
          ...(currency ? { currency } : {}),
          ...(formula ? { formula } : {}),
          ...(isDate ? { isDate: true } : {}),
          ...(isPercent ? { isPercent: true } : {}),
          missing: missing && !formula,
          ...(numFmt ? { numFmt } : {}),
          raw: formula ? `=${formula}` : scalar,
          ref: cellRef(col, row),
          row,
          ...(formula ? { storedValue: scalar } : {}),
          ...(unit ? { unit } : {}),
        });
      }
    }

    const rowCount = Math.max(1, maxRow);
    const colCount = Math.max(1, maxCol);
    const grid = Array.from({ length: rowCount }, (_, rIdx) =>
      Array.from({ length: colCount }, (_, cIdx) => {
        const ref = cellRef(cIdx + 1, rIdx + 1);
        return (
          cellMap.get(ref) ?? {
            col: cIdx + 1,
            missing: true,
            raw: null,
            ref,
            row: rIdx + 1,
          }
        );
      }),
    );

    parsedSheetsRaw.push({
      grid,
      name,
      ...(sparseCells.length > 0 ? { sparseCells } : {}),
    });
  });

  return resolveGridFormulas(parsedSheetsRaw);
}

function splitDelimitedLine(line: string, delimiter: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      result.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

/** The cells of a CSV or TSV file exactly as written, blank lines left out. */
export function delimitedRows(text: string, delimiter: "," | "\t"): string[][] {
  const lines: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if ((ch === "\n" || ch === "\r") && !inQuotes) {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      if (current.trim() !== "") lines.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim() !== "") lines.push(current);
  return lines.map((line) => splitDelimitedLine(line, delimiter));
}

/** Parses CSV/TSV text into the same structured workbook representation. */
export function parseDelimitedTableV1(
  text: string,
  delimiter: "," | "\t" = ",",
  sheetName = "Data",
): ParsedWorkbookDataV1 {
  const parsedRows = delimitedRows(text, delimiter).slice(0, MAX_PARSE_ROWS);
  const maxCols = Math.min(
    MAX_PARSE_COLS,
    Math.max(1, ...parsedRows.map((row) => row.length)),
  );
  const grid = (parsedRows.length > 0 ? parsedRows : [[""]]).map((row, rIdx) =>
    Array.from({ length: maxCols }, (_, cIdx) => {
      const ref = cellRef(cIdx + 1, rIdx + 1);
      const rawText = (row[cIdx] ?? "").trim();
      if (rIdx === 0) {
        return {
          col: cIdx + 1,
          missing: rawText === "",
          raw: rawText === "" ? null : rawText,
          ref,
          row: 1,
        };
      }
      if (rawText === "") {
        return {
          col: cIdx + 1,
          missing: true,
          raw: null,
          ref,
          row: rIdx + 1,
        };
      }
      const hints = extractInlineOrNumericText(rawText);
      const rawValue: string | number =
        hints.numericValue !== undefined && !hints.isDate
          ? hints.numericValue
          : rawText;
      return {
        col: cIdx + 1,
        ...(hints.currency ? { currency: hints.currency } : {}),
        ...(hints.isDate ? { isDate: true } : {}),
        ...(hints.isPercent ? { isPercent: true } : {}),
        missing: hints.missing,
        raw: rawValue,
        ref,
        row: rIdx + 1,
        ...(hints.unit ? { unit: hints.unit } : {}),
      };
    }),
  );

  return resolveGridFormulas([{ grid, name: sheetName }]);
}

/** Applies in-memory cell overrides onto parsed workbook data and recalculates all formulas. */
export function recalculateWorkbookDataV1(
  workbook: ParsedWorkbookDataV1,
  editsBySheet: Readonly<
    Record<string, Readonly<Record<string, number | string | null>>>
  >,
): ParsedWorkbookDataV1 {
  const rawSheets = workbook.sheets.map((sheet) => {
    const sheetEdits = editsBySheet[sheet.name] ?? {};
    const grid = sheet.rows.map((row) =>
      row.map((cell) => {
        if (cell.formula) {
          return {
            col: cell.col,
            ...(cell.currency ? { currency: cell.currency } : {}),
            formula: cell.formula,
            ...(cell.isDate ? { isDate: true } : {}),
            ...(cell.isPercent ? { isPercent: true } : {}),
            missing: false,
            ...(cell.numFmt ? { numFmt: cell.numFmt } : {}),
            raw: cell.raw,
            ref: cell.ref,
            row: cell.row,
            ...(cell.storedValue !== undefined
              ? { storedValue: cell.storedValue }
              : {}),
            ...(cell.unit ? { unit: cell.unit } : {}),
          };
        }
        if (Object.prototype.hasOwnProperty.call(sheetEdits, cell.ref)) {
          const next = sheetEdits[cell.ref] ?? null;
          const missing = next === null || next === "";
          const hints =
            typeof next === "string"
              ? extractInlineOrNumericText(next)
              : undefined;
          const nextRaw =
            hints?.numericValue !== undefined && !hints.isDate
              ? hints.numericValue
              : next;
          return {
            col: cell.col,
            ...(cell.currency || hints?.currency
              ? { currency: cell.currency ?? hints?.currency }
              : {}),
            ...(cell.isDate || hints?.isDate ? { isDate: true } : {}),
            ...(cell.isPercent || hints?.isPercent ? { isPercent: true } : {}),
            missing,
            ...(cell.numFmt ? { numFmt: cell.numFmt } : {}),
            raw: nextRaw,
            ref: cell.ref,
            row: cell.row,
            ...(cell.unit || hints?.unit
              ? { unit: cell.unit ?? hints?.unit }
              : {}),
          };
        }
        return {
          col: cell.col,
          ...(cell.currency ? { currency: cell.currency } : {}),
          ...(cell.isDate ? { isDate: true } : {}),
          ...(cell.isPercent ? { isPercent: true } : {}),
          missing: cell.missing,
          ...(cell.numFmt ? { numFmt: cell.numFmt } : {}),
          raw: cell.raw,
          ref: cell.ref,
          row: cell.row,
          ...(cell.unit ? { unit: cell.unit } : {}),
        };
      }),
    );
    return { grid, name: sheet.name };
  });
  return resolveGridFormulas(rawSheets);
}
