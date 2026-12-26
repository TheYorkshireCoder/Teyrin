import assert from "node:assert/strict";
import test from "node:test";

import {
  BUILT_IN_FOUNDER_PROVIDERS,
  CLOUD_FOUNDER_PROVIDER_IDS,
  CREDENTIALLED_PROVIDER_IDS,
  FOUNDER_PROVIDER_IDS,
  assertGenericProviderConfiguration,
  canonicalizeGenericProviderConfiguration,
  createGenericProviderDefinition,
  createOllamaProviderDefinition,
  createOpenRouterDevelopmentProviderDefinition,
  createOpenRouterProviderDefinition,
  estimateScheduledProviderCostUsdCents,
  isCloudFounderProviderId,
  isFounderProviderId,
  providerGuidanceFor,
  resolveFounderProvider,
  scheduledProviderPolicy,
  withConfidentialCloudOptIn,
} from "../src/main/provider-profiles.js";

test("provider route resolution remains main-owned and deterministic", () => {
  const autoResolved = resolveFounderProvider(
    BUILT_IN_FOUNDER_PROVIDERS,
    "auto",
    ["internal"],
  );
  const autoReversed = resolveFounderProvider(
    [...BUILT_IN_FOUNDER_PROVIDERS].reverse(),
    "auto",
    ["internal"],
  );
  assert.equal(autoResolved.id, "mistral");
  assert.equal(autoReversed.id, autoResolved.id);
  assert.equal(
    resolveFounderProvider(BUILT_IN_FOUNDER_PROVIDERS, "openrouter", ["public"])
      .displayName,
    "OpenRouter",
  );
  assert.throws(
    () =>
      resolveFounderProvider(BUILT_IN_FOUNDER_PROVIDERS, "generic", [
        "internal",
      ]),
    /unavailable/,
  );
  assert.throws(
    () =>
      resolveFounderProvider(BUILT_IN_FOUNDER_PROVIDERS, "deepseek", [
        "confidential",
      ]),
    /not eligible/,
  );
  assert.equal(
    resolveFounderProvider(
      [...BUILT_IN_FOUNDER_PROVIDERS, createOllamaProviderDefinition("qwen3")],
      "auto",
      ["confidential"],
    ).id,
    "ollama",
  );
  assert.equal(
    BUILT_IN_FOUNDER_PROVIDERS[0]?.policy.endpointProfile.permittedModels[0],
    "deepseek-flash",
  );
  assert.equal(
    BUILT_IN_FOUNDER_PROVIDERS[1]?.policy.endpointProfile.permittedModels[0],
    "deepseek/deepseek-v4.1-flash-1214",
  );
});

test("OpenRouter development profiles are model-bound and attest exact ZDR handling", () => {
  const first =
    createOpenRouterDevelopmentProviderDefinition("moonshotai/kimi-k3");
  const second = createOpenRouterDevelopmentProviderDefinition(
    "anthropic/claude-sonnet-4",
  );
  assert.deepEqual(first.policy.endpointProfile.permittedModels, [
    "moonshotai/kimi-k3",
  ]);
  assert.equal(first.policy.endpointProfile.dataHandling.zeroRetention, true);
  assert.equal(first.policy.dataPolicy.zeroRetentionRequired, true);
  assert.ok(
    first.policy.endpointProfile.dataHandling.acceptedClassifications.includes(
      "confidential",
    ),
  );
  assert.notEqual(
    first.policy.endpointProfile.id,
    second.policy.endpointProfile.id,
  );
});

test("generic endpoint profiles require explicit secure configuration", () => {
  const profile = createGenericProviderDefinition({
    endpoint: "https://gateway.example.test/v1/chat/completions",
    model: "founder-model",
  });
  assert.equal(
    profile.policy.endpointProfile.trustPolicy,
    "explicit_founder_opt_in",
  );
  assert.throws(
    () =>
      createGenericProviderDefinition({
        endpoint: "http://example.test",
        model: "model",
      }),
    /HTTPS/,
  );
  assert.throws(
    () =>
      createGenericProviderDefinition({
        endpoint: "https://user:pass@example.test",
        model: "model",
      }),
    /without credentials/,
  );
  assert.throws(
    () =>
      createGenericProviderDefinition({
        endpoint: "https://gateway.example.test/v1/responses",
        model: "model",
      }),
    /chat\/completions path/,
  );
});

test("generic provider consent has a canonical immutable destination fingerprint", () => {
  const configuration = canonicalizeGenericProviderConfiguration({
    endpoint: "https://GATEWAY.example.test/v1/chat/completions",
    model: "model-v1",
  });
  assert.equal(
    configuration.endpoint,
    "https://gateway.example.test/v1/chat/completions",
  );
  assert.equal(configuration.host, "gateway.example.test");
  assert.equal(configuration.path, "/v1/chat/completions");
  assert.match(configuration.configurationDigest, /^[a-f0-9]{64}$/);
  assert.doesNotThrow(() => assertGenericProviderConfiguration(configuration));

  assert.throws(
    () =>
      assertGenericProviderConfiguration({
        ...configuration,
        model: "model-v2",
      }),
    /has changed/,
  );
  assert.throws(
    () =>
      assertGenericProviderConfiguration({
        ...configuration,
        endpoint: "https://other.example.test/v1/chat/completions",
      }),
    /has changed/,
  );
});

test("provider guidance is a fixed presentation catalogue, not route policy", () => {
  assert.deepEqual(providerGuidanceFor("deepseek"), {
    capabilities: ["chat"],
    description: "Approved cloud route for everyday chat and focused work.",
    recommendedFor: "Everyday chat and work",
  });
  assert.deepEqual(providerGuidanceFor("ollama").capabilities, [
    "chat",
    "local",
  ]);
  assert.equal(
    BUILT_IN_FOUNDER_PROVIDERS.some((provider) => provider.id === "generic"),
    false,
  );
});

test("Ollama profiles are locked to their loopback OpenAI compatibility route", () => {
  const profile = createOllamaProviderDefinition("qwen3:latest");
  assert.equal(
    profile.policy.endpointProfile.endpoint,
    "http://127.0.0.1:11434/v1/chat/completions",
  );
  assert.equal(
    profile.policy.endpointProfile.permittedModels[0],
    "qwen3:latest",
  );
  assert.equal(profile.policy.dataPolicy.localOnly, true);
});

test("the stream ceilings admit every reply the completion budget permits", () => {
  const limits = BUILT_IN_FOUNDER_PROVIDERS[0]!.policy.limits;
  // A streamed event carries about one token. An event ceiling below the
  // completion ceiling therefore cuts off replies the completion ceiling
  // expressly allows, which is exactly what happened when one was raised and
  // the other was not: a review died on "Provider stream exceeds approved
  // limits" after twenty minutes of real work.
  assert.ok(
    limits.maxChunks >= limits.maxCompletionTokens,
    `maxChunks ${limits.maxChunks} is below maxCompletionTokens ${limits.maxCompletionTokens}`,
  );
  // The byte ceiling has to admit those events too, envelope and all.
  assert.ok(
    limits.maxBytes >= limits.maxChunks * 100,
    `maxBytes ${limits.maxBytes} cannot carry ${limits.maxChunks} events`,
  );
});

test("scheduled provider dispatch is token-bounded by an approved cost ceiling", () => {
  const deepseek = BUILT_IN_FOUNDER_PROVIDERS[0]!;
  const policy = scheduledProviderPolicy(deepseek, 25);
  assert.ok(
    policy.limits.maxPromptTokens + policy.limits.maxCompletionTokens <= 12_500,
  );
  assert.ok(policy.limits.maxCompletionTokens <= 4_096);
  assert.ok(estimateScheduledProviderCostUsdCents(deepseek, 12_500) <= 25);
  assert.throws(
    () =>
      scheduledProviderPolicy(
        createGenericProviderDefinition({
          endpoint: "https://gateway.example.test/v1/chat/completions",
          model: "founder-model",
        }),
        25,
      ),
    /pricing ceiling/,
  );
  assert.equal(
    scheduledProviderPolicy(createOllamaProviderDefinition("qwen3"), 0).limits
      .maxPromptTokens,
    128_000,
  );
});

test("the OpenRouter route is built from explicitly selected catalogue models", () => {
  const definition = createOpenRouterProviderDefinition([
    "openai/gpt-5",
    "anthropic/claude-sonnet-5.6",
    "openai/gpt-5",
  ]);

  assert.deepEqual(definition.policy.endpointProfile.permittedModels, [
    "anthropic/claude-sonnet-5.6",
    "openai/gpt-5",
  ]);
  assert.equal(
    definition.policy.endpointProfile.endpoint,
    "https://openrouter.ai/api/v1/chat/completions",
  );
  assert.equal(definition.policy.endpointProfile.trustPolicy, "approved");
  assert.throws(() => createOpenRouterProviderDefinition([]));
  const largeDefinition = createOpenRouterProviderDefinition(
    Array.from({ length: 250 }, (_value, index) => `vendor/model-${index}`),
  );
  assert.equal(
    largeDefinition.policy.endpointProfile.permittedModels.length,
    250,
  );
  assert.throws(() =>
    createOpenRouterProviderDefinition(
      Array.from({ length: 2_001 }, (_value, index) => `vendor/model-${index}`),
    ),
  );
});

test("every keyed provider can actually be given a key", () => {
  // The store screen offers a key for whatever this list contains, so a
  // provider added without a credential path would render a button that
  // configures nothing.
  for (const id of CREDENTIALLED_PROVIDER_IDS) {
    const definition = BUILT_IN_FOUNDER_PROVIDERS.find(
      (provider) => provider.id === id,
    );
    assert.ok(definition, `${id} must be a built-in provider`);
    assert.equal(definition.requiresCredential, true);
    assert.ok(
      definition.policy.endpointProfile.permittedModels.length > 0,
      `${id} must permit at least one model`,
    );
  }
});

test("every approved endpoint is https and carries no credential in its URL", () => {
  for (const provider of BUILT_IN_FOUNDER_PROVIDERS) {
    const url = new URL(provider.policy.endpointProfile.endpoint);
    assert.equal(url.protocol, "https:", provider.id);
    assert.equal(url.search, "", `${provider.id} must not query-string a key`);
    assert.equal(url.username, "", provider.id);
  }
});

test("confidential cloud opt-in admits confidential chat data while keeping restricted data blocked", () => {
  const openai = BUILT_IN_FOUNDER_PROVIDERS.find(
    (provider) => provider.id === "openai",
  )!;
  assert.deepEqual(
    openai.policy.endpointProfile.dataHandling.acceptedClassifications,
    ["internal", "public"],
  );
  const optedIn = withConfidentialCloudOptIn(openai);
  assert.deepEqual(
    optedIn.policy.endpointProfile.dataHandling.acceptedClassifications,
    ["confidential", "internal", "public"],
  );
  assert.deepEqual(optedIn.policy.dataPolicy.allowedClassifications, [
    "confidential",
    "internal",
    "public",
  ]);
  assert.equal(
    resolveFounderProvider([optedIn], "openai", ["confidential"]).id,
    "openai",
  );
  assert.throws(
    () => resolveFounderProvider([optedIn], "openai", ["restricted"]),
    /not eligible/,
  );
});

test("native Anthropic and Google Gemini providers are first-class built-ins with reviewed endpoints and confidential opt-in", () => {
  assert.ok(FOUNDER_PROVIDER_IDS.includes("anthropic"));
  assert.ok(FOUNDER_PROVIDER_IDS.includes("google"));
  assert.ok(CLOUD_FOUNDER_PROVIDER_IDS.includes("anthropic"));
  assert.ok(CLOUD_FOUNDER_PROVIDER_IDS.includes("google"));
  assert.ok(CREDENTIALLED_PROVIDER_IDS.includes("anthropic"));
  assert.ok(CREDENTIALLED_PROVIDER_IDS.includes("google"));
  assert.equal(isFounderProviderId("anthropic"), true);
  assert.equal(isFounderProviderId("google"), true);
  assert.equal(isCloudFounderProviderId("anthropic"), true);
  assert.equal(isCloudFounderProviderId("google"), true);

  const anthropic = BUILT_IN_FOUNDER_PROVIDERS.find(
    (provider) => provider.id === "anthropic",
  );
  assert.ok(anthropic);
  assert.equal(anthropic.displayName, "Anthropic");
  assert.equal(
    anthropic.policy.endpointProfile.endpoint,
    "https://api.anthropic.com/v1/messages",
  );
  assert.deepEqual(anthropic.policy.endpointProfile.permittedModels, [
    "claude-sonnet-5-6",
    "claude-opus-5-6",
    "claude-haiku-5-5",
  ]);
  assert.match(providerGuidanceFor("anthropic").recommendedFor, /Claude/u);

  const google = BUILT_IN_FOUNDER_PROVIDERS.find(
    (provider) => provider.id === "google",
  );
  assert.ok(google);
  assert.equal(google.displayName, "Google Gemini");
  assert.equal(
    google.policy.endpointProfile.endpoint,
    "https://generativelanguage.googleapis.com/v1beta/models",
  );
  assert.deepEqual(google.policy.endpointProfile.permittedModels, [
    "gemini-3.8-flash",
    "gemini-4-neon",
    "gemini-3.5-flash-lite",
  ]);
  const openai = BUILT_IN_FOUNDER_PROVIDERS.find(
    (provider) => provider.id === "openai",
  );
  assert.equal(
    openai?.policy.endpointProfile.permittedModels[0],
    "gpt-6.2-sol",
  );
  assert.match(providerGuidanceFor("google").recommendedFor, /Gemini/u);

  for (const definition of [anthropic, google]) {
    assert.throws(
      () =>
        resolveFounderProvider([definition], definition.id, ["confidential"]),
      /not eligible/,
    );
    const optedIn = withConfidentialCloudOptIn(definition);
    assert.equal(
      resolveFounderProvider([optedIn], definition.id, ["confidential"]).id,
      definition.id,
    );
    assert.throws(
      () => resolveFounderProvider([optedIn], definition.id, ["restricted"]),
      /not eligible/,
    );
  }
});

test("allmodels built-in provider exposes abliterated models as manual-only and is excluded from Auto", () => {
  assert.ok(FOUNDER_PROVIDER_IDS.includes("allmodels"));
  assert.ok(CLOUD_FOUNDER_PROVIDER_IDS.includes("allmodels"));
  assert.ok(CREDENTIALLED_PROVIDER_IDS.includes("allmodels"));
  assert.equal(isFounderProviderId("allmodels"), true);
  assert.equal(isCloudFounderProviderId("allmodels"), true);

  const allmodels = BUILT_IN_FOUNDER_PROVIDERS.find(
    (provider) => provider.id === "allmodels",
  );
  assert.ok(allmodels);
  assert.equal(allmodels.displayName, "AllModels");
  assert.equal(allmodels.manualOnly, true);
  assert.equal(
    allmodels.policy.endpointProfile.endpoint,
    "https://api.allmodels.io/oai/chat/completions",
  );
  assert.deepEqual(allmodels.policy.endpointProfile.permittedModels, [
    "deepseek/deepseek-v4.1-flash-abliterated",
    "z-ai/glm-5.3-abliterated",
    "z-ai/glm-5.3-flash-abliterated",
    "moonshotai/kimi-k3.1-pro-abliterated",
    "qwen/qwen3.8-27b-abliterated",
  ]);
  assert.match(providerGuidanceFor("allmodels").recommendedFor, /Manual/iu);

  assert.equal(
    resolveFounderProvider([allmodels], "allmodels", ["internal"]).id,
    "allmodels",
  );
  assert.throws(
    () => resolveFounderProvider([allmodels], "auto", ["internal"]),
    /No approved provider route is configured/u,
  );
});

test("mistral built-in provider exposes Mistral Large, Small and Codestral over Mistral's API", () => {
  assert.ok(FOUNDER_PROVIDER_IDS.includes("mistral"));
  assert.ok(CLOUD_FOUNDER_PROVIDER_IDS.includes("mistral"));
  assert.ok(CREDENTIALLED_PROVIDER_IDS.includes("mistral"));
  assert.equal(isFounderProviderId("mistral"), true);
  assert.equal(isCloudFounderProviderId("mistral"), true);

  const mistral = BUILT_IN_FOUNDER_PROVIDERS.find(
    (provider) => provider.id === "mistral",
  );
  assert.ok(mistral);
  assert.equal(mistral.displayName, "Mistral AI");
  assert.notEqual(mistral.manualOnly, true);
  assert.equal(
    mistral.policy.endpointProfile.endpoint,
    "https://api.mistral.ai/v1/chat/completions",
  );
  assert.deepEqual(mistral.policy.endpointProfile.permittedModels, [
    "mistral-5-flash",
    "mistral-5-nano",
    "mistral-large-latest",
    "mistral-small-latest",
    "codestral-latest",
  ]);
  assert.match(providerGuidanceFor("mistral").recommendedFor, /Mistral/iu);
  assert.equal(
    resolveFounderProvider([mistral], "mistral", ["internal"]).id,
    "mistral",
  );
  assert.equal(
    resolveFounderProvider([mistral], "auto", ["internal"]).id,
    "mistral",
  );
});
