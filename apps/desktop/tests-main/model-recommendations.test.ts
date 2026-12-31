import assert from "node:assert/strict";
import test from "node:test";

import {
  pickRecommendedModelOptions,
  type RecommendableModelOption,
} from "../src/renderer/types/model-recommendations.js";

const option = (
  group: string,
  modelId: string,
  extra: Partial<RecommendableModelOption> = {},
): RecommendableModelOption => ({
  group,
  label: modelId,
  local: false,
  modelId,
  value: `${group}|${modelId}`,
  ...extra,
});

const options: readonly RecommendableModelOption[] = [
  { label: "Auto (smart routing)", local: false, value: "auto" },
  option("OpenRouter", "agentica/aaa-first-alphabetically"),
  option("OpenRouter", "meta-llama/llama-5-70b-abliterated"),
  option("OpenRouter", "google/gemini-4-flash", { isDefault: true }),
  option("DeepSeek", "deepseek-chat"),
  option("Ollama (Local)", "dolphin-abliterated:8b", { local: true }),
  option("Ollama (Local)", "qwen3:8b", { local: true }),
  option("Claude (Subscription)", "haiku", {
    subscription: true,
    tier: "fast",
  }),
  option("Claude (Subscription)", "sonnet", {
    subscription: true,
    tier: "strong",
  }),
  option("Claude (Subscription)", "claude-cli-default", {
    isDefault: true,
    subscription: true,
    tier: "strong",
  }),
  option("ChatGPT / Codex (Subscription)", "gpt-6.2-sol", {
    subscription: true,
    tier: "strong",
  }),
  option("Google Antigravity (Subscription)", "gemini-4-hydrogen-low", {
    subscription: true,
    tier: "fast",
  }),
  option("Google Antigravity (Subscription)", "gemini-4-carbon-high", {
    subscription: true,
    tier: "strong",
  }),
];

test("Recommended puts every signed-in subscription first, then local, then APIs", () => {
  const picks = pickRecommendedModelOptions(options, "auto").map(
    (entry) => entry.modelId,
  );
  assert.deepEqual(picks, [
    "sonnet",
    "gpt-6.2-sol",
    "gemini-4-carbon-high",
    "qwen3:8b",
    "google/gemini-4-flash",
    "deepseek-chat",
  ]);
});

test("Recommended never offers abliterated or batch variants and keeps the current choice", () => {
  const onlyBad = [
    option("OpenRouter", "meta-llama/llama-5-70b-abliterated"),
    option("OpenRouter", "openai/gpt-6:batch"),
  ];
  assert.deepEqual(pickRecommendedModelOptions(onlyBad, "auto"), []);

  const picks = pickRecommendedModelOptions(
    options,
    "OpenRouter|agentica/aaa-first-alphabetically",
    3,
  );
  assert.equal(picks.length, 4);
  assert.equal(picks.at(-1)?.modelId, "agentica/aaa-first-alphabetically");
});

test("a free model that may keep what is typed is never recommended", () => {
  const option = (modelId: string, more: object = {}) => ({
    group: "OpenRouter",
    label: modelId,
    local: false,
    modelId,
    value: `openrouter|${modelId}`,
    ...more,
  });
  const picks = pickRecommendedModelOptions(
    [
      option("new/model:free", { free: true, isDefault: true }),
      option("vendor/paid", { tier: "strong" }),
      option("nemotron-3.5-lightning-free", {
        free: true,
        group: "Teyrin",
        subscription: true,
      }),
    ],
    "auto",
  );
  assert.deepEqual(
    picks.map(({ modelId }) => modelId),
    // Teyrin's own free model keeps nothing.
    ["nemotron-3.5-lightning-free", "vendor/paid"],
  );
});
