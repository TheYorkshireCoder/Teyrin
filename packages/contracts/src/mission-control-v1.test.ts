import assert from "node:assert";
import { describe, it } from "node:test";
import {
  assertCostRollupV1,
  assertMissionControlRunV1,
  assertRunInterventionIntentV1,
  assertTaskDependencyGraphV1,
  MISSION_CONTROL_V1_CONTRACT_VERSION,
  type CostRollupV1,
  type MissionControlRunV1,
  type RunInterventionIntentV1,
  type TaskDependencyGraphV1,
} from "./mission-control-v1.js";

describe("mission-control-v1 contracts", () => {
  const scope = {
    tenantId: "tenant_demo",
    userId: "usr_demo",
    workspaceId: "ws_demo",
  };

  it("validates valid RunInterventionIntentV1", () => {
    const intent: RunInterventionIntentV1 = {
      contractVersion: MISSION_CONTROL_V1_CONTRACT_VERSION,
      createdAt: "2026-08-21T20:00:00Z",
      idempotencyKey: "idem_pause_1",
      interventionId: "intv_1",
      kind: "pause",
      reason: "User manual pause",
      runId: "run_101",
      scope,
    };
    assert.doesNotThrow(() => assertRunInterventionIntentV1(intent));
  });

  it("rejects invalid RunInterventionIntentV1 with wrong kind", () => {
    const intent = {
      contractVersion: MISSION_CONTROL_V1_CONTRACT_VERSION,
      createdAt: "2026-08-21T20:00:00Z",
      idempotencyKey: "idem_pause_1",
      interventionId: "intv_1",
      kind: "invalid_kind",
      runId: "run_101",
      scope,
    };
    assert.throws(() => assertRunInterventionIntentV1(intent));
  });

  it("validates valid MissionControlRunV1", () => {
    const run: MissionControlRunV1 = {
      contractVersion: MISSION_CONTROL_V1_CONTRACT_VERSION,
      costUsdCents: 15,
      name: "Daily Document Synthesis",
      runId: "run_101",
      scope,
      startedAt: "2026-08-21T19:00:00Z",
      status: "running",
      taskType: "scheduled_job",
      tokensUsed: 4200,
      updatedAt: "2026-08-21T20:00:00Z",
    };
    assert.doesNotThrow(() => assertMissionControlRunV1(run));
  });

  it("validates a failed run with a closed failure code", () => {
    const run: MissionControlRunV1 = {
      contractVersion: MISSION_CONTROL_V1_CONTRACT_VERSION,
      costUsdCents: 0,
      failureCode: "provider_failed",
      name: "Repository review",
      runId: "run_failed",
      scope,
      startedAt: "2026-08-21T19:00:00Z",
      status: "failed",
      taskType: "repository_review",
      tokensUsed: 0,
      updatedAt: "2026-08-21T20:00:00Z",
    };
    assert.doesNotThrow(() => assertMissionControlRunV1(run));
  });

  it("rejects unknown or non-failed failure codes", () => {
    const base = {
      contractVersion: MISSION_CONTROL_V1_CONTRACT_VERSION,
      costUsdCents: 0,
      name: "Repository review",
      runId: "run_failed",
      scope,
      startedAt: "2026-08-21T19:00:00Z",
      taskType: "repository_review" as const,
      tokensUsed: 0,
      updatedAt: "2026-08-21T20:00:00Z",
    };
    assert.throws(() =>
      assertMissionControlRunV1({
        ...base,
        failureCode: "provider_payload_leaked",
        status: "failed",
      }),
    );
    assert.throws(() =>
      assertMissionControlRunV1({
        ...base,
        failureCode: "provider_failed",
        status: "running",
      }),
    );
    assert.throws(() =>
      assertMissionControlRunV1({ ...base, status: "failed" }),
    );
  });

  it("validates TaskDependencyGraphV1 and CostRollupV1", () => {
    const graph: TaskDependencyGraphV1 = {
      contractVersion: MISSION_CONTROL_V1_CONTRACT_VERSION,
      edges: [{ source: "run_101", target: "step_1", type: "subtask" }],
      nodes: [
        { id: "run_101", kind: "run", label: "Root Task", status: "running" },
        {
          id: "step_1",
          kind: "step",
          label: "Fetch Email",
          status: "completed",
        },
      ],
    };
    assert.doesNotThrow(() => assertTaskDependencyGraphV1(graph));

    const rollup: CostRollupV1 = {
      byProvider: {
        anthropic: { costCents: 10, tokens: 3000 },
        openai: { costCents: 5, tokens: 1200 },
      },
      byTaskFamily: {
        chat_assistant: { costCents: 5, tokens: 1200 },
        scheduled_job: { costCents: 10, tokens: 3000 },
      },
      contractVersion: MISSION_CONTROL_V1_CONTRACT_VERSION,
      totalCostUsdCents: 15,
      totalTokensUsed: 4200,
      workspaceId: "ws_demo",
    };
    assert.doesNotThrow(() => assertCostRollupV1(rollup));
  });
});
