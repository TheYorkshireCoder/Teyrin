import assert from "node:assert/strict";
import test from "node:test";

import { extractFile, parseAndValidateXml } from "@teyrin/file-extraction";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

import {
  auditDeliverableArtifactV1,
  auditPresentationLayout,
  buildDocumentHtml,
  buildOfficeFile,
  cellValue,
  computeSlideLayoutBoxes,
  createDeliverableBundle,
  deriveDocumentPlanFromBundle,
  deriveXmlFromBundle,
  DOCUMENT_THEME,
  documentPrintChrome,
  DocumentPlanError,
  editOfficeFile,
  evaluateFormula,
  expandOvercrowdedSlidesV1,
  normalizeDocumentBlocks,
  parseCellRef,
  parseDocumentPlan,
  registerBundleOutput,
  renderChartSvg,
  renderDiagramSvg,
  updateDeliverableBundle,
  verifyDeliverableConsistency,
  verifyWorkbookFormulas,
  WORK_DELIVERABLE_BUNDLE_VERSION,
  type CellValueV1,
  type SlideBox,
} from "./index.js";

const PPTX =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation" as const;
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document" as const;
const XLSX =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" as const;

test("formulas are worked out for cached values, and unknown ones are left alone", () => {
  const cells = new Map<string, CellValueV1>([
    ["A1", { kind: "number", value: 1200 }],
    ["A2", { kind: "number", value: 1350.5 }],
    ["A3", { formula: "SUM(A1:A2)", kind: "formula" }],
    ["B1", { kind: "text", value: "label" }],
  ]);
  const lookup = (_sheet: string | undefined, column: number, row: number) =>
    cells.get(`${String.fromCharCode(64 + column)}${row}`) ??
    ({ kind: "empty" } as const);
  assert.equal(evaluateFormula("SUM(A1:A2)", lookup), 2550.5);
  assert.equal(evaluateFormula("A3*2-ROUND(A2,0)", lookup), 3750);
  assert.equal(evaluateFormula("AVERAGE(A1:A2)+MAX(A1:B1)", lookup), 2475.25);
  assert.equal(evaluateFormula("$A$1/4%", lookup), 30_000);
  assert.equal(evaluateFormula("VLOOKUP(A1,B1:B2,1)", lookup), undefined);
  assert.equal(
    evaluateFormula("A1+B1", lookup),
    undefined,
    "text in arithmetic",
  );
  assert.equal(evaluateFormula("A1/0", lookup), undefined);
  assert.deepEqual(cellValue("=SUM(B2:B4)"), {
    formula: "SUM(B2:B4)",
    kind: "formula",
  });
  assert.deepEqual(cellValue("12.5"), { kind: "number", value: 12.5 });
  assert.deepEqual(cellValue("1,250"), { kind: "text", value: "1,250" });
  assert.deepEqual(parseCellRef("$AB$12"), { column: 28, row: 12 });
});

test("plans are checked with messages a model can act on", () => {
  assert.throws(
    () => parseDocumentPlan({ kind: "memo", title: "x" }),
    /kind must be/u,
  );
  assert.throws(
    () =>
      parseDocumentPlan({
        kind: "presentation",
        slides: [{ bullets: ["a"] }],
        title: "Deck",
      }),
    /slides\[0\]\.title must be text/u,
  );
  assert.throws(
    () =>
      parseDocumentPlan({
        kind: "presentation",
        slides: [
          {
            chart: {
              categories: ["Q1", "Q2"],
              series: [{ name: "Sales", values: [1] }],
              type: "bar",
            },
            title: "Chart",
          },
        ],
        title: "Deck",
      }),
    /has 1 values for 2 categories/u,
  );
  assert.throws(
    () =>
      parseDocumentPlan({
        kind: "spreadsheet",
        sheets: [{ columns: ["a"], name: "Bad/Name", rows: [] }],
        title: "x",
      }),
    DocumentPlanError,
  );
});

test("a 10-slide deck has a cover, ten slides in order, a chart, a table and notes", async () => {
  const slides = Array.from({ length: 10 }, (_, index) => ({
    bullets: [`Point ${index + 1}a`, `**Bold** point ${index + 1}b`],
    notes: `Say more about part ${index + 1}.`,
    title: `Part ${index + 1}`,
  }));
  slides[3] = {
    chart: {
      categories: ["Q1", "Q2", "Q3"],
      series: [{ name: "Revenue", values: [10, 14, 19] }],
      title: "Revenue",
      type: "bar",
    },
    notes: "Growth slide.",
    title: "Part 4",
  } as never;
  slides[6] = {
    notes: "Costs.",
    table: {
      columns: ["Item", "Cost"],
      rows: [
        ["Groundworks", "48,250"],
        ["Scaffolding", "12,400"],
      ],
    },
    title: "Part 7",
  } as never;
  const plan = parseDocumentPlan({
    kind: "presentation",
    slides,
    subtitle: "From the site manual",
    title: "Site review",
  });
  const built = await buildOfficeFile(plan);
  assert.equal(built.format, "pptx");
  const parts = unzipSync(built.bytes);
  assert.ok(
    Object.keys(parts).some((name) =>
      /^ppt\/charts\/chart\d+\.xml$/u.test(name),
    ),
    "a native chart part",
  );
  const read = await extractFile(built.bytes, PPTX);
  assert.equal(read.summary, "11 slides");
  assert.deepEqual(
    read.units.map((unit) => unit.text.split("\n")[0]),
    [
      "Site review",
      ...Array.from({ length: 10 }, (_, index) => `Part ${index + 1}`),
    ],
  );
  assert.match(read.units[1]!.text, /Bold point 1b/u);
  assert.match(read.units[7]!.text, /Groundworks/u);
  assert.match(
    read.units[10]!.text,
    /Speaker notes:\s*Say more about part 10\./u,
  );
});

test("a Word document keeps its headings, lists and tables", async () => {
  const plan = parseDocumentPlan({
    blocks: [
      { level: 1, text: "Scope", type: "heading" },
      { text: "The works cover **drainage** and paving.", type: "paragraph" },
      { items: ["Survey", "Excavate"], type: "numbered" },
      { level: 1, text: "Costs", type: "heading" },
      { columns: ["Item", "Cost"], rows: [["Pipe", "1,200"]], type: "table" },
    ],
    kind: "document",
    title: "Drainage brief",
  });
  const built = await buildOfficeFile(plan);
  const read = await extractFile(built.bytes, DOCX);
  const text = read.units
    .map((unit) => `${unit.label}\n${unit.text}`)
    .join("\n");
  assert.match(text, /Scope/u);
  assert.match(text, /The works cover drainage and paving\./u);
  assert.match(text, /Item \| Cost/u);
  assert.match(text, /Pipe \| 1,200/u);
});

test("a workbook carries numbers, working formulas with their values, and a chart", async () => {
  const plan = parseDocumentPlan({
    kind: "spreadsheet",
    sheets: [
      {
        chart: {
          categories: ["Groundworks", "Scaffolding"],
          series: [{ name: "Cost", values: [48250, 12400.75] }],
          type: "pie",
        },
        columnFormats: ["auto", "decimal2"],
        columns: ["Line", "Cost"],
        name: "Costs",
        rows: [
          ["Groundworks", 48250],
          ["Scaffolding", "12400.75"],
          ["Total", "=SUM(B2:B3)"],
          ["Whole-number formula", "=B2*2"],
        ],
      },
    ],
    title: "Budget",
  });
  const built = await buildOfficeFile(plan);
  const parts = unzipSync(built.bytes);
  assert.ok(parts["xl/charts/chart1.xml"]);
  const sheetXml = strFromU8(parts["xl/worksheets/sheet1.xml"]!);
  assert.match(sheetXml, /<c r="B2" s="2"><v>48250<\/v><\/c>/u);
  assert.match(sheetXml, /<c r="B5" s="2"><f>B2\*2<\/f><v>96500<\/v><\/c>/u);
  assert.match(strFromU8(parts["xl/workbook.xml"]!), /fullCalcOnLoad="1"/u);
  const read = await extractFile(built.bytes, XLSX);
  assert.match(read.units[0]!.text, /B3 = 12400\.75/u);
  assert.match(
    read.units[0]!.text,
    /B4 = 60650\.75 \(formula =SUM\(B2:B3\)\)/u,
  );
});

/** A workbook shaped like one Excel saves: shared strings and a calc chain. */
function excelLikeWorkbook(): Uint8Array {
  const ns =
    'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const rel = (id: string, type: string, target: string) =>
    `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
  return zipSync({
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/></Types>',
    ),
    "_rels/.rels": strToU8(
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel("rId1", "officeDocument", "xl/workbook.xml")}</Relationships>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel("rId1", "worksheet", "worksheets/sheet1.xml")}${rel("rId2", "sharedStrings", "sharedStrings.xml")}${rel("rId3", "calcChain", "calcChain.xml")}</Relationships>`,
    ),
    "xl/calcChain.xml": strToU8(
      '<?xml version="1.0"?><calcChain xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><c r="B4" i="1"/></calcChain>',
    ),
    "xl/sharedStrings.xml": strToU8(
      '<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="6" uniqueCount="6"><si><t>Month</t></si><si><t>Materials</t></si><si><t>Labour</t></si><si><t>January</t></si><si><t>February</t></si><si><t>March</t></si></sst>',
    ),
    "xl/workbook.xml": strToU8(
      `<?xml version="1.0"?><workbook ${ns}><sheets><sheet name="Costs" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="191029"/></workbook>`,
    ),
    "xl/worksheets/sheet1.xml": strToU8(
      `<?xml version="1.0"?><worksheet ${ns}><dimension ref="A1:C4"/><sheetData>` +
        '<row r="1" spans="1:3"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>' +
        '<row r="2" spans="1:3"><c r="A2" t="s"><v>3</v></c><c r="B2"><v>1200</v></c><c r="C2"><v>800</v></c></row>' +
        '<row r="3" spans="1:3"><c r="A3" t="s"><v>4</v></c><c r="B3"><v>1350.5</v></c><c r="C3"><v>900</v></c></row>' +
        '<row r="4" spans="1:3"><c r="A4" t="s"><v>5</v></c><c r="B4"><v>990</v></c><c r="C4"><v>760</v></c></row>' +
        "</sheetData></worksheet>",
    ),
  });
}

test("add a column to a spreadsheet and total it, as a new file", async () => {
  const original = excelLikeWorkbook();
  const before = Uint8Array.from(original);
  const edited = editOfficeFile(original, "xlsx", [
    {
      cells: [
        { ref: "D1", value: "Total" },
        { ref: "D2", value: "=B2+C2" },
        { ref: "D3", value: "=B3+C3" },
        { ref: "D4", value: "=B4+C4" },
        { ref: "A5", value: "Total" },
        { ref: "B5", value: "=SUM(B2:B4)" },
        { ref: "C5", value: "=SUM(C2:C4)" },
        { ref: "D5", value: "=SUM(D2:D4)" },
      ],
      op: "set_cells",
      sheet: "Costs",
    },
  ]);
  assert.deepEqual(original, before, "the original bytes are untouched");
  assert.deepEqual(edited.changes, [
    "Set 8 cells on Costs (D1, D2, D3, D4, A5, B5, …).",
  ]);
  const parts = unzipSync(edited.bytes);
  assert.equal(
    parts["xl/calcChain.xml"],
    undefined,
    "the stale calculation chain is removed",
  );
  assert.doesNotMatch(strFromU8(parts["[Content_Types].xml"]!), /calcChain/u);
  assert.match(
    strFromU8(parts["xl/workbook.xml"]!),
    /<calcPr calcId="191029" fullCalcOnLoad="1"\/>/u,
  );
  const sheet = strFromU8(parts["xl/worksheets/sheet1.xml"]!);
  assert.match(sheet, /<dimension ref="A1:D5"\/>/u);
  const read = await extractFile(edited.bytes, XLSX);
  const text = read.units[0]!.text;
  assert.match(text, /D1 = Total/u);
  assert.match(text, /D2 = 2000 \(formula =B2\+C2\)/u);
  assert.match(text, /D3 = 2250\.5 \(formula =B3\+C3\)/u);
  assert.match(text, /B5 = 3540\.5 \(formula =SUM\(B2:B4\)\)/u);
  assert.match(
    text,
    /D5 = 6000\.5 \(formula =SUM\(D2:D4\)\)/u,
    "the grand total is right",
  );
  assert.match(text, /A2 = January/u, "shared strings still read");
});

test("Word edits add content under a heading and replace text across runs", async () => {
  const built = await buildOfficeFile(
    parseDocumentPlan({
      blocks: [
        { level: 1, text: "Scope", type: "heading" },
        { text: "Old scope text.", type: "paragraph" },
        { level: 1, text: "Costs", type: "heading" },
        { text: "Costs are **provisional** for now.", type: "paragraph" },
      ],
      kind: "document",
      title: "Brief",
    }),
  );
  const edited = editOfficeFile(built.bytes, "docx", [
    {
      afterHeading: "Scope",
      blocks: [{ items: ["Drainage", "Paving"], type: "bullets" }],
      op: "append_blocks",
    },
    { find: "provisional for", op: "replace_text", replace: "confirmed as of" },
  ]);
  assert.deepEqual(edited.changes, [
    'Added 1 block under "Scope".',
    'Replaced "provisional for" 1 time.',
  ]);
  const read = await extractFile(edited.bytes, DOCX);
  const text = read.units
    .map((unit) => `${unit.label}\n${unit.text}`)
    .join("\n");
  assert.ok(
    text.indexOf("Paving") > 0 &&
      text.indexOf("Paving") < text.indexOf("Costs are"),
    "the list lands in the Scope section",
  );
  assert.match(text, /Costs are confirmed as of now\./u);
  assert.throws(
    () =>
      editOfficeFile(built.bytes, "docx", [
        {
          afterHeading: "Missing",
          blocks: [{ text: "x", type: "paragraph" }],
          op: "append_blocks",
        },
      ]),
    /no heading "Missing"/u,
  );
});

test("deck edits delete and append slides, keeping the deck in order", async () => {
  const built = await buildOfficeFile(
    parseDocumentPlan({
      kind: "presentation",
      slides: [
        { bullets: ["One"], notes: "First notes", title: "First" },
        { bullets: ["Two"], title: "Second" },
      ],
      title: "Deck",
    }),
  );
  // Slide 1 is the cover, so slide 2 is "First".
  const edited = editOfficeFile(built.bytes, "pptx", [
    { op: "delete_slide", slide: 2 },
    {
      op: "append_slides",
      slides: [
        { bullets: ["Three a", "Three b"], title: "Third" },
        { table: { columns: ["A", "B"], rows: [["1", "2"]] }, title: "Fourth" },
      ],
    },
    { find: "Second", op: "replace_text", replace: "2nd" },
  ]);
  assert.deepEqual(edited.changes, [
    "Deleted slide 2.",
    "Added 2 slides at the end.",
    'Replaced "Second" 1 time.',
  ]);
  const read = await extractFile(edited.bytes, PPTX);
  assert.deepEqual(
    read.units.map((unit) => unit.text.split("\n")[0]),
    ["Deck", "2nd", "Third", "Fourth"],
  );
  assert.doesNotMatch(
    read.units.map((unit) => unit.text).join("\n"),
    /First notes/u,
    "the deleted slide's notes go with it",
  );
  assert.match(read.units[3]!.text, /A\s*\|?\s*B/u);
  assert.throws(
    () =>
      editOfficeFile(built.bytes, "pptx", [{ op: "delete_slide", slide: 9 }]),
    /there is no slide 9/u,
  );
});

test("expanded Excel formula evaluator supports logic, conditional aggregates, lookups, dates, text, math, and cycle guards", async () => {
  const cells = new Map<string, CellValueV1>([
    ["A1", { kind: "text", value: "North" }],
    ["A2", { kind: "text", value: "South" }],
    ["A3", { kind: "text", value: "North" }],
    ["A4", { kind: "text", value: "East" }],
    ["B1", { kind: "number", value: 15 }],
    ["B2", { kind: "number", value: 5 }],
    ["B3", { kind: "number", value: 25 }],
    ["B4", { kind: "number", value: 0 }],
    ["C1", { kind: "number", value: 100 }],
    ["C2", { kind: "number", value: 200 }],
    ["C3", { kind: "number", value: 300 }],
    ["C4", { kind: "number", value: 400 }],
    ["D1", { kind: "empty" }],
    ["D2", { kind: "text", value: "  Hello   World  " }],
    ["E1", { formula: "E2+1", kind: "formula" }],
    ["E2", { formula: "E1+1", kind: "formula" }],
    ["F1", { formula: "IFERROR(F1, 0)", kind: "formula" }],
  ]);
  const lookup = (_sheet: string | undefined, column: number, row: number) =>
    cells.get(`${String.fromCharCode(64 + column)}${row}`) ??
    ({ kind: "empty" } as const);

  // Logic & error handling + comparisons
  assert.equal(evaluateFormula('IF(B1>10,"High","Low")', lookup), "High");
  assert.equal(evaluateFormula('IF(B2>10,"High","Low")', lookup), "Low");
  assert.equal(evaluateFormula("IF(B4=0, 99, B1/B4)", lookup), 99);
  assert.equal(evaluateFormula("AND(B1>10, B2<=5, B4=0)", lookup), true);
  assert.equal(evaluateFormula("AND(B1>10, B2>10)", lookup), false);
  assert.equal(evaluateFormula("OR(B2>10, B3>=25)", lookup), true);
  assert.equal(evaluateFormula("NOT(B4<>0)", lookup), true);
  assert.equal(evaluateFormula('IFERROR(B1/B4, "safe")', lookup), "safe");
  assert.equal(evaluateFormula("IFERROR(B1/B2, 0)", lookup), 3);
  assert.equal(evaluateFormula("ISBLANK(D1)", lookup), true);
  assert.equal(evaluateFormula("ISBLANK(B4)", lookup), false);
  assert.equal(evaluateFormula("ISNUMBER(B1)", lookup), true);
  assert.equal(evaluateFormula("ISNUMBER(A1)", lookup), false);

  // Conditional aggregation
  assert.equal(evaluateFormula('SUMIF(B1:B4, ">10")', lookup), 40);
  assert.equal(evaluateFormula('SUMIF(A1:A4, "North", C1:C4)', lookup), 400);
  assert.equal(evaluateFormula('COUNTIF(B1:B4, "<=5")', lookup), 2);
  assert.equal(evaluateFormula('COUNTIF(B1:B4, "<>0")', lookup), 3);
  assert.equal(evaluateFormula('COUNTIF(A1:A4, "north")', lookup), 2);
  assert.equal(
    evaluateFormula('AVERAGEIF(A1:A4, "North", C1:C4)', lookup),
    200,
  );
  assert.equal(evaluateFormula('AVERAGEIF(B1:B4, ">10")', lookup), 20);

  // Lookups
  assert.equal(
    evaluateFormula('VLOOKUP("South", A1:C4, 3, FALSE)', lookup),
    200,
  );
  assert.equal(
    evaluateFormula('VLOOKUP("Missing", A1:C4, 2, 0)', lookup),
    undefined,
  );
  assert.equal(evaluateFormula('XLOOKUP("East", A1:A4, C1:C4)', lookup), 400);
  assert.equal(
    evaluateFormula('XLOOKUP("West", A1:A4, C1:C4, "N/A")', lookup),
    "N/A",
  );
  assert.equal(evaluateFormula('MATCH("East", A1:A4, 0)', lookup), 4);
  assert.equal(
    evaluateFormula('INDEX(C1:C4, MATCH("South", A1:A4, 0))', lookup),
    200,
  );
  assert.equal(evaluateFormula("INDEX(A1:C4, 3, 2)", lookup), 25);

  // Date functions (Excel 1900 serial epoch)
  const jan1_2024 = evaluateFormula("DATE(2024, 1, 1)", lookup);
  assert.equal(jan1_2024, 45292);
  assert.equal(evaluateFormula("YEAR(DATE(2024, 2, 29))", lookup), 2024);
  assert.equal(evaluateFormula("MONTH(DATE(2024, 2, 29))", lookup), 2);
  assert.equal(evaluateFormula("DAY(DATE(2024, 2, 29))", lookup), 29);
  assert.equal(evaluateFormula("DATE(1900, 1, 1)", lookup), 1);
  assert.equal(evaluateFormula("DATE(1900, 3, 1)", lookup), 61);
  assert.equal(
    evaluateFormula("DAY(EOMONTH(DATE(2024, 1, 15), 1))", lookup),
    29,
  );
  assert.equal(
    evaluateFormula(
      'DATEDIF(DATE(2024, 1, 15), DATE(2025, 3, 10), "Y")',
      lookup,
    ),
    1,
  );
  assert.equal(
    evaluateFormula(
      'DATEDIF(DATE(2024, 1, 15), DATE(2025, 3, 10), "M")',
      lookup,
    ),
    13,
  );
  assert.equal(
    evaluateFormula(
      'DATEDIF(DATE(2024, 1, 15), DATE(2025, 3, 10), "YM")',
      lookup,
    ),
    1,
  );
  assert.equal(
    evaluateFormula(
      'DATEDIF(DATE(2024, 1, 15), DATE(2025, 3, 10), "D")',
      lookup,
    ),
    420,
  );
  const todaySerial = evaluateFormula("TODAY()", lookup);
  assert.equal(typeof todaySerial, "number");
  assert.ok((todaySerial as number) > 45_000);

  // Text & math functions + & operator
  assert.equal(evaluateFormula('CONCAT(A1, "-", B1)', lookup), "North-15");
  assert.equal(
    evaluateFormula('CONCATENATE("Region: ", A2)', lookup),
    "Region: South",
  );
  assert.equal(evaluateFormula('A1 & " / " & A2', lookup), "North / South");
  assert.equal(evaluateFormula('LEFT("Teyrin", 3)', lookup), "Tey");
  assert.equal(evaluateFormula('RIGHT("Teyrin", 3)', lookup), "rin");
  assert.equal(evaluateFormula('MID("Teyrin", 2, 4)', lookup), "eyri");
  assert.equal(evaluateFormula('LEN("Teyrin")', lookup), 6);
  assert.equal(evaluateFormula("TRIM(D2)", lookup), "Hello World");
  assert.equal(evaluateFormula('UPPER("teyrin")', lookup), "TEYRIN");
  assert.equal(evaluateFormula('LOWER("TEYRIN")', lookup), "teyrin");
  assert.equal(evaluateFormula("ROUNDUP(1.12, 1)", lookup), 1.2);
  assert.equal(evaluateFormula("ROUNDUP(-1.12, 1)", lookup), -1.2);
  assert.equal(evaluateFormula("ROUNDDOWN(1.98, 1)", lookup), 1.9);
  assert.equal(evaluateFormula("INT(-8.2)", lookup), -9);
  assert.equal(evaluateFormula("MOD(10, 3)", lookup), 1);
  assert.equal(evaluateFormula("POWER(2, 8)", lookup), 256);
  assert.equal(evaluateFormula("SQRT(81)", lookup), 9);
  assert.equal(evaluateFormula("COUNTA(A1:A4, D1)", lookup), 4);

  // Cycle & recursion guards must return undefined cleanly
  assert.equal(evaluateFormula("E1", lookup), undefined);
  assert.equal(evaluateFormula("F1", lookup), undefined);

  // Workbook caches string and boolean formula results properly
  const built = await buildOfficeFile(
    parseDocumentPlan({
      kind: "spreadsheet",
      sheets: [
        {
          columns: ["Item", "Amount", "Flag", "Active"],
          name: "Summary",
          rows: [
            [
              "Alpha",
              120,
              '=IF(B2>100,"High","Low")',
              "=AND(B2>0,ISNUMBER(B2))",
            ],
          ],
        },
      ],
      title: "Formula cache",
    }),
  );
  const sheetXml = strFromU8(
    unzipSync(built.bytes)["xl/worksheets/sheet1.xml"]!,
  );
  assert.match(
    sheetXml,
    /<c r="C2" t="str" s="17"><f>IF\(B2&gt;100,&quot;High&quot;,&quot;Low&quot;\)<\/f><v>High<\/v><\/c>/u,
  );
  assert.match(
    sheetXml,
    /<c r="D2" t="b" s="17"><f>AND\(B2&gt;0,ISNUMBER\(B2\)\)<\/f><v>1<\/v><\/c>/u,
  );
});

test("Word in-place edits preserve <w:pPr> and <w:rPr> formatting and escape XML", async () => {
  const built = await buildOfficeFile(
    parseDocumentPlan({
      blocks: [
        { level: 1, text: "Summary", type: "heading" },
        { text: "Placeholder paragraph.", type: "paragraph" },
        {
          columns: ["Metric", "Value"],
          rows: [["Budget", "100k"]],
          type: "table",
        },
      ],
      kind: "document",
      title: "Styled Memo",
    }),
  );

  // Inject rich <w:pPr> and <w:rPr> (bold, italic, font, size, color, underline)
  // into word/document.xml to verify every run property survives editing.
  const parts = unzipSync(built.bytes);
  const richDocXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    "<w:body>" +
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:jc w:val="center"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Georgia" w:hAnsi="Georgia"/><w:b/><w:color w:val="1F4E79"/><w:sz w:val="32"/></w:rPr><w:t>Executive Summary</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:spacing w:after="240"/></w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Georgia"/><w:sz w:val="24"/></w:rPr><w:t xml:space="preserve">Status is </w:t></w:r>' +
    '<w:r><w:rPr><w:b/><w:i/><w:color w:val="C00000"/><w:u w:val="single"/><w:sz w:val="24"/></w:rPr><w:t>pending</w:t></w:r>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Georgia"/><w:sz w:val="24"/></w:rPr><w:t xml:space="preserve"> review.</w:t></w:r></w:p>' +
    "<w:tbl><w:tr>" +
    '<w:tc><w:tcPr><w:shd w:val="clear" w:fill="E8EEF4"/></w:tcPr>' +
    '<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="2F5B8A"/><w:sz w:val="22"/></w:rPr><w:t>100k</w:t></w:r></w:p></w:tc>' +
    "</w:tr></w:tbl>" +
    "</w:body></w:document>";
  parts["word/document.xml"] = strToU8(richDocXml);
  const styledDocx = zipSync(parts, { level: 6 });

  const edited = editOfficeFile(styledDocx, "docx", [
    { find: "pending review", op: "replace_text", replace: "approved & final" },
    {
      find: "Executive Summary",
      op: "replace_paragraph",
      text: 'Q4 Review <Final> & "Signed"',
    },
    {
      column: 1,
      op: "replace_table_cell",
      row: 1,
      table: 1,
      text: "250k <revised>",
    },
  ]);

  const editedXml = strFromU8(unzipSync(edited.bytes)["word/document.xml"]!);
  // Paragraph properties preserved
  assert.match(editedXml, /<w:pStyle w:val="Heading1"\/>/u);
  assert.match(editedXml, /<w:jc w:val="center"\/>/u);
  assert.match(editedXml, /<w:spacing w:after="240"\/>/u);
  assert.match(editedXml, /<w:shd w:val="clear" w:fill="E8EEF4"\/>/u);
  assert.match(editedXml, /<w:jc w:val="right"\/>/u);
  // Run properties preserved across replace_paragraph, cross-run replace_text, and replace_table_cell
  assert.match(editedXml, /<w:rFonts w:ascii="Georgia" w:hAnsi="Georgia"\/>/u);
  assert.match(editedXml, /<w:color w:val="1F4E79"\/>/u);
  assert.match(editedXml, /<w:sz w:val="32"\/>/u);
  assert.match(editedXml, /<w:color w:val="C00000"\/>/u);
  assert.match(editedXml, /<w:u w:val="single"\/>/u);
  assert.match(editedXml, /<w:color w:val="2F5B8A"\/>/u);
  // Airtight XML escaping verified by clean extraction
  const read = await extractFile(edited.bytes, DOCX);
  const fullText = read.units.map((u) => u.text).join("\n");
  assert.match(fullText, /Q4 Review <Final> & "Signed"/u);
  assert.match(fullText, /Status is approved & final\./u);
  assert.match(fullText, /250k <revised>/u);
});

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=";
const TINY_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

test("PPTX supports themes, metric_cards, two_column, comparison, title layouts, and embedded images", async () => {
  const plan = parseDocumentPlan({
    kind: "presentation",
    slides: [
      {
        layout: "title",
        subtitle: "Quarterly Executive Briefing",
        title: "Section 1: Overview",
      },
      {
        body: "Revenue accelerated across all enterprise segments.",
        layout: "metric_cards",
        metrics: [
          { delta: "+18% YoY", label: "Annual Revenue", value: "£4.2M" },
          { delta: "+4.2 pts", label: "Gross Margin", value: "74.5%" },
          { delta: "-1.1%", label: "Churn Rate", value: "2.3%" },
        ],
        title: "Key Performance Metrics",
      },
      {
        bullets: ["Unified search", "Offline caching"],
        layout: "two_column",
        rightBullets: ["Faster indexing", "Lower memory footprint"],
        title: "Architecture Highlights",
      },
      {
        comparison: {
          left: {
            bullets: ["Manual spreadsheet updates", "High error rate"],
            heading: "Current Process",
          },
          right: {
            bullets: ["Automated formulas", "Visual preview checks"],
            heading: "Proposed Workflow",
          },
        },
        layout: "comparison",
        title: "Before vs After",
      },
      {
        image: {
          caption: "Figure 1: System topology preview",
          dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
        },
        layout: "image",
        title: "Architecture Diagram",
      },
    ],
    subtitle: "Board Review",
    theme: "midnight",
    title: "Q4 Operating Deck",
  });
  const built = await buildOfficeFile(plan);
  assert.equal(built.format, "pptx");
  const parts = unzipSync(built.bytes);
  // Embedded PNG image is stored in ppt/media/
  assert.ok(
    Object.keys(parts).some((name) =>
      /^ppt\/media\/image[\d-]+\.png$/u.test(name),
    ),
    "embedded PNG media part exists",
  );
  // Midnight title background (0B1120) and accent (38BDF8) applied
  const slide2Xml = strFromU8(parts["ppt/slides/slide2.xml"]!);
  assert.match(slide2Xml, /0B1120/iu);
  assert.match(slide2Xml, /38BDF8/iu);

  const read = await extractFile(built.bytes, PPTX);
  assert.equal(read.summary, "6 slides");
  const allText = read.units.map((u) => u.text).join("\n");
  assert.match(allText, /£4\.2M/u);
  assert.match(allText, /Annual Revenue/u);
  assert.match(allText, /\+18% YoY/u);
  assert.match(allText, /Unified search/u);
  assert.match(allText, /Faster indexing/u);
  assert.match(allText, /Current Process/u);
  assert.match(allText, /Proposed Workflow/u);
  assert.match(allText, /Figure 1: System topology preview/u);

  // Validation rejects unsupported themes, invalid images, and >5 MB images
  assert.throws(
    () =>
      parseDocumentPlan({
        kind: "presentation",
        slides: [{ title: "Slide" }],
        theme: "neon",
        title: "Bad theme",
      }),
    DocumentPlanError,
  );
  assert.throws(
    () =>
      parseDocumentPlan({
        kind: "presentation",
        slides: [
          {
            image: {
              base64: Buffer.from("not a valid png image bytes").toString(
                "base64",
              ),
              mediaType: "image/png",
            },
            title: "Bad image",
          },
        ],
        title: "Deck",
      }),
    /valid PNG or JPEG/u,
  );
  const oversized = Buffer.alloc(5 * 1024 * 1024 + 64, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(oversized);
  assert.throws(
    () =>
      parseDocumentPlan({
        kind: "presentation",
        slides: [
          {
            image: {
              base64: oversized.toString("base64"),
              mediaType: "image/png",
            },
            title: "Huge image",
          },
        ],
        title: "Deck",
      }),
    /5 MB/u,
  );
});

test("nested cross-sheet formulas resolve unqualified references on their own sheet", async () => {
  // Summary!A1:A2 sum to 14 and Detail!A1:A2 to 200. Summary!B2 reads
  // Detail!B2, whose =SUM(A1:A2) must add up Detail's cells, not Summary's.
  const plan = parseDocumentPlan({
    kind: "spreadsheet",
    sheets: [
      {
        columns: ["7", "Result"],
        name: "Summary",
        rows: [
          ["7", "=Detail!B2"],
          ["x", "=Detail!B2 * 2"],
        ],
      },
      {
        columns: ["100", "Own total"],
        name: "Detail",
        rows: [["100", "=SUM(A1:A2)"]],
      },
    ],
    title: "Nested",
  });
  const check = async (bytes: Uint8Array) => {
    const xml = strFromU8(unzipSync(bytes)["xl/worksheets/sheet1.xml"]!);
    assert.match(xml, /<c r="B2"[^>]*><f>Detail!B2<\/f><v>200<\/v>/u);
    assert.match(xml, /<c r="B3"[^>]*><f>Detail!B2 \* 2<\/f><v>400<\/v>/u);
    assert.doesNotMatch(xml, /<v>14<\/v>/u);
    const text = (await extractFile(bytes, XLSX)).units[0]!.text;
    assert.match(text, /B2 = 200 \(formula =Detail!B2\)/u);
    assert.match(text, /B3 = 400 \(formula =Detail!B2 \* 2\)/u);
  };
  const built = await buildOfficeFile(plan);
  await check(built.bytes);
  // Editing the workbook recomputes the same cached values.
  const edited = editOfficeFile(built.bytes, "xlsx", [
    {
      cells: [{ ref: "C2", value: "=Detail!B2" }],
      op: "set_cells",
      sheet: "Summary",
    },
  ]);
  await check(edited.bytes);
  const editedText = (await extractFile(edited.bytes, XLSX)).units[0]!.text;
  assert.match(editedText, /C2 = 200 \(formula =Detail!B2\)/u);
});

test("documents print as styled, script-free HTML and Word files carry the house style", async () => {
  const plan = parseDocumentPlan({
    blocks: [
      { level: 1, text: "Summary <script>alert(1)</script>", type: "heading" },
      { text: "Revenue grew **18%**.", type: "paragraph" },
      { text: "Approve the plan.", type: "quote" },
      {
        columns: ["Metric", "Value"],
        rows: [
          ["Revenue", "£1,240"],
          ["Margin", "71%"],
        ],
        type: "table",
      },
    ],
    kind: "document",
    title: "Review & plan",
  });
  assert.equal(plan.kind, "document");
  if (plan.kind !== "document") return;

  assert.equal(plan.kind, "document");
  const html = buildDocumentHtml(plan);
  assert.doesNotMatch(html, /<script/u);
  assert.match(html, /&lt;script&gt;/u);
  assert.match(html, /<title>Review &amp; plan<\/title>/u);
  assert.match(html, /default-src 'none'/u);
  assert.match(html, /<strong>18%<\/strong>/u);
  assert.match(html, /<td class="num">£1,240<\/td>/u);
  assert.match(html, /<blockquote>/u);
  const chrome = documentPrintChrome("A <b>title</b>");
  assert.match(chrome.footerTemplate, /pageNumber/u);
  assert.match(chrome.headerTemplate, /A &lt;b&gt;title&lt;\/b&gt;/u);

  const file = await buildOfficeFile(plan);
  const parts = unzipSync(file.bytes);
  const styles = strFromU8(parts["word/styles.xml"]!);
  assert.match(styles, new RegExp(DOCUMENT_THEME.navy, "u"));
  const documentXml = strFromU8(parts["word/document.xml"]!);
  assert.match(
    documentXml,
    new RegExp(`w:fill="${DOCUMENT_THEME.tableHeader}"`, "u"),
  );
  assert.ok(
    Object.keys(parts).some((name) => /^word\/footer\d*\.xml$/u.test(name)),
  );
});

test("PPTX embeds real PNG and JPEG images via pptxgenjs with valid media bytes and relationships", async () => {
  const plan = parseDocumentPlan({
    kind: "presentation",
    slides: [
      {
        image: {
          base64: TINY_PNG_BASE64,
          caption: "PNG topology figure",
          mediaType: "image/png",
        },
        layout: "image",
        title: "PNG Slide",
      },
      {
        bullets: ["Verified JPEG payload", "Side-by-side layout"],
        image: {
          caption: "JPEG snapshot",
          dataUrl: `data:image/jpeg;base64,${TINY_JPEG_BASE64}`,
        },
        layout: "image",
        title: "JPEG Slide",
      },
    ],
    title: "Image Embedding Verification",
  });

  const built = await buildOfficeFile(plan);
  assert.equal(built.format, "pptx");

  const parts = unzipSync(built.bytes);
  const pngName = Object.keys(parts).find((name) =>
    /^ppt\/media\/image[\d-]+\.png$/u.test(name),
  );
  const jpegName = Object.keys(parts).find((name) =>
    /^ppt\/media\/image[\d-]+\.jpe?g$/u.test(name),
  );
  assert.ok(pngName, "embedded PNG media part exists");
  assert.ok(jpegName, "embedded JPEG media part exists");
  assert.deepEqual(
    Buffer.from(parts[pngName]!),
    Buffer.from(TINY_PNG_BASE64, "base64"),
    "embedded PNG bytes match source",
  );
  assert.deepEqual(
    Buffer.from(parts[jpegName]!),
    Buffer.from(TINY_JPEG_BASE64, "base64"),
    "embedded JPEG bytes match source",
  );

  // Slide 1 is the cover; slide 2 is PNG Slide; slide 3 is JPEG Slide.
  const slide2Xml = strFromU8(parts["ppt/slides/slide2.xml"]!);
  const slide3Xml = strFromU8(parts["ppt/slides/slide3.xml"]!);
  assert.match(slide2Xml, /<p:pic>[\s\S]*<a:blip r:embed="rId\d+"/u);
  assert.match(slide3Xml, /<p:pic>[\s\S]*<a:blip r:embed="rId\d+"/u);

  const slide2Rels = strFromU8(parts["ppt/slides/_rels/slide2.xml.rels"]!);
  const slide3Rels = strFromU8(parts["ppt/slides/_rels/slide3.xml.rels"]!);
  assert.match(slide2Rels, /Target="\.\.\/media\/image[\d-]+\.png"/u);
  assert.match(slide3Rels, /Target="\.\.\/media\/image[\d-]+\.jpe?g"/u);

  const read = await extractFile(built.bytes, PPTX);
  assert.equal(read.summary, "3 slides");
  const allText = read.units.map((u) => u.text).join("\n");
  assert.match(allText, /PNG topology figure/u);
  assert.match(allText, /JPEG snapshot/u);
  assert.match(allText, /Verified JPEG payload/u);
});

function boxesOverlap(a: SlideBox, b: SlideBox): boolean {
  const eps = 1e-4;
  return (
    a.x < b.x + b.w - eps &&
    a.x + a.w > b.x + eps &&
    a.y < b.y + b.h - eps &&
    a.y + a.h > b.y + eps
  );
}

function assertNonOverlappingInBounds(
  placements: ReturnType<typeof computeSlideLayoutBoxes>,
  label: string,
): void {
  assert.ok(placements.length > 0, `${label}: expected placements`);
  for (const p of placements) {
    assert.ok(p.box.x >= 0.59, `${label} ${p.kind}: x=${p.box.x}`);
    assert.ok(p.box.y >= 1.44, `${label} ${p.kind}: y=${p.box.y}`);
    assert.ok(
      p.box.x + p.box.w <= 13.333 - 0.59,
      `${label} ${p.kind}: right edge out of bounds`,
    );
    assert.ok(
      p.box.y + p.box.h <= 7.5 - 0.34,
      `${label} ${p.kind}: bottom edge out of bounds`,
    );
    assert.ok(p.box.w > 1.0, `${label} ${p.kind}: w=${p.box.w}`);
    assert.ok(p.box.h > 0.5, `${label} ${p.kind}: h=${p.box.h}`);
  }
  for (let i = 0; i < placements.length; i += 1) {
    for (let j = i + 1; j < placements.length; j += 1) {
      assert.equal(
        boxesOverlap(placements[i]!.box, placements[j]!.box),
        false,
        `${label}: ${placements[i]!.kind} overlaps ${placements[j]!.kind}`,
      );
    }
  }
}

test("PPTX 3-part slides and multi-block layouts assign non-overlapping regions without dropping content", async () => {
  const slides = [
    {
      body: "Hold the rollout until keyboard access works across both date fields.",
      bullets: ["Confirm fix by Friday", "Recheck clean install"],
      layout: "table" as const,
      table: {
        columns: ["Workstream", "Owner", "Next step"],
        rows: [
          ["Planning", "Chris", "Agree scope"],
          ["Build", "Jess", "Fix date selector"],
          ["Review", "Rae", "Rerun affected tests"],
        ],
      },
      title: "Decision and next steps",
    },
    {
      bullets: ["Phase A complete", "Phase B active"],
      chart: {
        categories: ["Planning", "Build", "Review"],
        series: [{ name: "Hours", values: [16, 47, 9] }],
        type: "bar" as const,
      },
      layout: "chart" as const,
      table: {
        columns: ["Stage", "Hours"],
        rows: [
          ["Planning", "16"],
          ["Build", "47"],
        ],
      },
      title: "Hours and chart",
    },
    {
      body: "Left summary text",
      bullets: ["Left bullet 1", "Left bullet 2"],
      layout: "two_column" as const,
      rightBody: "Right summary text",
      rightBullets: ["Right bullet 1"],
      title: "Two column full retention",
    },
    {
      body: "Six-card footer summary",
      bullets: ["Footer bullet 1", "Footer bullet 2"],
      layout: "metric_cards" as const,
      metrics: [
        { delta: "+2h", label: "Planning", value: "16h" },
        { delta: "+8h", label: "Build", value: "55h" },
        { label: "Review", value: "9h" },
        { label: "Budget", value: "£4,070" },
        { label: "Remaining", value: "0h" },
        { label: "Status", value: "Hold" },
      ],
      title: "Six metrics with footer",
    },
    {
      body: "Image narrative text",
      bullets: ["Image bullet point"],
      image: {
        base64: TINY_PNG_BASE64,
        caption: "Topology diagram",
        mediaType: "image/png" as const,
      },
      layout: "image" as const,
      title: "Image with narrative and bullets",
    },
  ];

  const plan = parseDocumentPlan({
    kind: "presentation",
    slides,
    title: "Non-overlapping Slide Geometry",
  });
  assert.equal(plan.kind, "presentation");
  for (const slide of plan.slides) {
    assertNonOverlappingInBounds(computeSlideLayoutBoxes(slide), slide.title);
  }

  const built = await buildOfficeFile(plan, {
    includePresentationCover: false,
  });
  const read = await extractFile(built.bytes, PPTX);
  assert.equal(read.summary, "5 slides");
  assert.match(read.units[0]!.text, /Hold the rollout/u);
  assert.match(read.units[0]!.text, /Confirm fix by Friday/u);
  assert.match(read.units[0]!.text, /Fix date selector/u);
  assert.match(read.units[2]!.text, /Left summary text/u);
  assert.match(read.units[2]!.text, /Left bullet 1/u);
  assert.match(read.units[2]!.text, /Right summary text/u);
  assert.match(read.units[2]!.text, /Right bullet 1/u);
  assert.match(read.units[3]!.text, /Six-card footer summary/u);
  assert.match(read.units[3]!.text, /Footer bullet 1/u);
  assert.match(read.units[4]!.text, /Image narrative text/u);
  assert.match(read.units[4]!.text, /Image bullet point/u);
});

test("XLSX charts bind to visible cells and refresh cached chart values when edited", async () => {
  const plan = parseDocumentPlan({
    kind: "spreadsheet",
    sheets: [
      {
        chart: {
          categories: ["Planning", "Build", "Review"],
          series: [{ name: "Hours", values: [16, 47, 9] }],
          title: "Hours by workstream",
          type: "bar",
        },
        columns: ["Workstream", "Hours", "Cost"],
        name: "Hours",
        rows: [
          ["Planning", 16, "=B2*55"],
          ["Build", 47, "=B3*55"],
          ["Review", 9, "=B4*55"],
          ["Total", "=SUM(B2:B4)", "=SUM(C2:C4)"],
        ],
      },
      {
        chart: {
          categories: ["Planning", "Build", "Review"],
          categoryRange: "'Hours'!A2:A4",
          series: [
            {
              name: "Workstream Cost",
              values: [880, 2585, 495],
              valuesRange: "'Hours'!C2:C4",
            },
          ],
          title: "Cross-sheet Cost",
          type: "line",
        },
        columns: ["Metric", "Value"],
        name: "Summary",
        rows: [
          ["Total Hours", "=Hours!B5"],
          ["Total Cost", "=Hours!C5"],
        ],
      },
    ],
    title: "Delivery",
  });

  const built = await buildOfficeFile(plan);
  const partsBefore = unzipSync(built.bytes);
  const workbookBefore = strFromU8(partsBefore["xl/workbook.xml"]!);
  assert.doesNotMatch(
    workbookBefore,
    /Chart \d+ data/u,
    "matching visible cells must not generate hidden copy sheets",
  );
  const chart1Before = strFromU8(partsBefore["xl/charts/chart1.xml"]!);
  assert.match(chart1Before, /(?:'|&apos;)Hours(?:'|&apos;)!\$A\$2:\$A\$4/u);
  assert.match(chart1Before, /(?:'|&apos;)Hours(?:'|&apos;)!\$B\$2:\$B\$4/u);
  assert.match(
    chart1Before,
    /<c:numCache>[\s\S]*?<c:pt idx="1"><c:v>47<\/c:v><\/c:pt>/u,
  );

  const edited = editOfficeFile(built.bytes, "xlsx", [
    { cells: [{ ref: "B3", value: 55 }], op: "set_cells", sheet: "Hours" },
  ]);
  const partsAfter = unzipSync(edited.bytes);
  const chart1After = strFromU8(partsAfter["xl/charts/chart1.xml"]!);
  assert.match(
    chart1After,
    /<c:numCache>[\s\S]*?<c:pt idx="1"><c:v>55<\/c:v><\/c:pt>/u,
    "chart1 cached value for Build must update from 47 to 55",
  );
  const chart2After = strFromU8(partsAfter["xl/charts/chart2.xml"]!);
  assert.match(
    chart2After,
    /<c:numCache>[\s\S]*?<c:pt idx="1"><c:v>3025<\/c:v><\/c:pt>/u,
    "cross-sheet formula-backed chart2 cache must update from 2585 to 3025",
  );

  const read = await extractFile(edited.bytes, XLSX);
  assert.match(read.units[0]!.text, /B5 = 80 \(formula =SUM\(B2:B4\)\)/u);
  assert.match(read.units[0]!.text, /C5 = 4400 \(formula =SUM\(C2:C4\)\)/u);
  assert.match(read.units[1]!.text, /B2 = 80 \(formula =Hours!B5\)/u);
  assert.match(read.units[1]!.text, /B3 = 4400 \(formula =Hours!C5\)/u);
});

test("Expanded DocumentPlan blocks (metrics, figure, section_break, sources) build cleanly in Word and HTML", async () => {
  const plan = parseDocumentPlan({
    kind: "document",
    template: "decision_brief",
    revisionId: "rev_pilot_1",
    title: "Pilot Decision Brief",
    subtitle: "Delivery programme checkpoint",
    blocks: [
      {
        type: "metrics",
        items: [
          {
            label: "Hours used",
            value: "72 / 80",
            unit: "h",
            sourceRef: "Delivery.xlsx!Hours!B5",
          },
          {
            label: "Cost",
            value: "£3,630",
            sourceRef: "Delivery.xlsx!Hours!C5",
          },
        ],
      },
      {
        type: "figure",
        title: "Hours by workstream",
        summaryText: "Build accounts for 47 of 72 hours used.",
        caption: "Pilot hours breakdown",
        sourceRef: "Delivery.xlsx / Hours B2:B4",
        chart: {
          type: "bar",
          categories: ["Planning", "Build", "Review"],
          series: [{ name: "Hours", values: [16, 47, 9] }],
        },
      },
      { type: "section_break", label: "Supporting Evidence" },
      {
        type: "sources",
        title: "Verified Sources",
        items: [
          {
            label: "Delivery workbook",
            reference: "Delivery.xlsx — Hours B2:B4",
            revision: "rev_1",
          },
        ],
      },
    ],
  });
  const docx = await buildOfficeFile(plan);
  const extracted = await extractFile(docx.bytes, DOCX);
  const fullText = extracted.units.map((u) => u.text).join("\n");
  assert.match(fullText, /72 \/ 80/u);
  assert.match(fullText, /£3,630/u);
  assert.match(fullText, /Hours by workstream/u);
  assert.match(fullText, /Delivery\.xlsx — Hours B2:B4/u);

  assert.equal(plan.kind, "document");
  assert.equal(plan.kind, "document");
  const html = buildDocumentHtml(plan);
  assert.match(html, /class="metric-strip"/u);
  assert.match(html, /class="doc-figure"/u);
  assert.match(html, /class="doc-sources"/u);
  assert.match(html, /72 \/ 80/u);
});

test("WorkDeliverableBundleV1 keeps PDF brief and XML summary consistent and flags stale exports after edit 47 -> 55", () => {
  const initialBundle = createDeliverableBundle({
    bundleId: "bundle_pilot",
    title: "Hold the pilot rollout",
    subtitle: "Pilot programme decision brief",
    template: "decision_brief",
    decision: {
      status: "hold",
      headline: "Hold the pilot rollout",
      rationale: "The date selector still needs a keyboard fix.",
    },
    sources: [
      {
        id: "src_xlsx",
        title: "Delivery workbook",
        fileName: "Delivery.xlsx",
        sheet: "Hours",
        range: "B2:B4",
        citation: "Delivery.xlsx / Hours B2:B4",
      },
    ],
    selectors: [
      {
        id: "build_hours",
        label: "Build hours",
        cellRef: "Hours!B3",
        sourceId: "src_xlsx",
        value: 47,
        unit: "h",
        min: 32,
        max: 64,
      },
    ],
    metrics: [
      {
        id: "hours_used",
        label: "Hours used",
        value: "72 / 80",
        formatted: "72 / 80 h",
      },
      {
        id: "total_cost",
        label: "Total cost",
        value: 3630,
        formatted: "£3,630",
      },
    ],
    actions: [
      { workstream: "Build", owner: "Jess", nextStep: "Fix date selector" },
    ],
  });
  assert.equal(initialBundle.schemaVersion, WORK_DELIVERABLE_BUNDLE_VERSION);

  const briefV1 = deriveDocumentPlanFromBundle(initialBundle);
  const xmlV1 = deriveXmlFromBundle(initialBundle);
  const xmlV1Parsed = parseAndValidateXml(xmlV1);
  assert.equal(xmlV1Parsed.wellFormed, true);

  let tracked = registerBundleOutput(initialBundle, {
    outputId: "out_pdf_1",
    format: "pdf",
    fileName: "Brief.pdf",
    verified: true,
    checks: ["pdf_text_verified"],
  });
  tracked = registerBundleOutput(tracked, {
    outputId: "out_xml_1",
    format: "xml",
    fileName: "Delivery.xml",
    verified: true,
    checks: ["xml_well_formed"],
  });

  const v1PdfSimulatedText = briefV1.blocks
    .map((b) => JSON.stringify(b))
    .join("\n");
  const checkV1 = verifyDeliverableConsistency(tracked, {
    pdfText: v1PdfSimulatedText,
    xmlText: xmlV1,
  });
  assert.equal(checkV1.consistent, true);
  assert.deepEqual(checkV1.mismatches, []);

  // Edit Build hours 47 -> 55 (+8h at £55 = +£440 => 80 / 80 h, £4,070)
  const revised = updateDeliverableBundle(tracked, {
    selectorEdits: { build_hours: 55 },
    recompute: () => ({
      metrics: [
        {
          id: "hours_used",
          label: "Hours used",
          value: "80 / 80",
          formatted: "80 / 80 h",
        },
        {
          id: "total_cost",
          label: "Total cost",
          value: 4070,
          formatted: "£4,070",
        },
      ],
    }),
  });
  assert.equal(revised.revisionNumber, 2);
  assert.notEqual(revised.revisionId, initialBundle.revisionId);
  assert.equal(
    revised.outputs.every((o) => o.status === "stale"),
    true,
    "Prior PDF & XML outputs must become stale without altering immutable records",
  );

  const briefV2 = deriveDocumentPlanFromBundle(revised);
  const xmlV2 = deriveXmlFromBundle(revised);
  const checkV2 = verifyDeliverableConsistency(revised, {
    pdfText: briefV2.blocks.map((b) => JSON.stringify(b)).join("\n"),
    xmlText: xmlV2,
  });
  assert.equal(checkV2.consistent, true);
  assert.match(xmlV2, /80 \/ 80 h/u);
  assert.match(xmlV2, /£4,070/u);

  // Stale V1 XML must be detected as inconsistent against V2 bundle
  const staleCheck = verifyDeliverableConsistency(revised, { xmlText: xmlV1 });
  assert.equal(staleCheck.consistent, false);
  assert.ok(staleCheck.mismatches.length >= 1);
});

test("IR-414-02: verifyDeliverableConsistency rejects 180 h for 80 h, empty inputs, wrong currency/unit/sign/decimal/date/totals/series/sections, and accepts unseen datasets", () => {
  const bundle = createDeliverableBundle({
    datasets: [
      {
        columns: ["Category", "Amount", "Hours"],
        id: "ds_1",
        name: "Cost Breakdown",
        rows: [
          ["Site Prep", 12500.5, 40],
          ["Variance", -2500.25, 40],
          ["Total", 10000.25, 80],
        ],
      },
    ],
    decision: {
      headline: "Proceed with phase 2",
      rationale: "Variance stays within contingency.",
      status: "go",
    },
    figures: [
      {
        altText: "Actual vs Planned variance",
        chart: {
          categories: ["Q1", "Q2", "Q3"],
          series: [
            { name: "Actual", values: [120, -45, 80] },
            { name: "Planned", values: [100, 0, 80] },
          ],
          title: "Quarterly Cashflow",
          type: "line",
        },
        id: "fig_1",
        purpose: "Compare actuals to plan",
        title: "Quarterly Cashflow",
      },
    ],
    metrics: [
      { id: "hours", label: "Hours", unit: "h", value: 80, formatted: "80 h" },
      {
        id: "cost",
        label: "Net Cost",
        value: 10000.25,
        formatted: "£10,000.25",
      },
      {
        id: "neg",
        label: "Variance",
        value: -2500.25,
        formatted: "-£2,500.25",
      },
      {
        id: "pct",
        label: "Margin",
        unit: "%",
        value: 18.5,
        formatted: "18.5%",
      },
      {
        id: "date",
        label: "Target Date",
        value: "2027-03-31",
        formatted: "2027-03-31",
      },
    ],
    sources: [
      {
        citation: "Ledger.xlsx!A1:C4",
        id: "src_ledger",
        title: "Project Ledger",
      },
    ],
    title: "Construction Cost Review",
  });

  // 1. Empty inputs must NEVER return consistent / verified
  const emptyCheck = verifyDeliverableConsistency(bundle, {});
  assert.equal(emptyCheck.consistent, false);
  assert.equal(emptyCheck.status, "unchecked");
  assert.equal(emptyCheck.pdfChecked, false);
  assert.equal(emptyCheck.xmlChecked, false);

  const validXml = deriveXmlFromBundle(bundle);
  const validPdfText = [
    "Executive Summary",
    "Proceed with phase 2",
    "Hours: 80 h",
    "Net Cost: £10,000.25",
    "Variance: -£2,500.25",
    "Margin: 18.5%",
    "Target Date: 2027-03-31",
    "Source: Ledger.xlsx!A1:C4",
  ].join("\n");

  // 2. Valid unseen negative/decimal/currency/date/chart dataset passes
  const validReport = verifyDeliverableConsistency(bundle, {
    expectedFormats: ["pdf", "xml"],
    expectedSections: ["Executive Summary"],
    observedChartSeries: [
      {
        chartTitle: "Quarterly Cashflow",
        name: "Actual",
        values: [120, -45, 80],
      },
      {
        chartTitle: "Quarterly Cashflow",
        name: "Planned",
        values: [100, 0, 80],
      },
    ],
    pdfText: validPdfText,
    xmlText: validXml,
  });
  assert.equal(validReport.consistent, true, validReport.mismatches.join("; "));
  assert.equal(validReport.status, "verified");

  // 3. 180 h instead of 80 h MUST FAIL in both PDF and XML!
  const check180 = verifyDeliverableConsistency(bundle, {
    pdfText: validPdfText.replace("80 h", "180 h"),
    xmlText: validXml
      .replaceAll(">80<", ">180<")
      .replaceAll(">80 h<", ">180 h<"),
  });
  assert.equal(check180.consistent, false);
  assert.equal(check180.status, "failed");
  assert.ok(check180.mismatches.some((m) => m.includes("Hours")));

  // 4. Wrong currency ($ instead of £) MUST FAIL
  const wrongCurrency = verifyDeliverableConsistency(bundle, {
    pdfText: validPdfText.replace("£10,000.25", "$10,000.25"),
  });
  assert.equal(wrongCurrency.consistent, false);

  // 5. Wrong unit (80 days instead of 80 h) MUST FAIL
  const wrongUnit = verifyDeliverableConsistency(bundle, {
    pdfText: validPdfText.replace("80 h", "80 days"),
  });
  assert.equal(wrongUnit.consistent, false);

  // 6. Missing negative sign (+£2,500.25 instead of -£2,500.25) MUST FAIL
  const wrongSign = verifyDeliverableConsistency(bundle, {
    pdfText: validPdfText.replace("-£2,500.25", "£2,500.25"),
  });
  assert.equal(wrongSign.consistent, false);

  // 7. Decimal mismatch (18.50% or 18.4% instead of 18.5%) MUST FAIL
  const wrongDecimal = verifyDeliverableConsistency(bundle, {
    pdfText: validPdfText.replace("18.5%", "18.4%"),
  });
  assert.equal(wrongDecimal.consistent, false);

  // 8. Wrong date MUST FAIL
  const wrongDate = verifyDeliverableConsistency(bundle, {
    pdfText: validPdfText.replace("2027-03-31", "2027-04-01"),
  });
  assert.equal(wrongDate.consistent, false);

  // 9. Missing chart series or missing section or missing requested format MUST FAIL
  const missingSeries = verifyDeliverableConsistency(bundle, {
    expectedFormats: ["pdf", "xml", "docx"],
    expectedSections: ["Executive Summary", "Appendix A"],
    observedChartSeries: [
      {
        chartTitle: "Quarterly Cashflow",
        name: "Actual",
        values: [120, -45, 80],
      },
    ],
    pdfText: validPdfText,
    xmlText: validXml,
  });
  assert.equal(missingSeries.consistent, false);
  assert.deepEqual(missingSeries.missingFormats, ["docx"]);
  assert.ok(missingSeries.mismatches.some((m) => m.includes("Planned")));
  assert.ok(missingSeries.mismatches.some((m) => m.includes("Appendix A")));

  // 10. Wrong calculated total in dataset MUST FAIL
  const badTotalBundle = createDeliverableBundle({
    datasets: [
      {
        columns: ["Item", "Cost"],
        id: "ds_bad",
        name: "Budget",
        rows: [
          ["Line A", 100],
          ["Line B", 200],
          ["Total", 999],
        ],
      },
    ],
    decision: { headline: "Budget check", rationale: "Test" },
    metrics: [{ id: "m1", label: "Item A", value: 100, formatted: "100" }],
    title: "Bad Total",
  });
  const badTotalReport = verifyDeliverableConsistency(badTotalBundle, {
    pdfText: "Budget check\nItem A: 100",
  });
  assert.equal(badTotalReport.consistent, false);
  assert.ok(badTotalReport.mismatches.some((m) => m.includes("999")));
});

const TINY_1PX_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("IR-414-06: multi-series charts preserve every series, negative values, and all 13 chart types across Word, HTML, PPTX, and XLSX", async () => {
  const multiChart = {
    altText: "Quarterly regional variance",
    categories: ["Q1", "Q2", "Q3"],
    currency: "£",
    series: [
      { name: "Budget", values: [100, 120, 140] },
      { name: "Actual", values: [95, 135, 130] },
      { name: "Variance", values: [5, -15, 10] },
    ],
    sourceRef: "Finance Q3",
    title: "Budget vs Actual vs Variance",
    type: "stacked_bar" as const,
    xAxisLabel: "Quarter",
    yAxisLabel: "Amount (£k)",
  };

  // Word embeds native OOXML chart + full multi-series table readable by file-extraction
  const builtDocx = await buildOfficeFile({
    blocks: [
      {
        chart: multiChart,
        sourceRef: "Finance Q3",
        title: "Regional Comparison",
        type: "figure",
      },
    ],
    kind: "document",
    title: "Multi-Series Word Check",
  });
  const docArchive = unzipSync(builtDocx.bytes);
  assert.ok(docArchive["word/charts/chart1.xml"]);
  assert.ok(docArchive["word/embeddings/chart1.xlsx"]);
  const body = strFromU8(docArchive["word/document.xml"]!);
  assert.doesNotMatch(body, /__TEYRIN_DOCX_CHART_/u);
  assert.match(body, /<c:chart[^>]*r:id="rIdTeyrinChart1"/u);
  const audit = (bytes: Uint8Array) =>
    auditDeliverableArtifactV1({ bytes, format: "docx" });
  assert.equal(audit(builtDocx.bytes).passed, true);
  for (const [path, from, to] of [
    ["word/document.xml", "rIdTeyrinChart1", "missing"],
    ["word/document.xml", "Regional Comparison", "__TEYRIN_DOCX_CHART_0__"],
    ["word/_rels/document.xml.rels", "charts/chart1.xml", "charts/missing.xml"],
    ["word/charts/_rels/chart1.xml.rels", "chart1.xlsx", "missing.xlsx"],
  ] as const) {
    const original = strFromU8(docArchive[path]!);
    assert.ok(original.includes(from));
    const damaged = zipSync({
      ...docArchive,
      [path]: strToU8(original.replace(from, to)),
    });
    assert.ok(
      audit(damaged).issues.some((issue) => issue.code === "docx_broken_chart"),
      path,
    );
  }
  const chartXmlText = strFromU8(docArchive["word/charts/chart1.xml"]!);
  assert.match(chartXmlText, /<c:grouping val="stacked"\/>/);
  assert.match(chartXmlText, /Budget/);
  assert.match(chartXmlText, /Actual/);
  assert.match(chartXmlText, /Variance/);
  const extractedDocx = await extractFile(builtDocx.bytes, DOCX);
  assert.equal(extractedDocx.status, "extracted");
  const docText = extractedDocx.units.map((u) => u.text).join("\n");
  assert.match(docText, /Budget/);
  assert.match(docText, /Actual/);
  assert.match(docText, /Variance/);
  assert.match(docText, /-£?15/);

  // HTML renders multi-series SVG + complete multi-series table
  const html = buildDocumentHtml({
    blocks: [
      {
        chart: multiChart,
        title: "Regional Comparison",
        type: "figure",
      },
    ],
    title: "Multi-Series HTML Check",
  });
  assert.match(html, /<svg[^>]+role="img"/);
  assert.match(html, /<th[^>]*>Variance<\/th>/);
  assert.match(html, /-£?15/);

  // All 13 chart types render cleanly to accessible SVG
  const allTypes = [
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
  ] as const;
  for (const type of allTypes) {
    const plan = parseDocumentPlan({
      blocks: [
        {
          chart:
            type === "pie" || type === "donut"
              ? {
                  categories: ["Alpha", "Beta"],
                  series: [{ name: "Share", values: [65, 35] }],
                  title: `${type} check`,
                  type,
                }
              : type === "gantt"
                ? {
                    categories: ["Prep", "Build"],
                    series: [
                      {
                        name: "Duration",
                        startValues: [0, 3],
                        values: [3, 5],
                      },
                    ],
                    title: `${type} check`,
                    type,
                  }
                : {
                    categories: ["A", "B", "C"],
                    series: [
                      {
                        name: "Series 1",
                        values: [10, -5, 22],
                        xValues: [1, 2, 3],
                      },
                      {
                        name: "Series 2",
                        values: [14, 8, -3],
                        xValues: [1, 2, 3],
                      },
                    ],
                    title: `${type} check`,
                    type,
                  },
          title: `${type} figure`,
          type: "figure",
        },
      ],
      kind: "document",
      title: `Chart ${type}`,
    });
    assert.equal(plan.kind, "document");
    const block = plan.blocks[0]!;
    assert.equal(block.type, "figure");
    const svg = renderChartSvg(block.chart!);
    assert.match(svg, /<svg /);
    assert.match(svg, /<desc>/);
  }
});

test("IR-414-07: Word and PDF templates, cover pages, TOC, callouts, diagrams, images, appendices, and deduplication", async () => {
  const plan = parseDocumentPlan({
    blocks: [
      { level: 1, text: "Annual Operating Plan", type: "heading" }, // Duplicates document title -> stripped
      { level: 1, text: "Executive Summary", type: "heading" },
      { level: 1, text: "Executive Summary", type: "heading" }, // Adjacent duplicate -> collapsed
      {
        text: "Throughput rose 14% after stabilising verification.",
        title: "Key finding",
        tone: "key_finding",
        type: "callout",
      },
      {
        caption: "Delivery sequence Q1-Q3",
        diagramType: "process",
        steps: [
          { date: "Jan 2026", detail: "Baseline scope locked", label: "Scope" },
          { date: "Mar 2026", detail: "Automated QA active", label: "Build" },
          { date: "May 2026", detail: "Customer rollout", label: "Launch" },
        ],
        title: "Rollout Flow",
        type: "diagram",
      },
      {
        caption: "Telemetry snapshot",
        dataUrl: `data:image/png;base64,${TINY_1PX_PNG_BASE64}`,
        type: "image",
      },
      {
        text: "Final verdict: proceed with controlled expansion in Q3.",
        type: "paragraph",
      },
      {
        text: "Final verdict: proceed with controlled expansion in Q3.", // Repeated conclusion -> stripped
        type: "paragraph",
      },
      {
        text: "Would you like me to prepare a slide deck next?", // Assistant filler -> stripped
        type: "paragraph",
      },
      {
        blocks: [{ text: "Supporting notes.", type: "paragraph" }],
        title: "Appendix A: Methodology",
        type: "appendix",
      },
    ],
    coverPage: {
      author: "Teyrin Workspace",
      badge: "Board Paper",
      classification: "Internal",
      date: "2026-12-16",
      organization: "Northwind Advisory",
      version: "v2.0",
    },
    includeTableOfContents: true,
    kind: "document",
    palette: "forest",
    subtitle: "Full Year Outlook",
    template: "construction_report",
    title: "Annual Operating Plan",
  });
  assert.equal(plan.kind, "document");

  const normalized = normalizeDocumentBlocks(plan.title, plan.blocks);
  assert.equal(
    normalized.filter(
      (b) => b.type === "heading" && b.text === "Executive Summary",
    ).length,
    1,
  );
  assert.equal(
    normalized.some(
      (b) => b.type === "paragraph" && b.text.includes("Would you like me"),
    ),
    false,
  );

  assert.equal(plan.kind, "document");
  const html = buildDocumentHtml(plan);
  assert.match(html, /class="doc-cover"/);
  assert.match(html, /class="doc-toc"/);
  assert.match(html, /class="doc-callout doc-callout--key_finding"/);
  assert.match(html, /class="doc-appendix"/);
  assert.doesNotMatch(html, /Would you like me to/);

  const builtDocx = await buildOfficeFile(plan);
  const audit = auditDeliverableArtifactV1({
    bytes: builtDocx.bytes,
    format: "docx",
    plan,
  });
  assert.equal(audit.passed, true);
  const extracted = await extractFile(builtDocx.bytes, DOCX);
  assert.equal(extracted.status, "extracted");
  const fullText = extracted.units.map((u) => u.text).join("\n");
  assert.match(fullText, /Northwind Advisory/);
  assert.match(fullText, /Appendix A: Methodology/);
  assert.doesNotMatch(fullText, /Would you like me to/);
});

test("IR-414-08: PPTX splits overcrowded slides, renders timeline and process_flow, and passes layout audit", async () => {
  const crowdedPlan = parseDocumentPlan({
    kind: "presentation",
    slides: [
      {
        bullets: Array.from(
          { length: 12 },
          (_, i) => `Operational milestone item ${i + 1}`,
        ),
        title: "Workstream Updates",
      },
      {
        layout: "process_flow",
        steps: [
          { date: "W1", detail: "Ingest client sheets", label: "Discover" },
          { date: "W2", detail: "Verify totals", label: "Validate" },
          { date: "W3", detail: "Generate client pack", label: "Publish" },
        ],
        title: "Engagement Workflow",
      },
      {
        layout: "timeline",
        steps: [
          { date: "Q1", detail: "Contract signoff", label: "Phase 1" },
          { date: "Q2", detail: "Commissioning", label: "Phase 2" },
        ],
        title: "Delivery Timeline",
      },
      {
        chart: {
          categories: ["Jan", "Feb", "Mar"],
          series: [
            { name: "Revenue", values: [120, 140, 165] },
            { name: "Margin", values: [28, 34, 42] },
          ],
          title: "Monthly Trajectory",
          type: "area",
        },
        title: "Financial Trajectory",
      },
    ],
    theme: "forest",
    title: "Overcrowded & Process Deck",
  });
  assert.equal(crowdedPlan.kind, "presentation");

  const expanded = expandOvercrowdedSlidesV1(crowdedPlan.slides);
  assert.equal(expanded.length, 5); // 12 bullets split into 2 slides + 3 other slides
  assert.equal(expanded[1]?.title, "Workstream Updates (cont.)");

  const layoutAudit = auditPresentationLayout(crowdedPlan);
  assert.equal(layoutAudit.valid, true);
  assert.equal(layoutAudit.slideCount, 5);

  const built = await buildOfficeFile(crowdedPlan);
  const extracted = await extractFile(built.bytes, PPTX);
  assert.equal(extracted.status, "extracted");

  const qualityAudit = auditDeliverableArtifactV1({
    bytes: built.bytes,
    format: "pptx",
    plan: crowdedPlan,
  });
  assert.equal(qualityAudit.passed, true);
  assert.ok(qualityAudit.checks.includes("slide_layout_verified"));
});

test("IR-414-09 & IR-414-10: XLSX keeps charts inside Print_Area with fitToPage=1, verifies formula recalc, and quality audit catches tampered files", async () => {
  const wbPlan = parseDocumentPlan({
    kind: "spreadsheet",
    sheets: [
      {
        chart: {
          categories: ["Site A", "Site B", "Site C"],
          series: [
            { name: "Budget (£)", values: [40000, 55000, 32000] },
            { name: "Variance (£)", values: [-1500, 2200, -400] },
          ],
          title: "Site Cost Variance",
          type: "bar",
        },
        columnFormats: ["auto", "currency_gbp", "currency_gbp", "percent"],
        columns: ["Site", "Budget (£)", "Variance (£)", "Margin (%)"],
        conditionalFormatting: [{ range: "C2:C4", type: "negative_red" }],
        name: "Summary",
        rows: [
          ["Site A", 40000, -1500, 0.14],
          ["Site B", 55000, 2200, 0.18],
          ["Site C", 32000, -400, 0.11],
          ["Total", "=SUM(B2:B4)", "=SUM(C2:C4)", "=AVERAGE(D2:D4)"],
        ],
      },
    ],
    title: "Construction Board Summary",
  });
  const built = await buildOfficeFile(wbPlan);
  const formulaCheck = verifyWorkbookFormulas(built.bytes);
  assert.equal(formulaCheck.valid, true);
  assert.equal(formulaCheck.formulaCount, 3);

  const xlsxAudit = auditDeliverableArtifactV1({
    bytes: built.bytes,
    format: "xlsx",
    plan: wbPlan,
  });
  assert.equal(xlsxAudit.passed, true);
  assert.ok(xlsxAudit.checks.includes("print_area_verified"));
  assert.ok(xlsxAudit.checks.includes("formula_recalc_verified"));

  // Negative fault-injection test 1: tamper a cached formula result -> MUST fail formula + quality audit
  const tamperedEntries = unzipSync(built.bytes);
  const origSheetXml = strFromU8(tamperedEntries["xl/worksheets/sheet1.xml"]!);
  tamperedEntries["xl/worksheets/sheet1.xml"] = strToU8(
    origSheetXml.replace("<v>127000</v>", "<v>999999</v>"),
  );
  const tamperedXlsx = zipSync(tamperedEntries);
  assert.equal(verifyWorkbookFormulas(tamperedXlsx).valid, false);
  const tamperedAudit = auditDeliverableArtifactV1({
    bytes: tamperedXlsx,
    format: "xlsx",
    plan: wbPlan,
  });
  assert.equal(tamperedAudit.passed, false);
  assert.ok(
    tamperedAudit.issues.some((i) => i.code === "xlsx_formula_mismatch"),
  );

  // Negative fault-injection test 2: shrink Print_Area so chart overhangs page 2 -> MUST catch overhang
  const overhangEntries = unzipSync(built.bytes);
  const origWbXml = strFromU8(overhangEntries["xl/workbook.xml"]!);
  overhangEntries["xl/workbook.xml"] = strToU8(
    origWbXml.replace(/\$A\$1:\$[A-Z]+\$\d+/gu, "$A$1:$D$5"),
  );
  const overhangAudit = auditDeliverableArtifactV1({
    bytes: zipSync(overhangEntries),
    format: "xlsx",
    plan: wbPlan,
  });
  assert.equal(overhangAudit.passed, false);
  assert.ok(
    overhangAudit.issues.some(
      (i) => i.code === "xlsx_chart_overhangs_print_area",
    ),
  );

  // Negative fault-injection test 3: overlapping shapes in PPTX -> MUST catch collision
  const pptxDeck = await buildOfficeFile({
    kind: "presentation",
    slides: [{ body: "Safe layout check", title: "Slide 1" }],
    title: "Overlap Fault Test",
  });
  const pptxEntries = unzipSync(pptxDeck.bytes);
  const slide2 = strFromU8(pptxEntries["ppt/slides/slide2.xml"]!);
  const duplicatedSp = slide2.replace(
    "</p:spTree>",
    `<p:sp><p:nvSpPr><p:cNvPr id="999" name="Collision"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="548640" y="1325880"/><a:ext cx="3000000" cy="1200000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Overlap A</a:t></a:r></a:p></p:txBody></p:sp>` +
      `<p:sp><p:nvSpPr><p:cNvPr id="1000" name="Collision2"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="648640" y="1425880"/><a:ext cx="3000000" cy="1200000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Overlap B</a:t></a:r></a:p></p:txBody></p:sp></p:spTree>`,
  );
  pptxEntries["ppt/slides/slide2.xml"] = strToU8(duplicatedSp);
  const overlapAudit = auditDeliverableArtifactV1({
    bytes: zipSync(pptxEntries),
    format: "pptx",
  });
  assert.equal(overlapAudit.passed, false);
  assert.ok(
    overlapAudit.issues.some((i) => i.code === "pptx_overlapping_elements"),
  );

  // Negative fault-injection test 4: blank PDF page -> MUST catch blank page
  const blankPdfAudit = auditDeliverableArtifactV1({
    bytes: Buffer.from("%PDF-1.4\n%%EOF", "latin1"),
    extractedPages: ["Page 1 title and content", "   "],
    format: "pdf",
    renderFidelity: "approximate_preview",
  });
  assert.equal(blankPdfAudit.passed, false);
  assert.equal(blankPdfAudit.renderFidelity, "approximate_preview");
  assert.ok(blankPdfAudit.issues.some((i) => i.code === "pdf_blank_page"));
});

test("Wave 2 Step 1: auditDeliverableArtifactV1 catches broken XLSX chart rels, stale chart cache, stale PDF metrics, missing citations, and clipped captions", async () => {
  // 1. Build an XLSX workbook with a native chart referencing worksheet cells
  const xlsxDeck = await buildOfficeFile({
    kind: "spreadsheet",
    sheets: [
      {
        chart: {
          categories: ["Design", "Build"],
          series: [{ name: "Hours", values: [25, 55] }],
          title: "Hours by Phase",
          type: "bar",
        },
        columns: ["Phase", "Hours"],
        name: "Effort",
        rows: [
          ["Design", 25],
          ["Build", 55],
        ],
      },
    ],
    title: "Chart Fault Check",
  });
  // Sanity: clean workbook passes
  const cleanXlsxAudit = auditDeliverableArtifactV1({
    bytes: xlsxDeck.bytes,
    format: "xlsx",
  });
  assert.equal(
    cleanXlsxAudit.passed,
    true,
    JSON.stringify(cleanXlsxAudit.issues),
  );

  // Break drawing -> chart relationship
  const brokenRelEntries = unzipSync(xlsxDeck.bytes);
  const relKey = Object.keys(brokenRelEntries).find((k) =>
    /^xl\/drawings\/_rels\/drawing\d+\.xml\.rels$/iu.test(k),
  );
  if (relKey) {
    brokenRelEntries[relKey] = strToU8(
      strFromU8(brokenRelEntries[relKey]!).replace(
        /chart1\.xml/u,
        "chart999.xml",
      ),
    );
    const brokenRelAudit = auditDeliverableArtifactV1({
      bytes: zipSync(brokenRelEntries),
      format: "xlsx",
    });
    assert.equal(brokenRelAudit.passed, false);
    assert.ok(
      brokenRelAudit.issues.some((i) => i.code === "xlsx_broken_chart_rel"),
    );
  }

  // Plant stale chart cached value (47 instead of worksheet cell value 55)
  const staleChartEntries = unzipSync(xlsxDeck.bytes);
  const chartKey = Object.keys(staleChartEntries).find((k) =>
    /^xl\/charts\/chart\d+\.xml$/iu.test(k),
  );
  if (chartKey) {
    const origChart = strFromU8(staleChartEntries[chartKey]!);
    if (
      origChart.includes("<c:numRef>") &&
      origChart.includes("<c:v>55</c:v>")
    ) {
      staleChartEntries[chartKey] = strToU8(
        origChart.replace("<c:v>55</c:v>", "<c:v>47</c:v>"),
      );
      const staleChartAudit = auditDeliverableArtifactV1({
        bytes: zipSync(staleChartEntries),
        format: "xlsx",
      });
      assert.equal(staleChartAudit.passed, false);
      assert.ok(
        staleChartAudit.issues.some(
          (i) => i.code === "xlsx_chart_stale_values",
        ),
      );
    }
  }

  // 2. PDF stale metric, missing citation, and clipped caption
  const docPlan = {
    blocks: [
      {
        items: [{ label: "Total Cost", value: "£4,070" }],
        type: "metrics" as const,
      },
      {
        sourceRef: "Plan.xlsx",
        title: "Effort breakdown...",
        type: "figure" as const,
      },
      {
        items: [{ label: "Roadmap Source v2", reference: "Sheet1" }],
        type: "sources" as const,
      },
    ],
    kind: "document" as const,
    template: "decision_brief" as const,
    title: "Phase 3 Brief",
  };
  const badPdfAudit = auditDeliverableArtifactV1({
    bytes: Buffer.from("%PDF-1.4\n%%EOF", "latin1"),
    extractedPages: ["Old total £3,630 without citation or full caption"],
    format: "pdf",
    plan: docPlan,
  });
  assert.equal(badPdfAudit.passed, false);
  const pdfCodes = new Set(badPdfAudit.issues.map((i) => i.code));
  assert.ok(pdfCodes.has("pdf_stale_or_missing_metric"));
  assert.ok(pdfCodes.has("pdf_missing_citation"));
  assert.ok(pdfCodes.has("pdf_clipped_or_missing_caption"));

  // 3. DOCX missing citation
  const cleanDocx = await buildOfficeFile({
    blocks: [
      {
        text: "Summary body without the required citation label.",
        type: "paragraph",
      },
    ],
    kind: "document",
    template: "decision_brief",
    title: "Citation Audit",
  });
  const badDocxAudit = auditDeliverableArtifactV1({
    bytes: cleanDocx.bytes,
    format: "docx",
    plan: {
      blocks: [
        {
          items: [{ label: "Missing Primary Source", reference: "Ref 1" }],
          type: "sources",
        },
      ],
      kind: "document",
      template: "decision_brief",
      title: "Citation Audit",
    },
  });
  assert.equal(badDocxAudit.passed, false);
  assert.ok(
    badDocxAudit.issues.some((i) => i.code === "docx_missing_citation"),
  );
});

test("General-purpose Word creation supports cover logos, control table, real TOC, updateFields, banner headings, key_value, highlights, callout danger, custom bullets, and org/flowchart SVGs", async () => {
  const plan = parseDocumentPlan({
    blocks: [
      { banner: true, level: 1, text: "Section 1: Overview", type: "heading" },
      {
        bordered: true,
        items: [
          { label: "Project Ref", value: "PRJ-044" },
          { label: "Owner", value: "Operations Team" },
        ],
        title: "Key Details",
        type: "key_value",
      },
      {
        bulletStyle: "check",
        items: [
          "Scope agreed with ==updated dates==",
          "Contacts verified **in full**",
        ],
        type: "bullets",
      },
      {
        align: "center",
        bold: true,
        text: "STOP AND CHECK BEFORE PROCEEDING",
        textColor: "#B91C1C",
        type: "paragraph",
        underline: true,
      },
      {
        text: "Critical escalation rule applies immediately.",
        title: "Mandatory Action",
        tone: "danger",
        type: "callout",
      },
      {
        bordered: true,
        columns: ["Revision", "Date", "Notes"],
        highlightRows: [2],
        rows: [
          ["Issue 1", "01/05/2026", "Initial release"],
          ["Issue 2", "15/05/2026", "Updated emergency contacts"],
        ],
        type: "table",
      },
      {
        diagramType: "org_chart",
        steps: [
          { id: "dir", label: "Director", tone: "primary" },
          {
            detail: "Delivery",
            id: "pm",
            label: "Project Manager",
            parentId: "dir",
            tone: "accent",
          },
          {
            detail: "Compliance",
            id: "lead",
            label: "Safety Lead",
            parentId: "dir",
            tone: "warning",
          },
        ],
        title: "Management Structure",
        type: "diagram",
      },
      {
        diagramType: "flowchart",
        steps: [
          { id: "start", label: "Incident Occurs", tone: "danger" },
          {
            branchLabel: "Major",
            id: "esc",
            label: "Escalate Immediately",
            parentId: "start",
            tone: "danger",
          },
          {
            branchLabel: "Minor",
            id: "log",
            label: "Log in Register",
            parentId: "start",
            tone: "accent",
          },
        ],
        title: "Escalation Flowchart",
        type: "diagram",
      },
      { type: "page_break" },
      {
        blocks: [{ text: "Supporting schedule.", type: "paragraph" }],
        title: "Appendix 1: Schedules",
        type: "appendix",
      },
    ],
    brandProfile: {
      accentColor: "#1F6F54",
      footerText: "Controlled Document",
      headerText: "Version 2: May 2026",
      headingStyle: "banner",
      logoDataUrl: `data:image/png;base64,${TINY_1PX_PNG_BASE64}`,
      logoPlacement: "header_left",
      primaryColor: "#14362B",
      surfaceColor: "#E6F2EC",
    },
    coverPage: {
      addressLines: ["1 High Street", "London EC1A 1AA"],
      approvedBy: "Approver Name",
      clientLogoDataUrl: `data:image/png;base64,${TINY_1PX_PNG_BASE64}`,
      clientName: "Example Client Ltd",
      date: "15.05.26",
      documentNumber: "DOC-001",
      preparedBy: "Author Name",
      version: "Second Issue",
    },
    includeTableOfContents: true,
    kind: "document",
    subtitle: "Controlled Operational Plan",
    template: "executive_report",
    title: "Master Operations Plan",
  });

  assert.equal(plan.kind, "document");
  const html = buildDocumentHtml(plan);
  assert.match(html, /class="heading-banner"/u);
  assert.match(html, /class="doc-cover__control"/u);
  assert.match(html, /class="doc-callout doc-callout--danger"/u);
  assert.match(html, /<mark>updated dates<\/mark>/u);
  assert.match(html, /class="diagram-svg"/u);
  assert.match(html, /Escalation Flowchart/u);

  const built = await buildOfficeFile(plan);
  const { unzipSync, strFromU8 } = await import("fflate");
  const files = unzipSync(built.bytes);
  const settings = files["word/settings.xml"]
    ? strFromU8(files["word/settings.xml"])
    : "";
  assert.match(settings, /updateFields[^>]*w:val="true"/u);
  const docXml = strFromU8(files["word/document.xml"]!);
  assert.match(docXml, /TOC .*\\o/u);
  assert.match(docXml, /w:highlight w:val="yellow"/u);
  assert.match(docXml, /B91C1C/u);
  assert.match(docXml, /PRJ-044/u);
  const headerXml = Object.keys(files)
    .filter((k) => /^word\/header\d*\.xml$/u.test(k))
    .map((k) => strFromU8(files[k]!))
    .join("\n");
  assert.match(headerXml, /Version 2: May 2026/u);
  assert.match(headerXml, /a:blip/u);
});

test("org chart SVG expands node box height for wrapped 3-line subtitles", () => {
  const palette = {
    accent: "1F6F54",
    accentSoft: "E6F2EC",
    body: "1E293B",
    bodyFont: "Arial",
    headingFont: "Arial",
    muted: "475569",
    navy: "14362B",
    rule: "CBD5E1",
    tableHeader: "14362B",
    tableStripe: "F8FAFC",
  };
  const shortSvg = renderDiagramSvg(
    "org_chart",
    [
      { id: "a", label: "Director", tone: "primary" },
      {
        detail: "Short role",
        id: "b",
        label: "Lead",
        parentId: "a",
        tone: "accent",
      },
    ],
    palette,
  );
  const longSvg = renderDiagramSvg(
    "org_chart",
    [
      { id: "a", label: "Rachel Hughes — Director", tone: "primary" },
      {
        detail: "Risk controls, permits and first aid coordination across site",
        id: "b",
        label: "Tom Walker — Health & Safety Lead",
        parentId: "a",
        tone: "accent",
      },
    ],
    palette,
  );
  const maxRectH = (svg: string) =>
    Math.max(
      ...[...svg.matchAll(/<rect\b[^>]*height="(\d+)"[^>]*stroke="/gu)].map(
        (m) => Number(m[1]),
      ),
    );
  assert.ok(
    Number.isFinite(maxRectH(longSvg)) && Number.isFinite(maxRectH(shortSvg)),
  );
  assert.ok(maxRectH(longSvg) > maxRectH(shortSvg));
  assert.ok(maxRectH(longSvg) >= 100);
});

test("checklist emphasis stays in the same line box as its surrounding words", () => {
  const plan = parseDocumentPlan({
    kind: "document",
    title: "Workshop",
    blocks: [
      { type: "heading", title: "Opening checklist" },
      {
        type: "bullets",
        bulletStyle: "check",
        items: ["Open the **main** door."],
      },
    ],
  });
  assert.ok(plan.kind === "document");
  const html = buildDocumentHtml(plan);
  assert.match(html, /Opening checklist/u);
  assert.ok(html.includes("<span>Open the <strong>main</strong> door.</span>"));
});

test("spatial diagrams preserve labels, dimensions and geometry without embedding markup", () => {
  const drawing = (shape: string, bounds: unknown[]) =>
    parseDocumentPlan({
      kind: "document",
      title: "Gallery",
      blocks: [
        {
          type: "diagram",
          diagramType: "schematic",
          steps: [
            { shape, bounds, label: "Entry & <script>" },
            { shape: "dimension", bounds: [450, 410, 30, 410], label: "42 cm" },
            { shape: "arrow", bounds: [75, 90, 75, 220], label: "Route" },
            {
              shape: "ellipse",
              bounds: [240, 180, 420, 340],
              label: "Seating",
            },
          ],
        },
      ],
    });
  const plan = drawing("box", [20, 30, 180, 75]);
  assert.ok(plan.kind === "document");
  const html = buildDocumentHtml(plan);
  assert.match(html, /<rect x="20" y="30" width="160" height="45"/u);
  assert.match(html, /<ellipse cx="330" cy="260"/u);
  assert.match(html, /rotate\(90\)/u);
  assert.match(html, /42 cm/u);
  assert.match(html, /Entry &amp; &lt;script&gt;/u);
  assert.doesNotMatch(html, /<script>/iu);
  for (const bounds of [
    [0, 0, 20],
    [0, 0, 801, 20],
    [0, 0, 30, 451],
    [0, 0, NaN, 1],
    [10, 0, 1, 2],
    [-1, 0, 1, 2],
    ["0", 0, 1, 2],
  ]) {
    assert.throws(() => drawing("box", bounds), DocumentPlanError);
  }
  assert.throws(() => drawing("line", [10, 0, 10, 0]), DocumentPlanError);
  assert.throws(() => drawing("script", [0, 0, 1, 2]), DocumentPlanError);
});

test("publication-grade executive plan renders dark hero cover, card grids, allocation bars, checklists, table badges and chart goal lines", async () => {
  const plan = parseDocumentPlan({
    blocks: [
      { level: 1, text: "Executive Strategy", type: "heading" },
      {
        cards: [
          {
            badge: "Q1",
            body: "Fix conversion leaks and establish repeatable outreach.",
            bullets: ["Audit checkout funnel", "Launch weekly scorecard"],
            subtitle: "Foundation",
            title: "Quarter 1",
            tone: "primary",
          },
          {
            badge: "Q2",
            body: "Double down on the highest-converting channel.",
            bullets: ["Publish 12 guides", "Collect 15 reviews"],
            subtitle: "Scale",
            title: "Quarter 2",
            tone: "success",
          },
        ],
        columns: 2,
        title: "Quarterly Roadmap",
        type: "card_grid",
      },
      {
        items: [
          {
            detail: "Payment & cloud",
            displayValue: "15%",
            label: "Fees",
            tone: "muted",
            value: 15,
          },
          {
            detail: "Ring-fenced pot",
            displayValue: "20%",
            label: "Tax",
            tone: "danger",
            value: 20,
          },
          {
            detail: "Proven channels",
            displayValue: "25%",
            label: "Growth",
            tone: "warning",
            value: 25,
          },
          {
            detail: "Reserve & drawings",
            displayValue: "40%",
            label: "Reserve",
            tone: "success",
            value: 40,
          },
        ],
        subtitle: "Illustrative monthly split",
        title: "Income Allocation",
        type: "allocation_bar",
        variant: "segmented",
      },
      {
        items: [
          {
            detail: "Guides & SEO",
            displayValue: "2.5 hrs",
            label: "Inbound",
            tone: "success",
            value: 2.5,
          },
          {
            detail: "Follow-ups",
            displayValue: "1.5 hrs",
            label: "Outreach",
            tone: "warning",
            value: 1.5,
          },
        ],
        title: "Weekly Rhythm",
        type: "allocation_bar",
        variant: "horizontal",
      },
      {
        badgeColumns: [2],
        columns: ["Initiative", "Impact", "Priority"],
        rows: [
          ["Fix broken signup link", "High conversion lift", "URGENT"],
          ["Publish customer stories", "Builds trust", "QUICK WIN"],
        ],
        type: "table",
      },
      {
        chart: {
          categories: ["Q1", "Q2", "Q3", "Q4"],
          currency: "GBP",
          goalLine: { label: "£3,500 Goal Floor", value: 3500 },
          series: [
            { name: "Core", values: [400, 1000, 1800, 2800] },
            { name: "Add-ons", values: [150, 500, 900, 1700] },
          ],
          type: "stacked_bar",
        },
        title: "Projected Revenue Climb",
        type: "figure",
      },
      {
        items: [
          {
            checked: true,
            detail: "Completed baseline",
            tag: "WEEK 1",
            text: "Record starting numbers",
          },
          {
            detail: "Review every Friday",
            tag: "WEEKLY",
            text: "Update five-number scorecard",
          },
        ],
        subtitle: "Desk companion checklist",
        title: "Action Checklist",
        type: "checklist",
      },
      {
        code: "POST /v1/runs -> { run_id, status }\nscore = wq * quality - wc * cost",
        language: "contract",
        theme: "dark",
        title: "Execution Contract",
        type: "code_block",
      },
      {
        steps: [
          { detail: "Authenticate and persist request", label: "Accept" },
          {
            detail: "Validate outputs with independent reviewer",
            label: "Verify",
          },
        ],
        title: "Request Lifecycle",
        type: "numbered_steps",
      },
      {
        caption: "Layered control plane diagram",
        layers: [
          {
            nodes: [{ subtitle: "Desktop, Android, iPhone", title: "Clients" }],
            tone: "accent",
          },
          {
            nodes: [
              { subtitle: "Routing & budgets", title: "Model Gateway" },
              { subtitle: "Policies & approvals", title: "Tool Broker" },
            ],
          },
          {
            nodes: [{ title: "Audit logs | Traces | Secrets" }],
            tone: "primary",
          },
        ],
        title: "System Architecture",
        type: "architecture_layers",
      },
    ],
    coverPage: {
      badge: "2027 STRATEGIC PLAN",
      date: "1 January 2027",
      eyebrow: "EXECUTIVE ROADMAP · WORKING DOCUMENT",
      highlights: ["Core Operations", "Compliance & Reporting"],
      metrics: [
        { label: "Target Monthly Run-Rate", value: "£4,500" },
        { label: "Weekly Cap", value: "< 10 hrs" },
      ],
      organization: "Northstar Operations Ltd",
      style: "executive_dark",
    },
    kind: "document",
    palette: "teal",
    subtitle: "A calm, repeatable operating plan for sustainable growth.",
    title: "2027 Growth & Operating Plan",
  });
  assert.equal(plan.kind, "document");
  const html = buildDocumentHtml(plan);
  assert.match(html, /doc-cover--dark/u);
  assert.match(html, /#0E2A33/u);
  assert.match(html, /doc-cover__kpi-val">£4,500/u);
  assert.match(html, /doc-card-grid--2/u);
  assert.match(html, /doc-seg-bar/u);
  assert.match(html, /doc-hbar-list/u);
  assert.match(html, /doc-badge--danger">URGENT/u);
  assert.match(html, /doc-badge--success">QUICK WIN/u);
  assert.match(html, /stroke-dasharray="5 4"/u);
  assert.match(html, /£3,500 Goal Floor/u);
  assert.match(html, /doc-checklist/u);
  assert.match(html, /doc-code--dark/u);
  assert.match(html, /doc-steps__num">01/u);
  assert.match(html, /doc-arch__arrow/u);
  assert.match(html, /☑/u);
  assert.match(html, /☐/u);

  const built = await buildOfficeFile(plan);
  assert.ok(built.bytes.byteLength > 2000);
});
