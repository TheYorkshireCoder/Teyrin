import {
  assertAuthenticatedControlPlaneSessionV2,
  type AuthenticatedControlPlaneSessionV2,
} from "./control-plane.js";
import {
  FOUNDATION_HARDENING_CONTRACT_VERSION,
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertPositiveInteger,
  assertSha256,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

export const TASK_EVENT_V2_CONTRACT_VERSION =
  FOUNDATION_HARDENING_CONTRACT_VERSION;

export type TaskEventTypeV2 =
  | "task.cancelled"
  | "task.completed"
  | "task.created"
  | "task.failed"
  | "task.progressed"
  | "tool.completed"
  | "tool.failed"
  | "tool.started";

export type TaskEventPayloadV2 =
  | {
      readonly kind: "task.cancelled";
      readonly reason: string;
    }
  | {
      readonly kind: "task.completed";
      readonly resultHash: string;
      readonly usage?: TaskUsageV2;
    }
  | {
      readonly descriptor?: TaskDescriptorV2;
      readonly kind: "task.created";
      readonly requestFingerprint: string;
    }
  | {
      readonly errorCode: string;
      readonly kind: "task.failed";
    }
  | {
      readonly kind: "task.progressed";
      readonly message: string;
    }
  | {
      readonly kind: "tool.completed";
      readonly resultHash: string;
      readonly toolCallId: string;
    }
  | {
      readonly errorCode: string;
      readonly kind: "tool.failed";
      readonly toolCallId: string;
    }
  | {
      readonly kind: "tool.started";
      readonly requestHash: string;
      readonly toolCallId: string;
      readonly toolName: string;
    };

export type TaskFamilyV2 =
  | "chat_assistant"
  | "connector_sync"
  | "development_agent"
  | "document_processing"
  | "repository_review"
  | "scheduled_job";

export interface TaskDescriptorV2 {
  readonly family: TaskFamilyV2;
  readonly name: string;
  readonly parentTaskId?: string;
}

export interface TaskUsageV2 {
  /** Cost derived locally from measured provider token usage. */
  readonly estimatedCostUsdCents: number;
  readonly model: string;
  readonly provider: string;
  readonly totalTokens: number;
}
export interface TaskEventV2 {
  readonly contractVersion: typeof TASK_EVENT_V2_CONTRACT_VERSION;
  readonly eventHash: string;
  readonly id: string;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly payload: TaskEventPayloadV2;
  readonly previousHash?: string;
  readonly requestHash: string;
  readonly scope: CanonicalScopeV2;
  readonly sequence: number;
  readonly taskId: string;
  readonly type: TaskEventTypeV2;
}

/** Untrusted caller input. Identity, sequence, and hashes are assigned by the store. */
export interface TaskEventAppendInputV2 {
  readonly contractVersion: typeof TASK_EVENT_V2_CONTRACT_VERSION;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly payload: TaskEventPayloadV2;
  readonly taskId: string;
  readonly type: TaskEventTypeV2;
}

export interface TaskEventAppendRequestV2 {
  readonly contractVersion: typeof TASK_EVENT_V2_CONTRACT_VERSION;
  readonly input: TaskEventAppendInputV2;
  readonly session: AuthenticatedControlPlaneSessionV2;
}

export interface TaskEventAppendResultV2 {
  readonly appended: boolean;
  readonly event: TaskEventV2;
  readonly idempotency: "created" | "replayed";
}

export function assertTaskEventV2(
  value: unknown,
): asserts value is TaskEventV2 {
  if (!isRecord(value)) throw new TypeError("Task event is required.");
  assertExactKeys(
    value,
    [
      "contractVersion",
      "eventHash",
      "id",
      "idempotencyKey",
      "occurredAt",
      "payload",
      "previousHash",
      "requestHash",
      "scope",
      "sequence",
      "taskId",
      "type",
    ],
    "Task event",
  );
  if (value.contractVersion !== TASK_EVENT_V2_CONTRACT_VERSION) {
    throw new TypeError("Unsupported task-event v2 contract.");
  }
  for (const key of ["id", "idempotencyKey", "taskId"] as const) {
    assertIdentifier(value[key], `Task event ${key}`);
  }
  assertCanonicalScopeV2(value.scope, "Task event scope");
  assertTimestamp(value.occurredAt, "Task event occurredAt");
  assertPositiveInteger(value.sequence, "Task event sequence");
  assertSha256(value.eventHash, "Task event eventHash");
  assertSha256(value.requestHash, "Task event requestHash");
  if (value.previousHash !== undefined) {
    assertSha256(value.previousHash, "Task event previousHash");
  } else if (value.sequence !== 1) {
    throw new TypeError("Only the first task event may omit previousHash.");
  }
  assertTaskEventTypeV2(value.type);
  assertTaskEventPayloadV2(value.payload, value.type);
}

export function assertTaskEventAppendRequestV2(
  value: unknown,
): asserts value is TaskEventAppendRequestV2 {
  if (!isRecord(value)) throw new TypeError("Task append request is required.");
  assertExactKeys(
    value,
    ["contractVersion", "input", "session"],
    "Task append request",
  );
  if (value.contractVersion !== TASK_EVENT_V2_CONTRACT_VERSION) {
    throw new TypeError("Unsupported task append contract.");
  }
  assertTaskEventAppendInputV2(value.input);
  assertAuthenticatedControlPlaneSessionV2(value.session);
}

export function assertTaskEventAppendInputV2(
  value: unknown,
): asserts value is TaskEventAppendInputV2 {
  if (!isRecord(value)) throw new TypeError("Task append input is required.");
  assertExactKeys(
    value,
    [
      "contractVersion",
      "idempotencyKey",
      "occurredAt",
      "payload",
      "taskId",
      "type",
    ],
    "Task append input",
  );
  if (value.contractVersion !== TASK_EVENT_V2_CONTRACT_VERSION) {
    throw new TypeError("Unsupported task append input contract.");
  }
  for (const key of ["idempotencyKey", "taskId"] as const) {
    assertIdentifier(value[key], `Task append input ${key}`);
  }
  assertTimestamp(value.occurredAt, "Task append input occurredAt");
  assertTaskEventTypeV2(value.type);
  assertTaskEventPayloadV2(value.payload, value.type);
}

function assertTaskEventTypeV2(
  value: unknown,
): asserts value is TaskEventTypeV2 {
  if (
    value !== "task.cancelled" &&
    value !== "task.completed" &&
    value !== "task.created" &&
    value !== "task.failed" &&
    value !== "task.progressed" &&
    value !== "tool.completed" &&
    value !== "tool.failed" &&
    value !== "tool.started"
  ) {
    throw new TypeError("Task event type is unsupported.");
  }
}

function assertTaskEventPayloadV2(
  value: unknown,
  type: TaskEventTypeV2,
): asserts value is TaskEventPayloadV2 {
  if (!isRecord(value)) throw new TypeError("Task event payload is required.");
  if (value.kind !== type) {
    throw new TypeError("Task event payload kind must match its event type.");
  }
  switch (type) {
    case "task.created":
      assertExactKeys(
        value,
        ["descriptor", "kind", "requestFingerprint"],
        "Task created payload",
      );
      assertSha256(value.requestFingerprint, "Task request fingerprint");
      if (value.descriptor !== undefined) {
        if (!isRecord(value.descriptor))
          throw new TypeError("Task descriptor is invalid.");
        assertExactKeys(
          value.descriptor,
          ["family", "name", "parentTaskId"],
          "Task descriptor",
        );
        if (
          ![
            "chat_assistant",
            "connector_sync",
            "development_agent",
            "document_processing",
            "repository_review",
            "scheduled_job",
          ].includes(String(value.descriptor.family))
        )
          throw new TypeError("Task descriptor family is unsupported.");
        assertBoundedText(value.descriptor.name, "Task descriptor name", 240);
        if (value.descriptor.parentTaskId !== undefined)
          assertIdentifier(value.descriptor.parentTaskId, "Task parentTaskId");
      }
      return;
    case "task.progressed":
      assertExactKeys(value, ["kind", "message"], "Task progress payload");
      assertBoundedText(value.message, "Task progress message", 4_096);
      return;
    case "task.completed":
      assertExactKeys(
        value,
        ["kind", "resultHash", "usage"],
        "Task completed payload",
      );
      assertSha256(value.resultHash, "Task result hash");
      if (value.usage !== undefined) {
        if (!isRecord(value.usage))
          throw new TypeError("Task usage is invalid.");
        assertExactKeys(
          value.usage,
          ["estimatedCostUsdCents", "model", "provider", "totalTokens"],
          "Task usage",
        );
        if (
          typeof value.usage.estimatedCostUsdCents !== "number" ||
          !Number.isSafeInteger(value.usage.estimatedCostUsdCents) ||
          value.usage.estimatedCostUsdCents < 0
        )
          throw new TypeError("Task usage cost is invalid.");
        if (
          typeof value.usage.totalTokens !== "number" ||
          !Number.isSafeInteger(value.usage.totalTokens) ||
          value.usage.totalTokens < 0
        )
          throw new TypeError("Task usage tokens are invalid.");
        assertBoundedText(value.usage.model, "Task usage model", 240);
        assertBoundedText(value.usage.provider, "Task usage provider", 240);
      }
      return;
    case "task.failed":
      assertExactKeys(value, ["errorCode", "kind"], "Task failed payload");
      assertIdentifier(value.errorCode, "Task failure code");
      return;
    case "task.cancelled":
      assertExactKeys(value, ["kind", "reason"], "Task cancelled payload");
      assertBoundedText(value.reason, "Task cancellation reason", 1_024);
      return;
    case "tool.started":
      assertExactKeys(
        value,
        ["kind", "requestHash", "toolCallId", "toolName"],
        "Tool started payload",
      );
      assertIdentifier(value.toolCallId, "Tool callId");
      assertIdentifier(value.toolName, "Tool name");
      assertSha256(value.requestHash, "Tool request hash");
      return;
    case "tool.completed":
      assertExactKeys(
        value,
        ["kind", "resultHash", "toolCallId"],
        "Tool completed payload",
      );
      assertIdentifier(value.toolCallId, "Tool callId");
      assertSha256(value.resultHash, "Tool result hash");
      return;
    case "tool.failed":
      assertExactKeys(
        value,
        ["errorCode", "kind", "toolCallId"],
        "Tool failed payload",
      );
      assertIdentifier(value.toolCallId, "Tool callId");
      assertIdentifier(value.errorCode, "Tool failure code");
  }
}

function assertBoundedText(
  value: unknown,
  label: string,
  maximum: number,
): void {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > maximum
  ) {
    throw new TypeError(`${label} must be non-empty bounded text.`);
  }
}
