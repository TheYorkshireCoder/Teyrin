import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { WORKSPACE_CONTRACT_VERSION } from "@teyrin/contracts";

import { WorkspaceSourceIndex } from "./index.js";

const scopeA = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_a",
};
const scopeB = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_b",
};

test("retrieval filters workspace and permission before scoring overlapping text", async () => {
  const rootA = await mkdtemp(join(tmpdir(), "teyrin-workspace-a-"));
  const rootB = await mkdtemp(join(tmpdir(), "teyrin-workspace-b-"));
  await writeFile(
    join(rootA, "project.txt"),
    "shared keyword approved scope alpha",
    "utf8",
  );
  await writeFile(
    join(rootB, "project.txt"),
    "shared keyword forbidden scope beta",
    "utf8",
  );
  const index = new WorkspaceSourceIndex();
  index.createWorkspace({ name: "Alpha", scope: scopeA });
  index.createWorkspace({ name: "Beta", scope: scopeB });
  const sourceRootA = await index.createLocalSourceRoot(scopeA, {
    name: "Alpha files",
    path: rootA,
  });
  const sourceRootB = await index.createLocalSourceRoot(scopeB, {
    name: "Beta files",
    path: rootB,
  });
  const sourceA = await index.importLocalText({
    contractVersion: WORKSPACE_CONTRACT_VERSION,
    relativePath: "project.txt",
    rootId: sourceRootA.id,
    scope: scopeA,
  });
  await index.importLocalText({
    contractVersion: WORKSPACE_CONTRACT_VERSION,
    relativePath: "project.txt",
    rootId: sourceRootB.id,
    scope: scopeB,
  });
  const results = index.search({
    contractVersion: WORKSPACE_CONTRACT_VERSION,
    limit: 10,
    query: "shared keyword",
    scope: scopeA,
  });
  assert.equal(results.length, 1);
  assert.equal(results[0]?.citation.sourceId, sourceA.id);
  assert.equal(results[0]?.chunk.content.includes("forbidden"), false);
  assert.equal(results[0]?.citation.locator.includes(rootA), false);
});

test("rejects traversal and excludes revoked local sources", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-workspace-"));
  await writeFile(join(root, "note.txt"), "project record", "utf8");
  const index = new WorkspaceSourceIndex();
  index.createWorkspace({ name: "Alpha", scope: scopeA });
  const sourceRoot = await index.createLocalSourceRoot(scopeA, {
    name: "Files",
    path: root,
  });
  await assert.rejects(
    index.importLocalText({
      contractVersion: WORKSPACE_CONTRACT_VERSION,
      relativePath: "../outside.txt",
      rootId: sourceRoot.id,
      scope: scopeA,
    }),
    /not permitted/,
  );
  const source = await index.importLocalText({
    contractVersion: WORKSPACE_CONTRACT_VERSION,
    relativePath: "note.txt",
    rootId: sourceRoot.id,
    scope: scopeA,
  });
  index.revokeSource(scopeA, source.id);
  assert.deepEqual(
    index.search({
      contractVersion: WORKSPACE_CONTRACT_VERSION,
      limit: 5,
      query: "project",
      scope: scopeA,
    }),
    [],
  );
  assert.throws(() => index.getSource(scopeB, source.id), /not available/);
});
