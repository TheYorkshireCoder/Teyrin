import { realpathSync, statSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

import type * as ts from "typescript";

/*
 * Fast, zero-subprocess in-process diagnostics for direct-host workspace edits.
 *
 * - Cold path (~1-5 ms): TypeScript `ts.createSourceFile` parseDiagnostics for
 *   `.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs` and `JSON.parse` for `.json`.
 * - Warm path (strictly bounded, default <= 150 ms): reuses an already-warm
 *   in-process `ts.LanguageService` to surface semantic type errors as well,
 *   never blocking edits on cold start and falling back cleanly to syntax checks
 *   whenever the budget would be exceeded.
 *
 * Security: loads only Teyrin's own bundled `typescript` package (never
 * executes code from an untrusted workspace `node_modules/`) and enforces
 * strict `realpath` containment inside the workspace root.
 */

export type HostDiagnosticSeverityV1 = "error" | "warning";
export type HostDiagnosticSourceV1 = "ts-syntax" | "ts-service" | "json";

export interface HostDiagnosticItemV1 {
  readonly code?: string;
  readonly column?: number;
  readonly file: string;
  readonly line?: number;
  readonly message: string;
  readonly severity: HostDiagnosticSeverityV1;
  readonly source: HostDiagnosticSourceV1;
}

export interface HostDiagnosticsResultV1 {
  readonly durationMs: number;
  readonly errors: readonly HostDiagnosticItemV1[];
  readonly runnersUsed: readonly HostDiagnosticSourceV1[];
  readonly serviceFallbackUsed: boolean;
  readonly summary: string;
  readonly timedOut: boolean;
  readonly warnings: readonly HostDiagnosticItemV1[];
}

export interface RunHostPostEditDiagnosticsOptionsV1 {
  /** Max time budget (ms) spent querying an already-warm TS LanguageService. Default: 150 ms. */
  readonly serviceBudgetMs?: number;
  readonly signal?: AbortSignal;
  /** Optional test hook to inject a custom TypeScript module (defaults to bundled typescript). */
  readonly tsModule?: typeof ts | null;
}

export const HOST_DIAG_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json)$/iu;

const TS_JS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/iu;
const JSON_EXT_RE = /\.json$/iu;
const DEFAULT_WARM_SERVICE_BUDGET_MS = 150;
const MAX_WARM_SERVICE_BUDGET_MS = 500;
const MAX_FILE_BYTES = 1 * 1024 * 1024;
const MAX_FORMAT_ITEMS = 25;
const MAX_WARM_SERVICES = 4;
const DEFAULT_MAX_WARM_PROJECT_FILES = 500;

type TypeScriptModule = typeof ts;

interface SourceFileWithParseDiagnostics extends ts.SourceFile {
  readonly parseDiagnostics?: readonly ts.DiagnosticWithLocation[];
}

interface CachedFileEntry {
  content: string;
  mtimeMs: number;
  size: number;
  snapshot: ts.IScriptSnapshot;
  version: number;
}

interface WarmTsProjectEntry {
  readonly compilerOptions: ts.CompilerOptions;
  readonly fileCache: Map<string, CachedFileEntry>;
  readonly fileNames: Set<string>;
  lastUsedMs: number;
  readonly projectRoot: string;
  readonly service: ts.LanguageService;
  readonly tsconfigPath: string;
}

let cachedTsModule: TypeScriptModule | null | undefined;
const warmServices = new Map<string, WarmTsProjectEntry>();

function loadBundledTypeScript(): TypeScriptModule | undefined {
  if (cachedTsModule !== undefined) {
    return cachedTsModule ?? undefined;
  }
  try {
    const req = createRequire(__filename);
    cachedTsModule = req("typescript") as TypeScriptModule;
    return cachedTsModule;
  } catch {
    cachedTsModule = null;
    return undefined;
  }
}

function scriptKindForPath(
  tsLib: TypeScriptModule,
  filePath: string,
): ts.ScriptKind {
  switch (extname(filePath).toLowerCase()) {
    case ".tsx":
      return tsLib.ScriptKind.TSX;
    case ".jsx":
      return tsLib.ScriptKind.JSX;
    case ".js":
    case ".mjs":
    case ".cjs":
      return tsLib.ScriptKind.JS;
    default:
      return tsLib.ScriptKind.TS;
  }
}

function isInsideRoot(target: string, realRoot: string): boolean {
  return target === realRoot || target.startsWith(realRoot + sep);
}

function findNearestTsconfigSync(
  absFilePath: string,
  realRoot: string,
): string | undefined {
  let dir = dirname(absFilePath);
  while (isInsideRoot(dir, realRoot)) {
    const candidate = join(dir, "tsconfig.json");
    try {
      if (statSync(candidate).isFile()) {
        return realpathSync(candidate);
      }
    } catch {
      // keep walking up
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function evictOldestWarmServiceIfNeeded(): void {
  if (warmServices.size < MAX_WARM_SERVICES) return;
  let oldestKey: string | undefined;
  let oldestTime = Number.POSITIVE_INFINITY;
  for (const [key, entry] of warmServices.entries()) {
    if (entry.lastUsedMs < oldestTime) {
      oldestTime = entry.lastUsedMs;
      oldestKey = key;
    }
  }
  if (oldestKey) {
    const evicted = warmServices.get(oldestKey);
    warmServices.delete(oldestKey);
    try {
      evicted?.service.dispose();
    } catch {
      // ignore disposal errors
    }
  }
}

/**
 * Explicitly warms and caches an in-process TypeScript `LanguageService` for a
 * workspace `tsconfig.json` so subsequent direct-host edits can reuse it within
 * the bounded latency budget (<= 150 ms). Returns `false` if unavailable, out
 * of bounds, or too large to keep lightweight.
 */
export function warmHostTypeScriptService(
  workspaceRoot: string,
  options: {
    readonly maxFiles?: number;
    readonly tsconfigPath?: string;
    readonly tsModule?: TypeScriptModule | null;
  } = {},
): boolean {
  const tsLib =
    options.tsModule === undefined ? loadBundledTypeScript() : options.tsModule;
  if (!tsLib) return false;

  const resolvedRoot = resolve(workspaceRoot);
  let realRoot: string;
  try {
    realRoot = tsLib.sys.realpath?.(resolvedRoot) ?? resolvedRoot;
  } catch {
    realRoot = resolvedRoot;
  }

  const rawTsconfig = options.tsconfigPath
    ? resolve(realRoot, options.tsconfigPath)
    : join(realRoot, "tsconfig.json");
  let realTsconfig: string;
  try {
    if (!statSync(rawTsconfig).isFile()) return false;
    realTsconfig = tsLib.sys.realpath?.(rawTsconfig) ?? rawTsconfig;
  } catch {
    return false;
  }
  if (!isInsideRoot(realTsconfig, realRoot)) return false;

  const existing = warmServices.get(realTsconfig);
  if (existing) {
    existing.lastUsedMs = Date.now();
    return true;
  }

  const projectRoot = dirname(realTsconfig);
  const configRead = tsLib.readConfigFile(realTsconfig, (filePath) =>
    tsLib.sys.readFile(filePath),
  );
  if (configRead.error || !configRead.config) return false;

  const parsed = tsLib.parseJsonConfigFileContent(
    configRead.config,
    tsLib.sys,
    projectRoot,
    { noEmit: true },
    realTsconfig,
  );
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_WARM_PROJECT_FILES;
  if (parsed.fileNames.length > maxFiles) return false;

  const normalizedFiles = new Set<string>();
  for (const name of parsed.fileNames) {
    try {
      const real = tsLib.sys.realpath?.(name) ?? resolve(name);
      if (isInsideRoot(real, realRoot)) {
        normalizedFiles.add(real);
      }
    } catch {
      // skip unreadable entries
    }
  }

  const fileCache = new Map<string, CachedFileEntry>();
  const cacheKey = (fileName: string): string => resolve(fileName);
  const compilerOptions: ts.CompilerOptions = {
    ...parsed.options,
    noEmit: true,
    skipLibCheck: true,
  };

  const getCachedFile = (fileName: string): CachedFileEntry | undefined => {
    const key = cacheKey(fileName);
    const existingEntry = fileCache.get(key);
    if (existingEntry) return existingEntry;
    try {
      const info = statSync(fileName);
      if (!info.isFile() || info.size > MAX_FILE_BYTES) return undefined;
      const content = tsLib.sys.readFile(fileName);
      if (content === undefined) return undefined;
      const entry: CachedFileEntry = {
        content,
        mtimeMs: info.mtimeMs,
        size: info.size,
        snapshot: tsLib.ScriptSnapshot.fromString(content),
        version: 1,
      };
      fileCache.set(key, entry);
      return entry;
    } catch {
      return undefined;
    }
  };

  const host: ts.LanguageServiceHost = {
    directoryExists: (dirPath) => tsLib.sys.directoryExists(dirPath),
    fileExists: (filePath) =>
      fileCache.has(cacheKey(filePath)) || tsLib.sys.fileExists(filePath),
    getCompilationSettings: () => compilerOptions,
    getCurrentDirectory: () => projectRoot,
    getDefaultLibFileName: (opts) => tsLib.getDefaultLibFilePath(opts),
    getDirectories: (dirPath) => tsLib.sys.getDirectories(dirPath),
    getScriptFileNames: () => [...normalizedFiles],
    getScriptSnapshot: (fileName) => {
      const cached = getCachedFile(fileName);
      if (cached) return cached.snapshot;
      const fallback = tsLib.sys.readFile(fileName);
      return fallback !== undefined
        ? tsLib.ScriptSnapshot.fromString(fallback)
        : undefined;
    },
    getScriptVersion: (fileName) =>
      String(fileCache.get(cacheKey(fileName))?.version ?? 0),
    readDirectory: (rootDir, extensions, excludes, includes, depth) =>
      tsLib.sys.readDirectory(rootDir, extensions, excludes, includes, depth),
    readFile: (filePath) =>
      fileCache.get(cacheKey(filePath))?.content ??
      tsLib.sys.readFile(filePath),
  };

  evictOldestWarmServiceIfNeeded();
  const service = tsLib.createLanguageService(
    host,
    tsLib.createDocumentRegistry(),
  );
  // Prime the program once during explicit warm-up so later edits hit the warm cache.
  service.getProgram();
  warmServices.set(realTsconfig, {
    compilerOptions,
    fileCache,
    fileNames: normalizedFiles,
    lastUsedMs: Date.now(),
    projectRoot,
    service,
    tsconfigPath: realTsconfig,
  });
  return true;
}

/** Returns true if a warm TypeScript service is currently cached for the workspace/tsconfig. */
export function hasWarmHostTypeScriptService(
  workspaceRoot: string,
  tsconfigPath?: string,
): boolean {
  const tsLib = loadBundledTypeScript();
  const resolvedRoot = resolve(workspaceRoot);
  const realRoot = tsLib?.sys.realpath?.(resolvedRoot) ?? resolvedRoot;
  const candidate = tsconfigPath
    ? resolve(realRoot, tsconfigPath)
    : join(realRoot, "tsconfig.json");
  const realCandidate = tsLib?.sys.realpath?.(candidate) ?? candidate;
  return warmServices.has(realCandidate);
}

/** Disposes and clears all cached warm TypeScript LanguageServices. */
export function clearWarmHostTypeScriptServices(): void {
  for (const entry of warmServices.values()) {
    try {
      entry.service.dispose();
    } catch {
      // ignore disposal errors
    }
  }
  warmServices.clear();
}

function updateWarmEntryFile(
  tsLib: TypeScriptModule,
  entry: WarmTsProjectEntry,
  realFilePath: string,
  content: string,
  mtimeMs: number,
  size: number,
): void {
  entry.lastUsedMs = Date.now();
  const key = resolve(realFilePath);
  entry.fileNames.add(key);
  const previous = entry.fileCache.get(key);
  if (
    previous &&
    previous.content === content &&
    previous.mtimeMs === mtimeMs &&
    previous.size === size
  ) {
    return;
  }
  entry.fileCache.set(key, {
    content,
    mtimeMs,
    size,
    snapshot: tsLib.ScriptSnapshot.fromString(content),
    version: (previous?.version ?? 0) + 1,
  });
}

function mapTsDiagnostic(
  tsLib: TypeScriptModule,
  diag: ts.Diagnostic,
  fallbackFile: string,
  realRoot: string,
  source: "ts-syntax" | "ts-service",
): HostDiagnosticItemV1 | undefined {
  if (
    diag.category !== tsLib.DiagnosticCategory.Error &&
    diag.category !== tsLib.DiagnosticCategory.Warning
  ) {
    return undefined;
  }
  const message = tsLib
    .flattenDiagnosticMessageText(diag.messageText, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!message) return undefined;

  let line: number | undefined;
  let column: number | undefined;
  let file = fallbackFile;
  if (diag.file) {
    const rel = relative(realRoot, diag.file.fileName).replace(/\\/gu, "/");
    if (rel && !rel.startsWith("../")) {
      file = rel;
    }
    if (typeof diag.start === "number" && diag.start >= 0) {
      const pos = diag.file.getLineAndCharacterOfPosition(diag.start);
      line = pos.line + 1;
      column = pos.character + 1;
    }
  }
  return {
    code: `TS${diag.code}`,
    ...(column !== undefined ? { column } : {}),
    file,
    ...(line !== undefined ? { line } : {}),
    message,
    severity:
      diag.category === tsLib.DiagnosticCategory.Warning ? "warning" : "error",
    source,
  };
}

function checkTypeScriptSyntax(
  tsLib: TypeScriptModule,
  relPath: string,
  realFilePath: string,
  realRoot: string,
  content: string,
): HostDiagnosticItemV1[] {
  const sourceFile = tsLib.createSourceFile(
    realFilePath,
    content,
    tsLib.ScriptTarget.Latest,
    false,
    scriptKindForPath(tsLib, realFilePath),
  ) as SourceFileWithParseDiagnostics;
  const parseDiagnostics = sourceFile.parseDiagnostics ?? [];
  const items: HostDiagnosticItemV1[] = [];
  for (const diag of parseDiagnostics) {
    const mapped = mapTsDiagnostic(tsLib, diag, relPath, realRoot, "ts-syntax");
    if (mapped) items.push(mapped);
  }
  return items;
}

function checkFallbackJsTsSyntax(
  relPath: string,
  content: string,
): HostDiagnosticItemV1[] {
  const ext = extname(relPath).toLowerCase();
  if (ext === ".tsx" || ext === ".jsx") {
    return [];
  }
  try {
    const mod = createRequire(__filename)("node:module") as {
      stripTypeScriptTypes?: (
        code: string,
        options?: { readonly mode?: "strip" | "transform" },
      ) => string;
    };
    if (typeof mod.stripTypeScriptTypes !== "function") return [];
    mod.stripTypeScriptTypes(content, { mode: "transform" });
    return [];
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : undefined;
    if (code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") {
      return [];
    }
    if (
      code !== "ERR_INVALID_TYPESCRIPT_SYNTAX" &&
      !(error instanceof SyntaxError)
    ) {
      return [];
    }
    const message =
      error instanceof Error && error.message
        ? error.message.split(/\r?\n/u, 1)[0]!.trim()
        : "Syntax error.";
    return [
      {
        file: relPath,
        message,
        severity: "error",
        source: "ts-syntax",
      },
    ];
  }
}

function offsetToLineColumn(
  text: string,
  offset: number,
): { readonly column: number; readonly line: number } {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < clamped; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return { column: clamped - lastNewline, line };
}

function checkJsonSyntax(
  relPath: string,
  content: string,
): HostDiagnosticItemV1[] {
  try {
    JSON.parse(content);
    return [];
  } catch (error) {
    const rawMessage =
      error instanceof Error && error.message
        ? error.message.replace(/\s+/gu, " ").trim()
        : "Invalid JSON syntax.";
    let line: number | undefined;
    let column: number | undefined;
    const lineColMatch = /\(line\s+(\d+)\s+column\s+(\d+)\)/iu.exec(rawMessage);
    if (lineColMatch) {
      line = Number(lineColMatch[1]);
      column = Number(lineColMatch[2]);
    } else {
      const posMatch = /\bposition\s+(\d+)\b/iu.exec(rawMessage);
      if (posMatch) {
        const computed = offsetToLineColumn(content, Number(posMatch[1]));
        line = computed.line;
        column = computed.column;
      }
    }
    return [
      {
        ...(column !== undefined ? { column } : {}),
        file: relPath,
        ...(line !== undefined ? { line } : {}),
        message: rawMessage,
        severity: "error",
        source: "json",
      },
    ];
  }
}

function normalizeRelativePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const cleaned = raw.trim().replace(/\\/gu, "/").replace(/^\.\//u, "");
    if (!cleaned || cleaned.includes("\0") || cleaned.startsWith("/")) continue;
    if (cleaned.split("/").includes("..")) continue;
    if (!HOST_DIAG_EXT_RE.test(cleaned)) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function buildSummary(
  errorCount: number,
  warningCount: number,
  runnersUsed: readonly HostDiagnosticSourceV1[],
  timedOut: boolean,
): string {
  const runnerSuffix =
    runnersUsed.length > 0 ? ` (${runnersUsed.join(", ")})` : "";
  const timeoutNote = timedOut
    ? " [budget exceeded; syntax fallback used]"
    : "";
  if (errorCount === 0 && warningCount === 0) {
    return `No issues found${runnerSuffix}.${timeoutNote}`;
  }
  const parts: string[] = [];
  if (errorCount > 0) {
    parts.push(`${errorCount} error${errorCount === 1 ? "" : "s"}`);
  }
  if (warningCount > 0) {
    parts.push(`${warningCount} warning${warningCount === 1 ? "" : "s"}`);
  }
  return `${parts.join(", ")}${runnerSuffix}.${timeoutNote}`;
}

/**
 * Runs fast, zero-subprocess in-process diagnostics on direct-host files.
 * Uses `JSON.parse` for `.json`, reuses an already-warm TypeScript
 * `LanguageService` within `serviceBudgetMs` (default 150 ms), and always
 * falls back to ~2-5 ms `ts.createSourceFile` parse diagnostics when cold or
 * when the warm-service budget is exceeded.
 */
export async function runHostPostEditDiagnostics(
  workspaceRoot: string,
  changedPaths: readonly string[],
  options: RunHostPostEditDiagnosticsOptionsV1 = {},
): Promise<HostDiagnosticsResultV1> {
  const startedAt = performance.now();
  const safePaths = normalizeRelativePaths(changedPaths);
  if (safePaths.length === 0 || options.signal?.aborted) {
    return {
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      errors: [],
      runnersUsed: [],
      serviceFallbackUsed: false,
      summary: "No issues found.",
      timedOut: false,
      warnings: [],
    };
  }

  let realRoot: string;
  try {
    realRoot = await realpath(resolve(workspaceRoot));
  } catch {
    return {
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      errors: [],
      runnersUsed: [],
      serviceFallbackUsed: false,
      summary: "No issues found.",
      timedOut: false,
      warnings: [],
    };
  }

  const tsLib =
    options.tsModule === undefined ? loadBundledTypeScript() : options.tsModule;
  const serviceBudgetMs = Math.min(
    MAX_WARM_SERVICE_BUDGET_MS,
    Math.max(0, options.serviceBudgetMs ?? DEFAULT_WARM_SERVICE_BUDGET_MS),
  );
  const runnersUsed = new Set<HostDiagnosticSourceV1>();
  const allItems: HostDiagnosticItemV1[] = [];
  let serviceFallbackUsed = false;
  let timedOut = false;

  for (const relPath of safePaths) {
    if (options.signal?.aborted) break;
    const candidate = resolve(realRoot, relPath);
    let realFilePath: string;
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      realFilePath = await realpath(candidate);
      if (!isInsideRoot(realFilePath, realRoot)) continue;
      info = await stat(realFilePath);
    } catch {
      continue;
    }
    if (!info.isFile() || info.size > MAX_FILE_BYTES) continue;

    let content: string;
    try {
      content = await readFile(realFilePath, "utf8");
    } catch {
      continue;
    }

    if (JSON_EXT_RE.test(relPath)) {
      runnersUsed.add("json");
      allItems.push(...checkJsonSyntax(relPath, content));
      continue;
    }

    if (!TS_JS_EXT_RE.test(relPath)) continue;

    if (!tsLib) {
      runnersUsed.add("ts-syntax");
      allItems.push(...checkFallbackJsTsSyntax(relPath, content));
      continue;
    }

    // Reuse an already-warm TS LanguageService only if cached and within budget.
    const nearestTsconfig = findNearestTsconfigSync(realFilePath, realRoot);
    const warmEntry = nearestTsconfig
      ? warmServices.get(nearestTsconfig)
      : undefined;

    if (warmEntry) {
      updateWarmEntryFile(
        tsLib,
        warmEntry,
        realFilePath,
        content,
        info.mtimeMs,
        info.size,
      );
      if (serviceBudgetMs <= 0) {
        serviceFallbackUsed = true;
        timedOut = true;
        runnersUsed.add("ts-syntax");
        allItems.push(
          ...checkTypeScriptSyntax(
            tsLib,
            relPath,
            realFilePath,
            realRoot,
            content,
          ),
        );
        continue;
      }

      const svcStart = performance.now();
      try {
        const syntactic =
          warmEntry.service.getSyntacticDiagnostics(realFilePath);
        const afterSyntactic = performance.now() - svcStart;
        if (afterSyntactic > serviceBudgetMs) {
          serviceFallbackUsed = true;
          timedOut = true;
          runnersUsed.add("ts-syntax");
          allItems.push(
            ...checkTypeScriptSyntax(
              tsLib,
              relPath,
              realFilePath,
              realRoot,
              content,
            ),
          );
          continue;
        }
        const semantic =
          syntactic.length === 0
            ? warmEntry.service.getSemanticDiagnostics(realFilePath)
            : [];
        const totalSvcMs = performance.now() - svcStart;
        if (totalSvcMs > serviceBudgetMs) {
          serviceFallbackUsed = true;
          timedOut = true;
          // Evict sluggish warm service so subsequent edits stay fast.
          if (totalSvcMs > serviceBudgetMs * 2 && nearestTsconfig) {
            warmServices.delete(nearestTsconfig);
            try {
              warmEntry.service.dispose();
            } catch {
              // ignore disposal errors
            }
          }
          runnersUsed.add("ts-syntax");
          allItems.push(
            ...checkTypeScriptSyntax(
              tsLib,
              relPath,
              realFilePath,
              realRoot,
              content,
            ),
          );
          continue;
        }
        runnersUsed.add("ts-service");
        for (const diag of [...syntactic, ...semantic]) {
          const mapped = mapTsDiagnostic(
            tsLib,
            diag,
            relPath,
            realRoot,
            "ts-service",
          );
          if (mapped) allItems.push(mapped);
        }
        continue;
      } catch {
        serviceFallbackUsed = true;
        runnersUsed.add("ts-syntax");
        allItems.push(
          ...checkTypeScriptSyntax(
            tsLib,
            relPath,
            realFilePath,
            realRoot,
            content,
          ),
        );
        continue;
      }
    }

    // Cold path: fast ~1-5 ms syntax check, never blocks edits on cold TS boot.
    runnersUsed.add("ts-syntax");
    allItems.push(
      ...checkTypeScriptSyntax(tsLib, relPath, realFilePath, realRoot, content),
    );
  }

  const errors = allItems.filter((item) => item.severity === "error");
  const warnings = allItems.filter((item) => item.severity === "warning");
  const runnersList = [...runnersUsed];
  return {
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    errors,
    runnersUsed: runnersList,
    serviceFallbackUsed,
    summary: buildSummary(
      errors.length,
      warnings.length,
      runnersList,
      timedOut,
    ),
    timedOut,
    warnings,
  };
}

/**
 * Formats direct-host diagnostics into the standard `Post-edit diagnostics:`
 * block ready to append to tool results. Returns `""` when there are no issues.
 */
export function formatHostDiagnosticsForAgent(
  result: HostDiagnosticsResultV1,
): string {
  const combined = [...result.errors, ...result.warnings];
  if (combined.length === 0) return "";
  const shown = combined.slice(0, MAX_FORMAT_ITEMS);
  const lines = [`Post-edit diagnostics: ${result.summary}`];
  for (const item of shown) {
    const location =
      item.line !== undefined
        ? item.column !== undefined
          ? `${item.file}:${item.line}:${item.column}`
          : `${item.file}:${item.line}`
        : item.file;
    const tag = item.code ? `${item.source} ${item.code}` : item.source;
    lines.push(`- [${item.severity}] ${location} (${tag}): ${item.message}`);
  }
  const omitted = combined.length - shown.length;
  if (omitted > 0) {
    lines.push(`... and ${omitted} more issue(s) not shown.`);
  }
  return lines.join("\n");
}
