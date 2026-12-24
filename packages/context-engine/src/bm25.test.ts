import assert from "node:assert/strict";
import test from "node:test";

import { Bm25Index } from "./bm25.js";
import { forecastContextExhaustionV1 } from "./index.js";

test("Bm25Index uses inverted postings accurately and supports optional LRU eviction", () => {
  const index = new Bm25Index<{ id: string; text: string }>(
    (doc) => ({ group: doc.id, key: doc.id, text: doc.text }),
    { maxDocuments: 3 },
  );
  index.add({ id: "d1", text: "electron renderer theme colour palette" });
  index.add({ id: "d2", text: "sqlite migrations schema versioning backup" });
  index.add({ id: "d3", text: "playwright browser selectors iframe shadow" });

  // Access d1 so d2 becomes the least recently used document.
  const hits = index.search("electron palette", { limit: 2 });
  assert.equal(hits[0]?.document.id, "d1");

  // Adding d4 should evict d2 (oldest unused), keeping d1, d3, d4.
  index.add({ id: "d4", text: "android companion token renewal offline" });
  assert.equal(index.size, 3);
  assert.equal(index.search("sqlite migrations").length, 0);
  assert.equal(index.search("electron palette")[0]?.document.id, "d1");
  assert.equal(index.search("android companion")[0]?.document.id, "d4");
});

test("forecastContextExhaustionV1 flags pre-compaction and wrap-up thresholds", () => {
  const healthy = forecastContextExhaustionV1({
    contextBudgetTokens: 100_000,
    currentPromptTokens: 25_000,
    recentRoundGrowthTokens: 2_000,
    remainingRounds: 5,
  });
  assert.equal(healthy.shouldPreCompact, false);
  assert.equal(healthy.recommendedAction, "none");
  assert.equal(healthy.projectedExhaustionRound, null);

  const imminent = forecastContextExhaustionV1({
    contextBudgetTokens: 100_000,
    currentPromptTokens: 86_000,
    recentRoundGrowthTokens: 8_000,
    remainingRounds: 10,
  });
  assert.equal(imminent.shouldPreCompact, true);
  assert.equal(imminent.projectedExhaustionRound, 2);
  assert.equal(imminent.recommendedAction, "pre_compact_summary");

  const critical = forecastContextExhaustionV1({
    contextBudgetTokens: 100_000,
    currentPromptTokens: 96_000,
    recentRoundGrowthTokens: 5_000,
  });
  assert.equal(critical.recommendedAction, "wrap_up");
});
