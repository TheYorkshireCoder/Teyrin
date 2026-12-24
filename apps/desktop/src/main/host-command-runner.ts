/*
 * Runs one owner-approved command on the host, in a project folder the owner
 * switched to "Run on this computer". This is the host side of Security Rule 4:
 * it is reached only for a workspace whose execution the owner set to "host",
 * only from `CodeWorkspaces.run`, and only after `code-tools.ts` has shown the
 * exact command on an approval card (or the owner chose "Always allow" for
 * that one folder).
 *
 * - The command runs in the project folder with the owner's own shell and
 *   tools (Homebrew, nvm, Xcode, Docker, Git Bash), like any terminal.
 * - Teyrin's keys never reach it: they live in the main process's secret
 *   broker, and variables that look like credentials are dropped from the
 *   environment Teyrin passes on.
 * - Stop, the global halt hotkey and timeouts kill the whole process tree.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

import type {
  SandboxProcessHandleV1,
  SandboxResultV1,
} from "./code-sandbox.js";
import {
  StreamFailureDigestCapture,
  type CommandTimeoutReasonV1,
} from "./command-output-evidence.js";
import { withoutSecretEnv } from "./secret-env.js";

export interface HostShellV1 {
  /** Shown to the owner and the model, for example "zsh" or "Git Bash". */
  readonly label: string;
  readonly file: string;
  readonly args: (command: string) => readonly string[];
  /** cmd.exe parses its own command line, so Node must not re-quote it. */
  readonly verbatimArguments?: boolean;
}

export interface HostRunOptionsV1 {
  readonly timeoutMs: number;
  /**
   * Indicates the caller explicitly supplied a timeout override so the idle
   * ceiling respects `timeoutMs` instead of stopping at the 75s default.
   */
  readonly explicitTimeout?: boolean;
  /**
   * Explicit timeout override in milliseconds; also marks the run as having an
   * explicit timeout ceiling for idle watchdog calculation.
   */
  readonly explicitTimeoutMs?: number;
  /**
   * Maximum time with zero stdout/stderr output before treating the command as
   * hung (defaults to 75_000 ms). Pass 0 or Infinity to disable.
   */
  readonly idleTimeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly onOutput?: (chunk: string, stream: "stdout" | "stderr") => void;
  /**
   * Offered the live process when a command that is still producing output
   * reaches its time limit. Resolving to an id keeps it running under whoever
   * took it (they must own its Stop); undefined stops it as usual. Never
   * offered for a silent command, Stop, or a command that is already ending.
   */
  readonly onTimeLimit?: (
    process: SandboxProcessHandleV1,
    outputSoFar: string,
  ) => Promise<string | undefined>;
  readonly signal?: AbortSignal;
}

export interface HostCommandRunnerV1 {
  readonly shell: HostShellV1;
  run(
    folder: string,
    command: string,
    options: HostRunOptionsV1,
  ): Promise<SandboxResultV1>;
  /**
   * Starts a long-running command (a dev server, a watcher) in the folder.
   * Killing the handle ends the whole process tree.
   */
  spawn(folder: string, command: string): SandboxProcessHandleV1;
}

const POSIX_SHELLS = new Set<string>([
  "/bin/zsh",
  "/bin/bash",
  "/bin/sh",
  "/usr/bin/zsh",
  "/usr/bin/bash",
  "/opt/homebrew/bin/zsh",
  "/opt/homebrew/bin/bash",
  "/usr/local/bin/zsh",
  "/usr/local/bin/bash",
]);

const DROPPED_ENV = new Set<string>([
  "ELECTRON_RUN_AS_NODE",
  "ELECTRON_NO_ATTACH_CONSOLE",
  "NODE_OPTIONS",
  "NODE_CHANNEL_FD",
  "NODE_UNIQUE_ID",
]);

const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
export const DEFAULT_IDLE_TIMEOUT_MS = 75_000;
const DEFAULT_SIGTERM_GRACE_MS = 1_500;
const DEFAULT_POST_EXIT_SETTLE_MS = 1_500;
const DEFAULT_POST_SIGKILL_CEILING_MS = 2_000;
const DEFAULT_SHUTDOWN_POLL_MS = 15;
const DEFAULT_POST_GROUP_CLOSE_DRAIN_MS = 50;

const BUFFERED_VERIFY_COMMAND_RE =
  /\b(?:playwright\s+test|vitest\s+run|test:e2e|pnpm\s+(?:run\s+)?(?:test|test:unit|test:e2e|test:ui|typecheck|lint|build|check)\b|npm\s+(?:run\s+)?(?:test|test:e2e|typecheck|lint|build|check)\b|yarn\s+(?:test|test:e2e|typecheck|lint|build|check)\b|pytest\b|cargo\s+(?:test|build|check)\b|go\s+(?:test|build|vet)\b|tsc\b)/iu;
const INTERACTIVE_OR_SERVER_COMMAND_RE =
  /(?:--watch\b|--ui\b|--debug\b|--inspect\b|\b(?:vite|next|nuxt|webpack)\s+(?:dev|serve)\b|\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve)\b|(?:^|[;&|]\s*)(?:(?:npx|pnpx|bunx)\s+)?(?:serve|http-server|live-server)\b)/iu;

/**
 * Returns true for non-interactive test, build, lint or typecheck commands
 * whose stdout is commonly silent while running or buffered behind `tail`,
 * `grep` or a log redirection.
 */
export function isBufferedVerifyCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (INTERACTIVE_OR_SERVER_COMMAND_RE.test(trimmed)) return false;
  return BUFFERED_VERIFY_COMMAND_RE.test(trimmed);
}

/**
 * Computes the effective no-output idle timeout for a command.
 *
 * - An explicit `idleTimeoutMs` always wins.
 * - An explicit `timeout_seconds` above the 75s default idle watchdog raises
 *   the idle ceiling to `timeoutMs` so healthy buffered commands requested with
 *   e.g. `timeout_seconds: 600` are never killed mid-flight at 75s.
 * - Recognised non-interactive test/build/typecheck commands also get up to
 *   `timeoutMs` even with the default timeout.
 * - Arbitrary, interactive or server commands retain the 75s default watchdog.
 */
export function resolveHostIdleTimeoutMs(
  command: string,
  timeoutMs: number,
  options?: {
    readonly defaultIdleTimeoutMs?: number;
    readonly explicitTimeout?: boolean;
    readonly idleTimeoutMs?: number;
  },
): number {
  const defaultIdleMs =
    options?.defaultIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  if (options?.idleTimeoutMs !== undefined) {
    return options.idleTimeoutMs;
  }
  if (options?.explicitTimeout === true && timeoutMs > defaultIdleMs) {
    return timeoutMs;
  }
  if (isBufferedVerifyCommand(command) && timeoutMs > defaultIdleMs) {
    return timeoutMs;
  }
  return defaultIdleMs;
}

/**
 * The environment a host command gets: the owner's own environment (PATH,
 * HOME, toolchain variables) minus anything that looks like a credential and
 * minus Electron's internal switches, plus non-interactive defaults so test
 * runners, pagers, and git prompts never hang waiting on a terminal.
 */
export function buildHostCommandEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = withoutSecretEnv(source, DROPPED_ENV);
  env["TEYRIN_AGENT"] = "1";
  env["CI"] = "true";
  env["PLAYWRIGHT_HTML_OPEN"] = "never";
  env["PAGER"] = "cat";
  env["GIT_PAGER"] = "cat";
  env["GIT_TERMINAL_PROMPT"] = "0";
  delete env["FORCE_COLOR"];
  env["NO_COLOR"] = "1";
  return env;
}

/** Picks the shell host commands run in on this computer. */
export function resolveHostShell(
  options: {
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly fileExists?: (path: string) => boolean;
  } = {},
): HostShellV1 {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.fileExists ?? existsSync;
  if (platform === "win32") {
    // Git Bash when installed: coding models write bash, and it ships with
    // Git for Windows. Otherwise cmd.exe, which still understands `&&`.
    const programFiles = [
      env["ProgramFiles"],
      env["ProgramW6432"],
      env["ProgramFiles(x86)"],
      env["LOCALAPPDATA"] ? join(env["LOCALAPPDATA"], "Programs") : undefined,
    ].filter((entry): entry is string => Boolean(entry));
    for (const base of programFiles) {
      const bash = join(base, "Git", "bin", "bash.exe");
      if (exists(bash)) {
        return {
          args: (command) => ["--noprofile", "--norc", "-c", command],
          file: bash,
          label: "Git Bash",
        };
      }
    }
    const systemRoot = env["SystemRoot"] ?? env["windir"] ?? "C:\\Windows";
    return {
      args: (command) => ["/d", "/s", "/c", `"${command}"`],
      file: join(systemRoot, "System32", "cmd.exe"),
      label: "cmd.exe",
      verbatimArguments: true,
    };
  }
  const requested = (env["SHELL"] ?? "").trim();
  const fallback = platform === "darwin" ? "/bin/zsh" : "/bin/bash";
  const file =
    POSIX_SHELLS.has(requested) && exists(requested) ? requested : fallback;
  const name = file.slice(file.lastIndexOf("/") + 1);
  return {
    args: (command) => ["-c", command],
    file,
    label: name,
  };
}

type ProcessGroupProbe = "alive" | "dead" | "eperm";

function probeProcessGroup(pid: number): ProcessGroupProbe {
  try {
    process.kill(-pid, 0);
    return "alive";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") return "eperm";
    return "dead";
  }
}

interface DescendantSnapshotV1 {
  readonly pgids: readonly number[];
  readonly pids: readonly number[];
}

function ownProcessGroupId(): number {
  try {
    const getpgid = (
      process as unknown as { getpgid?: (pid: number) => number }
    ).getpgid;
    return typeof getpgid === "function" ? getpgid(0) : -1;
  } catch {
    return -1;
  }
}

/**
 * Discovers ONLY processes whose parent-PID chain leads back to `rootPid`
 * (including detached children such as Playwright's spawned Vite webServer
 * that moved into their own process group). Never touches unrelated processes
 * or Teyrin's own process group.
 */
function collectDescendantPidsAndGroups(
  rootPid: number,
  platform: NodeJS.Platform,
): DescendantSnapshotV1 {
  if (platform === "win32" || !Number.isInteger(rootPid) || rootPid <= 1) {
    return { pgids: [], pids: [] };
  }
  let stdout: string;
  try {
    stdout = execFileSync("ps", ["-eo", "pid=,ppid=,pgid="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1_500,
    });
  } catch {
    return { pgids: [], pids: [] };
  }
  const childrenByParent = new Map<number, number[]>();
  const pgidByPid = new Map<number, number>();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/u.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    const ppid = Number.parseInt(match[2]!, 10);
    const pgid = Number.parseInt(match[3]!, 10);
    if (
      !Number.isInteger(pid) ||
      !Number.isInteger(ppid) ||
      !Number.isInteger(pgid)
    ) {
      continue;
    }
    pgidByPid.set(pid, pgid);
    const list = childrenByParent.get(ppid);
    if (list) list.push(pid);
    else childrenByParent.set(ppid, [pid]);
  }
  const selfPid = process.pid;
  const selfPgid = ownProcessGroupId();
  const visited = new Set<number>([rootPid]);
  const queue: number[] = [...(childrenByParent.get(rootPid) ?? [])];
  const pids: number[] = [];
  const pgidSet = new Set<number>();
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current) || current === selfPid || current <= 1) continue;
    visited.add(current);
    pids.push(current);
    const pgid = pgidByPid.get(current);
    if (
      pgid !== undefined &&
      pgid > 1 &&
      pgid !== rootPid &&
      pgid !== selfPgid
    ) {
      pgidSet.add(pgid);
    }
    const nextChildren = childrenByParent.get(current);
    if (nextChildren) queue.push(...nextChildren);
  }
  return { pgids: [...pgidSet], pids };
}

function signalPidList(
  snapshot: DescendantSnapshotV1,
  signal: "SIGTERM" | "SIGKILL",
): void {
  for (const pgid of snapshot.pgids) {
    try {
      process.kill(-pgid, signal);
    } catch {
      // Group already exited or inaccessible.
    }
  }
  for (const pid of snapshot.pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited or inaccessible.
    }
  }
}

function anyDescendantAlive(snapshot: DescendantSnapshotV1): boolean {
  for (const pid of snapshot.pids) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    }
  }
  return false;
}

function signalTree(
  child: ChildProcess,
  platform: NodeJS.Platform,
  signal: "SIGTERM" | "SIGKILL",
  descendants?: DescendantSnapshotV1,
): void {
  if (child.pid === undefined) return;
  if (platform === "win32") {
    if (child.exitCode !== null && signal === "SIGTERM") return;
    try {
      execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 3_000,
        windowsHide: true,
      });
    } catch {
      // Process already exited or taskkill unavailable.
    }
    return;
  }
  const captured =
    descendants ?? collectDescendantPidsAndGroups(child.pid, platform);
  try {
    // The child leads its own process group: signal everything it started,
    // including any children still alive after the direct shell exits.
    process.kill(-child.pid, signal);
  } catch {
    if (child.exitCode === null) {
      try {
        child.kill(signal);
      } catch {
        // Process already exited.
      }
    }
  }
  signalPidList(captured, signal);
}

function formatIdleDuration(ms: number): string {
  if (ms >= 1_000) {
    const seconds = Math.round(ms / 1_000);
    return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  }
  return `${Math.max(1, Math.round(ms))}ms`;
}

export function createHostCommandRunner(
  options: {
    readonly defaultIdleTimeoutMs?: number;
    readonly platform?: NodeJS.Platform;
    readonly postExitSettleMs?: number;
    readonly postSigkillCeilingMs?: number;
    readonly shutdownPollMs?: number;
    readonly env?: () => NodeJS.ProcessEnv;
    readonly shell?: HostShellV1;
    readonly sigtermGraceMs?: number;
  } = {},
): HostCommandRunnerV1 {
  const platform = options.platform ?? process.platform;
  const shell = options.shell ?? resolveHostShell({ platform });
  const defaultIdleTimeoutMs =
    options.defaultIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const sigtermGraceMs = options.sigtermGraceMs ?? DEFAULT_SIGTERM_GRACE_MS;
  const postExitSettleMs =
    options.postExitSettleMs ?? DEFAULT_POST_EXIT_SETTLE_MS;
  const postSigkillCeilingMs =
    options.postSigkillCeilingMs ?? DEFAULT_POST_SIGKILL_CEILING_MS;
  const shutdownPollMs = Math.max(
    5,
    options.shutdownPollMs ?? DEFAULT_SHUTDOWN_POLL_MS,
  );
  const env = (): NodeJS.ProcessEnv =>
    buildHostCommandEnv(options.env?.() ?? process.env);
  const start = (
    folder: string,
    command: string,
    stdinMode: "ignore" | "pipe",
  ): ChildProcess =>
    spawn(shell.file, [...shell.args(command)], {
      cwd: folder,
      detached: platform !== "win32",
      env: env(),
      stdio: [stdinMode, "pipe", "pipe"],
      windowsHide: true,
      ...(shell.verbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
  const handleFor = (child: ChildProcess): SandboxProcessHandleV1 => {
    return {
      kill(signal?: NodeJS.Signals) {
        const snapshot =
          child.pid !== undefined && platform !== "win32"
            ? collectDescendantPidsAndGroups(child.pid, platform)
            : undefined;
        if (signal === "SIGKILL") {
          signalTree(child, platform, "SIGKILL", snapshot);
          return;
        }
        signalTree(child, platform, "SIGTERM", snapshot);
        if (platform !== "win32") {
          const escalation = setTimeout(() => {
            signalTree(child, platform, "SIGKILL", snapshot);
          }, sigtermGraceMs);
          escalation.unref?.();
        }
      },
      onData(listener) {
        const out = (data: Buffer): void =>
          listener(data.toString("utf8"), "stdout");
        const err = (data: Buffer): void =>
          listener(data.toString("utf8"), "stderr");
        child.stdout?.on("data", out);
        child.stderr?.on("data", err);
        return () => {
          child.stdout?.off("data", out);
          child.stderr?.off("data", err);
        };
      },
      onExit(listener) {
        let done = false;
        const exit = (
          code: number | null,
          signalName: NodeJS.Signals | null,
        ): void => {
          if (done) return;
          done = true;
          listener(code, signalName);
        };
        const failed = (): void => exit(127, null);
        child.on("close", exit);
        child.on("error", failed);
        return () => {
          child.off("close", exit);
          child.off("error", failed);
        };
      },
      ...(child.pid !== undefined ? { pid: child.pid } : {}),
      write(data) {
        if (child.stdin && !child.stdin.destroyed) child.stdin.write(data);
      },
    };
  };
  return {
    shell,
    spawn(folder, command) {
      if (!existsSync(folder) || !statSync(folder).isDirectory())
        throw new Error(`The project folder ${folder} is not available.`);
      return handleFor(start(folder, command, "pipe"));
    },
    run(folder, command, runOptions) {
      if (!existsSync(folder) || !statSync(folder).isDirectory()) {
        return Promise.resolve({
          exitCode: 1,
          output: `The project folder ${folder} is not available.`,
          timedOut: false,
          truncated: false,
        });
      }
      if (runOptions.signal?.aborted) {
        return Promise.resolve({
          exitCode: 130,
          output: "Stopped before it started.",
          timedOut: false,
          truncated: false,
        });
      }
      const limit = runOptions.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const effectiveTimeoutMs =
        runOptions.explicitTimeoutMs ?? runOptions.timeoutMs;
      const effectiveIdleMs = resolveHostIdleTimeoutMs(
        command,
        effectiveTimeoutMs,
        {
          defaultIdleTimeoutMs,
          explicitTimeout:
            runOptions.explicitTimeout === true ||
            runOptions.explicitTimeoutMs !== undefined,
          ...(runOptions.idleTimeoutMs !== undefined
            ? { idleTimeoutMs: runOptions.idleTimeoutMs }
            : {}),
        },
      );
      return new Promise<SandboxResultV1>((resolvePromise) => {
        const startedAtMs = Date.now();
        const child = start(folder, command, "ignore");
        const digestCapture = new StreamFailureDigestCapture({
          maxOutputBytes: limit,
        });
        let timedOut = false;
        let idleTimedOut = false;
        let childExited = false;
        let childClosed = false;
        let exitCode: number | null = null;
        let exitSignal: NodeJS.Signals | null = null;
        let terminating = false;
        let groupShutdownDone = false;
        let settled = false;
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        let wallTimer: ReturnType<typeof setTimeout> | undefined;
        let escalationTimer: ReturnType<typeof setTimeout> | undefined;
        let shutdownPollTimer: ReturnType<typeof setInterval> | undefined;
        let postSigkillCeilingTimer: ReturnType<typeof setTimeout> | undefined;
        let postGroupCloseDrainTimer: ReturnType<typeof setTimeout> | undefined;
        let postExitTimer: ReturnType<typeof setTimeout> | undefined;

        const clearIdleTimer = (): void => {
          if (idleTimer !== undefined) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
          }
        };

        const clearWallTimer = (): void => {
          if (wallTimer !== undefined) {
            clearTimeout(wallTimer);
            wallTimer = undefined;
          }
        };

        const clearPostExitTimer = (): void => {
          if (postExitTimer !== undefined) {
            clearTimeout(postExitTimer);
            postExitTimer = undefined;
          }
        };

        const clearShutdownTrackingTimers = (): void => {
          if (escalationTimer !== undefined) {
            clearTimeout(escalationTimer);
            escalationTimer = undefined;
          }
          if (shutdownPollTimer !== undefined) {
            clearInterval(shutdownPollTimer);
            shutdownPollTimer = undefined;
          }
          if (postSigkillCeilingTimer !== undefined) {
            clearTimeout(postSigkillCeilingTimer);
            postSigkillCeilingTimer = undefined;
          }
        };

        const clearPostGroupCloseDrainTimer = (): void => {
          if (postGroupCloseDrainTimer !== undefined) {
            clearTimeout(postGroupCloseDrainTimer);
            postGroupCloseDrainTimer = undefined;
          }
        };

        const collect =
          (stream: "stdout" | "stderr") =>
          (data: Buffer): void => {
            resetIdleTimer();
            runOptions.onOutput?.(data.toString("utf8"), stream);
            digestCapture.add(data, stream);
          };

        const onStdout = collect("stdout");
        const onStderr = collect("stderr");

        const finish = (
          code: number | null,
          signalName: NodeJS.Signals | null,
          extra = "",
        ): void => {
          if (settled) return;
          settled = true;
          clearWallTimer();
          clearIdleTimer();
          clearPostExitTimer();
          clearShutdownTrackingTimers();
          clearPostGroupCloseDrainTimer();
          runOptions.signal?.removeEventListener("abort", onAbort);
          child.stdout?.off("data", onStdout);
          child.stderr?.off("data", onStderr);

          const aborted = runOptions.signal?.aborted === true;
          const durationMs = Math.max(0, Date.now() - startedAtMs);
          const resolvedCode = timedOut
            ? 124
            : aborted
              ? code && code !== 0
                ? code
                : 130
              : (code ?? (signalName ? 137 : 1));
          const timeoutReason: CommandTimeoutReasonV1 | null = timedOut
            ? idleTimedOut
              ? "idle"
              : "wall"
            : aborted
              ? "aborted"
              : null;
          const finalized = digestCapture.finalize({
            command,
            durationMs,
            exitCode: resolvedCode,
            signal: signalName,
            timedOut,
            timeoutReason,
          });
          const baseOutput = finalized.truncated
            ? `${finalized.output}\n[output truncated]`
            : finalized.output;
          const idleNotice = idleTimedOut
            ? `Command produced no output for ${formatIdleDuration(effectiveIdleMs)} and was stopped (it may be a dev server, watcher, interactive prompt, or hung browser test). Use code.process_start for long-running servers or pass non-interactive / single-run flags.`
            : "";
          const suffix =
            idleNotice || extra || (aborted && !timedOut ? "Stopped." : "");
          const output = suffix
            ? baseOutput
              ? `${baseOutput}\n${suffix.replace(/^\n/u, "")}`
              : suffix.replace(/^\n/u, "")
            : baseOutput;
          resolvePromise({
            digest: finalized.digest,
            durationMs,
            exitCode: resolvedCode,
            output,
            redactedLines: finalized.redactedLines,
            signal: signalName,
            timedOut,
            timeoutReason,
            truncated: finalized.truncated,
          });
        };

        /** Ends this call but leaves the process to its new owner. */
        const handOver = (backgroundProcessId: string): void => {
          if (settled || terminating) return;
          settled = true;
          clearWallTimer();
          clearIdleTimer();
          clearPostExitTimer();
          runOptions.signal?.removeEventListener("abort", onAbort);
          child.stdout?.off("data", onStdout);
          child.stderr?.off("data", onStderr);
          const durationMs = Math.max(0, Date.now() - startedAtMs);
          // Reported as timed out, so nothing can mistake it for a pass.
          const finalized = digestCapture.finalize({
            command,
            durationMs,
            exitCode: 124,
            signal: null,
            timedOut: true,
            timeoutReason: "wall",
          });
          resolvePromise({
            backgroundProcessId,
            durationMs,
            exitCode: 124,
            output: finalized.output,
            redactedLines: finalized.redactedLines,
            signal: null,
            timedOut: true,
            timeoutReason: "wall",
            truncated: finalized.truncated,
          });
        };

        const completeGroupShutdown = (): void => {
          if (settled || groupShutdownDone) return;
          groupShutdownDone = true;
          clearShutdownTrackingTimers();
          if (childClosed) {
            finish(exitCode, exitSignal);
            return;
          }
          clearPostGroupCloseDrainTimer();
          postGroupCloseDrainTimer = setTimeout(() => {
            postGroupCloseDrainTimer = undefined;
            if (settled) return;
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish(exitCode, exitSignal);
          }, DEFAULT_POST_GROUP_CLOSE_DRAIN_MS);
        };

        let trackedDescendants: DescendantSnapshotV1 = {
          pgids: [],
          pids: [],
        };

        const checkGroupDead = (): void => {
          if (settled || !terminating || groupShutdownDone) return;
          if (platform === "win32" || child.pid === undefined) {
            completeGroupShutdown();
            return;
          }
          const probe = probeProcessGroup(child.pid);
          const descendantsAlive = anyDescendantAlive(trackedDescendants);
          // Darwin can return EPERM while a killed group is still exiting.
          // Poll until ESRCH or the existing ceiling, even with closed pipes.
          if (probe === "eperm" && platform === "darwin") return;
          if ((probe === "dead" || probe === "eperm") && !descendantsAlive) {
            completeGroupShutdown();
          }
        };

        const terminateTree = (): void => {
          if (settled || terminating) return;
          terminating = true;
          clearWallTimer();
          clearIdleTimer();
          clearPostExitTimer();
          if (platform !== "win32" && child.pid !== undefined) {
            trackedDescendants = collectDescendantPidsAndGroups(
              child.pid,
              platform,
            );
          }
          signalTree(child, platform, "SIGTERM", trackedDescendants);
          if (platform === "win32" || child.pid === undefined) {
            completeGroupShutdown();
            return;
          }
          const groupPid = child.pid;
          shutdownPollTimer = setInterval(checkGroupDead, shutdownPollMs);
          escalationTimer = setTimeout(() => {
            escalationTimer = undefined;
            if (settled || groupShutdownDone) return;
            const probe = probeProcessGroup(groupPid);
            const descendantsAlive = anyDescendantAlive(trackedDescendants);
            if (
              (probe === "dead" ||
                (probe === "eperm" && platform !== "darwin")) &&
              !descendantsAlive
            ) {
              completeGroupShutdown();
              return;
            }
            if (probe === "alive" || descendantsAlive) {
              signalTree(child, platform, "SIGKILL", trackedDescendants);
            }
            checkGroupDead();
            if (!settled && !groupShutdownDone) {
              postSigkillCeilingTimer = setTimeout(() => {
                postSigkillCeilingTimer = undefined;
                completeGroupShutdown();
              }, postSigkillCeilingMs);
            }
          }, sigtermGraceMs);
        };

        const resetIdleTimer = (): void => {
          clearIdleTimer();
          if (
            settled ||
            terminating ||
            effectiveIdleMs <= 0 ||
            !Number.isFinite(effectiveIdleMs)
          ) {
            return;
          }
          idleTimer = setTimeout(() => {
            idleTimer = undefined;
            if (settled || terminating) return;
            idleTimedOut = true;
            timedOut = true;
            terminateTree();
          }, effectiveIdleMs);
        };

        child.stdout?.on("data", onStdout);
        child.stderr?.on("data", onStderr);

        resetIdleTimer();
        wallTimer = setTimeout(() => {
          wallTimer = undefined;
          if (settled || terminating) return;
          const stop = (): void => {
            if (settled || terminating) return;
            timedOut = true;
            terminateTree();
          };
          if (!runOptions.onTimeLimit || childExited) {
            stop();
            return;
          }
          void runOptions
            .onTimeLimit(handleFor(child), digestCapture.preview())
            .then((id) => {
              if (id === undefined) stop();
              else handOver(id);
            }, stop);
        }, effectiveTimeoutMs);
        const onAbort = (): void => terminateTree();
        runOptions.signal?.addEventListener("abort", onAbort, { once: true });

        child.on("error", (error) =>
          finish(127, null, `Could not start ${shell.label}: ${error.message}`),
        );
        child.on("exit", (code, signalName) => {
          childExited = true;
          exitCode = code;
          exitSignal = signalName;
          if (settled) return;
          if (terminating) {
            checkGroupDead();
            return;
          }
          if (postExitTimer !== undefined) return;
          // Guard against orphaned grandchildren (e.g. setsid dev servers or
          // browser workers) holding stdout/stderr pipes open after the shell
          // exits so `run()` can never hang indefinitely on `close`.
          postExitTimer = setTimeout(() => {
            postExitTimer = undefined;
            if (settled || terminating) return;
            terminateTree();
          }, postExitSettleMs);
          postExitTimer.unref?.();
        });
        child.on("close", (code, signalName) => {
          childClosed = true;
          if (!childExited) {
            childExited = true;
            exitCode = code;
            exitSignal = signalName;
          }
          if (settled) return;
          if (terminating) {
            if (groupShutdownDone) {
              finish(exitCode, exitSignal);
            } else {
              checkGroupDead();
            }
            return;
          }
          finish(code, signalName);
        });
      });
    },
  };
}
