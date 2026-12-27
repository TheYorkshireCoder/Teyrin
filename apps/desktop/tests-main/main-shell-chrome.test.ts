import assert from "node:assert/strict";
import test from "node:test";

import {
  nextAppearancePreference,
  readStoredModelSelection,
  resolveRoutingPresetFromRoutes,
  writeStoredModelSelection,
} from "../src/renderer/hooks/main-shell-chrome-helpers.js";

test("main-shell-chrome helpers persist model choice safely, cycle appearance, and map routing presets", () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
  };

  assert.equal(readStoredModelSelection(mockStorage), "auto");
  writeStoredModelSelection("anthropic:claude-sonnet-4-6", mockStorage);
  assert.equal(
    readStoredModelSelection(mockStorage),
    "anthropic:claude-sonnet-4-6",
  );

  // Storage throwing in sandboxed contexts never crashes.
  const throwingStorage = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  };
  assert.equal(readStoredModelSelection(throwingStorage), "auto");
  assert.doesNotThrow(() =>
    writeStoredModelSelection("openai:gpt-5", throwingStorage),
  );

  assert.equal(nextAppearancePreference("system"), "light");
  assert.equal(nextAppearancePreference("light"), "dark");
  assert.equal(nextAppearancePreference("dark"), "system");

  assert.equal(resolveRoutingPresetFromRoutes(null), undefined);
  assert.equal(
    resolveRoutingPresetFromRoutes({ routingPreset: "economy" }),
    "economy",
  );
  assert.equal(
    resolveRoutingPresetFromRoutes({ autoRoutingMode: "lowest_cost" }),
    "economy",
  );
  assert.equal(
    resolveRoutingPresetFromRoutes({ autoRoutingMode: "best_quality" }),
    "maximum_quality",
  );
  assert.equal(resolveRoutingPresetFromRoutes({}), "balanced");
});
