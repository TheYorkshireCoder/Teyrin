/**
 * Parallel Best-of-N Verified Candidate Orchestrator.
 *
 * For high-stakes coding, architecture, or analytical tasks, runs N independent
 * candidate attempts concurrently (across isolated worktrees or distinct model
 * families), verifies every candidate through an independent proof gate,
 * deterministically ranks verified winners by proof strength and change
 * minimality, respects cancellation immediately, and reports any cleanup failures.
 */

export interface BestOfNCandidateSpecV1 {
  readonly candidateId: string;
  readonly label: string;
  readonly modelFamily: string;
  readonly workspaceRef?: string;
}

export interface BestOfNVerificationProofV1 {
  readonly blockerCount: number;
  readonly changedLines?: number;
  readonly independentCriticApproved?: boolean;
  readonly passed: boolean;
  readonly proofSummary: string;
  readonly warningCount: number;
}

export interface BestOfNCandidateResultV1<TOutput = string> {
  readonly candidate: BestOfNCandidateSpecV1;
  readonly durationMs: number;
  readonly error?: string;
  readonly output?: TOutput;
  readonly proof: BestOfNVerificationProofV1;
  readonly rankScore: number;
}

export interface BestOfNCleanupFailureV1 {
  readonly candidateId: string;
  readonly error: string;
}

export interface BestOfNOutcomeV1<TOutput = string> {
  readonly candidates: readonly BestOfNCandidateResultV1<TOutput>[];
  readonly cleanedUpCandidateIds: readonly string[];
  readonly cleanupFailures: readonly BestOfNCleanupFailureV1[];
  readonly decisionSummary: string;
  readonly status: "all_failed" | "cancelled" | "winner_selected";
  readonly winner?: BestOfNCandidateResultV1<TOutput>;
}

/**
 * Computes a deterministic ranking score for a verified candidate:
 * 1. Passed verification with zero blockers always outranks unverified attempts.
 * 2. Independent critic approval adds a strong bonus.
 * 3. Fewer warnings beat more warnings.
 * 4. Smaller, cleaner diffs win tie-breaks over sprawling rewrites.
 */
export function scoreBestOfNCandidateV1(
  proof: BestOfNVerificationProofV1,
): number {
  if (!proof.passed || proof.blockerCount > 0) {
    return -10_000 - proof.blockerCount * 1_000 - proof.warningCount * 50;
  }
  let score = 10_000;
  if (proof.independentCriticApproved === true) {
    score += 1_500;
  }
  score -= Math.min(20, Math.max(0, proof.warningCount)) * 250;
  if (
    typeof proof.changedLines === "number" &&
    Number.isFinite(proof.changedLines) &&
    proof.changedLines >= 0
  ) {
    score -= Math.min(1_000, Math.round(proof.changedLines / 2));
  }
  return score;
}

/**
 * Runs N independent candidates concurrently, verifies each one independently,
 * selects the highest-scoring verified winner, stops cleanly on cancellation,
 * and cleans up all losing candidate workspaces while surfacing cleanup errors.
 */
export async function runBestOfNVerifiedV1<TOutput = string>(options: {
  readonly candidates: readonly BestOfNCandidateSpecV1[];
  readonly cleanupCandidate?: (
    candidate: BestOfNCandidateSpecV1,
  ) => Promise<void> | void;
  readonly executeCandidate: (
    candidate: BestOfNCandidateSpecV1,
    signal?: AbortSignal,
  ) => Promise<TOutput>;
  readonly maxConcurrency?: number;
  readonly signal?: AbortSignal;
  readonly verifyCandidate: (
    candidate: BestOfNCandidateSpecV1,
    output: TOutput,
    signal?: AbortSignal,
  ) => Promise<BestOfNVerificationProofV1>;
}): Promise<BestOfNOutcomeV1<TOutput>> {
  if (options.signal?.aborted) {
    return {
      candidates: [],
      cleanedUpCandidateIds: [],
      cleanupFailures: [],
      decisionSummary: "Cancelled before candidate execution.",
      status: "cancelled",
    };
  }

  const specs = options.candidates.slice(0, 6);
  const concurrency = Math.max(
    1,
    Math.min(specs.length || 1, options.maxConcurrency ?? 3),
  );
  const results: (BestOfNCandidateResultV1<TOutput> | undefined)[] = new Array(
    specs.length,
  );

  let cursor = 0;
  async function worker() {
    while (cursor < specs.length) {
      if (options.signal?.aborted) return;
      const index = cursor;
      cursor += 1;
      const spec = specs[index]!;
      const started = Date.now();
      try {
        const output = await options.executeCandidate(spec, options.signal);
        if (options.signal?.aborted) return;
        const proof = await options.verifyCandidate(
          spec,
          output,
          options.signal,
        );
        if (options.signal?.aborted) return;
        results[index] = {
          candidate: spec,
          durationMs: Math.max(0, Date.now() - started),
          output,
          proof,
          rankScore: scoreBestOfNCandidateV1(proof),
        };
      } catch (error) {
        const message =
          error instanceof Error && error.message
            ? error.message
            : "Candidate execution failed.";
        const failedProof: BestOfNVerificationProofV1 = {
          blockerCount: 1,
          passed: false,
          proofSummary: message,
          warningCount: 0,
        };
        results[index] = {
          candidate: spec,
          durationMs: Math.max(0, Date.now() - started),
          error: message,
          proof: failedProof,
          rankScore: scoreBestOfNCandidateV1(failedProof),
        };
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const completed = results.filter(
    (entry): entry is BestOfNCandidateResultV1<TOutput> => entry !== undefined,
  );

  const cleanedUpCandidateIds: string[] = [];
  const cleanupFailures: BestOfNCleanupFailureV1[] = [];

  if (options.signal?.aborted) {
    if (options.cleanupCandidate) {
      for (const spec of specs) {
        try {
          await options.cleanupCandidate(spec);
          cleanedUpCandidateIds.push(spec.candidateId);
        } catch (error) {
          cleanupFailures.push({
            candidateId: spec.candidateId,
            error:
              error instanceof Error && error.message
                ? error.message
                : "Cleanup failed.",
          });
        }
      }
    }
    return {
      candidates: completed,
      cleanedUpCandidateIds,
      cleanupFailures,
      decisionSummary: "Cancelled during candidate execution.",
      status: "cancelled",
    };
  }

  const ranked = [...completed].sort((a, b) => b.rankScore - a.rankScore);
  const best = ranked[0];
  const winner =
    best && best.proof.passed && best.proof.blockerCount === 0
      ? best
      : undefined;

  if (options.cleanupCandidate) {
    for (const entry of completed) {
      if (
        winner &&
        entry.candidate.candidateId === winner.candidate.candidateId
      ) {
        continue;
      }
      try {
        await options.cleanupCandidate(entry.candidate);
        cleanedUpCandidateIds.push(entry.candidate.candidateId);
      } catch (error) {
        cleanupFailures.push({
          candidateId: entry.candidate.candidateId,
          error:
            error instanceof Error && error.message
              ? error.message
              : "Cleanup failed.",
        });
      }
    }
  }

  if (winner) {
    return {
      candidates: ranked,
      cleanedUpCandidateIds,
      cleanupFailures,
      decisionSummary: `Selected verified candidate "${winner.candidate.label}" (${winner.candidate.modelFamily}): ${winner.proof.proofSummary}`,
      status: "winner_selected",
      winner,
    };
  }

  return {
    candidates: ranked,
    cleanedUpCandidateIds,
    cleanupFailures,
    decisionSummary: `No candidate passed verification across ${ranked.length} independent attempt(s).`,
    status: "all_failed",
  };
}
