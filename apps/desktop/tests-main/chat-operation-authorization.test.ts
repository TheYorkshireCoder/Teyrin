import assert from "node:assert/strict";
import test from "node:test";

import { authorizesChatCancellationV1 } from "../src/main/chat-operation-authorization.js";

const identity = {
  attemptId: "attempt_current",
  conversationId: "conversation_1",
  requestId: "request_current",
  runId: "run_1",
  streamId: "stream_current",
  taskId: "task_current",
};
const capability = "a".repeat(43);
const active = {
  cancelCapability: capability,
  execution: identity,
  senderId: 7,
  sessionId: "session_current",
};

test("authorizes only the exact current chat attempt, sender, session, and capability", () => {
  assert.equal(
    authorizesChatCancellationV1({
      active,
      callerSenderId: 7,
      currentSessionId: "session_current",
      request: { ...identity, cancelCapability: capability },
    }),
    true,
  );
  for (const mutation of [
    { callerSenderId: 8 },
    { currentSessionId: "session_stale" },
    { request: { ...identity, cancelCapability: "b".repeat(43) } },
    {
      request: {
        ...identity,
        attemptId: "attempt_prior",
        cancelCapability: capability,
      },
    },
    {
      request: {
        ...identity,
        conversationId: "conversation_other",
        cancelCapability: capability,
      },
    },
  ]) {
    assert.equal(
      authorizesChatCancellationV1({
        active,
        callerSenderId: 7,
        currentSessionId: "session_current",
        request: { ...identity, cancelCapability: capability },
        ...mutation,
      }),
      false,
    );
  }
});
