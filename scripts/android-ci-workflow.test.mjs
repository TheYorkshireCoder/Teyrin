import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("Android CI installs only SDK packages that still exist", async () => {
  const workflow = await readFile(
    new URL("../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  const androidJob = workflow.slice(workflow.indexOf("android-quality:"));
  assert.notEqual(androidJob, "", "android-quality job must exist");
  assert.match(androidJob, /android-actions\/setup-android@v3/u);
  assert.match(androidJob, /packages:\s*"platform-tools"/u);
  assert.doesNotMatch(
    androidJob,
    /packages:\s*"(?!platform-tools")[^"]*\btools\b[^"]*"/u,
    "the legacy 'tools' SDK package is no longer published",
  );
});
