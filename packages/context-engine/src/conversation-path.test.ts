import assert from "node:assert/strict";
import test from "node:test";

import type { ContextScope } from "@teyrin/contracts";

import {
  ConversationEventStore,
  conversationPath,
  planCheckpoint,
  selectConversationWindow,
} from "./index.js";

const scope: ContextScope = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
};
const id = "conv_versions";

function chat() {
  let minute = 0;
  const store = new ConversationEventStore({
    now: () => new Date(Date.UTC(2026, 11, 30, 9, minute++)),
  });
  const say = (role: "assistant" | "user", content: string, back?: number) =>
    store.addMessage(scope, id, {
      content,
      role,
      sensitivity: "internal",
      sourcePointers: [],
      sourceTrust: role === "user" ? "user" : "external",
      ...(back ? { turnsBack: back } : {}),
    });
  const texts = (upTo?: string) =>
    conversationPath(store.project(scope, id), upTo).map(
      (entry) => entry.message.content,
    );
  return { say, store, texts };
}

test("an ordinary chat is left exactly as it is", () => {
  const { say, store } = chat();
  say("user", "Hello");
  say("assistant", "Hi");
  const all = store.project(scope, id);
  assert.equal(conversationPath(all), all);
});

test("a question asked again replaces the old one and all that followed it", () => {
  const { say, texts } = chat();
  say("user", "Name a dog");
  const first = say("assistant", "Rex");
  say("user", "Another");
  say("assistant", "Fido");
  // Regenerating the last reply.
  say("user", "Another", 2);
  say("assistant", "Bella");
  assert.deepEqual(texts(), ["Name a dog", "Rex", "Another", "Bella"]);
  // Editing the very first question.
  say("user", "Name a cat", 4);
  say("assistant", "Tom");
  assert.deepEqual(texts(), ["Name a cat", "Tom"]);
  say("user", "Another cat");
  assert.deepEqual(texts(), ["Name a cat", "Tom", "Another cat"]);
  // The old version is still there to go back to.
  assert.deepEqual(texts(first.id), ["Name a dog", "Rex"]);
  // Carrying on from it: five turns so far, and turn one is five back.
  say("user", "A third dog", 5);
  assert.deepEqual(texts(), ["Name a dog", "Rex", "A third dog"]);
});

test("the model is not sent a replaced version, nor a summary of one", () => {
  const { say, store } = chat();
  const long = (text: string) => `${text} `.repeat(60);
  say("user", long("Plan the oak kitchen"));
  say("assistant", long("Oak it is"));
  say("user", long("Which worktop"));
  say("assistant", long("Granite"));
  const summarise = (summary: string) => {
    const plan = planCheckpoint(
      store.project(scope, id),
      store.checkpoints(scope, id),
      600,
      { minimumMessages: 1 },
    )!;
    store.createCheckpoint(scope, id, {
      decisions: [],
      endSequence: plan.endSequence,
      namedEntities: [],
      startSequence: plan.startSequence,
      summariser: { model: "test", version: "1" },
      summary,
      unresolvedCommitments: [],
    });
    return plan;
  };
  summarise("They chose oak.");
  const sent = () => {
    const window = selectConversationWindow(
      store.project(scope, id),
      store.checkpoints(scope, id),
      4_000,
    );
    return JSON.stringify([
      window.checkpoints.map(({ summary }) => summary),
      window.messages.map(({ message }) => message.content),
    ]);
  };
  assert.match(sent(), /They chose oak/u);

  say("user", long("Plan the pine kitchen"), 3);
  say("assistant", long("Pine it is"));
  assert.doesNotMatch(sent(), /oak|Granite/iu);
  assert.match(sent(), /Pine it is/u);

  // A summary written after the change is about the new version, and is used.
  say("user", long("Which handles"));
  say("assistant", long("Brass"));
  const plan = summarise("They chose pine.");
  assert.doesNotMatch(JSON.stringify(plan.messages), /oak|Granite/iu);
  assert.match(sent(), /They chose pine/u);
});
