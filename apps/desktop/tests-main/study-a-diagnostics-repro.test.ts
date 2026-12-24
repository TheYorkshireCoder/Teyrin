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
const ACTION_TTL_MS = 5 * 60_000;
import type { TrustedChatToolResultV1 } from "@teyrin/chat-runtime";
import { LocalStateStore } from "@teyrin/local-state";

import { codeTools } from "../src/main/code-tools.js";
import type {
  CodeWorkspaces,
  CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import {
  CodingVerificationTracker,
  createCodingStopHook,
  inspectWorkspaceContentFingerprint,
} from "../src/main/coding-verification.js";
import {
  CommandOutputBufferStoreV1,
  StreamFailureDigestCapture,
} from "../src/main/command-output-evidence.js";
import { createHostCommandRunner } from "../src/main/host-command-runner.js";
import { ToolWriteGate } from "../src/main/tool-approval.js";

const SCOPE = {
  tenantId: "tenant_diag",
  userId: "user_diag",
  workspaceId: "workspace_diag",
} as const;
const AUTHORITY = { deviceId: "device_diag", scope: SCOPE, sessionEpoch: 1 };

function initRepo(
  dir: string,
  scripts: Readonly<Record<string, string>>,
): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "tests/e2e/screenshots"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "synthetic-diag-repo",
        private: true,
        scripts: {
          build: "node -e \"console.log('Build ok')\"",
          lint: "node -e \"console.log('0 errors')\"",
          test: "node -e \"console.log('Tests 6 passed')\"",
          "test:e2e": "node -e \"console.log('6 passed')\"",
          typecheck: "node -e \"console.log('0 errors')\"",
          ...scripts,
        },
        version: "0.0.0",
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "src/app.mjs"),
    "export const route = '/home';\n",
    "utf8",
  );
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "diag@example.invalid"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Diag Synth"], { cwd: dir });
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "baseline"], { cwd: dir });
}

test("pattern A: long E2E > 300s preserves 4 buried failures, detects masked pipe exit 0, enforces retry guard, and recovers via narrow rerun + full suite", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-diag-a-"));
  const stateDir = mkdtempSync(join(tmpdir(), "teyrin-diag-a-state-"));
  initRepo(repoDir, {
    "test:e2e":
      "node -e \"console.log(require('fs').existsSync('tests/e2e/fixed.flag') ? '68 passed (1.0s)' : '64 passed, 4 failed')\"",
  });
  let nowMs = Date.parse("2026-12-21T14:00:00.000Z");
  const clock = () => new Date(nowMs);
  const store = new LocalStateStore({
    databasePath: join(stateDir, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: new Uint8Array(32).fill(5),
        keyId: "key_diag_a",
      }),
    },
    profileId: "diag_a",
  });
  const ledger = new TrustedActionRepositoryV1(store, SCOPE, clock);
  const gate = new ToolWriteGate({
    approve: async () => ({ alwaysAllow: false, approved: true }),
    authority: AUTHORITY,
    ledger,
    now: clock,
    preferences: { allowAlways: () => undefined, isAlwaysAllowed: () => false },
    taskId: "task_diag_a",
  });
  const runner = createHostCommandRunner();
  const ws: CodeWorkspaceV1 = {
    baseCommit: "0".repeat(40),
    checkpoints: [],
    createdAt: "2026-12-21T14:00:00.000Z",
    id: "ws_diaga0000001",
    mode: "direct",
    name: "diag-a",
    source: { hostPath: repoDir, kind: "folder", label: "diag-a" },
  };
  let simulateSlowBuriedFailure = true;
  const workspaces = {
    executionTarget: () => "host",
    get: () => ws,
    hostCommandRunner: runner,
    hostReadableRoot: () => repoDir,
    list: () => [ws],
    async run(
      _id: string,
      command: string,
      timeoutMs: number,
      opts?: { readonly idleTimeoutMs?: number },
    ) {
      if (command.includes("silent-hang")) {
        return runner.run(repoDir, 'node -e "setTimeout(()=>{}, 10000)"', {
          idleTimeoutMs: opts?.idleTimeoutMs ?? 120,
          timeoutMs,
        });
      }
      if (
        command.includes("test:e2e") &&
        simulateSlowBuriedFailure &&
        !command.includes("fixed.flag")
      ) {
        // Advance clock past the 300s approval TTL while active E2E runs.
        nowMs += ACTION_TTL_MS + 7_301;
        const cap = new StreamFailureDigestCapture({ maxOutputBytes: 4_096 });
        const pad = "x".repeat(160);
        for (let i = 1; i <= 64; i += 1) {
          cap.addText(
            `✓ ${i} [chromium] › tests/e2e/pass-${i}.spec.ts:1:1 › ok ${pad}\n`,
            "stdout",
          );
        }
        for (let f = 1; f <= 4; f += 1) {
          cap.addText(
            `  ${f}) [chromium] › tests/e2e/view-${f}.spec.ts:12:5 › renders panel ${f}\n`,
            "stderr",
          );
        }
        for (let j = 0; j < 700; j += 1) {
          cap.addText(`noise line ${j} ${pad}\n`, "stdout");
        }
        const masked = /\|\s*tail\b/u.test(command);
        const fin = cap.finalize({
          command,
          durationMs: 307_301,
          exitCode: masked ? 0 : 1,
          signal: null,
          timedOut: false,
          timeoutReason: null,
        });
        return {
          digest: fin.digest,
          durationMs: 307_301,
          exitCode: masked ? 0 : 1,
          output: fin.output,
          redactedLines: fin.redactedLines,
          signal: null,
          timedOut: false,
          timeoutReason: null,
          truncated: fin.truncated,
        };
      }
      return runner.run(repoDir, command, {
        explicitTimeout: true,
        ...(opts?.idleTimeoutMs !== undefined
          ? { idleTimeoutMs: opts.idleTimeoutMs }
          : {}),
        timeoutMs,
      });
    },
    testCommand: async () => "npm run test:e2e",
    write: async (_id: string, rel: string, content: string) => {
      writeFileSync(join(repoDir, rel), content, "utf8");
      return `Wrote ${rel}`;
    },
  } as unknown as CodeWorkspaces;

  const tracker = new CodingVerificationTracker({
    prompt: "Fix view layout and run full E2E.",
    workspaceRoot: repoDir,
  });
  const commandOutputBuffer = new CommandOutputBufferStoreV1();
  const tools = codeTools({
    activeWorkspaceId: ws.id,
    commandOutputBuffer,
    gate,
    maxResultBytes: 16_000,
    resolveVerificationTracker: () => tracker,
    restrictToActiveWorkspace: true,
    runContext: {
      classification: "confidential",
      conversationId: "conv_diag_a",
      privateMode: false,
      prompt: "Fix view layout and run full E2E.",
      runId: "run_diag_a",
    },
    workspaces,
  });
  const runTool = tools.find((t) => t.name === "code.run")!;
  const editTool = tools.find((t) => t.name === "code.edit")!;
  const verifyTool = tools.find((t) => t.name === "code.verify")!;

  try {
    // 1. Silent hang is stopped by idle watchdog (not approval expiry).
    const hang = await runTool.execute(
      { command: "echo silent-hang", timeout_seconds: 5 },
      undefined,
      { toolCallId: "tc_a_hang" },
    );
    assert.equal(hang.status, "error");
    assert.match(hang.content, /no output/iu);

    // 2. Active E2E crossing 300s keeps real exit 1 & extracts all 4 buried failing specs.
    const slowFail1 = await runTool.execute(
      { command: "npm run test:e2e", timeout_seconds: 600 },
      undefined,
      { toolCallId: "tc_a_fail_1" },
    );
    assert.equal(slowFail1.status, "error");
    assert.doesNotMatch(slowFail1.content, /Action approval has expired/iu);
    for (let f = 1; f <= 4; f += 1) {
      assert.match(slowFail1.content, new RegExp(`view-${f}\\.spec\\.ts`, "u"));
    }

    // 3. Second failure arms retry guard; 3rd unchanged & whitespace-only retry are blocked.
    const slowFail2 = await runTool.execute(
      { command: "npm run test:e2e", timeout_seconds: 600 },
      undefined,
      { toolCallId: "tc_a_fail_2" },
    );
    assert.equal(slowFail2.status, "error");
    const blocked3 = await runTool.execute(
      { command: "npm   run   test:e2e", timeout_seconds: 600 },
      undefined,
      { toolCallId: "tc_a_blocked_3" },
    );
    assert.equal(blocked3.status, "error");
    assert.match(blocked3.content, /Retry guard/iu);

    // 4. Piped `| tail` exit 0 with upstream failures cannot certify pass.
    const maskedPipe = await runTool.execute(
      {
        command: "npm run test:e2e | grep -v noise | tail -n 10",
        timeout_seconds: 600,
      },
      undefined,
      { toolCallId: "tc_a_masked" },
    );
    assert.equal(maskedPipe.status, "error");
    assert.match(maskedPipe.content, /masked pipeline failure/iu);

    // A lone trailing pipe is dropped, so it cannot dodge the retry guard.
    const pipedRetry = await runTool.execute(
      { command: "npm run test:e2e | tail -n 10", timeout_seconds: 600 },
      undefined,
      { toolCallId: "tc_a_piped_retry" },
    );
    assert.equal(pipedRetry.status, "error");
    assert.match(pipedRetry.content, /Retry guard/iu);

    // 5. Genuine source edit resets retry guard and unblocks narrow rerun + full suite.
    await editTool.execute(
      { content: "fixed\n", path: "tests/e2e/fixed.flag" },
      undefined,
      { toolCallId: "tc_a_edit" },
    );
    tracker.recordToolResult({ status: "success", toolName: "code.edit" });
    simulateSlowBuriedFailure = false;
    const fullPass = (await verifyTool.execute({ mode: "suite" }, undefined, {
      toolCallId: "tc_a_suite_pass",
    })) as TrustedChatToolResultV1;
    assert.equal(fullPass.status, "success");
    assert.equal(tracker.snapshot().completionState, "verified_complete");
  } finally {
    store.close();
    rmSync(stateDir, { force: true, recursive: true });
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("pattern B: distinguishes silent unpiped stall from late active receipt and keeps unfinished requirements tracked", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-diag-b-"));
  const stateDir = mkdtempSync(join(tmpdir(), "teyrin-diag-b-state-"));
  initRepo(repoDir, {
    test: "node -e \"console.log('1 passed')\"",
  });
  let nowMs = Date.parse("2026-12-21T15:00:00.000Z");
  const clock = () => new Date(nowMs);
  const store = new LocalStateStore({
    databasePath: join(stateDir, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: new Uint8Array(32).fill(6),
        keyId: "key_diag_b",
      }),
    },
    profileId: "diag_b",
  });
  const ledger = new TrustedActionRepositoryV1(store, SCOPE, clock);
  const gate = new ToolWriteGate({
    approve: async () => ({ alwaysAllow: false, approved: true }),
    authority: AUTHORITY,
    ledger,
    now: clock,
    preferences: { allowAlways: () => undefined, isAlwaysAllowed: () => false },
    taskId: "task_diag_b",
  });
  const runner = createHostCommandRunner();
  const ws: CodeWorkspaceV1 = {
    baseCommit: "0".repeat(40),
    checkpoints: [],
    createdAt: "2026-12-21T15:00:00.000Z",
    id: "ws_diagb0000001",
    mode: "direct",
    name: "diag-b",
    source: { hostPath: repoDir, kind: "folder", label: "diag-b" },
  };
  const workspaces = {
    executionTarget: () => "host",
    get: () => ws,
    hostCommandRunner: runner,
    hostReadableRoot: () => repoDir,
    list: () => [ws],
    async run(
      _id: string,
      command: string,
      timeoutMs: number,
      opts?: { readonly idleTimeoutMs?: number },
    ) {
      if (command.includes("stalled-unit")) {
        return runner.run(repoDir, 'node -e "setTimeout(()=>{}, 10000)"', {
          idleTimeoutMs: opts?.idleTimeoutMs ?? 120,
          timeoutMs,
        });
      }
      if (command.includes("slow-active-unit")) {
        nowMs += ACTION_TTL_MS + 1_048;
        return {
          durationMs: 301_048,
          exitCode: 1,
          output:
            "FAIL tests/schedule.test.mjs\nAssertionError: expected parity report",
          signal: null,
          timedOut: false,
          timeoutReason: null,
          truncated: false,
        };
      }
      return runner.run(repoDir, command, {
        explicitTimeout: true,
        ...(opts?.idleTimeoutMs !== undefined
          ? { idleTimeoutMs: opts.idleTimeoutMs }
          : {}),
        timeoutMs,
      });
    },
    testCommand: async () => "npm test",
  } as unknown as CodeWorkspaces;
  const prompt =
    "Implement UI, parity report, typecheck, lint, tests, build, and E2E.";
  const tracker = new CodingVerificationTracker({
    prompt,
    workspaceRoot: repoDir,
  });
  const tools = codeTools({
    activeWorkspaceId: ws.id,
    commandOutputBuffer: new CommandOutputBufferStoreV1(),
    gate,
    maxResultBytes: 16_000,
    resolveVerificationTracker: () => tracker,
    restrictToActiveWorkspace: true,
    runContext: {
      classification: "confidential",
      conversationId: "conv_diag_b",
      privateMode: false,
      prompt,
      runId: "run_diag_b",
    },
    workspaces,
  });
  const testTool = tools.find((t) => t.name === "code.test")!;
  const verifyTool = tools.find((t) => t.name === "code.verify")!;

  try {
    const stalled = await testTool.execute(
      { command: "echo stalled-unit", timeout_seconds: 5 },
      undefined,
      { toolCallId: "tc_b_stall" },
    );
    assert.equal(stalled.status, "error");
    assert.match(stalled.content, /no output/iu);

    const lateActive = await testTool.execute(
      { command: "echo slow-active-unit", timeout_seconds: 600 },
      undefined,
      { toolCallId: "tc_b_late" },
    );
    assert.equal(lateActive.status, "error");
    assert.doesNotMatch(lateActive.content, /Action approval has expired/iu);
    assert.match(lateActive.content, /expected parity report/iu);

    // Narrow gate passes after edit, but unfinished required gates remain missing.
    tracker.recordToolResult({ status: "success", toolName: "code.edit" });
    writeFileSync(
      join(repoDir, "tests/only.test.mjs"),
      "import test from 'node:test'; test('ok',()=>{});\n",
      "utf8",
    );
    const narrow = (await verifyTool.execute(
      { gate: "unit", mode: "gate", target: "tests/only.test.mjs" },
      undefined,
      { toolCallId: "tc_b_narrow" },
    )) as TrustedChatToolResultV1;
    assert.equal(narrow.status, "success");
    const evalState = tracker.evaluate(prompt);
    assert.equal(evalState.hasPostEditVerification, false);
    assert.ok(evalState.missingRequiredChecks.includes("typecheck"));
    assert.ok(evalState.missingRequiredChecks.includes("e2e"));
  } finally {
    store.close();
    rmSync(stateDir, { force: true, recursive: true });
    rmSync(repoDir, { force: true, recursive: true });
  }
});

test("pattern C: preserves pre-existing owner screenshots, flags newly regenerated ones once, and keeps broken navigation failing", async () => {
  // 1. Clean baseline + regenerated screenshot reminds once without mutating file.
  const cleanRepo = mkdtempSync(join(tmpdir(), "teyrin-diag-c-clean-"));
  initRepo(cleanRepo, {});
  const prompt = "Update navigation and commit with a clean working tree.";
  try {
    const tracker = new CodingVerificationTracker({
      prompt,
      workspaceRoot: cleanRepo,
    });
    tracker.recordToolResult({ status: "success", toolName: "code.edit" });
    const shotPath = join(cleanRepo, "tests/e2e/screenshots/panel.png");
    const shotBytes = Buffer.from("synthetic-png-bytes");
    writeFileSync(shotPath, shotBytes);
    const cleanFp = inspectWorkspaceContentFingerprint(cleanRepo);
    assert.equal(cleanFp.status, "available");
    tracker.recordToolResult({
      argumentsValue: { command: "npm test" },
      contentFingerprint: cleanFp.fingerprint,
      output: "Exit code 0.\nTests 6 passed",
      status: "success",
      toolName: "code.run",
    });
    const hook = createCodingStopHook({
      chatMode: "build",
      maxContinuations: 2,
      prompt,
      tracker,
    });
    const first = await hook({
      classification: "confidential",
      conversationId: "conv_c1",
      finalText: "Done",
      round: 1,
      runId: "run_c1",
      taskId: "task_c1",
      toolCalls: 2,
      usage: { completionTokens: 1, promptTokens: 1, totalTokens: 2 },
    });
    assert.equal(first?.action, "continue");
    assert.match(first?.reason ?? "", /regenerated screenshot/iu);
    assert.deepEqual(readFileSync(shotPath), shotBytes);

    const second = await hook({
      classification: "confidential",
      conversationId: "conv_c1",
      finalText: "Left screenshot for review",
      round: 2,
      runId: "run_c1",
      stopHookContinuations: 1,
      taskId: "task_c1",
      toolCalls: 2,
      usage: { completionTokens: 1, promptTokens: 1, totalTokens: 2 },
    });
    assert.equal(second?.action, "allow");
    assert.deepEqual(readFileSync(shotPath), shotBytes);
  } finally {
    rmSync(cleanRepo, { force: true, recursive: true });
  }

  // 2. Dirty baseline with pre-existing owner screenshot is distinguished & preserved untouched.
  const dirtyRepo = mkdtempSync(join(tmpdir(), "teyrin-diag-c-dirty-"));
  initRepo(dirtyRepo, {});
  const ownerShot = join(dirtyRepo, "tests/e2e/screenshots/owner-baseline.png");
  const ownerBytes = Buffer.from("owner-original-bytes");
  writeFileSync(ownerShot, ownerBytes);
  try {
    const tracker = new CodingVerificationTracker({
      prompt,
      workspaceRoot: dirtyRepo,
    });
    const status = tracker.describeWorkingTreeScreenshotStatus();
    assert.deepEqual(status.preExistingScreenshots, [
      "tests/e2e/screenshots/owner-baseline.png",
    ]);
    assert.deepEqual(status.newlyDirtyScreenshots, []);

    tracker.recordToolResult({ status: "success", toolName: "code.edit" });
    const dirtyFp = inspectWorkspaceContentFingerprint(dirtyRepo);
    assert.equal(dirtyFp.status, "available");
    tracker.recordToolResult({
      argumentsValue: { command: "npm test" },
      contentFingerprint: dirtyFp.fingerprint,
      output: "Exit code 0.\nTests 6 passed",
      status: "success",
      toolName: "code.run",
    });
    const hook = createCodingStopHook({
      chatMode: "build",
      maxContinuations: 2,
      prompt,
      tracker,
    });
    const res = await hook({
      classification: "confidential",
      conversationId: "conv_c2",
      finalText: "Done",
      round: 1,
      runId: "run_c2",
      taskId: "task_c2",
      toolCalls: 2,
      usage: { completionTokens: 1, promptTokens: 1, totalTokens: 2 },
    });
    assert.equal(res?.action, "continue");
    assert.match(res?.reason ?? "", /pre-existing owner-modified screenshot/iu);
    assert.deepEqual(readFileSync(ownerShot), ownerBytes);
  } finally {
    rmSync(dirtyRepo, { force: true, recursive: true });
  }

  // 3. Deliberately broken navigation regression still fails the check.
  const navRepo = mkdtempSync(join(tmpdir(), "teyrin-diag-c-nav-"));
  initRepo(navRepo, {});
  try {
    writeFileSync(
      join(navRepo, "src/app.mjs"),
      "export const route = '/wrong';\n",
      "utf8",
    );
    const runner = createHostCommandRunner();
    const res = await runner.run(
      navRepo,
      "node --input-type=module -e \"import assert from 'node:assert/strict'; import { route } from './src/app.mjs'; assert.equal(route, '/home');\"",
      { timeoutMs: 10_000 },
    );
    assert.notEqual(res.exitCode, 0);
  } finally {
    rmSync(navRepo, { force: true, recursive: true });
  }
});
