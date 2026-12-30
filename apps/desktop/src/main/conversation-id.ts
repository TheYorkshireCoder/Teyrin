import { randomUUID } from "node:crypto";

const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Private chats are recognised by their identifier everywhere else, so a first
 * private message must start with the matching prefix. With the ordinary one
 * its follow-ups are looked up in saved history, where they never exist.
 */
function newConversationId(value: unknown): string {
  const mode =
    value && typeof value === "object"
      ? (value as { readonly privacyMode?: unknown }).privacyMode
      : undefined;
  const prefix =
    mode === "incognito"
      ? "incog"
      : mode === "vault"
        ? "vault"
        : "conversation";
  return `${prefix}_${randomUUID()}`;
}

export function withMainConversationId(
  value: unknown,
  assertContinuation: (conversationId: string) => void,
  createId: () => string = () => newConversationId(value),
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
