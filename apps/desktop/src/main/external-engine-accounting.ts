/**
 * Shared additive financial accounting contract for external coding engines
 * and CLI runtimes.
 *
 * Keeps billing-model classification in one place so every pricing, routing,
 * chat, and orchestrator reservation site applies the same rules:
 *
 * - `local_free`: local runtimes (Ollama / MLX / LM Studio) with known $0 spend.
 * - `subscription_unmetered`: consumer subscription CLIs (`claude-cli`,
 *   `codex-cli`, `antigravity-cli`, `gemini-cli`) whose per-token spend Teyrin
 *   cannot meter and which existing budget rules treat as $0 metered.
 * - `unknown_metered`: external harnesses such as `opencode-cli` that can
 *   invoke arbitrary local, free, or metered cloud providers without verifiable
 *   cost telemetry — fail closed unless the owner explicitly authorises
 *   unknown-price execution or the engine reports a verified USD amount.
 * - `reported_metered`: metered execution where verifiable USD spend (or
 *   reviewed pricing + token usage) was reported.
 */

export const SUBSCRIPTION_CLI_PROVIDER_IDS = [
  "claude-cli",
  "codex-cli",
  "antigravity-cli",
  "gemini-cli",
] as const;

export type SubscriptionCliProviderId =
  (typeof SUBSCRIPTION_CLI_PROVIDER_IDS)[number];

const LOCAL_FREE_PROVIDER_IDS = new Set<string>([
  "ollama",
  "lmstudio",
  "mlx",
  "local",
]);

export function isSubscriptionBackedCliProvider(
  value: unknown,
): value is SubscriptionCliProviderId {
  return (
    typeof value === "string" &&
    (SUBSCRIPTION_CLI_PROVIDER_IDS as readonly string[]).includes(value)
  );
}

/**
 * Whether automations may use this provider while the owner is away.
 *
 * Claude plans never may, whatever the owner's setting: Anthropic's consumer
 * terms allow automated use only where it says so, and it has not said so for
 * another app doing the scheduling. Other plans need the owner's permission.
 */
export function mayRunWhileAway(
  providerId: unknown,
  plansAllowed: boolean,
): boolean {
  if (providerId === "claude-cli") return false;
  return plansAllowed || !isSubscriptionBackedCliProvider(providerId);
}

/**
 * Paid for in advance, so a request adds nothing to what the owner spends: a
 * plan used through its own app, or the models in a Teyrin plan, whose limit
 * Teyrin's service enforces.
 */
function isPrepaidProvider(provider: string): boolean {
  return provider === "teyrin" || isSubscriptionBackedCliProvider(provider);
}

export type ExternalEngineBillingModelV1 =
  | "local_free"
  | "subscription_unmetered"
  | "unknown_metered"
  | "reported_metered";

export interface ExternalEngineCostReportV1 {
  readonly billingModel: ExternalEngineBillingModelV1;
  /** True ONLY for `local_free` or `subscription_unmetered`. Never true for `unknown_metered` or `reported_metered`. */
  readonly knownFree: boolean;
  /** Exact USD cost reported by the engine/provider, when verifiable. */
  readonly actualSpendUsd?: number;
  /** Underlying provider/model reported by an external harness (e.g. OpenCode -> anthropic/claude-sonnet). */
  readonly upstreamProviderId?: string;
  readonly upstreamModelId?: string;
  /** Plain-English explanation when actual cost is not verifiable. */
  readonly costUnknownReason?: string;
}

export interface ExternalEngineMaxExposureV1 {
  readonly billingModel: ExternalEngineBillingModelV1;
  readonly knownFree: boolean;
  /**
   * Conservative upper-bound USD exposure for one request or stage before
   * dispatch, or `undefined` when exposure cannot be bounded safely.
   */
  readonly maxRequestExposureUsd?: number;
  /**
   * Pre-dispatch reservation in the orchestrator's `number | null | undefined`
   * convention:
   * - `null`: known free (`local_free` or `subscription_unmetered`, or verified $0 route)
   * - `number`: bounded metered estimate in USD
   * - `undefined`: unknown price — MUST fail closed unless explicitly authorised
   */
  readonly reservationUsd: number | null | undefined;
  readonly reason?: string;
}

export interface ExternalEngineReportedUsageV1 {
  readonly actualSpendUsd?: number;
  readonly upstreamProviderId?: string;
  readonly upstreamModelId?: string;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly totalTokens?: number;
  /** Optional known per-million-token USD pricing (e.g. reviewed catalogue or OpenRouter). */
  readonly knownPrice?: {
    readonly promptPerMillionTokens: number;
    readonly completionPerMillionTokens: number;
  };
  /** Optional provider-approved scheduled pricing ceiling (USD cents per million tokens). */
  readonly scheduledPricingCeilingUsdCentsPerMillionTokens?: number | null;
  /** Explicit flag indicating the runtime executes locally on the owner's machine. */
  readonly isLocal?: boolean;
  /** Token bounds for pre-dispatch max-exposure calculation. */
  readonly maxTotalTokens?: number;
  readonly maxPromptTokens?: number;
  readonly maxCompletionTokens?: number;
}

export interface ExternalCodingEngineAccountingV1 {
  readonly defaultBillingModel: ExternalEngineBillingModelV1;
  readonly defaultKnownFree: boolean;
  readonly requiresUnknownPriceAuthByDefault: boolean;
  readonly manualOnlyByDefault: boolean;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function normaliseProviderId(providerId: string): string {
  return providerId.trim().toLowerCase();
}

function trimOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Default financial accounting descriptor for a provider or CLI coding engine.
 */
export function defaultExternalEngineAccounting(
  providerId: string,
  options?: { readonly isLocal?: boolean },
): ExternalCodingEngineAccountingV1 {
  const provider = normaliseProviderId(providerId);
  if (options?.isLocal === true || LOCAL_FREE_PROVIDER_IDS.has(provider)) {
    return {
      defaultBillingModel: "local_free",
      defaultKnownFree: true,
      requiresUnknownPriceAuthByDefault: false,
      manualOnlyByDefault: false,
    };
  }
  if (isPrepaidProvider(provider)) {
    return {
      defaultBillingModel: "subscription_unmetered",
      defaultKnownFree: true,
      requiresUnknownPriceAuthByDefault: false,
      manualOnlyByDefault: false,
    };
  }
  if (provider === "opencode-cli") {
    return {
      defaultBillingModel: "unknown_metered",
      defaultKnownFree: false,
      requiresUnknownPriceAuthByDefault: true,
      manualOnlyByDefault: true,
    };
  }
  return {
    defaultBillingModel: "unknown_metered",
    defaultKnownFree: false,
    requiresUnknownPriceAuthByDefault: true,
    manualOnlyByDefault: false,
  };
}

/**
 * Resolves the billing model and verifiable spend report for one external
 * engine or provider call.
 *
 * Invariants:
 * - `knownFree` is true ONLY for `local_free` or `subscription_unmetered`.
 * - `opencode-cli` defaults to `unknown_metered` (`knownFree: false`,
 *   `actualSpendUsd: undefined`) unless verifiable spend telemetry or reviewed
 *   pricing + token usage is supplied.
 * - Absent actual spend is NEVER fabricated as `$0` for metered/unknown routes.
 */
export function resolveExternalEngineAccounting(
  providerId: string,
  modelId: string,
  reportedUsage?: ExternalEngineReportedUsageV1,
): ExternalEngineCostReportV1 {
  const provider = normaliseProviderId(providerId);
  const model = modelId.trim() || "default";
  const upstreamProviderId = trimOptional(reportedUsage?.upstreamProviderId);
  const upstreamModelId = trimOptional(reportedUsage?.upstreamModelId);

  if (
    reportedUsage?.isLocal === true ||
    LOCAL_FREE_PROVIDER_IDS.has(provider)
  ) {
    return {
      billingModel: "local_free",
      knownFree: true,
      actualSpendUsd: 0,
      ...(upstreamProviderId ? { upstreamProviderId } : {}),
      ...(upstreamModelId ? { upstreamModelId } : {}),
    };
  }

  if (isPrepaidProvider(provider)) {
    return {
      billingModel: "subscription_unmetered",
      knownFree: true,
      actualSpendUsd: 0,
      ...(upstreamProviderId ? { upstreamProviderId } : {}),
      ...(upstreamModelId ? { upstreamModelId } : {}),
    };
  }

  if (isNonNegativeFinite(reportedUsage?.actualSpendUsd)) {
    return {
      billingModel: "reported_metered",
      knownFree: false,
      actualSpendUsd: reportedUsage.actualSpendUsd,
      ...(upstreamProviderId ? { upstreamProviderId } : {}),
      ...(upstreamModelId ? { upstreamModelId } : {}),
    };
  }

  const price = reportedUsage?.knownPrice;
  if (
    price &&
    isNonNegativeFinite(price.promptPerMillionTokens) &&
    isNonNegativeFinite(price.completionPerMillionTokens)
  ) {
    if (
      isNonNegativeFinite(reportedUsage?.promptTokens) &&
      isNonNegativeFinite(reportedUsage?.completionTokens)
    ) {
      const computed =
        (reportedUsage.promptTokens * price.promptPerMillionTokens +
          reportedUsage.completionTokens * price.completionPerMillionTokens) /
        1_000_000;
      return {
        billingModel: "reported_metered",
        knownFree: false,
        actualSpendUsd: computed,
        ...(upstreamProviderId ? { upstreamProviderId } : {}),
        ...(upstreamModelId ? { upstreamModelId } : {}),
      };
    }
    if (isNonNegativeFinite(reportedUsage?.totalTokens)) {
      const computed =
        (reportedUsage.totalTokens *
          (price.promptPerMillionTokens + price.completionPerMillionTokens)) /
        1_000_000;
      return {
        billingModel: "reported_metered",
        knownFree: false,
        actualSpendUsd: computed,
        ...(upstreamProviderId ? { upstreamProviderId } : {}),
        ...(upstreamModelId ? { upstreamModelId } : {}),
      };
    }
  }

  return {
    billingModel: "unknown_metered",
    knownFree: false,
    ...(upstreamProviderId ? { upstreamProviderId } : {}),
    ...(upstreamModelId ? { upstreamModelId } : {}),
    costUnknownReason:
      provider === "opencode-cli"
        ? `OpenCode (${model}) may run metered cloud providers and did not report verifiable USD spend.`
        : `Provider "${provider || "unknown"}" (${model}) has no verifiable pricing or reported USD spend.`,
  };
}

/**
 * Resolves the conservative pre-dispatch max USD exposure and orchestrator
 * reservation value (`null` = known free, `number` = bounded metered ceiling,
 * `undefined` = unknown price -> fail closed unless explicitly authorised).
 */
export function resolveExternalEngineMaxExposure(
  providerId: string,
  modelId: string,
  options?: ExternalEngineReportedUsageV1,
): ExternalEngineMaxExposureV1 {
  const provider = normaliseProviderId(providerId);
  const model = modelId.trim() || "default";

  if (options?.isLocal === true || LOCAL_FREE_PROVIDER_IDS.has(provider)) {
    return {
      billingModel: "local_free",
      knownFree: true,
      maxRequestExposureUsd: 0,
      reservationUsd: null,
    };
  }

  if (isPrepaidProvider(provider)) {
    return {
      billingModel: "subscription_unmetered",
      knownFree: true,
      maxRequestExposureUsd: 0,
      reservationUsd: null,
    };
  }

  const price = options?.knownPrice;
  if (
    price &&
    isNonNegativeFinite(price.promptPerMillionTokens) &&
    isNonNegativeFinite(price.completionPerMillionTokens)
  ) {
    let exposure: number | undefined;
    if (
      isNonNegativeFinite(options?.maxPromptTokens) &&
      isNonNegativeFinite(options?.maxCompletionTokens)
    ) {
      exposure =
        (options.maxPromptTokens * price.promptPerMillionTokens +
          options.maxCompletionTokens * price.completionPerMillionTokens) /
        1_000_000;
    } else if (isNonNegativeFinite(options?.maxTotalTokens)) {
      exposure =
        (options.maxTotalTokens *
          (price.promptPerMillionTokens + price.completionPerMillionTokens)) /
        1_000_000;
    }

    if (exposure !== undefined) {
      if (exposure > 0) {
        return {
          billingModel: "reported_metered",
          knownFree: false,
          maxRequestExposureUsd: exposure,
          reservationUsd: exposure,
        };
      }
      if (provider !== "opencode-cli") {
        return {
          billingModel: "reported_metered",
          knownFree: false,
          maxRequestExposureUsd: 0,
          reservationUsd: null,
        };
      }
    }
  }

  const ceiling = options?.scheduledPricingCeilingUsdCentsPerMillionTokens;
  if (
    provider !== "opencode-cli" &&
    ceiling !== null &&
    isNonNegativeFinite(ceiling)
  ) {
    const tokens = isNonNegativeFinite(options?.maxTotalTokens)
      ? options.maxTotalTokens
      : isNonNegativeFinite(options?.maxPromptTokens) ||
          isNonNegativeFinite(options?.maxCompletionTokens)
        ? (options?.maxPromptTokens ?? 0) + (options?.maxCompletionTokens ?? 0)
        : undefined;
    if (tokens !== undefined) {
      const exposure = (tokens * (ceiling / 100)) / 1_000_000;
      return {
        billingModel: "reported_metered",
        knownFree: false,
        maxRequestExposureUsd: exposure,
        reservationUsd: exposure,
      };
    }
  }

  return {
    billingModel: "unknown_metered",
    knownFree: false,
    reservationUsd: undefined,
    reason:
      provider === "opencode-cli"
        ? `OpenCode (${model}) has no verified pricing ceiling; unknown-price authorisation is required before dispatch.`
        : `Provider "${provider || "unknown"}" (${model}) has no verified pricing ceiling; unknown-price authorisation is required before dispatch.`,
  };
}
