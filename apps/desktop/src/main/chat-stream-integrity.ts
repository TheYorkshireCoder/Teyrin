import { createHash } from "node:crypto";

export const CHAT_STREAM_GENESIS_DIGEST_V1 = "0".repeat(64);

export interface ChatStreamPublicIdentityV1 {
  readonly attemptId: string;
  readonly conversationId: string;
  readonly requestId: string;
  readonly runId: string;
  readonly streamId: string;
  readonly taskId: string;
}

export interface ChatStreamEnvelopeV1 extends ChatStreamPublicIdentityV1 {
  readonly eventDigest: string;
  readonly payload: Record<string, unknown>;
  readonly previousDigest: string;
  readonly sequence: number;
}

export function createChatStreamEnvelopeV1(
  identity: ChatStreamPublicIdentityV1,
  payload: Record<string, unknown>,
  sequence: number,
  previousDigest: string,
): ChatStreamEnvelopeV1 {
  assertIdentity(identity);
  if (!Number.isSafeInteger(sequence) || sequence < 1)
    throw new TypeError("Chat stream sequence is invalid.");
  assertDigest(previousDigest, "Chat stream previous digest");
  const eventDigest = createHash("sha256")
    .update(
      stableChatJson({
        ...identity,
        payload,
        previousDigest,
        sequence,
      }),
      "utf8",
    )
    .digest("hex");
  return { ...identity, eventDigest, payload, previousDigest, sequence };
}

export function verifyChatStreamEnvelopeV1(
  envelope: ChatStreamEnvelopeV1,
  expectedIdentity: ChatStreamPublicIdentityV1,
  expectedSequence: number,
  expectedPreviousDigest: string,
): "accept" | "duplicate" {
  assertIdentity(expectedIdentity);
  assertIdentity(envelope);
  if (
    Object.keys(expectedIdentity).some(
      (key) =>
        envelope[key as keyof ChatStreamPublicIdentityV1] !==
        expectedIdentity[key as keyof ChatStreamPublicIdentityV1],
    )
  )
    throw new TypeError("Chat stream identity does not match.");
  assertDigest(envelope.eventDigest, "Chat stream event digest");
  const expected = createChatStreamEnvelopeV1(
    expectedIdentity,
    envelope.payload,
    envelope.sequence,
    envelope.previousDigest,
  );
  if (expected.eventDigest !== envelope.eventDigest)
    throw new TypeError("Chat stream event digest conflicts with its payload.");
  if (envelope.sequence === expectedSequence - 1) {
    if (envelope.eventDigest !== expectedPreviousDigest) {
      throw new TypeError(
        "Chat stream duplicate conflicts with durable state.",
      );
    }
    return "duplicate";
  }
  if (
    envelope.sequence !== expectedSequence ||
    envelope.previousDigest !== expectedPreviousDigest
  )
    throw new TypeError("Chat stream sequence is not contiguous.");
  return "accept";
}

export function stableChatJson(value: unknown): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableChatJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableChatJson(record[key])}`)
      .join(",")}}`;
  }
  throw new TypeError("Chat event payload must be JSON compatible.");
}

function assertIdentity(identity: ChatStreamPublicIdentityV1): void {
  for (const key of [
    "attemptId",
    "conversationId",
    "requestId",
    "runId",
    "streamId",
    "taskId",
  ] as const) {
    const value = identity[key];
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value))
      throw new TypeError("Chat stream identity is invalid.");
  }
}

function assertDigest(value: string, label: string): void {
  if (!/^[a-f0-9]{64}$/.test(value))
    throw new TypeError(`${label} is invalid.`);
}
