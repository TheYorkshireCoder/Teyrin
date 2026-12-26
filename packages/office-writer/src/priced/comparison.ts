import { currencyDecimals } from "../locale.js";
import type { DocumentBlockV1, DocumentPlanV1 } from "../plan.js";
import { buildWorkbook } from "../xlsx.js";

export type QuoteComparisonStatusV1 =
  "confirmed" | "inferred_allowance" | "unresolved_scope";

export type QuoteVatBasisV1 =
  "ex_vat" | "inc_vat" | "unspecified" | "vat_exempt";

export interface QuoteLineItemInputV1 {
  /** Exact price in major currency units (e.g. pounds/dollars). Omit or set null when unresolved. */
  readonly amountMinor?: bigint | null;
  readonly assumptionNote?: string;
  readonly id: string;
  readonly label: string;
  readonly sourceRef?: string;
  readonly status: QuoteComparisonStatusV1;
  readonly unit?: string;
}

export interface QuoteSupplierInputV1 {
  readonly id: string;
  readonly items: readonly QuoteLineItemInputV1[];
  readonly name: string;
  readonly vatBasis: QuoteVatBasisV1;
}

export interface QuoteComparisonInputV1 {
  readonly currency: string;
  /** Optional canonical scope items every supplier is expected to cover. */
  readonly expectedScopeItems?: readonly {
    readonly id: string;
    readonly label: string;
  }[];
  readonly projectTitle: string;
  readonly suppliers: readonly QuoteSupplierInputV1[];
}

export interface QuoteAssumptionEntryV1 {
  readonly amountMinor: bigint;
  readonly itemId: string;
  readonly itemLabel: string;
  readonly note: string;
  readonly supplierId: string;
  readonly supplierName: string;
}

export interface QuoteSourceIndexEntryV1 {
  readonly amountMinor: bigint;
  readonly itemId: string;
  readonly itemLabel: string;
  readonly sourceRef: string;
  readonly supplierName: string;
}

export interface QuoteExceptionEntryV1 {
  readonly kind:
    | "empty_quote"
    | "insufficient_bids"
    | "missing_scope"
    | "unit_conflict"
    | "vat_conflict";
  readonly message: string;
  readonly question: string;
  readonly supplierName: string;
}

export interface QuoteSupplierSummaryV1 {
  readonly adjustedTotalMinor: bigint | null;
  readonly confirmedTotalMinor: bigint;
  readonly inferredTotalMinor: bigint;
  readonly isEmptyQuote: boolean;
  readonly statusLabel: string;
  readonly supplierId: string;
  readonly supplierName: string;
  readonly unresolvedCount: number;
  readonly vatBasis: QuoteVatBasisV1;
}

export interface QuoteComparisonResultV1 {
  readonly assumptions: readonly QuoteAssumptionEntryV1[];
  readonly blockingReasons: readonly string[];
  readonly currency: string;
  readonly decimals: number;
  readonly draftClarificationQuestions: readonly string[];
  readonly exceptions: readonly QuoteExceptionEntryV1[];
  readonly isTie: boolean;
  readonly leaderIds: readonly string[];
  readonly projectTitle: string;
  readonly rankingBlocked: boolean;
  readonly sourceIndex: readonly QuoteSourceIndexEntryV1[];
  readonly suppliers: readonly QuoteSupplierSummaryV1[];
  readonly winningGapMinor: bigint | null;
}

function minorScale(decimals: number): bigint {
  return 10n ** BigInt(Math.max(0, decimals));
}

function currencySymbol(currency: string): string {
  switch (currency.toUpperCase()) {
    case "GBP":
      return "£";
    case "USD":
      return "$";
    case "EUR":
      return "€";
    default:
      return `${currency.toUpperCase()} `;
  }
}

export function formatMinorMoney(
  amountMinor: bigint,
  currency: string,
  decimals = currencyDecimals(currency),
): string {
  const negative = amountMinor < 0n;
  const abs = negative ? -amountMinor : amountMinor;
  const scale = minorScale(decimals);
  const whole = abs / scale;
  const frac =
    decimals > 0 ? `.${(abs % scale).toString().padStart(decimals, "0")}` : "";
  const formattedWhole = whole
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
  return `${negative ? "-" : ""}${currencySymbol(currency)}${formattedWhole}${frac}`;
}

function minorToNumber(amountMinor: bigint, decimals: number): number {
  const divisor = 10 ** Math.max(0, decimals);
  return Number(amountMinor) / divisor;
}

/**
 * Evaluates multiple supplier quotes using exact BigInt minor-unit arithmetic.
 * Missing or unresolved items are never coerced to zero, and VAT or unit
 * mismatches automatically pause ranking until clarified.
 */
export function evaluateQuoteComparison(
  input: QuoteComparisonInputV1,
): QuoteComparisonResultV1 {
  const currency = input.currency.trim().toUpperCase();
  const decimals = currencyDecimals(currency);
  const assumptions: QuoteAssumptionEntryV1[] = [];
  const sourceIndex: QuoteSourceIndexEntryV1[] = [];
  const exceptions: QuoteExceptionEntryV1[] = [];
  const blockingReasons: string[] = [];

  const vatBases = new Set(input.suppliers.map((s) => s.vatBasis));
  const hasVatConflict = vatBases.size > 1 || vatBases.has("unspecified");
  if (hasVatConflict) {
    blockingReasons.push(
      vatBases.has("unspecified")
        ? "One or more quotes do not state whether prices include or exclude VAT."
        : "Suppliers use conflicting VAT bases across quotes (for example ex-VAT vs inc-VAT).",
    );
    for (const supplier of input.suppliers) {
      if (supplier.vatBasis === "unspecified" || vatBases.size > 1) {
        exceptions.push({
          kind: "vat_conflict",
          message: `VAT basis for ${supplier.name} is "${supplier.vatBasis}".`,
          question: `Please confirm in writing whether your quoted prices are excluding VAT, including VAT (and at what rate), or VAT-exempt.`,
          supplierName: supplier.name,
        });
      }
    }
  }

  // Detect conflicting units and collect expected scope item IDs across suppliers.
  const unitsByItemId = new Map<string, Set<string>>();
  const labelByItemId = new Map<string, string>();
  const scopeCountById = new Map<string, number>();
  for (const expected of input.expectedScopeItems ?? []) {
    labelByItemId.set(expected.id, expected.label);
  }
  for (const supplier of input.suppliers) {
    const seenInSupplier = new Set<string>();
    for (const item of supplier.items) {
      labelByItemId.set(item.id, item.label);
      if (
        !seenInSupplier.has(item.id) &&
        item.status !== "unresolved_scope" &&
        item.amountMinor !== undefined &&
        item.amountMinor !== null
      ) {
        seenInSupplier.add(item.id);
        scopeCountById.set(item.id, (scopeCountById.get(item.id) ?? 0) + 1);
      }
      const normUnit = item.unit?.trim().toLowerCase();
      if (!normUnit) continue;
      const set = unitsByItemId.get(item.id) ?? new Set<string>();
      set.add(normUnit);
      unitsByItemId.set(item.id, set);
    }
  }
  const requiredScopeIds = new Set<string>(
    (input.expectedScopeItems ?? []).map((entry) => entry.id),
  );
  for (const [itemId, count] of scopeCountById) {
    if (count >= 2) requiredScopeIds.add(itemId);
  }
  let hasUnitConflict = false;
  for (const [itemId, unitSet] of unitsByItemId) {
    if (unitSet.size <= 1) continue;
    hasUnitConflict = true;
    const itemLabel = labelByItemId.get(itemId) ?? itemId;
    blockingReasons.push(
      `Scope item "${itemLabel}" uses conflicting units (${[...unitSet].join(" vs ")}).`,
    );
    for (const supplier of input.suppliers) {
      const item = supplier.items.find((entry) => entry.id === itemId);
      if (item?.unit) {
        exceptions.push({
          kind: "unit_conflict",
          message: `${supplier.name} priced "${itemLabel}" per "${item.unit}".`,
          question: `Please re-price "${itemLabel}" on a comparable basis (consistent unit or confirmed lump sum) so quotes can be compared directly.`,
          supplierName: supplier.name,
        });
      }
    }
  }

  let emptyQuoteCount = 0;
  const suppliers: QuoteSupplierSummaryV1[] = input.suppliers.map(
    (supplier) => {
      let confirmedTotalMinor = 0n;
      let inferredTotalMinor = 0n;
      let unresolvedCount = 0;
      const isEmptyQuote = supplier.items.length === 0;

      if (isEmptyQuote) {
        emptyQuoteCount += 1;
        unresolvedCount += 1;
        exceptions.push({
          kind: "empty_quote",
          message: `${supplier.name} has no extracted priced line items (empty or unreadable quote is never ranked as zero).`,
          question: `We could not extract itemised pricing from your submitted document. Please provide a readable itemised quotation covering the full scope.`,
          supplierName: supplier.name,
        });
      } else {
        const presentItemIds = new Set(supplier.items.map((item) => item.id));
        for (const expectedId of requiredScopeIds) {
          if (!presentItemIds.has(expectedId)) {
            const expectedLabel = labelByItemId.get(expectedId) ?? expectedId;
            unresolvedCount += 1;
            exceptions.push({
              kind: "missing_scope",
              message: `${supplier.name} omits expected scope item "${expectedLabel}" present in other quotes (not treated as zero).`,
              question: `Please confirm whether "${expectedLabel}" is included in your price, or provide a fixed price or allowance for it.`,
              supplierName: supplier.name,
            });
          }
        }
      }

      for (const item of supplier.items) {
        if (
          item.status === "unresolved_scope" ||
          item.amountMinor === undefined ||
          item.amountMinor === null
        ) {
          unresolvedCount += 1;
          exceptions.push({
            kind: "missing_scope",
            message: `${supplier.name} has unresolved scope for "${item.label}" (not treated as zero).`,
            question: `Please confirm whether "${item.label}" is included in your quote, and if excluded, provide a fixed price or clear allowance.`,
            supplierName: supplier.name,
          });
          continue;
        }
        if (item.status === "confirmed") {
          confirmedTotalMinor += item.amountMinor;
          sourceIndex.push({
            amountMinor: item.amountMinor,
            itemId: item.id,
            itemLabel: item.label,
            sourceRef: item.sourceRef?.trim() || "Source reference missing",
            supplierName: supplier.name,
          });
        } else {
          inferredTotalMinor += item.amountMinor;
          assumptions.push({
            amountMinor: item.amountMinor,
            itemId: item.id,
            itemLabel: item.label,
            note:
              item.assumptionNote?.trim() ||
              "Inferred allowance — confirm with supplier before award.",
            supplierId: supplier.id,
            supplierName: supplier.name,
          });
        }
      }

      const adjustedTotalMinor =
        unresolvedCount > 0 ? null : confirmedTotalMinor + inferredTotalMinor;
      const statusLabel = isEmptyQuote
        ? "Empty or unextracted quote"
        : unresolvedCount > 0
          ? `Unresolved scope (${unresolvedCount})`
          : hasVatConflict || hasUnitConflict
            ? "Ranking paused — resolve exceptions"
            : inferredTotalMinor > 0n
              ? "Includes inferred allowance"
              : "Confirmed scope";

      return {
        adjustedTotalMinor,
        confirmedTotalMinor,
        inferredTotalMinor,
        isEmptyQuote,
        statusLabel,
        supplierId: supplier.id,
        supplierName: supplier.name,
        unresolvedCount,
        vatBasis: supplier.vatBasis,
      };
    },
  );

  const evidencedBids = suppliers.filter((s) => !s.isEmptyQuote).length;
  const hasInsufficientBids = evidencedBids < 2;
  if (hasInsufficientBids) {
    blockingReasons.push(
      `At least two evidenced supplier quotes are required for a comparison recommendation (found ${evidencedBids}).`,
    );
    exceptions.push({
      kind: "insufficient_bids",
      message: `Only ${evidencedBids} evidenced supplier quote${evidencedBids === 1 ? "" : "s"} available; at least 2 comparable bids are required.`,
      question:
        "Obtain at least two readable, itemised supplier quotations before making an award recommendation.",
      supplierName: "All suppliers",
    });
  }

  if (emptyQuoteCount > 0) {
    blockingReasons.push(
      `${emptyQuoteCount} supplier quote${emptyQuoteCount === 1 ? "" : "s"} had no extracted line items (empty quotes are never ranked as zero).`,
    );
  }

  const totalUnresolved = suppliers.reduce(
    (sum, s) => sum + s.unresolvedCount,
    0,
  );
  if (totalUnresolved > 0 && totalUnresolved > emptyQuoteCount) {
    const scopeUnresolved = totalUnresolved - emptyQuoteCount;
    blockingReasons.push(
      `${scopeUnresolved} unresolved scope item${scopeUnresolved === 1 ? "" : "s"} must be clarified (missing prices are never assumed to be zero).`,
    );
  }

  const rankingBlocked =
    hasVatConflict ||
    hasUnitConflict ||
    hasInsufficientBids ||
    totalUnresolved > 0;
  let leaderIds: string[] = [];
  let isTie = false;
  let winningGapMinor: bigint | null = null;

  if (!rankingBlocked && suppliers.length > 0) {
    const ordered = [...suppliers].sort((a, b) => {
      if (a.adjustedTotalMinor! < b.adjustedTotalMinor!) return -1;
      if (a.adjustedTotalMinor! > b.adjustedTotalMinor!) return 1;
      return a.supplierName.localeCompare(b.supplierName);
    });
    const bestTotal = ordered[0]!.adjustedTotalMinor!;
    leaderIds = ordered
      .filter((s) => s.adjustedTotalMinor === bestTotal)
      .map((s) => s.supplierId);
    isTie = leaderIds.length > 1;
    if (!isTie && ordered.length > 1) {
      winningGapMinor = ordered[1]!.adjustedTotalMinor! - bestTotal;
    }
  }

  const draftClarificationQuestions = exceptions.map(
    (ex) => `[Draft for ${ex.supplierName}] ${ex.question}`,
  );

  return {
    assumptions,
    blockingReasons,
    currency,
    decimals,
    draftClarificationQuestions,
    exceptions,
    isTie,
    leaderIds,
    projectTitle: input.projectTitle,
    rankingBlocked,
    sourceIndex,
    suppliers,
    winningGapMinor,
  };
}

function currencyFormatFor(currency: string): `currency_${string}` {
  return `currency_${currency.toLowerCase()}`;
}

/**
 * Builds an auditable 4-tab Excel workbook with live formulas linking
 * Comparison totals, unresolved checks, and winner/tie/paused status directly
 * to the editable Assumptions and Source Index tabs.
 */
export function buildQuoteComparisonWorkbook(
  result: QuoteComparisonResultV1,
): Uint8Array {
  const moneyFmt = currencyFormatFor(result.currency);
  const assumptionRows =
    result.assumptions.length > 0
      ? result.assumptions.map((entry) => [
          entry.supplierName,
          entry.itemLabel,
          minorToNumber(entry.amountMinor, result.decimals),
          entry.note,
        ])
      : [["None", "No inferred allowances used", 0, "—"]];
  const sourceRows =
    result.sourceIndex.length > 0
      ? result.sourceIndex.map((entry) => [
          entry.supplierName,
          entry.itemLabel,
          minorToNumber(entry.amountMinor, result.decimals),
          entry.sourceRef,
        ])
      : [["None", "No confirmed line items", 0, "—"]];

  const assumpEndRow = assumptionRows.length + 1;
  const sourceEndRow = sourceRows.length + 1;
  const hasNonScopeBlockers = result.exceptions.some(
    (ex) =>
      ex.kind === "vat_conflict" ||
      ex.kind === "unit_conflict" ||
      ex.kind === "insufficient_bids" ||
      ex.kind === "empty_quote",
  );

  const comparisonRows = result.suppliers.map((supplier, idx) => {
    const excelRow = idx + 2;
    const confirmedFormula = `=SUMIF('Source Index'!$A$2:$A$${sourceEndRow},A${excelRow},'Source Index'!$C$2:$C$${sourceEndRow})`;
    const inferredFormula = `=SUMIF(Assumptions!$A$2:$A$${assumpEndRow},A${excelRow},Assumptions!$C$2:$C$${assumpEndRow})`;
    const unresolvedFormula = `=COUNTIF(Assumptions!$A$2:$A$${assumpEndRow},A${excelRow})-COUNTIFS(Assumptions!$A$2:$A$${assumpEndRow},A${excelRow},Assumptions!$C$2:$C$${assumpEndRow},">=0")+${supplier.unresolvedCount}`;
    const adjustedFormula = `=IF(E${excelRow}>0,"Unresolved",B${excelRow}+C${excelRow})`;
    const statusFormula = supplier.isEmptyQuote
      ? "Empty or unextracted quote"
      : hasNonScopeBlockers
        ? "Ranking paused — resolve exceptions"
        : `=IF(E${excelRow}>0,"Unresolved scope",IF(C${excelRow}>0,"Includes inferred allowance","Confirmed scope"))`;
    return [
      supplier.supplierName,
      confirmedFormula,
      inferredFormula,
      adjustedFormula,
      unresolvedFormula,
      supplier.vatBasis,
      statusFormula,
    ];
  });
  const lastRow = result.suppliers.length + 1;
  const summaryRow = lastRow + 1;
  if (result.suppliers.length > 0) {
    const decisionFormula =
      hasNonScopeBlockers || result.suppliers.length < 2
        ? `Ranking paused (${result.blockingReasons.length} blocker${result.blockingReasons.length === 1 ? "" : "s"})`
        : `=IF(E${summaryRow}>0,"Ranking paused — unresolved allowance",IF(COUNTIF(D2:D${lastRow},MIN(D2:D${lastRow}))>1,"Tie on adjusted total","Lowest adjusted: "&INDEX(A2:A${lastRow},MATCH(MIN(D2:D${lastRow}),D2:D${lastRow},0))&" (leads by "&TEXT(SMALL(D2:D${lastRow},2)-MIN(D2:D${lastRow}),"0.00")&")"))`;
    comparisonRows.push([
      "Total across suppliers",
      `=SUM(B2:B${lastRow})`,
      `=SUM(C2:C${lastRow})`,
      "",
      `=SUM(E2:E${lastRow})`,
      "",
      decisionFormula,
    ]);
  }

  return buildWorkbook({
    sheets: [
      {
        columnFormats: [
          "auto",
          moneyFmt,
          moneyFmt,
          moneyFmt,
          "integer",
          "auto",
          "auto",
        ],
        columns: [
          "Supplier",
          "Confirmed Quoted",
          "Inferred Allowances",
          "Adjusted Total",
          "Unresolved Items",
          "VAT Basis",
          "Status",
        ],
        name: "Comparison",
        rows: comparisonRows,
      },
      {
        columnFormats: ["auto", "auto", moneyFmt, "auto"],
        columns: [
          "Supplier",
          "Scope Item",
          "Inferred Allowance",
          "Basis / Assumption",
        ],
        name: "Assumptions",
        rows: assumptionRows,
      },
      {
        columnFormats: ["auto", "auto", moneyFmt, "auto"],
        columns: [
          "Supplier",
          "Scope Item",
          "Quoted Amount",
          "Source Reference",
        ],
        name: "Source Index",
        rows: sourceRows,
      },
      {
        columns: [
          "Type",
          "Supplier",
          "Issue",
          "Draft Clarification Question (Do Not Auto-Send)",
        ],
        name: "Exceptions & Questions",
        rows:
          result.exceptions.length > 0
            ? result.exceptions.map((entry) => [
                entry.kind,
                entry.supplierName,
                entry.message,
                entry.question,
              ])
            : [
                [
                  "none",
                  "All suppliers",
                  "No blocking exceptions detected.",
                  "—",
                ],
              ],
      },
    ],
    title: `${result.projectTitle} — Quote Comparison`,
  });
}

/**
 * Builds a structured decision brief plan matching the exact BigInt comparison totals.
 */
export function buildQuoteComparisonBriefPlan(
  result: QuoteComparisonResultV1,
): DocumentPlanV1 {
  const verdict = result.rankingBlocked
    ? `Adjusted ranking is paused until ${result.blockingReasons.join(" ")}`
    : result.isTie
      ? `Adjusted totals tie between ${result.leaderIds
          .map(
            (id) =>
              result.suppliers.find((s) => s.supplierId === id)?.supplierName,
          )
          .filter(Boolean)
          .join(" and ")}.`
      : `Lowest adjusted total: ${
          result.suppliers.find((s) => s.supplierId === result.leaderIds[0])
            ?.supplierName ?? "Unknown"
        }${
          result.winningGapMinor !== null
            ? ` (leads by ${formatMinorMoney(result.winningGapMinor, result.currency, result.decimals)}).`
            : "."
        }`;

  const blocks: DocumentBlockV1[] = [
    {
      text: verdict,
      title: result.rankingBlocked ? "Ranking paused" : "Comparison verdict",
      tone: result.rankingBlocked ? "warning" : "key_finding",
      type: "callout",
    },
    { level: 2, text: "Supplier summary", type: "heading" },
    {
      columns: [
        "Supplier",
        "Confirmed",
        "Inferred Allowance",
        "Adjusted Total",
        "Status",
      ],
      rows: result.suppliers.map((s) => [
        s.supplierName,
        formatMinorMoney(
          s.confirmedTotalMinor,
          result.currency,
          result.decimals,
        ),
        formatMinorMoney(
          s.inferredTotalMinor,
          result.currency,
          result.decimals,
        ),
        s.adjustedTotalMinor === null
          ? "Unresolved scope"
          : formatMinorMoney(
              s.adjustedTotalMinor,
              result.currency,
              result.decimals,
            ),
        s.statusLabel,
      ]),
      type: "table",
    },
  ];

  if (result.assumptions.length > 0) {
    blocks.push(
      { level: 2, text: "Inferred allowances & assumptions", type: "heading" },
      {
        items: result.assumptions.map(
          (a) =>
            `${a.supplierName} — ${a.itemLabel}: ${formatMinorMoney(a.amountMinor, result.currency, result.decimals)} (${a.note})`,
        ),
        type: "bullets",
      },
    );
  }

  if (result.draftClarificationQuestions.length > 0) {
    blocks.push(
      {
        level: 2,
        text: "Draft clarification questions (review before sending)",
        type: "heading",
      },
      {
        items: result.draftClarificationQuestions,
        type: "bullets",
      },
    );
  }

  if (result.sourceIndex.length > 0) {
    blocks.push({
      items: result.sourceIndex.map((entry) => ({
        label: `${entry.supplierName} — ${entry.itemLabel} (${formatMinorMoney(entry.amountMinor, result.currency, result.decimals)})`,
        reference: entry.sourceRef,
      })),
      title: "Source index",
      type: "sources",
    });
  }

  return {
    blocks,
    kind: "document",
    subtitle: "Auditable quote comparison brief",
    template: "decision_brief",
    title: `${result.projectTitle} — Quote Comparison Brief`,
  };
}

/**
 * Formats draft-only supplier clarification questions (never automatically sent).
 */
export function buildDraftClarificationQuestions(
  result: QuoteComparisonResultV1,
): string {
  const lines = [
    "Draft only — review and edit before sending to any supplier.",
    `Project: ${result.projectTitle}`,
    "",
  ];
  if (result.draftClarificationQuestions.length === 0) {
    lines.push("No clarification questions are outstanding.");
    return lines.join("\n");
  }
  const bySupplier = new Map<string, string[]>();
  for (const ex of result.exceptions) {
    const list = bySupplier.get(ex.supplierName) ?? [];
    list.push(`- ${ex.question}`);
    bySupplier.set(ex.supplierName, list);
  }
  for (const [supplierName, questions] of bySupplier) {
    lines.push(`To: ${supplierName}`, ...questions, "");
  }
  return lines.join("\n").trimEnd();
}
