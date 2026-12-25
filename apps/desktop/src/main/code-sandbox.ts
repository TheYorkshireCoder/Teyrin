import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  StreamFailureDigestCapture,
  type CommandFailureDigestV1,
  type CommandTimeoutReasonV1,
} from "./command-output-evidence.js";
import { SeatbeltCodeSandbox } from "./seatbelt-code-sandbox.js";

import {
  buildSafeLimaHostEnv,
  DEFAULT_LIMA_INSTANCE_NAME,
  LIMA_SANDBOX_ROOT,
  LIMA_SANDBOX_USER,
  LIMA_USERNS_SETUP_LINES,
  buildLimaSandboxSelfTestLines,
  LimaVmController,
  type LimaCommandRunner,
  type LimaPauseIdleOptionsV1,
  type LimaPauseIdleResultV1,
} from "./lima-vm.js";

/*
 * Where the coding agent's commands run: the Teyrin WSL sandbox, as its own
 * unprivileged user, in one directory per workspace. The distro has drive
 * mounts and Windows interop turned off, so nothing run here can read the
 * owner's files or start a Windows program; a granted folder is copied in.
 * Every command has a time limit, its output is capped, nothing it starts
 * outlives it, and it has no network unless the owner approved that.
 */

export interface SandboxResultV1 {
  /** Set when the command reached its time limit and was kept running. */
  readonly backgroundProcessId?: string;
  readonly digest?: CommandFailureDigestV1;
  readonly durationMs?: number;
  readonly exitCode: number;
  readonly output: string;
  readonly redactedLines?: readonly string[];
  readonly signal?: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly timeoutReason?: CommandTimeoutReasonV1 | null;
  readonly truncated: boolean;
}

export interface SandboxRunOptionsV1 {
  readonly input?: Buffer;
  readonly maxOutputBytes?: number;
  /** Network access; off unless the owner approved it. */
  readonly network?: boolean;
  /** Live streaming callback invoked as stdout/stderr chunks arrive. */
  readonly onOutput?: (chunk: string, stream: "stdout" | "stderr") => void;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface SandboxProcessHandleV1 {
  readonly pid?: number;
  write(data: string): void;
  kill(signal?: NodeJS.Signals): void;
  onData(
    listener: (chunk: string, stream: "stdout" | "stderr") => void,
  ): () => void;
  onExit(
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): () => void;
}

export interface CodeImportProgressV1 {
  readonly phase: string;
  readonly bytesCopied?: number;
  readonly detail?: string;
}

export interface CodeSandboxV1 {
  /** Root of a workspace, as seen inside the sandbox. */
  workspacePath(workspaceId: string): string;
  /** Runs a bash script in a workspace; `input` is appended after it as data. */
  run(
    workspaceId: string,
    script: string,
    options?: SandboxRunOptionsV1,
  ): Promise<SandboxResultV1>;
  /**
   * Copies a host folder into a workspace, or into a folder inside it. Build
   * folders are left out unless `exact` is set (for a git directory).
   */
  importFolder(
    hostPath: string,
    workspaceId: string,
    options?: {
      readonly exact?: boolean;
      /**
       * Skip `.git` (including `.git/objects`) when lazily syncing a
       * Direct-Folder workspace for isolated shell execution, cutting copy
       * size by ~100x on repos with large git histories.
       */
      readonly excludeGit?: boolean;
      readonly into?: string;
      readonly onProgress?: (progress: CodeImportProgressV1) => void;
    },
  ): Promise<void>;
  /**
   * Streams workspace files (excluding `.git` and build caches) out of the
   * sandbox into a granted host folder via tar.
   */
  exportFolder?(
    workspaceId: string,
    hostPath: string,
    options?: { readonly paths?: readonly string[] },
  ): Promise<void>;
  removeWorkspace(workspaceId: string): Promise<void>;
  /**
   * Spawns a long-lived managed process inside the workspace's isolated
   * namespace (for dev servers, watchers, or PTY shells).
   */
  spawnCommand?(
    workspaceId: string,
    script: string,
    options?: { readonly network?: boolean; readonly pty?: boolean },
  ): Promise<SandboxProcessHandleV1>;
  /** Spawns a persistent interactive Linux PTY shell inside the workspace. */
  spawnShell?(workspaceId: string): Promise<SandboxProcessHandleV1>;
  /**
   * Runs a maintenance/inspection script inside the sandbox outside a specific
   * workspace (for toolchain inspection and provisioning).
   */
  runSystem?(
    script: string,
    options?: SandboxRunOptionsV1 & { readonly asRoot?: boolean },
  ): Promise<SandboxResultV1>;
  /**
   * Pauses an idle guest VM (e.g., macOS Lima VM) under memory pressure or
   * before heavy local builds without interrupting active commands unless forced.
   */
  pauseIdleVm?(
    reason: string,
    options?: LimaPauseIdleOptionsV1,
  ): Promise<LimaPauseIdleResultV1>;
  /** Releases host timers or background resources held by the sandbox. */
  dispose?(): void;
}

const DISTRIBUTION = "Ubuntu-24.04";
const USER = "teyrin-code";
const ROOT = `/home/${USER}/workspaces`;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_OUTPUT_BYTES = 64 * 1024;
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_GITIGNORE_EXCLUDES = 100;
const MAX_GITIGNORE_FILE_BYTES = 256 * 1024;

/** Path prefix inside the sandbox so user-local & provisioned toolchains are found. */
export const SANDBOX_PATH_PREFIX = `/home/${USER}/.local/bin:/home/${USER}/.nvm/current/bin:/home/${USER}/.cargo/bin:/usr/local/bin:/usr/bin:/bin`;

/** Left behind when a folder is copied in or out: rebuilt, not owned, or huge. */
export const IMPORT_EXCLUDES: readonly string[] = [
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
];

/**
 * Extracts safe tar `--exclude` patterns from a `.gitignore` file's contents.
 * Skips comments, blank lines, negations (`!`), unsafe patterns, and never
 * excludes `.git` itself. Capped at `MAX_GITIGNORE_EXCLUDES` patterns.
 */
export function parseGitignoreExcludes(content: string): readonly string[] {
  const base = new Set(IMPORT_EXCLUDES);
  const seen = new Set<string>();
  const patterns: string[] = [];
  for (const rawLine of content.split(/\r?\n/u)) {
    if (patterns.length >= MAX_GITIGNORE_EXCLUDES) break;
    const trimmed = rawLine.trim();
    if (
      !trimmed ||
      trimmed.startsWith("#") ||
      trimmed.startsWith("!") ||
      trimmed.startsWith("-") ||
      /[\0\r\n]/u.test(trimmed)
    ) {
      continue;
    }
    const normalized = trimmed
      .replace(/\\/gu, "/")
      .replace(/^(?:\.\/)+/u, "")
      .replace(/^\/+/u, "")
      .replace(/\/+$/u, "");
    if (!normalized || normalized.length > 200) continue;
    const segments = normalized.split("/");
    if (segments.some((segment) => segment === "" || segment === "..")) {
      continue;
    }
    const lower = normalized.toLowerCase();
    // Never exclude everything or `.git`.
    if (
      lower === "." ||
      lower === "*" ||
      lower === "**" ||
      lower === "**/*" ||
      lower === ".git" ||
      lower.startsWith(".git/") ||
      segments.some((segment) => segment.toLowerCase() === ".git")
    ) {
      continue;
    }
    if (base.has(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    patterns.push(normalized);
  }
  return patterns;
}

/** Reads root `.gitignore` patterns from `hostPath` if present. */
export function readGitignoreExcludes(hostPath: string): readonly string[] {
  const gitignorePath = join(hostPath, ".gitignore");
  if (!existsSync(gitignorePath)) return [];
  let fd: number | undefined;
  try {
    const stat = lstatSync(gitignorePath);
    if (!stat.isFile()) return [];
    const bytesToRead = Math.min(stat.size, MAX_GITIGNORE_FILE_BYTES);
    if (bytesToRead <= 0) return [];
    fd = openSync(gitignorePath, "r");
    const buffer = Buffer.alloc(bytesToRead);
    const bytesRead = readSync(fd, buffer, 0, bytesToRead, 0);
    return parseGitignoreExcludes(
      buffer.subarray(0, bytesRead).toString("utf8"),
    );
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/** Combines standard build excludes with safe root `.gitignore` excludes. */
export function buildImportExcludes(hostPath: string): readonly string[] {
  return [...IMPORT_EXCLUDES, ...readGitignoreExcludes(hostPath)];
}

/**
 * Selects non-excluded top-level entries for `tar.exe` so excluded giant
 * folders (like `.toolchain`, `.runtime`, `node_modules`) are never even
 * entered by Windows bsdtar. Falls back to `["."]` when >200 entries or
 * unreadable; returns `[]` when every top-level entry is excluded.
 */
export function selectTopLevelImportEntries(
  hostPath: string,
  excludes: readonly string[],
): readonly string[] {
  let entries;
  try {
    entries = readdirSync(hostPath, { withFileTypes: true });
  } catch {
    return ["."];
  }
  const kept: string[] = [];
  for (const entry of entries) {
    if (matchesSimpleExclude(entry.name, entry.name, excludes)) continue;
    kept.push(`./${entry.name}`);
    if (kept.length > 200) return ["."];
  }
  return kept;
}

export function matchesSimpleExclude(
  name: string,
  relativePath: string,
  excludes: readonly string[],
): boolean {
  for (const pattern of excludes) {
    if (!pattern.includes("*") && !pattern.includes("?")) {
      if (name === pattern || relativePath === pattern) return true;
      continue;
    }
    const escaped = pattern
      .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
      .replace(/\*\*/gu, ".*")
      .replace(/\*/gu, "[^/]*")
      .replace(/\?/gu, "[^/]");
    const matcher = new RegExp(`^${escaped}$`, "u");
    if (
      (pattern.includes("/") && matcher.test(relativePath)) ||
      (!pattern.includes("/") && matcher.test(name))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Bounded top-level size scan used when a folder exceeds `MAX_IMPORT_BYTES`
 * so the owner gets an actionable list of the largest non-ignored items.
 */
export function inspectLargestTopLevelItems(
  hostPath: string,
  options: {
    readonly excludes?: readonly string[];
    readonly maxDepth?: number;
    readonly maxEntries?: number;
    readonly maxTimeMs?: number;
    readonly topN?: number;
  } = {},
): readonly { readonly bytes: number; readonly name: string }[] {
  const excludes = options.excludes ?? IMPORT_EXCLUDES;
  const maxDepth = options.maxDepth ?? 10;
  const maxEntries = options.maxEntries ?? 20_000;
  const deadline = Date.now() + (options.maxTimeMs ?? 1_500);
  const topN = options.topN ?? 3;
  let visited = 0;

  const measureDir = (
    dirPath: string,
    relPrefix: string,
    depth: number,
  ): number => {
    if (depth > maxDepth || visited >= maxEntries || Date.now() > deadline) {
      return 0;
    }
    let total = 0;
    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      if (visited >= maxEntries || Date.now() > deadline) break;
      visited += 1;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (matchesSimpleExclude(entry.name, rel, excludes)) continue;
      if (entry.isSymbolicLink()) continue;
      const full = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += measureDir(full, rel, depth + 1);
      } else if (entry.isFile()) {
        try {
          total += lstatSync(full).size;
        } catch {
          // Ignore unreadable files during diagnostic scan.
        }
      }
    }
    return total;
  };

  let topEntries;
  try {
    topEntries = readdirSync(hostPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const sizes: Array<{ bytes: number; name: string }> = [];
  for (const entry of topEntries) {
    if (visited >= maxEntries || Date.now() > deadline) break;
    visited += 1;
    if (matchesSimpleExclude(entry.name, entry.name, excludes)) continue;
    if (entry.isSymbolicLink()) continue;
    const full = join(hostPath, entry.name);
    let bytes = 0;
    if (entry.isDirectory()) {
      bytes = measureDir(full, entry.name, 1);
    } else if (entry.isFile()) {
      try {
        bytes = lstatSync(full).size;
      } catch {
        bytes = 0;
      }
    }
    if (bytes > 0) {
      sizes.push({ bytes, name: entry.name });
    }
  }
  sizes.sort((left, right) => right.bytes - left.bytes);
  return sizes.slice(0, topN);
}

export function formatHumanBytes(bytes: number): string {
  const gb = 1024 * 1024 * 1024;
  const mb = 1024 * 1024;
  const kb = 1024;
  if (bytes >= gb) return `${(bytes / gb).toFixed(1)} GB`;
  if (bytes >= mb) {
    const value = bytes / mb;
    return value >= 10 ? `${Math.round(value)} MB` : `${value.toFixed(1)} MB`;
  }
  if (bytes >= kb) return `${Math.round(bytes / kb)} KB`;
  return `${bytes} B`;
}

export function formatOversizedImportError(
  hostPath: string,
  excludes?: readonly string[],
): string {
  const largest = inspectLargestTopLevelItems(hostPath, {
    excludes: excludes ?? buildImportExcludes(hostPath),
  });
  if (largest.length > 0) {
    const summary = largest
      .map((item) => `${item.name} ${formatHumanBytes(item.bytes)}`)
      .join(", ");
    return `That folder is larger than 2 GB even without build and ignored folders (largest items: ${summary}). Open a smaller subfolder or add large folders to .gitignore.`;
  }
  return "That folder is larger than 2 GB even without build and ignored folders. Open a smaller subfolder or add large folders to .gitignore.";
}

/** PTY bootstrap script used for persistent interactive shells inside WSL. */
export const PTY_SHELL_SCRIPT = [
  `export TERM=xterm-256color`,
  `export PS1='\\w\\$ '`,
  `if command -v python3 >/dev/null 2>&1; then`,
  `  exec python3 -c 'import pty; pty.spawn(["/bin/bash", "--noprofile", "--norc"])'`,
  `elif [ -x /usr/bin/script ]; then`,
  `  exec /usr/bin/script -qfc "/bin/bash --noprofile --norc" /dev/null`,
  `else`,
  `  exec /bin/bash --noprofile --norc -i`,
  `fi`,
].join("\n");

const SAFE_WINDOWS_ENV_KEYS = new Set([
  "APPDATA",
  "COMSPEC",
  "COMPUTERNAME",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "OS",
  "PATH",
  "PATHEXT",
  "Path",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "SystemDrive",
  "SystemRoot",
  "TEMP",
  "TMP",
  "USERNAME",
  "USERPROFILE",
  "WINDIR",
]);

/** Minimal host environment for spawning wsl.exe / tar.exe (never passes WSLENV or secrets). */
export function buildSafeHostEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && SAFE_WINDOWS_ENV_KEYS.has(key)) env[key] = value;
  }
  return env;
}

export function assertWorkspaceId(value: string): string {
  if (!/^ws_[a-f0-9]{12}$/u.test(value))
    throw new TypeError("Workspace id is invalid.");
  return value;
}

/** Validates a relative path being exported from the sandbox to the host. */
export function assertExportRelativePath(path: string): string {
  const clean = path.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "");
  if (
    !clean ||
    clean.length > 500 ||
    clean.startsWith("/") ||
    clean.startsWith("-") ||
    /[\0\r\n]/u.test(clean)
  ) {
    throw new TypeError(
      `"${path.slice(0, 80)}" is not a valid export path inside the workspace.`,
    );
  }
  const parts = clean.split("/");
  if (
    parts.some((part) => {
      const normalized = part.toLowerCase().replace(/[. ]+$/u, "");
      return (
        part === ".." ||
        part === "" ||
        normalized === ".git" ||
        normalized === "git~1"
      );
    })
  ) {
    throw new TypeError(
      `"${path.slice(0, 80)}" is not a valid export path inside the workspace.`,
    );
  }
  return clean;
}

/**
 * Distinguishes true timeouts from OOM kills (exit 137 before timeout elapsed)
 * or explicit user cancellations.
 */
export function didCommandTimeOut(input: {
  readonly aborted: boolean;
  readonly commandTimeoutMs?: number;
  readonly elapsedMs: number;
  readonly exitCode: number;
  readonly timerFired: boolean;
}): boolean {
  if (input.timerFired || input.exitCode === 124) return true;
  if (input.aborted) return false;
  if (
    input.exitCode === 137 &&
    input.commandTimeoutMs !== undefined &&
    input.elapsedMs >= input.commandTimeoutMs
  ) {
    return true;
  }
  return false;
}

function killWindowsProcessTree(pid: number): void {
  if (process.platform !== "win32" || !Number.isSafeInteger(pid) || pid <= 0)
    return;
  try {
    const taskkill = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    const killer = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], {
      env: buildSafeHostEnv(),
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => undefined);
  } catch {
    // Best-effort process tree cleanup.
  }
}

export function sandboxEnvExportLine(asRoot = false): string {
  const home = asRoot ? "/root" : `/home/${USER}`;
  const path = asRoot
    ? `${SANDBOX_PATH_PREFIX}:/usr/local/sbin:/usr/sbin:/sbin:$PATH`
    : `${SANDBOX_PATH_PREFIX}:$PATH`;
  return `export HOME=${home} LANG=C.UTF-8 GIT_TERMINAL_PROMPT=0 PATH="${path}"`;
}

function isLikelyUtf16LeTextByte(byte: number): boolean {
  return (
    byte === 0x09 ||
    byte === 0x0a ||
    byte === 0x0d ||
    (byte >= 0x20 && byte <= 0x7e) ||
    byte >= 0xa0
  );
}

function isLikelyUtf16Le(buffer: Buffer): boolean {
  if (buffer.byteLength < 2) return false;
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return true;
  const pairs = Math.floor(buffer.byteLength / 2);
  let evenNul = 0;
  let oddNul = 0;
  let oddNulTextEven = 0;
  let consecutiveOddNul = 0;
  let maxConsecutiveOddNul = 0;
  for (let i = 0; i < pairs; i += 1) {
    const lo = buffer[i * 2]!;
    const hi = buffer[i * 2 + 1]!;
    if (lo === 0) evenNul += 1;
    if (hi === 0 && isLikelyUtf16LeTextByte(lo)) {
      oddNul += 1;
      oddNulTextEven += 1;
      consecutiveOddNul += 1;
      if (consecutiveOddNul > maxConsecutiveOddNul) {
        maxConsecutiveOddNul = consecutiveOddNul;
      }
    } else {
      if (hi === 0) oddNul += 1;
      consecutiveOddNul = 0;
    }
  }
  if (pairs === 1) {
    return oddNul === 1 && oddNulTextEven === 1;
  }
  return (
    oddNul >= 2 &&
    oddNulTextEven === oddNul &&
    maxConsecutiveOddNul >= 2 &&
    oddNul * 2 >= pairs &&
    evenNul * 10 <= oddNul
  );
}

/**
 * Decodes `wsl.exe` stdout/stderr buffers cleanly, converting UTF-16LE
 * subsystem diagnostics (such as `WSL_E_DISTRO_NOT_FOUND`, with or without BOM)
 * into readable UTF-8 text while leaving normal UTF-8 process output untouched.
 */
export function decodeWslOutput(input: Buffer | string): string {
  if (typeof input === "string") {
    if (!input.includes("\0")) return input;
    return input.replace(/^\ufeff/u, "").replace(/\0/gu, "");
  }
  if (input.byteLength === 0) return "";
  const hasBom =
    input.byteLength >= 2 && input[0] === 0xff && input[1] === 0xfe;
  if (!hasBom && !input.includes(0)) {
    return input.toString("utf8");
  }
  if (isLikelyUtf16Le(input)) {
    const payload = hasBom ? input.subarray(2) : input;
    const evenLength = payload.byteLength - (payload.byteLength % 2);
    return payload
      .subarray(0, evenLength)
      .toString("utf16le")
      .replace(/^\ufeff/u, "")
      .replace(/\0/gu, "");
  }
  // Handle an odd-aligned UTF-16LE slice (for example, a truncated tail).
  if (
    input.byteLength >= 3 &&
    input[0] === 0x00 &&
    isLikelyUtf16Le(input.subarray(1))
  ) {
    const payload = input.subarray(1);
    const evenLength = payload.byteLength - (payload.byteLength % 2);
    return payload
      .subarray(0, evenLength)
      .toString("utf16le")
      .replace(/^\ufeff/u, "")
      .replace(/\0/gu, "");
  }
  return input.toString("utf8");
}

class WslStreamDecoder {
  #pending: Buffer = Buffer.alloc(0);
  #decoder: StringDecoder | undefined;
  #isUtf16Le = false;

  write(chunk: Buffer): string {
    if (chunk.byteLength === 0) return "";
    if (this.#decoder) {
      const text = this.#decoder.write(chunk);
      return this.#isUtf16Le ? text.replace(/\0/gu, "") : text;
    }
    this.#pending =
      this.#pending.byteLength > 0
        ? Buffer.concat([this.#pending, chunk])
        : chunk;
    const hasBom =
      this.#pending.byteLength >= 2 &&
      this.#pending[0] === 0xff &&
      this.#pending[1] === 0xfe;
    if (hasBom) {
      return this.#commit();
    }
    // Wait for a second byte before deciding (handles 1-byte chunks and split BOM).
    if (this.#pending.byteLength < 2) {
      return "";
    }
    // Plain UTF-8 chunks contain no NUL bytes and no BOM: emit immediately so
    // interactive shells never stall on short prompts.
    if (!this.#pending.includes(0)) {
      return this.#commit();
    }
    // Contains NUL bytes: wait for at least 4 bytes (2 UTF-16LE code units)
    // before committing to UTF-16LE vs UTF-8.
    if (this.#pending.byteLength < 4) {
      return "";
    }
    return this.#commit();
  }

  end(): string {
    let out = "";
    if (!this.#decoder && this.#pending.byteLength > 0) {
      out += this.#commit();
    }
    if (this.#decoder) {
      const rem = this.#decoder.end();
      out += this.#isUtf16Le ? rem.replace(/\0/gu, "") : rem;
    }
    return out;
  }

  #commit(): string {
    const buf = this.#pending;
    this.#pending = Buffer.alloc(0);
    if (isLikelyUtf16Le(buf)) {
      this.#isUtf16Le = true;
      this.#decoder = new StringDecoder("utf16le");
      const hasBom = buf.byteLength >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
      const payload = hasBom ? buf.subarray(2) : buf;
      return this.#decoder
        .write(payload)
        .replace(/^\ufeff/u, "")
        .replace(/\0/gu, "");
    }
    this.#isUtf16Le = false;
    this.#decoder = new StringDecoder("utf8");
    return this.#decoder.write(buf);
  }
}

/** Wraps a Node ChildProcess in a clean, UTF-8-safe SandboxProcessHandleV1. */
export function wrapChildProcess(
  child: ChildProcessWithoutNullStreams,
  options: { readonly decodeUtf16Le?: boolean } = {},
): SandboxProcessHandleV1 {
  const dataListeners = new Set<
    (chunk: string, stream: "stdout" | "stderr") => void
  >();
  const exitListeners = new Set<
    (code: number | null, signal: NodeJS.Signals | null) => void
  >();
  const stdoutDecoder = options.decodeUtf16Le
    ? new WslStreamDecoder()
    : new StringDecoder("utf8");
  const stderrDecoder = options.decodeUtf16Le
    ? new WslStreamDecoder()
    : new StringDecoder("utf8");
  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;

  const emitData = (text: string, stream: "stdout" | "stderr") => {
    if (!text) return;
    for (const listener of dataListeners) {
      try {
        listener(text, stream);
      } catch {
        // Never allow a subscriber failure to terminate the managed process.
      }
    }
  };

  const emitExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (exited) return;
    exited = true;
    exitCode = code;
    exitSignal = signal;
    const remOut = stdoutDecoder.end();
    if (remOut) emitData(remOut, "stdout");
    const remErr = stderrDecoder.end();
    if (remErr) emitData(remErr, "stderr");
    for (const listener of exitListeners) {
      try {
        listener(code, signal);
      } catch {
        // Ignore subscriber errors during teardown.
      }
    }
  };

  child.stdout.on("data", (chunk: Buffer) => {
    emitData(stdoutDecoder.write(chunk), "stdout");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    emitData(stderrDecoder.write(chunk), "stderr");
  });
  child.stdin.on("error", () => undefined);
  child.on("error", () => {
    emitExit(1, null);
  });
  child.on("close", (code, signal) => {
    emitExit(code, signal);
  });

  return {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    write(data: string): void {
      if (exited || child.stdin.destroyed || !child.stdin.writable) return;
      child.stdin.write(data, "utf8");
    },
    kill(signal?: NodeJS.Signals): void {
      if (exited) return;
      try {
        if (!child.stdin.destroyed && child.stdin.writable) {
          // Send Ctrl+C (ETX) before termination so interactive shells/commands wind down cleanly.
          child.stdin.write("\x03");
          child.stdin.end();
        } else if (!child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {
        // Ignore stdin write/close errors.
      }
      try {
        child.kill(signal ?? "SIGTERM");
      } catch {
        // Process may already have exited.
      }
      if (child.pid !== undefined) {
        killWindowsProcessTree(child.pid);
      }
    },
    onData(listener) {
      dataListeners.add(listener);
      return () => {
        dataListeners.delete(listener);
      };
    },
    onExit(listener) {
      if (exited) {
        const code = exitCode;
        const signal = exitSignal;
        queueMicrotask(() => {
          try {
            listener(code, signal);
          } catch {
            // Ignore subscriber errors.
          }
        });
        return () => undefined;
      }
      exitListeners.add(listener);
      return () => {
        exitListeners.delete(listener);
      };
    },
  };
}

export class WslCodeSandbox implements CodeSandboxV1 {
  #ready: Promise<void> | undefined;

  public constructor(
    private readonly options: {
      readonly distribution?: string;
      readonly wslPath?: string;
    } = {},
  ) {}

  workspacePath(workspaceId: string): string {
    return `${ROOT}/${assertWorkspaceId(workspaceId)}`;
  }

  async run(
    workspaceId: string,
    script: string,
    options: SandboxRunOptionsV1 = {},
  ): Promise<SandboxResultV1> {
    await this.#ensureReady();
    const timeoutMs = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    );
    const seconds = Math.ceil(timeoutMs / 1_000);
    // The script is an argument to bash; stdin carries only data the
    // script reads (file contents, a patch, a token), never code.
    const body =
      `cd ${this.workspacePath(workspaceId)} || exit 97\n` +
      `${sandboxEnvExportLine(false)}\n` +
      script;
    return this.#spawn(
      [
        "--distribution",
        this.#distribution,
        "--user",
        USER,
        "--exec",
        // Its own process namespace, so nothing it starts outlives it, and
        // no network unless asked: a command cannot send the code anywhere.
        "/usr/bin/unshare",
        "--pid",
        "--fork",
        "--kill-child",
        "--map-current-user",
        "--mount-proc",
        ...(options.network ? [] : ["--net"]),
        "/usr/bin/timeout",
        "--kill-after=5",
        String(seconds),
        "/bin/bash",
        "--noprofile",
        "--norc",
        "-c",
        body,
      ],
      options.input ?? Buffer.alloc(0),
      options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES,
      timeoutMs + 10_000,
      options.signal,
      options.onOutput,
      timeoutMs,
    );
  }

  async runSystem(
    script: string,
    options: SandboxRunOptionsV1 & { readonly asRoot?: boolean } = {},
  ): Promise<SandboxResultV1> {
    await this.#ensureReady();
    const asRoot = options.asRoot === true;
    const timeoutMs = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    );
    const seconds = Math.ceil(timeoutMs / 1_000);
    const body =
      `cd ${asRoot ? "/root" : `/home/${USER}`} || exit 97\n` +
      `${sandboxEnvExportLine(asRoot)}\n` +
      script;
    const execArgs = asRoot
      ? [
          "/usr/bin/timeout",
          "--kill-after=5",
          String(seconds),
          "/bin/bash",
          "--noprofile",
          "--norc",
          "-c",
          body,
        ]
      : [
          "/usr/bin/unshare",
          "--pid",
          "--fork",
          "--kill-child",
          "--map-current-user",
          "--mount-proc",
          ...(options.network ? [] : ["--net"]),
          "/usr/bin/timeout",
          "--kill-after=5",
          String(seconds),
          "/bin/bash",
          "--noprofile",
          "--norc",
          "-c",
          body,
        ];
    return this.#spawn(
      [
        "--distribution",
        this.#distribution,
        "--user",
        asRoot ? "root" : USER,
        "--exec",
        ...execArgs,
      ],
      options.input ?? Buffer.alloc(0),
      options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES,
      timeoutMs + 10_000,
      options.signal,
      options.onOutput,
      timeoutMs,
    );
  }

  async spawnCommand(
    workspaceId: string,
    script: string,
    options: { readonly network?: boolean; readonly pty?: boolean } = {},
  ): Promise<SandboxProcessHandleV1> {
    const workspace = this.workspacePath(workspaceId);
    await this.#ensureReady();
    const body =
      `cd ${workspace} || exit 97\n` +
      `${sandboxEnvExportLine(false)}\n` +
      (options.pty ? `export TERM=xterm-256color\n` : "") +
      script;
    const child = spawn(
      this.#wslPath,
      [
        "--distribution",
        this.#distribution,
        "--user",
        USER,
        "--exec",
        "/usr/bin/unshare",
        "--pid",
        "--fork",
        "--kill-child",
        "--map-current-user",
        "--mount-proc",
        ...(options.network ? [] : ["--net"]),
        "/bin/bash",
        "--noprofile",
        "--norc",
        "-c",
        body,
      ],
      {
        env: buildSafeHostEnv(),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    return wrapChildProcess(child, { decodeUtf16Le: true });
  }

  async spawnShell(workspaceId: string): Promise<SandboxProcessHandleV1> {
    return this.spawnCommand(workspaceId, PTY_SHELL_SCRIPT, {
      network: false,
      pty: true,
    });
  }

  async importFolder(
    hostPath: string,
    workspaceId: string,
    options: {
      readonly exact?: boolean;
      readonly excludeGit?: boolean;
      readonly into?: string;
      readonly onProgress?: (progress: CodeImportProgressV1) => void;
    } = {},
  ): Promise<void> {
    if (
      options.into !== undefined &&
      !/^[A-Za-z0-9._-]{1,64}$/u.test(options.into)
    )
      throw new TypeError("Import folder name is invalid.");
    const emitProgress = (progress: CodeImportProgressV1) => {
      try {
        options.onProgress?.(progress);
      } catch {
        // Never allow a progress subscriber error to fail import.
      }
    };
    emitProgress({
      detail: "Starting coding sandbox…",
      phase: "preparing_sandbox",
    });
    await this.#ensureReady();
    const target = `${this.workspacePath(workspaceId)}${options.into ? `/${options.into}` : ""}`;
    const baseExcludes = options.exact ? [] : buildImportExcludes(hostPath);
    const excludes =
      !options.exact && options.excludeGit
        ? [...baseExcludes, ".git"]
        : baseExcludes;
    const topEntries = options.exact
      ? ["."]
      : selectTopLevelImportEntries(hostPath, excludes);
    if (topEntries.length === 0) {
      const mk = await this.#spawn(
        [
          "--distribution",
          this.#distribution,
          "--user",
          USER,
          "--exec",
          "/bin/mkdir",
          "-p",
          "--",
          target,
        ],
        Buffer.alloc(0),
        4_096,
        30_000,
      );
      if (mk.exitCode !== 0) {
        throw new Error(
          mk.output.trim()
            ? `The folder could not be copied into the sandbox: ${mk.output.trim().slice(0, 300)}`
            : "The folder could not be copied into the sandbox.",
        );
      }
      return;
    }
    const tar = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "tar.exe",
    );
    const hostEnv = buildSafeHostEnv();
    emitProgress({
      bytesCopied: 0,
      detail: "Copying files into sandbox…",
      phase: "copying",
    });
    await new Promise<void>((resolve, reject) => {
      const source = spawn(
        tar,
        [
          "-c",
          "-f",
          "-",
          ...excludes.flatMap((name) => ["--exclude", name]),
          "-C",
          hostPath,
          ...topEntries,
        ],
        { env: hostEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
      const sink = spawn(
        this.#wslPath,
        [
          "--distribution",
          this.#distribution,
          "--user",
          USER,
          "--exec",
          "/bin/sh",
          "-c",
          `mkdir -p ${target} && tar -x -f - -C ${target} --no-same-owner`,
        ],
        { env: hostEnv, stdio: ["pipe", "ignore", "pipe"], windowsHide: true },
      );
      let bytes = 0;
      let lastReportedAt = 0;
      let lastReportedBytes = 0;
      let failure: Error | undefined;
      let sourceCode: number | null | undefined;
      let sinkCode: number | null | undefined;
      let settled = false;
      const sourceErr = new OutputCapture(4_096);
      const sinkErr = new OutputCapture(4_096, { decodeUtf16Le: true });

      const finish = () => {
        if (settled || sourceCode === undefined || sinkCode === undefined)
          return;
        settled = true;
        if (failure) {
          reject(failure);
          return;
        }
        if (sourceCode !== 0 || sinkCode !== 0) {
          const detail = [sourceErr.text().trim(), sinkErr.text().trim()]
            .filter(Boolean)
            .join(" | ");
          reject(
            new Error(
              detail
                ? `The folder could not be copied into the sandbox: ${detail.slice(0, 300)}`
                : "The folder could not be copied into the sandbox.",
            ),
          );
          return;
        }
        if (bytes > 0 && bytes !== lastReportedBytes) {
          emitProgress({
            bytesCopied: bytes,
            detail: `Copied ${formatHumanBytes(bytes)} into sandbox…`,
            phase: "copying",
          });
        }
        resolve();
      };

      const failEarly = (error: Error) => {
        if (settled) return;
        settled = true;
        try {
          source.kill();
        } catch {
          // Ignore kill errors.
        }
        try {
          sink.kill();
        } catch {
          // Ignore kill errors.
        }
        reject(error);
      };

      source.stderr.on("data", (chunk: Buffer) => sourceErr.add(chunk));
      sink.stderr.on("data", (chunk: Buffer) => sinkErr.add(chunk));
      sink.stdin.on("error", () => undefined);
      source.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes > MAX_IMPORT_BYTES && !failure) {
          source.kill();
          sink.kill();
          failure = new Error(formatOversizedImportError(hostPath, excludes));
          return;
        }
        const now = Date.now();
        if (
          now - lastReportedAt >= 120 ||
          bytes - lastReportedBytes >= 4 * 1024 * 1024
        ) {
          lastReportedAt = now;
          lastReportedBytes = bytes;
          emitProgress({
            bytesCopied: bytes,
            detail: `Copying files into sandbox (${formatHumanBytes(bytes)})…`,
            phase: "copying",
          });
        }
      });
      source.stdout.pipe(sink.stdin);
      source.on("error", failEarly);
      sink.on("error", failEarly);
      source.on("close", (code) => {
        sourceCode = code;
        finish();
      });
      sink.on("close", (code) => {
        sinkCode = code;
        finish();
      });
    });
  }

  async exportFolder(
    workspaceId: string,
    hostPath: string,
    options: { readonly paths?: readonly string[] } = {},
  ): Promise<void> {
    const workspace = this.workspacePath(workspaceId);
    if (!hostPath || hostPath.includes("\0"))
      throw new TypeError("Export host path is invalid.");
    const entries =
      options.paths !== undefined
        ? options.paths.map((entry) => assertExportRelativePath(entry))
        : ["."];
    if (entries.length === 0) return;
    await this.#ensureReady();
    mkdirSync(hostPath, { recursive: true });
    const tar = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "tar.exe",
    );
    const hostEnv = buildSafeHostEnv();
    const safeTarScript = buildSafeExportPythonScript();
    await new Promise<void>((resolve, reject) => {
      const source = spawn(
        this.#wslPath,
        [
          "--distribution",
          this.#distribution,
          "--user",
          USER,
          "--exec",
          "/usr/bin/python3",
          "-c",
          safeTarScript,
          workspace,
          ...entries,
        ],
        { env: hostEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
      const sink = spawn(tar, ["-x", "-f", "-", "-C", hostPath], {
        env: hostEnv,
        stdio: ["pipe", "ignore", "pipe"],
        windowsHide: true,
      });
      let bytes = 0;
      let failure: Error | undefined;
      let sourceCode: number | null | undefined;
      let sinkCode: number | null | undefined;
      let settled = false;
      const sourceErr = new OutputCapture(4_096, { decodeUtf16Le: true });
      const sinkErr = new OutputCapture(4_096);

      const finish = () => {
        if (settled || sourceCode === undefined || sinkCode === undefined)
          return;
        settled = true;
        if (failure) {
          reject(failure);
          return;
        }
        if (sourceCode !== 0 || sinkCode !== 0) {
          const detail = [sourceErr.text().trim(), sinkErr.text().trim()]
            .filter(Boolean)
            .join(" | ");
          reject(
            new Error(
              detail
                ? `The workspace could not be exported: ${detail.slice(0, 300)}`
                : "The workspace could not be exported out of the sandbox.",
            ),
          );
          return;
        }
        resolve();
      };

      const failEarly = (error: Error) => {
        if (settled) return;
        settled = true;
        try {
          source.kill();
        } catch {
          // Ignore kill errors.
        }
        try {
          sink.kill();
        } catch {
          // Ignore kill errors.
        }
        reject(error);
      };

      source.stderr.on("data", (chunk: Buffer) => sourceErr.add(chunk));
      sink.stderr.on("data", (chunk: Buffer) => sinkErr.add(chunk));
      sink.stdin.on("error", () => undefined);
      source.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes > MAX_IMPORT_BYTES && !failure) {
          failure = new Error(
            "That workspace export is larger than 2 GB without its build folders.",
          );
          source.kill();
          sink.kill();
        }
      });
      source.stdout.pipe(sink.stdin);
      source.on("error", failEarly);
      sink.on("error", failEarly);
      source.on("close", (code) => {
        sourceCode = code;
        finish();
      });
      sink.on("close", (code) => {
        sinkCode = code;
        finish();
      });
    });
  }

  async removeWorkspace(workspaceId: string): Promise<void> {
    await this.#ensureReady();
    const target = this.workspacePath(workspaceId);
    await this.#spawn(
      [
        "--distribution",
        this.#distribution,
        "--user",
        USER,
        "--exec",
        "/bin/rm",
        "-rf",
        "--",
        target,
      ],
      Buffer.alloc(0),
      4_096,
      60_000,
    );
  }

  get #distribution(): string {
    return this.options.distribution ?? DISTRIBUTION;
  }

  get #wslPath(): string {
    return (
      this.options.wslPath ??
      join(process.env.SystemRoot ?? "C:\\Windows", "System32", "wsl.exe")
    );
  }

  /** One-time setup, as root: the unprivileged user and its workspace root. */
  #ensureReady(): Promise<void> {
    this.#ready ??= (async () => {
      const setup = [
        "set -eu",
        `id ${USER} >/dev/null 2>&1 || useradd --create-home --shell /bin/bash ${USER}`,
        `install -d -o ${USER} -g ${USER} -m 0700 ${ROOT}`,
        `if [ ! -f /home/${USER}/.teyrin-sandbox-v1 ]; then`,
        `  runuser -u ${USER} -- git config --global user.name "Teyrin"`,
        `  runuser -u ${USER} -- git config --global user.email "teyrin@localhost"`,
        `  runuser -u ${USER} -- git config --global init.defaultBranch main`,
        `  runuser -u ${USER} -- git config --global core.hooksPath /dev/null`,
        `  install -o ${USER} -g ${USER} -m 0600 /dev/null /home/${USER}/.teyrin-sandbox-v1`,
        `fi`,
        // Same as the Mac VM: Ubuntu 24.04 can block the unprivileged user
        // namespace the sandbox shell needs (a no-op on kernels without
        // AppArmor), and the self-test fails setup clearly instead of every
        // later command failing with "write failed /proc/self/uid_map".
        ...LIMA_USERNS_SETUP_LINES,
        ...buildLimaSandboxSelfTestLines(USER),
      ].join("\n");
      const result = await this.#spawn(
        [
          "--distribution",
          this.#distribution,
          "--user",
          "root",
          "--exec",
          "/bin/sh",
          "-s",
        ],
        Buffer.from(setup, "utf8"),
        8_192,
        60_000,
      );
      if (result.exitCode !== 0)
        throw new Error(
          `The code sandbox could not be prepared: ${result.output.trim().slice(0, 300)}`,
        );
    })().catch((error: unknown) => {
      this.#ready = undefined;
      throw error;
    });
    return this.#ready;
  }

  #spawn(
    args: readonly string[],
    input: Buffer,
    maxOutputBytes: number,
    hardTimeoutMs: number,
    signal?: AbortSignal,
    onOutput?: (chunk: string, stream: "stdout" | "stderr") => void,
    commandTimeoutMs?: number,
  ): Promise<SandboxResultV1> {
    return spawnBoundedSandboxCommand(this.#wslPath, args, {
      ...(commandTimeoutMs !== undefined ? { commandTimeoutMs } : {}),
      decodeUtf16Le: true,
      env: buildSafeHostEnv(),
      hardTimeoutMs,
      input,
      maxOutputBytes,
      ...(onOutput ? { onOutput } : {}),
      ...(signal ? { signal } : {}),
      windowsHide: true,
    });
  }
}

function buildSafeExportPythonScript(): string {
  // Stream a POSIX tar archive via Python3 inside the Linux sandbox so symlinks
  // and case-insensitive `.git` paths are excluded before bytes reach the host.
  return [
    "import fnmatch, os, sys, tarfile",
    `raw_excludes = ${JSON.stringify(IMPORT_EXCLUDES)}`,
    "exact_excludes = set(p for p in raw_excludes if '*' not in p and '?' not in p and '[' not in p)",
    "glob_excludes = [p for p in raw_excludes if '*' in p or '?' in p or '[' in p]",
    "root = os.path.realpath(sys.argv[1])",
    "entries = sys.argv[2:]",
    "def bad_seg(name):",
    "    low = name.lower().rstrip('. ')",
    "    return low == '.git' or low == 'git~1' or name in exact_excludes or any(fnmatch.fnmatchcase(name, pat) for pat in glob_excludes)",
    "def add_safe(tf, rel):",
    "    full = os.path.join(root, rel)",
    "    if os.path.islink(full):",
    "        return",
    "    parts = [p for p in rel.replace('\\\\', '/').split('/') if p and p != '.']",
    "    if any(bad_seg(p) for p in parts):",
    "        return",
    "    if os.path.isdir(full):",
    "        for dp, dnames, fnames in os.walk(full, followlinks=False):",
    "            dnames[:] = sorted(d for d in dnames if not bad_seg(d) and not os.path.islink(os.path.join(dp, d)))",
    "            for fn in sorted(fnames):",
    "                if bad_seg(fn):",
    "                    continue",
    "                fp = os.path.join(dp, fn)",
    "                if os.path.islink(fp) or not os.path.isfile(fp):",
    "                    continue",
    "                arc = os.path.relpath(fp, root).replace(os.sep, '/')",
    "                tf.add(fp, arcname=arc, recursive=False)",
    "    elif os.path.isfile(full):",
    "        arc = os.path.relpath(full, root).replace(os.sep, '/')",
    "        tf.add(full, arcname=arc, recursive=False)",
    "with tarfile.open(fileobj=sys.stdout.buffer, mode='w|') as tf:",
    "    for item in entries:",
    "        add_safe(tf, item)",
  ].join("\n");
}

export function spawnBoundedSandboxCommand(
  command: string,
  args: readonly string[],
  options: {
    readonly commandTimeoutMs?: number;
    readonly cwd?: string;
    readonly decodeUtf16Le?: boolean;
    readonly env: NodeJS.ProcessEnv;
    readonly hardTimeoutMs: number;
    readonly input: Buffer;
    readonly maxOutputBytes: number;
    readonly missingBinaryError?: string;
    readonly onOutput?: (chunk: string, stream: "stdout" | "stderr") => void;
    readonly processGroup?: boolean;
    readonly signal?: AbortSignal;
    readonly windowsHide?: boolean;
  },
): Promise<SandboxResultV1> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      detached: options.processGroup === true,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: options.windowsHide ?? true,
    });
    const capture = new OutputCapture(options.maxOutputBytes);
    const digestCapture = new StreamFailureDigestCapture({
      maxOutputBytes: options.maxOutputBytes,
    });
    const decodeUtf16Le = options.decodeUtf16Le === true;
    const stdoutDecoder = decodeUtf16Le
      ? new WslStreamDecoder()
      : options.onOutput
        ? new StringDecoder("utf8")
        : undefined;
    const stderrDecoder = decodeUtf16Le
      ? new WslStreamDecoder()
      : options.onOutput
        ? new StringDecoder("utf8")
        : undefined;
    let timerFired = false;
    let aborted = false;
    const emit = (text: string, stream: "stdout" | "stderr") => {
      if (!text || !options.onOutput) return;
      try {
        options.onOutput(text, stream);
      } catch {
        // Ignore subscriber errors so command output capture never breaks.
      }
    };
    const kill = () => {
      if (options.processGroup && child.pid !== undefined) {
        killSandboxProcessGroup(child.pid);
        return;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Process may already have exited.
      }
      if (child.pid !== undefined) {
        killWindowsProcessTree(child.pid);
      }
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    const timer = setTimeout(() => {
      timerFired = true;
      kill();
    }, options.hardTimeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    child.stdout.on("data", (chunk: Buffer) => {
      if (decodeUtf16Le && stdoutDecoder) {
        const text = stdoutDecoder.write(chunk);
        if (text) {
          capture.add(Buffer.from(text, "utf8"));
          digestCapture.addText(text, "stdout");
          emit(text, "stdout");
        }
        return;
      }
      capture.add(chunk);
      digestCapture.add(chunk, "stdout");
      if (stdoutDecoder) emit(stdoutDecoder.write(chunk), "stdout");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (decodeUtf16Le && stderrDecoder) {
        const text = stderrDecoder.write(chunk);
        if (text) {
          capture.add(Buffer.from(text, "utf8"));
          digestCapture.addText(text, "stderr");
          emit(text, "stderr");
        }
        return;
      }
      capture.add(chunk);
      digestCapture.add(chunk, "stderr");
      if (stderrDecoder) emit(stderrDecoder.write(chunk), "stderr");
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (error.code === "ENOENT" && options.missingBinaryError) {
        reject(new Error(options.missingBinaryError));
        return;
      }
      reject(error);
    });
    if (options.processGroup) child.once("exit", kill);
    child.on("close", (code, closeSignal) => {
      if (options.processGroup) kill();
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (stdoutDecoder) {
        const rem = stdoutDecoder.end();
        if (rem) {
          if (decodeUtf16Le) capture.add(Buffer.from(rem, "utf8"));
          digestCapture.addText(rem, "stdout");
          emit(rem, "stdout");
        }
      }
      if (stderrDecoder) {
        const rem = stderrDecoder.end();
        if (rem) {
          if (decodeUtf16Le) capture.add(Buffer.from(rem, "utf8"));
          digestCapture.addText(rem, "stderr");
          emit(rem, "stderr");
        }
      }
      const exitCode = code ?? 1;
      const durationMs = Date.now() - startedAt;
      const timedOut = didCommandTimeOut({
        aborted,
        ...(options.commandTimeoutMs !== undefined
          ? { commandTimeoutMs: options.commandTimeoutMs }
          : {}),
        elapsedMs: durationMs,
        exitCode,
        timerFired,
      });
      const timeoutReason: CommandTimeoutReasonV1 | null = timedOut
        ? aborted
          ? "aborted"
          : "wall"
        : aborted
          ? "aborted"
          : null;
      const finalized = digestCapture.finalize({
        command: args.at(-1) ?? command,
        durationMs,
        exitCode,
        signal: closeSignal,
        timedOut,
        timeoutReason,
      });
      resolve({
        digest: finalized.digest,
        durationMs,
        exitCode,
        output: decodeUtf16Le ? capture.text() : finalized.output,
        redactedLines: finalized.redactedLines,
        signal: closeSignal,
        timedOut,
        timeoutReason,
        truncated: decodeUtf16Le ? capture.truncated : finalized.truncated,
      });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input);
  });
}

export function killSandboxProcessGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Inside nested sandboxes/containers where `setsid` is denied, the child
    // shares the caller's process group so `-pid` throws ESRCH; kill pid directly.
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process already exited.
    }
  }
}

/**
 * Builds `limactl` arguments for running an isolated command inside the macOS
 * Lima Ubuntu 24.04 VM (unprivileged user, PID namespace, offline by default).
 */
export function buildLimaExecArgs(
  instanceName: string,
  options: {
    readonly asRoot?: boolean;
    readonly body: string;
    readonly network?: boolean;
    readonly timeoutSeconds?: number;
  },
): readonly string[] {
  const timeoutPrefix = options.timeoutSeconds
    ? ["/usr/bin/timeout", "--kill-after=5", String(options.timeoutSeconds)]
    : [];
  if (options.asRoot) {
    return [
      "shell",
      "--workdir",
      "/",
      instanceName,
      "--",
      "sudo",
      "-n",
      ...timeoutPrefix,
      "/bin/bash",
      "--noprofile",
      "--norc",
      "-c",
      options.body,
    ];
  }
  return [
    "shell",
    "--workdir",
    "/",
    instanceName,
    "--",
    "sudo",
    "-n",
    "-u",
    LIMA_SANDBOX_USER,
    "/usr/bin/unshare",
    "--pid",
    "--fork",
    "--kill-child",
    "--map-current-user",
    "--mount-proc",
    ...(options.network ? [] : ["--net"]),
    ...timeoutPrefix,
    "/bin/bash",
    "--noprofile",
    "--norc",
    "-c",
    options.body,
  ];
}

/**
 * Locked-down macOS coding sandbox backed by a Lima ARM64 Ubuntu 24.04 VM
 * (`vmType: vz`, zero host mounts, 2-3 GiB RAM cap, offline by default).
 */
export class LimaCodeSandbox implements CodeSandboxV1 {
  readonly #controller: LimaVmController;

  public constructor(
    options: {
      readonly arch?: "aarch64" | "x86_64";
      readonly configDir?: string;
      readonly controller?: LimaVmController;
      readonly idleStopMs?: number;
      readonly instanceName?: string;
      readonly limactlPath?: string;
      readonly memoryGiB?: number;
      readonly runCommand?: LimaCommandRunner;
    } = {},
  ) {
    this.#controller =
      options.controller ??
      new LimaVmController({
        ...(options.arch ? { arch: options.arch } : {}),
        ...(options.configDir ? { configDir: options.configDir } : {}),
        ...(options.idleStopMs !== undefined
          ? { idleStopMs: options.idleStopMs }
          : {}),
        instanceName: options.instanceName ?? DEFAULT_LIMA_INSTANCE_NAME,
        ...(options.limactlPath ? { limactlPath: options.limactlPath } : {}),
        ...(options.memoryGiB !== undefined
          ? { memoryGiB: options.memoryGiB }
          : {}),
        ...(options.runCommand ? { runCommand: options.runCommand } : {}),
      });
  }

  public get instanceName(): string {
    return this.#controller.instanceName;
  }

  public async pauseIdleVm(
    reason: string,
    options?: LimaPauseIdleOptionsV1,
  ): Promise<LimaPauseIdleResultV1> {
    return this.#controller.pauseIdleVm(reason, options);
  }

  public dispose(): void {
    this.#controller.dispose(false);
  }

  public workspacePath(workspaceId: string): string {
    return `${LIMA_SANDBOX_ROOT}/${assertWorkspaceId(workspaceId)}`;
  }

  public async run(
    workspaceId: string,
    script: string,
    options: SandboxRunOptionsV1 = {},
  ): Promise<SandboxResultV1> {
    this.#controller.beginOperation();
    try {
      await this.#controller.ensureRunning();
      const timeoutMs = Math.min(
        MAX_TIMEOUT_MS,
        Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      );
      const seconds = Math.ceil(timeoutMs / 1_000);
      const body =
        `cd ${this.workspacePath(workspaceId)} || exit 97\n` +
        `${sandboxEnvExportLine(false)}\n` +
        script;
      return await spawnBoundedSandboxCommand(
        this.#controller.limactlPath,
        buildLimaExecArgs(this.#controller.instanceName, {
          body,
          ...(options.network ? { network: true } : {}),
          timeoutSeconds: seconds,
        }),
        {
          commandTimeoutMs: timeoutMs,
          env: buildSafeLimaHostEnv(),
          hardTimeoutMs: timeoutMs + 10_000,
          input: options.input ?? Buffer.alloc(0),
          maxOutputBytes: options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES,
          missingBinaryError:
            "Lima (limactl) is required for the isolated macOS coding sandbox. Install it with: brew install lima",
          ...(options.onOutput ? { onOutput: options.onOutput } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          windowsHide: true,
        },
      );
    } finally {
      this.#controller.endOperation();
    }
  }

  public async runSystem(
    script: string,
    options: SandboxRunOptionsV1 & { readonly asRoot?: boolean } = {},
  ): Promise<SandboxResultV1> {
    this.#controller.beginOperation();
    try {
      await this.#controller.ensureRunning();
      const asRoot = options.asRoot === true;
      const timeoutMs = Math.min(
        MAX_TIMEOUT_MS,
        Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      );
      const seconds = Math.ceil(timeoutMs / 1_000);
      const body =
        `cd ${asRoot ? "/root" : `/home/${LIMA_SANDBOX_USER}`} || exit 97\n` +
        `${sandboxEnvExportLine(asRoot)}\n` +
        script;
      return await spawnBoundedSandboxCommand(
        this.#controller.limactlPath,
        buildLimaExecArgs(this.#controller.instanceName, {
          asRoot,
          body,
          ...(options.network ? { network: true } : {}),
          timeoutSeconds: seconds,
        }),
        {
          commandTimeoutMs: timeoutMs,
          env: buildSafeLimaHostEnv(),
          hardTimeoutMs: timeoutMs + 10_000,
          input: options.input ?? Buffer.alloc(0),
          maxOutputBytes: options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES,
          missingBinaryError:
            "Lima (limactl) is required for the isolated macOS coding sandbox. Install it with: brew install lima",
          ...(options.onOutput ? { onOutput: options.onOutput } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          windowsHide: true,
        },
      );
    } finally {
      this.#controller.endOperation();
    }
  }

  public async spawnCommand(
    workspaceId: string,
    script: string,
    options: { readonly network?: boolean; readonly pty?: boolean } = {},
  ): Promise<SandboxProcessHandleV1> {
    const workspace = this.workspacePath(workspaceId);
    this.#controller.beginOperation();
    try {
      await this.#controller.ensureRunning();
      const body =
        `cd ${workspace} || exit 97\n` +
        `${sandboxEnvExportLine(false)}\n` +
        (options.pty ? `export TERM=xterm-256color\n` : "") +
        script;
      const child = spawn(
        this.#controller.limactlPath,
        buildLimaExecArgs(this.#controller.instanceName, {
          body,
          ...(options.network ? { network: true } : {}),
        }),
        {
          env: buildSafeLimaHostEnv(),
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const handle = wrapChildProcess(child);
      handle.onExit(() => {
        this.#controller.endOperation();
      });
      return handle;
    } catch (error) {
      this.#controller.endOperation();
      throw error;
    }
  }

  public async spawnShell(
    workspaceId: string,
  ): Promise<SandboxProcessHandleV1> {
    return this.spawnCommand(workspaceId, PTY_SHELL_SCRIPT, {
      network: false,
      pty: true,
    });
  }

  public async importFolder(
    hostPath: string,
    workspaceId: string,
    options: {
      readonly exact?: boolean;
      readonly excludeGit?: boolean;
      readonly into?: string;
      readonly onProgress?: (progress: CodeImportProgressV1) => void;
    } = {},
  ): Promise<void> {
    if (
      options.into !== undefined &&
      !/^[A-Za-z0-9._-]{1,64}$/u.test(options.into)
    ) {
      throw new TypeError("Import folder name is invalid.");
    }
    const emitProgress = (progress: CodeImportProgressV1) => {
      try {
        options.onProgress?.(progress);
      } catch {
        // Ignore progress subscriber errors.
      }
    };
    this.#controller.beginOperation();
    try {
      emitProgress({
        detail: "Starting coding sandbox…",
        phase: "preparing_sandbox",
      });
      await this.#controller.ensureRunning();
      const target = `${this.workspacePath(workspaceId)}${options.into ? `/${options.into}` : ""}`;
      const baseExcludes = options.exact ? [] : buildImportExcludes(hostPath);
      const excludes =
        !options.exact && options.excludeGit
          ? [...baseExcludes, ".git"]
          : baseExcludes;
      const topEntries = options.exact
        ? ["."]
        : selectTopLevelImportEntries(hostPath, excludes);
      if (topEntries.length === 0) {
        const mk = await spawnBoundedSandboxCommand(
          this.#controller.limactlPath,
          [
            "shell",
            "--workdir",
            "/",
            this.#controller.instanceName,
            "--",
            "sudo",
            "-n",
            "-u",
            LIMA_SANDBOX_USER,
            "/bin/mkdir",
            "-p",
            "--",
            target,
          ],
          {
            env: buildSafeLimaHostEnv(),
            hardTimeoutMs: 30_000,
            input: Buffer.alloc(0),
            maxOutputBytes: 4_096,
          },
        );
        if (mk.exitCode !== 0) {
          throw new Error(
            mk.output.trim()
              ? `The folder could not be copied into the sandbox: ${mk.output.trim().slice(0, 300)}`
              : "The folder could not be copied into the sandbox.",
          );
        }
        return;
      }

      const hostEnv = {
        ...buildSafeLimaHostEnv(),
        COPYFILE_DISABLE: "1",
      };
      emitProgress({
        bytesCopied: 0,
        detail: "Copying files into sandbox…",
        phase: "copying",
      });
      await new Promise<void>((resolve, reject) => {
        const source = spawn(
          "/usr/bin/tar",
          [
            "-c",
            "-f",
            "-",
            ...excludes.flatMap((name) => ["--exclude", name]),
            "-C",
            hostPath,
            ...topEntries,
          ],
          { env: hostEnv, stdio: ["ignore", "pipe", "pipe"] },
        );
        const sink = spawn(
          this.#controller.limactlPath,
          [
            "shell",
            "--workdir",
            "/",
            this.#controller.instanceName,
            "--",
            "sudo",
            "-n",
            "-u",
            LIMA_SANDBOX_USER,
            "/bin/sh",
            "-c",
            `mkdir -p ${target} && tar -x -f - -C ${target} --no-same-owner`,
          ],
          { env: hostEnv, stdio: ["pipe", "ignore", "pipe"] },
        );
        let bytes = 0;
        let lastReportedAt = 0;
        let lastReportedBytes = 0;
        let failure: Error | undefined;
        let sourceCode: number | null | undefined;
        let sinkCode: number | null | undefined;
        let settled = false;
        const sourceErr = new OutputCapture(4_096);
        const sinkErr = new OutputCapture(4_096);

        const finish = () => {
          if (settled || sourceCode === undefined || sinkCode === undefined) {
            return;
          }
          settled = true;
          if (failure) {
            reject(failure);
            return;
          }
          if (sourceCode !== 0 || sinkCode !== 0) {
            const detail = [sourceErr.text().trim(), sinkErr.text().trim()]
              .filter(Boolean)
              .join(" | ");
            reject(
              new Error(
                detail
                  ? `The folder could not be copied into the sandbox: ${detail.slice(0, 300)}`
                  : "The folder could not be copied into the sandbox.",
              ),
            );
            return;
          }
          if (bytes > 0 && bytes !== lastReportedBytes) {
            emitProgress({
              bytesCopied: bytes,
              detail: `Copied ${formatHumanBytes(bytes)} into sandbox…`,
              phase: "copying",
            });
          }
          resolve();
        };

        const failEarly = (error: Error) => {
          if (settled) return;
          settled = true;
          try {
            source.kill();
          } catch {
            // Ignore kill errors.
          }
          try {
            sink.kill();
          } catch {
            // Ignore kill errors.
          }
          reject(error);
        };

        source.stderr.on("data", (chunk: Buffer) => sourceErr.add(chunk));
        sink.stderr.on("data", (chunk: Buffer) => sinkErr.add(chunk));
        sink.stdin.on("error", () => undefined);
        source.stdout.on("data", (chunk: Buffer) => {
          bytes += chunk.byteLength;
          if (bytes > MAX_IMPORT_BYTES && !failure) {
            source.kill();
            sink.kill();
            failure = new Error(formatOversizedImportError(hostPath, excludes));
            return;
          }
          const now = Date.now();
          if (
            now - lastReportedAt >= 120 ||
            bytes - lastReportedBytes >= 4 * 1024 * 1024
          ) {
            lastReportedAt = now;
            lastReportedBytes = bytes;
            emitProgress({
              bytesCopied: bytes,
              detail: `Copying files into sandbox (${formatHumanBytes(bytes)})…`,
              phase: "copying",
            });
          }
        });
        source.stdout.pipe(sink.stdin);
        source.on("error", failEarly);
        sink.on("error", failEarly);
        source.on("close", (code) => {
          sourceCode = code;
          finish();
        });
        sink.on("close", (code) => {
          sinkCode = code;
          finish();
        });
      });
    } finally {
      this.#controller.endOperation();
    }
  }

  public async exportFolder(
    workspaceId: string,
    hostPath: string,
    options: { readonly paths?: readonly string[] } = {},
  ): Promise<void> {
    const workspace = this.workspacePath(workspaceId);
    if (!hostPath || hostPath.includes("\0")) {
      throw new TypeError("Export host path is invalid.");
    }
    const entries =
      options.paths !== undefined
        ? options.paths.map((entry) => assertExportRelativePath(entry))
        : ["."];
    if (entries.length === 0) return;

    this.#controller.beginOperation();
    try {
      await this.#controller.ensureRunning();
      mkdirSync(hostPath, { recursive: true });
      const hostEnv = buildSafeLimaHostEnv();
      const safeTarScript = buildSafeExportPythonScript();
      await new Promise<void>((resolve, reject) => {
        const source = spawn(
          this.#controller.limactlPath,
          [
            "shell",
            "--workdir",
            "/",
            this.#controller.instanceName,
            "--",
            "sudo",
            "-n",
            "-u",
            LIMA_SANDBOX_USER,
            "/usr/bin/python3",
            "-c",
            safeTarScript,
            workspace,
            ...entries,
          ],
          { env: hostEnv, stdio: ["ignore", "pipe", "pipe"] },
        );
        const sink = spawn("/usr/bin/tar", ["-x", "-f", "-", "-C", hostPath], {
          env: hostEnv,
          stdio: ["pipe", "ignore", "pipe"],
        });
        let bytes = 0;
        let failure: Error | undefined;
        let sourceCode: number | null | undefined;
        let sinkCode: number | null | undefined;
        let settled = false;
        const sourceErr = new OutputCapture(4_096);
        const sinkErr = new OutputCapture(4_096);

        const finish = () => {
          if (settled || sourceCode === undefined || sinkCode === undefined) {
            return;
          }
          settled = true;
          if (failure) {
            reject(failure);
            return;
          }
          if (sourceCode !== 0 || sinkCode !== 0) {
            const detail = [sourceErr.text().trim(), sinkErr.text().trim()]
              .filter(Boolean)
              .join(" | ");
            reject(
              new Error(
                detail
                  ? `The workspace could not be exported: ${detail.slice(0, 300)}`
                  : "The workspace could not be exported out of the sandbox.",
              ),
            );
            return;
          }
          resolve();
        };

        const failEarly = (error: Error) => {
          if (settled) return;
          settled = true;
          try {
            source.kill();
          } catch {
            // Ignore kill errors.
          }
          try {
            sink.kill();
          } catch {
            // Ignore kill errors.
          }
          reject(error);
        };

        source.stderr.on("data", (chunk: Buffer) => sourceErr.add(chunk));
        sink.stderr.on("data", (chunk: Buffer) => sinkErr.add(chunk));
        sink.stdin.on("error", () => undefined);
        source.stdout.on("data", (chunk: Buffer) => {
          bytes += chunk.byteLength;
          if (bytes > MAX_IMPORT_BYTES && !failure) {
            failure = new Error(
              "That workspace export is larger than 2 GB without its build folders.",
            );
            source.kill();
            sink.kill();
          }
        });
        source.stdout.pipe(sink.stdin);
        source.on("error", failEarly);
        sink.on("error", failEarly);
        source.on("close", (code) => {
          sourceCode = code;
          finish();
        });
        sink.on("close", (code) => {
          sinkCode = code;
          finish();
        });
      });
    } finally {
      this.#controller.endOperation();
    }
  }

  public async removeWorkspace(workspaceId: string): Promise<void> {
    this.#controller.beginOperation();
    try {
      await this.#controller.ensureRunning();
      const target = this.workspacePath(workspaceId);
      await spawnBoundedSandboxCommand(
        this.#controller.limactlPath,
        [
          "shell",
          "--workdir",
          "/",
          this.#controller.instanceName,
          "--",
          "sudo",
          "-n",
          "-u",
          LIMA_SANDBOX_USER,
          "/bin/rm",
          "-rf",
          "--",
          target,
        ],
        {
          env: buildSafeLimaHostEnv(),
          hardTimeoutMs: 60_000,
          input: Buffer.alloc(0),
          maxOutputBytes: 4_096,
        },
      );
    } finally {
      this.#controller.endOperation();
    }
  }
}

class UnsupportedCodeSandbox implements CodeSandboxV1 {
  workspacePath(workspaceId: string): string {
    return `${LIMA_SANDBOX_ROOT}/${assertWorkspaceId(workspaceId)}`;
  }

  async run(): Promise<SandboxResultV1> {
    throw new Error(
      "Isolated coding sandbox is only supported on Windows (WSL) and macOS (Lima).",
    );
  }

  async importFolder(): Promise<void> {
    throw new Error(
      "Isolated coding sandbox is only supported on Windows (WSL) and macOS (Lima).",
    );
  }

  async removeWorkspace(): Promise<void> {
    throw new Error(
      "Isolated coding sandbox is only supported on Windows (WSL) and macOS (Lima).",
    );
  }
}

export interface CreateCodeSandboxOptions {
  readonly distribution?: string;
  readonly limaConfigDir?: string;
  readonly limaIdleStopMs?: number;
  readonly limaInstance?: string;
  readonly limaMemoryGiB?: number;
  readonly limactlPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly workspaceRoot?: string;
  readonly wslPath?: string;
}

/**
 * Platform factory selecting the WSL Ubuntu sandbox on Windows or the system's
 * own sandbox on macOS (Seatbelt) and Linux (bubblewrap).
 */
export function createCodeSandbox(
  options: CreateCodeSandboxOptions = {},
): CodeSandboxV1 {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return new WslCodeSandbox({
      ...(options.distribution ? { distribution: options.distribution } : {}),
      ...(options.wslPath ? { wslPath: options.wslPath } : {}),
    });
  }
  if (platform === "darwin" || platform === "linux") {
    return new SeatbeltCodeSandbox(options.workspaceRoot, platform);
  }
  return new UnsupportedCodeSandbox();
}

/** Keeps the start and the end of long output, which is where errors are. */
export class OutputCapture {
  #head: Buffer[] = [];
  #headBytes = 0;
  #tail: Buffer = Buffer.alloc(0);
  readonly #decodeUtf16Le: boolean;
  truncated = false;

  public constructor(
    private readonly maxBytes: number,
    options: { readonly decodeUtf16Le?: boolean } = {},
  ) {
    this.#decodeUtf16Le = options.decodeUtf16Le === true;
  }

  add(chunk: Buffer): void {
    const half = Math.floor(this.maxBytes / 2);
    if (this.#headBytes < half) {
      const take = chunk.subarray(0, half - this.#headBytes);
      this.#head.push(take);
      this.#headBytes += take.byteLength;
      chunk = chunk.subarray(take.byteLength);
    }
    if (chunk.byteLength === 0) return;
    const combined = Buffer.concat([this.#tail, chunk]);
    if (combined.byteLength > half) this.truncated = true;
    this.#tail = combined.subarray(Math.max(0, combined.byteLength - half));
  }

  text(): string {
    const headBuf = Buffer.concat(this.#head);
    if (!this.truncated) {
      const full =
        this.#tail.byteLength > 0
          ? Buffer.concat([headBuf, this.#tail])
          : headBuf;
      return this.#decodeUtf16Le
        ? decodeWslOutput(full)
        : full.toString("utf8");
    }
    const head = this.#decodeUtf16Le
      ? decodeWslOutput(headBuf)
      : headBuf.toString("utf8");
    const tail = this.#decodeUtf16Le
      ? decodeWslOutput(this.#tail)
      : this.#tail.toString("utf8");
    return `${head}\n[… output cut …]\n${tail}`;
  }
}
