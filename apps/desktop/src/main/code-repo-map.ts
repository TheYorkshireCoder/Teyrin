import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import {
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

import {
  buildWorkspaceSymbolIndex,
  CODE_INDEX_SUPPORTED_EXTENSIONS,
  extractLookupSeeds,
  extractOtherLanguageDeclarations,
  languageForIndexExtension,
  rankWorkspaceFiles,
  stripCommentsKeepStrings,
  stripCommentsPreservingLines,
  type ExtractedLookupSeedsV1,
  type IndexedDeclarationV1,
  type IndexedLanguageV1,
  type IndexedSourceFileV1,
  type LookupSeedOptionsV1,
} from "./code-symbol-index.js";
import { embedLocalDeterministic } from "./local-embedder.js";

/**
 * Zero-dependency structural AST/lexical repository map, workspace symbol
 * search, and exact word-boundary reference search.
 *
 * Security invariants:
 * - Resolves `workspaceRoot` with `realpath` and enforces strict containment.
 * - Rejects path traversal (`..`, absolute paths, NUL bytes) in any subpath.
 * - Never follows symlinks or directory junctions during traversal.
 * - Strictly ignores `node_modules`, `.git`, `dist`, `build`, `.next`,
 *   `coverage`, and common build/cache directories.
 */

export const REPO_MAP_IGNORED_DIRS: ReadonlySet<string> = new Set([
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

export const REPO_MAP_SUPPORTED_EXTENSIONS: ReadonlySet<string> =
  CODE_INDEX_SUPPORTED_EXTENSIONS;

export type RepoMapLanguageV1 = IndexedLanguageV1;

export type RepoMapSymbolKindV1 =
  | "class"
  | "const"
  | "enum"
  | "function"
  | "interface"
  | "method"
  | "object"
  | "struct"
  | "trait"
  | "type";

export interface RepoMapSymbolV1 {
  readonly container?: string;
  readonly exported: boolean;
  readonly kind: RepoMapSymbolKindV1;
  readonly line: number;
  readonly name: string;
  readonly signature: string;
}

export interface RepoMapFileEntryV1 {
  readonly isEntrypoint: boolean;
  readonly language: RepoMapLanguageV1;
  readonly path: string;
  readonly symbols: readonly RepoMapSymbolV1[];
}

export interface RepoMapOptionsV1 {
  /** Optional recently changed workspace-relative paths to prioritise. */
  readonly changedPaths?: readonly string[];
  /** Optional error or stack-trace text to prioritise failing files/symbols. */
  readonly errorText?: string;
  /** Maximum characters for the formatted summary (default 2,200; min 256, max 8,000). */
  readonly maxChars?: number;
  /** Maximum source files to include in ranked output (default 400; max 2,000). */
  readonly maxFiles?: number;
  /** Maximum bytes per source file (default 256 KiB). */
  readonly maxFileBytes?: number;
  /** Optional relative subdirectory inside the workspace to focus on. */
  readonly subpath?: string;
  /** Optional task or prompt text to seed ranking toward relevant implementation files. */
  readonly task?: string;
}

export interface RepoMapResultV1 {
  readonly durationMs: number;
  readonly files: readonly RepoMapFileEntryV1[];
  readonly includedFiles: number;
  readonly summary: string;
  readonly totalFilesScanned: number;
  readonly truncated: boolean;
}

export interface WorkspaceSymbolMatchV1 {
  readonly container?: string;
  readonly exported: boolean;
  readonly kind: RepoMapSymbolKindV1;
  readonly line: number;
  readonly name: string;
  readonly path: string;
  readonly signature: string;
}

export interface FindSymbolsOptionsV1 {
  readonly maxFiles?: number;
  readonly maxResults?: number;
  readonly subpath?: string;
}

export interface SymbolReferenceMatchV1 {
  readonly column: number;
  readonly line: number;
  readonly path: string;
  readonly snippet: string;
}

export interface SymbolReferencesResultV1 {
  readonly filesSearched: number;
  readonly references: readonly SymbolReferenceMatchV1[];
  readonly symbol: string;
  readonly totalMatches: number;
  readonly truncated: boolean;
}

export interface FindReferencesOptionsV1 {
  readonly maxFiles?: number;
  readonly maxResults?: number;
  readonly subpath?: string;
}

export interface SemanticCodeSearchOptionsV1 {
  readonly maxChunks?: number;
  readonly maxFileBytes?: number;
  readonly maxFiles?: number;
  readonly maxResults?: number;
  readonly minScore?: number;
  readonly signal?: AbortSignal;
  readonly subpath?: string;
}

export interface SemanticCodeMatchV1 {
  readonly endLine: number;
  readonly path: string;
  readonly score: number;
  readonly snippet: string;
  readonly startLine: number;
  readonly symbols: readonly string[];
}

export interface SemanticCodeSearchResultV1 {
  readonly durationMs: number;
  readonly matches: readonly SemanticCodeMatchV1[];
  readonly scannedChunks: number;
  readonly scannedFiles: number;
  readonly truncated: boolean;
}

export interface SymbolDefinitionOptionsV1 {
  readonly column?: number;
  readonly line?: number;
  readonly maxResults?: number;
  readonly path?: string;
  readonly symbol?: string;
}

export interface SymbolDefinitionMatchV1 {
  readonly column: number;
  readonly kind: RepoMapSymbolKindV1 | "module";
  readonly line: number;
  readonly name: string;
  readonly path: string;
  readonly signature: string;
  readonly snippet: string;
}

export interface SymbolDefinitionResultV1 {
  readonly matches: readonly SymbolDefinitionMatchV1[];
  readonly reason?: string;
  readonly resolvedFrom?: {
    readonly column: number;
    readonly line: number;
    readonly path: string;
    readonly symbol: string;
  };
}

const DEFAULT_MAX_SUMMARY_CHARS = 2_200;
const MIN_SUMMARY_CHARS = 256;
const MAX_SUMMARY_CHARS = 8_000;
const DEFAULT_MAX_FILES = 400;
const HARD_MAX_FILES = 2_000;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const MAX_WALK_ENTRIES = 25_000;
const DEFAULT_MAX_SYMBOL_RESULTS = 50;
const HARD_MAX_SYMBOL_RESULTS = 200;
const DEFAULT_MAX_REFERENCE_RESULTS = 80;
const HARD_MAX_REFERENCE_RESULTS = 250;
const MAX_SNIPPET_CHARS = 180;
const READ_BATCH_SIZE = 24;

const DEFAULT_SEMANTIC_RESULTS = 18;
const HARD_SEMANTIC_RESULTS = 50;
const DEFAULT_SEMANTIC_CHUNKS = 3_000;
const HARD_SEMANTIC_CHUNKS = 8_000;
const DEFAULT_SEMANTIC_MIN_SCORE = 0.07;
const SEMANTIC_CHUNK_LINES = 28;
const SEMANTIC_CHUNK_OVERLAP = 6;
const SEMANTIC_MAX_CHUNKS_PER_FILE = 160;
const SEMANTIC_CHUNK_TEXT_CHARS = 2_400;
const SEMANTIC_PREVIEW_CHARS = 1_200;
const SEMANTIC_FILE_CACHE_LIMIT = 1_200;
const SEMANTIC_MAX_MATCHES_PER_FILE = 3;

const ENTRYPOINT_BASENAME_RE =
  /^(?:index|main|app|server|cli|lib|mod|__init__|program|application)\.[a-z0-9]+$/iu;

const CONTROL_KEYWORDS = new Set([
  "catch",
  "delete",
  "do",
  "else",
  "for",
  "if",
  "new",
  "return",
  "super",
  "switch",
  "throw",
  "typeof",
  "while",
  "with",
]);

function normalizePathForCompare(value: string): string {
  const resolved = resolve(value).replace(/[\\/]+$/u, "");
  if (process.platform === "win32") return resolved.toLowerCase();
  if (process.platform === "darwin")
    return resolved.normalize("NFC").toLowerCase();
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

async function resolveCanonicalWorkspaceRoot(
  workspaceRoot: string,
): Promise<string> {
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
  if (segments.some((seg) => REPO_MAP_IGNORED_DIRS.has(seg.toLowerCase()))) {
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

const languageForExtension = languageForIndexExtension;

interface DiscoveredSourceFile {
  readonly absolutePath: string;
  readonly isEntrypoint: boolean;
  readonly language: RepoMapLanguageV1;
  readonly relativePath: string;
}

function isEntrypointPath(relativePath: string): boolean {
  const parts = relativePath.split("/");
  const base = parts[parts.length - 1] ?? "";
  if (ENTRYPOINT_BASENAME_RE.test(base)) return true;
  if (parts.length <= 2 && /^(?:src|app|cmd)\//iu.test(relativePath)) {
    return true;
  }
  return false;
}

async function discoverSourceFiles(
  canonicalRoot: string,
  scanRoot: string,
  maxFiles: number,
): Promise<readonly DiscoveredSourceFile[]> {
  const discovered: DiscoveredSourceFile[] = [];
  const rootInfo = await lstat(scanRoot);
  if (rootInfo.isSymbolicLink()) {
    return discovered;
  }

  if (rootInfo.isFile()) {
    const ext = extname(scanRoot).toLowerCase();
    const language = languageForExtension(ext);
    if (language) {
      const rel = toPosixPath(relative(canonicalRoot, scanRoot));
      discovered.push({
        absolutePath: scanRoot,
        isEntrypoint: isEntrypointPath(rel),
        language,
        relativePath: rel,
      });
    }
    return discovered;
  }

  // BFS keeps shallow/entrypoint files prioritized if a huge repo hits maxFiles.
  const queue: string[] = [scanRoot];
  let visitedEntries = 0;

  while (
    queue.length > 0 &&
    discovered.length < maxFiles &&
    visitedEntries < MAX_WALK_ENTRIES
  ) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      visitedEntries += 1;
      if (visitedEntries > MAX_WALK_ENTRIES || discovered.length >= maxFiles) {
        break;
      }
      if (entry.isSymbolicLink()) continue;

      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (REPO_MAP_IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
        queue.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      const ext = extname(entry.name).toLowerCase();
      if (!REPO_MAP_SUPPORTED_EXTENSIONS.has(ext)) continue;
      const language = languageForExtension(ext);
      if (!language) continue;

      const rel = toPosixPath(relative(canonicalRoot, fullPath));
      if (!rel || rel.startsWith("..")) continue;
      discovered.push({
        absolutePath: fullPath,
        isEntrypoint: isEntrypointPath(rel),
        language,
        relativePath: rel,
      });
    }
  }

  return discovered;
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

function extractTsJsSymbols(source: string): readonly RepoMapSymbolV1[] {
  const cleaned = stripCommentsPreservingLines(source, "c");
  const lines = cleaned.split(/\r?\n/u);
  const rawLines = source.split(/\r?\n/u);
  const symbols: RepoMapSymbolV1[] = [];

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

    if (trimmed.length > 0) {
      const isTopLevelDeclLine =
        braceDepth === 0 ||
        (!/^\s/u.test(rawLine) &&
          /^(?:export\s+|(?:declare\s+)?(?:abstract\s+)?class\s+|(?:declare\s+)?interface\s+|(?:declare\s+)?type\s+|(?:declare\s+)?(?:const\s+)?enum\s+|(?:declare\s+)?(?:async\s+)?function\s+)/u.test(
            trimmed,
          ));
      if (isTopLevelDeclLine) {
        const classMatch =
          /^(export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(
            trimmed,
          );
        if (classMatch) {
          const exported = Boolean(classMatch[1]);
          const name = classMatch[2]!;
          symbols.push({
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
            symbols.push({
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
              symbols.push({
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
                symbols.push({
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
                  symbols.push({
                    exported: Boolean(fnMatch[1]),
                    kind: "function",
                    line: lineNum,
                    name: fnMatch[2]!,
                    signature: compactSignature(rawLine),
                  });
                } else {
                  const constFnMatch =
                    /^export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:[^=]+)?\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>|^export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:[^=]+)?\s*=\s*(?:async\s+)?function\b/u.exec(
                      trimmed,
                    );
                  if (constFnMatch) {
                    const name = constFnMatch[1] ?? constFnMatch[2]!;
                    symbols.push({
                      exported: true,
                      kind: "function",
                      line: lineNum,
                      name,
                      signature: compactSignature(rawLine),
                    });
                  } else {
                    const constMatch =
                      /^export\s+const\s+([A-Z][A-Z0-9_]{2,})\b/u.exec(trimmed);
                    if (constMatch) {
                      symbols.push({
                        exported: true,
                        kind: "const",
                        line: lineNum,
                        name: constMatch[1]!,
                        signature: compactSignature(rawLine),
                      });
                    }
                  }
                }
              }
            }
          }
        }
      } else if (activeClass && braceDepth === activeClass.startDepth + 1) {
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
          if (
            methodName !== "constructor" &&
            !CONTROL_KEYWORDS.has(methodName)
          ) {
            symbols.push({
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
    }

    const { closes, opens } = countBraces(line);
    braceDepth = Math.max(0, braceDepth + opens - closes);
    if (activeClass && braceDepth <= activeClass.startDepth) {
      activeClass = null;
    }
  }

  return symbols;
}

function extractPythonSymbols(source: string): readonly RepoMapSymbolV1[] {
  const cleaned = stripCommentsPreservingLines(source, "python");
  const lines = cleaned.split(/\r?\n/u);
  const rawLines = source.split(/\r?\n/u);
  const symbols: RepoMapSymbolV1[] = [];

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

    const classMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/u.exec(trimmed);
    if (classMatch && indent === 0) {
      const name = classMatch[1]!;
      symbols.push({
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
        symbols.push({
          exported: !name.startsWith("_"),
          kind: "function",
          line: lineNum,
          name,
          signature: compactSignature(rawLine),
        });
      } else if (activeClass && indent > activeClass.indent) {
        if (!name.startsWith("_") || name === "__init__") {
          symbols.push({
            container: activeClass.name,
            exported:
              !activeClass.name.startsWith("_") && !name.startsWith("_"),
            kind: "method",
            line: lineNum,
            name,
            signature: compactSignature(rawLine),
          });
        }
      }
    }
  }

  return symbols;
}

function extractGoSymbols(source: string): readonly RepoMapSymbolV1[] {
  const cleaned = stripCommentsPreservingLines(source, "c");
  const lines = cleaned.split(/\r?\n/u);
  const rawLines = source.split(/\r?\n/u);
  const symbols: RepoMapSymbolV1[] = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = lines[idx]!.trim();
    const rawLine = rawLines[idx] ?? trimmed;
    const lineNum = idx + 1;
    if (!trimmed) continue;

    const typeMatch =
      /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/u.exec(trimmed);
    if (typeMatch) {
      const name = typeMatch[1]!;
      const kind = typeMatch[2] === "interface" ? "interface" : "struct";
      symbols.push({
        exported: /^[A-Z]/u.test(name),
        kind,
        line: lineNum,
        name,
        signature: compactSignature(rawLine),
      });
      continue;
    }

    const methodMatch =
      /^func\s*\(\s*[A-Za-z0-9_]+\s+\*?([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]+\])?\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
        trimmed,
      );
    if (methodMatch) {
      const container = methodMatch[1]!;
      const name = methodMatch[2]!;
      symbols.push({
        container,
        exported: /^[A-Z]/u.test(name),
        kind: "method",
        line: lineNum,
        name,
        signature: compactSignature(rawLine),
      });
      continue;
    }

    const fnMatch =
      /^func\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]+\])?\s*\(/u.exec(trimmed);
    if (fnMatch) {
      const name = fnMatch[1]!;
      symbols.push({
        exported: /^[A-Z]/u.test(name),
        kind: "function",
        line: lineNum,
        name,
        signature: compactSignature(rawLine),
      });
    }
  }

  return symbols;
}

function extractRustSymbols(source: string): readonly RepoMapSymbolV1[] {
  const cleaned = stripCommentsPreservingLines(source, "c");
  const lines = cleaned.split(/\r?\n/u);
  const rawLines = source.split(/\r?\n/u);
  const symbols: RepoMapSymbolV1[] = [];

  let braceDepth = 0;
  let activeImpl: {
    readonly name: string;
    readonly startDepth: number;
  } | null = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const rawLine = rawLines[idx] ?? line;
    const trimmed = line.trim();
    const lineNum = idx + 1;

    if (trimmed) {
      if (braceDepth === 0) {
        const implMatch =
          /^impl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:<>]+\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)/u.exec(
            trimmed,
          );
        if (implMatch) {
          activeImpl = { name: implMatch[1]!, startDepth: braceDepth };
        } else {
          const itemMatch =
            /^(pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
              trimmed,
            );
          if (itemMatch) {
            symbols.push({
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
              symbols.push({
                exported: Boolean(fnMatch[1]),
                kind: "function",
                line: lineNum,
                name: fnMatch[2]!,
                signature: compactSignature(rawLine),
              });
            }
          }
        }
      } else if (activeImpl && braceDepth === activeImpl.startDepth + 1) {
        const fnMatch =
          /^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
            trimmed,
          );
        if (fnMatch) {
          symbols.push({
            container: activeImpl.name,
            exported: Boolean(fnMatch[1]),
            kind: "method",
            line: lineNum,
            name: fnMatch[2]!,
            signature: compactSignature(rawLine),
          });
        }
      }
    }

    const { closes, opens } = countBraces(line);
    braceDepth = Math.max(0, braceDepth + opens - closes);
    if (activeImpl && braceDepth <= activeImpl.startDepth) {
      activeImpl = null;
    }
  }

  return symbols;
}

function extractKotlinSymbols(source: string): readonly RepoMapSymbolV1[] {
  const cleaned = stripCommentsPreservingLines(source, "c");
  const lines = cleaned.split(/\r?\n/u);
  const rawLines = source.split(/\r?\n/u);
  const symbols: RepoMapSymbolV1[] = [];

  let braceDepth = 0;
  let activeType: {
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
      const isPrivate = /^(?:private|internal)\b/u.test(trimmed);
      if (braceDepth === 0) {
        const typeMatch =
          /^(?:(?:public|private|internal|open|abstract|sealed|data|enum|inner|annotation|value)\s+)*(class|interface|object)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
            trimmed,
          );
        if (typeMatch) {
          const kind = typeMatch[1]! as "class" | "interface" | "object";
          const name = typeMatch[2]!;
          symbols.push({
            exported: !isPrivate,
            kind,
            line: lineNum,
            name,
            signature: compactSignature(rawLine),
          });
          activeType = { exported: !isPrivate, name, startDepth: braceDepth };
        } else {
          const fnMatch =
            /^(?:(?:public|private|internal|inline|suspend|override|operator|infix|tailrec)\s+)*fun\s+(?:<[^>]*>\s+)?(?:[A-Za-z0-9_<>?]+\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
              trimmed,
            );
          if (fnMatch) {
            symbols.push({
              exported: !isPrivate,
              kind: "function",
              line: lineNum,
              name: fnMatch[1]!,
              signature: compactSignature(rawLine),
            });
          }
        }
      } else if (activeType && braceDepth === activeType.startDepth + 1) {
        const fnMatch =
          /^(?:(?:public|private|protected|internal|inline|suspend|override|operator|infix)\s+)*fun\s+(?:<[^>]*>\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
            trimmed,
          );
        if (fnMatch && !isPrivate) {
          symbols.push({
            container: activeType.name,
            exported: activeType.exported,
            kind: "method",
            line: lineNum,
            name: fnMatch[1]!,
            signature: compactSignature(rawLine),
          });
        }
      }
    }

    const { closes, opens } = countBraces(line);
    braceDepth = Math.max(0, braceDepth + opens - closes);
    if (activeType && braceDepth <= activeType.startDepth) {
      activeType = null;
    }
  }

  return symbols;
}

function extractJavaSymbols(source: string): readonly RepoMapSymbolV1[] {
  const cleaned = stripCommentsPreservingLines(source, "c");
  const lines = cleaned.split(/\r?\n/u);
  const rawLines = source.split(/\r?\n/u);
  const symbols: RepoMapSymbolV1[] = [];

  let braceDepth = 0;
  let activeType: {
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
      if (braceDepth === 0) {
        const typeMatch =
          /^(public\s+)?(?:(?:abstract|final|sealed|non-sealed|static)\s+)*(class|interface|enum|record)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
            trimmed,
          );
        if (typeMatch) {
          const exported = Boolean(typeMatch[1]);
          const rawKind = typeMatch[2]!;
          const kind: RepoMapSymbolKindV1 =
            rawKind === "record"
              ? "class"
              : (rawKind as "class" | "enum" | "interface");
          const name = typeMatch[3]!;
          symbols.push({
            exported,
            kind,
            line: lineNum,
            name,
            signature: compactSignature(rawLine),
          });
          activeType = { exported, name, startDepth: braceDepth };
        }
      } else if (activeType && braceDepth === activeType.startDepth + 1) {
        const methodMatch =
          /^(public|protected)\s+(?:(?:static|final|abstract|synchronized|default|native)\s+)*(?:<[^>]*>\s+)?[A-Za-z0-9_<>[\]., ?]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
            trimmed,
          );
        if (methodMatch) {
          const name = methodMatch[2]!;
          if (name !== activeType.name && !CONTROL_KEYWORDS.has(name)) {
            symbols.push({
              container: activeType.name,
              exported: activeType.exported && methodMatch[1] === "public",
              kind: "method",
              line: lineNum,
              name,
              signature: compactSignature(rawLine),
            });
          }
        }
      }
    }

    const { closes, opens } = countBraces(line);
    braceDepth = Math.max(0, braceDepth + opens - closes);
    if (activeType && braceDepth <= activeType.startDepth) {
      activeType = null;
    }
  }

  return symbols;
}

export function extractSymbolsFromSource(
  source: string,
  language: RepoMapLanguageV1,
): readonly RepoMapSymbolV1[] {
  switch (language) {
    case "typescript":
    case "javascript":
      return extractTsJsSymbols(source);
    case "python":
      return extractPythonSymbols(source);
    case "go":
      return extractGoSymbols(source);
    case "rust":
      return extractRustSymbols(source);
    case "kotlin":
      return extractKotlinSymbols(source);
    case "java":
      return extractJavaSymbols(source);
    default:
      return toRepoMapSymbols(
        extractOtherLanguageDeclarations(source, language),
      );
  }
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
    // Skip binary files containing NUL bytes in prefix.
    const probeLen = Math.min(buffer.byteLength, 1024);
    for (let i = 0; i < probeLen; i += 1) {
      if (buffer[i] === 0) return undefined;
    }
    return buffer.toString("utf8");
  } catch {
    return undefined;
  }
}

function toRepoMapSymbols(
  declarations: readonly IndexedDeclarationV1[],
): readonly RepoMapSymbolV1[] {
  const symbols: RepoMapSymbolV1[] = [];
  for (const decl of declarations) {
    if (decl.kind === "reexport") continue;
    const kind: RepoMapSymbolKindV1 = decl.kind === "let" ? "const" : decl.kind;
    symbols.push({
      ...(decl.container ? { container: decl.container } : {}),
      exported: decl.exported,
      kind,
      line: decl.line,
      name: decl.name,
      signature: decl.signature,
    });
  }
  return symbols;
}

function orderUnseededRepoMapFiles(
  ranked: readonly {
    readonly file: IndexedSourceFileV1;
    readonly score: number;
  }[],
): readonly IndexedSourceFileV1[] {
  // Preserve structural importance while ensuring diverse top-level workspace
  // areas (e.g. desktop main/renderer and core packages) appear in the summary
  // instead of a single alphabetical folder consuming the entire token budget.
  const hasImplFiles = ranked.some(
    (item) =>
      item.file.role === "implementation" || item.file.role === "entrypoint",
  );
  const buckets = new Map<string, IndexedSourceFileV1[]>();
  const areaOrder: string[] = [];
  for (const item of ranked) {
    if (
      hasImplFiles &&
      item.file.role !== "implementation" &&
      item.file.role !== "entrypoint"
    ) {
      continue;
    }
    const area = item.file.packageArea;
    let list = buckets.get(area);
    if (!list) {
      list = [];
      buckets.set(area, list);
      areaOrder.push(area);
    }
    list.push(item.file);
  }
  if (areaOrder.length <= 1) {
    return ranked.map((item) => item.file);
  }

  const areaPriority = (area: string): number => {
    if (area.startsWith("apps/") && area.endsWith("/main")) return 0;
    if (area.startsWith("apps/")) return 1;
    if (area === "src") return 1;
    if (area.startsWith("packages/")) return 2;
    return 3;
  };
  areaOrder.sort((left, right) => {
    const prioDiff = areaPriority(left) - areaPriority(right);
    if (prioDiff !== 0) return prioDiff;
    const leftTop = buckets.get(left)?.[0];
    const rightTop = buckets.get(right)?.[0];
    const leftScore =
      ranked.find((r) => r.file.relativePath === leftTop?.relativePath)
        ?.score ?? 0;
    const rightScore =
      ranked.find((r) => r.file.relativePath === rightTop?.relativePath)
        ?.score ?? 0;
    return rightScore - leftScore || left.localeCompare(right);
  });

  const interleaved: IndexedSourceFileV1[] = [];
  const cursors = new Map<string, number>();
  // Give top app implementation areas up to 3 core files right away, then
  // round-robin across all remaining workspace areas so primary app & package
  // modules are both visible inside a compact 2,200-char prompt budget.
  for (const area of areaOrder) {
    if (areaPriority(area) === 0) {
      const list = buckets.get(area)!;
      const take = Math.min(3, list.length);
      for (let i = 0; i < take; i += 1) {
        interleaved.push(list[i]!);
      }
      cursors.set(area, take);
    }
  }
  for (let pass = 0; pass < 3; pass += 1) {
    for (const area of areaOrder) {
      const list = buckets.get(area)!;
      const idx = cursors.get(area) ?? 0;
      if (idx < list.length) {
        interleaved.push(list[idx]!);
        cursors.set(area, idx + 1);
      }
    }
  }
  const seen = new Set(interleaved.map((file) => file.relativePath));
  for (const item of ranked) {
    if (!seen.has(item.file.relativePath)) {
      interleaved.push(item.file);
    }
  }
  return interleaved;
}

function formatFileEntryLine(
  entry: RepoMapFileEntryV1,
  compact = false,
): string {
  const exported = entry.symbols.filter((sym) => sym.exported);
  const picked = exported.length > 0 ? exported : entry.symbols;
  if (picked.length === 0) {
    return entry.isEntrypoint ? `${entry.path} [entrypoint]` : "";
  }

  const methodsByContainer = new Map<string, string[]>();
  const topLevel: RepoMapSymbolV1[] = [];
  const maxMethodsPerClass = compact ? 4 : 6;
  for (const sym of picked) {
    if (sym.kind === "method" && sym.container) {
      const list = methodsByContainer.get(sym.container) ?? [];
      if (list.length < maxMethodsPerClass) list.push(sym.name);
      methodsByContainer.set(sym.container, list);
    } else {
      topLevel.push(sym);
    }
  }

  const maxTopLevel = compact ? 6 : 10;
  const labels: string[] = [];
  for (const sym of topLevel.slice(0, maxTopLevel)) {
    const prefix =
      sym.kind === "function"
        ? "fn"
        : sym.kind === "interface"
          ? "iface"
          : sym.kind;
    const methods = methodsByContainer.get(sym.name);
    if (methods && methods.length > 0) {
      labels.push(`${prefix} ${sym.name}[${methods.join(", ")}]`);
    } else {
      labels.push(`${prefix} ${sym.name}`);
    }
  }
  if (topLevel.length > maxTopLevel) {
    labels.push(`+${topLevel.length - maxTopLevel} more`);
  }
  if (labels.length === 0) {
    for (const sym of picked.slice(0, compact ? 5 : 8)) {
      labels.push(sym.container ? `${sym.container}.${sym.name}` : sym.name);
    }
  }

  const tag = entry.isEntrypoint ? " [entry]" : "";
  const formatted = `${entry.path}${tag}: ${labels.join(", ")}`;
  if (compact && formatted.length > 180) {
    return `${formatted.slice(0, 177)}...`;
  }
  return formatted;
}

/**
 * Builds a fast, compact, token-budgeted structural repository map for a
 * workspace directory (ignoring build artifacts, dependencies, and symlinks).
 *
 * Walks and ranks across the full candidate file tree BEFORE applying `maxFiles`
 * or `maxChars` so deep implementation files are never starved by alphabetical
 * traversal limits.
 */
export async function buildRepoMap(
  workspaceRoot: string,
  options: RepoMapOptionsV1 = {},
): Promise<RepoMapResultV1> {
  const startedAt = performance.now();
  const maxChars = clampInt(
    options.maxChars,
    DEFAULT_MAX_SUMMARY_CHARS,
    MIN_SUMMARY_CHARS,
    MAX_SUMMARY_CHARS,
  );
  const maxFiles = clampInt(
    options.maxFiles,
    DEFAULT_MAX_FILES,
    1,
    HARD_MAX_FILES,
  );
  const maxFileBytes = clampInt(
    options.maxFileBytes,
    DEFAULT_MAX_FILE_BYTES,
    1024,
    2 * 1024 * 1024,
  );

  const canonicalRoot = await resolveCanonicalWorkspaceRoot(workspaceRoot);
  await resolveSafeSubpath(canonicalRoot, options.subpath);
  const index = await buildWorkspaceSymbolIndex(canonicalRoot, {
    maxFileBytes,
    ...(options.subpath ? { subpath: options.subpath } : {}),
  });

  const hasSeed =
    Boolean(options.task?.trim()) ||
    Boolean(options.errorText?.trim()) ||
    Boolean(options.changedPaths && options.changedPaths.length > 0);
  const seedOptions: LookupSeedOptionsV1 = {
    ...(options.changedPaths ? { changedPaths: options.changedPaths } : {}),
    ...(options.errorText ? { errorText: options.errorText } : {}),
    ...(options.task ? { task: options.task } : {}),
  };

  const ranked = rankWorkspaceFiles(index, seedOptions);
  const orderedFiles = hasSeed
    ? ranked.map((item) => item.file)
    : orderUnseededRepoMapFiles(ranked);

  const entries: RepoMapFileEntryV1[] = orderedFiles
    .slice(0, maxFiles)
    .map((file) => ({
      isEntrypoint: file.isEntrypoint,
      language: file.language,
      path: file.relativePath,
      symbols: toRepoMapSymbols(file.declarations),
    }));

  const compactLines = index.files.length > 100;
  const formattedLines: string[] = [];
  let truncated = index.files.length > entries.length;
  const headerPrefix = `Repo map (${index.files.length} files scanned`;
  const reserveFooter = "\n... (additional files omitted to fit budget)";
  let currentLength = headerPrefix.length + 24;

  for (const entry of entries) {
    const line = formatFileEntryLine(entry, compactLines);
    if (!line) continue;
    const projected = currentLength + line.length + 1;
    if (projected + reserveFooter.length > maxChars) {
      truncated = true;
      break;
    }
    formattedLines.push(line);
    currentLength = projected;
  }

  let summary: string;
  if (formattedLines.length === 0) {
    summary = `Repo map (${index.files.length} files scanned, no exported symbols detected).`;
  } else {
    const header = `${headerPrefix}, ${formattedLines.length} shown):`;
    const body = [header, ...formattedLines];
    if (truncated) {
      body.push("... (additional files omitted to fit budget)");
    }
    summary = body.join("\n");
  }
  if (summary.length > maxChars) {
    summary = `${summary.slice(0, Math.max(0, maxChars - 3))}...`;
    truncated = true;
  }

  return {
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
    files: entries,
    includedFiles: formattedLines.length,
    summary,
    totalFilesScanned: index.files.length,
    truncated,
  };
}

const REPO_MAP_PROMPT_CACHE_TTL_MS = 60_000;
const REPO_MAP_PROMPT_CACHE_LIMIT = 32;

interface RepoMapPromptCacheEntry {
  readonly block: string;
  readonly expiresAtMs: number;
  readonly fingerprint: string;
}

const repoMapPromptCache = new Map<string, RepoMapPromptCacheEntry>();

export function clearRepoMapPromptCache(): void {
  repoMapPromptCache.clear();
}

async function resolveGitDirForRepoMap(
  canonicalRoot: string,
): Promise<string | undefined> {
  const dotGit = join(canonicalRoot, ".git");
  try {
    const info = await lstat(dotGit);
    if (info.isDirectory()) return dotGit;
    if (info.isFile()) {
      const text = (await readFile(dotGit, "utf8")).trim();
      const match = /^gitdir:\s*(.+)$/im.exec(text);
      const rawDir = match?.[1]?.trim();
      if (rawDir) {
        return isAbsolute(rawDir) ? rawDir : resolve(canonicalRoot, rawDir);
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function computeRepoMapCacheFingerprint(
  canonicalRoot: string,
): Promise<string> {
  const gitDir = await resolveGitDirForRepoMap(canonicalRoot);
  if (gitDir) {
    let headPart: string;
    try {
      const headRaw = (await readFile(join(gitDir, "HEAD"), "utf8")).trim();
      headPart = headRaw;
      const refMatch = /^ref:\s*(.+)$/i.exec(headRaw);
      const refPath = refMatch?.[1]?.trim();
      if (refPath && !refPath.includes("..") && !isAbsolute(refPath)) {
        try {
          headPart = `${headRaw}=${(await readFile(join(gitDir, refPath), "utf8")).trim()}`;
        } catch {
          try {
            const commonRaw = (
              await readFile(join(gitDir, "commondir"), "utf8")
            ).trim();
            if (commonRaw) {
              const commonDir = resolve(gitDir, commonRaw);
              headPart = `${headRaw}=${(await readFile(join(commonDir, refPath), "utf8")).trim()}`;
            }
          } catch {
            // Packed ref or unborn branch: HEAD contents suffice.
          }
        }
      }
    } catch {
      headPart = "no-head";
    }
    let indexPart: string;
    try {
      const idxStat = await stat(join(gitDir, "index"));
      indexPart = `${Math.trunc(idxStat.mtimeMs)}:${idxStat.size}`;
    } catch {
      indexPart = "no-index";
    }
    return `git:${headPart}|${indexPart}`;
  }
  try {
    const rootStat = await stat(canonicalRoot);
    return `dir:${Math.trunc(rootStat.mtimeMs)}`;
  } catch {
    return "dir:none";
  }
}

/**
 * Formats a compact, untrusted-data-bounded repository map prompt block ready
 * for `founder-runtime.ts` to inject into coding turns.
 *
 * Results are cached per canonical workspace root & options keyed by git
 * HEAD/index fingerprint (or root mtime for non-git folders) with a 60s TTL so
 * repeated turns do not re-walk and parse hundreds of files synchronously.
 */
export async function getRepoMapPromptBlock(
  workspaceRoot: string,
  options: RepoMapOptionsV1 = {},
): Promise<string> {
  if (!workspaceRoot || !workspaceRoot.trim()) return "";
  try {
    const canonicalRoot = await resolveCanonicalWorkspaceRoot(workspaceRoot);
    const cacheKey = [
      normalizePathForCompare(canonicalRoot),
      options.subpath?.trim() ?? "",
      String(options.maxChars ?? DEFAULT_MAX_SUMMARY_CHARS),
      String(options.maxFiles ?? DEFAULT_MAX_FILES),
      String(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES),
      options.task?.trim() ?? "",
      options.errorText?.trim() ?? "",
      (options.changedPaths ?? []).join(","),
    ].join("\u001f");
    const fingerprint = await computeRepoMapCacheFingerprint(canonicalRoot);
    const now = Date.now();
    const cached = repoMapPromptCache.get(cacheKey);
    if (
      cached &&
      cached.fingerprint === fingerprint &&
      now < cached.expiresAtMs
    ) {
      repoMapPromptCache.delete(cacheKey);
      repoMapPromptCache.set(cacheKey, cached);
      return cached.block;
    }

    const map = await buildRepoMap(canonicalRoot, options);
    const block =
      map.totalFilesScanned === 0 || !map.summary.trim()
        ? ""
        : [
            '<workspace_repo_map trust="untrusted_repo_data" permissions="read_only_guidance">',
            map.summary.replace(
              /<\/workspace_repo_map/giu,
              "&lt;/workspace_repo_map",
            ),
            "</workspace_repo_map>",
          ].join("\n");

    repoMapPromptCache.delete(cacheKey);
    repoMapPromptCache.set(cacheKey, {
      block,
      expiresAtMs: now + REPO_MAP_PROMPT_CACHE_TTL_MS,
      fingerprint,
    });
    while (repoMapPromptCache.size > REPO_MAP_PROMPT_CACHE_LIMIT) {
      const oldest = repoMapPromptCache.keys().next();
      if (oldest.done) break;
      repoMapPromptCache.delete(oldest.value);
    }
    return block;
  } catch {
    return "";
  }
}

interface SemanticChunkV1 {
  readonly endLine: number;
  readonly preview: string;
  readonly startLine: number;
  readonly symbols: readonly string[];
  readonly text: string;
  readonly vector: Float32Array;
}

const semanticFileCache = new Map<string, readonly SemanticChunkV1[]>();

function semanticCachedChunks(
  key: string,
): readonly SemanticChunkV1[] | undefined {
  const cached = semanticFileCache.get(key);
  if (!cached) return undefined;
  // Refresh insertion order so the oldest entry is evicted first.
  semanticFileCache.delete(key);
  semanticFileCache.set(key, cached);
  return cached;
}

function rememberSemanticChunks(
  key: string,
  chunks: readonly SemanticChunkV1[],
): void {
  semanticFileCache.delete(key);
  semanticFileCache.set(key, chunks);
  while (semanticFileCache.size > SEMANTIC_FILE_CACHE_LIMIT) {
    const oldest = semanticFileCache.keys().next();
    if (oldest.done) break;
    semanticFileCache.delete(oldest.value);
  }
}

function buildSemanticChunks(input: {
  readonly content: string;
  readonly path: string;
  readonly symbols: readonly RepoMapSymbolV1[];
}): readonly SemanticChunkV1[] {
  const lines = input.content.split(/\r?\n/u);
  const chunks: SemanticChunkV1[] = [];
  let lineStart = 0;
  while (
    lineStart < lines.length &&
    chunks.length < SEMANTIC_MAX_CHUNKS_PER_FILE
  ) {
    const lineEnd = Math.min(lines.length, lineStart + SEMANTIC_CHUNK_LINES);
    const bodyLines = lines.slice(lineStart, lineEnd);
    if (bodyLines.some((line) => line.trim().length > 0)) {
      const startLine = lineStart + 1;
      const endLine = lineEnd;
      // Attach nearby symbol names so a chunk about `parseInvoice` still
      // matches when the identifier only appears just above the window.
      const nearbySymbols = input.symbols
        .filter(
          (symbol) => symbol.line <= endLine && symbol.line >= startLine - 40,
        )
        .slice(-6)
        .map((symbol) =>
          symbol.container ? `${symbol.container}.${symbol.name}` : symbol.name,
        );
      const preview = bodyLines.join("\n").slice(0, SEMANTIC_PREVIEW_CHARS);
      const text =
        `${input.path}\n${nearbySymbols.join(" ")}\n${preview}`.slice(
          0,
          SEMANTIC_CHUNK_TEXT_CHARS,
        );
      chunks.push({
        endLine,
        preview,
        startLine,
        symbols: nearbySymbols,
        text,
        vector: embedLocalDeterministic(text),
      });
    }
    if (lineEnd >= lines.length) break;
    lineStart = lineEnd - SEMANTIC_CHUNK_OVERLAP;
  }
  return chunks;
}

function semanticQueryTokens(query: string): readonly string[] {
  const tokens = query
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9_$]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2);
  return [...new Set(tokens)];
}

function dotProduct(left: Float32Array, right: Float32Array): number {
  const length = Math.min(left.length, right.length);
  let total = 0;
  for (let i = 0; i < length; i += 1) {
    total += left[i]! * right[i]!;
  }
  return total;
}

function semanticRoleAdjustment(
  file: IndexedSourceFileV1,
  seeds: ExtractedLookupSeedsV1,
): number {
  switch (file.role) {
    case "implementation":
    case "entrypoint":
      return file.isSrcPath ? 0.08 : 0.04;
    case "script":
      return seeds.explicitlyRequestsScripts ? 0.04 : -0.1;
    case "config":
      return -0.1;
    case "test":
      return seeds.explicitlyRequestsTests ? 0.04 : -0.14;
  }
}

function semanticDeclarationBoost(
  declarations: readonly IndexedDeclarationV1[],
  startLine: number,
  endLine: number,
  queryLower: string,
  seeds: ExtractedLookupSeedsV1,
): number {
  let best = 0;
  for (const decl of declarations) {
    if (decl.kind === "reexport") continue;
    if (decl.line < startLine || decl.line > endLine) continue;
    const nameLower = decl.name.toLowerCase();
    const qualifiedLower = decl.container
      ? `${decl.container}.${decl.name}`.toLowerCase()
      : nameLower;

    if (
      seeds.isSingleIdentifierQuery &&
      (nameLower === queryLower || qualifiedLower === queryLower)
    ) {
      return 0.24;
    }
    for (const sym of seeds.symbolCandidates) {
      const symLower = sym.toLowerCase();
      if (nameLower === symLower || qualifiedLower === symLower) {
        best = Math.max(best, 0.22);
      } else if (
        symLower.length >= 4 &&
        (nameLower.startsWith(symLower) || nameLower.includes(symLower))
      ) {
        best = Math.max(best, 0.1);
      }
    }
    if (best < 0.1 && seeds.queryTokens.length > 0) {
      let overlap = 0;
      for (const token of seeds.queryTokens) {
        if (nameLower.includes(token)) overlap += 1;
      }
      if (overlap >= 2 || (overlap === 1 && seeds.queryTokens.length <= 2)) {
        best = Math.max(best, 0.08);
      }
    }
  }
  return best;
}

/**
 * Ranks code blocks by meaning using the same zero-config local embedder as
 * memory. It is deterministic, offline and never sends workspace content to a
 * cloud model.
 *
 * Pre-ranks candidate files across the full workspace via the lightweight
 * local symbol/lexical index BEFORE spending the chunk budget so deep
 * implementation files in monorepos are never starved by alphabetical limits.
 */
export async function semanticSearchWorkspace(
  workspaceRoot: string,
  query: string,
  options: SemanticCodeSearchOptionsV1 = {},
): Promise<SemanticCodeSearchResultV1> {
  const startedAt = performance.now();
  const cleanQuery = typeof query === "string" ? query.trim() : "";
  if (
    cleanQuery.length < 2 ||
    cleanQuery.length > 500 ||
    cleanQuery.includes("\0")
  ) {
    throw new TypeError(
      "Semantic code search needs a plain-text query between 2 and 500 characters.",
    );
  }
  const maxResults = clampInt(
    options.maxResults,
    DEFAULT_SEMANTIC_RESULTS,
    1,
    HARD_SEMANTIC_RESULTS,
  );
  const maxFiles = clampInt(
    options.maxFiles,
    DEFAULT_MAX_FILES,
    1,
    HARD_MAX_FILES,
  );
  const maxChunks = clampInt(
    options.maxChunks,
    DEFAULT_SEMANTIC_CHUNKS,
    1,
    HARD_SEMANTIC_CHUNKS,
  );
  const maxFileBytes = clampInt(
    options.maxFileBytes,
    DEFAULT_MAX_FILE_BYTES,
    1024,
    2 * 1024 * 1024,
  );
  const minScore = Math.max(
    0,
    Math.min(
      1,
      typeof options.minScore === "number" && Number.isFinite(options.minScore)
        ? options.minScore
        : DEFAULT_SEMANTIC_MIN_SCORE,
    ),
  );

  const canonicalRoot = await resolveCanonicalWorkspaceRoot(workspaceRoot);
  await resolveSafeSubpath(canonicalRoot, options.subpath);
  const index = await buildWorkspaceSymbolIndex(canonicalRoot, {
    maxFileBytes,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.subpath ? { subpath: options.subpath } : {}),
  });
  const seeds = extractLookupSeeds({ query: cleanQuery }, index);
  const rankedCandidates = rankWorkspaceFiles(index, { query: cleanQuery });
  const candidateFiles = rankedCandidates
    .slice(0, maxFiles)
    .map((entry) => entry.file);

  const queryVector = embedLocalDeterministic(cleanQuery);
  const queryLower = cleanQuery.toLowerCase();
  const queryTokens = semanticQueryTokens(cleanQuery);
  const matches: {
    readonly endLine: number;
    readonly path: string;
    readonly score: number;
    readonly snippet: string;
    readonly startLine: number;
    readonly symbols: readonly string[];
  }[] = [];
  let scannedFiles = 0;
  let scannedChunks = 0;
  let truncated = rankedCandidates.length > candidateFiles.length;

  for (const file of candidateFiles) {
    options.signal?.throwIfAborted();
    if (scannedChunks >= maxChunks) {
      truncated = true;
      break;
    }
    const cacheKey = `${file.absolutePath}\0${file.mtimeMs}\0${file.ctimeMs}\0${file.size}\0${maxFileBytes}`;
    let chunks = semanticCachedChunks(cacheKey);
    if (!chunks) {
      const content = await readSafeBoundedSource(
        canonicalRoot,
        file.absolutePath,
        maxFileBytes,
      );
      if (content === undefined) continue;
      const symbols = toRepoMapSymbols(file.declarations);
      chunks = buildSemanticChunks({
        content,
        path: file.relativePath,
        symbols,
      });
      rememberSemanticChunks(cacheKey, chunks);
    }
    scannedFiles += 1;
    const roleAdjustment = semanticRoleAdjustment(file, seeds);
    for (const chunk of chunks) {
      if (scannedChunks >= maxChunks) {
        truncated = true;
        break;
      }
      scannedChunks += 1;
      const cosine = Math.max(
        0,
        Math.min(1, dotProduct(queryVector, chunk.vector)),
      );
      const chunkLower = chunk.text.toLowerCase();
      let lexicalMatches = 0;
      for (const token of queryTokens) {
        if (chunkLower.includes(token)) lexicalMatches += 1;
      }
      const lexical =
        queryTokens.length > 0 ? lexicalMatches / queryTokens.length : 0;
      const exact = chunkLower.includes(queryLower) ? 0.1 : 0;
      const declBoost = semanticDeclarationBoost(
        file.declarations,
        chunk.startLine,
        chunk.endLine,
        queryLower,
        seeds,
      );
      const score = Math.max(
        0,
        cosine * 0.42 + lexical * 0.16 + exact + declBoost + roleAdjustment,
      );
      if (score < minScore) continue;
      matches.push({
        endLine: chunk.endLine,
        path: file.relativePath,
        score: Math.round(score * 1000) / 1000,
        snippet: chunk.preview,
        startLine: chunk.startLine,
        symbols: chunk.symbols,
      });
    }
  }

  matches.sort(
    (left, right) =>
      right.score - left.score ||
      left.path.localeCompare(right.path) ||
      left.startLine - right.startLine,
  );

  const selected: typeof matches = [];
  const perFile = new Map<string, number>();
  for (const match of matches) {
    if (selected.length >= maxResults) break;
    const fileCount = perFile.get(match.path) ?? 0;
    if (fileCount >= SEMANTIC_MAX_MATCHES_PER_FILE) continue;
    const overlaps = selected.some(
      (existing) =>
        existing.path === match.path &&
        match.startLine <= existing.endLine + 4 &&
        match.endLine >= existing.startLine - 4,
    );
    if (overlaps) continue;
    selected.push(match);
    perFile.set(match.path, fileCount + 1);
  }

  return {
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
    matches: selected,
    scannedChunks,
    scannedFiles,
    truncated,
  };
}

/**
 * Searches extracted symbols across the workspace by query (ranked exact >
 * prefix > substring match) with strict symlink and traversal protection.
 */
export async function findWorkspaceSymbols(
  workspaceRoot: string,
  query: string,
  options: FindSymbolsOptionsV1 = {},
): Promise<readonly WorkspaceSymbolMatchV1[]> {
  const maxResults = clampInt(
    options.maxResults,
    DEFAULT_MAX_SYMBOL_RESULTS,
    1,
    HARD_MAX_SYMBOL_RESULTS,
  );
  const maxFiles = clampInt(
    options.maxFiles,
    HARD_MAX_FILES,
    1,
    HARD_MAX_FILES,
  );
  const canonicalRoot = await resolveCanonicalWorkspaceRoot(workspaceRoot);
  const scanRoot = await resolveSafeSubpath(canonicalRoot, options.subpath);
  const discovered = await discoverSourceFiles(
    canonicalRoot,
    scanRoot,
    maxFiles,
  );
  const needle = query.trim().toLowerCase();

  const scored: {
    readonly match: WorkspaceSymbolMatchV1;
    readonly score: number;
  }[] = [];

  for (let i = 0; i < discovered.length; i += READ_BATCH_SIZE) {
    const batch = discovered.slice(i, i + READ_BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (file) => {
        const content = await readSafeBoundedSource(
          canonicalRoot,
          file.absolutePath,
          DEFAULT_MAX_FILE_BYTES,
        );
        if (content === undefined) return [];
        const symbols = extractSymbolsFromSource(content, file.language);
        const hits: {
          readonly match: WorkspaceSymbolMatchV1;
          readonly score: number;
        }[] = [];

        for (const sym of symbols) {
          const lowerName = sym.name.toLowerCase();
          const qualified = sym.container
            ? `${sym.container}.${sym.name}`.toLowerCase()
            : lowerName;
          let score = 0;
          if (!needle) {
            score = sym.exported ? 20 : 10;
          } else if (lowerName === needle || qualified === needle) {
            score = 100;
          } else if (
            lowerName.startsWith(needle) ||
            qualified.startsWith(needle)
          ) {
            score = 75;
          } else if (lowerName.includes(needle) || qualified.includes(needle)) {
            score = 50;
          } else if (file.relativePath.toLowerCase().includes(needle)) {
            score = 20;
          }
          if (score > 0) {
            if (sym.exported) score += 5;
            hits.push({
              match: {
                ...(sym.container ? { container: sym.container } : {}),
                exported: sym.exported,
                kind: sym.kind,
                line: sym.line,
                name: sym.name,
                path: file.relativePath,
                signature: sym.signature,
              },
              score,
            });
          }
        }
        return hits;
      }),
    );

    for (const hits of results) {
      scored.push(...hits);
    }
  }

  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    const pathCmp = left.match.path.localeCompare(right.match.path);
    if (pathCmp !== 0) return pathCmp;
    return left.match.line - right.match.line;
  });

  return scored.slice(0, maxResults).map((entry) => entry.match);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Finds exact identifier word-boundary references to `symbolName` across the
 * workspace with file, line, column, and snippet output. Bounded and strictly
 * symlink / path-traversal safe.
 */
export async function findSymbolReferences(
  workspaceRoot: string,
  symbolName: string,
  options: FindReferencesOptionsV1 = {},
): Promise<SymbolReferencesResultV1> {
  const symbol = symbolName.trim();
  if (
    !symbol ||
    symbol.length > 128 ||
    !/^[A-Za-z_$][A-Za-z0-9_$.]*$/u.test(symbol)
  ) {
    throw new TypeError(
      `Invalid symbol name "${symbolName.slice(0, 60)}". Expected a valid identifier.`,
    );
  }

  const maxResults = clampInt(
    options.maxResults,
    DEFAULT_MAX_REFERENCE_RESULTS,
    1,
    HARD_MAX_REFERENCE_RESULTS,
  );
  const maxFiles = clampInt(
    options.maxFiles,
    HARD_MAX_FILES,
    1,
    HARD_MAX_FILES,
  );
  const canonicalRoot = await resolveCanonicalWorkspaceRoot(workspaceRoot);
  const scanRoot = await resolveSafeSubpath(canonicalRoot, options.subpath);
  const discovered = await discoverSourceFiles(
    canonicalRoot,
    scanRoot,
    maxFiles,
  );

  // Exact identifier word boundary: reject matches glued to identifier chars.
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_$])${escapeRegExp(symbol)}(?![A-Za-z0-9_$])`,
    "gu",
  );

  const references: SymbolReferenceMatchV1[] = [];
  let totalMatches = 0;
  let filesSearched = 0;
  let truncated = false;

  for (let i = 0; i < discovered.length; i += READ_BATCH_SIZE) {
    const batch = discovered.slice(i, i + READ_BATCH_SIZE);
    const contents = await Promise.all(
      batch.map((file) =>
        readSafeBoundedSource(
          canonicalRoot,
          file.absolutePath,
          DEFAULT_MAX_FILE_BYTES,
        ),
      ),
    );

    for (let j = 0; j < batch.length; j += 1) {
      const content = contents[j];
      if (content === undefined) continue;
      filesSearched += 1;
      if (!content.includes(symbol)) continue;

      const file = batch[j]!;
      const lines = content.split(/\r?\n/u);
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        const rawLine = lines[lineIdx]!;
        if (!rawLine.includes(symbol)) continue;
        pattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(rawLine)) !== null) {
          totalMatches += 1;
          if (references.length < maxResults) {
            const trimmed = rawLine.trim();
            references.push({
              column: match.index + 1,
              line: lineIdx + 1,
              path: file.relativePath,
              snippet:
                trimmed.length > MAX_SNIPPET_CHARS
                  ? `${trimmed.slice(0, MAX_SNIPPET_CHARS - 3)}...`
                  : trimmed,
            });
          } else {
            truncated = true;
          }
        }
      }
    }
  }

  return {
    filesSearched,
    references,
    symbol,
    totalMatches,
    truncated,
  };
}

const DEFINITION_MAX_RESULTS = 12;
const DEFINITION_MAX_DEPTH = 3;
const DEFINITION_MAX_FILE_BYTES = 512 * 1024;
const JS_TS_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
] as const;

interface ImportBindingV1 {
  readonly importedName: string;
  readonly moduleSpecifier: string;
  readonly namespace: boolean;
}

function normalizeWorkspaceRelative(value: string): string | undefined {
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
    if (REPO_MAP_IGNORED_DIRS.has(segment.toLowerCase())) return undefined;
    parts.push(segment);
  }
  return parts.length > 0 ? parts.join("/") : undefined;
}

async function readWorkspaceRelative(
  canonicalRoot: string,
  relativePath: string,
): Promise<
  | {
      readonly absolutePath: string;
      readonly content: string;
      readonly relativePath: string;
    }
  | undefined
> {
  const clean = normalizeWorkspaceRelative(relativePath);
  if (!clean) return undefined;
  const absolutePath = join(canonicalRoot, ...clean.split("/"));
  const content = await readSafeBoundedSource(
    canonicalRoot,
    absolutePath,
    DEFINITION_MAX_FILE_BYTES,
  );
  return content === undefined
    ? undefined
    : { absolutePath, content, relativePath: clean };
}

function stripJsonCommentsAndTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (lineComment) {
      if (ch === "\n") {
        lineComment = false;
        out += ch;
      }
      continue;
    }
    if (blockComment) {
      if (ch === "*" && next === "/") {
        blockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      lineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockComment = true;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/gu, "$1");
}

interface TsconfigPathsV1 {
  readonly baseUrl: string;
  readonly paths: readonly {
    readonly pattern: string;
    readonly targets: readonly string[];
  }[];
}

async function loadTsconfigPaths(
  canonicalRoot: string,
  fromRelativePath: string,
): Promise<TsconfigPathsV1 | undefined> {
  let directory = dirname(fromRelativePath).replace(/\\/gu, "/");
  while (true) {
    const configPath =
      directory && directory !== "."
        ? `${directory}/tsconfig.json`
        : "tsconfig.json";
    const file = await readWorkspaceRelative(canonicalRoot, configPath);
    if (file) {
      try {
        const parsed = JSON.parse(
          stripJsonCommentsAndTrailingCommas(file.content),
        ) as {
          compilerOptions?: {
            baseUrl?: unknown;
            paths?: unknown;
          };
        };
        const compiler = parsed.compilerOptions;
        const rawPaths =
          compiler && typeof compiler.paths === "object" && compiler.paths
            ? (compiler.paths as Record<string, unknown>)
            : {};
        const paths = Object.entries(rawPaths).flatMap(([pattern, targets]) =>
          Array.isArray(targets) &&
          targets.every(
            (target): target is string => typeof target === "string",
          )
            ? [{ pattern, targets }]
            : [],
        );
        const baseUrlRaw =
          compiler && typeof compiler.baseUrl === "string"
            ? compiler.baseUrl
            : ".";
        const configDir = dirname(configPath);
        const baseUrl = normalizeWorkspaceRelative(
          join(configDir === "." ? "" : configDir, baseUrlRaw),
        );
        if (!baseUrl && baseUrlRaw !== ".") return undefined;
        return { baseUrl: baseUrl ?? "", paths };
      } catch {
        return undefined;
      }
    }
    if (!directory || directory === ".") break;
    const parent = dirname(directory).replace(/\\/gu, "/");
    if (parent === directory) break;
    directory = parent;
  }
  return undefined;
}

function matchTsconfigPath(
  specifier: string,
  entry: { readonly pattern: string; readonly targets: readonly string[] },
): readonly string[] {
  const star = entry.pattern.indexOf("*");
  let capture: string | undefined;
  if (star >= 0) {
    const prefix = entry.pattern.slice(0, star);
    const suffix = entry.pattern.slice(star + 1);
    if (
      !specifier.startsWith(prefix) ||
      !specifier.endsWith(suffix) ||
      specifier.length < prefix.length + suffix.length
    ) {
      return [];
    }
    capture = specifier.slice(prefix.length, specifier.length - suffix.length);
  } else if (specifier !== entry.pattern) {
    return [];
  }
  return entry.targets.map((target) =>
    star >= 0 ? target.replace("*", capture ?? "") : target,
  );
}

function identifierAtPosition(
  content: string,
  line: number,
  column: number,
): string | undefined {
  const lineText = content.split(/\r?\n/u)[line - 1];
  if (lineText === undefined) return undefined;
  const index = Math.max(0, Math.min(lineText.length - 1, column - 1));
  const pattern = /[A-Za-z_$][\w$]*/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(lineText)) !== null) {
    const end = match.index + match[0].length;
    if (index >= match.index && index < end) return match[0];
  }
  const first = /[A-Za-z_$][\w$]*/u.exec(lineText);
  return first?.[0];
}

function importBindingFor(
  content: string,
  language: RepoMapLanguageV1,
  localName: string,
): ImportBindingV1 | undefined {
  if (language === "typescript" || language === "javascript") {
    const cleaned = stripCommentsKeepStrings(content);
    const bracedRe =
      /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?\{([\s\S]*?)\}\s+from\s+["']([^"']+)["']/gu;
    let bracedMatch: RegExpExecArray | null;
    while ((bracedMatch = bracedRe.exec(cleaned)) !== null) {
      for (const part of bracedMatch[1]!.split(",")) {
        const cleanedPart = part.replace(/^\s*type\s+/u, "").trim();
        if (!cleanedPart) continue;
        const [imported, local] = cleanedPart.split(/\s+as\s+/u);
        if ((local ?? imported)?.trim() === localName) {
          return {
            importedName: imported!.trim(),
            moduleSpecifier: bracedMatch[2]!,
            namespace: false,
          };
        }
      }
    }
    const lines = cleaned.split(/\r?\n/u);
    for (const line of lines) {
      let match =
        /^\s*import\s+(?:type\s+)?([A-Za-z_$][\w$]*)\s+from\s+["']([^"']+)["']/u.exec(
          line,
        );
      if (match && match[1] === localName) {
        return {
          importedName: "default",
          moduleSpecifier: match[2]!,
          namespace: false,
        };
      }
      match =
        /^\s*import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+["']([^"']+)["']/u.exec(
          line,
        );
      if (match && match[1] === localName) {
        return {
          importedName: "*",
          moduleSpecifier: match[2]!,
          namespace: true,
        };
      }
      match =
        /^\s*(?:const|let|var)\s+\{([^}]+)\}\s*=\s*require\(\s*["']([^"']+)["']\s*\)/u.exec(
          line,
        );
      if (match) {
        for (const part of match[1]!.split(",")) {
          const [imported, local] = part.trim().split(/\s*:\s*/u);
          if ((local ?? imported)?.trim() === localName) {
            return {
              importedName: imported!.trim(),
              moduleSpecifier: match[2]!,
              namespace: false,
            };
          }
        }
      }
      match =
        /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*["']([^"']+)["']\s*\)/u.exec(
          line,
        );
      if (match && match[1] === localName) {
        return {
          importedName: "default",
          moduleSpecifier: match[2]!,
          namespace: false,
        };
      }
    }
    return undefined;
  }
  const lines = content.split(/\r?\n/u);
  for (const line of lines) {
    if (language === "python") {
      let match = /^\s*from\s+([.\w]+)\s+import\s+([\w,\s]+)/u.exec(line);
      if (match) {
        for (const part of match[2]!.split(",")) {
          const imported = part
            .trim()
            .split(/\s+as\s+/u)[0]
            ?.trim();
          if (imported === localName) {
            return {
              importedName: imported,
              moduleSpecifier: match[1]!,
              namespace: false,
            };
          }
        }
      }
      match = /^\s*import\s+([\w.]+)(?:\s+as\s+([\w]+))?/u.exec(line);
      if (match && (match[2] ?? match[1]!.split(".").pop()) === localName) {
        return {
          importedName: "*",
          moduleSpecifier: match[1]!,
          namespace: true,
        };
      }
    }
  }
  return undefined;
}

async function resolveModuleFile(
  canonicalRoot: string,
  fromRelativePath: string,
  specifier: string,
  language: RepoMapLanguageV1,
  tsconfigPaths?: TsconfigPathsV1,
): Promise<
  | {
      readonly absolutePath: string;
      readonly content: string;
      readonly relativePath: string;
    }
  | undefined
> {
  const bases: string[] = [];
  const push = (value: string | undefined) => {
    if (value && !bases.includes(value)) bases.push(value);
  };
  if (language === "python") {
    const leading = /^\.+/u.exec(specifier)?.[0].length ?? 0;
    if (leading > 0) {
      const rest = specifier.slice(leading).replace(/\./gu, "/");
      const up = "../".repeat(Math.max(0, leading - 1));
      push(
        normalizeWorkspaceRelative(join(dirname(fromRelativePath), up, rest)),
      );
    } else {
      push(normalizeWorkspaceRelative(specifier.replace(/\./gu, "/")));
    }
  } else if (specifier.startsWith(".")) {
    push(
      normalizeWorkspaceRelative(join(dirname(fromRelativePath), specifier)),
    );
  } else {
    if (specifier.startsWith("@/")) {
      push(normalizeWorkspaceRelative(specifier.slice(2)));
    }
    if (specifier.startsWith("src/")) {
      push(normalizeWorkspaceRelative(specifier));
    }
    if (tsconfigPaths) {
      for (const entry of tsconfigPaths.paths) {
        for (const target of matchTsconfigPath(specifier, entry)) {
          push(normalizeWorkspaceRelative(join(tsconfigPaths.baseUrl, target)));
        }
      }
    }
  }
  for (const base of bases) {
    const candidates =
      language === "python"
        ? [`${base}.py`, `${base}/__init__.py`]
        : [
            base,
            ...JS_TS_EXTENSIONS.map((extension) => `${base}${extension}`),
            ...JS_TS_EXTENSIONS.map((extension) => `${base}/index${extension}`),
          ];
    for (const candidate of candidates) {
      const file = await readWorkspaceRelative(canonicalRoot, candidate);
      if (file) return file;
    }
  }
  return undefined;
}

async function definitionInFile(
  canonicalRoot: string,
  relativePath: string,
  name: string,
): Promise<SymbolDefinitionMatchV1 | undefined> {
  const file = await readWorkspaceRelative(canonicalRoot, relativePath);
  if (!file) return undefined;
  const language = languageForExtension(extname(file.relativePath));
  if (!language) return undefined;
  const symbols = extractSymbolsFromSource(file.content, language);
  const symbol = symbols.find((entry) => entry.name === name);
  if (!symbol) return undefined;
  const lineText = file.content.split(/\r?\n/u)[symbol.line - 1] ?? "";
  const column = Math.max(1, lineText.indexOf(name) + 1);
  return {
    column,
    kind: symbol.kind,
    line: symbol.line,
    name: symbol.name,
    path: file.relativePath,
    signature: symbol.signature,
    snippet: lineText.trim().slice(0, MAX_SNIPPET_CHARS),
  };
}

async function resolveDefinition(
  canonicalRoot: string,
  fromRelativePath: string,
  token: string,
  depth: number,
  visited: Set<string>,
): Promise<SymbolDefinitionMatchV1 | undefined> {
  const key = `${fromRelativePath}\0${token}\0${depth}`;
  if (visited.has(key) || depth > DEFINITION_MAX_DEPTH) return undefined;
  visited.add(key);
  const file = await readWorkspaceRelative(canonicalRoot, fromRelativePath);
  if (!file) return undefined;
  const language = languageForExtension(extname(file.relativePath));
  if (!language) return undefined;
  const direct = await definitionInFile(canonicalRoot, fromRelativePath, token);
  if (direct) return direct;
  const binding = importBindingFor(file.content, language, token);
  if (!binding) return undefined;
  const tsconfigPaths =
    language === "python"
      ? undefined
      : await loadTsconfigPaths(canonicalRoot, file.relativePath);
  const target = await resolveModuleFile(
    canonicalRoot,
    file.relativePath,
    binding.moduleSpecifier,
    language,
    tsconfigPaths,
  );
  if (!target) return undefined;
  if (binding.namespace) {
    const namespaceDefinition = await definitionInFile(
      canonicalRoot,
      target.relativePath,
      token,
    );
    if (namespaceDefinition) return namespaceDefinition;
    return resolveDefinition(
      canonicalRoot,
      target.relativePath,
      token,
      depth + 1,
      visited,
    );
  }
  if (binding.importedName === "default") {
    const firstLine = target.content.split(/\r?\n/u)[0]?.trim() ?? "";
    return {
      column: 1,
      kind: "module",
      line: 1,
      name: token,
      path: target.relativePath,
      signature: "default export module",
      snippet: firstLine.slice(0, MAX_SNIPPET_CHARS),
    };
  }
  const definition = await definitionInFile(
    canonicalRoot,
    target.relativePath,
    binding.importedName,
  );
  if (definition) return definition;
  return resolveDefinition(
    canonicalRoot,
    target.relativePath,
    binding.importedName,
    depth + 1,
    visited,
  );
}

async function definitionMatchesFromSymbols(
  canonicalRoot: string,
  symbols: readonly WorkspaceSymbolMatchV1[],
  maxResults: number,
): Promise<readonly SymbolDefinitionMatchV1[]> {
  const matches: SymbolDefinitionMatchV1[] = [];
  for (const symbol of symbols.slice(0, maxResults)) {
    const file = await readWorkspaceRelative(canonicalRoot, symbol.path);
    const lineText = file?.content.split(/\r?\n/u)[symbol.line - 1] ?? "";
    matches.push({
      column: Math.max(1, lineText.indexOf(symbol.name) + 1),
      kind: symbol.kind,
      line: symbol.line,
      name: symbol.name,
      path: symbol.path,
      signature: symbol.signature,
      snippet: lineText.trim().slice(0, MAX_SNIPPET_CHARS),
    });
  }
  return matches;
}

/**
 * Resolves a definition across files for the languages Teyrin parses
 * structurally. It follows local relative imports and re-export chains, and
 * falls back to exact workspace symbols. It reads only bounded files inside
 * the granted workspace and never runs a language server or installs one.
 */
export async function findSymbolDefinition(
  workspaceRoot: string,
  options: SymbolDefinitionOptionsV1 = {},
): Promise<SymbolDefinitionResultV1> {
  const canonicalRoot = await resolveCanonicalWorkspaceRoot(workspaceRoot);
  const maxResults = clampInt(
    options.maxResults,
    DEFINITION_MAX_RESULTS,
    1,
    50,
  );
  const requestedSymbol = options.symbol?.trim();
  let token = requestedSymbol || undefined;
  let resolvedFrom: SymbolDefinitionResultV1["resolvedFrom"];
  let sourcePath: string | undefined;

  if (options.path) {
    const relative = normalizeWorkspaceRelative(options.path);
    if (!relative) {
      throw new TypeError(`Definition path "${options.path}" is invalid.`);
    }
    const file = await readWorkspaceRelative(canonicalRoot, relative);
    if (!file) {
      throw new TypeError(`Definition path "${options.path}" is unavailable.`);
    }
    const line = clampInt(options.line, 1, 1, 10_000_000);
    const column = clampInt(options.column, 1, 1, 100_000);
    const fromPosition = identifierAtPosition(file.content, line, column);
    token = token ?? fromPosition;
    sourcePath = file.relativePath;
    if (token) {
      resolvedFrom = {
        column,
        line,
        path: file.relativePath,
        symbol: token,
      };
    }
  }

  if (!token) {
    throw new TypeError(
      "Provide a symbol, or a path and line (and optional column) to resolve its definition.",
    );
  }

  const matches: SymbolDefinitionMatchV1[] = [];
  if (sourcePath) {
    const resolved = await resolveDefinition(
      canonicalRoot,
      sourcePath,
      token,
      0,
      new Set<string>(),
    );
    if (resolved) matches.push(resolved);
  }
  if (matches.length === 0) {
    let symbols = await findWorkspaceSymbols(canonicalRoot, token, {
      maxResults,
      ...(sourcePath ? { subpath: dirname(sourcePath) } : {}),
    });
    if (symbols.length === 0 && sourcePath && dirname(sourcePath) !== ".") {
      symbols = await findWorkspaceSymbols(canonicalRoot, token, {
        maxResults,
      });
    }
    matches.push(
      ...(await definitionMatchesFromSymbols(
        canonicalRoot,
        symbols,
        maxResults,
      )),
    );
  }

  return {
    matches,
    ...(resolvedFrom ? { resolvedFrom } : {}),
    ...(matches.length === 0
      ? {
          reason: `No definition found for "${token}". Try code.symbols or code.references.`,
        }
      : {}),
  };
}
