import type { JsonValue } from "./model.js";
import {
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertNonEmptyString,
  assertPositiveInteger,
  assertSha256,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

export const ACTION_INTENT_V1_CONTRACT_VERSION = "2026-08-14" as const;

const ACTION_KINDS = [
  "artifact.save_as",
  "automation.schedule",
  "browser.submit",
  "code.clone",
  "code.delete",
  "code.export_artifacts",
  "code.export_to_host",
  "code.host_run",
  "code.network_process",
  "code.network_run",
  "code.open_folder",
  "code.start_worktree",
  "desktop.write",
  "filesystem.delete",
  "git.fetch",
  "git.merge",
  "git.pull",
  "github.comment.create",
  "github.issue.create",
  "github.pull_request.create",
  "github.pull_request.merge",
  "github.push",
  "github.release.create",
  "github.workflow.dispatch",
  "google.calendar.create",
  "google.gmail.draft",
  "google.gmail.send",
  "mcp.tool.call",
  "microsoft.calendar.create",
  "microsoft.list.update",
  "microsoft.outlook.draft",
  "microsoft.outlook.send",
  "microsoft.sharepoint.upload",
  "microsoft.sharepoint.version_update",
  "notion.page.create",
  "workspace.permission.change",
] as const;
const ACTION_STATUSES = [
  "approved",
  "awaiting_approval",
  "cancelled",
  "executing",
  "expired",
  "proposed",
  "reconciliation_required",
  "rejected",
  "succeeded_unverified",
  "verified",
] as const;

export type ActionKindV1 = (typeof ACTION_KINDS)[number];
export type ActionRiskTierV1 = 0 | 1 | 2 | 3 | 4;
export type ActionStatusV1 = (typeof ACTION_STATUSES)[number];

/** Scope-free shape for a future trusted adapter; it is not renderer authority. */
export interface ActionDraftV1 {
  readonly destinationLabel: string;
  readonly idempotencyKey: string;
  readonly kind: ActionKindV1;
  readonly payload: JsonValue;
  readonly preview: string;
  readonly taskId: string;
}

export interface ActionPolicyDecisionV1 {
  readonly decisionHash: string;
  readonly policyVersion: string;
  readonly reasonCode:
    "approval_required" | "critical_action_refused" | "prepare_allowed";
  readonly requiresApproval: boolean;
  readonly riskTier: ActionRiskTierV1;
}

export interface ActionIntentV1 {
  readonly actionId: string;
  readonly contractVersion: typeof ACTION_INTENT_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly destinationLabel: string;
  readonly deviceId: string;
  readonly expiresAt: string;
  readonly idempotencyFingerprint: string;
  readonly kind: ActionKindV1;
  readonly payload: JsonValue;
  readonly payloadHash: string;
  readonly policy: ActionPolicyDecisionV1;
  readonly preview: string;
  readonly previewHash: string;
  readonly revision: number;
  readonly scope: CanonicalScopeV2;
  readonly sessionEpoch: number;
  readonly status: ActionStatusV1;
  readonly taskId: string;
  readonly updatedAt: string;
}

export interface ActionApprovalV1 {
  readonly actionId: string;
  readonly actionRevision: number;
  readonly actorUserId: string;
  readonly approvedAt: string;
  readonly contractVersion: typeof ACTION_INTENT_V1_CONTRACT_VERSION;
  readonly deviceId: string;
  readonly expiresAt: string;
  readonly payloadHash: string;
  readonly policyDecisionHash: string;
  readonly previewHash: string;
  readonly sessionEpoch: number;
}

export interface ActionVerificationV1 {
  readonly actionId: string;
  readonly checkedAt: string;
  readonly contractVersion: typeof ACTION_INTENT_V1_CONTRACT_VERSION;
  readonly result: "not_found" | "verified";
  readonly verifierId: string;
  readonly verificationHash: string;
}

export function riskForActionKindV1(kind: ActionKindV1): ActionRiskTierV1 {
  switch (kind) {
    case "artifact.save_as":
      return 1;
    // Chat tools that act on a connected service: each needs approval.
    case "code.clone":
    case "code.open_folder":
    case "code.start_worktree":
    case "code.export_artifacts":
    case "code.export_to_host":
    case "code.network_process":
    case "code.network_run":
    case "git.fetch":
    case "git.merge":
    case "git.pull":
    case "github.comment.create":
    case "github.issue.create":
    case "github.pull_request.create":
    case "github.pull_request.merge":
    case "github.push":
    case "github.release.create":
    case "github.workflow.dispatch":
    case "google.calendar.create":
    case "google.gmail.draft":
    case "google.gmail.send":
    case "automation.schedule": // unattended runs within a cost cap
    case "mcp.tool.call":
    case "notion.page.create":
    case "microsoft.calendar.create":
    case "microsoft.list.update":
    case "microsoft.outlook.draft":
    case "microsoft.sharepoint.upload":
    case "microsoft.sharepoint.version_update":
      return 2;
    case "browser.submit":
    case "code.delete":
    case "code.host_run": // a command on the owner's computer
    case "desktop.write":
    case "filesystem.delete":
    case "microsoft.outlook.send":
    case "workspace.permission.change":
      return 3;
  }
}

export function assertActionDraftV1(
  value: unknown,
): asserts value is ActionDraftV1 {
  if (!isRecord(value)) throw new TypeError("Action draft is required.");
  assertExactKeys(
    value,
    [
      "destinationLabel",
      "idempotencyKey",
      "kind",
      "payload",
      "preview",
      "taskId",
    ],
    "Action draft",
  );
  assertActionKind(value.kind);
  assertIdentifier(value.idempotencyKey, "Action draft idempotencyKey");
  assertIdentifier(value.taskId, "Action draft taskId");
  assertBoundedText(value.destinationLabel, "Action destination", 240);
  assertBoundedText(value.preview, "Action preview", 4_000);
  assertJsonValue(value.payload, "Action payload");
  if (JSON.stringify(value.payload).length > 64_000) {
    throw new TypeError("Action payload exceeds the bounded contract limit.");
  }
}

export function assertActionIntentV1(
  value: unknown,
): asserts value is ActionIntentV1 {
  if (!isRecord(value)) throw new TypeError("Action intent is required.");
  assertExactKeys(
    value,
    [
      "actionId",
      "contractVersion",
      "createdAt",
      "destinationLabel",
      "deviceId",
      "expiresAt",
      "idempotencyFingerprint",
      "kind",
      "payload",
      "payloadHash",
      "policy",
      "preview",
      "previewHash",
      "revision",
      "scope",
      "sessionEpoch",
      "status",
      "taskId",
      "updatedAt",
    ],
    "Action intent",
  );
  if (value.contractVersion !== ACTION_INTENT_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported action-intent contract.");
  }
  for (const key of ["actionId", "deviceId", "taskId"] as const) {
    assertIdentifier(value[key], `Action intent ${key}`);
  }
  assertActionKind(value.kind);
  assertCanonicalScopeV2(value.scope, "Action intent scope");
  assertPositiveInteger(value.revision, "Action intent revision");
  assertPositiveInteger(value.sessionEpoch, "Action intent session epoch");
  assertTimestamp(value.createdAt, "Action intent createdAt");
  assertTimestamp(value.updatedAt, "Action intent updatedAt");
  assertTimestamp(value.expiresAt, "Action intent expiresAt");
  for (const key of [
    "idempotencyFingerprint",
    "payloadHash",
    "previewHash",
  ] as const) {
    assertSha256(value[key], `Action intent ${key}`);
  }
  assertBoundedText(value.destinationLabel, "Action intent destination", 240);
  assertBoundedText(value.preview, "Action intent preview", 4_000);
  assertJsonValue(value.payload, "Action intent payload");
  assertActionPolicyDecisionV1(value.policy);
  if (riskForActionKindV1(value.kind) !== value.policy.riskTier) {
    throw new TypeError(
      "Action intent risk tier does not match its action kind.",
    );
  }
  if (!ACTION_STATUSES.includes(value.status as ActionStatusV1)) {
    throw new TypeError("Action intent status is unsupported.");
  }
}

export function assertActionApprovalV1(
  value: unknown,
): asserts value is ActionApprovalV1 {
  if (!isRecord(value)) throw new TypeError("Action approval is required.");
  assertExactKeys(
    value,
    [
      "actionId",
      "actionRevision",
      "actorUserId",
      "approvedAt",
      "contractVersion",
      "deviceId",
      "expiresAt",
      "payloadHash",
      "policyDecisionHash",
      "previewHash",
      "sessionEpoch",
    ],
    "Action approval",
  );
  if (value.contractVersion !== ACTION_INTENT_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported action-approval contract.");
  }
  for (const key of ["actionId", "actorUserId", "deviceId"] as const) {
    assertIdentifier(value[key], `Action approval ${key}`);
  }
  assertPositiveInteger(value.actionRevision, "Action approval revision");
  assertPositiveInteger(value.sessionEpoch, "Action approval session epoch");
  assertTimestamp(value.approvedAt, "Action approval approvedAt");
  assertTimestamp(value.expiresAt, "Action approval expiresAt");
  for (const key of [
    "payloadHash",
    "policyDecisionHash",
    "previewHash",
  ] as const) {
    assertSha256(value[key], `Action approval ${key}`);
  }
}

export function assertActionVerificationV1(
  value: unknown,
): asserts value is ActionVerificationV1 {
  if (!isRecord(value)) throw new TypeError("Action verification is required.");
  assertExactKeys(
    value,
    [
      "actionId",
      "checkedAt",
      "contractVersion",
      "result",
      "verifierId",
      "verificationHash",
    ],
    "Action verification",
  );
  if (value.contractVersion !== ACTION_INTENT_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported action-verification contract.");
  }
  for (const key of ["actionId", "verifierId"] as const) {
    assertIdentifier(value[key], `Action verification ${key}`);
  }
  assertTimestamp(value.checkedAt, "Action verification checkedAt");
  assertSha256(value.verificationHash, "Action verification hash");
  if (value.result !== "not_found" && value.result !== "verified") {
    throw new TypeError("Action verification result is unsupported.");
  }
}

function assertActionPolicyDecisionV1(
  value: unknown,
): asserts value is ActionPolicyDecisionV1 {
  if (!isRecord(value)) throw new TypeError("Action policy is required.");
  assertExactKeys(
    value,
    [
      "decisionHash",
      "policyVersion",
      "reasonCode",
      "requiresApproval",
      "riskTier",
    ],
    "Action policy",
  );
  assertSha256(value.decisionHash, "Action policy decisionHash");
  assertBoundedText(value.policyVersion, "Action policy version", 128);
  if (
    value.reasonCode !== "approval_required" &&
    value.reasonCode !== "critical_action_refused" &&
    value.reasonCode !== "prepare_allowed"
  ) {
    throw new TypeError("Action policy reason is unsupported.");
  }
  if (typeof value.requiresApproval !== "boolean") {
    throw new TypeError("Action policy approval requirement is invalid.");
  }
  if (![0, 1, 2, 3, 4].includes(value.riskTier as number)) {
    throw new TypeError("Action policy risk tier is unsupported.");
  }
}

function assertActionKind(value: unknown): asserts value is ActionKindV1 {
  if (!ACTION_KINDS.includes(value as ActionKindV1)) {
    throw new TypeError("Action kind is unsupported.");
  }
}

function assertBoundedText(
  value: unknown,
  label: string,
  maximum: number,
): void {
  assertNonEmptyString(value, label);
  if (value.trim().length > maximum) {
    throw new TypeError(`${label} exceeds the bounded contract limit.`);
  }
}

function assertJsonValue(
  value: unknown,
  label: string,
): asserts value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertJsonValue(item, label);
    return;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) assertJsonValue(item, label);
    return;
  }
  throw new TypeError(`${label} must be valid JSON data.`);
}
