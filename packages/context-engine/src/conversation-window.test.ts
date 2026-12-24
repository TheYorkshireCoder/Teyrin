import assert from "node:assert/strict";
import test from "node:test";

import type { ContextScope, ConversationMessage } from "@teyrin/contracts";

import {
  ConversationEventStore,
  ConversationRecallIndex,
  contextBudgetForWindow,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  MAX_CONTEXT_BUDGET_TOKENS,
  MAX_PREFIX_CACHED_CONTEXT_BUDGET_TOKENS,
  MIN_VERIFIED_LARGE_WINDOW_TOKENS,
  planCheckpoint,
  selectConversationWindow,
  tokenize,
} from "./index.js";

const scope: ContextScope = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
};
const conversationId = "conv_long";

function message(
  content: string,
  role: "assistant" | "user",
  sensitivity: ConversationMessage["sensitivity"] = "internal",
): ConversationMessage {
  return {
    content,
    role,
    sensitivity,
    sourcePointers: [],
    sourceTrust: role === "user" ? "user" : "external",
  };
}

/** A conversation of `turns` user/assistant pairs, about 100 tokens each. */
function longConversation(turns: number): ConversationEventStore {
  const store = new ConversationEventStore();
  for (let turn = 1; turn <= turns; turn++) {
    const filler =
      `Turn ${turn} discusses routine planning detail number ${turn}. `.repeat(
        6,
      );
    store.addMessage(
      scope,
      conversationId,
      message(
        turn === 3
          ? "Hard constraint: the launch budget must never exceed 4,750 pounds, whatever else changes."
          : `${filler}What should happen next for item ${turn}?`,
        "user",
      ),
    );
    store.addMessage(
      scope,
      conversationId,
      message(`${filler}Here is the answer for item ${turn}.`, "assistant"),
    );
  }
  return store;
}

test("the budget follows the model window, keeping room for output and tools", () => {
  assert.equal(
    contextBudgetForWindow(undefined),
    contextBudgetForWindow(DEFAULT_CONTEXT_WINDOW_TOKENS),
  );
  const small = contextBudgetForWindow(8_000);
  assert.ok(small < 8_000 && small >= 4_000);
  const medium = contextBudgetForWindow(128_000);
  assert.equal(medium, 128_000 - 16_384 - 6_400);
  assert.ok(
    contextBudgetForWindow(128_000, { toolCalling: true }) < medium,
    "tools take a share",
  );
  assert.equal(contextBudgetForWindow(1_000_000), MAX_CONTEXT_BUDGET_TOKENS);
  // Route-aware prefix-cached ceiling only activates for explicitly verified >=512k cloud routes
  assert.equal(
    contextBudgetForWindow(undefined, {
      prefixCachedCloud: true,
      toolCalling: true,
    }),
    contextBudgetForWindow(DEFAULT_CONTEXT_WINDOW_TOKENS, {
      toolCalling: true,
    }),
  );
  assert.equal(
    contextBudgetForWindow(200_000, {
      prefixCachedCloud: true,
      toolCalling: true,
    }),
    MAX_CONTEXT_BUDGET_TOKENS,
  );
  assert.equal(
    contextBudgetForWindow(MIN_VERIFIED_LARGE_WINDOW_TOKENS, {
      prefixCachedCloud: true,
      toolCalling: true,
    }),
    MAX_PREFIX_CACHED_CONTEXT_BUDGET_TOKENS,
  );
  assert.equal(
    contextBudgetForWindow(1_048_576, {
      prefixCachedCloud: true,
      toolCalling: true,
    }),
    MAX_PREFIX_CACHED_CONTEXT_BUDGET_TOKENS,
  );
});

test("the window keeps the newest turns that fit and reports what it left out", () => {
  const store = longConversation(60);
  const projection = store.project(scope, conversationId);
  const window = selectConversationWindow(projection, [], 2_000);
  assert.ok(window.estimatedTokens <= 2_000);
  assert.equal(window.messages.at(-1)?.eventId, projection.at(-1)?.eventId);
  assert.equal(
    window.omittedMessages + window.messages.length,
    projection.length,
  );
  // Always keeps the newest message, even when it alone is over budget.
  assert.equal(selectConversationWindow(projection, [], 1).messages.length, 1);
});

test("a long conversation is folded into one rolling checkpoint", () => {
  const store = longConversation(200);
  const budget = 8_000;
  const first = planCheckpoint(
    store.project(scope, conversationId),
    store.checkpoints(scope, conversationId),
    budget,
  );
  assert.ok(first, "a 200-turn conversation outgrows an 8k budget");
  assert.equal(first.startSequence, 1);
  assert.equal(first.previous, undefined);
  assert.equal(first.messages[0]?.sequence, 1);
  const checkpoint = store.createCheckpoint(scope, conversationId, {
    decisions: [],
    endSequence: first.endSequence,
    namedEntities: [],
    startSequence: first.startSequence,
    summariser: { model: "test", version: "1" },
    summary:
      "Earlier turns. Constraint: launch budget never above 4,750 pounds.",
    unresolvedCommitments: [],
  });

  const window = selectConversationWindow(
    store.project(scope, conversationId),
    store.checkpoints(scope, conversationId),
    budget,
  );
  assert.deepEqual(
    window.checkpoints.map((item) => item.id),
    [checkpoint.id],
  );
  assert.ok(
    window.messages.every((entry) => entry.sequence > first.endSequence),
  );
  assert.ok(window.estimatedTokens <= budget);

  // Nothing more to fold until the recent turns grow again.
  assert.equal(
    planCheckpoint(
      store.project(scope, conversationId),
      store.checkpoints(scope, conversationId),
      budget,
    ),
    undefined,
  );
  for (let turn = 0; turn < 30; turn++) {
    store.addMessage(
      scope,
      conversationId,
      message(`Follow-up ${turn} `.repeat(60), "user"),
    );
  }
  const next = planCheckpoint(
    store.project(scope, conversationId),
    store.checkpoints(scope, conversationId),
    budget,
  );
  assert.ok(next);
  assert.equal(next.previous?.id, checkpoint.id);
  assert.ok(next.messages.every((entry) => entry.sequence > first.endSequence));
  store.createCheckpoint(scope, conversationId, {
    decisions: [],
    endSequence: next.endSequence,
    namedEntities: [],
    startSequence: next.startSequence,
    summariser: { model: "test", version: "1" },
    summary: "Rolling summary.",
    unresolvedCommitments: [],
  });
  const active = store
    .checkpoints(scope, conversationId)
    .filter((item) => item.status === "active");
  assert.equal(active.length, 1, "the new checkpoint supersedes the old one");
});

test("a checkpoint takes the highest classification of what it covers", () => {
  const store = new ConversationEventStore();
  store.addMessage(
    scope,
    conversationId,
    message("x ".repeat(4_000), "user", "confidential"),
  );
  for (let index = 0; index < 8; index++) {
    store.addMessage(
      scope,
      conversationId,
      message("y ".repeat(4_000), "assistant"),
    );
  }
  const plan = planCheckpoint(store.project(scope, conversationId), [], 8_000);
  assert.equal(plan?.classification, "confidential");
});

test("recall finds an early constraint from a related question", () => {
  const store = longConversation(200);
  const index = new ConversationRecallIndex();
  index.indexConversation(
    conversationId,
    store.project(scope, conversationId).map((entry) => ({
      content: entry.message.content,
      conversationId,
      eventId: entry.eventId,
      occurredAt: entry.occurredAt,
      role: entry.message.role,
      sensitivity: entry.message.sensitivity,
      sequence: entry.sequence,
    })),
  );
  const [best] = index.search("What was our launch budget limit?");
  assert.equal(best?.sequence, 5, "turn 3's user message");
  assert.match(best?.content ?? "", /4,750 pounds/);
  assert.equal(best?.score, 1);

  assert.deepEqual(
    index.search("launch budget", {
      excludeEventIds: new Set([best!.eventId]),
    }),
    [],
  );
  assert.deepEqual(
    index.search("the and of"),
    [],
    "stop words alone match nothing",
  );
});

test("recall spans conversations and drops one that is removed", () => {
  const index = new ConversationRecallIndex();
  const document = (id: string, content: string) => ({
    content,
    conversationId: id,
    eventId: `${id}_e1`,
    occurredAt: "2026-10-01T00:00:00.000Z",
    role: "user",
    sensitivity: "internal" as const,
    sequence: 1,
  });
  index.indexConversation("conv_a", [
    document("conv_a", "My cat Juniper is allergic to chicken."),
  ]);
  index.indexConversation("conv_b", [
    document("conv_b", "Book the dentist for Tuesday."),
  ]);
  assert.equal(
    index.search("what is juniper allergic to")[0]?.conversationId,
    "conv_a",
  );
  index.removeConversation("conv_a");
  assert.deepEqual(index.search("juniper allergic"), []);
  assert.equal(index.size, 1);
});

test("tokenize keeps words and numbers and drops stop words", () => {
  assert.deepEqual(tokenize("The budget is £4,750 for Q3 — isn't it?"), [
    "budget",
    "750",
    "q3",
    "isn't",
  ]);
});

test("hybrid recall ranks zero-overlap semantic queries #1 via cosine + RRF and falls back to BM25", () => {
  const index = new ConversationRecallIndex();
  index.upsertConversation("conv_pets", [
    {
      content: "My feline companion has a poultry intolerance.",
      conversationId: "conv_pets",
      embedding: [1, 0, 0],
      eventId: "e_pet",
      occurredAt: "2026-10-01T10:00:00.000Z",
      role: "user",
      sensitivity: "internal",
      sequence: 1,
    },
    {
      content: "We chose PostgreSQL for transactional billing storage.",
      conversationId: "conv_pets",
      embedding: [0, 1, 0],
      eventId: "e_db",
      occurredAt: "2026-10-01T10:01:00.000Z",
      role: "user",
      sensitivity: "internal",
      sequence: 2,
    },
  ]);

  // Zero overlapping keywords: BM25 alone returns nothing, while cosine + RRF ranks e_pet #1.
  assert.deepEqual(index.search("cat chicken allergy"), []);
  const semantic = index.search("cat chicken allergy", {
    queryVector: [0.99, 0.1, 0],
  });
  assert.equal(semantic[0]?.eventId, "e_pet");
  assert.equal(semantic[0]?.score, 1);

  // excludeEventIds filters both lexical and vector hits.
  assert.deepEqual(
    index.search("cat chicken allergy", {
      excludeEventIds: new Set(["e_pet"]),
      queryVector: [1, 0, 0],
    }),
    [],
  );

  // Hybrid RRF boosts turns matching both BM25 and vector over vector-only turns.
  index.upsertConversation("conv_db", [
    {
      content: "Database selection notes without naming the engine.",
      conversationId: "conv_db",
      embedding: [0, 1, 0],
      eventId: "e_db_vec_only",
      occurredAt: "2026-10-02T10:00:00.000Z",
      role: "user",
      sensitivity: "internal",
      sequence: 1,
    },
  ]);
  const hybrid = index.search("PostgreSQL billing", {
    queryVector: [0, 1, 0],
  });
  assert.equal(hybrid[0]?.eventId, "e_db");
});

test("upsertConversation updates incrementally, preserves cached embeddings, and removes deleted turns", () => {
  const index = new ConversationRecallIndex();
  const baseDoc = {
    content: "Keep launch spend under 4,750 pounds.",
    conversationId: "conv_1",
    eventId: "e1",
    occurredAt: "2026-10-01T00:00:00.000Z",
    role: "user",
    sensitivity: "internal" as const,
    sequence: 1,
  };
  const secondDoc = {
    content: "Venue shortlist includes Leeds and York.",
    conversationId: "conv_1",
    eventId: "e2",
    occurredAt: "2026-10-01T00:01:00.000Z",
    role: "user",
    sensitivity: "internal" as const,
    sequence: 2,
  };

  index.upsertConversation("conv_1", [baseDoc, secondDoc]);
  assert.equal(index.unembeddedDocuments("conv_1").length, 2);
  assert.equal(index.setEmbeddings("conv_1", new Map([["e1", [1, 0, 0]]])), 1);
  assert.deepEqual(
    index.unembeddedDocuments("conv_1").map((doc) => doc.eventId),
    ["e2"],
  );

  // Upserting without passing embeddings preserves e1's cached vector, clears edited e2, and adds e3.
  index.upsertConversation("conv_1", [
    baseDoc,
    { ...secondDoc, content: "Venue updated to Sheffield." },
    {
      content: "Catering deadline is Friday.",
      conversationId: "conv_1",
      eventId: "e3",
      occurredAt: "2026-10-01T00:02:00.000Z",
      role: "user",
      sensitivity: "internal",
      sequence: 3,
    },
  ]);
  assert.equal(index.size, 3);
  assert.deepEqual(
    index
      .unembeddedDocuments("conv_1")
      .map((doc) => doc.eventId)
      .sort(),
    ["e2", "e3"],
  );
  assert.equal(
    index.search("completely unrelated words", { queryVector: [1, 0, 0] })[0]
      ?.eventId,
    "e1",
  );
  assert.deepEqual(index.search("Leeds York"), []);
  assert.equal(index.search("Sheffield")[0]?.eventId, "e2");

  // Removing e3 via upsert drops it while keeping e1 and e2.
  index.upsertConversation("conv_1", [
    baseDoc,
    { ...secondDoc, content: "Venue updated to Sheffield." },
  ]);
  assert.equal(index.size, 2);
  assert.deepEqual(index.search("Catering deadline"), []);
});

test("Wave B: adaptive BM25 minimumTermCoverage hits on >15-term prompts and recall applies recency decay", () => {
  const index = new ConversationRecallIndex();
  index.upsertConversation("conv_old", [
    {
      content: "Launch budget ceiling is 4,750 pounds for Yorkshire venue.",
      conversationId: "conv_old",
      eventId: "e_old",
      occurredAt: "2026-01-01T10:00:00.000Z",
      role: "user",
      sensitivity: "internal",
      sequence: 1,
    },
  ]);
  index.upsertConversation("conv_new", [
    {
      content: "Launch budget ceiling is 5,200 pounds for Yorkshire venue.",
      conversationId: "conv_new",
      eventId: "e_new",
      occurredAt: "2026-09-25T10:00:00.000Z",
      role: "user",
      sensitivity: "internal",
      sequence: 1,
    },
  ]);

  // Long prompt (>15 distinct non-stop terms) where only 2 terms ("launch", "budget") match.
  const longQuery =
    "Thinking carefully through our upcoming autumn roadmap milestones, stakeholder reviews, marketing timeline, engineering velocity, design mockups, vendor contracts, travel arrangements, catering options, and launch budget assumptions";
  const hits = index.search(longQuery, {
    asOf: "2026-09-28T10:00:00.000Z",
    limit: 5,
  });
  assert.equal(
    hits.length,
    2,
    "Long prompt (>15 terms) still hits via adaptive minimumTermCoverage",
  );
  assert.equal(
    hits[0]?.eventId,
    "e_new",
    "Recent turn outranks 267-day-old turn with identical lexical match due to exp(-ageDays/90) decay",
  );
  assert.ok(hits[0]!.score > hits[1]!.score * 5);
});
