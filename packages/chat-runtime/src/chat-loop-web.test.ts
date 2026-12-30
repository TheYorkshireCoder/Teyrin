import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type DataClassification,
  type ModelEvent,
  type ModelRequest,
  type SourceCitation,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

import {
  createFixtureChatLoopPolicyV1,
  DesktopChatRuntime,
  type ChatLoopPolicyV1,
  type ChatProviderFabric,
  type TrustedChatToolRegistryV1,
} from "./index.js";

/*
 * Public web is an ordinary tool in the one loop: offered only while the run
 * stays public or internal, with private context present in every round.
 */

const scope = {
  tenantId: "tenant_web",
  userId: "user_web",
  workspaceId: "workspace_web",
} as const;

const citationA: SourceCitation = {
  citationClass: "search",
  checksum: "a".repeat(64),
  classification: "public",
  locator: "https://example.com/a",
  permissionStatus: "active",
  sourceId: "web_source_a",
  title: "Public source A",
  versionId: "web_version_a",
};
const citationB: SourceCitation = {
  ...citationA,
  checksum: "b".repeat(64),
  locator: "https://example.com/b",
  sourceId: "web_source_b",
  title: "Public source B",
  versionId: "web_version_b",
};
const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-08-31T12:00:00.000Z",
  capabilities: ["chat.stream", "memory.read", "memory.write"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_web",
  expiresAt: "2099-08-31T12:00:00.000Z",
  processInstanceId: "process_web",
  scope,
  sessionId: "session_web",
  transport: "electron-ipc",
};
const NOW = "2026-08-31T12:00:00.000Z";

/** A fixture lookup presented as web.search, eligible only for public or internal runs. */
function webPolicy(
  state: LocalStateStore,
  failure?: Error,
  onSearch?: (query: unknown) => void,
): ChatLoopPolicyV1 {
  const fixture = createFixtureChatLoopPolicyV1({
    configuration: {
      enabledTools: ["fixture.lookup"],
      lookup: {
        public: {
          classification: "public",
          content: "PUBLIC_WEB_DATA",
          status: "success",
        },
      },
      parallelToolCalls: onSearch !== undefined,
    },
    localState: state,
  });
  const entries: TrustedChatToolRegistryV1["entries"] = (context) =>
    context.classification === "public" || context.classification === "internal"
      ? fixture.registry.entries(context).map((tool) => ({
          ...tool,
          definition: { ...tool.definition, name: "web.search" },
          name: "web.search",
          ...(failure
            ? {
                execute: () => Promise.reject(failure),
              }
            : {}),
          ...(onSearch
            ? {
                execute: (argumentsValue, signal, metadata) => {
                  onSearch(argumentsValue["query"]);
                  return tool.execute(argumentsValue, signal, metadata);
                },
              }
            : {}),
        }))
      : [];
  return {
    ...fixture,
    registry: {
      entries,
      get: (context, name) =>
        entries(context).find((tool) => tool.name === name),
    },
  };
}

function text(
  request: ModelRequest,
  value: string,
  finishReason: "stop" | "length" = "stop",
): ModelEvent[] {
  return [
    {
      model: request.model,
      occurredAt: NOW,
      provider: "fixture-provider",
      requestId: request.id,
      type: "response.started",
    },
    {
      delta: { text: value, type: "text" },
      index: 0,
      requestId: request.id,
      type: "response.delta",
    },
    {
      content: [{ text: value, type: "text" }],
      finishReason,
      model: request.model,
      occurredAt: NOW,
      provider: "fixture-provider",
      requestId: request.id,
      type: "response.completed",
      usage: { completionTokens: 4, promptTokens: 12, totalTokens: 16 },
    },
  ];
}

function searchCall(request: ModelRequest): ModelEvent[] {
  return [
    {
      model: request.model,
      occurredAt: NOW,
      provider: "fixture-provider",
      requestId: request.id,
      type: "response.started",
    },
    {
      content: [
        {
          argumentsJson: '{"query":"public"}',
          id: "web_call_1",
          name: "web.search",
          type: "tool_call",
        },
      ],
      finishReason: "tool_call",
      model: request.model,
      occurredAt: NOW,
      provider: "fixture-provider",
      requestId: request.id,
      type: "response.completed",
      usage: { completionTokens: 4, promptTokens: 12, totalTokens: 16 },
    },
  ];
}

async function run(
  answers: (request: ModelRequest, number: number) => Iterable<ModelEvent>,
  contextClassification: DataClassification = "internal",
  failure?: Error,
  onSearch?: (query: unknown) => void,
  citationRepairMode?: "strict" | "strip_and_attach",
) {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-web-loop-"));
  const state = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "web-test-key" }),
    },
    profileId: "founder-alpha",
  });
  const basePolicy = webPolicy(state, failure, onSearch);
  const policy = citationRepairMode
    ? { ...basePolicy, citationRepairMode }
    : basePolicy;
  const requests: ModelRequest[] = [];
  const providerFabric: ChatProviderFabric = {
    async *stream(request) {
      requests.push(request);
      yield* answers(request, requests.length);
    },
  };
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState: new FounderStateRepository(state, scope),
    initialContext: [
      {
        citations: [citationA, citationB],
        classification: contextClassification,
        message: {
          content: [{ text: "PRIVATE_CONTEXT", type: "text" }],
          id: "private_context",
          role: "user",
          sourceTrust: "external",
        },
      },
    ],
    now: () => new Date(NOW),
    providerFabric,
    resolveModelRoute: () => ({
      identityDigest: "d".repeat(64),
      model: "fixture-model",
      profileId: "fixture-profile",
      provider: "fixture-provider",
      reason: "Stable fixture route.",
    }),
    taskEvents: new TransactionalTaskEventStoreV2(state),
  });
  const input = {
    idempotencyKey: "web-loop-request",
    inputClassification: "internal" as const,
    request: {
      contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
      conversationId: "conversation_web_loop",
      modelRoute: "fixture-model",
      prompt: "review fieldradar.co.uk",
    },
    session,
    taskId: "task_web_loop",
  };
  const events = [];
  for await (const event of runtime.stream(input)) events.push(event);
  const conversation = new FounderStateRepository(state, scope)
    .loadConversation(input.request.conversationId)
    .project(scope, input.request.conversationId);
  const runId = policy.runStore.runIds(scope, input.request.conversationId)[0];
  const ledger = runId ? policy.runStore.events(scope, runId) : [];
  state.close();
  return { conversation, events, ledger, requests };
}

test("keeps a streamed partial website review when the selected model reaches its output limit", async () => {
  const reply =
    "The site explains drawing revisions and pin-based actions [1]. More detail";
  const { conversation, events, requests } = await run((request, number) =>
    number === 1 ? searchCall(request) : text(request, reply, "length"),
  );
  assert.equal(requests.length, 2);
  assert.equal(
    events.filter(({ type }) => type === "chat.completed").length,
    1,
  );
  assert.equal(
    events.some(({ type }) => type === "chat.response_reset"),
    false,
  );
  assert.match(
    JSON.stringify(conversation),
    /drawing revisions and pin-based actions/u,
  );
});

test("retries an empty explicit-model reply once with earlier web evidence", async () => {
  const { conversation, ledger, requests } = await run((request, number) => {
    if (number === 1) return searchCall(request);
    if (number === 2) {
      return text(request, "")
        .filter(({ type }) => type !== "response.delta")
        .map((event) =>
          event.type === "response.completed"
            ? { ...event, content: [] }
            : event,
        );
    }
    assert.match(
      JSON.stringify(request.messages),
      /previous attempt returned no visible answer/u,
    );
    assert.match(JSON.stringify(request.messages), /PUBLIC_WEB_DATA/u);
    return text(request, "Website review [[cite:web_source_a]].");
  });
  assert.equal(requests.length, 3);
  assert.ok(requests.every(({ model }) => model === "fixture-model"));
  assert.equal(
    ledger.filter(({ payload }) => payload.kind === "tool.completed").length,
    1,
  );
  assert.match(conversation.at(-1)?.message.content ?? "", /Website review/u);
});

test("a model that spent its whole reply thinking is retried with lighter thinking", async () => {
  for (const streamed of ["", " \n"]) {
    const { conversation, requests } = await run((request, number) => {
      if (number === 1) return searchCall(request);
      // Like a small hosted model: heavy thinking uses up the output limit.
      if (request.reasoningEffort !== "low") {
        return text(request, streamed, "length")
          .filter(({ type }) => streamed || type !== "response.delta")
          .map((event) =>
            event.type === "response.completed"
              ? {
                  ...event,
                  content: streamed ? [{ text: streamed, type: "text" }] : [],
                }
              : event,
          );
      }
      return text(request, "Website review [[cite:web_source_a]].");
    });
    assert.deepEqual(
      requests.map((request) => request.reasoningEffort),
      [undefined, undefined, "low"],
    );
    assert.match(conversation.at(-1)?.message.content ?? "", /Website review/u);
  }
});

test("web search is an ordinary tool and a web-backed answer is repaired to cite its sources", async () => {
  const { conversation, events, ledger, requests } = await run(
    (request, number) => {
      if (number === 1) {
        assert.deepEqual(
          request.tools?.map((tool) => tool.name),
          ["web.search"],
        );
        // Private context is part of every round now.
        assert.match(JSON.stringify(request.messages), /PRIVATE_CONTEXT/);
        return searchCall(request);
      }
      assert.match(JSON.stringify(request.messages), /PUBLIC_WEB_DATA/);
      if (number === 2) return text(request, "provisional unsupported answer");
      assert.match(JSON.stringify(request.messages), /Citation repair request/);
      return text(
        request,
        "final answer [[cite:web_source_a]] [[cite:web_source_b]]",
      );
    },
  );
  assert.equal(requests.length, 3);
  assert.equal(
    events.filter((event) => event.type === "chat.response_reset").length,
    1,
  );
  let visible = "";
  for (const event of events) {
    if (event.type === "chat.response_reset") visible = "";
    if (event.type === "chat.delta") visible += event.content;
  }
  const expected = "final answer [[cite:web_source_a]] [[cite:web_source_b]]";
  assert.equal(visible, expected);
  assert.deepEqual(
    events
      .filter((event) => event.type === "chat.citation")
      .map((event) => event.citation?.citation.sourceId),
    ["web_source_a", "web_source_b"],
  );
  assert.equal(conversation.at(-1)?.message.content, expected);
  assert.equal(ledger.at(-1)?.payload.kind, "run.completed");
});

test("an empty citation repair keeps the earlier draft and drops unknown markers", async () => {
  const { conversation, events, requests } = await run((request, number) => {
    if (number === 1) return searchCall(request);
    if (number === 2)
      return text(request, "Review draft [[cite:unknown_source]].");
    return text(request, "")
      .filter(({ type }) => type !== "response.delta")
      .map((event) =>
        event.type === "response.completed" ? { ...event, content: [] } : event,
      );
  });
  assert.equal(requests.length, 3);
  assert.ok(events.some(({ type }) => type === "chat.completed"));
  assert.match(conversation.at(-1)?.message.content ?? "", /Review draft/u);
  assert.doesNotMatch(
    conversation.at(-1)?.message.content ?? "",
    /unknown_source/u,
  );
});

test("a web-backed answer that still cites nothing after one repair is kept, not failed", async () => {
  const { conversation, events, requests } = await run((request, number) =>
    number === 1 ? searchCall(request) : text(request, "uncited answer"),
  );
  assert.equal(requests.length, 3);
  assert.equal(conversation.at(-1)?.message.content, "uncited answer");
  assert.equal(
    events.filter((event) => event.type === "chat.citation").length,
    0,
  );
  assert.equal(events.at(-1)?.type, "chat.completed");
});

test("confidential context withholds web tools for the whole run", async () => {
  const { requests } = await run((request) => {
    assert.equal(request.tools, undefined);
    assert.equal(
      request.requirements.effectiveDataClassification,
      "confidential",
    );
    return text(request, "answered without the web");
  }, "confidential");
  assert.equal(requests.length, 1);
});

test("a failing tool tells the model why, with secrets and home folders removed", async () => {
  const failure = Object.assign(
    new Error(
      "The requested URL is not an allowed public HTTPS source: https://example.com/page?token=SECRET_QUERY Bearer abcdefghijklmnopqrstuvwxyz sk-abcdefghijklmnopqrstuv in /Users/someone/Documents",
    ),
    { code: "source_invalid" },
  );
  let toolResult = "";
  await run(
    (request, number) => {
      if (number === 1) return searchCall(request);
      const result = request.messages
        .flatMap((message) => message.content)
        .find((block) => block.type === "tool_result");
      toolResult = result?.type === "tool_result" ? result.content : "";
      return text(request, "I could not read that page.");
    },
    "internal",
    failure,
  );
  assert.match(
    toolResult,
    /^web\.search failed: The requested URL is not an allowed public HTTPS source/u,
  );
  assert.match(toolResult, /https:\/\/example\.com\/page/u);
  assert.match(toolResult, /~\/Documents/u);
  assert.match(toolResult, /\(source_invalid\)$/u);
  assert.doesNotMatch(
    toolResult,
    /SECRET_QUERY|abcdefghijklmnopqrstuvwxyz|sk-abcdef|someone|read-only operation/u,
  );
});

test("a note before a tool call and the next round's text are shown as separate paragraphs", async () => {
  const { events } = await run((request, number) => {
    if (number === 1) {
      const [started, completed] = searchCall(request);
      return [
        started!,
        {
          delta: { text: "I'll search first.", type: "text" },
          index: 0,
          requestId: request.id,
          type: "response.delta",
        },
        {
          ...(completed as Extract<ModelEvent, { type: "response.completed" }>),
          content: [
            { text: "I'll search first.", type: "text" },
            ...(
              completed as Extract<ModelEvent, { type: "response.completed" }>
            ).content,
          ],
        },
      ];
    }
    return text(
      request,
      "The search found it [[cite:web_source_a]] [[cite:web_source_b]].",
    );
  });
  let visible = "";
  for (const event of events) {
    if (event.type === "chat.response_reset") visible = "";
    if (event.type === "chat.delta") visible += event.content;
  }
  assert.match(visible, /first\.\n\nThe search found it/u);
});

test("a web search starts as soon as the next call begins and still runs only once", async () => {
  const order: string[] = [];
  const calls = ["web_early_1", "web_early_2"].map((id) => ({
    argumentsJson: '{"query":"public"}',
    id,
    name: "web.search",
    type: "tool_call" as const,
  }));
  const { events, ledger, requests } = await run(
    function* (request, number) {
      if (number > 1) {
        yield* text(request, "Done [1].");
        return;
      }
      const [begin, end] = searchCall(request);
      yield begin!;
      for (const [index, call] of calls.entries()) {
        const base = { index, requestId: request.id, toolCallId: call.id };
        yield {
          ...base,
          name: call.name,
          type: "response.tool_call.started",
        };
        yield {
          ...base,
          delta: call.argumentsJson,
          type: "response.tool_call.arguments.delta",
        };
      }
      order.push("reply finished");
      yield {
        ...(end as Extract<ModelEvent, { type: "response.completed" }>),
        content: calls,
      };
    },
    "internal",
    undefined,
    () => order.push("search"),
  );
  assert.deepEqual(order, ["search", "reply finished", "search"]);
  assert.equal(requests.length >= 2, true);
  assert.equal(
    ledger.filter(({ payload }) => payload.kind === "tool.completed").length,
    2,
  );
  assert.equal(events.at(-1)?.type, "chat.completed");
});

test("citationRepairMode strip_and_attach skips second LLM rewrite, avoids response_reset, strips unknown markers, and attaches verified citations", async () => {
  const { conversation, events, requests } = await run(
    (request, number) =>
      number === 1
        ? searchCall(request)
        : text(request, "Hexham Abbey is open daily [[cite:unknown_source]]."),
    "internal",
    undefined,
    undefined,
    "strip_and_attach",
  );
  assert.equal(requests.length, 2);
  assert.equal(
    events.some((event) => event.type === "chat.response_reset"),
    false,
  );
  assert.equal(
    conversation.at(-1)?.message.content,
    "Hexham Abbey is open daily .",
  );
  assert.deepEqual(
    events
      .filter((event) => event.type === "chat.citation")
      .map((event) => event.citation?.citation.sourceId),
    ["web_source_a", "web_source_b"],
  );
  assert.equal(events.at(-1)?.type, "chat.completed");
});
