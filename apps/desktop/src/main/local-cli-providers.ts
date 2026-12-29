import type {
  DataClassification,
  ModelExecutionPolicyV2,
} from "@teyrin/contracts" with { "resolution-mode": "import" };
import type * as ModelFabricModule from "@teyrin/model-fabric" with {
  "resolution-mode": "import",
};

import {
  defaultExternalEngineAccounting,
  isSubscriptionBackedCliProvider,
  SUBSCRIPTION_CLI_PROVIDER_IDS,
  type ExternalCodingEngineAccountingV1,
  type SubscriptionCliProviderId,
} from "./external-engine-accounting.js";
import {
  estimateScheduledProviderCostUsdCents,
  isCloudFounderProviderId,
  isFounderProviderId,
  scheduledProviderPolicy,
  type CloudFounderProviderId,
  type FounderProviderDefinition,
  type FounderProviderGuidanceV1,
  type FounderProviderId,
} from "./provider-profiles.js";

export {
  isSubscriptionBackedCliProvider,
  SUBSCRIPTION_CLI_PROVIDER_IDS,
  type SubscriptionCliProviderId,
};

const MODEL_EXECUTION_V2_CONTRACT_VERSION = "2026-08-12" as const;

export const LOCAL_CLI_PROVIDER_IDS = [
  "claude-cli",
  "codex-cli",
  "antigravity-cli",
  "gemini-cli",
  "opencode-cli",
] as const;

export type LocalCliProviderId = (typeof LOCAL_CLI_PROVIDER_IDS)[number];

export type FounderRouteProviderId = FounderProviderId | LocalCliProviderId;

export type ConfidentialOptInProviderId =
  CloudFounderProviderId | LocalCliProviderId;

export type RuntimeProviderDefinition = Omit<
  FounderProviderDefinition,
  "id"
> & {
  readonly id: FounderRouteProviderId;
  readonly accounting?: ExternalCodingEngineAccountingV1;
};

export const LOCAL_CLI_DETECTION_TTL_MS = 6 * 60 * 60_000;
export const LOCAL_CLI_DETECTION_FAILURE_TTL_MS = 60_000;

export function isLocalCliProviderId(
  value: unknown,
): value is LocalCliProviderId {
  return (
    typeof value === "string" &&
    (LOCAL_CLI_PROVIDER_IDS as readonly string[]).includes(value)
  );
}

export function isFounderRouteProviderId(
  value: unknown,
): value is FounderRouteProviderId {
  return isFounderProviderId(value) || isLocalCliProviderId(value);
}

export function isConfidentialOptInProviderId(
  value: unknown,
): value is ConfidentialOptInProviderId {
  return isCloudFounderProviderId(value) || isLocalCliProviderId(value);
}

const MAX_COMPLETION_TOKENS = 32_000;
const MAX_STREAM_EVENTS = MAX_COMPLETION_TOKENS * 2;

const LOCAL_CLI_LIMITS = {
  maxBytes: MAX_STREAM_EVENTS * 160,
  maxChunks: MAX_STREAM_EVENTS,
  maxCompletionTokens: MAX_COMPLETION_TOKENS,
  maxEventBytes: 1_000_000,
  maxLineBytes: 256_000,
  maxPromptTokens: 128_000,
  timeoutMs: 180_000,
} as const;

const PUBLIC_INTERNAL = ["internal", "public"] as const;
const CONFIDENTIAL_CLOUD = ["confidential", "internal", "public"] as const;

export type LocalCliModelTier = "fast" | "flagship" | "strong";

export interface LocalCliModelEntryV1 {
  readonly contextTokens: number;
  readonly id: string;
  readonly isDefault?: boolean;
  readonly label: string;
  readonly tier: LocalCliModelTier;
}

const LOCAL_CLI_MODEL_SLUG = /^[a-zA-Z0-9._:/-]{1,80}$/;

export function isValidLocalCliModelSlug(value: unknown): value is string {
  return (
    typeof value === "string" &&
    LOCAL_CLI_MODEL_SLUG.test(value) &&
    !value.startsWith("-") &&
    !value.includes("..") &&
    !value.includes("//")
  );
}

interface LocalCliProfileMeta {
  readonly defaultModel: string;
  readonly displayName: string;
  readonly endpoint: string;
  readonly guidance: FounderProviderGuidanceV1;
  readonly models: readonly LocalCliModelEntryV1[];
}

const LOCAL_CLI_META: Readonly<
  Record<LocalCliProviderId, LocalCliProfileMeta>
> = {
  "claude-cli": {
    defaultModel: "claude-cli-default",
    displayName: "Claude (Subscription)",
    endpoint: "https://claude.ai",
    guidance: {
      capabilities: ["chat"],
      description:
        "Uses your signed-in Claude subscription via the official Claude Code CLI, with zero API key required.",
      recommendedFor: "Using your existing Claude subscription",
    },
    models: [
      {
        contextTokens: 200_000,
        id: "claude-cli-default",
        isDefault: true,
        label: "Claude Default",
        tier: "strong",
      },
      {
        contextTokens: 200_000,
        id: "sonnet",
        label: "Claude Sonnet",
        tier: "strong",
      },
      {
        contextTokens: 200_000,
        id: "opus",
        label: "Claude Opus",
        tier: "flagship",
      },
      {
        contextTokens: 200_000,
        id: "haiku",
        label: "Claude Haiku",
        tier: "fast",
      },
    ],
  },
  "codex-cli": {
    defaultModel: "codex-cli-default",
    displayName: "ChatGPT / Codex (Subscription)",
    endpoint: "https://chatgpt.com",
    guidance: {
      capabilities: ["chat"],
      description:
        "Uses your signed-in ChatGPT/Codex subscription via the official OpenAI Codex CLI, with zero API key required.",
      recommendedFor: "Using your existing ChatGPT subscription",
    },
    models: [
      {
        contextTokens: 500_000,
        id: "codex-cli-default",
        isDefault: true,
        label: "Codex Default",
        tier: "strong",
      },
      {
        contextTokens: 500_000,
        id: "gpt-6.2-sol",
        label: "GPT-6.2 Sol",
        tier: "strong",
      },
      {
        contextTokens: 272_000,
        id: "gpt-6.3-astra",
        label: "GPT-6.3 Astra",
        tier: "flagship",
      },
      {
        contextTokens: 500_000,
        id: "gpt-6.1-terra",
        label: "GPT-6.1 Terra",
        tier: "strong",
      },
      {
        contextTokens: 272_000,
        id: "gpt-6-luna",
        label: "GPT-6 Luna",
        tier: "fast",
      },
      {
        contextTokens: 272_000,
        id: "gpt-5.6-sol",
        label: "GPT-5.6 Sol",
        tier: "strong",
      },
    ],
  },
  "antigravity-cli": {
    defaultModel: "antigravity-cli-default",
    displayName: "Google Antigravity (Subscription)",
    endpoint: "https://antigravity.google",
    guidance: {
      capabilities: ["chat"],
      description:
        "Uses your signed-in Google AI Pro / Ultra subscription via the official Google Antigravity CLI, with zero API key required.",
      recommendedFor: "Using your existing Google AI Pro / Ultra subscription",
    },
    models: [
      {
        contextTokens: 1_000_000,
        id: "antigravity-cli-default",
        isDefault: true,
        label: "Antigravity Default",
        tier: "strong",
      },
      {
        contextTokens: 1_000_000,
        id: "gemini-4-hydrogen-low",
        label: "Gemini 4 Hydrogen (Low)",
        tier: "fast",
      },
      {
        contextTokens: 1_000_000,
        id: "gemini-4-hydrogen-medium",
        label: "Gemini 4 Hydrogen (Medium)",
        tier: "fast",
      },
      {
        contextTokens: 1_000_000,
        id: "gemini-4-hydrogen-high",
        label: "Gemini 4 Hydrogen",
        tier: "fast",
      },
      {
        contextTokens: 1_000_000,
        id: "gemini-4-neon-high",
        label: "Gemini 4 Neon",
        tier: "flagship",
      },
      {
        contextTokens: 1_000_000,
        id: "gemini-4-carbon-high",
        label: "Gemini 4 Carbon",
        tier: "strong",
      },
    ],
  },
  "gemini-cli": {
    defaultModel: "gemini-cli-default",
    displayName: "Google Gemini (Subscription)",
    endpoint: "https://gemini.google.com",
    guidance: {
      capabilities: ["chat"],
      description:
        "Uses your signed-in Google account via the official Gemini CLI, with zero API key required.",
      recommendedFor: "Using your existing Google Gemini subscription",
    },
    models: [
      {
        contextTokens: 1_000_000,
        id: "gemini-cli-default",
        isDefault: true,
        label: "Gemini Default",
        tier: "strong",
      },
      {
        contextTokens: 1_048_576,
        id: "gemini-3.8-flash",
        label: "Gemini 3.8 Flash",
        tier: "fast",
      },
      {
        contextTokens: 1_048_576,
        id: "gemini-4-carbon",
        label: "Gemini 4 Carbon",
        tier: "strong",
      },
      {
        contextTokens: 1_048_576,
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        tier: "flagship",
      },
      {
        contextTokens: 1_000_000,
        id: "gemini-2.5-pro",
        label: "Gemini 2.5 Pro",
        tier: "flagship",
      },
      {
        contextTokens: 1_000_000,
        id: "gemini-2.5-flash",
        label: "Gemini 2.5 Flash",
        tier: "fast",
      },
    ],
  },
  "opencode-cli": {
    defaultModel: "opencode-cli-default",
    displayName: "OpenCode (Local CLI)",
    endpoint: "https://opencode.ai",
    guidance: {
      capabilities: ["chat"],
      description:
        "Runs the open-source OpenCode CLI on this computer through its ACP session, with Teyrin's workspace scope and approvals. OpenCode may use local, free or metered cloud models; Teyrin cannot meter its provider cost, so autonomous use is fail-closed unless you authorise unknown-price execution.",
      recommendedFor:
        "Using the open-source coding harness as an explicitly selected engine",
    },
    models: [
      {
        contextTokens: 200_000,
        id: "opencode-cli-default",
        isDefault: true,
        label: "OpenCode Default",
        tier: "strong",
      },
    ],
  },
};

import { inferModelTier } from "./model-routes.js";

export function localCliDefaultModelFor(id: LocalCliProviderId): string {
  return LOCAL_CLI_META[id].defaultModel;
}

/**
 * Returns the fastest curated or discovered model for a subscription-backed
 * CLI provider, strictly driven by metadata (`tier === "fast"`) with zero
 * brand preference. Never alters `opencode-cli` or non-subscription engines.
 */
export function localCliFastModelFor(
  id: LocalCliProviderId,
  permittedModels?: readonly string[],
): string | undefined {
  if (!isSubscriptionBackedCliProvider(id)) return undefined;
  const candidate = LOCAL_CLI_META[id].models.find(
    (entry) =>
      entry.tier === "fast" &&
      (!permittedModels || permittedModels.includes(entry.id)),
  );
  if (candidate) return candidate.id;
  if (!permittedModels) return undefined;
  const defaultSentinel = LOCAL_CLI_META[id].defaultModel;
  return permittedModels.find(
    (modelId) =>
      modelId !== defaultSentinel &&
      inferModelTier({
        isSubscription: true,
        model: modelId,
        providerId: id,
      }) === "fast",
  );
}

/**
 * True when `modelId` belongs to the fast tier for `providerId` (covering both
 * curated CLI slugs such as `haiku` and resolved versioned model IDs such as
 * `claude-haiku-4-5-20251001` or `gemini-2.5-flash`).
 */
export function isFastTierModelV1(
  providerId: string,
  modelId: string,
): boolean {
  const curated = localCliModelSpecFor(providerId, modelId);
  if (curated) return curated.tier === "fast";
  return (
    inferModelTier({
      isSubscription: isSubscriptionBackedCliProvider(providerId),
      model: modelId,
      providerId,
    }) === "fast"
  );
}

/** Non-sensitive 2-bucket model tier for timing telemetry (`"fast" | "strong"`). */
export function classifyModelTierForTelemetry(
  providerId: string,
  modelId: string,
): "fast" | "strong" {
  return isFastTierModelV1(providerId, modelId) ? "fast" : "strong";
}

export function localCliModelsFor(
  id: LocalCliProviderId,
  configuredDefaultModel?: string,
  discoveredModels?: readonly {
    readonly contextTokens?: number;
    readonly id: string;
    readonly isDefault?: boolean;
    readonly label: string;
    readonly tier?: LocalCliModelTier;
  }[],
): readonly LocalCliModelEntryV1[] {
  const base = LOCAL_CLI_META[id].models;
  const merged: LocalCliModelEntryV1[] = [...base];
  const seen = new Set<string>(base.map((entry) => entry.id));

  if (discoveredModels) {
    for (const candidate of discoveredModels) {
      if (!isValidLocalCliModelSlug(candidate.id) || seen.has(candidate.id)) {
        continue;
      }
      seen.add(candidate.id);
      merged.push({
        contextTokens:
          candidate.contextTokens ?? base[0]?.contextTokens ?? 200_000,
        id: candidate.id,
        ...(candidate.isDefault ? { isDefault: true } : {}),
        label: candidate.label || candidate.id,
        tier:
          candidate.tier ??
          inferModelTier({
            isSubscription: isSubscriptionBackedCliProvider(id),
            label: candidate.label,
            model: candidate.id,
            providerId: id,
          }),
      });
    }
  }

  if (
    configuredDefaultModel &&
    isValidLocalCliModelSlug(configuredDefaultModel) &&
    !seen.has(configuredDefaultModel)
  ) {
    merged.push({
      contextTokens: base[0]?.contextTokens ?? 200_000,
      id: configuredDefaultModel,
      label: configuredDefaultModel,
      tier: inferModelTier({
        isSubscription: isSubscriptionBackedCliProvider(id),
        model: configuredDefaultModel,
        providerId: id,
      }),
    });
  }
  return merged;
}

export function localCliModelSpecFor(
  providerId: string,
  modelId: string,
): LocalCliModelEntryV1 | undefined {
  if (!isLocalCliProviderId(providerId)) return undefined;
  return LOCAL_CLI_META[providerId].models.find(
    (entry) => entry.id === modelId,
  );
}

export function localCliModelLabelFor(
  providerId: string,
  modelId: string,
): string | undefined {
  return localCliModelSpecFor(providerId, modelId)?.label;
}

export function localCliGuidanceFor(
  id: LocalCliProviderId,
): FounderProviderGuidanceV1 {
  return LOCAL_CLI_META[id].guidance;
}

export function localCliDisplayNameFor(id: LocalCliProviderId): string {
  return LOCAL_CLI_META[id].displayName;
}

export function createLocalCliProviderDefinition(
  id: LocalCliProviderId,
  configuredDefaultModel?: string,
  discoveredModels?: readonly {
    readonly contextTokens?: number;
    readonly id: string;
    readonly isDefault?: boolean;
    readonly label: string;
    readonly tier?: LocalCliModelTier;
  }[],
): RuntimeProviderDefinition {
  const meta = LOCAL_CLI_META[id];
  const models = localCliModelsFor(
    id,
    configuredDefaultModel,
    discoveredModels,
  );
  const preferredDefault =
    configuredDefaultModel && isValidLocalCliModelSlug(configuredDefaultModel)
      ? configuredDefaultModel
      : meta.defaultModel;
  const permittedModels = [
    preferredDefault,
    ...models
      .map((entry) => entry.id)
      .filter((modelId) => modelId !== preferredDefault),
  ];
  const policy: ModelExecutionPolicyV2 = {
    contractVersion: MODEL_EXECUTION_V2_CONTRACT_VERSION,
    dataPolicy: {
      allowedClassifications: PUBLIC_INTERNAL,
      allowedResidencies: ["global"],
      localOnly: false,
      zeroRetentionRequired: false,
    },
    endpointProfile: {
      dataHandling: {
        acceptedClassifications: PUBLIC_INTERNAL,
        local: false,
        residencies: ["global"],
        zeroRetention: false,
      },
      endpoint: meta.endpoint,
      id,
      kind: "approved_provider",
      permittedModels,
      trustPolicy: "approved",
    },
    limits: LOCAL_CLI_LIMITS,
  };
  const accounting = defaultExternalEngineAccounting(id);
  return {
    accounting,
    displayName: meta.displayName,
    id,
    // OpenCode can run metered cloud providers, so Auto must never select it
    // silently. The owner chooses it explicitly.
    ...(accounting.manualOnlyByDefault ? { manualOnly: true } : {}),
    policy,
    requiresCredential: false,
    // Subscription CLIs have no per-token bill Teyrin can meter. OpenCode may
    // run metered cloud providers, so its price is unknown and must fail closed
    // for scheduled or autonomous use unless the owner authorises it.
    scheduledPricingCeilingUsdCentsPerMillionTokens: accounting.defaultKnownFree
      ? 0
      : null,
  };
}

/**
 * Elevates an owner-opted-in cloud or local-CLI subscription route to accept
 * `confidential` data while keeping `restricted` data strictly blocked.
 */
export function withRuntimeConfidentialCloudOptIn(
  provider: RuntimeProviderDefinition,
): RuntimeProviderDefinition {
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

function acceptsClassifications(
  provider: RuntimeProviderDefinition,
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

export function resolveRuntimeProvider(
  providers: readonly RuntimeProviderDefinition[],
  requested: "auto" | FounderRouteProviderId | undefined,
  dataClassifications: readonly DataClassification[],
): RuntimeProviderDefinition {
  if (requested && requested !== "auto") {
    const selected = providers.find((provider) => provider.id === requested);
    if (!selected) {
      throw new TypeError("The selected provider route is unavailable.");
    }
    if (!acceptsClassifications(selected, dataClassifications)) {
      throw new TypeError(
        "The selected provider is not eligible for the scoped request data.",
      );
    }
    return selected;
  }
  const first = providers.find(
    (provider) =>
      provider.manualOnly !== true &&
      acceptsClassifications(provider, dataClassifications),
  );
  if (!first) throw new TypeError("No approved provider route is configured.");
  return first;
}

export function runtimeScheduledProviderPolicy(
  provider: RuntimeProviderDefinition,
  maxCostUsdCentsPerRun: number,
): ModelExecutionPolicyV2 {
  if (isSubscriptionBackedCliProvider(provider.id)) return provider.policy;
  return scheduledProviderPolicy(
    provider as FounderProviderDefinition,
    maxCostUsdCentsPerRun,
  );
}

export function estimateRuntimeScheduledCostUsdCents(
  provider: RuntimeProviderDefinition,
  totalTokens: number,
): number {
  if (isSubscriptionBackedCliProvider(provider.id)) return 0;
  return estimateScheduledProviderCostUsdCents(
    provider as FounderProviderDefinition,
    totalTokens,
  );
}

/**
 * Detects Teyrin's supported subscription local CLIs without downloading
 * anything. OpenCode is intentionally excluded so Teyrin never polls or
 * delegates to an installed OpenCode app in the background.
 */
export async function detectAllLocalClis(): Promise<
  readonly ModelFabricModule.LocalCliDetectionV1[]
> {
  const { detectInstalledLocalClis } = await import("@teyrin/model-fabric");
  return detectInstalledLocalClis();
}

export type OpenCodeModelCostClassV1 =
  "local" | "free_hosted" | "metered_unknown";

/**
 * Classifies an OpenCode model without assuming the whole harness is free.
 * `ollama/*` runs on this computer. OpenCode Zen's `*-free` models are verified
 * free hosted models. Everything else (DeepSeek API, paid Zen, custom
 * providers) is metered or unknown and must fail closed for autonomous use.
 */
export function openCodeModelCostClass(
  modelId: string,
): OpenCodeModelCostClassV1 {
  const id = modelId.trim().toLowerCase();
  // Local inference is known free from provider identity and its loopback
  // endpoint, not from a model name.
  if (id.startsWith("ollama/")) return "local";
  // A "-free" suffix is a vendor label, not pricing provenance. OpenCode does
  // not expose the serving provider, endpoint or catalogue price to Teyrin, so
  // these routes stay unknown and fail closed until a verified provenance
  // record exists. Never infer $0 from the name alone.
  return "metered_unknown";
}

export function isKnownFreeCliModel(
  providerId: string,
  modelId: string,
): boolean {
  if (isSubscriptionBackedCliProvider(providerId)) return true;
  if (providerId === "opencode-cli") {
    return openCodeModelCostClass(modelId) !== "metered_unknown";
  }
  return false;
}

export interface LocalCliDetectorCacheOptions {
  readonly detect?: () => Promise<
    readonly ModelFabricModule.LocalCliDetectionV1[]
  >;
  readonly failureTtlMs?: number;
  readonly now?: () => number;
  readonly ttlMs?: number;
}

/**
 * Caches official local CLI PATH detection with stale-while-revalidate:
 * - Confirmed "authenticated" states are cached for 6 hours (`ttlMs`).
 * - Any non-authenticated, unavailable, or timed-out ("unknown") state is
 *   re-checked in the background after 1 minute (`failureTtlMs`) so signing in
 *   outside Teyrin is noticed promptly.
 * - A timed-out probe ("unknown") preserves the previous "authenticated" entry
 *   so a slow check never hides a signed-in tool.
 */
export class LocalCliDetectorCache {
  readonly #detect: () => Promise<
    readonly ModelFabricModule.LocalCliDetectionV1[]
  >;
  readonly #failureTtlMs: number;
  readonly #now: () => number;
  readonly #ttlMs: number;
  #cached:
    | {
        readonly at: number;
        readonly nextRefreshAt: number;
        readonly value: readonly ModelFabricModule.LocalCliDetectionV1[];
      }
    | undefined;
  #inflight:
    Promise<readonly ModelFabricModule.LocalCliDetectionV1[]> | undefined;

  public constructor(options?: LocalCliDetectorCacheOptions) {
    this.#detect = options?.detect ?? (async () => detectAllLocalClis());
    this.#now = options?.now ?? (() => Date.now());
    this.#ttlMs = options?.ttlMs ?? LOCAL_CLI_DETECTION_TTL_MS;
    this.#failureTtlMs =
      options?.failureTtlMs ??
      Math.min(this.#ttlMs, LOCAL_CLI_DETECTION_FAILURE_TTL_MS);
  }

  #startRefresh(): Promise<readonly ModelFabricModule.LocalCliDetectionV1[]> {
    const previousById = new Map(
      (this.#cached?.value ?? []).map((entry) => [entry.id, entry]),
    );
    const run = this.#detect()
      .then((fresh) => {
        const completedAt = this.#now();
        let nextRefreshAt = completedAt + this.#ttlMs;
        const merged = fresh.map((entry) => {
          // Tools that are not installed do not force 1-minute polling.
          if (!entry.installed) {
            return entry;
          }
          if (entry.authStatus === "unknown") {
            nextRefreshAt = Math.min(
              nextRefreshAt,
              completedAt + this.#failureTtlMs,
            );
            const prev = previousById.get(entry.id);
            if (prev?.installed && prev.authStatus === "authenticated") {
              return prev;
            }
            return entry;
          }
          if (entry.authStatus !== "authenticated") {
            nextRefreshAt = Math.min(
              nextRefreshAt,
              completedAt + this.#failureTtlMs,
            );
          }
          return entry;
        });
        this.#cached = { at: completedAt, nextRefreshAt, value: merged };
        return merged;
      })
      .finally(() => {
        if (this.#inflight === run) {
          this.#inflight = undefined;
        }
      });
    this.#inflight = run;
    return run;
  }

  public async detect(
    refresh = false,
  ): Promise<readonly ModelFabricModule.LocalCliDetectionV1[]> {
    const now = this.#now();
    if (!refresh && this.#cached) {
      if (now >= this.#cached.nextRefreshAt && !this.#inflight) {
        // Stale-while-revalidate: return cached result immediately and refresh
        // in the background so chat start never blocks on slow CLI probes.
        void this.#startRefresh().catch(() => undefined);
      }
      return this.#cached.value;
    }
    if (this.#inflight && !refresh) {
      return this.#inflight;
    }
    return this.#startRefresh();
  }
}
