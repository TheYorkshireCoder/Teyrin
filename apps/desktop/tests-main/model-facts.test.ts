import assert from "node:assert/strict";
import test from "node:test";

import { isFreeCloudModel, routersFirst } from "../src/main/free-models.js";
import { isOpenRouterFreeModelSlug } from "../src/main/google-workspace-isolation.js";
import { isFreeAggregatorVariant } from "../src/main/model-routes.js";
import { modelFacts } from "../src/renderer/types/model-facts.js";

test("free models are found by every rule, and nothing charged is", () => {
  const router = (modelId: string, price?: { input: number; output: number }) =>
    isFreeCloudModel({
      modelId,
      ...(price ? { price } : {}),
      providerId: "openrouter",
    });
  assert.equal(router("z-ai/glm-5.3:free"), true);
  // OpenRouter's own free router has no ":free" in its name.
  assert.equal(router("openrouter/free"), true);
  assert.equal(router("vendor/given-away", { input: 0, output: 0 }), true);
  assert.equal(router("z-ai/glm-5.3", { input: 0.5, output: 2 }), false);
  assert.equal(router("openrouter/auto"), false);
  assert.equal(router("scaledown/toolcall:free"), false);
  assert.equal(
    isFreeCloudModel({
      local: true,
      modelId: "qwen3:8b",
      providerId: "ollama",
    }),
    false,
  );
  const plan = (modelId: string) =>
    isFreeCloudModel({ modelId, providerId: "teyrin" });
  assert.equal(plan("nemotron-3.5-lightning-free"), true);
  assert.equal(plan("glm-5.3"), false);

  // Every privacy rule for free models covers the router too.
  assert.equal(isOpenRouterFreeModelSlug("openrouter/free"), true);
  assert.equal(
    isFreeAggregatorVariant({
      model: "openrouter/free",
      providerId: "openrouter",
    }),
    true,
  );

  assert.deepEqual(
    routersFirst(["a/b", "openrouter/auto", "openrouter/other"], (id) => id),
    ["openrouter/auto", "a/b", "openrouter/other"],
  );
  assert.deepEqual(
    modelFacts({
      free: true,
      group: "OpenRouter",
      local: false,
      provider: "OpenRouter",
      routeId: "openrouter",
      value: "openrouter|z-ai/glm-5.3:free",
    }),
    {
      cost: "Free",
      privacy: "OpenRouter · may keep what you type",
      speed: "All-rounder",
    },
  );
});

test("the model picker states speed, cost and where messages go", () => {
  const base = { local: false, provider: "Anthropic", value: "anthropic|x" };
  assert.deepEqual(
    modelFacts({ ...base, price: { input: 3, output: 15 }, tier: "strong" }),
    {
      cost: "$3 in, $15 out per 1M tokens",
      privacy: "Sent to Anthropic",
      speed: "All-rounder",
    },
  );
  assert.equal(modelFacts(base).cost, "Pay as you go");
  assert.equal(
    modelFacts({ ...base, price: { input: 0.07, output: 0.4 } }).cost,
    "$0.07 in, $0.4 out per 1M tokens",
  );
  assert.equal(
    modelFacts({ ...base, subscription: true }).cost,
    "In your plan",
  );
  assert.deepEqual(modelFacts({ ...base, local: true, tier: "fast" }), {
    cost: "Free",
    privacy: "Stays on this computer",
    speed: "Quick",
  });
  assert.deepEqual(modelFacts({ ...base, value: "auto" }), {
    cost: "Varies by chosen route",
    privacy: "Follows your privacy setting",
    speed: "Picks a suitable model for each message",
  });
  assert.deepEqual(modelFacts({ ...base, value: "auto:local" }), {
    cost: "Free",
    privacy: "Stays on this computer",
    speed: "Nothing leaves this computer",
  });
});
