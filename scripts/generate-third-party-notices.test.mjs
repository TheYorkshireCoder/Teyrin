import assert from "node:assert/strict";
import test from "node:test";

import {
  auditThirdPartyNotices,
  collectWorkspaceDependencies,
} from "./generate-third-party-notices.mjs";

test("auditThirdPartyNotices detects missing runtime packages and reports ledger gaps", () => {
  const deps = {
    runtimeDependencies: [
      { name: "marked", versions: ["18.4.0"], workspaces: ["@teyrin/desktop"] },
      {
        name: "unrecorded-pkg",
        versions: ["1.0.0"],
        workspaces: ["@teyrin/desktop"],
      },
    ],
    devDependencies: [
      { name: "eslint", versions: ["10.8.1"], workspaces: ["teyrin"] },
    ],
  };

  const failing = auditThirdPartyNotices({
    dependencies: deps,
    ledgerText: "| `marked` | 18.4.0 | MIT |",
    noticesText: "| `marked` | 18.4.0 | MIT |",
  });
  assert.equal(failing.ok, false);
  assert.deepEqual(failing.missingInNotices, ["unrecorded-pkg"]);
  assert.deepEqual(failing.missingInLedger, ["unrecorded-pkg"]);

  const passing = auditThirdPartyNotices({
    dependencies: deps,
    ledgerText: "| `marked` | 18.4.0 |\n| `unrecorded-pkg` | 1.0.0 |",
    noticesText: "| `marked` | 18.4.0 |\n| `unrecorded-pkg` | 1.0.0 |",
  });
  assert.equal(passing.ok, true);
  assert.deepEqual(passing.missingInNotices, []);
  assert.deepEqual(passing.missingInLedger, []);
});

test("collectWorkspaceDependencies scans Teyrin monorepo manifests cleanly", () => {
  const deps = collectWorkspaceDependencies();
  assert.ok(deps.runtimeDependencies.length >= 10);
  assert.ok(
    deps.runtimeDependencies.every((dep) => !dep.name.startsWith("@teyrin/")),
  );
  const report = auditThirdPartyNotices({ dependencies: deps });
  assert.equal(
    report.ok,
    true,
    `Missing in THIRD_PARTY_NOTICES.md: ${report.missingInNotices.join(", ")}`,
  );
});
