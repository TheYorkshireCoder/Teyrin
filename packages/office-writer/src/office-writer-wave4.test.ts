import assert from "node:assert/strict";
import test from "node:test";

import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

import {
  auditDeliverableArtifactV1,
  buildAnalyticalWorkbookPlanV1,
  buildClientDeckPlanV1,
  buildDecisionBriefPlanV1,
  buildDocumentHtml,
  buildOfficeFile,
  contrastRatioHexV1,
  ensureReadableContrastHexV1,
  extractPlanValueFingerprintV1,
  parseDocumentPlan,
  recommendChartTypeV1,
  renderChartSvg,
  repairDocumentLayoutV1,
  verifyWorkbookFormulas,
} from "./index.js";

const VALID_PNG_1X1_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("Wave 4: three starter templates validate, build across DOCX/HTML/PPTX/XLSX, and pass audits", async () => {
  const brandProfile = {
    accentColor: "#1F6F54",
    bodyFont: "Georgia",
    brandName: "FieldRadar Advisory",
    headingFont: "Georgia",
    logoDataUrl: VALID_PNG_1X1_DATA_URL,
    logoPlacement: "cover_top_left" as const,
    marginsMm: { bottom: 20, left: 18, right: 18, top: 20 },
    primaryColor: "#14362B",
    surfaceColor: "#F2F7F4",
  };

  const brief = buildDecisionBriefPlanV1({
    brandProfile,
    chart: {
      categories: ["Alpha", "Beta", "Gamma"],
      currency: "£",
      intent: "category_comparison",
      series: [{ name: "Savings", values: [1200, 4070, 2100] }],
      title: "Estimated Savings",
    },
    coverPage: { organization: "FieldRadar" },
    editorialBrief: {
      audience: "Managing director",
      desiredDecision: "Approve rollout",
      pageLimit: 4,
      question: "Which option pays back fastest?",
      requiredEvidence: ["Workbook rev 2"],
      tone: "executive",
    },
    metrics: [{ label: "Total cost", sourceRef: "Output!C2", value: "£4,070" }],
    nextActions: [
      { action: "Confirm budget", owner: "Finance", targetDate: "2027-01-10" },
    ],
    recommendation: "Proceed with Option B.",
    risks: ["Vendor delivery slip of two weeks."],
    sources: [{ label: "Roadmap Workbook", reference: "Output!A1:C2" }],
    title: "Rollout Decision Brief",
  });

  const html = buildDocumentHtml(brief);
  assert.match(html, /FieldRadar Advisory/u);
  assert.match(html, /data:image\/png;base64,/u);
  assert.match(html, /margin: 20mm 18mm 20mm 18mm;/u);

  const docxFile = await buildOfficeFile(brief);
  const docxAudit = auditDeliverableArtifactV1({
    bytes: docxFile.bytes,
    format: "docx",
    plan: brief,
  });
  assert.equal(docxAudit.passed, true, JSON.stringify(docxAudit.issues));

  const deck = buildClientDeckPlanV1({
    appendixSlides: [
      {
        table: { columns: ["Item", "Hours"], rows: [["Build", "55"]] },
        title: "Detailed Hours",
      },
    ],
    brandProfile,
    decisionSlide: {
      bullets: ["Approve phase 1", "Lock supplier quote"],
      takeaway: "Approve Option B this week",
    },
    evidenceSlides: [
      {
        chart: {
          categories: ["Q1", "Q2", "Q3"],
          currency: "£",
          intent: "time_series",
          series: [{ name: "Run rate", values: [1200, 2600, 4070] }],
          title: "Quarterly Spend",
        },
        takeaway: "Spend rises with Build hours",
      },
    ],
    headlineTakeaway: "80 hours delivered for £4,070",
    metrics: [{ label: "Total cost", value: "£4,070" }],
    title: "Client Review Deck",
  });
  const pptxFile = await buildOfficeFile(deck);
  const pptxAudit = auditDeliverableArtifactV1({
    bytes: pptxFile.bytes,
    format: "pptx",
    plan: deck,
  });
  assert.equal(pptxAudit.passed, true, JSON.stringify(pptxAudit.issues));

  const workbook = buildAnalyticalWorkbookPlanV1({
    assumptions: [
      { key: "Hourly rate", note: "Blended rate", unit: "GBP", value: 55 },
    ],
    brandProfile,
    items: [
      { hours: 25, name: "Discovery" },
      { hours: 55, name: "Build" },
    ],
    title: "Delivery Model",
  });
  assert.deepEqual(
    workbook.sheets.map((s) => s.name),
    ["Assumptions", "Inputs", "Calculations", "Output", "Checks"],
  );
  const xlsxFile = await buildOfficeFile(workbook);
  const entries = unzipSync(xlsxFile.bytes);
  assert.match(strFromU8(entries["xl/styles.xml"]!), /FF14362B/u);
  const formulaCheck = verifyWorkbookFormulas(xlsxFile.bytes);
  assert.equal(formulaCheck.valid, true, JSON.stringify(formulaCheck));
  assert.equal(formulaCheck.mismatches.length, 0, JSON.stringify(formulaCheck));
  const xlsxAudit = auditDeliverableArtifactV1({
    bytes: xlsxFile.bytes,
    format: "xlsx",
    plan: workbook,
  });
  assert.equal(xlsxAudit.passed, true, JSON.stringify(xlsxAudit.issues));
});

test("Wave 4: brand profile rejects unsafe logos/colours and contrast helpers meet WCAG 4.5:1", () => {
  assert.throws(
    () =>
      parseDocumentPlan({
        blocks: [{ text: "Hello", type: "paragraph" }],
        brandProfile: { logoDataUrl: "data:image/svg+xml;base64,PHN2Zz4=" },
        kind: "document",
        title: "Unsafe SVG",
      }),
    /SVG and external URLs are rejected/u,
  );
  assert.throws(
    () =>
      parseDocumentPlan({
        blocks: [{ text: "Hello", type: "paragraph" }],
        brandProfile: { primaryColor: "red" },
        kind: "document",
        title: "Bad colour",
      }),
    /6-digit hex colour/u,
  );
  const lowContrast = "CCCCCC";
  assert.ok(contrastRatioHexV1(lowContrast, "FFFFFF") < 4.5);
  const repaired = ensureReadableContrastHexV1(lowContrast, "FFFFFF", 4.5);
  assert.ok(contrastRatioHexV1(repaired, "FFFFFF") >= 4.5);
});

test("Wave 4: recommendChartTypeV1 selects appropriate charts across all 5 intents", () => {
  const catSmall = recommendChartTypeV1({
    categories: ["A", "B", "C"],
    currency: "£",
    intent: "category_comparison",
    series: [{ name: "Value", values: [10, 30, 20] }],
    title: "Small comparison",
  });
  assert.equal(catSmall.chart.type, "bar");
  assert.deepEqual(catSmall.chart.categories, ["B", "C", "A"]);

  const catMany = recommendChartTypeV1({
    categories: ["One", "Two", "Three", "Four", "Five", "Six"],
    intent: "category_comparison",
    series: [{ name: "Count", values: [1, 2, 3, 4, 5, 6] }],
  });
  assert.equal(catMany.chart.type, "horizontal_bar");
  assert.ok(catMany.warnings.length >= 2);

  assert.equal(
    recommendChartTypeV1({
      categories: ["Jan", "Feb"],
      intent: "time_series",
      series: [{ name: "Revenue", values: [100, 140] }],
      title: "Trend",
      unit: "£",
    }).chart.type,
    "line",
  );
  assert.equal(
    recommendChartTypeV1({
      categories: ["P1", "P2"],
      intent: "relationship",
      series: [{ name: "XY", values: [10, 20], xValues: [1, 2] }],
      title: "Scatter",
      unit: "pts",
    }).chart.type,
    "scatter",
  );
  assert.equal(
    recommendChartTypeV1({
      categories: ["Plan", "Build"],
      hasStartValues: true,
      intent: "process",
      series: [{ name: "Duration", startValues: [0, 2], values: [2, 5] }],
      title: "Schedule",
      unit: "w",
    }).chart.type,
    "gantt",
  );
  assert.equal(
    recommendChartTypeV1({
      categories: ["Plan", "Build"],
      intent: "process",
      series: [{ name: "Milestone", values: [1, 2] }],
      title: "Milestones",
      unit: "w",
    }).chart.type,
    "timeline",
  );
  assert.equal(
    recommendChartTypeV1({
      categories: ["Direct", "Partner"],
      intent: "part_to_whole",
      series: [{ name: "Share", values: [60, 40] }],
      title: "Share",
      unit: "%",
    }).chart.type,
    "donut",
  );
});

test("Wave 4: renderChartSvg handles billion negative currencies, empty data, narrow widths, and grayscale print mode", () => {
  const stressedSvg = renderChartSvg(
    {
      categories: [
        "Very Long Category Alpha",
        "Very Long Category Beta",
        "Very Long Category Gamma",
        "Very Long Category Delta",
      ],
      currency: "£",
      series: [
        { name: "Net", values: [-1_250_000_000, 450_000_000, -12_500, 900] },
        { name: "Target", values: [500_000_000, 400_000_000, 10_000, 1_000] },
      ],
      title: "Stress Test",
      type: "line",
    },
    { grayscale: true, width: 320 },
  );
  assert.match(stressedSvg, /-£1\.3B|-£1\.2B/u);
  assert.match(stressedSvg, /stroke-dasharray="6 3"/u);
  assert.equal(/NaN|Infinity/u.test(stressedSvg), false);

  const emptySvg = renderChartSvg({
    categories: [],
    series: [],
    title: "Empty Series",
    type: "bar",
  });
  assert.match(emptySvg, /No data available/u);
  assert.equal(/NaN|Infinity/u.test(emptySvg), false);
});

test("Wave 4: repairDocumentLayoutV1 fixes layout defects in <=2 passes while preserving exact values", () => {
  const docPlan = parseDocumentPlan({
    blocks: [
      { level: 2, text: "Orphan heading", type: "heading" },
      { type: "section_break" },
      {
        caption: "Summary chart clipped...",
        chart: {
          categories: ["A", "B"],
          series: [{ name: "Cost", values: [100, 200] }],
          title: "Cost Split",
          type: "bar",
        },
        title: "Cost Split",
        type: "figure",
      },
      {
        columns: ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9"],
        rows: [["1", "2", "3", "4", "5", "6", "7", "8", "9"]],
        type: "table",
      },
    ],
    brandProfile: {
      accentColor: "CCCCCC",
      primaryColor: "DDDDDD",
    },
    kind: "document",
    title: "Repair Test",
  });
  const before = extractPlanValueFingerprintV1(docPlan);
  const result = repairDocumentLayoutV1(docPlan, { maxPasses: 2 });

  assert.equal(result.valuesPreserved, true);
  assert.ok(result.passesRun <= 2);
  assert.equal(
    extractPlanValueFingerprintV1(result.plan).sha256,
    before.sha256,
  );
  assert.ok(result.repairedIssueCodes.includes("layout_low_contrast_brand"));
  assert.ok(result.repairedIssueCodes.includes("layout_stranded_heading"));
  assert.ok(
    result.repairedIssueCodes.includes("layout_missing_chart_alt_text"),
  );
  assert.ok(result.repairedIssueCodes.includes("layout_clipped_caption"));
  assert.ok(
    result.unresolvedIssues.some((i) => i.code === "layout_dense_table"),
  );
  assert.deepEqual(result.evidence, {
    actualRender: "not_run",
    approximatePreview: "not_run",
    structural: "checked",
  });

  const sheetPlan = parseDocumentPlan({
    kind: "spreadsheet",
    sheets: [
      {
        columnWidths: [4, 12, 12, 12, 12, 12, 12],
        columns: ["A", "B", "C", "D", "E", "F", "G"],
        name: "Wide",
        rows: [[1, 2, 3, 4, 5, 6, 7]],
      },
    ],
    title: "Wide Workbook",
  });
  const sheetRepaired = repairDocumentLayoutV1(sheetPlan, { maxPasses: 2 });
  assert.equal(sheetRepaired.valuesPreserved, true);
  if (sheetRepaired.plan.kind === "spreadsheet") {
    assert.equal(sheetRepaired.plan.sheets[0]?.orientation, "landscape");
    assert.equal(sheetRepaired.plan.sheets[0]?.columnWidths?.[0], 12);
  }
});

test("Fix B: analytical workbook rejects invalid/unknown/duplicate/ambiguous rate assumptions, allows zero, and binds charts cleanly without orphan externalData", async () => {
  // Unknown misspelled key "Rtae" must throw an actionable error, never silently use index 0 (£8).
  assert.throws(
    () =>
      buildAnalyticalWorkbookPlanV1({
        assumptions: [
          { key: "Contingency", value: 0.1 },
          { key: "Rate", value: 50 },
        ],
        items: [
          { hours: 25, name: "Design" },
          { hours: 55, name: "Build" },
        ],
        rateAssumptionKey: "Rtae",
        title: "Project",
      }),
    /Unknown rate assumption key "Rtae"\. Available keys: Contingency, Rate\./u,
  );

  // Missing explicit key when multiple assumptions exist must throw.
  assert.throws(
    () =>
      buildAnalyticalWorkbookPlanV1({
        assumptions: [
          { key: "Contingency", value: 0.1 },
          { key: "Rate", value: 50 },
        ],
        items: [{ hours: 10, name: "Design" }],
        title: "Ambiguous",
      }),
    /Multiple assumptions provided without rateAssumptionKey/u,
  );

  // Duplicate keys (case-insensitive) must throw.
  assert.throws(
    () =>
      buildAnalyticalWorkbookPlanV1({
        assumptions: [
          { key: "Rate", value: 50 },
          { key: " rate ", value: 60 },
        ],
        items: [{ hours: 10, name: "Design" }],
        rateAssumptionKey: "Rate",
        title: "Duplicate",
      }),
    /Duplicate assumption key/u,
  );

  // Negative, NaN, and non-finite values must throw.
  assert.throws(
    () =>
      buildAnalyticalWorkbookPlanV1({
        assumptions: [{ key: "Rate", value: -10 }],
        items: [{ hours: 10, name: "Design" }],
        title: "Negative rate",
      }),
    /must be zero or positive/u,
  );
  assert.throws(
    () =>
      buildAnalyticalWorkbookPlanV1({
        assumptions: [{ key: "Rate", value: Number.NaN }],
        items: [{ hours: 10, name: "Design" }],
        title: "NaN rate",
      }),
    /Invalid numeric value/u,
  );
  assert.throws(
    () =>
      buildAnalyticalWorkbookPlanV1({
        assumptions: [{ key: "Rate", value: 50 }],
        items: [{ hours: -2, name: "Design" }],
        title: "Negative hours",
      }),
    /Invalid hours value/u,
  );

  // Valid zero rate succeeds explicitly (£0).
  const zeroPlan = buildAnalyticalWorkbookPlanV1({
    assumptions: [{ key: "Rate", value: 0 }],
    items: [
      { hours: 25, name: "Design" },
      { hours: 55, name: "Build" },
    ],
    rateAssumptionKey: "Rate",
    title: "Pro Bono",
  });
  const zeroFile = await buildOfficeFile(zeroPlan);
  assert.equal(verifyWorkbookFormulas(zeroFile.bytes).valid, true);
  assert.match(
    strFromU8(unzipSync(zeroFile.bytes)["xl/worksheets/sheet4.xml"]!),
    /<c r="C2"[^>]*><f>Calculations!C4<\/f><v>0<\/v><\/c>/u,
  );

  // 25 design + 55 build @ £50/h = £4,000 with formula-backed chart refs and no orphan externalData.
  const plan = buildAnalyticalWorkbookPlanV1({
    assumptions: [
      { key: "Contingency", value: 0.1 },
      { key: "Rate", value: 50 },
    ],
    items: [
      { hours: 25, name: "Design" },
      { hours: 55, name: "Build" },
    ],
    rateAssumptionKey: "Rate",
    title: "Project",
  });
  const { bytes } = await buildOfficeFile(plan);
  const zip = unzipSync(bytes);
  const chartXml = strFromU8(zip["xl/charts/chart1.xml"]!);
  assert.equal(chartXml.includes("<c:externalData"), false);
  assert.equal("xl/charts/_rels/chart1.xml.rels" in zip, false);
  assert.match(chartXml, /&apos;Calculations&apos;!\$C\$2:\$C\$3/u);
  assert.equal("xl/worksheets/sheet6.xml" in zip, false);
  assert.match(
    strFromU8(zip["xl/worksheets/sheet4.xml"]!),
    /<c r="C2"[^>]*><f>Calculations!C4<\/f><v>4000<\/v><\/c>/u,
  );
  assert.equal(
    auditDeliverableArtifactV1({ bytes, format: "xlsx", plan }).passed,
    true,
  );

  // Planted orphan <c:externalData> must fail quality audit.
  const withOrphan = zipSync({
    ...zip,
    "xl/charts/chart1.xml": strToU8(
      chartXml.replace(
        "</c:chartSpace>",
        '<c:externalData r:id="rId1"><c:autoUpdate val="0"/></c:externalData></c:chartSpace>',
      ),
    ),
  });
  const orphanAudit = auditDeliverableArtifactV1({
    bytes: withOrphan,
    format: "xlsx",
    plan,
  });
  assert.equal(orphanAudit.passed, false);
  assert.ok(
    orphanAudit.issues.some((i) => i.code === "xlsx_orphan_external_data_rel"),
  );

  // Planted missing worksheet reference in chart formula must fail quality audit.
  const withBadRef = zipSync({
    ...zip,
    "xl/charts/chart1.xml": strToU8(
      chartXml.replaceAll(
        "&apos;Calculations&apos;!",
        "&apos;MissingSheet&apos;!",
      ),
    ),
  });
  const badRefAudit = auditDeliverableArtifactV1({
    bytes: withBadRef,
    format: "xlsx",
    plan,
  });
  assert.equal(badRefAudit.passed, false);
  assert.ok(
    badRefAudit.issues.some((i) => i.code === "xlsx_chart_missing_sheet_ref"),
  );

  // Word charts retain valid embedded workbook externalData relationship.
  const brief = buildDecisionBriefPlanV1({
    chart: {
      categories: ["Design", "Build"],
      currency: "£",
      intent: "category_comparison",
      series: [{ name: "Cost", values: [1250, 2750] }],
      title: "Project Cost",
    },
    nextActions: [
      { action: "Review", owner: "Lead", targetDate: "2027-01-10" },
    ],
    recommendation: "Approve.",
    risks: ["Scope creep"],
    title: "Word Chart Link Check",
  });
  const docxFile = await buildOfficeFile(brief);
  const docxZip = unzipSync(docxFile.bytes);
  assert.match(
    strFromU8(docxZip["word/charts/chart1.xml"]!),
    /<c:externalData r:id="rId1">/u,
  );
  assert.match(
    strFromU8(docxZip["word/charts/_rels/chart1.xml.rels"]!),
    /\.\.\/embeddings\/chart1\.xlsx/u,
  );
  assert.equal(
    auditDeliverableArtifactV1({
      bytes: docxFile.bytes,
      format: "docx",
      plan: brief,
    }).passed,
    true,
  );
});

test("Office polish: positive bar charts pin valAx min=0, numeric headers right-align, and side-by-side chart leaves spacer column", async () => {
  const plan = buildAnalyticalWorkbookPlanV1({
    assumptions: [
      { key: "Contingency", unit: "ratio", value: 0.1 },
      { key: "Rate", unit: "GBP/hour", value: 55 },
    ],
    currencyFormat: "currency_gbp",
    items: [
      { hours: 25, name: "Design" },
      { hours: 55, name: "Build" },
    ],
    rateAssumptionKey: "Rate",
    title: "Polish Check",
  });
  const xlsx = await buildOfficeFile(plan);
  const zip = unzipSync(xlsx.bytes);
  const chartXml = strFromU8(zip["xl/charts/chart1.xml"]!);
  assert.match(chartXml, /<c:min val="0"\/>/u);

  // Assumptions sheet (sheet1): A1 text (s="1"), B1 Value numeric (s="16"), C1 Unit text (s="1"), D1 Note text (s="1").
  const sheet1 = strFromU8(zip["xl/worksheets/sheet1.xml"]!);
  assert.match(sheet1, /<c r="A1" t="inlineStr" s="1">/u);
  assert.match(sheet1, /<c r="B1" t="inlineStr" s="16">/u);
  assert.match(sheet1, /<c r="C1" t="inlineStr" s="1">/u);
  assert.match(sheet1, /<c r="D1" t="inlineStr" s="1">/u);

  // Output sheet (sheet4): A1 Metric (s="1"), B1 Hours (s="16"), C1 Cost (s="16"), spacer col 4 width 3.
  const sheet4 = strFromU8(zip["xl/worksheets/sheet4.xml"]!);
  assert.match(sheet4, /<c r="A1" t="inlineStr" s="1">/u);
  assert.match(sheet4, /<c r="B1" t="inlineStr" s="16">/u);
  assert.match(sheet4, /<c r="C1" t="inlineStr" s="16">/u);
  assert.match(sheet4, /<col min="4" max="4" width="3" customWidth="1"\/>/u);

  // Drawing anchor starts after the spacer column (fromCol=4 for 3-column table).
  const drawing1 = strFromU8(zip["xl/drawings/drawing1.xml"]!);
  assert.match(drawing1, /<xdr:from><xdr:col>4<\/xdr:col>/u);

  // Word positive bar chart pins min=0.
  const brief = buildDecisionBriefPlanV1({
    chart: {
      categories: ["Baseline", "Updated"],
      currency: "GBP",
      intent: "category_comparison",
      series: [{ name: "Cost", values: [3760, 4400] }],
      title: "Cost Comparison",
    },
    nextActions: [
      { action: "Approve", owner: "Owner", targetDate: "2026-12-28" },
    ],
    recommendation: "Approve.",
    risks: ["Rate risk"],
    title: "Axis Check",
  });
  const docx = await buildOfficeFile(brief);
  const docxZip = unzipSync(docx.bytes);
  assert.match(
    strFromU8(docxZip["word/charts/chart1.xml"]!),
    /<c:min val="0"\/>/u,
  );

  // Negative bar chart and line chart must NOT pin min=0.
  const { chartXml: buildChartXml } = await import("./xlsx.js");
  assert.equal(
    buildChartXml({
      categories: ["Q1", "Q2"],
      series: [{ name: "Variance", values: [-200, 300] }],
      title: "Neg",
      type: "bar",
    }).includes('<c:min val="0"/>'),
    false,
  );
  assert.equal(
    buildChartXml({
      categories: ["Q1", "Q2"],
      series: [{ name: "Trend", values: [100, 120] }],
      title: "Line",
      type: "line",
    }).includes('<c:min val="0"/>'),
    false,
  );
});
