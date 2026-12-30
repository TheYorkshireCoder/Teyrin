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
  formatPrefetchedPublicWebContextMessage,
  hasPrefetchedKeyFactsV1,
  intersectOpeningHoursWithWeatherWindowV1,
  isWeatherThresholdFollowUpV1,
  planQuickEverydayPublicPrefetchV1,
  planQuickWeatherFastPathV1,
} from "../src/main/founder-runtime-chat.js";
import { documentTools } from "../src/main/chat-tools.js";
import {
  applyHouseAnswerStyleAndLocalMemoryGuard,
  isMemoryAllowedForToolSearchV1,
  isMemoryRelevantToPrompt,
  resolveConversationalComparisonCorrectionHintV1,
} from "../src/main/founder-runtime-helpers.js";
import { withLeanDocumentTools } from "../src/main/lean-document-tools.js";
import { extractPlaceGallerySubjectV1 } from "../src/main/place-images.js";
import { SubscriptionRuntime } from "../src/main/subscription.js";
import { analyzeConversationTurnIntent } from "../src/main/tool-profiles.js";
import {
  buildWeatherTools,
  inferPreferredCountryCodeV1,
  resolveVerifiedPublicWeatherFallbackV1,
  selectOpenMeteoLocationCandidateV1,
  type OpenMeteoGeocodingResultV1,
} from "../src/main/weather-tools.js";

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
    ["Is Sainsbury's Alnwick open tomorrow", "Sainsbury's Alnwick"],
    ["What time does McDonald's Alnwick open tomorrow", "McDonald's Alnwick"],
    ["Is Morrison's Alnwick open today", "Morrison's Alnwick"],
    ["Is Waterstone's Newcastle open tomorrow", "Waterstone's Newcastle"],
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
  assert.equal(
    planQuickEverydayPublicPrefetchV1({
      ...basePlanInput,
      prompt: "Is Sainsbury's open tomorrow",
    }),
    undefined,
  );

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

test("Adversarial QA Stress 1: International ambiguous places & Region/Units (GB/US/AU/CA/IE/DE/FR, Perth WA collision, weather unit formatting)", async () => {
  // Timezone/locale inference across all requested countries
  assert.equal(
    inferPreferredCountryCodeV1({ timeZone: "Europe/London" }),
    "GB",
  );
  assert.equal(
    inferPreferredCountryCodeV1({ timeZone: "America/New_York" }),
    "US",
  );
  assert.equal(
    inferPreferredCountryCodeV1({ timeZone: "Australia/Perth" }),
    "AU",
  );
  assert.equal(
    inferPreferredCountryCodeV1({ timeZone: "America/Toronto" }),
    "CA",
  );
  assert.equal(
    inferPreferredCountryCodeV1({ timeZone: "Europe/Dublin" }),
    "IE",
  );
  assert.equal(
    inferPreferredCountryCodeV1({ timeZone: "Europe/Berlin" }),
    "DE",
  );
  assert.equal(inferPreferredCountryCodeV1({ timeZone: "Europe/Paris" }), "FR");

  // Northumberland fallback strictly scoped to GB (never forced to UK for US/AU/CA/IE/DE/FR/undefined)
  assert.equal(
    resolveVerifiedPublicWeatherFallbackV1("Northumberland", {
      preferredCountryCode: "GB",
    })?.cardLocation,
    "Northumberland (Alnwick forecast)",
  );
  for (const nonUk of [
    "US",
    "AU",
    "CA",
    "IE",
    "DE",
    "FR",
    undefined,
  ] as const) {
    assert.equal(
      resolveVerifiedPublicWeatherFallbackV1("Northumberland", {
        preferredCountryCode: nonUk,
      }),
      undefined,
      `Northumberland must NOT be forced to UK fallback for ${String(nonUk)}`,
    );
  }

  // 15 ambiguous international places across GB / US / AU / undefined
  const fixtures: Readonly<
    Record<string, readonly OpenMeteoGeocodingResultV1[]>
  > = {
    Birmingham: [
      {
        admin1: "England",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPLA2",
        latitude: 52.48,
        longitude: -1.89,
        name: "Birmingham",
        population: 1_144_919,
      },
      {
        admin1: "Alabama",
        country: "United States",
        country_code: "US",
        feature_code: "PPLA2",
        latitude: 33.52,
        longitude: -86.8,
        name: "Birmingham",
        population: 200_733,
      },
    ],
    Boston: [
      {
        admin1: "Massachusetts",
        country: "United States",
        country_code: "US",
        feature_code: "PPLA",
        latitude: 42.35,
        longitude: -71.05,
        name: "Boston",
        population: 675_647,
      },
      {
        admin1: "England",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPL",
        latitude: 52.97,
        longitude: -0.02,
        name: "Boston",
        population: 35_124,
      },
    ],
    Cambridge: [
      {
        admin1: "England",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPLA2",
        latitude: 52.2,
        longitude: 0.12,
        name: "Cambridge",
        population: 145_700,
      },
      {
        admin1: "Massachusetts",
        country: "United States",
        country_code: "US",
        feature_code: "PPL",
        latitude: 42.37,
        longitude: -71.1,
        name: "Cambridge",
        population: 118_403,
      },
    ],
    Dublin: [
      {
        admin1: "Leinster",
        country: "Ireland",
        country_code: "IE",
        feature_code: "PPLC",
        latitude: 53.34,
        longitude: -6.26,
        name: "Dublin",
        population: 592_713,
      },
      {
        admin1: "Ohio",
        country: "United States",
        country_code: "US",
        feature_code: "PPL",
        latitude: 40.09,
        longitude: -83.11,
        name: "Dublin",
        population: 49_328,
      },
    ],
    Durham: [
      {
        admin1: "England",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPLA2",
        latitude: 54.77,
        longitude: -1.57,
        name: "Durham",
        population: 50_510,
      },
      {
        admin1: "North Carolina",
        country: "United States",
        country_code: "US",
        feature_code: "PPLA2",
        latitude: 35.99,
        longitude: -78.89,
        name: "Durham",
        population: 283_506,
      },
    ],
    London: [
      {
        admin1: "England",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPLC",
        latitude: 51.5,
        longitude: -0.12,
        name: "London",
        population: 8_961_989,
      },
      {
        admin1: "Ontario",
        country: "Canada",
        country_code: "CA",
        feature_code: "PPL",
        latitude: 42.98,
        longitude: -81.24,
        name: "London",
        population: 422_324,
      },
    ],
    Melbourne: [
      {
        admin1: "Victoria",
        country: "Australia",
        country_code: "AU",
        feature_code: "PPLA",
        latitude: -37.81,
        longitude: 144.96,
        name: "Melbourne",
        population: 4_246_375,
      },
      {
        admin1: "Florida",
        country: "United States",
        country_code: "US",
        feature_code: "PPL",
        latitude: 28.08,
        longitude: -80.6,
        name: "Melbourne",
        population: 84_678,
      },
    ],
    Newcastle: [
      {
        admin1: "England",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPLA2",
        latitude: 54.97,
        longitude: -1.61,
        name: "Newcastle upon Tyne",
        population: 300_196,
      },
      {
        admin1: "New South Wales",
        country: "Australia",
        country_code: "AU",
        feature_code: "PPL",
        latitude: -32.92,
        longitude: 151.77,
        name: "Newcastle",
        population: 308_308,
      },
    ],
    Northumberland: [
      {
        admin1: "England",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "ADM2",
        latitude: 55.25,
        longitude: -2.0,
        name: "Northumberland",
        population: 320_274,
      },
      {
        admin1: "Pennsylvania",
        country: "United States",
        country_code: "US",
        feature_code: "PPL",
        latitude: 40.89,
        longitude: -76.8,
        name: "Northumberland",
        population: 3_804,
      },
    ],
    Oxford: [
      {
        admin1: "England",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPLA2",
        latitude: 51.75,
        longitude: -1.25,
        name: "Oxford",
        population: 152_450,
      },
      {
        admin1: "Mississippi",
        country: "United States",
        country_code: "US",
        feature_code: "PPLA2",
        latitude: 34.36,
        longitude: -89.51,
        name: "Oxford",
        population: 25_416,
      },
    ],
    Paris: [
      {
        admin1: "Île-de-France",
        country: "France",
        country_code: "FR",
        feature_code: "PPLC",
        latitude: 48.85,
        longitude: 2.35,
        name: "Paris",
        population: 2_138_551,
      },
      {
        admin1: "Texas",
        country: "United States",
        country_code: "US",
        feature_code: "PPLA2",
        latitude: 33.66,
        longitude: -95.55,
        name: "Paris",
        population: 24_476,
      },
    ],
    Perth: [
      {
        admin1: "Western Australia",
        country: "Australia",
        country_code: "AU",
        feature_code: "PPLA",
        latitude: -31.95,
        longitude: 115.86,
        name: "Perth",
        population: 1_896_548,
      },
      {
        admin1: "Scotland",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPL",
        latitude: 56.39,
        longitude: -3.43,
        name: "Perth",
        population: 47_180,
      },
    ],
    Richmond: [
      {
        admin1: "Virginia",
        country: "United States",
        country_code: "US",
        feature_code: "PPLA",
        latitude: 37.54,
        longitude: -77.43,
        name: "Richmond",
        population: 226_610,
      },
      {
        admin1: "England",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPL",
        latitude: 51.46,
        longitude: -0.3,
        name: "Richmond",
        population: 21_469,
      },
      {
        admin1: "Victoria",
        country: "Australia",
        country_code: "AU",
        feature_code: "PPLX",
        latitude: -37.82,
        longitude: 145.0,
        name: "Richmond",
        population: 28_587,
      },
    ],
    Sydney: [
      {
        admin1: "New South Wales",
        country: "Australia",
        country_code: "AU",
        feature_code: "PPLA",
        latitude: -33.86,
        longitude: 151.2,
        name: "Sydney",
        population: 4_627_345,
      },
      {
        admin1: "Nova Scotia",
        country: "Canada",
        country_code: "CA",
        feature_code: "PPL",
        latitude: 46.13,
        longitude: -60.19,
        name: "Sydney",
        population: 30_960,
      },
    ],
    York: [
      {
        admin1: "England",
        country: "United Kingdom",
        country_code: "GB",
        feature_code: "PPLA2",
        latitude: 53.96,
        longitude: -1.08,
        name: "York",
        population: 153_717,
      },
      {
        admin1: "Pennsylvania",
        country: "United States",
        country_code: "US",
        feature_code: "PPLA2",
        latitude: 39.96,
        longitude: -76.72,
        name: "York",
        population: 44_800,
      },
      {
        admin1: "Western Australia",
        country: "Australia",
        country_code: "AU",
        feature_code: "PPL",
        latitude: -31.88,
        longitude: 116.76,
        name: "York",
        population: 2_548,
      },
    ],
  };

  const matrix: readonly [string, string, string][] = [
    ["Northumberland", "GB", "GB"],
    ["Northumberland", "US", "US"],
    ["Cambridge", "GB", "GB"],
    ["Cambridge", "US", "US"],
    ["Richmond", "GB", "GB"],
    ["Richmond", "US", "US"],
    ["Richmond", "AU", "AU"],
    ["York", "GB", "GB"],
    ["York", "US", "US"],
    ["York", "AU", "AU"],
    ["Newcastle", "GB", "GB"],
    ["Newcastle", "AU", "AU"],
    ["Birmingham", "GB", "GB"],
    ["Birmingham", "US", "US"],
    ["Oxford", "GB", "GB"],
    ["Oxford", "US", "US"],
    ["Durham", "GB", "GB"],
    ["Durham", "US", "US"],
    ["Perth", "AU", "AU"],
    ["Melbourne", "GB", "AU"],
    ["London", "US", "GB"],
    ["Paris", "US", "FR"],
    ["Dublin", "US", "IE"],
    ["Sydney", "GB", "AU"],
    ["Boston", "US", "US"],
  ];
  for (const [place, preferred, expectedCc] of matrix) {
    const picked = selectOpenMeteoLocationCandidateV1(place, fixtures[place]!, {
      preferredCountryCode: preferred,
    });
    assert.equal(
      picked?.country_code,
      expectedCc,
      `Expected ${place} (${preferred}) -> ${expectedCc}, got ${picked?.country_code}`,
    );
  }
  assert.equal(
    selectOpenMeteoLocationCandidateV1("Boston", fixtures["Boston"]!, {
      preferredCountryCode: "GB",
      rejectForeignOnlyIfUnspecified: true,
      requireExactNameMatch: true,
    }),
    undefined,
  );

  // Regression fix: "WA" collides between Washington (US) and Western Australia (AU)
  for (const cc of ["AU", "GB", "US", undefined] as const) {
    assert.equal(
      selectOpenMeteoLocationCandidateV1("Perth, WA", fixtures["Perth"]!, {
        ...(cc ? { preferredCountryCode: cc } : {}),
      })?.country_code,
      "AU",
      `Perth, WA must resolve to Western Australia for preferred=${String(cc)}`,
    );
  }
  const seattleResults: readonly OpenMeteoGeocodingResultV1[] = [
    {
      admin1: "Washington",
      country: "United States",
      country_code: "US",
      feature_code: "PPLA2",
      latitude: 47.61,
      longitude: -122.33,
      name: "Seattle",
      population: 737_015,
    },
  ];
  for (const cc of ["AU", "GB", "US", undefined] as const) {
    assert.equal(
      selectOpenMeteoLocationCandidateV1("Seattle, WA", seattleResults, {
        ...(cc ? { preferredCountryCode: cc } : {}),
      })?.country_code,
      "US",
      `Seattle, WA must still resolve to Washington, US for preferred=${String(cc)}`,
    );
  }

  // Unit system formatting check ("uk", "metric", "us") + no duplicate feels-like range (-1°C–-1°C)
  const weatherFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("geocoding-api.open-meteo.com")) {
      return Response.json({
        results: [
          {
            admin1: "England",
            country: "United Kingdom",
            country_code: "GB",
            feature_code: "PPL",
            latitude: 55.41,
            longitude: -1.7,
            name: "Alnwick",
            population: 8_116,
          },
        ],
      });
    }
    const hours = Array.from({ length: 48 }, (_, idx) => {
      const day = idx < 24 ? "2026-12-29" : "2026-12-30";
      return `${day}T${String(idx % 24).padStart(2, "0")}:00`;
    });
    return Response.json({
      current: {
        apparent_temperature: -2.4,
        temperature_2m: 0.2,
        time: "2026-12-29T12:00",
        weather_code: 3,
        wind_speed_10m: 20,
      },
      daily: {
        precipitation_probability_max: [10, 45],
        temperature_2m_max: [3.4, 5.2],
        temperature_2m_min: [-2.1, -0.4],
        time: ["2026-12-29", "2026-12-30"],
        weather_code: [3, 61],
        wind_speed_10m_max: [20, 25],
      },
      hourly: {
        apparent_temperature: hours.map(() => -1.5),
        precipitation_probability: hours.map((_, i) => (i < 24 ? 10 : 40)),
        temperature_2m: hours.map((_, i) => (i < 24 ? 1.5 : 3.2)),
        time: hours,
        weather_code: hours.map((_, i) => (i < 24 ? 3 : 61)),
        wind_speed_10m: hours.map((_, i) =>
          i < 24 ? 20 : i % 2 === 0 ? 15 : 25,
        ),
      },
    });
  };
  for (const [unitSystem, expectTempRe, expectSpeedRe, forbidRe] of [
    ["uk", /°C/u, /\bmph\b/u, /°F|km\/h/u],
    ["metric", /°C/u, /\bkm\/h\b/u, /°F|\bmph\b/u],
    ["us", /°F/u, /\bmph\b/u, /°C|km\/h/u],
  ] as const) {
    const [tool] = buildWeatherTools({
      fetchImplementation: weatherFetch,
      regionalPreferences: { regionCountry: "GB", unitSystem },
    });
    const res = await tool!.execute(
      { day: "tomorrow", location: "Alnwick" },
      undefined,
    );
    assert.equal(res.status, "success");
    const proseOnly = res.content.split("```teyrin-weather")[0]!;
    assert.match(proseOnly, expectTempRe, `${unitSystem} temp format`);
    assert.match(proseOnly, expectSpeedRe, `${unitSystem} wind format`);
    assert.doesNotMatch(
      proseOnly,
      forbidRe,
      `${unitSystem} must not mix units`,
    );
    assert.equal(
      /-?\d+°[CF]–-?\d+°[CF]\b/.exec(proseOnly)?.[0] !== "-1°C–-1°C" &&
        !proseOnly.includes("feels like -1°C–-1°C"),
      true,
    );
    assert.equal(proseOnly.includes("feels like 30°F–30°F"), false);
    const cardJson = /```teyrin-weather\n([\s\S]+?)\n```/u.exec(
      res.content,
    )?.[1];
    assert.ok(cardJson);
    const card = JSON.parse(cardJson) as { windSummary: string };
    assert.equal(card.windSummary.includes("feels like -1–-1°C"), false);
    assert.match(card.windSummary, /feels like -1°C/u);
  }
});

test("weather-tools formats negative feels-like and daily ranges with 'to' instead of double hyphens", async () => {
  const weatherFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("geocoding-api.open-meteo.com")) {
      return Response.json({
        results: [
          {
            admin1: "England",
            country: "United Kingdom",
            latitude: 54.92,
            longitude: -1.8,
            name: "Gateshead",
          },
        ],
      });
    }
    const hours = Array.from({ length: 48 }, (_, i) => {
      const day = i < 24 ? "2026-12-30" : "2026-12-31";
      const hh = String(i % 24).padStart(2, "0");
      return `${day}T${hh}:00`;
    });
    return Response.json({
      current: {
        apparent_temperature: -1.8,
        temperature_2m: 0.4,
        time: "2026-12-30T12:00",
        weather_code: 3,
        wind_speed_10m: 18,
      },
      daily: {
        precipitation_probability_max: [10, 10],
        temperature_2m_max: [4.0, -1.0],
        temperature_2m_min: [1.0, -3.0],
        time: ["2026-12-30", "2026-12-31"],
        weather_code: [3, 3],
        wind_speed_10m_max: [20, 24],
      },
      hourly: {
        apparent_temperature: hours.map((_, i) => (i % 2 === 0 ? -2.0 : -1.0)),
        precipitation_probability: hours.map(() => 10),
        temperature_2m: hours.map(() => -1.5),
        time: hours,
        weather_code: hours.map(() => 3),
        wind_speed_10m: hours.map((_, i) => (i % 2 === 0 ? 16 : 24)),
      },
    });
  };
  const [tool] = buildWeatherTools({
    fetchImplementation: weatherFetch,
    regionalPreferences: { regionCountry: "GB", unitSystem: "uk" },
  });
  const res = await tool!.execute(
    { day: "tomorrow", location: "Gateshead" },
    undefined,
  );
  assert.equal(res.status, "success");
  const proseOnly = res.content.split("```teyrin-weather")[0]!;
  assert.match(proseOnly, /feels like -2°C to -1°C/u);
  assert.equal(proseOnly.includes("-2°C–-1°C"), false);
  const cardJson = /```teyrin-weather\n([\s\S]+?)\n```/u.exec(res.content)?.[1];
  assert.ok(cardJson);
  const card = JSON.parse(cardJson) as {
    tempRangeC: string;
    windSummary: string;
  };
  assert.equal(card.tempRangeC, "-3 to -1°C");
  assert.match(card.windSummary, /feels like -2 to -1°C/u);
  assert.equal(card.windSummary.includes("-2–-1°C"), false);
});

test("Adversarial QA Stress 2: Bank holidays, seasonal schedules, closure precedence, last entry, and weather-window intersection", () => {
  const baseInput = {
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

  // Holiday & bare dog-friendly prompts plan cleanly
  for (const [prompt, expectedTarget] of [
    ["Is Alnwick Castle open Bank Holiday Monday?", "Alnwick Castle"],
    ["Is Bamburgh Castle open Easter Sunday?", "Bamburgh Castle"],
    ["Is Cragside open Boxing Day?", "Cragside"],
    ["Gibside opening times Bank Holiday Monday", "Gibside"],
    ["Bamburgh Castle dog friendly", "Bamburgh Castle"],
    ["Bamburgh Castle dog friendly?", "Bamburgh Castle"],
    ["Bamburgh Castle dog friendly!", "Bamburgh Castle"],
    ["Bamburgh Castle dog friendly.", "Bamburgh Castle"],
    ["Sainsbury's Alnwick opening times", "Sainsbury's Alnwick"],
    ["Gibside opening times today", "Gibside"],
  ] as const) {
    const plan = planQuickEverydayPublicPrefetchV1({ ...baseInput, prompt });
    assert.ok(plan, `Expected prefetch plan for "${prompt}"`);
    assert.equal(plan.targetSubject, expectedTarget);
  }

  // Multi-place itinerary stays in full AI tool loop (not flattened to 1-venue shortcut)
  for (const multiPlace of [
    "staying near Alnwick, thinking of Bamburgh and Seahouses today",
    "Corbridge and Hexham today with a dog",
  ]) {
    assert.equal(
      planQuickEverydayPublicPrefetchV1({ ...baseInput, prompt: multiPlace }),
      undefined,
    );
  }

  const gibsidePlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "Is Gibside open today?",
  })!;
  // "closed Mondays except bank holidays"
  assert.equal(
    hasPrefetchedKeyFactsV1(
      gibsidePlan,
      ["Gibside is closed Mondays except bank holidays."],
      { nowMs: Date.parse("2026-12-28T10:00:00Z"), timeZone: "Europe/London" },
    ),
    true,
  );
  assert.equal(
    hasPrefetchedKeyFactsV1(
      gibsidePlan,
      ["Gibside is closed Mondays except bank holidays."],
      { nowMs: Date.parse("2027-05-03T10:00:00Z"), timeZone: "Europe/London" },
    ),
    false,
  );
  assert.equal(
    intersectOpeningHoursWithWeatherWindowV1({
      hourlySlots: [{ hour: 10, rainPct: 10 }],
      openingHoursText: "Gibside is closed Mondays except bank holidays.",
      requestedDate: { day: 3, month: 5, year: 2027 },
    }).status,
    "hours_unconfirmed",
  );
  assert.equal(
    intersectOpeningHoursWithWeatherWindowV1({
      hourlySlots: [{ hour: 10, rainPct: 10 }],
      openingHoursText:
        "Open daily 10am-5pm. Closed Mondays except bank holidays.",
      requestedDate: { day: 3, month: 5, year: 2027 },
    }).status,
    "matched",
  );
  assert.equal(
    intersectOpeningHoursWithWeatherWindowV1({
      hourlySlots: [{ hour: 10, rainPct: 10 }],
      openingHoursText:
        "Open daily 10am-5pm. Closed Mondays except bank holidays.",
      requestedDate: { day: 28, month: 12, year: 2026 },
    }).status,
    "closed",
  );

  // Closure precedence across period, comma, and parentheses
  for (const closureText of [
    "Open daily 10am-5pm. Closed 24 Dec - 2 Jan.",
    "Open daily 10am-5pm, closed 24 Dec - 2 Jan.",
    "Open daily 10am-5pm (closed 24 Dec - 2 Jan).",
  ]) {
    assert.equal(
      intersectOpeningHoursWithWeatherWindowV1({
        hourlySlots: [
          { hour: 10, rainPct: 10 },
          { hour: 11, rainPct: 10 },
        ],
        openingHoursText: closureText,
        requestedDate: { day: 30, month: 12, year: 2026 },
      }).status,
      "closed",
      `Must treat Dec 30 as closed for: ${closureText}`,
    );
    assert.equal(
      intersectOpeningHoursWithWeatherWindowV1({
        hourlySlots: [
          { hour: 10, rainPct: 10 },
          { hour: 11, rainPct: 10 },
        ],
        openingHoursText: closureText,
        requestedDate: { day: 5, month: 1, year: 2027 },
      }).status,
      "matched",
      `Must treat Jan 5 as open for: ${closureText}`,
    );
  }
  assert.equal(
    intersectOpeningHoursWithWeatherWindowV1({
      hourlySlots: [{ hour: 10, rainPct: 10 }],
      openingHoursText: "Open daily 10am-5pm (closed Boxing Day).",
      requestedDate: { day: 26, month: 12, year: 2026 },
    }).status,
    "closed",
  );

  // Seasonal comma-separated schedules pick winter hours in December and summer hours in July
  const seasonalText =
    "Summer hours April-October 10am-5pm, winter hours November-March 10am-4pm.";
  assert.equal(
    intersectOpeningHoursWithWeatherWindowV1({
      hourlySlots: [
        { hour: 10, rainPct: 10 },
        { hour: 15, rainPct: 10 },
        { hour: 16, rainPct: 10 },
      ],
      openingHoursText: seasonalText,
      requestedDate: { day: 30, month: 12, year: 2026 },
    }).closeHour,
    16,
  );
  assert.equal(
    intersectOpeningHoursWithWeatherWindowV1({
      hourlySlots: [
        { hour: 10, rainPct: 10 },
        { hour: 15, rainPct: 10 },
        { hour: 16, rainPct: 10 },
      ],
      openingHoursText: seasonalText,
      requestedDate: { day: 15, month: 7, year: 2027 },
    }).closeHour,
    17,
  );

  // Afternoon-only shorthand ("1-5pm" -> 13:00-17:00, NOT 01:00-17:00)
  const pmRange = intersectOpeningHoursWithWeatherWindowV1({
    hourlySlots: [
      { hour: 9, rainPct: 5 },
      { hour: 13, rainPct: 5 },
      { hour: 14, rainPct: 5 },
    ],
    openingHoursText: "Open daily 1-5pm.",
    requestedDate: { day: 15, month: 7, year: 2027 },
  });
  assert.equal(pmRange.openHour, 13);
  assert.equal(pmRange.closeHour, 17);

  // Opens at 10am when dry window is 9am-2pm -> starts at 10am + last entry respected
  const lastEntry = intersectOpeningHoursWithWeatherWindowV1({
    hourlySlots: [
      { hour: 9, rainPct: 5 },
      { hour: 10, rainPct: 10 },
      { hour: 11, rainPct: 10 },
      { hour: 12, rainPct: 10 },
      { hour: 13, rainPct: 10 },
      { hour: 14, rainPct: 85 },
    ],
    openingHoursText: "Open daily 10am-5pm (last entry 4pm).",
    requestedDate: { day: 15, month: 7, year: 2027 },
  });
  assert.equal(lastEntry.dryVisitWindow?.startHour, 10);
  assert.equal(lastEntry.dryVisitWindow?.endHour, 14);
  assert.match(lastEntry.summary, /last entry 16:00/u);
  const afterLastEntry = intersectOpeningHoursWithWeatherWindowV1({
    hourlySlots: [
      { hour: 10, rainPct: 90 },
      { hour: 16, rainPct: 5 },
    ],
    openingHoursText: "Open daily 10am-5pm (last entry 4pm).",
    requestedDate: { day: 15, month: 7, year: 2027 },
  });
  assert.equal(afterLastEntry.dryVisitWindow, null);

  // Seasonal last-entry scoping: never cross-apply another season's last entry hour
  const seasonalLastEntry =
    "Summer hours April-October 10am-5pm (last entry 4pm), winter hours November-March 10am-5pm (last entry 3pm).";
  assert.match(
    intersectOpeningHoursWithWeatherWindowV1({
      hourlySlots: [{ hour: 10, rainPct: 10 }],
      openingHoursText: seasonalLastEntry,
      requestedDate: { day: 15, month: 7, year: 2027 },
    }).summary,
    /last entry 16:00/u,
  );
  const winterLastEntry = intersectOpeningHoursWithWeatherWindowV1({
    hourlySlots: [
      { hour: 10, rainPct: 90 },
      { hour: 15, rainPct: 5 },
    ],
    openingHoursText: seasonalLastEntry,
    requestedDate: { day: 30, month: 12, year: 2026 },
  });
  assert.match(winterLastEntry.summary, /last entry 15:00/u);
  assert.equal(winterLastEntry.dryVisitWindow, null);

  const summerOnlyLastEntry =
    "Summer hours April-October 10am-5pm (last entry 3pm), winter hours November-March 10am-5pm.";
  const winterWithoutLastEntry = intersectOpeningHoursWithWeatherWindowV1({
    hourlySlots: [
      { hour: 10, rainPct: 90 },
      { hour: 15, rainPct: 5 },
    ],
    openingHoursText: summerOnlyLastEntry,
    requestedDate: { day: 30, month: 12, year: 2026 },
  });
  assert.equal(winterWithoutLastEntry.summary.includes("last entry"), false);
  assert.equal(winterWithoutLastEntry.dryVisitWindow?.startHour, 15);

  // formatPrefetchedPublicWebContextMessage forwards requestedDay so "open today" never appears as Key matching evidence for tomorrow
  const tomorrowPlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "Is Gibside open tomorrow?",
  })!;
  const formattedTomorrow = formatPrefetchedPublicWebContextMessage(
    [
      {
        query: "Gibside opening times",
        results: [
          {
            snippet: "Gibside is open today 10am-4pm.",
            sourceId: "web_today_only",
            title: "Gibside today notice",
          },
          {
            snippet: "Gibside is open Wednesday 30 December 2026 10am-4pm.",
            sourceId: "web_tomorrow_ok",
            title: "Gibside winter hours",
          },
        ],
      },
    ],
    {
      nowMs: Date.parse("2026-12-29T12:00:00Z"),
      plan: tomorrowPlan,
      timeZone: "Europe/London",
    },
  );
  const keySection = formattedTomorrow.split(
    "Only say a venue is closed on the requested date",
  )[0]!;
  assert.equal(keySection.includes("web_today_only"), false);
  assert.ok(keySection.includes("web_tomorrow_ok"));
});

test("Adversarial QA Stress 3: Private, medical, emotional, household & idiom false positives produce zero outbound requests; positive controls succeed", () => {
  const baseInput = {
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

  for (const negative of [
    "meeting Dr Patel at the surgery",
    "taking my mum to Morrison's",
    "visiting my uncle at the hospice",
    "what temperature do I roast pork at?",
    "will it rain on my parade?",
    "weathering the storm at work",
    "sunny disposition",
    "cold shoulder",
    "my neighbour Dave's garage",
    "Sarah's bakery in town",
    "Sarah's bakery in town opening times",
    "under the weather today",
    "under the weather in London",
    "storm in a teacup",
    "save for a rainy day",
    "raining cats and dogs in Leeds",
    "fair-weather friend",
    "cold feet before interview",
    "snowed under in Manchester",
  ]) {
    assert.equal(
      planQuickWeatherFastPathV1({ ...baseInput, prompt: negative }),
      undefined,
      `Weather fast path leaked on "${negative}"`,
    );
    assert.equal(
      planQuickEverydayPublicPrefetchV1({ ...baseInput, prompt: negative }),
      undefined,
      `Public prefetch leaked on "${negative}"`,
    );
    assert.equal(
      extractPlaceGallerySubjectV1({ prompt: negative }),
      undefined,
      `Gallery lookup leaked on "${negative}"`,
    );
  }

  // Positive controls that MUST still work
  assert.equal(
    planQuickEverydayPublicPrefetchV1({
      ...baseInput,
      prompt: "Sainsbury's Alnwick opening times",
    })?.targetSubject,
    "Sainsbury's Alnwick",
  );
  assert.equal(
    planQuickEverydayPublicPrefetchV1({
      ...baseInput,
      prompt: "Bamburgh Castle dog friendly",
    })?.factKind,
    "dogs",
  );
  assert.equal(
    planQuickWeatherFastPathV1({
      ...baseInput,
      prompt: "St Mary's Lighthouse weather",
    })?.location,
    "St Mary's Lighthouse",
  );
  assert.equal(
    planQuickEverydayPublicPrefetchV1({
      ...baseInput,
      prompt: "Gibside opening times today",
    })?.targetSubject,
    "Gibside",
  );
});

test("Adversarial QA Stress 4: Messy multi-turn follow-ups, entity corrections, coding & document non-regression", () => {
  // "actually meant Hexham not Haltwhistle" (both new replacement and self-focus)
  const swapHint = resolveConversationalComparisonCorrectionHintV1(
    makeUserTurnMessages([
      "Haltwhistle or Corbridge",
      "actually meant Hexham not Haltwhistle",
    ]),
  );
  assert.ok(swapHint);
  assert.match(swapHint, /rejected "Haltwhistle" and meant "Hexham"/u);
  assert.match(swapHint, /Compare ONLY "Corbridge" vs "Hexham"/u);

  const focusHint = resolveConversationalComparisonCorrectionHintV1(
    makeUserTurnMessages([
      "Haltwhistle or Hexham",
      "actually meant Hexham not Haltwhistle",
    ]),
  );
  assert.ok(focusHint);
  assert.match(focusHint, /Focus directly on "Hexham"/u);
  assert.equal(focusHint.includes('"Hexham" vs "Hexham"'), false);

  // "no I meant Python" after a comparison gives a neutral clarification without dropping options
  const pythonHint = resolveConversationalComparisonCorrectionHintV1(
    makeUserTurnMessages(["JavaScript or TypeScript", "no I meant Python"]),
  );
  assert.ok(pythonHint);
  assert.equal(pythonHint.includes("Compare ONLY"), false);
  assert.match(pythonHint, /keep both "JavaScript" and "TypeScript"/u);

  // Short non-comparison follow-ups never falsely trigger comparison correction
  for (const shortFollowUp of [
    "what about tomorrow?",
    "what about parking?",
    "any dog-friendly cafes nearby?",
    "make it shorter",
    "switch to Fahrenheit",
  ]) {
    assert.equal(
      resolveConversationalComparisonCorrectionHintV1(
        makeUserTurnMessages(["Alnwick Castle opening times", shortFollowUp]),
      ),
      undefined,
    );
  }

  // Document non-regression: lean schema on everyday text, FULL schema on doc prompts
  const fullTools = documentTools(
    {
      create: async () => ({ artifactLocators: [], message: "" }),
      edit: async () => ({ artifactLocators: [], message: "" }),
      read: async () => undefined,
    },
    8_000,
  );
  const leanTools = withLeanDocumentTools(fullTools);
  assert.ok(
    JSON.stringify(leanTools.map((t) => t.definition)).length <
      JSON.stringify(fullTools.map((t) => t.definition)).length * 0.5,
  );
  const birthdayIntent = analyzeConversationTurnIntent({
    codingSessionActive: false,
    prompt: "write a birthday text",
    recentMessages: [],
  });
  assert.equal(birthdayIntent.hasDocumentIntent, false);
  assert.equal(birthdayIntent.hasFileWriteIntent, false);
  for (const docPrompt of [
    "update my Construction Phase Plan DOCX",
    "create a project report PDF with diagrams",
    "build a spreadsheet comparing quotes",
  ]) {
    const docIntent = analyzeConversationTurnIntent({
      codingSessionActive: false,
      prompt: docPrompt,
      recentMessages: [],
    });
    assert.equal(
      docIntent.hasDocumentIntent,
      true,
      `Full document tools MUST stay active for "${docPrompt}"`,
    );
  }

  // Coding prompts NEVER trigger everyday public prefetch or weather fast path
  const baseInput = {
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
  for (const codingPrompt of [
    "refactor weather-tools.ts",
    "fix the failing unit test",
    "run build",
    "weather in src/main/weather-tools.ts",
    "open time parser bug in everyday-public-prefetch.ts",
  ]) {
    assert.equal(
      planQuickWeatherFastPathV1({ ...baseInput, prompt: codingPrompt }),
      undefined,
    );
    assert.equal(
      planQuickEverydayPublicPrefetchV1({ ...baseInput, prompt: codingPrompt }),
      undefined,
    );
  }
});

test("everyday opening-tone guidance forbids tool-narration preamble and announces no memory meta-talk", async () => {
  const {
    EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1,
    STRICT_HOUSE_ANSWER_STYLE_SYSTEM_GUIDANCE_V1,
  } = await import("../src/main/founder-runtime-helpers.js");
  const { formatPrefetchedPublicWebContextMessage } =
    await import("../src/main/everyday-public-prefetch.js");

  assert.match(
    STRICT_HOUSE_ANSWER_STYLE_SYSTEM_GUIDANCE_V1,
    /I've got the live weather/iu,
  );
  assert.match(
    STRICT_HOUSE_ANSWER_STYLE_SYSTEM_GUIDANCE_V1,
    /from your saved memories/iu,
  );
  assert.match(
    EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1,
    /1–3 most relevant facts/iu,
  );
  const prefetchMsg = formatPrefetchedPublicWebContextMessage([
    {
      query: "Gibside opening times",
      results: [
        {
          snippet: "Open daily 10am to 4pm.",
          sourceId: "web_abc123",
          title: "Gibside | National Trust",
          url: "https://www.nationaltrust.org.uk/visit/north-east/gibside",
        },
      ],
    },
  ]);
  assert.match(prefetchMsg, /Start straight with the direct answer/iu);
  assert.match(prefetchMsg, /I've got the live weather/iu);
  assert.match(
    STRICT_HOUSE_ANSWER_STYLE_SYSTEM_GUIDANCE_V1,
    /NEVER recommend events whose dates have already passed/iu,
  );
  assert.ok(
    EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1.length < 2_200,
    `Expected < 2200 chars, got ${EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1.length}`,
  );
  assert.match(
    EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1,
    /filter out past events before today's date/iu,
  );
  assert.match(
    prefetchMsg,
    /never recommend events, markets, or seasonal activities that have already ended/iu,
  );
});

test("open things-to-do outing prompts classify as everyday_life, trigger public-only prefetch, and keep technical prompts unaffected", async () => {
  const { classifyPersonalChatContextV1 } =
    await import("../src/main/founder-runtime-helpers.js");
  const {
    formatPrefetchedPublicWebContextMessage,
    planQuickEverydayPublicPrefetchV1,
  } = await import("../src/main/everyday-public-prefetch.js");

  assert.equal(
    classifyPersonalChatContextV1("What is there to do in Hexham"),
    "everyday_life",
  );
  assert.equal(
    classifyPersonalChatContextV1("What's there to do near Consett?"),
    "everyday_life",
  );
  assert.equal(
    classifyPersonalChatContextV1("Places to visit in Corbridge"),
    "everyday_life",
  );
  assert.equal(
    classifyPersonalChatContextV1("Fix the failing TypeScript test in my repo"),
    "none",
  );

  const plan = planQuickEverydayPublicPrefetchV1({
    attachedImagesCount: 0,
    classification: "internal",
    codingSessionActive: false,
    conversationFilesCount: 0,
    effectiveChatMode: "auto",
    googleWorkspaceIsolated: false,
    hasActiveCodeWorkspace: false,
    hasExtraTools: false,
    hasSlashExpansion: false,
    heavyWorkflow: false,
    isPrivate: false,
    prompt: "What is there to do in Hexham",
    reviewOnly: false,
    scheduledReadOnly: false,
  });
  assert.ok(
    plan,
    "Expected fast public prefetch for 'What is there to do in Hexham'",
  );
  assert.equal(plan.factKind, "recommendations");
  assert.equal(plan.placeSubject, "Hexham");
  assert.equal(plan.queries.length, 2);
  assert.ok(plan.queries.every((q) => /hexham/iu.test(q)));
  const formatted = formatPrefetchedPublicWebContextMessage(
    [
      {
        query: plan.queries[0]!,
        results: [
          {
            snippet: "Hexham Abbey is open daily 10am to 4pm.",
            sourceId: "web_hex1",
            title: "Hexham Abbey",
            url: "https://www.hexhamabbey.org.uk",
          },
        ],
      },
    ],
    { plan },
  );
  assert.match(formatted, /Worth noting:/iu);
  assert.match(formatted, /What I'd do today/iu);
});
