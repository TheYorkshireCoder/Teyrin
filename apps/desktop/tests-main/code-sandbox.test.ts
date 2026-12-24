import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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

import {
  assertExportRelativePath,
  assertWorkspaceId,
  buildImportExcludes,
  buildSafeHostEnv,
  createCodeSandbox,
  decodeWslOutput,
  didCommandTimeOut,
  formatHumanBytes,
  formatOversizedImportError,
  IMPORT_EXCLUDES,
  inspectLargestTopLevelItems,
  MAX_GITIGNORE_EXCLUDES,
  MAX_IMPORT_BYTES,
  OutputCapture,
  parseGitignoreExcludes,
  readGitignoreExcludes,
  SANDBOX_PATH_PREFIX,
  sandboxEnvExportLine,
  selectTopLevelImportEntries,
  spawnBoundedSandboxCommand,
  wrapChildProcess,
  WslCodeSandbox,
  type CodeImportProgressV1,
} from "../src/main/code-sandbox.js";
import { CodeTerminalManager } from "../src/main/code-terminal.js";
import { inspectToolchains } from "../src/main/code-toolchains.js";

test("assertWorkspaceId validates canonical ws_<12hex> ids", () => {
  assert.equal(assertWorkspaceId("ws_0123456789ab"), "ws_0123456789ab");
  for (const bad of [
    "",
    "ws_123",
    "ws_0123456789AB",
    "../ws_0123456789ab",
    "ws_0123456789ab;rm -rf /",
  ]) {
    assert.throws(() => assertWorkspaceId(bad), TypeError);
  }
});

test("assertExportRelativePath normalizes safe paths and rejects traversal, .git, and flags", () => {
  assert.equal(assertExportRelativePath("./src\\app.ts"), "src/app.ts");
  assert.equal(assertExportRelativePath("././README.md"), "README.md");
  for (const bad of [
    "",
    "/",
    "/etc/passwd",
    "../outside.txt",
    "src/../../etc/passwd",
    ".git",
    ".git/config",
    ".GIT/config",
    ".Git/HEAD",
    ".git./config",
    ".git /HEAD",
    "nested/.git/HEAD",
    "nested/.GIT/config",
    "git~1/config",
    "-rf",
    "--checkpoint=1",
    "src//app.ts",
    "a\nb.ts",
    "a\0b.ts",
  ]) {
    assert.throws(() => assertExportRelativePath(bad), TypeError, bad);
  }
});

test("sandboxEnvExportLine augments PATH with local, nvm, cargo, and system bins", () => {
  const userLine = sandboxEnvExportLine(false);
  assert.match(userLine, /HOME=\/home\/teyrin-code/u);
  assert.match(userLine, /GIT_TERMINAL_PROMPT=0/u);
  assert.ok(userLine.includes(SANDBOX_PATH_PREFIX));
  assert.ok(userLine.includes("/home/teyrin-code/.local/bin"));
  assert.ok(userLine.includes("/home/teyrin-code/.nvm/current/bin"));
  assert.ok(userLine.includes("/home/teyrin-code/.cargo/bin"));
  assert.ok(userLine.includes("/usr/local/bin:/usr/bin:/bin:$PATH"));

  const rootLine = sandboxEnvExportLine(true);
  assert.match(rootLine, /HOME=\/root/u);
  assert.ok(rootLine.includes("/usr/local/sbin:/usr/sbin:/sbin:$PATH"));
});

test("buildSafeHostEnv strips WSLENV and secret environment variables", () => {
  const safe = buildSafeHostEnv({
    ANTHROPIC_API_KEY: "sk-ant-secret",
    GITHUB_TOKEN: "ghp_secret",
    OPENAI_API_KEY: "sk-secret",
    SystemRoot: "C:\\Windows",
    USERPROFILE: "C:\\Users\\owner",
    WSLENV: "OPENAI_API_KEY/u",
  });
  assert.equal(safe.SystemRoot, "C:\\Windows");
  assert.equal(safe.USERPROFILE, "C:\\Users\\owner");
  assert.equal(safe.WSLENV, undefined);
  assert.equal(safe.OPENAI_API_KEY, undefined);
  assert.equal(safe.GITHUB_TOKEN, undefined);
  assert.equal(safe.ANTHROPIC_API_KEY, undefined);
});

test("IMPORT_EXCLUDES skips build caches, release artifacts, and dependencies with 2 GB import cap", () => {
  assert.equal(MAX_IMPORT_BYTES, 2 * 1024 * 1024 * 1024);
  for (const dir of [
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".uv-cache",
    ".next",
    "dist",
    "build",
    "target",
    ".turbo",
    "release",
    "release-artifacts",
    "artifacts",
    "tmp",
    "test-results",
    "coverage",
    ".cache",
    ".parcel-cache",
    ".nuxt",
    ".svelte-kit",
    ".gradle",
    ".pnpm-store",
    "out",
    "bin",
    "obj",
    ".teyrin-worktrees",
    "*.tsbuildinfo",
    "*.log",
  ]) {
    assert.ok(IMPORT_EXCLUDES.includes(dir), dir);
  }
});

test("parseGitignoreExcludes extracts safe patterns, skips comments/negations/.git, and caps at 100", () => {
  const sample = [
    "# comment line",
    "",
    "  /downloads/  ",
    "models/",
    "node_modules.*",
    "!keep-me/",
    ".git",
    ".git/",
    ".GIT/hooks",
    "*",
    "**",
    "**/*",
    "../outside",
    "--checkpoint=1",
    "dist/",
    "data/raw/",
    "data/raw/",
  ].join("\n");
  const parsed = parseGitignoreExcludes(sample);
  assert.deepEqual(parsed, [
    "downloads",
    "models",
    "node_modules.*",
    "data/raw",
  ]);

  const manyLines = Array.from({ length: 150 }, (_, i) => `ignored_${i}/`).join(
    "\n",
  );
  const capped = parseGitignoreExcludes(manyLines);
  assert.equal(capped.length, MAX_GITIGNORE_EXCLUDES);
  assert.equal(capped[0], "ignored_0");
  assert.equal(capped.at(-1), "ignored_99");
});

test("readGitignoreExcludes, inspectLargestTopLevelItems, and formatOversizedImportError produce actionable diagnostics", () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-sandbox-size-"));
  try {
    writeFileSync(
      join(dir, ".gitignore"),
      "# ignore models\nmodels/\n*.bin\n!important.txt\n.git\n",
      "utf8",
    );
    mkdirSync(join(dir, "models"), { recursive: true });
    writeFileSync(join(dir, "models", "weights.pt"), Buffer.alloc(10_000));
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "dep.js"), Buffer.alloc(10_000));
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "assets", "hero.png"), Buffer.alloc(8_192));
    mkdirSync(join(dir, "videos"), { recursive: true });
    writeFileSync(join(dir, "videos", "demo.mp4"), Buffer.alloc(4_096));
    writeFileSync(join(dir, "README.md"), "hello", "utf8");

    const gitignoreExcludes = readGitignoreExcludes(dir);
    assert.deepEqual(gitignoreExcludes, ["models", "*.bin"]);
    const allExcludes = buildImportExcludes(dir);
    assert.ok(allExcludes.includes("models"));
    assert.ok(allExcludes.includes("node_modules"));

    const largest = inspectLargestTopLevelItems(dir, { excludes: allExcludes });
    assert.deepEqual(
      largest.map((item) => item.name),
      ["assets", "videos", ".gitignore"],
    );

    const errorMessage = formatOversizedImportError(dir, allExcludes);
    assert.match(
      errorMessage,
      /^That folder is larger than 2 GB even without build and ignored folders \(largest items: assets 8 KB, videos 4 KB/u,
    );
    assert.equal(errorMessage.includes("models"), false);
    assert.equal(errorMessage.includes("node_modules"), false);
    assert.match(
      errorMessage,
      /Open a smaller subfolder or add large folders to \.gitignore\./u,
    );

    assert.equal(formatHumanBytes(1.4 * 1024 * 1024 * 1024), "1.4 GB");
    assert.equal(formatHumanBytes(900 * 1024 * 1024), "900 MB");
    assert.equal(formatHumanBytes(2.5 * 1024 * 1024), "2.5 MB");
    assert.equal(formatHumanBytes(4_096), "4 KB");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("selectTopLevelImportEntries skips excluded top-level folders, keeps .git, and handles empty or >200 folders", () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-top-entries-"));
  try {
    mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    mkdirSync(join(dir, ".toolchain"), { recursive: true });
    mkdirSync(join(dir, ".pytest_cache"), { recursive: true });
    writeFileSync(join(dir, "README.md"), "# hi\n", "utf8");
    writeFileSync(join(dir, "-weird-name.txt"), "safe\n", "utf8");

    const entries = selectTopLevelImportEntries(dir, [
      ...IMPORT_EXCLUDES,
      ".toolchain",
    ]);
    assert.ok(entries.includes("./.git"));
    assert.ok(entries.includes("./src"));
    assert.ok(entries.includes("./README.md"));
    assert.ok(entries.includes("./-weird-name.txt"));
    assert.equal(entries.includes("./node_modules"), false);
    assert.equal(entries.includes("./.toolchain"), false);
    assert.equal(entries.includes("./.pytest_cache"), false);

    // Empty / all-excluded directory returns [].
    const emptyDir = mkdtempSync(join(tmpdir(), "teyrin-top-empty-"));
    try {
      mkdirSync(join(emptyDir, "node_modules"), { recursive: true });
      assert.deepEqual(
        selectTopLevelImportEntries(emptyDir, IMPORT_EXCLUDES),
        [],
      );
    } finally {
      rmSync(emptyDir, { force: true, recursive: true });
    }

    // >200 entries falls back cleanly to ["."].
    const hugeDir = mkdtempSync(join(tmpdir(), "teyrin-top-huge-"));
    try {
      for (let i = 0; i < 205; i += 1) {
        writeFileSync(join(hugeDir, `f_${i}.txt`), "x", "utf8");
      }
      assert.deepEqual(selectTopLevelImportEntries(hugeDir, IMPORT_EXCLUDES), [
        ".",
      ]);
    } finally {
      rmSync(hugeDir, { force: true, recursive: true });
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("wrapChildProcess streams stdout/stderr, accepts writes, and notifies onExit (including late subscribers)", async () => {
  const child = spawn(
    process.execPath,
    [
      "-e",
      [
        `process.stdout.write("ready\\n");`,
        `process.stderr.write("warn\\n");`,
        `process.stdin.setEncoding("utf8");`,
        `process.stdin.on("data", (d) => {`,
        `  process.stdout.write("echo:" + d.trim() + "\\n");`,
        `  process.exit(0);`,
        `});`,
      ].join(""),
    ],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  const handle = wrapChildProcess(child);
  assert.ok(typeof handle.pid === "number" && handle.pid > 0);

  const chunks: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
  const offData = handle.onData((chunk, stream) => {
    chunks.push({ chunk, stream });
    if (chunk.includes("ready")) {
      handle.write("hello 🚀\n");
    }
  });

  const exited = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    handle.onExit((code, signal) => resolve({ code, signal }));
  });
  offData();

  assert.equal(exited.code, 0);
  const stdoutText = chunks
    .filter((entry) => entry.stream === "stdout")
    .map((entry) => entry.chunk)
    .join("");
  const stderrText = chunks
    .filter((entry) => entry.stream === "stderr")
    .map((entry) => entry.chunk)
    .join("");
  assert.match(stdoutText, /ready/u);
  assert.match(stdoutText, /echo:hello 🚀/u);
  assert.match(stderrText, /warn/u);

  // Writing after exit is a safe no-op.
  assert.doesNotThrow(() => handle.write("after-exit\n"));

  // Late exit subscriber still receives exit notification.
  const late = await new Promise<number | null>((resolve) => {
    handle.onExit((code) => resolve(code));
  });
  assert.equal(late, 0);
});

test("wrapChildProcess kill terminates a long-running child cleanly", async () => {
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000); process.stdout.write('up\\n');"],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  const handle = wrapChildProcess(child);

  await new Promise<void>((resolve) => {
    handle.onData((chunk) => {
      if (chunk.includes("up")) resolve();
    });
  });

  const exitPromise = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    handle.onExit((code, signal) => resolve({ code, signal }));
  });

  handle.kill();
  const exited = await exitPromise;
  assert.ok(exited.code !== 0 || exited.signal !== null);
});

test("WslCodeSandbox exportFolder validates workspaceId, hostPath, and paths before invoking WSL", async () => {
  const sandbox = new WslCodeSandbox({ wslPath: "nonexistent-wsl-binary" });
  await assert.rejects(
    () => sandbox.exportFolder("bad_id", "C:\\tmp\\out"),
    TypeError,
  );
  await assert.rejects(
    () => sandbox.exportFolder("ws_0123456789ab", ""),
    TypeError,
  );
  await assert.rejects(
    () =>
      sandbox.exportFolder("ws_0123456789ab", "C:\\tmp\\out", {
        paths: ["../secret.txt"],
      }),
    TypeError,
  );
  await assert.rejects(
    () =>
      sandbox.exportFolder("ws_0123456789ab", "C:\\tmp\\out", {
        paths: [".git/config"],
      }),
    TypeError,
  );
  // Empty paths array returns cleanly without invoking WSL.
  await sandbox.exportFolder("ws_0123456789ab", "C:\\tmp\\out", { paths: [] });
});

test("OutputCapture preserves head and tail when truncated", () => {
  const capture = new OutputCapture(60);
  capture.add(Buffer.from("HEAD-1234567890-abcdefghi"));
  capture.add(Buffer.from("x".repeat(120)));
  capture.add(Buffer.from("TAIL-9876543210"));
  assert.equal(capture.truncated, true);
  assert.ok(capture.text().startsWith("HEAD-1234567890"));
  assert.ok(capture.text().endsWith("TAIL-9876543210"));
});

test("didCommandTimeOut distinguishes OOM (137 before timeout) and aborts from true timeouts", () => {
  // OOM kill after 200ms of a 60s timeout is NOT a timeout.
  assert.equal(
    didCommandTimeOut({
      aborted: false,
      commandTimeoutMs: 60_000,
      elapsedMs: 200,
      exitCode: 137,
      timerFired: false,
    }),
    false,
  );
  // Explicit user abort yielding 137 is NOT a timeout.
  assert.equal(
    didCommandTimeOut({
      aborted: true,
      commandTimeoutMs: 1_000,
      elapsedMs: 2_000,
      exitCode: 137,
      timerFired: false,
    }),
    false,
  );
  // timeout(1) exit code 124 IS a timeout.
  assert.equal(
    didCommandTimeOut({
      aborted: false,
      commandTimeoutMs: 5_000,
      elapsedMs: 5_010,
      exitCode: 124,
      timerFired: false,
    }),
    true,
  );
  // Hard JS timer firing IS a timeout.
  assert.equal(
    didCommandTimeOut({
      aborted: false,
      commandTimeoutMs: 5_000,
      elapsedMs: 15_000,
      exitCode: 1,
      timerFired: true,
    }),
    true,
  );
  // timeout --kill-after SIGKILL (137) after timeout elapsed IS a timeout.
  assert.equal(
    didCommandTimeOut({
      aborted: false,
      commandTimeoutMs: 5_000,
      elapsedMs: 10_100,
      exitCode: 137,
      timerFired: false,
    }),
    true,
  );
});

function wslAvailable(): boolean {
  if (process.platform !== "win32") return false;
  const probe = spawnSync(
    "wsl.exe",
    ["-d", "Ubuntu-24.04", "-u", "root", "--exec", "/bin/true"],
    { timeout: 30_000, windowsHide: true },
  );
  return probe.status === 0;
}

test("live WSL sandbox supports streaming onOutput, exportFolder, PTY shell, and toolchain inspection", async (context) => {
  if (!wslAvailable()) {
    context.skip("Ubuntu-24.04 WSL sandbox is not installed");
    return;
  }
  const sandbox = new WslCodeSandbox();
  const wsId = "ws_998877665544";
  const hostOut = mkdtempSync(join(tmpdir(), "teyrin-export-"));
  const terminal = new CodeTerminalManager(sandbox);
  try {
    // Prepare workspace with a file, .git, .GIT, symlink, and node_modules.
    const setup = await sandbox.runSystem(
      `mkdir -p ${sandbox.workspacePath(wsId)}/.git ${sandbox.workspacePath(wsId)}/.GIT ${sandbox.workspacePath(wsId)}/node_modules/pkg && printf 'hello-export\\n' > ${sandbox.workspacePath(wsId)}/app.txt && printf 'secret-git' > ${sandbox.workspacePath(wsId)}/.git/HEAD && printf 'secret-upper' > ${sandbox.workspacePath(wsId)}/.GIT/config && ln -s /etc/passwd ${sandbox.workspacePath(wsId)}/escape-link && printf 'dep' > ${sandbox.workspacePath(wsId)}/node_modules/pkg/index.js`,
      { asRoot: false, network: false, timeoutMs: 30_000 },
    );
    assert.equal(setup.exitCode, 0, setup.output);

    // 1. Streaming onOutput + augmented PATH.
    const streamed: string[] = [];
    const runResult = await sandbox.run(
      wsId,
      `printf 'stream-line\\n'; printf '%s\\n' "$PATH"`,
      {
        network: false,
        onOutput: (chunk) => streamed.push(chunk),
        timeoutMs: 30_000,
      },
    );
    assert.equal(runResult.exitCode, 0);
    assert.match(streamed.join(""), /stream-line/u);
    assert.ok(runResult.output.includes("/home/teyrin-code/.local/bin"));

    // 2. exportFolder copies workspace files while excluding .git, .GIT, symlinks & node_modules.
    await sandbox.exportFolder(wsId, hostOut);
    assert.equal(
      readFileSync(join(hostOut, "app.txt"), "utf8"),
      "hello-export\n",
    );
    assert.equal(existsSync(join(hostOut, ".git")), false);
    assert.equal(existsSync(join(hostOut, ".GIT")), false);
    assert.equal(existsSync(join(hostOut, "escape-link")), false);
    assert.equal(existsSync(join(hostOut, "node_modules")), false);

    // 3. Persistent interactive PTY shell inside WSL workspace.
    await terminal.startShell(wsId);
    assert.equal(terminal.isShellRunning(wsId), true);
    const markerSeen = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(`PTY timed out; buffer=${terminal.getBuffer(wsId)}`),
          ),
        15_000,
      );
      const unsub = terminal.subscribe((ev) => {
        if (
          ev.workspaceId === wsId &&
          terminal.getBuffer(wsId).includes("__PTY_LIVE_OK__")
        ) {
          clearTimeout(timer);
          unsub();
          resolve();
        }
      });
    });
    terminal.writeShell(wsId, "printf '__PTY_LIVE_%s__\\n' 'OK'\n");
    await markerSeen;
    terminal.disposeAll();
    assert.equal(terminal.isShellRunning(wsId), false);

    // 4. Toolchain inspection detects real git & python3 inside WSL.
    const report = await inspectToolchains(sandbox, wsId);
    const gitTool = report.tools.find((tool) => tool.id === "git");
    const pyTool = report.tools.find((tool) => tool.id === "python3");
    assert.equal(gitTool?.available, true);
    assert.equal(pyTool?.available, true);

    // 5. importFolder emits live progress events (preparing_sandbox -> copying) and supports excludeGit.
    const importSrc = mkdtempSync(join(tmpdir(), "teyrin-import-prog-"));
    const importWs = "ws_112233445566";
    const progressEvents: CodeImportProgressV1[] = [];
    try {
      mkdirSync(join(importSrc, ".git", "objects"), { recursive: true });
      writeFileSync(join(importSrc, ".git", "objects", "pack.bin"), "huge");
      writeFileSync(join(importSrc, "hello.txt"), "a".repeat(8192), "utf8");
      await sandbox.importFolder(importSrc, importWs, {
        excludeGit: true,
        onProgress: (ev) => progressEvents.push(ev),
      });
      assert.ok(
        progressEvents.some((ev) => ev.phase === "preparing_sandbox"),
        "expected preparing_sandbox progress event",
      );
      assert.ok(
        progressEvents.some(
          (ev) => ev.phase === "copying" && (ev.bytesCopied ?? 0) > 0,
        ),
        "expected copying progress event with bytesCopied > 0",
      );
      const gitCheck = await sandbox.run(
        importWs,
        `test ! -e .git && test -f hello.txt && echo OK`,
      );
      assert.equal(gitCheck.output.trim(), "OK");
    } finally {
      await sandbox.removeWorkspace(importWs).catch(() => undefined);
      rmSync(importSrc, { force: true, recursive: true });
    }
  } finally {
    terminal.disposeAll();
    await sandbox.removeWorkspace(wsId);
    rmSync(hostOut, { force: true, recursive: true });
  }
});

test("WSL sandbox setup lifts the Ubuntu 24.04 user-namespace block and self-tests like the Mac VM", async (t) => {
  if (process.platform === "win32") {
    t.skip("uses a POSIX stand-in for wsl.exe");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "teyrin-fake-wsl-"));
  try {
    const capture = join(dir, "stdin.log");
    const fake = join(dir, "wsl");
    writeFileSync(fake, `#!/bin/sh\ncat >> "${capture}"\nexit 0\n`, {
      mode: 0o755,
    });
    const sandbox = new WslCodeSandbox({ wslPath: fake });
    await sandbox.run("ws_0123456789ab", "true");
    const setup = readFileSync(capture, "utf8");
    assert.match(setup, /apparmor_restrict_unprivileged_userns=0/u);
    assert.match(
      setup,
      /unshare --pid --fork --kill-child --map-current-user --mount-proc --net \/bin\/true/u,
    );
    assert.match(setup, /runuser -u teyrin-code/u);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("decodeWslOutput and bounded WSL decoding render UTF-16LE diagnostics cleanly while keeping UTF-8 intact", async () => {
  const diagnostic =
    "There is no distribution with the supplied name.\r\nError code: Wsl/Service/WSL_E_DISTRO_NOT_FOUND\r\n";
  const utf16NoBom = Buffer.from(diagnostic, "utf16le");
  const utf16WithBom = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16NoBom]);

  assert.equal(decodeWslOutput(utf16NoBom), diagnostic);
  assert.equal(decodeWslOutput(utf16WithBom), diagnostic);
  assert.equal(decodeWslOutput(utf16NoBom).includes("\0"), false);

  // Odd-aligned truncated tail still decodes cleanly.
  const oddSlice = utf16NoBom.subarray(1);
  assert.match(decodeWslOutput(oddSlice), /WSL_E_DISTRO_NOT_FOUND/u);
  assert.equal(decodeWslOutput(oddSlice).includes("\0"), false);

  // Regular UTF-8 (including emojis) and NUL-delimited UTF-8 are not corrupted.
  const utf8Text = "hello 🚀 world\n";
  assert.equal(decodeWslOutput(Buffer.from(utf8Text, "utf8")), utf8Text);
  const nulDelimited = Buffer.from("foo\0bar\0baz\0", "utf8");
  assert.equal(decodeWslOutput(nulDelimited), "foo\0bar\0baz\0");

  // OutputCapture with decodeUtf16Le decodes UTF-16LE buffers cleanly.
  const capture = new OutputCapture(4_096, { decodeUtf16Le: true });
  capture.add(utf16NoBom.subarray(0, 17));
  capture.add(utf16NoBom.subarray(17));
  assert.equal(capture.text(), diagnostic);

  // spawnBoundedSandboxCommand with decodeUtf16Le decodes chunked UTF-16LE stdout/stderr and streams cleanly.
  const streamed: string[] = [];
  const res = await spawnBoundedSandboxCommand(
    process.execPath,
    [
      "-e",
      [
        `const buf = Buffer.from(${JSON.stringify(diagnostic)}, "utf16le");`,
        `process.stdout.write(buf.subarray(0, 15));`,
        `setTimeout(() => { process.stdout.write(buf.subarray(15)); process.exit(1); }, 10);`,
      ].join(""),
    ],
    {
      decodeUtf16Le: true,
      env: process.env,
      hardTimeoutMs: 10_000,
      input: Buffer.alloc(0),
      maxOutputBytes: 4_096,
      onOutput: (chunk) => streamed.push(chunk),
    },
  );
  assert.equal(res.exitCode, 1);
  assert.equal(res.output, diagnostic);
  assert.equal(res.output.includes("\0"), false);
  assert.equal(streamed.join(""), diagnostic);

  // wrapChildProcess with decodeUtf16Le decodes UTF-16LE diagnostics cleanly.
  const child = spawn(
    process.execPath,
    [
      "-e",
      `process.stderr.write(Buffer.from(${JSON.stringify(diagnostic)}, "utf16le")); process.exit(1);`,
    ],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  const handle = wrapChildProcess(child, { decodeUtf16Le: true });
  const wrappedOut: string[] = [];
  handle.onData((chunk) => wrappedOut.push(chunk));
  await new Promise<void>((resolve) => {
    handle.onExit(() => resolve());
  });
  assert.equal(wrappedOut.join(""), diagnostic);
  assert.equal(wrappedOut.join("").includes("\0"), false);
});

test("Windows createCodeSandbox stays WSL fail-closed and surfaces decoded UTF-16LE diagnostics", async () => {
  // Rule 4: unapproved Windows workspaces always select WslCodeSandbox, never host shell.
  const missingWsl = createCodeSandbox({
    platform: "win32",
    wslPath: "nonexistent-wsl-binary-for-rule4-check",
  });
  assert.ok(missingWsl instanceof WslCodeSandbox);
  await assert.rejects(() => missingWsl.run("ws_0123456789ab", "echo host"));

  if (process.platform === "win32") return;

  // On POSIX, simulate wsl.exe failing with UTF-16LE WSL_E_DISTRO_NOT_FOUND to verify
  // fail-closed rejection and clean NUL-free error reporting.
  const dir = mkdtempSync(join(tmpdir(), "teyrin-fake-wsl-utf16-"));
  try {
    const fakeWsl = join(dir, "wsl");
    const diagnostic =
      "There is no distribution with the supplied name.\\r\\nError code: Wsl/Service/WSL_E_DISTRO_NOT_FOUND\\r\\n";
    writeFileSync(
      fakeWsl,
      `#!/bin/sh\n"${process.execPath}" -e 'process.stdout.write(Buffer.from("${diagnostic}", "utf16le")); process.exit(1);'\n`,
      { mode: 0o755 },
    );
    const sandbox = createCodeSandbox({
      platform: "win32",
      wslPath: fakeWsl,
    });
    assert.ok(sandbox instanceof WslCodeSandbox);
    await assert.rejects(
      () => sandbox.run("ws_0123456789ab", "echo should-not-run"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /WSL_E_DISTRO_NOT_FOUND/u);
        assert.equal(err.message.includes("\0"), false);
        return true;
      },
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
