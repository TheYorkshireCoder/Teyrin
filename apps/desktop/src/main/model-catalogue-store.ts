import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ModelRole } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import type {
  CatalogueSearchFilters,
  FetchCatalogueOptions,
  FetchModelsDevCatalogueOptions,
  MODEL_CATALOGUE_SCHEMA_VERSION,
  MODELS_DEV_CATALOGUE_SCHEMA_VERSION,
  REVIEWED_MODEL_CATALOGUE_V1,
  ModelCatalogueV1,
  ModelCapability,
  ModelDataPolicy,
  ModelsDevCapabilityRegistrationOptions,
  ModelsDevCatalogueV1,
  ModelsDevEligibilityEnvelopeV1,
  ModelsDevModelV1,
  ModelsDevProviderClassificationV1,
  catalogueCapabilities,
  classifyProviderModelsFromModelsDev,
  fetchModelsDevCatalogue,
  fetchOpenRouterCatalogue,
  isCatalogueFresh,
  isModelsDevCatalogueFresh,
  modelsDevCapabilities,
  resolveModelsDevModel,
  searchCatalogue,
} from "@teyrin/model-fabric" with { "resolution-mode": "import" };

import {
  type ProviderFailureCategoryV1,
  classifyProviderFailure,
  redactDiagnosticText,
} from "./chat-diagnostics.js";

/** Exactly the model-fabric surface this store loads at runtime. */
interface ModelFabric {
  readonly MODEL_CATALOGUE_SCHEMA_VERSION: typeof MODEL_CATALOGUE_SCHEMA_VERSION;
  readonly MODELS_DEV_CATALOGUE_SCHEMA_VERSION: typeof MODELS_DEV_CATALOGUE_SCHEMA_VERSION;
  readonly REVIEWED_MODEL_CATALOGUE_V1: typeof REVIEWED_MODEL_CATALOGUE_V1;
  readonly catalogueCapabilities: typeof catalogueCapabilities;
  readonly classifyProviderModelsFromModelsDev: typeof classifyProviderModelsFromModelsDev;
  readonly fetchModelsDevCatalogue: typeof fetchModelsDevCatalogue;
  readonly fetchOpenRouterCatalogue: typeof fetchOpenRouterCatalogue;
  readonly isCatalogueFresh: typeof isCatalogueFresh;
  readonly isModelsDevCatalogueFresh: typeof isModelsDevCatalogueFresh;
  readonly modelsDevCapabilities: typeof modelsDevCapabilities;
  readonly resolveModelsDevModel: typeof resolveModelsDevModel;
  readonly searchCatalogue: typeof searchCatalogue;
}

/** Matches createOpenRouterProviderDefinition's dispatch bound. */
const MAX_PERMITTED_MODELS = 2_000;
const DEFAULT_SEARCH_PAGE_LIMIT = 50;
const MAX_SEARCH_PAGE_LIMIT = 200;
const STORE_VERSION = "model-catalogue-store-v1" as const;
const MODELS_DEV_STORE_VERSION = "models-dev-catalogue-store-v1" as const;

function isSafeOpenRouterModelId(value: string): boolean {
  return (
    value.length <= 256 &&
    /^~?[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u.test(value) &&
    !value.includes("..") &&
    !value.includes("//")
  );
}

export interface CatalogueEncryption {
  available(): boolean;
  decrypt(value: Buffer): string;
  encrypt(value: string): Buffer;
}

/** The renderer-safe projection. It carries no credential and no ETag. */
export interface CatalogueModelViewV1 {
  readonly author: string;
  readonly availability: "available" | "deprecated" | "unavailable";
  readonly contextTokens?: number;
  readonly displayName: string;
  readonly excluded?: boolean;
  readonly modelId: string;
  /** Omitted when the provider did not quote a readable price. */
  readonly promptPerMillionTokens?: number;
  readonly completionPerMillionTokens?: number;
  readonly selected: boolean;
  readonly supportsImageInput: boolean;
  readonly supportsReasoning: boolean;
  readonly supportsStructuredOutput: boolean;
  readonly supportsToolCalling: boolean;
}

export type CatalogueFreshnessProvenanceV1 =
  "fresh" | "cached" | "public_fallback";

export interface CatalogueRefreshErrorV1 {
  readonly at: string;
  readonly category: ProviderFailureCategoryV1;
  readonly httpStatus?: number;
  readonly reason: string;
  readonly remedy: string;
}

/**
 * Returns whether a catalogue freshness provenance may mark live generation
 * as healthy. Public fallback and cached lists MUST NEVER mark live
 * generation as healthy; even a fresh catalogue listing alone does not verify
 * live generation credits or inference availability.
 */
export function catalogueProvenanceMarksLiveGenerationHealthy(
  provenance: CatalogueFreshnessProvenanceV1,
): boolean {
  if (provenance === "public_fallback" || provenance === "cached") {
    return false;
  }
  return false;
}

export interface CatalogueViewV1 {
  readonly ceiling?: number;
  readonly defaultModelId?: string;
  readonly excludedModelIds?: readonly string[];
  readonly fetchedAt?: string;
  readonly fresh: boolean;
  readonly lastRefreshAttemptAt?: string;
  readonly lastRefreshError?: CatalogueRefreshErrorV1;
  /** Always false for public fallback and cached lists; catalogue fetches alone never verify live generation. */
  readonly liveGenerationHealthy: boolean;
  readonly models: readonly CatalogueModelViewV1[];
  readonly provenance: CatalogueFreshnessProvenanceV1;
  readonly providerId: "openrouter";
  readonly selectedModelIds: readonly string[];
  /** Selected or pinned models the provider has since retired, so the UI can prompt. */
  readonly retiredSelections: readonly string[];
  readonly source?: "user_catalogue" | "public_catalogue";
  readonly totalCount?: number;
  readonly truncated?: boolean;
}

export interface CatalogueSearchPageV1 {
  readonly hasMore: boolean;
  readonly items: readonly CatalogueModelViewV1[];
  readonly limit: number;
  readonly offset: number;
  readonly total: number;
}

interface StoredCatalogueV1 {
  readonly catalogue?: ModelCatalogueV1;
  readonly defaultModelId?: string;
  readonly excludedModelIds?: readonly string[];
  readonly lastRefreshAttemptAt?: string;
  readonly lastRefreshError?: CatalogueRefreshErrorV1;
  readonly selectedModelIds: readonly string[];
  readonly version: typeof STORE_VERSION;
}

interface StoredModelsDevCatalogueV1 {
  readonly catalogue?: ModelsDevCatalogueV1;
  readonly version: typeof MODELS_DEV_STORE_VERSION;
}

export interface ModelsDevStoreClassificationV1 {
  readonly catalogueFresh: boolean;
  readonly classification: ModelsDevProviderClassificationV1;
  readonly fetchedAt: string;
}

/**
 * Main-owned custody of a provider's model catalogue and the user's explicit
 * selection.
 *
 * The credential is read here, used for the request and never stored in, or
 * projected from, this store. The renderer receives only `CatalogueViewV1`.
 */
export class ModelCatalogueStore {
  readonly #directory: string;
  readonly #encryption: CatalogueEncryption;
  #fabric: Promise<ModelFabric> | undefined;
  readonly #fetchOptions: Pick<
    FetchCatalogueOptions,
    "fetchImplementation" | "now" | "ttlMs"
  >;
  readonly #modelsDevFetchOptions: Pick<
    FetchModelsDevCatalogueOptions,
    "fetchImplementation" | "now" | "ttlMs"
  >;

  constructor(options: {
    readonly directory: string;
    readonly encryption: CatalogueEncryption;
    readonly fetchImplementation?: FetchCatalogueOptions["fetchImplementation"];
    readonly modelsDevFetchImplementation?: FetchModelsDevCatalogueOptions["fetchImplementation"];
    readonly modelsDevTtlMs?: number;
    readonly now?: () => Date;
    readonly ttlMs?: number;
  }) {
    this.#directory = options.directory;
    this.#encryption = options.encryption;
    this.#fetchOptions = {
      ...(options.fetchImplementation
        ? { fetchImplementation: options.fetchImplementation }
        : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    };
    const modelsDevFetch =
      options.modelsDevFetchImplementation ?? options.fetchImplementation;
    this.#modelsDevFetchOptions = {
      ...(modelsDevFetch ? { fetchImplementation: modelsDevFetch } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.modelsDevTtlMs !== undefined
        ? { ttlMs: options.modelsDevTtlMs }
        : {}),
    };
  }

  /**
   * Refreshes from the provider, passing the previous ETag so an unchanged
   * catalogue costs one conditional request. A selection that the provider has
   * retired is preserved rather than silently dropped, so the user is asked
   * instead of being quietly rerouted. Preserves a redacted last refresh error
   * whenever the authenticated endpoint fails (including when falling back to
   * the public catalogue).
   */
  async refresh(apiKey: string): Promise<CatalogueViewV1> {
    const fabric = await this.#modelFabric();
    const stored = await this.#read();
    const attemptAt = (this.#fetchOptions.now?.() ?? new Date()).toISOString();
    let userCatalogueError: CatalogueRefreshErrorV1 | undefined;
    const baseFetch = this.#fetchOptions.fetchImplementation ?? fetch;
    const observingFetch: NonNullable<
      FetchCatalogueOptions["fetchImplementation"]
    > = async (input, init) => {
      const urlString =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const isUserEndpoint = urlString.includes("/api/v1/models/user");
      try {
        const response = await baseFetch(input, init);
        if (isUserEndpoint && !response.ok && response.status !== 304) {
          userCatalogueError = buildSafeRefreshError(
            Object.assign(
              new Error(
                `Provider request failed with status ${response.status}.`,
              ),
              {
                retryAfterMs: parseRetryAfterHeaderMs(
                  response.headers?.get("retry-after"),
                ),
                status: response.status,
              },
            ),
            attemptAt,
          );
        }
        return response;
      } catch (error) {
        if (isUserEndpoint) {
          userCatalogueError = buildSafeRefreshError(error, attemptAt);
        }
        throw error;
      }
    };
    try {
      const catalogue = await fabric.fetchOpenRouterCatalogue(apiKey, {
        ...this.#fetchOptions,
        fetchImplementation: observingFetch,
        ...(stored.catalogue ? { cached: stored.catalogue } : {}),
      });
      const fallbackError: CatalogueRefreshErrorV1 | undefined =
        catalogue.source === "public_catalogue"
          ? (userCatalogueError ?? {
              at: attemptAt,
              category: "unknown",
              reason:
                "OpenRouter's authenticated account catalogue was unavailable, so Teyrin fell back to the public model list.",
              remedy:
                "Check your OpenRouter key and connection, then refresh the catalogue. Public fallback never marks live generation as healthy.",
            })
          : undefined;
      const next: StoredCatalogueV1 = {
        catalogue,
        ...(stored.defaultModelId !== undefined
          ? { defaultModelId: stored.defaultModelId }
          : {}),
        ...(stored.excludedModelIds !== undefined
          ? { excludedModelIds: stored.excludedModelIds }
          : {}),
        lastRefreshAttemptAt: attemptAt,
        ...(fallbackError ? { lastRefreshError: fallbackError } : {}),
        selectedModelIds: stored.selectedModelIds,
        version: STORE_VERSION,
      };
      await this.#write(next);
      return this.#view(next, fabric);
    } catch (error) {
      const refreshError =
        userCatalogueError ?? buildSafeRefreshError(error, attemptAt);
      const next: StoredCatalogueV1 = {
        ...stored,
        lastRefreshAttemptAt: attemptAt,
        lastRefreshError: refreshError,
      };
      await this.#write(next).catch(() => undefined);
      throw error;
    }
  }

  async view(): Promise<CatalogueViewV1> {
    const fabric = await this.#modelFabric();
    return this.#view(await this.#read(), fabric);
  }

  /**
   * Reports whether the cached account catalogue can still be used for routing.
   * The freshness check stays in the main process so a renderer cannot make
   * expired provider metadata eligible by supplying its own value. A public
   * fallback list is never reported as fresh account metadata.
   */
  async isFresh(): Promise<boolean> {
    const fabric = await this.#modelFabric();
    const stored = await this.#read();
    return (
      stored.catalogue !== undefined &&
      stored.catalogue.source !== "public_catalogue" &&
      fabric.isCatalogueFresh(stored.catalogue, this.#fetchOptions.now?.())
    );
  }

  /** Whether the catalogue stays usable for at least this much longer. */
  async freshFor(milliseconds: number): Promise<boolean> {
    const fabric = await this.#modelFabric();
    const stored = await this.#read();
    const baseMs = this.#fetchOptions.now
      ? this.#fetchOptions.now().getTime()
      : Date.now();
    return (
      stored.catalogue !== undefined &&
      stored.catalogue.source !== "public_catalogue" &&
      fabric.isCatalogueFresh(stored.catalogue, new Date(baseMs + milliseconds))
    );
  }

  /**
   * The context window of one model, from the cached catalogue or the
   * reviewed built-in catalogue. Expired metadata is still a fair size hint:
   * it sizes a prompt, it does not make a model eligible.
   */
  async contextTokens(modelId: string): Promise<number | undefined> {
    const fabric = await this.#modelFabric();
    const stored = await this.#read();
    const directOrReviewed =
      stored.catalogue?.models.find((model) => model.modelId === modelId)
        ?.contextTokens ??
      fabric.REVIEWED_MODEL_CATALOGUE_V1.find(
        (model) => model.model === modelId,
      )?.contextTokens;
    if (directOrReviewed !== undefined) return directOrReviewed;
    const modelsDev = await this.modelsDevCatalogue().catch(() => undefined);
    if (!modelsDev) return undefined;
    for (const providerId of Object.keys(modelsDev.providers)) {
      const resolved = fabric.resolveModelsDevModel(
        modelsDev,
        providerId,
        modelId,
      );
      if (resolved?.contextTokens !== undefined) {
        return resolved.contextTokens;
      }
    }
    return undefined;
  }

  /**
   * Refreshes the public Models.dev metadata catalogue behind
   * `CapabilityProvenance` (`source: "provider_metadata"`). Uses conditional
   * ETag requests and sends no credentials.
   */
  async refreshModelsDev(): Promise<ModelsDevCatalogueV1> {
    const fabric = await this.#modelFabric();
    const stored = await this.#readModelsDev();
    const catalogue = await fabric.fetchModelsDevCatalogue({
      ...this.#modelsDevFetchOptions,
      ...(stored.catalogue ? { cached: stored.catalogue } : {}),
    });
    await this.#writeModelsDev({
      catalogue,
      version: MODELS_DEV_STORE_VERSION,
    });
    return catalogue;
  }

  async modelsDevCatalogue(): Promise<ModelsDevCatalogueV1 | undefined> {
    const stored = await this.#readModelsDev();
    return stored.catalogue;
  }

  async isModelsDevFresh(): Promise<boolean> {
    const fabric = await this.#modelFabric();
    const stored = await this.#readModelsDev();
    return (
      stored.catalogue !== undefined &&
      fabric.isModelsDevCatalogueFresh(
        stored.catalogue,
        this.#modelsDevFetchOptions.now?.(),
      )
    );
  }

  async modelsDevFreshFor(milliseconds: number): Promise<boolean> {
    const fabric = await this.#modelFabric();
    const stored = await this.#readModelsDev();
    const baseMs = this.#modelsDevFetchOptions.now
      ? this.#modelsDevFetchOptions.now().getTime()
      : Date.now();
    return (
      stored.catalogue !== undefined &&
      fabric.isModelsDevCatalogueFresh(
        stored.catalogue,
        new Date(baseMs + milliseconds),
      )
    );
  }

  async resolveModelsDevModel(
    providerId: string,
    modelId: string,
  ): Promise<ModelsDevModelV1 | undefined> {
    const fabric = await this.#modelFabric();
    const catalogue = await this.modelsDevCatalogue();
    if (!catalogue) return undefined;
    return fabric.resolveModelsDevModel(catalogue, providerId, modelId);
  }

  async classifyProviderModels(
    providerId: string,
    envelope: ModelsDevEligibilityEnvelopeV1,
    discoveredModelIds?: readonly string[],
  ): Promise<ModelsDevStoreClassificationV1 | undefined> {
    const fabric = await this.#modelFabric();
    const catalogue = await this.modelsDevCatalogue();
    if (!catalogue) return undefined;
    const catalogueFresh = fabric.isModelsDevCatalogueFresh(
      catalogue,
      this.#modelsDevFetchOptions.now?.(),
    );
    return {
      catalogueFresh,
      classification: fabric.classifyProviderModelsFromModelsDev(
        catalogue,
        providerId,
        envelope,
        discoveredModelIds,
      ),
      fetchedAt: catalogue.fetchedAt,
    };
  }

  async modelsDevPermittedCapabilities(
    input: ModelsDevCapabilityRegistrationOptions,
  ): Promise<readonly ModelCapability[]> {
    const fabric = await this.#modelFabric();
    const catalogue = await this.modelsDevCatalogue();
    if (
      !catalogue ||
      !fabric.isModelsDevCatalogueFresh(
        catalogue,
        this.#modelsDevFetchOptions.now?.(),
      )
    ) {
      return [];
    }
    return fabric.modelsDevCapabilities(catalogue, input);
  }

  /**
   * The model fabric is an ES module and Electron main is CommonJS, so it is
   * loaded once on demand rather than required at module scope.
   */
  async #modelFabric(): Promise<ModelFabric> {
    this.#fabric ??= import("@teyrin/model-fabric");
    return this.#fabric;
  }

  /**
   * Main-only capability projection for the selected OpenRouter models. A
   * catalogue is evidence only while its repository-defined freshness window is
   * valid; the renderer receives the separate safe view above.
   */
  async permittedCapabilities(input: {
    readonly dataPolicy: ModelDataPolicy;
    readonly roles: readonly ModelRole[];
  }): Promise<readonly ModelCapability[]> {
    const fabric = await this.#modelFabric();
    const stored = await this.#read();
    if (
      !stored.catalogue ||
      !fabric.isCatalogueFresh(stored.catalogue, this.#fetchOptions.now?.())
    ) {
      return [];
    }
    return fabric.catalogueCapabilities(stored.catalogue, {
      dataPolicy: input.dataPolicy,
      enabledModelIds: await this.permittedModelIds(),
      roles: input.roles,
    });
  }
  async search(
    filters: CatalogueSearchFilters,
  ): Promise<readonly CatalogueModelViewV1[]> {
    const fabric = await this.#modelFabric();
    const stored = await this.#read();
    if (!stored.catalogue) return [];
    const excluded = new Set(stored.excludedModelIds ?? []);
    return fabric
      .searchCatalogue(stored.catalogue, filters)
      .map((model) => this.#projectModel(model, excluded));
  }

  /**
   * Bounded paginated catalogue search so UI scrolling never slices or drops
   * valid account models after 64 entries.
   */
  async searchPaginated(
    filters: CatalogueSearchFilters & {
      readonly includeExcluded?: boolean;
      readonly limit?: number;
      readonly offset?: number;
    } = {},
  ): Promise<CatalogueSearchPageV1> {
    const fabric = await this.#modelFabric();
    const stored = await this.#read();
    const rawOffset = filters.offset;
    const rawLimit = filters.limit;
    const offset =
      typeof rawOffset === "number" &&
      Number.isInteger(rawOffset) &&
      rawOffset >= 0
        ? rawOffset
        : 0;
    const limit =
      typeof rawLimit === "number" &&
      Number.isInteger(rawLimit) &&
      rawLimit >= 1
        ? Math.min(rawLimit, MAX_SEARCH_PAGE_LIMIT)
        : DEFAULT_SEARCH_PAGE_LIMIT;
    if (!stored.catalogue) {
      return { hasMore: false, items: [], limit, offset, total: 0 };
    }
    const excluded = new Set(stored.excludedModelIds ?? []);
    const matched = fabric
      .searchCatalogue(stored.catalogue, filters)
      .filter(
        (model) =>
          filters.includeExcluded !== false || !excluded.has(model.modelId),
      );
    const slice = matched.slice(offset, offset + limit);
    return {
      hasMore: offset + slice.length < matched.length,
      items: slice.map((model) => this.#projectModel(model, excluded)),
      limit,
      offset,
      total: matched.length,
    };
  }

  /**
   * Persists explicit manual exclusions for OpenRouter without requiring
   * individual per-model opt-in. Any newly discovered model remains
   * automatically available unless excluded here.
   */
  async setExcludedModels(
    excludedModelIds: unknown,
    defaultModelId?: unknown,
  ): Promise<CatalogueViewV1> {
    if (
      !Array.isArray(excludedModelIds) ||
      excludedModelIds.some((value) => typeof value !== "string")
    ) {
      throw new TypeError("Excluded model ids must be a list of model ids.");
    }
    const stored = await this.#read();
    if (!stored.catalogue) {
      throw new TypeError(
        "The provider catalogue must be retrieved before models are excluded.",
      );
    }
    const known = new Set(
      stored.catalogue.models.map((model) => model.modelId),
    );
    const previouslyExcluded = new Set(stored.excludedModelIds ?? []);
    const rawExcluded = [
      ...new Set(excludedModelIds as readonly string[]),
    ].sort();
    const excluded: string[] = [];
    for (const modelId of rawExcluded) {
      if (!known.has(modelId)) {
        // Silently prune models that were previously excluded and later removed
        // from the upstream catalogue so saving updated exclusions never fails.
        if (previouslyExcluded.has(modelId)) continue;
        throw new TypeError("An excluded model is not in this catalogue.");
      }
      excluded.push(modelId);
    }
    const excludedSet = new Set(excluded);
    const allAvailable = stored.catalogue.models
      .filter(
        (model) =>
          model.availability === "available" &&
          !excludedSet.has(model.modelId) &&
          isSafeOpenRouterModelId(model.modelId),
      )
      .map((model) => model.modelId);
    if (allAvailable.length === 0) {
      throw new TypeError(
        `Between one and ${MAX_PERMITTED_MODELS} available models must remain enabled for this provider.`,
      );
    }
    let nextDefault = stored.defaultModelId;
    if (defaultModelId !== undefined) {
      if (
        typeof defaultModelId !== "string" ||
        !allAvailable.includes(defaultModelId)
      ) {
        throw new TypeError(
          "The default model must remain available and not excluded.",
        );
      }
      nextDefault = defaultModelId;
    }
    if (nextDefault !== undefined && !allAvailable.includes(nextDefault)) {
      nextDefault = undefined;
    }
    const boundedPermitted =
      nextDefault !== undefined && allAvailable.includes(nextDefault)
        ? [
            nextDefault,
            ...allAvailable.filter((modelId) => modelId !== nextDefault),
          ].slice(0, MAX_PERMITTED_MODELS)
        : allAvailable.slice(0, MAX_PERMITTED_MODELS);
    const next: StoredCatalogueV1 = {
      ...stored,
      ...(nextDefault !== undefined ? { defaultModelId: nextDefault } : {}),
      excludedModelIds: excluded,
      selectedModelIds: boundedPermitted,
    };
    await this.#write(next);
    return this.#view(next, await this.#modelFabric());
  }

  /**
   * Backward-compatible helper that converts an explicit subset selection into
   * manual exclusions for omitted known models. Newly discovered models added on
   * future refreshes remain automatically permitted unless explicitly excluded.
   */
  async setSelection(
    modelIds: unknown,
    defaultModelId?: unknown,
  ): Promise<CatalogueViewV1> {
    if (
      !Array.isArray(modelIds) ||
      modelIds.some((value) => typeof value !== "string")
    ) {
      throw new TypeError("A model selection must be a list of model ids.");
    }
    const stored = await this.#read();
    if (!stored.catalogue) {
      throw new TypeError(
        "The provider catalogue must be retrieved before models are selected.",
      );
    }
    const known = new Set(
      stored.catalogue.models.map((model) => model.modelId),
    );
    const selected = [...new Set(modelIds as readonly string[])].sort();
    if (selected.length === 0 || selected.length > MAX_PERMITTED_MODELS) {
      throw new TypeError(
        `Between one and ${MAX_PERMITTED_MODELS} models must be selected for this provider.`,
      );
    }
    for (const modelId of selected) {
      if (!known.has(modelId)) {
        throw new TypeError("A selected model is not in this catalogue.");
      }
    }
    let nextDefault = stored.defaultModelId;
    if (defaultModelId !== undefined) {
      if (
        typeof defaultModelId !== "string" ||
        !selected.includes(defaultModelId)
      ) {
        throw new TypeError("The default model must be one of the selected.");
      }
      nextDefault = defaultModelId;
    }
    if (nextDefault !== undefined && !selected.includes(nextDefault)) {
      nextDefault = undefined;
    }
    const selectedSet = new Set(selected);
    const excludedModelIds = stored.catalogue.models
      .filter(
        (model) =>
          model.availability === "available" && !selectedSet.has(model.modelId),
      )
      .map((model) => model.modelId)
      .sort();
    const next: StoredCatalogueV1 = {
      ...stored,
      ...(nextDefault !== undefined ? { defaultModelId: nextDefault } : {}),
      excludedModelIds,
      selectedModelIds: selected,
    };
    await this.#write(next);
    return this.#view(next, await this.#modelFabric());
  }

  /**
   * All safe-slug available models in the retrieved catalogue minus explicit
   * manual exclusions. No individual per-model opt-in is required.
   */
  async permittedModelsWithPricing(): Promise<
    readonly {
      readonly completionPerMillionTokens?: number;
      readonly modelId: string;
      readonly promptPerMillionTokens?: number;
    }[]
  > {
    const fabric = await this.#modelFabric();
    const stored = await this.#read();
    if (
      !stored.catalogue ||
      !fabric.isCatalogueFresh(stored.catalogue, this.#fetchOptions.now?.())
    ) {
      return [];
    }
    const permitted = new Set(await this.permittedModelIds());
    return stored.catalogue.models
      .filter((model) => permitted.has(model.modelId))
      .map((model) => ({
        ...(model.pricing
          ? {
              completionPerMillionTokens:
                model.pricing.completionPerMillionTokens,
              promptPerMillionTokens: model.pricing.promptPerMillionTokens,
            }
          : {}),
        modelId: model.modelId,
      }));
  }

  async permittedModelIds(): Promise<readonly string[]> {
    const stored = await this.#read();
    if (!stored.catalogue) return [];
    const excluded = new Set(stored.excludedModelIds ?? []);
    const allAvailable = stored.catalogue.models
      .filter(
        (model) =>
          model.availability === "available" &&
          !excluded.has(model.modelId) &&
          isSafeOpenRouterModelId(model.modelId),
      )
      .map((model) => model.modelId);
    // Always preserve the owner's chosen default model inside the 2,000-model
    // safety ceiling even if it appears later in the upstream list.
    if (stored.defaultModelId && allAvailable.includes(stored.defaultModelId)) {
      return [
        stored.defaultModelId,
        ...allAvailable.filter((modelId) => modelId !== stored.defaultModelId),
      ].slice(0, MAX_PERMITTED_MODELS);
    }
    return allAvailable.slice(0, MAX_PERMITTED_MODELS);
  }

  /**
   * Returns enabled, currently available models that can execute a bounded
   * web-search tool call. Automatic web keeps this separate from ordinary
   * chat ordering so a retired/default chat model cannot become a research
   * destination by accident. The first is the one used: small models from
   * providers whose models reliably run OpenRouter's search tool come first
   * (some others, DeepSeek among them, answer it with HTTP 400), and batch
   * variants, which do not answer straight away, are left out.
   */
  async permittedWebSearchModelIds(): Promise<readonly string[]> {
    const fabric = await this.#modelFabric();
    const stored = await this.#read();
    if (
      !stored.catalogue ||
      !fabric.isCatalogueFresh(stored.catalogue, this.#fetchOptions.now?.())
    ) {
      return [];
    }
    const permitted = new Set(await this.permittedModelIds());
    return stored.catalogue.models
      .filter(
        (model) =>
          permitted.has(model.modelId) &&
          model.availability === "available" &&
          model.supportsToolCalling &&
          !model.modelId.endsWith(":batch"),
      )
      .map((model) => model.modelId)
      .map((modelId, index) => ({
        index,
        modelId,
        rank: searchModelRank(modelId),
      }))
      .sort((left, right) => left.rank - right.rank || left.index - right.index)
      .map((entry) => entry.modelId);
  }
  #projectModel(
    model: ModelCatalogueV1["models"][number],
    excluded: ReadonlySet<string>,
  ): CatalogueModelViewV1 {
    const isExcluded = excluded.has(model.modelId);
    return {
      author: model.author,
      availability: model.availability,
      ...(model.contextTokens !== undefined
        ? { contextTokens: model.contextTokens }
        : {}),
      ...(model.pricing
        ? {
            completionPerMillionTokens:
              model.pricing.completionPerMillionTokens,
            promptPerMillionTokens: model.pricing.promptPerMillionTokens,
          }
        : {}),
      displayName: model.displayName,
      excluded: isExcluded,
      modelId: model.modelId,
      selected: model.availability === "available" && !isExcluded,
      supportsImageInput: model.supportsImageInput,
      supportsReasoning: model.supportsReasoning,
      supportsStructuredOutput: model.supportsStructuredOutput,
      supportsToolCalling: model.supportsToolCalling,
    };
  }

  #view(stored: StoredCatalogueV1, fabric: ModelFabric): CatalogueViewV1 {
    const catalogue = stored.catalogue;
    const excluded = new Set(stored.excludedModelIds ?? []);
    const selectedSet = new Set(stored.selectedModelIds);
    const allEnabledModelIds = catalogue
      ? catalogue.models
          .filter(
            (model) =>
              model.availability === "available" &&
              !excluded.has(model.modelId) &&
              isSafeOpenRouterModelId(model.modelId),
          )
          .map((model) => model.modelId)
      : [...stored.selectedModelIds];
    const enabledModelIds =
      stored.defaultModelId &&
      allEnabledModelIds.includes(stored.defaultModelId)
        ? [
            stored.defaultModelId,
            ...allEnabledModelIds.filter(
              (modelId) => modelId !== stored.defaultModelId,
            ),
          ].slice(0, MAX_PERMITTED_MODELS)
        : allEnabledModelIds.slice(0, MAX_PERMITTED_MODELS);
    const totalCount = Math.max(
      catalogue?.totalCount ?? catalogue?.models.length ?? 0,
      allEnabledModelIds.length,
    );
    const truncated =
      catalogue?.truncated === true ||
      allEnabledModelIds.length > MAX_PERMITTED_MODELS;
    const retiredSelections = catalogue
      ? catalogue.models
          .filter(
            (model) =>
              model.availability !== "available" &&
              !excluded.has(model.modelId) &&
              (selectedSet.has(model.modelId) ||
                stored.defaultModelId === model.modelId),
          )
          .map((model) => model.modelId)
      : [];
    const provenance: CatalogueFreshnessProvenanceV1 = catalogue
      ? catalogue.source === "public_catalogue"
        ? "public_fallback"
        : fabric.isCatalogueFresh(catalogue, this.#fetchOptions.now?.())
          ? "fresh"
          : "cached"
      : "cached";
    const fresh = provenance === "fresh";
    const liveGenerationHealthy =
      catalogueProvenanceMarksLiveGenerationHealthy(provenance);
    return {
      ceiling: catalogue?.ceiling ?? MAX_PERMITTED_MODELS,
      ...(stored.defaultModelId !== undefined
        ? { defaultModelId: stored.defaultModelId }
        : {}),
      excludedModelIds: [...excluded].sort(),
      ...(catalogue ? { fetchedAt: catalogue.fetchedAt } : {}),
      fresh,
      ...(stored.lastRefreshAttemptAt
        ? { lastRefreshAttemptAt: stored.lastRefreshAttemptAt }
        : {}),
      ...(stored.lastRefreshError
        ? { lastRefreshError: stored.lastRefreshError }
        : {}),
      liveGenerationHealthy,
      models: catalogue
        ? catalogue.models.map((model) => this.#projectModel(model, excluded))
        : [],
      provenance,
      providerId: "openrouter",
      retiredSelections,
      selectedModelIds: enabledModelIds,
      ...(catalogue ? { source: catalogue.source } : {}),
      totalCount,
      truncated,
    };
  }

  #path(): string {
    return join(this.#directory, "openrouter-catalogue.enc");
  }

  #modelsDevPath(): string {
    return join(this.#directory, "models-dev-catalogue.enc");
  }

  async #read(): Promise<StoredCatalogueV1> {
    this.#requireEncryption();
    const { MODEL_CATALOGUE_SCHEMA_VERSION } = await this.#modelFabric();
    try {
      const value: unknown = JSON.parse(
        this.#encryption.decrypt(await readFile(this.#path())),
      );
      if (
        !isRecord(value) ||
        value["version"] !== STORE_VERSION ||
        !Array.isArray(value["selectedModelIds"])
      ) {
        return { selectedModelIds: [], version: STORE_VERSION };
      }
      const catalogue = value["catalogue"];
      const excludedModelIds = Array.isArray(value["excludedModelIds"])
        ? [
            ...new Set(
              (value["excludedModelIds"] as unknown[]).filter(
                (item): item is string =>
                  typeof item === "string" && isSafeOpenRouterModelId(item),
              ),
            ),
          ].sort()
        : undefined;
      const lastRefreshError = parseStoredRefreshError(
        value["lastRefreshError"],
      );
      return {
        // A catalogue written by an older projection is discarded rather than
        // trusted, so a schema change cannot resurrect a stale shape.
        ...(isRecord(catalogue) &&
        catalogue["schemaVersion"] === MODEL_CATALOGUE_SCHEMA_VERSION
          ? { catalogue: catalogue as unknown as ModelCatalogueV1 }
          : {}),
        ...(typeof value["defaultModelId"] === "string"
          ? { defaultModelId: value["defaultModelId"] }
          : {}),
        ...(excludedModelIds !== undefined ? { excludedModelIds } : {}),
        ...(typeof value["lastRefreshAttemptAt"] === "string" &&
        value["lastRefreshAttemptAt"].length <= 64
          ? { lastRefreshAttemptAt: value["lastRefreshAttemptAt"] }
          : {}),
        ...(lastRefreshError ? { lastRefreshError } : {}),
        selectedModelIds: (value["selectedModelIds"] as unknown[]).filter(
          (item): item is string => typeof item === "string",
        ),
        version: STORE_VERSION,
      };
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return { selectedModelIds: [], version: STORE_VERSION };
      }
      throw error;
    }
  }

  async #readModelsDev(): Promise<StoredModelsDevCatalogueV1> {
    this.#requireEncryption();
    const { MODELS_DEV_CATALOGUE_SCHEMA_VERSION } = await this.#modelFabric();
    try {
      const value: unknown = JSON.parse(
        this.#encryption.decrypt(await readFile(this.#modelsDevPath())),
      );
      if (!isRecord(value) || value["version"] !== MODELS_DEV_STORE_VERSION) {
        return { version: MODELS_DEV_STORE_VERSION };
      }
      const catalogue = value["catalogue"];
      return {
        ...(isRecord(catalogue) &&
        catalogue["schemaVersion"] === MODELS_DEV_CATALOGUE_SCHEMA_VERSION
          ? { catalogue: catalogue as unknown as ModelsDevCatalogueV1 }
          : {}),
        version: MODELS_DEV_STORE_VERSION,
      };
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return { version: MODELS_DEV_STORE_VERSION };
      }
      throw error;
    }
  }

  async #write(value: StoredCatalogueV1): Promise<void> {
    await this.#writeEncrypted(this.#path(), ".openrouter-catalogue", value);
  }

  async #writeModelsDev(value: StoredModelsDevCatalogueV1): Promise<void> {
    await this.#writeEncrypted(
      this.#modelsDevPath(),
      ".models-dev-catalogue",
      value,
    );
  }

  async #writeEncrypted(
    targetPath: string,
    tempPrefix: string,
    value: unknown,
  ): Promise<void> {
    this.#requireEncryption();
    await mkdir(this.#directory, { recursive: true });
    const temporaryPath = join(
      this.#directory,
      `${tempPrefix}.${randomUUID()}.tmp`,
    );
    await writeFile(
      temporaryPath,
      this.#encryption.encrypt(JSON.stringify(value)),
      {
        mode: 0o600,
      },
    );
    await rename(temporaryPath, targetPath);
  }

  #requireEncryption(): void {
    if (!this.#encryption.available()) {
      throw new Error("Operating-system secure storage is unavailable.");
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error && "code" in value;
}

const VALID_REFRESH_ERROR_CATEGORIES = new Set<string>([
  "http_400",
  "http_401",
  "http_402",
  "http_403",
  "http_404",
  "http_429",
  "http_503",
  "http_5xx",
  "local_spend_cap",
  "offline",
  "timeout",
  "unknown",
]);

function parseRetryAfterHeaderMs(
  headerValue: string | null | undefined,
): number | undefined {
  if (typeof headerValue !== "string") return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(60_000, Math.max(1_000, Math.round(seconds * 1_000)));
    }
  }
  return undefined;
}

function buildSafeRefreshError(
  error: unknown,
  at: string,
): CatalogueRefreshErrorV1 {
  const diagnostic = classifyProviderFailure(error, {
    providerId: "openrouter",
    providerLabel: "OpenRouter",
    stage: "catalogue_refresh",
  });
  return {
    at,
    category: diagnostic.category,
    ...(diagnostic.httpStatus !== undefined
      ? { httpStatus: diagnostic.httpStatus }
      : {}),
    reason: redactDiagnosticText(diagnostic.reason, 240),
    remedy: redactDiagnosticText(diagnostic.remedy, 240),
  };
}

function parseStoredRefreshError(
  value: unknown,
): CatalogueRefreshErrorV1 | undefined {
  if (!isRecord(value)) return undefined;
  const at = value["at"];
  const category = value["category"];
  const reason = value["reason"];
  const remedy = value["remedy"];
  if (
    typeof at !== "string" ||
    at.length > 64 ||
    typeof category !== "string" ||
    !VALID_REFRESH_ERROR_CATEGORIES.has(category) ||
    typeof reason !== "string" ||
    typeof remedy !== "string"
  ) {
    return undefined;
  }
  const httpStatus =
    typeof value["httpStatus"] === "number" &&
    Number.isInteger(value["httpStatus"]) &&
    value["httpStatus"] >= 100 &&
    value["httpStatus"] <= 599
      ? value["httpStatus"]
      : undefined;
  return {
    at,
    category: category as ProviderFailureCategoryV1,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    reason: redactDiagnosticText(reason, 240),
    remedy: redactDiagnosticText(remedy, 240),
  };
}

/** Which models drive OpenRouter's web search best: lower runs first. */
function searchModelRank(modelId: string): number {
  if (/^anthropic\/claude-haiku/u.test(modelId)) return 0;
  if (/^openai\/gpt-[\d.]+-(mini|nano|luna)$/u.test(modelId)) return 1;
  if (/^google\/gemini-[\d.]+-flash(-lite)?$/u.test(modelId)) return 2;
  if (/^(anthropic\/claude-|openai\/gpt-|google\/gemini-)/u.test(modelId)) {
    return 3;
  }
  return 4;
}
