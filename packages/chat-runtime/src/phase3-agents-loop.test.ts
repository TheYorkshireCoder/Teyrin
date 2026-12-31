import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  CODING_CHAT_LOOP_LIMITS_V1,
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  DEFAULT_CHAT_LOOP_LIMITS_V1,
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type AuthenticatedDesktopChatRequestV2,
  type ChatLoopLimitsV1,
  type DataClassification,
  type ModelEvent,
  type ModelRequest,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

import {
  AgentHookRegistryV1,
  ChatLoopRunStoreV1,
  DesktopChatRuntime,
  PLAN_CHECKLIST_V1_VERSION,
  TASK_HANDOVER_V1_VERSION,
  assertTaskHandoverRecordV1,
  buildTaskHandoverV1,
  createCodingCompletionStopHookV1,
  createFixtureChatLoopPolicyV1,
  createPlanChecklistStopHookV1,
  createSubagentToolsV1,
  computeCodingRunProfileV1,
  redactCodingRunProfileForExportV1,
  evaluatePlanChecklist,
  fallbackFailureCode,
  formatTaskHandoverForPrompt,
  taskHandoverContextMessageV1,
  type ChatLoopPolicyV1,
  type ChatProviderFabric,
  type PlanChecklistV1,
  type PostToolUseHookContextV1,
  type PreToolUseHookContextV1,
  type TrustedChatToolRegistryV1,
  type TrustedChatToolResultV1,
  type TrustedChatToolV1,
} from "./index.js";

const scope = {
  tenantId: "tenant_p3",
  userId: "user_p3",
  workspaceId: "workspace_p3",
};

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-11-26T12:00:00.000Z",
  capabilities: ["chat.stream", "memory.read", "memory.write"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_p3",
  expiresAt: "2099-11-26T12:00:00.000Z",
  processInstanceId: "process_p3",
  scope,
  sessionId: "session_p3",
  transport: "electron-ipc",
};

const NOW_ISO = "2026-11-26T12:00:00.000Z";
const NOW = new Date(NOW_ISO);
const ALL_CLASSIFICATIONS: readonly DataClassification[] = [
  "public",
  "internal",
  "confidential",
  "restricted",
];

function createTestStore(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), `teyrin-p3-${prefix}-`));
  const key = randomBytes(32);
  const state = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "p3-key" }) },
    profileId: "founder-p3",
  });
  return {
    founderState: new FounderStateRepository(state, scope),
    state,
    taskEvents: new TransactionalTaskEventStoreV2(state),
  };
}

function routeFor(model = "p3-model", provider = "p3-provider") {
  return {
    identityDigest: createHash("sha256")
      .update(`${provider}:${model}`)
      .digest("hex"),
    model,
    profileId: `profile_${model}`,
    provider,
    reason: "Test route.",
  };
}

function makeInput(
  suffix: string,
  prompt = "Help with this task.",
  conversationId = `conv_${suffix}`,
  classification: DataClassification = "internal",
): AuthenticatedDesktopChatRequestV2 {
  return {
    idempotencyKey: `idem_${suffix}`,
    inputClassification: classification,
    request: {
      contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
      conversationId,
      modelRoute: "auto",
      prompt,
    },
    session,
    taskId: `task_${suffix}`,
  };
}

function startedEvent(request: ModelRequest): ModelEvent {
  return {
    model: request.model,
    occurredAt: NOW_ISO,
    provider: "test-provider",
    requestId: request.id,
    type: "response.started",
  };
}

function toolCallCompletion(
  request: ModelRequest,
  calls: readonly {
    readonly args: Record<string, unknown>;
    readonly id: string;
    readonly name: string;
  }[],
): ModelEvent {
  return {
    content: calls.map((call) => ({
      argumentsJson: JSON.stringify(call.args),
      id: call.id,
      name: call.name,
      type: "tool_call" as const,
    })),
    finishReason: "tool_call",
    model: request.model,
    occurredAt: NOW_ISO,
    provider: "test-provider",
    requestId: request.id,
    type: "response.completed",
    usage: { completionTokens: 20, promptTokens: 40, totalTokens: 60 },
  };
}

function finalTextEvents(request: ModelRequest, text: string): ModelEvent[] {
  return [
    startedEvent(request),
    {
      delta: { text, type: "text" },
      index: 0,
      requestId: request.id,
      type: "response.delta",
    },
    {
      content: [{ text, type: "text" }],
      finishReason: "stop",
      model: request.model,
      occurredAt: NOW_ISO,
      provider: "test-provider",
      requestId: request.id,
      type: "response.completed",
      usage: { completionTokens: 12, promptTokens: 40, totalTokens: 52 },
    },
  ];
}

function createRegistry(
  tools: readonly TrustedChatToolV1[],
): TrustedChatToolRegistryV1 {
  const entries = (context: {
    readonly classification: DataClassification;
    readonly round: number;
  }) =>
    tools.filter(
      (tool) =>
        tool.applicableClassifications.includes(context.classification) &&
        tool.isEligible(context),
    );
  return Object.freeze({
    entries,
    get: (
      context: {
        readonly classification: DataClassification;
        readonly round: number;
      },
      name: string,
    ) => entries(context).find((tool) => tool.name === name),
  });
}

function makeSimpleTool(
  name: string,
  effectClass: "read" | "write",
  execute: (
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ) => Promise<TrustedChatToolResultV1>,
): TrustedChatToolV1 {
  return {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: `Test tool ${name}.`,
      inputSchema: {
        additionalProperties: false,
        properties: {
          path: { maxLength: 256, minLength: 1, type: "string" },
          query: { maxLength: 256, minLength: 1, type: "string" },
        },
        type: "object",
      },
      name,
    },
    deriveResultClassification: (record) => record.classification ?? "internal",
    effectClass,
    isEligible: () => true,
    label: `Running ${name}…`,
    maxResultBytes: 65_536,
    name,
    execute: (argumentsValue, signal) =>
      execute(argumentsValue as Record<string, unknown>, signal),
  };
}

// ============================================================================
// 1. Mid-loop context compaction & stale tool-output pruning
// ============================================================================

test("mid-loop pruning elides older large tool outputs while keeping recent 2 rounds verbatim and preserving F01 classification", async () => {
  const { founderState, state, taskEvents } = createTestStore("prune");
  const largePayload1 = "CONFIDENTIAL_DATA_ROUND_1_".repeat(120); // > 3000 chars
  const largePayload2 = "ROUND_2_PAYLOAD_".repeat(180);
  const largePayload3 = "ROUND_3_PAYLOAD_".repeat(180);
  const largePayload4 = "ROUND_4_PAYLOAD_".repeat(180);

  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: {
        r1: {
          classification: "confidential",
          content: largePayload1,
          status: "success",
        },
        r2: {
          classification: "internal",
          content: largePayload2,
          status: "success",
        },
        r3: {
          classification: "internal",
          content: largePayload3,
          status: "success",
        },
        r4: {
          classification: "internal",
          content: largePayload4,
          status: "success",
        },
      },
    },
    localState: state,
  });

  const observedRequests: ModelRequest[] = [];
  const providerFabric: ChatProviderFabric = {
    async *stream(request) {
      observedRequests.push(request);
      const round = observedRequests.length;
      if (round <= 4) {
        yield startedEvent(request);
        yield toolCallCompletion(request, [
          {
            args: { query: `r${round}` },
            id: `call_prune_${round}`,
            name: "fixture.lookup",
          },
        ]);
        return;
      }
      for (const event of finalTextEvents(
        request,
        "Finished 5 rounds inside budget.",
      )) {
        yield event;
      }
    },
  };

  const runtime: DesktopChatRuntime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    // Small active context budget so round 4 & 5 exceed 75% and trigger pruning
    contextBudgetTokens: 2_800,
    founderState,
    now: () => NOW,
    providerFabric,
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  const input = makeInput("prune_multi_round");
  let completed = false;
  for await (const event of runtime.stream(input)) {
    if (event.type === "chat.completed") completed = true;
  }
  assert.equal(completed, true);
  assert.equal(observedRequests.length, 5);

  const round5 = observedRequests[4]!;
  // F01: confidential classification from pruned round 1 must never downgrade
  assert.equal(round5.requirements.effectiveDataClassification, "confidential");

  const toolResultsRound5 = round5.messages
    .filter((m) => m.role === "tool")
    .flatMap((m) => m.content)
    .filter((b) => b.type === "tool_result");
  assert.equal(toolResultsRound5.length, 4);

  // Rounds 1 and 2 are older than the most recent 2 rounds -> pruned!
  assert.match(
    toolResultsRound5[0]!.content,
    /Pruned tool output from round 1: tool=fixture\.lookup, status=success, originalChars=/,
  );
  assert.ok(
    toolResultsRound5[0]!.content.includes(
      `originalChars=${largePayload1.length}`,
    ),
  );
  assert.equal(toolResultsRound5[0]!.truncated, true);

  assert.match(
    toolResultsRound5[1]!.content,
    /Pruned tool output from round 2: tool=fixture\.lookup, status=success, originalChars=/,
  );

  // Most recent 2 rounds (rounds 3 and 4) remain verbatim!
  assert.equal(toolResultsRound5[2]!.content, largePayload3);
  assert.equal(toolResultsRound5[3]!.content, largePayload4);

  // Durable ledger retains full unpruned payload (F02 durability)
  const runId = policy.runStore.runIds(scope, input.request.conversationId)[0]!;
  const ledgerEvents = policy.runStore.events(scope, runId);
  const firstToolCompleted = ledgerEvents.find(
    (e) => e.payload.kind === "tool.completed",
  );
  assert.ok(firstToolCompleted?.payload.kind === "tool.completed");
  const ledgerBlock = firstToolCompleted.payload.result.content[0];
  assert.equal(ledgerBlock?.type, "tool_result");
  if (ledgerBlock?.type === "tool_result") {
    assert.equal(ledgerBlock.content, largePayload1);
  }
  state.close();
});

test("mid-loop compactMidLoop folds older rounds into a live summary when pruning alone is insufficient", async () => {
  const { founderState, state, taskEvents } = createTestStore("compact_fn");
  const payload = "DATA_".repeat(600); // 3000 chars
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: {
        a: { classification: "internal", content: payload, status: "success" },
        b: { classification: "internal", content: payload, status: "success" },
        c: { classification: "internal", content: payload, status: "success" },
      },
    },
    localState: state,
  });

  const compactionCalls: {
    readonly existingSummary?: string;
    readonly transcript: string;
  }[] = [];
  const observedRequests: ModelRequest[] = [];

  const runtime: DesktopChatRuntime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    compactMidLoop: async ({ existingSummary, signal, transcript }) => {
      assert.equal(signal.aborted, false);
      compactionCalls.push({
        ...(existingSummary !== undefined ? { existingSummary } : {}),
        transcript,
      });
      return `Compacted summary #${compactionCalls.length}: fetched lookup records.`;
    },
    // Tight budget so even after Stage 1 pruning, Stage 2 compactMidLoop fires
    contextBudgetTokens: 1_200,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        observedRequests.push(request);
        const round = observedRequests.length;
        if (round === 1) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { query: "a" }, id: "call_cm_1", name: "fixture.lookup" },
          ]);
          return;
        }
        if (round === 2) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { query: "b" }, id: "call_cm_2", name: "fixture.lookup" },
          ]);
          return;
        }
        if (round === 3) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { query: "c" }, id: "call_cm_3", name: "fixture.lookup" },
          ]);
          return;
        }
        for (const event of finalTextEvents(
          request,
          "Done after mid-loop compaction.",
        )) {
          yield event;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const event of runtime.stream(makeInput("compact_fn"))) {
    assert.ok(event.type);
  }
  assert.ok(compactionCalls.length >= 1);
  assert.ok(compactionCalls[0]!.transcript.includes("fixture.lookup"));
  if (compactionCalls.length >= 2) {
    assert.ok(
      compactionCalls[1]!.existingSummary?.includes("Compacted summary #1"),
    );
  }
  const finalRequest = observedRequests.at(-1)!;
  const summaryMessage = finalRequest.messages.find(
    (m) =>
      m.role === "user" &&
      m.sourceTrust === "external" &&
      m.content.some(
        (b) =>
          b.type === "text" &&
          b.text.includes("Mid-run summary of earlier rounds") &&
          b.text.includes("Compacted summary"),
      ),
  );
  assert.ok(
    summaryMessage,
    "Expected mid-loop summary message in final request",
  );
  state.close();
});

test("a mid-run summary is prepared while the model works, then used without a second request", async () => {
  const { founderState, state, taskEvents } = createTestStore("compact_early");
  const keys = Array.from({ length: 14 }, (_, index) => `k${index}`);
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: Object.fromEntries(
        keys.map((key) => [
          key,
          {
            classification: "internal" as const,
            content: "DATA_".repeat(20),
            status: "success" as const,
          },
        ]),
      ),
    },
    limits: {
      ...DEFAULT_CHAT_LOOP_LIMITS_V1,
      maxModelRounds: 16,
      maxToolCalls: 16,
    },
    localState: state,
  });
  const askedAtRequest: number[] = [];
  const shownAtRequest: number[] = [];
  let requests = 0;
  const runtime: DesktopChatRuntime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    compactMidLoop: async () => {
      askedAtRequest.push(requests);
      return `Summary ${askedAtRequest.length}.`;
    },
    contextBudgetTokens: 2_400,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        const summary = /Summary (\d+)\./u.exec(JSON.stringify(request))?.[1];
        if (summary) shownAtRequest[Number(summary)] ??= requests;
        const key = keys[requests];
        requests += 1;
        if (key) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { query: key }, id: `call_${key}`, name: "fixture.lookup" },
          ]);
          return;
        }
        yield* finalTextEvents(request, "Done.");
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });
  for await (const event of runtime.stream(makeInput("compact_early"))) {
    assert.ok(event.type);
  }
  assert.ok(
    askedAtRequest[0]! < shownAtRequest[1]!,
    "the summary was asked for before the round that needed it",
  );
  assert.equal(
    askedAtRequest.filter((at) => at === shownAtRequest[1]).length,
    0,
    "the round that needed it did not ask again",
  );
  state.close();
});

// ============================================================================
// 2. O(1) ChatLoopRunStoreV1 per-turn reads, F02 cold tamper detection & rollback
// ============================================================================

test("a new turn prunes earlier turns' tool outputs oldest first once they would overflow the window", async () => {
  const { founderState, state, taskEvents } = createTestStore("history_prune");
  const payloads = [1, 2, 3, 4].map((turn) =>
    `TURN_${turn}_FILE_CONTENT_`.repeat(160),
  );
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: Object.fromEntries(
        payloads.map((content, index) => [
          `t${index + 1}`,
          {
            classification: "internal" as const,
            content,
            status: "success" as const,
          },
        ]),
      ),
    },
    localState: state,
  });
  const observedRequests: ModelRequest[] = [];
  let currentTurn = 0;
  const runtime: DesktopChatRuntime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    // Each turn reads a ~3,500-character file; by turn 4 the earlier reads
    // no longer fit under 75% of this budget.
    contextBudgetTokens: 3_000,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        observedRequests.push(request);
        const last = request.messages[request.messages.length - 1];
        if (last?.role !== "tool") {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { query: `t${currentTurn}` },
              id: `call_hist_${currentTurn}`,
              name: "fixture.lookup",
            },
          ]);
          return;
        }
        for (const event of finalTextEvents(
          request,
          `Read file ${currentTurn}.`,
        )) {
          yield event;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  const firstRequestOfTurn: ModelRequest[] = [];
  for (const turn of [1, 2, 3, 4]) {
    currentTurn = turn;
    const before = observedRequests.length;
    let completed = false;
    for await (const event of runtime.stream(
      makeInput(
        `history_prune_${turn}`,
        `Read file ${turn}.`,
        "conv_history_prune",
      ),
    )) {
      if (event.type === "chat.completed") completed = true;
    }
    assert.equal(completed, true, `turn ${turn} completes`);
    firstRequestOfTurn.push(observedRequests[before]!);
  }

  const toolResults = (request: ModelRequest) =>
    request.messages
      .filter((message) => message.role === "tool")
      .flatMap((message) => message.content)
      .flatMap((block) => (block.type === "tool_result" ? [block] : []));

  // Turn 2 still fits: turn 1's read is carried verbatim.
  assert.deepEqual(
    toolResults(firstRequestOfTurn[1]!).map((block) => block.content),
    [payloads[0]],
  );
  // Turn 4 would overflow: the oldest read is pruned, the newest kept.
  const turn4 = toolResults(firstRequestOfTurn[3]!);
  assert.equal(turn4.length, 3);
  assert.match(
    turn4[0]!.content,
    /^\[Pruned historical tool output: tool=fixture\.lookup, status=success, originalChars=\d+\. Omitted remaining output to save context space; do not re-read unless you specifically need an omitted line range\. Head preview: ".*"\]$/,
  );
  assert.equal(turn4[0]!.truncated, true);
  assert.equal(turn4[2]!.content, payloads[2]);
  assert.ok(
    firstRequestOfTurn[3]!.requirements.minContextTokens! <=
      Math.floor(3_000 * 0.85),
    "turn 4's prompt fits under the compaction threshold",
  );
  state.close();
});

test("ChatLoopRunStoreV1 caches verified runs & callIds for O(1) warm reads while preserving cold-open tamper detection and rollback safety", async () => {
  const { founderState, state, taskEvents } = createTestStore("o1_store");
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: {
        alpha: { classification: "internal", content: "A1", status: "success" },
      },
    },
    localState: state,
  });

  const conversationId = "conv_o1_perf";
  // Run 1 & Run 2: populate historical completed runs with tool calls
  for (let runNum = 1; runNum <= 2; runNum++) {
    let step = 0;
    const runtime: DesktopChatRuntime = new DesktopChatRuntime({
      chatLoopPolicy: policy,
      founderState,
      now: () => NOW,
      providerFabric: {
        async *stream(request) {
          step += 1;
          if (step === 1) {
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              {
                args: { query: "alpha" },
                id: `hist_call_${runNum}`,
                name: "fixture.lookup",
              },
            ]);
            return;
          }
          for (const event of finalTextEvents(request, `Run ${runNum} done.`)) {
            yield event;
          }
        },
      },
      resolveModelRoute: () => routeFor(),
      taskEvents,
    });
    for await (const event of runtime.stream(
      makeInput(`o1_hist_${runNum}`, `Prompt ${runNum}`, conversationId),
    )) {
      assert.ok(event.type);
    }
  }

  // Warm the conversation cache once and verify digests & seenCallIds
  const digests = policy.runStore.verifiedRunTailDigests(scope, conversationId);
  assert.equal(digests.size, 2);
  const seenBefore = policy.runStore.seenCallIdsForConversation(
    scope,
    conversationId,
  );
  assert.equal(seenBefore.has("hist_call_1"), true);
  assert.equal(seenBefore.has("hist_call_2"), true);

  // Instrument state.list to verify warm O(1) reads do NOT re-scan historical runs
  const originalList = state.list.bind(state);
  let listCallsOnLoopEvents = 0;
  state.list = (<T>(table: string, s: typeof scope, resourceId: string) => {
    if (table === "chat_loop_v1") listCallsOnLoopEvents += 1;
    return originalList<T>(table, s, resourceId);
  }) as typeof state.list;

  // Run 3: 3-round tool loop on the SAME conversation
  let r3Step = 0;
  const runtime3 = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        r3Step += 1;
        if (r3Step <= 2) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { query: "alpha" },
              id: `run3_call_${r3Step}`,
              name: "fixture.lookup",
            },
          ]);
          return;
        }
        for (const event of finalTextEvents(request, "Run 3 done.")) {
          yield event;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const event of runtime3.stream(
    makeInput("o1_run3", "Run 3 prompt", conversationId),
  )) {
    assert.ok(event.type);
  }

  // Historical runs were already verified & cached; Run 3's own first load
  // should cause at most 1 cold list() for the brand-new runId (0 for prior runs!).
  assert.ok(
    listCallsOnLoopEvents <= 1,
    `Expected <= 1 list() call on chat_loop_v1 during warm 3-round run, saw ${listCallsOnLoopEvents}`,
  );
  state.list = originalList;

  // Verify O(1) seenCallIds catches reused historical callId on Run 4
  const runtime4 = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        yield startedEvent(request);
        yield toolCallCompletion(request, [
          {
            args: { query: "alpha" },
            id: "hist_call_1", // Reused from Run 1!
            name: "fixture.lookup",
          },
        ]);
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });
  await assert.rejects(async () => {
    for await (const _event of runtime4.stream(
      makeInput("o1_dup", "Try duplicate callId", conversationId),
    )) {
      void _event;
    }
  }, /reused a historical tool call identifier/i);

  // Verify transaction rollback does not leave stale uncommitted events in cache
  const rollbackRunId = "loop_rollback_check";
  assert.throws(() => {
    state.transaction((tx) => {
      policy.runStore.appendInTransaction(tx, {
        budget: {
          completionTokens: 0,
          estimatedCostUsdCents: 0,
          modelRounds: 0,
          promptTokens: 0,
          reservedCostUsdCents: 0,
          resultBytes: 0,
          toolCalls: 0,
          totalTokens: 0,
        },
        conversationId: "conv_rollback",
        idempotencyKey: "rollback_idem_1",
        occurredAt: NOW_ISO,
        payload: {
          anchor: {
            conversationId: "conv_rollback",
            eventHash: "a".repeat(64),
            eventId: "evt_1",
            messageDigest: "b".repeat(64),
            sequence: 1,
          },
          inputFingerprint: "c".repeat(64),
          kind: "run.prepared",
        },
        round: 1,
        runId: rollbackRunId,
        scope,
        state: "preparing",
        taskId: "task_rollback",
        type: "run.prepared",
      });
      throw new Error("Simulated rollback");
    });
  }, /Simulated rollback/);
  assert.deepEqual(policy.runStore.events(scope, rollbackRunId), []);

  // Verify cold open with a brand-new ChatLoopRunStoreV1 verifies everything from SQLite
  const coldStore = new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1);
  const coldRuns = coldStore.eventsForConversation(scope, conversationId);
  assert.equal(coldRuns.length, 4);
  assert.equal(
    coldStore
      .seenCallIdsForConversation(scope, conversationId)
      .has("run3_call_2"),
    true,
  );
  state.close();
});

// ============================================================================
// 3. Mid-run steering (DesktopChatRuntime.steerRun & consumeSteeringNotes)
// ============================================================================

test("DesktopChatRuntime.steerRun injects user course-correction notes cleanly between rounds without cancelling the run", async () => {
  const { founderState, state, taskEvents } = createTestStore("steering");
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: {
        step1: {
          classification: "internal",
          content: "First lookup result",
          status: "success",
        },
        step2: {
          classification: "internal",
          content: "Second lookup result",
          status: "success",
        },
      },
    },
    localState: state,
  });

  const observedRequests: ModelRequest[] = [];
  let activeRunId = "";

  const runtime: DesktopChatRuntime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        observedRequests.push(request);
        const round = observedRequests.length;
        if (round === 1) {
          // User steers mid-run during Round 1
          assert.equal(
            runtime.steerRun(
              activeRunId,
              "Switch focus to EU compliance only.",
            ),
            true,
          );
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { query: "step1" },
              id: "call_steer_1",
              name: "fixture.lookup",
            },
          ]);
          return;
        }
        if (round === 2) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { query: "step2" },
              id: "call_steer_2",
              name: "fixture.lookup",
            },
          ]);
          return;
        }
        for (const event of finalTextEvents(
          request,
          "Completed with EU compliance focus.",
        )) {
          yield event;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  // Unknown runId returns false
  assert.equal(runtime.steerRun("loop_nonexistent", "note"), false);

  let completed = false;
  for await (const event of runtime.stream(makeInput("steering_test"), {
    onRunStarted: (runId) => {
      activeRunId = runId;
    },
  })) {
    if (event.type === "chat.completed") completed = true;
  }

  assert.equal(completed, true);
  assert.ok(activeRunId.startsWith("loop_"));
  // After run finishes, steerRun returns false
  assert.equal(runtime.steerRun(activeRunId, "too late"), false);

  assert.equal(observedRequests.length, 3);
  // Round 1 had no steering note yet
  assert.equal(
    observedRequests[0]!.messages.some((m) =>
      m.content.some(
        (b) => b.type === "text" && b.text.includes("EU compliance"),
      ),
    ),
    false,
  );
  // Round 2 has the steering note as role="user", sourceTrust="user" right after tool result 1
  const r2Messages = observedRequests[1]!.messages;
  const r2SteeringIndex = r2Messages.findIndex(
    (m) =>
      m.role === "user" &&
      m.sourceTrust === "user" &&
      m.content.some(
        (b) => b.type === "text" && b.text.includes("EU compliance"),
      ),
  );
  assert.ok(r2SteeringIndex > 0, "Expected steering message in Round 2");
  assert.equal(r2Messages[r2SteeringIndex - 1]?.role, "tool");

  // Round 3 keeps Round 1's steering note in chronological position (before Round 2's assistant message)
  const r3Messages = observedRequests[2]!.messages;
  const r3SteeringIndex = r3Messages.findIndex((m) =>
    m.content.some(
      (b) => b.type === "text" && b.text.includes("EU compliance"),
    ),
  );
  assert.equal(r3SteeringIndex, r2SteeringIndex);
  assert.equal(r3Messages[r3SteeringIndex + 1]?.role, "assistant");
  // Every note was used, so none are left over.
  assert.deepEqual(runtime.takeUnusedSteeringNotes(), []);
  state.close();
});

test("DesktopChatRuntime returns steering notes a plain reply never used", async () => {
  const { founderState, state, taskEvents } =
    createTestStore("steering_unused");
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {},
    localState: state,
  });
  let activeRunId = "";
  const runtime: DesktopChatRuntime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        assert.equal(runtime.steerRun(activeRunId, "Use bullet points."), true);
        for (const event of finalTextEvents(request, "A plain answer.")) {
          yield event;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });
  for await (const event of runtime.stream(makeInput("steering_unused"), {
    onRunStarted: (runId) => {
      activeRunId = runId;
    },
  })) {
    void event;
  }
  assert.deepEqual(runtime.takeUnusedSteeringNotes(), ["Use bullet points."]);
  // Taken once.
  assert.deepEqual(runtime.takeUnusedSteeringNotes(), []);
  state.close();
});

// ============================================================================
// 4. Provider-independent Task Handover record
// ============================================================================

test("buildTaskHandoverV1 extracts ledger state, redacts secrets, and carries exact state across provider switches", async () => {
  const { founderState, state, taskEvents } = createTestStore("handover");
  const writeFileTool = makeSimpleTool(
    "workspace.write_file",
    "write",
    async () => ({
      classification: "internal",
      content: "Wrote src/config.ts successfully.",
      status: "success",
    }),
  );
  const failingCheckTool = makeSimpleTool("repo.lint", "read", async () => ({
    classification: "internal",
    content: "Lint failed with token=secret_abc1234567890 on line 4.",
    status: "error",
  }));
  const runStore = new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1);
  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: false },
    enabled: true,
    limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => Date.now(),
    registry: createRegistry([writeFileTool, failingCheckTool]),
    runStore,
  };

  let step = 0;
  const runtimeA = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        step += 1;
        if (step === 1) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { path: "src/config.ts" },
              id: "call_ho_write",
              name: "workspace.write_file",
            },
            {
              args: { query: "lint" },
              id: "call_ho_lint",
              name: "repo.lint",
            },
          ]);
          return;
        }
        for (const event of finalTextEvents(
          request,
          "Partial work recorded.",
        )) {
          yield event;
        }
      },
    },
    resolveModelRoute: () => routeFor("claude-model", "anthropic"),
    taskEvents,
  });

  const inputA = makeInput("handover_run_a", "Update config and pass lint.");
  let sourceRunId = "";
  for await (const event of runtimeA.stream(inputA, {
    onRunStarted: (id) => {
      sourceRunId = id;
    },
  })) {
    assert.ok(event.type);
  }

  const ledgerEvents = runStore.events(scope, sourceRunId);
  const handover = buildTaskHandoverV1({
    decisions: ["Use strict JSON schema validation"],
    events: ledgerEvents,
    goal: "Update config and pass lint",
    nextStep:
      "Fix the lint error in src/config.ts without rewriting the file from scratch.",
    sourceRunId,
    updatedAt: NOW_ISO,
  });

  assertTaskHandoverRecordV1(handover);
  assert.equal(handover.version, TASK_HANDOVER_V1_VERSION);
  assert.deepEqual(handover.changedFiles, ["src/config.ts"]);
  assert.equal(handover.completedActions.length, 1);
  assert.match(handover.completedActions[0]!, /workspace\.write_file/);
  assert.equal(handover.failedChecks.length, 1);
  assert.match(handover.failedChecks[0]!, /repo\.lint/);
  assert.equal(
    handover.failedChecks[0]!.includes("secret_abc1234567890"),
    false,
    "Secrets must be redacted in handover records",
  );
  assert.match(handover.failedChecks[0]!, /\[REDACTED\]/);

  const formatted = formatTaskHandoverForPrompt(handover);
  assert.match(formatted, /task-handover-v1/);
  assert.match(formatted, /do not repeat/i);
  assert.match(formatted, /src\/config\.ts/);

  // Hand off to a completely different provider (OpenAI) using initialContext
  let capturedPromptText = "";
  const runtimeB = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    initialContext: [taskHandoverContextMessageV1(handover)],
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        capturedPromptText = request.messages
          .flatMap((m) => m.content)
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("\n");
        for (const event of finalTextEvents(
          request,
          "Continued on new provider without repeating write.",
        )) {
          yield event;
        }
      },
    },
    resolveModelRoute: () => routeFor("gpt-model", "openai"),
    taskEvents,
  });

  for await (const event of runtimeB.stream(
    makeInput("handover_run_b", "Continue from handover."),
  )) {
    assert.ok(event.type);
  }
  assert.match(capturedPromptText, /workspace\.write_file/);
  assert.match(capturedPromptText, /Use strict JSON schema validation/);
  assert.match(capturedPromptText, /Fix the lint error in src\/config\.ts/);
  state.close();
});

// ============================================================================
// 5. Subagents & parallel delegation (concurrency cap, depth cap, isolation, abort)
// ============================================================================

test("createSubagentToolsV1 runs parallel isolated subagents capped at 4 concurrent, blocks recursion & writes, and propagates classification & abort", async () => {
  const { founderState, state, taskEvents } = createTestStore("subagents");

  const readExecuted: string[] = [];
  let writeExecuted = false;
  let activeSubagentStreams = 0;
  let maxObservedConcurrency = 0;

  const readTool = makeSimpleTool("repo.read", "read", async (args) => {
    const query = String(args.query ?? "");
    readExecuted.push(query);
    return {
      classification: query === "secret_doc" ? "confidential" : "internal",
      content: `Content for ${query}`,
      status: "success",
    };
  });
  const writeTool = makeSimpleTool("repo.write", "write", async () => {
    writeExecuted = true;
    return {
      classification: "internal",
      content: "Mutated!",
      status: "success",
    };
  });

  const subagentProviderFabric: ChatProviderFabric = {
    async *stream(request, options) {
      activeSubagentStreams += 1;
      maxObservedConcurrency = Math.max(
        maxObservedConcurrency,
        activeSubagentStreams,
      );
      try {
        // Verify subagents NEVER see agents.run or repo.write in offered tools
        const offeredNames = (request.tools ?? []).map((t) => t.name);
        assert.equal(offeredNames.includes("agents.run"), false);
        assert.equal(offeredNames.includes("repo.write"), false);
        assert.equal(offeredNames.includes("repo.read"), true);

        // Small async delay so parallel tasks overlap measurably
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 25);
          options?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error("Aborted"));
            },
            { once: true },
          );
        });

        const userText = request.messages
          .filter((m) => m.role === "user")
          .flatMap((m) => m.content)
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join(" ");

        const hasToolResult = request.messages.some((m) => m.role === "tool");
        if (!hasToolResult && userText.includes("READ_CONFIDENTIAL")) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { query: "secret_doc" },
              id: `subcall_${request.id.slice(0, 12)}`,
              name: "repo.read",
            },
          ]);
          return;
        }
        for (const event of finalTextEvents(
          request,
          `Subagent summary for: ${userText.slice(0, 40)}`,
        )) {
          yield event;
        }
      } finally {
        activeSubagentStreams -= 1;
      }
    },
  };

  // Recursion depth >= 1 returns no subagent tools
  const nestedTools = createSubagentToolsV1({
    depth: 1,
    founderState,
    localState: state,
    now: () => NOW,
    parentRegistry: createRegistry([readTool, writeTool]),
    providerFabric: subagentProviderFabric,
    resolveModelRoute: () => routeFor(),
    session,
    taskEvents,
  });
  assert.equal(nestedTools.length, 0);

  // Depth 0 creates `agents.run`
  let combinedTools: TrustedChatToolV1[] = [readTool, writeTool];
  const parentRegistry: TrustedChatToolRegistryV1 = {
    entries: (ctx) => createRegistry(combinedTools).entries(ctx),
    get: (ctx, name) => createRegistry(combinedTools).get(ctx, name),
  };

  const subagentTools = createSubagentToolsV1({
    depth: 0,
    founderState,
    localState: state,
    maxConcurrent: 4,
    now: () => NOW,
    parentRegistry,
    providerFabric: subagentProviderFabric,
    resolveModelRoute: () => routeFor(),
    session,
    taskEvents,
  });
  assert.equal(subagentTools.length, 1);
  assert.equal(subagentTools[0]!.name, "agents.run");
  combinedTools = [readTool, writeTool, ...subagentTools];

  // Execute 6 parallel tasks through agents.run and assert concurrency <= 4
  const parallelResult = await subagentTools[0]!.execute(
    {
      tasks: [
        { id: "t1", prompt: "Task 1: READ_CONFIDENTIAL" },
        { id: "t2", prompt: "Task 2: analyze module B" },
        { id: "t3", prompt: "Task 3: analyze module C" },
        { id: "t4", prompt: "Task 4: analyze module D" },
        { id: "t5", prompt: "Task 5: analyze module E" },
        { id: "t6", prompt: "Task 6: analyze module F" },
      ],
    },
    undefined,
    { toolCallId: "parent_call_1" },
  );

  assert.equal(parallelResult.status, "success");
  // F01: confidential data read by subagent t1 escalates parent tool result
  assert.equal(parallelResult.classification, "confidential");
  assert.equal(writeExecuted, false);
  assert.ok(readExecuted.includes("secret_doc"));
  assert.ok(
    maxObservedConcurrency >= 2 && maxObservedConcurrency <= 4,
    `Expected concurrency in [2, 4], got ${maxObservedConcurrency}`,
  );

  const parsed = JSON.parse(parallelResult.content) as {
    completed: number;
    results: { id: string; status: string; summary: string }[];
    total: number;
  };
  assert.equal(parsed.total, 6);
  assert.equal(parsed.completed, 6);
  assert.deepEqual(
    parsed.results.map((r) => r.id),
    ["t1", "t2", "t3", "t4", "t5", "t6"],
  );

  // Parent AbortSignal propagation cancels subagent immediately
  const abortController = new AbortController();
  const abortPromise = subagentTools[0]!.execute(
    { prompt: "Slow task to be aborted" },
    abortController.signal,
    { toolCallId: "parent_call_abort" },
  );
  abortController.abort();
  await assert.rejects(abortPromise);
  state.close();
});

// ============================================================================
// 6. Lifecycle hooks (PreToolUse, PostToolUse, Stop) & Plan-before-Execute checklist
// ============================================================================

test("AgentHookRegistryV1 runs PreToolUse (allow/block), PostToolUse, and Stop hooks with PlanChecklistV1", async () => {
  const { founderState, state, taskEvents } = createTestStore("hooks");

  // Unit check evaluatePlanChecklist
  const checklist: PlanChecklistV1 = {
    createdAt: NOW_ISO,
    goal: "Ship Phase 3 agent loop",
    items: [
      { criterion: "Implement compaction", id: "c1", status: "passed" },
      { criterion: "Run verification tests", id: "c2", status: "untested" },
    ],
    updatedAt: NOW_ISO,
    version: PLAN_CHECKLIST_V1_VERSION,
  };
  const evalBefore = evaluatePlanChecklist(checklist);
  assert.equal(evalBefore.complete, false);
  assert.equal(evalBefore.passed, 1);
  assert.equal(evalBefore.untested, 1);
  assert.equal(evalBefore.blockingItems.length, 1);
  assert.match(evalBefore.summary, /Run verification tests/);

  // Wire PreToolUse, PostToolUse, and Stop hooks into DesktopChatRuntime
  let liveChecklist: PlanChecklistV1 = checklist;
  const preEvents: PreToolUseHookContextV1[] = [];
  const postEvents: PostToolUseHookContextV1[] = [];
  let blockedToolExecuted = false;
  let allowedToolExecuted = false;

  const hooks = new AgentHookRegistryV1();
  hooks.registerPreToolUse((ctx) => {
    preEvents.push(ctx);
    if (ctx.toolName === "danger.delete") {
      return {
        action: "block",
        reason: "Destructive deletes are blocked by policy.",
      };
    }
    return { action: "allow" };
  });
  hooks.registerPostToolUse((ctx) => {
    postEvents.push(ctx);
  });
  hooks.registerStop(createPlanChecklistStopHookV1(() => liveChecklist));

  const dangerTool = makeSimpleTool("danger.delete", "write", async () => {
    blockedToolExecuted = true;
    return {
      classification: "internal",
      content: "deleted",
      status: "success",
    };
  });
  const testTool = makeSimpleTool("verify.tests", "read", async () => {
    allowedToolExecuted = true;
    // Mark checklist complete once verification runs!
    liveChecklist = {
      ...liveChecklist,
      items: liveChecklist.items.map((item) => ({
        ...item,
        evidence: "All 60+ tests passed.",
        status: "passed",
      })),
    };
    return {
      classification: "internal",
      content: "All tests passed.",
      status: "success",
    };
  });

  const limits: ChatLoopLimitsV1 = DEFAULT_CHAT_LOOP_LIMITS_V1;
  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: false },
    enabled: true,
    limits,
    monotonicNowMs: () => Date.now(),
    registry: createRegistry([dangerTool, testTool]),
    runStore: new ChatLoopRunStoreV1(state, limits),
  };

  let round = 0;
  const requests: ModelRequest[] = [];
  const runtime: DesktopChatRuntime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    hooks,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        requests.push(request);
        round += 1;
        if (round === 1) {
          // Round 1: tries blocked tool
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { path: "/important" },
              id: "call_hook_block",
              name: "danger.delete",
            },
          ]);
          return;
        }
        if (round === 2) {
          // Round 2: tries to stop prematurely while checklist c2 is untested
          for (const event of finalTextEvents(
            request,
            "All done without testing!",
          )) {
            yield event;
          }
          return;
        }
        if (round === 3) {
          // Round 3: after Stop hook feedback, runs verify.tests
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { query: "all" },
              id: "call_hook_verify",
              name: "verify.tests",
            },
          ]);
          return;
        }
        // Round 4: now checklist is all passed -> Stop hook allows completion!
        for (const event of finalTextEvents(
          request,
          "Verified and complete.",
        )) {
          yield event;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  let finalOutput = "";
  let resetSeen = false;
  for await (const event of runtime.stream(makeInput("hooks_e2e"))) {
    if (event.type === "chat.response_reset") {
      resetSeen = true;
      finalOutput = "";
    } else if (event.type === "chat.delta") {
      finalOutput += event.content;
    }
  }

  assert.equal(blockedToolExecuted, false, "PreToolUse must prevent execution");
  assert.equal(allowedToolExecuted, true);
  assert.equal(
    resetSeen,
    true,
    "Stop hook continuation should reset premature streamed answer",
  );
  assert.equal(finalOutput, "Verified and complete.");
  assert.equal(requests.length, 4);

  // PreToolUse saw both calls
  assert.deepEqual(
    preEvents.map((e) => e.toolName),
    ["danger.delete", "verify.tests"],
  );
  // PostToolUse observed both the hook_blocked failure and the succeeded verify.tests call
  assert.equal(postEvents.length, 2);
  assert.equal(postEvents[0]!.toolName, "danger.delete");
  assert.equal(postEvents[0]!.status, "error");
  assert.equal(postEvents[0]!.errorCode, "hook_blocked");
  assert.match(
    postEvents[0]!.result.content,
    /Destructive deletes are blocked/,
  );
  assert.equal(postEvents[1]!.toolName, "verify.tests");
  assert.equal(postEvents[1]!.status, "success");

  // Round 3 received the Stop hook's Definition-of-Done feedback
  const round3Text = requests[2]!.messages
    .flatMap((m) => m.content)
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  assert.match(round3Text, /Run verification tests/);
  assert.equal(evaluatePlanChecklist(liveChecklist).complete, true);
  state.close();
});

// ============================================================================
// 7. F01 Subagent live classification escalation, steering F01 fail-closed,
//    and pre-output failover on 401 / 400 unsupported-model
// ============================================================================

test("subagents inherit live parent F01 classification, classify subagent prompts, and escalate parent monotonically", async () => {
  const { founderState, state, taskEvents } = createTestStore("subagent_f01");
  const subagentSeenClassifications: DataClassification[] = [];

  const secretReadTool = makeSimpleTool("docs.read", "read", async () => ({
    classification: "confidential",
    content: "Board strategy memo (confidential).",
    status: "success",
  }));

  let parentTools: TrustedChatToolV1[] = [secretReadTool];
  const parentRegistry: TrustedChatToolRegistryV1 = {
    entries: (ctx) => createRegistry(parentTools).entries(ctx),
    get: (ctx, name) => createRegistry(parentTools).get(ctx, name),
  };

  const runStore = new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1);

  const subagentTools = createSubagentToolsV1({
    classifyPrompt: (text) =>
      text.includes("RESTRICTED_KEY") ? "restricted" : "internal",
    depth: 0,
    founderState,
    inputClassification: "internal",
    now: () => NOW,
    parentRegistry,
    providerFabric: {
      async *stream(request) {
        subagentSeenClassifications.push(
          request.requirements.effectiveDataClassification,
        );
        for (const ev of finalTextEvents(request, "Subagent done.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: (requirements) =>
      routeFor(`sub-${requirements.effectiveDataClassification}`, "local"),
    runStore,
    session,
    taskEvents,
  });
  parentTools = [secretReadTool, ...subagentTools];

  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: false },
    enabled: true,
    limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => Date.now(),
    registry: parentRegistry,
    runStore,
  };

  const parentObservedClassifications: DataClassification[] = [];
  let round = 0;
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        round += 1;
        parentObservedClassifications.push(
          request.requirements.effectiveDataClassification,
        );
        if (round === 1) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { query: "memo" }, id: "call_f01_read", name: "docs.read" },
          ]);
          return;
        }
        if (round === 2) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: {
                tasks: [
                  { id: "a", prompt: "Summarize the board memo." },
                  { id: "b", prompt: "Audit RESTRICTED_KEY rotation." },
                ],
              },
              id: "call_f01_sub",
              name: "agents.run",
            },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "Parent finished.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor("local-model", "ollama"),
    taskEvents,
  });

  for await (const ev of runtime.stream(
    makeInput("subagent_f01_run", "Check docs and delegate."),
  )) {
    assert.ok(ev.type);
  }

  // Task A inherited live parent classification ("confidential"), Task B escalated to "restricted".
  assert.deepEqual([...subagentSeenClassifications].sort(), [
    "confidential",
    "restricted",
  ]);
  // Parent monotonically escalated: round 1 internal -> round 2 confidential -> round 3 restricted.
  assert.deepEqual(parentObservedClassifications, [
    "internal",
    "confidential",
    "restricted",
  ]);
  state.close();
});

test("mid-run steering note escalates F01 classification and fails closed when active route is ineligible", async () => {
  const { founderState, state, taskEvents } = createTestStore("steering_f01");
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: {
        step1: {
          classification: "internal",
          content: "Public lookup result",
          status: "success",
        },
      },
    },
    localState: state,
  });

  let activeRunId = "";
  let roundCount = 0;

  const runtime: DesktopChatRuntime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    classifySteeringNote: (note) =>
      note.includes("SSN_SECRET") ? "restricted" : "internal",
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        roundCount += 1;
        if (roundCount === 1) {
          assert.equal(
            runtime.steerRun(activeRunId, "Use my SSN_SECRET 123-45-6789."),
            true,
          );
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { query: "step1" },
              id: "call_steer_f01_1",
              name: "fixture.lookup",
            },
          ]);
          return;
        }
        throw new Error(
          "Ineligible cloud route must NEVER receive escalated steering note!",
        );
      },
    },
    resolveModelRoute: (requirements) => {
      if (requirements.effectiveDataClassification === "restricted") {
        throw new Error("No cloud route is eligible for restricted data.");
      }
      return {
        ...routeFor("cloud-model", "openai"),
        acceptedClassifications: ["public", "internal"],
      };
    },
    taskEvents,
  });

  await assert.rejects(
    async () => {
      for await (const _ev of runtime.stream(makeInput("steering_f01_run"), {
        onRunStarted: (runId) => {
          activeRunId = runId;
        },
      })) {
        void _ev;
      }
    },
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "classification_route_ineligible",
  );
  assert.equal(roundCount, 1);
  state.close();
});

test("fallbackFailureCode allows pre-output failover on 401, 403, 408, 413, 429, 503, 400 unsupported-model, and CLI pre-output errors", () => {
  const err401 = Object.assign(new Error("Provider authentication required."), {
    status: 401,
  });
  const err403 = Object.assign(
    new Error("Provider request failed with status 403."),
    { status: 403 },
  );
  const err408 = Object.assign(new Error("Provider request timed out."), {
    status: 408,
  });
  const err413 = Object.assign(
    new Error("Prompt exceeded provider context limit."),
    { status: 413 },
  );
  const err429 = Object.assign(new Error("Provider rate limit reached."), {
    status: 429,
  });
  const err503 = Object.assign(
    new Error("Provider is temporarily overloaded."),
    { status: 503 },
  );
  const err400Unsupported = Object.assign(
    new Error("Provider model unsupported."),
    { status: 400 },
  );
  const err400Generic = Object.assign(new Error("Invalid JSON schema."), {
    status: 400,
  });
  const errCliEmpty = new Error(
    "Provider returned an empty streaming response.",
  );
  const errCliOverloaded = new Error("Provider is temporarily overloaded.");
  const errCliRateLimit = new Error("You hit your limit for Claude Opus.");

  assert.equal(fallbackFailureCode(err401), "unavailable");
  assert.equal(fallbackFailureCode(err403), "unavailable");
  assert.equal(fallbackFailureCode(err408), "unavailable");
  assert.equal(fallbackFailureCode(err413), "unavailable");
  assert.equal(fallbackFailureCode(err429), "rate_limited");
  assert.equal(fallbackFailureCode(err503), "unavailable");
  assert.equal(fallbackFailureCode(err400Unsupported), "unavailable");
  assert.equal(fallbackFailureCode(err400Generic), undefined);
  assert.equal(fallbackFailureCode(errCliEmpty), "unavailable");
  assert.equal(fallbackFailureCode(errCliOverloaded), "unavailable");
  assert.equal(fallbackFailureCode(errCliRateLimit), "rate_limited");
});

test("anti-loop recovery injects step-back hint at 3 failed check cycles and rotates to a fresh-eyes model at 5 in Auto mode", async () => {
  const { founderState, state, taskEvents } = createTestStore("anti_loop");
  const seenRoutes: string[] = [];
  const seenHints: Array<{ round: number; text: string }> = [];
  let runRound = 0;

  const failingTestTool: TrustedChatToolV1 = {
    applicableClassifications: ["public", "internal", "confidential"],
    cancellation: "abort_signal",
    definition: {
      description: "Run project tests.",
      inputSchema: {
        additionalProperties: false,
        properties: { cmd: { type: "string" } },
        required: ["cmd"],
        type: "object",
      },
      name: "code.run",
    },
    deriveResultClassification: () => "internal",
    effectClass: "read",
    execute: async () => ({
      classification: "internal",
      content:
        runRound <= 5
          ? "AssertionError: PRE.ls expected 0, received 1920\nTests  1 failed | 23 passed"
          : "Tests  24 passed (24)",
    }),
    isEligible: () => true,
    label: "Running tests…",
    maxResultBytes: 4_000,
    name: "code.run",
  };
  const policy = {
    ...createFixtureChatLoopPolicyV1({
      limits: {
        ...DEFAULT_CHAT_LOOP_LIMITS_V1,
        maxModelRounds: 12,
        maxToolCalls: 20,
      },
      localState: state,
    }),
    tools: [failingTestTool],
  };

  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request, streamOptions) {
        runRound += 1;
        seenRoutes.push(
          `${streamOptions?.route?.provider ?? "?"}/${streamOptions?.route?.model ?? "?"}`,
        );
        for (const msg of request.messages) {
          for (const block of msg.content) {
            if (
              block.type === "text" &&
              (block.text.includes("Loop check:") ||
                block.text.includes("Fresh-eyes handover:"))
            ) {
              seenHints.push({ round: runRound, text: block.text });
            }
          }
        }
        if (runRound <= 6) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { cmd: `vitest run --attempt=${runRound}` },
              id: `call_test_${runRound}`,
              name: "code.run",
            },
          ]);
          return;
        }
        for (const event of finalTextEvents(
          request,
          "Fixed root cause after fresh-eyes review.",
        )) {
          yield event;
        }
      },
    },
    resolveModelRoute: (_req, opts) => {
      const excluded = opts?.excludedRoutes ?? [];
      if (excluded.some((r) => r.model === "deepseek-chat")) {
        return routeFor("claude-sonnet-4", "anthropic");
      }
      return routeFor("deepseek-chat", "deepseek");
    },
    taskEvents,
  });

  let finalReply = "";
  for await (const event of runtime.stream({
    ...makeInput("anti_loop"),
    request: {
      ...makeInput("anti_loop").request,
      modelRoute: "auto",
    },
  })) {
    if (event.type === "chat.delta" && event.content) {
      finalReply += event.content;
    } else if (event.type === "chat.completed" && event.content) {
      finalReply = event.content;
    }
  }

  assert.equal(finalReply, "Fixed root cause after fresh-eyes review.");
  assert.ok(
    seenHints.some((h) => h.round === 4 && h.text.includes("Loop check:")),
    `Expected Stage 1 step-back hint on round 4, saw: ${JSON.stringify(seenHints)}`,
  );
  assert.ok(
    seenHints.some(
      (h) => h.round === 6 && h.text.includes("Fresh-eyes handover:"),
    ),
    `Expected Stage 2 fresh-eyes handover on round 6, saw: ${JSON.stringify(seenHints)}`,
  );
  assert.equal(seenRoutes[0], "deepseek/deepseek-chat");
  assert.equal(seenRoutes[5], "anthropic/claude-sonnet-4");
  state.close();
});

test("Stop hook incomplete and exhausted continue propagate verificationStatus and verificationReason on DesktopChatRuntime", async () => {
  const { founderState, state, taskEvents } = createTestStore("stop_verify");
  const policy = createFixtureChatLoopPolicyV1({ localState: state });

  const incompleteHooks = new AgentHookRegistryV1({
    stop: [
      () => ({
        action: "incomplete",
        reason: "Verification did not run after edit.",
        verificationStatus: "needs_verification",
      }),
    ],
  });
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    hooks: incompleteHooks,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        for (const ev of finalTextEvents(request, "Claimed done.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const ev of runtime.stream(makeInput("stop_verify_incomplete"))) {
    assert.ok(ev.type);
  }
  assert.equal(runtime.lastCompletionResult?.status, "incomplete");
  assert.equal(runtime.lastVerificationStatus, "needs_verification");
  assert.equal(
    runtime.lastVerificationReason,
    "Verification did not run after edit.",
  );
  state.close();
});

test("progressive mid-loop pruning preserves head preview and keeps up to 12 recent rounds verbatim when threshold permits", async () => {
  const { founderState, state, taskEvents } = createTestStore("prog_prune");
  const makeDoc = (n: number) =>
    `FILE_${n} (10 lines) HEADER_${n}\n` + `line_content_${n}_`.repeat(180);
  const lookup: Record<string, TrustedChatToolResultV1> = {};
  for (let i = 1; i <= 14; i += 1) {
    lookup[`r${i}`] = { classification: "internal", content: makeDoc(i) };
  }
  const policy = createFixtureChatLoopPolicyV1({
    configuration: { lookup },
    limits: {
      ...DEFAULT_CHAT_LOOP_LIMITS_V1,
      maxModelRounds: 20,
      maxToolCalls: 20,
    },
    localState: state,
  });

  const observedRequests: ModelRequest[] = [];
  const runtime: DesktopChatRuntime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    // Threshold = 10,880 tokens (12,800 * 0.85): 14 full ~2,900-char docs
    // exceed 10,880, while pruning just the oldest 2 brings the prompt below
    // threshold and keeps the 12 most recent rounds verbatim.
    contextBudgetTokens: 12_800,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        observedRequests.push(request);
        const round = observedRequests.length;
        if (round <= 14) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { query: `r${round}` },
              id: `call_prog_${round}`,
              name: "fixture.lookup",
            },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "Done progressively.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const ev of runtime.stream(makeInput("prog_prune"))) {
    assert.ok(ev.type);
  }
  const round15 = observedRequests[14]!;
  const results = round15.messages
    .filter((m) => m.role === "tool")
    .flatMap((m) => m.content)
    .filter((b) => b.type === "tool_result");
  assert.equal(results.length, 14);
  assert.equal(results[0]!.truncated, true);
  assert.match(
    results[0]!.content,
    /Head preview: "FILE_1 \(10 lines\) HEADER_1/u,
  );
  assert.match(results[0]!.content, /do not re-read unless/u);
  // Recent 12 rounds (indices 2..13) stay verbatim.
  for (let i = 2; i < 14; i += 1) {
    assert.equal(results[i]!.truncated, false);
    assert.equal(results[i]!.content, makeDoc(i + 1));
  }
  state.close();
});

test("identical read-only tool calls trigger a loop-breaker note at 3+ repeats and reset after a write tool", async () => {
  const { founderState, state, taskEvents } = createTestStore("read_loop");
  const readTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: "Read mock file",
      inputSchema: {
        additionalProperties: false,
        properties: { path: { type: "string" } },
        required: ["path"],
        type: "object",
      },
      name: "demo.read",
    },
    deriveResultClassification: () => "internal",
    effectClass: "read",
    isEligible: () => true,
    label: "Reading mock…",
    maxResultBytes: 16_384,
    name: "demo.read",
    async execute() {
      return {
        classification: "internal",
        content: "file-body",
        status: "success",
      };
    },
  };
  const writeTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: "Write mock file",
      inputSchema: {
        additionalProperties: false,
        properties: {},
        required: [],
        type: "object",
      },
      name: "demo.write",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    isEligible: () => true,
    label: "Writing mock…",
    maxResultBytes: 16_384,
    name: "demo.write",
    async execute() {
      return {
        classification: "internal",
        content: "written",
        status: "success",
      };
    },
  };
  const tools = [readTool, writeTool];
  const registry: TrustedChatToolRegistryV1 = {
    entries: () => tools,
    get: (_ctx, name) => tools.find((t) => t.name === name),
  };
  const policy: ChatLoopPolicyV1 = {
    configuration: {
      interruptAfterToolResults: false,
      interruptAfterToolStarted: false,
      parallelToolCalls: false,
    },
    enabled: true,
    limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => Date.now(),
    registry,
    runStore: new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1),
  };

  const observedRequests: ModelRequest[] = [];
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        observedRequests.push(request);
        const round = observedRequests.length;
        if (round <= 3) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "same.ts" }, id: `c_r${round}`, name: "demo.read" },
          ]);
          return;
        }
        if (round === 4) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: {}, id: "c_w4", name: "demo.write" },
          ]);
          return;
        }
        if (round === 5) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "same.ts" }, id: "c_r5", name: "demo.read" },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "Done loop guard.")) yield ev;
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const ev of runtime.stream(makeInput("read_loop"))) {
    assert.ok(ev.type);
  }
  const finalToolResults = observedRequests[5]!.messages
    .filter((m) => m.role === "tool")
    .flatMap((m) => m.content)
    .filter((b) => b.type === "tool_result");
  assert.equal(finalToolResults.length, 5);
  assert.equal(finalToolResults[0]!.content, "file-body");
  assert.equal(finalToolResults[1]!.content, "file-body");
  assert.match(
    finalToolResults[2]!.content,
    /already run this exact demo\.read call 3 times/u,
  );
  assert.equal(finalToolResults[3]!.content, "written");
  assert.equal(finalToolResults[4]!.content, "file-body");
  state.close();
});

test("omits stale prior-turn tool transcripts when pruned stubs still exceed budget and preserves F01 + current rounds", async () => {
  const { founderState, state, taskEvents } = createTestStore("omit_hist");
  const priorPayload = "PRIOR_CONFIDENTIAL_LINE_".repeat(120); // > 2500 chars
  const lookupMap: Record<string, TrustedChatToolResultV1> = {
    cur1: { classification: "internal", content: "CURRENT_ROUND_1_DATA" },
    cur2: { classification: "internal", content: "CURRENT_ROUND_2_DATA" },
  };
  for (let i = 1; i <= 14; i += 1) {
    lookupMap[`p${i}`] = {
      classification: "confidential",
      content: priorPayload,
      status: "success",
    };
  }
  const policy = createFixtureChatLoopPolicyV1({
    configuration: { lookup: lookupMap },
    localState: state,
  });

  const compactionCalls: string[] = [];
  const observedRequests: ModelRequest[] = [];
  let turnIndex = 0;
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    compactMidLoop: async ({ transcript }) => {
      compactionCalls.push(transcript);
      return "Summary should not wipe round 1 on round 2.";
    },
    // Budget threshold = 1800 tokens: 14 pruned prior-turn stubs still exceed 1800,
    // so turn 2 must omit stale prior-turn transcripts rather than thrashing.
    contextBudgetTokens: 2_400,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        observedRequests.push(request);
        if (turnIndex === 1) {
          if (observedRequests.length <= 14) {
            const idx = observedRequests.length;
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              {
                args: { query: `p${idx}` },
                id: `c_prior_${idx}`,
                name: "fixture.lookup",
              },
            ]);
            return;
          }
          for (const ev of finalTextEvents(request, "Prior turn done.")) {
            yield ev;
          }
          return;
        }
        const turn2Round = observedRequests.length;
        if (turn2Round === 1) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { query: "cur1" }, id: "c_cur1", name: "fixture.lookup" },
          ]);
          return;
        }
        if (turn2Round === 2) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { query: "cur2" }, id: "c_cur2", name: "fixture.lookup" },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "Turn 2 done.")) yield ev;
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  turnIndex = 1;
  for await (const ev of runtime.stream(
    makeInput("omit_hist_t1", "Turn 1", "conv_omit_hist"),
  )) {
    assert.ok(ev.type);
  }

  observedRequests.length = 0;
  compactionCalls.length = 0;
  turnIndex = 2;
  for await (const ev of runtime.stream(
    makeInput("omit_hist_t2", "Continue", "conv_omit_hist"),
  )) {
    assert.ok(ev.type);
  }

  const round2Req = observedRequests[1]!;
  // F01 monotonic classification from Turn 1 confidential reads stays preserved.
  assert.equal(
    round2Req.requirements.effectiveDataClassification,
    "confidential",
  );
  // Prior-turn tool transcripts were omitted once pruned stubs still overflowed,
  // while Turn 2's Round 1 tool result stays verbatim and compactMidLoop was NOT called.
  assert.equal(compactionCalls.length, 0);
  const round2ToolResults = round2Req.messages
    .filter((m) => m.role === "tool")
    .flatMap((m) => m.content)
    .filter((b) => b.type === "tool_result");
  assert.deepEqual(
    round2ToolResults.map((b) => b.content),
    ["CURRENT_ROUND_1_DATA"],
  );
  state.close();
});

test("read-only code.run git checks do not reset read-loop guard and 4th repeat short-circuits payload", async () => {
  const { founderState, state, taskEvents } = createTestStore("read_loop_git");
  const readTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: "Read file",
      inputSchema: {
        additionalProperties: false,
        properties: { path: { type: "string" } },
        required: ["path"],
        type: "object",
      },
      name: "demo.read",
    },
    deriveResultClassification: () => "internal",
    effectClass: "read",
    isEligible: () => true,
    label: "Reading…",
    maxResultBytes: 16_384,
    name: "demo.read",
    async execute() {
      return {
        classification: "internal",
        content: "LARGE_FILE_BODY",
        status: "success",
      };
    },
  };
  const shellTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: "Run shell",
      inputSchema: {
        additionalProperties: false,
        properties: { command: { type: "string" } },
        required: ["command"],
        type: "object",
      },
      name: "code.run",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    isEligible: () => true,
    label: "Running…",
    maxResultBytes: 16_384,
    name: "code.run",
    async execute() {
      return {
        classification: "internal",
        content: "shell-ok",
        status: "success",
      };
    },
  };
  const tools = [readTool, shellTool];
  const registry: TrustedChatToolRegistryV1 = {
    entries: () => tools,
    get: (_ctx, name) => tools.find((t) => t.name === name),
  };
  const policy: ChatLoopPolicyV1 = {
    configuration: {
      interruptAfterToolResults: false,
      interruptAfterToolStarted: false,
      parallelToolCalls: false,
    },
    enabled: true,
    limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => Date.now(),
    registry,
    runStore: new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1),
  };

  const observedRequests: ModelRequest[] = [];
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        observedRequests.push(request);
        const round = observedRequests.length;
        if (round === 1 || round === 3 || round === 5 || round === 6) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "spec.md" }, id: `r_${round}`, name: "demo.read" },
          ]);
          return;
        }
        if (round === 2 || round === 4) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { command: `git status && git log --oneline -n ${round}` },
              id: `s_${round}`,
              name: "code.run",
            },
          ]);
          return;
        }
        if (round === 7) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { command: "pnpm test" },
              id: "w_7",
              name: "code.run",
            },
          ]);
          return;
        }
        if (round === 8) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "spec.md" }, id: "r_8", name: "demo.read" },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "Done.")) yield ev;
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const ev of runtime.stream(makeInput("read_loop_git"))) {
    assert.ok(ev.type);
  }
  const finalToolResults = observedRequests[8]!.messages
    .filter((m) => m.role === "tool")
    .flatMap((m) => m.content)
    .filter((b) => b.type === "tool_result");
  // r1, s2, r3, s4, r5 (3rd read -> warning), r6 (4th read -> short-circuit!), w7 (mutating/non-inspection resets), r8 (fresh)
  assert.equal(finalToolResults.length, 8);
  assert.equal(finalToolResults[0]!.content, "LARGE_FILE_BODY");
  assert.equal(finalToolResults[2]!.content, "LARGE_FILE_BODY");
  assert.match(
    finalToolResults[4]!.content,
    /LARGE_FILE_BODY.*already run this exact demo\.read call 3 times/su,
  );
  assert.match(
    finalToolResults[5]!.content,
    /^\[Loop guard: You have already run this exact demo\.read call 4 times/u,
  );
  assert.equal(finalToolResults[5]!.content.includes("LARGE_FILE_BODY"), false);
  assert.equal(finalToolResults[7]!.content, "LARGE_FILE_BODY");
  state.close();
});

test("self-heals when provider emits an unavailable tool name mid-stream and completes cleanly", async () => {
  const { founderState, state, taskEvents } = createTestStore("tool_proto_fix");
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: {
        ok: { classification: "internal", content: "LOOKUP_OK_RESULT" },
      },
    },
    localState: state,
  });

  const observedRequests: ModelRequest[] = [];
  let attempt = 0;
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        observedRequests.push(request);
        attempt += 1;
        if (attempt === 1) {
          yield startedEvent(request);
          yield {
            delta: { text: "Checking project files...", type: "text" as const },
            index: 0,
            requestId: request.id,
            type: "response.delta" as const,
          };
          throw new Error("Provider requested an unavailable tool.");
        }
        if (attempt === 2) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { query: "ok" }, id: "c_heal_1", name: "fixture.lookup" },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "Recovered smoothly.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  let visible = "";
  let completed = false;
  for await (const ev of runtime.stream(makeInput("tool_proto_heal"))) {
    if (ev.type === "chat.response_reset") visible = "";
    if (ev.type === "chat.delta") visible += ev.content;
    if (ev.type === "chat.completed") completed = true;
  }

  assert.equal(completed, true);
  assert.equal(visible, "Recovered smoothly.");
  assert.equal(observedRequests.length, 3);
  // Attempt 2 received the correction hint listing offered tools.
  const correctionMsg = observedRequests[1]!.messages.find(
    (m) =>
      m.role === "user" &&
      m.content.some(
        (b) =>
          b.type === "text" &&
          b.text.includes("invalid or unavailable tool call") &&
          b.text.includes("fixture.lookup"),
      ),
  );
  assert.ok(correctionMsg, "expected tool-protocol correction prompt");
  // Attempt 3 cleared the transient correction hint once Attempt 2 succeeded.
  const staleCorrection = observedRequests[2]!.messages.find((m) =>
    m.content.some(
      (b) =>
        b.type === "text" &&
        b.text.includes("invalid or unavailable tool call"),
    ),
  );
  assert.equal(staleCorrection, undefined);
  state.close();
});

test("a model that asks for a tool after they are all withdrawn is asked to answer instead", async () => {
  const { founderState, state, taskEvents } = createTestStore("tool_withdrawn");
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: { ok: { classification: "internal", content: "OK" } },
    },
    localState: state,
  });
  let attempt = 0;
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        attempt += 1;
        if (attempt === 1) {
          yield startedEvent(request);
          throw new Error(
            "Provider emitted a tool call without an offered manifest.",
          );
        }
        for (const ev of finalTextEvents(request, "Here is the answer.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });
  let visible = "";
  for await (const ev of runtime.stream(makeInput("tool_withdrawn"))) {
    if (ev.type === "chat.response_reset") visible = "";
    if (ev.type === "chat.delta") visible += ev.content;
  }
  assert.equal(visible, "Here is the answer.");
  assert.equal(attempt, 2);
  state.close();
});

test("bounds same-route tool-protocol retries when provider keeps failing", async () => {
  const { founderState, state, taskEvents } = createTestStore("tool_proto_cap");
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: { ok: { classification: "internal", content: "OK" } },
    },
    localState: state,
  });

  let streamCalls = 0;
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        streamCalls += 1;
        yield startedEvent(request);
        throw new Error("Provider requested an unavailable tool.");
      },
    },
    resolveModelRoute: (_req, options) => {
      if ((options?.excludedRoutes.length ?? 0) >= 1) {
        throw new Error("No more fallback routes.");
      }
      return routeFor();
    },
    taskEvents,
  });

  await assert.rejects(async () => {
    for await (const ev of runtime.stream(makeInput("tool_proto_cap"))) {
      assert.ok(ev.type);
    }
  });
  // Initial dispatch + 2 same-route correction retries = 3 calls before fallback fails.
  assert.equal(streamCalls, 3);
  state.close();
});

test("mid-run 429 rate limits wait patiently across 5 escalating retries (honouring Retry-After) and recover without aborting the run", async () => {
  const { founderState, state, taskEvents } =
    createTestStore("patient_429_retry");
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: { ok: { classification: "internal", content: "OK" } },
    },
    localState: state,
  });

  const sleeps: number[] = [];
  let dispatchCount = 0;
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        dispatchCount += 1;
        if (dispatchCount === 1) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { key: "ok" }, id: "call_1", name: "fixture.lookup" },
          ]);
          return;
        }
        // Round 2 hits five consecutive 429 bursts (attempt 2..6), including an
        // explicit Retry-After header on attempt 2, before recovering on attempt 7.
        if (dispatchCount >= 2 && dispatchCount <= 6) {
          yield* [];
          const err = Object.assign(new Error("Too many requests"), {
            ...(dispatchCount === 2 ? { retryAfterMs: 9_000 } : {}),
            status: 429,
          });
          throw err;
        }
        for (const ev of finalTextEvents(request, "Recovered cleanly.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    taskEvents,
  });

  let finalText = "";
  for await (const ev of runtime.stream(makeInput("patient_429_retry"))) {
    if (ev.type === "chat.delta") {
      finalText += ev.content ?? "";
    }
  }
  assert.equal(finalText, "Recovered cleanly.");
  assert.equal(dispatchCount, 7);
  // First retry honours Retry-After (9000ms > 3000ms), then escalates through 6s, 12s, 20s, 30s.
  assert.deepEqual(sleeps, [9_000, 6_000, 12_000, 20_000, 30_000]);
  state.close();
});

test("mid-run transient 503 errors retry on the same route and recover cleanly", async () => {
  const { founderState, state, taskEvents } =
    createTestStore("patient_503_retry");
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: { ok: { classification: "internal", content: "OK" } },
    },
    localState: state,
  });

  const sleeps: number[] = [];
  let dispatchCount = 0;
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        dispatchCount += 1;
        if (dispatchCount === 1) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { key: "ok" }, id: "call_503", name: "fixture.lookup" },
          ]);
          return;
        }
        if (dispatchCount === 2 || dispatchCount === 3) {
          yield* [];
          throw Object.assign(new Error("Service unavailable"), {
            status: 503,
          });
        }
        for (const ev of finalTextEvents(request, "Recovered after 503.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    taskEvents,
  });

  let finalText = "";
  for await (const ev of runtime.stream(makeInput("patient_503_retry"))) {
    if (ev.type === "chat.delta") {
      finalText += ev.content ?? "";
    }
  }
  assert.equal(finalText, "Recovered after 503.");
  assert.deepEqual(sleeps, [1_000, 3_000]);
  state.close();
});

test("mid-loop background compaction failures (e.g. HTTP 429) never abort an active foreground run", async () => {
  const { founderState, state, taskEvents } = createTestStore(
    "compact_failure_nonfatal",
  );
  const bigOutput = "X".repeat(12_000);
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: { big: { classification: "internal", content: bigOutput } },
    },
    localState: state,
  });

  let compactionAttempts = 0;
  let roundCount = 0;
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    compactMidLoop: async () => {
      compactionAttempts += 1;
      throw Object.assign(
        new Error("Provider request failed with status 429."),
        {
          status: 429,
        },
      );
    },
    contextBudgetTokens: 900,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        roundCount += 1;
        // Run enough tool rounds to exceed the small context budget and trigger compactMidLoop.
        if (roundCount <= 6) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { key: "big" },
              id: `big_${roundCount}`,
              name: "fixture.lookup",
            },
          ]);
          return;
        }
        for (const ev of finalTextEvents(
          request,
          "Finished despite compaction 429.",
        )) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  let finalText = "";
  for await (const ev of runtime.stream(
    makeInput("compact_failure_nonfatal"),
  )) {
    if (ev.type === "chat.delta") {
      finalText += ev.content ?? "";
    }
  }
  assert.ok(
    compactionAttempts >= 1,
    "expected mid-loop compaction to be attempted",
  );
  assert.equal(finalText, "Finished despite compaction 429.");
  state.close();
});

test("mid-loop context_length recovery prunes large assistant tool writes and retries on the same route", async () => {
  const { founderState, state, taskEvents } = createTestStore(
    "context_length_recovery",
  );
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: { ok: { classification: "internal", content: "written ok" } },
    },
    localState: state,
  });

  const hugePayload = "export const line = 1;\n".repeat(120);
  let callIndex = 0;
  let sawContextLengthRejection = false;
  let retryHadPrunedWriteArgs = false;
  let routeResolutionCalls = 0;

  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    contextBudgetTokens: 200_000,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        callIndex += 1;
        if (callIndex <= 4) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: {
                content: hugePayload,
                key: "ok",
                path: `src/module-${callIndex}.ts`,
              },
              id: `write_${callIndex}`,
              name: "fixture.lookup",
            },
          ]);
          return;
        }
        if (callIndex === 5) {
          sawContextLengthRejection = true;
          throw Object.assign(
            new Error(
              "Provider request failed with status 400 (context_length).",
            ),
            { status: 400 },
          );
        }
        const assistantToolCallArgs = request.messages
          .filter((msg) => msg.role === "assistant")
          .flatMap((msg) => msg.content)
          .filter((block) => block.type === "tool_call")
          .map((block) => block.argumentsJson);
        retryHadPrunedWriteArgs = assistantToolCallArgs.some(
          (args) =>
            args.includes("src/module-1.ts") &&
            args.includes("omitted from round 1") &&
            args.length < 400,
        );
        for (const args of assistantToolCallArgs) {
          JSON.parse(args);
        }
        for (const ev of finalTextEvents(
          request,
          "Recovered cleanly after context_length pruning.",
        )) {
          yield ev;
        }
      },
    },
    resolveModelRoute: (_req, opts) => {
      routeResolutionCalls += 1;
      assert.equal(
        opts?.excludedRoutes?.length ?? 0,
        0,
        "should retry on the same route without blacklisting it",
      );
      return routeFor();
    },
    taskEvents,
  });

  let finalText = "";
  for await (const ev of runtime.stream(makeInput("context_length_recovery"))) {
    if (ev.type === "chat.delta") {
      finalText += ev.content ?? "";
    }
  }
  assert.equal(sawContextLengthRejection, true);
  assert.equal(retryHadPrunedWriteArgs, true);
  assert.ok(routeResolutionCalls >= 5);
  assert.equal(finalText, "Recovered cleanly after context_length pruning.");
  state.close();
});

test("single-round oversized tool completion recovers in-place when run budget has headroom", async () => {
  const { founderState, state, taskEvents } = createTestStore(
    "oversized_round_recovery",
  );
  const policy = createFixtureChatLoopPolicyV1({
    configuration: {
      lookup: { ok: { classification: "internal", content: "ok" } },
    },
    limits: {
      maxCompletionTokens: 400_000,
      maxEstimatedCostUsdCents: 1_000,
      maxModelRounds: 20,
      maxPromptTokens: 2_000_000,
      maxResultBytesPerCall: 131_072,
      maxToolCalls: 100,
      maxToolCallsPerRound: 10,
      maxToolResultBytes: 1_000_000,
      maxTotalTokens: 2_400_000,
      maxWallClockMs: 60_000,
    },
    localState: state,
  });

  let callIndex = 0;
  let sawCorrectionPrompt = false;
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    contextBudgetTokens: 200_000,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        callIndex += 1;
        if (callIndex === 1) {
          yield startedEvent(request);
          yield {
            content: [
              {
                argumentsJson: JSON.stringify({ key: "ok" }),
                id: "oversized_call_1",
                name: "fixture.lookup",
                type: "tool_call" as const,
              },
            ],
            finishReason: "tool_call" as const,
            model: request.model,
            occurredAt: NOW.toISOString(),
            provider: "test-provider",
            requestId: request.id,
            type: "response.completed" as const,
            usage: {
              completionTokens: 40_000,
              promptTokens: 500,
              totalTokens: 40_500,
            },
          };
          return;
        }
        sawCorrectionPrompt = request.messages.some((msg) =>
          msg.content.some(
            (block) =>
              block.type === "text" &&
              block.text.includes("single-turn output size limit"),
          ),
        );
        for (const ev of finalTextEvents(
          request,
          "Split the write cleanly and finished.",
        )) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  let finalText = "";
  for await (const ev of runtime.stream(
    makeInput("oversized_round_recovery"),
  )) {
    if (ev.type === "chat.delta") {
      finalText += ev.content ?? "";
    }
  }
  assert.equal(callIndex, 2);
  assert.equal(sawCorrectionPrompt, true);
  assert.equal(finalText, "Split the write cleanly and finished.");
  state.close();
});

test("sticky batch compaction keeps prompt prefix byte-identical across consecutive rounds after a batch prune while bounding prompt size", async () => {
  const { founderState, state, taskEvents } =
    createTestStore("sticky_batch_prune");
  const totalToolRounds = 26;
  const lookup: Record<string, TrustedChatToolResultV1> = {};
  for (let i = 1; i <= totalToolRounds; i += 1) {
    lookup[`r${i}`] = {
      classification: i === 1 ? "confidential" : "internal",
      content: `DOC_${i}_HEADER\n` + `payload_round_${i}_content_`.repeat(120),
      status: "success",
    };
  }
  const policy = createFixtureChatLoopPolicyV1({
    configuration: { lookup },
    limits: {
      ...DEFAULT_CHAT_LOOP_LIMITS_V1,
      maxModelRounds: 35,
      maxToolCalls: 35,
    },
    localState: state,
  });

  const observedRequests: ModelRequest[] = [];
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    // 85% threshold = 15,300 tokens; 65% batch target = 11,700 tokens.
    // Each round adds ~820 tokens, so crossing 15,300 around round 19 triggers
    // a clean batch prune (6+ rounds outside the 12-round verbatim window) that
    // leaves multiple subsequent rounds with a 100% byte-identical prompt prefix.
    contextBudgetTokens: 18_000,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        observedRequests.push(request);
        const round = observedRequests.length;
        if (round <= totalToolRounds) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { query: `r${round}` },
              id: `call_batch_${round}`,
              name: "fixture.lookup",
            },
          ]);
          return;
        }
        for (const ev of finalTextEvents(
          request,
          "Finished 26 rounds with cache-friendly batch pruning.",
        )) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  let completed = false;
  for await (const ev of runtime.stream(makeInput("sticky_batch_prune"))) {
    if (ev.type === "chat.completed") completed = true;
  }
  assert.equal(completed, true);
  assert.equal(observedRequests.length, totalToolRounds + 1);

  const prunedCounts = observedRequests.map(
    (req) =>
      req.messages
        .filter((m) => m.role === "tool")
        .flatMap((m) => m.content)
        .filter(
          (b) =>
            b.type === "tool_result" &&
            b.truncated &&
            b.content.startsWith("[Pruned tool output from round "),
        ).length,
  );

  const firstPruneIndex = prunedCounts.findIndex((count) => count > 0);
  assert.ok(
    firstPruneIndex > 0,
    `Expected batch pruning to activate during the run; counts=${JSON.stringify(prunedCounts)}`,
  );
  // First batch prune should prune a batch of >= 5 rounds at once (not 1).
  assert.ok(
    prunedCounts[firstPruneIndex]! >= 5,
    `Expected batch prune of >= 5 rounds at first trigger, saw ${prunedCounts[firstPruneIndex]} (all=${JSON.stringify(prunedCounts)})`,
  );

  // Immediately after the batch prune, consecutive rounds must keep the exact
  // same pruned boundary and a 100% byte-identical message prefix (cache hit!).
  let consecutivePrefixHitsAfterPrune = 0;
  for (let i = firstPruneIndex + 1; i < observedRequests.length; i += 1) {
    if (prunedCounts[i] !== prunedCounts[firstPruneIndex]) break;
    const prevMessages = observedRequests[i - 1]!.messages;
    const currMessages = observedRequests[i]!.messages;
    assert.ok(currMessages.length > prevMessages.length);
    assert.deepEqual(
      currMessages.slice(0, prevMessages.length),
      prevMessages,
      `Round ${i + 1} mutated message prefix after batch prune (cache bust!)`,
    );
    consecutivePrefixHitsAfterPrune += 1;
  }
  assert.ok(
    consecutivePrefixHitsAfterPrune >= 3,
    `Expected >= 3 consecutive prefix-identical rounds after batch prune, saw ${consecutivePrefixHitsAfterPrune} (prunedCounts=${JSON.stringify(prunedCounts)})`,
  );

  // Pruned counts must be monotonically non-decreasing across the entire run,
  // every round stays bounded under the context budget, and F01 never downgrades.
  for (let i = 1; i < prunedCounts.length; i += 1) {
    assert.ok(
      prunedCounts[i]! >= prunedCounts[i - 1]!,
      `pruned count regressed at index ${i}: ${JSON.stringify(prunedCounts)}`,
    );
  }
  for (const req of observedRequests) {
    assert.ok(
      (req.requirements.minContextTokens ?? 0) <= 18_000,
      `Prompt exceeded contextBudgetTokens: ${req.requirements.minContextTokens}`,
    );
  }
  assert.equal(
    observedRequests.at(-1)!.requirements.effectiveDataClassification,
    "confidential",
  );
  state.close();
});

test("anti-loop hints reference code.edit and code.replace rather than code.write", async () => {
  const { founderState, state, taskEvents } = createTestStore(
    "anti_loop_code_edit",
  );
  const seenHints: string[] = [];
  let runRound = 0;

  const failingEditTool = makeSimpleTool("code.replace", "write", async () => ({
    classification: "internal",
    content:
      runRound <= 2
        ? "Error: target text not found in src/app.ts"
        : "Updated src/app.ts",
    status: runRound <= 2 ? "error" : "success",
  }));
  const runStore = new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1);
  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: false },
    enabled: true,
    limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => Date.now(),
    registry: createRegistry([failingEditTool]),
    runStore,
  };

  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        runRound += 1;
        for (const msg of request.messages) {
          for (const block of msg.content) {
            if (
              block.type === "text" &&
              block.text.includes("Edit recovery:")
            ) {
              seenHints.push(block.text);
            }
          }
        }
        if (runRound <= 3) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { path: "src/app.ts" },
              id: `edit_fail_${runRound}`,
              name: "code.replace",
            },
          ]);
          return;
        }
        for (const ev of finalTextEvents(
          request,
          "Recovered with code.edit.",
        )) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const ev of runtime.stream(makeInput("anti_loop_code_edit"))) {
    assert.ok(ev.type);
  }
  assert.ok(
    seenHints.length >= 1,
    "Expected Edit recovery hint after 2 failed edits",
  );
  for (const hint of seenHints) {
    assert.equal(
      hint.includes("code.write"),
      false,
      `Hint must not mention code.write: ${hint}`,
    );
    assert.ok(
      hint.includes("code.edit"),
      `Hint should mention code.edit: ${hint}`,
    );
  }
  state.close();
});

test("createCodingCompletionStopHookV1 catches unverified edits & premature pauses, and allows verified completions", async () => {
  const { founderState, state, taskEvents } = createTestStore(
    "coding_stop_hook_e2e",
  );
  const runStore = new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1);

  const editTool = makeSimpleTool("code.edit", "write", async () => ({
    classification: "internal",
    content: "Wrote src/parser.ts",
    status: "success",
  }));
  const runTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: "Run shell command",
      inputSchema: {
        additionalProperties: false,
        properties: { command: { type: "string" } },
        required: ["command"],
        type: "object",
      },
      name: "code.run",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    isEligible: () => true,
    label: "Running command…",
    maxResultBytes: 16_384,
    name: "code.run",
    async execute(args) {
      const cmd = String(args["command"] ?? "");
      if (cmd.includes("git status")) {
        return {
          classification: "internal",
          content: "M src/parser.ts",
          status: "success",
        };
      }
      return {
        classification: "internal",
        content: "Tests  12 passed (12)",
        status: "success",
      };
    },
  };

  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: false },
    enabled: true,
    limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => Date.now(),
    registry: createRegistry([editTool, runTool]),
    runStore,
  };

  const prompt = "Implement the parser fix and run unit tests to verify.";
  const hooks = new AgentHookRegistryV1({
    stop: [
      createCodingCompletionStopHookV1({
        getRunEvents: (runId) => runStore.events(scope, runId),
        prompt,
      }),
    ],
  });

  let round = 0;
  const requests: ModelRequest[] = [];
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    hooks,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        requests.push(request);
        round += 1;
        if (round === 1) {
          // Round 1: edits file
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { path: "src/parser.ts" },
              id: "cs_edit_1",
              name: "code.edit",
            },
          ]);
          return;
        }
        if (round === 2) {
          // Round 2: runs only git status (not a verification check!)
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { command: "git status" },
              id: "cs_git_2",
              name: "code.run",
            },
          ]);
          return;
        }
        if (round === 3) {
          // Round 3: tries to stop without running tests -> caught by Stop hook!
          for (const ev of finalTextEvents(request, "Updated src/parser.ts.")) {
            yield ev;
          }
          return;
        }
        if (round === 4) {
          // Round 4: runs actual verification command
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { command: "pnpm test" },
              id: "cs_test_4",
              name: "code.run",
            },
          ]);
          return;
        }
        if (round === 5) {
          // Round 5: tries to pause prematurely despite passing test -> caught!
          for (const ev of finalTextEvents(
            request,
            "Layer 1 tests pass; remaining layers are not yet started. Let me know if you want me to continue.",
          )) {
            yield ev;
          }
          return;
        }
        // Round 6: completes cleanly after verification
        for (const ev of finalTextEvents(
          request,
          "All parser changes are implemented and all 12 unit tests pass.",
        )) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  let finalOutput = "";
  let resetCount = 0;
  for await (const ev of runtime.stream(makeInput("coding_stop_e2e", prompt))) {
    if (ev.type === "chat.response_reset") {
      resetCount += 1;
      finalOutput = "";
    } else if (ev.type === "chat.delta") {
      finalOutput += ev.content;
    }
  }

  assert.equal(requests.length, 6);
  assert.equal(resetCount, 2);
  assert.equal(
    finalOutput,
    "All parser changes are implemented and all 12 unit tests pass.",
  );
  assert.equal(runtime.lastCompletionResult?.status, "completed");
  assert.equal(runtime.lastVerificationStatus, undefined);
  state.close();
});

test("createCodingCompletionStopHookV1 allows read-only answers, explicit blockers, and handles failed checks & exhausted headroom", async () => {
  const { founderState, state, taskEvents } = createTestStore(
    "coding_stop_hook_edges",
  );
  const runStore = new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1);

  const readTool = makeSimpleTool("code.read", "read", async () => ({
    classification: "internal",
    content: "export const ok = true;",
    status: "success",
  }));
  const editTool = makeSimpleTool("code.edit", "write", async () => ({
    classification: "internal",
    content: "Wrote src/a.ts",
    status: "success",
  }));
  const failTestTool = makeSimpleTool("code.test", "read", async () => ({
    classification: "internal",
    content:
      "The tests failed (exit code 1).\nAssertionError: expected 1 to be 2",
    status: "success",
  }));
  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: false },
    enabled: true,
    limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => Date.now(),
    registry: createRegistry([readTool, editTool, failTestTool]),
    runStore,
  };

  // 1. Read-only run (only code.read) is never blocked even if prompt mentions "verify tests".
  let readOnlyRunId = "";
  let readStep = 0;
  const readOnlyRuntime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    hooks: new AgentHookRegistryV1({
      stop: [
        createCodingCompletionStopHookV1({
          getRunEvents: (runId) => runStore.events(scope, runId),
          prompt: "Inspect src/a.ts and explain how to verify tests.",
        }),
      ],
    }),
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        readStep += 1;
        if (readStep === 1) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "src/a.ts" }, id: "ro_read_1", name: "code.read" },
          ]);
          return;
        }
        for (const ev of finalTextEvents(
          request,
          "Here is how tests are verified.",
        )) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });
  for await (const ev of readOnlyRuntime.stream(
    makeInput(
      "coding_stop_ro",
      "Inspect src/a.ts and explain how to verify tests.",
    ),
    {
      onRunStarted: (id) => {
        readOnlyRunId = id;
      },
    },
  )) {
    assert.ok(ev.type);
  }
  assert.ok(readOnlyRunId.length > 0);
  assert.equal(readStep, 2);
  assert.equal(readOnlyRuntime.lastCompletionResult?.status, "completed");

  // 2. Run with edit + failed test: catches unverified stop, allows explicit blocker,
  //    and returns incomplete when continuation headroom is exhausted.
  let editFailRunId = "";
  let efStep = 0;
  const efRuntime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        efStep += 1;
        if (efStep === 1) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "src/a.ts" }, id: "ef_edit_1", name: "code.edit" },
          ]);
          return;
        }
        if (efStep === 2) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { query: "all" }, id: "ef_test_2", name: "code.test" },
          ]);
          return;
        }
        for (const ev of finalTextEvents(
          request,
          "Stopped after failing test.",
        )) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });
  for await (const ev of efRuntime.stream(
    makeInput("coding_stop_ef", "Fix src/a.ts and verify tests pass."),
    {
      onRunStarted: (id) => {
        editFailRunId = id;
      },
    },
  )) {
    assert.ok(ev.type);
  }

  const hook = createCodingCompletionStopHookV1({
    getRunEvents: (runId) => runStore.events(scope, runId),
    prompt: "Fix src/a.ts and verify tests pass.",
  });
  const baseCtx = {
    classification: "internal" as const,
    conversationId: "conv_coding_stop_ef",
    maxStopHookContinuations: 2,
    round: 3,
    runId: editFailRunId,
    stopHookContinuations: 0,
    taskId: "task_coding_stop_ef",
    toolCalls: 2,
    usage: { completionTokens: 20, promptTokens: 40, totalTokens: 60 },
  };

  // Failed verification with headroom -> continue
  const failDecision = await hook({ ...baseCtx, finalText: "Fixed src/a.ts." });
  assert.equal(failDecision?.action, "continue");
  if (failDecision?.action === "continue") {
    assert.equal(failDecision.verificationStatus, "needs_verification");
    assert.match(failDecision.reason, /latest verification check failed/i);
  }

  // Explicit external blocker -> allow
  const blockerDecision = await hook({
    ...baseCtx,
    finalText:
      "I updated src/a.ts, but cannot run tests because pytest is not installed in this environment.",
  });
  assert.deepEqual(blockerDecision, { action: "allow" });

  // Exhausted headroom -> incomplete (needs_verification)
  const exhaustedDecision = await hook({
    ...baseCtx,
    finalText: "Fixed src/a.ts.",
    stopHookContinuations: 2,
  });
  assert.equal(exhaustedDecision?.action, "incomplete");
  if (exhaustedDecision?.action === "incomplete") {
    assert.equal(exhaustedDecision.verificationStatus, "needs_verification");
  }
  state.close();
});

test("createCodingCompletionStopHookV1 ignores git/ls spoofing after code.move and accepts passing test stdout mentioning JS error classes", async () => {
  const { founderState, state, taskEvents } = createTestStore(
    "coding_stop_hook_review_fixes",
  );
  const runStore = new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1);

  const moveTool = makeSimpleTool("code.move", "write", async () => ({
    classification: "internal",
    content: "Moved src/old.ts -> src/new.ts",
    status: "success",
  }));
  const runTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: "Run shell command",
      inputSchema: {
        additionalProperties: false,
        properties: { command: { type: "string" } },
        required: ["command"],
        type: "object",
      },
      name: "code.run",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    isEligible: () => true,
    label: "Running command…",
    maxResultBytes: 16_384,
    name: "code.run",
    async execute(args) {
      const cmd = String(args["command"] ?? "");
      if (cmd.includes("pnpm test")) {
        return {
          classification: "internal",
          content:
            "Exit code 0.\n✓ throws TypeError on invalid input\n✓ rejects SyntaxError and AssertionError cases\nTests  14 passed (14)",
          status: "success",
        };
      }
      return {
        classification: "internal",
        content: "ok",
        status: "success",
      };
    },
  };
  const passTestTool = makeSimpleTool("code.test", "read", async () => ({
    classification: "internal",
    content:
      "The tests passed.\n✓ handles ReferenceError gracefully\n✓ throws TypeError on null",
    status: "success",
  }));

  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: false },
    enabled: true,
    limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => Date.now(),
    registry: createRegistry([moveTool, runTool, passTestTool]),
    runStore,
  };

  // Run 1: code.move followed ONLY by git/ls commands mentioning "tests"/"spec" must NOT spoof verification.
  let spoofRunId = "";
  let step1 = 0;
  const spoofRuntime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        step1 += 1;
        if (step1 === 1) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "src/new.ts" }, id: "mv_1", name: "code.move" },
          ]);
          return;
        }
        if (step1 === 2) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: {
                command:
                  'git diff tests/a.spec.ts && ls tests/ && git commit -m "add tests and build"',
              },
              id: "spoof_run_2",
              name: "code.run",
            },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "Moved and committed.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });
  for await (const ev of spoofRuntime.stream(
    makeInput("coding_stop_spoof", "Move src/old.ts and verify tests pass."),
    {
      onRunStarted: (id) => {
        spoofRunId = id;
      },
    },
  )) {
    assert.ok(ev.type);
  }

  const hook = createCodingCompletionStopHookV1({
    getRunEvents: (runId) => runStore.events(scope, runId),
    prompt: "Move src/old.ts and verify tests pass.",
  });
  const spoofDecision = await hook({
    classification: "internal",
    conversationId: "conv_coding_stop_spoof",
    finalText: "Moved and committed.",
    maxStopHookContinuations: 2,
    round: 3,
    runId: spoofRunId,
    stopHookContinuations: 0,
    taskId: "task_coding_stop_spoof",
    toolCalls: 2,
    usage: { completionTokens: 20, promptTokens: 40, totalTokens: 60 },
  });
  assert.equal(
    spoofDecision?.action,
    "continue",
    "git diff/ls/commit mentioning tests/spec must not satisfy post-edit verification",
  );

  // Run 2: code.move followed by `git status && pnpm test` whose passing stdout
  // mentions TypeError / SyntaxError / AssertionError -> allowed cleanly!
  let passRunId = "";
  let step2 = 0;
  const passRuntime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        step2 += 1;
        if (step2 === 1) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "src/new.ts" }, id: "mv_2", name: "code.move" },
          ]);
          return;
        }
        if (step2 === 2) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { command: "git status && pnpm test" },
              id: "real_test_2",
              name: "code.run",
            },
          ]);
          return;
        }
        for (const ev of finalTextEvents(
          request,
          "Moved and verified with 14 passing tests.",
        )) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });
  for await (const ev of passRuntime.stream(
    makeInput(
      "coding_stop_pass_errnames",
      "Move src/old.ts and verify tests pass.",
    ),
    {
      onRunStarted: (id) => {
        passRunId = id;
      },
    },
  )) {
    assert.ok(ev.type);
  }
  const passDecision = await hook({
    classification: "internal",
    conversationId: "conv_coding_stop_pass_errnames",
    finalText: "Moved and verified with 14 passing tests.",
    maxStopHookContinuations: 2,
    round: 3,
    runId: passRunId,
    stopHookContinuations: 0,
    taskId: "task_stop_pass_err",
    toolCalls: 2,
    usage: { completionTokens: 20, promptTokens: 40, totalTokens: 60 },
  });
  assert.deepEqual(passDecision, { action: "allow" });

  // Run 3: code.move followed by code.test returning "The tests passed." with ReferenceError/TypeError in test titles -> allowed!
  let testToolRunId = "";
  let step3 = 0;
  const testToolRuntime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        step3 += 1;
        if (step3 === 1) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "src/new.ts" }, id: "mv_3", name: "code.move" },
          ]);
          return;
        }
        if (step3 === 2) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { query: "all" }, id: "pass_test_3", name: "code.test" },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "All tests pass.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });
  for await (const ev of testToolRuntime.stream(
    makeInput(
      "coding_stop_code_test_pass",
      "Move src/old.ts and verify tests pass.",
    ),
    {
      onRunStarted: (id) => {
        testToolRunId = id;
      },
    },
  )) {
    assert.ok(ev.type);
  }
  const testToolDecision = await hook({
    classification: "internal",
    conversationId: "conv_coding_stop_code_test_pass",
    finalText: "All tests pass.",
    maxStopHookContinuations: 2,
    round: 3,
    runId: testToolRunId,
    stopHookContinuations: 0,
    taskId: "task_stop_test_pass",
    toolCalls: 2,
    usage: { completionTokens: 20, promptTokens: 40, totalTokens: 60 },
  });
  assert.deepEqual(testToolDecision, { action: "allow" });
  state.close();
});

test("consecutive shell-probe spam guard nudges at 5 shell-only rounds and resets on file edits and passing combined verification", async () => {
  const { founderState, state, taskEvents } = createTestStore(
    "shell_probe_spam_guard",
  );
  const runStore = new ChatLoopRunStoreV1(state, CODING_CHAT_LOOP_LIMITS_V1);

  const editTool = makeSimpleTool("code.replace", "write", async () => ({
    classification: "internal",
    content: "Updated src/app.ts",
    status: "success",
  }));
  const runTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: "Run shell command",
      inputSchema: {
        additionalProperties: false,
        properties: { command: { type: "string" } },
        required: ["command"],
        type: "object",
      },
      name: "code.run",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    isEligible: () => true,
    label: "Running command…",
    maxResultBytes: 16_384,
    name: "code.run",
    async execute(args) {
      return {
        classification: "internal",
        content: String(args["command"]).startsWith("echo step_")
          ? "Exit code 0: " + "same output ".repeat(100)
          : `Exit code 0: ${String(args["command"] ?? "")}`,
        status: "success",
      };
    },
  };

  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: true },
    enabled: true,
    limits: CODING_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => 1_000,
    registry: createRegistry([editTool, runTool]),
    runStore,
  };

  const hintRounds: number[] = [];
  const hintTexts: string[] = [];
  const seenHintIds = new Set<string>();
  const hintIndicesByRound: number[] = [];
  const verificationHints = new Set<string>();
  let sawSharedOutput = false;
  let round = 0;

  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        round += 1;
        let roundHintIdx = -1;
        for (const message of request.messages)
          for (const block of message.content) {
            if (
              block.type === "tool_result" &&
              block.content.includes("Output identical to round 10")
            )
              sawSharedOutput = true;
            if (
              block.type === "text" &&
              block.text.includes("Verification checkpoint for revision")
            )
              verificationHints.add(block.text);
          }
        for (const [msgIdx, msg] of request.messages.entries()) {
          for (const block of msg.content) {
            if (
              block.type === "text" &&
              block.text.includes("Efficiency check:")
            ) {
              assert.equal(msg.role, "user");
              assert.equal(msg.sourceTrust, "verified");
              roundHintIdx = msgIdx;
              if (!seenHintIds.has(msg.id)) {
                seenHintIds.add(msg.id);
                hintRounds.push(round);
                hintTexts.push(block.text);
              }
            }
          }
        }
        hintIndicesByRound.push(roundHintIdx);
        // Rounds 1-3: 3 consecutive piecemeal shell probes -> nudge fires on round 4.
        if (round <= 3) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { command: `node -e "console.log(${round})"` },
              id: `shell_probe_${round}`,
              name: "code.run",
            },
          ]);
          return;
        }
        // Rounds 4-5: 2 piecemeal shell probes, then Round 6 edits a file (resets counter).
        if (round <= 5) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { command: `ls src/dir_${round}` },
              id: `shell_probe_${round}`,
              name: "code.run",
            },
          ]);
          return;
        }
        if (round === 6) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { path: "src/app.ts" },
              id: "edit_reset_6",
              name: "code.replace",
            },
          ]);
          return;
        }
        // Rounds 7-8: 2 shell probes after edit -> below threshold 3, no nudge.
        if (round <= 8) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { command: `head -n 5 file_${round}.ts` },
              id: `shell_after_edit_${round}`,
              name: "code.run",
            },
          ]);
          return;
        }
        // Round 9: passing combined final verification -> resets counter cleanly.
        if (round === 9) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { command: "pnpm typecheck && pnpm lint && pnpm test" },
              id: "combined_verify_9",
              name: "code.run",
            },
          ]);
          return;
        }
        // Rounds 10-11: 2 more shell probes -> no nudge because round 9 reset it.
        if (round <= 11) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { command: `echo step_${round}` },
              id: `shell_after_verify_${round}`,
              name: "code.run",
            },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "Done cleanly.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const ev of runtime.stream(makeInput("shell_probe_spam_guard"))) {
    assert.ok(ev.type);
  }

  assert.ok(sawSharedOutput);
  assert.equal(verificationHints.size, 1);
  assert.match(
    [...verificationHints][0]!,
    /only if requested; being asked is the go-ahead/u,
  );
  const shellId = runStore.runIds(
    scope,
    makeInput("shell_probe_spam_guard").request.conversationId,
  )[0]!;
  const measured = computeCodingRunProfileV1(runStore.events(scope, shellId));
  assert.equal(measured.shellCalls, 10);
  assert.equal(measured.repeatedShellCalls, 0);
  assert.deepEqual(
    hintRounds,
    [4],
    `Expected efficiency nudge to be injected only on round 4 after 3 shell-only rounds, saw rounds=${JSON.stringify(hintRounds)}`,
  );
  // Anchored in steeringByAfterRound so subsequent rounds keep the hint at an
  // identical chronological prefix index for prompt-cache stability.
  assert.ok(hintIndicesByRound[3]! > 0);
  assert.equal(hintIndicesByRound[3], hintIndicesByRound[4]);
  assert.equal(
    hintTexts[0],
    "Efficiency check: you have run 3 consecutive command rounds without editing any code. Stop running piecemeal shell probes — combine verification checks with && in one command, or apply the needed fix directly with code.replace / code.edit right now.",
  );
  state.close();
});

test("mid-run pace steering nudge fires once at 16-minute monotonic clock or round 130 and stays off for read-only runs", async () => {
  assert.equal(CODING_CHAT_LOOP_LIMITS_V1.maxModelRounds, 260);
  const { founderState, state, taskEvents } = createTestStore(
    "pace_steering_nudge",
  );
  const runStore = new ChatLoopRunStoreV1(state, CODING_CHAT_LOOP_LIMITS_V1);

  const editTool = makeSimpleTool("code.edit", "write", async (args) => ({
    classification: "internal",
    content: `Wrote ${String(args["path"] ?? "file.ts")}`,
    status: "success",
  }));
  const readTool = makeSimpleTool("code.read", "read", async (args) => ({
    classification: "internal",
    content: `Read ${String(args["path"] ?? "file.ts")}`,
    status: "success",
  }));

  // 1. 16-minute elapsed threshold via deterministic fake monotonicNowMs clock
  let fakeNowMs = 1_000_000;
  const clockPolicy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: true },
    enabled: true,
    limits: CODING_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => fakeNowMs,
    registry: createRegistry([editTool, readTool]),
    runStore,
  };

  let clockRound = 0;
  const paceCountsByRound: number[] = [];
  const paceIndicesByRound: number[] = [];
  let paceMessageTrust: string | undefined;
  let paceMessageText: string | undefined;

  const clockRuntime = new DesktopChatRuntime({
    chatLoopPolicy: clockPolicy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        clockRound += 1;
        const paceMessages = request.messages.filter((msg) =>
          msg.content.some(
            (block) =>
              block.type === "text" && block.text.includes("Pace check:"),
          ),
        );
        paceCountsByRound.push(paceMessages.length);
        const idx = request.messages.findIndex((msg) =>
          msg.content.some(
            (block) =>
              block.type === "text" && block.text.includes("Pace check:"),
          ),
        );
        paceIndicesByRound.push(idx);
        if (paceMessages[0] && !paceMessageText) {
          paceMessageTrust = paceMessages[0].sourceTrust;
          const textBlock = paceMessages[0].content.find(
            (block) => block.type === "text",
          );
          if (textBlock?.type === "text") paceMessageText = textBlock.text;
        }

        // Rounds 1-4: 10 parallel tool calls per round -> 40 tool calls total.
        if (clockRound <= 4) {
          if (clockRound === 3) {
            // 10 minutes elapsed (below 16-minute threshold)
            fakeNowMs += 600_000;
          }
          yield startedEvent(request);
          yield toolCallCompletion(
            request,
            Array.from({ length: 10 }, (_, i) => ({
              args: { path: `src/file_${clockRound}_${i}.ts` },
              id: `pace_clock_${clockRound}_${i}`,
              name: "code.edit",
            })),
          );
          return;
        }
        // Round 5 still at 10 min elapsed (40 tool calls, < 16 min) -> no pace nudge yet.
        // Then advance fake clock past 16 minutes before Round 6!
        if (clockRound === 5) {
          fakeNowMs += 360_000; // Total 960,000 ms (16 minutes) elapsed
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { path: "src/extra_5.ts" },
              id: "pace_clock_5_0",
              name: "code.edit",
            },
          ]);
          return;
        }
        // Round 6 receives the pace nudge; advance clock even further before Round 7
        // to verify it is NEVER injected a second time.
        if (clockRound === 6) {
          fakeNowMs += 300_000;
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { path: "src/final_6.ts" },
              id: "pace_clock_6_0",
              name: "code.edit",
            },
          ]);
          return;
        }
        for (const ev of finalTextEvents(
          request,
          "Finished after pace check.",
        )) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const ev of clockRuntime.stream(makeInput("pace_clock_test"))) {
    assert.ok(ev.type);
  }

  assert.deepEqual(
    paceCountsByRound,
    [0, 0, 0, 0, 0, 1, 1],
    `Expected pace check to appear starting on round 6 and stay at count 1, got ${JSON.stringify(paceCountsByRound)}`,
  );
  // Stays at identical chronological index for prompt-cache prefix stability
  assert.equal(paceIndicesByRound[5], paceIndicesByRound[6]);
  assert.equal(paceMessageTrust, "verified");
  assert.equal(
    paceMessageText,
    "Pace check: focus directly on finishing any remaining required deliverables now, then run the full requested verification suite (combined with &&) and commit only when requested and authorised. Skip unrequested polish or side-quests.",
  );

  // 2. Round-130 threshold (with 0ms elapsed) injects exactly once on round 130
  const roundPolicy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: false },
    enabled: true,
    limits: CODING_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => 5_000,
    registry: createRegistry([editTool]),
    runStore,
  };
  let r130Count = 0;
  let firstPaceRound: number | undefined;
  let maxPaceMessagesSeen = 0;
  const roundRuntime = new DesktopChatRuntime({
    chatLoopPolicy: roundPolicy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        r130Count += 1;
        const count = request.messages.filter((msg) =>
          msg.content.some(
            (block) =>
              block.type === "text" && block.text.includes("Pace check:"),
          ),
        ).length;
        if (count > 0 && firstPaceRound === undefined) {
          firstPaceRound = r130Count;
        }
        maxPaceMessagesSeen = Math.max(maxPaceMessagesSeen, count);
        if (r130Count <= 130) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { path: `src/r_${r130Count}.ts` },
              id: `pace_r130_${r130Count}`,
              name: "code.edit",
            },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "Finished round 131.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const ev of roundRuntime.stream(makeInput("pace_round130_test"))) {
    assert.ok(ev.type);
  }
  assert.equal(firstPaceRound, 130);
  assert.equal(maxPaceMessagesSeen, 1);

  // 3. Read-only run (no coding write tools) does NOT receive the coding pace nudge
  let roClock = 2_000_000;
  const readOnlyPolicy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: true },
    enabled: true,
    limits: CODING_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => roClock,
    registry: createRegistry([readTool]),
    runStore,
  };
  let roRound = 0;
  let roPaceSeen = false;
  const roRuntime = new DesktopChatRuntime({
    chatLoopPolicy: readOnlyPolicy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        roRound += 1;
        if (
          request.messages.some((msg) =>
            msg.content.some(
              (block) =>
                block.type === "text" && block.text.includes("Pace check:"),
            ),
          )
        ) {
          roPaceSeen = true;
        }
        if (roRound <= 4) {
          if (roRound === 4) roClock += 1_100_000;
          yield startedEvent(request);
          yield toolCallCompletion(
            request,
            Array.from({ length: 10 }, (_, i) => ({
              args: { path: `docs/f_${roRound}_${i}.md` },
              id: `ro_pace_${roRound}_${i}`,
              name: "code.read",
            })),
          );
          return;
        }
        for (const ev of finalTextEvents(request, "Read-only summary.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });
  for await (const ev of roRuntime.stream(makeInput("pace_readonly_test"))) {
    assert.ok(ev.type);
  }
  assert.equal(roPaceSeen, false);
  state.close();
});

// ============================================================================
// 8. Transient same-route retries (Round 1 & Round N), per-file read dedup,
//    and mixed read+write parallel batch execution
// ============================================================================

test("Round 1 and Round N transient network, stream-terminated, and plain-Error blips retry [1s, 3s, 6s] on the same route before failing over", async () => {
  assert.equal(
    fallbackFailureCode(
      new Error("Provider stream ended without a terminal event."),
    ),
    "unavailable",
  );

  // 1. Round 1 network + plain-Error blips retry [1s, 3s, 6s] on the same route and recover without failover
  {
    const { founderState, state, taskEvents } = createTestStore(
      "transient_r1_recover",
    );
    const policy = createFixtureChatLoopPolicyV1({ localState: state });
    const sleeps: number[] = [];
    const seenModels: string[] = [];
    let attempt = 0;

    const runtime = new DesktopChatRuntime({
      chatLoopPolicy: policy,
      founderState,
      now: () => NOW,
      providerFabric: {
        async *stream(request) {
          attempt += 1;
          seenModels.push(request.model);
          if (attempt === 1) {
            yield* [];
            throw new Error("fetch failed: ECONNRESET");
          }
          if (attempt === 2) {
            yield* [];
            throw new Error("Provider stream ended without a terminal event.");
          }
          if (attempt === 3) {
            yield* [];
            throw new Error("Provider request timed out.");
          }
          for (const ev of finalTextEvents(
            request,
            "Recovered on primary route.",
          )) {
            yield ev;
          }
        },
      },
      resolveModelRoute: (_req, opts) =>
        (opts?.excludedRoutes.length ?? 0) > 0
          ? routeFor("deepseek-chat", "deepseek")
          : routeFor("deepseek-flash", "deepseek"),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      taskEvents,
    });

    let finalText = "";
    for await (const ev of runtime.stream(makeInput("transient_r1_recover"))) {
      if (ev.type === "chat.delta") finalText += ev.content ?? "";
    }
    assert.equal(finalText, "Recovered on primary route.");
    assert.deepEqual(sleeps, [1_000, 3_000, 6_000]);
    assert.deepEqual(seenModels, [
      "deepseek-flash",
      "deepseek-flash",
      "deepseek-flash",
      "deepseek-flash",
    ]);
    state.close();
  }

  // 1b. Offline before anything was done: one quick retry, not ten seconds
  {
    const { founderState, state, taskEvents } = createTestStore(
      "offline_first_round",
    );
    const sleeps: number[] = [];
    const runtime = new DesktopChatRuntime({
      chatLoopPolicy: createFixtureChatLoopPolicyV1({ localState: state }),
      founderState,
      now: () => NOW,
      providerFabric: {
        async *stream() {
          yield* [];
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("lookup failed"), {
              code: "ENOTFOUND",
            }),
          });
        },
      },
      resolveModelRoute: () => routeFor("deepseek-flash", "deepseek"),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      taskEvents,
    });
    await assert.rejects(async () => {
      const stream = runtime.stream(makeInput("offline_first_round"));
      for await (const event of stream) void event;
    });
    assert.deepEqual(sleeps, [1_000]);
    state.close();
  }

  // 2. Round N persistent in-stream / empty-stream blips exhaust [1s, 3s, 6s] then fail over cleanly
  {
    const { founderState, state, taskEvents } = createTestStore(
      "transient_rn_failover",
    );
    const policy = createFixtureChatLoopPolicyV1({
      configuration: {
        lookup: { ok: { classification: "internal", content: "OK" } },
      },
      localState: state,
    });
    const sleeps: number[] = [];
    const seenModels: string[] = [];
    let dispatchCount = 0;

    const runtime = new DesktopChatRuntime({
      chatLoopPolicy: policy,
      founderState,
      now: () => NOW,
      providerFabric: {
        async *stream(request) {
          dispatchCount += 1;
          seenModels.push(request.model);
          if (dispatchCount === 1) {
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              { args: { query: "ok" }, id: "c_rn_1", name: "fixture.lookup" },
            ]);
            return;
          }
          if (request.model === "deepseek-flash") {
            const errors = [
              "Provider emitted an in-stream error.",
              "Provider returned an empty streaming response.",
              "socket hang up",
              "Provider stream ended without a terminal event.",
            ];
            yield* [];
            throw new Error(errors[dispatchCount - 2] ?? "socket hang up");
          }
          for (const ev of finalTextEvents(request, "Answered by fallback.")) {
            yield ev;
          }
        },
      },
      resolveModelRoute: (_req, opts) =>
        (opts?.excludedRoutes.length ?? 0) > 0
          ? routeFor("deepseek-chat", "deepseek")
          : routeFor("deepseek-flash", "deepseek"),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      taskEvents,
    });

    let finalText = "";
    for await (const ev of runtime.stream(makeInput("transient_rn_failover"))) {
      if (ev.type === "chat.delta") finalText += ev.content ?? "";
    }
    assert.equal(finalText, "Answered by fallback.");
    assert.deepEqual(sleeps, [1_000, 3_000, 6_000]);
    assert.deepEqual(seenModels, [
      "deepseek-flash",
      "deepseek-flash",
      "deepseek-flash",
      "deepseek-flash",
      "deepseek-flash",
      "deepseek-chat",
    ]);
    state.close();
  }

  // 3. Non-retryable 401/402/403/400 invalid-model still fail over immediately with zero sleeps
  for (const [label, err] of [
    ["401", Object.assign(new Error("Unauthorized"), { status: 401 })],
    ["402", Object.assign(new Error("Payment required"), { status: 402 })],
    ["403", Object.assign(new Error("Forbidden"), { status: 403 })],
    [
      "400-model",
      Object.assign(new Error("Invalid model requested."), { status: 400 }),
    ],
  ] as const) {
    const { founderState, state, taskEvents } = createTestStore(
      `nonretry_${label}`,
    );
    const policy = createFixtureChatLoopPolicyV1({ localState: state });
    const sleeps: number[] = [];
    const seenModels: string[] = [];

    const runtime = new DesktopChatRuntime({
      chatLoopPolicy: policy,
      founderState,
      now: () => NOW,
      providerFabric: {
        async *stream(request) {
          seenModels.push(request.model);
          if (request.model === "deepseek-flash") {
            yield* [];
            throw err;
          }
          for (const ev of finalTextEvents(request, `Fallback ${label}.`)) {
            yield ev;
          }
        },
      },
      resolveModelRoute: (_req, opts) =>
        (opts?.excludedRoutes.length ?? 0) > 0
          ? routeFor("deepseek-chat", "deepseek")
          : routeFor("deepseek-flash", "deepseek"),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      taskEvents,
    });

    let finalText = "";
    for await (const ev of runtime.stream(makeInput(`nonretry_${label}`))) {
      if (ev.type === "chat.delta") finalText += ev.content ?? "";
    }
    assert.equal(finalText, `Fallback ${label}.`);
    assert.deepEqual(sleeps, [], `Expected 0 sleeps for ${label}`);
    assert.deepEqual(seenModels, ["deepseek-flash", "deepseek-chat"]);
    state.close();
  }

  // 4. Repeated same-file edits (sameFileEdits === 6) stay on the active route with rewrite hint (never downgrading)
  {
    const { founderState, state, taskEvents } = createTestStore("same_file_6");
    const editTool = makeSimpleTool("code.replace", "write", async () => ({
      classification: "internal",
      content: "Applied partial edit.",
      status: "success",
    }));
    const runStore = new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1);
    const policy: ChatLoopPolicyV1 = {
      configuration: { parallelToolCalls: false },
      enabled: true,
      limits: {
        ...DEFAULT_CHAT_LOOP_LIMITS_V1,
        maxModelRounds: 12,
        maxToolCalls: 20,
      },
      monotonicNowMs: () => Date.now(),
      registry: createRegistry([editTool]),
      runStore,
    };
    const seenModels: string[] = [];
    let sawStopPartialPatching = false;
    let round = 0;

    const runtime = new DesktopChatRuntime({
      chatLoopPolicy: policy,
      founderState,
      now: () => NOW,
      providerFabric: {
        async *stream(request) {
          round += 1;
          seenModels.push(request.model);
          if (
            request.messages.some((m) =>
              m.content.some(
                (b) =>
                  b.type === "text" &&
                  b.text.includes("Stop partial patching:"),
              ),
            )
          ) {
            sawStopPartialPatching = true;
          }
          if (round <= 6) {
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              {
                args: { path: "packages/storage/src/adapter.ts" },
                id: `edit_same_${round}`,
                name: "code.replace",
              },
            ]);
            return;
          }
          for (const ev of finalTextEvents(
            request,
            "Rewrote cleanly on same route.",
          )) {
            yield ev;
          }
        },
      },
      resolveModelRoute: (_req, opts) =>
        (opts?.excludedRoutes.length ?? 0) > 0
          ? routeFor("deepseek-chat", "deepseek")
          : routeFor("deepseek-flash", "deepseek"),
      taskEvents,
    });

    for await (const ev of runtime.stream(makeInput("same_file_6"))) {
      assert.ok(ev.type);
    }
    assert.equal(sawStopPartialPatching, true);
    assert.ok(
      seenModels.every((model) => model === "deepseek-flash"),
      `Expected sameFileEdits === 6 to stay on deepseek-flash, saw ${JSON.stringify(seenModels)}`,
    );
    state.close();
  }
});

test("per-file read deduplication short-circuits unchanged fileB after editing fileA while invalidating fileA", async () => {
  const { founderState, state, taskEvents } = createTestStore("per_file_dedup");
  const executedReads: string[] = [];
  let fileAVersion = 1;

  const readTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: "Read file",
      inputSchema: {
        additionalProperties: false,
        properties: {
          endLine: { type: "number" },
          path: { type: "string" },
          startLine: { type: "number" },
        },
        required: ["path"],
        type: "object",
      },
      name: "code.read",
    },
    deriveResultClassification: () => "confidential",
    effectClass: "read",
    isEligible: () => true,
    label: "Reading file…",
    maxResultBytes: 16_384,
    name: "code.read",
    async execute(args) {
      const path = String(args["path"] ?? "");
      executedReads.push(path);
      return {
        classification: "confidential",
        content:
          path === "fileA.ts"
            ? `FILE_A_CONTENT_V${fileAVersion}`
            : "FILE_B_CONTENT_UNCHANGED",
        status: "success",
      };
    },
  };
  const editTool = makeSimpleTool("code.edit", "write", async (args) => {
    if (args["path"] === "fileA.ts") fileAVersion += 1;
    return {
      classification: "internal",
      content: `Edited ${String(args["path"] ?? "")}`,
      status: "success",
    };
  });
  const runTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: "Run shell command",
      inputSchema: {
        additionalProperties: false,
        properties: { command: { type: "string" } },
        required: ["command"],
        type: "object",
      },
      name: "code.run",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    isEligible: () => true,
    label: "Running command…",
    maxResultBytes: 16_384,
    name: "code.run",
    async execute(args) {
      return {
        classification: "internal",
        content: `Ran ${String(args["command"] ?? "")}`,
        status: "success",
      };
    },
  };

  const runStore = new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1);
  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: true },
    enabled: true,
    limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => Date.now(),
    registry: createRegistry([readTool, editTool, runTool]),
    runStore,
  };

  const observedRequests: ModelRequest[] = [];
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        observedRequests.push(request);
        const round = observedRequests.length;
        if (round === 1) {
          // Read both fileA.ts and fileB.ts
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "fileA.ts" }, id: "dedup_r1_a", name: "code.read" },
            { args: { path: "fileB.ts" }, id: "dedup_r1_b", name: "code.read" },
          ]);
          return;
        }
        if (round === 2) {
          // Edit ONLY fileA.ts
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "fileA.ts" }, id: "dedup_w2_a", name: "code.edit" },
          ]);
          return;
        }
        if (round === 3) {
          // Pure test command must NOT clear fileB.ts dedup entry
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { command: "pnpm test" },
              id: "dedup_t3",
              name: "code.run",
            },
          ]);
          return;
        }
        if (round === 4) {
          // Re-read both fileA.ts (invalidated -> fresh V2!) and fileB.ts (unchanged -> short-circuited!)
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "fileA.ts" }, id: "dedup_r4_a", name: "code.read" },
            { args: { path: "fileB.ts" }, id: "dedup_r4_b", name: "code.read" },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "Per-file dedup verified.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const ev of runtime.stream(makeInput("per_file_dedup"))) {
    assert.ok(ev.type);
  }

  // fileB.ts was only actually read from disk ONCE; fileA.ts was read twice (before & after edit)
  assert.deepEqual(executedReads, ["fileA.ts", "fileB.ts", "fileA.ts"]);

  const round5ToolResults = observedRequests[4]!.messages
    .filter((m) => m.role === "tool")
    .flatMap((m) => m.content)
    .filter((b) => b.type === "tool_result");
  const byId = new Map(round5ToolResults.map((b) => [b.toolCallId, b.content]));
  assert.equal(byId.get("dedup_r1_a"), "FILE_A_CONTENT_V1");
  assert.equal(byId.get("dedup_r1_b"), "FILE_B_CONTENT_UNCHANGED");
  assert.equal(byId.get("dedup_r4_a"), "FILE_A_CONTENT_V2");
  assert.equal(
    byId.get("dedup_r4_b"),
    "[Already in recent context from round 1 — unchanged since last read; do not re-read unchanged files, proceed with edits or verification.]",
  );
  state.close();
});

test("file edits reset non-code.read repeat guards (code.grep / git.status) while keeping untouched code.read deduped, and multi-file patch clears globally", async () => {
  const { founderState, state, taskEvents } =
    createTestStore("edit_resets_grep");
  const executedReads: string[] = [];
  let fileBVersion = 1;

  const readTool = makeSimpleTool("code.read", "read", async (args) => {
    const path = String(args["path"] ?? "");
    executedReads.push(path);
    return {
      classification: "internal",
      content: `${path}:v${path === "fileB.ts" ? fileBVersion : 1}`,
      status: "success",
    };
  });
  const grepTool = makeSimpleTool("code.grep", "read", async (args) => ({
    classification: "internal",
    content: `grep:${String(args["query"] ?? "")}`,
    status: "success",
  }));
  const gitStatusTool = makeSimpleTool("git.status", "read", async () => ({
    classification: "internal",
    content: "M fileA.ts",
    status: "success",
  }));
  const editTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: "Edit file or apply multi-file patch",
      inputSchema: {
        additionalProperties: false,
        properties: {
          patch: { type: "string" },
          path: { type: "string" },
        },
        type: "object",
      },
      name: "code.edit",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    isEligible: () => true,
    label: "Editing…",
    maxResultBytes: 16_384,
    name: "code.edit",
    async execute(args) {
      if (typeof args["patch"] === "string" && args["patch"].trim()) {
        fileBVersion += 1;
        return {
          classification: "internal",
          content: "Applied multi-file patch",
          status: "success",
        };
      }
      return {
        classification: "internal",
        content: `Edited ${String(args["path"] ?? "")}`,
        status: "success",
      };
    },
  };

  const runStore = new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1);
  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: true },
    enabled: true,
    limits: {
      ...DEFAULT_CHAT_LOOP_LIMITS_V1,
      maxModelRounds: 16,
      maxToolCalls: 30,
    },
    monotonicNowMs: () => Date.now(),
    registry: createRegistry([readTool, grepTool, gitStatusTool, editTool]),
    runStore,
  };

  const observedRequests: ModelRequest[] = [];
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        observedRequests.push(request);
        const round = observedRequests.length;
        if (round === 1) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "fileB.ts" }, id: "eg_r1_b", name: "code.read" },
            { args: { query: "TODO" }, id: "eg_g1", name: "code.grep" },
            { args: {}, id: "eg_s1", name: "git.status" },
          ]);
          return;
        }
        // Rounds 2-5: alternate editing fileA.ts and running the same grep + git.status.
        // Because fileA.ts was edited between each grep/status, neither must trip the
        // repeatCount >= 3/4 loop guard!
        if (round === 2 || round === 3 || round === 4 || round === 5) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { path: "fileA.ts" },
              id: `eg_e${round}`,
              name: "code.edit",
            },
            { args: { query: "TODO" }, id: `eg_g${round}`, name: "code.grep" },
            { args: {}, id: `eg_s${round}`, name: "git.status" },
          ]);
          return;
        }
        if (round === 6) {
          // Untouched fileB.ts must STILL be short-circuited after all those fileA.ts edits!
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "fileB.ts" }, id: "eg_r6_b", name: "code.read" },
          ]);
          return;
        }
        if (round === 7) {
          // Multi-file patch alongside a path arg must clear recentReadCalls globally!
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: {
                patch: "*** Update File: fileB.ts\n+updated",
                path: "fileA.ts",
              },
              id: "eg_patch7",
              name: "code.edit",
            },
          ]);
          return;
        }
        if (round === 8) {
          // Now fileB.ts must be re-read fresh (v2) from disk!
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "fileB.ts" }, id: "eg_r8_b", name: "code.read" },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "All invalidations clean.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const ev of runtime.stream(makeInput("edit_resets_grep"))) {
    assert.ok(ev.type);
  }

  const finalResults = observedRequests
    .at(-1)!
    .messages.filter((m) => m.role === "tool")
    .flatMap((m) => m.content)
    .filter((b) => b.type === "tool_result");
  const byId = new Map(finalResults.map((b) => [b.toolCallId, b.content]));

  // All 5 grep and git.status calls stay clean (no loop-guard note or short-circuit).
  for (const r of [1, 2, 3, 4, 5]) {
    assert.equal(byId.get(`eg_g${r}`), "grep:TODO");
    assert.equal(byId.get(`eg_s${r}`), "M fileA.ts");
  }
  // Round 6 fileB.ts was still deduped (unchanged since round 1).
  assert.equal(
    byId.get("eg_r6_b"),
    "[Already in recent context from round 1 — unchanged since last read; do not re-read unchanged files, proceed with edits or verification.]",
  );
  // Round 8 fileB.ts was freshly re-read after the multi-file patch cleared globally.
  assert.equal(byId.get("eg_r8_b"), "fileB.ts:v2");
  assert.deepEqual(executedReads, ["fileB.ts", "fileB.ts"]);
  state.close();
});

test("mixed read+write batches execute consecutive reads concurrently, keep writes sequential, and preserve canonical result order", async () => {
  const { founderState, state, taskEvents } = createTestStore("mixed_batch");
  const timeline: string[] = [];
  let activeReads = 0;
  let maxConcurrentReads = 0;
  let activeWrites = 0;
  let maxConcurrentWrites = 0;
  let fileAState = "v1";

  const delay = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  const readTool = makeSimpleTool("code.read", "read", async (args) => {
    const path = String(args["path"] ?? "");
    timeline.push(`start:read:${path}`);
    activeReads += 1;
    maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
    await delay(30);
    activeReads -= 1;
    timeline.push(`end:read:${path}`);
    return {
      classification: "internal",
      content: path === "a.ts" ? `a:${fileAState}` : `${path}:body`,
      status: "success",
    };
  });
  const editTool = makeSimpleTool("code.edit", "write", async (args) => {
    const path = String(args["path"] ?? "");
    timeline.push(`start:write:${path}`);
    activeWrites += 1;
    maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
    assert.equal(activeReads, 0, "write tool must not overlap with read calls");
    await delay(20);
    if (path === "a.ts") fileAState = "v2";
    activeWrites -= 1;
    timeline.push(`end:write:${path}`);
    return {
      classification: "internal",
      content: `edited:${path}`,
      status: "success",
    };
  });

  const runStore = new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1);
  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: true },
    enabled: true,
    limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => Date.now(),
    registry: createRegistry([readTool, editTool]),
    runStore,
  };

  const observedRequests: ModelRequest[] = [];
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        observedRequests.push(request);
        if (observedRequests.length === 1) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            { args: { path: "a.ts" }, id: "mb_1", name: "code.read" },
            { args: { path: "b.ts" }, id: "mb_2", name: "code.read" },
            { args: { path: "a.ts" }, id: "mb_3", name: "code.edit" },
            { args: { path: "a.ts" }, id: "mb_4", name: "code.read" },
            { args: { path: "c.ts" }, id: "mb_5", name: "code.read" },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "Mixed batch done.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const ev of runtime.stream(makeInput("mixed_batch"))) {
    assert.ok(ev.type);
  }

  // Consecutive reads overlapped concurrently while writes stayed strictly sequential.
  assert.equal(maxConcurrentReads, 2);
  assert.equal(maxConcurrentWrites, 1);
  const writeStartIdx = timeline.indexOf("start:write:a.ts");
  const writeEndIdx = timeline.indexOf("end:write:a.ts");
  assert.ok(timeline.indexOf("end:read:b.ts") < writeStartIdx);
  assert.ok(writeEndIdx < timeline.indexOf("start:read:c.ts"));

  // Canonical result order matches proposal order and post-edit read of a.ts sees v2.
  const toolResults = observedRequests[1]!.messages
    .filter((m) => m.role === "tool")
    .flatMap((m) => m.content)
    .filter((b) => b.type === "tool_result");
  assert.deepEqual(
    toolResults.map((b) => [b.toolCallId, b.content]),
    [
      ["mb_1", "a:v1"],
      ["mb_2", "b.ts:body"],
      ["mb_3", "edited:a.ts"],
      ["mb_4", "a:v2"],
      ["mb_5", "c.ts:body"],
    ],
  );
  state.close();
});

test("PDF p.2 acceptance histories replay cleanly through createCodingCompletionStopHookV1", async () => {
  const { founderState, state, taskEvents } = createTestStore(
    "pdf_p2_stop_hook_histories",
  );
  const runStore = new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1);

  const editTool = makeSimpleTool("code.edit", "write", async () => ({
    classification: "internal",
    content: "Wrote src/parser.ts",
    status: "success",
  }));
  const moveTool = makeSimpleTool("code.move", "write", async () => ({
    classification: "internal",
    content: "Moved src/old.ts -> src/new.ts",
    status: "success",
  }));
  const runTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: "Run shell command",
      inputSchema: {
        additionalProperties: false,
        properties: { command: { type: "string" } },
        required: ["command"],
        type: "object",
      },
      name: "code.run",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    isEligible: () => true,
    label: "Running command…",
    maxResultBytes: 16_384,
    name: "code.run",
    async execute(args) {
      const cmd = String(args["command"] ?? "");
      if (cmd === "pnpm test:fail" || cmd === "vitest run") {
        return {
          classification: "internal",
          content: "Exit code 1.\nTests 1 failed | 9 passed",
          status: "success",
        };
      }
      if (cmd === "vitest run src/parser.test.ts") {
        return {
          classification: "internal",
          content: "Exit code 0.\nTests 3 passed (3)",
          status: "success",
        };
      }
      if (cmd === "pnpm lint") {
        return {
          classification: "internal",
          content: "Exit code 0.\nLint clean",
          status: "success",
        };
      }
      if (cmd === "git status") {
        return {
          classification: "internal",
          content: "Exit code 0.\nM src/parser.ts",
          status: "success",
        };
      }
      return {
        classification: "internal",
        content: "Exit code 0.\nTests 10 passed (10)",
        status: "success",
      };
    },
  };
  const testTool = makeSimpleTool("code.test", "read", async () => ({
    classification: "internal",
    content: "The tests passed.\n$ pnpm test",
    status: "success",
  }));

  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: false },
    enabled: true,
    limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => Date.now(),
    registry: createRegistry([editTool, moveTool, runTool, testTool]),
    runStore,
  };

  async function recordHistory(
    suffix: string,
    prompt: string,
    toolRounds: readonly {
      readonly args: Record<string, unknown>;
      readonly name: string;
    }[],
  ): Promise<string> {
    let runId = "";
    let step = 0;
    const rt = new DesktopChatRuntime({
      chatLoopPolicy: policy,
      founderState,
      now: () => NOW,
      providerFabric: {
        async *stream(request) {
          step += 1;
          const next = toolRounds[step - 1];
          if (next) {
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              { args: next.args, id: `${suffix}_${step}`, name: next.name },
            ]);
            return;
          }
          for (const ev of finalTextEvents(request, "Done.")) {
            yield ev;
          }
        },
      },
      resolveModelRoute: () => routeFor(),
      taskEvents,
    });
    for await (const ev of rt.stream(makeInput(suffix, prompt), {
      onRunStarted: (id) => {
        runId = id;
      },
    })) {
      assert.ok(ev.type);
    }
    return runId;
  }

  const evalHook = async (prompt: string, runId: string) =>
    createCodingCompletionStopHookV1({
      getRunEvents: (id) => runStore.events(scope, id),
      prompt,
    })({
      classification: "internal",
      conversationId: `conv_${runId}`,
      finalText: "Done.",
      maxStopHookContinuations: 2,
      round: 4,
      runId,
      stopHookContinuations: 0,
      taskId: `task_${runId}`,
      toolCalls: 3,
      usage: { completionTokens: 20, promptTokens: 40, totalTokens: 60 },
    });

  // History 1: edit -> tests fail -> lint passes (both requested) -> MUST Continue
  const promptBoth = "Fix src/parser.ts and run tests and lint.";
  const h1RunId = await recordHistory("pdf_h1", promptBoth, [
    { args: { path: "src/parser.ts" }, name: "code.edit" },
    { args: { command: "vitest run" }, name: "code.run" },
    { args: { command: "pnpm lint" }, name: "code.run" },
  ]);
  const d1 = await evalHook(promptBoth, h1RunId);
  assert.equal(d1?.action, "continue");
  if (d1?.action === "continue") {
    assert.equal(d1.verificationStatus, "needs_verification");
    assert.match(d1.reason, /tests/i);
  }

  // History 2: edit -> only lint passes (both requested) -> MUST Continue
  const h2RunId = await recordHistory("pdf_h2", promptBoth, [
    { args: { path: "src/parser.ts" }, name: "code.edit" },
    { args: { command: "pnpm lint" }, name: "code.run" },
  ]);
  const d2 = await evalHook(promptBoth, h2RunId);
  assert.equal(d2?.action, "continue");
  if (d2?.action === "continue") {
    assert.equal(d2.verificationStatus, "needs_verification");
    assert.match(d2.reason, /tests/i);
  }

  // History 3: edit -> only `git status` succeeds (plain fix request) -> MUST Continue
  const plainPrompt = "Fix the off-by-one error in src/parser.ts.";
  const h3RunId = await recordHistory("pdf_h3", plainPrompt, [
    { args: { path: "src/parser.ts" }, name: "code.edit" },
    { args: { command: "git status" }, name: "code.run" },
  ]);
  const d3 = await evalHook(plainPrompt, h3RunId);
  assert.equal(d3?.action, "continue");
  if (d3?.action === "continue") {
    assert.equal(d3.verificationStatus, "needs_verification");
  }

  // History 4: rename via code.move -> unit tests pass -> MUST Allow
  const movePrompt = "Rename src/old.ts to src/new.ts and run unit tests.";
  const h4RunId = await recordHistory("pdf_h4", movePrompt, [
    { args: { from: "src/old.ts", to: "src/new.ts" }, name: "code.move" },
    { args: { query: "all" }, name: "code.test" },
  ]);
  const d4 = await evalHook(movePrompt, h4RunId);
  assert.deepEqual(d4, { action: "allow" });

  // Targeted pass cannot clear broader full failure
  const targetedPrompt = "Fix src/parser.ts and verify tests pass.";
  const h5RunId = await recordHistory("pdf_h5_targeted", targetedPrompt, [
    { args: { path: "src/parser.ts" }, name: "code.edit" },
    { args: { command: "vitest run" }, name: "code.run" },
    { args: { command: "vitest run src/parser.test.ts" }, name: "code.run" },
  ]);
  const d5 = await evalHook(targetedPrompt, h5RunId);
  assert.equal(d5?.action, "continue");

  // Fresh edit invalidates prior passes
  const h6RunId = await recordHistory("pdf_h6_stale", movePrompt, [
    { args: { from: "src/old.ts", to: "src/new.ts" }, name: "code.move" },
    { args: { query: "all" }, name: "code.test" },
    { args: { path: "src/new.ts" }, name: "code.edit" },
  ]);
  const d6 = await evalHook(movePrompt, h6RunId);
  assert.equal(d6?.action, "continue");

  state.close();
});

test("non-verification shell probe (git status) never clears failing-check loop counter and fresh-eyes handover preserves unresolved failure evidence", async () => {
  const { founderState, state, taskEvents } = createTestStore(
    "probe_preserves_loop_counter",
  );
  const seenHints: Array<{ round: number; text: string }> = [];
  const seenHandovers: string[] = [];
  let runRound = 0;

  const shellTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: "Run shell command",
      inputSchema: {
        additionalProperties: false,
        properties: { command: { type: "string" } },
        required: ["command"],
        type: "object",
      },
      name: "code.run",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    isEligible: () => true,
    label: "Running command…",
    maxResultBytes: 4_000,
    name: "code.run",
    async execute(args) {
      const cmd = String(args["command"] ?? "");
      if (cmd === "git status") {
        return {
          classification: "internal",
          content: "Exit code 0.\nM src/app.ts",
          status: "success",
        };
      }
      if (cmd === "pnpm lint") {
        return {
          classification: "internal",
          content: "Exit code 0.\nLint clean",
          status: "success",
        };
      }
      if (cmd === "vitest run src/app.test.ts") {
        return {
          classification: "internal",
          content: "Exit code 0.\nTests 1 passed (1)",
          status: "success",
        };
      }
      return {
        classification: "internal",
        content:
          "Exit code 1.\nAssertionError: expected 4 to equal 5\nTests 1 failed | 10 passed",
        status: "success",
      };
    },
  };
  const editTool = makeSimpleTool("code.edit", "write", async () => ({
    classification: "internal",
    content: "Edited src/app.ts",
    status: "success",
  }));

  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: false },
    enabled: true,
    limits: {
      ...DEFAULT_CHAT_LOOP_LIMITS_V1,
      maxModelRounds: 14,
      maxToolCalls: 25,
    },
    monotonicNowMs: () => Date.now(),
    registry: createRegistry([editTool, shellTool]),
    runStore: new ChatLoopRunStoreV1(state, {
      ...DEFAULT_CHAT_LOOP_LIMITS_V1,
      maxModelRounds: 14,
      maxToolCalls: 25,
    }),
  };

  // Rounds:
  // 1: edit + fail full vitest (failingChecks = 1)
  // 2: `git status` probe (MUST NOT clear failingChecks -> still 1!)
  // 3: fail full vitest (failingChecks = 2)
  // 4: `pnpm lint` passes (unrelated check MUST NOT clear failingChecks -> still 2!)
  // 5: fail full vitest (failingChecks = 3 -> triggers Stage 1 Loop check on round 6!)
  // 6: targeted `vitest run src/app.test.ts` passes (MUST NOT clear full failure -> still 3!)
  // 7: fail full vitest (failingChecks = 4)
  // 8: fail full vitest (failingChecks = 5 -> triggers Stage 2 Fresh-eyes handover on round 9!)
  // 9: final text
  const roundPlans: readonly {
    readonly args: Record<string, unknown>;
    readonly name: string;
  }[][] = [
    [
      { args: { path: "src/app.ts" }, name: "code.edit" },
      { args: { command: "vitest run" }, name: "code.run" },
    ],
    [{ args: { command: "git status" }, name: "code.run" }],
    [{ args: { command: "vitest run" }, name: "code.run" }],
    [{ args: { command: "pnpm lint" }, name: "code.run" }],
    [{ args: { command: "vitest run" }, name: "code.run" }],
    [{ args: { command: "vitest run src/app.test.ts" }, name: "code.run" }],
    [{ args: { command: "vitest run" }, name: "code.run" }],
    [{ args: { command: "vitest run" }, name: "code.run" }],
  ];

  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        runRound += 1;
        for (const msg of request.messages) {
          for (const block of msg.content) {
            if (block.type !== "text") continue;
            if (
              block.text.includes("Loop check:") ||
              block.text.includes("Fresh-eyes handover:")
            ) {
              seenHints.push({ round: runRound, text: block.text });
            }
            if (block.text.includes("Task handover (task-handover-v1")) {
              seenHandovers.push(block.text);
            }
          }
        }
        const plan = roundPlans[runRound - 1];
        if (plan) {
          yield startedEvent(request);
          yield toolCallCompletion(
            request,
            plan.map((item, idx) => ({
              args: item.args,
              id: `probe_loop_${runRound}_${idx}`,
              name: item.name,
            })),
          );
          return;
        }
        for (const ev of finalTextEvents(request, "Recovered.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: (_req, opts) => {
      const excluded = opts?.excludedRoutes ?? [];
      if (excluded.some((r) => r.model === "deepseek-chat")) {
        return routeFor("claude-sonnet-4", "anthropic");
      }
      return routeFor("deepseek-chat", "deepseek");
    },
    taskEvents,
  });

  const input = makeInput(
    "probe_loop",
    "Fix src/app.ts and run tests and lint.",
  );
  for await (const ev of runtime.stream({
    ...input,
    request: { ...input.request, modelRoute: "auto" },
  })) {
    assert.ok(ev.type);
  }

  assert.ok(
    seenHints.some((h) => h.round === 6 && h.text.includes("Loop check:")),
    `Expected Stage 1 Loop check on round 6 after git status & lint did not reset counter, saw: ${JSON.stringify(seenHints)}`,
  );
  assert.ok(
    seenHints.some(
      (h) => h.round === 9 && h.text.includes("Fresh-eyes handover:"),
    ),
    `Expected Stage 2 Fresh-eyes handover on round 9 after targeted pass did not reset counter, saw: ${JSON.stringify(seenHints)}`,
  );
  // Handover across fresh-eyes route switch MUST carry forward exact failure evidence & unresolved check requirements!
  assert.ok(seenHandovers.length > 0, "Expected task handover on route switch");
  const handoverText = seenHandovers.at(-1) ?? "";
  assert.match(handoverText, /\[tests \(full\) @ rev 1\]/u);
  assert.match(handoverText, /Unresolved required checks/u);
  assert.match(handoverText, /tests/u);
  state.close();
});

test("IR-414-16: pre-compaction read burst exceeding maxPromptTokens compacts read-only outputs while preserving edits verbatim and computeCodingRunProfileV1 measures coding efficiency", async () => {
  const { founderState, state, taskEvents } =
    createTestStore("p6_03_readburst");
  const largeFileBody =
    "export const line = 'payload_segment_value_';\n".repeat(150); // ~6.75k chars
  const editSentinel = "EDIT_SENTINEL_PRESERVED_VERBATIM";

  let actualReadCount = 0;
  const readTool = makeSimpleTool("code.read", "read", async (args) => {
    actualReadCount++;
    const path = String(args["path"] ?? "unknown.ts");
    return {
      classification: "internal",
      content: `// File: ${path}\n${largeFileBody}`,
      status: "success",
    };
  });
  const editTool = makeSimpleTool("code.edit", "write", async (args) => ({
    classification: "internal",
    content: `Updated ${String(args["path"] ?? "src/fix.ts")}: ${editSentinel}`,
    status: "success",
  }));
  const testTool = makeSimpleTool("code.test", "read", async () => ({
    classification: "internal",
    content: "Exit code 0.\nTests 12 passed (12)",
    status: "success",
  }));

  const burstLimits: ChatLoopLimitsV1 = {
    ...DEFAULT_CHAT_LOOP_LIMITS_V1,
    maxCompletionTokens: 8_000,
    maxModelRounds: 8,
    maxPromptTokens: 32_000,
    maxToolCalls: 40,
    maxToolCallsPerRound: 16,
    maxTotalTokens: 48_000,
  };
  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: true },
    enabled: true,
    limits: burstLimits,
    monotonicNowMs: () => nowTick,
    registry: createRegistry([readTool, editTool, testTool]),
    runStore: new ChatLoopRunStoreV1(state, burstLimits),
  };

  let nowTick = Date.parse("2026-12-16T11:00:00.000Z");
  const advanceClock = (ms: number) => {
    nowTick += ms;
    return new Date(nowTick);
  };

  const observedRequests: ModelRequest[] = [];
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => advanceClock(500),
    providerFabric: {
      async *stream(request) {
        observedRequests.push(request);
        const round = observedRequests.length;
        if (round === 1) {
          yield startedEvent(request);
          // Upfront read burst of 12 files + 1 duplicate read in round 1
          const calls = Array.from({ length: 12 }, (_, idx) => ({
            args: { path: `src/module_${idx}.ts` },
            id: `rb_1_${idx}`,
            name: "code.read",
          }));
          calls.push({
            args: { path: "src/module_0.ts" },
            id: "rb_1_dup",
            name: "code.read",
          });
          yield {
            ...(toolCallCompletion(request, calls) as Extract<
              ModelEvent,
              { type: "response.completed" }
            >),
            usage: {
              cacheReadTokens: 0,
              completionTokens: 80,
              promptTokens: 40,
              totalTokens: 120,
            },
          };
          return;
        }
        if (round === 2) {
          yield startedEvent(request);
          // Second read burst of 10 files + real edit
          const calls = Array.from({ length: 10 }, (_, idx) => ({
            args: { path: `src/extra_${idx}.ts` },
            id: `rb_2_${idx}`,
            name: "code.read",
          }));
          calls.push({
            args: { path: "src/fix.ts" },
            id: "edit_1",
            name: "code.edit",
          });
          yield {
            ...(toolCallCompletion(request, calls) as Extract<
              ModelEvent,
              { type: "response.completed" }
            >),
            usage: {
              cacheReadTokens: 600,
              completionTokens: 90,
              promptTokens: 40,
              totalTokens: 130,
            },
          };
          return;
        }
        if (round === 3) {
          // Verify compacted read-burst occurred AND edit output stayed verbatim!
          const serializedToolOutputs = request.messages
            .filter((msg) => msg.role === "tool")
            .flatMap((msg) =>
              msg.content
                .filter((b) => b.type === "tool_result")
                .map((b) => b.content),
            );
          assert.ok(
            serializedToolOutputs.some((text) =>
              text.includes("[Compacted read-burst output:"),
            ),
            "Expected read-only burst outputs to be deterministically compacted before overflowing maxPromptTokens",
          );
          assert.ok(
            serializedToolOutputs.some((text) => text.includes(editSentinel)),
            "Expected code.edit result to remain verbatim",
          );
          yield startedEvent(request);
          yield {
            ...(toolCallCompletion(request, [
              {
                args: { scope: "full" },
                id: "verify_1",
                name: "code.test",
              },
            ]) as Extract<ModelEvent, { type: "response.completed" }>),
            usage: {
              cacheReadTokens: 2_400,
              completionTokens: 40,
              promptTokens: 40,
              totalTokens: 80,
            },
          };
          return;
        }
        for (const ev of finalTextEvents(
          request,
          "Read burst compacted and verified cleanly.",
        )) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor("claude-sonnet-4", "anthropic"),
    taskEvents,
  });

  const input = makeInput(
    "p6_03_burst",
    "Read workspace files, update src/fix.ts, and run tests.",
  );
  const events: unknown[] = [];
  let completedRun = false;
  for await (const ev of runtime.stream(input)) {
    events.push(ev);
    if (ev.type === "chat.completed") {
      completedRun = true;
    }
  }
  assert.equal(
    completedRun,
    true,
    "Read burst run must complete without token_budget_exceeded",
  );

  // Verify ledger preserves full uncompacted payloads AND coding profile computes accurately
  const runId = policy.runStore.runIds(scope, input.request.conversationId)[0]!;
  const ledger = policy.runStore.events(scope, runId);
  assert.equal(ledger.at(-1)?.payload.kind, "run.completed");

  const profile = computeCodingRunProfileV1(ledger, {
    ...(runtime.lastRunUsage ? { usage: runtime.lastRunUsage } : {}),
  });
  assert.equal(profile.modelRoundTrips, 4);
  assert.equal(profile.duplicateFileReads, 1);
  assert.equal(actualReadCount, 22);
  assert.ok(profile.afterLastEditMs !== null);
  assert.ok(profile.afterFirstEditMs !== null);
  assert.equal(profile.toolCallCount, 25);
  // Duplicate read of src/module_0.ts is rejected by per-file read dedup (status=error)
  assert.equal(profile.retryCount, 1);
  assert.ok(
    profile.timeToFirstUsefulEditMs !== null &&
      profile.timeToFirstUsefulEditMs > 0,
  );
  assert.ok(profile.verificationOverheadMs > 0);
  assert.ok(profile.promptTokens > 0);
  assert.ok(profile.cachedPromptTokens >= 3_000);
  assert.ok(profile.cacheHitRatePct > 0);

  state.close();
});

test("computeCodingRunProfileV1 merges parallel monotonic spans, tracks stage categories, and redacts export identifiers", () => {
  const startMs = Date.parse("2026-12-20T10:00:00.000Z");
  const iso = (offsetMs: number) => new Date(startMs + offsetMs).toISOString();
  const baseEvent = (
    seq: number,
    offsetMs: number,
    payload: Record<string, unknown>,
  ) =>
    ({
      budget: {
        compactionCount: 0,
        maxPromptTokens: 100_000,
        maxRounds: 20,
        promptTokens: 1_000,
        round: 1,
        toolCalls: 0,
        totalTokens: 1_000,
      },
      classification: "internal",
      conversationId: "conv-profile",
      occurredAt: iso(offsetMs),
      payload,
      runId: "run-profile",
      schemaVersion: "chat-loop-event-v1",
      seq,
      taskId: "task-profile",
    }) as never;

  const events = [
    baseEvent(1, 0, { kind: "run.started" }),
    baseEvent(2, 2_000, {
      completion: {
        content: [
          {
            argumentsJson: '{"command":"npm test"}',
            id: "tc-test",
            name: "code.run",
            type: "tool_call",
          },
        ],
        finishReason: "tool_calls",
      },
      kind: "round.response_recorded",
      round: 1,
      usage: { cacheReadTokens: 0, completionTokens: 50, promptTokens: 500 },
    }),
    baseEvent(3, 2_500, {
      kind: "tool.started",
      round: 1,
      toolCallId: "tc-test",
      toolName: "code.run",
    }),
    baseEvent(4, 5_500, {
      durationMs: 3_000,
      kind: "tool.completed",
      result: {
        content: [
          {
            content: "Tests 4 passed",
            name: "code.run",
            status: "success",
            toolCallId: "tc-test",
            type: "tool_result",
          },
        ],
        status: "success",
      },
      round: 1,
      toolCallId: "tc-test",
      toolName: "code.run",
    }),
    baseEvent(5, 10_000, { kind: "run.completed" }),
  ];

  const secretToken = ["sk", "live", "0123456789abcdef0123456789"].join("_");
  const profile = computeCodingRunProfileV1(events, {
    acceptedAtMs: startMs + 11_000,
    extraSpans: [
      { category: "shell", endMs: startMs + 20_000, startMs: startMs + 10_000 },
      { category: "shell", endMs: startMs + 20_000, startMs: startMs + 10_000 },
      {
        category: "review",
        endMs: startMs + 12_000,
        startMs: startMs + 10_000,
      },
    ],
    identifiers: {
      approvalId: "approval-42",
      attemptId: "/Users/owner/private/repo/file.ts",
      childId: "child-ok",
      revisionId: "x".repeat(200),
      routeId: secretToken,
      taskId: "task-1",
    },
    startedAtMs: startMs,
  });

  // Two parallel 10s shell spans merge to 10s wall-clock critical path and 20s cumulative work.
  assert.equal(profile.stages.byCategoryMs.shell, 10_000);
  assert.equal(profile.stages.byCategoryMs.provider_wait, 2_000);
  assert.equal(profile.stages.byCategoryMs.tool_queue, 500);
  assert.equal(profile.stages.byCategoryMs.verification, 3_000);
  assert.equal(profile.stages.byCategoryMs.review, 2_000);
  assert.equal(profile.stages.criticalPathMs, 15_500);
  assert.equal(profile.stages.cumulativeWorkMs, 27_500);
  assert.equal(profile.stages.firstGreenVerificationMs, 5_500);
  assert.equal(profile.stages.acceptedResultMs, 11_000);

  const redacted = redactCodingRunProfileForExportV1(profile);
  assert.equal(redacted.identifiers?.taskId, "task-1");
  assert.equal(redacted.identifiers?.approvalId, "approval-42");
  assert.equal(redacted.identifiers?.childId, "child-ok");
  assert.equal(redacted.identifiers?.attemptId, undefined);
  assert.equal(redacted.identifiers?.routeId, undefined);
  assert.equal(redacted.identifiers?.revisionId, undefined);
});

test("read-only inspections deduplicate inside one workspace revision and reset after an edit", async () => {
  const { founderState, state, taskEvents } = createTestStore(
    "readonly_dedup_revision",
  );
  const largeFileContent = Array.from(
    { length: 24 },
    (_, i) =>
      `export const line${i} = ${i}; // unchanged workspace source line`,
  ).join("\n");
  const seenToolResults: {
    readonly round: number;
    readonly content: string;
  }[] = [];
  let runRound = 0;

  const readTool = makeSimpleTool("code.grep", "read", async () => ({
    classification: "internal",
    content: largeFileContent,
    status: "success",
  }));
  const editTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: "Replace text in file",
      inputSchema: {
        additionalProperties: false,
        properties: {
          new_string: { type: "string" },
          old_string: { type: "string" },
          path: { type: "string" },
        },
        required: ["path", "old_string", "new_string"],
        type: "object",
      },
      name: "code.replace",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    isEligible: () => true,
    label: "Replacing code…",
    maxResultBytes: 4_000,
    name: "code.replace",
    async execute() {
      return {
        classification: "internal",
        content: "Updated src/sample.ts",
        status: "success",
      };
    },
  };
  const runStore = new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1);
  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: false },
    enabled: true,
    limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => Date.now(),
    registry: createRegistry([readTool, editTool]),
    runStore,
  };

  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        runRound += 1;
        for (const msg of request.messages) {
          for (const block of msg.content) {
            if (block.type === "tool_result" && block.name === "code.grep") {
              seenToolResults.push({ round: runRound, content: block.content });
            }
          }
        }
        yield startedEvent(request);
        if (runRound === 1) {
          yield toolCallCompletion(request, [
            { args: { query: "line0" }, id: "rd_1", name: "code.grep" },
          ]);
          return;
        }
        if (runRound === 2) {
          yield toolCallCompletion(request, [
            { args: { query: "line0" }, id: "rd_2", name: "code.grep" },
          ]);
          return;
        }
        if (runRound === 3) {
          yield toolCallCompletion(request, [
            {
              args: {
                new_string: "export const line0 = 99;",
                old_string: "export const line0 = 0;",
                path: "src/sample.ts",
              },
              id: "ed_3",
              name: "code.replace",
            },
          ]);
          return;
        }
        if (runRound === 4) {
          yield toolCallCompletion(request, [
            { args: { query: "line0" }, id: "rd_4", name: "code.grep" },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "Done inspecting.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const ev of runtime.stream(makeInput("readonly_dedup_revision"))) {
    assert.ok(ev.type);
  }
  const round3Reads = seenToolResults.filter((r) => r.round === 3);
  assert.ok(
    round3Reads.some((r) =>
      r.content.includes("Inspection unchanged since round 1"),
    ),
    `Expected second unchanged code.grep to be deduplicated in round 3, saw: ${JSON.stringify(round3Reads.map((r) => r.content.slice(0, 80)))}`,
  );
  const round5Reads = seenToolResults.filter((r) => r.round === 5);
  assert.ok(
    round5Reads.at(-1)?.content.includes("export const line0 = 0;"),
    "Expected post-edit code.grep not to be deduplicated against pre-edit read",
  );
  assert.equal(
    round5Reads.at(-1)?.content.includes("Inspection unchanged since round 1"),
    false,
  );
  state.close();
});

test("repeated identical failing assertion triggers hypothesis switch then bounded repair limit and resets on pass", async () => {
  const { founderState, state, taskEvents } = createTestStore(
    "hypothesis_switch_e2e",
  );
  const seenHints: string[] = [];
  let runRound = 0;

  const testTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: "Run test command",
      inputSchema: {
        additionalProperties: false,
        properties: { command: { type: "string" } },
        required: ["command"],
        type: "object",
      },
      name: "code.run",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    isEligible: () => true,
    label: "Running command…",
    maxResultBytes: 4_000,
    name: "code.run",
    async execute() {
      return {
        classification: "internal",
        content:
          runRound <= 4
            ? `Exit code 1.\nAssertionError: expected 80 to equal 72 (${runRound * 17}ms)`
            : "Exit code 0.\nTests 5 passed in 12ms.",
        status: "success",
      };
    },
  };
  const runStore = new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1);
  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: false },
    enabled: true,
    limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
    monotonicNowMs: () => Date.now(),
    registry: createRegistry([testTool]),
    runStore,
  };

  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        runRound += 1;
        for (const msg of request.messages) {
          for (const block of msg.content) {
            if (
              block.type === "text" &&
              (block.text.includes("Hypothesis switch:") ||
                block.text.includes("Bounded repair limit reached"))
            ) {
              seenHints.push(block.text);
            }
          }
        }
        if (runRound <= 5) {
          yield startedEvent(request);
          yield toolCallCompletion(request, [
            {
              args: { command: "pnpm test" },
              id: `chk_${runRound}`,
              name: "code.run",
            },
          ]);
          return;
        }
        for (const ev of finalTextEvents(request, "Verification passed.")) {
          yield ev;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const ev of runtime.stream(makeInput("hypothesis_switch_e2e"))) {
    assert.ok(ev.type);
  }
  assert.ok(
    seenHints.some(
      (h) =>
        h.includes("Hypothesis switch:") &&
        h.includes("AssertionError: expected 80 to equal 72"),
    ),
    `Expected hypothesis switch hint after 2 identical failing assertions, saw: ${JSON.stringify(seenHints)}`,
  );
  assert.ok(
    seenHints.some(
      (h) =>
        h.includes("Bounded repair limit reached") &&
        h.includes("AssertionError: expected 80 to equal 72"),
    ),
    `Expected bounded repair guidance after 4 identical failing assertions, saw: ${JSON.stringify(seenHints)}`,
  );
  state.close();
});
