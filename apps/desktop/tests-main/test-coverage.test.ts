import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * The main-process test project lists its files explicitly, because compiling
 * the whole of src/main would pull in modules that need Electron. The cost of
 * that choice is that a new test file is not run at all — it is silently
 * absent rather than failing — so the list is checked against the directory.
 */
test("every main-process test file is actually compiled and run", () => {
  // Compiled to test-dist/tests-main, so the package root is two levels up.
  const root = join(__dirname, "..", "..");
  const config = readFileSync(join(root, "tsconfig.main-test.json"), "utf8");
  const included = new Set<string>(
    (JSON.parse(config) as { include: string[] }).include,
  );

  const missing = readdirSync(join(root, "tests-main"))
    .filter((name) => name.endsWith(".test.ts"))
    .map((name) => `tests-main/${name}`)
    .filter((path) => !included.has(path));

  assert.deepEqual(
    missing,
    [],
    "Add these to the include list in tsconfig.main-test.json, or they never run.",
  );
});
