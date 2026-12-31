/*
 * Loaded before a package's tests (node --import). Everything they put in the
 * temporary folder goes into one folder that is deleted when the run ends. A
 * run left about 180 MB behind before, which in four days filled a Mac's disk.
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PREFIX = "teyrin-tests-";
const DAY_MS = 24 * 60 * 60 * 1_000;

// The test runner starts one process a file, and they share its folder.
if (!process.env.TEYRIN_TEST_TEMP) {
  const root = tmpdir();
  // A run that was stopped part way could not tidy up after itself.
  for (const name of readdirSync(root)) {
    if (!name.startsWith(PREFIX)) continue;
    const path = join(root, name);
    try {
      if (Date.now() - statSync(path).mtimeMs > DAY_MS) remove(path);
    } catch {
      // Another run removed it first.
    }
  }
  const folder = mkdtempSync(join(root, PREFIX));
  process.env.TEYRIN_TEST_TEMP = folder;
  for (const name of ["TMPDIR", "TEMP", "TMP"]) process.env[name] = folder;
  process.on("exit", () => {
    try {
      remove(folder);
    } catch {
      // Tidying up must never turn a passing run into a failing one.
    }
  });
}

function remove(path) {
  rmSync(path, { force: true, maxRetries: 3, recursive: true });
}
