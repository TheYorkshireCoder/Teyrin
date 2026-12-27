import { createHash } from "node:crypto";

import { currencyDecimals } from "../locale.js";
import type { CellInputV1, DocumentBlockV1, DocumentPlanV1 } from "../plan.js";
import { buildWorkbook } from "../xlsx.js";

export type QuoteComparisonStatusV1 =
  "confirmed" | "inferred_allowance" | "unresolved_scope";

export type QuoteVatBasisV1 =
  "ex_vat" | "inc_vat" | "unspecified" | "vat_exempt";

export type QuoteNegativeLineKindV1 =
  "discount" | "scope_omission" | "uncertain";

export type QuoteDuplicateLineResolutionV1 = "confirmed_distinct" | "discarded";

export type QuoteDuplicateBidResolutionV1 =
  "confirmed_separate_bid" | "discarded";

export interface QuoteLineItemInputV1 {
  /** Exact price in major currency units (e.g. pounds/dollars). Omit or set null when unresolved. */
  readonly amountMinor?: bigint | null;
  readonly assumptionNote?: string;
  /** Visible reason required when confirming a legitimate repeated line or discarding a duplicate. */
  readonly duplicateReason?: string;
  /** Explicit user resolution when a line repeats a source span/amount or is a discarded duplicate. */
  readonly duplicateResolution?: QuoteDuplicateLineResolutionV1;
  readonly id: string;
  readonly label: string;
  /** Optional explicit classification for negative lines ("discount", "scope_omission", or "uncertain"). */
  readonly negativeLineKind?: QuoteNegativeLineKindV1;
  /** Optional source file or document identifier (overrides supplier-level sourceDocument). */
  readonly sourceDocument?: string;
  /** Optional page locator within the source document. */
  readonly sourcePage?: number | string;
  readonly sourceRef?: string;
  /** Optional document revision identifier (e.g. "rev2", "v1"). */
  readonly sourceRevision?: string;
  /** Optional row or line locator within the source document. */
  readonly sourceRow?: number | string;
  readonly status: QuoteComparisonStatusV1;
  readonly unit?: string;
}

export interface QuoteSupplierInputV1 {
  /** Visible reason when confirming two bids sharing source evidence are distinct or discarding a duplicate bid. */
  readonly bidDuplicateReason?: string;
  /** Explicit user resolution when two bids share overlapping source evidence. */
  readonly bidDuplicateResolution?: QuoteDuplicateBidResolutionV1;
  /** Optional per-supplier ISO currency code (e.g. GBP, EUR, USD). Conflicting currencies pause ranking. */
  readonly currency?: string;
  readonly id: string;
  readonly items: readonly QuoteLineItemInputV1[];
  readonly name: string;
  /** Optional source document filename or identifier for this supplier's quotation. */
  readonly sourceDocument?: string;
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
  readonly confirmedRepeat?: boolean;
  readonly itemId: string;
  readonly itemLabel: string;
  readonly sourceDocument?: string;
  readonly sourceRef: string;
  readonly supplierId: string;
  readonly supplierName: string;
}

export interface QuoteAuditResolutionEntryV1 {
  readonly amountMinor?: bigint | null;
  readonly itemId?: string;
  readonly itemLabel?: string;
  readonly kind:
    | "confirmed_repeat"
    | "confirmed_separate_bid"
    | "discarded_bid"
    | "discarded_duplicate";
  readonly reason: string;
  readonly sourceRef?: string;
  readonly supplierName: string;
}

export interface QuoteExceptionEntryV1 {
  readonly kind:
    | "currency_conflict"
    | "duplicate_line_id"
    | "duplicate_line_item"
    | "empty_quote"
    | "insufficient_bids"
    | "missing_scope"
    | "missing_source_ref"
    | "overlapping_supplier_bid"
    | "unconfirmed_quote"
    | "unit_conflict"
    | "vat_conflict";
  readonly message: string;
  readonly question: string;
  readonly supplierName: string;
}

export interface QuoteSupplierSummaryV1 {
  readonly adjustedTotalMinor: bigint | null;
  readonly assumptionItemCount: number;
  readonly confirmedItemCount: number;
  readonly confirmedTotalMinor: bigint;
  readonly evidencedConfirmedCount: number;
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
  readonly resolvedDuplicates: readonly QuoteAuditResolutionEntryV1[];
  readonly revisionId: string;
  readonly sourceIndex: readonly QuoteSourceIndexEntryV1[];
  readonly suppliers: readonly QuoteSupplierSummaryV1[];
  readonly winningGapMinor: bigint | null;
}

const GENERIC_LOCATION_ONLY_REF =
  /^(?:page|pg\.?|p\.?|sheet|tab|row|line|item|section|sec\.?|table|appendix|annex|clause|schedule|boq|bill)\s*[#:.-]?\s*[a-z0-9./-]+(?:\s*[,;/]\s*(?:page|pg\.?|p\.?|sheet|tab|row|line|item|section|sec\.?|table)\s*[#:.-]?\s*[a-z0-9./-]+)*$/iu;

const FILE_EXT_OR_DOC_PREFIX =
  /(?:\.[a-z0-9]{2,5}(?:\b|#|\?|!|[:/])|^(?:doc|file|attachment|quote|email|msg|rev)[:/])/iu;

function extractDocumentFromRef(rawRef: string | undefined): string {
  const trimmed = rawRef?.trim() ?? "";
  if (!trimmed || GENERIC_LOCATION_ONLY_REF.test(trimmed)) return "";
  const beforeAnchor = trimmed.split(/[#!?]/u)[0]?.trim() ?? "";
  if (beforeAnchor && FILE_EXT_OR_DOC_PREFIX.test(trimmed)) {
    return beforeAnchor.toLowerCase().replace(/\s+/gu, " ");
  }
  const beforeCommaOrSpaceLoc = trimmed
    .replace(
      /(?:\s*[,;—–-]\s*|\s+)(?:page|pg\.?|p\.?|row|line|sheet|tab|section|table)\s*[#:.-]?\s*[a-z0-9./-]+.*$/iu,
      "",
    )
    .trim();
  if (
    beforeCommaOrSpaceLoc &&
    beforeCommaOrSpaceLoc.toLowerCase() !== trimmed.toLowerCase() &&
    !GENERIC_LOCATION_ONLY_REF.test(beforeCommaOrSpaceLoc)
  ) {
    return beforeCommaOrSpaceLoc.toLowerCase().replace(/\s+/gu, " ");
  }
  if (/[\\/]/u.test(trimmed)) {
    return beforeAnchor.toLowerCase().replace(/\s+/gu, " ");
  }
  return "";
}

function buildEffectiveSourceRef(
  supplier: QuoteSupplierInputV1,
  item: QuoteLineItemInputV1,
): { readonly effectiveDocument: string; readonly formattedRef: string } {
  const explicitDoc =
    item.sourceDocument?.trim() || supplier.sourceDocument?.trim() || "";
  const rawRef = item.sourceRef?.trim() ?? "";
  const rev = item.sourceRevision?.trim() ?? "";
  const page =
    item.sourcePage !== undefined && String(item.sourcePage).trim() !== ""
      ? String(item.sourcePage).trim()
      : "";
  const row =
    item.sourceRow !== undefined && String(item.sourceRow).trim() !== ""
      ? String(item.sourceRow).trim()
      : "";

  const parts: string[] = [];
  if (rawRef) {
    if (
      explicitDoc &&
      !rawRef.toLowerCase().includes(explicitDoc.toLowerCase())
    ) {
      parts.push(explicitDoc);
    }
    parts.push(rawRef);
  } else {
    if (explicitDoc) parts.push(explicitDoc);
    if (rev) parts.push(`rev ${rev}`);
    if (page) parts.push(`p.${page}`);
    if (row) parts.push(`row ${row}`);
  }
  if (rawRef) {
    if (rev && !rawRef.toLowerCase().includes(rev.toLowerCase())) {
      parts.push(`rev ${rev}`);
    }
    if (
      page &&
      !new RegExp(
        `(?:page|pg\\.?|p\\.?)\\s*${page.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`,
        "iu",
      ).test(rawRef)
    ) {
      parts.push(`p.${page}`);
    }
    if (
      row &&
      !new RegExp(
        `(?:row|line)\\s*${row.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`,
        "iu",
      ).test(rawRef)
    ) {
      parts.push(`row ${row}`);
    }
  }
  const formattedRef = parts.join(" · ").trim();
  const effectiveDocument = (
    explicitDoc
      ? explicitDoc.toLowerCase().replace(/\s+/gu, " ")
      : extractDocumentFromRef(rawRef)
  ).trim();
  return { effectiveDocument, formattedRef };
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
  const rawTopCurrency = input.currency.trim().toUpperCase();
  const supplierCurrencies = new Set<string>();
  for (const s of input.suppliers) {
    const sc = s.currency?.trim().toUpperCase();
    if (sc) supplierCurrencies.add(sc);
  }
  const currency =
    rawTopCurrency ||
    (supplierCurrencies.size === 1 ? [...supplierCurrencies][0]! : "GBP");
  const decimals = currencyDecimals(currency);
  const assumptions: QuoteAssumptionEntryV1[] = [];
  const sourceIndex: QuoteSourceIndexEntryV1[] = [];
  const exceptions: QuoteExceptionEntryV1[] = [];
  const blockingReasons: string[] = [];
  const resolvedDuplicates: QuoteAuditResolutionEntryV1[] = [];

  const normalizeTextKey = (value: string | undefined): string =>
    (value ?? "").trim().toLowerCase().replace(/\s+/gu, " ");

  const hasCurrencyConflict =
    (!rawTopCurrency && supplierCurrencies.size === 0) ||
    supplierCurrencies.size > 1 ||
    (rawTopCurrency.length > 0 &&
      supplierCurrencies.size > 0 &&
      [...supplierCurrencies].some((sc) => sc !== rawTopCurrency));
  if (hasCurrencyConflict) {
    const listed = [
      ...(rawTopCurrency ? [rawTopCurrency] : []),
      ...supplierCurrencies,
    ];
    const uniqueListed = [...new Set(listed)];
    blockingReasons.push(
      uniqueListed.length === 0
        ? "No currency was specified for the quotes (never assumed silently)."
        : `Quotes use conflicting currencies (${uniqueListed.join(" vs ")}); confirm a single currency or agreed conversion rate before ranking.`,
    );
    exceptions.push({
      kind: "currency_conflict",
      message:
        uniqueListed.length === 0
          ? "Currency is unspecified across the submitted quotes."
          : `Conflicting quote currencies detected: ${uniqueListed.join(" vs ")}.`,
      question:
        "Please confirm the currency of your quotation (and whether you can re-quote in the comparison currency).",
      supplierName: "All suppliers",
    });
  }

  // Enforce unique non-empty supplier IDs and disambiguate duplicate display names.
  const seenIds = new Set<string>();
  const nameCounts = new Map<string, number>();
  for (const supplier of input.suppliers) {
    const trimmedId = supplier.id.trim();
    if (!trimmedId) {
      throw new Error("Every supplier must have a non-empty unique id.");
    }
    const normId = trimmedId.toLowerCase();
    if (seenIds.has(normId)) {
      throw new Error(
        `Duplicate supplier ID "${trimmedId}". Every supplier must have a unique id.`,
      );
    }
    seenIds.add(normId);
    const normName = (supplier.name.trim() || trimmedId).toLowerCase();
    nameCounts.set(normName, (nameCounts.get(normName) ?? 0) + 1);
  }
  const allNormalizedSuppliers = input.suppliers.map((supplier) => {
    const trimmedId = supplier.id.trim();
    const trimmedName = supplier.name.trim() || trimmedId;
    const displayName =
      (nameCounts.get(trimmedName.toLowerCase()) ?? 0) > 1
        ? `${trimmedName} [${trimmedId}]`
        : trimmedName;
    return { ...supplier, displayName, id: trimmedId };
  });

  // Handle explicitly discarded duplicate bids (requiring a visible reason).
  let duplicateBidBlockerCount = 0;
  const normalizedSuppliers: typeof allNormalizedSuppliers = [];
  for (const supplier of allNormalizedSuppliers) {
    if (supplier.bidDuplicateResolution === "discarded") {
      const reason = supplier.bidDuplicateReason?.trim() ?? "";
      if (reason) {
        resolvedDuplicates.push({
          kind: "discarded_bid",
          reason,
          supplierName: supplier.displayName,
        });
        continue;
      }
      duplicateBidBlockerCount += 1;
      blockingReasons.push(
        `${supplier.displayName} was marked as a discarded duplicate bid without a visible reason.`,
      );
      exceptions.push({
        kind: "overlapping_supplier_bid",
        message: `${supplier.displayName} is marked as discarded but lacks a visible reason.`,
        question: `Confirm why ${supplier.displayName} should be discarded as a duplicate bid.`,
        supplierName: supplier.displayName,
      });
    }
    normalizedSuppliers.push(supplier);
  }

  const vatBases = new Set(normalizedSuppliers.map((s) => s.vatBasis));
  const hasVatConflict = vatBases.size > 1 || vatBases.has("unspecified");
  if (hasVatConflict) {
    blockingReasons.push(
      vatBases.has("unspecified")
        ? "One or more quotes do not state whether prices include or exclude VAT."
        : "Suppliers use conflicting VAT bases across quotes (for example ex-VAT vs inc-VAT).",
    );
    for (const supplier of normalizedSuppliers) {
      if (supplier.vatBasis === "unspecified" || vatBases.size > 1) {
        exceptions.push({
          kind: "vat_conflict",
          message: `VAT basis for ${supplier.displayName} is "${supplier.vatBasis}".`,
          question: `Please confirm in writing whether your quoted prices are excluding VAT, including VAT (and at what rate), or VAT-exempt.`,
          supplierName: supplier.displayName,
        });
      }
    }
  }

  const OPTIONAL_DISCOUNT_PATTERN =
    /\b(discount|rebate|promo|promotional|loyalty|early[- ]?booking|goodwill|trade[- ]?in|cashback|credit\s+note|price\s+reduction|special\s+offer|rabatt|remise|descuento|sconto|korting)\b|\b\d+(?:\.\d+)?\s*%\s*off\b/iu;
  const SCOPE_OMISSION_PATTERN =
    /\b(omit|omitted|omission|exclude|excluded|exclusion|by\s+others|by\s+client|done\s+by\s+client|supplied\s+by\s+client|client\s+supplied|client\s+to\s+supply|owner\s+supplied|not\s+included|remove|deduct\s+scope|provisional)\b/iu;

  function isOptionalOneSidedDiscount(item: {
    readonly amountMinor?: bigint | null;
    readonly id: string;
    readonly label: string;
    readonly negativeLineKind?: QuoteNegativeLineKindV1;
  }): boolean {
    if (item.amountMinor === undefined || item.amountMinor === null)
      return false;
    if (item.amountMinor >= 0n) return false;
    const text = `${item.label} ${item.id}`;
    // Supplier wording always wins over an AI label: explicit omissions or
    // exclusions in the text can never be downgraded to an optional discount.
    if (SCOPE_OMISSION_PATTERN.test(text)) return false;
    if (item.negativeLineKind === "discount") return true;
    if (
      item.negativeLineKind === "scope_omission" ||
      item.negativeLineKind === "uncertain"
    ) {
      return false;
    }
    return OPTIONAL_DISCOUNT_PATTERN.test(text);
  }

  // Detect conflicting units and collect expected scope item IDs across suppliers.
  const unitsByItemId = new Map<string, Set<string>>();
  const labelByItemId = new Map<string, string>();
  const scopeCountById = new Map<string, number>();
  for (const expected of input.expectedScopeItems ?? []) {
    labelByItemId.set(expected.id, expected.label);
  }
  for (const supplier of normalizedSuppliers) {
    const seenInSupplier = new Set<string>();
    for (const item of supplier.items) {
      if (item.duplicateResolution === "discarded") continue;
      labelByItemId.set(item.id, item.label);
      if (
        !seenInSupplier.has(item.id) &&
        item.duplicateResolution !== "confirmed_distinct" &&
        item.status !== "unresolved_scope" &&
        item.amountMinor !== undefined &&
        item.amountMinor !== null &&
        !isOptionalOneSidedDiscount(item)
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
    if (count >= 1) requiredScopeIds.add(itemId);
  }
  let hasUnitConflict = false;
  for (const [itemId, unitSet] of unitsByItemId) {
    if (unitSet.size <= 1) continue;
    hasUnitConflict = true;
    const itemLabel = labelByItemId.get(itemId) ?? itemId;
    blockingReasons.push(
      `Scope item "${itemLabel}" uses conflicting units (${[...unitSet].join(" vs ")}).`,
    );
    for (const supplier of normalizedSuppliers) {
      const item = supplier.items.find((entry) => entry.id === itemId);
      if (item?.unit) {
        exceptions.push({
          kind: "unit_conflict",
          message: `${supplier.displayName} priced "${itemLabel}" per "${item.unit}".`,
          question: `Please re-price "${itemLabel}" on a comparable basis (consistent unit or confirmed lump sum) so quotes can be compared directly.`,
          supplierName: supplier.displayName,
        });
      }
    }
  }

  let emptyQuoteCount = 0;
  let missingScopeCount = 0;
  let missingSourceRefTotal = 0;
  let unconfirmedQuoteCount = 0;
  let duplicateLineBlockerCount = 0;
  const activeEvidencedSignaturesBySupplier = new Map<
    string,
    {
      readonly displayName: string;
      readonly resolution?: QuoteDuplicateBidResolutionV1;
      readonly reason?: string;
      readonly signatures: Map<
        string,
        {
          readonly amountMinor: bigint;
          readonly effectiveDocument: string;
          readonly label: string;
          readonly normLabel: string;
          readonly normRef: string;
          readonly sourceRef: string;
        }
      >;
    }
  >();

  const suppliers: QuoteSupplierSummaryV1[] = normalizedSuppliers.map(
    (supplier) => {
      let confirmedTotalMinor = 0n;
      let inferredTotalMinor = 0n;
      let confirmedItemCount = 0;
      let evidencedConfirmedCount = 0;
      let assumptionItemCount = 0;
      let missingSourceRefCount = 0;
      let unresolvedCount = 0;
      let supplierDuplicateBlockerCount = 0;

      // Filter out validly discarded duplicate lines first, and enforce unique
      // line IDs + overlapping source-span/amount duplicate detection per bid.
      const activeItems: (QuoteLineItemInputV1 & {
        readonly _confirmedRepeat?: boolean;
        readonly _effectiveDocument: string;
        readonly _effectiveRef: string;
      })[] = [];
      const seenLineIds = new Set<string>();
      const seenSourceAmount = new Map<string, QuoteLineItemInputV1>();
      const seenLabelAmountUnit = new Map<string, QuoteLineItemInputV1>();
      const evidencedSignatures = new Map<
        string,
        {
          readonly amountMinor: bigint;
          readonly effectiveDocument: string;
          readonly label: string;
          readonly normLabel: string;
          readonly normRef: string;
          readonly sourceRef: string;
        }
      >();

      for (const item of supplier.items) {
        const { effectiveDocument, formattedRef } = buildEffectiveSourceRef(
          supplier,
          item,
        );
        const dupReason = item.duplicateReason?.trim() ?? "";
        if (item.duplicateResolution === "discarded") {
          if (dupReason) {
            resolvedDuplicates.push({
              amountMinor: item.amountMinor ?? null,
              itemId: item.id,
              itemLabel: item.label,
              kind: "discarded_duplicate",
              reason: dupReason,
              ...(formattedRef ? { sourceRef: formattedRef } : {}),
              supplierName: supplier.displayName,
            });
            continue;
          }
          duplicateLineBlockerCount += 1;
          supplierDuplicateBlockerCount += 1;
          unresolvedCount += 1;
          exceptions.push({
            kind: "duplicate_line_item",
            message: `${supplier.displayName} marked "${item.label}" as a discarded duplicate without recording a visible reason.`,
            question: `Record a visible reason for discarding "${item.label}" from ${supplier.displayName}.`,
            supplierName: supplier.displayName,
          });
          continue;
        }

        const normId = normalizeTextKey(item.id);
        if (!normId || seenLineIds.has(normId)) {
          duplicateLineBlockerCount += 1;
          supplierDuplicateBlockerCount += 1;
          unresolvedCount += 1;
          const amtText =
            item.amountMinor !== undefined && item.amountMinor !== null
              ? ` (${formatMinorMoney(item.amountMinor, currency, decimals)})`
              : "";
          exceptions.push({
            kind: "duplicate_line_id",
            message: `${supplier.displayName} contains duplicate line ID "${item.id}" for "${item.label}"${amtText}${formattedRef ? ` [${formattedRef}]` : ""}. Unique line IDs are required per bid; confirm repeated quantities with distinct IDs or discard the duplicate.`,
            question: `Confirm whether the repeated "${item.label}"${amtText} line in ${supplier.displayName} is a genuine second quantity (assign a distinct line ID and reason) or a duplicate import to discard.`,
            supplierName: supplier.displayName,
          });
          continue;
        }
        seenLineIds.add(normId);

        let isConfirmedRepeat = false;
        if (
          item.status !== "unresolved_scope" &&
          item.amountMinor !== undefined &&
          item.amountMinor !== null
        ) {
          const normRef = normalizeTextKey(formattedRef);
          const normLabel = normalizeTextKey(item.label);
          const normUnit = normalizeTextKey(item.unit);
          const sourceAmtKey = normRef
            ? `${normRef}::${item.amountMinor.toString()}`
            : "";
          const labelAmtKey = `${normLabel}::${item.amountMinor.toString()}::${normUnit}`;
          const matchedBySource = sourceAmtKey
            ? seenSourceAmount.get(sourceAmtKey)
            : undefined;
          const matchedByLabel = seenLabelAmountUnit.get(labelAmtKey);
          const dupMatch = matchedBySource ?? matchedByLabel;

          if (dupMatch) {
            if (
              item.duplicateResolution === "confirmed_distinct" &&
              dupReason
            ) {
              isConfirmedRepeat = true;
              resolvedDuplicates.push({
                amountMinor: item.amountMinor,
                itemId: item.id,
                itemLabel: item.label,
                kind: "confirmed_repeat",
                reason: dupReason,
                ...(formattedRef ? { sourceRef: formattedRef } : {}),
                supplierName: supplier.displayName,
              });
            } else {
              duplicateLineBlockerCount += 1;
              supplierDuplicateBlockerCount += 1;
              unresolvedCount += 1;
              const amtText = formatMinorMoney(
                item.amountMinor,
                currency,
                decimals,
              );
              const matchBasis = matchedBySource
                ? `matching source reference "${formattedRef}" and amount ${amtText}`
                : `matching item label "${item.label}" and amount ${amtText}`;
              exceptions.push({
                kind: "duplicate_line_item",
                message: `${supplier.displayName} has a potential duplicate line "${item.label}" (${item.id}) duplicating "${dupMatch.label}" (${dupMatch.id}) with ${matchBasis}. Ranking is paused until confirmed as a repeated quantity with a visible reason or discarded.`,
                question: `Confirm whether "${item.label}" (${amtText}) in ${supplier.displayName} is a separate repeated quantity or a duplicate of "${dupMatch.label}".`,
                supplierName: supplier.displayName,
              });
              continue;
            }
          } else {
            if (sourceAmtKey) seenSourceAmount.set(sourceAmtKey, item);
            seenLabelAmountUnit.set(labelAmtKey, item);
          }

          if (normRef && item.status === "confirmed") {
            const sigKey = effectiveDocument
              ? `doc:${effectiveDocument}::${normRef}::${item.amountMinor.toString()}`
              : `loc:${normRef}::${normLabel}::${item.amountMinor.toString()}`;
            evidencedSignatures.set(sigKey, {
              amountMinor: item.amountMinor,
              effectiveDocument,
              label: item.label,
              normLabel,
              normRef,
              sourceRef: formattedRef,
            });
          }
        }

        activeItems.push({
          ...item,
          ...(isConfirmedRepeat ? { _confirmedRepeat: true } : {}),
          _effectiveDocument: effectiveDocument,
          _effectiveRef: formattedRef,
        });
      }

      activeEvidencedSignaturesBySupplier.set(supplier.id, {
        displayName: supplier.displayName,
        ...(supplier.bidDuplicateReason?.trim()
          ? { reason: supplier.bidDuplicateReason.trim() }
          : {}),
        ...(supplier.bidDuplicateResolution
          ? { resolution: supplier.bidDuplicateResolution }
          : {}),
        signatures: evidencedSignatures,
      });

      const isEmptyQuote =
        supplier.items.length === 0 ||
        (activeItems.length === 0 && supplierDuplicateBlockerCount === 0);

      if (isEmptyQuote) {
        emptyQuoteCount += 1;
        unresolvedCount += 1;
        exceptions.push({
          kind: "empty_quote",
          message: `${supplier.displayName} has no extracted priced line items (empty or unreadable quote is never ranked as zero).`,
          question: `We could not extract itemised pricing from your submitted document. Please provide a readable itemised quotation covering the full scope.`,
          supplierName: supplier.displayName,
        });
      } else {
        const presentItemIds = new Set(activeItems.map((item) => item.id));
        for (const expectedId of requiredScopeIds) {
          if (!presentItemIds.has(expectedId)) {
            const expectedLabel = labelByItemId.get(expectedId) ?? expectedId;
            missingScopeCount += 1;
            unresolvedCount += 1;
            exceptions.push({
              kind: "missing_scope",
              message: `${supplier.displayName} omits expected scope item "${expectedLabel}" present in other quotes (not treated as zero).`,
              question: `Please confirm whether "${expectedLabel}" is included in your price, or provide a fixed price or allowance for it.`,
              supplierName: supplier.displayName,
            });
          }
        }
      }

      for (const item of activeItems) {
        if (
          item.status === "unresolved_scope" ||
          item.amountMinor === undefined ||
          item.amountMinor === null
        ) {
          missingScopeCount += 1;
          unresolvedCount += 1;
          exceptions.push({
            kind: "missing_scope",
            message: `${supplier.displayName} has unresolved scope for "${item.label}" (not treated as zero).`,
            question: `Please confirm whether "${item.label}" is included in your quote, and if excluded, provide a fixed price or clear allowance.`,
            supplierName: supplier.displayName,
          });
          continue;
        }
        if (
          item.amountMinor < 0n &&
          (item.negativeLineKind === "scope_omission" ||
            item.negativeLineKind === "uncertain" ||
            SCOPE_OMISSION_PATTERN.test(`${item.label} ${item.id}`))
        ) {
          missingScopeCount += 1;
          unresolvedCount += 1;
          exceptions.push({
            kind: "missing_scope",
            message:
              item.negativeLineKind === "uncertain"
                ? `${supplier.displayName} has an unconfirmed negative reduction "${item.label}" that needs clarification before ranking.`
                : `${supplier.displayName} deducts "${item.label}" as a scope omission or exclusion (not a comparable like-for-like discount).`,
            question: `Please confirm whether "${item.label}" is a commercial discount or a scope exclusion so quotes can be compared like-for-like.`,
            supplierName: supplier.displayName,
          });
        }
        if (item.status === "confirmed") {
          confirmedItemCount += 1;
          confirmedTotalMinor += item.amountMinor;
          const ref = item._effectiveRef;
          if (!ref) {
            missingSourceRefCount += 1;
            missingSourceRefTotal += 1;
            unresolvedCount += 1;
            exceptions.push({
              kind: "missing_source_ref",
              message: `${supplier.displayName} has a confirmed price for "${item.label}" without a source reference (every confirmed price must cite a source document or page).`,
              question: `Please confirm the source quotation document and page for "${item.label}".`,
              supplierName: supplier.displayName,
            });
          } else {
            evidencedConfirmedCount += 1;
          }
          sourceIndex.push({
            amountMinor: item.amountMinor,
            ...(item._confirmedRepeat ? { confirmedRepeat: true } : {}),
            itemId: item.id,
            itemLabel: item.label,
            ...(item._effectiveDocument
              ? { sourceDocument: item._effectiveDocument }
              : {}),
            sourceRef: ref || "Source reference missing",
            supplierId: supplier.id,
            supplierName: supplier.displayName,
          });
        } else {
          assumptionItemCount += 1;
          inferredTotalMinor += item.amountMinor;
          assumptions.push({
            amountMinor: item.amountMinor,
            itemId: item.id,
            itemLabel: item.label,
            note:
              item.assumptionNote?.trim() ||
              "Inferred allowance — confirm with supplier before award.",
            supplierId: supplier.id,
            supplierName: supplier.displayName,
          });
        }
      }

      if (!isEmptyQuote && evidencedConfirmedCount === 0) {
        unconfirmedQuoteCount += 1;
        if (missingSourceRefCount === 0) {
          unresolvedCount += 1;
        }
        exceptions.push({
          kind: "unconfirmed_quote",
          message: `${supplier.displayName} has no confirmed, source-referenced quoted prices (estimates alone cannot be ranked).`,
          question: `Please provide a written, itemised supplier quotation with confirmed prices before we can include this bid in the ranking.`,
          supplierName: supplier.displayName,
        });
      }

      const adjustedTotalMinor =
        unresolvedCount > 0 ? null : confirmedTotalMinor + inferredTotalMinor;
      const statusLabel = isEmptyQuote
        ? "Empty or unextracted quote"
        : supplierDuplicateBlockerCount > 0
          ? `Duplicate line check required (${supplierDuplicateBlockerCount})`
          : confirmedItemCount === 0
            ? "Estimates only — no confirmed quote"
            : missingSourceRefCount > 0
              ? "Missing source reference"
              : unresolvedCount > 0
                ? `Unresolved scope (${unresolvedCount})`
                : hasVatConflict || hasUnitConflict || hasCurrencyConflict
                  ? "Ranking paused — resolve exceptions"
                  : inferredTotalMinor !== 0n
                    ? "Includes inferred allowance"
                    : "Confirmed scope";

      return {
        adjustedTotalMinor,
        assumptionItemCount,
        confirmedItemCount,
        confirmedTotalMinor,
        evidencedConfirmedCount,
        inferredTotalMinor,
        isEmptyQuote,
        statusLabel,
        supplierId: supplier.id,
        supplierName: supplier.displayName,
        unresolvedCount,
        vatBasis: supplier.vatBasis,
      };
    },
  );

  // Detect overlapping source evidence across distinct supplier IDs (e.g.
  // replaying the same quotation under supplier A and supplier A2), while
  // distinguishing genuinely separate supplier files that happen to share a
  // generic location label like "Page 2" and an identical line amount.
  const supplierEntries = [...activeEvidencedSignaturesBySupplier.entries()];
  for (let i = 0; i < supplierEntries.length; i += 1) {
    const [, first] = supplierEntries[i]!;
    if (first.signatures.size === 0) continue;
    for (let j = i + 1; j < supplierEntries.length; j += 1) {
      const [, second] = supplierEntries[j]!;
      if (second.signatures.size === 0) continue;
      const documentOverlaps: {
        readonly amountMinor: bigint;
        readonly label: string;
        readonly sourceRef: string;
      }[] = [];
      const genericOverlaps: {
        readonly amountMinor: bigint;
        readonly label: string;
        readonly sourceRef: string;
      }[] = [];
      for (const [sigKey, info] of first.signatures) {
        if (!second.signatures.has(sigKey)) continue;
        if (info.effectiveDocument) {
          documentOverlaps.push(info);
        } else {
          genericOverlaps.push(info);
        }
      }
      // Always flag when two suppliers cite the exact same source document and
      // amount. When neither supplier names a file (generic labels like
      // "Page 2"), only flag when the overlap looks like a replayed bid
      // (matching all lines of a small bid, or >=2 lines covering >=50% of the
      // smaller bid) rather than one coincidentally equal generic line.
      const minBidSize = Math.min(
        first.signatures.size,
        second.signatures.size,
      );
      const genericLooksLikeReplay =
        genericOverlaps.length > 0 &&
        (genericOverlaps.length === minBidSize ||
          (genericOverlaps.length >= 2 &&
            genericOverlaps.length * 2 >= minBidSize));
      const overlaps =
        documentOverlaps.length > 0
          ? documentOverlaps
          : genericLooksLikeReplay
            ? genericOverlaps
            : [];
      if (overlaps.length === 0) continue;

      const confirmedReason =
        (first.resolution === "confirmed_separate_bid" && first.reason) ||
        (second.resolution === "confirmed_separate_bid" && second.reason) ||
        "";
      if (confirmedReason) {
        resolvedDuplicates.push({
          kind: "confirmed_separate_bid",
          reason: confirmedReason,
          sourceRef: overlaps
            .slice(0, 3)
            .map(
              (o) =>
                `${o.sourceRef} (${formatMinorMoney(o.amountMinor, currency, decimals)})`,
            )
            .join("; "),
          supplierName: `${first.displayName} & ${second.displayName}`,
        });
      } else {
        duplicateBidBlockerCount += 1;
        const overlapPreview = overlaps
          .slice(0, 3)
          .map(
            (o) =>
              `"${o.sourceRef}" (${formatMinorMoney(o.amountMinor, currency, decimals)})`,
          )
          .join(", ");
        blockingReasons.push(
          `${first.displayName} and ${second.displayName} share overlapping source evidence (${overlapPreview}); confirm whether these are genuinely separate bids or discard the duplicate.`,
        );
        exceptions.push({
          kind: "overlapping_supplier_bid",
          message: `${first.displayName} and ${second.displayName} cite identical source evidence and amounts (${overlapPreview}). Matching or distinct supplier IDs alone cannot confirm separate bids.`,
          question: `Confirm whether ${first.displayName} and ${second.displayName} are genuinely separate quotations (with a visible reason) or discard one as a duplicate import.`,
          supplierName: `${first.displayName} / ${second.displayName}`,
        });
      }
    }
  }

  if (duplicateLineBlockerCount > 0) {
    blockingReasons.push(
      `${duplicateLineBlockerCount} duplicate or repeated line item${duplicateLineBlockerCount === 1 ? "" : "s"} must be confirmed as repeated quantities or discarded with a visible reason before ranking.`,
    );
  }

  const evidencedBids = suppliers.filter(
    (s) => !s.isEmptyQuote && s.evidencedConfirmedCount > 0,
  ).length;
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

  if (unconfirmedQuoteCount > 0) {
    blockingReasons.push(
      `${unconfirmedQuoteCount} supplier quote${unconfirmedQuoteCount === 1 ? "" : "s"} had no confirmed, source-referenced prices (estimates alone are never ranked).`,
    );
  }

  if (missingSourceRefTotal > 0) {
    blockingReasons.push(
      `${missingSourceRefTotal} confirmed line item${missingSourceRefTotal === 1 ? "" : "s"} lacked a traceable source reference.`,
    );
  }

  const totalUnresolved = suppliers.reduce(
    (sum, s) => sum + s.unresolvedCount,
    0,
  );
  if (missingScopeCount > 0) {
    blockingReasons.push(
      `${missingScopeCount} unresolved scope item${missingScopeCount === 1 ? "" : "s"} must be clarified (missing prices are never assumed to be zero).`,
    );
  }

  const rankingBlocked =
    hasCurrencyConflict ||
    hasVatConflict ||
    hasUnitConflict ||
    hasInsufficientBids ||
    duplicateLineBlockerCount > 0 ||
    duplicateBidBlockerCount > 0 ||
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

  const revisionDigest = createHash("sha256")
    .update(
      JSON.stringify({
        assumptions: assumptions.map((a) => ({
          amount: a.amountMinor.toString(),
          itemId: a.itemId,
          supplierId: a.supplierId,
        })),
        currency,
        exceptions: exceptions.map((e) => `${e.kind}:${e.supplierName}`),
        projectTitle: input.projectTitle,
        sourceIndex: sourceIndex.map((s) => ({
          amount: s.amountMinor.toString(),
          itemId: s.itemId,
          sourceRef: s.sourceRef,
          supplierId: s.supplierId,
        })),
        suppliers: suppliers.map((s) => ({
          adjusted: s.adjustedTotalMinor?.toString() ?? null,
          confirmed: s.confirmedTotalMinor.toString(),
          id: s.supplierId,
        })),
      }),
      "utf8",
    )
    .digest("hex")
    .slice(0, 8)
    .toUpperCase();
  const revisionId = `REV-${revisionDigest}`;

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
    resolvedDuplicates,
    revisionId,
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
 * to the editable Assumptions and Source Index tabs via immutable Supplier IDs.
 *
 * Expanding scan ranges and per-row Row Check formulas ensure that appended
 * rows, pasted duplicate lines, cleared source references, or unknown supplier
 * IDs in Source Index recalculate or pause ranking cleanly in Excel and Calc.
 */
export function buildQuoteComparisonWorkbook(
  result: QuoteComparisonResultV1,
): Uint8Array {
  const moneyFmt = currencyFormatFor(result.currency);
  const lastRow = result.suppliers.length + 1;
  const summaryRow = lastRow + 1;
  const assumptionRows: CellInputV1[][] =
    result.assumptions.length > 0
      ? result.assumptions.map((entry) => [
          entry.supplierId,
          entry.supplierName,
          entry.itemLabel,
          minorToNumber(entry.amountMinor, result.decimals),
          entry.note,
        ])
      : [["", "None", "No inferred allowances used", 0, "—"]];

  const hasConfirmedSourceRows = result.sourceIndex.length > 0;
  const monitoredExtraSourceRows = hasConfirmedSourceRows ? 30 : 0;
  const sourceScanEnd = Math.max(
    result.sourceIndex.length + monitoredExtraSourceRows + 70,
    200,
  );
  const assumpScanEnd = Math.max(assumptionRows.length + 100, 200);

  // Track owner-confirmed duplicate repeat counts so legitimately confirmed
  // repeated lines pass Row Check while any newly pasted duplicate pauses.
  const sourceAmtCounts = new Map<string, number>();
  const sourceAmtConfirmedRepeat = new Set<string>();
  const itemAmtCounts = new Map<string, number>();
  const itemAmtConfirmedRepeat = new Set<string>();
  const normKey = (value: string) =>
    value.trim().toLowerCase().replace(/\s+/gu, " ");
  for (const entry of result.sourceIndex) {
    const sk = `${normKey(entry.supplierId)}::${normKey(entry.sourceRef)}::${entry.amountMinor.toString()}`;
    const ik = `${normKey(entry.supplierId)}::${normKey(entry.itemLabel)}::${entry.amountMinor.toString()}`;
    sourceAmtCounts.set(sk, (sourceAmtCounts.get(sk) ?? 0) + 1);
    itemAmtCounts.set(ik, (itemAmtCounts.get(ik) ?? 0) + 1);
    if (entry.confirmedRepeat) {
      sourceAmtConfirmedRepeat.add(sk);
      itemAmtConfirmedRepeat.add(ik);
    }
  }

  const buildSourceRowCheckFormula = (
    excelRow: number,
    dupSourceLimit: number,
    dupItemLimit: number,
  ): string => {
    const supplierRange = `Comparison!$A$2:$A$${Math.max(lastRow, 2)}`;
    const blankRowCheck = `AND(TRIM(A${excelRow})="",TRIM(B${excelRow})="",TRIM(C${excelRow})="",NOT(ISNUMBER(D${excelRow})),TRIM(D${excelRow})="",TRIM(E${excelRow})="",TRIM(F${excelRow})="")`;
    const unknownSupplierCheck = `OR(TRIM(A${excelRow})="",COUNTIF(${supplierRange},A${excelRow})=0)`;
    const missingAmountCheck = `NOT(ISNUMBER(D${excelRow}))`;
    const missingSourceCheck = `OR(TRIM(E${excelRow})="",TRIM(E${excelRow})="Source reference missing",TRIM(E${excelRow})="—")`;
    const duplicateCheck = `OR(AND(TRIM(F${excelRow})<>"",COUNTIFS($A$2:$A$${sourceScanEnd},A${excelRow},$F$2:$F$${sourceScanEnd},F${excelRow})>1),COUNTIFS($A$2:$A$${sourceScanEnd},A${excelRow},$E$2:$E$${sourceScanEnd},E${excelRow},$D$2:$D$${sourceScanEnd},D${excelRow})>${dupSourceLimit},AND(TRIM(C${excelRow})<>"",COUNTIFS($A$2:$A$${sourceScanEnd},A${excelRow},$C$2:$C$${sourceScanEnd},C${excelRow},$D$2:$D$${sourceScanEnd},D${excelRow})>${dupItemLimit}))`;
    return `=IF(${blankRowCheck},"",IF(${unknownSupplierCheck},"Unknown supplier",IF(${missingAmountCheck},"Missing amount",IF(${missingSourceCheck},"Missing source",IF(${duplicateCheck},"Duplicate line","OK")))))`;
  };

  const buildSourceRowActionFormula = (excelRow: number): string =>
    `=IF(OR(G${excelRow}="",G${excelRow}="OK"),"",G${excelRow}&" (row "&ROW(A${excelRow})&") — fix or re-import and regenerate")`;

  const sourceRows: CellInputV1[][] = hasConfirmedSourceRows
    ? [
        ...result.sourceIndex.map((entry, idx) => {
          const excelRow = idx + 2;
          const sk = `${normKey(entry.supplierId)}::${normKey(entry.sourceRef)}::${entry.amountMinor.toString()}`;
          const ik = `${normKey(entry.supplierId)}::${normKey(entry.itemLabel)}::${entry.amountMinor.toString()}`;
          const dupSourceLimit = sourceAmtConfirmedRepeat.has(sk)
            ? (sourceAmtCounts.get(sk) ?? 1)
            : 1;
          const dupItemLimit = itemAmtConfirmedRepeat.has(ik)
            ? (itemAmtCounts.get(ik) ?? 1)
            : 1;
          return [
            entry.supplierId,
            entry.supplierName,
            entry.itemLabel,
            minorToNumber(entry.amountMinor, result.decimals),
            entry.sourceRef,
            entry.itemId,
            buildSourceRowCheckFormula(excelRow, dupSourceLimit, dupItemLimit),
            buildSourceRowActionFormula(excelRow),
          ];
        }),
        ...Array.from({ length: monitoredExtraSourceRows }, (_, extraIdx) => {
          const excelRow = result.sourceIndex.length + 2 + extraIdx;
          return [
            null,
            null,
            null,
            null,
            null,
            null,
            buildSourceRowCheckFormula(excelRow, 1, 1),
            buildSourceRowActionFormula(excelRow),
          ];
        }),
      ]
    : [["", "None", "No confirmed line items", 0, "—", "", "", ""]];

  const hasNonScopeBlockers = result.exceptions.some(
    (ex) =>
      ex.kind === "currency_conflict" ||
      ex.kind === "duplicate_line_id" ||
      ex.kind === "duplicate_line_item" ||
      ex.kind === "overlapping_supplier_bid" ||
      ex.kind === "vat_conflict" ||
      ex.kind === "unit_conflict" ||
      ex.kind === "insufficient_bids" ||
      ex.kind === "empty_quote" ||
      ex.kind === "unconfirmed_quote" ||
      ex.kind === "missing_source_ref",
  );

  const comparisonRows: CellInputV1[][] = result.suppliers.map(
    (supplier, idx) => {
      const excelRow = idx + 2;
      const confirmedFormula = `=SUMIF('Source Index'!$A$2:$A$${sourceScanEnd},A${excelRow},'Source Index'!$D$2:$D$${sourceScanEnd})`;
      const inferredFormula = `=SUMIF(Assumptions!$A$2:$A$${assumpScanEnd},A${excelRow},Assumptions!$D$2:$D$${assumpScanEnd})`;
      const missingSourceExpr = `MAX(COUNTIF('Source Index'!$A$2:$A$${sourceScanEnd},A${excelRow})-COUNTIFS('Source Index'!$A$2:$A$${sourceScanEnd},A${excelRow},'Source Index'!$E$2:$E$${sourceScanEnd},"<>")+COUNTIFS('Source Index'!$A$2:$A$${sourceScanEnd},A${excelRow},'Source Index'!$E$2:$E$${sourceScanEnd},"Source reference missing")+COUNTIFS('Source Index'!$A$2:$A$${sourceScanEnd},A${excelRow},'Source Index'!$E$2:$E$${sourceScanEnd},"—"),COUNTIFS('Source Index'!$A$2:$A$${sourceScanEnd},A${excelRow},'Source Index'!$G$2:$G$${sourceScanEnd},"Missing source"))`;
      const duplicateLineExpr = `COUNTIFS('Source Index'!$A$2:$A$${sourceScanEnd},A${excelRow},'Source Index'!$G$2:$G$${sourceScanEnd},"Duplicate line")`;
      const unresolvedFormula = `=MAX(COUNTIF('Source Index'!$A$2:$A$${sourceScanEnd},A${excelRow}),${supplier.confirmedItemCount})-COUNTIFS('Source Index'!$A$2:$A$${sourceScanEnd},A${excelRow},'Source Index'!$D$2:$D$${sourceScanEnd},">-1000000000000",'Source Index'!$D$2:$D$${sourceScanEnd},"<1000000000000")+${missingSourceExpr}+${duplicateLineExpr}+MAX(COUNTIF(Assumptions!$A$2:$A$${assumpScanEnd},A${excelRow}),${supplier.assumptionItemCount})-COUNTIFS(Assumptions!$A$2:$A$${assumpScanEnd},A${excelRow},Assumptions!$D$2:$D$${assumpScanEnd},">-1000000000000",Assumptions!$D$2:$D$${assumpScanEnd},"<1000000000000")+${supplier.unresolvedCount}`;
      const adjustedFormula = `=IF(F${excelRow}>0,"Unresolved",C${excelRow}+D${excelRow})`;
      const statusFormula = supplier.isEmptyQuote
        ? "Empty or unextracted quote"
        : supplier.confirmedItemCount === 0
          ? "Estimates only — no confirmed quote"
          : hasNonScopeBlockers
            ? "Ranking paused — resolve exceptions"
            : `=IF(${duplicateLineExpr}>0,"Duplicate line check required",IF(${missingSourceExpr}>0,"Missing source reference",IF(F${excelRow}>0,"Unresolved scope",IF(D${excelRow}<>0,"Includes inferred allowance","Confirmed scope"))))`;
      return [
        supplier.supplierId,
        supplier.supplierName,
        confirmedFormula,
        inferredFormula,
        adjustedFormula,
        unresolvedFormula,
        supplier.vatBasis,
        statusFormula,
      ];
    },
  );
  if (result.suppliers.length > 0) {
    const matchedSourceRowsExpr = result.suppliers
      .map(
        (_, idx) =>
          `COUNTIF('Source Index'!$A$2:$A$${sourceScanEnd},A${idx + 2})`,
      )
      .join("+");
    const totalMissingSourceExpr = result.suppliers
      .map(
        (_, idx) =>
          `(COUNTIF('Source Index'!$A$2:$A$${sourceScanEnd},A${idx + 2})-COUNTIFS('Source Index'!$A$2:$A$${sourceScanEnd},A${idx + 2},'Source Index'!$E$2:$E$${sourceScanEnd},"<>")+COUNTIFS('Source Index'!$A$2:$A$${sourceScanEnd},A${idx + 2},'Source Index'!$E$2:$E$${sourceScanEnd},"Source reference missing")+COUNTIFS('Source Index'!$A$2:$A$${sourceScanEnd},A${idx + 2},'Source Index'!$E$2:$E$${sourceScanEnd},"—"))`,
      )
      .join("+");
    const EXCEL_MAX_ROW = 1_048_576;
    const sourceOverflowStart = sourceScanEnd + 1;
    const assumpOverflowStart = assumpScanEnd + 1;
    const overflowCheck = `COUNTA('Source Index'!$A$${sourceOverflowStart}:$Z$${EXCEL_MAX_ROW},Assumptions!$A$${assumpOverflowStart}:$Z$${EXCEL_MAX_ROW})>0`;
    const orphanSourceCheck = hasConfirmedSourceRows
      ? `OR(COUNTIF('Source Index'!$G$2:$G$${sourceScanEnd},"Unknown supplier")>0,COUNT('Source Index'!$D$2:$D$${sourceScanEnd})>(${matchedSourceRowsExpr}))`
      : `COUNTIF('Source Index'!$G$2:$G$${sourceScanEnd},"Unknown supplier")>0`;
    const decisionFormula =
      hasNonScopeBlockers || result.suppliers.length < 2
        ? `Ranking paused (${result.blockingReasons.length} blocker${result.blockingReasons.length === 1 ? "" : "s"})`
        : `=IF(${overflowCheck},"Ranking paused — data found past monitored row ${sourceScanEnd}; re-import and regenerate workbook",IF(COUNTIF('Source Index'!$G$2:$G$${sourceScanEnd},"Duplicate line")>0,"Ranking paused — duplicate line in Source Index (see Row Check)",IF(OR(COUNTIF('Source Index'!$G$2:$G$${sourceScanEnd},"Missing source")>0,(${totalMissingSourceExpr})>0),"Ranking paused — missing source reference in Source Index (see Row Check)",IF(${orphanSourceCheck},"Ranking paused — unmapped row in Source Index; re-import and regenerate",IF(F${summaryRow}>0,"Ranking paused — unresolved price or allowance",IF(COUNTIF(E2:E${lastRow},MIN(E2:E${lastRow}))>1,"Tie on adjusted total","Lowest adjusted: "&INDEX(B2:B${lastRow},MATCH(MIN(E2:E${lastRow}),E2:E${lastRow},0))&" (leads by "&TEXT(SMALL(E2:E${lastRow},2)-MIN(E2:E${lastRow}),"0.00")&")"))))))`;
    comparisonRows.push([
      "",
      "Total across suppliers",
      `=SUM(C2:C${lastRow})`,
      `=SUM(D2:D${lastRow})`,
      "",
      `=SUM(F2:F${lastRow})`,
      "",
      decisionFormula,
    ]);
  }

  return buildWorkbook({
    sheets: [
      {
        columnFormats: [
          "auto",
          "auto",
          moneyFmt,
          moneyFmt,
          moneyFmt,
          "integer",
          "auto",
          "auto",
        ],
        columns: [
          "Supplier ID",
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
        columnFormats: ["auto", "auto", "auto", moneyFmt, "auto"],
        columns: [
          "Supplier ID",
          "Supplier",
          "Scope Item",
          "Inferred Allowance",
          "Basis / Assumption",
        ],
        name: "Assumptions",
        rows: assumptionRows,
      },
      {
        columnFormats: [
          "auto",
          "auto",
          "auto",
          moneyFmt,
          "auto",
          "auto",
          "auto",
          "auto",
        ],
        columns: [
          "Supplier ID",
          "Supplier",
          "Scope Item",
          "Quoted Amount",
          "Source Reference",
          "Line ID",
          "Row Check",
          "Row Action",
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
        rows: [
          ...(result.exceptions.length > 0 ||
          result.resolvedDuplicates.length > 0
            ? [
                ...result.exceptions.map((entry) => [
                  entry.kind,
                  entry.supplierName,
                  entry.message,
                  entry.question,
                ]),
                ...result.resolvedDuplicates.map((entry) => [
                  entry.kind,
                  entry.supplierName,
                  `${entry.itemLabel ? `${entry.itemLabel}: ` : ""}${entry.amountMinor !== undefined && entry.amountMinor !== null ? `${formatMinorMoney(entry.amountMinor, result.currency, result.decimals)} — ` : ""}${entry.reason}${entry.sourceRef ? ` [${entry.sourceRef}]` : ""}`,
                  "Resolved by owner",
                ]),
              ]
            : [
                [
                  "none",
                  "All suppliers",
                  "No blocking exceptions detected.",
                  "—",
                ],
              ]),
          [
            "revision",
            "Workbook",
            `Revision ${result.revisionId}. Safe to edit amounts in rows 2–${sourceScanEnd}; any data entered in rows ${sourceScanEnd + 1}–1,048,576 on Source Index or Assumptions pauses ranking automatically — re-import and regenerate both workbook and Word brief for bulk edits or structural row changes.`,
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
      text: `${verdict} This brief is a point-in-time snapshot of workbook revision ${result.revisionId}; re-import and regenerate both files after scope, source or row edits.`,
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

  if (result.resolvedDuplicates.length > 0) {
    blocks.push(
      {
        level: 2,
        text: "Confirmed repeats & discarded duplicates",
        type: "heading",
      },
      {
        items: result.resolvedDuplicates.map(
          (entry) =>
            `${entry.supplierName}${entry.itemLabel ? ` — ${entry.itemLabel}` : ""}${entry.amountMinor !== undefined && entry.amountMinor !== null ? ` (${formatMinorMoney(entry.amountMinor, result.currency, result.decimals)})` : ""}: [${entry.kind}] ${entry.reason}${entry.sourceRef ? ` (${entry.sourceRef})` : ""}`,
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
    subtitle: `Auditable quote comparison brief · Snapshot of workbook revision ${result.revisionId}`,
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
