import { randomUUID } from "node:crypto";

const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function withMainConversationId(
  value: unknown,
  assertContinuation: (conversationId: string) => void,
  createId: () => string = () => `conversation_${randomUUID()}`,
): Record<string, unknown> & { conversationId: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Chat request is invalid.");
  }
  const record = value as Record<string, unknown>;
  if (
    record.conversationId !== undefined &&
    (typeof record.conversationId !== "string" ||
      !CONVERSATION_ID.test(record.conversationId))
  ) {
    throw new TypeError("Conversation identifier is invalid.");
  }
  if (typeof record.conversationId === "string") {
    assertContinuation(record.conversationId);
    return { ...record, conversationId: record.conversationId };
  }
  const conversationId = createId();
  if (!CONVERSATION_ID.test(conversationId)) {
    throw new TypeError("Main-issued conversation identifier is invalid.");
  }
  return { ...record, conversationId };
}
