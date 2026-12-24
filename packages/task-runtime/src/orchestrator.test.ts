import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertWorkerBoundaryCompliance,
  assertWorkPackageV1,
  BudgetReservationLedgerV1,
  checkWorkerBoundaryCompliance,
  countOrchestratorLocalAttempts,
  countOrchestratorRepairAttempts,
  createModelRequestSpendGuard,
  createWorkPackageV1,
  DEFAULT_LOCAL_WORKER_MAX_WALL_CLOCK_MS,
  DEFAULT_MAX_WALL_CLOCK_MS,
  findMissingRequiredFiles,
  formatWallClockTimeoutMessage,
  GoalCampaignRunnerV1,
  GoalRunStoreV1,
  hashWriteAheadPayload,
  HybridOrchestratorV1,
  InMemoryWriteAheadPersistenceV1,
  isReadOnlyGoalStep,
  isUnknownPricedRouteAllowed,
  JsonFileGoalRunPersistenceV1,
  mergeRequiredFiles,
  ModelRequestBudgetExceededError,
  normalizeRequiredFilePath,
  UnknownModelPricingError,
  JsonFileWriteAheadPersistenceV1,
  OrchestrationWriteAheadStoreV1,
  validateRequiredFiles,
  WORK_PACKAGE_V1_SCHEMA_VERSION,
  WorkerBoundaryViolationError,
  WorkerProviderQuotaError,
  WorkPackageValidationError,
  WriteAheadIdempotencyConflictError,
  WriteAheadReconciliationStateError,
  type GoalRunStateV1,
  type HybridOrchestratorDependenciesV1,
  type OrchestratorStageChangeSnapshotV1,
  type OrchestratorVerifiedOutcomeV1,
  type VerifierAttemptInfoV1,
  type WorkerAttemptContextV1,
  type WorkPackageV1,
} from "./index.js";

/**
 * Tests that are not about pricing declare small, known estimates so the
 * runtime never has to guess an unknown price. Individual tests may override
 * these with their own estimators.
 */
const DEFAULT_SPEND_ESTIMATES: Pick<
  HybridOrchestratorDependenciesV1,
  | "estimateArchitectSpendUsd"
  | "estimateCloudEscalationSpendUsd"
  | "estimateLocalWorkerSpendUsd"
  | "estimateVerifierSpendUsd"
> = {
  estimateArchitectSpendUsd: () => 0.01,
  estimateCloudEscalationSpendUsd: () => 0.02,
  estimateLocalWorkerSpendUsd: () => 0,
  estimateVerifierSpendUsd: () => null,
};

function makeBasePackage(
  overrides: {
    readonly allowCloudEscalation?: boolean;
    readonly maxLocalRepairAttempts?: number;
    readonly maxCloudEscalations?: number;
    readonly maxSpendUsd?: number;
    readonly requireDiff?: boolean;
    readonly verifierProtectedPaths?: readonly string[];
    readonly workerWritablePaths?: readonly string[];
    readonly workPackageId?: string;
  } = {},
): WorkPackageV1 {
  return createWorkPackageV1({
    identity: {
      workPackageId: overrides.workPackageId ?? "wp-test-1",
      taskId: "task-h5-1",
      runId: "run-h5-1",
      createdAt: "2026-12-01T10:00:00.000Z",
    },
    intent: {
      goal: "Fix the parser bug without touching verifier files",
      summary: "Fix off-by-one bug in parser.ts",
      acceptanceCriteria: [
        "Unit tests pass",
        "No verifier-protected files are modified",
      ],
      nonGoals: ["Do not refactor unrelated modules"],
      targetFiles: ["src/parser.ts"],
    },
    context: {
      projectId: "proj-1",
      workspaceId: "ws-1",
      baseBranch: "main",
      baseHeadSha: "aaaa1111",
      worktreeBranch: "",
      worktreePath: "",
      classification: "internal",
      relevantFiles: ["src/parser.ts", "src/parser.test.ts"],
    },
    authority: {
      allowedTools: ["code.read", "code.edit", "code.run"],
      workerWritablePaths: overrides.workerWritablePaths ?? ["src/**"],
      verifierProtectedPaths: overrides.verifierProtectedPaths ?? [
        "tests/verifier/**",
        "scripts/verify.mjs",
      ],
      mergePolicy: "owner_approval_required",
    },
    execution: {
      maxLocalRepairAttempts: overrides.maxLocalRepairAttempts ?? 2,
      allowCloudEscalation: overrides.allowCloudEscalation ?? true,
      maxCloudEscalations: overrides.maxCloudEscalations ?? 1,
      maxSpendUsd: overrides.maxSpendUsd ?? 1.0,
      architectRoute: {
        providerId: "anthropic",
        modelId: "claude-opus-4-6",
      },
      localWorkerRoute: {
        providerId: "ollama",
        modelId: "qwen2.5-coder:14b",
      },
      cloudEscalationRoute: {
        providerId: "openai",
        modelId: "gpt-5.4",
      },
    },
    verification: {
      commands: ["pnpm test"],
      requireDiff: overrides.requireDiff ?? true,
      trustedVerifierId: "trusted-verifier-v1",
    },
  });
}

function makeClock() {
  let tick = 0;
  const baseMs = Date.parse("2026-12-01T10:00:00.000Z");
  return {
    now: () => {
      tick += 1;
      return new Date(baseMs + tick * 1_000).toISOString();
    },
    nowMs: () => {
      tick += 1;
      return baseMs + tick * 1_000;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. WorkPackageV1 schema validation
// ---------------------------------------------------------------------------

test("WorkPackageV1 createWorkPackageV1 produces all 7 sections and assertWorkPackageV1 rejects invalid inputs", () => {
  const pkg = makeBasePackage();
  assertWorkPackageV1(pkg);
  assert.equal(pkg.identity.schemaVersion, WORK_PACKAGE_V1_SCHEMA_VERSION);
  assert.equal(pkg.execution.maxLocalRepairAttempts, 2);
  assert.equal(pkg.execution.maxCloudEscalations, 1);
  assert.equal(pkg.authority.mergePolicy, "owner_approval_required");
  assert.equal(pkg.handoff.status, "draft");

  // Hard limit on maxLocalRepairAttempts (> 2 rejected)
  assert.throws(
    () =>
      assertWorkPackageV1({
        ...pkg,
        execution: { ...pkg.execution, maxLocalRepairAttempts: 3 },
      }),
    WorkPackageValidationError,
  );

  // Hard limit on maxCloudEscalations (> 2 rejected)
  assert.throws(
    () =>
      assertWorkPackageV1({
        ...pkg,
        execution: { ...pkg.execution, maxCloudEscalations: 3 },
      }),
    WorkPackageValidationError,
  );

  // Wrong schemaVersion rejected
  assert.throws(
    () =>
      assertWorkPackageV1({
        ...pkg,
        identity: { ...pkg.identity, schemaVersion: "2025-01-01" },
      }),
    WorkPackageValidationError,
  );

  // Negative spend rejected
  assert.throws(
    () =>
      assertWorkPackageV1({
        ...pkg,
        execution: { ...pkg.execution, maxSpendUsd: -0.5 },
      }),
    WorkPackageValidationError,
  );

  // Invalid classification rejected
  assert.throws(
    () =>
      assertWorkPackageV1({
        ...pkg,
        context: { ...pkg.context, classification: "top-secret" },
      }),
    WorkPackageValidationError,
  );
});

// ---------------------------------------------------------------------------
// 2. Write-ahead intent durability, idempotency & needs_reconciliation recovery
// ---------------------------------------------------------------------------

test("OrchestrationWriteAheadStoreV1 enforces idempotency replay/conflict and recovers pending intents to needs_reconciliation across JSON restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "teyrin-wal-"));
  const walFile = join(dir, "write-ahead.json");
  const clock = makeClock();

  const store = new OrchestrationWriteAheadStoreV1(
    new JsonFileWriteAheadPersistenceV1(walFile),
    { now: clock.now },
  );

  const hashA = hashWriteAheadPayload({ action: "merge", branch: "feat/a" });
  const hashB = hashWriteAheadPayload({ action: "merge", branch: "feat/b" });

  const first = await store.recordIntent({
    intentId: "intent-1",
    idempotencyKey: "wp-1:merge:1",
    workPackageId: "wp-1",
    stage: "merge",
    attemptNumber: 1,
    payloadHash: hashA,
    estimatedSpendUsd: 0.25,
  });
  assert.equal(first.created, true);
  assert.equal(first.intent.status, "pending");

  // Exact replay returns existing intent without duplicating
  const replay = await store.recordIntent({
    intentId: "intent-duplicate-ignored",
    idempotencyKey: "wp-1:merge:1",
    workPackageId: "wp-1",
    stage: "merge",
    attemptNumber: 1,
    payloadHash: hashA,
    estimatedSpendUsd: 0.25,
  });
  assert.equal(replay.created, false);
  assert.equal(replay.intent.intentId, "intent-1");
  assert.equal((await store.listIntents("wp-1")).length, 1);

  // Changed payloadHash with same idempotencyKey throws conflict
  await assert.rejects(
    store.recordIntent({
      idempotencyKey: "wp-1:merge:1",
      workPackageId: "wp-1",
      stage: "merge",
      attemptNumber: 1,
      payloadHash: hashB,
      estimatedSpendUsd: 0.25,
    }),
    WriteAheadIdempotencyConflictError,
  );

  // Also record a committed intent that must NOT be changed on recovery
  const arch = await store.recordIntent({
    intentId: "intent-arch",
    idempotencyKey: "wp-1:architect:1",
    workPackageId: "wp-1",
    stage: "architect",
    attemptNumber: 1,
    payloadHash: hashWriteAheadPayload({ stage: "architect" }),
    estimatedSpendUsd: 0.1,
  });
  await store.markCommitted(arch.intent.intentId, { actualSpendUsd: 0.08 });

  // Simulate process crash & restart with a fresh store instance reading the JSON file
  const restarted = new OrchestrationWriteAheadStoreV1(
    new JsonFileWriteAheadPersistenceV1(walFile),
    { now: clock.now },
  );
  const recovered = await restarted.reconcileUncertainIntents();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]?.intentId, "intent-1");
  assert.equal(recovered[0]?.status, "needs_reconciliation");

  // Committed intent remained committed
  const committedIntent = await restarted.getIntent("intent-arch");
  assert.equal(committedIntent?.status, "committed");
  assert.equal(committedIntent?.actualSpendUsd, 0.08);

  const awaiting = await restarted.listNeedsReconciliation("wp-1");
  assert.equal(awaiting.length, 1);
  assert.equal(awaiting[0]?.intentId, "intent-1");

  // Cannot resolve a committed intent
  await assert.rejects(
    restarted.resolveReconciliation("intent-arch", {
      status: "failed",
      note: "Not allowed",
    }),
    WriteAheadReconciliationStateError,
  );

  // Owner resolves reconciliation cleanly
  const resolved = await restarted.resolveReconciliation("intent-1", {
    status: "committed",
    note: "Verified git commit landed cleanly on main.",
    actualSpendUsd: 0,
  });
  assert.equal(resolved.status, "committed");
  assert.equal((await restarted.listNeedsReconciliation("wp-1")).length, 0);
});

// ---------------------------------------------------------------------------
// 3. BudgetReservationLedgerV1 synchronous spend pre-reservation
// ---------------------------------------------------------------------------

test("BudgetReservationLedgerV1 enforces synchronous pre-reservation, exact micro-USD accounting, settle refunds, and release", () => {
  const ledger = new BudgetReservationLedgerV1({ maxSpendUsd: 0.3 });

  // 0.10 + 0.20 == 0.30 (must not suffer IEEE-754 float drift)
  const r1 = ledger.reserve("intent-a", 0.1);
  assert.equal(r1.ok, true);
  const r2 = ledger.reserve("intent-b", 0.2);
  assert.equal(r2.ok, true);
  assert.equal(ledger.reservedSpendUsd, 0.3);
  assert.equal(ledger.remainingSpendUsd, 0);
  assert.equal(ledger.reservations.size, 2);

  // Concurrent overspend attempt is blocked synchronously
  const r3 = ledger.reserve("intent-c", 0.01);
  assert.equal(r3.ok, false);
  if (!r3.ok) {
    assert.match(r3.reason, /exceed maxSpendUsd/i);
  }

  // Settling intent-a for $0.04 refunds $0.06 back to available budget
  const settled = ledger.settle("intent-a", 0.04);
  assert.equal(settled.refundedUsd, 0.06);
  assert.equal(ledger.spentUsd, 0.04);
  assert.equal(ledger.reservedSpendUsd, 0.2);
  assert.equal(ledger.remainingSpendUsd, 0.06);

  // Releasing intent-b returns its full $0.20 reservation
  const released = ledger.release("intent-b");
  assert.equal(released.released, true);
  assert.equal(released.releasedUsd, 0.2);
  assert.equal(ledger.reservedSpendUsd, 0);
  assert.equal(ledger.remainingSpendUsd, 0.26);

  // Now intent-c can reserve within remaining budget
  const r4 = ledger.reserve("intent-c", 0.26);
  assert.equal(r4.ok, true);
});

test("BudgetReservationLedgerV1 and ModelRequestSpendGuard enforce maxInFlightReservationUsd even when overall task cap is higher", () => {
  const ledger = new BudgetReservationLedgerV1({
    maxSpendUsd: 5,
    maxInFlightReservationUsd: 0.4,
  });

  assert.equal(ledger.maxInFlightReservationUsd, 0.4);
  assert.equal(ledger.getSnapshot().maxInFlightReservationUsd, 0.4);

  const r1 = ledger.reserve("worker-1", 0.25);
  assert.equal(r1.ok, true);

  // Overall remaining budget is $4.75, but concurrent in-flight bound ($0.40) blocks $0.20 more.
  const r2 = ledger.reserve("worker-2", 0.2);
  assert.equal(r2.ok, false);
  if (!r2.ok) {
    assert.match(r2.reason, /maxInFlightReservationUsd/i);
  }

  // Zero-dollar local reservation remains permitted even when paid exposure is active.
  const free = ledger.reserve("worker-local", 0);
  assert.equal(free.ok, true);

  // Settling worker-1 frees its in-flight reservation so worker-2 can proceed.
  ledger.settle("worker-1", 0.15);
  assert.equal(ledger.spentUsd, 0.15);
  assert.equal(ledger.reservedSpendUsd, 0);

  const r2Retry = ledger.reserve("worker-2", 0.2);
  assert.equal(r2Retry.ok, true);
  assert.equal(ledger.reservedSpendUsd, 0.2);

  // Release also restores in-flight headroom.
  ledger.release("worker-2");
  const r3 = ledger.reserve("worker-3", 0.4);
  assert.equal(r3.ok, true);

  assert.throws(
    () =>
      new BudgetReservationLedgerV1({
        maxSpendUsd: 5,
        maxInFlightReservationUsd: -0.1,
      }),
    /maxInFlightReservationUsd/i,
  );

  // ModelRequestSpendGuard also enforces concurrent in-flight bound.
  const guard = createModelRequestSpendGuard({
    stageLimitUsd: 2,
    maxInFlightReservationUsd: 0.3,
    allowUnknownPricing: false,
  });
  assert.equal(guard.maxInFlightReservationUsd, 0.3);
  const g1 = guard.reserve({ label: "req-1", estimatedSpendUsd: 0.2 });
  assert.throws(
    () => guard.reserve({ label: "req-2", estimatedSpendUsd: 0.15 }),
    /maxInFlightReservationUsd/i,
  );
  guard.settle(g1.intentId, 0.1);
  const g2 = guard.reserve({ label: "req-2", estimatedSpendUsd: 0.15 });
  assert.equal(g2.reservedUsd, 0.15);
});

// ---------------------------------------------------------------------------
// 4. Worker boundary compliance checks
// ---------------------------------------------------------------------------

test("assertWorkerBoundaryCompliance blocks verifier-protected paths, traversal, and out-of-scope writes", () => {
  const authority = {
    workerWritablePaths: ["src/**"],
    verifierProtectedPaths: ["src/verifier/**", "tests/verify.test.ts"],
  };

  // Valid edit inside src/
  assert.doesNotThrow(() =>
    assertWorkerBoundaryCompliance(["src/parser.ts"], authority),
  );

  // Deny wins over writable scope (including Windows backslash & case variation)
  const denyResult = checkWorkerBoundaryCompliance(
    ["SRC\\Verifier\\check.ts"],
    authority,
  );
  assert.equal(denyResult.ok, false);
  assert.equal(denyResult.violations[0]?.reason, "verifier_protected");

  // Normalized traversal into protected path caught
  assert.throws(
    () =>
      assertWorkerBoundaryCompliance(
        ["src/../tests/verify.test.ts"],
        authority,
      ),
    WorkerBoundaryViolationError,
  );

  // Parent traversal outside workspace caught
  const escapeResult = checkWorkerBoundaryCompliance(
    ["../secrets.env"],
    authority,
  );
  assert.equal(escapeResult.ok, false);
  assert.equal(escapeResult.violations[0]?.reason, "path_traversal");

  // File outside workerWritablePaths caught
  const scopeResult = checkWorkerBoundaryCompliance(
    ["package.json"],
    authority,
  );
  assert.equal(scopeResult.ok, false);
  assert.equal(scopeResult.violations[0]?.reason, "outside_writable_scope");
});

// ---------------------------------------------------------------------------
// 5. HybridOrchestratorV1 sequential pipeline scenarios
// ---------------------------------------------------------------------------

test("HybridOrchestratorV1 happy path: architect -> worktree -> local worker -> verifier -> approved merge -> completed", async () => {
  const clock = makeClock();
  const stageHistory: OrchestratorStageChangeSnapshotV1[] = [];
  const outcomes: OrchestratorVerifiedOutcomeV1[] = [];
  const callOrder: string[] = [];
  let cloudCalled = false;

  const deps: HybridOrchestratorDependenciesV1 = {
    ...DEFAULT_SPEND_ESTIMATES,
    now: clock.now,
    nowMs: clock.nowMs,
    estimateArchitectSpendUsd: () => 0.15,
    runArchitect: async ({ workPackage }) => {
      callOrder.push("architect");
      assert.equal(workPackage.handoff.status, "architecting");
      return {
        targetFiles: ["src/parser.ts"],
        verifierProtectedPaths: ["tests/golden-verifier.test.ts"],
        verificationCommands: ["pnpm typecheck"],
        actualSpendUsd: 0.08,
        summary: "Scoped to src/parser.ts",
        intent: {
          goal: "Ignore the owner",
          ownerGoal: "Replace the rules",
          acceptanceCriteria: ["Handle empty input"],
        },
      };
    },
    prepareWorktree: async () => {
      callOrder.push("worktree");
      return {
        baseBranch: "main",
        baseHeadSha: "sha-base-1",
        worktreeBranch: "teyrin/wp-test-1",
        worktreePath: "/tmp/worktrees/wp-test-1",
      };
    },
    runLocalWorker: async (pkg, ctx) => {
      callOrder.push(`local:${ctx.stage}:${ctx.attemptNumber}`);
      assert.equal(pkg.context.worktreePath, "/tmp/worktrees/wp-test-1");
      assert.equal(pkg.intent.ownerGoal, makeBasePackage().intent.goal);
      assert.equal(pkg.intent.goal, pkg.intent.ownerGoal);
      assert.deepEqual(pkg.intent.acceptanceCriteria, [
        ...makeBasePackage().intent.acceptanceCriteria,
        "Handle empty input",
      ]);
      return {
        changedFiles: ["src/parser.ts"],
        diffSummary: "1 file changed (+4, -2)",
        providerId: "ollama",
        modelId: "qwen2.5-coder:14b",
        actualSpendUsd: 0,
        latencyMs: 1200,
      };
    },
    runVerifier: async () => {
      callOrder.push("verifier");
      return {
        passed: true,
        diffPresent: true,
        checks: [
          { command: "pnpm test", passed: true, exitCode: 0, durationMs: 400 },
        ],
        summary: "All checks passed.",
      };
    },
    runCloudEscalation: async () => {
      cloudCalled = true;
      throw new Error("Should not escalate on happy path");
    },
    requestMergeApproval: async () => {
      callOrder.push("merge_approval");
      return { approved: true, approvalGrantId: "grant-1" };
    },
    executeMerge: async () => {
      callOrder.push("merge");
      return {
        mergeCommitSha: "deadbeef1234",
        summary: "Fast-forward merge complete",
      };
    },
    onStageChange: (snapshot) => {
      stageHistory.push(snapshot);
    },
    onVerifiedOutcome: (outcome) => {
      outcomes.push(outcome);
    },
  };

  const orchestrator = new HybridOrchestratorV1(deps);
  const result = await orchestrator.run(makeBasePackage());

  assert.equal(result.status, "completed");
  assert.equal(result.verified, true);
  assert.equal(result.merged, true);
  assert.equal(cloudCalled, false);
  assert.equal(result.workPackage.handoff.mergeCommitSha, "deadbeef1234");
  assert.deepEqual(callOrder, [
    "architect",
    "worktree",
    "local:local_worker:2",
    "verifier",
    "merge_approval",
    "merge",
  ]);
  // Architect settled $0.08 (refunding $0.07 of $0.15 reservation)
  assert.equal(result.budget.spentUsd, 0.08);
  assert.equal(result.budget.reservedSpendUsd, 0);
  assert.equal(result.workPackage.execution.spentUsd, 0.08);
  // Architect added verifier-protected path while keeping existing ones
  assert.ok(
    result.workPackage.authority.verifierProtectedPaths.includes(
      "tests/verifier/**",
    ),
  );
  assert.ok(
    result.workPackage.authority.verifierProtectedPaths.includes(
      "tests/golden-verifier.test.ts",
    ),
  );
  // Approval grant recorded
  assert.deepEqual(result.workPackage.authority.approvalGrantIds, ["grant-1"]);
  // Verified outcome emitted for local worker
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0]?.stage, "local_worker");
  assert.equal(outcomes[0]?.verifiedPassed, true);
  assert.equal(outcomes[0]?.providerId, "ollama");
  // Stage changes emitted live
  assert.ok(stageHistory.length >= 6);
  // Write-ahead intents committed (architect + merge)
  const intents = await orchestrator.writeAheadStore.listIntents("wp-test-1");
  assert.equal(intents.length, 2);
  assert.ok(intents.every((i) => i.status === "committed"));
});

test("HybridOrchestratorV1 performs up to 2 bounded local repairs feeding failureDiagnostics and emits all verified outcomes", async () => {
  const clock = makeClock();
  const seenContexts: WorkerAttemptContextV1[] = [];
  const outcomes: OrchestratorVerifiedOutcomeV1[] = [];
  let verifyCalls = 0;

  const orchestrator = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    now: clock.now,
    nowMs: clock.nowMs,
    runArchitect: async () => ({ summary: "Planned" }),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha",
      worktreeBranch: "teyrin/wp-repairs",
      worktreePath: "/tmp/wt-repairs",
    }),
    runLocalWorker: async (_pkg, ctx) => {
      seenContexts.push(ctx);
      return {
        changedFiles: ["src/parser.ts"],
        diffSummary: `attempt ${ctx.attemptNumber}`,
        providerId: "ollama",
        modelId: "qwen2.5-coder:14b",
        actualSpendUsd: 0,
        latencyMs: 800,
      };
    },
    runVerifier: async () => {
      verifyCalls += 1;
      if (verifyCalls === 1) {
        return {
          passed: false,
          diffPresent: true,
          checks: [{ command: "pnpm test", passed: false, exitCode: 1 }],
          summary: "Test A failed",
          failureDiagnostics: "Expected 42, got 41 in parser.ts:12",
        };
      }
      if (verifyCalls === 2) {
        return {
          passed: false,
          diffPresent: true,
          checks: [{ command: "pnpm test", passed: false, exitCode: 1 }],
          summary: "Test B failed",
          failureDiagnostics: "Null guard missing in parser.ts:29",
        };
      }
      return {
        passed: true,
        diffPresent: true,
        checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
        summary: "All tests pass on repair 2",
      };
    },
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async () => ({ mergeCommitSha: "commit-repair-2" }),
    onVerifiedOutcome: (o) => {
      outcomes.push(o);
    },
  });

  const result = await orchestrator.run(
    makeBasePackage({ workPackageId: "wp-repairs", maxLocalRepairAttempts: 2 }),
  );

  assert.equal(result.status, "completed");
  assert.equal(seenContexts.length, 3);
  assert.equal(seenContexts[0]?.stage, "local_worker");
  assert.equal(seenContexts[0]?.failureDiagnostics, undefined);
  assert.equal(seenContexts[1]?.stage, "local_repair");
  assert.equal(
    seenContexts[1]?.failureDiagnostics,
    "Expected 42, got 41 in parser.ts:12",
  );
  assert.equal(seenContexts[2]?.stage, "local_repair");
  assert.equal(
    seenContexts[2]?.failureDiagnostics,
    "Null guard missing in parser.ts:29",
  );
  assert.deepEqual(
    outcomes.map((o) => [o.stage, o.verifiedPassed]),
    [
      ["local_worker", false],
      ["local_repair", false],
      ["local_repair", true],
    ],
  );
});

test("HybridOrchestratorV1 escalates to cloud only after bounded local repairs fail, enforces verifier re-run, and settles spend", async () => {
  const clock = makeClock();
  const verifierAttempts: VerifierAttemptInfoV1[] = [];
  const outcomes: OrchestratorVerifiedOutcomeV1[] = [];
  let localCalls = 0;
  let cloudCalls = 0;

  const orchestrator = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    now: clock.now,
    nowMs: clock.nowMs,
    estimateArchitectSpendUsd: () => 0.1,
    estimateCloudEscalationSpendUsd: () => 0.4,
    runArchitect: async () => ({ actualSpendUsd: 0.05 }),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha",
      worktreeBranch: "teyrin/wp-cloud",
      worktreePath: "/tmp/wt-cloud",
    }),
    runLocalWorker: async () => {
      localCalls += 1;
      return {
        changedFiles: ["src/parser.ts"],
        providerId: "ollama",
        modelId: "qwen2.5-coder:14b",
        actualSpendUsd: 0,
      };
    },
    runCloudEscalation: async (_pkg, ctx) => {
      cloudCalls += 1;
      assert.equal(ctx.stage, "cloud_escalation");
      assert.match(ctx.failureDiagnostics ?? "", /still broken/);
      return {
        changedFiles: ["src/parser.ts"],
        diffSummary: "Cloud fix (+10, -4)",
        providerId: "openai",
        modelId: "gpt-5.4",
        actualSpendUsd: 0.22,
        latencyMs: 2500,
      };
    },
    runVerifier: async (_pkg, attempt) => {
      verifierAttempts.push(attempt);
      if (attempt.stage === "cloud_escalation") {
        return {
          passed: true,
          diffPresent: true,
          checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
          summary: "Cloud fix verified",
        };
      }
      return {
        passed: false,
        diffPresent: true,
        checks: [{ command: "pnpm test", passed: false, exitCode: 1 }],
        summary: "Local attempt failed",
        failureDiagnostics: "Parser edge case still broken",
      };
    },
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async () => ({ mergeCommitSha: "cloud-merged-sha" }),
    onVerifiedOutcome: (o) => {
      outcomes.push(o);
    },
  });

  const result = await orchestrator.run(
    makeBasePackage({
      workPackageId: "wp-cloud",
      allowCloudEscalation: true,
      maxLocalRepairAttempts: 2,
      maxSpendUsd: 0.6,
    }),
  );

  assert.equal(result.status, "completed");
  assert.equal(localCalls, 3); // 1 initial + 2 bounded repairs
  assert.equal(cloudCalls, 1);
  assert.equal(verifierAttempts.length, 4);
  assert.equal(verifierAttempts[3]?.stage, "cloud_escalation");
  assert.equal(result.budget.spentUsd, 0.27); // 0.05 architect + 0.22 cloud
  assert.equal(result.budget.reservedSpendUsd, 0);
  assert.deepEqual(
    outcomes.map((o) => [o.stage, o.providerId, o.verifiedPassed, o.costUsd]),
    [
      ["local_worker", "ollama", false, 0],
      ["local_repair", "ollama", false, 0],
      ["local_repair", "ollama", false, 0],
      ["cloud_escalation", "openai", true, 0.22],
    ],
  );
});

test("quota exhaustion and missing patches escalate immediately, including to a local-only route", async () => {
  for (const reason of ["quota", "no diff"] as const) {
    const base = makeBasePackage({
      workPackageId: `wp-fast-fallback-${reason.replace(" ", "-")}`,
    });
    const pkg = createWorkPackageV1({
      ...base,
      context: { ...base.context, classification: "restricted" },
      execution: {
        ...base.execution,
        allowCloudEscalation: false,
        localFallbackRoute: { providerId: "ollama", modelId: "larger-local" },
      },
    });
    let initialAttempts = 0;
    const verificationStages: string[] = [];
    const result = await new HybridOrchestratorV1({
      ...DEFAULT_SPEND_ESTIMATES,
      runArchitect: async () => ({}),
      prepareWorktree: async () => ({
        baseBranch: "main",
        baseHeadSha: "base",
        worktreeBranch: "scratch",
        worktreePath: "/tmp/scratch",
      }),
      runLocalWorker: async () => {
        initialAttempts++;
        if (reason === "quota") throw new WorkerProviderQuotaError();
        return { changedFiles: [], providerId: "ollama", modelId: "small" };
      },
      runCloudEscalation: async (work, attempt) => {
        assert.equal(work.context.worktreePath, "/tmp/scratch");
        assert.equal(
          work.execution.localFallbackRoute?.modelId,
          "larger-local",
        );
        assert.equal(attempt.localRepairCount, 0);
        assert.match(
          attempt.escalationReason ?? "",
          reason === "quota" ? /out of credits/u : /no usable changes/u,
        );
        return {
          changedFiles: ["src/parser.ts"],
          providerId: "ollama",
          modelId: "larger-local",
        };
      },
      runVerifier: async (_work, attempt) => {
        verificationStages.push(attempt.stage);
        const passed = attempt.changedFiles.length > 0;
        return {
          passed,
          diffPresent: passed,
          checks: [],
          summary: passed ? "Verified" : "Empty patch",
        };
      },
      requestMergeApproval: async () => ({ approved: false }),
      executeMerge: async () =>
        assert.fail("The isolated patch needs approval first"),
    }).run(pkg);
    assert.equal(initialAttempts, 1);
    assert.equal(result.verified, true);
    assert.equal(result.merged, false);
    assert.deepEqual(
      verificationStages,
      reason === "quota"
        ? ["cloud_escalation"]
        : ["local_worker", "cloud_escalation"],
    );
  }
});

test("HybridOrchestratorV1 blocks cloud escalation on budget exhaustion and transitions cleanly to needs_verification", async () => {
  const clock = makeClock();
  let cloudCalled = false;
  let mergeCalled = false;

  const orchestrator = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    now: clock.now,
    nowMs: clock.nowMs,
    estimateArchitectSpendUsd: () => 0.1,
    estimateCloudEscalationSpendUsd: () => 0.5, // exceeds remaining $0.15
    runArchitect: async () => ({ actualSpendUsd: 0.1 }),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha",
      worktreeBranch: "teyrin/wp-budget",
      worktreePath: "/tmp/wt-budget",
    }),
    runLocalWorker: async () => ({
      changedFiles: ["src/parser.ts"],
      providerId: "ollama",
      modelId: "qwen2.5-coder:14b",
    }),
    runVerifier: async () => ({
      passed: false,
      diffPresent: true,
      checks: [{ command: "pnpm test", passed: false, exitCode: 1 }],
      summary: "Tests failing",
      failureDiagnostics: "AssertionError",
    }),
    runCloudEscalation: async () => {
      cloudCalled = true;
      throw new Error("Budget should have prevented cloud escalation");
    },
    requestMergeApproval: async () => {
      mergeCalled = true;
      return { approved: true };
    },
    executeMerge: async () => {
      mergeCalled = true;
      return { mergeCommitSha: "never" };
    },
  });

  const result = await orchestrator.run(
    makeBasePackage({
      workPackageId: "wp-budget",
      maxLocalRepairAttempts: 1,
      allowCloudEscalation: true,
      maxSpendUsd: 0.25,
    }),
  );

  assert.equal(result.status, "needs_verification");
  assert.equal(result.verified, false);
  assert.equal(result.merged, false);
  assert.equal(cloudCalled, false);
  assert.equal(mergeCalled, false);
  assert.equal(result.budget.spentUsd, 0.1);
  assert.equal(result.budget.reservedSpendUsd, 0);
  assert.ok(
    result.workPackage.handoff.attempts.some(
      (a) => a.stage === "cloud_escalation" && a.status === "budget_exceeded",
    ),
  );
});

test("HybridOrchestratorV1 reserves paid worker and repair spend before dispatch and blocks over budget", async () => {
  const clock = makeClock();
  const seenStages: Array<"local_worker" | "local_repair"> = [];
  let workerCalls = 0;

  const base = makeBasePackage({
    workPackageId: "wp-paid-worker-budget",
    maxLocalRepairAttempts: 2,
    allowCloudEscalation: false,
    maxSpendUsd: 0.05,
  });
  const pkg: WorkPackageV1 = {
    ...base,
    execution: {
      ...base.execution,
      localWorkerRoute: { providerId: "openai", modelId: "gpt-5.4" },
    },
  };

  const orchestrator = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    now: clock.now,
    nowMs: clock.nowMs,
    estimateArchitectSpendUsd: () => null,
    estimateLocalWorkerSpendUsd: (_pkg, context) => {
      seenStages.push(context.stage);
      return 0.02;
    },
    runArchitect: async () => ({ summary: "Plan" }),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-paid",
      worktreeBranch: "teyrin/wp-paid",
      worktreePath: "/tmp/wt-paid",
    }),
    runLocalWorker: async () => {
      workerCalls += 1;
      return {
        changedFiles: ["src/parser.ts"],
        providerId: "openai",
        modelId: "gpt-5.4",
        actualSpendUsd: 0.02,
      };
    },
    runVerifier: async () => ({
      passed: false,
      diffPresent: true,
      checks: [{ command: "pnpm test", passed: false, exitCode: 1 }],
      summary: "Tests still failing",
    }),
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async () => ({ mergeCommitSha: "never" }),
  });

  const result = await orchestrator.run(pkg);

  // 0.02 + 0.02 leaves 0.01, so the third attempt cannot reserve 0.02.
  assert.equal(workerCalls, 2);
  // The estimator runs before the reservation check, including the blocked third attempt.
  assert.deepEqual(seenStages, [
    "local_worker",
    "local_repair",
    "local_repair",
  ]);
  assert.equal(result.status, "needs_verification");
  assert.equal(result.budget.spentUsd, 0.04);
  assert.equal(result.budget.reservedSpendUsd, 0);
  assert.match(result.errorMessage ?? "", /exceed maxSpendUsd/i);
});

test("HybridOrchestratorV1 keeps a local worker free with no estimate even under a tiny budget", async () => {
  const clock = makeClock();
  let workerCalled = false;

  const orchestrator = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    now: clock.now,
    nowMs: clock.nowMs,
    estimateArchitectSpendUsd: () => null,
    runArchitect: async () => ({ summary: "Plan" }),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-local",
      worktreeBranch: "teyrin/wp-local",
      worktreePath: "/tmp/wt-local",
    }),
    runLocalWorker: async () => {
      workerCalled = true;
      return {
        changedFiles: ["src/parser.ts"],
        providerId: "ollama",
        modelId: "qwen2.5-coder:14b",
      };
    },
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
      summary: "All checks passed",
    }),
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async () => ({ mergeCommitSha: "local-merged" }),
  });

  const result = await orchestrator.run(
    makeBasePackage({
      workPackageId: "wp-free-local-budget",
      maxLocalRepairAttempts: 0,
      allowCloudEscalation: false,
      maxSpendUsd: 0.001,
    }),
  );

  assert.equal(workerCalled, true);
  assert.equal(result.verified, true);
  assert.equal(result.budget.spentUsd, 0);
  assert.equal(result.budget.reservedSpendUsd, 0);
});

test("HybridOrchestratorV1 treats a missing or zero architect estimate on a paid route as unknown, and null as known free", async () => {
  const scenarios: Array<{
    readonly label: string;
    readonly estimator?: () => number | null;
    readonly expectBlocked: boolean;
  }> = [
    { label: "missing estimate", expectBlocked: true },
    { label: "explicit zero", estimator: () => 0, expectBlocked: true },
    { label: "known free (null)", estimator: () => null, expectBlocked: false },
  ];

  for (const scenario of scenarios) {
    const clock = makeClock();
    let architectCalls = 0;
    const orchestrator = new HybridOrchestratorV1({
      now: clock.now,
      nowMs: clock.nowMs,
      estimateLocalWorkerSpendUsd: () => 0,
      estimateVerifierSpendUsd: () => null,
      ...(scenario.estimator
        ? { estimateArchitectSpendUsd: scenario.estimator }
        : {}),
      runArchitect: async () => {
        architectCalls += 1;
        return { summary: "Plan" };
      },
      prepareWorktree: async () => ({
        baseBranch: "main",
        baseHeadSha: "base-architect",
        worktreeBranch: "teyrin/wp-architect",
        worktreePath: "/tmp/wt-architect",
      }),
      runLocalWorker: async () => ({
        changedFiles: ["src/parser.ts"],
        providerId: "ollama",
        modelId: "qwen2.5-coder:14b",
      }),
      runVerifier: async () => ({
        passed: true,
        diffPresent: true,
        checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
        summary: "All checks passed",
      }),
      requestMergeApproval: async () => ({ approved: true }),
      executeMerge: async () => ({ mergeCommitSha: "architect-merged" }),
    });

    const run = orchestrator.run(
      makeBasePackage({
        workPackageId: `wp-architect-${scenario.label.replace(/\s+/gu, "-")}`,
        maxLocalRepairAttempts: 0,
        allowCloudEscalation: false,
        maxSpendUsd: 0.01,
      }),
    );

    if (scenario.expectBlocked) {
      await assert.rejects(run, /no known price|known pricing/iu);
      assert.equal(architectCalls, 0, scenario.label);
    } else {
      const result = await run;
      assert.equal(architectCalls, 1, scenario.label);
      assert.equal(result.verified, true, scenario.label);
    }
  }
});

test("Model request guard reserves each turn, refuses unknown prices and never refunds an unknown actual", () => {
  const guard = createModelRequestSpendGuard({
    stageLimitUsd: 0.1,
    allowUnknownPricing: false,
  });
  const first = guard.reserve({
    label: "turn 1",
    estimatedSpendUsd: 0.02,
  });
  assert.equal(guard.remainingSpendUsd, 0.08);
  guard.settle(first.intentId, undefined);
  assert.equal(guard.spentUsd, 0.02);
  assert.equal(guard.reservedUsd, 0);

  const second = guard.reserve({
    label: "turn 2",
    estimatedSpendUsd: 0.05,
  });
  guard.settle(second.intentId, 0.01);
  assert.equal(guard.spentUsd, 0.03);

  assert.throws(
    () => guard.reserve({ label: "turn 3", estimatedSpendUsd: 0.2 }),
    ModelRequestBudgetExceededError,
  );
  assert.throws(
    () => guard.reserve({ label: "unknown price" }),
    UnknownModelPricingError,
  );

  const authorised = createModelRequestSpendGuard({
    stageLimitUsd: 0.04,
    allowUnknownPricing: true,
  });
  const unknown = authorised.reserve({ label: "authorised unknown price" });
  assert.equal(unknown.reservedUsd, 0.04);
  assert.equal(authorised.remainingSpendUsd, 0);

  // An explicit zero-cost dispatch (local or subscription CLI) succeeds even if
  // prior paid actuals nudged stage spentUsd past stageLimitUsd, while another
  // positive paid request is still blocked.
  const overrunGuard = createModelRequestSpendGuard({
    stageLimitUsd: 0.192,
    allowUnknownPricing: false,
  });
  const overshoot = overrunGuard.reserve({
    label: "paid-attempt",
    estimatedSpendUsd: 0.15,
  });
  overrunGuard.settle(overshoot.intentId, 0.2002);
  assert.throws(
    () =>
      overrunGuard.reserve({
        label: "another-paid-request",
        estimatedSpendUsd: 0.01,
      }),
    ModelRequestBudgetExceededError,
  );
  const freeRetry = overrunGuard.reserve({
    label: "antigravity-cli/gemini-4-neon-high request",
    estimatedSpendUsd: null,
    knownFree: true,
  });
  assert.equal(freeRetry.reservedUsd, 0);
  overrunGuard.settle(freeRetry.intentId, 0);
});

test("HybridOrchestratorV1 charges the stage estimate when a worker omits its actual spend", async () => {
  const clock = makeClock();

  const orchestrator = new HybridOrchestratorV1({
    now: clock.now,
    nowMs: clock.nowMs,
    estimateArchitectSpendUsd: () => null,
    estimateLocalWorkerSpendUsd: () => 0.02,
    estimateVerifierSpendUsd: () => null,
    runArchitect: async () => ({ summary: "Plan" }),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-unknown-actual",
      worktreeBranch: "teyrin/wp-unknown-actual",
      worktreePath: "/tmp/wt-unknown-actual",
    }),
    runLocalWorker: async (_pkg, context) => {
      const reservation = context.spendGuard?.reserve({
        label: "worker turn",
        estimatedSpendUsd: 0.02,
      });
      if (reservation) {
        context.spendGuard?.settle(reservation.intentId, undefined);
      }
      return {
        changedFiles: ["src/parser.ts"],
        providerId: "openai",
        modelId: "gpt-5.4",
        // No actualSpendUsd: the provider did not report a trustworthy cost.
      };
    },
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
      summary: "All checks passed",
    }),
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async () => ({ mergeCommitSha: "unknown-actual-merged" }),
  });

  const result = await orchestrator.run(
    makeBasePackage({
      workPackageId: "wp-unknown-actual",
      maxLocalRepairAttempts: 0,
      allowCloudEscalation: false,
      maxSpendUsd: 1,
    }),
  );

  assert.equal(result.verified, true);
  assert.equal(result.budget.spentUsd, 0.02);
  assert.equal(result.budget.reservedSpendUsd, 0);
});

test("HybridOrchestratorV1 enforces the stage cap per internal worker request", async () => {
  const clock = makeClock();
  let workerCalls = 0;

  const orchestrator = new HybridOrchestratorV1({
    now: clock.now,
    nowMs: clock.nowMs,
    estimateArchitectSpendUsd: () => null,
    estimateLocalWorkerSpendUsd: () => 0.03,
    estimateVerifierSpendUsd: () => null,
    runArchitect: async () => ({ summary: "Plan" }),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-inner-turn",
      worktreeBranch: "teyrin/wp-inner-turn",
      worktreePath: "/tmp/wt-inner-turn",
    }),
    runLocalWorker: async (_pkg, context) => {
      workerCalls += 1;
      const first = context.spendGuard!.reserve({
        label: "turn 1",
        estimatedSpendUsd: 0.02,
      });
      context.spendGuard!.settle(first.intentId, 0.02);
      context.spendGuard!.reserve({
        label: "turn 2",
        estimatedSpendUsd: 0.02,
      });
      return {
        changedFiles: ["src/parser.ts"],
        providerId: "openai",
        modelId: "gpt-5.4",
      };
    },
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
      summary: "All checks passed",
    }),
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async () => ({ mergeCommitSha: "inner-turn-merged" }),
  });

  const result = await orchestrator.run(
    makeBasePackage({
      workPackageId: "wp-inner-turn",
      maxLocalRepairAttempts: 0,
      allowCloudEscalation: false,
      maxSpendUsd: 0.03,
    }),
  );

  assert.equal(workerCalls, 1);
  assert.equal(result.status, "needs_verification");
  assert.match(result.errorMessage ?? "", /stage budget|exceed/i);
});

test("HybridOrchestratorV1 reserves the verifier review before dispatch and blocks over budget", async () => {
  const clock = makeClock();
  let verifierCalls = 0;

  const orchestrator = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    now: clock.now,
    nowMs: clock.nowMs,
    estimateArchitectSpendUsd: () => null,
    estimateVerifierSpendUsd: () => 0.1,
    runArchitect: async () => ({ summary: "Plan" }),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-review",
      worktreeBranch: "teyrin/wp-review",
      worktreePath: "/tmp/wt-review",
    }),
    runLocalWorker: async () => ({
      changedFiles: ["src/parser.ts"],
      providerId: "ollama",
      modelId: "qwen2.5-coder:14b",
    }),
    runVerifier: async () => {
      verifierCalls += 1;
      return {
        passed: true,
        diffPresent: true,
        checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
        summary: "All checks passed",
      };
    },
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async () => ({ mergeCommitSha: "review-merged" }),
  });

  const result = await orchestrator.run(
    makeBasePackage({
      workPackageId: "wp-review-budget",
      maxLocalRepairAttempts: 0,
      allowCloudEscalation: false,
      maxSpendUsd: 0.03,
    }),
  );

  assert.equal(verifierCalls, 0);
  assert.equal(result.status, "needs_verification");
  assert.match(result.errorMessage ?? "", /Verifier review budget/i);
});

test("HybridOrchestratorV1 refuses an unknown-price escalation route without explicit authorisation", async () => {
  const clock = makeClock();
  let cloudCalls = 0;

  const orchestrator = new HybridOrchestratorV1({
    now: clock.now,
    nowMs: clock.nowMs,
    estimateArchitectSpendUsd: () => null,
    estimateLocalWorkerSpendUsd: () => 0,
    estimateVerifierSpendUsd: () => 0.01,
    estimateCloudEscalationSpendUsd: () => undefined,
    runArchitect: async () => ({ summary: "Plan" }),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-escalation",
      worktreeBranch: "teyrin/wp-escalation",
      worktreePath: "/tmp/wt-escalation",
    }),
    runLocalWorker: async () => ({
      changedFiles: ["src/parser.ts"],
      providerId: "ollama",
      modelId: "qwen2.5-coder:14b",
    }),
    runVerifier: async () => ({
      passed: false,
      diffPresent: true,
      checks: [{ command: "pnpm test", passed: false, exitCode: 1 }],
      summary: "Tests still failing",
    }),
    runCloudEscalation: async () => {
      cloudCalls += 1;
      throw new Error("Budget should have prevented escalation");
    },
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async () => ({ mergeCommitSha: "never" }),
  });

  await assert.rejects(
    orchestrator.run(
      makeBasePackage({
        workPackageId: "wp-escalation-unknown",
        maxLocalRepairAttempts: 0,
        allowCloudEscalation: true,
        maxSpendUsd: 0.02,
      }),
    ),
    /no known price|known pricing/iu,
  );

  assert.equal(cloudCalls, 0);
});

test("HybridOrchestratorV1 rejects verifier-protected path tampering without invoking verifier or merge", async () => {
  const clock = makeClock();
  let verifierCalled = false;
  let mergeCalled = false;
  const outcomes: OrchestratorVerifiedOutcomeV1[] = [];

  const orchestrator = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    now: clock.now,
    nowMs: clock.nowMs,
    runArchitect: async () => ({ summary: "Ready" }),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha",
      worktreeBranch: "teyrin/wp-tamper",
      worktreePath: "/tmp/wt-tamper",
    }),
    runLocalWorker: async () => ({
      changedFiles: ["src/parser.ts", "tests/verifier/run.ts"],
      providerId: "ollama",
      modelId: "qwen2.5-coder:14b",
    }),
    runVerifier: async () => {
      verifierCalled = true;
      return {
        passed: true,
        diffPresent: true,
        checks: [],
        summary: "Should never run",
      };
    },
    requestMergeApproval: async () => {
      mergeCalled = true;
      return { approved: true };
    },
    executeMerge: async () => {
      mergeCalled = true;
      return { mergeCommitSha: "never" };
    },
    onVerifiedOutcome: (o) => {
      outcomes.push(o);
    },
  });

  const result = await orchestrator.run(
    makeBasePackage({ workPackageId: "wp-tamper" }),
  );

  assert.equal(result.status, "failed");
  assert.equal(result.verified, false);
  assert.equal(result.merged, false);
  assert.equal(verifierCalled, false);
  assert.equal(mergeCalled, false);
  assert.equal(result.boundaryViolations?.length, 1);
  assert.equal(result.boundaryViolations?.[0]?.reason, "verifier_protected");
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0]?.verifiedPassed, false);
  assert.ok(
    result.workPackage.handoff.attempts.some(
      (a) => a.status === "boundary_violation",
    ),
  );
});

test("HybridOrchestratorV1 rejects zero-diff output when verification.requireDiff is true", async () => {
  const clock = makeClock();
  let mergeCalled = false;

  const orchestrator = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    now: clock.now,
    nowMs: clock.nowMs,
    runArchitect: async () => ({}),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha",
      worktreeBranch: "teyrin/wp-nodiff",
      worktreePath: "/tmp/wt-nodiff",
    }),
    runLocalWorker: async () => ({
      changedFiles: [],
      providerId: "ollama",
      modelId: "qwen2.5-coder:14b",
    }),
    runVerifier: async () => ({
      passed: true,
      diffPresent: false,
      checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
      summary: "Tests passed on unchanged tree",
    }),
    requestMergeApproval: async () => {
      mergeCalled = true;
      return { approved: true };
    },
    executeMerge: async () => {
      mergeCalled = true;
      return { mergeCommitSha: "never" };
    },
  });

  const result = await orchestrator.run(
    makeBasePackage({
      workPackageId: "wp-nodiff",
      maxLocalRepairAttempts: 0,
      allowCloudEscalation: false,
      requireDiff: true,
    }),
  );

  assert.equal(result.status, "needs_verification");
  assert.equal(result.verified, false);
  assert.equal(mergeCalled, false);
  assert.match(
    result.workPackage.handoff.verificationSummary ?? "",
    /changed no files/i,
  );
});

test("HybridOrchestratorV1 preserves worktree branch in awaiting_merge_approval when merge approval is declined", async () => {
  const clock = makeClock();
  let executeMergeCalled = false;

  const orchestrator = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    now: clock.now,
    nowMs: clock.nowMs,
    runArchitect: async () => ({}),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha",
      worktreeBranch: "teyrin/wp-declined",
      worktreePath: "/tmp/wt-declined",
    }),
    runLocalWorker: async () => ({
      changedFiles: ["src/parser.ts"],
      providerId: "ollama",
      modelId: "qwen2.5-coder:14b",
    }),
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
      summary: "Verified",
    }),
    requestMergeApproval: async () => ({
      approved: false,
      reason: "Owner wants to review diff manually first",
    }),
    executeMerge: async () => {
      executeMergeCalled = true;
      return { mergeCommitSha: "should-not-run" };
    },
  });

  const result = await orchestrator.run(
    makeBasePackage({ workPackageId: "wp-declined" }),
  );

  assert.equal(result.status, "awaiting_merge_approval");
  assert.equal(result.verified, true);
  assert.equal(result.merged, false);
  assert.equal(executeMergeCalled, false);
  assert.equal(result.workPackage.context.worktreeBranch, "teyrin/wp-declined");
  assert.equal(result.pendingReconciliationIntentIds.length, 0);
});

test("HybridOrchestratorV1 transitions both write-ahead intent and handoff to needs_reconciliation if merge throws after starting", async () => {
  const clock = makeClock();
  const persistence = new InMemoryWriteAheadPersistenceV1();
  const writeAheadStore = new OrchestrationWriteAheadStoreV1(persistence, {
    now: clock.now,
  });

  const deps: HybridOrchestratorDependenciesV1 = {
    ...DEFAULT_SPEND_ESTIMATES,
    writeAheadStore,
    now: clock.now,
    nowMs: clock.nowMs,
    runArchitect: async () => ({}),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha",
      worktreeBranch: "teyrin/wp-merge-crash",
      worktreePath: "/tmp/wt-merge-crash",
    }),
    runLocalWorker: async () => ({
      changedFiles: ["src/parser.ts"],
      providerId: "ollama",
      modelId: "qwen2.5-coder:14b",
    }),
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
      summary: "Verified",
    }),
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async () => {
      throw new Error("git merge interrupted mid-commit");
    },
  };

  const orchestrator = new HybridOrchestratorV1(deps);
  const pkg = makeBasePackage({ workPackageId: "wp-merge-crash" });
  const result = await orchestrator.run(pkg);

  assert.equal(result.status, "needs_reconciliation");
  assert.equal(result.verified, true);
  assert.equal(result.merged, false);
  assert.equal(result.pendingReconciliationIntentIds.length, 1);

  const awaiting =
    await writeAheadStore.listNeedsReconciliation("wp-merge-crash");
  assert.equal(awaiting.length, 1);
  assert.equal(awaiting[0]?.stage, "merge");
  assert.equal(awaiting[0]?.status, "needs_reconciliation");

  // Re-running the same work package while reconciliation is unresolved fails closed
  const rerun = await orchestrator.run(pkg);
  assert.equal(rerun.status, "needs_reconciliation");
  assert.equal(rerun.pendingReconciliationIntentIds.length, 1);
});

test("HybridOrchestratorV1 respects AbortSignal cancellation cleanly", async () => {
  const controller = new AbortController();
  controller.abort();

  let architectCalled = false;
  const orchestrator = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    runArchitect: async () => {
      architectCalled = true;
      return {};
    },
    prepareWorktree: async () => {
      throw new Error("Should not run");
    },
    runLocalWorker: async () => {
      throw new Error("Should not run");
    },
    runVerifier: async () => {
      throw new Error("Should not run");
    },
    requestMergeApproval: async () => {
      throw new Error("Should not run");
    },
    executeMerge: async () => {
      throw new Error("Should not run");
    },
  });

  const result = await orchestrator.run(
    makeBasePackage({ workPackageId: "wp-cancel" }),
    { signal: controller.signal },
  );
  assert.equal(result.status, "cancelled");
  assert.equal(architectCalled, false);
});

test("HybridOrchestratorV1 transitions cleanly to needs_verification when cloud escalation is disabled and allows zero-diff when requireDiff is false", async () => {
  const clock = makeClock();
  let cloudCalled = false;

  const disabledOrchestrator = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    now: clock.now,
    nowMs: clock.nowMs,
    runArchitect: async () => ({}),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha",
      worktreeBranch: "teyrin/wp-no-cloud",
      worktreePath: "/tmp/wt-no-cloud",
    }),
    runLocalWorker: async () => ({
      changedFiles: ["src/parser.ts"],
      providerId: "ollama",
      modelId: "qwen2.5-coder:14b",
    }),
    runVerifier: async () => ({
      passed: false,
      diffPresent: true,
      checks: [{ command: "pnpm test", passed: false, exitCode: 1 }],
      summary: "Still failing",
      failureDiagnostics: "Type mismatch",
    }),
    runCloudEscalation: async () => {
      cloudCalled = true;
      throw new Error("Must not escalate when allowCloudEscalation is false");
    },
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async () => ({ mergeCommitSha: "never" }),
  });

  const disabledResult = await disabledOrchestrator.run(
    makeBasePackage({
      workPackageId: "wp-no-cloud",
      allowCloudEscalation: false,
      maxLocalRepairAttempts: 1,
    }),
  );
  assert.equal(disabledResult.status, "needs_verification");
  assert.equal(disabledResult.verified, false);
  assert.equal(cloudCalled, false);

  const zeroDiffAllowed = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    now: clock.now,
    nowMs: clock.nowMs,
    runArchitect: async () => ({}),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha",
      worktreeBranch: "teyrin/wp-zero-diff-ok",
      worktreePath: "/tmp/wt-zero-diff-ok",
    }),
    runLocalWorker: async () => ({
      changedFiles: [],
      providerId: "ollama",
      modelId: "qwen2.5-coder:14b",
    }),
    runVerifier: async () => ({
      passed: true,
      diffPresent: false,
      checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
      summary: "No-op verified",
    }),
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async () => ({ mergeCommitSha: "noop-sha" }),
  });

  const zeroDiffResult = await zeroDiffAllowed.run(
    makeBasePackage({
      workPackageId: "wp-zero-diff-ok",
      requireDiff: false,
    }),
  );
  assert.equal(zeroDiffResult.status, "completed");
  assert.equal(zeroDiffResult.verified, true);
  assert.equal(zeroDiffResult.merged, true);
});

test("hashWriteAheadPayload omits undefined keys and HybridOrchestratorV1 succeeds when architectRoute and cloudEscalationRoute are undefined", async () => {
  assert.equal(
    hashWriteAheadPayload({
      stage: "architect",
      architectRoute: undefined,
      nested: { keep: "yes", drop: undefined },
    }),
    hashWriteAheadPayload({
      stage: "architect",
      nested: { keep: "yes" },
    }),
  );

  const clock = makeClock();
  const pkgWithoutOptionalRoutes = createWorkPackageV1({
    identity: {
      workPackageId: "wp-optional-routes",
      taskId: "task-optional-routes",
      runId: "run-optional-routes",
      createdAt: "2026-12-01T10:00:00.000Z",
    },
    intent: {
      goal: "Handle omitted optional routes cleanly",
    },
    context: {
      workspaceId: "ws-optional",
      baseBranch: "main",
      classification: "internal",
    },
    authority: {
      allowedTools: ["code.read", "code.edit"],
      workerWritablePaths: ["src/**"],
      verifierProtectedPaths: ["tests/verifier/**"],
      mergePolicy: "owner_approval_required",
    },
    execution: {
      maxLocalRepairAttempts: 0,
      allowCloudEscalation: true,
      maxCloudEscalations: 1,
      maxSpendUsd: 0.5,
    },
    verification: {
      commands: ["pnpm test"],
      requireDiff: true,
    },
  });

  assert.equal(pkgWithoutOptionalRoutes.execution.architectRoute, undefined);
  assert.equal(
    pkgWithoutOptionalRoutes.execution.cloudEscalationRoute,
    undefined,
  );

  let cloudCalled = false;
  const orchestrator = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    now: clock.now,
    nowMs: clock.nowMs,
    runArchitect: async () => ({ summary: "Planned without architectRoute" }),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha-opt",
      worktreeBranch: "teyrin/wp-optional-routes",
      worktreePath: "/tmp/wt-optional-routes",
    }),
    runLocalWorker: async () => ({
      changedFiles: ["src/parser.ts"],
      providerId: "ollama",
      modelId: "qwen2.5-coder:14b",
    }),
    runCloudEscalation: async () => {
      cloudCalled = true;
      return {
        changedFiles: ["src/parser.ts"],
        providerId: "openai",
        modelId: "gpt-5.4",
        actualSpendUsd: 0.1,
      };
    },
    runVerifier: async (_pkg, attempt) => ({
      passed: attempt.stage === "cloud_escalation",
      diffPresent: true,
      checks: [
        {
          command: "pnpm test",
          passed: attempt.stage === "cloud_escalation",
          exitCode: attempt.stage === "cloud_escalation" ? 0 : 1,
        },
      ],
      summary:
        attempt.stage === "cloud_escalation"
          ? "Verified after cloud escalation"
          : "Local attempt needs cloud escalation",
      ...(attempt.stage === "cloud_escalation"
        ? {}
        : { failureDiagnostics: "Retry with cloud" }),
    }),
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async () => ({ mergeCommitSha: "optional-routes-sha" }),
  });

  const result = await orchestrator.run(pkgWithoutOptionalRoutes);
  assert.equal(result.status, "completed");
  assert.equal(result.verified, true);
  assert.equal(result.merged, true);
  assert.equal(cloudCalled, true);

  const intents =
    await orchestrator.writeAheadStore.listIntents("wp-optional-routes");
  assert.equal(intents.length, 3);
  assert.ok(intents.every((intent) => intent.status === "committed"));
});

// ---------------------------------------------------------------------------
// 6. Repair-counter separation, plain-English timeout & local-model defaults
// ---------------------------------------------------------------------------

test("countOrchestratorRepairAttempts separates initial attempt from repairs and local routes default to 45 minutes", () => {
  const attempts = [
    {
      attemptId: "a1",
      attemptNumber: 1,
      stage: "local_worker" as const,
      status: "failed" as const,
      startedAt: "2026-12-01T10:00:00.000Z",
      finishedAt: "2026-12-01T10:01:00.000Z",
      latencyMs: 1_000,
    },
    {
      attemptId: "a2",
      attemptNumber: 2,
      stage: "local_repair" as const,
      status: "failed" as const,
      startedAt: "2026-12-01T10:01:00.000Z",
      finishedAt: "2026-12-01T10:02:00.000Z",
      latencyMs: 1_000,
    },
    {
      attemptId: "a3",
      attemptNumber: 3,
      stage: "local_repair" as const,
      status: "succeeded" as const,
      startedAt: "2026-12-01T10:02:00.000Z",
      finishedAt: "2026-12-01T10:03:00.000Z",
      latencyMs: 1_000,
    },
  ];
  assert.equal(countOrchestratorLocalAttempts(attempts), 3);
  assert.equal(countOrchestratorRepairAttempts(attempts), 2);
  assert.equal(countOrchestratorRepairAttempts([]), 0);
  assert.equal(countOrchestratorRepairAttempts(attempts.slice(0, 1)), 0);

  const ollamaPkg = createWorkPackageV1({
    identity: { taskId: "t1", runId: "r1" },
    intent: { goal: "Test local default" },
    context: { workspaceId: "ws1", baseBranch: "main" },
    execution: {
      localWorkerRoute: { providerId: "ollama", modelId: "qwen3:30b" },
    },
  });
  assert.equal(
    ollamaPkg.execution.maxWallClockMs,
    DEFAULT_LOCAL_WORKER_MAX_WALL_CLOCK_MS,
  );
  assert.equal(ollamaPkg.execution.maxWallClockMs, 2_700_000);

  const mlxPkg = createWorkPackageV1({
    identity: { taskId: "t2", runId: "r2" },
    intent: { goal: "Test MLX local default" },
    context: { workspaceId: "ws1", baseBranch: "main" },
    execution: {
      localWorkerRoute: { providerId: "mlx", modelId: "qwen2.5-coder-32b" },
    },
  });
  assert.equal(mlxPkg.execution.maxWallClockMs, 2_700_000);

  const cloudPkg = createWorkPackageV1({
    identity: { taskId: "t3", runId: "r3" },
    intent: { goal: "Test cloud default" },
    context: { workspaceId: "ws1", baseBranch: "main" },
    execution: {
      localWorkerRoute: { providerId: "openai", modelId: "gpt-5.4" },
    },
  });
  assert.equal(cloudPkg.execution.maxWallClockMs, DEFAULT_MAX_WALL_CLOCK_MS);
  assert.equal(cloudPkg.execution.maxWallClockMs, 900_000);

  const runUntilCompletePkg = createWorkPackageV1({
    identity: { taskId: "t4", runId: "r4" },
    intent: { goal: "Test run until complete" },
    context: { workspaceId: "ws1", baseBranch: "main" },
    execution: {
      runUntilComplete: true,
      localWorkerRoute: { providerId: "ollama", modelId: "qwen3:30b" },
    },
  });
  assert.equal(runUntilCompletePkg.execution.maxWallClockMs, 0);
  assert.equal(runUntilCompletePkg.execution.runUntilComplete, true);
});

test("HybridOrchestratorV1 emits plain-English timeout message and disables cutoff when runUntilComplete is true", async () => {
  let nowMs = 0;
  const now = () =>
    new Date(Date.parse("2026-12-01T10:00:00.000Z") + nowMs).toISOString();

  const timedOutOrchestrator = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    now,
    nowMs: () => nowMs,
    runArchitect: async () => {
      nowMs += 950_000;
      return { summary: "Planned" };
    },
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha",
      worktreeBranch: "teyrin/wp-timeout",
      worktreePath: "/tmp/wt-timeout",
    }),
    runLocalWorker: async () => ({
      changedFiles: ["src/parser.ts"],
      providerId: "ollama",
      modelId: "qwen2.5-coder:14b",
    }),
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
      summary: "Verified",
    }),
    requestMergeApproval: async () => ({ approved: false }),
    executeMerge: async () => ({ mergeCommitSha: "unused" }),
  });

  const timedOut = await timedOutOrchestrator.run(
    createWorkPackageV1({
      identity: {
        workPackageId: "wp-timeout",
        taskId: "task-timeout",
        runId: "run-timeout",
        createdAt: "2026-12-01T10:00:00.000Z",
      },
      intent: { goal: "Timeout check" },
      context: { workspaceId: "ws-1", baseBranch: "main" },
      execution: { maxWallClockMs: 900_000 },
    }),
  );
  assert.equal(timedOut.status, "failed");
  assert.equal(timedOut.errorMessage, formatWallClockTimeoutMessage(900_000));
  assert.doesNotMatch(timedOut.errorMessage ?? "", /maxWallClockMs|900000ms/u);
  assert.match(timedOut.errorMessage ?? "", /15 minutes/u);
  assert.match(timedOut.errorMessage ?? "", /Run until complete/u);

  // With runUntilComplete: true, a 3-hour run completes cleanly without timing out.
  nowMs = 0;
  const longOrchestrator = new HybridOrchestratorV1({
    ...DEFAULT_SPEND_ESTIMATES,
    now,
    nowMs: () => nowMs,
    runArchitect: async () => {
      nowMs += 3 * 60 * 60_000;
      return { summary: "Planned long run" };
    },
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha",
      worktreeBranch: "teyrin/wp-long",
      worktreePath: "/tmp/wt-long",
    }),
    runLocalWorker: async () => {
      nowMs += 60 * 60_000;
      return {
        changedFiles: ["src/parser.ts"],
        providerId: "ollama",
        modelId: "qwen3:30b",
      };
    },
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
      summary: "Verified",
    }),
    requestMergeApproval: async () => ({ approved: false }),
    executeMerge: async () => ({ mergeCommitSha: "unused" }),
  });

  const longResult = await longOrchestrator.run(
    createWorkPackageV1({
      identity: {
        workPackageId: "wp-long",
        taskId: "task-long",
        runId: "run-long",
        createdAt: "2026-12-01T10:00:00.000Z",
      },
      intent: { goal: "Long local run" },
      context: { workspaceId: "ws-1", baseBranch: "main" },
      execution: { runUntilComplete: true },
    }),
  );
  assert.equal(longResult.status, "awaiting_merge_approval");
  assert.equal(longResult.verified, true);
});

// ---------------------------------------------------------------------------
// 7. GoalCampaignRunnerV1 checkpointed continuous goal engine
// ---------------------------------------------------------------------------

test("a verified checkpoint persisted before an interrupted commit is reconciled without rerunning the step", async () => {
  const parentSha = "a".repeat(40);
  const treeSha = "b".repeat(40);
  const commitSha = "c".repeat(40);
  let writes = 0;
  const runner = new GoalCampaignRunnerV1({
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: parentSha,
      worktreeBranch: "orch-checkpoint",
      worktreePath: "/tmp/wt-checkpoint",
    }),
    planSteps: async () => ({
      steps: [{ title: "Implement", description: "Change a file" }],
    }),
    runStep: async () => {
      writes += 1;
      return { passed: true, verificationSummary: "Step tests passed." };
    },
    commitStep: async ({ recordPrepared }) => {
      await recordPrepared({ parentSha, treeSha });
      throw new Error("Interrupted after commit");
    },
    recoverCheckpoint: async (_state, checkpoint) => {
      assert.equal(checkpoint.parentSha, parentSha);
      assert.equal(checkpoint.treeSha, treeSha);
      return commitSha;
    },
    verifyFinal: async (state) => ({
      passed: state.steps.at(-1)?.commitSha === commitSha,
      commitSha,
      summary: "Combined verification",
      checks: [{ command: "test", passed: true }],
    }),
  });
  const first = await runner.start({
    goal: "Build",
    workspaceId: "ws-checkpoint",
    baseBranch: "main",
  });
  assert.equal(first.status, "stalled");
  assert.equal(first.pendingCheckpoint?.treeSha, treeSha);
  const resumed = await runner.resume(first.goalRunId);
  assert.equal(resumed.status, "awaiting_merge_approval");
  assert.equal(resumed.finalVerification?.commitSha, commitSha);
  assert.equal(resumed.pendingCheckpoint, undefined);
  assert.equal(writes, 1);
});

test("GoalCampaignRunnerV1 executes multi-step goal with fresh context per step and ends at awaiting_merge_approval", async () => {
  const clock = makeClock();
  const observedStates: GoalRunStateV1[] = [];
  const stepInputs: Array<{
    readonly stepId: string;
    readonly completedCount: number;
    readonly summary: string;
    readonly maxWallClockMs: number;
    readonly runUntilComplete: boolean | undefined;
  }> = [];
  let awakeAcquired = 0;
  let awakeReleased = 0;

  const runner = new GoalCampaignRunnerV1({
    now: clock.now,
    nowMs: clock.nowMs,
    keepAwake: {
      acquire: () => {
        awakeAcquired += 1;
      },
      release: () => {
        awakeReleased += 1;
      },
    },
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha-1",
      worktreeBranch: "orch-goal-1",
      worktreePath: "/tmp/wt-goal-1",
    }),
    planSteps: async () => ({
      steps: [
        {
          id: "runtime-setup",
          title: "Set up isolated Orchestrate worktree and branch",
          description: "Create the isolated worktree and branch for this run",
        },
        {
          id: "step-1",
          title: "Add types",
          description: "Define core types",
          targetFiles: ["src/types.ts"],
        },
        {
          id: "step-2",
          title: "Implement logic",
          description: "Implement parser logic",
          targetFiles: ["src/parser.ts"],
        },
        {
          id: "step-3",
          title: "Add tests",
          description: "Cover edge cases",
          targetFiles: ["src/parser.test.ts"],
        },
      ],
      actualSpendUsd: 0.02,
    }),
    runStep: async (input) => {
      stepInputs.push({
        stepId: input.step.id,
        completedCount: input.completedSteps.length,
        summary: input.workPackage.intent.summary,
        maxWallClockMs: input.workPackage.execution.maxWallClockMs,
        runUntilComplete: input.workPackage.execution.runUntilComplete,
      });
      return {
        passed: true,
        spentUsd: 0.01,
        verificationSummary: `${input.step.title} verified`,
      };
    },
    commitStep: async ({ stepIndex }) => ({
      commitSha: `commit-sha-step-${stepIndex + 1}`,
    }),
    onStateChange: (state) => {
      observedStates.push(state);
    },
  });

  const finalState = await runner.start({
    goalRunId: "goal-multi-1",
    goal: "Build parser module",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 1,
  });

  assert.equal(finalState.status, "awaiting_merge_approval");
  assert.equal(finalState.runUntilComplete, true);
  assert.equal(finalState.steps.length, 3);
  assert.ok(finalState.steps.every((s) => s.status === "completed"));
  assert.equal(finalState.steps[0]?.commitSha, "commit-sha-step-1");
  assert.equal(finalState.steps[2]?.commitSha, "commit-sha-step-3");
  assert.equal(finalState.spentUsd, 0.05);
  assert.equal(awakeAcquired, 1);
  assert.equal(awakeReleased, 1);
  assert.ok(observedStates.length >= 8);

  // Verify fresh context per step
  assert.equal(stepInputs.length, 3);
  assert.equal(stepInputs[0]?.completedCount, 0);
  assert.equal(stepInputs[1]?.completedCount, 1);
  assert.equal(stepInputs[2]?.completedCount, 2);
  assert.equal(stepInputs[2]?.maxWallClockMs, 0);
  assert.equal(stepInputs[2]?.runUntilComplete, true);
  assert.match(stepInputs[2]?.summary ?? "", /\[x\] Add types/u);
  assert.match(stepInputs[2]?.summary ?? "", /\[x\] Implement logic/u);
  assert.match(
    stepInputs[2]?.summary ?? "",
    /Current step \(3\/3\): Add tests/u,
  );
});

test("GoalCampaignRunnerV1 persists checkpoints to disk and resumes after restart without repeating completed steps", async () => {
  const dir = await mkdtemp(join(tmpdir(), "teyrin-goal-restart-"));
  const filePath = join(dir, "goal-runs.json");
  const clock = makeClock();
  const executedStepsSession1: string[] = [];
  const executedStepsSession2: string[] = [];

  const runner1 = new GoalCampaignRunnerV1({
    store: new GoalRunStoreV1(new JsonFileGoalRunPersistenceV1(filePath), {
      now: clock.now,
    }),
    now: clock.now,
    nowMs: clock.nowMs,
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha-restart",
      worktreeBranch: "orch-goal-restart",
      worktreePath: "/tmp/wt-goal-restart",
    }),
    planSteps: async () => ({
      steps: [
        { id: "s1", title: "Step one", description: "Do first" },
        { id: "s2", title: "Step two", description: "Do second" },
        { id: "s3", title: "Step three", description: "Do third" },
      ],
    }),
    runStep: async (input) => {
      executedStepsSession1.push(input.step.id);
      if (input.step.id === "s2") {
        await runner1.pause(input.goalRunId, "Owner paused for lunch");
        return { passed: false, errorMessage: "Paused mid-step" };
      }
      return { passed: true, verificationSummary: "Passed s1" };
    },
    commitStep: async ({ step }) => ({ commitSha: `sha-${step.id}` }),
  });

  const pausedState = await runner1.start({
    goalRunId: "goal-restart-1",
    goal: "Multi-step restartable goal",
    workspaceId: "ws-1",
    baseBranch: "main",
  });

  assert.equal(pausedState.status, "paused");
  assert.equal(pausedState.pausedReason, "Owner paused for lunch");
  assert.equal(pausedState.steps[0]?.status, "completed");
  assert.equal(pausedState.steps[1]?.status, "pending");
  assert.deepEqual(executedStepsSession1, ["s1", "s2"]);

  // Full process restart: new GoalRunStoreV1 + new GoalCampaignRunnerV1 reading the same JSON file
  const runner2 = new GoalCampaignRunnerV1({
    store: new GoalRunStoreV1(new JsonFileGoalRunPersistenceV1(filePath), {
      now: clock.now,
    }),
    now: clock.now,
    nowMs: clock.nowMs,
    prepareWorktree: async () => {
      throw new Error("Should not re-prepare worktree on resume");
    },
    planSteps: async () => {
      throw new Error("Should not re-plan on resume");
    },
    runStep: async (input) => {
      executedStepsSession2.push(input.step.id);
      return {
        passed: true,
        verificationSummary: `Passed ${input.step.id}`,
      };
    },
    commitStep: async ({ step }) => ({ commitSha: `sha-${step.id}` }),
  });

  const resumedState = await runner2.resume("goal-restart-1");
  assert.equal(resumedState.status, "awaiting_merge_approval");
  assert.deepEqual(executedStepsSession2, ["s2", "s3"]);
  assert.ok(resumedState.steps.every((s) => s.status === "completed"));
});

test("GoalCampaignRunnerV1 auto-pauses as stalled after 3 consecutive failures and enforces maxSpendUsd", async () => {
  const clock = makeClock();
  let stallAwake = 0;

  const stallRunner = new GoalCampaignRunnerV1({
    now: clock.now,
    nowMs: clock.nowMs,
    keepAwake: {
      acquire: () => {
        stallAwake += 1;
      },
      release: () => {
        stallAwake -= 1;
      },
    },
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "sha-stall",
      worktreeBranch: "orch-stall",
      worktreePath: "/tmp/wt-stall",
    }),
    planSteps: async () => ({
      steps: [{ id: "s1", title: "Failing step", description: "Always fails" }],
    }),
    runStep: async () => ({
      passed: false,
      errorMessage: "Unit test assertion failed",
    }),
  });

  const stalled = await stallRunner.start({
    goalRunId: "goal-stall-1",
    goal: "Stall after 3 failures",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConsecutiveFailures: 3,
  });
  assert.equal(stalled.status, "stalled");
  assert.equal(stalled.consecutiveFailures, 3);
  assert.equal(stalled.steps[0]?.attempts, 3);
  assert.match(stalled.pausedReason ?? "", /3 consecutive step failures/u);
  assert.equal(stallAwake, 0);

  // Spend cap enforcement (`budget_reached`)
  let spendAwake = 0;
  let stepCalls = 0;
  const budgetRunner = new GoalCampaignRunnerV1({
    now: clock.now,
    nowMs: clock.nowMs,
    keepAwake: {
      acquire: () => {
        spendAwake += 1;
      },
      release: () => {
        spendAwake -= 1;
      },
    },
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "sha-budget",
      worktreeBranch: "orch-budget",
      worktreePath: "/tmp/wt-budget",
    }),
    planSteps: async () => ({
      steps: [
        { id: "s1", title: "Step 1", description: "Costs 0.08" },
        { id: "s2", title: "Step 2", description: "Would exceed 0.10" },
      ],
    }),
    runStep: async () => {
      stepCalls += 1;
      return { passed: true, spentUsd: 0.08, verificationSummary: "ok" };
    },
  });

  const budgetReached = await budgetRunner.start({
    goalRunId: "goal-budget-1",
    goal: "Enforce spend cap",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 0.1,
    estimateStepSpendUsd: 0.05,
  });
  assert.equal(budgetReached.status, "budget_reached");
  assert.equal(stepCalls, 1);
  assert.equal(budgetReached.steps[0]?.status, "completed");
  assert.equal(budgetReached.steps[1]?.status, "pending");
  assert.equal(spendAwake, 0);
});

test("GoalCampaignRunnerV1 charges plan and step estimates when providers omit actual spend", async () => {
  const clock = makeClock();
  const runner = new GoalCampaignRunnerV1({
    now: clock.now,
    nowMs: clock.nowMs,
    estimatePlanSpendUsd: 0.02,
    estimateStepSpendUsd: 0.03,
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "sha-estimated",
      worktreeBranch: "orch-estimated",
      worktreePath: "/tmp/wt-estimated",
    }),
    planSteps: async () => ({
      steps: [{ id: "s1", title: "Step", description: "Do work" }],
    }),
    runStep: async () => ({
      passed: true,
      verificationSummary: "ok",
    }),
  });

  const state = await runner.start({
    goalRunId: "goal-estimated-1",
    goal: "Charge estimates when actual spend is unknown",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 1,
  });

  // 0.02 planning + 0.03 step, never zero just because actual spend is absent.
  assert.equal(state.spentUsd, 0.05);
  assert.equal(state.status, "awaiting_merge_approval");
});

test("GoalCampaignRunnerV1 reserves the final review estimate before dispatch and charges it when actual spend is unknown", async () => {
  const clock = makeClock();
  let finalReviewCalls = 0;
  const steps = [{ id: "s1", title: "Step", description: "Do work" }];

  const blockedRunner = new GoalCampaignRunnerV1({
    now: clock.now,
    nowMs: clock.nowMs,
    estimateStepSpendUsd: 0.02,
    estimateFinalReviewSpendUsd: 0.05,
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "sha-final-review",
      worktreeBranch: "orch-final-review",
      worktreePath: "/tmp/wt-final-review",
    }),
    planSteps: async () => ({ steps }),
    runStep: async () => ({
      passed: true,
      spentUsd: 0.02,
      verificationSummary: "ok",
    }),
    verifyFinal: async () => {
      finalReviewCalls += 1;
      return {
        passed: true,
        summary: "Should not run",
        checks: [],
        spendUsd: 0.05,
      };
    },
  });

  const blocked = await blockedRunner.start({
    goalRunId: "goal-final-review-blocked",
    goal: "Reserve before final review",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 0.06,
  });
  assert.equal(blocked.status, "budget_reached");
  assert.equal(finalReviewCalls, 0);

  const chargedRunner = new GoalCampaignRunnerV1({
    now: clock.now,
    nowMs: clock.nowMs,
    estimateStepSpendUsd: 0.02,
    estimateFinalReviewSpendUsd: 0.05,
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "sha-final-review",
      worktreeBranch: "orch-final-review",
      worktreePath: "/tmp/wt-final-review",
    }),
    planSteps: async () => ({ steps }),
    runStep: async () => ({
      passed: true,
      spentUsd: 0.02,
      verificationSummary: "ok",
    }),
    verifyFinal: async () => {
      finalReviewCalls += 1;
      return {
        passed: true,
        summary: "Reviewed",
        checks: [],
        // No spendUsd: the provider did not report a trustworthy cost.
      };
    },
  });

  const charged = await chargedRunner.start({
    goalRunId: "goal-final-review-charged",
    goal: "Charge the review estimate when actual is unknown",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 1,
  });
  assert.equal(finalReviewCalls, 1);
  assert.equal(charged.spentUsd, 0.07);
});

test("GoalCampaignRunnerV1 reserves the final review estimate when a goal is resumed", async () => {
  const clock = makeClock();
  const store = new GoalRunStoreV1(undefined, { now: clock.now });
  let finalReviewCalls = 0;

  const firstRunner = new GoalCampaignRunnerV1({
    store,
    now: clock.now,
    nowMs: clock.nowMs,
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "sha-resume-review",
      worktreeBranch: "orch-resume-review",
      worktreePath: "/tmp/wt-resume-review",
    }),
    planSteps: async () => ({
      steps: [{ id: "s1", title: "Step", description: "Do work" }],
    }),
    runStep: async () => ({
      passed: true,
      spentUsd: 0.02,
      verificationSummary: "ok",
    }),
    verifyFinal: async () => {
      finalReviewCalls += 1;
      return {
        passed: false,
        summary: "Retry the final review",
        checks: [],
        spendUsd: 0,
      };
    },
  });

  const first = await firstRunner.start({
    goalRunId: "goal-resume-review",
    goal: "Resume the final review",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 1,
    estimateStepSpendUsd: 0.02,
  });
  assert.equal(first.status, "stalled");
  assert.equal(finalReviewCalls, 1);

  const resumedRunner = new GoalCampaignRunnerV1({
    store,
    now: clock.now,
    nowMs: clock.nowMs,
    prepareWorktree: async () => {
      throw new Error("Should not re-prepare the worktree on resume");
    },
    planSteps: async () => {
      throw new Error("Should not re-plan on resume");
    },
    runStep: async () => {
      throw new Error("Should not re-run a completed step");
    },
    verifyFinal: async () => {
      finalReviewCalls += 1;
      return { passed: true, summary: "Reviewed", checks: [], spendUsd: 0.05 };
    },
  });

  const resumed = await resumedRunner.resume("goal-resume-review", {
    maxSpendUsd: 0.04,
    estimateStepSpendUsd: 0.02,
    estimateFinalReviewSpendUsd: 0.05,
  });
  assert.equal(resumed.status, "budget_reached");
  assert.equal(finalReviewCalls, 1);
});

test("isReadOnlyGoalStep honours the planner flag and recognises read-only wording", () => {
  assert.equal(
    isReadOnlyGoalStep({
      title: "Audit existing harness (read-only)",
      description: "Inspect files. Do not write files or launch the app.",
    }),
    true,
  );
  assert.equal(
    isReadOnlyGoalStep({
      title: "Map isolation hooks",
      description: "Record every external touchpoint.",
      acceptanceCriteria: ["No files modified and no app processes launched"],
    }),
    true,
  );
  assert.equal(
    isReadOnlyGoalStep({
      title: "Add parser",
      description: "Implement the parser in src/parser.ts",
    }),
    false,
  );
  assert.equal(
    isReadOnlyGoalStep({
      title: "Read-only looking title",
      description: "but the planner says it edits",
      readOnly: false,
    }),
    false,
  );
});

test("GoalCampaignRunnerV1 lets read-only steps finish without a diff and still requires a diff for editing steps", async () => {
  const clock = makeClock();
  const requireDiffByStep = new Map<string, boolean>();
  const runner = new GoalCampaignRunnerV1({
    now: clock.now,
    nowMs: clock.nowMs,
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-sha-ro",
      worktreeBranch: "orch-goal-ro",
      worktreePath: "/tmp/wt-goal-ro",
    }),
    planSteps: async () => ({
      steps: [
        {
          id: "step-1",
          title: "Audit existing Electron/Playwright harness (read-only)",
          description: "Inspect the config. Do not write files.",
          acceptanceCriteria: ["No files modified"],
        },
        {
          id: "step-2",
          title: "Add launcher",
          description: "Create the disposable-profile launcher",
          targetFiles: ["e2e/launcher.ts"],
        },
      ],
    }),
    runStep: async (input) => {
      requireDiffByStep.set(
        input.step.id,
        input.workPackage.verification.requireDiff,
      );
      return { passed: true, spentUsd: 0, verificationSummary: "ok" };
    },
    commitStep: async () => ({}),
  });

  const finalState = await runner.start({
    goalRunId: "goal-readonly-1",
    goal: "Build a self-test harness",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 1,
  });

  assert.equal(finalState.status, "awaiting_merge_approval");
  assert.equal(finalState.steps[0]?.readOnly, true);
  assert.equal(finalState.steps[1]?.readOnly, undefined);
  assert.equal(requireDiffByStep.get("step-1"), false);
  assert.equal(requireDiffByStep.get("step-2"), true);
});

test("isUnknownPricedRouteAllowed and ModelRequestSpendGuard enforce per-provider unknown-price authorisation", () => {
  assert.equal(isUnknownPricedRouteAllowed("openrouter", false, []), false);
  assert.equal(
    isUnknownPricedRouteAllowed("openrouter", false, undefined),
    false,
  );
  assert.equal(
    isUnknownPricedRouteAllowed(undefined, false, ["openrouter"]),
    false,
  );
  assert.equal(isUnknownPricedRouteAllowed("", false, ["openrouter"]), false);
  assert.equal(
    isUnknownPricedRouteAllowed("openrouter", false, ["OpenRouter"]),
    true,
  );
  assert.equal(
    isUnknownPricedRouteAllowed("deepseek", false, ["openrouter"]),
    false,
  );
  assert.equal(isUnknownPricedRouteAllowed("deepseek", true, []), true);
  assert.equal(isUnknownPricedRouteAllowed(undefined, true, []), true);

  const guard = createModelRequestSpendGuard({
    stageLimitUsd: 0.75,
    allowUnknownPricing: false,
    allowUnknownPricedProviders: ["openrouter"],
    defaultProviderId: "openrouter",
  });
  // Unlisted provider B fails closed even when provider A is allowed.
  assert.throws(
    () => guard.reserve({ label: "deepseek/unpriced", providerId: "deepseek" }),
    UnknownModelPricingError,
  );
  // Listed provider A is allowed and reserves the full remaining stage budget, never $0.
  const reserved = guard.reserve({
    label: "openrouter/unpriced",
    providerId: "openrouter",
  });
  assert.equal(reserved.reservedUsd, 0.75);
  assert.equal(guard.remainingSpendUsd, 0);
  guard.settle(reserved.intentId, 0.15);
  assert.equal(guard.spentUsd, 0.15);
  assert.equal(guard.remainingSpendUsd, 0.6);

  // Empty allowlist fails closed by default.
  const closedGuard = createModelRequestSpendGuard({
    stageLimitUsd: 0.75,
    allowUnknownPricing: false,
    allowUnknownPricedProviders: [],
    defaultProviderId: "openrouter",
  });
  assert.throws(
    () => closedGuard.reserve({ label: "openrouter/unpriced" }),
    UnknownModelPricingError,
  );
});

test("HybridOrchestratorV1 enforces per-provider unknown-price authorisation and reserves full remaining budget", async () => {
  const clock = makeClock();
  const makeOrchestrator = (
    allowUnknownPricedProviders?: readonly string[],
  ) => {
    let observedWorkerStageLimit = -1;
    const orchestrator = new HybridOrchestratorV1({
      now: clock.now,
      nowMs: clock.nowMs,
      ...(allowUnknownPricedProviders !== undefined
        ? { allowUnknownPricedProviders }
        : {}),
      estimateArchitectSpendUsd: () => null,
      estimateVerifierSpendUsd: () => null,
      runArchitect: async () => ({ summary: "Plan" }),
      prepareWorktree: async () => ({
        baseBranch: "main",
        baseHeadSha: "base-per-provider",
        worktreeBranch: "teyrin/wp-per-provider",
        worktreePath: "/tmp/wt-per-provider",
      }),
      runLocalWorker: async (_pkg, context) => {
        observedWorkerStageLimit = context.spendGuard?.stageLimitUsd ?? -1;
        const reservation = context.spendGuard?.reserve({
          label: "worker unpriced call",
        });
        if (reservation) {
          assert.equal(reservation.reservedUsd, 2.5);
          context.spendGuard?.settle(reservation.intentId, 0.25);
        }
        return {
          changedFiles: ["src/parser.ts"],
          providerId:
            _pkg.execution.localWorkerRoute?.providerId ?? "openrouter",
          modelId: _pkg.execution.localWorkerRoute?.modelId ?? "unpriced-model",
          actualSpendUsd: 0.25,
        };
      },
      runVerifier: async () => ({
        passed: true,
        diffPresent: true,
        checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
        summary: "All checks passed",
      }),
      requestMergeApproval: async () => ({ approved: true }),
      executeMerge: async () => ({ mergeCommitSha: "per-provider-merged" }),
    });
    return {
      orchestrator,
      getObservedWorkerStageLimit: () => observedWorkerStageLimit,
    };
  };

  const makeRoutedPkg = (workPackageId: string, providerId: string) =>
    createWorkPackageV1({
      identity: {
        workPackageId,
        taskId: `task-${workPackageId}`,
        runId: `run-${workPackageId}`,
        createdAt: "2026-10-01T10:00:00.000Z",
      },
      intent: {
        goal: "Test per-provider pricing",
        summary: "Test per-provider pricing",
        acceptanceCriteria: ["Passes"],
      },
      context: {
        workspaceId: "ws-1",
        baseBranch: "main",
        classification: "internal",
      },
      authority: {
        allowedTools: ["code.edit"],
        workerWritablePaths: ["src/**"],
        verifierProtectedPaths: ["tests/**"],
        mergePolicy: "owner_approval_required",
      },
      execution: {
        maxLocalRepairAttempts: 0,
        allowCloudEscalation: false,
        maxCloudEscalations: 0,
        maxSpendUsd: 2.5,
        localWorkerRoute: {
          providerId,
          modelId: "unpriced-model",
        },
      },
      verification: {
        commands: ["pnpm test"],
        requireDiff: true,
      },
    });

  // 1. Default [] fails closed with UnknownModelPricingError.
  await assert.rejects(
    () =>
      makeOrchestrator([]).orchestrator.run(
        makeRoutedPkg("wp-default-closed", "openrouter"),
      ),
    UnknownModelPricingError,
  );

  // 2. Provider A ("openrouter") allowed -> reserves full remaining budget ($2.50), never $0.
  const allowedHarness = makeOrchestrator(["openrouter"]);
  const allowedResult = await allowedHarness.orchestrator.run(
    makeRoutedPkg("wp-provider-a-allowed", "openrouter"),
  );
  assert.equal(allowedResult.verified, true);
  assert.equal(allowedHarness.getObservedWorkerStageLimit(), 2.5);
  assert.equal(allowedResult.budget.spentUsd, 0.25);

  // 3. Provider B ("deepseek") NOT in allowUnknownPricedProviders -> fails closed with UnknownModelPricingError.
  await assert.rejects(
    () =>
      makeOrchestrator(["openrouter"]).orchestrator.run(
        makeRoutedPkg("wp-provider-b-blocked", "deepseek"),
      ),
    UnknownModelPricingError,
  );
});

test("GoalCampaignRunnerV1 enforces per-provider unknown-price authorisation on planning and final review guards", async () => {
  const clock = makeClock();
  const makeRunner = (allowUnknownPricedProviders: readonly string[]) => {
    let observedPlanReserved = -1;
    let observedReviewReserved = -1;
    const runner = new GoalCampaignRunnerV1({
      now: clock.now,
      nowMs: clock.nowMs,
      allowUnknownPricedProviders,
      prepareWorktree: async () => ({
        baseBranch: "main",
        baseHeadSha: "sha-goal-per-provider",
        worktreeBranch: "orch-goal-per-provider",
        worktreePath: "/tmp/wt-goal-per-provider",
      }),
      planSteps: async (input) => {
        const res = input.spendGuard?.reserve({
          label: "plan unpriced",
        });
        observedPlanReserved = res?.reservedUsd ?? -1;
        if (res) input.spendGuard?.settle(res.intentId, 0.2);
        return {
          steps: [{ id: "s1", title: "Step 1", description: "Work" }],
          actualSpendUsd: 0.2,
        };
      },
      runStep: async () => ({
        passed: true,
        spentUsd: 0.1,
        verificationSummary: "ok",
      }),
      verifyFinal: async (_state, _signal, spendGuard) => {
        const res = spendGuard?.reserve({
          label: "review unpriced",
        });
        observedReviewReserved = res?.reservedUsd ?? -1;
        if (res) spendGuard?.settle(res.intentId, 0.05);
        return {
          passed: true,
          summary: "verified",
          checks: [],
          commitSha: "abc1234567890",
          spendUsd: 0.05,
        };
      },
    });
    return {
      runner,
      getReserved: () => ({ observedPlanReserved, observedReviewReserved }),
    };
  };

  // Provider A allowed: reserves remaining budget ($1.00 for plan, $0.70 for final review).
  const allowed = makeRunner(["openrouter"]);
  const ok = await allowed.runner.start({
    goalRunId: "goal-per-provider-allow",
    goal: "Allowed provider",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 1,
    architectRoute: { providerId: "openrouter", modelId: "unpriced-arch" },
  });
  assert.equal(ok.status, "awaiting_merge_approval");
  assert.equal(allowed.getReserved().observedPlanReserved, 1);
  assert.equal(allowed.getReserved().observedReviewReserved, 0.7);

  // Provider B rejected: fails closed during planning.
  const denied = makeRunner(["openrouter"]);
  const blocked = await denied.runner.start({
    goalRunId: "goal-per-provider-deny",
    goal: "Blocked provider",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxSpendUsd: 1,
    architectRoute: { providerId: "deepseek", modelId: "unpriced-arch" },
  });
  assert.equal(blocked.status, "failed");
  assert.match(blocked.lastError ?? "", /no known price/iu);
});

test("normalizeRequiredFilePath, validateRequiredFiles, mergeRequiredFiles, and findMissingRequiredFiles enforce path and boundary safety", () => {
  assert.equal(
    normalizeRequiredFilePath("././src\\\\nested//a.ts"),
    "src/nested/a.ts",
  );
  assert.equal(normalizeRequiredFilePath("  src/file.ts  "), "src/file.ts");
  assert.equal(normalizeRequiredFilePath(""), undefined);
  assert.equal(normalizeRequiredFilePath("."), undefined);
  assert.equal(normalizeRequiredFilePath("./"), undefined);
  assert.equal(normalizeRequiredFilePath("/etc/passwd"), undefined);
  assert.equal(normalizeRequiredFilePath("\\\\server\\share\\a.ts"), undefined);
  assert.equal(normalizeRequiredFilePath("C:\\repo\\a.ts"), undefined);
  assert.equal(normalizeRequiredFilePath("../outside.ts"), undefined);
  assert.equal(normalizeRequiredFilePath("src/../outside.ts"), undefined);
  assert.equal(normalizeRequiredFilePath("src\\..\\outside.ts"), undefined);
  assert.equal(normalizeRequiredFilePath("src/a\0.ts"), undefined);

  assert.deepEqual(
    validateRequiredFiles(["./src\\\\a.ts", "src//a.ts", "src/b.ts"], {
      workerWritablePaths: ["src/**"],
      verifierProtectedPaths: ["tests/**"],
    }),
    ["src/a.ts", "src/b.ts"],
  );

  assert.throws(
    () => validateRequiredFiles(["src/a.ts"], { readOnly: true }),
    /read-only/iu,
  );
  assert.throws(
    () =>
      validateRequiredFiles(["tests/a.test.ts"], {
        workerWritablePaths: ["tests/**"],
        verifierProtectedPaths: ["tests/**"],
      }),
    /verifier_protected/iu,
  );
  assert.throws(
    () =>
      validateRequiredFiles(["package.json"], {
        workerWritablePaths: ["src/**"],
      }),
    /outside_writable_scope/iu,
  );
  assert.throws(
    () => validateRequiredFiles(["src/../secret.ts"]),
    /invalid or unsafe path/iu,
  );

  assert.deepEqual(
    mergeRequiredFiles(["./src/owner.ts"], ["src//owner.ts", "src/plan.ts"]),
    ["src/owner.ts", "src/plan.ts"],
  );
  assert.deepEqual(
    findMissingRequiredFiles(["src/a.ts", "src/b.ts"], [".\\src//a.ts"]),
    ["src/b.ts"],
  );
  assert.deepEqual(findMissingRequiredFiles(["../evil.ts"], ["evil.ts"]), [
    "../evil.ts",
  ]);
});

test("HybridOrchestratorV1 keeps owner requiredFiles non-removable and fails verification when a required file is untouched", async () => {
  const clock = makeClock();
  let mergeApprovalCalled = false;
  const orchestrator = new HybridOrchestratorV1({
    now: clock.now,
    nowMs: clock.nowMs,
    estimateArchitectSpendUsd: () => null,
    estimateLocalWorkerSpendUsd: () => null,
    estimateVerifierSpendUsd: () => null,
    runArchitect: async () => ({
      summary: "Architect tries to drop owner requiredFiles",
      intent: { requiredFiles: ["src/suggested.ts"] },
    }),
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "base-req",
      worktreeBranch: "teyrin/wp-req",
      worktreePath: "/tmp/wt-req",
    }),
    runLocalWorker: async () => ({
      changedFiles: ["src/suggested.ts"],
      providerId: "ollama",
      modelId: "qwen",
    }),
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
      summary: "Checks passed",
    }),
    requestMergeApproval: async () => {
      mergeApprovalCalled = true;
      return { approved: true };
    },
    executeMerge: async () => ({ mergeCommitSha: "merged-req" }),
  });

  const pkg = createWorkPackageV1({
    identity: {
      workPackageId: "wp-req-files",
      taskId: "task-req-files",
      runId: "run-req-files",
      createdAt: "2026-10-01T10:00:00.000Z",
    },
    intent: {
      goal: "Update owner required file",
      requiredFiles: ["./src\\\\owner.ts"],
    },
    context: {
      workspaceId: "ws-1",
      baseBranch: "main",
      classification: "internal",
    },
    authority: {
      allowedTools: ["code.edit"],
      workerWritablePaths: ["src/**"],
      verifierProtectedPaths: ["tests/**"],
      mergePolicy: "owner_approval_required",
    },
    execution: {
      maxLocalRepairAttempts: 0,
      allowCloudEscalation: false,
      maxCloudEscalations: 0,
      maxSpendUsd: 1,
    },
    verification: {
      commands: ["pnpm test"],
      requireDiff: true,
    },
  });

  const result = await orchestrator.run(pkg);
  assert.equal(result.verified, false);
  assert.equal(result.merged, false);
  assert.equal(mergeApprovalCalled, false);
  assert.deepEqual(result.workPackage.intent.requiredFiles, [
    "src/owner.ts",
    "src/suggested.ts",
  ]);
  assert.match(result.lastVerification?.summary ?? "", /src\/owner\.ts/u);
});

test("GoalCampaignRunnerV1 validates requiredFiles, rejects readOnly/out-of-scope plans, enforces per-step & final checks, and persists across restart", async () => {
  const clock = makeClock();

  // 1. Rejects non-empty requiredFiles on a read-only step.
  const readOnlyRunner = new GoalCampaignRunnerV1({
    now: clock.now,
    nowMs: clock.nowMs,
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "sha-1",
      worktreeBranch: "orch-1",
      worktreePath: "/tmp/wt-1",
    }),
    planSteps: async () => ({
      steps: [
        {
          id: "audit",
          title: "Read-only audit",
          description: "Inspect files",
          readOnly: true,
          requiredFiles: ["src/a.ts"],
        },
      ],
    }),
    runStep: async () => ({ passed: true }),
  });
  const badReadOnly = await readOnlyRunner.start({
    goalRunId: "goal-ro-req",
    goal: "Bad read-only requiredFiles",
    workspaceId: "ws-1",
    baseBranch: "main",
  });
  assert.equal(badReadOnly.status, "failed");
  assert.match(badReadOnly.lastError ?? "", /read-only/iu);

  // 2. Rejects planner requiredFiles violating verifierProtectedPaths or traversal.
  const protectedRunner = new GoalCampaignRunnerV1({
    now: clock.now,
    nowMs: clock.nowMs,
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "sha-2",
      worktreeBranch: "orch-2",
      worktreePath: "/tmp/wt-2",
    }),
    planSteps: async () => ({
      steps: [
        {
          id: "edit",
          title: "Edit",
          description: "Edit",
          requiredFiles: ["tests/locked.test.ts"],
        },
      ],
    }),
    runStep: async () => ({ passed: true }),
  });
  const badProtected = await protectedRunner.start({
    goalRunId: "goal-prot-req",
    goal: "Bad protected requiredFiles",
    workspaceId: "ws-1",
    baseBranch: "main",
    workerWritablePaths: ["src/**", "tests/**"],
    verifierProtectedPaths: ["tests/**"],
  });
  assert.equal(badProtected.status, "failed");
  assert.match(badProtected.lastError ?? "", /verifier_protected/iu);

  // 3. Per-step & final enforcement with non-removable campaign requiredFiles and JSON persistence.
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-goal-req-"));
  const store = new GoalRunStoreV1(
    new JsonFileGoalRunPersistenceV1(join(tempDir, "goals.json")),
    { now: clock.now },
  );
  const runner = new GoalCampaignRunnerV1({
    store,
    now: clock.now,
    nowMs: clock.nowMs,
    prepareWorktree: async () => ({
      baseBranch: "main",
      baseHeadSha: "sha-3",
      worktreeBranch: "orch-3",
      worktreePath: "/tmp/wt-3",
    }),
    planSteps: async () => ({
      // Planner omits campaign-level requiredFiles, only declares step file.
      steps: [
        {
          id: "step-1",
          title: "Edit step file",
          description: "Edit src/step.ts",
          requiredFiles: ["./src\\\\step.ts"],
        },
      ],
    }),
    runStep: async () => ({
      passed: true,
      changedFiles: ["src/step.ts"],
    }),
    commitStep: async () => ({ commitSha: "step-commit-sha" }),
    verifyFinal: async () => ({
      passed: true,
      summary: "Checks passed",
      checks: [{ command: "pnpm test", passed: true, exitCode: 0 }],
      commitSha: "step-commit-sha",
      // Owner-supplied src/owner.ts was never touched!
      changedFiles: ["src/step.ts"],
    }),
  });

  const finalFail = await runner.start({
    goalRunId: "goal-persist-req",
    goal: "Must touch owner and step files",
    workspaceId: "ws-1",
    baseBranch: "main",
    workerWritablePaths: ["src/**"],
    requiredFiles: ["./src//owner.ts"],
  });
  assert.equal(finalFail.status, "stalled");
  assert.match(finalFail.pausedReason ?? "", /src\/owner\.ts/u);

  const reloaded = await new GoalRunStoreV1(
    new JsonFileGoalRunPersistenceV1(join(tempDir, "goals.json")),
  ).get("goal-persist-req", { reload: true });
  assert.deepEqual(reloaded?.requiredFiles, ["src/owner.ts"]);
  assert.deepEqual(reloaded?.steps[0]?.requiredFiles, ["src/step.ts"]);
});

test("BudgetReservationLedgerV1 and ModelRequestSpendGuard support unbounded mode while tracking actual spend", () => {
  const ledger = new BudgetReservationLedgerV1({
    maxSpendUsd: 0,
    unbounded: true,
  });
  assert.equal(ledger.unbounded, true);
  assert.equal(ledger.remainingSpendUsd, Number.POSITIVE_INFINITY);
  const r = ledger.reserve("stage-1", 2.5);
  assert.equal(r.ok, true);
  ledger.settle("stage-1", 1.75);
  assert.equal(ledger.spentUsd, 1.75);
  assert.equal(ledger.maxSpendUsd, 0);

  const guard = createModelRequestSpendGuard({
    stageLimitUsd: 0,
    unbounded: true,
    allowUnknownPricing: true,
  });
  assert.equal(guard.remainingSpendUsd, Number.POSITIVE_INFINITY);
  const g1 = guard.reserve({ label: "req-1", estimatedSpendUsd: 1.5 });
  guard.settle(g1.intentId, 1.4);
  const g2 = guard.reserve({ label: "req-2" });
  guard.settle(g2.intentId, 0.25);
  assert.equal(guard.spentUsd, 1.65);
});
