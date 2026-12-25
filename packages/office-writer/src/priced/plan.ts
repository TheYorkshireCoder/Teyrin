import {
  countryOf,
  currencyDecimals,
  currencyOf,
  isCurrency,
} from "../locale.js";
import { DocumentPlanError } from "../plan.js";
import { printedWords } from "../printed-words.js";

/*
 * Documents that carry prices: quotes, invoices, credit notes, purchase
 * orders, applications for payment and bills of quantities. The request gives
 * quantities, prices and rates; every total is worked out here in whole
 * pence, cents or yen, so nothing depends on a model's arithmetic.
 */

export const PRICED_KINDS = [
  "quote",
  "invoice",
  "credit_note",
  "purchase_order",
  "payment_application",
  "bill_of_quantities",
] as const;
export type PricedKindV1 = (typeof PRICED_KINDS)[number];

/** Every word a priced document prints for itself, so it can be translated. */
export const PRICED_LABELS = [
  "Quotation",
  "Invoice",
  "Credit note",
  "Purchase order",
  "Application for payment",
  "Bill of quantities",
  "From",
  "To",
  "Number",
  "Date",
  "Due date",
  "Valid until",
  "Reference",
  "Tax number",
  "Ref",
  "Description",
  "Quantity",
  "Unit",
  "Price",
  "Rate",
  "Discount",
  "Tax",
  "Amount",
  "Contract value",
  "Complete",
  "To date",
  "Previous",
  "This period",
  "Summary",
  "Subtotal",
  "Retention",
  "Previously certified",
  "Net total",
  "Total",
  "Already paid",
  "Amount due",
  "Payment details",
  "Notes",
  "Prices include tax",
  "Page",
] as const;
export type PricedLabelV1 = (typeof PRICED_LABELS)[number];

const TITLES: Readonly<Record<PricedKindV1, PricedLabelV1>> = {
  bill_of_quantities: "Bill of quantities",
  credit_note: "Credit note",
  invoice: "Invoice",
  payment_application: "Application for payment",
  purchase_order: "Purchase order",
  quote: "Quotation",
};

export const MAX_PRICED_LINES = 3_000;

export interface PricedPartyV1 {
  readonly lines: readonly string[];
  readonly name: string;
  readonly taxNumber?: string;
}
export interface PricedTaxV1 {
  readonly name: string;
  /** Per cent. */
  readonly rate: number;
}
export interface PricedLineV1 {
  /** A figure instead of a quantity and price. */
  readonly amount?: number;
  /** Value of the work done so far, instead of percentComplete. */
  readonly completed?: number;
  readonly description: string;
  readonly discountPercent?: number;
  readonly id: string;
  readonly percentComplete?: number;
  /** Value in the previous application. */
  readonly previous?: number;
  readonly price?: number;
  readonly quantity?: number;
  readonly ref?: string;
  /** Names from the document's taxes; all of them when left out. */
  readonly taxes?: readonly string[];
  readonly unit?: string;
}
export interface PricedSectionV1 {
  readonly lines: readonly PricedLineV1[];
  readonly name?: string;
}
/** A percentage of the running total, or a fixed amount. */
export interface PricedShareV1 {
  readonly amount?: number;
  readonly name: string;
  readonly percent?: number;
}
export interface PricedPlanV1 {
  readonly additions: readonly PricedShareV1[];
  readonly country?: string;
  readonly currency: string;
  readonly date?: string;
  /** Tax withheld by the customer, such as CIS, IRPF or TDS. */
  readonly deductions: readonly (PricedShareV1 & { readonly on?: number })[];
  readonly details: readonly {
    readonly name: string;
    readonly value: string;
  }[];
  readonly discount?: PricedShareV1;
  readonly dueDate?: string;
  readonly from?: PricedPartyV1;
  readonly kind: PricedKindV1;
  readonly labels: Readonly<Partial<Record<PricedLabelV1, string>>>;
  readonly language?: string;
  readonly notes: readonly string[];
  readonly number?: string;
  readonly paid?: number;
  readonly payTo: readonly string[];
  readonly previouslyCertified?: number;
  readonly pricesIncludeTax: boolean;
  readonly reference?: string;
  readonly retentionPercent?: number;
  readonly sections: readonly PricedSectionV1[];
  readonly taxes: readonly PricedTaxV1[];
  readonly title: string;
  readonly to?: PricedPartyV1;
  readonly validUntil?: string;
}

type Raw = Readonly<Record<string, unknown>>;

function fail(message: string): never {
  throw new DocumentPlanError(message);
}
function record(value: unknown, where: string): Raw {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(`${where} must be an object.`);
  return value as Raw;
}
function list(value: unknown, where: string, max: number): readonly unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(`${where} must be a list.`);
  if (value.length > max) fail(`${where} can have at most ${max} entries.`);
  return value;
}
function text(value: unknown, where: string, max: number): string {
  if (typeof value !== "string" && typeof value !== "number")
    fail(`${where} must be text.`);
  const clean = String(value)
    .replace(/\r\n?/gu, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]+/gu, " ")
    .trim();
  if (!clean) fail(`${where} is empty.`);
  if (clean.length > max) fail(`${where} is longer than ${max} characters.`);
  return clean;
}
function number(
  value: unknown,
  where: string,
  low = -1e11,
  high = 1e11,
): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    fail(`${where} must be a number, without a currency sign or commas.`);
  if (value < low || value > high)
    fail(`${where} must be between ${low} and ${high}.`);
  return value;
}
function day(value: unknown, where: string): string {
  const iso = text(value, where, 40).slice(0, 10);
  const at = Date.parse(`${iso}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/u.test(iso) ||
    !Number.isFinite(at) ||
    new Date(at).toISOString().slice(0, 10) !== iso
  )
    fail(`${where} must be a real date, YYYY-MM-DD.`);
  return iso;
}
const given = (value: unknown) =>
  value !== undefined &&
  value !== null &&
  value !== "" &&
  !(typeof value === "object" && Object.keys(value).length === 0);
/** The field if it was given, read by `read`. */
function maybe<K extends string, V>(
  raw: Raw,
  name: K,
  read: (value: unknown, where: string) => V,
  where: string = name,
): { readonly [P in K]?: V } {
  return (given(raw[name]) ? { [name]: read(raw[name], where) } : {}) as {
    readonly [P in K]?: V;
  };
}
const words = (max: number) => (value: unknown, where: string) =>
  text(value, where, max);
const percent = (value: unknown, where: string) => number(value, where, 0, 100);
const lines = (value: unknown, where: string, max = 30) =>
  (typeof value === "string"
    ? value.split("\n").filter((one) => one.trim())
    : list(value, where, max)
  ).map((one, index) => text(one, `${where}[${index}]`, 2_000));

function party(value: unknown, where: string): PricedPartyV1 {
  const raw = record(value, where);
  return {
    lines: lines(raw["lines"] ?? raw["address"], `${where}.lines`),
    name: text(raw["name"], `${where}.name`, 200),
    ...maybe(raw, "taxNumber", words(80), `${where}.taxNumber`),
  };
}
/** The one percentage in a name, such as 5 in "VAT 5%". */
function percentIn(name: unknown): number | undefined {
  const found =
    typeof name === "string"
      ? [...name.normalize("NFKC").matchAll(/(\d+(?:[.,]\d+)?)\s*[%٪]/gu)]
      : [];
  return found.length === 1
    ? Number(found[0]![1]!.replace(",", "."))
    : undefined;
}
/** A reduction, in the languages asked for most. */
const REDUCTION =
  /discount|rebate|rabat|nachlass|skonto|remise|r[ée]duction|rabais|descuento|rebaja|desconto|sconto|korting|indirim|diskon|potongan|خصم|تخفيض|छूट|割引|値引|할인|折扣|优惠/iu;

function share(value: unknown, where: string, name?: string): PricedShareV1 {
  const raw = record(value, where);
  if (given(raw["percent"]) === given(raw["amount"]))
    fail(`${where} needs either percent or amount.`);
  // "5% discount" with an amount means somebody did the sum themselves.
  if (given(raw["amount"]) && percentIn(raw["name"]) !== undefined)
    fail(
      `${where}: its name gives a percentage, so give percent and no amount. Teyrin works out the figure.`,
    );
  return {
    name:
      name && !given(raw["name"])
        ? name
        : text(raw["name"], `${where}.name`, 160),
    ...maybe(raw, "amount", (one, at) => number(one, at, 0), `${where}.amount`),
    ...maybe(
      raw,
      "percent",
      (one, at) => number(one, at, 0, 1_000),
      `${where}.percent`,
    ),
  };
}

export function parsePricedPlan(value: unknown): PricedPlanV1 {
  const raw = record(value, "The document");
  const kind = raw["kind"] as PricedKindV1;
  if (!PRICED_KINDS.includes(kind))
    fail(`kind must be one of: ${PRICED_KINDS.join(", ")}.`);
  const country = given(raw["country"])
    ? countryOf(text(raw["country"], "country", 20).toUpperCase())
    : undefined;
  const currency = given(raw["currency"])
    ? text(raw["currency"], "currency", 20).toUpperCase()
    : currencyOf(country);
  if (!currency || !isCurrency(currency))
    fail(
      "currency must be a three-letter code, such as GBP, USD, EUR, INR or AED.",
    );
  const language = given(raw["language"])
    ? text(raw["language"], "language", 20).replaceAll("_", "-")
    : undefined;
  if (language)
    try {
      Intl.getCanonicalLocales(language);
    } catch {
      fail("language must be a language code, such as de or pt-BR.");
    }
  const labelled = given(raw["labels"]) ? record(raw["labels"], "labels") : {};
  const labels = {
    ...printedWords("priced", PRICED_LABELS, language),
    ...Object.fromEntries(
      PRICED_LABELS.flatMap((label) =>
        typeof labelled[label] === "string" && labelled[label].trim()
          ? [[label, text(labelled[label], `labels.${label}`, 80)]]
          : [],
      ),
    ),
  };
  const taxes = list(raw["taxes"], "taxes", 8).map((one, index) => {
    const tax = record(one, `taxes[${index}]`);
    const name = text(tax["name"], `taxes[${index}].name`, 60);
    const rate = number(tax["rate"], `taxes[${index}].rate`, 0, 200);
    const said = percentIn(name);
    if (said !== undefined && said !== rate)
      fail(`taxes[${index}]: "${name}" doesn't match its rate, ${rate}.`);
    return { name, rate };
  });
  if (new Set(taxes.map((one) => one.name)).size !== taxes.length)
    fail(
      "Give each tax its own name, such as VAT 20% and VAT 5%, so lines can say which they have.",
    );
  let count = 0;
  const sections = (
    raw["sections"] === undefined && raw["lines"] !== undefined
      ? [{ lines: raw["lines"] }]
      : list(raw["sections"], "sections", 200)
  ).map((one, sectionIndex): PricedSectionV1 => {
    const where = `sections[${sectionIndex}]`;
    const section = record(one, where);
    return {
      ...maybe(section, "name", words(240), `${where}.name`),
      lines: list(section["lines"], `${where}.lines`, MAX_PRICED_LINES).map(
        (item, index): PricedLineV1 => {
          const at = `${where}.lines[${index}]`;
          const asked = record(item, at);
          // A nought in the other box, or the sum already done, says nothing.
          const spare = (one: string, others: readonly string[]) =>
            others.some((name) => given(asked[name])) &&
            (asked[one] === 0 ||
              (one === "amount" &&
                typeof asked["price"] === "number" &&
                Math.abs(
                  Number(asked["amount"]) -
                    asked["price"] * Number(asked["quantity"] ?? 1),
                ) < 0.005));
          const line = Object.fromEntries(
            Object.entries(asked).filter(
              ([name]) =>
                !(
                  (name === "amount" && spare(name, ["price"])) ||
                  (name === "completed" && spare(name, ["percentComplete"]))
                ),
            ),
          );
          count += 1;
          const has = (name: string) => given(line[name]);
          if (has("amount") && (has("price") || has("quantity")))
            fail(`${at}: give either amount, or quantity and price.`);
          if (has("percentComplete") && has("completed"))
            fail(`${at}: give either percentComplete or completed.`);
          // An empty list could mean "no tax" or "not thought about".
          if (Array.isArray(line["taxes"]) && !has("taxes") && taxes.length)
            fail(
              `${at}.taxes is empty: name the taxes it has from ${taxes.map((tax) => `"${tax.name}"`).join(", ")}, or give ["none"].`,
            );
          const wanted = has("taxes")
            ? list(
                Array.isArray(line["taxes"]) ? line["taxes"] : [line["taxes"]],
                `${at}.taxes`,
                8,
              ).map((name) => text(name, `${at}.taxes`, 60))
            : undefined;
          const unknown = wanted?.find(
            (name) =>
              !/^none$/iu.test(name) && !taxes.some((tax) => tax.name === name),
          );
          if (unknown)
            fail(
              `${at}: there is no tax called "${unknown}". The taxes are: ${taxes.map((tax) => tax.name).join(", ") || "none given"}.`,
            );
          return {
            description: text(line["description"], `${at}.description`, 4_000),
            id: `${sectionIndex + 1}.${index + 1}`,
            ...maybe(line, "amount", number, `${at}.amount`),
            ...maybe(line, "completed", number, `${at}.completed`),
            ...maybe(line, "discountPercent", percent, `${at}.discountPercent`),
            ...maybe(line, "percentComplete", percent, `${at}.percentComplete`),
            ...maybe(line, "previous", number, `${at}.previous`),
            ...maybe(line, "price", number, `${at}.price`),
            ...maybe(line, "quantity", number, `${at}.quantity`),
            ...maybe(line, "ref", words(40), `${at}.ref`),
            ...(wanted
              ? { taxes: wanted.filter((name) => !/^none$/iu.test(name)) }
              : {}),
            ...maybe(line, "unit", words(30), `${at}.unit`),
          };
        },
      ),
    };
  });
  if (count === 0) fail("Give at least one line, in sections[].lines.");
  if (count > MAX_PRICED_LINES)
    fail(`A document can have at most ${MAX_PRICED_LINES} lines.`);
  const date = maybe(raw, "date", day);
  const due = maybe(raw, "dueDate", day);
  const wait = given(raw["paymentDays"])
    ? number(raw["paymentDays"], "paymentDays", 0, 3_650)
    : undefined;
  const plan: PricedPlanV1 = {
    additions: list(raw["additions"], "additions", 20).map((one, index) => {
      const added = share(one, `additions[${index}]`);
      if (REDUCTION.test(added.name))
        fail(
          `additions[${index}] "${added.name.slice(0, 60)}" is a reduction, but additions raise the total. Use discount instead.`,
        );
      return added;
    }),
    ...(country ? { country } : {}),
    currency,
    ...date,
    deductions: list(raw["deductions"], "deductions", 10).map((one, index) => ({
      ...share(one, `deductions[${index}]`),
      ...maybe(
        record(one, "deductions"),
        "on",
        (value, at) => number(value, at, 0),
        `deductions[${index}].on`,
      ),
    })),
    details: list(raw["details"], "details", 20)
      .map((one, index) => {
        const detail = record(one, `details[${index}]`);
        return {
          name: text(detail["name"], `details[${index}].name`, 80),
          value: text(detail["value"], `details[${index}].value`, 400),
        };
      })
      // The document's own number is printed above them already.
      .filter((one) => one.value !== raw["number"]),
    ...(given(raw["discount"])
      ? {
          discount: share(
            raw["discount"],
            "discount",
            (labels as Record<string, string>)["Discount"] ?? "Discount",
          ),
        }
      : {}),
    ...(due.dueDate === undefined && date.date && wait !== undefined
      ? {
          dueDate: new Date(
            Date.parse(`${date.date}T00:00:00Z`) + wait * 86_400_000,
          )
            .toISOString()
            .slice(0, 10),
        }
      : due),
    ...maybe(raw, "from", party),
    kind,
    labels,
    ...(language ? { language } : {}),
    notes: lines(raw["notes"], "notes", 60),
    ...maybe(raw, "number", words(80)),
    ...maybe(raw, "paid", (one, at) => number(one, at, 0)),
    payTo: lines(raw["payTo"], "payTo"),
    ...maybe(raw, "previouslyCertified", number),
    pricesIncludeTax: raw["pricesIncludeTax"] === true,
    ...maybe(raw, "reference", words(200)),
    ...maybe(raw, "retentionPercent", percent),
    sections,
    taxes,
    title: given(raw["title"])
      ? text(raw["title"], "title", 200)
      : ((labels as Record<string, string>)[TITLES[kind]] ?? TITLES[kind]),
    ...maybe(raw, "to", party),
    ...maybe(raw, "validUntil", day),
  };
  // One tax at two rates is never charged twice over: 7% and 19% VAT are for
  // different goods, while a GST and a PST can both fall on the same line.
  const kindOfTax = (name: string) =>
    name.toLowerCase().match(/[\p{L}\p{M}]+/u)?.[0] ?? "";
  const between = taxes.filter((tax) =>
    taxes.some(
      (other) =>
        other.rate !== tax.rate &&
        (kindOfTax(other.name) === kindOfTax(tax.name) ||
          (country !== undefined &&
            !SEVERAL_TAXES.has(country.slice(0, 2)) &&
            tax.rate > 0)),
    ),
  );
  const unsaid = sections
    .flatMap((section) => section.lines)
    .find((line) => line.taxes === undefined);
  if (between.length > 1 && unsaid)
    fail(
      `Several tax rates are listed, so give every line its taxes: a list naming which of ${taxes.map((tax) => `"${tax.name}"`).join(", ")} it has, or none. "${unsaid.description.slice(0, 60)}" does not say.`,
    );
  if (plan.pricesIncludeTax && taxes.length === 0)
    fail("pricesIncludeTax needs taxes, so the tax inside can be shown.");
  return plan;
}

/** Where more than one sales tax can be charged on the same line. */
const SEVERAL_TAXES = new Set(["BR", "CA", "IN", "LK", "PK", "US"]);

// --- The sums ---------------------------------------------------------------

const SCALE = 6;
const ONE = 10n ** BigInt(SCALE);
const exact = (value: number): bigint =>
  BigInt(value.toFixed(SCALE).replace(".", ""));
/** Rounds halves away from zero, as people and spreadsheets do. */
function divide(top: bigint, bottom: bigint): bigint {
  if (bottom < 0n) return divide(-top, -bottom);
  const sign = top < 0n ? -1n : 1n;
  return sign * ((sign * top * 2n + bottom) / (bottom * 2n));
}

export interface PricedAmountV1 {
  readonly line: PricedLineV1;
  /** Line value; missing when the line is a heading or not yet priced. */
  readonly amount?: number;
  /** Applications for payment: the value of the work done so far. */
  readonly toDate?: number;
  readonly previous?: number;
  /** Which tax group the line is in. */
  readonly group: number;
  readonly state: "heading" | "priced" | "unpriced";
}
export interface PricedTotalV1 {
  readonly amount: number;
  readonly key:
    | "addition"
    | "deduction"
    | "discount"
    | "due"
    | "net"
    | "paid"
    | "previous"
    | "retention"
    | "subtotal"
    | "tax"
    | "total";
  readonly name: string;
  /** The rate behind it, where it is a percentage. */
  readonly percent?: number;
  /** The figure a withheld percentage is taken on, when not the net total. */
  readonly on?: number;
}
export interface PricedGroupV1 {
  /** The lines' total, then its share of the total after discounts and so on. */
  readonly lines: number;
  readonly share: number;
  readonly net: number;
  /** Tax in this group by tax, only when prices include it. */
  readonly taxes: readonly number[];
  readonly names: readonly string[];
}
export interface PricedDocumentV1 {
  readonly contract: number;
  readonly decimals: number;
  readonly groups: readonly PricedGroupV1[];
  readonly plan: PricedPlanV1;
  readonly points: readonly string[];
  readonly sections: readonly {
    readonly amount: number;
    readonly lines: readonly PricedAmountV1[];
    readonly name?: string;
    readonly previous: number;
    readonly toDate: number;
  }[];
  readonly totals: readonly PricedTotalV1[];
}

/** Works out every figure. Amounts come back in whole currency, exact to its decimals. */
export function pricePlan(plan: PricedPlanV1): PricedDocumentV1 {
  const decimals = currencyDecimals(plan.currency);
  const minor = 10n ** BigInt(decimals);
  const toMinor = (value: number) => divide(exact(value) * minor, ONE);
  const out = (value: bigint) => Number(value) / Number(minor);
  const ofPercent = (value: bigint, rate: number) =>
    divide(value * exact(rate), 100n * ONE);
  const application = plan.kind === "payment_application";
  const points: string[] = [];

  const groupNames: string[][] = [];
  const groupOf = (line: PricedLineV1) => {
    const names = plan.taxes
      .map((tax) => tax.name)
      .filter((name) => line.taxes === undefined || line.taxes.includes(name));
    const known = groupNames.findIndex(
      (one) => one.join("\n") === names.join("\n"),
    );
    if (known >= 0) return known;
    groupNames.push(names);
    return groupNames.length - 1;
  };
  const groupTotals: bigint[] = [];
  let unpriced = 0;
  let contract = 0n;
  const sections = plan.sections.map((section) => {
    let amount = 0n;
    let toDate = 0n;
    let previous = 0n;
    const lines = section.lines.map((line): PricedAmountV1 => {
      const bare =
        line.amount === undefined &&
        line.price === undefined &&
        line.quantity === undefined &&
        line.unit === undefined;
      if (bare) return { group: -1, line, state: "heading" };
      if (line.amount === undefined && line.price === undefined) {
        unpriced += 1;
        return { group: -1, line, state: "unpriced" };
      }
      const value =
        line.amount !== undefined
          ? divide(
              exact(line.amount) *
                minor *
                (100n * ONE - exact(line.discountPercent ?? 0)),
              100n * ONE * ONE,
            )
          : divide(
              exact(line.quantity ?? 1) *
                exact(line.price!) *
                (100n * ONE - exact(line.discountPercent ?? 0)) *
                minor,
              100n * ONE * ONE * ONE,
            );
      const done = !application
        ? value
        : line.completed !== undefined
          ? toMinor(line.completed)
          : ofPercent(value, line.percentComplete ?? 0);
      const before = toMinor(line.previous ?? 0);
      const group = groupOf(line);
      groupTotals[group] = (groupTotals[group] ?? 0n) + done;
      amount += value;
      toDate += done;
      previous += before;
      if (application && value >= 0n && done > value)
        points.push(
          `${line.ref ?? line.id} ${line.description.slice(0, 60)}: more is claimed than the contract value.`,
        );
      if (application && done < before)
        points.push(
          `${line.ref ?? line.id} ${line.description.slice(0, 60)}: less is claimed than last time.`,
        );
      return {
        amount: out(value),
        group,
        line,
        previous: out(before),
        state: "priced",
        toDate: out(done),
      };
    });
    contract += amount;
    return {
      amount: out(amount),
      lines,
      ...(section.name ? { name: section.name } : {}),
      previous: out(previous),
      toDate: out(toDate),
    };
  });

  const totals: PricedTotalV1[] = [];
  const subtotal = groupTotals.reduce((sum, one) => sum + one, 0n);
  let running = subtotal;
  totals.push({ amount: out(subtotal), key: "subtotal", name: "Subtotal" });
  const apply = (
    key: PricedTotalV1["key"],
    share: PricedShareV1,
    sign: bigint,
  ) => {
    const value =
      sign *
      (share.percent === undefined
        ? toMinor(share.amount!)
        : ofPercent(running, share.percent));
    running += value;
    totals.push({
      amount: out(value),
      key,
      name: share.name,
      ...(share.percent === undefined ? {} : { percent: share.percent }),
    });
  };
  if (plan.discount) apply("discount", plan.discount, -1n);
  for (const one of plan.additions) apply("addition", one, 1n);
  if (plan.retentionPercent)
    apply(
      "retention",
      { name: "Retention", percent: plan.retentionPercent },
      -1n,
    );
  if (plan.previouslyCertified)
    apply(
      "previous",
      { amount: plan.previouslyCertified, name: "Previously certified" },
      -1n,
    );

  // Discounts, retention and so on are shared between lines taxed
  // differently in proportion to their value; the last takes the odd penny.
  let left = running;
  const groups = groupNames.map(
    (
      names,
      index,
    ): PricedGroupV1 & {
      readonly minor: {
        readonly net: bigint;
        readonly taxes: readonly bigint[];
      };
    } => {
      const lines = groupTotals[index]!;
      const share =
        index === groupNames.length - 1
          ? left
          : subtotal === 0n
            ? 0n
            : divide(lines * running, subtotal);
      left -= share;
      const taxes = plan.taxes.map(() => 0n);
      let net = share;
      if (plan.pricesIncludeTax && names.length) {
        const rates = plan.taxes.map((tax) =>
          names.includes(tax.name) ? exact(tax.rate) : 0n,
        );
        const all = rates.reduce((sum, one) => sum + one, 0n);
        net = divide(share * 100n * ONE, 100n * ONE + all);
        let rest = share - net;
        const last = plan.taxes.findLastIndex((tax) =>
          names.includes(tax.name),
        );
        rates.forEach((rate, at) => {
          const value =
            at === last
              ? rest
              : names.includes(plan.taxes[at]!.name)
                ? divide(net * rate, 100n * ONE)
                : 0n;
          taxes[at] = value;
          rest -= value;
        });
      }
      return {
        lines: out(lines),
        minor: { net, taxes },
        names,
        net: out(net),
        share: out(share),
        taxes: taxes.map(out),
      };
    },
  );
  const net = groups.reduce((sum, one) => sum + one.minor.net, 0n);
  if (plan.taxes.length || totals.length > 1)
    totals.push({ amount: out(net), key: "net", name: "Net total" });
  let total = net;
  plan.taxes.forEach((tax, at) => {
    const value = plan.pricesIncludeTax
      ? groups.reduce((sum, one) => sum + one.minor.taxes[at]!, 0n)
      : ofPercent(
          groups
            .filter((one) => one.names.includes(tax.name))
            .reduce((sum, one) => sum + one.minor.net, 0n),
          tax.rate,
        );
    total += value;
    totals.push({
      amount: out(value),
      key: "tax",
      name: tax.name,
      percent: tax.rate,
    });
  });
  totals.push({ amount: out(total), key: "total", name: "Total" });
  let due = total;
  for (const one of plan.deductions) {
    const value =
      one.percent === undefined
        ? toMinor(one.amount!)
        : ofPercent(one.on === undefined ? net : toMinor(one.on), one.percent);
    due -= value;
    totals.push({
      amount: out(-value),
      key: "deduction",
      name: one.name,
      ...(one.on === undefined ? {} : { on: one.on }),
      ...(one.percent === undefined ? {} : { percent: one.percent }),
    });
  }
  if (plan.paid) {
    due -= toMinor(plan.paid);
    totals.push({
      amount: out(-toMinor(plan.paid)),
      key: "paid",
      name: "Already paid",
    });
  }
  if (due !== total)
    totals.push({ amount: out(due), key: "due", name: "Amount due" });

  // What a person would want to know before sending it.
  const invoice = plan.kind === "invoice" || plan.kind === "credit_note";
  if (unpriced)
    points.push(
      `${unpriced} line${unpriced === 1 ? " has" : "s have"} no price and ${unpriced === 1 ? "is" : "are"} not in the total.`,
    );
  if (invoice) {
    const missing = [
      ...(plan.number ? [] : ["its number"]),
      ...(plan.date ? [] : ["its date"]),
      ...(plan.from?.lines.length ? [] : ["the seller's name and address"]),
      ...(plan.to ? [] : ["the customer's name"]),
      ...(plan.taxes.some((tax) => tax.rate > 0) && !plan.from?.taxNumber
        ? ["the seller's tax number"]
        : []),
    ];
    if (missing.length) points.push(`Missing: ${missing.join(", ")}.`);
  }
  if (
    groups.length > 1 &&
    (plan.previouslyCertified ||
      plan.retentionPercent ||
      plan.discount ||
      plan.additions.length)
  )
    points.push(
      "Lines have different taxes, so the discount, additions, retention and earlier payments were shared between them by value.",
    );
  if (due < 0n && plan.kind !== "credit_note")
    points.push("The amount due is less than zero.");
  return {
    contract: out(contract),
    decimals,
    groups: groups.map(({ lines, names, net, share, taxes }) => ({
      lines,
      names,
      net,
      share,
      taxes,
    })),
    plan,
    points: points.slice(0, 30),
    sections,
    totals,
  };
}

// --- Words and numbers as printed -------------------------------------------

export function pricedLabel(plan: PricedPlanV1, label: PricedLabelV1): string {
  return plan.labels[label] ?? label;
}
/** Total names we wrote are translated; the person's own names are kept. */
export const totalName = (plan: PricedPlanV1, total: PricedTotalV1): string =>
  ["addition", "deduction", "discount", "tax"].includes(total.key)
    ? total.name
    : pricedLabel(plan, total.name as PricedLabelV1);

/** The totals worth printing: one that only repeats the next is left out. */
export function shownTotals(
  document: PricedDocumentV1,
): readonly PricedTotalV1[] {
  const { totals } = document;
  return totals.filter((one, index) => {
    const next = totals[index + 1];
    return !(
      next &&
      ((one.key === "subtotal" &&
        ["net", "total"].includes(next.key) &&
        one.amount === next.amount) ||
        (one.key === "net" && next.key === "total"))
    );
  });
}

/** How this document writes numbers, money and dates. */
export function pricedFormats(document: PricedDocumentV1) {
  const { plan } = document;
  const language = plan.language ?? "en";
  const spoken = language.split("-")[0]!;
  let locale = language;
  if (plan.country && !/-[A-Z]{2}\b/u.test(language))
    locale = `${language}-${plan.country}`;
  else if (!plan.country && language === "en") locale = "en-GB";
  // Western digits and the everyday calendar, so figures can be checked.
  const tag = `${locale}-u-ca-gregory-nu-latn`;
  const amounts = new Intl.NumberFormat(tag, {
    maximumFractionDigits: document.decimals,
    minimumFractionDigits: document.decimals,
  });
  const prices = new Intl.NumberFormat(tag, {
    maximumFractionDigits: Math.max(document.decimals, 4),
    minimumFractionDigits: document.decimals,
  });
  const plain = new Intl.NumberFormat(tag, { maximumFractionDigits: 4 });
  const money = new Intl.NumberFormat(tag, {
    currency: plan.currency,
    maximumFractionDigits: document.decimals,
    minimumFractionDigits: document.decimals,
    style: "currency",
  });
  const dates = new Intl.DateTimeFormat(tag, {
    day: "numeric",
    month: "long",
    timeZone: "UTC",
    year: "numeric",
  });
  return {
    amount: (value: number) => amounts.format(value),
    date: (iso: string) => dates.format(Date.parse(`${iso}T00:00:00Z`)),
    money: (value: number) => money.format(value),
    percent: (value: number) => `${plain.format(value)}%`,
    price: (value: number) => prices.format(value),
    quantity: (value: number) => plain.format(value),
    rightToLeft: [
      "ar",
      "dv",
      "fa",
      "he",
      "ps",
      "sd",
      "ug",
      "ur",
      "yi",
    ].includes(spoken),
  };
}

/** The columns a document needs; ones with nothing in them are left out. */
export function pricedColumns(document: PricedDocumentV1) {
  const { plan, sections } = document;
  const lines = sections.flatMap((section) => section.lines);
  const some = (test: (one: PricedAmountV1) => boolean) => lines.some(test);
  const application = plan.kind === "payment_application";
  const measured = some(
    (one) => one.line.quantity !== undefined || one.line.price !== undefined,
  );
  return {
    application,
    discount: !application && some((one) => !!one.line.discountPercent),
    measured: !application && measured,
    previous: application && some((one) => !!one.previous),
    ref: some((one) => one.line.ref !== undefined),
    tax:
      plan.taxes.length > 1 ||
      document.groups.length > 1 ||
      document.groups.some((one) => one.names.length !== plan.taxes.length),
    unit: !application && some((one) => one.line.unit !== undefined),
  };
}

/** Which taxes a line has, in words: "VAT 20%", or a dash for none. */
export const groupName = (group: PricedGroupV1 | undefined): string =>
  !group ? "" : group.names.join(" + ") || "–";

/** Its title and number, with the number said once. */
export function pricedName(plan: PricedPlanV1, between: string): string {
  const title = plan.title.split("\n")[0]!;
  return plan.number && !title.includes(plan.number)
    ? `${title}${between}${plan.number}`
    : title;
}

// --- Changing one -----------------------------------------------------------

const clone = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

/**
 * A new request from an earlier one and what changed. Lines are found by ref,
 * or by the id in the tool's own listing. `next` starts the following
 * application for payment, with this one's values as the previous ones.
 */
export function revisePriced(earlier: Raw, changes: Raw): Raw {
  const { next, remove, sections, ...rest } = changes;
  const made = clone(earlier) as Record<string, unknown> & {
    sections: { name?: string; lines: Record<string, unknown>[] }[];
  };
  if (!Array.isArray(made.sections)) {
    made.sections = [{ lines: (made["lines"] ?? []) as never }];
    delete made["lines"];
  }
  if (next === true) {
    const before = pricePlan(parsePricedPlan(earlier));
    if (before.plan.kind !== "payment_application")
      fail("next only follows an application for payment.");
    before.sections.forEach((section, at) =>
      section.lines.forEach((one, index) => {
        if (one.toDate !== undefined)
          made.sections[at]!.lines[index]!["previous"] = one.toDate;
      }),
    );
    // Everything certified so far: this application and those before it.
    const kept = (key: string) =>
      before.totals.find((one) => one.key === key)?.amount ?? 0;
    const certified = before.totals
      .filter((one) =>
        ["addition", "discount", "retention", "subtotal"].includes(one.key),
      )
      .reduce((sum, one) => sum + one.amount, 0);
    made["previouslyCertified"] = Number(certified.toFixed(before.decimals));
    if (kept("paid")) delete made["paid"];
    for (const name of ["date", "dueDate", "number"]) delete made[name];
  }
  for (const [name, value] of Object.entries(rest)) {
    if (value === null) delete made[name];
    else if (name === "labels" && made[name])
      made[name] = { ...(made[name] as Raw), ...(value as Raw) };
    else made[name] = value;
  }
  const at = new Map<string, Record<string, unknown>>();
  made.sections.forEach((section, one) =>
    section.lines.forEach((line, index) => {
      at.set(`${one + 1}.${index + 1}`, line);
    }),
  );
  // A printed reference wins over a position that happens to look the same.
  for (const section of made.sections)
    for (const line of section.lines)
      if (line["ref"] !== undefined) at.set(String(line["ref"]), line);
  const gone = new Set(
    list(remove, "remove", MAX_PRICED_LINES).map((id) => {
      const line = at.get(String(id));
      if (!line) fail(`There is no line "${String(id)}" to remove.`);
      return line;
    }),
  );
  for (const one of list(sections, "sections", 200)) {
    const section = record(one, "sections");
    const added: Record<string, unknown>[] = [];
    for (const item of list(section["lines"], "lines", MAX_PRICED_LINES)) {
      const { id, ...line } = record(item, "lines") as Record<string, unknown>;
      const key = String(id ?? line["ref"] ?? "");
      const known = key ? at.get(key) : undefined;
      if (id !== undefined && !known) fail(`There is no line "${key}".`);
      if (!known) {
        added.push(line);
        continue;
      }
      const drop = (...names: string[]) =>
        names.forEach((name) => delete known[name]);
      if (line["percentComplete"] !== undefined) drop("completed");
      if (line["completed"] !== undefined) drop("percentComplete");
      if (line["amount"] !== undefined) drop("price", "quantity");
      if (line["price"] !== undefined) drop("amount");
      Object.assign(known, line);
    }
    if (!added.length) continue;
    const home =
      section["name"] === undefined
        ? made.sections.at(-1)
        : made.sections.find((mine) => mine.name === section["name"]);
    if (home) home.lines.push(...added);
    else
      made.sections.push({
        lines: added,
        name: String(section["name"]),
      });
  }
  if (gone.size)
    made.sections = made.sections
      .map((section) => ({
        ...section,
        lines: section.lines.filter((line) => !gone.has(line)),
      }))
      .filter((section) => section.lines.length);
  return made;
}

/** The lines and totals as text, for the model to check and to quote from. */
export function describePriced(document: PricedDocumentV1): readonly string[] {
  const { plan } = document;
  const formats = pricedFormats(document);
  const application = plan.kind === "payment_application";
  return [
    ...document.totals.map(
      (one) =>
        `${one.name}${one.percent !== undefined && one.key !== "tax" ? ` ${one.percent}%` : ""}: ${formats.money(one.amount)}`,
    ),
    "Lines (id | description | value):",
    ...document.sections.flatMap((section) => [
      ...(section.name
        ? [
            `${section.name}: ${formats.amount(application ? section.toDate : section.amount)}`,
          ]
        : []),
      ...section.lines.map(
        (one) =>
          `${one.line.ref ?? one.line.id} | ${one.line.description.replace(/\s+/gu, " ").slice(0, 120)} | ${
            one.state === "heading"
              ? "heading"
              : one.state === "unpriced"
                ? "no price"
                : application
                  ? `${formats.amount(one.toDate!)} of ${formats.amount(one.amount!)}`
                  : formats.amount(one.amount!)
          }`,
      ),
    ]),
  ];
}
