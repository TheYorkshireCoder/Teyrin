import assert from "node:assert/strict";
import test from "node:test";

import {
  CHAT_STREAM_GENESIS_DIGEST_V1,
  createChatStreamEnvelopeV1,
  verifyChatStreamEnvelopeV1,
} from "../src/main/chat-stream-integrity.js";

const identity = {
  attemptId: "attempt_1",
  conversationId: "conversation_1",
  requestId: "request_1",
  runId: "run_1",
  streamId: "stream_1",
  taskId: "task_1",
};

test("binds every stream digest to the full identity and canonical payload", () => {
  const first = createChatStreamEnvelopeV1(
    identity,
    { chatEvent: { content: "hello", type: "chat.delta" } },
    1,
    CHAT_STREAM_GENESIS_DIGEST_V1,
  );
  assert.equal(
    verifyChatStreamEnvelopeV1(
      first,
      identity,
      1,
      CHAT_STREAM_GENESIS_DIGEST_V1,
    ),
    "accept",
  );
  assert.throws(() =>
    verifyChatStreamEnvelopeV1(
      { ...first, payload: { chatEvent: { content: "changed" } } },
      identity,
      1,
      CHAT_STREAM_GENESIS_DIGEST_V1,
    ),
  );
  assert.throws(() =>
    verifyChatStreamEnvelopeV1(
      first,
      { ...identity, attemptId: "attempt_2" },
      1,
      CHAT_STREAM_GENESIS_DIGEST_V1,
    ),
  );
});

test("accepts a contiguous chain and rejects gaps, reordering, and conflicts", () => {
  const first = createChatStreamEnvelopeV1(
    identity,
    { evidencePlan: { publicWeb: "off" } },
    1,
    CHAT_STREAM_GENESIS_DIGEST_V1,
  );
  const second = createChatStreamEnvelopeV1(
    identity,
    { chatEvent: { type: "chat.started" } },
    2,
    first.eventDigest,
  );
  assert.equal(
    verifyChatStreamEnvelopeV1(second, identity, 2, first.eventDigest),
    "accept",
  );
  assert.equal(
    verifyChatStreamEnvelopeV1(first, identity, 2, first.eventDigest),
    "duplicate",
  );
  const conflictingDuplicate = createChatStreamEnvelopeV1(
    identity,
    { evidencePlan: { publicWeb: "approved" } },
    1,
    CHAT_STREAM_GENESIS_DIGEST_V1,
  );
  assert.throws(() =>
    verifyChatStreamEnvelopeV1(
      conflictingDuplicate,
      identity,
      2,
      first.eventDigest,
    ),
  );
  assert.throws(() =>
    verifyChatStreamEnvelopeV1(
      { ...second, sequence: 3 },
      identity,
      2,
      first.eventDigest,
    ),
  );
  assert.throws(() =>
    verifyChatStreamEnvelopeV1(
      { ...second, previousDigest: "f".repeat(64) },
      identity,
      2,
      first.eventDigest,
    ),
  );
});
