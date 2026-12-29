import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { GoalRunStateV1 } from "@teyrin/task-runtime";

import { HostGit } from "../src/main/host-git.js";
import {
  orchestrationRepoCandidates,
  protectedOrchestrationWorktrees,
  sweepIdleOrchestrationWorktrees,
} from "../src/main/orchestration-worktree-sweep.js";

const AUTHOR = { email: "sweep-test@localhost", name: "Sweep Test" } as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const GIT_TIMEOUT_MS = 120_000;

async function git(
  hostGit: HostGit,
  cwd: string,
  args: readonly string[],
  safeDirectories?: readonly string[],
): Promise<string> {
  const result = await hostGit.runLocalGit(cwd, args, {
    fallbackAuthor: AUTHOR,
    timeoutMs: GIT_TIMEOUT_MS,
    ...(safeDirectories ? { safeDirectories } : {}),
  });
  assert.equal(result.exitCode, 0, `git ${args.join(" ")}: ${result.output}`);
  return result.output;
}

test(
  "the idle worktree sweep removes only empty, unused orchestration worktrees",
  { timeout: 180_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "teyrin-sweep-"));
    // git reports real paths; macOS temp folders sit behind /var -> /private/var.
    const realRoot = realpathSync.native(root);
    const repo = join(realRoot, "repo");
    try {
      const hostGit = new HostGit();
      mkdirSync(repo);
      await git(hostGit, repo, ["init", "-b", "main"]);
      writeFileSync(join(repo, "README.md"), "fixture\n", "utf8");
      await git(hostGit, repo, ["add", "-A"]);
      await git(hostGit, repo, ["commit", "-m", "initial"]);

      const worktree = (name: string): string =>
        join(repo, ".teyrin-worktrees", name);
      for (const name of [
        "orch-empty",
        "orch-dirty",
        "orch-commit",
        "orch-protected",
      ]) {
        await git(
          hostGit,
          repo,
          ["worktree", "add", "-b", name, "--", worktree(name), "HEAD"],
          [repo, worktree(name)],
        );
      }
      // A non-orchestration worktree must never be touched.
      await git(
        hostGit,
        repo,
        [
          "worktree",
          "add",
          "-b",
          "teyrin-ws",
          "--",
          worktree("ws_0123456789ab"),
          "HEAD",
        ],
        [repo, worktree("ws_0123456789ab")],
      );
      writeFileSync(join(worktree("orch-dirty"), "notes.txt"), "wip\n", "utf8");
      writeFileSync(
        join(worktree("orch-commit"), "done.txt"),
        "done\n",
        "utf8",
      );
      await git(
        hostGit,
        worktree("orch-commit"),
        ["add", "-A"],
        [repo, worktree("orch-commit")],
      );
      await git(
        hostGit,
        worktree("orch-commit"),
        ["commit", "-m", "real work"],
        [repo, worktree("orch-commit")],
      );

      // Just created: everything is too recent to remove.
      const early = await sweepIdleOrchestrationWorktrees({
        hostGit,
        repoPaths: [repo],
        protectedWorktreePaths: [worktree("orch-protected")],
        nowMs: Date.now(),
      });
      assert.deepEqual(early.removed, []);
      assert.ok(existsSync(worktree("orch-empty")));

      const later = await sweepIdleOrchestrationWorktrees({
        hostGit,
        repoPaths: [repo],
        // The goal holds the symlinked spelling of its path: still protected.
        protectedWorktreePaths: [
          join(root, "repo", ".teyrin-worktrees", "orch-protected"),
        ],
        nowMs: Date.now() + 2 * DAY_MS,
      });
      assert.deepEqual(later.removed, [worktree("orch-empty")]);
      const reasons = Object.fromEntries(
        later.kept.map((entry) => [entry.path, entry.reason]),
      );
      assert.equal(reasons[worktree("orch-dirty")], "has uncommitted changes");
      assert.equal(reasons[worktree("orch-commit")], "has commits of its own");
      assert.equal(reasons[worktree("orch-protected")], "in use by a goal");

      assert.equal(existsSync(worktree("orch-empty")), false);
      assert.ok(existsSync(worktree("orch-dirty")));
      assert.ok(existsSync(worktree("orch-commit")));
      assert.ok(existsSync(worktree("ws_0123456789ab")));
      const branches = await git(hostGit, repo, [
        "branch",
        "--format=%(refname:short)",
      ]);
      assert.doesNotMatch(branches, /^orch-empty$/mu);
      assert.match(branches, /^orch-commit$/mu);
      assert.match(branches, /^teyrin-ws$/mu);

      // Deep review Finding 11: ignored local files (.env.local) must be kept,
      // while rebuildable ignored caches (node_modules) may be swept cleanly.
      writeFileSync(join(repo, ".gitignore"), ".env.local\nnode_modules/\n");
      await git(hostGit, repo, ["add", ".gitignore"]);
      await git(hostGit, repo, ["commit", "-m", "add gitignore"]);
      const addIgnoredWt = async (name: string) => {
        const target = worktree(name);
        await git(hostGit, repo, [
          "worktree",
          "add",
          "-b",
          name,
          target,
          "HEAD",
        ]);
        return target;
      };
      const envWt = await addIgnoredWt("orch-env-ignored");
      writeFileSync(join(envWt, ".env.local"), "SECRET_KEY=keep-me\n");
      const nmWt = await addIgnoredWt("orch-nm-ignored");
      mkdirSync(join(nmWt, "node_modules", "pkg"), { recursive: true });
      writeFileSync(
        join(nmWt, "node_modules", "pkg", "index.js"),
        "module.exports = 1;\n",
      );

      const ignoredSweep = await sweepIdleOrchestrationWorktrees({
        hostGit,
        repoPaths: [repo],
        protectedWorktreePaths: [],
        nowMs: Date.now() + 5 * DAY_MS,
      });
      assert.ok(
        ignoredSweep.removed.includes(nmWt),
        "Worktree with only node_modules should be removed",
      );
      assert.equal(existsSync(nmWt), false);
      assert.equal(
        ignoredSweep.removed.includes(envWt),
        false,
        "Worktree with ignored .env.local must NEVER be deleted",
      );
      assert.ok(existsSync(join(envWt, ".env.local")));
      const ignoredReasons = Object.fromEntries(
        ignoredSweep.kept.map((entry) => [entry.path, entry.reason]),
      );
      assert.equal(ignoredReasons[envWt], "has ignored local files");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("goal worktrees stay protected while the goal may still run", () => {
  const now = Date.parse("2026-12-03T12:00:00.000Z");
  const goal = (
    id: string,
    status: GoalRunStateV1["status"],
    ageDays: number,
  ): GoalRunStateV1 =>
    ({
      goalRunId: id,
      status,
      worktreePath: `C:/repo/.teyrin-worktrees/orch-${id}`,
      repoPath: "C:/repo",
      updatedAt: new Date(now - ageDays * DAY_MS).toISOString(),
    }) as unknown as GoalRunStateV1;
  const runs = [
    goal("running-old", "running", 60),
    goal("approval-old", "awaiting_merge_approval", 60),
    goal("failed-recent", "failed", 2),
    goal("paused-old", "paused", 30),
    goal("stalled-old", "stalled", 20),
    goal("completed", "completed", 0),
    goal("cancelled", "cancelled", 0),
  ];
  assert.deepEqual(
    protectedOrchestrationWorktrees(runs, now).map((path) =>
      path.replace(/^.*orch-/u, ""),
    ),
    ["running-old", "approval-old", "failed-recent"],
  );
  if (process.platform === "win32") {
    assert.deepEqual(
      orchestrationRepoCandidates(runs, ["c:\\repo", undefined, "relative"]),
      [join("C:/repo")],
    );
  }
});
