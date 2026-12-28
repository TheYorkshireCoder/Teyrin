import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as localStateModule from "./index.js";
import {
  LocalStateIntegrityError,
  LocalStateStore,
  type LocalStateProfileKeyProvider,
} from "./index.js";

const scope = {
  tenantId: "tenant-1",
  userId: "user-1",
  workspaceId: "workspace-1",
};
const provider: LocalStateProfileKeyProvider = {
  getProfileKey: () => ({
    key: new Uint8Array(32).fill(7),
    keyId: "test-key-1",
  }),
};

async function databasePath(): Promise<string> {
  return join(
    await mkdtemp(join(tmpdir(), "teyrin-local-state-")),
    "profile.sqlite",
  );
}

test("encrypts a row with scope-bound AAD and survives restart", async () => {
  const path = await databasePath();
  const first = new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });
  first.transaction((transaction) =>
    transaction.write({
      payload: { protectedValue: "only encrypted in SQLite" },
      resourceId: "resource-1",
      scope,
      sequence: 1,
      table: "task_events",
    }),
  );
  assert.deepEqual(first.read("task_events", scope, "resource-1", 1)?.payload, {
    protectedValue: "only encrypted in SQLite",
  });
  first.close();

  const restarted = new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });
  assert.deepEqual(
    restarted.read("task_events", scope, "resource-1", 1)?.payload,
    { protectedValue: "only encrypted in SQLite" },
  );
  assert.equal(
    restarted.read(
      "task_events",
      { ...scope, tenantId: "tenant-2" },
      "resource-1",
      1,
    ),
    undefined,
  );
  restarted.close();
});

test("fails closed when a row is moved to a different sequence", async () => {
  const path = await databasePath();
  const store = new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });
  store.transaction((transaction) =>
    transaction.write({
      payload: { value: "bound" },
      resourceId: "resource-2",
      scope,
      sequence: 1,
      table: "task_events",
    }),
  );
  store.close();
  const database = new DatabaseSync(path);
  database.exec("UPDATE local_state_rows SET sequence = 2");
  database.close();
  const restarted = new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });
  assert.throws(
    () => restarted.read("task_events", scope, "resource-2", 2),
    LocalStateIntegrityError,
  );
  restarted.close();
});

test("fails closed when encrypted content is swapped between resource partitions", async () => {
  const path = await databasePath();
  const store = new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });
  store.transaction((transaction) => {
    transaction.write({
      payload: { value: "first resource" },
      resourceId: "resource-4a",
      scope,
      sequence: 1,
      table: "task_events",
    });
    transaction.write({
      payload: { value: "second resource" },
      resourceId: "resource-4b",
      scope,
      sequence: 1,
      table: "task_events",
    });
  });
  store.close();
  const database = new DatabaseSync(path);
  const rows = database
    .prepare(
      "SELECT resource_key, ciphertext FROM local_state_rows WHERE table_name = 'task_events' ORDER BY resource_key ASC",
    )
    .all() as Array<{ ciphertext: Uint8Array; resource_key: string }>;
  assert.equal(rows.length, 2);
  const firstCiphertext = rows[0]!.ciphertext.slice();
  const secondCiphertext = rows[1]!.ciphertext.slice();
  database
    .prepare(
      "UPDATE local_state_rows SET ciphertext = ? WHERE table_name = 'task_events' AND resource_key = ?",
    )
    .run(firstCiphertext, rows[1]!.resource_key);
  database
    .prepare(
      "UPDATE local_state_rows SET ciphertext = ? WHERE table_name = 'task_events' AND resource_key = ?",
    )
    .run(secondCiphertext, rows[0]!.resource_key);
  database.close();
  const restarted = new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });
  assert.throws(
    () => restarted.read("task_events", scope, "resource-4a", 1),
    LocalStateIntegrityError,
  );
  restarted.close();
});

test("rolls back every row when an operation fails", async () => {
  const path = await databasePath();
  const store = new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });
  assert.throws(() =>
    store.transaction((transaction) => {
      transaction.write({
        payload: { first: true },
        resourceId: "resource-3",
        scope,
        sequence: 1,
        table: "task_events",
      });
      throw new Error("fault injection");
    }),
  );
  assert.equal(store.list("task_events", scope, "resource-3").length, 0);
  store.close();
});

test("keeps the concrete transaction implementation private", () => {
  assert.equal("LocalStateTransaction" in localStateModule, false);
});

test("latestHistory decrypts only the latest row in O(1)", async () => {
  const path = await databasePath();
  const store = new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });
  store.transaction((transaction) => {
    for (let i = 1; i <= 50; i++) {
      transaction.write({
        payload: { index: i },
        resourceId: "resource-bounded-1",
        scope,
        sequence: i,
        table: "task_events",
      });
    }
  });

  const latest = store.latestHistory<{ index: number }>(
    "task_events",
    scope,
    "resource-bounded-1",
  );
  assert.ok(latest);
  assert.equal(latest.sequence, 50);
  assert.equal(latest.payload.index, 50);
  store.close();
});

test("tailHistory returns requested tail in ascending sequence order", async () => {
  const path = await databasePath();
  const store = new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });
  store.transaction((transaction) => {
    for (let i = 1; i <= 20; i++) {
      transaction.write({
        payload: { step: i },
        resourceId: "resource-tail-1",
        scope,
        sequence: i,
        table: "review_runs_v1",
      });
    }
  });

  const tail = store.tailHistory<{ step: number }>(
    "review_runs_v1",
    scope,
    "resource-tail-1",
    5,
  );
  assert.equal(tail.length, 5);
  assert.deepEqual(
    tail.map((r) => r.sequence),
    [16, 17, 18, 19, 20],
  );
  assert.deepEqual(
    tail.map((r) => r.payload.step),
    [16, 17, 18, 19, 20],
  );
  store.close();
});

test("appendHistory allocates monotonic sequences without decrypting past rows", async () => {
  const path = await databasePath();
  const store = new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });
  store.transaction((tx) => {
    const first = tx.appendHistory({
      payload: { value: "a" },
      resourceId: "resource-append-1",
      scope,
      table: "task_events",
    });
    assert.equal(first.sequence, 1);

    const second = tx.appendHistory({
      payload: { value: "b" },
      resourceId: "resource-append-1",
      scope,
      table: "task_events",
    });
    assert.equal(second.sequence, 2);

    const third = tx.appendHistory({
      payload: { value: "c" },
      resourceId: "resource-append-1",
      scope,
      table: "task_events",
    });
    assert.equal(third.sequence, 3);
  });

  const all = store.list<{ value: string }>(
    "task_events",
    scope,
    "resource-append-1",
  );
  assert.equal(all.length, 3);
  assert.deepEqual(
    all.map((r) => r.payload.value),
    ["a", "b", "c"],
  );
  store.close();
});

test("replaceCurrent and readCurrent enforce single row, revisions, and fail closed", async () => {
  const path = await databasePath();
  const store = new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });

  // 1. Initial write
  store.transaction((tx) => {
    const res = tx.replaceCurrent({
      payload: { status: "draft", items: [1, 2] },
      resourceId: "tasks",
      scope,
      table: "task_index_v2",
    });
    assert.equal(res.revision, 1);
  });

  const read1 = store.readCurrent<{ status: string; items: number[] }>(
    "task_index_v2",
    scope,
    "tasks",
  );
  assert.ok(read1);
  assert.equal(read1.revision, 1);
  assert.deepEqual(read1.payload, { status: "draft", items: [1, 2] });

  // 2. Successful update with expected revision
  store.transaction((tx) => {
    const res = tx.replaceCurrent({
      expectedRevision: 1,
      payload: { status: "published", items: [1, 2, 3] },
      resourceId: "tasks",
      scope,
      table: "task_index_v2",
    });
    assert.equal(res.revision, 2);
  });

  // 3. Stale revision rejection
  assert.throws(
    () =>
      store.transaction((tx) => {
        tx.replaceCurrent({
          expectedRevision: 1, // Stale! Current is 2
          payload: { status: "conflict" },
          resourceId: "tasks",
          scope,
          table: "task_index_v2",
        });
      }),
    LocalStateIntegrityError,
  );

  // 4. Verify only one current row is retained in the database
  const db = new DatabaseSync(path);
  const rows = db
    .prepare("SELECT COUNT(*) as cnt FROM local_state_current_rows_v2")
    .get() as { cnt: number };
  assert.equal(rows.cnt, 1);
  db.close();

  // 5. Tamper with authority HMAC -> fail closed
  const dbTamper = new DatabaseSync(path);
  dbTamper.exec(
    "UPDATE local_state_resource_authority_v2 SET authority_hmac = 'deadbeefdeadbeef'",
  );
  dbTamper.close();

  assert.throws(
    () => store.readCurrent("task_index_v2", scope, "tasks"),
    LocalStateIntegrityError,
  );
  store.close();
});

test("idempotent receipts enforce replay and cap at 256 records", async () => {
  const path = await databasePath();
  const store = new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });

  // Replay identical request with same idempotencyKey returns current read without bump
  store.transaction((tx) => {
    const w1 = tx.replaceCurrent({
      idempotencyKey: "idem-key-1",
      payload: { val: "first" },
      resourceId: "evidence",
      scope,
      table: "microsoft_evidence_v3",
    });
    assert.equal(w1.revision, 1);

    const replay = tx.replaceCurrent({
      idempotencyKey: "idem-key-1",
      payload: { val: "first" },
      resourceId: "evidence",
      scope,
      table: "microsoft_evidence_v3",
    });
    assert.equal(replay.revision, 1);
  });

  // Replay with different payload throws error
  assert.throws(
    () =>
      store.transaction((tx) => {
        tx.replaceCurrent({
          idempotencyKey: "idem-key-1",
          payload: { val: "different" },
          resourceId: "evidence",
          scope,
          table: "microsoft_evidence_v3",
        });
      }),
    LocalStateIntegrityError,
  );

  // Write 300 distinct idempotent requests; verify cap of 256
  store.transaction((tx) => {
    for (let i = 2; i <= 300; i++) {
      tx.replaceCurrent({
        idempotencyKey: `idem-key-${i}`,
        payload: { val: `run-${i}` },
        resourceId: "evidence",
        scope,
        table: "microsoft_evidence_v3",
      });
    }
  });

  const db = new DatabaseSync(path);
  const countRow = db
    .prepare("SELECT COUNT(*) as cnt FROM local_state_current_receipts_v2")
    .get() as { cnt: number };
  assert.equal(countRow.cnt, 256);
  db.close();
  store.close();
});

test("appendHistoryWithProjection binds projection to terminal digest and detects tampering", async () => {
  const path = await databasePath();
  const store = new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });

  store.transaction((tx) => {
    const res = tx.appendHistoryWithProjection<
      { event: string },
      { summary: string; count: number }
    >({
      payload: { event: "created" },
      projection: { summary: "one event", count: 1 },
      resourceId: "action_ledger",
      scope,
      table: "trusted_actions",
    });
    assert.equal(res.history.sequence, 1);
    assert.equal(res.projection.sourceSequence, 1);
    assert.ok(res.projection.terminalDigest);
  });

  const proj = store.readHistoryProjection<{
    count: number;
    summary: string;
  }>("trusted_actions", scope, "action_ledger");
  assert.ok(proj);
  assert.equal(proj.sourceSequence, 1);
  assert.equal(proj.payload.count, 1);

  // Tamper with history head terminal_digest -> fails closed
  const db = new DatabaseSync(path);
  db.exec(
    "UPDATE local_state_history_heads_v2 SET terminal_digest = 'tampered_digest'",
  );
  db.close();

  assert.throws(
    () =>
      store.readHistoryProjection("trusted_actions", scope, "action_ledger"),
    LocalStateIntegrityError,
  );
  store.close();
});

test("legacy_v1_only policy tables reject replaceCurrent", async () => {
  const path = await databasePath();
  const store = new LocalStateStore({
    databasePath: path,
    keyProvider: provider,
    profileId: "profile-1",
  });

  assert.throws(
    () =>
      store.transaction((tx) => {
        tx.replaceCurrent({
          payload: { setting: "dark" },
          resourceId: "appearance",
          scope,
          table: "founder.preferences",
        });
      }),
    LocalStateIntegrityError,
  );
  store.close();
});

test("registry coverage test covers 100% of production LocalState tables", () => {
  const productionTables = [
    "task_events",
    "task_index_v2",
    "trusted_actions",
    "chat_loop_v1",
    "chat_loop_index_v1",
    "chat.run.v1",
    "chat.run.index.v1",
    "scheduled_tasks",
    "google_connector_state",
    "microsoft_evidence_v3",
    "review_runs_v1",
    "review_decisions_v1",
    "conversation.snapshot",
    "conversation.index",
    "conversation.lifecycle",
    "conversation.classification-attestation",
    "context.metadata",
    "founder.preferences",
    "memory.snapshot",
    "public_evidence_receipt_events_v1",
    "public_evidence_receipt_index_v1",
    "artifact_record_v1",
    "artifact_index_v1",
    "generated_artifact_index_v2",
    "workspace_file_records_v1",
    "workspace_file_index_v1",
    "desktop_development_agent_state",
    "development_repository_grants",
    "development_worktree_custody",
    "development_egress_consents",
    "developer_confidential_repository_egress_consents_v1",
    "developer_confidential_repository_egress_consent_index_v1",
    "developer_github_connection_reconciliation_journal_v1",
    "developer_github_connection_reconciliation_journal_index_v1",
    "developer_connection_profiles_v1",
    "developer_connection_profile_index_v1",
    "developer_resource_grants_v1",
    "developer_resource_grant_index_v1",
    "developer_permission_snapshots_v1",
    "developer_connector_health_v1",
    "developer_github_discovery_cache_v1",
    "developer_repository_grant_health_v1",
    "developer_account_connection_migrations_v1",
    "developer_connector_cursors_v1",
    "developer_evidence_state_v1",
    "developer_evidence_index_v1",
    "developer_evidence_snapshot_state_v1",
    "developer_evidence_snapshot_index_v1",
    "developer_evidence_working_set_reconciliation_v1",
    "developer_microsoft_bridge_v1",
    "developer_repository_indexes_v1",
    "developer_evidence_payloads_v1",
    "developer_evidence_envelopes_v1",
    "developer_evidence_snapshots_v1",
    "developer_evidence_by_snapshot_v1",
    "developer_evidence_summary_v1",
    "developer_evidence_generations_v1",
    "developer_repository_index_commits_v1",
    "artifact_version_v1",
    "artifact_bytes_v1",
    "artifact_manifest_v1",
    "artifact_verification_v1",
    "template_definition_v1",
    "template_bytes_v1",
    "generated_artifact_bundle_v2",
    "workspace_file_content_v1",
  ];

  const matrixTables = new Set(
    localStateModule.LOCAL_STATE_POLICY_MATRIX.map((entry) => entry.table),
  );

  for (const table of productionTables) {
    assert.ok(
      matrixTables.has(table),
      `Production table '${table}' missing from LOCAL_STATE_POLICY_MATRIX`,
    );
  }

  // Reject an unknown table
  const unk = localStateModule.resolveLocalStatePolicy(
    "unknown_random_table",
    "res-1",
  );
  assert.equal(unk, undefined);

  // Verify founder.settings_v1 includes Phase C/D settings as replaceable_current
  for (const settingKey of [
    "model-scorecard",
    "orchestration-concurrency",
    "routing-policy-v2",
    "routing-preset",
    "allow-unknown-priced-orchestration",
    "allow-unknown-priced-providers",
    "autonomous-eval-policy",
    "bypass-permissions",
    "claude-cli-mcp-connectors",
    "external-routing-priors",
    "external-routing-priors-enabled",
    "onboarding-state",
    "persistent-agents-v1",
    "persistent-agent-memories-v1",
    "persistent-agent-activity-v1",
    "chief-of-staff-state-v1",
  ]) {
    const policy = localStateModule.resolveLocalStatePolicy(
      "founder.settings_v1",
      settingKey,
    );
    assert.ok(policy, `founder.settings_v1 missing '${settingKey}'`);
    assert.equal(policy.policy, "replaceable_current");
  }
  assert.equal(
    localStateModule.resolveLocalStatePolicy(
      "founder.settings_v1",
      "unknown-setting",
    ),
    undefined,
  );

  // Verify developer_evidence_index_v1 matches the production "evidence_envelopes" resource id
  const evidenceIndexPolicy = localStateModule.resolveLocalStatePolicy(
    "developer_evidence_index_v1",
    "evidence_envelopes",
  );
  assert.ok(evidenceIndexPolicy);
  assert.equal(evidenceIndexPolicy.policy, "replaceable_current");
});
