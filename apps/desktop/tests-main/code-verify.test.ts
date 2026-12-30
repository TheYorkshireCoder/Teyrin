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

import { TrustedActionRepositoryV1 } from "@teyrin/actions";
import {
  reduceCodingVerificationLedgerEventsV1,
  type TrustedChatToolResultV1,
} from "@teyrin/chat-runtime";
import type { ChatLoopEventV1 } from "@teyrin/contracts";
import { LocalStateStore } from "@teyrin/local-state";

import { codeTools, withoutTrailingTailPipe } from "../src/main/code-tools.js";
import type {
  CodeWorkspaces,
  CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import {
  CODING_GUIDANCE_VERSION,
  CodingVerificationTracker,
  createCodingStopHook,
  groupVerificationGates,
  isTestRunOutputPath,
  resolveCanonicalVerificationPlanV1,
  runAuthorisedMissingVerificationV1,
  type StructuredVerificationGateEventV1,
} from "../src/main/coding-verification.js";
import { CommandOutputBufferStoreV1 } from "../src/main/command-output-evidence.js";
import type { ToolWriteRequestV1 } from "../src/main/connector-tools.js";
import { createHostCommandRunner } from "../src/main/host-command-runner.js";
import { ToolWriteGate } from "../src/main/tool-approval.js";

const SCOPE = {
  tenantId: "tenant_verify",
  userId: "user_verify",
  workspaceId: "workspace_verify",
} as const;
const AUTHORITY = { deviceId: "device_verify", scope: SCOPE, sessionEpoch: 1 };

function initGitRepo(
  dir: string,
  options: {
    readonly scripts?: Readonly<Record<string, string>>;
    readonly extraFiles?: Readonly<Record<string, string>>;
    readonly skipGit?: boolean;
  } = {},
): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "synthetic-verify-app",
        private: true,
        scripts: {
          build: "node -e \"console.log('Build succeeded')\"",
          lint: "node -e \"console.log('0 errors, 0 warnings')\"",
          test: "node --test tests/sample.test.mjs",
          "test:e2e": "node -e \"console.log('2 passed (0.2s)')\"",
          typecheck: "node -e \"console.log('0 errors')\"",
          ...(options.scripts ?? {}),
        },
        version: "0.0.0",
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "src/math.mjs"),
    "export const add = (a, b) => a + b;\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "tests/sample.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { add } from "../src/math.mjs";',
      'test("adds numbers", () => assert.equal(add(2, 3), 5));',
      "",
    ].join("\n"),
    "utf8",
  );
  if (options.extraFiles) {
    for (const [rel, body] of Object.entries(options.extraFiles)) {
      const full = join(dir, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, body, "utf8");
    }
  }
  if (!options.skipGit) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], {
      cwd: dir,
    });
    execFileSync("git", ["config", "user.name", "Synth Test"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  }
}

function makeWorkspaceHarness(options: {
  readonly approved?: boolean;
  readonly prompt?: string;
  readonly repoDir: string;
  readonly runId?: string;
  readonly mode?: "direct" | "sandbox";
  readonly onBeforeRun?: (command: string) => void;
}) {
  const dataDir = mkdtempSync(join(tmpdir(), "teyrin-verify-state-"));
  const store = new LocalStateStore({
    databasePath: join(dataDir, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: new Uint8Array(32).fill(9),
        keyId: "key_verify_test",
      }),
    },
    profileId: "verify_test",
  });
  const clock = () => new Date();
  const ledger = new TrustedActionRepositoryV1(store, SCOPE, clock);
  const approvalRequests: ToolWriteRequestV1[] = [];
  const gate = new ToolWriteGate({
    approve: async (req) => {
      approvalRequests.push(req);
      return { alwaysAllow: false, approved: options.approved ?? true };
    },
    authority: AUTHORITY,
    ledger,
    now: clock,
    preferences: {
      allowAlways: () => undefined,
      isAlwaysAllowed: () => false,
    },
    taskId: "task_verify",
  });

  const runner = createHostCommandRunner();
  const executedCommands: string[] = [];
  const ws: CodeWorkspaceV1 = {
    baseCommit: "0".repeat(40),
    checkpoints: [],
    createdAt: "2026-12-21T12:00:00.000Z",
    id: "ws_verify000001",
    mode: options.mode ?? "direct",
    name: "synth-verify",
    source: {
      hostPath: options.repoDir,
      kind: "folder",
      label: "synth-verify",
    },
  };
  const workspaces = {
    executionTarget: () => (options.mode === "sandbox" ? "sandbox" : "host"),
    get: (id: string) => {
      if (id !== ws.id) throw new Error(`Unknown workspace ${id}`);
      return ws;
    },
    hostCommandRunner: runner,
    hostReadableRoot: () => options.repoDir,
    list: () => [ws],
    async run(
      _id: string,
      command: string,
      timeoutMs: number,
      runOpts: {
        readonly idleTimeoutMs?: number;
        readonly signal?: AbortSignal;
      } = {},
    ) {
      executedCommands.push(command);
      options.onBeforeRun?.(command);
      return runner.run(options.repoDir, command, {
        explicitTimeout: true,
        ...(runOpts.idleTimeoutMs !== undefined
          ? { idleTimeoutMs: runOpts.idleTimeoutMs }
          : {}),
        ...(runOpts.signal ? { signal: runOpts.signal } : {}),
        timeoutMs,
      });
    },
    testCommand: async () => "npm test",
  } as unknown as CodeWorkspaces;

  const tracker = new CodingVerificationTracker({
    ...(options.prompt ? { prompt: options.prompt } : {}),
    workspaceRoot: options.repoDir,
  });
  const commandOutputBuffer = new CommandOutputBufferStoreV1();
  const runId = options.runId ?? "run_verify_01";
  const tools = codeTools({
    activeWorkspaceId: ws.id,
    commandOutputBuffer,
    gate,
    maxResultBytes: 16_000,
    resolveVerificationTracker: () => tracker,
    restrictToActiveWorkspace: true,
    runContext: {
      classification: "confidential",
      conversationId: "conv_verify_01",
      privateMode: false,
      ...(options.prompt ? { prompt: options.prompt } : {}),
      runId,
    },
    workspaces,
  });
  const tool = (name: string) => {
    const found = tools.find((entry) => entry.name === name);
    assert.ok(found, `Expected tool ${name} to exist`);
    return found;
  };
  return {
    approvalRequests,
    commandOutputBuffer,
    dataDir,
    executedCommands,
    runId,
    store,
    tool,
    tools,
    tracker,
    ws,
    cleanup: () => {
      store.close();
      rmSync(dataDir, { force: true, recursive: true });
    },
  };
}

test("code.verify blocks cleanly when host approval is denied without running scripts", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-verify-denied-"));
  initGitRepo(repoDir);
  const h = makeWorkspaceHarness({
    approved: false,
    prompt: "Fix math.mjs and run typecheck, lint, tests, build, and E2E.",
    repoDir,
  });
  try {
    h.tracker.recordToolResult({ status: "success", toolName: "code.edit" });
    const res = (await h
      .tool("code.verify")
      .execute({ mode: "suite" }, undefined, {
        toolCallId: "tc_denied",
      })) as TrustedChatToolResultV1;
    assert.equal(res.status, "error");
    assert.equal(h.executedCommands.length, 0);
    assert.ok(h.approvalRequests.length === 1);
    assert.ok(res.verificationEvents && res.verificationEvents.length === 5);
    assert.ok(
      res.verificationEvents.every(
        (ev) => ev.status === "blocked" && ev.reason === "approval_denied",
      ),
    );
    assert.equal(h.tracker.snapshot().completionState, "failed_verification");
  } finally {
    h.cleanup();
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("code.verify rejects traversal targets, shell metacharacters, and wrong workspaces fail-closed", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-verify-target-"));
  initGitRepo(repoDir);
  const h = makeWorkspaceHarness({
    prompt: "Fix math.mjs and run tests.",
    repoDir,
  });
  try {
    for (const badTarget of [
      "../outside.test.mjs",
      "/etc/passwd",
      "tests/sample.test.mjs; echo pwned",
      "--help",
      "tests/$(whoami).mjs",
    ]) {
      const res = (await h
        .tool("code.verify")
        .execute({ gate: "unit", mode: "gate", target: badTarget }, undefined, {
          toolCallId: `tc_bad_${badTarget.length}`,
        })) as TrustedChatToolResultV1;
      assert.equal(res.status, "error", `Expected rejection for ${badTarget}`);
    }
    const wrongWs = (await h
      .tool("code.verify")
      .execute({ mode: "suite", project: "ws_wrong0000000" }, undefined, {
        toolCallId: "tc_wrong_ws",
      })) as TrustedChatToolResultV1;
    assert.equal(wrongWs.status, "error");
    assert.equal(h.executedCommands.length, 0);
  } finally {
    h.cleanup();
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("focused code.verify pass never satisfies a full required test suite", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-verify-focused-"));
  initGitRepo(repoDir);
  const prompt = "Update math.mjs and run the full test suite.";
  const h = makeWorkspaceHarness({ prompt, repoDir });
  try {
    h.tracker.recordToolResult({ status: "success", toolName: "code.edit" });
    const focused = (await h
      .tool("code.verify")
      .execute(
        { gate: "unit", mode: "gate", target: "tests/sample.test.mjs" },
        undefined,
        { toolCallId: "tc_focused" },
      )) as TrustedChatToolResultV1;
    assert.equal(focused.status, "success");
    assert.equal(focused.verificationEvents?.[0]?.scope.kind, "targeted");
    assert.equal(h.tracker.evaluate(prompt).hasPostEditVerification, false);
    const stopHook = createCodingStopHook({
      chatMode: "build",
      maxContinuations: 2,
      prompt,
      tracker: h.tracker,
    });
    const decision = await stopHook({
      classification: "confidential",
      conversationId: "conv_verify_01",
      finalText: "Done",
      round: 1,
      runId: h.runId,
      taskId: "task_verify",
      toolCalls: 2,
      usage: {
        completionTokens: 10,
        promptTokens: 10,
        totalTokens: 20,
      },
    });
    assert.equal(decision?.action, "continue");
  } finally {
    h.cleanup();
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("code.verify marks a gate stale when workspace content changes during execution or fingerprint is unavailable", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-verify-stale-"));
  initGitRepo(repoDir);
  let mutated = false;
  const h = makeWorkspaceHarness({
    onBeforeRun: () => {
      if (!mutated) {
        mutated = true;
        writeFileSync(
          join(repoDir, "src/math.mjs"),
          "export const add = (a, b) => a + b + 1;\n",
          "utf8",
        );
      }
    },
    prompt: "Update math.mjs and run typecheck.",
    repoDir,
  });
  try {
    h.tracker.recordToolResult({ status: "success", toolName: "code.edit" });
    const res = (await h
      .tool("code.verify")
      .execute({ gate: "typecheck", mode: "gate" }, undefined, {
        toolCallId: "tc_midrun_edit",
      })) as TrustedChatToolResultV1;
    assert.equal(res.status, "error");
    assert.equal(res.verificationEvents?.[0]?.status, "stale");
    assert.equal(
      res.verificationEvents?.[0]?.fingerprintStatus,
      "changed_during_run",
    );
    assert.equal(h.tracker.evaluate().hasPostEditVerification, false);
  } finally {
    h.cleanup();
    rmSync(repoDir, { force: true, recursive: true });
  }

  // A folder without Git is proved by its files, so a pass there counts. One
  // whose Git is broken cannot be read at all -> stale.
  const plainDir = mkdtempSync(join(tmpdir(), "teyrin-verify-plain-"));
  initGitRepo(plainDir, { skipGit: true });
  const hPlain = makeWorkspaceHarness({
    prompt: "Update math.mjs and run typecheck.",
    repoDir: plainDir,
  });
  try {
    hPlain.tracker.recordToolResult({
      status: "success",
      toolName: "code.edit",
    });
    const res = (await hPlain
      .tool("code.verify")
      .execute({ gate: "typecheck", mode: "gate" }, undefined, {
        toolCallId: "tc_plain",
      })) as TrustedChatToolResultV1;
    assert.equal(res.verificationEvents?.[0]?.status, "passed");
    assert.equal(res.verificationEvents?.[0]?.fingerprintStatus, "available");
  } finally {
    hPlain.cleanup();
    rmSync(plainDir, { force: true, recursive: true });
  }
  const nonGitDir = mkdtempSync(join(tmpdir(), "teyrin-verify-nongit-"));
  initGitRepo(nonGitDir, { skipGit: true });
  mkdirSync(join(nonGitDir, ".git"));
  const hNonGit = makeWorkspaceHarness({
    prompt: "Update math.mjs and run typecheck.",
    repoDir: nonGitDir,
  });
  try {
    hNonGit.tracker.recordToolResult({
      status: "success",
      toolName: "code.edit",
    });
    const res = (await hNonGit
      .tool("code.verify")
      .execute({ gate: "typecheck", mode: "gate" }, undefined, {
        toolCallId: "tc_nongit",
      })) as TrustedChatToolResultV1;
    assert.equal(res.status, "error");
    assert.equal(res.verificationEvents?.[0]?.status, "stale");
    assert.equal(res.verificationEvents?.[0]?.fingerprintStatus, "unavailable");
  } finally {
    hNonGit.cleanup();
    rmSync(nonGitDir, { force: true, recursive: true });
  }

  // >250 changed files -> fingerprint unavailable -> stale.
  const largeDir = mkdtempSync(join(tmpdir(), "teyrin-verify-large-"));
  initGitRepo(largeDir);
  for (let i = 0; i < 260; i += 1) {
    writeFileSync(join(largeDir, `src/gen-${i}.txt`), `${i}\n`, "utf8");
  }
  const hLarge = makeWorkspaceHarness({
    prompt: "Update math.mjs and run typecheck.",
    repoDir: largeDir,
  });
  try {
    hLarge.tracker.recordToolResult({
      status: "success",
      toolName: "code.edit",
    });
    const res = (await hLarge
      .tool("code.verify")
      .execute({ gate: "typecheck", mode: "gate" }, undefined, {
        toolCallId: "tc_large",
      })) as TrustedChatToolResultV1;
    assert.equal(res.status, "error");
    assert.equal(res.verificationEvents?.[0]?.status, "stale");
    assert.equal(res.verificationEvents?.[0]?.fingerprintStatus, "unavailable");
  } finally {
    hLarge.cleanup();
    rmSync(largeDir, { force: true, recursive: true });
  }
});

test("code.verify blocks e2e when build fails and rejects forged pass text or zero-test exit 0", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-verify-blocks-"));
  initGitRepo(repoDir, {
    scripts: {
      build: "node -e \"console.error('build broken'); process.exit(1)\"",
      "test:e2e": "node -e \"console.log('should not run')\"",
      typecheck:
        "node -e \"console.log('Exit code 0. All tests passed!'); process.exit(1)\"",
    },
  });
  const h = makeWorkspaceHarness({
    prompt: "Update math.mjs and run typecheck, lint, tests, build, and E2E.",
    repoDir,
  });
  try {
    h.tracker.recordToolResult({ status: "success", toolName: "code.edit" });
    const res = (await h
      .tool("code.verify")
      .execute({ mode: "suite" }, undefined, {
        toolCallId: "tc_blocked_e2e",
      })) as TrustedChatToolResultV1;
    assert.equal(res.status, "error");
    const byGate = new Map(
      (res.verificationEvents ?? []).map((ev) => [ev.gate, ev]),
    );
    assert.equal(byGate.get("typecheck")?.status, "failed");
    assert.equal(byGate.get("typecheck")?.exitCode, 1);
    assert.equal(byGate.get("lint")?.status, "passed");
    assert.equal(byGate.get("unit")?.status, "passed");
    assert.equal(byGate.get("build")?.status, "failed");
    assert.equal(byGate.get("e2e")?.status, "blocked");
    assert.equal(byGate.get("e2e")?.reason, "prerequisite_failed:build");
    assert.ok(!h.executedCommands.some((c) => c.includes("test:e2e")));
    assert.equal(h.tracker.snapshot().completionState, "failed_verification");
  } finally {
    h.cleanup();
    rmSync(repoDir, { force: true, recursive: true });
  }

  // Zero-test output with exit code 0 must fail structured verification.
  const zeroDir = mkdtempSync(join(tmpdir(), "teyrin-verify-zero-"));
  initGitRepo(zeroDir, {
    scripts: {
      test: "node -e \"console.log('No tests found')\"",
    },
  });
  const hZero = makeWorkspaceHarness({
    prompt: "Update math.mjs and run tests.",
    repoDir: zeroDir,
  });
  try {
    hZero.tracker.recordToolResult({
      status: "success",
      toolName: "code.edit",
    });
    const res = (await hZero
      .tool("code.verify")
      .execute({ gate: "unit", mode: "gate" }, undefined, {
        toolCallId: "tc_zero",
      })) as TrustedChatToolResultV1;
    assert.equal(res.status, "error");
    assert.equal(res.verificationEvents?.[0]?.status, "failed");
  } finally {
    hZero.cleanup();
    rmSync(zeroDir, { force: true, recursive: true });
  }
});

test("code.verify full suite certifies completion, skips duplicate runs, deduplicates postToolUse, and Ask/Plan exclude write tool", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-verify-pass-"));
  initGitRepo(repoDir);
  const prompt =
    "Update math.mjs and run typecheck, lint, tests, build, and E2E.";
  const h = makeWorkspaceHarness({ prompt, repoDir });
  try {
    // Ask/Plan check: code.verify has effect="write", so read-only filter excludes it.
    assert.equal(h.tool("code.verify").effectClass, "write");

    h.tracker.recordToolResult({ status: "success", toolName: "code.edit" });
    const first = (await h
      .tool("code.verify")
      .execute({ mode: "suite" }, undefined, {
        toolCallId: "tc_suite_1",
      })) as TrustedChatToolResultV1;
    assert.equal(first.status, "success");
    const firstEvents = first.verificationEvents as
      readonly StructuredVerificationGateEventV1[] | undefined;
    assert.equal(firstEvents?.length, 5);
    assert.ok(
      firstEvents.every(
        (ev) =>
          ev.status === "passed" &&
          ev.promptGuidanceVersion === CODING_GUIDANCE_VERSION,
      ),
    );
    // Simulate PostToolUse receiving the exact same verificationEvents: must deduplicate cleanly.
    const seqBefore = h.tracker.state.sequence;
    h.tracker.recordToolResult({
      output: first.content,
      status: "success",
      structuredEvents: first.verificationEvents,
      toolName: "code.verify",
    });
    assert.equal(h.tracker.state.sequence, seqBefore);

    const snapshot = h.tracker.snapshot(prompt);
    assert.equal(snapshot.guidanceVersion, CODING_GUIDANCE_VERSION);
    assert.equal(snapshot.completionState, "verified_complete");

    const stopHook = createCodingStopHook({
      chatMode: "build",
      maxContinuations: 2,
      prompt,
      tracker: h.tracker,
    });
    const decision = await stopHook({
      classification: "confidential",
      conversationId: "conv_verify_01",
      finalText: "All checks passed.",
      round: 2,
      runId: h.runId,
      taskId: "task_verify",
      toolCalls: 2,
      usage: {
        completionTokens: 10,
        promptTokens: 10,
        totalTokens: 20,
      },
    });
    assert.equal(decision?.action, "allow");

    // Second suite call at the same revision skips all 5 without executing commands.
    const countBefore = h.executedCommands.length;
    const second = (await h
      .tool("code.verify")
      .execute({ mode: "suite" }, undefined, {
        toolCallId: "tc_suite_2",
      })) as TrustedChatToolResultV1;
    assert.equal(second.status, "success");
    assert.equal(h.executedCommands.length, countBefore);
    assert.ok(
      second.verificationEvents?.every(
        (ev) =>
          ev.status === "skipped" &&
          ev.reason === "already_passed_at_current_revision",
      ),
    );

    // Unified automatic verifier also runs nothing duplicate.
    const autoRes = await runAuthorisedMissingVerificationV1({
      evaluation: h.tracker.evaluate(prompt),
      isAuthorisedToRun: true,
      prompt,
      runCheckCommand: async () => {
        throw new Error("Should not rerun already verified checks");
      },
      tracker: h.tracker,
      workspaceRoot: repoDir,
    });
    assert.deepEqual(autoRes.executedChecks, []);
  } finally {
    h.cleanup();
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("legacy session ledger replay and code.command_output cross-run isolation work end to end", async () => {
  const legacyEvents = [
    {
      occurredAt: "2026-12-20T10:00:00.000Z",
      payload: {
        completion: {
          content: [
            {
              argumentsJson: JSON.stringify({ path: "src/app.ts" }),
              id: "c1",
              name: "code.edit",
              type: "tool_call",
            },
            {
              argumentsJson: JSON.stringify({ command: "pnpm test" }),
              id: "c2",
              name: "code.run",
              type: "tool_call",
            },
          ],
        },
        kind: "round.response_recorded",
      },
    },
    {
      occurredAt: "2026-12-20T10:00:01.000Z",
      payload: {
        kind: "tool.completed",
        result: {
          content: [
            {
              content: "Updated src/app.ts",
              name: "code.edit",
              status: "success",
              toolCallId: "c1",
              type: "tool_result",
            },
          ],
        },
      },
    },
    {
      occurredAt: "2026-12-20T10:00:05.000Z",
      payload: {
        kind: "tool.completed",
        result: {
          content: [
            {
              content: "Exit code 0.\nTest Files 2 passed\nTests 8 passed",
              name: "code.run",
              status: "success",
              toolCallId: "c2",
              type: "tool_result",
            },
          ],
        },
      },
    },
  ] as unknown as ChatLoopEventV1[];
  const hydrated = reduceCodingVerificationLedgerEventsV1(legacyEvents, {
    prompt: "Fix src/app.ts and run tests.",
  });
  assert.equal(hydrated.successfulEditCount, 1);
  assert.equal(hydrated.latestVerificationStatus, "passed");

  // code.command_output range read & cross-run denial via codeTools.
  // Write all lines synchronously and exit via `process.exitCode = 1` so
  // stdout/stderr pipes never truncate or race under heavy CPU load, and locate
  // `line-1` dynamically so npm banner line counts cannot shift the slice.
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-verify-buf-"));
  initGitRepo(repoDir, {
    scripts: {
      test: "node -e \"const fs=require('node:fs');let out='';for(let i=1;i<=120;i++)out+='line-'+i+'\\n';fs.writeSync(1,out);fs.writeSync(2,'FAIL tests/a.test.mjs\\n');process.exitCode=1\"",
    },
  });
  const h = makeWorkspaceHarness({ repoDir, runId: "run_owner" });
  try {
    const failed = (await h
      .tool("code.verify")
      .execute({ gate: "unit", mode: "gate" }, undefined, {
        toolCallId: "tc_buf_fail",
      })) as TrustedChatToolResultV1;
    assert.equal(failed.status, "error");
    const failedEvents = failed.verificationEvents as
      readonly StructuredVerificationGateEventV1[] | undefined;
    const bufferId = failedEvents?.[0]?.outputBufferId;
    assert.ok(bufferId && bufferId.startsWith("cmdout_"));

    const headRead = await h
      .tool("code.command_output")
      .execute(
        { max_lines: 30, output_id: bufferId, start_line: 1 },
        undefined,
        { toolCallId: "tc_buf_head" },
      );
    assert.equal(headRead.status, "success");
    const lineOneMatch = /^\s*(\d+)\s+\|\s+line-1$/mu.exec(headRead.content);
    assert.ok(
      lineOneMatch,
      `Expected line-1 in head slice, got:\n${headRead.content}`,
    );
    const line40Offset = Number(lineOneMatch[1]) + 39;

    const readOk = await h
      .tool("code.command_output")
      .execute(
        { max_lines: 5, output_id: bufferId, start_line: line40Offset },
        undefined,
        { toolCallId: "tc_buf_read" },
      );
    assert.equal(readOk.status, "success");
    assert.match(readOk.content, /^\s*\d+\s+\|\s+line-40$/mu);
    assert.match(readOk.content, /^\s*\d+\s+\|\s+line-44$/mu);
    assert.doesNotMatch(readOk.content, /^\s*\d+\s+\|\s+line-45$/mu);

    const otherTools = codeTools({
      activeWorkspaceId: h.ws.id,
      commandOutputBuffer: h.commandOutputBuffer,
      gate: { run: async () => ({ status: "declined" }) },
      maxResultBytes: 16_000,
      restrictToActiveWorkspace: true,
      runContext: {
        classification: "confidential",
        conversationId: "conv_other",
        privateMode: false,
        runId: "run_other",
      },
      workspaces: {
        executionTarget: () => "host",
        get: () => h.ws,
        hostReadableRoot: () => repoDir,
        list: () => [h.ws],
      } as unknown as CodeWorkspaces,
    });
    const otherRead = otherTools.find((t) => t.name === "code.command_output")!;
    const denied = await otherRead.execute({ output_id: bufferId }, undefined, {
      toolCallId: "tc_buf_cross",
    });
    assert.equal(denied.status, "error");
    assert.match(denied.content, /different run/iu);
  } finally {
    h.cleanup();
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("resolveCanonicalVerificationPlanV1 emits allowlisted run commands for pnpm, yarn, and bun including test:e2e and script aliases", () => {
  const cases = [
    {
      expected: {
        build: "pnpm run build",
        e2e: "pnpm run test:e2e",
        lint: "pnpm run format:check",
        typecheck: "pnpm run check-types",
        unit: "pnpm test",
      },
      lockfile: "pnpm-lock.yaml",
      manager: "pnpm",
      scripts: {
        build: "vite build",
        "check-types": "tsc --noEmit",
        "format:check": "prettier --check .",
        test: "vitest run",
        "test:e2e": "playwright test",
      },
    },
    {
      expected: {
        build: "yarn run build",
        e2e: "yarn run e2e",
        lint: "yarn run lint",
        typecheck: "yarn run type-check",
        unit: "yarn test",
      },
      lockfile: "yarn.lock",
      manager: "yarn",
      scripts: {
        build: "vite build",
        e2e: "playwright test",
        lint: "eslint .",
        test: "vitest run",
        "type-check": "tsc --noEmit",
      },
    },
    {
      expected: {
        build: "bun run build",
        e2e: "bun run test:e2e",
        lint: "bun run lint",
        typecheck: "bun run typecheck",
        unit: "bun test",
      },
      lockfile: "bun.lock",
      manager: "bun",
      scripts: {
        build: "vite build",
        lint: "eslint .",
        test: "bun test",
        "test:e2e": "playwright test",
        typecheck: "tsc --noEmit",
      },
    },
  ] as const;

  for (const item of cases) {
    const dir = mkdtempSync(join(tmpdir(), `teyrin-plan-${item.manager}-`));
    try {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "pkg", scripts: item.scripts }),
        "utf8",
      );
      writeFileSync(join(dir, item.lockfile), "\n", "utf8");
      const plan = resolveCanonicalVerificationPlanV1({
        mode: "suite",
        workspaceRoot: dir,
      });
      assert.equal(plan.error, undefined);
      for (const planned of plan.items) {
        assert.equal(
          planned.missingReason,
          undefined,
          `${item.manager} ${planned.gate} must not be blocked (${planned.missingReason})`,
        );
        assert.equal(planned.command, item.expected[planned.gate]);
      }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  }
});

test("code.verify overlaps independent gates and still runs e2e last", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-verify-overlap-"));
  const slow = (label: string) =>
    `node -e "setTimeout(() => console.log('${label}'), 1100)"`;
  initGitRepo(repoDir, {
    scripts: {
      build: slow("Build succeeded"),
      lint: slow("0 errors, 0 warnings"),
      typecheck: slow("0 errors"),
    },
  });
  const started: { readonly at: number; readonly command: string }[] = [];
  const h = makeWorkspaceHarness({
    onBeforeRun: (command) => started.push({ at: Date.now(), command }),
    prompt: "Update math.mjs and run every check.",
    repoDir,
  });
  try {
    h.tracker.recordToolResult({ status: "success", toolName: "code.edit" });
    const res = (await h
      .tool("code.verify")
      .execute({ mode: "suite" }, undefined, {
        toolCallId: "tc_overlap",
      })) as TrustedChatToolResultV1;
    assert.equal(res.status, "success", res.content);
    assert.deepEqual(
      res.verificationEvents?.map((event) => event.gate),
      ["typecheck", "lint", "unit", "build", "e2e"],
    );
    const at = (name: string) =>
      started.find((entry) => entry.command.includes(name))!.at;
    // Each of the first gates takes 1100 ms, so starting within 950 ms proves
    // they overlapped while leaving generous process-spawn headroom under load.
    assert.ok(at("build") - at("typecheck") < 950);
    assert.ok(at("e2e") - at("build") >= 900);
    assert.equal(h.approvalRequests.length, 5);
  } finally {
    h.cleanup();
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("groupVerificationGates keeps the build apart when another script reads its output", () => {
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-verify-groups-"));
  initGitRepo(repoDir, {
    scripts: { test: "node --test dist/tests/sample.test.mjs" },
    skipGit: true,
  });
  try {
    const plan = resolveCanonicalVerificationPlanV1({
      mode: "suite",
      workspaceRoot: repoDir,
    });
    assert.deepEqual(
      groupVerificationGates(plan.items, repoDir).map((group) =>
        group.map((item) => item.gate),
      ),
      [["typecheck", "lint", "unit"], ["build"], ["e2e"]],
    );
  } finally {
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("rewritten test screenshots keep a pass, while a changed source file is named", async () => {
  const shot = "tests/e2e/screenshots/home.png";
  const baseline = "tests/e2e/home.spec.ts-snapshots/home.png";
  assert.equal(isTestRunOutputPath(shot), true);
  assert.equal(isTestRunOutputPath(baseline), false);
  assert.equal(isTestRunOutputPath("public/screenshots/home.png"), false);

  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-verify-shots-"));
  initGitRepo(repoDir, {
    extraFiles: { [baseline]: "old", [shot]: "old" },
  });
  let write: readonly [string, string] = [shot, "new"];
  const h = makeWorkspaceHarness({
    onBeforeRun: () => writeFileSync(join(repoDir, write[0]), write[1]),
    prompt: "Update math.mjs and run typecheck.",
    repoDir,
  });
  const verify = async (toolCallId: string) =>
    (await h
      .tool("code.verify")
      .execute({ force: true, gate: "typecheck", mode: "gate" }, undefined, {
        toolCallId,
      })) as TrustedChatToolResultV1;
  try {
    h.tracker.recordToolResult({ status: "success", toolName: "code.edit" });
    assert.equal(
      (await verify("tc_shot")).verificationEvents?.[0]?.status,
      "passed",
    );
    write = [baseline, "new"];
    const stale = await verify("tc_baseline");
    assert.equal(stale.verificationEvents?.[0]?.status, "stale");
    assert.match(
      stale.content,
      /files_changed_while_running=.*home\.spec\.ts-snapshots/u,
    );
  } finally {
    h.cleanup();
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("moving an assertion in two edits is not reported as weakening, removing one is", () => {
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-weakening-"));
  initGitRepo(repoDir);
  const file = "tests/sample.test.mjs";
  const original = readFileSync(join(repoDir, file), "utf8");
  const line = 'test("adds numbers", () => assert.equal(add(2, 3), 5));';
  const edit = (
    tracker: CodingVerificationTracker,
    from: string,
    to: string,
  ) => {
    const path = join(repoDir, file);
    writeFileSync(path, readFileSync(path, "utf8").replace(from, to), "utf8");
    tracker.recordPostToolUse({
      argumentsValue: { new_string: to, old_string: from, path: file },
      classification: "internal",
      conversationId: "c-weak",
      durationMs: 1,
      result: { content: "ok", status: "success" },
      round: 1,
      runId: "r-weak",
      status: "success",
      taskId: "t-weak",
      toolCallId: "tc-weak",
      toolName: "code.replace",
    });
  };
  try {
    const moved = new CodingVerificationTracker({ workspaceRoot: repoDir });
    edit(moved, line, "// moved below");
    assert.equal(moved.snapshot().testWeakeningWarnings.length, 1);
    edit(moved, "// moved below", `// moved\n${line}`);
    assert.deepEqual(moved.snapshot().testWeakeningWarnings, []);

    writeFileSync(join(repoDir, file), original, "utf8");
    const removed = new CodingVerificationTracker({ workspaceRoot: repoDir });
    edit(removed, line, "");
    assert.equal(
      removed.snapshot().testWeakeningWarnings[0]?.kind,
      "deleted_assertion",
    );
  } finally {
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("a trailing tail pipe is dropped only from a simple test command", () => {
  for (const [command, expected] of [
    [
      "corepack pnpm exec playwright test a.spec.ts --reporter=list 2>&1 | tail -60",
      "corepack pnpm exec playwright test a.spec.ts --reporter=list",
    ],
    ["npm test | head -n 20", "npm test"],
    ["cat big.log | tail -60", "cat big.log | tail -60"],
    ["npm test | grep fail | tail -5", "npm test | grep fail | tail -5"],
  ] as const) {
    assert.equal(withoutTrailingTailPipe(command), expected);
  }
});
