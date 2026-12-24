import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  estimatePromptWorkShapeV1,
  resolveAutoChatMode,
} from "../src/main/chat-auto-mode.js";
import { createParallelRoutedWorker } from "../src/main/founder-runtime-orchestrator.js";
import { HostGit } from "../src/main/host-git.js";
import { evaluateOrchestrationActivationV1 } from "../src/main/orchestrator/activation-policy.js";
import {
  collectWorktreeReviewDiff,
  executePolicyGatedMerge,
  prepareGitWorktree,
  splitDiffIntoReviewChunks,
} from "../src/main/orchestrator/git-worktree.js";
import {
  buildOrchestratorWorkerTools,
  executeOrchestratorWorkerToolCall,
} from "../src/main/orchestrator-worker-tools.js";
import type { WorkPackageV1 } from "@teyrin/task-runtime";

test("evaluateOrchestrationActivationV1 keeps small edits single-agent and gates parallel runs on non-overlapping subtasks", () => {
  assert.equal(
    evaluateOrchestrationActivationV1({
      estimatedFiles: 1,
      hasIndependentSubtasks: false,
      hasOverlappingFiles: false,
      prompt: "Fix a small typo in README.md",
      subtaskCount: 1,
    }).mode,
    "single_agent",
  );
  assert.equal(
    evaluateOrchestrationActivationV1({
      estimatedFiles: 4,
      hasIndependentSubtasks: true,
      hasOverlappingFiles: true,
      prompt: "Refactor auth and session handling",
      subtaskCount: 2,
    }).mode,
    "sequential_plan",
  );
  const parallel = evaluateOrchestrationActivationV1({
    estimatedFiles: 6,
    hasIndependentSubtasks: true,
    hasOverlappingFiles: false,
    prompt: "Implement backend endpoint, CLI command, and docs",
    subtaskCount: 3,
  });
  assert.equal(parallel.mode, "parallel_orchestrate");
  assert.equal(parallel.maxConcurrency, 3);
});

test("splitDiffIntoReviewChunks splits >24 KB multi-file diffs along file boundaries cleanly", () => {
  const bigSectionA = `diff --git a/a.ts b/a.ts\n${"+const a = 1;\n".repeat(900)}`;
  const bigSectionB = `diff --git a/b.ts b/b.ts\n${"+const b = 2;\n".repeat(900)}`;
  const combined = `${bigSectionA}${bigSectionB}`;
  assert.ok(combined.length > 24_000);

  const chunks = splitDiffIntoReviewChunks(combined, 16_000);
  assert.equal(chunks.length, 2);
  assert.deepEqual(chunks[0]?.files, ["a.ts"]);
  assert.deepEqual(chunks[1]?.files, ["b.ts"]);
  assert.match(chunks[0]?.text ?? "", /Review Chunk 1\/2/u);
  assert.match(chunks[1]?.text ?? "", /Review Chunk 2\/2/u);
});

test("orchestrator worker tools expose code_lookup, code_repo_map, and code_diagnostics", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-orch-tools-"));
  try {
    writeFileSync(
      join(dir, "sample.ts"),
      "export function calculateTax(amount: number): number { return amount * 0.2; }\n",
    );
    const tools = buildOrchestratorWorkerTools({ writable: true });
    for (const requiredName of [
      "code_lookup",
      "code_repo_map",
      "code_diagnostics",
    ]) {
      assert.ok(
        tools.some((t) => t.name === requiredName),
        `Missing tool ${requiredName}`,
      );
    }
    const lookupRes = await executeOrchestratorWorkerToolCall({
      authority: { allowedWritePaths: ["."], forbiddenPaths: [] } as never,
      boundaryViolations: new Set(),
      call: {
        argumentsJson: JSON.stringify({ query: "calculateTax" }),
        id: "call-1",
        name: "code_lookup",
        type: "tool_call",
      },
      changedFiles: new Set(),
      verificationCommands: [],
      worktreePath: dir,
      writable: true,
    });
    assert.equal(lookupRes.ok, true);
    assert.match(lookupRes.resultBlock.content, /calculateTax/u);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("resolveAutoChatMode uses activation policy to keep small/trivial edits single-agent", () => {
  assert.equal(
    resolveAutoChatMode(
      "Fix a quick fix typo across the README and update the note",
      true,
    ),
    "build",
  );
  assert.equal(
    resolveAutoChatMode(
      "Implement backend endpoint, CLI flag, and documentation",
      true,
      { parallelExecutionAllowed: false },
    ),
    "build",
  );
  // Single-file/overlapping multi-step prompt stays in build mode.
  assert.equal(
    resolveAutoChatMode(
      "Update the parser and add validation in this one file sequentially",
      true,
    ),
    "build",
  );
  // Multi-file cross-layer independent prompt activates orchestrate mode.
  assert.equal(
    resolveAutoChatMode(
      "Implement the backend API endpoint in apps/desktop/src/main/server.ts, update the frontend UI in apps/desktop/src/renderer/App.tsx, and add Playwright tests in apps/desktop/tests/ui/app.spec.ts end-to-end",
      true,
    ),
    "orchestrate",
  );
});

test("createParallelRoutedWorker threads platform override fail-closed on win32 external CLI engines", async () => {
  const worker = createParallelRoutedWorker({
    applyModelEditsInWorktree: async () => {
      throw new Error("should not dispatch external CLI on win32");
    },
    classification: "internal",
    configured: [
      {
        displayName: "Claude CLI",
        id: "claude-cli",
        policy: {
          dataPolicy: {
            allowedClassifications: ["public", "internal", "confidential"],
          },
          endpointProfile: { permittedModels: ["sonnet"] },
        },
      } as never,
    ],
    platform: "win32",
  });
  await assert.rejects(
    () =>
      worker(
        {
          engine: "claude-cli",
          id: "s1",
          route: {
            label: "Claude CLI",
            modelId: "sonnet",
            providerId: "claude-cli",
            routeId: "claude-cli",
          },
          title: "Step 1",
        } as never,
        { verification: { requireDiff: true } } as never,
        {} as never,
      ),
    /windows|win32|unsupported|not permitted|blocked|containment|cannot run/iu,
  );
});

test("collectWorktreeReviewDiff requests sufficient maxOutputBytes for large diffs", async () => {
  const seenMaxBytes: number[] = [];
  const largeDiff = `${"diff --git a/src/a.ts b/src/a.ts\n"}${"+line\n".repeat(6_000)}`;
  const fakeHostGit = {
    async runLocalGit(
      _cwd: string,
      args: readonly string[],
      opts?: { readonly maxOutputBytes?: number },
    ) {
      seenMaxBytes.push(opts?.maxOutputBytes ?? 0);
      if (args[0] === "diff") {
        return { exitCode: 0, output: largeDiff, truncated: false };
      }
      return { exitCode: 0, output: "", truncated: false };
    },
  };
  const res = await collectWorktreeReviewDiff({
    hostGit: fakeHostGit as never,
    worktreePath: "/tmp/wt",
    baseHeadSha: "0".repeat(40),
    maxChars: 120_000,
  });
  assert.equal(res.truncated, false);
  assert.equal(res.text.length, largeDiff.trim().length);
  assert.ok(seenMaxBytes.length === 2);
  assert.ok(seenMaxBytes.every((n) => n >= 480_000));
});

test("evaluateOrchestrationActivationV1 respects explicit build mode, shared schema migrations, and parallel overhead gate", () => {
  // Explicit build mode stays single-agent even for large independent tasks.
  const explicitBuild = evaluateOrchestrationActivationV1({
    estimatedFiles: 8,
    explicitMode: "build",
    hasIndependentSubtasks: true,
    hasOverlappingFiles: false,
    prompt: "Implement backend, frontend, and tests",
    subtaskCount: 3,
  });
  assert.equal(explicitBuild.mode, "single_agent");
  assert.equal(explicitBuild.maxConcurrency, 1);
  assert.equal(explicitBuild.shouldActivateMultiAgent, false);

  // Shared schema migration forces sequential execution even with explicit orchestrate.
  const autoMigration = evaluateOrchestrationActivationV1({
    estimatedFiles: 6,
    hasIndependentSubtasks: true,
    hasOverlappingFiles: false,
    hasSharedSchemaMigration: true,
    prompt: "Update API, worker, and database schema migration",
    subtaskCount: 3,
  });
  assert.equal(autoMigration.mode, "sequential_plan");
  assert.equal(autoMigration.maxConcurrency, 1);

  const explicitMigration = evaluateOrchestrationActivationV1({
    estimatedFiles: 6,
    explicitMode: "orchestrate",
    hasIndependentSubtasks: true,
    hasOverlappingFiles: false,
    hasSharedSchemaMigration: true,
    prompt: "Update API, worker, and database schema migration",
    subtaskCount: 3,
  });
  assert.equal(explicitMigration.mode, "sequential_plan");
  assert.equal(explicitMigration.maxConcurrency, 1);
  assert.equal(explicitMigration.shouldActivateMultiAgent, true);

  // Overhead gate: 2×20s subtasks lose time against 45s overhead -> single-agent.
  const tooSmall = evaluateOrchestrationActivationV1({
    estimatedFiles: 4,
    hasIndependentSubtasks: true,
    hasOverlappingFiles: false,
    predictedSubtaskDurationSec: [20, 20],
    prompt: "Small independent updates in two modules",
    subtaskCount: 2,
  });
  assert.equal(tooSmall.mode, "single_agent");
  assert.equal(tooSmall.maxConcurrency, 1);
  assert.match(tooSmall.reason, /below the 15% threshold/iu);

  // Overhead gate: 3×90s subtasks save 50% -> parallel with concurrency 3.
  const worthwhile = evaluateOrchestrationActivationV1({
    estimatedFiles: 8,
    hasIndependentSubtasks: true,
    hasOverlappingFiles: false,
    predictedSubtaskDurationSec: [90, 90, 90],
    prompt: "Implement backend, CLI, and UI features",
    subtaskCount: 3,
  });
  assert.equal(worthwhile.mode, "parallel_orchestrate");
  assert.equal(worthwhile.maxConcurrency, 3);
  assert.equal(worthwhile.shouldActivateMultiAgent, true);
});

test("executePolicyGatedMerge blocks approval races (HEAD changed, base changed, interrupted cleanup)", async () => {
  const runGit = (cwd: string, args: readonly string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const repoPath = mkdtempSync(join(tmpdir(), "teyrin-merge-race-"));
  const hostGit = new HostGit();

  const makePkg = (
    id: string,
    worktree: Awaited<ReturnType<typeof prepareGitWorktree>>,
  ) =>
    ({
      authority: {
        allowedTools: ["write"],
        verifierProtectedPaths: [],
        workerWritablePaths: ["src"],
      },
      context: {
        baseBranch: worktree.baseBranch,
        baseHeadSha: worktree.baseHeadSha,
        relevantFiles: [],
        repoPath,
        workspaceId: "ws-race",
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
        createdAt: "2026-12-20T10:00:00.000Z",
        updatedAt: "2026-12-20T10:00:00.000Z",
        workPackageId: id,
        workspaceId: "ws-race",
      },
      intent: {
        acceptanceCriteria: ["merge only verified exact state"],
        goal: `Race test ${id}`,
        summary: `Race test ${id}`,
      },
      schemaVersion: "work-package-v1",
      status: "awaiting_merge_approval",
      verification: { commands: [], required: true },
    }) as unknown as WorkPackageV1;

  try {
    runGit(repoPath, ["init", "-q", "--initial-branch=main"]);
    runGit(repoPath, ["config", "user.email", "test@teyrin.local"]);
    runGit(repoPath, ["config", "user.name", "Teyrin Test"]);
    writeFileSync(join(repoPath, "README.md"), "# base\n", "utf8");
    runGit(repoPath, ["add", "."]);
    runGit(repoPath, ["commit", "-q", "-m", "init"]);
    const initialBaseSha = runGit(repoPath, ["rev-parse", "HEAD"]);

    // Race 1: Worktree HEAD changed after review/verification.
    const wt1 = await prepareGitWorktree({
      hostGit,
      repoPath,
      workPackageId: "race-head-changed",
    });
    mkdirSync(join(wt1.worktreePath, "src"), { recursive: true });
    writeFileSync(
      join(wt1.worktreePath, "src", "src.txt"),
      "reviewed\n",
      "utf8",
    );
    runGit(wt1.worktreePath, ["add", "-A"]);
    runGit(wt1.worktreePath, ["commit", "-q", "-m", "reviewed"]);
    const reviewedSha = runGit(wt1.worktreePath, ["rev-parse", "HEAD"]);
    writeFileSync(
      join(wt1.worktreePath, "src", "src.txt"),
      "tampered\n",
      "utf8",
    );
    runGit(wt1.worktreePath, ["add", "-A"]);
    runGit(wt1.worktreePath, ["commit", "-q", "-m", "tampered"]);

    const headMovedRes = await executePolicyGatedMerge({
      expectedWorktreeHeadSha: reviewedSha,
      hostGit,
      repoPath,
      verification: {
        checks: [],
        diffPresent: true,
        passed: true,
        summary: "ok",
      },
      workPackage: makePkg("race-head-changed", wt1),
      writeGate: {
        run: async (_req: unknown, fn: () => Promise<unknown>) => {
          try {
            const out = await fn();
            return { status: "done", result: out };
          } catch (err) {
            return {
              message: err instanceof Error ? err.message : String(err),
              status: "failed",
            };
          }
        },
      } as never,
    });
    assert.equal(headMovedRes.status, "failed");
    assert.match(
      headMovedRes.reason ?? "",
      /changed after final verification/iu,
    );
    assert.equal(runGit(repoPath, ["rev-parse", "HEAD"]), initialBaseSha);
    await hostGit.removeHostWorktree(repoPath, wt1.worktreePath);

    // Race 2: Base branch moved after approval was granted.
    const wt2 = await prepareGitWorktree({
      hostGit,
      repoPath,
      workPackageId: "race-base-changed",
    });
    mkdirSync(join(wt2.worktreePath, "src"), { recursive: true });
    writeFileSync(
      join(wt2.worktreePath, "src", "feature.txt"),
      "feature\n",
      "utf8",
    );
    runGit(wt2.worktreePath, ["add", "-A"]);
    runGit(wt2.worktreePath, ["commit", "-q", "-m", "feature"]);
    const wt2Sha = runGit(wt2.worktreePath, ["rev-parse", "HEAD"]);

    let advancedBaseSha = "";
    const baseMovedRes = await executePolicyGatedMerge({
      expectedWorktreeHeadSha: wt2Sha,
      hostGit,
      repoPath,
      verification: {
        checks: [],
        diffPresent: true,
        passed: true,
        summary: "ok",
      },
      workPackage: makePkg("race-base-changed", wt2),
      writeGate: {
        run: async (_req: unknown, fn: () => Promise<unknown>) => {
          writeFileSync(join(repoPath, "other.txt"), "concurrent\n", "utf8");
          runGit(repoPath, ["add", "other.txt"]);
          runGit(repoPath, ["commit", "-q", "-m", "base advanced"]);
          advancedBaseSha = runGit(repoPath, ["rev-parse", "HEAD"]);
          try {
            const out = await fn();
            return { status: "done", result: out };
          } catch (err) {
            return {
              message: err instanceof Error ? err.message : String(err),
              status: "failed",
            };
          }
        },
      } as never,
    });
    assert.equal(baseMovedRes.status, "failed");
    assert.match(baseMovedRes.reason ?? "", /moved from/iu);
    assert.equal(runGit(repoPath, ["rev-parse", "HEAD"]), advancedBaseSha);
    assert.equal(existsSync(join(repoPath, "src", "feature.txt")), false);
    await hostGit.removeHostWorktree(repoPath, wt2.worktreePath);

    // Race 3: Interrupted cleanup cannot transfer prior approval to a modified worktree and cleans up cleanly.
    const wt3 = await prepareGitWorktree({
      hostGit,
      repoPath,
      workPackageId: "race-cleanup",
    });
    mkdirSync(join(wt3.worktreePath, "src"), { recursive: true });
    writeFileSync(join(wt3.worktreePath, "src", "clean.txt"), "ok\n", "utf8");
    runGit(wt3.worktreePath, ["add", "-A"]);
    runGit(wt3.worktreePath, ["commit", "-q", "-m", "clean"]);
    const wt3Sha = runGit(wt3.worktreePath, ["rev-parse", "HEAD"]);

    let approvedToken:
      { readonly worktreeSha: string; readonly baseSha: string } | undefined;
    const flakyCleanupHostGit = new HostGit();
    flakyCleanupHostGit.removeHostWorktree = async () => {
      throw new Error("simulated cleanup interruption");
    };
    const mergedWithInterruptedCleanup = await executePolicyGatedMerge({
      cleanupWorktree: true,
      expectedWorktreeHeadSha: wt3Sha,
      hostGit: flakyCleanupHostGit,
      repoPath,
      verification: {
        checks: [],
        diffPresent: true,
        passed: true,
        summary: "ok",
      },
      workPackage: makePkg("race-cleanup", wt3),
      writeGate: {
        run: async (
          req: { readonly expectedHeadSha?: string },
          fn: () => Promise<unknown>,
        ) => {
          approvedToken = {
            baseSha: req.expectedHeadSha ?? "",
            worktreeSha: wt3Sha,
          };
          try {
            await fn();
            return { status: "done" };
          } catch (err) {
            return {
              message: err instanceof Error ? err.message : String(err),
              status: "failed",
            };
          }
        },
      } as never,
    });
    assert.equal(mergedWithInterruptedCleanup.status, "merged");
    // Leftover worktree still exists because cleanup was interrupted.
    assert.equal(existsSync(wt3.worktreePath), true);

    // Mutating the leftover worktree must not inherit the previous approval.
    writeFileSync(join(wt3.worktreePath, "src", "extra.txt"), "new\n", "utf8");
    runGit(wt3.worktreePath, ["add", "-A"]);
    runGit(wt3.worktreePath, ["commit", "-q", "-m", "post-cleanup edit"]);
    const reusedRes = await executePolicyGatedMerge({
      expectedWorktreeHeadSha: approvedToken!.worktreeSha,
      hostGit,
      repoPath,
      verification: {
        checks: [],
        diffPresent: true,
        passed: true,
        summary: "ok",
      },
      workPackage: makePkg("race-cleanup", wt3),
      writeGate: {
        run: async (_req: unknown, fn: () => Promise<unknown>) => {
          try {
            await fn();
            return { status: "done" };
          } catch (err) {
            return {
              message: err instanceof Error ? err.message : String(err),
              status: "failed",
            };
          }
        },
      } as never,
    });
    assert.equal(reusedRes.status, "failed");
    assert.match(reusedRes.reason ?? "", /changed after final verification/iu);

    // Explicit cleanup removes the leftover worktree cleanly.
    await hostGit.removeHostWorktree(repoPath, wt3.worktreePath);
    const worktreeLines = runGit(repoPath, ["worktree", "list", "--porcelain"])
      .split("\n")
      .filter((line) => line.startsWith("worktree "));
    assert.equal(worktreeLines.length, 1);
  } finally {
    rmSync(repoPath, { force: true, recursive: true });
  }
});

test("Fix D: estimatePromptWorkShapeV1 propagates migration, dependency, and bounded duration signals into resolveAutoChatMode and activation policy", () => {
  const migrationPrompts = [
    "Implement a shared schema migration across the backend, frontend and Android app, then update tests and documentation.",
    "Implement changes across multiple files for a shared schema migration in the backend, frontend UI, Android and tests.",
  ];
  for (const prompt of migrationPrompts) {
    const shape = estimatePromptWorkShapeV1(prompt);
    assert.equal(shape.hasSharedSchemaMigration, true);
    assert.equal(shape.hasDependencies, true);
    assert.equal(shape.hasIndependentSubtasks, false);
    assert.ok(shape.predictedSubtaskDurationSec.length >= 1);
    assert.ok(
      shape.predictedSubtaskDurationSec.every((s) => s >= 10 && s <= 240),
    );
    // Auto mode keeps shared migrations serial (build) rather than fanning out.
    assert.equal(resolveAutoChatMode(prompt, true), "build");
    // Explicit Orchestrate honours owner choice while serialising maxConcurrency = 1.
    const explicit = evaluateOrchestrationActivationV1({
      ...shape,
      explicitMode: "orchestrate",
      prompt,
    });
    assert.equal(explicit.mode, "sequential_plan");
    assert.equal(explicit.maxConcurrency, 1);
    assert.equal(explicit.shouldActivateMultiAgent, true);
  }

  // Small prompt without heavy cues gets bounded short duration -> stays build (below 45s overhead).
  const smallMulti =
    "Update the backend API, update the frontend UI and add tests.";
  const smallShape = estimatePromptWorkShapeV1(smallMulti);
  assert.equal(smallShape.hasSharedSchemaMigration, false);
  assert.ok(smallShape.predictedSubtaskDurationSec.every((s) => s <= 30));
  assert.equal(resolveAutoChatMode(smallMulti, true), "build");

  // Explicit dependency phrasing serialises even without schema migration.
  const depPrompt =
    "Update the backend API in apps/api/server.ts, then after the API is done update the frontend UI in apps/web/app.tsx end-to-end.";
  const depShape = estimatePromptWorkShapeV1(depPrompt);
  assert.equal(depShape.hasDependencies, true);
  assert.equal(depShape.hasIndependentSubtasks, false);
  assert.equal(
    evaluateOrchestrationActivationV1({
      ...depShape,
      explicitMode: "orchestrate",
      prompt: depPrompt,
    }).maxConcurrency,
    1,
  );
  // Explicit build always stays single_agent.
  assert.equal(
    evaluateOrchestrationActivationV1({
      ...depShape,
      explicitMode: "build",
      prompt: depPrompt,
    }).mode,
    "single_agent",
  );
});
