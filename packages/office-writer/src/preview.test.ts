import assert from "node:assert/strict";
import test from "node:test";

import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

import {
  buildOfficeFile,
  parseDocumentPlan,
  planOfficePreview,
  readDelimitedView,
  readWorkbookView,
  verifyWorkbookFormulas,
} from "./index.js";
import { formatCellNumber } from "./number-format.js";

const HOSTILE = `<script>alert(1)</script><img src=x onerror="alert(2)">`;

async function workbook(rows: readonly (readonly (number | string)[])[]) {
  return buildOfficeFile(
    parseDocumentPlan({
      kind: "spreadsheet",
      sheets: [
        {
          chart: {
            categories: ["A", "B"],
            series: [{ name: "Cost", values: [1, 2] }],
            type: "bar",
          },
          columnFormats: ["auto", "currency_gbp"],
          columns: ["Line", "Cost"],
          name: "Costs",
          rows,
        },
      ],
      title: "Budget",
    }),
  );
}

test("numbers show the way Excel shows them", () => {
  const shown = (value: number, format: string) =>
    formatCellNumber(value, format).text;
  assert.equal(shown(1234.5, "£#,##0.00"), "£1,234.50");
  assert.equal(shown(0.256, "0.0%"), "25.6%");
  assert.equal(shown(-1200, "#,##0;[Red](#,##0)"), "(1,200)");
  assert.equal(formatCellNumber(-5, "0;[Red]-0").color, "C81E1E");
  assert.equal(shown(45658, "dd/mm/yyyy"), "01/01/2025");
});

test("newer Excel functions are stored so Excel opens them, and shown plainly", async () => {
  const built = await workbook([
    ["One", 100],
    ["Two", 250],
    ["Top", '=MAXIFS(B2:B3,A2:A3,"T*")'],
  ]);
  const sheet = strFromU8(unzipSync(built.bytes)["xl/worksheets/sheet1.xml"]!);
  assert.match(sheet, /<f>_xlfn\.MAXIFS\(/u);
  assert.match(sheet, /<v>250<\/v>/u);
  const cell = readWorkbookView(built.bytes)
    .sheets[0]!.rows.flatMap((row) => row.cells)
    .find((entry) => entry.formula);
  assert.equal(cell?.formula?.startsWith("MAXIFS("), true);
  assert.equal(cell?.text, "£250");
});

test("a formula we cannot work out is unchecked, never a mismatch", async () => {
  const built = await workbook([
    ["One", 100],
    ["Odd", '=WEBSERVICE("https://example.com")'],
  ]);
  const check = verifyWorkbookFormulas(built.bytes);
  assert.equal(check.mismatches.length, 0);
  assert.equal(check.unchecked.length, 1);
});

test("the live sheet carries values, looks and charts, and no scripts", async () => {
  const built = await workbook([
    [HOSTILE, 100],
    ["Total", "=SUM(B2:B2)"],
  ]);
  const view = readWorkbookView(built.bytes);
  assert.equal(view.contractVersion, 1);
  const sheet = view.sheets[0]!;
  assert.equal(sheet.name, "Costs");
  assert.equal(sheet.charts.length, 1);
  assert.doesNotMatch(sheet.charts[0]!.svg, /<script|onerror/iu);
  const cells = sheet.rows.flatMap((row) => row.cells);
  assert.ok(cells.every((cell) => sheet.styles[cell.style]));
  assert.ok(cells.some((cell) => cell.text === HOSTILE));

  const plan = planOfficePreview("xlsx", built.bytes);
  assert.equal(plan.kind, "pages");
  for (const page of plan.kind === "pages" ? plan.pages : []) {
    assert.doesNotMatch(page.html, /<script|<img src=x/iu);
    assert.match(page.html, /Content-Security-Policy/u);
  }
});

test("Word and slide previews are script-free and one page per slide", async () => {
  const document = await buildOfficeFile(
    parseDocumentPlan({
      blocks: [
        { level: 1, text: HOSTILE, type: "heading" },
        { text: HOSTILE, type: "paragraph" },
      ],
      kind: "document",
      title: "Report",
    }),
  );
  const word = planOfficePreview("docx", document.bytes);
  assert.equal(word.kind, "document");
  if (word.kind === "document") {
    const html = word.word.page(0, 1).html + word.word.counter.html;
    assert.doesNotMatch(html, /<script|<img src=x/iu);
    assert.match(html, /&lt;script&gt;/u);
  }
  const deck = await buildOfficeFile(
    parseDocumentPlan({
      kind: "presentation",
      slides: [
        { bullets: [HOSTILE], title: "One" },
        { bullets: ["Two"], title: "Two" },
      ],
      title: "Deck",
    }),
  );
  const slides = planOfficePreview("pptx", deck.bytes);
  assert.equal(slides.kind, "pages");
  if (slides.kind === "pages") {
    assert.equal(slides.pages.length, 3);
    assert.ok(
      slides.pages.every(({ html }) => !/<script|<img src=x/iu.test(html)),
    );
  }
});

test("broken files are refused, and entities in a file are never expanded", async () => {
  assert.throws(() => planOfficePreview("docx", strToU8("not a file")));
  const built = await buildOfficeFile(
    parseDocumentPlan({
      blocks: [{ text: "Hello", type: "paragraph" }],
      kind: "document",
      title: "Report",
    }),
  );
  const parts = unzipSync(built.bytes);
  const padding = `<!--${"x".repeat(9_000)}-->`;
  parts["word/document.xml"] = strToU8(
    strFromU8(parts["word/document.xml"]!)
      .replace(
        /^<\?xml[^>]*>/u,
        `$&${padding}<!DOCTYPE w [<!ENTITY a "BOOM">]>`,
      )
      .replace("Hello", "&a;"),
  );
  let drawn = "";
  try {
    const plan = planOfficePreview("docx", zipSync(parts));
    if (plan.kind === "document") drawn = plan.word.page(0, 1).html;
  } catch {
    // Refusing the file is fine too.
  }
  assert.doesNotMatch(drawn, /BOOM/u);
});

test("a long table is cut short and says how much more there is", () => {
  const text = [
    "Name,Cost",
    ...Array.from({ length: 900 }, (_, i) => `Row ${i},${i}.50`),
  ].join("\n");
  const sheet = readDelimitedView(text, ",", "costs").sheets[0]!;
  assert.equal(sheet.rows.length, 500);
  assert.equal(sheet.moreRows, 401);
  assert.equal(sheet.rows[1]!.cells[1]!.text, "0.50");
  assert.equal(sheet.styles[sheet.rows[1]!.cells[1]!.style]!.align, "right");
});
