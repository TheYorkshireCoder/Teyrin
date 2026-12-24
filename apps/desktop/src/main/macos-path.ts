import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { posix as posixPath } from "node:path";

/** Standard system and Homebrew directories scanned on macOS. */
export const MACOS_STANDARD_BIN_DIRS: readonly string[] = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  "/usr/local/sbin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
];

/** Common user-scoped binary locations on macOS relative to HOME. */
export const MACOS_USER_BIN_SUFFIXES: readonly string[] = [
  ".local/bin",
  ".npm-global/bin",
  ".volta/bin",
  ".asdf/shims",
  ".bun/bin",
  ".cargo/bin",
  "bin",
];

/** Known locations of the Tailscale CLI on macOS (App Store/standalone + Homebrew). */
export const MACOS_TAILSCALE_PATHS: readonly string[] = [
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  "/opt/homebrew/bin/tailscale",
  "/usr/local/bin/tailscale",
];

const PATH_MARKER = "__TEYRIN_PATH__";
const ALLOWED_MACOS_SHELLS = new Set<string>([
  "/bin/zsh",
  "/bin/bash",
  "/opt/homebrew/bin/zsh",
  "/opt/homebrew/bin/bash",
  "/usr/local/bin/zsh",
  "/usr/local/bin/bash",
]);

export type MacOsShellRunner = (
  shell: string,
  args: readonly string[],
  timeoutMs: number,
) => string | undefined;

let cachedLoginPath: string | undefined;

/** Minimal environment for discovering the user's login-shell PATH. */
export function macOsLoginProbeEnvironment(
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of [
    "HOME",
    "PATH",
    "SHELL",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "TERM",
  ]) {
    if (source[key] !== undefined) result[key] = source[key];
  }
  return result;
}

function defaultMacOsShellRunner(
  shell: string,
  args: readonly string[],
  timeoutMs: number,
): string | undefined {
  try {
    return execFileSync(shell, [...args], {
      encoding: "utf8",
      env: macOsLoginProbeEnvironment(process.env),
      stdio: ["ignore", "pipe", "ignore"],
      timeout: timeoutMs,
    });
  } catch {
    return undefined;
  }
}

/**
 * Merges a colon-delimited PATH string with additional directories,
 * deduplicating entries in priority order.
 */
export function mergeMacOsPathEntries(
  basePath: string | undefined,
  extraDirs: readonly string[],
): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  const pushEntry = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    merged.push(trimmed);
  };
  if (basePath) {
    for (const part of basePath.split(":")) {
      pushEntry(part);
    }
  }
  for (const dir of extraDirs) {
    pushEntry(dir);
  }
  return merged.join(":");
}

/**
 * Resolves the full macOS PATH for packaged `.app` bundles (which inherit only
 * `/usr/bin:/bin:/usr/sbin:/sbin` from LaunchServices), combining the owner's
 * login shell PATH with standard Homebrew and user-local bin directories.
 */
export function resolveMacOsLoginPath(
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly homeDir?: string;
    readonly platform?: NodeJS.Platform;
    readonly runShell?: MacOsShellRunner;
  } = {},
): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return env["PATH"] ?? "";
  }

  const home = (options.homeDir ?? env["HOME"] ?? homedir()).trim();
  const userDirs = home
    ? MACOS_USER_BIN_SUFFIXES.map((suffix) => posixPath.join(home, suffix))
    : [];
  const fallbackDirs = [...MACOS_STANDARD_BIN_DIRS, ...userDirs];

  const requestedShell = (env["SHELL"] ?? "").trim();
  const shell = ALLOWED_MACOS_SHELLS.has(requestedShell)
    ? requestedShell
    : "/bin/zsh";
  const runner = options.runShell ?? defaultMacOsShellRunner;
  const probeScript = `printf "${PATH_MARKER}%s${PATH_MARKER}" "$PATH"`;

  let probedPath = "";
  const raw = runner(shell, ["-ilc", probeScript], 2_500);
  if (typeof raw === "string") {
    const start = raw.indexOf(PATH_MARKER);
    const end =
      start >= 0 ? raw.indexOf(PATH_MARKER, start + PATH_MARKER.length) : -1;
    if (start >= 0 && end > start) {
      probedPath = raw
        .slice(start + PATH_MARKER.length, end)
        .replace(/[\r\n\0]/gu, "")
        .trim();
    }
  }

  const base = mergeMacOsPathEntries(probedPath, [
    ...(env["PATH"] ? env["PATH"].split(":") : []),
    ...fallbackDirs,
  ]);
  return base;
}

/**
 * Populates `process.env.PATH` once on macOS startup so child tools (git,
 * ollama, limactl, claude, codex, agy, soffice, pdftoppm, tesseract) resolve
 * cleanly even when launched from Finder / Dock.
 */
export function hydrateMacOsProcessPath(
  options: {
    readonly platform?: NodeJS.Platform;
    readonly runShell?: MacOsShellRunner;
  } = {},
): string {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return process.env["PATH"] ?? "";
  }
  if (!cachedLoginPath || options.runShell) {
    const resolved = resolveMacOsLoginPath({
      platform,
      ...(options.runShell ? { runShell: options.runShell } : {}),
    });
    if (!options.runShell) {
      cachedLoginPath = resolved;
    }
    if (resolved) {
      process.env["PATH"] = resolved;
    }
    return resolved;
  }
  if (cachedLoginPath) {
    process.env["PATH"] = cachedLoginPath;
  }
  return cachedLoginPath;
}

/**
 * Resolves a CLI executable by name on macOS across explicit candidate paths,
 * `PATH`, Homebrew, and standard user bin directories.
 */
export function resolveMacOsBinary(
  name: string,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly extraPaths?: readonly string[];
    readonly fileExists?: (filePath: string) => boolean;
    readonly homeDir?: string;
    readonly platform?: NodeJS.Platform;
  } = {},
): string | undefined {
  const cleanName = name.trim();
  if (!cleanName || /[/\\\0]/u.test(cleanName)) {
    return undefined;
  }
  const fileExists = options.fileExists ?? existsSync;
  for (const extra of options.extraPaths ?? []) {
    if (extra && fileExists(extra)) {
      return extra;
    }
  }
  const env = options.env ?? process.env;
  const home = (options.homeDir ?? env["HOME"] ?? homedir()).trim();
  const userDirs = home
    ? MACOS_USER_BIN_SUFFIXES.map((suffix) => posixPath.join(home, suffix))
    : [];
  const searchPath = mergeMacOsPathEntries(env["PATH"], [
    ...MACOS_STANDARD_BIN_DIRS,
    ...userDirs,
  ]);
  for (const dir of searchPath.split(":")) {
    if (!dir) continue;
    const candidate = posixPath.join(dir, cleanName);
    if (fileExists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}
