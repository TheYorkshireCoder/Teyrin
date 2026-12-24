import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  WorkspaceCatalogueConflictError,
  WorkspaceCatalogueIntegrityError,
  WorkspaceCatalogueRepository,
} from "./index.js";

const key = randomBytes(32);
const principal = { tenantId: "tenant_local", userId: "user_local" } as const;
const keyProvider = {
  getProfileKey: () => ({ key, keyId: "catalogue_key_v1" }),
};

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-workspace-catalogue-"));
  const databasePath = join(directory, "catalogue.sqlite");
  const repository = new WorkspaceCatalogueRepository({
    databasePath,
    keyProvider,
    principal,
    profileId: "profile_test",
  });
  return { databasePath, directory, repository };
}

test("legacy migration, create, select and restart preserve canonical scope", () => {
  const { databasePath, directory, repository } = fixture();
  try {
    const initial = repository.initializeLegacy();
    const created = repository.create({
      expectedRevision: initial.revision,
      idempotencyKey: "create_atlas",
      name: "Project Atlas",
    });
    const selected = repository.select({
      expectedRevision: created.catalogueRevision,
      idempotencyKey: "select_atlas",
      workspaceId: created.workspace.id,
    });
    assert.equal(selected.workspace.selected, true);
    repository.writePrincipalState("appearance", { preference: "light" });
    repository.close();

    const restarted = new WorkspaceCatalogueRepository({
      databasePath,
      keyProvider,
      principal,
      profileId: "profile_test",
    });
    assert.equal(
      restarted.getCatalogue().activeSelection.workspaceId,
      created.workspace.id,
    );
    assert.deepEqual(restarted.readPrincipalState("appearance"), {
      preference: "light",
    });
    restarted.close();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("cross-principal reads fail closed and idempotency binds the request", () => {
  const { databasePath, directory, repository } = fixture();
  try {
    const initial = repository.initializeLegacy();
    const first = repository.create({
      expectedRevision: initial.revision,
      idempotencyKey: "create_one",
      name: "One",
    });
    repository.create({
      expectedRevision: first.catalogueRevision,
      idempotencyKey: "create_two",
      name: "Two",
    });
    assert.equal(
      repository.create({
        expectedRevision: initial.revision,
        idempotencyKey: "create_one",
        name: "One",
      }).workspace.id,
      first.workspace.id,
    );
    assert.throws(
      () =>
        repository.create({
          expectedRevision: initial.revision,
          idempotencyKey: "create_one",
          name: "Changed",
        }),
      WorkspaceCatalogueConflictError,
    );
    const other = new WorkspaceCatalogueRepository({
      databasePath,
      keyProvider,
      principal: { tenantId: "tenant_local", userId: "other_user" },
      profileId: "profile_test",
    });
    assert.throws(() => other.getCatalogue(), WorkspaceCatalogueIntegrityError);
    other.close();
    repository.close();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("archive rules and authenticated ciphertext reject unsafe lifecycle changes", () => {
  const { databasePath, directory, repository } = fixture();
  try {
    const initial = repository.initializeLegacy();
    assert.throws(
      () =>
        repository.archive({
          expectedRevision: initial.revision,
          idempotencyKey: "archive_last",
          workspaceId: "founder_workspace",
        }),
      WorkspaceCatalogueConflictError,
    );
    repository.close();
    const database = new DatabaseSync(databasePath);
    database
      .prepare("UPDATE workspace_catalogues SET ciphertext = ?")
      .run(randomBytes(64));
    database.close();
    const reopened = new WorkspaceCatalogueRepository({
      databasePath,
      keyProvider,
      principal,
      profileId: "profile_test",
    });
    assert.throws(
      () => reopened.getCatalogue(),
      WorkspaceCatalogueIntegrityError,
    );
    reopened.close();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("select, archive, restore and stale revision preserve one active selection", () => {
  const { directory, repository } = fixture();
  try {
    const initial = repository.initializeLegacy();
    const created = repository.create({
      expectedRevision: initial.revision,
      idempotencyKey: "create_lifecycle",
      name: "Lifecycle",
    });
    const selected = repository.select({
      expectedRevision: created.catalogueRevision,
      idempotencyKey: "select_lifecycle",
      workspaceId: created.workspace.id,
    });
    const archived = repository.archive({
      expectedRevision: selected.catalogueRevision,
      idempotencyKey: "archive_personal",
      workspaceId: "founder_workspace",
    });
    assert.equal(archived.workspace.status, "archived");
    assert.throws(
      () =>
        repository.restore({
          expectedRevision: selected.catalogueRevision,
          idempotencyKey: "restore_stale",
          workspaceId: "founder_workspace",
        }),
      WorkspaceCatalogueConflictError,
    );
    const restored = repository.restore({
      expectedRevision: archived.catalogueRevision,
      idempotencyKey: "restore_personal",
      workspaceId: "founder_workspace",
    });
    assert.equal(restored.workspace.status, "active");
    assert.equal(
      repository.list().filter((workspace) => workspace.selected).length,
      1,
    );
    repository.close();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("principal state V2 returns closed absent/present result and fails closed on cutover errors", () => {
  const { databasePath, directory, repository } = fixture();
  try {
    // 1. Unwritten resource returns { status: "absent" }
    const absentResult = repository.readPrincipalStateResult("memory");
    assert.deepEqual(absentResult, { status: "absent" });

    // 2. Write V2 state
    const w1 = repository.writePrincipalStateV2("memory", {
      tenantState: "active",
      facts: ["alpha"],
    });
    assert.equal(w1.revision, 1);

    const presentResult = repository.readPrincipalStateResult<{
      tenantState: string;
      facts: string[];
    }>("memory");
    assert.equal(presentResult.status, "present");
    if (presentResult.status === "present") {
      assert.equal(presentResult.revision, 1);
      assert.deepEqual(presentResult.value, {
        tenantState: "active",
        facts: ["alpha"],
      });
    }

    // 3. Second write with expected revision
    const w2 = repository.writePrincipalStateV2(
      "memory",
      { tenantState: "active", facts: ["alpha", "beta"] },
      { expectedRevision: 1 },
    );
    assert.equal(w2.revision, 2);

    // 4. Stale revision rejected
    assert.throws(
      () =>
        repository.writePrincipalStateV2(
          "memory",
          { tenantState: "conflict" },
          { expectedRevision: 1 },
        ),
      WorkspaceCatalogueIntegrityError,
    );

    // 5. Normal writePrincipalState also updates V2 when marked current_v2
    repository.writePrincipalState("memory", {
      tenantState: "active",
      facts: ["alpha", "beta", "gamma"],
    });
    const present3 = repository.readPrincipalStateResult<{ facts: string[] }>(
      "memory",
    );
    assert.equal(present3.status, "present");
    if (present3.status === "present") {
      assert.equal(present3.revision, 3);
      assert.deepEqual(present3.value.facts, ["alpha", "beta", "gamma"]);
    }

    // 6. Adversarial test: delete current row after cutover -> fails closed (throws, NEVER returns absent!)
    repository.close();
    const db = new DatabaseSync(databasePath);
    db.exec("DELETE FROM principal_state_current_v2 WHERE resource = 'memory'");
    db.close();

    const repoReopen = new WorkspaceCatalogueRepository({
      databasePath,
      keyProvider,
      principal,
      profileId: "profile_test",
    });

    assert.throws(
      () => repoReopen.readPrincipalStateResult("memory"),
      WorkspaceCatalogueIntegrityError,
    );
    assert.throws(
      () => repoReopen.readPrincipalState("memory"),
      WorkspaceCatalogueIntegrityError,
    );

    repoReopen.close();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
