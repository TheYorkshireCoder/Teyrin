import { assertWorkspaceId, type CodeSandboxV1 } from "./code-sandbox.js";

/*
 * Fast, offline post-edit diagnostics (TypeScript, ESLint, Python py_compile,
 * Pyright) run inside the coding sandbox after file edits so the agent catches
 * and fixes syntax/type/lint mistakes immediately.
 */

export type DiagnosticSeverityV1 = "error" | "warning";
export type DiagnosticSourceV1 = "tsc" | "eslint" | "pyright" | "python";

export interface DiagnosticItemV1 {
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
  readonly severity: DiagnosticSeverityV1;
  readonly code?: string;
  readonly message: string;
  readonly source: DiagnosticSourceV1;
}

export interface DiagnosticsResultV1 {
  readonly summary: string;
  readonly errors: readonly DiagnosticItemV1[];
  readonly warnings: readonly DiagnosticItemV1[];
  readonly runnersUsed: readonly DiagnosticSourceV1[];
  readonly timedOut: boolean;
  readonly durationMs: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 20_000;
const MAX_FORMAT_ITEMS = 25;
const MAX_OUTPUT_BYTES = 128 * 1024;
const SKIPPED_MARKER = "__TEYRIN_DIAG_SKIP__";

const TS_EXT_RE = /\.(?:ts|tsx|mts|cts)$/iu;
const JS_TS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/iu;
const PY_EXT_RE = /\.py$/iu;

/**
 * Runs fast, offline language diagnostics relevant to `changedPaths` inside
 * the workspace. Never uses network and enforces a bounded timeout (default
 * 12s, hard cap 20s).
 */
export async function runPostEditDiagnostics(
  sandbox: CodeSandboxV1,
  workspaceId: string,
  changedPaths: readonly string[],
  options: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<DiagnosticsResultV1> {
  const wsId = assertWorkspaceId(workspaceId);
  const startMs = Date.now();
  const totalBudgetMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  );
  const workspaceRoot = sandbox.workspacePath(wsId);

  const safePaths = normalizeChangedPaths(changedPaths);
  const tsFiles = safePaths.filter((file) => TS_EXT_RE.test(file));
  const jsTsFiles = safePaths.filter((file) => JS_TS_EXT_RE.test(file));
  const pyFiles = safePaths.filter((file) => PY_EXT_RE.test(file));

  if (tsFiles.length === 0 && jsTsFiles.length === 0 && pyFiles.length === 0) {
    return {
      durationMs: Math.max(0, Date.now() - startMs),
      errors: [],
      runnersUsed: [],
      summary: "No issues found.",
      timedOut: false,
      warnings: [],
    };
  }

  const changedSet = new Set(safePaths);
  const allItems: DiagnosticItemV1[] = [];
  const runnersUsed: DiagnosticSourceV1[] = [];
  let timedOut = false;

  const remainingMs = () => totalBudgetMs - (Date.now() - startMs);

  // 1. TypeScript (`tsc -p <nearest tsconfig.json> --noEmit --pretty false`)
  if (
    tsFiles.length > 0 &&
    remainingMs() >= 1_000 &&
    !options.signal?.aborted
  ) {
    const tsArgs = tsFiles.map(shellQuote).join(" ");
    const script = [
      `tsc_bin=""`,
      `if [ -x ./node_modules/.bin/tsc ]; then`,
      `  tsc_bin=./node_modules/.bin/tsc`,
      `elif command -v tsc >/dev/null 2>&1; then`,
      `  tsc_bin=$(command -v tsc)`,
      `else`,
      `  echo "${SKIPPED_MARKER}"`,
      `  exit 0`,
      `fi`,
      `configs=()`,
      `for f in ${tsArgs}; do`,
      `  dir=$(dirname -- "$f")`,
      `  found=""`,
      `  while :; do`,
      `    if [ "$dir" = "." ] || [ "$dir" = "" ]; then`,
      `      if [ -f tsconfig.json ]; then found="tsconfig.json"; fi`,
      `      break`,
      `    fi`,
      `    if [ -f "$dir/tsconfig.json" ]; then`,
      `      found="$dir/tsconfig.json"`,
      `      break`,
      `    fi`,
      `    next=$(dirname -- "$dir")`,
      `    if [ "$next" = "$dir" ]; then break; fi`,
      `    dir="$next"`,
      `  done`,
      `  if [ -n "$found" ]; then`,
      `    dup=0`,
      `    for existing in "\${configs[@]}"; do`,
      `      if [ "$existing" = "$found" ]; then dup=1; break; fi`,
      `    done`,
      `    if [ "$dup" -eq 0 ] && [ "\${#configs[@]}" -lt 5 ]; then`,
      `      configs+=("$found")`,
      `    fi`,
      `  fi`,
      `done`,
      `if [ "\${#configs[@]}" -eq 0 ]; then`,
      `  echo "${SKIPPED_MARKER}"`,
      `  exit 0`,
      `fi`,
      `rc=0`,
      `for cfg in "\${configs[@]}"; do`,
      `  "$tsc_bin" -p "$cfg" --noEmit --pretty false || rc=$?`,
      `done`,
      `exit "$rc"`,
    ].join("\n");
    const result = await sandbox.run(wsId, script, {
      maxOutputBytes: MAX_OUTPUT_BYTES,
      network: false,
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: Math.max(1_000, remainingMs()),
    });
    if (result.timedOut) {
      timedOut = true;
      runnersUsed.push("tsc");
    } else if (!result.output.includes(SKIPPED_MARKER)) {
      runnersUsed.push("tsc");
      const parsed = parseTscOutput(result.output, workspaceRoot);
      allItems.push(...prioritizeChangedFiles(parsed, changedSet));
    }
  }

  // 2. ESLint (`./node_modules/.bin/eslint --format json --no-color -- <changed files>`)
  if (
    jsTsFiles.length > 0 &&
    remainingMs() >= 1_000 &&
    !options.signal?.aborted
  ) {
    const args = jsTsFiles.map(shellQuote).join(" ");
    const script = [
      `if [ ! -x ./node_modules/.bin/eslint ]; then echo "${SKIPPED_MARKER}"; exit 0; fi`,
      `has_cfg=0`,
      `for cfg in eslint.config.js eslint.config.mjs eslint.config.cjs eslint.config.ts eslint.config.mts eslint.config.cts .eslintrc .eslintrc.js .eslintrc.cjs .eslintrc.json .eslintrc.yml .eslintrc.yaml; do`,
      `  if [ -f "$cfg" ]; then has_cfg=1; break; fi`,
      `done`,
      `if [ "$has_cfg" -eq 0 ] && [ -f package.json ] && grep -q '"eslintConfig"' package.json; then has_cfg=1; fi`,
      `if [ "$has_cfg" -eq 0 ]; then echo "${SKIPPED_MARKER}"; exit 0; fi`,
      `./node_modules/.bin/eslint --format json --no-color -- ${args}`,
    ].join("\n");
    const result = await sandbox.run(wsId, script, {
      maxOutputBytes: MAX_OUTPUT_BYTES,
      network: false,
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: Math.max(1_000, remainingMs()),
    });
    if (result.timedOut) {
      timedOut = true;
      runnersUsed.push("eslint");
    } else if (!result.output.includes(SKIPPED_MARKER)) {
      runnersUsed.push("eslint");
      const parsed = parseEslintJsonResult(result.output, workspaceRoot);
      if (parsed.valid) {
        allItems.push(...parsed.items);
      } else if (result.exitCode !== 0) {
        const snippet = result.output
          .trim()
          .replace(/\s+/gu, " ")
          .slice(0, 240);
        allItems.push({
          file: jsTsFiles[0]!,
          message: snippet
            ? `ESLint exited with code ${result.exitCode} without valid JSON output: ${snippet}`
            : `ESLint exited with code ${result.exitCode} without valid JSON output.`,
          severity: "warning",
          source: "eslint",
        });
      }
    }
  }

  // 3. Python instant syntax check (`python3 -m py_compile` per changed .py file)
  if (
    pyFiles.length > 0 &&
    remainingMs() >= 1_000 &&
    !options.signal?.aborted
  ) {
    const args = pyFiles.map(shellQuote).join(" ");
    const pyScript = [
      `if ! command -v python3 >/dev/null 2>&1; then echo "${SKIPPED_MARKER}"; exit 0; fi`,
      `python3 -c 'import py_compile, sys; rc = 0`,
      `for path in sys.argv[1:]:`,
      `    try:`,
      `        py_compile.compile(path, doraise=True)`,
      `    except py_compile.PyCompileError as exc:`,
      `        sys.stderr.write(exc.msg + "\\n")`,
      `        rc = 1`,
      `sys.exit(rc)' ${args}`,
    ].join("\n");
    const compileResult = await sandbox.run(wsId, pyScript, {
      maxOutputBytes: MAX_OUTPUT_BYTES,
      network: false,
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: Math.max(1_000, remainingMs()),
    });
    if (compileResult.timedOut) {
      timedOut = true;
      runnersUsed.push("python");
    } else if (!compileResult.output.includes(SKIPPED_MARKER)) {
      runnersUsed.push("python");
      if (compileResult.exitCode !== 0 || compileResult.output.trim()) {
        allItems.push(
          ...parsePythonCompileOutput(
            compileResult.output,
            pyFiles[0],
            workspaceRoot,
          ),
        );
      }
    }

    // 4. Pyright (`./.venv/bin/pyright` or `pyright --outputjson <changed .py files>`)
    if (remainingMs() >= 1_000 && !options.signal?.aborted) {
      const pyrightScript = [
        `if [ -x ./.venv/bin/pyright ]; then`,
        `  ./.venv/bin/pyright --outputjson ${args}`,
        `elif command -v pyright >/dev/null 2>&1; then`,
        `  pyright --outputjson ${args}`,
        `else`,
        `  echo "${SKIPPED_MARKER}"`,
        `fi`,
      ].join("\n");
      const pyrightResult = await sandbox.run(wsId, pyrightScript, {
        maxOutputBytes: MAX_OUTPUT_BYTES,
        network: false,
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs: Math.max(1_000, remainingMs()),
      });
      if (pyrightResult.timedOut) {
        timedOut = true;
        runnersUsed.push("pyright");
      } else if (!pyrightResult.output.includes(SKIPPED_MARKER)) {
        runnersUsed.push("pyright");
        allItems.push(
          ...parsePyrightJsonOutput(pyrightResult.output, workspaceRoot),
        );
      }
    }
  }

  const prioritized = prioritizeChangedFiles(allItems, changedSet);
  const errors = prioritized.filter((item) => item.severity === "error");
  const warnings = prioritized.filter((item) => item.severity === "warning");
  const summary = buildSummary(
    errors.length,
    warnings.length,
    runnersUsed,
    timedOut,
  );

  return {
    durationMs: Math.max(0, Date.now() - startMs),
    errors,
    runnersUsed,
    summary,
    timedOut,
    warnings,
  };
}

/**
 * Formats diagnostics into a crisp block ready to append to tool results.
 * Returns an empty string when there are 0 errors and 0 warnings.
 */
export function formatDiagnosticsForAgent(result: DiagnosticsResultV1): string {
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

/** Parses standard `tsc --noEmit --pretty false` output lines. */
export function parseTscOutput(
  output: string,
  workspaceRoot?: string,
): DiagnosticItemV1[] {
  const items: DiagnosticItemV1[] = [];
  // Matches `file(line,col): error TS2322: message` and `file:line:col - error TS2322: message`.
  const parenRe =
    /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/u;
  const colonRe =
    /^(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d+):\s+(.+)$/u;
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = parenRe.exec(line) ?? colonRe.exec(line);
    if (!match) continue;
    items.push({
      code: match[5]!,
      column: Number(match[3]),
      file: normalizeDiagnosticPath(match[1]!, workspaceRoot),
      line: Number(match[2]),
      message: match[6]!.trim(),
      severity: match[4] === "warning" ? "warning" : "error",
      source: "tsc",
    });
  }
  return items;
}

/** Parses `eslint --format json` output (supported across ESLint v6–v10+). */
export function parseEslintJsonOutput(
  output: string,
  workspaceRoot?: string,
): DiagnosticItemV1[] {
  return parseEslintJsonResult(output, workspaceRoot).items;
}

function parseEslintJsonResult(
  output: string,
  workspaceRoot?: string,
): { readonly items: DiagnosticItemV1[]; readonly valid: boolean } {
  const start = output.indexOf("[");
  const end = output.lastIndexOf("]");
  if (start < 0 || end <= start) return { items: [], valid: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.slice(start, end + 1));
  } catch {
    return { items: [], valid: false };
  }
  if (!Array.isArray(parsed)) return { items: [], valid: false };

  const items: DiagnosticItemV1[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return { items: [], valid: false };
    const rec = entry as Record<string, unknown>;
    const filePath = rec["filePath"];
    const messages = rec["messages"];
    if (typeof filePath !== "string" || !Array.isArray(messages))
      return { items: [], valid: false };
    const normalizedFile = normalizeDiagnosticPath(filePath, workspaceRoot);
    for (const rawMsg of messages) {
      if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg))
        continue;
      const msg = rawMsg as Record<string, unknown>;
      const severityNum = msg["severity"];
      const isFatal = msg["fatal"] === true;
      if (!isFatal && severityNum !== 1 && severityNum !== 2) continue;
      const text =
        typeof msg["message"] === "string"
          ? msg["message"].replace(/\s+/gu, " ").trim()
          : "";
      if (!text) continue;
      const line =
        typeof msg["line"] === "number" &&
        Number.isInteger(msg["line"]) &&
        msg["line"] > 0
          ? msg["line"]
          : undefined;
      const column =
        typeof msg["column"] === "number" &&
        Number.isInteger(msg["column"]) &&
        msg["column"] > 0
          ? msg["column"]
          : undefined;
      const ruleId =
        typeof msg["ruleId"] === "string" && msg["ruleId"].trim()
          ? msg["ruleId"].trim()
          : undefined;
      items.push({
        ...(ruleId ? { code: ruleId } : {}),
        ...(column !== undefined ? { column } : {}),
        file: normalizedFile,
        ...(line !== undefined ? { line } : {}),
        message: text,
        severity: isFatal || severityNum === 2 ? "error" : "warning",
        source: "eslint",
      });
    }
  }
  return { items, valid: true };
}

/** Parses `eslint --format unix --no-color` output lines. */
export function parseEslintUnixOutput(
  output: string,
  workspaceRoot?: string,
): DiagnosticItemV1[] {
  const items: DiagnosticItemV1[] = [];
  // Format: `/path/to/file.ts:12:5: Message text [Error/rule-name]` or `[Warning]`
  const re =
    /^(.+?):(\d+):(\d+):\s+(.+?)\s+\[(Error|Warning)(?:\/([^\]]+))?\]$/u;
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = re.exec(line);
    if (!match) continue;
    const code = match[6]?.trim();
    items.push({
      ...(code ? { code } : {}),
      column: Number(match[3]),
      file: normalizeDiagnosticPath(match[1]!, workspaceRoot),
      line: Number(match[2]),
      message: match[4]!.trim(),
      severity: match[5] === "Warning" ? "warning" : "error",
      source: "eslint",
    });
  }
  return items;
}

/** Parses `pyright --outputjson` JSON output (converts 0-based line/col to 1-based). */
export function parsePyrightJsonOutput(
  output: string,
  workspaceRoot?: string,
): DiagnosticItemV1[] {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const diagnostics = (parsed as { generalDiagnostics?: unknown })
    .generalDiagnostics;
  if (!Array.isArray(diagnostics)) return [];

  const items: DiagnosticItemV1[] = [];
  for (const entry of diagnostics) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const sev = rec["severity"];
    if (sev !== "error" && sev !== "warning") continue;
    const file = typeof rec["file"] === "string" ? rec["file"] : "";
    const message =
      typeof rec["message"] === "string"
        ? rec["message"].replace(/\s+/gu, " ").trim()
        : "";
    if (!file || !message) continue;
    const range = rec["range"] as
      { start?: { line?: unknown; character?: unknown } } | undefined;
    const rawLine = range?.start?.line;
    const rawCol = range?.start?.character;
    const line =
      typeof rawLine === "number" && Number.isInteger(rawLine) && rawLine >= 0
        ? rawLine + 1
        : undefined;
    const column =
      typeof rawCol === "number" && Number.isInteger(rawCol) && rawCol >= 0
        ? rawCol + 1
        : undefined;
    const rule =
      typeof rec["rule"] === "string" && rec["rule"].trim()
        ? rec["rule"].trim()
        : undefined;
    items.push({
      ...(rule ? { code: rule } : {}),
      ...(column !== undefined ? { column } : {}),
      file: normalizeDiagnosticPath(file, workspaceRoot),
      ...(line !== undefined ? { line } : {}),
      message,
      severity: sev,
      source: "pyright",
    });
  }
  return items;
}

/** Parses `python3 -m py_compile` syntax/indentation error output. */
export function parsePythonCompileOutput(
  output: string,
  fallbackFile?: string,
  workspaceRoot?: string,
): DiagnosticItemV1[] {
  const items: DiagnosticItemV1[] = [];
  const lines = output.split(/\r?\n/u);
  const fileRe = /^\s*File "([^"]+)", line (\d+)/u;
  const sorryRe =
    /^Sorry:\s+(\w+Error):\s+(.+?)\s+\(([^,]+),\s+line\s+(\d+)\)\s*$/u;
  const errorRe = /^(\w*Error):\s*(.+)$/u;

  let currentFile: string | undefined;
  let currentLine: number | undefined;
  let currentColumn: number | undefined;

  for (const rawLine of lines) {
    const sorryMatch = sorryRe.exec(rawLine.trim());
    if (sorryMatch) {
      items.push({
        code: sorryMatch[1]!,
        file: normalizeDiagnosticPath(sorryMatch[3]!, workspaceRoot),
        line: Number(sorryMatch[4]),
        message: sorryMatch[2]!.trim(),
        severity: "error",
        source: "python",
      });
      currentFile = undefined;
      currentLine = undefined;
      currentColumn = undefined;
      continue;
    }

    const fileMatch = fileRe.exec(rawLine);
    if (fileMatch) {
      currentFile = normalizeDiagnosticPath(fileMatch[1]!, workspaceRoot);
      currentLine = Number(fileMatch[2]);
      currentColumn = undefined;
      continue;
    }

    if (currentFile !== undefined && /^\s*\^+\s*$/u.test(rawLine)) {
      const caretIndex = rawLine.indexOf("^");
      if (caretIndex >= 0) {
        // Python indents the source snippet line by 4 spaces.
        currentColumn = Math.max(1, caretIndex - 4 + 1);
      }
      continue;
    }

    const errorMatch = errorRe.exec(rawLine.trim());
    if (errorMatch) {
      const file =
        currentFile ??
        (fallbackFile
          ? normalizeDiagnosticPath(fallbackFile, workspaceRoot)
          : "<unknown>");
      items.push({
        code: errorMatch[1]!,
        ...(currentColumn !== undefined ? { column: currentColumn } : {}),
        file,
        ...(currentLine !== undefined ? { line: currentLine } : {}),
        message: errorMatch[2]!.trim(),
        severity: "error",
        source: "python",
      });
      currentFile = undefined;
      currentLine = undefined;
      currentColumn = undefined;
    }
  }
  return items;
}

function normalizeChangedPaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of paths) {
    if (typeof raw !== "string") continue;
    const clean = raw.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "");
    if (
      !clean ||
      clean.length > 500 ||
      clean.startsWith("/") ||
      clean.startsWith("-") ||
      /[\0\r\n]/u.test(clean) ||
      clean.split("/").some((part) => part === ".." || part === "")
    ) {
      continue;
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      result.push(clean);
    }
  }
  return result;
}

function normalizeDiagnosticPath(file: string, workspaceRoot?: string): string {
  let clean = file.trim().replace(/\\/gu, "/");
  if (workspaceRoot) {
    const rootPrefix = `${workspaceRoot.replace(/\\/gu, "/").replace(/\/+$/u, "")}/`;
    if (clean.startsWith(rootPrefix)) {
      clean = clean.slice(rootPrefix.length);
    }
  }
  return clean.replace(/^(?:\.\/)+/u, "");
}

function prioritizeChangedFiles(
  items: readonly DiagnosticItemV1[],
  changedSet: ReadonlySet<string>,
): DiagnosticItemV1[] {
  const inChanged: DiagnosticItemV1[] = [];
  const other: DiagnosticItemV1[] = [];
  for (const item of items) {
    if (changedSet.has(item.file)) inChanged.push(item);
    else other.push(item);
  }
  return [...inChanged, ...other];
}

function buildSummary(
  errorCount: number,
  warningCount: number,
  runnersUsed: readonly DiagnosticSourceV1[],
  timedOut: boolean,
): string {
  const runners = runnersUsed.length > 0 ? ` (${runnersUsed.join(", ")})` : "";
  if (errorCount === 0 && warningCount === 0) {
    return timedOut
      ? `Diagnostics timed out${runners}.`
      : `No issues found${runners}.`;
  }
  const parts: string[] = [];
  if (errorCount > 0)
    parts.push(`${errorCount} ${errorCount === 1 ? "error" : "errors"}`);
  if (warningCount > 0)
    parts.push(
      `${warningCount} ${warningCount === 1 ? "warning" : "warnings"}`,
    );
  const prefix = timedOut ? "Diagnostics timed out; " : "";
  return `${prefix}${parts.join(", ")}${runners}.`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}
