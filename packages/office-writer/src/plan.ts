import { countryOf, isCurrency } from "./locale.js";

/*
 * The content plan a model writes for a document. It is data, not code:
 * text, numbers and formulas in a fixed shape. Every field is checked and
 * bounded here before any file is built from it.
 */

export type ChartTypeV1 =
  | "bar"
  | "stacked_bar"
  | "horizontal_bar"
  | "line"
  | "area"
  | "pie"
  | "donut"
  | "scatter"
  | "waterfall"
  | "histogram"
  | "timeline"
  | "gantt"
  | "comparison";

export interface ChartSeriesPlanV1 {
  readonly color?: string;
  readonly name: string;
  readonly nameRef?: string;
  readonly startValues?: readonly number[];
  readonly values: readonly number[];
  readonly valuesRange?: string;
  readonly xValues?: readonly number[];
}

export interface ChartAnnotationV1 {
  readonly category?: string;
  readonly label: string;
  readonly value?: number;
}

export interface ChartGoalLineV1 {
  readonly color?: string;
  readonly label: string;
  readonly value: number;
}

export interface ChartPlanV1 {
  readonly altText?: string;
  readonly annotations?: readonly ChartAnnotationV1[];
  readonly categories: readonly string[];
  readonly categoryRange?: string;
  readonly currency?: string;
  readonly goalLine?: ChartGoalLineV1;
  readonly series: readonly ChartSeriesPlanV1[];
  readonly showLegend?: boolean;
  readonly sourceRef?: string;
  readonly title?: string;
  readonly type: ChartTypeV1;
  readonly unit?: string;
  readonly xAxisLabel?: string;
  readonly yAxisLabel?: string;
}

export interface TablePlanV1 {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

export type DocumentTemplateV1 =
  | "decision_brief"
  | "executive_report"
  | "proposal"
  | "research_report"
  | "meeting_minutes"
  | "project_status"
  | "financial_report"
  | "construction_report"
  | "technical_doc"
  | "client_presentation_brief";

export type DocumentPaletteNameV1 =
  "navy" | "slate" | "forest" | "warm" | "charcoal" | "teal";

export type HighlightColorV1 =
  "yellow" | "green" | "cyan" | "magenta" | "red" | "lightGray" | "none";

export type BulletStyleV1 = "dot" | "check" | "square" | "arrow" | "dash";

export interface DocumentControlEntryV1 {
  readonly label: string;
  readonly value: string;
}

export interface DocumentCoverPageV1 {
  readonly addressLines?: readonly string[];
  readonly approvedBy?: string;
  readonly author?: string;
  readonly badge?: string;
  readonly classification?: string;
  readonly clientLogoDataUrl?: string;
  readonly clientName?: string;
  readonly controlTable?: readonly DocumentControlEntryV1[];
  readonly date?: string;
  readonly documentNumber?: string;
  readonly eyebrow?: string;
  readonly highlights?: readonly string[];
  readonly metrics?: readonly DocumentMetricItemV1[];
  readonly organization?: string;
  readonly preparedBy?: string;
  readonly style?: "classic" | "executive_dark";
  readonly version?: string;
}

export type DocumentDiagramTypeV1 =
  "flowchart" | "org_chart" | "process" | "timeline" | "schematic" | "layers";

export interface DocumentDiagramStepV1 {
  readonly bounds?: readonly [number, number, number, number];
  readonly shape?: "box" | "ellipse" | "line" | "arrow" | "dimension";
  readonly branchLabel?: string;
  readonly date?: string;
  readonly detail?: string;
  readonly id?: string;
  readonly label: string;
  readonly parentId?: string;
  readonly status?: string;
  readonly tone?: "primary" | "accent" | "warning" | "danger";
}

export interface DocumentMetricItemV1 {
  readonly delta?: string;
  readonly label: string;
  readonly sourceRef?: string;
  readonly unit?: string;
  readonly value: string;
}

export interface DocumentSourceItemV1 {
  readonly label: string;
  readonly reference: string;
  readonly revision?: string;
  readonly url?: string;
}

export type DocumentToneV1 =
  "primary" | "accent" | "success" | "warning" | "danger" | "muted";

export interface DocumentCardItemV1 {
  readonly badge?: string;
  readonly body?: string;
  readonly bullets?: readonly string[];
  readonly subtitle?: string;
  readonly title: string;
  readonly tone?: DocumentToneV1;
}

export interface DocumentAllocationItemV1 {
  readonly detail?: string;
  readonly displayValue?: string;
  readonly label: string;
  readonly tone?: DocumentToneV1;
  readonly value: number;
}

export interface DocumentChecklistItemV1 {
  readonly checked?: boolean;
  readonly detail?: string;
  readonly tag?: string;
  readonly text: string;
}

export interface DocumentNumberedStepV1 {
  readonly badge?: string;
  readonly detail?: string;
  readonly label: string;
}

export interface DocumentArchitectureNodeV1 {
  readonly subtitle?: string;
  readonly title: string;
  readonly tone?: DocumentToneV1;
}

export interface DocumentArchitectureLayerV1 {
  readonly nodes: readonly DocumentArchitectureNodeV1[];
  readonly title?: string;
  readonly tone?: DocumentToneV1;
}

/** One block of a Word or PDF document. */
export type DocumentBlockV1 =
  | {
      readonly banner?: boolean;
      readonly level: 1 | 2 | 3;
      readonly text: string;
      readonly type: "heading";
    }
  | {
      readonly align?: "left" | "center" | "right";
      readonly bold?: boolean;
      readonly highlight?: HighlightColorV1;
      readonly text: string;
      readonly textColor?: string;
      readonly type: "paragraph";
      readonly underline?: boolean;
    }
  | { readonly text: string; readonly type: "quote" }
  | {
      readonly bulletStyle?: BulletStyleV1;
      readonly items: readonly string[];
      readonly type: "bullets";
    }
  | { readonly items: readonly string[]; readonly type: "numbered" }
  | ({
      readonly badgeColumns?: readonly number[];
      readonly bordered?: boolean;
      readonly columnWidthsPct?: readonly number[];
      readonly highlightRows?: readonly number[];
      readonly type: "table";
    } & TablePlanV1)
  | {
      readonly bordered?: boolean;
      readonly items: readonly DocumentControlEntryV1[];
      readonly title?: string;
      readonly type: "key_value";
    }
  | { readonly type: "page_break" }
  | {
      readonly items: readonly DocumentMetricItemV1[];
      readonly type: "metrics";
    }
  | {
      readonly altText?: string;
      readonly caption?: string;
      readonly chart?: ChartPlanV1;
      readonly sourceRef?: string;
      readonly summaryText?: string;
      readonly title: string;
      readonly type: "figure";
    }
  | { readonly label?: string; readonly type: "section_break" }
  | {
      readonly items: readonly DocumentSourceItemV1[];
      readonly title?: string;
      readonly type: "sources";
    }
  | {
      readonly text: string;
      readonly title?: string;
      readonly tone?: "info" | "warning" | "danger" | "success" | "key_finding";
      readonly type: "callout";
    }
  | {
      readonly caption?: string;
      readonly diagramType: DocumentDiagramTypeV1;
      readonly renderedImageDataUrl?: string;
      readonly sourceRef?: string;
      readonly steps: readonly DocumentDiagramStepV1[];
      readonly title?: string;
      readonly type: "diagram";
    }
  | {
      readonly altText?: string;
      readonly base64?: string;
      readonly caption?: string;
      readonly dataUrl?: string;
      readonly mediaType?: "image/jpeg" | "image/png";
      readonly sourceRef?: string;
      readonly type: "image";
    }
  | {
      readonly cards: readonly DocumentCardItemV1[];
      readonly columns?: 2 | 3;
      readonly title?: string;
      readonly type: "card_grid";
    }
  | {
      readonly items: readonly DocumentAllocationItemV1[];
      readonly subtitle?: string;
      readonly title?: string;
      readonly type: "allocation_bar";
      readonly variant?: "segmented" | "horizontal";
    }
  | {
      readonly items: readonly DocumentChecklistItemV1[];
      readonly subtitle?: string;
      readonly title?: string;
      readonly type: "checklist";
    }
  | {
      readonly code: string;
      readonly language?: string;
      readonly theme?: "dark" | "light";
      readonly title?: string;
      readonly type: "code_block";
    }
  | {
      readonly steps: readonly DocumentNumberedStepV1[];
      readonly title?: string;
      readonly type: "numbered_steps";
    }
  | {
      readonly caption?: string;
      readonly layers: readonly DocumentArchitectureLayerV1[];
      readonly title?: string;
      readonly type: "architecture_layers";
    }
  | {
      readonly blocks: readonly DocumentBlockV1[];
      readonly title: string;
      readonly type: "appendix";
    };

export type PresentationThemeV1 = "forest" | "midnight" | "slate" | "warm";

export type SlideLayoutV1 =
  | "bullets"
  | "chart"
  | "comparison"
  | "image"
  | "metric_cards"
  | "process_flow"
  | "table"
  | "timeline"
  | "title"
  | "two_column";

export interface SlideMetricCardV1 {
  readonly delta?: string;
  readonly label: string;
  readonly value: string;
}

export interface SlideComparisonColumnV1 {
  readonly body?: string;
  readonly bullets?: readonly string[];
  readonly heading: string;
}

export interface SlideComparisonV1 {
  readonly left: SlideComparisonColumnV1;
  readonly right: SlideComparisonColumnV1;
}

export interface SlideImageV1 {
  readonly base64?: string;
  readonly caption?: string;
  readonly dataUrl?: string;
  readonly mediaType?: "image/jpeg" | "image/png";
}

export interface SlideStepItemV1 {
  readonly date?: string;
  readonly detail?: string;
  readonly label: string;
}

export interface SlidePlanV1 {
  readonly body?: string;
  readonly bullets?: readonly string[];
  readonly chart?: ChartPlanV1;
  readonly comparison?: SlideComparisonV1;
  readonly image?: SlideImageV1;
  readonly layout?: SlideLayoutV1;
  readonly metrics?: readonly SlideMetricCardV1[];
  readonly notes?: string;
  readonly rightBody?: string;
  readonly rightBullets?: readonly string[];
  readonly steps?: readonly SlideStepItemV1[];
  readonly subtitle?: string;
  readonly table?: TablePlanV1;
  readonly title: string;
}

export interface EditorialBriefV1 {
  readonly audience?: string;
  readonly desiredDecision?: string;
  readonly pageLimit?: number;
  readonly question?: string;
  readonly requiredEvidence?: readonly string[];
  readonly tone?:
    "analytical" | "client" | "concise" | "executive" | "technical";
}

export interface DocumentBrandMarginsMmV1 {
  readonly bottom?: number;
  readonly left?: number;
  readonly right?: number;
  readonly top?: number;
}

export interface DocumentBrandProfileV1 {
  readonly accentColor?: string;
  readonly bodyFont?: string;
  readonly brandName?: string;
  readonly footerText?: string;
  readonly headerText?: string;
  readonly headingFont?: string;
  readonly headingStyle?: "classic" | "banner";
  readonly logoDataUrl?: string;
  readonly logoPlacement?:
    | "cover_top_left"
    | "cover_top_right"
    | "header_left"
    | "header_right"
    | "none";
  readonly marginsMm?: DocumentBrandMarginsMmV1;
  readonly primaryColor?: string;
  readonly surfaceColor?: string;
}

export interface PresentationPlanV1 {
  readonly brandProfile?: DocumentBrandProfileV1;
  readonly editorialBrief?: EditorialBriefV1;
  readonly kind: "presentation";
  readonly slides: readonly SlidePlanV1[];
  readonly subtitle?: string;
  readonly theme?: PresentationThemeV1;
  readonly title: string;
}

/**
 * A cell as the model writes it: text, a number, or a formula starting
 * with "=". Numbers written as text ("1,250.50") stay text unless plain.
 */
export type CellInputV1 = boolean | number | string | null;
export type ColumnFormatV1 =
  | "auto"
  | "decimal2"
  | "integer"
  | "currency_gbp"
  | "currency_usd"
  | "currency_eur"
  /** Any other currency, by its code: currency_inr. */
  | `currency_${string}`
  | "percent"
  | "date";

export interface SheetConditionalFormatV1 {
  readonly range: string;
  readonly threshold?: number;
  readonly type: "negative_red" | "above_threshold" | "below_threshold";
}

export interface SheetPlanV1 {
  readonly chart?: ChartPlanV1;
  readonly columnFormats?: readonly ColumnFormatV1[];
  readonly columnWidths?: readonly number[];
  readonly columns: readonly string[];
  readonly conditionalFormatting?: readonly SheetConditionalFormatV1[];
  readonly name: string;
  readonly orientation?: "portrait" | "landscape";
  readonly rows: readonly (readonly CellInputV1[])[];
}

export type DocumentPlanV1 =
  | {
      readonly blocks: readonly DocumentBlockV1[];
      readonly brandProfile?: DocumentBrandProfileV1;
      /** Sets the paper size; the app's own country when left out. */
      readonly country?: string;
      readonly coverPage?: DocumentCoverPageV1;
      readonly editorialBrief?: EditorialBriefV1;
      readonly includeTableOfContents?: boolean;
      readonly kind: "document";
      /** The language it is written in, such as ar or pt-BR. */
      readonly language?: string;
      readonly palette?: DocumentPaletteNameV1;
      readonly revisionId?: string;
      readonly subtitle?: string;
      readonly template?: DocumentTemplateV1;
      readonly title: string;
    }
  | PresentationPlanV1
  | {
      readonly brandProfile?: DocumentBrandProfileV1;
      readonly editorialBrief?: EditorialBriefV1;
      readonly kind: "spreadsheet";
      readonly sheets: readonly SheetPlanV1[];
      readonly title: string;
    };

export const PLAN_LIMITS = {
  blocks: 1_500,
  cellText: 4_000,
  chartPoints: 200,
  chartSeries: 8,
  columns: 50,
  imageBytes: 5 * 1024 * 1024,
  items: 100,
  metricCards: 6,
  rows: 5_000,
  sheets: 20,
  slides: 60,
  text: 8_000,
  title: 300,
} as const;

const PRESENTATION_THEMES: readonly PresentationThemeV1[] = [
  "slate",
  "midnight",
  "forest",
  "warm",
];

const SLIDE_LAYOUTS: readonly SlideLayoutV1[] = [
  "title",
  "bullets",
  "two_column",
  "metric_cards",
  "comparison",
  "table",
  "chart",
  "image",
  "timeline",
  "process_flow",
];

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const DOCUMENT_TEMPLATES: readonly DocumentTemplateV1[] = [
  "decision_brief",
  "executive_report",
  "proposal",
  "research_report",
  "meeting_minutes",
  "project_status",
  "financial_report",
  "construction_report",
  "technical_doc",
  "client_presentation_brief",
];

const DOCUMENT_PALETTES: readonly DocumentPaletteNameV1[] = [
  "navy",
  "slate",
  "forest",
  "warm",
  "charcoal",
  "teal",
];

const CHART_TYPES: readonly ChartTypeV1[] = [
  "bar",
  "stacked_bar",
  "horizontal_bar",
  "line",
  "area",
  "pie",
  "donut",
  "scatter",
  "waterfall",
  "histogram",
  "timeline",
  "gantt",
  "comparison",
];

const COLUMN_FORMATS: readonly ColumnFormatV1[] = [
  "auto",
  "decimal2",
  "integer",
  "currency_gbp",
  "currency_usd",
  "currency_eur",
  "percent",
  "date",
];

export class DocumentPlanError extends TypeError {
  public constructor(message: string) {
    super(message);
    this.name = "DocumentPlanError";
  }
}

/** Checks a plan from the model, returning a clean copy or a precise error. */
export function parseDocumentPlan(value: unknown): DocumentPlanV1 {
  const plan = record(value, "plan");
  const kind = plan["kind"];
  const title = text(plan["title"], "title", PLAN_LIMITS.title);
  const subtitle = optionalText(
    plan["subtitle"],
    "subtitle",
    PLAN_LIMITS.title,
  );
  const brandProfile =
    plan["brandProfile"] !== undefined
      ? parseBrandProfile(plan["brandProfile"])
      : undefined;
  const editorialBrief =
    plan["editorialBrief"] !== undefined
      ? parseEditorialBrief(plan["editorialBrief"])
      : undefined;
  if (kind === "document") {
    const blocks = list(plan["blocks"], "blocks", PLAN_LIMITS.blocks, 1).map(
      (block, index) => documentBlock(block, `blocks[${index}]`),
    );
    const template = optionalDocumentTemplate(plan["template"]);
    const palette = optionalDocumentPalette(plan["palette"]);
    const coverPage =
      plan["coverPage"] !== undefined
        ? documentCoverPage(plan["coverPage"])
        : undefined;
    const includeTableOfContents =
      plan["includeTableOfContents"] === true ? true : undefined;
    const revisionId = optionalText(plan["revisionId"], "revisionId", 128);
    const language = optionalText(plan["language"], "language", 20)?.replaceAll(
      "_",
      "-",
    );
    const country = countryOf(
      optionalText(plan["country"], "country", 20)?.toUpperCase(),
    );
    return {
      blocks,
      ...(brandProfile ? { brandProfile } : {}),
      ...(country ? { country } : {}),
      ...(coverPage ? { coverPage } : {}),
      ...(editorialBrief ? { editorialBrief } : {}),
      ...(includeTableOfContents ? { includeTableOfContents } : {}),
      kind,
      ...(language ? { language } : {}),
      ...(palette ? { palette } : {}),
      ...(revisionId ? { revisionId } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(template ? { template } : {}),
      title,
    };
  }
  if (kind === "presentation") {
    const slides = list(plan["slides"], "slides", PLAN_LIMITS.slides, 1).map(
      (slide, index) => slidePlan(slide, `slides[${index}]`),
    );
    const theme = optionalTheme(plan["theme"]);
    return {
      ...(brandProfile ? { brandProfile } : {}),
      ...(editorialBrief ? { editorialBrief } : {}),
      kind,
      slides,
      ...(subtitle ? { subtitle } : {}),
      ...(theme ? { theme } : {}),
      title,
    };
  }
  if (kind === "spreadsheet") {
    const sheets = list(plan["sheets"], "sheets", PLAN_LIMITS.sheets, 1).map(
      (sheet, index) => sheetPlan(sheet, `sheets[${index}]`),
    );
    const names = new Set<string>();
    for (const sheet of sheets) {
      const key = sheet.name.toLowerCase();
      if (names.has(key))
        throw new DocumentPlanError(
          `Two sheets are both called "${sheet.name}".`,
        );
      names.add(key);
    }
    return {
      ...(brandProfile ? { brandProfile } : {}),
      ...(editorialBrief ? { editorialBrief } : {}),
      kind,
      sheets,
      title,
    };
  }
  throw new DocumentPlanError(
    'kind must be "document", "presentation" or "spreadsheet".',
  );
}

const EDITORIAL_TONES: readonly NonNullable<EditorialBriefV1["tone"]>[] = [
  "analytical",
  "client",
  "concise",
  "executive",
  "technical",
];

const LOGO_PLACEMENTS: readonly NonNullable<
  DocumentBrandProfileV1["logoPlacement"]
>[] = [
  "cover_top_left",
  "cover_top_right",
  "header_left",
  "header_right",
  "none",
];

const HIGHLIGHT_COLORS: readonly HighlightColorV1[] = [
  "yellow",
  "green",
  "cyan",
  "magenta",
  "red",
  "lightGray",
  "none",
];

const BULLET_STYLES: readonly BulletStyleV1[] = [
  "dot",
  "check",
  "square",
  "arrow",
  "dash",
];

function optionalHighlightColor(
  value: unknown,
  path: string,
): HighlightColorV1 | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (
    typeof value !== "string" ||
    !HIGHLIGHT_COLORS.includes(value as HighlightColorV1)
  ) {
    throw new DocumentPlanError(
      `${path} must be one of ${HIGHLIGHT_COLORS.join(", ")}.`,
    );
  }
  return value as HighlightColorV1;
}

function optionalBulletStyle(
  value: unknown,
  path: string,
): BulletStyleV1 | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (
    typeof value !== "string" ||
    !BULLET_STYLES.includes(value as BulletStyleV1)
  ) {
    throw new DocumentPlanError(
      `${path} must be one of ${BULLET_STYLES.join(", ")}.`,
    );
  }
  return value as BulletStyleV1;
}

function parseControlEntries(
  value: unknown,
  path: string,
): readonly DocumentControlEntryV1[] {
  return list(value, path, 60, 1).map((raw, index) => {
    const entry = record(raw, `${path}[${index}]`);
    return {
      label: text(entry["label"], `${path}[${index}].label`, 200),
      value: text(entry["value"], `${path}[${index}].value`, 2_000),
    };
  });
}

const FONT_NAME_RE = /^[A-Za-z0-9 ,'-]{1,80}$/u;
const HEX_COLOR_RE = /^#?([0-9a-fA-F]{6})$/u;
const LOGO_DATA_URL_RE =
  /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/u;

function optionalHexColor(value: unknown, path: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new DocumentPlanError(`${path} must be a 6-digit hex colour.`);
  }
  const match = HEX_COLOR_RE.exec(value.trim());
  if (!match) {
    throw new DocumentPlanError(`${path} must be a 6-digit hex colour.`);
  }
  return match[1]!.toUpperCase();
}

function optionalFontName(value: unknown, path: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !FONT_NAME_RE.test(value.trim())) {
    throw new DocumentPlanError(
      `${path} must be a valid font name (letters, numbers, spaces, hyphens, or commas).`,
    );
  }
  return value.trim();
}

function parseBrandMarginsMm(
  value: unknown,
  path: string,
): DocumentBrandMarginsMmV1 {
  const rec = record(value, path);
  const readMargin = (key: keyof DocumentBrandMarginsMmV1) => {
    const raw = rec[key];
    if (raw === undefined || raw === null) return undefined;
    if (
      typeof raw !== "number" ||
      !Number.isFinite(raw) ||
      raw < 10 ||
      raw > 40
    ) {
      throw new DocumentPlanError(
        `${path}.${key} must be between 10 and 40 mm.`,
      );
    }
    return raw;
  };
  const top = readMargin("top");
  const right = readMargin("right");
  const bottom = readMargin("bottom");
  const left = readMargin("left");
  return {
    ...(bottom !== undefined ? { bottom } : {}),
    ...(left !== undefined ? { left } : {}),
    ...(right !== undefined ? { right } : {}),
    ...(top !== undefined ? { top } : {}),
  };
}

function parseSafeLogoDataUrl(
  value: unknown,
  path: string,
): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new DocumentPlanError(
      `${path} must be a base64 PNG or JPEG data URL.`,
    );
  }
  const trimmed = value.trim();
  const match = LOGO_DATA_URL_RE.exec(trimmed);
  if (!match) {
    throw new DocumentPlanError(
      `${path} must be a base64 PNG or JPEG data URL (SVG and external URLs are rejected).`,
    );
  }
  const mediaType = match[1]!;
  const decoded = Buffer.from(match[2]!, "base64");
  if (decoded.byteLength === 0 || decoded.byteLength > PLAN_LIMITS.imageBytes) {
    throw new DocumentPlanError(
      `${path} exceeds the maximum allowed image size.`,
    );
  }
  if (mediaType === "image/png") {
    if (
      decoded.byteLength < PNG_MAGIC.length ||
      PNG_MAGIC.some((byte, idx) => decoded[idx] !== byte)
    ) {
      throw new DocumentPlanError(
        `${path} does not contain valid PNG magic bytes.`,
      );
    }
  } else if (
    decoded.byteLength < 3 ||
    decoded[0] !== 0xff ||
    decoded[1] !== 0xd8 ||
    decoded[2] !== 0xff
  ) {
    throw new DocumentPlanError(
      `${path} does not contain valid JPEG magic bytes.`,
    );
  }
  return trimmed;
}

function parseBrandProfile(value: unknown): DocumentBrandProfileV1 {
  const rec = record(value, "brandProfile");
  const accentColor = optionalHexColor(
    rec["accentColor"],
    "brandProfile.accentColor",
  );
  const bodyFont = optionalFontName(rec["bodyFont"], "brandProfile.bodyFont");
  const brandName = optionalText(
    rec["brandName"],
    "brandProfile.brandName",
    120,
  );
  const headingFont = optionalFontName(
    rec["headingFont"],
    "brandProfile.headingFont",
  );
  const logoDataUrl = parseSafeLogoDataUrl(
    rec["logoDataUrl"],
    "brandProfile.logoDataUrl",
  );
  const rawPlacement = rec["logoPlacement"];
  let logoPlacement: DocumentBrandProfileV1["logoPlacement"];
  if (
    rawPlacement !== undefined &&
    rawPlacement !== null &&
    rawPlacement !== ""
  ) {
    if (
      typeof rawPlacement !== "string" ||
      !LOGO_PLACEMENTS.includes(
        rawPlacement as NonNullable<DocumentBrandProfileV1["logoPlacement"]>,
      )
    ) {
      throw new DocumentPlanError(
        `brandProfile.logoPlacement must be one of ${LOGO_PLACEMENTS.join(", ")}.`,
      );
    }
    logoPlacement = rawPlacement as DocumentBrandProfileV1["logoPlacement"];
  }
  const marginsMm =
    rec["marginsMm"] !== undefined
      ? parseBrandMarginsMm(rec["marginsMm"], "brandProfile.marginsMm")
      : undefined;
  const primaryColor = optionalHexColor(
    rec["primaryColor"],
    "brandProfile.primaryColor",
  );
  const surfaceColor = optionalHexColor(
    rec["surfaceColor"],
    "brandProfile.surfaceColor",
  );
  const headerText = optionalText(
    rec["headerText"],
    "brandProfile.headerText",
    200,
  );
  const footerText = optionalText(
    rec["footerText"],
    "brandProfile.footerText",
    200,
  );
  const rawHeadingStyle = rec["headingStyle"];
  let headingStyle: DocumentBrandProfileV1["headingStyle"];
  if (
    rawHeadingStyle !== undefined &&
    rawHeadingStyle !== null &&
    rawHeadingStyle !== ""
  ) {
    if (rawHeadingStyle !== "classic" && rawHeadingStyle !== "banner") {
      throw new DocumentPlanError(
        "brandProfile.headingStyle must be classic or banner.",
      );
    }
    headingStyle = rawHeadingStyle;
  }
  return {
    ...(accentColor ? { accentColor } : {}),
    ...(bodyFont ? { bodyFont } : {}),
    ...(brandName ? { brandName } : {}),
    ...(footerText ? { footerText } : {}),
    ...(headerText ? { headerText } : {}),
    ...(headingFont ? { headingFont } : {}),
    ...(headingStyle ? { headingStyle } : {}),
    ...(logoDataUrl ? { logoDataUrl } : {}),
    ...(logoPlacement ? { logoPlacement } : {}),
    ...(marginsMm ? { marginsMm } : {}),
    ...(primaryColor ? { primaryColor } : {}),
    ...(surfaceColor ? { surfaceColor } : {}),
  };
}

function parseEditorialBrief(value: unknown): EditorialBriefV1 {
  const rec = record(value, "editorialBrief");
  const audience = optionalText(
    rec["audience"],
    "editorialBrief.audience",
    240,
  );
  const desiredDecision = optionalText(
    rec["desiredDecision"],
    "editorialBrief.desiredDecision",
    400,
  );
  const question = optionalText(
    rec["question"],
    "editorialBrief.question",
    400,
  );
  const rawPageLimit = rec["pageLimit"];
  let pageLimit: number | undefined;
  if (rawPageLimit !== undefined && rawPageLimit !== null) {
    if (
      typeof rawPageLimit !== "number" ||
      !Number.isInteger(rawPageLimit) ||
      rawPageLimit < 1 ||
      rawPageLimit > 200
    ) {
      throw new DocumentPlanError(
        "editorialBrief.pageLimit must be an integer between 1 and 200.",
      );
    }
    pageLimit = rawPageLimit;
  }
  const requiredEvidence =
    rec["requiredEvidence"] !== undefined
      ? textList(
          rec["requiredEvidence"],
          "editorialBrief.requiredEvidence",
          0,
          30,
          240,
        )
      : undefined;
  const rawTone = rec["tone"];
  let tone: EditorialBriefV1["tone"];
  if (rawTone !== undefined && rawTone !== null && rawTone !== "") {
    if (
      typeof rawTone !== "string" ||
      !EDITORIAL_TONES.includes(
        rawTone as NonNullable<EditorialBriefV1["tone"]>,
      )
    ) {
      throw new DocumentPlanError(
        `editorialBrief.tone must be one of ${EDITORIAL_TONES.join(", ")}.`,
      );
    }
    tone = rawTone as EditorialBriefV1["tone"];
  }
  return {
    ...(audience ? { audience } : {}),
    ...(desiredDecision ? { desiredDecision } : {}),
    ...(pageLimit !== undefined ? { pageLimit } : {}),
    ...(question ? { question } : {}),
    ...(requiredEvidence?.length ? { requiredEvidence } : {}),
    ...(tone ? { tone } : {}),
  };
}

function optionalDocumentTemplate(
  value: unknown,
): DocumentTemplateV1 | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (
    typeof value !== "string" ||
    !DOCUMENT_TEMPLATES.includes(value as DocumentTemplateV1)
  ) {
    throw new DocumentPlanError(
      `template must be one of ${DOCUMENT_TEMPLATES.join(", ")}.`,
    );
  }
  return value as DocumentTemplateV1;
}

function optionalDocumentPalette(
  value: unknown,
): DocumentPaletteNameV1 | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (
    typeof value !== "string" ||
    !DOCUMENT_PALETTES.includes(value as DocumentPaletteNameV1)
  ) {
    throw new DocumentPlanError(
      `palette must be one of ${DOCUMENT_PALETTES.join(", ")}.`,
    );
  }
  return value as DocumentPaletteNameV1;
}

function documentCoverPage(value: unknown): DocumentCoverPageV1 {
  const cover = record(value, "coverPage");
  const addressLines =
    cover["addressLines"] !== undefined
      ? textList(cover["addressLines"], "coverPage.addressLines", 0, 12, 200)
      : undefined;
  const approvedBy = optionalText(
    cover["approvedBy"],
    "coverPage.approvedBy",
    200,
  );
  const author = optionalText(cover["author"], "coverPage.author", 200);
  const badge = optionalText(cover["badge"], "coverPage.badge", 80);
  const classification = optionalText(
    cover["classification"],
    "coverPage.classification",
    120,
  );
  const clientLogoDataUrl = parseSafeLogoDataUrl(
    cover["clientLogoDataUrl"],
    "coverPage.clientLogoDataUrl",
  );
  const clientName = optionalText(
    cover["clientName"],
    "coverPage.clientName",
    200,
  );
  const controlTable =
    cover["controlTable"] !== undefined
      ? parseControlEntries(cover["controlTable"], "coverPage.controlTable")
      : undefined;
  const date = optionalText(cover["date"], "coverPage.date", 80);
  const documentNumber = optionalText(
    cover["documentNumber"],
    "coverPage.documentNumber",
    120,
  );
  const eyebrow = optionalText(cover["eyebrow"], "coverPage.eyebrow", 160);
  const highlights =
    cover["highlights"] !== undefined
      ? textList(cover["highlights"], "coverPage.highlights", 0, 8, 120)
      : undefined;
  const metrics =
    cover["metrics"] !== undefined
      ? list(cover["metrics"], "coverPage.metrics", 4, 1).map((entry, idx) => {
          const rec = record(entry, `coverPage.metrics[${idx}]`);
          const label = text(
            rec["label"],
            `coverPage.metrics[${idx}].label`,
            80,
          );
          const metricVal = text(
            rec["value"],
            `coverPage.metrics[${idx}].value`,
            60,
          );
          const unit = optionalText(
            rec["unit"],
            `coverPage.metrics[${idx}].unit`,
            40,
          );
          const delta = optionalText(
            rec["delta"],
            `coverPage.metrics[${idx}].delta`,
            80,
          );
          return {
            ...(delta ? { delta } : {}),
            label,
            ...(unit ? { unit } : {}),
            value: metricVal,
          };
        })
      : undefined;
  const organization = optionalText(
    cover["organization"],
    "coverPage.organization",
    200,
  );
  const preparedBy = optionalText(
    cover["preparedBy"],
    "coverPage.preparedBy",
    200,
  );
  const rawStyle = cover["style"];
  const style =
    rawStyle === "executive_dark" || rawStyle === "classic"
      ? rawStyle
      : undefined;
  const version = optionalText(cover["version"], "coverPage.version", 80);
  return {
    ...(addressLines?.length ? { addressLines } : {}),
    ...(approvedBy ? { approvedBy } : {}),
    ...(author ? { author } : {}),
    ...(badge ? { badge } : {}),
    ...(classification ? { classification } : {}),
    ...(clientLogoDataUrl ? { clientLogoDataUrl } : {}),
    ...(clientName ? { clientName } : {}),
    ...(controlTable ? { controlTable } : {}),
    ...(date ? { date } : {}),
    ...(documentNumber ? { documentNumber } : {}),
    ...(eyebrow ? { eyebrow } : {}),
    ...(highlights?.length ? { highlights } : {}),
    ...(metrics?.length ? { metrics } : {}),
    ...(organization ? { organization } : {}),
    ...(preparedBy ? { preparedBy } : {}),
    ...(style ? { style } : {}),
    ...(version ? { version } : {}),
  };
}

function optionalTheme(value: unknown): PresentationThemeV1 | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (
    typeof value !== "string" ||
    !PRESENTATION_THEMES.includes(value as PresentationThemeV1)
  ) {
    throw new DocumentPlanError(
      `theme must be one of ${PRESENTATION_THEMES.join(", ")}.`,
    );
  }
  return value as PresentationThemeV1;
}

function optionalSlideLayout(
  value: unknown,
  path: string,
): SlideLayoutV1 | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (
    typeof value !== "string" ||
    !SLIDE_LAYOUTS.includes(value as SlideLayoutV1)
  ) {
    throw new DocumentPlanError(
      `${path} must be one of ${SLIDE_LAYOUTS.join(", ")}.`,
    );
  }
  return value as SlideLayoutV1;
}

function documentBlock(value: unknown, path: string): DocumentBlockV1 {
  const block = record(value, path);
  switch (block["type"]) {
    case "heading": {
      const level = block["level"] ?? 1;
      if (level !== 1 && level !== 2 && level !== 3)
        throw new DocumentPlanError(`${path}.level must be 1, 2 or 3.`);
      const banner = block["banner"] === true ? true : undefined;
      return {
        ...(banner ? { banner } : {}),
        level,
        text: text(
          block["text"] ?? block["title"],
          `${path}.text`,
          PLAN_LIMITS.title,
        ),
        type: "heading",
      };
    }
    case "paragraph": {
      const align = block["align"];
      if (
        align !== undefined &&
        align !== "left" &&
        align !== "center" &&
        align !== "right"
      ) {
        throw new DocumentPlanError(
          `${path}.align must be left, center or right.`,
        );
      }
      const bold = block["bold"] === true ? true : undefined;
      const underline = block["underline"] === true ? true : undefined;
      const highlight = optionalHighlightColor(
        block["highlight"],
        `${path}.highlight`,
      );
      const textColor = optionalHexColor(
        block["textColor"],
        `${path}.textColor`,
      );
      return {
        ...(align ? { align } : {}),
        ...(bold ? { bold } : {}),
        ...(highlight ? { highlight } : {}),
        text: text(block["text"], `${path}.text`, PLAN_LIMITS.text),
        ...(textColor ? { textColor } : {}),
        type: "paragraph",
        ...(underline ? { underline } : {}),
      };
    }
    case "quote":
      return {
        text: text(block["text"], `${path}.text`, PLAN_LIMITS.text),
        type: "quote",
      };
    case "bullets": {
      const bulletStyle = optionalBulletStyle(
        block["bulletStyle"],
        `${path}.bulletStyle`,
      );
      return {
        ...(bulletStyle ? { bulletStyle } : {}),
        items: textList(block["items"], `${path}.items`),
        type: "bullets",
      };
    }
    case "numbered":
      return {
        items: textList(block["items"], `${path}.items`),
        type: "numbered",
      };
    case "table": {
      const parsedTable = table(block, path);
      const bordered =
        typeof block["bordered"] === "boolean" ? block["bordered"] : undefined;
      const rawWidths = block["columnWidthsPct"];
      const columnWidthsPct =
        Array.isArray(rawWidths) &&
        rawWidths.length === parsedTable.columns.length
          ? rawWidths.map((w, idx) => {
              if (
                typeof w !== "number" ||
                !Number.isFinite(w) ||
                w <= 0 ||
                w > 100
              ) {
                throw new DocumentPlanError(
                  `${path}.columnWidthsPct[${idx}] must be a number between 1 and 100.`,
                );
              }
              return w;
            })
          : undefined;
      const rawHighlightRows = block["highlightRows"];
      const highlightRows = Array.isArray(rawHighlightRows)
        ? rawHighlightRows.filter(
            (r): r is number =>
              typeof r === "number" && Number.isInteger(r) && r >= 1,
          )
        : undefined;
      const rawBadgeColumns = block["badgeColumns"];
      const badgeColumns = Array.isArray(rawBadgeColumns)
        ? rawBadgeColumns.filter(
            (c): c is number =>
              typeof c === "number" &&
              Number.isInteger(c) &&
              c >= 0 &&
              c < parsedTable.columns.length,
          )
        : undefined;
      return {
        ...(badgeColumns?.length ? { badgeColumns } : {}),
        ...(bordered !== undefined ? { bordered } : {}),
        ...(columnWidthsPct ? { columnWidthsPct } : {}),
        ...(highlightRows?.length ? { highlightRows } : {}),
        type: "table",
        ...parsedTable,
      };
    }
    case "key_value": {
      const title = optionalText(block["title"], `${path}.title`, 200);
      const bordered =
        typeof block["bordered"] === "boolean" ? block["bordered"] : undefined;
      const items = parseControlEntries(
        block["items"] ?? block["fields"],
        `${path}.items`,
      );
      return {
        ...(bordered !== undefined ? { bordered } : {}),
        items,
        ...(title ? { title } : {}),
        type: "key_value",
      };
    }
    case "page_break":
      return { type: "page_break" };
    case "metrics": {
      const items = list(
        block["metrics"] ?? block["items"],
        `${path}.metrics`,
        12,
        1,
      ).map((raw, index) => {
        const item = record(raw, `${path}.items[${index}]`);
        const label = text(item["label"], `${path}.items[${index}].label`, 120);
        const valueText = text(
          item["value"],
          `${path}.items[${index}].value`,
          120,
        );
        const delta = optionalText(
          item["delta"],
          `${path}.items[${index}].delta`,
          120,
        );
        const unit = optionalText(
          item["unit"],
          `${path}.items[${index}].unit`,
          60,
        );
        const sourceRef = optionalText(
          item["sourceRef"],
          `${path}.items[${index}].sourceRef`,
          200,
        );
        return {
          ...(delta ? { delta } : {}),
          label,
          ...(sourceRef ? { sourceRef } : {}),
          ...(unit ? { unit } : {}),
          value: valueText,
        };
      });
      return { items, type: "metrics" };
    }
    case "figure": {
      const title = text(block["title"], `${path}.title`, PLAN_LIMITS.title);
      const caption = optionalText(block["caption"], `${path}.caption`, 1_000);
      const altText = optionalText(block["altText"], `${path}.altText`, 1_000);
      const sourceRef = optionalText(
        block["sourceRef"],
        `${path}.sourceRef`,
        300,
      );
      const summaryText = optionalText(
        block["summaryText"],
        `${path}.summaryText`,
        2_000,
      );
      const chart =
        block["chart"] !== undefined
          ? chartPlan(block["chart"], `${path}.chart`)
          : undefined;
      return {
        ...(altText ? { altText } : {}),
        ...(caption ? { caption } : {}),
        ...(chart ? { chart } : {}),
        ...(sourceRef ? { sourceRef } : {}),
        ...(summaryText ? { summaryText } : {}),
        title,
        type: "figure",
      };
    }
    case "section_break": {
      const label = optionalText(block["label"], `${path}.label`, 160);
      return {
        ...(label ? { label } : {}),
        type: "section_break",
      };
    }
    case "sources": {
      const title = optionalText(block["title"], `${path}.title`, 160);
      const items = list(
        block["sources"] ?? block["items"],
        `${path}.sources`,
        100,
        1,
      ).map((raw, index) => {
        const item = record(raw, `${path}.items[${index}]`);
        const label = text(item["label"], `${path}.items[${index}].label`, 240);
        const reference = text(
          item["reference"],
          `${path}.items[${index}].reference`,
          1_000,
        );
        const revision = optionalText(
          item["revision"],
          `${path}.items[${index}].revision`,
          120,
        );
        const url = optionalText(
          item["url"],
          `${path}.items[${index}].url`,
          1_000,
        );
        return {
          label,
          reference,
          ...(revision ? { revision } : {}),
          ...(url ? { url } : {}),
        };
      });
      return {
        items,
        ...(title ? { title } : {}),
        type: "sources",
      };
    }
    case "callout": {
      const title = optionalText(block["title"], `${path}.title`, 160);
      const calloutText = text(block["text"], `${path}.text`, PLAN_LIMITS.text);
      const tone = block["tone"];
      if (
        tone !== undefined &&
        tone !== "info" &&
        tone !== "warning" &&
        tone !== "danger" &&
        tone !== "success" &&
        tone !== "key_finding"
      ) {
        throw new DocumentPlanError(
          `${path}.tone must be info, warning, danger, success or key_finding.`,
        );
      }
      return {
        text: calloutText,
        ...(title ? { title } : {}),
        ...(tone ? { tone } : {}),
        type: "callout",
      };
    }
    case "diagram": {
      const diagramType = block["diagramType"];
      if (
        diagramType !== "schematic" &&
        diagramType !== "layers" &&
        diagramType !== "flowchart" &&
        diagramType !== "org_chart" &&
        diagramType !== "process" &&
        diagramType !== "timeline"
      ) {
        throw new DocumentPlanError(
          `${path}.diagramType must be schematic, layers, flowchart, org_chart, process or timeline.`,
        );
      }
      const title = optionalText(
        block["title"],
        `${path}.title`,
        PLAN_LIMITS.title,
      );
      const caption = optionalText(block["caption"], `${path}.caption`, 1_000);
      const sourceRef = optionalText(
        block["sourceRef"],
        `${path}.sourceRef`,
        300,
      );
      const renderedImageDataUrl = parseSafeLogoDataUrl(
        block["renderedImageDataUrl"],
        `${path}.renderedImageDataUrl`,
      );
      const steps = list(
        block["steps"],
        `${path}.steps`,
        diagramType === "layers" ? 8 : 24,
        1,
      ).map((raw, index) => {
        const step = record(raw, `${path}.steps[${index}]`);
        const id = optionalText(step["id"], `${path}.steps[${index}].id`, 64);
        const parentId = optionalText(
          step["parentId"],
          `${path}.steps[${index}].parentId`,
          64,
        );
        const branchLabel = optionalText(
          step["branchLabel"],
          `${path}.steps[${index}].branchLabel`,
          60,
        );
        const label = text(
          step["label"],
          `${path}.steps[${index}].label`,
          diagramType === "schematic"
            ? 40
            : diagramType === "layers"
              ? 50
              : 180,
        );
        const detail = optionalText(
          step["detail"],
          `${path}.steps[${index}].detail`,
          diagramType === "layers" ? 60 : 600,
        );
        const date = optionalText(
          step["date"],
          `${path}.steps[${index}].date`,
          80,
        );
        const status = optionalText(
          step["status"],
          `${path}.steps[${index}].status`,
          80,
        );
        const stepTone = step["tone"];
        if (
          stepTone !== undefined &&
          stepTone !== "primary" &&
          stepTone !== "accent" &&
          stepTone !== "warning" &&
          stepTone !== "danger"
        ) {
          throw new DocumentPlanError(
            `${path}.steps[${index}].tone must be primary, accent, warning or danger.`,
          );
        }
        return {
          ...(diagramType === "schematic"
            ? schematicGeometry(step, `${path}.steps[${index}]`)
            : {}),
          ...(branchLabel ? { branchLabel } : {}),
          ...(date ? { date } : {}),
          ...(detail ? { detail } : {}),
          ...(id ? { id } : {}),
          label,
          ...(parentId ? { parentId } : {}),
          ...(status ? { status } : {}),
          ...(stepTone
            ? {
                tone: stepTone as NonNullable<DocumentDiagramStepV1["tone"]>,
              }
            : {}),
        };
      });
      return {
        ...(caption ? { caption } : {}),
        diagramType,
        ...(renderedImageDataUrl ? { renderedImageDataUrl } : {}),
        ...(sourceRef ? { sourceRef } : {}),
        steps,
        ...(title ? { title } : {}),
        type: "diagram",
      };
    }
    case "image": {
      const parsed = slideImage(block, path);
      const altText = optionalText(block["altText"], `${path}.altText`, 1_000);
      const sourceRef = optionalText(
        block["sourceRef"],
        `${path}.sourceRef`,
        300,
      );
      return {
        ...(altText ? { altText } : {}),
        base64: parsed.base64,
        ...(parsed.caption ? { caption: parsed.caption } : {}),
        dataUrl: parsed.dataUrl,
        mediaType: parsed.mediaType,
        ...(sourceRef ? { sourceRef } : {}),
        type: "image",
      };
    }
    case "card_grid": {
      const title = optionalText(
        block["title"],
        `${path}.title`,
        PLAN_LIMITS.title,
      );
      const rawCols = block["columns"];
      const columns = rawCols === 3 ? 3 : rawCols === 2 ? 2 : undefined;
      const cards = list(block["cards"], `${path}.cards`, 12, 1).map(
        (entry, idx) => {
          const rec = record(entry, `${path}.cards[${idx}]`);
          const cardTitle = text(
            rec["title"],
            `${path}.cards[${idx}].title`,
            160,
          );
          const badge = optionalText(
            rec["badge"],
            `${path}.cards[${idx}].badge`,
            60,
          );
          const subtitle = optionalText(
            rec["subtitle"],
            `${path}.cards[${idx}].subtitle`,
            180,
          );
          const body = optionalText(
            rec["body"],
            `${path}.cards[${idx}].body`,
            1_500,
          );
          const bullets =
            rec["bullets"] !== undefined
              ? textList(
                  rec["bullets"],
                  `${path}.cards[${idx}].bullets`,
                  0,
                  12,
                  300,
                )
              : undefined;
          const rawTone = rec["tone"];
          const tone: DocumentToneV1 | undefined =
            rawTone === "primary" ||
            rawTone === "accent" ||
            rawTone === "success" ||
            rawTone === "warning" ||
            rawTone === "danger" ||
            rawTone === "muted"
              ? rawTone
              : undefined;
          return {
            ...(badge ? { badge } : {}),
            ...(body ? { body } : {}),
            ...(bullets?.length ? { bullets } : {}),
            ...(subtitle ? { subtitle } : {}),
            title: cardTitle,
            ...(tone ? { tone } : {}),
          };
        },
      );
      return {
        cards,
        ...(columns ? { columns } : {}),
        ...(title ? { title } : {}),
        type: "card_grid",
      };
    }
    case "allocation_bar": {
      const title = optionalText(
        block["title"],
        `${path}.title`,
        PLAN_LIMITS.title,
      );
      const subtitle = optionalText(block["subtitle"], `${path}.subtitle`, 300);
      const variant =
        block["variant"] === "horizontal" ? "horizontal" : "segmented";
      const items = list(block["items"], `${path}.items`, 10, 1).map(
        (entry, idx) => {
          const rec = record(entry, `${path}.items[${idx}]`);
          const label = text(rec["label"], `${path}.items[${idx}].label`, 120);
          const val = rec["value"];
          if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
            throw new DocumentPlanError(
              `${path}.items[${idx}].value must be a non-negative number.`,
            );
          }
          const displayValue = optionalText(
            rec["displayValue"],
            `${path}.items[${idx}].displayValue`,
            80,
          );
          const detail = optionalText(
            rec["detail"],
            `${path}.items[${idx}].detail`,
            200,
          );
          const rawTone = rec["tone"];
          const tone: DocumentToneV1 | undefined =
            rawTone === "primary" ||
            rawTone === "accent" ||
            rawTone === "success" ||
            rawTone === "warning" ||
            rawTone === "danger" ||
            rawTone === "muted"
              ? rawTone
              : undefined;
          return {
            ...(detail ? { detail } : {}),
            ...(displayValue ? { displayValue } : {}),
            label,
            ...(tone ? { tone } : {}),
            value: val,
          };
        },
      );
      return {
        items,
        ...(subtitle ? { subtitle } : {}),
        ...(title ? { title } : {}),
        type: "allocation_bar",
        variant,
      };
    }
    case "checklist": {
      const title = optionalText(
        block["title"],
        `${path}.title`,
        PLAN_LIMITS.title,
      );
      const subtitle = optionalText(block["subtitle"], `${path}.subtitle`, 300);
      const items = list(block["items"], `${path}.items`, 40, 1).map(
        (entry, idx) => {
          const rec = record(entry, `${path}.items[${idx}]`);
          const itemText = text(rec["text"], `${path}.items[${idx}].text`, 500);
          const detail = optionalText(
            rec["detail"],
            `${path}.items[${idx}].detail`,
            300,
          );
          const tag = optionalText(rec["tag"], `${path}.items[${idx}].tag`, 48);
          const checked = rec["checked"] === true ? true : undefined;
          return {
            ...(checked ? { checked } : {}),
            ...(detail ? { detail } : {}),
            ...(tag ? { tag } : {}),
            text: itemText,
          };
        },
      );
      return {
        items,
        ...(subtitle ? { subtitle } : {}),
        ...(title ? { title } : {}),
        type: "checklist",
      };
    }
    case "code_block": {
      const code = text(block["code"], `${path}.code`, 8_000);
      const title = optionalText(
        block["title"],
        `${path}.title`,
        PLAN_LIMITS.title,
      );
      const language = optionalText(block["language"], `${path}.language`, 40);
      const theme = block["theme"] === "light" ? "light" : "dark";
      return {
        code,
        ...(language ? { language } : {}),
        theme,
        ...(title ? { title } : {}),
        type: "code_block",
      };
    }
    case "numbered_steps": {
      const title = optionalText(
        block["title"],
        `${path}.title`,
        PLAN_LIMITS.title,
      );
      const steps = list(block["steps"], `${path}.steps`, 20, 1).map(
        (entry, idx) => {
          const rec = record(entry, `${path}.steps[${idx}]`);
          const label = text(rec["label"], `${path}.steps[${idx}].label`, 180);
          const detail = optionalText(
            rec["detail"],
            `${path}.steps[${idx}].detail`,
            600,
          );
          const badge = optionalText(
            rec["badge"],
            `${path}.steps[${idx}].badge`,
            24,
          );
          return {
            ...(badge ? { badge } : {}),
            ...(detail ? { detail } : {}),
            label,
          };
        },
      );
      return {
        steps,
        ...(title ? { title } : {}),
        type: "numbered_steps",
      };
    }
    case "architecture_layers": {
      const title = optionalText(
        block["title"],
        `${path}.title`,
        PLAN_LIMITS.title,
      );
      const caption = optionalText(block["caption"], `${path}.caption`, 400);
      const layers = list(block["layers"], `${path}.layers`, 10, 1).map(
        (layerEntry, lIdx) => {
          const lRec = record(layerEntry, `${path}.layers[${lIdx}]`);
          const lTitle = optionalText(
            lRec["title"],
            `${path}.layers[${lIdx}].title`,
            120,
          );
          const rawLayerTone = lRec["tone"];
          const lTone: DocumentToneV1 | undefined =
            rawLayerTone === "primary" ||
            rawLayerTone === "accent" ||
            rawLayerTone === "success" ||
            rawLayerTone === "warning" ||
            rawLayerTone === "danger" ||
            rawLayerTone === "muted"
              ? rawLayerTone
              : undefined;
          const nodes = list(
            lRec["nodes"],
            `${path}.layers[${lIdx}].nodes`,
            6,
            1,
          ).map((nodeEntry, nIdx) => {
            const nRec = record(
              nodeEntry,
              `${path}.layers[${lIdx}].nodes[${nIdx}]`,
            );
            const nTitle = text(
              nRec["title"],
              `${path}.layers[${lIdx}].nodes[${nIdx}].title`,
              140,
            );
            const nSub = optionalText(
              nRec["subtitle"],
              `${path}.layers[${lIdx}].nodes[${nIdx}].subtitle`,
              260,
            );
            const rawNodeTone = nRec["tone"];
            const nTone: DocumentToneV1 | undefined =
              rawNodeTone === "primary" ||
              rawNodeTone === "accent" ||
              rawNodeTone === "success" ||
              rawNodeTone === "warning" ||
              rawNodeTone === "danger" ||
              rawNodeTone === "muted"
                ? rawNodeTone
                : undefined;
            return {
              ...(nSub ? { subtitle: nSub } : {}),
              title: nTitle,
              ...(nTone ? { tone: nTone } : {}),
            };
          });
          return {
            nodes,
            ...(lTitle ? { title: lTitle } : {}),
            ...(lTone ? { tone: lTone } : {}),
          };
        },
      );
      return {
        ...(caption ? { caption } : {}),
        layers,
        ...(title ? { title } : {}),
        type: "architecture_layers",
      };
    }
    case "appendix": {
      const title = text(block["title"], `${path}.title`, PLAN_LIMITS.title);
      const nested = list(block["blocks"], `${path}.blocks`, 80, 1).map(
        (entry, index) => {
          const rec = record(entry, `${path}.blocks[${index}]`);
          if (rec["type"] === "appendix") {
            throw new DocumentPlanError(
              `${path}.blocks[${index}]: nested appendices are not allowed.`,
            );
          }
          return documentBlock(rec, `${path}.blocks[${index}]`);
        },
      );
      return {
        blocks: nested,
        title,
        type: "appendix",
      };
    }
    default:
      throw new DocumentPlanError(
        `${path}.type must be heading, paragraph, quote, bullets, numbered, table, metrics, figure, section_break, sources, callout, diagram, image or appendix.`,
      );
  }
}

function slidePlan(value: unknown, path: string): SlidePlanV1 {
  const slide = record(value, path);
  const layout = optionalSlideLayout(slide["layout"], `${path}.layout`);
  const subtitle = optionalText(
    slide["subtitle"],
    `${path}.subtitle`,
    PLAN_LIMITS.title,
  );
  const body = optionalText(slide["body"], `${path}.body`, PLAN_LIMITS.text);
  const notes = optionalText(slide["notes"], `${path}.notes`, PLAN_LIMITS.text);
  const bullets =
    slide["bullets"] === undefined
      ? undefined
      : textList(slide["bullets"], `${path}.bullets`, 0);
  const rightBody = optionalText(
    slide["rightBody"],
    `${path}.rightBody`,
    PLAN_LIMITS.text,
  );
  const rightBullets =
    slide["rightBullets"] === undefined
      ? undefined
      : textList(slide["rightBullets"], `${path}.rightBullets`, 0);
  const tablePlan =
    slide["table"] === undefined
      ? undefined
      : table(record(slide["table"], `${path}.table`), `${path}.table`);
  const chart =
    slide["chart"] === undefined
      ? undefined
      : chartPlan(slide["chart"], `${path}.chart`);
  const metrics =
    slide["metrics"] === undefined
      ? undefined
      : slideMetrics(slide["metrics"], `${path}.metrics`);
  const comparison =
    slide["comparison"] === undefined
      ? undefined
      : slideComparison(slide["comparison"], `${path}.comparison`);
  const image =
    slide["image"] === undefined
      ? undefined
      : slideImage(slide["image"], `${path}.image`);
  const steps =
    slide["steps"] === undefined
      ? undefined
      : list(slide["steps"], `${path}.steps`, 12, 1).map((item, idx) => {
          const step = record(item, `${path}.steps[${idx}]`);
          const label = text(step["label"], `${path}.steps[${idx}].label`, 160);
          const detail = optionalText(
            step["detail"],
            `${path}.steps[${idx}].detail`,
            400,
          );
          const date = optionalText(
            step["date"],
            `${path}.steps[${idx}].date`,
            80,
          );
          return {
            ...(date ? { date } : {}),
            ...(detail ? { detail } : {}),
            label,
          };
        });

  const classicParts = [
    body,
    bullets?.length ? bullets : undefined,
    tablePlan,
    chart,
    image,
  ].filter(Boolean);
  if (!layout && classicParts.length > 2)
    throw new DocumentPlanError(
      `${path} has too much on one slide; use at most two of body, bullets, table, chart and image.`,
    );
  if (layout && classicParts.length > 3)
    throw new DocumentPlanError(
      `${path} has too many content blocks on one slide.`,
    );
  return {
    ...(body ? { body } : {}),
    ...(bullets?.length ? { bullets } : {}),
    ...(chart ? { chart } : {}),
    ...(comparison ? { comparison } : {}),
    ...(image ? { image } : {}),
    ...(layout ? { layout } : {}),
    ...(metrics?.length ? { metrics } : {}),
    ...(notes ? { notes } : {}),
    ...(rightBody ? { rightBody } : {}),
    ...(rightBullets?.length ? { rightBullets } : {}),
    ...(steps?.length ? { steps } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(tablePlan ? { table: tablePlan } : {}),
    title: text(slide["title"], `${path}.title`, PLAN_LIMITS.title),
  };
}

function slideMetrics(value: unknown, path: string): SlideMetricCardV1[] {
  return list(value, path, PLAN_LIMITS.metricCards, 1).map((item, index) => {
    const entry = record(item, `${path}[${index}]`);
    const delta = optionalText(entry["delta"], `${path}[${index}].delta`, 80);
    return {
      ...(delta ? { delta } : {}),
      label: text(entry["label"], `${path}[${index}].label`, 160),
      value: text(entry["value"], `${path}[${index}].value`, 80),
    };
  });
}

function slideComparison(value: unknown, path: string): SlideComparisonV1 {
  const entry = record(value, path);
  return {
    left: comparisonColumn(entry["left"], `${path}.left`),
    right: comparisonColumn(entry["right"], `${path}.right`),
  };
}

function comparisonColumn(
  value: unknown,
  path: string,
): SlideComparisonColumnV1 {
  const entry = record(value, path);
  const heading = text(entry["heading"], `${path}.heading`, 200);
  const body = optionalText(entry["body"], `${path}.body`, PLAN_LIMITS.text);
  const bullets =
    entry["bullets"] === undefined
      ? undefined
      : textList(entry["bullets"], `${path}.bullets`, 0, 12);
  if (!body && !bullets?.length)
    throw new DocumentPlanError(
      `${path} needs body text or at least one bullet.`,
    );
  return {
    ...(body ? { body } : {}),
    ...(bullets?.length ? { bullets } : {}),
    heading,
  };
}

/** Checks a picture given as PNG or JPEG data. */
export function slideImage(value: unknown, path: string): SlideImageV1 {
  const entry = record(value, path);
  const rawDataUrl =
    entry["dataUrl"] === undefined
      ? undefined
      : text(entry["dataUrl"], `${path}.dataUrl`, 7_500_000);
  const rawBase64 =
    entry["base64"] === undefined
      ? undefined
      : text(entry["base64"], `${path}.base64`, 7_500_000);
  const rawMediaType = entry["mediaType"];
  const caption = optionalText(
    entry["caption"],
    `${path}.caption`,
    PLAN_LIMITS.title,
  );

  if (!rawDataUrl && !rawBase64)
    throw new DocumentPlanError(`${path} needs dataUrl or base64 image data.`);
  if (
    rawMediaType !== undefined &&
    rawMediaType !== "image/png" &&
    rawMediaType !== "image/jpeg"
  ) {
    throw new DocumentPlanError(
      `${path}.mediaType must be "image/png" or "image/jpeg".`,
    );
  }

  let mediaType: "image/jpeg" | "image/png" | undefined = rawMediaType;
  let cleanBase64: string;
  if (rawDataUrl) {
    const match =
      /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=\s]+)$/u.exec(
        rawDataUrl.trim(),
      );
    if (!match) {
      throw new DocumentPlanError(
        `${path}.dataUrl must be a base64 PNG or JPEG data URL.`,
      );
    }
    const urlType = match[1] as "image/jpeg" | "image/png";
    if (mediaType && mediaType !== urlType) {
      throw new DocumentPlanError(
        `${path}.mediaType does not match dataUrl media type.`,
      );
    }
    mediaType = urlType;
    cleanBase64 = match[2]!.replace(/\s+/gu, "");
  } else {
    cleanBase64 = rawBase64!.replace(/\s+/gu, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(cleanBase64)) {
      throw new DocumentPlanError(`${path}.base64 must be valid base64.`);
    }
  }

  const decoded = Buffer.from(cleanBase64, "base64");
  if (decoded.byteLength < 8)
    throw new DocumentPlanError(`${path} image data is empty or corrupt.`);
  if (decoded.byteLength > PLAN_LIMITS.imageBytes) {
    throw new DocumentPlanError(
      `${path} exceeds the 5 MB embedded image size limit.`,
    );
  }

  const isPng = PNG_MAGIC.every((byte, idx) => decoded[idx] === byte);
  const isJpeg =
    decoded[0] === 0xff && decoded[1] === 0xd8 && decoded[2] === 0xff;
  if (!isPng && !isJpeg) {
    throw new DocumentPlanError(`${path} must be a valid PNG or JPEG image.`);
  }
  const detected: "image/jpeg" | "image/png" = isPng
    ? "image/png"
    : "image/jpeg";
  if (mediaType && mediaType !== detected) {
    throw new DocumentPlanError(
      `${path} image bytes do not match ${mediaType}.`,
    );
  }
  const resolvedMediaType = mediaType ?? detected;
  return {
    base64: cleanBase64,
    ...(caption ? { caption } : {}),
    dataUrl: `data:${resolvedMediaType};base64,${cleanBase64}`,
    mediaType: resolvedMediaType,
  };
}

function sheetPlan(value: unknown, path: string): SheetPlanV1 {
  const sheet = record(value, path);
  const name = text(sheet["name"], `${path}.name`, 31);
  if (/[\\/?*[\]:]/u.test(name) || /^'|'$/u.test(name))
    throw new DocumentPlanError(
      `${path}.name cannot contain \\ / ? * [ ] : or edge quotes.`,
    );
  const columns = textList(
    sheet["columns"],
    `${path}.columns`,
    1,
    PLAN_LIMITS.columns,
    PLAN_LIMITS.title,
  );
  const rows = list(sheet["rows"], `${path}.rows`, PLAN_LIMITS.rows, 0).map(
    (row, rowIndex) =>
      list(row, `${path}.rows[${rowIndex}]`, PLAN_LIMITS.columns, 0).map(
        (cell, cellIndex) =>
          cellInput(cell, `${path}.rows[${rowIndex}][${cellIndex}]`),
      ),
  );
  const widths =
    sheet["columnWidths"] === undefined
      ? undefined
      : list(
          sheet["columnWidths"],
          `${path}.columnWidths`,
          PLAN_LIMITS.columns,
          0,
        ).map((width, index) => {
          if (
            typeof width !== "number" ||
            !Number.isFinite(width) ||
            width < 2 ||
            width > 120
          )
            throw new DocumentPlanError(
              `${path}.columnWidths[${index}] must be between 2 and 120.`,
            );
          return width;
        });
  const formats =
    sheet["columnFormats"] === undefined
      ? undefined
      : list(
          sheet["columnFormats"],
          `${path}.columnFormats`,
          columns.length,
          0,
        ).map((format, index) => {
          if (
            typeof format !== "string" ||
            (!COLUMN_FORMATS.includes(format as ColumnFormatV1) &&
              !(
                typeof format === "string" &&
                format.startsWith("currency_") &&
                isCurrency(format.slice(9).toUpperCase())
              ))
          ) {
            throw new DocumentPlanError(
              `${path}.columnFormats[${index}] must be one of ${COLUMN_FORMATS.join(", ")}, or currency_ and a currency code such as currency_inr.`,
            );
          }
          return format as ColumnFormatV1;
        });
  const conditionalFormatting =
    sheet["conditionalFormatting"] === undefined
      ? undefined
      : list(
          sheet["conditionalFormatting"],
          `${path}.conditionalFormatting`,
          24,
          0,
        ).map((raw, idx) => {
          const rule = record(raw, `${path}.conditionalFormatting[${idx}]`);
          const range = optionalChartRange(
            rule["range"],
            `${path}.conditionalFormatting[${idx}].range`,
          );
          if (!range) {
            throw new DocumentPlanError(
              `${path}.conditionalFormatting[${idx}].range is required.`,
            );
          }
          const ruleType = rule["type"];
          if (
            ruleType !== "negative_red" &&
            ruleType !== "above_threshold" &&
            ruleType !== "below_threshold"
          ) {
            throw new DocumentPlanError(
              `${path}.conditionalFormatting[${idx}].type must be negative_red, above_threshold or below_threshold.`,
            );
          }
          const threshold =
            rule["threshold"] !== undefined
              ? Number(rule["threshold"])
              : undefined;
          if (threshold !== undefined && !Number.isFinite(threshold)) {
            throw new DocumentPlanError(
              `${path}.conditionalFormatting[${idx}].threshold must be finite.`,
            );
          }
          return {
            range,
            ...(threshold !== undefined ? { threshold } : {}),
            type: ruleType as SheetConditionalFormatV1["type"],
          };
        });
  const orientation = sheet["orientation"];
  if (
    orientation !== undefined &&
    orientation !== "portrait" &&
    orientation !== "landscape"
  ) {
    throw new DocumentPlanError(
      `${path}.orientation must be portrait or landscape.`,
    );
  }
  const chart =
    sheet["chart"] === undefined
      ? undefined
      : chartPlan(sheet["chart"], `${path}.chart`);
  return {
    ...(chart ? { chart } : {}),
    ...(formats ? { columnFormats: formats } : {}),
    ...(widths ? { columnWidths: widths } : {}),
    columns,
    ...(conditionalFormatting ? { conditionalFormatting } : {}),
    name,
    ...(orientation ? { orientation } : {}),
    rows,
  };
}

const CHART_RANGE_RE =
  /^(?:(?:'(?:[^']|'')+'|[A-Za-z0-9_]{1,31})!)?\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6}(?::\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6})?$/u;

function optionalChartRange(value: unknown, path: string): string | undefined {
  const raw = optionalText(value, path, 160);
  if (!raw) return undefined;
  if (!CHART_RANGE_RE.test(raw)) {
    throw new DocumentPlanError(
      `${path} must be a valid cell range like A2:A5 or 'Sheet'!B2:B5.`,
    );
  }
  return raw;
}

function chartPlan(value: unknown, path: string): ChartPlanV1 {
  const chart = record(value, path);
  const type = chart["type"];
  if (typeof type !== "string" || !CHART_TYPES.includes(type as ChartTypeV1))
    throw new DocumentPlanError(
      `${path}.type must be one of ${CHART_TYPES.join(", ")}.`,
    );
  const resolvedType = type as ChartTypeV1;
  const categories = textList(
    chart["categories"],
    `${path}.categories`,
    1,
    PLAN_LIMITS.chartPoints,
    PLAN_LIMITS.title,
  );
  const categoryRange = optionalChartRange(
    chart["categoryRange"],
    `${path}.categoryRange`,
  );
  const series = list(
    chart["series"],
    `${path}.series`,
    PLAN_LIMITS.chartSeries,
    1,
  ).map((entry, index) => {
    const seriesRecord = record(entry, `${path}.series[${index}]`);
    const values = list(
      seriesRecord["values"],
      `${path}.series[${index}].values`,
      PLAN_LIMITS.chartPoints,
      1,
    ).map((number, valueIndex) => {
      if (typeof number !== "number" || !Number.isFinite(number))
        throw new DocumentPlanError(
          `${path}.series[${index}].values[${valueIndex}] must be a number.`,
        );
      return number;
    });
    if (values.length !== categories.length)
      throw new DocumentPlanError(
        `${path}.series[${index}] has ${values.length} values for ${categories.length} categories.`,
      );
    const parseOptionalNumArray = (
      rawArr: unknown,
      field: string,
    ): number[] | undefined => {
      if (rawArr === undefined) return undefined;
      const arr = list(
        rawArr,
        `${path}.series[${index}].${field}`,
        PLAN_LIMITS.chartPoints,
        1,
      ).map((num, i) => {
        if (typeof num !== "number" || !Number.isFinite(num)) {
          throw new DocumentPlanError(
            `${path}.series[${index}].${field}[${i}] must be a number.`,
          );
        }
        return num;
      });
      if (arr.length !== categories.length) {
        throw new DocumentPlanError(
          `${path}.series[${index}].${field} must have ${categories.length} items.`,
        );
      }
      return arr;
    };
    const startValues = parseOptionalNumArray(
      seriesRecord["startValues"],
      "startValues",
    );
    const xValues = parseOptionalNumArray(seriesRecord["xValues"], "xValues");
    const color = optionalText(
      seriesRecord["color"],
      `${path}.series[${index}].color`,
      32,
    );
    const valuesRange = optionalChartRange(
      seriesRecord["valuesRange"],
      `${path}.series[${index}].valuesRange`,
    );
    const nameRef = optionalChartRange(
      seriesRecord["nameRef"],
      `${path}.series[${index}].nameRef`,
    );
    return {
      ...(color ? { color } : {}),
      name: text(
        seriesRecord["name"],
        `${path}.series[${index}].name`,
        PLAN_LIMITS.title,
      ),
      ...(nameRef ? { nameRef } : {}),
      ...(startValues ? { startValues } : {}),
      values,
      ...(valuesRange ? { valuesRange } : {}),
      ...(xValues ? { xValues } : {}),
    };
  });
  if (
    (resolvedType === "pie" || resolvedType === "donut") &&
    series.length !== 1
  )
    throw new DocumentPlanError(
      `${path}: a ${resolvedType} chart has exactly one series.`,
    );
  const title = optionalText(
    chart["title"],
    `${path}.title`,
    PLAN_LIMITS.title,
  );
  const altText = optionalText(chart["altText"], `${path}.altText`, 1_000);
  const currency = optionalText(chart["currency"], `${path}.currency`, 16);
  const unit = optionalText(chart["unit"], `${path}.unit`, 40);
  const xAxisLabel = optionalText(
    chart["xAxisLabel"],
    `${path}.xAxisLabel`,
    120,
  );
  const yAxisLabel = optionalText(
    chart["yAxisLabel"],
    `${path}.yAxisLabel`,
    120,
  );
  const sourceRef = optionalText(chart["sourceRef"], `${path}.sourceRef`, 300);
  const annotations =
    chart["annotations"] === undefined
      ? undefined
      : list(chart["annotations"], `${path}.annotations`, 16, 0).map(
          (item, idx) => {
            const ann = record(item, `${path}.annotations[${idx}]`);
            const label = text(
              ann["label"],
              `${path}.annotations[${idx}].label`,
              160,
            );
            const category = optionalText(
              ann["category"],
              `${path}.annotations[${idx}].category`,
              120,
            );
            const val =
              typeof ann["value"] === "number" && Number.isFinite(ann["value"])
                ? ann["value"]
                : undefined;
            return {
              ...(category ? { category } : {}),
              label,
              ...(val !== undefined ? { value: val } : {}),
            };
          },
        );
  const rawGoalLine = chart["goalLine"];
  let goalLine: ChartGoalLineV1 | undefined;
  if (rawGoalLine !== undefined && rawGoalLine !== null) {
    const gl = record(rawGoalLine, `${path}.goalLine`);
    const glValue = gl["value"];
    if (typeof glValue !== "number" || !Number.isFinite(glValue)) {
      throw new DocumentPlanError(`${path}.goalLine.value must be a number.`);
    }
    const glLabel = text(gl["label"], `${path}.goalLine.label`, 120);
    const glColor = optionalText(gl["color"], `${path}.goalLine.color`, 32);
    goalLine = {
      ...(glColor ? { color: glColor } : {}),
      label: glLabel,
      value: glValue,
    };
  }
  const showLegend =
    typeof chart["showLegend"] === "boolean" ? chart["showLegend"] : undefined;
  return {
    ...(altText ? { altText } : {}),
    ...(annotations?.length ? { annotations } : {}),
    categories,
    ...(categoryRange ? { categoryRange } : {}),
    ...(currency ? { currency } : {}),
    ...(goalLine ? { goalLine } : {}),
    series,
    ...(showLegend !== undefined ? { showLegend } : {}),
    ...(sourceRef ? { sourceRef } : {}),
    ...(title ? { title } : {}),
    type: resolvedType,
    ...(unit ? { unit } : {}),
    ...(xAxisLabel ? { xAxisLabel } : {}),
    ...(yAxisLabel ? { yAxisLabel } : {}),
  };
}

function table(value: Record<string, unknown>, path: string): TablePlanV1 {
  const columns = textList(
    value["columns"],
    `${path}.columns`,
    1,
    PLAN_LIMITS.columns,
    PLAN_LIMITS.title,
  );
  const rows = list(value["rows"], `${path}.rows`, PLAN_LIMITS.rows, 0).map(
    (row, index) => {
      const cells = list(row, `${path}.rows[${index}]`, columns.length, 0).map(
        (cell, cellIndex) =>
          cell === null || cell === undefined
            ? ""
            : typeof cell === "number" || typeof cell === "boolean"
              ? String(cell)
              : text(
                  cell,
                  `${path}.rows[${index}][${cellIndex}]`,
                  PLAN_LIMITS.cellText,
                  true,
                ),
      );
      return [
        ...cells,
        ...Array<string>(columns.length - cells.length).fill(""),
      ];
    },
  );
  return { columns, rows };
}

function cellInput(value: unknown, path: string): CellInputV1 {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new DocumentPlanError(`${path} must be a finite number.`);
    return value;
  }
  if (typeof value === "string")
    return text(value, path, PLAN_LIMITS.cellText, true);
  throw new DocumentPlanError(
    `${path} must be text, a number, true/false or empty.`,
  );
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new DocumentPlanError(`${path} must be an object.`);
  return value as Record<string, unknown>;
}

function schematicGeometry(
  step: Record<string, unknown>,
  path: string,
): Pick<DocumentDiagramStepV1, "bounds" | "shape"> {
  const shape = step["shape"] ?? "box";
  if (
    shape !== "box" &&
    shape !== "ellipse" &&
    shape !== "line" &&
    shape !== "arrow" &&
    shape !== "dimension"
  ) {
    throw new DocumentPlanError(
      `${path}.shape must be box, ellipse, line, arrow or dimension.`,
    );
  }
  const coords = list(step["bounds"], `${path}.bounds`, 4, 4);
  const coordinate = (index: number) => {
    const value = coords[index];
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > (index % 2 ? 450 : 800)
    ) {
      throw new DocumentPlanError(
        `${path}.bounds must be [x1,y1,x2,y2] within an 800 × 450 canvas.`,
      );
    }
    return value;
  };
  const x = coordinate(0),
    y = coordinate(1),
    endX = coordinate(2),
    endY = coordinate(3);
  if (shape === "box" || shape === "ellipse") {
    if (endX <= x || endY <= y)
      throw new DocumentPlanError(
        `${path}.bounds needs top-left and bottom-right corners.`,
      );
  } else if (x === endX && y === endY) {
    throw new DocumentPlanError(`${path}.bounds needs two distinct endpoints.`);
  }
  return { shape, bounds: [x, y, endX, endY] };
}

function list(
  value: unknown,
  path: string,
  maximum: number,
  minimum: number,
): unknown[] {
  if (!Array.isArray(value))
    throw new DocumentPlanError(`${path} must be a list.`);
  if (value.length < minimum)
    throw new DocumentPlanError(
      `${path} needs at least ${minimum} item${minimum === 1 ? "" : "s"}.`,
    );
  if (value.length > maximum)
    throw new DocumentPlanError(`${path} has more than ${maximum} items.`);
  return value;
}

function textList(
  value: unknown,
  path: string,
  minimum = 1,
  maximum: number = PLAN_LIMITS.items,
  length: number = PLAN_LIMITS.text,
): string[] {
  return list(value, path, maximum, minimum).map((item, index) =>
    text(item, `${path}[${index}]`, length),
  );
}

function text(
  value: unknown,
  path: string,
  maximum: number,
  allowEmpty = false,
): string {
  if (typeof value !== "string")
    throw new DocumentPlanError(`${path} must be text.`);
  // Control characters other than tab and line breaks cannot go into XML.
  const cleaned = [...value]
    .filter((character) => {
      const code = character.codePointAt(0)!;
      return (
        code === 9 ||
        code === 10 ||
        code === 13 ||
        (code >= 32 && code !== 0xfffe && code !== 0xffff)
      );
    })
    .join("");
  if (!allowEmpty && !cleaned.trim())
    throw new DocumentPlanError(`${path} cannot be empty.`);
  if (cleaned.length > maximum)
    throw new DocumentPlanError(
      `${path} is longer than ${maximum} characters.`,
    );
  return cleaned;
}

function optionalText(
  value: unknown,
  path: string,
  maximum: number,
): string | undefined {
  return value === undefined || value === null || value === ""
    ? undefined
    : text(value, path, maximum);
}
