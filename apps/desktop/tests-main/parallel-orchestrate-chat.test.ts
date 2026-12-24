import assert from "node:assert/strict";
import { execFile } from "node:child_process";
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
import { promisify } from "node:util";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";

import {
  FounderDesktopRuntime,
  type FounderChatStreamEventV1,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import { HostGit } from "../src/main/host-git.js";
import {
  resolveGitHeadSha,
  type TrustedVerifierCommandRunnerV1,
} from "../src/main/orchestrator-runtime.js";

const execFileAsync = promisify(execFile);
const TEST_TIMEOUT_MS = 90_000;

const TEST_SCOPE = {
  tenantId: "tenant_parallel_chat",
  userId: "user_parallel_chat",
  workspaceId: "ws_parallel_chat",
} as const;

const TEST_SESSION: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-06T06:00:00.000Z",
  capabilities: [
    "action.approve",
    "action.read",
    "chat.stream",
    "workspace.read",
  ],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_parallel_chat",
  expiresAt: "2099-12-06T06:00:00.000Z",
  processInstanceId: "process_parallel_chat",
  scope: TEST_SCOPE,
  sessionId: "session_parallel_chat",
  transport: "electron-ipc",
};

const TEST_ENCRYPTION: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

const approveFixtureDiff = async () => ({
  approved: true,
  feedback: "Verified combined integration diff.",
});

const nodeFixtureVerifierRunner: TrustedVerifierCommandRunnerV1 = async (
  command,
  options,
) => {
  const startedAt = Date.now();
  const match = /^node\s+--test\s+([A-Za-z0-9._/-]+)$/u.exec(command.trim());
  if (!match?.[1]) {
    return {
      durationMs: Date.now() - startedAt,
      exitCode: 1,
      stderr: `Unsupported fixture command: ${command}`,
      stdout: "",
      timedOut: false,
    };
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--test", match[1]],
      {
        cwd: options.cwd,
        timeout: Math.max(options.timeoutMs, 60_000),
        windowsHide: true,
      },
    );
    return {
      durationMs: Date.now() - startedAt,
      exitCode: 0,
      stderr,
      stdout,
      timedOut: false,
    };
  } catch (error) {
    const failed = error as {
      code?: number | string;
      killed?: boolean;
      stderr?: string;
      stdout?: string;
    };
    return {
      durationMs: Date.now() - startedAt,
      exitCode: typeof failed.code === "number" ? failed.code : 1,
      stderr: failed.stderr ?? "",
      stdout: failed.stdout ?? "",
      timedOut: failed.killed === true,
    };
  }
};

async function createTempGitRepo(rootDir: string): Promise<{
  readonly repoPath: string;
  readonly hostGit: HostGit;
  readonly baseHeadSha: string;
}> {
  const repoPath = join(rootDir, "repo");
  mkdirSync(join(repoPath, "src"), { recursive: true });
  mkdirSync(join(repoPath, "test"), { recursive: true });

  writeFileSync(
    join(repoPath, "package.json"),
    JSON.stringify(
      {
        name: "parallel-chat-fixture",
        private: true,
        scripts: {
          test: "node --test test/math.test.mjs",
        },
        version: "1.0.0",
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    join(repoPath, "src/math.mjs"),
    "export function add(a, b) {\n  return a - b;\n}\n",
    "utf8",
  );
  writeFileSync(
    join(repoPath, "test/math.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { add } from "../src/math.mjs";',
      "",
      'test("add sums two numbers", () => {',
      "  assert.equal(add(2, 3), 5);",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );

  const hostGit = new HostGit();
  const gitAuthor = { email: "test@teyrin.local", name: "Teyrin Test" };
  await hostGit.runLocalGit(repoPath, ["init", "-b", "main"]);
  await hostGit.runLocalGit(repoPath, ["add", "-A"]);
  const commit = await hostGit.runLocalGit(
    repoPath,
    ["commit", "-m", "Initial fixture commit"],
    { fallbackAuthor: gitAuthor },
  );
  assert.equal(commit.exitCode, 0, commit.output);
  const baseHeadSha = await resolveGitHeadSha(hostGit, repoPath, "main");
  assert.ok(baseHeadSha);
  return { repoPath, hostGit, baseHeadSha };
}

test(
  "rtStreamOrchestrateChat executes overlapping parallel workers, enforces project-bound controls, resumes encrypted checkpoints, and merges only exact approved SHA",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "teyrin-par-chat-e2e-"));
    const userData = join(root, "profile");
    const { repoPath, hostGit, baseHeadSha } = await createTempGitRepo(root);

    const attempts = new Map<string, number>();
    const timings = new Map<
      string,
      { readonly startMs: number; readonly endMs: number }
    >();
    let active = 0;
    let peak = 0;
    const overlapArrived = new Set<string>();
    let releaseOverlapBarrier!: () => void;
    const bothWorkersEntered = new Promise<void>((resolve) => {
      releaseOverlapBarrier = resolve;
    });
    let runtime: FounderDesktopRuntime | undefined;
    let foreignRuntime: FounderDesktopRuntime | undefined;

    const openRuntime = async (
      projectId: string,
      pauseOnDependentStep: boolean,
    ) => {
      const instance = await FounderDesktopRuntime.create(
        userData,
        TEST_SESSION,
        undefined,
        1,
        projectId,
        {
          detectLocalClis: async () => [],
          discoverOllamaModels: async () => [],
          encryption: TEST_ENCRYPTION,
          orchestratorAdapters: {
            parallel: true,
            estimatedArchitectSpendUsd: null,
            estimatedLocalWorkerSpendUsd: null,
            estimatedVerifierSpendUsd: null,
            verifierProtectedPaths: ["test"],
            verificationCommands: ["node --test test/math.test.mjs"],
            runArchitectReview: approveFixtureDiff,
            verifierCommandRunner: nodeFixtureVerifierRunner,
            planGoalSteps: async () => ({
              steps: [
                {
                  id: "step-a",
                  title: "Fix addition implementation",
                  description: "Fix add(a, b) in src/math.mjs",
                  workerRole: "implementation",
                  targetFiles: ["src/math.mjs"],
                },
                {
                  id: "step-b",
                  title: "Write usage example",
                  description: "Create example.md",
                  workerRole: "specialist",
                  targetFiles: ["example.md"],
                },
                {
                  id: "step-c",
                  title: "Summarise verified changes",
                  description: "Write notes.md using both earlier changes",
                  workerRole: "repair",
                  dependencies: ["step-a", "step-b"],
                  targetFiles: ["notes.md"],
                },
              ],
            }),
            runLocalWorker: async (pkg, attemptContext) => {
              attemptContext.reportProgress?.();
              const file =
                pkg.intent.targetFiles?.[0] ??
                assert.fail("Missing target file");
              attempts.set(file, (attempts.get(file) ?? 0) + 1);

              if (file === "notes.md" && pauseOnDependentStep) {
                const [running] = await instance.listGoalRuns();
                assert.ok(running, "Expected active goal run before pause");
                await instance.pauseGoalRun(running.goalRunId);
                return {
                  changedFiles: [],
                  providerId: "ollama",
                  modelId: "qwen3:8b",
                  actualSpendUsd: 0,
                };
              }

              const startMs = Date.now();
              active++;
              peak = Math.max(peak, active);
              try {
                if (file === "src/math.mjs" || file === "example.md") {
                  overlapArrived.add(file);
                  if (overlapArrived.size === 2) {
                    releaseOverlapBarrier();
                  } else {
                    await Promise.race([
                      bothWorkersEntered,
                      new Promise<void>((_resolve, reject) =>
                        setTimeout(
                          () =>
                            reject(
                              new Error(
                                "Timed out waiting for two independent workers to overlap concurrently",
                              ),
                            ),
                          10_000,
                        ).unref(),
                      ),
                    ]);
                  }
                  await new Promise((resolve) => setTimeout(resolve, 20));
                }
                if (file === "notes.md") {
                  assert.match(
                    readFileSync(
                      join(pkg.context.worktreePath, "src/math.mjs"),
                      "utf8",
                    ),
                    /a \+ b/u,
                  );
                  assert.match(
                    readFileSync(
                      join(pkg.context.worktreePath, "example.md"),
                      "utf8",
                    ),
                    /Usage example/u,
                  );
                }
                const content =
                  file === "src/math.mjs"
                    ? "export function add(a, b) {\n  return a + b;\n}\n"
                    : file === "example.md"
                      ? "# Usage example\nadd(2, 3) === 5\n"
                      : "# Notes\nVerified math fix and usage example.\n";
                writeFileSync(
                  join(pkg.context.worktreePath, file),
                  content,
                  "utf8",
                );
              } finally {
                active--;
                const endMs = Date.now();
                if (!timings.has(file)) {
                  timings.set(file, { startMs, endMs });
                }
              }
              return {
                changedFiles: [file],
                providerId: "ollama",
                modelId: "qwen3:8b",
                actualSpendUsd: 0,
              };
            },
          },
        },
      );
      return instance;
    };

    try {
      runtime = await openRuntime("proj_owner", true);
      const workspace = await runtime.openCodeFolder(repoPath);
      runtime.selectCodeWorkspace(workspace.id);

      const events: FounderChatStreamEventV1[] = [];
      for await (const event of runtime.streamChat({
        chatMode: "orchestrate",
        conversationId: "conv_par_e2e_1",
        prompt: "Fix addition and document usage in parallel",
        runUntilComplete: true,
      })) {
        events.push(event);
      }

      // 1. Verify genuine timestamp overlap between the two independent workers.
      const timingA = timings.get("src/math.mjs");
      const timingB = timings.get("example.md");
      assert.ok(
        timingA && timingB,
        "Both independent workers must record timings",
      );
      assert.equal(peak, 2, "Two independent steps must overlap concurrently");
      assert.ok(
        Math.max(timingA.startMs, timingB.startMs) <
          Math.min(timingA.endMs, timingB.endMs),
        `Expected overlapping worker intervals, got A=${JSON.stringify(timingA)} B=${JSON.stringify(timingB)}`,
      );

      // 2. Verify live orchestration.updated observer events reflect parallel state.
      const orchEvents = events.filter(
        (
          event,
        ): event is Extract<
          FounderChatStreamEventV1,
          { type: "orchestration.updated" }
        > => event.type === "orchestration.updated",
      );
      assert.ok(
        orchEvents.length > 0,
        "Expected live orchestration.updated events",
      );
      assert.ok(
        orchEvents.some(
          (event) =>
            event.orchestration.parallelMode === true &&
            (event.orchestration.maxConcurrency ?? 0) >= 2 &&
            event.orchestration.activeConcurrency === 2 &&
            event.orchestration.agents?.filter((a) => a.status === "running")
              .length === 2,
        ),
        "Expected observer event showing 2 active parallel workers with resolved maxConcurrency",
      );
      assert.ok(
        orchEvents.some((event) =>
          event.orchestration.goalSteps?.some(
            (step) =>
              step.id === "step-c" &&
              step.workerRole === "repair" &&
              step.dependencies?.includes("step-a") &&
              step.dependencies?.includes("step-b"),
          ),
        ),
        "Expected observer event with step dependencies and workerRole",
      );

      // 3. Verify paused state checkpointed and base branch untouched.
      const [paused] = await runtime.listGoalRuns();
      assert.ok(paused, "Expected persisted paused parallel goal run");
      assert.equal(paused.status, "paused", paused.lastError ?? "");
      assert.equal(
        await resolveGitHeadSha(hostGit, repoPath, "main"),
        baseHeadSha,
      );
      runtime.close();
      runtime = undefined;

      // 4. Verify cross-project pause/stop/resume/merge are all rejected (assertGoalProject).
      foreignRuntime = await openRuntime("proj_other", false);
      assert.deepEqual(await foreignRuntime.listGoalRuns(), []);
      await assert.rejects(
        foreignRuntime.pauseGoalRun(paused.goalRunId),
        /Goal run .* not found/iu,
      );
      await assert.rejects(
        foreignRuntime.stopGoalRun(paused.goalRunId),
        /Goal run .* not found/iu,
      );
      await assert.rejects(
        foreignRuntime.resumeGoalRun(paused.goalRunId),
        /Goal run .* not found/iu,
      );
      await assert.rejects(
        foreignRuntime.mergeVerifiedGoal(
          paused.goalRunId,
          async () => undefined,
        ),
        /no verified commit ready to merge/iu,
      );
      foreignRuntime.close();
      foreignRuntime = undefined;

      // 5. Resume from encrypted checkpoint without re-running completed steps.
      runtime = await openRuntime("proj_owner", false);
      const resumed = await runtime.resumeGoalRun(paused.goalRunId);
      assert.equal(
        resumed.status,
        "awaiting_merge_approval",
        resumed.lastError ?? "",
      );
      assert.equal(attempts.get("src/math.mjs"), 1);
      assert.equal(attempts.get("example.md"), 1);
      assert.equal(attempts.get("notes.md"), 2);
      const verifiedSha = resumed.finalVerification?.commitSha;
      assert.ok(
        verifiedSha && /^[a-f0-9]{40}$/u.test(verifiedSha),
        `Expected 40-char verified integration SHA, got ${String(verifiedSha)}`,
      );
      assert.equal(
        await resolveGitHeadSha(hostGit, repoPath, "main"),
        baseHeadSha,
      );

      // Cross-project merge is also rejected once awaiting_merge_approval.
      foreignRuntime = await openRuntime("proj_other", false);
      await assert.rejects(
        foreignRuntime.mergeVerifiedGoal(
          resumed.goalRunId,
          async () => undefined,
        ),
        /no verified commit ready to merge/iu,
      );
      foreignRuntime.close();
      foreignRuntime = undefined;

      // 6. Decline merge once -> state stays awaiting_merge_approval, base HEAD untouched.
      await assert.rejects(
        runtime.mergeVerifiedGoal(resumed.goalRunId, async () => {
          throw new Error("Owner declined merge");
        }),
        /Owner declined merge/u,
      );
      const afterDecline = (await runtime.listGoalRuns()).find(
        (run) => run.goalRunId === resumed.goalRunId,
      );
      assert.equal(afterDecline?.status, "awaiting_merge_approval");
      assert.equal(
        await resolveGitHeadSha(hostGit, repoPath, "main"),
        baseHeadSha,
      );

      // 7. Approve exact verified SHA -> ToolWriteGate merges and base HEAD === verifiedSha.
      let confirmedDetail = "";
      const merged = await runtime.mergeVerifiedGoal(
        resumed.goalRunId,
        async (_title, detail) => {
          confirmedDetail = detail;
          assert.ok(
            detail.includes(verifiedSha),
            "Native merge confirmation must display exact verified SHA",
          );
        },
      );
      assert.ok(confirmedDetail.includes(verifiedSha));
      assert.equal(merged.status, "completed");
      assert.equal(
        await resolveGitHeadSha(hostGit, repoPath, "main"),
        verifiedSha,
      );
      assert.match(
        readFileSync(join(repoPath, "src/math.mjs"), "utf8"),
        /a \+ b/u,
      );
      assert.match(
        readFileSync(join(repoPath, "example.md"), "utf8"),
        /Usage example/u,
      );
      assert.match(
        readFileSync(join(repoPath, "notes.md"), "utf8"),
        /Verified math fix/u,
      );
    } finally {
      foreignRuntime?.close();
      runtime?.close();
      rmSync(root, { force: true, recursive: true });
    }
  },
);

test(
  "authenticated project-bound stopGoalRun cancels an active parallel chat campaign and leaves base HEAD untouched",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "teyrin-par-chat-stop-"));
    const userData = join(root, "profile");
    const { repoPath, hostGit, baseHeadSha } = await createTempGitRepo(root);
    let runtime: FounderDesktopRuntime | undefined;
    let foreignRuntime: FounderDesktopRuntime | undefined;

    try {
      let stoppedFromWorker = false;
      runtime = await FounderDesktopRuntime.create(
        userData,
        TEST_SESSION,
        undefined,
        1,
        "proj_stop_owner",
        {
          detectLocalClis: async () => [],
          discoverOllamaModels: async () => [],
          encryption: TEST_ENCRYPTION,
          orchestratorAdapters: {
            parallel: true,
            estimatedArchitectSpendUsd: null,
            estimatedLocalWorkerSpendUsd: null,
            estimatedVerifierSpendUsd: null,
            verifierProtectedPaths: ["test"],
            verificationCommands: ["node --test test/math.test.mjs"],
            runArchitectReview: approveFixtureDiff,
            verifierCommandRunner: nodeFixtureVerifierRunner,
            planGoalSteps: async () => ({
              steps: [
                {
                  id: "s1",
                  title: "Step 1",
                  description: "Write a.txt",
                  targetFiles: ["a.txt"],
                },
                {
                  id: "s2",
                  title: "Step 2",
                  description: "Write b.txt",
                  targetFiles: ["b.txt"],
                },
              ],
            }),
            runLocalWorker: async (pkg, _attempt, signal) => {
              if (!stoppedFromWorker) {
                stoppedFromWorker = true;
                const [activeRun] = await runtime!.listGoalRuns();
                assert.ok(activeRun);
                // Cross-project stop while active must be rejected.
                await assert.rejects(
                  foreignRuntime!.stopGoalRun(activeRun.goalRunId),
                  /Goal run .* not found/iu,
                );
                await runtime!.stopGoalRun(
                  activeRun.goalRunId,
                  "Stopped by owner during parallel test",
                );
              }
              await new Promise((resolve) => setTimeout(resolve, 40));
              if (signal?.aborted) {
                throw new Error("Worker aborted on stop");
              }
              writeFileSync(
                join(
                  pkg.context.worktreePath,
                  pkg.intent.targetFiles?.[0] ?? "out.txt",
                ),
                "ok\n",
                "utf8",
              );
              return {
                changedFiles: [...(pkg.intent.targetFiles ?? [])],
                providerId: "ollama",
                modelId: "qwen3:8b",
                actualSpendUsd: 0,
              };
            },
          },
        },
      );
      foreignRuntime = await FounderDesktopRuntime.create(
        userData,
        TEST_SESSION,
        undefined,
        1,
        "proj_stop_other",
        {
          detectLocalClis: async () => [],
          discoverOllamaModels: async () => [],
          encryption: TEST_ENCRYPTION,
        },
      );

      const workspace = await runtime.openCodeFolder(repoPath);
      runtime.selectCodeWorkspace(workspace.id);
      const stopEvents: FounderChatStreamEventV1[] = [];
      for await (const event of runtime.streamChat({
        chatMode: "orchestrate",
        conversationId: "conv_par_stop_1",
        prompt: "Run two steps then stop",
        runUntilComplete: true,
      })) {
        stopEvents.push(event);
      }
      assert.ok(stopEvents.length > 0);

      const [stopped] = await runtime.listGoalRuns();
      assert.ok(stopped);
      assert.equal(stopped.status, "cancelled");
      assert.equal(
        await resolveGitHeadSha(hostGit, repoPath, "main"),
        baseHeadSha,
      );
      // Cancelled campaigns stay terminal on resume.
      const afterResume = await runtime.resumeGoalRun(stopped.goalRunId);
      assert.equal(afterResume.status, "cancelled");
    } finally {
      foreignRuntime?.close();
      runtime?.close();
      rmSync(root, { force: true, recursive: true });
    }
  },
);

test(
  "saveOrchestrationConcurrency round-trips on real LocalStateStore and authenticated per-step controls enforce assertGoalProject",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "teyrin-par-step-auth-"));
    const userData = join(root, "profile");
    const { repoPath } = await createTempGitRepo(root);
    let runtime: FounderDesktopRuntime | undefined;
    let restartedRuntime: FounderDesktopRuntime | undefined;
    let foreignRuntime: FounderDesktopRuntime | undefined;

    try {
      runtime = await FounderDesktopRuntime.create(
        userData,
        TEST_SESSION,
        undefined,
        1,
        "proj_step_owner",
        {
          detectLocalClis: async () => [],
          discoverOllamaModels: async () => [],
          encryption: TEST_ENCRYPTION,
          orchestratorAdapters: {
            parallel: true,
            estimatedArchitectSpendUsd: null,
            estimatedLocalWorkerSpendUsd: null,
            estimatedVerifierSpendUsd: null,
            verifierProtectedPaths: ["test"],
            verificationCommands: ["node --test test/math.test.mjs"],
            runArchitectReview: approveFixtureDiff,
            verifierCommandRunner: nodeFixtureVerifierRunner,
            planGoalSteps: async () => ({
              steps: [
                {
                  id: "step-a",
                  title: "Fix math",
                  description: "Fix add in src/math.mjs",
                  targetFiles: ["src/math.mjs"],
                },
                {
                  id: "step-b",
                  title: "Add readme note",
                  description: "Write readme-note.md",
                  dependencies: ["step-a"],
                  targetFiles: ["readme-note.md"],
                },
              ],
            }),
            runLocalWorker: async (pkg) => {
              const target = pkg.intent.targetFiles?.[0] ?? "out.txt";
              if (target === "src/math.mjs") {
                writeFileSync(
                  join(pkg.context.worktreePath, "src/math.mjs"),
                  "export function add(a, b) {\n  return a + b;\n}\n",
                  "utf8",
                );
                const [running] = await runtime!.listGoalRuns();
                assert.ok(running);
                await runtime!.pauseGoalRun(
                  running.goalRunId,
                  "Pause before step-b for per-step controls",
                );
                return {
                  changedFiles: ["src/math.mjs"],
                  providerId: "ollama",
                  modelId: "qwen3:8b",
                  actualSpendUsd: 0,
                };
              }
              writeFileSync(
                join(pkg.context.worktreePath, target),
                "readme note\n",
                "utf8",
              );
              return {
                changedFiles: [target],
                providerId: "ollama",
                modelId: "qwen3:8b",
                actualSpendUsd: 0,
              };
            },
          },
        },
      );

      // 1. Verify setOrchestrationConcurrency persists cleanly against real encrypted LocalStateStore (policy-matrix fix).
      const concurrencyState = await runtime.setOrchestrationConcurrency(4);
      assert.equal(concurrencyState.concurrency, 4);
      assert.equal(
        (await runtime.setOrchestrationConcurrency(6)).concurrency,
        6,
      );

      // 2. Run campaign until paused before step-b.
      const workspace = await runtime.openCodeFolder(repoPath);
      runtime.selectCodeWorkspace(workspace.id);
      const stepEvents: FounderChatStreamEventV1[] = [];
      for await (const event of runtime.streamChat({
        chatMode: "orchestrate",
        conversationId: "conv_step_ctrl_1",
        prompt: "Fix math then write readme note",
        runUntilComplete: true,
      })) {
        stepEvents.push(event);
      }
      assert.ok(stepEvents.length > 0);
      const [pausedRun] = await runtime.listGoalRuns();
      assert.ok(pausedRun, "Expected paused goal run");
      assert.equal(pausedRun.status, "paused");
      runtime.close();
      runtime = undefined;

      // 3. Reopen same owner profile: verify concurrency persisted across restart!
      restartedRuntime = await FounderDesktopRuntime.create(
        userData,
        TEST_SESSION,
        undefined,
        1,
        "proj_step_owner",
        {
          detectLocalClis: async () => [],
          discoverOllamaModels: async () => [],
          encryption: TEST_ENCRYPTION,
        },
      );
      assert.equal(
        (await restartedRuntime.getOrchestrationRoutesState()).concurrency,
        6,
      );

      // 4. Cross-project rejection (assertGoalProject) on ALL per-step controls.
      foreignRuntime = await FounderDesktopRuntime.create(
        userData,
        TEST_SESSION,
        undefined,
        1,
        "proj_step_foreign",
        {
          detectLocalClis: async () => [],
          discoverOllamaModels: async () => [],
          encryption: TEST_ENCRYPTION,
        },
      );
      await assert.rejects(
        foreignRuntime.pauseParallelStep(pausedRun.goalRunId, "step-b"),
        /Goal run .* not found/iu,
      );
      await assert.rejects(
        foreignRuntime.resumeParallelStep(pausedRun.goalRunId, "step-b"),
        /Goal run .* not found/iu,
      );
      await assert.rejects(
        foreignRuntime.cancelParallelStep(pausedRun.goalRunId, "step-b"),
        /Goal run .* not found/iu,
      );
      await assert.rejects(
        foreignRuntime.retryParallelStep(pausedRun.goalRunId, "step-b"),
        /Goal run .* not found/iu,
      );
      await assert.rejects(
        foreignRuntime.escalateParallelStep(pausedRun.goalRunId, "step-b", {
          providerId: "ollama",
          modelId: "qwen3:8b",
        }),
        /Goal run .* not found/iu,
      );

      // 5. Authenticated owner can pause -> resume -> cancel -> retry step-b cleanly.
      const stepPaused = await restartedRuntime.pauseParallelStep(
        pausedRun.goalRunId,
        "step-b",
        "Hold step-b",
      );
      assert.equal(
        stepPaused.steps.find((s) => s.id === "step-b")?.status,
        "paused",
      );
      const stepResumed = await restartedRuntime.resumeParallelStep(
        pausedRun.goalRunId,
        "step-b",
      );
      assert.equal(
        stepResumed.steps.find((s) => s.id === "step-b")?.status,
        "pending",
      );
      const stepCancelled = await restartedRuntime.cancelParallelStep(
        pausedRun.goalRunId,
        "step-b",
        "Cancel step-b",
      );
      assert.equal(
        stepCancelled.steps.find((s) => s.id === "step-b")?.status,
        "cancelled",
      );
      const stepRetried = await restartedRuntime.retryParallelStep(
        pausedRun.goalRunId,
        "step-b",
      );
      assert.equal(
        stepRetried.steps.find((s) => s.id === "step-b")?.status,
        "pending",
      );
    } finally {
      foreignRuntime?.close();
      restartedRuntime?.close();
      runtime?.close();
      rmSync(root, { force: true, recursive: true });
    }
  },
);
