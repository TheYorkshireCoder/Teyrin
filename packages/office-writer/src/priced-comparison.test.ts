import assert from "node:assert/strict";
import test from "node:test";
import {
  DOMParser,
  XMLSerializer,
  type Element as XmlElement,
} from "@xmldom/xmldom";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

import { extractFile } from "@teyrin/file-extraction";
import {
  buildDraftClarificationQuestions,
  buildOfficeFile,
  buildPricedWorkbook,
  buildQuoteComparisonBriefPlan,
  buildQuoteComparisonWorkbook,
  evaluateQuoteComparison,
  formatMinorMoney,
  mergePricedRevision,
  parseDocumentPlan,
  parsePricedPlan,
  parseWorkbookDataV1,
  pricePlan,
  readPricedRequest,
  readPricedWorkbookState,
  verifyWorkbookFormulas,
} from "./index.js";

function editWorkbookCell(
  bytes: Uint8Array,
  cellRef: string,
  newValue: string | number | null,
  sheetFile = "xl/worksheets/sheet1.xml",
): Uint8Array {
  const files = unzipSync(bytes);
  const doc = new DOMParser().parseFromString(
    strFromU8(files[sheetFile]!),
    "application/xml",
  );
  const cells = doc.getElementsByTagName("c");
  let target: XmlElement | undefined;
  for (let i = 0; i < cells.length; i += 1) {
    if (cells[i]!.getAttribute("r") === cellRef) {
      target = cells[i]!;
      break;
    }
  }
  assert.ok(target, `cell ${cellRef} must exist in ${sheetFile}`);
  while (target.firstChild) target.removeChild(target.firstChild);
  if (newValue === null) {
    target.removeAttribute("t");
  } else if (typeof newValue === "number") {
    target.removeAttribute("t");
    const v = doc.createElement("v");
    v.appendChild(doc.createTextNode(String(newValue)));
    target.appendChild(v);
  } else {
    target.setAttribute("t", "inlineStr");
    const isEl = doc.createElement("is");
    const tEl = doc.createElement("t");
    tEl.setAttribute("xml:space", "preserve");
    tEl.appendChild(doc.createTextNode(newValue));
    isEl.appendChild(tEl);
    target.appendChild(isEl);
  }
  files[sheetFile] = strToU8(new XMLSerializer().serializeToString(doc));
  return zipSync(files, { level: 6, mtime: new Date("2026-01-01T00:00:00Z") });
}

test("quote comparison uses exact BigInt minor-unit arithmetic and builds verified 4-tab workbook + brief", async () => {
  const result = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Kitchen Extension",
    suppliers: [
      {
        id: "harlow",
        items: [
          {
            amountMinor: 1_840_000n,
            id: "build",
            label: "Main build",
            sourceRef: "Harlow.pdf#page=2",
            status: "confirmed",
          },
          {
            amountMinor: 35_000n,
            assumptionNote: "Estimated skip hire based on 2 skips.",
            id: "skip",
            label: "Skip hire",
            status: "inferred_allowance",
          },
        ],
        name: "Harlow & Sons",
        vatBasis: "ex_vat",
      },
      {
        id: "northgate",
        items: [
          {
            amountMinor: 1_690_000n,
            id: "build",
            label: "Main build",
            sourceRef: "Northgate.pdf#page=1",
            status: "confirmed",
          },
          {
            amountMinor: 150_000n,
            assumptionNote: "Allowance for electrics & plastering.",
            id: "skip",
            label: "Electrics & plastering",
            status: "inferred_allowance",
          },
        ],
        name: "Northgate Builders",
        vatBasis: "ex_vat",
      },
      {
        id: "penny_test",
        items: [
          {
            amountMinor: 1_840_001n,
            id: "build",
            label: "Main build",
            sourceRef: "ExactPence.pdf#page=1",
            status: "confirmed",
          },
          {
            amountMinor: 0n,
            id: "skip",
            label: "Skip hire (confirmed included)",
            sourceRef: "ExactPence.pdf#page=2",
            status: "confirmed",
          },
        ],
        name: "Exact Pence Co",
        vatBasis: "ex_vat",
      },
    ],
  });

  assert.equal(result.rankingBlocked, false);
  assert.equal(result.isTie, false);
  assert.deepEqual(result.leaderIds, ["northgate"]);
  assert.equal(result.winningGapMinor, 1n);
  assert.equal(formatMinorMoney(1_840_001n, "GBP"), "£18,400.01");

  const xlsxBytes = buildQuoteComparisonWorkbook(result);
  const formulaCheck = verifyWorkbookFormulas(xlsxBytes);
  assert.deepEqual(formulaCheck.mismatches, []);
  assert.ok(formulaCheck.formulaCount >= 5);
  const parsed = parseWorkbookDataV1(xlsxBytes);
  assert.deepEqual(
    parsed.sheets.map((s) => s.name),
    ["Comparison", "Assumptions", "Source Index", "Exceptions & Questions"],
  );

  const brief = await buildOfficeFile(
    parseDocumentPlan(buildQuoteComparisonBriefPlan(result)),
  );
  const extracted = await extractFile(
    brief.bytes,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  assert.equal(extracted.status, "extracted");
});

test("unresolved scope, conflicting VAT basis, and unit mismatches pause ranking and draft clarification questions", () => {
  const result = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Roof Repair",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 1_000_000n,
            id: "tiles",
            label: "Roof tiling",
            status: "confirmed",
            unit: "m2",
          },
          {
            amountMinor: null,
            id: "scaffold",
            label: "Scaffolding",
            status: "unresolved_scope",
          },
        ],
        name: "Apex Roofing",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 1_200_000n,
            id: "tiles",
            label: "Roof tiling",
            status: "confirmed",
            unit: "lump sum",
          },
        ],
        name: "Beacon Roofers",
        vatBasis: "inc_vat",
      },
    ],
  });

  assert.equal(result.rankingBlocked, true);
  assert.deepEqual(result.leaderIds, []);
  assert.equal(
    result.suppliers.find((s) => s.supplierId === "a")?.adjustedTotalMinor,
    null,
  );
  assert.ok(result.blockingReasons.some((r) => /VAT/iu.test(r)));
  assert.ok(result.blockingReasons.some((r) => /unit/iu.test(r)));
  assert.ok(result.blockingReasons.some((r) => /unresolved/iu.test(r)));

  const questions = buildDraftClarificationQuestions(result);
  assert.match(questions, /Draft only/u);
  assert.match(questions, /Scaffolding/u);
  assert.match(questions, /VAT/u);

  const xlsx = parseWorkbookDataV1(buildQuoteComparisonWorkbook(result));
  const rowA = xlsx.sheets[0]!.rows[1]!;
  assert.equal(rowA[4]?.computed, "Unresolved");
});

test("readPricedWorkbookState and mergePricedRevision preserve unrelated manual edits and flag same-cell conflicts", () => {
  const baseReq = {
    currency: "GBP",
    kind: "quote",
    lines: [
      { description: "Widget A", price: 10, quantity: 2 },
      { description: "Widget B", price: 20, quantity: 1 },
    ],
  };
  const baseline = buildPricedWorkbook(
    pricePlan(parsePricedPlan(baseReq)),
    baseReq,
  );
  // Find exact cell refs for "Widget A" and "Widget B" descriptions in sheet1.
  const baseParsed = parseWorkbookDataV1(baseline);
  let refA = "";
  let refB = "";
  for (const row of baseParsed.sheets[0]!.rows) {
    for (const cell of row) {
      if (cell.raw === "Widget A") refA = cell.ref;
      if (cell.raw === "Widget B") refB = cell.ref;
    }
  }
  assert.ok(refA && refB);

  const manualBytes = editWorkbookCell(baseline, refB, "Widget B (owner note)");
  // Strict readPricedRequest contract remains unchanged.
  assert.equal(readPricedRequest(manualBytes), undefined);

  const state = readPricedWorkbookState(manualBytes);
  assert.ok(state);
  assert.equal(state.unmodified, false);
  assert.ok(state.manualCellChanges.some((c) => c.cellRef === refB));

  // Case 1: revision edits Widget A -> Widget B manual edit preserved cleanly!
  const nextCleanReq = {
    ...baseReq,
    lines: [
      { description: "Widget A (revised)", price: 12, quantity: 2 },
      { description: "Widget B", price: 20, quantity: 1 },
    ],
  };
  const nextClean = buildPricedWorkbook(
    pricePlan(parsePricedPlan(nextCleanReq)),
    nextCleanReq,
  );
  const cleanMerge = mergePricedRevision(baseline, manualBytes, nextClean);
  assert.deepEqual(cleanMerge.conflicts, []);
  assert.ok(cleanMerge.preservedManualEdits.some((e) => e.cellRef === refB));
  const mergedParsed = parseWorkbookDataV1(cleanMerge.mergedBytes);
  const mergedValues = mergedParsed.sheets[0]!.rows.flat().map((c) => c.raw);
  assert.ok(mergedValues.includes("Widget A (revised)"));
  assert.ok(mergedValues.includes("Widget B (owner note)"));

  // Case 2: revision also edits Widget B differently -> conflict reported explicitly!
  const nextConflictReq = {
    ...baseReq,
    lines: [
      { description: "Widget A", price: 10, quantity: 2 },
      { description: "Widget B (incoming)", price: 20, quantity: 1 },
    ],
  };
  const nextConflict = buildPricedWorkbook(
    pricePlan(parsePricedPlan(nextConflictReq)),
    nextConflictReq,
  );
  const conflictMerge = mergePricedRevision(
    baseline,
    manualBytes,
    nextConflict,
  );
  assert.equal(conflictMerge.conflicts.length, 1);
  assert.equal(conflictMerge.conflicts[0]!.cellRef, refB);
  assert.equal(
    conflictMerge.conflicts[0]!.manualValue,
    "Widget B (owner note)",
  );
  assert.equal(
    conflictMerge.conflicts[0]!.incomingValue,
    "Widget B (incoming)",
  );
});

test("W01: empty supplier quotation never wins at £0, omitted expected scope pauses ranking, and confirmed £0 line alongside priced scope stays valid", () => {
  // 1. Empty supplier (e.g. blank scan) alongside two valid suppliers -> must block ranking!
  const withEmpty = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Loft Conversion",
    suppliers: [
      {
        id: "harlow",
        items: [
          {
            amountMinor: 1_840_000n,
            id: "build",
            label: "Main build",
            sourceRef: "Harlow.pdf#page=1",
            status: "confirmed",
          },
        ],
        name: "Harlow & Sons",
        vatBasis: "ex_vat",
      },
      {
        id: "northgate",
        items: [
          {
            amountMinor: 1_950_000n,
            id: "build",
            label: "Main build",
            sourceRef: "Northgate.pdf#page=1",
            status: "confirmed",
          },
        ],
        name: "Northgate Builders",
        vatBasis: "ex_vat",
      },
      {
        id: "blank_scan",
        items: [],
        name: "Blank Scan Ltd",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(withEmpty.rankingBlocked, true);
  assert.deepEqual(withEmpty.leaderIds, []);
  const blankSummary = withEmpty.suppliers.find(
    (s) => s.supplierId === "blank_scan",
  );
  assert.equal(blankSummary?.isEmptyQuote, true);
  assert.equal(blankSummary?.adjustedTotalMinor, null);
  assert.ok(withEmpty.exceptions.some((e) => e.kind === "empty_quote"));

  // 2. Only one evidenced bid -> insufficient_bids pauses ranking
  const singleBid = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Single Bid",
    suppliers: [
      {
        id: "harlow",
        items: [
          {
            amountMinor: 1_840_000n,
            id: "build",
            label: "Main build",
            status: "confirmed",
          },
        ],
        name: "Harlow & Sons",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(singleBid.rankingBlocked, true);
  assert.ok(singleBid.exceptions.some((e) => e.kind === "insufficient_bids"));

  // 3. Supplier omitting an expected scope item present in other quotes pauses ranking
  const omittedScope = evaluateQuoteComparison({
    currency: "GBP",
    expectedScopeItems: [
      { id: "build", label: "Main build" },
      { id: "skip", label: "Skip hire" },
    ],
    projectTitle: "Omitted Scope",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 1_840_000n,
            id: "build",
            label: "Main build",
            status: "confirmed",
          },
          {
            amountMinor: 35_000n,
            id: "skip",
            label: "Skip hire",
            status: "confirmed",
          },
        ],
        name: "Harlow & Sons",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 1_700_000n,
            id: "build",
            label: "Main build",
            status: "confirmed",
          },
        ],
        name: "Northgate Builders",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(omittedScope.rankingBlocked, true);
  assert.ok(omittedScope.exceptions.some((e) => e.kind === "missing_scope"));

  // 4. Genuine confirmed £0 line item (included at no extra charge) alongside priced scope works!
  const confirmedZero = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Confirmed Zero",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 1_840_000n,
            id: "build",
            label: "Main build",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: 0n,
            id: "skip",
            label: "Skip hire (included free)",
            sourceRef: "A.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Harlow & Sons",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 1_820_000n,
            id: "build",
            label: "Main build",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: 35_000n,
            id: "skip",
            label: "Skip hire",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Northgate Builders",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(confirmedZero.rankingBlocked, false);
  assert.deepEqual(confirmedZero.leaderIds, ["a"]);
  assert.equal(confirmedZero.winningGapMinor, 15_000n);

  // 5. All-estimates-only (zero confirmed source-referenced items) MUST pause ranking and never win!
  const estimatesOnly = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Estimates Only",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 1_000_000n,
            assumptionNote: "Rough ballpark guess",
            id: "build",
            label: "Main build",
            status: "inferred_allowance",
          },
        ],
        name: "Guesswork Ltd",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 1_200_000n,
            assumptionNote: "Another rough guess",
            id: "build",
            label: "Main build",
            status: "inferred_allowance",
          },
        ],
        name: "Ballpark Co",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(estimatesOnly.rankingBlocked, true);
  assert.deepEqual(estimatesOnly.leaderIds, []);
  assert.ok(
    estimatesOnly.exceptions.some((e) => e.kind === "unconfirmed_quote"),
  );
  assert.ok(
    estimatesOnly.exceptions.some((e) => e.kind === "insufficient_bids"),
  );

  // 6. Confirmed price missing sourceRef MUST pause ranking!
  const missingSource = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Missing Source Ref",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 1_840_000n,
            id: "build",
            label: "Main build",
            status: "confirmed",
          },
        ],
        name: "Unsourced Builders",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 1_900_000n,
            id: "build",
            label: "Main build",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Sourced Builders",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(missingSource.rankingBlocked, true);
  assert.ok(
    missingSource.exceptions.some((e) => e.kind === "missing_source_ref"),
  );
});

test("W03: exported 4-tab comparison workbook recalculates leader, tie, flip, and paused state live when Assumptions cells change", () => {
  const result = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Extension Quotes",
    suppliers: [
      {
        id: "harlow",
        items: [
          {
            amountMinor: 1_840_000n,
            id: "build",
            label: "Main build",
            sourceRef: "Harlow.pdf#page=1",
            status: "confirmed",
          },
          {
            amountMinor: 35_000n,
            assumptionNote: "Skip hire estimate",
            id: "allowance",
            label: "Skip hire",
            status: "inferred_allowance",
          },
        ],
        name: "Harlow & Sons",
        vatBasis: "ex_vat",
      },
      {
        id: "northgate",
        items: [
          {
            amountMinor: 1_690_000n,
            id: "build",
            label: "Main build",
            sourceRef: "Northgate.pdf#page=1",
            status: "confirmed",
          },
          {
            amountMinor: 440_000n,
            assumptionNote: "Electrics & plastering estimate",
            id: "allowance",
            label: "Electrics & plastering",
            status: "inferred_allowance",
          },
        ],
        name: "Northgate Builders",
        vatBasis: "ex_vat",
      },
      {
        id: "carter",
        items: [
          {
            amountMinor: 2_210_000n,
            id: "build",
            label: "Main build",
            sourceRef: "Carter.pdf#page=1",
            status: "confirmed",
          },
          {
            amountMinor: 0n,
            id: "allowance",
            label: "Complete scope",
            sourceRef: "Carter.pdf#page=1",
            status: "confirmed",
          },
        ],
        name: "Carter Construction",
        vatBasis: "ex_vat",
      },
    ],
  });

  const baseBytes = buildQuoteComparisonWorkbook(result);
  assert.deepEqual(verifyWorkbookFormulas(baseBytes).mismatches, []);

  // Baseline: Harlow £18,750 vs Northgate £21,300 -> Harlow leads by £2,550.00
  const initialParsed = parseWorkbookDataV1(baseBytes);
  const verdictCell = (parsed: ReturnType<typeof parseWorkbookDataV1>) =>
    parsed.sheets[0]!.rows[4]![7]!.computed;
  const northgateTotalCell = (parsed: ReturnType<typeof parseWorkbookDataV1>) =>
    parsed.sheets[0]!.rows[2]![4]!.computed;
  const northgateUnresolvedCell = (
    parsed: ReturnType<typeof parseWorkbookDataV1>,
  ) => parsed.sheets[0]!.rows[2]![5]!.computed;
  assert.equal(
    verdictCell(initialParsed),
    "Lowest adjusted: Harlow & Sons (leads by 2550.00)",
  );

  // Edit Assumptions!D3 (Northgate allowance) from 4400 -> 1850 => exact Tie at £18,750
  const tieBytes = editWorkbookCell(
    baseBytes,
    "D3",
    1850,
    "xl/worksheets/sheet2.xml",
  );
  const tieParsed = parseWorkbookDataV1(tieBytes);
  assert.equal(northgateTotalCell(tieParsed), 18750);
  assert.equal(verdictCell(tieParsed), "Tie on adjusted total");

  // Edit Assumptions!D3 from 1850 -> 1500 => Northgate leads by £350.00
  const flipBytes = editWorkbookCell(
    baseBytes,
    "D3",
    1500,
    "xl/worksheets/sheet2.xml",
  );
  const flipParsed = parseWorkbookDataV1(flipBytes);
  assert.equal(northgateTotalCell(flipParsed), 18400);
  assert.equal(
    verdictCell(flipParsed),
    "Lowest adjusted: Northgate Builders (leads by 350.00)",
  );

  // Edit Assumptions!D3 -> 1849.99 => penny margin (0.01) preserved exactly
  const pennyBytes = editWorkbookCell(
    baseBytes,
    "D3",
    1849.99,
    "xl/worksheets/sheet2.xml",
  );
  const pennyParsed = parseWorkbookDataV1(pennyBytes);
  assert.equal(
    verdictCell(pennyParsed),
    "Lowest adjusted: Northgate Builders (leads by 0.01)",
  );

  // Clear Assumptions!D3 => Northgate becomes Unresolved and ranking pauses!
  const blankBytes = editWorkbookCell(
    baseBytes,
    "D3",
    null,
    "xl/worksheets/sheet2.xml",
  );
  const blankParsed = parseWorkbookDataV1(blankBytes);
  assert.equal(northgateTotalCell(blankParsed), "Unresolved");
  assert.equal(northgateUnresolvedCell(blankParsed), 1);
  assert.equal(
    verdictCell(blankParsed),
    "Ranking paused — unresolved price or allowance",
  );

  // Clear Source Index!D3 (Northgate quoted £16,900) => MUST NOT drop to £0; pauses ranking!
  const blankSourceBytes = editWorkbookCell(
    baseBytes,
    "D3",
    null,
    "xl/worksheets/sheet3.xml",
  );
  const blankSourceParsed = parseWorkbookDataV1(blankSourceBytes);
  assert.equal(northgateTotalCell(blankSourceParsed), "Unresolved");
  assert.equal(northgateUnresolvedCell(blankSourceParsed), 1);
  assert.equal(
    verdictCell(blankSourceParsed),
    "Ranking paused — unresolved price or allowance",
  );
});

test("W03: duplicate supplier display names join by immutable Supplier ID without double-counting, and duplicate IDs are rejected", () => {
  // Duplicate supplier ID must be rejected immediately.
  assert.throws(
    () =>
      evaluateQuoteComparison({
        currency: "GBP",
        projectTitle: "Duplicate ID",
        suppliers: [
          {
            id: "northgate",
            items: [
              {
                amountMinor: 1_000_000n,
                id: "build",
                label: "Main build",
                sourceRef: "A.pdf#p1",
                status: "confirmed",
              },
            ],
            name: "Northgate Builders",
            vatBasis: "ex_vat",
          },
          {
            id: "NORTHGATE",
            items: [
              {
                amountMinor: 1_100_000n,
                id: "build",
                label: "Main build",
                sourceRef: "B.pdf#p1",
                status: "confirmed",
              },
            ],
            name: "Northgate Other",
            vatBasis: "ex_vat",
          },
        ],
      }),
    /Duplicate supplier ID/u,
  );

  // Two distinct suppliers sharing the same display name must NOT double-count!
  const dupNames = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Shared Display Name",
    suppliers: [
      {
        id: "harlow",
        items: [
          {
            amountMinor: 1_840_000n,
            id: "build",
            label: "Main build",
            sourceRef: "Harlow.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: 35_000n,
            assumptionNote: "Skip hire",
            id: "allowance",
            label: "Skip hire",
            status: "inferred_allowance",
          },
        ],
        name: "Harlow & Sons",
        vatBasis: "ex_vat",
      },
      {
        id: "northgate",
        items: [
          {
            amountMinor: 1_690_000n,
            id: "build",
            label: "Main build",
            sourceRef: "NorthgateA.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: 150_000n,
            assumptionNote: "Electrics",
            id: "allowance",
            label: "Electrics",
            status: "inferred_allowance",
          },
        ],
        name: "Northgate Builders",
        vatBasis: "ex_vat",
      },
      {
        id: "carter",
        items: [
          {
            amountMinor: 2_210_000n,
            id: "build",
            label: "Main build",
            sourceRef: "NorthgateB.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: 0n,
            id: "allowance",
            label: "Complete scope",
            sourceRef: "NorthgateB.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Northgate Builders",
        vatBasis: "ex_vat",
      },
    ],
  });

  assert.equal(dupNames.rankingBlocked, false);
  assert.deepEqual(dupNames.leaderIds, ["northgate"]);
  assert.equal(dupNames.winningGapMinor, 35_000n);
  const workbookBytes = buildQuoteComparisonWorkbook(dupNames);
  assert.deepEqual(verifyWorkbookFormulas(workbookBytes).mismatches, []);
  const parsed = parseWorkbookDataV1(workbookBytes);
  // Confirmed Quoted column (index 2): Harlow 18400, Northgate 16900, Carter 22100 -> Total 57400 (NO double-counting!)
  assert.equal(parsed.sheets[0]!.rows[1]![2]!.computed, 18400);
  assert.equal(parsed.sheets[0]!.rows[2]![2]!.computed, 16900);
  assert.equal(parsed.sheets[0]!.rows[3]![2]!.computed, 22100);
  assert.equal(parsed.sheets[0]!.rows[4]![2]!.computed, 57400);
  // Disambiguated display name wins cleanly by 350.00!
  assert.equal(
    parsed.sheets[0]!.rows[4]![7]!.computed,
    "Lowest adjusted: Northgate Builders [northgate] (leads by 350.00)",
  );
});

test("Finding 2: single-supplier scope omission pauses 2-quote and 3-quote comparisons, negative discounts stay resolved in workbook, and currency conflicts pause ranking", () => {
  // 1. Two quotes: A prices roof + scaffolding, B prices only roof -> MUST pause ranking!
  const twoQuoteOmission = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Two Quote Roof",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 1_000_000n,
            id: "roof",
            label: "Roofing",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: 250_000n,
            id: "scaffold",
            label: "Scaffolding",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 1_000_000n,
            id: "roof",
            label: "Roofing",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Supplier B",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(twoQuoteOmission.rankingBlocked, true);
  assert.deepEqual(twoQuoteOmission.leaderIds, []);
  assert.ok(
    twoQuoteOmission.exceptions.some(
      (e) => e.kind === "missing_scope" && e.supplierName === "Supplier B",
    ),
  );

  // 2. Three quotes: only A prices scaffolding -> MUST pause ranking!
  const threeQuoteSingle = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Three Quote Single Extra",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 1_000_000n,
            id: "roof",
            label: "Roofing",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: 250_000n,
            id: "scaffold",
            label: "Scaffolding",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 1_000_000n,
            id: "roof",
            label: "Roofing",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Supplier B",
        vatBasis: "ex_vat",
      },
      {
        id: "c",
        items: [
          {
            amountMinor: 1_100_000n,
            id: "roof",
            label: "Roofing",
            sourceRef: "C.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Supplier C",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(threeQuoteSingle.rankingBlocked, true);
  assert.deepEqual(threeQuoteSingle.leaderIds, []);

  // 3. Negative discount line -> chat AND Excel workbook agree on winner (never Unresolved)!
  const withDiscount = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Discount Comparison",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 1_000_000n,
            id: "build",
            label: "Main build",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: -150_000n,
            id: "discount",
            label: "Early-booking discount",
            sourceRef: "A.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 900_000n,
            id: "build",
            label: "Main build",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: 0n,
            id: "discount",
            label: "No discount",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Supplier B",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(withDiscount.rankingBlocked, false);
  assert.deepEqual(withDiscount.leaderIds, ["a"]);
  assert.equal(withDiscount.winningGapMinor, 50_000n);
  const discBytes = buildQuoteComparisonWorkbook(withDiscount);
  assert.deepEqual(verifyWorkbookFormulas(discBytes).mismatches, []);
  const discParsed = parseWorkbookDataV1(discBytes);
  assert.equal(discParsed.sheets[0]!.rows[1]![4]!.computed, 8500);
  assert.equal(discParsed.sheets[0]!.rows[1]![5]!.computed, 0);
  assert.equal(
    discParsed.sheets[0]!.rows[3]![7]!.computed,
    "Lowest adjusted: Supplier A (leads by 500.00)",
  );

  // 4. Conflicting currencies & missing currency -> pause ranking with currency_conflict!
  const mixedCurrency = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Mixed Currency",
    suppliers: [
      {
        currency: "GBP",
        id: "a",
        items: [
          {
            amountMinor: 1_000_000n,
            id: "build",
            label: "Main build",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "UK Builder",
        vatBasis: "ex_vat",
      },
      {
        currency: "EUR",
        id: "b",
        items: [
          {
            amountMinor: 1_000_000n,
            id: "build",
            label: "Main build",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "EU Builder",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(mixedCurrency.rankingBlocked, true);
  assert.ok(
    mixedCurrency.exceptions.some((e) => e.kind === "currency_conflict"),
  );

  const missingCurrency = evaluateQuoteComparison({
    currency: "",
    projectTitle: "No Currency",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 1_000_000n,
            id: "build",
            label: "Main build",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 1_100_000n,
            id: "build",
            label: "Main build",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Supplier B",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(missingCurrency.rankingBlocked, true);
  assert.ok(
    missingCurrency.exceptions.some((e) => e.kind === "currency_conflict"),
  );
});

test("Item F: a one-sided negative discount offered by only one supplier is treated as optional and never pauses ranking", () => {
  const oneSidedDiscount = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "One-Sided Discount",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 1_500_000n,
            id: "build",
            label: "Main build",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: -150_000n,
            id: "early_discount",
            label: "Early-booking loyalty discount",
            sourceRef: "A.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 1_450_000n,
            id: "build",
            label: "Main build",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Supplier B",
        vatBasis: "ex_vat",
      },
    ],
  });

  assert.equal(oneSidedDiscount.rankingBlocked, false);
  assert.equal(oneSidedDiscount.exceptions.length, 0);
  assert.deepEqual(oneSidedDiscount.leaderIds, ["a"]);
  assert.equal(oneSidedDiscount.winningGapMinor, 100_000n);
  const workbookBytes = buildQuoteComparisonWorkbook(oneSidedDiscount);
  assert.deepEqual(verifyWorkbookFormulas(workbookBytes).mismatches, []);
  const parsed = parseWorkbookDataV1(workbookBytes);
  assert.equal(parsed.sheets[0]!.rows[1]![2]!.computed, 13500);
  assert.equal(parsed.sheets[0]!.rows[2]![2]!.computed, 14500);
  assert.equal(
    parsed.sheets[0]!.rows[3]![7]!.computed,
    "Lowest adjusted: Supplier A (leads by 1000.00)",
  );
});

test("0.10.13 Issue 4: a negative scope omission ('Omit painting, by others: -£6,000') pauses comparison instead of ranking as a discount", () => {
  const scopeOmission = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Scope Omission Deduction",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 2_000_000n,
            id: "build",
            label: "Main build",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: -600_000n,
            id: "omit_painting",
            label: "Omit painting, by others",
            sourceRef: "A.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 1_900_000n,
            id: "build",
            label: "Main build",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Supplier B",
        vatBasis: "ex_vat",
      },
    ],
  });

  assert.equal(scopeOmission.rankingBlocked, true);
  assert.ok(
    scopeOmission.exceptions.some((e) => e.kind === "missing_scope"),
    "Scope omission deduction must raise a missing_scope exception",
  );
  assert.equal(scopeOmission.leaderIds.length, 0);
});

test("0.10.14 Finding 6: 'Discount - painting done by client' pauses comparison, while non-English discounts ('Rabatt') and 'Special offer, 5% off' or explicit negativeLineKind rank cleanly", () => {
  // 1. Disguised scope omission ("Discount - painting done by client") MUST pause!
  const disguisedOmission = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Client Supplied Work",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 2_000_000n,
            id: "build",
            label: "Main build",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: -600_000n,
            id: "client_painting",
            label: "Discount - painting done by client",
            sourceRef: "A.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 1_900_000n,
            id: "build",
            label: "Main build",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Supplier B",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(disguisedOmission.rankingBlocked, true);
  assert.ok(
    disguisedOmission.exceptions.some((e) => e.kind === "missing_scope"),
  );

  // 2. Non-English discount ("Rabatt") & "Special offer, 5% off" rank cleanly!
  const intlDiscounts = evaluateQuoteComparison({
    currency: "EUR",
    projectTitle: "EU Quote Comparison",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 1_000_000n,
            id: "build",
            label: "Hauptbau",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: -50_000n,
            id: "rabatt_1",
            label: "Rabatt",
            sourceRef: "A.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Firma A",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 1_000_000n,
            id: "build",
            label: "Main build",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: -25_000n,
            id: "offer_1",
            label: "Special offer, 5% off",
            sourceRef: "B.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Firma B",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(intlDiscounts.rankingBlocked, false);
  assert.deepEqual(intlDiscounts.leaderIds, ["a"]);

  // 3. Explicit negativeLineKind: "uncertain" pauses ranking, while "discount" allows any phrasing!
  const uncertain = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Uncertain Reduction",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 1_000_000n,
            id: "build",
            label: "Main build",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: -100_000n,
            id: "adj_1",
            label: "Adjustment",
            negativeLineKind: "uncertain",
            sourceRef: "A.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 950_000n,
            id: "build",
            label: "Main build",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Supplier B",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(uncertain.rankingBlocked, true);
  assert.ok(uncertain.exceptions.some((e) => e.kind === "missing_scope"));

  // 4. Finding 2 (0.10.15): an AI label of "discount" must NEVER hide an explicit omission in the wording!
  const mislabelledOmission = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Mislabelled Omission",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 2_000_000n,
            id: "build",
            label: "Main build",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: -600_000n,
            id: "omit_paint",
            label: "Omit painting and decorating, by others",
            negativeLineKind: "discount",
            sourceRef: "A.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 1_900_000n,
            id: "build",
            label: "Main build",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
        ],
        name: "Supplier B",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(mislabelledOmission.rankingBlocked, true);
  assert.ok(
    mislabelledOmission.exceptions.some((e) => e.kind === "missing_scope"),
  );
  assert.equal(mislabelledOmission.leaderIds.length, 0);
});

test("Product review P0 #2: repeated lines (same or distinct IDs) and overlapping supplier bids pause ranking until resolved with a visible reason", () => {
  // Baseline: A = £1,200, B = £1,300, C = £1,400 -> A leads by £100
  const baseSuppliers = [
    {
      id: "a",
      items: [
        {
          amountMinor: 100_000n,
          id: "materials",
          label: "Materials",
          sourceRef: "QuoteA.pdf#p1:L4",
          status: "confirmed" as const,
        },
        {
          amountMinor: 20_000n,
          id: "fitting",
          label: "Fitting",
          sourceRef: "QuoteA.pdf#p1:L5",
          status: "confirmed" as const,
        },
      ],
      name: "Supplier A",
      vatBasis: "ex_vat" as const,
    },
    {
      id: "b",
      items: [
        {
          amountMinor: 110_000n,
          id: "materials",
          label: "Materials",
          sourceRef: "QuoteB.pdf#p1:L4",
          status: "confirmed" as const,
        },
        {
          amountMinor: 20_000n,
          id: "fitting",
          label: "Fitting",
          sourceRef: "QuoteB.pdf#p1:L5",
          status: "confirmed" as const,
        },
      ],
      name: "Supplier B",
      vatBasis: "ex_vat" as const,
    },
    {
      id: "c",
      items: [
        {
          amountMinor: 120_000n,
          id: "materials",
          label: "Materials",
          sourceRef: "QuoteC.pdf#p1:L4",
          status: "confirmed" as const,
        },
        {
          amountMinor: 20_000n,
          id: "fitting",
          label: "Fitting",
          sourceRef: "QuoteC.pdf#p1:L5",
          status: "confirmed" as const,
        },
      ],
      name: "Supplier C",
      vatBasis: "ex_vat" as const,
    },
  ];

  const baseline = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Baseline Bids",
    suppliers: baseSuppliers,
  });
  assert.equal(baseline.rankingBlocked, false);
  assert.deepEqual(baseline.leaderIds, ["a"]);
  assert.equal(baseline.winningGapMinor, 10_000n);

  // 1. Exact reproduction: repeating A's £1,000 materials row with the same ID must NEVER flip the winner to B!
  const repeatedSameId = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Repeated Materials Same ID",
    suppliers: [
      {
        ...baseSuppliers[0]!,
        items: [...baseSuppliers[0]!.items, { ...baseSuppliers[0]!.items[0]! }],
      },
      baseSuppliers[1]!,
      baseSuppliers[2]!,
    ],
  });
  assert.equal(repeatedSameId.rankingBlocked, true);
  assert.equal(repeatedSameId.leaderIds.length, 0);
  assert.ok(
    repeatedSameId.exceptions.some((e) => e.kind === "duplicate_line_id"),
  );
  // Confirmed total must NOT silently double to £2,200!
  assert.equal(repeatedSameId.suppliers[0]!.confirmedTotalMinor, 120_000n);
  const sameIdBrief = buildQuoteComparisonBriefPlan(repeatedSameId);
  assert.equal(sameIdBrief.kind, "document");
  if (sameIdBrief.kind === "document") {
    assert.equal(sameIdBrief.blocks[0]?.type, "callout");
    assert.match(
      sameIdBrief.blocks[0]?.type === "callout"
        ? sameIdBrief.blocks[0].text
        : "",
      /paused/iu,
    );
  }
  const sameIdWb = parseWorkbookDataV1(
    buildQuoteComparisonWorkbook(repeatedSameId),
  );
  const compSheetSameId = sameIdWb.sheets.find((s) => s.name === "Comparison");
  assert.ok(compSheetSameId);
  const verdictCellSameId = String(
    compSheetSameId.rows[compSheetSameId.rows.length - 1]?.[7]?.raw ?? "",
  );
  assert.match(verdictCellSameId, /Ranking paused/iu);

  // 2. Repeated line with a DIFFERENT ID but matching source span & amount must ALSO pause ranking!
  const repeatedDiffId = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Repeated Source Span Diff ID",
    suppliers: [
      {
        ...baseSuppliers[0]!,
        items: [
          ...baseSuppliers[0]!.items,
          {
            amountMinor: 100_000n,
            id: "materials_page_break_dup",
            label: "Materials (carried forward)",
            sourceRef: "QuoteA.pdf#p1:L4",
            status: "confirmed",
          },
        ],
      },
      baseSuppliers[1]!,
      baseSuppliers[2]!,
    ],
  });
  assert.equal(repeatedDiffId.rankingBlocked, true);
  assert.equal(repeatedDiffId.leaderIds.length, 0);
  assert.ok(
    repeatedDiffId.exceptions.some((e) => e.kind === "duplicate_line_item"),
  );

  // 3. Discarding the duplicate with a visible reason restores A as winner by £100 and records the reason.
  const discardedDup = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Discarded Duplicate Line",
    suppliers: [
      {
        ...baseSuppliers[0]!,
        items: [
          ...baseSuppliers[0]!.items,
          {
            amountMinor: 100_000n,
            duplicateReason: "Duplicate OCR row across PDF page break",
            duplicateResolution: "discarded",
            id: "materials_page_break_dup",
            label: "Materials (carried forward)",
            sourceRef: "QuoteA.pdf#p1:L4",
            status: "confirmed",
          },
        ],
      },
      baseSuppliers[1]!,
      baseSuppliers[2]!,
    ],
  });
  assert.equal(discardedDup.rankingBlocked, false);
  assert.deepEqual(discardedDup.leaderIds, ["a"]);
  assert.equal(discardedDup.winningGapMinor, 10_000n);
  assert.equal(discardedDup.resolvedDuplicates.length, 1);
  assert.equal(discardedDup.resolvedDuplicates[0]?.kind, "discarded_duplicate");
  assert.match(discardedDup.resolvedDuplicates[0]?.reason ?? "", /page break/u);

  // 4. Legitimate repeat confirmed with distinct ID & visible reason is included cleanly and documented.
  const confirmedRepeat = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Confirmed Legitimate Repeat",
    suppliers: [
      {
        ...baseSuppliers[0]!,
        items: [
          ...baseSuppliers[0]!.items,
          {
            amountMinor: 100_000n,
            duplicateReason: "Second identical wing confirmed with estimator",
            duplicateResolution: "confirmed_distinct",
            id: "materials_wing_2",
            label: "Materials",
            sourceRef: "QuoteA.pdf#p1:L4",
            status: "confirmed",
          },
        ],
      },
      baseSuppliers[1]!,
      baseSuppliers[2]!,
    ],
  });
  assert.equal(confirmedRepeat.rankingBlocked, false);
  assert.equal(confirmedRepeat.suppliers[0]!.confirmedTotalMinor, 220_000n);
  assert.deepEqual(confirmedRepeat.leaderIds, ["b"]);
  assert.equal(confirmedRepeat.resolvedDuplicates.length, 1);
  assert.equal(confirmedRepeat.resolvedDuplicates[0]?.kind, "confirmed_repeat");
  const repeatBrief = buildQuoteComparisonBriefPlan(confirmedRepeat);
  assert.equal(repeatBrief.kind, "document");
  if (repeatBrief.kind === "document") {
    assert.ok(
      repeatBrief.blocks.some(
        (b) => b.type === "heading" && /Confirmed repeats/u.test(b.text),
      ),
    );
  }

  // 5. Replaying Supplier A under a new supplier ID (A2) must pause ranking instead of reporting an A / A2 tie!
  const replayedBid = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Replayed Supplier Bid",
    suppliers: [
      baseSuppliers[0]!,
      {
        ...baseSuppliers[0]!,
        id: "a2",
        name: "Supplier A Copy",
      },
      baseSuppliers[1]!,
    ],
  });
  assert.equal(replayedBid.rankingBlocked, true);
  assert.equal(replayedBid.isTie, false);
  assert.equal(replayedBid.leaderIds.length, 0);
  assert.ok(
    replayedBid.exceptions.some((e) => e.kind === "overlapping_supplier_bid"),
  );
  const replayedWb = parseWorkbookDataV1(
    buildQuoteComparisonWorkbook(replayedBid),
  );
  const replayedComp = replayedWb.sheets.find((s) => s.name === "Comparison");
  assert.match(
    String(replayedComp?.rows[replayedComp.rows.length - 1]?.[7]?.raw ?? ""),
    /Ranking paused/iu,
  );

  // 6. Discarding the replayed bid A2 with a visible reason restores clean ranking!
  const discardedBid = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Discarded Replayed Bid",
    suppliers: [
      baseSuppliers[0]!,
      {
        ...baseSuppliers[0]!,
        bidDuplicateReason: "Accidental re-upload of Supplier A PDF",
        bidDuplicateResolution: "discarded",
        id: "a2",
        name: "Supplier A Copy",
      },
      baseSuppliers[1]!,
    ],
  });
  assert.equal(discardedBid.rankingBlocked, false);
  assert.deepEqual(discardedBid.leaderIds, ["a"]);
  assert.equal(discardedBid.resolvedDuplicates[0]?.kind, "discarded_bid");
});

function editWorkbookCells(
  bytes: Uint8Array,
  edits: readonly {
    readonly cellRef: string;
    readonly value: string | number | null;
  }[],
  sheetFile = "xl/worksheets/sheet3.xml",
): Uint8Array {
  const files = unzipSync(bytes);
  const doc = new DOMParser().parseFromString(
    strFromU8(files[sheetFile]!),
    "application/xml",
  );
  const sheetData = doc.getElementsByTagName("sheetData")[0]!;
  const colRank = (ref: string): number => {
    const letters = /^[A-Z]+/u.exec(ref)?.[0] ?? "A";
    let n = 0;
    for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n;
  };
  for (const edit of edits) {
    const rowNum = Number(/\d+$/u.exec(edit.cellRef)?.[0] ?? "1");
    const rows = sheetData.getElementsByTagName("row");
    let rowEl: XmlElement | undefined;
    for (let i = 0; i < rows.length; i += 1) {
      if (Number(rows[i]!.getAttribute("r")) === rowNum) {
        rowEl = rows[i]!;
        break;
      }
    }
    if (!rowEl) {
      rowEl = doc.createElement("row");
      rowEl.setAttribute("r", String(rowNum));
      sheetData.appendChild(rowEl);
    }
    const rowCells = rowEl.getElementsByTagName("c");
    let target: XmlElement | undefined;
    for (let i = 0; i < rowCells.length; i += 1) {
      if (rowCells[i]!.getAttribute("r") === edit.cellRef) {
        target = rowCells[i]!;
        break;
      }
    }
    if (!target) {
      target = doc.createElement("c");
      target.setAttribute("r", edit.cellRef);
      const targetCol = colRank(edit.cellRef);
      let inserted = false;
      for (let i = 0; i < rowCells.length; i += 1) {
        if (colRank(rowCells[i]!.getAttribute("r") ?? "A1") > targetCol) {
          rowEl.insertBefore(target, rowCells[i]!);
          inserted = true;
          break;
        }
      }
      if (!inserted) rowEl.appendChild(target);
    }
    while (target.firstChild) target.removeChild(target.firstChild);
    if (edit.value === null) {
      target.removeAttribute("t");
    } else if (typeof edit.value === "number") {
      target.removeAttribute("t");
      const v = doc.createElement("v");
      v.appendChild(doc.createTextNode(String(edit.value)));
      target.appendChild(v);
    } else {
      target.setAttribute("t", "inlineStr");
      const isEl = doc.createElement("is");
      const tEl = doc.createElement("t");
      tEl.setAttribute("xml:space", "preserve");
      tEl.appendChild(doc.createTextNode(edit.value));
      isEl.appendChild(tEl);
      target.appendChild(isEl);
    }
  }
  files[sheetFile] = strToU8(new XMLSerializer().serializeToString(doc));
  return zipSync(files, { level: 6, mtime: new Date("2026-01-01T00:00:00Z") });
}

test("0.10.20 P0: all 6 Source Index post-export workbook edits (amount, clear, append row 8, pasted duplicate, removed source, unmapped row) recalculate or pause safely", () => {
  const result = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Six-Scenario Workbook Check",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 100_000n,
            id: "line_1",
            label: "Primary works",
            sourceDocument: "QuoteA.pdf",
            sourcePage: 1,
            sourceRef: "QuoteA.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: 20_000n,
            id: "line_2",
            label: "Finishing",
            sourceDocument: "QuoteA.pdf",
            sourcePage: 2,
            sourceRef: "QuoteA.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 110_000n,
            id: "line_1",
            label: "Primary works",
            sourceDocument: "QuoteB.pdf",
            sourcePage: 1,
            sourceRef: "QuoteB.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: 20_000n,
            id: "line_2",
            label: "Finishing",
            sourceDocument: "QuoteB.pdf",
            sourcePage: 2,
            sourceRef: "QuoteB.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Supplier B",
        vatBasis: "ex_vat",
      },
      {
        id: "c",
        items: [
          {
            amountMinor: 120_000n,
            id: "line_1",
            label: "Primary works",
            sourceDocument: "QuoteC.pdf",
            sourcePage: 1,
            sourceRef: "QuoteC.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: 20_000n,
            id: "line_2",
            label: "Finishing",
            sourceDocument: "QuoteC.pdf",
            sourcePage: 2,
            sourceRef: "QuoteC.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Supplier C",
        vatBasis: "ex_vat",
      },
    ],
  });

  assert.equal(result.rankingBlocked, false);
  assert.match(result.revisionId, /^REV-[A-F0-9]{8}$/u);

  const baseBytes = buildQuoteComparisonWorkbook(result);
  assert.deepEqual(verifyWorkbookFormulas(baseBytes).mismatches, []);

  // Verify shared revisionId appears in both Exceptions & Questions tab and Word brief.
  const brief = buildQuoteComparisonBriefPlan(result);
  assert.equal(brief.kind, "document");
  if (brief.kind === "document") {
    assert.ok(brief.subtitle?.includes(result.revisionId));
  }

  const verdict = (bytes: Uint8Array) => {
    const parsed = parseWorkbookDataV1(bytes);
    return {
      comp: parsed.sheets[0]!,
      exceptions: parsed.sheets[3]!,
      source: parsed.sheets[2]!,
      verdict: String(parsed.sheets[0]!.rows[4]![7]!.computed ?? ""),
    };
  };

  // 1. Original £1,200 / £1,300 / £1,400 -> A leads by £100.00
  const s1 = verdict(baseBytes);
  assert.equal(s1.verdict, "Lowest adjusted: Supplier A (leads by 100.00)");
  assert.ok(
    s1.exceptions.rows.some((r) =>
      String(r[2]?.raw ?? "").includes(result.revisionId),
    ),
  );

  // 2. Set A's £1,000 price (Source Index!D2) to £1,500 -> B leads by £100.00
  const s2 = verdict(
    editWorkbookCells(baseBytes, [{ cellRef: "D2", value: 1500 }]),
  );
  assert.equal(s2.comp.rows[1]![2]!.computed, 1700);
  assert.equal(s2.verdict, "Lowest adjusted: Supplier B (leads by 100.00)");

  // 3. Clear A's price (Source Index!D2 -> null) -> Paused
  const s3 = verdict(
    editWorkbookCells(baseBytes, [{ cellRef: "D2", value: null }]),
  );
  assert.equal(s3.comp.rows[1]![4]!.computed, "Unresolved");
  assert.equal(s3.source.rows[1]![6]!.computed, "Missing amount");
  assert.match(s3.verdict, /Ranking paused/u);

  // 4a. Append £500 for A in row 8 with valid source ref -> A rises to £1,700 -> B leads by £100.00
  const s4 = verdict(
    editWorkbookCells(baseBytes, [
      { cellRef: "A8", value: "a" },
      { cellRef: "B8", value: "Supplier A" },
      { cellRef: "C8", value: "Additional item" },
      { cellRef: "D8", value: 500 },
      { cellRef: "E8", value: "QuoteA.pdf#p3" },
    ]),
  );
  assert.equal(s4.comp.rows[1]![2]!.computed, 1700);
  assert.equal(s4.source.rows[7]![6]!.computed, "OK");
  assert.equal(s4.verdict, "Lowest adjusted: Supplier B (leads by 100.00)");

  // 4b. Append £500 for A in row 8 WITHOUT a source ref -> Paused with missing source!
  const s4NoSrc = verdict(
    editWorkbookCells(baseBytes, [
      { cellRef: "A8", value: "a" },
      { cellRef: "B8", value: "Supplier A" },
      { cellRef: "C8", value: "Additional item" },
      { cellRef: "D8", value: 500 },
    ]),
  );
  assert.equal(s4NoSrc.source.rows[7]![6]!.computed, "Missing source");
  assert.match(String(s4NoSrc.source.rows[7]![7]!.computed ?? ""), /row 8/u);
  assert.match(s4NoSrc.verdict, /Ranking paused — missing source/u);

  // 4c. Append £500 in row 8 with an unknown supplier ID -> Paused (never ignored silently)!
  const s4Unknown = verdict(
    editWorkbookCells(baseBytes, [
      { cellRef: "A8", value: "unknown_sup" },
      { cellRef: "B8", value: "Supplier A" },
      { cellRef: "C8", value: "Additional item" },
      { cellRef: "D8", value: 500 },
      { cellRef: "E8", value: "QuoteA.pdf#p3" },
    ]),
  );
  assert.equal(s4Unknown.source.rows[7]![6]!.computed, "Unknown supplier");
  assert.match(s4Unknown.verdict, /Ranking paused — unmapped row/u);

  // 5. Copy A's first line (row 2) over its second line (row 3) -> Flag duplicate & pause (NOT B leads!)
  const s5 = verdict(
    editWorkbookCells(baseBytes, [
      { cellRef: "A3", value: "a" },
      { cellRef: "B3", value: "Supplier A" },
      { cellRef: "C3", value: "Primary works" },
      { cellRef: "D3", value: 1000 },
      { cellRef: "E3", value: "QuoteA.pdf#p1" },
    ]),
  );
  assert.equal(s5.source.rows[1]![6]!.computed, "Duplicate line");
  assert.equal(s5.source.rows[2]![6]!.computed, "Duplicate line");
  assert.match(String(s5.source.rows[2]![7]!.computed ?? ""), /row 3/u);
  assert.equal(s5.comp.rows[1]![4]!.computed, "Unresolved");
  assert.match(s5.verdict, /Ranking paused — duplicate line/u);

  // 6. Remove A's source reference (Source Index!E2 -> null) -> Flag missing source & pause (NOT A leads!)
  const s6 = verdict(
    editWorkbookCells(baseBytes, [{ cellRef: "E2", value: null }]),
  );
  assert.equal(s6.source.rows[1]![6]!.computed, "Missing source");
  assert.match(String(s6.source.rows[1]![7]!.computed ?? ""), /row 2/u);
  assert.equal(s6.comp.rows[1]![4]!.computed, "Unresolved");
  assert.match(s6.verdict, /Ranking paused — missing source/u);
});

test("0.10.20 P0 #01: file-level evidence distinguishes genuinely separate originals citing Page 2 £200 while still pausing true replays", () => {
  // 1. Two genuinely different supplier files both citing generic "Page 2" for a £200 item -> MUST NOT false-pause.
  const separateFiles = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Separate Originals Generic Page 2",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 100_000n,
            id: "core",
            label: "Core delivery",
            sourcePage: 1,
            sourceRef: "Page 1",
            status: "confirmed",
          },
          {
            amountMinor: 20_000n,
            id: "extras",
            label: "Site allowance",
            sourcePage: 2,
            sourceRef: "Page 2",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        sourceDocument: "Supplier_A_Rev1.pdf",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 110_000n,
            id: "core",
            label: "Core delivery",
            sourcePage: 1,
            sourceRef: "Page 1",
            status: "confirmed",
          },
          {
            amountMinor: 20_000n,
            id: "extras",
            label: "Site allowance",
            sourcePage: 2,
            sourceRef: "Page 2",
            status: "confirmed",
          },
        ],
        name: "Supplier B",
        sourceDocument: "Supplier_B_Rev1.pdf",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(separateFiles.rankingBlocked, false);
  assert.deepEqual(separateFiles.leaderIds, ["a"]);
  assert.equal(separateFiles.winningGapMinor, 10_000n);

  // 2. Even without explicit sourceDocument, two different bids sharing ONE generic "Page 2" £200 line while differing elsewhere -> NO false pause.
  const genericSingleMatch = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Generic Single Line Coincidence",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 100_000n,
            id: "core",
            label: "Core delivery",
            sourceRef: "Page 1",
            status: "confirmed",
          },
          {
            amountMinor: 20_000n,
            id: "extras",
            label: "Site allowance",
            sourceRef: "Page 2",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        vatBasis: "ex_vat",
      },
      {
        id: "b",
        items: [
          {
            amountMinor: 115_000n,
            id: "core",
            label: "Core delivery",
            sourceRef: "Page 1",
            status: "confirmed",
          },
          {
            amountMinor: 20_000n,
            id: "extras",
            label: "Site allowance",
            sourceRef: "Page 2",
            status: "confirmed",
          },
        ],
        name: "Supplier B",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(genericSingleMatch.rankingBlocked, false);
  assert.deepEqual(genericSingleMatch.leaderIds, ["a"]);

  // 3. True replay of Supplier A's file under Supplier A2 -> MUST pause with overlapping_supplier_bid.
  const trueFileReplay = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "True Replay Same File",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 100_000n,
            id: "core",
            label: "Core delivery",
            sourceRef: "Page 1",
            status: "confirmed",
          },
          {
            amountMinor: 20_000n,
            id: "extras",
            label: "Site allowance",
            sourceRef: "Page 2",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        sourceDocument: "Supplier_A_Rev1.pdf",
        vatBasis: "ex_vat",
      },
      {
        id: "a2",
        items: [
          {
            amountMinor: 100_000n,
            id: "core",
            label: "Core delivery",
            sourceRef: "Page 1",
            status: "confirmed",
          },
          {
            amountMinor: 20_000n,
            id: "extras",
            label: "Site allowance",
            sourceRef: "Page 2",
            status: "confirmed",
          },
        ],
        name: "Supplier A Duplicate",
        sourceDocument: "Supplier_A_Rev1.pdf",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(trueFileReplay.rankingBlocked, true);
  assert.ok(
    trueFileReplay.exceptions.some(
      (e) => e.kind === "overlapping_supplier_bid",
    ),
  );

  // 4. True replay EVEN WITHOUT filenames (every line matches identically) -> MUST pause!
  const trueGenericReplay = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "True Replay Generic Refs",
    suppliers: [
      {
        id: "a",
        items: [
          {
            amountMinor: 100_000n,
            id: "core",
            label: "Core delivery",
            sourceRef: "Page 1",
            status: "confirmed",
          },
          {
            amountMinor: 20_000n,
            id: "extras",
            label: "Site allowance",
            sourceRef: "Page 2",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        vatBasis: "ex_vat",
      },
      {
        id: "a2",
        items: [
          {
            amountMinor: 100_000n,
            id: "core",
            label: "Core delivery",
            sourceRef: "Page 1",
            status: "confirmed",
          },
          {
            amountMinor: 20_000n,
            id: "extras",
            label: "Site allowance",
            sourceRef: "Page 2",
            status: "confirmed",
          },
        ],
        name: "Supplier A Duplicate",
        vatBasis: "ex_vat",
      },
    ],
  });
  assert.equal(trueGenericReplay.rankingBlocked, true);
  assert.ok(
    trueGenericReplay.exceptions.some(
      (e) => e.kind === "overlapping_supplier_bid",
    ),
  );
});

function appendWorkbookRowAt(
  bytes: Uint8Array,
  rowNumber: number,
  cells: readonly (string | number | null)[],
  sheetFile: string,
): Uint8Array {
  const files = unzipSync(bytes);
  const doc = new DOMParser().parseFromString(
    strFromU8(files[sheetFile]!),
    "application/xml",
  );
  const sheetData = doc.getElementsByTagName("sheetData")[0];
  assert.ok(sheetData, `sheetData missing in ${sheetFile}`);
  const rowEl = doc.createElement("row");
  rowEl.setAttribute("r", String(rowNumber));
  const colLetters = ["A", "B", "C", "D", "E", "F", "G", "H"];
  cells.forEach((value, idx) => {
    if (value === null || value === undefined) return;
    const cellEl = doc.createElement("c");
    cellEl.setAttribute("r", `${colLetters[idx]!}${rowNumber}`);
    if (typeof value === "number") {
      const vEl = doc.createElement("v");
      vEl.appendChild(doc.createTextNode(String(value)));
      cellEl.appendChild(vEl);
    } else {
      cellEl.setAttribute("t", "inlineStr");
      const isEl = doc.createElement("is");
      const tEl = doc.createElement("t");
      tEl.setAttribute("xml:space", "preserve");
      tEl.appendChild(doc.createTextNode(value));
      isEl.appendChild(tEl);
      cellEl.appendChild(isEl);
    }
    rowEl.appendChild(cellEl);
  });
  sheetData.appendChild(rowEl);
  files[sheetFile] = strToU8(new XMLSerializer().serializeToString(doc));
  return zipSync(files, { level: 6, mtime: new Date("2026-01-01T00:00:00Z") });
}

test("W14: pasting data beyond monitored row 200 in Source Index or Assumptions pauses ranking automatically instead of silently ignoring it", () => {
  const result = evaluateQuoteComparison({
    currency: "GBP",
    projectTitle: "Overflow Guard Check",
    suppliers: [
      {
        id: "sup-a",
        items: [
          {
            amountMinor: 100_000n,
            id: "core",
            label: "Core",
            sourceRef: "A.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: 20_000n,
            id: "extras",
            label: "Extras",
            sourceRef: "A.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Supplier A",
        vatBasis: "ex_vat",
      },
      {
        id: "sup-b",
        items: [
          {
            amountMinor: 110_000n,
            id: "core",
            label: "Core",
            sourceRef: "B.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: 20_000n,
            id: "extras",
            label: "Extras",
            sourceRef: "B.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Supplier B",
        vatBasis: "ex_vat",
      },
      {
        id: "sup-c",
        items: [
          {
            amountMinor: 120_000n,
            id: "core",
            label: "Core",
            sourceRef: "C.pdf#p1",
            status: "confirmed",
          },
          {
            amountMinor: 20_000n,
            id: "extras",
            label: "Extras",
            sourceRef: "C.pdf#p2",
            status: "confirmed",
          },
        ],
        name: "Supplier C",
        vatBasis: "ex_vat",
      },
    ],
  });

  const baseBytes = buildQuoteComparisonWorkbook(result);
  assert.deepEqual(verifyWorkbookFormulas(baseBytes).mismatches, []);
  const getVerdict = (bytes: Uint8Array) =>
    parseWorkbookDataV1(bytes).sheets[0]!.rows[4]![7]!.computed;

  assert.equal(
    getVerdict(baseBytes),
    "Lowest adjusted: Supplier A (leads by 100.00)",
  );

  // Within monitored range (row 200): £500 added to Supplier A flips leader to Supplier B.
  const atRow200 = appendWorkbookRowAt(
    baseBytes,
    200,
    ["sup-a", "Supplier A", "Late variation", 500, "A.pdf#p3", "a3"],
    "xl/worksheets/sheet3.xml",
  );
  assert.equal(
    getVerdict(atRow200),
    "Lowest adjusted: Supplier B (leads by 100.00)",
  );

  // Past monitored range (row 201 in Source Index): MUST pause ranking instead of silently ignoring!
  const atRow201 = appendWorkbookRowAt(
    baseBytes,
    201,
    ["sup-a", "Supplier A", "Overflow variation", 500, "A.pdf#p4", "a4"],
    "xl/worksheets/sheet3.xml",
  );
  assert.equal(
    getVerdict(atRow201),
    "Ranking paused — data found past monitored row 200; re-import and regenerate workbook",
  );

  // Bulk paste far past range (row 500, 5,200, 5,201, and full Excel sheet boundary 1,048,576): ALL pause!
  for (const rowNum of [500, 5_200, 5_201, 1_048_576]) {
    const srcOverflow = appendWorkbookRowAt(
      baseBytes,
      rowNum,
      [
        "sup-a",
        "Supplier A",
        `Overflow row ${rowNum}`,
        500,
        `A.pdf#p${rowNum}`,
        `a_${rowNum}`,
      ],
      "xl/worksheets/sheet3.xml",
    );
    assert.equal(
      getVerdict(srcOverflow),
      "Ranking paused — data found past monitored row 200; re-import and regenerate workbook",
      `Expected Source Index row ${rowNum} to pause ranking`,
    );
  }

  // Overflow pasted into Assumptions at rows 201, 5,201, and 1,048,576: ALL pause!
  for (const rowNum of [201, 5_201, 1_048_576]) {
    const assumpOverflow = appendWorkbookRowAt(
      baseBytes,
      rowNum,
      ["sup-a", "Supplier A", `Extra allowance ${rowNum}`, 300, "Bulk paste"],
      "xl/worksheets/sheet2.xml",
    );
    assert.equal(
      getVerdict(assumpOverflow),
      "Ranking paused — data found past monitored row 200; re-import and regenerate workbook",
      `Expected Assumptions row ${rowNum} to pause ranking`,
    );
  }
});
