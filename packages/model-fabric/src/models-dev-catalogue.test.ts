import assert from "node:assert/strict";
import test from "node:test";

import {
  CapabilityRegistry,
  MODELS_DEV_CATALOGUE_SCHEMA_VERSION,
  MODELS_DEV_CATALOGUE_URL,
  ModelCatalogueError,
  areModelsDevAliases,
  classifyModelsDevEligibility,
  classifyProviderModelsFromModelsDev,
  fetchModelsDevCatalogue,
  isModelsDevCatalogueFresh,
  modelsDevCapabilities,
  parseModelsDevRevision,
  parseStrictUsdPerMillion,
  projectModelsDevCatalogue,
  resolveModelsDevModel,
} from "./index.js";

function sampleModelsDevPayload(): Record<string, unknown> {
  return {
    anthropic: {
      id: "anthropic",
      name: "Anthropic",
      models: {
        "claude-sonnet-4-5-20250929": {
          attachment: true,
          cost: {
            cache_read: 0.3,
            cache_write: 3.75,
            input: 3,
            output: 15,
          },
          family: "claude-sonnet",
          id: "claude-sonnet-4-5-20250929",
          limit: { context: 200_000, output: 64_000 },
          modalities: { input: ["text", "image"], output: ["text"] },
          name: "Claude Sonnet 4.5 (2025-09-29)",
          reasoning: true,
          structured_output: true,
          temperature: true,
          tool_call: true,
        },
        "claude-3-haiku-20240307": {
          cost: { input: 0.25, output: 1.25 },
          deprecated: true,
          id: "claude-3-haiku-20240307",
          limit: { context: 200_000, output: 4_096 },
          modalities: { input: ["text"], output: ["text"] },
          name: "Claude 3 Haiku",
          tool_call: true,
        },
      },
    },
    openai: {
      id: "openai",
      name: "OpenAI",
      models: {
        "gpt-4o": {
          cost: { input: 2.5, output: 10 },
          id: "gpt-4o",
          limit: { context: 128_000, output: 16_384 },
          modalities: { input: ["text", "image"], output: ["text"] },
          name: "GPT-4o",
          structured_output: true,
          tool_call: true,
        },
        "gpt-4o-mini": {
          cost: { input: 0.15, output: 0.6 },
          id: "gpt-4o-mini",
          limit: { context: 128_000, output: 16_384 },
          modalities: { input: ["text", "image"], output: ["text"] },
          name: "GPT-4o mini",
          structured_output: true,
          tool_call: true,
        },
        "text-embedding-3-large": {
          cost: { input: 0.13, output: 0 },
          id: "text-embedding-3-large",
          limit: { context: 8_192 },
          modalities: { input: ["text"], output: ["embedding"] },
          name: "Text Embedding 3 Large",
          tool_call: false,
        },
        "gpt-audio-only": {
          cost: { input: "?", output: "" },
          id: "gpt-audio-only",
          modalities: { input: ["audio"], output: ["audio"] },
          name: "GPT Audio Only",
          tool_call: false,
        },
        "gpt-no-tools": {
          cost: { input: 1, output: 2 },
          id: "gpt-no-tools",
          limit: { context: 32_000 },
          modalities: { input: ["text"], output: ["text"] },
          name: "GPT No Tools",
          tool_call: false,
        },
        "gpt-unpriced-tbd": {
          cost: { input: "0-tbd", output: "0x10" },
          id: "gpt-unpriced-tbd",
          limit: { context: 64_000 },
          modalities: { input: ["text"], output: ["text"] },
          name: "GPT Unpriced TBD",
          tool_call: true,
        },
      },
    },
  };
}

test("fetchModelsDevCatalogue fetches bounded HTTPS JSON with strict origin, manual redirect, ETag 304, and byte bounds", async () => {
  const seenUrls: string[] = [];
  const seenRedirects: (RequestRedirect | undefined)[] = [];
  const seenIfNoneMatch: (string | undefined)[] = [];
  let currentNow = Date.parse("2026-12-06T10:00:00.000Z");

  const first = await fetchModelsDevCatalogue({
    fetchImplementation: async (input, init) => {
      seenUrls.push(String(input));
      seenRedirects.push(init?.redirect);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenIfNoneMatch.push(headers["If-None-Match"]);
      // Never sends Authorization or API key headers.
      assert.equal(headers["Authorization"], undefined);
      assert.equal(headers["x-api-key"], undefined);
      return new Response(JSON.stringify(sampleModelsDevPayload()), {
        headers: {
          "content-type": "application/json",
          etag: '"models-dev-etag-1"',
        },
        status: 200,
      });
    },
    now: () => new Date(currentNow),
    ttlMs: 60 * 60_000,
  });

  assert.deepEqual(seenUrls, [MODELS_DEV_CATALOGUE_URL]);
  assert.deepEqual(seenRedirects, ["manual"]);
  assert.equal(seenIfNoneMatch[0], undefined);
  assert.equal(first.schemaVersion, MODELS_DEV_CATALOGUE_SCHEMA_VERSION);
  assert.equal(first.etag, '"models-dev-etag-1"');
  assert.equal(isModelsDevCatalogueFresh(first, new Date(currentNow)), true);
  assert.equal(
    isModelsDevCatalogueFresh(first, new Date(currentNow + 60 * 60_000)),
    false,
  );

  // Conditional 304 extends freshness using cached projection.
  currentNow += 30 * 60_000;
  const refreshed = await fetchModelsDevCatalogue({
    cached: first,
    fetchImplementation: async (_input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenIfNoneMatch.push(headers["If-None-Match"]);
      return new Response(null, { status: 304 });
    },
    now: () => new Date(currentNow),
    ttlMs: 60 * 60_000,
  });
  assert.equal(seenIfNoneMatch[1], '"models-dev-etag-1"');
  assert.equal(refreshed.fetchedAt, new Date(currentNow).toISOString());
  assert.equal(
    refreshed.providers["anthropic"]?.models.length,
    first.providers["anthropic"]?.models.length,
  );

  // 3xx redirects must fail closed rather than following.
  await assert.rejects(
    () =>
      fetchModelsDevCatalogue({
        fetchImplementation: async () =>
          new Response(null, {
            headers: { location: "https://evil.example/api.json" },
            status: 302,
          }),
      }),
    (err: unknown) =>
      err instanceof ModelCatalogueError &&
      err.code === "invalid_provider_response",
  );

  // Oversized response fails closed.
  await assert.rejects(
    () =>
      fetchModelsDevCatalogue({
        fetchImplementation: async () =>
          new Response("x".repeat(4096), { status: 200 }),
        maxBytes: 1024,
      }),
    (err: unknown) =>
      err instanceof ModelCatalogueError &&
      err.code === "invalid_provider_response",
  );
});

test("parseStrictUsdPerMillion never coerces missing or unreadable pricing to zero", () => {
  assert.equal(parseStrictUsdPerMillion(0), 0);
  assert.equal(parseStrictUsdPerMillion("0"), 0);
  assert.equal(parseStrictUsdPerMillion("2.5"), 2.5);
  assert.equal(parseStrictUsdPerMillion("1e-3"), 0.001);

  for (const invalid of [
    undefined,
    null,
    "",
    " ",
    "?",
    "free",
    "0-tbd",
    "0x10",
    "-1",
    -0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "$2.50",
  ]) {
    assert.equal(
      parseStrictUsdPerMillion(invalid),
      undefined,
      `Expected ${String(invalid)} to stay undefined`,
    );
  }

  const projected = projectModelsDevCatalogue(sampleModelsDevPayload());
  const unpriced = projected.providers["openai"]?.models.find(
    (m) => m.modelId === "gpt-unpriced-tbd",
  );
  assert.ok(unpriced);
  assert.equal(unpriced.pricing, undefined);
  const sonnet = projected.providers["anthropic"]?.models.find(
    (m) => m.modelId === "claude-sonnet-4-5-20250929",
  );
  assert.deepEqual(sonnet?.pricing, {
    cacheCreationPerMillionTokens: 3.75,
    cacheReadPerMillionTokens: 0.3,
    completionPerMillionTokens: 15,
    currency: "USD",
    promptPerMillionTokens: 3,
  });
});

test("revision and alias detection maps snapshots and provider prefixes without conflating distinct models", () => {
  assert.equal(
    areModelsDevAliases(
      "anthropic/claude-sonnet-4.5",
      "claude-sonnet-4-5-20250929",
    ),
    true,
  );
  assert.equal(areModelsDevAliases("gpt-4o", "openai/gpt-4o-2024-11-20"), true);
  assert.equal(
    areModelsDevAliases("models/gemini-2.5-pro", "gemini-2.5-pro-latest"),
    true,
  );
  assert.equal(
    areModelsDevAliases("claude-sonnet-4-5:free", "claude-sonnet-4-5"),
    true,
  );

  // Distinct models/versions/tiers must NEVER conflate.
  assert.equal(areModelsDevAliases("gpt-4", "gpt-4.1"), false);
  assert.equal(areModelsDevAliases("gpt-4o", "gpt-4o-mini"), false);
  assert.equal(
    areModelsDevAliases("claude-sonnet-4", "claude-sonnet-4-5"),
    false,
  );
  assert.equal(
    areModelsDevAliases("claude-sonnet-4-5", "claude-opus-4-5"),
    false,
  );
  assert.equal(
    areModelsDevAliases("gemini-2.5-pro", "gemini-2.5-flash"),
    false,
  );
  assert.equal(
    areModelsDevAliases(
      "anthropic/claude-sonnet-4-5",
      "openai/claude-sonnet-4-5",
    ),
    false,
  );

  const rev = parseModelsDevRevision("anthropic/claude-sonnet-4.5:free");
  assert.equal(rev.providerPrefix, "anthropic");
  assert.equal(rev.variantSuffix, "free");
  assert.equal(rev.canonicalId, "claude-sonnet-4-5");

  const catalogue = projectModelsDevCatalogue(sampleModelsDevPayload());
  const resolvedDirect = resolveModelsDevModel(
    catalogue,
    "anthropic",
    "claude-sonnet-4.5",
  );
  assert.equal(resolvedDirect?.modelId, "claude-sonnet-4-5-20250929");

  const resolvedOpenRouter = resolveModelsDevModel(
    catalogue,
    "openrouter",
    "anthropic/claude-sonnet-4.5:free",
  );
  assert.equal(resolvedOpenRouter?.modelId, "claude-sonnet-4-5-20250929");
});

test("eligibility classification keeps newly discovered models inside provider envelope and surfaces plain-English unsupported reasons", () => {
  const catalogue = projectModelsDevCatalogue(sampleModelsDevPayload());
  const openaiClassified = classifyProviderModelsFromModelsDev(
    catalogue,
    "openai",
    {
      dataPolicy: { local: false, maximumClassification: "internal" },
      maxCombinedPerMillionTokens: 15,
      providerConnected: true,
      providerId: "openai",
      requireToolCalling: true,
    },
  );

  const byId = new Map(
    openaiClassified.allModels.map((entry) => [entry.model.modelId, entry]),
  );

  // gpt-4o (combined $12.50 <= $15, tool_call true) and gpt-4o-mini ($0.75) are eligible & auto-selectable
  assert.equal(byId.get("gpt-4o")?.eligibility.eligible, true);
  assert.equal(byId.get("gpt-4o")?.eligibility.autoSelectable, true);
  assert.equal(byId.get("gpt-4o-mini")?.eligibility.eligible, true);

  // Embedding-only, audio-only, missing tool calling, and unknown-priced under budget limit stay visible with plain-English reasons
  const embed = byId.get("text-embedding-3-large")?.eligibility;
  assert.equal(embed?.eligible, false);
  assert.equal(embed?.autoSelectable, false);
  assert.match(embed?.reason ?? "", /embedding-only/iu);

  const audio = byId.get("gpt-audio-only")?.eligibility;
  assert.equal(audio?.eligible, false);
  assert.match(audio?.reason ?? "", /audio-only/iu);

  const noTools = byId.get("gpt-no-tools")?.eligibility;
  assert.equal(noTools?.eligible, false);
  assert.match(noTools?.reason ?? "", /tool calling/iu);

  const unpricedBudget = byId.get("gpt-unpriced-tbd")?.eligibility;
  assert.equal(unpricedBudget?.eligible, false);
  assert.match(unpricedBudget?.reason ?? "", /Pricing is unknown/iu);

  // Deprecated Anthropic model gets clear reason
  const haiku = catalogue.providers["anthropic"]?.models.find(
    (m) => m.modelId === "claude-3-haiku-20240307",
  );
  assert.ok(haiku);
  const haikuEligibility = classifyModelsDevEligibility(haiku, {
    dataPolicy: { local: false, maximumClassification: "internal" },
    providerConnected: true,
    providerId: "anthropic",
  });
  assert.equal(haikuEligibility.eligible, false);
  assert.match(haikuEligibility.reason ?? "", /deprecated or retired/iu);

  // Disconnected provider cannot auto-select
  const gpt4o = byId.get("gpt-4o")!.model;
  const disconnected = classifyModelsDevEligibility(gpt4o, {
    dataPolicy: { local: false, maximumClassification: "internal" },
    providerConnected: false,
    providerId: "openai",
  });
  assert.equal(disconnected.autoSelectable, false);
  assert.match(disconnected.reason ?? "", /not connected/iu);

  // Provenance boundary: modelsDevCapabilities attaches source="provider_metadata" and uses caller dataPolicy
  const capabilities = modelsDevCapabilities(catalogue, {
    dataPolicy: {
      local: false,
      maximumClassification: "internal",
      residencies: ["GB"],
      zeroRetention: false,
    },
    providerId: "anthropic",
    roles: ["reasoner"],
  });
  assert.equal(capabilities.length, 2);
  const sonnetCap = capabilities.find(
    (c) => c.model === "claude-sonnet-4-5-20250929",
  )!;
  assert.equal(sonnetCap.provenance?.source, "provider_metadata");
  assert.equal(sonnetCap.dataPolicy?.maximumClassification, "internal");
  assert.deepEqual(sonnetCap.roles, ["reasoner"]);

  // CapabilityRegistry rejects confidential requests on internal-only route despite Models.dev metadata
  const registry = new CapabilityRegistry();
  for (const cap of capabilities) registry.register(cap);
  const confidentialDecision = registry.selectRoute({
    contractVersion: "2026-08-30",
    id: "req_1",
    messages: [],
    model: "auto",
    requirements: {
      dataClassifications: ["confidential"],
      effectiveDataClassification: "confidential",
      toolCalling: true,
    },
    role: "reasoner",
    taskId: "task_1",
  });
  assert.equal(confidentialDecision.selected, undefined);
});
