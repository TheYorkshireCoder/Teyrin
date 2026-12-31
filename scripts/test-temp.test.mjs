import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("a test run leaves nothing behind, whether it passes or fails", () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-temp-check-"));
  try {
    const stopped = join(root, "teyrin-tests-stopped");
    const running = join(root, "teyrin-tests-running");
    const other = join(root, "somebody-else");
    for (const path of [stopped, running, other]) mkdirSync(path);
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1_000);
    for (const path of [stopped, other]) utimesSync(path, old, old);

    const where = join(root, "where.txt");
    for (const outcome of ["pass", "fail"]) {
      const file = join(root, `${outcome}.test.mjs`);
      writeFileSync(
        file,
        `import { mkdtempSync, writeFileSync } from "node:fs";
         import { tmpdir } from "node:os";
         import { join } from "node:path";
         import test from "node:test";
         test("leaves a file", () => {
           const folder = mkdtempSync(join(tmpdir(), "left-"));
           writeFileSync(join(folder, "data"), "x");
           writeFileSync(${JSON.stringify(where)}, folder);
           if (${outcome === "fail"}) throw new Error("on purpose");
         });`,
      );
      const env = { ...process.env, TEMP: root, TMP: root, TMPDIR: root };
      delete env.NODE_TEST_CONTEXT;
      delete env.TEYRIN_TEST_TEMP;
      const run = spawnSync(
        process.execPath,
        [
          "--import",
          new URL("./test-temp.mjs", import.meta.url).href,
          "--test",
          file,
        ],
        { encoding: "utf8", env },
      );
      assert.equal(run.status, outcome === "pass" ? 0 : 1, run.stdout);
      assert.ok(existsSync(where), "the test wrote somewhere");
      rmSync(where);
    }
    assert.deepEqual(readdirSync(root).sort(), [
      "fail.test.mjs",
      "pass.test.mjs",
      "somebody-else",
      "teyrin-tests-running",
    ]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
