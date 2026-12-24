import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTEXT_CONTRACT_VERSION,
  type ApplicationCacheIdentity,
  type ContextCompileRequest,
  type ContextItem,
  type ContextScope,
  type ConversationMessage,
} from "@teyrin/contracts";

import {
  ApplicationCache,
  ContextCompiler,
  ContextEngineError,
  ContextTelemetryLedger,
  ConversationEventStore,
  ProviderPromptCacheLedger,
  decideProviderPromptCache,
  estimateTokens,
  truncateToTokenBudget,
} from "./index.js";

const NOW = "2026-08-11T12:00:00.000Z";
const scope: ContextScope = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
};

function message(content: string): ConversationMessage {
  return {
    content,
    role: "user",
    sensitivity: "internal",
    sourcePointers: [
      { locator: "page:3", sourceId: "source_1", versionId: "revision_1" },
    ],
    sourceTrust: "user",
  };
}

function item(
  id: string,
  layer: ContextItem["layer"],
  content: string,
  options: Partial<ContextItem> = {},
): ContextItem {
  return {
    content,
    id,
    layer,
    occurredAt: NOW,
    provenanceScore: 0.9,
    relevance: 0.9,
    required: false,
    scope,
    sensitivity: "internal",
    sourcePointers: [],
    ...options,
  };
}

function compileRequest(
  items: readonly ContextItem[],
  budgetTokens = 500,
): ContextCompileRequest {
  return {
    asOf: NOW,
    budgetTokens,
    contractVersion: CONTEXT_CONTRACT_VERSION,
    items,
    rawCandidateTokens: items.reduce(
      (total, candidate) => total + estimateTokens(candidate.content),
      0,
    ),
    scope,
    taskId: "task_1",
  };
}

test("keeps immutable conversation history while projections and checkpoints evolve", () => {
  const store = new ConversationEventStore({ now: () => new Date(NOW) });
  const first = store.addMessage(
    scope,
    "conversation_1",
    message("Use revision P02."),
  );
  const second = store.addMessage(
    scope,
    "conversation_1",
    message("Issue the drawing Friday."),
  );
  const checkpoint = store.createCheckpoint(scope, "conversation_1", {
    decisions: ["Use revision P02"],
    endSequence: 2,
    namedEntities: ["P02"],
    startSequence: 1,
    summariser: { model: "model-neutral", version: "1" },
    summary: "The drawing uses P02 and is due Friday.",
    unresolvedCommitments: ["Issue drawing"],
  });

  assert.deepEqual(checkpoint.eventIds, [first.id, second.id]);
  assert.equal(checkpoint.sourcePointers[0]?.sourceId, "source_1");
  assert.equal(store.verifyEventChain(scope, "conversation_1"), true);

  store.correctMessage(
    scope,
    "conversation_1",
    first.id,
    message("Use revision P03."),
    "The source was revised.",
  );
  assert.deepEqual(
    store
      .project(scope, "conversation_1")
      .map((entry) => entry.message.content),
    ["Use revision P03.", "Issue the drawing Friday."],
  );
  assert.equal(
    store.checkpoints(scope, "conversation_1")[0]?.status,
    "invalidated",
  );
  assert.equal(store.events(scope, "conversation_1").length, 3);
  assert.equal(store.verifyEventChain(scope, "conversation_1"), true);

  store.deleteMessage(
    scope,
    "conversation_1",
    second.id,
    "No longer required.",
  );
  assert.deepEqual(
    store
      .recentWindow(scope, "conversation_1", 10)
      .map((entry) => entry.message.content),
    ["Use revision P03."],
  );
  assert.throws(
    () =>
      store.createCheckpoint(scope, "conversation_1", {
        decisions: [],
        endSequence: 99,
        namedEntities: [],
        startSequence: 1,
        summariser: { model: "model-neutral", version: "1" },
        summary: "Invalid range",
        unresolvedCommitments: [],
      }),
    /range/,
  );
});

test("compiles deterministic scoped packages under a hard budget", () => {
  const compiler = new ContextCompiler();
  const candidates = [
    item("policy", "system_policy", "Never bypass permissions.", {
      required: true,
    }),
    item("task", "task_state", "Prepare the approved drawing report.", {
      required: true,
    }),
    item("memory", "memory", "The founder prefers concise summaries."),
    item("source", "source_evidence", "Revision P03 is approved.", {
      permissionStatus: "active",
      sourcePointers: [{ locator: "page:3", sourceId: "source_1" }],
    }),
    item("revoked", "source_evidence", "Leaked drawing content.", {
      permissionStatus: "revoked",
    }),
    item("other_tenant", "memory", "This must never cross the boundary.", {
      scope: { ...scope, tenantId: "tenant_2" },
    }),
  ];
  const request = compileRequest(candidates, 180);
  const first = compiler.compile(request);
  const second = compiler.compile(request);

  assert.deepEqual(first, second);
  assert.ok(first.metrics.sentTokens <= request.budgetTokens);
  assert.deepEqual(
    first.items.slice(0, 2).map((candidate) => candidate.layer),
    ["system_policy", "task_state"],
  );
  assert.equal(
    first.items.some((candidate) => candidate.id === "revoked"),
    false,
  );
  assert.equal(
    first.items.some((candidate) => candidate.id === "other_tenant"),
    false,
  );
  assert.equal(first.metrics.permissionDeniedItems, 1);
});

test("preserves both sides of a contradiction atomically", () => {
  const compiler = new ContextCompiler();
  const contradiction = [
    item(
      "revision_p02",
      "memory",
      `Revision P02 is current. ${"P02 evidence ".repeat(20)}`,
      {
        contradictionGroup: "drawing_revision",
        required: true,
      },
    ),
    item(
      "revision_p03",
      "source_evidence",
      `Revision P03 supersedes P02. ${"P03 evidence ".repeat(20)}`,
      {
        contradictionGroup: "drawing_revision",
        permissionStatus: "active",
      },
    ),
  ];
  const base = [
    item("policy", "system_policy", "Preserve material conflicts.", {
      required: true,
    }),
    item("task", "task_state", "Resolve the drawing revision.", {
      required: true,
    }),
  ];
  const compiled = compiler.compile(
    compileRequest([...base, ...contradiction], 300),
  );
  assert.deepEqual(
    compiled.items
      .filter(
        (candidate) => candidate.contradictionGroup === "drawing_revision",
      )
      .map((candidate) => candidate.id)
      .sort(),
    ["revision_p02", "revision_p03"],
  );
  assert.throws(
    () => compiler.compile(compileRequest([...base, ...contradiction], 64)),
    ContextEngineError,
  );
});

test("content-addressed application cache rechecks permission and invalidates revisions", () => {
  const cache = new ApplicationCache({ now: () => new Date(NOW) });
  const identity: ApplicationCacheIdentity = {
    contentHash: "a".repeat(64),
    kind: "document_parse",
    sourceId: "source_1",
    sourceVersion: "revision_1",
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
  };
  cache.put(identity, {
    classification: "confidential",
    permissionStatus: "active",
    value: { pages: 12 },
  });
  assert.equal(
    cache.get(identity, { now: NOW, permissionStatus: "active" }).status,
    "hit",
  );
  assert.equal(
    cache.get(identity, { now: NOW, permissionStatus: "revoked" }).status,
    "denied",
  );
  assert.equal(
    cache.get(
      { ...identity, tenantId: "tenant_2" },
      { now: NOW, permissionStatus: "active" },
    ).status,
    "miss",
  );
  assert.equal(
    cache.invalidateSource(scope, identity.sourceId, "source_revision"),
    1,
  );
  assert.equal(
    cache.get(identity, { now: NOW, permissionStatus: "active" }).status,
    "miss",
  );
  assert.deepEqual(cache.metrics(), {
    denied: 1,
    hits: 1,
    invalidations: 1,
    misses: 2,
    writes: 1,
  });
});

test("provider prompt-cache policy is explicit and task-scoped", () => {
  const capability = {
    retentionModes: ["ephemeral", "provider_managed"] as const,
    stickyRouting: true,
    supportsIdenticalResponseCache: true,
    supported: true,
  };
  const policy = {
    allowIdenticalResponseCache: true,
    allowProviderCache: true,
    allowedRoutes: ["reasoner"],
    maxClassification: "internal" as const,
    requireEphemeralRetention: true,
  };
  assert.deepEqual(
    decideProviderPromptCache({
      capability,
      classification: "internal",
      identicalResponse: false,
      policy,
      route: "reasoner",
    }),
    {
      allowed: true,
      reason: "Prompt cache policy passed.",
      retentionMode: "ephemeral",
    },
  );
  assert.equal(
    decideProviderPromptCache({
      capability,
      classification: "confidential",
      identicalResponse: false,
      policy,
      route: "reasoner",
    }).allowed,
    false,
  );
  assert.equal(
    decideProviderPromptCache({
      capability,
      classification: "internal",
      identicalResponse: true,
      policy,
      route: "reasoner",
    }).allowed,
    false,
  );

  const ledger = new ProviderPromptCacheLedger();
  ledger.record({
    cacheablePrefixHash: "b".repeat(64),
    costAvoidedGbp: 0.04,
    createdAt: NOW,
    expiresAt: "2026-08-11T13:00:00.000Z",
    provider: "provider_1",
    readTokens: 1_000,
    retentionMode: "ephemeral",
    route: "reasoner",
    taskId: "task_1",
    tenantId: scope.tenantId,
    userId: scope.userId,
    workspaceId: scope.workspaceId,
    writeTokens: 400,
  });
  assert.equal(ledger.forTask(scope, "task_1").length, 1);
  assert.equal(
    ledger.forTask({ ...scope, userId: "user_2" }, "task_1").length,
    0,
  );
  assert.equal(ledger.invalidate(scope, "task_1", "source revision").length, 1);
});

test("golden long-context compaction reduces load without losing quality anchors", () => {
  const compiler = new ContextCompiler();
  const rawConversation = Array.from({ length: 120 }, (_, index) =>
    item(
      `message_${String(index).padStart(3, "0")}`,
      "recent_conversation",
      `Routine status message ${index}: ${"background detail ".repeat(24)}`,
      { relevance: index > 116 ? 0.9 : 0.05 },
    ),
  );
  const anchors = [
    item(
      "policy",
      "system_policy",
      "Use only permitted sources and cite every claim.",
      {
        required: true,
      },
    ),
    item(
      "task",
      "task_state",
      "Produce the founder readiness report for revision P03.",
      {
        required: true,
      },
    ),
    item(
      "checkpoint",
      "checkpoint",
      "Earlier discussion established the scope and deadline.",
      {
        sourcePointers: [
          { locator: "events:1-117", sourceId: "conversation_1" },
        ],
      },
    ),
    item(
      "approved_source",
      "source_evidence",
      "Revision P03 was approved on 11 August.",
      {
        permissionStatus: "active",
        relevance: 1,
        sourcePointers: [
          { locator: "page:3", sourceId: "source_1", versionId: "P03" },
        ],
      },
    ),
    item(
      "revoked_source",
      "source_evidence",
      "Old confidential revision P01.",
      {
        permissionStatus: "revoked",
        relevance: 1,
      },
    ),
    item("tools", "tool_schema", "read_source(sourceId, versionId)", {
      relevance: 1,
    }),
  ];
  const request = compileRequest([...anchors, ...rawConversation], 900);
  const compacted = compiler.compile(request);

  assert.ok(compacted.metrics.compactionRatio < 0.25);
  assert.ok(compacted.metrics.tokensAvoided > 8_000);
  assert.ok(
    compacted.items.some((candidate) => candidate.id === "approved_source"),
  );
  assert.equal(
    compacted.items.some((candidate) => candidate.id === "revoked_source"),
    false,
  );
  assert.equal(
    compacted.items.find((candidate) => candidate.id === "approved_source")
      ?.sourcePointers[0]?.locator,
    "page:3",
  );

  const telemetry = new ContextTelemetryLedger();
  telemetry.record({
    applicationCache: {
      denied: 0,
      hits: 4,
      invalidations: 0,
      misses: 1,
      writes: 1,
    },
    compile: compacted.metrics,
    estimatedCostAvoidedGbp: 0.09,
    estimatedLatencyAvoidedMs: 1_200,
    occurredAt: NOW,
    promptCacheHit: true,
    qualityDelta: 0,
    scope,
    taskId: "task_1",
  });
  assert.equal(telemetry.forTask(scope, "task_1")[0]?.qualityDelta, 0);
  assert.equal(
    telemetry.forTask({ ...scope, workspaceId: "workspace_2" }, "task_1")
      .length,
    0,
  );
});

test("truncateToTokenBudget returns empty string for empty or non-positive budgets", () => {
  assert.equal(truncateToTokenBudget("some content", 0), "");
  assert.equal(truncateToTokenBudget("some content", -5), "");
  assert.equal(truncateToTokenBudget("some content", Number.NaN), "");
  assert.equal(
    truncateToTokenBudget("some content", Number.POSITIVE_INFINITY),
    "",
  );
  assert.equal(truncateToTokenBudget("", 10), "");
});

test("truncateToTokenBudget returns content unchanged when it already fits", () => {
  const content = "short text";
  assert.equal(truncateToTokenBudget(content, 1_000), content);
});

test("truncateToTokenBudget truncates long text to the token budget", () => {
  const content = "a".repeat(400);
  const result = truncateToTokenBudget(content, 10);
  assert.ok(result.endsWith("…"));
  assert.ok(estimateTokens(result) <= 10);
});

test("truncateToTokenBudget never leaves a lone high surrogate", () => {
  const content = "😀".repeat(20);
  const result = truncateToTokenBudget(content, 7);
  assert.ok(result.endsWith("…"));
  assert.ok(estimateTokens(result) <= 7);
  const body = result.slice(0, -1);
  for (let index = 0; index < body.length; index += 1) {
    const code = body.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = body.charCodeAt(index + 1);
      assert.ok(
        next >= 0xdc00 && next <= 0xdfff,
        "found a lone high surrogate in truncated output",
      );
    }
  }
});
