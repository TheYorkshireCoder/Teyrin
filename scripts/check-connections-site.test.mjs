import assert from "node:assert/strict";
import test from "node:test";
import { auditConnectionsSite } from "./check-connections-site.mjs";

test("site/connections.html names every connector ID from connector-directory.ts with matching count", () => {
  const result = auditConnectionsSite();
  assert.equal(
    result.missing.length,
    0,
    `Missing connector(s) on site/connections.html: ${result.missing.join(", ")}`,
  );
  assert.equal(
    result.countMismatches.length,
    0,
    `Advertised count mismatch (directory has ${result.totalDirectoryIds}): ${result.countMismatches.join(", ")}`,
  );
});
