import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ChatRunRecordV1,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { resolveAutoChatMode } from "../src/main/chat-auto-mode.js";
import {
  FounderDesktopRuntime,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import {
  createKeyProvider,
  withoutChatRunRecordHash,
} from "../src/main/founder-runtime-helpers.js";
import {
  createOrchestratorModelExecutors,
  normalizeTestStepDependenciesAndScope,
  parsePlannedGoalSteps,
  resolveParallelCodingWorkerPool,
} from "../src/main/founder-runtime-orchestrator.js";
import {
  rtActiveCooldownKeys,
  rtRecordRouteFailure,
} from "../src/main/founder-runtime-routing.js";
import type { FounderRuntimeContext } from "../src/main/founder-runtime-types.js";
import { HostGit } from "../src/main/host-git.js";
import {
  createLocalCliProviderDefinition,
  type RuntimeProviderDefinition,
} from "../src/main/local-cli-providers.js";
import type { AvailableModelV1 } from "../src/main/model-routes.js";
import {
  DesktopOrchestratorRuntimeV1,
  createWorktreeVerifierCommandRunner,
  runIndependentVerifier,
  selectOrchestrationRoutes,
} from "../src/main/orchestrator-runtime.js";
import {
  BUILT_IN_FOUNDER_PROVIDERS,
  createOllamaProviderDefinition,
} from "../src/main/provider-profiles.js";
import { orderStepCommandsFastestFirst } from "../src/main/verification-scope.js";
import {
  createWorkPackageV1,
  JsonFileParallelRunPersistenceV1,
  ModelRequestBudgetExceededError,
  TransactionalTaskEventStoreV2,
  type ModelRequestSpendGuardV1,
  type ParallelRunStoreStateV1,
} from "@teyrin/task-runtime";

const TEST_AUTHOR = { email: "test@teyrin.local", name: "Teyrin Test" };

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createFixtureRepo(): { repoPath: string; hostGit: HostGit } {
  const repoPath = mkdtempSync(join(tmpdir(), "teyrin-native-rel-"));
  runGit(repoPath, ["init", "-q", "--initial-branch=main"]);
  runGit(repoPath, ["config", "user.email", TEST_AUTHOR.email]);
  runGit(repoPath, ["config", "user.name", TEST_AUTHOR.name]);
  mkdirSync(join(repoPath, "src"), { recursive: true });
  writeFileSync(
    join(repoPath, "src", "math.ts"),
    "export const add = (a: number, b: number) => a + b;\n",
    "utf8",
  );
  writeFileSync(
    join(repoPath, "src", "math.test.ts"),
    'import assert from "node:assert/strict";\n',
    "utf8",
  );
  runGit(repoPath, ["add", "."]);
  runGit(repoPath, ["commit", "-q", "-m", "initial commit"]);
  return { repoPath, hostGit: new HostGit() };
}

function createInMemoryParallelAdapter() {
  let state: ParallelRunStoreStateV1 | undefined;
  return {
    load: () => state,
    save: (next: ParallelRunStoreStateV1) => {
      state = next;
    },
  };
}

function openRouterWithModels(
  models: readonly string[],
): RuntimeProviderDefinition {
  const base = BUILT_IN_FOUNDER_PROVIDERS.find(
    (entry) => entry.id === "openrouter",
  )!;
  return {
    ...base,
    policy: {
      ...base.policy,
      endpointProfile: {
        ...base.policy.endpointProfile,
        permittedModels: [...models],
      },
    },
  };
}

test("smart selectOrchestrationRoutes ranks OpenRouter models by preset, complexity, F01, unknown pricing, and interactive guards", () => {
  const openrouter = openRouterWithModels([
    "anthropic/claude-opus-4.6",
    "anthropic/claude-sonnet-4.6",
    "deepseek/deepseek-v4.1-flash-1214",
    "openai/gpt-5.2",
    "mystery/unpriced-model",
  ]);
  const deepseek = BUILT_IN_FOUNDER_PROVIDERS.find(
    (entry) => entry.id === "deepseek",
  )!;
  const claudeCli = createLocalCliProviderDefinition("claude-cli")!;
  const ollama = createOllamaProviderDefinition(["qwen2.5-coder:14b"]);

  const catalogModels: AvailableModelV1[] = [
    {
      providerId: "openrouter",
      model: "anthropic/claude-opus-4.6",
      label: "Claude Opus 4.6",
      tier: "flagship",
      contextTokens: 200_000,
      promptPerMillionTokens: 15,
      completionPerMillionTokens: 75,
    },
    {
      providerId: "openrouter",
      model: "anthropic/claude-sonnet-4.6",
      label: "Claude Sonnet 4.6",
      tier: "strong",
      contextTokens: 200_000,
      promptPerMillionTokens: 3,
      completionPerMillionTokens: 15,
    },
    {
      providerId: "openrouter",
      model: "deepseek/deepseek-v4.1-flash-1214",
      label: "DeepSeek Chat (OpenRouter)",
      tier: "strong",
      contextTokens: 128_000,
      promptPerMillionTokens: 0.27,
      completionPerMillionTokens: 1.1,
    },
    {
      providerId: "openrouter",
      model: "openai/gpt-5.2",
      label: "GPT-5.2 (OpenRouter)",
      tier: "flagship",
      contextTokens: 256_000,
      promptPerMillionTokens: 2.5,
      completionPerMillionTokens: 10,
    },
    {
      providerId: "openrouter",
      model: "mystery/unpriced-model",
      label: "Unpriced Model",
      tier: "flagship",
    },
    {
      providerId: "deepseek",
      model: "deepseek-flash",
      label: "DeepSeek Chat",
      tier: "strong",
      contextTokens: 128_000,
      promptPerMillionTokens: 0.27,
      completionPerMillionTokens: 1.1,
    },
    {
      providerId: "claude-cli",
      model: claudeCli.policy.endpointProfile.permittedModels[0]!,
      label: "Claude CLI",
      tier: "flagship",
      isSubscription: true,
    },
    {
      providerId: "ollama",
      model: "qwen2.5-coder:14b",
      label: "Qwen 2.5 Coder 14B",
      tier: "strong",
      isLocal: true,
    },
  ];

  // Unpriced cloud model is never selected when allowUnknownPricedModels is false.
  const onlyUnpriced = selectOrchestrationRoutes({
    providers: [openRouterWithModels(["mystery/unpriced-model"])],
    classification: "internal",
    routingPreset: "maximum_quality",
    availableModels: [
      {
        providerId: "openrouter",
        model: "mystery/unpriced-model",
        tier: "flagship",
      },
    ],
    allowUnknownPricedModels: false,
  });
  assert.equal(onlyUnpriced.architectRoute, undefined);
  assert.equal(onlyUnpriced.localWorkerRoute, undefined);

  // Demanding complex goal with balanced + non-interactive selects strong/flagship
  // API routes rather than unverified DeepSeek-only lock or background CLI quota.
  const demandingAuto = selectOrchestrationRoutes({
    providers: [deepseek, openrouter, claudeCli, ollama],
    classification: "internal",
    goal: "Refactor security sandbox and multi-file budget ledger reconciliation end-to-end",
    routingPreset: "balanced",
    availableModels: catalogModels,
    interactiveSession: false,
    allowUnknownPricedModels: false,
  });
  assert.ok(demandingAuto.architectRoute);
  assert.notEqual(demandingAuto.architectRoute.providerId, "claude-cli");
  assert.ok(demandingAuto.localWorkerRoute);
  assert.notEqual(demandingAuto.localWorkerRoute.providerId, "claude-cli");
  assert.ok(demandingAuto.cloudEscalationRoute);
  // Reviewer maintains independence from both architect and worker (or uses distinct model).
  assert.ok(demandingAuto.reviewerRoute);
  assert.ok(
    demandingAuto.reviewerRoute.providerId !==
      demandingAuto.architectRoute.providerId ||
      demandingAuto.reviewerRoute.modelId !==
        demandingAuto.architectRoute.modelId,
  );

  // Single-provider OpenRouter gateway escalates from worker to a distinct flagship model
  // and keeps reviewer distinct from architect + worker.
  const openRouterOnly = selectOrchestrationRoutes({
    providers: [openrouter],
    classification: "internal",
    goal: "Fix small formatting helper",
    routingPreset: "balanced",
    availableModels: catalogModels.filter(
      (entry) => entry.providerId === "openrouter",
    ),
    allowUnknownPricedModels: false,
  });
  assert.ok(openRouterOnly.localWorkerRoute);
  assert.ok(openRouterOnly.cloudEscalationRoute);
  assert.notEqual(
    openRouterOnly.cloudEscalationRoute.modelId,
    openRouterOnly.localWorkerRoute.modelId,
  );
  assert.ok(openRouterOnly.reviewerRoute);
  assert.notEqual(
    openRouterOnly.reviewerRoute.modelId,
    openRouterOnly.architectRoute?.modelId,
  );

  // autonomous_value prefers proven reliable model even if list price is slightly higher.
  const scorecardBased = selectOrchestrationRoutes({
    providers: [deepseek, openrouter],
    classification: "internal",
    goal: "Update helper function",
    routingPreset: "autonomous_value",
    availableModels: catalogModels.filter(
      (entry) =>
        entry.providerId === "deepseek" ||
        (entry.providerId === "openrouter" &&
          entry.model === "anthropic/claude-sonnet-4.6"),
    ),
    scorecard: [
      {
        providerId: "deepseek",
        modelId: "deepseek-flash",
        sampleCount: 12,
        successRate: 0.3,
        costPerVerifiedCompletionUsd: 0.06,
      },
      {
        providerId: "openrouter",
        modelId: "anthropic/claude-sonnet-4.6",
        sampleCount: 12,
        successRate: 0.95,
        costPerVerifiedCompletionUsd: 0.03,
      },
    ],
  });
  assert.equal(scorecardBased.localWorkerRoute?.providerId, "openrouter");
  assert.equal(
    scorecardBased.localWorkerRoute?.modelId,
    "anthropic/claude-sonnet-4.6",
  );

  // subscription_first in interactive session prefers authenticated subscription CLI.
  const subFirst = selectOrchestrationRoutes({
    providers: [deepseek, openrouter, claudeCli],
    classification: "internal",
    goal: "Implement feature",
    routingPreset: "subscription_first",
    availableModels: catalogModels,
    interactiveSession: true,
  });
  assert.equal(subFirst.localWorkerRoute?.providerId, "claude-cli");

  // local_only forces local Ollama only.
  const localOnly = selectOrchestrationRoutes({
    providers: [openrouter, ollama],
    classification: "internal",
    goal: "Implement feature",
    routingPreset: "local_only",
    availableModels: catalogModels,
  });
  assert.equal(localOnly.localWorkerRoute?.providerId, "ollama");
  assert.equal(localOnly.architectRoute?.providerId, "ollama");
  assert.equal(localOnly.cloudEscalationRoute, undefined);
  assert.equal(localOnly.allowCloudEscalation, false);

  // F01: restricted classification stays strictly local even under maximum_quality.
  const restricted = selectOrchestrationRoutes({
    providers: [openrouter, deepseek, ollama],
    classification: "restricted",
    goal: "Migrate encryption pipeline",
    routingPreset: "maximum_quality",
    availableModels: catalogModels,
    allowCloudEscalation: true,
  });
  assert.equal(restricted.architectRoute?.providerId, "ollama");
  assert.equal(restricted.localWorkerRoute?.providerId, "ollama");
  assert.equal(restricted.reviewerRoute?.providerId, "ollama");
  assert.equal(restricted.cloudEscalationRoute, undefined);
  assert.equal(restricted.allowCloudEscalation, false);
});

test("parsePlannedGoalSteps repairs readOnly + requiredFiles conflicts and normalizes repo paths", () => {
  const steps = parsePlannedGoalSteps([
    {
      id: "step-audit",
      title: "Inspect existing parser and verify tests",
      description: "Read-only audit step",
      workerRole: "research",
      readOnly: true,
      requiredFiles: ["./src/math.ts"],
    },
    {
      id: "step-edit",
      title: "Update helper and regression tests",
      description: "Implement fix cleanly in src/math.ts and src/math.test.ts",
      readOnly: true,
      targetFiles: ["./src/../src/math.ts", "src\\math.test.ts", "/abs/bad.ts"],
      requiredFiles: ["./src/math.ts"],
    },
  ]);
  assert.equal(steps.length, 2);
  // Research/audit step keeps readOnly: true and drops conflicting requiredFiles.
  assert.equal(steps[0]?.readOnly, true);
  assert.equal(steps[0]?.requiredFiles, undefined);
  // Coding step clears erroneous readOnly: true, normalizes paths, drops unsafe absolute path.
  assert.equal(steps[1]?.readOnly, false);
  assert.deepEqual(steps[1]?.targetFiles, ["src/math.ts", "src/math.test.ts"]);
  assert.deepEqual(steps[1]?.requiredFiles, ["src/math.ts"]);
});

test("runParallelCampaign recovers inside a step via repair loop, escalates on repeated failure, fails closed on boundary violation, and repairs once on Architect feedback", async () => {
  const { repoPath, hostGit } = createFixtureRepo();
  const stateDir = mkdtempSync(join(tmpdir(), "teyrin-rel-state-"));
  const persistenceFile = join(stateDir, "parallel.json");
  try {
    const runtime = new DesktopOrchestratorRuntimeV1({
      hostGit,
      parallelRunAdapter: createInMemoryParallelAdapter(),
      goalRunAdapter: new JsonFileParallelRunPersistenceV1(
        persistenceFile,
      ) as never,
    });

    // 1. In-step local repair followed by stronger-model escalation on repeated failure.
    const stagesSeen: string[] = [];
    const routesSeen: string[] = [];
    const repaired = await runtime.runParallelCampaign({
      goalRunId: "goal-step-repair-escalation",
      repoPath,
      goal: "Update math.ts cleanly",
      workspaceId: "ws-rel",
      baseBranch: "main",
      classification: "internal",
      maxSpendUsd: 1,
      maxLocalRepairAttempts: 1,
      maxCloudEscalations: 1,
      escalationRoute: {
        providerId: "anthropic",
        modelId: "claude-opus-4.6",
        routeId: "anthropic",
        label: "Anthropic (claude-opus-4.6)",
      },
      estimatePlanSpendUsd: null,
      estimateStepSpendUsd: null,
      estimateIntegrationSpendUsd: null,
      planSteps: async () => ({
        steps: [
          {
            id: "step-1",
            title: "Edit math helper",
            description: "Update add helper",
            targetFiles: ["src/math.ts"],
            requiredFiles: ["src/math.ts"],
            route: {
              providerId: "deepseek",
              modelId: "deepseek-flash",
              routeId: "deepseek",
              label: "DeepSeek (deepseek-flash)",
            },
          },
        ],
      }),
      runLocalWorker: async () => ({
        changedFiles: [],
        providerId: "deepseek",
        modelId: "deepseek-flash",
      }),
      runRoutedWorker: async (step, pkg, attempt) => {
        stagesSeen.push(attempt.stage);
        routesSeen.push(`${step.route?.providerId}:${step.route?.modelId}`);
        if (attempt.stage === "local_worker") {
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a - b; // bug 1\n",
            "utf8",
          );
        } else if (attempt.stage === "local_repair") {
          assert.match(attempt.failureDiagnostics ?? "", /BUG_MARKER/);
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a * b; // still wrong\n",
            "utf8",
          );
        } else {
          assert.equal(attempt.stage, "cloud_escalation");
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a + b + 1 - 1;\n",
            "utf8",
          );
        }
        return {
          providerId: step.route?.providerId ?? "deepseek",
          modelId: step.route?.modelId ?? "deepseek-flash",
          changedFiles: ["src/math.ts"],
          summary: `Attempt ${attempt.stage}`,
          actualSpendUsd: 0.002,
        };
      },
      runVerifier: async (pkg) => {
        const content = readFileSync(
          join(pkg.context.worktreePath, "src/math.ts"),
          "utf8",
        );
        const ok = content.includes("a + b");
        return {
          passed: ok,
          checks: [
            {
              command: "unit-check",
              passed: ok,
              exitCode: ok ? 0 : 1,
              durationMs: 5,
              ...(ok ? {} : { errorMessage: "BUG_MARKER: expected a + b" }),
            },
          ],
          diffPresent: true,
          summary: ok ? "All checks passed." : "BUG_MARKER: expected a + b",
          ...(ok ? {} : { failureDiagnostics: "BUG_MARKER: expected a + b" }),
        };
      },
      requestMergeApproval: async () => ({ approved: false }),
      executeMerge: async () => {
        throw new Error("Should stop at awaiting_merge_approval");
      },
    });
    assert.equal(repaired.status, "awaiting_merge_approval");
    assert.deepEqual(stagesSeen, [
      "local_worker",
      "local_repair",
      "cloud_escalation",
    ]);
    assert.deepEqual(routesSeen, [
      "deepseek:deepseek-flash",
      "deepseek:deepseek-flash",
      "anthropic:claude-opus-4.6",
    ]);

    // 2. Protected-path boundary violation fails closed immediately without retries.
    let boundaryAttempts = 0;
    const boundaryRun = await runtime.runParallelCampaign({
      goalRunId: "goal-boundary-fail-closed",
      repoPath,
      goal: "Only edit src/math.ts",
      workspaceId: "ws-rel",
      baseBranch: "main",
      classification: "internal",
      workerWritablePaths: ["src/math.ts"],
      verifierProtectedPaths: ["src/math.test.ts"],
      maxLocalRepairAttempts: 2,
      maxCloudEscalations: 1,
      estimatePlanSpendUsd: null,
      estimateStepSpendUsd: null,
      estimateIntegrationSpendUsd: null,
      planSteps: async () => ({
        steps: [
          {
            id: "step-1",
            title: "Touch math",
            description: "Modify math",
          },
        ],
      }),
      runLocalWorker: async (pkg) => {
        boundaryAttempts += 1;
        writeFileSync(
          join(pkg.context.worktreePath, "src/math.test.ts"),
          "// bad\n",
          "utf8",
        );
        return {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          changedFiles: ["src/math.test.ts"],
          summary: "edited protected path",
        };
      },
      runVerifier: async () => ({
        passed: true,
        checks: [{ command: "ok", passed: true, exitCode: 0, durationMs: 1 }],
        diffPresent: true,
        summary: "ok",
      }),
      requestMergeApproval: async () => ({ approved: false }),
      executeMerge: async () => {
        throw new Error("Should not merge");
      },
    });
    assert.equal(boundaryRun.status, "failed");
    assert.equal(boundaryAttempts, 1);

    // 3. Architect-feedback integration repair fixes rejected integration diff in 1 pass.
    let reviewCount = 0;
    let integrationRepairCalls = 0;
    const archRepaired = await runtime.runParallelCampaign({
      goalRunId: "goal-arch-repair",
      repoPath,
      goal: "Add subtract export cleanly",
      workspaceId: "ws-rel",
      baseBranch: "main",
      classification: "internal",
      maxSpendUsd: 1,
      maxLocalRepairAttempts: 1,
      maxCloudEscalations: 0,
      estimatePlanSpendUsd: null,
      estimateStepSpendUsd: null,
      estimateIntegrationSpendUsd: null,
      planSteps: async () => ({
        steps: [
          {
            id: "step-1",
            title: "Add export",
            description: "Add sub helper",
            targetFiles: ["src/math.ts"],
          },
        ],
      }),
      runLocalWorker: async (pkg, attempt) => {
        if (attempt.localRepairCount > 0) {
          integrationRepairCalls += 1;
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n",
            "utf8",
          );
          return {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            changedFiles: ["src/math.ts"],
            summary: "fixed architect feedback",
            actualSpendUsd: 0.001,
          };
        }
        writeFileSync(
          join(pkg.context.worktreePath, "src/math.ts"),
          "export const add = (a: number, b: number) => a + b;\n// missing sub\n",
          "utf8",
        );
        return {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          changedFiles: ["src/math.ts"],
          summary: "initial change",
          actualSpendUsd: 0.001,
        };
      },
      runVerifier: async () => ({
        passed: true,
        checks: [
          { command: "check", passed: true, exitCode: 0, durationMs: 1 },
        ],
        diffPresent: true,
        summary: "passed",
      }),
      runArchitectReview: async (reviewInput) => {
        reviewCount += 1;
        const ok = reviewInput.diff.includes("export const sub");
        return {
          approved: ok,
          feedback: ok
            ? "Looks complete."
            : "Please export `sub` in src/math.ts.",
          actualSpendUsd: 0.001,
        };
      },
      requestMergeApproval: async () => ({ approved: false }),
      executeMerge: async () => {
        throw new Error("Should stop at awaiting_merge_approval");
      },
    });
    assert.equal(archRepaired.status, "awaiting_merge_approval");
    assert.equal(integrationRepairCalls, 1);
    assert.equal(reviewCount, 2);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("failFast verifier halts on first failure, step ordering prioritizes fast checks first, and chat-auto-mode matches Run the build", async () => {
  assert.equal(
    resolveAutoChatMode("Run the build for this project", true),
    "build",
  );
  assert.equal(
    resolveAutoChatMode("Please build a parser module", true),
    "build",
  );

  const ordered = orderStepCommandsFastestFirst(
    [
      "corepack pnpm --filter @teyrin/other run test",
      "corepack pnpm --filter @teyrin/desktop run test",
      "corepack pnpm --filter @teyrin/desktop run typecheck",
      "corepack pnpm --filter @teyrin/contracts run build",
      "corepack pnpm --filter @teyrin/other run lint",
    ],
    ["@teyrin/desktop"],
  );
  assert.deepEqual(ordered, [
    "corepack pnpm --filter @teyrin/contracts run build",
    "corepack pnpm --filter @teyrin/desktop run typecheck",
    "corepack pnpm --filter @teyrin/desktop run test",
    "corepack pnpm --filter @teyrin/other run test",
    "corepack pnpm --filter @teyrin/other run lint",
  ]);

  const { repoPath } = createFixtureRepo();
  try {
    const pkg = createWorkPackageV1({
      identity: {
        workPackageId: "wp-failfast",
        taskId: "task-ff",
        runId: "run-ff",
      },
      intent: { goal: "Test failFast", acceptanceCriteria: ["typecheck"] },
      context: {
        workspaceId: "ws-ff",
        worktreePath: repoPath,
        worktreeBranch: "main",
        baseBranch: "main",
        baseHeadSha: runGit(repoPath, ["rev-parse", "HEAD"]),
      },
      verification: {
        commands: ["pnpm run typecheck", "pnpm test"],
        requireDiff: false,
      },
    });
    const ranFailFast: string[] = [];
    const fastResult = await runIndependentVerifier({
      workPackage: pkg,
      changedFiles: ["src/math.ts"],
      failFast: true,
      commandRunner: async (command) => {
        ranFailFast.push(command);
        return {
          exitCode: 1,
          stdout: "",
          stderr: `${command} failed`,
          durationMs: 1,
        };
      },
    });
    assert.equal(fastResult.passed, false);
    assert.deepEqual(ranFailFast, ["pnpm run typecheck"]);

    const ranAll: string[] = [];
    const integrationResult = await runIndependentVerifier({
      workPackage: pkg,
      changedFiles: ["src/math.ts"],
      failFast: false,
      commandRunner: async (command) => {
        ranAll.push(command);
        return {
          exitCode: 1,
          stdout: "",
          stderr: `${command} failed`,
          durationMs: 1,
        };
      },
    });
    assert.equal(integrationResult.passed, false);
    assert.deepEqual(ranAll, ["pnpm run typecheck", "pnpm test"]);

    // Direct worktree command runner executes on host with scrubbed TEYRIN_* env.
    const hostRunner = createWorktreeVerifierCommandRunner(repoPath);
    const prevEnv = process.env["TEYRIN_INTERNAL_TEST_CANARY"];
    process.env["TEYRIN_INTERNAL_TEST_CANARY"] = "must-not-leak";
    try {
      const envCheck = await hostRunner(
        `"${process.execPath}" -e "process.stdout.write(String(process.env.TEYRIN_INTERNAL_TEST_CANARY || 'clean'))"`,
        { cwd: repoPath, timeoutMs: 5_000 },
      );
      assert.equal(envCheck.exitCode, 0);
      assert.equal(envCheck.stdout.trim(), "clean");
    } finally {
      if (prevEnv === undefined) {
        delete process.env["TEYRIN_INTERNAL_TEST_CANARY"];
      } else {
        process.env["TEYRIN_INTERNAL_TEST_CANARY"] = prevEnv;
      }
    }
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
  }
});

test("createOrchestratorModelExecutors cascades across multiple quota-exhausted providers and never leaks restricted tasks to cloud", async () => {
  const claudeCli = createLocalCliProviderDefinition("claude-cli")!;
  const codexCli = createLocalCliProviderDefinition("codex-cli")!;
  const baseDeepSeek = BUILT_IN_FOUNDER_PROVIDERS.find(
    (entry) => entry.id === "deepseek",
  )!;
  const testDeepSeek: RuntimeProviderDefinition = {
    ...baseDeepSeek,
    requiresCredential: false,
    policy: {
      ...baseDeepSeek.policy,
      dataPolicy: {
        ...baseDeepSeek.policy.dataPolicy,
        allowedClassifications: ["internal", "confidential"],
      },
    },
  };
  const ollama = createOllamaProviderDefinition(["qwen2.5-coder:14b"]);

  const fakeCtx = {
    state: {
      now: () => Date.now(),
      routeCooldowns: new Map<string, number>(),
      localResources: {
        getSnapshot: () => ({ activeLocalModel: undefined }),
      },
      founderState: {
        loadRollingSpendCaps: () => ({
          dailyUsd: 5,
          monthlyUsd: 25,
          perTaskUsd: 1,
        }),
        loadRoutingPreset: () => "balanced" as const,
      },
      usageLog: {
        record: () => undefined,
        remainingRollingHeadroomUsd: () => 5,
        tryReserveRollingSpend: () => ({
          knownFree: false,
          maxCompletionTokens: 4096,
          ok: true,
          release: () => undefined,
        }),
      },
    },
  } as unknown as FounderRuntimeContext;

  const catalog: AvailableModelV1[] = [
    {
      providerId: "claude-cli",
      model: claudeCli.policy.endpointProfile.permittedModels[0]!,
      tier: "flagship",
      isSubscription: true,
    },
    {
      providerId: "codex-cli",
      model: codexCli.policy.endpointProfile.permittedModels[0]!,
      tier: "flagship",
      isSubscription: true,
    },
    {
      providerId: "deepseek",
      model: "deepseek-v4-pro",
      tier: "flagship",
      promptPerMillionTokens: 0.55,
      completionPerMillionTokens: 2.19,
    },
    {
      providerId: "ollama",
      model: "qwen2.5-coder:14b",
      tier: "strong",
      isLocal: true,
    },
  ];

  const calls: string[] = [];
  const { completeRoute } = createOrchestratorModelExecutors(fakeCtx, {
    configured: [claudeCli, codexCli, testDeepSeek, ollama],
    inputClassification: "internal",
    taskId: "task-multi-hop",
    routingOptions: {
      allowFallbackOnQuota: true,
      routingPreset: "subscription_first",
      availableModels: catalog,
      interactiveSession: true,
    },
    streamAdapterFor: (definition) => ({
      async *[Symbol.asyncIterator]() {
        calls.push(definition.id);
        if (definition.id === "claude-cli" || definition.id === "codex-cli") {
          yield {
            type: "response.failed",
            error: {
              code: "rate_limited",
              message: `${definition.id} usage limit reached`,
              retryable: false,
            },
          } as never;
          return;
        }
        yield {
          type: "response.delta",
          delta: {
            text: '{"steps":[{"id":"s1","title":"Fix","description":"Fix"}]}',
          },
        } as never;
        yield {
          type: "response.completed",
          finishReason: "stop",
          usage: { promptTokens: 100, completionTokens: 40, totalTokens: 140 },
        } as never;
      },
    }),
  });

  const initialRoute = {
    providerId: claudeCli.id,
    modelId: claudeCli.policy.endpointProfile.permittedModels[0]!,
    routeId: claudeCli.id,
  };
  const reply = await completeRoute(
    initialRoute,
    "Plan steps",
    "Implement helper",
  );
  assert.equal(reply.providerId, "deepseek");
  assert.deepEqual(calls, ["claude-cli", "codex-cli", "deepseek"]);

  // Restricted classification MUST NOT cascade to cloud when local ollama hits quota.
  const restrictedCalls: string[] = [];
  const restrictedExecutors = createOrchestratorModelExecutors(
    {
      state: {
        ...fakeCtx.state,
        routeCooldowns: new Map<string, number>(),
      },
    } as unknown as FounderRuntimeContext,
    {
      configured: [testDeepSeek, ollama],
      inputClassification: "restricted",
      taskId: "task-restricted-no-cloud",
      routingOptions: {
        allowFallbackOnQuota: true,
        routingPreset: "balanced",
        availableModels: catalog,
      },
      streamAdapterFor: (definition) => ({
        async *[Symbol.asyncIterator]() {
          restrictedCalls.push(definition.id);
          yield {
            type: "response.failed",
            error: {
              code: "rate_limited",
              message: "usage limit",
              retryable: false,
            },
          } as never;
        },
      }),
    },
  );
  await assert.rejects(
    () =>
      restrictedExecutors.completeRoute(
        {
          providerId: "ollama",
          modelId: "qwen2.5-coder:14b",
          routeId: "ollama",
        },
        "Plan steps",
        "Private repo task",
      ),
    /usage limit|credits/iu,
  );
  assert.deepEqual(restrictedCalls, ["ollama"]);
});

test("createOrchestratorModelExecutors cascades preflight route rejections cleanly, releases zero-output reservations, settles post-output failures conservatively, and isolates restricted tasks", async () => {
  const claudeCli = createLocalCliProviderDefinition("claude-cli")!;
  const codexCli = createLocalCliProviderDefinition("codex-cli")!;
  const agyCli = createLocalCliProviderDefinition("antigravity-cli")!;
  const baseDeepSeek = BUILT_IN_FOUNDER_PROVIDERS.find(
    (entry) => entry.id === "deepseek",
  )!;
  const testDeepSeek: RuntimeProviderDefinition = {
    ...baseDeepSeek,
    requiresCredential: false,
    policy: {
      ...baseDeepSeek.policy,
      dataPolicy: {
        ...baseDeepSeek.policy.dataPolicy,
        allowedClassifications: ["internal", "confidential"],
      },
    },
  };
  const ollama = createOllamaProviderDefinition(["qwen2.5-coder:14b"]);

  const fakeCtx = {
    state: {
      now: () => Date.now(),
      routeCooldowns: new Map<string, number>(),
      localResources: {
        getSnapshot: () => ({ activeLocalModel: undefined }),
      },
      founderState: {
        loadRollingSpendCaps: () => ({
          dailyUsd: 5,
          monthlyUsd: 25,
          perTaskUsd: 1,
        }),
        loadRoutingPreset: () => "balanced" as const,
      },
      usageLog: {
        record: () => undefined,
        remainingRollingHeadroomUsd: () => 5,
        tryReserveRollingSpend: () => ({
          knownFree: false,
          maxCompletionTokens: 4096,
          ok: true,
          release: () => undefined,
        }),
      },
    },
  } as unknown as FounderRuntimeContext;

  const catalog: AvailableModelV1[] = [
    {
      providerId: "claude-cli",
      model: claudeCli.policy.endpointProfile.permittedModels[0]!,
      tier: "flagship",
      isSubscription: true,
    },
    {
      providerId: "codex-cli",
      model: codexCli.policy.endpointProfile.permittedModels[0]!,
      tier: "flagship",
      isSubscription: true,
    },
    {
      providerId: "antigravity-cli",
      model: "gemini-4-neon-high",
      tier: "flagship",
      isSubscription: true,
    },
    {
      providerId: "deepseek",
      model: "deepseek-v4-pro",
      tier: "flagship",
      promptPerMillionTokens: 0.55,
      completionPerMillionTokens: 2.19,
    },
    {
      providerId: "ollama",
      model: "qwen2.5-coder:14b",
      tier: "strong",
      isLocal: true,
    },
  ];

  const makeMockGuard = () => {
    let seq = 0;
    const events: {
      readonly op: "reserve" | "release" | "settle";
      readonly intentId: string;
      readonly providerId?: string;
      readonly actualSpendUsd?: number;
    }[] = [];
    const guard: ModelRequestSpendGuardV1 = {
      stageLimitUsd: 0.25,
      spentUsd: 0,
      reservedUsd: 0,
      remainingSpendUsd: 0.25,
      get requestCount() {
        return seq;
      },
      reserve(input) {
        seq += 1;
        const intentId = `intent-${seq}-${input.providerId ?? "unknown"}`;
        events.push({
          op: "reserve",
          intentId,
          ...(input.providerId ? { providerId: input.providerId } : {}),
        });
        return {
          intentId,
          reservedUsd: 0.02,
          knownFree: input.knownFree === true,
        };
      },
      settle(intentId, actualSpendUsd) {
        events.push({
          op: "settle",
          intentId,
          ...(actualSpendUsd !== undefined ? { actualSpendUsd } : {}),
        });
      },
      release(intentId) {
        events.push({ op: "release", intentId });
      },
    };
    return { guard, events };
  };

  // 1. Multi-hop cascade across quota + Provider model unsupported.
  const calls: string[] = [];
  const { guard, events } = makeMockGuard();
  const { completeRoute } = createOrchestratorModelExecutors(fakeCtx, {
    configured: [claudeCli, codexCli, agyCli, testDeepSeek, ollama],
    inputClassification: "internal",
    taskId: "task-preflight-cascade",
    routingOptions: {
      allowFallbackOnQuota: true,
      routingPreset: "subscription_first",
      availableModels: catalog,
      interactiveSession: true,
    },
    streamAdapterFor: (definition) => ({
      async *[Symbol.asyncIterator]() {
        calls.push(definition.id);
        if (definition.id === "claude-cli" || definition.id === "codex-cli") {
          yield {
            type: "response.failed",
            error: {
              code: "rate_limited",
              message: `${definition.id} usage limit reached`,
              retryable: false,
            },
          } as never;
          return;
        }
        if (definition.id === "antigravity-cli") {
          yield {
            type: "response.failed",
            error: {
              code: "unknown",
              message: "Provider model unsupported.",
              retryable: false,
            },
          } as never;
          return;
        }
        yield {
          type: "response.delta",
          delta: {
            text: '{"steps":[{"id":"s1","title":"Fix","description":"Fix"}]}',
          },
        } as never;
        yield {
          type: "response.completed",
          finishReason: "stop",
          usage: { promptTokens: 100, completionTokens: 40, totalTokens: 140 },
        } as never;
      },
    }),
  });

  const reply = await completeRoute(
    {
      providerId: claudeCli.id,
      modelId: claudeCli.policy.endpointProfile.permittedModels[0]!,
      routeId: claudeCli.id,
    },
    "Plan steps",
    "Implement helper",
    undefined,
    guard,
  );
  assert.equal(reply.providerId, "deepseek");
  assert.equal(calls.length, 4);
  assert.equal(calls[0], "claude-cli");
  assert.equal(calls[3], "deepseek");
  assert.deepEqual(
    new Set(calls),
    new Set(["claude-cli", "codex-cli", "antigravity-cli", "deepseek"]),
  );
  const agyReserve = events.find(
    (e) => e.op === "reserve" && e.providerId === "antigravity-cli",
  );
  assert.ok(agyReserve);
  assert.ok(
    events.some(
      (e) => e.op === "release" && e.intentId === agyReserve.intentId,
    ),
    "Zero-output Provider model unsupported. must release reservation rather than settling unknown spend",
  );
  assert.ok(
    !events.some(
      (e) => e.op === "settle" && e.intentId === agyReserve.intentId,
    ),
  );

  // 2. Post-output failure MUST still settle conservatively (never release).
  const partialGuard = makeMockGuard();
  const partialExecutors = createOrchestratorModelExecutors(
    {
      state: {
        ...fakeCtx.state,
        routeCooldowns: new Map<string, number>(),
      },
    } as unknown as FounderRuntimeContext,
    {
      configured: [testDeepSeek],
      inputClassification: "internal",
      taskId: "task-partial-output-no-release",
      routingOptions: {
        allowFallbackOnQuota: true,
        routingPreset: "balanced",
        availableModels: catalog,
      },
      streamAdapterFor: () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: "response.delta",
            delta: { text: '{"steps":' },
          } as never;
          yield {
            type: "response.failed",
            error: {
              code: "unknown",
              message: "Provider is temporarily overloaded.",
              retryable: false,
            },
          } as never;
        },
      }),
    },
  );
  await assert.rejects(
    () =>
      partialExecutors.completeRoute(
        {
          providerId: "deepseek",
          modelId: "deepseek-v4-pro",
          routeId: "deepseek",
        },
        "Plan steps",
        "Partial output failure",
        undefined,
        partialGuard.guard,
      ),
    /temporarily overloaded/iu,
  );
  assert.ok(
    partialGuard.events.some(
      (e) => e.op === "settle" && e.actualSpendUsd === undefined,
    ),
    "Post-output failure must settle reservation conservatively with undefined actual spend",
  );
  assert.ok(!partialGuard.events.some((e) => e.op === "release"));

  // 3. Restricted classification MUST NOT cascade to cloud when local ollama hits Provider model unsupported.
  const restrictedCalls: string[] = [];
  const restrictedExecutors = createOrchestratorModelExecutors(
    {
      state: {
        ...fakeCtx.state,
        routeCooldowns: new Map<string, number>(),
      },
    } as unknown as FounderRuntimeContext,
    {
      configured: [testDeepSeek, ollama],
      inputClassification: "restricted",
      taskId: "task-restricted-unsupported",
      routingOptions: {
        allowFallbackOnQuota: true,
        routingPreset: "balanced",
        availableModels: catalog,
      },
      streamAdapterFor: (definition) => ({
        async *[Symbol.asyncIterator]() {
          restrictedCalls.push(definition.id);
          yield {
            type: "response.failed",
            error: {
              code: "unknown",
              message: "Provider model unsupported.",
              retryable: false,
            },
          } as never;
        },
      }),
    },
  );
  await assert.rejects(
    () =>
      restrictedExecutors.completeRoute(
        {
          providerId: "ollama",
          modelId: "qwen2.5-coder:14b",
          routeId: "ollama",
        },
        "Plan steps",
        "Private repo task",
      ),
    /supported by your current subscription|not supported|unsupported/iu,
  );
  assert.deepEqual(restrictedCalls, ["ollama"]);
});

test("runParallelCampaign scopes step verification baselines to targetFiles packages and caches baseline across steps on the same dependencyHead", async () => {
  const { repoPath, hostGit } = createFixtureRepo();
  const stateDir = mkdtempSync(join(tmpdir(), "teyrin-rel-cache-state-"));
  const persistenceFile = join(stateDir, "parallel.json");
  try {
    mkdirSync(join(repoPath, "packages/alpha/src"), { recursive: true });
    writeFileSync(
      join(repoPath, "pnpm-workspace.yaml"),
      'packages:\n  - "packages/*"\n',
      "utf8",
    );
    writeFileSync(
      join(repoPath, "package.json"),
      JSON.stringify({
        name: "fixture-root",
        private: true,
        packageManager: "pnpm@11.16.0",
        scripts: {
          lint: "echo root-lint",
          typecheck: "echo root-typecheck",
          test: "echo root-test",
          build: "echo root-build",
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(repoPath, "packages/alpha/package.json"),
      JSON.stringify({
        name: "@fixture/alpha",
        private: true,
        scripts: {
          test: "echo alpha-test",
          build: "echo alpha-build",
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(repoPath, "packages/alpha/src/a.ts"),
      "export const a = 1;\n",
      "utf8",
    );
    writeFileSync(
      join(repoPath, "packages/alpha/src/b.ts"),
      "export const b = 2;\n",
      "utf8",
    );
    runGit(repoPath, ["add", "."]);
    runGit(repoPath, ["commit", "-q", "-m", "add alpha workspace package"]);

    const runtime = new DesktopOrchestratorRuntimeV1({
      hostGit,
      parallelRunAdapter: createInMemoryParallelAdapter(),
      goalRunAdapter: new JsonFileParallelRunPersistenceV1(
        persistenceFile,
      ) as never,
    });

    const baselineCommandsObserved: string[] = [];
    let workerInvocations = 0;
    const stepWorkerStarts: number[] = [];

    const run = await runtime.runParallelCampaign({
      goalRunId: "goal-baseline-cache",
      repoPath,
      goal: "Update alpha exports cleanly",
      workspaceId: "ws-cache",
      baseBranch: "main",
      maxConcurrency: 1,
      classification: "internal",
      owner: {
        conversationId: "conv-cache",
        taskId: "task-cache",
      },
      maxSpendUsd: 1,
      maxLocalRepairAttempts: 0,
      maxCloudEscalations: 0,
      verificationCommands: [
        "corepack pnpm run lint",
        "corepack pnpm run typecheck",
        "corepack pnpm test",
        "corepack pnpm run build",
      ],
      estimatePlanSpendUsd: null,
      estimateStepSpendUsd: null,
      estimateIntegrationSpendUsd: null,
      planSteps: async () => ({
        steps: [
          {
            id: "step-a",
            title: "Update a.ts",
            description: "Export a2",
            targetFiles: ["packages/alpha/src/a.ts"],
          },
          {
            id: "step-b",
            title: "Update b.ts",
            description: "Export b2",
            targetFiles: ["packages/alpha/src/b.ts"],
          },
        ],
      }),
      runLocalWorker: async (pkg) => {
        workerInvocations += 1;
        stepWorkerStarts.push(baselineCommandsObserved.length);
        const rel = (pkg.intent.targetFiles ?? [])[0]!;
        writeFileSync(
          join(pkg.context.worktreePath, rel),
          `export const updated = "${pkg.identity.workPackageId}";\n`,
          "utf8",
        );
        return {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          changedFiles: [rel],
          summary: `updated ${rel}`,
          actualSpendUsd: 0.001,
        };
      },
      verifierCommandRunner: async (command, opts) => {
        const baseSha = runGit(repoPath, ["rev-parse", "HEAD"]);
        const wtSha = runGit(opts.cwd, ["rev-parse", "HEAD"]);
        if (wtSha === baseSha) {
          // Baseline runs strictly before the step commits worker changes.
          baselineCommandsObserved.push(command);
        }
        return { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 2 };
      },
      runArchitectReview: async () => ({
        approved: true,
        feedback: "Clean.",
        actualSpendUsd: 0.001,
      }),
      requestMergeApproval: async () => ({ approved: false }),
      executeMerge: async () => {
        throw new Error("Should stop at awaiting_merge_approval");
      },
    });

    assert.equal(run.status, "awaiting_merge_approval");
    assert.equal(workerInvocations, 2);
    // Scoped baseline must target @fixture/alpha, never unscoped root lint.
    assert.ok(baselineCommandsObserved.length > 0);
    assert.ok(
      baselineCommandsObserved.every((cmd) => cmd.includes("@fixture/alpha")),
      `Expected scoped @fixture/alpha baseline commands, got: ${JSON.stringify(baselineCommandsObserved)}`,
    );
    // Second step starting from the same dependencyHead must reuse cached baseline (0 extra baseline runs).
    assert.equal(
      stepWorkerStarts[1],
      stepWorkerStarts[0],
      `Expected step 2 to reuse step 1 baseline cache, observed counts: ${JSON.stringify(stepWorkerStarts)}`,
    );
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("resolveParallelCodingWorkerPool distributes coding steps across distinct providers and honours locked choices", () => {
  const deepseek = {
    ...BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "deepseek")!,
    configured: true,
    configurationDigest: "cfg-ds",
  } as unknown as RuntimeProviderDefinition;
  const openrouter = {
    ...BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "openrouter")!,
    configured: true,
    configurationDigest: "cfg-or",
    policy: {
      ...BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "openrouter")!.policy,
      endpointProfile: {
        ...BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "openrouter")!.policy
          .endpointProfile,
        permittedModels: ["anthropic/claude-sonnet-4"],
      },
    },
  } as unknown as RuntimeProviderDefinition;
  const catalog: AvailableModelV1[] = [
    {
      providerId: "deepseek",
      model: "deepseek-flash",
      tier: "strong",
      promptPerMillionTokens: 0.27,
      completionPerMillionTokens: 1.1,
    },
    {
      providerId: "openrouter",
      model: "anthropic/claude-sonnet-4",
      tier: "strong",
      promptPerMillionTokens: 3,
      completionPerMillionTokens: 15,
    },
  ];
  const primary = {
    providerId: "deepseek",
    modelId: "deepseek-flash",
    routeId: "deepseek",
    label: "DeepSeek (deepseek-flash)",
  };
  const pool = resolveParallelCodingWorkerPool({
    configured: [deepseek, openrouter],
    classification: "internal",
    goal: "Implement two modules in parallel",
    routingPreset: "balanced",
    savedRoutes: {},
    primaryWorkerRoute: primary,
    availableModels: catalog,
  });
  assert.equal(pool.length, 2);
  assert.deepEqual(
    pool.map((r) => r.providerId),
    ["deepseek", "openrouter"],
  );

  const lockedPool = resolveParallelCodingWorkerPool({
    configured: [deepseek, openrouter],
    classification: "internal",
    goal: "Implement two modules in parallel",
    routingPreset: "balanced",
    savedRoutes: {
      localWorker: {
        providerId: "deepseek",
        model: "deepseek-flash",
        locked: true,
      },
    },
    primaryWorkerRoute: primary,
    availableModels: catalog,
  });
  assert.equal(lockedPool.length, 1);
  assert.equal(lockedPool[0]?.providerId, "deepseek");

  // Ranked selection skips an -abliterated provider listed first in config order when stronger providers exist.
  const allmodelsAbliterated = {
    ...BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "allmodels")!,
    configured: true,
    configurationDigest: "cfg-allmodels",
    policy: {
      ...BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "allmodels")!.policy,
      dataPolicy: {
        ...BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "allmodels")!.policy
          .dataPolicy,
        allowedClassifications: ["internal", "confidential"],
      },
      endpointProfile: {
        ...BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "allmodels")!.policy
          .endpointProfile,
        permittedModels: ["moonshotai/kimi-k3.1-pro-abliterated"],
      },
    },
  } as unknown as RuntimeProviderDefinition;
  const anthropic = {
    ...BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "anthropic")!,
    configured: true,
    configurationDigest: "cfg-ant",
    policy: {
      ...BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "anthropic")!.policy,
      endpointProfile: {
        ...BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "anthropic")!.policy
          .endpointProfile,
        permittedModels: ["claude-sonnet-5-6"],
      },
    },
  } as unknown as RuntimeProviderDefinition;
  const rankedCatalog: AvailableModelV1[] = [
    ...catalog,
    {
      providerId: "allmodels",
      model: "moonshotai/kimi-k3.1-pro-abliterated",
      promptPerMillionTokens: 0.5,
      completionPerMillionTokens: 2.0,
    },
    {
      providerId: "anthropic",
      model: "claude-sonnet-5-6",
      tier: "strong",
      promptPerMillionTokens: 3,
      completionPerMillionTokens: 15,
    },
  ];
  const rankedPool = resolveParallelCodingWorkerPool({
    configured: [deepseek, allmodelsAbliterated, openrouter, anthropic],
    classification: "internal",
    goal: "Implement three modules in parallel",
    routingPreset: "balanced",
    savedRoutes: {},
    primaryWorkerRoute: primary,
    availableModels: rankedCatalog,
    maxPoolSize: 3,
  });
  assert.equal(rankedPool.length, 3);
  assert.ok(
    !rankedPool.some((r) => r.providerId === "allmodels"),
    `Expected allmodels abliterated provider to be skipped in favor of ranked providers, got ${JSON.stringify(rankedPool.map((r) => r.providerId))}`,
  );
  assert.deepEqual(
    rankedPool.map((r) => r.providerId),
    ["deepseek", "anthropic", "openrouter"],
  );

  // Even when only an -abliterated provider remains for slot 2, resolveParallelCodingWorkerPool skips it once a non-abliterated worker exists.
  const onlyAbliteratedLeft = resolveParallelCodingWorkerPool({
    configured: [deepseek, allmodelsAbliterated],
    classification: "internal",
    goal: "Implement two modules",
    routingPreset: "balanced",
    savedRoutes: {},
    primaryWorkerRoute: primary,
    availableModels: rankedCatalog,
    maxPoolSize: 3,
  });
  assert.equal(onlyAbliteratedLeft.length, 1);
  assert.equal(onlyAbliteratedLeft[0]?.providerId, "deepseek");

  // opencode-cli is always excluded from pool expansion, and local ollama is skipped once a cloud worker exists (!localOnly).
  const opencodeCli = {
    ...createLocalCliProviderDefinition("opencode-cli")!,
    configured: true,
    configurationDigest: "cfg-oc",
  } as unknown as RuntimeProviderDefinition;
  const ollama = {
    ...createOllamaProviderDefinition(["qwen3:8b"]),
    configured: true,
    configurationDigest: "cfg-ol",
  } as unknown as RuntimeProviderDefinition;
  const poolExcludingExternalAndExtraLocal = resolveParallelCodingWorkerPool({
    configured: [deepseek, opencodeCli, ollama, openrouter],
    classification: "internal",
    goal: "Implement parallel modules",
    routingPreset: "balanced",
    savedRoutes: {},
    primaryWorkerRoute: primary,
    availableModels: [
      ...rankedCatalog,
      {
        providerId: "opencode-cli",
        model: opencodeCli.policy.endpointProfile.permittedModels[0]!,
        tier: "strong",
        isSubscription: true,
      },
      {
        providerId: "ollama",
        model: "qwen3:8b",
        tier: "fast",
        isLocal: true,
      },
    ],
    localOnly: false,
    maxPoolSize: 3,
  });
  assert.deepEqual(
    poolExcludingExternalAndExtraLocal.map((r) => r.providerId),
    ["deepseek", "openrouter"],
  );

  // When localOnly is true, local ollama remains eligible.
  const localOnlyPool = resolveParallelCodingWorkerPool({
    configured: [deepseek, opencodeCli, ollama, openrouter],
    classification: "internal",
    goal: "Implement locally",
    routingPreset: "local_only",
    savedRoutes: {},
    availableModels: [
      {
        providerId: "ollama",
        model: "qwen3:8b",
        tier: "fast",
        isLocal: true,
      },
    ],
    localOnly: true,
    maxPoolSize: 3,
  });
  assert.deepEqual(
    localOnlyPool.map((r) => r.providerId),
    ["ollama"],
  );
});

test("rtRecordRouteFailure persists CLI quota cooldowns via founderState and prunes expired entries", () => {
  let now = 1_000_000;
  let savedCooldowns: Record<string, number> = {};
  const ctx = {
    state: {
      now: () => now,
      routeCooldowns: new Map<string, number>(),
      founderState: {
        saveProviderCooldowns: (entries: Record<string, number>) => {
          savedCooldowns = { ...entries };
        },
      },
    },
  } as unknown as FounderRuntimeContext;

  const outcome = rtRecordRouteFailure(
    ctx,
    "claude-cli",
    "sonnet",
    new Error("429 quota exceeded for subscription plan"),
  );
  assert.equal(outcome.isProviderWide, true);
  assert.equal(outcome.isRateLimited, true);
  assert.ok(savedCooldowns["claude-cli"]! >= now + 30 * 60_000);
  assert.ok(rtActiveCooldownKeys(ctx).has("claude-cli"));

  now += 31 * 60_000;
  assert.equal(rtActiveCooldownKeys(ctx).has("claude-cli"), false);
  assert.deepEqual(savedCooldowns, {});

  // Weekly limit errors record a 6-hour provider-wide cooldown.
  const weeklyOutcome = rtRecordRouteFailure(
    ctx,
    "claude-cli",
    "opus",
    new Error("You've hit your weekly limit · resets Dec 14"),
  );
  assert.equal(weeklyOutcome.isProviderWide, true);
  assert.equal(weeklyOutcome.isRateLimited, true);
  assert.ok(savedCooldowns["claude-cli"]! >= now + 6 * 60 * 60_000 - 1);
  now += 5 * 60 * 60_000;
  assert.equal(rtActiveCooldownKeys(ctx).has("claude-cli"), true);
  now += 2 * 60 * 60_000;
  assert.equal(rtActiveCooldownKeys(ctx).has("claude-cli"), false);
});

test("selectOrchestrationRoutes keeps demanding coding goals on fast coding workers ahead of thinking models under balanced", () => {
  const openrouter = openRouterWithModels([
    "deepseek/deepseek-r1-0528",
    "deepseek/deepseek-v4.1-flash-1214",
    "anthropic/claude-sonnet-4.6",
  ]);
  const catalog: AvailableModelV1[] = [
    {
      providerId: "openrouter",
      model: "deepseek/deepseek-r1-0528",
      label: "DeepSeek R1 0528 (OpenRouter)",
      tier: "flagship",
      contextTokens: 128_000,
      promptPerMillionTokens: 0.45,
      completionPerMillionTokens: 2.15,
    },
    {
      providerId: "openrouter",
      model: "deepseek/deepseek-v4.1-flash-1214",
      label: "DeepSeek Chat (OpenRouter)",
      tier: "strong",
      contextTokens: 128_000,
      promptPerMillionTokens: 0.27,
      completionPerMillionTokens: 1.1,
    },
    {
      providerId: "openrouter",
      model: "anthropic/claude-sonnet-4.6",
      label: "Claude Sonnet 4.6",
      tier: "strong",
      contextTokens: 200_000,
      promptPerMillionTokens: 3,
      completionPerMillionTokens: 15,
    },
  ];
  const demandingGoal =
    "Implement an RFC-4180 CSV parser module with quoted field handling, escaped double quotes, preserved inner whitespace, multiline records, trailing delimiter handling, header object mapping, and comprehensive edge-case unit tests. " +
    "Ensure strict error reporting on malformed unclosed quotes, preserve CRLF and LF line endings cleanly, support streaming chunk boundaries without dropping partial lines, and verify everything passes typecheck and tests.";
  assert.ok(demandingGoal.length > 400);

  const routes = selectOrchestrationRoutes({
    providers: [openrouter],
    classification: "internal",
    goal: demandingGoal,
    routingPreset: "balanced",
    availableModels: catalog,
    allowUnknownPricedModels: false,
  });

  assert.ok(routes.localWorkerRoute);
  assert.equal(
    routes.localWorkerRoute.modelId,
    "deepseek/deepseek-v4.1-flash-1214",
  );
  assert.equal(routes.architectRoute?.modelId, "deepseek/deepseek-r1-0528");
});

test("selectOrchestrationRoutes selects coding-strong models ahead of non-coding thinking models for cloudEscalationRoute", () => {
  const openrouter = openRouterWithModels([
    "qwen/qwen3-coder-30b-a3b-instruct",
    "deepseek/deepseek-r1-0528",
    "anthropic/claude-opus-4.6",
  ]);
  const deepseekBase = BUILT_IN_FOUNDER_PROVIDERS.find(
    (entry) => entry.id === "deepseek",
  )!;
  const catalog: AvailableModelV1[] = [
    {
      providerId: "openrouter",
      model: "qwen/qwen3-coder-30b-a3b-instruct",
      label: "Qwen3 Coder 30B",
      tier: "strong",
      contextTokens: 256_000,
      promptPerMillionTokens: 0.1,
      completionPerMillionTokens: 0.3,
    },
    {
      providerId: "openrouter",
      model: "deepseek/deepseek-r1-0528",
      label: "DeepSeek R1 0528",
      tier: "flagship",
      contextTokens: 128_000,
      promptPerMillionTokens: 0.45,
      completionPerMillionTokens: 2.15,
    },
    {
      providerId: "openrouter",
      model: "anthropic/claude-opus-4.6",
      label: "Claude Opus 4.6",
      tier: "flagship",
      contextTokens: 200_000,
      promptPerMillionTokens: 15,
      completionPerMillionTokens: 75,
    },
    {
      providerId: "deepseek",
      model: "deepseek-flash",
      label: "DeepSeek Chat",
      tier: "strong",
      contextTokens: 128_000,
      promptPerMillionTokens: 0.27,
      completionPerMillionTokens: 1.1,
    },
  ];

  // Single-provider OpenRouter gateway: picks flagship coding model over deepseek-r1-0528.
  const openRouterRoutes = selectOrchestrationRoutes({
    providers: [openrouter],
    classification: "internal",
    goal: "Implement parser escalation test",
    routingPreset: "balanced",
    preferredLocalWorkerRoute: {
      providerId: "openrouter",
      modelId: "qwen/qwen3-coder-30b-a3b-instruct",
      routeId: "openrouter",
    },
    availableModels: catalog.filter(
      (entry) => entry.providerId === "openrouter",
    ),
    allowUnknownPricedModels: false,
  });
  assert.equal(openRouterRoutes.cloudEscalationRoute?.providerId, "openrouter");
  assert.ok(openRouterRoutes.cloudEscalationRoute?.modelId);

  // Multi-provider: DeepSeek coding worker escalates to OpenRouter flagship coding model over R1.
  const multiRoutes = selectOrchestrationRoutes({
    providers: [openrouter, deepseekBase],
    classification: "internal",
    goal: "Implement parser escalation test",
    routingPreset: "balanced",
    preferredLocalWorkerRoute: {
      providerId: "deepseek",
      modelId: "deepseek-flash",
      routeId: "deepseek",
    },
    availableModels: catalog,
    allowUnknownPricedModels: false,
  });
  assert.equal(multiRoutes.cloudEscalationRoute?.providerId, "openrouter");
  assert.ok(multiRoutes.cloudEscalationRoute?.modelId);
});

test("reviewWithArchitect recovers from non-JSON or empty replies via bounded repair/fallback with conservative spend and fails closed on repeated non-JSON", async () => {
  const baseOpenRouter = openRouterWithModels([
    "deepseek/deepseek-r1-0528",
    "anthropic/claude-sonnet-4.6",
    "mystery/unpriced-reviewer",
  ]);
  const testOpenRouter: RuntimeProviderDefinition = {
    ...baseOpenRouter,
    requiresCredential: false,
    policy: {
      ...baseOpenRouter.policy,
      dataPolicy: {
        ...baseOpenRouter.policy.dataPolicy,
        allowedClassifications: ["internal", "confidential"],
      },
    },
  };
  const baseDeepSeek = BUILT_IN_FOUNDER_PROVIDERS.find(
    (entry) => entry.id === "deepseek",
  )!;
  const testDeepSeek: RuntimeProviderDefinition = {
    ...baseDeepSeek,
    requiresCredential: false,
    policy: {
      ...baseDeepSeek.policy,
      dataPolicy: {
        ...baseDeepSeek.policy.dataPolicy,
        allowedClassifications: ["internal", "confidential"],
      },
    },
  };
  const catalog: AvailableModelV1[] = [
    {
      providerId: "openrouter",
      model: "deepseek/deepseek-r1-0528",
      tier: "flagship",
      promptPerMillionTokens: 1,
      completionPerMillionTokens: 2,
    },
    {
      providerId: "openrouter",
      model: "anthropic/claude-sonnet-4.6",
      tier: "strong",
      promptPerMillionTokens: 3,
      completionPerMillionTokens: 15,
    },
    {
      providerId: "openrouter",
      model: "mystery/unpriced-reviewer",
      tier: "strong",
    },
    {
      providerId: "deepseek",
      model: "deepseek-flash",
      tier: "strong",
      promptPerMillionTokens: 0.27,
      completionPerMillionTokens: 1.1,
    },
  ];
  const makeCtx = () =>
    ({
      state: {
        now: () => Date.now(),
        routeCooldowns: new Map<string, number>(),
        localResources: {
          getSnapshot: () => ({ activeLocalModel: undefined }),
        },
        modelCatalogue: {
          view: async () => ({
            fresh: true,
            models: [
              {
                modelId: "deepseek/deepseek-r1-0528",
                promptPerMillionTokens: 1,
                completionPerMillionTokens: 2,
              },
              {
                modelId: "anthropic/claude-sonnet-4.6",
                promptPerMillionTokens: 3,
                completionPerMillionTokens: 15,
              },
            ],
          }),
        },
        founderState: {
          loadRollingSpendCaps: () => ({
            dailyUsd: 5,
            monthlyUsd: 25,
            perTaskUsd: 1,
          }),
          loadRoutingPreset: () => "balanced" as const,
        },
        usageLog: {
          record: () => undefined,
          remainingRollingHeadroomUsd: () => 5,
          tryReserveRollingSpend: () => ({
            knownFree: false,
            maxCompletionTokens: 4096,
            ok: true,
            release: () => undefined,
          }),
        },
      },
    }) as unknown as FounderRuntimeContext;

  const pkg = createWorkPackageV1({
    identity: {
      workPackageId: "wp-review-repair",
      taskId: "task-review-repair",
      runId: "run-review-repair",
    },
    intent: {
      goal: "Verify JSON verdict repair",
      acceptanceCriteria: ["Passes unit test"],
    },
    context: {
      workspaceId: "ws-review",
      worktreePath: tmpdir(),
      worktreeBranch: "main",
      baseBranch: "main",
      baseHeadSha: "0".repeat(40),
    },
    verification: {
      commands: ["npm test"],
      requireDiff: false,
    },
  });
  const reviewInput = {
    workPackage: pkg,
    attempt: {
      attemptNumber: 1,
      stage: "local_worker" as const,
      changedFiles: ["src/index.ts"],
      providerId: "openrouter",
      modelId: "anthropic/claude-sonnet-4.6",
    },
    verification: {
      passed: true,
      checks: [
        { command: "npm test", passed: true, exitCode: 0, durationMs: 12 },
      ],
      diffPresent: true,
      summary: "1/1 check passed",
    },
    diff: "+export const ok = true;\n",
    diffTruncated: false,
  };

  // (a) Non-JSON initial reply repairs via distinct fallback route and sums known spend.
  const repairCalls: string[] = [];
  const { reviewWithArchitect } = createOrchestratorModelExecutors(makeCtx(), {
    configured: [testOpenRouter, testDeepSeek],
    inputClassification: "internal",
    taskId: "task-review-repair-ok",
    routingOptions: {
      allowFallbackOnQuota: false,
      routingPreset: "balanced",
      availableModels: catalog,
      allowUnknownPricedModels: true,
    },
    streamAdapterFor: (_def, _policy, request) => ({
      async *[Symbol.asyncIterator]() {
        repairCalls.push(request.model);
        if (request.model === "deepseek/deepseek-r1-0528") {
          yield {
            type: "response.delta",
            delta: { text: "<think>considering the diff without json" },
          } as never;
          yield {
            type: "response.completed",
            content: [],
            finishReason: "length",
            usage: {
              promptTokens: 1_000_000,
              completionTokens: 500_000,
              totalTokens: 1_500_000,
            },
          } as never;
          return;
        }
        yield {
          type: "response.delta",
          delta: {
            text: '{"approved": true, "feedback": "Verified clean change."}',
          },
        } as never;
        yield {
          type: "response.completed",
          content: [],
          finishReason: "stop",
          usage: {
            promptTokens: 1_000_000,
            completionTokens: 1_000_000,
            totalTokens: 2_000_000,
          },
        } as never;
      },
    }),
  });
  const recovered = await reviewWithArchitect(
    {
      providerId: "openrouter",
      modelId: "deepseek/deepseek-r1-0528",
      routeId: "openrouter",
    },
    reviewInput,
    undefined,
    [
      {
        providerId: "deepseek",
        modelId: "deepseek-flash",
        routeId: "deepseek",
      },
    ],
  );
  assert.deepEqual(repairCalls, [
    "deepseek/deepseek-r1-0528",
    "deepseek-flash",
  ]);
  assert.equal(recovered.approved, true);
  assert.equal(recovered.feedback, "Verified clean change.");
  assert.equal(recovered.providerId, "deepseek");
  assert.equal(recovered.modelId, "deepseek-flash");
  // Primary: 1*(1) + 0.5*(2) = $2.00; fallback: deepseek-flash (50% off during DeepSeek off-peak UTC).
  const { isDeepSeekOffPeakUtc } = await import("@teyrin/model-fabric");
  const expectedFallbackSpend = isDeepSeekOffPeakUtc() ? 0.75 : 1.5;
  const expectedConservativeTotal = 2.0 + expectedFallbackSpend;
  assert.ok(
    recovered.actualSpendUsd !== undefined &&
      Math.abs(recovered.actualSpendUsd - expectedConservativeTotal) < 1e-6,
    `Expected conservative summed spend ~${expectedConservativeTotal.toFixed(2)}, got ${recovered.actualSpendUsd}`,
  );

  // (b) Conservative spend becomes undefined if either call had unknown pricing.
  const unknownSpendCalls: string[] = [];
  const unknownSpendExec = createOrchestratorModelExecutors(makeCtx(), {
    configured: [testOpenRouter, testDeepSeek],
    inputClassification: "internal",
    taskId: "task-review-unknown-spend",
    routingOptions: {
      allowFallbackOnQuota: false,
      routingPreset: "balanced",
      availableModels: catalog,
      allowUnknownPricedModels: true,
    },
    streamAdapterFor: (_def, _policy, request) => ({
      async *[Symbol.asyncIterator]() {
        unknownSpendCalls.push(request.model);
        if (unknownSpendCalls.length === 1) {
          yield {
            type: "response.completed",
            content: [],
            finishReason: "stop",
            usage: { promptTokens: 500, completionTokens: 0, totalTokens: 500 },
          } as never;
          return;
        }
        yield {
          type: "response.delta",
          delta: { text: '{"approved": false, "feedback": "Missing check."}' },
        } as never;
        yield {
          type: "response.completed",
          content: [],
          finishReason: "stop",
          usage: {
            promptTokens: 1_000,
            completionTokens: 200,
            totalTokens: 1_200,
          },
        } as never;
      },
    }),
  });
  const unknownSpendGuard: ModelRequestSpendGuardV1 = {
    stageLimitUsd: 1,
    spentUsd: 0,
    reservedUsd: 0,
    remainingSpendUsd: 1,
    requestCount: 0,
    reserve: () => ({
      intentId: "intent-unknown",
      reservedUsd: 0.01,
    }),
    settle: () => undefined,
    release: () => undefined,
  };
  const unknownSpendResult = await unknownSpendExec.reviewWithArchitect(
    {
      providerId: "openrouter",
      modelId: "mystery/unpriced-reviewer",
      routeId: "openrouter",
    },
    {
      ...reviewInput,
      attempt: {
        ...reviewInput.attempt,
        spendGuard: unknownSpendGuard,
      },
    },
    undefined,
    [
      {
        providerId: "deepseek",
        modelId: "deepseek-flash",
        routeId: "deepseek",
      },
    ],
  );
  assert.equal(unknownSpendResult.approved, false);
  assert.equal(unknownSpendResult.providerId, "deepseek");
  assert.equal(unknownSpendResult.modelId, "deepseek-flash");
  assert.equal(unknownSpendResult.actualSpendUsd, undefined);

  // (c) Fails closed when both initial and repair replies are non-JSON.
  const failClosedExec = createOrchestratorModelExecutors(makeCtx(), {
    configured: [testOpenRouter],
    inputClassification: "internal",
    taskId: "task-review-fail-closed",
    routingOptions: {
      allowFallbackOnQuota: false,
      routingPreset: "balanced",
      availableModels: catalog,
      allowUnknownPricedModels: true,
    },
    streamAdapterFor: () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: "response.delta",
          delta: { text: "Still not JSON at all" },
        } as never;
        yield {
          type: "response.completed",
          content: [],
          finishReason: "stop",
          usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
        } as never;
      },
    }),
  });
  await assert.rejects(
    () =>
      failClosedExec.reviewWithArchitect(
        {
          providerId: "openrouter",
          modelId: "deepseek/deepseek-r1-0528",
          routeId: "openrouter",
        },
        reviewInput,
      ),
    /the architect's reply was not a JSON verdict/u,
  );
});

test("reviewWithArchitect prioritizes non-thinking fallback routes ahead of thinking routes and cascades past ModelRequestBudgetExceededError during repair", async () => {
  const baseOpenRouter = openRouterWithModels([
    "deepseek/deepseek-r1-0528",
    "anthropic/claude-sonnet-4.6",
  ]);
  const testOpenRouter: RuntimeProviderDefinition = {
    ...baseOpenRouter,
    requiresCredential: false,
    policy: {
      ...baseOpenRouter.policy,
      dataPolicy: {
        ...baseOpenRouter.policy.dataPolicy,
        allowedClassifications: ["internal", "confidential"],
      },
    },
  };
  const baseDeepSeek = BUILT_IN_FOUNDER_PROVIDERS.find(
    (entry) => entry.id === "deepseek",
  )!;
  const testDeepSeek: RuntimeProviderDefinition = {
    ...baseDeepSeek,
    requiresCredential: false,
    policy: {
      ...baseDeepSeek.policy,
      dataPolicy: {
        ...baseDeepSeek.policy.dataPolicy,
        allowedClassifications: ["internal", "confidential"],
      },
    },
  };
  const catalog: AvailableModelV1[] = [
    {
      providerId: "openrouter",
      model: "deepseek/deepseek-r1-0528",
      tier: "flagship",
      promptPerMillionTokens: 1,
      completionPerMillionTokens: 2,
    },
    {
      providerId: "openrouter",
      model: "anthropic/claude-sonnet-4.6",
      tier: "strong",
      promptPerMillionTokens: 3,
      completionPerMillionTokens: 15,
    },
    {
      providerId: "deepseek",
      model: "deepseek-flash",
      tier: "strong",
      promptPerMillionTokens: 0.27,
      completionPerMillionTokens: 1.1,
    },
    {
      providerId: "deepseek",
      model: "deepseek-v4-pro",
      tier: "flagship",
      promptPerMillionTokens: 0.55,
      completionPerMillionTokens: 2.19,
    },
  ];
  const makeCtx = () =>
    ({
      state: {
        now: () => Date.now(),
        routeCooldowns: new Map<string, number>(),
        localResources: {
          getSnapshot: () => ({ activeLocalModel: undefined }),
        },
        modelCatalogue: {
          view: async () => ({
            fresh: true,
            models: [
              {
                modelId: "deepseek/deepseek-r1-0528",
                promptPerMillionTokens: 1,
                completionPerMillionTokens: 2,
              },
              {
                modelId: "anthropic/claude-sonnet-4.6",
                promptPerMillionTokens: 3,
                completionPerMillionTokens: 15,
              },
            ],
          }),
        },
        founderState: {
          loadRollingSpendCaps: () => ({
            dailyUsd: 5,
            monthlyUsd: 25,
            perTaskUsd: 1,
          }),
          loadRoutingPreset: () => "balanced" as const,
        },
        usageLog: {
          record: () => undefined,
          remainingRollingHeadroomUsd: () => 5,
          tryReserveRollingSpend: () => ({
            knownFree: false,
            maxCompletionTokens: 4096,
            ok: true,
            release: () => undefined,
          }),
        },
      },
    }) as unknown as FounderRuntimeContext;

  const pkg = createWorkPackageV1({
    identity: {
      workPackageId: "wp-repair-order",
      taskId: "task-repair-order",
      runId: "run-repair-order",
    },
    intent: {
      goal: "Check repair route sorting and budget cascade",
      acceptanceCriteria: ["Passes"],
    },
    context: {
      workspaceId: "ws-repair-order",
      worktreePath: tmpdir(),
      worktreeBranch: "main",
      baseBranch: "main",
      baseHeadSha: "0".repeat(40),
    },
    verification: {
      commands: ["npm test"],
      requireDiff: false,
    },
  });
  const baseReview = {
    workPackage: pkg,
    attempt: {
      attemptNumber: 1,
      stage: "local_worker" as const,
      changedFiles: ["src/index.ts"],
      providerId: "deepseek",
      modelId: "deepseek-flash",
    },
    verification: {
      passed: true,
      checks: [
        { command: "npm test", passed: true, exitCode: 0, durationMs: 10 },
      ],
      diffPresent: true,
      summary: "1/1 check passed",
    },
    diff: "+export const ok = true;\n",
    diffTruncated: false,
  };

  // (a) Thinking fallback listed BEFORE non-thinking fallback still runs non-thinking first,
  // and cascades past a budget-exceeded first repair candidate to the second candidate.
  const callOrder: string[] = [];
  const exec = createOrchestratorModelExecutors(makeCtx(), {
    configured: [testOpenRouter, testDeepSeek],
    inputClassification: "internal",
    taskId: "task-repair-order-cascade",
    routingOptions: {
      allowFallbackOnQuota: false,
      routingPreset: "balanced",
      availableModels: catalog,
      allowUnknownPricedModels: true,
    },
    streamAdapterFor: (_def, _policy, request) => ({
      async *[Symbol.asyncIterator]() {
        callOrder.push(request.model);
        if (request.model === "deepseek/deepseek-r1-0528") {
          yield {
            type: "response.delta",
            delta: { text: "<think>unclosed thinking output" },
          } as never;
          yield {
            type: "response.completed",
            content: [],
            finishReason: "length",
            usage: {
              promptTokens: 1_000_000,
              completionTokens: 0,
              totalTokens: 1_000_000,
            },
          } as never;
          return;
        }
        yield {
          type: "response.delta",
          delta: { text: '{"approved": true, "feedback": "Clean repair."}' },
        } as never;
        yield {
          type: "response.completed",
          content: [],
          finishReason: "stop",
          usage: {
            promptTokens: 1_000_000,
            completionTokens: 0,
            totalTokens: 1_000_000,
          },
        } as never;
      },
    }),
  });
  // Tight spendGuard: remainingSpendUsd=0.05 rejects claude-sonnet-4.6 ($15/1M completion * maxCompletionTokens)
  // with ModelRequestBudgetExceededError, cascading cleanly to deepseek-v4-pro ($2.19/1M).
  // Wait: put deepseek-flash ($1.10/1M) as 2nd non-thinking candidate so non-thinking order is tested first:
  // [deepseek-v4-pro (thinking), claude-sonnet-4.6 (non-thinking, too expensive), deepseek-flash (non-thinking, affordable)].
  const tightGuard: ModelRequestSpendGuardV1 = {
    stageLimitUsd: 0.002,
    spentUsd: 0,
    reservedUsd: 0,
    remainingSpendUsd: 0.002,
    requestCount: 0,
    reserve: () => ({
      intentId: "intent-tight",
      reservedUsd: 0.001,
    }),
    settle: () => undefined,
    release: () => undefined,
  };
  const cascaded = await exec.reviewWithArchitect(
    {
      providerId: "openrouter",
      modelId: "deepseek/deepseek-r1-0528",
      routeId: "openrouter",
    },
    {
      ...baseReview,
      attempt: {
        ...baseReview.attempt,
        spendGuard: tightGuard,
      },
    },
    undefined,
    [
      {
        providerId: "deepseek",
        modelId: "deepseek-v4-pro",
        routeId: "deepseek",
      },
      {
        providerId: "openrouter",
        modelId: "anthropic/claude-sonnet-4.6",
        routeId: "openrouter",
      },
      {
        providerId: "deepseek",
        modelId: "deepseek-flash",
        routeId: "deepseek",
      },
    ],
  );
  // Both non-thinking routes sorted ahead of deepseek-v4-pro; claude-sonnet-4.6 threw
  // ModelRequestBudgetExceededError pre-stream and cascaded to deepseek-flash.
  assert.deepEqual(callOrder, ["deepseek/deepseek-r1-0528", "deepseek-flash"]);
  assert.equal(cascaded.approved, true);
  assert.equal(cascaded.providerId, "deepseek");
  assert.equal(cascaded.modelId, "deepseek-flash");
  // Spend: R1 ($1.00) + deepseek-flash ($0.30 peak / $0.15 off-peak UTC).
  const { isDeepSeekOffPeakUtc } = await import("@teyrin/model-fabric");
  const expectedCascadedTotal = 1.0 + (isDeepSeekOffPeakUtc() ? 0.15 : 0.3);
  assert.ok(
    cascaded.actualSpendUsd !== undefined &&
      Math.abs(cascaded.actualSpendUsd - expectedCascadedTotal) < 1e-6,
    `Expected summed spend ~${expectedCascadedTotal.toFixed(2)}, got ${cascaded.actualSpendUsd}`,
  );
});

test("runParallelCampaign integration Architect-feedback repair falls back from budget-exceeded escalationRoute to workerRoute", async () => {
  const { repoPath, hostGit } = createFixtureRepo();
  const stateDir = mkdtempSync(join(tmpdir(), "teyrin-int-repair-fallback-"));
  const persistenceFile = join(stateDir, "parallel.json");
  try {
    const runtime = new DesktopOrchestratorRuntimeV1({
      hostGit,
      parallelRunAdapter: createInMemoryParallelAdapter(),
      goalRunAdapter: new JsonFileParallelRunPersistenceV1(
        persistenceFile,
      ) as never,
    });
    const repairCalls: Array<{
      stage: string;
      providerId: string;
      modelId: string;
      targetFiles: readonly string[] | undefined;
    }> = [];
    let reviewCount = 0;

    const result = await runtime.runParallelCampaign({
      goalRunId: "goal-int-repair-budget-fallback",
      repoPath,
      goal: "Add subtract export cleanly",
      workspaceId: "ws-int-repair",
      baseBranch: "main",
      classification: "internal",
      maxSpendUsd: 1,
      maxLocalRepairAttempts: 1,
      maxCloudEscalations: 1,
      owner: {
        workerRoute: {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          routeId: "deepseek",
        },
      },
      escalationRoute: {
        providerId: "anthropic",
        modelId: "claude-opus-4.6",
        routeId: "anthropic",
      },
      estimatePlanSpendUsd: null,
      estimateStepSpendUsd: null,
      estimateIntegrationSpendUsd: null,
      planSteps: async () => ({
        steps: [
          {
            id: "step-1",
            title: "Add export",
            description: "Add sub helper",
            targetFiles: ["src/math.ts"],
            route: {
              providerId: "deepseek",
              modelId: "deepseek-flash",
              routeId: "deepseek",
            },
          },
        ],
      }),
      runRoutedWorker: async (step, pkg, attempt) => {
        if (step.id === "integration-repair") {
          repairCalls.push({
            stage: attempt.stage,
            providerId: step.route?.providerId ?? "",
            modelId: step.route?.modelId ?? "",
            targetFiles: step.targetFiles,
          });
          if (step.route?.providerId === "anthropic") {
            throw new ModelRequestBudgetExceededError(
              "Escalation route exceeds remaining integration spend limit",
            );
          }
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n",
            "utf8",
          );
          return {
            providerId: step.route?.providerId ?? "deepseek",
            modelId: step.route?.modelId ?? "deepseek-flash",
            changedFiles: ["src/math.ts"],
            summary: "Exported sub via worker fallback",
            actualSpendUsd: 0.002,
          };
        }
        writeFileSync(
          join(pkg.context.worktreePath, "src/math.ts"),
          "export const add = (a: number, b: number) => a + b;\n// missing sub\n",
          "utf8",
        );
        return {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          changedFiles: ["src/math.ts"],
          summary: "Initial step edit",
          actualSpendUsd: 0.001,
        };
      },
      runLocalWorker: async () => {
        throw new Error("Expected runRoutedWorker to be invoked");
      },
      runVerifier: async () => ({
        passed: true,
        checks: [
          { command: "check", passed: true, exitCode: 0, durationMs: 1 },
        ],
        diffPresent: true,
        summary: "passed",
      }),
      runArchitectReview: async (reviewInput) => {
        reviewCount += 1;
        const ok = reviewInput.diff.includes("export const sub");
        return {
          approved: ok,
          feedback: ok
            ? "Looks complete."
            : "Please export `sub` in src/math.ts.",
          actualSpendUsd: 0.001,
        };
      },
      requestMergeApproval: async () => ({ approved: false }),
      executeMerge: async () => {
        throw new Error("Should stop at awaiting_merge_approval");
      },
    });

    assert.equal(result.status, "awaiting_merge_approval");
    assert.equal(reviewCount, 2);
    assert.deepEqual(repairCalls, [
      {
        stage: "cloud_escalation",
        providerId: "anthropic",
        modelId: "claude-opus-4.6",
        targetFiles: ["src/math.ts"],
      },
      {
        stage: "local_repair",
        providerId: "deepseek",
        modelId: "deepseek-flash",
        targetFiles: ["src/math.ts"],
      },
    ]);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("normalizeTestStepDependenciesAndScope wires dependencies, keeps test requiredFiles, and expands targetFiles to upstream implementation files excluding protected paths", () => {
  const normalized = normalizeTestStepDependenciesAndScope(
    [
      {
        id: "step-impl",
        title: "Implement CSV parser",
        description: "Build parser and protect config",
        targetFiles: ["src/index.ts", "config/protected.json"],
        requiredFiles: ["src/index.ts"],
      },
      {
        id: "step-audit",
        title: "Audit repo",
        description: "Read-only audit",
        workerRole: "research",
        readOnly: true,
        targetFiles: ["README.md"],
      },
      {
        id: "step-tests",
        title: "Add unit tests",
        description: "Write edge-case tests.",
        targetFiles: ["test/index.test.ts"],
        requiredFiles: ["test/index.test.ts"],
      },
    ],
    {
      workerWritablePaths: ["src/**", "test/**"],
      verifierProtectedPaths: ["config/protected.json"],
    },
  );

  assert.equal(normalized.length, 3);
  const testStep = normalized[2]!;
  assert.deepEqual(testStep.dependencies, ["step-impl"]);
  assert.deepEqual(testStep.requiredFiles, ["test/index.test.ts"]);
  assert.deepEqual(testStep.targetFiles, [
    "test/index.test.ts",
    "src/index.ts",
  ]);
  assert.match(
    testStep.description,
    /If new tests uncover a genuine defect in the upstream implementation files, fix the defect rather than weakening tests\./u,
  );

  // 2-step plans also stay multi-step with auto-wired dependencies & expanded writable targetFiles.
  const twoStep = normalizeTestStepDependenciesAndScope(
    [
      {
        id: "step-impl",
        title: "Implement parser",
        description: "Build parser",
        requiredFiles: ["src/parser.ts"],
      },
      {
        id: "step-tests",
        title: "Add parser tests",
        description: "Write tests.",
        dependencies: ["step-impl"],
        requiredFiles: ["test/parser.test.ts"],
      },
    ],
    {
      verifierProtectedPaths: ["package.json"],
    },
  );
  assert.equal(twoStep.length, 2);
  assert.deepEqual(twoStep[1]?.dependencies, ["step-impl"]);
  assert.deepEqual(twoStep[1]?.requiredFiles, ["test/parser.test.ts"]);
  assert.deepEqual(twoStep[1]?.targetFiles, [
    "test/parser.test.ts",
    "src/parser.ts",
  ]);
});

test("runParallelCampaign step-level cloud_escalation falls back to affordable distinct coding route on ModelRequestBudgetExceededError", async () => {
  const { repoPath, hostGit } = createFixtureRepo();
  const stateDir = mkdtempSync(join(tmpdir(), "teyrin-step-esc-fallback-"));
  const persistenceFile = join(stateDir, "parallel.json");
  try {
    const runtime = new DesktopOrchestratorRuntimeV1({
      hostGit,
      parallelRunAdapter: createInMemoryParallelAdapter(),
      goalRunAdapter: new JsonFileParallelRunPersistenceV1(
        persistenceFile,
      ) as never,
    });
    const attemptsSeen: Array<{
      stage: string;
      providerId: string;
      modelId: string;
    }> = [];

    const result = await runtime.runParallelCampaign({
      goalRunId: "goal-step-escalation-budget-fallback",
      repoPath,
      goal: "Update math helper cleanly",
      workspaceId: "ws-step-esc",
      baseBranch: "main",
      classification: "internal",
      maxSpendUsd: 1,
      maxLocalRepairAttempts: 0,
      maxCloudEscalations: 1,
      codingWorkerPool: [
        {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          routeId: "deepseek",
        },
        {
          providerId: "openrouter",
          modelId: "qwen/qwen3-coder-480b-a35b",
          routeId: "openrouter",
        },
      ],
      owner: {
        workerRoute: {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          routeId: "deepseek",
        },
        architectRoute: {
          providerId: "anthropic",
          modelId: "claude-opus-4.6",
          routeId: "anthropic",
        },
      },
      escalationRoute: {
        providerId: "anthropic",
        modelId: "claude-opus-4.6",
        routeId: "anthropic",
      },
      estimatePlanSpendUsd: null,
      estimateStepSpendUsd: null,
      estimateIntegrationSpendUsd: null,
      planSteps: async () => ({
        steps: [
          {
            id: "step-1",
            title: "Update math",
            description: "Ensure add handles negatives",
            targetFiles: ["src/math.ts"],
            route: {
              providerId: "deepseek",
              modelId: "deepseek-flash",
              routeId: "deepseek",
            },
          },
        ],
      }),
      runRoutedWorker: async (step, pkg, attempt) => {
        attemptsSeen.push({
          stage: attempt.stage,
          providerId: step.route?.providerId ?? "",
          modelId: step.route?.modelId ?? "",
        });
        if (
          attempt.stage === "cloud_escalation" &&
          step.route?.providerId === "anthropic"
        ) {
          throw new ModelRequestBudgetExceededError(
            "Anthropic Opus exceeds remaining step budget",
          );
        }
        if (attempt.stage === "local_worker") {
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a - b; // broken attempt\n",
            "utf8",
          );
          return {
            providerId: step.route?.providerId ?? "deepseek",
            modelId: step.route?.modelId ?? "deepseek-flash",
            changedFiles: ["src/math.ts"],
            summary: "broken attempt",
            actualSpendUsd: 0.001,
          };
        }
        writeFileSync(
          join(pkg.context.worktreePath, "src/math.ts"),
          "export const add = (a: number, b: number) => a + b + 0;\n",
          "utf8",
        );
        return {
          providerId: step.route?.providerId ?? "openrouter",
          modelId: step.route?.modelId ?? "qwen/qwen3-coder-480b-a35b",
          changedFiles: ["src/math.ts"],
          summary: "fixed via affordable distinct coding pool route",
          actualSpendUsd: 0.002,
        };
      },
      runLocalWorker: async () => {
        throw new Error("Expected runRoutedWorker to be invoked");
      },
      runVerifier: async (pkg) => {
        const content = readFileSync(
          join(pkg.context.worktreePath, "src/math.ts"),
          "utf8",
        );
        const ok = content.includes("a + b");
        return {
          passed: ok,
          checks: [
            {
              command: "unit-check",
              passed: ok,
              exitCode: ok ? 0 : 1,
              durationMs: 2,
            },
          ],
          diffPresent: true,
          summary: ok ? "1/1 check passed" : "expected a + b",
          ...(ok ? {} : { failureDiagnostics: "expected a + b" }),
        };
      },
      runArchitectReview: async () => ({
        approved: true,
        feedback: "Clean.",
        actualSpendUsd: 0.001,
      }),
      requestMergeApproval: async () => ({ approved: false }),
      executeMerge: async () => {
        throw new Error("Should stop at awaiting_merge_approval");
      },
    });

    assert.equal(result.status, "awaiting_merge_approval");
    assert.deepEqual(attemptsSeen, [
      {
        stage: "local_worker",
        providerId: "deepseek",
        modelId: "deepseek-flash",
      },
      {
        stage: "cloud_escalation",
        providerId: "anthropic",
        modelId: "claude-opus-4.6",
      },
      {
        stage: "local_repair",
        providerId: "openrouter",
        modelId: "qwen/qwen3-coder-480b-a35b",
      },
    ]);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("runParallelCampaign escalates to a distinct model from codingWorkerPool when step.route already matches escalationRoute", async () => {
  const { repoPath, hostGit } = createFixtureRepo();
  const stateDir = mkdtempSync(join(tmpdir(), "teyrin-esc-same-route-"));
  const persistenceFile = join(stateDir, "parallel.json");
  try {
    const runtime = new DesktopOrchestratorRuntimeV1({
      hostGit,
      parallelRunAdapter: createInMemoryParallelAdapter(),
      goalRunAdapter: new JsonFileParallelRunPersistenceV1(
        persistenceFile,
      ) as never,
    });
    const attemptsSeen: Array<{
      stage: string;
      providerId: string;
      modelId: string;
    }> = [];

    const result = await runtime.runParallelCampaign({
      goalRunId: "goal-esc-same-as-step-route",
      repoPath,
      goal: "Update math helper cleanly",
      workspaceId: "ws-esc-same",
      baseBranch: "main",
      classification: "internal",
      maxSpendUsd: 1,
      maxLocalRepairAttempts: 0,
      maxCloudEscalations: 1,
      codingWorkerPool: [
        {
          providerId: "openrouter",
          modelId: "qwen/qwen3-coder",
          routeId: "openrouter",
        },
        {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          routeId: "deepseek",
        },
      ],
      owner: {
        workerRoute: {
          providerId: "openrouter",
          modelId: "qwen/qwen3-coder",
          routeId: "openrouter",
        },
        architectRoute: {
          providerId: "openrouter",
          modelId: "qwen/qwen3-coder",
          routeId: "openrouter",
        },
      },
      // escalationRoute and architectRoute match step.route; advanceAfterFailure must still escalate via codingWorkerPool.
      escalationRoute: {
        providerId: "openrouter",
        modelId: "qwen/qwen3-coder",
        routeId: "openrouter",
      },
      estimatePlanSpendUsd: null,
      estimateStepSpendUsd: null,
      estimateIntegrationSpendUsd: null,
      planSteps: async () => ({
        steps: [
          {
            id: "step-1",
            title: "Update math",
            description: "Ensure add sums a and b",
            targetFiles: ["src/math.ts"],
            route: {
              providerId: "openrouter",
              modelId: "qwen/qwen3-coder",
              routeId: "openrouter",
            },
          },
        ],
      }),
      runRoutedWorker: async (step, pkg, attempt) => {
        attemptsSeen.push({
          stage: attempt.stage,
          providerId: step.route?.providerId ?? "",
          modelId: step.route?.modelId ?? "",
        });
        if (attempt.stage === "local_worker") {
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a - b;\n",
            "utf8",
          );
          return {
            providerId: step.route?.providerId ?? "openrouter",
            modelId: step.route?.modelId ?? "qwen/qwen3-coder",
            changedFiles: ["src/math.ts"],
            summary: "broken attempt",
            actualSpendUsd: 0.001,
          };
        }
        writeFileSync(
          join(pkg.context.worktreePath, "src/math.ts"),
          "export const add = (a: number, b: number) => a + b + 0;\n",
          "utf8",
        );
        return {
          providerId: step.route?.providerId ?? "deepseek",
          modelId: step.route?.modelId ?? "deepseek-flash",
          changedFiles: ["src/math.ts"],
          summary: "escalated and fixed",
          actualSpendUsd: 0.002,
        };
      },
      runLocalWorker: async () => {
        throw new Error("Expected runRoutedWorker to be invoked");
      },
      runVerifier: async (pkg) => {
        const content = readFileSync(
          join(pkg.context.worktreePath, "src/math.ts"),
          "utf8",
        );
        const ok = content.includes("a + b");
        return {
          passed: ok,
          checks: [
            {
              command: "unit-check",
              passed: ok,
              exitCode: ok ? 0 : 1,
              durationMs: 2,
            },
          ],
          diffPresent: true,
          summary: ok ? "1/1 check passed" : "expected a + b",
          ...(ok ? {} : { failureDiagnostics: "expected a + b" }),
        };
      },
      runArchitectReview: async () => ({
        approved: true,
        feedback: "Clean.",
        actualSpendUsd: 0.001,
      }),
      requestMergeApproval: async () => ({ approved: false }),
      executeMerge: async () => {
        throw new Error("Should stop at awaiting_merge_approval");
      },
    });

    assert.equal(result.status, "awaiting_merge_approval");
    assert.deepEqual(attemptsSeen, [
      {
        stage: "local_worker",
        providerId: "openrouter",
        modelId: "qwen/qwen3-coder",
      },
      {
        stage: "cloud_escalation",
        providerId: "deepseek",
        modelId: "deepseek-flash",
      },
    ]);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("runParallelCampaign integration Architect-feedback repair prioritizes a distinct route ahead of the step's original route", async () => {
  const { repoPath, hostGit } = createFixtureRepo();
  const stateDir = mkdtempSync(join(tmpdir(), "teyrin-int-repair-distinct-"));
  const persistenceFile = join(stateDir, "parallel.json");
  try {
    const runtime = new DesktopOrchestratorRuntimeV1({
      hostGit,
      parallelRunAdapter: createInMemoryParallelAdapter(),
      goalRunAdapter: new JsonFileParallelRunPersistenceV1(
        persistenceFile,
      ) as never,
    });
    const repairRoutesSeen: Array<{
      providerId: string;
      modelId: string;
    }> = [];
    let reviewCount = 0;

    const result = await runtime.runParallelCampaign({
      goalRunId: "goal-int-repair-distinct-priority",
      repoPath,
      goal: "Add subtract export cleanly",
      workspaceId: "ws-int-distinct",
      baseBranch: "main",
      classification: "internal",
      maxSpendUsd: 1,
      maxLocalRepairAttempts: 1,
      maxCloudEscalations: 1,
      codingWorkerPool: [
        {
          providerId: "openrouter",
          modelId: "qwen/qwen3-coder",
          routeId: "openrouter",
        },
        {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          routeId: "deepseek",
        },
      ],
      owner: {
        workerRoute: {
          providerId: "openrouter",
          modelId: "qwen/qwen3-coder",
          routeId: "openrouter",
        },
        architectRoute: {
          providerId: "openrouter",
          modelId: "qwen/qwen3-coder",
          routeId: "openrouter",
        },
      },
      // escalationRoute and architectRoute match the route that wrote the rejected step diff; repair must try distinct deepseek-flash first.
      escalationRoute: {
        providerId: "openrouter",
        modelId: "qwen/qwen3-coder",
        routeId: "openrouter",
      },
      estimatePlanSpendUsd: null,
      estimateStepSpendUsd: null,
      estimateIntegrationSpendUsd: null,
      planSteps: async () => ({
        steps: [
          {
            id: "step-1",
            title: "Add export",
            description: "Add sub helper",
            targetFiles: ["src/math.ts"],
            route: {
              providerId: "openrouter",
              modelId: "qwen/qwen3-coder",
              routeId: "openrouter",
            },
          },
        ],
      }),
      runRoutedWorker: async (step, pkg) => {
        if (step.id === "integration-repair") {
          repairRoutesSeen.push({
            providerId: step.route?.providerId ?? "",
            modelId: step.route?.modelId ?? "",
          });
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n",
            "utf8",
          );
          return {
            providerId: step.route?.providerId ?? "deepseek",
            modelId: step.route?.modelId ?? "deepseek-flash",
            changedFiles: ["src/math.ts"],
            summary: "Fixed via distinct strong route",
            actualSpendUsd: 0.002,
          };
        }
        writeFileSync(
          join(pkg.context.worktreePath, "src/math.ts"),
          "export const add = (a: number, b: number) => a + b;\n// missing sub\n",
          "utf8",
        );
        return {
          providerId: "openrouter",
          modelId: "qwen/qwen3-coder",
          changedFiles: ["src/math.ts"],
          summary: "Initial step edit",
          actualSpendUsd: 0.001,
        };
      },
      runLocalWorker: async () => {
        throw new Error("Expected runRoutedWorker to be invoked");
      },
      runVerifier: async () => ({
        passed: true,
        checks: [
          { command: "check", passed: true, exitCode: 0, durationMs: 1 },
        ],
        diffPresent: true,
        summary: "passed",
      }),
      runArchitectReview: async (reviewInput) => {
        reviewCount += 1;
        const ok = reviewInput.diff.includes("export const sub");
        return {
          approved: ok,
          feedback: ok
            ? "Looks complete."
            : "Please export `sub` in src/math.ts.",
          actualSpendUsd: 0.001,
        };
      },
      requestMergeApproval: async () => ({ approved: false }),
      executeMerge: async () => {
        throw new Error("Should stop at awaiting_merge_approval");
      },
    });

    assert.equal(result.status, "awaiting_merge_approval");
    assert.equal(reviewCount, 2);
    assert.deepEqual(repairRoutesSeen, [
      {
        providerId: "deepseek",
        modelId: "deepseek-flash",
      },
    ]);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("runParallelCampaign runStep cascades on iteration === 0 for timeout and no-Git-changes failures while failing closed on boundary errors", async () => {
  const { repoPath, hostGit } = createFixtureRepo();
  const stateDir = mkdtempSync(join(tmpdir(), "teyrin-iter0-cascade-"));
  const persistenceFile = join(stateDir, "parallel.json");
  try {
    const runtime = new DesktopOrchestratorRuntimeV1({
      hostGit,
      parallelRunAdapter: createInMemoryParallelAdapter(),
      goalRunAdapter: new JsonFileParallelRunPersistenceV1(
        persistenceFile,
      ) as never,
    });
    const routesTried: string[] = [];
    const recovered = await runtime.runParallelCampaign({
      goalRunId: "goal-iter0-transient-cascade",
      repoPath,
      goal: "Update math helper cleanly",
      workspaceId: "ws-iter0-ok",
      baseBranch: "main",
      classification: "internal",
      maxSpendUsd: 1,
      maxLocalRepairAttempts: 0,
      maxCloudEscalations: 0,
      codingWorkerPool: [
        {
          providerId: "openrouter",
          modelId: "qwen/qwen3-coder",
          routeId: "openrouter",
        },
        {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          routeId: "deepseek",
        },
        {
          providerId: "anthropic",
          modelId: "claude-sonnet-4.6",
          routeId: "anthropic",
        },
      ],
      estimatePlanSpendUsd: null,
      estimateStepSpendUsd: null,
      estimateIntegrationSpendUsd: null,
      planSteps: async () => ({
        steps: [
          {
            id: "step-1",
            title: "Update math",
            description: "Ensure add handles negatives",
            targetFiles: ["src/math.ts"],
            route: {
              providerId: "openrouter",
              modelId: "qwen/qwen3-coder",
              routeId: "openrouter",
            },
          },
        ],
      }),
      runRoutedWorker: async (step, pkg) => {
        const key = `${step.route?.providerId}:${step.route?.modelId}`;
        routesTried.push(key);
        if (step.route?.providerId === "openrouter") {
          throw new Error(
            "The model took too long to respond and timed out. Try again shortly.",
          );
        }
        if (step.route?.providerId === "deepseek") {
          throw new Error("The worker made no Git changes.");
        }
        writeFileSync(
          join(pkg.context.worktreePath, "src/math.ts"),
          "export const add = (a: number, b: number) => a + b + 0;\n",
          "utf8",
        );
        return {
          providerId: step.route?.providerId ?? "anthropic",
          modelId: step.route?.modelId ?? "claude-sonnet-4.6",
          changedFiles: ["src/math.ts"],
          summary: "Succeeded on fallback route",
          actualSpendUsd: 0.002,
        };
      },
      runLocalWorker: async () => {
        throw new Error("Expected runRoutedWorker");
      },
      runVerifier: async () => ({
        passed: true,
        checks: [
          { command: "unit-check", passed: true, exitCode: 0, durationMs: 1 },
        ],
        diffPresent: true,
        summary: "passed",
      }),
      runArchitectReview: async () => ({
        approved: true,
        feedback: "Clean.",
        actualSpendUsd: 0.001,
      }),
      requestMergeApproval: async () => ({ approved: false }),
      executeMerge: async () => {
        throw new Error("Should stop at awaiting_merge_approval");
      },
    });
    assert.equal(recovered.status, "awaiting_merge_approval");
    assert.deepEqual(routesTried, [
      "openrouter:qwen/qwen3-coder",
      "deepseek:deepseek-flash",
      "anthropic:claude-sonnet-4.6",
    ]);

    // Boundary error on iteration === 0 MUST fail closed without cascading.
    const boundaryTried: string[] = [];
    const boundaryFailed = await runtime.runParallelCampaign({
      goalRunId: "goal-iter0-boundary-fail-closed",
      repoPath,
      goal: "Boundary fail closed",
      workspaceId: "ws-iter0-boundary",
      baseBranch: "main",
      classification: "internal",
      maxSpendUsd: 1,
      maxLocalRepairAttempts: 0,
      maxCloudEscalations: 0,
      codingWorkerPool: [
        {
          providerId: "openrouter",
          modelId: "qwen/qwen3-coder",
          routeId: "openrouter",
        },
        {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          routeId: "deepseek",
        },
      ],
      estimatePlanSpendUsd: null,
      estimateStepSpendUsd: null,
      estimateIntegrationSpendUsd: null,
      planSteps: async () => ({
        steps: [
          {
            id: "step-1",
            title: "Update math",
            description: "Attempt edit",
            targetFiles: ["src/math.ts"],
            route: {
              providerId: "openrouter",
              modelId: "qwen/qwen3-coder",
              routeId: "openrouter",
            },
          },
        ],
      }),
      runRoutedWorker: async (step) => {
        boundaryTried.push(`${step.route?.providerId}:${step.route?.modelId}`);
        throw new Error(
          "The worker modified restricted or out-of-scope paths.",
        );
      },
      runLocalWorker: async () => {
        throw new Error("Expected runRoutedWorker");
      },
      runVerifier: async () => ({
        passed: true,
        checks: [],
        diffPresent: false,
        summary: "",
      }),
      requestMergeApproval: async () => ({ approved: false }),
      executeMerge: async () => {
        throw new Error("Should fail before merge");
      },
    });
    assert.equal(boundaryFailed.status, "failed");
    assert.deepEqual(boundaryTried, ["openrouter:qwen/qwen3-coder"]);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("runParallelCampaign no_git_changes switches to a distinct route, integration verification failure runs bounded repair before review, and integration repair skips zero-diff candidates", async () => {
  // (a) no_git_changes on attempt 1 switches immediately to a distinct route and passes.
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-no-git-switch-"));
    const persistenceFile = join(stateDir, "parallel.json");
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: createInMemoryParallelAdapter(),
        goalRunAdapter: new JsonFileParallelRunPersistenceV1(
          persistenceFile,
        ) as never,
      });
      const routesSeen: Array<{
        stage: string;
        providerId: string;
        modelId: string;
      }> = [];
      const res = await runtime.runParallelCampaign({
        goalRunId: "goal-no-git-changes-switch",
        repoPath,
        goal: "Add multiply export",
        workspaceId: "ws-no-git-switch",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 1,
        maxCloudEscalations: 1,
        codingWorkerPool: [
          {
            providerId: "claude-cli",
            modelId: "sonnet",
            routeId: "claude-cli",
          },
          {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            routeId: "deepseek",
          },
        ],
        escalationRoute: {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          routeId: "deepseek",
        },
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        estimateIntegrationSpendUsd: null,
        planSteps: async () => ({
          steps: [
            {
              id: "step-1",
              title: "Add mul",
              description: "Export mul in src/math.ts",
              targetFiles: ["src/math.ts"],
              route: {
                providerId: "claude-cli",
                modelId: "sonnet",
                routeId: "claude-cli",
              },
            },
          ],
        }),
        runRoutedWorker: async (step, pkg, attempt) => {
          routesSeen.push({
            stage: attempt.stage,
            providerId: step.route?.providerId ?? "",
            modelId: step.route?.modelId ?? "",
          });
          if (step.route?.providerId === "claude-cli") {
            return {
              providerId: "claude-cli",
              modelId: "sonnet",
              changedFiles: [],
              summary: "Produced no edits",
              actualSpendUsd: 0.001,
            };
          }
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a + b;\nexport const mul = (a: number, b: number) => a * b;\n",
            "utf8",
          );
          return {
            providerId: step.route?.providerId ?? "deepseek",
            modelId: step.route?.modelId ?? "deepseek-flash",
            changedFiles: ["src/math.ts"],
            summary: "Added mul export",
            actualSpendUsd: 0.001,
          };
        },
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runVerifier: async (pkg) => {
          const ok = readFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "utf8",
          ).includes("export const mul");
          return {
            passed: ok,
            checks: [
              {
                command: "check",
                passed: ok,
                exitCode: ok ? 0 : 1,
                durationMs: 1,
              },
            ],
            diffPresent: true,
            summary: ok ? "passed" : "missing mul",
          };
        },
        runArchitectReview: async () => ({
          approved: true,
          feedback: "Clean.",
          actualSpendUsd: 0.001,
        }),
        requestMergeApproval: async () => ({ approved: false }),
        executeMerge: async () => {
          throw new Error("Should stop at awaiting_merge_approval");
        },
      });
      assert.equal(res.status, "awaiting_merge_approval");
      assert.deepEqual(routesSeen, [
        { stage: "local_worker", providerId: "claude-cli", modelId: "sonnet" },
        {
          stage: "cloud_escalation",
          providerId: "deepseek",
          modelId: "deepseek-flash",
        },
      ]);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // (b) integration verification failure runs bounded integration test-repair pass, re-verifies, and passes Architect review.
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-int-test-repair-"));
    const persistenceFile = join(stateDir, "parallel.json");
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: createInMemoryParallelAdapter(),
        goalRunAdapter: new JsonFileParallelRunPersistenceV1(
          persistenceFile,
        ) as never,
      });
      let integrationRepairRuns = 0;
      let architectReviews = 0;
      const res = await runtime.runParallelCampaign({
        goalRunId: "goal-int-verify-fail-repair",
        repoPath,
        goal: "Add add+sub cleanly",
        workspaceId: "ws-int-test-repair",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 1,
        maxCloudEscalations: 1,
        codingWorkerPool: [
          {
            providerId: "openrouter",
            modelId: "qwen/qwen3-coder",
            routeId: "openrouter",
          },
          {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            routeId: "deepseek",
          },
        ],
        escalationRoute: {
          providerId: "anthropic",
          modelId: "claude-sonnet-4.6",
          routeId: "anthropic",
        },
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        estimateIntegrationSpendUsd: null,
        planSteps: async () => ({
          steps: [
            {
              id: "step-impl",
              title: "Edit math",
              description: "Write initial math",
              targetFiles: ["src/math.ts"],
              route: {
                providerId: "openrouter",
                modelId: "qwen/qwen3-coder",
                routeId: "openrouter",
              },
            },
            {
              id: "step-test",
              title: "Add test",
              description: "Write test file",
              targetFiles: ["src/math.test.ts"],
              route: {
                providerId: "deepseek",
                modelId: "deepseek-flash",
                routeId: "deepseek",
              },
            },
          ],
        }),
        runRoutedWorker: async (step, pkg) => {
          if (step.id === "integration-repair") {
            integrationRepairRuns += 1;
            writeFileSync(
              join(pkg.context.worktreePath, "src/math.ts"),
              "export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n",
              "utf8",
            );
            return {
              providerId: step.route?.providerId ?? "anthropic",
              modelId: step.route?.modelId ?? "claude-sonnet-4.6",
              changedFiles: ["src/math.ts"],
              summary: "Fixed merged integration failure",
              actualSpendUsd: 0.002,
            };
          }
          if (step.id === "step-impl") {
            writeFileSync(
              join(pkg.context.worktreePath, "src/math.ts"),
              "export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a + b; // merged bug\n",
              "utf8",
            );
            return {
              providerId: "openrouter",
              modelId: "qwen/qwen3-coder",
              changedFiles: ["src/math.ts"],
              summary: "Wrote sub with merged bug",
              actualSpendUsd: 0.001,
            };
          }
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.test.ts"),
            'import assert from "node:assert/strict";\n// integration test\n',
            "utf8",
          );
          return {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            changedFiles: ["src/math.test.ts"],
            summary: "Added test",
            actualSpendUsd: 0.001,
          };
        },
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runVerifier: async (pkg) => {
          // Step-level checks pass, but integration requires sub === a - b.
          const isIntegration =
            pkg.identity.workPackageId.endsWith("-integration") ||
            pkg.identity.workPackageId.includes("integration");
          const math = readFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "utf8",
          );
          const ok = !isIntegration || math.includes("a - b");
          return {
            passed: ok,
            checks: [
              {
                command: "npm test",
                passed: ok,
                exitCode: ok ? 0 : 1,
                durationMs: 2,
                ...(ok
                  ? {}
                  : { errorMessage: "sub(5, 2) returned 7, expected 3" }),
              },
            ],
            diffPresent: true,
            summary: ok ? "passed" : "sub(5, 2) returned 7, expected 3",
            ...(ok
              ? {}
              : { failureDiagnostics: "sub(5, 2) returned 7, expected 3" }),
          };
        },
        runArchitectReview: async () => {
          architectReviews += 1;
          return {
            approved: true,
            feedback: "Clean after integration repair.",
            actualSpendUsd: 0.001,
          };
        },
        requestMergeApproval: async () => ({ approved: false }),
        executeMerge: async () => {
          throw new Error("Should stop at awaiting_merge_approval");
        },
      });
      assert.equal(res.status, "awaiting_merge_approval");
      assert.equal(integrationRepairRuns, 1);
      assert.equal(architectReviews, 1);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // (c) integration Architect-feedback repair skips zero-diff first candidate and succeeds on next candidate.
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-int-zero-diff-skip-"));
    const persistenceFile = join(stateDir, "parallel.json");
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: createInMemoryParallelAdapter(),
        goalRunAdapter: new JsonFileParallelRunPersistenceV1(
          persistenceFile,
        ) as never,
      });
      const repairRoutesTried: string[] = [];
      let reviewCount = 0;
      const res = await runtime.runParallelCampaign({
        goalRunId: "goal-int-repair-zero-diff-skip",
        repoPath,
        goal: "Add sub cleanly",
        workspaceId: "ws-int-zero-diff",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 1,
        maxCloudEscalations: 1,
        codingWorkerPool: [
          {
            providerId: "openrouter",
            modelId: "qwen/qwen3-coder",
            routeId: "openrouter",
          },
          {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            routeId: "deepseek",
          },
        ],
        escalationRoute: {
          providerId: "anthropic",
          modelId: "claude-sonnet-4.6",
          routeId: "anthropic",
        },
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        estimateIntegrationSpendUsd: null,
        planSteps: async () => ({
          steps: [
            {
              id: "step-1",
              title: "Add export",
              description: "Add sub",
              targetFiles: ["src/math.ts"],
              route: {
                providerId: "openrouter",
                modelId: "qwen/qwen3-coder",
                routeId: "openrouter",
              },
            },
          ],
        }),
        runRoutedWorker: async (step, pkg) => {
          if (step.id === "integration-repair") {
            repairRoutesTried.push(
              `${step.route?.providerId}:${step.route?.modelId}`,
            );
            if (step.route?.providerId === "anthropic") {
              // Zero-diff return from candidate 1 must continue to candidate 2 (deepseek).
              return {
                providerId: "anthropic",
                modelId: "claude-sonnet-4.6",
                changedFiles: [],
                summary: "No changes made",
                actualSpendUsd: 0.001,
              };
            }
            writeFileSync(
              join(pkg.context.worktreePath, "src/math.ts"),
              "export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n",
              "utf8",
            );
            return {
              providerId: step.route?.providerId ?? "deepseek",
              modelId: step.route?.modelId ?? "deepseek-flash",
              changedFiles: ["src/math.ts"],
              summary: "Applied fix on candidate 2",
              actualSpendUsd: 0.002,
            };
          }
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a + b;\n// missing sub\n",
            "utf8",
          );
          return {
            providerId: "openrouter",
            modelId: "qwen/qwen3-coder",
            changedFiles: ["src/math.ts"],
            summary: "Initial step",
            actualSpendUsd: 0.001,
          };
        },
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runVerifier: async () => ({
          passed: true,
          checks: [
            { command: "check", passed: true, exitCode: 0, durationMs: 1 },
          ],
          diffPresent: true,
          summary: "passed",
        }),
        runArchitectReview: async (reviewInput) => {
          reviewCount += 1;
          const ok = reviewInput.diff.includes("export const sub");
          return {
            approved: ok,
            feedback: ok ? "Clean." : "Export sub in src/math.ts.",
            actualSpendUsd: 0.001,
          };
        },
        requestMergeApproval: async () => ({ approved: false }),
        executeMerge: async () => {
          throw new Error("Should stop at awaiting_merge_approval");
        },
      });
      assert.equal(res.status, "awaiting_merge_approval");
      assert.equal(reviewCount, 2);
      assert.deepEqual(repairRoutesTried, [
        "anthropic:claude-sonnet-4.6",
        "deepseek:deepseek-flash",
      ]);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }
});

test("runGoalCampaign reserves multi-turn paid-fallback headroom for $0 CLI steps and runStep preserves lastErrorMessage with budget-stop detail", async () => {
  // (a) $0 CLI step (baseCost === null) with paid fallback route reserves bounded headroom under $1.00 cap.
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-cli-paid-headroom-"));
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({ hostGit });
      let observedStageLimitUsd: number | undefined;
      const out = await runtime.runGoalCampaign({
        goalRunId: "goal-cli-paid-fallback-headroom",
        repoPath,
        goal: "Update math cleanly",
        workspaceId: "ws-cli-headroom",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 1,
        maxCloudEscalations: 1,
        localWorkerRoute: {
          providerId: "antigravity-cli",
          modelId: "gemini-4-neon-high",
          routeId: "antigravity-cli",
        },
        cloudEscalationRoute: {
          providerId: "openrouter",
          modelId: "qwen/qwen3-coder",
          routeId: "openrouter",
        },
        parallel: {
          maxConcurrency: 2,
          planEstimate: null,
          workerEstimate: 0.015,
          reviewEstimate: 0.02,
          workerCosts: new Map<string, number | null | undefined>([
            ["antigravity-cli::gemini-4-neon-high", null],
            ["openrouter::qwen/qwen3-coder", 0.03],
            ["deepseek::deepseek-flash", 0.015],
          ]),
          codingWorkerPool: [
            {
              providerId: "antigravity-cli",
              modelId: "gemini-4-neon-high",
              routeId: "antigravity-cli",
            },
            {
              providerId: "openrouter",
              modelId: "qwen/qwen3-coder",
              routeId: "openrouter",
            },
          ],
          runRoutedWorker: async (step, pkg, attempt) => {
            if (step.route?.providerId === "antigravity-cli") {
              // $0 CLI produces no Git changes, handing off to paid fallback.
              return {
                providerId: "antigravity-cli",
                modelId: "gemini-4-neon-high",
                changedFiles: [],
                summary: "No changes",
                actualSpendUsd: 0,
              };
            }
            observedStageLimitUsd = attempt.spendGuard?.stageLimitUsd;
            writeFileSync(
              join(pkg.context.worktreePath, "src/math.ts"),
              "export const add = (a: number, b: number) => a + b + 0;\n",
              "utf8",
            );
            return {
              providerId: "openrouter",
              modelId: "qwen/qwen3-coder",
              changedFiles: ["src/math.ts"],
              summary: "Paid fallback succeeded",
              actualSpendUsd: 0.02,
            };
          },
        },
        planSteps: async () => ({
          steps: [
            {
              id: "step-1",
              title: "Update math",
              description: "Edit src/math.ts",
              targetFiles: ["src/math.ts"],
            },
          ],
        }),
        runLocalWorker: async () => {
          throw new Error("Expected parallel.runRoutedWorker");
        },
        runVerifier: async () => ({
          passed: true,
          checks: [
            { command: "check", passed: true, exitCode: 0, durationMs: 1 },
          ],
          diffPresent: true,
          summary: "passed",
        }),
        runArchitectReview: async () => ({
          approved: true,
          feedback: "Clean.",
          actualSpendUsd: 0.01,
        }),
      });
      assert.equal(out.state.status, "awaiting_merge_approval");
      // raw = (0 + 0.03*1 + 0.03*1) * 3 = 0.18; ceiling = (1 * 0.45) / 2 = 0.225 -> 0.18.
      assert.ok(
        observedStageLimitUsd !== undefined &&
          Math.abs(observedStageLimitUsd - 0.18) < 1e-6,
        `Expected stageLimitUsd ~0.18, got ${observedStageLimitUsd}`,
      );
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // (b) When runStep exhausts fallback candidates with ModelRequestBudgetExceededError,
  // errorMessage preserves both lastErrorMessage and the budget-stop detail.
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-budget-msg-detail-"));
    const persistenceFile = join(stateDir, "parallel.json");
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: createInMemoryParallelAdapter(),
        goalRunAdapter: new JsonFileParallelRunPersistenceV1(
          persistenceFile,
        ) as never,
      });
      const res = await runtime.runParallelCampaign({
        goalRunId: "goal-budget-stop-error-detail",
        repoPath,
        goal: "Verify budget stop preserves earlier error",
        workspaceId: "ws-budget-detail",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 1,
        maxCloudEscalations: 1,
        codingWorkerPool: [
          {
            providerId: "claude-cli",
            modelId: "sonnet",
            routeId: "claude-cli",
          },
          {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            routeId: "deepseek",
          },
        ],
        escalationRoute: {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          routeId: "deepseek",
        },
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        estimateIntegrationSpendUsd: null,
        planSteps: async () => ({
          steps: [
            {
              id: "step-1",
              title: "Edit math",
              description: "Edit src/math.ts",
              targetFiles: ["src/math.ts"],
              route: {
                providerId: "claude-cli",
                modelId: "sonnet",
                routeId: "claude-cli",
              },
            },
          ],
        }),
        runRoutedWorker: async (_step, _pkg, attempt) => {
          if (attempt.stage === "local_worker") {
            return {
              providerId: "claude-cli",
              modelId: "sonnet",
              changedFiles: [],
              summary: "No changes",
              actualSpendUsd: 0,
            };
          }
          throw new ModelRequestBudgetExceededError(
            "Stage spend limit of $0.0000 exceeded.",
          );
        },
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runVerifier: async () => ({
          passed: true,
          checks: [],
          diffPresent: false,
          summary: "",
        }),
        requestMergeApproval: async () => ({ approved: false }),
        executeMerge: async () => {
          throw new Error("Should fail before merge");
        },
      });
      assert.equal(res.status, "failed");
      const stepError = res.steps[0]?.lastError ?? "";
      assert.match(stepError, /The worker made no Git changes\./u);
      assert.match(
        stepError,
        /Repair\/escalation stopped: Stage spend limit of \$0\.0000 exceeded\./u,
      );
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }
});

test("runParallelCampaign prefers native non-CLI APIs over CLIs on no_git_changes, recovers across repeated no_git_changes in cloud_escalation, and never cycles back to failed routes", async () => {
  // (a) CLI-to-native-API preference: even when another CLI appears ahead of
  // a native API route in escalationRoute / codingWorkerPool, no_git_changes on
  // a CLI route picks the distinct non-CLI native API route first.
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-cli-to-api-pref-"));
    const persistenceFile = join(stateDir, "parallel.json");
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: createInMemoryParallelAdapter(),
        goalRunAdapter: new JsonFileParallelRunPersistenceV1(
          persistenceFile,
        ) as never,
      });
      const routesTried: string[] = [];
      const res = await runtime.runParallelCampaign({
        goalRunId: "goal-cli-to-api-preference",
        repoPath,
        goal: "Recover CLI no_git_changes onto native API route",
        workspaceId: "ws-cli-to-api",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 1,
        maxCloudEscalations: 2,
        codingWorkerPool: [
          {
            providerId: "codex-cli",
            modelId: "gpt-6.2-astra",
            routeId: "codex-cli",
            engineId: "codex-cli",
          },
          {
            providerId: "claude-cli",
            modelId: "sonnet",
            routeId: "claude-cli",
            engineId: "claude-cli",
          },
          {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            routeId: "deepseek",
          },
        ],
        escalationRoute: {
          providerId: "claude-cli",
          modelId: "sonnet",
          routeId: "claude-cli",
          engineId: "claude-cli",
        },
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        estimateIntegrationSpendUsd: null,
        planSteps: async () => ({
          steps: [
            {
              id: "step-1",
              title: "Edit math",
              description: "Edit src/math.ts",
              targetFiles: ["src/math.ts"],
              route: {
                providerId: "codex-cli",
                modelId: "gpt-6.2-astra",
                routeId: "codex-cli",
                engineId: "codex-cli",
              },
            },
          ],
        }),
        runRoutedWorker: async (step, pkg) => {
          routesTried.push(
            `${step.route?.providerId ?? "none"}::${step.route?.modelId ?? "none"}`,
          );
          if (step.route?.providerId === "codex-cli") {
            return {
              providerId: "codex-cli",
              modelId: "gpt-6.2-astra",
              changedFiles: [],
              summary: "CLI returned without edits",
              actualSpendUsd: 0,
            };
          }
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a + b + 0;\n",
            "utf8",
          );
          return {
            providerId: step.route?.providerId ?? "deepseek",
            modelId: step.route?.modelId ?? "deepseek-flash",
            changedFiles: ["src/math.ts"],
            summary: "Native API applied fix",
            actualSpendUsd: 0.002,
          };
        },
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runVerifier: async () => ({
          passed: true,
          checks: [
            { command: "unit-check", passed: true, exitCode: 0, durationMs: 1 },
          ],
          diffPresent: true,
          summary: "passed",
        }),
        runArchitectReview: async () => ({
          approved: true,
          feedback: "Clean.",
          actualSpendUsd: 0.001,
        }),
        requestMergeApproval: async () => ({ approved: false }),
        executeMerge: async () => {
          throw new Error("Should stop at awaiting_merge_approval");
        },
      });
      assert.equal(res.status, "awaiting_merge_approval");
      assert.deepEqual(routesTried, [
        "codex-cli::gpt-6.2-astra",
        "deepseek::deepseek-flash",
      ]);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // (b) Multi-route recovery when no_git_changes repeats even after entering
  // cloud_escalation, plus strict non-cycling exhaustion when all routes fail.
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-multi-nochange-"));
    const persistenceFile = join(stateDir, "parallel.json");
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: createInMemoryParallelAdapter(),
        goalRunAdapter: new JsonFileParallelRunPersistenceV1(
          persistenceFile,
        ) as never,
      });
      const routesTried: string[] = [];
      const stagesTried: string[] = [];
      const res = await runtime.runParallelCampaign({
        goalRunId: "goal-multi-route-no-git-changes",
        repoPath,
        goal: "Recover across multiple routes on repeated no_git_changes",
        workspaceId: "ws-multi-nochange",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 1,
        maxCloudEscalations: 2,
        codingWorkerPool: [
          {
            providerId: "codex-cli",
            modelId: "gpt-6.2-astra",
            routeId: "codex-cli",
            engineId: "codex-cli",
          },
          {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            routeId: "deepseek",
          },
          {
            providerId: "openrouter",
            modelId: "qwen/qwen3-coder",
            routeId: "openrouter",
          },
        ],
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        estimateIntegrationSpendUsd: null,
        planSteps: async () => ({
          steps: [
            {
              id: "step-1",
              title: "Edit math",
              description: "Edit src/math.ts",
              targetFiles: ["src/math.ts"],
              route: {
                providerId: "codex-cli",
                modelId: "gpt-6.2-astra",
                routeId: "codex-cli",
                engineId: "codex-cli",
              },
            },
          ],
        }),
        runRoutedWorker: async (step, pkg, attempt) => {
          routesTried.push(
            `${step.route?.providerId ?? "none"}::${step.route?.modelId ?? "none"}`,
          );
          stagesTried.push(attempt.stage);
          if (
            step.route?.providerId === "codex-cli" ||
            step.route?.providerId === "deepseek"
          ) {
            return {
              providerId: step.route.providerId,
              modelId: step.route.modelId,
              changedFiles: [],
              summary: "No changes",
              actualSpendUsd: 0.001,
            };
          }
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a + b + 0;\n",
            "utf8",
          );
          return {
            providerId: step.route?.providerId ?? "openrouter",
            modelId: step.route?.modelId ?? "qwen/qwen3-coder",
            changedFiles: ["src/math.ts"],
            summary: "Third route succeeded",
            actualSpendUsd: 0.002,
          };
        },
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runVerifier: async () => ({
          passed: true,
          checks: [
            { command: "unit-check", passed: true, exitCode: 0, durationMs: 1 },
          ],
          diffPresent: true,
          summary: "passed",
        }),
        runArchitectReview: async () => ({
          approved: true,
          feedback: "Clean.",
          actualSpendUsd: 0.001,
        }),
        requestMergeApproval: async () => ({ approved: false }),
        executeMerge: async () => {
          throw new Error("Should stop at awaiting_merge_approval");
        },
      });
      assert.equal(res.status, "awaiting_merge_approval");
      assert.deepEqual(routesTried, [
        "codex-cli::gpt-6.2-astra",
        "deepseek::deepseek-flash",
        "openrouter::qwen/qwen3-coder",
      ]);
      assert.deepEqual(stagesTried, [
        "local_worker",
        "cloud_escalation",
        "cloud_escalation",
      ]);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // (c) Even when iteration headroom remains, once every distinct route has
  // failed on no_git_changes, fallback never cycles back onto a failed route.
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-no-cycle-nochange-"));
    const persistenceFile = join(stateDir, "parallel.json");
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: createInMemoryParallelAdapter(),
        goalRunAdapter: new JsonFileParallelRunPersistenceV1(
          persistenceFile,
        ) as never,
      });
      const routesTried: string[] = [];
      const res = await runtime.runParallelCampaign({
        goalRunId: "goal-no-cycle-no-git-changes",
        repoPath,
        goal: "Fail cleanly without cycling when all routes make no changes",
        workspaceId: "ws-no-cycle-nochange",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 2,
        maxCloudEscalations: 2,
        codingWorkerPool: [
          {
            providerId: "codex-cli",
            modelId: "gpt-6.2-astra",
            routeId: "codex-cli",
            engineId: "codex-cli",
          },
          {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            routeId: "deepseek",
          },
        ],
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        estimateIntegrationSpendUsd: null,
        planSteps: async () => ({
          steps: [
            {
              id: "step-1",
              title: "Edit math",
              description: "Edit src/math.ts",
              targetFiles: ["src/math.ts"],
              route: {
                providerId: "codex-cli",
                modelId: "gpt-6.2-astra",
                routeId: "codex-cli",
                engineId: "codex-cli",
              },
            },
          ],
        }),
        runRoutedWorker: async (step) => {
          routesTried.push(
            `${step.route?.providerId ?? "none"}::${step.route?.modelId ?? "none"}`,
          );
          return {
            providerId: step.route?.providerId ?? "unknown",
            modelId: step.route?.modelId ?? "unknown",
            changedFiles: [],
            summary: "No changes",
            actualSpendUsd: 0.001,
          };
        },
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runVerifier: async () => ({
          passed: true,
          checks: [],
          diffPresent: false,
          summary: "",
        }),
        requestMergeApproval: async () => ({ approved: false }),
        executeMerge: async () => {
          throw new Error("Should fail before merge");
        },
      });
      assert.equal(res.status, "failed");
      assert.deepEqual(routesTried, [
        "codex-cli::gpt-6.2-astra",
        "deepseek::deepseek-flash",
      ]);
      assert.match(
        res.steps[0]?.lastError ?? "",
        /The worker made no Git changes\./u,
      );
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }
});

test("runParallelCampaign escalates non-CLI worker to non-CLI architectRoute ahead of CLI/pool routes and advances past repeated sameSignature failures in cloud_escalation without cycling", async () => {
  // (a) Even when initial step.route is a non-CLI route and codingWorkerPool
  // contains a CLI route ahead of another non-CLI route, escalation picks
  // non-CLI architectRoute ahead of CLI/lower-priority pool routes. And
  // repeated identical verification failures inside cloud_escalation continue
  // to advance across untried distinct escalation routes up to maxCloudEscalations.
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-arch-esc-multi-"));
    const persistenceFile = join(stateDir, "parallel.json");
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: createInMemoryParallelAdapter(),
        goalRunAdapter: new JsonFileParallelRunPersistenceV1(
          persistenceFile,
        ) as never,
      });
      const routesTried: string[] = [];
      const stagesTried: string[] = [];
      const res = await runtime.runParallelCampaign({
        goalRunId: "goal-noncli-architect-esc-multi",
        repoPath,
        goal: "Escalate from non-CLI worker to architectRoute then pool without CLI Detour",
        workspaceId: "ws-arch-esc-multi",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 0,
        maxCloudEscalations: 2,
        owner: {
          workerRoute: {
            providerId: "openrouter",
            modelId: "qwen/qwen3-coder-next",
            routeId: "openrouter",
          },
          architectRoute: {
            providerId: "deepseek",
            modelId: "deepseek-v4-pro",
            routeId: "deepseek",
          },
        },
        codingWorkerPool: [
          {
            providerId: "claude-cli",
            modelId: "sonnet",
            routeId: "claude-cli",
            engineId: "claude-cli",
          },
          {
            providerId: "openrouter",
            modelId: "qwen/qwen3-coder-next",
            routeId: "openrouter",
          },
          {
            providerId: "anthropic",
            modelId: "claude-sonnet-4.6",
            routeId: "anthropic",
          },
        ],
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        estimateIntegrationSpendUsd: null,
        planSteps: async () => ({
          steps: [
            {
              id: "step-1",
              title: "Edit math",
              description: "Edit src/math.ts",
              targetFiles: ["src/math.ts"],
              route: {
                providerId: "openrouter",
                modelId: "qwen/qwen3-coder-next",
                routeId: "openrouter",
              },
            },
          ],
        }),
        runRoutedWorker: async (step, pkg, attempt) => {
          routesTried.push(
            `${step.route?.providerId ?? "none"}::${step.route?.modelId ?? "none"}`,
          );
          stagesTried.push(attempt.stage);
          const body =
            step.route?.providerId === "anthropic"
              ? "export const add = (a: number, b: number) => a + b + 0;\n"
              : "export const add = (a: number, b: number) => a - b;\n";
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            body,
            "utf8",
          );
          return {
            providerId: step.route?.providerId ?? "unknown",
            modelId: step.route?.modelId ?? "unknown",
            changedFiles: ["src/math.ts"],
            summary:
              step.route?.providerId === "anthropic"
                ? "Fixed add implementation"
                : "Incorrect subtraction",
            actualSpendUsd: 0.002,
          };
        },
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runVerifier: async (pkg) => {
          const content = readFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "utf8",
          );
          const ok = content.includes("a + b");
          return {
            passed: ok,
            checks: [
              {
                command: "unit-check",
                passed: ok,
                exitCode: ok ? 0 : 1,
                durationMs: 2,
                ...(ok ? {} : { errorMessage: "expected a + b" }),
              },
            ],
            diffPresent: true,
            summary: ok ? "1/1 check passed" : "expected a + b",
            ...(ok ? {} : { failureDiagnostics: "expected a + b" }),
          };
        },
        runArchitectReview: async () => ({
          approved: true,
          feedback: "Clean.",
          actualSpendUsd: 0.001,
        }),
        requestMergeApproval: async () => ({ approved: false }),
        executeMerge: async () => {
          throw new Error("Should stop at awaiting_merge_approval");
        },
      });
      assert.equal(res.status, "awaiting_merge_approval");
      assert.deepEqual(routesTried, [
        "openrouter::qwen/qwen3-coder-next",
        "deepseek::deepseek-v4-pro",
        "anthropic::claude-sonnet-4.6",
      ]);
      assert.deepEqual(stagesTried, [
        "local_worker",
        "cloud_escalation",
        "cloud_escalation",
      ]);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // (b) When all distinct untried routes fail with the same verification
  // signature even while maxCloudEscalations headroom remains, stops cleanly
  // without cycling back onto any failed route.
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-samesig-exhaust-"));
    const persistenceFile = join(stateDir, "parallel.json");
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: createInMemoryParallelAdapter(),
        goalRunAdapter: new JsonFileParallelRunPersistenceV1(
          persistenceFile,
        ) as never,
      });
      const routesTried: string[] = [];
      const res = await runtime.runParallelCampaign({
        goalRunId: "goal-same-signature-exhausted-no-cycle",
        repoPath,
        goal: "Stop cleanly after exhausting distinct escalation routes on identical failure",
        workspaceId: "ws-samesig-exhaust",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 0,
        maxCloudEscalations: 5,
        owner: {
          workerRoute: {
            providerId: "openrouter",
            modelId: "qwen/qwen3-coder-next",
            routeId: "openrouter",
          },
          architectRoute: {
            providerId: "deepseek",
            modelId: "deepseek-v4-pro",
            routeId: "deepseek",
          },
        },
        codingWorkerPool: [
          {
            providerId: "openrouter",
            modelId: "qwen/qwen3-coder-next",
            routeId: "openrouter",
          },
          {
            providerId: "anthropic",
            modelId: "claude-sonnet-4.6",
            routeId: "anthropic",
          },
        ],
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        estimateIntegrationSpendUsd: null,
        planSteps: async () => ({
          steps: [
            {
              id: "step-1",
              title: "Edit math",
              description: "Edit src/math.ts",
              targetFiles: ["src/math.ts"],
              route: {
                providerId: "openrouter",
                modelId: "qwen/qwen3-coder-next",
                routeId: "openrouter",
              },
            },
          ],
        }),
        runRoutedWorker: async (step, pkg, attempt) => {
          routesTried.push(
            `${step.route?.providerId ?? "none"}::${step.route?.modelId ?? "none"}`,
          );
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            `export const add = (a: number, b: number) => a - b; // ${attempt.attemptNumber}\n`,
            "utf8",
          );
          return {
            providerId: step.route?.providerId ?? "unknown",
            modelId: step.route?.modelId ?? "unknown",
            changedFiles: ["src/math.ts"],
            summary: "Still wrong",
            actualSpendUsd: 0.001,
          };
        },
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runVerifier: async () => ({
          passed: false,
          checks: [
            {
              command: "unit-check",
              passed: false,
              exitCode: 1,
              durationMs: 2,
              errorMessage: "expected a + b",
            },
          ],
          diffPresent: true,
          summary: "expected a + b",
          failureDiagnostics: "expected a + b",
        }),
        requestMergeApproval: async () => ({ approved: false }),
        executeMerge: async () => {
          throw new Error("Should fail before merge");
        },
      });
      assert.equal(res.status, "failed");
      assert.deepEqual(routesTried, [
        "openrouter::qwen/qwen3-coder-next",
        "deepseek::deepseek-v4-pro",
        "anthropic::claude-sonnet-4.6",
      ]);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }
});

test("runParallelCampaign falls back on DEFAULT_CHAT_ERROR to non-CLI architectRoute while failing closed on Daily enforced spend limit", async () => {
  // (a) Generic DEFAULT_CHAT_ERROR falls back to the next distinct non-CLI
  // route (preferring architectRoute ahead of CLI/pool routes) and passes.
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-default-chat-err-"));
    const persistenceFile = join(stateDir, "parallel.json");
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: createInMemoryParallelAdapter(),
        goalRunAdapter: new JsonFileParallelRunPersistenceV1(
          persistenceFile,
        ) as never,
      });
      const routesTried: string[] = [];
      const res = await runtime.runParallelCampaign({
        goalRunId: "goal-default-chat-error-fallback",
        repoPath,
        goal: "Recover cleanly when worker hits DEFAULT_CHAT_ERROR",
        workspaceId: "ws-default-chat-err",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 0,
        maxCloudEscalations: 1,
        owner: {
          workerRoute: {
            providerId: "openrouter",
            modelId: "qwen/qwen3-coder",
            routeId: "openrouter",
          },
          architectRoute: {
            providerId: "deepseek",
            modelId: "deepseek-v4-pro",
            routeId: "deepseek",
          },
        },
        codingWorkerPool: [
          {
            providerId: "claude-cli",
            modelId: "sonnet",
            routeId: "claude-cli",
            engineId: "claude-cli",
          },
          {
            providerId: "openrouter",
            modelId: "qwen/qwen3-coder",
            routeId: "openrouter",
          },
        ],
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        estimateIntegrationSpendUsd: null,
        planSteps: async () => ({
          steps: [
            {
              id: "step-1",
              title: "Edit math",
              description: "Edit src/math.ts",
              targetFiles: ["src/math.ts"],
              route: {
                providerId: "openrouter",
                modelId: "qwen/qwen3-coder",
                routeId: "openrouter",
              },
            },
          ],
        }),
        runRoutedWorker: async (step, pkg) => {
          routesTried.push(
            `${step.route?.providerId ?? "none"}::${step.route?.modelId ?? "none"}`,
          );
          if (step.route?.providerId === "openrouter") {
            throw new Error(
              "Teyrin could not complete this request. Check the selected route and try again.",
            );
          }
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a + b + 0;\n",
            "utf8",
          );
          return {
            providerId: step.route?.providerId ?? "deepseek",
            modelId: step.route?.modelId ?? "deepseek-v4-pro",
            changedFiles: ["src/math.ts"],
            summary: "Recovered via architectRoute after DEFAULT_CHAT_ERROR",
            actualSpendUsd: 0.002,
          };
        },
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runVerifier: async () => ({
          passed: true,
          checks: [
            { command: "unit-check", passed: true, exitCode: 0, durationMs: 1 },
          ],
          diffPresent: true,
          summary: "passed",
        }),
        runArchitectReview: async () => ({
          approved: true,
          feedback: "Clean.",
          actualSpendUsd: 0.001,
        }),
        requestMergeApproval: async () => ({ approved: false }),
        executeMerge: async () => {
          throw new Error("Should stop at awaiting_merge_approval");
        },
      });
      assert.equal(res.status, "awaiting_merge_approval");
      assert.deepEqual(routesTried, [
        "openrouter::qwen/qwen3-coder",
        "deepseek::deepseek-v4-pro",
      ]);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // (b) "Daily enforced Teyrin spend limit" MUST fail closed immediately
  // without falling back to other routes.
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-daily-enforced-fc-"));
    const persistenceFile = join(stateDir, "parallel.json");
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: createInMemoryParallelAdapter(),
        goalRunAdapter: new JsonFileParallelRunPersistenceV1(
          persistenceFile,
        ) as never,
      });
      const routesTried: string[] = [];
      const res = await runtime.runParallelCampaign({
        goalRunId: "goal-daily-enforced-fail-closed",
        repoPath,
        goal: "Fail closed on Daily enforced Teyrin spend limit",
        workspaceId: "ws-daily-enforced",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 1,
        maxCloudEscalations: 2,
        owner: {
          workerRoute: {
            providerId: "openrouter",
            modelId: "qwen/qwen3-coder",
            routeId: "openrouter",
          },
          architectRoute: {
            providerId: "deepseek",
            modelId: "deepseek-v4-pro",
            routeId: "deepseek",
          },
        },
        codingWorkerPool: [
          {
            providerId: "openrouter",
            modelId: "qwen/qwen3-coder",
            routeId: "openrouter",
          },
          {
            providerId: "anthropic",
            modelId: "claude-sonnet-4.6",
            routeId: "anthropic",
          },
        ],
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        estimateIntegrationSpendUsd: null,
        planSteps: async () => ({
          steps: [
            {
              id: "step-1",
              title: "Edit math",
              description: "Edit src/math.ts",
              targetFiles: ["src/math.ts"],
              route: {
                providerId: "openrouter",
                modelId: "qwen/qwen3-coder",
                routeId: "openrouter",
              },
            },
          ],
        }),
        runRoutedWorker: async (step) => {
          routesTried.push(
            `${step.route?.providerId ?? "none"}::${step.route?.modelId ?? "none"}`,
          );
          throw new Error("Daily enforced Teyrin spend limit ($5.00) reached.");
        },
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runVerifier: async () => ({
          passed: true,
          checks: [],
          diffPresent: false,
          summary: "",
        }),
        requestMergeApproval: async () => ({ approved: false }),
        executeMerge: async () => {
          throw new Error("Should fail before merge");
        },
      });
      assert.equal(res.status, "failed");
      assert.deepEqual(routesTried, ["openrouter::qwen/qwen3-coder"]);
      assert.match(
        res.steps[0]?.lastError ?? "",
        /Daily enforced Teyrin spend limit/u,
      );
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }
});

test("runIntegrationRepairPass tries Candidate 2 with fresh verification diagnostics when Candidate 1 commit still fails checks, bounded at 2 candidates", async () => {
  // (a) Candidate 1 commits an incomplete fix whose integration check fails;
  // Candidate 2 runs with Candidate 1's updated failure diagnostics (cleanly
  // without nesting) and passes.
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-int-repair-cand2-"));
    const persistenceFile = join(stateDir, "parallel.json");
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: createInMemoryParallelAdapter(),
        goalRunAdapter: new JsonFileParallelRunPersistenceV1(
          persistenceFile,
        ) as never,
      });
      const repairCalls: Array<{
        route: string;
        failureDiagnostics: string | undefined;
        description: string;
      }> = [];
      let verifyCall = 0;
      const res = await runtime.runParallelCampaign({
        goalRunId: "goal-integration-repair-cand2-success",
        repoPath,
        goal: "Ensure Candidate 2 repairs failed integration verification after Candidate 1",
        workspaceId: "ws-int-repair-cand2",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 1,
        maxCloudEscalations: 1,
        owner: {
          workerRoute: {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            routeId: "deepseek",
          },
          architectRoute: {
            providerId: "deepseek",
            modelId: "deepseek-v4-pro",
            routeId: "deepseek",
          },
        },
        codingWorkerPool: [
          {
            providerId: "claude-cli",
            modelId: "sonnet",
            routeId: "claude-cli",
            engineId: "claude-cli",
          },
          {
            providerId: "anthropic",
            modelId: "claude-sonnet-4.6",
            routeId: "anthropic",
          },
          {
            providerId: "openrouter",
            modelId: "qwen/qwen3-coder",
            routeId: "openrouter",
          },
        ],
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        estimateIntegrationSpendUsd: null,
        planSteps: async () => ({
          steps: [
            {
              id: "step-1",
              title: "Edit math",
              description: "Edit src/math.ts",
              targetFiles: ["src/math.ts"],
              route: {
                providerId: "deepseek",
                modelId: "deepseek-flash",
                routeId: "deepseek",
              },
            },
          ],
        }),
        runRoutedWorker: async (step, pkg, attempt) => {
          if (step.id === "integration-repair") {
            repairCalls.push({
              route: `${step.route?.providerId ?? "none"}::${step.route?.modelId ?? "none"}`,
              failureDiagnostics: attempt.failureDiagnostics,
              description: step.description,
            });
            if (step.route?.providerId === "deepseek") {
              writeFileSync(
                join(pkg.context.worktreePath, "src/math.ts"),
                "export const add = (a: number, b: number) => a + b;\n// cand-1 incomplete\n",
                "utf8",
              );
            } else {
              writeFileSync(
                join(pkg.context.worktreePath, "src/math.ts"),
                "export const add = (a: number, b: number) => a + b;\n// FIXED_INTEGRATION\n",
                "utf8",
              );
            }
            return {
              providerId: step.route?.providerId ?? "unknown",
              modelId: step.route?.modelId ?? "unknown",
              changedFiles: ["src/math.ts"],
              summary: "Integration repair edit",
              actualSpendUsd: 0.002,
            };
          }
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a + b + 0;\n",
            "utf8",
          );
          return {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            changedFiles: ["src/math.ts"],
            summary: "Step complete",
            actualSpendUsd: 0.001,
          };
        },
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runVerifier: async (pkg) => {
          verifyCall += 1;
          if (verifyCall === 1) {
            return {
              passed: true,
              checks: [
                {
                  command: "unit-check",
                  passed: true,
                  exitCode: 0,
                  durationMs: 1,
                },
              ],
              diffPresent: true,
              summary: "step ok",
            };
          }
          const content = readFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "utf8",
          );
          if (content.includes("FIXED_INTEGRATION")) {
            return {
              passed: true,
              checks: [
                {
                  command: "npm test",
                  passed: true,
                  exitCode: 0,
                  durationMs: 2,
                },
              ],
              diffPresent: true,
              summary: "integration passed",
            };
          }
          const diag = content.includes("cand-1 incomplete")
            ? "Integration err v2 after cand-1"
            : "Integration err v1 initial";
          return {
            passed: false,
            checks: [
              {
                command: "npm test",
                passed: false,
                exitCode: 1,
                durationMs: 2,
                errorMessage: diag,
              },
            ],
            diffPresent: true,
            summary: diag,
            failureDiagnostics: diag,
          };
        },
        runArchitectReview: async () => ({
          approved: true,
          feedback: "Clean.",
          actualSpendUsd: 0.001,
        }),
        requestMergeApproval: async () => ({ approved: false }),
        executeMerge: async () => {
          throw new Error("Should stop at awaiting_merge_approval");
        },
      });
      assert.equal(res.status, "awaiting_merge_approval");
      assert.deepEqual(
        repairCalls.map((c) => c.route),
        ["deepseek::deepseek-v4-pro", "anthropic::claude-sonnet-4.6"],
      );
      assert.equal(
        repairCalls[0]?.failureDiagnostics,
        "Integration err v1 initial",
      );
      assert.equal(
        repairCalls[1]?.failureDiagnostics,
        "Integration err v2 after cand-1",
      );
      // Clean non-nested base description prefix on Candidate 2:
      assert.equal(
        repairCalls[1]?.description.includes("Integration err v1 initial"),
        false,
      );
      assert.equal(
        repairCalls[1]?.description.includes("Integration err v2 after cand-1"),
        true,
      );
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // (b) When both Candidate 1 and Candidate 2 fail integration checks, repair
  // stops cleanly after 2 executed candidates without trying a 3rd candidate.
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-int-repair-cap2-"));
    const persistenceFile = join(stateDir, "parallel.json");
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: createInMemoryParallelAdapter(),
        goalRunAdapter: new JsonFileParallelRunPersistenceV1(
          persistenceFile,
        ) as never,
      });
      const repairRoutes: string[] = [];
      let verifyCall = 0;
      const res = await runtime.runParallelCampaign({
        goalRunId: "goal-integration-repair-bounded-2",
        repoPath,
        goal: "Stop cleanly after 2 executed integration repair candidates",
        workspaceId: "ws-int-repair-cap2",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 1,
        maxCloudEscalations: 1,
        owner: {
          workerRoute: {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            routeId: "deepseek",
          },
          architectRoute: {
            providerId: "deepseek",
            modelId: "deepseek-v4-pro",
            routeId: "deepseek",
          },
        },
        codingWorkerPool: [
          {
            providerId: "anthropic",
            modelId: "claude-sonnet-4.6",
            routeId: "anthropic",
          },
          {
            providerId: "openrouter",
            modelId: "qwen/qwen3-coder",
            routeId: "openrouter",
          },
        ],
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        estimateIntegrationSpendUsd: null,
        planSteps: async () => ({
          steps: [
            {
              id: "step-1",
              title: "Edit math",
              description: "Edit src/math.ts",
              targetFiles: ["src/math.ts"],
              route: {
                providerId: "deepseek",
                modelId: "deepseek-flash",
                routeId: "deepseek",
              },
            },
          ],
        }),
        runRoutedWorker: async (step, pkg) => {
          if (step.id === "integration-repair") {
            const route = `${step.route?.providerId ?? "none"}::${step.route?.modelId ?? "none"}`;
            repairRoutes.push(route);
            writeFileSync(
              join(pkg.context.worktreePath, "src/math.ts"),
              `export const add = (a: number, b: number) => a + b;\n// ${route}\n`,
              "utf8",
            );
            return {
              providerId: step.route?.providerId ?? "unknown",
              modelId: step.route?.modelId ?? "unknown",
              changedFiles: ["src/math.ts"],
              summary: `Attempt by ${route}`,
              actualSpendUsd: 0.001,
            };
          }
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a + b + 0;\n",
            "utf8",
          );
          return {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            changedFiles: ["src/math.ts"],
            summary: "Step complete",
            actualSpendUsd: 0.001,
          };
        },
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runVerifier: async () => {
          verifyCall += 1;
          if (verifyCall === 1) {
            return {
              passed: true,
              checks: [
                {
                  command: "unit-check",
                  passed: true,
                  exitCode: 0,
                  durationMs: 1,
                },
              ],
              diffPresent: true,
              summary: "step ok",
            };
          }
          return {
            passed: false,
            checks: [
              {
                command: "npm test",
                passed: false,
                exitCode: 1,
                durationMs: 2,
                errorMessage: "Still failing",
              },
            ],
            diffPresent: true,
            summary: "Still failing",
            failureDiagnostics: "Still failing",
          };
        },
        requestMergeApproval: async () => ({ approved: false }),
        executeMerge: async () => {
          throw new Error("Should fail before merge");
        },
      });
      assert.equal(res.status, "failed");
      assert.deepEqual(repairRoutes, [
        "deepseek::deepseek-v4-pro",
        "anthropic::claude-sonnet-4.6",
      ]);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }
});

test("runIntegrationRepairPass separates trusted repairPkg intent from untrusted failureDiagnostics on Architect rejection", async () => {
  {
    const { repoPath, hostGit } = createFixtureRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "teyrin-repair-pkg-trust-"));
    const persistenceFile = join(stateDir, "parallel.json");
    try {
      const runtime = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: createInMemoryParallelAdapter(),
        goalRunAdapter: new JsonFileParallelRunPersistenceV1(
          persistenceFile,
        ) as never,
      });
      const overallGoal =
        "Implement RFC-4180 CSV quote parser with preserved whitespace";
      const rawArchitectFeedback =
        "Reject — UNTRUSTED_SENTINEL_DIAGNOSTIC src/math.ts misses sub export";
      let capturedRepairPkg:
        | {
            goal: string;
            summary: string | undefined;
            failureDiagnostics: string | undefined;
          }
        | undefined;
      let reviewCall = 0;

      const res = await runtime.runParallelCampaign({
        goalRunId: "goal-repair-pkg-trust-boundary",
        repoPath,
        goal: overallGoal,
        workspaceId: "ws-repair-pkg-trust",
        baseBranch: "main",
        classification: "internal",
        maxSpendUsd: 1,
        maxLocalRepairAttempts: 1,
        maxCloudEscalations: 1,
        owner: {
          workerRoute: {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            routeId: "deepseek",
          },
          architectRoute: {
            providerId: "deepseek",
            modelId: "deepseek-v4-pro",
            routeId: "deepseek",
          },
        },
        codingWorkerPool: [
          {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            routeId: "deepseek",
          },
        ],
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        estimateIntegrationSpendUsd: null,
        planSteps: async () => ({
          steps: [
            {
              id: "step-impl",
              title: "Implement helper",
              description: "Implement math helper",
              targetFiles: ["src/math.ts"],
              route: {
                providerId: "deepseek",
                modelId: "deepseek-flash",
                routeId: "deepseek",
              },
            },
          ],
        }),
        runRoutedWorker: async (step, pkg, attempt) => {
          if (step.id === "integration-repair") {
            capturedRepairPkg = {
              goal: pkg.intent.goal,
              summary: pkg.intent.summary,
              failureDiagnostics: attempt.failureDiagnostics,
            };
            writeFileSync(
              join(pkg.context.worktreePath, "src/math.ts"),
              "export const add = (a: number, b: number) => a + b + 0;\nexport const sub = (a: number, b: number) => a - b;\n",
              "utf8",
            );
            return {
              providerId: step.route?.providerId ?? "deepseek",
              modelId: step.route?.modelId ?? "deepseek-v4-pro",
              changedFiles: ["src/math.ts"],
              summary: "Addressed architect feedback",
              actualSpendUsd: 0.002,
            };
          }
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a + b + 0;\n",
            "utf8",
          );
          return {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            changedFiles: ["src/math.ts"],
            summary: "Implemented add",
            actualSpendUsd: 0.001,
          };
        },
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runVerifier: async () => ({
          passed: true,
          checks: [
            { command: "npm test", passed: true, exitCode: 0, durationMs: 1 },
          ],
          diffPresent: true,
          summary: "passed",
        }),
        runArchitectReview: async () => {
          reviewCall += 1;
          if (reviewCall === 1) {
            return {
              approved: false,
              feedback: rawArchitectFeedback,
              actualSpendUsd: 0.001,
            };
          }
          return {
            approved: true,
            feedback: "Looks good now.",
            actualSpendUsd: 0.001,
          };
        },
        requestMergeApproval: async () => ({ approved: false }),
        executeMerge: async () => {
          throw new Error("Should stop at awaiting_merge_approval");
        },
      });
      assert.equal(res.status, "awaiting_merge_approval");
      assert.equal(reviewCall, 2);
      assert.ok(capturedRepairPkg, "Expected repairPkg to be passed to worker");
      assert.match(capturedRepairPkg.goal, /Address architect feedback for:/u);
      assert.match(
        capturedRepairPkg.goal,
        /Address the Architect review feedback directly in this integration worktree/u,
      );
      assert.equal(
        capturedRepairPkg.goal.includes("UNTRUSTED_SENTINEL_DIAGNOSTIC"),
        false,
        "Untrusted Architect feedback must never enter repairPkg.intent.goal (turns[0])",
      );
      assert.match(capturedRepairPkg.summary ?? "", /Overall owner goal:/u);
      assert.equal(capturedRepairPkg.summary?.includes(overallGoal), true);
      assert.equal(
        capturedRepairPkg.failureDiagnostics?.includes(
          "UNTRUSTED_SENTINEL_DIAGNOSTIC",
        ),
        true,
      );
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  }
});

test("runStep passes overall campaign goal in intent.summary to downstream steps", async () => {
  const { repoPath, hostGit } = createFixtureRepo();
  const stateDir = mkdtempSync(join(tmpdir(), "teyrin-step-summary-goal-"));
  const persistenceFile = join(stateDir, "parallel.json");
  try {
    const runtime = new DesktopOrchestratorRuntimeV1({
      hostGit,
      parallelRunAdapter: createInMemoryParallelAdapter(),
      goalRunAdapter: new JsonFileParallelRunPersistenceV1(
        persistenceFile,
      ) as never,
    });
    const overallGoal =
      "Implement RFC-4180 CSV quote parser preserving leading/trailing spaces inside quoted fields";
    const capturedStepSummaries: Array<{
      stepId: string;
      summary: string | undefined;
    }> = [];

    const res = await runtime.runParallelCampaign({
      goalRunId: "goal-step-summary-owner-goal",
      repoPath,
      goal: overallGoal,
      workspaceId: "ws-step-summary-goal",
      baseBranch: "main",
      classification: "internal",
      maxSpendUsd: 1,
      maxLocalRepairAttempts: 1,
      maxCloudEscalations: 1,
      codingWorkerPool: [
        {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          routeId: "deepseek",
        },
        {
          providerId: "openrouter",
          modelId: "qwen/qwen3-coder",
          routeId: "openrouter",
        },
      ],
      estimatePlanSpendUsd: null,
      estimateStepSpendUsd: null,
      estimateIntegrationSpendUsd: null,
      planSteps: async () => ({
        steps: [
          {
            id: "step-impl",
            title: "Implement helper",
            description: "Implement math helper",
            targetFiles: ["src/math.ts"],
            route: {
              providerId: "deepseek",
              modelId: "deepseek-flash",
              routeId: "deepseek",
            },
          },
          {
            id: "step-tests",
            title: "Add unit test",
            description: "Verify math helper edge cases",
            dependencies: ["step-impl"],
            targetFiles: ["src/math.test.ts"],
            route: {
              providerId: "openrouter",
              modelId: "qwen/qwen3-coder",
              routeId: "openrouter",
            },
          },
        ],
      }),
      runRoutedWorker: async (step, pkg) => {
        capturedStepSummaries.push({
          stepId: step.id,
          summary: pkg.intent.summary,
        });
        if (step.id === "step-impl") {
          writeFileSync(
            join(pkg.context.worktreePath, "src/math.ts"),
            "export const add = (a: number, b: number) => a + b + 0;\n",
            "utf8",
          );
          return {
            providerId: "deepseek",
            modelId: "deepseek-flash",
            changedFiles: ["src/math.ts"],
            summary: "Implemented add",
            actualSpendUsd: 0.001,
          };
        }
        writeFileSync(
          join(pkg.context.worktreePath, "src/math.test.ts"),
          'import assert from "node:assert/strict";\nassert.equal(1, 1);\n',
          "utf8",
        );
        return {
          providerId: "openrouter",
          modelId: "qwen/qwen3-coder",
          changedFiles: ["src/math.test.ts"],
          summary: "Added test",
          actualSpendUsd: 0.001,
        };
      },
      runLocalWorker: async () => {
        throw new Error("Expected runRoutedWorker");
      },
      runVerifier: async () => ({
        passed: true,
        checks: [
          { command: "npm test", passed: true, exitCode: 0, durationMs: 1 },
        ],
        diffPresent: true,
        summary: "passed",
      }),
      runArchitectReview: async () => ({
        approved: true,
        feedback: "Clean.",
        actualSpendUsd: 0.001,
      }),
      requestMergeApproval: async () => ({ approved: false }),
      executeMerge: async () => {
        throw new Error("Should stop at awaiting_merge_approval");
      },
    });
    assert.equal(res.status, "awaiting_merge_approval");
    assert.deepEqual(
      capturedStepSummaries.map((s) => s.stepId),
      ["step-impl", "step-tests"],
    );
    for (const entry of capturedStepSummaries) {
      assert.match(entry.summary ?? "", /Overall owner goal:/u);
      assert.equal(entry.summary?.includes(overallGoal), true);
    }
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("recoverInterruptedChatRuns, completeLocalChatExecution, and settleChatExecution tolerate already-terminal or missing-initial task events without TaskEventIntegrityError", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-p1p-terminal-events-"));
  const session: AuthenticatedControlPlaneSessionV2 = {
    authenticatedAt: "2026-12-07T08:00:00.000Z",
    capabilities: ["chat.stream", "provider.configure"],
    contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
    deviceId: "device_p1p",
    expiresAt: "2099-12-07T08:00:00.000Z",
    processInstanceId: "process_p1p",
    scope: {
      tenantId: "tenant_p1p",
      userId: "user_p1p",
      workspaceId: "workspace_p1p",
    },
    sessionId: "session_p1p",
    transport: "electron-ipc",
  };
  const testEncryption: FounderRuntimeEncryption = {
    decryptString: (buffer) => buffer.toString("utf8"),
    encryptString: (text) => Buffer.from(text, "utf8"),
    isEncryptionAvailable: () => true,
  };
  const openLocalStore = async (): Promise<LocalStateStore> =>
    new LocalStateStore({
      databasePath: join(dir, "secure", "founder-state.sqlite"),
      keyProvider: await createKeyProvider(
        join(dir, "secure", "founder-state-key.enc"),
        testEncryption,
      ),
      profileId: "founder-alpha",
    });

  try {
    // 1. Create active chat run, close runtime, mark taskId terminally failed in localState,
    //    and confirm restart startup (recoverInterruptedChatRuns) succeeds cleanly.
    const rt1 = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );
    const execTerminal = rt1.prepareChatExecution({
      conversationId: "conv_p1p_terminal",
      prompt: "Run interrupted after task.failed",
      routeId: "auto",
    });
    rt1.close();

    {
      const store = await openLocalStore();
      try {
        const taskEvents = new TransactionalTaskEventStoreV2(store);
        await taskEvents.append(session, {
          contractVersion: "2026-08-12",
          idempotencyKey: `${execTerminal.attemptId}.preterminal`,
          occurredAt: "2026-12-07T08:01:00.000Z",
          payload: { errorCode: "prior_terminal_failure", kind: "task.failed" },
          taskId: execTerminal.taskId,
          type: "task.failed",
        });
      } finally {
        store.close();
      }
    }

    const rt2 = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );
    const conv1 = rt2
      .getConversations()
      .find((entry) => entry.id === "conv_p1p_terminal");
    assert.ok(conv1);
    assert.equal(conv1.runs[0]?.status, "retryable");
    assert.equal(conv1.runs[0]?.safeErrorCode, "restart_interrupted");
    const execMissing = rt2.prepareChatExecution({
      conversationId: "conv_p1p_missing_initial",
      prompt: "Missing initial task event",
      routeId: "auto",
    });
    rt2.close();

    {
      const store = await openLocalStore();
      try {
        const founderState = new FounderStateRepository(store, session.scope);
        const taskEvents = new TransactionalTaskEventStoreV2(store);
        const events = await taskEvents.events(session, execTerminal.taskId);
        assert.deepEqual(
          events.map((event) => event.type),
          ["task.created", "task.failed"],
        );

        // 2. Re-point the active chat run to a taskId that has NO initial task.created event.
        const existingMissing = founderState.loadChatRun(execMissing.runId)!;
        const baseWrite = withoutChatRunRecordHash(existingMissing);
        const missingNow = new Date().toISOString();
        const missingInitialRun: Omit<ChatRunRecordV1, "recordHash"> = {
          ...baseWrite,
          attempts: [
            {
              ...existingMissing.attempts.at(-1)!,
              leaseStatus: "active",
              status: "running",
              taskId: "task_missing_initial_1",
              updatedAt: missingNow,
            },
          ],
          previousRecordHash: existingMissing.recordHash,
          revision: existingMissing.revision + 1,
          updatedAt: missingNow,
        };
        founderState.transaction((tx) => {
          founderState.appendChatRunInTransaction(tx, missingInitialRun);
        });
      } finally {
        store.close();
      }
    }

    const rt3 = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );

    // 3. completeLocalChatExecution and settleChatExecution settle founderState cleanly
    //    when their execution.taskId is already terminal in localState.
    const execComplete = rt3.prepareChatExecution({
      conversationId: "conv_p1p_complete",
      prompt: "Complete after terminal event",
      routeId: "auto",
    });
    const execSettle = rt3.prepareChatExecution({
      conversationId: "conv_p1p_settle",
      prompt: "Settle after terminal event",
      routeId: "auto",
    });

    {
      const store = await openLocalStore();
      try {
        const taskEvents = new TransactionalTaskEventStoreV2(store);
        await taskEvents.append(session, {
          contractVersion: "2026-08-12",
          idempotencyKey: `${execComplete.attemptId}.precompleted`,
          occurredAt: "2026-12-07T08:03:00.000Z",
          payload: { kind: "task.completed", resultHash: "c".repeat(64) },
          taskId: execComplete.taskId,
          type: "task.completed",
        });
        await taskEvents.append(session, {
          contractVersion: "2026-08-12",
          idempotencyKey: `${execSettle.attemptId}.prefailed`,
          occurredAt: "2026-12-07T08:03:01.000Z",
          payload: { errorCode: "already_failed", kind: "task.failed" },
          taskId: execSettle.taskId,
          type: "task.failed",
        });
      } finally {
        store.close();
      }
    }

    rt3.completeLocalChatExecution(execComplete, "Settled answer.");
    rt3.settleChatExecution(execSettle, "cancelled", "owner_stopped");

    const conversations = rt3.getConversations();
    const convComplete = conversations.find(
      (entry) => entry.id === "conv_p1p_complete",
    );
    const convSettle = conversations.find(
      (entry) => entry.id === "conv_p1p_settle",
    );
    assert.equal(convComplete?.runs[0]?.status, "completed");
    assert.equal(convSettle?.runs[0]?.status, "retryable");
    assert.equal(convSettle?.runs[0]?.safeErrorCode, "owner_stopped");
    rt3.close();

    {
      const store = await openLocalStore();
      try {
        const founderState = new FounderStateRepository(store, session.scope);
        assert.equal(founderState.listActiveChatRuns().length, 0);
        const recoveredTerminal = founderState.loadChatRun(execTerminal.runId);
        assert.equal(recoveredTerminal?.status, "retryable");
        assert.equal(recoveredTerminal?.attempts.at(-1)?.status, "interrupted");
        const recoveredMissing = founderState.loadChatRun(execMissing.runId);
        assert.equal(recoveredMissing?.status, "retryable");
        assert.equal(recoveredMissing?.attempts.at(-1)?.status, "interrupted");
        assert.equal(
          founderState.loadChatRun(execComplete.runId)?.attempts.at(-1)?.status,
          "completed",
        );
        assert.equal(
          founderState.loadChatRun(execSettle.runId)?.attempts.at(-1)?.status,
          "cancelled",
        );
      } finally {
        store.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
