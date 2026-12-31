import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  hostGitCommit,
  hostGitStatus,
} from "../src/main/code-host-workspace.js";
import {
  CodeWorkspaces,
  type CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import { HostGit } from "../src/main/host-git.js";
import type { CodeSandboxV1 } from "../src/main/code-sandbox.js";

function git(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv) {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function unusedSandbox(): CodeSandboxV1 {
  return {
    available: async () => ({ available: false, reason: "test" }),
    create: async () => {
      throw new Error("unused");
    },
    destroy: async () => undefined,
    exec: async () => {
      throw new Error("unused");
    },
    run: async () => {
      throw new Error("unused");
    },
  } as unknown as CodeSandboxV1;
}

function makeWorkspaces(stateDir: string): CodeWorkspaces {
  let saved: readonly CodeWorkspaceV1[] = [];
  return new CodeWorkspaces(
    unusedSandbox(),
    { load: () => saved, save: (next) => (saved = next) },
    new HostGit(),
    () => new Date(),
    { snapshotRootDir: stateDir },
  );
}

test("Finding 1 (Git direct folder): Undo Step 2 preserves manual edits made between steps, and Undo Step 1 stops on hand-edited file", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-f1-git-"));
  const repo = join(root, "repo");
  const stateDir = join(root, "state");
  try {
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(repo, { recursive: true }),
    );
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.name", "Test"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    await writeFile(join(repo, "a.txt"), "a-orig\n");
    await writeFile(join(repo, "b.txt"), "b-orig\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "initial"]);

    const workspaces = makeWorkspaces(stateDir);
    const ws = await workspaces.openFolder(repo, { mode: "direct" });

    // Step 1: Teyrin edits a.txt
    await workspaces.write(ws.id, "a.txt", "a-teyrin\n", "Edit a.txt");
    const afterStep1 = workspaces.get(ws.id);
    const c1 = afterStep1.checkpoints.at(-1)!.commit;

    // Manual work between Step 1 and Step 2:
    await writeFile(join(repo, "b.txt"), "b-hand-edited\n");
    await writeFile(join(repo, "hand.txt"), "hand-created\n");
    await writeFile(join(repo, "a.txt"), "a-teyrin\nhand-added-line\n");

    // Step 2: Teyrin creates c.txt
    await workspaces.write(ws.id, "c.txt", "c-teyrin\n", "Create c.txt");

    // Undo Step 2 back to C1: ONLY c.txt should be removed; ALL manual work MUST survive!
    await workspaces.undoTo(ws.id, c1);
    assert.equal(
      await readFile(join(repo, "b.txt"), "utf8"),
      "b-hand-edited\n",
    );
    assert.equal(
      await readFile(join(repo, "hand.txt"), "utf8"),
      "hand-created\n",
    );
    assert.equal(
      await readFile(join(repo, "a.txt"), "utf8"),
      "a-teyrin\nhand-added-line\n",
    );
    await assert.rejects(readFile(join(repo, "c.txt"), "utf8"), /ENOENT/u);

    // Undo Step 1 back to baseCommit: a.txt has a hand-added line -> MUST stop & warn!
    await assert.rejects(
      workspaces.undoTo(ws.id, ws.baseCommit),
      /a\.txt.*changed outside Teyrin/u,
    );
    assert.equal(
      await readFile(join(repo, "a.txt"), "utf8"),
      "a-teyrin\nhand-added-line\n",
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Finding 1 (Non-Git folder): Undo Step 2 preserves manual edits on tracked and untracked files, and Undo Step 1 stops on hand-edited file", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-f1-nongit-"));
  const folder = join(root, "folder");
  const stateDir = join(root, "state");
  try {
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(folder, { recursive: true }),
    );
    await writeFile(join(folder, "a.txt"), "a-orig\n");
    await writeFile(join(folder, "b.txt"), "b-orig\n");

    const workspaces = makeWorkspaces(stateDir);
    const ws = await workspaces.openFolder(folder, { mode: "direct" });

    // Step 1: Teyrin edits a.txt
    await workspaces.write(ws.id, "a.txt", "a-teyrin\n", "Edit a.txt");
    const c1 = workspaces.get(ws.id).checkpoints.at(-1)!.commit;

    // Manual work between Step 1 and Step 2:
    await writeFile(join(folder, "b.txt"), "b-hand-edited\n");
    await writeFile(join(folder, "hand.txt"), "hand-created\n");
    await writeFile(join(folder, "a.txt"), "a-teyrin\nhand-added-line\n");

    // Step 2: Teyrin creates c.txt
    await workspaces.write(ws.id, "c.txt", "c-teyrin\n", "Create c.txt");

    // Undo Step 2 back to C1: ONLY c.txt removed; a.txt's hand line, b.txt, and hand.txt preserved!
    await workspaces.undoTo(ws.id, c1);
    assert.equal(
      await readFile(join(folder, "b.txt"), "utf8"),
      "b-hand-edited\n",
    );
    assert.equal(
      await readFile(join(folder, "hand.txt"), "utf8"),
      "hand-created\n",
    );
    assert.equal(
      await readFile(join(folder, "a.txt"), "utf8"),
      "a-teyrin\nhand-added-line\n",
    );
    await assert.rejects(readFile(join(folder, "c.txt"), "utf8"), /ENOENT/u);

    // Undo Step 1 back to baseCommit: stops because a.txt was edited by hand!
    await assert.rejects(
      workspaces.undoTo(ws.id, ws.baseCommit),
      /a\.txt.*changed outside Teyrin/u,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Finding 6: Undo works cleanly in Git repos with * text=auto, eol=crlf, and core.autocrlf=true", async () => {
  for (const scenario of ["text-auto", "eol-crlf", "autocrlf-true"] as const) {
    const root = await mkdtemp(join(tmpdir(), `teyrin-f6-${scenario}-`));
    const repo = join(root, "repo");
    const stateDir = join(root, "state");
    try {
      await import("node:fs/promises").then((fs) =>
        fs.mkdir(repo, { recursive: true }),
      );
      git(repo, ["init", "-b", "main"]);
      git(repo, ["config", "user.name", "Test"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      if (scenario === "text-auto") {
        await writeFile(join(repo, ".gitattributes"), "* text=auto\n");
      } else if (scenario === "eol-crlf") {
        await writeFile(join(repo, ".gitattributes"), "*.txt text eol=crlf\n");
      } else {
        git(repo, ["config", "core.autocrlf", "true"]);
      }
      await writeFile(join(repo, "note.txt"), "line1\r\nline2\r\n");
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-m", "initial"]);

      const workspaces = makeWorkspaces(stateDir);
      const ws = await workspaces.openFolder(repo, { mode: "direct" });
      await workspaces.write(
        ws.id,
        "note.txt",
        "line1\r\nline2\r\nline3\r\n",
        "Update note",
      );
      await workspaces.undoTo(ws.id, ws.baseCommit);
      const restored = await readFile(join(repo, "note.txt"), "utf8");
      // Item F: Undo restores exact original CRLF bytes without switching line endings!
      assert.equal(restored, "line1\r\nline2\r\n");

      // Also verify an LF file under core.autocrlf=true stays LF byte-for-byte after Undo!
      if (scenario === "autocrlf-true") {
        await writeFile(join(repo, "unix.txt"), "alpha\nbeta\n");
        git(repo, ["add", "unix.txt"]);
        git(repo, ["commit", "-m", "add unix.txt"]);
        const ws2 = await workspaces.openFolder(repo, { mode: "direct" });
        await workspaces.write(
          ws2.id,
          "unix.txt",
          "alpha\nbeta\ngamma\n",
          "Edit unix.txt",
        );
        await workspaces.undoTo(ws2.id, ws2.baseCommit);
        const restoredUnix = await readFile(join(repo, "unix.txt"), "utf8");
        assert.equal(restoredUnix, "alpha\nbeta\n");
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }
});

test("Findings 12 & 13: HostGit respects user core.autocrlf and personal core.excludesFile without leaking other global settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-f12-f13-"));
  const repo = join(root, "repo");
  const globalCfg = join(root, "global.gitconfig");
  const personalIgnore = join(root, "personal.gitignore");
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevSystem = process.env.GIT_CONFIG_SYSTEM;
  try {
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(repo, { recursive: true }),
    );
    await writeFile(personalIgnore, "private-notes.txt\n");
    await writeFile(
      globalCfg,
      `[core]\n\tautocrlf = true\n\texcludesFile = ${personalIgnore.replace(/\\/gu, "/")}\n`,
    );

    const cfgEnv = {
      GIT_CONFIG_GLOBAL: globalCfg,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    git(repo, ["init", "-b", "main"], cfgEnv);
    git(repo, ["config", "user.name", "Test"], cfgEnv);
    git(repo, ["config", "user.email", "test@example.com"], cfgEnv);
    await writeFile(join(repo, "one.txt"), "hello\r\nworld\r\n");
    await writeFile(join(repo, "two.txt"), "foo\r\nbar\r\n");
    git(repo, ["add", "-A"], cfgEnv);
    git(repo, ["commit", "-m", "initial"], cfgEnv);

    // Create a private file ignored by the personal excludesFile.
    await writeFile(join(repo, "private-notes.txt"), "secret personal note\n");

    process.env.GIT_CONFIG_GLOBAL = globalCfg;
    process.env.GIT_CONFIG_SYSTEM = "/dev/null";
    const hostGit = new HostGit();
    const local = {
      isGitRepository: hostGit.isGitRepository.bind(hostGit),
      runLocalGit: hostGit.runLocalGit.bind(hostGit),
    };

    // Unchanged CRLF files + personally ignored file should show clean status!
    const status = await hostGitStatus(repo, local, [repo]);
    assert.doesNotMatch(status, /one\.txt/u);
    assert.doesNotMatch(status, /two\.txt/u);
    assert.doesNotMatch(status, /private-notes\.txt/u);

    // Edit ONLY one.txt and commit -> commit must include ONLY one.txt (never two.txt or private-notes.txt)!
    await writeFile(join(repo, "one.txt"), "hello\r\nworld\r\nedited\r\n");
    await hostGitCommit(repo, "edit one", local, [repo]);
    const committedFiles = git(
      repo,
      ["show", "--pretty=", "--name-only", "HEAD"],
      cfgEnv,
    )
      .trim()
      .split(/\r?\n/u);
    assert.deepEqual(committedFiles, ["one.txt"]);
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
    else process.env.GIT_CONFIG_SYSTEM = prevSystem;
    await rm(root, { force: true, recursive: true });
  }
});

test("0.10.13 Issues 5 & 8: executable permissions survive delete+undo, normal LF & ignored .env write zero raw copies, unlink cleans .git artifacts, and fast pre-step still preserves manual edits", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-01013-undo-"));
  const repo = join(root, "repo");
  const { chmod, mkdir, readdir, stat } = await import("node:fs/promises");
  try {
    await mkdir(repo, { recursive: true });
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    git(repo, ["config", "user.name", "Test"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    await writeFile(join(repo, ".gitignore"), ".env\n");
    await writeFile(join(repo, "app.ts"), "export const v = 1;\n");
    await writeFile(join(repo, "manual.ts"), "export const m = 1;\n");
    await writeFile(join(repo, "run.sh"), "#!/bin/sh\necho ok\n");
    if (process.platform !== "win32") {
      await chmod(join(repo, "run.sh"), 0o755);
    }
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "initial"]);

    // Ignored secret file MUST NEVER be copied into .git/teyrin-prestep-raw!
    await writeFile(join(repo, ".env"), "SECRET_API_KEY=do-not-copy\n");

    const workspaces = makeWorkspaces(join(root, "state"));
    const ws = await workspaces.openFolder(repo, { mode: "direct" });

    // Edit normal LF file + edit ignored .env -> ZERO raw pre-step files should be created!
    await workspaces.write(
      ws.id,
      "app.ts",
      "export const v = 2;\n",
      "Edit app.ts",
    );
    await workspaces.write(
      ws.id,
      ".env",
      "SECRET_API_KEY=changed\n",
      "Edit .env",
    );
    const rawDir = join(repo, ".git", "teyrin-prestep-raw");
    const rawEntries = await readdir(rawDir).catch(() => [] as string[]);
    assert.equal(
      rawEntries.length,
      0,
      "Normal LF edits and .gitignore-ignored files must write zero raw pre-step copies",
    );

    // Manual edit between Teyrin steps must still be detected by fast pre-step check and preserved across Undo!
    await writeFile(join(repo, "manual.ts"), "export const m = 999;\n");
    await workspaces.write(
      ws.id,
      "app.ts",
      "export const v = 3;\n",
      "Edit app.ts again",
    );
    const afterManual = workspaces.get(ws.id);
    const secondAppCp = afterManual.checkpoints.at(-2)!;
    await workspaces.undoTo(ws.id, secondAppCp.commit);
    assert.equal(
      await readFile(join(repo, "app.ts"), "utf8"),
      "export const v = 2;\n",
    );
    assert.equal(
      await readFile(join(repo, "manual.ts"), "utf8"),
      "export const m = 999;\n",
      "Manual edit made outside Teyrin must survive Undo even with warm checkpoint fast-path",
    );

    // Delete executable script then Undo -> executable permission (0o755) must survive!
    await workspaces.deletePath(ws.id, "run.sh", "Delete run.sh");
    await workspaces.undoTo(ws.id, secondAppCp.commit);
    const restoredScript = await readFile(join(repo, "run.sh"), "utf8");
    assert.equal(restoredScript, "#!/bin/sh\necho ok\n");
    if (process.platform !== "win32") {
      const info = await stat(join(repo, "run.sh"));
      assert.equal(
        info.mode & 0o111,
        0o111,
        "Executable script must keep 0o755 execute bits after delete + undo",
      );
    }

    // Unlinking the workspace cleans up all Teyrin helper files under .git!
    await workspaces.remove(ws.id);
    const warmExists = await stat(
      join(repo, ".git", "teyrin-checkpoint-warm-index"),
    )
      .then(() => true)
      .catch(() => false);
    const rawExists = await stat(rawDir)
      .then(() => true)
      .catch(() => false);
    assert.equal(warmExists, false);
    assert.equal(rawExists, false);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
