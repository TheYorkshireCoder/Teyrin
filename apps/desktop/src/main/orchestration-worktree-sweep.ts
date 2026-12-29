/*
 * Removes idle orchestration worktrees (`.teyrin-worktrees/orch-*`) that hold
 * no work. Goals and work packages leave one behind when they fail, stall or
 * are declined; a merged package already removes its own.
 *
 * A worktree is removed only when all of these hold, so nothing can be lost:
 * - no goal that may still run uses it (see `protectedOrchestrationWorktrees`);
 * - it has not been touched for `minIdleMs` (default one day), which also
 *   covers a goal that is creating it right now;
 * - `git status` shows no changes, staged, unstaged or untracked;
 * - its branch has no commit that another, non-orchestration branch lacks;
 * - git does not report it as locked.
 * Its `orch-*` branch is deleted with it.
 */
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type * as TaskRuntimeModule from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};
import { canonicalForCompare, normalizeGitPathForCompare } from "./host-git.js";
import type { HostGit } from "./host-git.js";

export const ORCHESTRATION_WORKTREE_MIN_IDLE_MS = 24 * 60 * 60 * 1000;
/** A paused, failed or stalled goal keeps its worktree for this long. */
export const STALE_GOAL_WORKTREE_MS = 14 * 24 * 60 * 60 * 1000;

const ALWAYS_PROTECTED_GOAL_STATUSES = new Set<string>([
  "planning",
  "running",
  "awaiting_merge_approval",
]);
const FINISHED_GOAL_STATUSES = new Set<string>(["completed", "cancelled"]);

export type WorktreeSweepGitV1 = Pick<
  HostGit,
  "runLocalGit" | "removeHostWorktree"
>;

export interface SweepIdleOrchestrationWorktreesInputV1 {
  readonly hostGit: WorktreeSweepGitV1;
  readonly repoPaths: readonly string[];
  readonly protectedWorktreePaths: readonly string[];
  readonly nowMs: number;
  readonly minIdleMs?: number;
}

export interface SweepIdleOrchestrationWorktreesResultV1 {
  readonly removed: readonly string[];
  readonly kept: readonly { readonly path: string; readonly reason: string }[];
}

interface ListedWorktree {
  readonly path: string;
  readonly branch?: string;
  readonly locked: boolean;
}

/** Worktrees of goals that may still run, or ran recently enough to resume. */
export function protectedOrchestrationWorktrees(
  goalRuns: readonly TaskRuntimeModule.GoalRunStateV1[],
  nowMs: number,
): string[] {
  const paths: string[] = [];
  for (const run of goalRuns) {
    if (!run.worktreePath || FINISHED_GOAL_STATUSES.has(run.status)) continue;
    const updatedMs = Date.parse(run.updatedAt);
    const recent =
      !Number.isFinite(updatedMs) || nowMs - updatedMs < STALE_GOAL_WORKTREE_MS;
    if (ALWAYS_PROTECTED_GOAL_STATUSES.has(run.status) || recent) {
      paths.push(run.worktreePath);
    }
  }
  return paths;
}

/** Repositories that may hold orchestration worktrees. */
export function orchestrationRepoCandidates(
  goalRuns: readonly TaskRuntimeModule.GoalRunStateV1[],
  extraRepoPaths: readonly (string | undefined)[],
): string[] {
  const seen = new Map<string, string>();
  const add = (path: string | undefined): void => {
    if (!path?.trim() || !isAbsolute(path)) return;
    const resolved = resolve(path);
    const key = normalizeGitPathForCompare(resolved);
    if (!seen.has(key)) seen.set(key, resolved);
  };
  for (const run of goalRuns) {
    add(run.repoPath);
    if (run.worktreePath) {
      const parent = dirname(resolve(run.worktreePath));
      if (basename(parent) === ".teyrin-worktrees") add(dirname(parent));
    }
  }
  for (const path of extraRepoPaths) add(path);
  return [...seen.values()];
}

export async function sweepIdleOrchestrationWorktrees(
  input: SweepIdleOrchestrationWorktreesInputV1,
): Promise<SweepIdleOrchestrationWorktreesResultV1> {
  const minIdleMs = input.minIdleMs ?? ORCHESTRATION_WORKTREE_MIN_IDLE_MS;
  // Goals may store a symlinked path (macOS /var, Windows 8.3 names) while git
  // lists the real one, so both sides are compared by the folder they name.
  const protectedKeys = new Set(
    input.protectedWorktreePaths.map((path) => canonicalForCompare(path)),
  );
  const removed: string[] = [];
  const kept: { path: string; reason: string }[] = [];

  for (const repoPath of input.repoPaths) {
    const repo = resolve(repoPath);
    const listed = await input.hostGit
      .runLocalGit(repo, ["worktree", "list", "--porcelain"])
      .catch(() => undefined);
    if (!listed || listed.exitCode !== 0) continue;
    const worktrees = parseWorktreeListDetailed(listed.output);
    const primary = worktrees[0];
    if (!primary) continue;
    const managedRoot = normalizeGitPathForCompare(
      join(primary.path, ".teyrin-worktrees"),
    );

    for (const worktree of worktrees.slice(1)) {
      const leaf = basename(worktree.path);
      if (
        !leaf.startsWith("orch-") ||
        normalizeGitPathForCompare(dirname(worktree.path)) !== managedRoot ||
        worktree.branch !== leaf
      ) {
        continue;
      }
      const keep = (reason: string): void => {
        kept.push({ path: worktree.path, reason });
      };
      if (worktree.locked) {
        keep("locked");
        continue;
      }
      if (protectedKeys.has(canonicalForCompare(worktree.path))) {
        keep("in use by a goal");
        continue;
      }
      const lastTouchedMs = await lastTouchedAt(worktree.path);
      if (lastTouchedMs === undefined) {
        keep("missing on disk");
        continue;
      }
      if (input.nowMs - lastTouchedMs < minIdleMs) {
        keep("recently used");
        continue;
      }
      const safeDirectories = [primary.path, worktree.path];
      const status = await input.hostGit
        .runLocalGit(
          worktree.path,
          ["status", "--porcelain=v1", "-uall", "--ignored=matching"],
          {
            safeDirectories,
          },
        )
        .catch(() => undefined);
      if (!status || status.exitCode !== 0) {
        keep("has uncommitted changes");
        continue;
      }
      const REBUILDABLE_IGNORED_SEGMENTS = new Set([
        "node_modules",
        "dist",
        "build",
        "out",
        "target",
        "coverage",
        "test-dist",
        ".next",
        ".nuxt",
        ".turbo",
        ".vite",
        ".cache",
        ".parcel-cache",
        ".svelte-kit",
        ".gradle",
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".ds_store",
        "thumbs.db",
      ]);
      const statusLines = status.output
        .split(/\r?\n/u)
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 0);
      let hasUncommitted = false;
      let hasValuableIgnored = false;
      for (const line of statusLines) {
        if (!line.startsWith("!! ")) {
          hasUncommitted = true;
          break;
        }
        const ignoredPath = line
          .slice(3)
          .trim()
          .replace(/^"|"$/gu, "")
          .replace(/\/+$/u, "");
        const segments = ignoredPath
          .split(/[/\\]/u)
          .filter(Boolean)
          .map((seg) => seg.toLowerCase());
        const isRebuildable =
          segments.length > 0 &&
          segments.some((seg) => REBUILDABLE_IGNORED_SEGMENTS.has(seg));
        if (!isRebuildable) {
          hasValuableIgnored = true;
        }
      }
      if (hasUncommitted) {
        keep("has uncommitted changes");
        continue;
      }
      if (hasValuableIgnored) {
        keep("has ignored local files");
        continue;
      }
      const unique = await input.hostGit
        .runLocalGit(
          primary.path,
          [
            "rev-list",
            "--count",
            `refs/heads/${worktree.branch}`,
            "--not",
            "--exclude=orch-*",
            "--branches",
          ],
          { safeDirectories },
        )
        .catch(() => undefined);
      if (!unique || unique.exitCode !== 0 || unique.output.trim() !== "0") {
        keep("has commits of its own");
        continue;
      }
      try {
        await input.hostGit.removeHostWorktree(primary.path, worktree.path);
      } catch {
        keep("could not be removed");
        continue;
      }
      await input.hostGit
        .runLocalGit(primary.path, ["branch", "-D", "--", worktree.branch], {
          safeDirectories: [primary.path],
        })
        .catch(() => undefined);
      removed.push(worktree.path);
    }
  }
  return { removed, kept };
}

function parseWorktreeListDetailed(output: string): ListedWorktree[] {
  const entries: ListedWorktree[] = [];
  let current: { path: string; branch?: string; locked: boolean } | undefined;
  for (const line of output.split(/\r?\n/u)) {
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = {
        path: resolve(line.slice("worktree ".length).trim()),
        locked: false,
      };
    } else if (current && line.startsWith("branch refs/heads/")) {
      current.branch = line.slice("branch refs/heads/".length).trim();
    } else if (current && (line === "locked" || line.startsWith("locked "))) {
      current.locked = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

/** Latest change time of the worktree folder and its git admin files. */
async function lastTouchedAt(
  worktreePath: string,
): Promise<number | undefined> {
  const folder = await stat(worktreePath).catch(() => undefined);
  if (!folder) return undefined;
  let latest = folder.mtimeMs;
  const dotGit = join(worktreePath, ".git");
  const pointer = await readFile(dotGit, "utf8").catch(() => "");
  const match = /^gitdir:\s*(.+)$/mu.exec(pointer);
  const adminDir = match?.[1]
    ? resolve(worktreePath, match[1].trim())
    : undefined;
  const candidates = [
    dotGit,
    ...(adminDir
      ? [
          join(adminDir, "index"),
          join(adminDir, "HEAD"),
          join(adminDir, "logs", "HEAD"),
        ]
      : []),
  ];
  for (const candidate of candidates) {
    const info = await stat(candidate).catch(() => undefined);
    if (info && info.mtimeMs > latest) latest = info.mtimeMs;
  }
  return latest;
}
