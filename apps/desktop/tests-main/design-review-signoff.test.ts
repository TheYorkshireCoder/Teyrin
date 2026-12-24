import assert from "node:assert/strict";
import test from "node:test";

import { unzipSync } from "fflate";

import {
  FORMAT_CAPABILITY_REGISTRY_V1,
  detectMediaType,
  editXmlDocument,
  extractFile,
  extractPdf,
  getFormatCapability,
  parseAndValidateXml,
} from "@teyrin/file-extraction";
import {
  buildOfficeFile,
  computeSlideLayoutBoxes,
  createDeliverableBundle,
  deriveDocumentPlanFromBundle,
  deriveXmlFromBundle,
  editOfficeFile,
  registerBundleOutput,
  updateDeliverableBundle,
  verifyDeliverableConsistency,
} from "@teyrin/office-writer";

import {
  evaluatePairedAutoPromotionV1,
  type PairedBenchmarkCaseV1,
} from "../src/main/auto-promotion-policy.js";
import { selectAutonomousEvalCandidates } from "../src/main/autonomous-model-eval.js";
import { buildPdf14FromDocumentPlanWithMeta } from "../src/main/document-authoring.js";
import {
  buildAutoRouteDecision,
  orderCandidates,
  type AvailableModelV1,
  type CandidateScorecardMetricsV1,
} from "../src/main/model-routes.js";
import {
  createEmptyModelScorecard,
  evaluateChampionChallenger,
  recordScorecardEvent,
} from "../src/main/model-scorecard.js";
import {
  analyzeDocumentTaskPlan,
  detectRequestedDocumentKinds,
} from "../src/main/non-git-orchestrator.js";
import { resolveTaskRouteV1 } from "../src/main/task-router.js";

test("P0 Correctness: source-vs-output planning, PPTX non-overlap, XLSX live chart cache sync & Unicode PDF fallback", async () => {
  const plan = analyzeDocumentTaskPlan(
    "Create a PDF report from the Excel workbook",
  );
  assert.deepEqual(plan.requestedDocumentKinds, ["pdf"]);
  assert.deepEqual(detectRequestedDocumentKinds("Create an XML invoice"), []);

  const placements = computeSlideLayoutBoxes({
    body: "Main body narrative.",
    bullets: ["Action item one", "Action item two"],
    table: {
      columns: ["Stream", "Hours"],
      rows: [["Build", "47"]],
    },
    title: "Release Decision",
  });
  assert.equal(placements.length, 3);
  for (let i = 0; i < placements.length; i += 1) {
    for (let j = i + 1; j < placements.length; j += 1) {
      const a = placements[i]!.box;
      const b = placements[j]!.box;
      const overlaps =
        a.x < b.x + b.w &&
        a.x + a.w > b.x &&
        a.y < b.y + b.h &&
        a.y + a.h > b.y;
      assert.equal(overlaps, false, "Slide blocks must never overlap");
    }
  }

  const xlsxBuilt = await buildOfficeFile({
    kind: "spreadsheet",
    sheets: [
      {
        chart: {
          categories: ["Planning", "Build", "Review"],
          series: [{ name: "Hours", values: [16, 47, 9] }],
          title: "Pilot Hours",
          type: "bar",
        },
        columns: ["Workstream", "Hours", "Cost"],
        name: "Hours",
        rows: [
          ["Planning", 16, 880],
          ["Build", 47, 2585],
          ["Review", 9, 165],
        ],
      },
    ],
    title: "Delivery",
  });
  const editedXlsx = editOfficeFile(xlsxBuilt.bytes, "xlsx", [
    { cells: [{ ref: "B3", value: 55 }], op: "set_cells", sheet: "Hours" },
  ]);
  assert.equal(editedXlsx.changes.length, 1);
  const entries = unzipSync(editedXlsx.bytes);
  const chartXml = new TextDecoder().decode(entries["xl/charts/chart1.xml"]);
  assert.match(chartXml, /<c:v>55<\/c:v>/u);

  const unicodePdf = buildPdf14FromDocumentPlanWithMeta({
    blocks: [
      {
        text: "Destinations: Łódź, Αθήνα, 東京 · Budget £4,070",
        type: "paragraph",
      },
    ],
    title: "Unicode Sign-Off Brief",
  });
  assert.equal(unicodePdf.usedUnicodeFallbackFont, true);
  const extractedPdf = await extractPdf(unicodePdf.bytes);
  const pdfText = extractedPdf.units.map((u) => u.text).join("\n");
  assert.match(pdfText, /Łódź/u);
  assert.match(pdfText, /Αθήνα/u);
  assert.match(pdfText, /東京/u);
  assert.match(pdfText, /£4,070/u);
});

test("P0 Auto: rename invariance, billing_or_auth isolation, zero disabled probes, and 20-case paired promotion", () => {
  const scorecardMetrics: readonly CandidateScorecardMetricsV1[] = [
    {
      avgLatencyMs: 3_000,
      costPerVerifiedCompletionUsd: 0.05,
      engineId: "native",
      modelId: "renamed-model-z9",
      providerId: "acme",
      reliabilityPct: 99,
      sampleCount: 16,
      toolReliabilityPct: 99,
    },
    {
      avgLatencyMs: 9_000,
      costPerVerifiedCompletionUsd: 0.2,
      engineId: "native",
      modelId: "deepseek-flash",
      providerId: "deepseek",
      reliabilityPct: 90,
      sampleCount: 16,
      toolReliabilityPct: 90,
    },
  ];

  const challenger: AvailableModelV1 = {
    completionPerMillionTokens: 0.12,
    contextTokens: 128_000,
    isLocal: false,
    label: "Renamed Challenger",
    model: "renamed-model-z9",
    promptPerMillionTokens: 0.03,
    providerId: "acme",
  };

  const flash: AvailableModelV1 = {
    completionPerMillionTokens: 0.28,
    contextTokens: 128_000,
    isLocal: false,
    label: "DeepSeek Flash",
    model: "deepseek-flash",
    promptPerMillionTokens: 0.07,
    providerId: "deepseek",
  };

  const ranked = orderCandidates("coding", [flash, challenger], {}, [], {
    mode: "balanced",
    scorecard: scorecardMetrics,
  });
  assert.equal(ranked[0]?.model, "renamed-model-z9");
  const decision = buildAutoRouteDecision({
    candidates: ranked,
    mode: "balanced",
    preset: "balanced",
    scorecard: scorecardMetrics,
    taskKind: "coding",
  });
  assert.equal(decision.selected?.model, "renamed-model-z9");

  // billing_or_auth failure never demotes a champion
  let championSc = createEmptyModelScorecard();
  for (let i = 0; i < 6; i += 1) {
    championSc = recordScorecardEvent(championSc, {
      at: new Date(Date.UTC(2026, 11, 15, 11, i)).toISOString(),
      costUsd: 0.05,
      engineId: "native",
      latencyMs: 3_000,
      modelId: "verified-champ",
      outcome: "success",
      providerId: "acme",
      taskKind: "coding",
      toolCalls: 5,
      verificationSource: "coding_verifier",
      verifiedOutcome: "passed",
    });
  }
  championSc = evaluateChampionChallenger(championSc);
  const champBefore = championSc.champions?.["coding::native"]?.modelId;
  championSc = recordScorecardEvent(championSc, {
    at: "2026-12-15T12:00:00.000Z",
    engineId: "native",
    failureKind: "billing_or_auth",
    modelId: "verified-champ",
    outcome: "failure",
    providerId: "acme",
    taskKind: "coding",
  });
  championSc = evaluateChampionChallenger(championSc);
  assert.equal(championSc.champions?.["coding::native"]?.modelId, champBefore);

  // Zero probes when disabled
  const disabledProbes = selectAutonomousEvalCandidates({
    localOnly: false,
    models: [flash],
    policy: {
      cadenceMinutes: 60,
      enabled: false,
      maxBudgetPerRunUsd: 0.1,
      maxWeeklyBudgetUsd: 0.5,
      pausedUntil: undefined,
      permittedTaskKinds: ["coding"],
    } as never,
    preset: "balanced",
    scorecard: championSc,
  });
  assert.equal(disabledProbes.length, 0);

  // 20-case paired promotion
  const matched: PairedBenchmarkCaseV1[] = Array.from(
    { length: 20 },
    (_, i) => ({
      batchId: `b-${(i % 2) + 1}`,
      caseId: `c-${i}`,
      challengerDurationMs: 7_800,
      challengerPassed: true,
      challengerSpendUsd: 0.164,
      incumbentDurationMs: 10_000,
      incumbentPassed: true,
      incumbentSpendUsd: 0.2,
    }),
  );
  const promo = evaluatePairedAutoPromotionV1(matched);
  assert.equal(promo.decision, "promote");
});

test("P1 Outputs & Formats & P2 Broaden: 47->55 bundle parity, XML routing/XSD/diff, and read-only format matrix", async () => {
  let bundle = createDeliverableBundle({
    decision: {
      headline: "Hold the pilot rollout",
      rationale: "Keyboard access fix still outstanding.",
      status: "hold",
    },
    metrics: [
      { formatted: "72 / 80 h", id: "hours", label: "Hours used", value: 72 },
      { formatted: "£3,630", id: "cost", label: "Total cost", value: 3630 },
    ],
    selectors: [
      { id: "build_hours", label: "Build hours", max: 64, min: 32, value: 47 },
    ],
    sources: [
      {
        citation: "Delivery.xlsx · Hours B2:B4",
        id: "src-1",
        title: "Delivery workbook",
      },
    ],
    title: "Pilot Decision Brief",
  });
  bundle = registerBundleOutput(bundle, {
    checks: ["verified"],
    fileName: "Brief.pdf",
    format: "pdf",
    outputId: "out-pdf",
    verified: true,
  });

  // 47 -> 55 marks previous PDF stale and keeps edited plan + XML consistent
  const updated = updateDeliverableBundle(bundle, {
    metrics: [
      { formatted: "80 / 80 h", id: "hours", label: "Hours used", value: 80 },
      { formatted: "£4,070", id: "cost", label: "Total cost", value: 4070 },
    ],
    selectorEdits: { build_hours: 55 },
  });
  assert.equal(updated.outputs[0]?.status, "stale");
  const plan = deriveDocumentPlanFromBundle(updated);
  const xmlText = deriveXmlFromBundle(updated);
  const pdf = buildPdf14FromDocumentPlanWithMeta(plan);
  const extractedPdf = await extractPdf(pdf.bytes);
  const pdfText = extractedPdf.units.map((u) => u.text).join("\n");
  const consistency = verifyDeliverableConsistency(updated, {
    pdfText,
    xmlText,
  });
  assert.equal(consistency.consistent, true, consistency.mismatches.join("; "));
  assert.equal(parseAndValidateXml(xmlText).wellFormed, true);

  // XML Code config vs Work export routing
  const codeRoute = await resolveTaskRouteV1({
    attachmentExtensions: [".xml"],
    hasProjectFolder: true,
    prompt: "Edit config.xml in this repository",
  });
  assert.equal(codeRoute.domain, "coding");

  const workRoute = await resolveTaskRouteV1({
    hasProjectFolder: false,
    prompt: "Export an XML invoice summary from this budget",
  });
  assert.notEqual(workRoute.domain, "coding");

  // Safe XML diff edit & unified registry
  const safeXml = editXmlDocument("<delivery><build>47</build></delivery>", [
    { op: "set_element_text", path: "delivery/build", value: "55" },
  ]);
  assert.equal(safeXml.ok, true);
  assert.match(safeXml.diff, /\+ 1: <delivery><build>55<\/build><\/delivery>/u);
  assert.ok(FORMAT_CAPABILITY_REGISTRY_V1.some((c) => c.id === "xml"));
  assert.equal(getFormatCapability("eml")?.read, "validated");

  const emlRes = await extractFile(
    new TextEncoder().encode("Subject: Test\r\nFrom: a@b.com\r\n\r\nHello"),
    detectMediaType("note.eml", new Uint8Array(10)),
  );
  assert.equal(emlRes.status, "extracted");
});
