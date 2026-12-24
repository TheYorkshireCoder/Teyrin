import assert from "node:assert/strict";
import test from "node:test";

import { withMainConversationId } from "../src/main/conversation-id.js";

test("an absent conversation identifier is issued by main", () => {
  let continuationChecked = false;
  const result = withMainConversationId(
    { prompt: "Hello" },
    () => {
      continuationChecked = true;
    },
    () => "conversation_main_issued",
  );
  assert.equal(result.conversationId, "conversation_main_issued");
  assert.equal(continuationChecked, false);
});

test("an existing current-workspace continuation is accepted", () => {
  let checked: string | undefined;
  const result = withMainConversationId(
    { conversationId: "conversation_existing", prompt: "Continue" },
    (conversationId) => {
      checked = conversationId;
    },
  );
  assert.equal(result.conversationId, "conversation_existing");
  assert.equal(checked, "conversation_existing");
});

test("an arbitrary or foreign renderer identifier is rejected", () => {
  assert.throws(
    () =>
      withMainConversationId(
        { conversationId: "conversation_renderer_chosen" },
        () => {
          throw new TypeError("Conversation is unavailable.");
        },
      ),
    /unavailable/,
  );
  assert.throws(
    () =>
      withMainConversationId({ conversationId: "conversation_foreign" }, () => {
        throw new TypeError("Conversation belongs to a different workspace.");
      }),
    /different workspace/,
  );
});
