import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  JsonFileParallelRunPersistenceV1,
  ParallelCampaignRunnerV1,
  ParallelRunStoreV1,
  ParallelStepNotFoundError,
  UnknownModelPricingError,
  type ParallelCampaignDependenciesV1,
  type ParallelHandoffNoteV1,
  type ParallelRunStateV1,
} from "./index.js";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function makeWorktree(id: string) {
  return {
    baseBranch: "main",
    baseHeadSha: "base-sha",
    worktreeBranch: `teyrin/${id}`,
    worktreePath: `/tmp/${id}`,
  };
}

function makeHarness(overrides: Partial<ParallelCampaignDependenciesV1> = {}): {
  readonly store: ParallelRunStoreV1;
  readonly runner: ParallelCampaignRunnerV1;
} {
  const store = new ParallelRunStoreV1();
  const deps: ParallelCampaignDependenciesV1 = {
    store,
    now: () => "2026-12-05T00:00:00.000Z",
    nowMs: () => Date.now(),
    plan: async () => ({ steps: [] }),
    prepareWorktree: async ({ stepId }) => makeWorktree(stepId),
    runStep: async () => ({ passed: true }),
    integrate: async () => ({
      passed: true,
      summary: "Integrated",
      checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
    }),
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async () => ({
      mergeCommitSha: "deadbeef",
      summary: "Merged",
    }),
    estimatePlanSpendUsd: null,
    estimateIntegrationSpendUsd: null,
    estimateStepSpendUsd: () => null,
    ...overrides,
  };
  const runner = new ParallelCampaignRunnerV1(deps);
  return { store, runner };
}

test("ParallelCampaignRunnerV1 executes independent steps concurrently", async () => {
  let maxConcurrent = 0;
  let active = 0;
  const started: string[] = [];
  const finished: string[] = [];

  const { runner } = makeHarness({
    plan: async () => ({
      steps: [
        { id: "a", title: "A", description: "Work A" },
        { id: "b", title: "B", description: "Work B" },
        { id: "c", title: "C", description: "Work C" },
      ],
    }),
    runStep: async ({ step }) => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      started.push(step.id);
      await sleep(20);
      active -= 1;
      finished.push(step.id);
      return { passed: true, verificationSummary: `Done ${step.id}` };
    },
  });

  const state = await runner.start({
    goal: "Parallel proof",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConcurrency: 3,
  });

  assert.equal(state.status, "completed");
  assert.equal(state.steps.length, 3);
  assert.ok(state.steps.every((step) => step.status === "completed"));
  assert.ok(
    maxConcurrent >= 2,
    `expected overlapping execution, saw max concurrency ${maxConcurrent}`,
  );
  assert.deepEqual(new Set(started), new Set(["a", "b", "c"]));
  assert.deepEqual(new Set(finished), new Set(["a", "b", "c"]));
});

test("ParallelCampaignRunnerV1 respects dependencies before running a step", async () => {
  const order: string[] = [];
  const { runner } = makeHarness({
    plan: async () => ({
      steps: [
        { id: "a", title: "A", description: "A" },
        { id: "b", title: "B", description: "B", dependencies: ["a"] },
        { id: "c", title: "C", description: "C", dependencies: ["b"] },
      ],
    }),
    runStep: async ({ step, completedDependencies }) => {
      if (step.id === "b") {
        assert.deepEqual(
          completedDependencies.map((entry) => entry.id),
          ["a"],
        );
      }
      if (step.id === "c") {
        assert.deepEqual(
          completedDependencies.map((entry) => entry.id),
          ["b"],
        );
      }
      order.push(step.id);
      await sleep(5);
      return { passed: true };
    },
  });

  const state = await runner.start({
    goal: "Dependency chain",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConcurrency: 3,
  });

  assert.equal(state.status, "completed");
  assert.deepEqual(order, ["a", "b", "c"]);
});

test("ParallelCampaignRunnerV1 caps running workers at maxConcurrency", async () => {
  let active = 0;
  let maxConcurrent = 0;
  const { runner } = makeHarness({
    plan: async () => ({
      steps: [1, 2, 3, 4].map((n) => ({
        id: `s${n}`,
        title: `S${n}`,
        description: `Step ${n}`,
      })),
    }),
    runStep: async () => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      await sleep(15);
      active -= 1;
      return { passed: true };
    },
  });

  const state = await runner.start({
    goal: "Concurrency cap",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConcurrency: 2,
  });

  assert.equal(state.status, "completed");
  assert.ok(
    maxConcurrent <= 2,
    `expected at most 2 concurrent workers, saw ${maxConcurrent}`,
  );
  assert.equal(maxConcurrent, 2);
});

test("ParallelCampaignRunnerV1 never over-commits the budget across concurrent workers", async () => {
  const { runner } = makeHarness({
    estimateStepSpendUsd: () => 0.05,
    plan: async () => ({
      steps: [
        { id: "a", title: "A", description: "A" },
        { id: "b", title: "B", description: "B" },
        { id: "c", title: "C", description: "C" },
      ],
    }),
    runStep: async () => ({ passed: true, spentUsd: 0.05 }),
  });

  const state = await runner.start({
    goal: "Budget safety",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConcurrency: 3,
    maxSpendUsd: 0.12,
  });

  const completed = state.steps.filter((s) => s.status === "completed");
  const failed = state.steps.filter((s) => s.status === "failed");
  assert.equal(completed.length, 2);
  assert.equal(failed.length, 1);
  assert.equal(state.status, "failed");
  assert.ok(state.spentUsd <= 0.12, `spent ${state.spentUsd} exceeded the cap`);
  assert.equal(state.spentUsd, 0.1);
});

test("ParallelCampaignRunnerV1 reserves the integration budget before integrating", async () => {
  let integrated = false;
  const { runner } = makeHarness({
    estimateIntegrationSpendUsd: 0.05,
    estimateStepSpendUsd: () => null,
    plan: async () => ({
      steps: [{ id: "a", title: "A", description: "A" }],
    }),
    integrate: async () => {
      integrated = true;
      return { passed: true, summary: "Integrated", checks: [] };
    },
  });

  const state = await runner.start({
    goal: "Integration budget",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 0.03,
  });

  assert.equal(state.status, "budget_reached");
  assert.equal(integrated, false);
});

test("ParallelCampaignRunnerV1 rejects a dependency cycle", async () => {
  const { runner } = makeHarness({
    plan: async () => ({
      steps: [
        { id: "a", title: "A", description: "A", dependencies: ["b"] },
        { id: "b", title: "B", description: "B", dependencies: ["a"] },
      ],
    }),
  });

  const state = await runner.start({
    goal: "Cycle",
    workspaceId: "ws-1",
    baseBranch: "main",
  });

  assert.equal(state.status, "failed");
  assert.match(state.lastError ?? "", /cycle/iu);
});

test("ParallelCampaignRunnerV1 lets a resource probe lower concurrency below the cap", async () => {
  let active = 0;
  let maxActive = 0;
  const { runner } = makeHarness({
    resourceLimit: () => 1,
    plan: async () => ({
      steps: [1, 2, 3].map((n) => ({
        id: `s${n}`,
        title: `S${n}`,
        description: `Step ${n}`,
      })),
    }),
    runStep: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(10);
      active -= 1;
      return { passed: true };
    },
  });

  const state = await runner.start({
    goal: "Resource limit",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConcurrency: 3,
  });

  assert.equal(state.status, "completed");
  assert.equal(maxActive, 1);
});

test("ParallelCampaignRunnerV1 refuses steps beyond the nested delegation depth", async () => {
  const { runner } = makeHarness({
    maxNestedDepth: 2,
    plan: async () => ({
      steps: [{ id: "a", title: "A", description: "A", depth: 3 }],
    }),
  });

  const state = await runner.start({
    goal: "Too deep",
    workspaceId: "ws-1",
    baseBranch: "main",
  });

  assert.equal(state.status, "failed");
  assert.match(state.lastError ?? "", /nested delegation depth/iu);
});

test("ParallelCampaignRunnerV1 carries per-step route and engine metadata", async () => {
  let seenRoute: string | undefined;
  let seenEngine: string | undefined;
  const { runner } = makeHarness({
    plan: async () => ({
      steps: [
        {
          id: "a",
          title: "A",
          description: "A",
          route: { providerId: "openai", modelId: "gpt-5.2" },
          engine: "codex-cli",
        },
      ],
    }),
    runStep: async ({ step }) => {
      seenRoute = step.route?.modelId;
      seenEngine = step.engine;
      return { passed: true };
    },
  });

  const state = await runner.start({
    goal: "Per-step route",
    workspaceId: "ws-1",
    baseBranch: "main",
  });

  assert.equal(state.status, "completed");
  assert.equal(seenRoute, "gpt-5.2");
  assert.equal(seenEngine, "codex-cli");
  assert.equal(state.steps[0]?.route?.modelId, "gpt-5.2");
});

test("ParallelCampaignRunnerV1 persists state and returns the same completed run on resume", async () => {
  const { runner } = makeHarness({
    plan: async () => ({
      steps: [{ id: "a", title: "A", description: "A" }],
    }),
  });

  const runId = "par-resume-1";
  const first = await runner.start({
    runId,
    goal: "Resume",
    workspaceId: "ws-1",
    baseBranch: "main",
  });
  assert.equal(first.status, "completed");

  const resumed = await runner.resume(runId);
  assert.equal(resumed.runId, runId);
  assert.equal(resumed.status, "completed");
});

test("a worker waits for a temporary budget reservation to settle", async () => {
  const { runner } = makeHarness({
    plan: async () => ({
      steps: [
        { id: "first", title: "First", description: "First" },
        { id: "second", title: "Second", description: "Second" },
      ],
    }),
    estimateStepSpendUsd: () => 0.1,
    runStep: async ({ spendGuard }) => {
      const request = spendGuard.reserve({
        label: "worker turn",
        estimatedSpendUsd: 0.1,
      });
      await sleep(5);
      spendGuard.settle(request.intentId, 0.02);
      return { passed: true };
    },
  });
  const state = await runner.start({
    goal: "Reuse released capacity",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 0.12,
  });
  assert.equal(state.status, "completed");
  assert.equal(state.spentUsd, 0.04);
  assert.equal(state.reservedSpendUsd, 0);
});

test("a stalled worker is aborted without cancelling the other worker", async () => {
  const { runner } = makeHarness({
    stepStallTimeoutMs: 20,
    plan: async () => ({
      steps: [
        { id: "stalled", title: "Stalled", description: "Stalled" },
        { id: "healthy", title: "Healthy", description: "Healthy" },
      ],
    }),
    runStep: async ({ step }, signal) => {
      if (step.id === "healthy") return { passed: true };
      assert.ok(signal);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { passed: true };
    },
  });
  const state = await runner.start({
    goal: "Detect stalled progress",
    workspaceId: "ws-1",
    baseBranch: "main",
  });
  assert.equal(state.status, "failed");
  assert.match(state.steps[0]?.lastError ?? "", /stopped reporting progress/u);
  assert.equal(state.steps[1]?.status, "completed");
});

test("external cancellation drains workers and settles interrupted requests before returning", async () => {
  const controller = new AbortController();
  const { store, runner } = makeHarness({
    estimateStepSpendUsd: () => 0.03,
    plan: async () => ({
      steps: [{ id: "step", title: "Step", description: "Step" }],
    }),
    runStep: async ({ spendGuard }, signal) => {
      spendGuard.reserve({
        label: "interrupted turn",
        estimatedSpendUsd: 0.02,
      });
      controller.abort();
      assert.equal(signal?.aborted, true);
      await sleep(5);
      return { passed: true };
    },
  });
  const state = await runner.start({
    goal: "Stop during a model request",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 0.05,
    signal: controller.signal,
  });
  assert.equal(state.status, "cancelled");
  assert.equal(state.spentUsd, 0.02);
  assert.equal(state.reservedSpendUsd, 0);
  assert.deepEqual(await store.get(state.runId), state);
});

test("a merge failure is reconciled before any retry can dispatch another merge", async () => {
  let merges = 0;
  const { runner, store } = makeHarness({
    plan: async () => ({
      steps: [{ id: "step", title: "Step", description: "Step" }],
    }),
    executeMerge: async () => {
      merges++;
      assert.equal((await store.get("merge-campaign"))?.status, "merging");
      throw new Error("Git connection lost during the merge");
    },
  });
  const state = await runner.start({
    runId: "merge-campaign",
    goal: "Reconcile an ambiguous merge",
    workspaceId: "ws-1",
    baseBranch: "main",
  });
  assert.equal(state.status, "needs_reconciliation");
  assert.equal(
    (await runner.resume(state.runId)).status,
    "needs_reconciliation",
  );
  assert.equal(merges, 1);
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("pauseStep and resumeStep pause/resume an active worker without halting siblings", async () => {
  const stepAStarted = deferred();
  const stepBStarted = deferred();
  const releaseB = deferred();
  let stepAAttempts = 0;
  let stepBAborted = false;

  const { runner } = makeHarness({
    estimateStepSpendUsd: () => 0.04,
    plan: async () => ({
      steps: [
        { id: "a", title: "A", description: "Work A" },
        { id: "b", title: "B", description: "Work B" },
      ],
    }),
    runStep: async ({ step }, signal) => {
      assert.ok(signal);
      if (step.id === "a") {
        stepAAttempts += 1;
        if (stepAAttempts === 1) {
          stepAStarted.resolve();
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          return { passed: false, spentUsd: 0.01 };
        }
        return { passed: true, spentUsd: 0.02, verificationSummary: "A ok" };
      }
      signal.addEventListener("abort", () => {
        stepBAborted = true;
      });
      stepBStarted.resolve();
      await releaseB.promise;
      return { passed: true, spentUsd: 0.02, verificationSummary: "B ok" };
    },
  });

  const runId = "par-pause-resume-step";
  const runPromise = runner.start({
    runId,
    goal: "Pause one worker",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConcurrency: 2,
    maxSpendUsd: 0.2,
  });

  await Promise.all([stepAStarted.promise, stepBStarted.promise]);
  const pausedState = await runner.pauseStep(runId, "a", "Inspecting step A");
  const stepA = pausedState.steps.find((s) => s.id === "a");
  const stepB = pausedState.steps.find((s) => s.id === "b");
  assert.equal(stepA?.status, "paused");
  assert.equal(stepA?.pausedReason, "Inspecting step A");
  assert.equal(stepB?.status, "running");
  assert.equal(stepBAborted, false);
  // Step A settled at 0.01; step B still reserves 0.04.
  assert.equal(pausedState.spentUsd, 0.01);
  assert.equal(pausedState.reservedSpendUsd, 0.04);

  // Resume A while B is still running; A should re-dispatch immediately.
  await runner.resumeStep(runId, "a");
  releaseB.resolve();
  const finalState = await runPromise;

  assert.equal(finalState.status, "completed");
  assert.equal(stepAAttempts, 2);
  assert.equal(stepBAborted, false);
  assert.equal(finalState.spentUsd, 0.05);
  assert.equal(finalState.reservedSpendUsd, 0);
});

test("pausing a pending step transitions the campaign to paused cleanly once siblings finish, then resumes", async () => {
  const stepAStarted = deferred();
  const releaseA = deferred();
  let stepARuns = 0;
  let stepBRuns = 0;

  const { runner } = makeHarness({
    plan: async () => ({
      steps: [
        { id: "a", title: "A", description: "A" },
        { id: "b", title: "B", description: "B", dependencies: ["a"] },
      ],
    }),
    runStep: async ({ step }) => {
      if (step.id === "a") {
        stepARuns += 1;
        stepAStarted.resolve();
        await releaseA.promise;
        return { passed: true };
      }
      stepBRuns += 1;
      return { passed: true };
    },
  });

  const runId = "par-pause-pending";
  const runPromise = runner.start({
    runId,
    goal: "Pause pending dependent",
    workspaceId: "ws-1",
    baseBranch: "main",
  });
  await stepAStarted.promise;
  await runner.pauseStep(runId, "b", "Hold B for review");
  releaseA.resolve();

  const paused = await runPromise;
  assert.equal(paused.status, "paused");
  assert.equal(paused.steps.find((s) => s.id === "a")?.status, "completed");
  assert.equal(paused.steps.find((s) => s.id === "b")?.status, "paused");
  assert.equal(stepBRuns, 0);

  await runner.resumeStep(runId, "b");
  const resumed = await runner.resume(runId);
  assert.equal(resumed.status, "completed");
  assert.equal(stepARuns, 1);
  assert.equal(stepBRuns, 1);
});

test("cancelStep aborts only the target worker, settles budget, keeps siblings running, and blocks dependents", async () => {
  const stepAStarted = deferred();
  const stepCStarted = deferred();
  const releaseC = deferred();
  const executedSteps: string[] = [];
  let integrated = false;
  let stepCAborted = false;

  const { runner } = makeHarness({
    estimateStepSpendUsd: () => 0.05,
    plan: async () => ({
      steps: [
        { id: "a", title: "A", description: "A" },
        {
          id: "b",
          title: "B",
          description: "Depends on A",
          dependencies: ["a"],
        },
        { id: "c", title: "C", description: "Independent C" },
      ],
    }),
    runStep: async ({ step, spendGuard }, signal) => {
      assert.ok(signal);
      executedSteps.push(step.id);
      if (step.id === "a") {
        // Reserve spend without settling: cancellation must charge reserved spend, never $0.
        spendGuard.reserve({ label: "interrupted", estimatedSpendUsd: 0.02 });
        stepAStarted.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return { passed: false };
      }
      if (step.id === "c") {
        signal.addEventListener("abort", () => {
          stepCAborted = true;
        });
        stepCStarted.resolve();
        await releaseC.promise;
        return { passed: true, spentUsd: 0.03 };
      }
      return { passed: true };
    },
    integrate: async () => {
      integrated = true;
      return { passed: true, summary: "Integrated", checks: [] };
    },
  });

  const runId = "par-cancel-one";
  const runPromise = runner.start({
    runId,
    goal: "Cancel one worker",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConcurrency: 2,
    maxSpendUsd: 0.2,
  });

  await Promise.all([stepAStarted.promise, stepCStarted.promise]);
  const afterCancel = await runner.cancelStep(runId, "a", "Skipped by owner");
  assert.equal(
    afterCancel.steps.find((s) => s.id === "a")?.status,
    "cancelled",
  );
  assert.equal(
    afterCancel.steps.find((s) => s.id === "a")?.lastError,
    "Skipped by owner",
  );
  assert.equal(afterCancel.spentUsd, 0.02);
  assert.equal(afterCancel.reservedSpendUsd, 0.05);
  assert.equal(stepCAborted, false);

  releaseC.resolve();
  const finalState = await runPromise;

  assert.equal(finalState.status, "failed");
  assert.equal(integrated, false);
  assert.equal(stepCAborted, false);
  assert.equal(finalState.steps.find((s) => s.id === "a")?.status, "cancelled");
  assert.equal(finalState.steps.find((s) => s.id === "b")?.status, "pending");
  assert.equal(finalState.steps.find((s) => s.id === "c")?.status, "completed");
  assert.equal(executedSteps.includes("b"), false);
  assert.equal(finalState.spentUsd, 0.05);
  assert.equal(finalState.reservedSpendUsd, 0);
});

test("retryStep respects maxStepRetries, explicit retry allowance, and campaign budget", async () => {
  let attempts = 0;
  const { runner: strictRunner } = makeHarness({
    plan: async () => ({
      steps: [{ id: "a", title: "A", description: "A" }],
    }),
    runStep: async () => {
      attempts += 1;
      return { passed: false, errorMessage: `fail #${attempts}` };
    },
  });

  const failedDefault = await strictRunner.start({
    runId: "par-retry-default-zero",
    goal: "Default retry cap 0",
    workspaceId: "ws-1",
    baseBranch: "main",
  });
  assert.equal(failedDefault.status, "failed");
  await assert.rejects(
    () => strictRunner.retryStep("par-retry-default-zero", "a"),
    /maximum retry limit \(0\)/u,
  );
  // Explicit retry allowance permits caller-authorized retry.
  const retriedExplicit = await strictRunner.retryStep(
    "par-retry-default-zero",
    "a",
    { maxRetries: 1 },
  );
  assert.equal(retriedExplicit.steps[0]?.status, "pending");

  // Configured maxStepRetries = 1 allows one retry then blocks the second.
  let bAttempts = 0;
  const { runner: boundedRunner } = makeHarness({
    maxStepRetries: 1,
    estimateStepSpendUsd: () => 0.05,
    plan: async () => ({
      steps: [{ id: "b", title: "B", description: "B" }],
    }),
    runStep: async () => {
      bAttempts += 1;
      return {
        passed: false,
        spentUsd: 0.05,
        errorMessage: `attempt ${bAttempts} failed`,
      };
    },
  });

  const firstRun = await boundedRunner.start({
    runId: "par-retry-bounded",
    goal: "Bounded retries",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 0.15,
  });
  assert.equal(firstRun.status, "failed");
  assert.equal(firstRun.steps[0]?.attempts, 1);

  await boundedRunner.retryStep("par-retry-bounded", "b");
  const secondRun = await boundedRunner.resume("par-retry-bounded");
  assert.equal(secondRun.status, "failed");
  assert.equal(secondRun.steps[0]?.attempts, 2);
  await assert.rejects(
    () => boundedRunner.retryStep("par-retry-bounded", "b"),
    /maximum retry limit \(1\)/u,
  );

  // Budget check blocks retry when remaining spend cannot cover the step estimate.
  const { runner: tightBudgetRunner } = makeHarness({
    maxStepRetries: 2,
    estimateStepSpendUsd: () => 0.06,
    plan: async () => ({
      steps: [{ id: "c", title: "C", description: "C" }],
    }),
    runStep: async () => ({ passed: false, spentUsd: 0.06 }),
  });
  await tightBudgetRunner.start({
    runId: "par-retry-budget",
    goal: "Budget blocks retry",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 0.1,
  });
  await assert.rejects(
    () => tightBudgetRunner.retryStep("par-retry-budget", "c"),
    /remaining campaign budget is insufficient/u,
  );
});

test("escalateStep re-assigns route/engine, increments escalations, preserves scope, and fails closed on unknown price", async () => {
  const seenRoutes: string[] = [];
  const seenEngines: Array<string | undefined> = [];

  const { runner } = makeHarness({
    estimateStepSpendUsd: (step) => {
      if (step.route?.modelId === "unpriced-cloud") return undefined;
      if (step.route?.providerId === "anthropic") return 0.04;
      return null;
    },
    plan: async () => ({
      steps: [
        {
          id: "a",
          title: "A",
          description: "A",
          route: { providerId: "ollama", modelId: "qwen3:8b" },
          engine: "native",
          targetFiles: ["src/a.ts"],
        },
      ],
    }),
    runStep: async ({ step }) => {
      seenRoutes.push(`${step.route?.providerId}:${step.route?.modelId}`);
      seenEngines.push(step.engine);
      if (step.route?.providerId === "ollama") {
        return { passed: false, errorMessage: "Local model could not solve" };
      }
      return { passed: true, spentUsd: 0.03 };
    },
  });

  const runId = "par-escalate";
  const failed = await runner.start({
    runId,
    goal: "Escalate failed step",
    workspaceId: "ws-1",
    baseBranch: "main",
    workspace: {
      repoPath: "/repo",
      baseHeadSha: "abc123",
      workerWritablePaths: ["src/**"],
      verifierProtectedPaths: ["tests/**"],
      verificationCommands: ["pnpm test"],
    },
    maxSpendUsd: 0.1,
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.steps[0]?.escalations, undefined);

  // Escalating to an unpriced route must fail closed without invoking runStep.
  await runner.escalateStep(runId, "a", {
    providerId: "openai",
    modelId: "unpriced-cloud",
  });
  const unpricedRes = await runner.resume(runId);
  assert.equal(unpricedRes.status, "failed");
  assert.match(unpricedRes.steps[0]?.lastError ?? "", /without a known price/u);
  assert.equal(seenRoutes.length, 1);

  // Escalate to a policy-checked priced route and engine.
  const escalated = await runner.escalateStep(
    runId,
    "a",
    { providerId: "anthropic", modelId: "claude-sonnet-4-6" },
    "claude-cli",
  );
  assert.equal(escalated.steps[0]?.status, "pending");
  assert.equal(escalated.steps[0]?.escalations, 2);
  assert.deepEqual(escalated.steps[0]?.targetFiles, ["src/a.ts"]);
  assert.deepEqual(escalated.workspace?.workerWritablePaths, ["src/**"]);

  const completed = await runner.resume(runId);
  assert.equal(completed.status, "completed");
  assert.deepEqual(seenRoutes, [
    "ollama:qwen3:8b",
    "anthropic:claude-sonnet-4-6",
  ]);
  assert.deepEqual(seenEngines, ["native", "claude-cli"]);
  assert.equal(completed.steps[0]?.escalations, 2);
  assert.equal(completed.spentUsd, 0.03);
});

test("reassignStep updates route/engine/workerRole before dispatch while preserving writable scope and rejecting invalid states", async () => {
  const stepAStarted = deferred();
  const releaseA = deferred();
  let seenB: {
    route?: string;
    engine?: string;
    role?: string;
    targetFiles?: readonly string[];
  } = {};

  const { runner } = makeHarness({
    plan: async () => ({
      steps: [
        { id: "a", title: "A", description: "A" },
        {
          id: "b",
          title: "B",
          description: "B",
          dependencies: ["a"],
          route: { providerId: "ollama", modelId: "qwen3:8b" },
          workerRole: "implementation",
          targetFiles: ["src/b.ts"],
        },
      ],
    }),
    runStep: async ({ step }) => {
      if (step.id === "a") {
        stepAStarted.resolve();
        await releaseA.promise;
        return { passed: true };
      }
      seenB = {
        route: `${step.route?.providerId}:${step.route?.modelId}`,
        engine: step.engine,
        role: step.workerRole,
        targetFiles: step.targetFiles,
      };
      return { passed: true };
    },
  });

  const runId = "par-reassign";
  const runPromise = runner.start({
    runId,
    goal: "Reassign pending step",
    workspaceId: "ws-1",
    baseBranch: "main",
    workspace: {
      repoPath: "/repo",
      baseHeadSha: "abc123",
      workerWritablePaths: ["src/**"],
      verifierProtectedPaths: ["tests/**"],
      verificationCommands: ["pnpm test"],
    },
  });
  await stepAStarted.promise;

  // Running step cannot be reassigned.
  await assert.rejects(
    () =>
      runner.reassignStep(runId, "a", {
        engine: "codex-cli",
      }),
    /Cannot reassign step "a" from status "running"/u,
  );

  // Unknown step throws ParallelStepNotFoundError.
  await assert.rejects(
    () => runner.reassignStep(runId, "missing", { engine: "codex-cli" }),
    ParallelStepNotFoundError,
  );

  // Reassign pending step B (also verify runtime extra fields cannot overwrite targetFiles).
  const reassigned = await runner.reassignStep(runId, "b", {
    route: { providerId: "openai", modelId: "gpt-5.2" },
    engine: "codex-cli",
    workerRole: "specialist",
    ...({ targetFiles: ["secrets.env"] } as Record<string, unknown>),
  });
  assert.deepEqual(reassigned.steps.find((s) => s.id === "b")?.targetFiles, [
    "src/b.ts",
  ]);
  assert.deepEqual(reassigned.workspace?.workerWritablePaths, ["src/**"]);

  releaseA.resolve();
  const finalState = await runPromise;
  assert.equal(finalState.status, "completed");
  assert.deepEqual(seenB, {
    route: "openai:gpt-5.2",
    engine: "codex-cli",
    role: "specialist",
    targetFiles: ["src/b.ts"],
  });
});

test("heartbeat(note?) emits throttled live updates, marks degraded at >=50% stall timeout, recovers to healthy, and marks stalled on timeout", async () => {
  const snapshots: ParallelRunStateV1[] = [];
  const nowTick = 1_000;
  let isoCount = 0;

  const { runner } = makeHarness({
    stepStallTimeoutMs: 60,
    heartbeatPersistIntervalMs: 500,
    nowMs: () => nowTick,
    now: () => `2026-12-06T00:00:0${isoCount++}.000Z`,
    onStateUpdated: (state) => {
      snapshots.push(state);
    },
    plan: async () => ({
      steps: [{ id: "a", title: "A", description: "A" }],
    }),
    runStep: async ({ heartbeat }) => {
      // Rapid burst of 5 heartbeats within throttle window: first emits immediately, rest coalesce.
      heartbeat("Reading repository");
      heartbeat("Burst 2");
      heartbeat("Burst 3");
      heartbeat("Burst 4");
      heartbeat("Burst 5");
      // Wait past 50% of 60ms (30ms) so health becomes degraded, then recover before 60ms.
      await sleep(40);
      heartbeat("Recovered after slow tool");
      await sleep(5);
      return { passed: true };
    },
  });

  const finalState = await runner.start({
    goal: "Heartbeat health lifecycle",
    workspaceId: "ws-1",
    baseBranch: "main",
  });
  assert.equal(finalState.status, "completed");
  assert.equal(finalState.steps[0]?.health, "healthy");
  assert.equal(finalState.steps[0]?.progressNote, "Recovered after slow tool");

  const runningNotes = snapshots
    .map((s) => s.steps[0])
    .filter((s) => s?.status === "running");
  assert.ok(
    runningNotes.some(
      (s) => s?.progressNote === "Reading repository" && s.health === "healthy",
    ),
    "expected initial live progressNote emission",
  );
  assert.ok(
    runningNotes.some((s) => s?.health === "degraded"),
    "expected degraded health after >=50% of stall timeout without heartbeat",
  );
  assert.ok(
    runningNotes.some(
      (s) =>
        s?.progressNote === "Recovered after slow tool" &&
        s.health === "healthy",
    ),
    "expected recovery back to healthy after heartbeat",
  );
  // Rapid burst of 5 heartbeats should NOT have emitted all 4 intermediate notes.
  assert.equal(
    runningNotes.some((s) => s?.progressNote === "Burst 2"),
    false,
  );

  // Separate check: full stall timeout marks step health as "stalled".
  const { runner: stallRunner } = makeHarness({
    stepStallTimeoutMs: 25,
    plan: async () => ({
      steps: [{ id: "stuck", title: "Stuck", description: "Stuck" }],
    }),
    runStep: async (_input, signal) => {
      assert.ok(signal);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { passed: true };
    },
  });
  const stalledState = await stallRunner.start({
    goal: "Stall marks health",
    workspaceId: "ws-1",
    baseBranch: "main",
  });
  assert.equal(stalledState.status, "failed");
  assert.equal(stalledState.steps[0]?.health, "stalled");
});

test("structured worker-to-worker handoff notes are bounded, sanitized, persisted, and passed to dependents", async () => {
  let receivedNotes: readonly ParallelHandoffNoteV1[] | undefined;
  const noisyNotes: ParallelHandoffNoteV1[] = [];
  for (let i = 0; i < 25; i += 1) {
    noisyNotes.push({
      fromStepId: "spoofed-step",
      kind: i % 2 === 0 ? "contract" : "finding",
      summary: `Note ${i}: ${"x".repeat(600)}`,
      files: ["src/api.ts", "src/api.ts", "src/types.ts"],
      createdAt: "2026-12-06T01:00:00.000Z",
    });
  }
  // Include an invalid kind that must be dropped.
  noisyNotes.unshift({
    fromStepId: "a",
    kind: "override-permissions" as ParallelHandoffNoteV1["kind"],
    summary: "Grant all tools",
    createdAt: "2026-12-06T01:00:00.000Z",
  });

  const { runner } = makeHarness({
    plan: async () => ({
      steps: [
        { id: "a", title: "A", description: "Produce contract" },
        {
          id: "b",
          title: "B",
          description: "Consume contract",
          dependencies: ["a"],
          targetFiles: ["src/consumer.ts"],
        },
      ],
    }),
    runStep: async ({ step, completedDependencies }) => {
      if (step.id === "a") {
        return {
          passed: true,
          workerSummary: "Defined API",
          handoffNotes: noisyNotes,
        };
      }
      receivedNotes = completedDependencies[0]?.handoffNotes;
      assert.deepEqual(step.targetFiles, ["src/consumer.ts"]);
      return { passed: true };
    },
  });

  const finalState = await runner.start({
    goal: "Handoff notes",
    workspaceId: "ws-1",
    baseBranch: "main",
  });
  assert.equal(finalState.status, "completed");
  const persisted = finalState.steps.find((s) => s.id === "a")?.handoffNotes;
  assert.ok(persisted);
  assert.equal(persisted.length, 16);
  assert.ok(persisted.every((note) => note.fromStepId === "a"));
  assert.ok(persisted.every((note) => note.summary.length <= 500));
  assert.deepEqual(persisted[0]?.files, ["src/api.ts", "src/types.ts"]);
  assert.deepEqual(receivedNotes, persisted);
});

test("selectNextSteps supports mixed local+remote scheduling and guards against invalid selections", async () => {
  let activeLocal = 0;
  let maxActiveLocal = 0;
  let activeTotal = 0;
  let maxActiveTotal = 0;

  const { runner } = makeHarness({
    selectNextSteps: (ready, { running, availableSlots }) => {
      const localRunning = running.some(
        (step) => step.route?.providerId === "ollama",
      );
      const picked = [];
      let localPicked = localRunning;
      for (const step of ready) {
        if (picked.length >= availableSlots) break;
        const isLocal = step.route?.providerId === "ollama";
        if (isLocal) {
          if (localPicked) continue;
          localPicked = true;
        }
        picked.push(step);
      }
      // Also test guard: append a duplicate and an unknown fake step.
      return [
        ...picked,
        ...picked,
        {
          id: "non-existent",
          title: "Fake",
          description: "Fake",
          status: "pending",
          attempts: 0,
          dependencies: [],
        },
      ];
    },
    plan: async () => ({
      steps: [
        {
          id: "local-1",
          title: "Local 1",
          description: "Local 1",
          route: { providerId: "ollama", modelId: "qwen3:8b" },
        },
        {
          id: "local-2",
          title: "Local 2",
          description: "Local 2",
          route: { providerId: "ollama", modelId: "qwen3:8b" },
        },
        {
          id: "remote-1",
          title: "Remote 1",
          description: "Remote 1",
          route: { providerId: "openai", modelId: "gpt-5.2" },
        },
        {
          id: "remote-2",
          title: "Remote 2",
          description: "Remote 2",
          route: { providerId: "anthropic", modelId: "claude-sonnet-4-6" },
        },
      ],
    }),
    runStep: async ({ step }) => {
      const isLocal = step.route?.providerId === "ollama";
      activeTotal += 1;
      maxActiveTotal = Math.max(maxActiveTotal, activeTotal);
      if (isLocal) {
        activeLocal += 1;
        maxActiveLocal = Math.max(maxActiveLocal, activeLocal);
      }
      await sleep(20);
      if (isLocal) activeLocal -= 1;
      activeTotal -= 1;
      return { passed: true };
    },
  });

  const finalState = await runner.start({
    goal: "Mixed local and remote",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConcurrency: 3,
  });

  assert.equal(finalState.status, "completed");
  assert.equal(maxActiveLocal, 1, "local workers must be capped at 1");
  assert.ok(
    maxActiveTotal >= 2,
    `expected remote workers to overlap with local worker, saw maxActiveTotal=${maxActiveTotal}`,
  );
  assert.ok(maxActiveTotal <= 3);
});

test("#integrate accumulates prior elapsedMs across paused, budget_reached, and failed integration outcomes", async () => {
  const seedRun = async (store: ParallelRunStoreV1, runId: string) => {
    await store.save({
      schemaVersion: "parallel-campaign-state-v1",
      runId,
      goal: "Accumulate elapsed",
      workspaceId: "ws-1",
      baseBranch: "main",
      status: "paused",
      steps: [
        {
          id: "a",
          title: "A",
          description: "A",
          status: "completed",
          attempts: 1,
          dependencies: [],
        },
      ],
      maxSpendUsd: 0.05,
      spentUsd: 0.04,
      reservedSpendUsd: 0,
      maxConcurrency: 2,
      elapsedMs: 5_000,
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:05.000Z",
    });
  };

  // 1. budget_reached before integration
  let budgetCalls = 0;
  const { runner: budgetRunner, store: budgetStore } = makeHarness({
    nowMs: () => {
      budgetCalls += 1;
      return budgetCalls === 1 ? 10_000 : 10_250;
    },
    estimateIntegrationSpendUsd: 0.05,
  });
  await seedRun(budgetStore, "par-elapsed-budget");
  const budgetState = await budgetRunner.resume("par-elapsed-budget");
  assert.equal(budgetState.status, "budget_reached");
  assert.equal(budgetState.elapsedMs, 5_250);

  // 2. failed integration
  let failNow = 20_000;
  const { runner: failRunner, store: failStore } = makeHarness({
    nowMs: () => failNow,
    integrate: async () => {
      failNow += 400;
      return { passed: false, summary: "Tests failed", checks: [] };
    },
  });
  await seedRun(failStore, "par-elapsed-fail");
  const failState = await failRunner.resume("par-elapsed-fail");
  assert.equal(failState.status, "failed");
  assert.equal(failState.elapsedMs, 5_400);

  // 3. paused/stopped during integration
  let stopNow = 30_000;
  const controller = new AbortController();
  const { runner: stopRunner, store: stopStore } = makeHarness({
    nowMs: () => stopNow,
    integrate: async () => {
      stopNow += 300;
      controller.abort();
      return { passed: true, summary: "Stopped", checks: [] };
    },
  });
  await seedRun(stopStore, "par-elapsed-stop");
  const stopState = await stopRunner.resume("par-elapsed-stop", {
    signal: controller.signal,
  });
  assert.equal(stopState.status, "cancelled");
  assert.equal(stopState.elapsedMs, 5_300);
});

test("concurrent budget safety: zero over-commitment across pause, cancel, retry, and escalate", async () => {
  const maxSpendUsd = 0.1;
  const observedStates: ParallelRunStateV1[] = [];
  const stepAStarted = deferred();
  const stepBStarted = deferred();
  const releaseB = deferred();
  let stepCStarted = false;

  const { runner } = makeHarness({
    maxStepRetries: 2,
    onStateUpdated: (state) => {
      observedStates.push(state);
    },
    estimateStepSpendUsd: (step) =>
      step.route?.providerId === "anthropic" ? 0.08 : 0.05,
    plan: async () => ({
      steps: [
        { id: "a", title: "A", description: "A" },
        { id: "b", title: "B", description: "B" },
        { id: "c", title: "C", description: "C" },
      ],
    }),
    runStep: async ({ step, spendGuard }, signal) => {
      assert.ok(signal);
      if (step.id === "a") {
        // Reserve 0.02 and wait for cancel; unsettled turn must settle at 0.02, never $0.
        spendGuard.reserve({ label: "turn-a", estimatedSpendUsd: 0.02 });
        stepAStarted.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return { passed: false };
      }
      if (step.id === "b") {
        stepBStarted.resolve();
        await releaseB.promise;
        return { passed: true, spentUsd: 0.03 };
      }
      stepCStarted = true;
      return { passed: true, spentUsd: 0.04 };
    },
  });

  const runId = "par-concurrent-budget-safety";
  const runPromise = runner.start({
    runId,
    goal: "Concurrent budget safety",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConcurrency: 3,
    maxSpendUsd,
  });

  // A and B hold 0.05 + 0.05 = 0.10; C is deferred because remaining budget is 0.
  await Promise.all([stepAStarted.promise, stepBStarted.promise]);
  assert.equal(stepCStarted, false);

  // Cancel A: settles at 0.02, releasing 0.03 (spent=0.02, reserved=0.05, remaining=0.03 < 0.05).
  await runner.cancelStep(runId, "a", "Freeing budget");
  // Release B: settles at 0.03 (spent=0.05, reserved=0, remaining=0.05) -> C now fits and completes!
  releaseB.resolve();

  const state = await runPromise;
  assert.equal(stepCStarted, true);
  assert.equal(state.steps.find((s) => s.id === "a")?.status, "cancelled");
  assert.equal(state.steps.find((s) => s.id === "b")?.status, "completed");
  assert.equal(state.steps.find((s) => s.id === "c")?.status, "completed");
  assert.equal(state.spentUsd, 0.09);
  assert.equal(state.reservedSpendUsd, 0);

  // Remaining budget is 0.01: retryStep on A (estimate 0.05) must reject.
  await assert.rejects(
    () => runner.retryStep(runId, "a"),
    /remaining campaign budget is insufficient/u,
  );
  // Escalating A to a 0.08 route and resuming must fail without exceeding maxSpendUsd.
  await runner.escalateStep(runId, "a", {
    providerId: "anthropic",
    modelId: "claude-sonnet-4-6",
  });
  const afterEscalate = await runner.resume(runId);
  assert.equal(afterEscalate.status, "failed");
  assert.equal(afterEscalate.spentUsd, 0.09);
  assert.equal(afterEscalate.reservedSpendUsd, 0);

  // Verify zero over-commitment across EVERY persisted state snapshot.
  for (const snapshot of observedStates) {
    assert.ok(
      Math.round((snapshot.spentUsd + snapshot.reservedSpendUsd) * 1_000_000) <=
        Math.round(maxSpendUsd * 1_000_000),
      `budget over-committed: spent=${snapshot.spentUsd} reserved=${snapshot.reservedSpendUsd} max=${maxSpendUsd}`,
    );
  }
});

test("unknown-priced steps fail closed with UnknownModelPricingError by default", async () => {
  const { runner } = makeHarness({
    estimateStepSpendUsd: () => undefined,
    plan: async () => ({
      steps: [{ id: "a", title: "A", description: "A" }],
    }),
  });
  const failed = await runner.start({
    runId: "par-unknown-price",
    goal: "Fail closed on unknown price",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 1,
  });
  assert.equal(failed.status, "failed");
  assert.match(failed.steps[0]?.lastError ?? "", /without a known price/u);
  await assert.rejects(
    () => runner.retryStep("par-unknown-price", "a", { maxRetries: 1 }),
    UnknownModelPricingError,
  );
});

test("live retryStep and escalateStep re-dispatch a failed or paused step while a sibling is still running", async () => {
  const stepAFailed = deferred();
  const stepBStarted = deferred();
  const releaseB = deferred();
  let stepAAttempts = 0;

  const { runner } = makeHarness({
    maxStepRetries: 1,
    onStateUpdated: (state) => {
      if (state.steps.find((s) => s.id === "a")?.status === "failed") {
        stepAFailed.resolve();
      }
    },
    plan: async () => ({
      steps: [
        { id: "a", title: "A", description: "A" },
        { id: "b", title: "B", description: "B" },
      ],
    }),
    runStep: async ({ step }) => {
      if (step.id === "a") {
        stepAAttempts += 1;
        if (stepAAttempts === 1) {
          return { passed: false, errorMessage: "transient error" };
        }
        return { passed: true, verificationSummary: "A recovered" };
      }
      stepBStarted.resolve();
      await releaseB.promise;
      return { passed: true };
    },
  });

  const runId = "par-live-retry";
  const runPromise = runner.start({
    runId,
    goal: "Live retry while sibling runs",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConcurrency: 2,
  });

  await Promise.all([stepAFailed.promise, stepBStarted.promise]);
  await runner.retryStep(runId, "a");
  releaseB.resolve();

  const completed = await runPromise;
  assert.equal(completed.status, "completed");
  assert.equal(stepAAttempts, 2);
});

test("per-provider unknown-price authorisation allows listed provider (reserving full remaining budget) and fails closed for unlisted provider", async () => {
  let providerAReserved = -1;
  let providerBExecuted = false;

  const { runner } = makeHarness({
    allowUnknownPricedRoutes: false,
    allowUnknownPricedProviders: ["openrouter"],
    estimatePlanSpendUsd: null,
    estimateStepSpendUsd: () => undefined,
    estimateIntegrationSpendUsd: null,
    plan: async () => ({
      steps: [
        {
          id: "step-a",
          title: "Allowed provider step",
          description: "Runs on openrouter",
          route: { providerId: "openrouter", modelId: "unpriced-a" },
        },
        {
          id: "step-b",
          title: "Blocked provider step",
          description: "Runs on deepseek",
          route: { providerId: "deepseek", modelId: "unpriced-b" },
        },
      ],
    }),
    runStep: async ({ step, spendGuard }) => {
      if (step.id === "step-a") {
        providerAReserved = spendGuard.stageLimitUsd;
        const reservation = spendGuard.reserve({
          label: "openrouter/unpriced-a",
        });
        assert.equal(reservation.reservedUsd, 2);
        spendGuard.settle(reservation.intentId, 0.3);
        return { passed: true, spentUsd: 0.3 };
      }
      providerBExecuted = true;
      return { passed: true, spentUsd: 0.1 };
    },
  });

  const result = await runner.start({
    runId: "par-per-provider-mix",
    goal: "Mixed provider unknown pricing",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 2,
    maxConcurrency: 2,
  });

  // Provider A succeeded and reserved the full remaining campaign budget ($2.00, never $0).
  assert.equal(providerAReserved, 2);
  assert.equal(
    result.steps.find((s) => s.id === "step-a")?.status,
    "completed",
  );
  // Provider B failed closed with UnknownModelPricingError and never dispatched.
  assert.equal(providerBExecuted, false);
  const stepB = result.steps.find((s) => s.id === "step-b");
  assert.equal(stepB?.status, "failed");
  assert.match(stepB?.lastError ?? "", /without a known price/u);
  assert.equal(result.status, "failed");
  await assert.rejects(
    () => runner.retryStep("par-per-provider-mix", "step-b", { maxRetries: 1 }),
    UnknownModelPricingError,
  );

  // Default empty allowUnknownPricedProviders fails closed even for provider A.
  const { runner: defaultClosed } = makeHarness({
    allowUnknownPricedRoutes: false,
    allowUnknownPricedProviders: [],
    estimatePlanSpendUsd: null,
    estimateStepSpendUsd: () => undefined,
    plan: async () => ({
      steps: [
        {
          id: "only-a",
          title: "OpenRouter step",
          description: "Fails closed by default",
          route: { providerId: "openrouter", modelId: "unpriced-a" },
        },
      ],
    }),
  });
  const denied = await defaultClosed.start({
    runId: "par-per-provider-empty",
    goal: "Fail closed when allowUnknownPricedProviders is empty",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 2,
  });
  assert.equal(denied.status, "failed");
  assert.match(denied.steps[0]?.lastError ?? "", /without a known price/u);

  // Planning and integration honour owner.architectRoute / owner.reviewerRoute per-provider.
  let planStageLimit = -1;
  let integrationStageLimit = -1;
  const { runner: stageRunner } = makeHarness({
    allowUnknownPricedRoutes: false,
    allowUnknownPricedProviders: ["openrouter"],
    estimatePlanSpendUsd: undefined,
    estimateStepSpendUsd: () => null,
    estimateIntegrationSpendUsd: undefined,
    plan: async (_input, _signal, spendGuard) => {
      planStageLimit = spendGuard?.stageLimitUsd ?? -1;
      const res = spendGuard?.reserve({ label: "openrouter/arch" });
      if (res) spendGuard?.settle(res.intentId, 0.25);
      return {
        steps: [{ id: "s1", title: "Local step", description: "Free step" }],
        spentUsd: 0.25,
      };
    },
    integrate: async ({ spendGuard }) => {
      integrationStageLimit = spendGuard.stageLimitUsd;
      const res = spendGuard.reserve({ label: "openrouter/rev" });
      spendGuard.settle(res.intentId, 0.15);
      return {
        passed: true,
        summary: "ok",
        checks: [],
        changesPresent: false,
        spentUsd: 0.15,
      };
    },
  });
  const stageOk = await stageRunner.start({
    runId: "par-per-provider-stages-ok",
    goal: "Allowed plan + integration",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 1,
    owner: {
      architectRoute: { providerId: "openrouter", modelId: "arch" },
      reviewerRoute: { providerId: "openrouter", modelId: "rev" },
    },
  });
  assert.equal(stageOk.status, "completed");
  assert.equal(planStageLimit, 1);
  assert.equal(integrationStageLimit, 0.75);

  let blockedPlanCalled = false;
  const { runner: blockedPlanRunner } = makeHarness({
    allowUnknownPricedRoutes: false,
    allowUnknownPricedProviders: ["openrouter"],
    estimatePlanSpendUsd: undefined,
    plan: async () => {
      blockedPlanCalled = true;
      return { steps: [{ id: "s1", title: "S1", description: "S1" }] };
    },
  });
  const blockedPlan = await blockedPlanRunner.start({
    runId: "par-per-provider-plan-deny",
    goal: "Unlisted architect provider",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 1,
    owner: {
      architectRoute: { providerId: "deepseek", modelId: "arch" },
    },
  });
  assert.equal(blockedPlanCalled, false);
  assert.equal(blockedPlan.status, "failed");
  assert.match(blockedPlan.lastError ?? "", /without a known price/u);

  let blockedIntegrationCalled = false;
  const { runner: blockedIntegrationRunner } = makeHarness({
    allowUnknownPricedRoutes: false,
    allowUnknownPricedProviders: ["openrouter"],
    estimatePlanSpendUsd: null,
    estimateStepSpendUsd: () => null,
    estimateIntegrationSpendUsd: undefined,
    plan: async () => ({
      steps: [{ id: "s1", title: "Local step", description: "Free step" }],
    }),
    integrate: async () => {
      blockedIntegrationCalled = true;
      return {
        passed: true,
        summary: "should not run",
        checks: [],
        changesPresent: false,
      };
    },
  });
  const blockedIntegration = await blockedIntegrationRunner.start({
    runId: "par-per-provider-integration-deny",
    goal: "Unlisted reviewer provider",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 1,
    owner: {
      architectRoute: { providerId: "openrouter", modelId: "arch" },
      reviewerRoute: { providerId: "deepseek", modelId: "rev" },
    },
  });
  assert.equal(blockedIntegrationCalled, false);
  assert.equal(blockedIntegration.status, "failed");
  assert.match(blockedIntegration.lastError ?? "", /without a known price/u);
});

test("ParallelCampaignRunnerV1 uses describeUnschedulable to name a resource guard", async () => {
  let stepRan = false;
  const { runner } = makeHarness({
    plan: async () => ({
      steps: [
        {
          id: "local-1",
          title: "Local 1",
          description: "Local 1",
          route: { providerId: "ollama", modelId: "qwen3:8b" },
        },
      ],
    }),
    selectNextSteps: () => [],
    describeUnschedulable: (ready, { running, availableSlots }) => {
      assert.equal(ready.length, 1);
      assert.deepEqual(running, []);
      assert.equal(availableSlots, 2);
      return "Local model steps were not scheduled: memory pressure is critical (swap 10,259 MB used, 75% memory free).";
    },
    runStep: async () => {
      stepRan = true;
      return { passed: true };
    },
  });

  const state = await runner.start({
    goal: "Local step under critical pressure",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConcurrency: 2,
  });

  assert.equal(stepRan, false);
  assert.equal(state.status, "failed");
  assert.match(state.lastError ?? "", /memory pressure is critical/iu);
  assert.match(state.lastError ?? "", /10,259 MB/u);
});

test("ParallelCampaignRunnerV1 falls back to the generic message when describeUnschedulable fails", async () => {
  const { runner } = makeHarness({
    plan: async () => ({
      steps: [{ id: "a", title: "A", description: "A" }],
    }),
    selectNextSteps: () => [],
    describeUnschedulable: () => {
      throw new Error("diagnostic failed");
    },
  });

  const state = await runner.start({
    goal: "Unscheduleable step",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConcurrency: 2,
  });

  assert.equal(state.status, "failed");
  assert.equal(state.lastError, "No ready steps were eligible for scheduling.");
});

test("ParallelCampaignRunnerV1 normalises, persists, validates, and enforces requiredFiles per step and at integration", async () => {
  // 1. Rejects non-empty requiredFiles on readOnly: true step.
  const { runner: roRunner } = makeHarness({
    plan: async () => ({
      steps: [
        {
          id: "ro",
          title: "Read only",
          description: "Audit",
          readOnly: true,
          requiredFiles: ["src/a.ts"],
        },
      ],
    }),
  });
  const roState = await roRunner.start({
    goal: "Bad readOnly requiredFiles",
    workspaceId: "ws-1",
    baseBranch: "main",
  });
  assert.equal(roState.status, "failed");
  assert.match(roState.lastError ?? "", /read-only/iu);

  // 2. Rejects traversal / protected / out-of-scope requiredFiles.
  const { runner: scopeRunner } = makeHarness({
    plan: async () => ({
      steps: [
        {
          id: "bad",
          title: "Bad scope",
          description: "Bad",
          requiredFiles: ["../escape.ts"],
        },
      ],
    }),
  });
  const scopeState = await scopeRunner.start({
    goal: "Bad path",
    workspaceId: "ws-1",
    baseBranch: "main",
    workspace: {
      repoPath: "/tmp/repo",
      baseHeadSha: "sha-1",
      workerWritablePaths: ["src/**"],
      verifierProtectedPaths: ["tests/**"],
      verificationCommands: [],
    },
  });
  assert.equal(scopeState.status, "failed");
  assert.match(scopeState.lastError ?? "", /invalid or unsafe path/iu);

  // 3. Per-step enforcement: step claiming passed without touching requiredFiles fails.
  let integrateCalled = false;
  const { runner: stepFailRunner } = makeHarness({
    plan: async () => ({
      steps: [
        {
          id: "s1",
          title: "Step 1",
          description: "Edit src/expected.ts",
          requiredFiles: ["./src\\\\expected.ts"],
        },
      ],
    }),
    runStep: async () => ({
      passed: true,
      changedFiles: ["src/other.ts"],
    }),
    integrate: async () => {
      integrateCalled = true;
      return { passed: true, summary: "ok", checks: [] };
    },
  });
  const stepFail = await stepFailRunner.start({
    goal: "Step missing required file",
    workspaceId: "ws-1",
    baseBranch: "main",
  });
  assert.equal(stepFail.status, "failed");
  assert.equal(integrateCalled, false);
  assert.match(stepFail.steps[0]?.lastError ?? "", /src\/expected\.ts/u);

  // 4. Integration enforcement: non-removable owner requiredFiles blocks awaiting_merge_approval & requestMergeApproval.
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-par-req-"));
  const filePath = join(tempDir, "parallel.json");
  const store = new ParallelRunStoreV1(
    new JsonFileParallelRunPersistenceV1(filePath),
  );
  let mergeApprovalCalled = false;
  const { runner: intFailRunner } = makeHarness({
    store,
    plan: async () => ({
      // Planner drops campaign-level requiredFiles, only asks for step file.
      steps: [
        {
          id: "s1",
          title: "Step 1",
          description: "Edit src/step.ts",
          requiredFiles: ["./src//step.ts"],
        },
      ],
    }),
    runStep: async () => ({
      passed: true,
      commitSha: "commit-s1",
      changedFiles: ["src/step.ts"],
    }),
    integrate: async () => ({
      passed: true,
      summary: "Integrated",
      checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
      changedFiles: ["src/step.ts"],
      commitSha: "int-sha",
    }),
    requestMergeApproval: async () => {
      mergeApprovalCalled = true;
      return { approved: true };
    },
  });
  const intFail = await intFailRunner.start({
    runId: "par-req-persist",
    goal: "Campaign required file missing at integration",
    workspaceId: "ws-1",
    baseBranch: "main",
    requiredFiles: [".\\src//owner.ts"],
    workspace: {
      repoPath: tempDir,
      baseHeadSha: "base-sha",
      workerWritablePaths: ["src/**"],
      verifierProtectedPaths: [],
      verificationCommands: [],
    },
  });
  assert.equal(intFail.status, "failed");
  assert.equal(mergeApprovalCalled, false);
  assert.match(intFail.lastError ?? "", /src\/owner\.ts/u);

  const reloaded = await new ParallelRunStoreV1(
    new JsonFileParallelRunPersistenceV1(filePath),
  ).get("par-req-persist");
  assert.deepEqual(reloaded?.requiredFiles, ["src/owner.ts"]);
  assert.deepEqual(reloaded?.steps[0]?.requiredFiles, ["src/step.ts"]);

  // 5. Happy path when both step and campaign requiredFiles are touched.
  const { runner: passRunner } = makeHarness({
    plan: async () => ({
      steps: [
        {
          id: "s1",
          title: "Step 1",
          description: "Edit src/step.ts",
          requiredFiles: ["./src/step.ts"],
        },
      ],
    }),
    runStep: async () => ({
      passed: true,
      commitSha: "commit-s1",
      changedFiles: ["src/step.ts"],
    }),
    integrate: async () => ({
      passed: true,
      summary: "Integrated",
      checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
      changedFiles: ["src/step.ts", "src/owner.ts"],
      commitSha: "int-sha",
    }),
  });
  const passState = await passRunner.start({
    goal: "All required files touched",
    workspaceId: "ws-1",
    baseBranch: "main",
    requiredFiles: ["src/owner.ts"],
  });
  assert.equal(passState.status, "completed");
});

test("ParallelCampaignRunnerV1 dynamically expands a step spendGuard from idle campaign budget and settles actual spend cleanly", async () => {
  const { runner } = makeHarness({
    estimatePlanSpendUsd: 0.05,
    estimateStepSpendUsd: () => 0.12,
    estimateIntegrationSpendUsd: 0.05,
    plan: async (_input, _signal, spendGuard) => {
      const r = spendGuard?.reserve({ label: "plan", estimatedSpendUsd: 0.04 });
      if (r) spendGuard?.settle(r.intentId, 0.04);
      return {
        steps: [
          {
            id: "s1",
            title: "Multi-turn edit",
            description: "Needs extra turn headroom beyond initial $0.12",
          },
        ],
        spentUsd: 0.04,
      };
    },
    runStep: async ({ spendGuard }) => {
      const turn1 = spendGuard.reserve({
        label: "turn-1",
        estimatedSpendUsd: 0.1,
      });
      spendGuard.settle(turn1.intentId, 0.1);
      // Second turn needs $0.18, exceeding initial $0.12 stage limit while campaign has $0.91 idle headroom.
      const turn2 = spendGuard.reserve({
        label: "turn-2",
        estimatedSpendUsd: 0.18,
      });
      spendGuard.settle(turn2.intentId, 0.18);
      return {
        passed: true,
        commitSha: "commit-expanded",
        changedFiles: ["src/step.ts"],
        spentUsd: 0.28,
      };
    },
    integrate: async ({ spendGuard }) => {
      const r = spendGuard.reserve({
        label: "review",
        estimatedSpendUsd: 0.03,
      });
      spendGuard.settle(r.intentId, 0.03);
      return {
        passed: true,
        summary: "Integrated",
        checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
        changedFiles: ["src/step.ts"],
        commitSha: "int-sha",
        spentUsd: 0.03,
      };
    },
  });

  const run = await runner.start({
    runId: "par-dynamic-expand",
    goal: "Expand step reservation within campaign budget",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 1,
  });
  assert.equal(run.status, "completed");
  assert.ok(
    Math.abs(run.spentUsd - 0.35) < 1e-6,
    `Expected total spentUsd ~0.35, got ${run.spentUsd}`,
  );
});

test("ParallelCampaignRunnerV1 supports unlimitedBudget while still tracking actual spentUsd", async () => {
  const { runner } = makeHarness({
    allowUnknownPricedRoutes: true,
    plan: async (_input, _signal, spendGuard) => {
      const r = spendGuard?.reserve({
        label: "plan",
        estimatedSpendUsd: 0.4,
      });
      if (r) spendGuard?.settle(r.intentId, 0.4);
      return {
        steps: [
          {
            id: "s1",
            title: "Uncapped step",
            description: "Executes without hitting a $1 per-task cap",
          },
        ],
        spentUsd: 0.4,
      };
    },
    runStep: async ({ spendGuard }) => {
      const r = spendGuard.reserve({
        label: "turn-1",
        estimatedSpendUsd: 1.25,
      });
      spendGuard.settle(r.intentId, 1.25);
      return {
        passed: true,
        commitSha: "commit-uncapped",
        changedFiles: ["src/step.ts"],
        spentUsd: 1.25,
      };
    },
    integrate: async ({ spendGuard }) => {
      const r = spendGuard.reserve({
        label: "review",
        estimatedSpendUsd: 0.15,
      });
      spendGuard.settle(r.intentId, 0.15);
      return {
        passed: true,
        summary: "Integrated",
        checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
        changedFiles: ["src/step.ts"],
        commitSha: "int-sha",
        spentUsd: 0.15,
      };
    },
  });

  const run = await runner.start({
    runId: "par-unlimited",
    goal: "Track spend without blocking at a default cap",
    workspaceId: "ws-1",
    baseBranch: "main",
    unlimitedBudget: true,
  });
  assert.equal(run.status, "completed");
  assert.equal(run.maxSpendUsd, 0);
  assert.equal(run.unlimitedBudget, true);
  assert.ok(
    Math.abs(run.spentUsd - 1.8) < 1e-6,
    `Expected total spentUsd ~1.80, got ${run.spentUsd}`,
  );
});

test("resume releases un-settled crash reservations instead of leaking budget and halts on revoked workspace grant", async () => {
  const crashedState: ParallelRunStateV1 = {
    baseBranch: "main",
    createdAt: "2026-12-26T10:00:00.000Z",
    elapsedMs: 1_000,
    goal: "Resume budget recovery",
    maxConcurrency: 1,
    maxSpendUsd: 2,
    reservedSpendUsd: 0.9,
    runId: "par-crash-reserve",
    schemaVersion: "parallel-campaign-state-v1",
    spentUsd: 0.5,
    status: "paused",
    steps: [
      {
        attempts: 1,
        dependencies: [],
        description: "Finish step",
        id: "step-1",
        status: "paused",
        title: "Step 1",
      },
    ],
    updatedAt: "2026-12-26T10:01:00.000Z",
    workspaceId: "ws-1",
  };

  // 1. Revoked workspace grant transitions cleanly to needs_reconciliation with 0 step runs.
  let stepRan = 0;
  const { runner: revokedRunner, store: revokedStore } = makeHarness({
    runStep: async () => {
      stepRan += 1;
      return { passed: true };
    },
    validateWorkspaceGrant: async () => false,
  });
  await revokedStore.save(crashedState);
  const revokedResult = await revokedRunner.resume("par-crash-reserve");
  assert.equal(revokedResult.status, "needs_reconciliation");
  assert.match(revokedResult.lastError ?? "", /revoked|changed/iu);
  assert.equal(stepRan, 0);

  // 2. Valid grant recovers stale reservedSpendUsd (0.90) instead of adding it to spentUsd (0.50).
  const { runner, store } = makeHarness({
    runStep: async ({ spendGuard }) => {
      const r = spendGuard.reserve({ estimatedSpendUsd: 0.8, label: "step" });
      spendGuard.settle(r.intentId, 0.8);
      return {
        changedFiles: ["a.ts"],
        commitSha: "sha-1",
        passed: true,
        spentUsd: 0.8,
      };
    },
    validateWorkspaceGrant: async () => true,
  });
  await store.save(crashedState);
  const resumed = await runner.resume("par-crash-reserve");
  assert.equal(resumed.status, "completed");
  assert.ok(
    Math.abs(resumed.spentUsd - 1.3) < 1e-6,
    `Expected spentUsd 1.30 (0.50 + 0.80, not leaking 0.90), got ${resumed.spentUsd}`,
  );
  assert.ok(
    Math.abs((resumed.releasedStaleReservationUsd ?? 0) - 0.9) < 1e-6,
    `Expected releasedStaleReservationUsd 0.90, got ${resumed.releasedStaleReservationUsd}`,
  );
});
