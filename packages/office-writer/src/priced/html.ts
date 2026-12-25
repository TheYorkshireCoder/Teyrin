import { DOCUMENT_THEME } from "../docx.js";
import { paperOf } from "../locale.js";
import { escapeXml } from "../xml.js";
import {
  groupName,
  pricedColumns,
  pricedFormats,
  pricedLabel,
  pricedName,
  shownTotals,
  totalName,
  type PricedDocumentV1,
  type PricedLabelV1,
  type PricedPartyV1,
} from "./plan.js";

const FONTS =
  "'Segoe UI', -apple-system, 'Helvetica Neue', Arial, 'Noto Sans', sans-serif";
const multi = (value: string) => escapeXml(value).replaceAll("\n", "<br>");

/** The facts printed beside the title: number, dates and so on. */
export function pricedFacts(
  document: PricedDocumentV1,
): readonly (readonly [string, string])[] {
  const { plan } = document;
  const formats = pricedFormats(document);
  const say = (label: PricedLabelV1) => pricedLabel(plan, label);
  return [
    ...(plan.number ? [[say("Number"), plan.number] as const] : []),
    ...(plan.date ? [[say("Date"), formats.date(plan.date)] as const] : []),
    ...(plan.dueDate
      ? [[say("Due date"), formats.date(plan.dueDate)] as const]
      : []),
    ...(plan.validUntil
      ? [[say("Valid until"), formats.date(plan.validUntil)] as const]
      : []),
    ...(plan.reference ? [[say("Reference"), plan.reference] as const] : []),
    ...plan.details.map((one) => [one.name, one.value] as const),
  ];
}

/** A priced document as a page ready to print to PDF. */
export function buildPricedHtml(document: PricedDocumentV1): string {
  const { plan } = document;
  const t = DOCUMENT_THEME;
  const formats = pricedFormats(document);
  const say = (label: PricedLabelV1) => escapeXml(pricedLabel(plan, label));
  const has = pricedColumns(document);
  const boq = plan.kind === "bill_of_quantities";
  const party = (label: PricedLabelV1, one: PricedPartyV1 | undefined) =>
    one
      ? `<div><h2>${say(label)}</h2><p><b>${escapeXml(one.name)}</b>${one.lines
          .map((line) => `<br>${multi(line)}`)
          .join(
            "",
          )}${one.taxNumber ? `<br>${say("Tax number")}: ${escapeXml(one.taxNumber)}` : ""}</p></div>`
      : "";

  type Cell = readonly [heading: string, className: string];
  const columns: Cell[] = [
    ...(has.ref ? [[say("Ref"), "ref"] as const] : []),
    [say("Description"), "text"],
    ...(has.application
      ? ([
          [say("Contract value"), "n"],
          [say("Complete"), "n"],
          [say("To date"), "n"],
          ...(has.previous
            ? [
                [say("Previous"), "n"] as const,
                [say("This period"), "n"] as const,
              ]
            : []),
        ] as Cell[])
      : [
          ...(has.measured ? [[say("Quantity"), "n"] as const] : []),
          ...(has.unit ? [[say("Unit"), "unit"] as const] : []),
          ...(has.measured
            ? [[say(boq ? "Rate" : "Price"), "n"] as const]
            : []),
          ...(has.discount ? [[say("Discount"), "n"] as const] : []),
          ...(has.tax ? [[say("Tax"), "unit"] as const] : []),
          [`${say("Amount")} (${plan.currency})`, "n"] as const,
        ]),
  ];
  const row = (cells: readonly string[], className = "") =>
    `<tr${className ? ` class="${className}"` : ""}>${cells
      .map((cell, index) => `<td class="${columns[index]![1]}">${cell}</td>`)
      .join("")}</tr>`;
  const named = document.sections.filter((one) => one.name).length;
  const body = document.sections
    .map((section) => {
      const lines = section.lines.map((one) => {
        const { line } = one;
        if (one.state === "heading")
          return `<tr class="lead">${has.ref ? `<td class="ref">${escapeXml(line.ref ?? "")}</td>` : ""}<td colspan="${columns.length - (has.ref ? 1 : 0)}">${multi(line.description)}</td></tr>`;
        const priced = one.state === "priced";
        return row([
          ...(has.ref ? [escapeXml(line.ref ?? "")] : []),
          multi(line.description),
          ...(has.application
            ? [
                priced ? formats.amount(one.amount!) : "",
                priced && one.amount
                  ? formats.percent(
                      Math.round((one.toDate! / one.amount) * 1_000) / 10,
                    )
                  : "",
                priced ? formats.amount(one.toDate!) : "",
                ...(has.previous
                  ? [
                      priced ? formats.amount(one.previous!) : "",
                      priced ? formats.amount(one.toDate! - one.previous!) : "",
                    ]
                  : []),
              ]
            : [
                ...(has.measured
                  ? [
                      line.quantity === undefined
                        ? ""
                        : formats.quantity(line.quantity),
                    ]
                  : []),
                ...(has.unit ? [escapeXml(line.unit ?? "")] : []),
                ...(has.measured
                  ? [line.price === undefined ? "" : formats.price(line.price)]
                  : []),
                ...(has.discount
                  ? [
                      line.discountPercent
                        ? formats.percent(line.discountPercent)
                        : "",
                    ]
                  : []),
                ...(has.tax
                  ? [escapeXml(groupName(document.groups[one.group]))]
                  : []),
                priced ? formats.amount(one.amount!) : "",
              ]),
        ]);
      });
      const total = has.application
        ? [
            formats.amount(section.amount),
            "",
            formats.amount(section.toDate),
            ...(has.previous
              ? [
                  formats.amount(section.previous),
                  formats.amount(section.toDate - section.previous),
                ]
              : []),
          ]
        : [formats.amount(section.amount)];
      const lead = columns.length - total.length;
      return `<tbody>${section.name ? `<tr class="section"><td colspan="${columns.length}">${escapeXml(section.name)}</td></tr>` : ""}${lines.join("")}${
        named > 0 && document.sections.length > 1
          ? `<tr class="sum"><td colspan="${lead}">${section.name ? `${escapeXml(section.name)}: ` : ""}${say("Subtotal")}</td>${total.map((one) => `<td class="n">${one}</td>`).join("")}</tr>`
          : ""
      }</tbody>`;
    })
    .join("");

  // A long bill opens with what each section comes to.
  const summary =
    named > 1 && document.sections.length > 3
      ? `<section class="summary"><h2>${say("Summary")}</h2><table class="totals wide">${document.sections
          .map(
            (one) =>
              `<tr><td>${escapeXml(one.name ?? "")}</td><td class="n">${formats.amount(has.application ? one.toDate : one.amount)}</td></tr>`,
          )
          .join("")}</table></section>`
      : "";
  const shown = shownTotals(document);
  const last = shown.at(-1)!;
  const totals = shown
    .map((one) => {
      const rate =
        one.percent !== undefined && !one.name.includes(String(one.percent))
          ? ` ${formats.percent(one.percent)}`
          : "";
      const strong = one === last ? "due" : one.key === "total" ? "strong" : "";
      return `<tr${strong ? ` class="${strong}"` : ""}><td>${escapeXml(totalName(plan, one))}${rate}</td><td class="n">${one === last || one.key === "total" ? formats.money(one.amount) : formats.amount(one.amount)}</td></tr>`;
    })
    .join("");
  const facts = pricedFacts(document)
    .map(
      ([name, value]) =>
        `<tr><th>${escapeXml(name)}</th><td>${multi(value)}</td></tr>`,
    )
    .join("");

  return `<!DOCTYPE html><html lang="${escapeXml(plan.language ?? "en")}" dir="${formats.rightToLeft ? "rtl" : "ltr"}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escapeXml(plan.title)}</title><style>
@page { size: ${paperOf(plan.country)}; margin: 16mm 16mm 18mm; }
* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; color: #${t.body}; font: 9.5pt/1.45 ${FONTS}; font-variant-numeric: tabular-nums; }
h1, h2, p { margin: 0; }
header { display: flex; justify-content: space-between; gap: 12mm; padding-bottom: 6mm; border-bottom: 2pt solid #${t.accent}; }
h1 { color: #${t.navy}; font-size: 22pt; line-height: 1.15; letter-spacing: -0.01em; overflow-wrap: anywhere; }
header table { width: auto; flex: none; max-width: 85mm; align-self: start; font-size: 9pt; }
header th { padding: 0 0 1mm; color: #${t.muted}; font-weight: 400; text-align: start; vertical-align: top; }
header td { padding: 0 0 1mm; padding-inline-start: 6mm; color: #${t.navy}; font-weight: 600; text-align: end; vertical-align: top; overflow-wrap: anywhere; }
.parties { display: grid; grid-template-columns: 1fr 1fr; gap: 12mm; margin: 6mm 0; }
h2 { margin-bottom: 1mm; color: #${t.muted}; font-size: 8pt; font-weight: 600; }
b { color: #${t.navy}; }
table { width: 100%; border-collapse: collapse; }
thead { display: table-header-group; }
.lines { margin-top: 5mm; }
.lines th { padding: 2mm; background: #${t.navy}; color: #fff; font-size: 8.5pt; font-weight: 600; text-align: start; vertical-align: bottom; }
.lines td { padding: 1.8mm 2mm; border-bottom: 0.5pt solid #${t.rule}; vertical-align: top; overflow-wrap: anywhere; }
tr { break-inside: avoid; }
.n, .lines th.n { text-align: end; white-space: nowrap; overflow-wrap: normal; }
.lines th.n { white-space: normal; }
.ref, .unit { white-space: nowrap; overflow-wrap: normal; }
.lines td.ref { color: #${t.muted}; }
.section td { padding-top: 3.5mm; color: #${t.navy}; font-size: 10.5pt; font-weight: 700; break-after: avoid; }
.lead td { color: #${t.muted}; font-style: italic; }
.sum td { background: #${t.accentSoft}; color: #${t.navy}; font-weight: 700; }
.end { display: flex; justify-content: flex-end; margin-top: 5mm; break-inside: avoid; }
.totals { width: 86mm; }
.totals.wide { width: 100%; }
.totals td { padding: 1.4mm 2mm; border-bottom: 0.5pt solid #${t.rule}; }
.totals .strong td { color: #${t.navy}; font-weight: 700; }
.totals .due td { background: #${t.navy}; border: 0; color: #fff; font-size: 11.5pt; font-weight: 700; padding: 2.4mm 2mm; }
.summary { margin-top: 5mm; }
.foot { display: grid; gap: 4mm; margin-top: 7mm; break-inside: avoid; }
.foot p + p { margin-top: 1.2mm; }
</style></head><body><header><h1>${multi(plan.title)}</h1>${facts ? `<table>${facts}</table>` : ""}</header>${
    plan.from || plan.to
      ? `<div class="parties">${party("From", plan.from)}${party("To", plan.to)}</div>`
      : ""
  }${summary}<table class="lines"><thead><tr>${columns
    .map(([name, className]) => `<th class="${className}">${name}</th>`)
    .join(
      "",
    )}</tr></thead>${body}</table><div class="end"><table class="totals">${totals}</table></div>${
    plan.payTo.length || plan.notes.length || plan.pricesIncludeTax
      ? `<div class="foot">${plan.payTo.length ? `<div><h2>${say("Payment details")}</h2><p>${plan.payTo.map(multi).join("<br>")}</p></div>` : ""}${
          plan.notes.length || plan.pricesIncludeTax
            ? `<div><h2>${say("Notes")}</h2>${[
                ...(plan.pricesIncludeTax ? [say("Prices include tax")] : []),
                ...plan.notes.map(multi),
              ]
                .map((one) => `<p>${one}</p>`)
                .join("")}</div>`
            : ""
        }</div>`
      : ""
  }</body></html>`;
}

/** The title and page number at the foot of each page. */
export function pricedPrintChrome(document: PricedDocumentV1): {
  readonly footerTemplate: string;
  readonly headerTemplate: string;
} {
  const { plan } = document;
  const direction = pricedFormats(document).rightToLeft ? "rtl" : "ltr";
  return {
    footerTemplate: `<div dir="${direction}" style="color:#${DOCUMENT_THEME.muted};display:flex;font-family:${FONTS.replaceAll('"', "")};font-size:7pt;justify-content:space-between;padding:0 16mm;width:100%"><span>${escapeXml(pricedName(plan, " · "))}</span><span>${escapeXml(pricedLabel(plan, "Page"))} <span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`,
    headerTemplate: "<span></span>",
  };
}
