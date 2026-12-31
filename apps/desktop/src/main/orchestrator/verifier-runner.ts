import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";

import type * as ChatRuntimeModule from "@teyrin/chat-runtime" with {
  "resolution-mode": "import",
};
import type * as TaskRuntimeModule from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};

import type { CodeSandboxV1 } from "../code-sandbox.js";
import type { HostGit } from "../host-git.js";
import { applyTrustedGitConfig, withoutSecretEnv } from "../secret-env.js";
import {
  baselineCheckFromResult,
  describePreExisting,
  goalIsAboutFixingChecks,
  judgeAgainstBaseline,
  type VerificationBaselineCheckV1,
  type VerificationBaselineV1,
} from "../verification-baseline.js";
import {
  discoverWorkspacePackageGraph,
  filterTrustedScopeCommands,
  isGenericRootDefaultCommandSet,
  resolveVerificationCommands,
  resolveVerificationScope,
  type VerificationMilestoneV1,
  type VerificationScopeResolutionV1,
} from "../verification-scope.js";
import {
  collectWorktreeReviewDiff,
  computeGitChangedFiles,
} from "./git-worktree.js";
import {
  ARCHITECT_REVIEW_CHECK,
  DEFAULT_VERIFIER_TIMEOUT_MS,
  loadTaskRuntime,
  MAX_CHECK_SUMMARY_CHARS,
  MAX_DIAGNOSTICS_CHARS,
  MAX_INSPECTION_OUTPUT_CHARS,
  MAX_VERIFIER_CAPTURE_BYTES,
  NO_FILE_CHANGES_PREFIX,
  type ArchitectReviewResultV1,
  type ArchitectReviewRunnerV1,
  type DesktopGoalCampaignRunInputV1,
  type TrustedVerifierCommandResultV1,
  type TrustedVerifierCommandRunnerV1,
} from "./types.js";
import type { OrchestrationAgentTracker } from "./views.js";

/** Test-runner plumbing a verifier must not inherit from the app. */
const ORCHESTRATOR_DROPPED_ENV = new Set<string>(["NODE_TEST_CONTEXT"]);

/**
 * Detached verifier process groups are recorded here while they run, so a hard
 * crash of the main process cannot leave an orphaned verification command
 * writing inside a worktree after Teyrin has gone. `sweepOrphanedVerifierProcesses`
 * runs at startup and kills whatever the previous session left behind.
 */
const DETACHED_PROCESS_REGISTRY = join(
  process.env["TEYRIN_HOME"] ?? join(homedir(), ".teyrin"),
  "verifier-processes.json",
);

function readDetachedProcessRegistry(): number[] {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(DETACHED_PROCESS_REGISTRY, "utf8"),
    );
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (value): value is number =>
        typeof value === "number" && Number.isSafeInteger(value) && value > 0,
    );
  } catch {
    return [];
  }
}

async function writeDetachedProcessRegistry(
  pids: readonly number[],
): Promise<void> {
  try {
    if (pids.length === 0) {
      await rm(DETACHED_PROCESS_REGISTRY, { force: true });
      return;
    }
    await mkdir(join(DETACHED_PROCESS_REGISTRY, ".."), { recursive: true });
    await writeFile(DETACHED_PROCESS_REGISTRY, `${JSON.stringify(pids)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await chmod(DETACHED_PROCESS_REGISTRY, 0o600);
  } catch {
    // The registry is a safety net, never a reason to fail a verification run.
  }
}

async function trackDetachedProcess(pid: number | undefined): Promise<void> {
  if (process.platform === "win32") return;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    return;
  }
  await writeDetachedProcessRegistry([...readDetachedProcessRegistry(), pid]);
}

async function untrackDetachedProcess(pid: number | undefined): Promise<void> {
  if (process.platform === "win32") return;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    return;
  }
  await writeDetachedProcessRegistry(
    readDetachedProcessRegistry().filter((value) => value !== pid),
  );
}

/**
 * Kills any verifier process group left running by a previous, crashed session.
 * Safe to call once at startup: the recorded negative PID only signals the
 * process group we created ourselves, and a group that has already exited is
 * skipped.
 */
export async function sweepOrphanedVerifierProcesses(): Promise<number> {
  if (process.platform === "win32") return 0;
  const pids = readDetachedProcessRegistry();
  if (pids.length === 0) return 0;
  let killed = 0;
  for (const pid of pids) {
    try {
      process.kill(-pid, 0);
    } catch {
      continue;
    }
    try {
      process.kill(-pid, "SIGKILL");
      killed += 1;
    } catch {
      // Exited between the probe and the kill.
    }
  }
  await writeDetachedProcessRegistry([]);
  return killed;
}

/**
 * Builds a scrubbed host environment for verifier / read-only inspection child
 * processes (Rule #1: strips all API keys, OAuth tokens, and secrets).
 */
export function buildScrubbedWorktreeEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = withoutSecretEnv(sourceEnv, ORCHESTRATOR_DROPPED_ENV);
  env["CI"] = "true";
  env["GIT_PAGER"] = "cat";
  env["GIT_TERMINAL_PROMPT"] = "0";
  env["FORCE_COLOR"] = "0";
  env["NO_COLOR"] = "1";
  applyTrustedGitConfig(env, [["color.ui", "never"]]);
  // Verification must not mutate the dependency tree it is checking. pnpm's
  // pre-run install check would otherwise purge and reinstall a cloned tree.
  env["pnpm_config_verify_deps_before_run"] = "false";
  return env;
}

function killSpawnedProcessTree(
  pid: number | undefined,
  child: ReturnType<typeof spawn>,
): void {
  if (
    process.platform !== "win32" &&
    typeof pid === "number" &&
    Number.isSafeInteger(pid) &&
    pid > 0
  ) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore if already exited.
      }
    }
    const forceKillTimer = setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Process group already exited.
      }
    }, 750);
    forceKillTimer.unref?.();
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore if already exited.
  }
  if (
    process.platform === "win32" &&
    typeof pid === "number" &&
    Number.isSafeInteger(pid) &&
    pid > 0
  ) {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", (error: Error) => {
        // Previously swallowed. Report it so a failed tree kill is visible
        // rather than silently leaving a detached verifier running.
        process.stderr.write(
          `[verifier] taskkill failed for PID ${pid}: ${error.message}\n`,
        );
      });
      killer.unref();
    } catch (error) {
      process.stderr.write(
        `[verifier] could not spawn taskkill for PID ${pid}: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
    }
  }
}

async function runSpawnedWorktreeCommand(input: {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly maxCaptureBytes?: number;
  readonly shell?: boolean;
  readonly signal?: AbortSignal;
}): Promise<TrustedVerifierCommandResultV1> {
  const startedAt = Date.now();
  const targetCwd = resolve(input.cwd);
  let cwdInfo;
  try {
    cwdInfo = await stat(targetCwd);
  } catch {
    cwdInfo = undefined;
  }
  if (!cwdInfo || !cwdInfo.isDirectory()) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Worktree directory does not exist: ${targetCwd}`,
      durationMs: Math.max(0, Date.now() - startedAt),
      timedOut: false,
    };
  }

  const maxBytes = input.maxCaptureBytes ?? MAX_VERIFIER_CAPTURE_BYTES;
  const timeoutMs = Math.max(100, input.timeoutMs);

  return new Promise<TrustedVerifierCommandResultV1>((resolvePromise) => {
    const child = spawn(input.executable, [...input.args], {
      cwd: targetCwd,
      env: buildScrubbedWorktreeEnv(),
      ...(process.platform !== "win32" ? { detached: true } : {}),
      ...(input.shell ? { shell: true } : {}),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const appendBounded = (
      chunks: Buffer[],
      chunk: Buffer,
      currentBytes: number,
    ): number => {
      if (currentBytes >= maxBytes) return currentBytes;
      const take = chunk.subarray(0, maxBytes - currentBytes);
      chunks.push(take);
      return currentBytes + take.byteLength;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes = appendBounded(stdoutChunks, chunk, stdoutBytes);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes = appendBounded(stderrChunks, chunk, stderrBytes);
    });

    let timer: NodeJS.Timeout | undefined;
    const onAbort = (): void => {
      timedOut = false;
      killSpawnedProcessTree(child.pid, child);
      finish(130, "Command aborted.");
    };

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (input.signal) {
        input.signal.removeEventListener("abort", onAbort);
      }
      void untrackDetachedProcess(child.pid);
    };

    void trackDetachedProcess(child.pid);

    const finish = (exitCode: number, extraStderr?: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const rawStderr = Buffer.concat(stderrChunks).toString("utf8");
      const stderr = extraStderr
        ? [rawStderr.trim(), extraStderr].filter(Boolean).join("\n")
        : rawStderr;
      resolvePromise({
        exitCode,
        stdout,
        stderr,
        durationMs: Math.max(0, Date.now() - startedAt),
        timedOut,
      });
    };

    if (input.signal?.aborted) {
      onAbort();
      return;
    }
    input.signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      timedOut = true;
      killSpawnedProcessTree(child.pid, child);
      finish(124, `Command timed out after ${timeoutMs}ms.`);
    }, timeoutMs);
    timer.unref?.();

    child.on("error", (error) => {
      finish(1, error.message);
    });
    child.on("close", (code) => {
      finish(typeof code === "number" ? code : 1);
    });
  });
}

/**
 * Executes independent verification commands directly inside the host Git
 * worktree (`pkg.context.worktreePath`) with a scrubbed environment (Rule #1),
 * bounded timeout, and bounded stdout/stderr capture. Used for Direct-Folder
 * and Worktree workspaces so verification checks the actual edited worktree
 * instead of a stale sandbox copy.
 */
const PRETTIER_FORMATTABLE_EXTENSIONS = new Set<string>([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".md",
  ".mdx",
  ".css",
  ".scss",
  ".html",
  ".yaml",
  ".yml",
]);

export function normalizeFailureSignature(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .trim()
    .replace(/\(\d+,\d+\)/gu, "(:)")
    .replace(/:\d+:\d+\b/gu, ":0:0")
    .replace(/\bline \d+\b/giu, "line 0")
    .replace(/\s+/gu, " ")
    .slice(0, 600);
}

export async function tryAutoFormatWorktreeFiles(input: {
  readonly worktreePath: string;
  readonly repoPath: string;
  readonly files: readonly string[];
  readonly signal?: AbortSignal;
}): Promise<void> {
  if (input.files.length === 0 || input.signal?.aborted) return;
  const targets = input.files.filter((file) => {
    const ext = extname(file).toLowerCase();
    return (
      PRETTIER_FORMATTABLE_EXTENSIONS.has(ext) &&
      existsSync(join(input.worktreePath, file))
    );
  });
  if (targets.length === 0) return;
  const binName = process.platform === "win32" ? "prettier.cmd" : "prettier";
  const worktreeBin = join(input.worktreePath, "node_modules", ".bin", binName);
  const repoBin = join(input.repoPath, "node_modules", ".bin", binName);
  const executable = existsSync(worktreeBin)
    ? worktreeBin
    : existsSync(repoBin)
      ? repoBin
      : undefined;
  if (!executable) return;
  try {
    await runSpawnedWorktreeCommand({
      executable,
      args: ["--write", "--no-error-on-unmatched-pattern", ...targets],
      cwd: input.worktreePath,
      ...(process.platform === "win32" ? { shell: true } : {}),
      timeoutMs: 30_000,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch {
    // Auto-formatting is best-effort; compiler and test checks remain authoritative.
  }
}

export function createWorktreeVerifierCommandRunner(
  worktreePath?: string,
): TrustedVerifierCommandRunnerV1 {
  return async (command, options) => {
    const effectiveCwd = options.cwd?.trim() || worktreePath?.trim() || "";
    if (!effectiveCwd) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: "No worktree path provided for verifier command.",
        durationMs: 0,
        timedOut: false,
      };
    }
    const cleanCommand = command.trim();
    if (!cleanCommand) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: "Verification command is empty.",
        durationMs: 0,
        timedOut: false,
      };
    }

    return runSpawnedWorktreeCommand({
      executable: cleanCommand,
      args: [],
      cwd: effectiveCwd,
      shell: true,
      timeoutMs: options.timeoutMs || DEFAULT_VERIFIER_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  };
}

function tokenizeSimpleCommand(rawCommand: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < rawCommand.length; i += 1) {
    const ch = rawCommand[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (
      ch === "\\" &&
      quote !== "'" &&
      (process.platform !== "win32" ||
        rawCommand[i + 1] === '"' ||
        rawCommand[i + 1] === "'")
    ) {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (quote || escaped) return undefined;
  if (current.length > 0) tokens.push(current);
  return tokens.length > 0 ? tokens : undefined;
}

function isSafeInspectionScriptName(name: string): boolean {
  return (
    /^[A-Za-z0-9:_-]{1,64}$/u.test(name) &&
    /(?:test|typecheck|lint|check|build)/iu.test(name)
  );
}

function validateSafeReadOnlyInspectionTokens(
  tokens: readonly string[],
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const bin = (tokens[0] ?? "").toLowerCase();
  const rest = tokens.slice(1);

  if (bin === "git") {
    const sub = (rest[0] ?? "").toLowerCase();
    const allowedGitSubs = new Set([
      "status",
      "diff",
      "log",
      "show",
      "ls-files",
      "rev-parse",
      "branch",
    ]);
    if (!allowedGitSubs.has(sub)) {
      return {
        ok: false,
        reason: `git subcommand "${sub || "(none)"}" is not read-only`,
      };
    }
    if (
      rest.some((arg) =>
        /^--(?:exec|upload-pack|receive-pack|git-dir|work-tree)|^-c$/iu.test(
          arg,
        ),
      )
    ) {
      return { ok: false, reason: "disallowed git flag" };
    }
    return { ok: true };
  }

  if (bin === "node") {
    const flag = rest[0] ?? "";
    if (
      flag !== "--check" &&
      flag !== "-c" &&
      flag !== "--test" &&
      flag !== "--version" &&
      flag !== "-v"
    ) {
      return {
        ok: false,
        reason: "node inspection only allows --check, --test, or --version",
      };
    }
    return { ok: true };
  }

  if (bin === "npm" || bin === "pnpm") {
    const sub = (rest[0] ?? "").toLowerCase();
    if (
      sub === "test" ||
      sub === "ls" ||
      (bin === "pnpm" &&
        (sub === "typecheck" || sub === "lint" || sub === "check"))
    ) {
      return { ok: true };
    }
    if (sub === "run" && rest[1] && isSafeInspectionScriptName(rest[1])) {
      return { ok: true };
    }
    return {
      ok: false,
      reason: `${bin} only allows test, ls, or read-only check/typecheck/lint/test scripts`,
    };
  }

  if (bin === "tsc") {
    if (rest.includes("--noEmit")) return { ok: true };
    return { ok: false, reason: "tsc inspection requires --noEmit" };
  }

  if (bin === "npx") {
    const tool = (rest[0] ?? "").toLowerCase();
    if (tool === "tsc" && rest.includes("--noEmit")) {
      return { ok: true };
    }
    return {
      ok: false,
      reason: "npx inspection only allows tsc --noEmit",
    };
  }

  if (
    bin === "rg" ||
    bin === "grep" ||
    bin === "ls" ||
    bin === "cat" ||
    bin === "head" ||
    bin === "tail" ||
    bin === "wc"
  ) {
    return { ok: true };
  }

  return {
    ok: false,
    reason: `command "${tokens[0]}" is not in the read-only inspection allowlist`,
  };
}

/**
 * Executes a strictly allowlisted read-only inspection command inside
 * `worktreePath` (never invokes an arbitrary shell for model-proposed commands).
 */
export async function runSafeWorktreeInspectionCommand(
  worktreePath: string,
  command: string,
  options?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<{
  readonly ok: boolean;
  readonly exitCode: number;
  readonly output: string;
}> {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 400) {
    return {
      ok: false,
      exitCode: 1,
      output: "Inspection command is empty or exceeds maximum length.",
    };
  }
  if (/&&|\|\||[;|`<>]|[\r\n&]|\$\(/u.test(trimmed)) {
    return {
      ok: false,
      exitCode: 1,
      output:
        "Refused inspection command containing shell operators or command substitution.",
    };
  }
  const tokens = tokenizeSimpleCommand(trimmed);
  if (!tokens) {
    return {
      ok: false,
      exitCode: 1,
      output: "Could not parse inspection command tokens.",
    };
  }
  const validation = validateSafeReadOnlyInspectionTokens(tokens);
  if (!validation.ok) {
    return {
      ok: false,
      exitCode: 1,
      output: `Refused inspection command: ${validation.reason}.`,
    };
  }

  const bin = tokens[0]!;
  const needsWindowsCmdShim =
    process.platform === "win32" &&
    (bin.toLowerCase() === "npm" ||
      bin.toLowerCase() === "pnpm" ||
      bin.toLowerCase() === "npx" ||
      bin.toLowerCase() === "tsc");

  const executable = needsWindowsCmdShim
    ? process.env["ComSpec"] || "cmd.exe"
    : bin;
  const args = needsWindowsCmdShim
    ? ["/d", "/s", "/c", ...tokens]
    : tokens.slice(1);

  const result = await runSpawnedWorktreeCommand({
    executable,
    args,
    cwd: worktreePath,
    timeoutMs: options?.timeoutMs ?? 30_000,
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  const combined = [result.stdout.trim(), result.stderr.trim()]
    .filter(Boolean)
    .join("\n")
    .trim();
  return {
    ok: result.exitCode === 0 && !result.timedOut,
    exitCode: result.exitCode,
    output: combined
      ? combined.slice(-MAX_INSPECTION_OUTPUT_CHARS)
      : `(exit ${result.exitCode}, no output)`,
  };
}

/**
 * Adapts an isolated `CodeSandboxV1` into a `TrustedVerifierCommandRunnerV1`
 * so verification commands never execute in a raw host shell (Rule #4).
 */
export function createSandboxVerifierCommandRunner(
  sandbox: CodeSandboxV1,
  workspaceId: string,
): TrustedVerifierCommandRunnerV1 {
  return async (command, options) => {
    const startedAt = Date.now();
    const result = await sandbox.run(workspaceId, command, {
      network: false,
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: options.timeoutMs,
    });
    const durationMs = Math.max(0, Date.now() - startedAt);
    return {
      exitCode: result.exitCode,
      stdout: result.output,
      stderr: "",
      durationMs,
      timedOut: result.timedOut,
    };
  };
}

/**
 * Keeps only verification commands a model may choose: a repository's own
 * test, typecheck, lint and build commands, with no shell operators and
 * nothing that downloads and runs a package (`npx`, `dlx`, `install`). A
 * planner reads untrusted repository files, so its commands are filtered
 * before the trusted verifier runs them.
 */
export function trustedVerificationCommands(
  commands: readonly string[],
): string[] {
  return filterTrustedScopeCommands(commands);
}

export function resolveScopedWorkPackageVerification(input: {
  readonly workPackage: TaskRuntimeModule.WorkPackageV1;
  readonly repoPath: string;
  readonly gitChangedFiles: readonly string[];
  readonly baselineCommands?: readonly string[];
  readonly plannerCommands?: readonly string[];
  readonly milestone?: VerificationMilestoneV1;
}): {
  readonly scope: VerificationScopeResolutionV1;
  readonly workPackage: TaskRuntimeModule.WorkPackageV1;
} {
  const wtPath = input.workPackage.context.worktreePath;
  const scopeRoot =
    wtPath && existsSync(wtPath) ? wtPath : resolve(input.repoPath);
  const rawBaseline = input.baselineCommands ?? [];
  const effectiveBaseline = isGenericRootDefaultCommandSet(
    scopeRoot,
    rawBaseline,
  )
    ? []
    : rawBaseline;
  const scope = resolveVerificationScope({
    repoPath: scopeRoot,
    changedFiles: input.gitChangedFiles,
    baselineCommands: effectiveBaseline,
    plannerCommands:
      input.plannerCommands ?? input.workPackage.verification.commands,
    milestone: input.milestone ?? "step",
    filterTrustedCommands: trustedVerificationCommands,
  });
  return {
    scope,
    workPackage: {
      ...input.workPackage,
      verification: {
        ...input.workPackage.verification,
        commands: [...scope.commands],
      },
    },
  };
}

export async function detectDefaultVerificationCommands(
  repoPath: string,
): Promise<readonly string[]> {
  const root = resolve(repoPath);
  const commands: string[] = [];
  try {
    const raw = await readFile(join(root, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as {
      packageManager?: unknown;
      scripts?: Record<string, unknown>;
    };
    const scripts = parsed.scripts;
    if (scripts && typeof scripts === "object") {
      const runner = await detectPackageScriptRunner(
        root,
        parsed.packageManager,
      );
      for (const script of ["lint", "typecheck", "test", "build"]) {
        const value = scripts[script];
        if (
          typeof value === "string" &&
          value.trim() &&
          (script !== "test" || !/no test specified/iu.test(value))
        ) {
          commands.push(script === "test" ? runner.test : runner.run(script));
        }
      }
    }
  } catch {
    // A folder can use Python without having a Node manifest.
  }
  const pyproject = await readFile(join(root, "pyproject.toml"), "utf8").catch(
    () => "",
  );
  if (pyproject) {
    const python = (await pathExists(join(root, "uv.lock")))
      ? "uv run --offline --no-sync python"
      : "python3";
    if (/^\s*\[tool\.ruff\]/mu.test(pyproject))
      commands.push(`${python} -m ruff check .`);
    if (/^\s*\[tool\.mypy\]/mu.test(pyproject))
      commands.push(`${python} -m mypy .`);
    if (
      /^\s*\[tool\.pytest(?:\.ini_options)?\]/mu.test(pyproject) ||
      (await pathExists(join(root, "pytest.ini")))
    ) {
      commands.push(`${python} -m pytest`);
    }
  }
  if (await pathExists(join(root, "Package.swift"))) {
    commands.push(
      "swift build --disable-sandbox",
      ...((await pathExists(join(root, "Tests")))
        ? ["swift test --disable-sandbox"]
        : []),
    );
  }
  return commands;
}

interface PackageScriptRunnerV1 {
  readonly run: (script: string) => string;
  readonly test: string;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Picks the repository's own package manager from `packageManager` in
 * package.json or its lockfile, so default checks match how the repo is run.
 * pnpm and yarn go through corepack, which ships with Node.
 */
export async function detectPackageScriptRunner(
  root: string,
  packageManagerField?: unknown,
): Promise<PackageScriptRunnerV1> {
  const declared =
    typeof packageManagerField === "string"
      ? packageManagerField.split("@")[0]?.trim().toLowerCase()
      : undefined;
  const manager =
    declared === "pnpm" || declared === "yarn" || declared === "npm"
      ? declared
      : (await pathExists(join(root, "pnpm-lock.yaml")))
        ? "pnpm"
        : (await pathExists(join(root, "yarn.lock")))
          ? "yarn"
          : "npm";
  if (manager === "pnpm") {
    return {
      run: (script) => `corepack pnpm run ${script}`,
      test: "corepack pnpm test",
    };
  }
  if (manager === "yarn") {
    return {
      run: (script) => `corepack yarn run ${script}`,
      test: "corepack yarn test",
    };
  }
  return { run: (script) => `npm run ${script}`, test: "npm test" };
}

function formatVerificationCheckFailureSummary(
  command: string,
  exitCode: number,
  combinedOutput: string,
  timedOut: boolean,
  timeoutMs: number,
): string {
  const prefix = timedOut
    ? `${command} timed out after ${timeoutMs}ms (exit ${exitCode})`
    : `${command} failed (exit ${exitCode})`;
  if (!combinedOutput) return prefix;
  const tailLines = combinedOutput
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-6)
    .join(" | ");
  if (!tailLines) return prefix;
  const maxTail = Math.max(40, MAX_CHECK_SUMMARY_CHARS - prefix.length - 2);
  const clippedTail =
    tailLines.length > maxTail
      ? `…${tailLines.slice(-(maxTail - 1))}`
      : tailLines;
  return `${prefix}: ${clippedTail}`.slice(0, MAX_CHECK_SUMMARY_CHARS);
}

/**
 * Runs each verification command once in a worktree no agent has touched yet
 * and records which tests fail, so a later failure made only of those tests
 * is not blamed on the agents. Commands already recorded are skipped; a
 * command that cannot run gets no baseline, so its failures still count.
 */
export async function captureVerificationBaseline(input: {
  readonly commands: readonly string[];
  readonly commandRunner: TrustedVerifierCommandRunnerV1;
  readonly cwd: string;
  readonly existing?: VerificationBaselineV1;
  readonly timeoutMs?: number;
  readonly failFast?: boolean;
  readonly signal?: AbortSignal;
  readonly onCommand?: (command: string) => void;
}): Promise<Map<string, VerificationBaselineCheckV1>> {
  const baseline = new Map(input.existing ?? []);
  for (const command of input.commands) {
    if (input.signal?.aborted) break;
    if (baseline.has(command)) continue;
    input.onCommand?.(command);
    try {
      const result = await input.commandRunner(command, {
        cwd: input.cwd,
        timeoutMs: input.timeoutMs ?? DEFAULT_VERIFIER_TIMEOUT_MS,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      baseline.set(
        command,
        baselineCheckFromResult(command, result, MAX_VERIFIER_CAPTURE_BYTES),
      );
    } catch {
      // No baseline for this command: its failures count as new.
    }
  }
  return baseline;
}

/**
 * A step that must change files but left the worktree as it found it fails
 * here, before the checks and the architect review run, with a reason the
 * worker can act on. Git is the evidence: a path the worker reported but
 * wrote back unchanged does not count. Read-only steps are not affected.
 */
export function noChangeVerificationResult(input: {
  readonly workPackage: TaskRuntimeModule.WorkPackageV1;
  readonly gitChangedFiles: readonly string[];
  readonly workerSummary?: string;
}): TaskRuntimeModule.VerifierRunResultV1 | undefined {
  if (
    !input.workPackage.verification.requireDiff ||
    input.gitChangedFiles.length > 0
  ) {
    return undefined;
  }
  const report = input.workerSummary?.trim().slice(0, 400);
  return {
    passed: false,
    checks: [
      {
        command: "git diff (this step must change files)",
        passed: false,
        exitCode: 1,
        durationMs: 0,
        errorMessage:
          "No file changes since the step started, so the checks and the architect review were skipped.",
      },
    ],
    diffPresent: false,
    summary:
      "Not verified: this step must change files, but Git shows no change since it started. The checks and the architect review were skipped.",
    failureDiagnostics: [
      "This step must change files, but Git shows no change in the worktree since the step started, so nothing was checked.",
      ...(report ? [`Your last report (untrusted): ${report}`] : []),
      "Return one JSON object with `summary` and `edits` (each edit is { path, content } with the full new file content) that makes the change the goal asks for. Writing a file back unchanged does not count.",
    ].join("\n"),
    durationMs: 0,
  };
}

/** The worker's summary, saying so first when Git shows no change. */
export function summariseWorkerChange(
  summary: string | undefined,
  gitChangedFiles: readonly string[],
): string | undefined {
  if (summary === undefined) {
    return gitChangedFiles.length > 0 ? undefined : NO_FILE_CHANGES_PREFIX;
  }
  if (
    gitChangedFiles.length > 0 ||
    summary.startsWith(NO_FILE_CHANGES_PREFIX)
  ) {
    return summary;
  }
  return `${NO_FILE_CHANGES_PREFIX}. ${summary}`.trim();
}

export async function runIndependentVerifier(input: {
  readonly workPackage: TaskRuntimeModule.WorkPackageV1;
  readonly changedFiles: readonly string[];
  /** Ground-truth Git-observed paths (`computeGitChangedFiles`), never worker self-report. */
  readonly gitChangedFiles?: readonly string[];
  readonly repoPath?: string;
  readonly baselineCommands?: readonly string[];
  readonly milestone?: VerificationMilestoneV1;
  readonly commandRunner: TrustedVerifierCommandRunnerV1;
  readonly timeoutMs?: number;
  readonly failFast?: boolean;
  readonly signal?: AbortSignal;
  /** The same commands' results on the untouched code, if recorded. */
  readonly baseline?: VerificationBaselineV1;
  /** Later change steps remain and the campaign gates merge on a clean full run. */
  readonly provisionalStep?: boolean;
  readonly onCheckStarted?: (command: string) => void | Promise<void>;
  readonly onCheckFinished?: (
    check: TaskRuntimeModule.OrchestratorVerificationCheckV1,
  ) => void | Promise<void>;
}): Promise<TaskRuntimeModule.VerifierRunResultV1> {
  const { checkWorkerBoundaryCompliance, findMissingRequiredFiles } =
    await loadTaskRuntime();
  const startedAt = Date.now();
  const boundary = checkWorkerBoundaryCompliance(
    input.changedFiles,
    input.workPackage.authority,
  );
  if (!boundary.ok) {
    const detail = boundary.violations
      .map((item) =>
        item.matchedRule
          ? `${item.filePath} (${item.reason}: ${item.matchedRule})`
          : `${item.filePath} (${item.reason})`,
      )
      .join(", ");
    return {
      passed: false,
      checks: [
        {
          command: "boundary-check",
          passed: false,
          exitCode: 1,
          durationMs: 0,
          errorMessage: `Worker boundary violation: ${detail}`,
        },
      ],
      diffPresent: input.changedFiles.length > 0,
      summary: `Verification failed: boundary violation (${detail}).`,
      failureDiagnostics: `Worker modified restricted or out-of-scope paths: ${detail}`,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
  if (
    input.workPackage.verification.requireDiff &&
    input.workPackage.intent.requiredFiles &&
    input.workPackage.intent.requiredFiles.length > 0
  ) {
    const missingRequired = findMissingRequiredFiles(
      input.workPackage.intent.requiredFiles,
      input.changedFiles,
    );
    if (missingRequired.length > 0) {
      const detail = `Required file(s) were not touched: ${missingRequired.join(", ")}.`;
      return {
        passed: false,
        checks: [
          {
            command: "required-files",
            passed: false,
            exitCode: 1,
            durationMs: 0,
            errorMessage: detail,
          },
        ],
        diffPresent: input.changedFiles.length > 0,
        summary: `Verification failed: ${detail}`,
        failureDiagnostics: `${detail} Make sure the edit modifies every required file.`,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }
  }

  const wtPath = input.workPackage.context.worktreePath;
  const scopeRoot =
    wtPath && existsSync(wtPath)
      ? wtPath
      : input.repoPath && existsSync(input.repoPath)
        ? resolve(input.repoPath)
        : undefined;
  const commands = (() => {
    if (!scopeRoot) return input.workPackage.verification.commands;
    const graph = discoverWorkspacePackageGraph(scopeRoot);
    const gitObserved = input.gitChangedFiles ?? input.changedFiles;
    const baseline =
      input.baselineCommands !== undefined
        ? isGenericRootDefaultCommandSet(scopeRoot, input.baselineCommands)
          ? []
          : input.baselineCommands
        : graph.isWorkspaceMonorepo
          ? []
          : input.workPackage.verification.commands;
    return resolveVerificationCommands({
      repoPath: scopeRoot,
      changedFiles: gitObserved,
      baselineCommands: baseline,
      plannerCommands: input.workPackage.verification.commands,
      milestone: input.milestone ?? "step",
      filterTrustedCommands: trustedVerificationCommands,
    });
  })();
  if (commands.length === 0) {
    return {
      passed: false,
      checks: [],
      diffPresent: input.changedFiles.length > 0,
      summary:
        "No independent verification commands were configured for this work package.",
      failureDiagnostics:
        "Configure at least one trusted verification command before merging.",
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_VERIFIER_TIMEOUT_MS;
  const checks: TaskRuntimeModule.OrchestratorVerificationCheckV1[] = [];
  const diagnosticParts: string[] = [];
  const preExistingNotes: string[] = [];
  // A staged change may address only one of several failing tests. The final
  // verifier has no baseline and requires all of them to pass together.
  const fixingChecks =
    !input.provisionalStep &&
    goalIsAboutFixingChecks(input.workPackage.intent.goal);

  for (const command of commands) {
    if (input.signal?.aborted) {
      const cancelledCheck: TaskRuntimeModule.OrchestratorVerificationCheckV1 =
        {
          command,
          passed: false,
          exitCode: 130,
          durationMs: 0,
          errorMessage: `${command} cancelled (exit 130).`,
        };
      checks.push(cancelledCheck);
      diagnosticParts.push(`[${command}] cancelled by abort signal.`);
      await input.onCheckFinished?.(cancelledCheck);
      break;
    }

    await input.onCheckStarted?.(command);
    try {
      const result = await input.commandRunner(command, {
        cwd: input.workPackage.context.worktreePath,
        timeoutMs,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const combinedOutput = [result.stdout.trim(), result.stderr.trim()]
        .filter(Boolean)
        .join("\n")
        .trim();
      const chatRuntimeMod = createRequire(__filename)(
        "@teyrin/chat-runtime",
      ) as typeof ChatRuntimeModule;
      const evidence =
        result.exitCode === 0 && !result.timedOut
          ? chatRuntimeMod.parseVerificationExecutionEvidenceV1({
              command,
              output: combinedOutput,
              status: "success",
              toolName: "code.run",
            })
          : undefined;
      const emptyExecutionFailure =
        evidence &&
        (evidence.zeroTestsDetected ||
          evidence.skippedOnlyDetected ||
          evidence.discoveryOrHelpOutputDetected)
          ? evidence.discoveryOrHelpOutputDetected
            ? `${command} produced discovery/help output without running checks.`
            : evidence.skippedOnlyDetected
              ? `${command} only skipped tests without passing any test.`
              : `${command} ran 0 tests and did not establish verification.`
          : undefined;
      const ranClean =
        result.exitCode === 0 &&
        !result.timedOut &&
        emptyExecutionFailure === undefined;
      // A failure made only of tests that already failed on the untouched
      // code does not block the step; it is named in the summary instead.
      const judgement =
        ranClean || fixingChecks
          ? undefined
          : judgeAgainstBaseline(
              input.baseline?.get(command),
              result,
              MAX_VERIFIER_CAPTURE_BYTES,
            );
      const preExisting = Boolean(judgement?.preExisting);
      if (preExisting && judgement) {
        preExistingNotes.push(describePreExisting(command, judgement.failures));
      }
      const outputPreview = (
        preExisting
          ? `Already failing before this run: ${judgement!.failures.join("; ")}\n${combinedOutput}`
          : combinedOutput
      ).slice(0, MAX_CHECK_SUMMARY_CHARS);
      const passed = ranClean || preExisting;
      const errorMessage = passed
        ? undefined
        : (emptyExecutionFailure ??
          formatVerificationCheckFailureSummary(
            command,
            result.exitCode,
            combinedOutput,
            Boolean(result.timedOut),
            timeoutMs,
          ));

      const check: TaskRuntimeModule.OrchestratorVerificationCheckV1 = {
        command,
        passed,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        ...(outputPreview ? { outputPreview } : {}),
        ...(errorMessage ? { errorMessage } : {}),
      };
      checks.push(check);
      await input.onCheckFinished?.(check);
      if (!passed) {
        diagnosticParts.push(
          `Command "${command}" failed (exit ${result.exitCode}): ${combinedOutput.slice(-1_200) || errorMessage || "no output"}`,
        );
        if (input.failFast === true) {
          break;
        }
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      const check: TaskRuntimeModule.OrchestratorVerificationCheckV1 = {
        command,
        passed: false,
        exitCode: 1,
        durationMs: 0,
        errorMessage: `${command} failed (exit 1): ${message}`.slice(
          0,
          MAX_CHECK_SUMMARY_CHARS,
        ),
      };
      checks.push(check);
      await input.onCheckFinished?.(check);
      diagnosticParts.push(`Command "${command}" threw error: ${message}`);
      if (input.failFast === true) {
        break;
      }
    }
  }

  const passedCount = checks.filter((check) => check.passed).length;
  const allPassed =
    checks.length === commands.length && passedCount === checks.length;
  const failedSummaries = checks
    .filter((check) => !check.passed)
    .map(
      (check) =>
        check.errorMessage ??
        `${check.command} failed (exit ${check.exitCode ?? 1})`,
    )
    .slice(0, 3);
  const preExistingSuffix =
    preExistingNotes.length > 0 ? ` Note: ${preExistingNotes.join(" ")}` : "";
  const summary = allPassed
    ? `${checks.length === 1 ? "The independent verification check" : `All ${checks.length} independent verification checks`} passed.${preExistingSuffix}`.slice(
        0,
        1_200,
      )
    : `${passedCount}/${checks.length} independent verification checks passed. ${failedSummaries.join("; ")}${preExistingSuffix}`.slice(
        0,
        1_200,
      );
  const failureDiagnostics =
    diagnosticParts.length > 0
      ? diagnosticParts.join("\n\n").slice(0, MAX_DIAGNOSTICS_CHARS)
      : undefined;

  return {
    passed: allPassed,
    checks,
    diffPresent: input.changedFiles.length > 0,
    summary,
    ...(failureDiagnostics ? { failureDiagnostics } : {}),
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}

/**
 * Folds the architect's verdict into a passing verification. A rejection
 * fails the attempt with the architect's feedback as repair diagnostics; a
 * review that could not run leaves the result passing (the owner still
 * approves the merge) and says so.
 */
export function applyArchitectReview(
  verification: TaskRuntimeModule.VerifierRunResultV1,
  review: ArchitectReviewResultV1 | { readonly error: string },
): TaskRuntimeModule.VerifierRunResultV1 {
  if (!verification.passed) return verification;
  if ("error" in review) {
    return {
      ...verification,
      summary: `${verification.summary} The architect review could not run (${review.error.slice(0, 200)}).`,
    };
  }
  const feedback = review.feedback.trim().slice(0, MAX_DIAGNOSTICS_CHARS);
  const check: TaskRuntimeModule.OrchestratorVerificationCheckV1 = {
    command: ARCHITECT_REVIEW_CHECK,
    passed: review.approved,
    exitCode: review.approved ? 0 : 1,
    durationMs: 0,
    ...(feedback
      ? { outputPreview: feedback.slice(0, MAX_CHECK_SUMMARY_CHARS) }
      : {}),
    ...(review.approved
      ? {}
      : {
          errorMessage:
            `The architect asked for changes: ${feedback || "no reason given"}`.slice(
              0,
              MAX_CHECK_SUMMARY_CHARS,
            ),
        }),
  };
  if (review.approved) {
    return {
      ...verification,
      checks: [...verification.checks, check],
      summary: `${verification.summary} The architect reviewed and approved the diff.`,
    };
  }
  return {
    ...verification,
    passed: false,
    checks: [...verification.checks, check],
    summary: `The checks passed but the architect asked for changes: ${feedback.slice(0, 600) || "no reason given"}`,
    failureDiagnostics: `The tests pass, but the architect reviewed the diff and asked for these changes:\n${feedback || "(no detail given)"}`,
  };
}

export interface TrustedStepVerifierInputV1 {
  readonly resolvedRepo: string;
  readonly pkg: TaskRuntimeModule.WorkPackageV1;
  readonly attempt: TaskRuntimeModule.VerifierAttemptInfoV1;
  readonly baselineCommands?: readonly string[];
  readonly plannerCommands?: readonly string[];
  readonly milestone?: VerificationMilestoneV1;
  readonly runVerifier?: DesktopGoalCampaignRunInputV1["runVerifier"];
  readonly verifierCommandRunner?: TrustedVerifierCommandRunnerV1;
  readonly verifierTimeoutMs?: number;
  readonly provisionalStep?: boolean;
  readonly runArchitectReview?: ArchitectReviewRunnerV1;
  readonly agentTracker?: OrchestrationAgentTracker;
  readonly stepTitle?: string;
  readonly signal?: AbortSignal;
}

export async function enrichWorkerResult(
  hostGit: HostGit,
  resolvedRepo: string,
  pkg: TaskRuntimeModule.WorkPackageV1,
  raw: TaskRuntimeModule.WorkerRunResultV1,
  signal?: AbortSignal,
): Promise<TaskRuntimeModule.WorkerRunResultV1> {
  const gitObserved = await computeGitChangedFiles({
    hostGit,
    worktreePath: pkg.context.worktreePath,
    baseHeadSha: pkg.context.baseHeadSha,
    repoPath: resolvedRepo,
    ...(signal ? { signal } : {}),
  });
  // Always union ground-truth git changed files with any paths the worker
  // reported (so neither untracked tampering nor traversal strings can hide).
  const merged = new Set<string>([
    ...gitObserved.changedFiles,
    ...raw.changedFiles,
  ]);
  // The Agents panel shows the summary; it must not claim edits Git
  // cannot see.
  const summary = summariseWorkerChange(raw.summary, gitObserved.changedFiles);
  return {
    ...raw,
    changedFiles: [...merged],
    diffSummary: raw.diffSummary ?? gitObserved.diffSummary,
    ...(summary !== undefined ? { summary } : {}),
  };
}

/**
 * Records the verification commands' results on the untouched worktree,
 * shown in the Agents panel as the verifier checking the starting point.
 */
export async function recordVerificationBaseline(
  verificationBaselines: Map<string, VerificationBaselineV1>,
  input: {
    readonly worktreePath: string;
    readonly commands: readonly string[];
    readonly commandRunner: TrustedVerifierCommandRunnerV1;
    readonly agentTracker: OrchestrationAgentTracker;
    readonly timeoutMs?: number;
    readonly stepTitle?: string;
    readonly signal?: AbortSignal;
  },
): Promise<string | undefined> {
  const existing = verificationBaselines.get(input.worktreePath);
  const missing = input.commands.filter((command) => !existing?.has(command));
  if (missing.length === 0 || input.signal?.aborted) return;
  const baseline = await captureVerificationBaseline({
    commands: input.commands,
    commandRunner: input.commandRunner,
    cwd: input.worktreePath,
    ...(existing ? { existing } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    onCommand: (command) => {
      input.agentTracker.recordAction({
        id: "verifier",
        role: "verifier",
        label: "Independent Verifier",
        ...(input.stepTitle ? { stepTitle: input.stepTitle } : {}),
        currentActivity: `Checking the starting point: ${command}`,
      });
    },
  });
  const setup = missing.flatMap((command) => {
    const problem = baseline.get(command)?.setupRequired;
    if (!problem) return [];
    baseline.delete(command);
    return [`${command}: ${problem}`];
  });
  verificationBaselines.set(input.worktreePath, baseline);
  const alreadyFailing = missing.filter(
    (command) => baseline.get(command)?.passed === false,
  );
  input.agentTracker.completeAgent(
    "verifier",
    setup.length > 0
      ? setup.join("\n")
      : alreadyFailing.length > 0
        ? `Starting point checked: ${alreadyFailing.join(", ")} already failing before any changes`
        : "Starting point checked: all checks pass before any changes",
    {
      action:
        setup.length > 0
          ? "Verification setup required"
          : alreadyFailing.length > 0
            ? `Already failing before changes: ${alreadyFailing.join(", ")}`
            : "Starting point: all checks pass",
      emit: true,
    },
  );
  return setup.length > 0 ? setup.join("\n") : undefined;
}

/**
 * Once the trusted checks pass, the architect model reads the real diff
 * against the goal. If it asks for changes the attempt counts as failed and
 * its feedback becomes the repair diagnostics, so the worker fixes it.
 */
export async function withArchitectReview(
  hostGit: HostGit,
  result: TaskRuntimeModule.VerifierRunResultV1,
  input: {
    readonly resolvedRepo: string;
    readonly pkg: TaskRuntimeModule.WorkPackageV1;
    readonly attempt: TaskRuntimeModule.VerifierAttemptInfoV1;
    readonly review?: ArchitectReviewRunnerV1;
    readonly agentTracker?: OrchestrationAgentTracker;
    readonly stepTitle?: string;
    readonly signal?: AbortSignal;
  },
): Promise<TaskRuntimeModule.VerifierRunResultV1> {
  if (!input.review || !result.passed || input.signal?.aborted) return result;
  input.agentTracker?.recordAction({
    id: "architect",
    role: "architect",
    label: "Frontier Architect",
    ...(input.stepTitle ? { stepTitle: input.stepTitle } : {}),
    currentActivity: "Reviewing the verified diff",
  });
  try {
    const diff = await collectWorktreeReviewDiff({
      hostGit,
      worktreePath: input.pkg.context.worktreePath,
      baseHeadSha: input.pkg.context.baseHeadSha,
      repoPath: input.resolvedRepo,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const review = await input.review(
      {
        attempt: input.attempt,
        diff: diff.text,
        diffTruncated: diff.truncated,
        verification: result,
        workPackage: input.pkg,
      },
      input.signal,
    );
    input.agentTracker?.recordAction({
      id: "architect",
      role: "architect",
      label: "Frontier Architect",
      ...(review.providerId && review.modelId
        ? { providerId: review.providerId, modelId: review.modelId }
        : {}),
      ...(input.stepTitle ? { stepTitle: input.stepTitle } : {}),
      currentActivity: review.approved
        ? "Approved the diff"
        : "Asked for changes",
      action: review.approved
        ? "Reviewed and approved the diff"
        : `Asked for changes: ${review.feedback.slice(0, 200)}`,
    });
    const reviewed = applyArchitectReview(result, review);
    return review.actualSpendUsd !== undefined
      ? { ...reviewed, actualSpendUsd: review.actualSpendUsd }
      : reviewed;
  } catch (error: unknown) {
    if (input.signal?.aborted) throw error;
    const runtime = await import("@teyrin/task-runtime");
    if (
      error instanceof runtime.ModelRequestBudgetExceededError ||
      error instanceof runtime.UnknownModelPricingError
    ) {
      throw error;
    }
    return applyArchitectReview(result, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function runTrustedStepChecks(
  hostGit: HostGit,
  verificationBaselines: ReadonlyMap<string, VerificationBaselineV1>,
  input: TrustedStepVerifierInputV1,
): Promise<TaskRuntimeModule.VerifierRunResultV1> {
  const gitObserved = await computeGitChangedFiles({
    hostGit,
    worktreePath: input.pkg.context.worktreePath,
    baseHeadSha: input.pkg.context.baseHeadSha,
    repoPath: input.resolvedRepo,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const mergedChanged = [
    ...new Set([...gitObserved.changedFiles, ...input.attempt.changedFiles]),
  ];
  if (
    input.pkg.verification.requireDiff &&
    input.pkg.intent.requiredFiles &&
    input.pkg.intent.requiredFiles.length > 0
  ) {
    const { findMissingRequiredFiles } = await loadTaskRuntime();
    const missingRequired = findMissingRequiredFiles(
      input.pkg.intent.requiredFiles,
      gitObserved.changedFiles,
    );
    if (missingRequired.length > 0) {
      const detail = `Required file(s) were not touched: ${missingRequired.join(", ")}.`;
      input.agentTracker?.recordAction({
        id: "verifier",
        role: "verifier",
        label: "Independent Verifier",
        ...(input.stepTitle ? { stepTitle: input.stepTitle } : {}),
        currentActivity: "Required files missing",
        action: detail,
      });
      return {
        passed: false,
        checks: [
          {
            command: "required-files",
            passed: false,
            exitCode: 1,
            durationMs: 0,
            errorMessage: detail,
          },
        ],
        diffPresent: gitObserved.changedFiles.length > 0,
        summary: `Not verified: ${detail}`,
        failureDiagnostics: `${detail} Make sure the edit modifies every required file.`,
        durationMs: 0,
      };
    }
  }
  const scoped = resolveScopedWorkPackageVerification({
    workPackage: input.pkg,
    repoPath: input.resolvedRepo,
    gitChangedFiles: gitObserved.changedFiles,
    ...(input.baselineCommands !== undefined
      ? { baselineCommands: input.baselineCommands }
      : {}),
    ...(input.plannerCommands !== undefined
      ? { plannerCommands: input.plannerCommands }
      : {}),
    milestone: input.milestone ?? "step",
  });
  const scopedPkg = scoped.workPackage;
  if (input.runVerifier) {
    return input.runVerifier(
      scopedPkg,
      {
        ...input.attempt,
        changedFiles: mergedChanged,
        diffSummary: input.attempt.diffSummary ?? gitObserved.diffSummary,
      },
      input.signal,
    );
  }
  if (!input.verifierCommandRunner) {
    return {
      passed: false,
      checks: [],
      diffPresent: mergedChanged.length > 0,
      summary: "No trusted independent verifier command runner is configured.",
      failureDiagnostics:
        "Provide a sandboxed verifierCommandRunner to verify worktree changes.",
    };
  }
  const noChange = noChangeVerificationResult({
    workPackage: scopedPkg,
    gitChangedFiles: gitObserved.changedFiles,
    ...(input.attempt.summary ? { workerSummary: input.attempt.summary } : {}),
  });
  if (noChange) {
    input.agentTracker?.recordAction({
      id: "verifier",
      role: "verifier",
      label: "Independent Verifier",
      ...(input.stepTitle ? { stepTitle: input.stepTitle } : {}),
      currentActivity: "No file changes to check",
      action: "Skipped the checks: no file changes since the step started",
    });
    return noChange;
  }
  const baseline = input.runArchitectReview
    ? verificationBaselines.get(scopedPkg.context.worktreePath)
    : undefined;
  return runIndependentVerifier({
    workPackage: scopedPkg,
    changedFiles: mergedChanged,
    gitChangedFiles: gitObserved.changedFiles,
    repoPath: input.resolvedRepo,
    baselineCommands: scoped.scope.harnessCommands,
    milestone: input.milestone ?? "step",
    commandRunner: input.verifierCommandRunner,
    ...(baseline ? { baseline } : {}),
    ...(input.provisionalStep ? { provisionalStep: true } : {}),
    ...(input.agentTracker
      ? {
          onCheckStarted: (command: string) => {
            input.agentTracker?.recordAction({
              id: "verifier",
              role: "verifier",
              label: "Independent Verifier",
              ...(input.stepTitle ? { stepTitle: input.stepTitle } : {}),
              currentActivity: `Running ${command}`,
            });
          },
          onCheckFinished: (
            check: TaskRuntimeModule.OrchestratorVerificationCheckV1,
          ) => {
            input.agentTracker?.recordAction({
              id: "verifier",
              role: "verifier",
              label: "Independent Verifier",
              ...(input.stepTitle ? { stepTitle: input.stepTitle } : {}),
              currentActivity: check.passed
                ? `Passed ${check.command}`
                : (check.errorMessage ?? `Failed ${check.command}`),
              action: check.passed
                ? `Passed ${check.command} (exit ${check.exitCode ?? 0})`
                : `Failed ${check.command} (exit ${check.exitCode ?? 1})`,
            });
          },
        }
      : {}),
    ...(input.verifierTimeoutMs !== undefined
      ? { timeoutMs: input.verifierTimeoutMs }
      : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function runTrustedStepVerifier(
  hostGit: HostGit,
  verificationBaselines: ReadonlyMap<string, VerificationBaselineV1>,
  input: TrustedStepVerifierInputV1,
): Promise<TaskRuntimeModule.VerifierRunResultV1> {
  const result = await runTrustedStepChecks(
    hostGit,
    verificationBaselines,
    input,
  );
  return withArchitectReview(hostGit, result, {
    resolvedRepo: input.resolvedRepo,
    pkg: input.pkg,
    attempt: input.attempt,
    ...(input.runArchitectReview ? { review: input.runArchitectReview } : {}),
    ...(input.agentTracker ? { agentTracker: input.agentTracker } : {}),
    ...(input.stepTitle ? { stepTitle: input.stepTitle } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}
