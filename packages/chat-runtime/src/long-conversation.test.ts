import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelRequest,
} from "@teyrin/contracts";
import {
  ConversationRecallIndex,
  estimateTokens,
} from "@teyrin/context-engine";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

import {
  DesktopChatRuntime,
  createFixtureChatLoopPolicyV1,
  type ConversationRecallV1,
} from "./index.js";

const scope = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
};
const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-10-21T12:00:00.000Z",
  capabilities: ["chat.stream", "memory.read", "memory.write"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_1",
  expiresAt: "2099-10-21T12:00:00.000Z",
  processInstanceId: "process_1",
  sessionId: "session_1",
  scope,
  transport: "electron-ipc",
};
const NOW = new Date("2026-10-21T12:00:00.000Z");
const CONSTRAINT =
  "Hard constraint: the launch budget must never exceed 4,750 pounds, whatever else changes.";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-long-conversation-"));
  const key = randomBytes(32);
  const state = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "test-key" }) },
    profileId: "founder-alpha",
  });
  return { founderState: new FounderStateRepository(state, scope), state };
}

/** 200 user/assistant turns; turn 3 states the constraint. */
function seedLongConversation(
  founderState: FounderStateRepository,
  conversationId: string,
): void {
  const conversation = founderState.loadConversation(conversationId);
  for (let turn = 1; turn <= 200; turn++) {
    const filler =
      `Turn ${turn} covers routine planning detail number ${turn}. `.repeat(6);
    conversation.addMessage(scope, conversationId, {
      content: turn === 3 ? CONSTRAINT : `${filler}What next for item ${turn}?`,
      role: "user",
      sensitivity: "internal",
      sourcePointers: [],
      sourceTrust: "user",
    });
    conversation.addMessage(scope, conversationId, {
      content: `${filler}Here is the plan for item ${turn}.`,
      role: "assistant",
      sensitivity: "internal",
      sourcePointers: [],
      sourceTrust: "external",
    });
  }
  founderState.saveConversation(conversation, conversationId);
}

function recallOver(
  founderState: FounderStateRepository,
  conversationIds: readonly string[],
): ConversationRecallV1 {
  const index = new ConversationRecallIndex();
  for (const conversationId of conversationIds) {
    index.indexConversation(
      conversationId,
      founderState
        .loadConversation(conversationId)
        .project(scope, conversationId)
        .map((entry) => ({
          content: entry.message.content,
          conversationId,
          eventId: entry.eventId,
          occurredAt: entry.occurredAt,
          role: entry.message.role,
          sensitivity: entry.message.sensitivity,
          sequence: entry.sequence,
        })),
    );
  }
  return (query, options) =>
    index.search(query, { excludeEventIds: options.excludeEventIds, limit: 4 });
}

async function ask(
  founderState: FounderStateRepository,
  state: LocalStateStore,
  conversationId: string,
  prompt: string,
  options: { budget: number; recall?: ConversationRecallV1 },
): Promise<ModelRequest> {
  const requests: ModelRequest[] = [];
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: createFixtureChatLoopPolicyV1({
      configuration: { enabledTools: [] },
      localState: state,
    }),
    contextBudgetTokens: options.budget,
    founderState,
    now: () => NOW,
    providerFabric: {
      async *stream(request: ModelRequest) {
        requests.push(request);
        yield {
          delta: { text: "Answer.", type: "text" as const },
          index: 0,
          requestId: request.id,
          type: "response.delta" as const,
        };
        yield {
          content: [{ text: "Answer.", type: "text" as const }],
          finishReason: "stop" as const,
          model: request.model,
          occurredAt: NOW.toISOString(),
          provider: "test",
          requestId: request.id,
          type: "response.completed" as const,
          usage: { completionTokens: 1, promptTokens: 1, totalTokens: 2 },
        };
      },
    },
    ...(options.recall ? { recall: options.recall } : {}),
    resolveModelRoute: () => ({
      identityDigest: "d".repeat(64),
      model: "test-model",
      profileId: "test-profile",
      provider: "test",
      reason: "Test route.",
    }),
    taskEvents: new TransactionalTaskEventStoreV2(state),
  });
  for await (const event of runtime.stream({
    idempotencyKey: `ask_${conversationId}_${prompt.length}`,
    inputClassification: "internal",
    request: {
      contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
      conversationId,
      modelRoute: "auto",
      prompt,
    },
    session,
    taskId: `task_${conversationId}_${prompt.length}`,
  })) {
    assert.ok(event.type);
  }
  assert.equal(requests.length, 1);
  return requests[0]!;
}

function requestText(request: ModelRequest): string {
  return request.messages
    .flatMap((message) => message.content)
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");
}

test("a 200-turn conversation recalls a constraint from turn 3 within budget", async () => {
  const { founderState, state } = fixture();
  seedLongConversation(founderState, "conv_long");
  const budget = 8_000;
  const request = await ask(
    founderState,
    state,
    "conv_long",
    "Remind me, what is the most the launch budget can be?",
    { budget, recall: recallOver(founderState, ["conv_long"]) },
  );
  const text = requestText(request);
  assert.match(text, /4,750 pounds/);
  assert.match(text, /From earlier in this conversation/);
  // Early filler turns stay out; the recent ones are carried verbatim.
  assert.doesNotMatch(text, /item 4\?/);
  assert.match(text, /plan for item 200\./);
  assert.ok(
    estimateTokens(text) <= budget,
    `request is ${estimateTokens(text)} tokens for a ${budget} budget`,
  );
  state.close();
});

test("without recall the old fixed window would have lost the constraint", async () => {
  const { founderState, state } = fixture();
  seedLongConversation(founderState, "conv_long");
  const request = await ask(
    founderState,
    state,
    "conv_long",
    "Remind me, what is the most the launch budget can be?",
    { budget: 8_000 },
  );
  assert.doesNotMatch(requestText(request), /4,750 pounds/);
  state.close();
});

test("a checkpoint stands in for the turns it covers", async () => {
  const { founderState, state } = fixture();
  seedLongConversation(founderState, "conv_long");
  const conversation = founderState.loadConversation("conv_long");
  const projection = conversation.project(scope, "conv_long");
  conversation.createCheckpoint(scope, "conv_long", {
    decisions: ["The launch budget must never exceed 4,750 pounds."],
    endSequence: projection[349]!.sequence,
    namedEntities: ["4,750 pounds"],
    startSequence: 1,
    summariser: { model: "test", version: "1" },
    summary: "Planning for items 1 to 175.",
    unresolvedCommitments: [],
  });
  founderState.saveConversation(conversation, "conv_long");

  const request = await ask(
    founderState,
    state,
    "conv_long",
    "What should happen next?",
    { budget: 8_000 },
  );
  const text = requestText(request);
  assert.match(text, /Summary of the earlier part of this conversation/);
  assert.match(text, /never exceed 4,750 pounds/);
  assert.doesNotMatch(
    text,
    /plan for item 170\./,
    "covered turns are not repeated",
  );
  assert.match(text, /plan for item 200\./);
  state.close();
});

test("a new conversation recalls a preference stated in a past one", async () => {
  const { founderState, state } = fixture();
  const past = founderState.loadConversation("conv_past");
  past.addMessage(scope, "conv_past", {
    content: "For anything I ask, I prefer metric units and 24-hour times.",
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "user",
  });
  founderState.saveConversation(past, "conv_past");

  const request = await ask(
    founderState,
    state,
    "conv_new",
    "Which units do I prefer for distances?",
    {
      budget: 8_000,
      recall: recallOver(founderState, ["conv_past", "conv_new"]),
    },
  );
  const text = requestText(request);
  assert.match(text, /From a past conversation/);
  assert.match(text, /metric units/);
  state.close();
});
