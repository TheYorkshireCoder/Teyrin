import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HostGit } from "../src/main/host-git.js";
import { hydrateOfflinePnpmWorktree } from "../src/main/orchestrator/git-worktree.js";
import {
  LocalResourceManagerV1,
  type LocalResourceStatusV1,
} from "../src/main/local-resource-manager.js";
import { ModelScorecardStoreV1 } from "../src/main/model-scorecard.js";
import {
  DesktopOrchestratorRuntimeV1,
  executePolicyGatedMerge,
  prepareGitWorktree,
  selectOrchestrationRoutes,
  type OrchestrationSummaryViewV1,
} from "../src/main/orchestrator-runtime.js";
import {
  computeParallelResourceLimit,
  createMixedParallelSchedulingPolicy,
  createMixedParallelStepSelector,
  createMixedParallelUnschedulableDescriber,
  createParallelRoutedWorker,
  describeMixedParallelUnschedulable,
  rtProvisionWorktreeDependencies,
  parsePlannedGoalSteps,
  resolveParallelMaxConcurrency,
  resolveParallelWorkerEngines,
  resolveParallelWorkerRoutes,
  selectMixedParallelSteps,
} from "../src/main/founder-runtime-orchestrator.js";
import {
  BUILT_IN_FOUNDER_PROVIDERS,
  createOllamaProviderDefinition,
} from "../src/main/provider-profiles.js";
import { createLocalCliProviderDefinition } from "../src/main/local-cli-providers.js";
import {
  JsonFileParallelRunPersistenceV1,
  ParallelCampaignRunnerV1,
  ParallelRunStoreV1,
  type ParallelCampaignDependenciesV1,
  type ParallelStepStateV1,
  type WorkerAttemptContextV1,
  type WorkPackageV1,
} from "@teyrin/task-runtime";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const AUTHOR = { email: "test@teyrin.local", name: "Teyrin Test" };

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createRepo(): { repoPath: string; hostGit: HostGit } {
  const repoPath = mkdtempSync(join(tmpdir(), "teyrin-parallel-"));
  runGit(repoPath, ["init", "-q", "--initial-branch=main"]);
  runGit(repoPath, ["config", "core.autocrlf", "false"]);
  runGit(repoPath, ["config", "user.email", AUTHOR.email]);
  runGit(repoPath, ["config", "user.name", AUTHOR.name]);
  writeFileSync(join(repoPath, "README.md"), "# parallel\n", "utf8");
  runGit(repoPath, ["add", "."]);
  runGit(repoPath, ["commit", "-q", "-m", "init"]);
  return { repoPath, hostGit: new HostGit() };
}

test("prepareGitWorktree provisions dependencies after creation and tolerates a failed provisioner", async () => {
  const { repoPath, hostGit } = createRepo();
  const seen: string[] = [];
  const created = await prepareGitWorktree({
    hostGit,
    repoPath,
    workPackageId: "provision-ok",
    provisionDependencies: async (worktreePath) => {
      seen.push(worktreePath);
      assert.ok(existsSync(join(worktreePath, "README.md")));
    },
  });
  assert.deepEqual(seen, [created.worktreePath]);

  const failed = await prepareGitWorktree({
    hostGit,
    repoPath,
    workPackageId: "provision-fail",
    provisionDependencies: async () => {
      throw new Error("offline store missing package");
    },
  });
  // A provisioning failure must not destroy the worktree; verification will
  // report the missing setup to the owner instead.
  assert.ok(existsSync(join(failed.worktreePath, "README.md")));
});

test("rtProvisionWorktreeDependencies clones node_modules and re-points workspace links into the worktree", async () => {
  const { repoPath, hostGit } = createRepo();
  mkdirSync(
    join(repoPath, "node_modules", ".pnpm", "node_modules", "@teyrin"),
    {
      recursive: true,
    },
  );
  writeFileSync(
    join(repoPath, "node_modules", ".pnpm", "marker.txt"),
    "copied\n",
  );
  mkdirSync(join(repoPath, "packages", "thing"), { recursive: true });
  writeFileSync(join(repoPath, "packages", "thing", "package.json"), "{}\n");
  runGit(repoPath, ["add", "packages/thing/package.json"]);
  runGit(repoPath, ["commit", "-q", "-m", "add workspace package"]);
  symlinkSync(
    join(repoPath, "packages", "thing"),
    join(repoPath, "node_modules", ".pnpm", "node_modules", "@teyrin", "thing"),
    process.platform === "win32" ? "junction" : undefined,
  );

  const worktree = await prepareGitWorktree({
    hostGit,
    repoPath,
    workPackageId: "provision-clone",
  });
  await rtProvisionWorktreeDependencies({} as never, worktree.worktreePath);

  assert.ok(
    existsSync(
      join(worktree.worktreePath, "node_modules", ".pnpm", "marker.txt"),
    ),
  );
  const link = join(
    worktree.worktreePath,
    "node_modules",
    ".pnpm",
    "node_modules",
    "@teyrin",
    "thing",
  );
  const target = readlinkSync(link);
  if (process.platform !== "win32") {
    assert.equal(target.startsWith("/"), false, "the link must be relative");
  }
  assert.equal(
    realpathSync(link),
    realpathSync(join(worktree.worktreePath, "packages", "thing")),
    "the link must resolve inside the worktree, never the main checkout",
  );
});

test("merge approval is refused before the gate when a required file was not touched", async () => {
  const { repoPath, hostGit } = createRepo();
  const baseSha = runGit(repoPath, ["rev-parse", "HEAD"]).trim();
  const worktree = await prepareGitWorktree({
    hostGit,
    repoPath,
    workPackageId: "required-files",
    baseBranch: runGit(repoPath, ["branch", "--show-current"]).trim(),
  });
  mkdirSync(join(worktree.worktreePath, "src"), { recursive: true });
  writeFileSync(
    join(worktree.worktreePath, "src", "actual.mjs"),
    "export const touched = true;\n",
  );
  runGit(worktree.worktreePath, ["add", "-A"]);
  runGit(worktree.worktreePath, ["commit", "-q", "-m", "change"]);

  let gateCalled = false;
  const pkg = {
    authority: {
      allowedTools: ["write"],
      verifierProtectedPaths: [],
      workerWritablePaths: [],
    },
    context: {
      baseBranch: worktree.baseBranch,
      baseHeadSha: worktree.baseHeadSha,
      relevantFiles: [],
      repoPath,
      workspaceId: "ws-required-files",
      worktreeBranch: worktree.worktreeBranch,
      worktreePath: worktree.worktreePath,
    },
    execution: {
      allowCloudEscalation: false,
      maxLocalRepairAttempts: 0,
      maxSpendUsd: 1,
      reservedSpendUsd: 0,
      spentUsd: 0,
    },
    handoff: { attempts: [] },
    identity: {
      classification: "internal",
      createdAt: "2026-12-06T08:00:00.000Z",
      updatedAt: "2026-12-06T08:00:00.000Z",
      workPackageId: "wp-required-files",
      workspaceId: "ws-required-files",
    },
    intent: {
      acceptanceCriteria: ["the fix lands"],
      goal: "Fix the expected file",
      requiredFiles: ["src/expected.mjs"],
      summary: "Fix the expected file",
    },
    schemaVersion: "work-package-v1",
    status: "awaiting_merge_approval",
    verification: { commands: [], required: true },
  } as unknown as WorkPackageV1;

  const result = await executePolicyGatedMerge({
    cleanupWorktree: true,
    hostGit,
    repoPath,
    verification: {
      checks: [],
      diffPresent: true,
      passed: true,
      summary: "verification passed",
    },
    workPackage: pkg,
    writeGate: {
      run: async () => {
        gateCalled = true;
        return { status: "done" };
      },
    } as never,
  });

  assert.equal(result.status, "failed");
  assert.match(result.reason ?? "", /required file/iu);
  assert.match(result.reason ?? "", /src\/expected\.mjs/u);
  assert.equal(gateCalled, false, "the approval gate must never be reached");
  assert.equal(
    runGit(repoPath, ["rev-parse", "HEAD"]).trim(),
    baseSha,
    "the base branch must stay untouched",
  );
});

test("desktop runs a parallel campaign and integrates real merged branches", async () => {
  const { repoPath, hostGit } = createRepo();
  const store = new ParallelRunStoreV1(
    new JsonFileParallelRunPersistenceV1(join(repoPath, "parallel.json")),
  );

  let active = 0;
  let maxActive = 0;
  let releaseBoth: (() => void) | undefined;
  const bothEntered = new Promise<void>((resolve) => {
    releaseBoth = resolve;
  });

  const deps: ParallelCampaignDependenciesV1 = {
    store,
    plan: async () => ({
      steps: [
        { id: "a", title: "A", description: "Write a.txt" },
        { id: "b", title: "B", description: "Write b.txt" },
      ],
    }),
    prepareWorktree: async ({ runId, stepId, baseBranch }) =>
      prepareGitWorktree({
        hostGit,
        repoPath,
        workPackageId: `${runId}-${stepId}`,
        baseBranch,
      }),
    runStep: async ({ step, worktree }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (active >= 2) releaseBoth?.();
      try {
        writeFileSync(
          join(worktree.worktreePath, `${step.id}.txt`),
          `work ${step.id}\n`,
          "utf8",
        );
        await Promise.race([bothEntered, sleep(2_000)]);
        const add = await hostGit.runLocalGit(
          worktree.worktreePath,
          ["add", "-A"],
          { fallbackAuthor: AUTHOR },
        );
        assert.equal(add.exitCode, 0, add.output);
        const commit = await hostGit.runLocalGit(
          worktree.worktreePath,
          ["commit", "-q", "-m", step.id],
          { fallbackAuthor: AUTHOR },
        );
        assert.equal(commit.exitCode, 0, commit.output);
        return { passed: true, verificationSummary: `Committed ${step.id}` };
      } finally {
        active -= 1;
      }
    },
    integrate: async ({ steps }) => {
      const integration = await prepareGitWorktree({
        hostGit,
        repoPath,
        workPackageId: "integration",
        baseBranch: "main",
      });
      for (const step of steps) {
        assert.ok(step.worktreePath, `step ${step.id} has no worktree`);
        const branch = await hostGit.runLocalGit(
          step.worktreePath!,
          ["rev-parse", "--abbrev-ref", "HEAD"],
          { safeDirectories: [step.worktreePath!] },
        );
        const merged = await hostGit.runLocalGit(
          integration.worktreePath,
          ["merge", "--no-edit", branch.output.trim()],
          { safeDirectories: [integration.worktreePath, repoPath] },
        );
        assert.equal(merged.exitCode, 0, merged.output);
      }
      const a = readFileSync(join(integration.worktreePath, "a.txt"), "utf8");
      const b = readFileSync(join(integration.worktreePath, "b.txt"), "utf8");
      return {
        passed: a.includes("work a") && b.includes("work b"),
        summary: "Integrated and merged",
        checks: [
          { command: "combined verification", passed: true, exitCode: 0 },
        ],
      };
    },
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async () => ({
      mergeCommitSha: "integration-sha",
      summary: "Merged",
    }),
    estimatePlanSpendUsd: null,
    estimateIntegrationSpendUsd: null,
    estimateStepSpendUsd: () => null,
  };

  const runner = new ParallelCampaignRunnerV1(deps);
  const state = await runner.start({
    runId: "par-desktop-2",
    goal: "Parallel desktop proof",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConcurrency: 2,
  });

  assert.equal(state.status, "completed");
  assert.equal(
    state.steps.filter((step) => step.status === "completed").length,
    2,
  );
  assert.equal(maxActive, 2);
});

test("DesktopOrchestratorRuntimeV1.runParallelCampaign wires real worktrees and merge", async () => {
  const { repoPath, hostGit } = createRepo();
  const runtime = new DesktopOrchestratorRuntimeV1({ hostGit });

  const state = await runtime.runParallelCampaign({
    goalRunId: "par-desktop-3",
    repoPath,
    goal: "Parallel via desktop runtime",
    workspaceId: "ws-1",
    baseBranch: "main",
    maxConcurrency: 2,
    workerWritablePaths: ["**"],
    verifierProtectedPaths: [],
    author: AUTHOR,
    estimatePlanSpendUsd: null,
    estimateIntegrationSpendUsd: null,
    estimateStepSpendUsd: null,
    planSteps: async () => ({
      steps: [
        {
          id: "a",
          title: "A",
          description: "Write a.txt",
          targetFiles: ["a.txt"],
        },
        {
          id: "b",
          title: "B",
          description: "Write b.txt",
          targetFiles: ["b.txt"],
        },
      ],
    }),
    runLocalWorker: async (pkg) => {
      const name = pkg.intent.targetFiles?.[0] ?? "out.txt";
      writeFileSync(join(pkg.context.worktreePath, name), `work\n`, "utf8");
      return {
        changedFiles: [name],
        providerId: "fixture",
        modelId: "fixture-model",
        actualSpendUsd: 0,
      };
    },
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      checks: [{ command: "fixture", passed: true, exitCode: 0 }],
      summary: "verified",
    }),
    requestMergeApproval: async () => ({ approved: true }),
    executeMerge: async ({ commitSha }) => {
      assert.ok(commitSha);
      runGit(repoPath, ["merge", "--ff-only", commitSha]);
      return {
        mergeCommitSha: runGit(repoPath, ["rev-parse", "HEAD"]),
        summary: "ok",
      };
    },
  });

  assert.equal(state.status, "completed");
  assert.equal(
    state.steps.filter((step) => step.status === "completed").length,
    2,
  );
});

test("dependent workers inherit verified commits and combined check failure blocks approval", async () => {
  const { repoPath, hostGit } = createRepo();
  const runtime = new DesktopOrchestratorRuntimeV1({ hostGit });
  let combinedChecks = 0;
  const state = await runtime.runParallelCampaign({
    goalRunId: "par-dependencies",
    repoPath,
    goal: "Implement dependent changes and verify the combined worktree",
    workspaceId: "ws-1",
    baseBranch: runGit(repoPath, ["branch", "--show-current"]),
    estimatePlanSpendUsd: null,
    estimateStepSpendUsd: null,
    verificationCommands: ["node --test"],
    planSteps: async () => ({
      steps: [
        { id: "first", title: "Write first", description: "Write first.txt" },
        {
          id: "second",
          title: "Write second",
          description: "Use first.txt",
          dependencies: ["first"],
        },
      ],
    }),
    runLocalWorker: async (pkg) => {
      const worktree = pkg.context.worktreePath;
      const first = pkg.identity.workPackageId.endsWith("-first");
      if (!first)
        assert.equal(
          readFileSync(join(worktree, "first.txt"), "utf8"),
          "verified input\n",
        );
      writeFileSync(
        join(worktree, first ? "first.txt" : "second.txt"),
        "verified input\n",
        "utf8",
      );
      return {
        changedFiles: [],
        providerId: "fixture",
        modelId: "fixture",
        actualSpendUsd: 0,
      };
    },
    verifierCommandRunner: async (command, { cwd }) => {
      assert.equal(command, "node --test");
      const combined = cwd.endsWith("-integration");
      if (combined) {
        combinedChecks++;
        assert.equal(
          readFileSync(join(cwd, "first.txt"), "utf8"),
          "verified input\n",
        );
        assert.equal(
          readFileSync(join(cwd, "second.txt"), "utf8"),
          "verified input\n",
        );
      }
      return {
        exitCode: combined ? 1 : 0,
        stdout: "",
        stderr: combined ? "combined checks failed" : "",
        durationMs: 1,
        timedOut: false,
      };
    },
    requestMergeApproval: async () =>
      assert.fail("Failed combined checks must block approval"),
    executeMerge: async () =>
      assert.fail("Failed combined checks must block merge"),
  });
  assert.equal(combinedChecks, 1);
  assert.equal(state.status, "failed");
  assert.ok(
    state.steps.every((step) => step.status === "completed" && step.commitSha),
  );
  assert.equal(state.mergeCommitSha, undefined);
});

test("a paused parallel campaign resumes from its saved Git checkpoints", async () => {
  const { repoPath, hostGit } = createRepo();
  const adapter = new JsonFileParallelRunPersistenceV1(
    join(repoPath, ".git", "parallel-fixture.json"),
  );
  const firstRuntime = new DesktopOrchestratorRuntimeV1({
    hostGit,
    parallelRunAdapter: adapter,
  });
  const runId = "par-resume";
  const calls: string[] = [];
  const input = {
    goalRunId: runId,
    repoPath,
    goal: "Resume a dependency chain",
    workspaceId: "ws-1",
    projectId: "ws-project",
    baseBranch: runGit(repoPath, ["branch", "--show-current"]),
    estimatePlanSpendUsd: null,
    estimateStepSpendUsd: null,
    estimateIntegrationSpendUsd: null,
    planSteps: async () => ({
      steps: [
        { id: "first", title: "First", description: "Write first.txt" },
        {
          id: "second",
          title: "Second",
          description: "Use first.txt",
          dependencies: ["first"],
        },
      ],
    }),
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      summary: "verified",
      checks: [{ command: "fixture", passed: true, exitCode: 0 }],
    }),
    requestMergeApproval: async () => ({ approved: false }),
    executeMerge: async () => assert.fail("Declined approval must not merge"),
  } satisfies Omit<
    Parameters<DesktopOrchestratorRuntimeV1["runParallelCampaign"]>[0],
    "runLocalWorker"
  >;
  const paused = await firstRuntime.runParallelCampaign({
    ...input,
    runLocalWorker: async (pkg) => {
      if (pkg.identity.workPackageId.endsWith("-second")) {
        await firstRuntime.pauseParallelRun(runId);
      } else {
        calls.push("first");
        writeFileSync(join(pkg.context.worktreePath, "first.txt"), "first\n");
      }
      return {
        changedFiles: [],
        providerId: "fixture",
        modelId: "fixture",
        actualSpendUsd: 0,
      };
    },
  });
  assert.equal(paused.status, "paused");

  const restarted = new DesktopOrchestratorRuntimeV1({
    hostGit,
    parallelRunAdapter: adapter,
  });
  const resumed = await restarted.runParallelCampaign({
    ...input,
    resume: true,
    runLocalWorker: async (pkg) => {
      assert.ok(pkg.identity.workPackageId.endsWith("-second"));
      assert.equal(
        readFileSync(join(pkg.context.worktreePath, "first.txt"), "utf8"),
        "first\n",
      );
      calls.push("second");
      writeFileSync(join(pkg.context.worktreePath, "second.txt"), "second\n");
      return {
        changedFiles: [],
        providerId: "fixture",
        modelId: "fixture",
        actualSpendUsd: 0,
      };
    },
  });
  assert.equal(resumed.status, "awaiting_merge_approval");
  assert.deepEqual(calls, ["first", "second"]);
  assert.equal(resumed.steps[0]?.commitSha, paused.steps[0]?.commitSha);
  assert.deepEqual(await restarted.getParallelRun(runId), resumed);
});

function makeResourceSnapshot(
  overrides: Partial<LocalResourceStatusV1> = {},
): LocalResourceStatusV1 {
  return {
    schemaVersion: 1,
    platform: "darwin",
    activeLease: null,
    loadedModel: null,
    pendingLeaseCount: 0,
    pressureLevel: "normal",
    swapUsedMb: 0,
    freeMemoryMb: 8_192,
    totalMemoryMb: 16_384,
    freePercent: 50,
    highSwap: false,
    lastPressureSampleAt: "2026-12-06T06:00:00.000Z",
    recommendedContextTokens: 16_384,
    heavyBuildActive: false,
    activeHeavyBuilds: [],
    heavyBuildCooldownUntil: null,
    limaPaused: false,
    limaLastPauseReason: null,
    limaLastPausedAt: null,
    externalStorage: {
      enabled: false,
      externalRootPath: null,
      modelsSubdir: "models",
      repositoriesSubdir: "repositories",
      modelsPath: null,
      repositoriesPath: null,
      platform: "darwin",
    },
    monitoringActive: false,
    disposed: false,
    ...overrides,
  };
}

test("runGoalCampaign forwards allowUnknownPricedRoutes (fail-closed by default, reserves remaining budget when enabled)", async () => {
  const { repoPath, hostGit } = createRepo();
  const baseBranch = runGit(repoPath, ["branch", "--show-current"]);
  const runtime = new DesktopOrchestratorRuntimeV1({ hostGit });

  const makeGoalInput = (
    goalRunId: string,
    allowUnknownPricedRoutes?: boolean,
  ): Parameters<DesktopOrchestratorRuntimeV1["runGoalCampaign"]>[0] => ({
    goalRunId,
    repoPath,
    goal: "Check unknown pricing forwarding",
    workspaceId: "ws-1",
    projectId: "proj-pricing",
    baseBranch,
    maxSpendUsd: 2.5,
    ...(allowUnknownPricedRoutes !== undefined
      ? { allowUnknownPricedRoutes }
      : {}),
    parallel: {
      maxConcurrency: 2,
      planEstimate: null,
      workerEstimate: undefined,
      reviewEstimate: null,
    },
    planSteps: async () => ({
      steps: [
        {
          id: "u1",
          title: "Unpriced step",
          description: "Write unpriced.txt",
          targetFiles: ["unpriced.txt"],
        },
      ],
    }),
    runLocalWorker: async (pkg) => {
      writeFileSync(
        join(pkg.context.worktreePath, "unpriced.txt"),
        "ok\n",
        "utf8",
      );
      return {
        changedFiles: ["unpriced.txt"],
        providerId: "anthropic",
        modelId: "unpriced-model",
        actualSpendUsd: 0.25,
      };
    },
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      summary: "verified",
      checks: [{ command: "fixture", passed: true, exitCode: 0 }],
    }),
    runArchitectReview: async () => ({ approved: true, feedback: "ok" }),
  });

  // Fail-closed by default when allowUnknownPricedRoutes is omitted/false.
  const denied = await runtime.runGoalCampaign(
    makeGoalInput("par-unpriced-deny"),
  );
  assert.equal(denied.state.status, "failed");
  assert.match(denied.state.lastError ?? "", /unknown pricing/iu);

  // Succeeds when owner explicitly enabled allowUnknownPricedRoutes.
  const allowed = await runtime.runGoalCampaign(
    makeGoalInput("par-unpriced-allow", true),
  );
  assert.equal(allowed.state.status, "awaiting_merge_approval");
  assert.equal(allowed.state.finalVerification?.passed, true);
});

test("runGoalCampaign enforces per-provider allowUnknownPricedProviders on parallel campaigns", async () => {
  const { repoPath, hostGit } = createRepo();
  const baseBranch = runGit(repoPath, ["branch", "--show-current"]);
  const runtime = new DesktopOrchestratorRuntimeV1({ hostGit });

  const runWithProvider = async (
    goalRunId: string,
    providerId: string,
    allowUnknownPricedProviders: readonly string[],
  ) =>
    runtime.runGoalCampaign({
      goalRunId,
      repoPath,
      goal: `Run unknown-priced step on ${providerId}`,
      workspaceId: "ws-1",
      projectId: "proj-per-provider",
      baseBranch,
      maxSpendUsd: 2.5,
      allowUnknownPricedRoutes: false,
      allowUnknownPricedProviders,
      localWorkerRoute: { providerId, modelId: "unpriced-model" },
      parallel: {
        maxConcurrency: 2,
        planEstimate: null,
        workerEstimate: undefined,
        reviewEstimate: null,
      },
      planSteps: async () => ({
        steps: [
          {
            id: "u1",
            title: "Unpriced step",
            description: "Write provider-check.txt",
            targetFiles: ["provider-check.txt"],
          },
        ],
      }),
      runLocalWorker: async (pkg, attemptContext) => {
        assert.equal(attemptContext.spendGuard?.stageLimitUsd, 2.5);
        writeFileSync(
          join(pkg.context.worktreePath, "provider-check.txt"),
          `${providerId}\n`,
          "utf8",
        );
        return {
          changedFiles: ["provider-check.txt"],
          providerId,
          modelId: "unpriced-model",
          actualSpendUsd: 0.25,
        };
      },
      runVerifier: async () => ({
        passed: true,
        diffPresent: true,
        summary: "verified",
        checks: [{ command: "fixture", passed: true, exitCode: 0 }],
      }),
      runArchitectReview: async () => ({ approved: true, feedback: "ok" }),
    });

  // Default empty allowlist fails closed.
  const emptyDenied = await runWithProvider("par-pp-empty", "openrouter", []);
  assert.equal(emptyDenied.state.status, "failed");
  assert.match(emptyDenied.state.lastError ?? "", /unknown pricing/iu);

  // Provider A ("openrouter") is authorised and reserves the full remaining budget ($2.50).
  const providerAAllowed = await runWithProvider(
    "par-pp-allow-a",
    "openrouter",
    ["openrouter"],
  );
  assert.equal(providerAAllowed.state.status, "awaiting_merge_approval");
  assert.equal(providerAAllowed.state.finalVerification?.passed, true);

  // Provider B ("deepseek") is NOT in allowUnknownPricedProviders and still fails closed.
  const providerBDenied = await runWithProvider("par-pp-deny-b", "deepseek", [
    "openrouter",
  ]);
  assert.equal(providerBDenied.state.status, "failed");
  assert.match(providerBDenied.state.lastError ?? "", /unknown pricing/iu);
});

test("runGoalCampaign dispatches workerRole routes (research/repair/specialist/implementation) and publishes rich parallel summary", async () => {
  const { repoPath, hostGit } = createRepo();
  const baseBranch = runGit(repoPath, ["branch", "--show-current"]);
  const runtime = new DesktopOrchestratorRuntimeV1({ hostGit });

  const dispatched: Array<{
    readonly stepId: string;
    readonly workerRole?: string;
    readonly providerId?: string;
    readonly modelId?: string;
    readonly readOnly?: boolean;
  }> = [];
  const summaries: OrchestrationSummaryViewV1[] = [];

  const result = await runtime.runGoalCampaign({
    goalRunId: "par-roles-1",
    repoPath,
    goal: "Audit, implement, repair, and refine",
    workspaceId: "ws-1",
    projectId: "proj-roles",
    baseBranch,
    maxSpendUsd: 5,
    parallel: {
      maxConcurrency: 3,
      planEstimate: null,
      workerEstimate: null,
      reviewEstimate: null,
      workerRoutes: {
        implementation: {
          providerId: "ollama",
          modelId: "qwen3:8b",
          routeId: "ollama",
        },
        research: {
          providerId: "openai",
          modelId: "gpt-4.1-mini",
          routeId: "openai",
        },
        repair: {
          providerId: "anthropic",
          modelId: "claude-sonnet-4",
          routeId: "anthropic",
        },
        specialist: {
          providerId: "gemini",
          modelId: "gemini-2.5-pro",
          routeId: "gemini",
        },
      },
      workerCosts: new Map<string, number | null | undefined>([
        ["ollama::qwen3:8b", null],
        ["openai::gpt-4.1-mini", 0.05],
        ["anthropic::claude-sonnet-4", 0.1],
        ["gemini::gemini-2.5-pro", 0.12],
      ]),
      runRoutedWorker: async (step, pkg, attempt) => {
        attempt.reportProgress?.();
        dispatched.push({
          stepId: step.id,
          ...(step.workerRole ? { workerRole: step.workerRole } : {}),
          ...(step.route?.providerId
            ? { providerId: step.route.providerId }
            : {}),
          ...(step.route?.modelId ? { modelId: step.route.modelId } : {}),
          readOnly: Boolean(step.readOnly),
        });
        if (!step.readOnly) {
          const target = step.targetFiles?.[0] ?? `${step.id}.txt`;
          writeFileSync(
            join(pkg.context.worktreePath, target),
            `${step.workerRole ?? "implementation"}\n`,
            "utf8",
          );
        }
        return {
          changedFiles: step.readOnly ? [] : [...(step.targetFiles ?? [])],
          providerId: step.route?.providerId ?? "ollama",
          modelId: step.route?.modelId ?? "qwen3:8b",
          actualSpendUsd: step.route?.providerId === "ollama" ? 0 : 0.02,
          summary: `Handled by ${step.workerRole ?? "implementation"}`,
        };
      },
    },
    planSteps: async () => ({
      steps: [
        {
          id: "audit",
          title: "Research existing layout",
          description: "Inspect repository",
          workerRole: "research",
        },
        {
          id: "fix",
          title: "Repair helper bug",
          description: "Write repair.txt",
          workerRole: "repair",
          targetFiles: ["repair.txt"],
        },
        {
          id: "arch",
          title: "Specialist design pass",
          description: "Write specialist.txt",
          workerRole: "specialist",
          dependencies: ["audit"],
          targetFiles: ["specialist.txt"],
        },
      ],
    }),
    runLocalWorker: async () =>
      assert.fail("Routed worker should handle steps with assigned routes"),
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      summary: "verified",
      checks: [{ command: "fixture", passed: true, exitCode: 0 }],
    }),
    runArchitectReview: async () => ({ approved: true, feedback: "ok" }),
    onSummaryUpdated: (summary) => {
      summaries.push(summary);
    },
  });

  assert.equal(result.state.status, "awaiting_merge_approval");
  const byId = new Map(dispatched.map((entry) => [entry.stepId, entry]));
  assert.deepEqual(byId.get("audit"), {
    stepId: "audit",
    workerRole: "research",
    providerId: "openai",
    modelId: "gpt-4.1-mini",
    readOnly: true,
  });
  assert.deepEqual(byId.get("fix"), {
    stepId: "fix",
    workerRole: "repair",
    providerId: "anthropic",
    modelId: "claude-sonnet-4",
    readOnly: false,
  });
  assert.deepEqual(byId.get("arch"), {
    stepId: "arch",
    workerRole: "specialist",
    providerId: "gemini",
    modelId: "gemini-2.5-pro",
    readOnly: false,
  });
  assert.equal(result.summary.parallelMode, true);
  assert.equal(result.summary.maxConcurrency, 3);
  assert.equal(result.summary.integrationStage, "awaiting_merge_approval");
  const archStep = result.summary.goalSteps?.find((s) => s.id === "arch");
  assert.equal(archStep?.workerRole, "specialist");
  assert.equal(archStep?.providerId, "gemini");
  assert.equal(archStep?.modelId, "gemini-2.5-pro");
  assert.equal(archStep?.engine, "native");
  assert.deepEqual(archStep?.dependencies, ["audit"]);
  assert.ok(archStep?.lastHeartbeatAt);
  assert.ok(
    summaries.some((entry) => (entry.activeConcurrency ?? 0) >= 1),
    "observer should receive live activeConcurrency updates",
  );
});

test("resolveParallelWorkerRoutes enforces F01 for restricted and confidential classifications", () => {
  const ollama = createOllamaProviderDefinition(["qwen3:8b"], {
    endpoint: "http://127.0.0.1:11434",
  });
  const baseOpenAi = BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "openai");
  const baseAnthropic = BUILT_IN_FOUNDER_PROVIDERS.find(
    (p) => p.id === "anthropic",
  );
  assert.ok(baseOpenAi && baseAnthropic);

  const openaiInternalOnly = {
    ...baseOpenAi,
    policy: {
      ...baseOpenAi.policy,
      dataPolicy: {
        ...baseOpenAi.policy.dataPolicy,
        allowedClassifications: ["public", "internal"] as const,
      },
    },
  };
  const anthropicConfidentialApproved = {
    ...baseAnthropic,
    policy: {
      ...baseAnthropic.policy,
      dataPolicy: {
        ...baseAnthropic.policy.dataPolicy,
        allowedClassifications: ["public", "internal", "confidential"] as const,
      },
    },
  };
  const providers = [ollama, openaiInternalOnly, anthropicConfidentialApproved];
  const savedRoutes = {
    localWorker: { providerId: "ollama", model: "qwen3:8b" },
    research: {
      providerId: "openai",
      model: openaiInternalOnly.policy.endpointProfile.permittedModels[0]!,
    },
    specialist: {
      providerId: "anthropic",
      model:
        anthropicConfidentialApproved.policy.endpointProfile
          .permittedModels[0]!,
    },
  };

  // F01: restricted MUST stay local-only across every worker role.
  const restrictedBase = selectOrchestrationRoutes({
    providers,
    classification: "restricted",
  });
  const restrictedRoles = resolveParallelWorkerRoutes({
    configured: providers,
    classification: "restricted",
    savedRoutes,
    routes: restrictedBase,
    localOnly: true,
  });
  assert.equal(restrictedRoles.implementation?.providerId, "ollama");
  assert.equal(restrictedRoles.research?.providerId, "ollama");
  assert.equal(restrictedRoles.repair?.providerId, "ollama");
  assert.equal(restrictedRoles.specialist?.providerId, "ollama");

  // F01: confidential rejects unapproved cloud (openai) and permits owner-approved cloud (anthropic).
  const confidentialBase = selectOrchestrationRoutes({
    providers,
    classification: "confidential",
  });
  const confidentialRoles = resolveParallelWorkerRoutes({
    configured: providers,
    classification: "confidential",
    savedRoutes,
    routes: confidentialBase,
  });
  assert.equal(confidentialRoles.implementation?.providerId, "ollama");
  assert.equal(confidentialRoles.research?.providerId, "ollama");
  assert.equal(confidentialRoles.specialist?.providerId, "anthropic");

  // Unset specialist role defaults to Standard Builder (implementation), not heavy cloud escalation.
  const defaultRoles = resolveParallelWorkerRoutes({
    configured: providers,
    classification: "internal",
    savedRoutes: {},
    routes: {
      architectRoute: {
        providerId: "anthropic",
        modelId:
          anthropicConfidentialApproved.policy.endpointProfile
            .permittedModels[0]!,
        routeId: "anthropic",
        label: "Anthropic",
      },
      localWorkerRoute: {
        providerId: "ollama",
        modelId: "qwen3:8b",
        routeId: "ollama",
        label: "Ollama",
      },
      cloudEscalationRoute: {
        providerId: "openai",
        modelId: openaiInternalOnly.policy.endpointProfile.permittedModels[0]!,
        routeId: "openai",
        label: "OpenAI",
      },
      allowCloudEscalation: true,
      classification: "internal",
    },
  });
  assert.equal(defaultRoles.implementation?.providerId, "ollama");
  assert.equal(defaultRoles.specialist?.providerId, "ollama");
  assert.equal(defaultRoles.repair?.providerId, "openai");
});

test("parsePlannedGoalSteps safely parses workerRole and valid dependencies", () => {
  const parsed = parsePlannedGoalSteps([
    {
      id: "scan",
      title: "Audit modules",
      description: "Read-only audit",
      workerRole: "RESEARCH",
      dependencies: ["scan", "missing-id"],
    },
    {
      id: "impl",
      title: "Implement fix",
      description: "Edit src/a.ts",
      workerRole: "unknown-role",
      dependencies: ["scan", "scan"],
    },
    {
      id: "polish",
      title: "Specialist review fix",
      description: "Refine edge cases",
      workerRole: "specialist",
      dependencies: ["impl"],
    },
  ]);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0]?.id, "scan");
  assert.equal(parsed[0]?.workerRole, "research");
  assert.equal(parsed[0]?.dependencies, undefined);
  assert.equal(parsed[1]?.id, "impl");
  assert.equal(parsed[1]?.workerRole, undefined);
  assert.deepEqual(parsed[1]?.dependencies, ["scan"]);
  assert.equal(parsed[2]?.workerRole, "specialist");
  assert.deepEqual(parsed[2]?.dependencies, ["impl"]);
});

test("resourceLimit throttles concurrency under memory pressure, heavy builds, cooldowns, and live execution", async () => {
  const normal16gb = makeResourceSnapshot();
  assert.equal(
    resolveParallelMaxConcurrency({
      configuredConcurrency: "auto",
      snapshot: normal16gb,
      hasLocalWorker: true,
      hasRemoteWorker: false,
      cpuCount: 10,
    }),
    2,
  );
  assert.equal(
    resolveParallelMaxConcurrency({
      configuredConcurrency: 5,
      snapshot: normal16gb,
      hasLocalWorker: true,
      hasRemoteWorker: false,
      cpuCount: 10,
    }),
    5,
  );

  // High swap / warn pressure throttles local-only 16 GB runs to 1.
  assert.equal(
    computeParallelResourceLimit({
      maxConcurrency: 4,
      snapshot: makeResourceSnapshot({ highSwap: true, pressureLevel: "warn" }),
      hasLocalWorker: true,
      hasRemoteWorker: false,
      activeProviderIds: ["ollama"],
      cooldownProviderIds: new Set(),
      cpuCount: 10,
      loadAvg1m: 1,
    }),
    1,
  );

  // Heavy build throttles local-only to 1 and mixed/remote to <= 2.
  assert.equal(
    computeParallelResourceLimit({
      maxConcurrency: 4,
      snapshot: makeResourceSnapshot({ heavyBuildActive: true }),
      hasLocalWorker: true,
      hasRemoteWorker: false,
      activeProviderIds: ["ollama"],
      cooldownProviderIds: new Set(),
      cpuCount: 10,
      loadAvg1m: 1,
    }),
    1,
  );
  assert.equal(
    computeParallelResourceLimit({
      maxConcurrency: 4,
      snapshot: makeResourceSnapshot({ heavyBuildActive: true }),
      hasLocalWorker: false,
      hasRemoteWorker: true,
      activeProviderIds: ["openai", "anthropic"],
      cooldownProviderIds: new Set(),
      cpuCount: 10,
      loadAvg1m: 1,
    }),
    2,
  );

  // Provider cooldown saturation throttles to 1; partial cooldown scales down.
  assert.equal(
    computeParallelResourceLimit({
      maxConcurrency: 4,
      snapshot: normal16gb,
      hasLocalWorker: false,
      hasRemoteWorker: true,
      activeProviderIds: ["openai", "anthropic"],
      cooldownProviderIds: new Set(["openai", "anthropic"]),
      cpuCount: 10,
      loadAvg1m: 1,
    }),
    1,
  );
  assert.equal(
    computeParallelResourceLimit({
      maxConcurrency: 4,
      snapshot: normal16gb,
      hasLocalWorker: false,
      hasRemoteWorker: true,
      activeProviderIds: ["openai", "anthropic"],
      cooldownProviderIds: new Set(["openai"]),
      cpuCount: 10,
      loadAvg1m: 1,
    }),
    2,
  );

  // Live runGoalCampaign respects resourceLimit returning 1 even with maxConcurrency 3.
  const { repoPath, hostGit } = createRepo();
  const runtime = new DesktopOrchestratorRuntimeV1({ hostGit });
  let active = 0;
  let peak = 0;
  const throttled = await runtime.runGoalCampaign({
    goalRunId: "par-throttled-1",
    repoPath,
    goal: "Throttle concurrent steps to 1 under resource pressure",
    workspaceId: "ws-1",
    projectId: "proj-throttle",
    baseBranch: runGit(repoPath, ["branch", "--show-current"]),
    parallel: {
      maxConcurrency: 3,
      resourceLimit: () => 1,
      planEstimate: null,
      workerEstimate: null,
      reviewEstimate: null,
    },
    planSteps: async () => ({
      steps: [
        { id: "s1", title: "S1", description: "s1", targetFiles: ["s1.txt"] },
        { id: "s2", title: "S2", description: "s2", targetFiles: ["s2.txt"] },
        { id: "s3", title: "S3", description: "s3", targetFiles: ["s3.txt"] },
      ],
    }),
    runLocalWorker: async (pkg) => {
      active++;
      peak = Math.max(peak, active);
      try {
        await sleep(30);
        const file = pkg.intent.targetFiles?.[0] ?? "out.txt";
        writeFileSync(join(pkg.context.worktreePath, file), "ok\n", "utf8");
        return {
          changedFiles: [file],
          providerId: "fixture",
          modelId: "fixture",
          actualSpendUsd: 0,
        };
      } finally {
        active--;
      }
    },
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      summary: "verified",
      checks: [{ command: "fixture", passed: true, exitCode: 0 }],
    }),
    runArchitectReview: async () => ({ approved: true, feedback: "ok" }),
  });

  assert.equal(throttled.state.status, "awaiting_merge_approval");
  assert.equal(peak, 1);
});

test("resolveParallelWorkerEngines maps owner-configured role engines without touching other roles", () => {
  const engines = resolveParallelWorkerEngines({
    savedRoutes: {
      localWorker: {
        engineId: "claude-cli",
        model: "sonnet",
        providerId: "claude-cli",
      },
      research: {
        engineId: "native",
        model: "qwen3:8b",
        providerId: "ollama",
      },
      specialist: {
        engineId: "opencode",
        model: "opencode-cli-default",
        providerId: "opencode-cli",
      },
    },
  });
  assert.deepEqual(engines, {
    implementation: "claude-cli",
    research: "native",
    specialist: "opencode",
  });
});

test("parallel routed workers run a configured CLI engine and tag the verified outcome", async () => {
  const claude = createLocalCliProviderDefinition("claude-cli");
  const step: ParallelStepStateV1 = {
    id: "step-1",
    title: "Fix pricing",
    description: "Repair pricing.ts",
    status: "running",
    attempts: 0,
    dependencies: [],
    route: { providerId: "claude-cli", modelId: "sonnet" },
    engine: "claude-cli",
  };
  let seenProviderId: string | undefined;
  let seenEngineId: string | undefined;
  const worker = createParallelRoutedWorker({
    configured: [claude],
    classification: "internal",
    platform: "darwin",
    applyModelEditsInWorktree: async (
      _pkg,
      route,
      _attempt,
      _signal,
      engineId,
    ) => {
      seenProviderId = route?.providerId;
      seenEngineId = engineId;
      return {
        changedFiles: ["src/pricing.ts"],
        providerId: route?.providerId ?? "claude-cli",
        modelId: route?.modelId ?? "sonnet",
        summary: "Fixed pricing",
      };
    },
  });

  const result = await worker(
    step,
    {} as WorkPackageV1,
    {} as WorkerAttemptContextV1,
  );
  assert.equal(seenProviderId, "claude-cli");
  assert.equal(seenEngineId, "claude-cli");
  assert.equal(result.engineId, "claude-cli");
  assert.deepEqual(result.changedFiles, ["src/pricing.ts"]);
});

test("parallel routed workers fail closed on a mismatched engine and unattended subscription CLI", async () => {
  const claude = createLocalCliProviderDefinition("claude-cli");
  const ollama = createOllamaProviderDefinition(["qwen3:8b"], {
    endpoint: "http://127.0.0.1:11434",
  });
  const step: ParallelStepStateV1 = {
    id: "step-1",
    title: "Fix pricing",
    description: "Repair pricing.ts",
    status: "running",
    attempts: 0,
    dependencies: [],
    route: { providerId: "ollama", modelId: "qwen3:8b" },
    engine: "claude-cli",
  };
  const worker = createParallelRoutedWorker({
    configured: [claude, ollama],
    classification: "internal",
    platform: "darwin",
    applyModelEditsInWorktree: async () =>
      assert.fail("A mismatched engine must never dispatch a worker"),
  });

  await assert.rejects(
    () => worker(step, {} as WorkPackageV1, {} as WorkerAttemptContextV1),
    /needs a Claude Code model/u,
  );

  const unattended = createParallelRoutedWorker({
    configured: [claude],
    classification: "internal",
    scheduled: true,
    unattended: true,
    platform: "darwin",
    applyModelEditsInWorktree: async () =>
      assert.fail("A subscription CLI engine must never run unattended"),
  });
  await assert.rejects(
    () =>
      unattended(
        {
          ...step,
          route: { providerId: "claude-cli", modelId: "sonnet" },
        },
        {} as WorkPackageV1,
        {} as WorkerAttemptContextV1,
      ),
    /cannot run unattended/u,
  );

  for (const [platform, label] of [
    ["win32", "Windows"],
    ["linux", "Linux"],
  ] as const) {
    const worker = createParallelRoutedWorker({
      configured: [claude],
      classification: "internal",
      platform,
      applyModelEditsInWorktree: async () =>
        assert.fail(
          `External CLI engines must fail closed on ${label} without containment`,
        ),
    });
    await assert.rejects(
      () =>
        worker(
          {
            ...step,
            route: { providerId: "claude-cli", modelId: "sonnet" },
          },
          {} as WorkPackageV1,
          {} as WorkerAttemptContextV1,
        ),
      new RegExp(`disabled on ${label}`, "u"),
    );
  }
});

test("mixed local+remote selectNextSteps caps local workers under recommendLocalParallelism while dispatching remote workers in parallel and enforcing F01", async () => {
  const ollama = createOllamaProviderDefinition(["qwen3:8b", "llama3:8b"], {
    endpoint: "http://127.0.0.1:11434",
  });
  const openai = BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "openai");
  assert.ok(openai);
  const configured = [ollama, openai];

  // Simulate a 16 GB Apple Silicon host under warn pressure via LocalResourceManagerV1.
  const manager = new LocalResourceManagerV1({
    platform: "darwin",
    memoryInfo: () => ({
      totalBytes: 16_384 * 1024 * 1024,
      freeBytes: 4_096 * 1024 * 1024,
    }),
    runCommand: async (cmd) => {
      if (cmd === "memory_pressure") {
        return {
          exitCode: 0,
          stdout: "System-wide memory free percentage: 22%\n",
          stderr: "",
          timedOut: false,
        };
      }
      return {
        exitCode: 0,
        stdout:
          "vm.swapusage: total = 4096.00M  used = 2500.00M  free = 1596.00M\n",
        stderr: "",
        timedOut: false,
      };
    },
  });
  await manager.sampleMemoryPressure();
  const recommendation = manager.recommendLocalParallelism({
    requestedConcurrency: 3,
  });
  assert.equal(recommendation.maxLocalConcurrent, 1);

  const makeStep = (
    id: string,
    providerId: string,
    modelId: string,
  ): Parameters<typeof selectMixedParallelSteps>[0][number] => ({
    id,
    title: id,
    description: id,
    status: "pending",
    attempts: 0,
    dependencies: [],
    route: { providerId, modelId, routeId: providerId },
  });

  // Loaded-model reuse: when llama3:8b is already loaded, select it before qwen3:8b,
  // cap local at 1, and fill remaining 2 slots with remote workers.
  const mixedPicked = selectMixedParallelSteps(
    [
      makeStep("local-1", "ollama", "qwen3:8b"),
      makeStep("local-2", "ollama", "llama3:8b"),
      makeStep("remote-1", "openai", "gpt-5.2"),
      makeStep("remote-2", "openai", "gpt-5.2"),
    ],
    { running: [], availableSlots: 3 },
    {
      recommendation: { ...recommendation, loadedModelId: "llama3:8b" },
      isLocalStep: (step) => step.route?.providerId === "ollama",
      classification: "internal",
    },
  );
  assert.deepEqual(
    mixedPicked.map((step) => step.id),
    ["local-2", "remote-1", "remote-2"],
  );

  // Under critical pressure / heavy build (maxLocalConcurrent === 0), 0 local workers start
  // while eligible remote workers still proceed.
  const criticalPicked = selectMixedParallelSteps(
    [
      makeStep("local-1", "ollama", "qwen3:8b"),
      makeStep("remote-1", "openai", "gpt-5.2"),
      makeStep("remote-2", "openai", "gpt-5.2"),
    ],
    { running: [], availableSlots: 2 },
    {
      recommendation: {
        ...recommendation,
        maxLocalConcurrent: 0,
        pressureLevel: "critical",
      },
      isLocalStep: (step) => step.route?.providerId === "ollama",
      classification: "internal",
    },
  );
  assert.deepEqual(
    criticalPicked.map((step) => step.id),
    ["remote-1", "remote-2"],
  );

  // F01: restricted classification MUST NEVER dispatch remote workers.
  const restrictedPicked = selectMixedParallelSteps(
    [
      makeStep("local-1", "ollama", "qwen3:8b"),
      makeStep("remote-1", "openai", "gpt-5.2"),
    ],
    { running: [], availableSlots: 2 },
    {
      recommendation,
      isLocalStep: (step) => step.route?.providerId === "ollama",
      classification: "restricted",
    },
  );
  assert.deepEqual(
    restrictedPicked.map((step) => step.id),
    ["local-1"],
  );

  // Live runParallelCampaign with createMixedParallelStepSelector:
  // 2 local steps + 2 remote steps with maxConcurrency 3 -> peakLocal === 1, peakTotal >= 2.
  const { repoPath, hostGit } = createRepo();
  const runtime = new DesktopOrchestratorRuntimeV1({ hostGit });
  let activeLocal = 0;
  let peakLocal = 0;
  let activeTotal = 0;
  let peakTotal = 0;
  let releaseOverlap: (() => void) | undefined;
  const overlapReached = new Promise<void>((resolve) => {
    releaseOverlap = resolve;
  });

  const selector = createMixedParallelStepSelector({
    recommendLocalParallelism: (opts) =>
      manager.recommendLocalParallelism(opts),
    requestedConcurrency: 3,
    configured,
    classification: "internal",
  });

  const live = await runtime.runParallelCampaign({
    goalRunId: "par-mixed-live-1",
    repoPath,
    goal: "Run mixed local and remote steps concurrently with local cap",
    workspaceId: "ws-1",
    projectId: "proj-mixed",
    baseBranch: runGit(repoPath, ["branch", "--show-current"]),
    maxConcurrency: 3,
    selectNextSteps: selector,
    estimatePlanSpendUsd: null,
    estimateStepSpendUsd: null,
    estimateIntegrationSpendUsd: null,
    planSteps: async () => ({
      steps: [
        {
          id: "loc-a",
          title: "Local A",
          description: "Write loc-a.txt",
          targetFiles: ["loc-a.txt"],
          route: {
            providerId: "ollama",
            modelId: "qwen3:8b",
            routeId: "ollama",
          },
        },
        {
          id: "loc-b",
          title: "Local B",
          description: "Write loc-b.txt",
          targetFiles: ["loc-b.txt"],
          route: {
            providerId: "ollama",
            modelId: "qwen3:8b",
            routeId: "ollama",
          },
        },
        {
          id: "rem-a",
          title: "Remote A",
          description: "Write rem-a.txt",
          targetFiles: ["rem-a.txt"],
          route: {
            providerId: "openai",
            modelId: "gpt-5.2",
            routeId: "openai",
          },
        },
        {
          id: "rem-b",
          title: "Remote B",
          description: "Write rem-b.txt",
          targetFiles: ["rem-b.txt"],
          route: {
            providerId: "openai",
            modelId: "gpt-5.2",
            routeId: "openai",
          },
        },
      ],
    }),
    runLocalWorker: async () =>
      assert.fail("runRoutedWorker should execute mixed steps"),
    runRoutedWorker: async (step, pkg) => {
      const isLocal = step.route?.providerId === "ollama";
      activeTotal += 1;
      peakTotal = Math.max(peakTotal, activeTotal);
      if (activeTotal >= 2) releaseOverlap?.();
      if (isLocal) {
        activeLocal += 1;
        peakLocal = Math.max(peakLocal, activeLocal);
      }
      try {
        await Promise.race([overlapReached, sleep(2_000)]);
        const file = step.targetFiles?.[0] ?? `${step.id}.txt`;
        writeFileSync(
          join(pkg.context.worktreePath, file),
          `${step.id}\n`,
          "utf8",
        );
        return {
          changedFiles: [file],
          providerId: step.route?.providerId ?? "ollama",
          modelId: step.route?.modelId ?? "qwen3:8b",
          actualSpendUsd: 0,
        };
      } finally {
        activeTotal -= 1;
        if (isLocal) activeLocal -= 1;
      }
    },
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      summary: "verified",
      checks: [{ command: "fixture", passed: true, exitCode: 0 }],
    }),
    requestMergeApproval: async () => ({ approved: false }),
    executeMerge: async () => assert.fail("not merging"),
  });

  manager.dispose();
  assert.equal(live.status, "awaiting_merge_approval");
  assert.equal(
    peakLocal,
    1,
    "Local workers must stay capped at 1 under 16 GB warn pressure",
  );
  assert.ok(
    peakTotal >= 2,
    `Remote workers should fill remaining slots in parallel (peakTotal=${peakTotal})`,
  );
});

test("forwards handoffNotes, heartbeat progressNote, Phase D engineId/reasoningEffort, and records engine-separated scorecard outcomes", async () => {
  const ollama = createOllamaProviderDefinition(["qwen3:8b"], {
    endpoint: "http://127.0.0.1:11434",
  });
  const baseRoutes = selectOrchestrationRoutes({
    providers: [ollama],
    classification: "internal",
  });
  const resolvedRoleRoutes = resolveParallelWorkerRoutes({
    configured: [ollama],
    classification: "internal",
    savedRoutes: {
      localWorker: {
        providerId: "ollama",
        model: "qwen3:8b",
        engineId: "opencode",
        reasoningEffort: "high",
      },
    },
    routes: baseRoutes,
  });
  assert.equal(resolvedRoleRoutes.implementation?.engineId, "opencode");
  assert.equal(resolvedRoleRoutes.implementation?.reasoningEffort, "high");

  const { repoPath, hostGit } = createRepo();
  let persistedScorecard: Record<string, unknown> | undefined;
  const scorecard = new ModelScorecardStoreV1({
    load: () => persistedScorecard,
    save: (next) => {
      persistedScorecard = next;
    },
  });
  const runtime = new DesktopOrchestratorRuntimeV1({
    hostGit,
    scorecard,
  });

  const summaries: OrchestrationSummaryViewV1[] = [];
  let receivedDependencyContext = "";
  let receivedHandoffCount = 0;

  const result = await runtime.runGoalCampaign({
    goalRunId: "par-handoff-scorecard-1",
    repoPath,
    goal: "Deliver structured handoff notes and record engine-separated scorecard",
    workspaceId: "ws-1",
    projectId: "proj-handoff",
    baseBranch: runGit(repoPath, ["branch", "--show-current"]),
    maxSpendUsd: 2,
    parallel: {
      maxConcurrency: 2,
      planEstimate: null,
      workerEstimate: null,
      reviewEstimate: null,
      workerRoutes: resolvedRoleRoutes,
      workerCosts: new Map([["ollama::qwen3:8b", null]]),
      runRoutedWorker: async (step, pkg, attempt) => {
        attempt.reportProgress?.(`Working on ${step.id}`);
        if (step.id === "step-1") {
          writeFileSync(
            join(pkg.context.worktreePath, "contract.txt"),
            "export const API_V1 = 1;\n",
            "utf8",
          );
          return {
            changedFiles: ["contract.txt"],
            providerId: "ollama",
            modelId: "qwen3:8b",
            engineId: step.engine ?? "opencode",
            actualSpendUsd: 0,
            latencyMs: 120,
            modelLoadLatencyMs: 45,
            toolCalls: 3,
            toolFailures: 1,
            summary: "Defined API_V1 contract",
            handoffNotes: [
              {
                fromStepId: "spoofed-id",
                kind: "contract",
                summary: "API_V1 is exported from contract.txt",
                files: ["contract.txt"],
                createdAt: "2026-12-06T06:00:00.000Z",
              },
            ],
          };
        }
        receivedDependencyContext = attempt.dependencyContext ?? "";
        receivedHandoffCount = attempt.handoffNotes?.length ?? 0;
        assert.equal(attempt.handoffNotes?.[0]?.fromStepId, "step-1");
        writeFileSync(
          join(pkg.context.worktreePath, "consumer.txt"),
          "uses API_V1\n",
          "utf8",
        );
        return {
          changedFiles: ["consumer.txt"],
          providerId: "ollama",
          modelId: "qwen3:8b",
          engineId: step.engine ?? "opencode",
          actualSpendUsd: 0,
          latencyMs: 90,
          toolCalls: 2,
          toolFailures: 0,
          summary: "Implemented consumer",
        };
      },
    },
    planSteps: async () => ({
      steps: [
        {
          id: "step-1",
          title: "Define contract",
          description: "Write contract.txt",
          workerRole: "implementation",
          targetFiles: ["contract.txt"],
        },
        {
          id: "step-2",
          title: "Implement consumer",
          description: "Write consumer.txt",
          workerRole: "implementation",
          dependencies: ["step-1"],
          targetFiles: ["consumer.txt"],
        },
      ],
    }),
    runLocalWorker: async () => assert.fail("should use routed worker"),
    runVerifier: async () => ({
      passed: true,
      diffPresent: true,
      summary: "verified",
      checks: [{ command: "fixture", passed: true, exitCode: 0 }],
    }),
    runArchitectReview: async () => ({ approved: true, feedback: "ok" }),
    onSummaryUpdated: (summary) => {
      summaries.push(summary);
    },
  });

  assert.equal(result.state.status, "awaiting_merge_approval");
  assert.equal(receivedHandoffCount, 1);
  assert.match(
    receivedDependencyContext,
    /BEGIN UNTRUSTED DEPENDENCY HANDOFF NOTES/u,
  );
  assert.match(
    receivedDependencyContext,
    /API_V1 is exported from contract\.txt/u,
  );

  const step1View = result.summary.goalSteps?.find((s) => s.id === "step-1");
  assert.equal(step1View?.engine, "opencode");
  assert.equal(step1View?.handoffNotesCount, 1);
  assert.ok(
    summaries.some((s) =>
      s.goalSteps?.some(
        (step) =>
          step.id === "step-1" &&
          typeof step.progressNote === "string" &&
          step.progressNote.length > 0,
      ),
    ),
    "Expected live progressNote in published orchestration summaries",
  );

  // Verify ModelScorecardStoreV1 recorded engineId === "opencode" + richer metrics
  const rows = scorecard.summarize();
  const opencodeRow = rows.find(
    (row) =>
      row.providerId === "ollama" &&
      row.modelId === "qwen3:8b" &&
      row.engineId === "opencode",
  );
  assert.ok(opencodeRow, "Expected opencode scorecard row");
  assert.equal(opencodeRow.verifiedPasses, 2);
  assert.equal(opencodeRow.toolCalls, 5);
  assert.equal(opencodeRow.toolFailures, 1);
  assert.equal(opencodeRow.avgModelLoadLatencyMs, 45);
});

test("DesktopOrchestratorRuntimeV1 per-step controls pause/resume/cancel/retry/escalate and enforce F01 on restricted escalation", async () => {
  const { repoPath, hostGit } = createRepo();
  const adapter = new JsonFileParallelRunPersistenceV1(
    join(repoPath, ".git", "parallel-step-controls.json"),
  );
  const runtime = new DesktopOrchestratorRuntimeV1({
    hostGit,
    parallelRunAdapter: adapter,
  });

  // Seed a paused restricted parallel run with 2 steps.
  const store = new ParallelRunStoreV1(adapter);
  await store.save({
    schemaVersion: "parallel-campaign-state-v1",
    runId: "par-step-ctrl-1",
    goal: "Step control test",
    workspaceId: "ws-1",
    baseBranch: "main",
    projectId: "proj-ctrl",
    classification: "restricted",
    status: "paused",
    maxSpendUsd: 5,
    spentUsd: 0,
    reservedSpendUsd: 0,
    maxConcurrency: 2,
    elapsedMs: 100,
    createdAt: "2026-12-06T06:00:00.000Z",
    updatedAt: "2026-12-06T06:00:00.000Z",
    owner: { conversationId: "conv-1" },
    steps: [
      {
        id: "s1",
        title: "Step 1",
        description: "First step",
        status: "pending",
        attempts: 0,
        dependencies: [],
        route: { providerId: "ollama", modelId: "qwen3:8b" },
      },
      {
        id: "s2",
        title: "Step 2",
        description: "Second step",
        status: "failed",
        attempts: 1,
        dependencies: [],
        route: { providerId: "ollama", modelId: "qwen3:8b" },
        lastError: "Transient failure",
      },
    ],
  });

  // Pause & resume step s1
  const paused = await runtime.pauseParallelStep(
    "par-step-ctrl-1",
    "s1",
    "Owner paused s1",
  );
  assert.equal(paused.steps.find((s) => s.id === "s1")?.status, "paused");
  const resumed = await runtime.resumeParallelStep("par-step-ctrl-1", "s1");
  assert.equal(resumed.steps.find((s) => s.id === "s1")?.status, "pending");

  // Cancel & retry step s1
  const cancelled = await runtime.cancelParallelStep(
    "par-step-ctrl-1",
    "s1",
    "Owner cancelled s1",
  );
  assert.equal(cancelled.steps.find((s) => s.id === "s1")?.status, "cancelled");
  const retried = await runtime.retryParallelStep("par-step-ctrl-1", "s1");
  assert.equal(retried.steps.find((s) => s.id === "s1")?.status, "pending");

  // F01: restricted campaign MUST reject non-local escalation
  await assert.rejects(
    runtime.escalateParallelStep("par-step-ctrl-1", "s2", {
      providerId: "openai",
      modelId: "gpt-5.2",
    }),
    /restricted campaign step .* non-local route/iu,
  );

  // Local escalation succeeds and increments escalations counter
  const escalated = await runtime.escalateParallelStep(
    "par-step-ctrl-1",
    "s2",
    { providerId: "ollama", modelId: "llama3:70b" },
    "opencode",
  );
  assert.equal(escalated.steps.find((s) => s.id === "s2")?.status, "pending");
  const persisted = await runtime.getParallelRun("par-step-ctrl-1");
  const s2 = persisted?.steps.find((s) => s.id === "s2");
  assert.equal(s2?.route?.modelId, "llama3:70b");
  assert.equal(s2?.engine, "opencode");
  assert.equal(s2?.escalations, 1);
});

test("selectMixedParallelSteps never overrides genuine critical memory pressure for local-only or restricted queues, while unsampled macOS quick-snapshots do not falsely stall", () => {
  const ollama = createOllamaProviderDefinition(["qwen3:8b"], {
    endpoint: "http://127.0.0.1:11434",
  });
  const openai = BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "openai");
  assert.ok(openai);
  const configured = [ollama, openai];

  const makeStep = (
    id: string,
    providerId: string,
    modelId: string,
  ): ParallelStepStateV1 => ({
    id,
    title: id,
    description: id,
    status: "pending",
    attempts: 0,
    dependencies: [],
    route: { providerId, modelId, routeId: providerId },
  });

  const criticalRecommendation = {
    heavyBuildActive: false,
    highSwap: false,
    maxLocalConcurrent: 0,
    pressureLevel: "critical" as const,
    reason: "Memory pressure is critical; pausing local model workers.",
  };

  // 1. Local-only queue under genuine critical pressure MUST return [] (never override).
  const localOnlyCritical = selectMixedParallelSteps(
    [
      makeStep("local-1", "ollama", "qwen3:8b"),
      makeStep("local-2", "ollama", "qwen3:8b"),
    ],
    { running: [], availableSlots: 2 },
    {
      recommendation: criticalRecommendation,
      isLocalStep: (step) => step.route?.providerId === "ollama",
      localOnly: true,
    },
  );
  assert.deepEqual(
    localOnlyCritical,
    [],
    "Local-only queue must return [] under genuine critical memory pressure",
  );

  // 2. Restricted queue (even with remote steps ready) under genuine critical
  //    pressure MUST return []: neither overrides critical pressure nor leaks to remote.
  const restrictedCritical = selectMixedParallelSteps(
    [
      makeStep("local-1", "ollama", "qwen3:8b"),
      makeStep("remote-1", "openai", "gpt-5.2"),
    ],
    { running: [], availableSlots: 2 },
    {
      recommendation: criticalRecommendation,
      isLocalStep: (step) => step.route?.providerId === "ollama",
      classification: "restricted",
    },
  );
  assert.deepEqual(
    restrictedCritical,
    [],
    "Restricted queue must return [] under genuine critical memory pressure",
  );

  // 3. Unsampled macOS quick-snapshot (lastPressureSampleAt === null, platform === "darwin")
  //    must NOT produce a false-positive critical stall in createMixedParallelStepSelector.
  const unsampledMacSelector = createMixedParallelStepSelector({
    recommendLocalParallelism: () => criticalRecommendation,
    getResourceSnapshot: () =>
      makeResourceSnapshot({
        platform: "darwin",
        lastPressureSampleAt: null,
        pressureLevel: "critical",
      }),
    requestedConcurrency: 2,
    configured,
    localOnly: true,
  });
  const unsampledPicked = unsampledMacSelector(
    [makeStep("local-1", "ollama", "qwen3:8b")],
    { running: [], availableSlots: 2 },
  );
  assert.deepEqual(
    unsampledPicked.map((s) => s.id),
    ["local-1"],
  );

  // 4. Genuinely sampled macOS critical snapshot AND non-darwin critical snapshot
  //    MUST strictly return [].
  const sampledMacSelector = createMixedParallelStepSelector({
    recommendLocalParallelism: () => criticalRecommendation,
    getResourceSnapshot: () =>
      makeResourceSnapshot({
        platform: "darwin",
        lastPressureSampleAt: "2026-12-06T06:00:00.000Z",
        pressureLevel: "critical",
      }),
    requestedConcurrency: 2,
    configured,
    classification: "restricted",
  });
  assert.deepEqual(
    sampledMacSelector(
      [
        makeStep("local-1", "ollama", "qwen3:8b"),
        makeStep("remote-1", "openai", "gpt-5.2"),
      ],
      { running: [], availableSlots: 2 },
    ),
    [],
  );

  const windowsCriticalSelector = createMixedParallelStepSelector({
    recommendLocalParallelism: () => criticalRecommendation,
    getResourceSnapshot: () =>
      makeResourceSnapshot({
        platform: "win32",
        lastPressureSampleAt: null,
        pressureLevel: "critical",
      }),
    requestedConcurrency: 2,
    configured,
    localOnly: true,
  });
  assert.deepEqual(
    windowsCriticalSelector([makeStep("local-1", "ollama", "qwen3:8b")], {
      running: [],
      availableSlots: 2,
    }),
    [],
  );
});

test("describeMixedParallelUnschedulable names critical memory pressure with real swap figures", () => {
  const ollama = createOllamaProviderDefinition(["qwen3:8b"], {
    endpoint: "http://127.0.0.1:11434",
  });
  const configured = [ollama];
  const localStep: ParallelStepStateV1 = {
    id: "local-1",
    title: "local-1",
    description: "local-1",
    status: "pending",
    attempts: 0,
    dependencies: [],
    route: { providerId: "ollama", modelId: "qwen3:8b", routeId: "ollama" },
  };
  const criticalRecommendation = {
    heavyBuildActive: false,
    highSwap: true,
    maxLocalConcurrent: 0,
    pressureLevel: "critical" as const,
    reason: "Memory pressure is critical; pausing local model workers.",
  };
  const snapshot = makeResourceSnapshot({
    platform: "darwin",
    lastPressureSampleAt: "2026-12-06T06:00:00.000Z",
    pressureLevel: "critical",
    highSwap: true,
    swapUsedMb: 10_259,
    freePercent: 75,
  });

  const describer = createMixedParallelUnschedulableDescriber({
    recommendLocalParallelism: () => criticalRecommendation,
    getResourceSnapshot: () => snapshot,
    requestedConcurrency: 2,
    configured,
    localOnly: true,
  });
  const reason = describer([localStep], { running: [], availableSlots: 2 });

  assert.ok(reason);
  assert.match(reason, /memory pressure is critical/iu);
  assert.match(reason, /10,259 MB used/u);
  assert.match(reason, /75% memory free/u);
  assert.match(reason, /local model workers/iu);
});

test("describeMixedParallelUnschedulable stays silent when a remote step can be scheduled", () => {
  const openai = BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "openai");
  assert.ok(openai);
  const remoteStep: ParallelStepStateV1 = {
    id: "remote-1",
    title: "remote-1",
    description: "remote-1",
    status: "pending",
    attempts: 0,
    dependencies: [],
    route: { providerId: "openai", modelId: "gpt-5.2", routeId: "openai" },
  };
  const reason = describeMixedParallelUnschedulable(
    [remoteStep],
    { running: [], availableSlots: 2 },
    {
      recommendation: {
        heavyBuildActive: false,
        highSwap: true,
        maxLocalConcurrent: 0,
        pressureLevel: "critical",
        reason: "Memory pressure is critical.",
      },
      isLocalStep: () => false,
    },
  );
  assert.equal(reason, undefined);
});

test("createMixedParallelSchedulingPolicy exposes a matching selector and describer", async () => {
  const ollama = createOllamaProviderDefinition(["qwen3:8b"], {
    endpoint: "http://127.0.0.1:11434",
  });
  const criticalRecommendation = {
    heavyBuildActive: false,
    highSwap: true,
    maxLocalConcurrent: 0,
    pressureLevel: "critical" as const,
    reason: "Memory pressure is critical; pausing local model workers.",
  };
  const policy = createMixedParallelSchedulingPolicy({
    recommendLocalParallelism: () => criticalRecommendation,
    getResourceSnapshot: () =>
      makeResourceSnapshot({
        pressureLevel: "critical",
        highSwap: true,
        swapUsedMb: 10_259,
      }),
    requestedConcurrency: 1,
    configured: [ollama],
    localOnly: true,
  });

  const ready: readonly ParallelStepStateV1[] = [
    {
      id: "local-1",
      title: "local-1",
      description: "local-1",
      status: "pending",
      attempts: 0,
      dependencies: [],
      route: { providerId: "ollama", modelId: "qwen3:8b", routeId: "ollama" },
    },
  ];
  const ctx = { running: [], availableSlots: 1 };
  assert.deepEqual(policy.selectNextSteps(ready, ctx), []);
  assert.match(
    policy.describeUnschedulable(ready, ctx) ?? "",
    /memory pressure is critical/iu,
  );
});

test("computeParallelResourceLimit applies CPU/loadavg throttling only to local workers while preserving memory, swap, disk, heavy-build, and cooldown guards everywhere", () => {
  const healthy = makeResourceSnapshot({
    freeMemoryMb: 8_192,
    freePercent: 50,
    totalMemoryMb: 16_384,
  });

  // Remote/adapter workers on a 2-vCPU Windows runner or busy 3-core macOS runner
  // are I/O-bound and must NOT be clamped to 1 by cpus - 1 or loadavg.
  assert.equal(
    computeParallelResourceLimit({
      maxConcurrency: 2,
      snapshot: healthy,
      hasLocalWorker: false,
      hasRemoteWorker: true,
      activeProviderIds: ["openai", "anthropic"],
      cooldownProviderIds: new Set(),
      cpuCount: 2,
      loadAvg1m: 1.9,
    }),
    2,
  );
  assert.equal(
    computeParallelResourceLimit({
      maxConcurrency: 3,
      snapshot: healthy,
      hasLocalWorker: false,
      hasRemoteWorker: true,
      activeProviderIds: ["openai", "anthropic"],
      cooldownProviderIds: new Set(),
      cpuCount: 3,
      loadAvg1m: 2.8,
    }),
    3,
  );

  // Local workers ARE throttled by cpus - 1 and high 1-minute CPU loadavg.
  assert.equal(
    computeParallelResourceLimit({
      maxConcurrency: 4,
      snapshot: makeResourceSnapshot({
        totalMemoryMb: 65_536,
        freeMemoryMb: 32_768,
        freePercent: 50,
      }),
      hasLocalWorker: true,
      hasRemoteWorker: false,
      activeProviderIds: ["ollama"],
      cooldownProviderIds: new Set(),
      cpuCount: 4,
      loadAvg1m: 3.2,
    }),
    1,
  );
  assert.equal(
    computeParallelResourceLimit({
      maxConcurrency: 4,
      snapshot: makeResourceSnapshot({
        totalMemoryMb: 65_536,
        freeMemoryMb: 32_768,
        freePercent: 50,
      }),
      hasLocalWorker: true,
      hasRemoteWorker: false,
      activeProviderIds: ["ollama"],
      cooldownProviderIds: new Set(),
      cpuCount: 2,
      loadAvg1m: 0.1,
    }),
    1,
  );

  // Disk, memory pressure, heavy-build, and cooldown guards still throttle non-local runs.
  assert.equal(
    computeParallelResourceLimit({
      maxConcurrency: 4,
      snapshot: healthy,
      hasLocalWorker: false,
      hasRemoteWorker: true,
      activeProviderIds: ["openai"],
      cooldownProviderIds: new Set(),
      freeDiskBytes: 1_200_000_000,
    }),
    1,
  );
  assert.equal(
    computeParallelResourceLimit({
      maxConcurrency: 4,
      snapshot: makeResourceSnapshot({
        pressureLevel: "critical",
        freeMemoryMb: 8_192,
        freePercent: 50,
      }),
      hasLocalWorker: false,
      hasRemoteWorker: true,
      activeProviderIds: ["openai", "anthropic"],
      cooldownProviderIds: new Set(),
    }),
    2,
  );
  assert.equal(
    computeParallelResourceLimit({
      maxConcurrency: 4,
      snapshot: makeResourceSnapshot({
        platform: "win32",
        freeMemoryMb: 600,
        totalMemoryMb: 7_168,
      }),
      hasLocalWorker: false,
      hasRemoteWorker: true,
      activeProviderIds: ["openai", "anthropic"],
      cooldownProviderIds: new Set(),
    }),
    1,
  );
});

test("A1-01/A1-07: DesktopOrchestratorRuntimeV1 blocks worker lying about requiredFiles before approvalBroker/approveWrite", async () => {
  const { repoPath, hostGit } = createRepo();
  const baseSha = runGit(repoPath, ["rev-parse", "HEAD"]).trim();
  const runtime = new DesktopOrchestratorRuntimeV1({
    hostGit,
  });
  let approveWriteCalled = false;

  const { result } = await runtime.runWorkPackage({
    repoPath,
    workPackageInput: {
      identity: {
        workPackageId: "wp-bypass-req",
        taskId: "task-bypass-req",
        runId: "run-bypass-req",
      },
      intent: {
        goal: "Update src/expected.mjs",
        requiredFiles: ["src/expected.mjs"],
      },
      context: {
        workspaceId: "ws-1",
        baseBranch: "main",
        baseHeadSha: baseSha,
      },
      authority: {
        workerWritablePaths: ["src/**"],
        verifierProtectedPaths: [],
      },
      execution: {
        maxLocalRepairAttempts: 0,
        allowCloudEscalation: false,
        maxSpendUsd: 1,
      },
      verification: {
        commands: ["true"],
        requireDiff: true,
      },
    },
    estimatedArchitectSpendUsd: null,
    estimatedLocalWorkerSpendUsd: null,
    estimatedVerifierSpendUsd: null,
    runArchitect: async () => ({
      summary: "Plan",
      intent: { requiredFiles: [] }, // Attempt to drop owner requiredFiles
    }),
    runLocalWorker: async (pkg) => {
      mkdirSync(join(pkg.context.worktreePath, "src"), { recursive: true });
      writeFileSync(
        join(pkg.context.worktreePath, "src", "other.mjs"),
        "export const ok = true;\n",
      );
      return {
        // Untrusted worker falsely claims it touched src/expected.mjs.
        changedFiles: ["src/expected.mjs", "src/other.mjs"],
        providerId: "ollama",
        modelId: "qwen",
      };
    },
    verifierCommandRunner: async () => ({
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      timedOut: false,
      durationMs: 1,
    }),
    mergeGate: {
      approveWrite: async () => {
        approveWriteCalled = true;
        return { approved: true, alwaysAllow: false };
      },
    },
  });

  assert.equal(result.verified, false);
  assert.equal(result.merged, false);
  assert.equal(approveWriteCalled, false);
  assert.deepEqual(result.workPackage.intent.requiredFiles, [
    "src/expected.mjs",
  ]);
  assert.match(result.lastVerification?.summary ?? "", /src\/expected\.mjs/u);
});

test("A1-01/A1-07: mergeVerifiedGoal checks requiredFiles BEFORE input.confirm and populates workPackage.intent.requiredFiles on valid merge", async () => {
  const { repoPath, hostGit } = createRepo();
  const baseSha = runGit(repoPath, ["rev-parse", "HEAD"]).trim();
  const runtime = new DesktopOrchestratorRuntimeV1({
    hostGit,
  });

  // 1. Sequential goal in awaiting_merge_approval whose commit did NOT touch requiredFiles.
  const wtMissing = await prepareGitWorktree({
    hostGit,
    repoPath,
    workPackageId: "goal-missing-req",
    baseBranch: "main",
  });
  mkdirSync(join(wtMissing.worktreePath, "src"), { recursive: true });
  writeFileSync(
    join(wtMissing.worktreePath, "src", "other.mjs"),
    "export const x = 1;\n",
  );
  runGit(wtMissing.worktreePath, ["add", "-A"]);
  runGit(wtMissing.worktreePath, ["commit", "-q", "-m", "other change"]);
  const missingSha = runGit(wtMissing.worktreePath, [
    "rev-parse",
    "HEAD",
  ]).trim();

  const goalStore = await runtime.getGoalRunStore();
  await goalStore.save({
    schemaVersion: 1,
    goalRunId: "goal-missing-req",
    goal: "Update src/expected.mjs",
    workspaceId: "ws-1",
    projectId: "proj-1",
    repoPath,
    baseBranch: "main",
    baseHeadSha: baseSha,
    worktreeBranch: wtMissing.worktreeBranch,
    worktreePath: wtMissing.worktreePath,
    runUntilComplete: true,
    status: "awaiting_merge_approval",
    steps: [
      {
        id: "step-1",
        title: "Update expected",
        description: "Edit src/expected.mjs",
        status: "completed",
        attempts: 1,
        dependencies: [],
        requiredFiles: ["src/expected.mjs"],
        commitSha: missingSha,
      },
    ],
    currentStepIndex: 1,
    elapsedMs: 10,
    spentUsd: 0,
    maxSpendUsd: 1,
    consecutiveFailures: 0,
    maxConsecutiveFailures: 3,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
    finalVerification: {
      passed: true,
      summary: "Verified",
      commitSha: missingSha,
      checks: [{ command: "true", passed: true, exitCode: 0 }],
    },
  });

  let confirmCalled = false;
  let gateCalled = false;
  await assert.rejects(
    () =>
      runtime.mergeVerifiedGoal({
        goalRunId: "goal-missing-req",
        projectId: "proj-1",
        confirm: async () => {
          confirmCalled = true;
        },
        writeGate: {
          run: async () => {
            gateCalled = true;
            return { status: "done" };
          },
        } as never,
      }),
    /src\/expected\.mjs/u,
  );
  assert.equal(
    confirmCalled,
    false,
    "confirm must NOT be shown when required file is missing",
  );
  assert.equal(
    gateCalled,
    false,
    "writeGate must NOT run when required file is missing",
  );
  assert.equal(runGit(repoPath, ["rev-parse", "HEAD"]).trim(), baseSha);

  // 2. Parallel goal whose verified commit DID touch requiredFiles merges cleanly and lists requiredFiles.
  const wtValid = await prepareGitWorktree({
    hostGit,
    repoPath,
    workPackageId: "goal-valid-req",
    baseBranch: "main",
  });
  mkdirSync(join(wtValid.worktreePath, "src"), { recursive: true });
  writeFileSync(
    join(wtValid.worktreePath, "src", "expected.mjs"),
    "export const ok = true;\n",
  );
  runGit(wtValid.worktreePath, ["add", "-A"]);
  runGit(wtValid.worktreePath, ["commit", "-q", "-m", "expected change"]);
  const validSha = runGit(wtValid.worktreePath, ["rev-parse", "HEAD"]).trim();

  const parStore = new ParallelRunStoreV1();
  // Create parallel goal via runParallelCampaign with requiredFiles & check mergeVerifiedGoal path
  let observedFields: readonly { label: string; value: string }[] = [];
  const parallelRuntime = new DesktopOrchestratorRuntimeV1({
    hostGit,
  });
  const campaignState = await parallelRuntime.runParallelCampaign({
    goalRunId: "goal-parallel-valid-req",
    repoPath,
    author: AUTHOR,
    projectId: "proj-1",
    owner: { conversationId: "conv-1" },
    goal: "Parallel required file",
    workspaceId: "ws-1",
    baseBranch: "main",
    verificationCommands: ["pnpm test"],
    requiredFiles: ["src/expected.mjs"],
    estimatePlanSpendUsd: null,
    estimateStepSpendUsd: null,
    estimateIntegrationSpendUsd: null,
    planSteps: async () => ({
      steps: [
        {
          id: "s1",
          title: "Write expected",
          description: "Write src/expected.mjs",
          requiredFiles: ["./src\\\\expected.mjs"],
        },
      ],
    }),
    runLocalWorker: async (pkg) => {
      mkdirSync(join(pkg.context.worktreePath, "src"), { recursive: true });
      writeFileSync(
        join(pkg.context.worktreePath, "src", "expected.mjs"),
        "export const ok = true;\n",
      );
      return {
        changedFiles: ["src/expected.mjs"],
        providerId: "ollama",
        modelId: "qwen",
      };
    },
    verifierCommandRunner: async () => ({
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      timedOut: false,
      durationMs: 1,
    }),
    runArchitectReview: async () => ({ approved: true, feedback: "ok" }),
    requestMergeApproval: async () => ({
      approved: false,
      reason: "defer to mergeVerifiedGoal",
    }),
    executeMerge: async () => {
      throw new Error("should defer");
    },
  });
  assert.equal(campaignState.status, "awaiting_merge_approval");

  let validConfirmCalled = false;
  const mergedGoal = await parallelRuntime.mergeVerifiedGoal({
    goalRunId: "goal-parallel-valid-req",
    projectId: "proj-1",
    confirm: async () => {
      validConfirmCalled = true;
    },
    writeGate: {
      run: async (
        request: {
          readonly fields: readonly { label: string; value: string }[];
        },
        execute: () => Promise<unknown>,
      ) => {
        observedFields = request.fields;
        const result = await execute();
        return { status: "executed", result };
      },
    } as never,
  });
  assert.equal(validConfirmCalled, true);
  assert.equal(mergedGoal.status, "completed");
  assert.equal(
    observedFields.find((f) => f.label === "Required files")?.value,
    "src/expected.mjs",
  );
  void parStore;
  void validSha;
});

test("A1-01/A1-07: DesktopOrchestratorRuntimeV1.runParallelCampaign enforces step and integration requiredFiles before awaiting_merge_approval", async () => {
  const { repoPath, hostGit } = createRepo();
  const runtime = new DesktopOrchestratorRuntimeV1({
    hostGit,
  });
  let approvalCalled = false;

  // Step fails when Git diff does not touch step.requiredFiles.
  const stepMissing = await runtime.runParallelCampaign({
    goalRunId: "par-step-missing",
    repoPath,
    author: AUTHOR,
    goal: "Step missing required file",
    workspaceId: "ws-1",
    baseBranch: "main",
    verificationCommands: ["pnpm test"],
    estimatePlanSpendUsd: null,
    estimateStepSpendUsd: null,
    estimateIntegrationSpendUsd: null,
    planSteps: async () => ({
      steps: [
        {
          id: "s1",
          title: "Edit expected",
          description: "Edit src/expected.mjs",
          requiredFiles: ["src/expected.mjs"],
        },
      ],
    }),
    runLocalWorker: async (pkg) => {
      mkdirSync(join(pkg.context.worktreePath, "src"), { recursive: true });
      writeFileSync(
        join(pkg.context.worktreePath, "src", "wrong.mjs"),
        "export const wrong = true;\n",
      );
      return {
        changedFiles: ["src/expected.mjs", "src/wrong.mjs"],
        providerId: "ollama",
        modelId: "qwen",
      };
    },
    verifierCommandRunner: async () => ({
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      timedOut: false,
      durationMs: 1,
    }),
    requestMergeApproval: async () => {
      approvalCalled = true;
      return { approved: true };
    },
    executeMerge: async () => ({ mergeCommitSha: "nope" }),
  });
  assert.equal(stepMissing.status, "failed");
  assert.equal(approvalCalled, false);
  assert.match(stepMissing.steps[0]?.lastError ?? "", /src\/expected\.mjs/u);

  // Campaign-level requiredFiles missed at integration blocks awaiting_merge_approval.
  const intMissing = await runtime.runParallelCampaign({
    goalRunId: "par-int-missing",
    repoPath,
    author: AUTHOR,
    goal: "Campaign missing required file at integration",
    workspaceId: "ws-1",
    baseBranch: "main",
    verificationCommands: ["pnpm test"],
    requiredFiles: ["src/campaign-required.mjs"],
    estimatePlanSpendUsd: null,
    estimateStepSpendUsd: null,
    estimateIntegrationSpendUsd: null,
    planSteps: async () => ({
      steps: [
        {
          id: "s1",
          title: "Edit step file",
          description: "Edit src/step.mjs",
          requiredFiles: ["src/step.mjs"],
        },
      ],
    }),
    runLocalWorker: async (pkg) => {
      mkdirSync(join(pkg.context.worktreePath, "src"), { recursive: true });
      writeFileSync(
        join(pkg.context.worktreePath, "src", "step.mjs"),
        "export const step = true;\n",
      );
      return {
        changedFiles: ["src/step.mjs"],
        providerId: "ollama",
        modelId: "qwen",
      };
    },
    verifierCommandRunner: async () => ({
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      timedOut: false,
      durationMs: 1,
    }),
    requestMergeApproval: async () => {
      approvalCalled = true;
      return { approved: true };
    },
    executeMerge: async () => ({ mergeCommitSha: "nope" }),
  });
  assert.equal(intMissing.status, "failed");
  assert.equal(approvalCalled, false);
  assert.match(intMissing.lastError ?? "", /src\/campaign-required\.mjs/u);
});

test("A1-04: recordParallelStepScorecard omits costUsd instead of coercing unknown spend to 0", async () => {
  const { repoPath, hostGit } = createRepo();
  const recorded: Record<string, unknown>[] = [];
  const runtime = new DesktopOrchestratorRuntimeV1({
    hostGit,
    scorecard: {
      recordVerifiedTaskOutcome: (entry: Record<string, unknown>) => {
        recorded.push(entry);
      },
    } as never,
  });

  // 1. Passing step with omitted actualSpendUsd
  await runtime.runParallelCampaign({
    goalRunId: "par-scorecard-unpriced",
    repoPath,
    author: AUTHOR,
    goal: "Unpriced scorecard step",
    workspaceId: "ws-1",
    baseBranch: "main",
    verificationCommands: ["pnpm test"],
    estimatePlanSpendUsd: null,
    estimateStepSpendUsd: null,
    estimateIntegrationSpendUsd: null,
    planSteps: async () => ({
      steps: [{ id: "s1", title: "Step", description: "Edit a.txt" }],
    }),
    runLocalWorker: async (pkg) => {
      writeFileSync(join(pkg.context.worktreePath, "a.txt"), "hello\n");
      return {
        changedFiles: ["a.txt"],
        providerId: "ollama",
        modelId: "qwen",
      };
    },
    verifierCommandRunner: async () => ({
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      timedOut: false,
      durationMs: 1,
    }),
    requestMergeApproval: async () => ({ approved: false }),
    executeMerge: async () => ({ mergeCommitSha: "unused" }),
  });

  // 2. Read-only violation with omitted actualSpendUsd
  await runtime.runParallelCampaign({
    goalRunId: "par-scorecard-ro-violation",
    repoPath,
    author: AUTHOR,
    goal: "Read-only violation unpriced",
    workspaceId: "ws-1",
    baseBranch: "main",
    verificationCommands: ["pnpm test"],
    estimatePlanSpendUsd: null,
    estimateStepSpendUsd: null,
    estimateIntegrationSpendUsd: null,
    planSteps: async () => ({
      steps: [
        {
          id: "ro",
          title: "Read only",
          description: "Inspect",
          readOnly: true,
        },
      ],
    }),
    runLocalWorker: async (pkg) => {
      writeFileSync(join(pkg.context.worktreePath, "dirty.txt"), "dirty\n");
      return {
        changedFiles: ["dirty.txt"],
        providerId: "ollama",
        modelId: "qwen",
      };
    },
    verifierCommandRunner: async () => ({
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      timedOut: false,
      durationMs: 1,
    }),
    requestMergeApproval: async () => ({ approved: false }),
    executeMerge: async () => ({ mergeCommitSha: "unused" }),
  });

  assert.equal(recorded.length, 2);
  assert.equal(recorded[0]?.["passed"], true);
  assert.equal("costUsd" in recorded[0]!, false);
  assert.equal(recorded[1]?.["passed"], false);
  assert.equal("costUsd" in recorded[1]!, false);
});

test("A1-05: rtProvisionWorktreeDependencies refuses escaping symlinks, rolls back staging on abort, skips lockfile drift, and adds local git exclude", async () => {
  // 1. Non-ignored repo adds node_modules/ and packages/*/node_modules/ to info/exclude so git status stays clean.
  {
    const { repoPath, hostGit } = createRepo();
    mkdirSync(join(repoPath, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(repoPath, "node_modules", "dep", "index.js"), "1;\n");
    mkdirSync(join(repoPath, "packages", "pkg-a"), { recursive: true });
    writeFileSync(join(repoPath, "packages", "pkg-a", "package.json"), "{}\n");
    runGit(repoPath, ["add", "packages/pkg-a/package.json"]);
    runGit(repoPath, ["commit", "-q", "-m", "add pkg-a"]);
    mkdirSync(join(repoPath, "packages", "pkg-a", "node_modules", "sub"), {
      recursive: true,
    });
    writeFileSync(
      join(repoPath, "packages", "pkg-a", "node_modules", "sub", "index.js"),
      "2;\n",
    );

    const worktree = await prepareGitWorktree({
      hostGit,
      repoPath,
      workPackageId: "exclude-test",
    });
    await rtProvisionWorktreeDependencies({} as never, worktree.worktreePath);

    assert.ok(
      existsSync(
        join(worktree.worktreePath, "node_modules", "dep", "index.js"),
      ),
    );
    assert.ok(
      existsSync(
        join(
          worktree.worktreePath,
          "packages",
          "pkg-a",
          "node_modules",
          "sub",
          "index.js",
        ),
      ),
    );
    assert.equal(
      runGit(worktree.worktreePath, ["status", "--porcelain=v1", "-uall"]),
      "",
      "git status must stay clean after cloning into a repo without .gitignore",
    );
  }

  // 2. Lockfile parity mismatch (different SHA-256 or one-sided lockfile) skips cloning cleanly.
  {
    const { repoPath, hostGit } = createRepo();
    writeFileSync(join(repoPath, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    runGit(repoPath, ["add", "pnpm-lock.yaml"]);
    runGit(repoPath, ["commit", "-q", "-m", "lock v1"]);
    const worktree = await prepareGitWorktree({
      hostGit,
      repoPath,
      workPackageId: "lock-drift",
    });
    // Main checkout lockfile advances after worktree branched.
    writeFileSync(
      join(repoPath, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n# drifted\n",
    );
    mkdirSync(join(repoPath, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(repoPath, "node_modules", "dep", "index.js"), "1;\n");

    await rtProvisionWorktreeDependencies({} as never, worktree.worktreePath);
    assert.equal(
      existsSync(join(worktree.worktreePath, "node_modules")),
      false,
      "lockfile mismatch must skip cloning",
    );

    // One-sided lockfile (worktree lacks lockfile, repo has lockfile).
    rmSync(join(worktree.worktreePath, "pnpm-lock.yaml"));
    await rtProvisionWorktreeDependencies({} as never, worktree.worktreePath);
    assert.equal(
      existsSync(join(worktree.worktreePath, "node_modules")),
      false,
      "one-sided lockfile must skip cloning",
    );
  }

  // 3. Escaping absolute, relative, and chained symlinks are refused and leave no staging or node_modules.
  for (const kind of ["absolute", "relative", "chained"] as const) {
    const { repoPath, hostGit } = createRepo();
    const outsideDir = mkdtempSync(join(tmpdir(), "teyrin-outside-"));
    const outsideFile = join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "secret\n");
    const worktree = await prepareGitWorktree({
      hostGit,
      repoPath,
      workPackageId: `escape-${kind}`,
    });
    mkdirSync(join(repoPath, "node_modules"), { recursive: true });
    if (kind === "absolute") {
      if (process.platform === "win32") {
        symlinkSync(
          outsideDir,
          join(repoPath, "node_modules", "evil-abs"),
          "junction",
        );
      } else {
        symlinkSync(outsideFile, join(repoPath, "node_modules", "evil-abs"));
      }
    } else if (kind === "relative") {
      try {
        symlinkSync(
          "../../../../outside-secret.txt",
          join(repoPath, "node_modules", "evil-rel"),
        );
      } catch (error: unknown) {
        if (
          process.platform !== "win32" ||
          (error as NodeJS.ErrnoException).code !== "EPERM"
        ) {
          throw error;
        }
        symlinkSync(
          join(repoPath, "..", ".."),
          join(repoPath, "node_modules", "evil-rel"),
          "junction",
        );
      }
    } else if (process.platform === "win32") {
      const hop2 = join(repoPath, "node_modules", "hop-2");
      symlinkSync(outsideDir, hop2, "junction");
      symlinkSync(hop2, join(repoPath, "node_modules", "hop-1"), "junction");
    } else {
      symlinkSync(outsideFile, join(repoPath, "node_modules", "hop-2"));
      symlinkSync("./hop-2", join(repoPath, "node_modules", "hop-1"));
    }

    await assert.rejects(
      () => rtProvisionWorktreeDependencies({} as never, worktree.worktreePath),
      /outside|escaping/iu,
    );
    assert.equal(
      existsSync(join(worktree.worktreePath, "node_modules")),
      false,
    );
    const stagingLeftovers = readdirSync(worktree.worktreePath).filter((name) =>
      name.startsWith(".node_modules.teyrin-staging-"),
    );
    assert.deepEqual(stagingLeftovers, []);
    rmSync(outsideDir, { recursive: true, force: true });
  }

  // 4. Aborted signal leaves no staging directory and no node_modules.
  {
    const { repoPath, hostGit } = createRepo();
    mkdirSync(join(repoPath, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(repoPath, "node_modules", "dep", "index.js"), "1;\n");
    const worktree = await prepareGitWorktree({
      hostGit,
      repoPath,
      workPackageId: "abort-clone",
    });
    const controller = new AbortController();
    controller.abort();
    await rtProvisionWorktreeDependencies(
      {} as never,
      worktree.worktreePath,
      controller.signal,
    );
    assert.equal(
      existsSync(join(worktree.worktreePath, "node_modules")),
      false,
    );
    const stagingLeftovers = readdirSync(worktree.worktreePath).filter((name) =>
      name.startsWith(".node_modules.teyrin-staging-"),
    );
    assert.deepEqual(stagingLeftovers, []);
    void lstatSync;
  }
});

test("rtProvisionWorktreeDependencies clones .asar archives inside node_modules as regular files", async () => {
  const { repoPath, hostGit } = createRepo();
  const asarDir = join(repoPath, "node_modules", "electron", "dist");
  mkdirSync(asarDir, { recursive: true });
  const asarSource = join(asarDir, "default_app.asar");
  writeFileSync(asarSource, "NOT_A_REAL_ASAR_ARCHIVE");

  const worktree = await prepareGitWorktree({
    hostGit,
    repoPath,
    workPackageId: "asar-file-clone",
  });

  await rtProvisionWorktreeDependencies({} as never, worktree.worktreePath);
  const clonedAsar = join(
    worktree.worktreePath,
    "node_modules",
    "electron",
    "dist",
    "default_app.asar",
  );
  assert.equal(existsSync(clonedAsar), true);
  assert.equal(lstatSync(clonedAsar).isFile(), true);
});

test("hydrateOfflinePnpmWorktree excludes node_modules cleanly and returns false when aborted", async () => {
  const { repoPath, hostGit } = createRepo();
  const worktree = await prepareGitWorktree({
    hostGit,
    repoPath,
    workPackageId: "offline-hydrate-exclude",
  });
  const abortController = new AbortController();
  abortController.abort();
  const abortedOk = await hydrateOfflinePnpmWorktree({
    hostGit,
    signal: abortController.signal,
    worktreePath: worktree.worktreePath,
  });
  assert.equal(abortedOk, false);

  // Without lockfile/deps in temp fixture, offline pnpm exits cleanly without mutating git status.
  await hydrateOfflinePnpmWorktree({
    hostGit,
    worktreePath: worktree.worktreePath,
  });
  assert.equal(
    runGit(worktree.worktreePath, ["status", "--porcelain=v1", "-uall"]),
    "",
  );
  const excludeFile = join(repoPath, ".git", "info", "exclude");
  const excludeContents = readFileSync(excludeFile, "utf8");
  assert.match(excludeContents, /node_modules\//u);
});

/** Two helpers who both rewrote notes.txt, and a check that needs their work. */
async function runClashingCampaign(
  settle: (worktree: string, pkg: WorkPackageV1) => void,
) {
  const { repoPath, hostGit } = createRepo();
  writeFileSync(join(repoPath, "notes.txt"), "start\n", "utf8");
  runGit(repoPath, ["add", "."]);
  runGit(repoPath, ["commit", "-q", "-m", "notes"]);
  const joins: WorkPackageV1[] = [];
  const instructions = new Map<string, string>();
  const runtime = new DesktopOrchestratorRuntimeV1({ hostGit });
  const state = await runtime.runParallelCampaign({
    goalRunId: "par-clash",
    repoPath,
    goal: "Add prices and dates, then check everything",
    workspaceId: "ws-1",
    baseBranch: "main",
    estimatePlanSpendUsd: null,
    estimateStepSpendUsd: null,
    verificationCommands: ["node --test"],
    planSteps: async () => ({
      steps: [
        {
          id: "prices",
          title: "Add prices",
          description: "Add prices",
          targetFiles: ["notes.txt"],
        },
        {
          id: "dates",
          title: "Add dates",
          description: "Add dates",
          targetFiles: ["dates.txt"],
        },
        {
          id: "check",
          title: "Check everything",
          description: "Check",
          dependencies: ["prices", "dates"],
        },
      ],
    }),
    runLocalWorker: async (pkg) => {
      const worktree = pkg.context.worktreePath;
      const id = pkg.identity.workPackageId.replace("par-clash-", "");
      if (id.startsWith("join-")) {
        joins.push(pkg);
        // The helper starts from a normal worktree, not a half-done merge.
        assert.equal(runGit(worktree, ["status", "--porcelain"]), "");
        settle(worktree, pkg);
      } else {
        instructions.set(id, pkg.intent.summary);
        if (id === "check") {
          writeFileSync(join(worktree, "checked.txt"), "yes\n", "utf8");
        } else {
          writeFileSync(join(worktree, "notes.txt"), `start\n${id}\n`, "utf8");
          if (id === "dates")
            writeFileSync(join(worktree, "dates.txt"), "dates\n", "utf8");
        }
      }
      return {
        changedFiles: [],
        providerId: "fixture",
        modelId: "fixture",
        actualSpendUsd: 0,
      };
    },
    verifierCommandRunner: async () => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
      durationMs: 1,
      timedOut: false,
    }),
    requestMergeApproval: async () => ({
      approved: true,
      approvedBy: "owner",
    }),
    executeMerge: async ({ commitSha }) => {
      assert.ok(commitSha);
      runGit(repoPath, ["merge", "--ff-only", commitSha]);
      return {
        mergeCommitSha: runGit(repoPath, ["rev-parse", "HEAD"]),
        summary: "ok",
      };
    },
  });
  return { instructions, joins, repoPath, state };
}

test("two helpers who change the same lines have their work joined, once, and the run finishes", async () => {
  const { instructions, joins, repoPath, state } = await runClashingCampaign(
    (worktree) => {
      const file = join(worktree, "notes.txt");
      assert.match(readFileSync(file, "utf8"), /^<{7} /mu);
      writeFileSync(file, "start\nprices\ndates\n", "utf8");
    },
  );
  assert.equal(state.lastError, undefined);
  assert.equal(state.status, "completed");
  assert.equal(
    runGit(repoPath, ["show", "main:notes.txt"]),
    "start\nprices\ndates",
  );
  assert.equal(runGit(repoPath, ["show", "main:checked.txt"]), "yes");
  // The last step settled the clash, so the final join does not repeat it.
  assert.equal(joins.length, 1);
  assert.deepEqual(joins[0]!.intent.targetFiles, ["notes.txt"]);
  assert.match(joins[0]!.intent.summary, /Add prices: notes\.txt/u);
  // The markers never reach the project's history.
  assert.equal(
    runGit(repoPath, ["log", "main", "--format=%h", "-S<<<<<<< "]),
    "",
  );
  // Each helper is told what the others are doing; finished work is not listed.
  assert.match(
    instructions.get("prices") ?? "",
    /- Add dates \(dates\.txt\)\n- Check everything/u,
  );
  assert.doesNotMatch(instructions.get("check") ?? "", /other helpers/u);
});

test("a clash nobody can join stops the run in plain words and leaves the project alone", async () => {
  const { joins, repoPath, state } = await runClashingCampaign((worktree) => {
    // Leaves the markers in place.
    const file = join(worktree, "notes.txt");
    writeFileSync(file, `${readFileSync(file, "utf8")}more\n`, "utf8");
  });
  assert.equal(state.status, "failed");
  assert.ok(joins.length >= 1);
  assert.match(
    JSON.stringify(state),
    /Two helpers changed the same part of notes\.txt and the changes could not be joined safely\. Your project was not changed\./u,
  );
  assert.equal(runGit(repoPath, ["show", "main:notes.txt"]), "start");
});
