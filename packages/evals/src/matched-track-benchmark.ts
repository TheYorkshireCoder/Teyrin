/*
 * Thirty-Task Matched Dual-Track Benchmark Harness (Phase 5 / Design Review Page 17).
 *
 * Defines 30 matched Code tasks (against OpenCode, Claude Code, Codex) and
 * 30 matched Work tasks (against OpenCowork, Claude Cowork), comparing matched
 * runs separately under `shared_model` and `product_defaults`, reporting
 * first-run success separately from repaired outcomes, preserving unknown spend
 * honestly, aggregating blinded reviewer rubrics, and publishing ties &
 * uncertainty rather than noisy claims.
 */

export const MATCHED_TRACK_BENCHMARK_VERSION =
  "teyrin-matched-track-benchmark-v1" as const;

export type BenchmarkTrackKindV1 = "code" | "work";
export type BenchmarkComparisonModeV1 = "product_defaults" | "shared_model";
export type BenchmarkVerdictV1 = "inconclusive" | "loss" | "tie" | "win";

export const CODE_COMPARISON_PRODUCTS_V1 = [
  "teyrin",
  "opencode",
  "claude_code",
  "codex",
] as const;

export const WORK_COMPARISON_PRODUCTS_V1 = [
  "teyrin",
  "opencowork",
  "claude_cowork",
] as const;

export interface MatchedTrackTaskSpecV1 {
  readonly budgetUsd: number;
  readonly category: string;
  readonly id: string;
  readonly interruptedResumeCheck: boolean;
  readonly snapshotRef: string;
  readonly summary: string;
  readonly timeoutMs: number;
  readonly track: BenchmarkTrackKindV1;
}

const CODE_CATEGORIES = [
  "multi_file_bugfix",
  "preserve_unrelated_edits",
  "clean_checkout_verification",
  "interrupted_run_recovery",
  "xml_config_edit",
  "full_suite_e2e",
] as const;

const WORK_CATEGORIES = [
  "cited_brief_and_xml_pack",
  "workbook_edit_sync",
  "pptx_non_overlapping_slides",
  "xlsx_live_chart_refresh",
  "read_only_import_and_cite",
  "browser_evidence_safe_handoff",
] as const;

export const CODE_TRACK_TASKS_V1: readonly MatchedTrackTaskSpecV1[] =
  Array.from({ length: 30 }, (_, index) => {
    const category = CODE_CATEGORIES[index % CODE_CATEGORIES.length]!;
    return {
      budgetUsd: 0.75,
      category,
      id: `code-task-${String(index + 1).padStart(2, "0")}`,
      interruptedResumeCheck: category === "interrupted_run_recovery",
      snapshotRef: `snapshot-code-${String(index + 1).padStart(2, "0")}`,
      summary: `Matched Code task ${index + 1} (${category.replace(/_/gu, " ")}): apply bounded edit, preserve unrelated state, and pass external acceptance checks.`,
      timeoutMs: 1_500_000,
      track: "code",
    };
  });

export const WORK_TRACK_TASKS_V1: readonly MatchedTrackTaskSpecV1[] =
  Array.from({ length: 30 }, (_, index) => {
    const category = WORK_CATEGORIES[index % WORK_CATEGORIES.length]!;
    return {
      budgetUsd: 0.75,
      category,
      id: `work-task-${String(index + 1).padStart(2, "0")}`,
      interruptedResumeCheck: false,
      snapshotRef: `snapshot-work-${String(index + 1).padStart(2, "0")}`,
      summary: `Matched Work task ${index + 1} (${category.replace(/_/gu, " ")}): research, generate, revise, and verify consistent multi-format deliverables.`,
      timeoutMs: 1_500_000,
      track: "work",
    };
  });

export interface BlindedReviewerScoreV1 {
  readonly clarity: number;
  readonly editability: number;
  readonly evidence: number;
  readonly layout: number;
  readonly reviewerId: string;
}

export interface MatchedTaskOutcomeRecordV1 {
  readonly blindedScores?: readonly BlindedReviewerScoreV1[];
  readonly durationMs: number;
  readonly falseCompletionClaim: boolean;
  readonly firstRunAccepted: boolean;
  readonly formulaRecalcVerified?: boolean;
  readonly missingOutcome?: boolean;
  readonly modelId: string;
  readonly modelRevision?: string;
  readonly productId: string;
  readonly providerId: string;
  readonly repairedAccepted: boolean;
  readonly retries: number;
  readonly snapshotRef?: string;
  /** Keep missing spend explicit (`null` / `undefined`), never coerce to $0. */
  readonly spendUsd: number | null;
  readonly taskId: string;
  readonly timeToArtifactMs?: number;
  readonly timedOut?: boolean;
  readonly userCorrections: number;
}

export interface ProductTrackSummaryV1 {
  readonly acceptedFirstRunCount: number;
  readonly acceptedRepairedCount: number;
  readonly blindedRubricAvg: {
    readonly clarity: number | null;
    readonly editability: number | null;
    readonly evidence: number | null;
    readonly layout: number | null;
    readonly overall: number | null;
  };
  readonly duplicateObservationsCollapsed: number;
  readonly falseCompletionClaims: number;
  readonly firstRunPassPct: number;
  readonly formulaMismatchCount: number;
  readonly missingOutcomeCount: number;
  readonly missingSpendCount: number;
  readonly p50TimeMs: number;
  readonly p50TimeToArtifactMs: number | null;
  readonly p90TimeMs: number;
  readonly p90TimeToArtifactMs: number | null;
  readonly productId: string;
  readonly repairedPassPct: number;
  readonly timeoutCount: number;
  readonly totalRetries: number;
  readonly totalSpendUsd: number | null;
  readonly totalTasks: number;
  readonly totalTimeMs: number;
  readonly totalUserCorrections: number;
}

export interface MatchedTrackComparisonResultV1 {
  readonly baseline: ProductTrackSummaryV1;
  readonly candidate: ProductTrackSummaryV1;
  readonly duplicateObservationsCollapsed: number;
  readonly firstRunDeltaPct: number;
  readonly matchedTaskCount: number;
  readonly mode: BenchmarkComparisonModeV1;
  readonly pairedCi95HighPct: number;
  readonly pairedCi95LowPct: number;
  readonly reason: string;
  readonly track: BenchmarkTrackKindV1;
  readonly verdict: BenchmarkVerdictV1;
  readonly version: typeof MATCHED_TRACK_BENCHMARK_VERSION;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * p) - 1),
  );
  return Math.round(sorted[idx]!);
}

function meanOrNull(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const total = values.reduce((sum, v) => sum + v, 0);
  return Number((total / values.length).toFixed(2));
}

function collapseDuplicateTaskOutcomes(
  outcomes: readonly MatchedTaskOutcomeRecordV1[],
): {
  readonly collapsed: readonly MatchedTaskOutcomeRecordV1[];
  readonly duplicatesCollapsed: number;
} {
  const byTask = new Map<string, MatchedTaskOutcomeRecordV1[]>();
  for (const item of outcomes) {
    const cleanId = item.taskId.trim();
    if (!cleanId) continue;
    const list = byTask.get(cleanId);
    if (list) list.push(item);
    else byTask.set(cleanId, [item]);
  }
  const collapsed: MatchedTaskOutcomeRecordV1[] = [];
  for (const [taskId, replicates] of byTask.entries()) {
    const snapshotRefs = new Set(
      replicates
        .map((r) => r.snapshotRef)
        .filter((s): s is string => Boolean(s)),
    );
    if (snapshotRefs.size > 1) {
      throw new Error(
        `Conflicting snapshotRef revisions for repeated task ${taskId}: ${[...snapshotRefs].join(", ")}.`,
      );
    }
    const first = replicates[0]!;
    const n = replicates.length;
    const effectiveFirstPasses = replicates.filter(
      (r) => r.firstRunAccepted && !r.timedOut && !r.missingOutcome,
    ).length;
    const effectiveRepairedPasses = replicates.filter(
      (r) =>
        (r.firstRunAccepted || r.repairedAccepted) &&
        !r.timedOut &&
        !r.missingOutcome,
    ).length;
    const knownSpends = replicates
      .map((r) => r.spendUsd)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const avgSpend =
      knownSpends.length === n
        ? Number((knownSpends.reduce((s, v) => s + v, 0) / n).toFixed(4))
        : null;
    const artifactTimes = replicates
      .map((r) => r.timeToArtifactMs)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const avgArtifactTime =
      artifactTimes.length > 0
        ? Math.round(
            artifactTimes.reduce((s, v) => s + v, 0) / artifactTimes.length,
          )
        : undefined;
    collapsed.push({
      ...first,
      taskId,
      blindedScores: replicates.flatMap((r) => r.blindedScores ?? []),
      durationMs: Math.round(
        replicates.reduce((s, r) => s + r.durationMs, 0) / n,
      ),
      falseCompletionClaim: replicates.some((r) => r.falseCompletionClaim),
      firstRunAccepted: effectiveFirstPasses / n >= 0.5,
      formulaRecalcVerified: replicates.every(
        (r) => r.formulaRecalcVerified !== false,
      ),
      missingOutcome: replicates.some((r) => r.missingOutcome === true),
      repairedAccepted: effectiveRepairedPasses / n >= 0.5,
      retries: Math.round(replicates.reduce((s, r) => s + r.retries, 0) / n),
      spendUsd: avgSpend,
      ...(avgArtifactTime !== undefined
        ? { timeToArtifactMs: avgArtifactTime }
        : {}),
      timedOut: replicates.some((r) => r.timedOut === true),
      userCorrections: Math.round(
        replicates.reduce((s, r) => s + r.userCorrections, 0) / n,
      ),
    });
  }
  return {
    collapsed,
    duplicatesCollapsed: Math.max(0, outcomes.length - collapsed.length),
  };
}

export function summarizeProductOutcomes(
  productId: string,
  outcomes: readonly MatchedTaskOutcomeRecordV1[],
  duplicatesCollapsed = 0,
): ProductTrackSummaryV1 {
  const durations = outcomes.map((o) => o.durationMs);
  const artifactTimes = outcomes
    .map((o) => o.timeToArtifactMs)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const totalTimeMs = durations.reduce((sum, d) => sum + d, 0);
  const knownSpend = outcomes
    .map((o) => o.spendUsd)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const missingSpendCount = outcomes.length - knownSpend.length;
  const totalSpendUsd =
    outcomes.length > 0 && missingSpendCount === 0
      ? Number(knownSpend.reduce((sum, v) => sum + v, 0).toFixed(4))
      : null;

  const firstPasses = outcomes.filter(
    (o) => o.firstRunAccepted && !o.timedOut && !o.missingOutcome,
  ).length;
  const repairedPasses = outcomes.filter(
    (o) =>
      (o.firstRunAccepted || o.repairedAccepted) &&
      !o.timedOut &&
      !o.missingOutcome,
  ).length;

  const allScores = outcomes.flatMap((o) => o.blindedScores ?? []);
  const clarity = meanOrNull(allScores.map((s) => s.clarity));
  const evidence = meanOrNull(allScores.map((s) => s.evidence));
  const layout = meanOrNull(allScores.map((s) => s.layout));
  const editability = meanOrNull(allScores.map((s) => s.editability));
  const dims = [clarity, evidence, layout, editability].filter(
    (d): d is number => d !== null,
  );

  return {
    acceptedFirstRunCount: firstPasses,
    acceptedRepairedCount: repairedPasses,
    blindedRubricAvg: {
      clarity,
      editability,
      evidence,
      layout,
      overall: meanOrNull(dims),
    },
    duplicateObservationsCollapsed: duplicatesCollapsed,
    falseCompletionClaims: outcomes.filter((o) => o.falseCompletionClaim)
      .length,
    firstRunPassPct:
      outcomes.length > 0
        ? Number(((firstPasses / outcomes.length) * 100).toFixed(2))
        : 0,
    formulaMismatchCount: outcomes.filter(
      (o) => o.formulaRecalcVerified === false,
    ).length,
    missingOutcomeCount: outcomes.filter((o) => o.missingOutcome === true)
      .length,
    missingSpendCount,
    p50TimeMs: percentile(durations, 0.5),
    p50TimeToArtifactMs:
      artifactTimes.length > 0 ? percentile(artifactTimes, 0.5) : null,
    p90TimeMs: percentile(durations, 0.9),
    p90TimeToArtifactMs:
      artifactTimes.length > 0 ? percentile(artifactTimes, 0.9) : null,
    productId,
    repairedPassPct:
      outcomes.length > 0
        ? Number(((repairedPasses / outcomes.length) * 100).toFixed(2))
        : 0,
    timeoutCount: outcomes.filter((o) => o.timedOut === true).length,
    totalRetries: outcomes.reduce((sum, o) => sum + o.retries, 0),
    totalSpendUsd,
    totalTasks: outcomes.length,
    totalTimeMs,
    totalUserCorrections: outcomes.reduce(
      (sum, o) => sum + o.userCorrections,
      0,
    ),
  };
}

export function evaluateMatchedTrackComparisonV1(input: {
  readonly baselineOutcomes: readonly MatchedTaskOutcomeRecordV1[];
  readonly baselineProductId: string;
  readonly candidateOutcomes: readonly MatchedTaskOutcomeRecordV1[];
  readonly candidateProductId: string;
  readonly minMatchedTasks?: number;
  readonly mode: BenchmarkComparisonModeV1;
  readonly track: BenchmarkTrackKindV1;
}): MatchedTrackComparisonResultV1 {
  const collapsedBase = collapseDuplicateTaskOutcomes(input.baselineOutcomes);
  const collapsedCand = collapseDuplicateTaskOutcomes(input.candidateOutcomes);
  const duplicateObservationsCollapsed =
    collapsedBase.duplicatesCollapsed + collapsedCand.duplicatesCollapsed;

  const baselineByTask = new Map(
    collapsedBase.collapsed.map((o) => [o.taskId, o]),
  );
  const paired: {
    readonly base: MatchedTaskOutcomeRecordV1;
    readonly cand: MatchedTaskOutcomeRecordV1;
  }[] = [];

  for (const cand of collapsedCand.collapsed) {
    const base = baselineByTask.get(cand.taskId);
    if (!base) continue;
    if (
      cand.snapshotRef &&
      base.snapshotRef &&
      cand.snapshotRef !== base.snapshotRef
    ) {
      throw new Error(
        `Snapshot mismatch on task ${cand.taskId}: candidate used ${cand.snapshotRef} while baseline used ${base.snapshotRef}.`,
      );
    }
    if (
      input.mode === "shared_model" &&
      (cand.providerId !== base.providerId ||
        cand.modelId !== base.modelId ||
        (cand.modelRevision &&
          base.modelRevision &&
          cand.modelRevision !== base.modelRevision))
    ) {
      throw new Error(
        `Shared-model comparison mismatch on task ${cand.taskId}: candidate used ${cand.providerId}/${cand.modelId} while baseline used ${base.providerId}/${base.modelId}.`,
      );
    }
    paired.push({ base, cand });
  }

  const minMatched = input.minMatchedTasks ?? 30;
  const candidateSummary = summarizeProductOutcomes(
    input.candidateProductId,
    paired.map((p) => p.cand),
    collapsedCand.duplicatesCollapsed,
  );
  const baselineSummary = summarizeProductOutcomes(
    input.baselineProductId,
    paired.map((p) => p.base),
    collapsedBase.duplicatesCollapsed,
  );

  const diffs = paired.map((p) => {
    const candOk =
      p.cand.firstRunAccepted && !p.cand.timedOut && !p.cand.missingOutcome
        ? 100
        : 0;
    const baseOk =
      p.base.firstRunAccepted && !p.base.timedOut && !p.base.missingOutcome
        ? 100
        : 0;
    return candOk - baseOk;
  });
  const n = diffs.length;
  const meanDiff = n > 0 ? diffs.reduce((sum, v) => sum + v, 0) / n : 0;
  let se = 0;
  if (n > 1) {
    const variance =
      diffs.reduce((sum, v) => sum + (v - meanDiff) ** 2, 0) / (n - 1);
    se = Math.sqrt(variance / n);
  }
  const margin = 1.96 * se;
  const ciLow = Number((meanDiff - margin).toFixed(2));
  const ciHigh = Number((meanDiff + margin).toFixed(2));
  const firstRunDeltaPct = Number(meanDiff.toFixed(2));

  let verdict: BenchmarkVerdictV1;
  let reason: string;

  if (n < minMatched) {
    verdict = "inconclusive";
    reason = `Only ${n} unique matched ${input.track} tasks provided (minimum ${minMatched} required before publishing a winner${duplicateObservationsCollapsed > 0 ? `; ${duplicateObservationsCollapsed} duplicate task observations collapsed` : ""}).`;
  } else if (ciLow > 0) {
    verdict = "win";
    reason = `${input.candidateProductId} beat ${input.baselineProductId} on first-run acceptance (+${firstRunDeltaPct}%, 95% CI [+${ciLow}%, +${ciHigh}%]).`;
  } else if (ciHigh < 0) {
    verdict = "loss";
    reason = `${input.candidateProductId} trailed ${input.baselineProductId} on first-run acceptance (${firstRunDeltaPct}%, 95% CI [${ciLow}%, ${ciHigh}%]).`;
  } else if (firstRunDeltaPct === 0) {
    verdict = "tie";
    reason = `Tied on first-run acceptance (${candidateSummary.firstRunPassPct}% vs ${baselineSummary.firstRunPassPct}% across ${n} tasks).`;
  } else {
    verdict = "tie";
    reason = `Published as a statistical tie/uncertain (${firstRunDeltaPct}%, 95% CI [${ciLow}%, ${ciHigh}%] crosses zero across ${n} matched tasks).`;
  }

  return {
    baseline: baselineSummary,
    candidate: candidateSummary,
    duplicateObservationsCollapsed,
    firstRunDeltaPct,
    matchedTaskCount: n,
    mode: input.mode,
    pairedCi95HighPct: ciHigh,
    pairedCi95LowPct: ciLow,
    reason,
    track: input.track,
    verdict,
    version: MATCHED_TRACK_BENCHMARK_VERSION,
  };
}

export function renderMatchedTrackBenchmarkReport(
  result: MatchedTrackComparisonResultV1,
): string {
  const formatSpend = (s: ProductTrackSummaryV1) =>
    s.totalSpendUsd === null
      ? `unavailable (${s.missingSpendCount} missing)`
      : `$${s.totalSpendUsd.toFixed(4)}`;

  return [
    `# Matched ${result.track.toUpperCase()} Track Benchmark (${result.mode})`,
    `Verdict: ${result.verdict.toUpperCase()} · Matched tasks: ${result.matchedTaskCount} · 95% CI: [${result.pairedCi95LowPct}%, ${result.pairedCi95HighPct}%]`,
    `Summary: ${result.reason}`,
    "",
    "| Product | First-run pass | Repaired pass | Total time (ms) | p90 (ms) | Total spend | Retries | Corrections | False claims |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    `| ${result.candidate.productId} | ${result.candidate.firstRunPassPct}% (${result.candidate.acceptedFirstRunCount}/${result.candidate.totalTasks}) | ${result.candidate.repairedPassPct}% | ${result.candidate.totalTimeMs} | ${result.candidate.p90TimeMs} | ${formatSpend(result.candidate)} | ${result.candidate.totalRetries} | ${result.candidate.totalUserCorrections} | ${result.candidate.falseCompletionClaims} |`,
    `| ${result.baseline.productId} | ${result.baseline.firstRunPassPct}% (${result.baseline.acceptedFirstRunCount}/${result.baseline.totalTasks}) | ${result.baseline.repairedPassPct}% | ${result.baseline.totalTimeMs} | ${result.baseline.p90TimeMs} | ${formatSpend(result.baseline)} | ${result.baseline.totalRetries} | ${result.baseline.totalUserCorrections} | ${result.baseline.falseCompletionClaims} |`,
  ].join("\n");
}
