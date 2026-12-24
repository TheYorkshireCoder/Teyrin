import assert from "node:assert/strict";
import test from "node:test";

import {
  WORKSPACE_CATALOGUE_V1_CONTRACT_VERSION,
  assertWorkspaceCatalogueV1,
  assertWorkspaceMutationRequestV1,
} from "./workspace-catalogue-v1.js";

const principal = { tenantId: "tenant_local", userId: "user_local" } as const;
const now = "2026-08-13T12:00:00.000Z";

test("workspace catalogue requires an active selected principal-owned workspace", () => {
  assert.doesNotThrow(() =>
    assertWorkspaceCatalogueV1({
      activeSelection: {
        selectedAt: now,
        workspaceEpoch: 1,
        workspaceId: "founder_workspace",
      },
      contractVersion: WORKSPACE_CATALOGUE_V1_CONTRACT_VERSION,
      principal,
      revision: 1,
      workspaces: [
        {
          createdAt: now,
          id: "founder_workspace",
          name: "Personal workspace",
          owner: principal,
          revision: 1,
          status: "active",
          updatedAt: now,
        },
      ],
    }),
  );
  assert.throws(
    () =>
      assertWorkspaceCatalogueV1({
        activeSelection: {
          selectedAt: now,
          workspaceEpoch: 1,
          workspaceId: "other_workspace",
        },
        contractVersion: WORKSPACE_CATALOGUE_V1_CONTRACT_VERSION,
        principal,
        revision: 1,
        workspaces: [],
      }),
    /requires an active workspace/,
  );
});

test("workspace mutations reject renderer scope and unknown fields", () => {
  assert.doesNotThrow(() =>
    assertWorkspaceMutationRequestV1({
      expectedRevision: 1,
      idempotencyKey: "workspace_create_1",
      name: "Project Atlas",
    }),
  );
  assert.throws(
    () =>
      assertWorkspaceMutationRequestV1({
        expectedRevision: 1,
        idempotencyKey: "workspace_create_1",
        name: "Project Atlas",
        tenantId: "spoofed",
      }),
    /must not contain tenantId/,
  );
});
