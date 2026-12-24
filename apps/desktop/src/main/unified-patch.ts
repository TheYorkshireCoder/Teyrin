/**
 * Pure-Node unified diff applier for non-Git direct folders (Security Rule 4).
 *
 * - Supports multi-file modify, create (`--- /dev/null`), and delete (`+++ /dev/null`).
 * - Validates every file path against canonical `realpath(hostRoot)`, rejecting
 *   traversal (`..`), absolute paths, NUL bytes, `.git/` mutations, and any
 *   symlink escape outside the granted folder.
 * - Preserves each file's original line-ending style (CRLF vs LF) and UTF-8 BOM.
 * - Performs two-phase atomic validation: every hunk across every file is
 *   checked and computed in memory before a single byte is written to disk.
 */
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

export interface UnifiedPatchHunkV1 {
  readonly lines: readonly string[];
  readonly newCount: number;
  readonly newStart: number;
  readonly oldCount: number;
  readonly oldStart: number;
}

export interface UnifiedPatchFileV1 {
  readonly hunks: readonly UnifiedPatchHunkV1[];
  readonly kind: "create" | "delete" | "modify";
  readonly newPath: string | null;
  readonly oldPath: string | null;
  readonly targetPath: string;
}

export interface UnifiedPatchResultV1 {
  readonly created: readonly string[];
  readonly deleted: readonly string[];
  readonly modified: readonly string[];
  readonly summary: string;
}

function stripDiffPrefix(raw: string): string | null {
  const trimmed = raw.trim().split("\t")[0]?.trim() ?? "";
  if (!trimmed || trimmed === "/dev/null") return null;
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) {
    return trimmed.slice(2);
  }
  return trimmed;
}

function assertSafeRelativePatchPath(relPath: string): void {
  if (!relPath || relPath.includes("\0")) {
    throw new Error(`Unsafe patch path: "${relPath}".`);
  }
  const normalized = relPath.replace(/\\/gu, "/");
  if (
    isAbsolute(normalized) ||
    /^[A-Za-z]:/u.test(normalized) ||
    normalized.startsWith("/")
  ) {
    throw new Error(`Patch path must be relative: "${relPath}".`);
  }
  const segments = normalized.split("/");
  if (
    segments.some(
      (segment) => segment === ".." || segment === "" || segment === ".git",
    )
  ) {
    throw new Error(
      `Patch path escapes workspace or touches .git: "${relPath}".`,
    );
  }
}

export function parseUnifiedPatch(
  patchText: string,
): readonly UnifiedPatchFileV1[] {
  const lines = patchText.replace(/\r\n/gu, "\n").split("\n");
  const files: UnifiedPatchFileV1[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.startsWith("--- ")) {
      i += 1;
      continue;
    }
    const oldPath = stripDiffPrefix(line.slice(4));
    i += 1;
    if (i >= lines.length || !lines[i]!.startsWith("+++ ")) {
      throw new Error(
        `Malformed unified patch: missing +++ header after "${line}".`,
      );
    }
    const newPath = stripDiffPrefix(lines[i]!.slice(4));
    i += 1;

    if (!oldPath && !newPath) {
      throw new Error(
        "Malformed unified patch: both --- and +++ are /dev/null.",
      );
    }
    const kind: UnifiedPatchFileV1["kind"] = !oldPath
      ? "create"
      : !newPath
        ? "delete"
        : "modify";
    const targetPath = (newPath ?? oldPath)!;
    if (oldPath) assertSafeRelativePatchPath(oldPath);
    if (newPath) assertSafeRelativePatchPath(newPath);
    if (oldPath && newPath && oldPath !== newPath) {
      throw new Error(
        `Renames inside unified patches are not supported without Git (${oldPath} -> ${newPath}).`,
      );
    }

    const hunks: UnifiedPatchHunkV1[] = [];
    while (i < lines.length) {
      const hunkLine = lines[i]!;
      if (hunkLine.startsWith("diff --git ") || hunkLine.startsWith("--- ")) {
        break;
      }
      if (!hunkLine.startsWith("@@ ")) {
        i += 1;
        continue;
      }
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(
        hunkLine,
      );
      if (!match) {
        throw new Error(`Malformed hunk header: "${hunkLine}".`);
      }
      const oldStart = Number.parseInt(match[1]!, 10);
      const oldCount =
        match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      const newStart = Number.parseInt(match[3]!, 10);
      const newCount =
        match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
      i += 1;
      const hunkLines: string[] = [];
      let oldSeen = 0;
      let newSeen = 0;
      while (i < lines.length && (oldSeen < oldCount || newSeen < newCount)) {
        const entry = lines[i]!;
        if (entry === "\\ No newline at end of file") {
          i += 1;
          continue;
        }
        const prefix = entry[0];
        if (prefix === " ") {
          oldSeen += 1;
          newSeen += 1;
          hunkLines.push(entry);
        } else if (prefix === "-") {
          oldSeen += 1;
          hunkLines.push(entry);
        } else if (prefix === "+") {
          newSeen += 1;
          hunkLines.push(entry);
        } else if (
          entry === "" &&
          oldSeen === oldCount - 1 &&
          newSeen === newCount - 1
        ) {
          oldSeen += 1;
          newSeen += 1;
          hunkLines.push(" ");
        } else {
          break;
        }
        i += 1;
      }
      if (i < lines.length && lines[i] === "\\ No newline at end of file") {
        i += 1;
      }
      hunks.push({ lines: hunkLines, newCount, newStart, oldCount, oldStart });
    }

    if (hunks.length === 0) {
      throw new Error(`Unified patch for "${targetPath}" contained no hunks.`);
    }
    files.push({ hunks, kind, newPath, oldPath, targetPath });
  }

  if (files.length === 0) {
    throw new Error("Unified patch contained no file headers (--- / +++).");
  }
  return files;
}

function isInsideCanonicalRoot(rootReal: string, candidate: string): boolean {
  const rel = relative(rootReal, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function resolveContainedTarget(
  rootReal: string,
  relPath: string,
  allowMissing: boolean,
): Promise<string> {
  assertSafeRelativePatchPath(relPath);
  const normalizedRel = relPath.replace(/\\/gu, "/");
  const abs = resolve(rootReal, normalizedRel);
  if (!isInsideCanonicalRoot(rootReal, abs)) {
    throw new Error(`Patch path escapes workspace: "${relPath}".`);
  }
  // Verify every existing ancestor directory is inside rootReal (blocks symlinked parent dirs).
  const segments = normalizedRel.split("/");
  let cursor = rootReal;
  for (let idx = 0; idx < segments.length; idx += 1) {
    cursor = resolve(cursor, segments[idx]!);
    try {
      const st = await lstat(cursor);
      if (st.isSymbolicLink()) {
        throw new Error(
          `Refused to apply patch through symbolic link: "${relPath}".`,
        );
      }
      const realCursor = await realpath(cursor);
      if (!isInsideCanonicalRoot(rootReal, realCursor)) {
        throw new Error(
          `Patch path escapes workspace via symlink: "${relPath}".`,
        );
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        if (allowMissing) return abs;
        throw new Error(`Target file does not exist: "${relPath}".`, {
          cause: error,
        });
      }
      throw error;
    }
  }
  return abs;
}

function applyHunksToLines(
  filePath: string,
  sourceLines: readonly string[],
  hunks: readonly UnifiedPatchHunkV1[],
): string[] {
  const output: string[] = [];
  let cursor = 0;

  for (const [hunkIdx, hunk] of hunks.entries()) {
    const expected = hunk.lines
      .filter((entry) => entry[0] === " " || entry[0] === "-")
      .map((entry) => entry.slice(1));
    const preferredStart = Math.max(0, hunk.oldStart - 1);
    let matchStart = -1;

    if (
      preferredStart >= cursor &&
      preferredStart + expected.length <= sourceLines.length &&
      expected.every(
        (line, offset) => sourceLines[preferredStart + offset] === line,
      )
    ) {
      matchStart = preferredStart;
    } else {
      // Bounded nearby search (±20 lines) to tolerate minor line drift without forcing wrong hunks.
      const searchFrom = Math.max(cursor, preferredStart - 20);
      const searchTo = Math.min(
        sourceLines.length - expected.length,
        preferredStart + 20,
      );
      const candidates: number[] = [];
      for (let pos = searchFrom; pos <= searchTo; pos += 1) {
        if (
          expected.every((line, offset) => sourceLines[pos + offset] === line)
        ) {
          candidates.push(pos);
        }
      }
      if (candidates.length === 1) {
        matchStart = candidates[0]!;
      } else if (candidates.length > 1) {
        throw new Error(
          `Hunk #${hunkIdx + 1} in "${filePath}" matched multiple locations.`,
        );
      }
    }

    if (matchStart < 0) {
      throw new Error(
        `Hunk #${hunkIdx + 1} in "${filePath}" (line ${hunk.oldStart}) did not match the current file content.`,
      );
    }

    for (let i = cursor; i < matchStart; i += 1) {
      output.push(sourceLines[i]!);
    }
    let oldOffset = 0;
    for (const entry of hunk.lines) {
      if (entry[0] === " ") {
        output.push(sourceLines[matchStart + oldOffset]!);
        oldOffset += 1;
      } else if (entry[0] === "-") {
        oldOffset += 1;
      } else if (entry[0] === "+") {
        output.push(entry.slice(1));
      }
    }
    cursor = matchStart + oldOffset;
  }

  for (let i = cursor; i < sourceLines.length; i += 1) {
    output.push(sourceLines[i]!);
  }
  return output;
}

type PlannedWrite =
  | {
      readonly absPath: string;
      readonly content: string;
      readonly kind: "write";
      readonly relPath: string;
    }
  | {
      readonly absPath: string;
      readonly kind: "delete";
      readonly relPath: string;
    };

/**
 * Validates and applies a unified diff to a direct non-Git folder atomically
 * (two-phase: verify all hunks in memory before mutating any file on disk).
 */
export async function applyUnifiedPatchToDirectory(
  hostRoot: string,
  patchText: string,
): Promise<UnifiedPatchResultV1> {
  const rootReal = await realpath(hostRoot);
  const parsed = parseUnifiedPatch(patchText);
  const plan: PlannedWrite[] = [];
  const created: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];

  for (const file of parsed) {
    if (file.kind === "create") {
      const absPath = await resolveContainedTarget(
        rootReal,
        file.targetPath,
        true,
      );
      let alreadyExists = false;
      try {
        await lstat(absPath);
        alreadyExists = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (alreadyExists) {
        throw new Error(
          `Patch tried to create "${file.targetPath}", but the file already exists.`,
        );
      }
      const addedLines = file.hunks.flatMap((hunk) =>
        hunk.lines
          .filter((line) => line[0] === "+")
          .map((line) => line.slice(1)),
      );
      const content = addedLines.length > 0 ? `${addedLines.join("\n")}\n` : "";
      plan.push({ absPath, content, kind: "write", relPath: file.targetPath });
      created.push(file.targetPath);
      continue;
    }

    const absPath = await resolveContainedTarget(
      rootReal,
      file.targetPath,
      false,
    );
    const raw = await readFile(absPath, "utf8");
    const hasBom = raw.startsWith("\uFEFF");
    const withoutBom = hasBom ? raw.slice(1) : raw;
    const usesCrlf = withoutBom.includes("\r\n");
    const hadTrailingNewline = withoutBom.endsWith("\n");
    const normalized = withoutBom.replace(/\r\n/gu, "\n");
    const rawLines = normalized.split("\n");
    if (hadTrailingNewline) rawLines.pop();

    const nextLines = applyHunksToLines(file.targetPath, rawLines, file.hunks);
    if (file.kind === "delete") {
      if (nextLines.length > 0) {
        throw new Error(
          `Patch tried to delete "${file.targetPath}", but unmatched lines remain.`,
        );
      }
      plan.push({ absPath, kind: "delete", relPath: file.targetPath });
      deleted.push(file.targetPath);
      continue;
    }

    const joined = nextLines.join("\n");
    const withNewline =
      hadTrailingNewline && nextLines.length > 0 ? `${joined}\n` : joined;
    const withEol = usesCrlf
      ? withNewline.replace(/\n/gu, "\r\n")
      : withNewline;
    const content = hasBom ? `\uFEFF${withEol}` : withEol;
    plan.push({ absPath, content, kind: "write", relPath: file.targetPath });
    modified.push(file.targetPath);
  }

  // Phase 2: commit all validated changes.
  for (const op of plan) {
    if (op.kind === "delete") {
      await unlink(op.absPath);
    } else {
      await mkdir(dirname(op.absPath), { recursive: true });
      await writeFile(op.absPath, op.content, "utf8");
    }
  }

  const parts: string[] = [];
  if (created.length > 0) parts.push(`created ${created.join(", ")}`);
  if (modified.length > 0) parts.push(`updated ${modified.join(", ")}`);
  if (deleted.length > 0) parts.push(`deleted ${deleted.join(", ")}`);
  return {
    created,
    deleted,
    modified,
    summary: `Patch applied (${parts.join("; ")}).`,
  };
}
