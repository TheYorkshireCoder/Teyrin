import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { TrustedActionRepositoryV1 } from "@teyrin/actions";
import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelEvent,
  type ModelExecutionPolicyV2,
} from "@teyrin/contracts";
import { LocalStateStore } from "@teyrin/local-state";
import {
  createBoundedProviderAdapter,
  type LocalCliDetectionV1,
} from "@teyrin/model-fabric";
import {
  JsonFileParallelRunPersistenceV1,
  ModelRequestBudgetExceededError,
  ParallelRunStoreV1,
  type ParallelRunStateV1,
  type ParallelStepStateV1,
  type WorkPackageV1,
} from "@teyrin/task-runtime";

import {
  FounderDesktopRuntime,
  type FounderChatStreamEventV1,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import {
  computeParallelResourceLimit,
  createMixedParallelStepSelector,
  resolveParallelWorkerRoutes,
  selectMixedParallelSteps,
} from "../src/main/founder-runtime-orchestrator.js";
import { HostGit } from "../src/main/host-git.js";
import { LocalResourceManagerV1 } from "../src/main/local-resource-manager.js";
import {
  orderCandidates,
  ROUTING_PRESETS,
  type AvailableModelV1,
} from "../src/main/model-routes.js";
import { ModelScorecardStoreV1 } from "../src/main/model-scorecard.js";
import {
  DesktopOrchestratorRuntimeV1,
  executePolicyGatedMerge,
  prepareGitWorktree,
  resolveGitHeadSha,
  selectOrchestrationRoutes,
  type TrustedVerifierCommandRunnerV1,
} from "../src/main/orchestrator-runtime.js";
import {
  BUILT_IN_FOUNDER_PROVIDERS,
  createOllamaProviderDefinition,
} from "../src/main/provider-profiles.js";
import { ToolWriteGate } from "../src/main/tool-approval.js";

const execFileAsync = promisify(execFile);
const TEST_TIMEOUT_MS = 90_000;
const AUTHOR = { email: "proof@teyrin.local", name: "Teyrin Proof Suite" };

const TEST_SCOPE = {
  tenantId: "tenant_p2_p4_proof",
  userId: "user_p2_p4_proof",
  workspaceId: "ws_p2_p4_proof",
} as const;

const TEST_SESSION: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-06T08:00:00.000Z",
  capabilities: [
    "action.approve",
    "action.read",
    "chat.stream",
    "provider.configure",
    "workspace.read",
  ],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_p2_p4_proof",
  expiresAt: "2099-12-06T08:00:00.000Z",
  processInstanceId: "process_p2_p4_proof",
  scope: TEST_SCOPE,
  sessionId: "session_p2_p4_proof",
  transport: "electron-ipc",
};

const XOR_KEY = 0x5a;
const ENCRYPTED_PREFIX = Buffer.from("TYRENC1:", "utf8");
const XOR_ENCRYPTION: FounderRuntimeEncryption = {
  decryptString: (buffer) => {
    const body = buffer.subarray(ENCRYPTED_PREFIX.length);
    const out = Buffer.alloc(body.length);
    for (let i = 0; i < body.length; i += 1) {
      out[i] = body[i]! ^ XOR_KEY;
    }
    return out.toString("utf8");
  },
  encryptString: (plainText) => {
    const raw = Buffer.from(plainText, "utf8");
    const enc = Buffer.alloc(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      enc[i] = raw[i]! ^ XOR_KEY;
    }
    return Buffer.concat([ENCRYPTED_PREFIX, enc]);
  },
  isEncryptionAvailable: () => true,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function createDeferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

/**
 * Deterministic N-party synchronisation barrier with timeout guard so parallel
 * worker overlap proofs never depend on lucky timer jitter.
 */
function createPartyBarrier(parties: number, timeoutMs = 15_000) {
  let arrived = 0;
  const allArrived = createDeferred<void>();
  const timer = setTimeout(() => {
    if (arrived < parties) {
      allArrived.reject(
        new Error(
          `Barrier timed out after ${timeoutMs}ms (${arrived}/${parties} parties arrived).`,
        ),
      );
    }
  }, timeoutMs);
  return {
    arrive: async (): Promise<void> => {
      arrived += 1;
      if (arrived >= parties) {
        clearTimeout(timer);
        allArrived.resolve();
      }
      await allArrived.promise;
    },
    dispose: () => clearTimeout(timer),
  };
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createThreeStepDagRepo(prefix = "teyrin-p2-dag-"): {
  readonly root: string;
  readonly repoPath: string;
  readonly hostGit: HostGit;
  readonly baseSha: string;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const repoPath = join(root, "repo");
  mkdirSync(join(repoPath, "src"), { recursive: true });
  mkdirSync(join(repoPath, "test"), { recursive: true });

  writeFileSync(
    join(repoPath, "package.json"),
    JSON.stringify(
      {
        name: "teyrin-p2-proof-fixture",
        private: true,
        scripts: { test: "node --test" },
        type: "module",
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  writeFileSync(
    join(repoPath, "src/alpha.mjs"),
    "export function add(a, b) {\n  return a - b;\n}\n",
    "utf8",
  );
  writeFileSync(
    join(repoPath, "src/beta.mjs"),
    "export function doubleValue(x) {\n  return x * 3;\n}\n",
    "utf8",
  );
  writeFileSync(
    join(repoPath, "src/combined.mjs"),
    [
      'import { add } from "./alpha.mjs";',
      'import { doubleValue } from "./beta.mjs";',
      "",
      "export function doubleSum(a, b) {",
      "  return add(a, b) + doubleValue(0);",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(repoPath, "test/alpha.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { add } from "../src/alpha.mjs";',
      "",
      'test("add sums", () => { assert.equal(add(2, 3), 5); });',
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(repoPath, "test/beta.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { doubleValue } from "../src/beta.mjs";',
      "",
      'test("doubleValue doubles", () => { assert.equal(doubleValue(4), 8); });',
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(repoPath, "test/combined.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { doubleSum } from "../src/combined.mjs";',
      "",
      'test("doubleSum combines both", () => { assert.equal(doubleSum(2, 3), 10); });',
      "",
    ].join("\n"),
    "utf8",
  );

  runGit(repoPath, ["init", "-q", "--initial-branch=main"]);
  runGit(repoPath, ["config", "user.email", AUTHOR.email]);
  runGit(repoPath, ["config", "user.name", AUTHOR.name]);
  runGit(repoPath, ["add", "-A"]);
  runGit(repoPath, ["commit", "-q", "-m", "fixture: 3-step DAG baseline"]);
  const baseSha = runGit(repoPath, ["rev-parse", "main"]);
  return { baseSha, hostGit: new HostGit(), repoPath, root };
}

const nodeTestVerifierRunner: TrustedVerifierCommandRunnerV1 = async (
  command,
  options,
) => {
  const startedAt = Date.now();
  const trimmed = command.trim();
  const args =
    trimmed === "node --test"
      ? ["--test"]
      : trimmed.startsWith("node --test ")
        ? ["--test", ...trimmed.slice("node --test ".length).split(/\s+/u)]
        : null;
  if (!args) {
    return {
      durationMs: Date.now() - startedAt,
      exitCode: 1,
      stderr: `Unsupported fixture command: ${command}`,
      stdout: "",
      timedOut: false,
    };
  }
  try {
    const childEnv = { ...process.env };
    delete childEnv["NODE_TEST_CONTEXT"];
    const { stdout, stderr } = await execFileAsync(process.execPath, args, {
      cwd: options.cwd,
      env: childEnv,
      timeout: Math.max(options.timeoutMs, 60_000),
      windowsHide: true,
    });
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

function openAiSseResponse(model: string, text: string): Response {
  const chunks = [
    {
      choices: [
        { delta: { content: text, role: "assistant" }, finish_reason: null },
      ],
      model,
    },
    { choices: [{ delta: {}, finish_reason: "stop" }], model },
  ];
  const lines = [
    ...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`),
    `data: ${JSON.stringify({
      choices: [],
      model,
      usage: { completion_tokens: 10, prompt_tokens: 40, total_tokens: 50 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(lines.join(""), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

function anthropicTextSseResponse(text: string): Response {
  const events = [
    {
      data: {
        message: { usage: { input_tokens: 40, output_tokens: 0 } },
        type: "message_start",
      },
      event: "message_start",
    },
    {
      data: {
        content_block: { text: "", type: "text" },
        index: 0,
        type: "content_block_start",
      },
      event: "content_block_start",
    },
    {
      data: {
        delta: { text, type: "text_delta" },
        index: 0,
        type: "content_block_delta",
      },
      event: "content_block_delta",
    },
    {
      data: { index: 0, type: "content_block_stop" },
      event: "content_block_stop",
    },
    {
      data: {
        delta: { stop_reason: "end_turn" },
        type: "message_delta",
        usage: { output_tokens: 12 },
      },
      event: "message_delta",
    },
    { data: { type: "message_stop" }, event: "message_stop" },
  ];
  return new Response(
    events
      .map(
        ({ data, event }) =>
          `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" }, status: 200 },
  );
}

interface RecordedRoutingCall {
  readonly model: string;
  readonly providerId: string;
  readonly url: string;
  readonly policy: ModelExecutionPolicyV2;
}

async function collectChatTurn(
  runtime: FounderDesktopRuntime,
  input: Parameters<FounderDesktopRuntime["streamChat"]>[0],
) {
  let text = "";
  let routed:
    | {
        readonly model?: string;
        readonly profileId?: string;
        readonly provider?: string;
        readonly reason?: string;
      }
    | undefined;
  const events: FounderChatStreamEventV1[] = [];
  for await (const event of runtime.streamChat(input)) {
    events.push(event);
    if (event.type === "chat.delta") text += event.content;
    if (event.type === "chat.routed" && event.route) {
      routed = event.route;
    }
  }
  return { events, routed, text };
}

function walkFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      results.push(...walkFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

// ============================================================================
// PRIORITY 2: GENUINE PARALLEL EXECUTION RUNTIME PROOF SUITE
// ============================================================================

test(
  "P2-1: deterministic two-party barrier proves genuine overlapping execution (peak=2), separate worktrees, and third dependent step inheriting exact verified predecessor commits",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const { root, repoPath, hostGit, baseSha } =
      createThreeStepDagRepo("teyrin-p2-overlap-");
    const userData = join(root, "profile");
    const barrier = createPartyBarrier(2);
    const intervals = new Map<
      string,
      {
        readonly startedAtMs: number;
        readonly completedAtMs: number;
        readonly worktreePath: string;
      }
    >();
    let active = 0;
    let peakActive = 0;
    let runtime: FounderDesktopRuntime | undefined;

    try {
      runtime = await FounderDesktopRuntime.create(
        userData,
        TEST_SESSION,
        undefined,
        1,
        "proj_p2_overlap",
        {
          detectLocalClis: async () => [],
          discoverOllamaModels: async () => [],
          encryption: XOR_ENCRYPTION,
          orchestratorAdapters: {
            estimatedArchitectSpendUsd: null,
            estimatedLocalWorkerSpendUsd: null,
            estimatedVerifierSpendUsd: null,
            parallel: true,
            planGoalSteps: async () => ({
              steps: [
                {
                  description: "Fix add(a, b) in src/alpha.mjs",
                  id: "step-a",
                  targetFiles: ["src/alpha.mjs"],
                  title: "Fix alpha",
                  verificationCommands: ["node --test test/alpha.test.mjs"],
                  workerRole: "implementation",
                },
                {
                  description: "Fix doubleValue(x) in src/beta.mjs",
                  id: "step-b",
                  targetFiles: ["src/beta.mjs"],
                  title: "Fix beta",
                  verificationCommands: ["node --test test/beta.test.mjs"],
                  workerRole: "specialist",
                },
                {
                  dependencies: ["step-a", "step-b"],
                  description: "Fix doubleSum(a, b) in src/combined.mjs",
                  id: "step-c",
                  targetFiles: ["src/combined.mjs"],
                  title: "Combine alpha and beta",
                  verificationCommands: ["node --test"],
                  workerRole: "repair",
                },
              ],
            }),
            runArchitectReview: async () => ({
              approved: true,
              feedback: "Verified combined diff.",
            }),
            runLocalWorker: async (pkg, attempt) => {
              attempt.reportProgress?.(`Running ${pkg.identity.workPackageId}`);
              const target = pkg.intent.targetFiles?.[0] ?? "";
              const stepKey =
                target === "src/alpha.mjs"
                  ? "step-a"
                  : target === "src/beta.mjs"
                    ? "step-b"
                    : "step-c";

              active += 1;
              peakActive = Math.max(peakActive, active);
              const startedAtMs = Date.now();
              try {
                if (stepKey === "step-a" || stepKey === "step-b") {
                  // Deterministic barrier: neither worker can exit until BOTH are inside simultaneously.
                  await barrier.arrive();
                  await sleep(25);
                } else {
                  // Dependent step-c MUST already see verified changes from BOTH predecessors in its isolated worktree.
                  assert.match(
                    readFileSync(
                      join(pkg.context.worktreePath, "src/alpha.mjs"),
                      "utf8",
                    ),
                    /a \+ b/u,
                  );
                  assert.match(
                    readFileSync(
                      join(pkg.context.worktreePath, "src/beta.mjs"),
                      "utf8",
                    ),
                    /x \* 2/u,
                  );
                }

                const content =
                  stepKey === "step-a"
                    ? "export function add(a, b) {\n  return a + b;\n}\n"
                    : stepKey === "step-b"
                      ? "export function doubleValue(x) {\n  return x * 2;\n}\n"
                      : [
                          'import { add } from "./alpha.mjs";',
                          'import { doubleValue } from "./beta.mjs";',
                          "",
                          "export function doubleSum(a, b) {",
                          "  return doubleValue(add(a, b));",
                          "}",
                          "",
                        ].join("\n");
                writeFileSync(
                  join(pkg.context.worktreePath, target),
                  content,
                  "utf8",
                );
              } finally {
                const completedAtMs = Date.now();
                active -= 1;
                intervals.set(stepKey, {
                  completedAtMs,
                  startedAtMs,
                  worktreePath: pkg.context.worktreePath,
                });
              }
              return {
                actualSpendUsd: 0,
                changedFiles: [target],
                modelId: "qwen3:8b",
                providerId: "ollama",
              };
            },
            verificationCommands: ["node --test"],
            verifierCommandRunner: nodeTestVerifierRunner,
            verifierProtectedPaths: ["test"],
          },
        },
      );

      const workspace = await runtime.openCodeFolder(repoPath);
      runtime.selectCodeWorkspace(workspace.id);

      const events: FounderChatStreamEventV1[] = [];
      for await (const event of runtime.streamChat({
        chatMode: "orchestrate",
        conversationId: "conv_p2_overlap",
        prompt: "Fix alpha, beta, and combined in parallel",
        runUntilComplete: true,
      })) {
        events.push(event);
      }

      // 1. Proved overlapping execution timestamps and peakActiveConcurrency === 2
      assert.equal(peakActive, 2);
      const a = intervals.get("step-a")!;
      const b = intervals.get("step-b")!;
      const c = intervals.get("step-c")!;
      assert.ok(a && b && c);
      assert.ok(
        a.startedAtMs < b.completedAtMs && b.startedAtMs < a.completedAtMs,
        `Expected genuine overlap between step-a and step-b: A=${JSON.stringify(a)} B=${JSON.stringify(b)}`,
      );
      const overlapMs =
        Math.min(a.completedAtMs, b.completedAtMs) -
        Math.max(a.startedAtMs, b.startedAtMs);
      assert.ok(overlapMs > 0, `Expected positive overlapMs, got ${overlapMs}`);

      // 2. Dependent step-c started strictly AFTER both step-a and step-b finished
      assert.ok(
        c.startedAtMs >= Math.max(a.completedAtMs, b.completedAtMs),
        `step-c started (${c.startedAtMs}) before predecessors completed (${Math.max(a.completedAtMs, b.completedAtMs)})`,
      );

      // 3. Separate isolated Git worktrees
      const uniqueWorktrees = new Set([
        resolve(a.worktreePath),
        resolve(b.worktreePath),
        resolve(c.worktreePath),
        resolve(repoPath),
      ]);
      assert.equal(
        uniqueWorktrees.size,
        4,
        "All 3 workers and repoRoot must use strictly distinct directories.",
      );

      // 4. Live orchestration.updated events reflect activeConcurrency === 2
      const orchEvents = events.filter(
        (
          ev,
        ): ev is Extract<
          FounderChatStreamEventV1,
          { type: "orchestration.updated" }
        > => ev.type === "orchestration.updated",
      );
      assert.ok(
        orchEvents.some(
          (ev) =>
            ev.orchestration.parallelMode === true &&
            ev.orchestration.activeConcurrency === 2,
        ),
        "Live orchestration.updated stream must report activeConcurrency === 2",
      );

      // 5. Persisted goal run carries exact predecessor commits & step-c inherits both
      const [goalRun] = await runtime.listGoalRuns();
      assert.ok(goalRun);
      assert.equal(goalRun.status, "awaiting_merge_approval");
      const persistedA = goalRun.steps.find((s) => s.id === "step-a");
      const persistedB = goalRun.steps.find((s) => s.id === "step-b");
      const persistedC = goalRun.steps.find((s) => s.id === "step-c");
      assert.ok(
        persistedA?.commitSha && persistedB?.commitSha && persistedC?.commitSha,
      );
      assert.equal(
        execFileSync(
          "git",
          [
            "merge-base",
            "--is-ancestor",
            persistedA.commitSha,
            persistedC.commitSha,
          ],
          { cwd: repoPath },
        ).length,
        0,
      );
      assert.equal(
        execFileSync(
          "git",
          [
            "merge-base",
            "--is-ancestor",
            persistedB.commitSha,
            persistedC.commitSha,
          ],
          { cwd: repoPath },
        ).length,
        0,
      );

      // 6. main untouched before approval; exact verified SHA merged after approval
      const verifiedSha = goalRun.finalVerification?.commitSha;
      assert.ok(verifiedSha && /^[0-9a-f]{40}$/u.test(verifiedSha));
      assert.equal(await resolveGitHeadSha(hostGit, repoPath, "main"), baseSha);

      const merged = await runtime.mergeVerifiedGoal(
        goalRun.goalRunId,
        async (_title, detail) => {
          assert.ok(detail.includes(verifiedSha));
        },
      );
      assert.equal(merged.status, "completed");
      assert.equal(
        await resolveGitHeadSha(hostGit, repoPath, "main"),
        verifiedSha,
      );

      // 7. node --test passes on merged main
      const checkMain = await nodeTestVerifierRunner("node --test", {
        cwd: repoPath,
        timeoutMs: 30_000,
      });
      assert.equal(checkMain.exitCode, 0, checkMain.stderr);
    } finally {
      barrier.dispose();
      runtime?.close();
      rmSync(root, { force: true, recursive: true });
    }
  },
);

test(
  "P2-2: Git-observed file boundary enforcement catches hidden protected-path and out-of-scope edits and records scopeViolations",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const { root, repoPath, hostGit, baseSha } = createThreeStepDagRepo(
      "teyrin-p2-boundary-",
    );
    let persistedScorecard: Record<string, unknown> | undefined;
    const scorecard = new ModelScorecardStoreV1({
      load: () => persistedScorecard,
      save: (next) => {
        persistedScorecard = next;
      },
    });
    const orch = new DesktopOrchestratorRuntimeV1({ hostGit, scorecard });

    try {
      // Case A: Worker modifies a verifier-protected test file and lies by omitting it from changedFiles.
      const protectedRun = await orch.runParallelCampaign({
        author: AUTHOR,
        baseBranch: "main",
        estimateIntegrationSpendUsd: null,
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        executeMerge: async () =>
          assert.fail("Protected-path violation must never merge"),
        goal: "Fix alpha without touching tests",
        goalRunId: "p2-boundary-protected",
        maxConcurrency: 2,
        planSteps: async () => ({
          steps: [
            {
              description: "Edit src/alpha.mjs only",
              id: "step-a",
              targetFiles: ["src/alpha.mjs"],
              title: "Fix alpha",
            },
          ],
        }),
        repoPath,
        requestMergeApproval: async () =>
          assert.fail("Protected-path violation must never request approval"),
        runLocalWorker: async (pkg) => {
          writeFileSync(
            join(pkg.context.worktreePath, "src/alpha.mjs"),
            "export function add(a, b) {\n  return a + b;\n}\n",
            "utf8",
          );
          // Sneaky edit to verifier-protected path omitted from returned changedFiles!
          writeFileSync(
            join(pkg.context.worktreePath, "test/alpha.test.mjs"),
            'import test from "node:test";\ntest("tampered", () => {});\n',
            "utf8",
          );
          return {
            actualSpendUsd: 0,
            changedFiles: ["src/alpha.mjs"],
            modelId: "sneaky:8b",
            providerId: "ollama",
          };
        },
        runVerifier: async () => ({
          checks: [{ command: "fixture", exitCode: 0, passed: true }],
          diffPresent: true,
          passed: true,
          summary: "should not be reached",
        }),
        verifierProtectedPaths: ["test/**"],
        workerWritablePaths: ["src/**"],
        workspaceId: "ws-boundary",
      });

      assert.equal(protectedRun.status, "failed");
      assert.match(
        protectedRun.steps[0]?.lastError ?? protectedRun.lastError ?? "",
        /restricted or out-of-scope/iu,
      );
      assert.equal(await resolveGitHeadSha(hostGit, repoPath, "main"), baseSha);

      // Case B: Worker writes outside workerWritablePaths.
      const outOfScopeRun = await orch.runParallelCampaign({
        author: AUTHOR,
        baseBranch: "main",
        estimateIntegrationSpendUsd: null,
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        executeMerge: async () =>
          assert.fail("Out-of-scope edit must never merge"),
        goal: "Only edit src/alpha.mjs",
        goalRunId: "p2-boundary-out-of-scope",
        maxConcurrency: 2,
        planSteps: async () => ({
          steps: [
            {
              description: "Edit src/alpha.mjs",
              id: "step-a",
              targetFiles: ["src/alpha.mjs"],
              title: "Fix alpha",
            },
          ],
        }),
        repoPath,
        requestMergeApproval: async () =>
          assert.fail("Out-of-scope edit must never request approval"),
        runLocalWorker: async (pkg) => {
          writeFileSync(
            join(pkg.context.worktreePath, "src/beta.mjs"),
            "export function doubleValue(x) { return x * 2; }\n",
            "utf8",
          );
          return {
            actualSpendUsd: 0,
            changedFiles: [],
            modelId: "sneaky:8b",
            providerId: "ollama",
          };
        },
        runVerifier: async () => ({
          checks: [{ command: "fixture", exitCode: 0, passed: true }],
          diffPresent: true,
          passed: true,
          summary: "should not be reached",
        }),
        verifierProtectedPaths: ["test/**"],
        workerWritablePaths: ["src/alpha.mjs"],
        workspaceId: "ws-boundary",
      });

      assert.equal(outOfScopeRun.status, "failed");
      assert.equal(await resolveGitHeadSha(hostGit, repoPath, "main"), baseSha);

      const sneakyRow = scorecard
        .summarize()
        .find((row) => row.modelId === "sneaky:8b");
      assert.ok(sneakyRow, "Scorecard must record boundary violations");
      assert.ok(
        sneakyRow.scopeViolations >= 2,
        `Expected >= 2 scopeViolations, got ${sneakyRow.scopeViolations}`,
      );
      assert.equal(sneakyRow.verifiedPasses, 0);
      assert.ok(sneakyRow.verifiedFailures >= 2);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
);

test(
  "P2-3: mixed local (ollama) + remote concurrent execution overlaps across local and remote while enforcing 16 GB local cap and F01",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const { root, repoPath, hostGit } =
      createThreeStepDagRepo("teyrin-p2-mixed-");
    const ollama = createOllamaProviderDefinition(["qwen3:8b"], {
      endpoint: "http://127.0.0.1:11434",
    });
    const openai = BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "openai")!;
    const manager = new LocalResourceManagerV1({
      memoryInfo: () => ({
        freeBytes: 4_096 * 1024 * 1024,
        totalBytes: 16_384 * 1024 * 1024,
      }),
      platform: "darwin",
      runCommand: async (cmd) =>
        cmd === "memory_pressure"
          ? {
              exitCode: 0,
              stderr: "",
              stdout: "System-wide memory free percentage: 22%\n",
            }
          : {
              exitCode: 0,
              stderr: "",
              stdout:
                "vm.swapusage: total = 4096.00M  used = 2600.00M  free = 1496.00M\n",
            },
    });
    const barrier = createPartyBarrier(2);
    const intervals = new Map<
      string,
      { readonly start: number; readonly end: number }
    >();
    let activeLocal = 0;
    let peakLocal = 0;
    let activeTotal = 0;
    let peakTotal = 0;

    try {
      await manager.sampleMemoryPressure();
      const rec = manager.recommendLocalParallelism({
        requestedConcurrency: 3,
      });
      assert.equal(rec.maxLocalConcurrent, 1);

      const selector = createMixedParallelStepSelector({
        classification: "internal",
        configured: [ollama, openai],
        recommendLocalParallelism: (opts) =>
          manager.recommendLocalParallelism(opts),
        requestedConcurrency: 3,
      });

      const runtime = new DesktopOrchestratorRuntimeV1({ hostGit });
      const state = await runtime.runParallelCampaign({
        author: AUTHOR,
        baseBranch: "main",
        estimateIntegrationSpendUsd: null,
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        executeMerge: async () => assert.fail("not merging"),
        goal: "Run mixed local ollama + remote openai concurrently",
        goalRunId: "p2-mixed-overlap",
        maxConcurrency: 3,
        planSteps: async () => ({
          steps: [
            {
              description: "Local step 1",
              id: "loc-1",
              route: {
                modelId: "qwen3:8b",
                providerId: "ollama",
                routeId: "ollama",
              },
              targetFiles: ["loc-1.txt"],
              title: "Local 1",
            },
            {
              description: "Local step 2",
              id: "loc-2",
              route: {
                modelId: "qwen3:8b",
                providerId: "ollama",
                routeId: "ollama",
              },
              targetFiles: ["loc-2.txt"],
              title: "Local 2",
            },
            {
              description: "Remote step 1",
              id: "rem-1",
              route: {
                modelId: "gpt-6.2-sol",
                providerId: "openai",
                routeId: "openai",
              },
              targetFiles: ["rem-1.txt"],
              title: "Remote 1",
            },
          ],
        }),
        repoPath,
        requestMergeApproval: async () => ({ approved: false }),
        runLocalWorker: async () =>
          assert.fail("runRoutedWorker handles mixed steps"),
        runRoutedWorker: async (step, pkg) => {
          const isLocal = step.route?.providerId === "ollama";
          const start = Date.now();
          activeTotal += 1;
          peakTotal = Math.max(peakTotal, activeTotal);
          if (isLocal) {
            activeLocal += 1;
            peakLocal = Math.max(peakLocal, activeLocal);
          }
          try {
            if (step.id === "loc-1" || step.id === "rem-1") {
              await barrier.arrive();
              await sleep(25);
            } else {
              await sleep(15);
            }
            const file = step.targetFiles?.[0] ?? `${step.id}.txt`;
            writeFileSync(
              join(pkg.context.worktreePath, file),
              `${step.id}\n`,
              "utf8",
            );
            return {
              actualSpendUsd: 0,
              changedFiles: [file],
              modelId: step.route?.modelId ?? "qwen3:8b",
              providerId: step.route?.providerId ?? "ollama",
            };
          } finally {
            intervals.set(step.id, { end: Date.now(), start });
            activeTotal -= 1;
            if (isLocal) activeLocal -= 1;
          }
        },
        runVerifier: async () => ({
          checks: [{ command: "fixture", exitCode: 0, passed: true }],
          diffPresent: true,
          passed: true,
          summary: "verified",
        }),
        selectNextSteps: selector,
        workspaceId: "ws-mixed",
      });

      assert.equal(state.status, "awaiting_merge_approval");
      assert.equal(peakLocal, 1, "Local Ollama workers must stay capped at 1");
      assert.ok(peakTotal >= 2, "Local and remote workers must overlap");

      const loc1 = intervals.get("loc-1")!;
      const loc2 = intervals.get("loc-2")!;
      const rem1 = intervals.get("rem-1")!;
      assert.ok(
        loc1.start < rem1.end && rem1.start < loc1.end,
        "Local worker loc-1 and remote worker rem-1 must overlap in time",
      );
      assert.ok(
        loc2.start >= loc1.end,
        "Second local worker loc-2 must wait for loc-1 under maxLocalConcurrent=1",
      );

      // F01: restricted classification never dispatches remote steps
      const restrictedPicked = selectMixedParallelSteps(
        [
          {
            attempts: 0,
            dependencies: [],
            description: "loc",
            id: "loc",
            route: { modelId: "qwen3:8b", providerId: "ollama" },
            status: "pending",
            title: "loc",
          },
          {
            attempts: 0,
            dependencies: [],
            description: "rem",
            id: "rem",
            route: { modelId: "gpt-6.2-sol", providerId: "openai" },
            status: "pending",
            title: "rem",
          },
        ],
        { availableSlots: 2, running: [] },
        {
          classification: "restricted",
          isLocalStep: (s) => s.route?.providerId === "ollama",
          recommendation: rec,
        },
      );
      assert.deepEqual(
        restrictedPicked.map((s) => s.id),
        ["loc"],
      );
    } finally {
      barrier.dispose();
      manager.dispose();
      rmSync(root, { force: true, recursive: true });
    }
  },
);

test(
  "P2-4: live per-step pause, resume, cancel, retry, and escalate/reassignment controls during an active parallel run",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const { root, repoPath, hostGit } = createThreeStepDagRepo(
      "teyrin-p2-controls-",
    );
    const adapter = new JsonFileParallelRunPersistenceV1(
      join(root, "parallel-controls.json"),
    );
    const orch = new DesktopOrchestratorRuntimeV1({
      hostGit,
      parallelRunAdapter: adapter,
    });

    const stepAStarted = createDeferred<void>();
    const releaseStepA = createDeferred<void>();
    const executionOrder: string[] = [];
    const seenStepCRoutes: Array<{
      readonly providerId?: string;
      readonly modelId?: string;
      readonly engine?: string;
    }> = [];

    try {
      const runId = "p2-live-step-ctrl";
      const runPromise = orch.runParallelCampaign({
        author: AUTHOR,
        baseBranch: "main",
        estimateIntegrationSpendUsd: null,
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        executeMerge: async () => assert.fail("not merging"),
        goal: "Test live per-step controls",
        goalRunId: runId,
        maxConcurrency: 2,
        planSteps: async () => ({
          steps: [
            {
              description: "Step A",
              id: "step-a",
              route: { modelId: "qwen3:8b", providerId: "ollama" },
              targetFiles: ["a.txt"],
              title: "Step A",
            },
            {
              dependencies: ["step-a"],
              description: "Step B (to be paused/resumed while A runs)",
              id: "step-b",
              route: { modelId: "qwen3:8b", providerId: "ollama" },
              targetFiles: ["b.txt"],
              title: "Step B",
            },
            {
              dependencies: ["step-b"],
              description: "Step C (to be cancelled, retried, and escalated)",
              id: "step-c",
              route: { modelId: "qwen3:8b", providerId: "ollama" },
              targetFiles: ["c.txt"],
              title: "Step C",
            },
          ],
        }),
        repoPath,
        requestMergeApproval: async () => ({ approved: false }),
        runLocalWorker: async () =>
          assert.fail("runRoutedWorker handles live control steps"),
        runRoutedWorker: async (step, pkg) => {
          executionOrder.push(step.id);
          if (step.id === "step-a") {
            stepAStarted.resolve();
            await releaseStepA.promise;
          }
          if (step.id === "step-c") {
            seenStepCRoutes.push({
              ...(step.engine ? { engine: step.engine } : {}),
              ...(step.route?.modelId ? { modelId: step.route.modelId } : {}),
              ...(step.route?.providerId
                ? { providerId: step.route.providerId }
                : {}),
            });
          }
          const target = step.targetFiles?.[0] ?? `${step.id}.txt`;
          writeFileSync(
            join(pkg.context.worktreePath, target),
            `${step.id}\n`,
            "utf8",
          );
          return {
            actualSpendUsd: 0,
            changedFiles: [target],
            modelId: step.route?.modelId ?? "qwen3:8b",
            providerId: step.route?.providerId ?? "ollama",
          };
        },
        runVerifier: async () => ({
          checks: [{ command: "fixture", exitCode: 0, passed: true }],
          diffPresent: true,
          passed: true,
          summary: "verified",
        }),
        workspaceId: "ws-controls",
      });

      // Wait until step-a is actively running inside the live campaign.
      await stepAStarted.promise;

      // 1. Pause step-b while step-a is running.
      const pausedB = await orch.pauseParallelStep(
        runId,
        "step-b",
        "Hold step-b while inspecting step-a",
      );
      assert.equal(
        pausedB.steps.find((s) => s.id === "step-b")?.status,
        "paused",
      );

      // 2. Cancel step-c, then retry step-c, then escalate/reassign step-c to openai/gpt-5.2 on codex-cli!
      const cancelledC = await orch.cancelParallelStep(
        runId,
        "step-c",
        "Replanning step-c",
      );
      assert.equal(
        cancelledC.steps.find((s) => s.id === "step-c")?.status,
        "cancelled",
      );
      const retriedC = await orch.retryParallelStep(runId, "step-c");
      assert.equal(
        retriedC.steps.find((s) => s.id === "step-c")?.status,
        "pending",
      );
      const escalatedC = await orch.escalateParallelStep(
        runId,
        "step-c",
        { modelId: "gpt-6.2-sol", providerId: "openai", routeId: "openai" },
        "codex-cli",
      );
      const escalatedStep = escalatedC.steps.find((s) => s.id === "step-c") as
        ParallelStepStateV1 | undefined;
      assert.equal(escalatedStep?.route?.providerId, "openai");
      assert.equal(escalatedStep?.route?.modelId, "gpt-6.2-sol");
      assert.equal(escalatedStep?.engine, "codex-cli");
      assert.equal(escalatedStep?.escalations, 1);

      // 3. Resume step-b and release step-a so the live run completes with reassigned step-c!
      const resumedB = await orch.resumeParallelStep(runId, "step-b");
      assert.equal(
        resumedB.steps.find((s) => s.id === "step-b")?.status,
        "pending",
      );
      releaseStepA.resolve();

      const finalState = await runPromise;
      assert.equal(finalState.status, "awaiting_merge_approval");
      assert.deepEqual(executionOrder, ["step-a", "step-b", "step-c"]);
      assert.deepEqual(seenStepCRoutes, [
        { engine: "codex-cli", modelId: "gpt-6.2-sol", providerId: "openai" },
      ]);

      // 4. F01 check: restricted parallel campaign rejects cloud escalation.
      const store = new ParallelRunStoreV1(adapter);
      const restrictedRun: ParallelRunStateV1 = {
        baseBranch: "main",
        classification: "restricted",
        createdAt: "2026-12-06T08:00:00.000Z",
        elapsedMs: 10,
        goal: "Restricted step",
        maxConcurrency: 2,
        maxSpendUsd: 1,
        reservedSpendUsd: 0,
        runId: "p2-restricted-esc",
        schemaVersion: "parallel-campaign-state-v1",
        spentUsd: 0,
        status: "paused",
        steps: [
          {
            attempts: 0,
            dependencies: [],
            description: "Local only",
            id: "s1",
            route: { modelId: "qwen3:8b", providerId: "ollama" },
            status: "pending",
            title: "S1",
          },
        ],
        updatedAt: "2026-12-06T08:00:00.000Z",
        workspaceId: "ws-controls",
      };
      await store.save(restrictedRun);
      const reloadedOrch = new DesktopOrchestratorRuntimeV1({
        hostGit,
        parallelRunAdapter: adapter,
      });
      await assert.rejects(
        reloadedOrch.escalateParallelStep("p2-restricted-esc", "s1", {
          modelId: "gpt-6.2-sol",
          providerId: "openai",
        }),
        /Cannot escalate restricted campaign step/iu,
      );
    } finally {
      releaseStepA.resolve();
      rmSync(root, { force: true, recursive: true });
    }
  },
);

test(
  "P2-5: encrypted checkpoint crash recovery and concurrent checkpoint consistency across runtime restart",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const { root, repoPath, hostGit, baseSha } =
      createThreeStepDagRepo("teyrin-p2-crash-");
    const userData = join(root, "profile");
    const finishBarrier = createPartyBarrier(2);
    const stepCalls = new Map<string, number>();
    const protectedGoalMarker = "CONFIDENTIAL_GOAL_TOKEN_981726";
    let runtime1: FounderDesktopRuntime | undefined;
    let runtime2: FounderDesktopRuntime | undefined;

    const createRuntime = async (pauseOnStepC: boolean) => {
      const instance = await FounderDesktopRuntime.create(
        userData,
        TEST_SESSION,
        undefined,
        1,
        "proj_p2_crash",
        {
          detectLocalClis: async () => [],
          discoverOllamaModels: async () => [],
          encryption: XOR_ENCRYPTION,
          orchestratorAdapters: {
            estimatedArchitectSpendUsd: null,
            estimatedLocalWorkerSpendUsd: null,
            estimatedVerifierSpendUsd: null,
            parallel: true,
            planGoalSteps: async () => ({
              steps: [
                {
                  description: "Fix alpha concurrently",
                  id: "step-a",
                  targetFiles: ["src/alpha.mjs"],
                  title: "Step A",
                  verificationCommands: ["node --test test/alpha.test.mjs"],
                },
                {
                  description: "Fix beta concurrently",
                  id: "step-b",
                  targetFiles: ["src/beta.mjs"],
                  title: "Step B",
                  verificationCommands: ["node --test test/beta.test.mjs"],
                },
                {
                  dependencies: ["step-a", "step-b"],
                  description: "Fix combined after restart",
                  id: "step-c",
                  targetFiles: ["src/combined.mjs"],
                  title: "Step C",
                  verificationCommands: ["node --test"],
                },
              ],
            }),
            runArchitectReview: async () => ({
              approved: true,
              feedback: "ok",
            }),
            runLocalWorker: async (pkg) => {
              const target = pkg.intent.targetFiles?.[0] ?? "";
              stepCalls.set(target, (stepCalls.get(target) ?? 0) + 1);
              if (target === "src/alpha.mjs" || target === "src/beta.mjs") {
                writeFileSync(
                  join(pkg.context.worktreePath, target),
                  target === "src/alpha.mjs"
                    ? "export function add(a, b) {\n  return a + b;\n}\n"
                    : "export function doubleValue(x) {\n  return x * 2;\n}\n",
                  "utf8",
                );
                // Release both workers simultaneously to stress concurrent checkpoint persistence.
                await finishBarrier.arrive();
                return {
                  actualSpendUsd: 0,
                  changedFiles: [target],
                  modelId: "qwen3:8b",
                  providerId: "ollama",
                };
              }
              if (pauseOnStepC) {
                const [activeRun] = await instance.listGoalRuns();
                assert.ok(activeRun);
                await instance.pauseGoalRun(activeRun.goalRunId);
                return {
                  actualSpendUsd: 0,
                  changedFiles: [],
                  modelId: "qwen3:8b",
                  providerId: "ollama",
                };
              }
              writeFileSync(
                join(pkg.context.worktreePath, "src/combined.mjs"),
                [
                  'import { add } from "./alpha.mjs";',
                  'import { doubleValue } from "./beta.mjs";',
                  "",
                  "export function doubleSum(a, b) {",
                  "  return doubleValue(add(a, b));",
                  "}",
                  "",
                ].join("\n"),
                "utf8",
              );
              return {
                actualSpendUsd: 0,
                changedFiles: ["src/combined.mjs"],
                modelId: "qwen3:8b",
                providerId: "ollama",
              };
            },
            verificationCommands: ["node --test"],
            verifierCommandRunner: nodeTestVerifierRunner,
            verifierProtectedPaths: ["test"],
          },
        },
      );
      return instance;
    };

    try {
      runtime1 = await createRuntime(true);
      const ws = await runtime1.openCodeFolder(repoPath);
      runtime1.selectCodeWorkspace(ws.id);

      const crashEvents: FounderChatStreamEventV1[] = [];
      for await (const event of runtime1.streamChat({
        chatMode: "orchestrate",
        conversationId: "conv_p2_crash",
        prompt: `Fix all bugs for ${protectedGoalMarker}`,
        runUntilComplete: true,
      })) {
        crashEvents.push(event);
      }
      assert.ok(crashEvents.length > 0);

      const [paused] = await runtime1.listGoalRuns();
      assert.ok(paused);
      assert.equal(paused.status, "paused");
      const shaA = paused.steps.find((s) => s.id === "step-a")?.commitSha;
      const shaB = paused.steps.find((s) => s.id === "step-b")?.commitSha;
      assert.ok(
        shaA && shaB,
        "Concurrent checkpoint writes must preserve BOTH step-a and step-b commit SHAs",
      );
      runtime1.close();
      runtime1 = undefined;

      // Verify persisted checkpoint files on disk do not leak plaintext goal marker.
      const diskFiles = walkFiles(userData);
      const rawParallelFiles = diskFiles.filter((filePath) =>
        /parallel|goal|orchestrat/iu.test(filePath),
      );
      for (const filePath of rawParallelFiles) {
        const raw = readFileSync(filePath, "utf8");
        assert.equal(
          raw.includes(protectedGoalMarker),
          false,
          `Encrypted checkpoint file ${filePath} must not contain plaintext goal marker`,
        );
      }

      // Restart fresh runtime and resume from encrypted checkpoint.
      runtime2 = await createRuntime(false);
      const resumed = await runtime2.resumeGoalRun(paused.goalRunId);
      assert.equal(resumed.status, "awaiting_merge_approval");
      assert.equal(
        resumed.steps.find((s) => s.id === "step-a")?.commitSha,
        shaA,
      );
      assert.equal(
        resumed.steps.find((s) => s.id === "step-b")?.commitSha,
        shaB,
      );
      assert.equal(stepCalls.get("src/alpha.mjs"), 1, "step-a must not re-run");
      assert.equal(stepCalls.get("src/beta.mjs"), 1, "step-b must not re-run");
      assert.equal(stepCalls.get("src/combined.mjs"), 2);
      assert.equal(await resolveGitHeadSha(hostGit, repoPath, "main"), baseSha);
    } finally {
      finishBarrier.dispose();
      runtime1?.close();
      runtime2?.close();
      rmSync(root, { force: true, recursive: true });
    }
  },
);

test(
  "P2-6: combined verification failure blocks approval; passing combined verification merges ONLY the exact approved SHA via ToolWriteGate",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const { root, repoPath, hostGit, baseSha } =
      createThreeStepDagRepo("teyrin-p2-gate-");
    const orch = new DesktopOrchestratorRuntimeV1({ hostGit });

    try {
      // 1. Combined verification failure blocks approval & merge completely.
      let approvalCalledOnFail = false;
      const failedRun = await orch.runParallelCampaign({
        author: AUTHOR,
        baseBranch: "main",
        estimateIntegrationSpendUsd: null,
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        executeMerge: async () =>
          assert.fail("Failed combined verification must never merge"),
        goal: "Fix all failing tests so node --test passes",
        goalRunId: "p2-combined-fail",
        maxConcurrency: 2,
        planSteps: async () => ({
          steps: [
            {
              description: "Fix alpha",
              id: "step-a",
              targetFiles: ["src/alpha.mjs"],
              title: "Alpha",
              verificationCommands: ["node --test test/alpha.test.mjs"],
            },
            {
              description: "Fix beta",
              id: "step-b",
              targetFiles: ["src/beta.mjs"],
              title: "Beta",
              verificationCommands: ["node --test test/beta.test.mjs"],
            },
          ],
        }),
        repoPath,
        requestMergeApproval: async () => {
          approvalCalledOnFail = true;
          return { approved: true };
        },
        runLocalWorker: async (pkg) => {
          const file = pkg.intent.targetFiles?.[0] ?? "";
          writeFileSync(
            join(pkg.context.worktreePath, file),
            file === "src/alpha.mjs"
              ? "export function add(a, b) {\n  return a + b;\n}\n"
              : "export function doubleValue(x) {\n  return x * 2;\n}\n",
            "utf8",
          );
          return {
            actualSpendUsd: 0,
            changedFiles: [file],
            modelId: "qwen3:8b",
            providerId: "ollama",
          };
        },
        verificationCommands: ["node --test"],
        verifierCommandRunner: nodeTestVerifierRunner,
        workspaceId: "ws-gate",
      });
      // Combined `node --test` fails because src/combined.mjs was not fixed!
      assert.equal(failedRun.status, "failed");
      assert.equal(approvalCalledOnFail, false);
      assert.equal(await resolveGitHeadSha(hostGit, repoPath, "main"), baseSha);

      // 2. Passing combined verification + ToolWriteGate exact-SHA enforcement.
      const worktree = await prepareGitWorktree({
        baseBranch: "main",
        hostGit,
        repoPath,
        workPackageId: "wp-exact-sha",
      });
      writeFileSync(
        join(worktree.worktreePath, "src/alpha.mjs"),
        "export function add(a, b) {\n  return a + b;\n}\n",
        "utf8",
      );
      writeFileSync(
        join(worktree.worktreePath, "src/beta.mjs"),
        "export function doubleValue(x) {\n  return x * 2;\n}\n",
        "utf8",
      );
      writeFileSync(
        join(worktree.worktreePath, "src/combined.mjs"),
        [
          'import { add } from "./alpha.mjs";',
          'import { doubleValue } from "./beta.mjs";',
          "",
          "export function doubleSum(a, b) {",
          "  return doubleValue(add(a, b));",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      runGit(worktree.worktreePath, ["add", "-A"]);
      runGit(worktree.worktreePath, [
        "commit",
        "-q",
        "-m",
        "Verified combined",
      ]);
      const verifiedSha = runGit(worktree.worktreePath, ["rev-parse", "HEAD"]);

      const pkg = {
        authority: {
          mergePolicy: "owner_approval_required",
          verifierProtectedPaths: ["test"],
          workerWritablePaths: ["src/**"],
        },
        context: {
          baseBranch: "main",
          baseHeadSha: baseSha,
          repoPath,
          worktreeBranch: worktree.worktreeBranch,
          worktreePath: worktree.worktreePath,
        },
        execution: {
          allowCloudEscalation: false,
          maxLocalRepairAttempts: 1,
          maxSpendUsd: 1,
          reservedSpendUsd: 0,
          spentUsd: 0,
        },
        handoff: { attempts: [] },
        identity: {
          classification: "internal",
          createdAt: "2026-12-06T08:00:00.000Z",
          updatedAt: "2026-12-06T08:00:00.000Z",
          workPackageId: "wp-exact-sha",
          workspaceId: "ws-gate",
        },
        intent: {
          acceptanceCriteria: ["node --test passes"],
          goal: "Exact SHA merge",
          targetFiles: ["src/alpha.mjs", "src/beta.mjs", "src/combined.mjs"],
        },
        schemaVersion: "work-package-v1",
        status: "awaiting_merge_approval",
        verification: { commands: ["node --test"], required: true },
      } as unknown as WorkPackageV1;

      const passingVerification = {
        checks: [{ command: "node --test", exitCode: 0, passed: true }],
        diffPresent: true,
        passed: true,
        summary: "All tests pass",
      };

      const gateStore = new LocalStateStore({
        databasePath: join(root, "gate-state.sqlite"),
        keyProvider: {
          getProfileKey: () => ({
            key: new Uint8Array(32).fill(7),
            keyId: "key_p2_gate",
          }),
        },
        profileId: "p2_gate_test",
      });
      const gateLedger = new TrustedActionRepositoryV1(gateStore, TEST_SCOPE);
      const seenApprovalRequests: string[] = [];
      const gate = new ToolWriteGate({
        approve: async (request) => {
          seenApprovalRequests.push(
            `${request.destination}|${request.fields.map((f) => `${f.label}=${f.value}`).join(";")}`,
          );
          return { alwaysAllow: false, approved: true };
        },
        authority: {
          deviceId: TEST_SESSION.deviceId,
          scope: TEST_SCOPE,
          sessionEpoch: 1,
        },
        evaluatePolicy: () => ({
          decision: "ask",
          reason: "Owner merge approval required",
        }),
        ledger: gateLedger,
        preferences: {
          allowAlways: () => undefined,
          isAlwaysAllowed: () => false,
        },
        taskId: "task_p2_exact_sha",
      });

      // Mismatched expectedWorktreeHeadSha MUST fail and keep main untouched!
      const staleMerge = await executePolicyGatedMerge({
        author: AUTHOR,
        cleanupWorktree: false,
        expectedWorktreeHeadSha: "0".repeat(40),
        hostGit,
        repoPath,
        toolCallId: "merge-stale-sha-1",
        verification: passingVerification,
        workPackage: pkg,
        writeGate: gate,
      });
      assert.equal(staleMerge.status, "failed");
      assert.equal(await resolveGitHeadSha(hostGit, repoPath, "main"), baseSha);

      // Exact approved SHA succeeds via ToolWriteGate and advances main === verifiedSha.
      const approvedMerge = await executePolicyGatedMerge({
        author: AUTHOR,
        cleanupWorktree: true,
        expectedWorktreeHeadSha: verifiedSha,
        hostGit,
        repoPath,
        toolCallId: "merge-approved-sha-2",
        verification: passingVerification,
        workPackage: pkg,
        writeGate: gate,
      });
      assert.equal(
        approvedMerge.status,
        "merged",
        approvedMerge.status === "merged" ? "" : approvedMerge.reason,
      );
      assert.ok(seenApprovalRequests.length >= 1);
      assert.equal(
        await resolveGitHeadSha(hostGit, repoPath, "main"),
        verifiedSha,
      );
      const postMergeTest = await nodeTestVerifierRunner("node --test", {
        cwd: repoPath,
        timeoutMs: 30_000,
      });
      assert.equal(postMergeTest.exitCode, 0, postMergeTest.stderr);
      gateStore.close();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
);

test(
  "P2-7: matched sequential (concurrency 1) vs parallel (concurrency 2) comparison proves parallel speedup AND distinguishes resource-constrained serialisation from scheduler failure",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const WORK_DURATION_MS = 250;
    const ollama = createOllamaProviderDefinition(["qwen3:8b"], {
      endpoint: "http://127.0.0.1:11434",
    });

    const runMatchedTrial = async (
      trialLabel: string,
      maxConcurrency: number,
      pressure: "normal" | "warn_high_swap",
    ) => {
      const { root, repoPath, hostGit } = createThreeStepDagRepo(
        `teyrin-p2-${trialLabel}-`,
      );
      const overlapBarrier =
        maxConcurrency >= 2 && pressure === "normal"
          ? createPartyBarrier(2, 15_000)
          : undefined;
      const manager = new LocalResourceManagerV1({
        memoryInfo: () => ({
          freeBytes: (pressure === "normal" ? 16_384 : 3_072) * 1024 * 1024,
          totalBytes: (pressure === "normal" ? 32_768 : 16_384) * 1024 * 1024,
        }),
        platform: "darwin",
        runCommand: async (cmd) =>
          cmd === "memory_pressure"
            ? {
                exitCode: 0,
                stderr: "",
                stdout:
                  pressure === "normal"
                    ? "System-wide memory free percentage: 60%\n"
                    : "System-wide memory free percentage: 20%\n",
              }
            : {
                exitCode: 0,
                stderr: "",
                stdout:
                  pressure === "normal"
                    ? "vm.swapusage: total = 4096.00M  used = 128.00M  free = 3968.00M\n"
                    : "vm.swapusage: total = 4096.00M  used = 2800.00M  free = 1296.00M\n",
              },
      });
      try {
        await manager.sampleMemoryPressure();
        const recommendation = manager.recommendLocalParallelism({
          requestedConcurrency: maxConcurrency,
        });
        const resourceLimit = computeParallelResourceLimit({
          activeProviderIds: ["ollama"],
          cooldownProviderIds: new Set(),
          cpuCount: 10,
          hasLocalWorker: true,
          hasRemoteWorker: false,
          loadAvg1m: 1,
          maxConcurrency,
          snapshot: manager.getSnapshot(),
        });

        const orch = new DesktopOrchestratorRuntimeV1({ hostGit });
        let active = 0;
        let peak = 0;
        const intervals: Array<{
          readonly start: number;
          readonly end: number;
        }> = [];
        const workIntervals: Array<{
          readonly start: number;
          readonly end: number;
        }> = [];
        const state = await orch.runParallelCampaign({
          author: AUTHOR,
          baseBranch: "main",
          estimateIntegrationSpendUsd: null,
          estimatePlanSpendUsd: null,
          estimateStepSpendUsd: null,
          executeMerge: async () => assert.fail("not merging"),
          goal: `Matched trial ${trialLabel}`,
          goalRunId: `p2-trial-${trialLabel}`,
          maxConcurrency,
          planSteps: async () => ({
            steps: [
              {
                description: "Fix alpha",
                id: "step-a",
                route: { modelId: "qwen3:8b", providerId: "ollama" },
                targetFiles: ["src/alpha.mjs"],
                title: "Alpha",
              },
              {
                description: "Fix beta",
                id: "step-b",
                route: { modelId: "qwen3:8b", providerId: "ollama" },
                targetFiles: ["src/beta.mjs"],
                title: "Beta",
              },
            ],
          }),
          repoPath,
          requestMergeApproval: async () => ({ approved: false }),
          resourceLimit: () => resourceLimit,
          runLocalWorker: async () =>
            assert.fail("runRoutedWorker handles trial"),
          runRoutedWorker: async (step, pkg) => {
            const start = Date.now();
            active += 1;
            peak = Math.max(peak, active);
            let workStart = start;
            try {
              if (overlapBarrier) {
                await overlapBarrier.arrive();
                workStart = Date.now();
              }
              await sleep(WORK_DURATION_MS);
              const file = step.targetFiles?.[0] ?? "";
              writeFileSync(
                join(pkg.context.worktreePath, file),
                file === "src/alpha.mjs"
                  ? "export function add(a, b) {\n  return a + b;\n}\n"
                  : "export function doubleValue(x) {\n  return x * 2;\n}\n",
                "utf8",
              );
              return {
                actualSpendUsd: 0,
                changedFiles: [file],
                modelId: "qwen3:8b",
                providerId: "ollama",
              };
            } finally {
              const end = Date.now();
              intervals.push({ end, start });
              workIntervals.push({ end, start: workStart });
              active -= 1;
            }
          },
          runVerifier: async () => ({
            checks: [{ command: "fixture", exitCode: 0, passed: true }],
            diffPresent: true,
            passed: true,
            summary: "verified",
          }),
          selectNextSteps: createMixedParallelStepSelector({
            classification: "internal",
            configured: [ollama],
            recommendLocalParallelism: (opts) =>
              manager.recommendLocalParallelism(opts),
            requestedConcurrency: maxConcurrency,
          }),
          workspaceId: "ws-trial",
        });

        const computeOverlapMs = (
          entries: ReadonlyArray<{
            readonly start: number;
            readonly end: number;
          }>,
        ): number =>
          entries.length === 2
            ? Math.max(
                0,
                Math.min(entries[0]!.end, entries[1]!.end) -
                  Math.max(entries[0]!.start, entries[1]!.start),
              )
            : 0;
        const overlapMs = computeOverlapMs(intervals);
        const workOverlapMs = computeOverlapMs(workIntervals);
        const workPhaseWallMs =
          workIntervals.length === 2
            ? Math.max(workIntervals[0]!.end, workIntervals[1]!.end) -
              Math.min(workIntervals[0]!.start, workIntervals[1]!.start)
            : 0;
        const totalWorkerWorkMs = workIntervals.reduce(
          (sum, entry) => sum + Math.max(0, entry.end - entry.start),
          0,
        );
        return {
          overlapMs,
          peak,
          recommendation,
          resourceLimit,
          status: state.status,
          totalWorkerWorkMs,
          workOverlapMs,
          workPhaseWallMs,
        };
      } finally {
        overlapBarrier?.dispose();
        manager.dispose();
        rmSync(root, { force: true, recursive: true });
      }
    };

    const sequential = await runMatchedTrial("seq-c1", 1, "normal");
    const parallel = await runMatchedTrial("par-c2", 2, "normal");
    const constrained = await runMatchedTrial(
      "constrained-c2",
      2,
      "warn_high_swap",
    );

    assert.equal(sequential.status, "awaiting_merge_approval");
    assert.equal(parallel.status, "awaiting_merge_approval");
    assert.equal(constrained.status, "awaiting_merge_approval");

    assert.equal(sequential.peak, 1);
    assert.equal(sequential.overlapMs, 0);

    assert.equal(parallel.peak, 2);
    assert.ok(parallel.overlapMs > 0);
    assert.ok(parallel.workOverlapMs > 0);
    assert.ok(
      parallel.workPhaseWallMs < sequential.workPhaseWallMs,
      `Expected parallel worker phase (${parallel.workPhaseWallMs}ms) < sequential (${sequential.workPhaseWallMs}ms)`,
    );
    assert.ok(
      parallel.workPhaseWallMs < parallel.totalWorkerWorkMs,
      `Expected parallel worker phase (${parallel.workPhaseWallMs}ms) < summed worker work (${parallel.totalWorkerWorkMs}ms)`,
    );

    // Explicitly distinguishes resource-constrained serialisation from scheduler failure.
    assert.equal(constrained.peak, 1);
    assert.equal(constrained.overlapMs, 0);
    assert.equal(constrained.recommendation.maxLocalConcurrent, 1);
    assert.equal(constrained.recommendation.pressureLevel, "warn");
    assert.equal(constrained.resourceLimit, 1);
    assert.match(constrained.recommendation.reason, /swap|pressure|1/iu);
  },
);

// ============================================================================
// PRIORITY 4: INTELLIGENT MODEL FABRIC FULL RUNTIME VERIFICATION SUITE
// ============================================================================

async function createMultiProviderRuntimeHarness(options?: {
  readonly detectLocalClis?: () => Promise<readonly LocalCliDetectionV1[]>;
  readonly now?: () => number;
  readonly ollamaModels?: readonly string[];
  readonly respond?: (call: RecordedRoutingCall) => Response;
}) {
  const root = mkdtempSync(join(tmpdir(), "teyrin-p4-fabric-"));
  const calls: RecordedRoutingCall[] = [];
  const cliCalls: Array<{
    readonly providerId: string;
    readonly model: string;
  }> = [];

  const open = async () => {
    const rt = await FounderDesktopRuntime.create(
      root,
      TEST_SESSION,
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: ({ policy }) =>
          createBoundedProviderAdapter({
            fetchImplementation: async (input, init) => {
              const url =
                typeof input === "string"
                  ? input
                  : input instanceof URL
                    ? input.toString()
                    : input.url;
              const body = JSON.parse(String(init?.body ?? "{}")) as {
                readonly model?: string;
              };
              const model = body.model ?? "unknown-model";
              const recorded: RecordedRoutingCall = {
                model,
                policy,
                providerId: policy.endpointProfile.id,
                url,
              };
              calls.push(recorded);
              if (options?.respond) {
                return options.respond(recorded);
              }
              if (url.includes("api.anthropic.com")) {
                return anthropicTextSseResponse(
                  `Anthropic answered (${model})`,
                );
              }
              return openAiSseResponse(model, `Answered by ${model}`);
            },
            policy,
          }),
        createLocalCliAdapter: ({ policy, providerId }) => ({
          route: {
            endpoint: policy.endpointProfile.endpoint,
            id: policy.endpointProfile.id,
            kind: "direct",
          },
          async *stream(request): AsyncIterable<ModelEvent> {
            cliCalls.push({ model: request.model, providerId });
            const replyText = `CLI ${providerId} answered (${request.model})`;
            yield {
              delta: { text: replyText, type: "text" },
              index: 0,
              requestId: request.id,
              type: "response.delta",
            };
            yield {
              content: [{ text: replyText, type: "text" }],
              finishReason: "stop",
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: providerId,
              requestId: request.id,
              type: "response.completed",
              usage: {
                completionTokens: 8,
                promptTokens: 20,
                totalTokens: 28,
              },
            };
          },
        }),
        detectLocalClis: options?.detectLocalClis ?? (async () => []),
        discoverOllamaModels: async () =>
          (options?.ollamaModels ?? ["qwen3:8b", "qwen2.5-coder:14b"]).map(
            (name) => ({
              digest: `sha256:${name}`,
              modifiedAt: "2026-12-06T00:00:00.000Z",
              name,
              sizeBytes: 4_500_000_000,
            }),
          ),
        encryption: XOR_ENCRYPTION,
        ...(options?.now ? { now: options.now } : {}),
      },
    );
    rt.setAutomaticMemoryPreference("off");
    return rt;
  };

  const runtime = await open();
  return {
    calls,
    cleanup: () => {
      runtime.close();
      rmSync(root, { force: true, recursive: true });
    },
    cliCalls,
    reopen: open,
    root,
    runtime,
  };
}

test(
  "P4-1: all 8 routing presets persist in LocalStateStore and execute the expected provider/model through FounderDesktopRuntime",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const claudeDetection: LocalCliDetectionV1 = {
      authStatus: "authenticated",
      command: "claude",
      defaultModel: "sonnet",
      displayName: "Claude Code CLI",
      id: "claude-cli",
      installHint: "npm i -g @anthropic-ai/claude-code",
      installed: true,
      loginHint: "claude login",
      version: "1.0.0",
    };
    const harness = await createMultiProviderRuntimeHarness({
      detectLocalClis: async () => [claudeDetection],
      ollamaModels: ["qwen3:8b"],
    });
    let reopened: FounderDesktopRuntime | undefined;

    try {
      await harness.runtime.configureProvider(
        "anthropic",
        "sk-ant-p4-test-key-1234567890",
      );
      await harness.runtime.configureProvider(
        "deepseek",
        "sk-ds-p4-test-key-1234567890",
      );
      await harness.runtime.configureProvider(
        "openai",
        "sk-oai-p4-test-key-1234567890",
      );

      // Verify all 8 canonical presets are recognised.
      assert.deepEqual(
        [...ROUTING_PRESETS],
        [
          "autonomous_value",
          "local_only",
          "cheapest_verified",
          "balanced",
          "maximum_quality",
          "subscription_first",
          "speed",
          "custom",
        ],
      );

      // 1. local_only: MUST route strictly to local Ollama even with cloud + CLI configured.
      await harness.runtime.setRoutingPreset("local_only");
      assert.equal(harness.runtime.getRoutingPreset(), "local_only");
      const localTurn = await collectChatTurn(harness.runtime, {
        conversationId: "conv_p4_local_only",
        prompt: "Refactor src/math.ts to fix an off-by-one bug",
        routeId: "auto",
      });
      assert.equal(localTurn.routed?.profileId, "ollama");
      assert.match(localTurn.routed?.reason ?? "", /Local only/iu);

      // 2. subscription_first: MUST prefer $0 subscription CLI over paid APIs.
      await harness.runtime.setRoutingPreset("subscription_first");
      const subTurn = await collectChatTurn(harness.runtime, {
        conversationId: "conv_p4_sub_first",
        prompt: "Refactor src/app.ts to simplify error handling",
        routeId: "auto",
      });
      assert.equal(subTurn.routed?.profileId, "claude-cli");
      assert.ok(harness.cliCalls.length >= 1);

      // 3. maximum_quality: MUST pick a flagship model for deep reasoning.
      await harness.runtime.setRoutingPreset("maximum_quality");
      const maxQualTurn = await collectChatTurn(harness.runtime, {
        conversationId: "conv_p4_max_qual",
        prompt:
          "Compare the architectural trade-offs and second-order implications of CRDTs versus OT for offline-first sync",
        routeId: "auto",
      });
      assert.ok(
        /opus|gpt-5\.2|reasoner/iu.test(maxQualTurn.routed?.model ?? ""),
        `Expected flagship model under maximum_quality, got ${JSON.stringify(maxQualTurn.routed)}`,
      );

      // 4. cheapest_verified: picks low-cost/local model rather than expensive flagship.
      await harness.runtime.setRoutingPreset("cheapest_verified");
      const cheapTurn = await collectChatTurn(harness.runtime, {
        conversationId: "conv_p4_cheapest",
        prompt: "What is the capital of Portugal?",
        routeId: "auto",
      });
      assert.notEqual(cheapTurn.routed?.model, "claude-opus-5-6");
      assert.ok(
        ["ollama", "claude-cli", "deepseek", "openai"].includes(
          cheapTurn.routed?.profileId ?? "",
        ),
      );

      // 5. speed: picks a fast-tier model.
      await harness.runtime.setRoutingPreset("speed");
      const speedTurn = await collectChatTurn(harness.runtime, {
        conversationId: "conv_p4_speed",
        prompt: "Explain why TCP uses a three-way handshake in two sentences.",
        routeId: "auto",
      });
      assert.ok(
        /haiku|mini|8b|flash/iu.test(speedTurn.routed?.model ?? ""),
        `Expected fast-tier model under speed preset, got ${JSON.stringify(speedTurn.routed)}`,
      );

      // 6. balanced: routes coding to strong $0 subscription / balanced route.
      await harness.runtime.setRoutingPreset("balanced");
      const balancedTurn = await collectChatTurn(harness.runtime, {
        conversationId: "conv_p4_balanced",
        prompt: "Debug this TypeScript compiler error in src/index.ts",
        routeId: "auto",
      });
      assert.ok(balancedTurn.routed?.profileId);

      // 7. custom: honours explicit per-task owner route table pin and persists across restart!
      await harness.runtime.setRoutingPreset("custom");
      await harness.runtime.setRouteTable({
        coding: { model: "deepseek-flash", providerId: "deepseek" },
      });
      const customTurn = await collectChatTurn(harness.runtime, {
        conversationId: "conv_p4_custom",
        prompt: "Fix the regex parser in src/parser.ts",
        routeId: "auto",
      });
      assert.equal(customTurn.routed?.profileId, "deepseek");
      assert.equal(customTurn.routed?.model, "deepseek-flash");

      // Persist check across runtime restart.
      harness.runtime.close();
      reopened = await harness.reopen();
      assert.equal(reopened.getRoutingPreset(), "custom");
    } finally {
      reopened?.close();
      harness.cleanup();
    }
  },
);

test(
  "P4-2: all 8 model roles persist across restart, dispatch in orchestration with reasoningEffort propagation, and background role is honoured",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const harness = await createMultiProviderRuntimeHarness({
      ollamaModels: ["qwen3:8b", "qwen2.5-coder:14b"],
    });
    let reopened: FounderDesktopRuntime | undefined;

    try {
      await harness.runtime.configureProvider(
        "anthropic",
        "sk-ant-p4-roles-key-1234567890",
      );
      await harness.runtime.configureProvider(
        "openai",
        "sk-oai-p4-roles-key-1234567890",
      );
      await harness.runtime.configureProvider(
        "deepseek",
        "sk-ds-p4-roles-key-1234567890",
      );

      const saved = await harness.runtime.setOrchestrationRoutes({
        architect: {
          engineId: "native",
          model: "claude-opus-5-6",
          providerId: "anthropic",
          reasoningEffort: "xhigh",
        },
        background: {
          engineId: "native",
          model: "qwen3:8b",
          providerId: "ollama",
          reasoningEffort: "low",
        },
        cloudEscalation: {
          engineId: "native",
          model: "gpt-6.2-sol",
          providerId: "openai",
          reasoningEffort: "high",
        },
        localWorker: {
          engineId: "native",
          model: "qwen2.5-coder:14b",
          providerId: "ollama",
          reasoningEffort: "medium",
        },
        repair: {
          engineId: "native",
          model: "deepseek-flash",
          providerId: "deepseek",
          reasoningEffort: "high",
        },
        research: {
          engineId: "native",
          model: "gpt-6-luna",
          providerId: "openai",
          reasoningEffort: "low",
        },
        reviewer: {
          engineId: "native",
          model: "deepseek-v4-pro",
          providerId: "deepseek",
          reasoningEffort: "high",
        },
        specialist: {
          engineId: "native",
          model: "claude-sonnet-5-6",
          providerId: "anthropic",
          reasoningEffort: "high",
        },
      });

      const allEightRoles = [
        "architect",
        "localWorker",
        "research",
        "repair",
        "reviewer",
        "cloudEscalation",
        "background",
        "specialist",
      ] as const;
      for (const role of allEightRoles) {
        assert.ok(saved.routes[role], `Expected role ${role} to be saved`);
      }

      // Restart from encrypted LocalStateStore and verify all 8 roles + engineId + reasoningEffort survive.
      harness.runtime.close();
      reopened = await harness.reopen();
      const reloaded = await reopened.getOrchestrationRoutesState();
      assert.equal(reloaded.routes.architect?.model, "claude-opus-5-6");
      assert.equal(reloaded.routes.architect?.reasoningEffort, "xhigh");
      assert.equal(reloaded.routes.localWorker?.model, "qwen2.5-coder:14b");
      assert.equal(reloaded.routes.localWorker?.reasoningEffort, "medium");
      assert.equal(reloaded.routes.research?.model, "gpt-6-luna");
      assert.equal(reloaded.routes.repair?.model, "deepseek-flash");
      assert.equal(reloaded.routes.reviewer?.model, "deepseek-v4-pro");
      assert.equal(reloaded.routes.cloudEscalation?.model, "gpt-6.2-sol");
      assert.equal(reloaded.routes.background?.model, "qwen3:8b");
      assert.equal(reloaded.routes.specialist?.model, "claude-sonnet-5-6");

      // Propagate all worker roles + reasoningEffort through resolveParallelWorkerRoutes and DesktopOrchestratorRuntimeV1!
      const ollama = createOllamaProviderDefinition(
        ["qwen3:8b", "qwen2.5-coder:14b"],
        { endpoint: "http://127.0.0.1:11434" },
      );
      const anthropic = BUILT_IN_FOUNDER_PROVIDERS.find(
        (p) => p.id === "anthropic",
      )!;
      const openai = BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "openai")!;
      const deepseek = BUILT_IN_FOUNDER_PROVIDERS.find(
        (p) => p.id === "deepseek",
      )!;
      const providers = [ollama, anthropic, openai, deepseek];

      const baseRoutes = selectOrchestrationRoutes({
        classification: "internal",
        preferredArchitectRoute: {
          modelId: reloaded.routes.architect!.model,
          providerId: reloaded.routes.architect!.providerId,
        },
        preferredCloudEscalationRoute: {
          modelId: reloaded.routes.cloudEscalation!.model,
          providerId: reloaded.routes.cloudEscalation!.providerId,
        },
        preferredLocalWorkerRoute: {
          modelId: reloaded.routes.localWorker!.model,
          providerId: reloaded.routes.localWorker!.providerId,
        },
        preferredReviewerRoute: {
          modelId: reloaded.routes.reviewer!.model,
          providerId: reloaded.routes.reviewer!.providerId,
        },
        providers,
      });
      assert.equal(baseRoutes.architectRoute?.modelId, "claude-opus-5-6");
      assert.equal(baseRoutes.localWorkerRoute?.modelId, "qwen2.5-coder:14b");
      assert.equal(baseRoutes.reviewerRoute?.modelId, "deepseek-v4-pro");
      assert.equal(baseRoutes.cloudEscalationRoute?.modelId, "gpt-6.2-sol");

      const workerRoles = resolveParallelWorkerRoutes({
        classification: "internal",
        configured: providers,
        routes: baseRoutes,
        savedRoutes: reloaded.routes,
      });
      assert.equal(workerRoles.implementation?.reasoningEffort, "medium");
      assert.equal(workerRoles.research?.reasoningEffort, "low");
      assert.equal(workerRoles.repair?.reasoningEffort, "high");
      assert.equal(workerRoles.specialist?.reasoningEffort, "high");

      const {
        root: repoRoot,
        repoPath,
        hostGit,
      } = createThreeStepDagRepo("teyrin-p4-roles-run-");
      try {
        const orch = new DesktopOrchestratorRuntimeV1({ hostGit });
        const observedEfforts = new Map<string, string | undefined>();
        const campaign = await orch.runGoalCampaign({
          baseBranch: "main",
          goal: "Verify reasoningEffort propagation across worker roles",
          goalRunId: "p4-roles-effort",
          maxSpendUsd: 5,
          parallel: {
            maxConcurrency: 3,
            planEstimate: null,
            reviewEstimate: null,
            runRoutedWorker: async (step, pkg) => {
              observedEfforts.set(step.id, step.route?.reasoningEffort);
              if (!step.readOnly) {
                const target = step.targetFiles?.[0] ?? `${step.id}.txt`;
                writeFileSync(
                  join(pkg.context.worktreePath, target),
                  `${step.id}\n`,
                  "utf8",
                );
              }
              return {
                actualSpendUsd: 0,
                changedFiles: step.readOnly
                  ? []
                  : [...(step.targetFiles ?? [])],
                modelId: step.route?.modelId ?? "qwen3:8b",
                providerId: step.route?.providerId ?? "ollama",
              };
            },
            workerCosts: new Map([
              ["ollama::qwen2.5-coder:14b", null],
              ["openai::gpt-6-luna", 0.01],
              ["deepseek::deepseek-flash", 0.01],
              ["anthropic::claude-sonnet-5-6", 0.02],
            ]),
            workerEstimate: null,
            workerRoutes: workerRoles,
          },
          planSteps: async () => ({
            steps: [
              {
                description: "Read-only audit",
                id: "s-research",
                title: "Research",
                workerRole: "research",
              },
              {
                description: "Implement",
                id: "s-impl",
                targetFiles: ["impl.txt"],
                title: "Implement",
                workerRole: "implementation",
              },
              {
                description: "Repair",
                id: "s-repair",
                targetFiles: ["repair.txt"],
                title: "Repair",
                workerRole: "repair",
              },
              {
                description: "Specialist",
                id: "s-spec",
                targetFiles: ["spec.txt"],
                title: "Specialist",
                workerRole: "specialist",
              },
            ],
          }),
          projectId: "proj-p4-roles",
          repoPath,
          runArchitectReview: async () => ({ approved: true, feedback: "ok" }),
          runLocalWorker: async () => assert.fail("routed worker used"),
          runVerifier: async () => ({
            checks: [{ command: "fixture", exitCode: 0, passed: true }],
            diffPresent: true,
            passed: true,
            summary: "verified",
          }),
          workspaceId: "ws-p4-roles",
        });

        assert.equal(
          campaign.state.status,
          "awaiting_merge_approval",
          `unexpected status: ${JSON.stringify(campaign.state)}`,
        );
        assert.equal(observedEfforts.get("s-research"), "low");
        assert.equal(observedEfforts.get("s-impl"), "medium");
        assert.equal(observedEfforts.get("s-repair"), "high");
        assert.equal(observedEfforts.get("s-spec"), "high");
      } finally {
        rmSync(repoRoot, { force: true, recursive: true });
      }
    } finally {
      reopened?.close();
      harness.cleanup();
    }
  },
);

test(
  "P4-3: automatic, preferred (with explicit fallback explanation), and locked (never substitutes) pins through FounderDesktopRuntime",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    let failOpenAi = false;
    const harness = await createMultiProviderRuntimeHarness({
      ollamaModels: ["qwen3:8b"],
      respond: (call) => {
        if (call.providerId === "openai" && failOpenAi) {
          return new Response(
            JSON.stringify({ error: { message: "Rate limit exceeded" } }),
            {
              headers: { "content-type": "application/json" },
              status: 429,
            },
          );
        }
        return openAiSseResponse(call.model, `Reply from ${call.providerId}`);
      },
    });

    try {
      await harness.runtime.configureProvider(
        "openai",
        "sk-oai-pin-test-1234567890",
      );
      await harness.runtime.configureProvider(
        "deepseek",
        "sk-ds-pin-test-1234567890",
      );

      // 1. Automatic (no pin): Auto picks an eligible route and explains why.
      await harness.runtime.setRoutingPreset("balanced");
      await harness.runtime.setRouteTable({});
      const autoTurn = await collectChatTurn(harness.runtime, {
        conversationId: "conv_pin_auto",
        prompt: "What is 2 + 2?",
        routeId: "auto",
      });
      assert.ok(autoTurn.routed?.model);
      assert.match(autoTurn.routed?.reason ?? "", /Auto/u);

      // 2. Preferred pin: uses preferred model when healthy, falls back with explicit explanation when unavailable.
      await harness.runtime.setRouteTable({
        coding: { model: "gpt-6.2-sol", providerId: "openai" },
      });
      const healthyPreferred = await collectChatTurn(harness.runtime, {
        conversationId: "conv_pin_pref_ok",
        prompt: "Fix the syntax error in src/utils.ts",
        routeId: "auto",
      });
      assert.equal(healthyPreferred.routed?.profileId, "openai");
      assert.equal(healthyPreferred.routed?.model, "gpt-6.2-sol");

      failOpenAi = true;
      const fallbackTurn = await collectChatTurn(harness.runtime, {
        conversationId: "conv_pin_pref_fallback",
        prompt: "Refactor src/utils.ts to remove duplicate code",
        routeId: "auto",
      });
      assert.notEqual(fallbackTurn.routed?.profileId, "openai");
      assert.match(
        fallbackTurn.routed?.reason ?? "",
        /gpt-6\.2-sol was unavailable.*switched to|preferred .* unavailable|used .* instead/iu,
        `Expected explicit preferred-fallback explanation, got: ${fallbackTurn.routed?.reason}`,
      );

      // 3. Locked pin: NEVER silently substitutes when locked provider is failing/cooled down!
      await harness.runtime.setRouteTable({
        coding: { locked: true, model: "gpt-6.2-sol", providerId: "openai" },
      });
      const callsBeforeLocked = harness.calls.length;
      await assert.rejects(
        collectChatTurn(harness.runtime, {
          conversationId: "conv_pin_locked_fail",
          prompt: "Debug this TypeScript interface in src/types.ts",
          routeId: "auto",
        }),
        /locked|unavailable|no eligible|rate limit/iu,
      );
      const callsDuringLocked = harness.calls.slice(callsBeforeLocked);
      assert.equal(
        callsDuringLocked.some((call) => call.providerId !== "openai"),
        false,
        "Locked pin must NEVER silently substitute another provider",
      );
    } finally {
      harness.cleanup();
    }
  },
);

test("P4-4: confidence-adjusted task-specific rankings, independent reviewer excluding architect AND worker, engine-separated scorecards (native vs codex-cli), and verification-source distinction", () => {
  let persisted: Record<string, unknown> | undefined;
  const store = new ModelScorecardStoreV1({
    load: () => persisted,
    save: (next) => {
      persisted = next;
    },
  });

  // 1. Small sample (2/2 lucky) vs established evidence (18/20) on coding:
  for (let i = 0; i < 2; i += 1) {
    store.recordVerifiedTaskOutcome({
      costUsd: 0.01,
      engineId: "native",
      latencyMs: 3_000,
      modelId: "lucky-model",
      passed: true,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "coding_verifier",
    });
  }
  for (let i = 0; i < 18; i += 1) {
    store.recordVerifiedTaskOutcome({
      costUsd: 0.01,
      engineId: "native",
      latencyMs: 3_000,
      modelId: "proven-model",
      passed: true,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "coding_verifier",
    });
  }
  for (let i = 0; i < 2; i += 1) {
    store.recordVerifiedTaskOutcome({
      costUsd: 0.01,
      engineId: "native",
      latencyMs: 3_000,
      modelId: "proven-model",
      passed: false,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "orchestrator",
    });
  }

  // 2. Engine-separated performance: same model weak on native, strong on codex-cli.
  for (let i = 0; i < 8; i += 1) {
    store.recordVerifiedTaskOutcome({
      costUsd: 0,
      engineId: "codex-cli",
      latencyMs: 2_500,
      modelId: "lucky-model",
      passed: true,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "orchestrator",
    });
    store.recordVerifiedTaskOutcome({
      costUsd: 0,
      engineId: "codex-cli",
      latencyMs: 2_500,
      modelId: "proven-model",
      passed: i < 2,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "orchestrator",
    });
  }

  // 3. Unverified / transport-only outcomes MUST NOT count as verifiedPasses and
  //    must be penalised on verified task kinds; invalid verificationSource throws.
  for (let i = 0; i < 6; i += 1) {
    store.record({
      engineId: "native",
      modelId: "unverified-model",
      outcome: "success",
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "transport_only",
      verifiedOutcome: "unverified",
    });
  }
  assert.throws(
    () =>
      store.recordVerifiedTaskOutcome({
        modelId: "unverified-model",
        passed: true,
        providerId: "deepseek",
        taskKind: "coding",
        verificationSource: "transport_only" as unknown as "coding_verifier",
      }),
    TypeError,
  );

  const summary = store.summarize();
  const unverifiedRow = summary.find(
    (r) => r.modelId === "unverified-model" && r.engineId === "native",
  );
  assert.ok(unverifiedRow);
  assert.equal(unverifiedRow.verifiedPasses, 0);
  assert.equal(unverifiedRow.verifiedReliabilityPct, undefined);
  assert.equal(
    unverifiedRow.reliabilityPct,
    0,
    "Unverified transport completions on coding must not inflate reliability",
  );

  const taskRows = store.summarizeTaskKinds();
  const luckyCodingNative = taskRows.find(
    (r) =>
      r.modelId === "lucky-model" &&
      r.taskKind === "coding" &&
      r.engineId === "native",
  )!;
  const provenCodingNative = taskRows.find(
    (r) =>
      r.modelId === "proven-model" &&
      r.taskKind === "coding" &&
      r.engineId === "native",
  )!;
  assert.ok(
    provenCodingNative.confidenceAdjustedReliabilityPct >
      luckyCodingNative.confidenceAdjustedReliabilityPct,
    `18/20 proven (${provenCodingNative.confidenceAdjustedReliabilityPct}%) must beat 2/2 lucky (${luckyCodingNative.confidenceAdjustedReliabilityPct}%)`,
  );

  const peers: AvailableModelV1[] = [
    { model: "lucky-model", providerId: "deepseek", tier: "strong" },
    { model: "proven-model", providerId: "deepseek", tier: "strong" },
  ];
  const codingNative = orderCandidates("coding", peers, {}, [], {
    engineId: "native",
    scorecard: taskRows.filter(
      (r) => r.taskKind === "coding" && r.engineId === "native",
    ),
  });
  assert.equal(codingNative[0]?.model, "proven-model");

  // On codex-cli engine, lucky-model (8/8) beats proven-model (2/8).
  const codingCodexCli = orderCandidates("coding", peers, {}, [], {
    engineId: "codex-cli",
    scorecard: taskRows.filter(
      (r) => r.taskKind === "coding" && r.engineId === "codex-cli",
    ),
  });
  assert.equal(codingCodexCli[0]?.model, "lucky-model");

  // Coding evidence NEVER pollutes quick lookup rankings.
  for (let i = 0; i < 6; i += 1) {
    store.record({
      engineId: "native",
      latencyMs: 1_500,
      modelId: "lucky-model",
      outcome: "success",
      providerId: "deepseek",
      taskKind: "quick",
    });
    store.record({
      engineId: "native",
      latencyMs: 25_000,
      modelId: "proven-model",
      outcome: "failure",
      providerId: "deepseek",
      taskKind: "quick",
    });
  }
  const quickNative = orderCandidates("quick", peers, {}, [], {
    engineId: "native",
    scorecard: store
      .summarizeTaskKinds()
      .filter((r) => r.taskKind === "quick" && r.engineId === "native"),
  });
  assert.equal(
    quickNative[0]?.model,
    "lucky-model",
    "Strong coding history must never pollute quick lookup ordering",
  );

  // 4. Independent reviewer excludes BOTH architect AND implementation worker.
  const ollama = createOllamaProviderDefinition(["qwen3:8b"], {
    endpoint: "http://127.0.0.1:11434",
  });
  const anthropic = BUILT_IN_FOUNDER_PROVIDERS.find(
    (p) => p.id === "anthropic",
  )!;
  const openai = BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "openai")!;
  const deepseek = BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "deepseek")!;

  const threeProviderRoutes = selectOrchestrationRoutes({
    classification: "internal",
    preferredArchitectRoute: {
      modelId: "claude-opus-5-6",
      providerId: "anthropic",
    },
    preferredLocalWorkerRoute: { modelId: "qwen3:8b", providerId: "ollama" },
    providers: [ollama, anthropic, openai],
  });
  assert.equal(threeProviderRoutes.architectRoute?.providerId, "anthropic");
  assert.equal(threeProviderRoutes.localWorkerRoute?.providerId, "ollama");
  assert.equal(
    threeProviderRoutes.reviewerRoute?.providerId,
    "openai",
    "Reviewer must exclude both architect (anthropic) and worker (ollama)",
  );

  const cloudWorkerRoutes = selectOrchestrationRoutes({
    classification: "internal",
    preferredArchitectRoute: {
      modelId: "claude-opus-5-6",
      providerId: "anthropic",
    },
    preferredLocalWorkerRoute: { modelId: "gpt-6.2-sol", providerId: "openai" },
    providers: [anthropic, openai, deepseek],
  });
  assert.equal(
    cloudWorkerRoutes.reviewerRoute?.providerId,
    "deepseek",
    "Reviewer must pick third provider distinct from both anthropic architect and openai worker",
  );
});

test(
  "P4-5: provider cooldowns, soft quota pressure, loaded-local-model reuse, resource-aware context clamping, and strict local_only / confidential / restricted enforcement",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    let failOpenAi = true;
    const harness = await createMultiProviderRuntimeHarness({
      ollamaModels: ["qwen3:8b", "qwen2.5-coder:14b"],
      respond: (call) => {
        if (call.providerId === "openai" && failOpenAi) {
          return new Response(
            JSON.stringify({ error: { message: "429 Too Many Requests" } }),
            {
              headers: { "content-type": "application/json" },
              status: 429,
            },
          );
        }
        return openAiSseResponse(call.model, `Answered by ${call.providerId}`);
      },
    });

    try {
      await harness.runtime.configureProvider(
        "openai",
        "sk-oai-p45-key-1234567890",
      );
      await harness.runtime.configureProvider(
        "deepseek",
        "sk-ds-p45-key-1234567890",
      );

      // 1. Provider cooldown: first turn fails on preferred openai -> falls back to deepseek & places openai in cooldown;
      //    second turn skips openai immediately without making another HTTP call to openai!
      await harness.runtime.setRoutingPreset("balanced");
      await harness.runtime.setRouteTable({
        coding: { model: "gpt-6.2-sol", providerId: "openai" },
      });
      const turn1 = await collectChatTurn(harness.runtime, {
        conversationId: "conv_cd_1",
        prompt: "Fix bug in src/index.ts",
        routeId: "auto",
      });
      assert.notEqual(turn1.routed?.profileId, "openai");

      const openAiCallsAfterTurn1 = harness.calls.filter(
        (c) => c.providerId === "openai",
      ).length;
      assert.ok(openAiCallsAfterTurn1 >= 1);

      failOpenAi = false;
      const turn2 = await collectChatTurn(harness.runtime, {
        conversationId: "conv_cd_2",
        prompt: "Refactor src/index.ts cleanly",
        routeId: "auto",
      });
      assert.notEqual(
        turn2.routed?.profileId,
        "openai",
        "Cooled-down provider must be skipped on immediate follow-up",
      );
      assert.equal(
        harness.calls.filter((c) => c.providerId === "openai").length,
        openAiCallsAfterTurn1,
        "Cooled-down provider must receive zero additional HTTP calls during cooldown",
      );

      // 2. Soft quota pressure + loaded-local-model reuse bonus
      const localPeers: AvailableModelV1[] = [
        {
          isLocal: true,
          model: "qwen3:8b",
          providerId: "ollama",
          tier: "fast",
        },
        {
          isLocal: true,
          model: "llama3.2:8b",
          providerId: "ollama",
          tier: "fast",
        },
      ];
      assert.equal(
        orderCandidates("quick", localPeers, {}, [], {
          loadedLocalModels: new Set(["llama3.2:8b"]),
          preset: "local_only",
        })[0]?.model,
        "llama3.2:8b",
      );

      const cloudPeers: AvailableModelV1[] = [
        {
          isSubscription: true,
          model: "sonnet",
          providerId: "claude-cli",
          tier: "strong",
        },
        {
          isSubscription: true,
          model: "gpt-6.2-sol",
          providerId: "codex-cli",
          tier: "strong",
        },
      ];
      assert.equal(
        orderCandidates("coding", cloudPeers, {}, [], {
          preset: "subscription_first",
          quotaPressure: new Map([["claude-cli", 0.9]]),
        })[0]?.providerId,
        "codex-cli",
      );

      // 3. Resource-aware safe local context clamping under critical pressure
      const resourceMgr = new LocalResourceManagerV1({
        memoryInfo: () => ({
          freeBytes: 1_536 * 1024 * 1024,
          totalBytes: 16_384 * 1024 * 1024,
        }),
        platform: "darwin",
        runCommand: async (cmd) =>
          cmd === "memory_pressure"
            ? {
                exitCode: 0,
                stderr: "",
                stdout: "System-wide memory free percentage: 8%\n",
              }
            : {
                exitCode: 0,
                stderr: "",
                stdout:
                  "vm.swapusage: total = 4096.00M  used = 4200.00M  free = 0.00M\n",
              },
      });
      try {
        const sample = await resourceMgr.sampleMemoryPressure();
        assert.equal(sample.level, "critical");
        assert.ok(
          resourceMgr.getSnapshot().recommendedContextTokens <= 4_096,
          "Critical pressure must clamp safe local context <= 4096",
        );
      } finally {
        resourceMgr.dispose();
      }

      // 4. Strict confidential (opted-out cloud) and restricted (F01) enforcement
      await harness.runtime.setRouteTable({});
      await harness.runtime.setConfidentialCloudAccess({
        allowed: false,
        providerId: "openai",
      });
      await harness.runtime.setConfidentialCloudAccess({
        allowed: true,
        providerId: "deepseek",
      });
      const confidentialPrompt = Array.from(
        { length: 120 },
        (_, i) => `Line ${i + 1}: confidential board memo.`,
      ).join("\n");
      const callsBeforeConf = harness.calls.length;
      await assert.rejects(
        collectChatTurn(harness.runtime, {
          conversationId: "conv_conf_block",
          prompt: confidentialPrompt,
          routeId: "openai",
        }),
        /Confidential|not eligible|No approved provider/iu,
      );
      assert.equal(harness.calls.length, callsBeforeConf);

      // Restricted private-key material MUST be blocked even on confidential-opted-in deepseek!
      const restrictedPrompt = [
        "Inspect this key:",
        ["-----BEGIN ", "PRIVATE KEY-----"].join(""),
        "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw",
        ["-----END ", "PRIVATE KEY-----"].join(""),
      ].join("\n");
      const callsBeforeRestr = harness.calls.length;
      await assert.rejects(
        collectChatTurn(harness.runtime, {
          conversationId: "conv_restr_block",
          prompt: restrictedPrompt,
          routeId: "deepseek",
        }),
        /not eligible|No approved provider|Restricted/iu,
      );
      assert.equal(harness.calls.length, callsBeforeRestr);

      // Strict local_only preset routes strictly to ollama even when cloud providers are healthy.
      await harness.runtime.setRoutingPreset("local_only");
      const localOnlyTurn = await collectChatTurn(harness.runtime, {
        conversationId: "conv_strict_local",
        prompt: "What is 3 * 7?",
        routeId: "auto",
      });
      assert.equal(localOnlyTurn.routed?.profileId, "ollama");
    } finally {
      harness.cleanup();
    }
  },
);

test(
  "Owner campaign treats step.targetFiles as a hint when workerWritablePaths is open while still blocking verifierProtectedPaths with file detail",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const { root, repoPath, hostGit, baseSha } = createThreeStepDagRepo(
      "teyrin-target-hint-",
    );
    const orch = new DesktopOrchestratorRuntimeV1({ hostGit });
    try {
      let mergeRequested = false;
      const hintRun = await orch.runParallelCampaign({
        author: AUTHOR,
        baseBranch: "main",
        estimateIntegrationSpendUsd: null,
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        executeMerge: async (integration) => {
          const commitSha = integration.commitSha!;
          runGit(repoPath, ["merge", "--ff-only", commitSha]);
          return {
            merged: true,
            mergeCommitSha: commitSha,
          };
        },
        goal: "Update alpha and its helper beta while keeping tests protected",
        goalRunId: "p2-owner-target-hint",
        maxConcurrency: 1,
        owner: { conversationId: "conv-hint" },
        planSteps: async () => ({
          steps: [
            {
              description: "Edit src/alpha.mjs and any helper needed",
              id: "step-a",
              targetFiles: ["src/alpha.mjs"],
              title: "Update alpha",
            },
          ],
        }),
        repoPath,
        requestMergeApproval: async () => {
          mergeRequested = true;
          return { approved: true };
        },
        runLocalWorker: async (pkg) => {
          writeFileSync(
            join(pkg.context.worktreePath, "src/alpha.mjs"),
            "export function add(a, b) {\n  return a + b;\n}\n",
            "utf8",
          );
          writeFileSync(
            join(pkg.context.worktreePath, "src/beta.mjs"),
            "export function doubleValue(x) {\n  return x * 3;\n}\n",
            "utf8",
          );
          return {
            actualSpendUsd: 0,
            changedFiles: ["src/alpha.mjs", "src/beta.mjs"],
            modelId: "helper:8b",
            providerId: "ollama",
          };
        },
        runVerifier: async () => ({
          checks: [{ command: "fixture", exitCode: 0, passed: true }],
          diffPresent: true,
          passed: true,
          summary: "verified",
        }),
        verifierProtectedPaths: ["test/**"],
        workerWritablePaths: [],
        workspaceId: "ws-target-hint",
      });

      assert.equal(hintRun.status, "completed");
      assert.equal(mergeRequested, true);
      assert.notEqual(
        await resolveGitHeadSha(hostGit, repoPath, "main"),
        baseSha,
      );

      const protectedFailRun = await orch.runParallelCampaign({
        author: AUTHOR,
        baseBranch: "main",
        estimateIntegrationSpendUsd: null,
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        executeMerge: async () =>
          assert.fail("Protected-path edit must never merge"),
        goal: "Attempt protected edit in owner campaign",
        goalRunId: "p2-owner-protected-detail",
        maxConcurrency: 1,
        owner: { conversationId: "conv-hint" },
        planSteps: async () => ({
          steps: [
            {
              description: "Attempt edit",
              id: "step-b",
              targetFiles: ["src/alpha.mjs"],
              title: "Touch alpha",
            },
          ],
        }),
        repoPath,
        requestMergeApproval: async () =>
          assert.fail("Protected-path violation must never request approval"),
        runLocalWorker: async (pkg) => {
          writeFileSync(
            join(pkg.context.worktreePath, "test/alpha.test.mjs"),
            'import test from "node:test";\ntest("tampered", () => {});\n',
            "utf8",
          );
          return {
            actualSpendUsd: 0,
            changedFiles: ["test/alpha.test.mjs"],
            modelId: "helper:8b",
            providerId: "ollama",
          };
        },
        runVerifier: async () => ({
          checks: [{ command: "fixture", exitCode: 0, passed: true }],
          diffPresent: true,
          passed: true,
          summary: "should not be reached",
        }),
        verifierProtectedPaths: ["test/**"],
        workerWritablePaths: [],
        workspaceId: "ws-target-hint",
      });

      assert.equal(protectedFailRun.status, "failed");
      assert.match(
        protectedFailRun.steps[0]?.lastError ??
          protectedFailRun.lastError ??
          "",
        /restricted or out-of-scope.*test\/alpha\.test\.mjs/iu,
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
);

test(
  "Parallel campaign switches immediately on weekly quota limit and skips exhausted provider across subsequent steps",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const { root, repoPath, hostGit } = createThreeStepDagRepo(
      "teyrin-weekly-failover-",
    );
    const orch = new DesktopOrchestratorRuntimeV1({ hostGit });
    try {
      const dispatchedCalls: string[] = [];
      const routeA = {
        modelId: "opus",
        providerId: "claude-cli",
        routeId: "claude-cli",
      } as const;
      const routeB = {
        modelId: "gpt-6.2-sol",
        providerId: "codex-cli",
        routeId: "codex-cli",
      } as const;
      const failoverRun = await orch.runParallelCampaign({
        author: AUTHOR,
        baseBranch: "main",
        codingWorkerPool: [routeA, routeB],
        estimateIntegrationSpendUsd: null,
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: null,
        executeMerge: async (integration) => {
          const commitSha = integration.commitSha!;
          runGit(repoPath, ["merge", "--ff-only", commitSha]);
          return {
            merged: true,
            mergeCommitSha: commitSha,
          };
        },
        goal: "Complete two sequential steps with quota failover",
        goalRunId: "p2-weekly-quota-failover",
        maxConcurrency: 1,
        planSteps: async () => ({
          steps: [
            {
              description: "Edit alpha",
              id: "step-a",
              route: routeA,
              targetFiles: ["src/alpha.mjs"],
              title: "Step A",
            },
            {
              dependencies: ["step-a"],
              description: "Edit beta",
              id: "step-b",
              route: routeA,
              targetFiles: ["src/beta.mjs"],
              title: "Step B",
            },
          ],
        }),
        repoPath,
        requestMergeApproval: async () => ({ approved: true }),
        runLocalWorker: async () => {
          throw new Error("Expected runRoutedWorker");
        },
        runRoutedWorker: async (step, pkg) => {
          const provider = step.route?.providerId ?? "unknown";
          dispatchedCalls.push(`${step.id}:${provider}`);
          if (provider === "claude-cli") {
            throw new Error("You've hit your weekly limit");
          }
          const target =
            step.id === "step-a" ? "src/alpha.mjs" : "src/beta.mjs";
          const content =
            step.id === "step-a"
              ? "export function add(a, b) {\n  return a + b;\n}\n"
              : "export function doubleValue(x) {\n  return x * 2;\n}\n";
          writeFileSync(
            join(pkg.context.worktreePath, target),
            content,
            "utf8",
          );
          return {
            actualSpendUsd: 0,
            changedFiles: [target],
            modelId: step.route?.modelId ?? "gpt-6.2-sol",
            providerId: provider,
          };
        },
        runVerifier: async () => ({
          checks: [{ command: "fixture", exitCode: 0, passed: true }],
          diffPresent: true,
          passed: true,
          summary: "verified",
        }),
        verifierProtectedPaths: ["test/**"],
        workerWritablePaths: [],
        workspaceId: "ws-weekly-failover",
      });

      assert.equal(failoverRun.status, "completed");
      assert.deepEqual(dispatchedCalls, [
        "step-a:claude-cli",
        "step-a:codex-cli",
        "step-b:codex-cli",
      ]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
);

test(
  "Parallel campaign cascades to a cheaper or free route when primary paid route exceeds token budget",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const { root, repoPath, hostGit } = createThreeStepDagRepo(
      "teyrin-budget-cascade-",
    );
    const orch = new DesktopOrchestratorRuntimeV1({ hostGit });
    try {
      const dispatched: string[] = [];
      const run = await orch.runParallelCampaign({
        allowUnknownPricedRoutes: true,
        author: AUTHOR,
        baseBranch: "main",
        codingWorkerPool: [
          {
            label: "OpenRouter Sonnet",
            modelId: "anthropic/claude-sonnet-5.5",
            providerId: "openrouter",
            routeId: "openrouter",
          },
          {
            label: "DeepSeek Chat",
            modelId: "deepseek-flash",
            providerId: "deepseek",
            routeId: "deepseek",
          },
        ],
        estimateIntegrationSpendUsd: null,
        estimatePlanSpendUsd: null,
        estimateStepSpendUsd: () => 0.1,
        executeMerge: async (integration) => {
          const commitSha = integration.commitSha!;
          runGit(repoPath, ["merge", "--ff-only", commitSha]);
          return { merged: true, mergeCommitSha: commitSha };
        },
        goal: "Complete coding step within budget by cascading to cheaper route",
        goalRunId: "goal-budget-cascade",
        maxCloudEscalations: 1,
        maxConcurrency: 2,
        maxLocalRepairAttempts: 1,
        maxSpendUsd: 1,
        planSteps: async () => ({
          steps: [
            {
              acceptanceCriteria: ["src/alpha.mjs updated"],
              description: "Update add helper in src/alpha.mjs",
              id: "step-budget",
              requiredFiles: ["src/alpha.mjs"],
              route: {
                label: "OpenRouter Sonnet",
                modelId: "anthropic/claude-sonnet-5.5",
                providerId: "openrouter",
                routeId: "openrouter",
              },
              targetFiles: ["src/alpha.mjs"],
              title: "Update alpha",
            },
          ],
        }),
        repoPath,
        requestMergeApproval: async () => ({ approved: true }),
        runArchitectReview: async () => ({ approved: true, feedback: "Good" }),
        runLocalWorker: async () => {
          throw new Error("expected runRoutedWorker");
        },
        runRoutedWorker: async (step, pkg) => {
          const provider = step.route?.providerId ?? "unknown";
          dispatched.push(provider);
          if (provider === "openrouter") {
            throw new ModelRequestBudgetExceededError(
              "The openrouter/anthropic/claude-sonnet-5.5 request needs more budget for its token limit. Increase the spend limit or choose a cheaper model.",
            );
          }
          writeFileSync(
            join(pkg.context.worktreePath, "src/alpha.mjs"),
            "export function add(a, b) {\n  return a + b + 0;\n}\n",
            "utf8",
          );
          return {
            actualSpendUsd: 0.01,
            changedFiles: ["src/alpha.mjs"],
            modelId: step.route?.modelId ?? "deepseek-flash",
            providerId: provider,
          };
        },
        runVerifier: async () => ({
          checks: [{ command: "fixture", exitCode: 0, passed: true }],
          diffPresent: true,
          passed: true,
          summary: "verified",
        }),
        verifierProtectedPaths: ["test/**"],
        workerWritablePaths: [],
        workspaceId: "ws-budget-cascade",
      });

      assert.equal(
        run.status,
        "completed",
        JSON.stringify({
          dispatched,
          lastError: run.lastError,
          stepError: run.steps[0]?.lastError,
        }),
      );
      assert.deepEqual(dispatched, ["openrouter", "deepseek"]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
);
