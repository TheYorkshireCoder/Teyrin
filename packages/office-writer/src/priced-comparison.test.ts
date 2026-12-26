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
  newValue: string | number,
): Uint8Array {
  const files = unzipSync(bytes);
  const doc = new DOMParser().parseFromString(
    strFromU8(files["xl/worksheets/sheet1.xml"]!),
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
  assert.ok(target, `cell ${cellRef} must exist`);
  while (target.firstChild) target.removeChild(target.firstChild);
  if (typeof newValue === "number") {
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
  files["xl/worksheets/sheet1.xml"] = strToU8(
    new XMLSerializer().serializeToString(doc),
  );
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
          { amountMinor: 10n, id: "p1", label: "Bolt A", status: "confirmed" },
          { amountMinor: 20n, id: "p2", label: "Bolt B", status: "confirmed" },
          {
            amountMinor: 1_839_971n,
            id: "p3",
            label: "Rest",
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
  assert.equal(rowA[3]?.raw, "Unresolved");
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
