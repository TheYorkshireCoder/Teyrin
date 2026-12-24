import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { evaluateVerificationOutputV1 } from "@teyrin/chat-runtime";

import type { CodeSandboxV1 } from "../src/main/code-sandbox.js";
import { CodeTerminalManager } from "../src/main/code-terminal.js";
import { createHostCommandRunner } from "../src/main/host-command-runner.js";

const POSIX_ONLY = { skip: process.platform === "win32" };

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function withFolder(run: (folder: string) => Promise<void>) {
  const folder = mkdtempSync(join(tmpdir(), "teyrin-background-"));
  try {
    await run(folder);
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
}

const runner = createHostCommandRunner({ sigtermGraceMs: 100 });
const manager = () =>
  new CodeTerminalManager({} as unknown as CodeSandboxV1, {
    maxProcessesPerWorkspace: 1,
  });

test(
  "a busy command at its time limit keeps running and its result can be waited for",
  POSIX_ONLY,
  async () => {
    await withFolder(async (folder) => {
      const terminal = manager();
      const command =
        "echo first; sleep 0.2; echo second; sleep 0.5; echo third; exit 3";
      const result = await runner.run(folder, command, {
        onTimeLimit: async (process, initialOutput) =>
          (
            await terminal.startProcess("ws_abcdef123456", command, {
              initialOutput,
              spawn: () => Promise.resolve(process),
            })
          ).id,
        timeoutMs: 400,
      });
      assert.ok(result.backgroundProcessId);
      assert.equal(result.timedOut, true, "never reported as finished");
      assert.equal(result.exitCode, 124);
      assert.match(result.output, /first\nsecond/u);
      assert.doesNotMatch(result.output, /third/u);

      const ended = await terminal.waitForProcess(
        result.backgroundProcessId,
        5_000,
      );
      assert.equal(ended?.status, "exited");
      assert.equal(ended?.exitCode, 3);
      assert.equal(
        terminal.readProcessOutput(result.backgroundProcessId),
        "first\nsecond\nthird\n",
        "nothing is lost or repeated at the hand-over",
      );
      terminal.disposeAll();
    });
  },
);

test(
  "stopping a kept command ends everything it started",
  POSIX_ONLY,
  async () => {
    await withFolder(async (folder) => {
      const terminal = manager();
      const command = `sh -c 'echo $$ > child.pid; trap "" TERM; while :; do echo tick; sleep 0.05; done' & wait`;
      const result = await runner.run(folder, command, {
        onTimeLimit: async (process) =>
          (
            await terminal.startProcess("ws_abcdef123456", command, {
              spawn: () => Promise.resolve(process),
            })
          ).id,
        timeoutMs: 400,
      });
      const child = Number(readFileSync(join(folder, "child.pid"), "utf8"));
      assert.equal(alive(child), true);
      terminal.stopProcess(result.backgroundProcessId!);
      for (let i = 0; i < 40 && alive(child); i += 1) await sleep(50);
      assert.equal(alive(child), false);
      terminal.disposeAll();
    });
  },
);

test(
  "a kept command that never ends is stopped, and a full list means it is stopped at once",
  POSIX_ONLY,
  async () => {
    await withFolder(async (folder) => {
      const terminal = manager();
      const command = "while :; do echo tick; sleep 0.05; done";
      const keep = async (
        process: Parameters<
          NonNullable<Parameters<typeof runner.run>[2]["onTimeLimit"]>
        >[0],
      ) => {
        try {
          return (
            await terminal.startProcess("ws_abcdef123456", command, {
              maxLifetimeMs: 400,
              spawn: () => Promise.resolve(process),
            })
          ).id;
        } catch {
          return undefined;
        }
      };
      const kept = await runner.run(folder, command, {
        onTimeLimit: keep,
        timeoutMs: 200,
      });
      assert.ok(kept.backgroundProcessId);
      const refused = await runner.run(folder, command, {
        onTimeLimit: keep,
        timeoutMs: 100,
      });
      assert.equal(refused.backgroundProcessId, undefined);
      assert.equal(refused.timeoutReason, "wall");
      const ended = await terminal.waitForProcess(
        kept.backgroundProcessId,
        3_000,
      );
      assert.equal(ended?.status, "stopped");
      assert.match(
        terminal.readProcessOutput(kept.backgroundProcessId),
        /background time limit/u,
      );
      terminal.disposeAll();
    });
  },
);

test("Stop and silent commands are never kept", POSIX_ONLY, async () => {
  await withFolder(async (folder) => {
    writeFileSync(join(folder, "keep"), "");
    const onTimeLimit = () => assert.fail("must not be offered");
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    const stopped = await runner.run(folder, "echo hi; sleep 5", {
      onTimeLimit,
      signal: stop.signal,
      timeoutMs: 3_000,
    });
    assert.equal(stopped.timeoutReason, "aborted");
    const silent = await runner.run(folder, "sleep 5", {
      idleTimeoutMs: 100,
      onTimeLimit,
      timeoutMs: 3_000,
    });
    assert.equal(silent.timeoutReason, "idle");
  });
});

test("an unfinished check never counts as a pass", () => {
  const verdict = evaluateVerificationOutputV1(
    "code.test",
    "error",
    "Not finished after 120 seconds, so there is no result yet.\n✔ 40 tests passed\n# pass 40\n# fail 0",
  );
  assert.equal(verdict.passed, false);
});
