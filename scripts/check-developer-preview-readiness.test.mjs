import assert from "node:assert/strict";
import test from "node:test";

import {
  findForbiddenDeveloperPreviewEntries,
  verifyCodesignSummaryText,
} from "./check-developer-preview-readiness.mjs";

test("findForbiddenDeveloperPreviewEntries flags private databases, env files, and secure directories", () => {
  assert.deepEqual(
    findForbiddenDeveloperPreviewEntries([
      "dist/main/main.js",
      "dist/renderer/index.html",
      "node_modules/better-sqlite3/build/Release/better_sqlite3.node",
    ]),
    [],
  );

  const flagged = findForbiddenDeveloperPreviewEntries([
    ".env",
    "apps/desktop/.env.local",
    "secure/state.sqlite",
    "credentials.json",
    "dist/main/main.js",
  ]);
  assert.deepEqual(flagged, [
    ".env",
    "apps/desktop/.env.local",
    "secure/state.sqlite",
    "credentials.json",
  ]);
});

test("verifyCodesignSummaryText requires Developer ID authority and hardened runtime flag", () => {
  const valid = verifyCodesignSummaryText(
    [
      "Identifier=com.teyrin.desktop",
      "Flags=0x10000(runtime)",
      "Authority=Developer ID Application: Example Team (TEAMID1234)",
      "Authority=Developer ID Certification Authority",
    ].join("\n"),
  );
  assert.equal(valid.ok, true);
  assert.equal(valid.hasAuthority, true);
  assert.equal(valid.hasRuntimeFlag, true);

  const noRuntime = verifyCodesignSummaryText(
    "Authority=Developer ID Application: Example\nFlags=0x0(none)\n",
  );
  assert.equal(noRuntime.ok, false);
});
