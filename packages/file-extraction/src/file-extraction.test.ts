import assert from "node:assert/strict";
import test from "node:test";

import { strToU8, zipSync } from "fflate";

import { docxWith, pdfWithPages, pptxWith, xlsxWith } from "./fixtures.js";
import {
  assessRequestedFormatSupport,
  FORMAT_CAPABILITY_REGISTRY_V1,
  chunkUnits,
  detectMediaType,
  dxfToPdf,
  extractPdf,
  editXmlDocument,
  extractFile,
  extractPdfInWorker,
  formatExcelDateSerial,
  getFormatCapability,
  inspectOfficePackage,
  isExcelDateFormat,
  listDeliverableFormats,
  parseAndValidateXml,
  translateSharedFormula,
} from "./index.js";

test("a 100-page PDF yields one unit per page with its number", async () => {
  const pages = Array.from({ length: 100 }, (_, index) =>
    index === 56
      ? "Quarterly revenue for March was 41,230 pounds."
      : `Page ${index + 1} covers routine operating detail.`,
  );
  const bytes = pdfWithPages(pages);
  assert.equal(detectMediaType("report.pdf", bytes), "application/pdf");
  const result = await extractFile(bytes, "application/pdf");
  assert.equal(result.status, "extracted");
  assert.equal(result.summary, "100 pages");
  assert.equal(result.units.length, 100);
  const page = result.units.find((unit) => unit.text.includes("41,230"));
  assert.equal(page?.label, "Page 57");
  assert.equal(page?.index, 57);
});

test("Word sections follow headings and keep tables as rows", async () => {
  const bytes = docxWith([
    { paragraph: "Prepared for the board." },
    { heading: "Budget" },
    { paragraph: "Spend stays within plan & on time." },
    {
      table: [
        ["Item", "Cost"],
        ["Venue", "1,200"],
      ],
    },
    { heading: "Risks" },
    { paragraph: "Supplier delays." },
  ]);
  const mediaType = detectMediaType("plan.docx", bytes);
  const result = await extractFile(bytes, mediaType);
  assert.deepEqual(
    result.units.map((unit) => unit.label),
    ["Opening", "Budget", "Risks", "Document structure"],
  );
  assert.match(result.units[1]!.text, /within plan & on time/);
  assert.match(result.units[1]!.text, /Venue \| 1,200/);
});

test("PowerPoint slides come in order with their speaker notes", async () => {
  const bytes = pptxWith([
    { lines: ["Roadmap", "Q1 launch"] },
    { lines: ["Pricing"], notes: "Mention the student discount." },
  ]);
  const result = await extractFile(bytes, detectMediaType("deck.pptx", bytes));
  assert.deepEqual(
    result.units.map((unit) => unit.label),
    ["Slide 1", "Slide 2"],
  );
  assert.match(
    result.units[1]!.text,
    /Speaker notes: Mention the student discount\./,
  );
  assert.doesNotMatch(result.units[1]!.text, /notes: 2/);
});

test("Excel sheets list cell values, with formulas shown beside their results", async () => {
  const bytes = xlsxWith([
    {
      cells: [
        ["A1", "Month"],
        ["B1", "Revenue"],
        ["A2", "January"],
        ["B2", 1200],
        ["A3", "February"],
        ["B3", 1350.5],
        ["A4", "Total"],
        ["B4", 2550.5, "SUM(B2:B3)"],
      ],
      name: "Revenue",
    },
    { cells: [["A1", "Notes"]], name: "Notes" },
  ]);
  const result = await extractFile(bytes, detectMediaType("book.xlsx", bytes));
  assert.equal(result.summary, "2 sheets");
  const sheet = result.units[0]!;
  assert.equal(sheet.label, "Sheet Revenue");
  assert.match(sheet.text, /B3 = 1350\.5/);
  assert.match(sheet.text, /B4 = 2550\.5 \(formula =SUM\(B2:B3\)\)/);
  assert.match(sheet.text, /A2 = January; B2 = 1200/);
});

test("text and code files are read as UTF-8, images are marked for vision", async () => {
  const code = new TextEncoder().encode("export const answer = 42;\n");
  assert.equal(detectMediaType("answer.ts", code), "text/plain");
  const text = await extractFile(code, "text/plain");
  assert.equal(text.status, "extracted");
  assert.match(text.units[0]!.text, /answer = 42/);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(detectMediaType("chart.png", png), "image/png");
  assert.equal((await extractFile(png, "image/png")).status, "image");
  await assert.rejects(
    extractFile(new Uint8Array([0xff, 0xfe, 0x00]), "text/plain"),
    /not valid UTF-8/,
  );
});

test("a file whose bytes contradict its name is refused", () => {
  assert.throws(
    () => detectMediaType("fake.pdf", new TextEncoder().encode("hello")),
    /does not look like a \.pdf/,
  );
  assert.throws(
    () => detectMediaType("program.exe", new Uint8Array([0x4d, 0x5a])),
    /cannot read \.exe/,
  );
});

test("chunks stay quotable and keep the unit they came from", () => {
  const long = "word ".repeat(1_000).trim();
  const chunks = chunkUnits("file_1", [
    { index: 3, kind: "page", label: "Page 3", text: `${long}\n\nShort tail.` },
  ]);
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every((chunk) => chunk.text.length <= 1_500));
  assert.ok(chunks.every((chunk) => chunk.unitLabel === "Page 3"));
  assert.equal(chunks[0]!.id, "file_1:page3:0");
  assert.match(chunks.at(-1)!.text, /Short tail\./);
});

function zipXml(entries: Record<string, string>): Uint8Array {
  return zipSync(
    Object.fromEntries(
      Object.entries({
        "[Content_Types].xml":
          '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
        ...entries,
      }).map(([name, value]) => [name, strToU8(value)]),
    ),
  );
}

const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PPTX_MIME =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

test("xmldom DOCX parsing preserves tabs, breaks, entities, content controls, and resists malformed XML/XXE", async () => {
  const bytes = zipXml({
    "word/document.xml":
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>` +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:body>` +
      `<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Board &amp; Audit &#x2014; Q4</w:t></w:r></w:p>` +
      `<w:p><w:r><w:t>Col A</w:t><w:tab/><w:t>Col B</w:t><w:br/><w:t>Line 2</w:t></w:r></w:p>` +
      `<w:sdt><w:sdtContent><w:p><w:r><w:t>Inside content control</w:t></w:r></w:p></w:sdtContent></w:sdt>` +
      `<w:p><w:r><w:t>&xxe;safe</w:t></w:r></w:p>` +
      `</w:body></w:document>`,
  });
  const result = await extractFile(bytes, DOCX_MIME);
  assert.equal(result.status, "extracted");
  assert.equal(result.units.length, 1);
  assert.equal(result.units[0]!.label, "Board & Audit — Q4");
  assert.match(result.units[0]!.text, /Col A\tCol B\nLine 2/u);
  assert.match(result.units[0]!.text, /Inside content control/u);
  assert.doesNotMatch(result.units[0]!.text, /root:/u);

  // Mildly malformed XML (bare & and unquoted attribute) recovers without throwing.
  const recoverable = zipXml({
    "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p w:rsid=123><w:r><w:t>Recovered & text</w:t></w:r></w:p></w:body></w:document>`,
  });
  const recovered = await extractFile(recoverable, DOCX_MIME);
  assert.equal(recovered.status, "extracted");
  assert.match(recovered.units[0]!.text, /Recovered & text/u);

  // Severely truncated XML never crashes the process.
  const truncated = zipXml({
    "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:broken`,
  });
  const truncatedRes = await extractFile(truncated, DOCX_MIME);
  assert.ok(
    truncatedRes.status === "unsupported" ||
      truncatedRes.status === "extracted",
  );
});

test("xmldom PPTX parsing follows presentation slide order and skips external rels", async () => {
  const bytes = zipXml({
    "ppt/_rels/presentation.xml.rels":
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="slide" Target="slides/slide2.xml"/>` +
      `<Relationship Id="rId2" Type="slide" Target="slides/slide1.xml"/>` +
      `<Relationship Id="rId3" Type="hyperlink" Target="https://example.com" TargetMode="External"/>` +
      `</Relationships>`,
    "ppt/presentation.xml":
      `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
      `<p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst>` +
      `</p:presentation>`,
    "ppt/slides/slide1.xml":
      `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
      `<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Second in deck</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    "ppt/slides/slide2.xml":
      `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
      `<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>First</a:t><a:br/><a:t>in deck</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  });
  const result = await extractFile(bytes, PPTX_MIME);
  assert.equal(result.status, "extracted");
  assert.equal(result.units.length, 2);
  assert.equal(result.units[0]!.text, "First\nin deck");
  assert.equal(result.units[1]!.text, "Second in deck");
});

test("Excel styles.xml date formats (built-in, custom, 1900 leap bug, and 1904 epoch) format ISO dates", async () => {
  // Unit checks on format classification (quoted literals & [Color] tags ignored).
  assert.equal(isExcelDateFormat(14), true);
  assert.equal(isExcelDateFormat(22), true);
  assert.equal(isExcelDateFormat(45), true);
  assert.equal(isExcelDateFormat(2), false);
  const custom = new Map<number, string>([
    [164, "yyyy-mm-dd"],
    [165, "[Red]dd/mm/yyyy hh:mm"],
    [166, '"mm" #,##0.00'],
    [167, '[Blue]#,##0.00;"days"'],
    [168, "#,##0\\ \\d"],
  ]);
  assert.equal(isExcelDateFormat(164, custom), true);
  assert.equal(isExcelDateFormat(165, custom), true);
  assert.equal(isExcelDateFormat(166, custom), false);
  assert.equal(isExcelDateFormat(167, custom), false);
  assert.equal(isExcelDateFormat(168, custom), false);

  // 1900 epoch + Lotus leap-year bug checks.
  assert.equal(formatExcelDateSerial(1, false), "1900-01-01");
  assert.equal(formatExcelDateSerial(59, false), "1900-02-28");
  assert.equal(formatExcelDateSerial(60, false), "1900-02-29");
  assert.equal(formatExcelDateSerial(61, false), "1900-03-01");
  assert.equal(formatExcelDateSerial(46353, false), "2026-11-27");
  assert.equal(formatExcelDateSerial(46353.625, false), "2026-11-27 15:00");
  assert.equal(formatExcelDateSerial(0.375, false, "time"), "09:00");

  // 1904 Mac epoch checks.
  assert.equal(formatExcelDateSerial(0, true), "1904-01-01");
  assert.equal(formatExcelDateSerial(44891, true), "2026-11-27");

  // End-to-end XLSX with xl/styles.xml (1900 epoch).
  const ns =
    'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const xlsx1900 = zipXml({
    "xl/_rels/workbook.xml.rels":
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>` +
      `</Relationships>`,
    "xl/styles.xml":
      `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<numFmts count="3">` +
      `<numFmt numFmtId="164" formatCode="[Green]yyyy-mm-dd hh:mm"/>` +
      `<numFmt numFmtId="165" formatCode="&quot;days&quot; #,##0"/>` +
      `<numFmt numFmtId="166" formatCode="dd-mmm-yy"/>` +
      `</numFmts>` +
      `<cellXfs count="5">` +
      `<xf numFmtId="0"/>` +
      `<xf numFmtId="14"/>` +
      `<xf numFmtId="164"/>` +
      `<xf numFmtId="165"/>` +
      `<xf numFmtId="20"/>` +
      `</cellXfs>` +
      `</styleSheet>`,
    "xl/workbook.xml": `<workbook ${ns}><sheets><sheet name="Schedule" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/worksheets/sheet1.xml":
      `<worksheet ${ns}><sheetData>` +
      `<row r="1">` +
      `<c r="A1" s="1"><v>46353</v></c>` +
      `<c r="B1" s="2"><v>46353.5</v></c>` +
      `<c r="C1" s="3"><v>46353</v></c>` +
      `<c r="D1" s="4"><v>0.375</v></c>` +
      `<c r="E1" s="1"><f>A1+7</f><v>46360</v></c>` +
      `</row>` +
      `</sheetData></worksheet>`,
  });
  const parsed1900 = await extractFile(xlsx1900, XLSX_MIME);
  assert.equal(parsed1900.status, "extracted");
  const text1900 = parsed1900.units[0]!.text;
  assert.match(text1900, /A1 = 2026-11-27/u);
  assert.match(text1900, /B1 = 2026-11-27 12:00/u);
  assert.match(text1900, /C1 = 46353/u, "quoted 'days' must stay numeric");
  assert.match(text1900, /D1 = 09:00/u);
  assert.match(text1900, /E1 = 2026-12-04 \(formula =A1\+7\)/u);

  // End-to-end XLSX with Mac date1904="1".
  const xlsx1904 = zipXml({
    "xl/_rels/workbook.xml.rels":
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>` +
      `</Relationships>`,
    "xl/styles.xml":
      `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs>` +
      `</styleSheet>`,
    "xl/workbook.xml": `<workbook ${ns}><workbookPr date1904="1"/><sheets><sheet name="MacDates" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/worksheets/sheet1.xml": `<worksheet ${ns}><sheetData><row r="1"><c r="A1" s="1"><v>44891</v></c></row></sheetData></worksheet>`,
  });
  const parsed1904 = await extractFile(xlsx1904, XLSX_MIME);
  assert.match(parsed1904.units[0]!.text, /A1 = 2026-11-27/u);
});

test("Excel shared formulas translate relative refs while respecting $ absolute locks", async () => {
  assert.equal(
    translateSharedFormula("A2*$B$1+$A2+B$2", 0, 2),
    "A4*$B$1+$A4+B$2",
  );
  assert.equal(
    translateSharedFormula("A2*$B$1+$A2+B$2", 2, 1),
    "C3*$B$1+$A3+D$2",
  );
  assert.equal(
    translateSharedFormula(`'Sales 2026'!A2 + Q1!$C2 + LOG10(D2) + "A2"`, 1, 3),
    `'Sales 2026'!B5 + Q1!$C5 + LOG10(E5) + "A2"`,
  );

  const ns =
    'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const bytes = zipXml({
    "xl/_rels/workbook.xml.rels":
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>` +
      `</Relationships>`,
    "xl/workbook.xml": `<workbook ${ns}><sheets><sheet name="Calc" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/worksheets/sheet1.xml":
      `<worksheet ${ns}><sheetData>` +
      `<row r="1"><c r="D1"><v>1.2</v></c></row>` +
      `<row r="2"><c r="A2"><v>10</v></c><c r="B2"><f t="shared" si="0" ref="B2:B4">A2*$D$1</f><v>12</v></c><c r="C2"><f t="shared" si="1" ref="C2:D2">SUM($A2:B2)</f><v>22</v></c><c r="D2"><f t="shared" si="1"/><v>44</v></c></row>` +
      `<row r="3"><c r="A3"><v>20</v></c><c r="B3"><f t="shared" si="0"/><v>24</v></c></row>` +
      `<row r="4"><c r="A4"><v>30</v></c><c r="B4"><f t="shared" si="0"/><v>36</v></c></row>` +
      `</sheetData></worksheet>`,
  });
  const result = await extractFile(bytes, XLSX_MIME);
  const sheetText = result.units[0]!.text;
  assert.match(sheetText, /B2 = 12 \(formula =A2\*\$D\$1\)/u);
  assert.match(sheetText, /B3 = 24 \(formula =A3\*\$D\$1\)/u);
  assert.match(sheetText, /B4 = 36 \(formula =A4\*\$D\$1\)/u);
  assert.match(sheetText, /C2 = 22 \(formula =SUM\(\$A2:B2\)\)/u);
  assert.match(sheetText, /D2 = 44 \(formula =SUM\(\$A2:C2\)\)/u);
});

test("scanned PDF detection marks pages with < 25 non-whitespace chars and computes isLikelyScanned", async () => {
  // All pages empty -> fully scanned.
  const fullyScanned = await extractFile(
    pdfWithPages(["", "   ", ""]),
    "application/pdf",
  );
  assert.equal(fullyScanned.status, "unsupported");
  assert.equal(fullyScanned.isLikelyScanned, true);
  assert.deepEqual(fullyScanned.scannedPages, [1, 2, 3]);
  assert.match(fullyScanned.summary, /probably scanned/u);

  // Mixed PDF: 1 of 3 pages scanned -> isLikelyScanned is false.
  const oneOfThree = await extractFile(
    pdfWithPages([
      "Page 1 has plenty of real selectable text for extraction.",
      "Page 2 also contains normal narrative text beyond twenty-five chars.",
      "",
    ]),
    "application/pdf",
  );
  assert.equal(oneOfThree.status, "extracted");
  assert.equal(oneOfThree.isLikelyScanned, false);
  assert.deepEqual(oneOfThree.scannedPages, [3]);

  // Mixed PDF: 2 of 4 pages < 25 non-whitespace chars -> 50% -> isLikelyScanned is true.
  const halfScanned = await extractFile(
    pdfWithPages([
      "Page 1 contains enough narrative text to exceed twenty-five characters.",
      "Fig 2",
      "Page 3 contains enough narrative text to exceed twenty-five characters.",
      "",
    ]),
    "application/pdf",
  );
  assert.equal(halfScanned.status, "extracted");
  assert.equal(halfScanned.isLikelyScanned, true);
  assert.deepEqual(halfScanned.scannedPages, [2, 4]);
});

test("extractPdfInWorker runs off the main thread, keeps caller bytes intact, and falls back when worker file is absent", async () => {
  const pages = Array.from({ length: 100 }, (_, index) =>
    index === 41
      ? "Worker thread extracted page 42 with full accuracy."
      : `Page ${index + 1} holds standard operating record text for worker test.`,
  );
  const bytes = pdfWithPages(pages);
  const originalLength = bytes.byteLength;

  const workerResult = await extractPdfInWorker(bytes);
  assert.equal(workerResult.pageCount, 100);
  assert.equal(workerResult.units.length, 100);
  assert.equal(workerResult.isLikelyScanned, false);
  assert.deepEqual(workerResult.scannedPages, []);
  assert.match(
    workerResult.units[41]!.text,
    /Worker thread extracted page 42/u,
  );
  assert.equal(
    bytes.byteLength,
    originalLength,
    "caller Uint8Array must not be detached by worker transfer",
  );

  // Missing worker path safely falls back to direct extractPdf.
  const fallbackResult = await extractPdfInWorker(
    pdfWithPages(["Direct fallback page with enough readable text here."]),
    { workerPath: "/nonexistent/pdf-worker-missing.js" },
  );
  assert.equal(fallbackResult.pageCount, 1);
  assert.match(fallbackResult.units[0]!.text, /Direct fallback page/u);
});

test("inspectOfficePackage spots macros, embedded objects and external links", () => {
  const clean = inspectOfficePackage(docxWith([{ paragraph: "Hello" }]));
  assert.equal(clean.activeContent, false);
  assert.equal(clean.externalRelationships, false);
  assert.ok(clean.partCount > 0);

  const rels = (target: string) =>
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="x" Target="${target}"/></Relationships>`;
  const macro = zipSync({
    "[Content_Types].xml": strToU8("<Types/>"),
    "word/vbaProject.bin": new Uint8Array([1, 2, 3]),
    "word/_rels/document.xml.rels": strToU8(rels("media/a.png")),
  });
  assert.equal(inspectOfficePackage(macro).activeContent, true);
  const ole = zipSync({
    "ppt/embeddings/": new Uint8Array(0),
    "ppt/embeddings/oleObject1.bin": new Uint8Array([1]),
  });
  assert.equal(inspectOfficePackage(ole).activeContent, true);
  const chartData = zipSync({
    "ppt/embeddings/": new Uint8Array(0),
    "ppt/embeddings/Microsoft_Excel_Worksheet.xlsx": new Uint8Array([1]),
  });
  assert.equal(inspectOfficePackage(chartData).activeContent, false);

  const linked = zipSync({
    "[Content_Types].xml": strToU8("<Types/>"),
    "word/_rels/document.xml.rels": strToU8(
      rels('https://example.com/x" TargetMode="External'),
    ),
  });
  const result = inspectOfficePackage(linked);
  assert.equal(result.activeContent, false);
  assert.equal(result.externalRelationships, true);
});

test("detectMediaType rejects NUL, trims names, and rejects truncated headers", () => {
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const docx = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

  assert.throws(
    () => detectMediaType("report.pdf\0.txt", pdf),
    /File name is invalid/i,
  );
  assert.equal(detectMediaType(" report.PDF ", pdf), "application/pdf");
  assert.equal(detectMediaType(" chart.PNG ", png), "image/png");
  assert.equal(
    detectMediaType(" plan.DOCX ", docx),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );

  assert.throws(
    () => detectMediaType("file.pdf", new Uint8Array([0x25, 0x50])),
    TypeError,
  );
  assert.throws(
    () => detectMediaType("file.png", new Uint8Array([0x89, 0x50])),
    TypeError,
  );
  assert.throws(
    () =>
      detectMediaType("file.webp", new Uint8Array([0x52, 0x49, 0x46, 0x46])),
    TypeError,
  );
  assert.throws(
    () => detectMediaType("file.xlsx", new Uint8Array([0x50])),
    TypeError,
  );
});

test("First-class XML parsing, local XSD, business rules, security, safe edit & capability registry", async () => {
  // 1. Valid UTF-8 XML with accented names, repeated items, comments & namespaces
  const validInvoiceXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<inv:invoice xmlns:inv="https://example.com/ns/invoice" id="INV-2026-01">',
    "  <!-- Header comment preserved -->",
    "  <inv:city>Łódź / München / 東京</inv:city>",
    "  <inv:items>",
    "    <inv:item><inv:name>Planning</inv:name><inv:amount>40.00</inv:amount></inv:item>",
    "    <inv:item><inv:name>Build</inv:name><inv:amount>50.00</inv:amount></inv:item>",
    "  </inv:items>",
    "  <inv:total>90.00</inv:total>",
    "</inv:invoice>",
  ].join("\n");
  const xmlBytes = strToU8(validInvoiceXml);
  assert.equal(detectMediaType("invoice.xml", xmlBytes), "application/xml");
  const extracted = await extractFile(xmlBytes, "application/xml");
  assert.equal(extracted.status, "extracted");
  assert.equal(extracted.warnings.length, 0);
  assert.match(extracted.summary, /^Well-formed XML/u);
  assert.match(extracted.summary, /no schema applied/u);
  assert.equal(extracted.xmlValidation?.wellFormed, true);
  assert.equal(extracted.xmlValidation?.schemaStatus, "not_applied");
  assert.equal(extracted.xmlValidation?.rootElement, "inv:invoice");
  assert.equal(
    extracted.xmlValidation?.namespaces["inv"],
    "https://example.com/ns/invoice",
  );
  assert.match(extracted.units[0]?.text ?? "", /Łódź \/ München \/ 東京/u);

  // 2. Malformed unclosed tag & unbound namespace prefix surface exact line/col warnings
  const unclosedXml = "<invoice>\n  <id>1</id>\n";
  const unclosedExtracted = await extractFile(
    strToU8(unclosedXml),
    "application/xml",
  );
  assert.equal(unclosedExtracted.xmlValidation?.wellFormed, false);
  assert.match(unclosedExtracted.summary, /^Malformed XML/u);
  assert.ok(
    unclosedExtracted.warnings.some((w) => /line 1, column 1/u.test(w)),
    `Expected line/col warning, got ${JSON.stringify(unclosedExtracted.warnings)}`,
  );

  const unboundNs = parseAndValidateXml("<bad:root><child/></bad:root>");
  assert.equal(unboundNs.wellFormed, false);
  assert.ok(unboundNs.errors.some((e) => e.code === "xml_unbound_prefix"));

  // 3. Security: DOCTYPE/XXE, embedded xml-stylesheet, and oversized inputs are blocked locally
  const xxeReport = parseAndValidateXml(
    '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><foo>&xxe;</foo>',
  );
  assert.equal(xxeReport.wellFormed, false);
  assert.ok(xxeReport.errors.some((e) => e.kind === "security"));

  const stylesheetReport = parseAndValidateXml(
    '<?xml-stylesheet type="text/xsl" href="evil.xsl"?><root/>',
  );
  assert.equal(stylesheetReport.wellFormed, false);
  assert.ok(
    stylesheetReport.errors.some((e) => e.code === "xml_stylesheet_blocked"),
  );

  const oversizedReport = parseAndValidateXml("<root>abcd</root>", {
    maxBytes: 8,
  });
  assert.equal(oversizedReport.wellFormed, false);
  assert.ok(oversizedReport.errors.some((e) => e.code === "xml_too_large"));

  // 4. Local XSD validation (distinguishing schema validity from well-formedness & blocking external XSD URLs)
  const localXsd = `<?xml version="1.0" encoding="UTF-8"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" version="1.0">
  <xs:element name="delivery">
    <xs:complexType>
      <xs:sequence>
        <xs:element name="decision" type="xs:string"/>
        <xs:element name="hours" type="xs:integer"/>
      </xs:sequence>
      <xs:attribute name="version" type="xs:integer" use="required"/>
    </xs:complexType>
  </xs:element>
</xs:schema>`;
  const validDelivery =
    '<delivery version="1"><decision>hold</decision><hours>72</hours></delivery>';
  const invalidDelivery =
    "<delivery><decision>hold</decision><hours>not-a-number</hours></delivery>";

  const xsdPass = parseAndValidateXml(validDelivery, {
    schemaName: "delivery.xsd",
    xsd: localXsd,
  });
  assert.equal(xsdPass.wellFormed, true);
  assert.equal(xsdPass.schemaStatus, "valid");

  const xsdFail = parseAndValidateXml(invalidDelivery, {
    schemaName: "delivery.xsd",
    xsd: localXsd,
  });
  assert.equal(xsdFail.wellFormed, true);
  assert.equal(xsdFail.schemaStatus, "invalid");
  assert.ok(xsdFail.errors.some((e) => e.kind === "schema"));

  const externalXsd = `<?xml version="1.0"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
  <xs:import schemaLocation="https://evil.example/a.xsd"/>
  <xs:element name="delivery" type="xs:string"/>
</xs:schema>`;
  const extCheck = parseAndValidateXml(validDelivery, { xsd: externalXsd });
  assert.equal(extCheck.schemaStatus, "invalid");
  assert.ok(
    extCheck.errors.some((e) => e.code === "xsd_external_import_forbidden"),
  );

  // 5. Business rule: well-formed invoice with wrong total keeps wellFormed=true while flagging business_rule error
  const badTotalInvoice = `<invoice id="INV-9">
  <items>
    <item><amount>40.00</amount></item>
    <item><amount>50.00</amount></item>
  </items>
  <total>100.00</total>
</invoice>`;
  const bizReport = parseAndValidateXml(badTotalInvoice, {
    checkInvoiceBusinessRules: true,
  });
  assert.equal(bizReport.wellFormed, true);
  assert.ok(
    bizReport.errors.some(
      (e) => e.kind === "business_rule" && e.code === "invoice_total_mismatch",
    ),
  );

  // 6. Safe XML editor preserves comments/attributes/order, returns diff, and leaves source untouched on failure
  const edited = editXmlDocument(
    validInvoiceXml,
    [
      { op: "set_element_text", path: "inv:invoice/inv:total", value: "90.00" },
      {
        op: "set_attribute",
        path: "inv:invoice",
        name: "id",
        value: "INV-2026-02",
      },
    ],
    { checkInvoiceBusinessRules: true },
  );
  assert.equal(edited.ok, true);
  assert.equal(edited.changed, true);
  assert.match(edited.diff, /INV-2026-02/u);
  assert.match(edited.xml, /<!-- Header comment preserved -->/u);

  const rejectedEdit = editXmlDocument(
    validInvoiceXml,
    [
      {
        op: "set_element_text",
        path: "inv:invoice/inv:total",
        value: "999.00",
      },
    ],
    { checkInvoiceBusinessRules: true },
  );
  assert.equal(rejectedEdit.ok, false);
  assert.equal(rejectedEdit.xml, validInvoiceXml);

  // 7. Capability registry covers core families and treats XML as first-class validated format
  const xmlCap = getFormatCapability("xml");
  assert.equal(xmlCap?.read, "validated");
  assert.equal(xmlCap?.create, "validated");
  assert.equal(xmlCap?.edit, "validated");
  assert.equal(xmlCap?.validate, "validated");
  assert.ok(
    FORMAT_CAPABILITY_REGISTRY_V1.length >= 10 &&
      listDeliverableFormats().some((f) => f.id === "pdf") &&
      listDeliverableFormats().some((f) => f.id === "xml"),
  );
});

test("P2 broaden formats: ODT, ODS, ODP, RTF, EPUB, ICS, VCF, and EML extract read-only with conversion warnings and legacy guidance", async () => {
  // 1. ODT (with DOCTYPE stripped safely)
  const odtBytes = zipSync({
    mimetype: strToU8("application/vnd.oasis.opendocument.text"),
    "content.xml": strToU8(
      '<!DOCTYPE office:document-content [<!ENTITY xxe "bad">]><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:h>Delivery Review</text:h><text:p>Hold pilot rollout until Friday.</text:p></office:text></office:body></office:document-content>',
    ),
  });
  assert.equal(
    detectMediaType("brief.odt", odtBytes),
    "application/vnd.oasis.opendocument.text",
  );
  const odt = await extractFile(
    odtBytes,
    "application/vnd.oasis.opendocument.text",
  );
  assert.equal(odt.status, "extracted");
  assert.match(odt.units[0]?.text ?? "", /Hold pilot rollout/u);
  assert.ok(odt.warnings.some((w) => /Read-only OpenDocument/iu.test(w)));

  // 2. ODS with repeated columns capped safely
  const odsBytes = zipSync({
    mimetype: strToU8("application/vnd.oasis.opendocument.spreadsheet"),
    "content.xml": strToU8(
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Hours"><table:table-row><table:table-cell><text:p>Build</text:p></table:table-cell><table:table-cell table:number-columns-repeated="2"><text:p>55</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
    ),
  });
  const ods = await extractFile(
    odsBytes,
    "application/vnd.oasis.opendocument.spreadsheet",
  );
  assert.equal(ods.status, "extracted");
  assert.equal(ods.units[0]?.label, "Sheet Hours");
  assert.equal(ods.units[0]?.text, "Build\t55\t55");
  assert.ok(ods.warnings.some((w) => /Read-only OpenDocument/iu.test(w)));

  // 3. ODP slides
  const odpBytes = zipSync({
    mimetype: strToU8("application/vnd.oasis.opendocument.presentation"),
    "content.xml": strToU8(
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:presentation><draw:page><draw:frame><draw:text-box><text:p>Decision slide</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>',
    ),
  });
  const odp = await extractFile(
    odpBytes,
    "application/vnd.oasis.opendocument.presentation",
  );
  assert.equal(odp.status, "extracted");
  assert.equal(odp.units[0]?.kind, "slide");
  assert.match(odp.units[0]?.text ?? "", /Decision slide/u);

  // 4. RTF (strips fonttbl metadata and decodes Unicode \uN? + \'a3 pound sign)
  const rtfRaw =
    "{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}\\pard Pilot cost: \\'a34,070\\par Next: \\u8212?hold.\\par}";
  const rtfBytes = strToU8(rtfRaw);
  assert.equal(detectMediaType("memo.rtf", rtfBytes), "application/rtf");
  const rtf = await extractFile(rtfBytes, "application/rtf");
  assert.equal(rtf.status, "extracted");
  assert.doesNotMatch(rtf.units[0]?.text ?? "", /Arial/u);
  assert.match(rtf.units[0]?.text ?? "", /£4,070/u);
  assert.match(rtf.units[0]?.text ?? "", /—hold\./u);
  assert.ok(rtf.warnings.some((w) => /Read-only RTF/iu.test(w)));
  assert.throws(() => detectMediaType("fake.rtf", strToU8("not rtf")), /rtf/i);

  // 5. EPUB (follows container.xml -> OPF spine, strips <script>)
  const epubBytes = zipSync({
    mimetype: strToU8("application/epub+zip"),
    "META-INF/container.xml": strToU8(
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ),
    "OPS/content.opf": strToU8(
      '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>',
    ),
    "OPS/ch1.xhtml": strToU8(
      "<html><body><script>evil()</script><h1>Chapter One</h1><p>Read-only e-book text.</p></body></html>",
    ),
  });
  const epub = await extractFile(
    epubBytes,
    detectMediaType("guide.epub", epubBytes),
  );
  assert.equal(epub.status, "extracted");
  assert.doesNotMatch(epub.units[0]?.text ?? "", /evil/u);
  assert.match(
    epub.units[0]?.text ?? "",
    /Chapter One\nRead-only e-book text/u,
  );

  // 6. ICS calendar
  const icsBytes = strToU8(
    [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "SUMMARY:Pilot Gate Review",
      "DTSTART:20261215T090000Z",
      "DTEND:20261215T100000Z",
      "DESCRIPTION:Check keyboard focus\\n on date fields.",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n"),
  );
  const ics = await extractFile(
    icsBytes,
    detectMediaType("gate.ics", icsBytes),
  );
  assert.equal(ics.status, "extracted");
  assert.match(ics.units[0]?.text ?? "", /Pilot Gate Review/u);
  assert.match(ics.units[0]?.text ?? "", /Check keyboard focus/u);

  // 7. VCF contact
  const vcfBytes = strToU8(
    [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "FN:Alex Mercer",
      "ORG:Fieldradar",
      "EMAIL:alex@example.com",
      "PHOTO;ENCODING=BASE64:AAAA",
      "END:VCARD",
    ].join("\n"),
  );
  const vcf = await extractFile(
    vcfBytes,
    detectMediaType("alex.vcf", vcfBytes),
  );
  assert.equal(vcf.status, "extracted");
  assert.match(vcf.units[0]?.text ?? "", /Alex Mercer/u);
  assert.match(vcf.units[0]?.text ?? "", /Email: alex@example\.com/u);
  assert.doesNotMatch(vcf.units[0]?.text ?? "", /AAAA/u);

  // 8. EML email (multipart with quoted-printable text)
  const emlBytes = strToU8(
    [
      "From: chris@example.com",
      "To: team@example.com",
      "Subject: Release status",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "Total cost =C2=A34,070.=0AStatus: hold.",
    ].join("\r\n"),
  );
  const eml = await extractFile(emlBytes, detectMediaType("msg.eml", emlBytes));
  assert.equal(eml.status, "extracted");
  assert.match(eml.units[0]?.text ?? "", /Subject: Release status/u);
  assert.match(eml.units[0]?.text ?? "", /£4,070/u);

  // 9. Legacy binary Office & iWork guidance + capability registry check
  assert.throws(
    () => detectMediaType("old.doc", new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])),
    /\.docx or \.pdf/u,
  );
  assert.throws(
    () => detectMediaType("deck.key", new Uint8Array([0x50, 0x4b, 0x03, 0x04])),
    /\.pptx or \.pdf/u,
  );
  assert.equal(getFormatCapability("odt")?.read, "validated");
  assert.equal(getFormatCapability("odt")?.create, "unsupported");
  assert.equal(getFormatCapability("doc")?.read, "unsupported");
  assert.equal(getFormatCapability("pages")?.read, "unsupported");
});

test("IR-414-11: authoritative format registry covers 17 core + 8 read-only formats, detects .svg/.xsd/.mmd, and discloses unsupported XSD constructs with round-trip namespace preservation", async () => {
  const coreIds = [
    "docx",
    "xlsx",
    "pptx",
    "pdf",
    "xml",
    "xsd",
    "json",
    "jsonl",
    "yaml",
    "toml",
    "csv",
    "tsv",
    "md",
    "html",
    "svg",
    "mmd",
    "txt",
  ];
  for (const id of coreIds) {
    const cap = getFormatCapability(id);
    assert.ok(cap, `Missing capability entry for ${id}`);
    assert.notEqual(cap.create, "unsupported", `${id} must be creatable`);
    assert.ok(cap.fidelityLimitations.length > 0);
  }
  const support = assessRequestedFormatSupport([
    "pdf",
    "docx",
    "svg",
    "yaml",
    "toml",
    "pages",
  ]);
  assert.equal(support.supported.length, 5);
  assert.deepEqual(
    support.unsupported.map((u) => u.format),
    ["pages"],
  );

  const svgBytes = strToU8(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><rect width="80" height="20"/></svg>',
  );
  assert.equal(detectMediaType("diagram.svg", svgBytes), "application/xml");
  const svgExtracted = await extractFile(
    svgBytes,
    detectMediaType("diagram.svg", svgBytes),
  );
  assert.equal(svgExtracted.status, "extracted");

  const xsdText = [
    '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" version="1.0">',
    '  <xs:element name="order"><xs:complexType mixed="true"><xs:sequence><xs:element name="total" type="xs:decimal"/><xs:any minOccurs="0"/></xs:sequence><xs:attribute name="currency" type="xs:string" use="required"/></xs:complexType></xs:element>',
    "</xs:schema>",
  ].join("\n");
  const xsdBytes = strToU8(xsdText);
  assert.equal(detectMediaType("schema.xsd", xsdBytes), "application/xml");
  const xmlDoc =
    '<ns:order xmlns:ns="urn:test" currency="GBP"><ns:total>42.50</ns:total></ns:order>';
  const report = parseAndValidateXml(xmlDoc, { xsd: xsdText });
  assert.equal(report.wellFormed, true);
  assert.ok(report.unsupportedConstructs?.includes("xs:any"));
  assert.ok(
    report.unsupportedConstructs?.includes('complexType[@mixed="true"]'),
  );
  assert.ok(
    report.warnings.some((w) => w.includes("Unsupported XSD construct")),
  );

  const edited = editXmlDocument(xmlDoc, [
    { op: "set_element_text", path: "/ns:order/ns:total", value: "99.75" },
  ]);
  assert.equal(edited.ok, true);
  assert.match(edited.xml, /xmlns:ns="urn:test"/);
  assert.match(edited.xml, /currency="GBP"/);
  assert.match(edited.xml, /<ns:total>99\.75<\/ns:total>/);
});

test("unsupported assertions cannot certify a document or an edit, and known errors remain invalid", () => {
  const xsd =
    '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" version="1.1"><xs:element name="invoice"><xs:complexType><xs:attribute name="total" type="xs:integer" use="required"/><xs:assert test="@total gt 0"/></xs:complexType></xs:element></xs:schema>';
  const xml = '<invoice total="-1"/>';
  const partial = parseAndValidateXml(xml, { xsd });
  assert.equal(partial.schemaStatus, "partial");
  assert.deepEqual(partial.unsupportedConstructs, ["xs:assert"]);
  assert.equal(editXmlDocument(xml, [], { xsd }).ok, false);
  const edit = editXmlDocument(
    xml,
    [{ op: "set_attribute", name: "total", path: "invoice", value: "1" }],
    { xsd },
  );
  assert.equal(edit.ok, false);
  assert.equal(edit.xml, xml);
  assert.equal(
    parseAndValidateXml("<invoice/>", { xsd }).schemaStatus,
    "invalid",
  );
});

test("format capability matrix v2 declares tiers, preservation, reopen, and pre-edit warnings accurately", async () => {
  const {
    FORMAT_CAPABILITY_MATRIX_VERSION,
    buildFormatCapabilityMatrixV1,
    getFormatCapability,
    inspectPreEditFormatWarnings,
  } = await import("./index.js");

  const matrix = buildFormatCapabilityMatrixV1();
  assert.equal(matrix.schemaVersion, FORMAT_CAPABILITY_MATRIX_VERSION);
  assert.equal(matrix.totalFormats, matrix.formats.length);
  assert.ok(matrix.byTier.first >= 12);
  assert.ok(matrix.byTier.demand_led >= 6);
  assert.ok(matrix.byTier.specialist >= 4);

  // Every first-tier format exposes identify, read, preview, create, edit, preserve, validate, export, reopen
  for (const id of [
    "pdf",
    "docx",
    "xlsx",
    "pptx",
    "xml",
    "xsd",
    "csv",
    "tsv",
    "json",
    "jsonl",
    "md",
    "html",
    "svg",
    "mmd",
  ]) {
    const cap = getFormatCapability(id);
    assert.ok(cap, `missing capability entry for ${id}`);
    assert.equal(cap.tier, "first");
    assert.notEqual(cap.identify, "unsupported");
    assert.notEqual(cap.read, "unsupported");
    assert.notEqual(cap.reopen, "unsupported");
  }

  // Macros disabled warning on Office formats
  const xlsxWarn = inspectPreEditFormatWarnings(".xlsx");
  assert.equal(xlsxWarn.recommendedFlow, "copy_on_edit");
  assert.ok(xlsxWarn.warnings.some((w) => /macro/iu.test(w)));

  // XXE / DTD / partial XSD warnings on XML & XSD
  const xmlWarn = inspectPreEditFormatWarnings(".xml");
  assert.equal(xmlWarn.recommendedFlow, "in_place");
  assert.ok(xmlWarn.warnings.some((w) => /XXE|DTD/iu.test(w)));
  assert.ok(xmlWarn.warnings.some((w) => /partial XSD/iu.test(w)));

  // Specialist PDF/A & Apple iWork disclose read-only/unsupported status before edit
  const pdfaWarn = inspectPreEditFormatWarnings(".pdfa");
  assert.equal(pdfaWarn.tier, "specialist");
  assert.equal(pdfaWarn.canEditInPlace, false);
  assert.equal(pdfaWarn.recommendedFlow, "read_only");

  const iworkWarn = inspectPreEditFormatWarnings(".pages");
  assert.equal(iworkWarn.tier, "specialist");
  assert.equal(iworkWarn.canEditInPlace, false);
  assert.equal(iworkWarn.recommendedFlow, "unsupported");

  // CSV extraction round-trip matches matrix read declaration
  const csvBytes = strToU8("code,amount\n00123,42.50\n");
  const csvExtracted = await extractFile(
    csvBytes,
    detectMediaType("sample.csv", csvBytes),
  );
  assert.equal(csvExtracted.status, "extracted");
  assert.match(csvExtracted.units.map((u) => u.text).join("\n"), /00123/);
});

/** A DXF from pairs: code, value, code, value. */
const dxf = (...pairs: (number | string)[]) =>
  new TextEncoder().encode(`${pairs.map(String).join("\r\n")}\r\n0\r\nEOF\r\n`);
const line = (layer: string, ...at: number[]) => [
  0,
  "LINE",
  8,
  layer,
  10,
  at[0]!,
  20,
  at[1]!,
  11,
  at[2]!,
  21,
  at[3]!,
];

test("a CAD drawing gives its true sizes, blocks and words", async () => {
  const bytes = dxf(
    0,
    "SECTION",
    2,
    "HEADER",
    9,
    "$INSUNITS",
    70,
    4,
    0,
    "ENDSEC",
    0,
    "SECTION",
    2,
    "TABLES",
    0,
    "TABLE",
    2,
    "LAYER",
    0,
    "LAYER",
    2,
    "OFF",
    70,
    0,
    62,
    -7,
    0,
    "ENDTAB",
    0,
    "ENDSEC",
    0,
    "SECTION",
    2,
    "BLOCKS",
    0,
    "BLOCK",
    2,
    "DOOR",
    10,
    0,
    20,
    0,
    ...line("0", 0, 0, 900, 0),
    0,
    "ENDBLK",
    0,
    "ENDSEC",
    0,
    "SECTION",
    2,
    "ENTITIES",
    // A 5 m by 4 m room with one half-round end 4 m across.
    0,
    "LWPOLYLINE",
    8,
    "ROOMS",
    90,
    4,
    70,
    1,
    10,
    0,
    20,
    0,
    10,
    5000,
    20,
    0,
    42,
    1,
    10,
    5000,
    20,
    4000,
    10,
    0,
    20,
    4000,
    0,
    "TEXT",
    8,
    "NAMES",
    10,
    2000,
    20,
    2000,
    40,
    250,
    1,
    "厨房 %%c100",
    0,
    "MTEXT",
    8,
    "NAMES",
    10,
    100,
    20,
    100,
    40,
    100,
    1,
    "{\\fArial|b0;Tiled\\Pfloor}",
    0,
    "INSERT",
    8,
    "DOORS",
    2,
    "DOOR",
    10,
    1000,
    20,
    0,
    41,
    2,
    42,
    2,
    50,
    90,
    0,
    "INSERT",
    8,
    "DOORS",
    2,
    "DOOR",
    10,
    3000,
    20,
    0,
    ...line("OFF", 0, 0, 99999, 0),
    0,
    "DIMENSION",
    8,
    "DIMS",
    70,
    0,
    42,
    5000,
    1,
    "",
    0,
    "HATCH",
    8,
    "ROOMS",
    0,
    "ENDSEC",
  );
  assert.equal(detectMediaType("Plan.DXF", bytes), "application/dxf");
  const read = await extractFile(bytes, "application/dxf");
  const text = read.units.map((unit) => unit.text).join("\n");
  // 20 m² and half of a circle 2 m in radius.
  assert.match(text, /1\. ROOMS: 26\.2\d+ m², 20\.2\d* m round.*厨房 Ø100/u);
  assert.match(text, /DOORS \| 2 \| 0 \| 2\.7 \|/u);
  assert.match(text, /DOOR × 2/u);
  assert.match(text, /^5 m$/mu);
  assert.match(text, /Tiled\nfloor/u);
  assert.match(text, /1 hatch/u);
  assert.doesNotMatch(text, /OFF|99/u);
  const page = await extractPdf(dxfToPdf(bytes)!);
  assert.match(page.units[0]!.text, /Scale 1:10 on A1/u);
});

test("old, unmarked, binary and closed CAD files are handled plainly", async () => {
  const old = Buffer.concat([
    dxf(
      0,
      "SECTION",
      2,
      "HEADER",
      9,
      "$ACADVER",
      1,
      "AC1015",
      9,
      "$DWGCODEPAGE",
      3,
      "ANSI_1251",
      0,
      "ENDSEC",
    ).subarray(0, -8),
    dxf(
      0,
      "SECTION",
      2,
      "ENTITIES",
      0,
      "TEXT",
      8,
      "0",
      10,
      0,
      20,
      0,
      40,
      5,
      1,
    ).subarray(0, -8),
    Buffer.from([0xcf, 0xeb, 0xe0, 0xed, 13, 10]),
    dxf(0, "ENDSEC"),
  ]);
  const read = await extractFile(new Uint8Array(old), "application/dxf");
  assert.match(read.units.map((unit) => unit.text).join("\n"), /План/u);
  assert.match(read.warnings.join(" "), /does not say its units/u);
  await assert.rejects(
    extractFile(
      new TextEncoder().encode("AutoCAD Binary DXF\r\n\u001a"),
      "application/dxf",
    ),
    /binary DXF/u,
  );
  assert.throws(() => detectMediaType("a.dwg", new Uint8Array(9)), /DXF/u);
  assert.throws(
    () => detectMediaType("a.dxf", new Uint8Array(9)),
    /look like/u,
  );
});

test("a P6 file is read in the alphabet it was written in", async () => {
  const file = (name: Uint8Array) =>
    new Uint8Array(
      Buffer.concat([
        Buffer.from(
          "ERMHDR\t19.12\r\n%T\tTASK\r\n%F\ttask_id\tguid\ttask_name\r\n%R\t7\tx\t",
        ),
        name,
        Buffer.from("\r\n%E\r\n"),
      ]),
    );
  for (const [bytes, expected] of [
    [Buffer.from("Gründung"), "Gründung"],
    [Buffer.from("Gründung à Nîmes", "latin1"), "Gründung à Nîmes"],
    [
      Uint8Array.from([0xf4, 0xf3, 0xed, 0xe4, 0xe0, 0xec, 0xe5, 0xed, 0xf2]),
      "фундамент",
    ],
    [Uint8Array.from([0xbb, 0xf9, 0xb4, 0xa1]), "基础"],
  ] as const) {
    const read = file(bytes);
    assert.equal(detectMediaType("plan.xer", read), "application/x-xer");
    const result = await extractFile(read, "application/x-xer");
    assert.equal(result.units[0]!.text, `task_id | task_name\n7 | ${expected}`);
  }
});

test("Word extraction surfaces headers, footers, SmartArt diagrams, table/picture numbering, and highlights", async () => {
  const bytes = zipXml({
    "word/document.xml":
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ` +
      `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
      `xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ` +
      `xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">` +
      `<w:body>` +
      `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Overview</w:t></w:r></w:p>` +
      `<w:p><w:r><w:rPr><w:highlight w:val="yellow"/></w:rPr><w:t>Revised clause awaiting sign-off</w:t></w:r></w:p>` +
      `<w:p><mc:AlternateContent><mc:Choice Requires="wps"><w:r><w:t>Choice text</w:t></w:r></mc:Choice><mc:Fallback><w:r><w:t>Fallback duplicate</w:t></w:r></mc:Fallback></mc:AlternateContent></w:p>` +
      `<w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="Site Plan" descr="Updated layout drawing"/><a:graphic><a:graphicData><a:blip/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>` +
      `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Revision</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Date</w:t></w:r></w:p></w:tc></w:tr>` +
      `<w:tr><w:tc><w:p><w:r><w:t>Rev 1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>01/05/2026</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
      `</w:body></w:document>`,
    "word/header1.xml":
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
      `<w:p><w:r><w:t>Document Version 2: January 2026</w:t></w:r><w:r><a:blip/></w:r></w:p></w:hdr>`,
    "word/footer1.xml":
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:p><w:r><w:t>Confidential Controlled Copy</w:t></w:r></w:p></w:ftr>`,
    "word/diagrams/data1.xml":
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
      `<dgm:ptLst><dgm:pt><dgm:t><a:p><a:r><a:t>Director</a:t></a:r></a:p></dgm:t></dgm:pt>` +
      `<dgm:pt><dgm:t><a:p><a:r><a:t>Operations Lead</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>`,
  });
  const result = await extractFile(bytes, DOCX_MIME);
  assert.equal(result.status, "extracted");
  const overview = result.units.find((u) => u.label === "Overview");
  assert.ok(overview);
  assert.match(overview.text, /Choice text/u);
  assert.doesNotMatch(overview.text, /Fallback duplicate/u);

  const hf = result.units.find((u) => u.label === "Headers & footers");
  assert.ok(hf);
  assert.match(
    hf.text,
    /Header \(header1\.xml\): Document Version 2: January 2026 \[1 picture\]/u,
  );
  assert.match(
    hf.text,
    /Footer \(footer1\.xml\): Confidential Controlled Copy/u,
  );

  const diagrams = result.units.find((u) => u.label === "Diagrams & SmartArt");
  assert.ok(diagrams);
  assert.match(diagrams.text, /Diagram 1: Director \| Operations Lead/u);

  const structure = result.units.find((u) => u.label === "Document structure");
  assert.ok(structure);
  assert.match(
    structure.text,
    /Table 1: 2 rows x 2 cols — "Revision \| Date"/u,
  );
  assert.match(structure.text, /Picture 1: Updated layout drawing/u);
  assert.match(structure.text, /\[yellow\] Revised clause awaiting sign-off/u);
});
