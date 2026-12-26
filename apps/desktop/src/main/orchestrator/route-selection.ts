import type { DataClassification } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type * as TaskRuntimeModule from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};

import { isSubscriptionBackedCliProvider } from "../external-engine-accounting.js";
import type { RuntimeProviderDefinition } from "../local-cli-providers.js";
import {
  buildAutoRouteDecision,
  inferModelTier,
  orderCandidates,
  routingPresetMode,
  type AutoRouteDecisionV1,
  type AutoRouteOverrideV1,
  type AvailableModelV1,
  type CandidateScorecardMetricsV1,
  type OrderCandidatesOptionsV1,
  type RouteCandidateV1,
  type RoutingPresetV1,
  type TaskKindV1,
} from "../model-routes.js";
import { isVerifiedScorecardTaskKind } from "../model-scorecard.js";
import type {
  OrchestrationRoutesSelectionV1,
  SelectOrchestrationRoutesInputV1,
} from "./types.js";

const FRONTIER_PROVIDER_PRIORITY: readonly string[] = [
  "anthropic",
  "openai",
  "google",
  "claude-cli",
  "codex-cli",
  "gemini-cli",
  "antigravity-cli",
  "teyrin",
  "openrouter",
  "mistral",
  "deepseek",
  "alibaba",
  "minimax",
  "nvidia",
  "allmodels",
  "generic",
];

const FALLBACK_WORKER_PRIORITY: readonly string[] = [
  "ollama",
  "teyrin",
  "deepseek",
  "mistral",
  "openrouter",
  "openai",
  "anthropic",
  "google",
  "codex-cli",
  "claude-cli",
  "gemini-cli",
  "antigravity-cli",
  "alibaba",
  "minimax",
  "nvidia",
  "allmodels",
  "generic",
];

/**
 * Selects eligible routes for the 3 orchestration roles while enforcing data
 * classification rules (restricted data never leaves local providers;
 * confidential data only uses local or explicitly approved providers).
 */
export function selectOrchestrationRoutes(
  input: SelectOrchestrationRoutesInputV1,
): OrchestrationRoutesSelectionV1 {
  const classification = input.classification;
  const eligible = input.providers.filter((provider) =>
    isProviderEligibleForClassification(provider, classification),
  );
  const eligibleLocal = eligible.filter(isLocalProvider);
  const eligibleCloud = eligible.filter(
    (provider) => !isLocalProvider(provider),
  );

  const resolvePreferred = (
    preferred: TaskRuntimeModule.OrchestratorRouteRefV1 | undefined,
    pool: readonly RuntimeProviderDefinition[],
  ): TaskRuntimeModule.OrchestratorRouteRefV1 | undefined => {
    if (!preferred) return undefined;
    const provider = pool.find((entry) => entry.id === preferred.providerId);
    if (!provider) return undefined;
    const allowedModels = provider.policy.endpointProfile.permittedModels;
    const modelId = allowedModels.includes(preferred.modelId)
      ? preferred.modelId
      : allowedModels[0];
    if (!modelId) return undefined;
    return {
      providerId: provider.id,
      modelId,
      ...(preferred.routeId ? { routeId: preferred.routeId } : {}),
      label: preferred.label ?? `${provider.displayName} (${modelId})`,
    };
  };

  const pickByPriority = (
    pool: readonly RuntimeProviderDefinition[],
    priority: readonly string[],
  ): TaskRuntimeModule.OrchestratorRouteRefV1 | undefined => {
    for (const providerId of priority) {
      const provider = pool.find((entry) => entry.id === providerId);
      const modelId = provider?.policy.endpointProfile.permittedModels[0];
      if (provider && modelId) {
        return {
          providerId: provider.id,
          modelId,
          routeId: provider.id,
          label: `${provider.displayName} (${modelId})`,
        };
      }
    }
    const fallback = pool.find(
      (entry) => entry.policy.endpointProfile.permittedModels.length > 0,
    );
    const fallbackModel = fallback?.policy.endpointProfile.permittedModels[0];
    if (!fallback || !fallbackModel) return undefined;
    return {
      providerId: fallback.id,
      modelId: fallbackModel,
      routeId: fallback.id,
      label: `${fallback.displayName} (${fallbackModel})`,
    };
  };

  const demanding =
    (input.goal?.length ?? 0) > 400 ||
    /\b(?:migrat\w*|concurren\w*|race condition|deadlock|durable|idempoten\w*|cross[- ]module|roadmap|end[- ]to[- ]end|security|sandbox|auth\w*|oauth|encrypt\w*|budget|ledger|billing|reconcil\w*|schema|parser|compil\w*|orchestrat\w*|architect\w*|refact\w*|audit|integrat\w*|multi[- ]file|across\s+(?:all|multiple|several)\s+packages)\b/iu.test(
      input.goal ?? "",
    );
  const requiredWorker = input.requiredWorkerRoute;
  const resolveRequiredWorker = ():
    TaskRuntimeModule.OrchestratorRouteRefV1 | undefined => {
    if (!requiredWorker) return undefined;
    const provider = eligible.find(
      ({ id }) => id === requiredWorker.providerId,
    );
    const models = provider?.policy.endpointProfile.permittedModels ?? [];
    const modelId = requiredWorker.modelId ?? models[0];
    if (!provider || !modelId || !models.includes(modelId)) {
      throw new Error(
        "The selected worker model is unavailable for this project's data. Choose an approved model in the chat or use Auto.",
      );
    }
    return {
      providerId: provider.id,
      modelId,
      routeId: provider.id,
      label: `${provider.displayName} (${modelId})`,
    };
  };

  if (
    input.availableModels !== undefined ||
    input.routingPreset !== undefined
  ) {
    const preset: RoutingPresetV1 = input.routingPreset ?? "balanced";
    const providerById = new Map<string, RuntimeProviderDefinition>(
      eligible.map((provider) => [provider.id, provider]),
    );
    const toRouteRef = (
      candidate: AvailableModelV1 | undefined,
    ): TaskRuntimeModule.OrchestratorRouteRefV1 | undefined => {
      if (!candidate) return undefined;
      const provider = providerById.get(candidate.providerId);
      if (!provider) return undefined;
      return {
        providerId: provider.id,
        modelId: candidate.model,
        routeId: provider.id,
        label:
          candidate.label ?? `${provider.displayName} (${candidate.model})`,
      };
    };
    const synthesizedPool: AvailableModelV1[] = eligible.flatMap((provider) => {
      const local = isLocalProvider(provider);
      const subscription =
        provider.id === "teyrin" ||
        isSubscriptionBackedCliProvider(provider.id);
      return provider.policy.endpointProfile.permittedModels.map((model) => ({
        providerId: provider.id,
        model,
        label: `${provider.displayName} (${model})`,
        ...(local ? { isLocal: true } : {}),
        ...(subscription ? { isSubscription: true } : {}),
        tier: inferModelTier({
          providerId: provider.id,
          model,
          ...(local ? { isLocal: true } : {}),
        }),
      }));
    });
    const basePool: AvailableModelV1[] = input.availableModels
      ? input.availableModels.filter((entry) => {
          const provider = providerById.get(entry.providerId);
          return (
            provider !== undefined &&
            provider.policy.endpointProfile.permittedModels.includes(
              entry.model,
            )
          );
        })
      : synthesizedPool;

    const allowedUnknownProviders = new Set(
      input.allowUnknownPricedProviders ?? [],
    );
    const hasKnownOrAuthorisedPrice = (entry: AvailableModelV1): boolean => {
      const provider = providerById.get(entry.providerId);
      if (
        entry.isLocal === true ||
        (provider ? isLocalProvider(provider) : false) ||
        entry.providerId === "teyrin" ||
        entry.isSubscription === true ||
        isSubscriptionBackedCliProvider(entry.providerId) ||
        input.allowUnknownPricedModels === true ||
        allowedUnknownProviders.has(entry.providerId)
      ) {
        return true;
      }
      return (
        typeof entry.promptPerMillionTokens === "number" &&
        Number.isFinite(entry.promptPerMillionTokens) &&
        typeof entry.completionPerMillionTokens === "number" &&
        Number.isFinite(entry.completionPerMillionTokens)
      );
    };
    // Enforce fail-closed pricing whenever caller supplies priced catalogue entries.
    const pricedPool = input.availableModels
      ? basePool.filter(hasKnownOrAuthorisedPrice)
      : basePool;

    const isThirdPartySubscriptionCli = (entry: AvailableModelV1): boolean =>
      entry.providerId !== "teyrin" &&
      (entry.isSubscription === true ||
        isSubscriptionBackedCliProvider(entry.providerId));
    const interactiveFilteredPool =
      input.interactiveSession === false && preset !== "subscription_first"
        ? (() => {
            const nonSub = pricedPool.filter(
              (entry) => !isThirdPartySubscriptionCli(entry),
            );
            return nonSub.length > 0 ? nonSub : pricedPool;
          })()
        : pricedPool;

    const isLocalEntry = (entry: AvailableModelV1): boolean => {
      const provider = providerById.get(entry.providerId);
      return (
        entry.isLocal === true || (provider ? isLocalProvider(provider) : false)
      );
    };
    const routingPool =
      classification === "restricted" || preset === "local_only"
        ? interactiveFilteredPool.filter(isLocalEntry)
        : interactiveFilteredPool;
    const cloudPool = routingPool.filter((entry) => !isLocalEntry(entry));
    const localPool = routingPool.filter(isLocalEntry);

    const scorecardMetrics: OrderCandidatesOptionsV1["scorecard"] | undefined =
      input.scorecard ??
      (() => {
        if (!input.verifiedHistory || input.verifiedHistory.length === 0) {
          return undefined;
        }
        const agg = new Map<
          string,
          {
            providerId: string;
            modelId: string;
            engineId?: string;
            passes: number;
            failures: number;
            totalCostUsd: number;
            totalLatencyMs: number;
            latencySamples: number;
            repairAttempts: number;
            scopeViolations: number;
            toolCalls: number;
            toolFailures: number;
          }
        >();
        for (const bucket of input.verifiedHistory) {
          if (!isVerifiedScorecardTaskKind(bucket.taskKind)) continue;
          const engine = bucket.engineId ?? "native";
          const key = `${bucket.providerId}::${bucket.modelId}::${engine}`;
          const prev = agg.get(key) ?? {
            providerId: bucket.providerId,
            modelId: bucket.modelId,
            ...(bucket.engineId ? { engineId: bucket.engineId } : {}),
            passes: 0,
            failures: 0,
            totalCostUsd: 0,
            totalLatencyMs: 0,
            latencySamples: 0,
            repairAttempts: 0,
            scopeViolations: 0,
            toolCalls: 0,
            toolFailures: 0,
          };
          prev.passes += bucket.verifiedPasses;
          prev.failures += bucket.verifiedFailures;
          prev.totalCostUsd += bucket.totalCostUsd;
          prev.totalLatencyMs += bucket.totalLatencyMs;
          prev.latencySamples += bucket.latencySamples;
          prev.repairAttempts += bucket.repairAttempts ?? 0;
          prev.scopeViolations += bucket.scopeViolations ?? 0;
          prev.toolCalls += bucket.toolCalls ?? 0;
          prev.toolFailures += bucket.toolFailures ?? 0;
          agg.set(key, prev);
        }
        const metrics: CandidateScorecardMetricsV1[] = [];
        for (const entry of agg.values()) {
          const sampleCount = entry.passes + entry.failures;
          if (sampleCount <= 0) continue;
          metrics.push({
            providerId: entry.providerId,
            modelId: entry.modelId,
            ...(entry.engineId ? { engineId: entry.engineId } : {}),
            sampleCount,
            successRate: entry.passes / sampleCount,
            ...(entry.passes > 0 && entry.totalCostUsd > 0
              ? {
                  costPerVerifiedCompletionUsd:
                    entry.totalCostUsd / entry.passes,
                }
              : {}),
            ...(entry.latencySamples > 0
              ? { avgLatencyMs: entry.totalLatencyMs / entry.latencySamples }
              : {}),
            ...(entry.repairAttempts > 0
              ? { repairAttempts: entry.repairAttempts }
              : {}),
            ...(entry.scopeViolations > 0
              ? { scopeViolations: entry.scopeViolations }
              : {}),
            ...(entry.toolCalls > 0
              ? {
                  toolCalls: entry.toolCalls,
                  toolReliabilityPct:
                    ((entry.toolCalls - entry.toolFailures) / entry.toolCalls) *
                    100,
                }
              : {}),
          });
        }
        return metrics.length > 0 ? metrics : undefined;
      })();

    const targetEngineId = input.engineId?.trim().toLowerCase() || "native";
    const championFor = (kind: TaskKindV1): RouteCandidateV1 | undefined => {
      const match = input.champions?.find(
        (entry) =>
          entry.taskKind === kind &&
          (entry.engineId?.trim().toLowerCase() || "native") === targetEngineId,
      );
      return match
        ? { model: match.modelId, providerId: match.providerId }
        : undefined;
    };

    const rankCandidates = (
      kind: TaskKindV1,
      pool: readonly AvailableModelV1[],
      rankPreset: RoutingPresetV1 = preset,
    ): readonly AvailableModelV1[] => {
      if (pool.length === 0) return [];
      const rankMode = routingPresetMode(rankPreset);
      return orderCandidates(kind, pool, input.routeTable ?? {}, [], {
        preset: rankPreset,
        mode: rankMode,
        engineId: targetEngineId,
        ...(input.champions && input.champions.length > 0
          ? { champions: input.champions }
          : {}),
        ...(input.cooldownKeys && input.cooldownKeys.size > 0
          ? { cooldownKeys: input.cooldownKeys }
          : {}),
        ...(input.campaignId !== undefined
          ? { campaignId: input.campaignId }
          : {}),
        ...(input.campaignPinnedRoutes !== undefined
          ? { campaignPinnedRoutes: input.campaignPinnedRoutes }
          : {}),
        ...(scorecardMetrics !== undefined
          ? { scorecard: scorecardMetrics }
          : {}),
      });
    };

    const buildRoleDecision = (
      kind: TaskKindV1,
      ranked: readonly AvailableModelV1[],
      chosenRoute: TaskRuntimeModule.OrchestratorRouteRefV1 | undefined,
      rankPreset: RoutingPresetV1,
      overrideKind?: AutoRouteOverrideV1["kind"],
      overrideReason?: string,
    ): AutoRouteDecisionV1 => {
      const overrides: AutoRouteOverrideV1[] = [];
      const topRanked = ranked[0];
      if (
        chosenRoute &&
        overrideKind &&
        overrideReason &&
        (!topRanked ||
          topRanked.providerId !== chosenRoute.providerId ||
          topRanked.model !== chosenRoute.modelId)
      ) {
        overrides.push({
          ...(topRanked
            ? {
                from: {
                  model: topRanked.model,
                  providerId: topRanked.providerId,
                },
              }
            : {}),
          kind: overrideKind,
          reason: overrideReason,
          to: {
            model: chosenRoute.modelId,
            providerId: chosenRoute.providerId,
          },
        });
      }
      const chosenAsAvailable: readonly AvailableModelV1[] = chosenRoute
        ? [
            ranked.find(
              (entry) =>
                entry.providerId === chosenRoute.providerId &&
                entry.model === chosenRoute.modelId,
            ) ?? {
              model: chosenRoute.modelId,
              providerId: chosenRoute.providerId,
            },
          ]
        : [];
      return buildAutoRouteDecision({
        candidates: chosenAsAvailable,
        ...(championFor(kind) ? { champion: championFor(kind) } : {}),
        engineId: targetEngineId,
        mode: routingPresetMode(rankPreset),
        overrides,
        preset: rankPreset,
        scorecard: scorecardMetrics,
        taskKind: kind,
      });
    };

    // 1. Architect: flagship reasoning route from eligible cloud (or local fallback).
    const architectPreset: RoutingPresetV1 =
      preset === "cheapest_verified" ? "balanced" : preset;
    const architectPool = cloudPool.length > 0 ? cloudPool : routingPool;
    const preferredArchitect = resolvePreferred(
      input.preferredArchitectRoute,
      eligible,
    );
    const rankedArchitect = rankCandidates(
      "reasoning",
      architectPool,
      architectPreset,
    );
    const architectRoute =
      preferredArchitect ??
      toRouteRef(rankedArchitect[0]) ??
      (input.availableModels === undefined &&
      classification !== "restricted" &&
      preset !== "local_only"
        ? pickByPriority(eligibleCloud, FRONTIER_PROVIDER_PRIORITY)
        : undefined) ??
      (input.availableModels === undefined || localPool.length > 0
        ? pickByPriority(eligibleLocal, ["ollama"])
        : undefined);
    const architectDecision = buildRoleDecision(
      "reasoning",
      rankedArchitect,
      architectRoute,
      architectPreset,
      preferredArchitect ? "owner_pin" : undefined,
      preferredArchitect ? "Used saved/preferred architect route." : undefined,
    );

    // 2. Worker: respects required/preferred route; otherwise uses coding affinity + preset.
    const workerTaskKind: TaskKindV1 = "coding";
    const workerPreset: RoutingPresetV1 =
      demanding && preset === "cheapest_verified" ? "balanced" : preset;
    const workerPool =
      input.allowCloudEscalation === false && localPool.length > 0
        ? localPool
        : routingPool;
    const requiredWorkerResolved = resolveRequiredWorker();
    const preferredWorkerResolved = resolvePreferred(
      input.preferredLocalWorkerRoute,
      eligible,
    );
    const rankedWorkers = rankCandidates(
      workerTaskKind,
      workerPool,
      workerPreset,
    );
    const localWorkerRoute =
      requiredWorkerResolved ??
      preferredWorkerResolved ??
      toRouteRef(rankedWorkers[0]) ??
      (input.availableModels === undefined
        ? (pickByPriority(eligibleLocal, ["ollama"]) ??
          pickByPriority(eligible, FALLBACK_WORKER_PRIORITY))
        : undefined);
    const workerDecision = buildRoleDecision(
      workerTaskKind,
      rankedWorkers,
      localWorkerRoute,
      workerPreset,
      requiredWorkerResolved || preferredWorkerResolved
        ? "owner_pin"
        : undefined,
      requiredWorkerResolved
        ? "Used explicit required worker route."
        : preferredWorkerResolved
          ? "Used saved/preferred worker route."
          : undefined,
    );

    // 3. Independent reviewer: distinct provider preferred, then distinct model on same gateway.
    const independentProviderIds = new Set(
      [architectRoute?.providerId, localWorkerRoute?.providerId].filter(
        (providerId): providerId is string => Boolean(providerId),
      ),
    );
    const sameRoute = (
      candidate: AvailableModelV1,
      ref: TaskRuntimeModule.OrchestratorRouteRefV1 | undefined,
    ): boolean =>
      Boolean(
        ref &&
        candidate.providerId === ref.providerId &&
        candidate.model === ref.modelId,
      );
    const differentProviderPool = routingPool.filter(
      (entry) => !independentProviderIds.has(entry.providerId),
    );
    const differentModelPool = routingPool.filter(
      (entry) =>
        !sameRoute(entry, architectRoute) &&
        !sameRoute(entry, localWorkerRoute),
    );
    const reviewerPreset: RoutingPresetV1 =
      preset === "cheapest_verified" ? "balanced" : preset;
    const reviewerRoute = architectRoute
      ? (resolvePreferred(input.preferredReviewerRoute, eligible) ??
        toRouteRef(
          rankCandidates(
            "reasoning",
            differentProviderPool,
            reviewerPreset,
          )[0] ??
            rankCandidates("reasoning", differentModelPool, reviewerPreset)[0],
        ) ??
        architectRoute)
      : undefined;

    // 4. Escalation: strictly stronger or distinct cloud route when allowed.
    const cloudAllowedByPolicy =
      !requiredWorker &&
      input.allowCloudEscalation !== false &&
      classification !== "restricted" &&
      preset !== "local_only";
    const tierRank = (tier: AvailableModelV1["tier"] | undefined): number =>
      tier === "flagship" ? 3 : tier === "strong" ? 2 : tier === "fast" ? 1 : 0;
    const workerEntry = localWorkerRoute
      ? routingPool.find((entry) => sameRoute(entry, localWorkerRoute))
      : undefined;
    const workerTierRank = workerEntry
      ? tierRank(inferModelTier(workerEntry))
      : 1;
    const distinctEscalationPool = cloudPool.filter(
      (entry) => !sameRoute(entry, localWorkerRoute),
    );
    const preferredEscalation = resolvePreferred(
      input.preferredCloudEscalationRoute,
      eligibleCloud,
    );
    const escalationPreset: RoutingPresetV1 =
      preset === "maximum_quality" ? "maximum_quality" : "balanced";
    const rankedEscalation = rankCandidates(
      "coding",
      distinctEscalationPool,
      escalationPreset,
    );
    const bestEscalationCandidate = (() => {
      const upgraded = rankedEscalation.filter(
        (entry) => tierRank(inferModelTier(entry)) > workerTierRank,
      );
      const upgradeDiffProvider = upgraded.find(
        (entry) => entry.providerId !== localWorkerRoute?.providerId,
      );
      if (upgradeDiffProvider) return upgradeDiffProvider;
      if (upgraded[0]) return upgraded[0];
      const differentProvider = rankedEscalation.find(
        (entry) => entry.providerId !== localWorkerRoute?.providerId,
      );
      return differentProvider ?? rankedEscalation[0];
    })();
    const cloudEscalationRoute = cloudAllowedByPolicy
      ? preferredEscalation &&
        !(
          localWorkerRoute &&
          preferredEscalation.providerId === localWorkerRoute.providerId &&
          preferredEscalation.modelId === localWorkerRoute.modelId
        )
        ? preferredEscalation
        : toRouteRef(bestEscalationCandidate)
      : undefined;

    const escalationDecision = buildRoleDecision(
      "coding",
      rankedEscalation,
      cloudEscalationRoute,
      escalationPreset,
      preferredEscalation &&
        cloudEscalationRoute?.providerId === preferredEscalation.providerId &&
        cloudEscalationRoute?.modelId === preferredEscalation.modelId
        ? "owner_pin"
        : undefined,
      "Used saved/preferred escalation route.",
    );

    const localFallbackPool = localPool.filter(
      (entry) => !sameRoute(entry, localWorkerRoute),
    );
    const localFallbackRoute =
      !requiredWorker && !cloudEscalationRoute
        ? toRouteRef(
            rankCandidates("coding", localFallbackPool, workerPreset)[0],
          )
        : undefined;

    return {
      ...(localFallbackRoute ? { localFallbackRoute } : {}),
      ...(architectRoute ? { architectRoute } : {}),
      ...(reviewerRoute ? { reviewerRoute } : {}),
      ...(localWorkerRoute ? { localWorkerRoute } : {}),
      ...(cloudEscalationRoute ? { cloudEscalationRoute } : {}),
      allowCloudEscalation: Boolean(cloudEscalationRoute),
      classification,
      decisions: {
        architect: architectDecision,
        ...(cloudEscalationRoute ? { escalation: escalationDecision } : {}),
        worker: workerDecision,
      },
    };
  }

  // 1. Frontier Architect: prefers frontier cloud/subscription reasoning route,
  // falling back to local only when no eligible cloud provider exists or
  // classification forbids cloud.
  const architectRoute =
    resolvePreferred(input.preferredArchitectRoute, eligible) ??
    pickByPriority(eligibleCloud, FRONTIER_PROVIDER_PRIORITY) ??
    pickByPriority(eligibleLocal, ["ollama"]);

  const rankVerified = (
    pool: readonly RuntimeProviderDefinition[],
    exclude?: TaskRuntimeModule.OrchestratorRouteRefV1,
  ): TaskRuntimeModule.OrchestratorRouteRefV1 | undefined => {
    const history = input.verifiedHistory ?? [];
    return pool
      .flatMap((provider) =>
        provider.policy.endpointProfile.permittedModels
          .filter(
            (modelId) =>
              provider.id !== exclude?.providerId ||
              modelId !== exclude.modelId,
          )
          .flatMap((modelId) => {
            const records = history.filter(
              (entry) =>
                entry.providerId === provider.id &&
                entry.modelId === modelId &&
                isVerifiedScorecardTaskKind(entry.taskKind),
            );
            const passes = records.reduce(
              (sum, entry) => sum + entry.verifiedPasses,
              0,
            );
            const failures = records.reduce(
              (sum, entry) => sum + entry.verifiedFailures,
              0,
            );
            if (passes < 2) return [];
            return [
              {
                route: {
                  providerId: provider.id,
                  modelId,
                  routeId: provider.id,
                  label: `${provider.displayName} (${modelId})`,
                },
                reliability: (passes + 1) / (passes + failures + 2),
                costPerPass:
                  records.reduce((sum, entry) => sum + entry.totalCostUsd, 0) /
                  passes,
                timePerPass:
                  records.reduce(
                    (sum, entry) => sum + entry.totalLatencyMs,
                    0,
                  ) / passes,
              },
            ];
          }),
      )
      .sort(
        (a, b) =>
          b.reliability - a.reliability ||
          a.costPerPass - b.costPerPass ||
          a.timePerPass - b.timePerPass,
      )[0]?.route;
  };
  const allowedWorkers =
    input.allowCloudEscalation === false ? eligibleLocal : eligible;
  const preferredEscalation = resolvePreferred(
    input.preferredCloudEscalationRoute,
    eligibleCloud,
  );
  const frontierWorker =
    preferredEscalation ??
    pickByPriority(eligibleCloud, FRONTIER_PROVIDER_PRIORITY);
  const localWorkerRoute =
    resolveRequiredWorker() ??
    (demanding
      ? (rankVerified(allowedWorkers) ??
        (input.allowCloudEscalation !== false ? frontierWorker : undefined))
      : undefined) ??
    resolvePreferred(input.preferredLocalWorkerRoute, eligible) ??
    pickByPriority(eligibleLocal, ["ollama"]) ??
    pickByPriority(eligible, FALLBACK_WORKER_PRIORITY);

  // 3. Independent reviewer: the owner's explicit choice wins; otherwise prefer
  // a route whose provider differs from both the architect and the
  // implementation worker, then a different model, and finally the architect.
  const independentProviderIds = new Set(
    [architectRoute?.providerId, localWorkerRoute?.providerId].filter(
      (providerId): providerId is string => Boolean(providerId),
    ),
  );
  const differentProviderPool = eligible.filter(
    ({ id }) => !independentProviderIds.has(id),
  );
  const alternateReviewerModel = (() => {
    if (!architectRoute) return undefined;
    const provider = eligible.find(
      ({ id }) => id === architectRoute.providerId,
    );
    const modelId = provider?.policy.endpointProfile.permittedModels.find(
      (candidate) =>
        candidate !== architectRoute.modelId &&
        !(
          localWorkerRoute?.providerId === provider.id &&
          candidate === localWorkerRoute.modelId
        ),
    );
    if (!provider || !modelId) return undefined;
    return {
      providerId: provider.id,
      modelId,
      routeId: provider.id,
      label: `${provider.displayName} (${modelId})`,
    };
  })();
  const reviewerRoute = architectRoute
    ? (resolvePreferred(input.preferredReviewerRoute, eligible) ??
      rankVerified(differentProviderPool) ??
      pickByPriority(
        differentProviderPool.filter(({ id }) =>
          eligibleCloud.some((cloud) => cloud.id === id),
        ),
        FRONTIER_PROVIDER_PRIORITY,
      ) ??
      pickByPriority(differentProviderPool, FALLBACK_WORKER_PRIORITY) ??
      alternateReviewerModel ??
      architectRoute)
    : undefined;

  // 4. Cloud Escalation: frontier cloud route ONLY when permitted by
  // classification and caller setting.
  const cloudAllowedByPolicy =
    !requiredWorker &&
    input.allowCloudEscalation !== false &&
    classification !== "restricted";
  // A different account can recover usage exhaustion even when all models on
  // the original provider share one quota.
  const alternateCloud = eligibleCloud.filter(
    ({ id }) => id !== localWorkerRoute?.providerId,
  );
  const cloudEscalationRoute = cloudAllowedByPolicy
    ? (resolvePreferred(input.preferredCloudEscalationRoute, alternateCloud) ??
      rankVerified(alternateCloud) ??
      pickByPriority(alternateCloud, FRONTIER_PROVIDER_PRIORITY))
    : undefined;

  const localFallbackRoute =
    !requiredWorker && !cloudEscalationRoute
      ? (rankVerified(eligibleLocal, localWorkerRoute) ??
        (eligibleLocal.some(({ id }) => id === localWorkerRoute?.providerId)
          ? undefined
          : pickByPriority(eligibleLocal, ["ollama"])))
      : undefined;
  return {
    ...(localFallbackRoute ? { localFallbackRoute } : {}),
    ...(architectRoute ? { architectRoute } : {}),
    ...(reviewerRoute ? { reviewerRoute } : {}),
    ...(localWorkerRoute ? { localWorkerRoute } : {}),
    ...(cloudEscalationRoute ? { cloudEscalationRoute } : {}),
    allowCloudEscalation: Boolean(cloudEscalationRoute),
    classification,
  };
}

function isLocalProvider(provider: RuntimeProviderDefinition): boolean {
  return (
    provider.id === "ollama" ||
    provider.policy.endpointProfile.dataHandling.local === true
  );
}

function isProviderEligibleForClassification(
  provider: RuntimeProviderDefinition,
  classification: DataClassification,
): boolean {
  if (classification === "restricted" && !isLocalProvider(provider)) {
    return false;
  }
  return provider.policy.dataPolicy.allowedClassifications.includes(
    classification,
  );
}
