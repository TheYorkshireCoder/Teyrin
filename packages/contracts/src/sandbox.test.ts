import assert from "node:assert/strict";
import test from "node:test";

import {
  SANDBOX_CONTRACT_VERSION,
  assertSandboxExecutionRequest,
} from "./sandbox.js";

const request = {
  contractVersion: SANDBOX_CONTRACT_VERSION,
  egress: "none",
  idempotencyKey: "sandbox_1",
  inputText: "document body",
  recipe: "document.text-normalise-v1",
  scope: { tenantId: "tenant_1", userId: "user_1", workspaceId: "workspace_1" },
  taskId: "task_1",
} as const;

test("accepts the sole offline sandbox recipe", () => {
  assert.doesNotThrow(() => assertSandboxExecutionRequest(request));
});

test("rejects arbitrary command fields and egress expansion", () => {
  assert.throws(
    () => assertSandboxExecutionRequest({ ...request, command: "whoami" }),
    /must not contain command/,
  );
  assert.throws(
    () => assertSandboxExecutionRequest({ ...request, egress: "general" }),
    /egress must be none/,
  );
});
