import type { DataClassification, ModelRole } from "@teyrin/contracts";

import type {
  ModelAvailability,
  ModelCapability,
  ModelDataPolicy,
  ModelPricing,
} from "./capability-registry.js";
import type { FetchImplementation } from "./openai-compatible.js";

const OPENROUTER_ORIGIN = "https://openrouter.ai";
const USER_CATALOGUE_PATH = "/api/v1/models/user";
const PUBLIC_CATALOGUE_PATH = "/api/v1/models";
const MAX_CATALOGUE_BYTES = 8 * 1024 * 1024;
const MAX_CATALOGUE_ENTRIES = 2_000;
const MAX_CATALOGUE_RAW_ROWS = 20_000;
const MAX_PROVIDER_MODELS_BYTES = 4 * 1024 * 1024;
const MAX_PROVIDER_MODELS_ENTRIES = 2_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_PROVIDER_MODELS_TIMEOUT_MS = 15_000;
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1_000;
const SAFE_PROVIDER_MODEL_SLUG_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u;
const SAFE_OPENROUTER_MODEL_SLUG_PATTERN =
  /^~?[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u;
const OPENAI_NON_CHAT_MODEL_PATTERN =
  /embedding|whisper|tts|dall-e|moderation|realtime|transcribe|image|sora/iu;

/** Bumped whenever the cached projection shape or parsing rules change. */
export const MODEL_CATALOGUE_SCHEMA_VERSION = 2 as const;

export class ModelCatalogueError extends Error {
  constructor(
    message: string,
    readonly code:
      | "configuration"
      | "credential_rejected"
      | "invalid_provider_response"
      | "provider_unavailable",
  ) {
    super(message);
    this.name = "ModelCatalogueError";
  }
}

/** One catalogue row after projection. Provider text is bounded, never trusted. */
export interface CatalogueModelV1 {
  readonly author: string;
  readonly availability: ModelAvailability;
  readonly contextTokens?: number;
  readonly correlationGroup: string;
  readonly displayName: string;
  readonly modelId: string;
  /**
   * Present only when the provider quoted a readable price. A missing value
   * means unknown, never free; consumers must not substitute zero.
   */
  readonly pricing?: ModelPricing;
  readonly supportsImageInput: boolean;
  readonly supportsReasoning: boolean;
  readonly supportsStructuredOutput: boolean;
  readonly supportsToolCalling: boolean;
  readonly underlyingModelFamily: string;
}

export interface ModelCatalogueV1 {
  readonly ceiling?: number;
  readonly etag?: string;
  readonly expiresAt: string;
  readonly fetchedAt: string;
  readonly models: readonly CatalogueModelV1[];
  readonly providerId: string;
  readonly schemaVersion: typeof MODEL_CATALOGUE_SCHEMA_VERSION;
  readonly source: "user_catalogue" | "public_catalogue";
  readonly totalCount?: number;
  readonly truncated?: boolean;
}

export interface FetchCatalogueOptions {
  readonly cached?: ModelCatalogueV1;
  readonly fetchImplementation?: FetchImplementation;
  readonly now?: () => Date;
  readonly timeoutMs?: number;
  readonly ttlMs?: number;
}

/**
 * Retrieves the connected account's OpenRouter catalogue.
 *
 * The response is untrusted provider metadata. It may describe availability and
 * narrow supported parameters; it can never widen Teyrin authority, so nothing
 * here produces a data policy, a role or an action capability. The API key is
 * used inside this call and never returned, cached or projected.
 */
export async function fetchOpenRouterCatalogue(
  apiKey: string,
  options: FetchCatalogueOptions = {},
): Promise<ModelCatalogueV1> {
  if (typeof apiKey !== "string" || !apiKey.trim() || /\s/u.test(apiKey)) {
    throw new ModelCatalogueError(
      "An OpenRouter credential is required to read its model catalogue.",
      "configuration",
    );
  }
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const now = options.now ?? (() => new Date());
  const ttlMs = boundedTtl(options.ttlMs ?? DEFAULT_TTL_MS);

  // The account-filtered endpoint applies that user's provider, privacy and
  // guardrail settings, so it is always preferred over the public list.
  const attempts: readonly {
    readonly path: string;
    readonly source: ModelCatalogueV1["source"];
  }[] = [
    { path: USER_CATALOGUE_PATH, source: "user_catalogue" },
    { path: PUBLIC_CATALOGUE_PATH, source: "public_catalogue" },
  ];

  const reusableCached =
    options.cached?.schemaVersion === MODEL_CATALOGUE_SCHEMA_VERSION
      ? options.cached
      : undefined;

  let lastError: ModelCatalogueError | undefined;
  for (const attempt of attempts) {
    try {
      const response = await request(
        fetchImplementation,
        attempt.path,
        apiKey,
        options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        reusableCached?.etag,
      );
      if (response.notModified && reusableCached) {
        return {
          ...reusableCached,
          expiresAt: new Date(now().getTime() + ttlMs).toISOString(),
          fetchedAt: now().toISOString(),
        };
      }
      const projected = projectCatalogue(response.value);
      return {
        ...(projected.truncated
          ? {
              ceiling: MAX_CATALOGUE_ENTRIES,
              totalCount: projected.totalCount,
              truncated: true,
            }
          : { totalCount: projected.totalCount, truncated: false }),
        ...(response.etag ? { etag: response.etag } : {}),
        expiresAt: new Date(now().getTime() + ttlMs).toISOString(),
        fetchedAt: now().toISOString(),
        models: projected.models,
        providerId: "openrouter",
        schemaVersion: MODEL_CATALOGUE_SCHEMA_VERSION,
        source: attempt.source,
      };
    } catch (error) {
      if (
        error instanceof ModelCatalogueError &&
        error.code === "credential_rejected"
      ) {
        throw error;
      }
      lastError =
        error instanceof ModelCatalogueError
          ? error
          : new ModelCatalogueError(
              "OpenRouter is unavailable.",
              "provider_unavailable",
            );
    }
  }
  throw (
    lastError ??
    new ModelCatalogueError(
      "OpenRouter is unavailable.",
      "provider_unavailable",
    )
  );
}

export function isCatalogueFresh(
  catalogue: ModelCatalogueV1,
  now = new Date(),
): boolean {
  return (
    catalogue.schemaVersion === MODEL_CATALOGUE_SCHEMA_VERSION &&
    Date.parse(catalogue.expiresAt) > now.getTime()
  );
}

export interface CatalogueSearchFilters {
  readonly maximumPromptPerMillionTokens?: number;
  readonly minimumContextTokens?: number;
  readonly query?: string;
  readonly requiresImageInput?: boolean;
  readonly requiresReasoning?: boolean;
  readonly requiresStructuredOutput?: boolean;
  readonly requiresToolCalling?: boolean;
}

/** Deterministic catalogue search over name, slug and author. */
export function searchCatalogue(
  catalogue: ModelCatalogueV1,
  filters: CatalogueSearchFilters = {},
): readonly CatalogueModelV1[] {
  const query = filters.query?.trim().toLowerCase();
  return catalogue.models
    .filter((model) => {
      if (
        query &&
        !`${model.modelId} ${model.displayName} ${model.author}`
          .toLowerCase()
          .includes(query)
      ) {
        return false;
      }
      if (filters.requiresToolCalling && !model.supportsToolCalling)
        return false;
      if (filters.requiresImageInput && !model.supportsImageInput) return false;
      if (filters.requiresStructuredOutput && !model.supportsStructuredOutput)
        return false;
      if (filters.requiresReasoning && !model.supportsReasoning) return false;
      if (
        filters.minimumContextTokens !== undefined &&
        (model.contextTokens === undefined ||
          model.contextTokens < filters.minimumContextTokens)
      ) {
        return false;
      }
      if (filters.maximumPromptPerMillionTokens === undefined) return true;
      // Unknown pricing must not pass a price ceiling; it is not cheap, it is
      // simply unproven.
      return (
        model.pricing !== undefined &&
        model.pricing.promptPerMillionTokens <=
          filters.maximumPromptPerMillionTokens
      );
    })
    .slice()
    .sort((left, right) =>
      left.modelId < right.modelId ? -1 : left.modelId > right.modelId ? 1 : 0,
    );
}

export interface CatalogueRegistrationOptions {
  /**
   * The reviewed data policy of the provider profile this catalogue was read
   * through. Provider metadata never supplies a policy of its own.
   */
  readonly dataPolicy: ModelDataPolicy;
  /** Roles Teyrin has reviewed this provider route for. */
  readonly roles: readonly ModelRole[];
  /** Optional per-model Teyrin evaluation evidence, keyed by model id. */
  readonly evaluations?: Readonly<
    Record<string, Readonly<Partial<Record<ModelRole, number>>>>
  >;
  /** Only these model ids are enabled by the user; omit to enable all. */
  readonly enabledModelIds?: readonly string[];
}

/**
 * Projects catalogue rows into registry capabilities.
 *
 * Capability flags are intersected with what the reviewed provider route
 * already permits, and the data policy comes from that reviewed route, so a
 * provider claiming a competence cannot grant one. Deprecated and unavailable
 * models are still projected, carrying their state, so historical review traces
 * keep resolving while Automatic excludes them.
 */
export function catalogueCapabilities(
  catalogue: ModelCatalogueV1,
  options: CatalogueRegistrationOptions,
): readonly ModelCapability[] {
  const enabled = options.enabledModelIds
    ? new Set(options.enabledModelIds)
    : undefined;
  return catalogue.models
    .filter((model) => !enabled || enabled.has(model.modelId))
    .map((model) => {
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
          confidence: catalogue.source === "user_catalogue" ? 0.9 : 0.6,
          effectiveFrom: catalogue.fetchedAt,
          expiresAt: catalogue.expiresAt,
          source: "provider_metadata" as const,
        },
        provider: catalogue.providerId,
        roles: [...options.roles],
        supportsJsonSchema: model.supportsStructuredOutput,
        supportsReasoning: model.supportsReasoning,
        supportsToolCalling: model.supportsToolCalling,
        supportsVision: model.supportsImageInput,
        underlyingModelFamily: model.underlyingModelFamily,
      } satisfies ModelCapability;
    });
}

async function request(
  fetchImplementation: FetchImplementation,
  path: string,
  apiKey: string,
  timeoutMs: number,
  etag: string | undefined,
): Promise<{
  readonly etag?: string;
  readonly notModified: boolean;
  readonly value: unknown;
}> {
  const url = new URL(path, OPENROUTER_ORIGIN);
  if (url.origin !== OPENROUTER_ORIGIN) {
    throw new ModelCatalogueError(
      "The catalogue route escaped the approved OpenRouter origin.",
      "configuration",
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImplementation(url.toString(), {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`,
        ...(etag ? { "If-None-Match": etag } : {}),
      },
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });
    if (response.status === 304) {
      return { notModified: true, value: undefined };
    }
    if (response.status === 401 || response.status === 403) {
      throw new ModelCatalogueError(
        "OpenRouter rejected the stored credential.",
        "credential_rejected",
      );
    }
    if (!response.ok) {
      throw new ModelCatalogueError(
        "OpenRouter returned an unusable catalogue response.",
        "provider_unavailable",
      );
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_CATALOGUE_BYTES) {
      throw new ModelCatalogueError(
        "The OpenRouter catalogue exceeds its permitted size.",
        "invalid_provider_response",
      );
    }
    const body = await response.text();
    if (Buffer.byteLength(body, "utf8") > MAX_CATALOGUE_BYTES) {
      throw new ModelCatalogueError(
        "The OpenRouter catalogue exceeds its permitted size.",
        "invalid_provider_response",
      );
    }
    const responseEtag = response.headers.get("etag");
    try {
      return {
        ...(responseEtag && responseEtag.length <= 512
          ? { etag: responseEtag }
          : {}),
        notModified: false,
        value: JSON.parse(body) as unknown,
      };
    } catch {
      throw new ModelCatalogueError(
        "OpenRouter returned invalid catalogue JSON.",
        "invalid_provider_response",
      );
    }
  } catch (error) {
    if (error instanceof ModelCatalogueError) throw error;
    throw new ModelCatalogueError(
      controller.signal.aborted
        ? "The OpenRouter catalogue request timed out."
        : "OpenRouter is unavailable.",
      "provider_unavailable",
    );
  } finally {
    clearTimeout(timer);
  }
}

function projectCatalogue(value: unknown): {
  readonly models: readonly CatalogueModelV1[];
  readonly totalCount: number;
  readonly truncated: boolean;
} {
  const rows = isRecord(value) ? value["data"] : undefined;
  if (!Array.isArray(rows) || rows.length > MAX_CATALOGUE_RAW_ROWS) {
    throw new ModelCatalogueError(
      "The OpenRouter catalogue payload is not a bounded model list.",
      "invalid_provider_response",
    );
  }
  const seen = new Set<string>();
  const models: CatalogueModelV1[] = [];
  let totalValid = 0;
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const modelId = boundedText(row["id"], 200);
    // A malformed row is skipped rather than failing the whole catalogue: one
    // unknown provider field must not remove every model the user can choose.
    if (!modelId || !isSafeOpenRouterModelSlug(modelId) || seen.has(modelId)) {
      continue;
    }
    seen.add(modelId);
    totalValid += 1;
    if (models.length >= MAX_CATALOGUE_ENTRIES) {
      continue;
    }
    const architecture = isRecord(row["architecture"])
      ? row["architecture"]
      : {};
    const supported = stringList(row["supported_parameters"]);
    const inputModalities = stringList(architecture["input_modalities"]);
    const family = modelFamily(modelId);
    const pricing = pricingOf(row["pricing"]);
    models.push({
      author: family.author,
      availability: availabilityOf(row),
      ...(positiveInteger(row["context_length"]) !== undefined
        ? { contextTokens: positiveInteger(row["context_length"])! }
        : {}),
      correlationGroup: family.correlationGroup,
      displayName: boundedText(row["name"], 200) ?? modelId,
      modelId,
      ...(pricing !== undefined ? { pricing } : {}),
      supportsImageInput: inputModalities.includes("image"),
      supportsReasoning:
        supported.includes("reasoning") ||
        supported.includes("include_reasoning"),
      supportsStructuredOutput:
        supported.includes("structured_outputs") ||
        supported.includes("response_format"),
      supportsToolCalling:
        supported.includes("tools") || supported.includes("tool_choice"),
      underlyingModelFamily: family.underlyingModelFamily,
    });
  }
  if (models.length === 0) {
    throw new ModelCatalogueError(
      "The OpenRouter catalogue contained no usable models.",
      "invalid_provider_response",
    );
  }
  return {
    models,
    totalCount: totalValid,
    truncated: totalValid > MAX_CATALOGUE_ENTRIES,
  };
}

/**
 * Derives the underlying family from the slug so that the same model reached
 * directly and through an aggregator collapses to one reviewer. Route suffixes
 * such as `:free`, `:nitro` or `:extended` are variants of one model, not
 * separate families.
 */
function modelFamily(modelId: string): {
  readonly author: string;
  readonly correlationGroup: string;
  readonly underlyingModelFamily: string;
} {
  const [authorPart, ...rest] = modelId.split("/");
  const author = rest.length > 0 ? authorPart! : "openrouter";
  const slug = (rest.length > 0 ? rest.join("/") : modelId).split(":")[0]!;
  const family = `${author}/${slug}`.toLowerCase();
  return {
    author,
    correlationGroup: family,
    underlyingModelFamily: family,
  };
}

function availabilityOf(row: Record<string, unknown>): ModelAvailability {
  if (row["deprecated"] === true) return "deprecated";
  const status = boundedText(row["status"], 64)?.toLowerCase();
  if (status === "deprecated") return "deprecated";
  if (status === "unavailable" || status === "disabled") return "unavailable";
  return "available";
}

/**
 * OpenRouter quotes USD per token as a decimal string. A readable quote is
 * converted exactly; anything missing or unreadable stays unknown. Unknown is
 * never coerced to zero, because zero means "verified free" and would make an
 * unpriced route look cheapest.
 */
function pricingOf(value: unknown): ModelPricing | undefined {
  if (!isRecord(value)) return undefined;
  const prompt = perMillion(value["prompt"]);
  const completion = perMillion(value["completion"]);
  if (prompt === undefined || completion === undefined) return undefined;
  // Music models charge per request and quote nothing for tokens. Zero would
  // call them free, so their price stays unknown.
  const request = perMillion(value["request"]);
  if (prompt === 0 && completion === 0 && request) return undefined;
  return {
    completionPerMillionTokens: completion,
    // OpenRouter quotes USD per token. Recording that explicitly stops the
    // figure being read as sterling further downstream.
    currency: "USD",
    promptPerMillionTokens: prompt,
  };
}

const STRICT_DECIMAL_NUMBER = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

function perMillion(value: unknown): number | undefined {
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
  return Number((parsed * 1_000_000).toFixed(6));
}

function stringList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .slice(0, 128)
    .map((item) => item.toLowerCase());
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
      "The catalogue cache lifetime is outside its permitted bound.",
      "configuration",
    );
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Kept for callers that persist a classification alongside a cached route. */
export type CatalogueClassification = DataClassification;

export type LiveModelsProviderId =
  | "alibaba"
  | "allmodels"
  | "anthropic"
  | "deepseek"
  | "google"
  | "minimax"
  | "mistral"
  | "nvidia"
  | "openai";

export interface ProviderModelEntryV1 {
  readonly contextTokens?: number;
  readonly displayName?: string;
  readonly id: string;
}

export interface ProviderModelDiscoveryResultV1 {
  readonly ceiling?: number;
  readonly fetchedAt: string;
  readonly models: readonly ProviderModelEntryV1[];
  readonly providerId: LiveModelsProviderId;
  readonly source: "fallback" | "live";
  readonly totalCount?: number;
  readonly truncated?: boolean;
}

export interface FetchProviderModelsOptions {
  readonly fetchImplementation?: FetchImplementation;
  readonly now?: () => Date;
  readonly timeoutMs?: number;
}

interface ProviderModelsEndpointConfig {
  readonly authKind: "anthropic" | "bearer" | "google";
  readonly displayName: string;
  readonly origin: string;
  readonly path: string;
}

const PROVIDER_MODELS_ENDPOINTS: Readonly<
  Record<Exclude<LiveModelsProviderId, "minimax">, ProviderModelsEndpointConfig>
> = {
  alibaba: {
    authKind: "bearer",
    displayName: "Alibaba Cloud",
    origin: "https://dashscope-intl.aliyuncs.com",
    path: "/compatible-mode/v1/models",
  },
  allmodels: {
    authKind: "bearer",
    displayName: "AllModels",
    origin: "https://api.allmodels.io",
    path: "/oai/models",
  },
  anthropic: {
    authKind: "anthropic",
    displayName: "Anthropic",
    origin: "https://api.anthropic.com",
    path: "/v1/models",
  },
  deepseek: {
    authKind: "bearer",
    displayName: "DeepSeek",
    origin: "https://api.deepseek.com",
    path: "/models",
  },
  google: {
    authKind: "google",
    displayName: "Google Gemini",
    origin: "https://generativelanguage.googleapis.com",
    path: "/v1beta/models",
  },
  mistral: {
    authKind: "bearer",
    displayName: "Mistral AI",
    origin: "https://api.mistral.ai",
    path: "/v1/models",
  },
  nvidia: {
    authKind: "bearer",
    displayName: "NVIDIA",
    origin: "https://integrate.api.nvidia.com",
    path: "/v1/models",
  },
  openai: {
    authKind: "bearer",
    displayName: "OpenAI",
    origin: "https://api.openai.com",
    path: "/v1/models",
  },
};

function isLiveModelsProviderId(value: unknown): value is LiveModelsProviderId {
  return (
    value === "minimax" ||
    (typeof value === "string" &&
      Object.prototype.hasOwnProperty.call(PROVIDER_MODELS_ENDPOINTS, value))
  );
}

function isSafeProviderModelSlug(value: string): boolean {
  return (
    SAFE_PROVIDER_MODEL_SLUG_PATTERN.test(value) &&
    !value.includes("..") &&
    !value.includes("//")
  );
}

function isSafeOpenRouterModelSlug(value: string): boolean {
  return (
    value.length <= 200 &&
    SAFE_OPENROUTER_MODEL_SLUG_PATTERN.test(value) &&
    !value.includes("..") &&
    !value.includes("//")
  );
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  providerLabel: string,
): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ModelCatalogueError(
      `The ${providerLabel} model list exceeds its permitted size.`,
      "invalid_provider_response",
    );
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    const body = await response.text();
    if (Buffer.byteLength(body, "utf8") > maxBytes) {
      throw new ModelCatalogueError(
        `The ${providerLabel} model list exceeds its permitted size.`,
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
          `The ${providerLabel} model list exceeds its permitted size.`,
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

function projectProviderModels(
  providerId: Exclude<LiveModelsProviderId, "minimax">,
  payload: unknown,
  providerLabel: string,
): {
  readonly models: readonly ProviderModelEntryV1[];
  readonly totalCount: number;
  readonly truncated: boolean;
} {
  const rows =
    providerId === "google"
      ? isRecord(payload)
        ? payload["models"]
        : undefined
      : isRecord(payload)
        ? (payload["data"] ?? payload["models"])
        : Array.isArray(payload)
          ? payload
          : undefined;
  if (!Array.isArray(rows) || rows.length > MAX_CATALOGUE_RAW_ROWS) {
    throw new ModelCatalogueError(
      `The ${providerLabel} model list payload is not a bounded array.`,
      "invalid_provider_response",
    );
  }
  const seen = new Set<string>();
  const models: ProviderModelEntryV1[] = [];
  let totalValid = 0;
  for (const row of rows) {
    if (!isRecord(row)) continue;
    if (providerId === "google") {
      const methods = stringList(row["supportedGenerationMethods"]);
      if (!methods.includes("generatecontent")) continue;
      const rawName = boundedText(row["name"], 240);
      if (!rawName) continue;
      const stripped = rawName.startsWith("models/")
        ? rawName.slice("models/".length)
        : rawName;
      if (!isSafeProviderModelSlug(stripped) || seen.has(stripped)) continue;
      seen.add(stripped);
      totalValid += 1;
      if (models.length >= MAX_PROVIDER_MODELS_ENTRIES) continue;
      const displayName = boundedText(row["displayName"], 200);
      const contextTokens = positiveInteger(row["inputTokenLimit"]);
      models.push({
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(displayName ? { displayName } : {}),
        id: stripped,
      });
      continue;
    }

    const rawId = boundedText(row["id"] ?? row["name"], 200);
    if (!rawId || !isSafeProviderModelSlug(rawId) || seen.has(rawId)) continue;
    if (providerId === "openai" && OPENAI_NON_CHAT_MODEL_PATTERN.test(rawId)) {
      continue;
    }
    seen.add(rawId);
    totalValid += 1;
    if (models.length >= MAX_PROVIDER_MODELS_ENTRIES) continue;
    const displayName = boundedText(row["display_name"] ?? row["name"], 200);
    const contextTokens = positiveInteger(
      row["context_length"] ?? row["context_window"] ?? row["max_tokens"],
    );
    models.push({
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(displayName && displayName !== rawId ? { displayName } : {}),
      id: rawId,
    });
  }
  return {
    models,
    totalCount: totalValid,
    truncated: totalValid > MAX_PROVIDER_MODELS_ENTRIES,
  };
}

/**
 * Retrieves live available models from a first-party provider API.
 *
 * The API key is sent strictly via provider-appropriate request headers (never
 * in URL query strings) and is never returned or included in errors/logs.
 */
export async function fetchProviderModels(
  providerId: string,
  apiKey: string,
  options: FetchProviderModelsOptions = {},
): Promise<ProviderModelDiscoveryResultV1> {
  if (!isLiveModelsProviderId(providerId)) {
    throw new ModelCatalogueError(
      "Unsupported provider for live model discovery.",
      "configuration",
    );
  }
  if (typeof apiKey !== "string" || !apiKey.trim() || /\s/u.test(apiKey)) {
    throw new ModelCatalogueError(
      "A valid provider credential is required to refresh models.",
      "configuration",
    );
  }
  const now = options.now ?? (() => new Date());
  if (providerId === "minimax") {
    return {
      fetchedAt: now().toISOString(),
      models: [],
      providerId: "minimax",
      source: "fallback",
    };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_MODELS_TIMEOUT_MS;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 120_000
  ) {
    throw new ModelCatalogueError(
      "The provider model discovery timeout is out of range.",
      "configuration",
    );
  }

  const config = PROVIDER_MODELS_ENDPOINTS[providerId];
  const url = new URL(config.path, config.origin);
  if (
    url.origin !== config.origin ||
    url.protocol !== "https:" ||
    url.search !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new ModelCatalogueError(
      "The provider model discovery route escaped its approved origin.",
      "configuration",
    );
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (config.authKind === "bearer") {
    headers["Authorization"] = `Bearer ${apiKey}`;
  } else if (config.authKind === "anthropic") {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    headers["x-goog-api-key"] = apiKey;
  }

  const fetchImplementation = options.fetchImplementation ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImplementation(url.toString(), {
      headers,
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });
    if (response.status === 401 || response.status === 403) {
      throw new ModelCatalogueError(
        `${config.displayName} rejected the stored credential.`,
        "credential_rejected",
      );
    }
    if (!response.ok) {
      throw new ModelCatalogueError(
        `${config.displayName} returned an unusable model list response.`,
        "provider_unavailable",
      );
    }
    const body = await readBoundedResponseText(
      response,
      MAX_PROVIDER_MODELS_BYTES,
      config.displayName,
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(body) as unknown;
    } catch {
      throw new ModelCatalogueError(
        `${config.displayName} returned invalid model list JSON.`,
        "invalid_provider_response",
      );
    }
    const projected = projectProviderModels(
      providerId,
      parsed,
      config.displayName,
    );
    return {
      ...(projected.truncated
        ? {
            ceiling: MAX_PROVIDER_MODELS_ENTRIES,
            totalCount: projected.totalCount,
            truncated: true,
          }
        : { totalCount: projected.totalCount, truncated: false }),
      fetchedAt: now().toISOString(),
      models: projected.models,
      providerId,
      source: "live",
    };
  } catch (error) {
    if (error instanceof ModelCatalogueError) throw error;
    throw new ModelCatalogueError(
      controller.signal.aborted
        ? `The ${config.displayName} model discovery request timed out.`
        : `${config.displayName} is unavailable.`,
      "provider_unavailable",
    );
  } finally {
    clearTimeout(timer);
  }
}
