import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { replaceHostFile } from "../src/main/code-host-workspace.js";
import type { CodeSandboxV1 } from "../src/main/code-sandbox.js";
import { codeTools } from "../src/main/code-tools.js";
import {
  CodeWorkspaces,
  type CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import {
  buildHostCommandEnv,
  createHostCommandRunner,
  DEFAULT_IDLE_TIMEOUT_MS,
  isBufferedVerifyCommand,
  resolveHostIdleTimeoutMs,
} from "../src/main/host-command-runner.js";

const quotedNode = JSON.stringify(process.execPath);

test("buildHostCommandEnv injects non-interactive defaults while preserving secret scrubbing", () => {
  const env = buildHostCommandEnv({
    ANTHROPIC_API_KEY: "dummy-a",
    AWS_SECRET_ACCESS_KEY: "dummy-aws",
    HOME: "/Users/owner",
    NODE_OPTIONS: "--inspect",
    OPENAI_API_KEY: "dummy-o",
    PATH: "/opt/homebrew/bin:/usr/bin",
    TEYRIN_SECRET: "dummy-t",
  });

  assert.equal(env["TEYRIN_AGENT"], "1");
  assert.equal(env["CI"], "true");
  assert.equal(env["PLAYWRIGHT_HTML_OPEN"], "never");
  assert.equal(env["PAGER"], "cat");
  assert.equal(env["GIT_PAGER"], "cat");
  assert.equal(env["GIT_TERMINAL_PROMPT"], "0");
  assert.equal(env["NO_COLOR"], "1");
  assert.equal(env["PATH"], "/opt/homebrew/bin:/usr/bin");
  assert.equal(env["HOME"], "/Users/owner");

  for (const scrubbed of [
    "ANTHROPIC_API_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "NODE_OPTIONS",
    "OPENAI_API_KEY",
    "TEYRIN_SECRET",
  ]) {
    assert.equal(env[scrubbed], undefined, `${scrubbed} must be scrubbed`);
  }
  assert.equal(DEFAULT_IDLE_TIMEOUT_MS, 75_000);
});

test("host command idle-output watchdog stops silent hung process with actionable message", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-watchdog-idle-"));
  try {
    const runner = createHostCommandRunner({ sigtermGraceMs: 250 });
    const started = Date.now();
    const res = await runner.run(
      dir,
      `${quotedNode} -e "setTimeout(()=>{}, 30000)"`,
      {
        idleTimeoutMs: 350,
        timeoutMs: 20_000,
      },
    );
    const elapsed = Date.now() - started;

    assert.equal(res.timedOut, true);
    assert.equal(res.exitCode, 124);
    assert.ok(elapsed < 5_000, `expected quick idle stop, took ${elapsed}ms`);
    assert.match(res.output, /produced no output for /iu);
    assert.match(res.output, /dev server|watcher|hung browser test/iu);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("host command idle-output watchdog resets on output and lets active commands finish", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-watchdog-active-"));
  try {
    const runner = createHostCommandRunner();
    const res = await runner.run(
      dir,
      `${quotedNode} -e "let n=0; const t=setInterval(()=>{ console.log('tick '+(++n)); if(n>=5){ clearInterval(t); } }, 250);"`,
      {
        idleTimeoutMs: 900,
        timeoutMs: 10_000,
      },
    );

    assert.equal(res.timedOut, false);
    assert.equal(res.exitCode, 0);
    assert.match(res.output, /tick 5/u);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("host command escalates SIGTERM to SIGKILL and ignores stdin so interactive reads do not hang", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-watchdog-term-"));
  try {
    const runner = createHostCommandRunner({ sigtermGraceMs: 250 });

    // Stdin is ignored (immediate EOF), so a process reading stdin finishes immediately.
    const stdinRead = await runner.run(
      dir,
      `${quotedNode} -e "process.stdin.on('end', () => console.log('eof')); process.stdin.resume();"`,
      { idleTimeoutMs: 5_000, timeoutMs: 10_000 },
    );
    assert.equal(stdinRead.exitCode, 0);
    assert.match(stdinRead.output, /eof/u);

    // Process trapping SIGTERM is still killed via SIGKILL after grace period.
    const started = Date.now();
    const stubborn = await runner.run(
      dir,
      `${quotedNode} -e "process.on('SIGTERM', () => {}); setTimeout(() => {}, 30000);"`,
      { idleTimeoutMs: 250, timeoutMs: 10_000 },
    );
    const elapsed = Date.now() - started;
    assert.equal(stubborn.timedOut, true);
    assert.equal(stubborn.exitCode, 124);
    assert.ok(
      elapsed < 5_000,
      `expected SIGKILL escalation, took ${elapsed}ms`,
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("host command post-exit settle guard prevents orphaned pipe holders from hanging run()", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-watchdog-orphan-"));
  const pidFile = join(
    tmpdir(),
    `teyrin-watchdog-orphan-${process.pid}-${Date.now()}.pid`,
  );
  const { readFileSync, writeFileSync } = await import("node:fs");
  writeFileSync(
    join(dir, "orphan.cjs"),
    [
      "const fs = require('node:fs');",
      "const os = require('node:os');",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      "try { process.chdir(os.tmpdir()); } catch {}",
      "setTimeout(() => {}, 30000);",
    ].join("\n"),
    "utf8",
  );
  try {
    const runner = createHostCommandRunner({
      postExitSettleMs: 300,
      sigtermGraceMs: 200,
    });
    const started = Date.now();
    const res = await runner.run(
      dir,
      `(${quotedNode} ./orphan.cjs &) && echo parent-done`,
      {
        idleTimeoutMs: 10_000,
        timeoutMs: 15_000,
      },
    );
    const elapsed = Date.now() - started;

    assert.equal(res.timedOut, false);
    assert.equal(res.exitCode, 0);
    assert.match(res.output, /parent-done/u);
    assert.ok(
      elapsed < 5_000,
      `post-exit guard should settle quickly, took ${elapsed}ms`,
    );
  } finally {
    try {
      const orphanPid = Number.parseInt(
        readFileSync(pidFile, "utf8").trim(),
        10,
      );
      if (Number.isInteger(orphanPid) && orphanPid > 0) {
        process.kill(orphanPid, "SIGKILL");
      }
    } catch {
      // Already terminated by the runner's tree signal.
    }
    rmSync(pidFile, { force: true });
    rmSync(dir, {
      force: true,
      maxRetries: 15,
      recursive: true,
      retryDelay: 100,
    });
  }
});

test("host command terminates detached child HTTP servers on idle timeout and strips FORCE_COLOR when NO_COLOR is set", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "teyrin-watchdog-detached-"));
  const { createServer } = await import("node:net");
  const { readFileSync, writeFileSync } = await import("node:fs");
  const portFile = join(dir, "port.txt");
  const pidFile = join(dir, "pid.txt");
  const serverScriptPath = join(dir, "server.cjs");
  const parentScriptPath = join(dir, "parent.cjs");
  try {
    const runner = createHostCommandRunner({
      env: () => ({ ...process.env, FORCE_COLOR: "1" }),
      sigtermGraceMs: 250,
    });
    const envCheck = await runner.run(
      dir,
      `${quotedNode} -e "console.log('FC='+(process.env.FORCE_COLOR??'unset')+',NC='+(process.env.NO_COLOR??'unset'))"`,
      { idleTimeoutMs: 5_000, timeoutMs: 10_000 },
    );
    assert.equal(envCheck.exitCode, 0);
    assert.match(envCheck.output, /FC=unset,NC=1/u);

    writeFileSync(
      serverScriptPath,
      [
        "const http = require('node:http');",
        "const fs = require('node:fs');",
        "const s = http.createServer((_, r) => r.end('ok'));",
        `s.listen(0, '127.0.0.1', () => {`,
        `  fs.writeFileSync(${JSON.stringify(portFile)}, String(s.address().port));`,
        "  console.log('SERVER_READY');",
        "});",
        "setTimeout(() => {}, 60000);",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      parentScriptPath,
      [
        "const { spawn } = require('node:child_process');",
        "const fs = require('node:fs');",
        `const child = spawn(process.execPath, [${JSON.stringify(serverScriptPath)}], { detached: true, stdio: 'pipe' });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        "child.stdout.on('data', (d) => process.stdout.write(d));",
        "setTimeout(() => {}, 60000);",
      ].join("\n"),
      "utf8",
    );
    const res = await runner.run(
      dir,
      `${quotedNode} ${JSON.stringify(parentScriptPath)}`,
      { idleTimeoutMs: 600, timeoutMs: 10_000 },
    );
    assert.equal(res.timedOut, true);
    assert.match(res.output, /SERVER_READY/u);
    const port = Number.parseInt(readFileSync(portFile, "utf8").trim(), 10);
    const detachedPid = Number.parseInt(
      readFileSync(pidFile, "utf8").trim(),
      10,
    );
    assert.ok(port > 0 && detachedPid > 0);
    let alive = true;
    for (let i = 0; i < 20; i++) {
      try {
        process.kill(detachedPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(
      alive,
      false,
      `detached server PID ${detachedPid} survived idle timeout`,
    );
    // Port must be immediately bindable again.
    await new Promise<void>((resolve, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
    });
  } finally {
    try {
      const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      if (pid > 1) process.kill(pid, "SIGKILL");
    } catch {
      // Already dead.
    }
    rmSync(dir, { force: true, recursive: true });
  }
});

test("code.edit allows full-file overwrite on existing files and host edits skip Seatbelt sync + sandbox diagnostics", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-host-edit-nosync-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src", "adapter.ts"),
      "export const version = 1;\nexport const mode = 'old';\n",
      "utf8",
    );

    let importCalls = 0;
    let diagCalls = 0;
    const spySandbox: CodeSandboxV1 = {
      importFolder: async () => {
        importCalls += 1;
      },
      removeWorkspace: async () => {},
      run: async () => ({
        exitCode: 0,
        output: "",
        timedOut: false,
        truncated: false,
      }),
      workspacePath: () => dir,
    };

    let saved: readonly CodeWorkspaceV1[] = [];
    const workspaces = new CodeWorkspaces(
      spySandbox,
      { load: () => saved, save: (next) => (saved = next) },
      {
        cloneBare: async () => {
          throw new Error("unused");
        },
        pushBundle: async () => "",
      },
    );
    const ws = await workspaces.openFolder(dir, { mode: "direct" });
    assert.equal(workspaces.executionTarget(ws.id), "host");

    const tools = codeTools({
      activeWorkspaceId: ws.id,
      gate: { run: async () => ({ status: "declined" }) },
      maxResultBytes: 16_000,
      restrictToActiveWorkspace: true,
      runDiagnostics: async () => {
        diagCalls += 1;
        return {
          durationMs: 1,
          errors: [],
          runnersUsed: ["tsc"],
          summary: "",
          timedOut: false,
          warnings: [],
        };
      },
      workspaces,
    });
    const byName = (name: string) =>
      tools.find((entry) => entry.name === name)!;

    // 1. code.edit full-file overwrite succeeds on an existing file even when restrictToActiveWorkspace is true
    const overwrite = await byName("code.edit").execute(
      {
        content: "export const version = 2;\nexport const mode = 'new';\n",
        path: "src/adapter.ts",
        summary: "Rewrite adapter cleanly",
      },
      undefined,
    );
    assert.equal(overwrite.status, "success");
    assert.equal(
      readFileSync(join(dir, "src", "adapter.ts"), "utf8"),
      "export const version = 2;\nexport const mode = 'new';\n",
    );

    // 2. code.replace and code.move on a host workspace also skip sandbox sync + diagnostics
    const rep = await byName("code.replace").execute(
      {
        new_string: "export const version = 3;",
        old_string: "export const version = 2;",
        path: "src/adapter.ts",
      },
      undefined,
    );
    assert.equal(rep.status, "success");
    assert.match(rep.content, /1 \| export const version = 3;/u);

    const moved = await byName("code.move").execute(
      { from: "src/adapter.ts", to: "src/sqlite-adapter.ts" },
      undefined,
    );
    assert.equal(moved.status, "success");

    assert.equal(
      importCalls,
      0,
      "host edits must NEVER copy the repo into Seatbelt sandbox",
    );
    assert.equal(
      diagCalls,
      0,
      "host edits must NEVER run sandbox post-edit diagnostics",
    );

    // 3. code.test and code.run cap timeout_seconds at 600s
    const testSchema = byName("code.test").definition.inputSchema[
      "properties"
    ] as Record<string, { maximum?: number }>;
    const runSchema = byName("code.run").definition.inputSchema[
      "properties"
    ] as Record<string, { maximum?: number }>;
    assert.equal(testSchema["timeout_seconds"]?.maximum, 600);
    assert.equal(runSchema["timeout_seconds"]?.maximum, 600);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("replaceHostFile returns a compact numbered context snippet around edited hunks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-replace-snippet-"));
  try {
    const lines = Array.from(
      { length: 20 },
      (_, i) => `const line${i + 1} = ${i + 1};`,
    );
    writeFileSync(join(dir, "demo.ts"), `${lines.join("\n")}\n`, "utf8");

    const single = await replaceHostFile(dir, "demo.ts", [
      { newString: "const line10 = 100;", oldString: "const line10 = 10;" },
    ]);
    assert.match(single, /^Updated demo\.ts \(1 edit, lines 10\)\./u);
    // 3 lines before (7..9), edited line (10), 3 lines after (11..13)
    assert.match(single, / 7 \| const line7 = 7;/u);
    assert.match(single, / 9 \| const line9 = 9;/u);
    assert.match(single, /10 \| const line10 = 100;/u);
    assert.match(single, /11 \| const line11 = 11;/u);
    assert.match(single, /13 \| const line13 = 13;/u);
    assert.equal(single.includes("const line6 = 6;"), false);
    assert.equal(single.includes("const line14 = 14;"), false);

    // Long replacement (>15 lines) is capped cleanly with an omission marker
    const bigBlock = Array.from(
      { length: 25 },
      (_, i) => `const added${i + 1} = ${i + 1};`,
    ).join("\n");
    const longEdit = await replaceHostFile(dir, "demo.ts", [
      { newString: bigBlock, oldString: "const line10 = 100;" },
    ]);
    assert.match(longEdit, /\.\.\. \(\d+ lines omitted\)/u);
    assert.match(longEdit, /const added1 = 1;/u);
    assert.match(longEdit, /const added25 = 25;/u);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

function readPidFile(pidFile: string): number | undefined {
  if (!existsSync(pidFile)) return undefined;
  const raw = readFileSync(pidFile, "utf8").trim();
  if (!/^\d+$/u.test(raw)) return undefined;
  const pid = Number(raw);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

async function waitForPidFile(
  pidFile: string,
  timeoutMs = 5_000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pid = readPidFile(pidFile);
    if (pid !== undefined) return pid;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for child PID file: ${pidFile}`);
}

function assertProcessDeadImmediately(pid: number, label: string): void {
  let alive = false;
  let errorCode: string | undefined;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (error) {
    errorCode = (error as NodeJS.ErrnoException).code;
  }
  assert.equal(
    alive,
    false,
    `${label}: child PID ${pid} must already be dead when run() returns`,
  );
  assert.equal(
    errorCode,
    "ESRCH",
    `${label}: expected ESRCH for child PID ${pid}, got ${errorCode}`,
  );
}

test("macOS/POSIX process-group shutdown kills SIGTERM-ignoring children before run() resolves across Stop, idle timeout, and wall timeout (both inherited and closed pipes)", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group shutdown test applies to macOS/Linux");
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), "teyrin-pgroup-shutdown-"));
  const spawnedPids: number[] = [];
  try {
    const childScript = join(dir, "stubborn-child.mjs");
    writeFileSync(
      childScript,
      [
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        'writeFileSync(process.argv[2], String(process.pid), "utf8");',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
      "utf8",
    );

    const parentScript = join(dir, "exiting-parent.mjs");
    writeFileSync(
      parentScript,
      [
        'import { spawn } from "node:child_process";',
        'import { existsSync, readFileSync } from "node:fs";',
        "const [childPath, pidFile, pipeMode] = process.argv.slice(2);",
        'const stdio = pipeMode === "inherited" ? "inherit" : "ignore";',
        "const worker = spawn(process.execPath, [childPath, pidFile], {",
        "  detached: false,",
        "  stdio,",
        "});",
        'process.on("SIGTERM", () => {',
        "  process.exit(0);",
        "});",
        "const poll = setInterval(() => {",
        "  if (existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().length > 0) {",
        "    clearInterval(poll);",
        '    process.stdout.write("ready\\n");',
        "  }",
        "}, 10);",
        "setInterval(() => {}, 1000);",
        "void worker.pid;",
        "",
      ].join("\n"),
      "utf8",
    );

    const runner = createHostCommandRunner({ sigtermGraceMs: 120 });

    const modes = ["stop", "idle", "wall"] as const;
    const pipeModes = ["inherited", "independent"] as const;

    for (const stopMode of modes) {
      for (const pipeMode of pipeModes) {
        const label = `${stopMode}/${pipeMode}`;
        const pidFile = join(dir, `child-${stopMode}-${pipeMode}.pid`);
        const cmd = `${quotedNode} ${JSON.stringify(parentScript)} ${JSON.stringify(childScript)} ${JSON.stringify(pidFile)} ${pipeMode}`;

        if (stopMode === "stop") {
          const controller = new AbortController();
          const runPromise = runner.run(dir, cmd, {
            idleTimeoutMs: 15_000,
            signal: controller.signal,
            timeoutMs: 15_000,
          });
          const childPid = await waitForPidFile(pidFile);
          spawnedPids.push(childPid);

          const started = Date.now();
          controller.abort();
          const res = await runPromise;
          const elapsed = Date.now() - started;

          assertProcessDeadImmediately(childPid, label);
          assert.equal(res.timedOut, false, label);
          assert.ok(
            elapsed < 4_000,
            `${label}: expected prompt shutdown, took ${elapsed}ms`,
          );
        } else if (stopMode === "idle") {
          const started = Date.now();
          const res = await runner.run(dir, cmd, {
            idleTimeoutMs: 220,
            timeoutMs: 15_000,
          });
          const elapsed = Date.now() - started;
          const childPid = readPidFile(pidFile);
          assert.ok(
            childPid !== undefined,
            `${label}: child should have written its PID before idle stop`,
          );
          spawnedPids.push(childPid);

          assertProcessDeadImmediately(childPid, label);
          assert.equal(res.timedOut, true, label);
          assert.equal(res.exitCode, 124, label);
          assert.ok(
            elapsed < 4_000,
            `${label}: expected prompt idle shutdown, took ${elapsed}ms`,
          );
        } else {
          const started = Date.now();
          const res = await runner.run(dir, cmd, {
            idleTimeoutMs: 0,
            timeoutMs: 500,
          });
          const elapsed = Date.now() - started;
          const childPid = readPidFile(pidFile);
          assert.ok(
            childPid !== undefined,
            `${label}: child should have written its PID before wall timeout`,
          );
          spawnedPids.push(childPid);

          assertProcessDeadImmediately(childPid, label);
          assert.equal(res.timedOut, true, label);
          assert.equal(res.exitCode, 124, label);
          assert.ok(
            elapsed < 4_000,
            `${label}: expected prompt wall shutdown, took ${elapsed}ms`,
          );
        }
      }
    }

    // Normal clean exits stay fast (no group-shutdown delay)
    const fastStart = Date.now();
    const clean = await runner.run(dir, "echo fast-clean", {
      idleTimeoutMs: 5_000,
      timeoutMs: 5_000,
    });
    const fastElapsed = Date.now() - fastStart;
    assert.equal(clean.exitCode, 0);
    assert.equal(clean.timedOut, false);
    assert.match(clean.output, /fast-clean/u);
    assert.ok(
      fastElapsed < 1_500,
      `normal clean exit should stay fast, took ${fastElapsed}ms`,
    );
  } finally {
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already dead.
      }
    }
    rmSync(dir, { force: true, recursive: true });
  }
});

test("resolveHostIdleTimeoutMs honours explicit timeout_seconds and buffered verify commands while keeping 75s default for servers and arbitrary commands", () => {
  // Explicit timeout_seconds > 75s raises idle ceiling to full timeoutMs.
  assert.equal(
    resolveHostIdleTimeoutMs("sleep 100", 600_000, { explicitTimeout: true }),
    600_000,
  );
  // Explicit idleTimeoutMs always wins.
  assert.equal(
    resolveHostIdleTimeoutMs("corepack pnpm run test:e2e", 600_000, {
      explicitTimeout: true,
      idleTimeoutMs: 42_000,
    }),
    42_000,
  );
  // Recognised buffered test/build commands get full timeoutMs even without explicit timeout_seconds.
  for (const cmd of [
    "corepack pnpm run test:e2e 2>&1 | tail -90",
    "corepack pnpm exec vitest run packages/scheduler/test 2>&1 | tail -70",
    "lsof -ti tcp:4173 | xargs kill -9 2>/dev/null; corepack pnpm exec playwright test apps/desktop/tests/e2e/p6-01-trust.spec.ts",
    "corepack pnpm run typecheck && corepack pnpm run lint && corepack pnpm run build",
  ]) {
    assert.equal(isBufferedVerifyCommand(cmd), true, cmd);
    assert.equal(resolveHostIdleTimeoutMs(cmd, 120_000), 120_000, cmd);
  }
  // Dev servers, watchers and arbitrary commands stay on the 75s default idle watchdog.
  for (const cmd of [
    "corepack pnpm --filter @app/desktop dev",
    "npm start",
    "vitest --watch",
    "playwright test --ui",
    "python3 server.py",
  ]) {
    assert.equal(isBufferedVerifyCommand(cmd), false, cmd);
    assert.equal(
      resolveHostIdleTimeoutMs(cmd, 120_000),
      DEFAULT_IDLE_TIMEOUT_MS,
      cmd,
    );
  }
});

test("host command runner lets silent buffered verify command complete past short default idle watchdog", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-watchdog-verify-"));
  try {
    const runner = createHostCommandRunner({
      defaultIdleTimeoutMs: 250,
      sigtermGraceMs: 250,
    });
    const res = await runner.run(
      dir,
      `# vitest run\n${quotedNode} -e "setTimeout(()=>console.log('verify-ok'), 450)"`,
      { timeoutMs: 5_000 },
    );
    assert.equal(res.timedOut, false);
    assert.equal(res.exitCode, 0);
    assert.match(res.output, /verify-ok/u);

    // Non-verify silent command still stops at the short default idle watchdog.
    const hung = await runner.run(
      dir,
      `${quotedNode} -e "setTimeout(()=>console.log('late'), 2000)"`,
      { timeoutMs: 5_000 },
    );
    assert.equal(hung.timedOut, true);
    assert.equal(hung.exitCode, 124);
    assert.match(hung.output, /produced no output for /iu);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("code.run and code.test cap silent idleTimeoutMs at 180s while keeping full timeoutMs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-watchdog-codetools-"));
  try {
    const seen: Array<{
      readonly command: string;
      readonly idleTimeoutMs?: number;
      readonly timeoutMs: number;
    }> = [];
    const workspace: CodeWorkspaceV1 = {
      createdAt: "2026-12-19T00:00:00.000Z",
      execution: "host",
      hostPath: dir,
      id: "ws-host-test",
      kind: "folder",
      label: "host-test",
      mode: "direct",
      name: "host-test",
      source: { hostPath: dir, kind: "folder" },
      status: "ready",
      updatedAt: "2026-12-19T00:00:00.000Z",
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
      ) => {
        seen.push({
          command,
          ...(options?.idleTimeoutMs !== undefined
            ? { idleTimeoutMs: options.idleTimeoutMs }
            : {}),
          timeoutMs,
        });
        return { exitCode: 0, output: "ok", timedOut: false, truncated: false };
      },
      testCommand: async () => "pnpm test",
    } as unknown as CodeWorkspaces;
    const tools = codeTools({
      activeWorkspaceId: "ws-host-test",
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
    const runTool = tools.find((t) => t.name === "code.run")!;
    const testTool = tools.find((t) => t.name === "code.test")!;

    const r1 = await runTool.execute(
      { command: "echo a", timeout_seconds: 300, workspace_id: "ws-host-test" },
      undefined,
      { toolCallId: "tc-1" },
    );
    assert.equal(r1.status, "success", r1.content);
    const r2 = await runTool.execute(
      { command: "echo b", workspace_id: "ws-host-test" },
      undefined,
      { toolCallId: "tc-2" },
    );
    assert.equal(r2.status, "success", r2.content);
    const r3 = await testTool.execute(
      { command: "pnpm test", workspace_id: "ws-host-test" },
      undefined,
      { toolCallId: "tc-3" },
    );
    assert.equal(r3.status, "success", r3.content);

    assert.equal(seen[0]?.timeoutMs, 300_000);
    assert.equal(seen[0]?.idleTimeoutMs, 180_000);
    assert.equal(seen[1]?.timeoutMs, 120_000);
    assert.equal(seen[1]?.idleTimeoutMs, undefined);
    assert.equal(seen[2]?.timeoutMs, 120_000);
    assert.equal(seen[2]?.idleTimeoutMs, 120_000);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("serve.test.ts is recognised as buffered verify command while real servers stay non-buffered", () => {
  assert.equal(isBufferedVerifyCommand("pnpm test serve.test.ts"), true);
  assert.equal(
    isBufferedVerifyCommand("vitest run src/http/serve.test.ts"),
    true,
  );
  assert.equal(isBufferedVerifyCommand("npx serve dist"), false);
  assert.equal(isBufferedVerifyCommand("pnpm dev"), false);
  assert.equal(isBufferedVerifyCommand("npm start"), false);
  assert.equal(isBufferedVerifyCommand("vitest --watch"), false);
});

test("explicitTimeout and explicitTimeoutMs override the default 75s idle watchdog", async () => {
  assert.equal(
    resolveHostIdleTimeoutMs("node script.js", 240_000, {
      defaultIdleTimeoutMs: 75_000,
      explicitTimeout: true,
    }),
    240_000,
  );
  const dir = mkdtempSync(join(tmpdir(), "teyrin-watchdog-explicit-"));
  try {
    const runner = createHostCommandRunner({ defaultIdleTimeoutMs: 120 });
    const res = await runner.run(
      dir,
      `${quotedNode} -e "setTimeout(() => console.log('done-silent'), 320)"`,
      {
        explicitTimeoutMs: 3_000,
        timeoutMs: 1_000,
      },
    );
    assert.equal(res.timedOut, false);
    assert.equal(res.exitCode, 0);
    assert.match(res.output, /done-silent/u);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
