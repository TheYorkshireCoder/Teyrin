import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  type CanonicalScopeV2,
  type ControlPlaneCapabilityV2,
  type ScheduleCreateRequestV1,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { ScheduledTasksRepositoryV1 } from "@teyrin/scheduler";

import type { MainIpcContext } from "../src/main/main-context.js";
import { registerPersistentAgentsIpc } from "../src/main/main-ipc-agents.js";
import {
  HARD_MAX_DELEGATION_DEPTH,
  PersistentAgentsServiceV1,
  type PERSISTENT_AGENT_TEMPLATES_V1,
  type PersistentAgentExecutionContextV1,
  type PersistentAgentExecutionResponseV1,
} from "../src/main/persistent-agents.js";
import type { ProactiveStateV1 } from "../src/main/proactive-heartbeat.js";
import { UsageLog, type UsageLogStateV1 } from "../src/main/usage-log.js";

const scope: CanonicalScopeV2 = {
  tenantId: "tenant_agents",
  userId: "user_agents",
  workspaceId: "workspace_agents",
};

function createTestHarness(options?: {
  readonly nowMs?: () => number;
  readonly proactiveState?: ProactiveStateV1;
  readonly executeObjective?: (
    context: PersistentAgentExecutionContextV1,
  ) => Promise<PersistentAgentExecutionResponseV1>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-persistent-agents-"));
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "agents-key" }) };
  const store = new LocalStateStore({
    databasePath: join(dir, "founder.sqlite"),
    keyProvider,
    profileId: "agents-test",
  });
  const schedulerStore = new LocalStateStore({
    databasePath: join(dir, "scheduler.sqlite"),
    keyProvider,
    profileId: "agents-sched-test",
  });
  const founderState = new FounderStateRepository(store, scope);
  const scheduler = new ScheduledTasksRepositoryV1(schedulerStore, scope);
  const nowFn = () =>
    new Date(
      options?.nowMs ? options.nowMs() : Date.parse("2026-12-09T10:00:00.000Z"),
    );
  const usageLog = new UsageLog(
    {
      load: () => founderState.loadUsageLog() as UsageLogStateV1 | undefined,
      save: (state) =>
        founderState.saveUsageLog(state as unknown as Record<string, unknown>),
    },
    nowFn,
  );
  const service = new PersistentAgentsServiceV1({
    founderState,
    usageLog,
    now: nowFn,
    getScheduler: () => scheduler,
    ...(options?.proactiveState
      ? { getProactiveState: () => options.proactiveState }
      : {}),
    ...(options?.executeObjective
      ? { executeObjective: options.executeObjective }
      : {}),
  });

  return {
    dir,
    founderState,
    keyProvider,
    scheduler,
    schedulerStore,
    service,
    store,
    usageLog,
    cleanup() {
      store.close();
      schedulerStore.close();
      rmSync(dir, { force: true, recursive: true });
    },
  };
}

function createTestSchedule(
  scheduler: ScheduledTasksRepositoryV1,
  name: string,
) {
  const request: ScheduleCreateRequestV1 = {
    budget: {
      maxCostUsdCentsPerRun: 25,
      maxDurationMs: 120_000,
      maxRunsPerDay: 5,
    },
    cadence: { kind: "daily", localTime: "09:00" },
    idempotencyKey: `sched_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
    missedRunPolicy: "coalesce",
    modelRouteId: "auto",
    name,
    privacyCeiling: "internal",
    prompt: "Run daily specialist briefing.",
    requiresLocalDevice: false,
    sourceIds: [],
    taskCapability: "analyse",
    timeZone: "Europe/London",
  };
  return scheduler.create(request);
}

test("provides all 7 starter templates, creates editable specialists, and survives encrypted restart", () => {
  const harness = createTestHarness();
  try {
    const templates = harness.service.templates();
    assert.equal(templates.length, 10);
    assert.deepEqual(
      templates.map((t) => t.roleTemplate),
      [
        "chief_of_staff",
        "personal_assistant",
        "engineering_lead",
        "research_scientist",
        "business_analyst",
        "qa_director",
        "marketing_manager",
        "sales_outreach",
        "operations_admin",
        "custom",
      ],
    );

    const created = harness.service.create({
      name: "Atlas Engineering Lead",
      roleTemplate: "engineering_lead",
      purpose: "Review architecture and PR risks",
      assignedProjectIds: ["proj_atlas"],
      permittedFolderIds: ["folder_repo"],
      approvedTools: ["repo.read", "tests.run"],
      maxDelegationDepth: 99,
    });
    assert.equal(created.schemaVersion, 1);
    assert.equal(created.maxDelegationDepth, HARD_MAX_DELEGATION_DEPTH);
    assert.equal(created.status, "active");
    assert.deepEqual(created.assignedProjectIds, ["proj_atlas"]);

    // Reopen encrypted SQLite store to verify durable restoration
    const dbPath = join(harness.dir, "founder.sqlite");
    harness.store.close();
    const reopened = new LocalStateStore({
      databasePath: dbPath,
      keyProvider: harness.keyProvider,
      profileId: "agents-test",
    });
    try {
      const repo2 = new FounderStateRepository(reopened, scope);
      const svc2 = new PersistentAgentsServiceV1({ founderState: repo2 });
      const listed = svc2.list();
      assert.equal(listed.length, 1);
      assert.equal(listed[0]!.id, created.id);
      assert.equal(listed[0]!.name, "Atlas Engineering Lead");
    } finally {
      reopened.close();
    }
  } finally {
    harness.schedulerStore.close();
    rmSync(harness.dir, { force: true, recursive: true });
  }
});

test("agents cannot modify their own permissions, tools, folders, scopes, or budgets", () => {
  const harness = createTestHarness();
  try {
    const agent = harness.service.create({
      name: "Researcher",
      roleTemplate: "research_scientist",
      approvedTools: ["web.search"],
      permittedFolderIds: [],
      memoryScope: "agent_private",
      budget: { maxCostUsdCentsPerRun: 25, maxCostUsdCentsPerDay: 100 },
    });

    assert.throws(
      () =>
        harness.service.update(
          agent.id,
          {
            approvedTools: ["shell.exec", "fs.write"],
            permittedFolderIds: ["/Users/owner"],
            memoryScope: "user_private",
            sharedProjectMemoryIds: ["proj_secret"],
            budget: { maxCostUsdCentsPerDay: 99_999 },
          },
          { actor: { kind: "agent", agentId: agent.id } },
        ),
      TypeError,
    );

    const unchanged = harness.service.get(agent.id)!;
    assert.deepEqual(unchanged.approvedTools, ["web.search"]);
    assert.deepEqual(unchanged.permittedFolderIds, []);
    assert.equal(unchanged.memoryScope, "agent_private");
    assert.deepEqual(unchanged.sharedProjectMemoryIds, []);
    assert.equal(unchanged.budget.maxCostUsdCentsPerDay, 100);

    const activity = harness.service.listActivity(agent.id);
    assert.equal(activity[0]?.status, "denied");
  } finally {
    harness.cleanup();
  }
});

test("consumer subscription CLIs are blocked for unattended, triggered, and scheduled execution", async () => {
  let executedCalls = 0;
  const harness = createTestHarness({
    executeObjective: async () => {
      executedCalls += 1;
      return { outputText: "should not run", costUsdCents: 1 };
    },
  });
  try {
    for (const cliProvider of [
      "claude-cli",
      "codex-cli",
      "gemini-cli",
      "antigravity-cli",
    ] as const) {
      const agent = harness.service.create({
        name: `CLI Agent ${cliProvider}`,
        roleTemplate: "custom",
        modelPreference: { providerId: cliProvider, modelId: "default" },
        triggers: [
          {
            id: "trig_sched",
            kind: "schedule",
            enabled: true,
            cooldownMinutes: 15,
          },
          {
            id: "trig_mail",
            kind: "heartbeat_email",
            enabled: true,
            cooldownMinutes: 15,
          },
        ],
      });

      const unattendedRes = await harness.service.run(
        agent.id,
        "Check status",
        {
          unattended: true,
        },
      );
      assert.equal(unattendedRes.activity.status, "blocked");
      assert.match(
        unattendedRes.blockedReason ?? "",
        cliProvider === "claude-cli"
          ? /never used in automations/u
          : /not used while you are away/u,
      );

      const schedRes = await harness.service.fireTrigger(
        agent.id,
        "trig_sched",
        "Scheduled check",
      );
      assert.equal(schedRes.activity.status, "blocked");

      const mailRes = await harness.service.fireTrigger(
        agent.id,
        "trig_mail",
        "Heartbeat check",
      );
      assert.equal(mailRes.activity.status, "blocked");
    }
    assert.equal(executedCalls, 0);

    // Allowing plans opens the others, never a Claude plan.
    harness.founderState.saveAllowSubscriptionCliUnattended(true);
    for (const agent of harness.service.list()) {
      const allowed = await harness.service.run(agent.id, "Check status", {
        unattended: true,
      });
      assert.equal(
        allowed.activity.status === "blocked",
        agent.modelPreference?.providerId === "claude-cli",
      );
    }
  } finally {
    harness.cleanup();
  }
});

test("disjoint scoped memory isolates agent_private, enforces sharedProjectMemoryIds, preserves metadata, and excludes restricted memories from cloud", async () => {
  const capturedContexts: PersistentAgentExecutionContextV1[] = [];
  const harness = createTestHarness({
    executeObjective: async (ctx) => {
      capturedContexts.push(ctx);
      return { outputText: "ok", costUsdCents: 2 };
    },
  });
  try {
    const agentA = harness.service.create({
      name: "Agent A",
      roleTemplate: "research_scientist",
      memoryScope: "agent_private",
      sharedProjectMemoryIds: ["proj_shared"],
    });
    const agentB = harness.service.create({
      name: "Agent B",
      roleTemplate: "business_analyst",
      memoryScope: "project",
      sharedProjectMemoryIds: ["proj_shared"],
    });
    const agentC = harness.service.create({
      name: "Agent C",
      roleTemplate: "qa_director",
      memoryScope: "project",
      sharedProjectMemoryIds: [],
    });

    const privA = harness.service.addMemory(agentA.id, {
      content: "Agent A private note",
      classification: "confidential",
      provenance: "owner:note",
    });
    const restrictedA = harness.service.addMemory(agentA.id, {
      content: "Restricted local secret",
      classification: "restricted",
      provenance: "local:vault",
    });
    assert.equal(privA.scope, "agent_private");
    assert.equal(privA.classification, "confidential");
    assert.equal(privA.provenance, "owner:note");
    assert.equal(restrictedA.classification, "restricted");

    // Cannot write to project memory unless listed in sharedProjectMemoryIds
    assert.throws(
      () =>
        harness.service.addMemory(agentC.id, {
          content: "Unauthorized project write",
          projectId: "proj_shared",
        }),
      TypeError,
    );

    const sharedMem = harness.service.addMemory(agentA.id, {
      content: "Shared project milestone",
      projectId: "proj_shared",
      classification: "internal",
      provenance: "meeting:standup",
    });
    assert.equal(sharedMem.scope, "project");
    assert.equal(sharedMem.projectId, "proj_shared");

    const memsA = harness.service.listMemories(agentA.id);
    const memsB = harness.service.listMemories(agentB.id);
    const memsC = harness.service.listMemories(agentC.id);
    assert.equal(memsA.length, 3);
    assert.deepEqual(
      memsB.map((m) => m.id),
      [sharedMem.id],
    );
    assert.deepEqual(memsC, []);

    // Restricted memories are excluded from outbound execution context while classification stays restricted
    await harness.service.run(agentA.id, "Synthesise notes");
    assert.equal(capturedContexts.length, 1);
    assert.equal(capturedContexts[0]!.classification, "restricted");
    assert.ok(
      capturedContexts[0]!.memories.every(
        (m) => m.classification !== "restricted",
      ),
    );
  } finally {
    harness.cleanup();
  }
});

test("cascade delete removes agent private memories and linked schedules in scheduler", async () => {
  const harness = createTestHarness();
  try {
    const schedule1 = createTestSchedule(harness.scheduler, "Agent Daily Sync");
    const schedule2 = createTestSchedule(harness.scheduler, "Trigger Sync");

    const agent = harness.service.create({
      name: "Temp Specialist",
      roleTemplate: "business_analyst",
      memoryScope: "agent_private",
      sharedProjectMemoryIds: ["proj_keep"],
      triggers: [
        {
          id: "trig_s2",
          kind: "schedule",
          enabled: true,
          cooldownMinutes: 60,
          scheduleId: schedule2.scheduleId,
        },
      ],
    });
    harness.service.linkSchedule(agent.id, schedule1.scheduleId);

    const otherAgent = harness.service.create({
      name: "Remaining Specialist",
      roleTemplate: "qa_director",
      memoryScope: "project",
      sharedProjectMemoryIds: ["proj_keep"],
    });

    const privMem = harness.service.addMemory(agent.id, {
      content: "Private memory to cascade delete",
    });
    const projMem = harness.service.addMemory(agent.id, {
      content: "Shared project decision to retain",
      projectId: "proj_keep",
    });

    const result = await harness.service.delete(agent.id);
    assert.deepEqual(result, { deleted: true });
    assert.equal(harness.service.get(agent.id), undefined);

    // Linked schedules deleted
    assert.equal(harness.scheduler.get(schedule1.scheduleId).status, "deleted");
    assert.equal(harness.scheduler.get(schedule2.scheduleId).status, "deleted");

    // Private memory removed, shared project memory preserved
    const rawMemories = harness.founderState.loadPersistentAgentMemories();
    assert.equal(
      rawMemories.some((m) => m.id === privMem.id),
      false,
    );
    assert.deepEqual(
      harness.service.listMemories(otherAgent.id).map((m) => m.id),
      [projMem.id],
    );
  } finally {
    harness.cleanup();
  }
});

test("bounded delegation requires owner approval, blocks cycles/self-delegation/depth>=2, and intersects permissions & budgets", async () => {
  const observed: PersistentAgentExecutionContextV1[] = [];
  const harness = createTestHarness({
    executeObjective: async (ctx) => {
      observed.push(ctx);
      return { outputText: "delegated result", costUsdCents: 10 };
    },
  });
  try {
    const chief = harness.service.create({
      name: "Chief",
      roleTemplate: "chief_of_staff",
      assignedProjectIds: ["proj_a", "proj_b"],
      permittedFolderIds: ["dir_shared", "dir_chief"],
      approvedTools: ["memory.read", "repo.read"],
      memoryScope: "project",
      sharedProjectMemoryIds: ["proj_a", "proj_b"],
      budget: {
        maxCostUsdCentsPerRun: 30,
        maxCostUsdCentsPerDay: 200,
        maxRunsPerDay: 10,
      },
      maxDelegationDepth: 2,
    });
    const lead = harness.service.create({
      name: "Eng Lead",
      roleTemplate: "engineering_lead",
      assignedProjectIds: ["proj_b", "proj_c"],
      permittedFolderIds: ["dir_shared", "dir_lead"],
      approvedTools: ["repo.read", "tests.run"],
      memoryScope: "user_private",
      sharedProjectMemoryIds: ["proj_b", "proj_c"],
      budget: {
        maxCostUsdCentsPerRun: 50,
        maxCostUsdCentsPerDay: 150,
        maxRunsPerDay: 5,
      },
      maxDelegationDepth: 2,
    });
    const zeroDepth = harness.service.create({
      name: "Leaf",
      roleTemplate: "custom",
      maxDelegationDepth: 0,
    });

    // Requires approvedByOwner === true
    const unapproved = await harness.service.delegate({
      parentAgentId: chief.id,
      targetAgentId: lead.id,
      objective: "Audit PR",
      approvedByOwner: false,
    });
    assert.equal(unapproved.activity.status, "denied");
    assert.match(unapproved.blockedReason ?? "", /approval/i);

    // Blocks self-delegation
    const selfDel = await harness.service.delegate({
      parentAgentId: chief.id,
      targetAgentId: chief.id,
      objective: "Self task",
      approvedByOwner: true,
    });
    assert.equal(selfDel.activity.status, "denied");

    // Blocks cycle
    const cycleDel = await harness.service.delegate({
      parentAgentId: lead.id,
      targetAgentId: chief.id,
      objective: "Cycle back",
      approvedByOwner: true,
      currentDepth: 1,
      delegationChain: [chief.id, lead.id],
    });
    assert.equal(cycleDel.activity.status, "denied");
    assert.match(cycleDel.blockedReason ?? "", /cycle/i);

    // Blocks depth >= parent.maxDelegationDepth and hard max 2
    const zeroBlocked = await harness.service.delegate({
      parentAgentId: zeroDepth.id,
      targetAgentId: lead.id,
      objective: "Cannot delegate",
      approvedByOwner: true,
      currentDepth: 0,
    });
    assert.equal(zeroBlocked.activity.status, "denied");

    const maxDepthBlocked = await harness.service.delegate({
      parentAgentId: lead.id,
      targetAgentId: zeroDepth.id,
      objective: "Depth 2 cannot delegate further",
      approvedByOwner: true,
      currentDepth: 2,
    });
    assert.equal(maxDepthBlocked.activity.status, "denied");
    assert.match(maxDepthBlocked.blockedReason ?? "", /depth/i);

    // Valid approved delegation intersects budgets, tools, folders, projects, and scopes
    const ok = await harness.service.delegate({
      parentAgentId: chief.id,
      targetAgentId: lead.id,
      objective: "Review shared repo",
      approvedByOwner: true,
    });
    assert.equal(ok.activity.status, "completed");
    assert.equal(ok.activity.delegatedByAgentId, chief.id);
    assert.equal(observed.length, 1);

    const execCtx = observed[0]!;
    assert.deepEqual(execCtx.effectiveApprovedTools, ["repo.read"]);
    assert.deepEqual(execCtx.effectivePermittedFolderIds, ["dir_shared"]);
    assert.deepEqual(execCtx.effectiveAssignedProjectIds, ["proj_b"]);
    assert.deepEqual(execCtx.effectiveSharedProjectMemoryIds, ["proj_b"]);
    assert.equal(execCtx.effectiveMemoryScope, "project");
    assert.equal(execCtx.effectiveBudget.maxCostUsdCentsPerRun, 30);
    assert.equal(execCtx.effectiveBudget.maxCostUsdCentsPerDay, 150);
    assert.equal(execCtx.effectiveBudget.maxRunsPerDay, 5);
  } finally {
    harness.cleanup();
  }
});

test("enforces daily/per-run budgets, UTC day rollover, rolling spend caps, and trigger cooldown deduplication", async () => {
  let nowMs = Date.parse("2026-12-09T10:00:00.000Z");
  let nextCostCents = 15;
  const harness = createTestHarness({
    nowMs: () => nowMs,
    executeObjective: async () => ({
      outputText: "ran",
      costUsdCents: nextCostCents,
    }),
  });
  try {
    const agent = harness.service.create({
      name: "Budgeted Analyst",
      roleTemplate: "business_analyst",
      budget: {
        maxCostUsdCentsPerRun: 20,
        maxCostUsdCentsPerDay: 25,
        maxRunsPerDay: 2,
      },
      triggers: [
        {
          id: "trig_web",
          kind: "heartbeat_web",
          enabled: true,
          cooldownMinutes: 30,
        },
      ],
    });

    // Trigger once -> succeeds (15 cents spent, 1 run)
    const first = await harness.service.fireTrigger(
      agent.id,
      "trig_web",
      "Check release feed",
      { eventFingerprint: "fp_1" },
    );
    assert.equal(first.activity.status, "completed");
    assert.equal(harness.service.get(agent.id)!.spentTodayUsdCents, 15);
    assert.equal(harness.service.get(agent.id)!.runsToday, 1);

    // Duplicate trigger within cooldown is suppressed
    nowMs += 5 * 60_000;
    const dup = await harness.service.fireTrigger(
      agent.id,
      "trig_web",
      "Check release feed",
      { eventFingerprint: "fp_1" },
    );
    assert.equal(dup.activity.status, "blocked");
    assert.match(dup.blockedReason ?? "", /cooldown/i);

    // Advance past cooldown; per-run cap is now clamped by remaining daily budget (10 cents left)
    nowMs += 30 * 60_000;
    nextCostCents = 15;
    const overRemainingDaily = await harness.service.fireTrigger(
      agent.id,
      "trig_web",
      "Second run exceeding remaining daily budget",
    );
    assert.equal(overRemainingDaily.activity.status, "blocked");

    // Advance to next UTC day -> daily spend & run counters reset
    nowMs = Date.parse("2026-12-10T01:00:00.000Z");
    const rolled = harness.service.get(agent.id)!;
    assert.equal(rolled.spentTodayUsdCents, 0);
    assert.equal(rolled.runsToday, 0);

    // Workspace rolling spend cap rejection blocks run
    harness.founderState.saveRollingSpendCaps({
      dailyUsdCents: 10,
      weeklyUsdCents: 100,
      monthlyUsdCents: 500,
    });
    const capBlocked = await harness.service.run(
      agent.id,
      "Try over global cap",
    );
    assert.equal(capBlocked.activity.status, "blocked");
  } finally {
    harness.cleanup();
  }
});

test("Chief of Staff briefing produces priorities and owner-approval-required proposals without executing", async () => {
  const harness = createTestHarness({
    proactiveState: {
      config: {
        enabled: true,
        paused: false,
        intervalMinutes: 30,
        quietHoursEnabled: false,
        quietHoursStart: "22:00",
        quietHoursEnd: "07:00",
        monitors: {
          email: true,
          calendar: true,
          github: true,
          watchedUrls: [],
        },
      },
      items: [],
      activeItems: [
        {
          id: "inbox_1",
          fingerprint: "github:pr:teyrin:42",
          source: "github",
          severity: "urgent",
          title: "PR #42 needs security audit",
          summary: "Open PR touches IPC handlers",
          status: "unread",
          createdAt: "2026-12-09T09:00:00.000Z",
          updatedAt: "2026-12-09T09:00:00.000Z",
        },
      ],
      unreadCount: 1,
      recentRuns: [],
      lastRun: null,
      auditTrail: [],
    },
  });
  try {
    const chief = harness.service.create({
      name: "Chief",
      roleTemplate: "chief_of_staff",
      assignedProjectIds: ["proj_core"],
    });
    const eng = harness.service.create({
      name: "Eng Lead",
      roleTemplate: "engineering_lead",
      assignedProjectIds: ["proj_core", "proj_web"],
    });

    const briefing = await harness.service.chiefOfStaffReview(chief.id);
    assert.equal(briefing.agentId, chief.id);
    assert.equal(briefing.activeSpecialistCount, 1);
    assert.equal(briefing.activeProjectCount, 2);
    assert.equal(briefing.pendingInboxCount, 1);
    assert.ok(briefing.priorities.length >= 1);
    assert.ok(briefing.proposals.length >= 1);
    assert.equal(briefing.proposals[0]!.targetAgentId, eng.id);
    assert.equal(briefing.proposals[0]!.requiresOwnerApproval, true);
    // Chief of Staff review never executes specialists without owner approval
    assert.equal(harness.service.get(eng.id)!.runsToday, 0);
  } finally {
    harness.cleanup();
  }
});

test("pause, resume, pauseAll, and revokePermissions enforce schedule containment and clear grants atomically", async () => {
  const harness = createTestHarness();
  try {
    const sched = createTestSchedule(harness.scheduler, "Containment Sched");
    const a1 = harness.service.create({
      name: "Agent One",
      roleTemplate: "engineering_lead",
      approvedTools: ["repo.read", "tests.run"],
      permittedFolderIds: ["folder_1"],
      memoryScope: "project",
      sharedProjectMemoryIds: ["proj_1"],
      triggers: [
        {
          id: "t1",
          kind: "schedule",
          enabled: true,
          cooldownMinutes: 10,
          scheduleId: sched.scheduleId,
        },
      ],
    });
    harness.service.linkSchedule(a1.id, sched.scheduleId);
    const a2 = harness.service.create({
      name: "Agent Two",
      roleTemplate: "personal_assistant",
    });

    const paused = await harness.service.pause(a1.id);
    assert.equal(paused.status, "paused");
    assert.equal(harness.scheduler.get(sched.scheduleId).status, "paused");

    const blockedWhilePaused = await harness.service.run(a1.id, "Should block");
    assert.equal(blockedWhilePaused.activity.status, "blocked");

    const resumed = await harness.service.resume(a1.id);
    assert.equal(resumed.status, "active");
    assert.equal(harness.scheduler.get(sched.scheduleId).status, "active");

    const revoked = await harness.service.revokePermissions(a1.id);
    assert.deepEqual(revoked.approvedTools, []);
    assert.deepEqual(revoked.permittedFolderIds, []);
    assert.deepEqual(revoked.sharedProjectMemoryIds, []);
    assert.equal(revoked.memoryScope, "agent_private");
    assert.equal(revoked.triggers[0]!.enabled, false);
    assert.equal(harness.scheduler.get(sched.scheduleId).status, "paused");

    const pauseAllResult = await harness.service.pauseAll();
    assert.equal(pauseAllResult.pausedCount, 2);
    assert.equal(harness.service.get(a1.id)!.status, "paused");
    assert.equal(harness.service.get(a2.id)!.status, "paused");
  } finally {
    harness.cleanup();
  }
});

test("main-ipc-agents registers all 16 channels with secureHandle, enforces capabilities, and validates inputs", async () => {
  const harness = createTestHarness();
  try {
    const handlers = new Map<
      string,
      {
        readonly capability: ControlPlaneCapabilityV2;
        readonly handler: (...args: unknown[]) => unknown;
      }
    >();

    const mockContext = {
      requireFounderRuntime: () => ({
        persistentAgents: harness.service,
      }),
      secureHandle: (
        channel: string,
        capability: ControlPlaneCapabilityV2,
        handler: (...args: unknown[]) => unknown,
      ) => {
        handlers.set(channel, { capability, handler });
      },
    } as unknown as MainIpcContext;

    registerPersistentAgentsIpc(mockContext);

    const expectedChannels = [
      "teyrin:agents:list",
      "teyrin:agents:templates",
      "teyrin:agents:create",
      "teyrin:agents:update",
      "teyrin:agents:delete",
      "teyrin:agents:pause",
      "teyrin:agents:resume",
      "teyrin:agents:pause-all",
      "teyrin:agents:revoke-permissions",
      "teyrin:agents:memory:list",
      "teyrin:agents:memory:add",
      "teyrin:agents:memory:delete",
      "teyrin:agents:activity:list",
      "teyrin:agents:run",
      "teyrin:agents:chief-of-staff:review",
      "teyrin:agents:chief-of-staff:latest",
      "teyrin:agents:chief-of-staff:approve-proposal",
      "teyrin:agents:chief-of-staff:hide-proposal-result",
      "teyrin:agents:chief-of-staff:dismiss-proposal",
      "teyrin:agents:delegate",
    ];
    assert.deepEqual([...handlers.keys()], expectedChannels);

    // Invoke key IPC handlers end-to-end
    const templates = await handlers.get("teyrin:agents:templates")!.handler();
    assert.equal(
      (templates as typeof PERSISTENT_AGENT_TEMPLATES_V1).length,
      10,
    );

    const chief = (await handlers.get("teyrin:agents:create")!.handler({
      name: "IPC Chief",
      roleTemplate: "chief_of_staff",
      maxDelegationDepth: 1,
    })) as { id: string };
    const specialist = (await handlers.get("teyrin:agents:create")!.handler({
      name: "IPC Specialist",
      roleTemplate: "research_scientist",
    })) as { id: string };

    const updated = (await handlers
      .get("teyrin:agents:update")!
      .handler(specialist.id, { purpose: "Updated via IPC" })) as {
      purpose: string;
    };
    assert.equal(updated.purpose, "Updated via IPC");

    const mem = (await handlers
      .get("teyrin:agents:memory:add")!
      .handler(specialist.id, { content: "IPC memory item" })) as {
      id: string;
    };
    const memList = (await handlers
      .get("teyrin:agents:memory:list")!
      .handler(specialist.id)) as readonly unknown[];
    assert.equal(memList.length, 1);

    const runRes = (await handlers
      .get("teyrin:agents:run")!
      .handler(specialist.id, "Summarise task")) as {
      activity: { status: string };
    };
    assert.equal(runRes.activity.status, "completed");

    const briefing = (await handlers
      .get("teyrin:agents:chief-of-staff:review")!
      .handler(chief.id)) as { proposals: readonly unknown[] };
    assert.equal(briefing.proposals.length, 0);

    const delDenied = (await handlers.get("teyrin:agents:delegate")!.handler({
      parentAgentId: chief.id,
      targetAgentId: specialist.id,
      objective: "Run unapproved",
      approvedByOwner: false,
    })) as { activity: { status: string } };
    assert.equal(delDenied.activity.status, "denied");

    const delApproved = (await handlers.get("teyrin:agents:delegate")!.handler({
      parentAgentId: chief.id,
      targetAgentId: specialist.id,
      objective: "Run approved",
      approvedByOwner: true,
    })) as { activity: { status: string } };
    assert.equal(delApproved.activity.status, "completed");

    await handlers.get("teyrin:agents:pause")!.handler(specialist.id);
    await handlers.get("teyrin:agents:resume")!.handler(specialist.id);
    await handlers
      .get("teyrin:agents:revoke-permissions")!
      .handler(specialist.id);
    await handlers.get("teyrin:agents:pause-all")!.handler();

    const activities = (await handlers
      .get("teyrin:agents:activity:list")!
      .handler()) as readonly unknown[];
    assert.ok(activities.length >= 6);

    const delMem = (await handlers
      .get("teyrin:agents:memory:delete")!
      .handler(specialist.id, mem.id)) as { deleted: boolean };
    assert.equal(delMem.deleted, true);

    const delAgent = (await handlers
      .get("teyrin:agents:delete")!
      .handler(specialist.id)) as { deleted: boolean };
    assert.equal(delAgent.deleted, true);

    // Reject invalid IPC arguments
    assert.throws(
      () => handlers.get("teyrin:agents:create")!.handler({ name: "" }),
      TypeError,
    );
    assert.throws(
      () => handlers.get("teyrin:agents:run")!.handler("../bad", "obj"),
      TypeError,
    );
    assert.throws(
      () =>
        handlers.get("teyrin:agents:delegate")!.handler({
          parentAgentId: chief.id,
          targetAgentId: chief.id,
          objective: "x",
          approvedByOwner: "yes",
        }),
      TypeError,
    );
  } finally {
    harness.cleanup();
  }
});

test("repeated quiet-day Chief of Staff briefings ignore prior briefing logs and skip AI synthesis", async () => {
  const harness = createTestHarness();
  let synthCalls = 0;
  try {
    const service = new PersistentAgentsServiceV1({
      founderState: harness.founderState,
      usageLog: harness.usageLog,
      now: () => new Date(Date.parse("2026-12-30T09:00:00.000Z")),
      hasGoogleWorkspaceConnected: () => false,
      hasMicrosoftWorkspaceConnected: () => false,
      synthesizeBriefing: async () => {
        synthCalls += 1;
        return {
          headline: "Inbox and calendar are fresh.",
          priorities: ["No active approvals"],
          sections: [
            {
              kind: "moved",
              title: "What moved",
              items: [
                "Chief of Staff briefing generated (0 proposals awaiting owner approval).",
              ],
            },
          ],
          summary: "Inbox and calendar are fresh with nothing waiting.",
        };
      },
    });

    const first = await service.chiefOfStaffReview();
    assert.equal(synthCalls, 0);
    assert.equal(first.usedAiSynthesis, false);
    assert.equal(first.headline, "Ready when you are.");
    assert.equal(
      first.summary,
      "Nothing scheduled or waiting yet. Tap Brief me any time, or add a routine with +.",
    );
    assert.deepEqual(first.priorities, []);
    assert.equal(first.sections, undefined);
    assert.doesNotMatch(first.summary, /inbox|calendar|fresh/iu);
    assert.ok(
      service.listActivity().some((entry) => entry.kind === "briefing"),
    );

    // Second run still sees the prior kind==="briefing" entry and must ignore it.
    const second = await service.chiefOfStaffReview();
    assert.equal(synthCalls, 0);
    assert.equal(second.usedAiSynthesis, false);
    assert.equal(second.headline, "Ready when you are.");
    assert.equal(
      second.summary,
      "Nothing scheduled or waiting yet. Tap Brief me any time, or add a routine with +.",
    );
    assert.deepEqual(second.priorities, []);
    assert.equal(second.sections, undefined);
    assert.doesNotMatch(second.summary, /inbox|calendar|fresh/iu);
  } finally {
    harness.cleanup();
  }
});

test("connected quiet mailbox and calendar emit All quiet today with no padded sections", async () => {
  const harness = createTestHarness();
  let synthCalls = 0;
  try {
    const service = new PersistentAgentsServiceV1({
      founderState: harness.founderState,
      usageLog: harness.usageLog,
      now: () => new Date(Date.parse("2026-12-30T09:00:00.000Z")),
      hasGoogleWorkspaceConnected: () => true,
      hasMicrosoftWorkspaceConnected: () => false,
      getSourceCoverage: () => [
        {
          checkedAt: "2026-12-30T08:55:00.000Z",
          detail: "0 items checked",
          source: "inbox",
          status: "fresh",
        },
        {
          checkedAt: "2026-12-30T08:55:00.000Z",
          detail: "0 items checked",
          source: "calendar",
          status: "fresh",
        },
        {
          detail: "Turned off.",
          source: "commitments",
          status: "off",
        },
        {
          detail: "0 active",
          source: "specialists",
          status: "ok",
        },
      ],
      synthesizeBriefing: async () => {
        synthCalls += 1;
        return {
          headline: "Should not run",
          priorities: ["Should not run"],
          summary: "Should not run",
        };
      },
    });

    const first = await service.chiefOfStaffReview();
    const second = await service.chiefOfStaffReview();
    for (const briefing of [first, second]) {
      assert.equal(briefing.usedAiSynthesis, false);
      assert.equal(briefing.headline, "All quiet today.");
      assert.equal(
        briefing.summary,
        "Nothing waiting in your connected inbox or calendar right now.",
      );
      assert.deepEqual(briefing.priorities, []);
      assert.equal(briefing.sections, undefined);
    }
    assert.equal(synthCalls, 0);
  } finally {
    harness.cleanup();
  }
});

test("non-quiet AI briefing synthesis strips negative placeholder bullets and drops empty sections", async () => {
  const harness = createTestHarness();
  try {
    let returnAllPlaceholders = false;
    const service = new PersistentAgentsServiceV1({
      founderState: harness.founderState,
      usageLog: harness.usageLog,
      now: () => new Date(Date.parse("2026-12-30T09:00:00.000Z")),
      synthesizeBriefing: async () =>
        returnAllPlaceholders
          ? {
              headline: "Specialist standing by.",
              priorities: ["Ready for your next task."],
              sections: [
                {
                  kind: "decisions",
                  title: "Decisions",
                  items: ["No open alerts", "No pending updates"],
                },
                {
                  kind: "moved",
                  title: "What moved",
                  items: ["Nothing active.", "None."],
                },
              ],
              summary: "One specialist is standing by.",
            }
          : {
              headline: "One specialist standing by.",
              priorities: ["Review PR #42 when convenient."],
              sections: [
                {
                  kind: "decisions",
                  title: "Decisions",
                  items: [
                    "No active approval requests",
                    "0 proposals awaiting owner approval",
                  ],
                },
                {
                  kind: "commitments",
                  title: "Commitments",
                  items: [
                    "No commitments active",
                    "None pending.",
                    "Nothing waiting.",
                  ],
                },
                {
                  kind: "moved",
                  title: "What moved",
                  items: [
                    "Chief of Staff briefing generated (0 proposals awaiting owner approval).",
                    "Eng Lead reviewed PR #42",
                  ],
                },
                {
                  kind: "waiting",
                  title: "Waiting on you",
                  items: [
                    "No approval yet from legal for £50k contract",
                    "No update from landlord on lease renewal",
                    "No alert fired after overnight backup failed",
                  ],
                },
              ],
              summary: "One specialist completed a review.",
            },
    });
    service.create({
      name: "Eng Lead",
      roleTemplate: "engineering_lead",
    });

    const filtered = await service.chiefOfStaffReview();
    assert.equal(filtered.usedAiSynthesis, true);
    assert.deepEqual(filtered.sections, [
      {
        kind: "moved",
        title: "What moved",
        items: ["Eng Lead reviewed PR #42"],
      },
      {
        kind: "waiting",
        title: "Waiting on you",
        items: [
          "No approval yet from legal for £50k contract",
          "No update from landlord on lease renewal",
          "No alert fired after overnight backup failed",
        ],
      },
    ]);

    returnAllPlaceholders = true;
    const allDropped = await service.chiefOfStaffReview();
    assert.equal(allDropped.usedAiSynthesis, true);
    assert.equal(allDropped.sections, undefined);
  } finally {
    harness.cleanup();
  }
});

test("connected quiet inbox-only coverage does not claim calendar is checked", async () => {
  const harness = createTestHarness();
  try {
    const service = new PersistentAgentsServiceV1({
      founderState: harness.founderState,
      usageLog: harness.usageLog,
      now: () => new Date(Date.parse("2026-12-30T09:00:00.000Z")),
      hasGoogleWorkspaceConnected: () => true,
      getSourceCoverage: () => [
        {
          checkedAt: "2026-12-30T08:55:00.000Z",
          detail: "0 items checked",
          source: "inbox",
          status: "fresh",
        },
        {
          detail: "No calendar connected.",
          source: "calendar",
          status: "not_connected",
        },
      ],
    });
    const briefing = await service.chiefOfStaffReview();
    assert.equal(briefing.headline, "All quiet today.");
    assert.equal(
      briefing.summary,
      "Nothing waiting in your connected inbox right now.",
    );
    assert.doesNotMatch(briefing.summary, /calendar/iu);
  } finally {
    harness.cleanup();
  }
});

test("the briefing lists what the owner still has to do, soonest first, without sending it to a model", async () => {
  const harness = createTestHarness();
  let synthCalls = 0;
  const updatedAt = "2026-12-31T08:00:00.000Z";
  let items = [
    { text: "Send the welcome email", updatedAt },
    { text: "Launch on 14 February", updatedAt },
    { text: "Ring the book printer by 9th January.", updatedAt },
    { text: "Post the parcels on 31 December 2026", updatedAt },
    { text: "Renew the van tax by 29 December 2026", updatedAt },
    { text: "Order chairs by 2026-11-02", updatedAt },
    { text: "Tidy the loft", updatedAt: "2026-08-01T08:00:00.000Z" },
  ];
  try {
    const service = new PersistentAgentsServiceV1({
      founderState: harness.founderState,
      usageLog: harness.usageLog,
      now: () => new Date(2026, 11, 31, 9),
      getOpenItems: () => items,
      synthesizeBriefing: async () => {
        synthCalls += 1;
        return undefined;
      },
    });
    const briefing = await service.chiefOfStaffReview();
    assert.equal(briefing.headline, "5 things on your list.");
    assert.equal(
      briefing.summary,
      "Next up: Post the parcels on 31 December 2026.",
    );
    assert.deepEqual(briefing.sections, [
      {
        kind: "today",
        title: "Today",
        items: ["Post the parcels on 31 December 2026"],
      },
      {
        kind: "commitments",
        title: "Open commitments",
        items: [
          "Ring the book printer by 9th January.",
          "Launch on 14 February",
          "Renew the van tax by 29 December 2026 (date has passed)",
          "Send the welcome email",
        ],
      },
    ]);
    assert.equal(synthCalls, 0);

    // The way a model tends to phrase it: the first date is not the deadline.
    items = [
      {
        text: "Shop launch on 14 February 2027. Open item: write the welcome email.",
        updatedAt,
      },
      {
        text: "Shop launches 14 February 2027. Open item: book the printer by 9 January 2027.",
        updatedAt,
      },
    ];
    service.create({ name: "Helper", roleTemplate: "research_scientist" });
    const withHelper = await service.chiefOfStaffReview();
    assert.equal(withHelper.headline, "2 things on your list.");
    assert.equal(
      withHelper.summary,
      "Next up: Book the printer by 9 January 2027.",
    );
    assert.deepEqual(
      withHelper.sections?.find(({ kind }) => kind === "commitments")?.items,
      [
        "Book the printer by 9 January 2027.",
        "Write the welcome email (Shop launch on 14 February 2027)",
      ],
    );
    service.delete(service.list()[0]!.id);

    items = [];
    assert.equal(
      (await service.chiefOfStaffReview()).headline,
      "Ready when you are.",
    );
  } finally {
    harness.cleanup();
  }
});
