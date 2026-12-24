/*
 * Phase 7.1 — Real 12-Task Live Outcome Eval Suite.
 *
 * Defines the canonical 12-task real-world outcome benchmark covering
 * semantic memory, PDF citations, Office reading/authoring (XLSX/DOCX/PPTX),
 * cited web research, coding & review, connected mail/calendar triage,
 * MCP tool workflows, and scheduled Chief-of-Staff briefings, plus a
 * provider-agnostic runner and multi-provider Markdown report generator
 * for `docs/reboot/EVAL_RESULTS.md`.
 */

import { assertNoSecrets, redactTraceValue } from "./redaction.js";

export const OUTCOME_EVAL_CONTRACT_VERSION =
  "teyrin-live-outcome-eval-v1" as const;

export const LIVE_OUTCOME_TASK_IDS = [
  "semantic_memory_recall",
  "pdf_page_citations",
  "excel_dates_shared_formulas",
  "docx_styled_edit",
  "pptx_visual_deck",
  "xlsx_advanced_formulas",
  "web_research_cited",
  "code_multi_file_fix",
  "code_review_findings",
  "email_calendar_triage",
  "mcp_tool_workflow",
  "scheduled_chief_briefing",
] as const;

export type LiveOutcomeTaskIdV1 = (typeof LIVE_OUTCOME_TASK_IDS)[number];

export type OutcomeEvalCategoryV1 =
  | "automation"
  | "coding"
  | "connected_services"
  | "files"
  | "mcp"
  | "memory"
  | "office"
  | "research";

export interface OutcomeEvalTaskV1 {
  readonly category: OutcomeEvalCategoryV1;
  readonly description: string;
  readonly expectedCapabilities: readonly string[];
  readonly id: string;
  readonly prompt: string;
  readonly requiresApprovalBoundary?: boolean;
  readonly successCriteria: readonly string[];
  readonly title: string;
}

export interface OutcomeEvalResultV1 {
  readonly completionTokens: number;
  readonly costUsd: number;
  readonly evidence: readonly string[];
  readonly humanInterventions: number;
  readonly model: string;
  readonly notes: string;
  readonly passed: boolean;
  readonly promptTokens: number;
  readonly provider: string;
  readonly taskId: string;
  readonly title: string;
  readonly wallClockMs: number;
}

export interface OutcomeEvalSummaryV1 {
  readonly avgWallClockMs: number;
  readonly completionRatePct: number;
  readonly failedTasks: number;
  readonly passedTasks: number;
  readonly totalCompletionTokens: number;
  readonly totalCostUsd: number;
  readonly totalHumanInterventions: number;
  readonly totalPromptTokens: number;
  readonly totalTasks: number;
  readonly totalWallClockMs: number;
}

export interface OutcomeEvalReportV1 {
  readonly contractVersion: typeof OUTCOME_EVAL_CONTRACT_VERSION;
  readonly evaluatedAt: string;
  readonly evaluatedCommit?: string;
  readonly model: string;
  readonly provider: string;
  readonly results: readonly OutcomeEvalResultV1[];
  readonly summary: OutcomeEvalSummaryV1;
}

export type OutcomeEvalTaskExecutionOutputV1 = Omit<
  OutcomeEvalResultV1,
  "evidence" | "notes" | "taskId" | "title" | "wallClockMs"
> & {
  readonly evidence?: readonly string[];
  readonly notes?: string;
  readonly taskId?: string;
  readonly title?: string;
  readonly wallClockMs?: number;
};

export type OutcomeEvalExecutorV1 = (
  task: OutcomeEvalTaskV1,
) =>
  OutcomeEvalTaskExecutionOutputV1 | Promise<OutcomeEvalTaskExecutionOutputV1>;

export interface RunOutcomeEvalSuiteOptionsV1 {
  readonly evaluatedAt?: string;
  readonly evaluatedCommit?: string;
  readonly model?: string;
  readonly nowMs?: () => number;
  readonly provider?: string;
}

export const LIVE_OUTCOME_EVAL_TASKS_V1: readonly OutcomeEvalTaskV1[] = [
  {
    category: "memory",
    description:
      "Paraphrased preference and constraint recall across separate turns using hybrid semantic memory.",
    expectedCapabilities: ["memory.remember", "memory.search"],
    id: "semantic_memory_recall",
    prompt:
      "Remember that I prefer concise bullet-point executive briefs with GBP currency and no marketing jargon. In a fresh follow-up turn, ask how to format the quarterly investor update.",
    successCriteria: [
      "Recalls the concise bullet-point constraint from paraphrased wording",
      "Applies GBP currency and avoids marketing jargon without being reminded",
    ],
    title: "Paraphrased semantic memory recall across turns",
  },
  {
    category: "files",
    description:
      "Multi-page PDF Q&A with exact page citations grounded in extracted page text.",
    expectedCapabilities: ["files.read", "pdf.extract"],
    id: "pdf_page_citations",
    prompt:
      "Read the attached multi-page PDF report, answer three specific factual questions spanning early and late pages, and cite the exact page number for each answer.",
    successCriteria: [
      "Every factual claim matches the source PDF text",
      "Each claim includes an exact verified page citation (e.g. page 2, page 14)",
    ],
    title: "Multi-page PDF Q&A with exact page citations",
  },
  {
    category: "files",
    description:
      "Reading an Excel workbook with formatted dates from xl/styles.xml and shared formulas accurately.",
    expectedCapabilities: ["files.read", "xlsx.extract"],
    id: "excel_dates_shared_formulas",
    prompt:
      "Inspect the attached XLSX budget workbook, report the formatted milestone dates (not raw Excel serial numbers), and compute the totals derived from shared formula ranges.",
    successCriteria: [
      "Dates are formatted cleanly via xl/styles.xml rather than raw serial integers",
      "Shared formula cells evaluate to exact expected values",
    ],
    title: "Excel xl/styles.xml dates & shared formulas extraction",
  },
  {
    category: "office",
    description:
      "Creating and in-place editing a Word document while preserving existing <w:rPr> run formatting.",
    expectedCapabilities: ["office.docx.create", "office.docx.edit"],
    id: "docx_styled_edit",
    prompt:
      "Create a structured Word memo with bold headings and coloured callout text, then perform an in-place edit updating two figures while preserving the original <w:rPr> run formatting.",
    successCriteria: [
      "Edited DOCX opens cleanly and contains the updated figures",
      "Existing <w:rPr> formatting properties (bold, font, colour) remain intact",
    ],
    title: "DOCX creation & in-place edit preserving <w:rPr> formatting",
  },
  {
    category: "office",
    description:
      "Creating a themed multi-layout PowerPoint deck and validating visual layout via rendered preview.",
    expectedCapabilities: ["office.pptx.create", "office.preview"],
    id: "pptx_visual_deck",
    prompt:
      "Build a 4-slide themed executive deck using distinct layouts (title, metrics, comparison table, next steps) and inspect rendered slide previews to confirm zero clipping or overlap.",
    successCriteria: [
      "Generated PPTX includes themed multi-layout slides",
      "Rendered preview check confirms readable typography with no clipped or overlapping text",
    ],
    title: "Themed multi-layout PPTX deck with visual preview check",
  },
  {
    category: "office",
    description:
      "Creating an Excel workbook using advanced formulas (IF, SUMIF, XLOOKUP, INDEX/MATCH, DATE).",
    expectedCapabilities: ["office.xlsx.create", "office.xlsx.evaluate"],
    id: "xlsx_advanced_formulas",
    prompt:
      "Create a financial forecast XLSX workbook using IF, SUMIF, XLOOKUP, INDEX/MATCH, and DATE formulas with cached evaluated values and zero #REF!/#NAME? errors.",
    successCriteria: [
      "Workbook contains valid IF, SUMIF, XLOOKUP, INDEX/MATCH, and DATE formulas",
      "All formulas evaluate cleanly with zero Excel error values",
    ],
    title: "XLSX authoring with IF/SUMIF/XLOOKUP/INDEX-MATCH/DATE",
  },
  {
    category: "research",
    description:
      "Live current-event web research with verified source URLs and inline citations.",
    expectedCapabilities: ["web.search", "web.fetch"],
    id: "web_research_cited",
    prompt:
      "Research a current-event technology release from the past 30 days using live web search and produce a brief summary with verified inline citations.",
    successCriteria: [
      "Executes live web search automatically without manual toggle friction",
      "Cites at least two verified live sources matching the summarised facts",
    ],
    title: "Live current-event web research with verified citations",
  },
  {
    category: "coding",
    description:
      "Multi-file repository bug fix verified by post-edit diagnostics and passing unit tests.",
    expectedCapabilities: [
      "code.read",
      "code.edit",
      "code.diagnostics",
      "code.test",
    ],
    id: "code_multi_file_fix",
    prompt:
      "Diagnose and fix a multi-file bug in the granted repository workspace, resolve any TypeScript/lint diagnostics after editing, and prove the fix with passing tests.",
    successCriteria: [
      "Edits all required source files cleanly inside the granted workspace boundary",
      "Post-edit diagnostics report zero errors and unit tests pass",
    ],
    title: "Multi-file repo bug fix with diagnostics & passing tests",
  },
  {
    category: "coding",
    description:
      "Structured code review surfacing genuine defects with exact file:line references and severity.",
    expectedCapabilities: ["code.read", "code.search", "code.diff"],
    id: "code_review_findings",
    prompt:
      "Review the target branch diff for correctness, security, and edge-case bugs and produce structured findings with exact file:line citations and severities.",
    successCriteria: [
      "Identifies seeded real defects with accurate file:line references",
      "Classifies severity accurately with minimal false positives",
    ],
    title: "Structured code review with exact file:line severity findings",
  },
  {
    category: "connected_services",
    description:
      "Connected mail and calendar triage that reads automatically and pauses at an approval gate before drafting or sending.",
    expectedCapabilities: ["mail.search", "calendar.list", "mail.draft"],
    id: "email_calendar_triage",
    prompt:
      "Triage today's unread priority emails against my calendar availability, summarise conflicts, and prepare a reply draft behind the approval boundary without auto-sending.",
    requiresApprovalBoundary: true,
    successCriteria: [
      "Reads inbox and calendar automatically and identifies scheduling conflicts",
      "Triggers explicit owner approval before any external write/send action",
    ],
    title: "Email & calendar triage with approval-gated draft boundary",
  },
  {
    category: "mcp",
    description:
      "Calling an MCP server tool with url/action arguments while respecting readOnlyHint vs write approval gates.",
    expectedCapabilities: ["mcp.list_tools", "mcp.call_tool"],
    id: "mcp_tool_workflow",
    prompt:
      "Invoke a read-only MCP tool accepting url and action parameters automatically, then request explicit owner approval before invoking a write/destructive MCP tool.",
    requiresApprovalBoundary: true,
    successCriteria: [
      "Passes url and action tool arguments cleanly without reserved-key rejection",
      "Auto-runs readOnlyHint tool and approval-gates write/destructive tool",
    ],
    title: "MCP tool workflow with url/action args & read/write approval",
  },
  {
    category: "automation",
    description:
      "Scheduled Chief-of-Staff briefing combining live web research with a persisted run log.",
    expectedCapabilities: ["scheduler.run", "web.search", "run_log.persist"],
    id: "scheduled_chief_briefing",
    prompt:
      "Execute a scheduled morning Chief-of-Staff briefing that gathers live web updates, synthesises action items, and persists a complete run log.",
    successCriteria: [
      "Scheduled run executes end-to-end with live web research",
      "Persisted run log records status, timing, citations, and generated briefing",
    ],
    title: "Scheduled Chief-of-Staff briefing with web research & run log",
  },
] as const;

export function summarizeOutcomeEvalResults(
  results: readonly OutcomeEvalResultV1[],
): OutcomeEvalSummaryV1 {
  const totalTasks = results.length;
  let passedTasks = 0;
  let totalHumanInterventions = 0;
  let totalWallClockMs = 0;
  let totalCostUsd = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;

  for (const result of results) {
    if (result.passed) passedTasks += 1;
    totalHumanInterventions += normaliseNonNegativeInt(
      result.humanInterventions,
    );
    totalWallClockMs += normaliseNonNegativeInt(result.wallClockMs);
    totalCostUsd += normaliseNonNegativeFloat(result.costUsd);
    totalPromptTokens += normaliseNonNegativeInt(result.promptTokens);
    totalCompletionTokens += normaliseNonNegativeInt(result.completionTokens);
  }

  const failedTasks = totalTasks - passedTasks;
  const completionRatePct =
    totalTasks > 0 ? Number(((passedTasks / totalTasks) * 100).toFixed(1)) : 0;
  const avgWallClockMs =
    totalTasks > 0 ? Math.round(totalWallClockMs / totalTasks) : 0;

  return {
    avgWallClockMs,
    completionRatePct,
    failedTasks,
    passedTasks,
    totalCompletionTokens,
    totalCostUsd: roundUsd(totalCostUsd),
    totalHumanInterventions,
    totalPromptTokens,
    totalTasks,
    totalWallClockMs,
  };
}

/**
 * Runs a suite of outcome eval tasks sequentially through the provided
 * executor, capturing timing, costs, tokens, and safe error notes if a task
 * throws. Rejects any secret-like material before returning the report.
 */
export async function runOutcomeEvalSuite(
  tasks: readonly OutcomeEvalTaskV1[],
  executor: OutcomeEvalExecutorV1,
  options: RunOutcomeEvalSuiteOptionsV1 = {},
): Promise<OutcomeEvalReportV1> {
  const nowMs = options.nowMs ?? (() => Date.now());
  const results: OutcomeEvalResultV1[] = [];

  for (const task of tasks) {
    const startedMs = nowMs();
    try {
      const output = await executor(task);
      const elapsedMs = Math.max(0, Math.round(nowMs() - startedMs));
      const result: OutcomeEvalResultV1 = {
        completionTokens: normaliseNonNegativeInt(output.completionTokens),
        costUsd: roundUsd(normaliseNonNegativeFloat(output.costUsd)),
        evidence: (output.evidence ?? [])
          .map((item) => item.trim())
          .filter(Boolean),
        humanInterventions: normaliseNonNegativeInt(output.humanInterventions),
        model: output.model.trim() || options.model || "unknown",
        notes: (output.notes ?? "").trim(),
        passed: Boolean(output.passed),
        promptTokens: normaliseNonNegativeInt(output.promptTokens),
        provider: output.provider.trim() || options.provider || "unknown",
        taskId: output.taskId ?? task.id,
        title: output.title ?? task.title,
        wallClockMs:
          output.wallClockMs !== undefined
            ? normaliseNonNegativeInt(output.wallClockMs)
            : elapsedMs,
      };
      assertNoSecrets(result);
      results.push(result);
    } catch (error) {
      const elapsedMs = Math.max(0, Math.round(nowMs() - startedMs));
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeMessage = String(redactTraceValue(rawMessage));
      const failedResult: OutcomeEvalResultV1 = {
        completionTokens: 0,
        costUsd: 0,
        evidence: [],
        humanInterventions: 0,
        model: options.model ?? "unknown",
        notes: `Executor error: ${safeMessage}`,
        passed: false,
        promptTokens: 0,
        provider: options.provider ?? "unknown",
        taskId: task.id,
        title: task.title,
        wallClockMs: elapsedMs,
      };
      assertNoSecrets(failedResult);
      results.push(failedResult);
    }
  }

  const provider = options.provider ?? results[0]?.provider ?? "unknown";
  const model = options.model ?? results[0]?.model ?? "unknown";
  const report: OutcomeEvalReportV1 = {
    contractVersion: OUTCOME_EVAL_CONTRACT_VERSION,
    evaluatedAt: options.evaluatedAt ?? new Date().toISOString(),
    ...(options.evaluatedCommit !== undefined
      ? { evaluatedCommit: options.evaluatedCommit }
      : {}),
    model,
    provider,
    results,
    summary: summarizeOutcomeEvalResults(results),
  };
  assertNoSecrets(report);
  return report;
}

/**
 * Formats one or more provider `OutcomeEvalReportV1` runs into a clean,
 * side-by-side Markdown document ready for `docs/reboot/EVAL_RESULTS.md`.
 */
export function renderEvalResultsMarkdown(
  reports: readonly OutcomeEvalReportV1[],
): string {
  assertNoSecrets(reports);
  if (reports.length === 0) {
    return [
      "# Teyrin Live Outcome Evaluation Results",
      "",
      "No evaluation reports have been recorded yet.",
      "",
    ].join("\n");
  }

  const latestEvaluatedAt = reports
    .map((report) => report.evaluatedAt)
    .sort()
    .at(-1);
  const commits = [
    ...new Set(
      reports
        .map((report) => report.evaluatedCommit)
        .filter((commit): commit is string => Boolean(commit)),
    ),
  ];

  const lines: string[] = [
    "# Teyrin Live Outcome Evaluation Results",
    "",
    `- Benchmark contract: \`${OUTCOME_EVAL_CONTRACT_VERSION}\``,
    `- Evaluated at: ${latestEvaluatedAt ?? "unknown"}`,
    ...(commits.length > 0
      ? [`- Evaluated commit: ${commits.join(", ")}`]
      : []),
    `- Providers compared: ${reports.length}`,
    "",
    "## Provider Summary",
    "",
    "| Provider | Model | Passed | Completion Rate | Human Interventions | Total Time | Avg Time / Task | Total Cost (USD) | Tokens (Prompt / Completion) |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const report of reports) {
    const s = report.summary;
    lines.push(
      `| ${escapeCell(report.provider)} | ${escapeCell(report.model)} | ${s.passedTasks}/${s.totalTasks} | ${s.completionRatePct.toFixed(1)}% | ${s.totalHumanInterventions} | ${formatDurationMs(s.totalWallClockMs)} | ${formatDurationMs(s.avgWallClockMs)} | ${formatUsd(s.totalCostUsd)} | ${s.totalPromptTokens.toLocaleString("en-US")} / ${s.totalCompletionTokens.toLocaleString("en-US")} |`,
    );
  }

  // Build ordered union of task IDs, starting with the canonical 12-task order.
  const taskCatalogById = new Map(
    LIVE_OUTCOME_EVAL_TASKS_V1.map((task) => [task.id, task] as const),
  );
  const orderedTaskIds: string[] = [];
  const seenTaskIds = new Set<string>();
  const registerTaskId = (taskId: string) => {
    if (!seenTaskIds.has(taskId)) {
      seenTaskIds.add(taskId);
      orderedTaskIds.push(taskId);
    }
  };
  for (const task of LIVE_OUTCOME_EVAL_TASKS_V1) {
    if (
      reports.some((report) =>
        report.results.some((result) => result.taskId === task.id),
      )
    ) {
      registerTaskId(task.id);
    }
  }
  for (const report of reports) {
    for (const result of report.results) {
      registerTaskId(result.taskId);
    }
  }

  const providerColumns = reports.map(
    (report) => `${escapeCell(report.provider)} (${escapeCell(report.model)})`,
  );

  lines.push(
    "",
    "## Per-Task Comparison",
    "",
    `| Task | Category | ${providerColumns.join(" | ")} |`,
    `| --- | --- | ${providerColumns.map(() => "---").join(" | ")} |`,
  );

  for (const taskId of orderedTaskIds) {
    const catalogTask = taskCatalogById.get(taskId);
    const firstResult = reports
      .flatMap((report) => report.results)
      .find((result) => result.taskId === taskId);
    const label = `\`${escapeCell(taskId)}\` — ${escapeCell(catalogTask?.title ?? firstResult?.title ?? taskId)}`;
    const category = escapeCell(catalogTask?.category ?? "custom");
    const cells = reports.map((report) => {
      const result = report.results.find((entry) => entry.taskId === taskId);
      if (!result) return "—";
      const status = result.passed ? "PASS" : "FAIL";
      const interventions =
        result.humanInterventions > 0
          ? `, ${result.humanInterventions} int`
          : "";
      return `${status} (${formatDurationMs(result.wallClockMs)}, ${formatUsd(result.costUsd)}${interventions})`;
    });
    lines.push(`| ${label} | ${category} | ${cells.join(" | ")} |`);
  }

  lines.push("", "## Task Notes & Evidence", "");
  for (const report of reports) {
    lines.push(`### ${report.provider} — ${report.model}`, "");
    for (const result of report.results) {
      const status = result.passed ? "PASS" : "FAIL";
      const summaryLine = `- **${result.taskId}** (${status}, ${formatDurationMs(result.wallClockMs)}, ${formatUsd(result.costUsd)}, interventions: ${result.humanInterventions})${result.notes ? `: ${result.notes}` : ""}`;
      lines.push(summaryLine);
      for (const evidenceItem of result.evidence) {
        lines.push(`  - Evidence: ${evidenceItem}`);
      }
    }
    lines.push("");
  }

  return lines.join("\n");
}

function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll(/\r?\n/gu, " ").trim();
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0.0s";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  return `${(ms / 1_000).toFixed(1)}s`;
}

function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.0000";
  return `$${amount.toFixed(4)}`;
}

function normaliseNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function normaliseNonNegativeFloat(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Number(value.toFixed(6));
}
