import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import test from "node:test";

import { extractFile } from "@teyrin/file-extraction";
import { strFromU8, unzipSync } from "fflate";

import {
  buildDocumentHtml,
  buildOfficeFile,
  buildPricedHtml,
  buildPricedWorkbook,
  isNumericText,
  isTotalLabel,
  parseDocumentPlan,
  BUILT_IN_LANGUAGES,
  PRICED_LABELS,
  PROGRAMME_LABELS,
  parsePricedPlan,
  printedWords,
  pricedName,
  pricedWordPlan,
  pricePlan,
  readPricedRequest,
  revisePriced,
  verifyWorkbookFormulas,
} from "./index.js";

type Request = Record<string, unknown>;
const price = (request: Request) => pricePlan(parsePricedPlan(request));
const total = (request: Request, key: string) =>
  price(request)
    .totals.filter((one) => one.key === key)
    .map((one) => one.amount);

const INVOICE: Request = {
  country: "GB",
  date: "2027-01-31",
  from: {
    lines: ["1 High Street", "Leeds"],
    name: "Oak & Co",
    taxNumber: "GB123456789",
  },
  kind: "invoice",
  number: "INV-7",
  paymentDays: 30,
  sections: [
    {
      lines: [
        { description: "Oak door", price: 249.995, quantity: 3, unit: "nr" },
        { description: "Delivery", amount: 40, taxes: ["VAT 5%"] },
        {
          description: "Survey",
          discountPercent: 12.5,
          price: 1.005,
          quantity: 100,
        },
      ],
    },
  ],
  taxes: [
    { name: "VAT 20%", rate: 20 },
    { name: "VAT 5%", rate: 5 },
  ],
  to: { lines: [], name: "Mill Lane Ltd" },
};
(INVOICE["sections"] as { lines: Request[] }[])[0]!.lines[0]!["taxes"] = [
  "VAT 20%",
];
(INVOICE["sections"] as { lines: Request[] }[])[0]!.lines[2]!["taxes"] = [
  "VAT 20%",
];

const BILL: Request = {
  additions: [
    { name: "Preliminaries", percent: 12 },
    { name: "Contingency", amount: 5_000 },
  ],
  country: "AE",
  discount: { percent: 2.5 },
  kind: "bill_of_quantities",
  sections: [
    {
      lines: [
        { description: "Excavate to reduce levels, not exceeding 2 m deep" },
        {
          description: "Excavation",
          price: 18.75,
          quantity: 1234.567,
          ref: "A1",
          unit: "m³",
        },
        { description: "Provisional sum for drains", amount: 7_500, ref: "A2" },
      ],
      name: "Groundworks",
    },
    {
      lines: [
        {
          description: "Blockwork",
          price: 96.333,
          quantity: 412.5,
          ref: "B1",
          unit: "m²",
        },
        { description: "Render", quantity: 380, ref: "B2", unit: "m²" },
      ],
      name: "Walls",
    },
  ],
  taxes: [{ name: "VAT 5%", rate: 5 }],
};

const APPLICATION: Request = {
  country: "AU",
  kind: "payment_application",
  number: "1",
  retentionPercent: 5,
  sections: [
    {
      lines: [
        {
          description: "Site set-up",
          amount: 12_000,
          percentComplete: 100,
          ref: "1",
        },
        {
          description: "Frame",
          amount: 88_333.33,
          percentComplete: 37.5,
          ref: "2",
        },
      ],
    },
  ],
  taxes: [{ name: "GST", rate: 10 }],
};

test("totals are exact, and halves round away from zero", () => {
  const made = price(INVOICE);
  // 3 × 249.995 = 749.985, and 100.5 less 12.5% = 87.9375.
  assert.deepEqual(
    made.sections[0]!.lines.map((one) => one.amount),
    [749.99, 40, 87.94],
  );
  assert.deepEqual(total(INVOICE, "tax"), [167.59, 2]);
  assert.deepEqual(total(INVOICE, "total"), [1047.52]);
  assert.equal(made.plan.dueDate, "2027-03-02");
  assert.deepEqual(made.points, []);
  assert.deepEqual(
    total(
      {
        ...(JSON.parse(
          JSON.stringify(INVOICE)
            .replaceAll("VAT 20%", "Standard")
            .replaceAll("VAT 5%", "Reduced"),
        ) as Request),
        currency: "JPY",
        taxes: [
          { name: "Standard", rate: 10 },
          { name: "Reduced", rate: 8 },
        ],
      },
      "total",
    ),
    [965],
  );
});

test("tax inside prices, withheld tax and earlier payments", () => {
  const inside: Request = {
    currency: "INR",
    country: "IN",
    kind: "invoice",
    lines: [{ description: "Goods", price: 1_000, quantity: 1 }],
    pricesIncludeTax: true,
    taxes: [
      { name: "CGST", rate: 9 },
      { name: "SGST", rate: 9 },
    ],
  };
  assert.deepEqual(total(inside, "net"), [847.46]);
  assert.deepEqual(total(inside, "tax"), [76.27, 76.27]);
  assert.deepEqual(total(inside, "total"), [1_000]);
  const spanish: Request = {
    country: "ES",
    deductions: [{ name: "IRPF", percent: 15 }],
    kind: "invoice",
    lines: [{ description: "Diseño", price: 1_000 }],
    paid: 200,
    taxes: [{ name: "IVA", rate: 21 }],
  };
  assert.deepEqual(total(spanish, "due"), [860]);
  assert.match(
    price(spanish).points[0]!,
    /its number, its date, the seller's name/u,
  );
  const canada: Request = {
    country: "CA",
    kind: "quote",
    lines: [
      { description: "Chair", price: 100 },
      { description: "Book", price: 50, taxes: ["GST"] },
    ],
    taxes: [
      { name: "GST", rate: 5 },
      { name: "PST", rate: 7 },
    ],
  };
  assert.deepEqual(total(canada, "tax"), [7.5, 7]);
});

test("the next application for payment follows from the last", () => {
  assert.deepEqual(total(APPLICATION, "subtotal"), [45_125]);
  assert.deepEqual(total(APPLICATION, "net"), [42_868.75]);
  const second = revisePriced(APPLICATION, {
    next: true,
    number: "2",
    sections: [{ lines: [{ percentComplete: 80, ref: "2" }] }],
  });
  const made = price(second);
  assert.equal(made.plan.previouslyCertified, 42_868.75);
  assert.equal(made.sections[0]!.lines[1]!.previous, 33_125);
  // Whatever is certified over the two adds up to the work done.
  assert.equal(
    Math.round((total(second, "net")[0]! + 42_868.75) * 100) / 100,
    Math.round((12_000 + 70_666.66) * 95) / 100,
  );
  assert.throws(() => revisePriced(INVOICE, { next: true }), /application/u);
});

test("a priced document can be changed line by line", () => {
  const changed = revisePriced(BILL, {
    remove: ["A2"],
    sections: [
      { lines: [{ price: 21, ref: "B2" }], name: "Walls" },
      { lines: [{ amount: 900, description: "Gutters" }], name: "Roof" },
    ],
    title: "Bill 2",
  });
  const made = price(changed);
  assert.equal(made.sections.length, 3);
  assert.equal(made.sections[1]!.lines[1]!.amount, 7_980);
  assert.deepEqual(made.points, []);
  assert.match(price(BILL).points[0]!, /1 line has no price/u);
  assert.throws(() => revisePriced(BILL, { remove: ["Z"] }), /no line "Z"/u);
  assert.throws(
    () => parsePricedPlan({ ...BILL, currency: "POUND" }),
    /three-letter/u,
  );
});

test("the workbook's formulas give the same totals, and it can be changed later", async () => {
  for (const [name, request] of Object.entries({
    APPLICATION: revisePriced(APPLICATION, {
      next: true,
      number: "2",
      sections: [{ lines: [{ percentComplete: 80, ref: "2" }] }],
    }) as Request,
    BILL,
    INVOICE,
    KUWAIT: {
      ...BILL,
      country: "KW",
      language: "ar",
      title: "جدول الكميات",
    } as Request,
    MIXED: {
      ...INVOICE,
      discount: { percent: 3 },
      pricesIncludeTax: true,
    } as Request,
    PLAIN: {
      currency: "USD",
      kind: "quote",
      lines: [{ description: "Work", price: 3, quantity: 2 }],
    } as Request,
  })) {
    const bytes = buildPricedWorkbook(price(request), request);
    const checked = verifyWorkbookFormulas(bytes);
    assert.deepEqual(checked.mismatches, [], name);
    assert.ok(checked.formulaCount > 1, name);
    assert.deepEqual(readPricedRequest(bytes)?.request, request, name);
    if (process.env["TEYRIN_KEEP"])
      writeFileSync(`${process.env["TEYRIN_KEEP"]}/${name}.xlsx`, bytes);
    const word = await buildOfficeFile(
      parseDocumentPlan(pricedWordPlan(price(request))),
    );
    if (process.env["TEYRIN_KEEP"]) {
      writeFileSync(`${process.env["TEYRIN_KEEP"]}/${name}.docx`, word.bytes);
      writeFileSync(
        `${process.env["TEYRIN_KEEP"]}/${name}.html`,
        buildPricedHtml(price(request)),
      );
    }
    const read = await extractFile(
      word.bytes,
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    assert.equal(read.status, "extracted", name);
  }
  // A workbook someone has retyped figures in no longer matches its request.
  const other = buildPricedWorkbook(price(INVOICE), BILL);
  assert.equal(readPricedRequest(other), undefined);
});

test("the printed page is laid out for its country and language", () => {
  const page = (request: Request) => buildPricedHtml(price(request));
  assert.match(page(INVOICE), /size: A4/u);
  assert.match(page(INVOICE), /£1,047\.52/u);
  assert.match(page({ ...INVOICE, country: "US" }), /size: Letter/u);
  assert.match(
    page({ ...INVOICE, country: "DE", language: "de" }),
    /1\.047,52\s€/u,
  );
  assert.match(
    page({
      ...INVOICE,
      country: "IN",
      lines: undefined,
      sections: [
        { lines: [{ description: "x", price: 1234567, taxes: ["VAT 20%"] }] },
      ],
    }),
    /₹14,81,480\.40|₹15,43,208\.75/u,
  );
  const arabic = page({
    ...BILL,
    labels: { Total: "الإجمالي" },
    language: "ar",
  });
  assert.match(arabic, /dir="rtl"/u);
  assert.match(arabic, /الإجمالي/u);
  assert.match(
    page({ ...INVOICE, notes: ["<b>& x</b>"] }),
    /&lt;b&gt;&amp; x/u,
  );
});

test("ordinary documents follow the country and language too", async () => {
  for (const yes of [
    "£1,250.00",
    "1.250,00 €",
    "CHF 1'250.00",
    "12 %",
    "(300)",
    "R$ 4.500,00",
    "₹14,81,480.40",
    "1 250 kr",
    "-5",
    "AED 40",
    "٤٥٬٠٠٠",
  ])
    assert.ok(isNumericText(yes), yes);
  for (const no of ["Phase 2", "12/03/2027", "12.03.2027", "3 doors", "A1", ""])
    assert.ok(!isNumericText(no), no);
  for (const yes of [
    "Total",
    "**Grand total**",
    "Gesamt",
    "合計",
    "المجموع",
    "Totale",
  ])
    assert.ok(isTotalLabel(yes), yes);
  assert.ok(!isTotalLabel("Totally new"));

  const plan = parseDocumentPlan({
    blocks: [
      { level: 1, text: "مقدمة", type: "heading" },
      { text: "هذا **تقرير** قصير.", type: "paragraph" },
      {
        columns: ["البند", "المبلغ"],
        rows: [
          ["عمل", "1,200"],
          ["المجموع", "1,200"],
        ],
        type: "table",
      },
    ],
    country: "SA",
    coverPage: { author: "سارة" },
    includeTableOfContents: true,
    kind: "document",
    language: "ar",
    title: "تقرير",
  });
  assert.equal(plan.kind, "document");
  if (plan.kind !== "document") return;
  const html = buildDocumentHtml(plan);
  assert.match(html, /<html lang="ar" dir="rtl">/u);
  assert.match(html, /المحتويات/u);
  assert.doesNotMatch(html, /Prepared by|Contents/u);
  const { bytes } = await buildOfficeFile(plan);
  if (process.env["TEYRIN_KEEP"])
    writeFileSync(`${process.env["TEYRIN_KEEP"]}/ARABIC.docx`, bytes);
  const xml = strFromU8(unzipSync(bytes)["word/document.xml"]!);
  assert.match(xml, /<w:bidi\/>/u);
  assert.match(xml, /<w:bidiVisual\/>/u);
  assert.match(xml, /<w:rtl\/>/u);
  const american = await buildOfficeFile({
    ...plan,
    country: "US",
    language: "en-US",
  });
  assert.match(
    strFromU8(unzipSync(american.bytes)["word/document.xml"]!),
    /w:w="12240"/u,
  );

  const workbook = await buildOfficeFile(
    parseDocumentPlan({
      kind: "spreadsheet",
      sheets: [
        {
          columnFormats: ["auto", "currency_inr", "auto"],
          columns: ["Item", "Cost", "Price (AED)"],
          name: "A",
          rows: [["x", 5.5, 7.25]],
        },
      ],
      title: "Costs",
    }),
  );
  const styles = strFromU8(unzipSync(workbook.bytes)["xl/styles.xml"]!);
  assert.match(styles, /₹#,##0\.00/u);
  assert.match(styles, /&quot;AED &quot;#,##0\.00/u);
});

test("two rates of one tax are never both put on a line that names neither", () => {
  const bill = (taxes: readonly object[], more: object = {}) => ({
    currency: "EUR",
    kind: "invoice",
    sections: [{ lines: [{ description: "Bread", price: 10, ...more }] }],
    taxes,
  });
  const german = [
    { name: "MwSt. 7 %", rate: 7 },
    { name: "MwSt. 19 %", rate: 19 },
  ];
  assert.throws(() => parsePricedPlan(bill(german)), /every line its taxes/u);
  parsePricedPlan(bill(german, { taxes: ["MwSt. 7 %"] }));
  parsePricedPlan(bill(german, { taxes: ["none"] }));
  assert.throws(
    () => parsePricedPlan(bill(german.slice(1), { taxes: [] })),
    /is empty/u,
  );
  const canadian = [
    { name: "GST", rate: 5 },
    { name: "PST", rate: 7 },
  ];
  parsePricedPlan({ ...bill(canadian), country: "CA", currency: "CAD" });
  assert.throws(
    () => parsePricedPlan({ ...bill(canadian), country: "NZ" }),
    /every line its taxes/u,
  );
});

test("the printed words are built in for the most used languages", () => {
  for (const language of BUILT_IN_LANGUAGES)
    for (const [set, names] of [
      ["priced", PRICED_LABELS],
      ["programme", PROGRAMME_LABELS],
    ] as const) {
      const words = Object.values(printedWords(set, names, language));
      assert.equal(words.length, names.length, `${language} ${set}`);
      assert.ok(
        words.every((word) => word.trim() && word === word.trim()),
        `${language} ${set}`,
      );
      // One list too short would leave its last words in English.
      if (!["fr"].includes(language))
        assert.notEqual(words.at(-1), "Page", `${language} ${set}`);
      assert.notEqual(words.at(-2), names.at(-2), `${language} ${set}`);
    }
  const german = price({
    currency: "EUR",
    // Boxes a model leaves empty count as not given.
    discount: {},
    kind: "invoice",
    labels: { Total: "Endbetrag" },
    title: "",
    language: "de-AT",
    lines: [{ description: "Brot", price: 2 }],
  });
  assert.equal(german.plan.title, "Rechnung");
  assert.equal(german.plan.labels.Total, "Endbetrag");
  assert.deepEqual(printedWords("priced", PRICED_LABELS, "zh-Hant-TW"), {});
  assert.deepEqual(printedWords("priced", PRICED_LABELS, "en"), {});
});

test("a discount can't raise the price, and percentages are worked out here", () => {
  const quote = (more: object, line: object = {}) => ({
    currency: "BRL",
    kind: "quote",
    language: "pt-BR",
    lines: [{ description: "Pneu", price: 420, quantity: 4, ...line }],
    ...more,
  });
  assert.throws(
    () =>
      parsePricedPlan(quote({ additions: [{ amount: 36, name: "Desconto" }] })),
    /Use discount instead/u,
  );
  assert.throws(
    () =>
      parsePricedPlan(
        quote({ additions: [{ amount: 36, name: "Montagem 5%" }] }),
      ),
    /give percent and no amount/u,
  );
  assert.throws(
    () => parsePricedPlan(quote({ taxes: [{ name: "ICMS 18%", rate: 12 }] })),
    /doesn't match its rate/u,
  );
  const right = price(
    quote(
      {
        details: [
          { name: "Orçamento", value: "77" },
          { name: "Obra", value: "Rua A" },
        ],
        discount: { name: "Desconto de 5%", percent: 5 },
        number: "77",
      },
      // Boxes a model fills in with nought, or with the sum already done.
      { amount: 1680, completed: 0, percentComplete: 0 },
    ),
  );
  assert.equal(right.totals.at(-1)!.amount, 1596);
  assert.deepEqual(right.plan.details, [{ name: "Obra", value: "Rua A" }]);
  assert.equal(pricedName(right.plan, " "), "Orçamento 77");
  assert.equal(
    pricedName({ ...right.plan, title: "Orçamento nº 77" }, " "),
    "Orçamento nº 77",
  );
});
