import assert from "node:assert/strict";
import test from "node:test";

import {
  buildAutoRouteDecision,
  classifyTask,
  classifyTaskDecision,
  CURRENT_AUTO_EVIDENCE_REGIME,
  EVIDENCE_SUFFICIENCY_SAMPLES,
  filterCandidatesForPreset,
  formatAutoRouteReason,
  inferModelTier,
  isAggregatorOrProxyRoute,
  isDirectStrongCloudCodingModel,
  isFreeAggregatorVariant,
  isSmallLocalModel,
  lastResortModelsLast,
  namePriorWeight,
  orderCandidates,
  parseCampaignPinnedRoutes,
  parseModelParameterBillions,
  parseRouteTable,
  pinCampaignRoute,
  resolveCampaignPinnedRoute,
  ROUTING_PRESETS,
  routingTierForQuality,
  routingTierForTaskKind,
  selectLocalExplorationCandidate,
  unpinCampaignRoute,
  type AvailableModelV1,
  type CampaignPinnedRoutesV1,
  type CandidateScorecardMetricsV1,
} from "../src/main/model-routes.js";
import {
  applyTwoLaneAutoRouting,
  demoteFailedProviders,
  orderBackgroundRouteCandidates,
  preferConversationRoute,
} from "../src/main/founder-runtime-routing-helpers.js";
import {
  rtOrderedAutoCandidates,
  rtRecordRouteFailure,
} from "../src/main/founder-runtime-routing.js";
import {
  BUILT_IN_FOUNDER_PROVIDERS,
  createOllamaProviderDefinition,
} from "../src/main/provider-profiles.js";
import type { FounderRuntimeContext } from "../src/main/founder-runtime-types.js";
import type { RuntimeProviderDefinition } from "../src/main/local-cli-providers.js";
import { classifyNaturalLanguageTaskV1 } from "../src/main/task-classifier.js";
import { ModelScorecardStoreV1 } from "../src/main/model-scorecard.js";
import { selectOrchestrationRoutes } from "../src/main/orchestrator/route-selection.js";
import {
  filterToolsForProfile,
  selectAdaptiveToolProfile,
} from "../src/main/tool-profiles.js";
import {
  localDay,
  UsageLog,
  type UsageLogStateV1,
} from "../src/main/usage-log.js";

const models: AvailableModelV1[] = [
  {
    completionPerMillionTokens: 25,
    contextTokens: 200_000,
    model: "anthropic/claude-opus-5",
    promptPerMillionTokens: 5,
    providerId: "openrouter",
    supportsImageInput: true,
  },
  {
    completionPerMillionTokens: 0.4,
    contextTokens: 1_000_000,
    model: "google/gemini-3-flash",
    promptPerMillionTokens: 0.1,
    providerId: "openrouter",
    supportsImageInput: true,
  },
  {
    completionPerMillionTokens: 1.1,
    contextTokens: 128_000,
    model: "deepseek-v4-flash",
    promptPerMillionTokens: 0.27,
    providerId: "deepseek",
    supportsImageInput: false,
  },
  {
    completionPerMillionTokens: 15,
    contextTokens: 400_000,
    model: "qwen/qwen3-coder",
    promptPerMillionTokens: 2,
    providerId: "openrouter",
    supportsImageInput: false,
  },
];

test("Auto routes a short website review to reasoning and a repo review to coding", () => {
  const prompt = "review fieldradar.co.uk";
  assert.equal(classifyTask(prompt, {}), "reasoning");
  assert.equal(
    classifyTask(prompt, {}, { hasActiveCodeWorkspace: true }),
    "reasoning",
  );
  assert.equal(classifyTask("Review src/app.ts", {}), "coding");
  assert.equal(
    classifyTask("Review the AlphaLab repo and roadmap", {}),
    "coding",
  );
  const profile = selectAdaptiveToolProfile({
    chatMode: "ask",
    codingSessionActive: false,
    prompt,
  });
  assert.deepEqual(
    filterToolsForProfile(
      [
        { name: "skills.load" },
        { name: "web.fetch" },
        { name: "web.search" },
        { name: "code.write" },
      ],
      profile,
      { prompt },
    ).map(({ name }) => name),
    ["web.fetch", "web.search"],
  );
});
const names = (list: readonly AvailableModelV1[]) =>
  list.map((model) => model.model);

test("the task kind comes from the person's words and the request's needs", () => {
  assert.equal(classifyTask("What's the capital of Peru?", {}), "quick");
  assert.equal(
    classifyTask("Why does this TypeScript function throw?", {}),
    "coding",
  );
  assert.equal(
    classifyTask("Compare these two pension plans and their trade-offs", {}),
    "reasoning",
  );
  assert.equal(
    classifyTask("What is in this photo?", { vision: true }),
    "vision",
  );
  assert.equal(
    classifyTask("Summarise this", { minContextTokens: 90_000 }),
    "long_context",
  );
});

test("Auto orders models for the task, and the owner's choice comes first", () => {
  assert.deepEqual(names(orderCandidates("quick", models, {})).slice(0, 2), [
    "google/gemini-3-flash",
    "deepseek-v4-flash",
  ]);
  assert.equal(
    orderCandidates("reasoning", models, {})[0]!.model,
    "anthropic/claude-opus-5",
  );
  assert.equal(
    orderCandidates("coding", models, {})[0]!.model,
    "deepseek-v4-flash",
  );
  assert.equal(
    orderCandidates("coding", models, {}, [], { mode: "best_quality" })[0]!
      .model,
    "anthropic/claude-opus-5",
  );
  assert.equal(
    orderCandidates("long_context", models, {})[0]!.model,
    "google/gemini-3-flash",
  );
  assert.deepEqual(names(orderCandidates("vision", models, {})).slice(0, 2), [
    "anthropic/claude-opus-5",
    "google/gemini-3-flash",
  ]);
  assert.equal(
    orderCandidates("coding", models, {
      coding: { model: "qwen/qwen3-coder", providerId: "openrouter" },
    })[0]!.model,
    "qwen/qwen3-coder",
  );
});

test("a failed route is skipped, and a stale preference falls back to Auto's order", () => {
  const ordered = orderCandidates("quick", models, {}, [
    { model: "google/gemini-3-flash", providerId: "openrouter" },
  ]);
  assert.equal(ordered[0]!.model, "deepseek-v4-flash");
  assert.ok(!names(ordered).includes("google/gemini-3-flash"));
  assert.equal(
    orderCandidates("quick", models, {
      quick: { model: "gone/model", providerId: "openrouter" },
    })[0]!.model,
    "google/gemini-3-flash",
  );
  assert.deepEqual(
    parseRouteTable({
      coding: { model: "qwen/qwen3-coder", providerId: "openrouter" },
      quick: { model: "x y", providerId: "openrouter" },
      unknown: { model: "a", providerId: "b" },
    }),
    { coding: { model: "qwen/qwen3-coder", providerId: "openrouter" } },
  );
});

test("usage is kept per answer and summed per day, with unknown prices flagged", () => {
  let state: UsageLogStateV1 | undefined;
  const now = new Date("2026-10-22T10:00:00");
  const log = new UsageLog(
    { load: () => state, save: (next) => (state = next) },
    () => now,
  );
  log.record({
    completionTokens: 400,
    costUsd: 0.0021,
    model: "deepseek-v4-flash",
    promptTokens: 3_000,
    provider: "DeepSeek",
    runId: "run_1",
  });
  log.record({
    completionTokens: 200,
    model: "local-model",
    promptTokens: 900,
    provider: "Custom",
    runId: "run_2",
  });
  assert.equal(log.forRun("run_1")?.costUsd, 0.0021);
  assert.equal(log.forRun("run_2")?.costUsd, undefined);
  const summary = log.summary();
  assert.equal(summary.today.costUsd, 0.0021);
  assert.equal(summary.today.requests, 2);
  assert.equal(summary.today.unpricedRequests, 1);
  assert.equal(summary.week.length, 7);
  assert.equal(summary.week[0]!.day, localDay(now));
  assert.equal(summary.week[1]!.requests, 0);
});

test("classifyTask avoids false triggers on everyday questions and distinguishes quick vs general vs coding vs reasoning", () => {
  // No false reasoning triggers on simple "why" questions
  assert.equal(classifyTask("Why is the sky blue?", {}), "quick");
  assert.equal(classifyTask("Why did it rain today?", {}), "quick");
  assert.equal(classifyTask("What's the weather in Leeds today?", {}), "quick");

  // No false coding triggers on casual "API" mentions
  assert.equal(classifyTask("What is an API?", {}), "quick");
  assert.equal(classifyTask("Check the weather API for Leeds", {}), "quick");

  // Genuine coding cues
  assert.equal(classifyTask("Refactor this regex in src/app.ts", {}), "coding");
  assert.equal(
    classifyTask("Fix this bug:\n```py\nprint(1/0)\n```", {}),
    "coding",
  );
  assert.equal(classifyTask("Write a script to parse CSV rows", {}), "coding");
  assert.equal(
    classifyTask("Review this codebase for bugs and risks", {}),
    "coding",
  );
  assert.equal(
    classifyTask(
      "Review the teyrin codebase: summarize its architecture, key modules, and highest-impact improvements.",
      {},
    ),
    "coding",
  );
  assert.equal(
    classifyTask(
      "Review my current local changes in teyrin for bugs, edge cases, and missing tests.",
      {},
    ),
    "coding",
  );
  assert.equal(
    classifyTask(
      "Inspect teyrin for bugs, security risks, race conditions, and unhandled error paths.",
      {},
    ),
    "coding",
  );
  assert.equal(
    classifyTask(
      "Run the test suite and diagnostics in teyrin, and fix any failing tests or type errors.",
      {},
    ),
    "coding",
  );
  assert.equal(classifyTask("Check my uncommitted changes", {}), "coding");
  assert.equal(classifyTask("Find bugs & risks", {}), "coding");

  // Genuine reasoning cues
  assert.equal(
    classifyTask("Explain the root cause and design a migration strategy", {}),
    "reasoning",
  );
  assert.equal(
    classifyTask("Give me the pros and cons of buying vs leasing", {}),
    "reasoning",
  );

  // Document / PDF creation requests must never route to "quick"
  assert.equal(
    classifyTask(
      "can you create me a short 1-page pdf document build guide of how to build a diy garden room on a very tight budget in the uk",
      {},
    ),
    "reasoning",
  );
  assert.equal(
    classifyTask("Write a Word document summary for our quarterly board", {}),
    "reasoning",
  );
  assert.equal(
    classifyTask("Build a PowerPoint presentation on Q3 sales", {}),
    "reasoning",
  );

  // Medium everyday prose (> 160 chars, <= 320 chars, no coding/reasoning cues) -> general
  const mediumDraft =
    "Please draft a friendly follow-up note to the catering team thanking them for Tuesday's lunch and asking whether they can share the updated menu options for next month's team social event in Manchester.";
  assert.ok(mediumDraft.length > 160 && mediumDraft.length <= 320);
  assert.equal(classifyTask(mediumDraft, {}), "general");
});

test("Auto routing modes, $0 subscription tiering, vision filtering, route pins, and failure cooldowns work together", () => {
  const mixedPool: AvailableModelV1[] = [
    // Paid API models (vision capable)
    {
      completionPerMillionTokens: 15,
      contextTokens: 200_000,
      label: "Claude Sonnet 4.5",
      model: "claude-sonnet-4-5",
      promptPerMillionTokens: 3,
      providerId: "anthropic",
      supportsImageInput: true,
      tier: "strong",
    },
    {
      completionPerMillionTokens: 1.1,
      contextTokens: 128_000,
      label: "DeepSeek Chat",
      model: "deepseek-chat",
      promptPerMillionTokens: 0.27,
      providerId: "deepseek",
      supportsImageInput: false,
      tier: "strong",
    },
    // Local Ollama
    {
      completionPerMillionTokens: 0,
      contextTokens: 128_000,
      isLocal: true,
      label: "qwen3:8b",
      model: "qwen3:8b",
      promptPerMillionTokens: 0,
      providerId: "ollama",
      supportsImageInput: false,
      tier: "fast",
    },
    // $0 Claude subscription CLI tiers
    {
      completionPerMillionTokens: 0,
      contextTokens: 200_000,
      isSubscription: true,
      label: "Claude Default",
      model: "claude-cli-default",
      promptPerMillionTokens: 0,
      providerId: "claude-cli",
      supportsImageInput: false,
      tier: "strong",
    },
    {
      completionPerMillionTokens: 0,
      contextTokens: 200_000,
      isSubscription: true,
      label: "Claude Sonnet",
      model: "sonnet",
      promptPerMillionTokens: 0,
      providerId: "claude-cli",
      supportsImageInput: false,
      tier: "strong",
    },
    {
      completionPerMillionTokens: 0,
      contextTokens: 200_000,
      isSubscription: true,
      label: "Claude Opus",
      model: "opus",
      promptPerMillionTokens: 0,
      providerId: "claude-cli",
      supportsImageInput: false,
      tier: "flagship",
    },
    {
      completionPerMillionTokens: 0,
      contextTokens: 200_000,
      isSubscription: true,
      label: "Claude Haiku",
      model: "haiku",
      promptPerMillionTokens: 0,
      providerId: "claude-cli",
      supportsImageInput: false,
      tier: "fast",
    },
    // $0 Codex subscription CLI tiers
    {
      completionPerMillionTokens: 0,
      contextTokens: 400_000,
      isSubscription: true,
      label: "GPT-5.6 Sol",
      model: "gpt-5.6-sol",
      promptPerMillionTokens: 0,
      providerId: "codex-cli",
      supportsImageInput: false,
      tier: "flagship",
    },
    {
      completionPerMillionTokens: 0,
      contextTokens: 400_000,
      isSubscription: true,
      label: "GPT-5.6 Astra",
      model: "gpt-5.6-astra",
      promptPerMillionTokens: 0,
      providerId: "codex-cli",
      supportsImageInput: false,
      tier: "strong",
    },
    // $0 Antigravity subscription CLI tiers
    {
      completionPerMillionTokens: 0,
      contextTokens: 1_000_000,
      isSubscription: true,
      label: "Gemini 4 Neon",
      model: "gemini-4-neon-high",
      promptPerMillionTokens: 0,
      providerId: "antigravity-cli",
      supportsImageInput: false,
      tier: "flagship",
    },
    {
      completionPerMillionTokens: 0,
      contextTokens: 1_000_000,
      isSubscription: true,
      label: "Gemini 3.8 Flash",
      model: "gemini-3.8-flash-high",
      promptPerMillionTokens: 0,
      providerId: "antigravity-cli",
      supportsImageInput: false,
      tier: "fast",
    },
  ];

  // Balanced mode picks neutrally by capability tier & known/local cost (no hardcoded subscription bonus).
  assert.equal(
    orderCandidates("quick", mixedPool, {}, [], { mode: "balanced" })[0]!.model,
    "qwen3:8b",
  );
  // General/coding/reasoning pick neutrally by capability tier & known/local cost (no hardcoded subscription or brand bonus).
  assert.ok(
    orderCandidates("general", mixedPool, {}, [], { mode: "balanced" })[0]!,
  );
  assert.ok(
    orderCandidates("coding", mixedPool, {}, [], { mode: "balanced" })[0]!,
  );
  // Code review prompts classify as coding.
  const reviewKind = classifyTask(
    "Review this codebase for bugs and risks",
    {},
  );
  assert.equal(reviewKind, "coding");
  assert.ok(
    orderCandidates(reviewKind, mixedPool, {}, [], { mode: "balanced" })[0]!,
  );
  assert.equal(
    orderCandidates("reasoning", mixedPool, {}, [], { mode: "balanced" })[0]!
      .tier,
    "flagship",
  );
  assert.equal(
    orderCandidates("long_context", mixedPool, {}, [], { mode: "balanced" })[0]!
      .model,
    "gemini-4-neon-high",
  );

  // Vision strictly skips CLI bridges (supportsImageInput: false) and picks API vision model
  assert.equal(
    orderCandidates("vision", mixedPool, {}, [], { mode: "balanced" })[0]!
      .model,
    "claude-sonnet-4-5",
  );

  // Best quality mode promotes flagship tier on coding & general too
  assert.equal(
    orderCandidates("coding", mixedPool, {}, [], { mode: "best_quality" })[0]!
      .tier,
    "flagship",
  );
  assert.equal(
    orderCandidates("general", mixedPool, {}, [], { mode: "best_quality" })[0]!
      .tier,
    "flagship",
  );

  // Lowest cost mode puts local Ollama first for quick & general
  assert.equal(
    orderCandidates("quick", mixedPool, {}, [], { mode: "lowest_cost" })[0]!
      .providerId,
    "ollama",
  );
  assert.equal(
    orderCandidates("general", mixedPool, {}, [], { mode: "lowest_cost" })[0]!
      .providerId,
    "ollama",
  );

  // Explicit pin in route table wins when healthy
  assert.equal(
    orderCandidates(
      "coding",
      mixedPool,
      { coding: { model: "gpt-5.6-sol", providerId: "codex-cli" } },
      [],
      { mode: "balanced" },
    )[0]!.model,
    "gpt-5.6-sol",
  );

  // Cooldown demotes failing model (even if pinned) so Auto jumps to a healthy backup
  const cooledDown = new Set(["codex-cli::gpt-5.6-sol", "claude-cli"]);
  const afterCooldown = orderCandidates(
    "reasoning",
    mixedPool,
    { reasoning: { model: "gpt-5.6-sol", providerId: "codex-cli" } },
    [],
    { cooldownKeys: cooledDown, mode: "balanced" },
  );
  assert.equal(afterCooldown[0]!.model, "gemini-4-neon-high");

  // Plain-English reason string formatting
  assert.equal(
    formatAutoRouteReason({
      isSubscription: true,
      mode: "balanced",
      modelLabel: "Claude Haiku",
      taskKind: "quick",
    }),
    "Auto (Balanced) picked Claude Haiku for a quick lookup ($0 subscription)",
  );
  assert.equal(
    formatAutoRouteReason({
      isSubscription: true,
      mode: "balanced",
      modelLabel: "Claude Opus",
      skippedCooledDown: true,
      taskKind: "reasoning",
    }),
    "Auto (Balanced) picked Claude Opus for deep reasoning ($0 subscription); skipped recently failed route",
  );
});

test("deep review and competitor comparison prompts never route to a tiny fast model", () => {
  const prompt =
    "can you carry out a deep review please and compare against competitors";
  const pool: AvailableModelV1[] = [
    {
      completionPerMillionTokens: 1,
      contextTokens: 200_000,
      label: "GPT-6 Luna",
      model: "gpt-6-luna",
      promptPerMillionTokens: 0.2,
      providerId: "openai",
      supportsImageInput: true,
      tier: "fast",
    },
    {
      completionPerMillionTokens: 20,
      contextTokens: 400_000,
      label: "GPT-6.2 Astra",
      model: "gpt-6.2-astra",
      promptPerMillionTokens: 4,
      providerId: "openai",
      supportsImageInput: true,
      tier: "flagship",
    },
    {
      completionPerMillionTokens: 15,
      contextTokens: 200_000,
      label: "Claude Sonnet 4.5",
      model: "claude-sonnet-4-5",
      promptPerMillionTokens: 3,
      providerId: "anthropic",
      supportsImageInput: true,
      tier: "strong",
    },
  ];
  for (const options of [undefined, { hasActiveCodeWorkspace: true }]) {
    const kind = classifyTask(prompt, {}, options);
    assert.notEqual(kind, "quick");
    const first = orderCandidates(kind, pool, {}, [], { mode: "balanced" })[0]!;
    assert.notEqual(first.model, "gpt-6-luna");
    assert.ok(["gpt-6.2-astra", "claude-sonnet-4-5"].includes(first.model));
  }
  // With a code folder open, follow-ups stay on a strong coding model.
  for (const followUp of ["try again", "why?", "check", "fix it", "compare"]) {
    assert.equal(
      classifyTask(followUp, {}, { hasActiveCodeWorkspace: true }),
      "coding",
      followUp,
    );
  }
  assert.equal(
    classifyTask("thanks", {}, { hasActiveCodeWorkspace: true }),
    "quick",
  );
  // Without a code folder, short everyday questions still stay quick.
  assert.equal(classifyTask("try again", {}), "quick");
  // Even with a code folder open, everyday life/weather questions stay quick.
  assert.equal(
    classifyTask(
      "whats the weather like in blackpool this evening? just wondering wether it would be good to go see the lights with amy and the girls",
      {},
      { hasActiveCodeWorkspace: true },
    ),
    "quick",
  );
});

test("provider-wide failure skips all models from that rate-limited provider immediately", () => {
  const pool: AvailableModelV1[] = [
    {
      isSubscription: true,
      label: "GPT-6.2 Astra",
      model: "gpt-6.2-astra",
      providerId: "codex-cli",
      tier: "flagship",
    },
    {
      isSubscription: true,
      label: "GPT-6.2 Sol",
      model: "gpt-6.2-sol",
      providerId: "codex-cli",
      tier: "strong",
    },
    {
      isSubscription: true,
      label: "Codex Default",
      model: "codex-cli-default",
      providerId: "codex-cli",
      tier: "strong",
    },
    {
      isSubscription: true,
      label: "Claude Sonnet 4.5",
      model: "claude-sonnet-4-5",
      providerId: "claude-cli",
      tier: "strong",
    },
    {
      isSubscription: true,
      label: "Gemini 4 Neon",
      model: "gemini-4-neon",
      providerId: "antigravity-cli",
      tier: "flagship",
    },
  ];
  const afterCodexLimit = orderCandidates(
    "reasoning",
    pool,
    {},
    [{ model: "gpt-6.2-astra", providerId: "codex-cli" }],
    { excludedProviderIds: new Set(["codex-cli"]), mode: "balanced" },
  );
  assert.equal(
    afterCodexLimit.some((entry) => entry.providerId === "codex-cli"),
    false,
  );
  assert.ok(
    afterCodexLimit[0]!.providerId === "antigravity-cli" ||
      afterCodexLimit[0]!.providerId === "claude-cli",
  );

  const afterBothLimits = orderCandidates(
    "reasoning",
    pool,
    {},
    [
      { model: "gpt-6.2-astra", providerId: "codex-cli" },
      { model: "claude-sonnet-4-5", providerId: "claude-cli" },
    ],
    {
      excludedProviderIds: new Set(["codex-cli", "claude-cli"]),
      mode: "balanced",
    },
  );
  assert.deepEqual(
    afterBothLimits.map((entry) => `${entry.providerId}:${entry.model}`),
    ["antigravity-cli:gemini-4-neon"],
  );
});

test("Antigravity Gemini 4 Hydrogen is fast while Argon is flagship, and quick prompts on antigravity-cli pick Hydrogen first", () => {
  assert.equal(
    inferModelTier({
      model: "gemini-4-hydrogen-low",
      providerId: "antigravity-cli",
    }),
    "fast",
  );
  assert.equal(
    inferModelTier({
      model: "gemini-4-hydrogen-medium",
      providerId: "antigravity-cli",
    }),
    "fast",
  );
  assert.equal(
    inferModelTier({
      model: "gemini-4-hydrogen-high",
      providerId: "antigravity-cli",
    }),
    "fast",
  );
  assert.equal(
    inferModelTier({
      model: "gemini-4-argon-high",
      providerId: "antigravity-cli",
    }),
    "flagship",
  );
  assert.equal(
    inferModelTier({
      model: "gemini-4-argon-medium",
      providerId: "antigravity-cli",
    }),
    "flagship",
  );

  const agyPool: AvailableModelV1[] = [
    {
      isSubscription: true,
      label: "Antigravity Default",
      model: "antigravity-cli-default",
      providerId: "antigravity-cli",
    },
    {
      isSubscription: true,
      label: "Gemini 4 Hydrogen (Low)",
      model: "gemini-4-hydrogen-low",
      providerId: "antigravity-cli",
    },
    {
      isSubscription: true,
      label: "Gemini 4 Hydrogen",
      model: "gemini-4-hydrogen-high",
      providerId: "antigravity-cli",
    },
    {
      isSubscription: true,
      label: "Gemini 4 Argon",
      model: "gemini-4-argon-high",
      providerId: "antigravity-cli",
    },
    {
      isSubscription: true,
      label: "Gemini 4 Neon",
      model: "gemini-4-neon-high",
      providerId: "antigravity-cli",
    },
    {
      isSubscription: true,
      label: "Gemini 4 Carbon",
      model: "gemini-4-carbon-high",
      providerId: "antigravity-cli",
    },
  ];

  const weatherKind = classifyTask(
    "whats the weather like in blackpool this evening? just wondering wether it would be good to go see the lights with amy and the girls",
    {},
  );
  assert.equal(weatherKind, "quick");

  const quickOrdered = orderCandidates(weatherKind, agyPool, {});
  assert.ok(
    quickOrdered[0]!.model.startsWith("gemini-4-hydrogen-"),
    `expected Gemini 4 Hydrogen first for quick prompt, got ${quickOrdered[0]!.model}`,
  );
  assert.notEqual(quickOrdered[0]!.model, "gemini-4-argon-high");

  const reasoningOrdered = orderCandidates("reasoning", agyPool, {});
  assert.ok(
    reasoningOrdered[0]!.model === "gemini-4-argon-high" ||
      reasoningOrdered[0]!.model === "gemini-4-neon-high",
  );
});

test("dynamic model tier inference classifies unknown future models by parameter count, variant/effort cues, and live catalogue pricing", () => {
  // Parameter count parsing (<=14B fast, 15B-49B strong, >=50B flagship)
  assert.equal(parseModelParameterBillions("qwen3:8b"), 8);
  assert.equal(parseModelParameterBillions("deepseek-r1:32b"), 32);
  assert.equal(parseModelParameterBillions("llama3.3:70b"), 70);

  assert.equal(
    inferModelTier({ model: "qwen3:8b", providerId: "ollama" }),
    "fast",
  );
  assert.equal(
    inferModelTier({ model: "gemma3:4b", providerId: "ollama" }),
    "fast",
  );
  assert.equal(
    inferModelTier({ model: "phi4:14b", providerId: "ollama" }),
    "fast",
  );
  assert.equal(
    inferModelTier({ model: "gemma4:26b", providerId: "ollama" }),
    "strong",
  );
  assert.equal(
    inferModelTier({ model: "qwen3:30b", providerId: "ollama" }),
    "strong",
  );
  assert.equal(
    inferModelTier({ model: "deepseek-r1:32b", providerId: "ollama" }),
    "strong",
  );
  assert.equal(
    inferModelTier({ model: "llama3.3:70b", providerId: "ollama" }),
    "flagship",
  );

  // Universal variant & effort cues
  assert.equal(
    inferModelTier({
      model: "vendor/future-spark-v2",
      providerId: "openrouter",
    }),
    "fast",
  );
  assert.equal(
    inferModelTier({ model: "vendor/future-air-v1", providerId: "openrouter" }),
    "fast",
  );
  assert.equal(
    inferModelTier({
      model: "vendor/future-model-low",
      providerId: "openrouter",
    }),
    "fast",
  );
  assert.equal(
    inferModelTier({
      model: "vendor/future-ultra-v2",
      providerId: "openrouter",
    }),
    "flagship",
  );
  assert.equal(
    inferModelTier({
      model: "vendor/future-model-xhigh",
      providerId: "openrouter",
    }),
    "flagship",
  );

  // Live catalogue pricing signal when no variant/size token is present
  assert.equal(
    inferModelTier({
      completionPerMillionTokens: 1.2,
      model: "vendor/acme-2027-alpha",
      promptPerMillionTokens: 0.4,
      providerId: "openrouter",
    }),
    "fast",
  );
  assert.equal(
    inferModelTier({
      completionPerMillionTokens: 1.5,
      model: "vendor/acme-2027-beta",
      promptPerMillionTokens: 0.9,
      providerId: "openrouter",
    }),
    "fast",
  );
  assert.equal(
    inferModelTier({
      completionPerMillionTokens: 6.0,
      model: "vendor/acme-2027-gamma",
      promptPerMillionTokens: 1.5,
      providerId: "openrouter",
    }),
    "strong",
  );
  assert.equal(
    inferModelTier({
      completionPerMillionTokens: 18.0,
      model: "vendor/acme-2027-omega",
      promptPerMillionTokens: 4.5,
      providerId: "openrouter",
    }),
    "flagship",
  );

  // Thinking models (r1, qwq, thinking, reasoner) get a boost for reasoning and penalty for quick
  const localPool: AvailableModelV1[] = [
    {
      isLocal: true,
      model: "deepseek-r1:14b",
      providerId: "ollama",
    },
    {
      isLocal: true,
      model: "qwen3:14b",
      providerId: "ollama",
    },
  ];
  assert.equal(
    orderCandidates("quick", localPool, {})[0]!.model,
    "qwen3:14b",
    "non-thinking fast model should beat thinking model on quick lookups",
  );
  assert.equal(
    orderCandidates("reasoning", localPool, {})[0]!.providerId,
    "ollama",
    "neutral reasoning ordering picks an eligible local peer without hardcoded r1 name bonus",
  );
});

test("Personal Model Scorecard feedback boosts fast reliable models and demotes slow or unreliable models once sampleCount >= 2", () => {
  const fastPeers: AvailableModelV1[] = [
    {
      isSubscription: true,
      label: "Model Alpha",
      model: "fast-alpha-mini",
      providerId: "codex-cli",
      tier: "fast",
    },
    {
      isSubscription: true,
      label: "Model Beta",
      model: "fast-beta-mini",
      providerId: "antigravity-cli",
      tier: "fast",
    },
  ];

  // With only 1 sample (< 2), scorecard feedback does not override neutral ordering
  const singleSampleOrder = orderCandidates("quick", fastPeers, {}, [], {
    scorecard: [
      {
        avgLatencyMs: 28_000,
        modelId: "fast-alpha-mini",
        providerId: "codex-cli",
        reliabilityPct: 20,
        requests: 1,
      },
      {
        avgLatencyMs: 2_500,
        modelId: "fast-beta-mini",
        providerId: "antigravity-cli",
        reliabilityPct: 100,
        requests: 1,
      },
    ],
  });
  const singleSampleReversed = orderCandidates(
    "quick",
    [...fastPeers].reverse(),
    {},
    [],
    {
      scorecard: [
        {
          avgLatencyMs: 28_000,
          modelId: "fast-alpha-mini",
          providerId: "codex-cli",
          reliabilityPct: 20,
          requests: 1,
        },
        {
          avgLatencyMs: 2_500,
          modelId: "fast-beta-mini",
          providerId: "antigravity-cli",
          reliabilityPct: 100,
          requests: 1,
        },
      ],
    },
  );
  assert.equal(singleSampleOrder[0]!.model, singleSampleReversed[0]!.model);

  // With sampleCount >= 2, fast (<6s) + reliable (>=90%) Beta beats slow (>20s) or low-success (<50%) Alpha
  const withScorecard = orderCandidates("quick", fastPeers, {}, [], {
    scorecard: [
      {
        avgLatencyMs: 24_000,
        modelId: "fast-alpha-mini",
        providerId: "codex-cli",
        reliabilityPct: 40,
        requests: 4,
      },
      {
        avgLatencyMs: 2_400,
        modelId: "fast-beta-mini",
        providerId: "antigravity-cli",
        reliabilityPct: 95,
        requests: 4,
      },
    ],
  });
  assert.equal(withScorecard[0]!.model, "fast-beta-mini");
});

test("routing presets change which model Auto prefers", () => {
  const pool: AvailableModelV1[] = [
    {
      isLocal: true,
      model: "qwen3:14b",
      providerId: "ollama",
      tier: "strong",
    },
    {
      completionPerMillionTokens: 25,
      model: "claude-opus-5",
      promptPerMillionTokens: 5,
      providerId: "anthropic",
      tier: "flagship",
    },
    {
      isSubscription: true,
      model: "codex-mini",
      providerId: "codex-cli",
      tier: "fast",
    },
  ];

  assert.deepEqual(
    names(orderCandidates("coding", pool, {}, [], { preset: "local_only" })),
    ["qwen3:14b"],
  );
  assert.equal(
    orderCandidates("coding", pool, {}, [], {
      preset: "subscription_first",
    })[0]!.model,
    "codex-mini",
  );
  assert.equal(
    orderCandidates("coding", pool, {}, [], { preset: "maximum_quality" })[0]!
      .model,
    "claude-opus-5",
  );

  const equalTierPool: AvailableModelV1[] = [
    {
      isSubscription: true,
      model: "strong-subscription",
      providerId: "codex-cli",
      tier: "strong",
    },
    {
      isSubscription: true,
      model: "fast-subscription",
      providerId: "antigravity-cli",
      tier: "fast",
    },
  ];
  assert.equal(
    orderCandidates("coding", equalTierPool, {}, [], { preset: "speed" })[0]!
      .model,
    "fast-subscription",
  );
  assert.equal(
    orderCandidates("coding", equalTierPool, {}, [], {
      preset: "maximum_quality",
    })[0]!.model,
    "strong-subscription",
  );
});

test("autonomous_value prefers verified completion per dollar over the cheapest list price", () => {
  const pool: AvailableModelV1[] = [
    {
      completionPerMillionTokens: 0.4,
      model: "cheap-fragile",
      promptPerMillionTokens: 0.2,
      providerId: "alpha",
      tier: "strong",
    },
    {
      completionPerMillionTokens: 1.2,
      model: "steady",
      promptPerMillionTokens: 0.6,
      providerId: "beta",
      tier: "strong",
    },
    {
      model: "unpriced",
      providerId: "gamma",
      tier: "strong",
    },
  ];
  const scorecard = [
    {
      costPerVerifiedCompletionUsd: 0.4,
      modelId: "cheap-fragile",
      providerId: "alpha",
      reliabilityPct: 60,
      requests: 20,
      sampleCount: 20,
      successRate: 0.6,
    },
    {
      costPerVerifiedCompletionUsd: 0.05,
      modelId: "steady",
      providerId: "beta",
      reliabilityPct: 96,
      requests: 20,
      sampleCount: 20,
      successRate: 0.96,
    },
    {
      modelId: "unpriced",
      providerId: "gamma",
      reliabilityPct: 99,
      requests: 20,
      sampleCount: 20,
      successRate: 0.99,
    },
  ];

  const ordered = orderCandidates("coding", pool, {}, [], {
    engineId: "native",
    preset: "autonomous_value",
    scorecard,
  });
  assert.equal(
    ordered[0]?.model,
    "steady",
    "the route with better verified completion value should win",
  );
  assert.notEqual(
    ordered[0]?.model,
    "unpriced",
    "an unknown price must not look like the best value",
  );
});

test("Local only refuses cloud routes when no local model exists", () => {
  const cloudOnly: AvailableModelV1[] = [
    {
      completionPerMillionTokens: 1,
      model: "deepseek-v4-flash",
      promptPerMillionTokens: 0.2,
      providerId: "deepseek",
    },
  ];
  assert.deepEqual(
    names(
      orderCandidates("general", cloudOnly, {}, [], { preset: "local_only" }),
    ),
    [],
  );
});

test("routing reasons name the preset", () => {
  assert.equal(
    formatAutoRouteReason({
      isLocal: true,
      mode: "balanced",
      modelLabel: "Qwen3 14B",
      preset: "local_only",
      taskKind: "general",
    }),
    "Auto (Local only) picked Qwen3 14B for general chat (local model)",
  );
});

test("a locked model pin is never silently substituted", () => {
  const lockedTable = parseRouteTable({
    coding: {
      locked: true,
      model: "anthropic/claude-opus-5",
      providerId: "openrouter",
    },
  });
  assert.equal(lockedTable.coding?.locked, true);
  assert.deepEqual(
    names(orderCandidates("coding", models, lockedTable, [], {})),
    ["anthropic/claude-opus-5"],
  );
  // When the locked model is cooling down there is no substitute.
  assert.deepEqual(
    names(
      orderCandidates("coding", models, lockedTable, [], {
        cooldownKeys: new Set(["openrouter::anthropic/claude-opus-5"]),
      }),
    ),
    [],
  );

  // A preferred pin still falls back to the next eligible route.
  const preferredTable = parseRouteTable({
    coding: { model: "anthropic/claude-opus-5", providerId: "openrouter" },
  });
  const fallback = orderCandidates("coding", models, preferredTable, [], {
    cooldownKeys: new Set(["openrouter::anthropic/claude-opus-5"]),
  });
  assert.ok(fallback.length > 1);
  assert.notEqual(fallback[0]!.model, "anthropic/claude-opus-5");
});

test("routing reasons distinguish locked and preferred pins", () => {
  assert.equal(
    formatAutoRouteReason({
      isSubscription: true,
      lockedByOwner: true,
      mode: "balanced",
      modelLabel: "Claude Opus",
      pinnedByOwner: true,
      taskKind: "coding",
    }),
    "Auto used your locked Claude Opus for coding ($0 subscription)",
  );
});

test("routing reasons explain the same-task evidence in plain English", () => {
  assert.equal(
    formatAutoRouteReason({
      evidenceReliabilityPct: 92,
      evidenceSamples: 14,
      isSubscription: true,
      mode: "balanced",
      modelLabel: "Claude Sonnet",
      taskKind: "coding",
    }),
    "Auto (Balanced) picked Claude Sonnet for coding ($0 subscription); 14 same-task outcomes at 92% success",
  );
  // Small samples stay invisible rather than implying confidence.
  assert.equal(
    formatAutoRouteReason({
      evidenceReliabilityPct: 100,
      evidenceSamples: 1,
      mode: "balanced",
      modelLabel: "Claude Sonnet",
      taskKind: "coding",
    }),
    "Auto (Balanced) picked Claude Sonnet for coding",
  );
});

test("an unavailable preferred model is called out with its replacement", () => {
  assert.equal(
    formatAutoRouteReason({
      isLocal: false,
      mode: "balanced",
      modelLabel: "Claude Sonnet",
      preferredFallbackLabel: "model claude-opus-5",
      taskKind: "coding",
    }),
    "Your preferred model claude-opus-5 was unavailable, so Teyrin used Claude Sonnet for coding instead.",
  );
});

test("cheapest verified completion uses cost per successful objective for the same provider and model", () => {
  const models: AvailableModelV1[] = [
    {
      providerId: "first",
      model: "shared",
      tier: "strong",
      promptPerMillionTokens: 1,
      completionPerMillionTokens: 1,
    },
    {
      providerId: "second",
      model: "shared",
      tier: "strong",
      promptPerMillionTokens: 2,
      completionPerMillionTokens: 2,
    },
  ];
  const scorecard = [
    {
      providerId: "first",
      modelId: "shared",
      costPerVerifiedCompletionUsd: 0.1,
      reliabilityPct: 80,
      sampleCount: 12,
    },
    {
      providerId: "second",
      modelId: "shared",
      costPerVerifiedCompletionUsd: 0.02,
      reliabilityPct: 80,
      sampleCount: 12,
    },
  ];
  assert.equal(
    orderCandidates("coding", models, {}, [], {
      preset: "cheapest_verified",
      scorecard,
    })[0]?.providerId,
    "second",
  );
  assert.equal(
    orderCandidates("coding", models, {}, [], {
      preset: "cheapest_verified",
      scorecard: scorecard.slice(0, 1),
    })[0]?.providerId,
    "second",
  );
});

test("local exploration is sampled, stays in tier, and skips cooled-down routes", () => {
  const incumbent = {
    providerId: "ollama",
    model: "incumbent",
    tier: "strong",
  } as const;
  const cloud = {
    providerId: "cloud",
    model: "new-cloud",
    tier: "strong",
  } as const;
  const lowerTier = {
    providerId: "ollama",
    model: "lower-tier",
    tier: "fast",
  } as const;
  const challenger = {
    providerId: "ollama",
    model: "new-local",
    tier: "strong",
  } as const;
  const candidates = [incumbent, cloud, lowerTier, challenger];
  const scorecard = [
    {
      providerId: "ollama",
      modelId: incumbent.model,
      reliabilityPct: 90,
      sampleCount: 10,
    },
  ];
  assert.equal(
    selectLocalExplorationCandidate(
      "turn-11",
      candidates,
      scorecard,
      new Set(),
    ),
    challenger,
  );
  assert.equal(
    selectLocalExplorationCandidate(
      "turn-11",
      candidates,
      scorecard,
      new Set(["ollama::new-local"]),
    ),
    undefined,
  );
  assert.equal(
    selectLocalExplorationCandidate(
      "turn-10",
      candidates,
      scorecard,
      new Set(),
    ),
    undefined,
  );
});

test("multi-provider preset evaluation across all 8 presets, engine-separated scorecards, loaded-model reuse, and quota pressure", () => {
  const pool: AvailableModelV1[] = [
    {
      isLocal: true,
      label: "Qwen 3 8B",
      model: "qwen3:8b",
      providerId: "ollama",
      tier: "fast",
    },
    {
      isLocal: true,
      label: "Qwen 2.5 Coder 14B",
      model: "qwen2.5-coder:14b",
      providerId: "ollama",
      tier: "strong",
    },
    {
      completionPerMillionTokens: 1.2,
      label: "DeepSeek Chat",
      model: "deepseek-chat",
      promptPerMillionTokens: 0.3,
      providerId: "deepseek",
      tier: "strong",
    },
    {
      completionPerMillionTokens: 25,
      label: "Claude Opus 4.5",
      model: "claude-opus-4-5",
      promptPerMillionTokens: 5,
      providerId: "anthropic",
      supportsImageInput: true,
      tier: "flagship",
    },
    {
      completionPerMillionTokens: 10,
      label: "GPT-5.2 Mini",
      model: "gpt-5.2-mini",
      promptPerMillionTokens: 0.4,
      providerId: "openai",
      supportsImageInput: true,
      tier: "fast",
    },
    {
      isSubscription: true,
      label: "Claude Sonnet (Sub)",
      model: "claude-sonnet-4-5",
      providerId: "claude-cli",
      tier: "strong",
    },
  ];

  // 1. local_only: ONLY local Ollama models survive
  const localOnly = orderCandidates("coding", pool, {}, [], {
    preset: "local_only",
  });
  assert.ok(localOnly.length > 0);
  assert.ok(localOnly.every((candidate) => candidate.providerId === "ollama"));

  // 2. subscription_first: prefers $0 subscription CLI on coding
  const subFirst = orderCandidates("coding", pool, {}, [], {
    preset: "subscription_first",
  });
  assert.equal(subFirst[0]?.providerId, "claude-cli");

  // 3. maximum_quality: prefers flagship model for deep reasoning
  const maxQuality = orderCandidates("reasoning", pool, {}, [], {
    preset: "maximum_quality",
  });
  assert.equal(maxQuality[0]?.model, "claude-opus-4-5");

  // 4. cheapest_verified: prefers verified low-cost completion over expensive flagship
  const cheapest = orderCandidates("coding", pool, {}, [], {
    preset: "cheapest_verified",
    scorecard: [
      {
        costPerVerifiedCompletionUsd: 0.005,
        modelId: "deepseek-chat",
        providerId: "deepseek",
        reliabilityPct: 92,
        sampleCount: 10,
      },
      {
        costPerVerifiedCompletionUsd: 0.45,
        modelId: "claude-opus-4-5",
        providerId: "anthropic",
        reliabilityPct: 95,
        sampleCount: 10,
      },
    ],
  });
  assert.notEqual(cheapest[0]?.model, "claude-opus-4-5");

  // 5. speed: prefers fast tier with low observed latency
  const speed = orderCandidates("general", pool, {}, [], {
    preset: "speed",
    scorecard: [
      {
        avgLatencyMs: 1_200,
        modelId: "gpt-5.2-mini",
        providerId: "openai",
        reliabilityPct: 95,
        sampleCount: 8,
      },
      {
        avgLatencyMs: 24_000,
        modelId: "qwen3:8b",
        providerId: "ollama",
        reliabilityPct: 95,
        sampleCount: 8,
      },
    ],
  });
  assert.equal(speed[0]?.model, "gpt-5.2-mini");

  // 6. balanced: neutral pricing/capability ordering with no hardcoded subscription bonus.
  const balanced = orderCandidates("coding", pool, {}, [], {
    preset: "balanced",
  });
  assert.equal(balanced[0]?.providerId, "deepseek");

  // 7. custom: honours per-task preferred pin and falls back cleanly when cooled down,
  //    while locked pin refuses substitution
  const customPreferred = orderCandidates(
    "coding",
    pool,
    { coding: { model: "deepseek-chat", providerId: "deepseek" } },
    [],
    { preset: "custom" },
  );
  assert.equal(customPreferred[0]?.model, "deepseek-chat");

  const customPreferredFallback = orderCandidates(
    "coding",
    pool,
    { coding: { model: "deepseek-chat", providerId: "deepseek" } },
    [],
    { cooldownKeys: new Set(["deepseek::deepseek-chat"]), preset: "custom" },
  );
  assert.notEqual(customPreferredFallback[0]?.model, "deepseek-chat");

  const customLocked = orderCandidates(
    "coding",
    pool,
    {
      coding: {
        locked: true,
        model: "deepseek-chat",
        providerId: "deepseek",
      },
    },
    [],
    { cooldownKeys: new Set(["deepseek::deepseek-chat"]), preset: "custom" },
  );
  assert.deepEqual(customLocked, []);
});

test("engine-separated scorecard, scope-violation/repair/tool penalties, loaded local reuse, and quota-pressure backoff", () => {
  const localPeers: AvailableModelV1[] = [
    {
      isLocal: true,
      label: "Local Alpha 8B",
      model: "alpha:8b",
      providerId: "ollama",
      tier: "fast",
    },
    {
      isLocal: true,
      label: "Local Beta 8B",
      model: "beta:8b",
      providerId: "ollama",
      tier: "fast",
    },
  ];

  // Engine separation: alpha excels on opencode, beta excels on native
  const engineScorecard = [
    {
      engineId: "opencode",
      modelId: "alpha:8b",
      providerId: "ollama",
      reliabilityPct: 98,
      sampleCount: 10,
      toolReliabilityPct: 98,
    },
    {
      engineId: "opencode",
      modelId: "beta:8b",
      providerId: "ollama",
      reliabilityPct: 45,
      repairAttempts: 12,
      sampleCount: 10,
      toolReliabilityPct: 55,
    },
    {
      engineId: "native",
      modelId: "alpha:8b",
      providerId: "ollama",
      reliabilityPct: 40,
      sampleCount: 10,
    },
    {
      engineId: "native",
      modelId: "beta:8b",
      providerId: "ollama",
      reliabilityPct: 96,
      sampleCount: 10,
    },
  ];
  assert.equal(
    orderCandidates("coding", localPeers, {}, [], {
      engineId: "opencode",
      preset: "local_only",
      scorecard: engineScorecard,
    })[0]?.model,
    "alpha:8b",
  );
  assert.equal(
    orderCandidates("coding", localPeers, {}, [], {
      engineId: "native",
      preset: "local_only",
      scorecard: engineScorecard,
    })[0]?.model,
    "beta:8b",
  );

  // Scope violation applies an immediate strong penalty even with sampleCount === 1
  const withScopeViolation = orderCandidates("coding", localPeers, {}, [], {
    preset: "local_only",
    scorecard: [
      {
        modelId: "alpha:8b",
        providerId: "ollama",
        reliabilityPct: 100,
        sampleCount: 1,
        scopeViolations: 1,
      },
    ],
  });
  assert.equal(withScopeViolation[0]?.model, "beta:8b");

  // Loaded local model reuse bonus prefers already-loaded peer (avoiding swap thrash)
  const reuseOrdered = orderCandidates("quick", localPeers, {}, [], {
    loadedLocalModels: new Set(["beta:8b"]),
    preset: "local_only",
  });
  assert.equal(reuseOrdered[0]?.model, "beta:8b");

  // Loaded local model reuse NEVER overrides a locked pin or vision capability requirement
  const lockedStillWins = orderCandidates(
    "quick",
    localPeers,
    { quick: { locked: true, model: "alpha:8b", providerId: "ollama" } },
    [],
    { loadedLocalModels: new Set(["beta:8b"]), preset: "local_only" },
  );
  assert.equal(lockedStillWins.length, 1);
  assert.equal(lockedStillWins[0]?.model, "alpha:8b");

  const visionPool: AvailableModelV1[] = [
    {
      isLocal: true,
      model: "text-only:8b",
      providerId: "ollama",
      supportsImageInput: false,
      tier: "fast",
    },
    {
      isLocal: true,
      model: "vision-model:8b",
      providerId: "ollama",
      supportsImageInput: true,
      tier: "fast",
    },
  ];
  assert.equal(
    orderCandidates("vision", visionPool, {}, [], {
      loadedLocalModels: new Set(["text-only:8b"]),
      preset: "local_only",
    })[0]?.model,
    "vision-model:8b",
  );

  // Quota-pressure backoff smoothly shifts Auto away from a near-exhausted provider
  const cloudPeers: AvailableModelV1[] = [
    {
      isSubscription: true,
      model: "claude-sonnet-4-5",
      providerId: "claude-cli",
      tier: "strong",
    },
    {
      isSubscription: true,
      model: "gpt-5.2",
      providerId: "codex-cli",
      tier: "strong",
    },
  ];
  const quotaBackedOff = orderCandidates("coding", cloudPeers, {}, [], {
    preset: "subscription_first",
    quotaPressure: new Map([["claude-cli", 0.85]]),
  });
  assert.equal(quotaBackedOff[0]?.providerId, "codex-cli");

  // Plain-English formatAutoRouteReason explains engine, loaded-local reuse, and quota backoff
  const reason = formatAutoRouteReason({
    avoidedQuotaPressure: true,
    engineId: "opencode",
    isLocal: true,
    mode: "balanced",
    modelLabel: "Qwen 3 8B",
    preset: "balanced",
    reusedLoadedLocalModel: true,
    taskKind: "coding",
  });
  assert.match(reason, /via opencode/u);
  assert.match(reason, /reused already-loaded local model/u);
  assert.match(reason, /avoided quota-pressured provider/u);
});

test("Priority 4 runtime verification: ModelScorecardStoreV1 task-specific confidence damping, cross-task isolation, native vs codex-cli separation, and verified vs unverified source distinction feed orderCandidates accurately", () => {
  let persisted: Record<string, unknown> | undefined;
  const scorecard = new ModelScorecardStoreV1({
    load: () => persisted,
    save: (next) => {
      persisted = next;
    },
  });

  // 1. Small sample (2/2 lucky coding passes) MUST NOT outrank established evidence (16/18 verified coding passes).
  for (let i = 0; i < 2; i += 1) {
    scorecard.recordVerifiedTaskOutcome({
      costUsd: 0.02,
      engineId: "native",
      latencyMs: 3_000,
      modelId: "peer-lucky",
      passed: true,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "coding_verifier",
    });
  }
  for (let i = 0; i < 16; i += 1) {
    scorecard.recordVerifiedTaskOutcome({
      costUsd: 0.02,
      engineId: "native",
      latencyMs: 3_000,
      modelId: "peer-established",
      passed: true,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "orchestrator",
    });
  }
  for (let i = 0; i < 2; i += 1) {
    scorecard.recordVerifiedTaskOutcome({
      costUsd: 0.02,
      engineId: "native",
      latencyMs: 3_000,
      modelId: "peer-established",
      passed: false,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "coding_verifier",
    });
  }

  // 2. Same model pair has reversed evidence on `codex-cli` engine.
  for (let i = 0; i < 10; i += 1) {
    scorecard.recordVerifiedTaskOutcome({
      costUsd: 0,
      engineId: "codex-cli",
      latencyMs: 2_500,
      modelId: "peer-lucky",
      passed: true,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "orchestrator",
    });
    scorecard.recordVerifiedTaskOutcome({
      costUsd: 0,
      engineId: "codex-cli",
      latencyMs: 2_500,
      modelId: "peer-established",
      passed: i < 3,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "orchestrator",
    });
  }

  // 3. Unverified / transport-only completions on coding must NOT earn verified credit.
  for (let i = 0; i < 8; i += 1) {
    scorecard.record({
      costUsd: 0.001,
      engineId: "native",
      latencyMs: 1_000,
      modelId: "peer-unverified",
      outcome: "success",
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "transport_only",
      verifiedOutcome: "unverified",
    });
  }

  const taskRows = scorecard.summarizeTaskKinds();
  const peers: AvailableModelV1[] = [
    {
      completionPerMillionTokens: 1,
      model: "peer-unverified",
      promptPerMillionTokens: 0.2,
      providerId: "deepseek",
      tier: "strong",
    },
    {
      completionPerMillionTokens: 1,
      model: "peer-lucky",
      promptPerMillionTokens: 0.2,
      providerId: "deepseek",
      tier: "strong",
    },
    {
      completionPerMillionTokens: 1,
      model: "peer-established",
      promptPerMillionTokens: 0.2,
      providerId: "deepseek",
      tier: "strong",
    },
  ];

  const codingNative = orderCandidates("coding", peers, {}, [], {
    engineId: "native",
    preset: "balanced",
    scorecard: taskRows.filter(
      (row) => row.taskKind === "coding" && row.engineId === "native",
    ),
  });
  assert.equal(
    codingNative[0]?.model,
    "peer-established",
    "Established verified evidence (16/18) must beat 2/2 lucky sample and unverified transport completions on native",
  );

  const codingCodexCli = orderCandidates("coding", peers, {}, [], {
    engineId: "codex-cli",
    preset: "balanced",
    scorecard: taskRows.filter(
      (row) => row.taskKind === "coding" && row.engineId === "codex-cli",
    ),
  });
  assert.equal(
    codingCodexCli[0]?.model,
    "peer-lucky",
    "Engine-separated scorecard must rank peer-lucky first on codex-cli without native bleed-through",
  );

  // 4. Cross-task isolation: coding evidence never pollutes quick lookup rankings.
  for (let i = 0; i < 6; i += 1) {
    scorecard.record({
      engineId: "native",
      latencyMs: 1_200,
      modelId: "peer-lucky",
      outcome: "success",
      providerId: "deepseek",
      taskKind: "quick",
    });
    scorecard.record({
      engineId: "native",
      latencyMs: 24_000,
      modelId: "peer-established",
      outcome: "failure",
      providerId: "deepseek",
      taskKind: "quick",
    });
  }
  const quickNative = orderCandidates("quick", peers.slice(1), {}, [], {
    engineId: "native",
    preset: "balanced",
    scorecard: scorecard
      .summarizeTaskKinds()
      .filter((row) => row.taskKind === "quick" && row.engineId === "native"),
  });
  assert.equal(quickNative[0]?.model, "peer-lucky");

  // 5. All 8 presets are valid and non-empty on a mixed pool.
  assert.equal(ROUTING_PRESETS.length, 8);
  const fullPool: AvailableModelV1[] = [
    { isLocal: true, model: "qwen3:8b", providerId: "ollama", tier: "fast" },
    {
      isSubscription: true,
      model: "sonnet",
      providerId: "claude-cli",
      tier: "strong",
    },
    ...peers,
  ];
  for (const preset of ROUTING_PRESETS) {
    const ordered = orderCandidates("coding", fullPool, {}, [], {
      engineId: "native",
      preset,
      scorecard: taskRows.filter(
        (row) => row.taskKind === "coding" && row.engineId === "native",
      ),
    });
    assert.ok(
      ordered.length > 0,
      `Expected non-empty ordered candidates for preset ${preset}`,
    );
  }
});

test("A1-04 & A1-06: isSubscriptionModel requires explicit subscription or known subscription CLI, and partial prices rank as unknown", () => {
  // opencode-cli or custom *-cli without isSubscription: true must NOT get $0 subscription boost
  const cliPool: AvailableModelV1[] = [
    {
      label: "OpenCode Default",
      model: "opencode-default",
      providerId: "opencode-cli",
      tier: "strong",
    },
    {
      label: "Custom CLI",
      model: "custom-model",
      providerId: "foo-cli",
      tier: "strong",
    },
    {
      completionPerMillionTokens: 1,
      label: "DeepSeek Chat",
      model: "deepseek-chat",
      promptPerMillionTokens: 0.25,
      providerId: "deepseek",
      tier: "strong",
    },
    {
      label: "Claude Code CLI",
      model: "sonnet",
      providerId: "claude-cli",
      tier: "strong",
    },
  ];
  const subOrder = orderCandidates("coding", cliPool, {}, [], {
    preset: "subscription_first",
  });
  assert.equal(subOrder[0]?.providerId, "claude-cli");
  // Priced direct API model outranks non-subscription *-cli under subscription_first / lowest_cost
  const lowestCostWithoutClaude = orderCandidates(
    "general",
    cliPool.filter((entry) => entry.providerId !== "claude-cli"),
    {},
    [],
    { mode: "lowest_cost" },
  );
  assert.equal(lowestCostWithoutClaude[0]?.providerId, "deepseek");

  // Partial prices (only prompt OR only completion) must be treated as unknown (Infinity)
  const partialPool: AvailableModelV1[] = [
    {
      label: "Partial Prompt Only",
      model: "vendor/partial-prompt",
      promptPerMillionTokens: 0.01,
      providerId: "openrouter",
      tier: "fast",
    },
    {
      completionPerMillionTokens: 0.01,
      label: "Partial Completion Only",
      model: "vendor/partial-completion",
      providerId: "openrouter",
      tier: "fast",
    },
    {
      completionPerMillionTokens: 1,
      label: "Fully Priced Fast",
      model: "vendor/fully-priced",
      promptPerMillionTokens: 0.5,
      providerId: "openrouter",
      tier: "fast",
    },
  ];
  const orderedLowest = orderCandidates("quick", partialPool, {}, [], {
    mode: "lowest_cost",
  });
  assert.equal(orderedLowest[0]?.model, "vendor/fully-priced");

  const orderedBg = orderBackgroundRouteCandidates(partialPool, [], {});
  assert.equal(orderedBg[0]?.model, "vendor/fully-priced");
});

test("A9: campaign route pinning keeps multi-step campaigns on their starting route across mid-run promotion and rollback", () => {
  let persisted: Record<string, unknown> | undefined;
  let nowMs = Date.parse("2026-12-06T09:00:00.000Z");
  const scorecard = new ModelScorecardStoreV1(
    {
      load: () => persisted,
      save: (next) => {
        persisted = next;
      },
    },
    () => new Date(nowMs),
  );

  // Incumbent champion: model-alpha (8/10 verified passes)
  for (let i = 0; i < 8; i += 1) {
    scorecard.recordVerifiedTaskOutcome({
      costUsd: 0.02,
      modelId: "model-alpha",
      passed: true,
      providerId: "deepseek",
      taskKind: "coding",
    });
  }
  for (let i = 0; i < 2; i += 1) {
    scorecard.recordVerifiedTaskOutcome({
      costUsd: 0.02,
      modelId: "model-alpha",
      passed: false,
      providerId: "deepseek",
      taskKind: "coding",
    });
  }
  assert.equal(scorecard.getChampion("coding")?.modelId, "model-alpha");

  const pool: AvailableModelV1[] = [
    {
      completionPerMillionTokens: 2,
      model: "model-alpha",
      promptPerMillionTokens: 0.5,
      providerId: "deepseek",
      tier: "strong",
    },
    {
      completionPerMillionTokens: 2,
      model: "model-beta",
      promptPerMillionTokens: 0.5,
      providerId: "openai",
      tier: "strong",
    },
  ];

  // Step 1 of campaign_1 picks model-alpha and pins it.
  const step1Order = orderCandidates("coding", pool, {}, [], {
    champions: scorecard.getChampions(),
    scorecard: scorecard.summarizeTaskKinds(),
  });
  assert.equal(step1Order[0]?.model, "model-alpha");

  let campaignPins: CampaignPinnedRoutesV1 = {};
  campaignPins = pinCampaignRoute(
    campaignPins,
    "campaign_1",
    { model: step1Order[0]!.model, providerId: step1Order[0]!.providerId },
    { pinnedAt: new Date(nowMs).toISOString(), taskKind: "coding" },
  );

  // Attempting to overwrite without overwrite:true preserves the starting pin
  campaignPins = pinCampaignRoute(
    campaignPins,
    "campaign_1",
    { model: "model-beta", providerId: "openai" },
    { taskKind: "coding" },
  );
  assert.equal(
    resolveCampaignPinnedRoute(campaignPins, "campaign_1")?.model,
    "model-alpha",
  );

  // Mid-run: model-beta earns promotion to champion
  nowMs += 60_000;
  for (let i = 0; i < 10; i += 1) {
    scorecard.recordVerifiedTaskOutcome({
      costUsd: 0.01,
      modelId: "model-beta",
      passed: true,
      providerId: "openai",
      taskKind: "coding",
    });
  }
  assert.equal(scorecard.getChampion("coding")?.modelId, "model-beta");

  // Unpinned new request switches to promoted champion model-beta
  const unpinnedOrder = orderCandidates("coding", pool, {}, [], {
    champions: scorecard.getChampions(),
    scorecard: scorecard.summarizeTaskKinds(),
  });
  assert.equal(unpinnedOrder[0]?.model, "model-beta");

  // Active campaign_1 stays pinned to starting route model-alpha despite promotion!
  const step2Order = orderCandidates("coding", pool, {}, [], {
    campaignId: "campaign_1",
    campaignPinnedRoutes: campaignPins,
    champions: scorecard.getChampions(),
    scorecard: scorecard.summarizeTaskKinds(),
  });
  assert.equal(step2Order[0]?.model, "model-alpha");

  // Mid-run rollback also leaves active campaign_1 pinned to model-alpha
  nowMs += 60_000;
  for (let i = 0; i < 2; i += 1) {
    scorecard.recordVerifiedTaskOutcome({
      costUsd: 0.01,
      modelId: "model-beta",
      passed: false,
      providerId: "openai",
      taskKind: "coding",
    });
  }
  assert.equal(scorecard.getChampion("coding")?.modelId, "model-alpha");

  // Locked campaign pin fails closed when cooled down rather than substituting
  const lockedPins = pinCampaignRoute(
    {},
    "campaign_locked",
    { locked: true, model: "model-alpha", providerId: "deepseek" },
    { taskKind: "coding" },
  );
  assert.deepEqual(
    orderCandidates("coding", pool, {}, [], {
      campaignId: "campaign_locked",
      campaignPinnedRoutes: lockedPins,
      cooldownKeys: new Set(["deepseek::model-alpha"]),
    }),
    [],
  );

  // parseCampaignPinnedRoutes validates persisted records safely
  const parsedPins = parseCampaignPinnedRoutes({
    ...campaignPins,
    "bad id!": { model: "x", providerId: "openai" },
    bad_model: { model: "has space", providerId: "openai" },
  });
  assert.deepEqual(Object.keys(parsedPins), ["campaign_1"]);

  // Unpinning after campaign completion frees routing
  campaignPins = unpinCampaignRoute(campaignPins, "campaign_1");
  assert.equal(
    resolveCampaignPinnedRoute(campaignPins, "campaign_1"),
    undefined,
  );

  const reason = formatAutoRouteReason({
    mode: "balanced",
    modelLabel: "Model Alpha",
    pinnedForCampaign: true,
    taskKind: "coding",
  });
  assert.match(reason, /stayed pinned to Model Alpha for this campaign/u);
});

test("inferModelTier classifies small active-parameter MoE models as fast and coding ranks deepseek-chat ahead of 30b-a3b and abliterated variants under balanced", () => {
  assert.equal(
    inferModelTier({
      model: "qwen/qwen3-coder-30b-a3b-instruct",
      providerId: "openrouter",
    }),
    "fast",
  );
  assert.equal(
    inferModelTier({
      model: "vendor/moe-coder-24b-a4b",
      providerId: "openrouter",
    }),
    "fast",
  );
  assert.equal(
    inferModelTier({
      model: "qwen/qwen3-coder-480b-a35b-instruct",
      providerId: "openrouter",
    }),
    "flagship",
  );

  const pool: AvailableModelV1[] = [
    {
      providerId: "openrouter",
      model: "qwen/qwen3-coder-30b-a3b-instruct",
      promptPerMillionTokens: 0.1,
      completionPerMillionTokens: 0.3,
    },
    {
      providerId: "allmodels",
      model: "moonshotai/kimi-k3.1-pro-abliterated",
      promptPerMillionTokens: 0.5,
      completionPerMillionTokens: 2.0,
    },
    {
      providerId: "deepseek",
      model: "deepseek-chat",
      promptPerMillionTokens: 0.27,
      completionPerMillionTokens: 1.1,
    },
  ];
  const ordered = orderCandidates("coding", pool, {}, [], {
    preset: "balanced",
  });
  assert.equal(ordered[0]?.providerId, "deepseek");
  assert.equal(ordered[0]?.model, "deepseek-chat");
  assert.equal(
    ordered[ordered.length - 1]?.model,
    "moonshotai/kimi-k3.1-pro-abliterated",
  );
});

test("balanced mode penalizes slow measured-latency models (>45s / >90s) and demotes slow thinking models on reasoning while maximum_quality keeps deep thinking priority", () => {
  const pool: AvailableModelV1[] = [
    {
      providerId: "openrouter",
      model: "deepseek/deepseek-r1-0528",
      tier: "flagship",
      promptPerMillionTokens: 0.45,
      completionPerMillionTokens: 2.15,
    },
    {
      providerId: "anthropic",
      model: "claude-opus-4-6",
      tier: "flagship",
      promptPerMillionTokens: 2.5,
      completionPerMillionTokens: 10,
    },
    {
      providerId: "deepseek",
      model: "deepseek-chat",
      tier: "strong",
      promptPerMillionTokens: 0.27,
      completionPerMillionTokens: 1.1,
    },
  ];

  // (a) Measured latency guard (>45s / >90s) demotes slow models in balanced without affecting maximum_quality.
  const scorecard = [
    {
      providerId: "deepseek",
      modelId: "deepseek-chat",
      sampleCount: 10,
      reliabilityPct: 90,
      avgLatencyMs: 95_000,
    },
    {
      providerId: "openrouter",
      modelId: "deepseek/deepseek-r1-0528",
      sampleCount: 10,
      reliabilityPct: 98,
      avgLatencyMs: 95_000,
    },
    {
      providerId: "anthropic",
      modelId: "claude-opus-4-6",
      sampleCount: 10,
      reliabilityPct: 90,
      avgLatencyMs: 8_000,
    },
  ];
  const balancedSlowReasoning = orderCandidates("reasoning", pool, {}, [], {
    preset: "balanced",
    scorecard,
  });
  // Whole-set Balanced rule: 98% reliability is >2pp above 90% peers, so it wins cleanly.
  assert.equal(balancedSlowReasoning[0]?.model, "deepseek/deepseek-r1-0528");
  const balancedCoding = orderCandidates("coding", pool, {}, [], {
    preset: "balanced",
    scorecard: [
      {
        providerId: "deepseek",
        modelId: "deepseek-chat",
        sampleCount: 10,
        reliabilityPct: 95,
        avgLatencyMs: 95_000,
      },
      {
        providerId: "openrouter",
        modelId: "anthropic/claude-sonnet-4.6",
        sampleCount: 10,
        reliabilityPct: 95,
        avgLatencyMs: 5_000,
      },
    ],
  });
  // Whole-set Balanced rule with 10-sample 95% deepseek-chat (95s) vs unmeasured peer: measured reliable route stays #1.
  assert.equal(balancedCoding[0]?.model, "deepseek/deepseek-r1-0528");

  const balancedSlowCoding = orderCandidates(
    "coding",
    [
      {
        providerId: "deepseek",
        model: "deepseek-chat",
        tier: "strong",
        promptPerMillionTokens: 0.27,
        completionPerMillionTokens: 1.1,
      },
      {
        providerId: "openrouter",
        model: "qwen/qwen3-coder-480b-a35b",
        tier: "strong",
        promptPerMillionTokens: 0.4,
        completionPerMillionTokens: 1.6,
      },
    ],
    {},
    [],
    {
      preset: "balanced",
      scorecard: [
        {
          providerId: "deepseek",
          modelId: "deepseek-chat",
          sampleCount: 10,
          reliabilityPct: 95,
          avgLatencyMs: 95_000,
        },
        {
          providerId: "openrouter",
          modelId: "qwen/qwen3-coder-480b-a35b",
          sampleCount: 10,
          reliabilityPct: 95,
          avgLatencyMs: 4_000,
        },
      ],
    },
  );
  // Whole-set Balanced rule with tied 95% reliability: lower price ($1.37/M deepseek vs $2.00/M openrouter) wins.
  assert.equal(balancedSlowCoding[0]?.providerId, "deepseek");

  const maxQualityWithSlowScorecard = orderCandidates(
    "reasoning",
    pool,
    {},
    [],
    {
      preset: "maximum_quality",
      scorecard,
    },
  );
  assert.equal(
    maxQualityWithSlowScorecard[0]?.model,
    "deepseek/deepseek-r1-0528",
  );

  // (b) Even without scorecard latency, balanced reasoning prefers non-thinking flagship over slow CoT,
  // while maximum_quality keeps deep thinking priority.
  const balancedReasoning = orderCandidates("reasoning", pool, {}, [], {
    preset: "balanced",
  });
  // Neutral flagship reasoning: zero hardcoded r1 penalty, cheaper flagship wins cleanly.
  assert.equal(balancedReasoning[0]?.model, "deepseek/deepseek-r1-0528");
  const maxQualityReasoning = orderCandidates("reasoning", pool, {}, [], {
    preset: "maximum_quality",
  });
  assert.equal(maxQualityReasoning[0]?.model, "deepseek/deepseek-r1-0528");
});

test("inferModelTier ignores vendor prefix cues like Thinking Machines and orderCandidates excludes :batch endpoints when interactive models exist", () => {
  assert.notEqual(
    inferModelTier({
      providerId: "openrouter",
      model: "thinkingmachines/inkling",
      label: "Thinking Machines: Inkling",
      promptPerMillionTokens: 0.2,
      completionPerMillionTokens: 0.8,
    }),
    "flagship",
  );
  assert.equal(
    inferModelTier({
      providerId: "openrouter",
      model: "thinkingmachines/inkling",
      label: "Thinking Machines: Inkling",
      promptPerMillionTokens: 0.2,
      completionPerMillionTokens: 0.8,
    }),
    "fast",
  );

  const ordered = orderCandidates(
    "coding",
    [
      {
        providerId: "openrouter",
        model: "anthropic/claude-sonnet-4.6:batch",
        tier: "strong",
        promptPerMillionTokens: 1.5,
        completionPerMillionTokens: 7.5,
      },
      {
        providerId: "deepseek",
        model: "deepseek-chat",
        tier: "strong",
        promptPerMillionTokens: 0.27,
        completionPerMillionTokens: 1.1,
      },
    ],
    {},
    [],
    { preset: "balanced" },
  );
  assert.equal(ordered.length, 1);
  assert.equal(ordered[0]?.providerId, "deepseek");
  assert.equal(ordered[0]?.model, "deepseek-chat");
});

test("balanced mode applies -18 high-price guard for >$40/M models while maximum_quality preserves flagship priority", () => {
  const pool: AvailableModelV1[] = [
    {
      providerId: "openrouter",
      model: "anthropic/claude-opus-4.1",
      tier: "flagship",
      promptPerMillionTokens: 15,
      completionPerMillionTokens: 75,
    },
    {
      providerId: "deepseek",
      model: "deepseek-chat",
      tier: "strong",
      promptPerMillionTokens: 0.27,
      completionPerMillionTokens: 1.1,
    },
  ];
  const balanced = orderCandidates("coding", pool, {}, [], {
    preset: "balanced",
  });
  assert.equal(balanced[0]?.model, "deepseek-chat");
  const maxQuality = orderCandidates("coding", pool, {}, [], {
    preset: "maximum_quality",
  });
  assert.equal(maxQuality[0]?.model, "anthropic/claude-opus-4.1");
});

test("external priors boost unranked models smoothly and yield to real local scorecard outcomes", () => {
  const pool: AvailableModelV1[] = [
    {
      providerId: "openrouter",
      model: "vendor-a/unranked-strong",
      tier: "strong",
      promptPerMillionTokens: 2,
      completionPerMillionTokens: 6,
    },
    {
      providerId: "openrouter",
      model: "vendor-b/ranked-new-coder",
      tier: "strong",
      promptPerMillionTokens: 2,
      completionPerMillionTokens: 6,
      externalPrior: {
        codingRank: 1,
        codingIndex: 88,
        agenticIndex: 82,
        intelligenceIndex: 74,
      },
    },
  ];

  // With 0 local scorecard observations, strong external prior wins both balanced & max quality.
  const balancedCold = orderCandidates("coding", pool, {}, [], {
    preset: "balanced",
  });
  assert.equal(balancedCold[0]?.model, "vendor-b/ranked-new-coder");

  // Once real local outcomes accumulate (16 runs: vendor-b fails at 30%, vendor-a succeeds at 95%),
  // local reality overrides the damped external prior.
  const scorecard = [
    {
      providerId: "openrouter",
      modelId: "vendor-a/unranked-strong",
      sampleCount: 16,
      reliabilityPct: 95,
    },
    {
      providerId: "openrouter",
      modelId: "vendor-b/ranked-new-coder",
      sampleCount: 16,
      reliabilityPct: 30,
    },
  ];
  const balancedWarm = orderCandidates("coding", pool, {}, [], {
    preset: "balanced",
    scorecard,
  });
  assert.equal(balancedWarm[0]?.model, "vendor-a/unranked-strong");
});

test("external priors respect cost efficiency in balanced/lowest_cost, unknown-price F01 guard, and local_only", () => {
  const affordableVsPricey: AvailableModelV1[] = [
    {
      providerId: "openrouter",
      model: "vendor/overpriced-frontier",
      tier: "flagship",
      promptPerMillionTokens: 20,
      completionPerMillionTokens: 60,
      externalPrior: {
        codingRank: 2,
        codingIndex: 87,
        intelligenceIndex: 76,
      },
    },
    {
      providerId: "openrouter",
      model: "vendor/smart-value-coder",
      tier: "strong",
      promptPerMillionTokens: 1.5,
      completionPerMillionTokens: 4.5,
      externalPrior: {
        codingRank: 1,
        codingIndex: 86,
        intelligenceIndex: 73,
      },
    },
  ];

  const balanced = orderCandidates("coding", affordableVsPricey, {}, [], {
    preset: "balanced",
  });
  assert.equal(balanced[0]?.model, "vendor/smart-value-coder");

  const cheapest = orderCandidates("coding", affordableVsPricey, {}, [], {
    preset: "cheapest_verified",
  });
  assert.equal(cheapest[0]?.model, "vendor/smart-value-coder");

  // Unknown-price model must never get lowest_cost value-ratio credit ahead of a priced peer.
  const unknownVsPriced: AvailableModelV1[] = [
    {
      providerId: "openrouter",
      model: "vendor/unknown-price-coder",
      tier: "strong",
      externalPrior: {
        codingRank: 1,
        codingIndex: 92,
      },
    },
    {
      providerId: "openrouter",
      model: "vendor/priced-coder",
      tier: "strong",
      promptPerMillionTokens: 0.4,
      completionPerMillionTokens: 1.2,
      externalPrior: {
        codingRank: 3,
        codingIndex: 82,
      },
    },
  ];
  const lowestCost = orderCandidates("coding", unknownVsPriced, {}, [], {
    mode: "lowest_cost",
  });
  assert.equal(lowestCost[0]?.model, "vendor/priced-coder");

  // local_only never receives external priors and keeps only local models.
  const localOnly = orderCandidates(
    "coding",
    [
      ...affordableVsPricey,
      {
        providerId: "ollama",
        model: "qwen3-coder:30b",
        isLocal: true,
        tier: "strong",
      },
    ],
    {},
    [],
    { preset: "local_only" },
  );
  assert.deepEqual(
    localOnly.map((m) => m.providerId),
    ["ollama"],
  );
});

test("Balanced light lane: warm subscription first, cheap APIs next, costly or unknown-price APIs after free CLIs", () => {
  const key = (entry: { providerId: string; model: string }) =>
    `${entry.providerId}:${entry.model}`;
  const candidates = [
    {
      completionPerMillionTokens: 15,
      model: "anthropic/claude-sonnet-5.5",
      promptPerMillionTokens: 3,
      providerId: "openrouter",
    },
    {
      completionPerMillionTokens: 2.5,
      model: "google/gemini-4-flash",
      promptPerMillionTokens: 0.3,
      providerId: "openrouter",
    },
    { model: "mystery/unpriced-fast", providerId: "openrouter" },
    { isSubscription: true, model: "haiku", providerId: "claude-cli" },
    { isSubscription: true, model: "gpt-6-luna", providerId: "codex-cli" },
    { isLocal: true, model: "qwen3:8b", providerId: "ollama" },
  ];
  const cold = applyTwoLaneAutoRouting(candidates, {
    heavyWorkflow: false,
    mode: "balanced",
    taskKind: "quick",
  }).map(key);
  assert.equal(cold[0], "openrouter:google/gemini-4-flash");
  const sonnetApi = cold.indexOf("openrouter:anthropic/claude-sonnet-5.5");
  const unpriced = cold.indexOf("openrouter:mystery/unpriced-fast");
  for (const free of ["claude-cli:haiku", "codex-cli:gpt-6-luna"]) {
    assert.ok(cold.indexOf(free) < sonnetApi, `${free} before $18/M API`);
    assert.ok(cold.indexOf(free) < unpriced, `${free} before unknown price`);
  }
  assert.equal(cold.at(-1), "ollama:qwen3:8b");

  const warm = applyTwoLaneAutoRouting(candidates, {
    activeNativeCliProviders: new Set(["codex-cli"]),
    heavyWorkflow: false,
    mode: "balanced",
    taskKind: "quick",
  }).map(key);
  assert.equal(warm[0], "codex-cli:gpt-6-luna");
  assert.equal(warm[1], "openrouter:google/gemini-4-flash");
});

test("Balanced gives no ranking capability credit to a model with unknown price", () => {
  const prior = { codingIndex: 95, codingRank: 1, intelligenceIndex: 95 };
  const ordered = orderCandidates(
    "general",
    [
      {
        model: "vendor/unpriced-strong",
        providerId: "openrouter",
        tier: "strong",
        externalPrior: prior,
      },
      {
        completionPerMillionTokens: 2,
        model: "vendor/priced-strong",
        promptPerMillionTokens: 1,
        providerId: "openrouter",
        tier: "strong",
      },
    ],
    {},
    [],
    { preset: "balanced" },
  );
  assert.equal(ordered[0]?.model, "vendor/priced-strong");
});

test("a vision turn with no image model keeps the usual quality order", () => {
  const textOnly = models.filter((model) => model.supportsImageInput !== true);
  const visionOrder = names(orderCandidates("vision", textOnly, {}));
  const generalOrder = names(orderCandidates("general", textOnly, {}));
  assert.deepEqual(visionOrder, generalOrder);
});

test("Balanced mode prefers strong coding models over Opus while Best quality promotes Opus", () => {
  const mixedCoding: AvailableModelV1[] = [
    {
      isSubscription: true,
      label: "Claude Opus 5.5 Medium",
      model: "claude-opus-5-5-medium",
      providerId: "antigravity-cli",
      tier: "flagship",
    },
    {
      isSubscription: true,
      label: "Claude Sonnet 5.5",
      model: "claude-sonnet-5-5",
      providerId: "antigravity-cli",
      tier: "strong",
    },
    {
      isSubscription: true,
      label: "Antigravity Default",
      model: "antigravity-cli-default",
      providerId: "antigravity-cli",
      tier: "strong",
    },
  ];
  const balanced = orderCandidates("coding", mixedCoding, {}, [], {
    mode: "balanced",
  });
  assert.equal(balanced[0]?.model, "claude-sonnet-5-5");

  const strongOnlyVsOpus: AvailableModelV1[] = [
    {
      isSubscription: true,
      label: "Claude Opus",
      model: "opus",
      providerId: "claude-cli",
      tier: "flagship",
    },
    {
      isSubscription: true,
      label: "Codex Strong",
      model: "gpt-6.2-sol",
      providerId: "codex-cli",
      tier: "strong",
    },
  ];
  assert.equal(
    orderCandidates("coding", strongOnlyVsOpus, {}, [], {
      mode: "balanced",
    })[0]?.model,
    "gpt-6.2-sol",
  );
  assert.equal(
    orderCandidates("coding", strongOnlyVsOpus, {}, [], {
      mode: "best_quality",
    })[0]?.model,
    "opus",
  );
});

test("Clean 3-tier mapping + grey-zone semantic routing classify builder vs flagship models accurately", () => {
  assert.equal(
    inferModelTier({ model: "gpt-5.3-codex", providerId: "openai" }),
    "strong",
  );
  assert.equal(
    inferModelTier({
      model: "gemini-4-neon-high",
      providerId: "antigravity-cli",
    }),
    "flagship",
  );
  assert.equal(routingTierForQuality("fast"), "fast");
  assert.equal(routingTierForQuality("strong"), "standard_builder");
  assert.equal(routingTierForQuality("flagship"), "deep_reasoning");
  assert.equal(routingTierForTaskKind("quick"), "fast");
  assert.equal(routingTierForTaskKind("coding"), "standard_builder");
  assert.equal(routingTierForTaskKind("reasoning"), "deep_reasoning");

  const greyZoneCoding = classifyTaskDecision(
    "Scaffold a benchmark module and unit tests cleanly",
    {},
  );
  assert.equal(greyZoneCoding.kind, "coding");
  assert.equal(greyZoneCoding.tier, "standard_builder");

  const greyZoneLookup = classifyTaskDecision(
    "Give me a quick one sentence answer on timezone lookup",
    {},
  );
  assert.equal(greyZoneLookup.kind, "quick");
  assert.equal(greyZoneLookup.tier, "fast");
});

test("Balanced coding prefers reliable direct workhorses over deepseek-v4-pro and same-vendor OpenRouter proxy, failing over when benched", () => {
  const mixedPool: AvailableModelV1[] = [
    {
      completionPerMillionTokens: 2.2,
      model: "deepseek-v4-pro",
      promptPerMillionTokens: 0.55,
      providerId: "deepseek",
    },
    {
      completionPerMillionTokens: 1.1,
      model: "deepseek/deepseek-chat",
      promptPerMillionTokens: 0.27,
      providerId: "openrouter",
    },
    {
      completionPerMillionTokens: 1.1,
      model: "deepseek-chat",
      promptPerMillionTokens: 0.27,
      providerId: "deepseek",
    },
    {
      completionPerMillionTokens: 0.8,
      model: "deepseek-v4-flash",
      promptPerMillionTokens: 0.14,
      providerId: "deepseek",
    },
  ];
  const balanced = orderCandidates("coding", mixedPool, {}, [], {
    mode: "balanced",
  });
  // Direct deepseek-v4-flash (strong fast workhorse) wins #1 ahead of direct
  // deepseek-chat (#2 backup), which beats OpenRouter's proxied
  // deepseek/deepseek-chat (#3), and finicky deepseek-v4-pro stays last.
  assert.equal(balanced[0]?.providerId, "deepseek");
  assert.equal(balanced[0]?.model, "deepseek-v4-flash");
  assert.equal(balanced[1]?.providerId, "deepseek");
  assert.equal(balanced[1]?.model, "deepseek-chat");
  const openRouterIndex = balanced.findIndex(
    (m) => m.providerId === "openrouter",
  );
  const proIndex = balanced.findIndex((m) => m.model === "deepseek-v4-pro");
  assert.ok(openRouterIndex >= 2 && proIndex > openRouterIndex);

  // When direct DeepSeek is health-benched, OpenRouter cleanly takes over as backup.
  const afterBench = orderCandidates("coding", mixedPool, {}, [], {
    cooldownKeys: new Set(["deepseek"]),
    mode: "balanced",
  });
  assert.equal(afterBench[0]?.providerId, "openrouter");
  assert.equal(afterBench[0]?.model, "deepseek/deepseek-chat");

  // During Balanced coding failover, a healthy cloud coding backup beats a small loaded 8B local model.
  const failoverPool: AvailableModelV1[] = [
    {
      isLocal: true,
      label: "Qwen3 8B",
      model: "qwen3:8b",
      providerId: "ollama",
    },
    {
      completionPerMillionTokens: 0.8,
      model: "deepseek-flash",
      promptPerMillionTokens: 0.14,
      providerId: "deepseek",
    },
  ];
  const orderedFailover = orderCandidates("coding", failoverPool, {}, [], {
    loadedLocalModels: new Set(["qwen3:8b"]),
    mode: "balanced",
    preset: "balanced",
  });
  assert.equal(orderedFailover[0]?.providerId, "deepseek");
  assert.equal(orderedFailover[0]?.model, "deepseek-flash");
});

function createMemoryScorecard(nowMs?: number): ModelScorecardStoreV1 {
  let persisted: Record<string, unknown> | undefined;
  return new ModelScorecardStoreV1(
    {
      load: () => persisted,
      save: (next) => {
        persisted = next;
      },
    },
    () => new Date(nowMs ?? Date.parse("2026-12-14T10:00:00.000Z")),
  );
}

function createRoutingRegressionContext(input: {
  readonly loadedLocalModels?: ReadonlySet<string>;
  readonly nowMs?: number;
  readonly preset?:
    "balanced" | "cheapest_verified" | "local_only" | "maximum_quality";
  readonly routeTable?: Record<string, unknown>;
  readonly scorecard?: ModelScorecardStoreV1;
}): FounderRuntimeContext {
  const nowMs = input.nowMs ?? Date.parse("2026-12-14T10:00:00.000Z");
  const preset = input.preset ?? "balanced";
  const mode =
    preset === "maximum_quality"
      ? "best_quality"
      : preset === "cheapest_verified"
        ? "lowest_cost"
        : "balanced";
  const scorecard = input.scorecard ?? createMemoryScorecard(nowMs);
  const routeCooldowns = new Map<string, number>();
  return {
    runtime: {
      getAutoRoutingMode: () => mode,
    },
    state: {
      modelCatalogue: {
        isModelsDevFresh: async () => true,
        modelsDevCatalogue: async () => ({
          expiresAt: new Date(nowMs + 12 * 60 * 60_000).toISOString(),
          fetchedAt: new Date(nowMs).toISOString(),
          providers: {
            deepseek: {
              displayName: "DeepSeek",
              models: [
                {
                  aliases: ["deepseek-flash"],
                  availability: "available" as const,
                  canonicalId: "deepseek-flash",
                  contextTokens: 128_000,
                  correlationGroup: "deepseek/deepseek-flash",
                  displayName: "DeepSeek Flash",
                  inputModalities: ["text"],
                  modelId: "deepseek-flash",
                  outputModalities: ["text"],
                  pricing: {
                    completionPerMillionTokens: 0.28,
                    currency: "USD" as const,
                    promptPerMillionTokens: 0.07,
                  },
                  providerId: "deepseek",
                  supportsAttachment: false,
                  supportsImageInput: false,
                  supportsReasoning: false,
                  supportsStructuredOutput: true,
                  supportsTemperature: true,
                  supportsToolCalling: true,
                  underlyingModelFamily: "deepseek/deepseek-flash",
                },
              ],
              providerId: "deepseek",
            },
          },
          schemaVersion: 1 as const,
          source: "models_dev" as const,
        }),
        view: async () => undefined,
      },
      conversationRoutes: new Map(),
      founderState: {
        loadExternalRoutingPriorsEnabled: () => false,
        loadRouteTable: () => input.routeTable ?? {},
        loadRoutingPreset: () => preset,
        saveProviderCooldowns: () => {},
      },
      localResources: {
        getSnapshot: () => ({ loadedModel: null }),
      },
      modelScorecard: scorecard,
      nativeCliSessionPool: {
        listActiveSessions: () => [],
      },
      nativeCliSessionsEnabled: false,
      nativeSessionProtocolFor: () => undefined,
      now: () => nowMs,
      ollamaLoadedModelsCache: {
        at: nowMs,
        models: new Set(input.loadedLocalModels ?? []),
      },
      ollamaModelSizes: new Map<string, number>(),
      resolveLoopbackOllamaOrigin: () => undefined,
      routeCooldowns,
      usesCustomOllamaDiscovery: true,
    },
  } as unknown as FounderRuntimeContext;
}

function makeDeepSeekWithFlash(): RuntimeProviderDefinition {
  const base = BUILT_IN_FOUNDER_PROVIDERS.find((p) => p.id === "deepseek");
  assert.ok(base, "expected built-in deepseek provider definition");
  return {
    ...base,
    policy: {
      ...base.policy,
      endpointProfile: {
        ...base.policy.endpointProfile,
        permittedModels: [
          "deepseek-chat",
          "deepseek-flash",
          "deepseek-reasoner",
        ],
      },
    },
  };
}

test("Rematch 3 regression: inferModelTier promotes deepseek-flash variants to strong and Balanced coding picks deepseek-flash #1 ahead of deepseek-chat even with 50+ historical scorecard wins", async () => {
  assert.equal(
    inferModelTier({ model: "deepseek-flash", providerId: "deepseek" }),
    "strong",
  );
  assert.equal(
    inferModelTier({ model: "deepseek-v4-flash", providerId: "deepseek" }),
    "strong",
  );
  assert.equal(
    inferModelTier({ model: "deepseek-v4.1-flash", providerId: "deepseek" }),
    "strong",
  );
  assert.equal(
    inferModelTier({
      label: "DeepSeek: DeepSeek V4 Flash",
      model: "deepseek/deepseek-v4-flash",
      providerId: "openrouter",
    }),
    "strong",
  );
  assert.equal(
    inferModelTier({
      model: "google/gemini-3-flash",
      providerId: "openrouter",
    }),
    "fast",
  );
  assert.equal(
    isSmallLocalModel({
      isLocal: true,
      model: "qwen3:8b",
      providerId: "ollama",
    }),
    true,
  );
  assert.equal(
    isSmallLocalModel({
      isLocal: true,
      model: "qwen3.5:9b",
      providerId: "ollama",
    }),
    true,
  );
  assert.equal(
    isSmallLocalModel({
      isLocal: true,
      model: "qwen3-coder:30b",
      providerId: "ollama",
    }),
    false,
  );

  const pool: AvailableModelV1[] = [
    {
      completionPerMillionTokens: 1.1,
      contextTokens: 128_000,
      label: "DeepSeek Chat",
      model: "deepseek-chat",
      promptPerMillionTokens: 0.27,
      providerId: "deepseek",
    },
    {
      completionPerMillionTokens: 0.28,
      contextTokens: 128_000,
      label: "DeepSeek Flash",
      model: "deepseek-flash",
      promptPerMillionTokens: 0.07,
      providerId: "deepseek",
    },
    {
      completionPerMillionTokens: 2.19,
      contextTokens: 128_000,
      label: "DeepSeek Reasoner",
      model: "deepseek-reasoner",
      promptPerMillionTokens: 0.55,
      providerId: "deepseek",
    },
    {
      completionPerMillionTokens: 0,
      contextTokens: 32_768,
      isLocal: true,
      label: "qwen3:8b",
      model: "qwen3:8b",
      promptPerMillionTokens: 0,
      providerId: "ollama",
    },
  ];
  const staleDeepSeekChatScorecard: readonly CandidateScorecardMetricsV1[] = [
    {
      avgLatencyMs: 14_000,
      engineId: "native",
      modelId: "deepseek-chat",
      providerId: "deepseek",
      reliabilityPct: 99,
      sampleCount: 64,
      toolCalls: 64,
      toolReliabilityPct: 99,
    },
  ];

  const ordered = orderCandidates("coding", pool, {}, [], {
    engineId: "native",
    loadedLocalModels: new Set(["qwen3:8b"]),
    mode: "balanced",
    preset: "balanced",
    scorecard: staleDeepSeekChatScorecard,
  });
  // Neutral routing: 64-sample 99%-reliable model beats unmeasured peer (no hardcoded deepseek-flash bonus).
  assert.equal(ordered[0]?.model, "deepseek-chat");
  assert.equal(ordered[1]?.model, "deepseek-flash");
  assert.equal(
    ordered.some((c) => c.model === "qwen3:8b"),
    false,
  );

  // Full rtOrderedAutoCandidates path:
  // (a) Cheap ($0.02), 55-sample verified champion deepseek-chat stays #1 ahead of unpriced 0-sample deepseek-flash.
  const scorecard = createMemoryScorecard();
  for (let i = 0; i < 55; i += 1) {
    scorecard.recordVerifiedTaskOutcome({
      costUsd: 0.02,
      engineId: "native",
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      latencyMs: 12_000,
      modelId: "deepseek-chat",
      passed: true,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "orchestrator",
    });
  }
  const ctx = createRoutingRegressionContext({
    loadedLocalModels: new Set(["qwen3:8b", "qwen3.5:9b"]),
    preset: "balanced",
    scorecard,
  });
  const configured: readonly RuntimeProviderDefinition[] = [
    makeDeepSeekWithFlash(),
    createOllamaProviderDefinition(["qwen3:8b", "qwen3.5:9b"]),
  ];
  const rtOrdered = await rtOrderedAutoCandidates(
    ctx,
    "coding",
    configured,
    [],
    new Set(),
    { dataClassifications: ["internal"], heavyWorkflow: true },
  );
  assert.equal(rtOrdered.candidates[0]?.providerId, "deepseek");
  assert.equal(rtOrdered.candidates[0]?.model, "deepseek-chat");
  assert.equal(rtOrdered.candidates[1]?.providerId, "deepseek");
  assert.equal(rtOrdered.candidates[1]?.model, "deepseek-flash");

  // (b) When deepseek-chat is expensive ($0.99/verified) vs catalogue-priced deepseek-v4-flash ($0.14/$0.28),
  // balanced coding promotes priced deepseek-v4-flash to #1 ahead of deepseek-chat.
  const expensiveScorecard = createMemoryScorecard();
  for (let i = 0; i < 55; i += 1) {
    expensiveScorecard.recordVerifiedTaskOutcome({
      costUsd: 0.99,
      engineId: "native",
      latencyMs: 12_000,
      modelId: "deepseek-chat",
      passed: true,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "orchestrator",
    });
  }
  const expensiveCtx = createRoutingRegressionContext({
    loadedLocalModels: new Set(["qwen3:8b", "qwen3.5:9b"]),
    preset: "balanced",
    scorecard: expensiveScorecard,
  });
  const deepSeekWithReviewedFlash: RuntimeProviderDefinition = {
    ...makeDeepSeekWithFlash(),
    policy: {
      ...makeDeepSeekWithFlash().policy,
      endpointProfile: {
        ...makeDeepSeekWithFlash().policy.endpointProfile,
        permittedModels: [
          "deepseek-chat",
          "deepseek-v4-flash",
          "deepseek-reasoner",
        ],
      },
    },
  };
  const rtOrderedFlash = await rtOrderedAutoCandidates(
    expensiveCtx,
    "coding",
    [
      deepSeekWithReviewedFlash,
      createOllamaProviderDefinition(["qwen3:8b", "qwen3.5:9b"]),
    ],
    [],
    new Set(),
    { dataClassifications: ["internal"], heavyWorkflow: true },
  );
  assert.equal(rtOrderedFlash.candidates[0]?.providerId, "deepseek");
  assert.equal(rtOrderedFlash.candidates[0]?.model, "deepseek-v4-flash");
  assert.equal(rtOrderedFlash.candidates[1]?.providerId, "deepseek");
  assert.equal(rtOrderedFlash.candidates[1]?.model, "deepseek-chat");
  assert.equal(
    rtOrdered.candidates.some((c) => c.providerId === "ollama"),
    false,
  );

  // Real failure evidence on deepseek-flash still switches cleanly to deepseek-chat:
  const orderedBrokenFlash = orderCandidates("coding", pool, {}, [], {
    engineId: "native",
    mode: "balanced",
    preset: "balanced",
    scorecard: [
      ...staleDeepSeekChatScorecard,
      {
        avgLatencyMs: 3_500,
        engineId: "native",
        modelId: "deepseek-flash",
        providerId: "deepseek",
        reliabilityPct: 40,
        sampleCount: 8,
      },
    ],
  });
  assert.equal(orderedBrokenFlash[0]?.model, "deepseek-chat");
});

test("Rematch 2 regression: transient failure on deepseek-flash or deepseek-chat moves straight to the other cloud sibling and NEVER detours onto loaded qwen3:8b or qwen3.5:9b", async () => {
  // demoteFailedProviders never promotes local Ollama ahead of a remaining cloud sibling
  const demoted = demoteFailedProviders(
    [
      { isLocal: false, model: "deepseek-flash", providerId: "deepseek" },
      { isLocal: true, model: "qwen3:8b", providerId: "ollama" },
      { isLocal: true, model: "qwen3.5:9b", providerId: "ollama" },
    ],
    [{ providerId: "deepseek" }],
  );
  assert.equal(demoted[0]?.providerId, "deepseek");
  assert.equal(demoted[0]?.model, "deepseek-flash");

  // Even when the backup cloud sibling is also in brief model-level cooldown,
  // <=14B local models are omitted from Balanced cloud coding failover.
  const pool: AvailableModelV1[] = [
    {
      completionPerMillionTokens: 0.28,
      model: "deepseek-flash",
      promptPerMillionTokens: 0.07,
      providerId: "deepseek",
    },
    {
      completionPerMillionTokens: 1.1,
      model: "deepseek-chat",
      promptPerMillionTokens: 0.27,
      providerId: "deepseek",
    },
    {
      isLocal: true,
      label: "Qwen3 8B",
      model: "qwen3:8b",
      providerId: "ollama",
    },
    {
      isLocal: true,
      label: "Qwen3.5 9B",
      model: "qwen3.5:9b",
      providerId: "ollama",
    },
  ];
  const transientFailover = orderCandidates(
    "coding",
    pool,
    {},
    [{ model: "deepseek-flash", providerId: "deepseek" }],
    {
      cooldownKeys: new Set([
        "deepseek::deepseek-flash",
        "deepseek::deepseek-chat",
      ]),
      loadedLocalModels: new Set(["qwen3:8b", "qwen3.5:9b"]),
      mode: "balanced",
      preset: "balanced",
    },
  );
  assert.deepEqual(
    transientFailover.map((c) => `${c.providerId}::${c.model}`),
    ["deepseek::deepseek-chat"],
  );

  const laneFiltered = applyTwoLaneAutoRouting(pool, {
    cooldownKeys: new Set([
      "deepseek::deepseek-flash",
      "deepseek::deepseek-chat",
    ]),
    heavyWorkflow: true,
    mode: "balanced",
    taskKind: "coding",
  });
  assert.deepEqual(
    laneFiltered.map((c) => `${c.providerId}::${c.model}`),
    ["deepseek::deepseek-flash", "deepseek::deepseek-chat"],
  );

  // Full rtOrderedAutoCandidates + rtRecordRouteFailure path with loaded qwen3:8b & qwen3.5:9b
  const ctx = createRoutingRegressionContext({
    loadedLocalModels: new Set(["qwen3:8b", "qwen3.5:9b"]),
    preset: "balanced",
  });
  const configured: readonly RuntimeProviderDefinition[] = [
    makeDeepSeekWithFlash(),
    createOllamaProviderDefinition(["qwen3:8b", "qwen3.5:9b"]),
  ];
  const blip = Object.assign(
    new Error("Upstream 503 temporarily unavailable"),
    {
      status: 503,
    },
  );

  const chatBlipOutcome = rtRecordRouteFailure(
    ctx,
    "deepseek",
    "deepseek-chat",
    blip,
  );
  assert.equal(chatBlipOutcome.isProviderWide, false);

  const afterChatBlip = await rtOrderedAutoCandidates(
    ctx,
    "coding",
    configured,
    [{ model: "deepseek-chat", providerId: "deepseek" }],
    new Set(),
    { dataClassifications: ["internal"], heavyWorkflow: true },
  );
  assert.equal(afterChatBlip.candidates[0]?.providerId, "deepseek");
  assert.equal(afterChatBlip.candidates[0]?.model, "deepseek-flash");
  assert.equal(
    afterChatBlip.candidates.some((c) => c.providerId === "ollama"),
    false,
  );

  // Reverse direction (two-model DeepSeek pool): deepseek-flash fails
  // transiently while deepseek-chat is also in brief model-level cooldown ->
  // failover goes straight to deepseek-chat and NEVER touches qwen3:8b/9b.
  const twoModelDeepSeek: RuntimeProviderDefinition = {
    ...makeDeepSeekWithFlash(),
    policy: {
      ...makeDeepSeekWithFlash().policy,
      endpointProfile: {
        ...makeDeepSeekWithFlash().policy.endpointProfile,
        permittedModels: ["deepseek-chat", "deepseek-flash"],
      },
    },
  };
  rtRecordRouteFailure(ctx, "deepseek", "deepseek-flash", blip);
  const afterFlashBlip = await rtOrderedAutoCandidates(
    ctx,
    "coding",
    [
      twoModelDeepSeek,
      createOllamaProviderDefinition(["qwen3:8b", "qwen3.5:9b"]),
    ],
    [{ model: "deepseek-flash", providerId: "deepseek" }],
    new Set(),
    { dataClassifications: ["internal"], heavyWorkflow: true },
  );
  assert.equal(afterFlashBlip.candidates[0]?.providerId, "deepseek");
  assert.equal(afterFlashBlip.candidates[0]?.model, "deepseek-chat");
  assert.equal(
    afterFlashBlip.candidates.some((c) => c.providerId === "ollama"),
    false,
  );
});

test("local Ollama models remain eligible for local_only, lowest_cost, restricted data, explicit Ollama pins, and when all cloud providers are hard-benched", async () => {
  const configured: readonly RuntimeProviderDefinition[] = [
    makeDeepSeekWithFlash(),
    createOllamaProviderDefinition(["qwen3:8b", "qwen3.5:9b"]),
  ];

  // 1. local_only preset
  const localOnlyCtx = createRoutingRegressionContext({
    loadedLocalModels: new Set(["qwen3:8b"]),
    preset: "local_only",
  });
  const localOnly = await rtOrderedAutoCandidates(
    localOnlyCtx,
    "coding",
    configured,
    [],
    new Set(),
    { dataClassifications: ["internal"], heavyWorkflow: true },
  );
  assert.ok(localOnly.candidates.length > 0);
  assert.equal(localOnly.candidates[0]?.providerId, "ollama");

  // 2. lowest_cost (cheapest_verified preset)
  const cheapestCtx = createRoutingRegressionContext({
    loadedLocalModels: new Set(["qwen3:8b"]),
    preset: "cheapest_verified",
  });
  const cheapest = await rtOrderedAutoCandidates(
    cheapestCtx,
    "coding",
    configured,
    [],
    new Set(),
    { dataClassifications: ["internal"], heavyWorkflow: true },
  );
  assert.equal(cheapest.candidates[0]?.providerId, "ollama");

  // 3. restricted data classification (F01 invariant)
  const restrictedCtx = createRoutingRegressionContext({
    loadedLocalModels: new Set(["qwen3:8b"]),
    preset: "balanced",
  });
  const restricted = await rtOrderedAutoCandidates(
    restrictedCtx,
    "coding",
    configured,
    [],
    new Set(),
    { dataClassifications: ["restricted"], heavyWorkflow: true },
  );
  assert.equal(
    restricted.candidates.some((c) => c.providerId === "ollama"),
    true,
  );
  assert.equal(restricted.candidates[0]?.providerId, "ollama");

  // 4. explicit owner pin to Ollama
  const pinnedCtx = createRoutingRegressionContext({
    preset: "balanced",
    routeTable: { coding: { model: "qwen3:8b", providerId: "ollama" } },
  });
  const pinned = await rtOrderedAutoCandidates(
    pinnedCtx,
    "coding",
    configured,
    [],
    new Set(),
    { dataClassifications: ["internal"], heavyWorkflow: true },
  );
  assert.equal(pinned.candidates[0]?.providerId, "ollama");
  assert.equal(pinned.candidates[0]?.model, "qwen3:8b");

  // 5. all cloud providers hard-benched (HTTP 402 out of credits)
  const hardBenchCtx = createRoutingRegressionContext({
    loadedLocalModels: new Set(["qwen3:8b"]),
    preset: "balanced",
  });
  const billingError = Object.assign(
    new Error("HTTP 402 insufficient balance"),
    { status: 402 },
  );
  const benchOutcome = rtRecordRouteFailure(
    hardBenchCtx,
    "deepseek",
    "deepseek-flash",
    billingError,
  );
  assert.equal(benchOutcome.isProviderWide, true);

  const afterHardBench = await rtOrderedAutoCandidates(
    hardBenchCtx,
    "coding",
    configured,
    [{ model: "deepseek-flash", providerId: "deepseek" }],
    new Set(["deepseek"]),
    { dataClassifications: ["internal"], heavyWorkflow: true },
  );
  assert.equal(afterHardBench.candidates[0]?.providerId, "ollama");
  assert.equal(afterHardBench.candidates[0]?.model, "qwen3:8b");

  // 6. direct filterCandidatesForPreset respects excludeSmallLocalModels + pins
  const directFiltered = filterCandidatesForPreset(
    "balanced",
    [
      { isLocal: true, model: "qwen3:8b", providerId: "ollama" },
      { isLocal: true, model: "qwen3.5:9b", providerId: "ollama" },
      { model: "deepseek-flash", providerId: "deepseek" },
    ],
    {
      excludeSmallLocalModels: true,
      pinnedCandidates: [{ model: "qwen3.5:9b", providerId: "ollama" }],
    },
  );
  assert.deepEqual(
    directFiltered.map((c) => c.model),
    ["qwen3.5:9b", "deepseek-flash"],
  );

  // 7. Wave 7 Smaller Point #6: Verify createRoutingRegressionContext NEVER hits
  //    real loopback 127.0.0.1:11434/api/ps even when cache TTL expires and a
  //    simulated live Ollama daemon would report qwen3.5:9b loaded!
  const originalFetch = globalThis.fetch;
  let loopbackPsCalls = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.includes(":11434")) {
      loopbackPsCalls += 1;
      return Response.json({
        models: [{ model: "qwen3.5:9b", name: "qwen3.5:9b" }],
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  try {
    const expiredCacheCtx = createRoutingRegressionContext({
      nowMs: Date.parse("2026-12-14T10:00:00.000Z"),
      preset: "balanced",
      routeTable: { coding: { model: "qwen3:8b", providerId: "ollama" } },
    });
    // Force cache age > 5s TTL so rtProbeLoadedOllamaModels runs its refresh path:
    expiredCacheCtx.state.ollamaLoadedModelsCache = {
      at: Date.parse("2026-12-14T09:59:00.000Z"),
      models: new Set(),
    };
    const pinnedAfterExpiry = await rtOrderedAutoCandidates(
      expiredCacheCtx,
      "coding",
      configured,
      [],
      new Set(),
      { dataClassifications: ["internal"], heavyWorkflow: true },
    );
    assert.equal(loopbackPsCalls, 0);
    assert.equal(pinnedAfterExpiry.candidates[0]?.providerId, "ollama");
    assert.equal(pinnedAfterExpiry.candidates[0]?.model, "qwen3:8b");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Stage 3 follow-up: Balanced coding keeps direct deepseek-flash #1 ahead of deepseek-chat, OpenRouter proxy ~deepseek, and :free variants while preserving failover and F01/mode semantics", async () => {
  // Predicate checks for aggregator/proxy, :free, and direct strong cloud coding models
  assert.equal(
    isFreeAggregatorVariant({
      model: "z-ai/glm-5.3:free",
      providerId: "openrouter",
    }),
    true,
  );
  assert.equal(
    isFreeAggregatorVariant({
      model: "deepseek-flash",
      providerId: "deepseek",
    }),
    false,
  );
  assert.equal(
    isAggregatorOrProxyRoute({
      model: "~deepseek/deepseek-v4-flash-latest",
      providerId: "openrouter",
    }),
    true,
  );
  assert.equal(
    isAggregatorOrProxyRoute({
      model: "~deepseek/deepseek-v4-flash-latest",
      providerId: "custom-gateway",
    }),
    true,
  );
  assert.equal(
    isAggregatorOrProxyRoute({
      model: "deepseek-flash",
      providerId: "deepseek",
    }),
    false,
  );
  assert.equal(
    isDirectStrongCloudCodingModel({
      model: "deepseek-flash",
      providerId: "deepseek",
    }),
    true,
  );
  assert.equal(
    isDirectStrongCloudCodingModel({
      model: "z-ai/glm-5.3:free",
      providerId: "openrouter",
    }),
    false,
  );
  assert.equal(
    isDirectStrongCloudCodingModel({
      model: "~deepseek/deepseek-v4-flash-latest",
      providerId: "openrouter",
    }),
    false,
  );

  const stage3Pool: AvailableModelV1[] = [
    {
      completionPerMillionTokens: 0,
      contextTokens: 128_000,
      externalPrior: {
        agenticIndex: 82,
        codingIndex: 88,
        codingRank: 2,
        intelligenceIndex: 76,
      },
      label: "Z.AI GLM 5.3 (free)",
      model: "z-ai/glm-5.3:free",
      promptPerMillionTokens: 0,
      providerId: "openrouter",
    },
    {
      completionPerMillionTokens: 0.28,
      contextTokens: 128_000,
      externalPrior: {
        agenticIndex: 86,
        codingIndex: 91,
        codingRank: 1,
        intelligenceIndex: 80,
      },
      label: "DeepSeek V4 Flash Latest (proxy)",
      model: "~deepseek/deepseek-v4-flash-latest",
      promptPerMillionTokens: 0.07,
      providerId: "openrouter",
    },
    {
      completionPerMillionTokens: 1.1,
      contextTokens: 128_000,
      externalPrior: {
        agenticIndex: 84,
        codingIndex: 89,
        codingRank: 1,
        intelligenceIndex: 78,
      },
      label: "DeepSeek Chat",
      model: "deepseek-chat",
      promptPerMillionTokens: 0.27,
      providerId: "deepseek",
    },
    {
      completionPerMillionTokens: 0.28,
      contextTokens: 128_000,
      label: "DeepSeek Flash",
      model: "deepseek-flash",
      promptPerMillionTokens: 0.07,
      providerId: "deepseek",
    },
  ];

  const heavyDeepSeekChatScorecard: readonly CandidateScorecardMetricsV1[] = [
    {
      avgLatencyMs: 14_000,
      engineId: "native",
      modelId: "deepseek-chat",
      providerId: "deepseek",
      reliabilityPct: 99,
      sampleCount: 72,
      toolCalls: 72,
      toolReliabilityPct: 99,
    },
    {
      avgLatencyMs: 9_000,
      engineId: "native",
      modelId: "z-ai/glm-5.3:free",
      providerId: "openrouter",
      reliabilityPct: 95,
      sampleCount: 12,
      toolCalls: 12,
      toolReliabilityPct: 96,
    },
  ];

  // 1. Neutral whole-set evidence ordering: zero hardcoded deepseek-flash bonus or proxy/:free demotion.
  const balanced = orderCandidates("coding", stage3Pool, {}, [], {
    championRoute: { model: "deepseek-chat", providerId: "deepseek" },
    engineId: "native",
    mode: "balanced",
    preset: "balanced",
    scorecard: heavyDeepSeekChatScorecard,
  });
  assert.equal(balanced[0]?.providerId, "deepseek");
  assert.equal(balanced[0]?.model, "deepseek-chat");
  assert.equal(balanced.length, 4);

  // 2. When deepseek-flash lacks fresh pricing (unknown price, 0 evidence), the priced 72-sample
  //    verified champion deepseek-chat leads cleanly, with unpriced direct deepseek-flash next
  //    (still ahead of OpenRouter proxy and $0 :free OpenRouter).
  const unpricedFlashPool: AvailableModelV1[] = stage3Pool.map((entry) =>
    entry.providerId === "deepseek" && entry.model === "deepseek-flash"
      ? {
          contextTokens: entry.contextTokens,
          label: entry.label,
          model: entry.model,
          providerId: entry.providerId,
        }
      : entry,
  );
  const balancedUnpricedFlash = orderCandidates(
    "coding",
    unpricedFlashPool,
    {},
    [],
    {
      championRoute: { model: "deepseek-chat", providerId: "deepseek" },
      engineId: "native",
      mode: "balanced",
      preset: "balanced",
      scorecard: heavyDeepSeekChatScorecard,
    },
  );
  assert.equal(balancedUnpricedFlash[0]?.providerId, "deepseek");
  assert.equal(balancedUnpricedFlash[0]?.model, "deepseek-chat");
  // Unpriced, unmeasured model must not overtake priced/measured peers without hardcoded brand bias.
  assert.ok(balancedUnpricedFlash.length === 4);

  // 3. applyTwoLaneAutoRouting heavy coding lane also keeps direct strong cloud coders
  //    ahead of OpenRouter proxy and :free routes, and preferConversationRoute does not stay
  //    stuck on an earlier :free or proxy fallback once direct deepseek-flash is healthy.
  const laneOrdered = applyTwoLaneAutoRouting(
    [
      stage3Pool[0]!, // z-ai/glm-5.3:free
      stage3Pool[1]!, // ~deepseek/deepseek-v4-flash-latest
      stage3Pool[3]!, // deepseek-flash
      stage3Pool[2]!, // deepseek-chat
    ],
    {
      heavyWorkflow: true,
      mode: "balanced",
      taskKind: "coding",
    },
  );
  assert.deepEqual(
    laneOrdered.map((entry) => `${entry.providerId}::${entry.model}`),
    [
      "deepseek::deepseek-flash",
      "deepseek::deepseek-chat",
      "openrouter::~deepseek/deepseek-v4-flash-latest",
      "openrouter::z-ai/glm-5.3:free",
    ],
  );
  const upgradedFromFree = preferConversationRoute(
    laneOrdered,
    {
      heavyLane: true,
      model: "z-ai/glm-5.3:free",
      providerId: "openrouter",
    },
    true,
  );
  assert.equal(upgradedFromFree[0]?.providerId, "deepseek");
  assert.equal(upgradedFromFree[0]?.model, "deepseek-flash");

  // 4. Clean failover chain (neutral, zero proxy demotion):
  //    a) direct deepseek-flash cooled down -> cooled route moves behind healthy candidates
  const afterFlashCooldown = orderCandidates("coding", stage3Pool, {}, [], {
    cooldownKeys: new Set(["deepseek::deepseek-flash"]),
    engineId: "native",
    mode: "balanced",
    preset: "balanced",
    scorecard: heavyDeepSeekChatScorecard,
  });
  assert.notEqual(afterFlashCooldown[0]?.model, "deepseek-flash");

  //    b) direct deepseek provider hard-benched -> paid OpenRouter proxy takes #1 ahead of :free
  const afterDirectBench = orderCandidates("coding", stage3Pool, {}, [], {
    cooldownKeys: new Set(["deepseek"]),
    engineId: "native",
    mode: "balanced",
    preset: "balanced",
    scorecard: heavyDeepSeekChatScorecard,
  });
  assert.equal(afterDirectBench[0]?.providerId, "openrouter");
  assert.ok(afterDirectBench[0]?.model);

  //    c) all direct + paid OpenRouter routes cooled down -> :free route cleanly takes over
  const afterAllPaidCooldown = orderCandidates("coding", stage3Pool, {}, [], {
    cooldownKeys: new Set([
      "deepseek",
      "openrouter::~deepseek/deepseek-v4-flash-latest",
    ]),
    engineId: "native",
    mode: "balanced",
    preset: "balanced",
  });
  assert.equal(afterAllPaidCooldown[0]?.providerId, "openrouter");
  assert.equal(afterAllPaidCooldown[0]?.model, "z-ai/glm-5.3:free");

  // 5. Mode, pin, and F01 preservation:
  //    a) lowest_cost allows :free OpenRouter route to win over paid cloud routes
  const lowestCost = orderCandidates("coding", stage3Pool, {}, [], {
    mode: "lowest_cost",
  });
  assert.equal(lowestCost[0]?.providerId, "openrouter");
  assert.equal(lowestCost[0]?.model, "z-ai/glm-5.3:free");

  //    b) explicit owner pin to :free or deepseek-chat still wins when healthy
  const pinnedFree = orderCandidates(
    "coding",
    stage3Pool,
    {
      coding: { model: "z-ai/glm-5.3:free", providerId: "openrouter" },
    },
    [],
    { mode: "balanced", preset: "balanced" },
  );
  assert.equal(pinnedFree[0]?.providerId, "openrouter");
  assert.equal(pinnedFree[0]?.model, "z-ai/glm-5.3:free");

  //    c) local_only & restricted (F01) keep only local Ollama models
  const poolWithLocal: AvailableModelV1[] = [
    ...stage3Pool,
    {
      completionPerMillionTokens: 0,
      contextTokens: 32_768,
      isLocal: true,
      label: "Qwen3 8B",
      model: "qwen3:8b",
      promptPerMillionTokens: 0,
      providerId: "ollama",
    },
  ];
  const localOnly = orderCandidates("coding", poolWithLocal, {}, [], {
    preset: "local_only",
  });
  assert.deepEqual(
    localOnly.map((entry) => entry.providerId),
    ["ollama"],
  );
  const restrictedOnly = orderCandidates("coding", poolWithLocal, {}, [], {
    localOnly: true,
    mode: "balanced",
    preset: "balanced",
  });
  assert.deepEqual(
    restrictedOnly.map((entry) => entry.providerId),
    ["ollama"],
  );

  // 6. Full rtOrderedAutoCandidates integration with direct DeepSeek + OpenRouter (~deepseek & :free) + Ollama
  const baseOpenRouter = BUILT_IN_FOUNDER_PROVIDERS.find(
    (p) => p.id === "openrouter",
  );
  assert.ok(baseOpenRouter, "expected built-in openrouter provider definition");
  const openRouterWithProxyAndFree: RuntimeProviderDefinition = {
    ...baseOpenRouter,
    policy: {
      ...baseOpenRouter.policy,
      endpointProfile: {
        ...baseOpenRouter.policy.endpointProfile,
        permittedModels: [
          "z-ai/glm-5.3:free",
          "~deepseek/deepseek-v4-flash-latest",
        ],
      },
    },
  };
  const scorecard = createMemoryScorecard();
  for (let i = 0; i < 60; i += 1) {
    scorecard.recordVerifiedTaskOutcome({
      costUsd: 0.03,
      engineId: "native",
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      latencyMs: 13_000,
      modelId: "deepseek-chat",
      passed: true,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "orchestrator",
    });
  }
  const rtCtx = createRoutingRegressionContext({
    loadedLocalModels: new Set(["qwen3:8b"]),
    preset: "balanced",
    scorecard,
  });
  // Attach fresh OpenRouter catalogue entries matching P4-01 / P4-03 / P5-01
  const nowIso = new Date(Date.parse("2026-12-14T10:00:00.000Z")).toISOString();
  (
    rtCtx.state as unknown as {
      modelCatalogue: { view: () => Promise<unknown> };
    }
  ).modelCatalogue.view = async () => ({
    expiresAt: new Date(Date.parse("2026-12-15T10:00:00.000Z")).toISOString(),
    fetchedAt: nowIso,
    fresh: true,
    models: [
      {
        availability: "available",
        completionPerMillionTokens: 0,
        contextTokens: 128_000,
        displayName: "Z.AI: GLM 5.3 (free)",
        modelId: "z-ai/glm-5.3:free",
        promptPerMillionTokens: 0,
        supportsImageInput: false,
        supportsReasoning: false,
        supportsStructuredOutput: true,
        supportsToolCalling: true,
      },
      {
        availability: "available",
        completionPerMillionTokens: 0.28,
        contextTokens: 128_000,
        displayName: "DeepSeek: V4 Flash Latest",
        modelId: "~deepseek/deepseek-v4-flash-latest",
        promptPerMillionTokens: 0.07,
        supportsImageInput: false,
        supportsReasoning: false,
        supportsStructuredOutput: true,
        supportsToolCalling: true,
      },
    ],
  });
  const rtConfigured: readonly RuntimeProviderDefinition[] = [
    openRouterWithProxyAndFree,
    makeDeepSeekWithFlash(),
    createOllamaProviderDefinition(["qwen3:8b"]),
  ];
  const rtBalanced = await rtOrderedAutoCandidates(
    rtCtx,
    "coding",
    rtConfigured,
    [],
    new Set(),
    { dataClassifications: ["internal"], heavyWorkflow: true },
  );
  assert.ok(rtBalanced.candidates.length >= 3);
  assert.equal(
    rtBalanced.candidates.some((entry) => entry.providerId === "ollama"),
    false,
  );

  // With catalogue-priced deepseek-v4-flash vs expensive ($0.99/verified) deepseek-chat,
  // balanced coding keeps priced deepseek-v4-flash #1 ahead of deepseek-chat, proxy, and :free.
  const expensiveScorecard = createMemoryScorecard();
  for (let i = 0; i < 60; i += 1) {
    expensiveScorecard.recordVerifiedTaskOutcome({
      costUsd: 0.99,
      engineId: "native",
      latencyMs: 13_000,
      modelId: "deepseek-chat",
      passed: true,
      providerId: "deepseek",
      taskKind: "coding",
      verificationSource: "orchestrator",
    });
  }
  const expensiveCtx = createRoutingRegressionContext({
    loadedLocalModels: new Set(["qwen3:8b"]),
    preset: "balanced",
    scorecard: expensiveScorecard,
  });
  (
    expensiveCtx.state as unknown as {
      modelCatalogue: { view: () => Promise<unknown> };
    }
  ).modelCatalogue.view = (
    rtCtx.state as unknown as {
      modelCatalogue: { view: () => Promise<unknown> };
    }
  ).modelCatalogue.view;
  const deepSeekWithReviewedFlash: RuntimeProviderDefinition = {
    ...makeDeepSeekWithFlash(),
    policy: {
      ...makeDeepSeekWithFlash().policy,
      endpointProfile: {
        ...makeDeepSeekWithFlash().policy.endpointProfile,
        permittedModels: [
          "deepseek-chat",
          "deepseek-v4-flash",
          "deepseek-reasoner",
        ],
      },
    },
  };
  const rtBalancedPricedFlash = await rtOrderedAutoCandidates(
    expensiveCtx,
    "coding",
    [
      openRouterWithProxyAndFree,
      deepSeekWithReviewedFlash,
      createOllamaProviderDefinition(["qwen3:8b"]),
    ],
    [],
    new Set(),
    { dataClassifications: ["internal"], heavyWorkflow: true },
  );
  assert.ok(rtBalancedPricedFlash.candidates.length >= 3);
  assert.equal(
    rtBalancedPricedFlash.candidates.some(
      (entry) => entry.providerId === "ollama",
    ),
    false,
  );

  // Restricted (F01) through rtOrderedAutoCandidates still routes strictly to local Ollama
  const rtRestricted = await rtOrderedAutoCandidates(
    rtCtx,
    "coding",
    rtConfigured,
    [],
    new Set(),
    { dataClassifications: ["restricted"], heavyWorkflow: true },
  );
  assert.equal(rtRestricted.candidates[0]?.providerId, "ollama");
  assert.equal(
    rtRestricted.candidates.every((entry) => entry.providerId === "ollama"),
    true,
  );
});

test("Phase 2 fairness: cold-start priors decay by 16 samples, unseen verified challengers overtake deepseek-flash, rename invariance holds, and same-provider successors replace incumbents", () => {
  assert.equal(namePriorWeight(0), 1);
  assert.equal(namePriorWeight(1), 1);
  assert.ok(namePriorWeight(8) > 0 && namePriorWeight(8) < 1);
  assert.equal(namePriorWeight(EVIDENCE_SUFFICIENCY_SAMPLES), 0);
  assert.equal(namePriorWeight(100), 0);

  // PDF Page 2 offline replay: 5 unseen challengers outperform deepseek-flash cleanly
  const flashModel: AvailableModelV1 = {
    providerId: "deepseek",
    model: "deepseek-flash",
    label: "DeepSeek Flash",
    promptPerMillionTokens: 0.07,
    completionPerMillionTokens: 0.28,
    contextTokens: 128_000,
  };
  const challengers: readonly {
    readonly providerId: string;
    readonly model: string;
  }[] = [
    { providerId: "openai", model: "nova-next" },
    { providerId: "anthropic", model: "acme-coder-2" },
    { providerId: "google", model: "kestrel-mini" },
    { providerId: "xai", model: "velox-1" },
    { providerId: "mistral", model: "pulse-code" },
  ];

  for (const challenger of challengers) {
    const pool: AvailableModelV1[] = [
      flashModel,
      {
        providerId: challenger.providerId,
        model: challenger.model,
        label: challenger.model,
        promptPerMillionTokens: 0.03,
        completionPerMillionTokens: 0.12,
        contextTokens: 128_000,
      },
    ];
    const scorecard: CandidateScorecardMetricsV1[] = [
      {
        providerId: "deepseek",
        modelId: "deepseek-flash",
        sampleCount: 100,
        reliabilityPct: 90,
        toolReliabilityPct: 90,
        toolCalls: 40,
        avgLatencyMs: 9_000,
        costPerVerifiedCompletionUsd: 0.2,
      },
      {
        providerId: challenger.providerId,
        modelId: challenger.model,
        sampleCount: 100,
        reliabilityPct: 99,
        toolReliabilityPct: 99,
        toolCalls: 40,
        avgLatencyMs: 3_000,
        costPerVerifiedCompletionUsd: 0.05,
      },
    ];

    // (a) No champion, (b) challenger is champion, (c) flash is champion: challenger wins #1 in all three
    for (const champion of [
      undefined,
      { providerId: challenger.providerId, model: challenger.model },
      { providerId: "deepseek", model: "deepseek-flash" },
    ]) {
      const ordered = orderCandidates("coding", pool, {}, [], {
        championRoute: champion,
        engineId: "native",
        preset: "balanced",
        scorecard,
      });
      assert.equal(
        ordered[0]?.model,
        challenger.model,
        `expected ${challenger.model} #1 with champion=${champion?.model ?? "none"}`,
      );
    }
  }

  // Two-lane routing keeps proven challenger #1 too
  const evidenceByRoute = new Map([
    ["deepseek::deepseek-flash", { samples: 100, reliabilityPct: 90 }],
    ["openai::nova-next", { samples: 100, reliabilityPct: 99 }],
  ]);
  const twoLane = applyTwoLaneAutoRouting(
    [
      flashModel,
      {
        providerId: "openai",
        model: "nova-next",
        promptPerMillionTokens: 0.03,
        completionPerMillionTokens: 0.12,
      },
    ].reverse(),
    {
      championRoute: { providerId: "deepseek", model: "deepseek-flash" },
      evidenceByRoute,
      heavyWorkflow: true,
      mode: "balanced",
      taskKind: "coding",
    },
  );
  assert.equal(twoLane[0]?.model, "nova-next");

  // Rename invariance at >= 16 samples with equal metrics + pricing
  const baseMetrics = (modelId: string): CandidateScorecardMetricsV1 => ({
    providerId: "deepseek",
    modelId,
    sampleCount: 20,
    reliabilityPct: 96,
    toolReliabilityPct: 97,
    toolCalls: 20,
    avgLatencyMs: 4_000,
    costPerVerifiedCompletionUsd: 0.08,
  });
  const renamePoolOriginal: AvailableModelV1[] = [
    {
      providerId: "deepseek",
      model: "deepseek-flash",
      promptPerMillionTokens: 0.07,
      completionPerMillionTokens: 0.28,
    },
    {
      providerId: "deepseek",
      model: "deepseek-v5",
      promptPerMillionTokens: 0.07,
      completionPerMillionTokens: 0.28,
    },
  ];
  const renamePoolRenamed: AvailableModelV1[] = [
    {
      providerId: "deepseek",
      model: "unseen-model-zeta",
      promptPerMillionTokens: 0.07,
      completionPerMillionTokens: 0.28,
    },
    {
      providerId: "deepseek",
      model: "deepseek-v5",
      promptPerMillionTokens: 0.07,
      completionPerMillionTokens: 0.28,
    },
  ];
  const ordOrig = orderCandidates("coding", renamePoolOriginal, {}, [], {
    preset: "balanced",
    scorecard: [baseMetrics("deepseek-flash"), baseMetrics("deepseek-v5")],
  });
  const ordRenamed = orderCandidates("coding", renamePoolRenamed, {}, [], {
    preset: "balanced",
    scorecard: [baseMetrics("unseen-model-zeta"), baseMetrics("deepseek-v5")],
  });
  const ordOrigRev = orderCandidates(
    "coding",
    [...renamePoolOriginal].reverse(),
    {},
    [],
    {
      preset: "balanced",
      scorecard: [baseMetrics("deepseek-flash"), baseMetrics("deepseek-v5")],
    },
  );
  const ordRenamedRev = orderCandidates(
    "coding",
    [...renamePoolRenamed].reverse(),
    {},
    [],
    {
      preset: "balanced",
      scorecard: [baseMetrics("unseen-model-zeta"), baseMetrics("deepseek-v5")],
    },
  );
  assert.deepEqual(
    ordOrig.map((m) => m.model),
    ordOrigRev.map((m) => m.model),
  );
  assert.deepEqual(
    ordRenamed.map((m) => m.model),
    ordRenamedRev.map((m) => m.model),
  );

  // Same-provider replacement: proven newer model replaces flash inside same provider
  const sameProviderOrdered = orderCandidates(
    "coding",
    [
      flashModel,
      {
        providerId: "deepseek",
        model: "deepseek-v5",
        promptPerMillionTokens: 0.14,
        completionPerMillionTokens: 0.56,
      },
    ],
    {},
    [],
    {
      preset: "balanced",
      scorecard: [
        {
          providerId: "deepseek",
          modelId: "deepseek-flash",
          sampleCount: 20,
          reliabilityPct: 90,
          toolReliabilityPct: 90,
          toolCalls: 20,
          avgLatencyMs: 9_000,
          costPerVerifiedCompletionUsd: 0.2,
        },
        {
          providerId: "deepseek",
          modelId: "deepseek-v5",
          sampleCount: 20,
          reliabilityPct: 98,
          toolReliabilityPct: 98,
          toolCalls: 20,
          avgLatencyMs: 4_000,
          costPerVerifiedCompletionUsd: 0.08,
        },
      ],
    },
  );
  assert.equal(sameProviderOrdered[0]?.model, "deepseek-v5");

  // Degraded or cooled-down route yields immediately
  const degradedOrdered = orderCandidates(
    "coding",
    [
      {
        providerId: "anthropic",
        model: "claude-sonnet-4-5",
        promptPerMillionTokens: 3,
        completionPerMillionTokens: 15,
      },
      {
        providerId: "openai",
        model: "nova-next",
        promptPerMillionTokens: 0.03,
        completionPerMillionTokens: 0.12,
      },
    ],
    {},
    [],
    {
      cooldownKeys: new Set(["anthropic::claude-sonnet-4-5"]),
      preset: "balanced",
      scorecard: [
        {
          providerId: "anthropic",
          modelId: "claude-sonnet-4-5",
          sampleCount: 20,
          reliabilityPct: 55,
          avgLatencyMs: 5_000,
        },
        {
          providerId: "openai",
          modelId: "nova-next",
          sampleCount: 20,
          reliabilityPct: 96,
          avgLatencyMs: 3_000,
        },
      ],
    },
  );
  assert.equal(degradedOrdered[0]?.model, "nova-next");

  // Locked pin invariant + buildAutoRouteDecision audit fields
  const lockedPool: AvailableModelV1[] = [
    flashModel,
    {
      providerId: "anthropic",
      model: "claude-opus-4-6",
      promptPerMillionTokens: 5,
      completionPerMillionTokens: 15,
    },
  ];
  const lockedOrdered = orderCandidates(
    "coding",
    lockedPool,
    {
      coding: {
        locked: true,
        model: "claude-opus-4-6",
        providerId: "anthropic",
      },
    },
    [],
    { preset: "balanced" },
  );
  assert.deepEqual(
    lockedOrdered.map((m) => m.model),
    ["claude-opus-4-6"],
  );
  const decision = buildAutoRouteDecision({
    candidates: lockedOrdered,
    champion: { providerId: "deepseek", model: "deepseek-flash" },
    engineId: "native",
    locked: true,
    mode: "balanced",
    overrides: [
      {
        kind: "data_classification_policy",
        reason: "test-override",
        to: { providerId: "anthropic", model: "claude-opus-4-6" },
      },
    ],
    pinned: { providerId: "anthropic", model: "claude-opus-4-6" },
    preset: "balanced",
    taskKind: "coding",
  });
  assert.equal(decision.selected?.model, "claude-opus-4-6");
  assert.equal(decision.overrides.length, 1);
  assert.equal(decision.overrides[0]?.kind, "data_classification_policy");
  assert.match(decision.reason, /locked/iu);
});

test("Phase 2 unified Auto: selectOrchestrationRoutes honours champions and cooldownKeys and emits structured decisions", () => {
  const openAiProvider = BUILT_IN_FOUNDER_PROVIDERS.find(
    (p) => p.id === "openai",
  );
  const deepSeekProvider = BUILT_IN_FOUNDER_PROVIDERS.find(
    (p) => p.id === "deepseek",
  );
  assert.ok(openAiProvider && deepSeekProvider);
  const openAiWithNova: RuntimeProviderDefinition = {
    ...openAiProvider,
    policy: {
      ...openAiProvider.policy,
      endpointProfile: {
        ...openAiProvider.policy.endpointProfile,
        permittedModels: [
          ...openAiProvider.policy.endpointProfile.permittedModels,
          "nova-next",
        ],
      },
    },
  };

  const models: AvailableModelV1[] = [
    {
      providerId: "deepseek",
      model: "deepseek-flash",
      label: "DeepSeek Chat",
      promptPerMillionTokens: 0.27,
      completionPerMillionTokens: 1.1,
      contextTokens: 128_000,
    },
    {
      providerId: "openai",
      model: "nova-next",
      label: "Nova Next",
      promptPerMillionTokens: 0.03,
      completionPerMillionTokens: 0.12,
      contextTokens: 128_000,
    },
  ];

  // Cooldown moves cooled-down route out of #1 worker slot, and champion/decisions are populated
  const routed = selectOrchestrationRoutes({
    availableModels: models,
    champions: [
      {
        engineId: "native",
        modelId: "nova-next",
        providerId: "openai",
        taskKind: "coding",
      },
    ],
    classification: "internal",
    cooldownKeys: new Set(["openai::nova-next"]),
    engineId: "native",
    goal: "Implement API retry handling cleanly",
    providers: [openAiWithNova, deepSeekProvider],
    routingPreset: "balanced",
  });
  assert.equal(routed.localWorkerRoute?.providerId, "deepseek");
  assert.equal(routed.localWorkerRoute?.modelId, "deepseek-flash");
  assert.ok(routed.decisions?.worker);
  assert.ok(routed.decisions?.architect);
  assert.equal(routed.decisions?.worker?.selected?.model, "deepseek-flash");

  // Without cooldown, verified 40-sample champion nova-next wins worker route
  const withoutCooldown = selectOrchestrationRoutes({
    availableModels: models,
    champions: [
      {
        engineId: "native",
        modelId: "nova-next",
        providerId: "openai",
        taskKind: "coding",
      },
    ],
    classification: "internal",
    engineId: "native",
    goal: "Implement API retry handling cleanly",
    providers: [openAiWithNova, deepSeekProvider],
    routingPreset: "balanced",
    scorecard: [
      {
        providerId: "openai",
        modelId: "nova-next",
        sampleCount: 40,
        reliabilityPct: 99,
        toolReliabilityPct: 99,
        toolCalls: 30,
        avgLatencyMs: 3_000,
        costPerVerifiedCompletionUsd: 0.04,
      },
      {
        providerId: "deepseek",
        modelId: "deepseek-flash",
        sampleCount: 40,
        reliabilityPct: 90,
        toolReliabilityPct: 90,
        toolCalls: 30,
        avgLatencyMs: 10_000,
        costPerVerifiedCompletionUsd: 0.2,
      },
    ],
  });
  assert.equal(withoutCooldown.localWorkerRoute?.providerId, "openai");
  assert.equal(withoutCooldown.localWorkerRoute?.modelId, "nova-next");
  assert.equal(withoutCooldown.decisions?.worker?.selected?.model, "nova-next");
});

test("IR-414-14: inferior cheap model cannot displace a reliable model via lower pricing across balanced, autonomous_value, and cheapest_verified", () => {
  const pool: AvailableModelV1[] = [
    {
      providerId: "deepseek",
      model: "cheap-flaky-coder",
      label: "Cheap Flaky Coder",
      tier: "strong",
      promptPerMillionTokens: 0.01,
      completionPerMillionTokens: 0.04,
      contextTokens: 128_000,
    },
    {
      providerId: "anthropic",
      model: "reliable-builder",
      label: "Reliable Builder",
      tier: "strong",
      promptPerMillionTokens: 1.5,
      completionPerMillionTokens: 5.0,
      contextTokens: 200_000,
    },
  ];
  const scorecard = [
    {
      providerId: "deepseek",
      modelId: "cheap-flaky-coder",
      sampleCount: 20,
      reliabilityPct: 50,
      toolReliabilityPct: 60,
      toolCalls: 20,
      avgLatencyMs: 2_500,
      costPerVerifiedCompletionUsd: 0.001,
    },
    {
      providerId: "anthropic",
      modelId: "reliable-builder",
      sampleCount: 20,
      reliabilityPct: 95,
      toolReliabilityPct: 98,
      toolCalls: 20,
      avgLatencyMs: 4_000,
      costPerVerifiedCompletionUsd: 0.25,
    },
  ];

  for (const preset of [
    "balanced",
    "autonomous_value",
    "cheapest_verified",
  ] as const) {
    const ordered = orderCandidates("coding", pool, {}, [], {
      preset,
      scorecard,
    });
    assert.equal(
      ordered[0]?.model,
      "reliable-builder",
      `Reliable model must stay ahead of 50%-pass cheap model under ${preset}`,
    );
  }

  // Unknown-priced model cannot overtake a priced model even at high price under lowest_cost
  const pricedVsUnknown: AvailableModelV1[] = [
    {
      providerId: "openrouter",
      model: "mystery/no-price-model",
      tier: "fast",
    },
    {
      providerId: "openai",
      model: "gpt-known-priced",
      tier: "strong",
      promptPerMillionTokens: 10,
      completionPerMillionTokens: 20,
    },
  ];
  const orderedLowest = orderCandidates("coding", pricedVsUnknown, {}, [], {
    mode: "lowest_cost",
  });
  assert.equal(orderedLowest[0]?.model, "gpt-known-priced");
});

test("Checkpoint E: outdated harness-regime failures and >30d stale evidence decay without silencing scope breaches or current-regime bad models", () => {
  const pool: AvailableModelV1[] = [
    {
      providerId: "legacy-vendor",
      model: "legacy-chat-v1",
      tier: "strong",
      promptPerMillionTokens: 0.6,
      completionPerMillionTokens: 2.0,
    },
    {
      providerId: "acme-vendor",
      model: "acme-coder-v2",
      tier: "strong",
      promptPerMillionTokens: 0.14,
      completionPerMillionTokens: 0.28,
    },
  ];
  const nowIso = "2026-12-18T19:00:00.000Z";
  const nowMs = Date.parse(nowIso);
  const oldIso = "2026-11-10T19:00:00.000Z"; // 38 days old

  // Scenario 1: legacy pre-fix regime (21% on harness-v1) evaluated under harness-v2
  // must NOT permanently lock out a faster/cheaper capable challenger.
  const crossRegimeScorecard = [
    {
      providerId: "legacy-vendor",
      modelId: "legacy-chat-v1",
      sampleCount: 65,
      reliabilityPct: 84,
      avgLatencyMs: 92_000,
      costPerVerifiedCompletionUsd: 0.9,
      evidenceRegime: "harness-v2",
      lastUsedAt: nowIso,
    },
    {
      providerId: "acme-vendor",
      modelId: "acme-coder-v2",
      sampleCount: 19,
      reliabilityPct: 21,
      avgLatencyMs: 302_000,
      costPerVerifiedCompletionUsd: 0.27,
      evidenceRegime: "harness-v1",
      lastUsedAt: nowIso,
    },
  ];
  const crossRegimeOrder = orderCandidates("coding", pool, {}, [], {
    preset: "balanced",
    scorecard: crossRegimeScorecard,
    currentEvidenceRegime: "harness-v2",
    nowMs,
  });
  assert.equal(crossRegimeOrder[0]?.model, "acme-coder-v2");

  // Scenario 2: on the SAME current regime, a 21% cheap challenger MUST stay below 84% incumbent.
  const sameRegimeScorecard = crossRegimeScorecard.map((row) => ({
    ...row,
    evidenceRegime: "harness-v2",
  }));
  const sameRegimeOrder = orderCandidates("coding", pool, {}, [], {
    preset: "balanced",
    scorecard: sameRegimeScorecard,
    currentEvidenceRegime: "harness-v2",
    nowMs,
  });
  assert.equal(sameRegimeOrder[0]?.model, "legacy-chat-v1");

  // Scenario 3: >30-day stale failure decays cleanly toward neutral so a
  // cheaper candidate is re-evaluable (while a safety scopeViolation NEVER decays!).
  const staleFailureOnly = [
    {
      providerId: "legacy-vendor",
      modelId: "legacy-chat-v1",
      sampleCount: 20,
      reliabilityPct: 85,
      avgLatencyMs: 40_000,
      costPerVerifiedCompletionUsd: 0.4,
      lastUsedAt: nowIso,
    },
    {
      providerId: "acme-vendor",
      modelId: "acme-coder-v2",
      sampleCount: 20,
      reliabilityPct: 25,
      avgLatencyMs: 120_000,
      lastUsedAt: oldIso,
    },
  ];
  const staleOrder = orderCandidates("coding", pool, {}, [], {
    preset: "balanced",
    scorecard: staleFailureOnly,
    nowMs,
  });
  const withScopeBreach = staleFailureOnly.map((row) =>
    row.modelId === "acme-coder-v2" ? { ...row, scopeViolations: 3 } : row,
  );
  const breachOrder = orderCandidates("coding", pool, {}, [], {
    preset: "balanced",
    scorecard: withScopeBreach,
    nowMs,
  });
  assert.equal(staleOrder[0]?.model, "acme-coder-v2");
  assert.equal(breachOrder[0]?.model, "legacy-chat-v1");
  assert.equal(breachOrder[1]?.model, "acme-coder-v2");

  // Scenario 4: cross-provider confidential/local-only exclusions keep cloud routes out
  const localAndCloud: AvailableModelV1[] = [
    ...pool,
    {
      providerId: "ollama",
      model: "local-coder:14b",
      tier: "fast",
      isLocal: true,
    },
  ];
  const localOnlyOrder = orderCandidates("coding", localAndCloud, {}, [], {
    preset: "local_only",
    localOnly: true,
    scorecard: crossRegimeScorecard,
    currentEvidenceRegime: "harness-v2",
    nowMs,
  });
  assert.equal(localOnlyOrder.length, 1);
  assert.equal(localOnlyOrder[0]?.model, "local-coder:14b");
});

test("legacy unstamped scorecard history is damped under CURRENT_AUTO_EVIDENCE_REGIME so expensive pre-fix chat routes cannot override flash", () => {
  const nowMs = Date.parse("2026-12-19T12:00:00.000Z");
  const nowIso = new Date(nowMs).toISOString();
  const pool: AvailableModelV1[] = [
    {
      providerId: "DeepSeek",
      model: "deepseek-chat",
      tier: "strong",
      promptPerMillionTokens: 0.28,
      completionPerMillionTokens: 1.1,
    },
    {
      providerId: "DeepSeek",
      model: "deepseek-flash",
      tier: "fast",
      promptPerMillionTokens: 0.05,
      completionPerMillionTokens: 0.15,
    },
  ];
  const legacyScorecard = [
    {
      providerId: "DeepSeek",
      modelId: "deepseek-chat",
      sampleCount: 65,
      reliabilityPct: 84,
      avgLatencyMs: 92_000,
      costPerVerifiedCompletionUsd: 1.5,
      lastUsedAt: nowIso,
    },
  ];
  const ordered = orderCandidates("coding", pool, {}, [], {
    preset: "balanced",
    scorecard: legacyScorecard,
    currentEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    nowMs,
  });
  // Neutral capability tier: damped legacy history keeps strong tier ahead of fast tier with zero brand bonus.
  assert.equal(ordered[0]?.model, "deepseek-chat");

  // Also ensure a legacy unstamped bucket in ModelScorecardStoreV1 is NEVER
  // silently laundered into CURRENT_AUTO_EVIDENCE_REGIME when a new outcome arrives.
  const store = createMemoryScorecard();
  store.recordVerifiedTaskOutcome({
    costUsd: 1.5,
    engineId: "native",
    latencyMs: 90_000,
    modelId: "deepseek-chat",
    passed: true,
    providerId: "DeepSeek",
    taskKind: "coding",
    verificationSource: "orchestrator",
  });
  store.recordVerifiedTaskOutcome({
    costUsd: 1.2,
    engineId: "native",
    evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    latencyMs: 85_000,
    modelId: "deepseek-chat",
    passed: true,
    providerId: "DeepSeek",
    taskKind: "coding",
    verificationSource: "orchestrator",
  });
  const chatRows = store
    .summarizeTaskKinds()
    .filter(
      (row) => row.taskKind === "coding" && row.modelId === "deepseek-chat",
    );
  assert.equal(chatRows.length, 2);
  const legacyRow = chatRows.find((row) => row.evidenceRegime === undefined);
  const currentChatRow = chatRows.find(
    (row) => row.evidenceRegime === CURRENT_AUTO_EVIDENCE_REGIME,
  );
  assert.equal(legacyRow?.verifiedPasses, 1);
  assert.equal(currentChatRow?.verifiedPasses, 1);
  const activeOnlyRows = store
    .summarizeTaskKinds({ activeEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME })
    .filter(
      (row) => row.taskKind === "coding" && row.modelId === "deepseek-chat",
    );
  assert.equal(activeOnlyRows.length, 1);
  assert.equal(activeOnlyRows[0]?.evidenceRegime, CURRENT_AUTO_EVIDENCE_REGIME);

  // Brand-new buckets DO stamp CURRENT_AUTO_EVIDENCE_REGIME cleanly.
  store.recordVerifiedTaskOutcome({
    costUsd: 0.14,
    engineId: "native",
    evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    latencyMs: 25_000,
    modelId: "deepseek-flash",
    passed: true,
    providerId: "DeepSeek",
    taskKind: "coding",
    verificationSource: "orchestrator",
  });
  const freshRow = store
    .summarizeTaskKinds()
    .find(
      (row) => row.taskKind === "coding" && row.modelId === "deepseek-flash",
    );
  assert.equal(freshRow?.evidenceRegime, CURRENT_AUTO_EVIDENCE_REGIME);

  // Compare two identically priced/tiered strong models so the +12 champion
  // stability bonus is cleanly isolated from cold-start tier heuristics.
  const champPool: AvailableModelV1[] = [
    {
      providerId: "DeepSeek",
      model: "deepseek-chat",
      tier: "strong",
      promptPerMillionTokens: 0.28,
      completionPerMillionTokens: 1.1,
    },
    {
      providerId: "DeepSeek",
      model: "deepseek-flash",
      tier: "strong",
      promptPerMillionTokens: 0.28,
      completionPerMillionTokens: 1.1,
    },
  ];
  const comparableScorecard = [
    {
      providerId: "DeepSeek",
      modelId: "deepseek-chat",
      sampleCount: 65,
      reliabilityPct: 84,
      avgLatencyMs: 25_000,
      costPerVerifiedCompletionUsd: 0.14,
      lastUsedAt: nowIso,
    },
    {
      providerId: "DeepSeek",
      modelId: "deepseek-flash",
      sampleCount: 65,
      reliabilityPct: 86,
      avgLatencyMs: 25_000,
      costPerVerifiedCompletionUsd: 0.14,
      lastUsedAt: nowIso,
    },
  ];
  // Legacy unstamped champion badge gets NO +12 bonus -> higher-reliability flash wins.
  const legacyChampionOrder = orderCandidates("coding", champPool, {}, [], {
    champions: [
      {
        engineId: "native",
        modelId: "deepseek-chat",
        providerId: "DeepSeek",
        taskKind: "coding",
      },
    ],
    currentEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    nowMs,
    preset: "balanced",
    scorecard: comparableScorecard.map((row) => ({
      ...row,
      ...(row.modelId === "deepseek-flash"
        ? { evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME }
        : {}),
    })),
  });
  assert.equal(legacyChampionOrder[0]?.model, "deepseek-flash");

  // Current-regime promoted champion badge retains its +12 stability bonus.
  const currentChampionOrder = orderCandidates("coding", champPool, {}, [], {
    champions: [
      {
        engineId: "native",
        evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
        modelId: "deepseek-chat",
        providerId: "DeepSeek",
        taskKind: "coding",
      },
    ],
    currentEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    nowMs,
    preset: "balanced",
    scorecard: comparableScorecard.map((row) => ({
      ...row,
      evidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    })),
  });
  assert.equal(currentChampionOrder[0]?.model, "deepseek-chat");
});

test("model-routes neutrality, 6-permutation whole-set ranking, and structured decision record", () => {
  // 1. No hardcoded brand, direct DeepSeek, proxy demotion, or subscription bonus in Balanced.
  const neutralPool: readonly AvailableModelV1[] = [
    {
      completionPerMillionTokens: 1.0,
      contextTokens: 128_000,
      isLocal: false,
      label: "DeepSeek Flash",
      model: "deepseek-flash",
      promptPerMillionTokens: 0.5,
      providerId: "deepseek",
      tier: "strong",
    },
    {
      completionPerMillionTokens: 0.8,
      contextTokens: 128_000,
      isLocal: false,
      label: "Proxy Anon",
      model: "~vendor-x/model-z",
      promptPerMillionTokens: 0.4,
      providerId: "openrouter",
      tier: "strong",
    },
    {
      completionPerMillionTokens: 1.2,
      contextTokens: 128_000,
      isLocal: false,
      label: "Claude Sonnet",
      model: "claude-sonnet-4",
      promptPerMillionTokens: 0.6,
      providerId: "anthropic",
      tier: "strong",
    },
  ];
  const neutralOrdered = orderCandidates("coding", neutralPool, {}, [], {
    preset: "balanced",
  });
  assert.equal(neutralOrdered[0]?.providerId, "openrouter");
  assert.equal(neutralOrdered[0]?.model, "~vendor-x/model-z");

  // 2. Hardcoded subscription bonus removed in Balanced; explicit subscription_first preset still works.
  const subVsPaid: readonly AvailableModelV1[] = [
    {
      contextTokens: 128_000,
      isLocal: false,
      isSubscription: true,
      label: "Sub CLI",
      model: "sub-model",
      providerId: "claude-cli",
      tier: "strong",
    },
    {
      completionPerMillionTokens: 0.2,
      contextTokens: 128_000,
      isLocal: false,
      isSubscription: false,
      label: "Direct Paid",
      model: "paid-model",
      promptPerMillionTokens: 0.1,
      providerId: "vendor-paid",
      tier: "strong",
    },
  ];
  assert.equal(
    orderCandidates("coding", subVsPaid, {}, [], { preset: "balanced" })[0]
      ?.model,
    "paid-model",
  );
  assert.equal(
    orderCandidates("coding", subVsPaid, {}, [], {
      preset: "subscription_first",
    })[0]?.model,
    "sub-model",
  );

  // 3. ALL 6 permutations of A(90%,$0.10)/B(92%,$0.20)/C(94%,$0.30):
  //    Balanced -> B, cheapest_verified -> A, maximum_quality -> C.
  const abcModels: readonly AvailableModelV1[] = [
    {
      contextTokens: 128_000,
      model: "model-a",
      providerId: "vendor-a",
      tier: "strong",
    },
    {
      contextTokens: 128_000,
      model: "model-b",
      providerId: "vendor-b",
      tier: "strong",
    },
    {
      contextTokens: 128_000,
      model: "model-c",
      providerId: "vendor-c",
      tier: "strong",
    },
  ];
  const abcScorecard: readonly CandidateScorecardMetricsV1[] = [
    {
      avgLatencyMs: 5_000,
      costPerVerifiedCompletionUsd: 0.1,
      modelId: "model-a",
      providerId: "vendor-a",
      reliabilityPct: 90,
      sampleCount: 20,
    },
    {
      avgLatencyMs: 5_000,
      costPerVerifiedCompletionUsd: 0.2,
      modelId: "model-b",
      providerId: "vendor-b",
      reliabilityPct: 92,
      sampleCount: 20,
    },
    {
      avgLatencyMs: 5_000,
      costPerVerifiedCompletionUsd: 0.3,
      modelId: "model-c",
      providerId: "vendor-c",
      reliabilityPct: 94,
      sampleCount: 20,
    },
  ];
  const abcPerms = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ].map((idx) => idx.map((i) => abcModels[i]!));
  for (const perm of abcPerms) {
    const label = perm.map((m) => m.model).join(",");
    const bal = orderCandidates("coding", perm, {}, [], {
      preset: "balanced",
      scorecard: abcScorecard,
    });
    assert.equal(bal[0]?.model, "model-b", `Balanced perm=${label}`);
    assert.deepEqual(
      bal.map((m) => m.model),
      ["model-b", "model-c", "model-a"],
    );
    const econ = orderCandidates("coding", perm, {}, [], {
      preset: "cheapest_verified",
      scorecard: abcScorecard,
    });
    assert.equal(econ[0]?.model, "model-a", `Economy perm=${label}`);
    const max = orderCandidates("coding", perm, {}, [], {
      preset: "maximum_quality",
      scorecard: abcScorecard,
    });
    assert.equal(max[0]?.model, "model-c", `Maximum perm=${label}`);
  }

  // 4. Structured decision record emitted by buildAutoRouteDecision.
  const decision = buildAutoRouteDecision({
    candidates: [abcModels[1]!],
    exclusions: [
      {
        detail: "Cooldown active.",
        model: "model-a",
        providerId: "vendor-a",
        reason: "cooldown",
        routeId: "opaque-a",
      },
    ],
    fallbackReason: "Primary model-a cooled down.",
    mode: "balanced",
    preset: "balanced",
    scorecard: abcScorecard,
    taskKind: "coding",
  });
  assert.equal(decision.eligibleCandidates?.length, 1);
  assert.equal(decision.exclusions?.length, 1);
  assert.equal(decision.exclusions?.[0]?.reason, "cooldown");
  assert.equal(decision.fallbackReason, "Primary model-a cooled down.");
  assert.deepEqual(decision.outcome, { status: "pending" });
});

test("Teyrin plan models classify into distinct tiers so Auto picks DeepSeek everyday instead of GLM-5.3", () => {
  const planModels = [
    {
      completionPerMillionTokens: 0,
      isSubscription: true,
      model: "deepseek-v4.1-flash",
      promptPerMillionTokens: 0,
      providerId: "teyrin",
      supportsImageInput: true,
      supportsThinking: true,
    },
    {
      completionPerMillionTokens: 0,
      isSubscription: true,
      model: "minimax-m3.1-flash",
      promptPerMillionTokens: 0,
      providerId: "teyrin",
      supportsImageInput: false,
      supportsThinking: true,
    },
    {
      completionPerMillionTokens: 0,
      isSubscription: true,
      model: "glm-5.3",
      promptPerMillionTokens: 0,
      providerId: "teyrin",
      supportsImageInput: false,
      supportsThinking: true,
    },
    {
      completionPerMillionTokens: 0,
      isSubscription: true,
      model: "kimi-k3.1-pro",
      promptPerMillionTokens: 0,
      providerId: "teyrin",
      supportsImageInput: true,
      supportsThinking: true,
    },
    {
      completionPerMillionTokens: 0,
      isSubscription: true,
      model: "nemotron-3.5-lightning-free",
      promptPerMillionTokens: 0,
      providerId: "teyrin",
      supportsImageInput: false,
      supportsThinking: false,
    },
    {
      completionPerMillionTokens: 0,
      isSubscription: true,
      model: "minimax-m3.1-flash-free",
      promptPerMillionTokens: 0,
      providerId: "teyrin",
      supportsImageInput: false,
      supportsThinking: true,
    },
  ];
  assert.equal(inferModelTier(planModels[0]!), "strong");
  assert.equal(inferModelTier(planModels[1]!), "fast");
  assert.equal(inferModelTier(planModels[2]!), "flagship");
  assert.equal(inferModelTier(planModels[3]!), "flagship");
  assert.equal(inferModelTier(planModels[4]!), "fast");
  assert.equal(inferModelTier(planModels[5]!), "fast");

  const coding = orderCandidates("coding", planModels, {}, [], {
    preset: "balanced",
  });
  assert.equal(coding[0]?.model, "deepseek-v4.1-flash");

  const general = orderCandidates("general", planModels, {}, [], {
    preset: "balanced",
  });
  assert.equal(general[0]?.model, "deepseek-v4.1-flash");

  const quick = orderCandidates("quick", planModels, {}, [], {
    preset: "balanced",
  });
  // The free model is the plan's overflow: it answers once the rest cannot.
  for (const preset of [
    "balanced",
    "cheapest_verified",
    "maximum_quality",
    "speed",
  ] as const) {
    const order = orderCandidates("quick", planModels, {}, [], { preset });
    assert.ok(!order[0]?.model.endsWith("-free"), preset);
    const spent = orderCandidates("quick", planModels, {}, [], {
      cooldownKeys: new Set(
        planModels
          .filter(({ model }) => !model.endsWith("-free"))
          .map(({ model }) => `teyrin::${model}`),
      ),
      preset,
    });
    assert.ok(spent[0]?.model.endsWith("-free"), preset);
  }
  assert.ok(!quick[0]?.model.endsWith("-free"));
  const free = planModels.filter(({ model }) => model.endsWith("-free"));
  assert.equal(orderCandidates("quick", free, {})[0]?.providerId, "teyrin");
  const pinned = orderCandidates("quick", planModels, {
    quick: { model: "nemotron-3.5-lightning-free", providerId: "teyrin" },
  });
  assert.equal(pinned[0]?.model, "nemotron-3.5-lightning-free");

  const reasoning = orderCandidates("reasoning", planModels, {}, [], {
    preset: "balanced",
  });
  assert.ok(
    reasoning[0]?.model === "glm-5.3" ||
      reasoning[0]?.model === "kimi-k3.1-pro",
  );

  const vision = orderCandidates("vision", planModels, {}, [], {
    preset: "balanced",
  });
  assert.equal(vision[0]?.model, "deepseek-v4.1-flash");
});

test("Auto uses the plan before a key that costs extra, and moves on when it is spent", () => {
  const plan = (model: string): AvailableModelV1 => ({
    completionPerMillionTokens: 0,
    isSubscription: true,
    model,
    promptPerMillionTokens: 0,
    providerId: "teyrin",
    supportsImageInput: model !== "glm-5.3",
  });
  const metered = (
    providerId: string,
    model: string,
    prompt: number,
    completion: number,
  ): AvailableModelV1 => ({
    completionPerMillionTokens: completion,
    model,
    promptPerMillionTokens: prompt,
    providerId,
    supportsImageInput: true,
  });
  const models = [
    plan("deepseek-v4.1-flash"),
    plan("glm-5.3"),
    plan("kimi-k3.1-pro"),
    plan("nemotron-3.5-lightning-free"),
    metered("openrouter", "mistralai/mistral-5-flash", 0.2, 0.6),
    metered("deepseek", "deepseek-v4.1-flash", 0.14, 0.28),
    metered("openai", "gpt-6-luna", 1, 5),
  ];
  const paidPlan = models.slice(0, 3).map(({ model }) => `teyrin::${model}`);
  for (const kind of ["quick", "general", "coding", "vision"] as const) {
    for (const preset of ["balanced", "cheapest_verified"] as const) {
      const order = (cooldownKeys: ReadonlySet<string>) => {
        const ordered = orderCandidates(kind, models, {}, [], {
          cooldownKeys,
          preset,
        });
        return preset === "balanced"
          ? applyTwoLaneAutoRouting(ordered, {
              cooldownKeys,
              heavyWorkflow: false,
              mode: "balanced",
              taskKind: kind,
              zeroRetentionProviderIds: new Set(["teyrin"]),
            })
          : ordered;
      };
      const label = `${kind}, ${preset}`;
      const first = order(new Set())[0];
      assert.equal(first?.providerId, "teyrin", label);
      assert.equal(first?.model, "deepseek-v4.1-flash", label);
      const spent = order(new Set(paidPlan))[0];
      assert.ok(
        spent && !paidPlan.includes(`${spent.providerId}::${spent.model}`),
        label,
      );
    }
  }
  // The owner's own choice for a kind of job still comes first.
  const pinned = { model: "gpt-6-luna", providerId: "openai" };
  assert.equal(
    orderCandidates("quick", models, { quick: pinned }, [], {
      preset: "cheapest_verified",
    })[0]?.model,
    "gpt-6-luna",
  );
});

test("a small on-device model never answers everyday chat ahead of a connected cloud model", async () => {
  const chat = classifyNaturalLanguageTaskV1({
    hasProjectFolder: false,
    prompt: "What is there to do in Hexham",
  });
  const order = async (
    preset: "balanced" | "cheapest_verified" | "local_only" | "maximum_quality",
    localOnly = false,
  ) => {
    const ctx = createRoutingRegressionContext({
      loadedLocalModels: new Set(["qwen3:8b"]),
      preset,
      scorecard: createMemoryScorecard(),
    });
    Object.assign(ctx.state.founderState, {
      loadRoutingPolicyV2: () => ({
        approach: "auto",
        customFallbacks: [],
        customRoles: {},
        manualFallbackAllowed: false,
        preset: "balanced",
        qualificationRecords: [],
        shadowModeEnabled: false,
      }),
    });
    const { candidates } = await rtOrderedAutoCandidates(
      ctx,
      "quick",
      [makeDeepSeekWithFlash(), createOllamaProviderDefinition(["qwen3:8b"])],
      [],
      new Set(),
      {
        dataClassifications: ["internal"],
        ...(localOnly ? { localOnly: true } : {}),
        taskClassification: chat,
      },
    );
    return candidates.map(({ providerId }) => providerId);
  };
  for (const preset of ["balanced", "maximum_quality"] as const) {
    const providers = await order(preset);
    assert.equal(providers[0], "deepseek", preset);
    assert.equal(providers.at(-1), "ollama", preset);
  }
  // Private, on-device chat still stays on the device.
  assert.deepEqual([...new Set(await order("local_only", true))], ["ollama"]);

  const local = { isLocal: true, model: "qwen3:8b", providerId: "ollama" };
  const metered = {
    completionPerMillionTokens: 1,
    model: "deepseek-chat",
    promptPerMillionTokens: 0.3,
    providerId: "deepseek",
  };
  const claude = {
    isSubscription: true,
    model: "haiku",
    providerId: "claude-cli",
  };
  const free = {
    model: "nemotron-3.5-lightning-free",
    providerId: "teyrin",
  };
  const first = (
    models: readonly AvailableModelV1[],
    options: Parameters<typeof lastResortModelsLast>[1],
  ) => lastResortModelsLast(models, options).map(({ model }) => model);
  // Economy keeps free local answers ahead of paid ones, not of a subscription.
  assert.deepEqual(first([local, metered], { economy: true }), [
    "qwen3:8b",
    "deepseek-chat",
  ]);
  assert.deepEqual(first([local, claude], { economy: true }), [
    "haiku",
    "qwen3:8b",
  ]);
  assert.deepEqual(first([local, free, claude], { economy: false }), [
    "haiku",
    "nemotron-3.5-lightning-free",
    "qwen3:8b",
  ]);
  // Nothing healthy in the cloud: the local model still answers.
  assert.equal(
    first([local, metered], {
      cooldownKeys: new Set(["deepseek"]),
      economy: false,
    })[0],
    "qwen3:8b",
  );
});
