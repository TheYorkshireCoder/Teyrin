/**
 * Value-gated multi-agent orchestration activation policy (Phase 5).
 *
 * Ensures Teyrin only fans out to Architect + multiple parallel workers when
 * independent, non-trivial subtasks justify the extra token, latency, and
 * coordination overhead — keeping simple single-file edits on the fast,
 * cache-friendly single-agent loop.
 */

export interface OrchestrationActivationInputV1 {
  readonly estimatedFiles: number;
  readonly explicitMode?: "ask" | "plan" | "build" | "orchestrate";
  readonly hasDependencies?: boolean;
  readonly hasIndependentSubtasks: boolean;
  readonly hasOverlappingFiles: boolean;
  readonly hasSharedSchemaMigration?: boolean;
  readonly minParallelSavingsPct?: number;
  readonly predictedSubtaskDurationSec?: readonly number[];
  readonly prompt: string;
  readonly setupReviewMergeOverheadSec?: number;
  readonly subtaskCount: number;
}

export interface OrchestrationActivationDecisionV1 {
  readonly maxConcurrency: number;
  readonly mode: "single_agent" | "sequential_plan" | "parallel_orchestrate";
  readonly reason: string;
  readonly shouldActivateMultiAgent: boolean;
}

const TRIVIAL_EDIT_RE =
  /\b(?:typo|rename\s+variable|one[- ]?line|single[- ]?line|comment\s+only|bump\s+version|quick\s+fix|small\s+fix)\b/iu;

export function evaluateOrchestrationActivationV1(
  input: OrchestrationActivationInputV1,
): OrchestrationActivationDecisionV1 {
  if (
    input.explicitMode === "ask" ||
    input.explicitMode === "plan" ||
    input.explicitMode === "build"
  ) {
    return {
      maxConcurrency: 1,
      mode: "single_agent",
      reason: `Explicit ${input.explicitMode} mode stays single-agent.`,
      shouldActivateMultiAgent: false,
    };
  }
  if (input.explicitMode === "orchestrate") {
    const canParallel =
      input.hasIndependentSubtasks &&
      !input.hasOverlappingFiles &&
      !input.hasSharedSchemaMigration &&
      !input.hasDependencies;
    const concurrency = canParallel
      ? Math.min(4, Math.max(2, input.subtaskCount))
      : 1;
    return {
      maxConcurrency: concurrency,
      mode: concurrency > 1 ? "parallel_orchestrate" : "sequential_plan",
      reason:
        concurrency > 1
          ? "Owner selected Orchestrate with independent non-overlapping subtasks."
          : input.hasSharedSchemaMigration
            ? "Owner selected Orchestrate; shared schema migrations run sequentially."
            : input.hasDependencies
              ? "Owner selected Orchestrate; dependent subtasks run sequentially."
              : "Owner selected Orchestrate; overlapping or coupled subtasks will run sequentially.",
      shouldActivateMultiAgent: true,
    };
  }
  if (
    TRIVIAL_EDIT_RE.test(input.prompt) ||
    input.estimatedFiles <= 1 ||
    input.subtaskCount <= 1
  ) {
    return {
      maxConcurrency: 1,
      mode: "single_agent",
      reason:
        "Task is small or single-file; single-agent execution avoids unnecessary multi-agent overhead.",
      shouldActivateMultiAgent: false,
    };
  }
  if (
    !input.hasIndependentSubtasks ||
    input.hasOverlappingFiles ||
    input.hasSharedSchemaMigration ||
    input.hasDependencies
  ) {
    return {
      maxConcurrency: 1,
      mode: "sequential_plan",
      reason: input.hasSharedSchemaMigration
        ? "Task includes a shared schema migration; sequential execution prevents conflicting migrations."
        : input.hasDependencies
          ? "Subtasks declare explicit ordering dependencies; sequential execution respects dependency order."
          : "Subtasks share target files or depend tightly on one another; sequential execution prevents merge conflicts.",
      shouldActivateMultiAgent: false,
    };
  }
  const concurrency = Math.min(4, Math.max(2, input.subtaskCount));
  const durations = (input.predictedSubtaskDurationSec ?? []).filter(
    (value) => typeof value === "number" && Number.isFinite(value) && value > 0,
  );
  if (durations.length >= 2) {
    const overheadSec = Math.max(0, input.setupReviewMergeOverheadSec ?? 45);
    const minSavingsPct = input.minParallelSavingsPct ?? 15;
    const sequentialSec = durations.reduce((sum, value) => sum + value, 0);
    const lanes = new Array<number>(concurrency).fill(0);
    for (const value of [...durations].sort((a, b) => b - a)) {
      let minIdx = 0;
      for (let i = 1; i < lanes.length; i += 1) {
        if (lanes[i]! < lanes[minIdx]!) minIdx = i;
      }
      lanes[minIdx] = lanes[minIdx]! + value;
    }
    const parallelSec = Math.max(...lanes) + overheadSec;
    const savingsPct =
      sequentialSec > 0
        ? ((sequentialSec - parallelSec) / sequentialSec) * 100
        : 0;
    if (savingsPct < minSavingsPct) {
      return {
        maxConcurrency: 1,
        mode: "single_agent",
        reason: `Estimated parallel savings (${savingsPct.toFixed(1)}%) is below the ${minSavingsPct}% threshold after ${overheadSec}s setup/review/merge overhead; single-agent execution is faster.`,
        shouldActivateMultiAgent: false,
      };
    }
  }
  return {
    maxConcurrency: concurrency,
    mode: "parallel_orchestrate",
    reason: `Task spans ${input.estimatedFiles} files across ${input.subtaskCount} independent non-overlapping subtasks; parallel orchestration is worthwhile.`,
    shouldActivateMultiAgent: true,
  };
}
