import assert from "node:assert/strict";
import test from "node:test";

import type { JsonObject } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import { documentTools } from "../src/main/chat-tools.js";
import { waitForCompanionAnswer } from "../src/main/companion-answer-wait.js";
import {
  normalizeCompanionChatRoute,
  toCompanionConversationDetail,
} from "../src/main/companion-bridge.js";
import {
  hasPrefetchedKeyFactsV1,
  planQuickEverydayPublicPrefetchV1,
  planQuickWeatherFastPathV1,
} from "../src/main/everyday-public-prefetch.js";
import type { FounderConversationView } from "../src/main/founder-runtime-types.js";
import { withLeanDocumentTools } from "../src/main/lean-document-tools.js";
import {
  accountHasNativeWebSearch,
  requestTextAllowsNativeWebSearch,
  turnAllowsNativeWebSearch,
} from "../src/main/native-web-search.js";
import { buildWeatherTools } from "../src/main/weather-tools.js";

test("an account searches for itself only when the turn holds nothing private", () => {
  const open = {
    attachmentCount: 0,
    codingSessionActive: false,
    earlierToolNames: ["web.search", "weather.forecast"],
    googleWorkspaceIsolated: false,
    isPrivate: false,
    webAllowedWithoutAsking: true,
  };
  assert.equal(turnAllowsNativeWebSearch(open), true);
  assert.equal(
    turnAllowsNativeWebSearch({ ...open, hasProjectContext: true }),
    true,
  );
  assert.equal(
    turnAllowsNativeWebSearch({ ...open, hasSavedPersonalContext: true }),
    true,
  );
  for (const change of [
    { attachmentCount: 1 },
    { codingSessionActive: true },
    { googleWorkspaceIsolated: true },
    { isPrivate: true },
    { earlierToolNames: ["web.search", "gmail.search"] },
    { earlierToolNames: ["memory.search"] },
    { intent: "research" },
    { webAllowedWithoutAsking: false },
  ]) {
    assert.equal(
      turnAllowsNativeWebSearch({ ...open, ...change }),
      false,
      JSON.stringify(change),
    );
  }
  assert.equal(accountHasNativeWebSearch("claude-cli"), true);
  assert.equal(accountHasNativeWebSearch("codex-cli"), true);
  for (const other of ["antigravity-cli", "ollama", "openrouter", undefined]) {
    assert.equal(accountHasNativeWebSearch(other), false);
  }
});

test("private or secret text keeps the account's own search off", () => {
  const request = (text: string, level = "internal") =>
    ({
      messages: [{ content: [{ text, type: "text" }], role: "user" }],
      requirements: { effectiveDataClassification: level },
    }) as unknown as Parameters<typeof requestTextAllowsNativeWebSearch>[0];
  const ordinary = "Is Tatton Park open tomorrow?";
  assert.equal(requestTextAllowsNativeWebSearch(request(ordinary)), true);
  for (const level of ["confidential", "restricted"]) {
    assert.equal(
      requestTextAllowsNativeWebSearch(request(ordinary, level)),
      false,
    );
  }
  const secret = `my key is sk-${"a1B2".repeat(10)}`;
  assert.equal(requestTextAllowsNativeWebSearch(request(secret)), false);

  // Owner decision (30 Dec 2026): saved memories and Owner profile stay compatible
  // with provider native search, even when memories mention health or savings facts.
  const withMemoryId = {
    messages: [
      {
        content: [
          {
            text: "Lives in Consett. Dog Mylo. Asthma. Type 1 diabetes. £35,000 in savings.",
            type: "text",
          },
        ],
        id: "memory_profile_123456",
        role: "user",
      },
      { content: [{ text: ordinary, type: "text" }], role: "user" },
    ],
    requirements: { effectiveDataClassification: "internal" },
  } as unknown as Parameters<typeof requestTextAllowsNativeWebSearch>[0];
  assert.equal(requestTextAllowsNativeWebSearch(withMemoryId), true);

  const withMemoryText = {
    messages: [
      {
        content: [
          {
            text: "A remembered fact about the person you are helping, not about you:\nDog Mylo.",
            type: "text",
          },
        ],
        id: "memory_123456",
        role: "user",
      },
      { content: [{ text: ordinary, type: "text" }], role: "user" },
    ],
    requirements: { effectiveDataClassification: "internal" },
  } as unknown as Parameters<typeof requestTextAllowsNativeWebSearch>[0];
  assert.equal(requestTextAllowsNativeWebSearch(withMemoryText), true);

  const withSystemPromptMemory = {
    ...request(ordinary),
    systemPrompt: "Owner profile: Lives in Consett with Maeve and Etta.",
  };
  assert.equal(requestTextAllowsNativeWebSearch(withSystemPromptMemory), true);

  // Secrets/tokens MUST still block native search even inside injected memory messages.
  const withSecretInMemory = {
    messages: [
      {
        content: [{ text: `Backup key ${secret}`, type: "text" }],
        id: "memory_profile_secret",
        role: "user",
      },
      { content: [{ text: ordinary, type: "text" }], role: "user" },
    ],
    requirements: { effectiveDataClassification: "internal" },
  } as unknown as Parameters<typeof requestTextAllowsNativeWebSearch>[0];
  assert.equal(requestTextAllowsNativeWebSearch(withSecretInMemory), false);
});

test("everyday chat gets short document tools that still make every kind of file", () => {
  const full = documentTools(
    {
      create: async () => ({ artifactLocators: [], message: "" }),
      edit: async () => ({ artifactLocators: [], message: "" }),
      read: async () => undefined,
    },
    8_000,
  );
  const lean = withLeanDocumentTools(full);
  assert.deepEqual(
    lean.map((tool) => tool.name),
    full.map((tool) => tool.name),
  );
  const size = (tools: typeof lean) =>
    JSON.stringify(tools.map((tool) => tool.definition)).length;
  assert.ok(size(lean) < size([...full]) * 0.5);
  const schemaOf = (tools: typeof lean) =>
    tools.find((tool) => tool.name === "documents.create")!.definition
      .inputSchema;
  const before = schemaOf([...full]);
  const after = schemaOf(lean);
  const properties = (schema: JsonObject) => schema["properties"] as JsonObject;
  assert.deepEqual(properties(after)["kind"], properties(before)["kind"]);
  assert.deepEqual(after["required"], before["required"]);
  for (const name of ["blocks", "content", "sheets", "slides"]) {
    assert.ok(name in properties(after), name);
  }
});

test("a message typed on the computer waits for the phone's answer", async () => {
  let finish = () => {};
  const operations = new Map([
    [
      "run",
      { execution: { conversationId: "c1" }, source: "companion" as const },
    ],
  ]);
  const completions = new Map([
    [
      "run",
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    ],
  ]);
  let sent = false;
  const waiting = waitForCompanionAnswer({
    completions,
    conversationId: "c1",
    operations,
  }).then(() => {
    sent = true;
  });
  await waitForCompanionAnswer({
    completions,
    conversationId: "c2",
    operations,
  });
  await waitForCompanionAnswer({
    completions,
    conversationId: undefined,
    operations,
  });
  assert.equal(sent, false);
  operations.clear();
  finish();
  await waiting;
  assert.equal(sent, true);
});

test("the wait for a phone's answer gives up in the end", async () => {
  await waitForCompanionAnswer({
    completions: new Map([["run", new Promise(() => {})]]),
    conversationId: "c1",
    operations: new Map([
      ["run", { execution: { conversationId: "c1" }, source: "companion" }],
    ]),
    timeoutMs: 20,
  });
});

test("the phone is told why a question has no finished answer", () => {
  const view = (
    safeErrorCode: string,
    partialText = "",
    errorMessage?: string,
  ): FounderConversationView => ({
    id: "c1",
    messages: [{ content: "Write an essay", id: "u1", role: "user" }],
    pinned: false,
    runs: [
      {
        artifacts: [],
        attemptId: "a1",
        citations: [],
        ...(errorMessage ? { errorMessage } : {}),
        partialText,
        partialTextTruncated: false,
        runId: "r1",
        safeErrorCode,
        status: "retryable",
        unavailableSourceCount: 0,
      },
    ],
    title: "Essay",
    updatedAt: "2026-12-29T10:00:00.000Z",
  });
  const last = (input: FounderConversationView) =>
    toCompanionConversationDetail(input).messages.at(-1)!;
  const stopped = last(view("cancelled", "Durham Cathedral was"));
  assert.equal(stopped.outcome, "stopped");
  assert.equal(
    stopped.content,
    "Durham Cathedral was\n\nYou stopped this answer.",
  );
  assert.equal(last(view("restart_interrupted")).outcome, "interrupted");
  const failed = last(
    view("provider_failed", "", "The account is out of credit."),
  );
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.content, "The account is out of credit.");

  const answered: FounderConversationView = {
    ...view("cancelled"),
    messages: [
      { content: "Write an essay", id: "u1", role: "user" },
      { content: "Done.", id: "a1", role: "assistant" },
    ],
  };
  assert.equal(last(answered).outcome, undefined);
});

const guard = {
  attachedImagesCount: 0,
  classification: "internal" as const,
  codingSessionActive: false,
  conversationFilesCount: 0,
  effectiveChatMode: "chat" as const,
  googleWorkspaceIsolated: false,
  hasActiveCodeWorkspace: false,
  hasExtraTools: false,
  hasSlashExpansion: false,
  heavyWorkflow: false,
  isPrivate: false,
  reviewOnly: false,
  scheduledReadOnly: false,
};

test("opening hours with an exception count unless the evidence is about other days", () => {
  const plan = planQuickEverydayPublicPrefetchV1({
    ...guard,
    prompt: "Is Cragside open tomorrow",
  });
  assert.ok(plan);
  const counts = (evidence: string, nowMs = Date.UTC(2026, 11, 29, 12)) =>
    hasPrefetchedKeyFactsV1(plan, [`Cragside. ${evidence}`], { nowMs });
  for (const evidence of [
    "Open daily 10am-5pm except Christmas Day",
    "Open every day 10am-5pm except Christmas Day and Boxing Day",
    "Open daily 9am-5pm, except bank holidays",
    "Open 10am-4pm every day except Mondays",
    "Open daily 10am-5pm excluding Christmas Day",
    "Open daily 10am-5pm apart from Christmas Day",
    "Open daily 10am-5pm except 25 December when we are closed",
    "Closed 24 December, reopens 2 January",
  ]) {
    assert.equal(counts(evidence), true, evidence);
  }
  assert.equal(
    counts(
      "Open daily 10am-5pm except 25 December when we are closed",
      Date.UTC(2026, 11, 24, 12),
    ),
    true,
  );
  for (const evidence of [
    "Closed 5-20 January for maintenance, reopens 21 January",
    "Closed for maintenance from 5 January, reopening 1 February 2027",
  ]) {
    assert.equal(counts(evidence), false, evidence);
  }
  assert.equal(
    counts(
      "Closed 24-26 December and reopens 27 December",
      Date.UTC(2026, 11, 18, 12),
    ),
    false,
  );
});

test("well-known places keep the quick route and people's names stay private", () => {
  const weather = (place: string) =>
    planQuickWeatherFastPathV1({
      ...guard,
      prompt: `weather in ${place} tomorrow`,
    });
  for (const place of [
    "Hyde Park",
    "Tatton Park",
    "Haddon Hall",
    "Box Hill",
    "Notting Hill",
    "Bethnal Green",
    "Colwyn Bay",
    "Barry Island",
    "Cape Town",
  ]) {
    assert.ok(weather(place), place);
  }
  for (const name of [
    "Gemma Woods",
    "Zoe Hill",
    "Priya Park",
    "Mohammed Hall",
    "Natalie Wood",
  ]) {
    assert.equal(weather(name), undefined, name);
  }
});

test("weather finds a county by its main town and a place by its area", async () => {
  const looked: string[] = [];
  const place = (name: string, extra: object) => ({
    country: "United Kingdom",
    country_code: "GB",
    feature_code: "PPL",
    latitude: 51,
    longitude: 0,
    name,
    ...extra,
  });
  const [tool] = buildWeatherTools({
    fetchImplementation: async (input) => {
      const url = new URL(String(input));
      if (!url.hostname.startsWith("geocoding")) {
        return new Response("{}", { status: 503 });
      }
      const name = url.searchParams.get("name") ?? "";
      looked.push(name);
      const results =
        name === "Lewisham"
          ? [place("Lewisham", { admin1: "England", admin2: "Greater London" })]
          : name === "Maidstone"
            ? [place("Maidstone", { admin1: "England", admin2: "Kent" })]
            : [];
      return new Response(JSON.stringify({ results }), { status: 200 });
    },
  });
  for (const location of ["Kent", "Lewisham, London"]) {
    const result = await tool!.execute(
      { location, preferredCountryCode: "GB" },
      undefined,
    );
    assert.doesNotMatch(result.content, /Could not find/u, location);
  }
  assert.ok(looked.includes("Maidstone"));
  assert.ok(looked.includes("Lewisham"));
});

test("Fix 4: rtRestoredCitations keeps saved public URL, title, and claim when receipts/loop sources are absent", async () => {
  const { rtRestoredCitations } =
    await import("../src/main/founder-runtime-executions.js");
  const fakeCtx = {
    state: {
      ChatLoopRunStoreV1: class {
        eventsForConversation() {
          return [];
        }
      },
      PublicEvidenceReceiptStoreV1: class {
        verifiedSourcesForParent() {
          return [];
        }
      },
      localState: {},
      session: {
        scope: {
          tenantId: "t1",
          userId: "u1",
          workspaceId: "w1",
        },
      },
      verifiedPublicChatLoopSourcesForParentV1: () => [],
      workspaceFileRuntime: { resolveCitation: () => undefined },
    },
  } as unknown as Parameters<typeof rtRestoredCitations>[0];
  const run = {
    conversationId: "conv_replay",
    request: { inputClassification: "public" },
    runId: "run_replay",
    status: "completed",
    userEventDigest: "dig",
    userEventId: "evt_u1",
  } as unknown as Parameters<typeof rtRestoredCitations>[1];
  const attempt = {
    attemptId: "att_1",
    sourceLocators: [
      {
        checksum: "chk_1",
        displayLocator: "https://www.alnwickcastle.com/visit/dogs",
        kind: "public_web",
        sourceId: "web_replay_1",
        versionId: "v1",
      },
    ],
    status: "completed",
    taskId: "task_1",
  } as unknown as Parameters<typeof rtRestoredCitations>[2];

  const restored = rtRestoredCitations(
    fakeCtx,
    run,
    attempt,
    [],
    [
      {
        claim: "Only assistance dogs are admitted inside Alnwick Castle.",
        classification: "public",
        locator: "https://www.alnwickcastle.com/visit/dogs",
        sourceId: "web_replay_1",
        title: "Alnwick Castle Dogs",
      },
    ],
  );
  assert.equal(restored.length, 1);
  assert.equal(
    restored[0]?.locator,
    "https://www.alnwickcastle.com/visit/dogs",
  );
  assert.equal(restored[0]?.title, "Alnwick Castle Dogs");
  assert.equal(
    restored[0]?.claim,
    "Only assistance dogs are admitted inside Alnwick Castle.",
  );
});

test("normalizeCompanionChatRoute splits embedded direct: provider and model IDs safely", () => {
  const teyrinFree = normalizeCompanionChatRoute({
    prompt: "Compare MacBooks",
    routeId: "direct:teyrin:nemotron-3.5-lightning-free",
  });
  assert.equal(teyrinFree.routeId, "teyrin");
  assert.equal(teyrinFree.modelId, "nemotron-3.5-lightning-free");

  const openRouterSlash = normalizeCompanionChatRoute({
    prompt: "Draft note",
    routeId: "direct:openrouter:mistralai/mistral-5-flash",
  });
  assert.equal(openRouterSlash.routeId, "openrouter");
  assert.equal(openRouterSlash.modelId, "mistralai/mistral-5-flash");

  const bogus = normalizeCompanionChatRoute({
    modelId: "should-drop",
    prompt: "Hello",
    routeId: "direct:bogus:model-x",
  });
  assert.equal(bogus.routeId, "auto");
  assert.equal(bogus.modelId, undefined);

  const normal = normalizeCompanionChatRoute({
    modelId: "gpt-5",
    prompt: "Hello",
    routeId: "openai",
  });
  assert.equal(normal.routeId, "openai");
  assert.equal(normal.modelId, "gpt-5");
});
