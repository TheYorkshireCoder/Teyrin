import assert from "node:assert/strict";
import test from "node:test";

import {
  createDeveloperMutationIdempotencyKey,
  createDeveloperRecoveryIdempotencyKey,
} from "../src/main/developer-idempotency.js";

test("developer mutation keys stay inside the canonical local-state identifier bound", () => {
  const first = createDeveloperMutationIdempotencyKey("disconnect_grant");
  const second = createDeveloperMutationIdempotencyKey("disconnect_grant");
  assert.match(first, /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
  assert.ok(first.length <= 128);
  assert.notEqual(first, second);
});

test("developer mutation keys reject unsafe action labels", () => {
  assert.throws(
    () => createDeveloperMutationIdempotencyKey("disconnect grant"),
    /safe identifier/u,
  );
});

test("recovery keys never embed oversized legacy connection identifiers", () => {
  const legacyConnectionId = `legacy_${"a".repeat(120)}`;
  const first = createDeveloperRecoveryIdempotencyKey(
    "github_reconcile_revoke",
    `github_reconcile_journal:${legacyConnectionId}`,
  );
  const repeated = createDeveloperRecoveryIdempotencyKey(
    "github_reconcile_revoke",
    `github_reconcile_journal:${legacyConnectionId}`,
  );
  const changed = createDeveloperRecoveryIdempotencyKey(
    "github_reconcile_revoke",
    `github_reconcile_journal:${legacyConnectionId}_other`,
  );
  assert.match(first, /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
  assert.equal(first, repeated);
  assert.notEqual(first, changed);
  assert.ok(first.length <= 128);
});
