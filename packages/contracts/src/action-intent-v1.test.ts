import assert from "node:assert/strict";
import test from "node:test";

import {
  ACTION_INTENT_V1_CONTRACT_VERSION,
  assertActionDraftV1,
  assertActionIntentV1,
  riskForActionKindV1,
} from "./action-intent-v1.js";

const hash = "a".repeat(64);

test("action drafts exclude renderer authority fields", () => {
  const draft = {
    destinationLabel: "Alex Morgan <alex@example.test>",
    idempotencyKey: "action_request_1",
    kind: "microsoft.outlook.send",
    payload: { subject: "Project update" },
    preview: "Send Project update to Alex Morgan.",
    taskId: "task_1",
  } as const;
  assert.doesNotThrow(() => assertActionDraftV1(draft));
  assert.throws(
    () => assertActionDraftV1({ ...draft, workspaceId: "spoofed" }),
    /must not contain workspaceId/,
  );
  assert.equal(riskForActionKindV1(draft.kind), 3);
});

test("canonical actions bind scope, hashes and immutable risk classification", () => {
  const action = {
    actionId: "action_1",
    contractVersion: ACTION_INTENT_V1_CONTRACT_VERSION,
    createdAt: "2026-08-14T09:00:00.000Z",
    destinationLabel: "Alex Morgan <alex@example.test>",
    deviceId: "device_1",
    expiresAt: "2026-08-14T09:05:00.000Z",
    idempotencyFingerprint: hash,
    kind: "microsoft.outlook.send",
    payload: { subject: "Project update" },
    payloadHash: hash,
    policy: {
      decisionHash: hash,
      policyVersion: "action-policy/2026-08-14",
      reasonCode: "approval_required",
      requiresApproval: true,
      riskTier: 3,
    },
    preview: "Send Project update to Alex Morgan.",
    previewHash: hash,
    revision: 1,
    scope: { tenantId: "tenant_1", userId: "user_1", workspaceId: "work_1" },
    sessionEpoch: 1,
    status: "awaiting_approval",
    taskId: "task_1",
    updatedAt: "2026-08-14T09:00:00.000Z",
  } as const;
  assert.doesNotThrow(() => assertActionIntentV1(action));
  assert.throws(
    () =>
      assertActionIntentV1({
        ...action,
        policy: { ...action.policy, riskTier: 2 },
      }),
    /risk tier does not match/,
  );
});
