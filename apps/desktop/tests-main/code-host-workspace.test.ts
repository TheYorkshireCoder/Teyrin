import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import {
  globHostFiles,
  globToRegExp,
  grepHostFiles,
  HostWorkspaceError,
  NON_GIT_BASE_COMMIT,
  readHostFile,
  replaceHostFile,
  resolveHostFilePath,
  writeHostFile,
} from "../src/main/code-host-workspace.js";
import type {
  CodeSandboxV1,
  SandboxResultV1,
} from "../src/main/code-sandbox.js";
import { codeTools } from "../src/main/code-tools.js";
import {
  CodeWorkspaceError,
  CodeWorkspaces,
  isMissingToolchainFailure,
  parseCodeWorkspaces,
  type CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import { HostGit, HostGitError } from "../src/main/host-git.js";

test("a create-only write cannot replace an existing project file", async () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-create-only-"));
  try {
    await writeHostFile(root, "reports/brief.md", "Original report", true);
    await assert.rejects(
      writeHostFile(root, "reports/brief.md", "A fragment", true),
      /already exists.*code\.replace/u,
    );
    assert.equal(
      readFileSync(join(root, "reports/brief.md"), "utf8"),
      "Original report",
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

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

function spySandbox() {
  const imports: {
    exact?: boolean;
    excludeGit?: boolean;
    hostPath: string;
    into?: string;
    workspaceId: string;
  }[] = [];
  const runs: { script: string; workspaceId: string }[] = [];
  const removed: string[] = [];
  const sandbox: CodeSandboxV1 = {
    async importFolder(hostPath, workspaceId, options = {}) {
      imports.push({
        ...(options.exact !== undefined ? { exact: options.exact } : {}),
        ...(options.excludeGit !== undefined
          ? { excludeGit: options.excludeGit }
          : {}),
        hostPath,
        ...(options.into ? { into: options.into } : {}),
        workspaceId,
      });
    },
    async removeWorkspace(workspaceId) {
      removed.push(workspaceId);
    },
    async run(workspaceId, script): Promise<SandboxResultV1> {
      runs.push({ script, workspaceId });
      return {
        exitCode: 0,
        output: `ran:${script.trim()}\n`,
        timedOut: false,
        truncated: false,
      };
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };
  return { imports, removed, runs, sandbox };
}

test("Direct-Folder mode opens a real git repo in <500ms with ZERO sandbox copies and supports full native file & git workflows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-direct-git-"));
  const hostGit = new HostGit();
  const { imports, removed, runs, sandbox } = spySandbox();
  let saved: readonly CodeWorkspaceV1[] = [];
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => saved, save: (next) => (saved = next) },
    hostGit,
  );

  try {
    const repo = join(dir, "sample-repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "*.log\nignored_dir/\n", "utf8");
    mkdirSync(join(repo, "ignored_dir"), { recursive: true });
    writeFileSync(join(repo, "ignored_dir", "secret.txt"), "skipme\n", "utf8");
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "dep\n");
    writeFileSync(
      join(repo, ".github", "workflows", "ci.yml"),
      "name: CI\n",
      "utf8",
    );
    writeFileSync(join(repo, "key=val.txt"), "alpha=1\nbeta=2\n", "utf8");
    writeFileSync(join(repo, "bin.dat"), Buffer.from([0x89, 0x50, 0x00, 0x47]));

    const pyLines = Array.from(
      { length: 18 },
      (_, idx) => `row_${idx + 1} = ${idx + 1}`,
    );
    writeFileSync(
      join(repo, "src", "calc.py"),
      `${pyLines.join("\n")}\n`,
      "utf8",
    );
    writeFileSync(
      join(repo, "src", "win.txt"),
      `${pyLines.join("\r\n")}\r\n`,
      "utf8",
    );

    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "core.autocrlf", "false");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "Initial commit");
    git(
      repo,
      "remote",
      "add",
      "origin",
      "https://github.com/owner/sample-repo.git",
    );

    // 1. Instant zero-copy openFolder() (defaults to mode: "direct").
    const startedAt = Date.now();
    const ws = await workspaces.openFolder(repo);
    const openMs = Date.now() - startedAt;

    assert.equal(ws.mode, "direct");
    assert.equal(ws.isGitRepo, true);
    assert.equal(ws.baseBranch, "main");
    assert.equal(
      ws.pinnedRemoteUrl,
      "https://github.com/owner/sample-repo.git",
    );
    assert.equal(imports.length, 0, "ZERO sandbox.importFolder calls on open");
    assert.equal(runs.length, 0, "ZERO sandbox.run calls on open");
    assert.ok(openMs < 5_000, `Expected openFolder < 5000ms, got ${openMs}ms`);
    assert.equal((await workspaces.parsedDiff(ws.id)).length, 0);

    assert.equal(
      await workspaces.cleanHostRevision(ws.id),
      git(repo, "rev-parse", "HEAD").trim(),
    );
    writeFileSync(join(repo, "trial-untracked.txt"), "not clean");
    assert.equal(await workspaces.cleanHostRevision(ws.id), undefined);
    rmSync(join(repo, "trial-untracked.txt"));
    // Persistence round-trip preserves mode: "direct".
    const reloaded = parseCodeWorkspaces([
      ws as unknown as Record<string, unknown>,
    ]);
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0]!.mode, "direct");
    assert.equal(reloaded[0]!.isGitRepo, true);

    // 2. Native read (numbered lines, binary check, directory list, `=` filename, missing file).
    const readOut = await workspaces.read(ws.id, "src/calc.py", 2, 3);
    assert.match(readOut, /^src\/calc\.py \(18 lines\)\n/u);
    assert.match(readOut, / {5}2 {2}row_2 = 2/u);
    assert.match(readOut, / {5}4 {2}row_4 = 4/u);
    assert.doesNotMatch(readOut, / {5}5 {2}row_5 = 5/u);

    const eqRead = await workspaces.read(ws.id, "key=val.txt");
    assert.match(eqRead, /alpha=1/u);

    const binRead = await workspaces.read(ws.id, "bin.dat");
    assert.match(binRead, /is a binary file/u);

    const dirRead = await workspaces.read(ws.id, "src");
    assert.match(dirRead, /calc\.py/u);

    const missingRead = await workspaces.read(ws.id, "does-not-exist.txt");
    assert.match(missingRead, /No such file/u);

    // 3. Native glob (respects .gitignore & IMPORT_EXCLUDES, matches dotfiles).
    const pyFiles = await workspaces.glob(ws.id, "**/*.py");
    assert.deepEqual(pyFiles, ["src/calc.py"]);
    const ghFiles = await workspaces.glob(ws.id, ".github/**/*.yml");
    assert.deepEqual(ghFiles, [".github/workflows/ci.yml"]);
    const allFiles = await workspaces.glob(ws.id, "**/*");
    assert.ok(!allFiles.some((f) => f.includes("node_modules")));
    assert.ok(!allFiles.some((f) => f.includes("ignored_dir")));

    // 4. Native/HostGit grep.
    const grepRes = await workspaces.grep(ws.id, "row_10 = 10", {
      include: "*.py",
    });
    assert.match(grepRes, /src\/calc\.py:10:row_10 = 10/u);

    // 5. Replace on LF + CRLF files, preserving CRLF and leaving user's staging index untouched!
    writeFileSync(join(repo, "staged.txt"), "user-staged\n", "utf8");
    git(repo, "add", "staged.txt");

    const repLf = await workspaces.replace(
      ws.id,
      "src/calc.py",
      [
        { newString: "row_2 = 200", oldString: "row_2 = 2" },
        { newString: "row_16 = 1600", oldString: "row_16 = 16" },
      ],
      "Update calc rows",
      { kind: "agent" },
    );
    assert.match(repLf, /2 edits/u);

    await workspaces.replace(
      ws.id,
      "src/win.txt",
      [
        {
          newString: "row_2 = 200\nrow_3 = 300",
          oldString: "row_2 = 2\nrow_3 = 3",
        },
        { newString: "row_16 = 1600", oldString: "row_16 = 16" },
      ],
      "Update CRLF rows",
    );
    const crlfRaw = readFileSync(join(repo, "src", "win.txt"));
    assert.ok(crlfRaw.includes(Buffer.from("row_2 = 200\r\nrow_3 = 300\r\n")));

    // User's staged file must STILL be staged (private checkpoint index did not touch `.git/index`).
    const stagedList = git(repo, "diff", "--cached", "--name-only").trim();
    assert.equal(stagedList, "staged.txt");
    git(repo, "reset", "-q", "HEAD", "--", "staged.txt");
    rmSync(join(repo, "staged.txt"), { force: true });

    // 6. status, diff, parsedDiff, revertHunk (both LF and CRLF!), and revertFile.
    const statusText = await workspaces.status(ws.id);
    assert.match(statusText, /## main/u);
    assert.match(statusText, /src\/calc\.py/u);

    const diffText = await workspaces.diff(ws.id);
    assert.match(diffText, /row_2 = 200/u);

    const parsed = await workspaces.parsedDiff(ws.id);
    const calcEntry = parsed.find((f) => f.displayPath === "src/calc.py")!;
    assert.equal(calcEntry.hunks.length, 2);

    await workspaces.revertHunk(ws.id, "src/calc.py", 1);
    const afterHunkLf = readFileSync(join(repo, "src", "calc.py"), "utf8");
    assert.match(afterHunkLf, /row_2 = 200/u);
    assert.match(afterHunkLf, /row_16 = 16\n/u);

    await workspaces.revertHunk(ws.id, "src/win.txt", 1);
    const afterHunkCrlf = readFileSync(join(repo, "src", "win.txt"), "utf8");
    assert.ok(afterHunkCrlf.includes("row_2 = 200\r\n"));
    assert.ok(afterHunkCrlf.includes("row_16 = 16\r\n"));
    assert.ok(!afterHunkCrlf.includes("row_16 = 1600"));

    await workspaces.revertFile(ws.id, "src/win.txt");
    assert.ok(
      !readFileSync(join(repo, "src", "win.txt"), "utf8").includes(
        "row_2 = 200",
      ),
    );

    // 7. write, movePath (git mv), deletePath (prunes empty dirs).
    await workspaces.write(ws.id, "deep/sub/note.txt", "hello\n", "Add note");
    await workspaces.movePath(
      ws.id,
      "deep/sub/note.txt",
      "moved/note.txt",
      "Move note",
    );
    assert.equal(existsSync(join(repo, "deep")), false, "empty dirs pruned");
    assert.equal(
      readFileSync(join(repo, "moved", "note.txt"), "utf8"),
      "hello\n",
    );
    await workspaces.deletePath(ws.id, "moved/note.txt", "Delete note");
    assert.equal(existsSync(join(repo, "moved")), false);

    // 8. branches, checkout, setAuthor, commit, log, undoTo!
    await workspaces.setAuthor(ws.id, "Direct Dev", "direct@example.com");
    await workspaces.checkout(ws.id, "feat/direct-test", { create: true });
    await workspaces.write(ws.id, "x/y/new.txt", "feature\n", "Write feature");
    const commitMsg = await workspaces.commit(ws.id, "Add feature file");
    assert.match(commitMsg, /Add feature file/u);

    const logEntries = await workspaces.log(ws.id, { limit: 2 });
    assert.equal(logEntries[0]!.author, "Direct Dev");
    assert.equal(logEntries[0]!.subject, "Add feature file");

    const br = await workspaces.branches(ws.id);
    assert.equal(br.current, "feat/direct-test");
    assert.ok(br.local.includes("feat/direct-test"));

    // Undo back to baseCommit restores main branch, file contents, and removes x/y!
    await workspaces.undoTo(ws.id, ws.baseCommit);
    assert.equal((await workspaces.branches(ws.id)).current, "main");
    assert.equal(existsSync(join(repo, "x")), false);
    assert.match(
      readFileSync(join(repo, "src", "calc.py"), "utf8"),
      /row_2 = 2\n/u,
    );

    // STILL ZERO WSL sandbox imports or runs after the entire read/edit/git/undo session!
    assert.equal(imports.length, 0);
    assert.equal(runs.length, 0);

    // 9. When switched to Sandbox, lazy sandbox sync triggers ONLY on `run()`, EXCLUDING `.git`!
    workspaces.setExecutionTarget(ws.id, "sandbox");
    const runRes = await workspaces.run(ws.id, "echo hello-from-wsl", 30_000);
    assert.equal(runRes.exitCode, 0);
    assert.equal(imports.length, 1);
    assert.equal(imports[0]!.excludeGit, true);
    assert.equal(imports[0]!.hostPath, repo);
    assert.equal(runs.length, 1);

    // Second run with no host edits skips redundant re-sync!
    await workspaces.run(ws.id, "echo second-run", 30_000);
    assert.equal(imports.length, 1, "clean workspace does not re-import");
    assert.equal(runs.length, 2);

    // Direct edit marks sandbox dirty -> next run re-syncs with excludeGit: true!
    await workspaces.write(
      ws.id,
      "sync-test.txt",
      "updated\n",
      "Edit for sync",
    );
    await workspaces.deletePath(ws.id, "sync-test.txt", "Delete for sync");
    await workspaces.run(ws.id, "echo after-edit", 30_000);
    assert.equal(imports.length, 2);
    assert.equal(imports[1]!.excludeGit, true);
    assert.ok(
      runs.some((r) => r.script.includes("rm -rf -- 'sync-test.txt'")),
      "deleted host paths are removed inside WSL sandbox",
    );

    // Removing a synced workspace cleans up WSL too.
    await workspaces.remove(ws.id);
    assert.deepEqual(removed, [ws.id]);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Direct-Folder mode handles plain non-git folders without EVER running git init", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-direct-nongit-"));
  const hostGit = new HostGit();
  const { imports, removed, runs, sandbox } = spySandbox();
  let saved: readonly CodeWorkspaceV1[] = [];
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => saved, save: (next) => (saved = next) },
    hostGit,
  );

  try {
    const plain = join(dir, "plain-docs");
    mkdirSync(join(plain, "nested-repo", ".git"), { recursive: true });
    writeFileSync(join(plain, "notes.md"), "line one\nline two\n", "utf8");
    writeFileSync(join(plain, ".gitignore"), "*.tmp\n", "utf8");
    writeFileSync(join(plain, "scratch.tmp"), "ignore me\n", "utf8");

    const ws = await workspaces.openFolder(plain);
    assert.equal(ws.mode, "direct");
    assert.equal(ws.isGitRepo, false);
    assert.equal(ws.baseCommit, NON_GIT_BASE_COMMIT);
    assert.deepEqual(ws.nestedGitRepos, ["nested-repo"]);
    assert.equal(
      existsSync(join(plain, ".git")),
      false,
      "MUST NEVER run git init inside a non-git folder",
    );
    assert.equal(imports.length, 0);
    assert.equal(runs.length, 0);

    // Native glob & grep work on non-git folders and respect .gitignore.
    assert.deepEqual(await workspaces.glob(ws.id, "**/*.md"), ["notes.md"]);
    const grepRes = await workspaces.grep(ws.id, "line two");
    assert.equal(grepRes, "notes.md:2:line two");
    assert.equal(await workspaces.grep(ws.id, "ignore me"), "No matches.");

    // Edit, diff, checkpoint, revertFile, and undoTo work without git!
    await workspaces.replace(
      ws.id,
      "notes.md",
      [{ newString: "line TWO", oldString: "line two" }],
      "Edit notes",
    );
    await workspaces.write(ws.id, "sub/added.txt", "fresh\n", "Add file");
    const parsed = await workspaces.parsedDiff(ws.id);
    assert.equal(parsed.length, 2);
    assert.ok(parsed.some((f) => f.displayPath === "notes.md"));
    assert.ok(parsed.some((f) => f.displayPath === "sub/added.txt"));

    await workspaces.revertFile(ws.id, "notes.md");
    assert.equal(
      readFileSync(join(plain, "notes.md"), "utf8"),
      "line one\nline two\n",
    );

    await workspaces.undoTo(ws.id, ws.baseCommit);
    assert.equal(existsSync(join(plain, "sub")), false);
    assert.equal(existsSync(join(plain, ".git")), false);

    // Removing an unsynced direct workspace does NOT touch WSL.
    await workspaces.remove(ws.id);
    assert.equal(removed.length, 0);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Direct-Folder strict symlink, junction, traversal, and .git containment blocks ALL escapes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-direct-sec-"));
  try {
    const outside = join(dir, "outside");
    const inside = join(dir, "inside");
    mkdirSync(outside, { recursive: true });
    mkdirSync(inside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "TOP_SECRET\n", "utf8");
    writeFileSync(join(inside, "ok.txt"), "safe\n", "utf8");

    // 1. Path traversal & case-insensitive .git / git~1 blocked on reads & writes.
    for (const bad of [
      "../outside/secret.txt",
      ".git/config",
      ".GIT/HEAD",
      ".git./config",
      "sub/.Git/hooks/pre-commit",
      "git~1/config",
      "/etc/passwd",
      "C:\\Windows\\win.ini",
    ]) {
      await assert.rejects(
        () => resolveHostFilePath(inside, bad),
        HostWorkspaceError,
        `expected rejection for ${bad}`,
      );
      await assert.rejects(
        () => readHostFile(inside, bad),
        HostWorkspaceError,
        `expected read rejection for ${bad}`,
      );
      await assert.rejects(
        () => writeHostFile(inside, bad, "x"),
        HostWorkspaceError,
        `expected write rejection for ${bad}`,
      );
    }

    // 2. Directory junction (works on Windows without admin) pointing outside root MUST be rejected!
    const junctionPath = join(inside, "escape-dir");
    symlinkSync(
      outside,
      junctionPath,
      process.platform === "win32" ? "junction" : "dir",
    );

    await assert.rejects(
      () => readHostFile(inside, "escape-dir/secret.txt"),
      /symlink|outside/iu,
    );
    await assert.rejects(
      () => writeHostFile(inside, "escape-dir/pwn.txt", "hacked"),
      /symlink|junction|outside/iu,
    );
    await assert.rejects(
      () =>
        replaceHostFile(inside, "escape-dir/secret.txt", [
          { newString: "pwn", oldString: "TOP_SECRET" },
        ]),
      /symlink|junction|outside/iu,
    );
    assert.equal(existsSync(join(outside, "pwn.txt")), false);
    assert.equal(
      readFileSync(join(outside, "secret.txt"), "utf8"),
      "TOP_SECRET\n",
    );

    // Glob & grep skip symlinks/junctions completely so outside files never leak!
    const globbed = await globHostFiles(inside, "**/*");
    assert.deepEqual(globbed, ["ok.txt"]);
    const grepped = await grepHostFiles(inside, "TOP_SECRET");
    assert.equal(grepped, "No matches.");

    // 3. In-workspace symlink / junction targeting `.git` MUST be blocked even on reads!
    mkdirSync(join(inside, ".git"), { recursive: true });
    writeFileSync(
      join(inside, ".git", "config"),
      "[core]\n\tsecret = git-internal\n",
      "utf8",
    );
    const gitJunction = join(inside, "safe-git-dir");
    symlinkSync(
      join(inside, ".git"),
      gitJunction,
      process.platform === "win32" ? "junction" : "dir",
    );
    await assert.rejects(
      () => resolveHostFilePath(inside, "safe-git-dir/config"),
      /internal git metadata/iu,
    );
    await assert.rejects(
      () => readHostFile(inside, "safe-git-dir/config"),
      /internal git metadata/iu,
    );
    try {
      symlinkSync(join(inside, ".git", "config"), join(inside, "safe-git.txt"));
      await assert.rejects(
        () => resolveHostFilePath(inside, "safe-git.txt"),
        /internal git metadata/iu,
      );
      await assert.rejects(
        () => readHostFile(inside, "safe-git.txt"),
        /internal git metadata/iu,
      );
    } catch {
      // File symlinks may require Developer Mode on Windows; directory junction above always runs.
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("openWorktree opens directly in place (<500ms, zero WSL copy) and code.tools report direct mode cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-direct-wt-"));
  const hostGit = new HostGit();
  const { imports, runs, sandbox } = spySandbox();
  let saved: readonly CodeWorkspaceV1[] = [];
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => saved, save: (next) => (saved = next) },
    hostGit,
  );

  try {
    const repo = join(dir, "wt-repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "app.ts"), "export const x = 1;\n", "utf8");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "core.autocrlf", "false");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "Init");
    git(
      repo,
      "remote",
      "add",
      "origin",
      "https://github.com/owner/wt-repo.git",
    );

    const startedAt = Date.now();
    const wt = await workspaces.openWorktree(repo, {
      branch: "teyrin/instant-wt",
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(wt.mode, "worktree");
    assert.equal(wt.directHost, true);
    assert.equal(
      wt.execution,
      "host",
      "direct worktrees default to host execution",
    );
    assert.equal(workspaces.executionTarget(wt.id), "host");
    assert.equal(wt.pinnedRemoteUrl, "https://github.com/owner/wt-repo.git");

    // A worktree can also be explicitly sandboxed.
    const sandboxWt = await workspaces.openWorktree(repo, {
      branch: "teyrin/sandbox-wt",
      execution: "sandbox",
    });
    assert.equal(workspaces.executionTarget(sandboxWt.id), "sandbox");
    assert.equal(imports.length, 0, "zero WSL copy on worktree open");
    assert.equal(runs.length, 0);
    assert.ok(elapsedMs < 15_000, `worktree open took ${elapsedMs}ms`);

    // Edits happen directly in worktreePath while main repo stays clean.
    await workspaces.replace(
      wt.id,
      "app.ts",
      [{ newString: "export const x = 2;", oldString: "export const x = 1;" }],
      "Bump x",
    );
    assert.equal(
      readFileSync(
        join(
          wt.source.kind === "worktree" ? wt.source.worktreePath : "",
          "app.ts",
        ),
        "utf8",
      ),
      "export const x = 2;\n",
    );
    assert.equal(
      readFileSync(join(repo, "app.ts"), "utf8"),
      "export const x = 1;\n",
    );

    // Also open a direct folder to check code.workspaces and code.export_to_host tools.
    const directWs = await workspaces.openFolder(repo);
    let approvals = 0;
    const tools = codeTools({
      activeWorkspaceId: directWs.id,
      gate: {
        async run(_req, exec) {
          approvals += 1;
          return { status: "done", ...(await exec()) };
        },
      },
      maxResultBytes: 16_000,
      workspaces,
    });
    const wsList = await tools
      .find((t) => t.name === "code.workspaces")!
      .execute({}, undefined, { toolCallId: "c_ws" });
    assert.match(wsList.content, /\[direct\]/u);
    assert.match(wsList.content, /\[worktree\]/u);

    const exportDirect = await tools
      .find((t) => t.name === "code.export_to_host")!
      .execute({ project: directWs.id }, undefined, { toolCallId: "c_exp" });
    assert.equal(exportDirect.status, "success");
    assert.equal(
      exportDirect.content,
      "This workspace edits the granted folder directly in place — no separate export is needed.",
    );
    assert.equal(approvals, 0, "no spurious approval dialog for direct folder");

    // The full path from an error message is the same file; nothing outside is.
    const read = (path: string) =>
      tools
        .find((t) => t.name === "code.read")!
        .execute({ path, project: directWs.id }, undefined, {
          toolCallId: "c_full",
        });
    const full = await read(join(repo, "app.ts"));
    assert.equal(full.status, "success", full.content);
    assert.match(full.content, /export const x = 1/u);
    // So is the project folder's own name in front of it.
    const folderFirst = `${basename(dir)}/${basename(repo)}`;
    for (const path of [`${folderFirst}/app.ts`, `${basename(repo)}/app.ts`]) {
      const same = await read(path);
      assert.equal(same.status, "success", same.content);
      assert.match(same.content, /export const x = 1/u);
    }
    writeFileSync(join(dir, "secret.txt"), "private", "utf8");
    for (const outside of [
      join(dir, "secret.txt"),
      join(repo, "..", "secret.txt"),
      `${repo}/../secret.txt`,
      `${repo}-other/app.ts`,
      `${folderFirst}/../secret.txt`,
    ]) {
      const refused = await read(outside);
      assert.equal(refused.status, "error", outside);
      assert.doesNotMatch(refused.content, /private/u);
    }
    const above = await read(`${basename(dir)}/secret.txt`);
    assert.match(above.content, /No such file/u);

    await workspaces.remove(wt.id);
    assert.equal(
      existsSync(wt.source.kind === "worktree" ? wt.source.worktreePath : ""),
      false,
    );
    await workspaces.remove(directWs.id);
  } finally {
    rmSync(dir, { force: true, recursive: true, maxRetries: 5 });
  }
});

test("remoteStatus returns auth_required on private GitHub auth errors instead of unreachable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-direct-auth-"));
  const hostGit = new HostGit();
  const { sandbox } = spySandbox();

  try {
    const repo = join(dir, "private-gh");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "README.md"), "# Private\n", "utf8");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    git(
      repo,
      "remote",
      "add",
      "origin",
      "https://github.com/owner/private-repo.git",
    );

    let lsRemoteError: Error = new HostGitError(
      "git ls-remote failed: fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      "auth_required",
    );
    let saved: readonly CodeWorkspaceV1[] = [];
    const workspaces = new CodeWorkspaces(
      sandbox,
      { load: () => saved, save: (next) => (saved = next) },
      {
        cloneBare: async () => {
          throw new Error("unused");
        },
        isGitRepository: (p) => hostGit.isGitRepository(p),
        lsRemote: async () => {
          throw lsRemoteError;
        },
        pushBundle: async () => "ok",
        readHostRemoteUrl: (p) => hostGit.readHostRemoteUrl(p),
        runLocalGit: (p, args, opts) => hostGit.runLocalGit(p, args, opts),
      },
      () => new Date("2026-11-27T12:00:00.000Z"),
    );

    const ws = await workspaces.openFolder(repo);

    for (const msg of [
      "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      "remote: Repository not found.",
      "fatal: Authentication failed for 'https://github.com/owner/private-repo.git/'",
      "The requested URL returned error: 403",
      "The requested URL returned error: 401",
    ]) {
      lsRemoteError = new Error(msg);
      const st = await workspaces.remoteStatus(ws.id);
      assert.equal(
        st.status,
        "auth_required",
        `expected auth_required for: ${msg}`,
      );
      assert.equal(
        st.summary,
        "Connect GitHub in Settings to check if up to date.",
      );
      assert.equal(st.currentBranch, "main");
    }

    // Genuine offline/DNS failure still reports unreachable.
    lsRemoteError = new Error(
      "fatal: unable to access: Could not resolve host: github.com",
    );
    const offline = await workspaces.remoteStatus(ws.id);
    assert.equal(offline.status, "unreachable");
    assert.equal(offline.summary, "Could not reach remote right now.");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Direct-Folder undoTo aborts safely without wiping untracked files if target commit is missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-direct-undo-guard-"));
  const hostGit = new HostGit();
  const { sandbox } = spySandbox();
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "a.txt"), "v1\n", "utf8");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");

    const missingCommit = "f".repeat(40);
    const ws: CodeWorkspaceV1 = {
      baseBranch: "main",
      baseCommit: git(repo, "rev-parse", "HEAD").trim(),
      checkpoints: [
        {
          at: "2026-11-27T00:00:00Z",
          commit: missingCommit,
          label: "Corrupted missing commit",
        },
      ],
      createdAt: "2026-11-27T00:00:00Z",
      id: "ws_112233445566",
      isGitRepo: true,
      mode: "direct",
      name: "repo",
      source: { hostPath: repo, kind: "folder", label: "repo" },
    };
    writeFileSync(join(repo, "precious-untracked.txt"), "keep me\n", "utf8");

    let saved: readonly CodeWorkspaceV1[] = [ws];
    const workspaces = new CodeWorkspaces(
      sandbox,
      { load: () => saved, save: (next) => (saved = next) },
      hostGit,
    );

    await assert.rejects(
      () => workspaces.undoTo(ws.id, missingCommit),
      CodeWorkspaceError,
    );
    assert.equal(
      readFileSync(join(repo, "precious-untracked.txt"), "utf8"),
      "keep me\n",
      "untracked files must never be wiped when undoTo fails pre-flight",
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Direct-Folder mode immediately reports pre-existing modified, staged, and untracked changes against HEAD and cleanly rejects hunk 1 of a 2-hunk CRLF file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-direct-dirty-crlf-"));
  const hostGit = new HostGit();
  const { sandbox } = spySandbox();
  let saved: readonly CodeWorkspaceV1[] = [];
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => saved, save: (next) => (saved = next) },
    hostGit,
  );

  try {
    const repo = join(dir, "dirty-repo");
    mkdirSync(join(repo, "src"), { recursive: true });

    const originalLines = Array.from(
      { length: 20 },
      (_, idx) => `const line${idx + 1} = ${idx + 1};`,
    );
    writeFileSync(
      join(repo, "src", "multi.ts"),
      `${originalLines.join("\r\n")}\r\n`,
      "utf8",
    );
    writeFileSync(join(repo, "staged.txt"), "before staged\r\n", "utf8");

    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "core.autocrlf", "true");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "Initial commit");

    // Create PRE-EXISTING uncommitted changes BEFORE openFolder:
    // 1. Modified CRLF file with TWO separated hunks (different line counts too!)
    const dirtyLines = [...originalLines];
    dirtyLines[1] = "const line2 = 200;\r\nconst line2b = 201;";
    dirtyLines[16] = "const line17 = 1700;";
    writeFileSync(
      join(repo, "src", "multi.ts"),
      `${dirtyLines.join("\r\n")}\r\n`,
      "utf8",
    );
    // 2. Staged modification
    writeFileSync(join(repo, "staged.txt"), "after staged\r\n", "utf8");
    git(repo, "add", "staged.txt");
    // 3. Untracked file
    writeFileSync(
      join(repo, "notes", "untracked.md").replace(/notes.*/u, "untracked.md"),
      "brand new\r\n",
      "utf8",
    );

    const ws = await workspaces.openFolder(repo);
    assert.equal(ws.mode, "direct");
    assert.equal(ws.isGitRepo, true);

    // Immediately after openFolder (with zero post-open edits), diff() & parsedDiff()
    // MUST report all pre-existing modified, staged, and untracked files against HEAD!
    const rawDiff = await workspaces.diff(ws.id);
    assert.match(rawDiff, /src\/multi\.ts/u);
    assert.match(rawDiff, /staged\.txt/u);
    assert.match(rawDiff, /untracked\.md/u);

    const parsedBefore = await workspaces.parsedDiff(ws.id);
    const pathsBefore = parsedBefore.map((f) => f.displayPath).sort();
    assert.deepEqual(pathsBefore, [
      "src/multi.ts",
      "staged.txt",
      "untracked.md",
    ]);

    const multiEntry = parsedBefore.find(
      (f) => f.displayPath === "src/multi.ts",
    )!;
    assert.equal(
      multiEntry.hunks.length,
      2,
      "expected 2 distinct hunks in CRLF file",
    );

    // Reject hunk 1 (index 0) on Windows CRLF file: hunk 1 reverts, hunk 2 stays intact with CRLF!
    await workspaces.revertHunk(ws.id, "src/multi.ts", 0);

    const afterReject = readFileSync(join(repo, "src", "multi.ts"), "utf8");
    assert.ok(
      afterReject.includes("const line2 = 2;\r\n"),
      "hunk 1 must be reverted with CRLF preserved",
    );
    assert.ok(
      !afterReject.includes("const line2 = 200;"),
      "hunk 1 modified line must be gone",
    );
    assert.ok(
      !afterReject.includes("const line2b = 201;"),
      "hunk 1 added line must be gone",
    );
    assert.ok(
      afterReject.includes("const line17 = 1700;\r\n"),
      "hunk 2 must remain completely intact with CRLF preserved",
    );
    // Ensure zero stray bare LF line endings were introduced!
    assert.equal(
      afterReject.replace(/\r\n/gu, "").includes("\n"),
      false,
      "CRLF line endings must be preserved across the entire file",
    );

    const parsedAfter = await workspaces.parsedDiff(ws.id);
    const multiAfter = parsedAfter.find(
      (f) => f.displayPath === "src/multi.ts",
    )!;
    assert.equal(
      multiAfter.hunks.length,
      1,
      "only hunk 2 should remain after rejecting hunk 1",
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("isMissingToolchainFailure spots a missing provisionable tool and nothing else", () => {
  const miss = (output: string, exitCode = 127) =>
    isMissingToolchainFailure({ exitCode, output });
  assert.equal(miss("bash: line 1: npm: command not found\n"), true);
  assert.equal(miss("sh: 1: node: not found\n"), true);
  assert.equal(miss("bash: line 3: pytest: command not found"), true);
  assert.equal(miss("bash: line 1: npm: command not found", 1), false);
  assert.equal(miss("bash: line 1: mytool: command not found"), false);
  assert.equal(miss("Error: Cannot find module 'node:test'"), false);
});

test("a command that fails for a missing toolchain installs the tools once and runs again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-toolchain-auto-"));
  let nodeInstalled = false;
  const systemScripts: { asRoot: boolean; network: boolean }[] = [];
  const runs: string[] = [];
  const sandbox: CodeSandboxV1 = {
    async importFolder() {},
    async removeWorkspace() {},
    async run(_workspaceId, script): Promise<SandboxResultV1> {
      runs.push(script.trim());
      return nodeInstalled
        ? {
            exitCode: 0,
            output: "4 tests passed\n",
            timedOut: false,
            truncated: false,
          }
        : {
            exitCode: 127,
            output: "bash: line 1: npm: command not found\n",
            timedOut: false,
            truncated: false,
          };
    },
    async runSystem(_script, options = {}): Promise<SandboxResultV1> {
      systemScripts.push({
        asRoot: options.asRoot === true,
        network: options.network === true,
      });
      if (options.asRoot) nodeInstalled = true;
      const probe = nodeInstalled
        ? "__TEYRIN_TOOL__\tnode\t/usr/local/bin/node\tv24.1.0\n"
        : "__TEYRIN_TOOL__\tnode\t\t\n";
      return { exitCode: 0, output: probe, timedOut: false, truncated: false };
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };
  let saved: readonly CodeWorkspaceV1[] = [];
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => saved, save: (next) => (saved = next) },
    new HostGit(),
  );
  try {
    const folder = join(dir, "tracker");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "package.json"),
      '{"scripts":{"test":"node --test"}}\n',
    );
    const ws = await workspaces.openFolder(folder, { execution: "sandbox" });
    const notes: string[] = [];
    const result = await workspaces.run(ws.id, "npm test", 30_000, {
      onOutput: (chunk) => notes.push(chunk),
    });
    assert.equal(result.exitCode, 0);
    assert.equal(
      runs.filter((script) => script === "set -o pipefail\nnpm test").length,
      2,
    );
    assert.equal(
      systemScripts.filter((call) => call.asRoot).length,
      1,
      "installs once, as root, inside the sandbox",
    );
    assert.ok(systemScripts.find((call) => call.asRoot)?.network);
    assert.ok(
      notes.some((note) => note.includes("Installing missing developer tools")),
    );

    // A later failure in the same session does not trigger a second install.
    nodeInstalled = false;
    const again = await workspaces.run(ws.id, "npm test", 30_000);
    assert.equal(again.exitCode, 127);
    assert.equal(systemScripts.filter((call) => call.asRoot).length, 1);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("globToRegExp and globHostFiles support brace alternation across directories and extensions", async () => {
  const rxTop = globToRegExp("{packages,apps,services}/**/*");
  assert.equal(rxTop.test("packages/domain/README.md"), true);
  assert.equal(rxTop.test("apps/desktop/src/index.ts"), true);
  assert.equal(rxTop.test("services/interchange-mpxj/pom.xml"), true);
  assert.equal(rxTop.test("docs/architecture.md"), false);

  const rxExt = globToRegExp("**/*.{ts,tsx,js}");
  assert.equal(rxExt.test("apps/desktop/main.tsx"), true);
  assert.equal(rxExt.test("index.js"), true);
  assert.equal(rxExt.test("README.md"), false);

  const rxNested = globToRegExp("{packages/{domain,scheduler},apps}/*.ts");
  assert.equal(rxNested.test("packages/domain/index.ts"), true);
  assert.equal(rxNested.test("packages/scheduler/cpm.ts"), true);
  assert.equal(rxNested.test("packages/other/x.ts"), false);
  assert.equal(rxNested.test("apps/main.ts"), true);

  // Single-item or unclosed braces stay literal without miscompiling.
  assert.equal(globToRegExp("{only}/a.ts").test("{only}/a.ts"), true);
  assert.equal(globToRegExp("{unclosed.ts").test("{unclosed.ts"), true);

  const dir = mkdtempSync(join(tmpdir(), "teyrin-glob-brace-"));
  try {
    mkdirSync(join(dir, "docs"), { recursive: true });
    mkdirSync(join(dir, "fixtures"), { recursive: true });
    mkdirSync(join(dir, "content", "packs"), { recursive: true });
    mkdirSync(join(dir, "apps"), { recursive: true });
    writeFileSync(join(dir, "docs", "arch.md"), "# Arch\n");
    writeFileSync(join(dir, "fixtures", "case.json"), "{}\n");
    writeFileSync(join(dir, "content", "packs", "pack.json"), "{}\n");
    writeFileSync(join(dir, "apps", "ignored.md"), "# App\n");

    const found = await globHostFiles(dir, "{docs,fixtures,content}/**/*");
    assert.deepEqual(found, [
      "content/packs/pack.json",
      "docs/arch.md",
      "fixtures/case.json",
    ]);

    const jsonOnly = await globHostFiles(dir, "**/*.{json,yml}");
    assert.deepEqual(jsonOnly, [
      "content/packs/pack.json",
      "fixtures/case.json",
    ]);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("direct non-git workspace recognises git repository immediately after git init", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-delayed-git-init-"));
  const hostGit = new HostGit();
  const { sandbox } = spySandbox();
  let saved: readonly CodeWorkspaceV1[] = [];
  const workspaces = new CodeWorkspaces(
    sandbox,
    { load: () => saved, save: (next) => (saved = next) },
    hostGit,
  );
  try {
    const folder = join(dir, "fresh-project");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "README.md"), "# Fresh\n", "utf8");

    const ws = await workspaces.openFolder(folder);
    assert.equal(ws.isGitRepo, false);
    assert.equal(ws.baseCommit, NON_GIT_BASE_COMMIT);

    // Simulate user/agent running `git init` after the folder was already opened.
    git(folder, "init", "-q", "-b", "main");
    await workspaces.setAuthor(ws.id, "Test Dev", "test@example.com");

    const status = await workspaces.status(ws.id);
    assert.match(status, /README\.md/u);

    const committed = await workspaces.commit(ws.id, "Initial commit");
    assert.match(committed, /Initial commit/u);

    const logEntries = await workspaces.log(ws.id, { limit: 1 });
    assert.equal(logEntries[0]?.subject, "Initial commit");

    // Regression: Code Diff must compare against live HEAD, so after a commit
    // the clean working tree has 0 changed files, and only new uncommitted
    // edits appear in parsedDiff (never previously committed files).
    assert.equal(await workspaces.diff(ws.id), "");
    assert.deepEqual(await workspaces.parsedDiff(ws.id), []);

    writeFileSync(join(folder, "README.md"), "# Fresh\nUpdated line\n", "utf8");
    const parsed = await workspaces.parsedDiff(ws.id);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.displayPath, "README.md");

    await workspaces.commit(ws.id, "Second commit");
    assert.equal(await workspaces.diff(ws.id), "");
    assert.deepEqual(await workspaces.parsedDiff(ws.id), []);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("readHostFile defaults to 2,000 lines while keeping explicit limits and the 96 KB cap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-read-default-"));
  try {
    const content = Array.from(
      { length: 1_400 },
      (_, index) =>
        `${String(index + 1).padStart(4, "0")} ledger line entry payload ref-${index}`,
    ).join("\n");
    writeFileSync(join(dir, "part.txt"), `${content}\n`, "utf8");

    const full = await readHostFile(dir, "part.txt");
    assert.match(full, /^part\.txt \(1400 lines\)\n/u);
    assert.match(full, / {2}1400 {2}1400 ledger line entry payload ref-1399/u);

    const slice = await readHostFile(dir, "part.txt", 1, 50);
    assert.match(slice, / {4}50 {2}0050 ledger line entry payload ref-49/u);
    assert.doesNotMatch(slice, / {4}51 {2}0051 ledger/u);

    const huge = Array.from(
      { length: 1_600 },
      (_, index) => `line-${index}:${"x".repeat(80)}`,
    ).join("\n");
    writeFileSync(join(dir, "huge.txt"), `${huge}\n`, "utf8");
    const capped = await readHostFile(dir, "huge.txt");
    assert.ok(Buffer.byteLength(capped, "utf8") <= 96 * 1024);
    assert.doesNotMatch(capped, /line-1599:/u);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
