import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { posix as posixPath, win32 as win32Path } from "node:path";

import type {
  LimaPauseIdleOptionsV1,
  LimaPauseIdleResultV1,
  LimaVmController,
} from "./lima-vm.js";

/*
 * Stage H4 — Local Resource & Memory-Pressure Manager.
 *
 * Pure Node/TypeScript module (zero Electron imports) tuned for 16 GB unified
 * memory Apple Silicon Macs (and cross-platform Windows/Linux hosts):
 *   1. Enforces a single active local inference model lease at a time via a
 *      serialized async mutex queue, unloading the prior model before loading
 *      another.
 *   2. Computes measured safe local context windows (8K–16K default on <=16 GB,
 *      8K under "warn", 4K under "critical" — never blind 128K defaults).
 *   3. Monitors macOS `memory_pressure -Q` & `sysctl vm.swapusage` (or OS RAM
 *      ratio on Windows/Linux) and automatically unloads idle local models and
 *      pauses the idle Lima VM under critical pressure or high swap.
 *   4. Guards heavy Xcode, Android emulator, Gradle, and native clang++ build
 *      workloads by unloading local models, pausing the idle Lima VM (without
 *      forcibly killing active sandbox commands unless forced), and holding a
 *      build reservation until released.
 *   5. Validates optional external-SSD storage for models & repositories while
 *      strictly enforcing that app binaries, SQLite databases, and encrypted
 *      secrets (`userData` / `safeStorage`) remain on the internal system drive.
 */

export const DEFAULT_LOW_MEMORY_THRESHOLD_MB = 18_432;
export const DEFAULT_MEDIUM_MEMORY_THRESHOLD_MB = 36_864;
export const DEFAULT_16GB_NORMAL_CONTEXT_TOKENS = 16_384;
export const DEFAULT_16GB_LARGE_MODEL_CONTEXT_TOKENS = 8_192;
export const DEFAULT_LARGE_MODEL_MEMORY_MB = 8_192;
export const DEFAULT_WARN_CONTEXT_TOKENS = 8_192;
export const DEFAULT_CRITICAL_CONTEXT_TOKENS = 4_096;
export const MIN_SAFE_LOCAL_CONTEXT_TOKENS = 2_048;

export const DEFAULT_SWAP_WARN_MB_16GB = 2_048;
export const DEFAULT_SWAP_CRITICAL_MB_16GB = 4_096;
export const DEFAULT_SWAP_WARN_MB_LARGE = 4_096;
export const DEFAULT_SWAP_CRITICAL_MB_LARGE = 8_192;

export const DEFAULT_DARWIN_WARN_FREE_PERCENT = 30;
export const DEFAULT_DARWIN_CRITICAL_FREE_PERCENT = 15;
export const DEFAULT_OS_WARN_FREE_PERCENT = 20;
export const DEFAULT_OS_CRITICAL_FREE_PERCENT = 10;

export const DEFAULT_MONITOR_INTERVAL_MS = 15_000;
export const DEFAULT_CLANG_BURST_THRESHOLD = 2;
export const DEFAULT_EXTERNAL_MODELS_SUBDIR = "models";
export const DEFAULT_EXTERNAL_REPOSITORIES_SUBDIR = "repositories";

/**
 * How long a model stays loaded after its last use while memory is tight. The
 * gaps between the steps of one job are shorter than this, and unloading in
 * one of them only makes the next step wait for the same model to load again.
 */
export const DEFAULT_MODEL_HOLD_MS = 120_000;

const BYTES_PER_MB = 1024 * 1024;
const SAFE_RESOURCE_ENV_KEYS = new Set([
  "HOME",
  "LANG",
  "LC_ALL",
  "LOGNAME",
  "PATH",
  "SystemDrive",
  "SystemRoot",
  "TMPDIR",
  "USER",
]);

const MACOS_BOOT_VOLUME_NAMES = new Set([
  "macintosh hd",
  "macintosh hd - data",
]);

export type MemoryPressureLevelV1 = "normal" | "warn" | "critical";

export type HeavyBuildKindV1 =
  "xcode" | "android_emulator" | "gradle" | "custom";

export interface LocalResourceCommandResultV1 {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type LocalResourceCommandRunner = (
  command: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
  },
) => Promise<LocalResourceCommandResultV1>;

export interface LocalMemoryInfoV1 {
  readonly freeBytes: number;
  readonly totalBytes: number;
}

export type LocalMemoryInfoProvider = () => LocalMemoryInfoV1;

export interface UnloadLocalModelInputV1 {
  readonly providerId: string;
  readonly modelId: string;
  readonly reason: string;
}

export type UnloadLocalModelHandler = (
  input: UnloadLocalModelInputV1,
) =>
  | Promise<boolean | { readonly unloaded: boolean } | void>
  | boolean
  | { readonly unloaded: boolean }
  | void;

export interface PauseIdleLimaVmResultV1 {
  readonly activeOperations?: number;
  readonly paused: boolean;
  readonly reason: string;
  readonly skippedReason?:
    "active_operations" | "not_configured" | "not_running" | "error";
}

export type PauseIdleLimaVmHandler = (
  reason: string,
  options?: LimaPauseIdleOptionsV1,
) =>
  | Promise<LimaPauseIdleResultV1 | PauseIdleLimaVmResultV1 | boolean | void>
  | LimaPauseIdleResultV1
  | PauseIdleLimaVmResultV1
  | boolean
  | void;

export type LocalResourceLimaTargetV1 = Pick<
  LimaVmController,
  "activeOperations" | "isVmRunning" | "pauseIdleVm"
>;

export interface AcquireModelLeaseInputV1 {
  readonly providerId: string;
  readonly modelId: string;
  readonly requestedContextTokens?: number;
  readonly estimatedMemoryMb?: number;
  readonly reason?: string;
  readonly waitForHeavyBuildMs?: number;
  readonly acquireTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface ReleaseModelLeaseOptionsV1 {
  readonly unload?: boolean;
  readonly reason?: string;
}

export interface LocalModelLeaseV1 {
  readonly leaseId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly allocatedContextTokens: number;
  readonly requestedContextTokens?: number;
  readonly estimatedMemoryMb?: number;
  readonly reason?: string;
  readonly acquiredAt: string;
  readonly pressureLevelAtAcquire: MemoryPressureLevelV1;
  readonly released: boolean;
  touch(): void;
  release(options?: ReleaseModelLeaseOptionsV1): Promise<void>;
}

export interface LocalModelLeaseSummaryV1 {
  readonly leaseId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly allocatedContextTokens: number;
  readonly estimatedMemoryMb?: number;
  readonly reason?: string;
  readonly acquiredAt: string;
  readonly lastTouchedAt: string;
}

export interface LoadedLocalModelSummaryV1 {
  readonly providerId: string;
  readonly modelId: string;
  readonly allocatedContextTokens: number;
  readonly estimatedMemoryMb?: number;
  readonly loadedAt: string;
  readonly lastUsedAt: string;
  readonly active: boolean;
}

export interface MemoryPressureSampleV1 {
  readonly level: MemoryPressureLevelV1;
  readonly platform: NodeJS.Platform;
  readonly freeMemoryMb: number;
  readonly totalMemoryMb: number;
  readonly freePercent: number;
  readonly swapUsedMb: number;
  readonly swapTotalMb?: number;
  readonly highSwap: boolean;
  readonly source: "darwin_memory_pressure" | "os_memory_ratio";
  readonly sampledAt: string;
  readonly reasons: readonly string[];
}

export interface MacOsMemoryPressureParseResultV1 {
  readonly freePercent: number | null;
  readonly level: MemoryPressureLevelV1;
  readonly explicitLevel: MemoryPressureLevelV1 | null;
}

export interface MacOsSwapUsageParseResultV1 {
  readonly totalMb: number;
  readonly usedMb: number;
  readonly freeMb: number;
}

export interface ComputeSafeLocalContextOptionsV1 {
  readonly totalMemoryMb: number;
  readonly freeMemoryMb?: number;
  readonly pressureLevel: MemoryPressureLevelV1;
  readonly requestedContextTokens?: number;
  readonly estimatedMemoryMb?: number;
  readonly lowMemoryThresholdMb?: number;
}

export interface DetectedHeavyBuildProcessV1 {
  readonly pid: number;
  readonly command: string;
  readonly args: string;
  readonly kind: HeavyBuildKindV1;
  readonly matcher: string;
}

export interface PrepareForHeavyBuildInputV1 {
  readonly kind: HeavyBuildKindV1;
  readonly label?: string;
  readonly force?: boolean;
  readonly forcePauseLima?: boolean;
  readonly cooldownMs?: number;
}

export interface HeavyBuildGuardHandleV1 {
  readonly guardId: string;
  readonly kind: HeavyBuildKindV1;
  readonly label: string;
  readonly startedAt: string;
  readonly unloadedModel: {
    readonly providerId: string;
    readonly modelId: string;
  } | null;
  readonly limaPaused: boolean;
  readonly limaSkippedReason?: string;
  readonly released: boolean;
  releaseBuildGuard(): void;
}

export interface HeavyBuildGuardSummaryV1 {
  readonly guardId: string;
  readonly kind: HeavyBuildKindV1;
  readonly label: string;
  readonly startedAt: string;
}

export interface ExternalStoragePathCheckerV1 {
  readonly existsSync: (filePath: string) => boolean;
  readonly isDirectorySync?: (filePath: string) => boolean;
}

export interface ExternalStoragePolicyV1 {
  readonly enabled: boolean;
  readonly externalRootPath: string | null;
  readonly modelsSubdir: string;
  readonly repositoriesSubdir: string;
  readonly modelsPath: string | null;
  readonly repositoriesPath: string | null;
  readonly platform: NodeJS.Platform;
  readonly systemDrive?: string;
  readonly internalAppPath?: string;
  readonly internalUserDataPath?: string;
}

export interface ExternalStorageValidationOptionsV1 {
  readonly platform?: NodeJS.Platform;
  readonly systemDrive?: string;
  readonly internalAppPath?: string;
  readonly internalUserDataPath?: string;
  readonly bootVolumeNames?: readonly string[];
  readonly requireExists?: boolean;
  readonly pathChecker?: ExternalStoragePathCheckerV1;
}

export interface ExternalStorageValidationResultV1 {
  readonly valid: boolean;
  readonly normalizedPath?: string;
  readonly reason?: string;
}

export interface InternalStoragePathsInputV1 {
  readonly appBinaryPath?: string;
  readonly sqliteDbPath?: string;
  readonly secretsPath?: string;
  readonly userDataPath?: string;
  readonly additionalInternalPaths?: readonly {
    readonly label: string;
    readonly path: string;
  }[];
}

export interface RecommendLocalParallelismOptionsV1 {
  readonly localWorker?: boolean;
  readonly requestedConcurrency?: number;
}

export interface LocalParallelismRecommendationV1 {
  readonly heavyBuildActive: boolean;
  readonly highSwap: boolean;
  readonly loadedModelId?: string;
  readonly maxLocalConcurrent: number;
  readonly pressureLevel: MemoryPressureLevelV1;
  readonly reason: string;
}

export interface LocalResourceStatusV1 {
  readonly schemaVersion: 1;
  readonly platform: NodeJS.Platform;
  readonly activeLease: LocalModelLeaseSummaryV1 | null;
  readonly loadedModel: LoadedLocalModelSummaryV1 | null;
  readonly pendingLeaseCount: number;
  readonly pressureLevel: MemoryPressureLevelV1;
  readonly swapUsedMb: number;
  readonly freeMemoryMb: number;
  readonly totalMemoryMb: number;
  readonly freePercent: number;
  readonly highSwap: boolean;
  readonly lastPressureSampleAt: string | null;
  readonly recommendedContextTokens: number;
  readonly heavyBuildActive: boolean;
  readonly activeHeavyBuilds: readonly HeavyBuildGuardSummaryV1[];
  readonly heavyBuildCooldownUntil: string | null;
  readonly limaPaused: boolean;
  readonly limaLastPauseReason: string | null;
  readonly limaLastPausedAt: string | null;
  readonly externalStorage: ExternalStoragePolicyV1;
  readonly monitoringActive: boolean;
  readonly disposed: boolean;
}

export interface LocalResourceManagerOptionsV1 {
  readonly platform?: NodeJS.Platform;
  readonly memoryInfo?: LocalMemoryInfoProvider;
  readonly runCommand?: LocalResourceCommandRunner;
  readonly unloadModel?: UnloadLocalModelHandler;
  readonly pauseIdleLimaVm?: PauseIdleLimaVmHandler;
  readonly limaController?: LocalResourceLimaTargetV1;
  readonly now?: () => Date;
  readonly lowMemoryThresholdMb?: number;
  readonly swapWarnMb?: number;
  readonly swapCriticalMb?: number;
  readonly darwinWarnFreePercent?: number;
  readonly darwinCriticalFreePercent?: number;
  readonly osWarnFreePercent?: number;
  readonly osCriticalFreePercent?: number;
  readonly clangBurstThreshold?: number;
  readonly defaultHeavyBuildCooldownMs?: number;
  readonly externalStorage?: {
    readonly externalRootPath?: string | null;
    readonly modelsSubdir?: string;
    readonly repositoriesSubdir?: string;
    readonly systemDrive?: string;
    readonly internalAppPath?: string;
    readonly internalUserDataPath?: string;
    readonly requireExists?: boolean;
    readonly pathChecker?: ExternalStoragePathCheckerV1;
  };
}

export class LocalResourceBusyError extends Error {
  public readonly code:
    "heavy_build_active" | "lease_aborted" | "lease_timeout";

  public constructor(
    code: "heavy_build_active" | "lease_aborted" | "lease_timeout",
    message: string,
  ) {
    super(message);
    this.name = "LocalResourceBusyError";
    this.code = code;
  }
}

export class LocalResourceDisposedError extends Error {
  public constructor(
    message = "LocalResourceManagerV1 has already been disposed.",
  ) {
    super(message);
    this.name = "LocalResourceDisposedError";
  }
}

export class ExternalStoragePolicyError extends Error {
  public readonly code:
    | "internal_path_on_external_storage"
    | "invalid_external_root"
    | "overlap_with_internal_storage";

  public constructor(
    code:
      | "internal_path_on_external_storage"
      | "invalid_external_root"
      | "overlap_with_internal_storage",
    message: string,
  ) {
    super(message);
    this.name = "ExternalStoragePolicyError";
    this.code = code;
  }
}

/**
 * Builds a minimal, secret-free host environment for OS resource probe commands
 * (`memory_pressure`, `sysctl`, `ps`), never forwarding provider API keys.
 */
export function buildSafeLocalResourceEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && SAFE_RESOURCE_ENV_KEYS.has(key)) {
      env[key] = value;
    }
  }
  if (!env["PATH"]) {
    env["PATH"] = "/usr/sbin:/usr/bin:/bin:/sbin";
  }
  return env;
}

function defaultCommandRunner(
  command: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
  },
): Promise<LocalResourceCommandResultV1> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: options.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutTotal = 0;
    let stderrTotal = 0;
    const cap = 256 * 1024;
    const collect = (
      target: Buffer[],
      chunk: Buffer,
      getTotal: () => number,
      setTotal: (value: number) => void,
    ) => {
      const current = getTotal();
      if (current >= cap) return;
      const take = chunk.subarray(0, cap - current);
      target.push(take);
      setTotal(current + take.byteLength);
    };
    child.stdout.on("data", (chunk: Buffer) =>
      collect(
        stdoutChunks,
        chunk,
        () => stdoutTotal,
        (value) => {
          stdoutTotal = value;
        },
      ),
    );
    child.stderr.on("data", (chunk: Buffer) =>
      collect(
        stderrChunks,
        chunk,
        () => stderrTotal,
        (value) => {
          stderrTotal = value;
        },
      ),
    );
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill error on timeout.
      }
    }, options.timeoutMs);
    timer.unref();
    child.on("error", (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      });
    });
  });
}

/**
 * On a Mac `freemem()` leaves out memory the system hands back at once, so a
 * healthy computer looks nearly full. `availableMemory()` counts it.
 */
function defaultMemoryInfoProvider(): LocalMemoryInfoV1 {
  return {
    freeBytes:
      process.platform === "darwin"
        ? Math.max(freemem(), process.availableMemory())
        : freemem(),
    totalBytes: totalmem(),
  };
}

function roundTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

function pressureSeverityRank(level: MemoryPressureLevelV1): number {
  switch (level) {
    case "normal":
      return 0;
    case "warn":
      return 1;
    case "critical":
      return 2;
  }
}

function maxPressureLevel(
  a: MemoryPressureLevelV1,
  b: MemoryPressureLevelV1,
): MemoryPressureLevelV1 {
  return pressureSeverityRank(a) >= pressureSeverityRank(b) ? a : b;
}

/**
 * Computes a measured safe context window for local inference models based on
 * host RAM, live memory pressure, and estimated model footprint.
 *
 * On <=16 GB unified-memory machines:
 * - `"critical"` -> 4,096 tokens max/default
 * - `"warn"`     -> 8,192 tokens max/default
 * - `"normal"`   -> 8,192–16,384 tokens default/cap (never blind 128K!)
 */
export function computeSafeLocalContextTokens(
  options: ComputeSafeLocalContextOptionsV1,
): number {
  const lowMemoryThresholdMb =
    options.lowMemoryThresholdMb ?? DEFAULT_LOW_MEMORY_THRESHOLD_MB;
  const totalMemoryMb = Math.max(0, options.totalMemoryMb);
  const isLowMemoryHost = totalMemoryMb <= lowMemoryThresholdMb;

  let maxAllowed: number;
  let defaultTokens: number;

  if (options.pressureLevel === "critical") {
    maxAllowed = DEFAULT_CRITICAL_CONTEXT_TOKENS;
    defaultTokens = DEFAULT_CRITICAL_CONTEXT_TOKENS;
  } else if (options.pressureLevel === "warn") {
    maxAllowed = DEFAULT_WARN_CONTEXT_TOKENS;
    defaultTokens = DEFAULT_WARN_CONTEXT_TOKENS;
  } else if (isLowMemoryHost) {
    const largeModel =
      options.estimatedMemoryMb !== undefined &&
      options.estimatedMemoryMb >= DEFAULT_LARGE_MODEL_MEMORY_MB;
    // One limit before and after a model loads: Ollama loads it again whenever
    // the size changes, so the size must not follow the free figure.
    const tightFreeMemory =
      options.freeMemoryMb !== undefined && options.freeMemoryMb < 1_536;
    if (largeModel || tightFreeMemory) {
      maxAllowed = DEFAULT_16GB_LARGE_MODEL_CONTEXT_TOKENS;
      defaultTokens = DEFAULT_16GB_LARGE_MODEL_CONTEXT_TOKENS;
    } else {
      maxAllowed = DEFAULT_16GB_NORMAL_CONTEXT_TOKENS;
      defaultTokens = DEFAULT_16GB_NORMAL_CONTEXT_TOKENS;
    }
  } else if (totalMemoryMb <= DEFAULT_MEDIUM_MEMORY_THRESHOLD_MB) {
    maxAllowed = 32_768;
    defaultTokens = DEFAULT_16GB_NORMAL_CONTEXT_TOKENS;
  } else {
    maxAllowed = 65_536;
    defaultTokens = 32_768;
  }

  const requested = options.requestedContextTokens;
  if (
    requested === undefined ||
    !Number.isFinite(requested) ||
    requested <= 0
  ) {
    return defaultTokens;
  }

  const clamped = Math.trunc(requested);
  if (clamped > maxAllowed) {
    return maxAllowed;
  }
  return Math.max(MIN_SAFE_LOCAL_CONTEXT_TOKENS, clamped);
}

/**
 * Reads the macOS kernel's own verdict on memory (1 normal, 2 warn, 4
 * critical), the figure behind Activity Monitor's pressure graph.
 */
export function parseMacOsKernelPressureLevel(
  output: string,
): MemoryPressureLevelV1 | null {
  const match = /kern\.memorystatus_vm_pressure_level\s*[:=]\s*(\d+)/u.exec(
    output,
  );
  if (match?.[1] === "1") return "normal";
  if (match?.[1] === "2") return "warn";
  if (match?.[1] === "4") return "critical";
  return null;
}

/**
 * Parses macOS `memory_pressure -Q` output into free percentage and pressure
 * level (`"normal" | "warn" | "critical"`).
 */
export function parseMacOsMemoryPressureOutput(
  output: string,
  options: {
    readonly criticalFreePercent?: number;
    readonly warnFreePercent?: number;
  } = {},
): MacOsMemoryPressureParseResultV1 | null {
  const criticalFreePercent =
    options.criticalFreePercent ?? DEFAULT_DARWIN_CRITICAL_FREE_PERCENT;
  const warnFreePercent =
    options.warnFreePercent ?? DEFAULT_DARWIN_WARN_FREE_PERCENT;

  const pctMatch =
    /system-wide\s+memory\s+free\s+percentage:\s*([0-9]+(?:\.[0-9]+)?)\s*%/iu.exec(
      output,
    ) ?? /free\s+percentage:\s*([0-9]+(?:\.[0-9]+)?)\s*%/iu.exec(output);

  let freePercent: number | null = null;
  if (pctMatch) {
    const parsed = Number(pctMatch[1]);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 100) {
      freePercent = roundTwoDecimals(parsed);
    }
  }

  let explicitLevel: MemoryPressureLevelV1 | null = null;
  const explicitMatch =
    /(?:memory\s+pressure(?:\s+level)?|pressure\s+level|status)\s*[:=]?\s*(?:is\s+)?(?:under\s+)?(critical|warning|warn|normal)\b/iu.exec(
      output,
    ) ?? /\b(critical|warning|warn)\s+memory\s+pressure\b/iu.exec(output);
  if (explicitMatch) {
    const token = explicitMatch[1]?.toLowerCase();
    if (token === "critical") {
      explicitLevel = "critical";
    } else if (token === "warn" || token === "warning") {
      explicitLevel = "warn";
    } else if (token === "normal") {
      explicitLevel = "normal";
    }
  }

  if (freePercent === null && explicitLevel === null) {
    return null;
  }

  let pctLevel: MemoryPressureLevelV1 = "normal";
  if (freePercent !== null) {
    if (freePercent <= criticalFreePercent) {
      pctLevel = "critical";
    } else if (freePercent <= warnFreePercent) {
      pctLevel = "warn";
    }
  }

  const level =
    explicitLevel !== null
      ? maxPressureLevel(pctLevel, explicitLevel)
      : pctLevel;

  return {
    explicitLevel,
    freePercent,
    level,
  };
}

function parseSizeTokenToMb(valueText: string, unitText: string): number {
  const value = Number(valueText);
  if (!Number.isFinite(value) || value < 0) return 0;
  switch (unitText.toUpperCase()) {
    case "B":
      return roundTwoDecimals(value / BYTES_PER_MB);
    case "K":
      return roundTwoDecimals(value / 1024);
    case "M":
      return roundTwoDecimals(value);
    case "G":
      return roundTwoDecimals(value * 1024);
    case "T":
      return roundTwoDecimals(value * 1024 * 1024);
    default:
      return 0;
  }
}

/**
 * Parses macOS `sysctl vm.swapusage` output such as:
 * `vm.swapusage: total = 4096.00M  used = 2512.50M  free = 1583.50M  (encrypted)`
 * or gigabyte units (`used = 5.25G`).
 */
export function parseMacOsSwapUsageOutput(
  output: string,
): MacOsSwapUsageParseResultV1 | null {
  const usedMatch = /\bused\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*([BKMGT])\b/iu.exec(
    output,
  );
  if (!usedMatch || !usedMatch[1] || !usedMatch[2]) {
    return null;
  }
  const totalMatch = /\btotal\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*([BKMGT])\b/iu.exec(
    output,
  );
  const freeMatch = /\bfree\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*([BKMGT])\b/iu.exec(
    output,
  );

  const usedMb = parseSizeTokenToMb(usedMatch[1], usedMatch[2]);
  const totalMb =
    totalMatch && totalMatch[1] && totalMatch[2]
      ? parseSizeTokenToMb(totalMatch[1], totalMatch[2])
      : usedMb;
  const freeMb =
    freeMatch && freeMatch[1] && freeMatch[2]
      ? parseSizeTokenToMb(freeMatch[1], freeMatch[2])
      : Math.max(0, roundTwoDecimals(totalMb - usedMb));

  return {
    freeMb,
    totalMb,
    usedMb,
  };
}

function commandBasename(rawCommand: string): string {
  const trimmed = rawCommand.trim().replace(/^["']|["']$/gu, "");
  const normalized = trimmed.replace(/\\/gu, "/");
  const lastSlash = normalized.lastIndexOf("/");
  return (lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized)
    .toLowerCase()
    .replace(/\.exe$/u, "");
}

/**
 * Recognizes heavy Xcode, Android emulator, Gradle, and native `clang++` burst
 * processes from a `ps -eo pid=,comm=,args=` listing.
 */
export function parseHeavyBuildProcessList(
  psOutput: string,
  options: { readonly clangBurstThreshold?: number } = {},
): readonly DetectedHeavyBuildProcessV1[] {
  const clangBurstThreshold = Math.max(
    1,
    Math.trunc(options.clangBurstThreshold ?? DEFAULT_CLANG_BURST_THRESHOLD),
  );
  const detected: DetectedHeavyBuildProcessV1[] = [];
  const clangCandidates: DetectedHeavyBuildProcessV1[] = [];

  for (const rawLine of psOutput.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\S+)(?:\s+(.*))?$/u.exec(line);
    if (!match || !match[1] || !match[2]) continue;

    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;

    const rawCommand = match[2];
    const args = (match[3] ?? rawCommand).trim();
    const commBase = commandBasename(rawCommand);
    const argsLower = args.toLowerCase();

    if (commBase === "xcodebuild" || /\bxcodebuild\b/iu.test(args)) {
      detected.push({
        args,
        command: rawCommand,
        kind: "xcode",
        matcher: "xcodebuild",
        pid,
      });
      continue;
    }

    if (commBase === "swift-frontend" || /\bswift-frontend\b/iu.test(args)) {
      detected.push({
        args,
        command: rawCommand,
        kind: "xcode",
        matcher: "swift-frontend",
        pid,
      });
      continue;
    }

    if (
      commBase.startsWith("qemu-system") ||
      /\bqemu-system(?:-[a-z0-9_]+)?\b/iu.test(args)
    ) {
      detected.push({
        args,
        command: rawCommand,
        kind: "android_emulator",
        matcher: "qemu-system",
        pid,
      });
      continue;
    }

    const isAndroidEmulatorComm =
      /^emulator(?:64)?(?:-(?:arm64|aarch64|x86|x86_64))?$/u.test(commBase) ||
      commBase === "android-emulator";
    const isAndroidEmulatorArgs =
      /(?:android[/\\]sdk[/\\]emulator|[/\\]emulator[/\\]emulator(?:64)?(?:-(?:arm64|aarch64|x86|x86_64))?\b)/iu.test(
        args,
      ) ||
      (/\bemulator(?:64)?(?:-(?:arm64|aarch64|x86|x86_64))?\b/iu.test(
        argsLower,
      ) &&
        /\s(?:-avd|@)\S*/iu.test(args));

    if (isAndroidEmulatorComm || isAndroidEmulatorArgs) {
      detected.push({
        args,
        command: rawCommand,
        kind: "android_emulator",
        matcher: "android_emulator",
        pid,
      });
      continue;
    }

    if (
      commBase === "gradle" ||
      commBase === "gradlew" ||
      /\bgradlew(?:\.bat)?\b/iu.test(args) ||
      /\bgradle(?:daemon|wrappermain)\b/iu.test(args) ||
      /org\.gradle\.launcher\./iu.test(args)
    ) {
      detected.push({
        args,
        command: rawCommand,
        kind: "gradle",
        matcher: "gradle",
        pid,
      });
      continue;
    }

    if (
      commBase === "clang++" ||
      /(?:^|[\s/\\])clang\+\+(?:\.exe)?(?=$|\s)/iu.test(args)
    ) {
      clangCandidates.push({
        args,
        command: rawCommand,
        kind: "custom",
        matcher: "clang++",
        pid,
      });
    }
  }

  if (clangCandidates.length >= clangBurstThreshold) {
    detected.push(...clangCandidates);
  }

  return detected;
}

function normalizeSystemDrive(systemDrive?: string): string {
  const cleaned = (systemDrive ?? "C:").trim().toUpperCase();
  const match = /^([A-Z]):?/u.exec(cleaned);
  return match && match[1] ? `${match[1]}:` : "C:";
}

function hasPathTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[/\\]+/u).some((segment) => segment === "..");
}

function normalizePlatformPath(
  rawPath: string,
  platform: NodeJS.Platform,
): string {
  const trimmed = rawPath.trim();
  if (platform === "win32") {
    const normalized = win32Path.normalize(trimmed.replace(/\//gu, "\\"));
    return normalized.length > 3 ? normalized.replace(/\\+$/u, "") : normalized;
  }
  const normalized = posixPath.normalize(trimmed);
  return normalized.length > 1 ? normalized.replace(/\/+$/u, "") : normalized;
}

function pathForComparison(
  normalizedPath: string,
  platform: NodeJS.Platform,
): string {
  if (platform === "win32") {
    return normalizedPath.toLowerCase();
  }
  if (platform === "darwin") {
    return normalizedPath.normalize("NFC").toLowerCase();
  }
  return normalizedPath;
}

function pathsOverlap(
  pathA: string,
  pathB: string,
  platform: NodeJS.Platform,
): boolean {
  const a = pathForComparison(normalizePlatformPath(pathA, platform), platform);
  const b = pathForComparison(normalizePlatformPath(pathB, platform), platform);
  if (a === b) return true;
  const sep = platform === "win32" ? "\\" : "/";
  const aPrefix = a.endsWith(sep) ? a : `${a}${sep}`;
  const bPrefix = b.endsWith(sep) ? b : `${b}${sep}`;
  return a.startsWith(bPrefix) || b.startsWith(aPrefix);
}

function isPathOnExternalVolume(
  rawPath: string,
  platform: NodeJS.Platform,
  options: {
    readonly bootVolumeNames?: readonly string[];
    readonly systemDrive?: string;
  } = {},
): boolean {
  const normalized = normalizePlatformPath(rawPath, platform);
  if (platform === "darwin") {
    const nfc = normalized.normalize("NFC");
    if (!nfc.toLowerCase().startsWith("/volumes/")) {
      return false;
    }
    const rest = nfc.slice("/Volumes/".length);
    const volumeName = rest.split("/")[0]?.trim() ?? "";
    if (!volumeName) return false;
    const bootVolumes = new Set(MACOS_BOOT_VOLUME_NAMES);
    for (const extra of options.bootVolumeNames ?? []) {
      bootVolumes.add(extra.trim().normalize("NFC").toLowerCase());
    }
    return !bootVolumes.has(volumeName.toLowerCase());
  }

  if (platform === "win32") {
    const driveMatch = /^([A-Za-z]):\\/u.exec(normalized);
    if (!driveMatch || !driveMatch[1]) {
      return false;
    }
    const drive = `${driveMatch[1].toUpperCase()}:`;
    return drive !== normalizeSystemDrive(options.systemDrive);
  }

  return (
    normalized.startsWith("/mnt/") ||
    normalized.startsWith("/media/") ||
    normalized.startsWith("/run/media/")
  );
}

/**
 * Validates an optional external-SSD root path for models and git repositories.
 * - macOS (`darwin`): requires `/Volumes/<ExternalVolume>/...` (rejecting the
 *   internal boot drive and `/Users`, `/Applications`, `/Library`, etc.).
 * - Windows (`win32`): requires a secondary drive letter (`D:\...`, rejecting
 *   `C:\` and UNC network paths).
 * - Linux (`linux`): requires `/mnt/...`, `/media/...`, or `/run/media/...`.
 * Also guarantees zero overlap with internal app or `userData` paths.
 */
export function validateExternalStorageRoot(
  rootPath: string,
  options: ExternalStorageValidationOptionsV1 = {},
): ExternalStorageValidationResultV1 {
  const platform = options.platform ?? process.platform;
  const trimmed = rootPath.trim();

  if (!trimmed) {
    return {
      reason: "External storage root path must not be empty.",
      valid: false,
    };
  }
  if (trimmed.includes("\0")) {
    return {
      reason: "External storage root path must not contain NUL bytes.",
      valid: false,
    };
  }
  if (hasPathTraversalSegment(trimmed)) {
    return {
      reason: "External storage root path must not contain '..' segments.",
      valid: false,
    };
  }

  if (platform === "win32") {
    if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
      return {
        reason:
          "External storage root must be a local secondary drive (for example D:\\Teyrin), not a UNC network share.",
        valid: false,
      };
    }
    if (!/^[A-Za-z]:[/\\]/u.test(trimmed)) {
      return {
        reason:
          "Windows external storage root must be an absolute drive path (for example D:\\Teyrin).",
        valid: false,
      };
    }
    const normalized = normalizePlatformPath(trimmed, "win32");
    const systemDrive = normalizeSystemDrive(options.systemDrive);
    if (
      !isPathOnExternalVolume(normalized, "win32", {
        systemDrive,
      })
    ) {
      return {
        reason: `Windows external storage root must reside on a secondary drive rather than the internal system drive (${systemDrive}).`,
        valid: false,
      };
    }
    if (
      options.internalUserDataPath &&
      pathsOverlap(normalized, options.internalUserDataPath, "win32")
    ) {
      return {
        reason:
          "External storage root must not overlap with the internal userData/secrets directory.",
        valid: false,
      };
    }
    if (
      options.internalAppPath &&
      pathsOverlap(normalized, options.internalAppPath, "win32")
    ) {
      return {
        reason:
          "External storage root must not overlap with the internal application directory.",
        valid: false,
      };
    }
    if (options.requireExists) {
      const checker = options.pathChecker ?? {
        existsSync,
        isDirectorySync: (p: string) => {
          try {
            return statSync(p).isDirectory();
          } catch {
            return false;
          }
        },
      };
      if (!checker.existsSync(normalized)) {
        return {
          reason: `External storage root does not exist: ${normalized}`,
          valid: false,
        };
      }
      if (checker.isDirectorySync && !checker.isDirectorySync(normalized)) {
        return {
          reason: `External storage root is not a directory: ${normalized}`,
          valid: false,
        };
      }
    }
    return {
      normalizedPath: normalized,
      valid: true,
    };
  }

  if (!trimmed.startsWith("/")) {
    return {
      reason: "External storage root must be an absolute path.",
      valid: false,
    };
  }

  const normalized = normalizePlatformPath(trimmed, platform);
  if (
    !isPathOnExternalVolume(normalized, platform, {
      ...(options.bootVolumeNames
        ? { bootVolumeNames: options.bootVolumeNames }
        : {}),
    })
  ) {
    const hint =
      platform === "darwin"
        ? "macOS external storage root must be mounted under /Volumes/<ExternalDrive> (not the internal Macintosh HD boot volume)."
        : "Linux external storage root must be mounted under /mnt/<drive>, /media/<user>/<drive>, or /run/media/<user>/<drive>.";
    return {
      reason: hint,
      valid: false,
    };
  }

  if (
    options.internalUserDataPath &&
    pathsOverlap(normalized, options.internalUserDataPath, platform)
  ) {
    return {
      reason:
        "External storage root must not overlap with the internal userData/secrets directory.",
      valid: false,
    };
  }
  if (
    options.internalAppPath &&
    pathsOverlap(normalized, options.internalAppPath, platform)
  ) {
    return {
      reason:
        "External storage root must not overlap with the internal application directory.",
      valid: false,
    };
  }

  if (options.requireExists) {
    const checker = options.pathChecker ?? {
      existsSync,
      isDirectorySync: (p: string) => {
        try {
          return statSync(p).isDirectory();
        } catch {
          return false;
        }
      },
    };
    if (!checker.existsSync(normalized)) {
      return {
        reason: `External storage root does not exist: ${normalized}`,
        valid: false,
      };
    }
    if (checker.isDirectorySync && !checker.isDirectorySync(normalized)) {
      return {
        reason: `External storage root is not a directory: ${normalized}`,
        valid: false,
      };
    }
  }

  return {
    normalizedPath: normalized,
    valid: true,
  };
}

/**
 * Strictly asserts that app binaries, SQLite databases, and encrypted secrets
 * (`userData` / `safeStorage`) remain on the internal system drive — never on
 * an external SSD volume or under an external storage root.
 */
export function assertSecretsStayInternal(
  paths: InternalStoragePathsInputV1,
  options: {
    readonly bootVolumeNames?: readonly string[];
    readonly externalRootPath?: string | null;
    readonly platform?: NodeJS.Platform;
    readonly systemDrive?: string;
  } = {},
): void {
  const platform = options.platform ?? process.platform;
  const systemDrive = normalizeSystemDrive(options.systemDrive);
  const candidates: Array<{ readonly label: string; readonly path: string }> =
    [];

  if (paths.appBinaryPath !== undefined) {
    candidates.push({ label: "appBinaryPath", path: paths.appBinaryPath });
  }
  if (paths.sqliteDbPath !== undefined) {
    candidates.push({ label: "sqliteDbPath", path: paths.sqliteDbPath });
  }
  if (paths.secretsPath !== undefined) {
    candidates.push({ label: "secretsPath", path: paths.secretsPath });
  }
  if (paths.userDataPath !== undefined) {
    candidates.push({ label: "userDataPath", path: paths.userDataPath });
  }
  if (paths.additionalInternalPaths) {
    candidates.push(...paths.additionalInternalPaths);
  }

  for (const item of candidates) {
    const trimmed = item.path.trim();
    if (!trimmed) {
      throw new ExternalStoragePolicyError(
        "internal_path_on_external_storage",
        `Internal security path "${item.label}" must not be empty.`,
      );
    }
    if (trimmed.includes("\0") || hasPathTraversalSegment(trimmed)) {
      throw new ExternalStoragePolicyError(
        "internal_path_on_external_storage",
        `Internal security path "${item.label}" contains disallowed characters or traversal segments.`,
      );
    }

    const normalized = normalizePlatformPath(trimmed, platform);
    if (
      isPathOnExternalVolume(normalized, platform, {
        ...(options.bootVolumeNames
          ? { bootVolumeNames: options.bootVolumeNames }
          : {}),
        systemDrive,
      })
    ) {
      throw new ExternalStoragePolicyError(
        "internal_path_on_external_storage",
        `Security invariant violation: "${item.label}" must remain on the internal system drive, not on external storage (${normalized}).`,
      );
    }

    if (
      options.externalRootPath &&
      pathsOverlap(normalized, options.externalRootPath, platform)
    ) {
      throw new ExternalStoragePolicyError(
        "overlap_with_internal_storage",
        `Security invariant violation: "${item.label}" overlaps the configured external storage root (${options.externalRootPath}).`,
      );
    }
  }
}

function sanitizeSubdir(subdir: string | undefined, fallback: string): string {
  const cleaned = (subdir ?? fallback).trim().replace(/^[/\\]+|[/\\]+$/gu, "");
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\0")) {
    return fallback;
  }
  return cleaned;
}

/**
 * Constructs and validates an `ExternalStoragePolicyV1` snapshot.
 */
export function createExternalStoragePolicy(
  options: {
    readonly externalRootPath?: string | null;
    readonly modelsSubdir?: string;
    readonly repositoriesSubdir?: string;
    readonly platform?: NodeJS.Platform;
    readonly systemDrive?: string;
    readonly internalAppPath?: string;
    readonly internalUserDataPath?: string;
    readonly requireExists?: boolean;
    readonly pathChecker?: ExternalStoragePathCheckerV1;
  } = {},
): ExternalStoragePolicyV1 {
  const platform = options.platform ?? process.platform;
  const systemDrive =
    platform === "win32"
      ? normalizeSystemDrive(options.systemDrive)
      : undefined;
  const modelsSubdir = sanitizeSubdir(
    options.modelsSubdir,
    DEFAULT_EXTERNAL_MODELS_SUBDIR,
  );
  const repositoriesSubdir = sanitizeSubdir(
    options.repositoriesSubdir,
    DEFAULT_EXTERNAL_REPOSITORIES_SUBDIR,
  );

  // Verify any supplied internal paths themselves stay on the internal drive.
  if (options.internalAppPath || options.internalUserDataPath) {
    assertSecretsStayInternal(
      {
        ...(options.internalAppPath
          ? { appBinaryPath: options.internalAppPath }
          : {}),
        ...(options.internalUserDataPath
          ? { userDataPath: options.internalUserDataPath }
          : {}),
      },
      {
        platform,
        ...(systemDrive ? { systemDrive } : {}),
      },
    );
  }

  const rawRoot = options.externalRootPath?.trim() ?? "";
  if (!rawRoot) {
    return {
      enabled: false,
      externalRootPath: null,
      ...(options.internalAppPath
        ? { internalAppPath: options.internalAppPath }
        : {}),
      ...(options.internalUserDataPath
        ? { internalUserDataPath: options.internalUserDataPath }
        : {}),
      modelsPath: null,
      modelsSubdir,
      platform,
      repositoriesPath: null,
      repositoriesSubdir,
      ...(systemDrive ? { systemDrive } : {}),
    };
  }

  const validation = validateExternalStorageRoot(rawRoot, {
    ...(options.internalAppPath
      ? { internalAppPath: options.internalAppPath }
      : {}),
    ...(options.internalUserDataPath
      ? { internalUserDataPath: options.internalUserDataPath }
      : {}),
    ...(options.pathChecker ? { pathChecker: options.pathChecker } : {}),
    platform,
    ...(options.requireExists !== undefined
      ? { requireExists: options.requireExists }
      : {}),
    ...(systemDrive ? { systemDrive } : {}),
  });

  if (!validation.valid || !validation.normalizedPath) {
    throw new ExternalStoragePolicyError(
      "invalid_external_root",
      validation.reason ?? "Invalid external storage root path.",
    );
  }

  const joinFn = platform === "win32" ? win32Path.join : posixPath.join;
  return {
    enabled: true,
    externalRootPath: validation.normalizedPath,
    ...(options.internalAppPath
      ? { internalAppPath: options.internalAppPath }
      : {}),
    ...(options.internalUserDataPath
      ? { internalUserDataPath: options.internalUserDataPath }
      : {}),
    modelsPath: joinFn(validation.normalizedPath, modelsSubdir),
    modelsSubdir,
    platform,
    repositoriesPath: joinFn(validation.normalizedPath, repositoriesSubdir),
    repositoriesSubdir,
    ...(systemDrive ? { systemDrive } : {}),
  };
}

interface ActiveLeaseRecord {
  readonly leaseId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly allocatedContextTokens: number;
  readonly estimatedMemoryMb?: number;
  readonly reason?: string;
  readonly acquiredAt: string;
  lastTouchedAt: string;
  markPreempted: () => void;
}

interface LoadedModelRecord {
  readonly providerId: string;
  readonly modelId: string;
  allocatedContextTokens: number;
  readonly estimatedMemoryMb?: number;
  readonly loadedAt: string;
  lastUsedAt: string;
}

interface ActiveHeavyBuildRecord {
  readonly guardId: string;
  readonly kind: HeavyBuildKindV1;
  readonly label: string;
  readonly startedAt: string;
  readonly cooldownMs: number;
}

interface LeaseQueueWaiter {
  readonly input: AcquireModelLeaseInputV1;
  readonly resolve: (lease: LocalModelLeaseV1) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

interface HeavyBuildWaiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

export class LocalResourceManagerV1 {
  readonly #clangBurstThreshold: number;
  readonly #darwinCriticalFreePercent: number;
  readonly #darwinWarnFreePercent: number;
  readonly #defaultHeavyBuildCooldownMs: number;
  readonly #externalStorageOptions: NonNullable<
    LocalResourceManagerOptionsV1["externalStorage"]
  >;
  readonly #limaController: LocalResourceLimaTargetV1 | undefined;
  readonly #lowMemoryThresholdMb: number;
  readonly #memoryInfo: LocalMemoryInfoProvider;
  readonly #now: () => Date;
  readonly #osCriticalFreePercent: number;
  readonly #osWarnFreePercent: number;
  readonly #pauseIdleLimaVm: PauseIdleLimaVmHandler | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #runCommand: LocalResourceCommandRunner;
  readonly #swapCriticalMbOverride: number | undefined;
  readonly #swapWarnMbOverride: number | undefined;
  readonly #unloadModel: UnloadLocalModelHandler;

  readonly #activeHeavyBuilds = new Map<string, ActiveHeavyBuildRecord>();
  readonly #heavyBuildWaiters: HeavyBuildWaiter[] = [];
  readonly #leaseWaiters: LeaseQueueWaiter[] = [];
  readonly #subscribers = new Set<(snapshot: LocalResourceStatusV1) => void>();

  #activeLease: ActiveLeaseRecord | null = null;
  #cooldownTimer: NodeJS.Timeout | undefined;
  #disposed = false;
  #externalStoragePolicy: ExternalStoragePolicyV1;
  #heavyBuildCooldownUntilMs: number | null = null;
  #lastPressureSample: MemoryPressureSampleV1 | null = null;
  #limaLastPausedAt: string | null = null;
  #limaLastPauseReason: string | null = null;
  #limaPaused = false;
  #loadedModel: LoadedModelRecord | null = null;
  #monitorInFlight = false;
  #monitorTimer: NodeJS.Timeout | undefined;
  #transitioning = false;
  #unloadInFlight: Promise<boolean> | null = null;

  public constructor(options: LocalResourceManagerOptionsV1 = {}) {
    this.#platform = options.platform ?? process.platform;
    this.#memoryInfo = options.memoryInfo ?? defaultMemoryInfoProvider;
    // Simulated memory (an injected memoryInfo) must not be mixed with the
    // real macOS memory_pressure and swap readings of the machine running it.
    this.#runCommand =
      options.runCommand ??
      (options.memoryInfo
        ? async () => ({ exitCode: 1, stderr: "simulated", stdout: "" })
        : defaultCommandRunner);
    this.#unloadModel = options.unloadModel ?? (() => undefined);
    this.#pauseIdleLimaVm = options.pauseIdleLimaVm;
    this.#limaController = options.limaController;
    this.#now = options.now ?? (() => new Date());
    this.#lowMemoryThresholdMb =
      options.lowMemoryThresholdMb ?? DEFAULT_LOW_MEMORY_THRESHOLD_MB;
    this.#swapWarnMbOverride = options.swapWarnMb;
    this.#swapCriticalMbOverride = options.swapCriticalMb;
    this.#darwinWarnFreePercent =
      options.darwinWarnFreePercent ?? DEFAULT_DARWIN_WARN_FREE_PERCENT;
    this.#darwinCriticalFreePercent =
      options.darwinCriticalFreePercent ?? DEFAULT_DARWIN_CRITICAL_FREE_PERCENT;
    this.#osWarnFreePercent =
      options.osWarnFreePercent ?? DEFAULT_OS_WARN_FREE_PERCENT;
    this.#osCriticalFreePercent =
      options.osCriticalFreePercent ?? DEFAULT_OS_CRITICAL_FREE_PERCENT;
    this.#clangBurstThreshold = Math.max(
      1,
      Math.trunc(options.clangBurstThreshold ?? DEFAULT_CLANG_BURST_THRESHOLD),
    );
    this.#defaultHeavyBuildCooldownMs = Math.max(
      0,
      Math.trunc(options.defaultHeavyBuildCooldownMs ?? 0),
    );
    this.#externalStorageOptions = options.externalStorage ?? {};
    this.#externalStoragePolicy = createExternalStoragePolicy({
      ...this.#externalStorageOptions,
      platform: this.#platform,
    });
  }

  /**
   * Acquires an exclusive local inference model lease.
   *
   * - Serializes concurrent callers through an internal FIFO async mutex queue
   *   so two models can never load simultaneously.
   * - Automatically unloads any previously loaded different `(providerId, modelId)`
   *   via `unloadModel` BEFORE granting the new lease.
   * - Computes a safe `allocatedContextTokens` budget based on RAM & pressure.
   * - Respects active heavy-build guards (either waiting up to
   *   `waitForHeavyBuildMs` or failing clearly with `LocalResourceBusyError`).
   */
  public async acquireModelLease(
    input: AcquireModelLeaseInputV1,
  ): Promise<LocalModelLeaseV1> {
    this.#assertNotDisposed();

    const providerId = input.providerId.trim();
    const modelId = input.modelId.trim();
    if (!providerId || !modelId) {
      throw new TypeError(
        "acquireModelLease requires non-empty providerId and modelId.",
      );
    }

    if (input.signal?.aborted) {
      throw new LocalResourceBusyError(
        "lease_aborted",
        "Local model lease request was aborted before acquisition.",
      );
    }

    // Wait for or reject on active heavy build guard before queueing for the lease.
    // Avoid an unnecessary microtask yield when no heavy build is active so
    // synchronous callers observe queue/abort state immediately.
    if (this.#isHeavyBuildBlocking()) {
      await this.#ensureHeavyBuildClearedForLease(
        input.waitForHeavyBuildMs,
        input.signal,
      );
      this.#assertNotDisposed();
      if (input.signal?.aborted) {
        throw new LocalResourceBusyError(
          "lease_aborted",
          "Local model lease request was aborted before acquisition.",
        );
      }
    }

    const normalizedInput: AcquireModelLeaseInputV1 = {
      ...input,
      modelId,
      providerId,
    };

    if (
      this.#activeLease === null &&
      !this.#transitioning &&
      this.#leaseWaiters.length === 0
    ) {
      return this.#grantLeaseExclusive(normalizedInput);
    }

    return new Promise<LocalModelLeaseV1>((resolve, reject) => {
      if (input.signal?.aborted) {
        reject(
          new LocalResourceBusyError(
            "lease_aborted",
            "Local model lease request was aborted while waiting in queue.",
          ),
        );
        return;
      }

      let settled = false;
      let timeoutHandle: NodeJS.Timeout | undefined;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.#removeLeaseWaiter(waiter);
        this.#notifySubscribers();
        reject(
          new LocalResourceBusyError(
            "lease_aborted",
            "Local model lease request was aborted while waiting in queue.",
          ),
        );
      };

      const cleanup = () => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = undefined;
        }
        if (input.signal) {
          input.signal.removeEventListener("abort", onAbort);
        }
      };

      const waiter: LeaseQueueWaiter = {
        cleanup,
        input: normalizedInput,
        reject: (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
        resolve: (lease) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(lease);
        },
      };

      if (input.signal) {
        input.signal.addEventListener("abort", onAbort, { once: true });
      }
      if (input.acquireTimeoutMs !== undefined && input.acquireTimeoutMs > 0) {
        timeoutHandle = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          this.#removeLeaseWaiter(waiter);
          this.#notifySubscribers();
          reject(
            new LocalResourceBusyError(
              "lease_timeout",
              `Timed out after ${input.acquireTimeoutMs}ms waiting for exclusive local model lease.`,
            ),
          );
        }, input.acquireTimeoutMs);
        timeoutHandle.unref();
      }

      this.#leaseWaiters.push(waiter);
      this.#notifySubscribers();
    });
  }

  /**
   * Unloads the currently loaded local model if it is idle (no active lease).
   */
  public async unloadIdleModel(reason = "idle_unload"): Promise<{
    readonly unloaded: boolean;
    readonly providerId?: string;
    readonly modelId?: string;
  }> {
    this.#assertNotDisposed();
    if (this.#activeLease !== null || this.#transitioning) {
      return { unloaded: false };
    }
    const loaded = this.#loadedModel;
    if (!loaded) {
      return { unloaded: false };
    }
    this.#transitioning = true;
    try {
      await this.#runExclusiveUnload(loaded, reason);
      this.#loadedModel = null;
      this.#notifySubscribers();
      return {
        modelId: loaded.modelId,
        providerId: loaded.providerId,
        unloaded: true,
      };
    } finally {
      this.#transitioning = false;
      this.#pumpLeaseQueue();
    }
  }

  /**
   * Samples live memory pressure and swap usage.
   *
   * On `darwin`, asks the kernel for its pressure level and trusts it: macOS
   * leaves old pages in swap long after a busy spell, and a loaded model takes
   * most of the free memory, so neither figure alone means memory is short.
   * Without that level it falls back to `memory_pressure -Q` and swap usage. On `win32`/`linux`, evaluates `memoryInfo()`.
   *
   * When pressure reaches `"critical"` or swap exceeds the high-swap threshold,
   * automatically unloads any idle local model and pauses the idle Lima VM.
   */
  public async sampleMemoryPressure(): Promise<MemoryPressureSampleV1> {
    this.#assertNotDisposed();
    const sampledAt = this.#now().toISOString();
    const mem = this.#readMemoryInfoMb();
    const { swapWarnMb, swapCriticalMb } = this.#swapThresholds(
      mem.totalMemoryMb,
    );
    const reasons: string[] = [];

    let level: MemoryPressureLevelV1;
    let freePercent = mem.freePercent;
    let swapUsedMb = 0;
    let swapTotalMb: number | undefined;
    let source: "darwin_memory_pressure" | "os_memory_ratio" =
      "os_memory_ratio";
    let kernelLevel: MemoryPressureLevelV1 | null = null;

    if (this.#platform === "darwin") {
      const env = buildSafeLocalResourceEnv();
      const [pressureResult, swapResult] = await Promise.all([
        this.#safeRunCommand("memory_pressure", ["-Q"], {
          env,
          timeoutMs: 5_000,
        }),
        this.#safeRunCommand(
          "sysctl",
          ["vm.swapusage", "kern.memorystatus_vm_pressure_level"],
          { env, timeoutMs: 5_000 },
        ),
      ]);
      kernelLevel =
        swapResult && swapResult.exitCode === 0
          ? parseMacOsKernelPressureLevel(swapResult.stdout)
          : null;

      const parsedPressure =
        pressureResult && pressureResult.exitCode === 0
          ? parseMacOsMemoryPressureOutput(pressureResult.stdout, {
              criticalFreePercent: this.#darwinCriticalFreePercent,
              warnFreePercent: this.#darwinWarnFreePercent,
            })
          : null;

      if (parsedPressure) {
        source = "darwin_memory_pressure";
        level = kernelLevel ?? parsedPressure.level;
        if (parsedPressure.freePercent !== null) {
          freePercent = parsedPressure.freePercent;
        }
        if (level !== "normal") {
          reasons.push(
            `macOS memory_pressure reported ${level} (${freePercent}% free)`,
          );
        }
      } else {
        level =
          kernelLevel ??
          this.#classifyOsMemoryRatio(
            mem.freePercent,
            mem.freeMemoryMb,
            mem.totalMemoryMb,
          );
        if (level !== "normal") {
          reasons.push(
            `OS memory ratio reported ${level} (${mem.freePercent}% free)`,
          );
        }
      }

      const parsedSwap =
        swapResult && swapResult.exitCode === 0
          ? parseMacOsSwapUsageOutput(swapResult.stdout)
          : null;
      if (parsedSwap) {
        swapUsedMb = parsedSwap.usedMb;
        swapTotalMb = parsedSwap.totalMb;
      }
    } else {
      level = this.#classifyOsMemoryRatio(
        mem.freePercent,
        mem.freeMemoryMb,
        mem.totalMemoryMb,
      );
      if (level !== "normal") {
        reasons.push(
          `Host RAM ratio reported ${level} (${mem.freePercent}% free, ${mem.freeMemoryMb} MB free)`,
        );
      }
    }

    // Swap only matters while the kernel also reports a shortage.
    const swapCounts = kernelLevel !== "normal";
    const highSwap = swapCounts && swapUsedMb >= swapCriticalMb;
    if (highSwap) {
      level = "critical";
      reasons.push(
        `Swap usage ${swapUsedMb} MB exceeded critical threshold (${swapCriticalMb} MB)`,
      );
    } else if (swapCounts && swapUsedMb >= swapWarnMb) {
      level = maxPressureLevel(level, "warn");
      reasons.push(
        `Swap usage ${swapUsedMb} MB exceeded warning threshold (${swapWarnMb} MB)`,
      );
    }

    const sample: MemoryPressureSampleV1 = {
      freeMemoryMb: mem.freeMemoryMb,
      freePercent,
      highSwap,
      level,
      platform: this.#platform,
      reasons,
      sampledAt,
      source,
      ...(swapTotalMb !== undefined ? { swapTotalMb } : {}),
      swapUsedMb,
      totalMemoryMb: mem.totalMemoryMb,
    };

    this.#lastPressureSample = sample;

    if (level === "critical" || highSwap) {
      await this.#handleCriticalPressure(
        highSwap ? "high_swap" : "memory_pressure",
      );
    } else {
      this.#notifySubscribers();
    }

    return sample;
  }

  /**
   * Starts periodic background memory-pressure monitoring (`.unref()` timer so
   * it never blocks Node or Electron shutdown).
   */
  public startMonitoring(intervalMs = DEFAULT_MONITOR_INTERVAL_MS): void {
    this.#assertNotDisposed();
    this.stopMonitoring();
    const boundedMs = Math.max(50, Math.trunc(intervalMs));
    this.#monitorTimer = setInterval(() => {
      if (this.#disposed || this.#monitorInFlight) return;
      this.#monitorInFlight = true;
      void this.sampleMemoryPressure()
        .catch(() => undefined)
        .finally(() => {
          this.#monitorInFlight = false;
        });
    }, boundedMs);
    this.#monitorTimer.unref();
    this.#notifySubscribers();
  }

  public stopMonitoring(): void {
    if (this.#monitorTimer) {
      clearInterval(this.#monitorTimer);
      this.#monitorTimer = undefined;
      if (!this.#disposed) {
        this.#notifySubscribers();
      }
    }
  }

  /**
   * Probes running host processes for heavy Xcode, Android emulator, Gradle, or
   * native `clang++` burst workloads.
   */
  public async detectHeavyBuildProcesses(): Promise<
    readonly DetectedHeavyBuildProcessV1[]
  > {
    this.#assertNotDisposed();
    if (this.#platform === "win32") {
      // On Windows, avoid slow PowerShell calls unless a custom command runner
      // is explicitly provided via options.
      const result = await this.#safeRunCommand(
        "ps",
        ["-eo", "pid=,comm=,args="],
        {
          env: buildSafeLocalResourceEnv(),
          timeoutMs: 3_000,
        },
      );
      if (!result || result.exitCode !== 0 || !result.stdout.trim()) {
        return [];
      }
      return parseHeavyBuildProcessList(result.stdout, {
        clangBurstThreshold: this.#clangBurstThreshold,
      });
    }

    const result = await this.#safeRunCommand(
      "ps",
      ["-eo", "pid=,comm=,args="],
      {
        env: buildSafeLocalResourceEnv(),
        timeoutMs: 5_000,
      },
    );
    if (!result || result.exitCode !== 0) {
      return [];
    }
    return parseHeavyBuildProcessList(result.stdout, {
      clangBurstThreshold: this.#clangBurstThreshold,
    });
  }

  /**
   * Prepares host unified memory for a heavy native/mobile build workload:
   * 1. Registers a heavy-build reservation so new local model leases wait or
   *    report clearly that a heavy build holds system memory.
   * 2. Immediately unloads any loaded/idle local inference model.
   * 3. Pauses the idle Lima VM (never forcibly killing an active coding sandbox
   *    command unless `force: true` or `forcePauseLima: true`).
   */
  public async prepareForHeavyBuild(
    input: PrepareForHeavyBuildInputV1,
  ): Promise<HeavyBuildGuardHandleV1> {
    this.#assertNotDisposed();

    const guardId = `build_${randomUUID().slice(0, 12)}`;
    const startedAt = this.#now().toISOString();
    const label = input.label?.trim() || input.kind;
    const cooldownMs = Math.max(
      0,
      Math.trunc(input.cooldownMs ?? this.#defaultHeavyBuildCooldownMs),
    );
    const forcePauseLima =
      input.force === true || input.forcePauseLima === true;

    const record: ActiveHeavyBuildRecord = {
      cooldownMs,
      guardId,
      kind: input.kind,
      label,
      startedAt,
    };
    this.#activeHeavyBuilds.set(guardId, record);

    let unloadedModel: {
      readonly providerId: string;
      readonly modelId: string;
    } | null = null;

    // 1. Immediately unload any loaded/idle local inference model.
    if (this.#loadedModel !== null) {
      const target = this.#loadedModel;
      if (this.#activeLease !== null) {
        this.#activeLease.markPreempted();
        this.#activeLease = null;
      }
      this.#loadedModel = null;
      await this.#runExclusiveUnload(target, `heavy_build:${input.kind}`);
      unloadedModel = {
        modelId: target.modelId,
        providerId: target.providerId,
      };
    }

    // 2. Pause idle Lima VM (respecting active coding sandbox commands unless forced).
    const limaResult = await this.#invokePauseIdleLimaVm(
      `heavy_build:${input.kind}`,
      { force: forcePauseLima },
    );

    this.#notifySubscribers();

    let released = false;
    const releaseBuildGuard = (): void => {
      if (released) return;
      released = true;
      this.#activeHeavyBuilds.delete(guardId);

      if (this.#activeHeavyBuilds.size === 0 && cooldownMs > 0) {
        this.#scheduleHeavyBuildCooldown(cooldownMs);
      } else if (this.#activeHeavyBuilds.size === 0 && !this.#isInCooldown()) {
        this.#flushHeavyBuildWaiters();
      }

      if (!this.#disposed) {
        this.#notifySubscribers();
      }
    };

    return {
      guardId,
      kind: input.kind,
      label,
      limaPaused: limaResult.paused,
      ...(limaResult.skippedReason
        ? { limaSkippedReason: limaResult.skippedReason }
        : {}),
      get released(): boolean {
        return released;
      },
      releaseBuildGuard,
      startedAt,
      unloadedModel,
    };
  }

  public getExternalStoragePolicy(): ExternalStoragePolicyV1 {
    return { ...this.#externalStoragePolicy };
  }

  public setExternalStorageRoot(
    externalRootPath: string | null,
  ): ExternalStoragePolicyV1 {
    this.#assertNotDisposed();
    this.#externalStoragePolicy = createExternalStoragePolicy({
      ...this.#externalStorageOptions,
      externalRootPath,
      platform: this.#platform,
    });
    this.#notifySubscribers();
    return this.getExternalStoragePolicy();
  }

  public assertSecretsStayInternal(paths: InternalStoragePathsInputV1): void {
    assertSecretsStayInternal(paths, {
      externalRootPath: this.#externalStoragePolicy.externalRootPath,
      platform: this.#platform,
      ...(this.#externalStoragePolicy.systemDrive
        ? { systemDrive: this.#externalStoragePolicy.systemDrive }
        : {}),
    });
  }

  /**
   * Recommends safe local-model worker concurrency based on host unified
   * memory, live pressure, swap usage, heavy-build guards, and loaded-model
   * state so orchestrators avoid 16 GB Apple Silicon swap thrash.
   */
  public recommendLocalParallelism(
    options?: RecommendLocalParallelismOptionsV1,
  ): LocalParallelismRecommendationV1 {
    const snapshot = this.getSnapshot();
    const loadedModelId = snapshot.loadedModel?.modelId;
    const requested =
      options?.requestedConcurrency !== undefined &&
      Number.isFinite(options.requestedConcurrency)
        ? Math.max(0, Math.trunc(options.requestedConcurrency))
        : undefined;

    let maxLocalConcurrent: number;
    let reason: string;

    if (snapshot.disposed) {
      maxLocalConcurrent = 0;
      reason = "Local resource manager is disposed.";
    } else if (snapshot.heavyBuildActive) {
      maxLocalConcurrent = 0;
      reason =
        "Heavy build guard is active; pausing local model workers to preserve system memory.";
    } else if (snapshot.pressureLevel === "critical") {
      maxLocalConcurrent = 0;
      reason =
        "Memory pressure is critical; pausing local model workers until pressure eases.";
    } else if (snapshot.highSwap) {
      maxLocalConcurrent = 1;
      reason =
        "Swap usage is elevated; capping local model workers to 1 to prevent swap thrash.";
    } else if (snapshot.pressureLevel === "warn") {
      maxLocalConcurrent = 1;
      reason =
        "Memory pressure is elevated (warn); capping local model workers to 1.";
    } else if (snapshot.totalMemoryMb <= this.#lowMemoryThresholdMb) {
      maxLocalConcurrent = 1;
      reason = loadedModelId
        ? `Host has <=18 GB unified memory; capping local model workers to 1 and favouring already-loaded ${loadedModelId}.`
        : "Host has <=18 GB unified memory; capping local model workers to 1 to avoid memory thrash.";
    } else if (snapshot.totalMemoryMb <= DEFAULT_MEDIUM_MEMORY_THRESHOLD_MB) {
      maxLocalConcurrent = snapshot.freeMemoryMb >= 8_192 ? 2 : 1;
      reason =
        maxLocalConcurrent === 2
          ? "Medium-memory host with healthy headroom; allowing up to 2 local workers."
          : "Free memory is below 8 GB; capping local model workers to 1.";
    } else {
      maxLocalConcurrent = snapshot.freeMemoryMb >= 16_384 ? 3 : 2;
      reason =
        maxLocalConcurrent === 3
          ? "High-memory host with ample free RAM; allowing up to 3 local workers."
          : "High-memory host with moderate free RAM; allowing up to 2 local workers.";
    }

    if (requested !== undefined) {
      maxLocalConcurrent = Math.min(maxLocalConcurrent, requested);
    }

    return {
      heavyBuildActive: snapshot.heavyBuildActive,
      highSwap: snapshot.highSwap,
      ...(loadedModelId !== undefined ? { loadedModelId } : {}),
      maxLocalConcurrent,
      pressureLevel: snapshot.pressureLevel,
      reason,
    };
  }

  public getSnapshot(): LocalResourceStatusV1 {
    const sample = this.#lastPressureSample ?? this.#computeQuickSample();
    const recommendedContextTokens = computeSafeLocalContextTokens({
      freeMemoryMb: sample.freeMemoryMb,
      lowMemoryThresholdMb: this.#lowMemoryThresholdMb,
      pressureLevel: sample.level,
      totalMemoryMb: sample.totalMemoryMb,
    });

    const activeHeavyBuilds: HeavyBuildGuardSummaryV1[] = Array.from(
      this.#activeHeavyBuilds.values(),
      (item) => ({
        guardId: item.guardId,
        kind: item.kind,
        label: item.label,
        startedAt: item.startedAt,
      }),
    );

    const cooldownUntilIso =
      this.#isInCooldown() && this.#heavyBuildCooldownUntilMs !== null
        ? new Date(this.#heavyBuildCooldownUntilMs).toISOString()
        : null;

    return {
      activeHeavyBuilds,
      activeLease: this.#activeLease
        ? {
            acquiredAt: this.#activeLease.acquiredAt,
            allocatedContextTokens: this.#activeLease.allocatedContextTokens,
            ...(this.#activeLease.estimatedMemoryMb !== undefined
              ? { estimatedMemoryMb: this.#activeLease.estimatedMemoryMb }
              : {}),
            lastTouchedAt: this.#activeLease.lastTouchedAt,
            leaseId: this.#activeLease.leaseId,
            modelId: this.#activeLease.modelId,
            providerId: this.#activeLease.providerId,
            ...(this.#activeLease.reason !== undefined
              ? { reason: this.#activeLease.reason }
              : {}),
          }
        : null,
      disposed: this.#disposed,
      externalStorage: { ...this.#externalStoragePolicy },
      freeMemoryMb: sample.freeMemoryMb,
      freePercent: sample.freePercent,
      heavyBuildActive:
        this.#activeHeavyBuilds.size > 0 || cooldownUntilIso !== null,
      heavyBuildCooldownUntil: cooldownUntilIso,
      highSwap: sample.highSwap,
      lastPressureSampleAt: this.#lastPressureSample?.sampledAt ?? null,
      limaLastPausedAt: this.#limaLastPausedAt,
      limaLastPauseReason: this.#limaLastPauseReason,
      limaPaused: this.#limaPaused,
      loadedModel: this.#loadedModel
        ? {
            active: this.#activeLease !== null,
            allocatedContextTokens: this.#loadedModel.allocatedContextTokens,
            ...(this.#loadedModel.estimatedMemoryMb !== undefined
              ? { estimatedMemoryMb: this.#loadedModel.estimatedMemoryMb }
              : {}),
            lastUsedAt: this.#loadedModel.lastUsedAt,
            loadedAt: this.#loadedModel.loadedAt,
            modelId: this.#loadedModel.modelId,
            providerId: this.#loadedModel.providerId,
          }
        : null,
      monitoringActive: this.#monitorTimer !== undefined,
      pendingLeaseCount: this.#leaseWaiters.length,
      platform: this.#platform,
      pressureLevel: sample.level,
      recommendedContextTokens,
      schemaVersion: 1,
      swapUsedMb: sample.swapUsedMb,
      totalMemoryMb: sample.totalMemoryMb,
    };
  }

  public subscribe(
    listener: (snapshot: LocalResourceStatusV1) => void,
  ): () => void {
    this.#subscribers.add(listener);
    return () => {
      this.#subscribers.delete(listener);
    };
  }

  public dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.stopMonitoring();
    if (this.#cooldownTimer) {
      clearTimeout(this.#cooldownTimer);
      this.#cooldownTimer = undefined;
    }

    const disposedError = new LocalResourceDisposedError();
    while (this.#leaseWaiters.length > 0) {
      const waiter = this.#leaseWaiters.shift();
      waiter?.reject(disposedError);
    }
    while (this.#heavyBuildWaiters.length > 0) {
      const waiter = this.#heavyBuildWaiters.shift();
      waiter?.reject(disposedError);
    }
    this.#subscribers.clear();
  }

  #assertNotDisposed(): void {
    if (this.#disposed) {
      throw new LocalResourceDisposedError();
    }
  }

  #isHeavyBuildBlocking(): boolean {
    return this.#activeHeavyBuilds.size > 0 || this.#isInCooldown();
  }

  #isInCooldown(): boolean {
    if (this.#heavyBuildCooldownUntilMs === null) return false;
    if (this.#now().getTime() >= this.#heavyBuildCooldownUntilMs) {
      this.#heavyBuildCooldownUntilMs = null;
      return false;
    }
    return true;
  }

  #heavyBuildErrorMessage(): string {
    const active = Array.from(this.#activeHeavyBuilds.values());
    if (active.length > 0) {
      const labels = active.map((item) => item.label).join(", ");
      return `Cannot acquire local model lease while heavy build (${labels}) holds system memory.`;
    }
    return "Cannot acquire local model lease while post-build memory cooldown is active.";
  }

  async #ensureHeavyBuildClearedForLease(
    waitForHeavyBuildMs?: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.#isHeavyBuildBlocking()) return;
    if (!waitForHeavyBuildMs || waitForHeavyBuildMs <= 0) {
      throw new LocalResourceBusyError(
        "heavy_build_active",
        this.#heavyBuildErrorMessage(),
      );
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };
      const removeWaiter = () => {
        const index = this.#heavyBuildWaiters.indexOf(waiter);
        if (index >= 0) {
          this.#heavyBuildWaiters.splice(index, 1);
        }
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        removeWaiter();
        reject(
          new LocalResourceBusyError(
            "lease_aborted",
            "Local model lease request was aborted while waiting for heavy build.",
          ),
        );
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        removeWaiter();
        reject(
          new LocalResourceBusyError(
            "heavy_build_active",
            this.#heavyBuildErrorMessage(),
          ),
        );
      }, waitForHeavyBuildMs);
      timer.unref();

      const waiter: HeavyBuildWaiter = {
        cleanup,
        reject: (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
        resolve: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        },
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.#heavyBuildWaiters.push(waiter);
    });

    this.#assertNotDisposed();
    if (this.#isHeavyBuildBlocking()) {
      throw new LocalResourceBusyError(
        "heavy_build_active",
        this.#heavyBuildErrorMessage(),
      );
    }
  }

  #scheduleHeavyBuildCooldown(cooldownMs: number): void {
    const until = this.#now().getTime() + cooldownMs;
    this.#heavyBuildCooldownUntilMs = until;
    if (this.#cooldownTimer) {
      clearTimeout(this.#cooldownTimer);
    }
    this.#cooldownTimer = setTimeout(() => {
      this.#cooldownTimer = undefined;
      this.#heavyBuildCooldownUntilMs = null;
      if (this.#activeHeavyBuilds.size === 0) {
        this.#flushHeavyBuildWaiters();
      }
      if (!this.#disposed) {
        this.#notifySubscribers();
      }
    }, cooldownMs);
    this.#cooldownTimer.unref();
  }

  #flushHeavyBuildWaiters(): void {
    while (this.#heavyBuildWaiters.length > 0) {
      const waiter = this.#heavyBuildWaiters.shift();
      waiter?.resolve();
    }
  }

  async #grantLeaseExclusive(
    input: AcquireModelLeaseInputV1,
  ): Promise<LocalModelLeaseV1> {
    this.#transitioning = true;
    try {
      this.#assertNotDisposed();
      if (this.#isHeavyBuildBlocking()) {
        throw new LocalResourceBusyError(
          "heavy_build_active",
          this.#heavyBuildErrorMessage(),
        );
      }

      const previous = this.#loadedModel;
      if (
        previous !== null &&
        (previous.providerId !== input.providerId ||
          previous.modelId !== input.modelId)
      ) {
        await this.#runExclusiveUnload(previous, "model_switch");
        this.#loadedModel = null;
      }

      this.#assertNotDisposed();
      if (this.#isHeavyBuildBlocking()) {
        throw new LocalResourceBusyError(
          "heavy_build_active",
          this.#heavyBuildErrorMessage(),
        );
      }

      const sample = this.#lastPressureSample ?? this.#computeQuickSample();
      const allocatedContextTokens = computeSafeLocalContextTokens({
        ...(input.estimatedMemoryMb !== undefined
          ? { estimatedMemoryMb: input.estimatedMemoryMb }
          : {}),
        freeMemoryMb: sample.freeMemoryMb,
        lowMemoryThresholdMb: this.#lowMemoryThresholdMb,
        pressureLevel: sample.level,
        ...(input.requestedContextTokens !== undefined
          ? { requestedContextTokens: input.requestedContextTokens }
          : {}),
        totalMemoryMb: sample.totalMemoryMb,
      });

      const nowIso = this.#now().toISOString();
      const leaseId = `lease_${randomUUID().slice(0, 12)}`;
      let released = false;

      if (
        this.#loadedModel !== null &&
        this.#loadedModel.providerId === input.providerId &&
        this.#loadedModel.modelId === input.modelId
      ) {
        this.#loadedModel.allocatedContextTokens = allocatedContextTokens;
        this.#loadedModel.lastUsedAt = nowIso;
      } else {
        this.#loadedModel = {
          allocatedContextTokens,
          ...(input.estimatedMemoryMb !== undefined
            ? { estimatedMemoryMb: input.estimatedMemoryMb }
            : {}),
          lastUsedAt: nowIso,
          loadedAt: nowIso,
          modelId: input.modelId,
          providerId: input.providerId,
        };
      }

      const activeRecord: ActiveLeaseRecord = {
        acquiredAt: nowIso,
        allocatedContextTokens,
        ...(input.estimatedMemoryMb !== undefined
          ? { estimatedMemoryMb: input.estimatedMemoryMb }
          : {}),
        lastTouchedAt: nowIso,
        leaseId,
        markPreempted: () => {
          released = true;
        },
        modelId: input.modelId,
        providerId: input.providerId,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      };
      this.#activeLease = activeRecord;
      this.#transitioning = false;
      this.#notifySubscribers();

      const leaseHandle: LocalModelLeaseV1 = {
        acquiredAt: nowIso,
        allocatedContextTokens,
        ...(input.estimatedMemoryMb !== undefined
          ? { estimatedMemoryMb: input.estimatedMemoryMb }
          : {}),
        leaseId,
        modelId: input.modelId,
        pressureLevelAtAcquire: sample.level,
        providerId: input.providerId,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.requestedContextTokens !== undefined
          ? { requestedContextTokens: input.requestedContextTokens }
          : {}),
        get released(): boolean {
          return released;
        },
        touch: () => {
          if (released || this.#activeLease?.leaseId !== leaseId) return;
          const touchedIso = this.#now().toISOString();
          activeRecord.lastTouchedAt = touchedIso;
          if (this.#loadedModel) {
            this.#loadedModel.lastUsedAt = touchedIso;
          }
        },
        release: async (options?: ReleaseModelLeaseOptionsV1) => {
          if (released) return;
          released = true;
          if (this.#activeLease?.leaseId !== leaseId) return;

          this.#activeLease = null;
          if (this.#loadedModel) {
            this.#loadedModel.lastUsedAt = this.#now().toISOString();
          }

          if (options?.unload === true && this.#loadedModel !== null) {
            const toUnload = this.#loadedModel;
            this.#transitioning = true;
            try {
              await this.#runExclusiveUnload(
                toUnload,
                options.reason ?? "lease_released",
              );
              if (
                this.#loadedModel?.providerId === toUnload.providerId &&
                this.#loadedModel?.modelId === toUnload.modelId
              ) {
                this.#loadedModel = null;
              }
            } finally {
              this.#transitioning = false;
              if (!this.#disposed) {
                this.#notifySubscribers();
                this.#pumpLeaseQueue();
              }
            }
            return;
          }

          if (!this.#disposed) {
            this.#notifySubscribers();
            this.#pumpLeaseQueue();
          }
        },
      };

      return leaseHandle;
    } catch (error) {
      this.#transitioning = false;
      if (!this.#disposed) {
        this.#notifySubscribers();
        this.#pumpLeaseQueue();
      }
      throw error;
    }
  }

  #pumpLeaseQueue(): void {
    if (this.#disposed || this.#activeLease !== null || this.#transitioning) {
      return;
    }
    const nextWaiter = this.#leaseWaiters.shift();
    if (!nextWaiter) return;

    void this.#grantLeaseExclusive(nextWaiter.input).then(
      (lease) => nextWaiter.resolve(lease),
      (error: unknown) =>
        nextWaiter.reject(
          error instanceof Error ? error : new Error(String(error)),
        ),
    );
  }

  #removeLeaseWaiter(target: LeaseQueueWaiter): void {
    const index = this.#leaseWaiters.indexOf(target);
    if (index >= 0) {
      this.#leaseWaiters.splice(index, 1);
    }
  }

  async #runExclusiveUnload(
    target: { readonly providerId: string; readonly modelId: string },
    reason: string,
  ): Promise<boolean> {
    if (this.#unloadInFlight) {
      await this.#unloadInFlight.catch(() => false);
    }
    const task = Promise.resolve(
      this.#unloadModel({
        modelId: target.modelId,
        providerId: target.providerId,
        reason,
      }),
    ).then((result) => {
      if (result === false) return false;
      if (result && typeof result === "object" && "unloaded" in result) {
        return result.unloaded === true;
      }
      return true;
    });
    this.#unloadInFlight = task;
    try {
      return await task;
    } finally {
      if (this.#unloadInFlight === task) {
        this.#unloadInFlight = null;
      }
    }
  }

  #usedRecently(lastUsedAt: string): boolean {
    const idleMs = this.#now().getTime() - Date.parse(lastUsedAt);
    return idleMs >= 0 && idleMs < DEFAULT_MODEL_HOLD_MS;
  }

  async #handleCriticalPressure(reason: string): Promise<void> {
    // 1. Automatically unload any IDLE local model: never one in use, nor one
    //    a job used moments ago and is about to use again.
    if (
      this.#activeLease === null &&
      !this.#transitioning &&
      this.#loadedModel !== null &&
      !this.#usedRecently(this.#loadedModel.lastUsedAt)
    ) {
      const target = this.#loadedModel;
      this.#transitioning = true;
      try {
        const unloaded = await this.#runExclusiveUnload(target, reason);
        if (unloaded) {
          this.#loadedModel = null;
        }
      } catch {
        // Keep resource monitor resilient if model server already exited.
      } finally {
        this.#transitioning = false;
      }
    }

    // 2. Automatically pause the idle Lima VM ("memory_pressure").
    await this.#invokePauseIdleLimaVm("memory_pressure", { force: false });

    this.#notifySubscribers();
    this.#pumpLeaseQueue();
  }

  async #invokePauseIdleLimaVm(
    reason: string,
    options: LimaPauseIdleOptionsV1 = {},
  ): Promise<PauseIdleLimaVmResultV1> {
    try {
      if (this.#pauseIdleLimaVm) {
        const raw = await this.#pauseIdleLimaVm(reason, options);
        if (typeof raw === "boolean") {
          if (raw) {
            this.#recordLimaPaused(reason);
          }
          return { paused: raw, reason };
        }
        if (raw && typeof raw === "object" && "paused" in raw) {
          if (raw.paused) {
            this.#recordLimaPaused(reason);
          }
          return {
            ...(raw.activeOperations !== undefined
              ? { activeOperations: raw.activeOperations }
              : {}),
            paused: raw.paused,
            reason: raw.reason || reason,
            ...(raw.skippedReason ? { skippedReason: raw.skippedReason } : {}),
          };
        }
        this.#recordLimaPaused(reason);
        return { paused: true, reason };
      }

      if (this.#limaController) {
        const result = await this.#limaController.pauseIdleVm(reason, options);
        if (result.paused) {
          this.#recordLimaPaused(reason);
        }
        return result;
      }

      return {
        paused: false,
        reason,
        skippedReason: "not_configured",
      };
    } catch {
      return {
        paused: false,
        reason,
        skippedReason: "error",
      };
    }
  }

  #recordLimaPaused(reason: string): void {
    this.#limaPaused = true;
    this.#limaLastPauseReason = reason;
    this.#limaLastPausedAt = this.#now().toISOString();
  }

  #readMemoryInfoMb(): {
    readonly freeMemoryMb: number;
    readonly totalMemoryMb: number;
    readonly freePercent: number;
  } {
    const raw = this.#memoryInfo();
    const totalMemoryMb = roundTwoDecimals(
      Math.max(0, raw.totalBytes) / BYTES_PER_MB,
    );
    const freeMemoryMb = roundTwoDecimals(
      Math.max(0, raw.freeBytes) / BYTES_PER_MB,
    );
    const freePercent =
      totalMemoryMb > 0
        ? roundTwoDecimals(Math.min(100, (freeMemoryMb / totalMemoryMb) * 100))
        : 100;
    return { freeMemoryMb, freePercent, totalMemoryMb };
  }

  #swapThresholds(totalMemoryMb: number): {
    readonly swapWarnMb: number;
    readonly swapCriticalMb: number;
  } {
    const isLowMemory = totalMemoryMb <= this.#lowMemoryThresholdMb;
    const swapWarnMb =
      this.#swapWarnMbOverride ??
      (isLowMemory ? DEFAULT_SWAP_WARN_MB_16GB : DEFAULT_SWAP_WARN_MB_LARGE);
    const swapCriticalMb =
      this.#swapCriticalMbOverride ??
      (isLowMemory
        ? DEFAULT_SWAP_CRITICAL_MB_16GB
        : DEFAULT_SWAP_CRITICAL_MB_LARGE);
    return { swapCriticalMb, swapWarnMb };
  }

  #classifyOsMemoryRatio(
    freePercent: number,
    freeMemoryMb: number,
    totalMemoryMb: number,
  ): MemoryPressureLevelV1 {
    const isLowMemory = totalMemoryMb <= this.#lowMemoryThresholdMb;
    if (
      freePercent <= this.#osCriticalFreePercent ||
      (isLowMemory && totalMemoryMb > 0 && freeMemoryMb <= 1_024)
    ) {
      return "critical";
    }
    if (
      freePercent <= this.#osWarnFreePercent ||
      (isLowMemory && totalMemoryMb > 0 && freeMemoryMb <= 2_560)
    ) {
      return "warn";
    }
    return "normal";
  }

  #computeQuickSample(): MemoryPressureSampleV1 {
    const mem = this.#readMemoryInfoMb();
    const level = this.#classifyOsMemoryRatio(
      mem.freePercent,
      mem.freeMemoryMb,
      mem.totalMemoryMb,
    );
    return {
      freeMemoryMb: mem.freeMemoryMb,
      freePercent: mem.freePercent,
      highSwap: false,
      level,
      platform: this.#platform,
      reasons: [],
      sampledAt: this.#now().toISOString(),
      source: "os_memory_ratio",
      swapUsedMb: 0,
      totalMemoryMb: mem.totalMemoryMb,
    };
  }

  async #safeRunCommand(
    command: string,
    args: readonly string[],
    options: {
      readonly env: NodeJS.ProcessEnv;
      readonly timeoutMs: number;
    },
  ): Promise<LocalResourceCommandResultV1 | null> {
    try {
      return await this.#runCommand(command, args, options);
    } catch {
      return null;
    }
  }

  #notifySubscribers(): void {
    if (this.#subscribers.size === 0) return;
    const snapshot = this.getSnapshot();
    for (const listener of this.#subscribers) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors so resource management stays healthy.
      }
    }
  }
}
