import {
  parseDocumentPlan,
  type ChartPlanV1,
  type ChartSeriesPlanV1,
  type DocumentBlockV1,
  type DocumentBrandProfileV1,
  type DocumentCoverPageV1,
  type DocumentMetricItemV1,
  type DocumentPaletteNameV1,
  type DocumentSourceItemV1,
  type EditorialBriefV1,
  type PresentationThemeV1,
  type SlidePlanV1,
} from "./plan.js";

export type ChartIntentV1 =
  | "category_comparison"
  | "part_to_whole"
  | "process"
  | "relationship"
  | "time_series";

export interface RecommendChartInputV1 {
  readonly altText?: string;
  readonly categories: readonly string[];
  readonly currency?: string;
  readonly hasStartValues?: boolean;
  readonly intent: ChartIntentV1;
  readonly series: readonly ChartSeriesPlanV1[];
  readonly sortDescending?: boolean;
  readonly title?: string;
  readonly unit?: string;
}

export interface ChartRecommendationResultV1 {
  readonly chart: ChartPlanV1;
  readonly rationale: string;
  readonly warnings: readonly string[];
}

/** Deterministically selects an accessible chart type and labels for the requested analytical intent. */
export function recommendChartTypeV1(
  input: RecommendChartInputV1,
): ChartRecommendationResultV1 {
  const warnings: string[] = [];
  if (!input.title?.trim()) {
    warnings.push("Chart title is missing; add a clear takeaway title.");
  }
  if (!input.currency?.trim() && !input.unit?.trim()) {
    warnings.push("Chart unit or currency is missing; verify axis units.");
  }

  let categories = [...input.categories];
  let series = input.series.map((entry) => ({
    ...entry,
    values: [...entry.values],
  }));
  let type: ChartPlanV1["type"] = "bar";
  let rationale = "Vertical bars compare a small set of categories.";

  if (input.intent === "category_comparison") {
    const shouldSort = input.sortDescending !== false && categories.length > 1;
    if (shouldSort && series[0]) {
      const order = categories
        .map((_, idx) => idx)
        .sort(
          (a, b) => (series[0]!.values[b] ?? 0) - (series[0]!.values[a] ?? 0),
        );
      categories = order.map((idx) => categories[idx]!);
      series = series.map((entry) => ({
        ...entry,
        values: order.map((idx) => entry.values[idx] ?? 0),
      }));
    }
    const maxLabelLen = Math.max(0, ...categories.map((c) => c.length));
    if (categories.length > 5 || maxLabelLen > 16) {
      type = "horizontal_bar";
      rationale =
        "Horizontal sorted bars keep longer or more numerous category labels readable.";
    } else {
      type = "bar";
      rationale =
        "Sorted vertical bars compare up to five concise categories cleanly.";
    }
  } else if (input.intent === "time_series") {
    type = "line";
    rationale = "Lines emphasise trend and direction across ordered periods.";
  } else if (input.intent === "relationship") {
    type = "scatter";
    rationale =
      "Scatter plots show correlation and outliers between paired metrics.";
  } else if (input.intent === "process") {
    if (input.hasStartValues) {
      type = "gantt";
      rationale = "Gantt bars display start times and durations across stages.";
    } else {
      type = "timeline";
      rationale = "A timeline shows ordered milestones and progression.";
    }
  } else if (input.intent === "part_to_whole") {
    if (categories.length <= 6 && series.length === 1) {
      type = "donut";
      rationale =
        "A single-series donut highlights proportional share across six or fewer slices.";
    } else {
      type = "horizontal_bar";
      rationale =
        "Horizontal bars remain easier to compare accurately than crowded pie slices.";
    }
  }

  const autoAltText =
    input.altText?.trim() ||
    `${input.title ? `${input.title}: ` : ""}${type.replaceAll("_", " ")} chart showing ${series.map((s) => s.name).join(", ")} across ${categories.join(", ")}${input.currency ? ` in ${input.currency}` : input.unit ? ` in ${input.unit}` : ""}.`;

  const chart: ChartPlanV1 = {
    altText: autoAltText,
    categories,
    ...(input.currency ? { currency: input.currency } : {}),
    series,
    ...(input.title ? { title: input.title } : {}),
    type,
    ...(input.unit ? { unit: input.unit } : {}),
  };

  return { chart, rationale, warnings };
}

export interface DecisionBriefTemplateInputV1 {
  readonly brandProfile?: DocumentBrandProfileV1;
  readonly chart?: RecommendChartInputV1;
  readonly coverPage?: DocumentCoverPageV1;
  readonly editorialBrief?: EditorialBriefV1;
  readonly evidenceSummary?: string;
  readonly metrics?: readonly DocumentMetricItemV1[];
  readonly nextActions: readonly {
    readonly action: string;
    readonly owner: string;
    readonly targetDate: string;
  }[];
  readonly palette?: DocumentPaletteNameV1;
  readonly recommendation: string;
  readonly risks: readonly string[];
  readonly sources?: readonly DocumentSourceItemV1[];
  readonly subtitle?: string;
  readonly supportingTable?: {
    readonly columns: readonly string[];
    readonly rows: readonly (readonly string[])[];
  };
  readonly title: string;
}

/** Builds a validated decision brief opening with recommendation, evidence, risks, and next actions. */
export function buildDecisionBriefPlanV1(
  input: DecisionBriefTemplateInputV1,
): Extract<
  ReturnType<typeof parseDocumentPlan>,
  { readonly kind: "document" }
> {
  const blocks: DocumentBlockV1[] = [
    { level: 2, text: "Recommendation", type: "heading" },
    {
      text: input.recommendation,
      title: "Decision summary",
      tone: "key_finding",
      type: "callout",
    },
    { level: 2, text: "Evidence", type: "heading" },
  ];

  if (input.evidenceSummary?.trim()) {
    blocks.push({ text: input.evidenceSummary.trim(), type: "paragraph" });
  }
  if (input.metrics?.length) {
    blocks.push({ items: input.metrics, type: "metrics" });
  }
  if (input.chart) {
    const rec = recommendChartTypeV1(input.chart);
    blocks.push({
      altText: rec.chart.altText,
      caption: rec.chart.title ?? "Supporting chart",
      chart: rec.chart,
      summaryText: rec.rationale,
      title: rec.chart.title ?? "Evidence chart",
      type: "figure",
    });
  }
  if (input.supportingTable) {
    blocks.push({
      columns: input.supportingTable.columns,
      rows: input.supportingTable.rows,
      type: "table",
    });
  }
  if (input.sources?.length) {
    blocks.push({
      items: input.sources,
      title: "Sources",
      type: "sources",
    });
  }

  blocks.push({ level: 2, text: "Risks", type: "heading" });
  if (input.risks.length > 0) {
    blocks.push({
      text: input.risks[0]!,
      title: "Key risk to monitor",
      tone: "warning",
      type: "callout",
    });
    if (input.risks.length > 1) {
      blocks.push({ items: input.risks.slice(1), type: "bullets" });
    }
  } else {
    blocks.push({
      text: "No critical risks identified in the supplied evidence.",
      type: "paragraph",
    });
  }

  blocks.push({ level: 2, text: "Next actions", type: "heading" });
  blocks.push({
    columns: ["Action", "Owner", "Target date"],
    rows: input.nextActions.map((row) => [
      row.action,
      row.owner,
      row.targetDate,
    ]),
    type: "table",
  });

  const parsed = parseDocumentPlan({
    blocks,
    ...(input.brandProfile ? { brandProfile: input.brandProfile } : {}),
    ...(input.coverPage ? { coverPage: input.coverPage } : {}),
    ...(input.editorialBrief ? { editorialBrief: input.editorialBrief } : {}),
    includeTableOfContents: false,
    kind: "document",
    ...(input.palette ? { palette: input.palette } : {}),
    ...(input.subtitle ? { subtitle: input.subtitle } : {}),
    template: "decision_brief",
    title: input.title,
  });
  return parsed as Extract<typeof parsed, { readonly kind: "document" }>;
}

export interface ClientDeckTemplateInputV1 {
  readonly appendixSlides?: readonly {
    readonly body?: string;
    readonly table?: {
      readonly columns: readonly string[];
      readonly rows: readonly (readonly string[])[];
    };
    readonly title: string;
  }[];
  readonly brandProfile?: DocumentBrandProfileV1;
  readonly decisionSlide: {
    readonly bullets: readonly string[];
    readonly takeaway: string;
  };
  readonly editorialBrief?: EditorialBriefV1;
  readonly evidenceSlides: readonly {
    readonly chart?: RecommendChartInputV1;
    readonly comparison?: {
      readonly left: {
        readonly bullets: readonly string[];
        readonly heading: string;
      };
      readonly right: {
        readonly bullets: readonly string[];
        readonly heading: string;
      };
    };
    readonly notes?: string;
    readonly takeaway: string;
  }[];
  readonly headlineTakeaway: string;
  readonly metrics?: readonly {
    readonly delta?: string;
    readonly label: string;
    readonly value: string;
  }[];
  readonly subtitle?: string;
  readonly theme?: PresentationThemeV1;
  readonly title: string;
}

/** Builds a validated client deck with one takeaway per slide plus a supporting appendix. */
export function buildClientDeckPlanV1(
  input: ClientDeckTemplateInputV1,
): Extract<
  ReturnType<typeof parseDocumentPlan>,
  { readonly kind: "presentation" }
> {
  const slides: SlidePlanV1[] = [
    {
      layout: "title",
      ...(input.subtitle ? { subtitle: input.subtitle } : {}),
      title: input.title,
    },
    input.metrics?.length
      ? {
          layout: "metric_cards",
          metrics: input.metrics.slice(0, 6),
          notes: "Executive takeaway supported by primary metrics.",
          title: input.headlineTakeaway,
        }
      : {
          bullets: [input.headlineTakeaway],
          layout: "bullets",
          title: "Executive summary",
        },
  ];

  for (const ev of input.evidenceSlides) {
    if (ev.chart) {
      const rec = recommendChartTypeV1(ev.chart);
      slides.push({
        chart: rec.chart,
        layout: "chart",
        notes: ev.notes ?? rec.rationale,
        title: ev.takeaway,
      });
    } else if (ev.comparison) {
      slides.push({
        comparison: ev.comparison,
        layout: "comparison",
        ...(ev.notes ? { notes: ev.notes } : {}),
        title: ev.takeaway,
      });
    } else {
      slides.push({
        bullets: [ev.takeaway],
        layout: "bullets",
        ...(ev.notes ? { notes: ev.notes } : {}),
        title: ev.takeaway,
      });
    }
  }

  slides.push({
    bullets: input.decisionSlide.bullets,
    layout: "bullets",
    title: input.decisionSlide.takeaway,
  });

  for (const app of input.appendixSlides ?? []) {
    slides.push({
      ...(app.body ? { body: app.body } : {}),
      layout: app.table ? "table" : "bullets",
      ...(app.table ? { table: app.table } : {}),
      title: app.title.startsWith("Appendix:")
        ? app.title
        : `Appendix: ${app.title}`,
    });
  }

  const parsed = parseDocumentPlan({
    ...(input.brandProfile ? { brandProfile: input.brandProfile } : {}),
    ...(input.editorialBrief ? { editorialBrief: input.editorialBrief } : {}),
    kind: "presentation",
    slides,
    ...(input.subtitle ? { subtitle: input.subtitle } : {}),
    theme: input.theme ?? "slate",
    title: input.title,
  });
  return parsed as Extract<typeof parsed, { readonly kind: "presentation" }>;
}

export interface AnalyticalWorkbookTemplateInputV1 {
  readonly assumptions: readonly {
    readonly key: string;
    readonly note?: string;
    readonly unit?: string;
    readonly value: number;
  }[];
  readonly brandProfile?: DocumentBrandProfileV1;
  readonly currencyFormat?: "currency_eur" | "currency_gbp" | "currency_usd";
  readonly editorialBrief?: EditorialBriefV1;
  readonly items: readonly {
    readonly hours: number;
    readonly name: string;
  }[];
  readonly rateAssumptionKey?: string;
  readonly title: string;
}

/** Builds a validated five-sheet analytical workbook separating assumptions, inputs, calculations, output, and checks. */
export function buildAnalyticalWorkbookPlanV1(
  input: AnalyticalWorkbookTemplateInputV1,
): Extract<
  ReturnType<typeof parseDocumentPlan>,
  { readonly kind: "spreadsheet" }
> {
  if (input.assumptions.length === 0) {
    throw new Error(
      "Analytical workbook requires at least one rate assumption.",
    );
  }
  const seenKeys = new Set<string>();
  for (const assumption of input.assumptions) {
    const trimmedKey = assumption.key.trim();
    if (!trimmedKey) {
      throw new Error("Assumption keys must be non-empty strings.");
    }
    const normalized = trimmedKey.toLowerCase();
    if (seenKeys.has(normalized)) {
      throw new Error(
        `Duplicate assumption key "${trimmedKey}" in analytical workbook.`,
      );
    }
    seenKeys.add(normalized);
    if (
      typeof assumption.value !== "number" ||
      !Number.isFinite(assumption.value)
    ) {
      throw new Error(`Invalid numeric value for assumption "${trimmedKey}".`);
    }
  }
  const explicitKey = input.rateAssumptionKey?.trim();
  let rateIdx: number;
  if (input.rateAssumptionKey !== undefined) {
    if (!explicitKey) {
      throw new Error(
        `rateAssumptionKey must not be empty. Available keys: ${input.assumptions.map((a) => a.key).join(", ")}.`,
      );
    }
    rateIdx = input.assumptions.findIndex((a) => a.key.trim() === explicitKey);
    if (rateIdx < 0) {
      throw new Error(
        `Unknown rate assumption key "${explicitKey}". Available keys: ${input.assumptions.map((a) => a.key).join(", ")}.`,
      );
    }
  } else if (input.assumptions.length === 1) {
    rateIdx = 0;
  } else {
    throw new Error(
      `Multiple assumptions provided without rateAssumptionKey. Specify one of: ${input.assumptions.map((a) => a.key).join(", ")}.`,
    );
  }
  const rateAssumption = input.assumptions[rateIdx]!;
  if (rateAssumption.value < 0) {
    throw new Error(
      `Rate assumption "${rateAssumption.key}" must be zero or positive (received ${rateAssumption.value}).`,
    );
  }
  for (const item of input.items) {
    if (
      typeof item.hours !== "number" ||
      !Number.isFinite(item.hours) ||
      item.hours < 0
    ) {
      throw new Error(
        `Invalid hours value for item "${item.name}" (expected a finite number >= 0).`,
      );
    }
  }
  const rateCellRef = `Assumptions!$B$${rateIdx + 2}`;
  const itemCount = input.items.length;
  const lastDataRow = itemCount + 1;
  const totalRow = itemCount + 2;
  const moneyFmt = input.currencyFormat ?? "currency_gbp";
  const currencySymbol =
    moneyFmt === "currency_usd" ? "$" : moneyFmt === "currency_eur" ? "€" : "£";

  const parsed = parseDocumentPlan({
    ...(input.brandProfile ? { brandProfile: input.brandProfile } : {}),
    ...(input.editorialBrief ? { editorialBrief: input.editorialBrief } : {}),
    kind: "spreadsheet",
    sheets: [
      {
        columnFormats: ["auto", "decimal2", "auto", "auto"],
        columns: ["Assumption", "Value", "Unit", "Note"],
        name: "Assumptions",
        rows: input.assumptions.map((a) => [
          a.key,
          a.value,
          a.unit ?? "",
          a.note ?? "",
        ]),
      },
      {
        columnFormats: ["auto", "decimal2"],
        columns: ["Item", "Hours"],
        name: "Inputs",
        rows: input.items.map((item) => [item.name, item.hours]),
      },
      {
        columnFormats: ["auto", "decimal2", moneyFmt],
        columns: ["Item", "Hours", "Cost"],
        name: "Calculations",
        rows: [
          ...input.items.map((_, idx) => {
            const rowNum = idx + 2;
            return [
              `=Inputs!A${rowNum}`,
              `=Inputs!B${rowNum}`,
              `=B${rowNum}*${rateCellRef}`,
            ];
          }),
          ["Total", `=SUM(B2:B${lastDataRow})`, `=SUM(C2:C${lastDataRow})`],
        ],
      },
      {
        chart: {
          altText: `${input.title} cost breakdown across ${input.items.map((i) => i.name).join(", ")}`,
          categories: input.items.map((i) => i.name),
          ...(itemCount > 0
            ? { categoryRange: `Calculations!$A$2:$A$${lastDataRow}` }
            : {}),
          currency: currencySymbol,
          series: [
            {
              name: "Cost",
              ...(itemCount > 0 ? { nameRef: "Calculations!$C$1" } : {}),
              values: input.items.map((i) => i.hours * rateAssumption.value),
              ...(itemCount > 0
                ? { valuesRange: `Calculations!$C$2:$C$${lastDataRow}` }
                : {}),
            },
          ],
          title: `${input.title} Cost Breakdown`,
          type: input.items.length > 5 ? "horizontal_bar" : "bar",
        },
        columnFormats: ["auto", "decimal2", moneyFmt],
        columns: ["Metric", "Hours", "Cost"],
        name: "Output",
        rows: [
          ["Total", `=Calculations!B${totalRow}`, `=Calculations!C${totalRow}`],
        ],
      },
      {
        columnFormats: ["auto", "decimal2", "decimal2", "decimal2"],
        columns: ["Check", "Calculations", "Output", "Variance"],
        name: "Checks",
        rows: [
          ["Hours match", `=Calculations!B${totalRow}`, "=Output!B2", "=B2-C2"],
          ["Cost match", `=Calculations!C${totalRow}`, "=Output!C2", "=B3-C3"],
        ],
      },
    ],
    title: input.title,
  });
  return parsed as Extract<typeof parsed, { readonly kind: "spreadsheet" }>;
}
