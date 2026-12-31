import assert from "node:assert/strict";
import test from "node:test";

import {
  assertScheduleCreateRequestV1,
  assertScheduleRecordV1,
  decodeModelRouteChoiceV1,
} from "@teyrin/contracts";

import {
  rankWholeSetCandidatesV1,
  selectDeterministicRoleRouteV1,
} from "../src/main/auto-role-router.js";
import { buildAutomationRequest } from "../src/main/automation-tools.js";
import {
  resolveAutoChatMode,
  resolveUnifiedAutoIntentV1,
} from "../src/main/chat-auto-mode.js";
import { executeScheduledTask } from "../src/main/founder-runtime-integrations.js";
import {
  classifyTurnTaskKind,
  retryRouteId,
  scheduledApprovedRoute,
} from "../src/main/founder-runtime-routing-helpers.js";
import { inferModelTier } from "../src/main/model-routes.js";
import { classifyNaturalLanguageTaskV1 } from "../src/main/task-classifier.js";
import { resolveTaskRouteV1 } from "../src/main/task-router.js";

const ALL_AUTO_CHOICES = [
  "auto",
  "auto:economy",
  "auto:balanced",
  "auto:maximum",
  "auto:local",
  "auto:custom",
] as const;

test("P0 recovery: retryRouteId, scheduledApprovedRoute, and schedule-v1 preserve all explicit auto choices and fail closed on unknown routes", () => {
  for (const choice of ALL_AUTO_CHOICES) {
    assert.equal(retryRouteId(choice), choice);
    assert.equal(scheduledApprovedRoute(choice), choice);
    assert.equal(decodeModelRouteChoiceV1(choice).raw, choice);
    assert.doesNotThrow(() =>
      assertScheduleCreateRequestV1({
        budget: {
          maxCostUsdCentsPerRun: 25,
          maxDurationMs: 300_000,
          maxRunsPerDay: 1,
        },
        cadence: { kind: "daily", localTime: "08:30" },
        idempotencyKey: "sched_key_1",
        missedRunPolicy: "coalesce",
        modelRouteId: choice,
        name: "Daily check",
        privacyCeiling: "internal",
        prompt: "Summarise today's updates.",
        requiresLocalDevice: false,
        skillRef: { skillId: "morning_brief", skillVersion: 2 },
        sourceIds: [],
        taskCapability: "analyse",
        timeZone: "Europe/London",
      }),
    );
  }
  assert.throws(() => retryRouteId("auto:unknown"));
  assert.throws(() => retryRouteId("bogus-provider"));
  assert.throws(() => scheduledApprovedRoute("auto:unknown"));
  assert.throws(() => scheduledApprovedRoute("bogus-provider"));
  assert.throws(() =>
    assertScheduleCreateRequestV1({
      budget: {
        maxCostUsdCentsPerRun: 25,
        maxDurationMs: 300_000,
        maxRunsPerDay: 1,
      },
      cadence: { kind: "daily", localTime: "08:30" },
      idempotencyKey: "sched_key_bad",
      missedRunPolicy: "coalesce",
      modelRouteId: "auto:bogus",
      name: "Bad",
      privacyCeiling: "internal",
      prompt: "Summarise today's updates.",
      requiresLocalDevice: false,
      sourceIds: [],
      taskCapability: "analyse",
      timeZone: "Europe/London",
    }),
  );
  assert.doesNotThrow(() =>
    assertScheduleRecordV1({
      budget: {
        maxCostUsdCentsPerRun: 25,
        maxDurationMs: 300_000,
        maxRunsPerDay: 1,
      },
      cadence: { kind: "daily", localTime: "08:30" },
      contractVersion: "2026-08-13",
      createdAt: "2026-12-22T09:00:00.000Z",
      missedRunPolicy: "coalesce",
      modelId: "openrouter/example-model",
      modelRouteId: "auto:economy",
      name: "Stored check",
      privacyCeiling: "internal",
      prompt: "Summarise today's updates.",
      revision: 1,
      scheduleId: "schedule_1",
      scope: {
        tenantId: "tenant_local",
        userId: "user_local",
        workspaceId: "workspace_local",
      },
      skillRef: { skillId: "morning_brief", skillVersion: 2 },
      sourceIds: [],
      status: "active",
      taskCapability: "analyse",
      timeZone: "Europe/London",
      updatedAt: "2026-12-22T09:00:00.000Z",
    }),
  );
});

test("P0 recovery: executeScheduledTask validates versioned skillRef and blocks missing, disabled, or changed skills", async () => {
  const baseSchedule = {
    budget: {
      maxCostUsdCentsPerRun: 25,
      maxDurationMs: 300_000,
      maxRunsPerDay: 1,
    },
    cadence: { kind: "daily" as const, localTime: "08:30" },
    contractVersion: "2026-08-13" as const,
    createdAt: "2026-12-22T09:00:00.000Z",
    missedRunPolicy: "coalesce" as const,
    modelRouteId: "auto:economy",
    name: "Digest",
    privacyCeiling: "internal" as const,
    prompt: "Summarise updates.",
    revision: 1,
    scheduleId: "sched_1",
    scope: {
      tenantId: "t1",
      userId: "u1",
      workspaceId: "w1",
    },
    skillRef: { skillId: "release_digest", skillVersion: 2 },
    sourceIds: [],
    status: "active" as const,
    taskCapability: "analyse" as const,
    timeZone: "Europe/London",
    updatedAt: "2026-12-22T09:00:00.000Z",
  };
  const run = {
    costUsdCents: 0,
    idempotencyKey: "run_key_1",
    occurrenceAt: "2026-12-22T08:30:00.000Z",
    runId: "run_1",
    scheduleId: "sched_1",
    scheduleRevision: 1,
    scope: baseSchedule.scope,
    startedAt: "2026-12-22T08:30:00.000Z",
    status: "running" as const,
  };
  let seenRoute: string | undefined;
  const fakeRuntime = {
    async *streamChat(input: { readonly routeId?: string }) {
      seenRoute = input.routeId;
      yield {
        content: "Summary ready",
        taskId: "task_1",
        type: "chat.completed" as const,
      };
    },
  };
  await assert.rejects(
    () =>
      executeScheduledTask(fakeRuntime as never, baseSchedule, run, {
        resolveSkill: async () => undefined,
      }),
    /missing/iu,
  );
  await assert.rejects(
    () =>
      executeScheduledTask(fakeRuntime as never, baseSchedule, run, {
        resolveSkill: async () => ({
          enabled: false,
          title: "Release digest",
          version: 2,
        }),
      }),
    /disabled/iu,
  );
  await assert.rejects(
    () =>
      executeScheduledTask(fakeRuntime as never, baseSchedule, run, {
        resolveSkill: async () => ({
          enabled: true,
          title: "Release digest",
          version: 3,
        }),
      }),
    /changed from v2 to v3/iu,
  );
  const ok = await executeScheduledTask(
    fakeRuntime as never,
    baseSchedule,
    run,
    {
      resolveSkill: async () => ({
        enabled: true,
        title: "Release digest",
        version: 2,
      }),
    },
  );
  assert.equal(seenRoute, "auto:economy");
  assert.equal(ok.outputSummary, "Summary ready");
});

test("P0 fallback: retired candidates never enter fallback or get selected alone, and missing-latency ties are permutation-invariant", () => {
  const classification = classifyNaturalLanguageTaskV1({
    prompt: "Explain recursion briefly",
  });
  const retiredOnly = selectDeterministicRoleRouteV1({
    approach: "auto",
    availableModels: [
      {
        completionPerMillionTokens: 1,
        model: "old-model",
        promptPerMillionTokens: 1,
        providerId: "alpha",
      },
    ],
    classification,
    preset: "balanced",
    qualificationRecords: [
      {
        evidence: { sampleCount: 10 },
        modelId: "old-model",
        providerId: "alpha",
        stage: "retired",
      } as never,
    ],
  });
  assert.equal(retiredOnly.selected, undefined);
  assert.equal(retiredOnly.candidateOrder.length, 0);

  const mixed = selectDeterministicRoleRouteV1({
    approach: "auto",
    availableModels: [
      {
        completionPerMillionTokens: 1,
        model: "old-model",
        promptPerMillionTokens: 1,
        providerId: "alpha",
      },
      {
        completionPerMillionTokens: 1,
        model: "active-model",
        promptPerMillionTokens: 1,
        providerId: "beta",
      },
    ],
    classification,
    preset: "balanced",
    qualificationRecords: [
      {
        evidence: { sampleCount: 10 },
        modelId: "old-model",
        providerId: "alpha",
        stage: "retired",
      } as never,
    ],
  });
  assert.equal(mixed.selected?.model, "active-model");
  const eligibleIds = new Set(
    mixed.routeDecision.eligibleCandidates.map((c) => c.routeId),
  );
  for (const excl of mixed.routeDecision.exclusions) {
    assert.equal(eligibleIds.has(excl.routeId), false);
  }
  assert.equal(
    mixed.candidateOrder.some((c) => c.model === "old-model"),
    false,
  );

  // Missing-latency cold-start ties must not flip when swapped.
  const candA = {
    completionPerMillionTokens: 1,
    model: "model-x",
    promptPerMillionTokens: 1,
    providerId: "prov-a",
  };
  const candB = {
    completionPerMillionTokens: 1,
    model: "model-y",
    promptPerMillionTokens: 1,
    providerId: "prov-b",
  };
  for (const preset of ["economy", "balanced", "maximum"] as const) {
    const ab = selectDeterministicRoleRouteV1({
      approach: "auto",
      availableModels: [candA, candB],
      classification,
      preset,
    });
    const ba = selectDeterministicRoleRouteV1({
      approach: "auto",
      availableModels: [candB, candA],
      classification,
      preset,
    });
    assert.equal(
      ab.selected?.model,
      ba.selected?.model,
      `missing-latency tie flipped on ${preset}`,
    );
  }

  // Whole-set ranking with undefined reliability and latency must stay invariant.
  const r1 = rankWholeSetCandidatesV1(
    [
      { model: "m1", providerId: "p1" },
      { model: "m2", providerId: "p2" },
    ],
    "maximum",
  );
  const r2 = rankWholeSetCandidatesV1(
    [
      { model: "m2", providerId: "p2" },
      { model: "m1", providerId: "p1" },
    ],
    "maximum",
  );
  assert.equal(r1.ordered[0]?.model, r2.ordered[0]?.model);
});

test("P0 neutrality: inferModelTier never inspects display labels when tier is absent", () => {
  const baseTier = inferModelTier({
    label: "Neutral Candidate",
    model: "vendor/plain-v1",
    providerId: "openrouter",
  });
  for (const label of [
    "DeepSeek Flash",
    "Claude Sonnet 4.5",
    "GPT-5 Flagship",
  ]) {
    assert.equal(
      inferModelTier({
        label,
        model: "vendor/plain-v1",
        providerId: "openrouter",
      }),
      baseTier,
    );
  }
});

test("P0 intent & preview parity: PDF export bug routes to build across both helpers, and email task kind matches", async () => {
  const prompt = "Fix the PDF export bug in src/export.ts and add tests";
  const syncMode = resolveAutoChatMode(prompt, true, { isGitRepo: true });
  const unified = resolveUnifiedAutoIntentV1({
    hasProjectFolder: true,
    isGitRepo: true,
    prompt,
  });
  const routed = await resolveTaskRouteV1({
    hasProjectFolder: true,
    isGitRepo: true,
    prompt,
  });
  assert.equal(syncMode, "build");
  assert.equal(unified.resolvedMode, "build");
  assert.equal(routed.resolvedMode, "build");

  // Confirm classifyTurnTaskKind returns consistent taskKind for email/document prompts
  // (shared by both preflightChat and streamChat so preview matches dispatch).
  const emailKind = classifyTurnTaskKind({
    codingSessionActive: false,
    hasActiveCodeWorkspace: false,
    prompt: "Write a thank-you email",
    requirements: {},
  });
  assert.equal(emailKind, "quick");
  const translationKind = classifyTurnTaskKind({
    codingSessionActive: false,
    hasActiveCodeWorkspace: false,
    prompt: "Translate into polite Polish: please let them in",
    requirements: {},
  });
  assert.equal(translationKind, "general");
  const draftEmailKind = classifyTurnTaskKind({
    codingSessionActive: false,
    hasActiveCodeWorkspace: false,
    prompt: "Draft a thank-you email to the client",
    requirements: {},
  });
  assert.equal(draftEmailKind, "general");
  const memoKind = classifyTurnTaskKind({
    codingSessionActive: false,
    hasActiveCodeWorkspace: false,
    prompt: "Write a short board memo",
    requirements: {},
  });
  assert.equal(memoKind, "reasoning");

  // automation-tools accepts optional explicit routeId, privacyCeiling, cost cap, and versioned skillRef.
  const built = buildAutomationRequest(
    {
      instructions: "Summarise release notes.",
      maxCostUsdCentsPerRun: 50,
      name: "Weekly digest",
      privacyCeiling: "confidential",
      repeat: "daily",
      routeId: "auto:local",
      skillId: "weekly_notes",
      skillVersion: 3,
      time: "08:00",
    },
    {
      idempotencyKey: "sched_chat_test",
      now: new Date("2026-12-22T07:00:00.000Z"),
      timeZone: "Europe/London",
    },
  );
  assert.equal(built.request["modelRouteId"], "auto:local");
  assert.equal(built.request["privacyCeiling"], "confidential");
  assert.deepEqual(built.request["skillRef"], {
    skillId: "weekly_notes",
    skillVersion: 3,
  });
  assert.throws(() =>
    buildAutomationRequest(
      {
        instructions: "Summarise release notes.",
        name: "Bad skill ref",
        repeat: "daily",
        skillId: "weekly_notes",
        time: "08:00",
      },
      {
        idempotencyKey: "sched_chat_bad",
        now: new Date("2026-12-22T07:00:00.000Z"),
        timeZone: "Europe/London",
      },
    ),
  );
});
