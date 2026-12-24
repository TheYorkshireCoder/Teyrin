import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildSingleHunkPatch,
  convertPatchBodyToCrlf,
  parseUnifiedDiff,
} from "../src/main/code-diff.js";

test("bare patches keep marker-looking content inside a hunk and parse the next file", () => {
  const patch = [
    "--- a/note.txt",
    "+++ b/note.txt",
    "@@ -1,2 +1,2 @@",
    "--- old",
    "+++ new",
    " context",
    "",
    "--- a/other.txt",
    "+++ b/other.txt",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "",
  ].join("\n");
  const files = parseUnifiedDiff(patch);
  assert.deepEqual(
    files.map((file) => file.displayPath),
    ["note.txt", "other.txt"],
  );
  assert.deepEqual(
    files[0]!.hunks[0]!.lines.map(({ type, text }) => [type, text]),
    [
      ["del", "-- old"],
      ["add", "++ new"],
      ["context", "context"],
    ],
  );
});

function git(cwd: string, args: string[], input?: string): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_AUTHOR_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
    },
    ...(input !== undefined ? { input } : {}),
    windowsHide: true,
  });
  assert.equal(
    result.status,
    0,
    `git ${args.join(" ")} failed: ${result.stderr || result.stdout}`,
  );
  return result.stdout;
}

test("parseUnifiedDiff handles empty input and leading --stat prefix", () => {
  assert.deepEqual(parseUnifiedDiff(""), []);
  assert.deepEqual(parseUnifiedDiff("   \n\n  "), []);

  const withStat = [
    " calc.py | 4 ++--",
    " 1 file changed, 2 insertions(+), 2 deletions(-)",
    "",
    "diff --git a/calc.py b/calc.py",
    "index 1111111..2222222 100644",
    "--- a/calc.py",
    "+++ b/calc.py",
    "@@ -1,3 +1,3 @@",
    " def add(a, b):",
    "-    return a - b",
    "+    return a + b",
    " ",
    "",
  ].join("\n");

  const files = parseUnifiedDiff(withStat);
  assert.equal(files.length, 1);
  const file = files[0]!;
  assert.equal(file.displayPath, "calc.py");
  assert.equal(file.oldPath, "calc.py");
  assert.equal(file.newPath, "calc.py");
  assert.equal(file.status, "modified");
  assert.equal(file.additions, 1);
  assert.equal(file.deletions, 1);
  assert.equal(file.hunks.length, 1);
  assert.equal(file.headers[0], "diff --git a/calc.py b/calc.py");
  assert.ok(file.headers.includes("--- a/calc.py"));
  assert.ok(file.headers.includes("+++ b/calc.py"));
  assert.match(file.id, /^file_[a-f0-9]{12}$/u);

  const hunk = file.hunks[0]!;
  assert.equal(hunk.index, 0);
  assert.equal(hunk.oldStart, 1);
  assert.equal(hunk.oldLines, 3);
  assert.equal(hunk.newStart, 1);
  assert.equal(hunk.newLines, 3);
  assert.deepEqual(
    hunk.lines.map((line) => ({
      newLine: line.newLine,
      oldLine: line.oldLine,
      text: line.text,
      type: line.type,
    })),
    [
      { newLine: 1, oldLine: 1, text: "def add(a, b):", type: "context" },
      { newLine: undefined, oldLine: 2, text: "    return a - b", type: "del" },
      { newLine: 2, oldLine: undefined, text: "    return a + b", type: "add" },
      { newLine: 3, oldLine: 3, text: "", type: "context" },
    ],
  );
  // Deterministic ID across repeated parses.
  assert.equal(parseUnifiedDiff(withStat)[0]!.id, file.id);
});

test("parseUnifiedDiff handles added, deleted, renamed, binary, quoted, and no-newline files", () => {
  const raw = [
    "diff --git a/added.txt b/added.txt",
    "new file mode 100644",
    "index 0000000..1234567",
    "--- /dev/null",
    "+++ b/added.txt",
    "@@ -0,0 +1,2 @@",
    "+hello",
    "+world",
    "\\ No newline at end of file",
    "diff --git a/gone.txt b/gone.txt",
    "deleted file mode 100644",
    "index 1234567..0000000",
    "--- a/gone.txt",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-bye",
    "diff --git a/old name.txt b/new name.txt",
    "similarity index 80%",
    "rename from old name.txt",
    "rename to new name.txt",
    "index 1111111..2222222 100644",
    "--- a/old name.txt",
    "+++ b/new name.txt",
    "@@ -1,2 +1,2 @@",
    " keep",
    "-old",
    "+new",
    "diff --git a/logo.png b/logo.png",
    "new file mode 100644",
    "index 0000000..abcdef0",
    "Binary files /dev/null and b/logo.png differ",
    "diff --git a/empty.txt b/empty.txt",
    "new file mode 100644",
    "index 0000000..e69de29",
    "",
  ].join("\n");

  const files = parseUnifiedDiff(raw);
  assert.equal(files.length, 5);

  const [added, deleted, renamed, binary, empty] = files;
  assert.equal(added!.status, "added");
  assert.equal(added!.oldPath, "/dev/null");
  assert.equal(added!.newPath, "added.txt");
  assert.equal(added!.displayPath, "added.txt");
  assert.equal(added!.additions, 2);
  assert.equal(added!.deletions, 0);
  assert.equal(added!.hunks[0]!.lines[2]!.type, "meta");
  assert.equal(added!.hunks[0]!.lines[2]!.text, "\\ No newline at end of file");

  assert.equal(deleted!.status, "deleted");
  assert.equal(deleted!.oldPath, "gone.txt");
  assert.equal(deleted!.newPath, "/dev/null");
  assert.equal(deleted!.displayPath, "gone.txt");
  assert.equal(deleted!.deletions, 1);

  assert.equal(renamed!.status, "renamed");
  assert.equal(renamed!.oldPath, "old name.txt");
  assert.equal(renamed!.newPath, "new name.txt");
  assert.equal(renamed!.displayPath, "new name.txt");
  assert.equal(renamed!.additions, 1);
  assert.equal(renamed!.deletions, 1);

  assert.equal(binary!.status, "binary");
  assert.equal(binary!.oldPath, "/dev/null");
  assert.equal(binary!.newPath, "logo.png");
  assert.equal(binary!.hunks.length, 0);
  assert.throws(() => buildSingleHunkPatch(binary!, 0), /binary/iu);

  assert.equal(empty!.status, "added");
  assert.equal(empty!.oldPath, "/dev/null");
  assert.equal(empty!.newPath, "empty.txt");
  assert.equal(empty!.hunks.length, 0);
  assert.throws(() => buildSingleHunkPatch(empty!, 0), /out of range/iu);
});

test("buildSingleHunkPatch reverses individual hunks cleanly with real git apply -R", () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-diff-test-"));
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "core.autocrlf", "false"]);
    const baseLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    writeFileSync(join(dir, "multi.txt"), `${baseLines.join("\n")}\n`, "utf8");
    writeFileSync(join(dir, "remove-me.txt"), "keep this\n", "utf8");
    writeFileSync(join(dir, "no-nl.txt"), "original", "utf8");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "init"]);

    // Modify two distant regions of multi.txt, add a file, delete a file, and edit no-nl.txt.
    const edited = [...baseLines];
    edited[1] = "line 2 CHANGED";
    edited[17] = "line 18 CHANGED";
    writeFileSync(join(dir, "multi.txt"), `${edited.join("\n")}\n`, "utf8");
    writeFileSync(join(dir, "created.txt"), "brand new\n", "utf8");
    rmSync(join(dir, "remove-me.txt"));
    writeFileSync(join(dir, "no-nl.txt"), "changed", "utf8");

    git(dir, ["add", "-A"]);
    const rawDiff = git(dir, ["diff", "--cached"]);
    const files = parseUnifiedDiff(rawDiff);

    const multi = files.find((f) => f.displayPath === "multi.txt")!;
    assert.equal(multi.hunks.length, 2);

    // Revert ONLY the second hunk (index 1) while leaving hunk 0 intact.
    const hunk1Patch = buildSingleHunkPatch(multi, 1);
    assert.equal(hunk1Patch, multi.hunks[1]!.rawPatch);
    git(
      dir,
      ["apply", "-R", "--whitespace=nowarn", "--recount", "-"],
      hunk1Patch,
    );

    const afterMulti = readFileSync(join(dir, "multi.txt"), "utf8");
    assert.match(afterMulti, /line 2 CHANGED/u);
    assert.doesNotMatch(afterMulti, /line 18 CHANGED/u);
    assert.match(afterMulti, /line 18\r?\n/u);

    // Revert the newly added file via its single-hunk patch.
    const created = files.find((f) => f.displayPath === "created.txt")!;
    git(
      dir,
      ["apply", "-R", "--whitespace=nowarn", "--recount", "-"],
      buildSingleHunkPatch(created, 0),
    );
    assert.throws(() => readFileSync(join(dir, "created.txt")));

    // Revert the deleted file via its single-hunk patch.
    const deleted = files.find((f) => f.displayPath === "remove-me.txt")!;
    git(
      dir,
      ["apply", "-R", "--whitespace=nowarn", "--recount", "-"],
      buildSingleHunkPatch(deleted, 0),
    );
    assert.equal(
      readFileSync(join(dir, "remove-me.txt"), "utf8"),
      "keep this\n",
    );

    // Revert the no-newline file via its single-hunk patch.
    const noNl = files.find((f) => f.displayPath === "no-nl.txt")!;
    git(
      dir,
      ["apply", "-R", "--whitespace=nowarn", "--recount", "-"],
      buildSingleHunkPatch(noNl, 0),
    );
    assert.equal(readFileSync(join(dir, "no-nl.txt"), "utf8"), "original");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("parseUnifiedDiff marks deleted binary files as deleted with valid oldPath", () => {
  const raw = [
    "diff --git a/assets/old.png b/assets/old.png",
    "deleted file mode 100644",
    "index abcdef0..0000000",
    "Binary files a/assets/old.png and /dev/null differ",
    "diff --git a/assets/bin2.dat b/assets/bin2.dat",
    "deleted file mode 100644",
    "index 1111111..0000000",
    "GIT binary patch",
    "literal 0",
    "HcmV?d00001",
    "",
  ].join("\n");

  const files = parseUnifiedDiff(raw);
  assert.equal(files.length, 2);
  for (const [idx, expected] of [
    [0, "assets/old.png"],
    [1, "assets/bin2.dat"],
  ] as const) {
    const file = files[idx]!;
    assert.equal(file.status, "deleted");
    assert.equal(file.oldPath, expected);
    assert.equal(file.newPath, "/dev/null");
    assert.equal(file.displayPath, expected);
    assert.equal(file.hunks.length, 0);
  }
});

test("convertPatchBodyToCrlf reverses single hunks on CRLF files cleanly with real git apply -R", () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-diff-crlf-"));
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "core.autocrlf", "false"]);
    const baseLines = Array.from({ length: 16 }, (_, i) => `row ${i + 1}`);
    writeFileSync(
      join(dir, "win.txt"),
      `${baseLines.join("\r\n")}\r\n`,
      "utf8",
    );
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "init"]);

    const edited = [...baseLines];
    edited[1] = "row 2 EDITED";
    edited[14] = "row 15 EDITED";
    writeFileSync(join(dir, "win.txt"), `${edited.join("\r\n")}\r\n`, "utf8");
    git(dir, ["add", "-A"]);
    const rawDiff = git(dir, ["diff", "--cached"]);
    const parsed = parseUnifiedDiff(rawDiff);
    const win = parsed[0]!;
    assert.equal(win.hunks.length, 2);

    const crlfPatch = buildSingleHunkPatch(win, 1, { crlf: true });
    assert.equal(crlfPatch, convertPatchBodyToCrlf(win.hunks[1]!.rawPatch));
    // Headers remain LF while hunk content lines are CRLF.
    assert.ok(crlfPatch.includes("+++ b/win.txt\n@@ "));
    assert.ok(crlfPatch.includes("+row 15 EDITED\r\n"));

    git(
      dir,
      ["apply", "-R", "--whitespace=nowarn", "--recount", "-"],
      crlfPatch,
    );
    const after = readFileSync(join(dir, "win.txt"), "utf8");
    assert.ok(after.includes("row 2 EDITED\r\n"));
    assert.ok(after.includes("row 15\r\n"));
    assert.ok(!after.includes("row 15 EDITED"));
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
