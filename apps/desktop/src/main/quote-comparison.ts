export interface VerifiedQuoteItemV1 {
  readonly label: string;
  readonly baseMinor: number;
  readonly vatApplied: boolean;
  readonly vatInclusive: boolean;
  readonly vatRatePct?: number;
  readonly deliveryMinor: number;
  readonly deliveryNote?: string;
  readonly totalMinor: number;
  readonly deltaFromWinnerMinor: number;
  readonly incompleteReason?: string;
}

export interface VerifiedQuoteComparisonV1 {
  readonly currencyCode: "EUR" | "GBP" | "USD";
  readonly currencySymbol: "€" | "£" | "$";
  readonly rankedItems: readonly VerifiedQuoteItemV1[];
  readonly incompleteItems: readonly VerifiedQuoteItemV1[];
  readonly winner?: VerifiedQuoteItemV1;
  readonly runnerUp?: VerifiedQuoteItemV1;
  readonly savingOverSecondMinor?: number;
  readonly deliveryVatCaveat?: {
    readonly itemLabel: string;
    readonly vatRatePct: number;
    readonly adjustedTotalMinor: number;
    readonly adjustedWinnerLabel: string;
    readonly adjustedSavingMinor: number;
  };
}

const CURRENCY_PREFIX_PATTERN = "(?:£|GBP\\s*|\\$|USD\\s*|€|EUR\\s*)";
const AMOUNT_RE = "(\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?)";

const QUOTE_CLAUSE_RE = new RegExp(
  `(?:^|[.;\\n]\\s*|\\b(?:quotes?|options?|suppliers?)\\s*[:.-]?\\s*)(?:(?:quote|option|supplier)\\s+)?([A-Z]|\\d{1,2})\\s+(?:is|costs?|=|:)\\s*(${CURRENCY_PREFIX_PATTERN})${AMOUNT_RE}([^.;\\n]*)`,
  "giu",
);

const SCALE_MULTIPLIER_RE =
  /\b\d+(?:\.\d+)?\s*[km]\b|\b(?:million|thousand|billion)\b/iu;
const RECURRING_TERM_RE =
  /\b(?:per|a\s+(?:month|week|year|day)|\/\s*(?:mo|month|wk|week|yr|year)|monthly|weekly|annually|for\s+\d+\s+(?:months?|weeks?|years?))\b/iu;
const DEDUCTION_TERM_RE =
  /\b(?:less|minus|off|discount|trade[\s-]?in|cashback|rebate)\b/iu;
const BARE_EX_VAT_RE =
  /\b(?:ex(?:cl(?:uding)?)?\.?\s*(?:vat|tax)|\+\s*(?:vat|tax))\b/iu;

const PLUS_VAT_RE =
  /\b(?:plus|\+|excl(?:uding)?\.?|ex\.?)\s*(\d{1,2}(?:\.\d{1,2})?)\s*%\s*(?:vat|tax)\b/iu;
const INC_VAT_RE = /\b(?:inc(?:l(?:uding)?)?\.?|including)\s*(?:vat|tax)\b/iu;
const ALL_IN_RE = /\b(?:all[\s-]?in|total|flat|fixed)\b/iu;
const PLUS_DELIVERY_RE = new RegExp(
  `\\b(?:plus|\\+)\\s*(${CURRENCY_PREFIX_PATTERN})?${AMOUNT_RE}\\s*(?:delivery|shipping|postage|carriage|fee)\\b`,
  "iu",
);
const UNKNOWN_AMOUNT_RE =
  /\b(?:(?:plus|\+)\s*)?(?:delivery|shipping|postage|vat|tax|fees?|total)\s*(?:is\s*)?(?:tbc|tbd|unknown|extra|to\s+be\s+confirmed|\?)\b|\b(?:plus|\+)\s*(?:delivery|shipping|postage|vat|tax)\b(?!\s*(?:£|\$|€|GBP|USD|EUR|\d))/iu;
const EMBEDDED_QUOTE_RE =
  /\b(?:quote|option|supplier)\s+[A-Z0-9]\b|\b[A-Z]\s+(?:is|costs?|=|:)\s*(?:£|\$|€|GBP|USD|EUR)\s*\d/iu;

function resolveCurrency(rawToken: string): {
  readonly code: "EUR" | "GBP" | "USD";
  readonly symbol: "€" | "£" | "$";
} {
  const upper = rawToken.trim().toUpperCase();
  if (upper.startsWith("£") || upper.startsWith("GBP")) {
    return { code: "GBP", symbol: "£" };
  }
  if (upper.startsWith("€") || upper.startsWith("EUR")) {
    return { code: "EUR", symbol: "€" };
  }
  return { code: "USD", symbol: "$" };
}

function toMinorUnits(rawNumber: string): number {
  const normalized = rawNumber.replaceAll(",", "");
  const parsed = Number.parseFloat(normalized);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.round(parsed * 100);
}

export function formatMinorCurrency(
  minor: number,
  symbol: "€" | "£" | "$",
): string {
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100);
  const pence = abs % 100;
  const formattedWhole = whole.toLocaleString("en-GB");
  const sign = minor < 0 ? "-" : "";
  if (pence === 0) return `${sign}${symbol}${formattedWhole}`;
  return `${sign}${symbol}${formattedWhole}.${String(pence).padStart(2, "0")}`;
}

function looksLikeComparisonPrompt(prompt: string): boolean {
  return /\b(?:quotes?|rank|cheapest|lowest|compare|total|saving|difference|all[\s-]?in|vat|delivery|shipping)\b/iu.test(
    prompt,
  );
}

export function evaluateQuoteComparisonV1(
  prompt: string,
  reportConflictingLabel?: (label: string) => void,
): VerifiedQuoteComparisonV1 | null {
  const trimmed = prompt.trim();
  if (trimmed.length < 15 || !looksLikeComparisonPrompt(trimmed)) {
    return null;
  }
  // Fail closed on scale suffixes ("1.5m", "50k"), recurring plans ("a month for 24 months"),
  // or discounts/trade-ins ("less £300 trade-in") so the calculator never emits wrong advice.
  if (
    SCALE_MULTIPLIER_RE.test(trimmed) ||
    RECURRING_TERM_RE.test(trimmed) ||
    DEDUCTION_TERM_RE.test(trimmed)
  ) {
    return null;
  }

  QUOTE_CLAUSE_RE.lastIndex = 0;
  const parsed: VerifiedQuoteItemV1[] = [];
  let currency: {
    readonly code: "EUR" | "GBP" | "USD";
    readonly symbol: "€" | "£" | "$";
  } | null = null;
  let seenVatRatePct: number | undefined;

  let match: RegExpExecArray | null;
  while ((match = QUOTE_CLAUSE_RE.exec(trimmed)) !== null) {
    const label = (match[1] ?? "").toUpperCase();
    const currToken = match[2] ?? "GBP";
    const baseStr = match[3] ?? "0";
    const tail = (match[4] ?? "").trim();

    // Fail closed if another quote clause bled into this quote's tail.
    if (EMBEDDED_QUOTE_RE.test(tail)) {
      return null;
    }

    const itemCurrency = resolveCurrency(currToken);
    // Fail closed on mixed currencies (never compare USD and GBP without an FX rate).
    if (currency && currency.code !== itemCurrency.code) {
      return null;
    }
    if (!currency) currency = itemCurrency;

    const baseMinor = toMinorUnits(baseStr);
    const plusVat = PLUS_VAT_RE.exec(tail);
    const incVat = INC_VAT_RE.test(tail);
    const allIn = ALL_IN_RE.test(tail);
    const deliveryMatch = PLUS_DELIVERY_RE.exec(tail);
    if (deliveryMatch?.[1]) {
      const delCurrency = resolveCurrency(deliveryMatch[1]);
      if (delCurrency.code !== itemCurrency.code) {
        return null;
      }
    }
    const deliveryMinor = deliveryMatch?.[2]
      ? toMinorUnits(deliveryMatch[2])
      : 0;

    // Strip ONLY recognised fragments, then require zero leftover words in tail.
    let remainder = tail;
    if (deliveryMatch) remainder = remainder.replace(deliveryMatch[0], " ");
    if (plusVat) remainder = remainder.replace(plusVat[0], " ");
    // Bare "ex VAT" / "excl. VAT" / "+ VAT" without an explicit rate fails closed.
    if (BARE_EX_VAT_RE.test(remainder)) {
      return null;
    }
    const unknownMatch = UNKNOWN_AMOUNT_RE.exec(remainder);
    const hasUnknown =
      Boolean(unknownMatch) ||
      (!allIn &&
        !plusVat &&
        !incVat &&
        /\b(?:tbc|tbd|unknown)\b/iu.test(remainder));
    if (unknownMatch) {
      remainder = remainder.replace(unknownMatch[0], " ");
    } else if (hasUnknown) {
      remainder = remainder.replace(/\b(?:tbc|tbd|unknown)\b/giu, " ");
    }
    remainder = remainder.replace(
      /\b(?:inc(?:l(?:uding)?)?\.?|including)\s*(?:vat|tax)\b/giu,
      " ",
    );
    remainder = remainder.replace(
      /\b(?:all[\s-]?in|total|flat|fixed)\b/giu,
      " ",
    );
    remainder = remainder.replace(/\b(?:and|with)\b/giu, " ");
    remainder = remainder.replace(/[\s,]+/gu, " ").trim();
    // If any unparsed phrase remains (e.g. "plus £80 fitting", "including fitting"),
    // fail closed rather than silently dropping a cost or condition.
    if (remainder.length > 0 && /[a-z0-9]/iu.test(remainder)) {
      return null;
    }

    const vatRatePct = plusVat?.[1] ? Number.parseFloat(plusVat[1]) : undefined;
    if (vatRatePct !== undefined && Number.isFinite(vatRatePct)) {
      seenVatRatePct = vatRatePct;
    }

    const vatMinor =
      vatRatePct !== undefined && Number.isFinite(vatRatePct)
        ? Math.round((baseMinor * vatRatePct) / 100)
        : 0;
    const totalMinor = baseMinor + vatMinor + deliveryMinor;

    parsed.push({
      baseMinor,
      deliveryMinor,
      deltaFromWinnerMinor: 0,
      label,
      totalMinor,
      vatApplied: vatRatePct !== undefined,
      vatInclusive: incVat || allIn,
      ...(vatRatePct !== undefined ? { vatRatePct } : {}),
      ...(deliveryMinor > 0 ? { deliveryNote: "plus delivery" } : {}),
      ...(hasUnknown
        ? { incompleteReason: "unspecified VAT or delivery charge" }
        : {}),
    });
  }

  // Repeated copies are harmless. A different price or terms need their own label.
  const byLabel = new Map<string, VerifiedQuoteItemV1>();
  for (const item of parsed) {
    const previous = byLabel.get(item.label);
    if (previous && JSON.stringify(previous) !== JSON.stringify(item)) {
      reportConflictingLabel?.(item.label);
      return null;
    }
    byLabel.set(item.label, item);
  }
  const items = [...byLabel.values()];
  if (items.length < 2 || !currency) return null;

  const completeItems = items
    .filter((item) => !item.incompleteReason)
    .sort(
      (a, b) => a.totalMinor - b.totalMinor || a.label.localeCompare(b.label),
    );
  const incompleteItems = items.filter((item) =>
    Boolean(item.incompleteReason),
  );
  const winnerMinor = completeItems[0]?.totalMinor ?? 0;

  const rankedItems = completeItems.map((item) => ({
    ...item,
    deltaFromWinnerMinor: item.totalMinor - winnerMinor,
  }));
  const winner = rankedItems[0];
  const runnerUp = rankedItems[1];
  const savingOverSecondMinor =
    winner && runnerUp ? runnerUp.totalMinor - winner.totalMinor : undefined;

  let deliveryVatCaveat: VerifiedQuoteComparisonV1["deliveryVatCaveat"];
  if (seenVatRatePct !== undefined && rankedItems.length >= 2) {
    const candidate = rankedItems.find(
      (item) => item.vatInclusive && item.deliveryMinor > 0 && !item.vatApplied,
    );
    if (candidate) {
      const deliveryVatMinor = Math.round(
        (candidate.deliveryMinor * seenVatRatePct) / 100,
      );
      const adjustedTotalMinor = candidate.totalMinor + deliveryVatMinor;
      const rescored = rankedItems
        .map((item) => ({
          label: item.label,
          totalMinor:
            item.label === candidate.label
              ? adjustedTotalMinor
              : item.totalMinor,
        }))
        .sort(
          (a, b) =>
            a.totalMinor - b.totalMinor || a.label.localeCompare(b.label),
        );
      if (rescored[0] && rescored[1]) {
        deliveryVatCaveat = {
          adjustedSavingMinor: rescored[1].totalMinor - rescored[0].totalMinor,
          adjustedTotalMinor,
          adjustedWinnerLabel: rescored[0].label,
          itemLabel: candidate.label,
          vatRatePct: seenVatRatePct,
        };
      }
    }
  }

  return {
    currencyCode: currency.code,
    currencySymbol: currency.symbol,
    ...(deliveryVatCaveat ? { deliveryVatCaveat } : {}),
    incompleteItems,
    rankedItems,
    ...(runnerUp ? { runnerUp } : {}),
    ...(savingOverSecondMinor !== undefined ? { savingOverSecondMinor } : {}),
    ...(winner ? { winner } : {}),
  };
}

export function computeVerifiedQuoteComparisonGuidanceV1(
  prompt: string,
): string | undefined {
  let conflictingLabel: string | undefined;
  const result = evaluateQuoteComparisonV1(prompt, (label) => {
    conflictingLabel = label;
  });
  if (!result)
    return conflictingLabel
      ? `The label ${JSON.stringify(conflictingLabel)} is repeated with different prices or terms. Ask the owner to give each quote a distinct label before ranking them.`
      : undefined;

  const sym = result.currencySymbol;
  const fmt = (minor: number) => formatMinorCurrency(minor, sym);
  const lines: string[] = [
    "<verified_calculations>",
    "Arithmetic check for these exact stated figures (double-check if any condition or assumption differs):",
  ];

  if (
    result.winner &&
    result.runnerUp &&
    result.savingOverSecondMinor !== undefined
  ) {
    lines.push(
      `Winner: ${result.winner.label} at ${fmt(result.winner.totalMinor)}, saving ${fmt(result.savingOverSecondMinor)} over ${result.runnerUp.label} (${fmt(result.runnerUp.totalMinor)}).`,
    );
  }

  lines.push("Ranked table (lowest to highest):");
  result.rankedItems.forEach((item, index) => {
    const extra = index === 0 ? "Best" : `+${fmt(item.deltaFromWinnerMinor)}`;
    lines.push(
      `${index + 1}. ${item.label}: ${fmt(item.totalMinor)} (${extra})`,
    );
  });

  if (result.incompleteItems.length > 0) {
    lines.push(
      "Incomplete / unranked (flag before ranking): " +
        result.incompleteItems
          .map((item) => `${item.label} (${item.incompleteReason})`)
          .join(", "),
    );
  }

  if (result.deliveryVatCaveat) {
    const c = result.deliveryVatCaveat;
    lines.push(
      `Assumption caveat: If ${c.vatRatePct}% VAT also applies on top of delivery for ${c.itemLabel}, ${c.itemLabel} becomes ${fmt(c.adjustedTotalMinor)} and ${c.adjustedWinnerLabel} wins by ${fmt(c.adjustedSavingMinor)}.`,
    );
  }

  lines.push(
    "Present a compact 3-column table (`Quote | Total | Extra`) ordered strictly as listed above (skip Rank as a numeric column). Put the winner and saving in the very first sentence.",
  );
  lines.push("</verified_calculations>");
  return lines.join("\n");
}
