import { createHash } from "node:crypto";

import type {
  ApprovedEndpointProfileV2,
  DataClassification,
  ModelExecutionPolicyV2,
} from "@teyrin/contracts" with { "resolution-mode": "import" };

const MODEL_EXECUTION_V2_CONTRACT_VERSION = "2026-08-12" as const;

export type FounderProviderId =
  | "alibaba"
  | "allmodels"
  | "anthropic"
  | "deepseek"
  | "generic"
  | "google"
  | "minimax"
  | "mistral"
  | "nvidia"
  | "ollama"
  | "openai"
  | "openrouter"
  | "teyrin";

export type CloudFounderProviderId = Exclude<FounderProviderId, "ollama">;

export const CLOUD_FOUNDER_PROVIDER_IDS: readonly CloudFounderProviderId[] = [
  "alibaba",
  "allmodels",
  "anthropic",
  "deepseek",
  "generic",
  "google",
  "minimax",
  "mistral",
  "nvidia",
  "openai",
  "openrouter",
  "teyrin",
] as const;

export const FOUNDER_PROVIDER_IDS: readonly FounderProviderId[] = [
  ...CLOUD_FOUNDER_PROVIDER_IDS,
  "ollama",
] as const;

export function isCloudFounderProviderId(
  value: unknown,
): value is CloudFounderProviderId {
  return (
    typeof value === "string" &&
    (CLOUD_FOUNDER_PROVIDER_IDS as readonly string[]).includes(value)
  );
}

export function isFounderProviderId(
  value: unknown,
): value is FounderProviderId {
  return (
    typeof value === "string" &&
    (FOUNDER_PROVIDER_IDS as readonly string[]).includes(value)
  );
}

export interface FounderProviderDefinition {
  /** Present only for a user-approved generic profile. It never reaches the renderer. */
  readonly configurationDigest?: string;
  readonly displayName: string;
  readonly id: FounderProviderId;
  /** When true, only used when explicitly chosen by the owner; Auto never picks it. */
  readonly manualOnly?: boolean;
  readonly policy: ModelExecutionPolicyV2;
  readonly requiresCredential: boolean;
  readonly scheduledPricingCeilingUsdCentsPerMillionTokens: number | null;
}

/**
 * Safe presentation metadata. This is deliberately separate from provider
 * policy: it helps a person choose a configured route but cannot grant an
 * endpoint, a credential, a classification allowance, or a capability.
 */
export interface FounderProviderGuidanceV1 {
  readonly capabilities: readonly ("chat" | "local" | "research")[];
  readonly description: string;
  readonly recommendedFor: string;
}

export interface GenericProviderConfigurationV1 {
  readonly configurationDigest: string;
  readonly endpoint: string;
  readonly host: string;
  readonly model: string;
  readonly path: string;
  readonly version: "generic-provider-configuration-v1";
}

/**
 * The most a single reply may contain.
 *
 * A reviewer answers with a bounded list of findings, each of bounded length,
 * so this is generous rather than tight. The stream ceilings below are derived
 * from it rather than chosen beside it.
 */
const MAX_COMPLETION_TOKENS = 32_000;

/**
 * A streamed event carries about one token, and some carry none at all - the
 * opening role event, the closing usage event, keep-alives. Two events per
 * permitted token is therefore a real ceiling on a runaway stream while still
 * admitting every reply the completion budget allows.
 */
const MAX_STREAM_EVENTS = MAX_COMPLETION_TOKENS * 2;

const STANDARD_LIMITS = {
  // Each event is a small JSON envelope around its token, so the byte ceiling
  // follows the event ceiling for the same reason.
  maxBytes: MAX_STREAM_EVENTS * 160,
  // Derived, not chosen. These three were picked independently and drifted
  // apart: the completion budget was raised to 64,000 while the event ceiling
  // stayed at 20,000, so a reply the completion budget expressly permitted was
  // cut off at roughly a third of it - reported as "Provider stream exceeds
  // approved limits", naming a limit nobody had reconsidered. Deriving them
  // from one number is what stops that recurring.
  maxChunks: MAX_STREAM_EVENTS,
  maxCompletionTokens: MAX_COMPLETION_TOKENS,
  maxEventBytes: 1_000_000,
  maxLineBytes: 256_000,
  maxPromptTokens: 128_000,
  // A single deadline for the whole request-and-stream round trip
  // (createBoundedProviderAdapter in openai-compatible.ts), not a per-chunk
  // idle timeout - it fires even while a response is actively, healthily
  // streaming. 120,000ms left no real headroom for a full review response
  // (up to maxCompletionTokens above): a genuinely large but progressing
  // completion was aborted mid-stream, indistinguishable from a hung
  // connection. Raised to match the 300,000ms this package's own other
  // streaming adapter (createAdapter) already uses for the same kind of call.
  timeoutMs: 300_000,
} as const;

const PUBLIC_INTERNAL = ["internal", "public"] as const;
const CONFIDENTIAL_CLOUD = ["confidential", "internal", "public"] as const;

/**
 * Elevates an owner-opted-in cloud provider definition to accept `confidential`
 * chat data (such as files, email, code and longer prompts) while strictly
 * keeping `restricted` data blocked from cloud egress.
 */
export function withConfidentialCloudOptIn(
  provider: FounderProviderDefinition,
): FounderProviderDefinition {
  if (provider.policy.endpointProfile.dataHandling.local) return provider;
  return {
    ...provider,
    policy: {
      ...provider.policy,
      dataPolicy: {
        ...provider.policy.dataPolicy,
        allowedClassifications: CONFIDENTIAL_CLOUD,
      },
      endpointProfile: {
        ...provider.policy.endpointProfile,
        dataHandling: {
          ...provider.policy.endpointProfile.dataHandling,
          acceptedClassifications: CONFIDENTIAL_CLOUD,
        },
      },
    },
  };
}

const DEEPSEEK_PROFILE: ApprovedEndpointProfileV2 = {
  dataHandling: {
    acceptedClassifications: PUBLIC_INTERNAL,
    local: false,
    residencies: ["global"],
    zeroRetention: false,
  },
  endpoint: "https://api.deepseek.com/chat/completions",
  id: "deepseek",
  kind: "approved_provider",
  permittedModels: ["deepseek-flash", "deepseek-v4-pro"],
  trustPolicy: "approved",
};

const OPENROUTER_PROFILE: ApprovedEndpointProfileV2 = {
  dataHandling: {
    acceptedClassifications: PUBLIC_INTERNAL,
    local: false,
    residencies: ["global"],
    zeroRetention: false,
  },
  endpoint: "https://openrouter.ai/api/v1/chat/completions",
  id: "openrouter",
  kind: "approved_provider",
  // Only the pre-selection default. Once a key is stored, the route is rebuilt
  // by createOpenRouterProviderDefinition from the models the user enabled
  // from their own account catalogue.
  permittedModels: [
    "deepseek/deepseek-v4.1-flash-1214",
    "google/gemini-3.8-flash",
    "anthropic/claude-sonnet-5.6",
  ],
  trustPolicy: "approved",
};

/**
 * A first-party cloud provider route.
 *
 * Each is its own approved endpoint with its own key, for people who want to
 * be billed by the provider directly. The same models may also be reachable
 * through OpenRouter on one key; these exist so that is a choice rather than
 * the only way in.
 *
 * Native Anthropic (`https://api.anthropic.com/v1/messages`) and Google Gemini
 * (`https://generativelanguage.googleapis.com/v1beta/models`) endpoints are
 * automatically dispatched by Model Fabric through their native protocol
 * adapters; the remaining first-party routes use the OpenAI chat-completions
 * transport.
 */
function compatibleProfile(
  id: FounderProviderId,
  endpoint: string,
  permittedModels: readonly string[],
): ApprovedEndpointProfileV2 {
  return {
    dataHandling: {
      acceptedClassifications: PUBLIC_INTERNAL,
      local: false,
      residencies: ["global"],
      zeroRetention: false,
    },
    endpoint,
    id,
    kind: "approved_provider",
    permittedModels,
    trustPolicy: "approved",
  };
}

/**
 * The models here are what a new key starts with. Once the provider's own list
 * has been fetched, any it no longer offers are dropped. Checked 2026-12-24.
 */
export const BUILT_IN_FOUNDER_PROVIDERS: readonly FounderProviderDefinition[] =
  [
    definition("deepseek", "DeepSeek", DEEPSEEK_PROFILE, true, 2_000),
    definition("openrouter", "OpenRouter", OPENROUTER_PROFILE, true, 2_000),
    definition(
      "anthropic",
      "Anthropic",
      compatibleProfile("anthropic", "https://api.anthropic.com/v1/messages", [
        "claude-sonnet-5-6",
        "claude-opus-5-6",
        "claude-haiku-5-5",
      ]),
      true,
      2_500,
    ),
    definition(
      "google",
      "Google Gemini",
      compatibleProfile(
        "google",
        "https://generativelanguage.googleapis.com/v1beta/models",
        ["gemini-3.8-flash", "gemini-4-neon", "gemini-3.5-flash-lite"],
      ),
      true,
      2_000,
    ),
    definition(
      "openai",
      "OpenAI",
      compatibleProfile(
        "openai",
        "https://api.openai.com/v1/chat/completions",
        ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6-luna", "gpt-5.6-sol"],
      ),
      true,
      2_000,
    ),
    definition(
      "alibaba",
      "Alibaba Cloud",
      compatibleProfile(
        "alibaba",
        "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
        ["qwen3.8-flash", "qwen4-max", "qwen3.8-max", "qwen3.7-plus"],
      ),
      true,
      2_000,
    ),
    definition(
      "minimax",
      "MiniMax",
      compatibleProfile(
        "minimax",
        "https://api.minimax.io/v1/text/chatcompletion_v2",
        ["MiniMax-M3.1-Flash", "MiniMax-M4", "MiniMax-M3"],
      ),
      true,
      2_000,
    ),
    definition(
      "mistral",
      "Mistral AI",
      compatibleProfile(
        "mistral",
        "https://api.mistral.ai/v1/chat/completions",
        [
          "mistral-5-flash",
          "mistral-5-nano",
          "mistral-large-latest",
          "mistral-small-latest",
          "codestral-latest",
        ],
      ),
      true,
      2_000,
    ),
    definition(
      "nvidia",
      "NVIDIA",
      compatibleProfile(
        "nvidia",
        "https://integrate.api.nvidia.com/v1/chat/completions",
        [
          "deepseek-ai/deepseek-v4-pro",
          "deepseek-ai/deepseek-v4-flash",
          "qwen/qwen4-35b-a3b",
        ],
      ),
      true,
      2_000,
    ),
    definition(
      "allmodels",
      "AllModels",
      compatibleProfile(
        "allmodels",
        "https://api.allmodels.io/oai/chat/completions",
        [
          "deepseek/deepseek-v4.1-flash-abliterated",
          "z-ai/glm-5.3-abliterated",
          "z-ai/glm-5.3-flash-abliterated",
          "moonshotai/kimi-k3.1-pro-abliterated",
          "qwen/qwen3.8-27b-abliterated",
        ],
      ),
      true,
      null,
      undefined,
      true,
    ),
  ];

/**
 * The routes that take an API key.
 *
 * Derived from the built-in list rather than written out again, so a provider
 * added above cannot be left without a way to give it a credential.
 */
export type CredentialledProviderId = Exclude<
  FounderProviderId,
  "generic" | "ollama" | "teyrin"
>;

export const CREDENTIALLED_PROVIDER_IDS: readonly CredentialledProviderId[] =
  BUILT_IN_FOUNDER_PROVIDERS.filter(
    (
      provider,
    ): provider is FounderProviderDefinition & {
      readonly id: CredentialledProviderId;
    } =>
      provider.requiresCredential &&
      provider.id !== "generic" &&
      provider.id !== "ollama" &&
      provider.id !== "teyrin",
  ).map((provider) => provider.id);

const PROVIDER_GUIDANCE: Readonly<
  Record<FounderProviderId, FounderProviderGuidanceV1>
> = {
  alibaba: {
    capabilities: ["chat"],
    description: "Qwen models billed by Alibaba Cloud, on your own key.",
    recommendedFor: "Qwen, billed direct",
  },
  allmodels: {
    capabilities: ["chat"],
    description:
      "Abliterated open-weight models routed through AllModels, on your own key. Manual selection only (never picked by Auto).",
    recommendedFor: "Abliterated models (manual selection only)",
  },
  anthropic: {
    capabilities: ["chat"],
    description:
      "Claude models billed directly by Anthropic via the native Messages API, on your own key.",
    recommendedFor: "Claude, billed direct",
  },
  deepseek: {
    capabilities: ["chat"],
    description: "Approved cloud route for everyday chat and focused work.",
    recommendedFor: "Everyday chat and work",
  },
  google: {
    capabilities: ["chat"],
    description:
      "Gemini models billed directly by Google via the native Gemini API, on your own key.",
    recommendedFor: "Gemini, billed direct",
  },
  minimax: {
    capabilities: ["chat"],
    description: "MiniMax models on your own key rather than through a broker.",
    recommendedFor: "MiniMax, billed direct",
  },
  mistral: {
    capabilities: ["chat"],
    description:
      "Mistral 5 Flash & Nano, Mistral Large, Mistral Small and Codestral billed directly by Mistral AI, on your own key.",
    recommendedFor: "Mistral models, billed direct",
  },
  nvidia: {
    capabilities: ["chat"],
    description: "Open models hosted by NVIDIA, on your own key.",
    recommendedFor: "NVIDIA-hosted open models",
  },
  openai: {
    capabilities: ["chat"],
    description: "GPT models billed by OpenAI, on your own key.",
    recommendedFor: "GPT, billed direct",
  },
  generic: {
    capabilities: ["chat"],
    description:
      "A deliberately approved OpenAI-compatible destination you control.",
    recommendedFor: "A reviewed custom endpoint",
  },
  ollama: {
    capabilities: ["chat", "local"],
    description: "Local route for requests that need the local-only boundary.",
    recommendedFor: "Sensitive local work",
  },
  openrouter: {
    capabilities: ["chat"],
    description: "Approved cloud route for compatible model availability.",
    recommendedFor: "An alternate approved model route",
  },
  teyrin: {
    capabilities: ["chat"],
    description: "Models included with your Teyrin plan. No key is needed.",
    recommendedFor: "Included with your plan",
  },
};

export function providerGuidanceFor(
  providerId: FounderProviderId,
): FounderProviderGuidanceV1 {
  return PROVIDER_GUIDANCE[providerId];
}

/** Upper bound on models one OpenRouter route may carry at once. */
const MAX_PERMITTED_MODELS = 2_000;

/**
 * Builds the OpenRouter route from the available models in the user's account
 * catalogue (after applying manual exclusions).
 *
 * `permittedModels` remains the enforcement point: dispatch still refuses any
 * model outside it, and safe-slug validation ensures untrusted catalogue text
 * can never inject unsafe identifiers or widen data classification policies.
 */
export function createOpenRouterProviderDefinition(
  permittedModelIds: readonly string[],
): FounderProviderDefinition {
  const permittedModels = [
    ...new Set(permittedModelIds.filter((model) => typeof model === "string")),
  ].sort();
  if (
    permittedModels.length === 0 ||
    permittedModels.length > MAX_PERMITTED_MODELS
  ) {
    throw new TypeError(
      `An OpenRouter route requires between one and ${MAX_PERMITTED_MODELS} permitted models.`,
    );
  }
  return definition(
    "openrouter",
    "OpenRouter",
    { ...OPENROUTER_PROFILE, permittedModels },
    true,
    2_000,
  );
}

/**
 * Builds one immutable, model-bound OpenRouter development profile.
 *
 * This is deliberately separate from the ordinary chat/review profile. Its
 * zero-retention claim is meaningful only because Model Fabric adds and tests
 * OpenRouter's exact per-request ZDR/data-collection controls whenever a
 * canonical development request requires them.
 */
export function createOpenRouterDevelopmentProviderDefinition(
  model: string,
): FounderProviderDefinition {
  const ordinary = createOpenRouterProviderDefinition([model]);
  const profileSuffix = createHash("sha256")
    .update(model, "utf8")
    .digest("hex")
    .slice(0, 16);
  return definition(
    "openrouter",
    "OpenRouter (development ZDR)",
    {
      ...ordinary.policy.endpointProfile,
      dataHandling: {
        ...ordinary.policy.endpointProfile.dataHandling,
        acceptedClassifications: ["confidential", "internal", "public"],
        zeroRetention: true,
      },
      id: `openrouter-zdr-${profileSuffix}`,
      permittedModels: [model],
    },
    true,
    ordinary.scheduledPricingCeilingUsdCentsPerMillionTokens,
  );
}

/** What the models in a Teyrin plan are called in the app. */
export const PLAN_MODEL_LABELS: Readonly<Record<string, string>> = {
  "deepseek-v4.1-flash": "DeepSeek V4.1 Flash",
  "glm-5.3": "GLM-5.3",
  "kimi-k3.1-pro": "Kimi K3.1 Pro",
  "nemotron-3.5-lightning-free": "Nemotron 3.5 Lightning (Free)",
};

/**
 * The models included in a Teyrin plan, through Teyrin's own zero-retention
 * service. Its credential is the plan's licence (or anonymous free pass).
 */
export function createPlanProviderDefinition(input: {
  readonly endpoint: string;
  readonly models: readonly string[];
}): FounderProviderDefinition {
  const profile = compatibleProfile("teyrin", input.endpoint, input.models);
  return definition(
    "teyrin",
    "Teyrin plan",
    {
      ...profile,
      dataHandling: { ...profile.dataHandling, zeroRetention: true },
    },
    true,
    0,
  );
}

export function createGenericProviderDefinition(input: {
  readonly endpoint: string;
  readonly model: string;
}): FounderProviderDefinition {
  return createGenericProviderDefinitionFromConfiguration(
    canonicalizeGenericProviderConfiguration(input),
  );
}

export function createGenericProviderDefinitionFromConfiguration(
  configuration: GenericProviderConfigurationV1,
): FounderProviderDefinition {
  assertGenericProviderConfiguration(configuration);
  return definition(
    "generic",
    "Generic OpenAI-compatible",
    {
      dataHandling: {
        acceptedClassifications: PUBLIC_INTERNAL,
        local: false,
        residencies: ["global"],
        zeroRetention: false,
      },
      endpoint: configuration.endpoint,
      id: "generic",
      kind: "generic_openai_compatible",
      permittedModels: [configuration.model],
      trustPolicy: "explicit_founder_opt_in",
    },
    true,
    null,
    configuration.configurationDigest,
  );
}

/**
 * The generic route is an explicit external trust decision. Canonicalising it
 * once in main gives the secure-key flow a stable host, path, model and digest
 * to display and bind before a reusable credential can be stored.
 */
export function canonicalizeGenericProviderConfiguration(input: {
  readonly endpoint: string;
  readonly model: string;
}): GenericProviderConfigurationV1 {
  if (
    typeof input.endpoint !== "string" ||
    typeof input.model !== "string" ||
    input.endpoint.trim() !== input.endpoint ||
    input.model.trim() !== input.model
  ) {
    throw new TypeError("Generic provider configuration is invalid.");
  }
  const endpoint = new URL(input.endpoint);
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.port ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new TypeError(
      "Generic provider endpoints must be HTTPS origins without credentials.",
    );
  }
  if (
    !endpoint.hostname ||
    endpoint.pathname.includes("%") ||
    !/^\/(?:[A-Za-z0-9._~-]+\/)*chat\/completions$/.test(endpoint.pathname)
  ) {
    throw new TypeError(
      "Generic provider endpoints must use a safe OpenAI-compatible chat/completions path.",
    );
  }
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(input.model) ||
    input.model.includes("..") ||
    input.model.includes("//")
  ) {
    throw new TypeError(
      "Generic provider model must be a safe provider identifier.",
    );
  }
  const canonical = {
    endpoint: endpoint.toString(),
    host: endpoint.host,
    model: input.model,
    path: endpoint.pathname,
    version: "generic-provider-configuration-v1" as const,
  };
  return Object.freeze({
    ...canonical,
    configurationDigest: createHash("sha256")
      .update(JSON.stringify(canonical), "utf8")
      .digest("hex"),
  });
}

export function assertGenericProviderConfiguration(
  value: unknown,
): asserts value is GenericProviderConfigurationV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Generic provider configuration is invalid.");
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (
    keys.join(",") !== "configurationDigest,endpoint,host,model,path,version" ||
    record.version !== "generic-provider-configuration-v1" ||
    typeof record.configurationDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(record.configurationDigest) ||
    typeof record.endpoint !== "string" ||
    typeof record.host !== "string" ||
    typeof record.model !== "string" ||
    typeof record.path !== "string"
  ) {
    throw new TypeError("Generic provider configuration is invalid.");
  }
  const canonical = canonicalizeGenericProviderConfiguration({
    endpoint: record.endpoint,
    model: record.model,
  });
  if (
    canonical.configurationDigest !== record.configurationDigest ||
    canonical.host !== record.host ||
    canonical.path !== record.path
  ) {
    throw new TypeError("Generic provider configuration has changed.");
  }
}

function assertLoopbackLocalEndpoint(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new TypeError("Local model route requires a valid loopback URL.");
  }
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "http:" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    (host !== "127.0.0.1" &&
      host !== "localhost" &&
      host !== "::1" &&
      host !== "[::1]")
  ) {
    throw new TypeError(
      "Local model routes are strictly limited to loopback HTTP endpoints.",
    );
  }
  return url.toString();
}

export function createOllamaProviderDefinition(
  modelOrModels: string | readonly string[],
  options?: {
    readonly displayName?: string;
    readonly endpoint?: string;
  },
): FounderProviderDefinition {
  const candidates =
    typeof modelOrModels === "string" ? [modelOrModels] : [...modelOrModels];
  if (candidates.length === 0) {
    throw new TypeError(
      "The detected Ollama model is not a safe provider identifier.",
    );
  }
  const permittedModels: string[] = [];
  for (const model of candidates) {
    if (
      typeof model !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(model) ||
      model.includes("..") ||
      model.includes("//")
    ) {
      throw new TypeError(
        "The detected Ollama model is not a safe provider identifier.",
      );
    }
    if (!permittedModels.includes(model)) {
      permittedModels.push(model);
    }
  }
  const endpoint = options?.endpoint
    ? assertLoopbackLocalEndpoint(options.endpoint)
    : "http://127.0.0.1:11434/v1/chat/completions";
  const displayName = options?.displayName ?? "Ollama (local)";
  return definition(
    "ollama",
    displayName,
    {
      dataHandling: {
        acceptedClassifications: [
          "confidential",
          "internal",
          "public",
          "restricted",
        ],
        local: true,
        residencies: ["local"],
        zeroRetention: true,
      },
      endpoint,
      id: "ollama",
      kind: "approved_provider",
      permittedModels,
      trustPolicy: "approved",
    },
    false,
    0,
  );
}

export function scheduledProviderPolicy(
  provider: FounderProviderDefinition,
  maxCostUsdCentsPerRun: number,
): ModelExecutionPolicyV2 {
  const price = provider.scheduledPricingCeilingUsdCentsPerMillionTokens;
  if (price === null) {
    throw new TypeError(
      `${provider.displayName} requires an approved pricing ceiling before scheduled use.`,
    );
  }
  if (price === 0) return provider.policy;
  const totalTokens = Math.floor((maxCostUsdCentsPerRun * 1_000_000) / price);
  if (totalTokens < 512) {
    throw new TypeError(
      "The scheduled provider budget is too small for a bounded request.",
    );
  }
  const maxCompletionTokens = Math.min(
    provider.policy.limits.maxCompletionTokens,
    4_096,
    Math.max(128, Math.floor(totalTokens / 4)),
  );
  const maxPromptTokens = Math.min(
    provider.policy.limits.maxPromptTokens,
    totalTokens - maxCompletionTokens,
  );
  return {
    ...provider.policy,
    limits: {
      ...provider.policy.limits,
      maxCompletionTokens,
      maxPromptTokens,
    },
  };
}

export function estimateScheduledProviderCostUsdCents(
  provider: FounderProviderDefinition,
  totalTokens: number,
): number {
  const price = provider.scheduledPricingCeilingUsdCentsPerMillionTokens;
  if (price === null) {
    throw new TypeError("Scheduled provider pricing is unavailable.");
  }
  return Math.ceil((Math.max(0, totalTokens) * price) / 1_000_000);
}

export function resolveFounderProvider(
  providers: readonly FounderProviderDefinition[],
  requested: "auto" | FounderProviderId | undefined,
  dataClassifications: readonly DataClassification[],
): FounderProviderDefinition {
  if (requested && requested !== "auto") {
    const selected = providers.find((provider) => provider.id === requested);
    if (!selected)
      throw new TypeError("The selected provider route is unavailable.");
    if (!acceptsClassifications(selected, dataClassifications)) {
      throw new TypeError(
        "The selected provider is not eligible for the scoped request data.",
      );
    }
    return selected;
  }
  const eligible = providers.filter(
    (provider) =>
      provider.manualOnly !== true &&
      acceptsClassifications(provider, dataClassifications),
  );
  if (eligible.length === 0) {
    throw new TypeError("No approved provider route is configured.");
  }
  const ranked = [...eligible].sort((a, b) => {
    const scoreDiff = scoreProviderForAuto(b) - scoreProviderForAuto(a);
    return scoreDiff !== 0 ? scoreDiff : a.id.localeCompare(b.id);
  });
  return ranked[0]!;
}

function scoreProviderForAuto(provider: FounderProviderDefinition): number {
  const zeroRetentionScore = provider.policy.endpointProfile.dataHandling
    .zeroRetention
    ? 15
    : 0;
  const capabilityBreadth =
    Math.min(10, provider.policy.endpointProfile.permittedModels.length) * 5;
  const ceiling = provider.scheduledPricingCeilingUsdCentsPerMillionTokens;
  const costEfficiency =
    ceiling === null || ceiling === undefined
      ? 0
      : Math.max(0, 25 - Math.floor(ceiling / 100));
  return zeroRetentionScore + capabilityBreadth + costEfficiency;
}

function acceptsClassifications(
  provider: FounderProviderDefinition,
  dataClassifications: readonly DataClassification[],
): boolean {
  const accepted: readonly DataClassification[] =
    provider.policy.endpointProfile.dataHandling.acceptedClassifications;
  const allowed: readonly DataClassification[] =
    provider.policy.dataPolicy.allowedClassifications;
  return dataClassifications.every(
    (classification) =>
      allowed.includes(classification) && accepted.includes(classification),
  );
}

function definition(
  id: FounderProviderId,
  displayName: string,
  endpointProfile: ApprovedEndpointProfileV2,
  requiresCredential: boolean,
  scheduledPricingCeilingUsdCentsPerMillionTokens: number | null,
  configurationDigest?: string,
  manualOnly?: boolean,
): FounderProviderDefinition {
  const policy: ModelExecutionPolicyV2 = {
    contractVersion: MODEL_EXECUTION_V2_CONTRACT_VERSION,
    dataPolicy: {
      allowedClassifications:
        endpointProfile.dataHandling.acceptedClassifications,
      allowedResidencies: endpointProfile.dataHandling.residencies,
      localOnly: endpointProfile.dataHandling.local,
      zeroRetentionRequired: endpointProfile.dataHandling.zeroRetention,
    },
    endpointProfile,
    limits: STANDARD_LIMITS,
  };
  return {
    displayName,
    ...(configurationDigest ? { configurationDigest } : {}),
    id,
    ...(manualOnly ? { manualOnly: true } : {}),
    policy,
    requiresCredential,
    scheduledPricingCeilingUsdCentsPerMillionTokens,
  };
}
