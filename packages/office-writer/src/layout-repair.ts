import { createHash } from "node:crypto";

import {
  contrastRatioHexV1,
  ensureReadableContrastHexV1,
} from "./document-normalize.js";
import type {
  ChartPlanV1,
  DocumentBlockV1,
  DocumentBrandProfileV1,
  DocumentPlanV1,
  SheetPlanV1,
  SlidePlanV1,
} from "./plan.js";
import { auditPresentationLayout, expandOvercrowdedSlidesV1 } from "./pptx.js";
import type { DeliverableQualityIssueV1 } from "./quality-audit.js";

export interface PlanValueFingerprintV1 {
  readonly cellValues: readonly string[];
  readonly citations: readonly string[];
  readonly metricValues: readonly string[];
  readonly seriesValues: readonly string[];
  readonly sha256: string;
}

export interface LayoutRepairEvidenceV1 {
  readonly actualRender: "not_run" | "verified";
  readonly approximatePreview: "not_run" | "verified";
  readonly structural: "checked";
}

export interface LayoutRepairResultV1 {
  readonly evidence: LayoutRepairEvidenceV1;
  readonly passesRun: number;
  readonly plan: DocumentPlanV1;
  readonly repairedIssueCodes: readonly string[];
  readonly unresolvedIssues: readonly DeliverableQualityIssueV1[];
  readonly valuesPreserved: boolean;
}

function collectBlockValues(
  blocks: readonly DocumentBlockV1[],
  metrics: string[],
  cells: string[],
  series: string[],
  citations: string[],
): void {
  for (const block of blocks) {
    if (block.type === "metrics") {
      for (const item of block.items) {
        metrics.push(`${item.label}=${item.value}`);
      }
    } else if (block.type === "table") {
      for (const row of block.rows) {
        cells.push(row.join("|"));
      }
    } else if (block.type === "figure" && block.chart) {
      for (const s of block.chart.series) {
        series.push(`${s.name}:${s.values.join(",")}`);
      }
    } else if (block.type === "sources") {
      for (const item of block.items) {
        citations.push(`${item.label}:${item.reference}`);
      }
    } else if (block.type === "appendix") {
      collectBlockValues(block.blocks, metrics, cells, series, citations);
    }
  }
}

/** Captures a canonical hash of every numeric, table, metric, chart, and citation value in a plan. */
export function extractPlanValueFingerprintV1(
  plan: DocumentPlanV1,
): PlanValueFingerprintV1 {
  const metricValues: string[] = [];
  const cellValues: string[] = [];
  const seriesValues: string[] = [];
  const citations: string[] = [];

  if (plan.kind === "document") {
    collectBlockValues(
      plan.blocks,
      metricValues,
      cellValues,
      seriesValues,
      citations,
    );
  } else if (plan.kind === "presentation") {
    for (const slide of plan.slides) {
      for (const m of slide.metrics ?? []) {
        metricValues.push(`${m.label}=${m.value}`);
      }
      if (slide.table) {
        for (const row of slide.table.rows) {
          cellValues.push(row.join("|"));
        }
      }
      if (slide.chart) {
        for (const s of slide.chart.series) {
          seriesValues.push(`${s.name}:${s.values.join(",")}`);
        }
      }
    }
  } else if (plan.kind === "spreadsheet") {
    for (const sheet of plan.sheets) {
      for (const row of sheet.rows) {
        cellValues.push(
          row.map((c) => (c === null ? "" : String(c))).join("|"),
        );
      }
      if (sheet.chart) {
        for (const s of sheet.chart.series) {
          seriesValues.push(`${s.name}:${s.values.join(",")}`);
        }
      }
    }
  }

  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        cellValues,
        citations,
        metricValues,
        seriesValues,
      }),
    )
    .digest("hex");

  return {
    cellValues,
    citations,
    metricValues,
    seriesValues,
    sha256: digest,
  };
}

function buildDefaultChartAltText(chart: ChartPlanV1): string {
  return `${chart.title ? `${chart.title}: ` : ""}${chart.type.replaceAll("_", " ")} chart showing ${chart.series.map((s) => s.name).join(", ")} across ${chart.categories.join(", ")}.`;
}

function inspectBrandContrast(
  brandProfile: DocumentBrandProfileV1 | undefined,
  issues: DeliverableQualityIssueV1[],
): void {
  if (!brandProfile) return;
  const bg = brandProfile.surfaceColor ?? "FFFFFF";
  if (
    brandProfile.primaryColor &&
    (contrastRatioHexV1(brandProfile.primaryColor, "FFFFFF") < 4.5 ||
      contrastRatioHexV1(brandProfile.primaryColor, bg) < 4.5)
  ) {
    issues.push({
      code: "layout_low_contrast_brand",
      location: "brandProfile.primaryColor",
      message: `Brand primary colour #${brandProfile.primaryColor} is below 4.5:1 contrast.`,
      severity: "error",
    });
  }
  if (
    brandProfile.accentColor &&
    (contrastRatioHexV1(brandProfile.accentColor, "FFFFFF") < 4.5 ||
      contrastRatioHexV1(brandProfile.accentColor, bg) < 4.5)
  ) {
    issues.push({
      code: "layout_low_contrast_brand",
      location: "brandProfile.accentColor",
      message: `Brand accent colour #${brandProfile.accentColor} is below 4.5:1 contrast.`,
      severity: "error",
    });
  }
}

function inspectBlocksLayout(
  blocks: readonly DocumentBlockV1[],
  issues: DeliverableQualityIssueV1[],
): void {
  blocks.forEach((block, idx) => {
    if (block.type === "heading") {
      const next = blocks[idx + 1];
      if (!next || next.type === "section_break") {
        issues.push({
          code: "layout_stranded_heading",
          location: block.text,
          message: `Heading "${block.text}" is stranded before a break or end of section.`,
          severity: "error",
        });
      }
    } else if (block.type === "figure") {
      if (block.chart && !block.chart.altText?.trim()) {
        issues.push({
          code: "layout_missing_chart_alt_text",
          location: block.title,
          message: `Chart "${block.title}" is missing alternative text.`,
          severity: "error",
        });
      }
      if (
        block.caption &&
        (block.caption.trim().endsWith("...") ||
          block.caption.trim().length > 160)
      ) {
        issues.push({
          code: "layout_clipped_caption",
          location: block.title,
          message: `Caption for "${block.title}" appears clipped or exceeds 160 characters.`,
          severity: "warning",
        });
      }
    } else if (block.type === "diagram") {
      if (
        block.caption &&
        (block.caption.trim().endsWith("...") ||
          block.caption.trim().length > 160)
      ) {
        issues.push({
          code: "layout_clipped_caption",
          location: block.title ?? block.diagramType,
          message: `Diagram caption appears clipped or exceeds 160 characters.`,
          severity: "warning",
        });
      }
    } else if (block.type === "table" && block.columns.length > 8) {
      issues.push({
        code: "layout_dense_table",
        location: `${block.columns.length} columns`,
        message: `Table has ${block.columns.length} columns (> 8); review readability before export.`,
        severity: "warning",
      });
    } else if (block.type === "appendix") {
      inspectBlocksLayout(block.blocks, issues);
    }
  });
}

/** Structurally inspects a document, presentation, or workbook plan for layout and accessibility defects. */
export function inspectPlanLayoutIssuesV1(
  plan: DocumentPlanV1,
): readonly DeliverableQualityIssueV1[] {
  const issues: DeliverableQualityIssueV1[] = [];
  inspectBrandContrast(plan.brandProfile, issues);

  if (plan.kind === "document") {
    inspectBlocksLayout(plan.blocks, issues);
  } else if (plan.kind === "presentation") {
    plan.slides.forEach((slide, idx) => {
      if (slide.chart && !slide.chart.altText?.trim()) {
        issues.push({
          code: "layout_missing_chart_alt_text",
          location: `slide ${idx + 1}`,
          message: `Slide "${slide.title}" chart is missing alternative text.`,
          severity: "error",
        });
      }
      if ((slide.bullets?.length ?? 0) > 7) {
        issues.push({
          code: "layout_overcrowded_slide",
          location: `slide ${idx + 1}`,
          message: `Slide "${slide.title}" has ${slide.bullets!.length} bullets (> 7).`,
          severity: "error",
        });
      }
    });
    const pptxAudit = auditPresentationLayout({
      slides: plan.slides,
    });
    for (const msg of pptxAudit.issues) {
      issues.push({
        code: "layout_overcrowded_slide",
        message: msg,
        severity: "error",
      });
    }
  } else if (plan.kind === "spreadsheet") {
    for (const sheet of plan.sheets) {
      if (sheet.chart && !sheet.chart.altText?.trim()) {
        issues.push({
          code: "layout_missing_chart_alt_text",
          location: sheet.name,
          message: `Sheet "${sheet.name}" chart is missing alternative text.`,
          severity: "error",
        });
      }
      if (sheet.columns.length >= 7 && sheet.orientation !== "landscape") {
        issues.push({
          code: "layout_wide_sheet_portrait",
          location: sheet.name,
          message: `Sheet "${sheet.name}" has ${sheet.columns.length} columns on portrait layout.`,
          severity: "error",
        });
      }
      if (sheet.columnWidths?.some((w) => w < 8)) {
        issues.push({
          code: "layout_narrow_xlsx_column",
          location: sheet.name,
          message: `Sheet "${sheet.name}" has a column narrower than 8 characters.`,
          severity: "error",
        });
      }
    }
  }

  return issues;
}

function repairBrandProfile(
  brandProfile: DocumentBrandProfileV1 | undefined,
  repairedCodes: Set<string>,
): DocumentBrandProfileV1 | undefined {
  if (!brandProfile) return undefined;
  const bg = brandProfile.surfaceColor ?? "FFFFFF";
  let nextPrimary = brandProfile.primaryColor;
  let nextAccent = brandProfile.accentColor;

  if (
    nextPrimary &&
    (contrastRatioHexV1(nextPrimary, "FFFFFF") < 4.5 ||
      contrastRatioHexV1(nextPrimary, bg) < 4.5)
  ) {
    nextPrimary = ensureReadableContrastHexV1(nextPrimary, bg, 4.5);
    if (contrastRatioHexV1(nextPrimary, "FFFFFF") < 4.5) {
      nextPrimary = ensureReadableContrastHexV1(nextPrimary, "FFFFFF", 4.5);
    }
    repairedCodes.add("layout_low_contrast_brand");
  }
  if (
    nextAccent &&
    (contrastRatioHexV1(nextAccent, "FFFFFF") < 4.5 ||
      contrastRatioHexV1(nextAccent, bg) < 4.5)
  ) {
    nextAccent = ensureReadableContrastHexV1(nextAccent, bg, 4.5);
    if (contrastRatioHexV1(nextAccent, "FFFFFF") < 4.5) {
      nextAccent = ensureReadableContrastHexV1(nextAccent, "FFFFFF", 4.5);
    }
    repairedCodes.add("layout_low_contrast_brand");
  }

  return {
    ...brandProfile,
    ...(nextAccent ? { accentColor: nextAccent } : {}),
    ...(nextPrimary ? { primaryColor: nextPrimary } : {}),
  };
}

function repairBlocksOnce(
  blocks: readonly DocumentBlockV1[],
  repairedCodes: Set<string>,
): readonly DocumentBlockV1[] {
  const out: DocumentBlockV1[] = [];
  for (let idx = 0; idx < blocks.length; idx += 1) {
    const block = blocks[idx]!;
    if (block.type === "heading") {
      out.push(block);
      const next = blocks[idx + 1];
      if (next?.type === "section_break") {
        repairedCodes.add("layout_stranded_heading");
        idx += 1;
      }
      continue;
    }
    if (block.type === "figure") {
      let nextBlock = block;
      if (block.chart && !block.chart.altText?.trim()) {
        nextBlock = {
          ...nextBlock,
          chart: {
            ...block.chart,
            altText: buildDefaultChartAltText(block.chart),
          },
        };
        repairedCodes.add("layout_missing_chart_alt_text");
      }
      if (
        nextBlock.caption &&
        (nextBlock.caption.trim().endsWith("...") ||
          nextBlock.caption.trim().length > 160)
      ) {
        const cleaned = nextBlock.caption
          .trim()
          .replace(/\.{3,}$/u, "")
          .trim();
        nextBlock = {
          ...nextBlock,
          caption: (cleaned || nextBlock.title).slice(0, 160).trimEnd(),
        };
        repairedCodes.add("layout_clipped_caption");
      }
      out.push(nextBlock);
      continue;
    }
    if (block.type === "diagram") {
      if (
        block.caption &&
        (block.caption.trim().endsWith("...") ||
          block.caption.trim().length > 160)
      ) {
        const cleaned = block.caption
          .trim()
          .replace(/\.{3,}$/u, "")
          .trim();
        out.push({
          ...block,
          caption: (cleaned || block.title || block.diagramType)
            .slice(0, 160)
            .trimEnd(),
        });
        repairedCodes.add("layout_clipped_caption");
      } else {
        out.push(block);
      }
      continue;
    }
    if (block.type === "appendix") {
      out.push({
        ...block,
        blocks: repairBlocksOnce(block.blocks, repairedCodes),
      });
      continue;
    }
    out.push(block);
  }
  return out;
}

function repairSlidesOnce(
  slides: readonly SlidePlanV1[],
  repairedCodes: Set<string>,
): readonly SlidePlanV1[] {
  const expanded = expandOvercrowdedSlidesV1(slides);
  if (expanded.length !== slides.length) {
    repairedCodes.add("layout_overcrowded_slide");
  }
  return expanded.map((slide) => {
    if (slide.chart && !slide.chart.altText?.trim()) {
      repairedCodes.add("layout_missing_chart_alt_text");
      return {
        ...slide,
        chart: {
          ...slide.chart,
          altText: buildDefaultChartAltText(slide.chart),
        },
      };
    }
    return slide;
  });
}

function repairSheetsOnce(
  sheets: readonly SheetPlanV1[],
  repairedCodes: Set<string>,
): readonly SheetPlanV1[] {
  return sheets.map((sheet) => {
    let next = sheet;
    if (sheet.chart && !sheet.chart.altText?.trim()) {
      next = {
        ...next,
        chart: {
          ...sheet.chart,
          altText: buildDefaultChartAltText(sheet.chart),
        },
      };
      repairedCodes.add("layout_missing_chart_alt_text");
    }
    if (next.columns.length >= 7 && next.orientation !== "landscape") {
      next = { ...next, orientation: "landscape" };
      repairedCodes.add("layout_wide_sheet_portrait");
    }
    if (next.columnWidths?.some((w) => w < 8)) {
      next = {
        ...next,
        columnWidths: next.columnWidths.map((w) => (w < 8 ? 12 : w)),
      };
      repairedCodes.add("layout_narrow_xlsx_column");
    }
    return next;
  });
}

/**
 * Runs at most `maxPasses` (capped at 2) deterministic layout-only repair passes
 * and verifies that every numeric, table, metric, chart, and citation value
 * remains identical before returning the repaired plan.
 */
export function repairDocumentLayoutV1(
  plan: DocumentPlanV1,
  options?: { readonly maxPasses?: number },
): LayoutRepairResultV1 {
  const maxPasses = Math.min(2, Math.max(0, options?.maxPasses ?? 2));
  const beforeFingerprint = extractPlanValueFingerprintV1(plan);
  const repairedCodes = new Set<string>();
  let current: DocumentPlanV1 = plan;
  let passesRun = 0;

  for (let pass = 0; pass < maxPasses; pass += 1) {
    const issues = inspectPlanLayoutIssuesV1(current);
    if (issues.length === 0) break;
    const beforeCodesSize = repairedCodes.size;
    passesRun += 1;

    const brandProfile = repairBrandProfile(
      current.brandProfile,
      repairedCodes,
    );
    if (current.kind === "document") {
      current = {
        ...current,
        blocks: repairBlocksOnce(current.blocks, repairedCodes),
        ...(brandProfile ? { brandProfile } : {}),
      };
    } else if (current.kind === "presentation") {
      current = {
        ...current,
        ...(brandProfile ? { brandProfile } : {}),
        slides: repairSlidesOnce(current.slides, repairedCodes),
      };
    } else if (current.kind === "spreadsheet") {
      current = {
        ...current,
        ...(brandProfile ? { brandProfile } : {}),
        sheets: repairSheetsOnce(current.sheets, repairedCodes),
      };
    }

    if (repairedCodes.size === beforeCodesSize) {
      break;
    }
  }

  const afterFingerprint = extractPlanValueFingerprintV1(current);
  const valuesPreserved = afterFingerprint.sha256 === beforeFingerprint.sha256;
  const finalPlan = valuesPreserved ? current : plan;
  const unresolvedIssues = inspectPlanLayoutIssuesV1(finalPlan);

  return {
    evidence: {
      actualRender: "not_run",
      approximatePreview: "not_run",
      structural: "checked",
    },
    passesRun,
    plan: finalPlan,
    repairedIssueCodes: [...repairedCodes],
    unresolvedIssues,
    valuesPreserved,
  };
}
