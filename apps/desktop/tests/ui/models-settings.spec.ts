import { expect, test } from "@playwright/test";

function mockModelsSettingsBridge() {
  const providerRefreshCalls: Array<string | undefined> = [];
  const setDefaultCalls: Array<{ model: string; providerId: string }> = [];
  const catalogueExcludedCalls: Array<{
    defaultModelId?: string;
    excludedModelIds: string[];
  }> = [];
  let catalogueRefreshCalls = 0;
  const searchCalls: Array<Record<string, unknown>> = [];
  const orchestrateSetCalls: Array<Record<string, unknown>> = [];
  const unknownPriceSetCalls: boolean[] = [];
  let allowUnknownPricedModels = false;

  let profiles = [
    {
      configured: true,
      configuredDefaultModel: "gpt-5",
      endpoint: "https://api.openai.com/v1/chat/completions",
      guidance: {
        capabilities: ["chat"],
        description: "OpenAI flagship and fast models.",
        recommendedFor: "Everyday coding, analysis, and writing.",
      },
      id: "openai",
      local: false,
      model: "gpt-5",
      models: ["gpt-5", "gpt-5-mini"],
      provider: "OpenAI",
      requiresCredential: true,
    },
    {
      configured: true,
      configuredDefaultModel: "anthropic/claude-sonnet-4",
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      guidance: {
        capabilities: ["chat"],
        description: "Multi-provider router.",
        recommendedFor: "Access to hundreds of models with one key.",
      },
      id: "openrouter",
      local: false,
      model: "anthropic/claude-sonnet-4",
      models: ["anthropic/claude-sonnet-4", "openai/gpt-5"],
      modelsFetchedAt: "2026-12-01T10:00:00.000Z",
      provider: "OpenRouter",
      requiresCredential: true,
    },
  ];

  const catalogueModels = [
    {
      author: "anthropic",
      availability: "available",
      completionPerMillionTokens: 15,
      contextTokens: 200_000,
      displayName: "Claude Sonnet 4",
      modelId: "anthropic/claude-sonnet-4",
      promptPerMillionTokens: 3,
      selected: true,
      supportsImageInput: true,
      supportsReasoning: true,
      supportsStructuredOutput: true,
      supportsToolCalling: true,
    },
    {
      author: "openai",
      availability: "available",
      completionPerMillionTokens: 10,
      contextTokens: 128_000,
      displayName: "GPT-5",
      modelId: "openai/gpt-5",
      promptPerMillionTokens: 2.5,
      selected: false,
      supportsImageInput: true,
      supportsReasoning: true,
      supportsStructuredOutput: true,
      supportsToolCalling: true,
    },
    {
      author: "deepseek",
      availability: "available",
      completionPerMillionTokens: 2.19,
      contextTokens: 128_000,
      displayName: "DeepSeek R1",
      modelId: "deepseek/deepseek-r1",
      promptPerMillionTokens: 0.55,
      selected: false,
      supportsImageInput: false,
      supportsReasoning: true,
      supportsStructuredOutput: false,
      supportsToolCalling: false,
    },
    {
      author: "legacy",
      availability: "deprecated",
      completionPerMillionTokens: 1,
      contextTokens: 32_000,
      displayName: "Legacy Retired Model",
      modelId: "legacy/retired-v1",
      promptPerMillionTokens: 0.2,
      selected: true,
      supportsImageInput: false,
      supportsReasoning: false,
      supportsStructuredOutput: false,
      supportsToolCalling: false,
    },
    ...Array.from({ length: 210 }, (_, idx) => ({
      author: "community",
      availability: "available",
      completionPerMillionTokens: 0.5,
      contextTokens: 64_000,
      displayName: `Community Model ${idx + 1}`,
      modelId: `community/model-${idx + 1}`,
      promptPerMillionTokens: 0.1,
      selected: false,
      supportsImageInput: idx % 3 === 0,
      supportsReasoning: idx % 5 === 0,
      supportsStructuredOutput: true,
      supportsToolCalling: idx % 2 === 0,
    })),
  ];

  let excludedOpenRouterIds: string[] = [];
  let defaultOpenRouterModelId = "anthropic/claude-sonnet-4";
  let retiredSelections = ["legacy/retired-v1"];
  let catalogueFresh = false;
  let catalogueFetchedAt = "2026-12-01T10:00:00.000Z";

  const orchestrateModels = [
    {
      label: "Claude Sonnet 4",
      model: "claude-sonnet-4",
      providerId: "anthropic",
      tier: "flagship",
    },
    {
      label: "Qwen3 8B",
      model: "qwen3:8b",
      providerId: "ollama",
      tier: "fast",
    },
    {
      label: "GPT-5",
      model: "gpt-5",
      providerId: "openai",
      tier: "flagship",
    },
  ];
  let orchestrateRoutes: {
    architect?: { locked?: boolean; model: string; providerId: string };
    background?: { locked?: boolean; model: string; providerId: string };
    cloudEscalation?: { locked?: boolean; model: string; providerId: string };
    localWorker?: { locked?: boolean; model: string; providerId: string };
    repair?: { locked?: boolean; model: string; providerId: string };
    reviewer?: { locked?: boolean; model: string; providerId: string };
  } = {};
  let workforcePolicy = {
    version: 1 as const,
    taskBudgetEnabled: false,
    maxTaskBudgetUsd: 1.0,
    autoEscalate: true,
    parallelExecution: true,
    autoStartSmallPlanUsd: 0.25,
    currencyDisplay: "USD" as "GBP" | "USD",
  };
  let concurrency: "auto" | number = "auto";
  const workforcePolicyCalls: Array<Record<string, unknown>> = [];
  const concurrencyCalls: Array<"auto" | number> = [];

  function buildProviderState() {
    const active = profiles[0];
    return {
      configured: true,
      endpoint: active.endpoint,
      model: active.configuredDefaultModel ?? active.model,
      profiles,
      provider: active.provider,
      researchConfigured: false,
    };
  }

  function buildCatalogueView() {
    const excludedSet = new Set(excludedOpenRouterIds);
    const activeIds = catalogueModels
      .filter(
        (entry) =>
          entry.availability === "available" && !excludedSet.has(entry.modelId),
      )
      .map((entry) => entry.modelId);
    return {
      defaultModelId: defaultOpenRouterModelId,
      excludedModelIds: excludedOpenRouterIds,
      fetchedAt: catalogueFetchedAt,
      fresh: catalogueFresh,
      models: catalogueModels.map((entry) => ({
        ...entry,
        excluded: excludedSet.has(entry.modelId),
        selected:
          entry.availability === "available" && !excludedSet.has(entry.modelId),
      })),
      providerId: "openrouter",
      retiredSelections: retiredSelections.filter((id) => !excludedSet.has(id)),
      selectedModelIds: activeIds,
    };
  }

  (window as unknown as Record<string, unknown>).__modelsProbes = () => ({
    catalogueExcludedCalls,
    catalogueRefreshCalls,
    concurrencyCalls,
    orchestrateSetCalls,
    providerRefreshCalls,
    searchCalls,
    setDefaultCalls,
    unknownPriceSetCalls,
    workforcePolicyCalls,
  });

  Object.defineProperty(window, "teyrin", {
    configurable: true,
    value: {
      models: {
        catalogue: async () => buildCatalogueView(),
        confidentialAccess: {
          get: async () => ({ allowedProviders: [], providers: [] }),
          set: async () => ({ allowedProviders: [], providers: [] }),
        },
        listLocalClis: async () => [],
        refresh: async () => {
          catalogueRefreshCalls += 1;
          catalogueFresh = true;
          catalogueFetchedAt = "2026-12-02T16:00:00.000Z";
          return buildCatalogueView();
        },
        refreshProvider: async (providerId?: string) => {
          providerRefreshCalls.push(providerId);
          profiles = profiles.map((profile) => {
            if (providerId && profile.id !== providerId) return profile;
            if (profile.id === "openai") {
              return {
                ...profile,
                models: ["gpt-5", "gpt-5-mini", "gpt-5.1-codex"],
                modelsFetchedAt: "2026-12-02T16:05:00.000Z",
              };
            }
            return {
              ...profile,
              modelsFetchedAt: "2026-12-02T16:05:00.000Z",
            };
          });
          return buildProviderState();
        },
        scorecard: async () => [],
        search: async (filters: {
          query?: string;
          requiresImageInput?: boolean;
          requiresReasoning?: boolean;
          requiresToolCalling?: boolean;
        }) => {
          searchCalls.push(filters);
          const needle = (filters.query ?? "").trim().toLowerCase();
          return buildCatalogueView().models.filter((entry) => {
            if (filters.requiresToolCalling && !entry.supportsToolCalling) {
              return false;
            }
            if (filters.requiresImageInput && !entry.supportsImageInput) {
              return false;
            }
            if (filters.requiresReasoning && !entry.supportsReasoning) {
              return false;
            }
            if (!needle) return true;
            return (
              entry.displayName.toLowerCase().includes(needle) ||
              entry.modelId.toLowerCase().includes(needle) ||
              entry.author.toLowerCase().includes(needle)
            );
          });
        },
        searchPage: async (filters: {
          includeExcluded?: boolean;
          limit?: number;
          offset?: number;
          query?: string;
          requiresImageInput?: boolean;
          requiresReasoning?: boolean;
          requiresToolCalling?: boolean;
        }) => {
          searchCalls.push(filters);
          const excludedSet = new Set(excludedOpenRouterIds);
          const needle = (filters.query ?? "").trim().toLowerCase();
          const matched = buildCatalogueView().models.filter((entry) => {
            if (
              filters.includeExcluded === false &&
              excludedSet.has(entry.modelId)
            ) {
              return false;
            }
            if (filters.requiresToolCalling && !entry.supportsToolCalling) {
              return false;
            }
            if (filters.requiresImageInput && !entry.supportsImageInput) {
              return false;
            }
            if (filters.requiresReasoning && !entry.supportsReasoning) {
              return false;
            }
            if (!needle) return true;
            return (
              entry.displayName.toLowerCase().includes(needle) ||
              entry.modelId.toLowerCase().includes(needle) ||
              entry.author.toLowerCase().includes(needle)
            );
          });
          const offset = filters.offset ?? 0;
          const limit = filters.limit ?? 100;
          const slice = matched.slice(offset, offset + limit);
          return {
            hasMore: offset + slice.length < matched.length,
            items: slice,
            limit,
            offset,
            total: matched.length,
          };
        },
        setExcluded: async (input: {
          defaultModelId?: string;
          excludedModelIds: string[];
        }) => {
          catalogueExcludedCalls.push(input);
          excludedOpenRouterIds = [...input.excludedModelIds];
          if (input.defaultModelId) {
            defaultOpenRouterModelId = input.defaultModelId;
          }
          retiredSelections = retiredSelections.filter(
            (id) => !excludedOpenRouterIds.includes(id),
          );
          return buildCatalogueView();
        },
        select: async (input: {
          defaultModelId?: string;
          modelIds: string[];
        }) => {
          defaultOpenRouterModelId =
            input.defaultModelId ?? input.modelIds[0] ?? "";
          return buildCatalogueView();
        },
        setAutoRoutingMode: async () => ({
          autoRoutingMode: "balanced",
          kinds: [{ kind: "coding", label: "Coding & debugging" }],
          models: orchestrateModels,
          table: {},
        }),
        setProviderDefaultModel: async (input: {
          model: string;
          providerId: string;
        }) => {
          setDefaultCalls.push(input);
          profiles = profiles.map((profile) =>
            profile.id === input.providerId
              ? {
                  ...profile,
                  configuredDefaultModel: input.model,
                  model: input.model,
                }
              : profile,
          );
          return buildProviderState();
        },
        getWorkforcePolicy: async () => workforcePolicy,
        setWorkforcePolicy: async (patch: Record<string, unknown>) => {
          workforcePolicyCalls.push(patch);
          workforcePolicy = {
            ...workforcePolicy,
            ...patch,
          };
          return workforcePolicy;
        },
      },
      orchestrate: {
        getRoutes: async () => ({
          allowUnknownPricedModels,
          concurrency,
          models: orchestrateModels,
          routes: orchestrateRoutes,
        }),
        setConcurrency: async (value: "auto" | number) => {
          concurrencyCalls.push(value);
          concurrency = value;
          return {
            allowUnknownPricedModels,
            concurrency,
            models: orchestrateModels,
            routes: orchestrateRoutes,
          };
        },
        setUnknownPriceModels: async (enabled: boolean) => {
          unknownPriceSetCalls.push(enabled);
          allowUnknownPricedModels = enabled;
          return {
            allowUnknownPricedModels,
            concurrency,
            models: orchestrateModels,
            routes: orchestrateRoutes,
          };
        },
        setRoutes: async (next: {
          architect?: {
            locked?: boolean;
            model: string;
            providerId: string;
          } | null;
          background?: {
            locked?: boolean;
            model: string;
            providerId: string;
          } | null;
          cloudEscalation?: {
            locked?: boolean;
            model: string;
            providerId: string;
          } | null;
          localWorker?: {
            locked?: boolean;
            model: string;
            providerId: string;
          } | null;
          repair?: {
            locked?: boolean;
            model: string;
            providerId: string;
          } | null;
          reviewer?: {
            locked?: boolean;
            model: string;
            providerId: string;
          } | null;
        }) => {
          orchestrateSetCalls.push(next);
          orchestrateRoutes = {
            ...(next.architect ? { architect: next.architect } : {}),
            ...(next.background ? { background: next.background } : {}),
            ...(next.localWorker ? { localWorker: next.localWorker } : {}),
            ...(next.repair ? { repair: next.repair } : {}),
            ...(next.cloudEscalation
              ? { cloudEscalation: next.cloudEscalation }
              : {}),
            ...(next.reviewer ? { reviewer: next.reviewer } : {}),
          };
          return {
            allowUnknownPricedModels,
            concurrency,
            models: orchestrateModels,
            routes: orchestrateRoutes,
          };
        },
      },
      provider: {
        getState: async () => buildProviderState(),
      },
      routes: {
        get: async () => ({
          autoRoutingMode: "balanced",
          kinds: [{ kind: "coding", label: "Coding & debugging" }],
          models: orchestrateModels,
          table: {},
        }),
        set: async () => ({
          autoRoutingMode: "balanced",
          kinds: [{ kind: "coding", label: "Coding & debugging" }],
          models: orchestrateModels,
          table: {},
        }),
      },
    },
  });
}

test("keys for AI models: check for new ones, choose a model, and find your own server under more", async ({
  page,
}) => {
  await page.addInitScript(mockModelsSettingsBridge);
  await page.goto("/");

  await page.getByRole("button", { name: "Settings", exact: true }).click();

  const keys = page.getByRole("region", { name: "Keys for AI models" });
  await expect(keys).toBeVisible();
  const server = page.getByRole("heading", { name: "Your own model server" });
  await expect(server).toBeHidden();
  await page.getByText("More keys and your own model server").click();
  await expect(server).toBeVisible();

  await keys.getByRole("button", { name: "More actions for OpenAI" }).click();
  await expect(page.getByRole("menu")).toContainText("Not checked yet");
  await page.getByRole("menuitem", { name: /Check for new models/u }).click();
  const model = keys.getByLabel("OpenAI model");
  await model.selectOption("gpt-5.1-codex");
  await expect(model).toHaveValue("gpt-5.1-codex");

  await keys.getByRole("button", { name: "Check for new models" }).click();

  const probes = await page.evaluate(() =>
    (
      window as unknown as {
        __modelsProbes: () => {
          providerRefreshCalls: Array<string | undefined>;
          setDefaultCalls: Array<{ model: string; providerId: string }>;
        };
      }
    ).__modelsProbes(),
  );
  expect(probes.providerRefreshCalls).toEqual(["openai", undefined]);
  expect(probes.setDefaultCalls).toEqual([
    { model: "gpt-5.1-codex", providerId: "openai" },
  ]);
});

test("the OpenRouter list warns about retired models, searches, hides, undoes and saves", async ({
  page,
}) => {
  await page.addInitScript(mockModelsSettingsBridge);
  await page.goto("/");

  await page.getByRole("button", { name: "Settings", exact: true }).click();

  const card = page.getByRole("region", { name: "OpenRouter models" });
  await expect(card).toContainText("213 to choose from");
  await expect(card).toContainText("This list is getting old.");
  await expect(card.getByRole("alert")).toContainText("legacy/retired-v1");
  // Nothing to save yet, and the long list stays folded until it is wanted.
  await expect(card.getByRole("button", { name: "Save changes" })).toHaveCount(
    0,
  );
  const list = card.getByRole("list", { name: "OpenRouter models" });
  await expect(list).toBeHidden();
  await card.getByText("Choose which models you see").click();
  await expect(list).toBeVisible();

  // Only the rows near the view are drawn, even with over 200 models.
  const drawn = await list.getByRole("listitem").count();
  expect(drawn).toBeGreaterThan(0);
  expect(drawn).toBeLessThan(30);

  await card.getByRole("button", { name: "Check for new models" }).click();
  await expect(card).not.toContainText("This list is getting old.");
  await card.getByRole("button", { name: /^Show more/u }).click();

  await card.getByRole("button", { name: "Uses tools" }).click();
  await card.getByLabel("Search OpenRouter models").fill("gpt-5");
  await expect(list.getByText("GPT-5", { exact: true })).toBeVisible();
  await expect(list.getByText("DeepSeek R1")).toHaveCount(0);

  // Hide one model and the retired one, choose another usual model, save.
  await card.getByLabel("Search OpenRouter models").fill("");
  await card.getByRole("button", { name: "Uses tools" }).click();
  await list.getByRole("switch", { name: "Show DeepSeek R1" }).click();
  await card.getByRole("button", { name: "Undo" }).click();
  await expect(
    list.getByRole("switch", { name: "Show DeepSeek R1" }),
  ).toBeChecked();
  await list.getByRole("switch", { name: "Show DeepSeek R1" }).click();
  await card.getByRole("button", { name: "Hide them" }).click();
  await card.getByLabel("Usual OpenRouter model").selectOption("openai/gpt-5");
  await card.getByRole("button", { name: "Save changes" }).click();

  await expect(card).toContainText(
    "Saved. 212 models to choose from, 2 hidden.",
  );
  await expect(card.getByRole("alert")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Save changes" })).toHaveCount(
    0,
  );

  const probes = await page.evaluate(() =>
    (
      window as unknown as {
        __modelsProbes: () => {
          catalogueExcludedCalls: Array<{
            defaultModelId?: string;
            excludedModelIds: string[];
          }>;
          catalogueRefreshCalls: number;
          searchCalls: Array<Record<string, unknown>>;
        };
      }
    ).__modelsProbes(),
  );
  expect(probes.catalogueRefreshCalls).toBe(1);
  expect(probes.searchCalls.length).toBeGreaterThanOrEqual(2);
  expect(probes.catalogueExcludedCalls).toEqual([
    {
      defaultModelId: "openai/gpt-5",
      excludedModelIds: ["deepseek/deepseek-r1", "legacy/retired-v1"],
    },
  ]);
});

test("Which model does what: simple choices first, big jobs and finer control folded away", async ({
  page,
}) => {
  await page.addInitScript(mockModelsSettingsBridge);
  await page.goto("/");

  await page.getByRole("button", { name: "Settings", exact: true }).click();

  await page
    .getByRole("group", { name: "Models & Keys sections" })
    .getByRole("button", { name: "Which model does what" })
    .click();

  for (const label of [
    "Balanced",
    "Best quality",
    "Lowest cost",
    "My subscriptions first",
    "Only on this computer",
  ]) {
    await expect(
      page.getByRole("radio", { name: new RegExp(`^${label}`, "u") }),
    ).toBeVisible();
  }
  await expect(page.getByRole("radio", { name: /^Fastest/u })).toBeHidden();

  // Three everyday roles; the rest stay folded away.
  const roles = page.getByRole("region", { name: "Your models" });
  for (const role of ["Main model", "Quick jobs", "Backup"]) {
    await expect(roles.getByLabel(role, { exact: true })).toHaveValue("");
  }
  await expect(roles.getByLabel("Checker")).toHaveCount(0);

  await roles
    .getByLabel("Main model", { exact: true })
    .selectOption("ollama|qwen3:8b");
  await roles
    .getByLabel("Quick jobs", { exact: true })
    .selectOption("ollama|qwen3:8b");
  await roles
    .getByLabel("Backup", { exact: true })
    .selectOption("openai|gpt-5");
  const only = roles.getByLabel("Only ever use this for Main model");
  await only.check();
  await expect(only).toBeChecked();

  await roles.getByText("Big jobs", { exact: true }).click();
  await roles.getByLabel("Helpers at once").selectOption("4");
  await expect(roles.getByLabel("Most one job can cost")).toHaveCount(0);
  await roles
    .getByRole("switch", { name: "Limit what one job can cost" })
    .click();
  await roles.getByLabel("Currency").selectOption("GBP");
  await roles.getByLabel("Most one job can cost").fill("3.50");
  await roles.getByLabel("Most one job can cost").press("Enter");
  await roles.getByRole("switch", { name: "Get more help when stuck" }).click();
  await roles
    .getByRole("switch", { name: "Work on several parts at once" })
    .click();

  await page.getByText("More control", { exact: true }).click();
  const helpers = page.getByRole("region", { name: "Helpers on big jobs" });
  await expect(helpers).toContainText(
    "Local-only chats never use a cloud model, whatever you pick here.",
  );
  await helpers
    .getByLabel("Planner", { exact: true })
    .selectOption("anthropic|claude-sonnet-4");
  await helpers
    .getByLabel("Checker", { exact: true })
    .selectOption("openai|gpt-5");
  await helpers
    .getByLabel("Fixer", { exact: true })
    .selectOption("ollama|qwen3:8b");
  await expect(helpers.getByRole("status")).toHaveText("Saved.");

  await helpers
    .getByRole("switch", { name: "Use models with no listed price" })
    .click();
  await expect(helpers).toContainText(
    "Saved. Models with no listed price can be used.",
  );

  const probes = await page.evaluate(() =>
    (
      window as unknown as {
        __modelsProbes: () => {
          concurrencyCalls: Array<"auto" | number>;
          orchestrateSetCalls: Array<Record<string, unknown>>;
          unknownPriceSetCalls: boolean[];
          workforcePolicyCalls: Array<Record<string, unknown>>;
        };
      }
    ).__modelsProbes(),
  );
  expect(probes.unknownPriceSetCalls).toEqual([true]);
  expect(probes.concurrencyCalls).toEqual([4]);
  expect(probes.workforcePolicyCalls).toEqual(
    expect.arrayContaining([
      { taskBudgetEnabled: true },
      { currencyDisplay: "GBP" },
      { maxTaskBudgetUsd: 3.5 },
      { autoEscalate: false },
      { parallelExecution: false },
    ]),
  );
  expect(probes.orchestrateSetCalls.at(-1)).toEqual({
    architect: { model: "claude-sonnet-4", providerId: "anthropic" },
    background: { model: "qwen3:8b", providerId: "ollama" },
    cloudEscalation: { model: "gpt-5", providerId: "openai" },
    localWorker: {
      locked: true,
      model: "qwen3:8b",
      providerId: "ollama",
    },
    repair: { model: "qwen3:8b", providerId: "ollama" },
    reviewer: { model: "gpt-5", providerId: "openai" },
  });
});

test("the model pages never scroll sideways at 944x615, light or dark", async ({
  page,
}) => {
  await page.setViewportSize({ width: 944, height: 615 });
  await page.addInitScript(mockModelsSettingsBridge);
  await page.goto("/");

  await page.getByRole("button", { name: "Settings", exact: true }).click();

  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((nextTheme) => {
      document.documentElement.setAttribute("data-theme", nextTheme);
    }, theme);

    await page
      .getByRole("group", { name: "Models & Keys sections" })
      .getByRole("button", { name: "Models" })
      .click();
    await expect(
      page.getByRole("region", { name: "OpenRouter models" }),
    ).toBeVisible();

    const modelsOverflow = await page.evaluate(() => {
      const scrollEl = document.querySelector(".settings-page-scroll");
      return scrollEl ? scrollEl.scrollWidth - scrollEl.clientWidth : 999;
    });
    expect(modelsOverflow).toBeLessThanOrEqual(1);

    await page
      .getByRole("group", { name: "Models & Keys sections" })
      .getByRole("button", { name: "Which model does what" })
      .click();
    const more = page.getByTestId("routing-more-control");
    if (!(await more.evaluate((el) => (el as HTMLDetailsElement).open))) {
      await more.locator(":scope > summary").click();
    }
    await expect(
      page.getByRole("region", { name: "Helpers on big jobs" }),
    ).toBeVisible();

    const routingOverflow = await page.evaluate(() => {
      const scrollEl = document.querySelector(".settings-page-scroll");
      return scrollEl ? scrollEl.scrollWidth - scrollEl.clientWidth : 999;
    });
    expect(routingOverflow).toBeLessThanOrEqual(1);
  }
});
