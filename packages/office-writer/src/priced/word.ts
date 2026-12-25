import type { DocumentBlockV1, DocumentPlanV1 } from "../plan.js";
import { pricedFacts } from "./html.js";
import {
  groupName,
  pricedColumns,
  pricedFormats,
  pricedLabel,
  shownTotals,
  totalName,
  type PricedDocumentV1,
  type PricedLabelV1,
  type PricedPartyV1,
} from "./plan.js";

/** The same document as a plan for the Word writer. */
export function pricedWordPlan(
  document: PricedDocumentV1,
): Extract<DocumentPlanV1, { readonly kind: "document" }> {
  const { plan } = document;
  const formats = pricedFormats(document);
  const say = (label: PricedLabelV1) => pricedLabel(plan, label);
  const has = pricedColumns(document);
  const party = (one: PricedPartyV1 | undefined) =>
    one
      ? [
          one.name,
          ...one.lines,
          ...(one.taxNumber ? [`${say("Tax number")}: ${one.taxNumber}`] : []),
        ].join("\n")
      : "";
  const facts = pricedFacts(document);
  const price = plan.kind === "bill_of_quantities" ? "Rate" : "Price";
  const columns = [
    ...(has.ref ? [say("Ref")] : []),
    say("Description"),
    ...(has.application
      ? [
          say("Contract value"),
          say("Complete"),
          say("To date"),
          ...(has.previous ? [say("Previous"), say("This period")] : []),
        ]
      : [
          ...(has.measured ? [say("Quantity")] : []),
          ...(has.unit ? [say("Unit")] : []),
          ...(has.measured ? [say(price)] : []),
          ...(has.discount ? [say("Discount")] : []),
          ...(has.tax ? [say("Tax")] : []),
          `${say("Amount")} (${plan.currency})`,
        ]),
  ];
  const shown = shownTotals(document);
  const blocks: DocumentBlockV1[] = [
    ...(plan.from || plan.to
      ? [
          {
            columns: [
              ...(plan.from ? [say("From")] : []),
              ...(plan.to ? [say("To")] : []),
            ],
            rows: [
              [
                ...(plan.from ? [party(plan.from)] : []),
                ...(plan.to ? [party(plan.to)] : []),
              ],
            ],
            type: "table" as const,
          },
        ]
      : []),
    ...document.sections.flatMap((section): DocumentBlockV1[] => [
      ...(section.name
        ? [{ level: 2 as const, text: section.name, type: "heading" as const }]
        : []),
      {
        columns,
        rows: [
          ...section.lines.map((one) => {
            const { line } = one;
            const priced = one.state === "priced";
            const row = [
              ...(has.ref ? [line.ref ?? ""] : []),
              line.description,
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
                          priced
                            ? formats.amount(one.toDate! - one.previous!)
                            : "",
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
                    ...(has.unit ? [line.unit ?? ""] : []),
                    ...(has.measured
                      ? [
                          line.price === undefined
                            ? ""
                            : formats.price(line.price),
                        ]
                      : []),
                    ...(has.discount
                      ? [
                          line.discountPercent
                            ? formats.percent(line.discountPercent)
                            : "",
                        ]
                      : []),
                    ...(has.tax ? [groupName(document.groups[one.group])] : []),
                    priced ? formats.amount(one.amount!) : "",
                  ]),
            ];
            return row;
          }),
          ...(document.sections.length > 1
            ? [
                columns.map((_, index) =>
                  index === (has.ref ? 1 : 0)
                    ? say("Subtotal")
                    : has.application &&
                        index >= columns.length - (has.previous ? 5 : 3)
                      ? ([
                          formats.amount(section.amount),
                          "",
                          formats.amount(section.toDate),
                          formats.amount(section.previous),
                          formats.amount(section.toDate - section.previous),
                        ][index - (columns.length - (has.previous ? 5 : 3))] ??
                        "")
                      : !has.application && index === columns.length - 1
                        ? formats.amount(section.amount)
                        : "",
                ),
              ]
            : []),
        ],
        type: "table",
      },
    ]),
    {
      columns: [say("Summary"), `${say("Amount")} (${plan.currency})`],
      rows: shown.map((one) => [
        `${totalName(plan, one)}${one.percent !== undefined && !one.name.includes(String(one.percent)) ? ` ${formats.percent(one.percent)}` : ""}`,
        formats.amount(one.amount),
      ]),
      type: "table",
    },
    ...(plan.payTo.length
      ? [
          {
            level: 2 as const,
            text: say("Payment details"),
            type: "heading" as const,
          },
          { text: plan.payTo.join("\n"), type: "paragraph" as const },
        ]
      : []),
    ...(plan.notes.length || plan.pricesIncludeTax
      ? [
          { level: 2 as const, text: say("Notes"), type: "heading" as const },
          ...[
            ...(plan.pricesIncludeTax ? [say("Prices include tax")] : []),
            ...plan.notes,
          ].map((text) => ({ text, type: "paragraph" as const })),
        ]
      : []),
  ];
  return {
    blocks,
    ...(plan.country ? { country: plan.country } : {}),
    kind: "document",
    ...(plan.language ? { language: plan.language } : {}),
    ...(facts.length
      ? {
          subtitle: facts
            .map(([name, value]) => `${name}: ${value}`)
            .join("   "),
        }
      : {}),
    title: plan.title,
  };
}
