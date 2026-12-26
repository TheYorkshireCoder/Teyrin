import type { DataClassification } from "./memory.js";
import {
  assertChatRunSourceLocatorV1,
  type ChatRunSourceLocatorV1,
} from "./chat-run-v1.js";
import {
  assertCanonicalMessage,
  type CanonicalMessage,
  type ModelUsage,
} from "./model.js";
import {
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertPositiveInteger,
  assertSha256,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

/** Repository-owned durable loop state; provider types never enter this model. */
export const CHAT_LOOP_V1_CONTRACT_VERSION = "2026-08-30" as const;

/**
 * What one chat request may spend. Token limits are cumulative over every
 * round; the cost cap is the control the person sets in Settings.
 */
export const DEFAULT_CHAT_LOOP_LIMITS_V1 = {
  maxCompletionTokens: 64_000,
  maxModelRounds: 24,
  maxPromptTokens: 1_500_000,
  maxResultBytesPerCall: 65_536,
  maxToolCalls: 60,
  maxToolCallsPerRound: 12,
  maxToolResultBytes: 1_048_576,
  maxTotalTokens: 1_564_000,
  maxWallClockMs: 600_000,
  maxEstimatedCostUsdCents: 50,
} as const;

/**
 * Generous coding-session defaults when an active coding workspace is open:
 * long multi-file edit / test / fix loops up to 260 rounds without artificial
 * truncation.
 */
export const CODING_CHAT_LOOP_LIMITS_V1 = {
  maxCompletionTokens: 1_200_000,
  maxModelRounds: 260,
  maxPromptTokens: 48_000_000,
  maxResultBytesPerCall: 131_072,
  maxToolCalls: 600,
  maxToolCallsPerRound: 20,
  maxToolResultBytes: 8_388_608,
  maxTotalTokens: 49_200_000,
  maxWallClockMs: 3_600_000,
  maxEstimatedCostUsdCents: 1_000,
} as const;

/** Hard ceilings: settings can lower any limit but never raise one past these. */
export const CHAT_LOOP_LIMIT_CEILINGS_V1 = {
  maxCompletionTokens: 2_000_000,
  maxModelRounds: 300,
  maxPromptTokens: 64_000_000,
  maxResultBytesPerCall: 262_144,
  maxToolCalls: 1_000,
  maxToolCallsPerRound: 32,
  maxToolResultBytes: 16_777_216,
  maxTotalTokens: 66_000_000,
  maxWallClockMs: 7_200_000,
  maxEstimatedCostUsdCents: 5_000,
} as const;

export interface ChatLoopLimitsV1 {
  readonly maxCompletionTokens: number;
  readonly maxEstimatedCostUsdCents: number;
  readonly maxModelRounds: number;
  readonly maxPromptTokens: number;
  readonly maxResultBytesPerCall: number;
  readonly maxToolCalls: number;
  readonly maxToolCallsPerRound: number;
  readonly maxToolResultBytes: number;
  readonly maxTotalTokens: number;
  readonly maxWallClockMs: number;
}

export interface ChatLoopBudgetSnapshotV1 {
  readonly completionTokens: number;
  readonly estimatedCostUsdCents: number;
  readonly modelRounds: number;
  readonly promptTokens: number;
  readonly reservedCostUsdCents: number;
  readonly resultBytes: number;
  readonly toolCalls: number;
  readonly totalTokens: number;
}

/** Deterministic timings are main-clock observations, never provider claims. */
export interface ChatLoopMetricsV1 {
  readonly modelRounds: number;
  readonly toolExecutionDurationMs: number;
  readonly toolRounds: number;
  readonly totalDurationMs: number;
}

export interface ChatLoopConversationAnchorV1 {
  readonly conversationId: string;
  readonly eventHash: string;
  readonly eventId: string;
  readonly messageDigest: string;
  readonly sequence: number;
}

/**
 * Opaque main-derived identity for the approved provider destination. The
 * digest covers the actual provider configuration without persisting endpoint
 * URLs, credentials or provider-native identifiers in loop state.
 */
export interface ChatLoopRouteIdentityV1 {
  readonly digest: string;
  readonly model: string;
  readonly profileId: string;
  readonly provider: string;
}

export type ChatLoopStateV1 =
  | "cancelled"
  | "completed"
  | "failed"
  | "model_continuation"
  | "model_response_recorded"
  | "model_running"
  | "preparing"
  | "tool_calls_proposed"
  | "tool_execution"
  | "tool_results_ready";

export type ChatLoopDispatchFailureCodeV1 =
  "network" | "rate_limited" | "unavailable";

export type ChatLoopEventTypeV1 =
  | "round.continuation_ready"
  | "round.dispatch_failed"
  | "round.dispatch_intent"
  | "round.response_recorded"
  | "round.results_ready"
  | "round.synthesis_ready"
  | "run.cancelled"
  | "run.completed"
  | "run.failed"
  | "run.prepared"
  | "tool.batch.proposed"
  | "tool.completed"
  | "tool.failed"
  | "tool.started"
  | "transcript.invalidated";

export interface ChatLoopEventV1 {
  readonly budget: ChatLoopBudgetSnapshotV1;
  readonly contractVersion: typeof CHAT_LOOP_V1_CONTRACT_VERSION;
  readonly conversationId: string;
  readonly eventHash: string;
  readonly id: string;
  readonly occurredAt: string;
  readonly payload: ChatLoopEventPayloadV1;
  readonly previousHash?: string;
  readonly round: number;
  readonly runId: string;
  readonly scope: CanonicalScopeV2;
  readonly sequence: number;
  readonly state: ChatLoopStateV1;
  readonly taskId: string;
  readonly type: ChatLoopEventTypeV1;
}

export interface ChatLoopTurnContextMessageV1 {
  readonly classification: DataClassification;
  readonly message: CanonicalMessage;
}

export type ChatLoopEventPayloadV1 =
  | {
      readonly anchor: ChatLoopConversationAnchorV1;
      readonly contextMessages?: readonly ChatLoopTurnContextMessageV1[];
      readonly inputFingerprint: string;
      readonly kind: "run.prepared";
      readonly localTimeLine?: string;
      readonly parentChatAttemptId?: string;
      readonly parentChatRunId?: string;
    }
  | {
      /**
       * The route failed before producing anything (rate limit, outage or
       * network), so the round is dispatched again on the next route.
       */
      readonly errorCode: ChatLoopDispatchFailureCodeV1;
      readonly kind: "round.dispatch_failed";
      readonly requestId: string;
    }
  | {
      readonly classification: DataClassification;
      readonly kind: "round.dispatch_intent";
      readonly manifestDigest: string;
      readonly requestHash: string;
      readonly requestId: string;
      readonly route: ChatLoopRouteIdentityV1;
    }
  | {
      readonly completion: CanonicalMessage;
      readonly kind: "round.response_recorded";
      readonly responseClassification: DataClassification;
      readonly responseHash: string;
      readonly usage: ModelUsage;
    }
  | {
      readonly callIds: readonly string[];
      readonly classification: DataClassification;
      readonly kind: "tool.batch.proposed";
      readonly manifestDigest: string;
      readonly requestId: string;
    }
  | {
      readonly kind: "tool.started";
      readonly requestHash: string;
      readonly toolCallId: string;
      readonly toolName: string;
    }
  | {
      readonly durationMs: number;
      readonly kind: "tool.completed";
      readonly result: CanonicalMessage;
      readonly resultClassification: DataClassification;
      readonly resultHash: string;
      readonly sourceLocators?: readonly ChatRunSourceLocatorV1[];
    }
  | {
      readonly durationMs: number;
      readonly errorCode: string;
      readonly kind: "tool.failed";
      readonly result: CanonicalMessage;
      readonly resultClassification: DataClassification;
      readonly resultHash: string;
      readonly sourceLocators?: readonly ChatRunSourceLocatorV1[];
    }
  | {
      readonly allowRouteTransition?: true;
      readonly kind: "round.continuation_ready";
    }
  | { readonly kind: "round.results_ready" }
  | { readonly kind: "round.synthesis_ready" }
  | {
      readonly assistantAnchor: ChatLoopConversationAnchorV1;
      readonly completionHash: string;
      readonly finalClassification: DataClassification;
      readonly kind: "run.completed";
      readonly metrics: ChatLoopMetricsV1;
    }
  | {
      readonly errorCode: string;
      readonly kind: "run.failed";
      readonly metrics: ChatLoopMetricsV1;
    }
  | {
      readonly kind: "run.cancelled";
      readonly metrics: ChatLoopMetricsV1;
      readonly reason: string;
    }
  | { readonly kind: "transcript.invalidated"; readonly reason: string };

export function assertChatLoopLimitsV1(
  value: unknown,
): asserts value is ChatLoopLimitsV1 {
  if (!isRecord(value)) throw new TypeError("Chat loop limits are required.");
  assertExactKeys(
    value,
    [
      "maxCompletionTokens",
      "maxEstimatedCostUsdCents",
      "maxModelRounds",
      "maxPromptTokens",
      "maxResultBytesPerCall",
      "maxToolCalls",
      "maxToolCallsPerRound",
      "maxToolResultBytes",
      "maxTotalTokens",
      "maxWallClockMs",
    ],
    "Chat loop limits",
  );
  for (const key of Object.keys(DEFAULT_CHAT_LOOP_LIMITS_V1) as Array<
    keyof ChatLoopLimitsV1
  >) {
    const candidate = value[key];
    if (
      typeof candidate !== "number" ||
      !Number.isSafeInteger(candidate) ||
      candidate < 1 ||
      candidate > CHAT_LOOP_LIMIT_CEILINGS_V1[key]
    ) {
      throw new TypeError(`Chat loop ${key} exceeds the hard ceiling.`);
    }
  }
  const checked = value as unknown as ChatLoopLimitsV1;
  if (
    checked.maxToolCallsPerRound > checked.maxToolCalls ||
    checked.maxResultBytesPerCall > checked.maxToolResultBytes ||
    checked.maxTotalTokens <
      checked.maxPromptTokens + checked.maxCompletionTokens
  ) {
    throw new TypeError("Chat loop limits are inconsistent.");
  }
}

export function assertChatLoopBudgetSnapshotV1(
  value: unknown,
  limits: ChatLoopLimitsV1,
): asserts value is ChatLoopBudgetSnapshotV1 {
  if (!isRecord(value)) throw new TypeError("Chat loop budget is required.");
  assertExactKeys(
    value,
    [
      "completionTokens",
      "estimatedCostUsdCents",
      "modelRounds",
      "promptTokens",
      "reservedCostUsdCents",
      "resultBytes",
      "toolCalls",
      "totalTokens",
    ],
    "Chat loop budget",
  );
  const bounds: Record<keyof ChatLoopBudgetSnapshotV1, number> = {
    completionTokens: limits.maxCompletionTokens,
    estimatedCostUsdCents: limits.maxEstimatedCostUsdCents,
    modelRounds: limits.maxModelRounds,
    promptTokens: limits.maxPromptTokens,
    reservedCostUsdCents: limits.maxEstimatedCostUsdCents,
    resultBytes: limits.maxToolResultBytes,
    toolCalls: limits.maxToolCalls,
    totalTokens: limits.maxTotalTokens,
  };
  for (const [key, maximum] of Object.entries(bounds) as Array<
    [keyof ChatLoopBudgetSnapshotV1, number]
  >) {
    const candidate = value[key];
    if (
      typeof candidate !== "number" ||
      !Number.isSafeInteger(candidate) ||
      candidate < 0 ||
      candidate > maximum
    ) {
      throw new TypeError(`Chat loop budget ${key} is invalid.`);
    }
  }
  const checked = value as unknown as ChatLoopBudgetSnapshotV1;
  if (
    checked.totalTokens !== checked.promptTokens + checked.completionTokens ||
    checked.estimatedCostUsdCents + checked.reservedCostUsdCents >
      limits.maxEstimatedCostUsdCents
  ) {
    throw new TypeError("Chat loop budget is inconsistent.");
  }
}

export function assertChatLoopMetricsV1(
  value: unknown,
  limits: ChatLoopLimitsV1 = DEFAULT_CHAT_LOOP_LIMITS_V1,
): asserts value is ChatLoopMetricsV1 {
  assertChatLoopLimitsV1(limits);
  if (!isRecord(value)) throw new TypeError("Chat loop metrics are required.");
  assertExactKeys(
    value,
    ["modelRounds", "toolExecutionDurationMs", "toolRounds", "totalDurationMs"],
    "Chat loop metrics",
  );
  const ceilings = {
    modelRounds: limits.maxModelRounds,
    toolExecutionDurationMs: limits.maxToolCalls * limits.maxWallClockMs,
    toolRounds: limits.maxModelRounds,
    totalDurationMs: limits.maxWallClockMs,
  } as const;
  for (const [key, maximum] of Object.entries(ceilings) as Array<
    [keyof ChatLoopMetricsV1, number]
  >) {
    const candidate = value[key];
    if (
      typeof candidate !== "number" ||
      !Number.isSafeInteger(candidate) ||
      candidate < 0 ||
      candidate > maximum
    ) {
      throw new TypeError(`Chat loop metric ${key} is invalid.`);
    }
  }
  const checked = value as unknown as ChatLoopMetricsV1;
  if (checked.toolRounds > checked.modelRounds) {
    throw new TypeError("Chat loop metrics are inconsistent.");
  }
}

export function assertChatLoopConversationAnchorV1(
  value: unknown,
): asserts value is ChatLoopConversationAnchorV1 {
  if (!isRecord(value)) throw new TypeError("Chat loop anchor is required.");
  assertExactKeys(
    value,
    ["conversationId", "eventHash", "eventId", "messageDigest", "sequence"],
    "Chat loop anchor",
  );
  assertIdentifier(value.conversationId, "Chat loop anchor conversationId");
  assertIdentifier(value.eventId, "Chat loop anchor eventId");
  assertSha256(value.eventHash, "Chat loop anchor eventHash");
  assertSha256(value.messageDigest, "Chat loop anchor messageDigest");
  assertPositiveInteger(value.sequence, "Chat loop anchor sequence");
}

export function assertChatLoopRouteIdentityV1(
  value: unknown,
): asserts value is ChatLoopRouteIdentityV1 {
  if (!isRecord(value)) throw new TypeError("Chat loop route is required.");
  assertExactKeys(
    value,
    ["digest", "model", "profileId", "provider"],
    "Chat loop route",
  );
  assertSha256(value.digest, "Chat loop route digest");
  for (const key of ["model", "profileId", "provider"] as const) {
    if (typeof value[key] !== "string" || value[key].trim().length === 0) {
      throw new TypeError(`Chat loop route ${key} is invalid.`);
    }
  }
}

export function assertChatLoopEventV1(
  value: unknown,
  limits: ChatLoopLimitsV1 = DEFAULT_CHAT_LOOP_LIMITS_V1,
): asserts value is ChatLoopEventV1 {
  assertChatLoopLimitsV1(limits);
  if (!isRecord(value)) throw new TypeError("Chat loop event is required.");
  assertExactKeys(
    value,
    [
      "budget",
      "contractVersion",
      "conversationId",
      "eventHash",
      "id",
      "occurredAt",
      "payload",
      "previousHash",
      "round",
      "runId",
      "scope",
      "sequence",
      "state",
      "taskId",
      "type",
    ],
    "Chat loop event",
  );
  if (value.contractVersion !== CHAT_LOOP_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported chat loop contract version.");
  }
  for (const key of ["conversationId", "id", "runId", "taskId"] as const) {
    assertIdentifier(value[key], `Chat loop ${key}`);
  }
  assertCanonicalScopeV2(value.scope, "Chat loop scope");
  assertTimestamp(value.occurredAt, "Chat loop occurredAt");
  assertSha256(value.eventHash, "Chat loop eventHash");
  if (value.previousHash !== undefined) {
    assertSha256(value.previousHash, "Chat loop previousHash");
  } else if (value.sequence !== 1) {
    throw new TypeError(
      "Only the first chat loop event may omit previousHash.",
    );
  }
  assertPositiveInteger(value.sequence, "Chat loop sequence");
  assertPositiveInteger(value.round, "Chat loop round");
  if (!CHAT_LOOP_STATES.includes(value.state as ChatLoopStateV1)) {
    throw new TypeError("Chat loop state is unsupported.");
  }
  if (!CHAT_LOOP_EVENT_TYPES.includes(value.type as ChatLoopEventTypeV1)) {
    throw new TypeError("Chat loop event type is unsupported.");
  }
  assertChatLoopBudgetSnapshotV1(value.budget, limits);
  assertChatLoopPayload(
    value.payload,
    value.type as ChatLoopEventTypeV1,
    limits,
  );
}

const CHAT_LOOP_STATES: readonly ChatLoopStateV1[] = [
  "cancelled",
  "completed",
  "failed",
  "model_continuation",
  "model_response_recorded",
  "model_running",
  "preparing",
  "tool_calls_proposed",
  "tool_execution",
  "tool_results_ready",
];

const CHAT_LOOP_EVENT_TYPES: readonly ChatLoopEventTypeV1[] = [
  "round.continuation_ready",
  "round.dispatch_failed",
  "round.dispatch_intent",
  "round.response_recorded",
  "round.results_ready",
  "round.synthesis_ready",
  "run.cancelled",
  "run.completed",
  "run.failed",
  "run.prepared",
  "tool.batch.proposed",
  "tool.completed",
  "tool.failed",
  "tool.started",
  "transcript.invalidated",
];

function assertChatLoopPayload(
  value: unknown,
  type: ChatLoopEventTypeV1,
  limits: ChatLoopLimitsV1,
): asserts value is ChatLoopEventPayloadV1 {
  if (!isRecord(value)) throw new TypeError("Chat loop payload is required.");
  if (value.kind !== type) {
    throw new TypeError("Chat loop payload kind must match its event type.");
  }
  switch (type) {
    case "run.prepared":
      assertExactKeys(
        value,
        [
          "anchor",
          "contextMessages",
          "inputFingerprint",
          "kind",
          "localTimeLine",
          "parentChatAttemptId",
          "parentChatRunId",
        ],
        type,
      );
      assertChatLoopConversationAnchorV1(value.anchor);
      assertSha256(value.inputFingerprint, "Chat loop input fingerprint");
      if (value.contextMessages !== undefined) {
        if (
          !Array.isArray(value.contextMessages) ||
          value.contextMessages.length > 64
        ) {
          throw new TypeError(
            "Chat loop contextMessages must be a bounded array.",
          );
        }
        for (const entry of value.contextMessages) {
          if (!isRecord(entry)) {
            throw new TypeError("Chat loop context message must be an object.");
          }
          assertExactKeys(
            entry,
            ["classification", "message"],
            "run.prepared.contextMessages",
          );
          assertClassification(entry.classification);
          assertCanonicalMessage(entry.message);
        }
      }
      if (value.localTimeLine !== undefined) {
        if (
          typeof value.localTimeLine !== "string" ||
          value.localTimeLine.length === 0 ||
          value.localTimeLine.length > 256
        ) {
          throw new TypeError(
            "Chat loop localTimeLine must be a bounded non-empty string.",
          );
        }
      }
      if (
        (value.parentChatAttemptId === undefined) !==
        (value.parentChatRunId === undefined)
      ) {
        throw new TypeError("Chat loop parent identity must be complete.");
      }
      if (value.parentChatAttemptId !== undefined) {
        assertIdentifier(
          value.parentChatAttemptId,
          "Chat loop parentChatAttemptId",
        );
        assertIdentifier(value.parentChatRunId, "Chat loop parentChatRunId");
      }
      return;
    case "round.dispatch_failed":
      assertExactKeys(value, ["errorCode", "kind", "requestId"], type);
      if (
        !["network", "rate_limited", "unavailable"].includes(
          String(value.errorCode),
        )
      )
        throw new TypeError("Chat loop dispatch failure code is invalid.");
      assertIdentifier(value.requestId, "Chat loop requestId");
      return;
    case "round.dispatch_intent":
      assertExactKeys(
        value,
        [
          "classification",
          "kind",
          "manifestDigest",
          "requestHash",
          "requestId",
          "route",
        ],
        type,
      );
      assertClassification(value.classification);
      assertSha256(value.manifestDigest, "Chat loop manifest digest");
      assertSha256(value.requestHash, "Chat loop request hash");
      assertIdentifier(value.requestId, "Chat loop requestId");
      assertChatLoopRouteIdentityV1(value.route);
      return;
    case "round.response_recorded":
      assertExactKeys(
        value,
        [
          "completion",
          "kind",
          "responseClassification",
          "responseHash",
          "usage",
        ],
        type,
      );
      assertCanonicalMessage(value.completion);
      if (value.completion.role !== "assistant") {
        throw new TypeError("Chat loop response must be an assistant message.");
      }
      assertClassification(value.responseClassification);
      assertSha256(value.responseHash, "Chat loop response hash");
      assertUsage(value.usage);
      return;
    case "tool.batch.proposed":
      assertExactKeys(
        value,
        ["callIds", "classification", "kind", "manifestDigest", "requestId"],
        type,
      );
      assertClassification(value.classification);
      assertSha256(value.manifestDigest, "Chat loop manifest digest");
      assertIdentifier(value.requestId, "Chat loop requestId");
      if (
        !Array.isArray(value.callIds) ||
        value.callIds.length === 0 ||
        value.callIds.length > limits.maxToolCallsPerRound
      ) {
        throw new TypeError("Chat loop tool batch IDs are invalid.");
      }
      for (const callId of value.callIds) {
        assertIdentifier(callId, "Chat loop tool call ID");
      }
      if (new Set(value.callIds).size !== value.callIds.length) {
        throw new TypeError("Chat loop tool batch IDs must be unique.");
      }
      return;
    case "tool.started":
      assertExactKeys(
        value,
        ["kind", "requestHash", "toolCallId", "toolName"],
        type,
      );
      assertSha256(value.requestHash, "Chat loop tool request hash");
      assertIdentifier(value.toolCallId, "Chat loop toolCallId");
      assertIdentifier(value.toolName, "Chat loop toolName");
      return;
    case "tool.completed":
    case "tool.failed":
      assertToolTerminalPayload(value, type, limits);
      return;
    case "round.continuation_ready":
      if ("allowRouteTransition" in value) {
        assertExactKeys(value, ["allowRouteTransition", "kind"], type);
        if (value.allowRouteTransition !== true) {
          throw new TypeError(
            `${type} allowRouteTransition must be true when present.`,
          );
        }
      } else {
        assertExactKeys(value, ["kind"], type);
      }
      return;
    case "round.results_ready":
    case "round.synthesis_ready":
      assertExactKeys(value, ["kind"], type);
      return;
    case "run.completed":
      assertExactKeys(
        value,
        [
          "assistantAnchor",
          "completionHash",
          "finalClassification",
          "kind",
          "metrics",
        ],
        type,
      );
      assertChatLoopConversationAnchorV1(value.assistantAnchor);
      assertSha256(value.completionHash, "Chat loop completion hash");
      assertClassification(value.finalClassification);
      assertChatLoopMetricsV1(value.metrics, limits);
      return;
    case "run.failed":
      assertExactKeys(value, ["errorCode", "kind", "metrics"], type);
      assertIdentifier(value.errorCode, "Chat loop error code");
      assertChatLoopMetricsV1(value.metrics, limits);
      return;
    case "run.cancelled":
      assertExactKeys(value, ["kind", "metrics", "reason"], type);
      assertChatLoopMetricsV1(value.metrics, limits);
      assertBoundedText(value.reason, "Chat loop reason", 1_024);
      return;
    case "transcript.invalidated":
      assertExactKeys(value, ["kind", "reason"], type);
      assertBoundedText(value.reason, "Chat loop reason", 1_024);
      return;
  }
}

function assertToolTerminalPayload(
  value: Record<string, unknown>,
  type: "tool.completed" | "tool.failed",
  limits: ChatLoopLimitsV1,
): void {
  const keys =
    type === "tool.completed"
      ? [
          "durationMs",
          "kind",
          "result",
          "resultClassification",
          "resultHash",
          "sourceLocators",
        ]
      : [
          "durationMs",
          "errorCode",
          "kind",
          "result",
          "resultClassification",
          "resultHash",
          "sourceLocators",
        ];
  assertExactKeys(value, keys, type);
  assertCanonicalMessage(value.result);
  if (value.result.role !== "tool") {
    throw new TypeError(
      "Chat loop tool terminal result must be a tool message.",
    );
  }
  assertClassification(value.resultClassification);
  if (value.sourceLocators !== undefined) {
    if (
      !Array.isArray(value.sourceLocators) ||
      value.sourceLocators.length > 64
    )
      throw new TypeError("Chat loop source locators exceed policy.");
    value.sourceLocators.forEach(assertChatRunSourceLocatorV1);
  }
  if (
    typeof value.durationMs !== "number" ||
    !Number.isSafeInteger(value.durationMs) ||
    value.durationMs < 0 ||
    value.durationMs > limits.maxWallClockMs
  ) {
    throw new TypeError("Chat loop tool duration is invalid.");
  }
  assertSha256(value.resultHash, "Chat loop result hash");
  if (type === "tool.failed") {
    assertIdentifier(value.errorCode, "Chat loop tool error code");
  }
}

function assertUsage(value: unknown): asserts value is ModelUsage {
  if (!isRecord(value))
    throw new TypeError("Chat loop model usage is required.");
  assertExactKeys(
    value,
    ["completionTokens", "promptTokens", "totalTokens"],
    "Chat loop model usage",
  );
  for (const key of [
    "completionTokens",
    "promptTokens",
    "totalTokens",
  ] as const) {
    if (
      typeof value[key] !== "number" ||
      !Number.isSafeInteger(value[key]) ||
      value[key] < 0
    ) {
      throw new TypeError(`Chat loop model usage ${key} is invalid.`);
    }
  }
  const checked = value as unknown as ModelUsage;
  if (checked.totalTokens !== checked.promptTokens + checked.completionTokens) {
    throw new TypeError("Chat loop model usage is inconsistent.");
  }
}

function assertClassification(
  value: unknown,
): asserts value is DataClassification {
  if (
    value !== "public" &&
    value !== "internal" &&
    value !== "confidential" &&
    value !== "restricted"
  ) {
    throw new TypeError("Chat loop classification is unsupported.");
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
    throw new TypeError(`${label} is invalid.`);
  }
}
