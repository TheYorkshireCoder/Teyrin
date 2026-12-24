import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";
import { ModelCatalogueError } from "@teyrin/model-fabric";

import {
  classifyProviderFailure,
  recordChatFailure,
  setChatDiagnosticsDirectory,
} from "../src/main/chat-diagnostics.js";
import {
  FounderDesktopRuntime,
  canonicalModelFamily,
  rankReviewModels,
  selectReviewModels,
} from "../src/main/founder-runtime.js";
import {
  checkOpenRouterKeyStatus,
  rtWriteProviderCredential,
} from "../src/main/founder-runtime-providers.js";
import type { FounderRuntimeContext } from "../src/main/founder-runtime-types.js";
import {
  ModelCatalogueStore,
  catalogueProvenanceMarksLiveGenerationHealthy,
} from "../src/main/model-catalogue-store.js";
import { RollingSpendCapExceededError } from "../src/main/usage-log.js";

const apiKey = ["openrouter", "fixture", "credential"].join("-");

/**
 * Reversible stand-in for Electron safe storage. It keeps the on-disk bytes
 * opaque to the assertions below so a credential leak would still be visible.
 */
const encryption = {
  available: () => true,
  decrypt: (value: Buffer) =>
    Buffer.from(value.toString("utf8"), "base64").toString("utf8"),
  encrypt: (value: string) =>
    Buffer.from(Buffer.from(value, "utf8").toString("base64"), "utf8"),
};

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    architecture: { input_modalities: ["text", "image"] },
    context_length: 200_000,
    id: "anthropic/claude-sonnet-4.5",
    name: "Anthropic: Claude Sonnet 4.5",
    pricing: { completion: "0.000015", prompt: "0.000003" },
    supported_parameters: ["tools", "structured_outputs"],
    ...overrides,
  };
}

function storeFixture(rows: readonly Record<string, unknown>[]): {
  readonly close: () => void;
  readonly store: ModelCatalogueStore;
} {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-catalogue-"));
  return {
    close: () => rmSync(directory, { force: true, recursive: true }),
    store: new ModelCatalogueStore({
      directory,
      encryption,
      fetchImplementation: async () =>
        new Response(JSON.stringify({ data: rows }), {
          headers: { "content-type": "application/json" },
        }),
    }),
  };
}

test("the catalogue is retrieved, persisted and projected without its credential", async () => {
  const fixture = storeFixture([row()]);
  try {
    const refreshed = await fixture.store.refresh(apiKey);
    assert.equal(refreshed.models.length, 1);
    assert.equal(refreshed.models[0]?.modelId, "anthropic/claude-sonnet-4.5");
    assert.equal(refreshed.models[0]?.selected, true);
    assert.equal(refreshed.models[0]?.excluded, false);
    assert.equal(refreshed.fresh, true);
    assert.equal(JSON.stringify(refreshed).includes(apiKey), false);

    // The projection must survive a restart without another provider call.
    const reopened = await fixture.store.view();
    assert.equal(reopened.models.length, 1);
    assert.equal(reopened.models[0]?.selected, true);
    assert.equal(JSON.stringify(reopened).includes(apiKey), false);
  } finally {
    fixture.close();
  }
});

test("freshness is checked in the main-owned store", async () => {
  const fixture = storeFixture([row()]);
  try {
    assert.equal(await fixture.store.isFresh(), false);
    await fixture.store.refresh(apiKey);
    assert.equal(await fixture.store.isFresh(), true);
  } finally {
    fixture.close();
  }
});

test("a selection is bounded and must exist in the retrieved catalogue", async () => {
  const fixture = storeFixture([row(), row({ id: "openai/gpt-5" })]);
  try {
    await assert.rejects(
      () => fixture.store.setSelection(["openai/gpt-5"]),
      /must be retrieved before/,
    );
    await fixture.store.refresh(apiKey);

    const view = await fixture.store.setSelection(
      ["openai/gpt-5"],
      "openai/gpt-5",
    );
    assert.deepEqual(view.selectedModelIds, ["openai/gpt-5"]);
    assert.equal(view.defaultModelId, "openai/gpt-5");

    // A renderer cannot introduce a model this account was never offered.
    await assert.rejects(
      () => fixture.store.setSelection(["someone/not-offered"]),
      /not in this catalogue/,
    );
    await assert.rejects(() => fixture.store.setSelection([]), /one and 2000/);
    await assert.rejects(
      () =>
        fixture.store.setSelection(
          Array.from({ length: 2001 }, (_value, index) => `vendor/m-${index}`),
        ),
      /one and 2000/,
    );
    await assert.rejects(
      () =>
        fixture.store.setSelection(
          ["openai/gpt-5"],
          "anthropic/claude-sonnet-4.5",
        ),
      /default model must be one of the selected/,
    );
  } finally {
    fixture.close();
  }
});

test("the selected default model is the first permitted dispatch model", async () => {
  const fixture = storeFixture([
    row(),
    row({ id: "google/gemini-3.7-flash", name: "Gemini" }),
    row({ id: "openai/gpt-5", name: "GPT" }),
  ]);
  try {
    await fixture.store.refresh(apiKey);
    await fixture.store.setSelection(
      [
        "anthropic/claude-sonnet-4.5",
        "google/gemini-3.7-flash",
        "openai/gpt-5",
      ],
      "google/gemini-3.7-flash",
    );
    assert.deepEqual(await fixture.store.permittedModelIds(), [
      "google/gemini-3.7-flash",
      "anthropic/claude-sonnet-4.5",
      "openai/gpt-5",
    ]);
  } finally {
    fixture.close();
  }
});

test("web search selects only enabled, fresh, tool-capable models", async () => {
  const fixture = storeFixture([
    row({ id: "google/gemini-3.7-flash", name: "Gemini" }),
    row({
      id: "tiny/text-only",
      name: "Tiny",
      supported_parameters: [],
    }),
    row({ id: "retired/tool-model", name: "Retired", deprecated: true }),
  ]);
  try {
    await fixture.store.refresh(apiKey);
    await fixture.store.setSelection([
      "google/gemini-3.7-flash",
      "tiny/text-only",
      "retired/tool-model",
    ]);
    assert.deepEqual(await fixture.store.permittedWebSearchModelIds(), [
      "google/gemini-3.7-flash",
    ]);
  } finally {
    fixture.close();
  }
});

test("web search runs on a small model known to drive the search tool, never a batch variant", async () => {
  const fixture = storeFixture([
    row({ id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek" }),
    row({ id: "anthropic/claude-haiku-5.5:batch", name: "Haiku batch" }),
    row({ id: "openai/gpt-5.4", name: "GPT" }),
    row({ id: "anthropic/claude-haiku-5.5", name: "Haiku" }),
  ]);
  try {
    await fixture.store.refresh(apiKey);
    await fixture.store.setSelection(
      [
        "deepseek/deepseek-v4.1-flash",
        "anthropic/claude-haiku-5.5:batch",
        "openai/gpt-5.4",
        "anthropic/claude-haiku-5.5",
      ],
      "deepseek/deepseek-v4.1-flash",
    );
    assert.deepEqual(await fixture.store.permittedWebSearchModelIds(), [
      "anthropic/claude-haiku-5.5",
      "openai/gpt-5.4",
      "deepseek/deepseek-v4.1-flash",
    ]);
  } finally {
    fixture.close();
  }
});

test("main-only capability projection is selected, policy-bound, and secret-free", async () => {
  const fixture = storeFixture([
    row(),
    row({
      id: "tiny/text-only",
      name: "Tiny",
      supported_parameters: [],
    }),
  ]);
  try {
    assert.deepEqual(
      await fixture.store.permittedCapabilities({
        dataPolicy: {
          maximumClassification: "internal",
          residencies: ["GB"],
          zeroRetention: false,
        },
        roles: ["reasoner"],
      }),
      [],
    );
    await fixture.store.refresh(apiKey);
    await fixture.store.setSelection([
      "anthropic/claude-sonnet-4.5",
      "tiny/text-only",
    ]);
    const capabilities = await fixture.store.permittedCapabilities({
      dataPolicy: {
        maximumClassification: "internal",
        residencies: ["GB"],
        zeroRetention: false,
      },
      roles: ["reasoner"],
    });
    assert.deepEqual(
      capabilities.map((capability) => capability.model),
      ["anthropic/claude-sonnet-4.5", "tiny/text-only"],
    );
    assert.equal(capabilities[0]?.provider, "openrouter");
    assert.equal(capabilities[0]?.supportsToolCalling, true);
    assert.deepEqual(capabilities[0]?.dataPolicy, {
      maximumClassification: "internal",
      residencies: ["GB"],
      zeroRetention: false,
    });
    assert.deepEqual(capabilities[0]?.roles, ["reasoner"]);
    assert.equal(JSON.stringify(capabilities).includes(apiKey), false);
  } finally {
    fixture.close();
  }
});
test("a retired model leaves dispatch but is surfaced rather than dropped", async () => {
  const fixture = storeFixture([row(), row({ id: "openai/gpt-5" })]);
  try {
    await fixture.store.refresh(apiKey);
    await fixture.store.setSelection([
      "anthropic/claude-sonnet-4.5",
      "openai/gpt-5",
    ]);
    assert.deepEqual(await fixture.store.permittedModelIds(), [
      "anthropic/claude-sonnet-4.5",
      "openai/gpt-5",
    ]);

    const retired = storeFixture([
      row({ deprecated: true }),
      row({ id: "openai/gpt-5" }),
    ]);
    try {
      await retired.store.refresh(apiKey);
      await retired.store.setSelection([
        "anthropic/claude-sonnet-4.5",
        "openai/gpt-5",
      ]);
      // Dispatch stops offering it, but the user is told rather than quietly
      // rerouted to a model they did not choose.
      assert.deepEqual(await retired.store.permittedModelIds(), [
        "openai/gpt-5",
      ]);
      const view = await retired.store.view();
      assert.deepEqual(view.retiredSelections, ["anthropic/claude-sonnet-4.5"]);
      assert.deepEqual(view.selectedModelIds, ["openai/gpt-5"]);
    } finally {
      retired.close();
    }
  } finally {
    fixture.close();
  }
});

test("catalogue search narrows on capability and keeps the selection flag", async () => {
  const fixture = storeFixture([
    row(),
    row({
      architecture: { input_modalities: ["text"] },
      id: "tiny/text-only",
      name: "Tiny",
      supported_parameters: [],
    }),
  ]);
  try {
    await fixture.store.refresh(apiKey);
    await fixture.store.setSelection(["anthropic/claude-sonnet-4.5"]);

    const withImages = await fixture.store.search({ requiresImageInput: true });
    assert.deepEqual(
      withImages.map((model) => model.modelId),
      ["anthropic/claude-sonnet-4.5"],
    );
    assert.equal(withImages[0]?.selected, true);
    assert.deepEqual(
      (await fixture.store.search({ query: "tiny" })).map(
        (model) => model.modelId,
      ),
      ["tiny/text-only"],
    );
  } finally {
    fixture.close();
  }
});

test("enabled models are ranked strongest first and deterministically", () => {
  const ranked = rankReviewModels([
    { completionPerMillionTokens: 3, modelId: "b/mid" },
    { completionPerMillionTokens: 30, modelId: "a/large" },
    { completionPerMillionTokens: 3, modelId: "a/mid" },
    { modelId: "z/unpriced" },
  ]);
  // Price is a stated proxy for capability, and ties break on the identifier
  // so one selection always produces the same board.
  assert.deepEqual(ranked, ["a/large", "a/mid", "b/mid", "z/unpriced"]);
});

test("a manually selected enabled model survives the automatic review cap", () => {
  const selected = selectReviewModels(
    [
      { completionPerMillionTokens: 30, modelId: "a/large" },
      { completionPerMillionTokens: 20, modelId: "b/large" },
      { completionPerMillionTokens: 10, modelId: "c/large" },
      { completionPerMillionTokens: 1, modelId: "stealth/ox-alpha" },
    ],
    "stealth/ox-alpha",
  );
  assert.deepEqual(selected, ["stealth/ox-alpha", "a/large", "b/large"]);
});

test("an unreadable catalogue price is not exposed as $0", async () => {
  const fixture = storeFixture([
    row({ id: "vendor/unpriced", pricing: { completion: "?", prompt: "" } }),
    row({ id: "vendor/free", pricing: { completion: "0", prompt: "0" } }),
  ]);
  try {
    await fixture.store.refresh(apiKey);
    await fixture.store.setSelection(["vendor/unpriced", "vendor/free"]);
    const view = await fixture.store.view();
    const unpriced = view.models.find(
      (model) => model.modelId === "vendor/unpriced",
    );
    assert.ok(unpriced);
    assert.equal(unpriced.promptPerMillionTokens, undefined);
    assert.equal(unpriced.completionPerMillionTokens, undefined);
    const free = view.models.find((model) => model.modelId === "vendor/free");
    assert.equal(free?.promptPerMillionTokens, 0);
    assert.equal(free?.completionPerMillionTokens, 0);

    const priced = await fixture.store.permittedModelsWithPricing();
    const unpricedPermitted = priced.find(
      (model) => model.modelId === "vendor/unpriced",
    );
    assert.ok(unpricedPermitted);
    assert.equal(unpricedPermitted.promptPerMillionTokens, undefined);
    assert.equal(unpricedPermitted.completionPerMillionTokens, undefined);
  } finally {
    fixture.close();
  }
});

test("route variants of one model are the same family", () => {
  // Reaching one model two ways is one opinion. Treating the variants as
  // separate families would let a model agreeing with itself be reported as
  // cross-family corroboration.
  const family = canonicalModelFamily("deepseek/deepseek-v4-flash");
  assert.equal(canonicalModelFamily("deepseek/deepseek-v4-flash:free"), family);
  assert.equal(
    canonicalModelFamily("deepseek/deepseek-v4-flash:nitro"),
    family,
  );
  assert.equal(
    canonicalModelFamily("deepseek/deepseek-v4-flash-2026-08-01"),
    family,
  );
});

test("genuinely different models stay different families", () => {
  assert.notEqual(
    canonicalModelFamily("google/gemini-3.7-flash"),
    canonicalModelFamily("deepseek/deepseek-v4-flash"),
  );
});

test("A1-04: ModelCatalogueStore discards v1 cached catalogues on load and avoids 304 resurrection", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-catalogue-v1-"));
  const seenHeaders: Record<string, string>[] = [];
  try {
    const legacyV1Payload = {
      catalogue: {
        etag: '"legacy-v1-etag"',
        expiresAt: "2099-01-01T00:00:00.000Z",
        fetchedAt: "2026-08-01T00:00:00.000Z",
        models: [
          {
            author: "vendor",
            availability: "available",
            correlationGroup: "vendor/bad",
            displayName: "Bad Legacy",
            modelId: "vendor/bad",
            pricing: {
              completionPerMillionTokens: 0,
              currency: "USD",
              promptPerMillionTokens: 0,
            },
            supportsImageInput: true,
            supportsReasoning: false,
            supportsStructuredOutput: false,
            supportsToolCalling: true,
            underlyingModelFamily: "vendor/bad",
          },
        ],
        providerId: "openrouter",
        schemaVersion: 1,
        source: "user_catalogue",
      },
      selectedModelIds: ["vendor/bad"],
      version: "model-catalogue-store-v1",
    };
    writeFileSync(
      join(directory, "openrouter-catalogue.enc"),
      encryption.encrypt(JSON.stringify(legacyV1Payload)),
    );

    const store = new ModelCatalogueStore({
      directory,
      encryption,
      fetchImplementation: async (_input, init) => {
        seenHeaders.push((init?.headers as Record<string, string>) ?? {});
        return new Response(
          JSON.stringify({
            data: [
              row({
                id: "vendor/bad",
                pricing: { completion: "0-tbd", prompt: "0" },
              }),
            ],
          }),
          {
            headers: { "content-type": "application/json", etag: '"v2-etag"' },
          },
        );
      },
    });

    const initialView = await store.view();
    assert.equal(initialView.fresh, false);
    assert.deepEqual(initialView.models, []);
    assert.deepEqual(initialView.selectedModelIds, ["vendor/bad"]);

    const refreshed = await store.refresh(apiKey);
    assert.equal(seenHeaders[0]?.["If-None-Match"], undefined);
    assert.equal(refreshed.fresh, true);
    assert.equal(refreshed.models[0]?.promptPerMillionTokens, undefined);
    assert.equal(refreshed.models[0]?.completionPerMillionTokens, undefined);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("A1-02: stale catalogue keeps view() display models but fails closed in permittedModelsWithPricing()", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-catalogue-stale-"));
  let currentNowMs = Date.parse("2026-12-01T10:00:00.000Z");
  try {
    const store = new ModelCatalogueStore({
      directory,
      encryption,
      fetchImplementation: async () =>
        new Response(JSON.stringify({ data: [row()] }), {
          headers: { "content-type": "application/json" },
        }),
      now: () => new Date(currentNowMs),
      ttlMs: 60_000,
    });
    await store.refresh(apiKey);
    await store.setSelection(["anthropic/claude-sonnet-4.5"]);

    assert.equal((await store.permittedModelsWithPricing()).length, 1);

    // Expire the TTL
    currentNowMs += 120_000;
    const staleView = await store.view();
    assert.equal(staleView.fresh, false);
    assert.equal(staleView.models.length, 1);
    assert.deepEqual(await store.permittedModelsWithPricing(), []);
    assert.deepEqual(
      await store.permittedCapabilities({
        dataPolicy: {
          maximumClassification: "internal",
          residencies: ["GB"],
          zeroRetention: false,
        },
        roles: ["reasoner"],
      }),
      [],
    );
    assert.deepEqual(await store.permittedWebSearchModelIds(), []);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("A5: ModelCatalogueStore persists Models.dev metadata, validates provenance & expiry, and resolves revisions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-models-dev-store-"));
  let currentNowMs = Date.parse("2026-12-06T10:00:00.000Z");
  let requests = 0;
  try {
    const modelsDevPayload = {
      anthropic: {
        id: "anthropic",
        name: "Anthropic",
        models: {
          "claude-sonnet-4-5-20250929": {
            cost: { input: 3, output: 15 },
            id: "claude-sonnet-4-5-20250929",
            limit: { context: 200_000, output: 64_000 },
            modalities: { input: ["text", "image"], output: ["text"] },
            name: "Claude Sonnet 4.5",
            reasoning: true,
            structured_output: true,
            tool_call: true,
          },
          "claude-unpriced": {
            cost: { input: "tbd", output: "?" },
            id: "claude-unpriced",
            limit: { context: 128_000 },
            modalities: { input: ["text"], output: ["text"] },
            name: "Claude Unpriced",
            tool_call: true,
          },
        },
      },
      openai: {
        id: "openai",
        name: "OpenAI",
        models: {
          "gpt-5.4": {
            cost: { input: 2.5, output: 10 },
            id: "gpt-5.4",
            limit: { context: 256_000 },
            modalities: { input: ["text", "image"], output: ["text"] },
            name: "GPT-5.4",
            tool_call: true,
          },
          "text-embedding-3-small": {
            cost: { input: 0.02, output: 0 },
            id: "text-embedding-3-small",
            limit: { context: 8_192 },
            modalities: { input: ["text"], output: ["embedding"] },
            name: "Embedding Small",
            tool_call: false,
          },
        },
      },
    };

    const store = new ModelCatalogueStore({
      directory,
      encryption,
      modelsDevFetchImplementation: async (_input, init) => {
        requests += 1;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (headers["If-None-Match"] === '"md-etag-1"') {
          return new Response(null, { status: 304 });
        }
        return new Response(JSON.stringify(modelsDevPayload), {
          headers: {
            "content-type": "application/json",
            etag: '"md-etag-1"',
          },
          status: 200,
        });
      },
      modelsDevTtlMs: 60_000,
      now: () => new Date(currentNowMs),
    });

    assert.equal(await store.isModelsDevFresh(), false);
    const catalogue = await store.refreshModelsDev();
    assert.equal(requests, 1);
    assert.equal(await store.isModelsDevFresh(), true);
    assert.ok(catalogue.providers["anthropic"]);

    // Revision resolution matches claude-sonnet-4.5 -> claude-sonnet-4-5-20250929
    const resolved = await store.resolveModelsDevModel(
      "anthropic",
      "claude-sonnet-4.5",
    );
    assert.equal(resolved?.modelId, "claude-sonnet-4-5-20250929");
    assert.equal(resolved?.pricing?.promptPerMillionTokens, 3);

    // Unreadable price remains undefined
    const unpriced = await store.resolveModelsDevModel(
      "anthropic",
      "claude-unpriced",
    );
    assert.equal(unpriced?.pricing, undefined);

    // Provenance-bounded capabilities enforce caller's dataPolicy
    const caps = await store.modelsDevPermittedCapabilities({
      dataPolicy: { local: false, maximumClassification: "internal" },
      providerId: "anthropic",
      roles: ["reasoner"],
    });
    assert.equal(caps.length, 2);
    assert.equal(caps[0]?.provenance?.source, "provider_metadata");
    assert.equal(caps[0]?.dataPolicy?.maximumClassification, "internal");

    // Conditional 304 refresh preserves catalogue
    currentNowMs += 30_000;
    const revalidated = await store.refreshModelsDev();
    assert.equal(requests, 2);
    assert.equal(revalidated.providers["openai"]?.models.length, 2);

    // After TTL expires, modelsDevPermittedCapabilities fails closed while contextTokens size hint still works
    currentNowMs += 120_000;
    assert.equal(await store.isModelsDevFresh(), false);
    assert.deepEqual(
      await store.modelsDevPermittedCapabilities({
        dataPolicy: { local: false, maximumClassification: "internal" },
        providerId: "anthropic",
        roles: ["reasoner"],
      }),
      [],
    );
    assert.equal(await store.contextTokens("gpt-5.4"), 256_000);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("A5: connected provider refresh uses Models.dev to admit eligible models within envelope and exclude unsupported models", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-models-dev-runtime-"));
  const openAiKey = "sk-test-openai-modelsdev-1234567890";
  const session: AuthenticatedControlPlaneSessionV2 = {
    authenticatedAt: "2026-12-06T10:00:00.000Z",
    capabilities: ["chat.stream", "provider.configure"],
    contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
    deviceId: "device_models_dev",
    expiresAt: "2099-12-06T10:00:00.000Z",
    processInstanceId: "proc_models_dev",
    scope: {
      tenantId: "tenant_md",
      userId: "user_md",
      workspaceId: "ws_md",
    },
    sessionId: "sess_md",
    transport: "electron-ipc",
  };
  let runtime: FounderDesktopRuntime | undefined;
  try {
    runtime = await FounderDesktopRuntime.create(
      directory,
      session,
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: {
          decryptString: (b) => b.toString("utf8"),
          encryptString: (s) => Buffer.from(s, "utf8"),
          isEncryptionAvailable: () => true,
        },
        modelCatalogueFetch: async (input) => {
          const url = String(input);
          if (url === "https://models.dev/api.json") {
            return new Response(
              JSON.stringify({
                anthropic: {
                  id: "anthropic",
                  name: "Anthropic",
                  models: {
                    "claude-new-release-9": {
                      cost: { input: 3, output: 15 },
                      id: "claude-new-release-9",
                      limit: { context: 200_000 },
                      modalities: { input: ["text"], output: ["text"] },
                      name: "Claude New Release 9",
                      tool_call: true,
                    },
                  },
                },
                openai: {
                  id: "openai",
                  name: "OpenAI",
                  models: {
                    "gpt-5-new": {
                      cost: { input: 1.5, output: 6 },
                      id: "gpt-5-new",
                      limit: { context: 200_000 },
                      modalities: {
                        input: ["text", "image"],
                        output: ["text"],
                      },
                      name: "GPT-5 New",
                      tool_call: true,
                    },
                    "gpt-audio-preview": {
                      cost: { input: 5, output: 15 },
                      id: "gpt-audio-preview",
                      modalities: { input: ["audio"], output: ["audio"] },
                      name: "GPT Audio Preview",
                      tool_call: false,
                    },
                    "gpt-deprecated-v0": {
                      cost: { input: 1, output: 2 },
                      deprecated: true,
                      id: "gpt-deprecated-v0",
                      modalities: { input: ["text"], output: ["text"] },
                      name: "GPT Deprecated",
                      tool_call: true,
                    },
                  },
                },
              }),
              { headers: { "content-type": "application/json" }, status: 200 },
            );
          }
          if (url === "https://api.openai.com/v1/models") {
            return new Response(
              JSON.stringify({
                data: [
                  { id: "gpt-5-new" },
                  { id: "gpt-audio-preview" },
                  { id: "gpt-deprecated-v0" },
                ],
              }),
              { headers: { "content-type": "application/json" }, status: 200 },
            );
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
        now: () => Date.parse("2026-12-06T10:00:00.000Z"),
      },
    );

    await runtime.configureProvider("openai", openAiKey);
    const refreshed = await runtime.refreshProviderModels("openai");
    const openAiProfile = refreshed.profiles.find((p) => p.id === "openai");
    const anthropicProfile = refreshed.profiles.find(
      (p) => p.id === "anthropic",
    );
    assert.ok(openAiProfile);
    assert.equal(openAiProfile.configured, true);
    assert.equal(openAiProfile.models.includes("gpt-5-new"), true);
    assert.equal(openAiProfile.models.includes("gpt-audio-preview"), false);
    assert.equal(openAiProfile.models.includes("gpt-deprecated-v0"), false);

    // Unconnected Anthropic profile remains unconfigured and does not gain auto-selected Models.dev models
    assert.equal(anthropicProfile?.configured, false);
    assert.equal(
      anthropicProfile?.models.includes("claude-new-release-9"),
      false,
    );
  } finally {
    runtime?.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("permittedModelIds accepts OpenRouter tilde aliases and drops persisted invalid IDs", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-catalogue-tilde-"));
  try {
    const store = new ModelCatalogueStore({
      directory,
      encryption,
      fetchImplementation: async () =>
        new Response(
          JSON.stringify({
            data: [
              row({ id: "deepseek/deepseek-v4.1-flash-1017" }),
              row({ id: "~google/gemini-hydrogen-latest" }),
            ],
          }),
          { headers: { "content-type": "application/json" } },
        ),
    });
    const refreshed = await store.refresh(apiKey);
    assert.deepEqual(
      refreshed.models.map((item) => item.modelId),
      ["deepseek/deepseek-v4.1-flash-1017", "~google/gemini-hydrogen-latest"],
    );
    await store.setSelection([
      "deepseek/deepseek-v4.1-flash-1017",
      "~google/gemini-hydrogen-latest",
    ]);
    assert.deepEqual(await store.permittedModelIds(), [
      "deepseek/deepseek-v4.1-flash-1017",
      "~google/gemini-hydrogen-latest",
    ]);

    // Even if a pre-existing encrypted store holds a malformed model ID alongside
    // valid selections, permittedModelIds filters it out rather than breaking siblings.
    const storedWithLegacyInvalid = {
      catalogue: {
        expiresAt: "2099-01-01T00:00:00.000Z",
        fetchedAt: "2026-12-06T12:00:00.000Z",
        models: [
          {
            author: "deepseek",
            availability: "available",
            correlationGroup: "deepseek/deepseek-v4.1-flash-1017",
            displayName: "DeepSeek Flash",
            modelId: "deepseek/deepseek-v4.1-flash-1017",
            supportsImageInput: false,
            supportsReasoning: true,
            supportsStructuredOutput: true,
            supportsToolCalling: true,
            underlyingModelFamily: "deepseek/deepseek-v4.1-flash-1017",
          },
          {
            author: "~google",
            availability: "available",
            correlationGroup: "~google/gemini-hydrogen-latest",
            displayName: "Hydrogen",
            modelId: "~google/gemini-hydrogen-latest",
            supportsImageInput: true,
            supportsReasoning: true,
            supportsStructuredOutput: true,
            supportsToolCalling: true,
            underlyingModelFamily: "~google/gemini-hydrogen-latest",
          },
          {
            author: "bad",
            availability: "available",
            correlationGroup: "bad/id",
            displayName: "Bad",
            modelId: "~/bad",
            supportsImageInput: false,
            supportsReasoning: false,
            supportsStructuredOutput: false,
            supportsToolCalling: false,
            underlyingModelFamily: "bad/id",
          },
        ],
        providerId: "openrouter",
        schemaVersion: 2,
        source: "public_catalogue",
      },
      selectedModelIds: [
        "~/bad",
        "deepseek/deepseek-v4.1-flash-1017",
        "~google/gemini-hydrogen-latest",
      ],
      version: "model-catalogue-store-v1",
    };
    writeFileSync(
      join(directory, "openrouter-catalogue.enc"),
      encryption.encrypt(JSON.stringify(storedWithLegacyInvalid)),
    );
    assert.deepEqual(await store.permittedModelIds(), [
      "deepseek/deepseek-v4.1-flash-1017",
      "~google/gemini-hydrogen-latest",
    ]);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("universal availability automatically exposes >64 and newly discovered models while preserving manual exclusions and pagination", async () => {
  let rows = Array.from({ length: 250 }, (_, index) =>
    row({
      id: `vendor/model-${String(index).padStart(3, "0")}`,
      name: `Vendor Model ${index}`,
    }),
  );
  const directory = mkdtempSync(join(tmpdir(), "teyrin-catalogue-universal-"));
  const encryption = {
    available: () => true,
    decrypt: (value: Buffer) => value.toString("utf8"),
    encrypt: (value: string) => Buffer.from(value, "utf8"),
  };
  const store = new ModelCatalogueStore({
    directory,
    encryption,
    fetchImplementation: async () =>
      new Response(JSON.stringify({ data: rows }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }),
    now: () => new Date("2026-12-06T12:00:00.000Z"),
  });

  try {
    await store.refresh(apiKey);
    const permittedInitial = await store.permittedModelIds();
    assert.equal(permittedInitial.length, 250);

    // Exclude one model manually and set default.
    const afterExclude = await store.setExcludedModels(
      ["vendor/model-002"],
      "vendor/model-001",
    );
    assert.deepEqual(afterExclude.excludedModelIds, ["vendor/model-002"]);
    assert.equal(afterExclude.defaultModelId, "vendor/model-001");
    assert.equal((await store.permittedModelIds()).length, 249);
    assert.equal(
      (await store.permittedModelIds()).includes("vendor/model-002"),
      false,
    );

    // Paginated search honours limit, offset, and includeExcluded flag.
    const page1 = await store.searchPaginated({
      includeExcluded: false,
      limit: 50,
      offset: 0,
    });
    assert.equal(page1.total, 249);
    assert.equal(page1.items.length, 50);
    assert.equal(page1.hasMore, true);
    const page5 = await store.searchPaginated({
      includeExcluded: false,
      limit: 50,
      offset: 200,
    });
    assert.equal(page5.items.length, 49);
    assert.equal(page5.hasMore, false);

    // A newly released model appears on subsequent refresh immediately without manual selection,
    // while keeping prior manual exclusions intact.
    rows = [
      ...rows,
      row({
        id: "newlab/frontier-2026",
        name: "Frontier 2026",
      }),
    ];
    await store.refresh(apiKey);
    const permittedAfterRefresh = await store.permittedModelIds();
    assert.equal(permittedAfterRefresh.includes("newlab/frontier-2026"), true);
    assert.equal(permittedAfterRefresh.includes("vendor/model-002"), false);
    assert.equal(permittedAfterRefresh.length, 250);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

const FAKE_SECRET = ["sk", "or", "v1", "fixturesecret9876543210abcdef"].join(
  "-",
);

function makeHttpError(
  status: number,
  message: string,
  reason?: string,
  retryAfterMs?: number,
): Error {
  return Object.assign(new Error(message), {
    ...(reason ? { reason } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    status,
  });
}

function makeMinimalProviderCtx(fetchImpl?: typeof fetch): {
  readonly close: () => void;
  readonly ctx: FounderRuntimeContext;
} {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-openrouter-diag-ctx-"));
  const state = {
    closed: false,
    encryption: {
      decryptString: (buffer: Buffer) => buffer.toString("utf8"),
      encryptString: (plainText: string) => Buffer.from(plainText, "utf8"),
      isEncryptionAvailable: () => true,
    },
    modelCatalogueFetch: fetchImpl,
    now: () => Date.parse("2026-12-22T07:00:00.000Z"),
    secureDirectory: dir,
  };
  return {
    close: () => rmSync(dir, { force: true, recursive: true }),
    ctx: {
      runtime: {} as FounderRuntimeContext["runtime"],
      state: state as unknown as FounderRuntimeContext["state"],
    },
  };
}

test("classifyProviderFailure distinguishes HTTP 400, 401, 402, 403, 404, 429, 503 with attribution and remedies", () => {
  const statusCases = [
    {
      category: "http_400",
      error: makeHttpError(
        400,
        "Provider request failed with status 400 (invalid_model).",
        "invalid_model",
      ),
      expectedInReason: "OpenRouter",
      expectedInRemedy: "model",
      status: 400,
    },
    {
      category: "http_401",
      error: makeHttpError(
        401,
        `Provider request failed with status 401. Bearer ${FAKE_SECRET}`,
      ),
      expectedInReason: "API key",
      expectedInRemedy: "Models & Keys",
      status: 401,
    },
    {
      category: "http_402",
      error: makeHttpError(402, "Provider request failed with status 402."),
      expectedInReason: "credit",
      expectedInRemedy: "OpenRouter",
      status: 402,
    },
    {
      category: "http_403",
      error: makeHttpError(403, "Provider request failed with status 403."),
      expectedInReason: "refused access",
      expectedInRemedy: "spending limits",
      status: 403,
    },
    {
      category: "http_404",
      error: makeHttpError(404, "Provider request failed with status 404."),
      expectedInReason: "could not find",
      expectedInRemedy: "Refresh the model catalogue",
      status: 404,
    },
    {
      category: "http_429",
      error: makeHttpError(
        429,
        "Provider request failed with status 429.",
        undefined,
        12_000,
      ),
      expectedInReason: "rate-limiting",
      expectedInRemedy: "12s",
      status: 429,
    },
    {
      category: "http_503",
      error: makeHttpError(
        503,
        "Provider request failed with status 503.",
        undefined,
        5_000,
      ),
      expectedInReason: "temporarily unavailable",
      expectedInRemedy: "5s",
      status: 503,
    },
  ] as const;

  for (const tc of statusCases) {
    const diag = classifyProviderFailure(tc.error, {
      model: "anthropic/claude-sonnet-4.5",
      providerId: "openrouter",
      providerLabel: "OpenRouter",
      routeId: "openrouter:default",
      stage: "chat_dispatch",
    });
    assert.equal(diag.category, tc.category);
    assert.equal(diag.httpStatus, tc.status);
    assert.equal(diag.dispatched, true);
    assert.equal(diag.providerId, "openrouter");
    assert.equal(diag.providerLabel, "OpenRouter");
    assert.equal(diag.routeId, "openrouter:default");
    assert.equal(diag.model, "anthropic/claude-sonnet-4.5");
    assert.equal(diag.stage, "chat_dispatch");
    assert.match(diag.reason, new RegExp(tc.expectedInReason, "i"));
    assert.match(diag.remedy, new RegExp(tc.expectedInRemedy, "i"));
    assert.equal(JSON.stringify(diag).includes(FAKE_SECRET), false);
  }
});

test("classifyProviderFailure handles offline/network and local rolling spend-cap errors without blaming OpenRouter credit", () => {
  const offlineError = new TypeError("fetch failed", {
    cause: Object.assign(new Error("getaddrinfo ENOTFOUND openrouter.ai"), {
      code: "ENOTFOUND",
    }),
  });
  const offlineDiag = classifyProviderFailure(offlineError, {
    providerId: "openrouter",
    providerLabel: "OpenRouter",
    stage: "catalogue_refresh",
  });
  assert.equal(offlineDiag.category, "offline");
  assert.equal(offlineDiag.dispatched, false);
  assert.equal(offlineDiag.networkCode, "ENOTFOUND");
  assert.equal(/credit/iu.test(offlineDiag.reason), false);
  assert.equal(/credit/iu.test(offlineDiag.remedy), false);

  const localRefusedDiag = classifyProviderFailure(
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), {
        code: "ECONNREFUSED",
      }),
    }),
    {
      providerId: "ollama",
      providerLabel: "Ollama",
      stage: "chat_dispatch",
    },
  );
  assert.equal(localRefusedDiag.category, "offline");
  assert.equal(localRefusedDiag.dispatched, false);
  assert.match(localRefusedDiag.remedy, /Ollama/i);
  assert.equal(/OpenRouter/iu.test(localRefusedDiag.reason), false);

  const localCapError = new RollingSpendCapExceededError({
    capUsd: 5,
    inFlightReservedUsd: 0.25,
    ok: false,
    period: "daily",
    reason: "Daily spend limit ($5.00) would be exceeded.",
    requestedUsd: 0.5,
    spentUsd: 4.8,
  });
  const localCapDiag = classifyProviderFailure(localCapError, {
    providerId: "openrouter",
    providerLabel: "OpenRouter",
    stage: "preflight",
  });
  assert.equal(localCapDiag.category, "local_spend_cap");
  assert.equal(localCapDiag.dispatched, false);
  assert.equal(localCapDiag.localCapPeriod, "daily");
  assert.equal(/OpenRouter/iu.test(localCapDiag.reason), false);
  assert.equal(/credit/iu.test(localCapDiag.reason), false);
  assert.match(localCapDiag.reason, /local|Teyrin/i);
  assert.match(localCapDiag.remedy, /local spend cap/i);

  const unattributedDiag = classifyProviderFailure(new Error("boom"), {
    stage: "chat_dispatch",
  });
  assert.equal(unattributedDiag.category, "unknown");
  assert.equal(unattributedDiag.dispatched, false);
  assert.equal(/OpenRouter/iu.test(unattributedDiag.reason), false);
  assert.equal(/credit/iu.test(unattributedDiag.reason), false);

  const nonOpenRouter402 = classifyProviderFailure(
    makeHttpError(402, "Provider request failed with status 402."),
    {
      providerId: "deepseek",
      providerLabel: "DeepSeek",
      stage: "chat_dispatch",
    },
  );
  assert.equal(nonOpenRouter402.category, "http_402");
  assert.match(nonOpenRouter402.reason, /DeepSeek/i);
  assert.equal(/OpenRouter/iu.test(nonOpenRouter402.reason), false);
  assert.equal(/OpenRouter/iu.test(nonOpenRouter402.remedy), false);

  const unattributed402 = classifyProviderFailure(
    makeHttpError(402, "Provider request failed with status 402."),
    { stage: "chat_dispatch" },
  );
  assert.equal(unattributed402.category, "http_402");
  assert.equal(/OpenRouter/iu.test(unattributed402.reason), false);
  assert.equal(/OpenRouter/iu.test(unattributed402.remedy), false);

  const catalogue401 = classifyProviderFailure(
    new ModelCatalogueError(
      "OpenRouter rejected the stored credential.",
      "credential_rejected",
    ),
    {
      providerId: "openrouter",
      providerLabel: "OpenRouter",
      stage: "catalogue_refresh",
    },
  );
  assert.equal(catalogue401.category, "http_401");
  assert.equal(catalogue401.httpStatus, 401);
});

test("recordChatFailure writes redacted structured diagnostic without leaking keys or prompts", () => {
  const logDir = mkdtempSync(join(tmpdir(), "teyrin-chat-diag-log-"));
  try {
    setChatDiagnosticsDirectory(logDir);
    const err = makeHttpError(
      401,
      `Provider request failed with status 401. Authorization: Bearer ${FAKE_SECRET} https://openrouter.ai/api/v1?api_key=${FAKE_SECRET}`,
    );
    const diagnostic = recordChatFailure("chat_dispatch", err, {
      model: "openai/gpt-5",
      providerId: "openrouter",
      providerLabel: "OpenRouter",
      stage: "chat_dispatch",
    });
    assert.equal(diagnostic.category, "http_401");
    assert.equal(diagnostic.dispatched, true);
    const logContents = readFileSync(join(logDir, "chat-errors.log"), "utf8");
    assert.equal(logContents.includes(FAKE_SECRET), false);
    const parsed = JSON.parse(logContents.trim()) as Record<string, unknown>;
    assert.equal(
      (parsed["diagnostic"] as Record<string, unknown>)["category"],
      "http_401",
    );
    assert.equal(
      (parsed["diagnostic"] as Record<string, unknown>)["providerId"],
      "openrouter",
    );
  } finally {
    rmSync(logDir, { force: true, recursive: true });
  }
});

test("ModelCatalogueStore tracks fresh, cached, and public_fallback provenance and preserves redacted lastRefreshError", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-catalogue-prov-"));
  let currentNowMs = Date.parse("2026-12-22T07:00:00.000Z");
  let mode: "fresh" | "public_fallback" | "fail_401" | "fail_offline" = "fresh";
  try {
    const store = new ModelCatalogueStore({
      directory,
      encryption,
      fetchImplementation: async (input) => {
        const url = String(input);
        if (mode === "fail_offline") {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("ENOTFOUND openrouter.ai"), {
              code: "ENOTFOUND",
            }),
          });
        }
        if (mode === "fail_401") {
          return new Response(
            JSON.stringify({
              error: { message: `Invalid key ${FAKE_SECRET}` },
            }),
            { status: 401 },
          );
        }
        if (mode === "public_fallback" && url.includes("/api/v1/models/user")) {
          return new Response(
            JSON.stringify({
              error: { message: `Upstream error leaked ${FAKE_SECRET}` },
            }),
            { headers: { "retry-after": "7" }, status: 503 },
          );
        }
        return new Response(JSON.stringify({ data: [row()] }), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      },
      now: () => new Date(currentNowMs),
      ttlMs: 60_000,
    });

    const freshView = await store.refresh(FAKE_SECRET);
    assert.equal(freshView.provenance, "fresh");
    assert.equal(freshView.source, "user_catalogue");
    assert.equal(freshView.fresh, true);
    assert.equal(freshView.liveGenerationHealthy, false);
    assert.equal(freshView.lastRefreshError, undefined);
    assert.ok(freshView.fetchedAt);
    assert.ok(freshView.lastRefreshAttemptAt);
    assert.equal(await store.isFresh(), true);

    currentNowMs += 120_000;
    const cachedView = await store.view();
    assert.equal(cachedView.provenance, "cached");
    assert.equal(cachedView.fresh, false);
    assert.equal(cachedView.liveGenerationHealthy, false);
    assert.equal(await store.isFresh(), false);

    mode = "public_fallback";
    const fallbackView = await store.refresh(FAKE_SECRET);
    assert.equal(fallbackView.provenance, "public_fallback");
    assert.equal(fallbackView.source, "public_catalogue");
    assert.equal(fallbackView.fresh, false);
    assert.equal(fallbackView.liveGenerationHealthy, false);
    assert.equal(
      catalogueProvenanceMarksLiveGenerationHealthy("public_fallback"),
      false,
    );
    assert.equal(
      catalogueProvenanceMarksLiveGenerationHealthy("cached"),
      false,
    );
    assert.equal(await store.isFresh(), false);
    assert.ok(fallbackView.lastRefreshError);
    assert.equal(fallbackView.lastRefreshError.category, "http_503");
    assert.equal(fallbackView.lastRefreshError.httpStatus, 503);
    assert.equal(JSON.stringify(fallbackView).includes(FAKE_SECRET), false);

    mode = "fail_401";
    await assert.rejects(() => store.refresh(FAKE_SECRET));
    const after401 = await store.view();
    assert.equal(after401.models.length, 1);
    assert.equal(after401.lastRefreshError?.category, "http_401");
    assert.equal(after401.lastRefreshError?.httpStatus, 401);
    assert.equal(JSON.stringify(after401).includes(FAKE_SECRET), false);

    mode = "fail_offline";
    await assert.rejects(() => store.refresh(FAKE_SECRET));
    const afterOffline = await store.view();
    assert.equal(afterOffline.models.length, 1);
    assert.equal(afterOffline.lastRefreshError?.category, "offline");
    assert.equal(JSON.stringify(afterOffline).includes(FAKE_SECRET), false);

    mode = "fresh";
    const recovered = await store.refresh(FAKE_SECRET);
    assert.equal(recovered.provenance, "fresh");
    assert.equal(recovered.lastRefreshError, undefined);
    assert.equal(recovered.liveGenerationHealthy, false);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("checkOpenRouterKeyStatus uses broker-held key and projects only safe redacted fields", async () => {
  const fixture = makeMinimalProviderCtx();
  const seenAuthHeaders: string[] = [];
  try {
    let fetchCalls = 0;
    const unconfigured = await checkOpenRouterKeyStatus(fixture.ctx, {
      fetchImplementation: async () => {
        fetchCalls += 1;
        return new Response("{}", { status: 200 });
      },
    });
    assert.equal(unconfigured.configured, false);
    assert.equal(unconfigured.ok, false);
    assert.equal(unconfigured.status, "not_configured");
    assert.equal(fetchCalls, 0);

    await rtWriteProviderCredential(fixture.ctx, "openrouter", FAKE_SECRET);

    const okResult = await checkOpenRouterKeyStatus(fixture.ctx, {
      fetchImplementation: async (input, init) => {
        assert.equal(String(input), "https://openrouter.ai/api/v1/key");
        const headers = init?.headers as Record<string, string>;
        seenAuthHeaders.push(headers["Authorization"] ?? "");
        return new Response(
          JSON.stringify({
            data: {
              creator_user_id: "user_secret_id",
              hash: "deadbeefhash",
              is_free_tier: false,
              is_provisioning_key: false,
              label: `secret-label-${FAKE_SECRET}`,
              limit: 25,
              limit_remaining: 18.5,
              limit_reset: "monthly",
              usage: 6.5,
              usage_daily: 1.25,
              usage_monthly: 6.5,
              usage_weekly: 3.1,
            },
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      },
    });
    assert.equal(seenAuthHeaders[0], `Bearer ${FAKE_SECRET}`);
    assert.equal(okResult.ok, true);
    assert.equal(okResult.status, "ok");
    assert.equal(okResult.limitUsd, 25);
    assert.equal(okResult.limitRemainingUsd, 18.5);
    assert.equal(okResult.limitReset, "monthly");
    assert.equal(okResult.usageUsd, 6.5);
    assert.equal(okResult.usageDailyUsd, 1.25);
    assert.equal(okResult.usageWeeklyUsd, 3.1);
    assert.equal(okResult.usageMonthlyUsd, 6.5);
    assert.equal(okResult.isFreeTier, false);
    assert.equal(okResult.isProvisioningKey, false);
    const serialized = JSON.stringify(okResult);
    assert.equal(serialized.includes(FAKE_SECRET), false);
    assert.equal(serialized.includes("deadbeefhash"), false);
    assert.equal(serialized.includes("user_secret_id"), false);
    assert.equal(serialized.includes("secret-label"), false);

    const exhausted = await checkOpenRouterKeyStatus(fixture.ctx, {
      fetchImplementation: async () =>
        new Response(
          JSON.stringify({
            data: {
              label: FAKE_SECRET,
              limit: 10,
              limit_remaining: 0,
              usage: 10,
            },
          }),
          { status: 200 },
        ),
    });
    assert.equal(exhausted.ok, false);
    assert.equal(exhausted.status, "limit_exhausted");
    assert.equal(exhausted.diagnostic?.category, "http_402");
    assert.equal(JSON.stringify(exhausted).includes(FAKE_SECRET), false);

    const auth401 = await checkOpenRouterKeyStatus(fixture.ctx, {
      fetchImplementation: async () =>
        new Response(`bad key ${FAKE_SECRET}`, { status: 401 }),
    });
    assert.equal(auth401.status, "auth_rejected");
    assert.equal(auth401.diagnostic?.httpStatus, 401);
    assert.equal(JSON.stringify(auth401).includes(FAKE_SECRET), false);

    const forbidden403 = await checkOpenRouterKeyStatus(fixture.ctx, {
      fetchImplementation: async () =>
        new Response(`forbidden ${FAKE_SECRET}`, { status: 403 }),
    });
    assert.equal(forbidden403.status, "forbidden");
    assert.equal(forbidden403.diagnostic?.httpStatus, 403);

    const rate429 = await checkOpenRouterKeyStatus(fixture.ctx, {
      fetchImplementation: async () =>
        new Response("slow down", {
          headers: { "retry-after": "15" },
          status: 429,
        }),
    });
    assert.equal(rate429.status, "rate_limited");
    assert.equal(rate429.diagnostic?.retryAfterSeconds, 15);

    const offline = await checkOpenRouterKeyStatus(fixture.ctx, {
      fetchImplementation: async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("ENOTFOUND openrouter.ai"), {
            code: "ENOTFOUND",
          }),
        });
      },
    });
    assert.equal(offline.status, "offline");
    assert.equal(offline.diagnostic?.category, "offline");
    assert.equal(offline.diagnostic?.dispatched, false);
  } finally {
    fixture.close();
  }
});
