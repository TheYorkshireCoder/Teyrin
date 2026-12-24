import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { newProjectFolderName } from "../src/main/code-tools.js";
import {
  asksToBuildSomethingNew,
  checkOpenableFolder,
  findLocalRepositories,
  mentionsCodebaseWork,
  parseOriginUrl,
  redactRemoteUrl,
} from "../src/main/local-repo-finder.js";

async function repo(path: string, origin?: string): Promise<void> {
  await mkdir(join(path, ".git"), { recursive: true });
  await writeFile(
    join(path, ".git", "config"),
    origin
      ? `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${origin}\n`
      : "",
  );
}

test("finds a project by name across the development folders, best match first", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "teyrin-finder-")));
  try {
    await repo(
      join(home, "Developer", "AlphaLab"),
      "https://x-access-token:ghp_secret@github.com/acme/alpha-lab.git",
    );
    await repo(join(home, "Projects", "clients", "alphalab-site"));
    await repo(
      join(home, "code", "renamed"),
      "git@github.com:acme/alpha_lab.git",
    );
    await mkdir(join(home, "Developer", "node_modules", "alphalab"), {
      recursive: true,
    });
    await mkdir(join(home, ".hidden", "AlphaLab"), { recursive: true });
    await mkdir(join(home, "Library", "AlphaLab"), { recursive: true });
    // A folder nested inside a repository is not searched.
    await mkdir(join(home, "Developer", "AlphaLab", "packages", "alphalab"), {
      recursive: true,
    });

    const matches = await findLocalRepositories("alpha lab", { home });
    assert.deepEqual(
      matches.map((match) => [match.path, match.score]),
      [
        [join(home, "Developer", "AlphaLab"), 3],
        [join(home, "code", "renamed"), 2],
        [join(home, "Projects", "clients", "alphalab-site"), 1],
      ],
    );
    assert.equal(
      matches[0]!.remoteUrl,
      "https://github.com/acme/alpha-lab.git",
      "credentials in a remote URL never reach the model",
    );
    assert.deepEqual(await findLocalRepositories("", { home }), []);
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});

test("only real folders inside home, outside Library and hidden folders, can be opened", async () => {
  const home = await mkdtemp(join(tmpdir(), "teyrin-finder-open-"));
  try {
    await mkdir(join(home, "Developer", "AlphaLab"), { recursive: true });
    await mkdir(join(home, "Library", "Keys"), { recursive: true });
    await mkdir(join(home, ".ssh"), { recursive: true });
    await writeFile(join(home, "notes.txt"), "x");
    const outside = await mkdtemp(join(tmpdir(), "teyrin-finder-outside-"));
    await symlink(
      outside,
      join(home, "Developer", "escape"),
      process.platform === "win32" ? "junction" : "dir",
    );

    assert.ok(
      "path" in
        (await checkOpenableFolder(join(home, "Developer", "AlphaLab"), home)),
    );
    for (const bad of [
      home,
      join(home, "Library", "Keys"),
      join(home, ".ssh"),
      join(home, "notes.txt"),
      join(home, "missing"),
      join(home, "Developer", "escape"),
      "Developer/AlphaLab",
    ]) {
      assert.ok("reason" in (await checkOpenableFolder(bad, home)), bad);
    }
    await rm(outside, { force: true, recursive: true });
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});

test("origin URLs are parsed and redacted", () => {
  assert.equal(
    parseOriginUrl(
      '[remote "upstream"]\n\turl = https://a/b\n[remote "origin"]\n\turl = https://u:p@github.com/o/r\n',
    ),
    "https://github.com/o/r",
  );
  assert.equal(parseOriginUrl("[core]\n"), undefined);
  assert.equal(
    redactRemoteUrl("git@github.com:o/r.git"),
    "git@github.com:o/r.git",
  );
});

test("the folder finder is offered only when a chat sounds like codebase work", () => {
  for (const prompt of [
    "review alphalab codebase",
    "Review the AlphaLab repo",
    "can you work on teyrin and fix the login bug",
    "open my FieldRadar project",
  ]) {
    assert.equal(mentionsCodebaseWork(prompt), true, prompt);
  }
  for (const prompt of [
    "Tell me a fun fact about penguins.",
    "Read the latest SampleApp roadmap",
    "What's the weather tomorrow?",
  ]) {
    assert.equal(mentionsCodebaseWork(prompt), false, prompt);
  }
});

test("a request to build something new is told apart from questions and work on an existing project", () => {
  for (const prompt of [
    "Build me a simple habit tracker app",
    "make a website for my bakery",
    "Can you create a quiz game for my kids?",
    "write a script that renames my photos",
    "I want you to design a landing page for my course",
  ]) {
    assert.equal(asksToBuildSomethingNew(prompt), true, prompt);
  }
  for (const prompt of [
    "What is a habit tracker?",
    "How do websites work?",
    "Review the alphalab codebase",
    "Summarise this article for me",
  ]) {
    assert.equal(asksToBuildSomethingNew(prompt), false, prompt);
  }
});

test("a new project's folder name is short, plain and never empty", () => {
  assert.equal(newProjectFolderName("Habit Tracker"), "habit-tracker");
  assert.equal(newProjectFolderName("  Café Menu!! v2 "), "cafe-menu-v2");
  assert.equal(newProjectFolderName("../../etc"), "etc");
  assert.equal(newProjectFolderName("***"), "new-project");
  assert.ok(newProjectFolderName("x".repeat(200)).length <= 48);
});

test("L2: ignores symlinked .git/config, strips query strings in redactRemoteUrl, and blocks lowercase library", async () => {
  assert.equal(
    redactRemoteUrl(
      "https://token@github.com/acme/repo.git?private_token=secret&x=1",
    ),
    "https://github.com/acme/repo.git",
  );
  assert.equal(
    redactRemoteUrl("https://github.com/acme/repo.git?token=abc"),
    "https://github.com/acme/repo.git",
  );

  const home = await realpath(
    await mkdtemp(join(tmpdir(), "teyrin-l2-finder-")),
  );
  try {
    const secretFile = join(home, "secret.txt");
    await writeFile(
      secretFile,
      '[remote "origin"]\n\turl = https://leaked.example/secret/repo.git\n',
    );
    const symlinkGitRepo = join(home, "Developer", "SymlinkGit");
    await mkdir(join(symlinkGitRepo, ".git"), { recursive: true });
    let createdFileSymlink = true;
    try {
      await symlink(secretFile, join(symlinkGitRepo, ".git", "config"));
    } catch (error) {
      if (
        process.platform === "win32" &&
        (error as NodeJS.ErrnoException).code === "EPERM"
      ) {
        createdFileSymlink = false;
      } else {
        throw error;
      }
    }

    const symlinkDotGitRepo = join(home, "Developer", "SymlinkDotGit");
    await mkdir(symlinkDotGitRepo, { recursive: true });
    await symlink(
      join(symlinkGitRepo, ".git"),
      join(symlinkDotGitRepo, ".git"),
      process.platform === "win32" ? "junction" : "dir",
    );

    if (createdFileSymlink) {
      const matches = await findLocalRepositories("symlinkgit", { home });
      assert.equal(matches.length, 1);
      assert.equal(matches[0]!.remoteUrl, undefined);
    }

    const dotGitMatches = await findLocalRepositories("symlinkdotgit", {
      home,
    });
    assert.equal(dotGitMatches.length, 1);
    assert.equal(dotGitMatches[0]!.isGit, false);

    // Case-insensitive "library" folder is also blocked.
    await mkdir(join(home, "library", "Keys"), { recursive: true });
    assert.ok(
      "reason" in
        (await checkOpenableFolder(join(home, "library", "Keys"), home)),
    );
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});
