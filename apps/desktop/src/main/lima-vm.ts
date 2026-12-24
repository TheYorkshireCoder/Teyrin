import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  mergeMacOsPathEntries,
  MACOS_STANDARD_BIN_DIRS,
  MACOS_USER_BIN_SUFFIXES,
  resolveMacOsBinary,
} from "./macos-path.js";

/*
 * Locked-down Lima ARM64 Ubuntu 24.04 VM lifecycle controller for macOS Apple
 * Silicon. Uses Apple Virtualization (`vmType: vz`), zero host filesystem mounts
 * (`mounts: []`), a 2-3 GiB memory cap, and automatic idle shutdown so code
 * execution stays isolated from the owner's Mac home directory and memory.
 */

export const DEFAULT_LIMA_INSTANCE_NAME = "teyrin-sandbox";
export const DEFAULT_LIMA_MEMORY_GIB = 3;
export const DEFAULT_LIMA_CPUS = 2;
export const DEFAULT_LIMA_DISK_GIB = 20;
export const DEFAULT_LIMA_IDLE_STOP_MS = 10 * 60_000;
export const LIMA_SANDBOX_USER = "teyrin-code";
export const LIMA_SANDBOX_ROOT = `/home/${LIMA_SANDBOX_USER}/workspaces`;

const SAFE_LIMA_HOST_ENV_KEYS = new Set([
  "HOME",
  "LANG",
  "LC_ALL",
  "LIMA_HOME",
  "LOGNAME",
  "TMPDIR",
  "USER",
]);

export interface LimaRunResultV1 {
  readonly exitCode: number;
  readonly output: string;
}

export interface LimaPauseIdleResultV1 {
  readonly activeOperations: number;
  readonly paused: boolean;
  readonly reason: string;
  readonly skippedReason?: "active_operations" | "not_running";
}

export interface LimaPauseIdleOptionsV1 {
  readonly force?: boolean;
}

export type LimaCommandRunner = (
  command: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly input?: Buffer;
    readonly timeoutMs: number;
  },
) => Promise<LimaRunResultV1>;

/**
 * Generates a hardened Lima instance configuration YAML for an isolated
 * Ubuntu 24.04 VM (`vz`, ARM64 by default, zero host mounts, 2-3 GiB RAM cap).
 */
export function buildLimaInstanceConfigYaml(
  options: {
    readonly arch?: "aarch64" | "x86_64";
    readonly cpus?: number;
    readonly diskGiB?: number;
    readonly memoryGiB?: number;
  } = {},
): string {
  const arch = options.arch ?? "aarch64";
  const cpus = Math.max(
    1,
    Math.min(8, Math.trunc(options.cpus ?? DEFAULT_LIMA_CPUS)),
  );
  const memoryGiB = Math.max(
    2,
    Math.min(3, Math.trunc(options.memoryGiB ?? DEFAULT_LIMA_MEMORY_GIB)),
  );
  const diskGiB = Math.max(
    10,
    Math.min(100, Math.trunc(options.diskGiB ?? DEFAULT_LIMA_DISK_GIB)),
  );
  const imageArch = arch === "x86_64" ? "amd64" : "arm64";
  const imageLocation = `https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-${imageArch}.img`;

  return [
    `vmType: "vz"`,
    `arch: "${arch}"`,
    `images:`,
    `  - location: "${imageLocation}"`,
    `    arch: "${arch}"`,
    `cpus: ${cpus}`,
    `memory: "${memoryGiB}GiB"`,
    `disk: "${diskGiB}GiB"`,
    `mounts: []`,
    `ssh:`,
    `  loadDotSSHPubKeys: false`,
    `  forwardAgent: false`,
    `containerd:`,
    `  system: false`,
    `  user: false`,
    `portForwards:`,
    `  - guestIP: "0.0.0.0"`,
    `    ignore: true`,
    `provision:`,
    `  - mode: system`,
    `    script: |`,
    `      #!/bin/bash`,
    `      set -euo pipefail`,
    `      id ${LIMA_SANDBOX_USER} >/dev/null 2>&1 || useradd --create-home --shell /bin/bash ${LIMA_SANDBOX_USER}`,
    `      id teyrin >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin teyrin`,
    `      install -d -o ${LIMA_SANDBOX_USER} -g ${LIMA_SANDBOX_USER} -m 0700 ${LIMA_SANDBOX_ROOT}`,
    `      install -d -o root -g root -m 0755 /opt/teyrin/bin`,
    `      if [ ! -f /home/${LIMA_SANDBOX_USER}/.teyrin-sandbox-v1 ]; then`,
    `        runuser -u ${LIMA_SANDBOX_USER} -- git config --global user.name "Teyrin" || true`,
    `        runuser -u ${LIMA_SANDBOX_USER} -- git config --global user.email "teyrin@localhost" || true`,
    `        runuser -u ${LIMA_SANDBOX_USER} -- git config --global init.defaultBranch main || true`,
    `        runuser -u ${LIMA_SANDBOX_USER} -- git config --global core.hooksPath /dev/null || true`,
    `        install -o ${LIMA_SANDBOX_USER} -g ${LIMA_SANDBOX_USER} -m 0600 /dev/null /home/${LIMA_SANDBOX_USER}/.teyrin-sandbox-v1`,
    `      fi`,
    ...LIMA_USERNS_SETUP_LINES.map((line) => `      ${line}`),
    ``,
  ].join("\n");
}

/**
 * Resolves the `limactl` executable path on macOS (Homebrew `/opt/homebrew/bin`,
 * `/usr/local/bin`, or `PATH`).
 */
export function resolveLimactlPath(
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly fileExists?: (filePath: string) => boolean;
    readonly homeDir?: string;
    readonly limactlPath?: string;
    readonly platform?: NodeJS.Platform;
  } = {},
): string {
  if (options.limactlPath) {
    return options.limactlPath;
  }
  const resolved = resolveMacOsBinary("limactl", {
    ...(options.env ? { env: options.env } : {}),
    extraPaths: ["/opt/homebrew/bin/limactl", "/usr/local/bin/limactl"],
    ...(options.fileExists ? { fileExists: options.fileExists } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
  });
  return resolved ?? "limactl";
}

/**
 * Builds a minimal host environment for invoking `limactl` or macOS `/usr/bin/tar`,
 * stripping all provider API keys and secrets.
 */
export function buildSafeLimaHostEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && SAFE_LIMA_HOST_ENV_KEYS.has(key)) {
      env[key] = value;
    }
  }
  const home = (source["HOME"] ?? "").trim();
  const userDirs = home
    ? MACOS_USER_BIN_SUFFIXES.map(
        (suffix) => `${home.replace(/\/+$/u, "")}/${suffix}`,
      )
    : [];
  env["PATH"] = mergeMacOsPathEntries(source["PATH"], [
    ...MACOS_STANDARD_BIN_DIRS,
    ...userDirs,
  ]);
  return env;
}

function defaultLimaCommandRunner(
  command: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly input?: Buffer;
    readonly timeoutMs: number;
  },
): Promise<LimaRunResultV1> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let total = 0;
    const cap = 256 * 1024;
    const collect = (chunk: Buffer) => {
      if (total >= cap) return;
      const take = chunk.subarray(0, cap - total);
      chunks.push(take);
      total += take.byteLength;
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill error on timeout.
      }
    }, options.timeoutMs);
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === "ENOENT") {
        reject(
          new Error(
            "Lima (limactl) is required for the isolated macOS coding sandbox. Install it with: brew install lima",
          ),
        );
        return;
      }
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        output: Buffer.concat(chunks).toString("utf8"),
      });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? Buffer.alloc(0));
  });
}

function parseLimaInstanceStatus(
  jsonLines: string,
  instanceName: string,
): "Running" | "Stopped" | "Missing" {
  for (const rawLine of jsonLines.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as {
        readonly name?: unknown;
        readonly status?: unknown;
      };
      if (parsed.name !== instanceName) continue;
      if (parsed.status === "Running") return "Running";
      return "Stopped";
    } catch {
      // Skip non-JSON diagnostic lines.
    }
  }
  return "Missing";
}

export class LimaVmController {
  readonly #arch: "aarch64" | "x86_64";
  readonly #configDir: string;
  readonly #idleStopMs: number;
  readonly #instanceName: string;
  readonly #limactlOverride: string | undefined;
  readonly #memoryGiB: number;
  readonly #runCommand: LimaCommandRunner;

  #activeOperations = 0;
  #idleTimer: NodeJS.Timeout | undefined;
  #lastPausedAt: string | undefined;
  #lastPauseReason: string | undefined;
  #ready: Promise<void> | undefined;
  #running = false;

  public constructor(
    options: {
      readonly arch?: "aarch64" | "x86_64";
      readonly configDir?: string;
      readonly idleStopMs?: number;
      readonly instanceName?: string;
      readonly limactlPath?: string;
      readonly memoryGiB?: number;
      readonly runCommand?: LimaCommandRunner;
    } = {},
  ) {
    this.#arch = options.arch ?? "aarch64";
    this.#configDir = options.configDir ?? join(tmpdir(), "teyrin-lima");
    this.#idleStopMs = Math.max(
      10,
      options.idleStopMs ?? DEFAULT_LIMA_IDLE_STOP_MS,
    );
    this.#instanceName = options.instanceName ?? DEFAULT_LIMA_INSTANCE_NAME;
    this.#limactlOverride = options.limactlPath;
    this.#memoryGiB = options.memoryGiB ?? DEFAULT_LIMA_MEMORY_GIB;
    this.#runCommand = options.runCommand ?? defaultLimaCommandRunner;
  }

  public get instanceName(): string {
    return this.#instanceName;
  }

  public get limactlPath(): string {
    return resolveLimactlPath(
      this.#limactlOverride ? { limactlPath: this.#limactlOverride } : {},
    );
  }

  public get activeOperations(): number {
    return this.#activeOperations;
  }

  public get isIdle(): boolean {
    return this.#activeOperations === 0;
  }

  public get lastPausedAt(): string | undefined {
    return this.#lastPausedAt;
  }

  public get lastPauseReason(): string | undefined {
    return this.#lastPauseReason;
  }

  public beginOperation(): void {
    this.#activeOperations += 1;
    this.#clearIdleTimer();
  }

  public endOperation(): void {
    if (this.#activeOperations > 0) {
      this.#activeOperations -= 1;
    }
    if (this.#activeOperations === 0) {
      this.#scheduleIdleStop();
    }
  }

  public ensureRunning(): Promise<void> {
    this.#clearIdleTimer();
    if (!this.#ready) {
      const pending = this.#ensureRunningImpl()
        .then(() => {
          if (this.#ready === pending) {
            this.#running = true;
            this.#lastPauseReason = undefined;
          }
        })
        .catch((error: unknown) => {
          if (this.#ready === pending) {
            this.#ready = undefined;
            this.#running = false;
          }
          throw error;
        });
      this.#ready = pending;
    }
    return this.#ready;
  }

  /**
   * Probes `limactl list --json` to determine whether this Lima VM instance is
   * currently running. Fails closed (`false`) if `limactl` is unavailable.
   */
  public async isVmRunning(): Promise<boolean> {
    try {
      const listResult = await this.#runCommand(
        this.limactlPath,
        ["list", "--json"],
        {
          env: buildSafeLimaHostEnv(),
          timeoutMs: 15_000,
        },
      );
      if (listResult.exitCode !== 0) {
        return this.#running;
      }
      const status = parseLimaInstanceStatus(
        listResult.output,
        this.#instanceName,
      );
      this.#running = status === "Running";
      return this.#running;
    } catch {
      return false;
    }
  }

  /**
   * Stops the Lima VM when no sandbox operations are active (or unconditionally
   * when `options.force` is `true`) to reclaim host unified memory for heavy
   * builds or under memory pressure.
   */
  public async pauseIdleVm(
    reason = "idle",
    options: LimaPauseIdleOptionsV1 = {},
  ): Promise<LimaPauseIdleResultV1> {
    const normalizedReason = reason.trim() || "idle";
    const force = options.force === true;
    if (this.#activeOperations > 0 && !force) {
      return {
        activeOperations: this.#activeOperations,
        paused: false,
        reason: normalizedReason,
        skippedReason: "active_operations",
      };
    }

    const running =
      this.#running || this.#ready !== undefined || (await this.isVmRunning());
    if (!running) {
      return {
        activeOperations: this.#activeOperations,
        paused: false,
        reason: normalizedReason,
        skippedReason: "not_running",
      };
    }

    await this.stopNow();
    this.#lastPauseReason = normalizedReason;
    this.#lastPausedAt = new Date().toISOString();
    return {
      activeOperations: this.#activeOperations,
      paused: true,
      reason: normalizedReason,
    };
  }

  public async stopNow(): Promise<void> {
    this.#clearIdleTimer();
    this.#ready = undefined;
    this.#running = false;
    try {
      await this.#runCommand(this.limactlPath, ["stop", this.#instanceName], {
        env: buildSafeLimaHostEnv(),
        timeoutMs: 30_000,
      });
    } catch {
      // Ignore stop failures during teardown or idle cleanup.
    }
  }

  public dispose(stopVm = false): void {
    this.#clearIdleTimer();
    if (stopVm) {
      void this.stopNow();
    }
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #scheduleIdleStop(): void {
    this.#clearIdleTimer();
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (this.#activeOperations === 0) {
        void this.stopNow();
      }
    }, this.#idleStopMs);
    this.#idleTimer.unref();
  }

  async #ensureRunningImpl(): Promise<void> {
    const env = buildSafeLimaHostEnv();
    const listResult = await this.#runCommand(
      this.limactlPath,
      ["list", "--json"],
      {
        env,
        timeoutMs: 15_000,
      },
    );
    const status = parseLimaInstanceStatus(
      listResult.output,
      this.#instanceName,
    );

    if (status === "Missing") {
      mkdirSync(this.#configDir, { recursive: true });
      const yamlPath = join(this.#configDir, `${this.#instanceName}.yaml`);
      writeFileSync(
        yamlPath,
        buildLimaInstanceConfigYaml({
          arch: this.#arch,
          memoryGiB: this.#memoryGiB,
        }),
        { encoding: "utf8", mode: 0o600 },
      );
      const created = await this.#runCommand(
        this.limactlPath,
        ["start", `--name=${this.#instanceName}`, "--tty=false", yamlPath],
        {
          env,
          timeoutMs: 5 * 60_000,
        },
      );
      if (created.exitCode !== 0) {
        throw new Error(
          `The macOS coding VM could not be created: ${created.output.slice(0, 300)}`,
        );
      }
    } else if (status === "Stopped") {
      const started = await this.#runCommand(
        this.limactlPath,
        ["start", "--tty=false", this.#instanceName],
        {
          env,
          timeoutMs: 2 * 60_000,
        },
      );
      if (started.exitCode !== 0) {
        throw new Error(
          `The macOS coding VM could not start: ${started.output.slice(0, 300)}`,
        );
      }
    }

    const setup = [
      "set -eu",
      `id ${LIMA_SANDBOX_USER} >/dev/null 2>&1 || useradd --create-home --shell /bin/bash ${LIMA_SANDBOX_USER}`,
      `install -d -o ${LIMA_SANDBOX_USER} -g ${LIMA_SANDBOX_USER} -m 0700 ${LIMA_SANDBOX_ROOT}`,
      `if [ ! -f /home/${LIMA_SANDBOX_USER}/.teyrin-sandbox-v1 ]; then`,
      `  runuser -u ${LIMA_SANDBOX_USER} -- git config --global user.name "Teyrin"`,
      `  runuser -u ${LIMA_SANDBOX_USER} -- git config --global user.email "teyrin@localhost"`,
      `  runuser -u ${LIMA_SANDBOX_USER} -- git config --global init.defaultBranch main`,
      `  runuser -u ${LIMA_SANDBOX_USER} -- git config --global core.hooksPath /dev/null`,
      `  install -o ${LIMA_SANDBOX_USER} -g ${LIMA_SANDBOX_USER} -m 0600 /dev/null /home/${LIMA_SANDBOX_USER}/.teyrin-sandbox-v1`,
      `fi`,
      ...LIMA_USERNS_SETUP_LINES,
      ...buildLimaSandboxSelfTestLines(LIMA_SANDBOX_USER),
    ].join("\n");

    const bootstrap = await this.#runCommand(
      this.limactlPath,
      [
        "shell",
        "--workdir",
        "/",
        this.#instanceName,
        "--",
        "sudo",
        "-n",
        "/bin/sh",
        "-s",
      ],
      {
        env,
        input: Buffer.from(setup, "utf8"),
        timeoutMs: 60_000,
      },
    );
    if (bootstrap.exitCode !== 0) {
      throw new Error(
        `The macOS coding sandbox could not be prepared: ${bootstrap.output.slice(0, 300)}`,
      );
    }
  }
}

/**
 * Ubuntu 24.04 stops unprivileged users from creating user namespaces, and the
 * sandbox's `unshare --map-current-user` needs one: without this every
 * sandboxed command fails with "write failed /proc/self/uid_map". The VM runs
 * nothing but the sandbox, so the restriction is lifted inside it, now and on
 * every boot. Network, mounts and host access stay as locked down as before.
 */
export const LIMA_USERNS_SETUP_LINES: readonly string[] = [
  `if [ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]; then`,
  `  printf 'kernel.apparmor_restrict_unprivileged_userns = 0\\n' > /etc/sysctl.d/60-teyrin-sandbox-userns.conf`,
  `  sysctl -q -w kernel.apparmor_restrict_unprivileged_userns=0`,
  `fi`,
];

/**
 * Proves the sandbox user can start the same isolated shell `run` uses
 * (own PID, mount and network namespaces) before any task depends on it.
 */
export function buildLimaSandboxSelfTestLines(user: string): readonly string[] {
  return [
    `if ! runuser -u ${user} -- /usr/bin/unshare --pid --fork --kill-child --map-current-user --mount-proc --net /bin/true; then`,
    `  echo "Teyrin sandbox self-test failed: the sandbox user cannot start an isolated shell." >&2`,
    `  exit 1`,
    `fi`,
  ];
}

export function defaultLimaConfigDir(userDataDirectory?: string): string {
  return userDataDirectory
    ? join(userDataDirectory, "lima")
    : join(homedir(), ".teyrin", "lima");
}
