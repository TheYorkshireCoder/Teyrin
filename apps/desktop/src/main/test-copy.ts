import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { withoutSecretEnv } from "./secret-env.js";

/**
 * A test copy is a second Teyrin running beside the owner's, so Teyrin can
 * open, look at and click through its own screens (UI and UX reviews, checks
 * of a change it built) without touching the owner's data.
 *
 * - Its profile is fixed by main (`desktop-test-copy` next to the owner's),
 *   never a path from a model, so it starts with no keys, chats or grants.
 * - Its windows say "Test copy" in the title.
 * - It is launched only after the owner approves, gets a secret-scrubbed
 *   environment, and is stopped with Stop, the halt hotkey, or on quit.
 */

export const TEST_COPY_SWITCH = "--teyrin-test-copy";
export const TEST_COPY_PROFILE_FOLDER = "desktop-test-copy";
export const TEST_COPY_TITLE_PREFIX = "Test copy — ";

export type TestCopySourceV1 = "installed" | "workspace";

export interface TestCopyLaunchPlanV1 {
  readonly args: readonly string[];
  readonly command: string;
  readonly cwd: string;
  /** What the owner's approval card says will open. */
  readonly description: string;
  readonly source: TestCopySourceV1;
}

/** Whether this process was started as a test copy. */
export function isTestCopyLaunch(argv: readonly string[]): boolean {
  return argv.includes(TEST_COPY_SWITCH);
}

/**
 * The test copy's own profile folder: beside the owner's profile folder,
 * never inside it, so nothing in the owner's profile is reachable.
 */
export function testCopyUserDataDir(ownerUserDataDir: string): string {
  return join(dirname(ownerUserDataDir), TEST_COPY_PROFILE_FOLDER);
}

export function testCopyWindowTitle(title: string): string {
  const trimmed = title.trim() || "Teyrin";
  return trimmed.startsWith(TEST_COPY_TITLE_PREFIX)
    ? trimmed
    : `${TEST_COPY_TITLE_PREFIX}${trimmed}`;
}

/** Where a checkout's Electron and built main file are, on macOS. */
export function workspaceTestCopyPaths(
  workspaceRoot: string,
  platform: NodeJS.Platform = process.platform,
): {
  readonly appDir: string;
  readonly electron: string;
  readonly main: string;
} {
  const appDir = join(workspaceRoot, "apps", "desktop");
  const electronDist = join(appDir, "node_modules", "electron", "dist");
  const electron =
    platform === "darwin"
      ? join(electronDist, "Electron.app", "Contents", "MacOS", "Electron")
      : platform === "win32"
        ? join(electronDist, "electron.exe")
        : join(electronDist, "electron");
  return {
    appDir,
    electron,
    main: join(appDir, "dist", "main", "main.js"),
  };
}

/**
 * Works out what to start. "installed" runs this same Teyrin binary;
 * "workspace" runs the build in a Teyrin checkout the owner granted, which
 * is how Teyrin looks at a change it has just made (build it first).
 */
export function planTestCopyLaunch(input: {
  readonly execPath: string;
  readonly exists?: (path: string) => boolean;
  readonly isPackaged: boolean;
  readonly platform?: NodeJS.Platform;
  readonly source: TestCopySourceV1;
  readonly workspaceRoot?: string;
}): TestCopyLaunchPlanV1 {
  const exists = input.exists ?? existsSync;
  if (input.source === "installed") {
    if (!input.isPackaged) {
      throw new Error(
        'This Teyrin is a development build, so there is no installed copy to start. Use source "workspace" with the Teyrin checkout instead.',
      );
    }
    return {
      args: [TEST_COPY_SWITCH],
      command: input.execPath,
      cwd: dirname(input.execPath),
      description:
        "a test copy of this installed Teyrin, with its own empty profile",
      source: "installed",
    };
  }
  const root = input.workspaceRoot;
  if (!root || !isAbsolute(root)) {
    throw new Error(
      "Choose the Teyrin checkout to run: a workspace folder the owner granted.",
    );
  }
  const paths = workspaceTestCopyPaths(resolve(root), input.platform);
  if (!exists(paths.main)) {
    throw new Error(
      `${root} has no built Teyrin (apps/desktop/dist/main/main.js). Build it first with "corepack pnpm --filter @teyrin/desktop build".`,
    );
  }
  if (!exists(paths.electron)) {
    throw new Error(
      `${root} has no Electron in apps/desktop/node_modules. Install the checkout's dependencies first.`,
    );
  }
  return {
    args: [paths.appDir, TEST_COPY_SWITCH],
    command: paths.electron,
    cwd: paths.appDir,
    description: `a test copy of the Teyrin build in ${root}, with its own empty profile`,
    source: "workspace",
  };
}

/** Electron and Node switches a test copy must not inherit from this app. */
const TEST_COPY_DROPPED_ENV = new Set<string>([
  "ELECTRON_RUN_AS_NODE",
  "ELECTRON_NO_ATTACH_CONSOLE",
  "ELECTRON_ENABLE_LOGGING",
  "NODE_OPTIONS",
  "NODE_CHANNEL_FD",
  "NODE_UNIQUE_ID",
]);

/** The owner's environment without credentials or Teyrin's own variables. */
export function buildTestCopyEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = withoutSecretEnv(source, TEST_COPY_DROPPED_ENV);
  for (const name of Object.keys(env)) {
    if (name.toUpperCase().startsWith("TEYRIN_")) delete env[name];
  }
  return env;
}

export type TestCopySpawnV1 = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly detached: boolean;
    readonly env: NodeJS.ProcessEnv;
    readonly stdio: "ignore";
  },
) => Pick<ChildProcess, "exitCode" | "kill" | "once" | "pid">;

export type TestCopyExecFileV1 = (
  file: string,
  args: readonly string[],
  options: { readonly windowsHide?: boolean },
  callback: (error: Error | null) => void,
) => void;

/** Starts and stops the one test copy Teyrin may have running. */
export class TestCopyProcessV1 {
  readonly #spawn: TestCopySpawnV1;
  readonly #env: () => NodeJS.ProcessEnv;
  readonly #platform: NodeJS.Platform;
  readonly #execFile: TestCopyExecFileV1;
  #child: ReturnType<TestCopySpawnV1> | undefined;
  #plan: TestCopyLaunchPlanV1 | undefined;

  public constructor(
    options: {
      readonly env?: () => NodeJS.ProcessEnv;
      readonly execFile?: TestCopyExecFileV1;
      readonly platform?: NodeJS.Platform;
      readonly spawn?: TestCopySpawnV1;
    } = {},
  ) {
    this.#spawn =
      options.spawn ??
      ((command, args, spawnOptions) =>
        spawn(command, [...args], spawnOptions));
    this.#env = options.env ?? (() => buildTestCopyEnv());
    this.#platform = options.platform ?? process.platform;
    this.#execFile =
      options.execFile ??
      ((file, args, execOptions, callback) => {
        execFile(file, [...args], execOptions, callback);
      });
  }

  /** The running copy's process id, if one is running. */
  public get pid(): number | undefined {
    const child = this.#child;
    if (!child || child.exitCode !== null || !child.pid) return undefined;
    return child.pid;
  }

  public get plan(): TestCopyLaunchPlanV1 | undefined {
    return this.pid === undefined ? undefined : this.#plan;
  }

  /** Starts the copy, replacing one already running. */
  public start(plan: TestCopyLaunchPlanV1): number {
    this.stop();
    const child = this.#spawn(plan.command, plan.args, {
      cwd: plan.cwd,
      // Its own process group, so Stop ends the copy and all its helpers.
      detached: this.#platform !== "win32",
      env: this.#env(),
      stdio: "ignore",
    });
    if (!child.pid) {
      throw new Error("The test copy did not start.");
    }
    child.once("exit", () => {
      if (this.#child === child) {
        this.#child = undefined;
        this.#plan = undefined;
      }
    });
    this.#child = child;
    this.#plan = plan;
    return child.pid;
  }

  /** Ends the copy and its helper processes. Safe to call when none runs. */
  public stop(): boolean {
    const child = this.#child;
    this.#child = undefined;
    this.#plan = undefined;
    if (!child || child.exitCode !== null || !child.pid) return false;
    const pid = child.pid;
    if (this.#platform === "win32") {
      if (Number.isSafeInteger(pid) && pid > 0) {
        try {
          this.#execFile(
            "taskkill",
            ["/pid", String(pid), "/T", "/F"],
            { windowsHide: true },
            (error) => {
              if (error && child.exitCode === null) {
                try {
                  child.kill("SIGKILL");
                } catch {
                  // Already gone.
                }
              }
            },
          );
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      return true;
    }
    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        process.kill(-pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // Already gone.
        }
      }
    };
    signalGroup("SIGTERM");
    const force = setTimeout(() => {
      if (child.exitCode === null) signalGroup("SIGKILL");
    }, 3_000);
    force.unref?.();
    return true;
  }
}
