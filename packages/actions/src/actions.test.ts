import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { CanonicalScopeV2 } from "@teyrin/contracts";
import { LocalStateStore } from "@teyrin/local-state";

import {
  ActionConflictError,
  ActionPolicyError,
  TrustedActionRepositoryV1,
} from "./index.js";

const scope: CanonicalScopeV2 = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
};
const authority = { deviceId: "device_1", sessionEpoch: 1, scope };

function fixture(now = new Date("2026-08-14T09:00:00.000Z")) {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-actions-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: randomBytes(32),
        keyId: createHash("sha256")
          .update(directory)
          .digest("hex")
          .slice(0, 24),
      }),
    },
    profileId: "founder_alpha",
  });
  return {
    close: () => {
      store.close();
      rmSync(directory, { force: true, recursive: true });
    },
    repository: new TrustedActionRepositoryV1(store, scope, () => now),
    store,
  };
}

function draft(idempotencyKey = "request_1") {
  return {
    destinationLabel: "Test recipient <recipient@example.test>",
    idempotencyKey,
    kind: "microsoft.outlook.send" as const,
    payload: { body: "A bounded test message", subject: "Test" },
    preview: "Send Test to Test recipient.",
    taskId: "task_1",
  };
}

test("approval is bound to the exact payload and revision", () => {
  const { close, repository } = fixture();
  try {
    const action = repository.propose(draft(), authority);
    const approved = repository.approve(action.actionId, authority);
    assert.equal(approved.status, "approved");
    const revised = repository.revise(
      action.actionId,
      { ...draft("request_2"), payload: { body: "Changed", subject: "Test" } },
      authority,
    );
    assert.equal(revised.status, "awaiting_approval");
    assert.equal(revised.revision, 2);
    assert.throws(
      () => repository.beginExecution(revised.actionId, authority),
      /requires an exact current approval/,
    );
  } finally {
    close();
  }
});

test("replay is safe, changed idempotency payload fails, and scope spoofing is denied", () => {
  const { close, repository } = fixture();
  try {
    const first = repository.propose(draft(), authority);
    assert.equal(
      repository.propose(draft(), authority).actionId,
      first.actionId,
    );
    assert.throws(
      () =>
        repository.propose(
          { ...draft(), preview: "Changed preview" },
          authority,
        ),
      ActionConflictError,
    );
    assert.throws(
      () =>
        repository.propose(draft("request_3"), {
          ...authority,
          scope: { ...scope, workspaceId: "workspace_2" },
        }),
      ActionPolicyError,
    );
  } finally {
    close();
  }
});

test("ambiguous execution cannot retry and audit remains hash chained", () => {
  const { close, repository } = fixture();
  try {
    const action = repository.approve(
      repository.propose(draft(), authority).actionId,
      authority,
    );
    repository.beginExecution(action.actionId, authority);
    const uncertain = repository.markReconciliationRequired(
      action.actionId,
      authority,
    );
    assert.equal(uncertain.status, "reconciliation_required");
    assert.throws(
      () => repository.beginExecution(action.actionId, authority),
      ActionConflictError,
    );
    assert.equal(repository.audit(action.actionId).length, 4);
  } finally {
    close();
  }
});

/** Counts how many times the whole history is read while `work` runs. */
function countFullReads(store: LocalStateStore, work: () => void): number {
  const prototype = store.transaction((transaction) =>
    Object.getPrototypeOf(transaction),
  ) as { list: (...values: unknown[]) => unknown };
  const original = prototype.list;
  let reads = 0;
  prototype.list = function (...values: unknown[]) {
    reads += 1;
    return original.apply(this, values);
  };
  try {
    work();
  } finally {
    prototype.list = original;
  }
  return reads;
}

test("a long history is not read again for every approved command", () => {
  const { close, repository, store } = fixture();
  try {
    repository.list();
    const reads = countFullReads(store, () => {
      for (let index = 0; index < 25; index += 1) {
        const action = repository.propose(draft(`request_${index}`), authority);
        repository.get(action.actionId);
        repository.approve(action.actionId, authority);
        repository.beginExecution(action.actionId, authority);
      }
    });
    assert.ok(reads <= 1, `the whole history was read ${reads} times`);
    assert.equal(repository.list().length, 25);
  } finally {
    close();
  }
});

test("checked history follows another writer and never keeps a rolled back event", () => {
  const { close, repository, store } = fixture();
  try {
    const first = repository.propose(draft("request_1"), authority);
    const other = new TrustedActionRepositoryV1(
      store,
      scope,
      () => new Date("2026-08-14T09:00:00.000Z"),
    );
    const second = other.propose(draft("request_2"), authority);
    const third = other.propose(draft("request_3"), authority);
    assert.equal(repository.get(third.actionId).actionId, third.actionId);
    assert.equal(repository.list().length, 3);

    // The approval is written, then the commit fails and everything is undone.
    const realTransaction = store.transaction.bind(store);
    store.transaction = ((operation) =>
      realTransaction((transaction) => {
        operation(transaction);
        repository.list();
        throw new Error("disk full");
      })) as typeof store.transaction;
    assert.throws(
      () => repository.approve(second.actionId, authority),
      /disk full/,
    );
    store.transaction = realTransaction;
    assert.equal(repository.get(second.actionId).status, "awaiting_approval");
    assert.throws(
      () => repository.beginExecution(second.actionId, authority),
      /requires an exact current approval/,
    );

    // What a caller is given is a copy: changing it changes nothing here.
    (repository.get(first.actionId) as { status: string }).status = "approved";
    assert.equal(repository.get(first.actionId).status, "awaiting_approval");
  } finally {
    close();
  }
});

test("0.10.15 Finding 1: warmVerifiedChain verifies multi-page history in yielded chunks and serves subsequent reads without rescanning", async () => {
  const { close, repository, store } = fixture();
  try {
    for (let i = 1; i <= 18; i += 1) {
      repository.propose(draft(`req_${i}`), authority);
    }
    const freshReader = new TrustedActionRepositoryV1(
      store,
      scope,
      () => new Date("2026-08-14T09:00:00.000Z"),
    );
    let fullListCalls = 0;
    const origList = store.list.bind(store);
    store.list = ((...args: Parameters<typeof store.list>) => {
      fullListCalls += 1;
      return origList(...args);
    }) as typeof store.list;

    await freshReader.warmVerifiedChain(50);
    assert.equal(freshReader.list().length, 18);
    assert.equal(
      fullListCalls,
      0,
      "After warmVerifiedChain, list() must use the incremental fast path instead of rescanning the whole table",
    );
  } finally {
    close();
  }
});
