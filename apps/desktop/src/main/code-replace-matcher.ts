/**
 * Deterministic cascading matcher for `code.replace` edits.
 *
 * Matching tiers (in strict order):
 *   1. Exact match (with CRLF/LF line-ending adaptation when the file uses CRLF
 *      and the target uses LF, or vice versa).
 *   2. Line-trimmed match (ignoring leading/trailing horizontal whitespace per
 *      line), preserving significant leading indentation (exact in
 *      indentation-sensitive files like Python/YAML; uniform relative shifts
 *      only elsewhere), preserving multiline literals, and preserving the
 *      file's original EOL style.
 *   3. Block-anchor / literal-safe collapsed-horizontal-whitespace match (for
 *      targets with at least 3 lines): first and last non-empty lines match
 *      trimmed and interior lines match after collapsing horizontal whitespace
 *      ONLY outside string literals, template literals, and regex literals,
 *      while preserving significant leading indentation.
 *
 * Safety invariants:
 *   - Fallback tiers (2 and 3) NEVER apply when more than one match exists;
 *     ambiguity always returns an error listing the matching line numbers.
 *   - Fallback tiers NEVER collapse or ignore whitespace inside string
 *     literals (`'...'`, `"..."`, triple-quoted), template literals (`` `...` ``),
 *     or regex literals (`/.../`), and NEVER accept indentation changes that
 *     alter nesting or shift indentation-sensitive blocks (e.g. Python).
 *   - Whenever equivalence is uncertain, replacement is declined with a clear
 *     failure message including the closest matching span (line numbers and
 *     exact source lines) for an exact retry.
 *   - Surrounding code and line endings outside the matched span are never
 *     altered.
 */

export interface CodeReplaceEditInputV1 {
  readonly newString: string;
  readonly oldString: string;
  readonly replaceAll?: boolean;
}

export type CodeReplaceMatchTier = "exact" | "line-trimmed" | "block-anchor";

export interface CodeReplaceMatchSpanV1 {
  /** Exclusive 0-based character offset in the source content. */
  readonly endIndex: number;
  /** 1-based ending line number in the source content. */
  readonly endLine: number;
  /** Exact slice from the source content that matched. */
  readonly matchedText: string;
  /** Inclusive 0-based character offset in the source content. */
  readonly startIndex: number;
  /** 1-based starting line number in the source content. */
  readonly startLine: number;
  /** Tier that produced this match. */
  readonly tier: CodeReplaceMatchTier;
}

export interface CodeReplaceApplyResultV1 {
  readonly content: string;
  readonly ranges: readonly string[];
  readonly tiersUsed: readonly CodeReplaceMatchTier[];
}

export type CodeReplaceErrorCode = "invalid" | "not_found" | "ambiguous";

export class CodeReplaceError extends Error {
  readonly code: CodeReplaceErrorCode;
  readonly editIndex: number;
  readonly matchLines?: readonly number[];

  constructor(
    message: string,
    options: {
      readonly code: CodeReplaceErrorCode;
      readonly editIndex: number;
      readonly matchLines?: readonly number[];
    },
  ) {
    super(message);
    this.name = "CodeReplaceError";
    this.code = options.code;
    this.editIndex = options.editIndex;
    if (options.matchLines) {
      this.matchLines = options.matchLines;
    }
  }
}

interface IndexedLine {
  readonly end: number;
  readonly eol: "\r\n" | "\n" | "";
  readonly lineNumber: number;
  readonly start: number;
  readonly text: string;
  readonly textEnd: number;
}

interface SplitTarget {
  readonly hasTrailingNewline: boolean;
  readonly lines: readonly string[];
}

interface LineWindowMatch {
  readonly endLineIdx: number;
  readonly startLineIdx: number;
}

type IndentTransform =
  | { readonly kind: "identical" }
  | { readonly kind: "add"; readonly prefix: string }
  | { readonly kind: "remove"; readonly prefix: string }
  | { readonly from: string; readonly kind: "replace"; readonly to: string }
  | { readonly kind: "non_uniform" };

interface LanguageScanProfile {
  readonly cComments: boolean;
  readonly hashComments: boolean;
  readonly indentSensitive: boolean;
  readonly regexLiterals: boolean;
  readonly templateLiterals: boolean;
}

interface ScannedLine {
  readonly collapsedNonLiteral: string | null;
  readonly inMultilineLiteral: boolean;
  readonly startsInMultilineLiteral: boolean;
  readonly uncertain: boolean;
}

type TemplateFrame =
  | { readonly kind: "template" }
  | { braceDepth: number; readonly kind: "template_expr" };

interface DeclinedMatchCandidate {
  readonly reason: string;
  readonly windows: readonly LineWindowMatch[];
}

const MAX_REPORTED_MATCH_LINES = 10;
const MAX_SNIPPET_LINES = 8;
const MAX_DECLINED_SNIPPET_LINES = 20;
const MAX_SNIPPET_LINE_CHARS = 140;
const MAX_HINT_CHARS = 700;
const MAX_DECLINED_HINT_CHARS = 2400;

const INDENT_SENSITIVE_EXTENSIONS = new Set<string>([
  ".py",
  ".pyi",
  ".pyw",
  ".yaml",
  ".yml",
  ".coffee",
  ".pug",
  ".jade",
  ".haml",
  ".sass",
  ".slim",
  ".nim",
  ".hs",
  ".lhs",
  ".fs",
  ".fsi",
  ".fsx",
  ".mk",
  ".styl",
]);

const PYTHON_EXTENSIONS = new Set<string>([".py", ".pyi", ".pyw"]);

const HASH_COMMENT_EXTENSIONS = new Set<string>([
  ".py",
  ".pyi",
  ".pyw",
  ".yaml",
  ".yml",
  ".toml",
  ".sh",
  ".bash",
  ".zsh",
  ".rb",
  ".r",
  ".pl",
  ".mk",
  ".cfg",
  ".ini",
  ".conf",
]);

const SHELL_EXTENSIONS = new Set<string>([".sh", ".bash", ".zsh"]);

const REGEX_PRECEDING_KEYWORDS = new Set<string>([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "of",
  "await",
  "yield",
  "do",
  "else",
  "export",
  "default",
]);

const CONTROL_PAREN_KEYWORDS = new Set<string>(["if", "while", "for", "with"]);

const PYTHON_BLOCK_HEADER_RE =
  /^[ \t]*(?:async[ \t]+)?(?:def|class|if|elif|else|for|while|try|except|finally|with)\b.*:[ \t]*(?:#.*)?$/u;

function resolveLanguageScanProfile(
  fileLabel: string | undefined,
  sampleLines: readonly string[],
): LanguageScanProfile {
  const normalizedLabel = (fileLabel ?? "").replace(/\\/gu, "/");
  const baseName = normalizedLabel
    .slice(normalizedLabel.lastIndexOf("/") + 1)
    .toLowerCase();
  const dotIdx = baseName.lastIndexOf(".");
  const ext = dotIdx > 0 ? baseName.slice(dotIdx) : "";
  const firstLine = sampleLines[0] ? stripLeadingBom(sampleLines[0]) : "";
  const hasPythonShebang = /^#!.*\bpython/iu.test(firstLine);
  const hasShellShebang = /^#!.*\b(?:ba|z|k|a)?sh\b/iu.test(firstLine);

  const isMakefile =
    baseName === "makefile" || baseName === "gnumakefile" || ext === ".mk";
  const isDockerfile =
    baseName === "dockerfile" || baseName.startsWith("dockerfile.");

  if (PYTHON_EXTENSIONS.has(ext) || hasPythonShebang) {
    return {
      cComments: false,
      hashComments: true,
      indentSensitive: true,
      regexLiterals: false,
      templateLiterals: false,
    };
  }

  if (
    HASH_COMMENT_EXTENSIONS.has(ext) ||
    isMakefile ||
    isDockerfile ||
    hasShellShebang
  ) {
    return {
      cComments: false,
      hashComments: true,
      indentSensitive: INDENT_SENSITIVE_EXTENSIONS.has(ext) || isMakefile,
      regexLiterals: false,
      templateLiterals: SHELL_EXTENSIONS.has(ext) || hasShellShebang,
    };
  }

  const looksLikeUnlabeledPython =
    !ext &&
    !sampleLines.some((line) => /[{}]/u.test(line)) &&
    sampleLines.some((line) => PYTHON_BLOCK_HEADER_RE.test(line));

  return {
    cComments: !looksLikeUnlabeledPython,
    hashComments: looksLikeUnlabeledPython,
    indentSensitive:
      INDENT_SENSITIVE_EXTENSIONS.has(ext) || looksLikeUnlabeledPython,
    regexLiterals: !looksLikeUnlabeledPython,
    templateLiterals: !looksLikeUnlabeledPython,
  };
}

/**
 * Scans lines once to track multiline string/template/comment state and
 * produce a literal-safe collapsed-whitespace form for each line:
 *   - Never collapses horizontal whitespace inside `'...'`, `"..."`,
 *     triple-quoted strings, template literals (`` `...` ``), or regex
 *     literals (`/.../`).
 *   - Marks lines inside multiline literals or with uncertain tokenization
 *     so callers require exact matching and never corrupt literal content.
 */
function scanLinesForLiteralSafety(
  lines: readonly string[],
  profile: LanguageScanProfile,
): ScannedLine[] {
  let multilineKind:
    null | "block_comment" | "triple_double" | "triple_single" = null;
  const templateStack: TemplateFrame[] = [];
  const results: ScannedLine[] = [];

  for (const line of lines) {
    const raw = stripLeadingBom(line);
    const len = raw.length;
    const startsInMultilineLiteral =
      multilineKind === "triple_double" ||
      multilineKind === "triple_single" ||
      templateStack.length > 0;
    let uncertain = false;
    const out: string[] = [];
    let pendingSpace = false;
    let hasOutput = false;
    let prevTokenKind: "expr_start" | "value" = "expr_start";
    let lastKeywordForParen = false;
    const parenControlStack: boolean[] = [];

    const emitVerbatim = (text: string): void => {
      if (text.length === 0) return;
      if (pendingSpace && hasOutput) {
        out.push(" ");
      }
      pendingSpace = false;
      out.push(text);
      hasOutput = true;
    };

    let i = 0;
    while (i < len) {
      if (multilineKind === "block_comment") {
        const close = raw.indexOf("*/", i);
        if (close === -1) {
          emitVerbatim(raw.slice(i));
          i = len;
        } else {
          emitVerbatim(raw.slice(i, close + 2));
          multilineKind = null;
          i = close + 2;
        }
        continue;
      }

      if (
        multilineKind === "triple_double" ||
        multilineKind === "triple_single"
      ) {
        const delim = multilineKind === "triple_double" ? '"""' : "'''";
        const segStart = i;
        let closed = false;
        while (i < len) {
          if (raw[i] === "\\" && i + 1 < len) {
            i += 2;
            continue;
          }
          if (raw.startsWith(delim, i)) {
            i += 3;
            multilineKind = null;
            prevTokenKind = "value";
            lastKeywordForParen = false;
            closed = true;
            break;
          }
          i += 1;
        }
        emitVerbatim(raw.slice(segStart, i));
        if (!closed) {
          i = len;
        }
        continue;
      }

      if (templateStack.length > 0) {
        const top = templateStack[templateStack.length - 1]!;
        if (top.kind === "template") {
          const segStart = i;
          while (i < len) {
            const ch = raw[i]!;
            if (ch === "\\" && i + 1 < len) {
              i += 2;
              continue;
            }
            if (ch === "`") {
              i += 1;
              templateStack.pop();
              if (templateStack.length === 0) {
                prevTokenKind = "value";
                lastKeywordForParen = false;
              }
              break;
            }
            if (ch === "$" && raw[i + 1] === "{") {
              i += 2;
              templateStack.push({ braceDepth: 1, kind: "template_expr" });
              break;
            }
            i += 1;
          }
          emitVerbatim(raw.slice(segStart, i));
          continue;
        }

        // Inside `${ ... }` of a template literal: emit verbatim so we never
        // alter spacing inside template literals, while balancing braces/quotes.
        const segStart = i;
        while (i < len) {
          const ch = raw[i]!;
          if (ch === "`") {
            i += 1;
            templateStack.push({ kind: "template" });
            break;
          }
          if (ch === '"' || ch === "'") {
            const quote = ch;
            i += 1;
            let closed = false;
            while (i < len) {
              if (raw[i] === "\\" && i + 1 < len) {
                i += 2;
                continue;
              }
              if (raw[i] === quote) {
                i += 1;
                closed = true;
                break;
              }
              i += 1;
            }
            if (!closed) {
              uncertain = true;
              break;
            }
            continue;
          }
          if (profile.cComments && ch === "/" && raw[i + 1] === "/") {
            i = len;
            break;
          }
          if (profile.cComments && ch === "/" && raw[i + 1] === "*") {
            const close = raw.indexOf("*/", i + 2);
            if (close === -1) {
              uncertain = true;
              i = len;
              break;
            }
            i = close + 2;
            continue;
          }
          if (ch === "{") {
            top.braceDepth += 1;
            i += 1;
            continue;
          }
          if (ch === "}") {
            top.braceDepth -= 1;
            i += 1;
            if (top.braceDepth === 0) {
              templateStack.pop();
              break;
            }
            continue;
          }
          i += 1;
        }
        emitVerbatim(raw.slice(segStart, i));
        continue;
      }

      // Top-level code mode
      const ch = raw[i]!;
      if (ch === " " || ch === "\t") {
        while (i < len && (raw[i] === " " || raw[i] === "\t")) {
          i += 1;
        }
        pendingSpace = true;
        continue;
      }

      if (profile.hashComments && ch === "#") {
        emitVerbatim(raw.slice(i).trimEnd());
        break;
      }

      if (profile.cComments && ch === "/" && raw[i + 1] === "/") {
        emitVerbatim(raw.slice(i).trimEnd());
        break;
      }

      if (profile.cComments && ch === "/" && raw[i + 1] === "*") {
        const close = raw.indexOf("*/", i + 2);
        if (close === -1) {
          emitVerbatim(raw.slice(i));
          multilineKind = "block_comment";
          i = len;
        } else {
          emitVerbatim(raw.slice(i, close + 2));
          i = close + 2;
        }
        continue;
      }

      if (raw.startsWith('"""', i) || raw.startsWith("'''", i)) {
        const delim = raw.slice(i, i + 3);
        emitVerbatim(delim);
        multilineKind = delim === '"""' ? "triple_double" : "triple_single";
        i += 3;
        continue;
      }

      if (ch === '"' || ch === "'") {
        const start = i;
        const quote = ch;
        i += 1;
        let closed = false;
        while (i < len) {
          if (raw[i] === "\\" && i + 1 < len) {
            i += 2;
            continue;
          }
          if (raw[i] === quote) {
            i += 1;
            closed = true;
            break;
          }
          i += 1;
        }
        emitVerbatim(raw.slice(start, i));
        if (!closed) {
          uncertain = true;
        } else {
          prevTokenKind = "value";
          lastKeywordForParen = false;
        }
        continue;
      }

      if (profile.templateLiterals && ch === "`") {
        emitVerbatim("`");
        templateStack.push({ kind: "template" });
        i += 1;
        continue;
      }

      if (
        profile.regexLiterals &&
        ch === "/" &&
        prevTokenKind === "expr_start"
      ) {
        const start = i;
        i += 1;
        let inClass = false;
        let closed = false;
        while (i < len) {
          const rc = raw[i]!;
          if (rc === "\\" && i + 1 < len) {
            i += 2;
            continue;
          }
          if (rc === "[" && !inClass) {
            inClass = true;
            i += 1;
            continue;
          }
          if (rc === "]" && inClass) {
            inClass = false;
            i += 1;
            continue;
          }
          if (rc === "/" && !inClass) {
            i += 1;
            while (i < len && /[A-Za-z]/u.test(raw[i]!)) {
              i += 1;
            }
            closed = true;
            break;
          }
          i += 1;
        }
        emitVerbatim(raw.slice(start, i));
        if (!closed || inClass) {
          uncertain = true;
        } else {
          prevTokenKind = "value";
          lastKeywordForParen = false;
        }
        continue;
      }

      if (/[A-Za-z_$]/u.test(ch)) {
        const start = i;
        i += 1;
        while (i < len && /[A-Za-z0-9_$]/u.test(raw[i]!)) {
          i += 1;
        }
        const ident = raw.slice(start, i);
        emitVerbatim(ident);
        prevTokenKind = REGEX_PRECEDING_KEYWORDS.has(ident)
          ? "expr_start"
          : "value";
        lastKeywordForParen = CONTROL_PAREN_KEYWORDS.has(ident);
        continue;
      }

      if (/[0-9]/u.test(ch)) {
        const start = i;
        i += 1;
        while (i < len && /[0-9A-Za-z._]/u.test(raw[i]!)) {
          i += 1;
        }
        emitVerbatim(raw.slice(start, i));
        prevTokenKind = "value";
        lastKeywordForParen = false;
        continue;
      }

      if (ch === "(") {
        parenControlStack.push(lastKeywordForParen);
        lastKeywordForParen = false;
        prevTokenKind = "expr_start";
        emitVerbatim("(");
        i += 1;
        continue;
      }

      if (ch === ")") {
        const wasControl = parenControlStack.pop() ?? false;
        lastKeywordForParen = false;
        prevTokenKind = wasControl ? "expr_start" : "value";
        emitVerbatim(")");
        i += 1;
        continue;
      }

      if (ch === "]") {
        lastKeywordForParen = false;
        prevTokenKind = "value";
        emitVerbatim("]");
        i += 1;
        continue;
      }

      if (
        (ch === "+" && raw[i + 1] === "+") ||
        (ch === "-" && raw[i + 1] === "-")
      ) {
        lastKeywordForParen = false;
        emitVerbatim(raw.slice(i, i + 2));
        i += 2;
        continue;
      }

      if (ch === "=" && raw[i + 1] === ">") {
        lastKeywordForParen = false;
        prevTokenKind = "expr_start";
        emitVerbatim("=>");
        i += 2;
        continue;
      }

      if (ch === ".") {
        lastKeywordForParen = false;
        prevTokenKind = "value";
        emitVerbatim(".");
        i += 1;
        continue;
      }

      lastKeywordForParen = false;
      prevTokenKind = "expr_start";
      emitVerbatim(ch);
      i += 1;
    }

    const endsInMultilineLiteral =
      multilineKind === "triple_double" ||
      multilineKind === "triple_single" ||
      templateStack.length > 0;
    const inMultilineLiteral =
      startsInMultilineLiteral || endsInMultilineLiteral;
    results.push({
      collapsedNonLiteral:
        uncertain || inMultilineLiteral ? null : out.join(""),
      inMultilineLiteral,
      startsInMultilineLiteral,
      uncertain,
    });
  }

  return results;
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

function toCrlf(text: string): string {
  return text.replace(/\r\n/gu, "\n").replace(/\n/gu, "\r\n");
}

function toLf(text: string): string {
  return text.replace(/\r\n/gu, "\n");
}

function stripLeadingBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function trimLine(text: string): string {
  return stripLeadingBom(text).trim();
}

function collapseHorizontalWhitespace(text: string): string {
  return trimLine(text).replace(/[ \t]+/gu, " ");
}

function leadingIndent(line: string): string {
  const match = /^[ \t]*/u.exec(line);
  return match ? match[0] : "";
}

function indexLines(content: string): IndexedLine[] {
  const result: IndexedLine[] = [];
  let lineNumber = 1;
  let pos = 0;
  const len = content.length;
  while (pos < len) {
    const nl = content.indexOf("\n", pos);
    if (nl === -1) {
      result.push({
        end: len,
        eol: "",
        lineNumber,
        start: pos,
        text: content.slice(pos, len),
        textEnd: len,
      });
      break;
    }
    const isCrlf = nl > pos && content.charCodeAt(nl - 1) === 13;
    const textEnd = isCrlf ? nl - 1 : nl;
    result.push({
      end: nl + 1,
      eol: isCrlf ? "\r\n" : "\n",
      lineNumber,
      start: pos,
      text: content.slice(pos, textEnd),
      textEnd,
    });
    pos = nl + 1;
    lineNumber += 1;
  }
  return result;
}

function splitTargetLines(raw: string): SplitTarget {
  const normalized = toLf(raw);
  if (normalized.endsWith("\n")) {
    return {
      hasTrailingNewline: true,
      lines: normalized.slice(0, -1).split("\n"),
    };
  }
  return {
    hasTrailingNewline: false,
    lines: normalized.split("\n"),
  };
}

function detectFileEol(content: string): {
  readonly eol: "\r\n" | "\n";
  readonly lfOnlyCount: number;
  readonly usesCrlf: boolean;
} {
  const crlfCount = countSubstring(content, "\r\n");
  const lfOnlyCount = countSubstring(content, "\n") - crlfCount;
  const usesCrlf = crlfCount > 0 && crlfCount >= lfOnlyCount;
  return {
    eol: usesCrlf ? "\r\n" : "\n",
    lfOnlyCount,
    usesCrlf,
  };
}

function lineNumberAtOffset(content: string, offset: number): number {
  return countSubstring(content.slice(0, offset), "\n") + 1;
}

function findExactSpans(
  content: string,
  needle: string,
): CodeReplaceMatchSpanV1[] {
  if (!needle) return [];
  const spans: CodeReplaceMatchSpanV1[] = [];
  let pos = 0;
  while (true) {
    const found = content.indexOf(needle, pos);
    if (found < 0) break;
    const endIndex = found + needle.length;
    const startLine = lineNumberAtOffset(content, found);
    const matchedNewlines = countSubstring(
      needle.endsWith("\n") ? needle.slice(0, -1) : needle,
      "\n",
    );
    spans.push({
      endIndex,
      endLine: startLine + matchedNewlines,
      matchedText: needle,
      startIndex: found,
      startLine,
      tier: "exact",
    });
    pos = endIndex;
  }
  return spans;
}

function findLineTrimmedWindows(
  fileLines: readonly IndexedLine[],
  targetLines: readonly string[],
): LineWindowMatch[] {
  const m = targetLines.length;
  if (m === 0 || fileLines.length < m) return [];
  const trimmedTarget = targetLines.map((line) => trimLine(line));
  if (trimmedTarget.every((line) => line.length === 0)) return [];

  const matches: LineWindowMatch[] = [];
  for (let i = 0; i <= fileLines.length - m; i += 1) {
    let allMatch = true;
    for (let k = 0; k < m; k += 1) {
      if (trimLine(fileLines[i + k]!.text) !== trimmedTarget[k]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      matches.push({ endLineIdx: i + m - 1, startLineIdx: i });
    }
  }
  return matches;
}

function findBlockAnchorWindows(
  fileLines: readonly IndexedLine[],
  fileScans: readonly ScannedLine[],
  targetLines: readonly string[],
  targetScans: readonly ScannedLine[],
): {
  readonly rawDeclined: LineWindowMatch[];
  readonly safe: LineWindowMatch[];
} {
  const m = targetLines.length;
  if (m < 3 || fileLines.length < m) {
    return { rawDeclined: [], safe: [] };
  }

  let firstNonEmpty = -1;
  let lastNonEmpty = -1;
  for (let k = 0; k < m; k += 1) {
    if (trimLine(targetLines[k]!).length > 0) {
      if (firstNonEmpty === -1) firstNonEmpty = k;
      lastNonEmpty = k;
    }
  }
  if (firstNonEmpty === -1 || lastNonEmpty <= firstNonEmpty) {
    return { rawDeclined: [], safe: [] };
  }

  const firstAnchor = trimLine(targetLines[firstNonEmpty]!);
  const lastAnchor = trimLine(targetLines[lastNonEmpty]!);
  const rawCollapsedTarget = targetLines.map((line) =>
    collapseHorizontalWhitespace(line),
  );

  const safe: LineWindowMatch[] = [];
  const rawDeclined: LineWindowMatch[] = [];
  for (let i = 0; i <= fileLines.length - m; i += 1) {
    if (trimLine(fileLines[i + firstNonEmpty]!.text) !== firstAnchor) continue;
    if (trimLine(fileLines[i + lastNonEmpty]!.text) !== lastAnchor) continue;

    let allSafeMatch = true;
    let allRawMatch = true;
    for (let k = 0; k < m; k += 1) {
      if (k === firstNonEmpty || k === lastNonEmpty) continue;
      const fText = fileLines[i + k]!.text;
      const tText = targetLines[k]!;
      if (k < firstNonEmpty || k > lastNonEmpty) {
        if (trimLine(fText).length !== 0) {
          allSafeMatch = false;
          allRawMatch = false;
          break;
        }
        continue;
      }

      if (collapseHorizontalWhitespace(fText) !== rawCollapsedTarget[k]) {
        allSafeMatch = false;
        allRawMatch = false;
        break;
      }

      const fScan = fileScans[i + k]!;
      const tScan = targetScans[k]!;
      if (
        fScan.inMultilineLiteral ||
        fScan.uncertain ||
        tScan.inMultilineLiteral ||
        tScan.uncertain
      ) {
        if (stripLeadingBom(fText) !== stripLeadingBom(tText)) {
          allSafeMatch = false;
        }
      } else if (
        fScan.collapsedNonLiteral === null ||
        tScan.collapsedNonLiteral === null ||
        fScan.collapsedNonLiteral !== tScan.collapsedNonLiteral
      ) {
        allSafeMatch = false;
      }
    }

    if (allSafeMatch) {
      safe.push({ endLineIdx: i + m - 1, startLineIdx: i });
    } else if (allRawMatch) {
      rawDeclined.push({ endLineIdx: i + m - 1, startLineIdx: i });
    }
  }
  return { rawDeclined, safe };
}

function windowToSpan(
  content: string,
  fileLines: readonly IndexedLine[],
  win: LineWindowMatch,
  includeTrailingEol: boolean,
  tier: "line-trimmed" | "block-anchor",
): CodeReplaceMatchSpanV1 {
  const first = fileLines[win.startLineIdx]!;
  const last = fileLines[win.endLineIdx]!;
  const endIndex =
    includeTrailingEol && last.eol !== "" ? last.end : last.textEnd;
  return {
    endIndex,
    endLine: last.lineNumber,
    matchedText: content.slice(first.start, endIndex),
    startIndex: first.start,
    startLine: first.lineNumber,
    tier,
  };
}

function detectUniformIndentTransform(
  matchedFileLines: readonly IndexedLine[],
  targetLines: readonly string[],
): IndentTransform {
  const pairs: {
    readonly fileIndent: string;
    readonly targetIndent: string;
  }[] = [];
  for (let i = 0; i < targetLines.length; i += 1) {
    const targetText = targetLines[i]!;
    if (trimLine(targetText).length === 0) continue;
    const fileText = stripLeadingBom(matchedFileLines[i]!.text);
    pairs.push({
      fileIndent: leadingIndent(fileText),
      targetIndent: leadingIndent(stripLeadingBom(targetText)),
    });
  }
  if (pairs.length === 0) return { kind: "identical" };
  if (pairs.every((pair) => pair.fileIndent === pair.targetIndent)) {
    return { kind: "identical" };
  }

  const first = pairs[0]!;
  if (
    first.fileIndent.length > first.targetIndent.length &&
    first.fileIndent.endsWith(first.targetIndent)
  ) {
    const delta = first.fileIndent.slice(
      0,
      first.fileIndent.length - first.targetIndent.length,
    );
    if (
      delta.length > 0 &&
      pairs.every((pair) => pair.fileIndent === delta + pair.targetIndent)
    ) {
      return { kind: "add", prefix: delta };
    }
  }

  if (
    first.targetIndent.length > first.fileIndent.length &&
    first.targetIndent.endsWith(first.fileIndent)
  ) {
    const delta = first.targetIndent.slice(
      0,
      first.targetIndent.length - first.fileIndent.length,
    );
    if (
      delta.length > 0 &&
      pairs.every((pair) => pair.targetIndent === delta + pair.fileIndent)
    ) {
      return { kind: "remove", prefix: delta };
    }
  }

  if (
    pairs.every(
      (pair) =>
        pair.fileIndent === first.fileIndent &&
        pair.targetIndent === first.targetIndent,
    )
  ) {
    return {
      from: first.targetIndent,
      kind: "replace",
      to: first.fileIndent,
    };
  }

  return { kind: "non_uniform" };
}

function validateWindowSafety(
  fileLines: readonly IndexedLine[],
  fileScans: readonly ScannedLine[],
  targetLines: readonly string[],
  targetScans: readonly ScannedLine[],
  win: LineWindowMatch,
  profile: LanguageScanProfile,
):
  | { readonly ok: true; readonly transform: IndentTransform }
  | { readonly ok: false; readonly reason: string } {
  const matchedFileLines = fileLines.slice(
    win.startLineIdx,
    win.endLineIdx + 1,
  );
  for (let k = 0; k < targetLines.length; k += 1) {
    const fScan = fileScans[win.startLineIdx + k]!;
    const tScan = targetScans[k]!;
    if (
      fScan.inMultilineLiteral ||
      fScan.uncertain ||
      tScan.inMultilineLiteral ||
      tScan.uncertain
    ) {
      if (
        stripLeadingBom(matchedFileLines[k]!.text) !==
        stripLeadingBom(targetLines[k]!)
      ) {
        return {
          ok: false,
          reason:
            "whitespace inside a multiline literal or uncertain syntax differs",
        };
      }
    }
  }

  const transform = detectUniformIndentTransform(matchedFileLines, targetLines);
  if (transform.kind === "non_uniform") {
    return {
      ok: false,
      reason: "relative indentation across lines differs",
    };
  }
  if (profile.indentSensitive && transform.kind !== "identical") {
    return {
      ok: false,
      reason: "leading indentation differs in an indentation-sensitive file",
    };
  }
  return { ok: true, transform };
}

function applyIndentTransform(
  lines: readonly string[],
  transform: IndentTransform,
  profile: LanguageScanProfile,
): string[] | null {
  if (transform.kind === "identical") return [...lines];
  if (transform.kind === "non_uniform") return null;

  const newScans = scanLinesForLiteralSafety(lines, profile);
  if (newScans.some((scan) => scan.startsInMultilineLiteral)) {
    return null;
  }

  if (transform.kind === "add") {
    return lines.map((line) =>
      line.trim().length === 0 ? "" : `${transform.prefix}${line}`,
    );
  }

  if (transform.kind === "remove") {
    const nonEmpty = lines.filter((line) => line.trim().length > 0);
    if (!nonEmpty.every((line) => line.startsWith(transform.prefix))) {
      return null;
    }
    return lines.map((line) =>
      line.trim().length === 0 ? "" : line.slice(transform.prefix.length),
    );
  }

  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (!nonEmpty.every((line) => line.startsWith(transform.from))) {
    return null;
  }
  return lines.map((line) =>
    line.trim().length === 0
      ? ""
      : `${transform.to}${line.slice(transform.from.length)}`,
  );
}

function formatFallbackReplacement(
  content: string,
  matchedFileLines: readonly IndexedLine[],
  target: SplitTarget,
  newString: string,
  fileEol: "\r\n" | "\n",
  transform: IndentTransform,
  profile: LanguageScanProfile,
): {
  readonly includeTrailingEol: boolean;
  readonly replacement: string;
} | null {
  const lastMatched = matchedFileLines[matchedFileLines.length - 1]!;
  const preserveBom =
    matchedFileLines[0]!.start === 0 &&
    content.startsWith("\uFEFF") &&
    !newString.startsWith("\uFEFF");

  if (newString.length === 0) {
    return {
      includeTrailingEol: target.hasTrailingNewline && lastMatched.eol !== "",
      replacement: preserveBom ? "\uFEFF" : "",
    };
  }

  const parsedNew = splitTargetLines(newString);
  const adjustedLines = applyIndentTransform(
    parsedNew.lines,
    transform,
    profile,
  );
  if (adjustedLines === null) {
    return null;
  }
  const joined = adjustedLines.join(fileEol);
  const withBom = preserveBom ? `\uFEFF${joined}` : joined;

  if (target.hasTrailingNewline && parsedNew.hasTrailingNewline) {
    const includeTrailingEol = lastMatched.eol !== "";
    const trailing = includeTrailingEol ? lastMatched.eol : fileEol;
    return {
      includeTrailingEol,
      replacement: `${withBom}${trailing}`,
    };
  }

  if (!target.hasTrailingNewline && parsedNew.hasTrailingNewline) {
    return {
      includeTrailingEol: false,
      replacement: `${withBom}${fileEol}`,
    };
  }

  // Either neither had a trailing newline, or only oldString had a trailing
  // newline while newString is non-empty without one: keep the file's EOL
  // outside the replaced span so adjacent lines are never fused together.
  return {
    includeTrailingEol: false,
    replacement: withBom,
  };
}

function formatWindowSnippet(
  fileLines: readonly IndexedLine[],
  win: LineWindowMatch,
  fileLabel: string,
): string {
  const endIdx = Math.min(
    fileLines.length - 1,
    win.startLineIdx + MAX_DECLINED_SNIPPET_LINES - 1,
    win.endLineIdx,
  );
  const startLineNum = fileLines[win.startLineIdx]!.lineNumber;
  const endLineNum = fileLines[endIdx]!.lineNumber;
  const width = String(endLineNum).length;

  const snippetLines: string[] = [
    `Closest matching lines in ${fileLabel} (lines ${formatLineRange(startLineNum, endLineNum)}):`,
  ];
  let totalChars = snippetLines[0]!.length;

  for (let i = win.startLineIdx; i <= endIdx; i += 1) {
    const line = fileLines[i]!;
    const rawText =
      line.text.length > MAX_SNIPPET_LINE_CHARS
        ? `${line.text.slice(0, MAX_SNIPPET_LINE_CHARS)}…`
        : line.text;
    const formatted = `  ${String(line.lineNumber).padStart(width, " ")} | ${rawText}`;
    if (totalChars + formatted.length + 1 > MAX_DECLINED_HINT_CHARS) break;
    snippetLines.push(formatted);
    totalChars += formatted.length + 1;
  }

  return snippetLines.join("\n");
}

function formatLineRange(startLine: number, endLine: number): string {
  return startLine === endLine ? `${startLine}` : `${startLine}-${endLine}`;
}

function formatMatchLines(spans: readonly CodeReplaceMatchSpanV1[]): string {
  const shown = spans
    .slice(0, MAX_REPORTED_MATCH_LINES)
    .map((span) => formatLineRange(span.startLine, span.endLine));
  if (spans.length > MAX_REPORTED_MATCH_LINES) {
    shown.push(`+${spans.length - MAX_REPORTED_MATCH_LINES} more`);
  }
  return shown.join(", ");
}

function tokenizeForSimilarity(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9_]+/u)
    .filter((token) => token.length >= 2);
  return new Set(tokens);
}

function lineSimilarity(fileLineText: string, targetLineText: string): number {
  const fTrim = trimLine(fileLineText);
  const tTrim = trimLine(targetLineText);
  if (fTrim.length === 0 && tTrim.length === 0) return 0.5;
  if (fTrim.length === 0 || tTrim.length === 0) return 0;
  if (fTrim === tTrim) return 1.0;
  const fCollapsed = collapseHorizontalWhitespace(fileLineText);
  const tCollapsed = collapseHorizontalWhitespace(targetLineText);
  if (fCollapsed === tCollapsed) return 0.9;

  const fTokens = tokenizeForSimilarity(fCollapsed);
  const tTokens = tokenizeForSimilarity(tCollapsed);
  if (fTokens.size === 0 || tTokens.size === 0) return 0;
  let shared = 0;
  let longestShared = 0;
  for (const token of tTokens) {
    if (fTokens.has(token)) {
      shared += 1;
      if (token.length > longestShared) longestShared = token.length;
    }
  }
  if (shared === 0) return 0;
  const union = fTokens.size + tTokens.size - shared;
  const jaccard = shared / union;
  if (shared >= 2 || longestShared >= 6) {
    return Math.min(0.75, jaccard * 0.75 + (shared >= 2 ? 0.1 : 0));
  }
  return jaccard >= 0.5 ? jaccard * 0.5 : 0;
}

/**
 * Finds the closest matching line window in `content` for a failed `oldString`
 * so the caller can see the actual current lines without re-reading the file.
 */
export function formatClosestMatchHint(
  content: string,
  oldString: string,
  fileLabel: string,
): string | undefined {
  const fileLines = indexLines(content);
  if (fileLines.length === 0) return undefined;

  const target = splitTargetLines(oldString);
  const targetLines = target.lines;
  const nonEmptyEntries = targetLines
    .map((text, idx) => ({
      collapsed: collapseHorizontalWhitespace(text),
      idx,
      trimmed: trimLine(text),
    }))
    .filter((entry) => entry.trimmed.length > 0);
  if (nonEmptyEntries.length === 0) return undefined;

  const hasSubstantiveAnchor = nonEmptyEntries.some(
    (entry) => entry.trimmed.length >= 3,
  );
  const seedEntries = hasSubstantiveAnchor
    ? nonEmptyEntries.filter((entry) => entry.trimmed.length >= 3)
    : nonEmptyEntries;

  const candidateStarts = new Set<number>();
  let hasExactAnchorHit = false;

  for (const entry of seedEntries) {
    for (let fi = 0; fi < fileLines.length; fi += 1) {
      const fText = fileLines[fi]!.text;
      if (
        trimLine(fText) === entry.trimmed ||
        collapseHorizontalWhitespace(fText) === entry.collapsed
      ) {
        hasExactAnchorHit = true;
        const start = Math.max(
          0,
          Math.min(fi - entry.idx, fileLines.length - 1),
        );
        candidateStarts.add(start);
      }
    }
  }

  // If no exact/collapsed anchor line matched, look for best token-overlap lines
  // against the strongest anchor line (first substantive or longest line).
  if (candidateStarts.size === 0) {
    const bestAnchor = [...seedEntries].sort(
      (a, b) => b.trimmed.length - a.trimmed.length,
    )[0]!;
    const rankedLines: { readonly fi: number; readonly score: number }[] = [];
    for (let fi = 0; fi < fileLines.length; fi += 1) {
      const score = lineSimilarity(fileLines[fi]!.text, bestAnchor.trimmed);
      if (score >= 0.4) {
        rankedLines.push({ fi, score });
      }
    }
    rankedLines.sort((a, b) => b.score - a.score || a.fi - b.fi);
    for (const item of rankedLines.slice(0, 5)) {
      const start = Math.max(
        0,
        Math.min(item.fi - bestAnchor.idx, fileLines.length - 1),
      );
      candidateStarts.add(start);
    }
  }

  if (candidateStarts.size === 0) return undefined;

  const windowSize = Math.max(1, targetLines.length);
  const firstNonEmpty = nonEmptyEntries[0]!;
  let bestStart = -1;
  let bestScore = -1;

  for (const start of candidateStarts) {
    let scoreSum = 0;
    let compared = 0;
    for (let k = 0; k < windowSize && start + k < fileLines.length; k += 1) {
      const tLine = targetLines[k]!;
      if (trimLine(tLine).length === 0) continue;
      compared += 1;
      scoreSum += lineSimilarity(fileLines[start + k]!.text, tLine);
    }
    if (compared === 0) continue;
    let avg = scoreSum / compared;
    const firstFileIdx = start + firstNonEmpty.idx;
    if (
      firstFileIdx < fileLines.length &&
      collapseHorizontalWhitespace(fileLines[firstFileIdx]!.text) ===
        firstNonEmpty.collapsed
    ) {
      avg += 0.15;
    }
    if (avg > bestScore || (avg === bestScore && start < bestStart)) {
      bestScore = avg;
      bestStart = start;
    }
  }

  if (bestStart < 0 || (!hasExactAnchorHit && bestScore < 0.4)) {
    return undefined;
  }

  const displayCount = Math.min(
    MAX_SNIPPET_LINES,
    Math.max(windowSize, 3),
    fileLines.length - bestStart,
  );
  const snippetEndIdx = Math.min(
    fileLines.length - 1,
    bestStart + displayCount - 1,
  );
  const startLineNum = fileLines[bestStart]!.lineNumber;
  const endLineNum = fileLines[snippetEndIdx]!.lineNumber;
  const width = String(endLineNum).length;

  const snippetLines: string[] = [
    `Closest matching lines in ${fileLabel} (lines ${formatLineRange(startLineNum, endLineNum)}):`,
  ];
  let totalChars = snippetLines[0]!.length;

  for (let i = bestStart; i <= snippetEndIdx; i += 1) {
    const line = fileLines[i]!;
    const rawText =
      line.text.length > MAX_SNIPPET_LINE_CHARS
        ? `${line.text.slice(0, MAX_SNIPPET_LINE_CHARS)}…`
        : line.text;
    const formatted = `  ${String(line.lineNumber).padStart(width, " ")} | ${rawText}`;
    if (totalChars + formatted.length + 1 > MAX_HINT_CHARS) break;
    snippetLines.push(formatted);
    totalChars += formatted.length + 1;
  }

  return snippetLines.length > 1 ? snippetLines.join("\n") : undefined;
}

/**
 * Inspects which tier matches `oldString` in `content` and returns all match
 * spans produced by the first matching tier.
 */
export function findCodeReplacementMatches(
  content: string,
  oldString: string,
  fileLabel?: string,
): {
  readonly matches: readonly CodeReplaceMatchSpanV1[];
  readonly tier: CodeReplaceMatchTier | null;
} {
  if (!oldString) return { matches: [], tier: null };

  const eolInfo = detectFileEol(content);
  let exactMatches = findExactSpans(content, oldString);
  if (
    exactMatches.length === 0 &&
    eolInfo.usesCrlf &&
    oldString.includes("\n") &&
    !oldString.includes("\r\n")
  ) {
    exactMatches = findExactSpans(content, toCrlf(oldString));
  } else if (
    exactMatches.length === 0 &&
    !eolInfo.usesCrlf &&
    oldString.includes("\r\n")
  ) {
    exactMatches = findExactSpans(content, toLf(oldString));
  }
  if (exactMatches.length > 0) {
    return { matches: exactMatches, tier: "exact" };
  }

  const fileLines = indexLines(content);
  const target = splitTargetLines(oldString);
  const profile = resolveLanguageScanProfile(
    fileLabel,
    fileLines.map((line) => line.text),
  );
  const fileScans = scanLinesForLiteralSafety(
    fileLines.map((line) => line.text),
    profile,
  );
  const targetScans = scanLinesForLiteralSafety(target.lines, profile);

  const trimmedWindows = findLineTrimmedWindows(fileLines, target.lines).filter(
    (win) =>
      validateWindowSafety(
        fileLines,
        fileScans,
        target.lines,
        targetScans,
        win,
        profile,
      ).ok,
  );
  if (trimmedWindows.length > 0) {
    return {
      matches: trimmedWindows.map((win) =>
        windowToSpan(
          content,
          fileLines,
          win,
          target.hasTrailingNewline,
          "line-trimmed",
        ),
      ),
      tier: "line-trimmed",
    };
  }

  const { safe: anchorWindows } = findBlockAnchorWindows(
    fileLines,
    fileScans,
    target.lines,
    targetScans,
  );
  const safeAnchorWindows = anchorWindows.filter(
    (win) =>
      validateWindowSafety(
        fileLines,
        fileScans,
        target.lines,
        targetScans,
        win,
        profile,
      ).ok,
  );
  if (safeAnchorWindows.length > 0) {
    return {
      matches: safeAnchorWindows.map((win) =>
        windowToSpan(
          content,
          fileLines,
          win,
          target.hasTrailingNewline,
          "block-anchor",
        ),
      ),
      tier: "block-anchor",
    };
  }

  return { matches: [], tier: null };
}

/**
 * Applies a batch of edits atomically in memory using the 3-tier cascading
 * matcher. Throws `CodeReplaceError` on any invalid, ambiguous, or missing edit.
 */
export function applyCodeReplacements(
  initialContent: string,
  edits: readonly CodeReplaceEditInputV1[],
  fileLabel: string,
): CodeReplaceApplyResultV1 {
  if (edits.length === 0 || edits.length > 100) {
    throw new CodeReplaceError("Provide between 1 and 100 edits.", {
      code: "invalid",
      editIndex: 0,
    });
  }
  for (const [index, edit] of edits.entries()) {
    if (!edit.oldString) {
      throw new CodeReplaceError(
        `Edit #${index + 1} needs a non-empty oldString.`,
        { code: "invalid", editIndex: index + 1 },
      );
    }
  }

  let content = initialContent;
  const ranges: string[] = [];
  const tiersUsed: CodeReplaceMatchTier[] = [];

  for (const [index, edit] of edits.entries()) {
    const idx = index + 1;
    const replaceAll = edit.replaceAll === true;
    const eolInfo = detectFileEol(content);

    // Tier 1: Exact match (with CRLF/LF normalisation)
    let effectiveOld = edit.oldString;
    let effectiveNew = edit.newString;
    let exactSpans = findExactSpans(content, effectiveOld);

    if (
      exactSpans.length === 0 &&
      eolInfo.usesCrlf &&
      effectiveOld.includes("\n") &&
      !effectiveOld.includes("\r\n")
    ) {
      const crlfOld = toCrlf(effectiveOld);
      const crlfSpans = findExactSpans(content, crlfOld);
      if (crlfSpans.length > 0) {
        effectiveOld = crlfOld;
        effectiveNew = toCrlf(effectiveNew);
        exactSpans = crlfSpans;
      }
    } else if (
      exactSpans.length === 0 &&
      !eolInfo.usesCrlf &&
      effectiveOld.includes("\r\n")
    ) {
      const lfOld = toLf(effectiveOld);
      const lfSpans = findExactSpans(content, lfOld);
      if (lfSpans.length > 0) {
        effectiveOld = lfOld;
        effectiveNew = toLf(effectiveNew);
        exactSpans = lfSpans;
      }
    } else if (
      exactSpans.length > 0 &&
      eolInfo.usesCrlf &&
      effectiveNew.includes("\n") &&
      !effectiveNew.includes("\r\n")
    ) {
      effectiveNew = toCrlf(effectiveNew);
    } else if (
      exactSpans.length > 0 &&
      !eolInfo.usesCrlf &&
      eolInfo.lfOnlyCount > 0 &&
      effectiveNew.includes("\r\n")
    ) {
      effectiveNew = toLf(effectiveNew);
    }

    if (exactSpans.length > 0) {
      if (exactSpans.length > 1 && !replaceAll) {
        throw new CodeReplaceError(
          `Edit #${idx} failed: old_string matched ${exactSpans.length} places in ${fileLabel} (lines ${formatMatchLines(exactSpans)}). Include 1-2 surrounding lines to make it unique, or pass replace_all: true.`,
          {
            code: "ambiguous",
            editIndex: idx,
            matchLines: exactSpans.map((span) => span.startLine),
          },
        );
      }
      if (replaceAll && exactSpans.length > 1) {
        const oldNewlines = countSubstring(effectiveOld, "\n");
        const newNewlines = countSubstring(effectiveNew, "\n");
        const lineDelta = newNewlines - oldNewlines;
        const cap = 25;
        for (let sIdx = 0; sIdx < Math.min(exactSpans.length, cap); sIdx += 1) {
          const span = exactSpans[sIdx]!;
          const adjustedStart = span.startLine + sIdx * lineDelta;
          ranges.push(
            formatLineRange(adjustedStart, adjustedStart + newNewlines),
          );
        }
        if (exactSpans.length > cap) {
          ranges.push(`+${exactSpans.length - cap} more`);
        }
      } else {
        const firstSpan = exactSpans[0]!;
        const startLine = firstSpan.startLine;
        const endLine = startLine + countSubstring(effectiveNew, "\n");
        ranges.push(formatLineRange(startLine, endLine));
      }
      tiersUsed.push("exact");
      const firstSpan = exactSpans[0]!;
      content = replaceAll
        ? content.split(effectiveOld).join(effectiveNew)
        : content.slice(0, firstSpan.startIndex) +
          effectiveNew +
          content.slice(firstSpan.endIndex);
      continue;
    }

    // Tier 2: Line-trimmed match
    const fileLines = indexLines(content);
    const target = splitTargetLines(edit.oldString);
    const profile = resolveLanguageScanProfile(
      fileLabel,
      fileLines.map((line) => line.text),
    );
    const fileScans = scanLinesForLiteralSafety(
      fileLines.map((line) => line.text),
      profile,
    );
    const targetScans = scanLinesForLiteralSafety(target.lines, profile);
    let declinedCandidate: DeclinedMatchCandidate | undefined;

    const trimmedWindows = findLineTrimmedWindows(fileLines, target.lines);
    if (trimmedWindows.length > 1) {
      const spans = trimmedWindows.map((win) =>
        windowToSpan(
          content,
          fileLines,
          win,
          target.hasTrailingNewline,
          "line-trimmed",
        ),
      );
      throw new CodeReplaceError(
        `Edit #${idx} failed: old_string matched ${spans.length} places in ${fileLabel} after ignoring leading/trailing whitespace (lines ${formatMatchLines(spans)}). Include 1-2 surrounding lines to make it unique.`,
        {
          code: "ambiguous",
          editIndex: idx,
          matchLines: spans.map((span) => span.startLine),
        },
      );
    }
    if (trimmedWindows.length === 1) {
      const win = trimmedWindows[0]!;
      const safety = validateWindowSafety(
        fileLines,
        fileScans,
        target.lines,
        targetScans,
        win,
        profile,
      );
      if (!safety.ok) {
        const snippet = formatWindowSnippet(fileLines, win, fileLabel);
        throw new CodeReplaceError(
          `Edit #${idx} failed: old_string was not found in ${fileLabel} (declined fuzzy match because ${safety.reason}; retry with the exact source lines).\n${snippet}`,
          { code: "not_found", editIndex: idx },
        );
      }
      const matchedFileLines = fileLines.slice(
        win.startLineIdx,
        win.endLineIdx + 1,
      );
      const formatted = formatFallbackReplacement(
        content,
        matchedFileLines,
        target,
        edit.newString,
        eolInfo.eol,
        safety.transform,
        profile,
      );
      if (formatted === null) {
        const snippet = formatWindowSnippet(fileLines, win, fileLabel);
        throw new CodeReplaceError(
          `Edit #${idx} failed: old_string was not found in ${fileLabel} (declined fuzzy match because replacement indentation cannot be applied safely; retry with the exact source lines).\n${snippet}`,
          { code: "not_found", editIndex: idx },
        );
      }
      const { includeTrailingEol, replacement } = formatted;
      const span = windowToSpan(
        content,
        fileLines,
        win,
        includeTrailingEol,
        "line-trimmed",
      );
      const addedNewlines = countSubstring(
        includeTrailingEol && replacement.endsWith("\n")
          ? replacement.slice(0, -1)
          : replacement,
        "\n",
      );
      ranges.push(
        formatLineRange(span.startLine, span.startLine + addedNewlines),
      );
      const preservedReplacement =
        content.startsWith("\uFEFF") &&
        span.startIndex === 0 &&
        !replacement.startsWith("\uFEFF")
          ? `\uFEFF${replacement}`
          : replacement;
      tiersUsed.push("line-trimmed");
      content =
        content.slice(0, span.startIndex) +
        preservedReplacement +
        content.slice(span.endIndex);
      continue;
    }

    // Tier 3: Block-anchor / literal-safe whitespace-collapsed match (targets >= 3 lines)
    const { rawDeclined: declinedAnchorWindows, safe: anchorWindows } =
      findBlockAnchorWindows(fileLines, fileScans, target.lines, targetScans);
    if (anchorWindows.length > 1) {
      const spans = anchorWindows.map((win) =>
        windowToSpan(
          content,
          fileLines,
          win,
          target.hasTrailingNewline,
          "block-anchor",
        ),
      );
      throw new CodeReplaceError(
        `Edit #${idx} failed: old_string matched ${spans.length} places in ${fileLabel} via block-anchor whitespace matching (lines ${formatMatchLines(spans)}). Include 1-2 surrounding lines to make it unique.`,
        {
          code: "ambiguous",
          editIndex: idx,
          matchLines: spans.map((span) => span.startLine),
        },
      );
    }
    if (anchorWindows.length === 1) {
      const win = anchorWindows[0]!;
      const safety = validateWindowSafety(
        fileLines,
        fileScans,
        target.lines,
        targetScans,
        win,
        profile,
      );
      if (!safety.ok) {
        declinedCandidate = { reason: safety.reason, windows: [win] };
      } else {
        const matchedFileLines = fileLines.slice(
          win.startLineIdx,
          win.endLineIdx + 1,
        );
        const formatted = formatFallbackReplacement(
          content,
          matchedFileLines,
          target,
          edit.newString,
          eolInfo.eol,
          safety.transform,
          profile,
        );
        if (formatted === null) {
          declinedCandidate = {
            reason: "replacement indentation cannot be applied safely",
            windows: [win],
          };
        } else {
          const { includeTrailingEol, replacement } = formatted;
          const span = windowToSpan(
            content,
            fileLines,
            win,
            includeTrailingEol,
            "block-anchor",
          );
          const addedNewlines = countSubstring(
            includeTrailingEol && replacement.endsWith("\n")
              ? replacement.slice(0, -1)
              : replacement,
            "\n",
          );
          ranges.push(
            formatLineRange(span.startLine, span.startLine + addedNewlines),
          );
          const preservedReplacement =
            content.startsWith("\uFEFF") &&
            span.startIndex === 0 &&
            !replacement.startsWith("\uFEFF")
              ? `\uFEFF${replacement}`
              : replacement;
          tiersUsed.push("block-anchor");
          content =
            content.slice(0, span.startIndex) +
            preservedReplacement +
            content.slice(span.endIndex);
          continue;
        }
      }
    } else if (declinedAnchorWindows.length > 0) {
      declinedCandidate = {
        reason:
          "whitespace inside a string, template, or regex literal (or uncertain syntax) differs",
        windows: declinedAnchorWindows,
      };
    }

    // No tier matched -> build helpful diagnostic hint if any anchor matched
    if (declinedCandidate) {
      const snippet = formatWindowSnippet(
        fileLines,
        declinedCandidate.windows[0]!,
        fileLabel,
      );
      throw new CodeReplaceError(
        `Edit #${idx} failed: old_string was not found in ${fileLabel} (declined fuzzy match because ${declinedCandidate.reason}; retry with the exact source lines).\n${snippet}`,
        { code: "not_found", editIndex: idx },
      );
    }
    const hint = formatClosestMatchHint(content, edit.oldString, fileLabel);
    const message = hint
      ? `Edit #${idx} failed: old_string was not found in ${fileLabel}.\n${hint}`
      : `Edit #${idx} failed: old_string was not found in ${fileLabel}. Read the file again and match the exact text.`;
    throw new CodeReplaceError(message, { code: "not_found", editIndex: idx });
  }

  return { content, ranges, tiersUsed };
}
