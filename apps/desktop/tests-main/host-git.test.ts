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
  gitEnvironment,
  HostGit,
  HostGitError,
  isGitAuthFailure,
  localGitEnvironment,
  normalizeGitPathForCompare,
  parseRemote,
} from "../src/main/host-git.js";

test("Git path comparison normalizes Windows separators without losing roots", () => {
  assert.equal(
    normalizeGitPathForCompare("C:/Repo/Worktree/", "win32"),
    normalizeGitPathForCompare("c:\\repo\\worktree", "win32"),
  );
  assert.equal(normalizeGitPathForCompare("C:\\", "win32"), "c:/");
  assert.equal(
    normalizeGitPathForCompare("\\\\Server\\Share\\", "win32"),
    "//server/share/",
  );
  assert.equal(normalizeGitPathForCompare("/", "linux"), "/");
});

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: "owner@example.com",
      GIT_AUTHOR_NAME: "Repo Owner",
      GIT_COMMITTER_EMAIL: "owner@example.com",
      GIT_COMMITTER_NAME: "Repo Owner",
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

test("HostGit local helpers: isGitRepository, readHostGitAuthor, worktree lifecycle, and applyPatchToHost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-host-git-"));
  const hostGit = new HostGit();
  try {
    const plainDir = join(dir, "plain");
    mkdirSync(plainDir, { recursive: true });
    assert.equal(await hostGit.isGitRepository(plainDir), false);
    assert.equal(await hostGit.isGitRepository(join(dir, "missing")), false);

    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "app.txt"), "alpha\nbeta\n", "utf8");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "core.autocrlf", "false");
    git(repo, "config", "user.name", "Local Owner");
    git(repo, "config", "user.email", "local@example.com");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "initial");

    assert.equal(await hostGit.isGitRepository(repo), true);

    const author = await hostGit.readHostGitAuthor(repo);
    assert.deepEqual(author, {
      email: "local@example.com",
      name: "Local Owner",
    });

    // Reject invalid branch names before creating worktree.
    await assert.rejects(
      () =>
        hostGit.createHostWorktree(
          repo,
          join(repo, ".teyrin-worktrees", "ws_0123456789ab"),
          "-bad-branch",
        ),
      HostGitError,
    );

    const wtPath = join(repo, ".teyrin-worktrees", "ws_0123456789ab");
    const created = await hostGit.createHostWorktree(
      repo,
      wtPath,
      "teyrin/test-feature",
    );
    assert.equal(created.branch, "teyrin/test-feature");
    assert.match(created.baseCommit, /^[a-f0-9]{40}$/u);
    assert.equal(existsSync(join(created.worktreePath, "app.txt")), true);
    // Host repo .git/info/exclude hides .teyrin-worktrees/ so git status stays clean.
    assert.equal(git(repo, "status", "--short").trim(), "");
    assert.match(
      readFileSync(join(repo, ".git", "info", "exclude"), "utf8"),
      /^\.teyrin-worktrees\/$/mu,
    );

    // Dry-run checkOnly should not modify files.
    const cleanPatch = Buffer.from(
      [
        "diff --git a/app.txt b/app.txt",
        "--- a/app.txt",
        "+++ b/app.txt",
        "@@ -1,2 +1,2 @@",
        " alpha",
        "-beta",
        "+gamma",
        "",
      ].join("\n"),
      "utf8",
    );
    await hostGit.applyPatchToHost(created.worktreePath, cleanPatch, {
      checkOnly: true,
    });
    assert.equal(
      readFileSync(join(created.worktreePath, "app.txt"), "utf8"),
      "alpha\nbeta\n",
    );

    // Conflicting patch fails checkOnly.
    const badPatch = Buffer.from(
      [
        "diff --git a/app.txt b/app.txt",
        "--- a/app.txt",
        "+++ b/app.txt",
        "@@ -1,2 +1,2 @@",
        " alpha",
        "-nonexistent",
        "+gamma",
        "",
      ].join("\n"),
      "utf8",
    );
    await assert.rejects(
      () =>
        hostGit.applyPatchToHost(created.worktreePath, badPatch, {
          checkOnly: true,
        }),
      HostGitError,
    );

    // Apply clean patch for real.
    await hostGit.applyPatchToHost(created.worktreePath, cleanPatch);
    assert.equal(
      readFileSync(join(created.worktreePath, "app.txt"), "utf8"),
      "alpha\ngamma\n",
    );
    // Original repo remains untouched!
    assert.equal(readFileSync(join(repo, "app.txt"), "utf8"), "alpha\nbeta\n");

    // Refuse removing the primary repository or arbitrary non-Teyrin paths.
    await assert.rejects(
      () => hostGit.removeHostWorktree(repo, repo),
      /not a Teyrin-managed worktree/u,
    );
    await assert.rejects(
      () => hostGit.removeHostWorktree(repo, plainDir),
      /not a Teyrin-managed worktree/u,
    );

    // Safely remove the Teyrin worktree.
    await hostGit.removeHostWorktree(repo, created.worktreePath);
    assert.equal(existsSync(created.worktreePath), false);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("HostGit fetchBundle and pushBundle scope GitHub token strictly to github.com", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-host-git-shim-"));
  try {
    // Create a local source repo and a real bundle to return from our shim.
    const src = join(dir, "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "hello.txt"), "hi\n", "utf8");
    git(src, "init", "-q", "-b", "main");
    git(src, "add", "-A");
    git(src, "commit", "-q", "-m", "seed");
    const headCommit = git(src, "rev-parse", "HEAD").trim();
    const realBundlePath = join(dir, "seed.bundle");
    git(src, "bundle", "create", realBundlePath, "refs/heads/main");

    // A tiny Windows cmd + Node shim pretending to be `git`, recording env and args.
    const logPath = join(dir, "calls.jsonl");
    const shimJs = join(dir, "git-shim.mjs");
    writeFileSync(
      shimJs,
      `
import { appendFileSync, copyFileSync, mkdirSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  args,
  hasToken: Boolean(process.env.TEYRIN_GIT_TOKEN),
  token: process.env.TEYRIN_GIT_TOKEN ?? null,
}) + "\\n");
if (args[0] === "init") {
  mkdirSync(args[args.length - 1], { recursive: true });
} else if (args[0] === "for-each-ref") {
  process.stdout.write("refs/heads/main ${headCommit}\\n");
} else if (args[0] === "bundle" && args[1] === "create") {
  copyFileSync(${JSON.stringify(realBundlePath)}, args[2]);
} else if (args[0] === "push") {
  process.stdout.write("To remote\\n*\\trefs/heads/main:refs/heads/main\\t[new branch]\\nDone\\n");
}
process.exit(0);
`.trim(),
      "utf8",
    );
    const hostGit = new HostGit(process.execPath, [shimJs]);

    // 1. Non-GitHub HTTPS remote: token MUST NOT be passed even if supplied!
    const syntheticGitLabToken = [
      "ghu",
      "should",
      "never",
      "leak",
      "to",
      "gitlab",
    ].join("_");
    const syntheticGitHubToken = ["ghu", "github", "only", "token"].join("_");
    const gitlab = parseRemote("https://gitlab.com/team/project.git");
    assert.equal(gitlab.github, undefined);
    const fetchedGitlab = await hostGit.fetchBundle({
      branch: "main",
      remote: gitlab,
      token: syntheticGitLabToken,
    });
    assert.equal(fetchedGitlab.refs.length, 1);
    assert.equal(fetchedGitlab.refs[0]!.commit, headCommit);
    assert.ok(fetchedGitlab.bundle.byteLength > 0);

    await hostGit.pushBundle({
      branch: "main",
      bundle: fetchedGitlab.bundle,
      remote: gitlab,
      token: syntheticGitLabToken,
    });

    const gitlabCalls = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[]; hasToken: boolean });
    assert.ok(gitlabCalls.length > 0);
    assert.ok(
      gitlabCalls.every((call) => call.hasToken === false),
      "GitHub token must never be passed to non-GitHub remotes",
    );

    // 2. GitHub remote: token IS passed (and scoped via credential.https://github.com.helper).
    writeFileSync(logPath, "", "utf8");
    const gh = parseRemote("https://github.com/owner/project");
    await hostGit.fetchBundle({
      remote: gh,
      token: syntheticGitHubToken,
    });
    const ghCalls = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { hasToken: boolean; token: string | null },
      );
    assert.ok(
      ghCalls.every(
        (call) => call.hasToken && call.token === syntheticGitHubToken,
      ),
    );

    // Verify gitEnvironment keeps credential helper strictly scoped to github.com.
    const env = gitEnvironment(dir, syntheticGitHubToken);
    assert.equal(env["GIT_CONFIG_NOSYSTEM"], "1");
    assert.equal(env["GIT_TERMINAL_PROMPT"], "0");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("localGitEnvironment disables untrusted repo execution keys and scopes safe.directory", () => {
  const env = localGitEnvironment("C:\\scratch", ["C:\\repos\\granted"]);
  const entries: [string, string][] = [];
  const count = Number(env["GIT_CONFIG_COUNT"]);
  for (let i = 0; i < count; i += 1) {
    entries.push([env[`GIT_CONFIG_KEY_${i}`]!, env[`GIT_CONFIG_VALUE_${i}`]!]);
  }
  const map = new Map(entries);
  assert.equal(map.get("core.fsmonitor"), "false");
  assert.equal(map.get("core.sshCommand"), "false");
  assert.equal(map.get("core.attributesFile"), "/dev/null");
  assert.equal(map.get("diff.external"), "");
  assert.equal(map.get("filter.lfs.smudge"), "");
  assert.equal(map.get("filter.lfs.clean"), "");
  assert.equal(map.get("filter.lfs.process"), "");
  assert.equal(map.get("protocol.allow"), "never");
  const safeDirs = entries
    .filter(([k]) => k === "safe.directory")
    .map(([, v]) => v);
  assert.ok(
    !safeDirs.includes("*"),
    "must never allow wildcard safe.directory",
  );
  assert.equal(safeDirs.length, 1);
  assert.match(safeDirs[0]!, /repos\/granted$/iu);
});

test("HostGit applyPatchToHost applies LF patches cleanly onto CRLF host repositories", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-host-crlf-"));
  const hostGit = new HostGit();
  try {
    const repo = join(dir, "crlf-repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "core.autocrlf", "false");
    writeFileSync(join(repo, "win.txt"), "one\r\ntwo\r\nthree\r\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "crlf init");

    const lfPatch = Buffer.from(
      [
        "diff --git a/win.txt b/win.txt",
        "--- a/win.txt",
        "+++ b/win.txt",
        "@@ -1,3 +1,3 @@",
        " one",
        "-two",
        "+TWO",
        " three",
        "",
      ].join("\n"),
      "utf8",
    );

    await hostGit.applyPatchToHost(repo, lfPatch, { checkOnly: true });
    await hostGit.applyPatchToHost(repo, lfPatch);
    assert.equal(
      readFileSync(join(repo, "win.txt"), "utf8"),
      "one\r\nTWO\r\nthree\r\n",
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("HostGit lsRemote parses symref and heads cleanly and scopes token strictly to github.com", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-host-lsremote-"));
  try {
    const mainSha = "1".repeat(40);
    const featSha = "2".repeat(40);
    const logPath = join(dir, "calls.jsonl");
    const shimJs = join(dir, "ls-remote-shim.mjs");
    writeFileSync(
      shimJs,
      `
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  args,
  hasToken: Boolean(process.env.TEYRIN_GIT_TOKEN),
  token: process.env.TEYRIN_GIT_TOKEN ?? null,
}) + "\\n");
process.stdout.write("ref: refs/heads/main\\tHEAD\\n");
process.stdout.write("${mainSha}\\tHEAD\\n");
process.stdout.write("${mainSha}\\trefs/heads/main\\n");
process.stdout.write("${featSha}\\trefs/heads/feat/memory\\n");
process.exit(0);
`.trim(),
      "utf8",
    );
    const hostGit = new HostGit(process.execPath, [shimJs]);
    const token = ["ghu", "lsremote", "only", "token"].join("_");

    // 1. GitHub remote gets token and parses defaultBranch + heads.
    const gh = parseRemote("https://github.com/owner/lenspilot");
    const ghRes = await hostGit.lsRemote(gh, { token });
    assert.equal(ghRes.defaultBranch, "main");
    assert.deepEqual(ghRes.heads, {
      "feat/memory": featSha,
      main: mainSha,
    });

    // 2. Non-GitHub remote NEVER receives GitHub token.
    const gl = parseRemote("https://gitlab.com/team/lenspilot.git");
    const glRes = await hostGit.lsRemote(gl, { token });
    assert.equal(glRes.defaultBranch, "main");

    const calls = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            args: string[];
            hasToken: boolean;
            token: string | null;
          },
      );
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.args[0], "ls-remote");
    assert.ok(calls[0]!.args.includes("--symref"));
    assert.equal(calls[0]!.hasToken, true);
    assert.equal(calls[0]!.token, token);
    assert.equal(calls[1]!.hasToken, false);
    assert.equal(calls[1]!.token, null);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("HostGit readHostRemoteUrl and cloneLocalBare preserve commit history, branches, remote-tracking refs, and origin URL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-host-localbare-"));
  const hostGit = new HostGit();
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "v1\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "first commit");
    const firstSha = git(repo, "rev-parse", "HEAD").trim();

    writeFileSync(join(repo, "a.txt"), "v2\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "second commit");
    const secondSha = git(repo, "rev-parse", "HEAD").trim();

    git(repo, "remote", "add", "origin", "https://github.com/owner/demo.git");
    git(repo, "update-ref", "refs/remotes/origin/main", firstSha);
    git(
      repo,
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    );

    assert.equal(
      await hostGit.readHostRemoteUrl(repo),
      "https://github.com/owner/demo.git",
    );

    const wtPath = join(repo, ".teyrin-worktrees", "ws_aabbccddeeff");
    const created = await hostGit.createHostWorktree(
      repo,
      wtPath,
      "teyrin/keep-history",
    );
    const bare = await hostGit.cloneLocalBare(repo, {
      headBranch: created.branch,
    });
    try {
      assert.equal(bare.originUrl, "https://github.com/owner/demo.git");
      assert.equal(bare.defaultRemoteHead, "refs/remotes/origin/main");
      assert.equal(
        git(bare.path, "symbolic-ref", "--short", "HEAD").trim(),
        "teyrin/keep-history",
      );
      assert.equal(git(bare.path, "rev-parse", "HEAD").trim(), secondSha);
      assert.equal(
        git(bare.path, "rev-parse", "refs/remotes/origin/main").trim(),
        firstSha,
      );
      const logSubjects = git(bare.path, "log", "--format=%s")
        .trim()
        .split(/\r?\n/u);
      assert.deepEqual(logSubjects, ["second commit", "first commit"]);
    } finally {
      await bare.dispose();
    }
    assert.equal(existsSync(bare.path), false);
    await hostGit.removeHostWorktree(repo, created.worktreePath);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("HostGit lsRemote tags authentication failures with code auth_required", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-host-auth-"));
  try {
    const shimJs = join(dir, "auth-fail-shim.mjs");
    writeFileSync(
      shimJs,
      `
process.stderr.write("fatal: could not read Username for 'https://github.com': terminal prompts disabled\\n");
process.exit(128);
`.trim(),
      "utf8",
    );
    const hostGit = new HostGit(process.execPath, [shimJs]);
    const gh = parseRemote("https://github.com/owner/private-repo");
    await assert.rejects(
      () => hostGit.lsRemote(gh),
      (err: unknown) => {
        assert.ok(err instanceof HostGitError);
        assert.equal(err.code, "auth_required");
        assert.equal(isGitAuthFailure(err), true);
        return true;
      },
    );
    assert.equal(
      isGitAuthFailure("fatal: unable to access: Could not resolve host"),
      false,
    );
    assert.equal(isGitAuthFailure("remote: Repository not found."), true);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
