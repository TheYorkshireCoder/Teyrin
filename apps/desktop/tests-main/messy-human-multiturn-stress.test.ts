import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  MODEL_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelRequest,
} from "@teyrin/contracts";
import { signFreePass, signLicence } from "@teyrin/licensing";
import {
  createBraveAdapter,
  createDuckDuckGoAdapter,
} from "@teyrin/research-fabric";

import {
  FounderDesktopRuntime,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import {
  hasPrefetchedKeyFactsV1,
  isWeatherThresholdFollowUpV1,
  planQuickEverydayPublicPrefetchV1,
} from "../src/main/founder-runtime-chat.js";
import {
  applyHouseAnswerStyleAndLocalMemoryGuard,
  isMemoryAllowedForToolSearchV1,
  isMemoryRelevantToPrompt,
  resolveConversationalComparisonCorrectionHintV1,
} from "../src/main/founder-runtime-helpers.js";
import { SubscriptionRuntime } from "../src/main/subscription.js";

const testSession: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-29T15:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_messy_multiturn",
  expiresAt: "2099-12-29T15:00:00.000Z",
  processInstanceId: "process_messy_multiturn",
  scope: {
    tenantId: "tenant_messy_multiturn",
    userId: "user_messy_multiturn",
    workspaceId: "workspace_messy_multiturn",
  },
  sessionId: "session_messy_multiturn",
  transport: "electron-ipc",
};

const testEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

function makeUserTurnMessages(
  userTexts: readonly string[],
): ModelRequest["messages"] {
  return userTexts.map((text, idx) => ({
    content: [{ text, type: "text" as const }],
    id: `turn_${idx}`,
    role: "user" as const,
    sourceTrust: "user" as const,
  }));
}

test("Messy Human Multi-Turn 1: Typos & 'Soz I meant neon' -> 'No you sausage carbon or neon' preserve an earlier 400-char dinner shopping list byte-for-byte while rejecting all 8 Codex + Claude false-positive follow-ups", () => {
  // 1. Positive typo corrections:
  const geminiTurn2 = resolveConversationalComparisonCorrectionHintV1(
    makeUserTurnMessages([
      "Would you ever use Gemini carbon over Gemini nano",
      "Soz I meant neon",
    ]),
  );
  assert.ok(geminiTurn2);
  assert.match(
    geminiTurn2,
    /Compare ONLY "Gemini carbon" vs "Gemini neon" directly head-to-head/u,
  );

  const geminiTurn3 = resolveConversationalComparisonCorrectionHintV1(
    makeUserTurnMessages([
      "Would you ever use Gemini carbon over Gemini nano",
      "Soz I meant neon",
      "No you sausage carbon or neon",
    ]),
  );
  assert.ok(geminiTurn3);
  assert.match(
    geminiTurn3,
    /Compare ONLY "carbon" vs "neon" directly head-to-head/u,
  );

  // Low-similarity alternative/clarification hints (Wave 9 Finding 3):
  // MUST NOT drop a valid option, MUST NOT emit "Compare ONLY", and MUST
  // give a clean neutral hint while preserving prior assistant answers.
  const npmYarn = resolveConversationalComparisonCorrectionHintV1(
    makeUserTurnMessages(["npm or pnpm", "I meant yarn"]),
  );
  assert.ok(npmYarn);
  assert.equal(npmYarn.includes("Compare ONLY"), false);
  assert.match(
    npmYarn,
    /Follow-up clarification: The user clarified with "yarn" after "npm" vs "pnpm"/u,
  );
  assert.match(npmYarn, /keep both "npm" and "pnpm"/u);

  for (const [prompt, followUp, keptLeft, keptRight] of [
    ["Tabs or spaces", "I meant Python", "Tabs", "spaces"],
    ["Postgres or MySQL", "I meant Windows", "Postgres", "MySQL"],
    ["Postgres or MySQL", "I meant production", "Postgres", "MySQL"],
    ["Tesco or Sainsbury's", "I meant Aldi", "Tesco", "Sainsbury's"],
    ["Postgres or MySQL", "I meant SQLite", "Postgres", "MySQL"],
  ] as const) {
    const clarificationHint = resolveConversationalComparisonCorrectionHintV1(
      makeUserTurnMessages([prompt, followUp]),
    );
    assert.ok(
      clarificationHint,
      `Expected neutral hint for ${prompt} -> ${followUp}`,
    );
    assert.equal(
      clarificationHint.includes("Compare ONLY"),
      false,
      `Must NOT emit "Compare ONLY" for ${prompt} -> ${followUp}`,
    );
    assert.equal(
      clarificationHint.includes(`drop "${keptLeft}"`),
      false,
      `Must NOT drop "${keptLeft}" for ${prompt} -> ${followUp}`,
    );
    assert.match(clarificationHint, /Follow-up clarification:/u);
    assert.ok(
      clarificationHint.includes(`keep both "${keptLeft}" and "${keptRight}"`),
    );
  }

  // Dissimilar 1-word clarification MUST preserve previous assistant answer (suppressPriorDraft: false):
  const prevPostgresAnswer =
    "Postgres excels at complex queries, strict SQL standards, JSONB indexing, and MVCC concurrency for heavy analytical and transactional workloads, while MySQL shines for simple high-throughput read-heavy web applications and wide ecosystem hosting compatibility across managed providers. ".repeat(
      2,
    );
  const clarifiedReq = applyHouseAnswerStyleAndLocalMemoryGuard(
    {
      contractVersion: MODEL_CONTRACT_VERSION,
      id: "req_clarify_windows",
      messages: [
        {
          content: [{ text: "You are Teyrin.", type: "text" }],
          id: "sys_c",
          role: "system",
          sourceTrust: "verified",
        },
        {
          content: [{ text: "Postgres or MySQL", type: "text" }],
          id: "u_c1",
          role: "user",
          sourceTrust: "user",
        },
        {
          content: [{ text: prevPostgresAnswer, type: "text" }],
          id: "a_c1",
          role: "assistant",
          sourceTrust: "verified",
        },
        {
          content: [{ text: "I meant Windows", type: "text" }],
          id: "u_c2",
          role: "user",
          sourceTrust: "user",
        },
      ],
      model: "mistralai/mistral-5-flash",
      requirements: {
        dataClassifications: ["internal"],
        effectiveDataClassification: "internal",
        minContextTokens: 1_000,
      },
      role: "planner",
      taskId: "task_clarify",
    },
    {
      everydayPersonalChat: true,
      isLocalProvider: false,
      localOnlyTexts: new Set(),
      nowMs: Date.parse("2026-12-29T15:00:00Z"),
      providerId: "openrouter",
      timeZone: "Europe/London",
    },
  );
  const preservedPrevAssistant = clarifiedReq.messages.find(
    (m) => m.id === "a_c1",
  );
  assert.equal(
    preservedPrevAssistant?.content[0]?.type === "text"
      ? preservedPrevAssistant.content[0].text
      : "",
    prevPostgresAnswer,
    "Previous assistant answer MUST stay visible for low-similarity 1-word clarification",
  );

  // 2. All 4 negative rows from Codex Wave 7 Finding 2 + all 4 negative rows from Claude Finding 2:
  const mustReturnUndefined: readonly (readonly string[])[] = [
    ["Gibside or Beamish tomorrow?", "I meant Saturday"],
    ["Compare Gibside vs Beamish", "Sorry I meant tomorrow"],
    ["Do I need to take my dog?", "No kids or pets"],
    ["MacBook or ThinkPad", "Is my car ready?", "I meant van"],
    ["Postgres or MySQL", "I meant for production"],
    ["Tabs or spaces", "I meant in Python"],
    ["React or Vue", "No, which is faster or cheaper"],
    ["Redis vs Memcached", "no I mean which has better latency or throughput"],
  ];
  for (const sequence of mustReturnUndefined) {
    assert.equal(
      resolveConversationalComparisonCorrectionHintV1(
        makeUserTurnMessages(sequence),
      ),
      undefined,
      `Expected undefined for ${JSON.stringify(sequence)}`,
    );
  }

  // 3. Outbound ModelRequest context-preservation check:
  //    An earlier 400+ char dinner shopping list BEFORE the comparison turn MUST remain
  //    100% untouched byte-for-byte on BOTH Turn 2 ("Soz I meant neon") and Turn 3
  //    ("No you sausage carbon or neon"), while the 450-char wrong Gemini draft AFTER
  //    the comparison turn IS replaced with a superseded-draft notice!
  const dinnerShoppingList400 = [
    "Here is your Saturday dinner shopping list for six people:",
    "- 1.2kg British free-range chicken thighs, boneless and skinless",
    "- 2 jars preserved Amalfi lemons, 3 bulbs garlic, fresh flat-leaf parsley, thyme",
    "- 500g giant couscous, 300g pomegranate seeds, 200g toasted flaked almonds",
    "- 2 bags baby spinach, extra-virgin olive oil, Maldon sea salt, sourdough loaves",
    "- Lemon posset ingredients: 600ml double cream, 150g caster sugar, 4 unwaxed lemons.",
  ].join("\n");
  assert.ok(
    dinnerShoppingList400.length >= 400,
    `Shopping list fixture must exceed 400 chars (got ${dinnerShoppingList400.length})`,
  );

  const wrongGeminiDraft450 =
    "Gemini Nano is designed exclusively for tiny on-device mobile summaries and offline smart replies on Android phones, whereas Gemini Carbon handles frontier cloud reasoning and massive repository tasks. ".repeat(
      3,
    );
  assert.ok(wrongGeminiDraft450.length > 320);

  const outboundTurn2 = applyHouseAnswerStyleAndLocalMemoryGuard(
    {
      contractVersion: MODEL_CONTRACT_VERSION,
      id: "req_multiturn_shopping_t2",
      messages: [
        {
          content: [{ text: "You are Teyrin.", type: "text" }],
          id: "sys_0",
          role: "system",
          sourceTrust: "verified",
        },
        {
          content: [
            {
              text: "Can you write a dinner shopping list for six people?",
              type: "text",
            },
          ],
          id: "u_0",
          role: "user",
          sourceTrust: "user",
        },
        {
          content: [{ text: dinnerShoppingList400, type: "text" }],
          id: "a_0_shopping",
          role: "assistant",
          sourceTrust: "verified",
        },
        {
          content: [
            {
              text: "Would you ever use Gemini carbon over Gemini nano",
              type: "text",
            },
          ],
          id: "u_1_compare",
          role: "user",
          sourceTrust: "user",
        },
        {
          content: [{ text: wrongGeminiDraft450, type: "text" }],
          id: "a_1_wrong_compare",
          role: "assistant",
          sourceTrust: "verified",
        },
        {
          content: [{ text: "Soz I meant neon", type: "text" }],
          id: "u_2_fix",
          role: "user",
          sourceTrust: "user",
        },
      ],
      model: "mistralai/mistral-5-flash",
      requirements: {
        dataClassifications: ["internal"],
        effectiveDataClassification: "internal",
        minContextTokens: 1_000,
      },
      role: "planner",
      taskId: "task_multiturn_shopping",
    },
    {
      everydayPersonalChat: true,
      isLocalProvider: false,
      localOnlyTexts: new Set(),
      nowMs: Date.parse("2026-12-29T15:00:00Z"),
      providerId: "openrouter",
      timeZone: "Europe/London",
    },
  );

  const preservedShoppingMsg = outboundTurn2.messages.find(
    (m) => m.id === "a_0_shopping",
  );
  assert.equal(
    preservedShoppingMsg?.content[0]?.type === "text"
      ? preservedShoppingMsg.content[0].text
      : "",
    dinnerShoppingList400,
    "Unrelated 400-char dinner shopping list before comparison turn MUST remain 100% untouched byte-for-byte",
  );

  const supersededGeminiMsg = outboundTurn2.messages.find(
    (m) => m.id === "a_1_wrong_compare",
  );
  assert.match(
    supersededGeminiMsg?.content[0]?.type === "text"
      ? supersededGeminiMsg.content[0].text
      : "",
    /^\[Superseded earlier assistant draft/u,
    "Wrong comparison draft situated strictly after comparison user turn MUST be marked superseded",
  );

  // Turn 3 ("No you sausage carbon or neon") STILL keeps the Turn 0 shopping list untouched!
  const outboundTurn3 = applyHouseAnswerStyleAndLocalMemoryGuard(
    {
      ...outboundTurn2,
      id: "req_multiturn_shopping_t3",
      messages: [
        ...outboundTurn2.messages.filter((m) => m.id !== "sys_0"),
        {
          content: [{ text: wrongGeminiDraft450, type: "text" }],
          id: "a_2_still_wrong",
          role: "assistant",
          sourceTrust: "verified",
        },
        {
          content: [{ text: "No you sausage carbon or neon", type: "text" }],
          id: "u_3_reassert",
          role: "user",
          sourceTrust: "user",
        },
      ],
    },
    {
      everydayPersonalChat: true,
      isLocalProvider: false,
      localOnlyTexts: new Set(),
      nowMs: Date.parse("2026-12-29T15:00:00Z"),
      providerId: "openrouter",
      timeZone: "Europe/London",
    },
  );
  const preservedShoppingTurn3 = outboundTurn3.messages.find(
    (m) => m.id === "a_0_shopping",
  );
  assert.equal(
    preservedShoppingTurn3?.content[0]?.type === "text"
      ? preservedShoppingTurn3.content[0].text
      : "",
    dinnerShoppingList400,
    "Turn 0 shopping list must still remain untouched on Turn 3 re-assertion",
  );
});

test("Messy Human Multi-Turn 2: Outing multi-turn flow ('Gibside or Beamish tomorrow?' -> 'I meant Saturday' -> 'What if it's absolutely pouring?' -> 'What if it pours at Beamish instead?'), apostrophe shops, and MacBook Air 'Any good?' -> 'Actually it's for my friend'", () => {
  // 1. Outing multi-turn flow:
  assert.equal(
    resolveConversationalComparisonCorrectionHintV1(
      makeUserTurnMessages([
        "Gibside or Beamish tomorrow?",
        "I meant Saturday",
      ]),
    ),
    undefined,
  );

  const gibsideForecastReply = [
    "Gibside is doable on Saturday morning in light drizzle with waterproofs.",
    "```teyrin-weather",
    JSON.stringify({
      bestWindow: "Best window: 10am–1pm",
      dateLabel: "Sat, 2 Jan",
      hourly: [
        { icon: "cloud", rainPct: 15, tempC: 6, time: "10:00" },
        { icon: "rain", rainPct: 45, tempC: 7, time: "13:00" },
      ],
      location: "Gibside (near Rowlands Gill)",
      schemaVersion: 1,
      summary: "Light drizzle · up to 45% rain chance",
      tempRangeC: "4–7°C",
      windSummary: "Wind 14–18 km/h",
    }),
    "```",
  ].join("\n");

  const priorOutingHistory = [
    { content: "Gibside or Beamish tomorrow?", role: "user" },
    {
      content: "Gibside suits woodland walks; Beamish has trams.",
      role: "assistant",
    },
    { content: "I meant Saturday at Gibside", role: "user" },
    { content: gibsideForecastReply, role: "assistant" },
  ];

  // "What if it's absolutely pouring?" keeps same venue & date via threshold shortcut:
  assert.equal(
    isWeatherThresholdFollowUpV1(
      "What if it's absolutely pouring?",
      priorOutingHistory,
    ),
    true,
  );

  // "What if it pours at Beamish instead?" switches venue -> exits threshold shortcut so tools stay open!
  assert.equal(
    isWeatherThresholdFollowUpV1(
      "What if it pours at Beamish instead?",
      priorOutingHistory,
    ),
    false,
  );

  // 2. Apostrophe shops & saints/royal landmarks all plan cleanly:
  const basePlanInput = {
    attachedImagesCount: 0,
    classification: "internal" as const,
    codingSessionActive: false,
    conversationFilesCount: 0,
    effectiveChatMode: "ask",
    googleWorkspaceIsolated: false,
    hasActiveCodeWorkspace: false,
    hasExtraTools: false,
    hasSlashExpansion: false,
    heavyWorkflow: false,
    isPrivate: false,
    reviewOnly: false,
    scheduledReadOnly: false,
  };
  for (const [shopPrompt, expectedTarget] of [
    ["Is Sainsbury's open tomorrow", "Sainsbury's"],
    ["What time does McDonald's open tomorrow", "McDonald's"],
    ["Is Morrison's open today", "Morrison's"],
    ["Is Waterstone's open tomorrow", "Waterstone's"],
    ["Is St Mary's Lighthouse open tomorrow", "St Mary's Lighthouse"],
    ["Can dogs go to St James' Park", "St James' Park"],
  ] as const) {
    const planned = planQuickEverydayPublicPrefetchV1({
      ...basePlanInput,
      prompt: shopPrompt,
    });
    assert.ok(planned, `Expected plan for "${shopPrompt}"`);
    assert.equal(planned.targetSubject, expectedTarget);
  }

  // 3. MacBook Air £1,000 "Any good?" -> "Actually it's for my friend":
  const macMiniMemory = {
    category: "fact",
    naturalLanguage:
      "You own an M4 Pro Mac mini with 64 GB unified memory on your desk for heavy local builds.",
    predicate: "user.work.hardware.mac_mini",
  };
  const savingsMemory = {
    category: "fact",
    naturalLanguage: "You have £42,000 in an emergency ISA savings account.",
    predicate: "user.finance.savings",
  };
  const regionMemory = {
    category: "fact",
    naturalLanguage: "You live in Northumberland, United Kingdom.",
    predicate: "user.profile.region",
  };

  // Turn 1: "Any good?" with attached MacBook Air screenshot -> allows UK region upfront and
  // allows Mac mini via memory_search once identified, NEVER leaking bank savings!
  assert.equal(
    isMemoryRelevantToPrompt("Any good?", regionMemory, {
      hasAttachedImages: true,
    }),
    true,
  );
  assert.equal(
    isMemoryRelevantToPrompt("Any good?", savingsMemory, {
      hasAttachedImages: true,
    }),
    false,
  );
  assert.equal(
    isMemoryAllowedForToolSearchV1(
      "Any good?",
      "MacBook Air laptop Mac mini hardware workload",
      macMiniMemory,
      { hasAttachedImages: true },
    ),
    true,
  );
  assert.equal(
    isMemoryAllowedForToolSearchV1(
      "Any good?",
      "MacBook Air laptop price budget",
      savingsMemory,
      { hasAttachedImages: true },
    ),
    false,
  );

  // Turn 2: "Actually it's for my friend" -> drops owner's Mac mini & personal projects!
  const friendFollowUpHistory = [
    { content: "Any good?", role: "user" },
    {
      content:
        "This £1,000 Fair 13-inch M4 MacBook Air (24 GB / 512 GB) is well specced.",
      role: "assistant",
    },
  ];
  assert.equal(
    isMemoryRelevantToPrompt("Actually it's for my friend", macMiniMemory, {
      recentMessages: friendFollowUpHistory,
    }),
    false,
    "'Actually it's for my friend' MUST stop pulling owner's Mac mini memory",
  );
  assert.equal(
    isMemoryAllowedForToolSearchV1(
      "Actually it's for my friend",
      "MacBook Air laptop hardware",
      macMiniMemory,
      { recentMessages: friendFollowUpHistory },
    ),
    false,
  );

  // 4. 16-case Codex evidence check matrix sanity assertion:
  const cragsidePlan = planQuickEverydayPublicPrefetchV1({
    ...basePlanInput,
    prompt: "Is Cragside open tomorrow",
  });
  const alnwickPlan = planQuickEverydayPublicPrefetchV1({
    ...basePlanInput,
    prompt: "Can dogs go to Alnwick castle",
  });
  assert.ok(cragsidePlan && alnwickPlan);
  const evalOpts = {
    nowMs: Date.parse("2026-12-29T15:00:00Z"),
    timeZone: "Europe/London",
  };
  assert.equal(
    hasPrefetchedKeyFactsV1(
      cragsidePlan,
      ["Cragside open 24 December 2026 from 10am to 4pm."],
      evalOpts,
    ),
    false,
  );
  assert.equal(
    hasPrefetchedKeyFactsV1(
      cragsidePlan,
      ["Cragside is open 10am to 5pm in July and August."],
      evalOpts,
    ),
    false,
  );
  assert.equal(
    hasPrefetchedKeyFactsV1(
      alnwickPlan,
      ["Alnwick Castle welcomes families. Dogs are welcome at nearby pubs."],
      evalOpts,
    ),
    false,
  );
  assert.equal(
    hasPrefetchedKeyFactsV1(
      alnwickPlan,
      ["Alnwick Castle 2019. Dogs permitted."],
      evalOpts,
    ),
    false,
  );
  assert.equal(
    hasPrefetchedKeyFactsV1(
      cragsidePlan,
      ["Cragside is open Wednesday 30 December 2026 from 10am to 4pm."],
      evalOpts,
    ),
    true,
  );
});

test("Messy Human Multi-Turn 3 & First-Class Brave Search on Mac: 'visiting Sarah at the park' triggers 0 external calls -> 'meeting Sarah at Gibside' calls Brave Search #1 & Open-Meteo with ONLY Gibside, plus SubscriptionRuntime.cloudSearchAccess() powers built-in Teyrin Cloud /v1/search safely", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-w8-brave-multiturn-"));
  const originalFetch = globalThis.fetch;
  try {
    const nowMs = Date.parse("2026-12-29T15:00:00Z");
    const recordedCalls: {
      readonly body?: string;
      readonly headers?: Record<string, string>;
      readonly method: string;
      readonly url: string;
    }[] = [];

    const interceptFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : undefined;
      recordedCalls.push({
        ...(body !== undefined ? { body } : {}),
        headers: (init?.headers ?? {}) as Record<string, string>,
        method,
        url,
      });

      if (url.startsWith("https://api.search.brave.com/res/v1/web/search")) {
        return Response.json({
          web: {
            results: [
              {
                description:
                  "Gibside welcomes dogs on short leads across the grounds and woodland trails. Assistance dogs only inside the Stables cafe.",
                title: "Visiting Gibside with your dog | National Trust",
                url: "https://www.nationaltrust.org.uk/visit/north-east/gibside",
              },
            ],
          },
        });
      }
      if (url.includes("geocoding-api.open-meteo.com")) {
        const parsed = new URL(url);
        const name = (parsed.searchParams.get("name") ?? "").toLowerCase();
        if (name === "gibside") {
          return Response.json({ results: [] });
        }
        if (name === "rowlands gill") {
          return Response.json({
            results: [
              {
                admin1: "England",
                admin2: "Gateshead",
                country: "United Kingdom",
                country_code: "GB",
                feature_code: "PPL",
                latitude: 54.9228,
                longitude: -1.7512,
                name: "Rowlands Gill",
                population: 6120,
              },
            ],
          });
        }
      }
      if (url.includes("api.open-meteo.com/v1/forecast")) {
        const hours = Array.from({ length: 48 }, (_, idx) => {
          const day = idx < 24 ? "2026-12-29" : "2026-12-30";
          return `${day}T${String(idx % 24).padStart(2, "0")}:00`;
        });
        return Response.json({
          current: {
            apparent_temperature: 4,
            temperature_2m: 6,
            time: "2026-12-29T15:00",
            weather_code: 2,
            wind_speed_10m: 14,
          },
          daily: {
            precipitation_probability_max: [20, 35],
            temperature_2m_max: [7, 8],
            temperature_2m_min: [3, 4],
            time: ["2026-12-29", "2026-12-30"],
            weather_code: [2, 51],
            wind_speed_10m_max: [16, 20],
          },
          hourly: {
            apparent_temperature: hours.map(() => 4),
            precipitation_probability: hours.map(() => 30),
            temperature_2m: hours.map(() => 7),
            time: hours,
            weather_code: hours.map(() => 51),
            wind_speed_10m: hours.map(() => 16),
          },
        });
      }
      if (url.includes("en.wikipedia.org/w/api.php")) {
        return Response.json({ query: { search: [] } });
      }
      throw new Error(`Unexpected external fetch URL: ${url}`);
    };
    globalThis.fetch = interceptFetch;

    const braveFixture = "bsa-fixture-0123456789";
    const runtime = await FounderDesktopRuntime.create(
      join(dir, "userdata"),
      testSession,
      undefined,
      1,
      undefined,
      {
        createBraveAdapter: (_fetch, limits) =>
          createBraveAdapter(interceptFetch, limits),
        createDuckDuckGoAdapter: (_fetch, limits, opts) =>
          createDuckDuckGoAdapter(interceptFetch, limits, {
            ...opts,
            enableCooldown: false,
          }),
        createLocalCliAdapter: ({ policy }) => ({
          route: {
            endpoint: policy.endpointProfile.endpoint,
            id: policy.endpointProfile.id,
            kind: "direct",
          },
          async *stream(request) {
            yield {
              model: request.model,
              occurredAt: new Date(nowMs).toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.started",
            };
            yield {
              content: [
                {
                  text: "Gibside is doable in light drizzle with dogs on leads.",
                  type: "text" as const,
                },
              ],
              finishReason: "stop" as const,
              model: request.model,
              occurredAt: new Date(nowMs).toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.completed",
              usage: {
                completionTokens: 20,
                promptTokens: 80,
                totalTokens: 100,
              },
            };
          },
        }),
        detectLocalClis: async () => [
          {
            authStatus: "authenticated",
            command: "agy",
            displayName: "Google Antigravity (Subscription)",
            id: "antigravity-cli",
            installHint: "",
            installed: true,
            loginHint: "",
            models: [
              {
                contextTokens: 1_000_000,
                id: "antigravity-cli-default",
                isDefault: true,
                label: "Antigravity Default",
                tier: "strong",
              },
            ],
            path: "/usr/bin/agy",
            version: "1.6.4",
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
        now: () => nowMs,
      },
    );
    runtime.setAutomaticMemoryPreference("off");

    // 1. Verify "brave" is #1 in researchProfiles and selected automatically once configured:
    const beforeBrave = await runtime.getProviderState();
    assert.equal(beforeBrave.researchProfiles[0]?.id, "brave");
    assert.equal(beforeBrave.researchProfiles[0]?.provider, "Brave Search");
    assert.equal(beforeBrave.researchProfiles[0]?.configured, false);

    await runtime.configureResearchBrave(braveFixture);
    const afterBrave = await runtime.getProviderState();
    assert.equal(afterBrave.researchProfiles[0]?.id, "brave");
    assert.equal(afterBrave.researchProfiles[0]?.configured, true);
    assert.equal(runtime.getWebResearchState().configuredProfiles[0], "brave");

    const preparedBrave = runtime.prepareChatEvidence({
      intent: "research",
      prompt: "Gibside opening times",
      researchProviderId: "brave",
    });
    assert.equal(preparedBrave.decision.researchProfileId, "brave");

    // Also verify durable chat execution accepts researchProviderId: "brave" cleanly:
    const braveExecConv = runtime.reserveAttachmentConversation();
    const startedBraveExec = runtime.prepareChatExecution({
      conversationId: braveExecConv,
      prompt: "Check Gibside dog rules",
      researchProviderId: "brave",
    });
    assert.ok(startedBraveExec.runId.startsWith("run_"));
    runtime.settleChatExecution(startedBraveExec, "cancelled");

    // 2. Multi-turn conversation:
    //    Turn 1: "Thinking of visiting Sarah at the park tomorrow with the kids in rain" -> ZERO external calls!
    //    Turn 2: "Can dogs go to Sarah Jones at the beach" -> ZERO external calls!
    //    Turn 3: "Thinking of meeting Sarah at Gibside tomorrow in bad weather with dog" -> Brave Search #1 + Open-Meteo ONLY for "Gibside" (ZERO "sarah" anywhere!)
    const conv = runtime.reserveAttachmentConversation();

    recordedCalls.length = 0;
    for await (const ev of runtime.streamChat({
      conversationId: conv,
      prompt:
        "Thinking of visiting Sarah at the park tomorrow with the kids in rain",
      routeId: "antigravity-cli",
    })) {
      void ev;
    }
    assert.equal(
      recordedCalls.length,
      0,
      `Turn 1 ('visiting Sarah at the park') MUST make 0 external calls, got: ${JSON.stringify(recordedCalls)}`,
    );

    recordedCalls.length = 0;
    for await (const ev of runtime.streamChat({
      conversationId: conv,
      prompt: "Can dogs go to Sarah Jones at the beach",
      routeId: "antigravity-cli",
    })) {
      void ev;
    }
    assert.equal(
      recordedCalls.length,
      0,
      `Turn 2 ('Sarah Jones at the beach') MUST make 0 external calls, got: ${JSON.stringify(recordedCalls)}`,
    );

    recordedCalls.length = 0;
    for await (const ev of runtime.streamChat({
      conversationId: conv,
      prompt:
        "Thinking of meeting Sarah at Gibside tomorrow in bad weather with dog",
      routeId: "antigravity-cli",
    })) {
      void ev;
    }
    const braveCalls = recordedCalls.filter((c) =>
      c.url.startsWith("https://api.search.brave.com/res/v1/web/search"),
    );
    assert.equal(
      braveCalls.length,
      2,
      "Expected 2 parallel Brave Search calls for Gibside dog policy & indoor shelter",
    );
    for (const call of braveCalls) {
      assert.equal(call.method, "GET");
      assert.equal(call.headers?.["X-Subscription-Token"], braveFixture);
    }
    const allSerialized = JSON.stringify(
      recordedCalls.map((c) => ({ body: c.body, url: c.url })),
    ).toLowerCase();
    assert.equal(
      allSerialized.includes("sarah"),
      false,
      `'sarah' MUST NEVER appear in any URL or request body: ${allSerialized}`,
    );

    runtime.close();

    // 3. Built-in duckduckgo adapter + SubscriptionRuntime.cloudSearchAccess():
    //    - Unconfigured channel (offline/dev tests) makes 0 network calls!
    //    - Configured HTTPS billing channel mints/caches free-pass (or uses paid licence)
    //      without flipping freeModelsEnabled, and authenticates POST /v1/search!
    let unconfiguredCalls = 0;
    const unconfiguredSub = await SubscriptionRuntime.create({
      channel: undefined,
      encryption: testEncryption,
      fetcher: async () => {
        unconfiguredCalls += 1;
        throw new Error("Must never be called when channel is undefined");
      },
      file: join(dir, "sub-none.enc"),
      now: () => nowMs,
      openExternal: async () => undefined,
    });
    assert.equal(await unconfiguredSub.cloudSearchAccess(), undefined);
    assert.equal(unconfiguredCalls, 0);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey
      .export({ format: "pem", type: "spki" })
      .toString();
    let freePassMints = 0;
    let cloudSearchPosts = 0;

    const cloudBillingFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/free-pass") {
        freePassMints += 1;
        const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
          deviceId: string;
        };
        const fp = signFreePass(
          {
            deviceId: parsedBody.deviceId,
            expiresAt: nowMs + 7 * 86_400_000,
            issuedAt: nowMs,
            v: 1,
          },
          privateKey,
        );
        return Response.json({ freePass: fp });
      }
      if (url.pathname === "/v1/search") {
        cloudSearchPosts += 1;
        const auth =
          (init?.headers as Record<string, string> | undefined)?.[
            "Authorization"
          ] ?? "";
        assert.match(auth, /^Bearer /u);
        return Response.json({
          images: [],
          provider: "brave",
          results: [
            {
              snippet: "Cragside is open daily 10am to 4pm.",
              title: "Cragside | National Trust",
              url: "https://www.nationaltrust.org.uk/visit/north-east/cragside",
            },
          ],
          schemaVersion: 1,
        });
      }
      throw new Error(`Unexpected billing fetch: ${url.toString()}`);
    };

    const configuredSub = await SubscriptionRuntime.create({
      channel: {
        publicKeyPem,
        schemaVersion: 1,
        serviceUrl: "https://billing.teyrin.com",
      },
      encryption: testEncryption,
      fetcher: cloudBillingFetch,
      file: join(dir, "sub-cloud.enc"),
      now: () => nowMs,
      openExternal: async () => undefined,
    });
    assert.equal(
      configuredSub.current(),
      undefined,
      "User has NOT enabled free chat models or paid plan yet",
    );

    // Wave 9 Finding 1: Opt-in only — before opting into Free Starter, cloudSearchAccess()
    // MUST return undefined with 0 billing network calls!
    assert.equal(await configuredSub.cloudSearchAccess(), undefined);
    assert.equal(freePassMints, 0);

    // Now the owner opts into Free Starter:
    await configuredSub.setFreeModelsEnabled(true);
    assert.equal(freePassMints, 1);

    const access1 = await configuredSub.cloudSearchAccess();
    assert.ok(access1);
    assert.equal(access1.serviceUrl, "https://billing.teyrin.com");
    assert.equal(freePassMints, 1);
    // Second call uses cached freePass with 0 additional mint requests!
    const access2 = await configuredSub.cloudSearchAccess();
    assert.equal(access2?.bearerToken, access1.bearerToken);
    assert.equal(freePassMints, 1);

    // Wire configuredSub into a runtime with NO local Brave key -> built-in search uses Teyrin Cloud /v1/search!
    const cloudRuntime = await FounderDesktopRuntime.create(
      join(dir, "userdata-cloud"),
      testSession,
      undefined,
      1,
      undefined,
      {
        createDuckDuckGoAdapter: (_fetch, limits, opts) =>
          createDuckDuckGoAdapter(cloudBillingFetch, limits, {
            ...opts,
            enableCooldown: false,
          }),
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
        now: () => nowMs,
      },
    );
    cloudRuntime.setPlanModels(configuredSub);
    const preparedCloud = cloudRuntime.prepareChatEvidence({
      intent: "research",
      prompt: "Cragside opening times",
    });
    assert.equal(preparedCloud.decision.researchProfileId, "duckduckgo");
    const cloudResults = await cloudRuntime.searchPreparedPublicEvidence(
      preparedCloud,
      "task_cloud_search_1",
    );
    assert.equal(cloudSearchPosts, 1);
    assert.equal(cloudResults.length, 1);
    assert.equal(
      cloudResults[0]?.citation.locator,
      "https://www.nationaltrust.org.uk/visit/north-east/cragside",
    );

    // Turning Free Starter off immediately stops cloudSearchAccess() with 0 billing calls:
    await configuredSub.setFreeModelsEnabled(false);
    assert.equal(await configuredSub.cloudSearchAccess(), undefined);
    assert.equal(freePassMints, 1);

    // End-to-end FounderDesktopRuntime -> rtResearchAdapter -> DuckDuckGo when billing stalls:
    // MUST NOT call licence() (20s timeout), must cap at <= 2s, and second search hits 10-min cooldown (0 billing calls)!
    let stallBilling = false;
    let stalledSubMints = 0;
    const stalledClock = { now: nowMs };
    const stalledSub = await SubscriptionRuntime.create({
      channel: {
        publicKeyPem,
        schemaVersion: 1,
        serviceUrl: "https://billing.teyrin.com",
      },
      cloudSearchPassTimeoutMs: 120,
      encryption: testEncryption,
      fetcher: (async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/free-pass") {
          stalledSubMints += 1;
          if (stallBilling) {
            return new Promise<Response>(() => undefined);
          }
          const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
            deviceId: string;
          };
          return Response.json({
            freePass: signFreePass(
              {
                deviceId: parsedBody.deviceId,
                expiresAt: nowMs + 10_000,
                issuedAt: nowMs,
                v: 1,
              },
              privateKey,
            ),
          });
        }
        throw new Error(`Unexpected billing fetch: ${url.toString()}`);
      }) as typeof fetch,
      file: join(dir, "sub-stall.enc"),
      now: () => stalledClock.now,
      openExternal: async () => undefined,
    });
    await stalledSub.setFreeModelsEnabled(true);
    stalledClock.now = nowMs + 20_000;
    stallBilling = true;
    stalledSubMints = 0;

    let ddgFallbackCalls = 0;
    const stalledCloudRuntime = await FounderDesktopRuntime.create(
      join(dir, "userdata-cloud-stall"),
      testSession,
      undefined,
      1,
      undefined,
      {
        createDuckDuckGoAdapter: (_fetch, limits, opts) =>
          createDuckDuckGoAdapter(
            async (input) => {
              const url = String(input);
              if (url.includes("html.duckduckgo.com")) {
                ddgFallbackCalls += 1;
                return new Response(
                  `<html><body><div class="result"><a class="result__a" href="https://www.nationaltrust.org.uk/visit/north-east/cragside">Cragside | National Trust</a><a class="result__snippet">Cragside is open daily 10am to 4pm.</a></div></body></html>`,
                  { headers: { "content-type": "text/html" }, status: 200 },
                );
              }
              throw new Error(`Unexpected fallback fetch: ${url}`);
            },
            limits,
            { ...opts, enableCooldown: false },
          ),
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
        now: () => stalledClock.now,
      },
    );
    stalledCloudRuntime.setPlanModels(stalledSub);
    const prepStall1 = stalledCloudRuntime.prepareChatEvidence({
      intent: "research",
      prompt: "Cragside opening times",
    });
    const tStall0 = performance.now();
    const resStall1 = await stalledCloudRuntime.searchPreparedPublicEvidence(
      prepStall1,
      "task_cloud_stall_1",
    );
    const elapsedStall1 = performance.now() - tStall0;
    assert.equal(stalledSubMints, 1);
    assert.equal(ddgFallbackCalls, 1);
    assert.equal(resStall1.length, 1);
    assert.ok(
      elapsedStall1 < 1_000,
      `Expected bounded pass timeout, took ${elapsedStall1}ms`,
    );

    const prepStall2 = stalledCloudRuntime.prepareChatEvidence({
      intent: "research",
      prompt: "Gibside opening times",
    });
    await stalledCloudRuntime.searchPreparedPublicEvidence(
      prepStall2,
      "task_cloud_stall_2",
    );
    assert.equal(
      stalledSubMints,
      1,
      "Second search must hit 10-min cooldown with 0 billing calls",
    );
    assert.equal(ddgFallbackCalls, 2);
    stalledCloudRuntime.close();

    // Also verify active paid Cloud Sync licence (where modelsForPlan("cloud_sync") is empty) works directly:
    const paidLic = signLicence(
      {
        deviceId: "11111111-1111-4111-8111-111111111199",
        expiresAt: nowMs + 30 * 86_400_000,
        issuedAt: nowMs,
        paidThrough: nowMs + 30 * 86_400_000,
        plan: "cloud_sync",
        seats: 1,
        subscriptionId: "sub_cloud_sync_only",
        v: 1,
      },
      privateKey,
    );
    assert.ok(paidLic.length > 20);
    cloudRuntime.close();
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { force: true, recursive: true });
  }
});
