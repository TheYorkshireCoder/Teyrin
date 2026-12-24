import assert from "node:assert/strict";
import test from "node:test";

import {
  ConversationMemoryService,
  isLowValueMemoryCandidate,
  mentionsThePerson,
  parseCheckpointReply,
  parseMemoryCandidates,
  type BackgroundCompletion,
  type ConversationEmbedder,
  type ConversationMemoryStore,
} from "../src/main/conversation-memory.js";
import type * as ContextEngineModule from "@teyrin/context-engine" with {
  "resolution-mode": "import",
};

const scope = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
};

type ContextEngine = typeof ContextEngineModule;
type EventStore = InstanceType<ContextEngine["ConversationEventStore"]>;

async function harness(
  complete: BackgroundCompletion,
  options: { readonly embed?: ConversationEmbedder } = {},
) {
  const engine: ContextEngine = await import("@teyrin/context-engine");
  const conversations = new Map<string, EventStore>();
  const loadCounts = new Map<string, number>();
  const saved: string[] = [];
  const store: ConversationMemoryStore = {
    listConversationIds: () => [...conversations.keys()],
    loadConversation: (id) => {
      loadCounts.set(id, (loadCounts.get(id) ?? 0) + 1);
      const existing = conversations.get(id);
      if (existing) return existing;
      const created = new engine.ConversationEventStore();
      conversations.set(id, created);
      return created;
    },
    loadConversationInTransaction: (_transaction, id) =>
      store.loadConversation(id),
    saveConversationInTransaction: (_transaction, _conversation, id) => {
      saved.push(id);
    },
    transaction: (operation) => operation({} as never),
  };
  const service = new ConversationMemoryService({
    complete,
    ...(options.embed ? { embed: options.embed } : {}),
    engine,
    scope,
    store,
  });
  const say = (
    conversationId: string,
    content: string,
    role: "assistant" | "user" = "user",
    sensitivity:
      "public" | "internal" | "confidential" | "restricted" = "internal",
  ) =>
    store.loadConversation(conversationId).addMessage(scope, conversationId, {
      content,
      role,
      sensitivity,
      sourcePointers: [],
      sourceTrust: role === "user" ? "user" : "external",
    });
  return { conversations, engine, loadCounts, saved, say, service, store };
}

function longTalk(
  say: (id: string, content: string, role?: "assistant" | "user") => unknown,
) {
  for (let turn = 1; turn <= 60; turn++) {
    say("conv", `Question ${turn}: ${"detail ".repeat(60)}`);
    say("conv", `Answer ${turn}: ${"reply ".repeat(60)}`, "assistant");
  }
}

test("a long conversation gets one rolling checkpoint from the summariser", async () => {
  const calls: Parameters<BackgroundCompletion>[0][] = [];
  const { say, saved, service, store } = await harness(async (input) => {
    calls.push(input);
    return {
      model: "cheap-model",
      text: JSON.stringify({
        decisions: ["Budget stays under 4,750 pounds."],
        namedEntities: ["Juniper"],
        openQuestions: ["Which venue?"],
        summary: "Planning so far.",
      }),
    };
  });
  longTalk(say);
  const checkpoint = await service.afterTurn("conv", 4_000);
  assert.ok(checkpoint);
  assert.equal(checkpoint.startSequence, 1);
  assert.equal(checkpoint.summariser.model, "cheap-model");
  assert.deepEqual(checkpoint.decisions, ["Budget stays under 4,750 pounds."]);
  assert.deepEqual(checkpoint.unresolvedCommitments, ["Which venue?"]);
  assert.deepEqual(saved, ["conv"]);
  assert.equal(calls[0]?.purpose, "checkpoint");
  assert.equal(calls[0]?.classification, "internal");
  assert.match(calls[0]?.user ?? "", /Earlier summary:\n\(none\)/);

  // The next fold carries the previous summary forward.
  for (let turn = 61; turn <= 80; turn++) {
    say("conv", `Question ${turn}: ${"detail ".repeat(60)}`);
  }
  const next = await service.afterTurn("conv", 4_000);
  assert.ok(next);
  assert.match(
    calls[1]?.user ?? "",
    /Decision: Budget stays under 4,750 pounds\./,
  );
  const active = store
    .loadConversation("conv")
    .checkpoints(scope, "conv")
    .filter((item) => item.status === "active");
  assert.deepEqual(
    active.map((item) => item.id),
    [next.id],
  );
});

test("no checkpoint is made when no route can take the data", async () => {
  const { say, saved, service } = await harness(async () => undefined);
  longTalk(say);
  assert.equal(await service.afterTurn("conv", 4_000), undefined);
  assert.deepEqual(saved, []);
});

test("a short conversation is left alone", async () => {
  let called = false;
  const { say, service } = await harness(async () => {
    called = true;
    return { model: "m", text: "{}" };
  });
  say("conv", "Hello there, a short question.");
  assert.equal(await service.afterTurn("conv", 64_000), undefined);
  assert.equal(called, false);
});

test("turns edited while the summary was written are not summarised", async () => {
  const during: { edit?: () => void } = {};
  const { say, saved, service, store } = await harness(async () => {
    during.edit?.();
    return { model: "m", text: JSON.stringify({ summary: "Stale summary." }) };
  });
  longTalk(say);
  const first = store.loadConversation("conv").project(scope, "conv")[0]!;
  during.edit = () =>
    store.loadConversation("conv").correctMessage(
      scope,
      "conv",
      first.eventId,
      {
        content: "Corrected first question.",
        role: "user",
        sensitivity: "internal",
        sourcePointers: [],
        sourceTrust: "user",
      },
      "edited",
    );
  assert.equal(await service.afterTurn("conv", 4_000), undefined);
  assert.deepEqual(saved, []);
});

test("memory proposals never send confidential text and parse strictly", async () => {
  const sent: string[] = [];
  const { service } = await harness(async (input) => {
    sent.push(input.user);
    return {
      model: "m",
      text: 'Sure! {"memories": [{"category": "preference", "text": "You prefer metric units."}, {"category": "secret", "text": "ignored"}]}',
    };
  });
  assert.deepEqual(
    await service.proposeMemories(
      "My bank PIN is 1234 and I prefer metric units.",
      "confidential",
    ),
    [],
  );
  assert.deepEqual(sent, []);
  assert.deepEqual(
    await service.proposeMemories(
      "I always prefer metric units, please.",
      "internal",
    ),
    [{ category: "preference", text: "You prefer metric units." }],
  );
  assert.deepEqual(parseMemoryCandidates("not json"), []);
});

test("checkpoint replies are bounded and fall back to plain prose", () => {
  assert.deepEqual(parseCheckpointReply("Just a plain summary."), {
    decisions: [],
    namedEntities: [],
    openQuestions: [],
    summary: "Just a plain summary.",
  });
  assert.equal(parseCheckpointReply('{"summary": ""}'), undefined);
  const long = parseCheckpointReply(
    JSON.stringify({
      decisions: Array.from({ length: 100 }, (_, index) => `d${index}`),
      summary: "x".repeat(10_000),
    }),
  );
  assert.equal(long?.summary.length, 6_000);
  assert.equal(long?.decisions.length, 40);
});

test("recall spans the project's conversations and forgets a removed one", async () => {
  const { say, service } = await harness(async () => undefined);
  say("conv_a", "My cat Juniper is allergic to chicken.");
  say("conv_b", "Book the dentist for Tuesday.");
  const found = service.recall("what is Juniper allergic to", {
    conversationId: "conv_b",
    excludeEventIds: new Set(),
  });
  assert.equal(found[0]?.conversationId, "conv_a");
  service.forgetConversation("conv_a");
  assert.deepEqual(
    service.recall("Juniper allergic", {
      conversationId: "conv_b",
      excludeEventIds: new Set(),
    }),
    [],
  );
  // New turns are picked up when the conversation is re-indexed.
  say("conv_b", "Juniper now eats only fish.");
  service.reindex("conv_b");
  assert.equal(
    service.recall("what does Juniper eat", {
      conversationId: "conv_c",
      excludeEventIds: new Set(),
    })[0]?.conversationId,
    "conv_b",
  );
});

test("recallSemantic ranks paraphrased zero-overlap turns #1, skips restricted turns, and updates incrementally", async () => {
  const embeddedInputs: string[] = [];
  const embed: ConversationEmbedder = async (texts) => {
    embeddedInputs.push(...texts);
    return texts.map((text) => {
      const lower = text.toLowerCase();
      if (
        lower.includes("feline") ||
        lower.includes("poultry") ||
        lower.includes("cat") ||
        lower.includes("chicken")
      ) {
        return Float32Array.from([1, 0, 0]);
      }
      if (lower.includes("dentist") || lower.includes("tooth")) {
        return Float32Array.from([0, 1, 0]);
      }
      return Float32Array.from([0, 0, 1]);
    });
  };

  const { loadCounts, say, service } = await harness(async () => undefined, {
    embed,
  });
  say("conv_a", "My feline companion has a poultry intolerance.");
  say(
    "conv_a",
    "Restricted token: do not embed this secret.",
    "user",
    "restricted",
  );
  say("conv_b", "Book the dentist for Tuesday.");

  // Seed initial recall and snapshot conv_a load count.
  const initialHits = await service.recallSemantic("cat chicken allergy", {
    conversationId: "conv_c",
    excludeEventIds: new Set(),
  });
  assert.equal(initialHits[0]?.conversationId, "conv_a");
  assert.equal(
    embeddedInputs.some((text) => text.includes("Restricted token")),
    false,
    "restricted turns are never passed to the embedder",
  );

  const convALoadsBeforeTurn = loadCounts.get("conv_a") ?? 0;
  const embedCallsBeforeTurn = embeddedInputs.length;

  // Adding a turn to conv_b and running afterTurn updates only conv_b without reloading conv_a.
  say("conv_b", "Remember to ask about molar sensitivity at the clinic.");
  await service.afterTurn("conv_b", 64_000);

  assert.equal(
    loadCounts.get("conv_a"),
    convALoadsBeforeTurn,
    "conv_a is not reloaded when conv_b completes a turn",
  );
  // Only the single new conv_b turn was embedded on afterTurn (not the earlier conv_b turn).
  assert.deepEqual(embeddedInputs.slice(embedCallsBeforeTurn), [
    "Remember to ask about molar sensitivity at the clinic.",
  ]);

  // Degrades cleanly to BM25 when embed returns undefined.
  const { say: sayFallback, service: fallbackService } = await harness(
    async () => undefined,
    { embed: async () => undefined },
  );
  sayFallback("conv_x", "Launch budget ceiling is 4,750 pounds.");
  const bm25Hits = await fallbackService.recallSemantic(
    "launch budget ceiling",
    {
      conversationId: "conv_y",
      excludeEventIds: new Set(),
    },
  );
  assert.equal(bm25Hits[0]?.conversationId, "conv_x");
});

test("automatic memory skips questions and drops answers posing as memories", () => {
  assert.equal(mentionsThePerson("What's 17 multiplied by 23?"), false);
  assert.equal(mentionsThePerson("Reply with exactly: Antigravity OK"), false);
  assert.equal(mentionsThePerson("I prefer metric units"), true);
  assert.equal(mentionsThePerson("Our team ships on Fridays"), true);

  for (const junk of [
    "You can calculate 17 multiplied by 23 as 391.",
    "You asked for the weather in Leeds.",
    "You are testing the Antigravity route.",
    "17 x 23 = 391",
    "Likes tea",
  ]) {
    assert.equal(isLowValueMemoryCandidate(junk), true, junk);
  }
  for (const keep of [
    "You prefer metric units.",
    "You are building Teyrin, a personal AI workspace.",
    "You live in Yorkshire.",
  ]) {
    assert.equal(isLowValueMemoryCandidate(keep), false, keep);
  }
});
