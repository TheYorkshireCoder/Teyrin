import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  WslCodeSandbox,
  type CodeSandboxV1,
  type SandboxResultV1,
} from "../src/main/code-sandbox.js";
import {
  assertRelativePath,
  assertWorkspaceScope,
  CodeWorkspaceError,
  CodeWorkspaces,
  detectNestedGitRepos,
  parseCodeWorkspaces,
  type CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import { HostGit } from "../src/main/host-git.js";

const BASE = "a".repeat(40);
const CP1 = "b".repeat(40);
const HEAD1 = "c".repeat(40);

function sandboxAvailable(): boolean {
  if (process.platform !== "win32") return false;
  const probe = spawnSync(
    "wsl.exe",
    ["-d", "Ubuntu-24.04", "-u", "root", "--exec", "/bin/true"],
    { timeout: 60_000, windowsHide: true },
  );
  const git = spawnSync("git", ["--version"], { windowsHide: true });
  return probe.status === 0 && git.status === 0;
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: "owner@example.com",
      GIT_AUTHOR_NAME: "Owner",
      GIT_COMMITTER_EMAIL: "owner@example.com",
      GIT_COMMITTER_NAME: "Owner",
    },
    windowsHide: true,
  });
  assert.equal(
    result.status,
    0,
    `git ${args.join(" ")} failed: ${result.stderr || result.stdout}`,
  );
  return result.stdout;
}

function fakeSandbox(
  handler: (script: string, input?: Buffer) => Partial<SandboxResultV1>,
) {
  const runs: { input?: Buffer; script: string }[] = [];
  const sandbox: CodeSandboxV1 = {
    importFolder: async () => undefined,
    removeWorkspace: async () => undefined,
    async run(_id, script, options = {}): Promise<SandboxResultV1> {
      runs.push({
        ...(options.input ? { input: options.input } : {}),
        script,
      });
      return {
        exitCode: 0,
        output: "",
        timedOut: false,
        truncated: false,
        ...handler(script, options.input),
      };
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };
  return { runs, sandbox };
}

test("parseCodeWorkspaces preserves legacy records and validates Phase 5 extended fields", () => {
  const legacy: Record<string, unknown> = {
    baseCommit: BASE,
    checkpoints: [{ at: "2026-10-01T00:00:00Z", commit: CP1, label: "Old" }],
    createdAt: "2026-10-01T00:00:00Z",
    id: "ws_0123456789ab",
    name: "legacy-folder",
    source: { kind: "folder", label: "legacy-folder" },
  };
  const worktreeRecord: Record<string, unknown> = {
    allowedBranches: ["teyrin/*", "fix/bug-1", "../bad"],
    baseBranch: "main",
    baseCommit: BASE,
    baseHeadCommit: HEAD1,
    checkpoints: [
      {
        actor: { id: "agent_1", kind: "agent", label: "Coder" },
        at: "2026-10-02T00:00:00Z",
        commit: CP1,
        headBranch: "teyrin/demo",
        headCommit: HEAD1,
        label: "Edit",
      },
    ],
    createdAt: "2026-10-02T00:00:00Z",
    id: "ws_abcdef012345",
    lastExportedCommit: CP1,
    mode: "worktree",
    name: "demo",
    pinnedRemoteUrl: "https://github.com/owner/demo.git",
    projectId: "proj_shared_1",
    source: {
      branch: "teyrin/demo",
      hostRepoPath: "C:\\repos\\demo",
      kind: "worktree",
      label: "demo",
      worktreePath: "C:\\repos\\demo\\.teyrin-worktrees\\ws_abcdef012345",
    },
  };
  const folderWithHost: Record<string, unknown> = {
    baseCommit: BASE,
    checkpoints: [],
    createdAt: "2026-10-03T00:00:00Z",
    id: "ws_111122223333",
    mode: "sandbox",
    name: "app",
    source: { hostPath: "C:\\work\\app", kind: "folder", label: "app" },
  };
  const invalidWorktree: Record<string, unknown> = {
    ...worktreeRecord,
    id: "ws_999988887777",
    source: {
      branch: "-bad",
      hostRepoPath: "C:\\repos\\demo",
      kind: "worktree",
      label: "demo",
      worktreePath: "C:\\repos\\demo\\.teyrin-worktrees\\ws_999988887777",
    },
  };

  const parsed = parseCodeWorkspaces([
    legacy,
    worktreeRecord,
    folderWithHost,
    invalidWorktree,
  ]);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0]!.source.kind, "folder");
  assert.equal(parsed[1]!.mode, "worktree");
  assert.equal(parsed[1]!.baseHeadCommit, HEAD1);
  assert.equal(parsed[1]!.lastExportedCommit, CP1);
  assert.equal(parsed[1]!.pinnedRemoteUrl, "https://github.com/owner/demo.git");
  assert.equal(parsed[1]!.projectId, "proj_shared_1");
  assert.deepEqual(parsed[1]!.allowedBranches, ["teyrin/*", "fix/bug-1"]);
  assert.deepEqual(parsed[1]!.checkpoints[0]!.actor, {
    id: "agent_1",
    kind: "agent",
    label: "Coder",
  });
  assert.equal(parsed[1]!.checkpoints[0]!.headBranch, "teyrin/demo");
  assert.equal(parsed[1]!.checkpoints[0]!.headCommit, HEAD1);
  assert.equal(
    parsed[2]!.source.kind === "folder" ? parsed[2]!.source.hostPath : "",
    "C:\\work\\app",
  );
});

test("assertWorkspaceScope enforces projectId and allowedBranches boundaries", () => {
  const scoped: CodeWorkspaceV1 = {
    allowedBranches: ["teyrin/*", "release/1.0"],
    baseCommit: BASE,
    checkpoints: [],
    createdAt: "2026-10-01T00:00:00Z",
    id: "ws_0123456789ab",
    name: "shared-repo",
    projectId: "proj_alpha",
    source: { kind: "clone", url: "https://gitlab.com/team/repo.git" },
  };

  assert.doesNotThrow(() =>
    assertWorkspaceScope(scoped, {
      branch: "teyrin/fix-1",
      projectId: "proj_alpha",
    }),
  );
  assert.doesNotThrow(() =>
    assertWorkspaceScope(scoped, { branch: "release/1.0" }),
  );
  assert.throws(
    () => assertWorkspaceScope(scoped, { projectId: "proj_beta" }),
    CodeWorkspaceError,
  );
  assert.throws(
    () => assertWorkspaceScope(scoped, { branch: "main" }),
    CodeWorkspaceError,
  );

  // An unscoped personal workspace rejects cross-project scoped access.
  const personal: CodeWorkspaceV1 = {
    baseCommit: BASE,
    checkpoints: [],
    createdAt: "2026-10-01T00:00:00Z",
    id: "ws_0123456789cd",
    name: "personal",
    source: { kind: "folder", label: "personal" },
  };
  assert.throws(
    () => assertWorkspaceScope(personal, { projectId: "proj_alpha" }),
    CodeWorkspaceError,
  );
});

test("CodeWorkspaces validates git paths, arbitrary HTTPS pushes, scope on checkout/commit/push, and fetch/pull", async () => {
  const workspace: CodeWorkspaceV1 = {
    allowedBranches: ["teyrin/*"],
    baseBranch: "main",
    baseCommit: BASE,
    checkpoints: [],
    createdAt: "2026-10-01T00:00:00Z",
    id: "ws_0123456789ab",
    name: "gitlab/repo",
    source: { kind: "clone", url: "https://gitlab.com/team/repo.git" },
  };
  const { runs, sandbox } = fakeSandbox((script) => {
    if (script.startsWith("git remote get-url"))
      return { output: "https://gitlab.com/team/repo.git\n" };
    if (script.includes("git bundle create"))
      return {
        output: `${BASE}\n${Buffer.from("bundle-bytes").toString("base64")}`,
      };
    if (script.includes("git for-each-ref --format='LOCAL:"))
      return {
        output:
          "CURRENT:teyrin/work\nLOCAL:main\nLOCAL:teyrin/work\nREMOTE:origin/HEAD|refs/remotes/origin/main\nREMOTE:origin/main|\n",
      };
    if (script.includes("git symbolic-ref --short HEAD"))
      return { output: "teyrin/work\n" };
    if (script.includes("git log -n"))
      return {
        output: `${HEAD1}\x1fAlice\x1f2026-10-01T12:00:00Z\x1fFix bug\n`,
      };
    return {};
  });

  let saved: readonly CodeWorkspaceV1[] = [workspace];
  const pushCalls: { url: string; token?: string }[] = [];
  const fetchCalls: { url: string; token?: string; branch?: string }[] = [];
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => saved, save: (next) => (saved = next) },
    {
      cloneBare: async () => {
        throw new Error("unused");
      },
      fetchBundle: async (input) => {
        fetchCalls.push({
          ...(input.branch ? { branch: input.branch } : {}),
          ...(input.token ? { token: input.token } : {}),
          url: input.remote.url,
        });
        return {
          bundle: Buffer.from("fetched-bundle"),
          refs: [{ commit: HEAD1, ref: "refs/heads/teyrin/work" }],
        };
      },
      pushBundle: async (input) => {
        pushCalls.push({
          ...(input.token ? { token: input.token } : {}),
          url: input.remote.url,
        });
        return "pushed";
      },
    },
  );

  // Refuse modifying .git paths across write, replace, deletePath, movePath.
  await assert.rejects(
    () => workspaces.write(workspace.id, ".git/config", "x", "bad"),
    /internal git metadata/u,
  );
  await assert.rejects(
    () =>
      workspaces.replace(
        workspace.id,
        ".git/HEAD",
        [{ newString: "b", oldString: "a" }],
        "bad",
      ),
    /internal git metadata/u,
  );
  await assert.rejects(
    () => workspaces.deletePath(workspace.id, ".git", "bad"),
    /internal git metadata/u,
  );
  await assert.rejects(
    () =>
      workspaces.movePath(
        workspace.id,
        "a.txt",
        ".git/hooks/pre-commit",
        "bad",
      ),
    /internal git metadata/u,
  );

  // Branch scope enforced on checkout, commit, and push.
  await assert.rejects(
    () => workspaces.checkout(workspace.id, "main"),
    /outside the allowed branches/u,
  );
  await assert.rejects(
    () => workspaces.commit(workspace.id, "msg", "main"),
    /outside the allowed branches/u,
  );
  await assert.rejects(
    () => workspaces.push(workspace.id, "main"),
    /outside the allowed branches/u,
  );

  // Allowed branch works on arbitrary HTTPS remote (GitLab), and GitHub token is NOT forwarded!
  const syntheticGitLabToken = [
    "ghu",
    "should",
    "not",
    "go",
    "to",
    "gitlab",
  ].join("_");
  await workspaces.checkout(workspace.id, "teyrin/work", { create: true });
  await workspaces.push(workspace.id, "teyrin/work", {
    token: syntheticGitLabToken,
  });
  assert.deepEqual(pushCalls, [{ url: "https://gitlab.com/team/repo.git" }]);

  // Fetch & pull on GitLab remote never pass GitHub token.
  const fetched = await workspaces.fetch(workspace.id, {
    branch: "teyrin/work",
    token: syntheticGitLabToken,
  });
  assert.equal(fetched.refs.length, 1);
  assert.deepEqual(fetchCalls, [
    { branch: "teyrin/work", url: "https://gitlab.com/team/repo.git" },
  ]);

  await workspaces.pull(workspace.id, {
    token: syntheticGitLabToken,
  });
  assert.ok(
    runs.some((run) => run.script.includes("git merge --ff-only")),
    "pull runs git merge --ff-only",
  );

  // branches & log parsing.
  const branchInfo = await workspaces.branches(workspace.id);
  assert.equal(branchInfo.current, "teyrin/work");
  assert.deepEqual(branchInfo.local, ["main", "teyrin/work"]);
  assert.deepEqual(branchInfo.remote, ["origin/main"]);

  const commits = await workspaces.log(workspace.id, { limit: 5 });
  assert.deepEqual(commits, [
    {
      author: "Alice",
      date: "2026-10-01T12:00:00Z",
      hash: HEAD1,
      subject: "Fix bug",
    },
  ]);

  // setAuthor rejects control chars and invalid emails.
  await assert.rejects(
    () => workspaces.setAuthor(workspace.id, "Bad\nName", "a@b.com"),
    /invalid/u,
  );
  await assert.rejects(
    () => workspaces.setAuthor(workspace.id, "Good", "not-an-email"),
    /invalid/u,
  );
  await workspaces.setAuthor(workspace.id, "Good Name", "good@example.com");
});

test("CodeWorkspaces end-to-end in WSL sandbox: replace, glob, grep, delete/move, hunk revert, undoTo, worktrees, host export, and git workflow", async (context) => {
  if (!sandboxAvailable()) {
    context.skip("the Teyrin WSL sandbox or git is not installed");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "teyrin-p5-ws-"));
  const hostGit = new HostGit();
  let saved: readonly CodeWorkspaceV1[] = [];
  const workspaces = new CodeWorkspaces(
    new WslCodeSandbox(),
    { load: () => saved, save: (next) => (saved = next) },
    hostGit,
  );

  try {
    // 1. Create a real host git repository with .gitignore.
    const hostRepo = join(dir, "demo-repo");
    mkdirSync(join(hostRepo, "src"), { recursive: true });
    writeFileSync(join(hostRepo, ".gitignore"), "*.log\ndist/\n", "utf8");
    const lines = Array.from(
      { length: 18 },
      (_, i) => `row_${i + 1} = ${i + 1}`,
    );
    writeFileSync(
      join(hostRepo, "src", "math.py"),
      `${lines.join("\n")}\n`,
      "utf8",
    );
    writeFileSync(join(hostRepo, "README.md"), "# Demo\nhello world\n", "utf8");
    git(hostRepo, "init", "-q", "-b", "main");
    git(hostRepo, "add", "-A");
    git(hostRepo, "commit", "-q", "-m", "Initial commit");
    git(
      hostRepo,
      "remote",
      "add",
      "origin",
      "https://github.com/owner/demo-repo.git",
    );

    // 2. Open as a sandboxed host git worktree — preserves history AND pinnedRemoteUrl!
    const wt = await workspaces.openWorktree(hostRepo, {
      mode: "sandbox",
      projectId: "proj_demo",
    });
    assert.equal(wt.mode, "worktree");
    assert.equal(wt.projectId, "proj_demo");
    assert.equal(wt.source.kind, "worktree");
    assert.equal(wt.pinnedRemoteUrl, "https://github.com/owner/demo-repo.git");
    assert.ok(existsSync(wt.source.worktreePath));
    const initialWtLog = await workspaces.log(wt.id, { limit: 5 });
    assert.equal(initialWtLog[0]!.subject, "Initial commit");

    // 3. Exact-string replace: single, multi-edit, ambiguous failure, missing failure, replaceAll.
    await assert.rejects(
      () =>
        workspaces.replace(
          wt.id,
          "src/math.py",
          [{ newString: "x", oldString: "DOES_NOT_EXIST" }],
          "miss",
        ),
      /was not found/u,
    );
    await assert.rejects(
      () =>
        workspaces.replace(
          wt.id,
          "src/math.py",
          [{ newString: "x", oldString: "row_" }],
          "ambiguous",
        ),
      /matched 18 places/u,
    );

    const replaceSummary = await workspaces.replace(
      wt.id,
      "src/math.py",
      [
        { newString: "row_2 = 200", oldString: "row_2 = 2" },
        { newString: "row_16 = 1600", oldString: "row_16 = 16" },
      ],
      "Update two rows",
      { id: "agent_coder", kind: "agent", label: "Coder" },
    );
    assert.match(replaceSummary, /2 edits/u);
    const afterReplace = workspaces.get(wt.id);
    assert.equal(afterReplace.checkpoints.at(-1)?.actor?.kind, "agent");
    assert.ok(afterReplace.checkpoints.at(-1)?.headCommit);

    // 4. parsedDiff & per-hunk revert!
    const parsed = await workspaces.parsedDiff(wt.id);
    const mathDiff = parsed.find((f) => f.displayPath === "src/math.py")!;
    assert.equal(mathDiff.hunks.length, 2);
    await workspaces.revertHunk(wt.id, "src/math.py", 1);
    const mathText = await workspaces.read(wt.id, "src/math.py");
    assert.match(mathText, /row_2 = 200/u);
    assert.match(mathText, /row_16 = 16$/mu);
    assert.doesNotMatch(mathText, /row_16 = 1600/u);

    // 5. glob, grep, deletePath, movePath, and .gitignore respect in checkpoints/diffs.
    await workspaces.write(
      wt.id,
      "nested/temp/note.txt",
      "findme_token\n",
      "Add note",
    );
    await workspaces.write(
      wt.id,
      "debug.log",
      "ignored log\n",
      "Write ignored log",
    );
    const diffText = await workspaces.diff(wt.id);
    assert.doesNotMatch(
      diffText,
      /debug\.log/u,
      ".gitignore files must not pollute diffs",
    );

    const globbed = await workspaces.glob(wt.id, "**/*.py");
    assert.deepEqual(globbed, ["src/math.py"]);

    const grepped = await workspaces.grep(wt.id, "findme_token");
    assert.match(grepped, /nested\/temp\/note\.txt:1:findme_token/u);

    await workspaces.movePath(
      wt.id,
      "nested/temp/note.txt",
      "nested/moved.txt",
      "Move note",
    );
    await workspaces.deletePath(wt.id, "nested/moved.txt", "Delete note");

    // 6. Preview & export back to host git worktree cleanly!
    const preview = await workspaces.previewExportToHost(wt.id);
    assert.equal(preview.cleanApply, true);
    assert.equal(preview.targetPath, wt.source.worktreePath);
    assert.ok(preview.files.some((f) => f.path === "src/math.py"));

    const exported = await workspaces.exportToHost(wt.id);
    assert.ok(exported.appliedFiles >= 1);
    assert.match(
      readFileSync(join(wt.source.worktreePath, "src", "math.py"), "utf8"),
      /row_2 = 200/u,
    );
    // Main repo itself stays clean!
    assert.match(
      readFileSync(join(hostRepo, "src", "math.py"), "utf8"),
      /row_2 = 2\n/u,
    );

    // 7. revertFile restores single file to baseCommit.
    await workspaces.revertFile(wt.id, "src/math.py");
    assert.equal((await workspaces.parsedDiff(wt.id)).length, 0);

    // 8. Complete git workflow + undoTo cleaning empty directories & resetting branch/HEAD!
    await workspaces.setAuthor(wt.id, "Jane Dev", "jane@example.com");
    await workspaces.checkout(wt.id, "feature/deep", { create: true });
    await workspaces.write(
      wt.id,
      "a/b/c/new.txt",
      "deep file\n",
      "Add deep file",
    );
    await workspaces.commit(wt.id, "Add deep file on feature branch");
    const logEntries = await workspaces.log(wt.id, { limit: 2 });
    assert.equal(logEntries[0]!.author, "Jane Dev");
    assert.equal(logEntries[0]!.subject, "Add deep file on feature branch");

    const branchState = await workspaces.branches(wt.id);
    assert.equal(branchState.current, "feature/deep");
    assert.ok(branchState.local.includes("feature/deep"));

    // Undo back to baseCommit: resets HEAD/branch, deletes created files AND removes empty dirs a/b/c!
    await workspaces.undoTo(wt.id, wt.baseCommit);
    const postUndoBranches = await workspaces.branches(wt.id);
    assert.equal(postUndoBranches.current, wt.source.branch);
    const checkDir = await workspaces.read(wt.id, "a");
    assert.match(checkDir, /No such file/u);

    // 9. Non-git host folder export (added, modified, deleted files).
    const plainHost = join(dir, "plain-folder");
    mkdirSync(plainHost, { recursive: true });
    writeFileSync(join(plainHost, "keep.txt"), "v1\n", "utf8");
    writeFileSync(join(plainHost, "drop.txt"), "gone\n", "utf8");
    const folderWs = await workspaces.openFolder(plainHost, {
      mode: "sandbox",
    });
    assert.equal(
      folderWs.source.kind === "folder" ? folderWs.source.hostPath : "",
      plainHost,
    );
    await workspaces.replace(
      folderWs.id,
      "keep.txt",
      [{ newString: "v2", oldString: "v1" }],
      "Update keep",
    );
    await workspaces.write(folderWs.id, "sub/added.txt", "fresh\n", "Add file");
    await workspaces.deletePath(folderWs.id, "drop.txt", "Delete drop");
    const plainPreview = await workspaces.previewExportToHost(folderWs.id);
    assert.equal(plainPreview.cleanApply, true);
    const plainExport = await workspaces.exportToHost(folderWs.id);
    assert.equal(plainExport.appliedFiles, 3);
    assert.equal(readFileSync(join(plainHost, "keep.txt"), "utf8"), "v2\n");
    assert.equal(
      readFileSync(join(plainHost, "sub", "added.txt"), "utf8"),
      "fresh\n",
    );
    assert.equal(existsSync(join(plainHost, "drop.txt")), false);

    // Cleanup worktree on remove (now defaults to true for worktree workspaces!).
    await workspaces.remove(wt.id);
    assert.equal(existsSync(wt.source.worktreePath), false);
    await workspaces.remove(folderWs.id);
  } finally {
    for (const entry of workspaces.list()) {
      await workspaces
        .remove(entry.id, { removeHostWorktree: true })
        .catch(() => undefined);
    }
    rmSync(dir, { force: true, recursive: true });
  }
});

test("CodeWorkspaces unit security & hardening: undoTo set -euo pipefail, detached HEAD, pinned remote rejection, package manager detection, and worktree remove default", async () => {
  const detachedWorkspace: CodeWorkspaceV1 = {
    baseCommit: BASE,
    checkpoints: [],
    createdAt: "2026-10-01T00:00:00Z",
    id: "ws_101010101010",
    name: "pinned-repo",
    pinnedRemoteUrl: "https://github.com/owner/trusted.git",
    source: { kind: "clone", url: "https://github.com/owner/trusted.git" },
  };
  let sandboxOrigin = "https://evil.example/hijacked.git\n";
  const { runs, sandbox } = fakeSandbox((script) => {
    if (script.startsWith("git remote get-url")) {
      return { output: sandboxOrigin };
    }
    if (script.includes("pnpm-lock.yaml")) {
      return { output: "pnpm test\n" };
    }
    return {};
  });

  let saved: readonly CodeWorkspaceV1[] = [detachedWorkspace];
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => saved, save: (next) => (saved = next) },
    {
      cloneBare: async () => {
        throw new Error("unused");
      },
      fetchBundle: async () => ({ bundle: Buffer.alloc(0), refs: [] }),
      pushBundle: async () => "pushed",
    },
  );

  // 1. Mutated sandbox origin is rejected on remote(), push(), and fetch().
  await assert.rejects(
    () => workspaces.remote(detachedWorkspace.id),
    /Sandbox remote origin was modified/u,
  );
  await assert.rejects(
    () => workspaces.push(detachedWorkspace.id, "main"),
    /Sandbox remote origin was modified/u,
  );
  await assert.rejects(
    () => workspaces.fetch(detachedWorkspace.id),
    /Sandbox remote origin was modified/u,
  );
  // Restoring matching origin succeeds and returns pinned remote.
  sandboxOrigin = "https://github.com/owner/trusted.git\n";
  const resolvedRemote = await workspaces.remote(detachedWorkspace.id);
  assert.equal(resolvedRemote?.url, "https://github.com/owner/trusted.git");

  // 2. undoTo uses `set -euo pipefail` and detaches HEAD cleanly when baseBranch is absent.
  await workspaces.undoTo(detachedWorkspace.id, BASE);
  const undoScript = runs.at(-1)!.script;
  assert.ok(
    undoScript.startsWith("set -euo pipefail\n"),
    "undoTo must start with set -euo pipefail",
  );
  assert.match(undoScript, /git checkout --detach -q -f /u);

  // 3. testCommand script checks pnpm, yarn, and bun lockfiles before npm.
  const cmd = await workspaces.testCommand(detachedWorkspace.id);
  assert.equal(cmd, "pnpm test");
  const testCmdScript = runs.at(-1)!.script;
  assert.match(testCmdScript, /pnpm-lock\.yaml/u);
  assert.match(testCmdScript, /yarn\.lock/u);
  assert.match(testCmdScript, /bun\.lockb/u);

  // 4. remove() defaults to removing host worktree and ignores cleanup errors gracefully.
  let removeWorktreeCalled = 0;
  const wtWs: CodeWorkspaceV1 = {
    baseCommit: BASE,
    checkpoints: [],
    createdAt: "2026-10-01T00:00:00Z",
    id: "ws_202020202020",
    mode: "worktree",
    name: "wt",
    source: {
      branch: "teyrin/wt",
      hostRepoPath: "C:\\repos\\wt",
      kind: "worktree",
      label: "wt",
      worktreePath: "C:\\repos\\wt\\.teyrin-worktrees\\ws_202020202020",
    },
  };
  let savedWt: readonly CodeWorkspaceV1[] = [wtWs];
  const workspacesWt = new CodeWorkspaces(
    sandbox,
    { load: () => savedWt, save: (next) => (savedWt = next) },
    {
      cloneBare: async () => {
        throw new Error("unused");
      },
      pushBundle: async () => "ok",
      removeHostWorktree: async () => {
        removeWorktreeCalled += 1;
        throw new Error("already deleted on disk");
      },
    },
  );
  await workspacesWt.remove(wtWs.id);
  assert.equal(removeWorktreeCalled, 1);
  assert.equal(savedWt.length, 0);
});

test("CodeWorkspaces fast-paths: fast git config, folded author, live onProgress, and clean diff/parsedDiff short-circuit", async () => {
  const progressPhases: string[] = [];
  const runs: string[] = [];
  const sandbox: CodeSandboxV1 = {
    async importFolder(_hostPath, _wsId, options) {
      options?.onProgress?.({
        bytesCopied: 1024,
        detail: "Copying files into sandbox (1 KB)…",
        phase: "copying",
      });
    },
    removeWorkspace: async () => undefined,
    async run(_id, script): Promise<SandboxResultV1> {
      runs.push(script);
      if (script.includes("printf 'BASE:%s")) {
        return {
          exitCode: 0,
          output: `BASE:${BASE}\nBRANCH:main\nHEAD:${BASE}\nORIGIN:\n`,
          timedOut: false,
          truncated: false,
        };
      }
      return {
        exitCode: 0,
        output: "",
        timedOut: false,
        truncated: false,
      };
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };

  let saved: readonly CodeWorkspaceV1[] = [];
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => saved, save: (next) => (saved = next) },
    {
      cloneBare: async () => {
        throw new Error("unused");
      },
      pushBundle: async () => "ok",
    },
  );

  const ws = await workspaces.openFolder("C:\\work\\fast-demo", {
    mode: "sandbox",
    onProgress: (ev) => progressPhases.push(ev.phase),
    resolveAuthor: async () => ({ email: "dev@example.com", name: "Dev" }),
  });

  assert.deepEqual(progressPhases, ["copying", "snapshotting"]);
  assert.equal(runs.length, 1, "register + author folded into 1 sandbox call");
  const registerScript = runs[0]!;
  assert.match(registerScript, /git config core\.compression 0/u);
  assert.match(registerScript, /git config core\.looseCompression 0/u);
  assert.match(registerScript, /git config core\.preloadIndex true/u);
  assert.match(registerScript, /git config gc\.auto 0/u);
  assert.match(registerScript, /git config advice\.addEmbeddedRepo false/u);
  assert.match(registerScript, /git config user\.name 'Dev'/u);
  assert.match(registerScript, /git config user\.email 'dev@example\.com'/u);
  assert.match(
    registerScript,
    /created_initial" = "1" \] \|\| \[ -z "\$\(git status --porcelain --ignore-submodules=dirty/u,
  );

  const emptyDiff = await workspaces.diff(ws.id);
  assert.equal(emptyDiff, "");
  assert.match(
    runs.at(-1)!,
    /git rev-parse HEAD 2>\/dev\/null \|\| true\)" = "[a-f0-9]{40}" \] && \[ -z "\$\(git status --porcelain --ignore-submodules=dirty/u,
  );

  const emptyParsed = await workspaces.parsedDiff(ws.id);
  assert.deepEqual(emptyParsed, []);
  assert.match(
    runs.at(-1)!,
    /git rev-parse HEAD 2>\/dev\/null \|\| true\)" = "[a-f0-9]{40}" \] && \[ -z "\$\(git status --porcelain --ignore-submodules=dirty/u,
  );
});

test("CodeWorkspaces WSL regressions: CRLF open/replace/revertHunk, dotfile glob, '=' read, renamed revertFile, 2nd exportToHost, and symlink rejection", async (context) => {
  if (!sandboxAvailable()) {
    context.skip("the Teyrin WSL sandbox or git is not installed");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "teyrin-stab-wsl-"));
  const hostGit = new HostGit();
  let saved: readonly CodeWorkspaceV1[] = [];
  const workspaces = new CodeWorkspaces(
    new WslCodeSandbox(),
    { load: () => saved, save: (next) => (saved = next) },
    hostGit,
  );

  try {
    // 1. Windows git repository whose HEAD blobs are LF (autocrlf=true simulation) while working tree has CRLF!
    const crlfRepo = join(dir, "crlf-repo");
    mkdirSync(join(crlfRepo, ".github", "workflows"), { recursive: true });
    mkdirSync(join(crlfRepo, ".devcontainer"), { recursive: true });
    git(crlfRepo, "init", "-q", "-b", "main");
    git(crlfRepo, "config", "core.autocrlf", "false");
    const crlfLines = Array.from(
      { length: 18 },
      (_, i) => `item_${i + 1} = ${i + 1}`,
    );
    // Commit LF blobs first, then overwrite working tree with CRLF (mimics Windows core.autocrlf=true checkout).
    writeFileSync(
      join(crlfRepo, "win.py"),
      `${crlfLines.join("\n")}\n`,
      "utf8",
    );
    writeFileSync(
      join(crlfRepo, ".github", "workflows", "ci.yml"),
      "name: CI\r\n",
      "utf8",
    );
    writeFileSync(
      join(crlfRepo, ".devcontainer", "devcontainer.json"),
      '{"name":"dev"}\r\n',
      "utf8",
    );
    writeFileSync(
      join(crlfRepo, "key=val.txt"),
      "alpha=1\r\nbeta=2\r\n",
      "utf8",
    );
    git(crlfRepo, "add", "-A");
    git(crlfRepo, "commit", "-q", "-m", "init lf blobs");
    writeFileSync(
      join(crlfRepo, "win.py"),
      `${crlfLines.join("\r\n")}\r\n`,
      "utf8",
    );

    const ws = await workspaces.openFolder(crlfRepo, { mode: "sandbox" });
    // Zero spurious CRLF/filemode diffs right after openFolder!
    assert.equal((await workspaces.parsedDiff(ws.id)).length, 0);

    // 2. Multi-line code.replace with LF strings on a CRLF file succeeds and preserves CRLF!
    await workspaces.replace(
      ws.id,
      "win.py",
      [
        {
          newString: "item_2 = 200\nitem_3 = 300",
          oldString: "item_2 = 2\nitem_3 = 3",
        },
        {
          newString: "item_16 = 1600",
          oldString: "item_16 = 16",
        },
      ],
      "Multi-line CRLF edit",
    );
    const eolCheck = await workspaces.sandbox.run(
      ws.id,
      `python3 -c 'data = open("win.py","rb").read(); print(b"\\r\\n" in data, b"item_2 = 200\\r\\nitem_3 = 300\\r\\n" in data)'`,
    );
    assert.equal(eolCheck.output.trim(), "True True");

    // 3. revertHunk succeeds on CRLF file and preserves CRLF!
    const diffBeforeRevert = await workspaces.parsedDiff(ws.id);
    const winEntry = diffBeforeRevert.find((f) => f.displayPath === "win.py")!;
    assert.equal(winEntry.hunks.length, 2);
    await workspaces.revertHunk(ws.id, "win.py", 1);
    const afterHunkRevert = await workspaces.sandbox.run(
      ws.id,
      `python3 -c 'data = open("win.py","rb").read(); print(b"item_2 = 200\\r\\n" in data, b"item_16 = 16\\r\\n" in data, b"item_16 = 1600" in data)'`,
    );
    assert.equal(afterHunkRevert.output.trim(), "True True False");

    // 4. code.glob matches dotfile directories (.github and .devcontainer)!
    const ghFiles = await workspaces.glob(ws.id, ".github/**/*.yml");
    assert.deepEqual(ghFiles, [".github/workflows/ci.yml"]);
    const dcFiles = await workspaces.glob(ws.id, ".devcontainer/*.json");
    assert.deepEqual(dcFiles, [".devcontainer/devcontainer.json"]);

    // 5. code.read handles filenames containing `=` cleanly without awk hanging/mis-parsing!
    const eqContent = await workspaces.read(ws.id, "key=val.txt");
    assert.match(eqContent, /alpha=1/u);
    assert.match(eqContent, /beta=2/u);

    // 6. revertFile on a renamed file deletes newPath AND restores oldPath!
    await workspaces.movePath(
      ws.id,
      "key=val.txt",
      "renamed/moved.txt",
      "Rename",
    );
    await workspaces.revertFile(ws.id, "renamed/moved.txt");
    assert.match(await workspaces.read(ws.id, "key=val.txt"), /alpha=1/u);
    assert.match(
      await workspaces.read(ws.id, "renamed/moved.txt"),
      /No such file/u,
    );

    // 7. Sequential 1st and 2nd exportToHost on a worktree apply cleanly without conflict!
    const wtRepo = join(dir, "wt-repo");
    mkdirSync(wtRepo, { recursive: true });
    writeFileSync(
      join(wtRepo, "doc.txt"),
      "line1\r\nline2\r\nline3\r\n",
      "utf8",
    );
    git(wtRepo, "init", "-q", "-b", "main");
    git(wtRepo, "config", "core.autocrlf", "false");
    git(wtRepo, "add", "-A");
    git(wtRepo, "commit", "-q", "-m", "seed");
    const wt = await workspaces.openWorktree(wtRepo, { mode: "sandbox" });
    assert.equal(git(wtRepo, "status", "--short").trim(), "");

    await workspaces.replace(
      wt.id,
      "doc.txt",
      [{ newString: "line1-first", oldString: "line1" }],
      "First edit",
    );
    const firstExport = await workspaces.exportToHost(wt.id);
    assert.equal(firstExport.appliedFiles, 1);
    assert.equal(
      (await workspaces.previewExportToHost(wt.id)).files.length,
      0,
      "nothing left to export right after 1st export",
    );

    await workspaces.replace(
      wt.id,
      "doc.txt",
      [{ newString: "line3-second", oldString: "line3" }],
      "Second edit",
    );
    const secondPreview = await workspaces.previewExportToHost(wt.id);
    assert.equal(secondPreview.cleanApply, true);
    const secondExport = await workspaces.exportToHost(wt.id);
    assert.equal(secondExport.appliedFiles, 1);
    assert.equal(
      readFileSync(
        join(
          wt.source.kind === "worktree" ? wt.source.worktreePath : "",
          "doc.txt",
        ),
        "utf8",
      ),
      "line1-first\r\nline2\r\nline3-second\r\n",
    );

    // 8. Non-git folder export prunes empty dirs on delete and rejects symlinks inside WSL!
    const plainDir = join(dir, "plain-sec");
    mkdirSync(join(plainDir, "deep", "nest"), { recursive: true });
    writeFileSync(join(plainDir, "deep", "nest", "temp.txt"), "bye\n", "utf8");
    const plainWs = await workspaces.openFolder(plainDir, { mode: "sandbox" });
    await workspaces.deletePath(
      plainWs.id,
      "deep/nest/temp.txt",
      "Delete nested",
    );
    await workspaces.exportToHost(plainWs.id);
    assert.equal(
      existsSync(join(plainDir, "deep")),
      false,
      "empty dirs pruned",
    );

    // Creating a symlink inside WSL must be rejected on non-git exportToHost AND sandbox file tools!
    await workspaces.sandbox.run(plainWs.id, "ln -s /etc/passwd leak.txt");
    await workspaces.sandbox.run(plainWs.id, "ln -s /tmp escape_dir");
    await workspaces.sandbox.run(plainWs.id, "ln -s .git/config git_leak.txt");
    await assert.rejects(
      () => workspaces.read(plainWs.id, "leak.txt"),
      /symlink|escaping|workspace/iu,
    );
    await assert.rejects(
      () => workspaces.read(plainWs.id, "git_leak.txt"),
      /git metadata|symlink/iu,
    );
    await assert.rejects(
      () => workspaces.write(plainWs.id, "leak.txt", "overwrite", "bad"),
      /symlink/iu,
    );
    await assert.rejects(
      () =>
        workspaces.replace(
          plainWs.id,
          "leak.txt",
          [{ newString: "x", oldString: "root" }],
          "bad",
        ),
      /symlink/iu,
    );
    await assert.rejects(
      () => workspaces.deletePath(plainWs.id, "escape_dir/", "bad"),
      /symlink/iu,
    );
    await assert.rejects(
      () =>
        workspaces.movePath(plainWs.id, "leak.txt", "moved_leak.txt", "bad"),
      /symlink/iu,
    );
    await assert.rejects(
      () => workspaces.glob(plainWs.id, "**/*", { path: "escape_dir" }),
      /outside workspace|Glob failed/iu,
    );
    await assert.rejects(
      () => workspaces.search(plainWs.id, "root", "escape_dir"),
      /symlink|escaping|workspace/iu,
    );
    await assert.rejects(
      () => workspaces.grep(plainWs.id, "root", { path: "escape_dir" }),
      /symlink|escaping|workspace/iu,
    );
    await workspaces.sandbox.run(plainWs.id, "rm -f escape_dir git_leak.txt");
    await assert.rejects(
      () => workspaces.exportToHost(plainWs.id),
      /Refusing to export symlink/u,
    );
    assert.equal(existsSync(join(plainDir, "leak.txt")), false);

    await workspaces.remove(ws.id);
    await workspaces.remove(wt.id);
    await workspaces.remove(plainWs.id);
  } finally {
    for (const entry of workspaces.list()) {
      await workspaces
        .remove(entry.id, { removeHostWorktree: true })
        .catch(() => undefined);
    }
    rmSync(dir, { force: true, recursive: true });
  }
});

test("CodeWorkspaces remoteStatus handles up_to_date, behind, ahead, diverged, local_only, no_remote, and unreachable", async () => {
  const SHA_LOCAL = "1".repeat(40);
  const SHA_REMOTE = "2".repeat(40);
  const SHA_MAIN = "3".repeat(40);
  const ws: CodeWorkspaceV1 = {
    baseBranch: "main",
    baseCommit: SHA_LOCAL,
    checkpoints: [],
    createdAt: "2026-11-27T00:00:00Z",
    id: "ws_1234567890ab",
    name: "owner/LensPilot",
    pinnedRemoteUrl: "https://github.com/owner/LensPilot.git",
    source: { kind: "clone", url: "https://github.com/owner/LensPilot.git" },
  };
  let saved: readonly CodeWorkspaceV1[] = [ws];
  let currentBranch = "main";
  const headSha = SHA_LOCAL;
  let originUrl = "https://github.com/owner/LensPilot.git";
  let compareOutput = "";
  let lsRemoteImpl: () => Promise<{
    defaultBranch?: string;
    heads: Record<string, string>;
  }> = async () => ({
    defaultBranch: "main",
    heads: { main: SHA_LOCAL },
  });

  const { sandbox } = fakeSandbox((script) => {
    if (script.includes("printf 'BRANCH:%s")) {
      return {
        output: `BRANCH:${currentBranch}\nHEAD:${headSha}\nORIGIN_HEAD:origin/main\n`,
      };
    }
    if (script.startsWith("git remote get-url")) {
      return { output: originUrl ? `${originUrl}\n` : "" };
    }
    if (
      script.includes("REMOTE_KNOWN") ||
      script.includes("DEF_BEHIND") ||
      script.includes("LOCAL_DEF")
    ) {
      return { output: compareOutput };
    }
    return {};
  });

  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => saved, save: (next) => (saved = next) },
    {
      cloneBare: async () => {
        throw new Error("unused");
      },
      lsRemote: () => lsRemoteImpl(),
      pushBundle: async () => "ok",
    },
    () => new Date("2026-11-27T12:00:00.000Z"),
  );

  // 1. up_to_date
  const upToDate = await workspaces.remoteStatus(ws.id);
  assert.equal(upToDate.status, "up_to_date");
  assert.equal(upToDate.currentBranch, "main");
  assert.equal(upToDate.defaultBranch, "main");
  assert.equal(upToDate.behindCount, 0);
  assert.equal(upToDate.aheadCount, 0);
  assert.match(upToDate.summary, /Up to date/u);

  // 2. behind (exact count when commit is in local history)
  lsRemoteImpl = async () => ({
    defaultBranch: "main",
    heads: { main: SHA_REMOTE },
  });
  compareOutput = "REMOTE_KNOWN:1\nBRANCH_COUNTS:2\t0\n";
  const behindExact = await workspaces.remoteStatus(ws.id);
  assert.equal(behindExact.status, "behind");
  assert.equal(behindExact.behindCount, 2);
  assert.equal(behindExact.summary, "Behind origin/main by 2 commits");

  // 3. behind (remote commit not fetched into local history yet)
  compareOutput = "REMOTE_KNOWN:0\nTRACK_COUNTS:0\t0\n";
  const behindUnfetched = await workspaces.remoteStatus(ws.id);
  assert.equal(behindUnfetched.status, "behind");
  assert.match(behindUnfetched.summary, /Behind origin\/main/u);

  // 4. ahead
  compareOutput = "REMOTE_KNOWN:1\nBRANCH_COUNTS:0\t3\n";
  const ahead = await workspaces.remoteStatus(ws.id);
  assert.equal(ahead.status, "ahead");
  assert.equal(ahead.aheadCount, 3);
  assert.equal(ahead.summary, "Ahead of origin/main by 3 commits");

  // 5. diverged
  compareOutput = "REMOTE_KNOWN:1\nBRANCH_COUNTS:1\t2\n";
  const diverged = await workspaces.remoteStatus(ws.id);
  assert.equal(diverged.status, "diverged");
  assert.equal(diverged.behindCount, 1);
  assert.equal(diverged.aheadCount, 2);
  assert.match(diverged.summary, /Diverged/u);

  // 6. local_only with main up to date
  currentBranch = "feat/persistent-memory-v2-conversations";
  lsRemoteImpl = async () => ({
    defaultBranch: "main",
    heads: { main: SHA_MAIN },
  });
  compareOutput = `LOCAL_DEF:${SHA_MAIN}\nDEF_BEHIND:0\n`;
  const localClean = await workspaces.remoteStatus(ws.id);
  assert.equal(localClean.status, "local_only");
  assert.equal(localClean.currentBranch, currentBranch);
  assert.equal(localClean.defaultBranch, "main");
  assert.equal(localClean.defaultBehindCount, undefined);
  assert.equal(
    localClean.summary,
    "Local branch (not on GitHub yet); main is up to date",
  );

  // 7. local_only with main behind by 2 commits
  compareOutput = `LOCAL_DEF:${SHA_LOCAL}\nDEF_BEHIND:2\n`;
  const localStaleDefault = await workspaces.remoteStatus(ws.id);
  assert.equal(localStaleDefault.status, "local_only");
  assert.equal(localStaleDefault.defaultBehindCount, 2);
  assert.equal(
    localStaleDefault.summary,
    "Local branch (not on GitHub yet); main is behind by 2 commits",
  );

  // 8. unreachable (offline/network error never throws)
  lsRemoteImpl = async () => {
    throw new Error("Could not resolve host: github.com");
  };
  const unreachable = await workspaces.remoteStatus(ws.id);
  assert.equal(unreachable.status, "unreachable");
  assert.equal(unreachable.summary, "Could not reach remote right now.");

  // 9. no_remote
  const noRemoteWs: CodeWorkspaceV1 = {
    baseCommit: SHA_LOCAL,
    checkpoints: [],
    createdAt: "2026-11-27T00:00:00Z",
    id: "ws_999999999999",
    name: "plain",
    source: { kind: "folder", label: "plain" },
  };
  saved = [noRemoteWs];
  originUrl = "";
  const noRemote = await workspaces.remoteStatus(noRemoteWs.id);
  assert.equal(noRemote.status, "no_remote");
});

test("CodeWorkspaces openWorktree preserves git history and pinnedRemoteUrl via cloneLocalBare", async () => {
  const imports: { exact?: boolean; hostPath: string; into?: string }[] = [];
  const runs: string[] = [];
  let bareDisposed = false;
  const sandbox: CodeSandboxV1 = {
    async importFolder(hostPath, _wsId, options) {
      imports.push({
        ...(options?.exact !== undefined ? { exact: options.exact } : {}),
        hostPath,
        ...(options?.into ? { into: options.into } : {}),
      });
    },
    removeWorkspace: async () => undefined,
    async run(_id, script): Promise<SandboxResultV1> {
      runs.push(script);
      if (script.includes("printf 'BASE:%s")) {
        return {
          exitCode: 0,
          output: `BASE:${BASE}\nBRANCH:teyrin/feature\nHEAD:${BASE}\nORIGIN:https://github.com/owner/repo.git\n`,
          timedOut: false,
          truncated: false,
        };
      }
      return { exitCode: 0, output: "", timedOut: false, truncated: false };
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };
  let saved: readonly CodeWorkspaceV1[] = [];
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => saved, save: (next) => (saved = next) },
    {
      cloneBare: async () => {
        throw new Error("unused");
      },
      cloneLocalBare: async (_repo, opts) => ({
        dispose: async () => {
          bareDisposed = true;
        },
        originUrl: "git@github.com:owner/repo.git",
        path: `C:\\tmp\\bare-${opts.headBranch}`,
      }),
      createHostWorktree: async (_repo, wtPath, branch) => ({
        baseCommit: BASE,
        branch,
        worktreePath: wtPath,
      }),
      pushBundle: async () => "ok",
    },
  );

  const created = await workspaces.openWorktree("C:\\repos\\repo", {
    branch: "teyrin/feature",
    mode: "sandbox",
  });
  assert.equal(bareDisposed, true);
  assert.equal(created.mode, "worktree");
  assert.equal(created.pinnedRemoteUrl, "https://github.com/owner/repo.git");
  assert.equal(imports.length, 1);
  assert.equal(imports[0]!.exact, true);
  assert.equal(imports[0]!.into, ".git");
  assert.ok(
    runs.some(
      (s) =>
        s.includes("git config --bool core.bare false") &&
        s.includes(
          "git config remote.origin.url 'https://github.com/owner/repo.git'",
        ) &&
        s.includes("git checkout -q -f 'teyrin/feature'"),
    ),
  );
});

test("detectNestedGitRepos and parseCodeWorkspaces detect and persist nested repos safely", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-nested-git-"));
  try {
    // Non-git parent folder with depth-1, depth-2, excluded, and depth-3 repos.
    mkdirSync(join(dir, "LensPilot", ".git"), { recursive: true });
    mkdirSync(join(dir, "clients", "mobile", ".git"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "pkg", ".git"), { recursive: true });
    mkdirSync(join(dir, "a", "b", "too-deep", ".git"), { recursive: true });

    const detected = await detectNestedGitRepos(dir);
    assert.deepEqual(detected, ["clients/mobile", "LensPilot"]);

    // Folder with a root `.git` returns empty.
    mkdirSync(join(dir, ".git"), { recursive: true });
    assert.deepEqual(await detectNestedGitRepos(dir), []);

    // parseCodeWorkspaces validates and caps nestedGitRepos.
    const parsed = parseCodeWorkspaces([
      {
        baseCommit: BASE,
        checkpoints: [],
        createdAt: "2026-11-27T00:00:00Z",
        id: "ws_121212121212",
        name: "patch",
        nestedGitRepos: ["LensPilot", "../escape", "/abs", "clients/mobile"],
        source: { hostPath: dir, kind: "folder", label: "patch" },
      },
    ]);
    assert.deepEqual(parsed[0]!.nestedGitRepos, [
      "LensPilot",
      "clients/mobile",
    ]);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("CodeWorkspaces readProjectRuleFiles parses sandbox rule JSON safely", async () => {
  const ws: CodeWorkspaceV1 = {
    baseCommit: BASE,
    checkpoints: [],
    createdAt: "2026-11-27T00:00:00Z",
    id: "ws_343434343434",
    name: "owner/cloned",
    source: { kind: "clone", url: "https://github.com/owner/cloned.git" },
  };
  const { sandbox } = fakeSandbox(() => ({
    output: JSON.stringify({
      rules: [
        {
          bytes: 18,
          content: "Follow strict TS.",
          relativePath: "AGENTS.md",
          truncated: false,
        },
      ],
    }),
  }));
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => [ws], save: () => undefined },
    {
      cloneBare: async () => {
        throw new Error("unused");
      },
      pushBundle: async () => "ok",
    },
  );
  const rules = await workspaces.readProjectRuleFiles(ws.id, [
    "AGENTS.md",
    "CLAUDE.md",
  ]);
  assert.equal(rules.length, 1);
  assert.equal(rules[0]!.relativePath, "AGENTS.md");
  assert.equal(rules[0]!.content, "Follow strict TS.");
});

test("assertRelativePath and sandbox file tools enforce strict path normalization, .git blocking, and symlink containment", async () => {
  // Normalization: strips trailing slash and repeated ./ segments.
  assert.equal(assertRelativePath("././src/./app.ts/"), "src/app.ts");
  assert.equal(assertRelativePath("dir/sub///"), "dir/sub");
  assert.equal(
    assertRelativePath("./src\\nested\\file.ts"),
    "src/nested/file.ts",
  );

  // Rejects empty, root-only, drive letters, UNC, traversal, NUL, and control chars.
  for (const bad of [
    "",
    ".",
    "./",
    "././",
    "/",
    "///",
    "C:\\Windows\\win.ini",
    "C:/Windows/win.ini",
    "./C:/secret.txt",
    "d:relative.txt",
    "\\\\server\\share\\file.txt",
    "a/../../etc/passwd",
    "bad\0file.txt",
    "bad\rfile.txt",
    "bad\nfile.txt",
    "bad\x1bfile.txt",
  ]) {
    assert.throws(
      () => assertRelativePath(bad),
      CodeWorkspaceError,
      `expected rejection for ${JSON.stringify(bad)}`,
    );
  }

  const ws: CodeWorkspaceV1 = {
    baseCommit: BASE,
    checkpoints: [],
    createdAt: "2026-12-01T00:00:00Z",
    id: "ws_454545454545",
    name: "sandbox-sec",
    source: { kind: "clone", url: "https://github.com/owner/sec.git" },
  };
  let nextExitCode = 0;
  let nextOutput = "";
  const { runs, sandbox } = fakeSandbox(() => ({
    exitCode: nextExitCode,
    output: nextOutput,
  }));
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => [ws], save: () => undefined },
    {
      cloneBare: async () => {
        throw new Error("unused");
      },
      pushBundle: async () => "ok",
    },
  );

  // .git paths are blocked on read, search, glob, and grep as well as writes.
  await assert.rejects(
    () => workspaces.read(ws.id, ".git/config"),
    /internal git metadata/iu,
  );
  await assert.rejects(
    () => workspaces.search(ws.id, "token", ".git"),
    /internal git metadata/iu,
  );
  await assert.rejects(
    () => workspaces.glob(ws.id, "**/*", { path: ".GIT" }),
    /internal git metadata/iu,
  );
  await assert.rejects(
    () => workspaces.grep(ws.id, "token", { path: "sub/.git./hooks" }),
    /internal git metadata/iu,
  );

  // Exit code 13 from sandbox path guard throws CodeWorkspaceError across read/search/grep/glob/write/replace/delete/move.
  nextExitCode = 13;
  nextOutput = 'Refusing to access symlink escaping workspace at "link".\n';
  await assert.rejects(
    () => workspaces.read(ws.id, "link"),
    /symlink escaping workspace/iu,
  );
  assert.match(runs.at(-1)!.script, /teyrin_check_path read/u);

  await assert.rejects(
    () => workspaces.search(ws.id, "secret", "link"),
    /symlink escaping workspace/iu,
  );
  assert.match(runs.at(-1)!.script, /teyrin_check_path read/u);

  await assert.rejects(
    () => workspaces.grep(ws.id, "secret", { path: "link" }),
    /symlink escaping workspace/iu,
  );
  assert.match(runs.at(-1)!.script, /teyrin_check_path read/u);

  await assert.rejects(
    () => workspaces.glob(ws.id, "**/*", { path: "link" }),
    /Glob failed/iu,
  );
  assert.match(runs.at(-1)!.script, /validate_read_path/u);

  await assert.rejects(
    () => workspaces.write(ws.id, "link/file.txt", "data", "write"),
    /The file could not be written/iu,
  );
  assert.match(runs.at(-1)!.script, /teyrin_check_path write/u);

  await assert.rejects(
    () =>
      workspaces.replace(
        ws.id,
        "link/file.txt",
        [{ newString: "b", oldString: "a" }],
        "replace",
      ),
    /symlink escaping workspace/iu,
  );
  const lastReplaceRun = runs.at(-1)!;
  assert.match(
    `${lastReplaceRun.script}\n${lastReplaceRun.input?.toString("utf8") ?? ""}`,
    /assert_safe_write_path/u,
  );

  await assert.rejects(
    () => workspaces.deletePath(ws.id, "link/", "delete"),
    /symlink escaping workspace/iu,
  );
  assert.match(runs.at(-1)!.script, /teyrin_check_path write/u);

  await assert.rejects(
    () => workspaces.movePath(ws.id, "link", "dst.txt", "move"),
    /symlink escaping workspace/iu,
  );
  assert.match(runs.at(-1)!.script, /teyrin_check_path write "\$src"/u);
  assert.match(runs.at(-1)!.script, /teyrin_check_path write "\$dst"/u);
});

test("hostReadableRoot exposes direct folders and local sandbox copies but not remote sandbox paths", () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-host-readable-"));
  const localWorkspacePath = join(root, "sandbox-copy");
  mkdirSync(localWorkspacePath, { recursive: true });
  try {
    const direct: CodeWorkspaceV1 = {
      baseCommit: BASE,
      checkpoints: [],
      createdAt: "2026-12-06T00:00:00.000Z",
      id: "ws_direct",
      mode: "direct",
      name: "owner/direct",
      source: { hostPath: root, kind: "folder", label: "direct" },
    };
    const directWorktree: CodeWorkspaceV1 = {
      baseCommit: BASE,
      checkpoints: [],
      createdAt: "2026-12-06T00:00:00.000Z",
      directHost: true,
      id: "ws_worktree",
      mode: "worktree",
      name: "owner/worktree",
      source: {
        branch: "teyrin/test",
        hostRepoPath: root,
        kind: "worktree",
        label: "worktree",
        worktreePath: join(root, "worktree"),
      },
    };
    const localSandbox: CodeWorkspaceV1 = {
      baseCommit: BASE,
      checkpoints: [],
      createdAt: "2026-12-06T00:00:00.000Z",
      id: "ws_local",
      mode: "sandbox",
      name: "owner/local",
      source: { kind: "clone", url: "https://github.com/owner/local.git" },
    };
    const remoteSandbox: CodeWorkspaceV1 = {
      ...localSandbox,
      id: "ws_remote",
      name: "owner/remote",
    };
    const { sandbox } = fakeSandbox(() => ({}));
    const workspaces = new CodeWorkspaces(
      {
        ...sandbox,
        workspacePath: (id) =>
          id === localSandbox.id
            ? localWorkspacePath
            : `/home/teyrin-code/workspaces/${id}`,
      },
      {
        load: () => [direct, directWorktree, localSandbox, remoteSandbox],
        save: () => undefined,
      },
      {
        cloneBare: async () => {
          throw new Error("unused");
        },
        pushBundle: async () => "pushed",
      },
    );

    assert.equal(workspaces.hostReadableRoot(direct.id), root);
    assert.equal(
      workspaces.hostReadableRoot(directWorktree.id),
      join(root, "worktree"),
    );
    assert.equal(
      workspaces.hostReadableRoot(localSandbox.id),
      localWorkspacePath,
    );
    assert.equal(workspaces.hostReadableRoot(remoteSandbox.id), undefined);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("a search over a path that does not exist says so, and the workspace's own name searches everything", async () => {
  const ws: CodeWorkspaceV1 = {
    baseCommit: BASE,
    checkpoints: [],
    createdAt: "2026-12-01T00:00:00Z",
    id: "ws_565656565656",
    name: "notes-cli",
    source: { kind: "clone", url: "https://github.com/owner/notes-cli.git" },
  };
  const { runs, sandbox } = fakeSandbox((script) =>
    script.includes("scope='.'") || script.includes("'--' '.'")
      ? { output: "bin/notes.mjs:1:const notes = [];" }
      : { output: "" },
  );
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => [ws], save: () => undefined },
    {
      cloneBare: async () => {
        throw new Error("unused");
      },
      pushBundle: async () => "ok",
    },
  );

  assert.match(
    await workspaces.search(ws.id, "notes", "lib"),
    /No file or folder "lib" in this workspace, so nothing was searched/u,
  );
  assert.match(runs.at(-1)!.script, /\[ -e 'lib' \]/u);
  assert.equal(
    await workspaces.search(ws.id, "notes", "notes-cli"),
    "bin/notes.mjs:1:const notes = [];",
  );
  assert.match(
    await workspaces.grep(ws.id, "notes", { path: "./notes-cli/" }),
    /bin\/notes\.mjs/u,
  );
  // A real folder with no matches still reports "No matches."
  const existing = fakeSandbox((script) =>
    script.includes("[ -e") ? { output: "present\n" } : { output: "" },
  );
  const withFolder = new CodeWorkspaces(
    existing.sandbox,
    { load: () => [ws], save: () => undefined },
    {
      cloneBare: async () => {
        throw new Error("unused");
      },
      pushBundle: async () => "ok",
    },
  );
  assert.equal(await withFolder.search(ws.id, "notes", "src"), "No matches.");
});
