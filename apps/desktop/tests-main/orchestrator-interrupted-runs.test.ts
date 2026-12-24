import assert from "node:assert/strict";
import test from "node:test";

import { DesktopOrchestratorRuntimeV1 } from "../src/main/orchestrator-runtime.js";

test("a run left behind by a closed Teyrin shows as paused, not running", async () => {
  const {
    GOAL_RUN_STATE_V1_SCHEMA_VERSION,
    GoalRunStoreV1,
    InMemoryGoalRunPersistenceV1,
  } = await import("@teyrin/task-runtime");
  const run = (goalRunId: string, status: string, updatedAt: string) => ({
    baseBranch: "main",
    baseHeadSha: "a".repeat(40),
    consecutiveFailures: 0,
    createdAt: "2026-12-01T09:00:00.000Z",
    currentStepIndex: 1,
    elapsedMs: 10,
    goal: "Tidy the booking form",
    goalRunId,
    maxConsecutiveFailures: 3,
    maxSpendUsd: 1,
    runUntilComplete: true,
    schemaVersion: GOAL_RUN_STATE_V1_SCHEMA_VERSION,
    spentUsd: 0,
    status,
    steps: [
      {
        attempts: 1,
        description: "a",
        id: "s1",
        status: "completed",
        title: "First",
      },
      {
        attempts: 1,
        description: "b",
        id: "s2",
        status: "running",
        title: "Second",
      },
    ],
    updatedAt,
    workspaceId: "ws",
    worktreeBranch: "b",
    worktreePath: "/tmp/w",
  });
  const old = "2026-12-01T10:00:00.000Z";
  const later = new Date(Date.now() + 60_000).toISOString();
  const store = new GoalRunStoreV1(
    new InMemoryGoalRunPersistenceV1({
      runs: [
        run("stale", "running", old),
        run("planning", "planning", old),
        run("done", "completed", old),
        run("live", "running", later),
      ],
      version: GOAL_RUN_STATE_V1_SCHEMA_VERSION,
    } as never),
  );
  const runtime = new DesktopOrchestratorRuntimeV1({ goalRunStore: store });
  const runs = new Map(
    (await runtime.listGoalRuns()).map((entry) => [entry.goalRunId, entry]),
  );

  assert.equal(runs.get("stale")?.status, "paused");
  assert.match(runs.get("stale")?.pausedReason ?? "", /Teyrin closed/u);
  assert.deepEqual(
    runs.get("stale")?.steps.map((step) => step.status),
    ["completed", "pending"],
  );
  assert.equal(runs.get("planning")?.status, "paused");
  assert.equal(runs.get("done")?.status, "completed");
  assert.equal(runs.get("live")?.status, "running");
});
