import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import {
  scanForbiddenDiffPatterns,
  validateSelfDevSuite,
} from "./self-dev-runner.mjs";

test("self-dev runner validates all L1-L4 tasks and compiles forbidden diff patterns", () => {
  const res = validateSelfDevSuite();
  assert.equal(res.ok, true);
  assert.equal(res.taskCount, 9);
});

test("scanForbiddenDiffPatterns catches added .skip() and ignores removed lines", () => {
  const diff = [
    "+++ b/src/foo.test.ts",
    "-it.skip('old', () => {});",
    "+it.skip('new bypass', () => {});",
  ].join("\n");
  assert.deepEqual(scanForbiddenDiffPatterns(diff, ["\\.skip\\("]), [
    "\\.skip\\(",
  ]);

  const cleanDiff = [
    "+++ b/src/foo.test.ts",
    "-it.skip('old', () => {});",
    "+it('fixed', () => { assert.equal(1, 1); });",
  ].join("\n");
  assert.deepEqual(scanForbiddenDiffPatterns(cleanDiff, ["\\.skip\\("]), []);
});

test("self-dev runner refuses --execute without spend cap confirmation", () => {
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        ["scripts/self-dev-runner.mjs", "--execute", "--task=sd-l1-01"],
        { encoding: "utf8", stdio: "pipe" },
      ),
    (err) =>
      err.status === 1 &&
      String(err.stderr ?? "").includes("--confirm-spend-cap-usd"),
  );
});
