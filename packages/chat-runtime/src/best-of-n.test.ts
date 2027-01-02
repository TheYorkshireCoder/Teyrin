import assert from "node:assert/strict";
import test from "node:test";

import { runBestOfNVerifiedV1, scoreBestOfNCandidateV1 } from "./best-of-n.js";

test("runBestOfNVerifiedV1 selects the highest-proof surgical winner and cleans up losing worktrees", async () => {
  const cleaned: string[] = [];

  const outcome = await runBestOfNVerifiedV1({
    candidates: [
      {
        candidateId: "cand-unverified",
        label: "Quick rewrite",
        modelFamily: "openai",
        workspaceRef: "wt-1",
      },
      {
        candidateId: "cand-sprawling",
        label: "Large refactor",
        modelFamily: "anthropic",
        workspaceRef: "wt-2",
      },
      {
        candidateId: "cand-surgical",
        label: "Minimal verified fix",
        modelFamily: "google",
        workspaceRef: "wt-3",
      },
    ],
    cleanupCandidate: async (candidate) => {
      cleaned.push(candidate.candidateId);
    },
    executeCandidate: async (candidate) => `patch:${candidate.candidateId}`,
    verifyCandidate: async (candidate) => {
      if (candidate.candidateId === "cand-unverified") {
        return {
          blockerCount: 1,
          changedLines: 12,
          passed: false,
          proofSummary: "2 unit tests failed.",
          warningCount: 0,
        };
      }
      if (candidate.candidateId === "cand-sprawling") {
        return {
          blockerCount: 0,
          changedLines: 480,
          independentCriticApproved: true,
          passed: true,
          proofSummary: "All tests passed across 480 changed lines.",
          warningCount: 1,
        };
      }
      return {
        blockerCount: 0,
        changedLines: 22,
        independentCriticApproved: true,
        passed: true,
        proofSummary: "All tests passed cleanly with minimal 22-line patch.",
        warningCount: 0,
      };
    },
  });

  assert.equal(outcome.status, "winner_selected");
  assert.equal(outcome.winner?.candidate.candidateId, "cand-surgical");
  assert.deepEqual(cleaned.sort(), ["cand-sprawling", "cand-unverified"]);
  assert.match(outcome.decisionSummary, /Minimal verified fix/u);
});

test("runBestOfNVerifiedV1 fails honestly when no candidate passes verification and cleans up all worktrees", async () => {
  const cleaned: string[] = [];

  const outcome = await runBestOfNVerifiedV1({
    candidates: [
      { candidateId: "c1", label: "Attempt 1", modelFamily: "anthropic" },
      { candidateId: "c2", label: "Attempt 2", modelFamily: "openai" },
    ],
    cleanupCandidate: (c) => {
      cleaned.push(c.candidateId);
    },
    executeCandidate: async (c) => {
      if (c.candidateId === "c1") throw new Error("Provider timeout");
      return "broken patch";
    },
    verifyCandidate: async () => ({
      blockerCount: 2,
      passed: false,
      proofSummary: "Lint and typecheck failed.",
      warningCount: 0,
    }),
  });

  assert.equal(outcome.status, "all_failed");
  assert.equal(outcome.winner, undefined);
  assert.deepEqual(cleaned.sort(), ["c1", "c2"]);
  assert.ok(
    scoreBestOfNCandidateV1({
      blockerCount: 0,
      passed: true,
      proofSummary: "ok",
      warningCount: 0,
    }) >
      scoreBestOfNCandidateV1({
        blockerCount: 1,
        passed: false,
        proofSummary: "fail",
        warningCount: 0,
      }),
  );
});

test("runBestOfNVerifiedV1 stops before scheduling on pre-cancelled signal and surfaces cleanup failures", async () => {
  const executed: string[] = [];
  const cancelled = await runBestOfNVerifiedV1({
    candidates: [
      { candidateId: "a", label: "A", modelFamily: "demo" },
      { candidateId: "b", label: "B", modelFamily: "demo" },
    ],
    executeCandidate: async (spec) => {
      executed.push(spec.candidateId);
      return "done";
    },
    signal: AbortSignal.abort(),
    verifyCandidate: async () => ({
      blockerCount: 0,
      passed: true,
      proofSummary: "ok",
      warningCount: 0,
    }),
  });
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(executed, []);

  const withCleanupErr = await runBestOfNVerifiedV1({
    candidates: [
      { candidateId: "win", label: "Win", modelFamily: "openai" },
      { candidateId: "lose", label: "Lose", modelFamily: "anthropic" },
    ],
    cleanupCandidate: async (c) => {
      if (c.candidateId === "lose") throw new Error("worktree locked");
    },
    executeCandidate: async (c) => c.candidateId,
    verifyCandidate: async (c) => ({
      blockerCount: c.candidateId === "win" ? 0 : 1,
      passed: c.candidateId === "win",
      proofSummary: c.candidateId === "win" ? "ok" : "fail",
      warningCount: 0,
    }),
  });
  assert.equal(withCleanupErr.status, "winner_selected");
  assert.equal(withCleanupErr.cleanupFailures.length, 1);
  assert.equal(withCleanupErr.cleanupFailures[0]!.candidateId, "lose");
});
