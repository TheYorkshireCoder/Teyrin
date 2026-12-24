import type { DataClassification, ModelRole } from "@teyrin/contracts";
import { DATA_CLASSIFICATION_RANK } from "@teyrin/contracts";

import type {
  ModelAvailability,
  ModelCapability,
  ModelDataPolicy,
  ModelPricing,
} from "./capability-registry.js";
import { ModelCatalogueError } from "./model-catalogue.js";
import type { FetchImplementation } from "./openai-compatible.js";

const MODELS_DEV_ORIGIN = "https://models.dev";
const MODELS_DEV_PATH = "/api.json";
export const MODELS_DEV_CATALOGUE_URL = `${MODELS_DEV_ORIGIN}${MODELS_DEV_PATH}`;

export const MODELS_DEV_CATALOGUE_SCHEMA_VERSION = 1 as const;

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_TTL_MS = 12 * 60 * 60 * 1_000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const MAX_ALLOWED_BYTES = 32 * 1024 * 1024;
const MAX_PROVIDERS = 512;
const MAX_TOTAL_MODELS = 12_000;
const MAX_MODELS_PER_PROVIDER = 4_000;

const SAFE_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/u;
const SAFE_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/iu;
const STRICT_DECIMAL_NUMBER = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

const NON_CHAT_EMBEDDING_PATTERN =
  /(?:^|[:/_.-])(?:embed|embedding|embeddings|text-embedding)(?:$|[:/_.-])/iu;
const NON_CHAT_AUDIO_PATTERN =
  /(?:^|[:/_.-])(?:whisper|tts|speech|audio-only|transcribe)(?:$|[:/_.-])/iu;
const NON_CHAT_IMAGE_ONLY_PATTERN =
  /(?:^|[:/_.-])(?:dall-e|imagen|flux|stable-diffusion|midjourney|sora)(?:$|[:/_.-])/iu;

export interface ModelsDevRevisionInfoV1 {
  readonly aliases: readonly string[];
  readonly baseSlug: string;
  readonly canonicalId: string;
  readonly providerPrefix?: string;
  readonly rawId: string;
  readonly revision?: string;
  readonly unprefixedId: string;
  readonly variantSuffix?: string;
}

export interface ModelsDevModelV1 {
  readonly aliases: readonly string[];
  readonly availability: ModelAvailability;
  readonly canonicalId: string;
  readonly contextTokens?: number;
  readonly correlationGroup: string;
  readonly displayName: string;
  readonly family?: string;
  readonly inputModalities: readonly string[];
  readonly maxOutputTokens?: number;
  readonly modelId: string;
  readonly outputModalities: readonly string[];
  /**
   * Present only when Models.dev quoted readable input and output USD per
   * million tokens. Missing or unreadable pricing stays `undefined`, never `$0`.
   */
  readonly pricing?: ModelPricing;
  readonly providerId: string;
  readonly revision?: string;
  readonly supportsAttachment: boolean;
  readonly supportsImageInput: boolean;
  readonly supportsReasoning: boolean;
  readonly supportsStructuredOutput: boolean;
  readonly supportsTemperature: boolean;
  readonly supportsToolCalling: boolean;
  readonly underlyingModelFamily: string;
}

export interface ModelsDevProviderV1 {
  readonly displayName: string;
  readonly models: readonly ModelsDevModelV1[];
  readonly providerId: string;
}

export interface ModelsDevCatalogueV1 {
  readonly etag?: string;
  readonly expiresAt: string;
  readonly fetchedAt: string;
  readonly providers: Readonly<Record<string, ModelsDevProviderV1>>;
  readonly schemaVersion: typeof MODELS_DEV_CATALOGUE_SCHEMA_VERSION;
  readonly source: "models_dev";
}

export interface FetchModelsDevCatalogueOptions {
  readonly cached?: ModelsDevCatalogueV1;
  readonly fetchImplementation?: FetchImplementation;
  readonly maxBytes?: number;
  readonly now?: () => Date;
  readonly timeoutMs?: number;
  readonly ttlMs?: number;
}

export interface ModelsDevEligibilityEnvelopeV1 {
  readonly allowedModelIds?: readonly string[];
  readonly dataPolicy: ModelDataPolicy;
  readonly maxCombinedPerMillionTokens?: number;
  readonly maxCompletionPerMillionTokens?: number;
  readonly maxPromptPerMillionTokens?: number;
  readonly minContextTokens?: number;
  readonly providerConnected?: boolean;
  readonly providerId: string;
  readonly requiredClassification?: DataClassification;
  readonly requireStructuredOutput?: boolean;
  readonly requireToolCalling?: boolean;
  readonly requireVision?: boolean;
}

export interface ModelsDevEligibilityResultV1 {
  readonly autoSelectable: boolean;
  readonly eligible: boolean;
  readonly reason?: string;
  readonly reasons: readonly string[];
}

export interface ModelsDevClassifiedModelV1 {
  readonly eligibility: ModelsDevEligibilityResultV1;
  readonly model: ModelsDevModelV1;
}

export interface ModelsDevProviderClassificationV1 {
  readonly allModels: readonly ModelsDevClassifiedModelV1[];
  readonly eligibleModels: readonly ModelsDevModelV1[];
  readonly providerId: string;
  readonly unsupportedModels: readonly ModelsDevClassifiedModelV1[];
}

export interface ModelsDevCapabilityRegistrationOptions {
  readonly dataPolicy: ModelDataPolicy;
  readonly enabledModelIds?: readonly string[];
  readonly envelope?: Omit<
    ModelsDevEligibilityEnvelopeV1,
    "dataPolicy" | "providerId"
  >;
  readonly evaluations?: Readonly<
    Record<string, Readonly<Partial<Record<ModelRole, number>>>>
  >;
  readonly providerId: string;
  readonly roles: readonly ModelRole[];
}

/**
 * Parses a strict non-negative decimal USD per-million-tokens figure.
 * Rejects unreadable, negative, empty, or non-decimal strings rather than
 * coercing them to zero.
 */
export function parseStrictUsdPerMillion(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  let parsed: number;
  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!STRICT_DECIMAL_NUMBER.test(trimmed)) return undefined;
    parsed = Number(trimmed);
  } else {
    return undefined;
  }
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Number(parsed.toFixed(6));
}

/**
 * Parses a model identifier into its unprefixed slug, dated/tagged revision,
 * route variant suffix, and canonical equivalence key without conflating
 * distinct model versions or tiers (e.g. `gpt-4` vs `gpt-4.1`, `gpt-4o` vs
 * `gpt-4o-mini`, `claude-sonnet-4` vs `claude-sonnet-4-5`).
 */
export function parseModelsDevRevision(
  modelId: string,
): ModelsDevRevisionInfoV1 {
  const rawId = modelId.trim();
  const withoutGooglePrefix = rawId.startsWith("models/")
    ? rawId.slice("models/".length)
    : rawId;

  const slashIdx = withoutGooglePrefix.indexOf("/");
  const providerPrefix =
    slashIdx > 0 ? withoutGooglePrefix.slice(0, slashIdx) : undefined;
  const afterSlash =
    slashIdx > 0
      ? withoutGooglePrefix.slice(slashIdx + 1)
      : withoutGooglePrefix;

  const colonIdx = afterSlash.indexOf(":");
  const variantSuffix =
    colonIdx > 0 ? afterSlash.slice(colonIdx + 1) : undefined;
  const unprefixedId =
    colonIdx > 0 ? afterSlash.slice(0, colonIdx) : afterSlash;

  let baseSlug = unprefixedId;
  let revision: string | undefined;

  const atDateMatch = /^(.+)@(\d{8}|\d{4}-\d{2}-\d{2})$/u.exec(baseSlug);
  if (atDateMatch) {
    baseSlug = atDateMatch[1]!;
    revision = atDateMatch[2]!;
  } else {
    const isoDateMatch = /^(.+)-(\d{4}-\d{2}-\d{2})$/u.exec(baseSlug);
    if (isoDateMatch) {
      baseSlug = isoDateMatch[1]!;
      revision = isoDateMatch[2]!;
    } else {
      const compactDateMatch = /^(.+)-((?:19|20)\d{6})$/u.exec(baseSlug);
      if (compactDateMatch) {
        baseSlug = compactDateMatch[1]!;
        revision = compactDateMatch[2]!;
      } else {
        const shortDateMatch = /^(.+)-(\d{2}-\d{2})$/u.exec(baseSlug);
        if (shortDateMatch) {
          baseSlug = shortDateMatch[1]!;
          revision = shortDateMatch[2]!;
        } else {
          const latestMatch = /^(.+)-(latest)$/iu.exec(baseSlug);
          if (latestMatch) {
            baseSlug = latestMatch[1]!;
            revision = latestMatch[2]!.toLowerCase();
          }
        }
      }
    }
  }

  const canonicalId = normalizeCanonicalSlug(baseSlug);
  const aliasSet = new Set<string>([
    rawId.toLowerCase(),
    withoutGooglePrefix.toLowerCase(),
    unprefixedId.toLowerCase(),
    baseSlug.toLowerCase(),
    canonicalId,
  ]);
  if (providerPrefix) {
    aliasSet.add(`${providerPrefix.toLowerCase()}/${canonicalId}`);
  }

  return {
    aliases: [...aliasSet],
    baseSlug,
    canonicalId,
    ...(providerPrefix ? { providerPrefix } : {}),
    rawId,
    ...(revision ? { revision } : {}),
    unprefixedId,
    ...(variantSuffix ? { variantSuffix } : {}),
  };
}

/**
 * Returns true when two model identifiers refer to the same underlying model
 * revision/alias family without conflating unrelated models or size tiers.
 */
export function areModelsDevAliases(
  leftModelId: string,
  rightModelId: string,
): boolean {
  const left = parseModelsDevRevision(leftModelId);
  const right = parseModelsDevRevision(rightModelId);
  if (
    left.providerPrefix &&
    right.providerPrefix &&
    left.providerPrefix.toLowerCase() !== right.providerPrefix.toLowerCase()
  ) {
    return false;
  }
  return left.canonicalId === right.canonicalId;
}

/**
 * Retrieves the public Models.dev catalogue over a bounded HTTPS GET with
 * strict origin validation, `redirect: "manual"`, byte ceiling, timeout, and
 * conditional ETag caching. No API keys or credentials are ever sent.
 */
export async function fetchModelsDevCatalogue(
  options: FetchModelsDevCatalogueOptions = {},
): Promise<ModelsDevCatalogueV1> {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const now = options.now ?? (() => new Date());
  const ttlMs = boundedTtl(options.ttlMs ?? DEFAULT_TTL_MS);
  const timeoutMs = boundedTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxBytes = boundedMaxBytes(options.maxBytes ?? DEFAULT_MAX_BYTES);

  const url = new URL(MODELS_DEV_PATH, MODELS_DEV_ORIGIN);
  if (
    url.origin !== MODELS_DEV_ORIGIN ||
    url.protocol !== "https:" ||
    url.pathname !== MODELS_DEV_PATH ||
    url.search !== "" ||
    url.hash !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new ModelCatalogueError(
      "The Models.dev catalogue route escaped its approved origin.",
      "configuration",
    );
  }

  const reusableCached =
    options.cached?.schemaVersion === MODELS_DEV_CATALOGUE_SCHEMA_VERSION
      ? options.cached
      : undefined;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImplementation(url.toString(), {
      headers: {
        Accept: "application/json",
        ...(reusableCached?.etag
          ? { "If-None-Match": reusableCached.etag }
          : {}),
      },
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });

    if (response.status === 304 && reusableCached) {
      const currentNow = now();
      return {
        ...reusableCached,
        expiresAt: new Date(currentNow.getTime() + ttlMs).toISOString(),
        fetchedAt: currentNow.toISOString(),
      };
    }

    if (response.status >= 300 && response.status < 400) {
      throw new ModelCatalogueError(
        "Models.dev returned an unapproved redirect response.",
        "invalid_provider_response",
      );
    }

    if (!response.ok) {
      throw new ModelCatalogueError(
        "Models.dev returned an unusable catalogue response.",
        "provider_unavailable",
      );
    }

    const body = await readBoundedText(response, maxBytes);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body) as unknown;
    } catch {
      throw new ModelCatalogueError(
        "Models.dev returned invalid catalogue JSON.",
        "invalid_provider_response",
      );
    }

    const responseEtag = response.headers.get("etag");
    const currentNow = now();
    const fetchedAt = currentNow.toISOString();
    const expiresAt = new Date(currentNow.getTime() + ttlMs).toISOString();
    return projectModelsDevCatalogue(parsed, {
      ...(responseEtag && responseEtag.length <= 512
        ? { etag: responseEtag }
        : {}),
      expiresAt,
      fetchedAt,
    });
  } catch (error) {
    if (error instanceof ModelCatalogueError) throw error;
    throw new ModelCatalogueError(
      controller.signal.aborted
        ? "The Models.dev catalogue request timed out."
        : "Models.dev is unavailable.",
      "provider_unavailable",
    );
  } finally {
    clearTimeout(timer);
  }
}

export function projectModelsDevCatalogue(
  payload: unknown,
  meta: {
    readonly etag?: string;
    readonly expiresAt?: string;
    readonly fetchedAt?: string;
  } = {},
): ModelsDevCatalogueV1 {
  if (!isRecord(payload)) {
    throw new ModelCatalogueError(
      "The Models.dev catalogue payload is not a provider map.",
      "invalid_provider_response",
    );
  }

  const providerEntries = Object.entries(payload);
  if (providerEntries.length > MAX_PROVIDERS) {
    throw new ModelCatalogueError(
      "The Models.dev catalogue exceeds the maximum provider count.",
      "invalid_provider_response",
    );
  }

  const providers: Record<string, ModelsDevProviderV1> = {};
  let totalModels = 0;

  for (const [rawProviderKey, rawProvider] of providerEntries) {
    if (!isRecord(rawProvider)) continue;
    const providerId = boundedText(
      rawProvider["id"] ?? rawProviderKey,
      64,
    )?.toLowerCase();
    if (!providerId || !SAFE_PROVIDER_ID_PATTERN.test(providerId)) continue;

    const rawModels = rawProvider["models"];
    const modelEntries: readonly [string, unknown][] = isRecord(rawModels)
      ? Object.entries(rawModels)
      : Array.isArray(rawModels)
        ? rawModels.map((entry, idx) => [String(idx), entry])
        : [];
    if (modelEntries.length > MAX_MODELS_PER_PROVIDER) {
      throw new ModelCatalogueError(
        `The Models.dev provider '${providerId}' exceeds the model count limit.`,
        "invalid_provider_response",
      );
    }

    const seen = new Set<string>();
    const models: ModelsDevModelV1[] = [];
    for (const [rawModelKey, rawModel] of modelEntries) {
      if (!isRecord(rawModel)) continue;
      const modelId = boundedText(rawModel["id"] ?? rawModelKey, 200);
      if (
        !modelId ||
        !SAFE_MODEL_ID_PATTERN.test(modelId) ||
        seen.has(modelId)
      ) {
        continue;
      }
      if (totalModels >= MAX_TOTAL_MODELS) {
        throw new ModelCatalogueError(
          "The Models.dev catalogue exceeds the total model limit.",
          "invalid_provider_response",
        );
      }
      seen.add(modelId);
      totalModels += 1;

      const parsed = parseModelsDevModel(providerId, modelId, rawModel);
      models.push(parsed);
    }

    if (models.length > 0) {
      providers[providerId] = {
        displayName: boundedText(rawProvider["name"], 160) ?? providerId,
        models,
        providerId,
      };
    }
  }

  if (Object.keys(providers).length === 0) {
    throw new ModelCatalogueError(
      "The Models.dev catalogue contained no usable provider models.",
      "invalid_provider_response",
    );
  }

  const fetchedAt = meta.fetchedAt ?? new Date().toISOString();
  const expiresAt =
    meta.expiresAt ??
    new Date(Date.parse(fetchedAt) + DEFAULT_TTL_MS).toISOString();

  return {
    ...(meta.etag ? { etag: meta.etag } : {}),
    expiresAt,
    fetchedAt,
    providers,
    schemaVersion: MODELS_DEV_CATALOGUE_SCHEMA_VERSION,
    source: "models_dev",
  };
}

export function isModelsDevCatalogueFresh(
  catalogue: ModelsDevCatalogueV1,
  now = new Date(),
): boolean {
  return (
    catalogue.schemaVersion === MODELS_DEV_CATALOGUE_SCHEMA_VERSION &&
    Date.parse(catalogue.expiresAt) > now.getTime()
  );
}

/**
 * Resolves a `(providerId, modelId)` pair against a parsed Models.dev
 * catalogue using exact matching first, then canonical revision/alias matching
 * within the same provider namespace.
 */
export function resolveModelsDevModel(
  catalogue: ModelsDevCatalogueV1,
  providerId: string,
  modelId: string,
): ModelsDevModelV1 | undefined {
  const normalizedProvider = providerId.trim().toLowerCase();
  const trimmedModel = modelId.trim();
  if (!normalizedProvider || !trimmedModel) return undefined;

  const candidateSections = providerSectionsFor(catalogue, normalizedProvider);
  const parsed = parseModelsDevRevision(trimmedModel);

  // 1. Exact ID match inside mapped provider section(s).
  for (const section of candidateSections) {
    const exact = section.models.find(
      (entry) =>
        entry.modelId === trimmedModel ||
        entry.modelId.toLowerCase() === trimmedModel.toLowerCase(),
    );
    if (exact) return exact;
  }

  // 2. Canonical / alias match inside mapped provider section(s), preferring
  // available models over deprecated/unavailable and preferring unversioned or
  // exact unprefixed IDs.
  for (const section of candidateSections) {
    const matches = section.models.filter(
      (entry) =>
        entry.canonicalId === parsed.canonicalId ||
        entry.aliases.includes(parsed.unprefixedId.toLowerCase()) ||
        entry.aliases.includes(parsed.canonicalId),
    );
    if (matches.length > 0) {
      return selectBestRevisionMatch(matches);
    }
  }

  // 3. For aggregator routes like OpenRouter (`author/model`), fall back to the
  // underlying author's provider section if present, strictly matching the
  // unprefixed canonical slug.
  if (normalizedProvider === "openrouter" && parsed.providerPrefix) {
    const authorSections = providerSectionsFor(
      catalogue,
      parsed.providerPrefix.toLowerCase(),
    );
    for (const section of authorSections) {
      const matches = section.models.filter(
        (entry) =>
          entry.canonicalId === parsed.canonicalId ||
          entry.aliases.includes(parsed.unprefixedId.toLowerCase()),
      );
      if (matches.length > 0) {
        return selectBestRevisionMatch(matches);
      }
    }
  }

  return undefined;
}

/**
 * Classifies one Models.dev model against a connected provider's existing
 * policy, data classification, and budget envelope. External metadata can
 * only narrow or exclude; it never widens permissions, classification, or
 * budget limits.
 */
export function classifyModelsDevEligibility(
  model: ModelsDevModelV1,
  envelope: ModelsDevEligibilityEnvelopeV1,
): ModelsDevEligibilityResultV1 {
  const reasons: string[] = [];

  if (envelope.providerConnected === false) {
    reasons.push("This provider is not connected.");
  }

  if (model.availability === "deprecated") {
    reasons.push("This model is deprecated or retired by the provider.");
  } else if (model.availability !== "available") {
    reasons.push("This model is currently unavailable from the provider.");
  }

  if (isEmbeddingOnlyModel(model)) {
    reasons.push(
      "This is an embedding-only model and cannot generate chat replies.",
    );
  } else if (isAudioOnlyModel(model)) {
    reasons.push("This is an audio-only model and cannot handle text chat.");
  } else if (!supportsTextChatOutput(model)) {
    reasons.push("This model does not support text chat output.");
  }

  if (envelope.requireToolCalling && !model.supportsToolCalling) {
    reasons.push(
      "This model does not support tool calling, which is required for this route.",
    );
  }
  if (envelope.requireVision && !model.supportsImageInput) {
    reasons.push("This model does not support image input.");
  }
  if (envelope.requireStructuredOutput && !model.supportsStructuredOutput) {
    reasons.push("This model does not support structured output.");
  }
  if (
    envelope.minContextTokens !== undefined &&
    (model.contextTokens === undefined ||
      model.contextTokens < envelope.minContextTokens)
  ) {
    reasons.push(
      "This model's context window is unknown or smaller than required.",
    );
  }

  if (envelope.requiredClassification !== undefined) {
    const ceiling = envelope.dataPolicy.maximumClassification ?? "public";
    if (
      DATA_CLASSIFICATION_RANK[envelope.requiredClassification] >
      DATA_CLASSIFICATION_RANK[ceiling]
    ) {
      reasons.push(
        `This provider is only cleared up to ${ceiling} data and cannot carry ${envelope.requiredClassification} data.`,
      );
    }
  }

  const hasBudgetLimit =
    envelope.maxPromptPerMillionTokens !== undefined ||
    envelope.maxCompletionPerMillionTokens !== undefined ||
    envelope.maxCombinedPerMillionTokens !== undefined;
  if (hasBudgetLimit) {
    if (!model.pricing) {
      reasons.push(
        "Pricing is unknown, so this model cannot be auto-selected under a budget limit.",
      );
    } else {
      const overPrompt =
        envelope.maxPromptPerMillionTokens !== undefined &&
        model.pricing.promptPerMillionTokens >
          envelope.maxPromptPerMillionTokens;
      const overCompletion =
        envelope.maxCompletionPerMillionTokens !== undefined &&
        model.pricing.completionPerMillionTokens >
          envelope.maxCompletionPerMillionTokens;
      const overCombined =
        envelope.maxCombinedPerMillionTokens !== undefined &&
        model.pricing.promptPerMillionTokens +
          model.pricing.completionPerMillionTokens >
          envelope.maxCombinedPerMillionTokens;
      if (overPrompt || overCompletion || overCombined) {
        reasons.push(
          "This model's price exceeds the provider's configured budget limit.",
        );
      }
    }
  }

  const outsideAllowedList =
    envelope.allowedModelIds !== undefined &&
    !envelope.allowedModelIds.some(
      (allowed) =>
        allowed === model.modelId ||
        areModelsDevAliases(allowed, model.modelId),
    );
  if (outsideAllowedList) {
    reasons.push(
      "This model is outside the provider's permitted model selection.",
    );
  }

  const eligible = reasons.length === 0;
  const autoSelectable =
    eligible && envelope.providerConnected !== false && !outsideAllowedList;

  return {
    autoSelectable,
    eligible,
    ...(reasons[0] !== undefined ? { reason: reasons[0] } : {}),
    reasons,
  };
}

/**
 * Classifies all Models.dev entries (and optional direct-provider discovered
 * IDs) for a connected provider, returning eligible models and keeping
 * unsupported models visible with plain-English reasons.
 */
export function classifyProviderModelsFromModelsDev(
  catalogue: ModelsDevCatalogueV1,
  providerId: string,
  envelope: ModelsDevEligibilityEnvelopeV1,
  discoveredModelIds?: readonly string[],
): ModelsDevProviderClassificationV1 {
  const normalizedProvider = providerId.trim().toLowerCase();
  const sections = providerSectionsFor(catalogue, normalizedProvider);
  const byId = new Map<string, ModelsDevModelV1>();

  for (const section of sections) {
    for (const model of section.models) {
      if (!byId.has(model.modelId)) {
        byId.set(model.modelId, model);
      }
    }
  }

  if (discoveredModelIds) {
    for (const discoveredId of discoveredModelIds) {
      if (byId.has(discoveredId)) continue;
      const matched = resolveModelsDevModel(
        catalogue,
        normalizedProvider,
        discoveredId,
      );
      if (matched) {
        byId.set(discoveredId, {
          ...matched,
          modelId: discoveredId,
        });
      }
    }
  }

  const allModels: ModelsDevClassifiedModelV1[] = [...byId.values()]
    .sort((left, right) =>
      left.modelId < right.modelId ? -1 : left.modelId > right.modelId ? 1 : 0,
    )
    .map((model) => ({
      eligibility: classifyModelsDevEligibility(model, envelope),
      model,
    }));

  return {
    allModels,
    eligibleModels: allModels
      .filter((entry) => entry.eligibility.eligible)
      .map((entry) => entry.model),
    providerId: normalizedProvider,
    unsupportedModels: allModels.filter((entry) => !entry.eligibility.eligible),
  };
}

/**
 * Projects eligible Models.dev entries into `CapabilityRegistry` records
 * strictly behind `provenance.source = "provider_metadata"`. Data policy and
 * roles always come from Teyrin's reviewed provider route.
 */
export function modelsDevCapabilities(
  catalogue: ModelsDevCatalogueV1,
  options: ModelsDevCapabilityRegistrationOptions,
): readonly ModelCapability[] {
  const enabled = options.enabledModelIds
    ? new Set(options.enabledModelIds)
    : undefined;
  const classification = classifyProviderModelsFromModelsDev(
    catalogue,
    options.providerId,
    {
      ...options.envelope,
      dataPolicy: options.dataPolicy,
      providerId: options.providerId,
    },
  );

  return classification.allModels
    .filter(
      ({ eligibility, model }) =>
        (!enabled ||
          enabled.has(model.modelId) ||
          [...enabled].some((id) => areModelsDevAliases(id, model.modelId))) &&
        (eligibility.eligible || model.availability !== "available"),
    )
    .map(({ model }) => {
      const evaluation = options.evaluations?.[model.modelId];
      return {
        availability: model.availability,
        ...(model.contextTokens !== undefined
          ? { contextTokens: model.contextTokens }
          : {}),
        correlationGroup: model.correlationGroup,
        dataPolicy: options.dataPolicy,
        displayName: model.displayName,
        effectiveFrom: catalogue.fetchedAt,
        model: model.modelId,
        ...(evaluation ? { performance: { goldenSetScores: evaluation } } : {}),
        ...(model.pricing !== undefined ? { pricing: model.pricing } : {}),
        provenance: {
          confidence: 0.75,
          effectiveFrom: catalogue.fetchedAt,
          expiresAt: catalogue.expiresAt,
          source: "provider_metadata" as const,
        },
        provider: options.providerId,
        roles: [...options.roles],
        supportsJsonSchema: model.supportsStructuredOutput,
        supportsReasoning: model.supportsReasoning,
        supportsToolCalling: model.supportsToolCalling,
        supportsVision: model.supportsImageInput,
        underlyingModelFamily: model.underlyingModelFamily,
      } satisfies ModelCapability;
    });
}

function parseModelsDevModel(
  providerId: string,
  modelId: string,
  row: Record<string, unknown>,
): ModelsDevModelV1 {
  const revision = parseModelsDevRevision(modelId);
  const rawAliases = stringList(row["aliases"], 32);
  const aliases = [
    ...new Set([
      ...revision.aliases,
      ...rawAliases.map((a) => a.toLowerCase()),
    ]),
  ];

  const modalities = isRecord(row["modalities"]) ? row["modalities"] : {};
  const inputModalities = stringList(modalities["input"], 32);
  const outputModalities = stringList(modalities["output"], 32);

  const limit = isRecord(row["limit"]) ? row["limit"] : {};
  const contextTokens = positiveInteger(
    limit["context"] ??
      limit["input"] ??
      row["context_length"] ??
      row["context_window"],
  );
  const maxOutputTokens = positiveInteger(
    limit["output"] ?? row["max_output_tokens"],
  );

  const family = boundedText(row["family"], 120);
  const pricing = parseModelsDevPricing(row["cost"]);
  const correlationBase = `${providerId}/${revision.canonicalId}`.toLowerCase();

  return {
    aliases,
    availability: availabilityOf(row),
    canonicalId: revision.canonicalId,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    correlationGroup: correlationBase,
    displayName: boundedText(row["name"], 200) ?? modelId,
    ...(family ? { family } : {}),
    inputModalities,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    modelId,
    outputModalities,
    ...(pricing !== undefined ? { pricing } : {}),
    providerId,
    ...(revision.revision ? { revision: revision.revision } : {}),
    supportsAttachment: row["attachment"] === true,
    supportsImageInput:
      row["vision"] === true || inputModalities.includes("image"),
    supportsReasoning: row["reasoning"] === true,
    supportsStructuredOutput:
      row["structured_output"] === true || row["json_schema"] === true,
    supportsTemperature: row["temperature"] !== false,
    supportsToolCalling: row["tool_call"] === true || row["tools"] === true,
    underlyingModelFamily: family
      ? `${providerId}/${normalizeCanonicalSlug(family)}`.toLowerCase()
      : correlationBase,
  };
}

function parseModelsDevPricing(cost: unknown): ModelPricing | undefined {
  if (!isRecord(cost)) return undefined;
  const prompt = parseStrictUsdPerMillion(cost["input"]);
  const completion = parseStrictUsdPerMillion(cost["output"]);
  if (prompt === undefined || completion === undefined) return undefined;

  const cacheRead = parseStrictUsdPerMillion(cost["cache_read"]);
  const cacheWrite = parseStrictUsdPerMillion(cost["cache_write"]);
  return {
    ...(cacheWrite !== undefined
      ? { cacheCreationPerMillionTokens: cacheWrite }
      : {}),
    ...(cacheRead !== undefined
      ? { cacheReadPerMillionTokens: cacheRead }
      : {}),
    completionPerMillionTokens: completion,
    currency: "USD",
    promptPerMillionTokens: prompt,
  };
}

function availabilityOf(row: Record<string, unknown>): ModelAvailability {
  if (row["deprecated"] === true || row["retired"] === true) {
    return "deprecated";
  }
  const status = boundedText(row["status"], 64)?.toLowerCase();
  if (status === "deprecated" || status === "retired") return "deprecated";
  if (status === "unavailable" || status === "disabled") return "unavailable";
  return "available";
}

function isEmbeddingOnlyModel(model: ModelsDevModelV1): boolean {
  if (model.outputModalities.includes("embedding")) {
    return !model.outputModalities.includes("text");
  }
  if (
    model.outputModalities.length === 0 &&
    (NON_CHAT_EMBEDDING_PATTERN.test(model.modelId) ||
      (model.family !== undefined &&
        NON_CHAT_EMBEDDING_PATTERN.test(model.family)))
  ) {
    return true;
  }
  return false;
}

function isAudioOnlyModel(model: ModelsDevModelV1): boolean {
  const hasAudioModality =
    model.inputModalities.includes("audio") ||
    model.outputModalities.includes("audio");
  const hasTextOutput = model.outputModalities.includes("text");
  if (hasAudioModality && model.outputModalities.length > 0 && !hasTextOutput) {
    return true;
  }
  if (
    model.outputModalities.length === 0 &&
    (NON_CHAT_AUDIO_PATTERN.test(model.modelId) ||
      (model.family !== undefined && NON_CHAT_AUDIO_PATTERN.test(model.family)))
  ) {
    return true;
  }
  return false;
}

function supportsTextChatOutput(model: ModelsDevModelV1): boolean {
  if (model.outputModalities.length > 0) {
    return model.outputModalities.includes("text");
  }
  if (
    NON_CHAT_IMAGE_ONLY_PATTERN.test(model.modelId) ||
    (model.family !== undefined &&
      NON_CHAT_IMAGE_ONLY_PATTERN.test(model.family))
  ) {
    return false;
  }
  return true;
}

function normalizeCanonicalSlug(slug: string): string {
  return slug
    .trim()
    .toLowerCase()
    .replace(/(\d)\.(\d)/gu, "$1-$2");
}

function providerSectionsFor(
  catalogue: ModelsDevCatalogueV1,
  providerId: string,
): readonly ModelsDevProviderV1[] {
  const sections: ModelsDevProviderV1[] = [];
  const primary = catalogue.providers[providerId];
  if (primary) sections.push(primary);
  if (providerId === "alibaba" && catalogue.providers["alibaba-cn"]) {
    sections.push(catalogue.providers["alibaba-cn"]);
  }
  if (providerId === "minimax" && catalogue.providers["minimax-cn"]) {
    sections.push(catalogue.providers["minimax-cn"]);
  }
  return sections;
}

function selectBestRevisionMatch(
  matches: readonly ModelsDevModelV1[],
): ModelsDevModelV1 {
  return [...matches].sort((left, right) => {
    const leftAvail = left.availability === "available" ? 0 : 1;
    const rightAvail = right.availability === "available" ? 0 : 1;
    if (leftAvail !== rightAvail) return leftAvail - rightAvail;

    const leftUnversioned = left.revision === undefined ? 0 : 1;
    const rightUnversioned = right.revision === undefined ? 0 : 1;
    if (leftUnversioned !== rightUnversioned) {
      return leftUnversioned - rightUnversioned;
    }

    const leftRev = left.revision ?? "";
    const rightRev = right.revision ?? "";
    if (leftRev !== rightRev) return rightRev.localeCompare(leftRev);

    return left.modelId.localeCompare(right.modelId);
  })[0]!;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ModelCatalogueError(
      "The Models.dev catalogue exceeds its permitted size.",
      "invalid_provider_response",
    );
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    const body = await response.text();
    if (Buffer.byteLength(body, "utf8") > maxBytes) {
      throw new ModelCatalogueError(
        "The Models.dev catalogue exceeds its permitted size.",
        "invalid_provider_response",
      );
    }
    return body;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ModelCatalogueError(
          "The Models.dev catalogue exceeds its permitted size.",
          "invalid_provider_response",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

function stringList(value: unknown, maxItems = 128): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .slice(0, maxItems)
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0 && item.length <= 128);
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 100_000_000
    ? value
    : undefined;
}

function boundedText(value: unknown, maximum: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const result = value.trim();
  if (!result || result.length > maximum || /\p{C}/u.test(result)) {
    return undefined;
  }
  return result;
}

function boundedTtl(value: number): number {
  if (!Number.isFinite(value) || value < 60_000 || value > 7 * 24 * 3_600_000) {
    throw new ModelCatalogueError(
      "The Models.dev catalogue cache lifetime is outside its permitted bound.",
      "configuration",
    );
  }
  return value;
}

function boundedTimeout(value: number): number {
  if (!Number.isFinite(value) || value < 500 || value > 120_000) {
    throw new ModelCatalogueError(
      "The Models.dev catalogue timeout is outside its permitted bound.",
      "configuration",
    );
  }
  return value;
}

function boundedMaxBytes(value: number): number {
  if (
    !Number.isSafeInteger(value) ||
    value < 1_024 ||
    value > MAX_ALLOWED_BYTES
  ) {
    throw new ModelCatalogueError(
      "The Models.dev catalogue byte ceiling is outside its permitted bound.",
      "configuration",
    );
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
