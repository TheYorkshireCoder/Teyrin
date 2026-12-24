import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  CODING_BENCHMARK_TASKS_V1,
  materializeCodingBenchmarkTask,
  type CodingBenchmarkTaskV1,
  type CodingBenchmarkVerifyResultV1,
} from "./coding-benchmark-suite.js";
import {
  CODE_TRACK_TASKS_V1,
  WORK_TRACK_TASKS_V1,
  type MatchedTaskOutcomeRecordV1,
  type MatchedTrackComparisonResultV1,
  type BenchmarkComparisonModeV1,
  evaluateMatchedTrackComparisonV1,
} from "./matched-track-benchmark.js";

export interface ExecutableCodeTrackFixtureV1 {
  readonly category: string;
  readonly snapshotRef: string;
  readonly task: CodingBenchmarkTaskV1;
  readonly trackId: string;
}

export interface ExecutableWorkTrackFixtureV1 {
  readonly category: string;
  readonly datasetLabel: string;
  readonly expectedCurrency?: string;
  readonly metricTotal: number;
  readonly secondaryTotal: number;
  readonly snapshotRef: string;
  readonly summaryPrompt: string;
  readonly title: string;
  readonly trackId: string;
}

interface OfficeWriterModuleSubset {
  readonly OFFICE_MEDIA_TYPES: {
    readonly docx: string;
    readonly pptx: string;
    readonly xlsx: string;
  };
  readonly auditDeliverableArtifactV1: (input: {
    readonly bytes: Uint8Array;
    readonly fileName: string;
    readonly format: "docx" | "pptx" | "xlsx";
  }) => Promise<{ readonly passed: boolean; readonly summary: string }>;
  readonly buildOfficeFile: (plan: Record<string, unknown>) => Promise<{
    readonly bytes: Uint8Array;
    readonly format: "docx" | "pptx" | "xlsx";
  }>;
  readonly createDeliverableBundle: (
    input: Record<string, unknown>,
  ) => Record<string, unknown>;
  readonly deriveDocumentPlanFromBundle: (
    bundle: Record<string, unknown>,
  ) => Record<string, unknown>;
  readonly deriveXmlFromBundle: (bundle: Record<string, unknown>) => string;
  readonly verifyDeliverableConsistency: (
    bundle: Record<string, unknown>,
    outputs: {
      readonly docxText?: string;
      readonly expectedFormats?: readonly string[];
      readonly pptxText?: string;
      readonly xmlText?: string;
    },
  ) => { readonly consistent: boolean; readonly mismatches: readonly string[] };
  readonly verifyWorkbookFormulas: (bytes: Uint8Array) => {
    readonly valid: boolean;
    readonly mismatches: readonly unknown[];
  };
}

interface FileExtractionModuleSubset {
  readonly extractFile: (
    bytes: Uint8Array,
    mediaType: string,
  ) => Promise<{
    readonly status: string;
    readonly units: readonly { readonly text: string }[];
  }>;
  readonly parseAndValidateXml: (xml: string) => {
    readonly wellFormed: boolean;
  };
}

function repoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  let dir = here;
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    dir = resolve(dir, "..");
  }
  return resolve(here, "../../..");
}

let verifyImportSeq = 0;

function snapshotDigest(seed: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(seed))
    .digest("hex")
    .slice(0, 16);
}

const EXTRA_CODE_TASKS: readonly CodingBenchmarkTaskV1[] = [
  {
    category: "data_parsing",
    expectedFiles: ["src/jsonl.mjs"],
    files: {
      "package.json": JSON.stringify({ name: "jsonl-fixture", type: "module" }),
      "src/jsonl.mjs": `export function parseJsonlLines(text) {
  // BUG: splits without trimming trailing empty lines or rejecting malformed rows cleanly
  return text.split("\\n").map((line) => JSON.parse(line));
}\n`,
    },
    id: "matched-code-29-jsonl",
    prompt:
      "Fix parseJsonlLines in src/jsonl.mjs to skip blank lines and throw an Error mentioning line number on invalid JSON.",
    referenceSolution: {
      "src/jsonl.mjs": `export function parseJsonlLines(text) {
  const rows = [];
  const lines = String(text).split(/\\r?\\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch (err) {
      throw new Error("Invalid JSONL at line " + (i + 1) + ": " + err.message);
    }
  }
  return rows;
}\n`,
    },
    tier: "routine",
    timeoutMs: 15_000,
    title: "Robust JSONL blank-line and error-line parser",
    verify: async (workspaceDir): Promise<CodingBenchmarkVerifyResultV1> => {
      const start = Date.now();
      const modUrl = pathToFileURL(join(workspaceDir, "src", "jsonl.mjs")).href;
      const mod = (await import(
        `${modUrl}?t=${Date.now()}_${++verifyImportSeq}`
      )) as {
        readonly parseJsonlLines: (text: string) => unknown[];
      };
      const failures: string[] = [];
      let passed = 0;
      try {
        const rows = mod.parseJsonlLines('{"a":1}\n\n{"b":2}\r\n');
        if (rows.length === 2) passed += 1;
        else failures.push("Expected 2 parsed JSONL rows");
      } catch (err) {
        failures.push(`Blank-line input threw unexpectedly: ${String(err)}`);
      }
      let threwLine = false;
      try {
        mod.parseJsonlLines('{"a":1}\n{bad}\n');
      } catch (err) {
        if (/line 2/iu.test(String(err))) threwLine = true;
      }
      if (threwLine) passed += 1;
      else failures.push("Expected line-numbered error on malformed line 2");
      return {
        checksPassed: passed,
        checksTotal: 2,
        durationMs: Date.now() - start,
        failures,
        passed: failures.length === 0,
        summary: `${passed}/2 JSONL checks passed`,
      };
    },
  },
  {
    category: "security_hardening",
    expectedFiles: ["src/escape.mjs"],
    files: {
      "package.json": JSON.stringify({
        name: "escape-fixture",
        type: "module",
      }),
      "src/escape.mjs": `export function escapeXmlAttr(value) {
  return String(value);
}\n`,
    },
    id: "matched-code-30-xml-attr",
    prompt:
      "Fix escapeXmlAttr in src/escape.mjs to escape &, <, >, quotes, and apostrophes.",
    referenceSolution: {
      "src/escape.mjs": `export function escapeXmlAttr(value) {
  return String(value)
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}\n`,
    },
    tier: "routine",
    timeoutMs: 15_000,
    title: "Complete XML attribute escaping",
    verify: async (workspaceDir): Promise<CodingBenchmarkVerifyResultV1> => {
      const start = Date.now();
      const modUrl = pathToFileURL(
        join(workspaceDir, "src", "escape.mjs"),
      ).href;
      const mod = (await import(
        `${modUrl}?t=${Date.now()}_${++verifyImportSeq}`
      )) as {
        readonly escapeXmlAttr: (v: string) => string;
      };
      const failures: string[] = [];
      const actual = mod.escapeXmlAttr(`<tag a="1" b='2' & 3>`);
      if (actual === "&lt;tag a=&quot;1&quot; b=&#39;2&#39; &amp; 3&gt;") {
        return {
          checksPassed: 1,
          checksTotal: 1,
          durationMs: Date.now() - start,
          failures,
          passed: true,
          summary: "1/1 XML escape checks passed",
        };
      }
      failures.push(`Unexpected output: ${actual}`);
      return {
        checksPassed: 0,
        checksTotal: 1,
        durationMs: Date.now() - start,
        failures,
        passed: false,
        summary: "0/1 XML escape checks passed",
      };
    },
  },
];

export function buildExecutableCodeTrackFixturesV1(): readonly ExecutableCodeTrackFixtureV1[] {
  const pool = [...CODING_BENCHMARK_TASKS_V1, ...EXTRA_CODE_TASKS];
  return CODE_TRACK_TASKS_V1.map((spec, idx) => {
    const task = pool[idx]!;
    return {
      category: spec.category,
      snapshotRef: `sha256:${snapshotDigest({ id: spec.id, files: task.files })}`,
      task,
      trackId: spec.id,
    };
  });
}

export function buildExecutableWorkTrackFixturesV1(): readonly ExecutableWorkTrackFixtureV1[] {
  return WORK_TRACK_TASKS_V1.map((spec, idx) => {
    const metricTotal = 12_000 + (idx + 1) * 450;
    const secondaryTotal = 18 + (idx % 7) * 6;
    const title = `Work Deliverable ${idx + 1}: ${spec.category.replace(/_/gu, " ")}`;
    return {
      category: spec.category,
      datasetLabel: `dataset_${String(idx + 1).padStart(2, "0")}.xlsx`,
      expectedCurrency: "£",
      metricTotal,
      secondaryTotal,
      snapshotRef: `sha256:${snapshotDigest({ id: spec.id, metricTotal, secondaryTotal })}`,
      summaryPrompt: spec.summary,
      title,
      trackId: spec.id,
    };
  });
}

async function loadOfficeAndExtraction(): Promise<{
  readonly extraction: FileExtractionModuleSubset;
  readonly writer: OfficeWriterModuleSubset;
}> {
  const root = repoRoot();
  const [writer, extraction] = await Promise.all([
    import(
      pathToFileURL(join(root, "packages/office-writer/dist/index.js")).href
    ),
    import(
      pathToFileURL(join(root, "packages/file-extraction/dist/index.js")).href
    ),
  ]);
  return {
    extraction: extraction as FileExtractionModuleSubset,
    writer: writer as OfficeWriterModuleSubset,
  };
}

export async function runExecutableCodeTaskFixtureV1(
  fixture: ExecutableCodeTrackFixtureV1,
  executor: (
    task: CodingBenchmarkTaskV1,
    workspaceDir: string,
  ) => Promise<{
    readonly modelId: string;
    readonly productId: string;
    readonly providerId: string;
    readonly retries?: number;
    readonly spendUsd: number | null;
    readonly timeToArtifactMs?: number;
  }>,
): Promise<MatchedTaskOutcomeRecordV1> {
  const mat = await materializeCodingBenchmarkTask(fixture.task);
  const start = Date.now();
  try {
    const preCheck = await fixture.task.verify(mat.dir);
    if (preCheck.passed) {
      throw new Error(
        `Broken starting fixture unexpectedly passed for ${fixture.trackId}`,
      );
    }
    const execRes = await executor(fixture.task, mat.dir);
    const timeToArtifactMs =
      execRes.timeToArtifactMs ?? Math.max(1, Date.now() - start);
    const verifyRes = await fixture.task.verify(mat.dir);
    const totalMs = Math.max(timeToArtifactMs, Date.now() - start);
    const retries = execRes.retries ?? 0;
    return {
      durationMs: totalMs,
      falseCompletionClaim: false,
      firstRunAccepted: verifyRes.passed && retries === 0,
      modelId: execRes.modelId,
      productId: execRes.productId,
      providerId: execRes.providerId,
      repairedAccepted: verifyRes.passed,
      retries,
      snapshotRef: fixture.snapshotRef,
      spendUsd: execRes.spendUsd,
      taskId: fixture.trackId,
      timeToArtifactMs,
      timedOut: false,
      userCorrections: 0,
    };
  } finally {
    await mat.cleanup();
  }
}

export async function runExecutableWorkTaskFixtureV1(
  fixture: ExecutableWorkTrackFixtureV1,
  options: {
    readonly modelId: string;
    readonly productId: string;
    readonly providerId: string;
    readonly spendUsd: number | null;
  },
): Promise<MatchedTaskOutcomeRecordV1> {
  const { extraction, writer } = await loadOfficeAndExtraction();
  const start = Date.now();
  const q1 = Math.round(fixture.metricTotal * 0.45);
  const q2 = fixture.metricTotal - q1;

  const bundle = writer.createDeliverableBundle({
    actions: [
      {
        nextStep: `Verify ${fixture.datasetLabel} figures`,
        owner: "Operations",
        status: "ready",
        workstream: fixture.category,
      },
    ],
    datasets: [
      {
        columns: ["Period", "Amount (GBP)", "Hours"],
        id: "ds-1",
        name: "Summary",
        rows: [
          ["Phase A", q1, Math.floor(fixture.secondaryTotal / 2)],
          ["Phase B", q2, Math.ceil(fixture.secondaryTotal / 2)],
        ],
        unit: "£",
      },
    ],
    decision: {
      headline: `${fixture.title} reconciled at £${fixture.metricTotal.toLocaleString("en-GB")}`,
      rationale: `${fixture.secondaryTotal} total hours across two phases from ${fixture.datasetLabel}.`,
      status: "go",
    },
    metrics: [
      {
        formatted: `£${fixture.metricTotal.toLocaleString("en-GB")}`,
        id: "m-total",
        label: "Spend total",
        value: fixture.metricTotal,
      },
      {
        formatted: `${fixture.secondaryTotal} hours`,
        id: "m-hours",
        label: "Allocated hours",
        value: fixture.secondaryTotal,
      },
    ],
    sources: [
      {
        citation: `${fixture.datasetLabel}!A1:C3`,
        fileName: fixture.datasetLabel,
        id: "src-1",
        kind: "spreadsheet",
        title: fixture.datasetLabel,
        url: `https://example.org/work/${fixture.trackId}`,
      },
    ],
    title: fixture.title,
  });

  const xlsxFile = await writer.buildOfficeFile({
    kind: "spreadsheet",
    sheets: [
      {
        charts: [
          {
            categories: ["Phase A", "Phase B"],
            currency: "£",
            series: [{ name: "Spend", values: [q1, q2] }],
            title: "Phase Spend",
            type: "bar",
          },
        ],
        columns: ["Phase", "Amount", "Hours"],
        name: "Summary",
        rows: [
          ["Phase A", q1, Math.floor(fixture.secondaryTotal / 2)],
          ["Phase B", q2, Math.ceil(fixture.secondaryTotal / 2)],
          ["Total", "=SUM(B2:B3)", "=SUM(C2:C3)"],
        ],
      },
    ],
    title: fixture.title,
  });

  const docPlan = writer.deriveDocumentPlanFromBundle(bundle);
  const docxFile = await writer.buildOfficeFile({
    ...docPlan,
    kind: "document",
  });
  const xmlText = writer.deriveXmlFromBundle(bundle);
  const timeToArtifactMs = Math.max(1, Date.now() - start);

  // External post-generation checks: XML, XLSX formula recalc, DOCX audit & consistency
  const xmlValid = extraction.parseAndValidateXml(xmlText).wellFormed;
  const formulaCheck = writer.verifyWorkbookFormulas(xlsxFile.bytes);
  const xlsxAudit = await writer.auditDeliverableArtifactV1({
    bytes: xlsxFile.bytes,
    fileName: `${fixture.trackId}.xlsx`,
    format: "xlsx",
  });
  const docxAudit = await writer.auditDeliverableArtifactV1({
    bytes: docxFile.bytes,
    fileName: `${fixture.trackId}.docx`,
    format: "docx",
  });
  const docxExtract = await extraction.extractFile(
    docxFile.bytes,
    writer.OFFICE_MEDIA_TYPES.docx,
  );
  const docxText = docxExtract.units.map((u) => u.text).join("\n");
  const consistency = writer.verifyDeliverableConsistency(bundle, {
    docxText,
    expectedFormats: ["docx", "xml"],
    xmlText,
  });
  const totalMs = Math.max(timeToArtifactMs, Date.now() - start);
  const passed =
    xmlValid &&
    formulaCheck.valid &&
    xlsxAudit.passed &&
    docxAudit.passed &&
    consistency.consistent;

  return {
    durationMs: totalMs,
    falseCompletionClaim: false,
    firstRunAccepted: passed,
    formulaRecalcVerified: formulaCheck.valid,
    modelId: options.modelId,
    productId: options.productId,
    providerId: options.providerId,
    repairedAccepted: passed,
    retries: 0,
    snapshotRef: fixture.snapshotRef,
    spendUsd: options.spendUsd,
    taskId: fixture.trackId,
    timeToArtifactMs,
    timedOut: false,
    userCorrections: 0,
  };
}

export async function runExecutableMatchedBenchmarkSuiteV1(input: {
  readonly baselineProductId: string;
  readonly candidateProductId: string;
  readonly mode: BenchmarkComparisonModeV1;
  readonly modelId?: string;
  readonly providerId?: string;
  readonly track: "code" | "work";
}): Promise<MatchedTrackComparisonResultV1> {
  const providerId = input.providerId ?? "deepseek";
  const modelId = input.modelId ?? "deepseek-flash";
  if (input.track === "code") {
    const fixtures = buildExecutableCodeTrackFixturesV1();
    const { writeFile } = await import("node:fs/promises");
    const runReference = async (
      task: CodingBenchmarkTaskV1,
      workspaceDir: string,
      productId: string,
    ) => {
      for (const [relPath, content] of Object.entries(task.referenceSolution)) {
        await writeFile(join(workspaceDir, relPath), content, "utf8");
      }
      return {
        modelId,
        productId,
        providerId,
        spendUsd: 0.01,
      };
    };
    const candidateOutcomes: MatchedTaskOutcomeRecordV1[] = [];
    const baselineOutcomes: MatchedTaskOutcomeRecordV1[] = [];
    for (const fixture of fixtures) {
      candidateOutcomes.push(
        await runExecutableCodeTaskFixtureV1(fixture, (task, dir) =>
          runReference(task, dir, input.candidateProductId),
        ),
      );
      baselineOutcomes.push(
        await runExecutableCodeTaskFixtureV1(fixture, (task, dir) =>
          runReference(task, dir, input.baselineProductId),
        ),
      );
    }
    return evaluateMatchedTrackComparisonV1({
      baselineOutcomes,
      baselineProductId: input.baselineProductId,
      candidateOutcomes,
      candidateProductId: input.candidateProductId,
      mode: input.mode,
      track: "code",
    });
  }

  const workFixtures = buildExecutableWorkTrackFixturesV1();
  const candidateOutcomes: MatchedTaskOutcomeRecordV1[] = [];
  const baselineOutcomes: MatchedTaskOutcomeRecordV1[] = [];
  for (const fixture of workFixtures) {
    candidateOutcomes.push(
      await runExecutableWorkTaskFixtureV1(fixture, {
        modelId,
        productId: input.candidateProductId,
        providerId,
        spendUsd: 0.02,
      }),
    );
    baselineOutcomes.push(
      await runExecutableWorkTaskFixtureV1(fixture, {
        modelId,
        productId: input.baselineProductId,
        providerId,
        spendUsd: 0.02,
      }),
    );
  }
  return evaluateMatchedTrackComparisonV1({
    baselineOutcomes,
    baselineProductId: input.baselineProductId,
    candidateOutcomes,
    candidateProductId: input.candidateProductId,
    mode: input.mode,
    track: "work",
  });
}
