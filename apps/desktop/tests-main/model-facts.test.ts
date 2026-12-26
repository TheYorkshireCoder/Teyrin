import assert from "node:assert/strict";
import test from "node:test";

import { modelFacts } from "../src/renderer/types/model-facts.js";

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
