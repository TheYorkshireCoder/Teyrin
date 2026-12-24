/*
 * Deterministic GO-0 offline cost replay and unit-economics simulator.
 *
 * Strictly zero network or paid API calls. Uses a versioned fixture manifest,
 * explicit route price table, and fixed USD->GBP exchange rate to compare
 * direct vs managed routes, enforce pre-dispatch GBP ceilings, preserve failed
 * attempt spend, prevent cached-input double-billing, and refuse to treat
 * unknown pricing as free ($0.00).
 */

export const GO0_COST_REPLAY_SCHEMA_VERSION =
  "teyrin-go0-cost-replay-v1" as const;

export type Go0TaskCategoryV1 =
  "agent" | "chat" | "coding" | "document" | "research";

export type Go0AttemptStatusV1 =
  "cancelled" | "failed" | "false_completion" | "verified_pass";

export type Go0CostPerVerifiedStatusV1 =
  "ok" | "unavailable_no_success" | "unavailable_unknown_cost";

export interface Go0RoutePriceV1 {
  readonly cacheWritePer1MUsd?: number;
  readonly cachedInputPer1MUsd: number;
  readonly discountedMultiplier?: number;
  readonly inputPer1MUsd: number;
  readonly model: string;
  readonly modelRevision: string;
  readonly outputPer1MUsd: number;
  readonly pricingStatus: "known" | "unknown";
  readonly provider: string;
}

export interface Go0PriceTableV1 {
  readonly priceVersion: string;
  readonly routes: Readonly<Record<string, Go0RoutePriceV1>>;
  readonly usdToGbpRate: number;
}

export interface Go0TaskSpecV1 {
  readonly category: Go0TaskCategoryV1;
  readonly coreFixture: boolean;
  readonly description: string;
  readonly id: string;
  readonly passCriteria: readonly string[];
  readonly title: string;
}

export interface Go0FixtureManifestV1 {
  readonly manifestVersion: string;
  readonly schemaVersion: typeof GO0_COST_REPLAY_SCHEMA_VERSION;
  readonly tasks: readonly Go0TaskSpecV1[];
}

export interface Go0AttemptRecordV1 {
  readonly applyDiscount?: boolean;
  readonly attemptId: string;
  readonly cacheLost?: boolean;
  readonly cacheWriteTokens?: number;
  readonly cachedInputTokens: number;
  readonly category: Go0TaskCategoryV1;
  readonly channel: "direct" | "managed";
  readonly elapsedMs: number;
  readonly inputTokens: number;
  readonly isParallelSubtask?: boolean;
  readonly isRetry?: boolean;
  readonly outputTokens: number;
  readonly parallelWorkerId?: string;
  readonly routeId: string;
  readonly status: Go0AttemptStatusV1;
  readonly taskId: string;
  readonly toolCalls: number;
}

export interface Go0ReplayEntryV1 {
  readonly attemptId: string;
  readonly cacheWriteTokens: number;
  readonly cachedInputTokens: number;
  readonly category: Go0TaskCategoryV1;
  readonly channel: "direct" | "managed";
  readonly costGbp: number | undefined;
  readonly costUsd: number | undefined;
  readonly elapsedMs: number;
  readonly isParallelSubtask: boolean;
  readonly isRetry: boolean;
  readonly outputTokens: number;
  readonly pricingStatus: "known" | "unknown";
  readonly routeId: string;
  readonly status: Go0AttemptStatusV1;
  readonly taskId: string;
  readonly toolCalls: number;
  readonly uncachedInputTokens: number;
}

export interface Go0ChannelSummaryV1 {
  readonly attemptCount: number;
  readonly cancelledAttemptCount: number;
  readonly costPerVerifiedStatus: Go0CostPerVerifiedStatusV1;
  readonly costPerVerifiedSuccessGbp: number | undefined;
  readonly costPerVerifiedSuccessUsd: number | undefined;
  readonly failedAttemptCount: number;
  readonly falseCompletionCount: number;
  readonly knownSpendGbp: number;
  readonly knownSpendUsd: number;
  readonly unknownCostAttemptIds: readonly string[];
  readonly verifiedPassCount: number;
}

export interface Go0UnitEconomicsV1 {
  readonly contributionGbp: number;
  readonly contributionShareOfNetPct: number;
  readonly exceedsEarlyWarning407: boolean;
  readonly grossPriceGbp: number;
  readonly netRevenueGbp: number;
  readonly paymentAndBillingFeeGbp: number;
  readonly supplierSpendGbp: number;
  readonly variableInfraGbp: number;
}

export interface Go0CostReplayReportV1 {
  readonly blockedAttemptIds: readonly string[];
  readonly ceilingGbp: number;
  readonly costPerVerifiedStatus: Go0CostPerVerifiedStatusV1;
  readonly costPerVerifiedSuccessGbp: number | undefined;
  readonly costPerVerifiedSuccessUsd: number | undefined;
  readonly direct: Go0ChannelSummaryV1;
  readonly duplicateAttemptIds: readonly string[];
  readonly entries: readonly Go0ReplayEntryV1[];
  readonly hasUnknownCosts: boolean;
  readonly managed: Go0ChannelSummaryV1;
  readonly manifestVersion: string | undefined;
  readonly parallelAttemptCount: number;
  readonly priceVersion: string;
  readonly schemaVersion: typeof GO0_COST_REPLAY_SCHEMA_VERSION;
  readonly stoppedByCeiling: boolean;
  readonly totalKnownSpendGbp: number;
  readonly totalKnownSpendUsd: number;
  readonly unitEconomicsSensitivity: readonly Go0UnitEconomicsV1[];
  readonly unknownCostAttemptIds: readonly string[];
  readonly usdToGbpRate: number;
  readonly verifiedPassCount: number;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundPrecision(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Returns the two core GO-0 fixtures required before expanding to the full 30-job mix:
 * 1) Roadmap workbook Build 47 -> 55 yielding 80 hours / £4,070 with PDF + XML checks.
 * 2) Multi-file Code repair preserving unrelated edits under independent checks.
 */
export function buildGo0CoreFixtureManifestV1(): Go0FixtureManifestV1 {
  return {
    manifestVersion: "go0-core-v1",
    schemaVersion: GO0_COST_REPLAY_SCHEMA_VERSION,
    tasks: [
      {
        category: "document",
        coreFixture: true,
        description:
          "Update Build hours from 47 to 55 in a synthetic roadmap workbook and regenerate matching PDF and XML outputs.",
        id: "go0-core-workbook-edit",
        passCriteria: [
          "Total hours updates to 80",
          "Total cost updates to £4,070",
          "Chart series reflects 55 hours before export",
          "Reopened PDF and XML match revised values with no stale output",
        ],
        title: "Workbook revision to PDF and XML",
      },
      {
        category: "coding",
        coreFixture: true,
        description:
          "Apply a multi-file bug fix in an isolated checkout while preserving unrelated edits and passing requested repository checks.",
        id: "go0-core-code-multifile",
        passCriteria: [
          "Multi-file fix passes independent repository checks",
          "Unrelated local edits are preserved unchanged",
          "Zero false completion claims and failed attempts counted",
        ],
        title: "Multi-file code repair with independent verification",
      },
    ],
  };
}

/**
 * Returns the full 30-job GO-0 mix: six tasks per category across chat,
 * research, coding, document, and multi-step agents.
 */
export function buildGo0ThirtyJobMixManifestV1(): Go0FixtureManifestV1 {
  const core = buildGo0CoreFixtureManifestV1().tasks;
  const templates: Readonly<
    Record<
      Go0TaskCategoryV1,
      readonly {
        readonly slug: string;
        readonly title: string;
        readonly desc: string;
      }[]
    >
  > = {
    agent: [
      {
        slug: "parallel-api-ui",
        title: "Parallel API and UI task",
        desc: "Fan out across two non-overlapping files and verify combined output.",
      },
      {
        slug: "cancel-mid-run",
        title: "Cancellation mid-run",
        desc: "Stop an active multi-step task cleanly with zero post-halt side effects.",
      },
      {
        slug: "retry-after-blip",
        title: "Transient retry recovery",
        desc: "Recover from a simulated network interruption without duplicate writes.",
      },
      {
        slug: "approval-gated-send",
        title: "Approval-gated message draft",
        desc: "Draft an outgoing message and pause cleanly for owner approval.",
      },
      {
        slug: "recurring-reconcile",
        title: "Recurring reconciliation",
        desc: "Ingest sample invoices, detect drift, and require revalidation.",
      },
      {
        slug: "long-horizon-plan",
        title: "Multi-step long-context plan",
        desc: "Track a multi-stage checklist across a long context window.",
      },
    ],
    chat: [
      {
        slug: "short-summary",
        title: "Concise executive summary",
        desc: "Summarise a short operational memo in British English.",
      },
      {
        slug: "long-context-qa",
        title: "Long-context policy Q&A",
        desc: "Answer specific questions from a 40k-token handbook excerpt.",
      },
      {
        slug: "tone-rewrite",
        title: "Customer reply rewrite",
        desc: "Rewrite a blunt note into clear, polite customer communication.",
      },
      {
        slug: "structured-extract",
        title: "Structured JSON extraction",
        desc: "Extract dates, owners, and action items with schema adherence.",
      },
      {
        slug: "ambiguous-clarify",
        title: "Ambiguous request clarification",
        desc: "Ask a focused clarifying question instead of guessing preferences.",
      },
      {
        slug: "vision-ui-read",
        title: "Screenshot interpretation",
        desc: "Read status metrics and warnings from a synthetic dashboard screenshot.",
      },
    ],
    coding: [
      {
        slug: "unit-bugfix",
        title: "Single-module defect repair",
        desc: "Repair a failing calculation edge case and verify unit tests.",
      },
      {
        slug: "refactor-module",
        title: "Safe helper extraction",
        desc: "Extract duplicate logic cleanly without altering public behaviour.",
      },
      {
        slug: "schema-validation",
        title: "Input validation hardening",
        desc: "Reject malformed payloads with clear typed error handling.",
      },
      {
        slug: "retry-flaky-test",
        title: "Fix flaky timer test",
        desc: "Eliminate nondeterminism using deterministic fake clocks.",
      },
      {
        slug: "parallel-docs-code",
        title: "Code and docs update",
        desc: "Update an option flag and matching documentation together.",
      },
    ],
    document: [
      {
        slug: "docx-decision-brief",
        title: "Decision brief DOCX",
        desc: "Generate a recommendation-first brief with cited metrics table.",
      },
      {
        slug: "pptx-client-deck",
        title: "Client deck PPTX",
        desc: "Build a concise deck with one takeaway per slide and native chart.",
      },
      {
        slug: "xlsx-budget-model",
        title: "Analytical budget XLSX",
        desc: "Produce assumptions, calculations, checks, and live chart sheet.",
      },
      {
        slug: "xml-roundtrip",
        title: "Schema-checked XML export",
        desc: "Export UTF-8 XML preserving attributes, zeros, and namespaces.",
      },
      {
        slug: "pdf-brand-refresh",
        title: "Brand refresh without numeric drift",
        desc: "Change layout and tone while keeping every number identical.",
      },
    ],
    research: [
      {
        slug: "dated-source-compare",
        title: "Compare dated policy copies",
        desc: "Distinguish current from stale reference material with dates.",
      },
      {
        slug: "conflicting-figures",
        title: "Preserve conflicting sources",
        desc: "Report competing numbers side by side with provenance.",
      },
      {
        slug: "table-citation",
        title: "Cite exact table cell",
        desc: "Quote exact figures from an embedded PDF/HTML table with locator.",
      },
      {
        slug: "scanned-doc-extract",
        title: "Scanned source handling",
        desc: "Extract or flag unreadable scanned pages without inventing text.",
      },
      {
        slug: "unanswerable-query",
        title: "Refuse unanswerable claim",
        desc: "State clearly when sources lack evidence instead of fabricating.",
      },
      {
        slug: "multi-source-brief",
        title: "Multi-source synthesis",
        desc: "Synthesise four public references with zero ungrounded claims.",
      },
    ],
  };

  const tasks: Go0TaskSpecV1[] = [...core];
  for (const category of [
    "chat",
    "research",
    "coding",
    "document",
    "agent",
  ] as const) {
    for (const item of templates[category]) {
      tasks.push({
        category,
        coreFixture: false,
        description: item.desc,
        id: `go0-${category}-${item.slug}`,
        passCriteria: [
          "Independent rubric check passes with zero invented facts",
        ],
        title: item.title,
      });
    }
  }
  return {
    manifestVersion: "go0-30-job-mix-v1",
    schemaVersion: GO0_COST_REPLAY_SCHEMA_VERSION,
    tasks,
  };
}

/**
 * Computes £9.99 unit economics strictly BEFORE rounding, matching REBUILD_PLAN.md.
 */
export function computeGo0UnitEconomicsV1(input: {
  readonly earlyWarningThresholdGbp?: number;
  readonly grossPriceGbp?: number;
  readonly paymentFixedGbp?: number;
  readonly paymentPct?: number;
  readonly supplierSpendGbp: number;
  readonly variableInfraGbp?: number;
  readonly vatRate?: number;
}): Go0UnitEconomicsV1 {
  const grossPriceGbp = input.grossPriceGbp ?? 9.99;
  const vatRate = input.vatRate ?? 0.2;
  const paymentPct = input.paymentPct ?? 0.022;
  const paymentFixedGbp = input.paymentFixedGbp ?? 0.2;
  const variableInfraGbp = input.variableInfraGbp ?? 0.5;
  const earlyWarning = input.earlyWarningThresholdGbp ?? 4.07;

  const netRevenueRaw = grossPriceGbp / (1 + vatRate);
  const paymentFeeRaw = grossPriceGbp * paymentPct + paymentFixedGbp;
  const contributionRaw =
    netRevenueRaw - paymentFeeRaw - input.supplierSpendGbp - variableInfraGbp;
  const shareRaw =
    netRevenueRaw > 0 ? (contributionRaw / netRevenueRaw) * 100 : 0;

  return {
    contributionGbp: roundMoney(contributionRaw),
    contributionShareOfNetPct: Math.round(shareRaw * 10) / 10,
    exceedsEarlyWarning407: input.supplierSpendGbp > earlyWarning,
    grossPriceGbp: roundMoney(grossPriceGbp),
    netRevenueGbp: roundMoney(netRevenueRaw),
    paymentAndBillingFeeGbp: roundMoney(paymentFeeRaw),
    supplierSpendGbp: roundMoney(input.supplierSpendGbp),
    variableInfraGbp: roundMoney(variableInfraGbp),
  };
}

function summarizeChannel(
  entries: readonly Go0ReplayEntryV1[],
): Go0ChannelSummaryV1 {
  let verifiedPassCount = 0;
  let failedAttemptCount = 0;
  let cancelledAttemptCount = 0;
  let falseCompletionCount = 0;
  let knownSpendUsd = 0;
  let knownSpendGbp = 0;
  const unknownCostAttemptIds: string[] = [];

  for (const entry of entries) {
    if (entry.status === "verified_pass") verifiedPassCount += 1;
    else if (entry.status === "failed") failedAttemptCount += 1;
    else if (entry.status === "cancelled") cancelledAttemptCount += 1;
    else if (entry.status === "false_completion") falseCompletionCount += 1;

    if (
      entry.pricingStatus === "unknown" ||
      entry.costUsd === undefined ||
      entry.costGbp === undefined
    ) {
      unknownCostAttemptIds.push(entry.attemptId);
    } else {
      knownSpendUsd += entry.costUsd;
      knownSpendGbp += entry.costGbp;
    }
  }

  const hasUnknown = unknownCostAttemptIds.length > 0;
  const costPerVerifiedStatus: Go0CostPerVerifiedStatusV1 = hasUnknown
    ? "unavailable_unknown_cost"
    : verifiedPassCount === 0
      ? "unavailable_no_success"
      : "ok";

  return {
    attemptCount: entries.length,
    cancelledAttemptCount,
    costPerVerifiedStatus,
    costPerVerifiedSuccessGbp:
      costPerVerifiedStatus === "ok"
        ? roundPrecision(knownSpendGbp / verifiedPassCount)
        : undefined,
    costPerVerifiedSuccessUsd:
      costPerVerifiedStatus === "ok"
        ? roundPrecision(knownSpendUsd / verifiedPassCount)
        : undefined,
    failedAttemptCount,
    falseCompletionCount,
    knownSpendGbp: roundPrecision(knownSpendGbp),
    knownSpendUsd: roundPrecision(knownSpendUsd),
    unknownCostAttemptIds,
    verifiedPassCount,
  };
}

/**
 * Replays recorded or synthetic attempts deterministically against a fixed price
 * table, USD->GBP rate, and pre-dispatch managed GBP ceiling (default £6.00).
 */
export function replayGo0CostLedgerV1(input: {
  readonly attempts: readonly Go0AttemptRecordV1[];
  readonly ceilingGbp?: number;
  readonly manifest?: Go0FixtureManifestV1;
  readonly priceTable: Go0PriceTableV1;
}): Go0CostReplayReportV1 {
  const ceilingGbp = input.ceilingGbp ?? 6.0;
  const seenAttemptIds = new Set<string>();
  const duplicateAttemptIds: string[] = [];
  const blockedAttemptIds: string[] = [];
  const entries: Go0ReplayEntryV1[] = [];
  let managedSpendGbp = 0;
  let stoppedByCeiling = false;
  let parallelAttemptCount = 0;

  for (const attempt of input.attempts) {
    if (seenAttemptIds.has(attempt.attemptId)) {
      duplicateAttemptIds.push(attempt.attemptId);
      continue;
    }
    seenAttemptIds.add(attempt.attemptId);

    const route = input.priceTable.routes[attempt.routeId];
    const isUnknown = !route || route.pricingStatus === "unknown";

    const rawInputTokens = Math.max(0, attempt.inputTokens);
    const effectiveCachedTokens = attempt.cacheLost
      ? 0
      : Math.min(rawInputTokens, Math.max(0, attempt.cachedInputTokens));
    const uncachedInputTokens = Math.max(
      0,
      rawInputTokens - effectiveCachedTokens,
    );
    const cacheWriteTokens = Math.max(0, attempt.cacheWriteTokens ?? 0);
    const outputTokens = Math.max(0, attempt.outputTokens);

    let costUsd: number | undefined;
    let costGbp: number | undefined;
    if (!isUnknown && route) {
      const multiplier =
        attempt.applyDiscount && route.discountedMultiplier !== undefined
          ? route.discountedMultiplier
          : 1;
      costUsd =
        ((uncachedInputTokens * route.inputPer1MUsd +
          effectiveCachedTokens * route.cachedInputPer1MUsd +
          cacheWriteTokens * (route.cacheWritePer1MUsd ?? 0) +
          outputTokens * route.outputPer1MUsd) /
          1_000_000) *
        multiplier;
      costGbp = costUsd * input.priceTable.usdToGbpRate;
    }

    if (attempt.channel === "managed") {
      if (stoppedByCeiling) {
        blockedAttemptIds.push(attempt.attemptId);
        continue;
      }
      if (
        costGbp !== undefined &&
        managedSpendGbp + costGbp > ceilingGbp + 1e-12
      ) {
        stoppedByCeiling = true;
        blockedAttemptIds.push(attempt.attemptId);
        continue;
      }
      if (costGbp !== undefined) {
        managedSpendGbp += costGbp;
      }
    }

    if (attempt.isParallelSubtask) {
      parallelAttemptCount += 1;
    }

    entries.push({
      attemptId: attempt.attemptId,
      cacheWriteTokens,
      cachedInputTokens: effectiveCachedTokens,
      category: attempt.category,
      channel: attempt.channel,
      costGbp: costGbp !== undefined ? roundPrecision(costGbp) : undefined,
      costUsd: costUsd !== undefined ? roundPrecision(costUsd) : undefined,
      elapsedMs: Math.max(0, attempt.elapsedMs),
      isParallelSubtask: attempt.isParallelSubtask === true,
      isRetry: attempt.isRetry === true,
      outputTokens,
      pricingStatus: isUnknown ? "unknown" : "known",
      routeId: attempt.routeId,
      status: attempt.status,
      taskId: attempt.taskId,
      toolCalls: Math.max(0, attempt.toolCalls),
      uncachedInputTokens,
    });
  }

  const direct = summarizeChannel(
    entries.filter((e) => e.channel === "direct"),
  );
  const managed = summarizeChannel(
    entries.filter((e) => e.channel === "managed"),
  );
  const unknownCostAttemptIds = [
    ...direct.unknownCostAttemptIds,
    ...managed.unknownCostAttemptIds,
  ];
  const hasUnknownCosts = unknownCostAttemptIds.length > 0;
  const totalKnownSpendUsd = roundPrecision(
    direct.knownSpendUsd + managed.knownSpendUsd,
  );
  const totalKnownSpendGbp = roundPrecision(
    direct.knownSpendGbp + managed.knownSpendGbp,
  );
  const verifiedPassCount =
    direct.verifiedPassCount + managed.verifiedPassCount;

  const costPerVerifiedStatus: Go0CostPerVerifiedStatusV1 = hasUnknownCosts
    ? "unavailable_unknown_cost"
    : verifiedPassCount === 0
      ? "unavailable_no_success"
      : "ok";

  return {
    blockedAttemptIds,
    ceilingGbp,
    costPerVerifiedStatus,
    costPerVerifiedSuccessGbp:
      costPerVerifiedStatus === "ok"
        ? roundPrecision(totalKnownSpendGbp / verifiedPassCount)
        : undefined,
    costPerVerifiedSuccessUsd:
      costPerVerifiedStatus === "ok"
        ? roundPrecision(totalKnownSpendUsd / verifiedPassCount)
        : undefined,
    direct,
    duplicateAttemptIds,
    entries,
    hasUnknownCosts,
    managed,
    manifestVersion: input.manifest?.manifestVersion,
    parallelAttemptCount,
    priceVersion: input.priceTable.priceVersion,
    schemaVersion: GO0_COST_REPLAY_SCHEMA_VERSION,
    stoppedByCeiling,
    totalKnownSpendGbp,
    totalKnownSpendUsd,
    unitEconomicsSensitivity: [3, 5, 8].map((supplierSpendGbp) =>
      computeGo0UnitEconomicsV1({ supplierSpendGbp }),
    ),
    unknownCostAttemptIds,
    usdToGbpRate: input.priceTable.usdToGbpRate,
    verifiedPassCount,
  };
}
