import assert from "node:assert/strict";
import test from "node:test";

import {
  DOCUMENT_ENGINE_V2_CONTRACT_VERSION,
  assertGeneratedDocumentJobRequestV2,
} from "./artifact-v2.js";

const base = {
  artifactId: "artifact_sheet",
  contractVersion: DOCUMENT_ENGINE_V2_CONTRACT_VERSION,
  idempotencyKey: "job_sheet",
  limits: {
    maximumExpandedBytes: 1_000_000,
    maximumInputBytes: 1_000_000,
    maximumOutputBytes: 10_000_000,
    maximumPages: 20,
    timeoutMs: 60_000,
  },
  scope: { tenantId: "tenant", userId: "user", workspaceId: "workspace" },
  taskId: "task_sheet",
  versionId: "version_sheet",
} as const;

test("accepts bounded spreadsheet generation without caller-owned execution", () => {
  assertGeneratedDocumentJobRequestV2({
    ...base,
    content: {
      columns: ["Action", "Owner"],
      kind: "spreadsheet",
      rows: [["Review", "Alex"]],
      sheetName: "Plan",
      title: "Delivery plan",
    },
    recipe: "xlsx.create-render-v2",
  });
});

test("rejects recipe/content mismatch and arbitrary command fields", () => {
  assert.throws(() =>
    assertGeneratedDocumentJobRequestV2({
      ...base,
      command: "powershell",
      content: {
        columns: ["Action"],
        kind: "spreadsheet",
        rows: [],
        sheetName: "Plan",
        title: "Plan",
      },
      recipe: "pptx.create-render-v2",
    }),
  );
});
