import type { ModelCompletedEvent, ModelRequest } from "@teyrin/contracts";

import type { ModelCapability } from "./capability-registry.js";

/**
 * How a request's USD spend was established:
 * - `provider_reported`: validated finite non-negative USD cost reported directly by the provider.
 * - `token_estimated`: computed from measured token usage and reviewed/catalogue prices.
 * - `unknown_reserved`: route has no verified pricing or reported cost; `costUsd` stays `undefined`.
 */
export type SpendProvenanceV1 =
  "provider_reported" | "token_estimated" | "unknown_reserved";

/** A model's price per million tokens, in the catalogue's currency (USD). */
export interface ModelPriceV1 {
  readonly cacheCreationPerMillionTokens?: number;
  readonly cacheReadPerMillionTokens?: number;
  readonly completionPerMillionTokens: number;
  readonly promptPerMillionTokens: number;
}

export interface UsageRecord {
  /**
   * US dollars: catalogue prices are quoted in USD. Omitted when the route has
   * no verified price, so an unpriced request is never recorded as $0.
   */
  readonly costUsd?: number;
  readonly model: string;
  readonly provider: string;
  readonly requestId: string;
  readonly spendProvenance: SpendProvenanceV1;
  readonly taskId: string;
  readonly usage: ModelCompletedEvent["usage"];
}

const providerReportedCostByEvent = new WeakMap<ModelCompletedEvent, number>();

export function attachProviderReportedCostUsd(
  event: ModelCompletedEvent,
  costUsd: number,
): void {
  if (typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0) {
    providerReportedCostByEvent.set(event, costUsd);
  }
}

export function getProviderReportedCostUsd(
  event: ModelCompletedEvent,
): number | undefined {
  return providerReportedCostByEvent.get(event);
}

const DEFAULT_CACHE_READ_MULTIPLIER = 0.1;

/** What one response cost at the given price, applying prompt-cache discounts. */
export function usageCostUsd(
  usage: Pick<
    ModelCompletedEvent["usage"],
    | "cacheCreationTokens"
    | "cacheReadTokens"
    | "completionTokens"
    | "promptTokens"
  >,
  price: ModelPriceV1,
): number {
  const cacheReadTokens = Math.min(
    Math.max(0, usage.cacheReadTokens ?? 0),
    Math.max(0, usage.promptTokens),
  );
  const cacheCreationTokens = Math.min(
    Math.max(0, usage.cacheCreationTokens ?? 0),
    Math.max(0, usage.promptTokens - cacheReadTokens),
  );
  const uncachedPromptTokens = Math.max(
    0,
    usage.promptTokens - cacheReadTokens - cacheCreationTokens,
  );
  const cacheReadRate =
    price.cacheReadPerMillionTokens ??
    price.promptPerMillionTokens * DEFAULT_CACHE_READ_MULTIPLIER;
  const cacheCreationRate =
    price.cacheCreationPerMillionTokens ?? price.promptPerMillionTokens;

  return (
    (uncachedPromptTokens * price.promptPerMillionTokens +
      cacheReadTokens * cacheReadRate +
      cacheCreationTokens * cacheCreationRate +
      usage.completionTokens * price.completionPerMillionTokens) /
    1_000_000
  );
}

/**
 * DeepSeek API offers 50% off-peak pricing daily from 16:30 to 00:30 UTC
 * for direct API-key requests.
 */
export function isDeepSeekOffPeakUtc(nowMs = Date.now()): boolean {
  const date = new Date(nowMs);
  const utcMinutes = date.getUTCHours() * 60 + date.getUTCMinutes();
  return utcMinutes >= 16 * 60 + 30 || utcMinutes < 30;
}

export class UsageLedger {
  private readonly records: UsageRecord[] = [];

  public record(
    request: ModelRequest,
    completion: ModelCompletedEvent,
    capability: ModelCapability,
    options?: {
      readonly nowMs?: number;
      readonly providerReportedCostUsd?: number;
    },
  ): UsageRecord {
    const rawReported =
      options?.providerReportedCostUsd ??
      getProviderReportedCostUsd(completion);
    const providerReportedCostUsd =
      typeof rawReported === "number" &&
      Number.isFinite(rawReported) &&
      rawReported >= 0
        ? rawReported
        : undefined;
    const spendProvenance: SpendProvenanceV1 =
      providerReportedCostUsd !== undefined
        ? "provider_reported"
        : capability.pricing
          ? "token_estimated"
          : "unknown_reserved";
    const offPeakMultiplier =
      completion.provider === "deepseek" &&
      isDeepSeekOffPeakUtc(options?.nowMs ?? Date.now())
        ? 0.5
        : 1;
    const costUsd =
      spendProvenance === "provider_reported"
        ? providerReportedCostUsd
        : spendProvenance === "token_estimated" && capability.pricing
          ? usageCostUsd(completion.usage, capability.pricing) *
            offPeakMultiplier
          : undefined;
    const record: UsageRecord = {
      ...(costUsd !== undefined ? { costUsd } : {}),
      model: completion.model,
      provider: completion.provider,
      requestId: request.id,
      spendProvenance,
      taskId: request.taskId,
      usage: completion.usage,
    };
    this.records.push(record);
    return record;
  }

  public forTask(taskId: string): readonly UsageRecord[] {
    return this.records.filter((record) => record.taskId === taskId);
  }
}
