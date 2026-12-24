import assert from "node:assert/strict";
import test from "node:test";

import {
  PROJECT_CATALOGUE_V1_CONTRACT_VERSION,
  assertProjectCatalogueV1,
  assertProjectMutationRequestV1,
} from "./project-catalogue-v1.js";

test("project catalogue is exact and workspace bound", () => {
  assertProjectCatalogueV1({
    contractVersion: PROJECT_CATALOGUE_V1_CONTRACT_VERSION,
    events: [],
    projects: [],
    revision: 1,
    workspaceId: "workspace_one",
  });
  assert.throws(() =>
    assertProjectCatalogueV1({
      contractVersion: PROJECT_CATALOGUE_V1_CONTRACT_VERSION,
      events: [],
      projects: [
        {
          createdAt: "2026-08-14T10:00:00.000Z",
          id: "project_one",
          name: "Gapton Hall",
          revision: 1,
          status: "active",
          updatedAt: "2026-08-14T10:00:00.000Z",
          workspaceId: "workspace_two",
        },
      ],
      revision: 1,
      workspaceId: "workspace_one",
    }),
  );
});

test("project mutation contains no caller-owned scope", () => {
  assertProjectMutationRequestV1({
    expectedRevision: 1,
    idempotencyKey: "create_gapton",
    name: "Gapton Hall",
  });
  assert.throws(() =>
    assertProjectMutationRequestV1({
      expectedRevision: 1,
      idempotencyKey: "create_gapton",
      name: "Gapton Hall",
      workspaceId: "forged_workspace",
    }),
  );
});
