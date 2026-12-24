import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

/**
 * Fast, zero-dependency, mtime/size-cached local symbol, import, call-site,
 * and related-test index for repository retrieval and ranking.
 *
 * Security invariants:
 * - Resolves `workspaceRoot` with `realpath` and enforces strict containment.
 * - Rejects path traversal (`..`, absolute paths, NUL bytes) in any subpath.
 * - Never follows symlinks or directory junctions during traversal or reads.
 * - Strictly ignores `node_modules`, `.git`, `dist`, `build`, `coverage`,
 *   lockfiles, and binary files.
 */

export const CODE_INDEX_IGNORED_DIRS: ReadonlySet<string> = new Set([
  ".cache",
  ".git",
  ".idea",
  ".mypy_cache",
  ".next",
  ".nuxt",
  ".pytest_cache",
  ".svelte-kit",
  ".teyrin-worktrees",
  ".turbo",
  ".venv",
  ".vscode",
  "__pycache__",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "release",
  "target",
  "test-dist",
  "vendor",
  "venv",
]);

export const CODE_INDEX_IGNORED_FILENAMES: ReadonlySet<string> = new Set([
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "composer.lock",
  "gemfile.lock",
  "go.sum",
  "package-lock.json",
  "pnpm-lock.yaml",
  "poetry.lock",
  "yarn.lock",
]);

export const CODE_INDEX_SUPPORTED_EXTENSIONS: ReadonlySet<string> = new Set([
  ".bash",
  ".c",
  ".cc",
  ".cjs",
  ".cpp",
  ".cs",
  ".cts",
  ".go",
  ".h",
  ".hpp",
  ".java",
  ".js",
  ".jsx",
  ".kt",
  ".mjs",
  ".mts",
  ".py",
  ".rb",
  ".rs",
  ".sh",
  ".sql",
  ".swift",
  ".ts",
  ".tsx",
  ".zsh",
]);

export type IndexedLanguageV1 =
  | "cpp"
  | "csharp"
  | "go"
  | "java"
  | "javascript"
  | "kotlin"
  | "python"
  | "ruby"
  | "rust"
  | "shell"
  | "sql"
  | "swift"
  | "typescript";

export type IndexedDeclarationKindV1 =
  | "class"
  | "const"
  | "enum"
  | "function"
  | "interface"
  | "let"
  | "method"
  | "object"
  | "reexport"
  | "struct"
  | "trait"
  | "type";

export type IndexedFileRoleV1 =
  "config" | "entrypoint" | "implementation" | "script" | "test";

export interface IndexedDeclarationV1 {
  readonly container?: string;
  readonly exported: boolean;
  readonly kind: IndexedDeclarationKindV1;
  readonly line: number;
  readonly name: string;
  readonly signature: string;
}

export interface IndexedImportV1 {
  readonly importedNames: readonly string[];
  readonly line: number;
  readonly resolvedPackageDir?: string;
  readonly resolvedPath?: string;
  readonly specifier: string;
}

export interface IndexedSourceFileV1 {
  readonly absolutePath: string;
  readonly ctimeMs: number;
  readonly declarations: readonly IndexedDeclarationV1[];
  readonly imports: readonly IndexedImportV1[];
  readonly isEntrypoint: boolean;
  readonly isSrcPath: boolean;
  readonly language: IndexedLanguageV1;
  readonly lineCount: number;
  readonly mtimeMs: number;
  readonly packageArea: string;
  readonly pathTokensLower: readonly string[];
  readonly relativePath: string;
  readonly role: IndexedFileRoleV1;
  readonly searchCorpusLower: string;
  readonly size: number;
  readonly uniqueIdentifiers: ReadonlySet<string>;
}

export interface WorkspaceSymbolIndexV1 {
  readonly byPath: ReadonlyMap<string, IndexedSourceFileV1>;
  readonly canonicalRoot: string;
  readonly durationMs: number;
  readonly files: readonly IndexedSourceFileV1[];
  readonly importersByPath: ReadonlyMap<string, readonly string[]>;
  readonly packageDirByName: ReadonlyMap<string, string>;
  readonly truncated: boolean;
}

export interface WorkspaceIndexOptionsV1 {
  readonly maxFileBytes?: number;
  readonly maxIndexFiles?: number;
  readonly signal?: AbortSignal;
  readonly subpath?: string;
}

export interface LookupSeedOptionsV1 {
  readonly changedPaths?: readonly string[];
  readonly errorText?: string;
  readonly query?: string;
  readonly task?: string;
}

export interface ExtractedLookupSeedsV1 {
  readonly explicitlyRequestsScripts: boolean;
  readonly explicitlyRequestsTests: boolean;
  readonly isSingleIdentifierQuery: boolean;
  readonly primaryQueryLower: string;
  readonly queryTokens: readonly string[];
  readonly seedPaths: readonly string[];
  readonly symbolCandidates: readonly string[];
}

export interface RankedDeclarationHitV1 {
  readonly declaration: IndexedDeclarationV1;
  readonly path: string;
  readonly role: IndexedFileRoleV1;
  readonly score: number;
}

export interface RankedWorkspaceFileV1 {
  readonly file: IndexedSourceFileV1;
  readonly matchedDeclarations: readonly IndexedDeclarationV1[];
  readonly score: number;
}

export interface CodeLookupDefinitionV1 {
  readonly container?: string;
  readonly exported: boolean;
  readonly kind: IndexedDeclarationKindV1;
  readonly line: number;
  readonly name: string;
  readonly path: string;
  readonly role: IndexedFileRoleV1;
  readonly signature: string;
}

export interface CodeLookupCallerV1 {
  readonly column: number;
  readonly kind: "call" | "import" | "reference";
  readonly line: number;
  readonly path: string;
  readonly role: IndexedFileRoleV1;
  readonly snippet: string;
  readonly symbol: string;
}

export interface CodeLookupRelatedTestV1 {
  readonly path: string;
  readonly reason: string;
}

export interface CodeLookupImportV1 {
  readonly fromPath: string;
  readonly importedNames: readonly string[];
  readonly resolvedPath?: string;
  readonly specifier: string;
}

export interface CodeLookupOptionsV1 {
  readonly changedPaths?: readonly string[];
  readonly errorText?: string;
  readonly maxResults?: number;
  readonly query: string;
  readonly signal?: AbortSignal;
  readonly subpath?: string;
}

export interface CodeLookupResultV1 {
  readonly callers: readonly CodeLookupCallerV1[];
  readonly candidateFiles: readonly string[];
  readonly definitions: readonly CodeLookupDefinitionV1[];
  readonly durationMs: number;
  readonly imports: readonly CodeLookupImportV1[];
  readonly query: string;
  readonly relatedTests: readonly CodeLookupRelatedTestV1[];
  readonly scannedFiles: number;
}

const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_INDEX_FILES = 15_000;
const HARD_MAX_INDEX_FILES = 25_000;
const MAX_WALK_ENTRIES = 100_000;
const READ_BATCH_SIZE = 32;
const FILE_CACHE_LIMIT = 4_000;
const MAX_SNIPPET_CHARS = 180;
const DEFAULT_LOOKUP_RESULTS = 8;
const HARD_LOOKUP_RESULTS = 30;

const ENTRYPOINT_BASENAME_RE =
  /^(?:index|main|app|server|cli|lib|mod|__init__|program|application)\.[a-z0-9]+$/iu;

const TEST_DIR_RE =
  /(?:^|\/)(?:tests?|__tests__|tests-main|tests-packaged|tests-e2e|e2e|spec|__mocks__|fixtures?)(?:\/|$)/iu;
const TEST_FILE_RE =
  /(?:\.(?:test|spec|e2e|stories|mock|fixture)|(?:_test|Test|Spec))\.[a-z0-9]+$/u;
const SCRIPT_DIR_RE =
  /(?:^|\/)(?:scripts?|tools?|benchmarks?|examples?|demos?|migrations?)(?:\/|$)/iu;
const CONFIG_FILE_RE =
  /(?:^|\/)(?:[^/]+\.config\.[a-z0-9]+|eslint\.config\.[a-z0-9]+|vite\.config\.[a-z0-9]+|playwright\.config\.[a-z0-9]+|vitest\.config\.[a-z0-9]+|jest\.config\.[a-z0-9]+|tailwind\.config\.[a-z0-9]+|postcss\.config\.[a-z0-9]+|next\.config\.[a-z0-9]+|webpack\.config\.[a-z0-9]+|[^/]+\.d\.[cm]?ts)$/iu;

const JS_TS_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
] as const;

const CONTROL_KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "of",
  "private",
  "protected",
  "public",
  "readonly",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

const QUERY_STOPWORDS = new Set([
  "about",
  "after",
  "all",
  "and",
  "are",
  "before",
  "between",
  "but",
  "can",
  "code",
  "does",
  "error",
  "file",
  "files",
  "find",
  "fix",
  "for",
  "from",
  "function",
  "get",
  "has",
  "have",
  "how",
  "into",
  "its",
  "line",
  "look",
  "lookup",
  "method",
  "not",
  "only",
  "our",
  "out",
  "path",
  "please",
  "repo",
  "run",
  "search",
  "see",
  "show",
  "src",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "this",
  "those",
  "use",
  "using",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "will",
  "with",
  "without",
  "work",
]);

const RECENT_MTIME_HASH_WINDOW_MS = 5_000;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

interface CachedParsedFileV1 {
  readonly contentSha256: string;
  readonly ctimeMs: number;
  readonly declarations: readonly IndexedDeclarationV1[];
  readonly ino: number;
  readonly lineCount: number;
  readonly maxFileBytes: number;
  readonly mtimeMs: number;
  readonly rawImports: readonly {
    readonly importedNames: readonly string[];
    readonly line: number;
    readonly specifier: string;
  }[];
  readonly searchCorpusLower: string;
  readonly size: number;
  readonly uniqueIdentifiers: ReadonlySet<string>;
}

const parsedFileCache = new Map<string, CachedParsedFileV1>();

export function clearCodeSymbolIndexCache(): void {
  parsedFileCache.clear();
}

function getCachedParsedFile(
  absolutePath: string,
  mtimeMs: number,
  ctimeMs: number,
  size: number,
  ino: number,
  maxFileBytes: number,
): CachedParsedFileV1 | undefined {
  const cached = parsedFileCache.get(absolutePath);
  if (
    !cached ||
    cached.mtimeMs !== mtimeMs ||
    cached.ctimeMs !== ctimeMs ||
    cached.size !== size ||
    cached.ino !== ino ||
    cached.maxFileBytes !== maxFileBytes
  ) {
    return undefined;
  }
  parsedFileCache.delete(absolutePath);
  parsedFileCache.set(absolutePath, cached);
  return cached;
}

function rememberParsedFile(
  absolutePath: string,
  entry: CachedParsedFileV1,
): void {
  parsedFileCache.delete(absolutePath);
  parsedFileCache.set(absolutePath, entry);
  while (parsedFileCache.size > FILE_CACHE_LIMIT) {
    const oldest = parsedFileCache.keys().next();
    if (oldest.done) break;
    parsedFileCache.delete(oldest.value);
  }
}

function normalizePathForCompare(value: string): string {
  const resolved = resolve(value).replace(/[\\/]+$/u, "");
  if (process.platform === "win32") return resolved.toLowerCase();
  if (process.platform === "darwin") {
    return resolved.normalize("NFC").toLowerCase();
  }
  return resolved;
}

function isRealPathWithinRoot(
  realRoot: string,
  realCandidate: string,
): boolean {
  const normRoot = normalizePathForCompare(realRoot);
  const normCandidate = normalizePathForCompare(realCandidate);
  if (normCandidate === normRoot) return true;
  return normCandidate.startsWith(`${normRoot}${sep}`);
}

function toPosixPath(value: string): string {
  return value.replace(/\\/gu, "/");
}

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function languageForIndexExtension(
  ext: string,
): IndexedLanguageV1 | undefined {
  switch (ext.toLowerCase()) {
    case ".ts":
    case ".tsx":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".py":
      return "python";
    case ".go":
      return "go";
    case ".rs":
      return "rust";
    case ".kt":
      return "kotlin";
    case ".java":
      return "java";
    case ".swift":
      return "swift";
    case ".c":
    case ".h":
    case ".cc":
    case ".cpp":
    case ".hpp":
      return "cpp";
    case ".cs":
      return "csharp";
    case ".rb":
      return "ruby";
    case ".sh":
    case ".bash":
    case ".zsh":
      return "shell";
    case ".sql":
      return "sql";
    default:
      return undefined;
  }
}

export function classifyFileRole(relativePath: string): {
  readonly isEntrypoint: boolean;
  readonly isSrcPath: boolean;
  readonly packageArea: string;
  readonly role: IndexedFileRoleV1;
} {
  const posix = toPosixPath(relativePath);
  const parts = posix.split("/");
  const base = parts[parts.length - 1] ?? "";
  const isSrcPath = /(?:^|\/)src\//iu.test(posix);

  let packageArea = "root";
  if (parts.length >= 2 && (parts[0] === "apps" || parts[0] === "packages")) {
    if (
      parts[0] === "apps" &&
      parts[1] &&
      parts[2] === "src" &&
      parts[3] &&
      parts.length >= 5
    ) {
      packageArea = `${parts[0]}/${parts[1]}/${parts[3]}`;
    } else {
      packageArea = `${parts[0]}/${parts[1]}`;
    }
  } else if (parts.length >= 2 && parts[0]) {
    packageArea = parts[0];
  }

  if (TEST_DIR_RE.test(posix) || TEST_FILE_RE.test(base)) {
    return {
      isEntrypoint: false,
      isSrcPath,
      packageArea,
      role: "test",
    };
  }
  if (SCRIPT_DIR_RE.test(posix)) {
    return {
      isEntrypoint: false,
      isSrcPath,
      packageArea,
      role: "script",
    };
  }
  if (CONFIG_FILE_RE.test(posix)) {
    return {
      isEntrypoint: false,
      isSrcPath,
      packageArea,
      role: "config",
    };
  }
  const isEntrypoint =
    ENTRYPOINT_BASENAME_RE.test(base) ||
    (parts.length <= 2 && /^(?:src|app|cmd)\//iu.test(posix));
  return {
    isEntrypoint,
    isSrcPath,
    packageArea,
    role: isEntrypoint ? "entrypoint" : "implementation",
  };
}

export function tokenizeIdentifierOrText(value: string): readonly string[] {
  const tokens = value
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2);
  return [...new Set(tokens)];
}

async function resolveCanonicalRoot(workspaceRoot: string): Promise<string> {
  if (!workspaceRoot || workspaceRoot.includes("\0")) {
    throw new TypeError("Workspace root path is invalid.");
  }
  const canonical = await realpath(resolve(workspaceRoot));
  const info = await stat(canonical);
  if (!info.isDirectory()) {
    throw new TypeError("Workspace root must be an existing directory.");
  }
  return canonical;
}

async function resolveSafeSubpath(
  canonicalRoot: string,
  subpath: string | undefined,
): Promise<string> {
  if (!subpath || !subpath.trim() || subpath.trim() === ".") {
    return canonicalRoot;
  }
  const clean = subpath
    .trim()
    .replace(/\\/gu, "/")
    .replace(/^(?:\.\/)+/u, "");
  if (
    !clean ||
    clean.length > 500 ||
    clean.includes("\0") ||
    clean.startsWith("/") ||
    /^[A-Za-z]:/u.test(clean) ||
    isAbsolute(subpath)
  ) {
    throw new TypeError(`Subpath "${subpath}" escapes the workspace root.`);
  }
  const segments = clean.split("/").filter((seg) => seg.length > 0);
  if (segments.some((seg) => seg === "." || seg === "..")) {
    throw new TypeError(`Subpath "${subpath}" contains disallowed traversal.`);
  }
  if (segments.some((seg) => CODE_INDEX_IGNORED_DIRS.has(seg.toLowerCase()))) {
    throw new TypeError(`Subpath "${subpath}" targets an excluded directory.`);
  }

  let current = canonicalRoot;
  for (const segment of segments) {
    current = join(current, segment);
    const info = await lstat(current);
    if (info.isSymbolicLink()) {
      throw new TypeError(`Subpath "${subpath}" crosses a symlink.`);
    }
  }
  const realTarget = await realpath(current);
  if (!isRealPathWithinRoot(canonicalRoot, realTarget)) {
    throw new TypeError(`Subpath "${subpath}" escapes the workspace root.`);
  }
  return realTarget;
}

function normalizeWorkspaceRelativePath(value: string): string | undefined {
  const clean = value.replace(/\\/gu, "/").trim();
  if (
    !clean ||
    clean.startsWith("/") ||
    clean.includes("\0") ||
    /^[A-Za-z]:/u.test(clean)
  ) {
    return undefined;
  }
  const parts: string[] = [];
  for (const segment of clean.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
      continue;
    }
    if (CODE_INDEX_IGNORED_DIRS.has(segment.toLowerCase())) return undefined;
    parts.push(segment);
  }
  return parts.length > 0 ? parts.join("/") : undefined;
}

async function readSafeBoundedSource(
  canonicalRoot: string,
  filePath: string,
  maxBytes: number,
): Promise<string | undefined> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) return undefined;
    if (info.size === 0 || info.size > maxBytes) return undefined;
    const realTarget = await realpath(filePath);
    if (!isRealPathWithinRoot(canonicalRoot, realTarget)) return undefined;
    const buffer = await readFile(realTarget);
    const probeLen = Math.min(buffer.byteLength, 1024);
    for (let i = 0; i < probeLen; i += 1) {
      if (buffer[i] === 0) return undefined;
    }
    return buffer.toString("utf8");
  } catch {
    return undefined;
  }
}

interface DiscoveredFileCandidate {
  readonly absolutePath: string;
  readonly language: IndexedLanguageV1;
  readonly relativePath: string;
}

async function walkAllCandidateFiles(
  canonicalRoot: string,
  scanRoot: string,
  maxIndexFiles: number,
  signal?: AbortSignal,
): Promise<{
  readonly files: readonly DiscoveredFileCandidate[];
  readonly packageJsonPaths: readonly string[];
  readonly truncated: boolean;
}> {
  const discovered: DiscoveredFileCandidate[] = [];
  const packageJsonPaths: string[] = [];
  let truncated = false;

  const rootInfo = await lstat(scanRoot);
  if (rootInfo.isSymbolicLink()) {
    return { files: discovered, packageJsonPaths, truncated: false };
  }
  if (rootInfo.isFile()) {
    const ext = extname(scanRoot).toLowerCase();
    const language = languageForIndexExtension(ext);
    if (language) {
      const rel = toPosixPath(relative(canonicalRoot, scanRoot));
      discovered.push({
        absolutePath: scanRoot,
        language,
        relativePath: rel,
      });
    }
    return { files: discovered, packageJsonPaths, truncated: false };
  }

  const stack: string[] = [scanRoot];
  let visitedEntries = 0;

  while (stack.length > 0) {
    signal?.throwIfAborted();
    if (
      discovered.length >= maxIndexFiles ||
      visitedEntries >= MAX_WALK_ENTRIES
    ) {
      truncated = true;
      break;
    }
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    const childDirs: string[] = [];
    for (const entry of entries) {
      visitedEntries += 1;
      if (
        visitedEntries > MAX_WALK_ENTRIES ||
        discovered.length >= maxIndexFiles
      ) {
        truncated = true;
        break;
      }
      if (entry.isSymbolicLink()) continue;
      const lowerName = entry.name.toLowerCase();
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (CODE_INDEX_IGNORED_DIRS.has(lowerName)) continue;
        childDirs.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (CODE_INDEX_IGNORED_FILENAMES.has(lowerName)) continue;
      if (lowerName === "package.json") {
        packageJsonPaths.push(fullPath);
        continue;
      }
      if (lowerName.endsWith(".min.js") || lowerName.endsWith(".min.mjs")) {
        continue;
      }
      const ext = extname(lowerName);
      if (!CODE_INDEX_SUPPORTED_EXTENSIONS.has(ext)) continue;
      const language = languageForIndexExtension(ext);
      if (!language) continue;
      const rel = toPosixPath(relative(canonicalRoot, fullPath));
      if (!rel || rel.startsWith("..")) continue;
      discovered.push({
        absolutePath: fullPath,
        language,
        relativePath: rel,
      });
    }
    for (let i = childDirs.length - 1; i >= 0; i -= 1) {
      stack.push(childDirs[i]!);
    }
  }

  return { files: discovered, packageJsonPaths, truncated };
}

function canStartRegexLiteral(out: readonly string[]): boolean {
  let k = out.length - 1;
  while (k >= 0 && /\s/u.test(out[k]!)) k -= 1;
  if (k < 0) return true;
  const prev = out[k]!;
  if ("([{:;,=!?&|^~+-*%<>".includes(prev)) return true;
  if (/[A-Za-z0-9_$]/u.test(prev)) {
    let start = k;
    while (start > 0 && /[A-Za-z0-9_$]/u.test(out[start - 1]!)) start -= 1;
    const word = out.slice(start, k + 1).join("");
    return (
      word === "return" ||
      word === "case" ||
      word === "throw" ||
      word === "in" ||
      word === "of" ||
      word === "typeof" ||
      word === "void" ||
      word === "delete" ||
      word === "await" ||
      word === "yield" ||
      word === "else"
    );
  }
  return false;
}

function skipRegexLiteral(source: string, startIdx: number): number {
  const len = source.length;
  let j = startIdx + 1;
  let inCharClass = false;
  while (j < len) {
    const c = source[j]!;
    if (c === "\n" || c === "\r") return -1;
    if (c === "\\" && j + 1 < len) {
      j += 2;
      continue;
    }
    if (c === "[") {
      inCharClass = true;
      j += 1;
      continue;
    }
    if (c === "]" && inCharClass) {
      inCharClass = false;
      j += 1;
      continue;
    }
    if (c === "/" && !inCharClass) {
      j += 1;
      while (j < len && /[a-z]/iu.test(source[j]!)) j += 1;
      return j;
    }
    j += 1;
  }
  return -1;
}

export function stripCommentsKeepStrings(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;
  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len) {
        if (source[i] === "\n") {
          out.push("\n");
          i += 1;
          continue;
        }
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out.push(quote);
      i += 1;
      while (i < len) {
        const c = source[i]!;
        out.push(c);
        if (c === "\\" && i + 1 < len) {
          out.push(source[i + 1]!);
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

function isRustLifetimeAt(source: string, index: number): boolean {
  if (source[index] !== "'") return false;
  let j = index + 1;
  if (j >= source.length) return false;
  const first = source[j]!;
  if (!/[A-Za-z_]/u.test(first)) return false;
  j += 1;
  while (j < source.length && /[A-Za-z0-9_]/u.test(source[j]!)) {
    j += 1;
  }
  // A char literal like `'a'` closes immediately with `'`; a lifetime `'a` or `'static` does not.
  return source[j] !== "'";
}

export function stripCommentsPreservingLines(
  source: string,
  style: "c" | "python",
): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (style === "python") {
      if (ch === "#") {
        while (i < len && source[i] !== "\n") i += 1;
        continue;
      }
      if (
        (ch === '"' && source[i + 1] === '"' && source[i + 2] === '"') ||
        (ch === "'" && source[i + 1] === "'" && source[i + 2] === "'")
      ) {
        const quote = ch;
        i += 3;
        out.push("   ");
        while (i < len) {
          if (source[i] === "\n") {
            out.push("\n");
            i += 1;
            continue;
          }
          if (source[i] === "\\" && i + 1 < len) {
            i += 2;
            continue;
          }
          if (
            source[i] === quote &&
            source[i + 1] === quote &&
            source[i + 2] === quote
          ) {
            i += 3;
            break;
          }
          i += 1;
        }
        continue;
      }
    } else {
      if (ch === "/" && next === "/") {
        while (i < len && source[i] !== "\n") i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        i += 2;
        while (i < len) {
          if (source[i] === "\n") {
            out.push("\n");
            i += 1;
            continue;
          }
          if (source[i] === "*" && source[i + 1] === "/") {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === "/" && canStartRegexLiteral(out)) {
        const endIdx = skipRegexLiteral(source, i);
        if (endIdx > i) {
          out.push(" ");
          i = endIdx;
          continue;
        }
      }
      if (ch === "'" && isRustLifetimeAt(source, i)) {
        out.push(ch);
        i += 1;
        while (i < len && /[A-Za-z0-9_]/u.test(source[i]!)) {
          out.push(source[i]!);
          i += 1;
        }
        continue;
      }
    }

    if (style === "c" && ch === "`") {
      // JS/TS template literal: skip text parts while preserving balanced `${...}` interpolation scanning.
      out.push("`");
      i += 1;
      const exprDepths: number[] = [];
      while (i < len) {
        const c = source[i]!;
        if (exprDepths.length === 0) {
          if (c === "\n") {
            out.push("\n");
            i += 1;
            continue;
          }
          if (c === "\\" && i + 1 < len) {
            if (source[i + 1] === "\n") out.push("\n");
            i += 2;
            continue;
          }
          if (c === "$" && source[i + 1] === "{") {
            exprDepths.push(1);
            out.push(" ");
            i += 2;
            continue;
          }
          if (c === "`") {
            out.push("`");
            i += 1;
            break;
          }
          i += 1;
          continue;
        }
        // Inside `${...}` expression: skip nested strings/comments and balance braces.
        const n = source[i + 1];
        if (c === "/" && n === "/") {
          i += 2;
          while (i < len && source[i] !== "\n") i += 1;
          continue;
        }
        if (c === "/" && n === "*") {
          i += 2;
          while (i < len) {
            if (source[i] === "\n") out.push("\n");
            if (source[i] === "*" && source[i + 1] === "/") {
              i += 2;
              break;
            }
            i += 1;
          }
          continue;
        }
        if (c === '"' || c === "'") {
          const innerQ = c;
          i += 1;
          while (i < len) {
            if (source[i] === "\n") {
              out.push("\n");
              i += 1;
              break;
            }
            if (source[i] === "\\" && i + 1 < len) {
              i += 2;
              continue;
            }
            if (source[i] === innerQ) {
              i += 1;
              break;
            }
            i += 1;
          }
          continue;
        }
        if (c === "`") {
          // Nested template literal inside interpolation: consume cleanly via recursive bracket push.
          i += 1;
          while (i < len) {
            if (source[i] === "\n") {
              out.push("\n");
              i += 1;
              continue;
            }
            if (source[i] === "\\" && i + 1 < len) {
              i += 2;
              continue;
            }
            if (source[i] === "`") {
              i += 1;
              break;
            }
            i += 1;
          }
          continue;
        }
        if (c === "{") {
          exprDepths[exprDepths.length - 1]! += 1;
          i += 1;
          continue;
        }
        if (c === "}") {
          const nextDepth = exprDepths[exprDepths.length - 1]! - 1;
          if (nextDepth <= 0) {
            exprDepths.pop();
          } else {
            exprDepths[exprDepths.length - 1] = nextDepth;
          }
          i += 1;
          continue;
        }
        if (c === "\n") out.push("\n");
        i += 1;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      out.push(quote);
      i += 1;
      while (i < len) {
        const c = source[i]!;
        if (c === "\n") {
          out.push("\n");
          i += 1;
          break;
        }
        if (c === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === quote) {
          out.push(quote);
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

function countBraces(line: string): {
  readonly closes: number;
  readonly opens: number;
} {
  let opens = 0;
  let closes = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "{") opens += 1;
    else if (line[i] === "}") closes += 1;
  }
  return { closes, opens };
}

function compactSignature(line: string): string {
  const cleaned = line
    .trim()
    .replace(/\s*\{[\s\S]*$/u, "")
    .replace(/\s+/gu, " ");
  return cleaned.length > 96 ? `${cleaned.slice(0, 93)}...` : cleaned;
}

function extractTsJsDeclarationsAndImports(source: string): {
  readonly declarations: readonly IndexedDeclarationV1[];
  readonly rawImports: readonly {
    readonly importedNames: readonly string[];
    readonly line: number;
    readonly specifier: string;
  }[];
} {
  const cleaned = stripCommentsPreservingLines(source, "c");
  const lines = cleaned.split(/\r?\n/u);
  const rawLines = source.split(/\r?\n/u);
  const declarations: IndexedDeclarationV1[] = [];
  const rawImports: {
    readonly importedNames: readonly string[];
    readonly line: number;
    readonly specifier: string;
  }[] = [];

  let braceDepth = 0;
  let activeClass: {
    readonly exported: boolean;
    readonly name: string;
    readonly startDepth: number;
  } | null = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const rawLine = rawLines[idx] ?? line;
    const trimmed = line.trim();
    const lineNum = idx + 1;

    const isTopLevelDeclLine =
      braceDepth === 0 ||
      (!/^\s/u.test(rawLine) &&
        /^(?:export\s+|(?:declare\s+)?(?:abstract\s+)?class\s+|(?:declare\s+)?interface\s+|(?:declare\s+)?type\s+|(?:declare\s+)?(?:const\s+)?enum\s+|(?:declare\s+)?(?:async\s+)?function\s+)/u.test(
          trimmed,
        ));
    if (trimmed.length > 0 && isTopLevelDeclLine) {
      const classMatch =
        /^(export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(
          trimmed,
        );
      if (classMatch) {
        const exported = Boolean(classMatch[1]);
        const name = classMatch[2]!;
        declarations.push({
          exported,
          kind: "class",
          line: lineNum,
          name,
          signature: compactSignature(rawLine),
        });
        activeClass = { exported, name, startDepth: braceDepth };
      } else {
        const ifaceMatch =
          /^(export\s+(?:default\s+)?)?(?:declare\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(
            trimmed,
          );
        if (ifaceMatch) {
          declarations.push({
            exported: Boolean(ifaceMatch[1]),
            kind: "interface",
            line: lineNum,
            name: ifaceMatch[2]!,
            signature: compactSignature(rawLine),
          });
        } else {
          const typeMatch =
            /^(export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*=/u.exec(
              trimmed,
            );
          if (typeMatch) {
            declarations.push({
              exported: Boolean(typeMatch[1]),
              kind: "type",
              line: lineNum,
              name: typeMatch[2]!,
              signature: compactSignature(rawLine),
            });
          } else {
            const enumMatch =
              /^(export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(
                trimmed,
              );
            if (enumMatch) {
              declarations.push({
                exported: Boolean(enumMatch[1]),
                kind: "enum",
                line: lineNum,
                name: enumMatch[2]!,
                signature: compactSignature(rawLine),
              });
            } else {
              const fnMatch =
                /^(export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\(/u.exec(
                  trimmed,
                );
              if (fnMatch) {
                declarations.push({
                  exported: Boolean(fnMatch[1]),
                  kind: "function",
                  line: lineNum,
                  name: fnMatch[2]!,
                  signature: compactSignature(rawLine),
                });
              } else {
                const varDeclMatch =
                  /^(export\s+)?(?:declare\s+)?(const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/u.exec(
                    trimmed,
                  );
                if (varDeclMatch) {
                  const exported = Boolean(varDeclMatch[1]);
                  const keyword = varDeclMatch[2]! as "const" | "let";
                  const name = varDeclMatch[3]!;
                  const isArrowOrFn =
                    /=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>|=\s*(?:async\s+)?function\b/u.test(
                      trimmed,
                    );
                  const shouldIndex =
                    exported ||
                    isArrowOrFn ||
                    /^[A-Z][A-Z0-9_]{2,}$/u.test(name);
                  if (shouldIndex) {
                    declarations.push({
                      exported,
                      kind: isArrowOrFn ? "function" : keyword,
                      line: lineNum,
                      name,
                      signature: compactSignature(rawLine),
                    });
                  }
                }
              }
            }
          }
        }
      }
    } else if (
      trimmed.length > 0 &&
      activeClass &&
      braceDepth === activeClass.startDepth + 1
    ) {
      const methodMatch =
        /^(?:(?:public|protected|static|readonly|override|abstract|async)\s+)*(?:(?:get|set)\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\(/u.exec(
          trimmed,
        );
      if (
        methodMatch &&
        !trimmed.startsWith("private ") &&
        !trimmed.startsWith("#")
      ) {
        const methodName = methodMatch[1]!;
        if (methodName !== "constructor" && !CONTROL_KEYWORDS.has(methodName)) {
          declarations.push({
            container: activeClass.name,
            exported: activeClass.exported,
            kind: "method",
            line: lineNum,
            name: methodName,
            signature: compactSignature(rawLine),
          });
        }
      }
    }

    const { closes, opens } = countBraces(line);
    braceDepth = Math.max(0, braceDepth + opens - closes);
    if (activeClass && braceDepth <= activeClass.startDepth) {
      activeClass = null;
    }
  }

  // Multi-line aware import/export extraction using comment-stripped source so
  // commented-out imports never leak while string specifiers stay intact.
  const importSource = stripCommentsKeepStrings(source);
  const importRe =
    /(?:^|\n)\s*(import|export)\s+(?:type\s+)?([\s\S]{0,600}?)\s+from\s+["']([^"']+)["']/gu;
  let importMatch: RegExpExecArray | null;
  while ((importMatch = importRe.exec(importSource)) !== null) {
    const keyword = importMatch[1]!;
    const clause = importMatch[2]!;
    const specifier = importMatch[3]!;
    if (clause.includes(";") || clause.includes("\n\n")) continue;
    const line =
      importSource.slice(0, importMatch.index).split(/\r?\n/u).length +
      (importMatch[0].startsWith("\n") ? 1 : 0);
    const importedNames: string[] = [];
    const braced = /\{([\s\S]*?)\}/u.exec(clause);
    if (braced) {
      for (const rawPart of braced[1]!.split(",")) {
        const cleanedPart = rawPart.replace(/^type\s+/u, "").trim();
        if (!cleanedPart) continue;
        const [imported, alias] = cleanedPart.split(/\s+as\s+/u);
        const name = (alias ?? imported)?.trim();
        if (name && /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name)) {
          importedNames.push(name);
          if (keyword === "export") {
            declarations.push({
              exported: true,
              kind: "reexport",
              line,
              name,
              signature: `export { ${cleanedPart} } from "${specifier}"`,
            });
          }
        }
      }
    } else {
      const star = /\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(clause);
      if (star) {
        importedNames.push(star[1]!);
      } else {
        const def = /^([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(clause.trim());
        if (def && def[1] !== "type") {
          importedNames.push(def[1]!);
        }
      }
    }
    rawImports.push({ importedNames, line, specifier });
  }

  // Side-effect / require() imports (comment-stripped)
  const requireRe = /require\(\s*["']([^"']+)["']\s*\)/gu;
  let reqMatch: RegExpExecArray | null;
  while ((reqMatch = requireRe.exec(importSource)) !== null) {
    const specifier = reqMatch[1]!;
    const line = importSource.slice(0, reqMatch.index).split(/\r?\n/u).length;
    rawImports.push({ importedNames: [], line, specifier });
  }

  return { declarations, rawImports };
}

function extractPythonDeclarationsAndImports(source: string): {
  readonly declarations: readonly IndexedDeclarationV1[];
  readonly rawImports: readonly {
    readonly importedNames: readonly string[];
    readonly line: number;
    readonly specifier: string;
  }[];
} {
  const cleaned = stripCommentsPreservingLines(source, "python");
  const lines = cleaned.split(/\r?\n/u);
  const rawLines = source.split(/\r?\n/u);
  const declarations: IndexedDeclarationV1[] = [];
  const rawImports: {
    readonly importedNames: readonly string[];
    readonly line: number;
    readonly specifier: string;
  }[] = [];

  let activeClass: { readonly indent: number; readonly name: string } | null =
    null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const rawLine = rawLines[idx] ?? line;
    const trimmed = line.trim();
    if (!trimmed) continue;

    const indent = line.length - line.trimStart().length;
    const lineNum = idx + 1;

    if (activeClass && indent <= activeClass.indent) {
      activeClass = null;
    }

    const fromImport = /^\s*from\s+([.\w]+)\s+import\s+([\w,\s*]+)/u.exec(
      rawLine,
    );
    if (fromImport) {
      const names = fromImport[2]!
        .split(",")
        .map(
          (part) =>
            part
              .trim()
              .split(/\s+as\s+/u)[0]
              ?.trim() ?? "",
        )
        .filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name));
      rawImports.push({
        importedNames: names,
        line: lineNum,
        specifier: fromImport[1]!,
      });
      continue;
    }

    const plainImport = /^\s*import\s+([\w.]+)/u.exec(rawLine);
    if (plainImport) {
      rawImports.push({
        importedNames: [],
        line: lineNum,
        specifier: plainImport[1]!,
      });
      continue;
    }

    const classMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/u.exec(trimmed);
    if (classMatch && indent === 0) {
      const name = classMatch[1]!;
      declarations.push({
        exported: !name.startsWith("_"),
        kind: "class",
        line: lineNum,
        name,
        signature: compactSignature(rawLine),
      });
      activeClass = { indent, name };
      continue;
    }

    const defMatch = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
      trimmed,
    );
    if (defMatch) {
      const name = defMatch[1]!;
      if (indent === 0) {
        declarations.push({
          exported: !name.startsWith("_"),
          kind: "function",
          line: lineNum,
          name,
          signature: compactSignature(rawLine),
        });
      } else if (activeClass && indent > activeClass.indent) {
        if (!name.startsWith("_") || name === "__init__") {
          declarations.push({
            container: activeClass.name,
            exported: !activeClass.name.startsWith("_"),
            kind: "method",
            line: lineNum,
            name,
            signature: compactSignature(rawLine),
          });
        }
      }
    }
  }

  return { declarations, rawImports };
}

export function extractOtherLanguageDeclarations(
  source: string,
  language: Exclude<IndexedLanguageV1, "javascript" | "python" | "typescript">,
): readonly IndexedDeclarationV1[] {
  const cleaned = stripCommentsPreservingLines(source, "c");
  const lines = cleaned.split(/\r?\n/u);
  const rawLines = source.split(/\r?\n/u);
  const declarations: IndexedDeclarationV1[] = [];

  let braceDepth = 0;
  let activeContainer: {
    readonly exported: boolean;
    readonly name: string;
    readonly startDepth: number;
  } | null = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const rawLine = rawLines[idx] ?? line;
    const trimmed = line.trim();
    const lineNum = idx + 1;

    if (trimmed) {
      if (language === "go") {
        const typeMatch =
          /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/u.exec(
            trimmed,
          );
        if (typeMatch) {
          const name = typeMatch[1]!;
          declarations.push({
            exported: /^[A-Z]/u.test(name),
            kind: typeMatch[2]! as "interface" | "struct",
            line: lineNum,
            name,
            signature: compactSignature(rawLine),
          });
        } else {
          const methodMatch =
            /^func\s*\(\s*[A-Za-z_][A-Za-z0-9_]*\s+\*?([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
              trimmed,
            );
          if (methodMatch) {
            const name = methodMatch[2]!;
            declarations.push({
              container: methodMatch[1]!,
              exported: /^[A-Z]/u.test(name),
              kind: "method",
              line: lineNum,
              name,
              signature: compactSignature(rawLine),
            });
          } else {
            const fnMatch = /^func\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
              trimmed,
            );
            if (fnMatch) {
              const name = fnMatch[1]!;
              declarations.push({
                exported: /^[A-Z]/u.test(name),
                kind: "function",
                line: lineNum,
                name,
                signature: compactSignature(rawLine),
              });
            }
          }
        }
      } else if (language === "rust") {
        if (braceDepth === 0) {
          const implMatch =
            /^impl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:<>]+\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)/u.exec(
              trimmed,
            );
          if (implMatch) {
            activeContainer = {
              exported: true,
              name: implMatch[1]!,
              startDepth: braceDepth,
            };
          } else {
            const itemMatch =
              /^(pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
                trimmed,
              );
            if (itemMatch) {
              declarations.push({
                exported: Boolean(itemMatch[1]),
                kind: itemMatch[2]! as "enum" | "struct" | "trait" | "type",
                line: lineNum,
                name: itemMatch[3]!,
                signature: compactSignature(rawLine),
              });
            } else {
              const fnMatch =
                /^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
                  trimmed,
                );
              if (fnMatch) {
                declarations.push({
                  exported: Boolean(fnMatch[1]),
                  kind: "function",
                  line: lineNum,
                  name: fnMatch[2]!,
                  signature: compactSignature(rawLine),
                });
              }
            }
          }
        } else if (
          activeContainer &&
          braceDepth === activeContainer.startDepth + 1
        ) {
          const fnMatch =
            /^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
              trimmed,
            );
          if (fnMatch) {
            declarations.push({
              container: activeContainer.name,
              exported: Boolean(fnMatch[1]),
              kind: "method",
              line: lineNum,
              name: fnMatch[2]!,
              signature: compactSignature(rawLine),
            });
          }
        }
      } else if (language === "kotlin") {
        const isPrivate = /^(?:private|internal)\b/u.test(trimmed);
        if (braceDepth === 0) {
          const typeMatch =
            /^(?:(?:public|private|internal|open|abstract|sealed|data|enum|inner|annotation|value)\s+)*(class|interface|object)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
              trimmed,
            );
          if (typeMatch) {
            const name = typeMatch[2]!;
            declarations.push({
              exported: !isPrivate,
              kind: typeMatch[1]! as "class" | "interface" | "object",
              line: lineNum,
              name,
              signature: compactSignature(rawLine),
            });
            activeContainer = {
              exported: !isPrivate,
              name,
              startDepth: braceDepth,
            };
          } else {
            const fnMatch =
              /^(?:(?:public|private|internal|inline|suspend|override|operator|infix|tailrec)\s+)*fun\s+(?:<[^>]*>\s+)?(?:[A-Za-z0-9_<>?]+\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
                trimmed,
              );
            if (fnMatch) {
              declarations.push({
                exported: !isPrivate,
                kind: "function",
                line: lineNum,
                name: fnMatch[1]!,
                signature: compactSignature(rawLine),
              });
            }
          }
        } else if (
          activeContainer &&
          braceDepth === activeContainer.startDepth + 1
        ) {
          const fnMatch =
            /^(?:(?:public|private|protected|internal|inline|suspend|override|operator|infix)\s+)*fun\s+(?:<[^>]*>\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
              trimmed,
            );
          if (fnMatch && !isPrivate) {
            declarations.push({
              container: activeContainer.name,
              exported: activeContainer.exported,
              kind: "method",
              line: lineNum,
              name: fnMatch[1]!,
              signature: compactSignature(rawLine),
            });
          }
        }
      } else if (language === "java") {
        if (braceDepth === 0) {
          const typeMatch =
            /^(public\s+)?(?:(?:abstract|final|sealed|non-sealed|static)\s+)*(class|interface|enum|record)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
              trimmed,
            );
          if (typeMatch) {
            const exported = Boolean(typeMatch[1]);
            const rawKind = typeMatch[2]!;
            const name = typeMatch[3]!;
            declarations.push({
              exported,
              kind:
                rawKind === "record"
                  ? "class"
                  : (rawKind as "class" | "enum" | "interface"),
              line: lineNum,
              name,
              signature: compactSignature(rawLine),
            });
            activeContainer = { exported, name, startDepth: braceDepth };
          }
        } else if (
          activeContainer &&
          braceDepth === activeContainer.startDepth + 1
        ) {
          const methodMatch =
            /^(public|protected)\s+(?:(?:static|final|abstract|synchronized|default|native)\s+)*(?:<[^>]*>\s+)?[A-Za-z0-9_<>[\]., ?]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
              trimmed,
            );
          if (methodMatch) {
            const name = methodMatch[2]!;
            if (name !== activeContainer.name && !CONTROL_KEYWORDS.has(name)) {
              declarations.push({
                container: activeContainer.name,
                exported:
                  activeContainer.exported && methodMatch[1] === "public",
                kind: "method",
                line: lineNum,
                name,
                signature: compactSignature(rawLine),
              });
            }
          }
        }
      } else if (language === "swift") {
        const typeMatch =
          /^(?:(?:public|internal|private|fileprivate|open|final)\s+)*(class|struct|enum|protocol|actor)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
            trimmed,
          );
        if (typeMatch) {
          const rawKind = typeMatch[1]!;
          declarations.push({
            exported: !/^(?:private|fileprivate)\b/u.test(trimmed),
            kind:
              rawKind === "protocol"
                ? "interface"
                : rawKind === "actor"
                  ? "class"
                  : (rawKind as "class" | "enum" | "struct"),
            line: lineNum,
            name: typeMatch[2]!,
            signature: compactSignature(rawLine),
          });
        } else {
          const fnMatch =
            /^(?:(?:public|internal|private|fileprivate|open|static|override|mutating)\s+)*func\s+([A-Za-z_][A-Za-z0-9_]*)\s*[<(]/u.exec(
              trimmed,
            );
          if (fnMatch) {
            declarations.push({
              exported: !/^(?:private|fileprivate)\b/u.test(trimmed),
              kind: "function",
              line: lineNum,
              name: fnMatch[1]!,
              signature: compactSignature(rawLine),
            });
          }
        }
      } else if (language === "cpp" || language === "csharp") {
        const typeMatch =
          /^(?:(?:public|private|protected|internal|abstract|sealed|static|partial|template\s*<[^>]*>)\s+)*(class|struct|interface|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
            trimmed,
          );
        if (typeMatch) {
          declarations.push({
            exported: !/^private\b/u.test(trimmed),
            kind: typeMatch[1]! as "class" | "enum" | "interface" | "struct",
            line: lineNum,
            name: typeMatch[2]!,
            signature: compactSignature(rawLine),
          });
        } else if (braceDepth === 0) {
          const fnMatch =
            /^(?:(?:static|inline|virtual|extern|public|private|protected|async)\s+)*[A-Za-z0-9_:<>&*[\]]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
              trimmed,
            );
          if (fnMatch && !CONTROL_KEYWORDS.has(fnMatch[1]!)) {
            declarations.push({
              exported: true,
              kind: "function",
              line: lineNum,
              name: fnMatch[1]!,
              signature: compactSignature(rawLine),
            });
          }
        }
      } else if (language === "ruby") {
        const classMatch = /^(class|module)\s+([A-Z][A-Za-z0-9_:]*)/u.exec(
          trimmed,
        );
        if (classMatch) {
          declarations.push({
            exported: true,
            kind: classMatch[1] === "module" ? "object" : "class",
            line: lineNum,
            name: classMatch[2]!,
            signature: compactSignature(rawLine),
          });
        } else {
          const defMatch = /^def\s+(?:self\.)?([A-Za-z_][A-Za-z0-9_?!]*)/u.exec(
            trimmed,
          );
          if (defMatch) {
            declarations.push({
              exported: true,
              kind: "function",
              line: lineNum,
              name: defMatch[1]!,
              signature: compactSignature(rawLine),
            });
          }
        }
      } else if (language === "shell") {
        const fnMatch =
          /^(?:function\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)/u.exec(trimmed);
        if (fnMatch) {
          declarations.push({
            exported: true,
            kind: "function",
            line: lineNum,
            name: fnMatch[1]!,
            signature: compactSignature(rawLine),
          });
        }
      } else if (language === "sql") {
        const sqlMatch =
          /^create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(table|view|function|procedure|index|trigger)\s+(?:if\s+not\s+exists\s+)?([A-Za-z0-9_."]+)/iu.exec(
            trimmed,
          );
        if (sqlMatch) {
          declarations.push({
            exported: true,
            kind: /function|procedure|trigger/iu.test(sqlMatch[1]!)
              ? "function"
              : "object",
            line: lineNum,
            name: sqlMatch[2]!.replace(/"/gu, ""),
            signature: compactSignature(rawLine),
          });
        }
      }
    }

    const { closes, opens } = countBraces(line);
    braceDepth = Math.max(0, braceDepth + opens - closes);
    if (activeContainer && braceDepth <= activeContainer.startDepth) {
      activeContainer = null;
    }
  }

  return declarations;
}

function extractOtherLanguageImports(
  source: string,
  language: Exclude<IndexedLanguageV1, "javascript" | "python" | "typescript">,
): readonly {
  readonly importedNames: readonly string[];
  readonly line: number;
  readonly specifier: string;
}[] {
  const cleaned =
    language === "ruby" || language === "shell"
      ? stripCommentsPreservingLines(source, "python")
      : stripCommentsKeepStrings(source);
  const lines = cleaned.split(/\r?\n/u);
  const imports: {
    readonly importedNames: readonly string[];
    readonly line: number;
    readonly specifier: string;
  }[] = [];

  if (language === "go") {
    let inImportBlock = false;
    for (let idx = 0; idx < lines.length; idx += 1) {
      const trimmed = lines[idx]!.trim();
      const lineNum = idx + 1;
      if (inImportBlock) {
        if (trimmed === ")") {
          inImportBlock = false;
          continue;
        }
        const m = /^(?:[A-Za-z_.]+\s+)?["`]([^"`]+)["`]/u.exec(trimmed);
        if (m) {
          const specifier = m[1]!;
          const shortName = specifier.split("/").pop();
          imports.push({
            importedNames: shortName ? [shortName] : [],
            line: lineNum,
            specifier,
          });
        }
        continue;
      }
      if (/^import\s*\($/u.test(trimmed)) {
        inImportBlock = true;
        continue;
      }
      const single = /^import\s+(?:[A-Za-z_.]+\s+)?["`]([^"`]+)["`]/u.exec(
        trimmed,
      );
      if (single) {
        const specifier = single[1]!;
        const shortName = specifier.split("/").pop();
        imports.push({
          importedNames: shortName ? [shortName] : [],
          line: lineNum,
          specifier,
        });
      }
    }
    return imports;
  }

  if (language === "rust") {
    for (let idx = 0; idx < lines.length; idx += 1) {
      const trimmed = lines[idx]!.trim();
      const m = /^(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);/u.exec(trimmed);
      if (!m) continue;
      const specifier = m[1]!.trim();
      const leaf = /\{([^}]+)\}/u.exec(specifier);
      const importedNames = leaf
        ? leaf[1]!
            .split(",")
            .map(
              (part) =>
                part
                  .trim()
                  .split(/\s+as\s+/u)
                  .pop()
                  ?.trim() ?? "",
            )
            .filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name))
        : [
            specifier
              .split("::")
              .pop()
              ?.split(/\s+as\s+/u)
              .pop()
              ?.trim() ?? "",
          ].filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name));
      imports.push({ importedNames, line: idx + 1, specifier });
    }
    return imports;
  }

  if (language === "kotlin" || language === "java") {
    for (let idx = 0; idx < lines.length; idx += 1) {
      const trimmed = lines[idx]!.trim();
      const m = /^import\s+(?:static\s+)?([A-Za-z0-9_.*]+)\s*;?/u.exec(trimmed);
      if (!m) continue;
      const specifier = m[1]!;
      const leaf = specifier.split(".").pop();
      imports.push({
        importedNames: leaf && leaf !== "*" ? [leaf] : [],
        line: idx + 1,
        specifier,
      });
    }
    return imports;
  }

  return imports;
}

function extractIdentifiersFromSource(source: string): {
  readonly searchCorpusLower: string;
  readonly uniqueIdentifiers: ReadonlySet<string>;
} {
  const uniqueIdentifiers = new Set<string>();
  const splitTokens = new Set<string>();
  const idRe = /\b[A-Za-z_$][A-Za-z0-9_$]{1,80}\b/gu;
  let match: RegExpExecArray | null;
  while ((match = idRe.exec(source)) !== null) {
    const token = match[0];
    if (CONTROL_KEYWORDS.has(token)) continue;
    uniqueIdentifiers.add(token);
    if (splitTokens.size < 1_500) {
      for (const piece of tokenizeIdentifierOrText(token)) {
        splitTokens.add(piece);
      }
    }
  }
  return {
    searchCorpusLower: Array.from(splitTokens).join(" "),
    uniqueIdentifiers,
  };
}

function parseSourceForIndex(
  content: string,
  language: IndexedLanguageV1,
): {
  readonly declarations: readonly IndexedDeclarationV1[];
  readonly lineCount: number;
  readonly rawImports: readonly {
    readonly importedNames: readonly string[];
    readonly line: number;
    readonly specifier: string;
  }[];
  readonly searchCorpusLower: string;
  readonly uniqueIdentifiers: ReadonlySet<string>;
} {
  const lineCount = content.split(/\r?\n/u).length;
  let declarations: readonly IndexedDeclarationV1[];
  let rawImports: readonly {
    readonly importedNames: readonly string[];
    readonly line: number;
    readonly specifier: string;
  }[];

  if (language === "typescript" || language === "javascript") {
    const parsed = extractTsJsDeclarationsAndImports(content);
    declarations = parsed.declarations;
    rawImports = parsed.rawImports;
  } else if (language === "python") {
    const parsed = extractPythonDeclarationsAndImports(content);
    declarations = parsed.declarations;
    rawImports = parsed.rawImports;
  } else {
    declarations = extractOtherLanguageDeclarations(content, language);
    rawImports = extractOtherLanguageImports(content, language);
  }

  const { searchCorpusLower, uniqueIdentifiers } =
    extractIdentifiersFromSource(content);

  return {
    declarations,
    lineCount,
    rawImports,
    searchCorpusLower,
    uniqueIdentifiers,
  };
}

async function discoverWorkspacePackages(
  canonicalRoot: string,
  packageJsonPaths: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const map = new Map<string, string>();
  await Promise.all(
    packageJsonPaths.slice(0, 200).map(async (pkgJsonPath) => {
      const text = await readSafeBoundedSource(
        canonicalRoot,
        pkgJsonPath,
        64 * 1024,
      );
      if (!text) return;
      try {
        const parsed = JSON.parse(text) as { name?: unknown };
        if (typeof parsed.name === "string" && parsed.name.trim()) {
          const dirRel = toPosixPath(
            relative(canonicalRoot, dirname(pkgJsonPath)),
          );
          if (dirRel && !dirRel.startsWith("..")) {
            map.set(parsed.name.trim(), dirRel);
          }
        }
      } catch {
        // Ignore malformed package.json files.
      }
    }),
  );
  return map;
}

function resolveImportTarget(
  fromRelativePath: string,
  specifier: string,
  language: IndexedLanguageV1,
  knownPaths: ReadonlySet<string>,
  packageDirByName: ReadonlyMap<string, string>,
): {
  readonly resolvedPackageDir?: string;
  readonly resolvedPath?: string;
} {
  if (language === "python") {
    const leading = /^\.+/u.exec(specifier)?.[0].length ?? 0;
    let base: string | undefined;
    if (leading > 0) {
      const rest = specifier.slice(leading).replace(/\./gu, "/");
      const up = "../".repeat(Math.max(0, leading - 1));
      base = normalizeWorkspaceRelativePath(
        join(dirname(fromRelativePath), up, rest),
      );
    } else {
      base = normalizeWorkspaceRelativePath(specifier.replace(/\./gu, "/"));
    }
    if (!base) return {};
    for (const candidate of [`${base}.py`, `${base}/__init__.py`]) {
      if (knownPaths.has(candidate)) return { resolvedPath: candidate };
    }
    return {};
  }

  // Relative JS/TS import (handles TypeScript ESM `.js` -> `.ts`/`.tsx` mapping).
  if (specifier.startsWith(".")) {
    const rawTarget = normalizeWorkspaceRelativePath(
      join(dirname(fromRelativePath), specifier),
    );
    if (!rawTarget) return {};
    if (knownPaths.has(rawTarget)) return { resolvedPath: rawTarget };

    const stripped = rawTarget.replace(/\.(?:[cm]?js|jsx)$/u, "");
    const candidates = [
      stripped,
      ...JS_TS_EXTENSIONS.map((ext) => `${stripped}${ext}`),
      ...JS_TS_EXTENSIONS.map((ext) => `${stripped}/index${ext}`),
    ];
    for (const candidate of candidates) {
      if (knownPaths.has(candidate)) return { resolvedPath: candidate };
    }
    return {};
  }

  // Workspace package import (e.g. `@teyrin/chat-runtime` or `@teyrin/chat-runtime/foo`).
  for (const [pkgName, pkgDir] of packageDirByName.entries()) {
    if (specifier === pkgName) {
      const entryCandidates = [
        `${pkgDir}/src/index.ts`,
        `${pkgDir}/src/index.tsx`,
        `${pkgDir}/src/index.js`,
        `${pkgDir}/index.ts`,
        `${pkgDir}/index.js`,
      ];
      for (const candidate of entryCandidates) {
        if (knownPaths.has(candidate)) {
          return { resolvedPackageDir: pkgDir, resolvedPath: candidate };
        }
      }
      return { resolvedPackageDir: pkgDir };
    }
    if (specifier.startsWith(`${pkgName}/`)) {
      const sub = specifier.slice(pkgName.length + 1);
      const stripped = sub.replace(/\.(?:[cm]?js|jsx)$/u, "");
      const candidates = [
        `${pkgDir}/${sub}`,
        `${pkgDir}/src/${stripped}.ts`,
        `${pkgDir}/src/${stripped}.tsx`,
        `${pkgDir}/src/${stripped}/index.ts`,
        `${pkgDir}/${stripped}.ts`,
        `${pkgDir}/${stripped}.js`,
      ];
      for (const candidate of candidates) {
        if (knownPaths.has(candidate)) {
          return { resolvedPackageDir: pkgDir, resolvedPath: candidate };
        }
      }
      return { resolvedPackageDir: pkgDir };
    }
  }

  return {};
}

/**
 * Walks the full candidate file tree inside `workspaceRoot` (or `subpath`)
 * BEFORE applying any context or chunk cap, and returns a fast mtime/size-cached
 * symbol, import, and file-role index.
 */
export async function buildWorkspaceSymbolIndex(
  workspaceRoot: string,
  options: WorkspaceIndexOptionsV1 = {},
): Promise<WorkspaceSymbolIndexV1> {
  const startedAt = performance.now();
  const maxFileBytes = clampInt(
    options.maxFileBytes,
    DEFAULT_MAX_FILE_BYTES,
    1024,
    2 * 1024 * 1024,
  );
  const maxIndexFiles = clampInt(
    options.maxIndexFiles,
    DEFAULT_MAX_INDEX_FILES,
    1,
    HARD_MAX_INDEX_FILES,
  );

  const canonicalRoot = await resolveCanonicalRoot(workspaceRoot);
  const scanRoot = await resolveSafeSubpath(canonicalRoot, options.subpath);
  const {
    files: discovered,
    packageJsonPaths,
    truncated,
  } = await walkAllCandidateFiles(
    canonicalRoot,
    scanRoot,
    maxIndexFiles,
    options.signal,
  );

  const packageDirByName = await discoverWorkspacePackages(
    canonicalRoot,
    packageJsonPaths,
  );

  const knownPaths = new Set<string>(
    discovered.map((item) => item.relativePath),
  );
  const indexedFiles: IndexedSourceFileV1[] = [];

  for (let i = 0; i < discovered.length; i += READ_BATCH_SIZE) {
    options.signal?.throwIfAborted();
    const batch = discovered.slice(i, i + READ_BATCH_SIZE);
    const parsedBatch = await Promise.all(
      batch.map(async (item): Promise<IndexedSourceFileV1 | undefined> => {
        const info = await lstat(item.absolutePath).catch(() => undefined);
        if (!info || info.isSymbolicLink() || !info.isFile()) return undefined;
        if (info.size === 0 || info.size > maxFileBytes) return undefined;

        let parsed = getCachedParsedFile(
          item.absolutePath,
          info.mtimeMs,
          info.ctimeMs,
          info.size,
          info.ino,
          maxFileBytes,
        );
        let preloadedContent: string | undefined;
        let preloadedHash: string | undefined;
        const nowMs = Date.now();
        if (
          parsed &&
          (Math.abs(nowMs - info.mtimeMs) <= RECENT_MTIME_HASH_WINDOW_MS ||
            Math.abs(nowMs - info.ctimeMs) <= RECENT_MTIME_HASH_WINDOW_MS)
        ) {
          preloadedContent = await readSafeBoundedSource(
            canonicalRoot,
            item.absolutePath,
            maxFileBytes,
          );
          if (preloadedContent === undefined) return undefined;
          preloadedHash = sha256Hex(preloadedContent);
          if (preloadedHash !== parsed.contentSha256) {
            parsed = undefined;
          }
        }
        if (!parsed) {
          const content =
            preloadedContent ??
            (await readSafeBoundedSource(
              canonicalRoot,
              item.absolutePath,
              maxFileBytes,
            ));
          if (content === undefined) return undefined;
          const contentSha256 = preloadedHash ?? sha256Hex(content);
          const fresh = parseSourceForIndex(content, item.language);
          parsed = {
            contentSha256,
            ctimeMs: info.ctimeMs,
            declarations: fresh.declarations,
            ino: info.ino,
            lineCount: fresh.lineCount,
            maxFileBytes,
            mtimeMs: info.mtimeMs,
            rawImports: fresh.rawImports,
            searchCorpusLower: fresh.searchCorpusLower,
            size: info.size,
            uniqueIdentifiers: fresh.uniqueIdentifiers,
          };
          rememberParsedFile(item.absolutePath, parsed);
        }

        const classification = classifyFileRole(item.relativePath);
        const imports: IndexedImportV1[] = parsed.rawImports.map((imp) => {
          const resolved = resolveImportTarget(
            item.relativePath,
            imp.specifier,
            item.language,
            knownPaths,
            packageDirByName,
          );
          return {
            importedNames: imp.importedNames,
            line: imp.line,
            ...(resolved.resolvedPackageDir
              ? { resolvedPackageDir: resolved.resolvedPackageDir }
              : {}),
            ...(resolved.resolvedPath
              ? { resolvedPath: resolved.resolvedPath }
              : {}),
            specifier: imp.specifier,
          };
        });

        return {
          absolutePath: item.absolutePath,
          ctimeMs: parsed.ctimeMs,
          declarations: parsed.declarations,
          imports,
          isEntrypoint: classification.isEntrypoint,
          isSrcPath: classification.isSrcPath,
          language: item.language,
          lineCount: parsed.lineCount,
          mtimeMs: parsed.mtimeMs,
          packageArea: classification.packageArea,
          pathTokensLower: tokenizeIdentifierOrText(item.relativePath),
          relativePath: item.relativePath,
          role: classification.role,
          searchCorpusLower: parsed.searchCorpusLower,
          size: parsed.size,
          uniqueIdentifiers: parsed.uniqueIdentifiers,
        };
      }),
    );

    for (const file of parsedBatch) {
      if (file) indexedFiles.push(file);
    }
  }

  const byPath = new Map<string, IndexedSourceFileV1>();
  const importersMutable = new Map<string, Set<string>>();
  for (const file of indexedFiles) {
    byPath.set(file.relativePath, file);
  }
  for (const file of indexedFiles) {
    for (const imp of file.imports) {
      if (imp.resolvedPath && byPath.has(imp.resolvedPath)) {
        const set = importersMutable.get(imp.resolvedPath) ?? new Set<string>();
        set.add(file.relativePath);
        importersMutable.set(imp.resolvedPath, set);
      }
    }
  }
  const importersByPath = new Map<string, readonly string[]>();
  for (const [target, importers] of importersMutable.entries()) {
    importersByPath.set(target, Array.from(importers).sort());
  }

  return {
    byPath,
    canonicalRoot,
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
    files: indexedFiles,
    importersByPath,
    packageDirByName,
    truncated,
  };
}

function normalizeSeedPath(
  rawPath: string,
  canonicalRoot: string,
  byPath: ReadonlyMap<string, IndexedSourceFileV1>,
): string | undefined {
  const cleaned = rawPath
    .trim()
    .replace(/^["'`(]+|["'`):,;]+$/gu, "")
    .replace(/:\d+(?::\d+)?$/u, "")
    .replace(/\\/gu, "/");
  if (!cleaned) return undefined;

  const direct = normalizeWorkspaceRelativePath(cleaned);
  if (direct && byPath.has(direct)) return direct;

  const normRootPosix = toPosixPath(canonicalRoot).replace(/\/+$/u, "");
  if (cleaned.toLowerCase().startsWith(`${normRootPosix.toLowerCase()}/`)) {
    const stripped = normalizeWorkspaceRelativePath(
      cleaned.slice(normRootPosix.length + 1),
    );
    if (stripped && byPath.has(stripped)) return stripped;
  }

  // Match suffix against known indexed paths (useful for stack traces from worktrees/CI).
  const suffixNeedle = cleaned.replace(/^\/+/u, "");
  if (suffixNeedle.includes("/")) {
    for (const candidate of byPath.keys()) {
      if (
        suffixNeedle === candidate ||
        suffixNeedle.endsWith(`/${candidate}`)
      ) {
        return candidate;
      }
    }
  }
  return direct;
}

/**
 * Extracts file paths, symbol identifiers, and lexical query tokens from a
 * query, task description, changed paths list, and error/stack-trace text.
 */
export function extractLookupSeeds(
  options: LookupSeedOptionsV1,
  index?: WorkspaceSymbolIndexV1,
): ExtractedLookupSeedsV1 {
  const combinedText = [options.query, options.task, options.errorText]
    .filter(
      (part): part is string =>
        typeof part === "string" && part.trim().length > 0,
    )
    .join("\n");
  const primaryQuery = (options.query ?? options.task ?? "").trim();
  const primaryQueryLower = primaryQuery.toLowerCase();
  const isSingleIdentifierQuery =
    primaryQuery.length >= 2 &&
    /^[A-Za-z_$][A-Za-z0-9_$.]*$/u.test(primaryQuery);

  const seedPathsSet = new Set<string>();
  const canonicalRoot = index?.canonicalRoot ?? "";
  const byPath = index?.byPath ?? new Map<string, IndexedSourceFileV1>();

  if (options.changedPaths) {
    for (const raw of options.changedPaths) {
      const normalized = normalizeSeedPath(raw, canonicalRoot, byPath);
      if (normalized) seedPathsSet.add(normalized);
    }
  }

  // Extract file path references from query, task, and stack traces/errors.
  const pathPattern =
    /(?:[A-Za-z0-9_.@/-]+\/(?:[A-Za-z0-9_.@-]+\/)*[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|mts|cts|py|go|rs|kt|java))(?:[:(]\d+(?::\d+)?\)?)?/gu;
  let pathMatch: RegExpExecArray | null;
  while ((pathMatch = pathPattern.exec(combinedText)) !== null) {
    const normalized = normalizeSeedPath(pathMatch[0], canonicalRoot, byPath);
    if (normalized) seedPathsSet.add(normalized);
  }

  const symbolCandidatesSet = new Set<string>();
  if (isSingleIdentifierQuery) {
    symbolCandidatesSet.add(primaryQuery);
    if (primaryQuery.includes(".")) {
      for (const piece of primaryQuery.split(".")) {
        if (piece.length >= 2) symbolCandidatesSet.add(piece);
      }
    }
  }

  // Stack trace function frames: `at runIndependentVerifier (file:line:col)`
  const stackFrameRe =
    /\bat\s+(?:async\s+)?([A-Za-z_$][A-Za-z0-9_$.]{2,})\s*\(/gu;
  let frameMatch: RegExpExecArray | null;
  while ((frameMatch = stackFrameRe.exec(combinedText)) !== null) {
    const rawSym = frameMatch[1]!;
    if (!CONTROL_KEYWORDS.has(rawSym)) {
      symbolCandidatesSet.add(rawSym);
      const last = rawSym.split(".").pop();
      if (last && last.length >= 2) symbolCandidatesSet.add(last);
    }
  }

  // Code-like identifiers (camelCase, PascalCase, snake_case, SCREAMING_CASE, backticked).
  const identRe =
    /`([A-Za-z_$][A-Za-z0-9_$.]{2,80})`|\b([A-Za-z_$][A-Za-z0-9_$]{2,80})\b/gu;
  let idMatch: RegExpExecArray | null;
  while ((idMatch = identRe.exec(combinedText)) !== null) {
    const candidate = idMatch[1] ?? idMatch[2];
    if (!candidate) continue;
    const lower = candidate.toLowerCase();
    if (CONTROL_KEYWORDS.has(lower) || QUERY_STOPWORDS.has(lower)) continue;
    const looksLikeCodeIdentifier =
      Boolean(idMatch[1]) ||
      /[a-z][A-Z]/u.test(candidate) ||
      /^[A-Z][a-z]+[A-Z]/u.test(candidate) ||
      candidate.includes("_") ||
      candidate.includes(".");
    if (looksLikeCodeIdentifier) {
      symbolCandidatesSet.add(candidate);
    }
  }

  const rawTokens = tokenizeIdentifierOrText(combinedText);
  const queryTokens = rawTokens.filter((tok) => !QUERY_STOPWORDS.has(tok));
  const effectiveTokens =
    queryTokens.length > 0 ? queryTokens : rawTokens.slice(0, 12);

  const explicitlyRequestsTests =
    /(?:\.test\.|\.spec\.|\btests?-main\b|\bunit\s+tests?\b|\btest\s+file\b|\btest\s+suite\b|\bplaywright\s+test\b)/iu.test(
      primaryQuery,
    );
  const explicitlyRequestsScripts =
    /(?:\bscripts\/|\blive-[a-z-]+-check\b|\bscript\b|\bcli\s+script\b)/iu.test(
      primaryQuery,
    );

  return {
    explicitlyRequestsScripts,
    explicitlyRequestsTests,
    isSingleIdentifierQuery,
    primaryQueryLower,
    queryTokens: effectiveTokens,
    seedPaths: Array.from(seedPathsSet),
    symbolCandidates: Array.from(symbolCandidatesSet),
  };
}

function roleScoreForRetrieval(
  file: IndexedSourceFileV1,
  seeds: ExtractedLookupSeedsV1,
): number {
  switch (file.role) {
    case "implementation":
      return file.isSrcPath ? 35 : 20;
    case "entrypoint":
      return file.isSrcPath ? 32 : 18;
    case "script":
      return seeds.explicitlyRequestsScripts ? 15 : -25;
    case "config":
      return -30;
    case "test":
      return seeds.explicitlyRequestsTests ? 15 : -40;
  }
}

function scoreDeclarationAgainstSeeds(
  decl: IndexedDeclarationV1,
  file: IndexedSourceFileV1,
  seeds: ExtractedLookupSeedsV1,
  seedPathSet: ReadonlySet<string>,
  seedNeighborPaths: ReadonlySet<string>,
): number {
  const name = decl.name;
  const nameLower = name.toLowerCase();
  const qualified = decl.container ? `${decl.container}.${name}` : name;
  const qualifiedLower = qualified.toLowerCase();

  let matchScore = 0;

  if (seeds.isSingleIdentifierQuery && seeds.primaryQueryLower) {
    const rawPrimary = seeds.symbolCandidates[0] ?? "";
    if (name === rawPrimary || qualified === rawPrimary) {
      matchScore = Math.max(matchScore, 130);
    } else if (
      nameLower === seeds.primaryQueryLower ||
      qualifiedLower === seeds.primaryQueryLower
    ) {
      matchScore = Math.max(matchScore, 115);
    } else if (
      nameLower.startsWith(seeds.primaryQueryLower) ||
      qualifiedLower.startsWith(seeds.primaryQueryLower)
    ) {
      matchScore = Math.max(matchScore, 75);
    } else if (
      nameLower.includes(seeds.primaryQueryLower) ||
      qualifiedLower.includes(seeds.primaryQueryLower)
    ) {
      matchScore = Math.max(matchScore, 52);
    }
  }

  for (const sym of seeds.symbolCandidates) {
    const symLower = sym.toLowerCase();
    if (name === sym || qualified === sym) {
      matchScore = Math.max(matchScore, 125);
    } else if (nameLower === symLower || qualifiedLower === symLower) {
      matchScore = Math.max(matchScore, 110);
    } else if (
      symLower.length >= 4 &&
      (nameLower.startsWith(symLower) || qualifiedLower.startsWith(symLower))
    ) {
      matchScore = Math.max(matchScore, 68);
    } else if (
      symLower.length >= 4 &&
      (nameLower.includes(symLower) || qualifiedLower.includes(symLower))
    ) {
      matchScore = Math.max(matchScore, 46);
    }
  }

  if (matchScore === 0 && seeds.queryTokens.length > 0) {
    const declTokens = new Set(tokenizeIdentifierOrText(qualified));
    let overlap = 0;
    for (const token of seeds.queryTokens) {
      if (declTokens.has(token) || nameLower.includes(token)) {
        overlap += 1;
      }
    }
    if (overlap > 0) {
      const ratio = overlap / seeds.queryTokens.length;
      if (overlap >= 2 || ratio >= 0.5) {
        matchScore = Math.round(24 + ratio * 38);
      } else if (seeds.queryTokens.length === 1) {
        matchScore = 30;
      }
    }
  }

  if (matchScore === 0) return 0;

  let score = matchScore;
  if (decl.kind === "reexport") {
    score -= 32;
  } else if (
    decl.kind === "class" ||
    decl.kind === "function" ||
    decl.kind === "interface" ||
    decl.kind === "type" ||
    decl.kind === "enum" ||
    decl.kind === "struct" ||
    decl.kind === "trait"
  ) {
    score += 8;
  } else if (decl.kind === "method") {
    score += 4;
  }

  if (decl.exported) score += 6;
  score += roleScoreForRetrieval(file, seeds);
  if (seedPathSet.has(file.relativePath)) score += 30;
  else if (seedNeighborPaths.has(file.relativePath)) score += 12;

  return score;
}

/**
 * Ranks ALL declarations across the indexed repository before applying any
 * result limit, strongly preferring real implementation definitions in `src/`
 * over tests, scripts, re-exports, and unrelated files.
 */
export function rankWorkspaceDeclarations(
  index: WorkspaceSymbolIndexV1,
  options: LookupSeedOptionsV1,
  maxResults = 24,
): readonly RankedDeclarationHitV1[] {
  const seeds = extractLookupSeeds(options, index);
  const seedPathSet = new Set(seeds.seedPaths);
  const seedNeighborPaths = new Set<string>();
  for (const seedPath of seeds.seedPaths) {
    const file = index.byPath.get(seedPath);
    if (file) {
      for (const imp of file.imports) {
        if (imp.resolvedPath) seedNeighborPaths.add(imp.resolvedPath);
      }
    }
    for (const importer of index.importersByPath.get(seedPath) ?? []) {
      seedNeighborPaths.add(importer);
    }
  }

  const hits: RankedDeclarationHitV1[] = [];
  for (const file of index.files) {
    for (const decl of file.declarations) {
      const score = scoreDeclarationAgainstSeeds(
        decl,
        file,
        seeds,
        seedPathSet,
        seedNeighborPaths,
      );
      if (score > 0) {
        hits.push({
          declaration: decl,
          path: file.relativePath,
          role: file.role,
          score,
        });
      }
    }
  }

  hits.sort(
    (left, right) =>
      right.score - left.score ||
      left.path.localeCompare(right.path) ||
      left.declaration.line - right.declaration.line,
  );
  return hits.slice(0, maxResults);
}

function unseededStructuralScore(
  file: IndexedSourceFileV1,
  importerCount: number,
): number {
  let score = 0;
  switch (file.role) {
    case "entrypoint":
      score += file.isSrcPath ? 62 : 48;
      break;
    case "implementation":
      score += file.isSrcPath ? 54 : 36;
      break;
    case "script":
      score += 4;
      break;
    case "config":
      score += 2;
      break;
    case "test":
      score -= 20;
      break;
  }

  // Reward core architectural modules imported by many other files.
  score += Math.min(35, importerCount * 4);

  const exportedCount = file.declarations.filter(
    (d) => d.exported && d.kind !== "reexport",
  ).length;
  if (exportedCount > 0) {
    score += Math.min(18, 6 + Math.round(Math.log2(exportedCount + 1) * 4));
  } else if (file.declarations.length > 0) {
    score += 3;
  }

  // Slight preference for primary app implementation directories over ancillary files.
  if (/^apps\/[^/]+\/src\/(?:main|renderer)\//iu.test(file.relativePath)) {
    score += 12;
  } else if (/^packages\/[^/]+\/src\//iu.test(file.relativePath)) {
    score += 6;
  }

  return score;
}

/**
 * Ranks ALL candidate files in the workspace BEFORE applying any file or chunk
 * cap. Works both for seeded queries (task/symbol/changedPaths/errorText) and
 * unseeded default repo maps (structural importance + workspace-area diversity).
 */
export function rankWorkspaceFiles(
  index: WorkspaceSymbolIndexV1,
  options: LookupSeedOptionsV1 = {},
): readonly RankedWorkspaceFileV1[] {
  const hasSeed =
    Boolean(options.query?.trim()) ||
    Boolean(options.task?.trim()) ||
    Boolean(options.errorText?.trim()) ||
    Boolean(options.changedPaths && options.changedPaths.length > 0);

  if (!hasSeed) {
    const scored = index.files.map((file) => {
      const importerCount =
        index.importersByPath.get(file.relativePath)?.length ?? 0;
      return {
        file,
        matchedDeclarations: [] as readonly IndexedDeclarationV1[],
        score: unseededStructuralScore(file, importerCount),
      };
    });
    scored.sort(
      (left, right) =>
        right.score - left.score ||
        left.file.relativePath.localeCompare(right.file.relativePath),
    );
    return scored;
  }

  const seeds = extractLookupSeeds(options, index);
  const seedPathSet = new Set(seeds.seedPaths);
  const seedNeighborPaths = new Set<string>();
  for (const seedPath of seeds.seedPaths) {
    const seedFile = index.byPath.get(seedPath);
    if (seedFile) {
      for (const imp of seedFile.imports) {
        if (imp.resolvedPath) seedNeighborPaths.add(imp.resolvedPath);
      }
    }
    for (const importer of index.importersByPath.get(seedPath) ?? []) {
      seedNeighborPaths.add(importer);
    }
  }

  const ranked: RankedWorkspaceFileV1[] = [];
  for (const file of index.files) {
    let bestDeclScore = 0;
    const matchedDeclarations: {
      readonly decl: IndexedDeclarationV1;
      readonly score: number;
    }[] = [];

    for (const decl of file.declarations) {
      const dScore = scoreDeclarationAgainstSeeds(
        decl,
        file,
        seeds,
        seedPathSet,
        seedNeighborPaths,
      );
      if (dScore > 0) {
        if (dScore > bestDeclScore) bestDeclScore = dScore;
        matchedDeclarations.push({ decl, score: dScore });
      }
    }

    let score = bestDeclScore;

    // Exact identifier occurrence in file body (callers / references).
    let exactIdHits = 0;
    for (const sym of seeds.symbolCandidates) {
      if (file.uniqueIdentifiers.has(sym)) {
        exactIdHits += 1;
      }
    }
    if (exactIdHits > 0) {
      const hitWeight =
        file.role === "implementation" || file.role === "entrypoint"
          ? 34
          : file.role === "script"
            ? 8
            : file.role === "test"
              ? seeds.explicitlyRequestsTests
                ? 30
                : 6
              : 4;
      score += Math.min(hitWeight * 2, hitWeight * exactIdHits);
    }

    // Path token & lexical corpus overlap.
    if (seeds.queryTokens.length > 0) {
      const pathTokenSet = new Set(file.pathTokensLower);
      let pathHits = 0;
      let corpusHits = 0;
      for (const token of seeds.queryTokens) {
        if (
          pathTokenSet.has(token) ||
          file.relativePath.toLowerCase().includes(token)
        ) {
          pathHits += 1;
        }
        if (file.searchCorpusLower.includes(token)) {
          corpusHits += 1;
        }
      }
      if (pathHits > 0) {
        score += Math.round((pathHits / seeds.queryTokens.length) * 36);
      }
      if (corpusHits > 0) {
        score += Math.round((corpusHits / seeds.queryTokens.length) * 28);
      }
    }

    // Explicit seed path and 1-hop import neighbor boosts.
    if (seedPathSet.has(file.relativePath)) {
      score += 65;
    } else if (seedNeighborPaths.has(file.relativePath)) {
      score += 24;
    }

    // Apply role weighting when file had no declaration match (declaration score already included role).
    if (bestDeclScore === 0) {
      score += roleScoreForRetrieval(file, seeds);
    }

    // Mild tie-breaker for structurally central files.
    const importerCount =
      index.importersByPath.get(file.relativePath)?.length ?? 0;
    score += Math.min(10, importerCount);

    matchedDeclarations.sort(
      (left, right) =>
        right.score - left.score || left.decl.line - right.decl.line,
    );

    ranked.push({
      file,
      matchedDeclarations: matchedDeclarations
        .slice(0, 6)
        .map((entry) => entry.decl),
      score,
    });
  }

  ranked.sort(
    (left, right) =>
      right.score - left.score ||
      left.file.relativePath.localeCompare(right.file.relativePath),
  );
  return ranked;
}

function classifyReferenceLine(
  trimmedLine: string,
  symbol: string,
): "call" | "import" | "reference" {
  if (/^\s*(?:import|export)\b/u.test(trimmedLine)) return "import";
  const escaped = escapeRegExp(symbol);
  if (
    new RegExp(
      `(?:\\bnew\\s+${escaped}\\b|\\b${escaped}\\s*(?:<[^>()]*>)?\\s*\\()`,
      "u",
    ).test(trimmedLine)
  ) {
    return "call";
  }
  return "reference";
}

async function collectCallersForSymbols(
  index: WorkspaceSymbolIndexV1,
  targetSymbols: readonly string[],
  definitionLinesByFile: ReadonlyMap<string, ReadonlySet<number>>,
  maxCallers: number,
  signal?: AbortSignal,
): Promise<readonly CodeLookupCallerV1[]> {
  if (targetSymbols.length === 0) return [];

  const candidateFiles = index.files.filter((file) =>
    targetSymbols.some((sym) => file.uniqueIdentifiers.has(sym)),
  );

  // Order implementation callers ahead of scripts and tests so budget goes to real callers.
  const roleOrder = (role: IndexedFileRoleV1): number => {
    switch (role) {
      case "implementation":
        return 0;
      case "entrypoint":
        return 1;
      case "script":
        return 2;
      case "test":
        return 3;
      case "config":
        return 4;
    }
  };
  candidateFiles.sort(
    (left, right) =>
      roleOrder(left.role) - roleOrder(right.role) ||
      left.relativePath.localeCompare(right.relativePath),
  );

  const callers: CodeLookupCallerV1[] = [];
  const patterns = targetSymbols.map((symbol) => ({
    pattern: new RegExp(
      `(?<![A-Za-z0-9_$])${escapeRegExp(symbol)}(?![A-Za-z0-9_$])`,
      "gu",
    ),
    symbol,
  }));

  const maxFilesToRead = Math.min(candidateFiles.length, 60);
  for (
    let i = 0;
    i < maxFilesToRead && callers.length < maxCallers * 3;
    i += READ_BATCH_SIZE
  ) {
    signal?.throwIfAborted();
    const batch = candidateFiles.slice(
      i,
      Math.min(maxFilesToRead, i + READ_BATCH_SIZE),
    );
    const contents = await Promise.all(
      batch.map((file) =>
        readSafeBoundedSource(
          index.canonicalRoot,
          file.absolutePath,
          DEFAULT_MAX_FILE_BYTES,
        ),
      ),
    );

    for (let j = 0; j < batch.length; j += 1) {
      const content = contents[j];
      if (content === undefined) continue;
      const file = batch[j]!;
      const declLines = definitionLinesByFile.get(file.relativePath);
      const lines = content.split(/\r?\n/u);
      let perFileCount = 0;

      for (
        let lineIdx = 0;
        lineIdx < lines.length && perFileCount < 4;
        lineIdx += 1
      ) {
        const lineNum = lineIdx + 1;
        if (declLines?.has(lineNum)) continue;
        const rawLine = lines[lineIdx]!;
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) {
          continue;
        }

        for (const { pattern, symbol } of patterns) {
          if (!rawLine.includes(symbol)) continue;
          pattern.lastIndex = 0;
          const match = pattern.exec(rawLine);
          if (!match) continue;
          const kind = classifyReferenceLine(trimmed, symbol);
          callers.push({
            column: match.index + 1,
            kind,
            line: lineNum,
            path: file.relativePath,
            role: file.role,
            snippet:
              trimmed.length > MAX_SNIPPET_CHARS
                ? `${trimmed.slice(0, MAX_SNIPPET_CHARS - 3)}...`
                : trimmed,
            symbol,
          });
          perFileCount += 1;
          break;
        }
      }
    }
  }

  const kindOrder = (kind: CodeLookupCallerV1["kind"]): number =>
    kind === "call" ? 0 : kind === "reference" ? 1 : 2;

  callers.sort(
    (left, right) =>
      roleOrder(left.role) - roleOrder(right.role) ||
      kindOrder(left.kind) - kindOrder(right.kind) ||
      left.path.localeCompare(right.path) ||
      left.line - right.line,
  );
  return callers.slice(0, maxCallers);
}

function fileStem(relativePath: string): string {
  const base = basename(relativePath).toLowerCase();
  return base
    .replace(/\.(?:test|spec|e2e|stories|mock|fixture)\.[a-z0-9]+$/u, "")
    .replace(/(?:_test|test|spec)\.[a-z0-9]+$/u, "")
    .replace(/\.[a-z0-9]+$/u, "");
}

function findRelatedTests(
  index: WorkspaceSymbolIndexV1,
  targetPaths: readonly string[],
  targetSymbols: readonly string[],
  maxTests: number,
): readonly CodeLookupRelatedTestV1[] {
  const targetPathSet = new Set(targetPaths);
  // 2-hop target set: files that import any target file (e.g., chat-loop.ts importing chat-loop-tools.ts).
  const oneHopImporters = new Set<string>();
  const targetPackageDirs = new Set<string>();
  const targetStems = new Set<string>();
  const targetStemTokens = new Set<string>();

  for (const targetPath of targetPaths) {
    const stem = fileStem(targetPath);
    if (stem.length >= 3) {
      targetStems.add(stem);
      for (const tok of tokenizeIdentifierOrText(stem)) {
        targetStemTokens.add(tok);
      }
    }
    for (const importer of index.importersByPath.get(targetPath) ?? []) {
      oneHopImporters.add(importer);
    }
    const parts = targetPath.split("/");
    if (parts.length >= 2 && (parts[0] === "apps" || parts[0] === "packages")) {
      targetPackageDirs.add(`${parts[0]}/${parts[1]}`);
    }
  }

  const scored: {
    readonly path: string;
    readonly reason: string;
    readonly score: number;
  }[] = [];

  for (const file of index.files) {
    if (file.role !== "test") continue;
    let score = 0;
    const reasons: string[] = [];

    // 1. Direct import of a target implementation file
    for (const imp of file.imports) {
      if (imp.resolvedPath && targetPathSet.has(imp.resolvedPath)) {
        score += 90;
        reasons.push(`imports ${basename(imp.resolvedPath)}`);
        break;
      }
    }

    // 2. 2-hop import (test imports a module or workspace package that imports the target file)
    if (score === 0) {
      for (const imp of file.imports) {
        if (imp.resolvedPath && oneHopImporters.has(imp.resolvedPath)) {
          score += 55;
          reasons.push(`imports ${basename(imp.resolvedPath)} (caller)`);
          break;
        }
        if (
          imp.resolvedPackageDir &&
          targetPackageDirs.has(imp.resolvedPackageDir)
        ) {
          score += 32;
          reasons.push(`imports ${imp.specifier}`);
          break;
        }
      }
    }

    // 3. Exact symbol reference in test body
    for (const sym of targetSymbols) {
      if (file.uniqueIdentifiers.has(sym)) {
        score += 60;
        reasons.push(`references ${sym}`);
        break;
      }
    }

    // 4. Matching filename stem
    const testStem = fileStem(file.relativePath);
    if (targetStems.has(testStem)) {
      score += 50;
      reasons.push("matching test name");
    } else if (targetStemTokens.size > 0) {
      const testTokens = tokenizeIdentifierOrText(testStem);
      let shared = 0;
      for (const tok of testTokens) {
        if (targetStemTokens.has(tok)) shared += 1;
      }
      if (shared >= 2) {
        score += 24;
        reasons.push("shared module stem");
      } else if (shared === 1 && testTokens.length <= 2) {
        score += 12;
      }
    }

    // 5. Same package/app directory bonus (only if already linked or matching)
    const parts = file.relativePath.split("/");
    const testPkg =
      parts.length >= 2 && (parts[0] === "apps" || parts[0] === "packages")
        ? `${parts[0]}/${parts[1]}`
        : "";
    if (testPkg && targetPackageDirs.has(testPkg)) {
      if (score > 0) {
        score += 15;
      } else if (targetPaths.some((p) => p.startsWith(`${testPkg}/`))) {
        // Fallback so packages with private helpers still surface in-package tests
        score += 10;
        reasons.push(`same package (${testPkg})`);
      }
    }

    if (score > 0) {
      scored.push({
        path: file.relativePath,
        reason: reasons.slice(0, 2).join(", ") || "related test",
        score,
      });
    }
  }

  scored.sort(
    (left, right) =>
      right.score - left.score || left.path.localeCompare(right.path),
  );
  return scored
    .slice(0, maxTests)
    .map(({ path, reason }) => ({ path, reason }));
}

function collectKeyImports(
  index: WorkspaceSymbolIndexV1,
  targetPaths: readonly string[],
  maxImports: number,
): readonly CodeLookupImportV1[] {
  const results: CodeLookupImportV1[] = [];
  const seen = new Set<string>();

  for (const targetPath of targetPaths.slice(0, 3)) {
    const file = index.byPath.get(targetPath);
    if (!file) continue;
    // Prefer resolved local/workspace imports first, then external imports.
    const sortedImports = [...file.imports].sort((left, right) => {
      const leftLocal = left.resolvedPath || left.resolvedPackageDir ? 0 : 1;
      const rightLocal = right.resolvedPath || right.resolvedPackageDir ? 0 : 1;
      return leftLocal - rightLocal || left.line - right.line;
    });
    for (const imp of sortedImports) {
      const key = `${targetPath}\0${imp.specifier}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        fromPath: targetPath,
        importedNames: imp.importedNames.slice(0, 6),
        ...(imp.resolvedPath ? { resolvedPath: imp.resolvedPath } : {}),
        specifier: imp.specifier,
      });
      if (results.length >= maxImports) return results;
    }
  }

  return results;
}

/**
 * Single compact read-only code lookup returning ranked implementation-first
 * Definitions, Key Callers/References, Related Tests, and Key Imports in one call.
 */
export async function lookupWorkspaceCode(
  workspaceRoot: string,
  options: CodeLookupOptionsV1,
): Promise<CodeLookupResultV1> {
  const startedAt = performance.now();
  const cleanQuery = options.query.trim();
  if (!cleanQuery || cleanQuery.length > 500 || cleanQuery.includes("\0")) {
    throw new TypeError(
      "code.lookup requires a non-empty query (up to 500 characters).",
    );
  }
  const maxResults = clampInt(
    options.maxResults,
    DEFAULT_LOOKUP_RESULTS,
    1,
    HARD_LOOKUP_RESULTS,
  );

  const index = await buildWorkspaceSymbolIndex(workspaceRoot, {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.subpath ? { subpath: options.subpath } : {}),
  });

  const seedInput: LookupSeedOptionsV1 = {
    ...(options.changedPaths ? { changedPaths: options.changedPaths } : {}),
    ...(options.errorText ? { errorText: options.errorText } : {}),
    query: cleanQuery,
  };
  const seeds = extractLookupSeeds(seedInput, index);

  const rawRankedDecls = rankWorkspaceDeclarations(
    index,
    seedInput,
    maxResults,
  );
  const topDeclScore = rawRankedDecls[0]?.score ?? 0;
  // When a single-identifier query has an exact declaration match, prune weak
  // incidental token-only matches so Definitions, Callers, Tests, and Imports
  // stay focused on the actual symbol rather than unrelated files.
  const rankedDecls =
    seeds.isSingleIdentifierQuery && topDeclScore >= 130
      ? rawRankedDecls.filter((hit) => hit.score >= topDeclScore - 55)
      : rawRankedDecls;
  const rankedFiles = rankWorkspaceFiles(index, seedInput);

  const definitions: CodeLookupDefinitionV1[] = rankedDecls.map((hit) => ({
    ...(hit.declaration.container
      ? { container: hit.declaration.container }
      : {}),
    exported: hit.declaration.exported,
    kind: hit.declaration.kind,
    line: hit.declaration.line,
    name: hit.declaration.name,
    path: hit.path,
    role: hit.role,
    signature: hit.declaration.signature,
  }));

  const definitionLinesByFile = new Map<string, Set<number>>();
  for (const def of definitions) {
    const set = definitionLinesByFile.get(def.path) ?? new Set<number>();
    set.add(def.line);
    definitionLinesByFile.set(def.path, set);
  }

  const targetSymbols: string[] = [];
  const pushSymbol = (name: string) => {
    if (
      name.length >= 2 &&
      /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name) &&
      !targetSymbols.includes(name)
    ) {
      targetSymbols.push(name);
    }
  };
  if (seeds.isSingleIdentifierQuery) {
    const leaf = cleanQuery.split(".").pop() ?? cleanQuery;
    pushSymbol(leaf);
  }
  if (targetSymbols.length === 0) {
    for (const def of definitions.slice(0, 3)) {
      pushSymbol(def.name);
    }
    for (const candidate of seeds.symbolCandidates.slice(0, 3)) {
      const leaf = candidate.split(".").pop() ?? candidate;
      pushSymbol(leaf);
    }
  }

  const targetPaths: string[] = [];
  const pushPath = (path: string) => {
    if (!targetPaths.includes(path)) targetPaths.push(path);
  };
  for (const def of definitions.slice(0, 4)) {
    pushPath(def.path);
  }
  for (const seedPath of seeds.seedPaths.slice(0, 4)) {
    pushPath(seedPath);
  }
  if (targetPaths.length === 0) {
    for (const ranked of rankedFiles.slice(0, 4)) {
      if (ranked.score > 40) pushPath(ranked.file.relativePath);
    }
  }

  const callers = await collectCallersForSymbols(
    index,
    targetSymbols.slice(0, 3),
    definitionLinesByFile,
    Math.min(maxResults + 4, 15),
    options.signal,
  );
  const relatedTests = findRelatedTests(
    index,
    targetPaths.slice(0, 6),
    targetSymbols.slice(0, 4),
    Math.min(maxResults, 8),
  );
  const imports = collectKeyImports(
    index,
    targetPaths.slice(0, 3),
    Math.min(maxResults + 4, 12),
  );
  const candidateFiles = rankedFiles
    .filter((entry) => entry.score > 0)
    .slice(0, maxResults)
    .map((entry) => entry.file.relativePath);

  return {
    callers,
    candidateFiles,
    definitions,
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
    imports,
    query: cleanQuery,
    relatedTests,
    scannedFiles: index.files.length,
  };
}

/**
 * Formats a `CodeLookupResultV1` into a compact, scannable plain-text bundle
 * suitable for a single tool response in active coding sessions.
 */
export interface CrossFileImpactResultV1 {
  readonly definitions: readonly CodeLookupDefinitionV1[];
  readonly directImporters: readonly string[];
  readonly impactedFiles: readonly string[];
  readonly relatedTests: readonly string[];
  readonly symbol: string;
  readonly transitiveImporters: readonly string[];
}

/**
 * Computes the cross-file blast radius for a symbol using the cached workspace
 * symbol and import graph: locating definitions, direct importers, transitive
 * importers (breadth-first), and impacted test files.
 */
export async function findCrossFileImpact(
  workspaceRoot: string,
  symbol: string,
  options: WorkspaceIndexOptionsV1 = {},
): Promise<CrossFileImpactResultV1> {
  const index = await buildWorkspaceSymbolIndex(workspaceRoot, options);
  const needle = symbol.trim();
  const definitions: CodeLookupDefinitionV1[] = [];
  const seedFiles = new Set<string>();

  for (const file of index.files) {
    for (const decl of file.declarations) {
      if (decl.name === needle) {
        definitions.push({
          ...(decl.container ? { container: decl.container } : {}),
          exported: decl.exported,
          kind: decl.kind,
          line: decl.line,
          name: decl.name,
          path: file.relativePath,
          role: file.role,
          signature: decl.signature,
        });
        seedFiles.add(file.relativePath);
      }
    }
  }

  const directSet = new Set<string>();
  const transitiveSet = new Set<string>();
  const queue: string[] = [...seedFiles];
  const visited = new Set<string>(seedFiles);

  for (const seed of seedFiles) {
    for (const importer of index.importersByPath.get(seed) ?? []) {
      directSet.add(importer);
      if (!visited.has(importer)) {
        visited.add(importer);
        queue.push(importer);
      }
    }
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head++]!;
    for (const importer of index.importersByPath.get(current) ?? []) {
      if (!directSet.has(importer) && !seedFiles.has(importer)) {
        transitiveSet.add(importer);
      }
      if (!visited.has(importer)) {
        visited.add(importer);
        queue.push(importer);
      }
    }
  }

  const impactedSet = new Set<string>([
    ...seedFiles,
    ...directSet,
    ...transitiveSet,
  ]);
  const impactedFiles = [...impactedSet].sort();
  const relatedTests = impactedFiles.filter(
    (relPath) => index.byPath.get(relPath)?.role === "test",
  );

  return {
    definitions,
    directImporters: [...directSet].sort(),
    impactedFiles,
    relatedTests,
    symbol: needle,
    transitiveImporters: [...transitiveSet].sort(),
  };
}

export function formatCodeLookupResult(result: CodeLookupResultV1): string {
  const sections: string[] = [
    `Lookup "${result.query}" (${result.scannedFiles} files indexed, ${result.durationMs}ms):`,
  ];

  if (result.definitions.length > 0) {
    sections.push(
      "Definitions:\n" +
        result.definitions
          .map((def) => {
            const owner = def.container ? `${def.container}.` : "";
            return `  ${def.path}:${def.line} [${def.kind}] ${owner}${def.name} — ${def.signature}`;
          })
          .join("\n"),
    );
  } else if (result.candidateFiles.length > 0) {
    sections.push(
      "Candidate Files:\n" +
        result.candidateFiles.map((file) => `  ${file}`).join("\n"),
    );
  } else {
    sections.push("Definitions:\n  (none found)");
  }

  if (result.callers.length > 0) {
    sections.push(
      "Callers / References:\n" +
        result.callers
          .map(
            (caller) =>
              `  ${caller.path}:${caller.line}:${caller.column} [${caller.kind}] ${caller.snippet}`,
          )
          .join("\n"),
    );
  }

  if (result.relatedTests.length > 0) {
    sections.push(
      "Related Tests:\n" +
        result.relatedTests
          .map((testFile) => `  ${testFile.path} (${testFile.reason})`)
          .join("\n"),
    );
  }

  if (result.imports.length > 0) {
    sections.push(
      "Key Imports:\n" +
        result.imports
          .map((imp) => {
            const names =
              imp.importedNames.length > 0
                ? ` { ${imp.importedNames.join(", ")} }`
                : "";
            const target = imp.resolvedPath ? ` -> ${imp.resolvedPath}` : "";
            return `  ${imp.fromPath}: "${imp.specifier}"${names}${target}`;
          })
          .join("\n"),
    );
  }

  const output = sections.join("\n\n");
  return output.length > 10_000
    ? `${output.slice(0, 10_000)}\n... (lookup output truncated; narrow query or lower max_results)`
    : output;
}
