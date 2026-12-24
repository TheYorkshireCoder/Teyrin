import { isLocalCliProviderId } from "./local-cli.js";
import type { FetchImplementation } from "./openai-compatible.js";

export interface OllamaModel {
  readonly digest: string;
  readonly modifiedAt: string;
  readonly name: string;
  readonly sizeBytes: number;
}

export interface OllamaModelCapabilities {
  readonly capabilities: readonly string[];
  readonly family?: string;
  readonly hasToolsTemplate: boolean;
  readonly supportsNativeTools: boolean;
}

export interface ProbeOllamaModelCapabilitiesOptions {
  readonly endpoint?: string;
  readonly fetchImplementation?: FetchImplementation;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type LocalMemoryPressureLevel = "critical" | "normal" | "warn";

export interface ResolveSafeLocalContextTokensOptions {
  readonly memoryPressure?: LocalMemoryPressureLevel;
  readonly modelParameterBillions?: number;
  readonly requestedContextTokens?: number;
  readonly totalMemoryGb: number;
}

export interface UnloadOllamaModelOptions {
  readonly baseUrl?: string;
  readonly fetchImplementation?: FetchImplementation;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface UnloadOllamaModelResult {
  readonly reason?: string;
  readonly unloaded: boolean;
}

const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_OLLAMA_SHOW_ENDPOINT = "http://127.0.0.1:11434/api/show";
const DEFAULT_OLLAMA_PROBE_TIMEOUT_MS = 2_500;
const DEFAULT_OLLAMA_UNLOAD_TIMEOUT_MS = 5_000;
const MIN_LOCAL_CONTEXT_TOKENS = 512;
const OLLAMA_CAPABILITY_CACHE_MAX_ENTRIES = 256;

const capabilityProbeCache = new WeakMap<
  FetchImplementation,
  Map<string, OllamaModelCapabilities>
>();

const KNOWN_NATIVE_TOOL_API_PROVIDERS = new Set([
  "anthropic",
  "deepseek",
  "gemini",
  "generic",
  "google",
  "jan",
  "llama-cpp",
  "lm-studio",
  "mlx-lm",
  "openai",
  "openrouter",
]);

const NATIVE_TOOL_OLLAMA_FAMILY_PATTERN =
  /(?:^|[/:._-])(?:qwen2\.5|qwen3(?:\.\d+)?|llama-?3\.[123]|llama-?4|mistral|mixtral|devstral|deepseek-r1|deepseek-v3|gemma3|command-r|glm-?4|granite3(?:\.\d+)?|phi-?4|gpt-oss|kimi)(?=$|[/:._-])/iu;

function assertLoopbackEndpoint(endpoint: string): URL {
  const url = new URL(endpoint);
  if (
    url.protocol !== "http:" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    !["127.0.0.1", "localhost", "::1", "[::1]"].includes(
      url.hostname.toLowerCase(),
    )
  ) {
    throw new TypeError("Ollama discovery is limited to a loopback endpoint.");
  }
  return url;
}

export async function discoverOllamaModels(
  fetchImplementation: FetchImplementation = fetch,
  endpoint = "http://127.0.0.1:11434/api/tags",
): Promise<readonly OllamaModel[]> {
  const url = assertLoopbackEndpoint(endpoint);
  const response = await fetchImplementation(url, { method: "GET" });
  if (!response.ok) throw new Error("Local Ollama discovery failed.");
  const payload = (await response.json()) as {
    models?: readonly {
      digest?: string;
      modified_at?: string;
      name?: string;
      size?: number;
    }[];
  };
  return (payload.models ?? []).flatMap((model) => {
    if (
      !model.name ||
      !model.digest ||
      !model.modified_at ||
      model.size === undefined
    )
      return [];
    return [
      {
        digest: model.digest,
        modifiedAt: model.modified_at,
        name: model.name,
        sizeBytes: model.size,
      },
    ];
  });
}

/** Installed models that produce embeddings, by the names Ollama gives them. */
export function ollamaEmbeddingModels(
  models: readonly OllamaModel[],
): readonly OllamaModel[] {
  return models.filter((model) => /embed|bge|e5-|gte-/iu.test(model.name));
}

/**
 * Embeds texts with a local Ollama model. The endpoint must be loopback, so
 * text never leaves the machine; vectors come back in input order.
 */
export async function embedWithOllama(
  model: string,
  texts: readonly string[],
  options: {
    readonly endpoint?: string;
    readonly fetchImplementation?: FetchImplementation;
    readonly signal?: AbortSignal;
  } = {},
): Promise<readonly Float32Array[]> {
  if (texts.length === 0) return [];
  const url = assertLoopbackEndpoint(
    options.endpoint ?? "http://127.0.0.1:11434/api/embed",
  );
  const response = await (options.fetchImplementation ?? fetch)(url, {
    body: JSON.stringify({ input: texts, model }),
    headers: { "content-type": "application/json" },
    method: "POST",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) throw new Error("Local Ollama embedding failed.");
  const payload = (await response.json()) as {
    embeddings?: readonly (readonly number[])[];
  };
  const embeddings = payload.embeddings ?? [];
  if (
    embeddings.length !== texts.length ||
    embeddings.some(
      (vector) =>
        !Array.isArray(vector) ||
        vector.length === 0 ||
        vector.length !== embeddings[0]!.length ||
        vector.some((value) => typeof value !== "number"),
    )
  ) {
    throw new Error("Local Ollama returned malformed embeddings.");
  }
  return embeddings.map((vector) => Float32Array.from(vector));
}

function emptyOllamaCapabilities(): OllamaModelCapabilities {
  return {
    capabilities: [],
    hasToolsTemplate: false,
    supportsNativeTools: false,
  };
}

function getCacheForFetch(
  fetchImplementation: FetchImplementation,
): Map<string, OllamaModelCapabilities> {
  let cache = capabilityProbeCache.get(fetchImplementation);
  if (!cache) {
    cache = new Map();
    capabilityProbeCache.set(fetchImplementation, cache);
  }
  return cache;
}

function setCachedCapabilities(
  cache: Map<string, OllamaModelCapabilities>,
  key: string,
  value: OllamaModelCapabilities,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, value);
  while (cache.size > OLLAMA_CAPABILITY_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function extractOllamaFamily(
  payload: Record<string, unknown>,
): string | undefined {
  const details = payload["details"];
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const detailsRecord = details as Record<string, unknown>;
    if (
      typeof detailsRecord["family"] === "string" &&
      detailsRecord["family"].trim().length > 0
    ) {
      return detailsRecord["family"].trim();
    }
    if (Array.isArray(detailsRecord["families"])) {
      const firstFamily = detailsRecord["families"].find(
        (entry): entry is string =>
          typeof entry === "string" && entry.trim().length > 0,
      );
      if (firstFamily) return firstFamily.trim();
    }
  }
  const modelInfo = payload["model_info"];
  if (modelInfo && typeof modelInfo === "object" && !Array.isArray(modelInfo)) {
    const arch = (modelInfo as Record<string, unknown>)["general.architecture"];
    if (typeof arch === "string" && arch.trim().length > 0) {
      return arch.trim();
    }
  }
  return undefined;
}

/**
 * Probes a local loopback Ollama `/api/show` endpoint to inspect a model's
 * native tool-calling support (`capabilities` and Go `.Tools` template usage).
 * Rejects non-loopback endpoints, bounds wait time, caches per endpoint+model,
 * and falls back gracefully on network or 404 failures.
 */
export async function probeOllamaModelCapabilities(
  model: string,
  options: ProbeOllamaModelCapabilitiesOptions = {},
): Promise<OllamaModelCapabilities> {
  const url = assertLoopbackEndpoint(
    options.endpoint ?? DEFAULT_OLLAMA_SHOW_ENDPOINT,
  );
  if (url.pathname === "/" || url.pathname === "") {
    url.pathname = "/api/show";
  }

  const trimmedModel = model.trim();
  if (trimmedModel.length === 0 || options.signal?.aborted) {
    return emptyOllamaCapabilities();
  }

  const fetchImplementation = options.fetchImplementation ?? fetch;
  const cache = getCacheForFetch(fetchImplementation);
  const cacheKey = `${url.toString()}\0${trimmedModel}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_OLLAMA_PROBE_TIMEOUT_MS;

  const controller = new AbortController();
  const onParentAbort = () =>
    controller.abort(
      options.signal?.reason ?? new Error("Ollama capability probe aborted."),
    );
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new Error("Ollama capability probe timed out."));
  }, timeoutMs);

  try {
    const response = await fetchImplementation(url, {
      body: JSON.stringify({ model: trimmedModel }),
      headers: { "content-type": "application/json" },
      method: "POST",
      signal: controller.signal,
    });
    if (!response.ok) {
      return emptyOllamaCapabilities();
    }
    const raw = (await response.json()) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return emptyOllamaCapabilities();
    }
    const payload = raw as Record<string, unknown>;
    const capabilities = Array.isArray(payload["capabilities"])
      ? payload["capabilities"]
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
      : [];
    const hasToolsTemplate =
      typeof payload["template"] === "string" &&
      /\B\.Tools\b/u.test(payload["template"]);
    const family = extractOllamaFamily(payload);
    const supportsNativeTools =
      capabilities.some((cap) => cap.toLowerCase() === "tools") ||
      hasToolsTemplate;

    const result: OllamaModelCapabilities = {
      capabilities,
      ...(family !== undefined ? { family } : {}),
      hasToolsTemplate,
      supportsNativeTools,
    };
    setCachedCapabilities(cache, cacheKey, result);
    return result;
  } catch {
    return emptyOllamaCapabilities();
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Determines whether a provider/model route should use native provider tool
 * calling or fall back to Teyrin's nonce-tagged `<teyrin_tool_call>` bridge.
 */
export function supportsNativeToolCalling(
  providerId: string,
  modelId: string,
  probedCapabilities?: {
    readonly capabilities?: readonly string[];
    readonly family?: string;
    readonly hasToolsTemplate?: boolean;
  },
): boolean {
  const normalizedProvider = providerId.trim().toLowerCase();
  if (!normalizedProvider || isLocalCliProviderId(normalizedProvider)) {
    return false;
  }

  const hasProbedTools =
    Boolean(
      probedCapabilities?.capabilities?.some(
        (cap) => cap.trim().toLowerCase() === "tools",
      ),
    ) || probedCapabilities?.hasToolsTemplate === true;

  if (
    normalizedProvider === "ollama" ||
    normalizedProvider.startsWith("ollama-") ||
    normalizedProvider.startsWith("ollama:")
  ) {
    if (hasProbedTools) return true;
    const normalizedModel = modelId.trim().toLowerCase();
    if (
      normalizedModel.length > 0 &&
      NATIVE_TOOL_OLLAMA_FAMILY_PATTERN.test(normalizedModel)
    ) {
      return true;
    }
    const probedFamily = probedCapabilities?.family?.trim().toLowerCase();
    return Boolean(
      probedFamily && NATIVE_TOOL_OLLAMA_FAMILY_PATTERN.test(probedFamily),
    );
  }

  if (
    KNOWN_NATIVE_TOOL_API_PROVIDERS.has(normalizedProvider) ||
    normalizedProvider.startsWith("openrouter-") ||
    normalizedProvider.startsWith("openai-") ||
    normalizedProvider.startsWith("generic-") ||
    normalizedProvider.startsWith("lm-studio-") ||
    normalizedProvider.startsWith("llama-cpp-") ||
    normalizedProvider.startsWith("mlx-lm-") ||
    normalizedProvider.startsWith("jan-")
  ) {
    return true;
  }

  return hasProbedTools;
}

/**
 * Resolves a measured, memory-safe local context window (`num_ctx`) for local
 * inference servers (Ollama, MLX-LM, llama.cpp). Never defaults blindly to
 * 128K on constrained unified-memory hosts such as a 16GB Mac mini:
 * - Critical pressure: caps at `4_096` tokens.
 * - <= 16GB RAM: defaults to `16_384` (normal, <= 14B model) or `8_192`
 *   (larger models > 14B or `"warn"` pressure), and caps excessive requests.
 * - <= 32GB RAM: defaults to `32_768` (normal, <= 32B) or `16_384` (larger
 *   models or `"warn"` pressure).
 * - > 32GB RAM: defaults to `65_536` (normal, <= 50B) or `32_768` (`"warn"`
 *   or larger models).
 */
export function resolveSafeLocalContextTokens(
  options: ResolveSafeLocalContextTokensOptions,
): number {
  const totalMemoryGb =
    Number.isFinite(options.totalMemoryGb) && options.totalMemoryGb > 0
      ? options.totalMemoryGb
      : 8;
  const pressure: LocalMemoryPressureLevel = options.memoryPressure ?? "normal";
  const paramsB =
    typeof options.modelParameterBillions === "number" &&
    Number.isFinite(options.modelParameterBillions) &&
    options.modelParameterBillions > 0
      ? options.modelParameterBillions
      : undefined;

  let safeCeiling: number;
  if (pressure === "critical") {
    safeCeiling = 4_096;
  } else if (pressure === "warn") {
    if (totalMemoryGb <= 16) {
      safeCeiling = 8_192;
    } else if (totalMemoryGb <= 32) {
      safeCeiling = paramsB !== undefined && paramsB > 32 ? 8_192 : 16_384;
    } else {
      safeCeiling = paramsB !== undefined && paramsB > 50 ? 16_384 : 32_768;
    }
  } else {
    if (totalMemoryGb <= 8) {
      safeCeiling = paramsB !== undefined && paramsB <= 4 ? 8_192 : 4_096;
    } else if (totalMemoryGb <= 16) {
      safeCeiling = paramsB !== undefined && paramsB > 14 ? 8_192 : 16_384;
    } else if (totalMemoryGb <= 32) {
      safeCeiling = paramsB !== undefined && paramsB > 32 ? 16_384 : 32_768;
    } else {
      safeCeiling = paramsB !== undefined && paramsB > 50 ? 32_768 : 65_536;
    }
  }

  if (
    typeof options.requestedContextTokens === "number" &&
    Number.isFinite(options.requestedContextTokens) &&
    options.requestedContextTokens > 0
  ) {
    const requested = Math.max(
      MIN_LOCAL_CONTEXT_TOKENS,
      Math.floor(options.requestedContextTokens),
    );
    return Math.min(requested, safeCeiling);
  }

  return safeCeiling;
}

/**
 * Explicitly unloads a resident local Ollama model by sending a loopback-only
 * `POST /api/generate` request with `{ model, keep_alive: 0 }`. Rejects any
 * non-loopback `baseUrl` strictly before issuing network I/O.
 */
export async function unloadOllamaModel(
  modelId: string,
  options: UnloadOllamaModelOptions = {},
): Promise<UnloadOllamaModelResult> {
  const url = assertLoopbackEndpoint(
    options.baseUrl ?? DEFAULT_OLLAMA_BASE_URL,
  );
  if (
    url.pathname === "/" ||
    url.pathname === "" ||
    !url.pathname.endsWith("/api/generate")
  ) {
    url.pathname = "/api/generate";
  }

  const trimmedModel = modelId.trim();
  if (trimmedModel.length === 0) {
    return {
      reason: "Model ID is required to unload an Ollama model.",
      unloaded: false,
    };
  }
  if (options.signal?.aborted) {
    return {
      reason: "Ollama unload request was aborted before dispatch.",
      unloaded: false,
    };
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_OLLAMA_UNLOAD_TIMEOUT_MS;

  const controller = new AbortController();
  const onParentAbort = () =>
    controller.abort(
      options.signal?.reason ?? new Error("Ollama model unload aborted."),
    );
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new Error("Ollama model unload timed out."));
  }, timeoutMs);

  try {
    const response = await (options.fetchImplementation ?? fetch)(url, {
      body: JSON.stringify({ keep_alive: 0, model: trimmedModel }),
      headers: { "content-type": "application/json" },
      method: "POST",
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        reason: `Ollama unload failed with HTTP ${response.status}.`,
        unloaded: false,
      };
    }
    return { unloaded: true };
  } catch (error) {
    const timedOut =
      error instanceof Error &&
      error.message.toLowerCase().includes("timed out");
    return {
      reason: timedOut
        ? "Ollama unload request timed out."
        : "Ollama unload request failed to reach local server.",
      unloaded: false,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Unloads a local model on Ollama, or returns a clear non-fatal notice for
 * external local servers (MLX-LM, LM Studio, llama.cpp, Jan) that manage
 * model lifetime outside Ollama's `/api/generate` API.
 */
export async function unloadLocalModelGracefully(input: {
  readonly baseUrl?: string;
  readonly fetchImplementation?: FetchImplementation;
  readonly modelId: string;
  readonly serverId: "jan" | "llama-cpp" | "lm-studio" | "mlx-lm" | "ollama";
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<UnloadOllamaModelResult> {
  if (input.serverId !== "ollama") {
    return {
      reason: `${input.serverId} manages model memory lifecycle externally; no unload command was sent.`,
      unloaded: false,
    };
  }
  return unloadOllamaModel(input.modelId, {
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    ...(input.fetchImplementation
      ? { fetchImplementation: input.fetchImplementation }
      : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  });
}
