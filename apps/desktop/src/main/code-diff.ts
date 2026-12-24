import { createHash } from "node:crypto";

/*
 * Pure unified diff parser and single-hunk patch builder.
 * Turns raw `git diff` output (with or without a leading `--stat` summary)
 * into structured file and hunk records, and builds self-contained single-hunk
 * patches ready for `git apply -R --recount -`.
 */

export type ParsedDiffLineTypeV1 = "context" | "add" | "del" | "meta";

export interface ParsedDiffLineV1 {
  readonly type: ParsedDiffLineTypeV1;
  readonly oldLine?: number;
  readonly newLine?: number;
  readonly text: string;
  readonly raw: string;
}

export interface ParsedDiffHunkV1 {
  readonly id: string;
  readonly index: number;
  readonly header: string;
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly ParsedDiffLineV1[];
  readonly rawPatch: string;
}

export type ParsedDiffFileStatusV1 =
  "added" | "modified" | "deleted" | "renamed" | "binary";

export interface ParsedDiffFileV1 {
  readonly id: string;
  readonly oldPath: string;
  readonly newPath: string;
  readonly displayPath: string;
  readonly status: ParsedDiffFileStatusV1;
  readonly additions: number;
  readonly deletions: number;
  readonly headers: readonly string[];
  readonly hunks: readonly ParsedDiffHunkV1[];
}

interface RawFileBlock {
  headers: string[];
  hunkChunks: {
    header: string;
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    rawLines: string[];
  }[];
  oldPath: string;
  newPath: string;
  isAdded: boolean;
  isDeleted: boolean;
  isRenamed: boolean;
  isBinary: boolean;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/u;

/**
 * Parses `git diff` output into structured per-file and per-hunk entries.
 * Handles leading `--stat` output, added/deleted/renamed/binary files, and
 * `\ No newline at end of file` markers.
 */
export function parseUnifiedDiff(rawDiff: string): ParsedDiffFileV1[] {
  if (!rawDiff || !rawDiff.trim()) return [];
  const normalized = rawDiff.replace(/\r\n/gu, "\n");
  const lines = normalized.split("\n");
  // Drop the single trailing empty string caused by a terminal newline.
  if (lines.length > 0 && lines.at(-1) === "") lines.pop();

  let startIndex = lines.findIndex((line) => line.startsWith("diff --git "));
  const hasGitHeaders = startIndex >= 0;
  if (!hasGitHeaders) {
    startIndex = lines.findIndex(
      (line, idx) =>
        line.startsWith("--- ") &&
        idx + 1 < lines.length &&
        lines[idx + 1]!.startsWith("+++ "),
    );
    if (startIndex < 0) return [];
  }

  const blocks: RawFileBlock[] = [];
  let current: RawFileBlock | undefined;
  let currentHunk: RawFileBlock["hunkChunks"][number] | undefined;
  let remainingOld = 0;
  let remainingNew = 0;

  const pushBlock = () => {
    if (current) blocks.push(current);
    current = undefined;
    currentHunk = undefined;
    remainingOld = 0;
    remainingNew = 0;
  };

  for (let i = startIndex; i < lines.length; i += 1) {
    const line = lines[i]!;

    if (line.startsWith("diff --git ")) {
      pushBlock();
      const [oldPath, newPath] = parseDiffGitHeaderPaths(line);
      current = {
        headers: [line],
        hunkChunks: [],
        oldPath,
        newPath,
        isAdded: false,
        isDeleted: false,
        isRenamed: false,
        isBinary: false,
      };
      continue;
    }

    if (
      !hasGitHeaders &&
      line.startsWith("--- ") &&
      i + 1 < lines.length &&
      lines[i + 1]!.startsWith("+++ ") &&
      (!current ||
        (currentHunk !== undefined && remainingOld === 0 && remainingNew === 0))
    ) {
      pushBlock();
      current = {
        headers: [],
        hunkChunks: [],
        oldPath: "",
        newPath: "",
        isAdded: false,
        isDeleted: false,
        isRenamed: false,
        isBinary: false,
      };
    }

    if (!current) continue;

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      const oldStart = Number.parseInt(hunkMatch[1]!, 10);
      const oldLines =
        hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3]!, 10);
      const newLines =
        hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      currentHunk = {
        header: line,
        oldStart,
        oldLines,
        newStart,
        newLines,
        rawLines: [],
      };
      current.hunkChunks.push(currentHunk);
      remainingOld = oldLines;
      remainingNew = newLines;
      continue;
    }

    if (!currentHunk) {
      if (line === "GIT binary patch") {
        current.isBinary = true;
        current.headers.push(line);
        continue;
      }
      if (current.isBinary) {
        // Skip binary patch payload lines until the next `diff --git`.
        continue;
      }
      current.headers.push(line);
      if (line.startsWith("new file mode ")) {
        current.isAdded = true;
      } else if (line.startsWith("deleted file mode ")) {
        current.isDeleted = true;
      } else if (line.startsWith("rename from ")) {
        current.isRenamed = true;
        current.oldPath = unquoteGitPath(line.slice("rename from ".length));
      } else if (line.startsWith("rename to ")) {
        current.isRenamed = true;
        current.newPath = unquoteGitPath(line.slice("rename to ".length));
      } else if (line.startsWith("--- ")) {
        const parsed = parsePatchHeaderPath(line.slice(4), "a/");
        current.oldPath = parsed;
        if (parsed === "/dev/null") current.isAdded = true;
      } else if (line.startsWith("+++ ")) {
        const parsed = parsePatchHeaderPath(line.slice(4), "b/");
        current.newPath = parsed;
        if (parsed === "/dev/null") current.isDeleted = true;
      } else if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
        current.isBinary = true;
        const binPaths = parseBinaryFilesLine(line);
        if (binPaths) {
          current.oldPath = binPaths[0];
          current.newPath = binPaths[1];
          if (binPaths[0] === "/dev/null") current.isAdded = true;
          if (binPaths[1] === "/dev/null") current.isDeleted = true;
        }
      }
      continue;
    }

    // Inside a hunk.
    if (line.startsWith("\\")) {
      currentHunk.rawLines.push(line);
      continue;
    }
    if (line.startsWith("+")) {
      currentHunk.rawLines.push(line);
      if (remainingNew > 0) remainingNew -= 1;
      continue;
    }
    if (line.startsWith("-")) {
      currentHunk.rawLines.push(line);
      if (remainingOld > 0) remainingOld -= 1;
      continue;
    }
    if (line.startsWith(" ")) {
      currentHunk.rawLines.push(line);
      if (remainingOld > 0) remainingOld -= 1;
      if (remainingNew > 0) remainingNew -= 1;
      continue;
    }
    if (line === "" && (remainingOld > 0 || remainingNew > 0)) {
      // Some diffs drop the leading space on empty context lines.
      currentHunk.rawLines.push(" ");
      if (remainingOld > 0) remainingOld -= 1;
      if (remainingNew > 0) remainingNew -= 1;
    }
  }

  pushBlock();

  return blocks.map((block) => finalizeBlock(block));
}

function finalizeBlock(block: RawFileBlock): ParsedDiffFileV1 {
  const status: ParsedDiffFileStatusV1 = block.isDeleted
    ? "deleted"
    : block.isBinary
      ? "binary"
      : block.isAdded
        ? "added"
        : block.isRenamed
          ? "renamed"
          : "modified";

  const oldPath = block.isAdded ? "/dev/null" : block.oldPath || block.newPath;
  const newPath = block.isDeleted
    ? "/dev/null"
    : block.newPath || block.oldPath;
  const displayPath = newPath && newPath !== "/dev/null" ? newPath : oldPath;

  const id = `file_${sha256(displayPath).slice(0, 12)}`;
  let additions = 0;
  let deletions = 0;

  const preliminaryHunks: Omit<ParsedDiffHunkV1, "rawPatch">[] = block.isBinary
    ? []
    : block.hunkChunks.map((chunk, index) => {
        let curOld = chunk.oldStart;
        let curNew = chunk.newStart;
        const parsedLines: ParsedDiffLineV1[] = chunk.rawLines.map((raw) => {
          if (raw.startsWith("+")) {
            additions += 1;
            const line: ParsedDiffLineV1 = {
              type: "add",
              newLine: curNew,
              text: raw.slice(1),
              raw,
            };
            curNew += 1;
            return line;
          }
          if (raw.startsWith("-")) {
            deletions += 1;
            const line: ParsedDiffLineV1 = {
              type: "del",
              oldLine: curOld,
              text: raw.slice(1),
              raw,
            };
            curOld += 1;
            return line;
          }
          if (raw.startsWith("\\")) {
            return {
              type: "meta",
              text: raw,
              raw,
            };
          }
          const line: ParsedDiffLineV1 = {
            type: "context",
            oldLine: curOld,
            newLine: curNew,
            text: raw.slice(1),
            raw,
          };
          curOld += 1;
          curNew += 1;
          return line;
        });
        const hunkHash = sha256(
          `${chunk.header}\n${chunk.rawLines.join("\n")}`,
        ).slice(0, 8);
        return {
          id: `hunk_${index}_${hunkHash}`,
          index,
          header: chunk.header,
          oldStart: chunk.oldStart,
          oldLines: chunk.oldLines,
          newStart: chunk.newStart,
          newLines: chunk.newLines,
          lines: parsedLines,
        };
      });

  const baseFile: ParsedDiffFileV1 = {
    id,
    oldPath,
    newPath,
    displayPath,
    status,
    additions,
    deletions,
    headers: block.headers,
    hunks: preliminaryHunks.map((hunk) => ({ ...hunk, rawPatch: "" })),
  };

  const hunks: ParsedDiffHunkV1[] = baseFile.hunks.map((hunk, index) => ({
    ...hunk,
    rawPatch: buildSingleHunkPatch(baseFile, index),
  }));

  return {
    ...baseFile,
    hunks,
  };
}

/**
 * Constructs a complete, valid single-hunk unified diff patch ready to be
 * reversed cleanly via `git apply -R --recount -`.
 */
export function buildSingleHunkPatch(
  file: ParsedDiffFileV1,
  hunkIndex: number,
  options: { readonly crlf?: boolean } = {},
): string {
  if (file.status === "binary")
    throw new Error(
      `Cannot build a text hunk patch for binary file ${file.displayPath}.`,
    );
  if (
    !Number.isSafeInteger(hunkIndex) ||
    hunkIndex < 0 ||
    hunkIndex >= file.hunks.length
  )
    throw new RangeError(
      `Hunk index ${hunkIndex} is out of range for ${file.displayPath} (${file.hunks.length} hunk(s)).`,
    );

  const hunk = file.hunks[hunkIndex]!;
  const patchHeaders = buildHunkPatchHeaders(file);
  const body = hunk.lines.map((line) => line.raw);
  const patch = `${[...patchHeaders, hunk.header, ...body].join("\n")}\n`;
  return options.crlf ? convertPatchBodyToCrlf(patch) : patch;
}

/**
 * Adapts a unified diff patch's hunk content lines (` `, `+`, `-`) from LF to
 * CRLF while keeping git headers, hunk headers, and `\ No newline` markers LF.
 */
export function convertPatchBodyToCrlf(patch: string): string {
  const normalized = patch.replace(/\r\n/gu, "\n");
  const hasTrailingNewline = normalized.endsWith("\n");
  const lines = normalized.split("\n");
  if (hasTrailingNewline) lines.pop();

  let inHunk = false;
  let inBinary = false;
  let remainingOld = 0;
  let remainingNew = 0;
  const out: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      inBinary = false;
      remainingOld = 0;
      remainingNew = 0;
      out.push(line);
      continue;
    }
    if (!inHunk && line === "GIT binary patch") {
      inBinary = true;
      out.push(line);
      continue;
    }
    if (inBinary) {
      out.push(line);
      continue;
    }
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      inHunk = true;
      remainingOld =
        hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      remainingNew =
        hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      out.push(line);
      continue;
    }
    if (!inHunk || line.startsWith("\\")) {
      out.push(line);
      continue;
    }
    const nextIsNoNewline = lines[i + 1]?.startsWith("\\") === true;
    if (
      (line.startsWith(" ") || line.startsWith("+") || line.startsWith("-")) &&
      (remainingOld > 0 || remainingNew > 0)
    ) {
      if (line.startsWith(" ")) {
        if (remainingOld > 0) remainingOld -= 1;
        if (remainingNew > 0) remainingNew -= 1;
      } else if (line.startsWith("-")) {
        if (remainingOld > 0) remainingOld -= 1;
      } else if (line.startsWith("+")) {
        if (remainingNew > 0) remainingNew -= 1;
      }
      out.push(nextIsNoNewline ? line : `${line}\r`);
      continue;
    }
    out.push(line);
  }
  return `${out.join("\n")}${hasTrailingNewline ? "\n" : ""}`;
}

function buildHunkPatchHeaders(file: ParsedDiffFileV1): string[] {
  // When a renamed file has multiple hunks, reverting a single hunk should
  // revert that text hunk in place on `newPath` rather than renaming the file.
  if (file.status === "renamed" && file.hunks.length > 1) {
    const aPath = formatGitPath("a/", file.newPath);
    const bPath = formatGitPath("b/", file.newPath);
    return [`diff --git ${aPath} ${bPath}`, `--- ${aPath}`, `+++ ${bPath}`];
  }

  const kept: string[] = [];
  let hasOld = false;
  let hasNew = false;

  for (const line of file.headers) {
    // Omit `index <old>..<new>` so single-hunk reverse applies never fail on
    // blob hash checks when other hunks remain modified in the file.
    if (line.startsWith("index ")) continue;
    if (line.startsWith("--- ")) hasOld = true;
    if (line.startsWith("+++ ")) hasNew = true;
    kept.push(line);
  }

  if (!hasOld || !hasNew) {
    const oldHeader =
      file.oldPath === "/dev/null"
        ? "--- /dev/null"
        : `--- ${formatGitPath("a/", file.oldPath)}`;
    const newHeader =
      file.newPath === "/dev/null"
        ? "+++ /dev/null"
        : `+++ ${formatGitPath("b/", file.newPath)}`;
    if (!hasOld) kept.push(oldHeader);
    if (!hasNew) kept.push(newHeader);
  }

  return kept;
}

function formatGitPath(prefix: "a/" | "b/", path: string): string {
  const full = `${prefix}${path}`;
  if (/[\t\n\r"\\]/u.test(full)) {
    const escaped = full
      .replace(/\\/gu, "\\\\")
      .replace(/"/gu, '\\"')
      .replace(/\t/gu, "\\t")
      .replace(/\r/gu, "\\r")
      .replace(/\n/gu, "\\n");
    return `"${escaped}"`;
  }
  return full;
}

function parseDiffGitHeaderPaths(line: string): [string, string] {
  const rest = line.slice("diff --git ".length);
  const tokens: string[] = [];
  let index = 0;

  while (index < rest.length && tokens.length < 2) {
    while (index < rest.length && rest[index] === " ") index += 1;
    if (index >= rest.length) break;
    if (rest[index] === '"') {
      let end = index + 1;
      while (end < rest.length) {
        if (rest[end] === "\\" && end + 1 < rest.length) {
          end += 2;
          continue;
        }
        if (rest[end] === '"') {
          end += 1;
          break;
        }
        end += 1;
      }
      tokens.push(unquoteGitPath(rest.slice(index, end)));
      index = end;
    } else {
      // Unquoted paths may contain spaces; split on " b/" when parsing the first token.
      if (tokens.length === 0) {
        const splitIdx = rest.indexOf(" b/", index);
        if (splitIdx >= 0) {
          tokens.push(rest.slice(index, splitIdx));
          index = splitIdx + 1;
          continue;
        }
      }
      const nextSpace =
        tokens.length === 0 ? rest.indexOf(" ", index) : rest.length;
      const end = nextSpace < 0 ? rest.length : nextSpace;
      tokens.push(rest.slice(index, end));
      index = end;
    }
  }

  const oldPath = stripPrefix(tokens[0] ?? "", "a/");
  const newPath = stripPrefix(tokens[1] ?? "", "b/");
  return [oldPath, newPath];
}

function parsePatchHeaderPath(rawValue: string, prefix: "a/" | "b/"): string {
  // Strip optional tab-separated timestamp in non-git unified diffs.
  const withoutTab = rawValue.includes("\t")
    ? rawValue.slice(0, rawValue.indexOf("\t"))
    : rawValue;
  const unquoted = unquoteGitPath(withoutTab.trim());
  if (unquoted === "/dev/null") return "/dev/null";
  return stripPrefix(unquoted, prefix);
}

function parseBinaryFilesLine(line: string): [string, string] | undefined {
  const body = line.slice("Binary files ".length, -" differ".length);
  const separator = body.indexOf(" and ");
  if (separator < 0) return undefined;
  const left = unquoteGitPath(body.slice(0, separator));
  const right = unquoteGitPath(body.slice(separator + " and ".length));
  return [
    left === "/dev/null" ? "/dev/null" : stripPrefix(left, "a/"),
    right === "/dev/null" ? "/dev/null" : stripPrefix(right, "b/"),
  ];
}

function stripPrefix(value: string, prefix: "a/" | "b/"): string {
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

function unquoteGitPath(value: string): string {
  if (!(value.startsWith('"') && value.endsWith('"') && value.length >= 2))
    return value;
  const inner = value.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (next >= "0" && next <= "7") {
        const octal = inner.slice(i + 1, i + 4);
        if (/^[0-7]{3}$/u.test(octal)) {
          bytes.push(Number.parseInt(octal, 8));
          i += 3;
          continue;
        }
      }
      const escapes: Record<string, number> = {
        '"': 0x22,
        "\\": 0x5c,
        a: 0x07,
        b: 0x08,
        f: 0x0c,
        n: 0x0a,
        r: 0x0d,
        t: 0x09,
        v: 0x0b,
      };
      if (next in escapes) {
        bytes.push(escapes[next]!);
        i += 1;
        continue;
      }
    }
    for (const byte of Buffer.from(ch, "utf8")) bytes.push(byte);
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Reverses a single parsed hunk directly against `currentText` in memory while
 * strictly preserving the file's line ending style (`\r\n` vs `\n`) and
 * leaving all other hunks untouched. Returns `undefined` if the hunk cannot be
 * uniquely matched against `currentText` (callers may fall back to `git apply -R`).
 */
export function reverseApplySingleHunkToText(
  currentText: string,
  hunk: ParsedDiffHunkV1,
): string | undefined {
  const crlfCount = (currentText.match(/\r\n/gu) ?? []).length;
  const lfCount = (currentText.match(/\n/gu) ?? []).length - crlfCount;
  const eol = crlfCount > 0 && crlfCount >= lfCount ? "\r\n" : "\n";

  const hadTrailingNewline = currentText.endsWith("\n");
  const normalized = currentText.replace(/\r\n/gu, "\n");
  const body = hadTrailingNewline ? normalized.slice(0, -1) : normalized;
  const fileLines =
    body.length === 0 && !hadTrailingNewline ? [] : body.split("\n");

  const expectedAfter: string[] = [];
  const replacementBefore: string[] = [];
  let oldLacksTrailingNewline = false;
  let newLacksTrailingNewline = false;
  let lastNonMetaType: ParsedDiffLineTypeV1 | undefined;

  for (const line of hunk.lines) {
    if (line.type === "meta") {
      if (line.text.startsWith("\\")) {
        if (lastNonMetaType === "del") oldLacksTrailingNewline = true;
        else if (lastNonMetaType === "add") newLacksTrailingNewline = true;
        else if (lastNonMetaType === "context") {
          oldLacksTrailingNewline = true;
          newLacksTrailingNewline = true;
        }
      }
      continue;
    }
    lastNonMetaType = line.type;
    if (line.type === "context") {
      expectedAfter.push(line.text);
      replacementBefore.push(line.text);
    } else if (line.type === "add") {
      expectedAfter.push(line.text);
    } else if (line.type === "del") {
      replacementBefore.push(line.text);
    }
  }

  const matchesAt = (startIdx: number): boolean => {
    if (startIdx < 0 || startIdx + expectedAfter.length > fileLines.length) {
      return false;
    }
    for (let i = 0; i < expectedAfter.length; i += 1) {
      if (fileLines[startIdx + i] !== expectedAfter[i]) return false;
    }
    return true;
  };

  const preferredIdx = Math.max(0, hunk.newStart - 1);
  let matchIdx = -1;
  if (matchesAt(preferredIdx)) {
    matchIdx = preferredIdx;
  } else {
    const candidates: number[] = [];
    const maxOffset = Math.min(20, fileLines.length);
    for (let delta = 1; delta <= maxOffset; delta += 1) {
      if (matchesAt(preferredIdx - delta))
        candidates.push(preferredIdx - delta);
      if (matchesAt(preferredIdx + delta))
        candidates.push(preferredIdx + delta);
      if (candidates.length > 0) break;
    }
    if (candidates.length === 1) {
      matchIdx = candidates[0]!;
    }
  }

  if (matchIdx < 0) return undefined;

  const touchesEndOfFile = matchIdx + expectedAfter.length === fileLines.length;
  const nextLines = [
    ...fileLines.slice(0, matchIdx),
    ...replacementBefore,
    ...fileLines.slice(matchIdx + expectedAfter.length),
  ];

  let nextTrailingNewline = hadTrailingNewline;
  if (touchesEndOfFile) {
    if (oldLacksTrailingNewline) {
      nextTrailingNewline = false;
    } else if (newLacksTrailingNewline && !oldLacksTrailingNewline) {
      nextTrailingNewline = true;
    }
  }

  if (nextLines.length === 0) return "";
  return `${nextLines.join(eol)}${nextTrailingNewline ? eol : ""}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
