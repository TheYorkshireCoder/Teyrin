import assert from "node:assert/strict";
import test from "node:test";
import {
  EXTERNAL_ROUTING_PRIORS_SCHEMA_VERSION,
  ExternalRoutingPriorsStoreV1,
  buildExternalPriorLookupIndex,
  fetchArtificialAnalysisBenchmarks,
  fetchOpenRouterRankings,
  matchExternalPriorForModel,
  normalizeExternalModelKey,
} from "../src/main/external-routing-priors.js";

test("fetchOpenRouterRankings queries category=programming&period=week (never period=day), skips other, and aggregates latest date", async () => {
  const seenUrls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);
    assert.ok(
      !(url.includes("category=programming") && url.includes("period=day")),
      "category=programming must never pass period=day",
    );
    if (url.includes("category=programming")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              date: "2026-12-06",
              model_permaslug: "legacy/old-model",
              total_tokens: "9999999999999",
            },
            {
              date: "2026-12-07",
              model_permaslug: "deepseek/deepseek-v4-pro",
              total_tokens: "6000",
            },
            {
              date: "2026-12-07",
              model_permaslug: "minimax/minimax-m4",
              total_tokens: 4000,
            },
            {
              date: "2026-12-07",
              model_permaslug: "other",
              total_tokens: "9000000",
            },
          ],
          meta: { as_of: "2026-12-07T20:00:00Z" },
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        data: [
          {
            date: "2026-12-07",
            model_permaslug: "minimax/minimax-m4",
            total_tokens: "5000",
          },
          {
            date: "2026-12-07",
            model_permaslug: "openai/gpt-5.2",
            total_tokens: "3000",
          },
        ],
      }),
      { status: 200 },
    );
  };

  const entries = await fetchOpenRouterRankings("sk-or-test-key", {
    fetchImplementation: fakeFetch,
  });
  assert.equal(seenUrls.length, 2);
  assert.equal(
    entries.some((e) => e.modelSlug === "other"),
    false,
  );
  assert.equal(
    entries.some((e) => e.modelSlug === "old-model"),
    false,
  );

  const deepseek = entries.find((e) => e.modelSlug === "deepseek-v4-pro");
  assert.equal(deepseek?.codingRank, 1);
  assert.equal(deepseek?.codingShare, 0.6);

  const minimax = entries.find((e) => e.modelSlug === "minimax-m4");
  assert.equal(minimax?.codingRank, 2);
  assert.equal(minimax?.overallRank, 1);

  const gpt = entries.find((e) => e.modelSlug === "gpt-5-2");
  assert.equal(gpt?.overallRank, 2);
});

test("fetchArtificialAnalysisBenchmarks paginates and discards out-of-range untrusted values", async () => {
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("page=1")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              evaluations: {
                artificial_analysis_agentic_index: 81.2,
                artificial_analysis_coding_index: 86.4,
                artificial_analysis_intelligence_index: 72.5,
              },
              model_creator: { id: "anthropic" },
              performance: {
                median_output_tokens_per_second: 112.5,
                median_time_to_first_token_seconds: 0.42,
              },
              slug: "claude-opus-4-5",
            },
            {
              evaluations: {
                artificial_analysis_coding_index: 999,
                artificial_analysis_intelligence_index: -5,
              },
              model_creator: { id: "bad" },
              slug: "bad-values-model",
            },
          ],
          pagination: { has_more: true, page: 1 },
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        data: [
          {
            evaluations: {
              artificial_analysis_coding_index: 79.1,
              artificial_analysis_intelligence_index: 66.0,
            },
            model_creator: { id: "minimax" },
            performance: {
              median_output_tokens_per_second: 145,
            },
            slug: "minimax-m4",
          },
        ],
        pagination: { has_more: false, page: 2 },
      }),
      { status: 200 },
    );
  };

  const entries = await fetchArtificialAnalysisBenchmarks("aa-test-key", {
    fetchImplementation: fakeFetch,
  });
  assert.equal(entries.length, 2);
  const claude = entries.find((e) => e.modelSlug === "claude-opus-4-5");
  assert.equal(claude?.codingIndex, 86.4);
  assert.equal(claude?.agenticIndex, 81.2);
  assert.equal(claude?.outputTokensPerSecond, 112.5);
  assert.equal(
    entries.some((e) => e.modelSlug === "bad-values-model"),
    false,
  );
});

test("matchExternalPriorForModel matches cross-provider equivalents and blocks abliterated/batch leakage", () => {
  const index = buildExternalPriorLookupIndex({
    attribution:
      "OpenRouter Rankings Data API (CC BY 4.0) / Artificial Analysis Data API v2",
    entries: [
      {
        canonicalKey: "anthropic/claude-opus-4-5",
        codingIndex: 88,
        codingRank: 1,
        modelSlug: "claude-opus-4-5",
        providerSlug: "anthropic",
        sources: ["openrouter_rankings", "artificial_analysis"],
      },
      {
        canonicalKey: "minimax/minimax-m4",
        codingRank: 4,
        modelSlug: "minimax-m4",
        providerSlug: "minimax",
        sources: ["openrouter_rankings"],
      },
    ],
    expiresAt: "2026-12-08T21:00:00.000Z",
    fetchedAt: "2026-12-07T21:00:00.000Z",
    schemaVersion: EXTERNAL_ROUTING_PRIORS_SCHEMA_VERSION,
    sources: {
      artificialAnalysis: { count: 1, status: "ok" },
      openRouterRankings: { count: 2, status: "ok" },
    },
  });

  assert.equal(
    normalizeExternalModelKey("anthropic/claude-opus-4.5:free").canonicalKey,
    "anthropic/claude-opus-4-5",
  );
  assert.equal(
    matchExternalPriorForModel(
      { model: "anthropic/claude-opus-4.5:free", providerId: "openrouter" },
      index,
    )?.codingRank,
    1,
  );
  assert.equal(
    matchExternalPriorForModel(
      { model: "claude-opus-4-5-20260513", providerId: "anthropic" },
      index,
    )?.codingIndex,
    88,
  );
  assert.equal(
    matchExternalPriorForModel(
      { model: "minimax/minimax-m4-abliterated", providerId: "openrouter" },
      index,
    ),
    undefined,
  );
  assert.equal(
    matchExternalPriorForModel(
      { model: "anthropic/claude-opus-4.5:batch", providerId: "openrouter" },
      index,
    ),
    undefined,
  );
  // Distinct variant (`minimax-m4-mini`) must not match `minimax-m4`.
  assert.equal(
    matchExternalPriorForModel(
      { model: "minimax/minimax-m4-mini", providerId: "openrouter" },
      index,
    ),
    undefined,
  );
});

test("ExternalRoutingPriorsStoreV1 preserves working source on partial error and honours 60s cooldown + 7d staleness", async () => {
  let stored: Record<string, unknown> | undefined;
  let now = Date.parse("2026-12-07T12:00:00.000Z");
  const store = new ExternalRoutingPriorsStoreV1(
    {
      loadExternalRoutingPriors: () => stored,
      saveExternalRoutingPriors: (value) => {
        stored = value;
      },
    },
    { nowMs: () => now },
  );

  let failOpenRouter = false;
  let fetchCount = 0;
  const fakeFetch: typeof fetch = async (input) => {
    fetchCount += 1;
    const url = String(input);
    if (url.includes("openrouter.ai")) {
      if (failOpenRouter) {
        return new Response("upstream error", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              date: "2026-12-07",
              model_permaslug: "deepseek/deepseek-v4-pro",
              total_tokens: "5000",
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        data: [
          {
            evaluations: { artificial_analysis_coding_index: 82 },
            model_creator: { id: "anthropic" },
            slug: "claude-opus-4-5",
          },
        ],
        pagination: { has_more: false, page: 1 },
      }),
      { status: 200 },
    );
  };

  const first = await store.refresh({
    artificialAnalysisApiKey: "aa-key",
    fetchImplementation: fakeFetch,
    openRouterApiKey: "or-key",
  });
  assert.equal(first.entries.length, 2);
  assert.equal(store.isFresh(), true);
  assert.ok(store.buildIndex());

  // Non-forced call within 60s returns cached without hitting network.
  const callsBefore = fetchCount;
  now += 15_000;
  await store.refresh({
    artificialAnalysisApiKey: "aa-key",
    fetchImplementation: fakeFetch,
    openRouterApiKey: "or-key",
  });
  assert.equal(fetchCount, callsBefore);

  // Forced refresh after OR fails preserves OR entries alongside refreshed AA entries.
  failOpenRouter = true;
  now += 2_000;
  const second = await store.refresh({
    artificialAnalysisApiKey: "aa-key",
    fetchImplementation: fakeFetch,
    force: true,
    openRouterApiKey: "or-key",
  });
  assert.equal(second.sources.openRouterRankings.status, "error");
  assert.equal(second.sources.artificialAnalysis.status, "ok");
  assert.equal(
    second.entries.some((e) => e.modelSlug === "deepseek-v4-pro"),
    true,
  );

  // Beyond 7 days, buildIndex returns undefined so stale priors expire cleanly.
  now += 8 * 24 * 60 * 60 * 1_000;
  assert.equal(store.buildIndex(), undefined);
});

test("rankings expire 7 days after the last successful fetch even while refreshes keep failing", async () => {
  let stored: Record<string, unknown> | undefined;
  let now = Date.parse("2026-12-01T12:00:00.000Z");
  const store = new ExternalRoutingPriorsStoreV1(
    {
      loadExternalRoutingPriors: () => stored,
      saveExternalRoutingPriors: (value) => {
        stored = value;
      },
    },
    { nowMs: () => now },
  );
  let failing = false;
  const fakeFetch: typeof fetch = async () =>
    failing
      ? new Response("revoked", { status: 401 })
      : new Response(
          JSON.stringify({
            data: [
              {
                date: "2026-12-01",
                model_permaslug: "deepseek/deepseek-v4-pro",
                total_tokens: "5000",
              },
            ],
          }),
          { status: 200 },
        );

  await store.refresh({
    fetchImplementation: fakeFetch,
    openRouterApiKey: "k",
  });
  assert.ok(store.buildIndex());

  // The key is revoked: every daily refresh fails from now on.
  failing = true;
  for (let day = 1; day <= 6; day += 1) {
    now += 24 * 60 * 60 * 1_000;
    await store.refresh({
      fetchImplementation: fakeFetch,
      force: true,
      openRouterApiKey: "k",
    });
  }
  // Six days after the last success the last-known-good rankings still apply,
  // but they are no longer reported as fresh.
  assert.ok(store.buildIndex());
  assert.equal(store.isFresh(), false);

  for (let day = 7; day <= 9; day += 1) {
    now += 24 * 60 * 60 * 1_000;
    const snapshot = await store.refresh({
      fetchImplementation: fakeFetch,
      force: true,
      openRouterApiKey: "k",
    });
    assert.equal(snapshot.sources.openRouterRankings.status, "error");
  }
  assert.equal(store.buildIndex(), undefined);
  assert.equal(store.getSnapshot()?.entries.length, 0);
  assert.equal(store.isFresh(), false);
});

test("an oversized rankings response is refused without being read whole", async () => {
  let pulled = 0;
  let responses = 0;
  const chunk = new Uint8Array(256 * 1024).fill(32);
  const endlessBody = () =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
      },
    });
  await assert.rejects(
    fetchOpenRouterRankings("k", {
      fetchImplementation: async () => {
        responses += 1;
        return new Response(endlessBody(), { status: 200 });
      },
    }),
    /2 MB safety limit/u,
  );
  // Each endless body is abandoned just past the 2 MB cap (8 chunks).
  assert.ok(
    pulled <= responses * 10,
    `read ${pulled} chunks across ${responses} endless bodies`,
  );

  await assert.rejects(
    fetchOpenRouterRankings("k", {
      fetchImplementation: async () =>
        new Response("{}", {
          headers: { "content-length": String(50 * 1024 * 1024) },
          status: 200,
        }),
    }),
    /2 MB safety limit/u,
  );
});

test("subscription CLI models match rankings; local models never inherit them", () => {
  const index = buildExternalPriorLookupIndex({
    attribution:
      "OpenRouter Rankings Data API (CC BY 4.0) / Artificial Analysis Data API v2",
    entries: [
      {
        canonicalKey: "anthropic/claude-sonnet-5-5",
        codingRank: 1,
        modelSlug: "claude-sonnet-5-5",
        providerSlug: "anthropic",
        sources: ["openrouter_rankings"],
      },
      {
        canonicalKey: "anthropic/claude-sonnet-4-5",
        codingRank: 9,
        modelSlug: "claude-sonnet-4-5",
        providerSlug: "anthropic",
        sources: ["openrouter_rankings"],
      },
      {
        canonicalKey: "anthropic/claude-sonnet-5-5-thinking",
        codingRank: 2,
        modelSlug: "claude-sonnet-5-5-thinking",
        providerSlug: "anthropic",
        sources: ["openrouter_rankings"],
      },
      {
        canonicalKey: "anthropic/claude-opus-5-5",
        codingRank: 3,
        modelSlug: "claude-opus-5-5",
        providerSlug: "anthropic",
        sources: ["openrouter_rankings"],
      },
      {
        canonicalKey: "openai/gpt-6-2-sol",
        codingRank: 4,
        modelSlug: "gpt-6-2-sol",
        providerSlug: "openai",
        sources: ["openrouter_rankings"],
      },
      {
        canonicalKey: "qwen/qwen3-8b",
        overallRank: 30,
        modelSlug: "qwen3-8b",
        providerSlug: "qwen",
        sources: ["openrouter_rankings"],
      },
    ],
    expiresAt: "2026-12-08T21:00:00.000Z",
    fetchedAt: "2026-12-07T21:00:00.000Z",
    schemaVersion: EXTERNAL_ROUTING_PRIORS_SCHEMA_VERSION,
    sources: {
      artificialAnalysis: { status: "unconfigured" },
      openRouterRankings: { count: 6, status: "ok" },
    },
  });
  const rankOf = (providerId: string, model: string, isLocal?: boolean) =>
    matchExternalPriorForModel(
      { model, providerId, ...(isLocal ? { isLocal } : {}) },
      index,
    )?.codingRank;

  // Claude Code's moving alias resolves to the newest plain release.
  assert.equal(rankOf("claude-cli", "sonnet"), 1);
  assert.equal(rankOf("claude-cli", "opus"), 3);
  assert.equal(rankOf("claude-cli", "haiku"), undefined);
  // Effort suffixes on CLI ids are ignored for matching.
  assert.equal(rankOf("antigravity-cli", "claude-opus-5-5-high"), 3);
  assert.equal(rankOf("codex-cli", "gpt-6.2-sol"), 4);
  // Effort suffixes are only stripped for subscription CLIs.
  assert.equal(rankOf("openrouter", "openai/gpt-6.2-sol-high"), undefined);
  // On-device weights never borrow a cloud leaderboard position.
  assert.equal(
    matchExternalPriorForModel(
      { isLocal: true, model: "qwen3-8b", providerId: "ollama" },
      index,
    ),
    undefined,
  );
  assert.equal(
    matchExternalPriorForModel(
      { model: "qwen3-8b", providerId: "ollama" },
      index,
    ),
    undefined,
  );
});
