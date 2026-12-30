import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CHAT_RUN_V1_CONTRACT_VERSION,
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  TASK_EVENT_V2_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ChatRunArtifactLocatorV1,
  type DataClassification,
  type ModelEvent,
  type ModelRequest,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

import {
  ChatLoopRunStoreV1,
  DesktopChatRuntime,
  type ChatLoopPolicyV1,
  type TrustedChatToolResultV1,
  type TrustedChatToolV1,
} from "./index.js";

/*
 * M3 acceptance: web research, a repository review and a document request
 * are all ordinary tool calls in the same bounded loop; nothing dispatches
 * them by keyword.
 */

const scope = {
  tenantId: "tenant_loop",
  userId: "user_loop",
  workspaceId: "workspace_loop",
};
const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-10-22T12:00:00.000Z",
  capabilities: ["chat.stream", "memory.read", "memory.write"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_loop",
  expiresAt: "2099-10-22T12:00:00.000Z",
  processInstanceId: "process_loop",
  scope,
  sessionId: "session_loop",
  transport: "electron-ipc",
};
const NOW = "2026-10-22T12:00:00.000Z";
const ALL: readonly DataClassification[] = [
  "public",
  "internal",
  "confidential",
  "restricted",
];

function stubTool(
  name: string,
  result: (args: Record<string, unknown>) => TrustedChatToolResultV1,
  calls: string[],
): TrustedChatToolV1 {
  return {
    applicableClassifications: ALL,
    cancellation: "abort_signal",
    definition: {
      description: `Stub ${name}.`,
      inputSchema: {
        additionalProperties: false,
        properties: { query: { maxLength: 200, minLength: 1, type: "string" } },
        required: ["query"],
        type: "object",
      },
      name,
    },
    deriveResultClassification: (record) => record.classification ?? "internal",
    effectClass: "read",
    isEligible: () => true,
    label: `Running ${name}…`,
    maxResultBytes: 16_384,
    name,
    async execute(argumentsValue) {
      calls.push(name);
      return result(argumentsValue as Record<string, unknown>);
    },
  };
}

function events(
  request: ModelRequest,
  round: number,
  tool: string,
): ModelEvent[] {
  const started: ModelEvent = {
    model: request.model,
    occurredAt: NOW,
    provider: "stub",
    requestId: request.id,
    type: "response.started",
  };
  if (round === 1) {
    return [
      started,
      {
        content: [
          {
            argumentsJson: JSON.stringify({ query: "the request" }),
            id: `call_${tool.replace(".", "_")}`,
            name: tool,
            type: "tool_call",
          },
        ],
        finishReason: "tool_call",
        model: request.model,
        occurredAt: NOW,
        provider: "stub",
        requestId: request.id,
        type: "response.completed",
        usage: { completionTokens: 2, promptTokens: 10, totalTokens: 12 },
      },
    ];
  }
  const answer = `Done with ${tool}.`;
  return [
    started,
    {
      delta: { text: answer, type: "text" },
      index: 0,
      requestId: request.id,
      type: "response.delta",
    },
    {
      content: [{ text: answer, type: "text" }],
      finishReason: "stop",
      model: request.model,
      occurredAt: NOW,
      provider: "stub",
      requestId: request.id,
      type: "response.completed",
      usage: { completionTokens: 2, promptTokens: 10, totalTokens: 12 },
    },
  ];
}

async function parentRun(
  repository: FounderStateRepository,
  taskEvents: TransactionalTaskEventStoreV2,
  suffix: string,
  prompt: string,
) {
  const conversationId = `conversation_${suffix}`;
  const ids = {
    attemptId: `attempt_${suffix}`,
    requestId: `request_${suffix}`,
    runId: `run_${suffix}`,
    taskId: `task_${suffix}`,
  };
  const conversation = repository.loadConversation(conversationId);
  const userEvent = conversation.addMessage(scope, conversationId, {
    content: prompt,
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "user",
  });
  repository.transaction((transaction) => {
    repository.saveConversationWithClassificationAttestationsInTransaction(
      transaction,
      conversation,
      conversationId,
      [userEvent.id],
    );
    repository.appendChatRunInTransaction(transaction, {
      attempts: [
        {
          artifactLocators: [],
          attemptId: ids.attemptId,
          checkpointSequence: 0,
          createdAt: NOW,
          leaseStatus: "not_started",
          partialText: "",
          partialTextTruncated: false,
          requestId: ids.requestId,
          sourceLocators: [],
          status: "prepared",
          streamId: `stream_${suffix}`,
          taskId: ids.taskId,
          updatedAt: NOW,
        },
      ],
      contractVersion: CHAT_RUN_V1_CONTRACT_VERSION,
      conversationId,
      createdAt: NOW,
      request: {
        inputClassification: "internal",
        modelRoute: "stub-model",
        promptDigest: createHash("sha256").update(prompt).digest("hex"),
      },
      revision: 1,
      runId: ids.runId,
      scope,
      status: "active",
      updatedAt: NOW,
      userEventDigest: userEvent.eventHash,
      userEventId: userEvent.id,
    });
  });
  await taskEvents.append(session, {
    contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
    idempotencyKey: `${ids.attemptId}.created`,
    occurredAt: NOW,
    payload: {
      descriptor: { family: "chat_assistant", name: prompt },
      kind: "task.created",
      requestFingerprint: createHash("sha256").update(ids.runId).digest("hex"),
    },
    taskId: ids.taskId,
    type: "task.created",
  });
  return {
    input: {
      idempotencyKey: ids.attemptId,
      inputClassification: "internal" as const,
      request: {
        contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
        conversationId,
        modelRoute: "stub-model",
        prompt,
      },
      session,
      taskId: ids.taskId,
    },
    parentExecution: {
      attemptId: ids.attemptId,
      requestId: ids.requestId,
      runId: ids.runId,
      userEventId: userEvent.id,
    },
  };
}

test("web research, a repository review and a document request share one loop", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-one-loop-"));
  const key = randomBytes(32);
  const state = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "loop-key" }) },
    profileId: "founder-alpha",
  });
  const repository = new FounderStateRepository(state, scope);
  const taskEvents = new TransactionalTaskEventStoreV2(state);
  const calls: string[] = [];
  const artifact: ChatRunArtifactLocatorV1 = {
    artifactId: "artifact_one_loop",
    contentHash: "f".repeat(64),
    taskId: "task_document",
    versionId: "version_one_loop",
  };
  const tools = [
    stubTool(
      "web.search",
      () => ({ classification: "public", content: "PUBLIC RESULT" }),
      calls,
    ),
    stubTool(
      "code.read",
      () => ({
        classification: "confidential",
        content: "export const ok = true;",
      }),
      calls,
    ),
    stubTool(
      "documents.create",
      () => ({ artifactLocators: [artifact], content: "Created the brief." }),
      calls,
    ),
  ];
  const runStore = new ChatLoopRunStoreV1(state);
  const policy: ChatLoopPolicyV1 = {
    configuration: { parallelToolCalls: false },
    enabled: true,
    limits: runStore.limits,
    monotonicNowMs: () => Date.now(),
    registry: {
      entries: () => tools,
      get: (_context, name) => tools.find((tool) => tool.name === name),
    },
    runStore,
  };

  for (const [suffix, tool, prompt] of [
    ["web", "web.search", "What is new in the Teyrin release?"],
    ["code", "code.read", "Check my repository for bugs"],
    ["document", "documents.create", "Write me a project brief"],
  ] as const) {
    const parent = await parentRun(repository, taskEvents, suffix, prompt);
    let round = 0;
    const runtime = new DesktopChatRuntime({
      chatLoopPolicy: policy,
      founderState: repository,
      now: () => new Date(NOW),
      parentExecution: parent.parentExecution,
      providerFabric: {
        async *stream(request) {
          round += 1;
          // The same tools are offered whatever the prompt says.
          assert.deepEqual(
            request.tools?.map((definition) => definition.name),
            ["web.search", "code.read", "documents.create"],
          );
          yield* events(request, round, tool);
        },
      },
      resolveModelRoute: () => ({
        identityDigest: "e".repeat(64),
        model: "stub-model",
        profileId: "stub-profile",
        provider: "stub",
        reason: "Stub route.",
      }),
      taskEvents,
    });
    for await (const event of runtime.stream(parent.input)) void event;
    const run = repository.loadChatRun(parent.parentExecution.runId);
    assert.equal(run?.status, "completed", suffix);
    assert.equal(
      run?.attempts.at(-1)?.partialText,
      `Done with ${tool}.`,
      suffix,
    );
    assert.deepEqual(
      run?.attempts.at(-1)?.artifactLocators,
      tool === "documents.create" ? [artifact] : [],
      suffix,
    );
  }
  assert.deepEqual(calls, ["web.search", "code.read", "documents.create"]);
  state.close();
});

test("an attached image asks for a model that can see it, at an image's token cost", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-one-loop-image-"));
  const key = randomBytes(32);
  const state = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "loop-key" }) },
    profileId: "founder-alpha",
  });
  const repository = new FounderStateRepository(state, scope);
  const taskEvents = new TransactionalTaskEventStoreV2(state);
  const runStore = new ChatLoopRunStoreV1(state);
  const parent = await parentRun(
    repository,
    taskEvents,
    "image",
    "What does this photo show?",
  );
  const dataUrl = `data:image/png;base64,${"A".repeat(600_000)}`;
  const requirements: unknown[] = [];
  let sentImage = false;
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: {
      configuration: { parallelToolCalls: false },
      enabled: true,
      limits: runStore.limits,
      monotonicNowMs: () => Date.now(),
      registry: { entries: () => [], get: () => undefined },
      runStore,
    },
    founderState: repository,
    initialContext: [
      {
        classification: "confidential",
        message: {
          content: [
            { text: "An image the person attached: photo.png", type: "text" },
            { mediaType: "image/png", type: "image", url: dataUrl },
          ],
          id: "context_image",
          role: "user",
          sourceTrust: "external",
        },
      },
    ],
    now: () => new Date(NOW),
    parentExecution: parent.parentExecution,
    providerFabric: {
      async *stream(request) {
        sentImage = request.messages.some((message) =>
          message.content.some(
            (block) => block.type === "image" && block.url === dataUrl,
          ),
        );
        yield* events(request, 2, "vision");
      },
    },
    resolveModelRoute: (needed) => {
      requirements.push(needed);
      return {
        identityDigest: "e".repeat(64),
        model: "stub-model",
        profileId: "stub-profile",
        provider: "stub",
        reason: "Stub route.",
      };
    },
    taskEvents,
  });
  for await (const event of runtime.stream(parent.input)) void event;
  assert.equal(
    repository.loadChatRun(parent.parentExecution.runId)?.status,
    "completed",
  );
  assert.ok(sentImage, "the image block reaches the provider");
  const first = requirements[0] as {
    minContextTokens: number;
    vision?: boolean;
  };
  assert.equal(first.vision, true);
  assert.ok(
    first.minContextTokens < 5_000,
    `an image costs a fixed estimate, not its encoding (${first.minContextTokens})`,
  );
  state.close();
});

async function routedRun(
  suffix: string,
  failFirst: (request: ModelRequest) => AsyncGenerator<ModelEvent>,
  modelRoute = "stub-model",
  hasBackup = true,
) {
  const directory = mkdtempSync(join(tmpdir(), `teyrin-fallback-${suffix}-`));
  const key = randomBytes(32);
  const state = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "loop-key" }) },
    profileId: "founder-alpha",
  });
  const repository = new FounderStateRepository(state, scope);
  const taskEvents = new TransactionalTaskEventStoreV2(state);
  const runStore = new ChatLoopRunStoreV1(state);
  const parent = await parentRun(repository, taskEvents, suffix, "Hello?");
  const exclusions: unknown[] = [];
  const models: string[] = [];
  const route = (model: string) => ({
    identityDigest: createHash("sha256").update(model).digest("hex"),
    model,
    profileId: `${model}-profile`,
    provider: model === "fast-model" ? "openrouter" : "deepseek",
    reason: `${model} chosen.`,
  });
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: {
      configuration: { parallelToolCalls: false },
      enabled: true,
      limits: runStore.limits,
      monotonicNowMs: () => Date.now(),
      registry: { entries: () => [], get: () => undefined },
      runStore,
    },
    founderState: repository,
    now: () => new Date(NOW),
    parentExecution: parent.parentExecution,
    providerFabric: {
      async *stream(request) {
        models.push(request.model);
        if (request.model === "fast-model") {
          yield* failFirst(request);
          return;
        }
        yield* events(request, 2, "fallback");
      },
    },
    resolveModelRoute: (_requirements, options) => {
      exclusions.push(options?.excludedRoutes ?? []);
      if (!options?.excludedRoutes.length) return route("fast-model");
      if (!hasBackup) throw new TypeError("No other model is available.");
      return route("backup-model");
    },
    taskEvents,
  });
  const streamed: { type: string; route?: { model: string } }[] = [];
  let failure: unknown;
  try {
    for await (const event of runtime.stream({
      ...parent.input,
      request: { ...parent.input.request, modelRoute },
    }))
      streamed.push(event as never);
  } catch (error) {
    failure = error;
  }
  const run = repository.loadChatRun(parent.parentExecution.runId);
  const ledger = runStore
    .runIds(scope, `conversation_${suffix}`)
    .flatMap((runId) => runStore.events(scope, runId))
    .map((event) => event.type);
  state.close();
  return { exclusions, failure, ledger, models, run, streamed };
}

async function* emptyReply(request: ModelRequest): AsyncGenerator<ModelEvent> {
  yield {
    model: request.model,
    occurredAt: NOW,
    provider: "stub",
    requestId: request.id,
    type: "response.started",
  };
  yield {
    model: request.model,
    occurredAt: NOW,
    provider: "stub",
    requestId: request.id,
    type: "response.completed",
    content: [{ type: "text", text: " " }],
    finishReason: "stop",
    usage: { completionTokens: 1, promptTokens: 4, totalTokens: 5 },
  };
}

for (const modelRoute of ["auto", "auto:economy", "auto:maximum"]) {
  test(`${modelRoute} switches routes after an empty terminal reply`, async () => {
    const result = await routedRun(
      `empty_${modelRoute.replace(":", "_")}`,
      emptyReply,
      modelRoute,
    );
    assert.equal(result.failure, undefined);
    assert.deepEqual(result.models, ["fast-model", "backup-model"]);
    assert.equal(result.run?.status, "completed");
  });
}

test("Auto asks its only model once more, with lighter thinking, after an empty reply", async () => {
  const efforts: (string | undefined)[] = [];
  const answered = await routedRun(
    "emptyonly",
    async function* (request) {
      efforts.push(request.reasoningEffort);
      if (efforts.length === 1) yield* emptyReply(request);
      else yield* events(request, 2, "second time");
    },
    "auto:economy",
    false,
  );
  assert.equal(answered.failure, undefined);
  assert.equal(answered.run?.status, "completed");
  assert.deepEqual(efforts, [undefined, "low"]);

  const never = await routedRun("emptynever", emptyReply, "auto", false);
  assert.deepEqual(never.models, ["fast-model", "fast-model"]);
  assert.match(String(never.failure), /without a final response/u);
});

test("a rate-limited route falls back to the next one, and the stream says which answered", async () => {
  const result = await routedRun("ratelimit", async function* () {
    yield* [];
    throw Object.assign(new Error("Too many requests"), { status: 429 });
  });
  assert.equal(result.failure, undefined);
  assert.equal(result.run?.status, "completed");
  assert.deepEqual(result.models, ["fast-model", "backup-model"]);
  assert.deepEqual(result.exclusions, [
    [],
    [{ model: "fast-model", provider: "openrouter" }],
  ]);
  assert.deepEqual(
    result.streamed
      .filter((event) => event.type === "chat.routed")
      .map((event) => event.route?.model),
    ["fast-model", "backup-model"],
  );
  assert.equal(
    result.streamed.filter((event) => event.type === "chat.started").length,
    1,
  );
  assert.deepEqual(result.ledger.slice(1, 4), [
    "round.dispatch_intent",
    "round.dispatch_failed",
    "round.dispatch_intent",
  ]);
});

test("Auto leaves a provider with exhausted credits whether the adapter throws or emits a failure", async () => {
  const http = await routedRun(
    "credits-http",
    async function* () {
      yield* [];
      throw Object.assign(new Error("Payment required"), { status: 402 });
    },
    "auto",
  );
  const stream = await routedRun(
    "credits-event",
    async function* (request) {
      yield {
        type: "response.failed",
        requestId: request.id,
        occurredAt: NOW,
        error: {
          code: "rate_limited",
          message: "Provider credits or payment limit reached.",
          retryable: false,
        },
      };
    },
    "auto",
  );
  for (const result of [http, stream]) {
    assert.equal(result.failure, undefined);
    assert.equal(result.run?.status, "completed");
    assert.deepEqual(result.models, ["fast-model", "backup-model"]);
  }
});

test("no fallback once text has streamed, or for a refusal that another route would repeat", async () => {
  const afterText = await routedRun("aftertext", async function* (request) {
    yield {
      model: request.model,
      occurredAt: NOW,
      provider: "stub",
      requestId: request.id,
      type: "response.started",
    };
    yield {
      delta: { text: "Partial", type: "text" },
      index: 0,
      requestId: request.id,
      type: "response.delta",
    };
    throw Object.assign(new Error("Upstream reset"), { status: 503 });
  });
  assert.notEqual(afterText.failure, undefined);
  assert.deepEqual(afterText.models, ["fast-model"]);

  const refused = await routedRun("refused", async function* () {
    yield* [];
    throw Object.assign(new Error("Bad request"), { status: 400 });
  });
  assert.notEqual(refused.failure, undefined);
  assert.deepEqual(refused.models, ["fast-model"]);
});

test("a simple web question streams its first tokens within 3 seconds on a fast model", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-latency-"));
  const key = randomBytes(32);
  const state = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "loop-key" }) },
    profileId: "founder-alpha",
  });
  const repository = new FounderStateRepository(state, scope);
  const taskEvents = new TransactionalTaskEventStoreV2(state);
  const runStore = new ChatLoopRunStoreV1(state);
  const parent = await parentRun(
    repository,
    taskEvents,
    "latency",
    "Who won the race today?",
  );
  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  const searches: { end: number; start: number }[] = [];
  const search: TrustedChatToolV1 = {
    ...stubTool(
      "web.search",
      () => ({ classification: "public", content: "Result" }),
      [],
    ),
    async execute() {
      const start = Date.now();
      await sleep(1_000);
      searches.push({ end: Date.now(), start });
      return {
        classification: "public",
        content: "Result: the race was won by A.",
      };
    },
  };
  let round = 0;
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: {
      configuration: { parallelToolCalls: true },
      enabled: true,
      limits: runStore.limits,
      monotonicNowMs: () => Date.now(),
      registry: {
        entries: () => [search],
        get: (_context, name) => (name === search.name ? search : undefined),
      },
      runStore,
    },
    founderState: repository,
    now: () => new Date(NOW),
    parentExecution: parent.parentExecution,
    providerFabric: {
      async *stream(request) {
        round += 1;
        await sleep(300);
        if (round === 1) {
          yield* events(request, 1, "web.search").map((event) =>
            event.type === "response.completed"
              ? {
                  ...event,
                  content: ["race winner today", "race results today"].map(
                    (query, index) => ({
                      argumentsJson: JSON.stringify({ query }),
                      id: `call_search_${index}`,
                      name: "web.search",
                      type: "tool_call" as const,
                    }),
                  ),
                }
              : event,
          );
          return;
        }
        yield* events(request, 2, "web.search");
      },
    },
    resolveModelRoute: () => ({
      identityDigest: "e".repeat(64),
      model: "fast-model",
      profileId: "fast-profile",
      provider: "stub",
      reason: "Stub route.",
    }),
    taskEvents,
  });
  const started = Date.now();
  let firstToken: number | undefined;
  for await (const event of runtime.stream(parent.input)) {
    if (
      (event as { type: string }).type === "chat.delta" &&
      firstToken === undefined
    )
      firstToken = Date.now() - started;
  }
  state.close();
  assert.equal(searches.length, 2);
  assert.ok(
    searches[0]!.start < searches[1]!.end &&
      searches[1]!.start < searches[0]!.end,
    "the two searches ran at the same time",
  );
  assert.ok(
    // Waiting is 1.6 s of this. A shared test machine gets room to be slow.
    firstToken !== undefined &&
      firstToken < (process.env["CI"] ? 6_000 : 3_000),
    `first token after ${firstToken} ms`,
  );
});
