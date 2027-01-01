import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import {
  createModelRequestSpendGuard,
  ModelRequestBudgetExceededError,
  UnknownModelPricingError,
} from "@teyrin/task-runtime";

import { codingEngineDescriptor } from "../src/main/coding-engine.js";
import {
  defaultExternalEngineAccounting,
  isSubscriptionBackedCliProvider,
  mayRunWhileAway,
  resolveExternalEngineAccounting,
  resolveExternalEngineMaxExposure,
  SUBSCRIPTION_CLI_PROVIDER_IDS,
} from "../src/main/external-engine-accounting.js";
import {
  FounderDesktopRuntime,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import {
  rtActiveCooldownKeys,
  rtAvailableModels,
  rtClearProviderCooldown,
  rtConfiguredChatModelCapability,
  rtHasBoundedCapability,
  rtOrderedAutoCandidates,
  rtPriceFor,
  rtRecordRouteFailure,
  rtResolveProvider,
  rtSupportsVisionFor,
} from "../src/main/founder-runtime-routing.js";
import {
  rtCatalogueStore,
  rtRefreshDirectProviderModelsIfStale,
  rtWriteProviderCredential,
} from "../src/main/founder-runtime-providers.js";
import { ModelCatalogueStore } from "../src/main/model-catalogue-store.js";
import { ModelScorecardStoreV1 } from "../src/main/model-scorecard.js";
import {
  createLocalCliProviderDefinition,
  estimateRuntimeScheduledCostUsdCents,
  localCliModelsFor,
  runtimeScheduledProviderPolicy,
} from "../src/main/local-cli-providers.js";
import {
  createGenericProviderDefinition,
  createOpenRouterProviderDefinition,
  createOllamaProviderDefinition,
} from "../src/main/provider-profiles.js";
import {
  CATALOGUE_CHECK_MS,
  PROVIDER_MODELS_REFRESH_MS,
} from "../src/main/founder-runtime-types.js";
import {
  RollingSpendCapExceededError,
  UsageLog,
  type UsageLogStateV1,
} from "../src/main/usage-log.js";

const TEST_SESSION: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-06T06:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_accounting",
  expiresAt: "2099-12-06T06:00:00.000Z",
  processInstanceId: "process_accounting",
  scope: {
    tenantId: "tenant_accounting",
    userId: "user_accounting",
    workspaceId: "ws_accounting",
  },
  sessionId: "session_accounting",
  transport: "electron-ipc",
};

const TEST_ENCRYPTION: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

test("resolveExternalEngineAccounting distinguishes local_free, subscription_unmetered, unknown_metered, and reported_metered", () => {
  // 1. local_free
  for (const localProvider of ["ollama", "mlx", "lmstudio"]) {
    const report = resolveExternalEngineAccounting(localProvider, "qwen3:8b");
    assert.equal(report.billingModel, "local_free");
    assert.equal(report.knownFree, true);
    assert.equal(report.actualSpendUsd, 0);
  }
  const explicitLocal = resolveExternalEngineAccounting(
    "custom-local",
    "llama3",
    { isLocal: true },
  );
  assert.equal(explicitLocal.billingModel, "local_free");
  assert.equal(explicitLocal.knownFree, true);
  assert.equal(explicitLocal.actualSpendUsd, 0);

  // 2. subscription_unmetered (opencode-cli strictly excluded)
  assert.equal(isSubscriptionBackedCliProvider("opencode-cli"), false);
  for (const subId of SUBSCRIPTION_CLI_PROVIDER_IDS) {
    assert.equal(isSubscriptionBackedCliProvider(subId), true);
    const report = resolveExternalEngineAccounting(subId, `${subId}-default`);
    assert.equal(report.billingModel, "subscription_unmetered");
    assert.equal(report.knownFree, true);
    assert.equal(report.actualSpendUsd, 0);
  }

  // 3. unknown_metered (opencode-cli default — NEVER knownFree or $0)
  const opencodeDefault = resolveExternalEngineAccounting(
    "opencode-cli",
    "opencode-cli-default",
  );
  assert.equal(opencodeDefault.billingModel, "unknown_metered");
  assert.equal(opencodeDefault.knownFree, false);
  assert.equal(opencodeDefault.actualSpendUsd, undefined);
  assert.match(opencodeDefault.costUnknownReason ?? "", /OpenCode/u);

  // 4. reported_metered (verifiable actualSpendUsd or reviewed pricing + usage)
  const opencodeReported = resolveExternalEngineAccounting(
    "opencode-cli",
    "opencode-cli-default",
    {
      actualSpendUsd: 0.145,
      upstreamProviderId: "anthropic",
      upstreamModelId: "claude-sonnet-4",
    },
  );
  assert.equal(opencodeReported.billingModel, "reported_metered");
  assert.equal(opencodeReported.knownFree, false);
  assert.equal(opencodeReported.actualSpendUsd, 0.145);
  assert.equal(opencodeReported.upstreamProviderId, "anthropic");
  assert.equal(opencodeReported.upstreamModelId, "claude-sonnet-4");

  const pricedUsage = resolveExternalEngineAccounting(
    "opencode-cli",
    "opencode-cli-default",
    {
      upstreamProviderId: "openai",
      upstreamModelId: "gpt-5.2",
      knownPrice: {
        promptPerMillionTokens: 2,
        completionPerMillionTokens: 8,
      },
      promptTokens: 50_000,
      completionTokens: 10_000,
    },
  );
  assert.equal(pricedUsage.billingModel, "reported_metered");
  assert.equal(pricedUsage.knownFree, false);
  assert.equal(pricedUsage.actualSpendUsd, 0.18);
});

test("resolveExternalEngineMaxExposure enforces provider max-request-exposure bounds and fail-closed opencode-cli default", () => {
  // Known-free runtimes return reservationUsd: null and exposure 0.
  const local = resolveExternalEngineMaxExposure("ollama", "qwen3:8b", {
    maxTotalTokens: 16_000,
  });
  assert.equal(local.billingModel, "local_free");
  assert.equal(local.knownFree, true);
  assert.equal(local.maxRequestExposureUsd, 0);
  assert.equal(local.reservationUsd, null);

  const sub = resolveExternalEngineMaxExposure("claude-cli", "sonnet", {
    maxTotalTokens: 16_000,
  });
  assert.equal(sub.billingModel, "subscription_unmetered");
  assert.equal(sub.knownFree, true);
  assert.equal(sub.maxRequestExposureUsd, 0);
  assert.equal(sub.reservationUsd, null);

  // Known-priced provider computes exact bounded max request exposure.
  const metered = resolveExternalEngineMaxExposure("openai", "gpt-5.2", {
    knownPrice: {
      promptPerMillionTokens: 2.5,
      completionPerMillionTokens: 10,
    },
    maxPromptTokens: 100_000,
    maxCompletionTokens: 20_000,
  });
  assert.equal(metered.billingModel, "reported_metered");
  assert.equal(metered.knownFree, false);
  assert.equal(metered.maxRequestExposureUsd, 0.45);
  assert.equal(metered.reservationUsd, 0.45);

  // Scheduled pricing ceiling bounds generic/non-catalogued metered providers.
  const ceilingBounded = resolveExternalEngineMaxExposure(
    "generic",
    "custom-model",
    {
      scheduledPricingCeilingUsdCentsPerMillionTokens: 500, // $5 / 1M
      maxTotalTokens: 20_000,
    },
  );
  assert.equal(ceilingBounded.billingModel, "reported_metered");
  assert.equal(ceilingBounded.knownFree, false);
  assert.equal(ceilingBounded.maxRequestExposureUsd, 0.1);
  assert.equal(ceilingBounded.reservationUsd, 0.1);

  // opencode-cli defaults to unbounded unknown_metered (reservationUsd: undefined).
  const opencode = resolveExternalEngineMaxExposure(
    "opencode-cli",
    "opencode-cli-default",
    {
      scheduledPricingCeilingUsdCentsPerMillionTokens: null,
      maxTotalTokens: 16_000,
    },
  );
  assert.equal(opencode.billingModel, "unknown_metered");
  assert.equal(opencode.knownFree, false);
  assert.equal(opencode.maxRequestExposureUsd, undefined);
  assert.equal(opencode.reservationUsd, undefined);
  assert.match(opencode.reason ?? "", /unknown-price authorisation/iu);
});

test("opencode-cli provider definition, coding engine descriptor, scheduled policy, and capability pricing never fake $0", () => {
  const opencode = createLocalCliProviderDefinition("opencode-cli");
  assert.equal(opencode.manualOnly, true);
  assert.equal(opencode.scheduledPricingCeilingUsdCentsPerMillionTokens, null);
  assert.equal(opencode.accounting?.defaultBillingModel, "unknown_metered");
  assert.equal(opencode.accounting?.defaultKnownFree, false);
  assert.equal(opencode.accounting?.requiresUnknownPriceAuthByDefault, true);
  assert.equal(opencode.accounting?.manualOnlyByDefault, true);

  // CodingEngineDescriptorV1 carries additive accounting metadata.
  const opencodeEngine = codingEngineDescriptor("opencode");
  assert.deepEqual(
    opencodeEngine.accounting,
    defaultExternalEngineAccounting("opencode-cli"),
  );
  const claudeEngine = codingEngineDescriptor("claude-cli");
  assert.equal(
    claudeEngine.accounting?.defaultBillingModel,
    "subscription_unmetered",
  );
  assert.equal(claudeEngine.accounting?.defaultKnownFree, true);
  assert.equal(codingEngineDescriptor("native").accounting, undefined);

  // Scheduled policy & cost estimation fail closed with provider-neutral message.
  assert.throws(
    () => runtimeScheduledProviderPolicy(opencode, 50),
    /OpenCode \(Local CLI\) requires an approved pricing ceiling before scheduled use\./u,
  );
  assert.throws(
    () => estimateRuntimeScheduledCostUsdCents(opencode, 1_000),
    /pricing is unavailable/iu,
  );

  // Subscription CLIs still pass scheduled policy helpers as unmetered $0.
  const claude = createLocalCliProviderDefinition("claude-cli");
  assert.equal(claude.manualOnly, undefined);
  assert.equal(claude.scheduledPricingCeilingUsdCentsPerMillionTokens, 0);
  assert.equal(runtimeScheduledProviderPolicy(claude, 50), claude.policy);
  assert.equal(estimateRuntimeScheduledCostUsdCents(claude, 10_000), 0);

  // Discovered models for opencode-cli are NOT falsely marked isSubscription.
  const models = localCliModelsFor("opencode-cli", "custom-opencode-model", [
    { id: "anthropic/claude-sonnet-4", label: "Claude Sonnet 4" },
  ]);
  assert.ok(models.some((m) => m.id === "anthropic/claude-sonnet-4"));

  // rtConfiguredChatModelCapability NEVER reports $0 when ceiling is null.
  const fakeCtx = {} as Parameters<typeof rtConfiguredChatModelCapability>[0];
  const cloudDataPolicy = {
    local: false,
    maximumClassification: "internal" as const,
    residencies: ["global"],
    zeroRetention: false,
  };
  const opencodeCap = rtConfiguredChatModelCapability(
    fakeCtx,
    opencode,
    "opencode-cli-default",
    cloudDataPolicy,
    undefined,
  );
  assert.equal(
    opencodeCap.pricing,
    undefined,
    "opencode-cli capability pricing must stay unknown, never fake $0",
  );

  const genericUnpriced = createGenericProviderDefinition({
    endpoint: "https://gateway.example.test/v1/chat/completions",
    model: "unpriced-model",
  });
  const genericCap = rtConfiguredChatModelCapability(
    fakeCtx,
    genericUnpriced,
    "unpriced-model",
    cloudDataPolicy,
    undefined,
  );
  assert.equal(
    genericCap.pricing,
    undefined,
    "an unpriced generic endpoint must not invent a price",
  );

  // Known-free local Ollama & subscription CLI capabilities remain $0.
  const ollama = createOllamaProviderDefinition("qwen3:8b");
  const ollamaCap = rtConfiguredChatModelCapability(
    fakeCtx,
    ollama,
    "qwen3:8b",
    {
      local: true,
      maximumClassification: "restricted",
      residencies: ["local"],
      zeroRetention: true,
    },
    undefined,
  );
  assert.equal(ollamaCap.pricing?.promptPerMillionTokens, 0);
  assert.equal(ollamaCap.pricing?.completionPerMillionTokens, 0);

  const claudeCap = rtConfiguredChatModelCapability(
    fakeCtx,
    claude,
    "sonnet",
    cloudDataPolicy,
    undefined,
  );
  assert.equal(claudeCap.pricing?.promptPerMillionTokens, 0);
  assert.equal(claudeCap.pricing?.completionPerMillionTokens, 0);
});

test("ModelRequestSpendGuard fails closed on opencode-cli unless explicitly authorised, settles unknown spend at reservation (never $0), and enforces atomic concurrent reservations", () => {
  const exposure = resolveExternalEngineMaxExposure(
    "opencode-cli",
    "opencode-cli-default",
    { maxTotalTokens: 16_000 },
  );
  assert.equal(exposure.knownFree, false);
  assert.equal(exposure.reservationUsd, undefined);

  // 1. Fail-closed by default when allowUnknownPricing is false and allowlist is empty.
  const defaultGuard = createModelRequestSpendGuard({
    stageLimitUsd: 2,
    allowUnknownPricing: false,
    allowUnknownPricedProviders: [],
  });
  assert.throws(
    () =>
      defaultGuard.reserve({
        label: "opencode-cli/opencode-cli-default request",
        providerId: "opencode-cli",
        knownFree: exposure.knownFree,
      }),
    UnknownModelPricingError,
  );
  assert.equal(defaultGuard.reservedUsd, 0);
  assert.equal(defaultGuard.spentUsd, 0);

  // 2. Authorising another provider does NOT authorise opencode-cli.
  const otherProviderGuard = createModelRequestSpendGuard({
    stageLimitUsd: 2,
    allowUnknownPricing: false,
    allowUnknownPricedProviders: ["openrouter"],
  });
  assert.throws(
    () =>
      otherProviderGuard.reserve({
        label: "opencode-cli/opencode-cli-default request",
        providerId: "opencode-cli",
        knownFree: exposure.knownFree,
      }),
    UnknownModelPricingError,
  );

  // 3. Explicitly authorising opencode-cli reserves the full remaining stage
  //    budget atomically, blocks concurrent over-allocation, and settles
  //    unknown actual spend at the reservation (NEVER refunded to $0).
  const authorisedGuard = createModelRequestSpendGuard({
    stageLimitUsd: 2,
    allowUnknownPricing: false,
    allowUnknownPricedProviders: ["opencode-cli"],
  });
  const firstReservation = authorisedGuard.reserve({
    label: "opencode-cli/opencode-cli-default request 1",
    providerId: "opencode-cli",
    knownFree: exposure.knownFree,
  });
  assert.equal(firstReservation.reservedUsd, 2);
  assert.equal(authorisedGuard.remainingSpendUsd, 0);

  // Concurrent second reservation fails atomically while full budget is held.
  assert.throws(
    () =>
      authorisedGuard.reserve({
        label: "opencode-cli/opencode-cli-default request 2",
        providerId: "opencode-cli",
        knownFree: exposure.knownFree,
      }),
    ModelRequestBudgetExceededError,
  );

  // Settlement with absent actualSpendUsd (unknown_metered) charges the full
  // reservation rather than refunding to $0.
  const unknownReport = resolveExternalEngineAccounting(
    "opencode-cli",
    "opencode-cli-default",
  );
  assert.equal(unknownReport.actualSpendUsd, undefined);
  authorisedGuard.settle(
    firstReservation.intentId,
    unknownReport.actualSpendUsd,
  );
  assert.equal(authorisedGuard.reservedUsd, 0);
  assert.equal(authorisedGuard.spentUsd, 2);
  assert.equal(authorisedGuard.remainingSpendUsd, 0);

  // 4. When OpenCode later reports verifiable actualSpendUsd (reported_metered),
  //    settlement charges exact reported spend and returns unused budget.
  const reportedGuard = createModelRequestSpendGuard({
    stageLimitUsd: 2,
    allowUnknownPricing: false,
    allowUnknownPricedProviders: ["opencode-cli"],
  });
  const r1 = reportedGuard.reserve({
    label: "opencode-cli/reported request",
    providerId: "opencode-cli",
    knownFree: false,
  });
  const reported = resolveExternalEngineAccounting(
    "opencode-cli",
    "opencode-cli-default",
    { actualSpendUsd: 0.35, upstreamProviderId: "anthropic" },
  );
  assert.equal(reported.billingModel, "reported_metered");
  reportedGuard.settle(r1.intentId, reported.actualSpendUsd);
  assert.equal(reportedGuard.spentUsd, 0.35);
  assert.equal(reportedGuard.remainingSpendUsd, 1.65);

  // 5. Atomic concurrent reservations for bounded metered requests cannot
  //    exceed stageLimitUsd.
  const concurrentGuard = createModelRequestSpendGuard({
    stageLimitUsd: 1,
    allowUnknownPricing: false,
  });
  const bound = resolveExternalEngineMaxExposure("openai", "gpt-5.2", {
    knownPrice: {
      promptPerMillionTokens: 6,
      completionPerMillionTokens: 6,
    },
    maxPromptTokens: 50_000,
    maxCompletionTokens: 50_000,
  });
  assert.equal(bound.maxRequestExposureUsd, 0.6);
  const c1 = concurrentGuard.reserve({
    label: "openai/gpt-5.2 worker-1",
    providerId: "openai",
    estimatedSpendUsd: bound.reservationUsd,
    knownFree: bound.knownFree,
  });
  assert.equal(c1.reservedUsd, 0.6);
  assert.throws(
    () =>
      concurrentGuard.reserve({
        label: "openai/gpt-5.2 worker-2",
        providerId: "openai",
        estimatedSpendUsd: bound.reservationUsd,
        knownFree: bound.knownFree,
      }),
    ModelRequestBudgetExceededError,
  );
  concurrentGuard.settle(c1.intentId, 0.2);
  const c2 = concurrentGuard.reserve({
    label: "openai/gpt-5.2 worker-2 retry",
    providerId: "openai",
    estimatedSpendUsd: bound.reservationUsd,
    knownFree: bound.knownFree,
  });
  assert.equal(c2.reservedUsd, 0.6);
  assert.equal(concurrentGuard.remainingSpendUsd, 0.2);
});

test("rtAvailableModels, rtPriceFor, and FounderDesktopRuntime never tag opencode-cli as subscription or $0", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-opencode-accounting-"));
  const runtime = await FounderDesktopRuntime.create(
    dir,
    TEST_SESSION,
    undefined,
    1,
    undefined,
    {
      detectLocalClis: async () => [
        {
          authStatus: "authenticated",
          command: "claude",
          displayName: "Claude (Claude Code CLI)",
          id: "claude-cli",
          installHint: "npm i -g @anthropic-ai/claude-code",
          installed: true,
          loginHint: "Run claude",
          version: "2.1.0",
        },
        {
          authStatus: "authenticated",
          command: "opencode",
          displayName: "OpenCode (Local CLI)",
          id: "opencode-cli",
          installHint: "brew install anomalyco/tap/opencode",
          installed: true,
          loginHint: "Run opencode",
          version: "1.0.0",
        },
      ],
      discoverOllamaModels: async () => [],
      encryption: TEST_ENCRYPTION,
    },
  );
  try {
    const routeTableState = await runtime.getRouteTableState();
    assert.ok(
      routeTableState.models.some((entry) => entry.providerId === "claude-cli"),
    );

    const claudeDef = createLocalCliProviderDefinition("claude-cli");
    const opencodeDef = createLocalCliProviderDefinition("opencode-cli");
    const fakeCtx = {
      state: {
        modelCatalogue: {
          view: async () => undefined,
        },
      },
    } as unknown as Parameters<typeof rtAvailableModels>[0];
    const models = await rtAvailableModels(fakeCtx, [claudeDef, opencodeDef]);

    const claudeModel = models.find(
      (entry) => entry.providerId === "claude-cli",
    );
    assert.ok(claudeModel);
    assert.equal(claudeModel.isSubscription, true);
    assert.equal(claudeModel.promptPerMillionTokens, 0);
    assert.equal(claudeModel.completionPerMillionTokens, 0);

    const opencodeModel = models.find(
      (entry) => entry.providerId === "opencode-cli",
    );
    assert.ok(opencodeModel);
    assert.equal(opencodeModel.isSubscription, undefined);
    assert.equal(opencodeModel.promptPerMillionTokens, undefined);
    assert.equal(opencodeModel.completionPerMillionTokens, undefined);

    const claudePrice = await rtPriceFor(
      fakeCtx,
      claudeDef,
      "claude-cli-default",
    );
    assert.deepEqual(claudePrice, {
      completionPerMillionTokens: 0,
      promptPerMillionTokens: 0,
    });
    const opencodePrice = await rtPriceFor(
      fakeCtx,
      opencodeDef,
      "opencode-cli-default",
    );
    assert.equal(opencodePrice, undefined);
  } finally {
    runtime.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("A1-06: rtPriceFor never falls back to another provider's reviewed price for custom/generic endpoints", async () => {
  const genericWithReviewedModelName = createGenericProviderDefinition({
    endpoint: "https://custom.example.invalid/v1/chat/completions",
    model: "claude-sonnet-4-5",
  });
  const fakeCtx = {
    state: {
      modelCatalogue: {
        view: async () => undefined,
      },
    },
  } as unknown as Parameters<typeof rtPriceFor>[0];

  assert.equal(
    await rtPriceFor(
      fakeCtx,
      genericWithReviewedModelName,
      "claude-sonnet-4-5",
    ),
    undefined,
  );
  assert.equal(
    await rtPriceFor(fakeCtx, genericWithReviewedModelName, "gpt-4o"),
    undefined,
  );
});

test("A1-02: stale OpenRouter metadata fails closed in routing/pricing/vision while manual chat warns and uses unknown price", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-stale-openrouter-"));
  let currentNowMs = Date.parse("2026-12-06T10:00:00.000Z");
  const openRouterKey = ["sk", "or", "stale", "test", "key", "123456"].join(
    "-",
  );

  const catalogueFetch: NonNullable<
    Parameters<typeof FounderDesktopRuntime.create>[5]
  >["modelCatalogueFetch"] = async (url) => {
    if (String(url).includes("openrouter.ai/api/v1/models")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              architecture: { input_modalities: ["text", "image"] },
              context_length: 200_000,
              id: "anthropic/claude-sonnet-4.5",
              name: "Claude Sonnet 4.5",
              pricing: { completion: "0.000015", prompt: "0.000003" },
              supported_parameters: ["tools", "structured_outputs"],
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ data: [] }), {
      headers: { "content-type": "application/json" },
    });
  };

  const db = new LocalStateStore({
    databasePath: join(dir, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "test-key" }),
    },
    profileId: "stale-test",
  });
  const founderState = new FounderStateRepository(db, TEST_SESSION.scope);
  const catalogueStore = new ModelCatalogueStore({
    directory: dir,
    encryption: {
      available: () => true,
      decrypt: (buf) => buf.toString("utf8"),
      encrypt: (text) => Buffer.from(text, "utf8"),
    },
    fetchImplementation: catalogueFetch,
    now: () => new Date(currentNowMs),
  });
  const ctx = {
    runtime: {
      getAutoRoutingMode: () => "balanced" as const,
    },
    state: {
      activeCooldownKeys: new Set<string>(),
      founderState,
      modelCatalogue: catalogueStore,
      modelScorecard: new ModelScorecardStoreV1(
        founderState,
        () => new Date(currentNowMs),
      ),
      nativeCliSessionPool: { listActiveSessions: () => [] },
      nativeCliSessionsEnabled: false,
      nativeSessionProtocolFor: () => undefined,
      now: () => currentNowMs,
      routeCooldowns: new Map<string, number>(),
      secureDirectory: dir,
    },
  } as unknown as Parameters<typeof rtPriceFor>[0];

  const runtime = await FounderDesktopRuntime.create(
    dir,
    TEST_SESSION,
    undefined,
    1,
    undefined,
    {
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: TEST_ENCRYPTION,
      modelCatalogueFetch: catalogueFetch,
      now: () => currentNowMs,
    },
  );

  try {
    await catalogueStore.refresh(openRouterKey);
    await catalogueStore.setSelection(
      ["anthropic/claude-sonnet-4.5"],
      "anthropic/claude-sonnet-4.5",
    );

    const openRouterDef = createOpenRouterProviderDefinition([
      "anthropic/claude-sonnet-4.5",
    ]);

    // While fresh (TTL is 6h), pricing, vision, and bounded capability succeed
    assert.deepEqual(
      await rtPriceFor(ctx, openRouterDef, "anthropic/claude-sonnet-4.5"),
      { completionPerMillionTokens: 15, promptPerMillionTokens: 3 },
    );
    assert.equal(
      await rtSupportsVisionFor(
        ctx,
        openRouterDef,
        "anthropic/claude-sonnet-4.5",
      ),
      true,
    );
    assert.equal(
      await rtHasBoundedCapability(
        ctx,
        openRouterDef,
        "anthropic/claude-sonnet-4.5",
        {
          dataClassifications: ["internal"],
          effectiveDataClassification: "internal",
          toolCalling: true,
          vision: true,
        },
      ),
      true,
    );

    // Populate runtime catalogue as well and then expire both by advancing clock +7h
    await runtime.configureOpenRouter(openRouterKey);
    await runtime.selectModels({
      defaultModelId: "anthropic/claude-sonnet-4.5",
      modelIds: ["anthropic/claude-sonnet-4.5"],
    });
    currentNowMs += 7 * 60 * 60 * 1_000;

    // view() keeps last-known-good models for Settings display with fresh: false
    const staleView = await rtCatalogueStore(ctx).view();
    assert.equal(staleView.fresh, false);
    assert.equal(staleView.models.length, 1);

    // rtPriceFor, rtSupportsVisionFor, rtAvailableModels, rtHasBoundedCapability fail closed
    assert.equal(
      await rtPriceFor(ctx, openRouterDef, "anthropic/claude-sonnet-4.5"),
      undefined,
    );
    assert.equal(
      await rtSupportsVisionFor(
        ctx,
        openRouterDef,
        "anthropic/claude-sonnet-4.5",
      ),
      false,
    );
    const availableStale = await rtAvailableModels(ctx, [openRouterDef]);
    assert.equal(availableStale[0]?.promptPerMillionTokens, undefined);
    assert.equal(availableStale[0]?.completionPerMillionTokens, undefined);
    assert.equal(availableStale[0]?.supportsImageInput, undefined);
    assert.equal(
      await rtHasBoundedCapability(
        ctx,
        openRouterDef,
        "anthropic/claude-sonnet-4.5",
        {
          dataClassifications: ["internal"],
          effectiveDataClassification: "internal",
          toolCalling: true,
        },
      ),
      false,
    );

    // Auto routing excludes stale OpenRouter candidates
    const autoOrdered = await rtOrderedAutoCandidates(
      ctx,
      "general",
      [openRouterDef],
      [],
    );
    assert.equal(
      autoOrdered.candidates.some((c) => c.providerId === "openrouter"),
      false,
    );

    // Manual interactive chat with the already-selected model still works,
    // treating price as unknown (estimatedCostUsd omitted) and emitting a stale warning.
    const manualDef = await rtResolveProvider(
      ctx,
      "openrouter",
      {
        dataClassifications: ["internal"],
        effectiveDataClassification: "internal",
        toolCalling: true,
      },
      "anthropic/claude-sonnet-4.5",
      [openRouterDef],
    );
    assert.equal(manualDef.id, "openrouter");
    const preflight = await runtime.preflightChat({
      modelId: "anthropic/claude-sonnet-4.5",
      prompt: "Hello there",
      routeId: "openrouter",
    });
    assert.equal(preflight.activeProviderId, "openrouter");
    assert.equal(preflight.estimatedCostUsd, undefined);
    assert.ok(
      preflight.warnings.some((warning) => /outdated/i.test(warning)),
      `Expected stale-metadata warning in ${JSON.stringify(preflight.warnings)}`,
    );
  } finally {
    runtime.close();
    db.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("A1-08: rtRefreshDirectProviderModelsIfStale backs off on endpoint failures instead of hammering every 20 minutes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-discovery-backoff-"));
  let currentNowMs = Date.parse("2026-12-06T12:00:00.000Z");
  let discoveryCalls = 0;
  let shouldFail = true;

  const db = new LocalStateStore({
    databasePath: join(dir, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "test-key" }),
    },
    profileId: "backoff-test",
  });
  const founderState = new FounderStateRepository(db, TEST_SESSION.scope);
  const ctx = {
    state: {
      directProviderModelsRefresh: undefined as Promise<void> | undefined,
      encryption: TEST_ENCRYPTION,
      founderState,
      modelCatalogueFetch: async (url: RequestInfo | URL) => {
        const target =
          typeof url === "string"
            ? url
            : url instanceof URL
              ? url.href
              : url.url;
        if (target.startsWith("https://models.dev/")) {
          return new Response("Not found", { status: 404 });
        }
        discoveryCalls += 1;
        if (shouldFail) {
          return new Response("Service unavailable", { status: 503 });
        }
        return new Response(
          JSON.stringify({ data: [{ id: "deepseek-chat" }] }),
          { headers: { "content-type": "application/json" } },
        );
      },
      now: () => currentNowMs,
      secureDirectory: dir,
    },
  } as unknown as Parameters<typeof rtRefreshDirectProviderModelsIfStale>[0];

  try {
    await rtWriteProviderCredential(
      ctx,
      "deepseek",
      "deepseek-fixture-key-01234567890",
    );

    // First stale tick triggers 1 failing attempt
    await rtRefreshDirectProviderModelsIfStale(ctx);
    assert.equal(discoveryCalls, 1);

    // Simulate 20-minute periodic ticks at +20m and +40m -> must skip due to backoff
    currentNowMs += CATALOGUE_CHECK_MS;
    await rtRefreshDirectProviderModelsIfStale(ctx);
    assert.equal(discoveryCalls, 1);

    currentNowMs += CATALOGUE_CHECK_MS;
    await rtRefreshDirectProviderModelsIfStale(ctx);
    assert.equal(discoveryCalls, 1);

    // Advance past the 60m initial backoff (+65m total) -> retries and succeeds
    shouldFail = false;
    currentNowMs += 25 * 60_000;
    await rtRefreshDirectProviderModelsIfStale(ctx);
    assert.equal(discoveryCalls, 2);

    // Once succeeded, stays fresh for PROVIDER_MODELS_REFRESH_MS (6h)
    currentNowMs += CATALOGUE_CHECK_MS;
    await rtRefreshDirectProviderModelsIfStale(ctx);
    assert.equal(discoveryCalls, 2);

    currentNowMs += PROVIDER_MODELS_REFRESH_MS;
    await rtRefreshDirectProviderModelsIfStale(ctx);
    assert.equal(discoveryCalls, 3);
  } finally {
    db.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("UsageLog records three-tier spendProvenance and never coerces unknown cost to $0", () => {
  let state: UsageLogStateV1 | undefined;
  const now = new Date("2026-12-06T12:00:00");
  const log = new UsageLog(
    { load: () => state, save: (next) => (state = next) },
    () => now,
  );

  log.record({
    completionTokens: 100,
    costUsd: 0.0125,
    model: "openai/gpt-4.1-mini",
    promptTokens: 500,
    provider: "OpenRouter",
    runId: "run_reported",
    spendProvenance: "provider_reported",
  });
  log.record({
    completionTokens: 200,
    costUsd: 0.004,
    model: "deepseek-chat",
    promptTokens: 800,
    provider: "DeepSeek",
    runId: "run_estimated",
    spendProvenance: "token_estimated",
  });
  log.record({
    completionTokens: 150,
    model: "opencode-cli-default",
    promptTokens: 600,
    provider: "OpenCode",
    runId: "run_unknown",
  });

  assert.equal(
    log.forRun("run_reported")?.spendProvenance,
    "provider_reported",
  );
  assert.equal(log.forRun("run_reported")?.costUsd, 0.0125);
  assert.equal(log.forRun("run_estimated")?.spendProvenance, "token_estimated");
  assert.equal(log.forRun("run_estimated")?.costUsd, 0.004);
  assert.equal(log.forRun("run_unknown")?.spendProvenance, "unknown_reserved");
  assert.equal(log.forRun("run_unknown")?.costUsd, undefined);

  const summary = log.summary();
  assert.equal(summary.today.requests, 3);
  assert.equal(summary.today.unpricedRequests, 1);
  assert.ok(Math.abs(summary.today.costUsd - 0.0165) < 1e-9);
});

test("UsageLog.tryReserveRollingSpend enforces daily, 7-day weekly, and 30-day monthly caps plus active in-flight reservations", () => {
  let state: UsageLogStateV1 | undefined;
  let current = new Date("2026-12-10T10:00:00");
  const log = new UsageLog(
    { load: () => state, save: (next) => (state = next) },
    () => current,
  );

  // Day -10: $3.00 (inside 30-day monthly window, outside 7-day weekly window)
  current = new Date("2026-11-30T10:00:00");
  log.record({
    completionTokens: 100,
    costUsd: 3,
    model: "deepseek-chat",
    promptTokens: 100,
    provider: "DeepSeek",
    runId: "old_month_run",
    spendProvenance: "token_estimated",
  });

  // Day -3: $1.50 (inside both 7-day weekly and 30-day monthly windows)
  current = new Date("2026-12-07T10:00:00");
  log.record({
    completionTokens: 100,
    costUsd: 1.5,
    model: "deepseek-chat",
    promptTokens: 100,
    provider: "DeepSeek",
    runId: "week_run",
    spendProvenance: "token_estimated",
  });

  // Today: $0.40
  current = new Date("2026-12-10T10:00:00");
  log.record({
    completionTokens: 100,
    costUsd: 0.4,
    model: "deepseek-chat",
    promptTokens: 100,
    provider: "DeepSeek",
    runId: "today_run",
    spendProvenance: "token_estimated",
  });

  // Tightest cap here is daily $0.75 (today=$0.40 -> $0.35 headroom).
  const caps = {
    dailyUsdCents: 75,
    weeklyUsdCents: 250,
    monthlyUsdCents: 600,
  };

  // Concurrent reservation 1 reserves $0.25 -> $0.10 remaining today.
  const r1 = log.tryReserveRollingSpend({
    caps,
    estimatedSpendUsd: 0.25,
    reservationId: "req-1",
  });
  assert.equal(r1.ok, true);
  assert.equal(log.inFlightReservedUsd(), 0.25);

  // Concurrent reservation 2 asking for $0.15 would exceed daily $0.75 ($0.40 + $0.25 + $0.15 = $0.80).
  const r2 = log.tryReserveRollingSpend({
    caps,
    estimatedSpendUsd: 0.15,
    reservationId: "req-2",
  });
  assert.equal(r2.ok, false);
  if (!r2.ok) {
    assert.equal(r2.period, "daily");
    assert.match(r2.reason, /Daily enforced Teyrin spend limit/i);
    const err = new RollingSpendCapExceededError(r2);
    assert.equal(err.period, "daily");
  }

  // Known-free $0 local/subscription models remain permitted even at/over cap.
  const free = log.tryReserveRollingSpend({
    caps,
    isKnownFree: true,
    reservationId: "req-local",
  });
  assert.equal(free.ok, true);

  // Same reservationId updates atomically without self-blocking.
  const r1Updated = log.tryReserveRollingSpend({
    caps,
    estimatedSpendUsd: 0.3,
    reservationId: "req-1",
  });
  assert.equal(r1Updated.ok, true);
  assert.equal(log.inFlightReservedUsd(), 0.3);

  // Release req-1 and verify weekly (7-day) cap triggers when daily cap is null.
  if (r1Updated.ok) r1Updated.release();
  assert.equal(log.inFlightReservedUsd(), 0);

  const weeklyTriggered = log.tryReserveRollingSpend({
    caps: { dailyUsdCents: null, weeklyUsdCents: 250, monthlyUsdCents: 600 },
    estimatedSpendUsd: 0.7, // week already has $1.50 + $0.40 = $1.90 -> +$0.70 = $2.60 > $2.50
    reservationId: "req-weekly",
  });
  assert.equal(weeklyTriggered.ok, false);
  if (!weeklyTriggered.ok) {
    assert.equal(weeklyTriggered.period, "weekly");
    assert.match(weeklyTriggered.reason, /Weekly \(7-day\)/i);
  }

  // Monthly (30-day) cap triggers when daily & weekly are null ($4.90 spent vs $5.00 cap).
  const monthlyTriggered = log.tryReserveRollingSpend({
    caps: { dailyUsdCents: null, weeklyUsdCents: null, monthlyUsdCents: 500 },
    estimatedSpendUsd: 0.2,
    reservationId: "req-monthly",
  });
  assert.equal(monthlyTriggered.ok, false);
  if (!monthlyTriggered.ok) {
    assert.equal(monthlyTriggered.period, "monthly");
    assert.match(monthlyTriggered.reason, /Monthly \(30-day\)/i);
  }
});

test("Priority 2: newly discovered OpenRouter model enters available models and auto routing immediately without manual opt-in, while respecting exclusions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-universal-or-"));
  const currentNowMs = Date.parse("2026-12-06T12:00:00.000Z");
  const openRouterKey = ["sk", "or", "univ", "test", "key", "123456"].join("-");
  let includeNewModel = false;

  const catalogueFetch: NonNullable<
    Parameters<typeof FounderDesktopRuntime.create>[5]
  >["modelCatalogueFetch"] = async (url) => {
    if (String(url).includes("openrouter.ai/api/v1/models")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              architecture: { input_modalities: ["text", "image"] },
              context_length: 200_000,
              id: "anthropic/claude-sonnet-4.5",
              name: "Claude Sonnet 4.5",
              pricing: { completion: "0.000015", prompt: "0.000003" },
              supported_parameters: ["tools", "structured_outputs"],
            },
            ...(includeNewModel
              ? [
                  {
                    architecture: { input_modalities: ["text", "image"] },
                    context_length: 256_000,
                    id: "deepseek/deepseek-v5-coder",
                    name: "DeepSeek V5 Coder",
                    pricing: { completion: "0.0000008", prompt: "0.0000002" },
                    supported_parameters: ["tools", "structured_outputs"],
                  },
                ]
              : []),
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ data: [] }), {
      headers: { "content-type": "application/json" },
    });
  };

  const db = new LocalStateStore({
    databasePath: join(dir, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "test-key" }),
    },
    profileId: "universal-test",
  });
  const founderState = new FounderStateRepository(db, TEST_SESSION.scope);
  const catalogueStore = new ModelCatalogueStore({
    directory: dir,
    encryption: {
      available: () => true,
      decrypt: (buf) => buf.toString("utf8"),
      encrypt: (text) => Buffer.from(text, "utf8"),
    },
    fetchImplementation: catalogueFetch,
    now: () => new Date(currentNowMs),
  });
  const ctx = {
    runtime: {
      getAutoRoutingMode: () => "balanced" as const,
    },
    state: {
      activeCooldownKeys: new Set<string>(),
      founderState,
      modelCatalogue: catalogueStore,
      modelScorecard: new ModelScorecardStoreV1(
        founderState,
        () => new Date(currentNowMs),
      ),
      nativeCliSessionPool: { listActiveSessions: () => [] },
      nativeCliSessionsEnabled: false,
      nativeSessionProtocolFor: () => undefined,
      now: () => currentNowMs,
      routeCooldowns: new Map<string, number>(),
      secureDirectory: dir,
    },
  } as unknown as Parameters<typeof rtAvailableModels>[0];

  try {
    await catalogueStore.refresh(openRouterKey);
    // Refresh again when provider releases a brand-new model — zero selectModels call needed.
    includeNewModel = true;
    await catalogueStore.refresh(openRouterKey);

    const openRouterDef = createOpenRouterProviderDefinition(
      await catalogueStore.permittedModelIds(),
    );
    const available = await rtAvailableModels(ctx, [openRouterDef]);
    assert.equal(
      available.some((entry) => entry.model === "deepseek/deepseek-v5-coder"),
      true,
    );

    const autoOrdered = await rtOrderedAutoCandidates(
      ctx,
      "coding",
      [openRouterDef],
      [],
    );
    assert.equal(
      autoOrdered.candidates.some(
        (candidate) => candidate.model === "deepseek/deepseek-v5-coder",
      ),
      true,
    );

    // Owner manual exclusion immediately removes it from availability and auto eligibility.
    await catalogueStore.setExcludedModels(["deepseek/deepseek-v5-coder"]);
    const filteredDef = createOpenRouterProviderDefinition(
      await catalogueStore.permittedModelIds(),
    );
    const availableAfterExclude = await rtAvailableModels(ctx, [filteredDef]);
    assert.equal(
      availableAfterExclude.some(
        (entry) => entry.model === "deepseek/deepseek-v5-coder",
      ),
      false,
    );
  } finally {
    db.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("the desktop runtime samples real memory pressure at launch instead of reporting the raw free-RAM ratio", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-resource-monitor-"));
  const runtime = await FounderDesktopRuntime.create(
    dir,
    TEST_SESSION,
    undefined,
    1,
    undefined,
    {
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: TEST_ENCRYPTION,
    },
  );
  try {
    const deadline = Date.now() + 10_000;
    while (
      runtime.getLocalResourceStatus().lastPressureSampleAt === null &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.notEqual(
      runtime.getLocalResourceStatus().lastPressureSampleAt,
      null,
    );
  } finally {
    runtime.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Health benching benches 402/403 billing or blocked providers for 6 hours and rtClearProviderCooldown unbenches immediately", () => {
  const baseNow = 1_750_000_000_000;
  let currentNow = baseNow;
  const saved: Array<Record<string, number>> = [];
  const ctx = {
    state: {
      founderState: {
        saveProviderCooldowns: (entries: Record<string, number>) => {
          saved.push(entries);
        },
      },
      now: () => currentNow,
      routeCooldowns: new Map<string, number>(),
    },
  } as unknown as Parameters<typeof rtRecordRouteFailure>[0];

  const creditFailure = Object.assign(
    new Error(
      "The selected provider needs available API credit before it can respond.",
    ),
    { status: 402 },
  );
  const res402 = rtRecordRouteFailure(
    ctx,
    "deepseek",
    "deepseek-chat",
    creditFailure,
  );
  assert.equal(res402.isProviderWide, true);

  const blockedFailure = Object.assign(
    new Error(
      "The selected provider blocked this request. Check your API credits, spending limit, or model access in Models and try again.",
    ),
    { status: 403 },
  );
  const res403 = rtRecordRouteFailure(
    ctx,
    "openrouter",
    "anthropic/claude-sonnet-4",
    blockedFailure,
  );
  assert.equal(res403.isProviderWide, true);

  // Both providers remain benched 5 hours later (well beyond the old 3-5 min window).
  currentNow = baseNow + 5 * 60 * 60_000;
  const stillBenched = rtActiveCooldownKeys(ctx);
  assert.equal(stillBenched.has("deepseek"), true);
  assert.equal(stillBenched.has("openrouter"), true);

  // Updating/reconnecting DeepSeek clears both provider and per-model keys immediately.
  rtClearProviderCooldown(ctx, "deepseek");
  const afterClear = rtActiveCooldownKeys(ctx);
  assert.equal(afterClear.has("deepseek"), false);
  assert.equal(afterClear.has("deepseek::deepseek-chat"), false);
  assert.equal(afterClear.has("openrouter"), true);

  // After 6 hours, OpenRouter automatically unbenches for a fresh probe.
  currentNow = baseNow + 6 * 60 * 60_000 + 1;
  assert.equal(rtActiveCooldownKeys(ctx).has("openrouter"), false);
  assert.ok(saved.length >= 3);

  // A transient single-model 503/unavailable error cools down only that model,
  // leaving sibling models on the same provider (e.g. deepseek-chat) eligible.
  const transient503 = Object.assign(
    new Error("Provider is temporarily unavailable."),
    { status: 503 },
  );
  const res503 = rtRecordRouteFailure(
    ctx,
    "deepseek",
    "deepseek-flash",
    transient503,
  );
  assert.equal(res503.isProviderWide, false);
  const keysAfter503 = rtActiveCooldownKeys(ctx);
  assert.equal(keysAfter503.has("deepseek::deepseek-flash"), true);
  assert.equal(keysAfter503.has("deepseek"), false);
});

test("a Claude plan never runs while the owner is away, whatever they allow", () => {
  assert.equal(mayRunWhileAway("claude-cli", false), false);
  assert.equal(mayRunWhileAway("claude-cli", true), false);
  assert.equal(mayRunWhileAway("codex-cli", false), false);
  assert.equal(mayRunWhileAway("codex-cli", true), true);
  // An Anthropic API key is not a plan.
  assert.equal(mayRunWhileAway("anthropic", false), true);
  assert.equal(mayRunWhileAway("teyrin", false), true);
});
