import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  CHAT_LOOP_V1_CONTRACT_VERSION,
  DEFAULT_CHAT_LOOP_LIMITS_V1,
  assertChatLoopBudgetSnapshotV1,
  assertChatLoopEventV1,
  assertChatLoopLimitsV1,
  assertChatLoopMetricsV1,
} from "./chat-loop-v1.js";
import {
  DESKTOP_CHAT_STREAM_V4_CONTRACT_VERSION,
  assertDesktopChatStreamEventV2,
} from "./desktop-chat-v2.js";

const scope = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
};

const budget = {
  completionTokens: 0,
  estimatedCostUsdCents: 0,
  modelRounds: 0,
  promptTokens: 0,
  reservedCostUsdCents: 0,
  resultBytes: 0,
  toolCalls: 0,
  totalTokens: 0,
};

function preparedEvent() {
  return {
    budget,
    contractVersion: CHAT_LOOP_V1_CONTRACT_VERSION,
    conversationId: "conversation_1",
    eventHash: "a".repeat(64),
    id: "loop_event_1",
    occurredAt: "2026-08-30T12:00:00.000Z",
    payload: {
      anchor: {
        conversationId: "conversation_1",
        eventHash: "b".repeat(64),
        eventId: "event_1",
        messageDigest: "c".repeat(64),
        sequence: 1,
      },
      inputFingerprint: "d".repeat(64),
      kind: "run.prepared" as const,
    },
    round: 1,
    runId: "loop_1",
    scope,
    sequence: 1,
    state: "preparing" as const,
    taskId: "task_1",
    type: "run.prepared" as const,
  };
}

test("validates the versioned bounded-loop prepared and results-ready states", () => {
  assertChatLoopLimitsV1(DEFAULT_CHAT_LOOP_LIMITS_V1);
  assertChatLoopBudgetSnapshotV1(budget, DEFAULT_CHAT_LOOP_LIMITS_V1);
  assertChatLoopEventV1(preparedEvent());
  assertChatLoopEventV1({
    ...preparedEvent(),
    eventHash: "e".repeat(64),
    id: "loop_event_2",
    payload: { kind: "round.results_ready" as const },
    previousHash: "a".repeat(64),
    sequence: 2,
    state: "tool_results_ready" as const,
    type: "round.results_ready" as const,
  });
});

test("requires explicit dispatch and batch audit binding fields", () => {
  const dispatch = {
    ...preparedEvent(),
    eventHash: "e".repeat(64),
    id: "loop_event_dispatch",
    payload: {
      classification: "internal" as const,
      kind: "round.dispatch_intent" as const,
      manifestDigest: "f".repeat(64),
      requestHash: "a".repeat(64),
      requestId: "model_1",
      route: {
        digest: "b".repeat(64),
        model: "fixture-model",
        profileId: "fixture-profile",
        provider: "fixture-provider",
      },
    },
    previousHash: "a".repeat(64),
    sequence: 2,
    state: "model_running" as const,
    type: "round.dispatch_intent" as const,
  };
  assertChatLoopEventV1(dispatch);
  assert.throws(() => {
    const { classification, ...payload } = dispatch.payload;
    void classification;
    assertChatLoopEventV1({ ...dispatch, payload });
  });

  const batch = {
    ...preparedEvent(),
    eventHash: "f".repeat(64),
    id: "loop_event_batch",
    payload: {
      callIds: ["call_1"],
      classification: "internal" as const,
      kind: "tool.batch.proposed" as const,
      manifestDigest: "f".repeat(64),
      requestId: "model_1",
    },
    previousHash: "a".repeat(64),
    sequence: 2,
    state: "tool_calls_proposed" as const,
    type: "tool.batch.proposed" as const,
  };
  assertChatLoopEventV1(batch);
  assert.throws(() => {
    const { requestId, ...payload } = batch.payload;
    void requestId;
    assertChatLoopEventV1({ ...batch, payload });
  });
});

test("rejects inconsistent bounded-loop budgets and malformed response classification", () => {
  assert.throws(() =>
    assertChatLoopLimitsV1({
      ...DEFAULT_CHAT_LOOP_LIMITS_V1,
      maxToolCallsPerRound: DEFAULT_CHAT_LOOP_LIMITS_V1.maxToolCalls + 1,
    }),
  );
  assert.throws(() =>
    assertChatLoopBudgetSnapshotV1(
      { ...budget, totalTokens: 1 },
      DEFAULT_CHAT_LOOP_LIMITS_V1,
    ),
  );
  assert.throws(() =>
    assertChatLoopEventV1({
      ...preparedEvent(),
      payload: {
        completion: {
          content: [{ text: "Tool result received.", type: "text" as const }],
          id: "assistant_1",
          role: "assistant" as const,
          sourceTrust: "external" as const,
        },
        kind: "round.response_recorded" as const,
        responseClassification: "lower" as never,
        responseHash: "f".repeat(64),
        usage: { completionTokens: 1, promptTokens: 1, totalTokens: 2 },
      },
      state: "model_response_recorded" as const,
      type: "round.response_recorded" as const,
    }),
  );
});

test("validates deterministic terminal metrics and rejects durations beyond the active policy", () => {
  const metrics = {
    modelRounds: 2,
    toolExecutionDurationMs: 15,
    toolRounds: 1,
    totalDurationMs: 25,
  };
  assertChatLoopMetricsV1(metrics, DEFAULT_CHAT_LOOP_LIMITS_V1);
  assertChatLoopEventV1({
    ...preparedEvent(),
    eventHash: "e".repeat(64),
    id: "loop_event_terminal",
    payload: {
      errorCode: "provider_failed",
      kind: "run.failed" as const,
      metrics,
    },
    previousHash: "a".repeat(64),
    sequence: 2,
    state: "failed" as const,
    type: "run.failed" as const,
  });
  assert.throws(() =>
    assertChatLoopMetricsV1(
      {
        ...metrics,
        totalDurationMs: DEFAULT_CHAT_LOOP_LIMITS_V1.maxWallClockMs + 1,
      },
      DEFAULT_CHAT_LOOP_LIMITS_V1,
    ),
  );
});

test("publishes a closed discriminated bounded-loop event schema", () => {
  const schema = JSON.parse(
    readFileSync(
      new URL("../schemas/chat-loop-v1.schema.json", import.meta.url),
      "utf8",
    ),
  ) as {
    readonly additionalProperties?: boolean;
    readonly $defs?: {
      readonly payload?: {
        readonly oneOf?: readonly { readonly additionalProperties?: boolean }[];
      };
    };
  };
  assert.equal(schema.additionalProperties, false);
  const payloads = schema.$defs?.payload?.oneOf;
  assert.ok(Array.isArray(payloads));
  assert.equal(payloads.length, 14);
  assert.equal(
    payloads.every((payload) => payload.additionalProperties === false),
    true,
  );
});
test("applies the active policy's per-round tool-call ceiling", () => {
  assert.throws(() =>
    assertChatLoopEventV1(
      {
        ...preparedEvent(),
        eventHash: "e".repeat(64),
        id: "loop_event_policy_limit",
        payload: {
          callIds: ["call_1", "call_2"],
          classification: "internal" as const,
          kind: "tool.batch.proposed" as const,
          manifestDigest: "f".repeat(64),
          requestId: "model_1",
        },
        previousHash: "a".repeat(64),
        sequence: 2,
        state: "tool_calls_proposed" as const,
        type: "tool.batch.proposed" as const,
      },
      {
        ...DEFAULT_CHAT_LOOP_LIMITS_V1,
        maxToolCalls: 2,
        maxToolCallsPerRound: 1,
      },
    ),
  );
});

test("accepts an empty trusted response reset and rejects stale payloads", () => {
  const reset = {
    contractVersion: DESKTOP_CHAT_STREAM_V4_CONTRACT_VERSION,
    conversationId: "conversation_1",
    occurredAt: "2026-08-30T12:00:00.000Z",
    requestId: "request_1",
    sequence: 1,
    taskId: "task_1",
    type: "chat.response_reset" as const,
  };
  assert.doesNotThrow(() => assertDesktopChatStreamEventV2(reset));
  assert.throws(() =>
    assertDesktopChatStreamEventV2({ ...reset, content: "stale draft" }),
  );
  assert.throws(() =>
    assertDesktopChatStreamEventV2({
      ...reset,
      usage: {
        completionTokens: 10,
        model: "deepseek-chat",
        promptTokens: 100,
        provider: "DeepSeek",
      },
    }),
  );
});

test("accepts chat.completed usage with cacheReadTokens and cacheCreationTokens and preserves backward compatibility", () => {
  const baseCompleted = {
    contractVersion: DESKTOP_CHAT_STREAM_V4_CONTRACT_VERSION,
    conversationId: "conversation_1",
    occurredAt: "2026-08-30T12:00:00.000Z",
    requestId: "request_1",
    sequence: 3,
    taskId: "task_1",
    type: "chat.completed" as const,
  };

  // Backward-compatible usage without cache fields
  assert.doesNotThrow(() =>
    assertDesktopChatStreamEventV2({
      ...baseCompleted,
      usage: {
        completionTokens: 200,
        costUsd: 0.0042,
        model: "deepseek-chat",
        promptTokens: 10_000,
        provider: "DeepSeek",
      },
    }),
  );

  // Additive cacheReadTokens + cacheCreationTokens (including 0)
  assert.doesNotThrow(() =>
    assertDesktopChatStreamEventV2({
      ...baseCompleted,
      usage: {
        cacheCreationTokens: 150,
        cacheReadTokens: 9_800,
        completionTokens: 200,
        costUsd: 0.0011,
        model: "deepseek-chat",
        promptTokens: 10_000,
        provider: "DeepSeek",
      },
    }),
  );
  assert.doesNotThrow(() =>
    assertDesktopChatStreamEventV2({
      ...baseCompleted,
      usage: {
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        completionTokens: 10,
        model: "deepseek-chat",
        promptTokens: 50,
        provider: "DeepSeek",
      },
    }),
  );

  // Rejects negative or non-integer cache token counts
  assert.throws(() =>
    assertDesktopChatStreamEventV2({
      ...baseCompleted,
      usage: {
        cacheReadTokens: -1,
        completionTokens: 10,
        model: "deepseek-chat",
        promptTokens: 50,
        provider: "DeepSeek",
      },
    }),
  );
  assert.throws(() =>
    assertDesktopChatStreamEventV2({
      ...baseCompleted,
      usage: {
        cacheReadTokens: 12.5,
        completionTokens: 10,
        model: "deepseek-chat",
        promptTokens: 50,
        provider: "DeepSeek",
      },
    }),
  );
  assert.throws(() =>
    assertDesktopChatStreamEventV2({
      ...baseCompleted,
      usage: {
        cacheCreationTokens: -5,
        completionTokens: 10,
        model: "deepseek-chat",
        promptTokens: 50,
        provider: "DeepSeek",
      },
    }),
  );

  // Schema stays aligned with additive usage.cacheReadTokens & cacheCreationTokens
  const schema = JSON.parse(
    readFileSync(
      new URL("../schemas/desktop-chat-stream-v4.schema.json", import.meta.url),
      "utf8",
    ),
  ) as {
    readonly properties: {
      readonly usage?: {
        readonly properties?: Record<
          string,
          { readonly minimum?: number; readonly type?: string }
        >;
      };
    };
  };
  assert.deepEqual(schema.properties.usage?.properties?.cacheReadTokens, {
    minimum: 0,
    type: "integer",
  });
  assert.deepEqual(schema.properties.usage?.properties?.cacheCreationTokens, {
    minimum: 0,
    type: "integer",
  });
});
