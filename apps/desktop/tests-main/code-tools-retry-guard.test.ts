import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildCommandFailureGuidance,
  codeTools,
  MAX_SILENT_IDLE_MS,
  normaliseRetryGuardCommand,
  resolveBoundedCommandIdleTimeoutMs,
} from "../src/main/code-tools.js";
import type {
  CodeWorkspaces,
  CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";

function initGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-retry-guard-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@teyrin.local"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Teyrin Test"], { cwd: dir });
  writeFileSync(join(dir, "app.ts"), "export const answer = 42;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function makeHarness(
  dir: string,
  runImpl: (
    command: string,
    timeoutMs: number,
    options?: { readonly idleTimeoutMs?: number },
  ) => Promise<{
    exitCode: number;
    output: string;
    timedOut: boolean;
    truncated: boolean;
  }>,
) {
  const workspace: CodeWorkspaceV1 = {
    createdAt: "2026-12-21T00:00:00.000Z",
    execution: "host",
    hostPath: dir,
    id: "ws-retry-test01",
    kind: "folder",
    label: "retry-test",
    mode: "direct",
    name: "retry-test",
    source: { hostPath: dir, kind: "folder" },
    status: "ready",
    updatedAt: "2026-12-21T00:00:00.000Z",
  } as unknown as CodeWorkspaceV1;
  const fakeWorkspaces = {
    defaultWorkspace: () => workspace,
    executionTarget: () => "host",
    get: () => workspace,
    hostCommandRunner: { shell: { label: "zsh" } },
    hostReadableRoot: () => dir,
    list: () => [workspace],
    run: async (
      _id: string,
      command: string,
      timeoutMs: number,
      options?: { readonly idleTimeoutMs?: number },
    ) => runImpl(command, timeoutMs, options),
    testCommand: async () => "pnpm test",
  } as unknown as CodeWorkspaces;
  const tools = codeTools({
    activeWorkspaceId: workspace.id,
    gate: {
      run: async (_req: unknown, fn: () => Promise<unknown>) => ({
        result: await fn(),
        status: "done",
      }),
    },
    maxResultBytes: 16_384,
    restrictToActiveWorkspace: true,
    workspaces: fakeWorkspaces,
  } as unknown as Parameters<typeof codeTools>[0]);
  return {
    runTool: tools.find((t) => t.name === "code.run")!,
    testTool: tools.find((t) => t.name === "code.test")!,
  };
}

test("resolveBoundedCommandIdleTimeoutMs caps silent watchdog at 180s without reducing shorter timeouts", () => {
  assert.equal(MAX_SILENT_IDLE_MS, 180_000);
  assert.equal(resolveBoundedCommandIdleTimeoutMs(600), 180_000);
  assert.equal(resolveBoundedCommandIdleTimeoutMs(300), 180_000);
  assert.equal(resolveBoundedCommandIdleTimeoutMs(180), 180_000);
  assert.equal(resolveBoundedCommandIdleTimeoutMs(120), 120_000);
  assert.equal(resolveBoundedCommandIdleTimeoutMs(60), 60_000);
  assert.equal(
    normaliseRetryGuardCommand("  pnpm   run   test:e2e  2>&1 | tail -45 "),
    "pnpm run test:e2e 2>&1 | tail -45",
  );
});

test("buildCommandFailureGuidance warns on head/tail pipes, timeouts and repeated slow failures", () => {
  const piped = buildCommandFailureGuidance({
    command: "pnpm run test:e2e 2>&1 | tail -45",
    consecutiveSlowFailures: 1,
    durationMs: 45_000,
    idleStopped: false,
    timedOut: true,
  });
  assert.match(piped, /head\/tail/u);
  assert.match(piped, /pipefail/u);
  assert.equal(piped.includes("Retry guard:"), false);

  const pipedHead = buildCommandFailureGuidance({
    command: "vitest run | head -20",
    consecutiveSlowFailures: 2,
    durationMs: 5_000,
    idleStopped: true,
    timedOut: true,
  });
  assert.match(pipedHead, /head\/tail/u);
  assert.match(pipedHead, /Retry guard:/u);

  const idleNote = buildCommandFailureGuidance({
    command: "vitest run src/slow.test.ts",
    consecutiveSlowFailures: 1,
    durationMs: 180_000,
    idleStopped: true,
    timedOut: true,
  });
  assert.match(idleNote, /idle watchdog/u);

  const timeoutNote = buildCommandFailureGuidance({
    command: "playwright test",
    consecutiveSlowFailures: 1,
    durationMs: 600_000,
    idleStopped: false,
    timedOut: true,
  });
  assert.match(timeoutNote, /reached its timeout/u);

  const fastFail = buildCommandFailureGuidance({
    command: "node --test",
    consecutiveSlowFailures: 0,
    durationMs: 800,
    idleStopped: false,
    timedOut: false,
  });
  assert.equal(fastFail, "");
});

test("code.run and code.test cap idleTimeoutMs at 180s and block 3rd identical unchanged timeout until files change", async () => {
  const dir = initGitRepo();
  try {
    const calls: Array<{
      command: string;
      idleTimeoutMs?: number;
      timeoutMs: number;
    }> = [];
    let nextResult = {
      exitCode: 124,
      output: "Stopped: produced no output for 180s.",
      timedOut: true,
      truncated: false,
    };
    const { runTool, testTool } = makeHarness(
      dir,
      async (command, timeoutMs, options) => {
        calls.push({
          command,
          ...(options?.idleTimeoutMs !== undefined
            ? { idleTimeoutMs: options.idleTimeoutMs }
            : {}),
          timeoutMs,
        });
        return nextResult;
      },
    );

    // 1st attempt: piped command with timeout_seconds 600 gets 180s idle cap + pipe guidance.
    const r1 = await runTool.execute(
      {
        command: "corepack pnpm run test:e2e 2>&1 | tail -45",
        timeout_seconds: 600,
      },
      undefined,
      { toolCallId: "tc-1" },
    );
    assert.equal(r1.status, "error");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.timeoutMs, 600_000);
    assert.equal(calls[0]?.idleTimeoutMs, 180_000);
    // The pipe is dropped, so progress shows and the exit status is real.
    assert.doesNotMatch(calls[0]!.command, /tail/u);
    assert.doesNotMatch(r1.content, /head\/tail/u);
    assert.equal(r1.content.includes("Retry guard:"), false);

    // 2nd attempt (whitespace variation): runs, warns that next unchanged retry will be blocked.
    const r2 = await runTool.execute(
      {
        command: "corepack  pnpm run   test:e2e 2>&1 | tail -45",
        timeout_seconds: 600,
      },
      undefined,
      { toolCallId: "tc-2" },
    );
    assert.equal(r2.status, "error");
    assert.equal(calls.length, 2);
    assert.match(r2.content, /Retry guard:/u);

    // 3rd attempt with no edits: blocked immediately without invoking workspaces.run.
    const r3 = await runTool.execute(
      {
        command: "corepack pnpm run test:e2e 2>&1 | tail -45",
        timeout_seconds: 600,
      },
      undefined,
      { toolCallId: "tc-3" },
    );
    assert.equal(r3.status, "error");
    assert.equal(calls.length, 2, "3rd identical retry must not execute");
    assert.match(r3.content, /\[Retry guard\] Blocked unchanged retry/u);

    // Changing a file in the workspace resets the guard and permits a re-run.
    writeFileSync(join(dir, "app.ts"), "export const answer = 43;\n", "utf8");
    nextResult = {
      exitCode: 0,
      output: "All tests passed.",
      timedOut: false,
      truncated: false,
    };
    const r4 = await runTool.execute(
      {
        command: "corepack pnpm run test:e2e 2>&1 | tail -45",
        timeout_seconds: 600,
      },
      undefined,
      { toolCallId: "tc-4" },
    );
    assert.equal(r4.status, "success");
    assert.equal(calls.length, 3);

    // code.test also caps idleTimeoutMs at 180s when timeout_seconds is 600.
    const t1 = await testTool.execute(
      { command: "pnpm test", timeout_seconds: 600 },
      undefined,
      { toolCallId: "tc-5" },
    );
    assert.equal(t1.status, "success");
    assert.equal(calls[3]?.timeoutMs, 600_000);
    assert.equal(calls[3]?.idleTimeoutMs, 180_000);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("fast failures never trigger the retry guard, while slow non-timeout failures do and passing clears them", async () => {
  const dir = initGitRepo();
  const realDateNow = Date.now;
  try {
    let fakeNow = 1_000_000;
    let stepMs = 500;
    Date.now = () => {
      const value = fakeNow;
      fakeNow += stepMs;
      return value;
    };
    let runCount = 0;
    let nextExit = 1;
    const { runTool } = makeHarness(dir, async () => {
      runCount += 1;
      return {
        exitCode: nextExit,
        output: nextExit === 0 ? "ok" : "boom",
        timedOut: false,
        truncated: false,
      };
    });

    // Three fast failures (<30s) all execute without being blocked.
    for (let i = 0; i < 3; i += 1) {
      const res = await runTool.execute(
        { command: "node --test fast.test.js" },
        undefined,
        { toolCallId: `fast-${i}` },
      );
      assert.equal(res.status, "error");
    }
    assert.equal(runCount, 3);

    // Slow non-timeout failures (>=30s) trigger warning on 2nd and block on 3rd.
    stepMs = 40_000;
    const s1 = await runTool.execute(
      { command: "pnpm run test:slow" },
      undefined,
      { toolCallId: "slow-1" },
    );
    assert.equal(s1.status, "error");
    const s2 = await runTool.execute(
      { command: "pnpm run test:slow" },
      undefined,
      { toolCallId: "slow-2" },
    );
    assert.equal(s2.status, "error");
    assert.match(s2.content, /Retry guard:/u);
    const s3 = await runTool.execute(
      { command: "pnpm run test:slow" },
      undefined,
      { toolCallId: "slow-3" },
    );
    assert.equal(s3.status, "error");
    assert.match(s3.content, /Blocked unchanged retry/u);
    assert.equal(runCount, 5);

    // A passing run on a fresh edit clears the counter.
    writeFileSync(join(dir, "app.ts"), "export const answer = 99;\n", "utf8");
    nextExit = 0;
    const s4 = await runTool.execute(
      { command: "pnpm run test:slow" },
      undefined,
      { toolCallId: "slow-4" },
    );
    assert.equal(s4.status, "success");
    assert.equal(runCount, 6);
  } finally {
    Date.now = realDateNow;
    rmSync(dir, { force: true, recursive: true });
  }
});
