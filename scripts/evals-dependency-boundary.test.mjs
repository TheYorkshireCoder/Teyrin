import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  EVAL_PACKAGE_NAME,
  assertProductionDoesNotImportEvals,
  findProductionEvalReferences,
} from "./check-eval-dependency-boundary.mjs";

test("production packages cannot import the eval package or its directory", () => {
  assert.doesNotThrow(() => assertProductionDoesNotImportEvals());
});

test("dependency boundary detects package and relative eval imports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-eval-boundary-"));
  t.after(async () => {
    await rm(root, { force: true, recursive: true });
  });
  await mkdir(join(root, "apps", "desktop", "src"), { recursive: true });
  await mkdir(join(root, "packages", "evals"), { recursive: true });
  await writeFile(
    join(root, "apps", "desktop", "src", "package-import.ts"),
    'import "' + EVAL_PACKAGE_NAME + '";\n',
    "utf8",
  );
  await writeFile(
    join(root, "apps", "desktop", "src", "relative-import.ts"),
    'import "../../../packages/evals/src/index.js";\n',
    "utf8",
  );
  assert.deepEqual(findProductionEvalReferences(root), [
    "apps/desktop/src/package-import.ts",
    "apps/desktop/src/relative-import.ts",
  ]);
  assert.throws(
    () => assertProductionDoesNotImportEvals(root),
    /Production packages must not import/,
  );
});

test("the private eval package may depend on existing production runtimes", async () => {
  const manifest = JSON.parse(
    await readFile(
      new URL("../packages/evals/package.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(manifest.dependencies["@teyrin/chat-runtime"], "workspace:*");
});
