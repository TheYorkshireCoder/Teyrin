import { DECORATION_NAME } from "./pptx.js";
import { DOMParser, type Element as XmlElement } from "@xmldom/xmldom";
import { strFromU8, unzipSync } from "fflate";

import { NS } from "./xml.js";
import { columnIndex, parseCellRef } from "./cells.js";
import type { ChartPlanV1, DocumentBlockV1, DocumentPlanV1 } from "./plan.js";
import { verifyWorkbookFormulas } from "./xlsx.js";

export type RenderFidelityV1 =
  "exact_rendered" | "approximate_preview" | "structural_only";

export interface DeliverableQualityIssueV1 {
  readonly code: string;
  readonly location?: string;
  readonly message: string;
  readonly severity: "error" | "warning";
}

export interface DeliverableQualityAuditV1 {
  readonly checks: readonly string[];
  readonly format: "docx" | "pdf" | "pptx" | "xlsx";
  readonly issues: readonly DeliverableQualityIssueV1[];
  readonly passed: boolean;
  readonly renderFidelity: RenderFidelityV1;
}

const SLIDE_WIDTH_EMU = 12_192_000;
const SLIDE_HEIGHT_EMU = 6_858_000;

function parseXmlSafe(xml: string) {
  return new DOMParser({ onError: () => undefined }).parseFromString(
    xml,
    "application/xml",
  );
}

function collectByLocalName(
  root: XmlElement | null,
  localName: string,
): XmlElement[] {
  if (!root) return [];
  const out: XmlElement[] = [];
  const walk = (node: XmlElement) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType !== 1) continue;
      const el = child as XmlElement;
      if ((el.localName ?? el.nodeName) === localName) {
        out.push(el);
      }
      walk(el);
    }
  };
  walk(root);
  return out;
}

function collectPlannedSeriesNames(
  blocks: readonly DocumentBlockV1[],
): string[] {
  const names: string[] = [];
  for (const b of blocks) {
    if (b.type === "figure" && b.chart) {
      for (const s of b.chart.series) {
        names.push(s.name);
      }
    } else if (b.type === "appendix") {
      names.push(...collectPlannedSeriesNames(b.blocks));
    }
  }
  return names;
}

function collectPlannedHeadings(blocks: readonly DocumentBlockV1[]): string[] {
  const headings: string[] = [];
  for (const b of blocks) {
    if (b.type === "heading") {
      headings.push(b.text);
    } else if (b.type === "appendix") {
      headings.push(b.title);
      headings.push(...collectPlannedHeadings(b.blocks));
    }
  }
  return headings;
}

function collectPlannedSources(blocks: readonly DocumentBlockV1[]): string[] {
  const labels: string[] = [];
  for (const b of blocks) {
    if (b.type === "sources") {
      for (const item of b.items) {
        if (item.label.trim()) labels.push(item.label.trim());
      }
    } else if (b.type === "appendix") {
      labels.push(...collectPlannedSources(b.blocks));
    }
  }
  return labels;
}

function collectPlannedFigures(
  blocks: readonly DocumentBlockV1[],
): { readonly title: string }[] {
  const figures: { readonly title: string }[] = [];
  for (const b of blocks) {
    if (b.type === "figure") {
      figures.push({ title: b.title });
    } else if (b.type === "appendix") {
      figures.push(...collectPlannedFigures(b.blocks));
    }
  }
  return figures;
}

function collectPlannedMetrics(
  blocks: readonly DocumentBlockV1[],
): { readonly label: string; readonly value: string }[] {
  const metrics: { readonly label: string; readonly value: string }[] = [];
  for (const b of blocks) {
    if (b.type === "metrics") {
      for (const item of b.items) {
        if (item.value.trim()) {
          metrics.push({ label: item.label, value: item.value.trim() });
        }
      }
    } else if (b.type === "appendix") {
      metrics.push(...collectPlannedMetrics(b.blocks));
    }
  }
  return metrics;
}

function resolveZipRelTarget(baseDir: string, target: string): string {
  const normalized = target.replaceAll("\\", "/");
  const baseParts = baseDir ? baseDir.split("/").filter(Boolean) : [];
  for (const segment of normalized.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") baseParts.pop();
    else baseParts.push(segment);
  }
  return baseParts.join("/");
}

function parseSheetNumericCells(sheetXml: string): Map<string, number> {
  const map = new Map<string, number>();
  const doc = parseXmlSafe(sheetXml);
  for (const cell of collectByLocalName(doc.documentElement, "c")) {
    const ref = cell.getAttribute("r");
    const cellType = cell.getAttribute("t");
    if (!ref || cellType === "s" || cellType === "inlineStr") continue;
    const vEl = collectByLocalName(cell, "v")[0];
    if (!vEl?.textContent) continue;
    const num = Number(vEl.textContent.trim());
    if (Number.isFinite(num)) map.set(ref.toUpperCase(), num);
  }
  return map;
}

function expandRangeRefs(rangeText: string): string[] {
  const cleaned = rangeText.replaceAll("$", "").trim();
  const [startRaw, endRaw] = cleaned.split(":");
  const start = parseCellRef(startRaw ?? "");
  const end = parseCellRef(endRaw ?? startRaw ?? "");
  if (!start || !end) return [];
  const colLetters = (idx: number): string => {
    let n = idx;
    let out = "";
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };
  const minCol = Math.min(start.column, end.column);
  const maxCol = Math.max(start.column, end.column);
  const minRow = Math.min(start.row, end.row);
  const maxRow = Math.max(start.row, end.row);
  const refs: string[] = [];
  for (let r = minRow; r <= maxRow; r += 1) {
    for (let c = minCol; c <= maxCol; c += 1) {
      refs.push(`${colLetters(c)}${r}`);
    }
  }
  return refs;
}

function auditXlsx(
  bytes: Uint8Array,
  plan?: DocumentPlanV1,
): DeliverableQualityAuditV1 {
  const issues: DeliverableQualityIssueV1[] = [];
  const checks: string[] = [];
  const entries = unzipSync(bytes);
  const workbookBytes = entries["xl/workbook.xml"];
  if (!workbookBytes) {
    return {
      checks: [],
      format: "xlsx",
      issues: [
        {
          code: "xlsx_missing_workbook",
          message: "Workbook archive is missing xl/workbook.xml.",
          severity: "error",
        },
      ],
      passed: false,
      renderFidelity: "structural_only",
    };
  }
  const workbookXml = strFromU8(workbookBytes);

  // Check print areas per localSheetId
  const printAreas = new Map<
    number,
    { readonly endCol: number; readonly endRow: number }
  >();
  const wbDoc = parseXmlSafe(workbookXml);
  for (const dn of collectByLocalName(wbDoc.documentElement, "definedName")) {
    if (dn.getAttribute("name") !== "_xlnm.Print_Area") continue;
    const localSheetId = Number(dn.getAttribute("localSheetId") ?? "-1");
    const refText = (dn.textContent ?? "").trim();
    const bang = refText.indexOf("!");
    const rangePart = bang >= 0 ? refText.slice(bang + 1) : refText;
    const parts = rangePart.split(":");
    const end = parseCellRef(parts[parts.length - 1] ?? "");
    if (localSheetId >= 0 && end) {
      printAreas.set(localSheetId, {
        endCol: end.column,
        endRow: end.row,
      });
    }
  }

  // Check every visible sheet for fitToPage="1" and drawing containment inside Print_Area
  const sheetEls = collectByLocalName(wbDoc.documentElement, "sheet");
  let chartFilesChecked = 0;
  sheetEls.forEach((sheetEl, sheetIdx) => {
    const state = sheetEl.getAttribute("state");
    if (state === "hidden" || state === "veryHidden") return;
    const sheetPath = `xl/worksheets/sheet${sheetIdx + 1}.xml`;
    const sheetXml = entries[sheetPath] ? strFromU8(entries[sheetPath]!) : "";
    if (!sheetXml) return;
    if (!sheetXml.includes('fitToPage="1"')) {
      issues.push({
        code: "xlsx_missing_fit_to_page",
        location: sheetEl.getAttribute("name") ?? sheetPath,
        message: 'Worksheet is missing <pageSetUpPr fitToPage="1"/>.',
        severity: "error",
      });
    }
    const relPath = `xl/worksheets/_rels/sheet${sheetIdx + 1}.xml.rels`;
    const relXml = entries[relPath] ? strFromU8(entries[relPath]!) : "";
    const drawMatch = /Target="([^"]*drawing\d+\.xml)"/u.exec(relXml);
    if (drawMatch) {
      const drawPath = drawMatch[1]!.startsWith("../")
        ? `xl/${drawMatch[1]!.slice(3)}`
        : drawMatch[1]!;
      const drawXml = entries[drawPath] ? strFromU8(entries[drawPath]!) : "";
      const toColMatch =
        /<xdr:to>[\s\S]*?<xdr:col>(\d+)<\/xdr:col>[\s\S]*?<xdr:row>(\d+)<\/xdr:row>/u.exec(
          drawXml,
        );
      if (toColMatch) {
        const chartEndCol = Number(toColMatch[1]) + 1;
        const chartEndRow = Number(toColMatch[2]) + 1;
        const area = printAreas.get(sheetIdx);
        if (!area) {
          issues.push({
            code: "xlsx_missing_print_area",
            location: sheetEl.getAttribute("name") ?? sheetPath,
            message: "Sheet has a chart but is missing _xlnm.Print_Area.",
            severity: "error",
          });
        } else if (chartEndCol > area.endCol || chartEndRow > area.endRow) {
          issues.push({
            code: "xlsx_chart_overhangs_print_area",
            location: sheetEl.getAttribute("name") ?? sheetPath,
            message: `Chart extends to ${chartEndCol}:${chartEndRow} beyond Print_Area ${area.endCol}:${area.endRow}.`,
            severity: "error",
          });
        }
      }
    }
  });

  // Validate drawing -> chart relationships resolve to existing ZIP parts
  const sheetXmlByName = new Map<string, string>();
  sheetEls.forEach((sheetEl, sheetIdx) => {
    const sName = sheetEl.getAttribute("name")?.trim();
    const sheetPath = `xl/worksheets/sheet${sheetIdx + 1}.xml`;
    if (sName && entries[sheetPath]) {
      sheetXmlByName.set(sName, strFromU8(entries[sheetPath]!));
    }
  });
  for (const name of Object.keys(entries)) {
    if (!/^xl\/drawings\/_rels\/drawing\d+\.xml\.rels$/iu.test(name)) continue;
    const relsDoc = parseXmlSafe(strFromU8(entries[name]!));
    for (const rel of collectByLocalName(
      relsDoc.documentElement,
      "Relationship",
    )) {
      const target = rel.getAttribute("Target") ?? "";
      if (!/chart\d+\.xml$/iu.test(target)) continue;
      const resolved = resolveZipRelTarget("xl/drawings", target);
      if (!entries[resolved] || entries[resolved]!.length === 0) {
        issues.push({
          code: "xlsx_broken_chart_rel",
          location: name,
          message: `Drawing relationship target "${target}" (${resolved}) is missing from the workbook archive.`,
          severity: "error",
        });
      }
    }
  }

  for (const name of Object.keys(entries)) {
    if (name.startsWith("xl/charts/chart") && name.endsWith(".xml")) {
      chartFilesChecked += 1;
      const chartXml = strFromU8(entries[name]!);
      const chartDoc = parseXmlSafe(chartXml);
      // Internal Excel charts must not carry orphan externalData relationships.
      const extDataEls = collectByLocalName(
        chartDoc.documentElement,
        "externalData",
      );
      if (extDataEls.length > 0) {
        const chartBase = name.slice("xl/charts/".length);
        const relFile = `xl/charts/_rels/${chartBase}.rels`;
        const chartRels = entries[relFile]
          ? collectByLocalName(
              parseXmlSafe(strFromU8(entries[relFile]!)).documentElement,
              "Relationship",
            )
          : [];
        for (const extEl of extDataEls) {
          const rId = extEl.getAttributeNS(NS.officeRelationships, "id");
          const matchingRel = rId
            ? chartRels.find((rel) => rel.getAttribute("Id") === rId)
            : undefined;
          const target = matchingRel?.getAttribute("Target") ?? "";
          const isExternal =
            matchingRel?.getAttribute("TargetMode") === "External";
          const resolved =
            target && !isExternal
              ? resolveZipRelTarget("xl/charts", target)
              : "";
          if (
            !rId ||
            !matchingRel ||
            (!isExternal && (!resolved || !entries[resolved]?.length))
          ) {
            issues.push({
              code: "xlsx_orphan_external_data_rel",
              location: name,
              message: `Chart contains <c:externalData r:id="${rId ?? ""}"/> without a valid target in ${relFile}.`,
              severity: "error",
            });
          }
        }
      }
      // Every chart formula reference must point to an existing worksheet.
      for (const refTag of ["numRef", "strRef"] as const) {
        for (const refEl of collectByLocalName(
          chartDoc.documentElement,
          refTag,
        )) {
          const fText =
            collectByLocalName(refEl, "f")[0]?.textContent?.trim() ?? "";
          const bang = fText.lastIndexOf("!");
          if (bang < 0) continue;
          const rawSheet = fText
            .slice(0, bang)
            .trim()
            .replace(/^'(.*)'$/u, "$1")
            .replaceAll("''", "'");
          if (!sheetXmlByName.has(rawSheet)) {
            issues.push({
              code: "xlsx_chart_missing_sheet_ref",
              location: `${name}:${fText}`,
              message: `Chart reference "${fText}" points to missing worksheet "${rawSheet}".`,
              severity: "error",
            });
          }
        }
      }
      if (
        !chartXml.includes("<c:numCache>") &&
        !chartXml.includes("<c:numLit>")
      ) {
        issues.push({
          code: "xlsx_chart_missing_values",
          location: name,
          message: "Chart XML is missing cached numeric series values.",
          severity: "error",
        });
      } else if (
        chartXml.includes("<c:numRef>") &&
        chartXml.includes("<c:numCache>")
      ) {
        for (const ser of collectByLocalName(chartDoc.documentElement, "ser")) {
          const numRef = collectByLocalName(ser, "numRef")[0];
          const fText = numRef
            ? (collectByLocalName(numRef, "f")[0]?.textContent?.trim() ?? "")
            : "";
          const cache = numRef
            ? collectByLocalName(numRef, "numCache")[0]
            : undefined;
          const bang = fText.lastIndexOf("!");
          if (!numRef || !cache || bang < 0) continue;
          const rawSheet = fText
            .slice(0, bang)
            .trim()
            .replace(/^'(.*)'$/u, "$1")
            .replaceAll("''", "'");
          const sheetXml = sheetXmlByName.get(rawSheet);
          if (!sheetXml) continue;
          const refs = expandRangeRefs(fText.slice(bang + 1));
          const cellValues = parseSheetNumericCells(sheetXml);
          for (const pt of collectByLocalName(cache, "pt")) {
            const idx = Number(pt.getAttribute("idx") ?? "-1");
            const vText = collectByLocalName(pt, "v")[0]?.textContent?.trim();
            if (idx < 0 || idx >= refs.length || vText === undefined) continue;
            const cachedNum = Number(vText);
            const expectedNum = cellValues.get(refs[idx]!);
            if (
              Number.isFinite(cachedNum) &&
              expectedNum !== undefined &&
              Math.abs(cachedNum - expectedNum) > 1e-6
            ) {
              issues.push({
                code: "xlsx_chart_stale_values",
                location: `${name}:${rawSheet}!${refs[idx]!}`,
                message: `Chart cached value (${cachedNum}) does not match worksheet cell ${rawSheet}!${refs[idx]!} (${expectedNum}).`,
                severity: "error",
              });
            }
          }
        }
      }
    }
  }
  if (issues.length === 0) {
    checks.push("print_area_verified");
  }

  const formulaCheck = verifyWorkbookFormulas(bytes);
  if (!formulaCheck.valid) {
    for (const m of formulaCheck.mismatches.slice(0, 8)) {
      issues.push({
        code: "xlsx_formula_mismatch",
        location: `${m.sheet}!${m.ref}`,
        message:
          m.stored === null && m.computed === null
            ? `The formula =${m.formula} gives an error instead of a value.`
            : `Stored formula result (${String(m.stored)}) does not match recalculated value (${String(m.computed)}) for =${m.formula}.`,
        severity: "error",
      });
    }
  } else {
    checks.push(
      formulaCheck.unchecked.length > 0
        ? "formula_recalc_partly_checked"
        : "formula_recalc_verified",
    );
  }

  if (
    plan?.kind === "spreadsheet" &&
    chartFilesChecked === 0 &&
    plan.sheets.some((s) => Boolean(s.chart))
  ) {
    issues.push({
      code: "xlsx_missing_planned_chart",
      message: "Workbook plan included a chart, but no chart XML was emitted.",
      severity: "error",
    });
  }

  const passed = issues.every((i) => i.severity !== "error");
  if (passed) checks.push("quality_audit_passed");
  return {
    checks,
    format: "xlsx",
    issues,
    passed,
    renderFidelity: "structural_only",
  };
}

function parseSlideBoxes(slideXml: string): {
  readonly box: {
    readonly h: number;
    readonly w: number;
    readonly x: number;
    readonly y: number;
  };
  readonly label: string;
}[] {
  const doc = parseXmlSafe(slideXml);
  const boxes: {
    readonly box: {
      readonly h: number;
      readonly w: number;
      readonly x: number;
      readonly y: number;
    };
    readonly label: string;
  }[] = [];
  const spTree = collectByLocalName(doc.documentElement, "spTree")[0];
  if (!spTree) return boxes;
  for (let child = spTree.firstChild; child; child = child.nextSibling) {
    if (child.nodeType !== 1) continue;
    const el = child as XmlElement;
    const kind = el.localName ?? el.nodeName;
    if (kind !== "sp" && kind !== "graphicFrame" && kind !== "pic") continue;
    if (
      collectByLocalName(el, "cNvPr")[0]?.getAttribute("name") ===
      DECORATION_NAME
    )
      continue;
    const xfrm = collectByLocalName(el, "xfrm")[0];
    if (!xfrm) continue;
    const off = collectByLocalName(xfrm, "off")[0];
    const ext = collectByLocalName(xfrm, "ext")[0];
    if (!off || !ext) continue;
    const x = Number(off.getAttribute("x") ?? "NaN");
    const y = Number(off.getAttribute("y") ?? "NaN");
    const w = Number(ext.getAttribute("cx") ?? "NaN");
    const h = Number(ext.getAttribute("cy") ?? "NaN");
    if (![x, y, w, h].every(Number.isFinite)) continue;
    // Ignore top accent strip or tiny connector arrows
    if (h < 250_000 || w < 250_000) continue;
    // Ignore full-bleed background cards if any
    if (w > SLIDE_WIDTH_EMU * 0.95 && h > SLIDE_HEIGHT_EMU * 0.9) continue;
    // Only collide shapes that aren't card frames wrapping text? No: roundRect background cards DO overlap their inner textboxes!
    // Check preset geometry: skip non-text pure background container roundRect/rect shapes if they contain no text
    const prstGeom = collectByLocalName(el, "prstGeom")[0]?.getAttribute(
      "prst",
    );
    const textContent = collectByLocalName(el, "t")
      .map((t) => t.textContent ?? "")
      .join("")
      .trim();
    if (
      (prstGeom === "roundRect" || prstGeom === "rect") &&
      !textContent &&
      kind === "sp"
    ) {
      continue;
    }
    boxes.push({
      box: { h, w, x, y },
      label: textContent.slice(0, 32) || kind,
    });
  }
  return boxes;
}

function auditPptx(bytes: Uint8Array): DeliverableQualityAuditV1 {
  const issues: DeliverableQualityIssueV1[] = [];
  const checks: string[] = [];
  const entries = unzipSync(bytes);
  const slidePaths = Object.keys(entries)
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/u.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  if (slidePaths.length === 0) {
    return {
      checks: [],
      format: "pptx",
      issues: [
        {
          code: "pptx_no_slides",
          message: "Presentation contains zero slides.",
          severity: "error",
        },
      ],
      passed: false,
      renderFidelity: "structural_only",
    };
  }

  for (const slidePath of slidePaths) {
    const xml = strFromU8(entries[slidePath]!);
    const doc = parseXmlSafe(xml);
    const texts = collectByLocalName(doc.documentElement, "t")
      .map((t) => t.textContent?.trim() ?? "")
      .filter(Boolean);
    const hasGraphic =
      collectByLocalName(doc.documentElement, "graphicFrame").length > 0 ||
      collectByLocalName(doc.documentElement, "pic").length > 0;
    if (texts.length === 0 && !hasGraphic) {
      issues.push({
        code: "pptx_blank_slide",
        location: slidePath,
        message: "Slide contains no visible text, table, chart, or image.",
        severity: "error",
      });
    }

    for (const rPr of collectByLocalName(doc.documentElement, "rPr")) {
      const szAttr = rPr.getAttribute("sz");
      if (szAttr !== null) {
        const sz = Number(szAttr);
        if (Number.isFinite(sz) && sz > 0 && sz < 900) {
          issues.push({
            code: "pptx_tiny_font",
            location: slidePath,
            message: `Text run font size ${sz / 100}pt is below minimum readable threshold (9pt).`,
            severity: "warning",
          });
        }
      }
    }

    const boxes = parseSlideBoxes(xml);
    for (const sp of collectByLocalName(doc.documentElement, "sp")) {
      const off = collectByLocalName(sp, "off")[0];
      const ext = collectByLocalName(sp, "ext")[0];
      const w = Number(ext?.getAttribute("cx") ?? 0);
      const h = Number(ext?.getAttribute("cy") ?? 0);
      if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
        continue;
      }
      const spText = collectByLocalName(sp, "t")
        .map((t) => t.textContent ?? "")
        .join(" ")
        .trim();
      if (spText.length < 40) continue;
      const rPrList = collectByLocalName(sp, "rPr");
      const firstSz = Number(rPrList[0]?.getAttribute("sz") ?? 1400);
      const fontPt =
        Number.isFinite(firstSz) && firstSz > 0 ? firstSz / 100 : 14;
      // 1 pt = 12,700 EMU; approximate average glyph width ≈ 0.55 em, line height ≈ 1.35 em.
      const charWidthEmu = Math.max(40_000, fontPt * 12_700 * 0.55);
      const charsPerLine = Math.max(8, Math.floor(w / charWidthEmu));
      const explicitLines = spText.split(/\r?\n/u);
      const wrappedLines = explicitLines.reduce(
        (sum, line) => sum + Math.max(1, Math.ceil(line.length / charsPerLine)),
        0,
      );
      const estimatedHeightEmu = wrappedLines * fontPt * 12_700 * 1.35;
      if (estimatedHeightEmu > h * 1.35 && off) {
        issues.push({
          code: "pptx_text_overflow",
          location: slidePath,
          message: `Text box "${spText.slice(0, 48)}…" is estimated to wrap to ${wrappedLines} lines and may overflow its height.`,
          severity: "warning",
        });
      }
    }
    for (let i = 0; i < boxes.length; i += 1) {
      const a = boxes[i]!;
      if (
        a.box.x < -25_000 ||
        a.box.y < -25_000 ||
        a.box.x + a.box.w > SLIDE_WIDTH_EMU + 40_000 ||
        a.box.y + a.box.h > SLIDE_HEIGHT_EMU + 40_000
      ) {
        issues.push({
          code: "pptx_clipped_element",
          location: slidePath,
          message: `Element "${a.label}" extends outside slide dimensions.`,
          severity: "error",
        });
      }
      for (let j = i + 1; j < boxes.length; j += 1) {
        const b = boxes[j]!;
        const overlapW =
          Math.min(a.box.x + a.box.w, b.box.x + b.box.w) -
          Math.max(a.box.x, b.box.x);
        const overlapH =
          Math.min(a.box.y + a.box.h, b.box.y + b.box.h) -
          Math.max(a.box.y, b.box.y);
        if (overlapW > 90_000 && overlapH > 90_000) {
          issues.push({
            code: "pptx_overlapping_elements",
            location: slidePath,
            message: `Elements "${a.label}" and "${b.label}" overlap significantly.`,
            severity: "error",
          });
        }
      }
    }
  }

  const passed = issues.every((i) => i.severity !== "error");
  if (passed) {
    checks.push("slide_layout_verified", "quality_audit_passed");
  }
  return {
    checks,
    format: "pptx",
    issues,
    passed,
    renderFidelity: "structural_only",
  };
}

function verifyWordCharts(
  entries: Record<string, Uint8Array>,
  root: XmlElement | null,
  plan?: DocumentPlanV1,
): boolean {
  const charts = Array.from(root?.getElementsByTagNameNS(NS.c, "chart") ?? []);
  const planned =
    plan?.kind === "document" ? plannedCharts(plan.blocks) : undefined;
  if (planned && planned.length !== charts.length) return false;
  if (charts.length === 0)
    return !Object.keys(entries).some((name) =>
      /^word\/charts\/chart\d+\.xml$/u.test(name),
    );
  const xml = (path: string) =>
    entries[path] && parseXmlSafe(strFromU8(entries[path])).documentElement;
  const rels = (path: string) =>
    Array.from(
      xml(path)?.getElementsByTagNameNS(
        NS.packageRelationships,
        "Relationship",
      ) ?? [],
    );
  const links = rels("word/_rels/document.xml.rels");
  const seen = new Set<string>();
  return charts.every((chart, index) => {
    const id = chart.getAttributeNS(NS.officeRelationships, "id");
    const link = links.find(
      (r) =>
        r.getAttribute("Id") === id &&
        r.getAttribute("Type") === NS.officeRelationships + "/chart",
    );
    const target = link?.getAttribute("Target");
    if (
      !id ||
      !target ||
      link?.getAttribute("TargetMode") === "External" ||
      seen.has(target)
    )
      return false;
    seen.add(target);
    const part = xml("word/" + target);
    if (!part) return false;
    const series = Array.from(part.getElementsByTagNameNS(NS.c, "ser"));
    const expected = planned?.[index];
    if (
      !series.length ||
      (expected &&
        (series.length !== expected.series.length ||
          expected.series.some(
            (s, i) =>
              series[i]
                ?.getElementsByTagNameNS(NS.c, "tx")
                .item(0)
                ?.getElementsByTagNameNS(NS.c, "v")
                .item(0)?.textContent !== s.name,
          )))
    )
      return false;
    const dataId = part
      .getElementsByTagNameNS(NS.c, "externalData")
      .item(0)
      ?.getAttributeNS(NS.officeRelationships, "id");
    const linkFile =
      "word/charts/_rels/" + target.slice("charts/".length) + ".rels";
    const data = rels(linkFile).find(
      (r) =>
        r.getAttribute("Id") === dataId &&
        r.getAttribute("Type") === NS.officeRelationships + "/package",
    );
    const workbook = data?.getAttribute("Target");
    return Boolean(
      dataId &&
      data?.getAttribute("TargetMode") !== "External" &&
      workbook?.startsWith("../embeddings/") &&
      entries["word/" + workbook.slice(3)]?.length,
    );
  });
}

function plannedCharts(blocks: readonly DocumentBlockV1[]): ChartPlanV1[] {
  return blocks.flatMap((b) =>
    b.type === "figure" && b.chart
      ? [b.chart]
      : b.type === "appendix"
        ? plannedCharts(b.blocks)
        : [],
  );
}

function auditDocx(
  bytes: Uint8Array,
  plan?: DocumentPlanV1,
): DeliverableQualityAuditV1 {
  const issues: DeliverableQualityIssueV1[] = [];
  const checks: string[] = [];
  const entries = unzipSync(bytes);
  const docBytes = entries["word/document.xml"];
  if (!docBytes) {
    return {
      checks: [],
      format: "docx",
      issues: [
        {
          code: "docx_missing_document_xml",
          message: "Word package is missing word/document.xml.",
          severity: "error",
        },
      ],
      passed: false,
      renderFidelity: "structural_only",
    };
  }
  const docXml = strFromU8(docBytes);
  const doc = parseXmlSafe(docXml);
  const allText = collectByLocalName(doc.documentElement, "t")
    .map((t) => t.textContent ?? "")
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
  const chartTextParts: string[] = [];
  for (const [entryName, entryBytes] of Object.entries(entries)) {
    if (!/^word\/charts\/chart\d+\.xml$/iu.test(entryName)) continue;
    try {
      const chartDoc = parseXmlSafe(strFromU8(entryBytes));
      for (const tag of ["t", "v"] as const) {
        for (const node of collectByLocalName(chartDoc.documentElement, tag)) {
          const val = node.textContent?.trim();
          if (val) chartTextParts.push(val);
        }
      }
    } catch {
      issues.push({
        code: "docx_corrupt_chart_xml",
        location: entryName,
        message: `Word chart part "${entryName}" could not be parsed as valid XML.`,
        severity: "error",
      });
    }
  }
  const searchableText = `${allText} ${chartTextParts.join(" ")}`.toLowerCase();

  if (
    /__TEYRIN_DOCX_CHART_\d+__/u.test(allText) ||
    !verifyWordCharts(entries, doc.documentElement, plan)
  ) {
    issues.push({
      code: "docx_broken_chart",
      message:
        "A Word chart is missing, unlinked or inconsistent with its source.",
      severity: "error",
    });
  }
  if (!allText) {
    issues.push({
      code: "docx_empty",
      message: "Word document contains no readable text.",
      severity: "error",
    });
  }

  if (plan?.kind === "document") {
    const seriesNames = collectPlannedSeriesNames(plan.blocks);
    for (const sName of seriesNames) {
      if (!searchableText.includes(sName.toLowerCase())) {
        issues.push({
          code: "docx_missing_chart_series",
          message: `Word document is missing planned chart series "${sName}".`,
          severity: "error",
        });
      }
    }
    const headings = collectPlannedHeadings(plan.blocks);
    for (const heading of headings) {
      if (
        heading.toLowerCase() !== plan.title.toLowerCase() &&
        !allText.toLowerCase().includes(heading.toLowerCase())
      ) {
        issues.push({
          code: "docx_missing_heading",
          message: `Word document is missing planned section heading "${heading}".`,
          severity: "warning",
        });
      }
    }
    const sourceLabels = collectPlannedSources(plan.blocks);
    for (const label of sourceLabels) {
      if (!searchableText.includes(label.toLowerCase())) {
        issues.push({
          code: "docx_missing_citation",
          message: `Word document is missing planned source citation "${label}".`,
          severity: "error",
        });
      }
    }
  }

  const passed = issues.every((i) => i.severity !== "error");
  if (passed) checks.push("quality_audit_passed");
  return {
    checks,
    format: "docx",
    issues,
    passed,
    renderFidelity: "structural_only",
  };
}

function auditPdf(
  bytes: Uint8Array,
  plan?: DocumentPlanV1,
  extractedPages?: readonly string[],
  renderFidelity: RenderFidelityV1 = "structural_only",
): DeliverableQualityAuditV1 {
  const issues: DeliverableQualityIssueV1[] = [];
  const checks: string[] = [];
  const raw = Buffer.from(bytes).toString("latin1");
  if (!raw.startsWith("%PDF-") || !raw.includes("%%EOF")) {
    issues.push({
      code: "pdf_invalid_structure",
      message: "PDF file header or EOF marker is missing.",
      severity: "error",
    });
  }

  if (extractedPages && extractedPages.length > 0) {
    extractedPages.forEach((pageText, idx) => {
      if (!pageText.trim()) {
        issues.push({
          code: "pdf_blank_page",
          location: `page ${idx + 1}`,
          message: `PDF page ${idx + 1} extracted with blank text content.`,
          severity: "error",
        });
      }
    });
    if (plan?.kind === "document") {
      const joined = extractedPages
        .join("\n")
        .replace(/\s+/gu, " ")
        .toLowerCase();
      for (const sName of collectPlannedSeriesNames(plan.blocks)) {
        if (!joined.includes(sName.toLowerCase())) {
          issues.push({
            code: "pdf_missing_chart_series",
            message: `PDF text is missing chart series "${sName}".`,
            severity: "error",
          });
        }
      }
      for (const metric of collectPlannedMetrics(plan.blocks)) {
        const normVal = metric.value.replace(/\s+/gu, " ").toLowerCase();
        if (!joined.includes(normVal)) {
          issues.push({
            code: "pdf_stale_or_missing_metric",
            location: metric.label,
            message: `PDF text is missing or stale for metric "${metric.label}" (${metric.value}).`,
            severity: "error",
          });
        }
      }
      for (const label of collectPlannedSources(plan.blocks)) {
        if (!joined.includes(label.replace(/\s+/gu, " ").toLowerCase())) {
          issues.push({
            code: "pdf_missing_citation",
            message: `PDF text is missing planned source citation "${label}".`,
            severity: "error",
          });
        }
      }
      for (const fig of collectPlannedFigures(plan.blocks)) {
        const figTitle = fig.title.trim();
        if (
          !figTitle ||
          figTitle.endsWith("...") ||
          !joined.includes(figTitle.replace(/\s+/gu, " ").toLowerCase())
        ) {
          issues.push({
            code: "pdf_clipped_or_missing_caption",
            message: `PDF figure caption "${figTitle || "(empty)"}" is clipped or missing.`,
            severity: "error",
          });
        }
      }
    }
  }

  const passed = issues.every((i) => i.severity !== "error");
  if (passed) checks.push("quality_audit_passed");
  return {
    checks,
    format: "pdf",
    issues,
    passed,
    renderFidelity,
  };
}

/** Post-generation structural and visual-layout audit across exported PDF, DOCX, PPTX, and XLSX deliverables. */
export function auditDeliverableArtifactV1(input: {
  readonly bytes: Uint8Array;
  readonly extractedPages?: readonly string[];
  readonly format: "docx" | "pdf" | "pptx" | "xlsx";
  readonly plan?: DocumentPlanV1;
  readonly renderFidelity?: RenderFidelityV1;
}): DeliverableQualityAuditV1 {
  switch (input.format) {
    case "xlsx":
      return auditXlsx(input.bytes, input.plan);
    case "pptx":
      return auditPptx(input.bytes);
    case "docx":
      return auditDocx(input.bytes, input.plan);
    case "pdf":
      return auditPdf(
        input.bytes,
        input.plan,
        input.extractedPages,
        input.renderFidelity ?? "structural_only",
      );
  }
}

export { columnIndex };
