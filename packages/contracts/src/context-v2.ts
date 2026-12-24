import type { ContextSourcePointer, ConversationMessage } from "./context.js";
import type { CanonicalMessage, SourceTrust } from "./model.js";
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

export const CONVERSATION_DURABLE_V2_CONTRACT_VERSION =
  FOUNDATION_HARDENING_CONTRACT_VERSION;

export interface DurableConversationEventV2 {
  readonly contentHash?: string;
  readonly contractVersion: typeof CONVERSATION_DURABLE_V2_CONTRACT_VERSION;
  readonly conversationId: string;
  readonly eventHash: string;
  readonly id: string;
  readonly message?: ConversationMessage;
  readonly occurredAt: string;
  readonly previousHash?: string;
  readonly scope: CanonicalScopeV2;
  readonly sequence: number;
  readonly type: "conversation.message_added" | "conversation.message_deleted";
}

export interface DurableConversationCheckpointV2 {
  readonly conversationId: string;
  readonly contractVersion: typeof CONVERSATION_DURABLE_V2_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly eventHash: string;
  readonly id: string;
  readonly scope: CanonicalScopeV2;
  readonly sourcePointers: readonly ContextSourcePointer[];
  readonly summaryHash: string;
  readonly throughSequence: number;
}

export interface ProviderContextMessageV2 extends CanonicalMessage {
  readonly contextItemIds: readonly string[];
  readonly sourceTrust: SourceTrust;
}

export interface ProviderContextPackageV2 {
  readonly messages: readonly ProviderContextMessageV2[];
  readonly policyMessageId: string;
}

export function assertProviderContextPackageV2(
  value: unknown,
): asserts value is ProviderContextPackageV2 {
  if (!isRecord(value))
    throw new TypeError("Provider context package is required.");
  assertExactKeys(
    value,
    ["messages", "policyMessageId"],
    "Provider context package",
  );
  assertIdentifier(value.policyMessageId, "Provider context policyMessageId");
  if (!Array.isArray(value.messages) || value.messages.length < 2) {
    throw new TypeError(
      "Provider context package requires policy and data messages.",
    );
  }
  let policyCount = 0;
  for (const message of value.messages) {
    if (!isRecord(message))
      throw new TypeError("Provider context message is invalid.");
    assertExactKeys(
      message,
      ["content", "contextItemIds", "id", "role", "sourceTrust"],
      "Provider context message",
    );
    assertIdentifier(message.id, "Provider context message id");
    if (!Array.isArray(message.content) || message.content.length === 0)
      throw new TypeError("Provider context message content is required.");
    if (!Array.isArray(message.contextItemIds))
      throw new TypeError("Provider context item ids are required.");
    for (const id of message.contextItemIds)
      assertIdentifier(id, "Provider context item id");
    if (
      message.sourceTrust !== "system" &&
      message.sourceTrust !== "user" &&
      message.sourceTrust !== "verified" &&
      message.sourceTrust !== "external"
    ) {
      throw new TypeError("Provider context source trust is unsupported.");
    }
    if (
      message.role !== "system" &&
      message.role !== "user" &&
      message.role !== "assistant" &&
      message.role !== "tool"
    ) {
      throw new TypeError("Provider context message role is unsupported.");
    }
    if (message.role === "system" || message.sourceTrust === "system") {
      if (
        message.role !== "system" ||
        message.sourceTrust !== "system" ||
        message.id !== value.policyMessageId ||
        message.contextItemIds.length !== 0
      ) {
        throw new TypeError(
          "Only the dedicated policy message may use system trust.",
        );
      }
      policyCount += 1;
    }
  }
  if (policyCount !== 1)
    throw new TypeError(
      "Provider context requires exactly one system policy message.",
    );
}

export function assertDurableConversationEventV2(
  value: unknown,
): asserts value is DurableConversationEventV2 {
  if (!isRecord(value))
    throw new TypeError("Durable conversation event is required.");
  assertExactKeys(
    value,
    [
      "contentHash",
      "contractVersion",
      "conversationId",
      "eventHash",
      "id",
      "message",
      "occurredAt",
      "previousHash",
      "scope",
      "sequence",
      "type",
    ],
    "Durable conversation event",
  );
  if (value.contractVersion !== CONVERSATION_DURABLE_V2_CONTRACT_VERSION)
    throw new TypeError("Unsupported durable conversation event contract.");
  for (const key of ["conversationId", "id"] as const)
    assertIdentifier(value[key], `Durable conversation event ${key}`);
  assertCanonicalScopeV2(value.scope, "Durable conversation event scope");
  assertPositiveInteger(value.sequence, "Durable conversation event sequence");
  assertTimestamp(value.occurredAt, "Durable conversation event occurredAt");
  assertSha256(value.eventHash, "Durable conversation event eventHash");
  if (value.previousHash !== undefined)
    assertSha256(value.previousHash, "Durable conversation event previousHash");
  if (value.contentHash !== undefined)
    assertSha256(value.contentHash, "Durable conversation event contentHash");
  if (value.type === "conversation.message_added" && !isRecord(value.message)) {
    throw new TypeError("Durable added conversation events require a message.");
  }
  if (
    value.type !== "conversation.message_added" &&
    value.type !== "conversation.message_deleted"
  ) {
    throw new TypeError("Durable conversation event type is unsupported.");
  }
}

export function assertDurableConversationCheckpointV2(
  value: unknown,
): asserts value is DurableConversationCheckpointV2 {
  if (!isRecord(value))
    throw new TypeError("Durable conversation checkpoint is required.");
  assertExactKeys(
    value,
    [
      "conversationId",
      "contractVersion",
      "createdAt",
      "eventHash",
      "id",
      "scope",
      "sourcePointers",
      "summaryHash",
      "throughSequence",
    ],
    "Durable conversation checkpoint",
  );
  if (value.contractVersion !== CONVERSATION_DURABLE_V2_CONTRACT_VERSION)
    throw new TypeError(
      "Unsupported durable conversation checkpoint contract.",
    );
  for (const key of ["conversationId", "id"] as const)
    assertIdentifier(value[key], `Durable conversation checkpoint ${key}`);
  assertCanonicalScopeV2(value.scope, "Durable conversation checkpoint scope");
  assertTimestamp(value.createdAt, "Durable conversation checkpoint createdAt");
  assertSha256(value.eventHash, "Durable conversation checkpoint eventHash");
  assertSha256(
    value.summaryHash,
    "Durable conversation checkpoint summaryHash",
  );
  assertPositiveInteger(
    value.throughSequence,
    "Durable conversation checkpoint throughSequence",
  );
  if (!Array.isArray(value.sourcePointers))
    throw new TypeError(
      "Durable conversation checkpoint sourcePointers are required.",
    );
}
