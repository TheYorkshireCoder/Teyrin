import { createHash } from "node:crypto";

import type {
  ChartPlanV1,
  DocumentBlockV1,
  DocumentPlanV1,
  DocumentTemplateV1,
  PresentationThemeV1,
} from "./plan.js";

/*
 * Versioned Work Deliverable Bundle (Phase 3 / Page 13 & Page 16 of Design Review).
 * Holds the single structured source of truth for sources, datasets, figures,
 * selectors, derived metrics, decisions, and output revision tracking across
 * PDF, Word, Excel, PowerPoint, and XML exports.
 */

export const WORK_DELIVERABLE_BUNDLE_VERSION = 1 as const;

export interface DeliverableSourceV1 {
  readonly citation: string;
  readonly fileName?: string;
  readonly id: string;
  readonly range?: string;
  readonly retrievedAt?: string;
  readonly revision?: string;
  readonly sheet?: string;
  readonly title: string;
  readonly url?: string;
}

export interface DeliverableDatasetV1 {
  readonly columns: readonly string[];
  readonly id: string;
  readonly name: string;
  readonly rows: readonly (readonly (boolean | number | string | null)[])[];
  readonly sourceId?: string;
  readonly unit?: string;
}

export interface DeliverableSelectorV1 {
  readonly cellRef?: string;
  readonly id: string;
  readonly label: string;
  readonly max?: number;
  readonly min?: number;
  readonly sourceId?: string;
  readonly step?: number;
  readonly unit?: string;
  readonly value: number | string;
}

export interface DeliverableMetricV1 {
  readonly cellRef?: string;
  readonly delta?: string;
  readonly formatted: string;
  readonly id: string;
  readonly label: string;
  readonly sourceId?: string;
  readonly unit?: string;
  readonly value: number | string;
}

export interface DeliverableFigureV1 {
  readonly altText: string;
  readonly caption?: string;
  readonly chart?: ChartPlanV1;
  readonly id: string;
  readonly purpose: string;
  readonly sourceId?: string;
  readonly title: string;
}

export interface DeliverableActionItemV1 {
  readonly nextStep: string;
  readonly owner: string;
  readonly status?: string;
  readonly workstream?: string;
}

export interface DeliverableDecisionV1 {
  readonly headline: string;
  readonly rationale: string;
  readonly status?: "go" | "hold" | "info" | "review";
}

export interface DeliverableOutputRecordV1 {
  readonly artifactId?: string;
  readonly checks: readonly string[];
  readonly fileName: string;
  readonly format:
    "csv" | "docx" | "html" | "json" | "md" | "pdf" | "pptx" | "xlsx" | "xml";
  readonly generatedFromRevisionId: string;
  readonly outputId: string;
  readonly status: "current" | "stale";
  readonly verified: boolean;
}

export interface WorkDeliverableBundleV1 {
  readonly actions: readonly DeliverableActionItemV1[];
  readonly bundleId: string;
  readonly datasets: readonly DeliverableDatasetV1[];
  readonly decision: DeliverableDecisionV1;
  readonly figures: readonly DeliverableFigureV1[];
  readonly metrics: readonly DeliverableMetricV1[];
  readonly notes: readonly string[];
  readonly outputs: readonly DeliverableOutputRecordV1[];
  readonly revisionId: string;
  readonly revisionNumber: number;
  readonly schemaVersion: typeof WORK_DELIVERABLE_BUNDLE_VERSION;
  readonly selectors: readonly DeliverableSelectorV1[];
  readonly sources: readonly DeliverableSourceV1[];
  readonly subtitle?: string;
  readonly template: DocumentTemplateV1;
  readonly theme?: PresentationThemeV1;
  readonly title: string;
  readonly updatedAt: string;
}

export interface CreateDeliverableBundleInputV1 {
  readonly actions?: readonly DeliverableActionItemV1[];
  readonly bundleId?: string;
  readonly datasets?: readonly DeliverableDatasetV1[];
  readonly decision: DeliverableDecisionV1;
  readonly figures?: readonly DeliverableFigureV1[];
  readonly metrics?: readonly DeliverableMetricV1[];
  readonly notes?: readonly string[];
  readonly selectors?: readonly DeliverableSelectorV1[];
  readonly sources?: readonly DeliverableSourceV1[];
  readonly subtitle?: string;
  readonly template?: DocumentTemplateV1;
  readonly theme?: PresentationThemeV1;
  readonly title: string;
  readonly updatedAt?: string;
}

export interface UpdateDeliverableBundlePatchV1 {
  readonly decision?: Partial<DeliverableDecisionV1>;
  readonly metrics?: readonly DeliverableMetricV1[];
  readonly notes?: readonly string[];
  readonly recompute?: (
    bundle: WorkDeliverableBundleV1,
  ) => Partial<
    Pick<
      WorkDeliverableBundleV1,
      "actions" | "datasets" | "decision" | "figures" | "metrics" | "notes"
    >
  >;
  readonly selectorEdits?: Readonly<Record<string, number | string>>;
  readonly subtitle?: string;
  readonly title?: string;
  readonly updatedAt?: string;
}

export interface DeliverableFieldCheckResultV1 {
  readonly expected: string;
  readonly fieldId: string;
  readonly format: string;
  readonly kind:
    | "chart_series"
    | "decision"
    | "format"
    | "metric"
    | "revision"
    | "section"
    | "source"
    | "total";
  readonly observed?: string;
  readonly passed: boolean;
  readonly reason?: string;
}

export interface DeliverableConsistencyReportV1 {
  readonly checkedFormats: readonly string[];
  readonly consistent: boolean;
  readonly fieldChecks: readonly DeliverableFieldCheckResultV1[];
  readonly mismatches: readonly string[];
  readonly missingFormats: readonly string[];
  readonly pdfChecked: boolean;
  readonly status: "failed" | "unchecked" | "verified";
  readonly xmlChecked: boolean;
}

export interface VerifyDeliverableConsistencyInputsV1 {
  readonly docxText?: string;
  readonly expectedFormats?: readonly string[];
  readonly expectedSections?: readonly string[];
  readonly htmlText?: string;
  readonly observedChartSeries?: readonly {
    readonly chartTitle?: string;
    readonly name: string;
    readonly values: readonly number[];
  }[];
  readonly pdfText?: string;
  readonly pptxText?: string;
  readonly xlsxValues?: readonly {
    readonly cellRef?: string;
    readonly label?: string;
    readonly sheet?: string;
    readonly unit?: string;
    readonly value: number | string;
  }[];
  readonly xmlText?: string;
}

export function computeBundleRevisionId(
  content: Omit<
    WorkDeliverableBundleV1,
    "outputs" | "revisionId" | "updatedAt"
  >,
): string {
  const hash = createHash("sha256")
    .update(JSON.stringify(content))
    .digest("hex")
    .slice(0, 12);
  return `rev_${hash}`;
}

export function createDeliverableBundle(
  input: CreateDeliverableBundleInputV1,
): WorkDeliverableBundleV1 {
  const core = {
    actions: input.actions ?? [],
    bundleId:
      input.bundleId ??
      `bundle_${createHash("sha256").update(input.title).digest("hex").slice(0, 10)}`,
    datasets: input.datasets ?? [],
    decision: input.decision,
    figures: input.figures ?? [],
    metrics: input.metrics ?? [],
    notes: input.notes ?? [],
    revisionNumber: 1,
    schemaVersion: WORK_DELIVERABLE_BUNDLE_VERSION,
    selectors: input.selectors ?? [],
    sources: input.sources ?? [],
    ...(input.subtitle ? { subtitle: input.subtitle } : {}),
    template: input.template ?? "decision_brief",
    ...(input.theme ? { theme: input.theme } : {}),
    title: input.title,
  };
  const revisionId = computeBundleRevisionId(core);
  return {
    ...core,
    outputs: [],
    revisionId,
    updatedAt: input.updatedAt ?? new Date().toISOString(),
  };
}

/**
 * Updates selectors/data inside the bundle, recomputes derived views when
 * provided, mints a new revisionId, and marks older exported outputs as stale
 * without deleting or modifying their immutable records.
 */
export function updateDeliverableBundle(
  bundle: WorkDeliverableBundleV1,
  patch: UpdateDeliverableBundlePatchV1,
): WorkDeliverableBundleV1 {
  const nextSelectors = patch.selectorEdits
    ? bundle.selectors.map((sel) =>
        Object.hasOwn(patch.selectorEdits!, sel.id)
          ? { ...sel, value: patch.selectorEdits![sel.id]! }
          : sel,
      )
    : bundle.selectors;

  const baseDraft: WorkDeliverableBundleV1 = {
    ...bundle,
    decision: patch.decision
      ? { ...bundle.decision, ...patch.decision }
      : bundle.decision,
    metrics: patch.metrics ?? bundle.metrics,
    notes: patch.notes ?? bundle.notes,
    revisionNumber: bundle.revisionNumber + 1,
    selectors: nextSelectors,
    ...(patch.subtitle !== undefined ? { subtitle: patch.subtitle } : {}),
    title: patch.title ?? bundle.title,
  };

  const recomputed = patch.recompute ? patch.recompute(baseDraft) : {};
  const nextCore = {
    actions: recomputed.actions ?? baseDraft.actions,
    bundleId: baseDraft.bundleId,
    datasets: recomputed.datasets ?? baseDraft.datasets,
    decision: recomputed.decision ?? baseDraft.decision,
    figures: recomputed.figures ?? baseDraft.figures,
    metrics: recomputed.metrics ?? baseDraft.metrics,
    notes: recomputed.notes ?? baseDraft.notes,
    revisionNumber: baseDraft.revisionNumber,
    schemaVersion: WORK_DELIVERABLE_BUNDLE_VERSION,
    selectors: baseDraft.selectors,
    sources: baseDraft.sources,
    ...(baseDraft.subtitle ? { subtitle: baseDraft.subtitle } : {}),
    template: baseDraft.template,
    ...(baseDraft.theme ? { theme: baseDraft.theme } : {}),
    title: baseDraft.title,
  };
  const revisionId = computeBundleRevisionId(nextCore);
  const outputs = bundle.outputs.map((out) => ({
    ...out,
    status:
      out.generatedFromRevisionId === revisionId
        ? ("current" as const)
        : ("stale" as const),
  }));

  return {
    ...nextCore,
    outputs,
    revisionId,
    updatedAt: patch.updatedAt ?? new Date().toISOString(),
  };
}

export function registerBundleOutput(
  bundle: WorkDeliverableBundleV1,
  output: Omit<DeliverableOutputRecordV1, "generatedFromRevisionId" | "status">,
): WorkDeliverableBundleV1 {
  const nextRecord: DeliverableOutputRecordV1 = {
    ...output,
    generatedFromRevisionId: bundle.revisionId,
    status: "current",
  };
  return {
    ...bundle,
    outputs: [...bundle.outputs, nextRecord],
  };
}

export function deriveDocumentPlanFromBundle(
  bundle: WorkDeliverableBundleV1,
): Extract<DocumentPlanV1, { readonly kind: "document" }> {
  const blocks: DocumentBlockV1[] = [];

  blocks.push({
    level: 1,
    text: bundle.decision.headline,
    type: "heading",
  });
  if (bundle.decision.rationale.trim()) {
    blocks.push({
      text: bundle.decision.rationale.trim(),
      type: "quote",
    });
  }

  if (bundle.metrics.length > 0) {
    blocks.push({
      items: bundle.metrics.slice(0, 12).map((m) => ({
        ...(m.delta ? { delta: m.delta } : {}),
        label: m.label,
        ...(m.sourceId
          ? {
              sourceRef: m.cellRef
                ? `${m.sourceId} (${m.cellRef})`
                : m.sourceId,
            }
          : {}),
        ...(m.unit ? { unit: m.unit } : {}),
        value: m.formatted,
      })),
      type: "metrics",
    });
  }

  for (const figure of bundle.figures) {
    const source = figure.sourceId
      ? bundle.sources.find((s) => s.id === figure.sourceId)
      : undefined;
    blocks.push({
      altText: figure.altText,
      ...(figure.caption ? { caption: figure.caption } : {}),
      ...(figure.chart ? { chart: figure.chart } : {}),
      ...(source ? { sourceRef: source.citation } : {}),
      summaryText: figure.purpose,
      title: figure.title,
      type: "figure",
    });
  }

  for (const dataset of bundle.datasets) {
    if (dataset.columns.length === 0 || dataset.rows.length === 0) continue;
    blocks.push({
      level: 2,
      text: dataset.name,
      type: "heading",
    });
    blocks.push({
      columns: [...dataset.columns],
      rows: dataset.rows.map((row) =>
        row.map((cell) =>
          cell === null || cell === undefined ? "" : String(cell),
        ),
      ),
      type: "table",
    });
  }

  if (bundle.actions.length > 0) {
    blocks.push({
      level: 2,
      text: "Before release",
      type: "heading",
    });
    blocks.push({
      columns: ["Workstream", "Owner", "Next step"],
      rows: bundle.actions.map((a) => [
        a.workstream ?? "Action",
        a.owner,
        a.nextStep,
      ]),
      type: "table",
    });
  }

  if (bundle.notes.length > 0) {
    blocks.push({
      items: [...bundle.notes],
      type: "bullets",
    });
  }

  if (bundle.sources.length > 0) {
    blocks.push({
      items: bundle.sources.map((s) => ({
        label: s.title,
        reference: s.citation,
        ...(s.revision ? { revision: s.revision } : {}),
        ...(s.url ? { url: s.url } : {}),
      })),
      title: "Verified Sources",
      type: "sources",
    });
  }

  return {
    blocks,
    kind: "document",
    revisionId: bundle.revisionId,
    ...(bundle.subtitle ? { subtitle: bundle.subtitle } : {}),
    template: bundle.template,
    title: bundle.title,
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

function sanitizeXmlTagName(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/gu, "");
  if (!cleaned || !/^[A-Za-z_]/u.test(cleaned)) return "deliverable";
  return cleaned;
}

export function deriveXmlFromBundle(
  bundle: WorkDeliverableBundleV1,
  options?: { readonly rootTag?: string },
): string {
  const rootTag = sanitizeXmlTagName(options?.rootTag ?? "deliverable");
  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<${rootTag} schemaVersion="${bundle.schemaVersion}" revision="${escapeXml(bundle.revisionId)}" revisionNumber="${bundle.revisionNumber}">`,
    `  <title>${escapeXml(bundle.title)}</title>`,
    ...(bundle.subtitle
      ? [`  <subtitle>${escapeXml(bundle.subtitle)}</subtitle>`]
      : []),
    `  <decision${bundle.decision.status ? ` status="${escapeXml(bundle.decision.status)}"` : ""}>`,
    `    <headline>${escapeXml(bundle.decision.headline)}</headline>`,
    `    <rationale>${escapeXml(bundle.decision.rationale)}</rationale>`,
    `  </decision>`,
  ];

  if (bundle.metrics.length > 0) {
    lines.push("  <metrics>");
    for (const metric of bundle.metrics) {
      const attrs = [
        `id="${escapeXml(metric.id)}"`,
        `label="${escapeXml(metric.label)}"`,
        ...(metric.unit ? [`unit="${escapeXml(metric.unit)}"`] : []),
        ...(metric.cellRef ? [`cellRef="${escapeXml(metric.cellRef)}"`] : []),
      ].join(" ");
      lines.push(`    <metric ${attrs}>`);
      lines.push(`      <value>${escapeXml(String(metric.value))}</value>`);
      lines.push(`      <formatted>${escapeXml(metric.formatted)}</formatted>`);
      lines.push("    </metric>");
    }
    lines.push("  </metrics>");
  }

  if (bundle.datasets.length > 0) {
    lines.push("  <datasets>");
    for (const dataset of bundle.datasets) {
      lines.push(
        `    <dataset id="${escapeXml(dataset.id)}" name="${escapeXml(dataset.name)}"${dataset.unit ? ` unit="${escapeXml(dataset.unit)}"` : ""}>`,
      );
      for (const row of dataset.rows) {
        lines.push("      <row>");
        dataset.columns.forEach((col, idx) => {
          const val = row[idx];
          lines.push(
            `        <cell column="${escapeXml(col)}">${escapeXml(val === null || val === undefined ? "" : String(val))}</cell>`,
          );
        });
        lines.push("      </row>");
      }
      lines.push("    </dataset>");
    }
    lines.push("  </datasets>");
  }

  if (bundle.actions.length > 0) {
    lines.push("  <actions>");
    for (const action of bundle.actions) {
      lines.push(
        `    <action owner="${escapeXml(action.owner)}"${action.workstream ? ` workstream="${escapeXml(action.workstream)}"` : ""}>${escapeXml(action.nextStep)}</action>`,
      );
    }
    lines.push("  </actions>");
  }

  if (bundle.figures.length > 0) {
    lines.push("  <figures>");
    for (const figure of bundle.figures) {
      lines.push(
        `    <figure id="${escapeXml(figure.id)}" title="${escapeXml(figure.title)}"${figure.chart ? ` chartType="${escapeXml(figure.chart.type)}"` : ""}>`,
      );
      if (figure.chart) {
        lines.push(
          `      <categories>${figure.chart.categories.map((c) => escapeXml(c)).join(" | ")}</categories>`,
        );
        for (const s of figure.chart.series) {
          lines.push(`      <series name="${escapeXml(s.name)}">`);
          for (const val of s.values) {
            lines.push(`        <value>${escapeXml(String(val))}</value>`);
          }
          lines.push("      </series>");
        }
      }
      lines.push("    </figure>");
    }
    lines.push("  </figures>");
  }

  if (bundle.sources.length > 0) {
    lines.push("  <sources>");
    for (const source of bundle.sources) {
      lines.push(
        `    <source id="${escapeXml(source.id)}"${source.fileName ? ` file="${escapeXml(source.fileName)}"` : ""}${source.sheet ? ` sheet="${escapeXml(source.sheet)}"` : ""}${source.range ? ` range="${escapeXml(source.range)}"` : ""}${source.revision ? ` revision="${escapeXml(source.revision)}"` : ""}>`,
      );
      lines.push(`      <title>${escapeXml(source.title)}</title>`);
      lines.push(`      <citation>${escapeXml(source.citation)}</citation>`);
      lines.push("    </source>");
    }
    lines.push("  </sources>");
  }

  lines.push(`</${rootTag}>`);
  return lines.join("\n");
}

function unescapeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/gu, (_m, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/gu, (_m, dec: string) =>
      String.fromCodePoint(Number.parseInt(dec, 10)),
    )
    .replace(/&apos;/gu, "'")
    .replace(/&quot;/gu, '"')
    .replace(/&gt;/gu, ">")
    .replace(/&lt;/gu, "<")
    .replace(/&amp;/gu, "&");
}

function normalizeUnitAlias(rawUnit: string | undefined): string | undefined {
  if (!rawUnit) return undefined;
  const trimmed = rawUnit.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed === "%" || trimmed === "pct" || trimmed === "percent") return "%";
  if (
    trimmed === "h" ||
    trimmed === "hr" ||
    trimmed === "hrs" ||
    trimmed === "hour" ||
    trimmed === "hours"
  ) {
    return "h";
  }
  if (trimmed === "d" || trimmed === "day" || trimmed === "days") return "d";
  if (
    trimmed === "wk" ||
    trimmed === "wks" ||
    trimmed === "week" ||
    trimmed === "weeks"
  ) {
    return "wk";
  }
  return trimmed;
}

function normalizeCurrencyAlias(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const upper = raw.trim().toUpperCase();
  if (upper === "£" || upper === "GBP") return "GBP";
  if (upper === "$" || upper === "USD") return "USD";
  if (upper === "€" || upper === "EUR") return "EUR";
  if (upper === "¥" || upper === "JPY") return "JPY";
  return upper;
}

interface ParsedNumericToken {
  readonly currency?: string;
  readonly decimalPlaces: number;
  readonly raw: string;
  readonly unit?: string;
  readonly value: number;
}

function parseSingleStructuredNumber(
  rawText: string,
): ParsedNumericToken | undefined {
  const trimmed = rawText.trim();
  const parenMatch = /^\((.+)\)$/u.exec(trimmed);
  const inner = parenMatch ? parenMatch[1]!.trim() : trimmed;
  const re =
    /^(?<sign>[-−+])?\s*(?<cur1>£|\$|€|¥|GBP|USD|EUR|JPY)?\s*(?<num>\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*(?<unit>%|pct|percent|hours?|hrs?|hr|h|days?|d|weeks?|wks?|wk|km|kg|ms|m|s|GBP|USD|EUR|JPY)?$/iu;
  const m = re.exec(inner);
  if (!m?.groups?.["num"]) return undefined;
  const numStr = m.groups["num"].replaceAll(",", "");
  const absVal = Number.parseFloat(numStr);
  if (!Number.isFinite(absVal)) return undefined;
  const isNeg =
    Boolean(parenMatch) || m.groups["sign"] === "-" || m.groups["sign"] === "−";
  const value = isNeg ? -absVal : absVal;
  const dotIdx = numStr.indexOf(".");
  const decimalPlaces = dotIdx >= 0 ? numStr.length - dotIdx - 1 : 0;

  let currency = normalizeCurrencyAlias(m.groups["cur1"]);
  let unit = normalizeUnitAlias(m.groups["unit"]);
  if (
    !currency &&
    unit &&
    (unit === "gbp" || unit === "usd" || unit === "eur" || unit === "jpy")
  ) {
    currency = unit.toUpperCase();
    unit = undefined;
  }
  return {
    ...(currency ? { currency } : {}),
    decimalPlaces,
    raw: trimmed,
    ...(unit ? { unit } : {}),
    value,
  };
}

function extractNumericTokensFromText(text: string): ParsedNumericToken[] {
  const tokens: ParsedNumericToken[] = [];
  const re =
    /(?<![\d.,\p{L}])(?<parenOpen>\()?(?<sign>[-−+])?\s*(?<cur>£|\$|€|¥|GBP\s+|USD\s+|EUR\s+|JPY\s+)?(?<num>\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?<parenClose>\))?(?:\s*(?<unit>%|pct\b|percent\b|hours?\b|hrs?\b|hr\b|h\b|days?\b|d\b|weeks?\b|wks?\b|wk\b|km\b|kg\b|ms\b|m\b|s\b|GBP\b|USD\b|EUR\b|JPY\b))?(?![\d.])/giu;
  for (const m of text.matchAll(re)) {
    const groups = m.groups;
    if (!groups?.["num"]) continue;
    const numStr = groups["num"].replaceAll(",", "");
    const absVal = Number.parseFloat(numStr);
    if (!Number.isFinite(absVal)) continue;
    const isParenNeg = Boolean(groups["parenOpen"] && groups["parenClose"]);
    const isNeg =
      isParenNeg || groups["sign"] === "-" || groups["sign"] === "−";
    const value = isNeg ? -absVal : absVal;
    const dotIdx = numStr.indexOf(".");
    const decimalPlaces = dotIdx >= 0 ? numStr.length - dotIdx - 1 : 0;
    let currency = normalizeCurrencyAlias(groups["cur"]);
    let unit = normalizeUnitAlias(groups["unit"]);
    if (
      !currency &&
      unit &&
      (unit === "gbp" || unit === "usd" || unit === "eur" || unit === "jpy")
    ) {
      currency = unit.toUpperCase();
      unit = undefined;
    }
    tokens.push({
      ...(currency ? { currency } : {}),
      decimalPlaces,
      raw: m[0].trim(),
      ...(unit ? { unit } : {}),
      value,
    });
  }
  return tokens;
}

const MONTH_MAP: Readonly<Record<string, number>> = {
  apr: 4,
  april: 4,
  aug: 8,
  august: 8,
  dec: 12,
  december: 12,
  feb: 2,
  february: 2,
  jan: 1,
  january: 1,
  jul: 7,
  july: 7,
  jun: 6,
  june: 6,
  mar: 3,
  march: 3,
  may: 5,
  nov: 11,
  november: 11,
  oct: 10,
  october: 10,
  sep: 9,
  sept: 9,
  september: 9,
};

function parseIsoOrWrittenDate(
  raw: string,
):
  | { readonly day: number; readonly month: number; readonly year: number }
  | undefined {
  const trimmed = raw.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(trimmed);
  if (iso) {
    return {
      day: Number.parseInt(iso[3]!, 10),
      month: Number.parseInt(iso[2]!, 10),
      year: Number.parseInt(iso[1]!, 10),
    };
  }
  const uk = /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/u.exec(trimmed);
  if (uk) {
    const month = MONTH_MAP[uk[2]!.toLowerCase()];
    if (month) {
      return {
        day: Number.parseInt(uk[1]!, 10),
        month,
        year: Number.parseInt(uk[3]!, 10),
      };
    }
  }
  const us = /^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/u.exec(trimmed);
  if (us) {
    const month = MONTH_MAP[us[1]!.toLowerCase()];
    if (month) {
      return {
        day: Number.parseInt(us[2]!, 10),
        month,
        year: Number.parseInt(us[3]!, 10),
      };
    }
  }
  return undefined;
}

function extractDatesFromText(text: string): readonly {
  readonly day: number;
  readonly month: number;
  readonly year: number;
}[] {
  const dates: {
    readonly day: number;
    readonly month: number;
    readonly year: number;
  }[] = [];
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/gu)) {
    dates.push({
      day: Number.parseInt(m[3]!, 10),
      month: Number.parseInt(m[2]!, 10),
      year: Number.parseInt(m[1]!, 10),
    });
  }
  for (const m of text.matchAll(
    /\b(\d{1,2})\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{4})\b/giu,
  )) {
    const month = MONTH_MAP[m[2]!.toLowerCase()];
    if (month) {
      dates.push({
        day: Number.parseInt(m[1]!, 10),
        month,
        year: Number.parseInt(m[3]!, 10),
      });
    }
  }
  for (const m of text.matchAll(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2}),?\s+(\d{4})\b/giu,
  )) {
    const month = MONTH_MAP[m[1]!.toLowerCase()];
    if (month) {
      dates.push({
        day: Number.parseInt(m[2]!, 10),
        month,
        year: Number.parseInt(m[3]!, 10),
      });
    }
  }
  return dates;
}

function numericTokensMatch(
  expected: ParsedNumericToken,
  observed: ParsedNumericToken,
): boolean {
  if (Math.abs(expected.value - observed.value) > 1e-9) return false;
  if (
    expected.decimalPlaces > 0 &&
    observed.decimalPlaces !== expected.decimalPlaces
  ) {
    return false;
  }
  if (expected.currency && observed.currency !== expected.currency) {
    return false;
  }
  if (!expected.currency && observed.currency) {
    return false;
  }
  if (expected.unit && observed.unit !== expected.unit) {
    return false;
  }
  if (!expected.unit && observed.unit === "%") {
    return false;
  }
  return true;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function checkCompoundOrTextMetric(
  text: string,
  metric: DeliverableMetricV1,
): {
  readonly matched: boolean;
  readonly observed?: string;
  readonly reason?: string;
} {
  const norm = text.replace(/\s+/gu, " ").trim();
  const expectedUnit = normalizeUnitAlias(metric.unit);
  const expectedDate = parseIsoOrWrittenDate(metric.formatted);
  if (expectedDate) {
    const dates = extractDatesFromText(norm);
    const foundDate = dates.some(
      (d) =>
        d.year === expectedDate.year &&
        d.month === expectedDate.month &&
        d.day === expectedDate.day,
    );
    return foundDate
      ? { matched: true }
      : {
          matched: false,
          reason: `Date "${metric.formatted}" not found with exact day/month/year.`,
        };
  }

  // Compound ratio metric like "72 / 80 h" or "80 / 80 h"
  const ratioMatch =
    /^\s*(?<num>[-−+]?\d+(?:,\d{3})*(?:\.\d+)?)\s*\/\s*(?<den>[-−+]?\d+(?:,\d{3})*(?:\.\d+)?)\s*(?<unit>[^\d\s]+)?\s*$/u.exec(
      metric.formatted,
    );
  if (ratioMatch?.groups) {
    const expNum = Number.parseFloat(
      ratioMatch.groups["num"]!.replaceAll(",", ""),
    );
    const expDen = Number.parseFloat(
      ratioMatch.groups["den"]!.replaceAll(",", ""),
    );
    const expUnit =
      normalizeUnitAlias(ratioMatch.groups["unit"]) ?? expectedUnit;
    const ratioRe =
      /(?<![\d.,])([-−+]?\d+(?:,\d{3})*(?:\.\d+)?)\s*\/\s*([-−+]?\d+(?:,\d{3})*(?:\.\d+)?)(?:\s*(%|hours?|hrs?|hr|h|days?|d|weeks?|wks?|wk))?(?![\d.])/giu;
    for (const m of norm.matchAll(ratioRe)) {
      const obsNum = Number.parseFloat(m[1]!.replaceAll(",", ""));
      const obsDen = Number.parseFloat(m[2]!.replaceAll(",", ""));
      const obsUnit = normalizeUnitAlias(m[3]);
      if (
        Math.abs(obsNum - expNum) <= 1e-9 &&
        Math.abs(obsDen - expDen) <= 1e-9 &&
        (!expUnit || obsUnit === expUnit)
      ) {
        return { matched: true };
      }
    }
    return {
      matched: false,
      reason: `Ratio metric "${metric.formatted}" not found with exact numbers and unit.`,
    };
  }

  const parsedFormatted = parseSingleStructuredNumber(metric.formatted);
  const expectedNum =
    parsedFormatted ??
    (typeof metric.value === "number"
      ? {
          decimalPlaces: String(metric.value).includes(".")
            ? String(metric.value).split(".")[1]!.length
            : 0,
          raw: String(metric.value),
          ...(expectedUnit ? { unit: expectedUnit } : {}),
          value: metric.value,
        }
      : parseSingleStructuredNumber(String(metric.value)));

  if (expectedNum) {
    const effectiveExpected: ParsedNumericToken =
      !expectedNum.unit && expectedUnit
        ? { ...expectedNum, unit: expectedUnit }
        : expectedNum;
    const tokens = extractNumericTokensFromText(norm);
    const hasExactToken = tokens.some((tok) =>
      numericTokensMatch(effectiveExpected, tok),
    );
    if (!hasExactToken) {
      return {
        matched: false,
        reason: `Expected exact structured value "${metric.formatted}" (${metric.label}) was not found.`,
      };
    }
    // Contradiction check: if label appears immediately followed by a different numeric token on the same line/clause, fail.
    if (metric.label.trim().length > 0) {
      const linePreserving = text.replace(/[ \t]+/gu, " ");
      const labelRe = new RegExp(
        `${escapeRegExp(metric.label.trim())}[ \\t]*[:=]?[ \\t]*((?:[^.\\n;|]|\\.(?=\\d)){1,40})`,
        "giu",
      );
      for (const m of linePreserving.matchAll(labelRe)) {
        const snippet = m[1]!;
        if (/^\s*\d+\s*\//u.test(snippet)) continue;
        const adjacentTokens = extractNumericTokensFromText(snippet);
        if (
          adjacentTokens.length > 0 &&
          !numericTokensMatch(effectiveExpected, adjacentTokens[0]!)
        ) {
          return {
            matched: false,
            observed: adjacentTokens[0]!.raw,
            reason: `Label "${metric.label}" has conflicting value "${adjacentTokens[0]!.raw}" instead of "${metric.formatted}".`,
          };
        }
      }
    }
    return { matched: true };
  }

  // Fallback exact boundary-aware string match for non-numeric formatted strings
  const escaped = escapeRegExp(metric.formatted.replace(/\s+/gu, " ").trim());
  const exactRe = new RegExp(`(?<![\\p{L}\\d])${escaped}(?![\\p{L}\\d])`, "u");
  return exactRe.test(norm)
    ? { matched: true }
    : {
        matched: false,
        reason: `Metric "${metric.label}" (${metric.formatted}) not found.`,
      };
}

interface ParsedXmlDeliverableSummary {
  readonly decisionHeadline?: string;
  readonly figures: readonly {
    readonly name: string;
    readonly values: readonly number[];
  }[];
  readonly metricsById: ReadonlyMap<
    string,
    {
      readonly formatted?: string;
      readonly label?: string;
      readonly unit?: string;
      readonly value?: string;
    }
  >;
  readonly revision?: string;
  readonly sourceIds: ReadonlySet<string>;
  readonly sourcesTextById: ReadonlyMap<string, string>;
}

function parseXmlDeliverableSummary(
  xmlText: string,
): ParsedXmlDeliverableSummary {
  const revMatch = /<deliverable\b[^>]*\brevision="([^"]*)"/u.exec(xmlText);
  const headlineMatch =
    /<decision\b[^>]*>[\s\S]*?<headline>([\s\S]*?)<\/headline>/u.exec(xmlText);
  const metricsById = new Map<
    string,
    {
      readonly formatted?: string;
      readonly label?: string;
      readonly unit?: string;
      readonly value?: string;
    }
  >();
  const metricRe = /<metric\b([^>]*)>([\s\S]*?)<\/metric>/gu;
  for (const m of xmlText.matchAll(metricRe)) {
    const attrs = m[1]!;
    const body = m[2]!;
    const idMatch = /\bid="([^"]*)"/u.exec(attrs);
    if (!idMatch) continue;
    const id = unescapeXml(idMatch[1]!);
    const labelMatch = /\blabel="([^"]*)"/u.exec(attrs);
    const unitMatch = /\bunit="([^"]*)"/u.exec(attrs);
    const valMatch = /<value>([\s\S]*?)<\/value>/u.exec(body);
    const fmtMatch = /<formatted>([\s\S]*?)<\/formatted>/u.exec(body);
    metricsById.set(id, {
      ...(fmtMatch ? { formatted: unescapeXml(fmtMatch[1]!.trim()) } : {}),
      ...(labelMatch ? { label: unescapeXml(labelMatch[1]!) } : {}),
      ...(unitMatch ? { unit: unescapeXml(unitMatch[1]!) } : {}),
      ...(valMatch ? { value: unescapeXml(valMatch[1]!.trim()) } : {}),
    });
  }

  const sourceIds = new Set<string>();
  const sourcesTextById = new Map<string, string>();
  const sourceRe = /<source\b([^>]*)>([\s\S]*?)<\/source>/gu;
  for (const m of xmlText.matchAll(sourceRe)) {
    const attrs = m[1]!;
    const body = m[2]!;
    const idMatch = /\bid="([^"]*)"/u.exec(attrs);
    if (!idMatch) continue;
    const id = unescapeXml(idMatch[1]!);
    sourceIds.add(id);
    const citMatch = /<citation>([\s\S]*?)<\/citation>/u.exec(body);
    if (citMatch) sourcesTextById.set(id, unescapeXml(citMatch[1]!.trim()));
  }

  const figures: {
    readonly name: string;
    readonly values: readonly number[];
  }[] = [];
  const seriesRe = /<series\b[^>]*\bname="([^"]*)"[^>]*>([\s\S]*?)<\/series>/gu;
  for (const m of xmlText.matchAll(seriesRe)) {
    const name = unescapeXml(m[1]!);
    const vals: number[] = [];
    for (const vm of m[2]!.matchAll(/<value>([\s\S]*?)<\/value>/gu)) {
      const n = Number.parseFloat(unescapeXml(vm[1]!.trim()));
      if (Number.isFinite(n)) vals.push(n);
    }
    figures.push({ name, values: vals });
  }

  return {
    ...(headlineMatch
      ? { decisionHeadline: unescapeXml(headlineMatch[1]!.trim()) }
      : {}),
    figures,
    metricsById,
    ...(revMatch ? { revision: unescapeXml(revMatch[1]!) } : {}),
    sourceIds,
    sourcesTextById,
  };
}

/**
 * Verifies that reopened deliverables (PDF, XML, DOCX, HTML, PPTX, XLSX) agree
 * structurally with the shared deliverable bundle's revision, headline, metrics,
 * units, currencies, signs, dates, calculated totals, chart series, sections,
 * and source citations. Never returns verified when no outputs were inspected.
 */
export function verifyDeliverableConsistency(
  bundle: WorkDeliverableBundleV1,
  inputs: VerifyDeliverableConsistencyInputsV1,
): DeliverableConsistencyReportV1 {
  const mismatches: string[] = [];
  const fieldChecks: DeliverableFieldCheckResultV1[] = [];
  const checkedFormats: string[] = [];
  const normalize = (text: string) => text.replace(/\s+/gu, " ").trim();

  const recordCheck = (check: DeliverableFieldCheckResultV1): void => {
    fieldChecks.push(check);
    if (!check.passed && check.reason) {
      mismatches.push(check.reason);
    }
  };

  const checkTextDeliverable = (format: string, rawText: string): void => {
    checkedFormats.push(format);
    const norm = normalize(rawText);
    const upperFmt = format.toUpperCase();
    if (norm.length === 0) {
      recordCheck({
        expected: "non-empty content",
        fieldId: `${format}.content`,
        format,
        kind: "format",
        passed: false,
        reason: `${upperFmt} output is empty.`,
      });
      return;
    }
    if (bundle.decision.headline.trim()) {
      const expectedHeadline = normalize(bundle.decision.headline);
      const passed = norm.includes(expectedHeadline);
      recordCheck({
        expected: bundle.decision.headline,
        fieldId: "decision.headline",
        format,
        kind: "decision",
        passed,
        ...(!passed
          ? {
              reason: `${upperFmt} output does not contain decision headline "${bundle.decision.headline}".`,
            }
          : {}),
      });
    }
    for (const metric of bundle.metrics) {
      const res = checkCompoundOrTextMetric(rawText, metric);
      recordCheck({
        expected: metric.formatted,
        fieldId: metric.id,
        format,
        kind: "metric",
        ...(res.observed ? { observed: res.observed } : {}),
        passed: res.matched,
        ...(!res.matched
          ? {
              reason:
                res.reason ??
                `${upperFmt} output is missing exact metric "${metric.label}" (${metric.formatted}).`,
            }
          : {}),
      });
    }
    for (const source of bundle.sources) {
      const citation = normalize(source.citation);
      if (citation) {
        const passed = norm.includes(citation);
        recordCheck({
          expected: source.citation,
          fieldId: source.id,
          format,
          kind: "source",
          passed,
          ...(!passed
            ? {
                reason: `${upperFmt} output is missing source citation "${source.citation}".`,
              }
            : {}),
        });
      }
    }
    for (const section of inputs.expectedSections ?? []) {
      const secNorm = normalize(section);
      if (!secNorm) continue;
      const passed = norm.toLowerCase().includes(secNorm.toLowerCase());
      recordCheck({
        expected: section,
        fieldId: `section:${section}`,
        format,
        kind: "section",
        passed,
        ...(!passed
          ? {
              reason: `${upperFmt} output is missing required section "${section}".`,
            }
          : {}),
      });
    }
  };

  let pdfChecked = false;
  if (inputs.pdfText !== undefined) {
    pdfChecked = true;
    checkTextDeliverable("pdf", inputs.pdfText);
  }
  if (inputs.docxText !== undefined) {
    checkTextDeliverable("docx", inputs.docxText);
  }
  if (inputs.htmlText !== undefined) {
    checkTextDeliverable("html", inputs.htmlText);
  }
  if (inputs.pptxText !== undefined) {
    checkTextDeliverable("pptx", inputs.pptxText);
  }

  let xmlChecked = false;
  if (inputs.xmlText !== undefined) {
    xmlChecked = true;
    checkedFormats.push("xml");
    const parsedXml = parseXmlDeliverableSummary(inputs.xmlText);

    const revOk = parsedXml.revision === bundle.revisionId;
    recordCheck({
      expected: bundle.revisionId,
      fieldId: "revision",
      format: "xml",
      kind: "revision",
      ...(parsedXml.revision !== undefined
        ? { observed: parsedXml.revision }
        : {}),
      passed: revOk,
      ...(!revOk
        ? {
            reason: `XML output revision "${parsedXml.revision ?? "(missing)"}" does not match bundle revision "${bundle.revisionId}".`,
          }
        : {}),
    });

    if (bundle.decision.headline.trim()) {
      const headlineOk =
        normalize(parsedXml.decisionHeadline ?? "") ===
        normalize(bundle.decision.headline);
      recordCheck({
        expected: bundle.decision.headline,
        fieldId: "decision.headline",
        format: "xml",
        kind: "decision",
        ...(parsedXml.decisionHeadline
          ? { observed: parsedXml.decisionHeadline }
          : {}),
        passed: headlineOk,
        ...(!headlineOk
          ? {
              reason: `XML output decision headline "${parsedXml.decisionHeadline ?? "(missing)"}" does not match "${bundle.decision.headline}".`,
            }
          : {}),
      });
    }

    for (const metric of bundle.metrics) {
      const xmlMetric = parsedXml.metricsById.get(metric.id);
      if (!xmlMetric) {
        recordCheck({
          expected: metric.formatted,
          fieldId: metric.id,
          format: "xml",
          kind: "metric",
          passed: false,
          reason: `XML output is missing metric "${metric.id}" (${metric.formatted}).`,
        });
        continue;
      }
      const expectedUnit = normalizeUnitAlias(metric.unit);
      const observedUnit = normalizeUnitAlias(xmlMetric.unit);
      const unitMatches = !expectedUnit || observedUnit === expectedUnit;
      const fmtRes = xmlMetric.formatted
        ? checkCompoundOrTextMetric(xmlMetric.formatted, metric)
        : {
            matched: false,
            reason: `XML metric "${metric.id}" missing <formatted>.`,
          };
      const valMatches =
        typeof metric.value === "number"
          ? xmlMetric.value !== undefined &&
            Math.abs(Number.parseFloat(xmlMetric.value) - metric.value) <= 1e-9
          : xmlMetric.value === String(metric.value);
      const passed = unitMatches && fmtRes.matched && valMatches;
      recordCheck({
        expected: metric.formatted,
        fieldId: metric.id,
        format: "xml",
        kind: "metric",
        ...(xmlMetric.formatted ? { observed: xmlMetric.formatted } : {}),
        passed,
        ...(!passed
          ? {
              reason: `XML metric "${metric.id}" observed "${xmlMetric.formatted ?? xmlMetric.value ?? "(missing)"}" (${xmlMetric.unit ?? "no unit"}) does not match expected "${metric.formatted}".`,
            }
          : {}),
      });
    }

    for (const source of bundle.sources) {
      const xmlCit = parsedXml.sourcesTextById.get(source.id);
      const passed =
        parsedXml.sourceIds.has(source.id) &&
        normalize(xmlCit ?? "") === normalize(source.citation);
      recordCheck({
        expected: source.citation,
        fieldId: source.id,
        format: "xml",
        kind: "source",
        ...(xmlCit ? { observed: xmlCit } : {}),
        passed,
        ...(!passed
          ? {
              reason: `XML output is missing or mismatched for source "${source.id}" (${source.citation}).`,
            }
          : {}),
      });
    }

    if (bundle.figures.some((f) => f.chart)) {
      for (const figure of bundle.figures) {
        if (!figure.chart) continue;
        for (const series of figure.chart.series) {
          const match = parsedXml.figures.find((f) => f.name === series.name);
          const sameValues =
            match !== undefined &&
            match.values.length === series.values.length &&
            series.values.every(
              (v, idx) => Math.abs(v - match.values[idx]!) <= 1e-9,
            );
          recordCheck({
            expected: `${series.name}: [${series.values.join(", ")}]`,
            fieldId: `${figure.id}:${series.name}`,
            format: "xml",
            kind: "chart_series",
            ...(match
              ? { observed: `${match.name}: [${match.values.join(", ")}]` }
              : {}),
            passed: sameValues,
            ...(!sameValues
              ? {
                  reason: `XML chart series "${series.name}" is missing or has mismatched values.`,
                }
              : {}),
          });
        }
      }
    }
  }

  // Optional XLSX cell verification
  if (inputs.xlsxValues !== undefined) {
    checkedFormats.push("xlsx");
    for (const metric of bundle.metrics) {
      if (typeof metric.value !== "number" && !metric.cellRef) continue;
      const match = inputs.xlsxValues.find(
        (cell) =>
          (metric.cellRef && cell.cellRef === metric.cellRef) ||
          (cell.label &&
            cell.label.toLowerCase() === metric.label.toLowerCase()),
      );
      const numericOk =
        match !== undefined &&
        (typeof metric.value === "number"
          ? typeof match.value === "number" &&
            Math.abs(match.value - metric.value) <= 1e-9
          : String(match.value) === String(metric.value));
      recordCheck({
        expected: String(metric.value),
        fieldId: metric.id,
        format: "xlsx",
        kind: "metric",
        ...(match !== undefined ? { observed: String(match.value) } : {}),
        passed: numericOk,
        ...(!numericOk
          ? {
              reason: `XLSX value for "${metric.label}" (${match?.value ?? "missing"}) does not match expected ${metric.value}.`,
            }
          : {}),
      });
    }
  }

  // Optional externally observed chart series verification
  if (inputs.observedChartSeries !== undefined) {
    for (const figure of bundle.figures) {
      if (!figure.chart) continue;
      for (const series of figure.chart.series) {
        const obs = inputs.observedChartSeries.find(
          (o) =>
            o.name === series.name &&
            (!o.chartTitle || o.chartTitle === figure.title),
        );
        const passed =
          obs !== undefined &&
          obs.values.length === series.values.length &&
          series.values.every(
            (v, idx) => Math.abs(v - obs.values[idx]!) <= 1e-9,
          );
        recordCheck({
          expected: `${series.name}: [${series.values.join(", ")}]`,
          fieldId: `${figure.id}:${series.name}`,
          format: "chart",
          kind: "chart_series",
          ...(obs
            ? { observed: `${obs.name}: [${obs.values.join(", ")}]` }
            : {}),
          passed,
          ...(!passed
            ? {
                reason: `Observed chart series "${series.name}" is missing or does not match expected values.`,
              }
            : {}),
        });
      }
    }
  }

  // Reconcile calculated dataset totals when a Total / Sum / Subtotal row exists
  for (const dataset of bundle.datasets) {
    const totalRows = dataset.rows.filter((row) => {
      const first =
        typeof row[0] === "string" ? row[0].trim().toLowerCase() : "";
      return first === "total" || first === "sum" || first === "subtotal";
    });
    if (totalRows.length === 0) continue;
    const dataRows = dataset.rows.filter((row) => !totalRows.includes(row));
    const totalRow = totalRows[totalRows.length - 1]!;
    for (let colIdx = 1; colIdx < dataset.columns.length; colIdx += 1) {
      const totalCell = totalRow[colIdx];
      if (typeof totalCell !== "number" || !Number.isFinite(totalCell))
        continue;
      const columnValues = dataRows
        .map((r) => r[colIdx])
        .filter(
          (v): v is number => typeof v === "number" && Number.isFinite(v),
        );
      if (columnValues.length === 0) continue;
      const computedSum = columnValues.reduce((acc, n) => acc + n, 0);
      const ok = Math.abs(computedSum - totalCell) <= 1e-6;
      recordCheck({
        expected: String(computedSum),
        fieldId: `${dataset.id}.total.${dataset.columns[colIdx] ?? colIdx}`,
        format: "dataset",
        kind: "total",
        observed: String(totalCell),
        passed: ok,
        ...(!ok
          ? {
              reason: `Dataset "${dataset.name}" total for "${dataset.columns[colIdx]}" is ${totalCell}, expected sum ${computedSum}.`,
            }
          : {}),
      });
    }
  }

  // Check requested formats completeness
  const missingFormats = (inputs.expectedFormats ?? []).filter(
    (fmt) => !checkedFormats.includes(fmt.toLowerCase()),
  );
  for (const missingFmt of missingFormats) {
    recordCheck({
      expected: missingFmt,
      fieldId: `format:${missingFmt}`,
      format: missingFmt,
      kind: "format",
      passed: false,
      reason: `Expected deliverable format "${missingFmt}" was not inspected or generated.`,
    });
  }

  if (checkedFormats.length === 0) {
    return {
      checkedFormats,
      consistent: false,
      fieldChecks,
      mismatches: [
        "No deliverable outputs were inspected; consistency is unchecked.",
        ...mismatches,
      ],
      missingFormats,
      pdfChecked,
      status: "unchecked",
      xmlChecked,
    };
  }

  const consistent = mismatches.length === 0;
  return {
    checkedFormats,
    consistent,
    fieldChecks,
    mismatches,
    missingFormats,
    pdfChecked,
    status: consistent ? "verified" : "failed",
    xmlChecked,
  };
}
