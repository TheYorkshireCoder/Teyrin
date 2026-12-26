import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  buildSingleHunkPatch,
  parseUnifiedDiff,
  reverseApplySingleHunkToText,
  type ParsedDiffFileV1,
} from "./code-diff.js";
import {
  applyCodeReplacements,
  CodeReplaceError,
} from "./code-replace-matcher.js";
import { IMPORT_EXCLUDES } from "./code-sandbox.js";
import type {
  HostGit,
  HostGitAuthorV1,
  HostGitRunResultV1,
} from "./host-git.js";

/*
 * Fast, strictly bounded native Node.js + hardened HostGit operations for
 * Direct-Folder (`mode: "direct"`) and in-place Worktree (`mode: "worktree"`)
 * workspaces.
 *
 * Security invariants:
 * - Every path is validated with strict relative-path checks, case-insensitive
 *   `.git` / `git~1` blocking, and segment-by-segment `lstat` + `realpath`
 *   containment inside `realpath(hostPath)` (rejecting symlink/junction escapes).
 * - Every host git command runs through `HostGit.runLocalGit` using
 *   `localGitEnvironment` (no hooks, no fsmonitor, no filters, no SSH, no
 *   network protocols, scoped `safe.directory`).
 * - NEVER executes arbitrary shell commands on the Windows host (Rule #4:
 *   shell commands still execute exclusively inside the isolated WSL sandbox).
 * - NEVER runs `git init` inside a user's non-git folder.
 */

export const MAX_HOST_FILE_BYTES = 1024 * 1024;
/** Documents carry pictures, so they may be larger than source files. */
export const MAX_HOST_DOCUMENT_BYTES = 64 * 1024 * 1024;
export const NON_GIT_BASE_COMMIT = "0".repeat(40);
const MAX_READ_OUTPUT_BYTES = 96 * 1024;
const MAX_GREP_OUTPUT_BYTES = 64 * 1024;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WALK_ENTRIES = 100_000;
const CHECKPOINT_REF = "refs/teyrin/checkpoint";
const DEFAULT_CHECKPOINT_AUTHOR: HostGitAuthorV1 = {
  email: "teyrin@localhost",
  name: "Teyrin",
};

export interface HostReplaceEditV1 {
  readonly newString: string;
  readonly oldString: string;
  readonly replaceAll?: boolean;
}

export interface HostBranchesV1 {
  readonly current: string;
  readonly local: readonly string[];
  readonly remote: readonly string[];
}

export interface HostCommitLogEntryV1 {
  readonly author: string;
  readonly date: string;
  readonly hash: string;
  readonly subject: string;
}

export interface HostRuleFileV1 {
  readonly bytes: number;
  readonly content: string;
  readonly relativePath: string;
  readonly truncated: boolean;
}

export interface HostGitInspectionV1 {
  readonly baseBranch?: string;
  readonly baseCommit: string;
  readonly baseHeadCommit?: string;
  readonly isGit: boolean;
  readonly originUrl?: string;
}

export interface HostGitHeadProbeV1 {
  readonly currentBranch: string;
  readonly headSha: string;
  readonly localOriginHead: string;
}

export type HostLocalGitV1 = Pick<HostGit, "isGitRepository"> &
  Partial<
    Pick<HostGit, "applyPatchToHost" | "readHostRemoteUrl" | "runLocalGit">
  >;

export class HostWorkspaceError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "HostWorkspaceError";
  }
}

export function normalizeHostPathForCompare(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed =
    platform === process.platform
      ? resolve(value).replace(/[\\/]+$/u, "")
      : value.replace(/[\\/]+$/u, "");
  if (platform === "win32") return trimmed.toLowerCase();
  if (platform === "darwin") return trimmed.normalize("NFC").toLowerCase();
  return trimmed;
}

function isRealPathWithinRoot(
  realRoot: string,
  realCandidate: string,
): boolean {
  const normRoot = normalizeHostPathForCompare(realRoot);
  const normCandidate = normalizeHostPathForCompare(realCandidate);
  if (normCandidate === normRoot) return true;
  return normCandidate.startsWith(`${normRoot}${sep}`);
}

/** Validates a relative path inside a workspace (rejects traversal/NUL/absolute). */
export function assertHostRelativePath(path: string): string {
  const clean = path.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "");
  if (
    !clean ||
    clean.length > 500 ||
    clean.startsWith("/") ||
    /^[A-Za-z]:/u.test(clean) ||
    clean.split("/").some((part) => part === "..") ||
    /[\0\r\n]/u.test(clean)
  ) {
    throw new HostWorkspaceError(
      `"${path.slice(0, 80)}" is not a path inside the workspace.`,
    );
  }
  return clean.replace(/\/+$/u, "") || ".";
}

/** Blocks case-insensitive `.git` and Windows `git~1` metadata paths. */
export function assertHostNotGitPath(cleanPath: string): string {
  if (
    cleanPath.split("/").some((segment) => {
      const lower = segment.toLowerCase().replace(/[. ]+$/u, "");
      return lower === ".git" || lower === "git~1";
    })
  ) {
    throw new HostWorkspaceError(
      `Refusing to access internal git metadata path "${cleanPath}".`,
    );
  }
  return cleanPath;
}

/**
 * Resolves `relPath` strictly inside `realpath(hostPath)`.
 * Rejects path traversal, `.git` metadata access, and ANY symlink/junction
 * that points outside `realpath(hostPath)` (and all symlinks on writes).
 */
export async function resolveHostFilePath(
  hostPath: string,
  relPath: string,
  options: {
    readonly allowRoot?: boolean;
    readonly forWrite?: boolean;
  } = {},
): Promise<{
  readonly fullPath: string;
  readonly realRoot: string;
  readonly relPath: string;
}> {
  let realRoot: string;
  try {
    realRoot = await realpath(resolve(hostPath));
  } catch {
    throw new HostWorkspaceError(
      `Workspace folder "${hostPath}" does not exist or cannot be accessed.`,
    );
  }

  const trimmed = relPath.trim();
  if (
    options.allowRoot &&
    (trimmed === "." || trimmed === "./" || trimmed === ".\\")
  ) {
    return { fullPath: realRoot, realRoot, relPath: "." };
  }

  const clean = assertHostNotGitPath(assertHostRelativePath(relPath));
  if (clean === ".") {
    if (options.allowRoot) {
      return { fullPath: realRoot, realRoot, relPath: "." };
    }
    throw new HostWorkspaceError(
      `"${relPath.slice(0, 80)}" is not a file path inside the workspace.`,
    );
  }

  const candidate = resolve(realRoot, clean);
  if (!isRealPathWithinRoot(realRoot, candidate)) {
    throw new HostWorkspaceError(
      `"${relPath.slice(0, 80)}" is not a path inside the workspace.`,
    );
  }
  const relCheck = relative(realRoot, candidate);
  if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) {
    throw new HostWorkspaceError(
      `"${relPath.slice(0, 80)}" is not a path inside the workspace.`,
    );
  }

  const segments = clean.split("/").filter(Boolean);
  let current = realRoot;
  for (const segment of segments) {
    current = join(current, segment);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // Parent was already verified to be inside `realRoot`.
        break;
      }
      throw new HostWorkspaceError(
        `Could not inspect "${clean}" inside the workspace.`,
      );
    }
    if (info.isSymbolicLink()) {
      if (options.forWrite) {
        throw new HostWorkspaceError(
          `Refusing to write through symlink or junction at "${clean}".`,
        );
      }
      let realTarget: string;
      try {
        realTarget = await realpath(current);
      } catch {
        throw new HostWorkspaceError(
          `Refusing to follow broken or inaccessible symlink at "${clean}".`,
        );
      }
      if (!isRealPathWithinRoot(realRoot, realTarget)) {
        throw new HostWorkspaceError(
          `Refusing to access symlink escaping workspace at "${clean}".`,
        );
      }
      const relTarget = relative(realRoot, realTarget).replace(/\\/gu, "/");
      if (relTarget) {
        assertHostNotGitPath(relTarget);
      }
      continue;
    }
    let realCurrent: string;
    try {
      realCurrent = await realpath(current);
    } catch {
      throw new HostWorkspaceError(
        `Could not resolve "${clean}" inside the workspace.`,
      );
    }
    if (!isRealPathWithinRoot(realRoot, realCurrent)) {
      throw new HostWorkspaceError(
        `Refusing to access path outside workspace at "${clean}".`,
      );
    }
    const relCurrent = relative(realRoot, realCurrent).replace(/\\/gu, "/");
    if (relCurrent) {
      assertHostNotGitPath(relCurrent);
    }
  }

  return { fullPath: candidate, realRoot, relPath: clean };
}

/**
 * Reads a file with numbered lines (exact `code.read` format) or lists a
 * directory directly on `hostPath` in 1–5 ms with strict containment.
 */
export async function readHostFile(
  hostPath: string,
  relPath: string,
  fromLine = 1,
  lines = 2_000,
): Promise<string> {
  const { fullPath, relPath: clean } = await resolveHostFilePath(
    hostPath,
    relPath,
    { allowRoot: true },
  );
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(fullPath);
  } catch {
    return `No such file: ${clean}\n`;
  }

  if (info.isDirectory()) {
    const entries = await readdir(fullPath, { withFileTypes: true });
    entries.sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    const formatted = entries
      .slice(0, 500)
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
    return formatted.length > 0 ? `${formatted.join("\n")}\n` : "";
  }

  if (!info.isFile()) {
    return `No such file: ${clean}\n`;
  }

  if (info.size === 0) {
    return `${clean} (0 lines)\n`;
  }

  const raw = await readFile(fullPath);
  const scanLen = Math.min(raw.byteLength, MAX_HOST_FILE_BYTES);
  if (raw.subarray(0, scanLen).includes(0)) {
    return `${clean} is a binary file\n`;
  }

  const text = raw.toString("utf8");
  const normalized = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n")
      ? text.slice(0, -1)
      : text;
  const allLines = normalized
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const total = allLines.length;
  const start = Math.max(1, Math.trunc(fromLine));
  const count = Math.max(1, Math.min(2_000, Math.trunc(lines)));
  const end = Math.min(total, start + count - 1);

  const out: string[] = [`${clean} (${total} lines)`];
  let totalBytes = Buffer.byteLength(out[0]!, "utf8") + 1;
  for (let lineNum = start; lineNum <= end; lineNum += 1) {
    const formatted = `${String(lineNum).padStart(6, " ")}  ${allLines[lineNum - 1] ?? ""}`;
    const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
    if (totalBytes + lineBytes > MAX_READ_OUTPUT_BYTES) {
      break;
    }
    out.push(formatted);
    totalBytes += lineBytes;
  }
  return `${out.join("\n")}\n`;
}

interface IgnoreRule {
  readonly anchored: boolean;
  readonly baseDir: string;
  readonly dirOnly: boolean;
  readonly hasSlash: boolean;
  readonly negated: boolean;
  readonly regex: RegExp;
}

const MAX_GLOB_BRACE_DEPTH = 4;

function findBraceAlternatives(
  pat: string,
  openIdx: number,
):
  | { readonly alternatives: readonly string[]; readonly closeIdx: number }
  | undefined {
  const n = pat.length;
  const alternatives: string[] = [];
  let braceDepth = 1;
  let partStart = openIdx + 1;
  let j = openIdx + 1;
  while (j < n) {
    const c = pat[j]!;
    if (c === "[") {
      j += 1;
      if (j < n && (pat[j] === "!" || pat[j] === "^")) j += 1;
      if (j < n && pat[j] === "]") j += 1;
      while (j < n && pat[j] !== "]") j += 1;
      if (j < n) j += 1;
      continue;
    }
    if (c === "{") {
      braceDepth += 1;
    } else if (c === "}") {
      braceDepth -= 1;
      if (braceDepth === 0) {
        alternatives.push(pat.slice(partStart, j));
        return alternatives.length >= 2
          ? { alternatives, closeIdx: j }
          : undefined;
      }
    } else if (c === "," && braceDepth === 1) {
      alternatives.push(pat.slice(partStart, j));
      partStart = j + 1;
    }
    j += 1;
  }
  return undefined;
}

function globSegmentToRegexSource(pat: string, depth: number): string {
  let i = 0;
  const n = pat.length;
  const out: string[] = [];
  while (i < n) {
    const ch = pat[i]!;
    if (ch === "*") {
      if (i + 1 < n && pat[i + 1] === "*") {
        if (i + 2 < n && pat[i + 2] === "/") {
          out.push("(?:.*/)?");
          i += 3;
        } else {
          out.push(".*");
          i += 2;
        }
      } else {
        out.push("[^/]*");
        i += 1;
      }
    } else if (ch === "?") {
      out.push("[^/]");
      i += 1;
    } else if (ch === "{") {
      const parsed =
        depth < MAX_GLOB_BRACE_DEPTH
          ? findBraceAlternatives(pat, i)
          : undefined;
      if (parsed) {
        const inner = parsed.alternatives
          .map((alt) => globSegmentToRegexSource(alt, depth + 1))
          .join("|");
        out.push(`(?:${inner})`);
        i = parsed.closeIdx + 1;
      } else {
        out.push("\\{");
        i += 1;
      }
    } else if (ch === "[") {
      let j = i + 1;
      if (j < n && (pat[j] === "!" || pat[j] === "^")) j += 1;
      if (j < n && pat[j] === "]") j += 1;
      while (j < n && pat[j] !== "]") j += 1;
      if (j >= n) {
        out.push("\\[");
        i += 1;
      } else {
        let inner = pat.slice(i + 1, j);
        if (inner.startsWith("!")) inner = `^${inner.slice(1)}`;
        out.push(`[${inner}]`);
        i = j + 1;
      }
    } else {
      out.push(ch.replace(/[.+^${}()|\\]/gu, "\\$&"));
      i += 1;
    }
  }
  return out.join("");
}

/** Converts a glob pattern (`**`, `*`, `?`, `[...]`, `{a,b}`) into an anchored RegExp. */
export function globToRegExp(pattern: string): RegExp {
  let pat = pattern.trim().replace(/\\/gu, "/");
  while (pat.startsWith("./")) pat = pat.slice(2);
  return new RegExp(`^${globSegmentToRegexSource(pat, 0)}$`, "u");
}

function parseGitignoreRules(content: string, baseDir: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    let negated = false;
    let body = line;
    if (body.startsWith("!")) {
      negated = true;
      body = body.slice(1);
    }
    body = body.replace(/\\/gu, "/");
    const dirOnly = body.endsWith("/");
    if (dirOnly) body = body.replace(/\/+$/u, "");
    const anchored = body.startsWith("/");
    if (anchored) body = body.replace(/^\/+/u, "");
    if (!body) continue;
    const hasSlash = body.includes("/");
    const regexPattern = hasSlash || anchored ? body : `**/${body}`;
    try {
      rules.push({
        anchored,
        baseDir,
        dirOnly,
        hasSlash,
        negated,
        regex: globToRegExp(regexPattern),
      });
    } catch {
      // Ignore malformed patterns in untrusted .gitignore files.
    }
  }
  return rules;
}

const EXACT_EXCLUDES = new Set(
  IMPORT_EXCLUDES.filter(
    (entry) => !entry.includes("*") && !entry.includes("?"),
  ),
);
const GLOB_EXCLUDE_REGEXES = IMPORT_EXCLUDES.filter(
  (entry) => entry.includes("*") || entry.includes("?"),
).map((entry) => globToRegExp(entry));

function isBuiltInExcluded(name: string): boolean {
  const lower = name.toLowerCase().replace(/[. ]+$/u, "");
  if (lower === ".git" || lower === "git~1") return true;
  if (EXACT_EXCLUDES.has(name)) return true;
  return GLOB_EXCLUDE_REGEXES.some((rx) => rx.test(name));
}

function isGitIgnored(
  relPath: string,
  isDir: boolean,
  rules: readonly IgnoreRule[],
): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    let candidate = relPath;
    if (rule.baseDir) {
      const prefix = `${rule.baseDir}/`;
      if (!relPath.startsWith(prefix)) continue;
      candidate = relPath.slice(prefix.length);
    }
    if (rule.regex.test(candidate)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

async function readOptionalRules(
  filePath: string,
  baseDir: string,
): Promise<IgnoreRule[]> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.size > 256 * 1024) return [];
    const text = await readFile(filePath, "utf8");
    return parseGitignoreRules(text, baseDir);
  } catch {
    return [];
  }
}

/** Walks non-ignored, non-symlink files inside `hostPath` (scoped to `scope`). */
async function walkHostFiles(
  hostPath: string,
  scope = ".",
): Promise<{ readonly files: string[]; readonly realRoot: string }> {
  const {
    fullPath: scopeFull,
    realRoot,
    relPath: cleanScope,
  } = await resolveHostFilePath(hostPath, scope, { allowRoot: true });
  const rootRules: IgnoreRule[] = [
    ...(await readOptionalRules(join(realRoot, ".git", "info", "exclude"), "")),
    ...(await readOptionalRules(join(realRoot, ".gitignore"), "")),
  ];

  // If scope is a single file, return it directly.
  try {
    const scopeStat = await lstat(scopeFull);
    if (scopeStat.isSymbolicLink()) return { files: [], realRoot };
    if (scopeStat.isFile()) {
      return { files: cleanScope === "." ? [] : [cleanScope], realRoot };
    }
    if (!scopeStat.isDirectory()) return { files: [], realRoot };
  } catch {
    return { files: [], realRoot };
  }

  // Load any intermediate .gitignore files along `cleanScope`.
  const initialRules = [...rootRules];
  if (cleanScope !== ".") {
    const parts = cleanScope.split("/").filter(Boolean);
    let prefix = "";
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      const extra = await readOptionalRules(
        join(realRoot, prefix, ".gitignore"),
        prefix,
      );
      if (extra.length > 0) initialRules.push(...extra);
    }
  }

  const files: string[] = [];
  let visited = 0;

  const visit = async (
    dirFull: string,
    dirRel: string,
    activeRules: readonly IgnoreRule[],
  ): Promise<void> => {
    if (visited >= MAX_WALK_ENTRIES) return;
    let entries;
    try {
      entries = await readdir(dirFull, { withFileTypes: true });
    } catch {
      return;
    }
    let rules = activeRules;
    if (dirRel && dirRel !== cleanScope) {
      const hasLocalIgnore = entries.some(
        (entry) => entry.name === ".gitignore" && entry.isFile(),
      );
      if (hasLocalIgnore) {
        const extra = await readOptionalRules(
          join(dirFull, ".gitignore"),
          dirRel,
        );
        if (extra.length > 0) rules = [...activeRules, ...extra];
      }
    }

    for (const entry of entries) {
      if (visited >= MAX_WALK_ENTRIES) break;
      visited += 1;
      if (entry.isSymbolicLink()) continue;
      if (isBuiltInExcluded(entry.name)) continue;
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      const isDir = entry.isDirectory();
      if (isGitIgnored(rel, isDir, rules)) continue;
      if (isDir) {
        await visit(join(dirFull, entry.name), rel, rules);
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
  };

  await visit(scopeFull, cleanScope === "." ? "" : cleanScope, initialRules);
  files.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return { files, realRoot };
}

/**
 * Fast native file globbing respecting `IMPORT_EXCLUDES` and `.gitignore`,
 * skipping symlinks, sorted and capped at `maxResults`.
 */
export async function globHostFiles(
  hostPath: string,
  pattern: string,
  options: { readonly maxResults?: number; readonly path?: string } = {},
): Promise<readonly string[]> {
  const cleanPattern = pattern.trim().replace(/\\/gu, "/");
  if (
    !cleanPattern ||
    cleanPattern.length > 500 ||
    /[\0\r\n]/u.test(cleanPattern)
  ) {
    throw new HostWorkspaceError("The glob pattern is invalid.");
  }
  const scope = options.path ? assertHostRelativePath(options.path) : ".";
  const maxResults = Math.max(
    1,
    Math.min(2_000, Math.trunc(options.maxResults ?? 200)),
  );
  const rx = globToRegExp(cleanPattern);
  const { files } = await walkHostFiles(hostPath, scope);
  const prefix = scope === "." ? "" : `${scope.replace(/\/+$/u, "")}/`;
  const matched: string[] = [];
  for (const rel of files) {
    const relToScope =
      prefix && rel.startsWith(prefix) ? rel.slice(prefix.length) : rel;
    if (rx.test(rel) || rx.test(relToScope)) {
      matched.push(rel);
      if (matched.length >= maxResults) break;
    }
  }
  return matched;
}

/**
 * Fast file content search: prefers hardened `HostGit` `git grep --untracked`
 * on git repos (with native Node.js fallback for non-git folders), respecting
 * `.gitignore` and `IMPORT_EXCLUDES` and returning `path:line:text`.
 */
export async function grepHostFiles(
  hostPath: string,
  query: string,
  options: {
    readonly caseSensitive?: boolean;
    readonly contextLines?: number;
    readonly hostGit?: HostLocalGitV1;
    readonly include?: string;
    readonly isGitRepo?: boolean;
    readonly maxMatches?: number;
    readonly path?: string;
    readonly regex?: boolean;
    readonly safeDirectories?: readonly string[];
  } = {},
): Promise<string> {
  if (!query || query.length > 500 || /[\0\r\n]/u.test(query)) {
    throw new HostWorkspaceError("The search needs 1 to 500 characters.");
  }
  const scope = options.path ? assertHostRelativePath(options.path) : ".";
  await resolveHostFilePath(hostPath, scope, { allowRoot: true });
  const include = options.include?.trim();
  if (
    include !== undefined &&
    (!include || include.length > 200 || /[\0\r\n]/u.test(include))
  ) {
    throw new HostWorkspaceError("The include glob is invalid.");
  }
  const contextLines = Math.max(
    0,
    Math.min(10, Math.trunc(options.contextLines ?? 0)),
  );
  const maxMatches = Math.max(
    1,
    Math.min(500, Math.trunc(options.maxMatches ?? 200)),
  );
  const maxLines = maxMatches * (contextLines > 0 ? contextLines * 2 + 2 : 1);

  if (options.isGitRepo && options.hostGit?.runLocalGit) {
    const pathspecs: string[] = [];
    if (include) {
      const normalized = include.replace(/\\/gu, "/");
      if (scope === ".") {
        pathspecs.push(`:(glob)${normalized}`);
        if (!normalized.includes("/"))
          pathspecs.push(`:(glob)**/${normalized}`);
      } else {
        pathspecs.push(`:(glob)${scope}/${normalized}`);
        if (!normalized.includes("/"))
          pathspecs.push(`:(glob)${scope}/**/${normalized}`);
      }
    } else {
      pathspecs.push(scope);
    }
    const gitArgs = [
      "grep",
      "--untracked",
      "-n",
      "-I",
      "--max-count=50",
      options.regex ? "-E" : "-F",
      ...(options.caseSensitive ? [] : ["-i"]),
      ...(contextLines > 0 ? ["-C", String(contextLines)] : []),
      "-e",
      query,
      "--",
      ...pathspecs,
    ];
    try {
      const res = await options.hostGit.runLocalGit(hostPath, gitArgs, {
        maxOutputBytes: MAX_GREP_OUTPUT_BYTES * 2,
        ...(options.safeDirectories
          ? { safeDirectories: options.safeDirectories }
          : {}),
        timeoutMs: 15_000,
      });
      if (res.exitCode === 0) {
        const lines = res.output
          .replace(/\r\n/gu, "\n")
          .split("\n")
          .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
          .filter((line, idx, arr) => idx < arr.length - 1 || line !== "")
          .slice(0, maxLines);
        const joined = lines.join("\n").trim();
        return truncateUtf8(joined, MAX_GREP_OUTPUT_BYTES) || "No matches.";
      }
      if (res.exitCode === 1) {
        return "No matches.";
      }
    } catch {
      // Fall back to native search below.
    }
  }

  // Native Node.js search (used for non-git folders or when git grep is unavailable).
  let matcher: (line: string) => boolean;
  if (options.regex) {
    let rx: RegExp;
    try {
      rx = new RegExp(query, options.caseSensitive ? "u" : "iu");
    } catch {
      throw new HostWorkspaceError("The search regular expression is invalid.");
    }
    matcher = (line) => rx.test(line);
  } else if (options.caseSensitive) {
    matcher = (line) => line.includes(query);
  } else {
    const needle = query.toLowerCase();
    matcher = (line) => line.toLowerCase().includes(needle);
  }

  const includeRx = include ? globToRegExp(include) : undefined;
  const includeBasename = Boolean(include && !include.includes("/"));
  const prefix = scope === "." ? "" : `${scope.replace(/\/+$/u, "")}/`;

  const { files, realRoot } = await walkHostFiles(hostPath, scope);
  const outLines: string[] = [];
  let matchCount = 0;
  let totalBytes = 0;

  for (const rel of files) {
    if (matchCount >= maxMatches || totalBytes >= MAX_GREP_OUTPUT_BYTES) break;
    if (includeRx) {
      const relToScope =
        prefix && rel.startsWith(prefix) ? rel.slice(prefix.length) : rel;
      const base = rel.slice(rel.lastIndexOf("/") + 1);
      if (
        !includeRx.test(rel) &&
        !includeRx.test(relToScope) &&
        !(includeBasename && includeRx.test(base))
      ) {
        continue;
      }
    }
    const full = join(realRoot, rel);
    let info;
    try {
      info = await stat(full);
    } catch {
      continue;
    }
    if (!info.isFile() || info.size === 0 || info.size > MAX_GREP_FILE_BYTES) {
      continue;
    }
    let raw: Buffer;
    try {
      raw = await readFile(full);
    } catch {
      continue;
    }
    if (raw.subarray(0, Math.min(raw.byteLength, 8_192)).includes(0)) {
      continue;
    }
    const fileLines = raw.toString("utf8").replace(/\r\n/gu, "\n").split("\n");
    if (fileLines.length > 0 && fileLines.at(-1) === "") fileLines.pop();

    const matchedIndices: number[] = [];
    for (let idx = 0; idx < fileLines.length; idx += 1) {
      if (matcher(fileLines[idx]!)) {
        matchedIndices.push(idx);
        if (matchedIndices.length >= 50) break;
      }
    }
    if (matchedIndices.length === 0) continue;

    if (contextLines === 0) {
      for (const idx of matchedIndices) {
        if (matchCount >= maxMatches) break;
        const formatted = `${rel}:${idx + 1}:${fileLines[idx]!}`;
        const bytes = Buffer.byteLength(formatted, "utf8") + 1;
        if (totalBytes + bytes > MAX_GREP_OUTPUT_BYTES) {
          totalBytes = MAX_GREP_OUTPUT_BYTES;
          break;
        }
        outLines.push(formatted);
        totalBytes += bytes;
        matchCount += 1;
      }
    } else {
      const matchedSet = new Set(matchedIndices);
      let lastPrinted = -2;
      for (const idx of matchedIndices) {
        if (matchCount >= maxMatches || totalBytes >= MAX_GREP_OUTPUT_BYTES)
          break;
        const startIdx = Math.max(0, idx - contextLines);
        const endIdx = Math.min(fileLines.length - 1, idx + contextLines);
        if (lastPrinted >= 0 && startIdx > lastPrinted + 1) {
          outLines.push("--");
          totalBytes += 3;
        }
        for (
          let cur = Math.max(startIdx, lastPrinted + 1);
          cur <= endIdx;
          cur += 1
        ) {
          const sepChar = matchedSet.has(cur) ? ":" : "-";
          const formatted = `${rel}${sepChar}${cur + 1}${sepChar}${fileLines[cur]!}`;
          const bytes = Buffer.byteLength(formatted, "utf8") + 1;
          if (totalBytes + bytes > MAX_GREP_OUTPUT_BYTES) {
            totalBytes = MAX_GREP_OUTPUT_BYTES;
            break;
          }
          outLines.push(formatted);
          totalBytes += bytes;
          lastPrinted = cur;
        }
        matchCount += 1;
      }
    }
  }

  return outLines.length > 0 ? outLines.join("\n") : "No matches.";
}

async function atomicWriteFile(
  fullPath: string,
  data: Buffer,
  realRoot?: string,
  createOnly = false,
): Promise<void> {
  const dir = dirname(fullPath);
  const tempPath = join(dir, `.teyrin-tmp-${randomBytes(6).toString("hex")}`);
  try {
    await writeFile(tempPath, data);
    if (createOnly) {
      await link(tempPath, fullPath);
      await rm(tempPath, { force: true }).catch(() => undefined);
    } else {
      await rename(tempPath, fullPath);
    }
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    const code = (error as NodeJS.ErrnoException).code;
    if (createOnly) {
      if (code === "EEXIST")
        throw new HostWorkspaceError(
          "The file already exists. Use code.replace or send a unified patch to change it.",
        );
      throw error;
    }
    if (code === "EPERM" || code === "EBUSY" || code === "EXDEV") {
      // Windows antivirus / open-handle fallback: re-verify parent and target
      // are not symlinks (and still inside realRoot) before writing in place to
      // prevent symlink TOCTOU.
      const dirInfo = await lstat(dir).catch(() => undefined);
      if (!dirInfo || dirInfo.isSymbolicLink()) {
        throw new HostWorkspaceError(
          `Refusing to write through symlink or inaccessible directory for "${fullPath}".`,
        );
      }
      if (realRoot) {
        const realDir = await realpath(dir).catch(() => undefined);
        if (!realDir || !isRealPathWithinRoot(realRoot, realDir)) {
          throw new HostWorkspaceError(
            `Refusing to write outside workspace root for "${fullPath}".`,
          );
        }
      }
      try {
        const targetInfo = await lstat(fullPath);
        if (targetInfo.isSymbolicLink()) {
          throw new HostWorkspaceError(
            `Refusing to write through symlink or junction at "${fullPath}".`,
          );
        }
      } catch (statError) {
        if (statError instanceof HostWorkspaceError) throw statError;
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new HostWorkspaceError(
            `Could not verify target before fallback write at "${fullPath}".`,
          );
        }
      }
      const noFollow = fsConstants.O_NOFOLLOW ?? 0;
      const flags =
        fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_TRUNC |
        noFollow;
      const handle = await open(fullPath, flags);
      try {
        await handle.writeFile(data);
      } finally {
        await handle.close();
      }
      return;
    }
    throw error;
  }
}

/**
 * Puts a finished document in the folder without touching a file already
 * there. The name is claimed first, which works on disks that have no hard
 * links, such as a USB stick. Only the exact version named by `replaceSha256`
 * may be replaced.
 */
export async function placeHostDocument(
  hostPath: string,
  relPath: string,
  bytes: Buffer,
  replaceSha256?: string,
): Promise<"created" | "replaced" | "taken"> {
  const {
    fullPath,
    realRoot,
    relPath: clean,
  } = await resolveHostFilePath(hostPath, relPath, { forWrite: true });
  await mkdir(dirname(fullPath), { recursive: true });
  // Re-verify containment after mkdir.
  await resolveHostFilePath(hostPath, clean, { forWrite: true });
  try {
    await writeFile(fullPath, "", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const info = await lstat(fullPath);
    if (!info.isFile() || info.size > MAX_HOST_DOCUMENT_BYTES) return "taken";
    const current = createHash("sha256")
      .update(await readFile(fullPath))
      .digest("hex");
    if (current !== replaceSha256) return "taken";
    await atomicWriteFile(fullPath, bytes, realRoot);
    return "replaced";
  }
  try {
    await atomicWriteFile(fullPath, bytes, realRoot);
  } catch (error) {
    await rm(fullPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return "created";
}

/** What is already at a relative path, if anything. */
export async function hostEntryKind(
  hostPath: string,
  relPath: string,
): Promise<"folder" | "other" | undefined> {
  const { fullPath } = await resolveHostFilePath(hostPath, relPath, {
    allowRoot: true,
  });
  const info = await lstat(fullPath).catch(() => undefined);
  return info ? (info.isDirectory() ? "folder" : "other") : undefined;
}

/** Atomically writes a UTF-8 file strictly inside `hostPath`. */
export async function writeHostFile(
  hostPath: string,
  relPath: string,
  content: string,
  createOnly = false,
): Promise<string> {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.byteLength > MAX_HOST_FILE_BYTES) {
    throw new HostWorkspaceError("A file can be at most 1 MB.");
  }
  const {
    fullPath,
    realRoot,
    relPath: clean,
  } = await resolveHostFilePath(hostPath, relPath, { forWrite: true });
  await mkdir(dirname(fullPath), { recursive: true });
  // Re-verify containment after mkdir.
  await resolveHostFilePath(hostPath, clean, { forWrite: true });
  await atomicWriteFile(fullPath, bytes, realRoot, createOnly);
  return `Wrote ${clean} (${bytes.byteLength} bytes).`;
}

function countSubstring(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const found = haystack.indexOf(needle, pos);
    if (found < 0) break;
    count += 1;
    pos = found + needle.length;
  }
  return count;
}

const REPLACE_SNIPPET_CONTEXT_BEFORE = 3;
const REPLACE_SNIPPET_CONTEXT_AFTER = 3;
const REPLACE_SNIPPET_MAX_EDITED_LINES = 15;
const REPLACE_SNIPPET_HEAD_LINES = 10;
const REPLACE_SNIPPET_TAIL_LINES = 5;
const REPLACE_SNIPPET_MAX_LINE_CHARS = 200;
const REPLACE_SNIPPET_MAX_CHARS = 3_000;

function parseRangeSpec(
  spec: string,
  totalLines: number,
): { readonly end: number; readonly start: number } | undefined {
  const match = /^(\d+)(?:-(\d+))?$/u.exec(spec.trim());
  if (!match) return undefined;
  const rawStart = Number.parseInt(match[1]!, 10);
  const rawEnd = match[2] ? Number.parseInt(match[2], 10) : rawStart;
  if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) return undefined;
  const start = Math.max(1, Math.min(totalLines, rawStart));
  const end = Math.max(start, Math.min(totalLines, rawEnd));
  return { end, start };
}

/**
 * Formats a compact numbered line snippet around each edited hunk so the
 * model sees the exact resulting code without immediately re-reading the file.
 */
function formatReplacedHunkSnippets(
  content: string,
  ranges: readonly string[],
): string {
  const normalized = content.endsWith("\r\n")
    ? content.slice(0, -2)
    : content.endsWith("\n")
      ? content.slice(0, -1)
      : content;
  if (normalized.length === 0) return "";
  const lines = normalized
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const totalLines = lines.length;
  if (totalLines === 0) return "";

  const windows: { end: number; start: number }[] = [];
  for (const spec of ranges) {
    const parsed = parseRangeSpec(spec, totalLines);
    if (!parsed) continue;
    windows.push({
      end: Math.min(totalLines, parsed.end + REPLACE_SNIPPET_CONTEXT_AFTER),
      start: Math.max(1, parsed.start - REPLACE_SNIPPET_CONTEXT_BEFORE),
    });
  }
  if (windows.length === 0) return "";

  windows.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { end: number; start: number }[] = [windows[0]!];
  for (let i = 1; i < windows.length; i += 1) {
    const next = windows[i]!;
    const prev = merged[merged.length - 1]!;
    if (next.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, next.end);
    } else {
      merged.push({ ...next });
    }
  }

  const maxLineNum = merged[merged.length - 1]!.end;
  const width = String(maxLineNum).length;
  const maxWindowSpan =
    REPLACE_SNIPPET_CONTEXT_BEFORE +
    REPLACE_SNIPPET_MAX_EDITED_LINES +
    REPLACE_SNIPPET_CONTEXT_AFTER;
  const headKeep = REPLACE_SNIPPET_CONTEXT_BEFORE + REPLACE_SNIPPET_HEAD_LINES;
  const tailKeep = REPLACE_SNIPPET_TAIL_LINES + REPLACE_SNIPPET_CONTEXT_AFTER;

  const formatLine = (lineNum: number): string => {
    const rawText = lines[lineNum - 1] ?? "";
    const text =
      rawText.length > REPLACE_SNIPPET_MAX_LINE_CHARS
        ? `${rawText.slice(0, REPLACE_SNIPPET_MAX_LINE_CHARS)}…`
        : rawText;
    return `${String(lineNum).padStart(width, " ")} | ${text}`;
  };

  const out: string[] = [];
  let totalChars = 0;
  let clipped = false;
  const pushLine = (line: string): boolean => {
    const nextChars = totalChars + line.length + (out.length > 0 ? 1 : 0);
    if (nextChars > REPLACE_SNIPPET_MAX_CHARS) {
      clipped = true;
      return false;
    }
    out.push(line);
    totalChars = nextChars;
    return true;
  };

  for (let wIdx = 0; wIdx < merged.length; wIdx += 1) {
    const win = merged[wIdx]!;
    if (wIdx > 0 && !pushLine("--")) break;
    const span = win.end - win.start + 1;
    if (span <= maxWindowSpan) {
      for (let lineNum = win.start; lineNum <= win.end; lineNum += 1) {
        if (!pushLine(formatLine(lineNum))) break;
      }
      if (clipped) break;
    } else {
      const headEnd = win.start + headKeep - 1;
      const tailStart = win.end - tailKeep + 1;
      const omitted = tailStart - headEnd - 1;
      for (let lineNum = win.start; lineNum <= headEnd; lineNum += 1) {
        if (!pushLine(formatLine(lineNum))) break;
      }
      if (clipped) break;
      if (omitted > 0 && !pushLine(`... (${omitted} lines omitted)`)) break;
      for (let lineNum = tailStart; lineNum <= win.end; lineNum += 1) {
        if (!pushLine(formatLine(lineNum))) break;
      }
      if (clipped) break;
    }
  }

  if (clipped) {
    out.push("... (snippet truncated)");
  }
  return out.join("\n");
}

/**
 * Smart cascading single or atomic multi-edit replacement directly on
 * `hostPath`, matching `PYTHON_REPLACE_SCRIPT` semantics (exact fast path with
 * CRLF preservation, line-trimmed matching, and unique block-anchor matching).
 */
export async function replaceHostFile(
  hostPath: string,
  relPath: string,
  edits: readonly HostReplaceEditV1[],
): Promise<string> {
  if (edits.length === 0 || edits.length > 100) {
    throw new HostWorkspaceError("Provide between 1 and 100 edits.");
  }
  for (const [index, edit] of edits.entries()) {
    if (!edit.oldString) {
      throw new HostWorkspaceError(
        `Edit #${index + 1} needs a non-empty oldString.`,
      );
    }
  }
  const {
    fullPath,
    realRoot,
    relPath: clean,
  } = await resolveHostFilePath(hostPath, relPath, { forWrite: true });
  let raw: Buffer;
  try {
    raw = await readFile(fullPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new HostWorkspaceError(`No such file: ${clean}`);
    }
    throw new HostWorkspaceError(`Could not read ${clean}.`);
  }

  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw new HostWorkspaceError(`${clean} is not valid UTF-8 text.`);
  }

  let applied: ReturnType<typeof applyCodeReplacements>;
  try {
    applied = applyCodeReplacements(content, edits, clean);
  } catch (error) {
    if (error instanceof CodeReplaceError) {
      throw new HostWorkspaceError(error.message);
    }
    throw error;
  }

  const encoded = Buffer.from(applied.content, "utf8");
  if (encoded.byteLength > MAX_HOST_FILE_BYTES) {
    throw new HostWorkspaceError("Resulting file exceeds the 1 MB limit.");
  }
  await atomicWriteFile(fullPath, encoded, realRoot);
  const editWord = edits.length === 1 ? "edit" : "edits";
  const header = `Updated ${clean} (${edits.length} ${editWord}, lines ${applied.ranges.join(", ")}).`;
  const snippet = formatReplacedHunkSnippets(applied.content, applied.ranges);
  return snippet ? `${header}\n${snippet}` : header;
}

/** Removes empty parent directories strictly inside `realRoot`. */
export async function pruneEmptyHostSubdirs(
  realRoot: string,
  deletedPath: string,
): Promise<void> {
  const normRoot = normalizeHostPathForCompare(realRoot);
  let current = dirname(deletedPath);
  while (normalizeHostPathForCompare(current) !== normRoot) {
    const rel = relative(realRoot, current);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) break;
    try {
      const entries = await readdir(current);
      if (entries.length > 0) break;
      await rmdir(current);
    } catch {
      break;
    }
    current = dirname(current);
  }
}

/** Deletes a file or non-.git directory strictly inside `hostPath` and prunes empty dirs. */
export async function deleteHostPath(
  hostPath: string,
  relPath: string,
): Promise<string> {
  const {
    fullPath,
    realRoot,
    relPath: clean,
  } = await resolveHostFilePath(hostPath, relPath, { forWrite: true });
  try {
    await lstat(fullPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new HostWorkspaceError(`No such file or directory: ${clean}`);
    }
    throw new HostWorkspaceError(`Could not delete ${clean}.`);
  }
  await rm(fullPath, { force: true, recursive: true });
  await pruneEmptyHostSubdirs(realRoot, fullPath);
  return `Deleted ${clean}.`;
}

/** Moves or renames a file or directory inside `hostPath` (using `git mv` when tracked). */
export async function moveHostPath(
  hostPath: string,
  fromPath: string,
  toPath: string,
  options: {
    readonly hostGit?: HostLocalGitV1;
    readonly isGitRepo?: boolean;
    readonly safeDirectories?: readonly string[];
  } = {},
): Promise<string> {
  const src = await resolveHostFilePath(hostPath, fromPath, { forWrite: true });
  const dst = await resolveHostFilePath(hostPath, toPath, { forWrite: true });
  if (src.relPath === dst.relPath) {
    throw new HostWorkspaceError("Source and destination paths are identical.");
  }
  try {
    await lstat(src.fullPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new HostWorkspaceError(`No such file or directory: ${src.relPath}`);
    }
    throw new HostWorkspaceError(`Could not inspect ${src.relPath}.`);
  }
  await mkdir(dirname(dst.fullPath), { recursive: true });
  await resolveHostFilePath(hostPath, dst.relPath, { forWrite: true });

  let moved = false;
  if (options.isGitRepo && options.hostGit?.runLocalGit) {
    const tracked = await options.hostGit.runLocalGit(
      hostPath,
      ["ls-files", "--error-unmatch", "--", src.relPath],
      {
        ...(options.safeDirectories
          ? { safeDirectories: options.safeDirectories }
          : {}),
        timeoutMs: 10_000,
      },
    );
    if (tracked.exitCode === 0) {
      const mvRes = await options.hostGit.runLocalGit(
        hostPath,
        ["mv", "--", src.relPath, dst.relPath],
        {
          ...(options.safeDirectories
            ? { safeDirectories: options.safeDirectories }
            : {}),
          timeoutMs: 15_000,
        },
      );
      if (mvRes.exitCode === 0) moved = true;
    }
  }
  if (!moved) {
    await rename(src.fullPath, dst.fullPath);
  }
  await pruneEmptyHostSubdirs(src.realRoot, src.fullPath);
  return `Moved ${src.relPath} to ${dst.relPath}.`;
}

/** Reads bounded project rule files directly from `hostPath`, rejecting symlinks. */
export async function readHostProjectRuleFiles(
  hostPath: string,
  relativePaths: readonly string[],
  maxTotalBytes = 32 * 1024,
): Promise<readonly HostRuleFileV1[]> {
  let remaining = Math.max(1_024, Math.min(64 * 1024, maxTotalBytes));
  const rules: HostRuleFileV1[] = [];
  for (const rel of relativePaths) {
    if (remaining <= 0) break;
    let resolved;
    try {
      resolved = await resolveHostFilePath(hostPath, rel, { forWrite: true });
    } catch {
      continue;
    }
    let info;
    try {
      info = await lstat(resolved.fullPath);
    } catch {
      continue;
    }
    if (info.isSymbolicLink() || !info.isFile()) continue;
    let raw: Buffer;
    try {
      raw = await readFile(resolved.fullPath);
    } catch {
      continue;
    }
    const truncated = raw.byteLength > remaining;
    const slice = truncated ? raw.subarray(0, remaining) : raw;
    const text = slice.toString("utf8").trim();
    if (!text) continue;
    const bytes = Buffer.byteLength(text, "utf8");
    rules.push({
      bytes,
      content: text,
      relativePath: resolved.relPath,
      truncated,
    });
    remaining = Math.max(0, remaining - bytes);
  }
  return rules;
}

/** Fast native detection of the project's usual test command on `hostPath`. */
export async function detectHostTestCommand(
  hostPath: string,
): Promise<string | undefined> {
  const existsFile = async (name: string): Promise<boolean> => {
    try {
      const info = await stat(join(hostPath, name));
      return info.isFile();
    } catch {
      return false;
    }
  };
  const existsDir = async (name: string): Promise<boolean> => {
    try {
      const info = await stat(join(hostPath, name));
      return info.isDirectory();
    } catch {
      return false;
    }
  };

  if (await existsFile("package.json")) {
    try {
      const pkg = await readFile(join(hostPath, "package.json"), "utf8");
      if (pkg.includes('"test"')) {
        if (await existsFile("pnpm-lock.yaml")) return "pnpm test";
        if (await existsFile("yarn.lock")) return "yarn test";
        if ((await existsFile("bun.lockb")) || (await existsFile("bun.lock"))) {
          return "bun test";
        }
        return "npm test --silent";
      }
    } catch {
      // Fall through to other ecosystems.
    }
  }
  if (await existsFile("Cargo.toml")) return "cargo test";
  if (await existsFile("go.mod")) return "go test ./...";
  for (const pyMarker of [
    "pytest.ini",
    "pyproject.toml",
    "setup.cfg",
    "tox.ini",
    "conftest.py",
  ]) {
    if (await existsFile(pyMarker)) return "python3 -m pytest -q";
  }
  if ((await existsDir("tests")) || (await existsDir("test"))) {
    return "python3 -m unittest discover -v";
  }
  try {
    const entries = await readdir(hostPath);
    if (entries.some((name) => name.endsWith(".py"))) {
      return "python3 -m unittest discover -v";
    }
  } catch {
    // Ignore unreadable directory.
  }
  if (await existsFile("Makefile")) {
    try {
      const mk = await readFile(join(hostPath, "Makefile"), "utf8");
      if (/^test:/mu.test(mk)) return "make test";
    } catch {
      // Ignore unreadable Makefile.
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Safe Host Git operations (all via hardened HostGit.runLocalGit)
// ---------------------------------------------------------------------------

function requireLocalGit(
  hostGit: HostLocalGitV1,
): NonNullable<HostLocalGitV1["runLocalGit"]> {
  if (!hostGit.runLocalGit) {
    throw new HostWorkspaceError("Local host git execution is not available.");
  }
  return hostGit.runLocalGit.bind(hostGit);
}

async function resolveGitDir(
  hostPath: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<string> {
  const run = requireLocalGit(hostGit);
  const res = await run(hostPath, ["rev-parse", "--git-dir"], {
    safeDirectories,
    timeoutMs: 10_000,
  });
  const raw = res.output.trim();
  if (res.exitCode !== 0 || !raw) {
    throw new HostWorkspaceError(`"${hostPath}" is not a git repository.`);
  }
  return isAbsolute(raw) ? resolve(raw) : resolve(hostPath, raw);
}

async function withTempIndexFile<T>(
  gitDir: string,
  prefix: string,
  fn: (indexFile: string) => Promise<T>,
): Promise<T> {
  const indexFile = join(gitDir, `${prefix}-${randomBytes(4).toString("hex")}`);
  await rm(indexFile, { force: true }).catch(() => undefined);
  try {
    return await fn(indexFile);
  } finally {
    await rm(indexFile, { force: true }).catch(() => undefined);
  }
}

/**
 * Inspects a host folder on `openFolder`:
 * - Verifies it exists and is a directory.
 * - For a git repo: reads `HEAD`, branch, and `origin` URL in ~20-50ms.
 *   Clean repos are 100% read-only; dirty repos take a private baseline
 *   `commit-tree` snapshot using a temporary index without touching `.git/index`.
 * - For a plain non-git folder: returns `NON_GIT_BASE_COMMIT` and NEVER runs `git init`.
 */
export async function inspectHostWorkspace(
  hostPath: string,
  hostGit: HostLocalGitV1,
  safeDirectories?: readonly string[],
): Promise<HostGitInspectionV1> {
  const resolved = resolve(hostPath);
  try {
    const info = await stat(resolved);
    if (!info.isDirectory()) {
      throw new HostWorkspaceError(`"${resolved}" is not a directory.`);
    }
  } catch (error) {
    if (error instanceof HostWorkspaceError) throw error;
    throw new HostWorkspaceError(`Folder "${resolved}" does not exist.`);
  }

  if (!hostGit.runLocalGit) {
    const isGit = await hostGit.isGitRepository(resolved).catch(() => false);
    return { baseCommit: NON_GIT_BASE_COMMIT, isGit };
  }

  const dirs = safeDirectories ?? [resolved];
  const run = hostGit.runLocalGit.bind(hostGit);
  // Fast single-wave probe: `git status --porcelain=v2 --branch` yields repo
  // detection, HEAD SHA, branch name, and cleanliness in ONE git spawn while
  // `remote get-url origin` runs concurrently (~80-150 ms total on Windows).
  const [statusV2, originRes] = await Promise.all([
    run(
      resolved,
      ["status", "--porcelain=v2", "--branch", "--ignore-submodules=dirty"],
      { safeDirectories: dirs, timeoutMs: 15_000 },
    ),
    run(resolved, ["remote", "get-url", "origin"], {
      safeDirectories: dirs,
      timeoutMs: 10_000,
    }),
  ]);

  if (statusV2.exitCode !== 0) {
    return { baseCommit: NON_GIT_BASE_COMMIT, isGit: false };
  }

  let headCommit = "";
  let baseBranch: string | undefined;
  let hasDirtyLines = false;
  for (const rawLine of statusV2.output.split(/\r?\n/u)) {
    if (!rawLine) continue;
    if (rawLine.startsWith("# branch.oid ")) {
      const oid = rawLine.slice("# branch.oid ".length).trim();
      if (/^[a-f0-9]{40}$/u.test(oid)) headCommit = oid;
    } else if (rawLine.startsWith("# branch.head ")) {
      const head = rawLine.slice("# branch.head ".length).trim();
      if (head && head !== "(detached)") baseBranch = head;
    } else if (!rawLine.startsWith("#")) {
      hasDirtyLines = true;
    }
  }
  const originUrl =
    originRes.exitCode === 0 ? originRes.output.trim() || undefined : undefined;

  if (!headCommit) {
    return {
      ...(baseBranch ? { baseBranch } : {}),
      baseCommit: NON_GIT_BASE_COMMIT,
      isGit: true,
      ...(originUrl ? { originUrl } : {}),
    };
  }

  if (!hasDirtyLines) {
    return {
      ...(baseBranch ? { baseBranch } : {}),
      baseCommit: headCommit,
      isGit: true,
      ...(originUrl ? { originUrl } : {}),
    };
  }

  // Working tree has uncommitted changes (or CRLF differences vs HEAD).
  // Capture a private baseline snapshot without touching HEAD or `.git/index`.
  let baseCommit = headCommit;
  try {
    const gitDir = await resolveGitDir(resolved, hostGit, dirs);
    await withTempIndexFile(gitDir, "teyrin-register-index", async (idx) => {
      await run(resolved, ["read-tree", "HEAD"], {
        indexFile: idx,
        safeDirectories: dirs,
        timeoutMs: 15_000,
      });
      await run(resolved, ["add", "-A"], {
        indexFile: idx,
        safeDirectories: dirs,
        timeoutMs: 30_000,
      });
      const treeRes = await run(resolved, ["write-tree"], {
        indexFile: idx,
        safeDirectories: dirs,
        timeoutMs: 15_000,
      });
      const headTreeRes = await run(resolved, ["rev-parse", "HEAD^{tree}"], {
        safeDirectories: dirs,
        timeoutMs: 10_000,
      });
      const tree = treeRes.output.trim();
      const headTree = headTreeRes.output.trim();
      if (
        treeRes.exitCode === 0 &&
        /^[a-f0-9]{40}$/u.test(tree) &&
        tree !== headTree
      ) {
        const snapRes = await run(
          resolved,
          ["commit-tree", tree, "-p", headCommit, "-m", "Teyrin open snapshot"],
          {
            fallbackAuthor: DEFAULT_CHECKPOINT_AUTHOR,
            safeDirectories: dirs,
            timeoutMs: 15_000,
          },
        );
        const snap = snapRes.output.trim();
        if (snapRes.exitCode === 0 && /^[a-f0-9]{40}$/u.test(snap)) {
          baseCommit = snap;
          await run(resolved, ["update-ref", CHECKPOINT_REF, snap], {
            safeDirectories: dirs,
            timeoutMs: 10_000,
          });
        }
      }
    });
  } catch {
    baseCommit = headCommit;
  }

  return {
    ...(baseBranch ? { baseBranch } : {}),
    baseCommit,
    ...(baseCommit !== headCommit ? { baseHeadCommit: headCommit } : {}),
    isGit: true,
    ...(originUrl ? { originUrl } : {}),
  };
}

export async function hostGitStatus(
  hostPath: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<string> {
  const run = requireLocalGit(hostGit);
  const res = await run(hostPath, ["status", "--short", "--branch"], {
    safeDirectories,
    timeoutMs: 15_000,
  });
  return res.output.trim();
}

const EMPTY_GIT_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export async function hostGitDiff(
  hostPath: string,
  baseCommit: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
  options: {
    readonly binary?: boolean;
    readonly maxOutputBytes?: number;
    readonly stat?: boolean;
  } = {},
): Promise<string> {
  const run = requireLocalGit(hostGit);
  // Fast short-circuit when HEAD === baseCommit (or baseCommit === "HEAD") and
  // working tree is clean.
  const [headRes, statusRes] = await Promise.all([
    run(hostPath, ["rev-parse", "--verify", "-q", "HEAD"], {
      safeDirectories,
      timeoutMs: 10_000,
    }),
    run(hostPath, ["status", "--porcelain", "--ignore-submodules=dirty"], {
      safeDirectories,
      timeoutMs: 15_000,
    }),
  ]);
  const headSha = headRes.exitCode === 0 ? headRes.output.trim() : "";
  const isHeadAlias = baseCommit === "HEAD";
  const isUnbornBase =
    baseCommit === NON_GIT_BASE_COMMIT || (isHeadAlias && !headSha);
  const resolvedBase = isHeadAlias ? headSha : baseCommit;
  if (
    !isUnbornBase &&
    headSha &&
    headSha === resolvedBase &&
    statusRes.exitCode === 0 &&
    !statusRes.output.trim()
  ) {
    return "";
  }

  const diffTarget = isUnbornBase ? EMPTY_GIT_TREE_SHA : resolvedBase;
  const gitDir = await resolveGitDir(hostPath, hostGit, safeDirectories);
  return withTempIndexFile(gitDir, "teyrin-diff-index", async (idx) => {
    if (!isUnbornBase && headSha) {
      await run(hostPath, ["read-tree", "HEAD"], {
        indexFile: idx,
        safeDirectories,
        timeoutMs: 15_000,
      });
    }
    await run(hostPath, ["add", "-A"], {
      indexFile: idx,
      safeDirectories,
      timeoutMs: 30_000,
    });
    const maxBytes = options.maxOutputBytes ?? 512 * 1024;
    if (options.stat) {
      const [statRes, diffRes] = await Promise.all([
        run(
          hostPath,
          [
            "diff",
            "--no-ext-diff",
            "--relative",
            "--cached",
            "--stat",
            diffTarget,
          ],
          {
            indexFile: idx,
            maxOutputBytes: 64 * 1024,
            safeDirectories,
            timeoutMs: 20_000,
          },
        ),
        run(
          hostPath,
          ["diff", "--no-ext-diff", "--relative", "--cached", diffTarget],
          {
            indexFile: idx,
            maxOutputBytes: maxBytes,
            safeDirectories,
            timeoutMs: 20_000,
          },
        ),
      ]);
      if (!statRes.output.trim() && !diffRes.output.trim()) return "";
      return `${statRes.output}\n${diffRes.output}`;
    }
    const args = [
      "diff",
      "--no-ext-diff",
      "--relative",
      ...(options.binary ? ["--binary"] : []),
      "--cached",
      diffTarget,
    ];
    const diffRes = await run(hostPath, args, {
      indexFile: idx,
      maxOutputBytes: maxBytes,
      safeDirectories,
      timeoutMs: 20_000,
    });
    return diffRes.output;
  });
}

export async function hostGitParsedDiff(
  hostPath: string,
  baseCommit: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<ParsedDiffFileV1[]> {
  const raw = await hostGitDiff(
    hostPath,
    baseCommit,
    hostGit,
    safeDirectories,
    {
      maxOutputBytes: 512 * 1024,
      stat: false,
    },
  );
  return parseUnifiedDiff(raw);
}

export async function hostGitBranches(
  hostPath: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<HostBranchesV1> {
  const run = requireLocalGit(hostGit);
  const [symRes, localRes, remoteRes] = await Promise.all([
    run(hostPath, ["symbolic-ref", "--short", "HEAD"], {
      safeDirectories,
      timeoutMs: 10_000,
    }),
    run(hostPath, ["for-each-ref", "--format=%(refname:short)", "refs/heads"], {
      safeDirectories,
      timeoutMs: 10_000,
    }),
    run(
      hostPath,
      ["for-each-ref", "--format=%(refname:short)|%(symref)", "refs/remotes"],
      {
        safeDirectories,
        timeoutMs: 10_000,
      },
    ),
  ]);

  let current = symRes.exitCode === 0 ? symRes.output.trim() : "";
  if (!current) {
    const revRes = await run(hostPath, ["rev-parse", "--short", "HEAD"], {
      safeDirectories,
      timeoutMs: 10_000,
    });
    if (revRes.exitCode === 0) current = revRes.output.trim();
  }
  const local = localRes.output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const remote: string[] = [];
  for (const line of remoteRes.output.split(/\r?\n/u)) {
    const [name, symref] = line.split("|");
    if (name?.trim() && !symref?.trim()) remote.push(name.trim());
  }
  return { current, local, remote };
}

export async function hostGitCheckout(
  hostPath: string,
  branch: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
  options: { readonly create?: boolean } = {},
): Promise<string> {
  const run = requireLocalGit(hostGit);
  let res: HostGitRunResultV1;
  if (options.create) {
    res = await run(hostPath, ["switch", "-c", branch], {
      safeDirectories,
      timeoutMs: 30_000,
    });
  } else {
    const hasLocal = await run(
      hostPath,
      ["rev-parse", "--verify", "-q", `refs/heads/${branch}`],
      { safeDirectories, timeoutMs: 10_000 },
    );
    if (hasLocal.exitCode === 0) {
      res = await run(hostPath, ["switch", branch], {
        safeDirectories,
        timeoutMs: 30_000,
      });
    } else {
      const hasRemote = await run(
        hostPath,
        ["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`],
        { safeDirectories, timeoutMs: 10_000 },
      );
      if (hasRemote.exitCode === 0) {
        res = await run(
          hostPath,
          ["switch", "-c", branch, "--track", `origin/${branch}`],
          { safeDirectories, timeoutMs: 30_000 },
        );
      } else {
        throw new HostWorkspaceError(
          `Could not switch to branch ${branch}: There is no branch ${branch}.`,
        );
      }
    }
  }
  if (res.exitCode !== 0) {
    throw new HostWorkspaceError(
      `Could not switch to branch ${branch}: ${res.output.trim().slice(0, 400)}`,
    );
  }
  return `Switched to branch ${branch}.`;
}

export async function hostGitLog(
  hostPath: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
  options: { readonly limit?: number; readonly path?: string } = {},
): Promise<readonly HostCommitLogEntryV1[]> {
  const run = requireLocalGit(hostGit);
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 20)));
  const file = options.path ? assertHostRelativePath(options.path) : undefined;
  const args = [
    "log",
    "-n",
    String(limit),
    "--format=%H%x1f%an%x1f%aI%x1f%s",
    ...(file ? ["--", file] : []),
  ];
  const res = await run(hostPath, args, {
    maxOutputBytes: 64 * 1024,
    safeDirectories,
    timeoutMs: 15_000,
  });
  if (res.exitCode !== 0) {
    throw new HostWorkspaceError(
      `Could not read commit log: ${res.output.trim().slice(0, 300)}`,
    );
  }
  return res.output
    .split(/\r?\n/u)
    .filter(Boolean)
    .flatMap((line) => {
      const [hash, author, date, ...subjectParts] = line.split("\x1f");
      if (!hash || !author || !date) return [];
      return [
        {
          author,
          date,
          hash,
          subject: subjectParts.join("\x1f"),
        },
      ];
    });
}

export async function hostGitCommit(
  hostPath: string,
  message: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
  branch?: string,
): Promise<string> {
  const run = requireLocalGit(hostGit);
  if (branch) {
    const hasLocal = await run(
      hostPath,
      ["rev-parse", "--verify", "-q", `refs/heads/${branch}`],
      { safeDirectories, timeoutMs: 10_000 },
    );
    const sw = await run(
      hostPath,
      hasLocal.exitCode === 0
        ? ["switch", "-q", branch]
        : ["switch", "-q", "-c", branch],
      { safeDirectories, timeoutMs: 30_000 },
    );
    if (sw.exitCode !== 0) {
      throw new HostWorkspaceError(
        `Nothing was committed: ${sw.output.trim().slice(0, 500)}`,
      );
    }
  }
  const addRes = await run(hostPath, ["add", "-A"], {
    safeDirectories,
    timeoutMs: 30_000,
  });
  if (addRes.exitCode !== 0) {
    throw new HostWorkspaceError(
      `Nothing was committed: ${addRes.output.trim().slice(0, 500)}`,
    );
  }
  const commitRes = await run(hostPath, ["commit", "-q", "-F", "-"], {
    fallbackAuthor: DEFAULT_CHECKPOINT_AUTHOR,
    input: Buffer.from(message, "utf8"),
    safeDirectories,
    timeoutMs: 30_000,
  });
  if (commitRes.exitCode !== 0) {
    throw new HostWorkspaceError(
      `Nothing was committed: ${commitRes.output.trim().slice(0, 500)}`,
    );
  }
  // The files and line counts committed, so the agent needs no separate
  // diff to confirm what went in.
  const summary = await run(
    hostPath,
    ["log", "-1", "--stat=100", "--format=%h %s (on %D)"],
    { maxOutputBytes: 4_000, safeDirectories, timeoutMs: 10_000 },
  );
  return summary.output.trim();
}

export type HostMergeModeV1 = "ff-only" | "no-ff" | "squash";

export interface HostGitMergeOptionsV1 {
  /** Leave a conflicted merge in place for resolving. Defaults to aborting. */
  readonly abortOnConflict?: boolean;
  /** Merge or squash commit message; a sensible default is used when absent. */
  readonly message?: string;
  readonly mode?: HostMergeModeV1;
  readonly signal?: AbortSignal;
}

export interface HostGitMergeResultV1 {
  readonly conflictedFiles?: readonly string[];
  readonly headSha?: string;
  readonly merged: boolean;
  readonly summary: string;
}

function assertMergeBranch(value: string): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/u.test(value) ||
    value.includes("..") ||
    value.endsWith(".lock") ||
    value.endsWith("/")
  )
    throw new HostWorkspaceError("That branch name is invalid.");
  return value;
}

/**
 * Merges the local branch `sourceBranch` into the checked-out branch of a
 * granted host repository, entirely through hardened local git (no hooks, no
 * network). It refuses to start from a dirty tree or an unfinished merge, and
 * on a conflict it lists the conflicted files and puts the tree back exactly
 * as it was (unless `abortOnConflict` is false).
 */
export async function hostGitMerge(
  hostPath: string,
  sourceBranch: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
  options: HostGitMergeOptionsV1 = {},
): Promise<HostGitMergeResultV1> {
  const run = requireLocalGit(hostGit);
  const source = assertMergeBranch(sourceBranch);
  const mode = options.mode ?? "no-ff";
  if (mode !== "ff-only" && mode !== "no-ff" && mode !== "squash")
    throw new HostWorkspaceError(
      "Merge mode must be ff-only, no-ff or squash.",
    );
  const message = options.message?.trim();
  if (message !== undefined && (!message || message.length > 2_000))
    throw new HostWorkspaceError(
      "The merge message needs 1 to 2000 characters.",
    );
  const git = (args: readonly string[], timeoutMs = 30_000) =>
    run(hostPath, args, {
      fallbackAuthor: DEFAULT_CHECKPOINT_AUTHOR,
      maxOutputBytes: 64 * 1024,
      safeDirectories,
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs,
    });

  const current = await git(["symbolic-ref", "--short", "-q", "HEAD"]);
  const currentBranch = current.output.trim();
  if (current.exitCode !== 0 || !currentBranch)
    throw new HostWorkspaceError(
      "Switch to a branch before merging (HEAD is detached).",
    );
  if (currentBranch === source)
    throw new HostWorkspaceError(
      `Cannot merge ${source} into itself; switch to the branch that should receive it.`,
    );
  const sourceRef = `refs/heads/${source}`;
  const hasSource = await git(["rev-parse", "--verify", "-q", sourceRef]);
  if (hasSource.exitCode !== 0)
    throw new HostWorkspaceError(
      `There is no local branch ${source} to merge. Check it out first if it only exists on the remote.`,
    );
  const merging = await git(["rev-parse", "--verify", "-q", "MERGE_HEAD"]);
  if (merging.exitCode === 0)
    throw new HostWorkspaceError(
      "A merge is already in progress; finish or abort it first.",
    );
  const dirty = await git(["status", "--porcelain", "--untracked-files=no"]);
  if (dirty.exitCode !== 0)
    throw new HostWorkspaceError(
      `Could not check the working tree: ${dirty.output.trim().slice(0, 300)}`,
    );
  if (dirty.output.trim())
    throw new HostWorkspaceError(
      "There are uncommitted changes. Commit them before merging so nothing is lost.",
    );

  const headBefore = (await git(["rev-parse", "HEAD"])).output.trim();
  const mergeArgs =
    mode === "ff-only"
      ? ["merge", "--ff-only", "--no-edit", sourceRef]
      : mode === "squash"
        ? ["merge", "--squash", "--no-edit", sourceRef]
        : [
            "merge",
            "--no-ff",
            "-m",
            message ?? `Merge branch '${source}' into ${currentBranch}`,
            sourceRef,
          ];
  const merged = await git(mergeArgs, 120_000);

  const conflicts = async (): Promise<string[]> => {
    const listed = await git(["diff", "--name-only", "--diff-filter=U"]);
    return listed.output
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 200);
  };

  if (merged.exitCode !== 0) {
    const conflictedFiles = await conflicts();
    if (conflictedFiles.length === 0) {
      // Nothing was started (for example a fast-forward that is not possible).
      const reason = merged.output.trim().slice(0, 500);
      return {
        merged: false,
        summary:
          mode === "ff-only"
            ? `${source} cannot be fast-forwarded into ${currentBranch}${reason ? `: ${reason}` : "."}`
            : `The merge did not complete${reason ? `: ${reason}` : "."}`,
      };
    }
    const abortOnConflict = options.abortOnConflict !== false;
    if (abortOnConflict) {
      // A squash merge never records MERGE_HEAD, so `merge --abort` cannot
      // undo it; `reset --merge` restores the pre-merge tree either way.
      const abort =
        mode === "squash"
          ? await git(["reset", "--merge"])
          : await git(["merge", "--abort"]);
      if (abort.exitCode !== 0)
        throw new HostWorkspaceError(
          `Merge conflicted in ${conflictedFiles.join(", ")} and could not be aborted: ${abort.output.trim().slice(0, 300)}`,
        );
    }
    return {
      conflictedFiles,
      merged: false,
      summary: abortOnConflict
        ? `Merging ${source} into ${currentBranch} conflicts in ${conflictedFiles.length} file(s): ${conflictedFiles.join(", ")}. The merge was aborted and nothing changed.`
        : `Merging ${source} into ${currentBranch} conflicts in ${conflictedFiles.length} file(s): ${conflictedFiles.join(", ")}. Resolve them, then commit to finish the merge.`,
    };
  }

  if (mode === "squash") {
    const staged = await git(["diff", "--cached", "--quiet"]);
    if (staged.exitCode !== 0) {
      const commit = await run(hostPath, ["commit", "-q", "-F", "-"], {
        fallbackAuthor: DEFAULT_CHECKPOINT_AUTHOR,
        input: Buffer.from(
          message ?? `Squash merge branch '${source}' into ${currentBranch}`,
          "utf8",
        ),
        maxOutputBytes: 64 * 1024,
        safeDirectories,
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs: 30_000,
      });
      if (commit.exitCode !== 0)
        throw new HostWorkspaceError(
          `The squashed changes are staged but could not be committed: ${commit.output.trim().slice(0, 300)}`,
        );
    }
  }
  const headSha = (await git(["rev-parse", "HEAD"])).output.trim();
  const unchanged = headSha === headBefore;
  return {
    headSha,
    merged: true,
    summary: unchanged
      ? `${currentBranch} already contains ${source}; nothing to merge.`
      : `Merged ${source} into ${currentBranch} (${mode}) at ${headSha.slice(0, 8)}.`,
  };
}

export async function hostGitSetAuthor(
  hostPath: string,
  name: string,
  email: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<void> {
  const run = requireLocalGit(hostGit);
  const res1 = await run(hostPath, ["config", "--local", "user.name", name], {
    safeDirectories,
    timeoutMs: 10_000,
  });
  const res2 = await run(hostPath, ["config", "--local", "user.email", email], {
    safeDirectories,
    timeoutMs: 10_000,
  });
  if (res1.exitCode !== 0 || res2.exitCode !== 0) {
    throw new HostWorkspaceError(
      `Could not set git author: ${(res1.output || res2.output).trim().slice(0, 300)}`,
    );
  }
}

export async function hostGitBranchHead(
  hostPath: string,
  branch: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<string> {
  const run = requireLocalGit(hostGit);
  const res = await run(
    hostPath,
    ["rev-parse", "--verify", "-q", `refs/heads/${branch}`],
    { safeDirectories, timeoutMs: 10_000 },
  );
  const sha = res.output.trim();
  if (res.exitCode !== 0 || !/^[a-f0-9]{40}$/u.test(sha)) {
    throw new HostWorkspaceError(
      res.output.trim().slice(0, 300) || `There is no branch ${branch}.`,
    );
  }
  return sha;
}

export async function hostGitOutgoing(
  hostPath: string,
  branch: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<string> {
  const run = requireLocalGit(hostGit);
  await hostGitBranchHead(hostPath, branch, hostGit, safeDirectories);
  const baseRes = await run(
    hostPath,
    ["rev-parse", "--verify", "-q", "refs/remotes/origin/HEAD"],
    { safeDirectories, timeoutMs: 10_000 },
  );
  const base = baseRes.exitCode === 0 ? baseRes.output.trim() : "";
  const args = [
    "log",
    "--reverse",
    "--format=%h %s",
    `refs/heads/${branch}`,
    ...(base ? [`^${base}`] : []),
  ];
  const res = await run(hostPath, args, {
    maxOutputBytes: 64 * 1024,
    safeDirectories,
    timeoutMs: 15_000,
  });
  if (res.exitCode !== 0) {
    throw new HostWorkspaceError(res.output.trim().slice(0, 300));
  }
  const lines = res.output.trim().split(/\r?\n/u).filter(Boolean);
  return lines.slice(-50).join("\n");
}

const WARM_CHECKPOINT_INDEX_NAME = "teyrin-checkpoint-warm-index";
const WARM_CHECKPOINT_META_NAME = "teyrin-checkpoint-warm-index.meta";

interface WarmCheckpointMetaV1 {
  readonly commit: string;
  readonly headBranch: string;
  readonly headCommit: string;
  readonly ignoreMtimeMs: number;
}

async function gitIgnoreMtimeMs(hostPath: string): Promise<number> {
  try {
    const info = await stat(join(hostPath, ".gitignore"));
    return Math.trunc(info.mtimeMs);
  } catch {
    return -1;
  }
}

async function readWarmCheckpointMeta(
  gitDir: string,
): Promise<WarmCheckpointMetaV1 | undefined> {
  try {
    const raw = await readFile(join(gitDir, WARM_CHECKPOINT_META_NAME), "utf8");
    const parsed = JSON.parse(raw) as Partial<WarmCheckpointMetaV1>;
    if (
      typeof parsed.commit === "string" &&
      /^[0-9a-f]{40}$/iu.test(parsed.commit) &&
      typeof parsed.headCommit === "string" &&
      typeof parsed.headBranch === "string" &&
      typeof parsed.ignoreMtimeMs === "number"
    ) {
      return parsed as WarmCheckpointMetaV1;
    }
  } catch {
    // Missing or unreadable meta.
  }
  return undefined;
}

/**
 * Fast pre-step check for `#prepareDirectMutation`: when the warm checkpoint
 * index matches `expectedCommit` and Git reports zero modified/deleted tracked
 * files, zero untracked files, and an unchanged HEAD/branch, nothing changed
 * outside Teyrin since the last checkpoint so we can skip taking a full
 * pre-step snapshot.
 */
export async function hostGitHasChangesSinceCheckpoint(
  hostPath: string,
  expectedCommit: string | undefined,
  prevHeadCommit: string,
  prevHeadBranch: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<boolean> {
  if (!expectedCommit || !/^[0-9a-f]{40}$/iu.test(expectedCommit)) return true;
  try {
    const run = requireLocalGit(hostGit);
    const gitDir = await resolveGitDir(hostPath, hostGit, safeDirectories);
    const warmIndex = join(gitDir, WARM_CHECKPOINT_INDEX_NAME);
    const [indexStat, meta, currentIgnoreMtime] = await Promise.all([
      stat(warmIndex).catch(() => undefined),
      readWarmCheckpointMeta(gitDir),
      gitIgnoreMtimeMs(hostPath),
    ]);
    if (
      !indexStat?.isFile() ||
      !meta ||
      meta.commit !== expectedCommit ||
      meta.headCommit !== prevHeadCommit ||
      meta.headBranch !== prevHeadBranch ||
      meta.ignoreMtimeMs !== currentIgnoreMtime
    ) {
      return true;
    }
    const [headRes, branchRes, diffRes, untrackedRes] = await Promise.all([
      run(hostPath, ["rev-parse", "--verify", "-q", "HEAD"], {
        safeDirectories,
        timeoutMs: 10_000,
      }),
      run(hostPath, ["symbolic-ref", "--short", "HEAD"], {
        safeDirectories,
        timeoutMs: 10_000,
      }),
      run(hostPath, ["diff-files", "--quiet"], {
        indexFile: warmIndex,
        safeDirectories,
        timeoutMs: 10_000,
      }),
      run(
        hostPath,
        [
          "ls-files",
          "--others",
          "--exclude-standard",
          "--directory",
          "--no-empty-directory",
        ],
        {
          indexFile: warmIndex,
          safeDirectories,
          timeoutMs: 10_000,
        },
      ),
    ]);
    const headCommit =
      headRes.exitCode === 0 && /^[a-f0-9]{40}$/u.test(headRes.output.trim())
        ? headRes.output.trim()
        : "";
    const headBranch = branchRes.exitCode === 0 ? branchRes.output.trim() : "";
    if (headCommit !== prevHeadCommit || headBranch !== prevHeadBranch) {
      return true;
    }
    if (diffRes.exitCode !== 0) return true;
    if (untrackedRes.exitCode !== 0 || untrackedRes.output.trim().length > 0) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Records a checkpoint commit on `refs/teyrin/checkpoint` using a warm private
 * index inside `.git/teyrin-checkpoint-warm-index` so the owner's staging area
 * and commits are never touched while avoiding re-hashing thousands of
 * unchanged files on every edit.
 */
export async function hostGitCheckpoint(
  hostPath: string,
  label: string,
  prevHeadCommit: string,
  prevHeadBranch: string,
  baseCommit: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<
  | {
      readonly commit: string;
      readonly headBranch?: string;
      readonly headCommit?: string;
    }
  | undefined
> {
  const run = requireLocalGit(hostGit);
  const gitDir = await resolveGitDir(hostPath, hostGit, safeDirectories);
  const indexPath = join(gitDir, WARM_CHECKPOINT_INDEX_NAME);
  const metaPath = join(gitDir, WARM_CHECKPOINT_META_NAME);

  const [
    cpRefRes,
    headRes,
    branchRes,
    existingIndexStat,
    existingMeta,
    currentIgnoreMtime,
  ] = await Promise.all([
    run(hostPath, ["rev-parse", "--verify", "-q", CHECKPOINT_REF], {
      safeDirectories,
      timeoutMs: 10_000,
    }),
    run(hostPath, ["rev-parse", "--verify", "-q", "HEAD"], {
      safeDirectories,
      timeoutMs: 10_000,
    }),
    run(hostPath, ["symbolic-ref", "--short", "HEAD"], {
      safeDirectories,
      timeoutMs: 10_000,
    }),
    stat(indexPath).catch(() => undefined),
    readWarmCheckpointMeta(gitDir),
    gitIgnoreMtimeMs(hostPath),
  ]);

  const headCommit =
    headRes.exitCode === 0 && /^[a-f0-9]{40}$/u.test(headRes.output.trim())
      ? headRes.output.trim()
      : "";
  const headBranch = branchRes.exitCode === 0 ? branchRes.output.trim() : "";
  const parent =
    cpRefRes.exitCode === 0 && /^[a-f0-9]{40}$/u.test(cpRefRes.output.trim())
      ? cpRefRes.output.trim()
      : /^[a-f0-9]{40}$/u.test(baseCommit) && baseCommit !== NON_GIT_BASE_COMMIT
        ? baseCommit
        : headCommit;

  const canReuseWarmIndex =
    Boolean(existingIndexStat?.isFile()) &&
    existingMeta !== undefined &&
    existingMeta.commit === parent &&
    existingMeta.headCommit === headCommit &&
    existingMeta.headBranch === headBranch &&
    existingMeta.ignoreMtimeMs === currentIgnoreMtime;

  const buildTree = async (fresh: boolean): Promise<string | undefined> => {
    if (fresh) {
      await rm(indexPath, { force: true }).catch(() => undefined);
      await run(hostPath, ["read-tree", "HEAD"], {
        indexFile: indexPath,
        safeDirectories,
        timeoutMs: 15_000,
      });
    }
    const addRes = await run(hostPath, ["add", "-A"], {
      indexFile: indexPath,
      safeDirectories,
      timeoutMs: 30_000,
    });
    if (addRes.exitCode !== 0) return undefined;
    const treeRes = await run(hostPath, ["write-tree"], {
      indexFile: indexPath,
      safeDirectories,
      timeoutMs: 15_000,
    });
    const out = treeRes.output.trim();
    return treeRes.exitCode === 0 && /^[a-f0-9]{40}$/u.test(out)
      ? out
      : undefined;
  };

  let tree = await buildTree(!canReuseWarmIndex);
  if (!tree && canReuseWarmIndex) {
    // Fallback to a clean rebuild if the warm index was stale or corrupt.
    tree = await buildTree(true);
  }
  if (!tree) {
    await Promise.all([
      rm(indexPath, { force: true }).catch(() => undefined),
      rm(metaPath, { force: true }).catch(() => undefined),
    ]);
    return undefined;
  }

  const writeMeta = async (commitSha: string): Promise<void> => {
    if (!/^[a-f0-9]{40}$/u.test(commitSha)) return;
    await writeFile(
      metaPath,
      JSON.stringify({
        commit: commitSha,
        headBranch,
        headCommit,
        ignoreMtimeMs: currentIgnoreMtime,
      } satisfies WarmCheckpointMetaV1),
      "utf8",
    ).catch(() => undefined);
  };

  if (parent) {
    const parentTreeRes = await run(
      hostPath,
      ["rev-parse", `${parent}^{tree}`],
      {
        safeDirectories,
        timeoutMs: 10_000,
      },
    );
    if (
      parentTreeRes.exitCode === 0 &&
      parentTreeRes.output.trim() === tree &&
      headCommit === prevHeadCommit &&
      headBranch === prevHeadBranch
    ) {
      await writeMeta(parent);
      return undefined;
    }
  }

  const commitArgs = [
    "commit-tree",
    tree,
    ...(parent ? ["-p", parent] : []),
    "-m",
    label.slice(0, 200),
  ];
  const commitRes = await run(hostPath, commitArgs, {
    fallbackAuthor: DEFAULT_CHECKPOINT_AUTHOR,
    safeDirectories,
    timeoutMs: 15_000,
  });
  const commit = commitRes.output.trim();
  if (commitRes.exitCode !== 0 || !/^[a-f0-9]{40}$/u.test(commit)) {
    return undefined;
  }
  await run(hostPath, ["update-ref", CHECKPOINT_REF, commit], {
    safeDirectories,
    timeoutMs: 10_000,
  });
  await writeMeta(commit);
  return {
    commit,
    ...(headBranch ? { headBranch } : {}),
    ...(headCommit ? { headCommit } : {}),
  };
}

/**
 * Reverts a single file back to `baseCommit` on `hostPath` (handles modified,
 * added, deleted, and renamed files cleanly with symlink containment).
 */
export async function hostGitRevertFile(
  hostPath: string,
  filePath: string,
  baseCommit: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<string> {
  const run = requireLocalGit(hostGit);
  const clean = assertHostNotGitPath(assertHostRelativePath(filePath));
  const diffFiles = await hostGitParsedDiff(
    hostPath,
    baseCommit,
    hostGit,
    safeDirectories,
  );
  const matched = diffFiles.find(
    (item) =>
      item.displayPath === clean ||
      item.newPath === clean ||
      item.oldPath === clean,
  );
  const isRenamed =
    matched !== undefined &&
    matched.oldPath !== "/dev/null" &&
    matched.newPath !== "/dev/null" &&
    (matched.status === "renamed" || matched.oldPath !== matched.newPath);

  const restoreFromBase = async (rel: string): Promise<boolean> => {
    const existsInBase = await run(
      hostPath,
      ["cat-file", "-e", `${baseCommit}:${rel}`],
      { safeDirectories, timeoutMs: 10_000 },
    );
    if (existsInBase.exitCode !== 0) return false;
    const resolved = await resolveHostFilePath(hostPath, rel, {
      forWrite: true,
    });
    await mkdir(dirname(resolved.fullPath), { recursive: true });
    const co = await run(hostPath, ["checkout", baseCommit, "--", rel], {
      safeDirectories,
      timeoutMs: 15_000,
    });
    if (co.exitCode !== 0) {
      throw new HostWorkspaceError(
        `Could not revert ${clean}: ${co.output.trim().slice(0, 300)}`,
      );
    }
    return true;
  };

  const removeNewFile = async (rel: string): Promise<void> => {
    await run(
      hostPath,
      ["rm", "-rf", "--cached", "--ignore-unmatch", "-q", "--", rel],
      { safeDirectories, timeoutMs: 10_000 },
    );
    const resolved = await resolveHostFilePath(hostPath, rel, {
      forWrite: true,
    });
    await rm(resolved.fullPath, { force: true, recursive: true });
    await pruneEmptyHostSubdirs(resolved.realRoot, resolved.fullPath);
  };

  if (isRenamed) {
    const oldFile = assertHostNotGitPath(
      assertHostRelativePath(matched.oldPath),
    );
    const newFile = assertHostNotGitPath(
      assertHostRelativePath(matched.newPath),
    );
    await removeNewFile(newFile);
    await restoreFromBase(oldFile);
  } else {
    const target =
      matched && matched.status === "deleted" && matched.oldPath !== "/dev/null"
        ? assertHostNotGitPath(assertHostRelativePath(matched.oldPath))
        : clean;
    const restored = await restoreFromBase(target);
    if (!restored) {
      await removeNewFile(target);
    }
  }
  return `Reverted ${clean}.`;
}

/**
 * Reverts a single hunk of `filePath` on `hostPath` by building a single-hunk
 * reverse patch and applying it through `HostGit.applyPatchToHost(..., { reverse: true })`.
 */
export async function hostGitRevertHunk(
  hostPath: string,
  filePath: string,
  hunkIndex: number,
  baseCommit: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<string> {
  if (!hostGit.applyPatchToHost) {
    throw new HostWorkspaceError("Host git patch apply is not available.");
  }
  const clean = assertHostNotGitPath(assertHostRelativePath(filePath));
  if (!Number.isSafeInteger(hunkIndex) || hunkIndex < 0) {
    throw new HostWorkspaceError("Hunk index is invalid.");
  }
  const files = await hostGitParsedDiff(
    hostPath,
    baseCommit,
    hostGit,
    safeDirectories,
  );
  const entry = files.find(
    (item) =>
      item.displayPath === clean ||
      item.newPath === clean ||
      item.oldPath === clean,
  );
  if (!entry) throw new HostWorkspaceError(`No changes found for ${clean}.`);
  if (entry.status === "binary") {
    throw new HostWorkspaceError(
      `Cannot build a text hunk patch for binary file ${entry.displayPath}.`,
    );
  }
  if (hunkIndex >= entry.hunks.length) {
    throw new HostWorkspaceError(
      `Hunk index ${hunkIndex} is out of range for ${entry.displayPath} (${entry.hunks.length} hunk(s)).`,
    );
  }

  // For in-place modified text files (and multi-hunk renames), reverse the
  // single hunk directly against the containment-verified host file so Windows
  // CRLF/LF line endings and other hunks are preserved byte-for-byte without
  // `git apply` autocrlf/whitespace drift.
  if (
    (entry.status === "modified" ||
      (entry.status === "renamed" && entry.hunks.length > 1)) &&
    entry.newPath &&
    entry.newPath !== "/dev/null"
  ) {
    const resolved = await resolveHostFilePath(hostPath, entry.newPath, {
      forWrite: true,
    });
    try {
      const raw = await readFile(resolved.fullPath);
      if (
        raw.byteLength <= MAX_HOST_FILE_BYTES &&
        !raw.subarray(0, Math.min(raw.byteLength, 8_192)).includes(0)
      ) {
        const currentText = raw.toString("utf8");
        const reverted = reverseApplySingleHunkToText(
          currentText,
          entry.hunks[hunkIndex]!,
        );
        if (reverted !== undefined) {
          await atomicWriteFile(
            resolved.fullPath,
            Buffer.from(reverted, "utf8"),
            resolved.realRoot,
          );
          return `Reverted hunk ${hunkIndex + 1} in ${clean}.`;
        }
      }
    } catch {
      // Fall through to `git apply -R` below.
    }
  }

  if (entry.newPath && entry.newPath !== "/dev/null") {
    await resolveHostFilePath(hostPath, entry.newPath, { forWrite: true });
  }

  const usesCrlf = await detectHostFileCrlf(
    hostPath,
    entry.newPath,
    baseCommit,
    entry.oldPath,
    hostGit,
    safeDirectories,
  );

  let patch: string;
  try {
    patch = buildSingleHunkPatch(entry, hunkIndex, { crlf: usesCrlf });
  } catch (error) {
    throw new HostWorkspaceError(
      error instanceof Error ? error.message : "Could not build hunk patch.",
    );
  }

  try {
    await hostGit.applyPatchToHost(hostPath, Buffer.from(patch, "utf8"), {
      reverse: true,
      safeDirectories,
    });
  } catch (error) {
    throw new HostWorkspaceError(
      `Could not revert hunk in ${clean}: ${error instanceof Error ? error.message.slice(-600) : "apply failed"}`,
    );
  }
  return `Reverted hunk ${hunkIndex + 1} in ${clean}.`;
}

async function detectHostFileCrlf(
  hostPath: string,
  newPath: string,
  baseCommit: string,
  oldPath: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<boolean> {
  let sample = Buffer.alloc(0);
  if (newPath && newPath !== "/dev/null") {
    try {
      const resolved = await resolveHostFilePath(hostPath, newPath);
      const raw = await readFile(resolved.fullPath);
      sample = raw.subarray(0, 65_536);
    } catch {
      // File may have been deleted; check oldPath in baseCommit.
    }
  }
  if (
    sample.byteLength === 0 &&
    oldPath &&
    oldPath !== "/dev/null" &&
    hostGit.runLocalGit
  ) {
    const res = await hostGit.runLocalGit(
      hostPath,
      ["show", `${baseCommit}:${oldPath}`],
      { maxOutputBytes: 65_536, safeDirectories, timeoutMs: 10_000 },
    );
    if (res.exitCode === 0) sample = Buffer.from(res.output, "utf8");
  }
  const text = sample.toString("latin1");
  const crlf = countSubstring(text, "\r\n");
  const lf = countSubstring(text, "\n") - crlf;
  return crlf > 0 && crlf >= lf;
}

/** Computes a Git blob SHA-1 OID directly from raw bytes (fallback when git hash-object is unavailable). */
function gitBlobSha1(bytes: Buffer): string {
  return createHash("sha1")
    .update(`blob ${bytes.byteLength}\0`, "utf8")
    .update(bytes)
    .digest("hex");
}

/**
 * Computes the Git blob OID for a working-tree file using Git itself
 * (`git hash-object --path`), applying `.gitattributes`, `core.autocrlf`,
 * and `core.eol` identically to how `git add` hashes the file.
 */
async function gitHashObjectForPath(
  hostPath: string,
  rel: string,
  fullPath: string,
  run: NonNullable<HostLocalGitV1["runLocalGit"]>,
  dirs: readonly string[],
): Promise<string> {
  const hashed = await run(
    hostPath,
    ["hash-object", "--path", rel, "--", fullPath],
    {
      maxOutputBytes: 1_024,
      safeDirectories: dirs,
      timeoutMs: 10_000,
    },
  );
  const oid = hashed.output.trim().toLowerCase();
  if (hashed.exitCode === 0 && /^[0-9a-f]{40}$/u.test(oid)) {
    return oid;
  }
  return gitBlobSha1(await readFile(fullPath));
}

async function listCommitTreeOids(
  hostPath: string,
  commit: string,
  run: NonNullable<HostLocalGitV1["runLocalGit"]>,
  dirs: readonly string[],
): Promise<Map<string, { readonly mode: string; readonly oid: string }>> {
  const listed = await run(hostPath, ["ls-tree", "-r", "-z", commit], {
    maxOutputBytes: 8 * 1024 * 1024,
    safeDirectories: dirs,
    timeoutMs: 15_000,
  });
  if (listed.exitCode !== 0 || listed.truncated) {
    throw new HostWorkspaceError(
      `Undo aborted: could not inspect checkpoint tree ${commit.slice(0, 8)}.`,
    );
  }
  const map = new Map<
    string,
    { readonly mode: string; readonly oid: string }
  >();
  for (const record of listed.output.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(" ");
    const rel = record.slice(tab + 1);
    const mode = meta[0];
    const oid = meta[2];
    if (mode && oid && rel) {
      map.set(rel, { mode, oid });
    }
  }
  return map;
}

export interface HostGitUndoStepV1 {
  readonly commit: string;
  readonly preStepCommit?: string;
}

/**
 * Strictly guarded undo to a checkpoint or `baseCommit` on `hostPath`.
 * Computes the exact paths changed by the undone Teyrin steps (excluding
 * manual edits made outside Teyrin between steps), verifies current disk
 * bytes via `git hash-object --path` BEFORE touching HEAD/index/files, and
 * NEVER deletes unrelated manual work created outside Teyrin.
 */
const MAX_RAW_PRESTEP_BYTES = 10 * 1024 * 1024;

function rawPreStepPath(
  gitDir: string,
  preStepCommit: string,
  relPath: string,
): string {
  const key = createHash("sha256").update(relPath, "utf8").digest("hex");
  return join(gitDir, "teyrin-prestep-raw", preStepCommit, key);
}

function rawPreStepModePath(backupFile: string): string {
  return `${backupFile}.mode`;
}

async function listPreStepTreeEntriesForPaths(
  hostPath: string,
  preStepCommit: string,
  relPaths: readonly string[],
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<Map<string, { readonly mode: string; readonly oid: string }>> {
  const run = requireLocalGit(hostGit);
  const result = new Map<
    string,
    { readonly mode: string; readonly oid: string }
  >();
  const CHUNK = 100;
  for (let i = 0; i < relPaths.length; i += CHUNK) {
    const chunk = relPaths.slice(i, i + CHUNK);
    const res = await run(
      hostPath,
      ["ls-tree", "-r", "-z", preStepCommit, "--", ...chunk],
      { safeDirectories, timeoutMs: 10_000 },
    );
    if (res.exitCode !== 0 || !res.output) continue;
    for (const entry of res.output.split("\0")) {
      if (!entry) continue;
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      const header = entry.slice(0, tab).trim().split(/\s+/u);
      const path = entry.slice(tab + 1);
      if (header.length >= 3 && header[1] === "blob" && path) {
        result.set(path, { mode: header[0]!, oid: header[2]! });
      }
    }
  }
  return result;
}

/**
 * Captures the exact raw on-disk bytes (and POSIX mode) of `relPaths` right
 * before a Teyrin edit in a Git direct folder ONLY when:
 *   1. The path is tracked in `preStepCommit` (never `.gitignore`-ignored files
 *      such as `.env` secrets), AND
 *   2. The raw disk blob SHA-1 differs from Git's stored blob OID (e.g.
 *      `core.autocrlf` / `.gitattributes` normalized line endings).
 * Normal LF/binary files whose raw bytes match Git's stored blob take 0 bytes
 * on disk and rely on Git's own object store + executable mode bits.
 */
export async function saveHostGitRawPreStepBytes(
  hostPath: string,
  preStepCommit: string,
  relPaths: readonly string[],
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<void> {
  if (relPaths.length === 0 || !/^[0-9a-f]{40}$/iu.test(preStepCommit)) return;
  const uniquePaths = [
    ...new Set(
      relPaths
        .map((p) => p.replace(/\\/gu, "/").replace(/^\.\/+/u, ""))
        .filter((p) => p.length > 0),
    ),
  ];
  if (uniquePaths.length === 0) return;

  const treeEntries = await listPreStepTreeEntriesForPaths(
    hostPath,
    preStepCommit,
    uniquePaths,
    hostGit,
    safeDirectories,
  );
  if (treeEntries.size === 0) return;

  const gitDir = await resolveGitDir(hostPath, hostGit, safeDirectories);
  const run = requireLocalGit(hostGit);
  const [autocrlfRes, hasGitAttributes] = await Promise.all([
    run(hostPath, ["config", "--get", "core.autocrlf"], {
      safeDirectories,
      timeoutMs: 5_000,
    }),
    stat(join(hostPath, ".gitattributes"))
      .then((s) => s.isFile())
      .catch(() => false),
  ]);
  const maySmudgeOnCheckout =
    hasGitAttributes || autocrlfRes.output.trim().toLowerCase() === "true";

  const dir = join(gitDir, "teyrin-prestep-raw", preStepCommit);
  let createdDir = false;
  for (const [rel, entry] of treeEntries) {
    try {
      const resolved = await resolveHostFilePath(hostPath, rel);
      const info = await lstat(resolved.fullPath);
      if (
        info.isSymbolicLink() ||
        !info.isFile() ||
        info.size > MAX_RAW_PRESTEP_BYTES
      ) {
        continue;
      }
      const raw = await readFile(resolved.fullPath);
      // Skip saving raw copy when Git already holds the exact raw bytes AND
      // checkout-index will not smudge LF -> CRLF.
      const matchesGitBlob = gitBlobSha1(raw) === entry.oid;
      const isTextWithLf =
        maySmudgeOnCheckout && raw.includes(0x0a) && !raw.includes(0x00);
      if (matchesGitBlob && !isTextWithLf) {
        continue;
      }
      if (!createdDir) {
        await mkdir(dir, { recursive: true });
        createdDir = true;
      }
      const backupFile = rawPreStepPath(gitDir, preStepCommit, rel);
      await writeFile(backupFile, raw);
      if (process.platform !== "win32") {
        await writeFile(
          rawPreStepModePath(backupFile),
          (info.mode & 0o777).toString(8),
          "utf8",
        );
      }
    } catch {
      // Missing files need no raw backup.
    }
  }
}

/**
 * Removes `.git/teyrin-prestep-raw/<commit>` subdirectories not in
 * `keepCommits`, and removes `.git/teyrin-prestep-raw` itself if empty.
 */
export async function pruneHostGitRawPreStepBytes(
  hostPath: string,
  keepCommits: ReadonlySet<string>,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<void> {
  try {
    const gitDir = await resolveGitDir(hostPath, hostGit, safeDirectories);
    const rawRoot = join(gitDir, "teyrin-prestep-raw");
    const entries = await readdir(rawRoot).catch(() => [] as string[]);
    if (entries.length === 0) {
      await rm(rawRoot, { force: true, recursive: true }).catch(
        () => undefined,
      );
      return;
    }
    let remaining = 0;
    for (const name of entries) {
      if (keepCommits.has(name)) {
        remaining += 1;
        continue;
      }
      await rm(join(rawRoot, name), { force: true, recursive: true }).catch(
        () => undefined,
      );
    }
    if (remaining === 0) {
      await rm(rawRoot, { force: true, recursive: true }).catch(
        () => undefined,
      );
    }
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Removes all Teyrin-owned helper files under `.git` when a direct Git folder
 * is unlinked from Teyrin (raw pre-step copies + temporary checkpoint indexes).
 */
export async function cleanupHostGitTeyrinArtifacts(
  hostPath: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<void> {
  try {
    const gitDir = await resolveGitDir(hostPath, hostGit, safeDirectories);
    await Promise.all([
      rm(join(gitDir, "teyrin-prestep-raw"), {
        force: true,
        recursive: true,
      }).catch(() => undefined),
      rm(join(gitDir, WARM_CHECKPOINT_INDEX_NAME), { force: true }).catch(
        () => undefined,
      ),
      rm(join(gitDir, WARM_CHECKPOINT_META_NAME), { force: true }).catch(
        () => undefined,
      ),
      rm(join(gitDir, "teyrin-checkpoint-index"), { force: true }).catch(
        () => undefined,
      ),
    ]);
  } catch {
    // Best-effort cleanup.
  }
}

export async function hostGitUndoTo(
  hostPath: string,
  targetCommit: string,
  options: {
    readonly fromCommit?: string;
    readonly hostGit: HostLocalGitV1;
    readonly keepPreStepCommits?: ReadonlySet<string>;
    readonly safeDirectories: readonly string[];
    readonly targetHeadBranch?: string;
    readonly targetHeadCommit?: string;
    readonly undoneCommits?: readonly string[];
    readonly undoneSteps?: readonly HostGitUndoStepV1[];
  },
): Promise<void> {
  const run = requireLocalGit(options.hostGit);
  const dirs = options.safeDirectories;

  // 1. Pre-flight verification BEFORE touching anything on disk!
  const verifyTarget = await run(
    hostPath,
    ["cat-file", "-e", `${targetCommit}^{commit}`],
    { safeDirectories: dirs, timeoutMs: 10_000 },
  );
  if (verifyTarget.exitCode !== 0) {
    throw new HostWorkspaceError(
      `Undo aborted: checkpoint commit ${targetCommit.slice(0, 8)} is missing.`,
    );
  }
  if (options.targetHeadCommit) {
    const verifyHead = await run(
      hostPath,
      ["cat-file", "-e", `${options.targetHeadCommit}^{commit}`],
      { safeDirectories: dirs, timeoutMs: 10_000 },
    );
    if (verifyHead.exitCode !== 0) {
      throw new HostWorkspaceError(
        `Undo aborted: target HEAD commit ${options.targetHeadCommit.slice(0, 8)} is missing.`,
      );
    }
  }

  // Resolve the latest Teyrin checkpoint tree we are undoing from.
  let fromCommit = options.fromCommit;
  if (!fromCommit) {
    const refRes = await run(
      hostPath,
      ["rev-parse", "--verify", CHECKPOINT_REF],
      {
        safeDirectories: dirs,
        timeoutMs: 10_000,
      },
    );
    if (
      refRes.exitCode === 0 &&
      /^[0-9a-f]{40}$/iu.test(refRes.output.trim())
    ) {
      fromCommit = refRes.output.trim();
    }
  }
  if (fromCommit) {
    const verifyFrom = await run(
      hostPath,
      ["cat-file", "-e", `${fromCommit}^{commit}`],
      { safeDirectories: dirs, timeoutMs: 10_000 },
    );
    if (verifyFrom.exitCode !== 0) {
      throw new HostWorkspaceError(
        `Undo aborted: current checkpoint commit ${fromCommit.slice(0, 8)} is missing.`,
      );
    }
  }

  const headRev = await run(hostPath, ["rev-parse", "--verify", "HEAD"], {
    safeDirectories: dirs,
    timeoutMs: 10_000,
  });
  const currentHead =
    headRev.exitCode === 0 && /^[0-9a-f]{40}$/iu.test(headRev.output.trim())
      ? headRev.output.trim()
      : undefined;
  const branchRev = await run(
    hostPath,
    ["symbolic-ref", "--short", "-q", "HEAD"],
    {
      safeDirectories: dirs,
      timeoutMs: 10_000,
    },
  );
  const currentBranch =
    branchRev.exitCode === 0 ? branchRev.output.trim() || undefined : undefined;

  const treeCache = new Map<
    string,
    Map<string, { readonly mode: string; readonly oid: string }>
  >();
  const getTree = async (
    commitSha: string,
  ): Promise<Map<string, { readonly mode: string; readonly oid: string }>> => {
    const cached = treeCache.get(commitSha);
    if (cached) return cached;
    const loaded = await listCommitTreeOids(hostPath, commitSha, run, dirs);
    treeCache.set(commitSha, loaded);
    return loaded;
  };

  const targetTree = await getTree(targetCommit);
  const effectiveFrom = fromCommit ?? targetCommit;
  const fromTree = await getTree(effectiveFrom);

  // 2. Compute the exact set of paths touched by the Teyrin operations being undone.
  //    When per-step `preStepCommit` records exist, ONLY paths changed within
  //    `(step.preStepCommit .. step.commit)` are undone — manual edits made
  //    between steps are NEVER included or overwritten.
  const affectedPaths = new Set<string>();
  const expectedPostOid = new Map<string, string | null>();
  const restoreTarget = new Map<
    string,
    { readonly oid: string | null; readonly sourceCommit: string }
  >();

  const perStepUndo =
    (options.undoneSteps?.length ?? 0) > 0 &&
    options.undoneSteps!.every(
      (step) =>
        typeof step.preStepCommit === "string" &&
        /^[0-9a-f]{40}$/iu.test(step.preStepCommit),
    );

  if (perStepUndo) {
    const stepsNewestFirst = [...options.undoneSteps!].reverse();
    for (const step of stepsNewestFirst) {
      const preCommit = step.preStepCommit!;
      const verifyPre = await run(
        hostPath,
        ["cat-file", "-e", `${preCommit}^{commit}`],
        { safeDirectories: dirs, timeoutMs: 10_000 },
      );
      if (verifyPre.exitCode !== 0) {
        throw new HostWorkspaceError(
          `Undo aborted: pre-step snapshot ${preCommit.slice(0, 8)} is missing.`,
        );
      }
      const diffRes = await run(
        hostPath,
        ["diff-tree", "-r", "-z", "--name-only", preCommit, step.commit],
        {
          maxOutputBytes: 4 * 1024 * 1024,
          safeDirectories: dirs,
          timeoutMs: 15_000,
        },
      );
      if (diffRes.exitCode !== 0 || diffRes.truncated) {
        throw new HostWorkspaceError(
          `Undo aborted: could not determine changed paths for step ${step.commit.slice(0, 8)}.`,
        );
      }
      const stepPostTree = await getTree(step.commit);
      const stepPreTree = await getTree(preCommit);
      for (const rel of diffRes.output.split("\0").filter(Boolean)) {
        affectedPaths.add(rel);
        if (!expectedPostOid.has(rel)) {
          expectedPostOid.set(rel, stepPostTree.get(rel)?.oid ?? null);
        }
        restoreTarget.set(rel, {
          oid: stepPreTree.get(rel)?.oid ?? null,
          sourceCommit: preCommit,
        });
      }
    }
  } else {
    const compareCommits = new Set<string>();
    if (effectiveFrom !== targetCommit) compareCommits.add(effectiveFrom);
    for (const commit of options.undoneCommits ?? []) {
      if (commit && commit !== targetCommit) compareCommits.add(commit);
    }
    for (const commit of compareCommits) {
      const diffRes = await run(
        hostPath,
        ["diff-tree", "-r", "-z", "--name-only", targetCommit, commit],
        {
          maxOutputBytes: 4 * 1024 * 1024,
          safeDirectories: dirs,
          timeoutMs: 15_000,
        },
      );
      if (diffRes.exitCode !== 0 || diffRes.truncated) {
        throw new HostWorkspaceError(
          `Undo aborted: could not determine changed paths from ${commit.slice(0, 8)}.`,
        );
      }
      for (const rel of diffRes.output.split("\0").filter(Boolean)) {
        affectedPaths.add(rel);
        expectedPostOid.set(rel, fromTree.get(rel)?.oid ?? null);
        restoreTarget.set(rel, {
          oid: targetTree.get(rel)?.oid ?? null,
          sourceCommit: targetCommit,
        });
      }
    }
  }

  if (
    options.targetHeadCommit &&
    currentHead &&
    options.targetHeadCommit !== currentHead
  ) {
    const headDiff = await run(
      hostPath,
      [
        "diff-tree",
        "-r",
        "-z",
        "--name-only",
        options.targetHeadCommit,
        currentHead,
      ],
      {
        maxOutputBytes: 4 * 1024 * 1024,
        safeDirectories: dirs,
        timeoutMs: 15_000,
      },
    );
    if (headDiff.exitCode === 0 && !headDiff.truncated) {
      for (const rel of headDiff.output.split("\0").filter(Boolean)) {
        if (!affectedPaths.has(rel)) {
          affectedPaths.add(rel);
          expectedPostOid.set(rel, fromTree.get(rel)?.oid ?? null);
          restoreTarget.set(rel, {
            oid: targetTree.get(rel)?.oid ?? null,
            sourceCommit: targetCommit,
          });
        }
      }
    }
  }

  // 3. Verify current disk bytes and staged index against Teyrin's last state.
  //    Refuse BEFORE modifying anything if an affected path was edited outside Teyrin.
  const headTree = currentHead
    ? await getTree(currentHead)
    : new Map<string, { readonly mode: string; readonly oid: string }>();
  const stagedDiff = await run(
    hostPath,
    ["diff", "--cached", "-z", "--name-only"],
    {
      maxOutputBytes: 4 * 1024 * 1024,
      safeDirectories: dirs,
      timeoutMs: 15_000,
    },
  );
  const stagedPaths = new Set(
    stagedDiff.exitCode === 0 && !stagedDiff.truncated
      ? stagedDiff.output.split("\0").filter(Boolean)
      : [],
  );

  const conflicts: string[] = [];
  for (const rel of [...affectedPaths].sort()) {
    const fromOid = expectedPostOid.get(rel) ?? null;
    const targetOid = restoreTarget.get(rel)?.oid ?? null;
    const headOid = headTree.get(rel)?.oid ?? null;
    if (stagedPaths.has(rel)) {
      const stageEntry = await run(
        hostPath,
        ["ls-files", "--stage", "-z", "--", rel],
        {
          safeDirectories: dirs,
          timeoutMs: 10_000,
        },
      );
      const stageOid =
        stageEntry.output.split("\0")[0]?.split(/\s+/u)[1] ?? null;
      if (
        stageOid !== fromOid &&
        stageOid !== targetOid &&
        stageOid !== headOid
      ) {
        conflicts.push(`${rel} (staged changes)`);
        continue;
      }
    }
    let diskOid: string | null;
    try {
      const resolved = await resolveHostFilePath(hostPath, rel);
      const info = await lstat(resolved.fullPath);
      if (info.isSymbolicLink() || !info.isFile()) {
        conflicts.push(rel);
        continue;
      }
      diskOid = await gitHashObjectForPath(
        hostPath,
        rel,
        resolved.fullPath,
        run,
        dirs,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        diskOid = null;
      } else {
        conflicts.push(rel);
        continue;
      }
    }
    if (diskOid !== fromOid && diskOid !== targetOid) {
      conflicts.push(rel);
    }
  }

  if (conflicts.length > 0) {
    const preview = conflicts.slice(0, 5).join(", ");
    const more =
      conflicts.length > 5 ? ` and ${conflicts.length - 5} more` : "";
    throw new HostWorkspaceError(
      `Undo stopped because ${preview}${more} changed outside Teyrin since the last checkpoint. Review or back up those changes before undoing.`,
    );
  }

  // 4. Restore HEAD / branch safely without clobbering unrelated working-tree files.
  const headChanged =
    Boolean(
      options.targetHeadCommit && options.targetHeadCommit !== currentHead,
    ) ||
    Boolean(
      options.targetHeadBranch && options.targetHeadBranch !== currentBranch,
    );
  if (options.targetHeadCommit && headChanged) {
    if (options.targetHeadBranch) {
      const branchUpdate = await run(
        hostPath,
        [
          "update-ref",
          `refs/heads/${options.targetHeadBranch}`,
          options.targetHeadCommit,
        ],
        { safeDirectories: dirs, timeoutMs: 15_000 },
      );
      if (branchUpdate.exitCode !== 0) {
        throw new HostWorkspaceError(
          `Undo failed restoring branch ${options.targetHeadBranch}: ${branchUpdate.output.trim().slice(0, 300)}`,
        );
      }
      const sym = await run(
        hostPath,
        ["symbolic-ref", "HEAD", `refs/heads/${options.targetHeadBranch}`],
        { safeDirectories: dirs, timeoutMs: 15_000 },
      );
      if (sym.exitCode !== 0) {
        throw new HostWorkspaceError(
          `Undo failed switching branch ${options.targetHeadBranch}: ${sym.output.trim().slice(0, 300)}`,
        );
      }
    } else {
      const detach = await run(
        hostPath,
        ["update-ref", "--no-deref", "HEAD", options.targetHeadCommit],
        { safeDirectories: dirs, timeoutMs: 15_000 },
      );
      if (detach.exitCode !== 0) {
        throw new HostWorkspaceError(
          `Undo failed restoring HEAD: ${detach.output.trim().slice(0, 300)}`,
        );
      }
    }
    const CHUNK = 100;
    const sortedAffected = [...affectedPaths].sort();
    for (let i = 0; i < sortedAffected.length; i += CHUNK) {
      const chunk = sortedAffected.slice(i, i + CHUNK);
      const resetIdx = await run(
        hostPath,
        ["reset", "-q", options.targetHeadCommit, "--", ...chunk],
        { safeDirectories: dirs, timeoutMs: 15_000 },
      );
      if (resetIdx.exitCode !== 0) {
        throw new HostWorkspaceError(
          `Undo failed syncing Git index: ${resetIdx.output.trim().slice(0, 300)}`,
        );
      }
    }
  }

  // 5. Restore ONLY the affected paths from each path's pre-step snapshot (preserving manual work).
  const pathsBySourceCommit = new Map<string, string[]>();
  const pathsToDelete: string[] = [];
  for (const rel of affectedPaths) {
    const targetEntry = restoreTarget.get(rel);
    if (targetEntry && targetEntry.oid !== null) {
      const bucket = pathsBySourceCommit.get(targetEntry.sourceCommit) ?? [];
      bucket.push(rel);
      pathsBySourceCommit.set(targetEntry.sourceCommit, bucket);
    } else {
      pathsToDelete.push(rel);
    }
  }

  const gitDir = await resolveGitDir(hostPath, options.hostGit, dirs);
  const realRoot = await realpath(resolve(hostPath));

  for (const [sourceCommit, pathsToRestore] of pathsBySourceCommit) {
    const rawRestored = new Set<string>();
    const remainingForCheckout: string[] = [];
    const sourceTree = await getTree(sourceCommit);
    for (const rel of pathsToRestore) {
      const backupFile = rawPreStepPath(gitDir, sourceCommit, rel);
      try {
        const rawBytes = await readFile(backupFile);
        const resolved = await resolveHostFilePath(hostPath, rel, {
          forWrite: true,
        });
        await mkdir(dirname(resolved.fullPath), { recursive: true });
        await writeFile(resolved.fullPath, rawBytes);
        if (process.platform !== "win32") {
          const savedModeRaw = await readFile(
            rawPreStepModePath(backupFile),
            "utf8",
          ).catch(() => undefined);
          const parsedMode =
            savedModeRaw !== undefined
              ? Number.parseInt(savedModeRaw.trim(), 8)
              : Number.NaN;
          if (Number.isFinite(parsedMode) && parsedMode > 0) {
            await chmod(resolved.fullPath, parsedMode).catch(() => undefined);
          } else if (sourceTree.get(rel)?.mode === "100755") {
            await chmod(resolved.fullPath, 0o755).catch(() => undefined);
          }
        }
        rawRestored.add(rel);
      } catch {
        remainingForCheckout.push(rel);
      }
    }
    if (remainingForCheckout.length === 0) continue;
    await withTempIndexFile(gitDir, "teyrin-restore-index", async (idx) => {
      const readTree = await run(hostPath, ["read-tree", sourceCommit], {
        indexFile: idx,
        safeDirectories: dirs,
        timeoutMs: 15_000,
      });
      if (readTree.exitCode !== 0) {
        throw new HostWorkspaceError(
          `Undo failed reading checkpoint tree: ${readTree.output.trim().slice(0, 300)}`,
        );
      }
      const CHUNK = 100;
      for (let i = 0; i < remainingForCheckout.length; i += CHUNK) {
        const chunk = remainingForCheckout.slice(i, i + CHUNK);
        const checkoutIdx = await run(
          hostPath,
          ["checkout-index", "-f", "--", ...chunk],
          {
            indexFile: idx,
            safeDirectories: dirs,
            timeoutMs: 30_000,
          },
        );
        if (checkoutIdx.exitCode !== 0) {
          throw new HostWorkspaceError(
            `Undo failed restoring files: ${checkoutIdx.output.trim().slice(0, 300)}`,
          );
        }
      }
    });
  }

  for (const rel of pathsToDelete) {
    try {
      const resolved = await resolveHostFilePath(hostPath, rel, {
        forWrite: true,
      });
      await rm(resolved.fullPath, { force: true });
      await pruneEmptyHostSubdirs(realRoot, resolved.fullPath);
    } catch {
      // Never escape root or delete .git / symlinks.
    }
  }

  await run(hostPath, ["update-ref", CHECKPOINT_REF, targetCommit], {
    safeDirectories: dirs,
    timeoutMs: 10_000,
  });
  // Invalidate warm checkpoint index after undo so the next checkpoint starts clean.
  await Promise.all([
    rm(join(gitDir, WARM_CHECKPOINT_INDEX_NAME), { force: true }).catch(
      () => undefined,
    ),
    rm(join(gitDir, WARM_CHECKPOINT_META_NAME), { force: true }).catch(
      () => undefined,
    ),
  ]);

  // Remove raw pre-step backups for undone steps that are no longer referenced
  // by any retained checkpoint.
  const keepSet = options.keepPreStepCommits;
  if (keepSet) {
    await pruneHostGitRawPreStepBytes(hostPath, keepSet, options.hostGit, dirs);
  } else {
    const toRemove = new Set<string>();
    for (const step of options.undoneSteps ?? []) {
      if (step.preStepCommit) toRemove.add(step.preStepCommit);
      toRemove.add(step.commit);
    }
    for (const commit of options.undoneCommits ?? []) {
      toRemove.add(commit);
    }
    const rawRoot = join(gitDir, "teyrin-prestep-raw");
    for (const commit of toRemove) {
      await rm(join(rawRoot, commit), { force: true, recursive: true }).catch(
        () => undefined,
      );
    }
    const leftover = await readdir(rawRoot).catch(() => [] as string[]);
    if (leftover.length === 0) {
      await rm(rawRoot, { force: true, recursive: true }).catch(
        () => undefined,
      );
    }
  }
}

export async function hostGitProbeHead(
  hostPath: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<HostGitHeadProbeV1> {
  const run = requireLocalGit(hostGit);
  const [branchRes, headRes, originHeadRes] = await Promise.all([
    run(hostPath, ["symbolic-ref", "--short", "HEAD"], {
      safeDirectories,
      timeoutMs: 10_000,
    }),
    run(hostPath, ["rev-parse", "--verify", "-q", "HEAD"], {
      safeDirectories,
      timeoutMs: 10_000,
    }),
    run(
      hostPath,
      ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"],
      { safeDirectories, timeoutMs: 10_000 },
    ),
  ]);
  const headVal = headRes.exitCode === 0 ? headRes.output.trim() : "";
  return {
    currentBranch: branchRes.exitCode === 0 ? branchRes.output.trim() : "",
    headSha: /^[a-f0-9]{40}$/u.test(headVal) ? headVal : "",
    localOriginHead:
      originHeadRes.exitCode === 0
        ? originHeadRes.output.trim().replace(/^origin\//u, "")
        : "",
  };
}

export async function hostGitCompareRemote(
  hostPath: string,
  input: {
    readonly currentBranch: string;
    readonly defaultBranch?: string;
    readonly remoteBranchSha?: string;
    readonly remoteDefaultSha?: string;
  },
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<{
  readonly branchAhead?: number;
  readonly branchBehind?: number;
  readonly defaultBehindCount?: number;
  readonly defaultUnfetched: boolean;
  readonly remoteKnown: boolean;
  readonly trackAhead?: number;
}> {
  const run = requireLocalGit(hostGit);
  let remoteKnown = false;
  let branchBehind: number | undefined;
  let branchAhead: number | undefined;
  let trackAhead: number | undefined;
  let defaultBehindCount: number | undefined;
  let defaultUnfetched = false;

  if (input.remoteBranchSha && /^[a-f0-9]{40}$/u.test(input.remoteBranchSha)) {
    const known = await run(
      hostPath,
      ["cat-file", "-e", `${input.remoteBranchSha}^{commit}`],
      { safeDirectories, timeoutMs: 10_000 },
    );
    if (known.exitCode === 0) {
      remoteKnown = true;
      const counts = await run(
        hostPath,
        [
          "rev-list",
          "--left-right",
          "--count",
          `${input.remoteBranchSha}...HEAD`,
        ],
        { safeDirectories, timeoutMs: 10_000 },
      );
      const [b, a] = counts.output.trim().split(/\s+/u);
      const bn = Number(b);
      const an = Number(a);
      if (Number.isSafeInteger(bn) && bn >= 0) branchBehind = bn;
      if (Number.isSafeInteger(an) && an >= 0) branchAhead = an;
    } else if (input.currentBranch) {
      const track = await run(
        hostPath,
        [
          "rev-parse",
          "--verify",
          "-q",
          `refs/remotes/origin/${input.currentBranch}`,
        ],
        { safeDirectories, timeoutMs: 10_000 },
      );
      const localTrack = track.exitCode === 0 ? track.output.trim() : "";
      if (localTrack) {
        const tcounts = await run(
          hostPath,
          ["rev-list", "--left-right", "--count", `${localTrack}...HEAD`],
          { safeDirectories, timeoutMs: 10_000 },
        );
        const [, a] = tcounts.output.trim().split(/\s+/u);
        const an = Number(a);
        if (Number.isSafeInteger(an) && an >= 0) trackAhead = an;
      }
    }
  } else if (
    input.defaultBranch &&
    input.remoteDefaultSha &&
    /^[a-f0-9]{40}$/u.test(input.remoteDefaultSha)
  ) {
    const remoteRef = await run(
      hostPath,
      [
        "rev-parse",
        "--verify",
        "-q",
        `refs/remotes/origin/${input.defaultBranch}`,
      ],
      { safeDirectories, timeoutMs: 10_000 },
    );
    let localDef = remoteRef.exitCode === 0 ? remoteRef.output.trim() : "";
    if (!localDef) {
      const localRef = await run(
        hostPath,
        ["rev-parse", "--verify", "-q", `refs/heads/${input.defaultBranch}`],
        { safeDirectories, timeoutMs: 10_000 },
      );
      localDef = localRef.exitCode === 0 ? localRef.output.trim() : "";
    }
    if (localDef === input.remoteDefaultSha) {
      defaultBehindCount = 0;
    } else {
      const known = await run(
        hostPath,
        ["cat-file", "-e", `${input.remoteDefaultSha}^{commit}`],
        { safeDirectories, timeoutMs: 10_000 },
      );
      if (known.exitCode === 0) {
        const baseRef = localDef || "HEAD";
        const cnt = await run(
          hostPath,
          ["rev-list", "--count", `${baseRef}..${input.remoteDefaultSha}`],
          { safeDirectories, timeoutMs: 10_000 },
        );
        const dn = Number(cnt.output.trim());
        if (Number.isSafeInteger(dn) && dn >= 0) defaultBehindCount = dn;
      } else {
        defaultUnfetched = true;
      }
    }
  }

  return {
    ...(branchAhead !== undefined ? { branchAhead } : {}),
    ...(branchBehind !== undefined ? { branchBehind } : {}),
    ...(defaultBehindCount !== undefined ? { defaultBehindCount } : {}),
    defaultUnfetched,
    remoteKnown,
    ...(trackAhead !== undefined ? { trackAhead } : {}),
  };
}

export async function hostGitImportFetchBundle(
  hostPath: string,
  bundle: Buffer,
  refspec: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<void> {
  const run = requireLocalGit(hostGit);
  const scratch = await mkdtemp(join(tmpdir(), "teyrin-fetch-"));
  const bundlePath = join(scratch, "fetched.bundle");
  try {
    await writeFile(bundlePath, bundle);
    const res = await run(hostPath, ["fetch", "--quiet", bundlePath, refspec], {
      safeDirectories,
      timeoutMs: 3 * 60_000,
    });
    if (res.exitCode !== 0) {
      throw new HostWorkspaceError(
        `Could not import fetched refs: ${res.output.trim().slice(0, 300)}`,
      );
    }
  } finally {
    await rm(scratch, { force: true, recursive: true }).catch(() => undefined);
  }
}

export async function hostGitFastForwardPull(
  hostPath: string,
  targetBranch: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<string> {
  const run = requireLocalGit(hostGit);
  const res = await run(
    hostPath,
    ["merge", "--ff-only", "--", `refs/remotes/origin/${targetBranch}`],
    { safeDirectories, timeoutMs: 60_000 },
  );
  if (res.exitCode !== 0) {
    throw new HostWorkspaceError(
      `Could not fast-forward ${targetBranch} from origin/${targetBranch} (the local branch may have diverged or have uncommitted changes). Reconcile or commit/undo local changes before pulling:\n${res.output.trim().slice(-600)}`,
    );
  }
  return res.output.trim() || `Pulled ${targetBranch}.`;
}

export async function hostGitCreatePushBundle(
  hostPath: string,
  branch: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
  expectedHeadCommit?: string,
): Promise<{ readonly basis?: string; readonly bundle: Buffer }> {
  const run = requireLocalGit(hostGit);
  const ref = `refs/heads/${branch}`;
  const headRes = await run(hostPath, ["rev-parse", "--verify", "-q", ref], {
    safeDirectories,
    timeoutMs: 10_000,
  });
  const headSha = headRes.output.trim();
  if (headRes.exitCode !== 0 || !/^[a-f0-9]{40}$/u.test(headSha)) {
    throw new HostWorkspaceError(
      `There is no branch ${branch}; create it with git.commit first.`,
    );
  }
  if (expectedHeadCommit && headSha !== expectedHeadCommit) {
    throw new HostWorkspaceError(
      `Branch ${branch} moved from ${expectedHeadCommit} to ${headSha} after approval.`,
    );
  }
  const baseRes = await run(
    hostPath,
    ["rev-parse", "--verify", "-q", "refs/remotes/origin/HEAD"],
    { safeDirectories, timeoutMs: 10_000 },
  );
  const base = baseRes.exitCode === 0 ? baseRes.output.trim() : "";
  let basis = "";
  if (base) {
    const mbRes = await run(hostPath, ["merge-base", ref, base], {
      safeDirectories,
      timeoutMs: 10_000,
    });
    if (mbRes.exitCode === 0) basis = mbRes.output.trim();
  }
  if (basis && basis === headSha) {
    throw new HostWorkspaceError("Nothing new to push: commit first.");
  }

  const scratch = await mkdtemp(join(tmpdir(), "teyrin-push-"));
  const bundlePath = join(scratch, "push.bundle");
  try {
    const bundleArgs = basis
      ? ["bundle", "create", bundlePath, ref, `^${basis}`]
      : ["bundle", "create", bundlePath, ref];
    const bRes = await run(hostPath, bundleArgs, {
      safeDirectories,
      timeoutMs: 2 * 60_000,
    });
    if (bRes.exitCode !== 0) {
      throw new HostWorkspaceError(
        bRes.output.trim().slice(0, 300) || "The branch could not be packed.",
      );
    }
    if (expectedHeadCommit) {
      const listRes = await run(
        hostPath,
        ["bundle", "list-heads", bundlePath, ref],
        { safeDirectories, timeoutMs: 10_000 },
      );
      const packedSha = listRes.output.trim().split(/\s+/u)[0] ?? "";
      if (packedSha !== expectedHeadCommit) {
        throw new HostWorkspaceError(
          `Branch ${branch} changed during push packaging.`,
        );
      }
    }
    const bundle = await readFile(bundlePath);
    return { ...(basis ? { basis } : {}), bundle };
  } finally {
    await rm(scratch, { force: true, recursive: true }).catch(() => undefined);
  }
}

export async function hostGitUpdateRemoteRef(
  hostPath: string,
  branch: string,
  hostGit: HostLocalGitV1,
  safeDirectories: readonly string[],
): Promise<void> {
  const run = requireLocalGit(hostGit);
  await run(
    hostPath,
    ["update-ref", `refs/remotes/origin/${branch}`, `refs/heads/${branch}`],
    { safeDirectories, timeoutMs: 10_000 },
  );
}

// ---------------------------------------------------------------------------
// Lightweight baseline & checkpoint tracker for plain (non-git) direct folders
// (NEVER runs `git init` inside the user's folder!)
// ---------------------------------------------------------------------------

interface PersistedNonGitStateV1 {
  readonly baseline: Record<string, string | null>;
  readonly lastRecorded: Record<string, string | null>;
  readonly schemaVersion: 1;
  readonly snapshotOrder: readonly string[];
  readonly snapshots: Record<string, Record<string, string | null>>;
  readonly stepDeltas?: Record<
    string,
    {
      readonly post: Record<string, string | null>;
      readonly pre: Record<string, string | null>;
    }
  >;
}

const MAX_NON_GIT_SNAPSHOT_BYTES = 50 * 1024 * 1024;

export class NonGitHostTracker {
  /** Original pre-Teyrin bytes per relative path (`null` = did not exist). */
  readonly #baseline = new Map<string, Buffer | null>();
  /** Most recent Teyrin-recorded bytes per path, used to detect external edits. */
  readonly #lastRecorded = new Map<string, Buffer | null>();
  /** Snapshot state per synthetic 40-hex commit id. */
  readonly #snapshots = new Map<string, Map<string, Buffer | null>>();
  /** Per-step pre/post byte deltas for ONLY the paths touched by each Teyrin step. */
  readonly #stepDeltas = new Map<
    string,
    {
      readonly post: Map<string, Buffer | null>;
      readonly pre: Map<string, Buffer | null>;
    }
  >();
  /** Pre-mutation bytes for the in-flight Teyrin step (cleared on checkpoint). */
  readonly #pendingPreStep = new Map<string, Buffer | null>();
  /** Insertion order of snapshots for bounded eviction. */
  readonly #snapshotOrder: string[] = [];
  readonly #storageDir: string | undefined;
  readonly #maxSnapshotBytes: number;
  #loaded = false;

  public constructor(
    private readonly hostPath: string,
    options: {
      readonly maxSnapshotBytes?: number;
      readonly storageDir?: string;
    } = {},
  ) {
    this.#storageDir = options.storageDir;
    this.#maxSnapshotBytes =
      options.maxSnapshotBytes ?? MAX_NON_GIT_SNAPSHOT_BYTES;
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    if (!this.#storageDir) return;
    const stateFile = join(this.#storageDir, "state.json");
    let raw: string;
    try {
      raw = await readFile(stateFile, "utf8");
    } catch {
      return;
    }
    let parsed: PersistedNonGitStateV1;
    try {
      parsed = JSON.parse(raw) as PersistedNonGitStateV1;
    } catch {
      return;
    }
    if (!parsed || parsed.schemaVersion !== 1) return;
    const blobsDir = join(this.#storageDir, "blobs");
    const blobCache = new Map<string, Buffer>();
    const readBlob = async (hash: string | null): Promise<Buffer | null> => {
      if (hash === null) return null;
      if (!/^[0-9a-f]{64}$/u.test(hash)) return null;
      const cached = blobCache.get(hash);
      if (cached) return cached;
      const bytes = await readFile(join(blobsDir, hash));
      const actualHash = createHash("sha256").update(bytes).digest("hex");
      if (actualHash !== hash) {
        throw new HostWorkspaceError(
          `Stored Undo snapshot blob ${hash.slice(0, 12)} failed integrity verification.`,
        );
      }
      blobCache.set(hash, bytes);
      return bytes;
    };
    const loadMap = async (
      entries: Record<string, string | null> | undefined,
    ): Promise<Map<string, Buffer | null> | undefined> => {
      const out = new Map<string, Buffer | null>();
      if (!entries || typeof entries !== "object") return out;
      for (const [rel, hash] of Object.entries(entries)) {
        try {
          out.set(rel, await readBlob(hash));
        } catch {
          return undefined;
        }
      }
      return out;
    };
    const baseline = await loadMap(parsed.baseline);
    if (!baseline) return;
    const lastRecorded = (await loadMap(parsed.lastRecorded)) ?? new Map();
    for (const [k, v] of baseline) this.#baseline.set(k, v);
    for (const [k, v] of lastRecorded) this.#lastRecorded.set(k, v);
    const order = Array.isArray(parsed.snapshotOrder)
      ? parsed.snapshotOrder
      : Object.keys(parsed.snapshots ?? {});
    for (const commit of order) {
      const snap = await loadMap(parsed.snapshots?.[commit]);
      if (snap) {
        this.#snapshots.set(commit, snap);
        this.#snapshotOrder.push(commit);
      }
      const rawDelta = parsed.stepDeltas?.[commit];
      if (rawDelta) {
        const pre = await loadMap(rawDelta.pre);
        const post = await loadMap(rawDelta.post);
        if (pre && post) {
          this.#stepDeltas.set(commit, { post, pre });
        }
      }
    }
  }

  async #persist(): Promise<void> {
    if (!this.#storageDir) return;
    const blobsDir = join(this.#storageDir, "blobs");
    await mkdir(blobsDir, { mode: 0o700, recursive: true });
    await chmod(this.#storageDir, 0o700);
    await chmod(blobsDir, 0o700);
    const blobBytes = new Map<string, Buffer>();
    const encodeMap = (
      map: Map<string, Buffer | null>,
    ): Record<string, string | null> => {
      const out: Record<string, string | null> = {};
      for (const [rel, buf] of map) {
        if (buf === null) {
          out[rel] = null;
        } else {
          const hash = createHash("sha256").update(buf).digest("hex");
          blobBytes.set(hash, buf);
          out[rel] = hash;
        }
      }
      return out;
    };

    const computeTotalBytes = (): number => {
      const seen = new Set<string>();
      let total = 0;
      const addMap = (m: Map<string, Buffer | null>) => {
        for (const buf of m.values()) {
          if (buf === null) continue;
          const hash = createHash("sha256").update(buf).digest("hex");
          if (seen.has(hash)) continue;
          seen.add(hash);
          total += buf.byteLength;
        }
      };
      addMap(this.#baseline);
      addMap(this.#lastRecorded);
      for (const snap of this.#snapshots.values()) addMap(snap);
      return total;
    };

    // Bounded retention: prune oldest intermediate snapshots if over budget,
    // preserving the baseline and the newest snapshot.
    while (
      this.#snapshotOrder.length > 1 &&
      computeTotalBytes() > this.#maxSnapshotBytes
    ) {
      const oldest = this.#snapshotOrder.shift();
      if (oldest) {
        this.#snapshots.delete(oldest);
        this.#stepDeltas.delete(oldest);
      }
    }

    const baselineEnc = encodeMap(this.#baseline);
    const lastRecordedEnc = encodeMap(this.#lastRecorded);
    const snapshotsEnc: Record<string, Record<string, string | null>> = {};
    const stepDeltasEnc: Record<
      string,
      {
        readonly post: Record<string, string | null>;
        readonly pre: Record<string, string | null>;
      }
    > = {};
    for (const commit of this.#snapshotOrder) {
      const snap = this.#snapshots.get(commit);
      if (snap) snapshotsEnc[commit] = encodeMap(snap);
      const delta = this.#stepDeltas.get(commit);
      if (delta) {
        stepDeltasEnc[commit] = {
          post: encodeMap(delta.post),
          pre: encodeMap(delta.pre),
        };
      }
    }

    for (const [hash, buf] of blobBytes) {
      const blobPath = join(blobsDir, hash);
      try {
        await lstat(blobPath);
      } catch {
        const tmp = `${blobPath}.${randomBytes(4).toString("hex")}.tmp`;
        await writeFile(tmp, buf, { mode: 0o600 });
        await rename(tmp, blobPath);
      }
    }

    const state: PersistedNonGitStateV1 = {
      baseline: baselineEnc,
      lastRecorded: lastRecordedEnc,
      schemaVersion: 1,
      snapshotOrder: [...this.#snapshotOrder],
      snapshots: snapshotsEnc,
      ...(Object.keys(stepDeltasEnc).length > 0
        ? { stepDeltas: stepDeltasEnc }
        : {}),
    };
    const statePath = join(this.#storageDir, "state.json");
    const tmpState = `${statePath}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmpState, JSON.stringify(state), { mode: 0o600 });
    await rename(tmpState, statePath);

    // Garbage-collect unreferenced blobs.
    try {
      const files = await readdir(blobsDir);
      for (const name of files) {
        if (!blobBytes.has(name) && !name.endsWith(".tmp")) {
          await rm(join(blobsDir, name), { force: true });
        }
      }
    } catch {
      // Ignore cleanup errors.
    }
  }

  /** Reads a host file strictly, distinguishing ENOENT (null) from unreadable files. */
  async #readStrictHostFile(rel: string): Promise<Buffer | null> {
    const { fullPath } = await resolveHostFilePath(this.hostPath, rel);
    try {
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) {
        throw new HostWorkspaceError(
          `Refusing to track or restore symbolic link at "${rel}".`,
        );
      }
      if (!info.isFile()) {
        throw new HostWorkspaceError(
          `Expected a regular file at "${rel}", found a non-file entry.`,
        );
      }
      return await readFile(fullPath);
    } catch (error) {
      if (error instanceof HostWorkspaceError) throw error;
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw new HostWorkspaceError(
        `Could not read "${rel}" to record Undo baseline: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Records pre-edit bytes for `relPaths` before a Teyrin mutation (both first-time baseline and per-step pre-state). */
  async recordBeforeMutation(relPaths: readonly string[]): Promise<void> {
    await this.#ensureLoaded();
    let changed = false;
    for (const raw of relPaths) {
      const rel = assertHostNotGitPath(assertHostRelativePath(raw));
      const { fullPath } = await resolveHostFilePath(this.hostPath, rel);
      try {
        const info = await lstat(fullPath);
        if (info.isSymbolicLink()) {
          throw new HostWorkspaceError(
            `Refusing to record Undo baseline for symbolic link "${rel}".`,
          );
        }
        if (info.isFile()) {
          const bytes = await readFile(fullPath);
          if (!this.#pendingPreStep.has(rel)) {
            this.#pendingPreStep.set(rel, bytes);
          }
          if (!this.#baseline.has(rel)) {
            this.#baseline.set(rel, bytes);
            this.#lastRecorded.set(rel, bytes);
            changed = true;
          }
        } else if (info.isDirectory()) {
          await this.#recordDirectoryBaseline(rel);
          changed = true;
        } else {
          throw new HostWorkspaceError(
            `Refusing to record Undo baseline for special file "${rel}".`,
          );
        }
      } catch (error) {
        if (error instanceof HostWorkspaceError) throw error;
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          if (!this.#pendingPreStep.has(rel)) {
            this.#pendingPreStep.set(rel, null);
          }
          if (!this.#baseline.has(rel)) {
            this.#baseline.set(rel, null);
            this.#lastRecorded.set(rel, null);
            changed = true;
          }
        } else {
          throw new HostWorkspaceError(
            `Could not read "${rel}" before editing: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    if (changed) await this.#persist();
  }

  async #recordDirectoryBaseline(dirRel: string): Promise<void> {
    const { files, realRoot } = await walkHostFiles(this.hostPath, dirRel);
    for (const fileRel of files) {
      const bytes = await readFile(join(realRoot, fileRel));
      if (!this.#pendingPreStep.has(fileRel)) {
        this.#pendingPreStep.set(fileRel, bytes);
      }
      if (this.#baseline.has(fileRel)) continue;
      this.#baseline.set(fileRel, bytes);
      this.#lastRecorded.set(fileRel, bytes);
    }
  }

  async #captureCurrentState(): Promise<Map<string, Buffer | null>> {
    const state = new Map<string, Buffer | null>();
    for (const rel of this.#baseline.keys()) {
      try {
        const { fullPath } = await resolveHostFilePath(this.hostPath, rel);
        const info = await lstat(fullPath);
        state.set(
          rel,
          info.isFile() && !info.isSymbolicLink()
            ? await readFile(fullPath)
            : null,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          state.set(rel, null);
        } else {
          throw new HostWorkspaceError(
            `Could not read "${rel}" while capturing checkpoint: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    return state;
  }

  async checkpoint(label: string): Promise<string | undefined> {
    await this.#ensureLoaded();
    const touched = [...this.#pendingPreStep.keys()];
    const hasTouched = touched.length > 0;
    const preMap = new Map<string, Buffer | null>();
    const postMap = new Map<string, Buffer | null>();
    const prevCommit = this.#snapshotOrder.at(-1);
    const snapshot = new Map<string, Buffer | null>(
      prevCommit
        ? (this.#snapshots.get(prevCommit) ?? this.#baseline)
        : this.#baseline,
    );

    if (hasTouched) {
      for (const rel of touched) {
        preMap.set(rel, this.#pendingPreStep.get(rel) ?? null);
        const nowBytes = await this.#readStrictHostFile(rel);
        postMap.set(rel, nowBytes);
        snapshot.set(rel, nowBytes);
        this.#lastRecorded.set(rel, nowBytes);
      }
      this.#pendingPreStep.clear();
    } else {
      const current = await this.#captureCurrentState();
      for (const [rel, buf] of current) {
        snapshot.set(rel, buf);
        this.#lastRecorded.set(rel, buf);
      }
    }

    const hash = createHash("sha256");
    hash.update(label, "utf8");
    for (const rel of [...snapshot.keys()].sort()) {
      hash.update(`\0${rel}\0`);
      const buf = snapshot.get(rel);
      hash.update(buf ? buf : "<deleted>");
    }
    const commit = hash.digest("hex").slice(0, 40);
    this.#snapshots.set(commit, snapshot);
    if (hasTouched) {
      this.#stepDeltas.set(commit, { post: postMap, pre: preMap });
    }
    const existingIdx = this.#snapshotOrder.indexOf(commit);
    if (existingIdx >= 0) this.#snapshotOrder.splice(existingIdx, 1);
    this.#snapshotOrder.push(commit);
    await this.#persist();
    return commit;
  }

  async status(): Promise<string> {
    await this.#ensureLoaded();
    const current = await this.#captureCurrentState();
    const lines: string[] = [];
    for (const rel of [...this.#baseline.keys()].sort()) {
      const orig = this.#baseline.get(rel) ?? null;
      const now = current.get(rel) ?? null;
      if (buffersEqual(orig, now)) continue;
      if (orig === null && now !== null) lines.push(`?? ${rel}`);
      else if (orig !== null && now === null) lines.push(` D ${rel}`);
      else lines.push(` M ${rel}`);
    }
    return lines.length > 0
      ? lines.join("\n")
      : "## direct-folder (no git repository)";
  }

  async diff(fromCommit?: string): Promise<string> {
    await this.#ensureLoaded();
    const base =
      fromCommit && fromCommit !== NON_GIT_BASE_COMMIT
        ? (this.#snapshots.get(fromCommit) ?? this.#baseline)
        : this.#baseline;
    const current = await this.#captureCurrentState();
    const blocks: string[] = [];
    for (const rel of [...this.#baseline.keys()].sort()) {
      // A path first touched AFTER `fromCommit` still had its original baseline at `fromCommit`.
      const before = base.has(rel)
        ? base.get(rel)!
        : (this.#baseline.get(rel) ?? null);
      const after = current.get(rel) ?? null;
      if (buffersEqual(before, after)) continue;
      blocks.push(buildSimpleUnifiedDiff(rel, before, after));
    }
    return blocks.join("");
  }

  async parsedDiff(fromCommit?: string): Promise<ParsedDiffFileV1[]> {
    return parseUnifiedDiff(await this.diff(fromCommit));
  }

  async revertFile(relPath: string): Promise<string> {
    await this.#ensureLoaded();
    const clean = assertHostNotGitPath(assertHostRelativePath(relPath));
    if (!this.#baseline.has(clean)) {
      throw new HostWorkspaceError(
        `No recorded changes to revert for ${clean}.`,
      );
    }
    const orig = this.#baseline.get(clean) ?? null;
    await this.#restoreFile(clean, orig);
    this.#lastRecorded.set(clean, orig);
    await this.#persist();
    return `Reverted ${clean}.`;
  }

  async undoTo(
    commit: string,
    options: { readonly expectedCheckpoints?: number } = {},
  ): Promise<void> {
    await this.#ensureLoaded();
    const target =
      commit === NON_GIT_BASE_COMMIT
        ? this.#baseline
        : this.#snapshots.get(commit);
    if (
      !target ||
      (commit === NON_GIT_BASE_COMMIT &&
        (options.expectedCheckpoints ?? 0) > 0 &&
        this.#baseline.size === 0)
    ) {
      throw new HostWorkspaceError(
        "That checkpoint snapshot is not available for this non-git folder.",
      );
    }

    // Pre-flight EVERY affected path BEFORE modifying disk:
    // When per-step deltas exist for all undone steps, ONLY inspect and restore
    // paths actually touched by those undone steps — preserving manual edits
    // made outside Teyrin to other tracked files between steps!
    const keepIdx =
      commit === NON_GIT_BASE_COMMIT ? -1 : this.#snapshotOrder.indexOf(commit);
    const undoneCommits =
      commit === NON_GIT_BASE_COMMIT
        ? [...this.#snapshotOrder]
        : keepIdx >= 0
          ? this.#snapshotOrder.slice(keepIdx + 1)
          : [];
    const usePerStepDeltas =
      undoneCommits.length > 0 &&
      undoneCommits.every((c) => this.#stepDeltas.has(c));

    const plan: Array<{ readonly data: Buffer | null; readonly rel: string }> =
      [];
    const conflicts: string[] = [];

    if (usePerStepDeltas) {
      const expectedPost = new Map<string, Buffer | null>();
      const desiredPre = new Map<string, Buffer | null>();
      for (const c of [...undoneCommits].reverse()) {
        const delta = this.#stepDeltas.get(c)!;
        for (const [rel, postBuf] of delta.post) {
          if (!expectedPost.has(rel)) expectedPost.set(rel, postBuf);
        }
        for (const [rel, preBuf] of delta.pre) {
          desiredPre.set(rel, preBuf);
        }
      }
      for (const rel of [...desiredPre.keys()].sort()) {
        const desired = desiredPre.get(rel) ?? null;
        const post = expectedPost.get(rel) ?? null;
        const onDisk = await this.#readStrictHostFile(rel);
        if (!buffersEqual(onDisk, post) && !buffersEqual(onDisk, desired)) {
          conflicts.push(rel);
          continue;
        }
        if (!buffersEqual(onDisk, desired)) {
          plan.push({ data: desired, rel });
        }
      }
    } else {
      for (const rel of [...this.#baseline.keys()].sort()) {
        const desired = target.has(rel)
          ? target.get(rel)!
          : (this.#baseline.get(rel) ?? null);
        const onDisk = await this.#readStrictHostFile(rel);
        if (
          this.#lastRecorded.has(rel) &&
          !buffersEqual(onDisk, this.#lastRecorded.get(rel)!) &&
          !buffersEqual(onDisk, desired)
        ) {
          conflicts.push(rel);
          continue;
        }
        if (!buffersEqual(onDisk, desired)) {
          plan.push({ data: desired, rel });
        }
      }
    }

    if (conflicts.length > 0) {
      const preview = conflicts.slice(0, 5).join(", ");
      const more =
        conflicts.length > 5 ? ` and ${conflicts.length - 5} more` : "";
      throw new HostWorkspaceError(
        `Undo stopped because ${preview}${more} changed outside Teyrin since the last checkpoint. Review or back up those changes before undoing.`,
      );
    }

    for (const step of plan) {
      await this.#restoreFile(step.rel, step.data);
      this.#lastRecorded.set(step.rel, step.data);
    }

    // Update lastRecorded only for restored paths when using per-step deltas,
    // or all baseline paths for legacy snapshots, and prune undone snapshots.
    if (!usePerStepDeltas) {
      for (const rel of this.#baseline.keys()) {
        const desired = target.has(rel)
          ? target.get(rel)!
          : (this.#baseline.get(rel) ?? null);
        this.#lastRecorded.set(rel, desired);
      }
    }
    if (commit === NON_GIT_BASE_COMMIT) {
      this.#snapshots.clear();
      this.#stepDeltas.clear();
      this.#snapshotOrder.length = 0;
    } else if (keepIdx >= 0) {
      const dropped = this.#snapshotOrder.splice(keepIdx + 1);
      for (const c of dropped) {
        this.#snapshots.delete(c);
        this.#stepDeltas.delete(c);
      }
    }
    await this.#persist();
  }

  async #restoreFile(rel: string, data: Buffer | null): Promise<void> {
    const resolved = await resolveHostFilePath(this.hostPath, rel, {
      forWrite: true,
    });
    if (data === null) {
      await rm(resolved.fullPath, { force: true });
      await pruneEmptyHostSubdirs(resolved.realRoot, resolved.fullPath);
    } else {
      await mkdir(dirname(resolved.fullPath), { recursive: true });
      await atomicWriteFile(resolved.fullPath, data, resolved.realRoot);
    }
  }
}

function buffersEqual(a: Buffer | null, b: Buffer | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.equals(b);
}

function buildSimpleUnifiedDiff(
  relPath: string,
  before: Buffer | null,
  after: Buffer | null,
): string {
  const header = [`diff --git a/${relPath} b/${relPath}`];
  const isBin =
    (before !== null && before.subarray(0, 8192).includes(0)) ||
    (after !== null && after.subarray(0, 8192).includes(0));
  if (isBin) {
    header.push(
      `Binary files ${before ? `a/${relPath}` : "/dev/null"} and ${after ? `b/${relPath}` : "/dev/null"} differ`,
    );
    return `${header.join("\n")}\n`;
  }
  const splitLines = (buf: Buffer | null): string[] => {
    if (!buf || buf.byteLength === 0) return [];
    const text = buf.toString("utf8").replace(/\r\n/gu, "\n");
    const lines = text.split("\n");
    if (lines.length > 0 && lines.at(-1) === "") lines.pop();
    return lines;
  };
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  if (before === null) {
    header.push("new file mode 100644", "--- /dev/null", `+++ b/${relPath}`);
    header.push(`@@ -0,0 +1,${newLines.length} @@`);
    for (const line of newLines) header.push(`+${line}`);
    return `${header.join("\n")}\n`;
  }
  if (after === null) {
    header.push(
      "deleted file mode 100644",
      `--- a/${relPath}`,
      "+++ /dev/null",
    );
    header.push(`@@ -1,${oldLines.length} +0,0 @@`);
    for (const line of oldLines) header.push(`-${line}`);
    return `${header.join("\n")}\n`;
  }
  header.push(`--- a/${relPath}`, `+++ b/${relPath}`);
  // Find common prefix/suffix for concise hunks.
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const ctx = 3;
  const startOld = Math.max(0, prefix - ctx);
  const endOld = Math.min(oldLines.length, oldLines.length - suffix + ctx);
  const endNew = Math.min(newLines.length, newLines.length - suffix + ctx);
  const hunkOldCount = endOld - startOld;
  const hunkNewCount = endNew - startOld;
  header.push(
    `@@ -${startOld + 1},${hunkOldCount} +${startOld + 1},${hunkNewCount} @@`,
  );
  for (let i = startOld; i < prefix; i += 1) header.push(` ${oldLines[i]!}`);
  for (let i = prefix; i < oldLines.length - suffix; i += 1) {
    header.push(`-${oldLines[i]!}`);
  }
  for (let i = prefix; i < newLines.length - suffix; i += 1) {
    header.push(`+${newLines[i]!}`);
  }
  for (let i = oldLines.length - suffix; i < endOld; i += 1) {
    header.push(` ${oldLines[i]!}`);
  }
  return `${header.join("\n")}\n`;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  return Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
}
